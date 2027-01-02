//! The OS side of pumps and relays: our private end of a pipe (or, on Unix,
//! of a socket pair) as pollable I/O, and a one-shot timer, both waking the
//! polling task without blocking it.
//!
//! - **Unix**: our end is non-blocking (it is ours alone: close-on-exec and
//!   never handed to a child, so `O_NONBLOCK` on its open file description
//!   affects nobody else). I/O that would wait registers the task's waker with
//!   the process-wide readiness poller ([`ready::rewatch`]). On Linux a pipe
//!   write that would wait is made by its end's own thread ([`Room`]): a pipe
//!   polling writable need not have room for that atomic write. The timer is a
//!   `timerfd` (Linux) or a kqueue timer (BSD, macOS), watched the same way.
//! - **Windows**: anonymous pipes cannot do overlapped I/O, so a pump pipe is a
//!   private named-pipe instance: our server end is overlapped, the child's
//!   client end is an ordinary synchronous handle. Our end is bound to the
//!   system thread pool (`CreateThreadpoolIo`); one read, write or connect is
//!   in flight at a time. Its OVERLAPPED and buffer live in a shared allocation
//!   the completion callback holds a reference to, so dropping the end never
//!   waits: it cancels the operation, closes the handle, and the completion
//!   (which only records the result and wakes the stored waker) frees the rest.
//!   The timer is a thread-pool timer whose callback likewise only wakes, and
//!   frees the timer once its owner is gone. No engine future is polled outside
//!   the task polling it.
//!
//! [`ready::rewatch`]: crate::sys::ready::rewatch
//! [`Room`]: crate::sys::room::Room

use std::{
	fs, io,
	task::{Context, Poll},
	time::{Duration, Instant},
};

#[cfg(windows)]
pub use self::imp::PIPE_PREFIX;
#[cfg(all(test, target_os = "macos"))]
pub use self::imp::kicks;
#[cfg(unix)]
pub use self::imp::socket_pair;
pub use self::imp::{Channel, OsPipe, Timer};

/// A pipe between a pump and a child: our end, and the child's end (`true`
/// = the child reads).
pub fn pipe(child_reads: bool) -> io::Result<(OsPipe, fs::File)> {
	imp::pipe(child_reads)
}

/// The process is about to end: settle its macOS FIFO feeds.
///
/// Wait, at most a quarter of a second, for the repeats of the end of
/// file that the closes of its macOS FIFO feeds still make for children
/// asleep in them ([`Channel::close`]), then remove those FIFOs. The
/// bound is for that wait alone, not for a close
/// still in hand (its read of the FIFO waits out a child's read in hand)
/// nor for the removals after it. The repeats end with the process, and a
/// child that holds such a FIFO without reading it keeps them going until
/// then. Nothing elsewhere.
#[cfg_attr(
	not(target_os = "macos"),
	allow(clippy::missing_const_for_fn, reason = "only macOS repeats the end of a FIFO")
)]
pub fn settle_kicks() {
	#[cfg(target_os = "macos")]
	imp::kicks::settle();
}

/// A named pipe the child opens by path (a process substitution's
/// `/dev/fd/N` on Windows, where no fd is inherited): our server end, which
/// waits for the child's open ([`imp::Bridge`]), and the path.
#[cfg(windows)]
pub fn named_pipe(child_reads: bool) -> io::Result<(OsPipe, String)> {
	imp::named_pipe(child_reads)
}

impl OsPipe {
	/// Read into `buf`; `Ok(0)` at end of file (every writer closed).
	pub fn poll_read(&mut self, cx: &Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.0.poll_read(cx, buf)
	}

	/// Write a prefix of `buf`; fails once the child's end is closed.
	pub fn poll_write(&mut self, cx: &Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.0.poll_write(cx, buf)
	}

	/// Tests: hold writes as if the room's thread had them in hand.
	#[cfg(all(test, unix))]
	pub fn hold_writes(&mut self, hold: bool) {
		self.0.hold_writes(hold);
	}

	/// Linux: whether the end's room thread has a write in hand, whose bytes
	/// reach the pipe after what it holds.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	pub fn write_in_hand(&self) -> bool {
		self.0.write_in_hand()
	}

	/// Ready once every byte accepted by [`OsPipe::poll_write`] is in the
	/// pipe (Windows completes writes in the background; Unix writes are
	/// immediate).
	#[cfg_attr(
		unix,
		allow(clippy::missing_const_for_fn, reason = "Windows waits for its write in flight")
	)]
	pub fn poll_flush(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
		self.0.poll_flush(cx)
	}

	/// Ready with the bytes a read takes without waiting for more to be
	/// written: those in the pipe, plus (Windows) those of a finished read
	/// held for the next [`OsPipe::poll_read`] and those of the read in
	/// flight, which it ends to count them. A Windows named pipe that has
	/// not chosen its instance yet counts none.
	#[cfg_attr(
		unix,
		allow(clippy::needless_pass_by_ref_mut, reason = "Windows ends its read in flight")
	)]
	pub fn poll_available(&mut self, cx: &Context<'_>) -> Poll<io::Result<usize>> {
		self.0.poll_available(cx)
	}

	/// Our end of a `named_pipe` the child reads, before there is data
	/// for it: keep it listening (spares, and instances whose client left),
	/// so the child's opens find an instance however slow the producer is.
	#[cfg_attr(
		unix,
		allow(
			clippy::unused_self,
			clippy::missing_const_for_fn,
			clippy::needless_pass_by_ref_mut,
			reason = "Unix pipes are connected"
		)
	)]
	pub fn poll_listening(&mut self, cx: &Context<'_>) {
		#[cfg(windows)]
		self.0.poll_listening(cx);
		#[cfg(unix)]
		let _ = cx;
	}

	/// Our end of a `named_pipe` no client holds: the child never opened
	/// it, or left without writing (no end of file comes from it).
	#[cfg_attr(
		unix,
		allow(
			clippy::unused_self,
			clippy::missing_const_for_fn,
			clippy::needless_pass_by_ref_mut,
			reason = "Unix pipes are connected"
		)
	)]
	pub fn poll_unopened(&mut self, cx: &Context<'_>) -> bool {
		#[cfg(windows)]
		{
			self.0.poll_unopened(cx)
		}
		#[cfg(unix)]
		{
			let _ = cx;
			false
		}
	}
}

impl Timer {
	/// A timer due `after` from now.
	pub fn after(after: Duration) -> Self {
		Self(imp::TimerImp::new(Instant::now() + after))
	}

	/// Ready once due. A timer the OS cannot arm is due at once, so a wait
	/// bounded by it ends early rather than never.
	pub fn poll(&mut self, cx: &Context<'_>) -> Poll<()> {
		self.0.poll(cx)
	}
}

#[cfg(unix)]
mod imp {
	use std::{
		ffi::{CStr, CString, OsString},
		fs,
		io::{self, Read, Write},
		mem::MaybeUninit,
		os::{
			fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
			unix::{
				ffi::{OsStrExt, OsStringExt},
				fs::{MetadataExt, OpenOptionsExt},
			},
		},
		path::{Path, PathBuf},
		ptr,
		sync::atomic::{AtomicBool, Ordering},
		task::{Context, Poll, Waker},
		time::{Duration, Instant},
	};

	use crate::sys::ready;
	#[cfg(any(target_os = "linux", target_os = "android"))]
	use crate::sys::room::Room;

	/// Our non-blocking end of a pump pipe or socket pair.
	pub struct OsPipe(pub(super) UnixEnd);

	/// A one-shot timer.
	pub struct Timer(pub(super) TimerImp);

	pub struct UnixEnd {
		/// Readiness waits, one per direction (a socket pair end is pumped
		/// both ways). Declared first: forgotten by the readiness thread
		/// before the descriptor closes.
		read_watch:  Option<ready::Watch>,
		write_watch: Option<ready::Watch>,
		/// Linux: made at the first pipe write that would wait.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		room:        RoomSlot,
		/// The end's sole writer's wait.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		room_key:    crate::sys::WaitKey,
		file:        fs::File,
		#[cfg(test)]
		held:        bool,
		#[cfg(test)]
		held_waker:  Option<std::task::Waker>,
	}

	/// A pipe write end's room, made only if needed.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	enum RoomSlot {
		Unmade,
		Made(Room),
		/// A socket, unavailable room, or feed whose pipe cannot be drained.
		None,
	}

	pub fn pipe(child_reads: bool) -> io::Result<(OsPipe, fs::File)> {
		let (r, w) = io::pipe()?;
		let (ours, theirs) = if child_reads {
			(OwnedFd::from(w), OwnedFd::from(r))
		} else {
			(OwnedFd::from(r), OwnedFd::from(w))
		};
		Ok((OsPipe(UnixEnd::new(ours)?), fs::File::from(theirs)))
	}

	/// A socket pair for a duplex pump: our end, and the child's.
	pub fn socket_pair() -> io::Result<(OsPipe, fs::File)> {
		let (ours, theirs) = std::os::unix::net::UnixStream::pair()?;
		Ok((OsPipe(UnixEnd::new(OwnedFd::from(ours))?), fs::File::from(OwnedFd::from(theirs))))
	}

	impl OsPipe {
		/// Shut down one direction of a socket pair end (`shutdown(2)`):
		/// the child reads end of file, or its writes fail.
		pub fn shutdown(&self, how: std::net::Shutdown) {
			let how = match how {
				std::net::Shutdown::Read => libc::SHUT_RD,
				std::net::Shutdown::Write => libc::SHUT_WR,
				std::net::Shutdown::Both => libc::SHUT_RDWR,
			};
			// SAFETY: plain syscall on our open descriptor.
			unsafe { libc::shutdown(self.0.file.as_raw_fd(), how) };
		}
	}

	impl UnixEnd {
		fn new(fd: OwnedFd) -> io::Result<Self> {
			let raw = fd.as_raw_fd();
			// SAFETY: fcntl on a descriptor we own. Its open file description
			// is ours: close-on-exec, so no program a child execs gets it. A
			// process another thread forks holds a copy until its exec (or,
			// forked to apply redirections, until it closes the host's
			// descriptors before them) and does no I/O on it.
			let flags = unsafe { libc::fcntl(raw, libc::F_GETFL) };
			// SAFETY: as above.
			if flags < 0 || unsafe { libc::fcntl(raw, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
				return Err(io::Error::last_os_error());
			}
			Ok(Self {
				read_watch: None,
				write_watch: None,
				#[cfg(any(target_os = "linux", target_os = "android"))]
				room: RoomSlot::Unmade,
				#[cfg(any(target_os = "linux", target_os = "android"))]
				room_key: crate::sys::WaitKey::default(),
				file: fs::File::from(fd),
				#[cfg(test)]
				held: false,
				#[cfg(test)]
				held_waker: None,
			})
		}

		pub fn poll_read(&mut self, cx: &Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
			let Self { read_watch, file, .. } = self;
			let fd = file.as_raw_fd();
			poll_io(cx, fd, ready::READ, read_watch, || (&*file).read(buf))
		}

		/// See [`super::OsPipe::hold_writes`].
		#[cfg(test)]
		pub fn hold_writes(&mut self, hold: bool) {
			self.held = hold;
			if !hold && let Some(waker) = self.held_waker.take() {
				waker.wake();
			}
		}

		pub fn poll_write(&mut self, cx: &Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
			#[cfg(test)]
			if self.held {
				self.held_waker = Some(cx.waker().clone());
				return Poll::Pending;
			}
			#[cfg(any(target_os = "linux", target_os = "android"))]
			if let Some(r) = self.poll_write_pipe(cx, buf) {
				return r;
			}
			let Self { write_watch, file, .. } = self;
			let fd = file.as_raw_fd();
			poll_io(cx, fd, ready::WRITE, write_watch, || (&*file).write(buf))
		}

		/// A pipe write that would wait goes to its room thread, since gVisor
		/// may report `POLLOUT` before the complete atomic write fits.
		/// If no room thread can be made, fall back to readiness polling.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		fn poll_write_pipe(
			&mut self,
			cx: &Context<'_>,
			buf: &[u8],
		) -> Option<Poll<io::Result<usize>>> {
			if matches!(self.room, RoomSlot::Unmade) {
				loop {
					match (&self.file).write(buf) {
						Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
						Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
						r => return Some(Poll::Ready(r)),
					}
				}
				self.room = Room::new(self.file.as_raw_fd()).map_or(RoomSlot::None, RoomSlot::Made);
			}
			let RoomSlot::Made(room) = &self.room else {
				return None;
			};
			let file = &self.file;
			room.poll_write(cx, buf, &mut self.room_key, |b| (&*file).write(b))
		}

		/// Linux: this end's writes wait for readiness, not in a room's thread,
		/// as nothing of ours can read the pipe to end one ([`Self::settle`]).
		#[cfg(any(target_os = "linux", target_os = "android"))]
		fn no_room(&mut self) {
			self.room = RoomSlot::None;
		}

		/// Whether the room's thread has a write of this end in hand
		/// ([`Room::in_hand`]): its bytes reach the pipe after what it holds.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		pub fn write_in_hand(&self) -> bool {
			matches!(&self.room, RoomSlot::Made(room) if room.in_hand())
		}

		/// Finish a write of `held` the room's thread has in hand, or has made
		/// and not reported, reading the pipe through `reader` into `back`
		/// meanwhile so it can complete. How many bytes of `held` it wrote. It
		/// starts no write: bytes it put in the pipe while it reads it could
		/// go to a child ahead of what it took back.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		fn settle(&mut self, held: &[u8], reader: &fs::File, back: &mut Vec<u8>) -> usize {
			let Self { room, room_key, .. } = self;
			let RoomSlot::Made(room) = &*room else {
				return 0;
			};
			if held.is_empty() {
				return 0;
			}
			let waker = Waker::from(std::sync::Arc::new(Unpark(std::thread::current())));
			let cx = Context::from_waker(&waker);
			loop {
				match room.poll_finish(&cx, held, room_key) {
					Some(Poll::Ready(r)) => return r.map_or(0, |n| n.min(held.len())),
					Some(Poll::Pending) => {},
					None => return 0,
				}
				if empty(reader, back) == 0 {
					std::thread::park_timeout(Duration::from_millis(10));
				}
			}
		}

		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows end, which writes behind"
		)]
		pub const fn poll_flush(&mut self, _cx: &Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		pub fn poll_available(&self, _cx: &Context<'_>) -> Poll<io::Result<usize>> {
			Poll::Ready(waiting(&self.file))
		}
	}

	/// Bytes waiting in the pipe whose read end is `read`.
	fn waiting(read: &fs::File) -> io::Result<usize> {
		let mut n: libc::c_int = 0;
		// SAFETY: FIONREAD stores the byte count into `n` for our open
		// descriptor.
		if unsafe { libc::ioctl(read.as_raw_fd(), libc::FIONREAD as _, &raw mut n) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(usize::try_from(n).unwrap_or(0))
	}

	/// Move all the pipe holds through `reader`, our own, to the end of `back`;
	/// how much that was. Does not wait.
	fn empty(mut reader: &fs::File, back: &mut Vec<u8>) -> usize {
		let had = back.len();
		while let Ok(n @ 1..) = waiting(reader) {
			// In one read, or a child could take bytes from the middle.
			let start = back.len();
			back.resize(start + n, 0);
			let got = reader.read(&mut back[start..]);
			back.truncate(start + got.as_ref().map_or(0, |n| *n));
			match got {
				Ok(1..) => {},
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
				// A child was faster.
				_ => break,
			}
		}
		back.len() - had
	}

	/// Linux: a waker that unparks its creating thread.
	#[cfg(any(target_os = "linux", target_os = "android"))]
	struct Unpark(std::thread::Thread);

	#[cfg(any(target_os = "linux", target_os = "android"))]
	impl std::task::Wake for Unpark {
		fn wake(self: std::sync::Arc<Self>) {
			self.0.unpark();
		}
	}

	/// The children's side of a feed's pipe, and the way back out of it.
	///
	/// Children hold duplicates of `read` and wait in it, so it cannot be made
	/// non-blocking itself. The shell reads through an open file description of
	/// its own, which takes a path to the pipe: Linux has `/proc/self/fd/N`;
	/// elsewhere (`/dev/fd/N` only duplicates the descriptor) the pipe is a
	/// FIFO ([`Fifo`]).
	pub struct Channel {
		/// Linux: the wait of a read of `reader` ([`Self::poll_read_head`]).
		/// Declared first: forgotten by the readiness thread before the
		/// descriptor closes.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		read_watch: Option<ready::Watch>,
		/// The children's end; none once the feed lets it go (macOS, at the
		/// close: `Self::kick_after_close`).
		read:       Option<fs::File>,
		/// Our own reader, once needed. Linux: from the start, as only it can end
		/// a write the pipe's end has in hand ([`UnixEnd::settle`]).
		reader:     Option<fs::File>,
		/// Linux: the path of `read` (`/proc/self/fd/N`); empty with a FIFO,
		/// and where there is no path to the pipe.
		path:       PathBuf,
		/// The FIFO that is the pipe, where it is one.
		fifo:       Option<Fifo>,
	}

	impl Channel {
		pub fn new() -> io::Result<(OsPipe, Self)> {
			#[cfg(any(target_os = "linux", target_os = "android"))]
			if Path::new("/proc/self/fd").is_dir() {
				let (pipe, read) = pipe(true)?;
				let path = format!("/proc/self/fd/{}", read.as_raw_fd()).into();
				return Ok(Self::over(pipe, read, path, None));
			}
			Self::fifo(&std::env::temp_dir()).or_else(|_| {
				// Nowhere to put one: the children keep what is in the pipe.
				let (pipe, read) = pipe(true)?;
				Ok(Self::over(pipe, read, PathBuf::new(), None))
			})
		}

		#[cfg_attr(
			not(any(target_os = "linux", target_os = "android")),
			allow(unused_mut, reason = "only a Linux end writes from a thread"),
			expect(
				clippy::missing_const_for_fn,
				reason = "only a Linux end opens its reader here; elsewhere this only builds it"
			)
		)]
		fn over(
			mut pipe: OsPipe,
			read: fs::File,
			path: PathBuf,
			fifo: Option<Fifo>,
		) -> (OsPipe, Self) {
			#[cfg(any(target_os = "linux", target_os = "android"))]
			let reader = match &fifo {
				Some(fifo) => fifo.open(libc::O_RDONLY).ok(),
				None => open_reader(&path),
			};
			#[cfg(any(target_os = "linux", target_os = "android"))]
			if reader.is_none() {
				pipe.0.no_room();
			}
			#[cfg(not(any(target_os = "linux", target_os = "android")))]
			let reader = None;
			(pipe, Self {
				#[cfg(any(target_os = "linux", target_os = "android"))]
				read_watch: None,
				read: Some(read),
				reader,
				path,
				fifo,
			})
		}

		/// A channel over a new FIFO under `dir` ([`Fifo::make`]).
		pub(in crate::sys::pump) fn fifo(dir: &Path) -> io::Result<(OsPipe, Self)> {
			let fifo = Fifo::make(dir)?;
			// The read end first: a FIFO's non-blocking read open needs no
			// writer, and the write open after it finds a reader (one with none
			// fails with `ENXIO`). On a failure the FIFO goes with `fifo`.
			let read = fifo.open(libc::O_RDONLY)?;
			// Opened without waiting for a writer, but children wait in it.
			// SAFETY: clears the status flags of our open descriptor.
			if unsafe { libc::fcntl(read.as_raw_fd(), libc::F_SETFL, 0) } < 0 {
				return Err(io::Error::last_os_error());
			}
			let pipe = OsPipe(UnixEnd::new(OwnedFd::from(fifo.open(libc::O_WRONLY)?))?);
			Ok(Self::over(pipe, read, PathBuf::new(), Some(fifo)))
		}

		/// Tests (macOS): the directory of the channel's FIFO, while it has one.
		#[cfg(all(test, target_os = "macos"))]
		pub fn fifo_dir(&self) -> Option<&Path> {
			self.fifo.as_ref().map(Fifo::dir)
		}

		/// A duplicate of the children's end; `BrokenPipe` once the feed let
		/// it go (`Self::kick_after_close`).
		pub fn child_end(&self) -> io::Result<fs::File> {
			self
				.read
				.as_ref()
				.ok_or_else(|| io::Error::from(io::ErrorKind::BrokenPipe))?
				.try_clone()
		}

		/// Take back all that no child has read from the pipe; nothing where
		/// the shell cannot have a reader of its own, or, for a FIFO, where
		/// `pipe`, an open write end, is `None`. Of `held`, the bytes the pump
		/// has not written, some may be in the pipe too, as a write of them was
		/// in hand: also returns how many. Never pending: our reads do not
		/// wait.
		pub fn recall(
			&mut self,
			pipe: Option<&mut OsPipe>,
			held: &[u8],
			_waker: &Waker,
		) -> Poll<(Vec<u8>, usize)> {
			Poll::Ready(self.take(pipe, held))
		}

		/// Read the head of the stream from the pipe, as a child does: at most
		/// `buf.len()` bytes, through our own reader, in one read the pipe
		/// orders with the children's. Pending while the pipe is empty; `cx`
		/// is woken once it holds bytes. `None` without a reader of our own.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		pub fn poll_read_head(
			&mut self,
			cx: &Context<'_>,
			buf: &mut [u8],
		) -> Option<Poll<io::Result<usize>>> {
			let Self { read_watch, reader, .. } = self;
			let reader = reader.as_ref()?;
			Some(poll_io(cx, reader.as_raw_fd(), ready::READ, read_watch, || (&*reader).read(buf)))
		}

		#[cfg_attr(
			not(any(target_os = "linux", target_os = "android")),
			allow(unused_variables, reason = "only a Linux end has a write in hand")
		)]
		fn take(&mut self, pipe: Option<&mut OsPipe>, held: &[u8]) -> (Vec<u8>, usize) {
			let mut back = Vec::new();
			#[cfg(any(target_os = "linux", target_os = "android"))]
			let made = match (pipe, &self.reader) {
				(Some(pipe), Some(reader)) => pipe.0.settle(held, reader, &mut back),
				_ => 0,
			};
			#[cfg(not(any(target_os = "linux", target_os = "android")))]
			let made = 0;
			// A FIFO is read only while a write end is open, where a read of it
			// empty says `WouldBlock`. With none, a read that a child got ahead
			// of returns the end of file, and on macOS takes it away from the
			// children: XNU's `fifo_read` clears `SS_CANTRCVMORE` after a read
			// that returned nothing (`bsd/miscfs/fifofs/fifo_vnops.c` 359-366 in
			// xnu-12377.121.6), so a child asleep in the FIFO sleeps on. The
			// children keep its bytes then. (Linux keeps a pipe's end of file for
			// every read.)
			#[cfg(not(any(target_os = "linux", target_os = "android")))]
			if self.fifo.is_some() && pipe.is_none() {
				return (back, made);
			}
			if self.reader.is_none()
				&& self
					.read
					.as_ref()
					.is_some_and(|read| waiting(read).is_ok_and(|n| n > 0))
			{
				// A FIFO's is checked to be ours ([`Fifo::open`]): the bytes of
				// another one put at its name are not ours to take.
				self.reader = match &self.fifo {
					Some(fifo) => fifo.open(libc::O_RDONLY).ok(),
					None => open_reader(&self.path),
				};
			}
			if let Some(reader) = &self.reader {
				empty(reader, &mut back);
			}
			(back, made)
		}

		/// Tests: how many bytes the pipe holds.
		#[cfg(test)]
		pub fn holds(&self) -> usize {
			waiting(self.read.as_ref().expect("the children's end")).unwrap()
		}

		/// Never: a recall is never pending.
		#[allow(clippy::unused_self, reason = "same shape as the Windows channel")]
		pub const fn owes(&self) -> bool {
			false
		}

		/// Never, as [`Self::owes`].
		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows channel"
		)]
		pub const fn behind(&mut self) -> bool {
			false
		}

		/// Nothing, as [`Self::owes`].
		#[allow(
			clippy::unused_self,
			clippy::needless_pass_by_ref_mut,
			reason = "same shape as the Windows channel"
		)]
		pub const fn returned(&mut self) -> Vec<u8> {
			Vec::new()
		}

		/// A new write end, once the pipe's own is closed; none where the pipe
		/// is not open by its name or path now (a FIFO's is checked to be
		/// ours: [`Fifo::open`]): a writer of another pipe would leave ours
		/// without one, and a read of ours could take a child's end of file
		/// ([`Self::take`]).
		pub fn writer(&self) -> Option<OsPipe> {
			let file = if let Some(fifo) = &self.fifo {
				fifo.open(libc::O_WRONLY).ok()?
			} else {
				let file = open(&self.path, fs::OpenOptions::new().write(true)).ok()?;
				let id = |f: &fs::File| f.metadata().ok().map(|m| (m.dev(), m.ino()));
				let ours = self.read.as_ref().and_then(id);
				if ours.is_none() || id(&file) != ours {
					return None;
				}
				file
			};
			UnixEnd::new(OwnedFd::from(file)).ok().map(OsPipe)
		}

		/// Bring end of file once more to the children asleep in the pipe,
		/// whose write end closed; `false` where that close reached them all.
		///
		/// The close of a FIFO's last writer does not on macOS (XNU's
		/// `fifo_vnops.c` and `soreceive`): it wakes every reader, but the
		/// first to return takes the end of file away from the others, and it
		/// misses a reader that is just about to sleep. A writer that comes and
		/// goes can end one more read, unless a read that comes just then takes
		/// the end first.
		pub fn end_again(&self) -> bool {
			let Some(fifo) = self.fifo.as_ref().filter(|_| cfg!(target_os = "macos")) else {
				return false;
			};
			// One that cannot be opened now may be at the next repeat.
			drop(fifo.open(libc::O_WRONLY));
			true
		}

		/// Close the write end `pipe`, the only one, and return what no child
		/// read, then what the pump had not written of `held`.
		#[allow(clippy::needless_pass_by_ref_mut, reason = "same shape as the Windows channel")]
		pub fn close(&mut self, pipe: Option<OsPipe>, held: &[u8]) -> Vec<u8> {
			// Not to the end of file, which may not come yet: a process another
			// thread forked holds a copy of the write end until its exec.
			#[cfg(any(target_os = "linux", target_os = "android"))]
			if self.reader.is_some() {
				let mut pipe = pipe;
				let (mut back, made) = self.take(pipe.as_mut(), held);
				back.extend_from_slice(&held[made..]);
				return back;
			}
			// A FIFO is read only while a write end is open ([`Self::take`]),
			// and only while it holds bytes ([`empty`]); the write end closes
			// after. Read to its end of file, the shell took the end from the
			// `cat` the close had woken in obash's `child | cat`, and once obash
			// had ended of a signal it caught nothing brought it again: the
			// `cat` waited for ever. On macOS the close is not the end of the
			// pipe for every child either ([`Self::end_again`]): the end is
			// brought again after it ([`kicks`]).
			if self.fifo.is_some() {
				let mut writer = pipe.or_else(|| self.writer());
				let (mut back, made) = self.take(writer.as_mut(), held);
				drop(writer);
				#[cfg(target_os = "macos")]
				self.kick_after_close();
				back.extend_from_slice(&held[made..]);
				return back;
			}
			drop(pipe);
			let mut back = Vec::new();
			// Ends at end of file: there is no writer left.
			if let Some(mut read) = self.read.as_ref() {
				let _ = read.read_to_end(&mut back);
			}
			back.extend_from_slice(held);
			back
		}

		/// macOS, a FIFO whose last write end closed: let our own read
		/// descriptions go, as the repeats of the end last until no process
		/// holds the FIFO open for reading, and hand the FIFO to them
		/// ([`kicks::after_close`]), which remove it at their end. No child
		/// gets the children's end from now on ([`Self::child_end`]): a feed
		/// that has ended serves none (`Feed::child_end`).
		#[cfg(target_os = "macos")]
		fn kick_after_close(&mut self) {
			self.reader = None;
			self.read = None;
			if let Some(fifo) = self.fifo.take() {
				kicks::after_close(fifo);
			}
		}
	}

	/// A FIFO in a directory of its own under a temporary directory, which no
	/// one else can enter (pi-shell's `fifo_pair`). Each open of it goes
	/// through the directory, without following a symbolic link, and is
	/// checked to be the FIFO made (device and inode) twice: by its name
	/// before the open, as an open of a device or of another FIFO has effects
	/// of its own, and by the open descriptor after it, which decides, as the
	/// name can change between the look and the open. [`Self::remove`] (and
	/// the drop) removes the FIFO, unless another file took its name, and
	/// then the directory. A process that dies before leaves the FIFO in its
	/// directory.
	pub struct Fifo {
		/// The directory, held open.
		dir:      OwnedFd,
		/// Its path, for its removal.
		dir_path: PathBuf,
		/// The FIFO made there.
		made:     libc::stat,
		/// A removal ran to its end.
		removed:  AtomicBool,
	}

	/// The FIFO's name in its directory.
	const FIFO_NAME: &CStr = c"pipe";

	impl Fifo {
		/// A new FIFO in a new directory under `tmp` (mode 0700, checked to be
		/// ours and no one else's). On a failure nothing stays behind.
		fn make(tmp: &Path) -> io::Result<Self> {
			let template = CString::new(tmp.join("omp-feed.XXXXXX").into_os_string().into_vec())?;
			let mut name = template.into_bytes_with_nul();
			// SAFETY: `name` is a NUL-terminated template that `mkdtemp` fills
			// in place.
			if unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null() {
				return Err(io::Error::last_os_error());
			}
			name.pop();
			let dir_path = PathBuf::from(OsString::from_vec(name));
			let dir = match private_dir(&dir_path) {
				Ok(dir) => dir,
				Err(e) => {
					let _ = fs::remove_dir(&dir_path);
					return Err(e);
				},
			};
			let made = CString::new(dir_path.join("pipe").into_os_string().into_vec())
				.map_err(io::Error::from)
				.and_then(|fifo| {
					// SAFETY: a NUL-terminated path.
					if unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) } < 0 {
						return Err(io::Error::last_os_error());
					}
					stat_at(&dir)
				});
			match made {
				Ok(made) if made.st_mode & libc::S_IFMT == libc::S_IFIFO => {
					Ok(Self { dir, dir_path, made, removed: AtomicBool::new(false) })
				},
				made => {
					// SAFETY: a descriptor we own and a NUL-terminated name.
					unsafe { libc::unlinkat(dir.as_raw_fd(), FIFO_NAME.as_ptr(), 0) };
					let _ = fs::remove_dir(&dir_path);
					Err(made.err().unwrap_or_else(refused))
				},
			}
		}

		/// The FIFO, opened non-blocking with `access` (`O_RDONLY` or
		/// `O_WRONLY`), close-on-exec.
		///
		/// # Errors
		///
		/// When it cannot be opened (`ENXIO`: for writing, with no reader), or
		/// what has its name, or opens, is not the FIFO made
		/// (`PermissionDenied`).
		fn open(&self, access: libc::c_int) -> io::Result<fs::File> {
			if !self.is(&stat_at(&self.dir)?) {
				return Err(refused());
			}
			let flags = access | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC;
			// SAFETY: a descriptor we own and a NUL-terminated name; the new
			// descriptor is owned below.
			let fd = unsafe { libc::openat(self.dir.as_raw_fd(), FIFO_NAME.as_ptr(), flags) };
			if fd < 0 {
				return Err(io::Error::last_os_error());
			}
			// SAFETY: `openat` returned a new descriptor that nothing else owns.
			let file = unsafe { fs::File::from_raw_fd(fd) };
			if !self.is(&fstat(file.as_raw_fd())?) {
				return Err(refused());
			}
			Ok(file)
		}

		/// Whether `st` is of the FIFO made.
		const fn is(&self, st: &libc::stat) -> bool {
			st.st_mode & libc::S_IFMT == libc::S_IFIFO
				&& st.st_dev == self.made.st_dev
				&& st.st_ino == self.made.st_ino
		}

		/// Remove the FIFO, unless another file took its name, then its
		/// directory. Once one has run to its end, nothing; two at once both
		/// run, harmlessly (the second's unlink or `rmdir` finds nothing), so
		/// each returns with the removal made.
		fn remove(&self) {
			if self.removed.load(Ordering::Acquire) {
				return;
			}
			if stat_at(&self.dir).is_ok_and(|st| self.is(&st)) {
				// SAFETY: a descriptor we own and a NUL-terminated name.
				unsafe { libc::unlinkat(self.dir.as_raw_fd(), FIFO_NAME.as_ptr(), 0) };
			}
			// Stays where another file took the FIFO's name.
			let _ = fs::remove_dir(&self.dir_path);
			self.removed.store(true, Ordering::Release);
		}

		/// Tests (macOS): the FIFO's directory.
		#[cfg(all(test, target_os = "macos"))]
		pub fn dir(&self) -> &Path {
			&self.dir_path
		}
	}

	impl Drop for Fifo {
		fn drop(&mut self) {
			self.remove();
		}
	}

	/// What [`Fifo::open`] says of a file that is not the FIFO made.
	fn refused() -> io::Error {
		io::Error::new(io::ErrorKind::PermissionDenied, "not the FIFO made for the feed")
	}

	/// The directory at `path`, opened without following a symbolic link and
	/// checked to be a directory of ours that no one else can enter.
	fn private_dir(path: &Path) -> io::Result<OwnedFd> {
		let c = CString::new(path.as_os_str().as_bytes())?;
		// SAFETY: a NUL-terminated path; the new descriptor is owned below.
		let fd = unsafe {
			libc::open(
				c.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
			)
		};
		if fd < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `open` returned a new descriptor that nothing else owns.
		let dir = unsafe { OwnedFd::from_raw_fd(fd) };
		let st = fstat(dir.as_raw_fd())?;
		// SAFETY: geteuid cannot fail.
		let me = unsafe { libc::geteuid() };
		if st.st_mode & libc::S_IFMT != libc::S_IFDIR || st.st_uid != me || st.st_mode & 0o077 != 0 {
			return Err(io::Error::new(
				io::ErrorKind::PermissionDenied,
				format!("{}: not a private directory of ours", path.display()),
			));
		}
		Ok(dir)
	}

	/// The status of the FIFO's name in `dir`, not following a symbolic link.
	fn stat_at(dir: &OwnedFd) -> io::Result<libc::stat> {
		let mut st = MaybeUninit::<libc::stat>::uninit();
		// SAFETY: fstatat fills `st` for a name in a directory we hold open.
		if unsafe {
			libc::fstatat(
				dir.as_raw_fd(),
				FIFO_NAME.as_ptr(),
				st.as_mut_ptr(),
				libc::AT_SYMLINK_NOFOLLOW,
			)
		} < 0
		{
			return Err(io::Error::last_os_error());
		}
		// SAFETY: filled by the successful call.
		Ok(unsafe { st.assume_init() })
	}

	/// The status of the open descriptor `fd`.
	fn fstat(fd: RawFd) -> io::Result<libc::stat> {
		let mut st = MaybeUninit::<libc::stat>::uninit();
		// SAFETY: fstat fills `st` for an open descriptor.
		if unsafe { libc::fstat(fd, st.as_mut_ptr()) } < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: filled by the successful call.
		Ok(unsafe { st.assume_init() })
	}

	/// macOS: the end of file of a FIFO feed's pipe, brought again after
	/// its close, until no process holds the FIFO open for reading.
	///
	/// The close of a FIFO's last writer may end only some of the children
	/// asleep in it ([`Channel::end_again`]). The feed repeats the end for as
	/// long as it has holders; a child that outlives them, such as a reader
	/// of a pipeline whose shell ended of a signal it caught, has these
	/// repeats. Each opens the FIFO for writing and closes it: 1 ms apart for
	/// the first [`BURST`], then twice as long each time up to
	/// [`MOST_APART`], for at most [`SPAN`] after the close. The close of each
	/// wakes the reads asleep in the FIFO, and the first of them to return
	/// gets the end. One may serve none: a read can come between its open
	/// and its close, a woken read can run only after the next open took the
	/// end away again (`fifo_open`), and a read that does not wait (one with
	/// `O_NONBLOCK`) says `EAGAIN` while it is open. They end early once the
	/// open says `ENXIO`: no process holds the FIFO open for reading (the
	/// children inherit one open file description of it, whose last close
	/// that is: the feed let its own go), or once what has the FIFO's name is
	/// not the FIFO made ([`Fifo::open`]); then the FIFO is removed. A read
	/// that starts after the close gets the end at once (`fifo_read` returns
	/// it when the FIFO has no writer and holds nothing), so only the reads
	/// asleep at a close need one. One thread makes them, for every FIFO of
	/// the process. It opens, closes and removes the FIFOs outside the lock
	/// on their list, so a slow file system never holds that lock, which a
	/// feed's close and [`settle`] take; the removals that [`settle`] makes
	/// after its wait are outside its bound.
	#[cfg(target_os = "macos")]
	pub mod kicks {
		use std::{
			io,
			sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError},
			time::{Duration, Instant},
		};

		use super::Fifo;

		/// Repeats 1 ms apart, before they spread out.
		const BURST: u32 = 32;
		/// The longest time between two repeats.
		const MOST_APART: Duration = Duration::from_millis(64);
		/// The repeats of one close end this long after it.
		const SPAN: Duration = Duration::from_secs(2);
		/// How long the end of the process waits for them ([`settle`]).
		const SETTLE: Duration = Duration::from_millis(250);

		/// The repeats still due for one FIFO. The thread removes the FIFO
		/// before the entry leaves the list, or [`settle`] removes it once it
		/// took the list ([`Fifo::remove`]): the drops find it removed.
		struct Kick {
			fifo:  Arc<Fifo>,
			next:  Instant,
			made:  u32,
			gap:   Duration,
			until: Instant,
			/// The thread makes its repeat now, outside the lock.
			busy:  bool,
		}

		/// The FIFOs whose ends are repeated; the thread waits on `CHANGED`,
		/// and so does [`settle`].
		static KICKS: Mutex<Vec<Kick>> = Mutex::new(Vec::new());
		static CHANGED: Condvar = Condvar::new();
		/// Whether the thread runs.
		static THREAD: OnceLock<bool> = OnceLock::new();

		fn list() -> MutexGuard<'static, Vec<Kick>> {
			KICKS.lock().unwrap_or_else(PoisonError::into_inner)
		}

		/// Repeat the end of `fifo`, whose last write end just closed, and
		/// remove it at the end. Where no thread can be started, it is only
		/// removed.
		pub fn after_close(fifo: Fifo) {
			let runs = *THREAD.get_or_init(|| {
				std::thread::Builder::new()
					.name("omp-fifo-ends".into())
					.spawn(run)
					.is_ok()
			});
			if !runs {
				return;
			}
			let now = Instant::now();
			let gap = Duration::from_millis(1);
			let kick = Kick {
				fifo: Arc::new(fifo),
				next: now + gap,
				made: 0,
				gap,
				until: now + SPAN,
				busy: false,
			};
			list().push(kick);
			CHANGED.notify_all();
		}

		/// [`super::super::settle_kicks`]. Then it removes the FIFOs left
		/// itself, outside the lock, also one whose repeat the thread makes
		/// just then, so that none stays once it returns; those removals are
		/// not in its bound.
		pub fn settle() {
			let deadline = Instant::now() + SETTLE;
			let mut kicks = list();
			while !kicks.is_empty() {
				let left = deadline.saturating_duration_since(Instant::now());
				if left.is_zero() {
					break;
				}
				kicks = CHANGED
					.wait_timeout(kicks, left)
					.unwrap_or_else(PoisonError::into_inner)
					.0;
			}
			let left = std::mem::take(&mut *kicks);
			drop(kicks);
			for kick in &left {
				kick.fifo.remove();
			}
		}

		/// Tests: whether the FIFO in directory `dir` has repeats still due.
		#[cfg(test)]
		pub fn due(dir: &std::path::Path) -> bool {
			list().iter().any(|kick| kick.fifo.dir() == dir)
		}

		/// The thread: each repeat when it is due. A FIFO whose repeats are
		/// over is removed before its entry leaves the list, so [`settle`],
		/// which returns early once the list is empty, never returns before
		/// that removal.
		fn run() {
			loop {
				let made: Vec<_> = take_due()
					.into_iter()
					.map(|(fifo, over)| {
						let more = !over && again(&fifo);
						if !more {
							fifo.remove();
						}
						(fifo, more)
					})
					.collect();
				record(&made);
			}
		}

		/// Wait until repeats are due, and mark them made now: their FIFOs,
		/// each with whether its repeats are over.
		fn take_due() -> Vec<(Arc<Fifo>, bool)> {
			let mut kicks = list();
			loop {
				let now = Instant::now();
				let due: Vec<_> = kicks
					.iter_mut()
					.filter(|kick| !kick.busy && kick.next <= now)
					.map(|kick| {
						kick.busy = true;
						(Arc::clone(&kick.fifo), now >= kick.until)
					})
					.collect();
				if !due.is_empty() {
					return due;
				}
				let next = kicks
					.iter()
					.filter(|kick| !kick.busy)
					.map(|kick| kick.next)
					.min();
				kicks = match next {
					None => CHANGED.wait(kicks).unwrap_or_else(PoisonError::into_inner),
					Some(next) => {
						CHANGED
							.wait_timeout(kicks, next.saturating_duration_since(now))
							.unwrap_or_else(PoisonError::into_inner)
							.0
					},
				};
			}
		}

		/// Record the repeats `made`, each FIFO's with whether more are due:
		/// when its next is, or its end (its FIFO removed already).
		fn record(made: &[(Arc<Fifo>, bool)]) {
			let mut kicks = list();
			let now = Instant::now();
			let mut ended = false;
			for (fifo, more) in made {
				// Not there: `settle` took it.
				let Some(at) = kicks.iter().position(|kick| Arc::ptr_eq(&kick.fifo, fifo)) else {
					continue;
				};
				if *more {
					let kick = &mut kicks[at];
					kick.busy = false;
					kick.made += 1;
					if kick.made >= BURST {
						kick.gap = (kick.gap * 2).min(MOST_APART);
					}
					kick.next = now + kick.gap;
				} else {
					drop(kicks.swap_remove(at));
					ended = true;
				}
			}
			if ended {
				CHANGED.notify_all();
			}
		}

		/// Open `fifo` for writing and close it: the end once more for a read
		/// asleep in it. `false` once no process holds it open for reading
		/// (`ENXIO`), or what has its name is gone or another file.
		fn again(fifo: &Fifo) -> bool {
			match fifo.open(libc::O_WRONLY) {
				Ok(writer) => {
					drop(writer);
					true
				},
				Err(e) => {
					e.raw_os_error() != Some(libc::ENXIO)
						&& !matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied)
				},
			}
		}
	}

	/// Open the pipe at `path` without waiting for its other side.
	fn open(path: &Path, options: &mut fs::OpenOptions) -> io::Result<fs::File> {
		options.custom_flags(libc::O_NONBLOCK).open(path)
	}

	fn open_reader(path: &Path) -> Option<fs::File> {
		open(path, fs::OpenOptions::new().read(true)).ok()
	}

	/// Run `op` on the non-blocking `fd`; on `WouldBlock` register the
	/// waker for `events` (an earlier wait takes it in place, so only the
	/// latest waker is kept) and try once more, as readiness may have come
	/// before the registration did.
	fn poll_io(
		cx: &Context<'_>,
		fd: RawFd,
		events: i16,
		watch: &mut Option<ready::Watch>,
		mut op: impl FnMut() -> io::Result<usize>,
	) -> Poll<io::Result<usize>> {
		let mut registered = false;
		loop {
			match op() {
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(e) if e.kind() == io::ErrorKind::WouldBlock => {},
				r => {
					*watch = None;
					return Poll::Ready(r);
				},
			}
			if registered {
				return Poll::Pending;
			}
			if let Err(e) = ready::rewatch(watch, fd, events, cx.waker()) {
				return Poll::Ready(Err(e));
			}
			registered = true;
		}
	}

	pub struct TimerImp {
		/// Declared first: forgotten before the timer descriptor closes.
		watch:    Option<ready::Watch>,
		fd:       Option<OwnedFd>,
		deadline: Instant,
	}

	impl TimerImp {
		pub const fn new(deadline: Instant) -> Self {
			Self { watch: None, fd: None, deadline }
		}

		pub fn poll(&mut self, cx: &Context<'_>) -> Poll<()> {
			if Instant::now() >= self.deadline {
				self.watch = None;
				return Poll::Ready(());
			}
			if self.fd.is_none() {
				match arm(self.deadline) {
					Ok(fd) => self.fd = Some(fd),
					Err(_) => return Poll::Ready(()),
				}
			}
			let Some(fd) = self.fd.as_ref().map(AsRawFd::as_raw_fd) else {
				return Poll::Ready(());
			};
			if ready::rewatch(&mut self.watch, fd, ready::READ, cx.waker()).is_err() {
				return Poll::Ready(());
			}
			if Instant::now() >= self.deadline {
				Poll::Ready(())
			} else {
				Poll::Pending
			}
		}
	}

	/// Time left until `deadline`, rounded up so the OS timer never fires
	/// before the [`Instant`] check agrees.
	fn left(deadline: Instant) -> Duration {
		deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(1)
	}

	/// A descriptor that turns readable at `deadline` (`timerfd`).
	#[cfg(any(target_os = "linux", target_os = "android"))]
	fn arm(deadline: Instant) -> io::Result<OwnedFd> {
		let left = left(deadline);
		// SAFETY: plain syscall; the descriptor it returns is ours.
		let fd = unsafe {
			libc::timerfd_create(libc::CLOCK_MONOTONIC, libc::TFD_CLOEXEC | libc::TFD_NONBLOCK)
		};
		if fd < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: a fresh descriptor nobody else owns.
		let fd = unsafe { OwnedFd::from_raw_fd(fd) };
		let spec = libc::itimerspec {
			it_interval: libc::timespec { tv_sec: 0, tv_nsec: 0 },
			it_value:    libc::timespec {
				tv_sec:  left.as_secs() as _,
				tv_nsec: left.subsec_nanos() as _,
			},
		};
		// SAFETY: `spec` is valid; the old value is not wanted.
		if unsafe { libc::timerfd_settime(fd.as_raw_fd(), 0, &raw const spec, ptr::null_mut()) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(fd)
	}

	/// A descriptor that turns readable at `deadline`: a kqueue holding one
	/// timer event (a kqueue polls readable while it has pending events).
	#[cfg(any(
		target_vendor = "apple",
		target_os = "freebsd",
		target_os = "netbsd",
		target_os = "openbsd",
		target_os = "dragonfly"
	))]
	fn arm(deadline: Instant) -> io::Result<OwnedFd> {
		let left = left(deadline);
		// SAFETY: plain syscall; the descriptor it returns is ours.
		let kq = unsafe { libc::kqueue() };
		if kq < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: a fresh descriptor nobody else owns.
		let kq = unsafe { OwnedFd::from_raw_fd(kq) };
		// SAFETY: fcntl on our descriptor (a kqueue is not inherited by a fork;
		// close-on-exec keeps it out of an exec'd child as well).
		unsafe { libc::fcntl(kq.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
		// SAFETY: `kevent` is plain data; zero is a valid value of every field.
		let mut ev: libc::kevent = unsafe { std::mem::zeroed() };
		ev.ident = 1;
		ev.filter = libc::EVFILT_TIMER;
		ev.flags = libc::EV_ADD | libc::EV_ONESHOT;
		// Milliseconds, the default unit.
		ev.data = left.as_millis().min(i32::MAX as u128) as _;
		// SAFETY: one valid change, no event list, no timeout.
		if unsafe { libc::kevent(kq.as_raw_fd(), &raw const ev, 1, ptr::null_mut(), 0, ptr::null()) }
			< 0
		{
			return Err(io::Error::last_os_error());
		}
		Ok(kq)
	}

	/// No pollable timer here: the timer is due at once.
	#[cfg(not(any(
		target_os = "linux",
		target_os = "android",
		target_vendor = "apple",
		target_os = "freebsd",
		target_os = "netbsd",
		target_os = "openbsd",
		target_os = "dragonfly"
	)))]
	fn arm(_deadline: Instant) -> io::Result<OwnedFd> {
		Err(io::ErrorKind::Unsupported.into())
	}
}

#[cfg(windows)]
mod imp {
	use std::{
		cell::UnsafeCell,
		ffi::c_void,
		fs,
		io::{self, Read},
		mem,
		os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
		ptr,
		sync::{
			Arc, LazyLock,
			atomic::{AtomicU32, Ordering},
			mpsc::{Receiver, RecvTimeoutError, channel},
		},
		task::{Context, Poll, Waker},
		time::{Duration, Instant},
	};

	use parking_lot::Mutex;
	use windows_sys::Win32::{
		Foundation::{
			ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_OPERATION_ABORTED,
			ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, FILETIME, GENERIC_READ, GENERIC_WRITE,
			HANDLE, INVALID_HANDLE_VALUE, STATUS_PENDING,
		},
		Storage::FileSystem::{
			CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES,
			FILE_WRITE_ATTRIBUTES, OPEN_EXISTING, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND, ReadFile,
			WriteFile,
		},
		System::{
			IO::{CancelIoEx, OVERLAPPED},
			Pipes::{
				ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
				PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
				PeekNamedPipe,
			},
			Threading::{
				CancelThreadpoolIo, CloseThreadpoolIo, CloseThreadpoolTimer, CreateThreadpoolIo,
				CreateThreadpoolTimer, PTP_CALLBACK_INSTANCE, PTP_IO, PTP_TIMER, SetThreadpoolTimer,
				StartThreadpoolIo,
			},
		},
	};

	/// Pipe buffer size, and the size of one read or write in flight.
	const BUF: usize = 64 << 10;

	/// Our overlapped end of a pump pipe (or the instances of a
	/// [`named_pipe`] still choosing it).
	pub struct OsPipe(pub(super) WinPipe);

	/// A one-shot timer.
	pub struct Timer(pub(super) TimerImp);

	fn owned(h: HANDLE) -> io::Result<OwnedHandle> {
		if h.is_null() || h == INVALID_HANDLE_VALUE {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: a fresh, valid handle nobody else owns.
		Ok(unsafe { OwnedHandle::from_raw_handle(h.cast()) })
	}

	fn raw(h: &OwnedHandle) -> HANDLE {
		h.as_raw_handle().cast()
	}

	fn is_os(e: &io::Error, code: u32) -> bool {
		e.raw_os_error() == Some(code as i32)
	}

	/// The writer is gone: end of file for a reader.
	fn hung_up(e: &io::Error) -> bool {
		is_os(e, ERROR_BROKEN_PIPE) || is_os(e, ERROR_PIPE_NOT_CONNECTED)
	}

	/// Where this process may create named pipes: `\\.\pipe\LOCAL\` inside an
	/// `AppContainer`, which may create them nowhere else (any other name fails
	/// with access denied, so every spawn would), else `\\.\pipe\`. Not
	/// `LOCAL\` everywhere: outside an `AppContainer` it is a plain name with a
	/// backslash, and programs that probe the path first, like `cmd`'s
	/// `type`, report it not found.
	pub static PIPE_PREFIX: LazyLock<&'static str> = LazyLock::new(|| {
		use windows_sys::Win32::{
			Foundation::CloseHandle,
			Security::{GetTokenInformation, TOKEN_QUERY, TokenIsAppContainer},
			System::Threading::{GetCurrentProcess, OpenProcessToken},
		};
		let mut token: HANDLE = ptr::null_mut();
		// SAFETY: the pseudo handle needs no closing; `token` is written on
		// success.
		if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
			return r"\\.\pipe\";
		}
		let mut is_app_container = 0u32;
		let mut len = 0u32;
		// SAFETY: a valid token and a u32 buffer of the size we pass.
		let ok = unsafe {
			GetTokenInformation(
				token,
				TokenIsAppContainer,
				(&raw mut is_app_container).cast(),
				size_of::<u32>() as u32,
				&mut len,
			)
		};
		// SAFETY: `token` is ours and still open.
		unsafe { CloseHandle(token) };
		if ok != 0 && is_app_container != 0 {
			r"\\.\pipe\LOCAL\"
		} else {
			r"\\.\pipe\"
		}
	});

	/// A fresh pipe name `<PIPE_PREFIX>obash-pump-<pid>-<n>` (NUL-terminated
	/// UTF-16 beside it).
	fn pipe_name() -> (String, Vec<u16>) {
		static SEQ: AtomicU32 = AtomicU32::new(0);
		let name = format!(
			"{}obash-pump-{}-{}",
			*PIPE_PREFIX,
			std::process::id(),
			SEQ.fetch_add(1, Ordering::Relaxed)
		);
		let wide = name.encode_utf16().chain([0]).collect();
		(name, wide)
	}

	/// An overlapped server instance of pipe `wide` (the first creates it),
	/// of at most `max` instances, buffering `buf` bytes; ours, not inheritable.
	fn instance(
		wide: &[u16],
		child_reads: bool,
		first: bool,
		max: u32,
		buf: usize,
	) -> io::Result<OwnedHandle> {
		let access = if child_reads {
			PIPE_ACCESS_OUTBOUND
		} else {
			PIPE_ACCESS_INBOUND
		};
		let first = if first {
			FILE_FLAG_FIRST_PIPE_INSTANCE
		} else {
			0
		};
		// SAFETY: `wide` is NUL-terminated; null security attributes.
		owned(unsafe {
			CreateNamedPipeW(
				wide.as_ptr(),
				access | first | FILE_FLAG_OVERLAPPED,
				PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
				max,
				buf as u32,
				buf as u32,
				0,
				ptr::null(),
			)
		})
	}

	pub fn pipe(child_reads: bool) -> io::Result<(OsPipe, fs::File)> {
		pipe_of(child_reads, BUF)
	}

	/// [`pipe`] buffering `buf` bytes.
	fn pipe_of(child_reads: bool, buf: usize) -> io::Result<(OsPipe, fs::File)> {
		let (_, wide) = pipe_name();
		let server = instance(&wide, child_reads, true, 1, buf)?;
		// The access `CreatePipe` gives its ends: the child can query and set
		// the pipe state of its own end.
		let desired = if child_reads {
			GENERIC_READ | FILE_WRITE_ATTRIBUTES
		} else {
			GENERIC_WRITE | FILE_READ_ATTRIBUTES
		};
		// SAFETY: opens the client end of the instance just created,
		// synchronous (no FILE_FLAG_OVERLAPPED), as children expect.
		let client = owned(unsafe {
			CreateFileW(wide.as_ptr(), desired, 0, ptr::null(), OPEN_EXISTING, 0, ptr::null_mut())
		})?;
		Ok((OsPipe(WinPipe::End(WinEnd::new(server)?)), fs::File::from(client)))
	}

	pub fn named_pipe(child_reads: bool) -> io::Result<(OsPipe, String)> {
		let (name, wide) = pipe_name();
		let first = WinEnd::new(instance(&wide, child_reads, true, PIPE_UNLIMITED_INSTANCES, BUF)?)?;
		let bridge = Bridge {
			wide,
			child_reads,
			listeners: vec![Listener { end: first, since: None }],
			chosen: None,
			timer: None,
		};
		Ok((OsPipe(WinPipe::Bridge(Box::new(bridge))), name))
	}

	/// Our side of a pump pipe: one end, or a [`Bridge`] still choosing it.
	pub enum WinPipe {
		End(WinEnd),
		Bridge(Box<Bridge>),
	}

	impl WinPipe {
		pub fn poll_read(&mut self, cx: &Context<'_>, out: &mut [u8]) -> Poll<io::Result<usize>> {
			match self {
				Self::End(e) => e.poll_read(cx, out),
				Self::Bridge(b) => b.poll_read(cx, out),
			}
		}

		pub fn poll_write(&mut self, cx: &Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
			match self {
				Self::End(e) => e.poll_write(cx, data),
				Self::Bridge(b) => b.poll_write(cx, data),
			}
		}

		pub fn poll_flush(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			match self {
				Self::End(e) => e.poll_flush(cx),
				Self::Bridge(b) => b
					.chosen
					.as_mut()
					.map_or(Poll::Ready(Ok(())), |e| e.poll_flush(cx)),
			}
		}

		pub fn poll_available(&mut self, cx: &Context<'_>) -> Poll<io::Result<usize>> {
			match self {
				Self::End(e) => e.poll_available(cx),
				Self::Bridge(b) => b
					.chosen
					.as_mut()
					.map_or(Poll::Ready(Ok(0)), |e| e.poll_available(cx)),
			}
		}

		/// [`OsPipe::poll_listening`].
		pub fn poll_listening(&mut self, cx: &Context<'_>) {
			if let Self::Bridge(b) = self
				&& b.child_reads
				&& b.chosen.is_none()
				&& b.poll_listen(cx).is_ok()
			{
				for l in &mut b.listeners {
					if l.since.is_some() && l.end.inflight == Inflight::Idle && !l.end.client_open() {
						if l.end.inflight == Inflight::Idle {
							l.end.relisten();
						}
						l.since = None;
					}
				}
				let _ = b.poll_listen(cx);
			}
		}

		/// [`OsPipe::poll_unopened`]: the connects that completed taken first.
		pub fn poll_unopened(&mut self, cx: &Context<'_>) -> bool {
			match self {
				Self::Bridge(b) if b.chosen.is_none() => {
					b.poll_listen(cx).is_err() || b.listeners.iter().all(|l| l.since.is_none())
				},
				_ => false,
			}
		}

		/// Whether a pipe without a buffer ([`Channel`]) holds unread bytes.
		fn unread(&self) -> bool {
			matches!(self, Self::End(e) if e.writing())
		}
	}

	/// How long a connection must last before the child's reading takes it
	/// for its real open: programs open a path once just to look at it
	/// (`cmd`'s `type`, the MSYS runtime's `stat`) and close it at once.
	const SETTLE: std::time::Duration = std::time::Duration::from_millis(30);

	/// Server instances kept listening while a [`Bridge`] chooses.
	const SPARE: usize = 2;

	/// At most this many instances (connections) while choosing.
	const MAX_INSTANCES: usize = 16;

	/// A named pipe a child opens by path ([`named_pipe`]). A probing open
	/// would take a single instance for good (the real open then finds every
	/// instance busy), so instances keep listening until the connection the
	/// child uses is known: for its reading, the newest still open once it
	/// settled ([`SETTLE`]); for its writing, the first that delivers bytes.
	/// The others close.
	pub struct Bridge {
		wide:        Vec<u16>,
		child_reads: bool,
		listeners:   Vec<Listener>,
		chosen:      Option<WinEnd>,
		timer:       Option<TimerImp>,
	}

	struct Listener {
		end:   WinEnd,
		/// When its client connected; `None` while listening.
		since: Option<Instant>,
	}

	impl Bridge {
		/// Drive the instances' connects, keeping [`SPARE`] listening.
		fn poll_listen(&mut self, cx: &Context<'_>) -> io::Result<()> {
			loop {
				let mut i = 0;
				while i < self.listeners.len() {
					let l = &mut self.listeners[i];
					if l.since.is_none() {
						match l.end.poll_connect(cx) {
							Poll::Ready(Ok(())) => l.since = Some(Instant::now()),
							Poll::Ready(Err(e)) => {
								if self.listeners.len() == 1 {
									return Err(e);
								}
								self.listeners.swap_remove(i);
								continue;
							},
							Poll::Pending => {},
						}
					}
					i += 1;
				}
				let waiting = self.listeners.iter().filter(|l| l.since.is_none()).count();
				if waiting >= SPARE || self.listeners.len() >= MAX_INSTANCES {
					return Ok(());
				}
				let end = WinEnd::new(instance(
					&self.wide,
					self.child_reads,
					false,
					PIPE_UNLIMITED_INSTANCES,
					BUF,
				)?)?;
				self.listeners.push(Listener { end, since: None });
			}
		}

		/// The child reads: the newest connection still open once settled.
		fn poll_write(&mut self, cx: &Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
			loop {
				if let Some(end) = &mut self.chosen {
					return end.poll_write(cx, data);
				}
				if let Err(e) = self.poll_listen(cx) {
					return Poll::Ready(Err(e));
				}
				let newest = self
					.listeners
					.iter()
					.enumerate()
					.filter_map(|(i, l)| l.since.map(|t| (i, t)))
					.max_by_key(|&(_, t)| t);
				let Some((i, since)) = newest else {
					return Poll::Pending;
				};
				let settled = since + SETTLE;
				if Instant::now() < settled {
					let timer = self.timer.get_or_insert_with(|| TimerImp::new(settled));
					if timer.poll(cx).is_pending() {
						return Poll::Pending;
					}
					self.timer = None;
					continue;
				}
				if self.listeners[i].end.client_open() {
					self.chosen = Some(self.listeners.swap_remove(i).end);
					self.listeners.clear();
				} else {
					let l = &mut self.listeners[i];
					if l.end.inflight == Inflight::Idle {
						l.end.relisten();
					}
					l.since = None;
				}
			}
		}

		/// The child writes: the first connection that delivers bytes.
		fn poll_read(&mut self, cx: &Context<'_>, out: &mut [u8]) -> Poll<io::Result<usize>> {
			if let Some(end) = &mut self.chosen {
				return end.poll_read(cx, out);
			}
			if out.is_empty() {
				return Poll::Ready(Ok(0));
			}
			if let Err(e) = self.poll_listen(cx) {
				return Poll::Ready(Err(e));
			}
			for i in 0..self.listeners.len() {
				if self.listeners[i].since.is_none() {
					continue;
				}
				match self.listeners[i].end.poll_read(cx, out) {
					Poll::Ready(Ok(n)) if n > 0 => {
						self.chosen = Some(self.listeners.swap_remove(i).end);
						self.listeners.clear();
						return Poll::Ready(Ok(n));
					},
					// A client gone without writing (a probe, or a child that
					// wrote nothing): listen again.
					Poll::Ready(_) => {
						let l = &mut self.listeners[i];
						l.end.relisten();
						l.since = None;
						cx.waker().wake_by_ref();
					},
					Poll::Pending => {},
				}
			}
			Poll::Pending
		}
	}

	/// How long the shell waits for a recall's read, which takes microseconds
	/// unless a child is ahead of it, before it goes on to other work.
	const PATIENCE: Duration = Duration::from_millis(5);

	/// How long the pump leaves the pipe alone for a recall's read to return.
	const TURN: Duration = Duration::from_millis(50);

	/// The children's side of a feed's pipe, and the way back out of it.
	///
	/// The pipe has no buffer of its own, so a write is in flight exactly while
	/// the children have not read all of it, and one read takes the rest of it
	/// back. That read goes through the children's end, the pipe's only client
	/// handle, which is synchronous: the system runs one operation on it at a
	/// time, and one that queues behind a child's blocking read cannot be
	/// cancelled. A child may get there first, so a thread does the reading,
	/// and the shell waits its turn as a second reader of one pipe does.
	pub struct Channel {
		read: fs::File,
		/// The read a thread is in, until it returned.
		reading: Option<Receiver<Vec<u8>>>,
		/// What reads returned, in order, that no recall has handed out.
		back: Vec<u8>,
		/// Holds each read up, as a busy system may.
		#[cfg(test)]
		pub(in crate::sys::pump) stall: Duration,
	}

	impl Channel {
		pub fn new() -> io::Result<(OsPipe, Self)> {
			let (pipe, read) = pipe_of(true, 0)?;
			let channel = Self {
				read,
				reading: None,
				back: Vec::new(),
				#[cfg(test)]
				stall: Duration::ZERO,
			};
			Ok((pipe, channel))
		}

		/// A duplicate of the children's end.
		pub fn child_end(&self) -> io::Result<fs::File> {
			self.read.try_clone()
		}

		/// Take back all that no child has read from the pipe. Pending when a
		/// child got to it first and waits for more; `waker` is woken once the
		/// shell's turn came. Ready only with no read under way and the pipe
		/// empty, so what it returns is the head of the stream, whatever was
		/// written meanwhile. Nothing of `_held`, which the pump has not
		/// written, is ever among it.
		pub fn recall(
			&mut self,
			pipe: Option<&mut OsPipe>,
			_held: &[u8],
			waker: &Waker,
		) -> Poll<(Vec<u8>, usize)> {
			if self.is_reading(Duration::ZERO) {
				return Poll::Pending;
			}
			// That read left nothing. Not asked again after it: the write's
			// status trails it by a moment, and a second read would wait.
			if pipe.is_some_and(|p| p.0.unread())
				&& self.start_read(waker.clone()).is_ok()
				&& self.is_reading(PATIENCE)
			{
				return Poll::Pending;
			}
			Poll::Ready((self.returned(), 0))
		}

		fn start_read(&mut self, waker: Waker) -> io::Result<()> {
			let mut read = self.read.try_clone()?;
			let (done, reading) = channel();
			#[cfg(test)]
			let stall = self.stall;
			std::thread::Builder::new()
				.name("shell-recall".into())
				.stack_size(64 << 10)
				.spawn(move || {
					// All of one write: never more is in the pipe.
					let mut got = vec![0; BUF];
					#[cfg(test)]
					std::thread::sleep(stall);
					let n = read.read(&mut got).unwrap_or(0);
					#[cfg(test)]
					std::thread::sleep(stall);
					got.truncate(n);
					let _ = done.send(got);
					waker.wake();
				})?;
			self.reading = Some(reading);
			Ok(())
		}

		/// Whether the read under way has still not returned after `limit`.
		fn is_reading(&mut self, limit: Duration) -> bool {
			let Some(reading) = &self.reading else {
				return false;
			};
			match reading.recv_timeout(limit) {
				Ok(mut got) => self.back.append(&mut got),
				Err(RecvTimeoutError::Timeout) => return true,
				Err(RecvTimeoutError::Disconnected) => {},
			}
			self.reading = None;
			false
		}

		/// Whether a pending [`Self::recall`] is still to be taken up.
		pub const fn owes(&self) -> bool {
			self.reading.is_some() || !self.back.is_empty()
		}

		/// Whether a pending [`Self::recall`] is behind a child, which only
		/// more input moves on. Its thread may as well hold bytes that go
		/// before any more, so this gives it [`TURN`] to return them.
		pub fn behind(&mut self) -> bool {
			self.is_reading(TURN)
		}

		/// What reads returned that no [`Self::recall`] handed out.
		pub fn returned(&mut self) -> Vec<u8> {
			mem::take(&mut self.back)
		}

		/// None: the write end closes only once the children read everything,
		/// so nothing is left to write again, and a closed pipe is gone.
		#[allow(clippy::unused_self, reason = "same shape as the Unix channel")]
		pub const fn writer(&self) -> Option<OsPipe> {
			None
		}

		/// Never needed: a closed pipe ends every read.
		#[allow(clippy::unused_self, reason = "same shape as the Unix channel")]
		pub const fn end_again(&self) -> bool {
			false
		}

		/// Close the write end `pipe`, the only one, and return what no child
		/// read, then `held`, which the pump had not written.
		pub fn close(&mut self, mut pipe: Option<OsPipe>, held: &[u8]) -> Vec<u8> {
			let mut back = self.unread(&mut pipe);
			back.extend_from_slice(held);
			back
		}

		/// [`Self::close`] without what the pump holds.
		fn unread(&mut self, pipe: &mut Option<OsPipe>) -> Vec<u8> {
			if let Poll::Ready((back, _)) = self.recall(pipe.as_mut(), &[], Waker::noop()) {
				return back;
			}
			// Closing discards a write still in flight, so the read, or a child
			// ahead of it, must have it first.
			while pipe.as_ref().is_some_and(|p| p.0.unread()) {
				std::thread::yield_now();
			}
			// Ends every read that waits.
			*pipe = None;
			while self.is_reading(TURN) {}
			self.returned()
		}
	}

	impl OsPipe {
		/// Our overlapped server end of a named pipe (a process
		/// substitution's), not connected yet.
		pub fn server(handle: OwnedHandle) -> io::Result<Self> {
			WinEnd::new(handle).map(|e| Self(WinPipe::End(e)))
		}

		/// Ready once a client connected (also when it already left: the I/O
		/// then reports end of file or a broken pipe).
		pub fn poll_connect(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			match &mut self.0 {
				WinPipe::End(e) => e.poll_connect(cx),
				WinPipe::Bridge(_) => Poll::Ready(Ok(())),
			}
		}
	}

	/// The completion side of an end: the OVERLAPPED of the operation in
	/// flight (first, so the completion's OVERLAPPED pointer is this
	/// allocation's), its buffer, and what the owner learns. The kernel and
	/// the owner take turns on `ov` and `buf`: the owner touches them only
	/// with no operation in flight.
	#[repr(C)]
	struct Op {
		ov:    UnsafeCell<OVERLAPPED>,
		buf:   UnsafeCell<Box<[u8]>>,
		state: Mutex<OpState>,
	}

	#[derive(Default)]
	struct OpState {
		/// The finished operation: its Win32 error (0: success) and the bytes
		/// it moved.
		done:   Option<(u32, usize)>,
		waker:  Option<Waker>,
		/// The owner is gone while the operation ran: the completion closes
		/// the I/O object (the handle is closed already).
		orphan: Option<PTP_IO>,
	}

	#[allow(
		clippy::non_send_fields_in_send_ty,
		reason = "the OVERLAPPED's raw handle is only touched by the kernel or the owner, never both"
	)]
	// SAFETY: `ov` and `buf` are used by the kernel during an operation and
	// by the owner between operations, never both; `state` is locked.
	unsafe impl Send for Op {}
	// SAFETY: as above.
	unsafe impl Sync for Op {}

	/// Thread-pool completion of an operation on an end: record the result,
	/// wake the owner's task, release the operation's reference (freeing the
	/// buffer once the owner is gone) and, for a gone owner, the I/O object.
	/// It never polls anything.
	unsafe extern "system" fn on_complete(
		_instance: PTP_CALLBACK_INSTANCE,
		_context: *mut c_void,
		overlapped: *mut c_void,
		result: u32,
		moved: usize,
		_io: PTP_IO,
	) {
		if overlapped.is_null() {
			return;
		}
		// SAFETY: `overlapped` is the `ov` of an `Op`, its first field, whose
		// reference `WinEnd::start` handed to this completion.
		let op = unsafe { Arc::from_raw(overlapped.cast::<Op>().cast_const()) };
		let (waker, orphan) = {
			let mut st = op.state.lock();
			st.done = Some((result, moved));
			(st.waker.take(), st.orphan.take())
		};
		if let Some(tp) = orphan {
			// SAFETY: handed over by the gone owner, its handle closed and
			// nothing in flight any more; freed once this callback returns.
			unsafe { CloseThreadpoolIo(tp) };
		}
		if let Some(w) = waker {
			w.wake();
		}
	}

	/// The operation in flight on a [`WinEnd`].
	#[derive(Clone, Copy, PartialEq, Eq)]
	enum Inflight {
		Idle,
		Connecting,
		Reading,
		/// A write of the first `len` bytes of the buffer.
		Writing {
			len: usize,
		},
	}

	/// An operation to start.
	#[derive(Clone, Copy)]
	enum Kind {
		Connect,
		Read,
		Write(usize),
	}

	pub struct WinEnd {
		/// Our end; `None` only while dropping.
		handle:   Option<OwnedHandle>,
		/// The thread-pool I/O object our handle is bound to.
		tp:       PTP_IO,
		op:       Arc<Op>,
		inflight: Inflight,
		/// A finished read's bytes not handed out yet: `buf[start..end]`.
		start:    usize,
		end:      usize,
		eof:      bool,
	}

	impl WinEnd {
		fn new(handle: OwnedHandle) -> io::Result<Self> {
			// SAFETY: binds our overlapped handle to the default thread pool;
			// completions come to `on_complete`.
			let tp = unsafe {
				CreateThreadpoolIo(raw(&handle), Some(on_complete), ptr::null_mut(), ptr::null())
			};
			if tp == 0 {
				return Err(io::Error::last_os_error());
			}
			let op = Arc::new(Op {
				ov:    UnsafeCell::new(OVERLAPPED::default()),
				buf:   UnsafeCell::new(vec![0; BUF].into_boxed_slice()),
				state: Mutex::default(),
			});
			Ok(Self {
				handle: Some(handle),
				tp,
				op,
				inflight: Inflight::Idle,
				start: 0,
				end: 0,
				eof: false,
			})
		}

		fn raw(&self) -> HANDLE {
			self.handle.as_ref().map_or(INVALID_HANDLE_VALUE, raw)
		}

		/// The buffer, between operations.
		fn buf(&mut self) -> &mut [u8] {
			// SAFETY: no operation is in flight (callers check `inflight`), so
			// the kernel does not use it.
			unsafe { &mut *self.op.buf.get() }
		}

		/// Start an operation; on `Ok` its completion comes (also for one
		/// that finished at once: our handle is not set to skip completion
		/// packets on success).
		fn start(&mut self, kind: Kind) -> io::Result<()> {
			self.op.state.lock().done = None;
			let ov = self.op.ov.get();
			// SAFETY: no operation is in flight: only we touch `ov`.
			unsafe { *ov = OVERLAPPED::default() };
			let reference = Arc::into_raw(Arc::clone(&self.op));
			let h = self.raw();
			// SAFETY: announces the operation started below to the thread pool.
			unsafe { StartThreadpoolIo(self.tp) };
			// SAFETY: `ov` and the buffer live in `op`, which the completion
			// keeps alive through `reference`; nothing else touches them
			// until it came.
			let ok = unsafe {
				let buf = &mut *self.op.buf.get();
				match kind {
					Kind::Connect => ConnectNamedPipe(h, ov),
					Kind::Read => ReadFile(h, buf.as_mut_ptr(), buf.len() as u32, ptr::null_mut(), ov),
					Kind::Write(len) => WriteFile(h, buf.as_ptr(), len as u32, ptr::null_mut(), ov),
				}
			};
			if ok == 0 {
				let e = io::Error::last_os_error();
				if !is_os(&e, ERROR_IO_PENDING) {
					// A call that failed at once queues no completion.
					// SAFETY: undoes the `StartThreadpoolIo` above.
					unsafe { CancelThreadpoolIo(self.tp) };
					// SAFETY: the reference made above, never handed out.
					drop(unsafe { Arc::from_raw(reference) });
					return Err(e);
				}
			}
			self.inflight = match kind {
				Kind::Connect => Inflight::Connecting,
				Kind::Read => Inflight::Reading,
				Kind::Write(len) => Inflight::Writing { len },
			};
			Ok(())
		}

		/// The result of the operation in flight once it completed; else
		/// `cx`'s task is woken by the completion.
		fn poll_op(&mut self, cx: &Context<'_>) -> Poll<io::Result<usize>> {
			let mut st = self.op.state.lock();
			if let Some((code, moved)) = st.done.take() {
				drop(st);
				self.inflight = Inflight::Idle;
				return Poll::Ready(if code == 0 {
					Ok(moved)
				} else {
					Err(io::Error::from_raw_os_error(code as i32))
				});
			}
			if !st.waker.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
				st.waker = Some(cx.waker().clone());
			}
			Poll::Pending
		}

		/// Take a finished read's result into `start..end` / `eof`.
		fn took(&mut self, r: io::Result<usize>) -> io::Result<()> {
			match r {
				// A zero-byte write on the other end completes a read with
				// nothing: not the end of the stream.
				Ok(n) => {
					self.start = 0;
					self.end = n;
					Ok(())
				},
				Err(e) if hung_up(&e) => {
					self.eof = true;
					Ok(())
				},
				// A read we ended ([`Self::poll_available`]) before the pipe
				// handed it anything: not the end of the stream either.
				Err(e) if is_os(&e, ERROR_OPERATION_ABORTED) => Ok(()),
				Err(e) => Err(e),
			}
		}

		fn poll_connect(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			let r = match self.inflight {
				Inflight::Idle => match self.start(Kind::Connect) {
					Ok(()) => return self.poll_connect(cx),
					Err(e) => Err(e),
				},
				Inflight::Connecting => std::task::ready!(self.poll_op(cx)).map(drop),
				Inflight::Reading | Inflight::Writing { .. } => Ok(()),
			};
			Poll::Ready(match r {
				// Connected before we asked, or connected and gone already.
				Err(e) if is_os(&e, ERROR_PIPE_CONNECTED) || is_os(&e, ERROR_NO_DATA) => Ok(()),
				r => r,
			})
		}

		/// After its client left (a [`Bridge`] instance a probing open took):
		/// disconnect and listen again, the next [`Self::poll_connect`]
		/// waiting for a new client. Only with no operation in flight.
		fn relisten(&mut self) {
			// SAFETY: our own server handle; nothing is in flight on it.
			unsafe { DisconnectNamedPipe(self.raw()) };
			self.inflight = Inflight::Idle;
			self.start = 0;
			self.end = 0;
			self.eof = false;
		}

		/// Whether the connected client still holds its end: asking to
		/// connect again fails with `ERROR_PIPE_CONNECTED` then, and with
		/// `ERROR_NO_DATA` once it closed. Nothing reaches the client (a
		/// write, even of zero bytes, could end its pending read with
		/// nothing, which it takes for end of file). Only with no operation
		/// in flight; a connect that waits (the instance listens again)
		/// stays in flight, and the client counts as gone.
		fn client_open(&mut self) -> bool {
			match self.start(Kind::Connect) {
				Err(e) => is_os(&e, ERROR_PIPE_CONNECTED),
				Ok(()) => false,
			}
		}

		pub fn poll_read(&mut self, cx: &Context<'_>, out: &mut [u8]) -> Poll<io::Result<usize>> {
			loop {
				if self.start < self.end {
					let n = out.len().min(self.end - self.start);
					let (start, end) = (self.start, self.start + n);
					out[..n].copy_from_slice(&self.buf()[start..end]);
					self.start = end;
					return Poll::Ready(Ok(n));
				}
				if self.eof || out.is_empty() {
					return Poll::Ready(Ok(0));
				}
				let r = match self.inflight {
					Inflight::Idle => match self.start(Kind::Read) {
						Ok(()) => continue,
						Err(e) => Err(e),
					},
					Inflight::Reading => std::task::ready!(self.poll_op(cx)),
					Inflight::Connecting | Inflight::Writing { .. } => {
						return Poll::Ready(Err(io::ErrorKind::Unsupported.into()));
					},
				};
				if let Err(e) = self.took(r) {
					return Poll::Ready(Err(e));
				}
			}
		}

		/// Wait for the write in flight; a partial one is resubmitted.
		fn poll_settle(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			loop {
				let Inflight::Writing { len } = self.inflight else {
					return Poll::Ready(Ok(()));
				};
				let n = match std::task::ready!(self.poll_op(cx)) {
					Ok(n) => n,
					Err(e) => return Poll::Ready(Err(e)),
				};
				if n >= len {
					return Poll::Ready(Ok(()));
				}
				self.buf().copy_within(n..len, 0);
				if let Err(e) = self.start(Kind::Write(len - n)) {
					return Poll::Ready(Err(e));
				}
			}
		}

		/// Write behind: the bytes are copied and accepted once the operation
		/// is started, and the next write (or flush) waits for them to be in
		/// the pipe.
		pub fn poll_write(&mut self, cx: &Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
			if let Err(e) = std::task::ready!(self.poll_settle(cx)) {
				return Poll::Ready(Err(e));
			}
			if self.inflight != Inflight::Idle {
				return Poll::Ready(Err(io::ErrorKind::Unsupported.into()));
			}
			if data.is_empty() {
				return Poll::Ready(Ok(0));
			}
			let n = data.len().min(BUF);
			self.buf()[..n].copy_from_slice(&data[..n]);
			Poll::Ready(self.start(Kind::Write(n)).map(|()| n))
		}

		pub fn poll_flush(&mut self, cx: &Context<'_>) -> Poll<io::Result<()>> {
			self.poll_settle(cx)
		}

		/// [`OsPipe::poll_available`]. A read in flight is ended first
		/// (`CancelIoEx`) and taken with the bytes it read before its end:
		/// the pipe hands a chunk to the read in flight as it is written, and
		/// the read's status shows it only once its completion comes (a
		/// completion port updates it as it hands the completion out), so no
		/// peek sees that chunk before.
		pub fn poll_available(&mut self, cx: &Context<'_>) -> Poll<io::Result<usize>> {
			if self.inflight == Inflight::Reading {
				// SAFETY: the operation in flight on our open handle; once it
				// finished, the cancel finds nothing to end.
				unsafe { CancelIoEx(self.raw(), self.op.ov.get()) };
				let r = std::task::ready!(self.poll_op(cx));
				if let Err(e) = self.took(r) {
					return Poll::Ready(Err(e));
				}
			}
			let mut waiting = 0u32;
			// SAFETY: a zero-size peek on our open pipe handle takes no buffer
			// and reports the bytes waiting.
			let ok = unsafe {
				PeekNamedPipe(
					self.raw(),
					ptr::null_mut(),
					0,
					ptr::null_mut(),
					&raw mut waiting,
					ptr::null_mut(),
				)
			};
			if ok == 0 {
				let e = io::Error::last_os_error();
				if !hung_up(&e) {
					return Poll::Ready(Err(e));
				}
				waiting = 0;
			}
			Poll::Ready(Ok(self.end - self.start + waiting as usize))
		}

		/// Whether a write is in flight, by the status the kernel keeps: the
		/// completion callback comes later. That status trails the read that
		/// ends the write by a moment, hence the second look.
		fn writing(&self) -> bool {
			let ov = self.op.ov.get();
			matches!(self.inflight, Inflight::Writing { .. })
				&& (0..3).all(|look| {
					if look > 0 {
						std::thread::yield_now();
					}
					// SAFETY: reads the status the kernel writes into the
					// OVERLAPPED at completion (`HasOverlappedIoCompleted`);
					// volatile, as the kernel may write it concurrently.
					let status = unsafe { ptr::read_volatile(&raw const (*ov).Internal) };
					status == STATUS_PENDING as usize
				})
		}
	}

	impl Drop for WinEnd {
		/// Never waits. With an operation in flight it is cancelled and our
		/// handle closed; the completion that still comes owns the buffer
		/// (through its reference) and closes the I/O object.
		fn drop(&mut self) {
			let Some(handle) = self.handle.take() else {
				return;
			};
			let mut st = self.op.state.lock();
			if self.inflight != Inflight::Idle && st.done.is_none() {
				// Under the lock: the completion cannot close the I/O object
				// before the handle is closed, as the thread pool asks.
				// SAFETY: the operation in flight on our open handle.
				unsafe { CancelIoEx(raw(&handle), self.op.ov.get()) };
				drop(handle);
				st.orphan = Some(self.tp);
				return;
			}
			drop(st);
			drop(handle);
			// SAFETY: nothing is in flight on it; a completion callback still
			// returning keeps it alive until it has.
			unsafe { CloseThreadpoolIo(self.tp) };
		}
	}

	/// What a timer and its thread-pool callback share.
	struct TimerShared {
		state: Mutex<TimerState>,
	}

	struct TimerState {
		waker:      Option<Waker>,
		fired:      bool,
		/// The owner is gone before the callback: it closes the timer.
		owner_gone: bool,
		timer:      PTP_TIMER,
	}

	/// Thread-pool timer callback (runs once): wake the owner's task, or
	/// close the timer when the owner is gone. It never polls anything.
	unsafe extern "system" fn on_timer(
		_instance: PTP_CALLBACK_INSTANCE,
		context: *mut c_void,
		_timer: PTP_TIMER,
	) {
		// SAFETY: the reference `TimerImp::arm` handed to this one-shot
		// callback.
		let shared = unsafe { Arc::from_raw(context.cast::<TimerShared>().cast_const()) };
		let (waker, close) = {
			let mut st = shared.state.lock();
			st.fired = true;
			(st.waker.take(), st.owner_gone.then_some(st.timer))
		};
		if let Some(timer) = close {
			// SAFETY: its owner is gone; freed once this callback returns.
			unsafe { CloseThreadpoolTimer(timer) };
		}
		if let Some(w) = waker {
			w.wake();
		}
	}

	pub struct TimerImp {
		deadline: Instant,
		armed:    Option<Arc<TimerShared>>,
	}

	impl TimerImp {
		pub const fn new(deadline: Instant) -> Self {
			Self { deadline, armed: None }
		}

		/// A thread-pool timer due at the deadline (rounded up to the next
		/// 100 ns tick past it).
		fn arm(&self, waker: &Waker) -> io::Result<Arc<TimerShared>> {
			let shared = Arc::new(TimerShared {
				state: Mutex::new(TimerState {
					waker:      Some(waker.clone()),
					fired:      false,
					owner_gone: false,
					timer:      0,
				}),
			});
			let context = Arc::into_raw(Arc::clone(&shared));
			// SAFETY: `context` stays valid until the callback, which always
			// runs once the timer is set, reclaims it.
			let timer = unsafe {
				CreateThreadpoolTimer(Some(on_timer), context.cast_mut().cast(), ptr::null())
			};
			if timer == 0 {
				let e = io::Error::last_os_error();
				// SAFETY: the reference made above, never handed out.
				drop(unsafe { Arc::from_raw(context) });
				return Err(e);
			}
			shared.state.lock().timer = timer;
			let left = self.deadline.saturating_duration_since(Instant::now());
			// Relative due times are negative, in 100 ns units.
			let due = -i64::try_from(left.as_nanos() / 100 + 1).unwrap_or(i64::MAX);
			let due = FILETIME { dwLowDateTime: due as u32, dwHighDateTime: (due >> 32) as u32 };
			// SAFETY: our timer; a one-shot due time.
			unsafe { SetThreadpoolTimer(timer, &raw const due, 0, 0) };
			Ok(shared)
		}

		pub fn poll(&mut self, cx: &Context<'_>) -> Poll<()> {
			if Instant::now() >= self.deadline {
				return Poll::Ready(());
			}
			match &self.armed {
				Some(shared) => {
					let mut st = shared.state.lock();
					if !st.waker.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
						st.waker = Some(cx.waker().clone());
					}
				},
				None => match self.arm(cx.waker()) {
					Ok(shared) => self.armed = Some(shared),
					Err(_) => return Poll::Ready(()),
				},
			}
			if Instant::now() >= self.deadline {
				Poll::Ready(())
			} else {
				Poll::Pending
			}
		}
	}

	impl Drop for TimerImp {
		/// Never waits: a timer that has fired is closed here, one that has
		/// not is left to its callback, which runs once at the deadline.
		fn drop(&mut self) {
			let Some(shared) = self.armed.take() else {
				return;
			};
			let mut st = shared.state.lock();
			if st.fired {
				let timer = st.timer;
				drop(st);
				// SAFETY: fired, so nothing will start its callback again; a
				// callback still returning keeps it alive until it has.
				unsafe { CloseThreadpoolTimer(timer) };
			} else {
				st.owner_gone = true;
			}
		}
	}
}

#[cfg(all(test, any(target_os = "linux", target_os = "android")))]
mod write_wait_tests {
	use std::{
		io::Read,
		os::fd::AsRawFd,
		sync::{
			Arc,
			atomic::{AtomicUsize, Ordering},
		},
		task::{Context, Poll, Wake, Waker},
		time::{Duration, Instant},
	};

	use super::{Channel, pipe};

	/// A waker that counts its wakes.
	#[derive(Default)]
	struct Count(AtomicUsize);

	impl Wake for Count {
		fn wake(self: Arc<Self>) {
			self.0.fetch_add(1, Ordering::SeqCst);
		}
	}

	// Failure mode: a pump write of at most `PIPE_BUF` bytes (atomic: all of
	// it or `EAGAIN`) into a pipe with less room than that was woken as soon
	// as the pipe polled writable. gVisor polls a pipe writable whenever any
	// byte fits, so the pump retried, got `EAGAIN` and waited again at once,
	// spinning a CPU for as long as the reader left less room than the write
	// needed. The write must be made, and its task woken, only once it fits.
	// The Linux kernel polls a pipe writable only when a page is free, so
	// there the old wait did not wake early either.
	#[test]
	fn a_pump_write_that_does_not_fit_is_woken_only_once_its_room_comes() {
		let (mut ours, mut theirs) = pipe(true).expect("a pump pipe the child reads");
		// SAFETY: F_GETPIPE_SZ and sysconf only read.
		let (size, page) = unsafe {
			(libc::fcntl(theirs.as_raw_fd(), libc::F_GETPIPE_SZ), libc::sysconf(libc::_SC_PAGESIZE))
		};
		let (size, page) = (usize::try_from(size).unwrap(), usize::try_from(page).unwrap());
		let count = Arc::new(Count::default());
		let waker = Waker::from(Arc::clone(&count));
		let cx = Context::from_waker(&waker);
		// Every page in use, the last one 100 bytes full.
		for _ in 1..size / page {
			assert!(matches!(ours.poll_write(&cx, &vec![1u8; page]), Poll::Ready(Ok(n)) if n == page));
		}
		assert!(matches!(ours.poll_write(&cx, &[2u8; 100]), Poll::Ready(Ok(100))));
		// A page-sized write does not fit, and waits.
		let line = vec![3u8; page];
		assert!(ours.poll_write(&cx, &line).is_pending(), "a page does not fit");
		// The reader takes 50 bytes: room for page - 50 bytes, still not
		// the page. Nothing may wake the write for this.
		let mut some = [0u8; 50];
		theirs.read_exact(&mut some).unwrap();
		std::thread::sleep(Duration::from_millis(300));
		assert_eq!(count.0.load(Ordering::SeqCst), 0, "woken before the room for the page came");
		// The reader takes the rest of the first page: now it fits.
		let mut rest = vec![0u8; page - 50];
		theirs.read_exact(&mut rest).unwrap();
		let deadline = Instant::now() + Duration::from_secs(30);
		while count.0.load(Ordering::SeqCst) == 0 {
			assert!(Instant::now() < deadline, "not woken within 30 s of the room coming");
			std::thread::sleep(Duration::from_millis(1));
		}
		assert!(matches!(ours.poll_write(&cx, &line), Poll::Ready(Ok(n)) if n == page));
	}

	// Failure mode: a feed given back while the end's room thread has a write
	// of its held bytes in hand gives those bytes back twice: the thread makes
	// them into the pipe as the give-back drains it, and they come back again
	// as bytes the pipe never took.
	#[test]
	fn a_feed_given_back_with_a_write_in_hand_gives_each_byte_back_once() {
		let (mut ours, mut channel) = Channel::new().expect("a feed's pipe");
		let count = Arc::new(Count::default());
		let waker = Waker::from(Arc::clone(&count));
		let cx = Context::from_waker(&waker);
		// Whole pages until one does not fit: that one is in the thread's
		// hand, and the pump holds it.
		let mut expected = Vec::new();
		let mut held = None;
		for i in 0..1024u32 {
			let page = vec![u8::try_from(i % 250).unwrap() + 1; 4096];
			match ours.poll_write(&cx, &page) {
				Poll::Ready(Ok(4096)) => expected.extend_from_slice(&page),
				Poll::Pending => {
					held = Some(page);
					break;
				},
				other => panic!("a page write: {other:?}"),
			}
		}
		let held = held.expect("the pipe filled");
		std::thread::sleep(Duration::from_millis(100));
		assert_eq!(count.0.load(Ordering::SeqCst), 0, "the page was made with the pipe full");
		let back = channel.close(Some(ours), &held);
		expected.extend_from_slice(&held);
		assert_eq!(back.len(), expected.len(), "each byte once");
		assert!(back == expected, "in order");
	}

	// Failure mode: a feed given back while the pump holds bytes and the
	// end's room thread has no write in hand handed those bytes to the
	// thread, which put them in the pipe while the give-back read it: a
	// child reading then could take them ahead of the bytes given back,
	// which the pump writes again first. The give-back must only finish a
	// write under way, and put no new bytes in the pipe.
	#[test]
	fn a_feed_given_back_with_no_write_in_hand_puts_no_held_byte_in_the_pipe() {
		let (mut ours, mut channel) = Channel::new().expect("a feed's pipe");
		let mut child = channel.child_end().expect("the children's end");
		let count = Arc::new(Count::default());
		let waker = Waker::from(Arc::clone(&count));
		let cx = Context::from_waker(&waker);
		// Whole pages until one does not fit and the thread has it in hand.
		let mut expected = Vec::new();
		let mut page = None;
		for i in 0..1024u32 {
			let next = vec![u8::try_from(i % 250).unwrap() + 1; 4096];
			match ours.poll_write(&cx, &next) {
				Poll::Ready(Ok(4096)) => expected.extend_from_slice(&next),
				Poll::Pending => {
					page = Some(next);
					break;
				},
				other => panic!("a page write: {other:?}"),
			}
		}
		let page = page.expect("the pipe filled");
		// A child takes the first page: the thread makes the one in hand.
		let mut first = vec![0u8; 4096];
		child.read_exact(&mut first).unwrap();
		assert!(first == expected[..4096], "the child read the head");
		expected.drain(..4096);
		let deadline = Instant::now() + Duration::from_secs(30);
		while count.0.load(Ordering::SeqCst) == 0 {
			assert!(Instant::now() < deadline, "the page in hand was not made within 30 s");
			std::thread::sleep(Duration::from_millis(1));
		}
		assert!(matches!(ours.poll_write(&cx, &page), Poll::Ready(Ok(4096))));
		expected.extend_from_slice(&page);
		// Nothing in hand now, and the pump holds bytes it has not written.
		let Poll::Ready((back, made)) = channel.recall(Some(&mut ours), b"HELD", &waker) else {
			panic!("a recall is never pending");
		};
		assert_eq!(made, 0, "the give-back wrote held bytes");
		assert_eq!(back.len(), expected.len(), "only the bytes the pipe held");
		assert!(back == expected, "in order");
		std::thread::sleep(Duration::from_millis(100));
		assert_eq!(channel.holds(), 0, "held bytes reached the pipe after the give-back");
	}

	// Failure mode: the give-back reads the pipe to end of file, which a
	// process another thread forked holds off until its exec (or its end):
	// the dropping thread waits that long, the shell's own thread when the
	// last holder's `ExtProc` is dropped there. It must take what the pipe
	// holds and return while such a copy of the write end lives.
	#[test]
	fn a_feed_given_back_while_a_forked_copy_of_its_write_end_lives_returns_with_every_byte() {
		let (mut ours, mut channel) = Channel::new().expect("a feed's pipe");
		let cx = Context::from_waker(Waker::noop());
		assert!(matches!(ours.poll_write(&cx, b"held line\n"), Poll::Ready(Ok(10))));
		// A process forked now holds a copy of every descriptor, our write end
		// among them, until it reads a byte from `hold` (or `hold` closes).
		let (hold_r, mut hold_w) = std::io::pipe().unwrap();
		// SAFETY: the child only reads one byte and exits, both
		// async-signal-safe.
		let pid = unsafe { libc::fork() };
		if pid == 0 {
			let mut byte = 0u8;
			// SAFETY: reads one byte into a local from a descriptor it holds.
			unsafe {
				libc::read(hold_r.as_raw_fd(), (&raw mut byte).cast(), 1);
				libc::_exit(0);
			}
		}
		assert!(pid > 0, "fork: {}", std::io::Error::last_os_error());
		drop(hold_r);
		let (tx, done) = std::sync::mpsc::channel();
		std::thread::spawn(move || {
			let _ = tx.send(channel.close(Some(ours), b""));
		});
		// The wait only names a hang: the give-back returns at once or never.
		let back = done.recv_timeout(Duration::from_secs(30));
		let mut status = 0;
		// SAFETY: a non-blocking wait for our own child.
		let gone = unsafe { libc::waitpid(pid, &raw mut status, libc::WNOHANG) };
		std::io::Write::write_all(&mut hold_w, b"x").unwrap();
		drop(hold_w);
		// SAFETY: as above, now waiting for it to end.
		unsafe { libc::waitpid(pid, &raw mut status, 0) };
		assert_eq!(gone, 0, "the forked copy was still open when the give-back returned");
		assert_eq!(
			back.as_deref(),
			Ok(&b"held line\n"[..]),
			"every byte, without waiting for the copy"
		);
	}

	// Failure mode: where no room thread can be made (`pthread_create` at
	// the thread limit) a pump write that would wait fails, where the base
	// waited. It must wait for the pipe to poll writable instead, and be made
	// once, by the end itself.
	#[test]
	fn a_pump_write_waits_for_pollout_where_no_thread_can_be_made() {
		let (mut ours, mut theirs) = pipe(true).expect("a pump pipe the child reads");
		let count = Arc::new(Count::default());
		let waker = Waker::from(Arc::clone(&count));
		let cx = Context::from_waker(&waker);
		crate::sys::room::no_thread_on_this_thread(true);
		let page = [5u8; 4096];
		let mut put = 0;
		loop {
			match ours.poll_write(&cx, &page) {
				Poll::Ready(Ok(n)) => put += n,
				Poll::Ready(Err(e)) => panic!("a pump write that waits fails: {e}"),
				Poll::Pending => break,
			}
			assert!(put < 16 << 20, "the pipe never filled");
		}
		let mut got = vec![0u8; put];
		theirs
			.read_exact(&mut got)
			.expect("read what the pipe holds");
		let deadline = Instant::now() + Duration::from_secs(30);
		let n = loop {
			match ours.poll_write(&cx, &page) {
				Poll::Ready(Ok(n)) => break n,
				Poll::Ready(Err(e)) => panic!("the write that waited: {e}"),
				Poll::Pending => {
					assert!(Instant::now() < deadline, "not written within 30 s");
					std::thread::sleep(Duration::from_millis(1));
				},
			}
		};
		crate::sys::room::no_thread_on_this_thread(false);
		assert_eq!(n, page.len());
		drop(ours);
		let mut last = Vec::new();
		theirs.read_to_end(&mut last).expect("read the rest");
		assert_eq!(last, page, "written by the end itself, once");
	}
}
