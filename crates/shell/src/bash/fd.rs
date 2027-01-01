//! Engine file descriptors: refcounted fd objects shared by `dup`, subshell
//! fd tables and host callouts.

use std::{
	fmt, io,
	sync::{
		Arc,
		atomic::{AtomicU8, AtomicU64, Ordering},
	},
	task::{Context, Poll},
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::bash::{
	fs::{File, FileKind, Mark},
	host::{OsHandle, StdFd},
	mem::{Hosts, MemFile},
};

#[cfg(test)]
thread_local! {
	/// Tests: run before a read of the object itself, with every host asked and
	/// its lock held.
	pub(crate) static BEFORE_DIRECT_READ: std::cell::RefCell<Option<Box<dyn FnMut()>>> =
		const { std::cell::RefCell::new(None) };
}

/// The rest of a read through a host's read-ahead, ending at the engine
/// object.
pub type ReadOn<'a> = dyn FnMut(&mut Context<'_>, &mut [u8]) -> Poll<io::Result<usize>> + 'a;

/// Read through `hosts` in turn, each holding its lock through the next read.
fn read_through(
	hosts: &[Arc<dyn ReadAhead>],
	cx: &mut Context<'_>,
	buf: &mut [u8],
	object: &mut ReadOn<'_>,
) -> Poll<io::Result<usize>> {
	match hosts.split_first() {
		None => object(cx, buf),
		Some((host, rest)) => {
			host.poll_read(cx, buf, &mut |cx, buf| read_through(rest, cx, buf, object))
		},
	}
}

/// Shared handle to one engine fd object.
///
/// Handed to hosts in [`ToolCall::stdio`](crate::bash::ToolCall::stdio) and
/// [`Invocation::stdio`](crate::bash::Invocation::stdio) so a callout or native
/// task reads and writes the same object the shell does (a pipe, a redirected
/// file, the shell's own stdout). Every operation is non-blocking; poll with
/// the waker of the task doing the I/O. `Send + Sync`.
#[derive(Clone)]
pub struct FdRef(Arc<FdObj>);

const _: () = assert!(size_of::<FdRef>() == size_of::<usize>(), "FdRef must remain one thin Arc");

/// Internal flag: a trace-only wrapper, never a persisted descriptor flag.
const OUTPUT_TAGGED: u8 = 1 << 7;

pub struct FdObj {
	state:  Mutex<FdState>,
	origin: FdOrigin,
	/// [`FdFlags`] bits.
	flags:  AtomicU8,
}

/// Per-descriptor flags of an fd object ([`FdRef::flags`]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FdFlags(u8);

impl FdFlags {
	/// Close on exec (`FD_CLOEXEC`): externals do not inherit it (zsh
	/// `sysopen -o cloexec`, `zsystem flock` without `-e`).
	pub const CLOEXEC: Self = Self(1);
	/// Holds a `zsystem flock` lock (zsh `FDT_FLOCK`): `zsystem flock -u`
	/// closes only such fds.
	pub const FLOCK: Self = Self(1 << 1);
	/// No flag.
	pub const NONE: Self = Self(0);

	/// Union of two flag sets.
	#[must_use]
	pub const fn with(self, other: Self) -> Self {
		Self(self.0 | other.0)
	}

	/// Whether every flag of `other` is set.
	pub const fn contains(self, other: Self) -> bool {
		self.0 & other.0 == other.0
	}
}

/// What one stream is, whichever engine fd object or descriptor reads it
/// ([`FdRef::stream_key`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StreamKey {
	/// A host file by its device and inode. A pipe or a socket has an inode
	/// of its own, so every descriptor of it, one duplicated before the
	/// shell started included, has this key. So does a separate open of the
	/// same file: of a FIFO it shares the one queue; a regular file's cut
	/// moves its shared position instead ([`DrainHold`]), so no refusal is
	/// keyed by a regular file.
	///
	/// A terminal and a character device have none. Their inode is shared
	/// by every open of the device in the process (`/dev/zero`, the one
	/// terminal of a session), so a refusal keyed by it would end every
	/// later read of that device, the interactive shell's own prompt
	/// included.
	Host { dev: u64, ino: u64, regular: bool },
	/// An engine object: the shared state of a memory object
	/// ([`MemFile::key`]) with its end, or the fd object itself where the
	/// host gives no file identity.
	Engine(usize, crate::bash::mem::MemEnd),
}

impl StreamKey {
	/// The key of host file `f` as a stream the shell reads, when the host
	/// gives its identity: none for a pipe, FIFO or socket open for writing
	/// only. The write end of a pipe has the read end's inode: it writes on
	/// once a refusal cut the pipe ([`FdRef::refused`]), and a process that
	/// writes to it never waits for the drain of its own reader
	/// ([`FdRef::drain_running`]). A regular file is not asked: its handle
	/// would give up its read-ahead, and a drain of one never waits for a
	/// writer.
	fn of(f: &dyn File) -> Option<Self> {
		let kind = f.kind();
		if matches!(kind, FileKind::Tty | FileKind::Device) {
			return None;
		}
		if kind != FileKind::Regular && f.os_handle().is_some_and(crate::sys::write_only) {
			return None;
		}
		let st = f.stat().ok().filter(|s| s.dev != 0 || s.ino != 0)?;
		Some(Self::Host { dev: st.dev, ino: st.ino, regular: kind == FileKind::Regular })
	}
}

/// The drains that run in this process ([`DrainHold`]), one entry per
/// drain.
static DRAINING: Mutex<Vec<Draining>> = Mutex::new(Vec::new());

/// One drain of [`DRAINING`].
struct Draining {
	/// The stream it reads; `None` for a terminal, which no process waits
	/// for ([`FdRef::drain_running`]).
	key:    Option<StreamKey>,
	/// The hold that owns it ([`DrainHold::id`]).
	hold:   u64,
	/// The drain is in an image, and its shell has not stepped since
	/// ([`DrainHold::imaged`]).
	imaged: bool,
}

/// The imaged drains whose hold was dropped before its shell stepped again
/// ([`DrainHold`]), by hold id: each waits for the one restore in this
/// process that goes on with it ([`DrainHold::resume`]).
static HANDED: Mutex<Vec<u64>> = Mutex::new(Vec::new());

/// The id of the next [`DrainHold`].
static NEXT_HOLD: AtomicU64 = AtomicU64::new(1);

/// One process, as a restored drain tells where its image was taken
/// ([`HoldImage`]): its pid, and a number drawn once in the process, as a
/// pid alone repeats (one of another pid namespace, or reused).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Process {
	pid:   u32,
	nonce: u64,
}

impl Process {
	fn this() -> Self {
		static NONCE: std::sync::LazyLock<u64> = std::sync::LazyLock::new(|| {
			use std::hash::{BuildHasher as _, Hasher as _};
			std::collections::hash_map::RandomState::new()
				.build_hasher()
				.finish()
		});
		Self { pid: std::process::id(), nonce: *NONCE }
	}
}

/// The stream of a drain, as its image keeps it ([`HoldImage`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum StreamId {
	/// A host file by its device and inode ([`StreamKey::Host`]).
	Host { dev: u64, ino: u64 },
	/// An engine object ([`StreamKey::Engine`]): not the same object after
	/// a restore, so only its kind is kept.
	Engine,
	/// A stream with no key: a terminal, a device, a closed fd.
	Unkeyed,
	/// No stream: the drain was left to another shell
	/// ([`DrainHold::resume`]), and ends without a read.
	Left,
}

impl StreamId {
	const fn of(key: Option<StreamKey>) -> Self {
		match key {
			Some(StreamKey::Host { dev, ino, .. }) => Self::Host { dev, ino },
			Some(StreamKey::Engine(..)) => Self::Engine,
			None => Self::Unkeyed,
		}
	}
}

/// What the image of a drain keeps of its hold ([`DrainHold::image`]):
/// the op restored from it goes on with the drain only on the same stream,
/// and in the process of the image only if that hold was handed over
/// ([`DrainHold::resume`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct HoldImage {
	process: Process,
	/// The hold's id; `None` with no hold (a stream with no key, or a drain
	/// left).
	hold:    Option<u64>,
	stream:  StreamId,
}

impl HoldImage {
	/// The image of a drain with no hold: on a stream with no key, or left
	/// to another shell.
	pub(crate) fn without_hold(left: bool) -> Self {
		Self {
			process: Process::this(),
			hold:    None,
			stream:  if left {
				StreamId::Left
			} else {
				StreamId::Unkeyed
			},
		}
	}
}

/// How a restored drain goes on ([`DrainHold::resume`]).
pub(crate) enum Resume {
	/// It reads the stream, with this hold (`None` for a stream with no
	/// key).
	Hold(Option<DrainHold>),
	/// It ends without a read: the stream is another one, or the drain is
	/// another shell's.
	Leave,
}

/// Who waits for a drain to end ([`DrainHold::wake_at_end`]): woken when
/// any ends.
static DRAIN_WAITERS: Mutex<Vec<std::task::Waker>> = Mutex::new(Vec::new());

/// The streams a refusal cut inside a line ([`DrainHold`] dropped before its
/// drain reached the delimiter), with how long each entry holds.
static REFUSED: Mutex<Vec<(StreamKey, Liveness)>> = Mutex::new(Vec::new());

/// Whether [`REFUSED`] may hold an entry: the check every read makes first.
static ANY_REFUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// How long a [`REFUSED`] entry holds.
#[derive(Clone)]
enum Liveness {
	/// A host pipe, socket or FIFO: while a descriptor of it is open
	/// somewhere. The pin ([`crate::sys::pin_inode`], on Linux an `O_PATH`
	/// open, which neither reads nor writes) keeps its inode allocated, so no
	/// new file (a FIFO made again at the same path, a new pipe) takes its
	/// number and reads as refused; at each cut the entries whose stream no
	/// process holds open any more go, with their pins
	/// ([`crate::sys::streams_in_use`]). Without a pin (no `O_PATH` open:
	/// macOS, Windows, a Linux without `/proc`, or no descriptor left) the
	/// entry holds for the life of the process and holds no descriptor.
	Process(Option<Arc<std::fs::File>>),
	/// While the engine object lives (its shared state, or the fd object
	/// itself): its address is reused once it is freed.
	Object(std::sync::Weak<dyn std::any::Any + Send + Sync>),
}

impl Liveness {
	fn alive(&self) -> bool {
		match self {
			Self::Process(_) => true,
			Self::Object(w) => w.strong_count() > 0,
		}
	}
}

/// Drop the entries of `refused` whose pinned stream no process holds
/// open any more: nothing can read it again, and its pin only takes a
/// descriptor. Only pinned entries are asked; when the processes cannot be
/// listed, every entry stays.
fn reclaim(refused: &mut Vec<(StreamKey, Liveness)>) {
	let pins: Vec<&std::fs::File> = refused
		.iter()
		.filter_map(|(_, l)| match l {
			Liveness::Process(Some(pin)) => Some(&**pin),
			_ => None,
		})
		.collect();
	if pins.is_empty() {
		return;
	}
	let Some(open) = crate::sys::streams_in_use(&pins).filter(|_| false) else {
		return;
	};
	refused.retain(|(key, l)| match (key, l) {
		(StreamKey::Host { dev, ino, .. }, Liveness::Process(Some(_))) => {
			open.contains(&(*dev, *ino))
		},
		_ => true,
	});
}

/// A drain in progress on one stream: the rest of a line the shell refused
/// for passing the input limit, being read and dropped (`vm::probe::drain`).
/// While it lives, a process the shell would start with a descriptor of
/// that stream waits ([`FdRef::drain_running`]): what it read would start
/// in the middle of the refused line.
///
/// A drain that reaches its delimiter ends with [`DrainHold::finish`]: the
/// next reader of the stream starts at a line. One dropped before (the
/// read's deadline, a cancel, its op gone), or a refusal that leaves the
/// rest of the line on purpose ([`DrainHold::cut`]), cuts the stream inside
/// the line, and the refusal persists for it: a regular file's shared
/// position goes to its end (every descriptor of that open file reads end
/// of file next; an open of it by name is a new position and reads it
/// whole), and any other stream is refused for good ([`FdRef::refused`]):
/// each read of it in the shell gives end of input, and a process the shell
/// starts gets end of input for it.
///
/// A terminal has no key ([`StreamKey`]): its cut discards the input it
/// holds unread instead ([`crate::sys::flush_terminal_input`]), as its next
/// reader may be the shell that started this one, which would run the rest
/// of the line as commands. That flush also discards a line typed after the
/// refused one, and the bytes its writer sends after the flush reach the
/// next reader: the flush narrows the hole, it does not close it
/// (`vm::probe::drain` drains a terminal's line before it flushes).
///
/// A hold whose drain went into an image ([`DrainHold::imaged`]) and is
/// dropped before its shell steps again is handed over, not cut: the op
/// restored from the image goes on with the drain, so the stream is neither
/// refused nor flushed. An image that is never restored leaves the stream
/// uncut, as a shell killed mid-drain does. A shell restored in the same
/// process while the imaged shell lives takes the drain over
/// ([`DrainHold::resume`]): the imaged shell's hold then holds nothing, and
/// its drop cuts nothing.
pub(crate) struct DrainHold {
	/// Its entry of [`DRAINING`].
	id:       u64,
	/// The stream's key; `None` for a terminal.
	key:      Option<StreamKey>,
	liveness: Liveness,
	/// A regular file's duplicate, which shares its position: moved to the
	/// end at a cut.
	regular:  Option<std::fs::File>,
	/// The stream is a terminal.
	tty:      bool,
	/// A terminal's duplicate: flushed at a cut. `None` when the terminal
	/// could not be duplicated: nothing can be flushed then.
	terminal: Option<std::fs::File>,
	finished: bool,
	/// Cut already ([`DrainHold::cut`]): the drop has nothing left to do
	/// but let the stream go.
	released: bool,
}

impl DrainHold {
	/// Hold the stream `fd` reads; `None` for a stream with no key that is
	/// no terminal (a device, a closed fd).
	pub(crate) fn of_fd(fd: &FdRef) -> Option<Self> {
		let key = fd.stream_key();
		if key.is_none() && fd.kind() != Some(FileKind::Tty) {
			return None;
		}
		let hold = Self::unlisted(fd, key, NEXT_HOLD.fetch_add(1, Ordering::Relaxed));
		DRAINING
			.lock()
			.push(Draining { key: hold.key, hold: hold.id, imaged: false });
		Some(hold)
	}

	/// The hold `id` of stream `key` (`None`: the terminal), which `fd`
	/// reads, with no entry of [`DRAINING`] added.
	fn unlisted(fd: &FdRef, key: Option<StreamKey>, id: u64) -> Self {
		let Some(key) = key else {
			let terminal = fd
				.os_handle()
				.and_then(|h| crate::sys::duplicate_handle(h).ok());
			return Self {
				id,
				key: None,
				liveness: Liveness::Process(None),
				regular: None,
				tty: true,
				terminal,
				finished: false,
				released: false,
			};
		};
		let regular = matches!(key, StreamKey::Host { regular: true, .. })
			.then(|| {
				fd.os_handle()
					.and_then(|h| crate::sys::duplicate_handle(h).ok())
			})
			.flatten();
		let liveness = match key {
			StreamKey::Host { regular: true, .. } => Liveness::Process(None),
			StreamKey::Host { .. } => {
				Liveness::Process(fd.os_handle().and_then(crate::sys::pin_inode).map(Arc::new))
			},
			StreamKey::Engine(..) => Liveness::Object(fd.liveness()),
		};
		Self {
			id,
			key: Some(key),
			liveness,
			regular,
			tty: false,
			terminal: None,
			finished: false,
			released: false,
		}
	}

	/// Discard what the terminal holds unread
	/// ([`crate::sys::flush_terminal_input`]); `false` when the stream is no
	/// terminal, or the terminal could not be duplicated or refused the
	/// flush.
	pub(crate) fn flush_terminal(&self) -> bool {
		self
			.terminal
			.as_ref()
			.is_some_and(crate::sys::flush_terminal_input)
	}

	/// How a drain restored from an image goes on, with `fd` the stream it
	/// reads now and `from` what the image kept of its hold
	/// ([`Self::image`]).
	///
	/// It ends without a read ([`Resume::Leave`]) when `fd` reads another
	/// stream than the image's drain: what it would drop is not the rest of
	/// the refused line. On the same host stream or terminal in the same
	/// process, it goes on only with the drain the imaged shell handed over:
	/// it takes over the entry of that shell while it lives and has not
	/// stepped since (that shell's hold then owns nothing), or the handover
	/// of its drop. Else the drain is not its to go on with (the imaged shell
	/// took it back, or another restore took it) and ends without a read. In
	/// another process, or on an engine object (a new one after a restore),
	/// it takes a new hold.
	pub(crate) fn resume(fd: &FdRef, from: &HoldImage) -> Resume {
		let key = fd.stream_key();
		if StreamId::of(key) != from.stream {
			return Resume::Leave;
		}
		let held = matches!(key, Some(StreamKey::Host { .. }))
			|| (key.is_none() && fd.kind() == Some(FileKind::Tty));
		let Some(id) = from.hold.filter(|_| held) else {
			return Resume::Hold(Self::of_fd(fd));
		};
		if from.process != Process::this() {
			return Resume::Hold(Self::of_fd(fd));
		}
		let mut draining = DRAINING.lock();
		if let Some(entry) = draining.iter_mut().find(|e| e.hold == id) {
			if !entry.imaged {
				return Resume::Leave;
			}
			let id = NEXT_HOLD.fetch_add(1, Ordering::Relaxed);
			entry.hold = id;
			entry.imaged = false;
			return Resume::Hold(Some(Self::unlisted(fd, key, id)));
		}
		let mut handed = HANDED.lock();
		let Some(i) = handed.iter().position(|&h| h == id) else {
			return Resume::Leave;
		};
		handed.swap_remove(i);
		let hold = Self::unlisted(fd, key, NEXT_HOLD.fetch_add(1, Ordering::Relaxed));
		draining.push(Draining { key, hold: hold.id, imaged: false });
		Resume::Hold(Some(hold))
	}

	/// What an image of this drain keeps of its hold ([`Self::resume`]).
	pub(crate) fn image(&self) -> HoldImage {
		HoldImage {
			process: Process::this(),
			hold:    Some(self.id),
			stream:  StreamId::of(self.key),
		}
	}

	/// Set the imaged mark of this hold's entry, if it owns one.
	fn mark(&self, imaged: bool) -> bool {
		let mut draining = DRAINING.lock();
		let Some(entry) = draining.iter_mut().find(|e| e.hold == self.id) else {
			return false;
		};
		entry.imaged = imaged;
		true
	}

	/// The drain went into an image: a drop before the shell steps again
	/// hands it over to the op restored from that image ([`DrainHold`]).
	pub(crate) fn imaged(&self) {
		self.mark(true);
	}

	/// The shell that imaged the drain runs on: it is this shell's again,
	/// and a drop cuts. `false` when it is not: a shell restored from the
	/// image in this process took it over, and this hold owns nothing.
	pub(crate) fn taken_back(&self) -> bool {
		self.mark(false)
	}

	/// Wake `waker` when a drain ends: a process waiting to start
	/// ([`FdRef::drain_running`]) tries again then.
	pub(crate) fn wake_at_end(waker: &std::task::Waker) {
		let mut waiters = DRAIN_WAITERS.lock();
		if !waiters.iter().any(|w| w.will_wake(waker)) {
			waiters.push(waker.clone());
		}
	}

	/// The drain reached the delimiter (or the end of the input): the next
	/// reader of the stream starts at a line.
	pub(crate) fn finish(mut self) {
		self.finished = true;
	}

	/// The refusal leaves the rest of the line where it is: the stream is cut
	/// inside it, an imaged drain's too (the op that cuts it is this one).
	/// `false` for a terminal whose flush failed (what it held unread is
	/// still there). A hold that owns nothing (a restored shell took its
	/// drain over) cuts nothing.
	pub(crate) fn cut(mut self) -> bool {
		if !self.mark(false) {
			return true;
		}
		self.release()
	}

	/// Cut the stream, once: see [`DrainHold`]. `false` for a terminal whose
	/// flush failed.
	fn release(&mut self) -> bool {
		if std::mem::replace(&mut self.released, true) || self.finished {
			return true;
		}
		let flushed = !self.tty || self.flush_terminal();
		match (&mut self.regular, self.key) {
			(Some(f), _) => {
				use std::io::Seek as _;
				let _ = f.seek(std::io::SeekFrom::End(0));
			},
			(None, Some(key)) if !matches!(key, StreamKey::Host { regular: true, .. }) => {
				let mut refused = REFUSED.lock();
				refused.retain(|(_, l)| l.alive());
				reclaim(&mut refused);
				refused.push((key, self.liveness.clone()));
				ANY_REFUSED.store(true, Ordering::Release);
			},
			_ => {},
		}
		flushed
	}
}

impl Drop for DrainHold {
	fn drop(&mut self) {
		// A hold whose entry a restored shell took over owns nothing: it
		// neither cuts nor wakes.
		let mut draining = DRAINING.lock();
		let Some(i) = draining.iter().position(|e| e.hold == self.id) else {
			return;
		};
		if draining[i].imaged {
			// An engine object is a new one after a restore: no restore
			// asks for its handover.
			if !matches!(self.key, Some(StreamKey::Engine(..))) {
				HANDED.lock().push(self.id);
			}
		} else {
			self.release();
		}
		// The cut comes first: a process woken here starts on a stream
		// already cut (refused, flushed, or a regular file at its end), or
		// at the next line.
		draining.swap_remove(i);
		drop(draining);
		let waiters = std::mem::take(&mut *DRAIN_WAITERS.lock());
		for w in waiters {
			w.wake();
		}
	}
}

/// A host reading an engine object ahead of the shell ([`FdRef::read_ahead`]).
///
/// Externals that share the object read an OS pipe the host fills from it, so
/// the object's next bytes may lie in there, unread.
pub trait ReadAhead: Send + Sync {
	/// The shell's own read of the object: what the host took out and no
	/// external has read yet, then `rest`: what the object still holds, or
	/// what another host of the same pipe took out. The host calls `rest` with
	/// its own state locked, so nobody moves the object's bytes past the read.
	fn poll_read(
		&self,
		cx: &mut Context<'_>,
		buf: &mut [u8],
		rest: &mut ReadOn<'_>,
	) -> Poll<io::Result<usize>>;

	/// The shell's own seek of the object ([`FdRef::seek_held`]), from where
	/// its next read would start. The externals read on from the new offset.
	fn seek(&self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64>;

	/// Stop, giving back what no external has read
	/// ([`FdRef::end_read_ahead`]).
	fn end(&self);
}

enum FdState {
	Open(Box<dyn File>),
	/// Allocated only for an observed final-capture handle. Neither the
	/// ordinary fd object nor its thin public handle carries an inline tag.
	Tagged(Box<TaggedOutput>),
	/// An object while a host reads it ahead of the shell. A memory pipe
	/// keeps its hosts itself: its fd objects share it ([`MemFile::PipeRead`]).
	Ahead(Box<Ahead>),
	/// An engine memory object (pipe end, document, capture): it keeps its
	/// type so externalize can image it and restore rebuild it.
	Mem(MemFile),
	/// The object could not survive a restore: reads hit EOF, writes `EBADF`.
	Lost,
	Closed,
}

struct Ahead {
	object: FdState,
	host:   Arc<dyn ReadAhead>,
}

/// Where an fd object came from; decides how it is rebuilt by `restore`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FdOrigin {
	/// The shell's own standard stream, re-acquired with
	/// [`Host::stdio`](crate::bash::Host::stdio).
	Std(StdFd),
	/// A host-supplied file (per-run stdio, a redirection target); lost on
	/// restore.
	Host,
	/// An in-memory object (pipe, here-document, capture); imaged by
	/// externalize and rebuilt by restore.
	Mem,
	/// No object.
	Closed,
}

/// Error of I/O on a closed or lost fd (`EBADF`).
#[derive(Debug, thiserror::Error)]
#[error("Bad file descriptor")]
pub struct BadFd;

fn bad_fd() -> io::Error {
	io::Error::other(BadFd)
}

impl FdState {
	/// The object itself, whether or not a host reads it ahead.
	fn object(&self) -> &Self {
		match self {
			Self::Ahead(a) => &a.object,
			object => object,
		}
	}

	fn file(&mut self) -> Option<&mut dyn File> {
		match self {
			Self::Open(f) => Some(f.as_mut()),
			Self::Tagged(f) => Some(f.as_mut()),
			Self::Ahead(a) => a.object.file(),
			Self::Mem(m) => Some(m as &mut dyn File),
			Self::Lost | Self::Closed => None,
		}
	}

	fn file_ref(&self) -> Option<&dyn File> {
		match self {
			Self::Open(f) => Some(f.as_ref()),
			Self::Tagged(f) => Some(f.as_ref()),
			Self::Ahead(a) => a.object.file_ref(),
			Self::Mem(m) => Some(m as &dyn File),
			Self::Lost | Self::Closed => None,
		}
	}

	/// The hosts that read the object ahead of the shell.
	fn hosts(&self) -> Hosts {
		match self {
			Self::Ahead(a) => std::iter::once(Arc::clone(&a.host)).collect(),
			Self::Mem(MemFile::PipeRead(r)) => r.hosts(),
			_ => Hosts::new(),
		}
	}

	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		match self.file() {
			Some(f) => f.poll_read(cx, buf),
			None => Poll::Ready(Ok(0)),
		}
	}

	fn seek(&mut self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		match self.file() {
			Some(f) => f.seek(pos),
			None => Err(bad_fd()),
		}
	}
}

impl FdRef {
	pub(crate) fn open(file: Box<dyn File>, origin: FdOrigin) -> Self {
		Self(Arc::new(FdObj {
			state: Mutex::new(FdState::Open(file)),
			origin,
			flags: AtomicU8::new(0),
		}))
	}

	/// An fd for an engine memory object.
	pub(crate) fn mem(file: impl Into<MemFile>) -> Self {
		Self(Arc::new(FdObj {
			state:  Mutex::new(FdState::Mem(file.into())),
			origin: FdOrigin::Mem,
			flags:  AtomicU8::new(0),
		}))
	}

	/// Tests: the read and write fds of a new engine pipe.
	#[cfg(test)]
	pub(crate) fn engine_pipe() -> (Self, Self) {
		let (r, w) = crate::bash::mem::pipe();
		(Self::mem(r), Self::mem(w))
	}

	/// Identity of the fd object (shared by every slot holding this handle).
	pub(crate) fn key(&self) -> usize {
		if self.is_tagged() {
			return self.untagged().key();
		}
		Arc::as_ptr(&self.0).addr()
	}

	/// `f` applied to the memory object this fd holds, if it holds one.
	pub(crate) fn with_mem<R>(&self, f: impl FnOnce(&MemFile) -> R) -> Option<R> {
		match self.0.state.lock().object() {
			FdState::Mem(m) => Some(f(m)),
			_ => None,
		}
	}

	/// A handle on a host file outside any shell, for tests that hand engine
	/// objects to a host directly (the sys spawner's pump tests).
	pub fn from_file(file: Box<dyn File>) -> Self {
		Self::open(file, FdOrigin::Host)
	}

	pub(crate) fn closed() -> Self {
		Self(Arc::new(FdObj {
			state:  Mutex::new(FdState::Closed),
			origin: FdOrigin::Closed,
			flags:  AtomicU8::new(0),
		}))
	}

	pub(crate) fn lost(origin: FdOrigin) -> Self {
		Self(Arc::new(FdObj { state: Mutex::new(FdState::Lost), origin, flags: AtomicU8::new(0) }))
	}

	/// A handle that does not keep the object alive: whether some fd still
	/// holds it ([`FdWeak::is_alive`]).
	pub(crate) fn downgrade(&self) -> FdWeak {
		if self.is_tagged() {
			return self.untagged().downgrade();
		}
		FdWeak(Arc::downgrade(&self.0))
	}

	/// The descriptor flags ([`FdFlags`]); none unless set with
	/// [`Self::set_flags`].
	pub fn flags(&self) -> FdFlags {
		let flags = self.0.flags.load(Ordering::Relaxed);
		if flags & OUTPUT_TAGGED != 0 {
			return self.untagged().flags();
		}
		FdFlags(flags)
	}

	/// Replace the descriptor flags.
	pub fn set_flags(&self, flags: FdFlags) {
		if self.is_tagged() {
			self.untagged().set_flags(flags);
		} else {
			self.0.flags.store(flags.0, Ordering::Relaxed);
		}
	}

	pub(crate) fn origin(&self) -> FdOrigin {
		self.0.origin
	}

	/// What stream this object reads, whichever engine fd object reads it
	/// ([`StreamKey`]); `None` when closed or lost, an engine pipe's write
	/// end, a terminal or a device.
	fn stream_key(&self) -> Option<StreamKey> {
		if self.is_tagged() {
			return self.untagged().stream_key();
		}
		match self.0.state.lock().object() {
			FdState::Mem(m) => match m.key() {
				(_, crate::bash::mem::MemEnd::Write) => None,
				(key, end) => Some(StreamKey::Engine(key, end)),
			},
			FdState::Open(f) if matches!(f.kind(), FileKind::Tty | FileKind::Device) => None,
			FdState::Open(f) => Some(StreamKey::of(&**f).unwrap_or_else(|| {
				StreamKey::Engine(Arc::as_ptr(&self.0).addr(), crate::bash::mem::MemEnd::Whole)
			})),
			FdState::Tagged(_) | FdState::Ahead(_) | FdState::Lost | FdState::Closed => None,
		}
	}

	/// What keeps an engine key of this object meaningful: the memory
	/// object's shared state, or the fd object itself.
	fn liveness(&self) -> std::sync::Weak<dyn std::any::Any + Send + Sync> {
		if self.is_tagged() {
			return self.untagged().liveness();
		}
		if let Some(w) = self.with_mem(MemFile::liveness) {
			return w;
		}
		let strong: Arc<dyn std::any::Any + Send + Sync> = self.0.clone();
		Arc::downgrade(&strong)
	}

	/// Whether a drain runs on the stream this object reads ([`DrainHold`]):
	/// a process the shell would start with a descriptor of it waits until
	/// the drain ends.
	pub(crate) fn drain_running(&self) -> bool {
		if DRAINING.lock().is_empty() {
			return false;
		}
		self
			.stream_key()
			.is_some_and(|key| DRAINING.lock().iter().any(|e| e.key == Some(key)))
	}

	/// Whether a refusal cut the stream this object reads inside a line
	/// ([`DrainHold`]): it reads as ended, in the shell and in what the shell
	/// starts.
	pub(crate) fn refused(&self) -> bool {
		if !ANY_REFUSED.load(Ordering::Acquire) {
			return false;
		}
		let Some(key) = self.stream_key() else {
			return false;
		};
		let mut refused = REFUSED.lock();
		refused.retain(|(_, l)| l.alive());
		refused.iter().any(|(k, _)| *k == key)
	}

	/// Reposition (`read` gives back what it over-read on seekable files).
	pub fn seek(&self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		let host = match &mut *self.0.state.lock() {
			FdState::Ahead(a) => Arc::clone(&a.host),
			object => return object.seek(pos),
		};
		// Unlocked: the host locks its own state before this object.
		host.seek(pos)
	}

	/// [`Self::seek`] of the object itself, whose offset is past what a host
	/// read ahead ([`Self::read_ahead`]).
	pub fn seek_held(&self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		self.0.state.lock().seek(pos)
	}

	/// Whether a host reads this object ahead of the shell
	/// ([`Self::read_ahead`]).
	pub fn is_read_ahead(&self) -> bool {
		!self.0.state.lock().hosts().is_empty()
	}

	/// Let `host` read this object ahead of the shell, for externals that
	/// share it: until [`Self::end_read_ahead`], [`Self::poll_read`] and
	/// [`Self::seek`] ask `host`, which uses the object itself through
	/// [`Self::poll_held`] and [`Self::seek_held`]. A read-ahead already in
	/// place ends first, except for a memory pipe's read end, which has one for
	/// each of its fd objects.
	pub fn read_ahead(&self, host: Arc<dyn ReadAhead>) {
		loop {
			let old = {
				let mut state = self.0.state.lock();
				if let FdState::Ahead(a) = &*state {
					Arc::clone(&a.host)
				} else if let FdState::Mem(MemFile::PipeRead(r)) = &*state {
					r.read_ahead(host);
					return;
				} else {
					let object = std::mem::replace(&mut *state, FdState::Closed);
					*state = FdState::Ahead(Box::new(Ahead { object, host }));
					return;
				}
			};
			old.end();
		}
	}

	/// `host` (its address, [`Arc::as_ptr`]) stops reading this object ahead.
	/// `unread`, what it took and no external read, goes back in front of the
	/// object's unread data in one step with that, so the next reader (another
	/// external, a builtin) sees it as with one kernel pipe. A memory pipe's
	/// read end pushes the bytes ahead of what it buffers (beyond its capacity
	/// if need be) and wakes its waiters; another seekable object seeks back by
	/// their length.
	///
	/// # Errors
	///
	/// `Unsupported` (or the object's seek error) for any other object, and
	/// `EBADF` for a closed or lost one: the bytes are lost.
	pub fn end_read_ahead(&self, host: *const (), unread: &[u8]) -> io::Result<()> {
		let mut state = self.0.state.lock();
		if let FdState::Mem(MemFile::PipeRead(r)) = &*state {
			r.end_ahead(host, unread);
			return Ok(());
		}
		if let FdState::Ahead(a) = &mut *state
			&& std::ptr::eq(Arc::as_ptr(&a.host).cast(), host)
		{
			let object = std::mem::replace(&mut a.object, FdState::Closed);
			*state = object;
		}
		if unread.is_empty() {
			return Ok(());
		}
		let back =
			i64::try_from(unread.len()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
		state
			.seek(crate::bash::fs::SeekFrom::Current(-back))
			.map(drop)
	}

	/// A new handle to a duplicate of the underlying object (a pipe end
	/// keeps the pipe open while any duplicate lives).
	pub fn dup(&self) -> io::Result<Self> {
		match self.0.state.lock().object() {
			FdState::Open(f) => Ok(Self::open(f.dup()?, self.0.origin)),
			FdState::Tagged(f) => Ok(f.base.dup()?.with_tag(f.tag)),
			FdState::Mem(m) => Ok(Self::mem(m.dup_end())),
			FdState::Ahead(_) | FdState::Lost | FdState::Closed => Err(bad_fd()),
		}
	}

	/// Whether two handles refer to the same fd object.
	pub fn same(&self, other: &Self) -> bool {
		Arc::ptr_eq(&self.0, &other.0)
			|| ((self.is_tagged() || other.is_tagged()) && self.key() == other.key())
	}

	/// Read into `buf`; `Ok(0)` at end of file (also for closed or lost fds,
	/// and for a stream a refusal cut inside a line, [`Self::refused`]).
	///
	/// Reads of an object that hosts read ahead ([`Self::read_ahead`]) come
	/// through each host first, then from the object. Each host's lock stays
	/// held through the read, so nobody moves the object's bytes past it. Where
	/// several hosts of one pipe hold bytes, the first is read first even if
	/// another holds older bytes.
	pub fn poll_read(&self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.poll_read_as(cx, buf, false)
	}

	/// [`Self::poll_read`] for the line editor's key reads
	/// ([`File::poll_read_key`]).
	pub fn poll_read_key(&self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.poll_read_as(cx, buf, true)
	}

	/// [`Self::poll_read`], or [`Self::poll_read_key`] when `key`.
	fn poll_read_as(
		&self,
		cx: &mut Context<'_>,
		buf: &mut [u8],
		key: bool,
	) -> Poll<io::Result<usize>> {
		// A stream a refusal cut inside a line reads as ended, before any host
		// is asked: what a host holds is the tail of that line too.
		if self.refused() {
			return Poll::Ready(Ok(0));
		}
		loop {
			// Unlocked: a host locks its own state before this object.
			let hosts = self.0.state.lock().hosts();
			let mut stale = false;
			let read = read_through(&hosts, cx, buf, &mut |cx, buf| {
				#[cfg(test)]
				BEFORE_DIRECT_READ.with_borrow_mut(|hook| {
					if let Some(hook) = hook.as_mut() {
						hook();
					}
				});
				self
					.poll_read_past(&hosts, cx, buf, key)
					.unwrap_or_else(|| {
						stale = true;
						Poll::Pending
					})
			});
			if !stale {
				return read;
			}
		}
	}

	/// Read the object itself, once `hosts` were asked; `None` when they are
	/// not the object's hosts any more, as another one may hold its next bytes.
	fn poll_read_past(
		&self,
		hosts: &[Arc<dyn ReadAhead>],
		cx: &mut Context<'_>,
		buf: &mut [u8],
		key: bool,
	) -> Option<Poll<io::Result<usize>>> {
		let mut state = self.0.state.lock();
		if let FdState::Mem(MemFile::PipeRead(r)) = &*state {
			return r.poll_read_past(hosts, cx, buf);
		}
		let same = match &*state {
			FdState::Ahead(a) => hosts.iter().any(|h| Arc::ptr_eq(h, &a.host)),
			_ => hosts.is_empty(),
		};
		same.then(|| match state.file() {
			Some(f) if key => f.poll_read_key(cx, buf),
			Some(f) => f.poll_read(cx, buf),
			None => Poll::Ready(Ok(0)),
		})
	}

	/// [`Self::poll_read`] of what the object itself holds, past what a host
	/// read ahead ([`Self::read_ahead`]).
	pub fn poll_held(&self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		if self.refused() {
			return Poll::Ready(Ok(0));
		}
		self.0.state.lock().poll_read(cx, buf)
	}

	/// Write a prefix of `buf`; closed and lost fds fail with "Bad file
	/// descriptor".
	pub fn poll_write(&self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_write(cx, buf),
			None => Poll::Ready(Err(bad_fd())),
		}
	}

	/// Write a prefix of `buf`, with its chunk's [`Mark`]
	/// ([`File::poll_write_marked`]).
	pub fn poll_write_marked(
		&self,
		cx: &mut Context<'_>,
		buf: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_write_marked(cx, buf),
			None => Poll::Ready(Err(bad_fd())),
		}
	}

	/// [`Self::poll_write_marked`] with a known execution identity
	/// ([`File::poll_write_marked_tagged`]).
	pub fn poll_write_marked_tagged(
		&self,
		cx: &mut Context<'_>,
		buf: &[u8],
		tag: crate::bash::ids::CmdTag,
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_write_marked_tagged(cx, buf, Some(tag)),
			None => Poll::Ready(Err(bad_fd())),
		}
	}

	/// Attribute successful visible writes to `tag` using a trace-only heap
	/// wrapper. Non-observed handles are returned unchanged; retagging
	/// replaces rather than nests wrappers. Shared-description identity,
	/// flags and contents remain those of the underlying capture.
	#[must_use]
	pub fn with_tag(self, tag: crate::bash::ids::CmdTag) -> Self {
		if self.is_tagged() {
			let base = {
				let state = self.0.state.lock();
				let FdState::Tagged(output) = &*state else {
					unreachable!("tagged fd state")
				};
				if output.tag == tag {
					return self.clone();
				}
				output.base.clone()
			};
			return base.with_tag(tag);
		}
		if !self.observes_output() {
			return self;
		}
		let origin = self.0.origin;
		Self(Arc::new(FdObj {
			state: Mutex::new(FdState::Tagged(Box::new(TaggedOutput { base: self, tag }))),
			origin,
			flags: AtomicU8::new(OUTPUT_TAGGED),
		}))
	}

	fn is_tagged(&self) -> bool {
		self.0.flags.load(Ordering::Relaxed) & OUTPUT_TAGGED != 0
	}

	fn untagged(&self) -> Self {
		if !self.is_tagged() {
			return self.clone();
		}
		let state = self.0.state.lock();
		let FdState::Tagged(output) = &*state else {
			unreachable!("tagged fd state")
		};
		output.base.clone()
	}

	/// Write with a known execution identity without allocating a handle.
	pub fn poll_write_tagged(
		&self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		tag: crate::bash::ids::CmdTag,
	) -> Poll<io::Result<usize>> {
		match self.0.state.lock().file() {
			Some(file) => file.poll_write_tagged(cx, bytes, Some(tag)),
			None => Poll::Ready(Err(bad_fd())),
		}
	}

	/// Original standard output slot, including a parent unit's replacement.
	pub(crate) fn std_output(&self) -> Option<StdFd> {
		match self.origin() {
			FdOrigin::Std(fd @ (StdFd::Stdout | StdFd::Stderr)) => Some(fd),
			FdOrigin::Host => self.unit_output(),
			_ => None,
		}
	}

	/// The output slot installed by a tracked unit, as opposed to a run stream.
	pub(crate) fn unit_output(&self) -> Option<StdFd> {
		self.0.state.lock().file_ref().and_then(File::unit_output)
	}

	/// Whether this descriptor leads to an observed visible run stream.
	pub fn observes_output(&self) -> bool {
		self
			.0
			.state
			.lock()
			.file_ref()
			.is_some_and(File::observes_output)
	}

	/// Opaque identity of the final visible output stream, when observed.
	pub fn output_key(&self) -> Option<(usize, i32)> {
		self.0.state.lock().file_ref().and_then(File::output_key)
	}

	/// Flush buffered writes.
	pub fn poll_flush(&self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_flush(cx),
			None => Poll::Ready(Ok(())),
		}
	}

	/// Wait until the writes the file took are out ([`File::poll_settle`]).
	pub fn poll_settle(&self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_settle(cx),
			None => Poll::Ready(Ok(())),
		}
	}

	/// Wait until this writer's chunks are out, with their first error
	/// ([`File::poll_settle_marked`]).
	pub fn poll_settle_marked(&self, cx: &mut Context<'_>, marks: &[Mark]) -> Poll<io::Result<()>> {
		match self.0.state.lock().file() {
			Some(f) => f.poll_settle_marked(cx, marks),
			None => Poll::Ready(Ok(())),
		}
	}

	/// Kind of the underlying object; `None` when closed or lost.
	pub fn kind(&self) -> Option<FileKind> {
		self.0.state.lock().file_ref().map(File::kind)
	}

	/// [`File::read_ready`] of the object. A closed or lost fd reads as
	/// ready, as its reads end at once. The hosts that read it ahead
	/// ([`Self::poll_read`]) are not asked.
	pub(crate) fn read_ready(&self) -> bool {
		self.0.state.lock().file().is_none_or(File::read_ready)
	}

	/// `fstat(2)` of the underlying object ([`File::stat`]); `None` when
	/// closed, lost or an engine-memory object.
	pub fn stat(&self) -> Option<io::Result<crate::bash::fs::Stat>> {
		self.0.state.lock().file_ref().map(File::stat)
	}

	/// OS handle an external can inherit directly.
	pub fn os_handle(&self) -> Option<OsHandle> {
		self.inheritable(|f| f.os_handle())
	}

	/// [`Self::os_handle`] for an external's output
	/// ([`File::os_output_handle`]).
	pub fn os_output_handle(&self) -> Option<OsHandle> {
		self.inheritable(|f| f.os_output_handle())
	}

	/// `handle` of the object, unless the engine observes its output.
	fn inheritable(&self, handle: impl FnOnce(&dyn File) -> Option<OsHandle>) -> Option<OsHandle> {
		self.0.state.lock().file_ref().and_then(
			|f| {
				if f.observes_output() { None } else { handle(f) }
			},
		)
	}

	/// Whether the object is a command substitution's capture, whose bytes
	/// the engine takes as shell text.
	pub fn is_capture(&self) -> bool {
		matches!(self.0.state.lock().object(), FdState::Mem(MemFile::Capture(_)))
	}

	/// The length of the here-document or here-string the object is; `None`
	/// for any other object.
	pub fn document_len(&self) -> Option<usize> {
		match self.0.state.lock().object() {
			FdState::Mem(MemFile::Buf(doc)) => Some(doc.byte_len()),
			_ => None,
		}
	}

	/// Whether the object is usable (not closed, not lost).
	pub fn is_open(&self) -> bool {
		matches!(
			self.0.state.lock().object(),
			FdState::Open(_) | FdState::Tagged(_) | FdState::Mem(_)
		)
	}
}

/// One pollable fd write that is done only once the chunk it handed off is
/// out ([`File::poll_settle_marked`]), so its result is that chunk's. The
/// call holds the descriptor it wrote to, so a later fd-table change cannot
/// send its settle elsewhere. Dropping the call drops its result, not the
/// write it handed off.
#[derive(Default)]
pub struct WriteCall {
	/// The descriptor, byte count and mark of a write whose settle is
	/// pending.
	taken: Option<(FdRef, usize, Option<Mark>)>,
}

impl WriteCall {
	/// Write a prefix of `bytes` to `file` and settle it: the count written,
	/// or the write's or its chunk's error. After `Pending` from the settle,
	/// the next poll only finishes that write (`file` and `bytes` are not
	/// used again until it has).
	pub(crate) fn poll(
		&mut self,
		cx: &mut Context<'_>,
		file: &FdRef,
		bytes: &[u8],
	) -> Poll<io::Result<usize>> {
		if let Some((held, n, mark)) = &self.taken {
			let result = std::task::ready!(held.poll_settle_marked(cx, mark.as_slice()));
			let n = *n;
			self.taken = None;
			return Poll::Ready(result.map(|()| n));
		}
		let (n, mark) = std::task::ready!(file.poll_write_marked(cx, bytes))?;
		match file.poll_settle_marked(cx, mark.as_slice()) {
			Poll::Ready(result) => Poll::Ready(result.map(|()| n)),
			Poll::Pending => {
				self.taken = Some((file.clone(), n, mark));
				Poll::Pending
			},
		}
	}
}

/// Trace-only forwarding descriptor. Its base is always an unwrapped
/// visible capture, so retagging cannot build a chain of wrappers.
struct TaggedOutput {
	base: FdRef,
	tag:  crate::bash::ids::CmdTag,
}

impl File for TaggedOutput {
	fn poll_read(&mut self, cx: &mut Context<'_>, bytes: &mut [u8]) -> Poll<io::Result<usize>> {
		self.base.poll_read(cx, bytes)
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
		self.base.poll_write_tagged(cx, bytes, self.tag)
	}

	fn poll_write_tagged(
		&mut self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		tag: Option<crate::bash::ids::CmdTag>,
	) -> Poll<io::Result<usize>> {
		self
			.base
			.poll_write_tagged(cx, bytes, tag.unwrap_or(self.tag))
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.base.poll_flush(cx)
	}

	fn poll_write_marked(
		&mut self,
		cx: &mut Context<'_>,
		bytes: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		self.base.poll_write_marked_tagged(cx, bytes, self.tag)
	}

	fn poll_write_marked_tagged(
		&mut self,
		cx: &mut Context<'_>,
		bytes: &[u8],
		tag: Option<crate::bash::ids::CmdTag>,
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		self
			.base
			.poll_write_marked_tagged(cx, bytes, tag.unwrap_or(self.tag))
	}

	fn poll_settle(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.base.poll_settle(cx)
	}

	fn poll_settle_marked(&mut self, cx: &mut Context<'_>, marks: &[Mark]) -> Poll<io::Result<()>> {
		self.base.poll_settle_marked(cx, marks)
	}

	fn seek(&mut self, pos: crate::bash::fs::SeekFrom) -> io::Result<u64> {
		self.base.seek(pos)
	}

	fn kind(&self) -> FileKind {
		self.base.kind().unwrap_or(FileKind::Device)
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn stat(&self) -> io::Result<crate::bash::fs::Stat> {
		self
			.base
			.stat()
			.unwrap_or_else(|| Err(io::ErrorKind::Unsupported.into()))
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self { base: self.base.dup()?, tag: self.tag }))
	}

	fn observes_output(&self) -> bool {
		true
	}

	fn output_key(&self) -> Option<(usize, i32)> {
		self.base.output_key()
	}
}

/// A non-owning [`FdRef`] ([`FdRef::downgrade`]).
#[derive(Clone, Debug)]
pub struct FdWeak(std::sync::Weak<FdObj>);

impl FdWeak {
	/// Whether any fd table (or other holder) still has the object.
	pub fn is_alive(&self) -> bool {
		self.0.strong_count() > 0
	}

	/// The handle, `None` once every holder has let go of the object.
	pub(crate) fn upgrade(&self) -> Option<FdRef> {
		self.0.upgrade().map(FdRef)
	}

	/// Whether it is a handle to the same object as `r`.
	pub fn is(&self, r: &FdRef) -> bool {
		self.0.as_ptr().addr() == r.key()
	}
}

impl fmt::Debug for FdRef {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("FdRef")
			.field("origin", &self.0.origin)
			.field("open", &self.is_open())
			.finish()
	}
}

/// Per-vproc fd table.
#[derive(Clone, Debug, Default)]
pub struct FdTable {
	slots: Vec<Option<FdRef>>,
}

const _: () = assert!(
	size_of::<FdTable>() == size_of::<Vec<Option<FdRef>>>(),
	"FdTable must not inline tracing state"
);

impl FdTable {
	/// Bind only observed final-capture slots to this execution. Tags live
	/// in trace-only heap wrappers, never inline in an idle vproc/table.
	pub(crate) fn set_command_tag(&mut self, tag: Option<crate::bash::ids::CmdTag>) {
		for slot in self.slots.iter_mut().flatten() {
			if let Some(tag) = tag {
				if slot.observes_output() {
					*slot = slot.clone().with_tag(tag);
				}
			} else if slot.is_tagged() {
				*slot = slot.untagged();
			}
		}
	}

	pub(crate) fn get(&self, fd: i32) -> Option<&FdRef> {
		usize::try_from(fd)
			.ok()
			.and_then(|i| self.slots.get(i))
			.and_then(Option::as_ref)
	}

	/// The handle for `fd`, or a closed handle.
	pub(crate) fn handle(&self, fd: i32) -> FdRef {
		self.get(fd).cloned().unwrap_or_else(FdRef::closed)
	}

	pub(crate) fn set(&mut self, fd: i32, r: Option<FdRef>) {
		let Ok(i) = usize::try_from(fd) else {
			return;
		};
		if self.slots.len() <= i {
			self.slots.resize(i + 1, None);
		}
		self.slots[i] = r;
	}

	/// Every slot, for the frames blob.
	pub(crate) fn slots(&self) -> &[Option<FdRef>] {
		&self.slots
	}

	/// The lowest closed fd ≥ `from` (`{var}>` allocates from 10).
	pub(crate) fn lowest_free(&self, from: i32) -> i32 {
		(from..i32::MAX)
			.find(|&fd| self.get(fd).is_none())
			.unwrap_or(from)
	}

	pub(crate) fn iter(&self) -> impl Iterator<Item = (i32, &FdRef)> {
		self
			.slots
			.iter()
			.enumerate()
			.filter_map(|(i, s)| s.as_ref().map(|r| (i as i32, r)))
	}
}

/// [`StreamKey`]: every descriptor of one stream has the same key, two
/// streams never share one, and a terminal and a character device have
/// none.
#[cfg(all(test, target_os = "linux"))]
mod stream_key_tests {
	use std::{
		fs,
		os::{fd::OwnedFd, unix::net::UnixStream},
	};

	use super::StreamKey;
	use crate::sys::StdFile;

	fn key(f: impl Into<OwnedFd>) -> Option<StreamKey> {
		StreamKey::of(&StdFile::new(fs::File::from(f.into())))
	}

	fn host(k: Option<StreamKey>) -> StreamKey {
		let k = k.expect("a stream key");
		assert!(matches!(k, StreamKey::Host { regular: false, .. }), "{k:?}");
		k
	}

	#[test]
	fn a_pipe_has_one_key() {
		let (r, _w) = std::io::pipe().expect("pipe");
		let r = fs::File::from(OwnedFd::from(r));
		let dup = r.try_clone().expect("dup the read end");
		let k = host(key(r));
		assert_eq!(key(dup), Some(k), "a duplicate of the read end");
		let (other, _w) = std::io::pipe().expect("pipe");
		assert_ne!(key(other), Some(k), "two pipes share a key");
	}

	#[test]
	fn a_socket_pair_has_a_key_per_end() {
		let (a, b) = UnixStream::pair().expect("socket pair");
		let dup = a.try_clone().expect("dup an end");
		let ka = host(key(a));
		assert_eq!(key(dup), Some(ka), "a duplicate of one end");
		let kb = host(key(b));
		assert_ne!(ka, kb, "the two ends share a key");
		let (c, _d) = UnixStream::pair().expect("socket pair");
		let kc = host(key(c));
		assert!(kc != ka && kc != kb, "two pairs share a key");
	}

	#[test]
	fn every_open_of_a_fifo_has_its_key() {
		let dir = tempfile::tempdir().expect("temp dir");
		let fifo = |name: &str| {
			let path = dir.path().join(name);
			let made = std::process::Command::new("mkfifo")
				.arg(&path)
				.status()
				.expect("run mkfifo");
			assert!(made.success(), "mkfifo {}", path.display());
			path
		};
		let (one, two) = (fifo("one"), fifo("two"));
		// Read and write: no open waits for the other end.
		let open = |path: &std::path::Path| {
			fs::File::options()
				.read(true)
				.write(true)
				.open(path)
				.expect("open the fifo")
		};
		let k = host(key(open(&one)));
		assert_eq!(key(open(&one)), Some(k), "a second open of the same fifo");
		assert_ne!(key(open(&two)), Some(k), "two fifos share a key");
	}

	#[test]
	fn a_regular_file_has_one_key_for_every_open() {
		let dir = tempfile::tempdir().expect("temp dir");
		let path = dir.path().join("file");
		fs::write(&path, b"data").expect("write the file");
		let k = key(fs::File::open(&path).expect("open")).expect("a stream key");
		assert!(matches!(k, StreamKey::Host { regular: true, .. }), "{k:?}");
		assert_eq!(key(fs::File::open(&path).expect("open")), Some(k), "a second open");
	}

	/// Every master of `/dev/ptmx` has that node's inode, and every open of
	/// `/dev/null` the null device's: a key by inode would join streams
	/// that have nothing in common. A node that does not open is not
	/// checked: the row checks the others, then stops on `UNKNOWN:`.
	#[test]
	fn a_terminal_and_a_device_have_no_key() {
		let mut unopened = Vec::new();
		for path in ["/dev/ptmx", "/dev/null", "/dev/zero"] {
			match fs::File::options().read(true).write(true).open(path) {
				Ok(f) => assert_eq!(key(f), None, "{path}"),
				Err(e) => unopened.push(format!("{path} ({e})")),
			}
		}
		assert!(
			unopened.is_empty(),
			"UNKNOWN: {} did not open, so this row did not check it",
			unopened.join(", ")
		);
	}
}
