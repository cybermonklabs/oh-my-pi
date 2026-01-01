//! A child's stdout and stderr drained, and its stdin fed, on the calling
//! thread.
//!
//! [`ChildIo`] moves bytes between the caller and a child's three pipes with
//! one wait on all of them at a time, as
//! `std::process::Child::wait_with_output` does: `poll(2)` on non-blocking
//! descriptors on Unix, overlapped I/O on Windows. Unlike std it waits under a
//! time bound, so the caller can also watch the child's exit and give up on
//! pipes another process keeps open.
//!
//! A call starts no thread. rcopy, and pi-vcs's synchronous git runner, used
//! to start one helper thread per pipe for every `git` call. In glibc each new
//! thread may get its own malloc arena, and an arena keeps the memory its
//! thread used once the thread is gone: `malloc_trim` does not shrink the top
//! of a non-main arena. A process that started many isolated runs kept that
//! memory.

use std::{
	io,
	process::{ChildStderr, ChildStdin, ChildStdout},
	sync::Arc,
	time::Duration,
};

use crate::git_process::Spawned;

/// Bytes one read takes from a pipe at most.
const READ_CHUNK: usize = 16 * 1024;
/// Bytes one write gives a pipe at most.
const WRITE_CHUNK: usize = 64 * 1024;

/// How the bytes given for a child's stdin went.
pub enum Stdin {
	/// The child was given no stdin.
	None,
	/// Every byte was written, and the pipe closed.
	Written,
	/// A write failed: the child closed its end, or the pipe broke.
	Failed(io::Error),
	/// Bytes were left when the caller stopped.
	Unfinished,
}

/// The pipes of one child, drained and fed by [`pump`](Self::pump).
pub struct ChildIo {
	stdout: sys::Reader,
	stderr: sys::Reader,
	stdin:  Option<sys::Writer>,
}

impl ChildIo {
	/// Takes `child`'s piped stdout and stderr, and its stdin when `stdin` is
	/// given (the child's stdin must then be piped).
	pub fn attach(child: &mut Spawned, stdin: Option<Arc<Vec<u8>>>) -> io::Result<Self> {
		Self::new(child.stdout.take(), child.stderr.take(), child.stdin.take(), stdin, usize::MAX)
	}

	/// Takes a child's stdout and stderr pipes, and its stdin pipe when `stdin`
	/// is given (a stdin pipe without bytes is closed). Of each output it keeps
	/// the first `limit` bytes and reads the rest to its end, so the child never
	/// waits on a full pipe ([`truncated`](Self::truncated)).
	pub fn new(
		stdout: Option<ChildStdout>,
		stderr: Option<ChildStderr>,
		stdin_pipe: Option<ChildStdin>,
		stdin: Option<Arc<Vec<u8>>>,
		limit: usize,
	) -> io::Result<Self> {
		let stdout = sys::Reader::new(stdout.map(Pipe::from), limit)?;
		let stderr = sys::Reader::new(stderr.map(Pipe::from), limit)?;
		let stdin = match (stdin, stdin_pipe) {
			(Some(bytes), Some(pipe)) => Some(sys::Writer::new(Pipe::from(pipe), bytes)?),
			_ => None,
		};
		Ok(Self { stdout, stderr, stdin })
	}

	/// Moves what the pipes have ready, for at most `timeout`: waits up to
	/// `timeout` for one of them when none is ready, then reads and writes until
	/// none is ready or `timeout` has passed. A pipe that never runs dry (a
	/// process that keeps writing to it) is read until `timeout`, not until it
	/// would block. Returns at once when this call finished the last open pipe;
	/// sleeps `timeout` when every pipe was finished before it, so a caller that
	/// reads a child's exit status between calls does not spin.
	///
	/// # Errors
	/// When the wait itself fails. A read or write that fails finishes its pipe
	/// instead (see [`finish`](Self::finish)).
	pub fn pump(&mut self, timeout: Duration) -> io::Result<()> {
		sys::pump(&mut self.stdout, &mut self.stderr, self.stdin.as_mut(), timeout)
	}

	/// Whether stdout and stderr reached their end, and stdin is written or
	/// failed.
	pub fn is_finished(&self) -> bool {
		self.stdout.is_finished()
			&& self.stderr.is_finished()
			&& self.stdin.as_ref().is_none_or(sys::Writer::is_finished)
	}

	/// Whether stdout and stderr gave more than the limit [`new`](Self::new)
	/// keeps.
	pub const fn truncated(&self) -> (bool, bool) {
		(self.stdout.kept.truncated, self.stderr.kept.truncated)
	}

	/// What was read from stdout and stderr, and how stdin went. Closes every
	/// pipe still open.
	pub fn finish(self) -> (Vec<u8>, Vec<u8>, Stdin) {
		let stdin = self.stdin.map_or(Stdin::None, sys::Writer::outcome);
		(self.stdout.into_bytes(), self.stderr.into_bytes(), stdin)
	}
}

/// One of a child's pipes, as the platform's I/O takes it.
struct Pipe(sys::Raw);

/// The bytes an output pipe gave, the first `limit` of them; the rest is read
/// and dropped.
struct Kept {
	bytes:     Vec<u8>,
	limit:     usize,
	truncated: bool,
}

impl Kept {
	const fn new(limit: usize) -> Self {
		Self { bytes: Vec::new(), limit, truncated: false }
	}

	fn push(&mut self, chunk: &[u8]) {
		let room = self.limit - self.bytes.len();
		if chunk.len() <= room {
			self.bytes.extend_from_slice(chunk);
		} else {
			self.bytes.extend_from_slice(&chunk[..room]);
			self.truncated = true;
		}
	}
}

impl From<ChildStdout> for Pipe {
	fn from(pipe: ChildStdout) -> Self {
		Self(sys::Raw::from(pipe))
	}
}

impl From<ChildStderr> for Pipe {
	fn from(pipe: ChildStderr) -> Self {
		Self(sys::Raw::from(pipe))
	}
}

impl From<ChildStdin> for Pipe {
	fn from(pipe: ChildStdin) -> Self {
		Self(sys::Raw::from(pipe))
	}
}

#[cfg(unix)]
mod sys {
	use std::{
		fs::File,
		io::{self, Read, Write},
		os::fd::{AsRawFd, OwnedFd, RawFd},
		sync::Arc,
		thread,
		time::{Duration, Instant},
	};

	use super::{Kept, Pipe, READ_CHUNK, Stdin, WRITE_CHUNK};

	pub type Raw = OwnedFd;

	/// Sets `O_NONBLOCK` on `fd`, so a read or write that cannot go on returns
	/// `WouldBlock` instead of parking the thread.
	fn set_nonblocking(fd: RawFd) -> io::Result<()> {
		// SAFETY: `fd` is an open descriptor this process owns; F_GETFL reads
		// its status flags.
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
		if flags < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: as above; F_SETFL changes only the status flags.
		if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(())
	}

	/// One output pipe and the bytes read from it. The pipe goes at its end
	/// (or at a read error).
	pub struct Reader {
		pipe:            Option<File>,
		pub(super) kept: Kept,
	}

	impl Reader {
		pub fn new(pipe: Option<Pipe>, limit: usize) -> io::Result<Self> {
			let pipe = pipe.map(|Pipe(fd)| File::from(fd));
			if let Some(file) = &pipe {
				set_nonblocking(file.as_raw_fd())?;
			}
			Ok(Self { pipe, kept: Kept::new(limit) })
		}

		/// Reads until the pipe has nothing more ready, or until `until` when it
		/// never runs dry.
		fn read_ready(&mut self, until: Instant) {
			let Some(pipe) = self.pipe.as_mut() else {
				return;
			};
			let mut buf = [0u8; READ_CHUNK];
			loop {
				match pipe.read(&mut buf) {
					Ok(0) => break,
					Ok(n) => {
						self.kept.push(&buf[..n]);
						// A process that keeps writing keeps the pipe ready: the
						// caller's bound must not wait for it to block.
						if Instant::now() >= until {
							return;
						}
					},
					Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
					Err(err) if err.kind() == io::ErrorKind::WouldBlock => return,
					Err(_) => break,
				}
			}
			self.pipe = None;
		}

		pub const fn is_finished(&self) -> bool {
			self.pipe.is_none()
		}

		pub fn into_bytes(self) -> Vec<u8> {
			self.kept.bytes
		}

		fn poll_entry(&self) -> Option<libc::pollfd> {
			let pipe = self.pipe.as_ref()?;
			Some(libc::pollfd { fd: pipe.as_raw_fd(), events: libc::POLLIN, revents: 0 })
		}
	}

	/// The child's stdin and the bytes for it. The pipe closes once every byte
	/// is written, so the child reads its end.
	pub struct Writer {
		pipe:    Option<File>,
		bytes:   Arc<Vec<u8>>,
		written: usize,
		error:   Option<io::Error>,
	}

	impl Writer {
		pub fn new(Pipe(fd): Pipe, bytes: Arc<Vec<u8>>) -> io::Result<Self> {
			let pipe = File::from(fd);
			set_nonblocking(pipe.as_raw_fd())?;
			Ok(Self { pipe: Some(pipe), bytes, written: 0, error: None })
		}

		/// Writes until every byte is written or the pipe takes no more now.
		fn write_ready(&mut self) {
			let Some(pipe) = self.pipe.as_mut() else {
				return;
			};
			while self.written < self.bytes.len() {
				let end = self.bytes.len().min(self.written + WRITE_CHUNK);
				match pipe.write(&self.bytes[self.written..end]) {
					Ok(0) => {
						self.error = Some(io::ErrorKind::WriteZero.into());
						break;
					},
					Ok(n) => self.written += n,
					Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
					Err(err) if err.kind() == io::ErrorKind::WouldBlock => return,
					Err(err) => {
						self.error = Some(err);
						break;
					},
				}
			}
			self.pipe = None;
		}

		pub const fn is_finished(&self) -> bool {
			self.pipe.is_none()
		}

		pub fn outcome(self) -> Stdin {
			match self.error {
				Some(err) => Stdin::Failed(err),
				None if self.written == self.bytes.len() && self.pipe.is_none() => Stdin::Written,
				None => Stdin::Unfinished,
			}
		}

		fn poll_entry(&self) -> Option<libc::pollfd> {
			let pipe = self.pipe.as_ref()?;
			Some(libc::pollfd { fd: pipe.as_raw_fd(), events: libc::POLLOUT, revents: 0 })
		}
	}

	pub fn pump(
		stdout: &mut Reader,
		stderr: &mut Reader,
		mut stdin: Option<&mut Writer>,
		timeout: Duration,
	) -> io::Result<()> {
		let until = Instant::now() + timeout;
		let open = !stdout.is_finished()
			|| !stderr.is_finished()
			|| stdin.as_deref().is_some_and(|writer| !writer.is_finished());
		if let Some(writer) = stdin.as_deref_mut() {
			// A child may read its stdin before it writes anything: start the
			// writing before the first wait.
			writer.write_ready();
		}
		// A finished pipe's entry has fd -1, which `poll` skips.
		let mut fds =
			[stdout.poll_entry(), stderr.poll_entry(), stdin.as_deref().and_then(Writer::poll_entry)]
				.map(|entry| entry.unwrap_or(libc::pollfd { fd: -1, events: 0, revents: 0 }));
		if fds.iter().all(|entry| entry.fd < 0) {
			if !open {
				thread::sleep(timeout);
			}
			return Ok(());
		}
		// Rounded up: a wait under a millisecond would spin.
		let millis = timeout.as_micros().div_ceil(1000).min(i32::MAX as u128) as libc::c_int;
		// SAFETY: `fds` is a live array of `fds.len()` initialized `pollfd`s.
		let ready = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, millis) };
		if ready < 0 {
			let err = io::Error::last_os_error();
			if err.kind() != io::ErrorKind::Interrupted {
				return Err(err);
			}
		}
		// Every open pipe is tried: one that is not ready answers `WouldBlock`.
		stdout.read_ready(until);
		stderr.read_ready(until);
		if let Some(writer) = stdin {
			writer.write_ready();
		}
		Ok(())
	}
}

#[cfg(windows)]
mod sys {
	use std::{
		io,
		os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
		ptr,
		sync::Arc,
		thread,
		time::{Duration, Instant},
	};

	use windows_sys::Win32::{
		Foundation::{
			ERROR_BROKEN_PIPE, ERROR_IO_INCOMPLETE, ERROR_IO_PENDING, ERROR_NOT_FOUND, HANDLE,
			WAIT_FAILED,
		},
		Storage::FileSystem::{ReadFile, WriteFile},
		System::{
			IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
			Threading::{CreateEventW, WaitForMultipleObjects},
		},
	};

	use super::{Kept, Pipe, READ_CHUNK, Stdin, WRITE_CHUNK};

	pub type Raw = OwnedHandle;

	/// How an overlapped operation ended.
	enum Done {
		/// It moved this many bytes.
		Moved(usize),
		/// The pipe broke: for a read, the end of the output.
		Broken,
		Failed(io::Error),
	}

	/// A pipe handle with at most one overlapped read or write in flight,
	/// signalled on an event of its own.
	///
	/// std opens its end of each child pipe for overlapped I/O, which its own
	/// `read_output` relies on: a read or write here returns at once, and the
	/// event says when it is done. The operation's `OVERLAPPED` and buffer are
	/// owned here, and dropping one in flight cancels it and waits for the
	/// cancellation before they are freed.
	struct Op {
		handle:  OwnedHandle,
		event:   OwnedHandle,
		/// On the heap: the kernel writes it until the operation is done.
		ov:      Box<OVERLAPPED>,
		buf:     Vec<u8>,
		pending: bool,
	}

	impl Op {
		fn new(Pipe(handle): Pipe) -> io::Result<Self> {
			// SAFETY: a manual-reset, unsignalled, unnamed event with default
			// security; the call has no other inputs.
			let event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
			if event.is_null() {
				return Err(io::Error::last_os_error());
			}
			// SAFETY: `event` is a new handle that nothing else owns.
			let event = unsafe { OwnedHandle::from_raw_handle(event) };
			// SAFETY: an all-zero OVERLAPPED is valid (offsets 0, no event).
			let ov = Box::new(unsafe { std::mem::zeroed::<OVERLAPPED>() });
			Ok(Self { handle, event, ov, buf: Vec::new(), pending: false })
		}

		fn handle(&self) -> HANDLE {
			self.handle.as_raw_handle()
		}

		/// Starts a read of up to [`READ_CHUNK`] bytes into the op's buffer.
		fn start_read(&mut self) -> Option<Done> {
			self.buf.resize(READ_CHUNK, 0);
			self.start(|handle, buf, ov| {
				// SAFETY: `buf` is valid for `READ_CHUNK` bytes and `ov` is the
				// op's own; both stay put until the op is done (see `Drop`).
				unsafe { ReadFile(handle, buf.as_mut_ptr(), READ_CHUNK as u32, ptr::null_mut(), ov) }
			})
		}

		/// Starts a write of `bytes`, copied into the op's buffer.
		fn start_write(&mut self, bytes: &[u8]) -> Option<Done> {
			self.buf.clear();
			self.buf.extend_from_slice(bytes);
			let len = self.buf.len() as u32;
			self.start(|handle, buf, ov| {
				// SAFETY: as in `start_read`, for `len` bytes.
				unsafe { WriteFile(handle, buf.as_ptr(), len, ptr::null_mut(), ov) }
			})
		}

		/// Issues one operation; `None` while it is in flight.
		fn start(
			&mut self,
			issue: impl FnOnce(HANDLE, &mut Vec<u8>, *mut OVERLAPPED) -> i32,
		) -> Option<Done> {
			debug_assert!(!self.pending, "one operation at a time");
			// SAFETY: as in `new`; the op is not in flight, so the kernel no
			// longer reads or writes `ov`.
			*self.ov = unsafe { std::mem::zeroed() };
			self.ov.hEvent = self.event.as_raw_handle();
			let handle = self.handle();
			let ov: *mut OVERLAPPED = &mut *self.ov;
			if issue(handle, &mut self.buf, ov) == 0 {
				let err = io::Error::last_os_error();
				return match err.raw_os_error() {
					Some(code) if code == ERROR_IO_PENDING as i32 => {
						self.pending = true;
						self.result()
					},
					Some(code) if code == ERROR_BROKEN_PIPE as i32 => Some(Done::Broken),
					_ => Some(Done::Failed(err)),
				};
			}
			// Done at once; the count is the operation's result.
			self.pending = true;
			self.result()
		}

		/// The operation's result without waiting: `None` while it runs.
		fn result(&mut self) -> Option<Done> {
			let mut moved = 0u32;
			// SAFETY: `ov` belongs to the operation issued on this handle.
			let ok = unsafe { GetOverlappedResult(self.handle(), &*self.ov, &mut moved, 0) };
			if ok != 0 {
				self.pending = false;
				return Some(Done::Moved(moved as usize));
			}
			let err = io::Error::last_os_error();
			match err.raw_os_error() {
				Some(code) if code == ERROR_IO_INCOMPLETE as i32 => None,
				Some(code) if code == ERROR_BROKEN_PIPE as i32 => {
					self.pending = false;
					Some(Done::Broken)
				},
				_ => {
					self.pending = false;
					Some(Done::Failed(err))
				},
			}
		}

		/// The event to wait on while an operation is in flight.
		fn waitable(&self) -> Option<HANDLE> {
			self.pending.then(|| self.event.as_raw_handle())
		}
	}

	impl Drop for Op {
		fn drop(&mut self) {
			if !self.pending {
				return;
			}
			// SAFETY: cancels the operation in flight on this op's own handle.
			let cancelled = unsafe { CancelIoEx(self.handle(), &*self.ov) } != 0
				|| io::Error::last_os_error().raw_os_error() == Some(ERROR_NOT_FOUND as i32);
			if cancelled {
				let mut moved = 0u32;
				// SAFETY: waits until the kernel is done with `ov` and `buf`;
				// it returns once the cancelled (or finished) operation ends.
				unsafe { GetOverlappedResult(self.handle(), &*self.ov, &mut moved, 1) };
			} else {
				// The operation may still be running: keep its OVERLAPPED and
				// buffer alive for good rather than free memory the kernel writes.
				std::mem::forget(std::mem::take(&mut self.buf));
				// SAFETY: as in `new`.
				std::mem::forget(std::mem::replace(
					&mut self.ov,
					Box::new(unsafe { std::mem::zeroed() }),
				));
			}
		}
	}

	/// One output pipe and the bytes read from it.
	pub struct Reader {
		op:              Option<Op>,
		pub(super) kept: Kept,
	}

	impl Reader {
		pub fn new(pipe: Option<Pipe>, limit: usize) -> io::Result<Self> {
			Ok(Self { op: pipe.map(Op::new).transpose()?, kept: Kept::new(limit) })
		}

		/// Takes every read that is done and starts the next, until one is in
		/// flight or the pipe ended; or until `until`, with no read in flight,
		/// when the pipe never runs dry.
		fn advance(&mut self, until: Instant) {
			let Some(op) = self.op.as_mut() else {
				return;
			};
			loop {
				let done = if op.pending {
					op.result()
				} else {
					op.start_read()
				};
				match done {
					None => return,
					Some(Done::Moved(0) | Done::Broken | Done::Failed(_)) => break,
					Some(Done::Moved(n)) => {
						self.kept.push(&op.buf[..n]);
						// A process that keeps writing completes every read at once:
						// the caller's bound must not wait for one to stay in flight.
						if Instant::now() >= until {
							return;
						}
					},
				}
			}
			self.op = None;
		}

		pub const fn is_finished(&self) -> bool {
			self.op.is_none()
		}

		pub fn into_bytes(self) -> Vec<u8> {
			self.kept.bytes
		}
	}

	/// The child's stdin and the bytes for it, closed once all are written.
	pub struct Writer {
		op:      Option<Op>,
		bytes:   Arc<Vec<u8>>,
		written: usize,
		error:   Option<io::Error>,
	}

	impl Writer {
		pub fn new(pipe: Pipe, bytes: Arc<Vec<u8>>) -> io::Result<Self> {
			Ok(Self { op: Some(Op::new(pipe)?), bytes, written: 0, error: None })
		}

		fn advance(&mut self) {
			let Some(op) = self.op.as_mut() else {
				return;
			};
			loop {
				let done = if op.pending {
					op.result()
				} else if self.written < self.bytes.len() {
					let end = self.bytes.len().min(self.written + WRITE_CHUNK);
					op.start_write(&self.bytes[self.written..end])
				} else {
					break;
				};
				match done {
					None => return,
					Some(Done::Moved(0)) => {
						self.error = Some(io::ErrorKind::WriteZero.into());
						break;
					},
					Some(Done::Moved(n)) => self.written += n,
					Some(Done::Broken) => {
						self.error = Some(io::ErrorKind::BrokenPipe.into());
						break;
					},
					Some(Done::Failed(err)) => {
						self.error = Some(err);
						break;
					},
				}
			}
			self.op = None;
		}

		pub const fn is_finished(&self) -> bool {
			self.op.is_none()
		}

		pub fn outcome(self) -> Stdin {
			match self.error {
				Some(err) => Stdin::Failed(err),
				None if self.written == self.bytes.len() && self.op.is_none() => Stdin::Written,
				None => Stdin::Unfinished,
			}
		}
	}

	pub fn pump(
		stdout: &mut Reader,
		stderr: &mut Reader,
		mut stdin: Option<&mut Writer>,
		timeout: Duration,
	) -> io::Result<()> {
		let until = Instant::now() + timeout;
		let open = !stdout.is_finished()
			|| !stderr.is_finished()
			|| stdin.as_deref().is_some_and(|writer| !writer.is_finished());
		let advance = |stdout: &mut Reader, stderr: &mut Reader, stdin: Option<&mut Writer>| {
			stdout.advance(until);
			stderr.advance(until);
			if let Some(writer) = stdin {
				writer.advance();
			}
		};
		advance(stdout, stderr, stdin.as_deref_mut());
		if Instant::now() >= until {
			// A pipe that never ran dry took the whole bound (its reader may have
			// no read in flight to wait on).
			return Ok(());
		}
		let mut events: [HANDLE; 3] = [ptr::null_mut(); 3];
		let mut count = 0;
		for event in [
			stdout.op.as_ref().and_then(Op::waitable),
			stderr.op.as_ref().and_then(Op::waitable),
			stdin
				.as_deref()
				.and_then(|writer| writer.op.as_ref())
				.and_then(Op::waitable),
		]
		.into_iter()
		.flatten()
		{
			events[count] = event;
			count += 1;
		}
		if count == 0 {
			// Every pipe is finished: `advance` leaves each one in flight or done
			// before `until`. When this call finished the last one, the caller
			// reads the pipes' end now, not after `timeout`.
			if !open {
				thread::sleep(timeout);
			}
			return Ok(());
		}
		// Rounded up: a wait under a millisecond would spin.
		let millis = until
			.saturating_duration_since(Instant::now())
			.as_micros()
			.div_ceil(1000)
			.min(u128::from(u32::MAX - 1)) as u32;
		// SAFETY: the first `count` entries of `events` are open event handles.
		let woke = unsafe { WaitForMultipleObjects(count as u32, events.as_ptr(), 0, millis) };
		if woke == WAIT_FAILED {
			return Err(io::Error::last_os_error());
		}
		advance(stdout, stderr, stdin);
		Ok(())
	}
}
