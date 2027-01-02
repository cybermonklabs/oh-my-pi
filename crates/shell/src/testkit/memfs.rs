//! `MemFs`: an in-memory [`Fs`] with seeded latency (`Pending` answers that
//! resolve on a timer thread) and fault injection (EIO, EAGAIN, ENOSPC).
//!
//! `MemFs::with_latency(seed, 1.0, max_ms)` makes every operation `Pending`
//! (on its first poll too, however soon its timer fires), which checks that
//! no engine path expects a synchronous filesystem answer.

use std::{
	borrow::Cow,
	collections::{BTreeMap, VecDeque},
	io,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	task::{Context, Poll, Waker},
	thread,
	time::Duration,
};

use bstr::{BStr, BString, ByteSlice};
use parking_lot::Mutex;

use crate::{
	bash::{
		DirEntry, DirIter, File, FileKind, Fs, FsPending, FsPoll, OpenFlags, OsHandle, Stat,
		fs::{Access, PwEntry, PwQuery, SeekFrom, StatKind, TempNode, TempPurpose},
	},
	testkit::rng::Rng,
};

/// Injected filesystem errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FaultKind {
	/// `EIO`.
	Eio,
	/// `EAGAIN`.
	Eagain,
	/// `ENOSPC`.
	Enospc,
}

/// The `EIO` error value (std has no `ErrorKind` for it).
#[derive(Debug)]
pub struct Eio;

impl std::fmt::Display for Eio {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str("Input/output error")
	}
}

impl std::error::Error for Eio {}

impl FaultKind {
	fn error(self) -> io::Error {
		match self {
			Self::Eio => io::Error::other(Eio),
			Self::Eagain => io::ErrorKind::WouldBlock.into(),
			Self::Enospc => io::ErrorKind::StorageFull.into(),
		}
	}
}

#[derive(Clone, Debug)]
enum Node {
	File {
		data: Arc<Mutex<Vec<u8>>>,
		mode: u32,
	},
	Dir {
		mode: u32,
	},
	/// `/dev/null`: reads end of file, writes are discarded.
	Null,
	/// A FIFO ([`MemFs::add_file`] with `S_IFIFO`): what is written is read
	/// once, in order, through any open of it.
	Fifo {
		pipe: Arc<Pipe>,
		mode: u32,
	},
	/// A symbolic link (followed by every operation but `lstat` and
	/// `readlink`); a relative target is relative to the link's directory.
	Link {
		target: BString,
	},
}

/// The file-type bits of a `mode` (`S_IFMT`) and a FIFO's (`S_IFIFO`).
const S_IFMT: u32 = 0o170_000;
const S_IFIFO: u32 = 0o010_000;

/// A FIFO's contents in transit ([`Node::Fifo`]).
#[derive(Debug, Default)]
struct Pipe(Mutex<PipeState>);

/// A FIFO's state. A session runs from the open of a writer when none is
/// open to the close of the last one. A read end takes part in one session:
/// the one running when it opens, else one that ended before any reader
/// opened (on Linux its writer would have waited for this reader), else the
/// next. Until its session starts it reads nothing (on Linux its open would
/// still wait); it reads end of file once its session has ended and the
/// bytes are read.
#[derive(Debug, Default)]
struct PipeState {
	/// Written and not read yet.
	buf:     VecDeque<u8>,
	/// Opens for writing still open.
	writers: usize,
	/// Opens for reading still open.
	readers: usize,
	/// The number of sessions started so far: the current or last one.
	session: u64,
	/// The last session that ended (0: none).
	ended:   u64,
	/// The last session a read end took part in (0: none).
	read:    u64,
	/// Reads waiting for bytes or for their session to end.
	waiting: Vec<Waker>,
}

impl PipeState {
	fn wake(&mut self) {
		for w in self.waiting.drain(..) {
			w.wake();
		}
	}

	fn wait(&mut self, w: &Waker) {
		if !self.waiting.iter().any(|x| x.will_wake(w)) {
			self.waiting.push(w.clone());
		}
	}
}

#[derive(Clone, Debug)]
struct Faults {
	p:     f64,
	kinds: Vec<FaultKind>,
}

/// In-memory filesystem.
#[derive(Clone)]
pub struct MemFs {
	nodes:      Arc<Mutex<BTreeMap<BString, Node>>>,
	rng:        Arc<Mutex<Rng>>,
	p_pending:  f64,
	max_ms:     u64,
	faults:     Option<Faults>,
	pending:    Arc<AtomicU64>,
	opens:      Arc<AtomicU64>,
	bytes_read: Arc<AtomicU64>,
	temp_seq:   Arc<AtomicU64>,
	/// Paths with a [`Fs::lock`] held.
	locks:      Arc<Mutex<std::collections::BTreeSet<BString>>>,
	/// The user database ([`MemFs::add_user`]); with none, [`Fs::user_db`]
	/// is unsupported, as on a host without one.
	users:      Arc<Mutex<Vec<PwEntry>>>,
}

impl Default for MemFs {
	fn default() -> Self {
		Self::with_latency(0, 0.0, 0)
	}
}

impl MemFs {
	/// Empty filesystem (`/` and `/tmp`), every answer `Ready`.
	pub fn new() -> Self {
		Self::default()
	}

	/// Empty filesystem whose operations return `Pending` with probability
	/// `p_pending`, resolving after 0..=`max_ms` ms (seeded) but never on
	/// their first poll.
	pub fn with_latency(seed: u64, p_pending: f64, max_ms: u64) -> Self {
		let mut nodes = BTreeMap::new();
		nodes.insert(BString::from("/"), Node::Dir { mode: 0o755 });
		nodes.insert(BString::from("/tmp"), Node::Dir { mode: 0o777 });
		nodes.insert(BString::from("/dev"), Node::Dir { mode: 0o755 });
		nodes.insert(BString::from("/dev/null"), Node::Null);
		Self {
			nodes: Arc::new(Mutex::new(nodes)),
			rng: Arc::new(Mutex::new(Rng::new(seed))),
			p_pending,
			max_ms,
			faults: None,
			pending: Arc::new(AtomicU64::new(0)),
			opens: Arc::new(AtomicU64::new(0)),
			bytes_read: Arc::new(AtomicU64::new(0)),
			temp_seq: Arc::new(AtomicU64::new(0)),
			locks: Arc::default(),
			users: Arc::default(),
		}
	}

	/// Fail operations and writes with probability `p`, with a kind drawn
	/// from `kinds`.
	pub fn with_faults(mut self, p: f64, kinds: &[FaultKind]) -> Self {
		self.faults = Some(Faults { p, kinds: kinds.to_vec() });
		self
	}

	/// Create a file (and its parent directories). `path` is the file's
	/// key: absolute, without `.`, `..` or empty components, and without
	/// a symbolic link on the way. A `mode` with the file type `S_IFIFO`
	/// (`0o010000`, as `mknod(2)` takes it) makes a FIFO holding `contents`.
	pub fn add_file(&self, path: &str, contents: &[u8], mode: u32) {
		self.add_parents(path);
		let node = if mode & S_IFMT == S_IFIFO {
			let pipe = Pipe::default();
			pipe.0.lock().buf.extend(contents);
			Node::Fifo { pipe: Arc::new(pipe), mode: mode & 0o7777 }
		} else {
			Node::File { data: Arc::new(Mutex::new(contents.to_vec())), mode }
		};
		self.nodes.lock().insert(BString::from(path), node);
	}

	/// Create a directory (and its parents); `path` as for
	/// [`MemFs::add_file`].
	pub fn add_dir(&self, path: &str) {
		self.add_parents(path);
		self
			.nodes
			.lock()
			.insert(BString::from(path), Node::Dir { mode: 0o755 });
	}

	/// Add a user called `name` with home directory `home` to the user
	/// database, with the next uid from 1001.
	pub fn add_user(&self, name: &str, home: &str) {
		let mut users = self.users.lock();
		let id = 1001 + u32::try_from(users.len()).expect("a few users");
		users.push(PwEntry {
			name: name.into(),
			id,
			gid: id,
			dir: home.into(),
			shell: "/bin/sh".into(),
		});
	}

	fn add_parents(&self, path: &str) {
		let mut nodes = self.nodes.lock();
		let mut at = 0;
		while let Some(i) = path[at + 1..].find('/') {
			at += 1 + i;
			nodes
				.entry(BString::from(&path[..at]))
				.or_insert(Node::Dir { mode: 0o755 });
		}
	}

	/// Contents of the file `path` names, looked up as [`Fs::open`] looks
	/// it up.
	pub fn read(&self, path: &str) -> Option<Vec<u8>> {
		match self.entry(path.as_bytes(), Follow::Always) {
			Ok((_, Node::File { data, .. })) => Some(data.lock().clone()),
			_ => None,
		}
	}

	/// Operations answered `Pending` so far.
	pub fn pending_count(&self) -> u64 {
		self.pending.load(Ordering::Relaxed)
	}

	/// Regular-file `open` calls completed so far.
	pub fn opens(&self) -> u64 {
		self.opens.load(Ordering::Relaxed)
	}

	/// Regular-file bytes read via `poll_read` so far.
	pub fn bytes_read(&self) -> u64 {
		self.bytes_read.load(Ordering::Relaxed)
	}

	/// Reset [`MemFs::opens`] and [`MemFs::bytes_read`] counters to zero.
	pub fn reset_io_counts(&self) {
		self.opens.store(0, Ordering::Relaxed);
		self.bytes_read.store(0, Ordering::Relaxed);
	}

	fn fault(&self) -> Option<io::Error> {
		let f = self.faults.as_ref()?;
		let mut rng = self.rng.lock();
		if f.kinds.is_empty() || !rng.chance(f.p) {
			return None;
		}
		let kind = f.kinds[rng.below(f.kinds.len() as u64) as usize];
		Some(kind.error())
	}

	/// Answer `res`, now or after a seeded delay.
	fn answer<T: Send + 'static>(&self, res: io::Result<T>) -> FsPoll<T> {
		let res = match self.fault() {
			Some(err) => Err(err),
			None => res,
		};
		let delay = {
			let mut rng = self.rng.lock();
			if !rng.chance(self.p_pending) {
				return FsPoll::Ready(res);
			}
			rng.below(self.max_ms + 1)
		};
		self.pending.fetch_add(1, Ordering::Relaxed);
		FsPoll::Pending(Box::new(Delayed::start(res, delay)))
	}

	/// The node `path` names, and its key ([`lookup`]): a path ending in
	/// `/` names a directory or nothing.
	fn entry(&self, path: &[u8], follow: Follow) -> io::Result<(BString, Node)> {
		let nodes = self.nodes.lock();
		let found = lookup(&nodes, path, follow)?;
		match nodes.get(found.key.as_slice()) {
			Some(node) if found.slash && !matches!(node, Node::Dir { .. }) => {
				Err(io::ErrorKind::NotADirectory.into())
			},
			Some(node) => Ok((found.key, node.clone())),
			None => Err(io::ErrorKind::NotFound.into()),
		}
	}

	/// The node at `path`, following symbolic links.
	fn node(&self, path: &[u8]) -> io::Result<Node> {
		self.entry(path, Follow::Always).map(|(_, node)| node)
	}

	/// The node at `path` itself (a symbolic link there is not followed).
	fn lnode(&self, path: &[u8]) -> io::Result<Node> {
		self.entry(path, Follow::Slash).map(|(_, node)| node)
	}

	/// The node at `path` with `f` applied to it (following links).
	fn update(&self, path: &[u8], f: impl FnOnce(&mut Node) -> io::Result<()>) -> io::Result<()> {
		let mut nodes = self.nodes.lock();
		let found = lookup(&nodes, path, Follow::Always)?;
		match nodes.get_mut(found.key.as_slice()) {
			Some(node) if found.slash && !matches!(node, Node::Dir { .. }) => {
				Err(io::ErrorKind::NotADirectory.into())
			},
			Some(node) => f(node),
			None => Err(io::ErrorKind::NotFound.into()),
		}
	}

	fn open_now(&self, path: &[u8], flags: OpenFlags, mode: u32) -> io::Result<Box<dyn File>> {
		let mut nodes = self.nodes.lock();
		// `open("name/", O_CREAT)` is `EISDIR` whatever the name is, once
		// the directories before it lead somewhere (Linux): a link there is
		// not followed.
		if flags.contains(OpenFlags::CREATE) && lookup(&nodes, path, Follow::Never)?.slash {
			return Err(io::ErrorKind::IsADirectory.into());
		}
		// `O_EXCL` fails on a link at the path, wherever it points (POSIX).
		let follow = if flags.contains(OpenFlags::EXCL) {
			Follow::Never
		} else {
			Follow::Always
		};
		let found = lookup(&nodes, path, follow)?;
		let path = found.key.as_slice();
		let data = match nodes.get(path) {
			// A last link whose target ends in `/` (Linux).
			_ if found.slash && flags.contains(OpenFlags::CREATE) => {
				return Err(io::ErrorKind::IsADirectory.into());
			},
			// `O_EXCL` and a name taken, whatever it is (Linux checks it
			// before a directory's `EISDIR`).
			Some(_) if flags.contains(OpenFlags::EXCL) => {
				return Err(io::ErrorKind::AlreadyExists.into());
			},
			Some(Node::Dir { .. }) if flags.contains(OpenFlags::WRITE) => {
				return Err(io::ErrorKind::IsADirectory.into());
			},
			Some(Node::Dir { .. }) => Arc::new(Mutex::new(Vec::new())),
			Some(_) if found.slash => return Err(io::ErrorKind::NotADirectory.into()),
			Some(Node::Null) => return Ok(Box::new(NullFile)),
			// `O_CREAT` and `O_TRUNC` do nothing to a FIFO.
			// An open for a direction the owner's mode bits do not allow is
			// refused, as for its owner who is not root.
			Some(Node::Fifo { pipe, mode }) => {
				let (read, write) = (flags.contains(OpenFlags::READ), flags.contains(OpenFlags::WRITE));
				if (read && mode & 0o400 == 0) || (write && mode & 0o200 == 0) {
					return Err(io::ErrorKind::PermissionDenied.into());
				}
				return Ok(Box::new(FifoFile::open(Arc::clone(pipe), read, write)));
			},
			// A link loop.
			Some(Node::Link { .. }) => {
				return Err(io::Error::other("Too many levels of symbolic links"));
			},
			Some(Node::File { data, .. }) => Arc::clone(data),
			None if flags.contains(OpenFlags::CREATE) => {
				if !matches!(nodes.get(parent(path)), Some(Node::Dir { .. })) {
					return Err(io::ErrorKind::NotFound.into());
				}
				let data = Arc::new(Mutex::new(Vec::new()));
				nodes.insert(BString::from(path), Node::File {
					data: Arc::clone(&data),
					mode: mode & 0o777,
				});
				data
			},
			None => return Err(io::ErrorKind::NotFound.into()),
		};
		if flags.contains(OpenFlags::TRUNC) {
			data.lock().clear();
		}
		self.opens.fetch_add(1, Ordering::Relaxed);
		Ok(Box::new(MemFile {
			data,
			pos: 0,
			append: flags.contains(OpenFlags::APPEND),
			bytes_read: Arc::clone(&self.bytes_read),
			faults: self
				.faults
				.clone()
				.map(|f| (f, Rng::new(self.rng.lock().next_u64()))),
		}))
	}
}

/// How a path's last component is spelled: POSIX gives `.`, `..` and the
/// root no entry that a call could make, remove or rename.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Last {
	/// A name (and every path [`lookup`] takes as spelled).
	Name,
	/// `.`
	Dot,
	/// `..`
	DotDot,
	/// No component: `/`.
	Root,
}

/// What [`lookup`] does with a symbolic link as the last component; every
/// link before it is followed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Follow {
	/// Follow it (`open`, `stat`, `access`, `chmod`, a `cd` target).
	Always,
	/// Follow it only when `/` ends the path (`lstat`, `readlink`, the
	/// `from` of `link`).
	Slash,
	/// Never: the call makes, removes or renames the name itself (`mkdir`,
	/// `rmdir`, `unlink`, `rename`, `symlink`, the `to` of `link`).
	Never,
}

/// Where a path leads ([`lookup`]).
struct Found {
	/// The key of the node the path names, or would name once made: the
	/// physical path.
	key:   BString,
	last:  Last,
	/// `/` ends the path: its last component must be a directory.
	slash: bool,
}

/// `path` resolved as POSIX path lookup resolves it, on `nodes`. An empty
/// or `.` component names the directory reached so far and `..` its
/// physical parent (the root's is the root). A symbolic link before the
/// last component, and the last as `follow` says, continues the walk at its
/// target: from its root when the target has one ([`root_of`]), else from
/// the link's directory (at most 40 links, `SYMLOOP_MAX`). A component
/// before the last must be a directory.
///
/// The root is `/`, a Windows drive (`C:/…`, key `C:`) or a UNC share
/// (`//srv/share/…`). In a path with a Windows root `\` is `/` too, and so
/// it is in a link target met on the way, whose own drive or UNC root is
/// its root; under `/` a link target is rooted only by a leading `/` (on
/// Linux `C:/x` is a relative name). A verbatim drive or UNC path
/// (`\\?\C:\x`, `\\?\UNC\srv\share\x`), also as a link target met under a
/// Windows root, names what its plain spelling names, and one with a `.` or
/// `..` component nothing ([`plain_verbatim`]); under `/` such a target is
/// a name like any other. A path with no root (the
/// empty path, a relative name, a URL) is looked up as spelled: its key is
/// the path without a trailing `/`, with a link at its end followed
/// through [`link_target`].
fn lookup(nodes: &BTreeMap<BString, Node>, path: &[u8], follow: Follow) -> io::Result<Found> {
	let plain = plain_verbatim(path)?;
	let path = &*plain;
	let windows = matches!(path, [d, b':', b'\\' | b'/', ..] if d.is_ascii_alphabetic())
		|| matches!(path, [b'\\' | b'/', b'\\' | b'/', c, ..] if !matches!(c, b'\\' | b'/'));
	let spelled;
	let path = if windows && path.contains(&b'\\') {
		spelled = path.replace(b"\\", b"/");
		spelled.as_slice()
	} else {
		path
	};
	let Some((root, rest)) = root_of(path) else {
		let mut key = BString::from(trim(path));
		if follow == Follow::Always {
			for _ in 0..40 {
				match nodes.get(key.as_slice()) {
					Some(Node::Link { target }) => key = link_target(&key, target),
					_ => break,
				}
			}
		}
		return Ok(Found { key, last: Last::Name, slash: false });
	};
	let mut slash = rest.ends_with(b"/") && rest.iter().any(|&c| c != b'/');
	// The components still to walk, the next one last.
	let mut todo: Vec<Cow<'_, [u8]>> = components(rest).rev().map(Cow::Borrowed).collect();
	let mut root = root;
	let mut key = root.clone();
	let mut last = Last::Root;
	let mut links = 0;
	while let Some(part) = todo.pop() {
		let end = todo.is_empty();
		match &*part {
			b"." => last = Last::Dot,
			b".." => {
				let up = parent(&key).len().max(root.len());
				key.truncate(up);
				last = Last::DotDot;
			},
			name => {
				let mut next = key.clone();
				if next.as_slice() != b"/" {
					next.push(b'/');
				}
				next.extend_from_slice(name);
				last = Last::Name;
				match nodes.get(next.as_slice()) {
					Some(Node::Link { target })
						if !end || follow == Follow::Always || (slash && follow == Follow::Slash) =>
					{
						links += 1;
						if links > 40 {
							return Err(io::Error::other("Too many levels of symbolic links"));
						}
						if target.is_empty() {
							return Err(io::ErrorKind::NotFound.into());
						}
						// The root the link sits under says how its target reads,
						// not the root the path started at: a link under `/`
						// reached from a drive (through a link to `/…`) has a
						// POSIX target.
						let windows = root.as_slice() != b"/";
						let spelled;
						let target = if windows {
							plain_verbatim(target)?
						} else {
							Cow::Borrowed(target.as_slice())
						};
						let target = if windows && target.contains(&b'\\') {
							spelled = target.replace(b"\\", b"/");
							spelled.as_slice()
						} else {
							&*target
						};
						let top = if windows {
							root_of(target)
						} else {
							target
								.starts_with(b"/")
								.then(|| (BString::from("/"), target))
						};
						let rel = match top {
							Some((top, rest)) => {
								root = top;
								key = root.clone();
								last = Last::Root;
								rest
							},
							None => target,
						};
						// A target ending in `/` names a directory: for the
						// last link, as a path ending in `/` does; before it, a
						// `.` after the target.
						if rel.ends_with(b"/") {
							if end {
								slash = true;
							} else {
								todo.push(Cow::Borrowed(&b"."[..]));
							}
						}
						todo.extend(components(rel).rev().map(|c| Cow::Owned(c.to_vec())));
					},
					Some(Node::Dir { .. }) => key = next,
					Some(_) if !end => return Err(io::ErrorKind::NotADirectory.into()),
					None if !end => return Err(io::ErrorKind::NotFound.into()),
					Some(_) | None => key = next,
				}
			},
		}
	}
	Ok(Found { key, last, slash })
}

/// The components of `path`, empty ones dropped.
fn components(path: &[u8]) -> impl DoubleEndedIterator<Item = &[u8]> {
	path.split(|&c| c == b'/').filter(|p| !p.is_empty())
}

/// The plain spelling of a verbatim drive or UNC path: `\\?\C:\x` is
/// `C:\x`, `\\?\UNC\srv\share\x` is `\\srv\share\x` (so is `\\?\UNC/…`,
/// as Rust's path parser, and so the engine, reads it; Windows itself takes
/// only `\` in a verbatim path). Any other path as it is. A verbatim one
/// with a `.` or `..` component names nothing: Windows passes them on as
/// names there, which no file system takes.
fn plain_verbatim(path: &[u8]) -> io::Result<Cow<'_, [u8]>> {
	let Some(rest) = path.strip_prefix(br"\\?\") else {
		return Ok(Cow::Borrowed(path));
	};
	let plain = match rest {
		[b'U', b'N', b'C', b'\\' | b'/', unc @ ..] => Cow::Owned([br"\\".as_slice(), unc].concat()),
		[d, b':', b'\\', ..] if d.is_ascii_alphabetic() => Cow::Borrowed(rest),
		_ => return Ok(Cow::Borrowed(path)),
	};
	if plain
		.split(|&c| matches!(c, b'\\' | b'/'))
		.any(|c| c == b"." || c == b"..")
	{
		return Err(io::ErrorKind::NotFound.into());
	}
	Ok(plain)
}

/// The root `path` starts from, as a key, and the rest of `path`: `/`; a
/// Windows drive (`C:` for `C:/…`); a UNC share (`//srv/share` for
/// `//srv/share/…`, exactly two slashes first). `None`: no root.
fn root_of(path: &[u8]) -> Option<(BString, &[u8])> {
	match path {
		[b'/', b'/', c, ..] if *c != b'/' => {
			// `//srv/share`: the first two components.
			let mut end = 2;
			for _ in 0..2 {
				end += path[end..]
					.iter()
					.position(|&c| c != b'/')
					.unwrap_or(path.len() - end);
				end += path[end..]
					.iter()
					.position(|&c| c == b'/')
					.unwrap_or(path.len() - end);
			}
			Some((BString::from(trim(&path[..end])), &path[end..]))
		},
		[b'/', ..] => Some((BString::from("/"), path)),
		[d, b':', b'/', ..] if d.is_ascii_alphabetic() => {
			Some((BString::from(&path[..2]), &path[2..]))
		},
		_ => None,
	}
}

/// Where the link at `link` holding `target` points, for a path [`lookup`]
/// takes as spelled: `target` itself when absolute, else `target` under the
/// link's directory with `.` and `..` resolved lexically.
fn link_target(link: &[u8], target: &[u8]) -> BString {
	if target.starts_with(b"/") {
		return BString::from(trim(target));
	}
	let dir = parent(link);
	let mut parts: Vec<&[u8]> = dir
		.split(|&c| c == b'/')
		.filter(|p| !p.is_empty())
		.collect();
	for part in target.split(|&c| c == b'/') {
		match part {
			b"" | b"." => {},
			b".." => {
				parts.pop();
			},
			p => parts.push(p),
		}
	}
	let mut out = BString::from("/");
	out.extend_from_slice(&parts.join(&b'/'));
	out
}

/// `EBUSY`, which [`io::ErrorKind`] names without a `strerror` text
/// (`diag::strerror` prints the message).
fn busy() -> io::Error {
	io::Error::new(io::ErrorKind::ResourceBusy, "Device or resource busy")
}

/// Whether anything lives under the directory `dir`.
fn has_children(nodes: &BTreeMap<BString, Node>, dir: &[u8]) -> bool {
	let mut prefix = BString::from(dir);
	if !prefix.ends_with(b"/") {
		prefix.push(b'/');
	}
	nodes
		.range::<[u8], _>((std::ops::Bound::Excluded(prefix.as_slice()), std::ops::Bound::Unbounded))
		.next()
		.is_some_and(|(k, _)| k.starts_with(prefix.as_slice()))
}

/// The directory holding `path` (`/` for a top-level name); empty, naming
/// nothing, for a path that is not absolute (the empty path).
fn parent(path: &[u8]) -> &[u8] {
	let path = trim(path);
	match path.rfind_byte(b'/') {
		Some(0) => b"/",
		Some(i) => &path[..i],
		None => b"",
	}
}

const fn trim(path: &[u8]) -> &[u8] {
	match path {
		[b'/'] => path,
		[rest @ .., b'/'] => rest,
		_ => path,
	}
}

/// A `Pending` answer that becomes ready on a timer thread, and never on its
/// first poll: whether the timer already fired then (a 0 ms delay, a
/// descheduled poller) is the threads' timing, which must not decide whether
/// the operation finished at once.
struct Delayed<T> {
	res:    Option<io::Result<T>>,
	ready:  Arc<AtomicBool>,
	waker:  Arc<Mutex<Option<Waker>>>,
	/// Whether the first poll answered `Pending` yet.
	polled: bool,
}

impl<T> Delayed<T> {
	fn start(res: io::Result<T>, delay_ms: u64) -> Self {
		let ready = Arc::new(AtomicBool::new(false));
		let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
		let (r, w) = (Arc::clone(&ready), Arc::clone(&waker));
		thread::spawn(move || {
			thread::sleep(Duration::from_millis(delay_ms));
			r.store(true, Ordering::Release);
			let waker = w.lock().take();
			if let Some(waker) = waker {
				waker.wake();
			}
		});
		Self { res: Some(res), ready, waker, polled: false }
	}
}

impl<T: Send> FsPending<T> for Delayed<T> {
	fn poll(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<T>> {
		if !self.polled {
			self.polled = true;
			*self.waker.lock() = Some(cx.waker().clone());
			if self.ready.load(Ordering::Acquire) {
				// The timer may have fired with no waker to take: come back.
				cx.waker().wake_by_ref();
			}
			return Poll::Pending;
		}
		if !self.ready.load(Ordering::Acquire) {
			*self.waker.lock() = Some(cx.waker().clone());
			if !self.ready.load(Ordering::Acquire) {
				return Poll::Pending;
			}
		}
		Poll::Ready(
			self
				.res
				.take()
				.unwrap_or_else(|| Err(io::ErrorKind::Other.into())),
		)
	}
}

/// An open in-memory file.
struct MemFile {
	data:       Arc<Mutex<Vec<u8>>>,
	pos:        usize,
	append:     bool,
	bytes_read: Arc<AtomicU64>,
	faults:     Option<(Faults, Rng)>,
}

impl MemFile {
	fn fault(&mut self) -> Option<io::Error> {
		let (f, rng) = self.faults.as_mut()?;
		if f.kinds.is_empty() || !rng.chance(f.p) {
			return None;
		}
		Some(f.kinds[rng.below(f.kinds.len() as u64) as usize].error())
	}
}

impl File for MemFile {
	fn poll_read(&mut self, _cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		if let Some(err) = self.fault() {
			return Poll::Ready(Err(err));
		}
		let data = self.data.lock();
		let n = buf.len().min(data.len().saturating_sub(self.pos));
		buf[..n].copy_from_slice(&data[self.pos..self.pos + n]);
		self.pos += n;
		self.bytes_read.fetch_add(n as u64, Ordering::Relaxed);
		Poll::Ready(Ok(n))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		if let Some(err) = self.fault() {
			return Poll::Ready(Err(err));
		}
		let mut data = self.data.lock();
		if self.append {
			self.pos = data.len();
		}
		let end = self.pos + buf.len();
		if data.len() < end {
			data.resize(end, 0);
		}
		data[self.pos..end].copy_from_slice(buf);
		self.pos = end;
		Poll::Ready(Ok(buf.len()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
		let len = self.data.lock().len() as i64;
		let to = match pos {
			SeekFrom::Start(n) => n as i64,
			SeekFrom::End(d) => len + d,
			SeekFrom::Current(d) => self.pos as i64 + d,
		};
		self.pos = usize::try_from(to).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
		Ok(self.pos as u64)
	}

	fn kind(&self) -> FileKind {
		FileKind::Regular
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self {
			data:       Arc::clone(&self.data),
			pos:        self.pos,
			append:     self.append,
			bytes_read: Arc::clone(&self.bytes_read),
			faults:     self.faults.clone(),
		}))
	}
}

struct MemDir(VecDeque<DirEntry>);

impl DirIter for MemDir {
	fn poll_next(&mut self, _cx: &mut Context<'_>) -> Poll<Option<io::Result<DirEntry>>> {
		Poll::Ready(self.0.pop_front().map(Ok))
	}
}

/// The open `/dev/null`.
struct NullFile;

impl File for NullFile {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Ok(0))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Ok(buf.len()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Ok(0)
	}

	fn kind(&self) -> FileKind {
		FileKind::Device
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self))
	}
}

/// An open FIFO ([`Node::Fifo`]). A read of an empty FIFO waits until a
/// writer writes, or until the read end's session ([`PipeState`]) ends (then
/// it is end of file). Opens never wait. A read of a write-only end, or a
/// write to a read-only one, is `EBADF`, as on Linux.
struct FifoFile {
	pipe:    Arc<Pipe>,
	read:    bool,
	write:   bool,
	/// The session a read end takes part in.
	session: u64,
}

impl FifoFile {
	fn open(pipe: Arc<Pipe>, read: bool, write: bool) -> Self {
		let mut st = pipe.0.lock();
		if write {
			if st.writers == 0 {
				st.session += 1;
				if st.readers > 0 {
					st.read = st.session;
				}
				// Read ends waiting for this session may read now.
				st.wake();
			}
			st.writers += 1;
		}
		let session = if st.writers > 0 || (st.ended == st.session && st.read < st.session) {
			st.session
		} else {
			st.session + 1
		};
		if read {
			st.readers += 1;
			if session == st.session {
				st.read = session;
			}
		}
		drop(st);
		Self { pipe, read, write, session }
	}
}

impl Drop for FifoFile {
	fn drop(&mut self) {
		let mut st = self.pipe.0.lock();
		if self.read {
			st.readers -= 1;
		}
		if self.write {
			st.writers -= 1;
			if st.writers == 0 {
				st.ended = st.session;
				st.wake();
			}
		}
		// Once no end of a session a reader took part in is open, what it
		// left unread is gone, as on Linux.
		if st.readers == 0 && st.writers == 0 && st.read == st.session {
			st.buf.clear();
		}
	}
}

/// `EBADF`: the end is not open for that direction (the engine's readiness
/// probes take it as a file open the other way).
#[cfg(unix)]
fn bad_fd() -> io::Error {
	io::Error::from_raw_os_error(libc::EBADF)
}

/// `Unsupported` where there is no errno: the engine's readiness probes take
/// it as a file open the other way.
#[cfg(not(unix))]
fn bad_fd() -> io::Error {
	io::Error::new(io::ErrorKind::Unsupported, "Bad file descriptor")
}

impl File for FifoFile {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		if !self.read {
			return Poll::Ready(Err(bad_fd()));
		}
		let mut st = self.pipe.0.lock();
		if st.buf.is_empty() && st.writers == 0 && st.ended >= self.session {
			return Poll::Ready(Ok(0));
		}
		// Until its session starts a read end reads nothing, not even bytes
		// an older reader left: on Linux its open would still be waiting.
		if st.buf.is_empty() || self.session > st.session {
			st.wait(cx.waker());
			return Poll::Pending;
		}
		let n = buf.len().min(st.buf.len());
		for (to, from) in buf.iter_mut().zip(st.buf.drain(..n)) {
			*to = from;
		}
		Poll::Ready(Ok(n))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		if !self.write {
			return Poll::Ready(Err(bad_fd()));
		}
		let mut st = self.pipe.0.lock();
		// Every reader of the session has gone: `EPIPE`, as on Linux.
		if st.readers == 0 && st.read == st.session {
			return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
		}
		st.buf.extend(buf);
		st.wake();
		Poll::Ready(Ok(buf.len()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Err(io::Error::new(io::ErrorKind::NotSeekable, "Illegal seek"))
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		// The same open file: one more end in the same session.
		let mut st = self.pipe.0.lock();
		st.readers += usize::from(self.read);
		st.writers += usize::from(self.write);
		drop(st);
		Ok(Box::new(Self { pipe: Arc::clone(&self.pipe), ..*self }))
	}
}

fn stat_of(node: &Node) -> Stat {
	let (kind, mode, size) = match node {
		Node::File { data, mode } => (StatKind::File, *mode, data.lock().len() as u64),
		Node::Dir { mode } => (StatKind::Dir, *mode, 0),
		Node::Null => (StatKind::CharDev, 0o666, 0),
		Node::Fifo { pipe, mode } => (StatKind::Fifo, *mode, pipe.0.lock().buf.len() as u64),
		Node::Link { target } => (StatKind::Symlink, 0o755, target.len() as u64),
	};
	Stat {
		kind,
		mode,
		size,
		uid: 0,
		gid: 0,
		dev: 1,
		ino: 0,
		nlink: 1,
		mtime_ns: 0,
		atime_ns: 0,
		ctime_ns: 0,
		blocks: size.div_ceil(512),
		rdev: 0,
		blksize: 4096,
	}
}

impl Fs for MemFs {
	fn open(&mut self, path: &BStr, flags: OpenFlags, mode: u32) -> FsPoll<Box<dyn File>> {
		let res = self.open_now(path, flags, mode);
		self.answer(res)
	}

	fn stat(&mut self, path: &BStr, follow: bool) -> FsPoll<Stat> {
		let node = if follow {
			self.node(path)
		} else {
			self.lnode(path)
		};
		let res = node.map(|n| stat_of(&n));
		self.answer(res)
	}

	fn access(&mut self, path: &BStr, mode: Access) -> FsPoll<()> {
		let res = self.node(path).and_then(|n| {
			let bits = match n {
				Node::File { mode, .. } | Node::Dir { mode } => mode,
				Node::Null => 0o666,
				Node::Fifo { mode, .. } => mode,
				Node::Link { .. } => 0,
			};
			let need = [(Access::READ, 0o444), (Access::WRITE, 0o222), (Access::EXEC, 0o111)];
			if need
				.iter()
				.all(|&(a, b)| !mode.contains(a) || bits & b != 0)
			{
				Ok(())
			} else {
				Err(io::ErrorKind::PermissionDenied.into())
			}
		});
		self.answer(res)
	}

	fn read_dir(&mut self, path: &BStr) -> FsPoll<Box<dyn DirIter>> {
		let res = match self.entry(path, Follow::Always) {
			Ok((dir, Node::Dir { .. })) => {
				let mut prefix = dir;
				if !prefix.ends_with(b"/") {
					prefix.push(b'/');
				}
				let entries: VecDeque<DirEntry> = self
					.nodes
					.lock()
					.iter()
					.filter_map(|(p, n)| {
						let name = p.strip_prefix(prefix.as_slice())?;
						(!name.is_empty() && !name.contains(&b'/'))
							.then(|| DirEntry { name: BString::from(name), kind: Some(stat_of(n).kind) })
					})
					.collect();
				Ok(Box::new(MemDir(entries)) as Box<dyn DirIter>)
			},
			Ok((_, Node::File { .. } | Node::Null | Node::Fifo { .. } | Node::Link { .. })) => {
				Err(io::ErrorKind::NotADirectory.into())
			},
			Err(e) => Err(e),
		};
		self.answer(res)
	}

	fn readlink(&mut self, path: &BStr) -> FsPoll<BString> {
		let res = match self.lnode(path) {
			Ok(Node::Link { target }) => Ok(target),
			Ok(_) => Err(io::ErrorKind::InvalidInput.into()),
			Err(e) => Err(e),
		};
		self.answer(res)
	}

	fn realpath(&mut self, path: &BStr) -> FsPoll<BString> {
		let res = self.entry(path, Follow::Always).map(|(mut key, _)| {
			// A drive's root is keyed `C:`, which names the drive's working
			// directory as a path: its real path is `C:/`.
			if matches!(key.as_slice(), [d, b':'] if d.is_ascii_alphabetic()) {
				key.push(b'/');
			}
			// Windows' real path is verbatim (`\\?\C:\x`), and its plain
			// spelling names the same file but where a component is one
			// Windows rewrites in a plain path (`t.`; `plain_windows_path`):
			// there the answer stays verbatim, as Windows gives it.
			let verbatim = match key.as_slice() {
				[d, b':', b'/', ..] if d.is_ascii_alphabetic() => {
					Some([br"\\?\".as_slice(), key.as_slice()].concat())
				},
				[b'/', b'/', rest @ ..] => Some([br"\\?\UNC\".as_slice(), rest].concat()),
				_ => None,
			}
			.map(|v| v.replace(b"/", b"\\"));
			match verbatim {
				Some(v) if matches!(crate::bash::fs::plain_windows_path(&v), Cow::Borrowed(_)) => {
					v.into()
				},
				_ => key,
			}
		});
		self.answer(res)
	}

	fn mkfifo_or_temp(&mut self, _purpose: TempPurpose) -> FsPoll<TempNode> {
		let n = self.temp_seq.fetch_add(1, Ordering::Relaxed);
		let path = format!("/tmp/obash-mem-{n}");
		self.add_file(&path, b"", 0o600);
		self.answer(Ok(TempNode { path: path.into(), fifo: false }))
	}

	fn chdir_check(&mut self, path: &BStr) -> FsPoll<()> {
		let res = match self.node(path) {
			Ok(Node::Dir { .. }) => Ok(()),
			Ok(Node::File { .. } | Node::Null | Node::Fifo { .. } | Node::Link { .. }) => {
				Err(io::ErrorKind::NotADirectory.into())
			},
			Err(e) => Err(e),
		};
		self.answer(res)
	}

	fn unlink(&mut self, path: &BStr) -> FsPoll<()> {
		let res = {
			let mut nodes = self.nodes.lock();
			match lookup(&nodes, path, Follow::Never) {
				Err(e) => Err(e),
				// `unlink("dir/.")`: Linux's `EISDIR`.
				Ok(found) if found.last != Last::Name => Err(io::ErrorKind::IsADirectory.into()),
				Ok(found) => match nodes.get(found.key.as_slice()) {
					Some(Node::Dir { .. }) => Err(io::ErrorKind::IsADirectory.into()),
					Some(_) if found.slash => Err(io::ErrorKind::NotADirectory.into()),
					Some(_) => {
						nodes.remove(found.key.as_slice());
						Ok(())
					},
					None => Err(io::ErrorKind::NotFound.into()),
				},
			}
		};
		self.answer(res)
	}

	fn rename(&mut self, from: &BStr, to: &BStr) -> FsPoll<()> {
		let res = (|| {
			let mut nodes = self.nodes.lock();
			let (src, dst) =
				(lookup(&nodes, from, Follow::Never)?, lookup(&nodes, to, Follow::Never)?);
			if src.last != Last::Name || dst.last != Last::Name {
				return Err(busy());
			}
			let (from, to) = (src.key.as_slice(), dst.key.as_slice());
			// A name ending in `/` needs a directory to move.
			if (src.slash || dst.slash)
				&& nodes
					.get(from)
					.is_some_and(|n| !matches!(n, Node::Dir { .. }))
			{
				return Err(io::ErrorKind::NotADirectory.into());
			}
			match (nodes.get(from), nodes.get(to)) {
				(None, _) => Err(io::ErrorKind::NotFound.into()),
				// One name for both: nothing to do (POSIX).
				_ if from == to => Ok(()),
				_ if !matches!(nodes.get(parent(to)), Some(Node::Dir { .. })) => {
					Err(io::ErrorKind::NotFound.into())
				},
				(Some(Node::Dir { .. }), Some(n)) if !matches!(n, Node::Dir { .. }) => {
					Err(io::ErrorKind::NotADirectory.into())
				},
				(Some(n), Some(Node::Dir { .. })) if !matches!(n, Node::Dir { .. }) => {
					Err(io::ErrorKind::IsADirectory.into())
				},
				(Some(Node::Dir { .. }), Some(Node::Dir { .. })) if has_children(&nodes, to) => {
					Err(io::ErrorKind::DirectoryNotEmpty.into())
				},
				_ if to.starts_with(from) && to.get(from.len()) == Some(&b'/') => {
					Err(io::ErrorKind::InvalidInput.into())
				},
				_ => {
					// The node and, for a directory, everything under it.
					let mut prefix = BString::from(from);
					prefix.push(b'/');
					let moved: Vec<BString> = nodes
						.keys()
						.filter(|k| k.as_slice() == from || k.starts_with(prefix.as_slice()))
						.cloned()
						.collect();
					for key in moved {
						if let Some(node) = nodes.remove(&key) {
							let mut dest = BString::from(to);
							dest.extend_from_slice(&key[from.len()..]);
							nodes.insert(dest, node);
						}
					}
					Ok(())
				},
			}
		})();
		self.answer(res)
	}

	fn symlink(&mut self, target: &BStr, path: &BStr) -> FsPoll<()> {
		let res = {
			let mut nodes = self.nodes.lock();
			match lookup(&nodes, path, Follow::Never) {
				Err(e) => Err(e),
				Ok(found) if found.last != Last::Name || nodes.contains_key(found.key.as_slice()) => {
					Err(io::ErrorKind::AlreadyExists.into())
				},
				// A new name ending in `/` would be a directory.
				Ok(found)
					if found.slash
						|| !matches!(nodes.get(parent(&found.key)), Some(Node::Dir { .. })) =>
				{
					Err(io::ErrorKind::NotFound.into())
				},
				Ok(found) => {
					nodes.insert(found.key, Node::Link { target: BString::from(target) });
					Ok(())
				},
			}
		};
		self.answer(res)
	}

	fn link(&mut self, from: &BStr, to: &BStr) -> FsPoll<()> {
		let res = match self.lnode(from) {
			Ok(node) => {
				let mut nodes = self.nodes.lock();
				match lookup(&nodes, to, Follow::Never) {
					Err(e) => Err(e),
					Ok(found)
						if found.last != Last::Name || nodes.contains_key(found.key.as_slice()) =>
					{
						Err(io::ErrorKind::AlreadyExists.into())
					},
					Ok(found)
						if found.slash
							|| !matches!(nodes.get(parent(&found.key)), Some(Node::Dir { .. })) =>
					{
						Err(io::ErrorKind::NotFound.into())
					},
					// A directory takes no second name (Linux's `EPERM`).
					Ok(_) if matches!(node, Node::Dir { .. }) => {
						Err(io::Error::new(io::ErrorKind::PermissionDenied, "Operation not permitted"))
					},
					Ok(found) => {
						// Files share their data, as hard links do.
						nodes.insert(found.key, node);
						Ok(())
					},
				}
			},
			Err(e) => Err(e),
		};
		self.answer(res)
	}

	fn mkdir(&mut self, path: &BStr, mode: u32) -> FsPoll<()> {
		let res = {
			let mut nodes = self.nodes.lock();
			match lookup(&nodes, path, Follow::Never) {
				Err(e) => Err(e),
				// `mkdir("dir/.")`: Linux's `EEXIST`.
				Ok(found) if found.last != Last::Name || nodes.contains_key(found.key.as_slice()) => {
					Err(io::ErrorKind::AlreadyExists.into())
				},
				Ok(found) => match nodes.get(parent(&found.key)) {
					Some(Node::Dir { .. }) => {
						nodes.insert(found.key, Node::Dir { mode: mode & 0o7777 });
						Ok(())
					},
					Some(_) => Err(io::ErrorKind::NotADirectory.into()),
					None => Err(io::ErrorKind::NotFound.into()),
				},
			}
		};
		self.answer(res)
	}

	fn rmdir(&mut self, path: &BStr) -> FsPoll<()> {
		let res = {
			let mut nodes = self.nodes.lock();
			match lookup(&nodes, path, Follow::Never) {
				Err(e) => Err(e),
				// Linux: `rmdir("dir/.")` is `EINVAL`, `rmdir("dir/..")`
				// `ENOTEMPTY`, `rmdir("/")` `EBUSY`.
				Ok(Found { last: Last::Dot, .. }) => Err(io::ErrorKind::InvalidInput.into()),
				Ok(Found { last: Last::DotDot, .. }) => Err(io::ErrorKind::DirectoryNotEmpty.into()),
				Ok(Found { last: Last::Root, .. }) => Err(busy()),
				Ok(Found { key, .. }) => match nodes.get(key.as_slice()) {
					Some(Node::Dir { .. }) if has_children(&nodes, &key) => {
						Err(io::ErrorKind::DirectoryNotEmpty.into())
					},
					Some(Node::Dir { .. }) => {
						nodes.remove(key.as_slice());
						Ok(())
					},
					Some(_) => Err(io::ErrorKind::NotADirectory.into()),
					None => Err(io::ErrorKind::NotFound.into()),
				},
			}
		};
		self.answer(res)
	}

	fn chmod(&mut self, path: &BStr, mode: u32) -> FsPoll<()> {
		let res = self.update(path, |node| match node {
			Node::File { mode: m, .. } | Node::Dir { mode: m } | Node::Fifo { mode: m, .. } => {
				*m = mode & 0o7777;
				Ok(())
			},
			// `/dev/null` keeps its bits; a dangling link has no target.
			Node::Null => Ok(()),
			Node::Link { .. } => Err(io::ErrorKind::NotFound.into()),
		});
		self.answer(res)
	}

	fn sync(&mut self) -> FsPoll<()> {
		// Nothing is buffered on the way to memory.
		self.answer(Ok(()))
	}

	fn lock(&mut self, path: &BStr) -> FsPoll<Box<dyn File>> {
		let resolved = match self.entry(path, Follow::Always) {
			Ok((key, _)) => key,
			Err(e) => return self.answer(Err(e)),
		};
		let res = if self.locks.lock().contains(&resolved) {
			Err(io::ErrorKind::WouldBlock.into())
		} else {
			self
				.open_now(&resolved, OpenFlags::READ.with(OpenFlags::WRITE), 0)
				.map(|file| {
					self.locks.lock().insert(resolved.clone());
					Box::new(LockedFile { file, locks: Arc::clone(&self.locks), path: resolved })
						as Box<dyn File>
				})
		};
		self.answer(res)
	}

	fn user_db(&mut self, query: &PwQuery) -> FsPoll<Vec<PwEntry>> {
		let users = self.users.lock().clone();
		let res = if users.is_empty() {
			Err(io::ErrorKind::Unsupported.into())
		} else {
			Ok(users
				.into_iter()
				.filter(|u| match query {
					PwQuery::UserName(n) => u.name == *n,
					PwQuery::Uid(id) => u.id == *id,
					PwQuery::AllUsers => true,
					PwQuery::GroupName(_) | PwQuery::Gid(_) => false,
				})
				.collect())
		};
		self.answer(res)
	}
}

/// A file a [`Fs::lock`] holds; dropping it releases the lock.
struct LockedFile {
	file:  Box<dyn File>,
	locks: Arc<Mutex<std::collections::BTreeSet<BString>>>,
	path:  BString,
}

impl Drop for LockedFile {
	fn drop(&mut self) {
		self.locks.lock().remove(&self.path);
	}
}

impl File for LockedFile {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.file.poll_read(cx, buf)
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.file.poll_write(cx, buf)
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.file.poll_flush(cx)
	}

	fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
		self.file.seek(pos)
	}

	fn kind(&self) -> FileKind {
		FileKind::Regular
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		self.file.dup()
	}
}

#[cfg(test)]
mod tests {
	use std::task::Wake;

	use super::*;

	struct Unpark(thread::Thread);

	impl Wake for Unpark {
		fn wake(self: Arc<Self>) {
			self.0.unpark();
		}
	}

	fn resolve<T>(p: FsPoll<T>) -> io::Result<T> {
		match p {
			FsPoll::Ready(r) => r,
			FsPoll::Pending(mut f) => {
				let waker = Waker::from(Arc::new(Unpark(thread::current())));
				let mut cx = Context::from_waker(&waker);
				loop {
					if let Poll::Ready(r) = f.poll(&mut cx) {
						return r;
					}
					thread::park_timeout(Duration::from_millis(20));
				}
			},
		}
	}

	#[test]
	fn full_latency_makes_every_operation_pending_but_correct() {
		let mut fs = MemFs::with_latency(7, 1.0, 3);
		fs.add_file("/bin/tool", b"x", 0o755);
		assert!(matches!(fs.stat(b"/bin/tool".as_bstr(), true), FsPoll::Pending(_)));
		assert_eq!(resolve(fs.stat(b"/bin/tool".as_bstr(), true)).unwrap().kind, StatKind::File);
		assert!(resolve(fs.access(b"/bin/tool".as_bstr(), Access::EXEC)).is_ok());
		assert_eq!(
			resolve(fs.stat(b"/nope".as_bstr(), true))
				.unwrap_err()
				.kind(),
			io::ErrorKind::NotFound
		);
		assert_eq!(fs.pending_count(), 4);
	}

	/// An answer drawn as pending is `Pending` at its first poll however late
	/// that poll comes, so a test that builds on the wait (a redirection
	/// left to the spawned process, `testkit::suites::bang_pid`) sees it on
	/// a loaded machine too.
	#[test]
	fn a_pending_answer_is_pending_at_its_first_poll() {
		let fs = MemFs::with_latency(7, 1.0, 0);
		let FsPoll::Pending(mut p) = fs.answer(Ok(7)) else {
			panic!("p_pending 1.0 answers Pending");
		};
		// Far past the 0 ms delay, as a busy machine may poll.
		thread::sleep(Duration::from_millis(50));
		let waker = Waker::from(Arc::new(Unpark(thread::current())));
		let mut cx = Context::from_waker(&waker);
		assert!(p.poll(&mut cx).is_pending(), "the first poll of a pending answer");
		loop {
			if let Poll::Ready(r) = p.poll(&mut cx) {
				assert_eq!(r.unwrap(), 7);
				break;
			}
			thread::park_timeout(Duration::from_millis(20));
		}
	}

	#[test]
	fn an_answer_is_pending_on_its_first_poll_though_its_timer_fired() {
		struct Count(AtomicU64);

		impl Wake for Count {
			fn wake(self: Arc<Self>) {
				self.0.fetch_add(1, Ordering::Relaxed);
			}
		}

		for answer in [Ok(()), Err(io::ErrorKind::NotFound)] {
			let mut p = Delayed::start(answer.map_err(io::Error::from), 0);
			// The timer thread is gone: it marked the answer ready, with no waker
			// to take.
			while Arc::strong_count(&p.waker) > 1 {
				thread::yield_now();
			}
			std::sync::atomic::fence(Ordering::Acquire);
			let wakes = Arc::new(Count(AtomicU64::new(0)));
			let waker = Waker::from(Arc::clone(&wakes));
			let mut cx = Context::from_waker(&waker);
			assert!(p.poll(&mut cx).is_pending(), "{answer:?}");
			assert_eq!(wakes.0.load(Ordering::Relaxed), 1, "the poller is told to come back");
			let Poll::Ready(got) = p.poll(&mut cx) else {
				panic!("{answer:?} is not there at the second poll");
			};
			assert_eq!(got.map_err(|error| error.kind()), answer);
		}
	}

	#[test]
	fn access_checks_mode_bits() {
		let mut fs = MemFs::new();
		fs.add_file("/a", b"", 0o644);
		assert_eq!(
			resolve(fs.access(b"/a".as_bstr(), Access::EXEC))
				.unwrap_err()
				.kind(),
			io::ErrorKind::PermissionDenied
		);
		assert!(resolve(fs.access(b"/a".as_bstr(), Access::READ)).is_ok());
	}

	#[test]
	fn injected_faults_surface_as_their_errno_text() {
		let mut fs = MemFs::new().with_faults(1.0, &[FaultKind::Eio]);
		let err = resolve(fs.stat(b"/".as_bstr(), true)).unwrap_err();
		assert_eq!(crate::bash::diag::strerror(&err), "Input/output error");
		let mut fs = MemFs::new().with_faults(1.0, &[FaultKind::Enospc]);
		let err = resolve(fs.stat(b"/".as_bstr(), true)).unwrap_err();
		assert_eq!(crate::bash::diag::strerror(&err), "No space left on device");
	}

	#[test]
	fn directories_list_direct_children_only() {
		let mut fs = MemFs::new();
		fs.add_file("/d/a", b"", 0o644);
		fs.add_file("/d/sub/b", b"", 0o644);
		let mut it = resolve(fs.read_dir(b"/d".as_bstr())).unwrap();
		let waker = Waker::noop();
		let mut cx = Context::from_waker(waker);
		let mut names = Vec::new();
		while let Poll::Ready(Some(Ok(e))) = it.poll_next(&mut cx) {
			names.push(e.name.to_string());
		}
		assert_eq!(names, ["a", "sub"]);
	}

	#[test]
	fn create_truncate_and_append() {
		let mut fs = MemFs::new();
		let waker = Waker::noop();
		let mut cx = Context::from_waker(waker);
		let w = OpenFlags::WRITE.with(OpenFlags::CREATE);
		let mut f = resolve(fs.open(b"/tmp/x".as_bstr(), w.with(OpenFlags::TRUNC), 0o644)).unwrap();
		let _ = f.poll_write(&mut cx, b"abc");
		let mut f = resolve(fs.open(b"/tmp/x".as_bstr(), w.with(OpenFlags::APPEND), 0o644)).unwrap();
		let _ = f.poll_write(&mut cx, b"de");
		assert_eq!(fs.read("/tmp/x").unwrap(), b"abcde");
		assert!(resolve(fs.open(b"/missing/x".as_bstr(), w, 0o644)).is_err());
	}

	/// An empty path names no file ([`Fs`]): nothing creates a node for it.
	#[test]
	fn an_empty_path_names_no_file() {
		let mut fs = MemFs::new();
		fs.add_file("/a", b"", 0o644);
		let empty = b"".as_bstr();
		let notfound = |r: io::Result<()>| r.unwrap_err().kind() == io::ErrorKind::NotFound;
		let w = OpenFlags::WRITE.with(OpenFlags::CREATE);
		assert!(notfound(resolve(fs.open(empty, w, 0o644)).map(drop)));
		assert!(notfound(resolve(fs.mkdir(empty, 0o755))));
		assert!(notfound(resolve(fs.symlink(b"/a".as_bstr(), empty))));
		assert!(notfound(resolve(fs.link(b"/a".as_bstr(), empty))));
		assert!(notfound(resolve(fs.rename(b"/a".as_bstr(), empty))));
		assert!(notfound(resolve(fs.stat(empty, true)).map(drop)));
		assert!(!fs.nodes.lock().contains_key(b"".as_slice()));
		assert!(fs.read("/a").is_some());
	}
}
