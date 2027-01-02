//! The pollable filesystem seam.
//!
//! Every filesystem operation returns [`FsPoll`]: `Ready` when the answer
//! needs no wait (in memory, cached, a local-disk syscall), `Pending` with a
//! [`FsPending`] future otherwise. The engine never expects a synchronous
//! answer: on `Pending` it parks the virtual process with
//! [`WaitKey::Fs`](crate::bash::WaitKey::Fs) and keeps running the others.
//!
//! **No method of [`Fs`], [`FsPending`], [`DirIter`] or [`File`] may block the
//! calling thread.** A host whose backing store can stall (network, a VFS
//! future) returns `Pending` and wakes the waker of the `Context` it was polled
//! with — the engine's [`Shell::wake`](crate::bash::Shell::wake) waker.

pub use std::io::SeekFrom;
use std::{
	io,
	task::{Context, Poll},
};

use bstr::{BStr, BString};
use serde::{Deserialize, Serialize};

use crate::bash::host::OsHandle;

/// Length of the `scheme://` root of `path` when it is a URL path: an RFC
/// 3986 scheme of at least two characters (so `C://x` stays a Windows drive
/// path) followed by `://`.
///
/// The engine treats a URL path as absolute (redirections, `cd`, `source`,
/// command names with a slash), and `..` never climbs above its root (`cd`);
/// a relative name under a URL working directory joins it with `/`. What it
/// names is up to the host's [`Fs`]: a virtual filesystem serves `skill://x`,
/// an OS filesystem refuses it as not found.
pub fn url_root_len(path: &[u8]) -> Option<usize> {
	let colon = path.iter().position(|&b| b == b':')?;
	if colon < 2 || !path[0].is_ascii_alphabetic() {
		return None;
	}
	if !path[1..colon]
		.iter()
		.all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
	{
		return None;
	}
	path[colon..].starts_with(b"://").then_some(colon + 3)
}

/// An MSYS drive alias (`/c/x`, `/mnt/c/x`) in the engine's Windows spelling
/// `C:/x`; `None` for any other path.
///
/// The engine applies it on Windows wherever it makes a name absolute, so
/// command names, redirections, `test` and `cd` reach the drive the alias
/// names ([`omp_vfs::msys_drive`] parses it).
pub fn msys_drive_path(path: &[u8]) -> Option<BString> {
	let (letter, tail) = omp_vfs::msys_drive(path)?;
	let mut out = BString::from(vec![letter, b':', b'/']);
	out.extend_from_slice(tail);
	Some(out)
}

/// A Windows path without the verbatim prefix `canonicalize` puts on drive
/// and share paths, as a user and `$PWD` spell it.
///
/// `\\?\C:\x` becomes `C:\x`, `\\?\UNC\srv\share\x` becomes
/// `\\srv\share\x`. The prefix stays where the plain spelling names another
/// file or none: other verbatim forms (`\\?\Volume{…}\x`), a component
/// Windows rewrites in a plain path (a device name such as `nul` or `com1`,
/// a trailing `.` or space), a path over `MAX_PATH`.
pub fn plain_windows_path(path: &[u8]) -> std::borrow::Cow<'_, [u8]> {
	use std::borrow::Cow;
	let plain = if let Some(unc) = path.strip_prefix(br"\\?\UNC\") {
		[br"\\".as_slice(), unc].concat()
	} else if let Some(rest) = path.strip_prefix(br"\\?\")
		&& let [drive, b':', b'\\', ..] = rest
		&& drive.is_ascii_alphabetic()
	{
		rest.to_vec()
	} else {
		return Cow::Borrowed(path);
	};
	/// Device names Windows finds in any directory of a plain path.
	const DEVICES: [&[u8]; 4] = [b"con", b"prn", b"aux", b"nul"];
	let rewritten = |c: &&[u8]| {
		let base = c.split(|&b| b == b'.').next().unwrap_or_default();
		let base = base.trim_ascii_end();
		matches!(c.last(), Some(b'.' | b' '))
			|| DEVICES.iter().any(|d| base.eq_ignore_ascii_case(d))
			|| (base.len() == 4
				&& (base[..3].eq_ignore_ascii_case(b"com") || base[..3].eq_ignore_ascii_case(b"lpt"))
				&& matches!(base[3], b'1'..=b'9'))
	};
	// `MAX_PATH` counts the terminating NUL.
	if plain.len() >= 260 || plain.split(|&b| b == b'\\').any(|c| rewritten(&c)) {
		Cow::Borrowed(path)
	} else {
		Cow::Owned(plain)
	}
}

/// Result of starting a filesystem operation.
pub enum FsPoll<T> {
	/// The answer is available now.
	Ready(io::Result<T>),
	/// The answer arrives later; poll it with the engine waker. Dropping it
	/// requests cancellation.
	Pending(Box<dyn FsPending<T>>),
}

/// An in-flight filesystem operation.
pub trait FsPending<T>: Send {
	/// Poll for the result; must not block.
	fn poll(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<T>>;

	/// Whether dropping this operation and issuing it again later is
	/// invisible to everyone else: a suspend drops such operations and a
	/// restore re-issues them; others are left running and a snapshot
	/// reports them lost. A FIFO open is not: it is a rendezvous with the
	/// other end.
	fn reissuable(&self) -> bool {
		true
	}
}

/// Filesystem as the engine sees it.
///
/// Paths are absolute and normalized (the engine applies its per-vproc cwd
/// and resolves `..` logically unless `set -P`). A `scheme://` name (an RFC
/// 3986 scheme of two or more characters) counts as absolute and reaches the
/// filesystem as written, relative names under such a working directory join
/// it with `/` ([`url_root_len`]). An empty path (an empty word: `< ""`)
/// names no file: every operation on it fails with `NotFound` (`ENOENT`), as
/// the kernel's do.
///
/// Device paths (`/dev/null`, `/dev/fd/N`, `/dev/tcp/…`, host devices) are
/// ordinary [`Fs::open`] results with the matching [`FileKind`].
pub trait Fs {
	/// Open a file (redirections, `source`, here-document spill).
	fn open(&mut self, path: &BStr, flags: OpenFlags, mode: u32) -> FsPoll<Box<dyn File>>;
	/// `stat`/`lstat` (`test -f`, PATH search, glob).
	fn stat(&mut self, path: &BStr, follow: bool) -> FsPoll<Stat>;
	/// `access(2)` (`test -r/-w/-x`, PATH search).
	fn access(&mut self, path: &BStr, mode: Access) -> FsPoll<()>;
	/// Open a directory for listing (glob, `cd -P`, completion of PATH hash).
	fn read_dir(&mut self, path: &BStr) -> FsPoll<Box<dyn DirIter>>;
	/// Read a symlink's target.
	fn readlink(&mut self, path: &BStr) -> FsPoll<BString>;
	/// Canonical physical path (`pwd -P`, `cd -P`).
	fn realpath(&mut self, path: &BStr) -> FsPoll<BString>;
	/// The host file a `scheme://` path is an alias of (`skill://x/run.sh`
	/// stored at `/home/u/skills/x/run.sh`): the file a nested shell runs a
	/// URL script as. `Unsupported` (the default) when `path` aliases none:
	/// the filesystem only serves it, or has no such paths.
	fn backing_path(&mut self, _path: &BStr) -> FsPoll<BString> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// Create a FIFO or temp file (`<( )` on Windows, here-document spill).
	fn mkfifo_or_temp(&mut self, purpose: TempPurpose) -> FsPoll<TempNode>;
	/// Validate a `cd` target; the engine itself owns the cwd.
	fn chdir_check(&mut self, path: &BStr) -> FsPoll<()>;
	/// `unlink(2)` (HISTFILE lock and `.new` files). Hosts that cannot
	/// remove files refuse with `Unsupported`.
	fn unlink(&mut self, _path: &BStr) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `rename(2)`: replace `to` by `from` (HISTFILE save by copy).
	fn rename(&mut self, _from: &BStr, _to: &BStr) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `symlink(2)`: create `path` as a symbolic link holding `target`
	/// (zsh's HISTFILE `.LOCK`); `AlreadyExists` when `path` exists.
	fn symlink(&mut self, _target: &BStr, _path: &BStr) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `link(2)`: create the hard link `to` of `from`; `AlreadyExists`
	/// when `to` exists.
	fn link(&mut self, _from: &BStr, _to: &BStr) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// Open `path` for reading and writing and take an exclusive
	/// whole-file record lock on it without waiting (`fcntl(F_SETLK)`
	/// with `F_WRLCK`, zsh's `histfcntllock`): `WouldBlock` while another
	/// process holds one. The lock lasts as long as the returned file.
	fn lock(&mut self, _path: &BStr) -> FsPoll<Box<dyn File>> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// Take (or release) a whole-file record lock on the open file `file`
	/// without waiting (`fcntl(F_SETLK)`, zsh's `zsystem flock`):
	/// `WouldBlock` while another process holds a conflicting lock. The
	/// lock lasts until it is released or the process closes a descriptor
	/// of the file.
	fn lock_fd(&mut self, _file: OsHandle, _lock: FdLock) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `mkdir(2)` of `path` with exactly the permission bits `mode` (zsh's
	/// `mkdir` builtin clears the umask around the call, so no mask applies);
	/// `AlreadyExists` when `path` exists.
	fn mkdir(&mut self, _path: &BStr, _mode: u32) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `rmdir(2)`: remove the empty directory `path`.
	fn rmdir(&mut self, _path: &BStr) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `chmod(2)`: set the permission bits (`0o7777`) of `path`, following
	/// symbolic links.
	fn chmod(&mut self, _path: &BStr, _mode: u32) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `chown(2)` (`follow`) or `lchown(2)`: set the owner and/or group of
	/// `path`; `None` leaves that id unchanged.
	fn chown(
		&mut self,
		_path: &BStr,
		_uid: Option<u32>,
		_gid: Option<u32>,
		_follow: bool,
	) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `sync(2)`: schedule every buffered write to reach its device.
	fn sync(&mut self) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `getxattr(2)`: the value of the extended attribute `name` of `path`
	/// (`follow = false`: of a symbolic link itself, `XATTR_NOFOLLOW`).
	fn getxattr(&mut self, _path: &BStr, _name: &BStr, _follow: bool) -> FsPoll<BString> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `setxattr(2)`: create or replace the extended attribute `name`.
	fn setxattr(&mut self, _path: &BStr, _name: &BStr, _value: &[u8], _follow: bool) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `removexattr(2)`: remove the extended attribute `name`.
	fn removexattr(&mut self, _path: &BStr, _name: &BStr, _follow: bool) -> FsPoll<()> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// `listxattr(2)`: the names of the extended attributes of `path`, in
	/// the order the system lists them.
	fn listxattr(&mut self, _path: &BStr, _follow: bool) -> FsPoll<Vec<BString>> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
	/// The user and group database (`getpwnam`, `getpwuid`, `getgrnam`,
	/// `getgrgid`, the `getpwent` walk): the matching entries, none when
	/// there is no such user or group.
	fn user_db(&mut self, _query: &PwQuery) -> FsPoll<Vec<PwEntry>> {
		FsPoll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}
}

/// A lookup in the user or group database ([`Fs::user_db`]).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PwQuery {
	/// `getpwnam`: the user called this.
	UserName(BString),
	/// `getpwuid`: the user with this uid.
	Uid(u32),
	/// `getgrnam`: the group called this.
	GroupName(BString),
	/// `getgrgid`: the group with this gid.
	Gid(u32),
	/// `setpwent`/`getpwent`: every user, in database order.
	AllUsers,
}

/// A user or group database entry ([`Fs::user_db`]).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PwEntry {
	/// User or group name.
	pub name:  BString,
	/// The uid of a user, the gid of a group.
	pub id:    u32,
	/// A user's primary group; a group's own gid.
	pub gid:   u32,
	/// A user's home directory (empty for a group).
	pub dir:   BString,
	/// A user's login shell (empty for a group).
	pub shell: BString,
}

/// A whole-file record lock operation of [`Fs::lock_fd`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FdLock {
	/// A shared lock (`F_RDLCK`).
	Shared,
	/// An exclusive lock (`F_WRLCK`).
	Exclusive,
	/// Release the process's lock (`F_UNLCK`).
	Unlock,
}

/// Directory listing iterator.
pub trait DirIter: Send {
	/// Next entry, `None` at the end; must not block.
	fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Option<io::Result<DirEntry>>>;
}

/// The wake one waiting `zselect` registered for one of its descriptors
/// ([`File::poll_select`]).
///
/// The waiting operation owns it, so what another operation asks of the
/// same open file (a `zselect -t 0` in a background job that shares it)
/// neither replaces nor drops it; dropped with the operation, it forgets
/// its registration.
#[derive(Debug, Default)]
pub struct SelectWait {
	#[cfg(unix)]
	pub(crate) watch: Option<crate::sys::ReadyWatch>,
}

/// An open file, pipe, terminal or device.
///
/// Reads and writes are partial and pollable; the engine keeps the progress
/// of a partially written buffer in its frames, so a write interrupted by a
/// snapshot resumes after restore.
///
/// Direction contract: a zero-length read or write in a direction the object
/// cannot do fails with `Unsupported` (like `EBADF` on an fd opened the other
/// way); in a direction it can do, it moves nothing and returns `Ok(0)` or
/// `Pending`. Hosts probe this to give an external a one-way OS pipe for an
/// engine-only fd (`/dev/fd/63` of `cat <(…)` must be openable by path).
pub trait File: Send {
	/// Read into `buf`; `Ok(0)` is end of file. Must not block.
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>>;
	/// [`File::poll_read`] for the line editor's key reads: once input is
	/// there, it must not wait in the kernel even if that input goes before
	/// the read takes it (a terminal drops its input as it sends `INT` for a
	/// `^C`). The read is from the object [`File::poll_read`] reads, as its
	/// read is in each other way. Most files read so already.
	fn poll_read_key(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.poll_read(cx, buf)
	}
	/// Write a prefix of `buf`. Must not block. A host file that hands the
	/// bytes to a writer thread reports here no error of that chunk: a writer
	/// that needs it writes with [`File::poll_write_marked`] and settles with
	/// the mark, which only it holds.
	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>>;
	/// Flush buffered writes. The engine does not call it when it closes an
	/// fd. Unlike [`File::poll_settle`], it asks the object behind the file
	/// to flush (a provider's flush is called).
	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>>;
	/// [`File::poll_write`], with the [`Mark`] of the chunk it handed to a
	/// writer thread (`None` when it wrote as it took): the writer settles with
	/// its own marks ([`File::poll_settle_marked`]) to get their errors.
	fn poll_write_marked(
		&mut self,
		cx: &mut Context<'_>,
		buf: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		match self.poll_write(cx, buf) {
			Poll::Ready(Ok(n)) => Poll::Ready(Ok((n, None))),
			Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
			Poll::Pending => Poll::Pending,
		}
	}
	/// Ready once every write this file took is out of the shell: in the
	/// kernel, or failed. It takes no write's error (a writer takes its own
	/// with [`File::poll_settle_marked`]). A file that writes as it takes is
	/// settled at once; a host file that hands writes to a writer thread
	/// waits for it. The engine settles before it counts output as written,
	/// so whatever runs next (an external that inherits the fd, another
	/// writer on the same pipe) comes after it. Unlike [`File::poll_flush`]
	/// this asks nothing of the object behind the file (a provider's flush
	/// is not called).
	fn poll_settle(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}
	/// [`File::poll_settle`] for one writer: Ready once its chunks (`marks`,
	/// from [`File::poll_write_marked`]) are out, with the first error among
	/// them, which it takes. Another writer's error is not returned.
	fn poll_settle_marked(&mut self, cx: &mut Context<'_>, marks: &[Mark]) -> Poll<io::Result<()>> {
		let _ = marks;
		self.poll_settle(cx)
	}
	/// Whether a read would not wait now: input, end of file or an error is
	/// there. The default leaves a waiting reader's wake in place only for a
	/// file whose waits keep every waker. A probe beside a waiting reader
	/// (`$PENDING` while the line editor waits for a key) on a file whose read
	/// wait keeps one waker needs an override that registers no wake and drops
	/// none: Unix `StdFile` has one; the Windows console has none, so its probe
	/// still replaces that reader's waker.
	fn read_ready(&mut self) -> bool {
		self
			.poll_read(&mut Context::from_waker(std::task::Waker::noop()), &mut [])
			.is_ready()
	}
	/// zsh `zselect`'s `select(2)` of this file's own descriptor, for
	/// writing (`write`) or reading, whichever way it is open: `Ready` when
	/// the OS finds it ready now (the driver's answer: a regular file always
	/// is, a full pipe is not writable even though an empty write succeeds,
	/// a terminal open for reading may be writable), else `Pending`. With
	/// `wait`, a `Pending` file registers the context's waker in that
	/// [`SelectWait`] for when it may become ready (none where it never
	/// can); without it, the answer is the present one and nothing is
	/// registered or dropped. The waits of the file's own reads and writes
	/// keep their wakers. `None`, the default, for a file with no
	/// descriptor of its own (an in-memory object), which leaves the answer
	/// to the caller.
	fn poll_select(
		&mut self,
		wait: Option<(&mut Context<'_>, &mut SelectWait)>,
		write: bool,
	) -> Option<Poll<()>> {
		let _ = (wait, write);
		None
	}
	/// Reposition (`<>` redirections, `read -N` on regular files).
	fn seek(&mut self, pos: SeekFrom) -> io::Result<u64>;
	/// What kind of object this is.
	fn kind(&self) -> FileKind;
	/// OS handle to give an external directly; `None` makes the host pump.
	fn os_handle(&self) -> Option<OsHandle>;
	/// The OS handle an external writes through, when it is not
	/// [`Self::os_handle`]: a Windows console reads `CONIN$` and writes
	/// `CONOUT$` (a Unix terminal fd does both).
	fn os_output_handle(&self) -> Option<OsHandle> {
		self.os_handle()
	}
	/// `fstat(2)` of the open object (`zstat -f`); objects with no host
	/// metadata refuse with `Unsupported`.
	fn stat(&self) -> io::Result<Stat> {
		Err(io::ErrorKind::Unsupported.into())
	}
	/// A background unit's replacement for an inherited stdout/stderr. A nested
	/// unit redirects these again, but never redirects a pipe or regular file.
	fn unit_output(&self) -> Option<crate::bash::StdFd> {
		None
	}
	/// Whether writes must pass through the engine to observe visible output.
	fn observes_output(&self) -> bool {
		false
	}
	/// Opaque run-generation/capture identity for sharing an external relay
	/// when stdout and stderr lead to the same visible byte stream.
	fn output_key(&self) -> Option<(usize, i32)> {
		None
	}
	/// Write with an execution identity. Visible stream implementations
	/// observe accepted bytes under the same lock that orders their writes;
	/// ordinary files and pipeline buffers simply forward the operation.
	fn poll_write_tagged(
		&mut self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		_tag: Option<crate::bash::ids::CmdTag>,
	) -> Poll<io::Result<usize>> {
		self.poll_write(cx, bytes)
	}
	/// [`Self::poll_write_marked`] with the execution identity used by
	/// observed visible streams.
	fn poll_write_marked_tagged(
		&mut self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		_tag: Option<crate::bash::ids::CmdTag>,
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		self.poll_write_marked(cx, bytes)
	}
	/// Duplicate (`n>&m` into an external, `exec 3>&1`).
	fn dup(&self) -> io::Result<Box<dyn File>>;
}

/// One chunk a writer thread took for a write ([`File::poll_write_marked`]).
///
/// The chunk's result is kept in its mark and nowhere else, so only the
/// writer holding the mark gets the chunk's error, by settling with it
/// ([`File::poll_settle_marked`]): no other writer, settle or flush can take
/// it, and a mark its writer drops goes away once the thread is done with
/// the chunk. Clones share one result, which the first settle takes. The
/// mark also holds the chunk's bytes, which the thread writes from, so an
/// observer of visible output ([`OutputObservation`]) sees the bytes that
/// reached the kernel without a second copy.
#[derive(Clone)]
pub struct Mark(std::sync::Arc<MarkedChunk>);

struct MarkedChunk {
	bytes: Vec<u8>,
	state: parking_lot::Mutex<MarkedState>,
}

#[derive(Default)]
struct MarkedState {
	/// `Some` once the thread is done with the chunk.
	result:   Option<io::Result<()>>,
	/// Bytes of the chunk the kernel took so far.
	written:  usize,
	/// Who reports those bytes as visible output, until the chunk is done.
	observer: Option<OutputObservation>,
}

/// A visible stream's observer for bytes actually written to the kernel.
/// Closing the run disables it under the same lock used by `emit`.
pub(crate) struct OutputObservation {
	pub events: std::sync::Arc<dyn crate::bash::EventSink>,
	pub active: std::sync::Arc<parking_lot::Mutex<bool>>,
	pub tag:    Option<crate::bash::CmdTag>,
	pub start:  std::time::Instant,
	pub fd:     i32,
}

impl OutputObservation {
	pub(crate) fn emit(&self, bytes: &[u8]) {
		if bytes.is_empty() {
			return;
		}
		let active = self.active.lock();
		if *active {
			let t_ns = u64::try_from(self.start.elapsed().as_nanos()).unwrap_or(u64::MAX);
			self.events.output(self.tag, t_ns, self.fd, bytes);
		}
	}
}

impl std::fmt::Debug for Mark {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Mark")
			.field("done", &self.is_done())
			.finish()
	}
}

impl Mark {
	/// A chunk of `bytes` not written yet.
	pub(crate) fn new(bytes: Vec<u8>) -> Self {
		Self(std::sync::Arc::new(MarkedChunk {
			bytes,
			state: parking_lot::Mutex::new(MarkedState::default()),
		}))
	}

	/// The chunk's bytes, for the thread to write.
	pub(crate) fn bytes(&self) -> &[u8] {
		&self.0.bytes
	}

	/// Record each successful kernel write, including a prefix of a chunk
	/// whose later write fails.
	pub(crate) fn wrote(&self, n: usize) {
		let mut state = self.0.state.lock();
		let begin = state.written;
		state.written += n;
		if let Some(observer) = &state.observer {
			observer.emit(&self.0.bytes[begin..state.written]);
		}
	}

	/// Attach `observer` and report to it what the thread already wrote;
	/// once the chunk is done, nothing more comes.
	pub(crate) fn observe(&self, observer: OutputObservation) {
		let mut state = self.0.state.lock();
		observer.emit(&self.0.bytes[..state.written]);
		if state.result.is_none() {
			state.observer = Some(observer);
		}
	}

	/// The thread is done with the chunk: `Ok` once it is in the kernel,
	/// else the write's error.
	pub(crate) fn finish(&self, result: io::Result<()>) {
		let mut state = self.0.state.lock();
		state.observer = None;
		state.result = Some(result);
	}

	/// Whether the thread is done with the chunk.
	pub(crate) fn is_done(&self) -> bool {
		self.0.state.lock().result.is_some()
	}

	/// The error of a chunk the thread is done with, which it takes: a later
	/// call, or one for a chunk that went out or is not done, gives `Ok`.
	/// Another writer, settle or flush cannot take it.
	pub(crate) fn take_error(&self) -> io::Result<()> {
		let mut state = self.0.state.lock();
		match state.result.take() {
			Some(Err(e)) => {
				state.result = Some(Ok(()));
				Err(e)
			},
			other => {
				state.result = other;
				Ok(())
			},
		}
	}
}

/// Kind of an open [`File`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, strum::VariantNames)]
#[strum(serialize_all = "lowercase")]
pub enum FileKind {
	/// Regular file.
	Regular,
	/// Pipe or FIFO.
	Pipe,
	/// Terminal.
	Tty,
	/// Device (`/dev/null`, a host device).
	Device,
	/// Socket (`/dev/tcp`).
	Socket,
}

crate::bash::packed_names::packed_names!(FileKind);

/// Open flags of [`Fs::open`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct OpenFlags(u16);

impl OpenFlags {
	/// Append on every write.
	pub const APPEND: Self = Self(1 << 4);
	/// Create if missing.
	pub const CREATE: Self = Self(1 << 2);
	/// Fail if it exists (`set -o noclobber`).
	pub const EXCL: Self = Self(1 << 5);
	/// Do not update the access time (`O_NOATIME`; Linux, ignored
	/// elsewhere).
	pub const NOATIME: Self = Self(1 << 8);
	/// Fail on a symbolic link as last component (`O_NOFOLLOW`; zsh's
	/// `sysopen -o nofollow`).
	pub const NOFOLLOW: Self = Self(1 << 6);
	/// Non-blocking open and I/O (`O_NONBLOCK`).
	pub const NONBLOCK: Self = Self(1 << 9);
	/// Open for reading.
	pub const READ: Self = Self(1);
	/// Synchronous writes (`O_SYNC`).
	pub const SYNC: Self = Self(1 << 7);
	/// Truncate to zero length.
	pub const TRUNC: Self = Self(1 << 3);
	/// Open for writing.
	pub const WRITE: Self = Self(1 << 1);

	/// Union of two flag sets.
	pub const fn with(self, other: Self) -> Self {
		Self(self.0 | other.0)
	}

	/// These flags without those of `other`.
	#[must_use]
	pub const fn without(self, other: Self) -> Self {
		Self(self.0 & !other.0)
	}

	/// Whether every flag of `other` is set.
	pub const fn contains(self, other: Self) -> bool {
		self.0 & other.0 == other.0
	}

	/// Whether the open changes the filesystem (create, truncate, append,
	/// exclusive). Such opens are never dropped by a suspend.
	pub const fn is_mutating(self) -> bool {
		self.0 & (Self::CREATE.0 | Self::TRUNC.0 | Self::APPEND.0 | Self::EXCL.0) != 0
	}
}

/// `access(2)` mode of [`Fs::access`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Access(u8);

impl Access {
	/// Executable / searchable.
	pub const EXEC: Self = Self(1 << 2);
	/// Existence only.
	pub const EXISTS: Self = Self(0);
	/// Readable.
	pub const READ: Self = Self(1);
	/// Writable.
	pub const WRITE: Self = Self(1 << 1);

	/// Union of two modes.
	pub const fn with(self, other: Self) -> Self {
		Self(self.0 | other.0)
	}

	/// Whether every bit of `other` is requested.
	pub const fn contains(self, other: Self) -> bool {
		self.0 & other.0 == other.0
	}
}

/// File type in [`Stat`] and [`DirEntry`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, strum::VariantNames)]
#[strum(serialize_all = "lowercase")]
pub enum StatKind {
	/// Regular file.
	File,
	/// Directory.
	Dir,
	/// Symbolic link (only with `follow = false`).
	Symlink,
	/// FIFO.
	Fifo,
	/// Socket.
	Socket,
	/// Character device.
	CharDev,
	/// Block device.
	BlockDev,
}

crate::bash::packed_names::packed_names!(StatKind);

/// File metadata (`test` operators, PATH search, glob).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Stat {
	/// File type.
	pub kind:     StatKind,
	/// Permission and mode bits (`0o7777` incl. setuid/setgid/sticky).
	pub mode:     u32,
	/// Size in bytes.
	pub size:     u64,
	/// Owner uid.
	pub uid:      u32,
	/// Owner gid.
	pub gid:      u32,
	/// Device id (`-ef`).
	pub dev:      u64,
	/// Inode (`-ef`).
	pub ino:      u64,
	/// Link count.
	pub nlink:    u64,
	/// Modification time, ns since the Unix epoch (`-nt`, `-ot`).
	pub mtime_ns: i64,
	/// Access time, ns since the Unix epoch (`-N`).
	pub atime_ns: i64,
	/// Status-change time, ns since the Unix epoch (`GLOBSORT=ctime`). On
	/// Windows the creation time.
	pub ctime_ns: i64,
	/// Allocated 512-byte blocks, as `st_blocks` (`GLOBSORT=blocks`). On
	/// Windows `ceil(size / 512)`.
	pub blocks:   u64,
	/// Device id a character or block device node stands for (`st_rdev`,
	/// `zstat +rdev`); 0 for anything else.
	pub rdev:     u64,
	/// Preferred I/O block size (`st_blksize`, `zstat +blksize`).
	pub blksize:  u64,
}

impl Stat {
	/// Whether `self` and `other` are the same file: the same device and inode
	/// (`test -ef`). Where the filesystem gives no inode (`ino` 0, as for every
	/// file of the OS filesystem on Windows), any two files compare the same.
	pub const fn same_file(&self, other: &Self) -> bool {
		self.dev == other.dev && self.ino == other.ino
	}
}

/// One directory entry.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct DirEntry {
	/// Entry name (no slash).
	pub name: BString,
	/// File type when the listing provides it cheaply.
	pub kind: Option<StatKind>,
}

/// Why the engine needs a FIFO or temp file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TempPurpose {
	/// Process substitution; `output` for `>( )`.
	ProcSub {
		/// `>( )` rather than `<( )`.
		output: bool,
	},
	/// Here-document too large for a pipe.
	HereDoc,
}

/// A created FIFO or temp file.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TempNode {
	/// Absolute path to hand to the consumer.
	pub path: BString,
	/// A FIFO rather than a regular temp file.
	pub fifo: bool,
}

/// Filesystem operation named in [`WaitKey::Fs`](crate::bash::WaitKey::Fs) and
/// in `Blocked` events.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, strum::VariantNames)]
#[strum(serialize_all = "snake_case")]
pub enum FsOp {
	/// [`Fs::open`]
	Open,
	/// [`Fs::stat`]
	Stat,
	/// [`Fs::access`]
	Access,
	/// [`Fs::read_dir`]
	ReadDir,
	/// [`DirIter::poll_next`]
	DirNext,
	/// [`Fs::readlink`]
	ReadLink,
	/// [`Fs::realpath`]
	RealPath,
	/// [`Fs::mkfifo_or_temp`]
	MkTemp,
	/// [`Fs::chdir_check`]
	ChdirCheck,
	/// A history file step (read, write, lock, rename, a lock backoff).
	HistFile,
	/// [`Fs::mkdir`]
	Mkdir,
	/// [`Fs::rmdir`]
	Rmdir,
	/// [`Fs::unlink`]
	Unlink,
	/// [`Fs::rename`]
	Rename,
	/// [`Fs::symlink`]
	Symlink,
	/// [`Fs::link`]
	Link,
	/// [`Fs::chmod`]
	Chmod,
	/// [`Fs::chown`]
	Chown,
	/// [`Fs::sync`]
	Sync,
	/// [`Fs::getxattr`], [`Fs::setxattr`], [`Fs::removexattr`],
	/// [`Fs::listxattr`]
	Xattr,
	/// [`Fs::user_db`]
	UserDb,
	/// A whole-file write through [`Fs::open`] (zsh/mapfile assignment).
	Write,
}

crate::bash::packed_names::packed_names!(FsOp);

#[cfg(test)]
mod tests {
	use super::plain_windows_path;

	/// `cd` and `pwd -P` showed `\\?\C:\…`. Dropping the prefix must not
	/// change which file the path names: a device-named component, a
	/// trailing dot or space, an over-long path, or another verbatim form
	/// keeps it.
	#[test]
	fn verbatim_prefixes_go_only_where_the_plain_path_is_the_same_file() {
		let plain =
			|p: &str| String::from_utf8(plain_windows_path(p.as_bytes()).into_owned()).unwrap();
		assert_eq!(plain(r"\\?\C:\Users\b"), r"C:\Users\b");
		assert_eq!(plain(r"\\?\UNC\srv\share\d"), r"\\srv\share\d");
		assert_eq!(plain(r"C:\already"), r"C:\already");
		for kept in [
			r"\\?\C:\dir\nul",
			r"\\?\C:\dir\COM1.txt",
			r"\\?\C:\dir\aux \x",
			r"\\?\C:\dot.",
			r"\\?\C:\space ",
			r"\\?\Volume{0e1c}\x",
		] {
			assert_eq!(plain(kept), kept);
		}
		assert_eq!(plain(r"\\?\C:\dir\com10"), r"C:\dir\com10");
		let long = format!(r"\\?\C:\{}", "a".repeat(260));
		assert_eq!(plain(&long), long);
	}
}
