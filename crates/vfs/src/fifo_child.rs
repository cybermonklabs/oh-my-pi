//! A FIFO's blocking `open(2)` run in a child process (Linux), so that an
//! open that is cancelled or dropped can be ended without opening the
//! FIFO's other end.
//!
//! A read-only open of a FIFO waits in `open(2)` until a writer opens the
//! FIFO, and nothing but such a writer ends that wait for a thread. A
//! process that may not write the FIFO cannot open one: the thread stays in
//! `open(2)` until the next writer opens, takes that writer's connection
//! and closes it, and the writer's bytes are lost. Here the `open(2)` runs
//! in a child instead, which [`Stop::stop`] kills: a child killed in
//! `open(2)` leaves it with no end of the FIFO, so the next writer finds no
//! reader (`ENXIO`), as it does once a released helper has closed its end.
//!
//! The child is a copy of this process (no `CLONE_VM`), made by `clone3`,
//! or `clone` where `clone3` is refused, with `CLONE_PIDFD`: the pidfd
//! names it whatever happens to its number, and kills and reaps go through
//! it. Its exit signal is 0, so its end sends no `SIGCHLD`, and no
//! `waitpid(-1)` or `waitid(P_ALL)` without `__WALL` or `__WCLONE` reaps
//! it. It starts with every signal blocked, so no handler of this process
//! runs in it. It asks for `SIGKILL` once the thread that made it ends
//! (`PR_SET_PDEATHSIG`; it exits at once where this process already has),
//! closes every descriptor it does not need, says so, waits until this side
//! tells it to go on, opens the FIFO with the caller's flags, sends what it
//! got back over a socket (`SCM_RIGHTS`), and exits. This side tells it to
//! go on only once its pidfd is in the stop's slot, the open is not
//! stopped, and signal 0 reaches it through the pidfd ([`signals`]); else
//! it tries to tell it to open nothing, to shut its socket and to kill it,
//! and reaps it ([`reap_or_leave`]): one that has not exited yet by a
//! thread of its own, or here, waiting, where no thread can be started.
//! Where a filter refuses all three, the child waits for its go-ahead
//! until every copy of the socket is closed or the thread that made it
//! ends, having opened nothing.
//! Until it has closed them it holds a copy of each of this process's
//! descriptors: a moment, as for any fork.
//! Where `close_range` fails (before Linux 5.9, or refused by a filter), it
//! opens nothing.
//!
//! A limit: that signal 0 reaches the child does not prove that `SIGKILL`
//! does. Under a filter that lets signal 0 through `pidfd_send_signal` but
//! refuses `SIGKILL`, a stop cannot end the child's `open(2)`, and a
//! cancelled open can take the next writer's connection, and that writer's
//! bytes are lost.
//!
//! A writer that connects before the stop is the open's own: the end the
//! child got, or sent, is closed unread when the stop comes, as the end of
//! an open cancelled after it returned is closed; this side reads nothing
//! from it. [`Stop::stop`] returns once the killed child has exited, so its
//! own copy of that end is closed by then; one it sent is closed by the
//! thread that waits for it, once that thread runs.
//!
//! Where the child cannot be made (a kernel without `CLONE_PIDFD` or
//! without waiting by pidfd, a filter that refuses the calls or the signal,
//! no `close_range`, no descriptor or process left), nothing is opened and
//! [`open`] says so ([`NotStarted`]): the caller then opens as it does
//! without a child.
//!
//! The kernel facts this rests on: `clone` takes `CLONE_PIDFD` since Linux
//! 5.2, `clone3` came in 5.3, `pidfd_send_signal` in 5.1, waiting by pidfd
//! (`waitid` with `P_PIDFD`) in 5.4, and `close_range` in 5.9.

use std::{
	ffi::CString,
	fs, io,
	os::fd::{AsFd as _, AsRawFd as _, BorrowedFd, FromRawFd as _, OwnedFd, RawFd},
	sync::{
		Arc, Mutex, MutexGuard, PoisonError,
		atomic::{AtomicBool, Ordering},
	},
};

/// What the child opens: `path`, relative to the directory `dir` (`None`:
/// the working directory), with `flags`, to which `O_CLOEXEC` is added.
/// `keep` is a descriptor of this process that `path` needs in the child (a
/// pin that `/proc/self/fd/N` names).
pub(crate) struct Request {
	pub(crate) dir:   Option<RawFd>,
	pub(crate) path:  CString,
	pub(crate) flags: libc::c_int,
	pub(crate) keep:  Option<RawFd>,
}

/// How a child's open ended ([`open`]).
pub(crate) enum Opened {
	/// The FIFO's end, as the caller's own `open(2)` returns it.
	File(fs::File),
	/// The open failed, with the error the caller's own `open(2)` gives.
	Failed(io::Error),
	/// The open was stopped ([`Stop::stop`]): the child was killed, and an
	/// end it had sent was closed unread.
	Stopped,
}

/// No child was started, or it ended before its open: nothing was opened.
pub(crate) struct NotStarted;

/// The stop of a child's open, shared by the thread that waits for the
/// child ([`open`]) and the one that ends the open.
pub(crate) struct Stop {
	/// A pipe whose read end the waiting thread polls, and to whose write
	/// end [`Stop::stop`] writes.
	read:    OwnedFd,
	write:   OwnedFd,
	stopped: AtomicBool,
	plain:   AtomicBool,
	/// The child's pidfd, which [`Stop::stop`] kills it through, until the
	/// stop is dropped: a stop while the child is reaped still kills it.
	child:   Mutex<Option<Arc<OwnedFd>>>,
}

impl Stop {
	pub(crate) fn new() -> io::Result<Self> {
		let mut fds = [0; 2];
		// SAFETY: pipe2 writes two descriptors into the array, which outlives
		// the call.
		if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: both were just opened, and nothing else owns them.
		let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
		Ok(Self {
			read,
			write,
			stopped: AtomicBool::new(false),
			plain: AtomicBool::new(false),
			child: Mutex::new(None),
		})
	}

	/// Stops the open: kills its child, if one runs, whose `open(2)` then
	/// ends with no end of the FIFO, and wakes the thread that waits for it.
	/// Returns once the child has exited (at most [`EXIT_WAIT`] after the
	/// kill), so it holds no end of the FIFO by then.
	pub(crate) fn stop(&self) {
		self.stopped.store(true, Ordering::SeqCst);
		let child = lock(&self.child).clone();
		if let Some(child) = child {
			kill(child.as_fd());
			exited(child.as_fd());
		}
		// SAFETY: writes one byte of a live buffer to our own descriptor,
		// which does not block; a full pipe wakes the poll already.
		unsafe { libc::write(self.write.as_raw_fd(), [1u8].as_ptr().cast(), 1) };
	}

	pub(crate) fn stopped(&self) -> bool {
		self.stopped.load(Ordering::SeqCst)
	}

	/// Marks the way to the caller's own `open(2)`, taken where no child
	/// opened ([`NotStarted`]): false when the open was stopped first, and
	/// the caller must open nothing. A stop after the mark sees it
	/// ([`Stop::plain`]), and ends that `open(2)` as it ends any other.
	pub(crate) fn go_plain(&self) -> bool {
		self.plain.store(true, Ordering::SeqCst);
		!self.stopped()
	}

	/// Whether the open went on to the caller's own `open(2)`.
	pub(crate) fn plain(&self) -> bool {
		self.plain.load(Ordering::SeqCst)
	}
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
	mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How long [`Stop::stop`] waits for a killed child to exit. A child killed
/// in `open(2)` of a FIFO exits at once; one the kernel holds in an
/// uninterruptible wait exits when that ends.
const EXIT_WAIT: std::time::Duration = std::time::Duration::from_millis(100);

/// Waits until the child `pidfd` names has exited (its pidfd is readable),
/// at most [`EXIT_WAIT`]. Its descriptors are closed by then: the kernel
/// closes them before it marks the child exited.
fn exited(pidfd: BorrowedFd<'_>) {
	let deadline = std::time::Instant::now() + EXIT_WAIT;
	loop {
		let left = deadline.saturating_duration_since(std::time::Instant::now());
		let ms = libc::c_int::try_from(left.as_millis()).unwrap_or(libc::c_int::MAX);
		let mut fd = libc::pollfd { fd: pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: polls our own descriptor from a live `pollfd`.
		let ready = unsafe { libc::poll(&raw mut fd, 1, ms) };
		if ready >= 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted || ms == 0 {
			return;
		}
	}
}

/// Sends `SIGKILL` through `pidfd`, which never reaches another process.
fn kill(pidfd: BorrowedFd<'_>) {
	// SAFETY: `pidfd` is open for the call; a null siginfo makes the kernel
	// fill in what kill(2) would, and the flags are 0.
	unsafe {
		libc::syscall(
			libc::SYS_pidfd_send_signal,
			pidfd.as_raw_fd(),
			libc::SIGKILL,
			std::ptr::null::<libc::siginfo_t>(),
			0u32,
		)
	};
}

/// Whether a signal reaches the child `pidfd` names (signal 0, which only
/// checks): where a filter refuses `pidfd_send_signal`, no stop could kill
/// it.
fn signals(pidfd: BorrowedFd<'_>) -> bool {
	// SAFETY: as in [`kill`]; signal 0 is sent to no one.
	let sent = unsafe {
		libc::syscall(
			libc::SYS_pidfd_send_signal,
			pidfd.as_raw_fd(),
			0,
			std::ptr::null::<libc::siginfo_t>(),
			0u32,
		)
	};
	sent == 0
}

/// Tells the child on `socket` what to do: [`GO`] or [`NO_GO`].
fn tell(socket: BorrowedFd<'_>, code: libc::c_int) -> bool {
	// SAFETY: sends the bytes of a live integer on our own socket.
	let sent = unsafe {
		libc::send(
			socket.as_raw_fd(),
			(&raw const code).cast(),
			size_of::<libc::c_int>(),
			libc::MSG_NOSIGNAL,
		)
	};
	usize::try_from(sent).is_ok_and(|sent| sent == size_of::<libc::c_int>())
}

/// Shuts this side's sending half of `socket`: the child's `recv` then
/// ends, even where another process holds a copy of the socket. A filter
/// that refuses the call is not seen here.
fn shut(socket: BorrowedFd<'_>) {
	// SAFETY: shuts the sending half of our own socket.
	unsafe { libc::shutdown(socket.as_raw_fd(), libc::SHUT_WR) };
}

/// Whether this process may not write `path`, relative to `dir` (a final
/// symbolic link not followed with `nofollow`), by its effective IDs:
/// `faccessat` refuses `W_OK` with `EACCES`. Any other answer (it may, the
/// check failed, or was refused otherwise) is false.
pub(crate) fn may_not_write(dir: RawFd, path: &std::ffi::CStr, nofollow: bool) -> bool {
	let flags = libc::AT_EACCESS
		| if nofollow {
			libc::AT_SYMLINK_NOFOLLOW
		} else {
			0
		};
	// SAFETY: `path` is a NUL-terminated string alive for the call, and
	// `dir` is the working directory or a descriptor the caller holds.
	let refused = unsafe { libc::faccessat(dir, path.as_ptr(), libc::W_OK, flags) } != 0;
	refused && io::Error::last_os_error().raw_os_error() == Some(libc::EACCES)
}

/// What the child sends: the open's result (0, with the end; else the
/// open's `errno`), [`READY`], or [`NOT_OPENED`].
const OPENED: libc::c_int = 0;

/// The child has closed every descriptor it does not need.
const READY: libc::c_int = -1;

/// The child could not take a step before its open, and opened nothing.
const NOT_OPENED: libc::c_int = -2;

/// What this side sends the child once a stop can reach it: go on to the
/// open. A child given anything else, or whose socket ends first, opens
/// nothing.
const GO: libc::c_int = 1;

/// What this side sends the child where no stop could reach it: open
/// nothing, and exit. Sent, and the socket then shut ([`shut`]), not left
/// to the socket's end, which a process forked meanwhile that holds a copy
/// of the socket would delay.
const NO_GO: libc::c_int = 2;

/// Opens as `request` says in a child, and waits until the child answers
/// or the open is stopped ([`Stop::stop`]). [`NotStarted`] where no child
/// was made, no stop could kill it, or it ended before its open: nothing
/// was opened.
pub(crate) fn open(stop: &Stop, request: &Request) -> Result<Opened, NotStarted> {
	#[cfg(test)]
	let id = seam::id(request);
	#[cfg(test)]
	if seam::refused(id) {
		return Err(NotStarted);
	}
	if stop.stopped() {
		return Ok(Opened::Stopped);
	}
	let calls = Calls::probe();
	if !calls.clone3 && !calls.clone {
		return Err(NotStarted);
	}
	let (ours, theirs) = socket_pair().map_err(|_| NotStarted)?;
	// No test looks for a FIFO's ends while the child holds its copies of
	// this process's descriptors (`crate::tests::child_spawn_guard`).
	#[cfg(test)]
	let Some(spawning) = crate::tests::child_spawn_guard(|| stop.stopped()) else {
		return Ok(Opened::Stopped);
	};
	#[cfg(test)]
	let mut spawning = Some(spawning);
	let child = Arc::new(start(calls, request, theirs.as_raw_fd())?);
	drop(theirs);
	#[cfg(test)]
	seam::note_started(id);
	#[cfg(test)]
	seam::pause(id);
	// The stop kills the child through the slot from now on; a stop that
	// came before it was filled is seen here, and the child, not told to go
	// on, has opened nothing.
	*lock(&stop.child) = Some(Arc::clone(&child));
	// In tests, a seam refuses every signal to the child, as a filter
	// would, and holds a copy of the socket, as a fork would.
	#[cfg(test)]
	let refused = seam::unsignalled(id, ours.as_fd());
	#[cfg(not(test))]
	let refused = false;
	if stop.stopped() {
		stop.stop();
	} else if refused || !(signals(child.as_fd()) && tell(ours.as_fd(), GO)) {
		// No stop could reach it. It is told to open nothing, its socket is
		// shut, and it is killed, each as far as a filter lets it through:
		// the results are not checked. Where all three are refused, it waits
		// for its go-ahead until every copy of the socket is closed or the
		// thread that made it ends, having opened nothing. One not exited
		// yet is reaped by a thread of its own, or here, waiting, where no
		// thread can be started ([`reap_or_leave`]).
		tell(ours.as_fd(), NO_GO);
		shut(ours.as_fd());
		if !refused {
			kill(child.as_fd());
		}
		#[cfg(test)]
		seam::closed(spawning.as_ref(), child.as_fd());
		reap_or_leave(child, true);
		return Err(NotStarted);
	}
	let pidfd = child.as_raw_fd();
	let mut answer = None;
	loop {
		if stop.stopped() {
			break;
		}
		let mut fds = [
			libc::pollfd { fd: ours.as_raw_fd(), events: libc::POLLIN, revents: 0 },
			libc::pollfd { fd: stop.read.as_raw_fd(), events: libc::POLLIN, revents: 0 },
			libc::pollfd { fd: pidfd, events: libc::POLLIN, revents: 0 },
		];
		// SAFETY: polls our own descriptors from a live array of three.
		let ready = unsafe { libc::poll(fds.as_mut_ptr(), 3, -1) };
		if ready < 0 {
			let err = io::Error::last_os_error();
			if err.kind() == io::ErrorKind::Interrupted {
				continue;
			}
			answer = Some(Answer::Failed(err));
			break;
		}
		if stop.stopped() {
			break;
		}
		if fds[0].revents != 0 {
			match receive(ours.as_fd(), 0) {
				Some(Message { code: READY, .. }) => {
					// The child has closed its copies of this process's
					// descriptors.
					#[cfg(test)]
					spawning.take();
				},
				Some(message) => {
					answer = Some(Answer::Sent(message));
					break;
				},
				None => {
					answer = Some(Answer::Gone);
					break;
				},
			}
		} else if fds[2].revents != 0 {
			// The child ended: what it sent first is read below.
			break;
		}
	}
	// The child is killed unless it answered, and reaped either way; its
	// pidfd stays in the slot, so a stop meanwhile kills it.
	let killed = answer.is_none() || stop.stopped();
	if killed {
		stop_child(stop);
	}
	#[cfg(test)]
	seam::closed(spawning.as_ref(), child.as_fd());
	reap_or_leave(child, killed);
	// Whatever else the socket holds: the answer of a child that ended, or
	// an end sent before the stop, which is closed unread.
	let mut late = None;
	while let Some(message) = receive(ours.as_fd(), libc::MSG_DONTWAIT) {
		if message.code != READY && late.is_none() {
			late = Some(message);
		}
	}
	let answer = match answer {
		Some(answer) => answer,
		None if stop.stopped() => return Ok(Opened::Stopped),
		None => late.map_or(Answer::Gone, Answer::Sent),
	};
	let message = match answer {
		Answer::Sent(message) => message,
		Answer::Failed(err) => return Ok(Opened::Failed(err)),
		Answer::Gone => {
			return Ok(Opened::Failed(io::Error::other(
				"the FIFO open's child ended without an answer",
			)));
		},
	};
	match (message.code, message.end) {
		(OPENED, Some(end)) => {
			#[cfg(test)]
			seam::hold(id, stop);
			// A stop that came once the child had opened closes the end
			// unread, as the end of a cancelled open is closed.
			if stop.stopped() {
				drop(end);
				return Ok(Opened::Stopped);
			}
			Ok(Opened::File(fs::File::from(end)))
		},
		(NOT_OPENED, _) => Err(NotStarted),
		(code, _) if code > 0 && !stop.stopped() => {
			Ok(Opened::Failed(io::Error::from_raw_os_error(code)))
		},
		_ if stop.stopped() => Ok(Opened::Stopped),
		_ => Ok(Opened::Failed(io::Error::other("the FIFO open's child answered nothing known"))),
	}
}

/// Kills the child, if it still runs, through the stop's slot.
fn stop_child(stop: &Stop) {
	let child = lock(&stop.child).clone();
	if let Some(child) = child {
		kill(child.as_fd());
	}
}

/// What ended the wait for the child.
enum Answer {
	/// It sent its open's result.
	Sent(Message),
	/// The wait itself failed.
	Failed(io::Error),
	/// It ended without a result.
	Gone,
}

/// A message of the child's: a code and, with [`OPENED`], the end.
struct Message {
	code: libc::c_int,
	end:  Option<OwnedFd>,
}

/// Room for one descriptor's control message, aligned for `cmsghdr`.
#[repr(C, align(8))]
struct Control([u8; 64]);

/// Receives one message from `socket`, with `flags` beside
/// `MSG_CMSG_CLOEXEC`; `None` at its end, where nothing waits (with
/// `MSG_DONTWAIT`), and where the call fails. A descriptor past the first
/// is closed.
fn receive(socket: BorrowedFd<'_>, flags: libc::c_int) -> Option<Message> {
	let mut code: libc::c_int = 0;
	let mut iov =
		libc::iovec { iov_base: (&raw mut code).cast(), iov_len: size_of::<libc::c_int>() };
	let mut control = Control([0; 64]);
	// SAFETY: an all-zero msghdr is valid; its pointers are set below.
	let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
	message.msg_iov = &raw mut iov;
	message.msg_iovlen = 1;
	message.msg_control = control.0.as_mut_ptr().cast();
	message.msg_controllen = control.0.len() as _;
	let got = loop {
		// SAFETY: `message` points at live buffers of the lengths it gives.
		let got = unsafe {
			libc::recvmsg(socket.as_raw_fd(), &raw mut message, libc::MSG_CMSG_CLOEXEC | flags)
		};
		if got >= 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
			break got;
		}
	};
	if got <= 0 {
		return None;
	}
	let mut end = None;
	// SAFETY: the kernel filled `message`'s control buffer, which the
	// macros walk within `msg_controllen`.
	unsafe {
		let mut header = libc::CMSG_FIRSTHDR(&raw const message);
		while !header.is_null() {
			if (*header).cmsg_level == libc::SOL_SOCKET && (*header).cmsg_type == libc::SCM_RIGHTS {
				let data = libc::CMSG_DATA(header).cast::<libc::c_int>();
				let bytes = (*header).cmsg_len as usize - libc::CMSG_LEN(0) as usize;
				for at in 0..bytes / size_of::<libc::c_int>() {
					let fd = OwnedFd::from_raw_fd(data.add(at).read_unaligned());
					if end.is_none() {
						end = Some(fd);
					}
				}
			}
			header = libc::CMSG_NXTHDR(&raw const message, header);
		}
	}
	let whole = usize::try_from(got).is_ok_and(|got| got >= size_of::<libc::c_int>());
	Some(Message { code: if whole { code } else { NOT_OPENED - 1 }, end })
}

/// Reaps the child `pidfd` names. A killed child that has not exited yet
/// (the kernel holds it in an uninterruptible wait past [`EXIT_WAIT`]) is
/// reaped by a detached thread, so that the open returns: a killed child
/// sends nothing more. Where no thread can be started, it is reaped here.
fn reap_or_leave(pidfd: Arc<OwnedFd>, killed: bool) {
	if killed && !has_exited(pidfd.as_fd()) {
		let theirs = Arc::clone(&pidfd);
		let reaper = std::thread::Builder::new()
			.name("omp-fifo-reap".into())
			.spawn(move || reap(theirs.as_fd()));
		if reaper.is_ok() {
			return;
		}
	}
	reap(pidfd.as_fd());
}

/// Whether the child `pidfd` names has exited: its pidfd is readable.
fn has_exited(pidfd: BorrowedFd<'_>) -> bool {
	let mut fd = libc::pollfd { fd: pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
	// SAFETY: polls our own descriptor from a live `pollfd`, without waiting.
	let ready = unsafe { libc::poll(&raw mut fd, 1, 0) };
	ready > 0
}

/// Waits for the child `pidfd` names to end, and reaps it.
fn reap(pidfd: BorrowedFd<'_>) {
	loop {
		// SAFETY: an all-zero siginfo_t is valid for waitid to fill.
		let mut ended: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: waits by pidfd (`P_PIDFD`, 3) for our own child, which has
		// exit signal 0 and so is a "clone" child (`__WCLONE`).
		let waited = unsafe {
			libc::syscall(
				libc::SYS_waitid,
				3,
				pidfd.as_raw_fd(),
				&raw mut ended,
				libc::WEXITED | libc::__WCLONE,
				std::ptr::null_mut::<libc::c_void>(),
			)
		};
		if waited == 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
			return;
		}
	}
}

/// A pair of connected sockets that keep each message whole, close on
/// `exec`: (this process's, the child's).
fn socket_pair() -> io::Result<(OwnedFd, OwnedFd)> {
	let mut fds = [0; 2];
	// SAFETY: socketpair writes two descriptors into the array, which
	// outlives the call.
	if unsafe {
		libc::socketpair(
			libc::AF_UNIX,
			libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC,
			0,
			fds.as_mut_ptr(),
		)
	} != 0
	{
		return Err(io::Error::last_os_error());
	}
	// SAFETY: both were just opened, and nothing else owns them.
	Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// `CLONE_PIDFD`: hand back a pidfd of the new child.
const CLONE_PIDFD: u64 = 0x0000_1000;

/// How much of a signal set the kernel takes: 64 signals in eight bytes.
const KERNEL_SIGSET_BYTES: usize = 8;

/// `clone3`'s argument block, as much of it as this uses.
#[repr(C)]
#[derive(Default)]
struct CloneArgs {
	flags:       u64,
	pidfd:       u64,
	child_tid:   u64,
	parent_tid:  u64,
	exit_signal: u64,
	stack:       u64,
	stack_size:  u64,
	tls:         u64,
}

/// Which calls this thread can make the child and its pidfd with. A seccomp
/// filter belongs to a thread, so each thread asks for itself, before
/// anything is started.
#[derive(Clone, Copy)]
struct Calls {
	/// `clone3` with `CLONE_PIDFD`.
	clone3: bool,
	/// `clone` with `CLONE_PIDFD` ([`clone_with_pidfd`]).
	clone:  bool,
}

impl Calls {
	/// Each answer must be one that only a kernel knowing the call gives:
	/// `clone3` with a zero size answers `EINVAL` there and `ENOSYS` where
	/// it is unknown, and makes no process either way; `waitid` with
	/// `P_PIDFD` (3) and a descriptor no process has open answers `EBADF`
	/// where the kernel waits by pidfd (5.4 and later, which have had
	/// `CLONE_PIDFD` in `clone` since 5.2). A refusal by a filter (`EPERM`,
	/// `EACCES`, `ENOSYS`) counts as no.
	fn probe() -> Self {
		// SAFETY: a null argument block with a zero size is refused before
		// the kernel reads anything, so this makes no process.
		let cloned =
			unsafe { libc::syscall(libc::SYS_clone3, std::ptr::null::<CloneArgs>(), 0usize) };
		let clone3 = cloned < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINVAL);
		// SAFETY: an all-zero siginfo_t is valid for waitid to fill; the
		// descriptor is no process's, so this waits for nothing.
		let mut ended: libc::siginfo_t = unsafe { std::mem::zeroed() };
		// SAFETY: as above.
		let watched = unsafe {
			libc::syscall(
				libc::SYS_waitid,
				3,
				libc::c_int::MAX,
				&raw mut ended,
				libc::WEXITED | libc::WNOHANG,
				std::ptr::null_mut::<libc::c_void>(),
			)
		};
		let by_pidfd = watched < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EBADF);
		Self { clone3: clone3 && by_pidfd, clone: CLONE_ARGUMENTS_KNOWN && by_pidfd }
	}
}

/// Whether the raw `clone` call on this architecture takes its arguments
/// where [`clone_with_pidfd`] puts them (as in the locale query's child in
/// the builtins crate): `parent_tid` third; s390 swaps the first two; the
/// others listed swap `tls` and `child_tid`, both zero here. Elsewhere only
/// `clone3` is used.
const CLONE_ARGUMENTS_KNOWN: bool = cfg!(any(
	target_arch = "x86_64",
	target_arch = "x86",
	target_arch = "aarch64",
	target_arch = "arm",
	target_arch = "riscv64",
	target_arch = "riscv32",
	target_arch = "powerpc",
	target_arch = "powerpc64",
	target_arch = "loongarch64",
	target_arch = "s390x",
));

/// `clone` with `CLONE_PIDFD` and exit signal 0, writing the pidfd to
/// `pidfd`, the address `clone` reads as `parent_tid`. No new stack and no
/// `CLONE_VM`: the child returns on its copy of this thread's stack, as from
/// `fork`.
///
/// # Safety
///
/// `pidfd` is valid for writes; this architecture is one
/// [`CLONE_ARGUMENTS_KNOWN`] names; and the caller treats a return of 0 as
/// the child, which makes only async-signal-safe calls and ends in `_exit`.
unsafe fn clone_with_pidfd(pidfd: *mut libc::c_int) -> libc::c_long {
	let flags = libc::c_long::from(libc::CLONE_PIDFD);
	let none: libc::c_long = 0;
	#[cfg(not(target_arch = "s390x"))]
	let (first, second) = (flags, none);
	#[cfg(target_arch = "s390x")]
	let (first, second) = (none, flags);
	// SAFETY: the caller's contract; the new stack, `child_tid` and `tls`
	// are all zero, so the order of the last two does not matter.
	unsafe { libc::syscall(libc::SYS_clone, first, second, pidfd, none, none) }
}

/// Makes the child that opens as `request` says and answers on `socket`,
/// with every signal blocked across the clone; its pidfd.
fn start(calls: Calls, request: &Request, socket: RawFd) -> Result<OwnedFd, NotStarted> {
	// Everything the child reads is made here, before the clone: the child
	// allocates nothing and takes no lock.
	let mut keep = [socket, request.dir.unwrap_or(-1), request.keep.unwrap_or(-1)];
	keep.sort_unstable();
	let dir = request.dir.unwrap_or(libc::AT_FDCWD);
	let flags = request.flags | libc::O_CLOEXEC;
	let path = request.path.as_ptr();
	// SAFETY: getpid takes nothing and cannot fail.
	let parent = unsafe { libc::getpid() };
	let mut pidfd: libc::c_int = -1;
	let args =
		CloneArgs { flags: CLONE_PIDFD, pidfd: (&raw mut pidfd) as u64, ..CloneArgs::default() };
	let every = [0xffu8; KERNEL_SIGSET_BYTES];
	let mut held = [0u8; KERNEL_SIGSET_BYTES];
	// SAFETY: both sets are the kernel's size and live for the call. The old
	// mask is read through the kernel's own call, as it is put back below.
	let blocked = unsafe {
		libc::syscall(
			libc::SYS_rt_sigprocmask,
			libc::SIG_BLOCK,
			every.as_ptr(),
			held.as_mut_ptr(),
			KERNEL_SIGSET_BYTES,
		)
	};
	if blocked != 0 {
		return Err(NotStarted);
	}
	// SAFETY: the argument block is initialised and outlives the call; the
	// kernel writes `pidfd` in this process. The child branch below ends in
	// `_exit`, so no destructor and no `atexit` handler runs there.
	let mut child = match calls.clone3 {
		true => unsafe { libc::syscall(libc::SYS_clone3, &raw const args, size_of::<CloneArgs>()) },
		false => -1,
	};
	// A thread can gain a filter after its probe, so `clone3` can answer
	// `ENOSYS` here; that made no process, and `clone` is asked instead.
	let clone3_unknown = !calls.clone3
		|| (child < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ENOSYS));
	if calls.clone && clone3_unknown {
		// SAFETY: as above; `pidfd` outlives the call, and `calls.clone` is
		// only true where `CLONE_ARGUMENTS_KNOWN` is.
		child = unsafe { clone_with_pidfd(&raw mut pidfd) };
	}
	if child == 0 {
		// SAFETY: this is the child; it reads only what was made above.
		unsafe { run_child(parent, dir, path, flags, &keep, socket) }
	}
	// SAFETY: puts back the mask read above.
	unsafe {
		libc::syscall(
			libc::SYS_rt_sigprocmask,
			libc::SIG_SETMASK,
			held.as_ptr(),
			std::ptr::null_mut::<u8>(),
			KERNEL_SIGSET_BYTES,
		)
	};
	if child < 0 {
		return Err(NotStarted);
	}
	if pidfd < 0 {
		// A child with no pidfd: a kernel that ignored `CLONE_PIDFD`, which
		// the probe rules out. Its exit signal is 0, so nothing else reaps
		// it and its number is still its own: it is killed and reaped by
		// number, and the open goes on without a child.
		let pid = libc::pid_t::try_from(child).unwrap_or(-1);
		// SAFETY: signals and waits for our own unreaped child.
		unsafe {
			libc::kill(pid, libc::SIGKILL);
			libc::waitpid(pid, std::ptr::null_mut(), libc::__WCLONE);
		}
		return Err(NotStarted);
	}
	// SAFETY: the kernel just opened it for this process, and nothing else
	// owns it.
	Ok(unsafe { OwnedFd::from_raw_fd(pidfd) })
}

/// The whole of the child: asks for `SIGKILL` when the thread that made it
/// ends, and opens nothing where `parent`, that thread's process, has ended
/// already; closes every descriptor but those in `keep`, says so, waits for
/// [`GO`] on `socket` (and opens nothing where the socket ends first), opens
/// `path` (relative to `dir`) with `flags`, sends what it got on `socket`,
/// and exits.
///
/// # Safety
///
/// Called only in a child made without `CLONE_VM` from a thread with every
/// signal blocked; every call here is async-signal-safe, and it reads only
/// values made before the clone.
unsafe fn run_child(
	parent: libc::pid_t,
	dir: RawFd,
	path: *const libc::c_char,
	flags: libc::c_int,
	keep: &[RawFd; 3],
	socket: RawFd,
) -> ! {
	// SAFETY: the function's contract.
	unsafe {
		if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0
			|| libc::getppid() != parent
			|| !close_others(keep)
		{
			send(socket, NOT_OPENED, -1);
			libc::_exit(0);
		}
		send(socket, READY, -1);
		let mut code: libc::c_int = 0;
		let got = loop {
			let got = libc::recv(socket, (&raw mut code).cast(), size_of::<libc::c_int>(), 0);
			if got >= 0 || *libc::__errno_location() != libc::EINTR {
				break got;
			}
		};
		if got != size_of::<libc::c_int>() as isize || code != GO {
			libc::_exit(0);
		}
		let end = loop {
			let end = libc::openat(dir, path, flags);
			if end >= 0 || *libc::__errno_location() != libc::EINTR {
				break end;
			}
		};
		if end < 0 {
			send(socket, *libc::__errno_location(), -1);
		} else {
			send(socket, OPENED, end);
		}
		libc::_exit(0)
	}
}

/// Closes every descriptor of the child's but those in `keep` (sorted; -1
/// for none), by `close_range` over each gap; false where that fails.
///
/// # Safety
///
/// As [`run_child`].
unsafe fn close_others(keep: &[RawFd; 3]) -> bool {
	let mut low: libc::c_uint = 0;
	for &kept in keep {
		let Ok(kept) = libc::c_uint::try_from(kept) else {
			continue;
		};
		if kept < low {
			continue;
		}
		// SAFETY: the function's contract.
		if kept > low && !unsafe { close_between(low, kept - 1) } {
			return false;
		}
		low = kept + 1;
	}
	// SAFETY: the function's contract.
	unsafe { close_between(low, libc::c_uint::MAX) }
}

/// Closes the descriptors from `low` to `high`.
///
/// # Safety
///
/// As [`run_child`].
unsafe fn close_between(low: libc::c_uint, high: libc::c_uint) -> bool {
	// SAFETY: the function's contract; close_range takes no pointer.
	unsafe { libc::syscall(libc::SYS_close_range, low, high, 0u32) == 0 }
}

/// Sends `code`, and `end` when it is a descriptor, on `socket`.
///
/// # Safety
///
/// As [`run_child`].
unsafe fn send(socket: RawFd, code: libc::c_int, end: RawFd) {
	let mut data = code;
	let mut iov =
		libc::iovec { iov_base: (&raw mut data).cast(), iov_len: size_of::<libc::c_int>() };
	let mut control = Control([0; 64]);
	// SAFETY: the function's contract; an all-zero msghdr is valid, and its
	// pointers are set to live buffers below.
	unsafe {
		let mut message: libc::msghdr = std::mem::zeroed();
		message.msg_iov = &raw mut iov;
		message.msg_iovlen = 1;
		if end >= 0 {
			message.msg_control = control.0.as_mut_ptr().cast();
			message.msg_controllen = libc::CMSG_SPACE(size_of::<libc::c_int>() as libc::c_uint) as _;
			let header = libc::CMSG_FIRSTHDR(&raw const message);
			(*header).cmsg_level = libc::SOL_SOCKET;
			(*header).cmsg_type = libc::SCM_RIGHTS;
			(*header).cmsg_len = libc::CMSG_LEN(size_of::<libc::c_int>() as libc::c_uint) as _;
			libc::CMSG_DATA(header)
				.cast::<libc::c_int>()
				.write_unaligned(end);
		}
		libc::sendmsg(socket, &raw const message, libc::MSG_NOSIGNAL);
	}
}

/// Test seams, for the opens of one FIFO a test watches ([`seam::watch`]):
/// refuse their child (so they go on without one), count the children
/// started, pause the thread of one whose child started before the stop can
/// reach that child, hold the thread of one whose child opened, until the
/// open is stopped, and refuse every signal to their child while a copy of
/// their socket stays open. A FIFO is known by its device and inode, which
/// the test's path and an open's own (a pin's `/proc/self/fd/N`, a
/// directory entry) share.
#[cfg(test)]
pub(crate) mod seam {
	use std::{
		os::{
			fd::{BorrowedFd, OwnedFd},
			unix::fs::MetadataExt as _,
		},
		path::Path,
		sync::{
			Mutex,
			atomic::{AtomicU64, Ordering},
			mpsc,
		},
		time::{Duration, Instant},
	};

	use super::{Request, Stop, lock};

	struct Entry {
		watch:       u64,
		id:          (u64, u64),
		refuse:      bool,
		refused:     usize,
		started:     usize,
		hold:        Option<mpsc::Sender<()>>,
		pause:       Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
		unsignalled: bool,
		sockets:     Vec<OwnedFd>,
	}

	static ENTRIES: Mutex<Vec<Entry>> = Mutex::new(Vec::new());

	static WATCHES: AtomicU64 = AtomicU64::new(0);

	/// The seams of the FIFO at `path`, until it is dropped. A test may
	/// remove its FIFO before its watch is dropped, and a new FIFO may get
	/// the same inode number meanwhile: an open goes to the newest watch of
	/// its FIFO when it starts, and each watch's calls go to itself.
	pub(crate) struct Watch {
		watch: u64,
	}

	/// Watches the opens of the FIFO at `path`.
	pub(crate) fn watch(path: &Path) -> Watch {
		let meta = std::fs::metadata(path).unwrap();
		let id = (meta.dev(), meta.ino());
		let watch = WATCHES.fetch_add(1, Ordering::Relaxed);
		lock(&ENTRIES).push(Entry {
			watch,
			id,
			refuse: false,
			refused: 0,
			started: 0,
			hold: None,
			pause: None,
			unsignalled: false,
			sockets: Vec::new(),
		});
		Watch { watch }
	}

	fn with<R>(watch: u64, f: impl FnOnce(&mut Entry) -> R) -> Option<R> {
		lock(&ENTRIES).iter_mut().find(|e| e.watch == watch).map(f)
	}

	impl Watch {
		/// Its opens start no child, as where none can be made.
		pub(crate) fn refuse(&self) {
			with(self.watch, |e| e.refuse = true);
		}

		/// How many children its opens started.
		pub(crate) fn started(&self) -> usize {
			with(self.watch, |e| e.started).unwrap_or(0)
		}

		/// How many of its opens were refused a child ([`Watch::refuse`]).
		pub(crate) fn refused(&self) -> usize {
			with(self.watch, |e| e.refused).unwrap_or(0)
		}

		/// The next of its opens whose child opened holds its thread before
		/// it hands the end over, until the open is stopped (at most 10 s);
		/// the receiver hears when it got there.
		pub(crate) fn hold_after_open(&self) -> mpsc::Receiver<()> {
			let (reached, heard) = mpsc::channel();
			with(self.watch, |e| e.hold = Some(reached));
			heard
		}

		/// The next of its opens whose child started pauses its thread before
		/// the stop can reach the child, until the sender is used or dropped
		/// (at most 10 s); the receiver hears when it got there.
		pub(crate) fn pause_before_publish(&self) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
			let (reached, heard) = mpsc::channel();
			let (go_on, wait) = mpsc::channel();
			with(self.watch, |e| e.pause = Some((reached, wait)));
			(heard, go_on)
		}

		/// Its opens find that no signal reaches their child, as under a
		/// filter that refuses `pidfd_send_signal`, and a copy of each one's
		/// socket stays open until the watch is dropped, as in a process
		/// forked meanwhile.
		pub(crate) fn unsignal(&self) {
			with(self.watch, |e| e.unsignalled = true);
		}
	}

	impl Drop for Watch {
		fn drop(&mut self) {
			let mut entries = lock(&ENTRIES);
			if let Some(at) = entries.iter().position(|e| e.watch == self.watch) {
				entries.remove(at);
			}
		}
	}

	/// The newest watch of the FIFO `request` opens, as its open follows a
	/// final symbolic link.
	pub(super) fn id(request: &Request) -> Option<u64> {
		let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
		let follow = if request.flags & libc::O_NOFOLLOW == 0 {
			0
		} else {
			libc::AT_SYMLINK_NOFOLLOW
		};
		// SAFETY: the path is NUL-terminated and `st` is filled by the call.
		let found = unsafe {
			libc::fstatat(
				request.dir.unwrap_or(libc::AT_FDCWD),
				request.path.as_ptr(),
				st.as_mut_ptr(),
				follow,
			)
		};
		// SAFETY: fstatat succeeded, so it filled `st`.
		let st = (found == 0).then(|| unsafe { st.assume_init() })?;
		#[allow(clippy::unnecessary_cast, reason = "stat field widths differ by platform")]
		let id = (st.st_dev as u64, st.st_ino as u64);
		lock(&ENTRIES)
			.iter()
			.rev()
			.find(|e| e.id == id)
			.map(|e| e.watch)
	}

	pub(super) fn refused(id: Option<u64>) -> bool {
		id.and_then(|id| {
			with(id, |e| {
				e.refused += usize::from(e.refuse);
				e.refuse
			})
		})
		.unwrap_or(false)
	}

	pub(super) fn note_started(id: Option<u64>) {
		if let Some(id) = id {
			with(id, |e| e.started += 1);
		}
	}

	/// Whether no signal reaches the child ([`Watch::unsignal`]); then a
	/// copy of `socket` is kept.
	pub(super) fn unsignalled(id: Option<u64>, socket: BorrowedFd<'_>) -> bool {
		id.and_then(|id| {
			with(id, |e| {
				if e.unsignalled {
					e.sockets.push(socket.try_clone_to_owned().unwrap());
				}
				e.unsignalled
			})
		})
		.unwrap_or(false)
	}

	/// Waits, while `spawning` holds the guard of a child that has not said
	/// it closed its copies of this process's descriptors ([`super::READY`]),
	/// until that child has exited (at most 10 s), so the guard
	/// ([`crate::tests::child_spawn_guard`]) is dropped only then.
	pub(super) fn closed<G>(spawning: Option<&G>, pidfd: BorrowedFd<'_>) {
		if spawning.is_none() {
			return;
		}
		let deadline = Instant::now() + Duration::from_secs(10);
		while !super::has_exited(pidfd) && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(1));
		}
	}

	pub(super) fn pause(id: Option<u64>) {
		let Some((reached, wait)) = id.and_then(|id| with(id, |e| e.pause.take()).flatten()) else {
			return;
		};
		let _ = reached.send(());
		let _ = wait.recv_timeout(Duration::from_secs(10));
	}

	pub(super) fn hold(id: Option<u64>, stop: &Stop) {
		let Some(reached) = id.and_then(|id| with(id, |e| e.hold.take()).flatten()) else {
			return;
		};
		let _ = reached.send(());
		let deadline = Instant::now() + Duration::from_secs(10);
		while !stop.stopped() && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(1));
		}
	}
}

#[cfg(test)]
mod tests {
	use std::{
		ffi::CString,
		io::{Read as _, Write as _},
		os::{
			fd::AsFd as _,
			unix::{ffi::OsStrExt as _, fs::OpenOptionsExt as _},
		},
		path::{Path, PathBuf},
		sync::Arc,
		thread,
		time::Duration,
	};

	use super::{NotStarted, Opened, Request, Stop, open, seam};

	/// A new FIFO of mode 0600 in a directory of its own.
	fn fifo(name: &str) -> (PathBuf, PathBuf) {
		let dir = std::env::temp_dir().join(format!("vfs-fifo-child-{}-{name}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let path = dir.join("fifo");
		let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
		// SAFETY: `c_path` is a NUL-terminated string alive for the call.
		assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
		(dir, path)
	}

	fn request(path: &Path) -> Request {
		Request {
			dir:   None,
			path:  CString::new(path.as_os_str().as_bytes()).unwrap(),
			flags: libc::O_RDONLY,
			keep:  None,
		}
	}

	/// Whether a write-only open that does not wait finds a reader.
	fn has_reader(path: &Path) -> bool {
		match std::fs::OpenOptions::new()
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(path)
		{
			Ok(_) => true,
			Err(err) if err.raw_os_error() == Some(libc::ENXIO) => false,
			Err(err) => panic!("{err}"),
		}
	}

	/// The child's open returns once a writer opens, with the writer's
	/// bytes.
	#[test]
	fn a_childs_open_returns_the_end_a_writer_connects_to() {
		let (dir, path) = fifo("writer");
		let writer = {
			let path = path.clone();
			thread::spawn(move || {
				thread::sleep(Duration::from_millis(50));
				let mut writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
				writer.write_all(b"first").unwrap();
			})
		};
		let watch = seam::watch(&path);
		let stop = Stop::new().unwrap();
		let Ok(Opened::File(mut end)) = open(&stop, &request(&path)) else {
			panic!("the child's open did not return an end");
		};
		writer.join().unwrap();
		let mut read = String::new();
		end.read_to_string(&mut read).unwrap();
		assert_eq!(read, "first");
		assert_eq!(watch.started(), 1);
		let _ = std::fs::remove_dir_all(dir);
	}

	/// A stopped open leaves no reader: the next writer gets `ENXIO`. The
	/// control: while a thread waits in its own blocking open, that writer
	/// finds a reader.
	#[test]
	fn a_stopped_childs_open_leaves_no_reader() {
		let (dir, path) = fifo("stopped");
		{
			let opened = path.clone();
			let plain = thread::spawn(move || std::fs::File::open(&opened));
			// Once the thread is in `open(2)`, the writer's open finds it.
			let deadline = std::time::Instant::now() + Duration::from_secs(10);
			while !has_reader(&path) {
				assert!(
					std::time::Instant::now() < deadline,
					"control: a thread in open(2) is no reader"
				);
				thread::sleep(Duration::from_millis(1));
			}
			plain.join().unwrap().unwrap();
		}
		let watch = Arc::new(seam::watch(&path));
		let stop = Arc::new(Stop::new().unwrap());
		// Stopped once the child has started, and had time to reach `open(2)`.
		let stopper = {
			let (stop, watch) = (Arc::clone(&stop), Arc::clone(&watch));
			thread::spawn(move || {
				let deadline = std::time::Instant::now() + Duration::from_secs(10);
				while watch.started() == 0 && std::time::Instant::now() < deadline {
					thread::sleep(Duration::from_millis(1));
				}
				thread::sleep(Duration::from_millis(50));
				stop.stop();
			})
		};
		let opened = open(&stop, &request(&path));
		stopper.join().unwrap();
		assert!(matches!(opened, Ok(Opened::Stopped)), "the open was not stopped");
		assert_eq!(watch.started(), 1);
		assert!(!has_reader(&path), "the stopped open left a reader");
		let _ = std::fs::remove_dir_all(dir);
	}

	/// A stop that comes before it can reach the child (whose pidfd is not in
	/// the stop's slot yet) leaves no reader at any time: the child opens
	/// only once told to go on, which comes after that.
	#[test]
	fn a_stop_before_the_child_is_reachable_leaves_no_reader() {
		let (dir, path) = fifo("unreachable");
		let watch = seam::watch(&path);
		let (reached, go_on) = watch.pause_before_publish();
		let stop = Arc::new(Stop::new().unwrap());
		let opener = {
			let (stop, request) = (Arc::clone(&stop), request(&path));
			thread::spawn(move || matches!(open(&stop, &request), Ok(Opened::Stopped)))
		};
		reached
			.recv_timeout(Duration::from_secs(10))
			.expect("no child started");
		stop.stop();
		// Time for the child to reach `open(2)`, were it not waiting.
		let deadline = std::time::Instant::now() + Duration::from_millis(300);
		while std::time::Instant::now() < deadline {
			assert!(!has_reader(&path), "a child the stop could not reach opened");
			thread::sleep(Duration::from_millis(5));
		}
		drop(go_on);
		assert!(opener.join().unwrap(), "the open was not stopped");
		assert_eq!(watch.started(), 1);
		assert!(!has_reader(&path), "the stopped open left a reader");
		let _ = std::fs::remove_dir_all(dir);
	}

	/// Where no stop could reach the child, it opens nothing and ends, and
	/// the open says so without waiting on it, even where no signal reaches
	/// the child and a process forked meanwhile holds a copy of its socket.
	/// The thread that made the child lives on until the checks end, so its
	/// end kills no child (`PR_SET_PDEATHSIG`), as for an open on a thread
	/// that goes on to other work.
	#[test]
	fn a_child_no_stop_can_reach_ends_without_opening() {
		let (dir, path) = fifo("no-go");
		let watch = seam::watch(&path);
		watch.unsignal();
		let stop = Arc::new(Stop::new().unwrap());
		let (done, opened) = std::sync::mpsc::channel();
		let (finish, finished) = std::sync::mpsc::channel::<()>();
		let opener = {
			let (stop, request) = (Arc::clone(&stop), request(&path));
			thread::spawn(move || {
				let _ = done.send(matches!(open(&stop, &request), Err(NotStarted)));
				let _ = finished.recv_timeout(Duration::from_secs(60));
			})
		};
		let opened = opened
			.recv_timeout(Duration::from_secs(30))
			.expect("the open did not return");
		assert!(opened, "the open did not say that nothing was opened");
		assert_eq!(watch.started(), 1);
		let child = super::lock(&stop.child)
			.clone()
			.expect("no child in the stop's slot");
		// The child ends while its maker lives and the watch holds the copy
		// of its socket.
		let deadline = std::time::Instant::now() + Duration::from_secs(10);
		while !super::has_exited(child.as_fd()) {
			assert!(std::time::Instant::now() < deadline, "the child no stop could reach did not end");
			thread::sleep(Duration::from_millis(5));
		}
		assert!(!has_reader(&path), "the child no stop could reach opened");
		drop(finish);
		opener.join().unwrap();
		drop(watch);
		let _ = std::fs::remove_dir_all(dir);
	}

	/// A failed open gives the open's own error.
	#[test]
	fn a_childs_failed_open_gives_its_error() {
		let (dir, path) = fifo("missing");
		let missing = path.with_file_name("missing");
		let stop = Stop::new().unwrap();
		match open(&stop, &request(&missing)) {
			Ok(Opened::Failed(err)) => assert_eq!(err.kind(), std::io::ErrorKind::NotFound, "{err}"),
			_ => panic!("the missing FIFO's open did not fail"),
		}
		let _ = std::fs::remove_dir_all(dir);
	}

	/// Where no child can be made, nothing is started or opened.
	#[test]
	fn a_refused_child_opens_nothing() {
		let (dir, path) = fifo("refused");
		let watch = seam::watch(&path);
		watch.refuse();
		let stop = Stop::new().unwrap();
		assert!(matches!(open(&stop, &request(&path)), Err(NotStarted)));
		assert_eq!(watch.started(), 0);
		assert!(!has_reader(&path));
		let _ = std::fs::remove_dir_all(dir);
	}
}
