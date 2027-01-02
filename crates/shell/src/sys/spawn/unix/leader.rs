//! A `zpty` command's session on macOS ([`Leader`]): a helper process,
//! forked from the host, leads a new session with the pty as its
//! controlling terminal (zsh's zpty child: `setsid`, then
//! `ioctl(TIOCSCTTY, 0)`) and forks each program posted to it, so the
//! program runs in that session, in the helper's process group (the
//! terminal's foreground), with the pty as its `/dev/tty`.
//!
//! macOS has no way to give a process a parent other than the one that
//! forked it, so the programs are the helper's children: the helper waits
//! for them and reports each stop, continue and exit to the host over a
//! socket, and reaps a program only once the host asks ([`reap`]), so its
//! pid names it until the host is done with it. The host's waiter for such
//! a program reads those reports instead of waiting itself ([`wait`]).
//!
//! **The helper.** A fork of the host, it runs only system calls, on memory
//! mapped before its fork, and never returns to the host's code. It blocks
//! every signal (a signal to its group, the terminal's `SIGINT`, `SIGTSTP`
//! or `SIGWINCH`, zsh's `SIGHUP` at `zpty -d`, is for its programs) and
//! closes every descriptor but its socket, so it holds no pipe of the
//! host's open. A spawn is a request the host writes into a shared mapping,
//! with the program's descriptors passed over the socket (`SCM_RIGHTS`);
//! the helper copies the request into a private mapping before its fork,
//! so the program reads a copy the host's next request cannot change.
//!
//! **Its end.** The host drops its [`Leader`] when the command ends, or
//! ends itself: the helper reads the end of its socket and exits. As at the
//! exit of zsh's zpty child, the kernel then sends `SIGHUP` to the
//! terminal's foreground group and takes the terminal from the session.
//! Killed, the helper takes its programs' statuses with it: the host reports
//! each program still unreaped as ended with status 127 and names the
//! loss ([`lost`]), no waiter waits on, and the next spawn on the pty starts
//! in a session of its own, without a terminal.

use std::{
	collections::HashMap,
	ffi::{c_int, c_void},
	io,
	mem::{MaybeUninit, size_of},
	os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
	ptr,
	sync::{Arc, Weak},
	thread,
	time::Duration,
};

use parking_lot::{Condvar, Mutex};

use super::Source;
use crate::bash::{ExitStatus, ProcEvent, Signal};

/// Bytes of the request mapping: a program's names, arguments, environment
/// and redirections (macOS limits the arguments and environment of an
/// exec to 1 MiB). A request that does not fit fails with `E2BIG`.
const AREA: usize = 4 << 20;

/// The most programs of one session the helper waits for at once; a spawn
/// past it fails with `EAGAIN`.
const KIDS: usize = 256;

/// The most descriptors one spawn passes.
const FDS: usize = 64;

/// How long the host waits for the helper's answer before it sends the
/// helper `SIGCONT` (a `SIGSTOP` to the group stops the helper too).
const PAUSE: Duration = Duration::from_millis(100);

// Host to helper.
const RUN: u32 = 1;
const REAP: u32 = 2;

// Helper to host.
const READY: u32 = 10;
const STARTED: u32 = 11;
const FAILED: u32 = 12;
const STOPPED: u32 = 13;
const CONTINUED: u32 = 14;
const EXITED: u32 = 15;
const KILLED: u32 = 16;
const REAPED: u32 = 17;

/// A fixed-size message on the socket, either way.
#[repr(C)]
#[derive(Clone, Copy)]
struct Msg {
	kind:  u32,
	/// A request's descriptor count; a report's signal or status.
	n:     i32,
	/// The process it is about.
	pid:   i32,
	/// A request's length in the mapping; a failure's errno.
	len:   u32,
	/// A reap's resource usage.
	usage: libc::rusage,
}

impl Msg {
	fn new(kind: u32, pid: i32, n: i32, len: u32) -> Self {
		// SAFETY: rusage is plain data, valid zeroed.
		Self { kind, n, pid, len, usage: unsafe { std::mem::zeroed() } }
	}
}

/// A spawn request in the mapping: offsets from the mapping's start.
#[repr(C)]
#[derive(Clone, Copy)]
struct Request {
	path:        u64,
	/// An array of offsets of C strings, 0-terminated.
	argv:        u64,
	envp:        u64,
	cwd:         u64,
	umask:       u32,
	/// Bit `n - 1`: signal `n` starts ignored.
	ignored:     u64,
	/// `(target, index)` pairs: the passed descriptor `index` goes to
	/// `target`.
	map:         u64,
	nmap:        u32,
	closed:      u64,
	nclosed:     u32,
	/// `(resource, soft, hard)` triples of `i64`.
	limits:      u64,
	nlimits:     u32,
	/// Redirections the program applies before its exec, as the fork path
	/// does ([`super::fork_redirs`]); the helper then answers at the fork,
	/// not at the exec. `u32::MAX`: none.
	nsteps:      u32,
	steps:       u64,
	/// What the fork path's child prints before an exec's error.
	exec_diag:   u64,
	ndiag:       u32,
	/// [`super::OnBusy::Child`]: what the fork path's child prints, and its
	/// status, when the program stays busy; `busy_status` -1: none.
	busy:        u64,
	nbusy:       u32,
	busy_status: i32,
}

/// One redirection step in the mapping.
#[repr(C)]
#[derive(Clone, Copy)]
struct Step {
	/// 0 open, 1 dup, 2 close, 3 fail.
	kind:  u32,
	fd:    i32,
	src:   i32,
	flags: i32,
	mode:  u32,
	path:  u64,
	fds:   u64,
	nfds:  u32,
	diag:  u64,
	ndiag: u32,
}

/// A writer of requests into the mapping, by offset.
struct Writer {
	base: *mut u8,
	used: usize,
}

impl Writer {
	fn put(&mut self, bytes: &[u8], align: usize) -> io::Result<u64> {
		let at = self.used.next_multiple_of(align);
		let end = at.checked_add(bytes.len()).filter(|&end| end <= AREA);
		let Some(end) = end else {
			return Err(io::Error::from_raw_os_error(libc::E2BIG));
		};
		// SAFETY: `at..end` lies in the mapping, which nothing else writes
		// while the post lock is held.
		unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), self.base.add(at), bytes.len()) };
		self.used = end;
		Ok(at as u64)
	}

	fn cstr(&mut self, bytes: &[u8]) -> io::Result<u64> {
		let at = self.put(bytes, 1)?;
		self.put(&[0], 1)?;
		Ok(at)
	}

	fn value<T: Copy>(&mut self, v: &T) -> io::Result<u64> {
		// SAFETY: `T` is plain data of the request's layout.
		let bytes =
			unsafe { std::slice::from_raw_parts(ptr::from_ref(v).cast::<u8>(), size_of::<T>()) };
		self.put(bytes, align_of::<T>())
	}

	fn values<T: Copy>(&mut self, vs: &[T]) -> io::Result<u64> {
		// SAFETY: as above.
		let bytes = unsafe { std::slice::from_raw_parts(vs.as_ptr().cast::<u8>(), size_of_val(vs)) };
		self.put(bytes, align_of::<T>().max(8))
	}

	/// An array of offsets of C strings, 0-terminated.
	fn strings<'s>(&mut self, all: impl Iterator<Item = &'s [u8]>) -> io::Result<u64> {
		let mut at = Vec::new();
		for s in all {
			at.push(self.cstr(s)?);
		}
		at.push(0);
		self.values(&at)
	}
}

/// What a spawn asks the helper for: the program and its setup, as the
/// fork path's child applies it.
pub(super) struct Ask<'a> {
	pub(super) path:    &'a [u8],
	pub(super) argv:    &'a [&'a [u8]],
	pub(super) env:     &'a [&'a [u8]],
	pub(super) cwd:     &'a [u8],
	pub(super) umask:   u32,
	/// Bit `n - 1`: signal `n` starts ignored.
	pub(super) ignored: u64,
	pub(super) fds:     &'a [(i32, Source)],
	pub(super) closed:  &'a [i32],
	pub(super) limits:  &'a [(c_int, libc::rlimit)],
	/// The fork path's redirections, with what its child prints before an
	/// exec's error; `None`: the plain path, answered at the exec.
	pub(super) redirs:  Option<(&'a [AskStep<'a>], &'a [u8])>,
	/// The fork path's report of a program that stays busy, and its status.
	pub(super) busy:    Option<(&'a [u8], i32)>,
}

/// One redirection of an [`Ask`].
pub(super) enum AskStep<'a> {
	Open { fds: &'a [i32], path: &'a [u8], flags: c_int, mode: libc::mode_t, diag: &'a [u8] },
	Dup { fd: i32, src: i32, diag: &'a [u8] },
	Close { fd: i32 },
	Fail { text: &'a [u8] },
}

/// A mapping of `AREA` bytes: shared with the helper, or the helper's
/// private copy of a request.
struct Area(*mut u8);

// SAFETY: the mapping is plain memory; the post lock orders its use.
unsafe impl Send for Area {}
// SAFETY: as above.
unsafe impl Sync for Area {}

impl Area {
	fn map(flags: c_int) -> io::Result<Self> {
		// SAFETY: a new anonymous mapping; the result is checked.
		let p = unsafe {
			libc::mmap(
				ptr::null_mut(),
				AREA,
				libc::PROT_READ | libc::PROT_WRITE,
				flags | libc::MAP_ANON,
				-1,
				0,
			)
		};
		if p == libc::MAP_FAILED {
			return Err(io::Error::last_os_error());
		}
		Ok(Self(p.cast()))
	}
}

impl Drop for Area {
	fn drop(&mut self) {
		// SAFETY: the mapping this made; nothing uses it any more.
		unsafe { libc::munmap(self.0.cast(), AREA) };
	}
}

/// A program of the helper's as the host knows it.
#[derive(Default)]
struct Kid {
	/// Stops and continues not yet taken by the waiter.
	events: Vec<ProcEvent>,
	exit:   Option<ExitStatus>,
	/// The helper ended before the program's exit was reported or it was
	/// reaped: its status is lost.
	lost:   bool,
	/// The usage the helper reported when it reaped the program.
	usage:  Option<libc::rusage>,
	reaped: bool,
}

/// What the host's threads share about one helper.
struct Link {
	sock:    OwnedFd,
	pid:     i32,
	/// Held across each message the host sends, so two never interleave.
	send:    Mutex<()>,
	state:   Mutex<LinkState>,
	changed: Condvar,
}

impl Link {
	fn send(&self, m: &Msg, fds: &[RawFd]) -> io::Result<()> {
		let _one = self.send.lock();
		send_msg(self.sock.as_raw_fd(), m, fds)
	}
}

#[derive(Default)]
struct LinkState {
	/// The helper's socket ended: it exited or was killed.
	gone:  bool,
	/// The answer to the post in hand.
	reply: Option<Msg>,
	kids:  HashMap<i32, Kid>,
}

/// The programs of every live helper, by pid, for the spawner's waiters.
static KIDS_OF: Mutex<Vec<(i32, Weak<Link>)>> = Mutex::new(Vec::new());

/// The host's hold on a `zpty` command's session (see the module docs).
pub(super) struct Leader {
	link:  Arc<Link>,
	area:  Area,
	post:  Mutex<()>,
	owner: u32,
}

impl Leader {
	/// Start the helper of a session on the pty whose slave is `slave`.
	/// Fails with the error of its socket, its mappings, its fork, or of a
	/// step of the helper's: `EPERM` from `TIOCSCTTY` where the pty is
	/// another session's controlling terminal.
	pub(super) fn start(slave: RawFd) -> io::Result<Self> {
		let area = Area::map(libc::MAP_SHARED)?;
		let copy = Area::map(libc::MAP_PRIVATE)?;
		let mut pair = [-1; 2];
		// SAFETY: a valid array for the two descriptors.
		if unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, pair.as_mut_ptr()) } != 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: socketpair returned both; nothing else owns them.
		let (ours, theirs) =
			unsafe { (OwnedFd::from_raw_fd(pair[0]), OwnedFd::from_raw_fd(pair[1])) };
		for fd in [ours.as_raw_fd(), theirs.as_raw_fd()] {
			let one: c_int = 1;
			// SAFETY: plain calls on our descriptors.
			unsafe {
				libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
				libc::setsockopt(
					fd,
					libc::SOL_SOCKET,
					libc::SO_NOSIGPIPE,
					(&raw const one).cast(),
					size_of::<c_int>() as libc::socklen_t,
				);
			}
		}
		let texts = &*super::ERRNO_TEXT;
		// SAFETY: sigset_t is plain data; the calls only read and write it.
		let old = unsafe {
			let mut all = MaybeUninit::<libc::sigset_t>::zeroed();
			let mut old = MaybeUninit::<libc::sigset_t>::zeroed();
			libc::sigfillset(all.as_mut_ptr());
			let blocked = libc::pthread_sigmask(libc::SIG_BLOCK, all.as_ptr(), old.as_mut_ptr());
			if blocked != 0 {
				return Err(io::Error::from_raw_os_error(blocked));
			}
			old.assume_init()
		};
		let helper_sock = theirs.as_raw_fd();
		let shared = area.0;
		let private = copy.0;
		// SAFETY: the child runs `serve`, which makes only system calls on
		// memory mapped before this fork and never returns.
		let pid = unsafe { libc::fork() };
		let forked = (pid < 0).then(io::Error::last_os_error);
		if pid == 0 {
			// SAFETY: this is the forked helper.
			unsafe { serve(helper_sock, slave, shared, private, texts) }
		}
		crate::sys::restore_mask(&old);
		drop(copy);
		drop(theirs);
		if let Some(err) = forked {
			return Err(err);
		}
		let link = Arc::new(Link {
			sock: ours,
			pid,
			send: Mutex::new(()),
			state: Mutex::new(LinkState::default()),
			changed: Condvar::new(),
		});
		// The helper's first word: it leads, or the errno of its step.
		let first = read_msg(link.sock.as_raw_fd());
		match first {
			Some((m, _)) if m.kind == READY => {},
			Some((m, _)) if m.kind == FAILED => {
				reap_helper(pid);
				return Err(io::Error::from_raw_os_error(m.len as i32));
			},
			_ => {
				reap_helper(pid);
				return Err(io::Error::from_raw_os_error(libc::ESRCH));
			},
		}
		let reader = Arc::clone(&link);
		if let Err(err) = thread::Builder::new()
			.name("omp-pty".into())
			.spawn(move || read_reports(&reader))
		{
			// The helper reads the end of its socket and exits.
			drop(link);
			reap_helper(pid);
			return Err(err);
		}
		Ok(Self { link, area, post: Mutex::new(()), owner: std::process::id() })
	}

	/// Send `SIGHUP` to the helper's process group (zsh's
	/// `kill(-pid, SIGHUP)` at `zpty -d`): its programs there; the helper
	/// blocks it. Whether it was sent: not once the helper ended.
	pub(super) fn hangup(&self) -> bool {
		// Held: the reader reaps the helper only after it marked it gone.
		let st = self.link.state.lock();
		// SAFETY: plain syscall. Not gone: the helper is unreaped, so the
		// group's number is still its own.
		!st.gone && unsafe { libc::killpg(self.link.pid, libc::SIGHUP) } == 0
	}

	/// Start the program `ask` describes in the session: its pid once it
	/// exec'd (the plain path) or forked (with redirections), or the error
	/// of its exec; `None` where the helper ended: nothing of the program
	/// exists.
	pub(super) fn spawn(&self, ask: &Ask<'_>) -> Option<io::Result<i32>> {
		let _one = self.post.lock();
		if self.link.state.lock().gone {
			return None;
		}
		let (len, fds) = match self.write(ask) {
			Ok(written) => written,
			Err(err) => return Some(Err(err)),
		};
		let head = Msg::new(RUN, 0, fds.len() as i32, len);
		if self.link.send(&head, &fds).is_err() {
			return None;
		}
		let answer = self.answer()?;
		Some(match answer.kind {
			// The reader recorded the program before it handed the answer
			// over, so no report about it is lost.
			STARTED => {
				KIDS_OF
					.lock()
					.push((answer.pid, Arc::downgrade(&self.link)));
				Ok(answer.pid)
			},
			_ => Err(io::Error::from_raw_os_error(answer.len as i32)),
		})
	}

	/// Write `ask` into the mapping: its length and the descriptors to pass.
	fn write(&self, ask: &Ask<'_>) -> io::Result<(u32, Vec<RawFd>)> {
		let mut w = Writer { base: self.area.0, used: size_of::<Request>() };
		let mut fds: Vec<RawFd> = Vec::new();
		let mut map: Vec<[i32; 2]> = Vec::new();
		for (target, src) in ask.fds {
			let fd = src.as_raw_fd();
			let index = match fds.iter().position(|&f| f == fd) {
				Some(i) => i,
				None => {
					fds.push(fd);
					fds.len() - 1
				},
			};
			map.push([*target, index as i32]);
		}
		if fds.len() > FDS {
			return Err(io::Error::from_raw_os_error(libc::EMFILE));
		}
		let limits: Vec<[i64; 3]> = ask
			.limits
			.iter()
			.map(|(res, lim)| [i64::from(*res), lim.rlim_cur as i64, lim.rlim_max as i64])
			.collect();
		let (nsteps, steps, exec_diag, ndiag) = match ask.redirs {
			None => (u32::MAX, 0, 0, 0),
			Some((list, diag)) => {
				let mut all = Vec::new();
				for step in list {
					let blank = Step {
						kind:  0,
						fd:    0,
						src:   0,
						flags: 0,
						mode:  0,
						path:  0,
						fds:   0,
						nfds:  0,
						diag:  0,
						ndiag: 0,
					};
					all.push(match step {
						AskStep::Open { fds, path, flags, mode, diag } => Step {
							kind: 0,
							flags: *flags,
							mode: u32::from(*mode),
							path: w.cstr(path)?,
							fds: w.values(fds)?,
							nfds: fds.len() as u32,
							diag: w.put(diag, 1)?,
							ndiag: diag.len() as u32,
							..blank
						},
						AskStep::Dup { fd, src, diag } => Step {
							kind: 1,
							fd: *fd,
							src: *src,
							diag: w.put(diag, 1)?,
							ndiag: diag.len() as u32,
							..blank
						},
						AskStep::Close { fd } => Step { kind: 2, fd: *fd, ..blank },
						AskStep::Fail { text } => {
							Step { kind: 3, diag: w.put(text, 1)?, ndiag: text.len() as u32, ..blank }
						},
					});
				}
				let n = all.len() as u32;
				(n, w.values(&all)?, w.put(diag, 1)?, diag.len() as u32)
			},
		};
		let (busy, nbusy, busy_status) = match ask.busy {
			Some((text, status)) => (w.put(text, 1)?, text.len() as u32, status),
			None => (0, 0, -1),
		};
		let req = Request {
			path: w.cstr(ask.path)?,
			argv: w.strings(ask.argv.iter().copied())?,
			envp: w.strings(ask.env.iter().copied())?,
			cwd: w.cstr(ask.cwd)?,
			umask: ask.umask,
			ignored: ask.ignored,
			map: w.values(&map)?,
			nmap: map.len() as u32,
			closed: w.values(ask.closed)?,
			nclosed: ask.closed.len() as u32,
			limits: w.values(&limits)?,
			nlimits: limits.len() as u32,
			nsteps,
			steps,
			exec_diag,
			ndiag,
			busy,
			nbusy,
			busy_status,
		};
		// SAFETY: the request's head at the mapping's start, aligned.
		unsafe { ptr::write(self.area.0.cast::<Request>(), req) };
		Ok((w.used as u32, fds))
	}

	/// Wait for the reader to hand over the helper's answer to the post;
	/// `None` once the helper ended.
	fn answer(&self) -> Option<Msg> {
		let mut st = self.link.state.lock();
		loop {
			if let Some(reply) = st.reply.take() {
				return Some(reply);
			}
			if st.gone {
				return None;
			}
			if self.link.changed.wait_for(&mut st, PAUSE).timed_out() && !st.gone {
				// A stopped helper answers nothing: go on with it. Not gone, so
				// unreaped: the pid is still the helper's.
				// SAFETY: plain syscall.
				unsafe { libc::kill(self.link.pid, libc::SIGCONT) };
			}
		}
	}
}

impl Drop for Leader {
	fn drop(&mut self) {
		if self.owner == std::process::id() {
			// The helper reads the end of its socket and exits; the reader
			// reaps it. Pending waiters see it gone.
			// SAFETY: plain syscall on our socket.
			unsafe { libc::shutdown(self.link.sock.as_raw_fd(), libc::SHUT_WR) };
		}
	}
}

/// The host's reader of a helper's reports: hand the post's answer over,
/// record each program's stops, continues, exits and reaps, and at the
/// socket's end mark the helper gone and every program it left lost.
fn read_reports(link: &Arc<Link>) {
	while let Some((m, _)) = read_msg(link.sock.as_raw_fd()) {
		let mut st = link.state.lock();
		match m.kind {
			STARTED => {
				st.kids.insert(m.pid, Kid::default());
				st.reply = Some(m);
			},
			FAILED => st.reply = Some(m),
			STOPPED | CONTINUED | EXITED | KILLED | REAPED => {
				if let Some(kid) = st.kids.get_mut(&m.pid) {
					match m.kind {
						STOPPED => kid.events.push(ProcEvent::Stopped(stop_signal(m.n))),
						CONTINUED => kid.events.push(ProcEvent::Continued),
						EXITED => kid.exit = Some(ExitStatus::Exited(m.n & 0xff)),
						KILLED => kid.exit = Some(super::signaled(m.n)),
						_ => {
							kid.usage = Some(m.usage);
							kid.reaped = true;
						},
					}
				}
			},
			_ => {},
		}
		drop(st);
		link.changed.notify_all();
	}
	let mut st = link.state.lock();
	st.gone = true;
	for kid in st.kids.values_mut() {
		if !kid.reaped {
			kid.lost = true;
		}
	}
	drop(st);
	link.changed.notify_all();
	reap_helper(link.pid);
}

fn stop_signal(n: i32) -> Signal {
	u8::try_from(n)
		.ok()
		.and_then(|n| Signal::from_number(n, crate::bash::Platform::current()))
		.unwrap_or(Signal::Stop)
}

/// Reap the helper, which exits once its socket ended.
fn reap_helper(pid: i32) {
	// SAFETY: our own child; no status wanted.
	while unsafe { libc::waitpid(pid, ptr::null_mut(), 0) } < 0
		&& io::Error::last_os_error().kind() == io::ErrorKind::Interrupted
	{}
}

/// The helper `pid` is a program of, while the host knows it.
fn link_of(pid: i32) -> Option<Arc<Link>> {
	let mut all = KIDS_OF.lock();
	all.retain(|(_, link)| link.strong_count() > 0);
	all.iter()
		.rev()
		.find(|(p, _)| *p == pid)
		.and_then(|(_, link)| link.upgrade())
}

/// The status of `pid` when it is a program of a helper's: every stop and
/// continue on the way goes to `changed`; a program the helper's end lost
/// reports 127 at once. `None` for any other process.
pub(super) fn wait(pid: i32, mut changed: impl FnMut(ProcEvent)) -> Option<ExitStatus> {
	let link = link_of(pid)?;
	let mut st = link.state.lock();
	loop {
		let kid = st.kids.get_mut(&pid)?;
		for event in kid.events.drain(..) {
			changed(event);
		}
		if let Some(exit) = kid.exit {
			return Some(exit);
		}
		if kid.lost {
			return Some(ExitStatus::Exited(127));
		}
		link.changed.wait(&mut st);
	}
}

/// Reap `pid` when it is a program of a helper's: the helper reaps it and
/// reports its usage (zeroed for a lost one). `None` for any other process.
pub(super) fn reap(pid: i32) -> Option<libc::rusage> {
	let link = link_of(pid)?;
	let asked = {
		let st = link.state.lock();
		let kid = st.kids.get(&pid)?;
		!(kid.lost || kid.reaped)
	};
	// Sent without the state held: the reader takes it for each report.
	let sent = !asked || link.send(&Msg::new(REAP, pid, 0, 0), &[]).is_ok();
	let mut st = link.state.lock();
	loop {
		let done = match st.kids.get(&pid) {
			None => Some(None),
			Some(kid) if kid.reaped || kid.lost || !sent => Some(kid.usage),
			Some(_) => None,
		};
		if let Some(usage) = done {
			st.kids.remove(&pid);
			drop(st);
			KIDS_OF.lock().retain(|(p, _)| *p != pid);
			// SAFETY: rusage is plain data, valid zeroed.
			return Some(usage.unwrap_or_else(|| unsafe { std::mem::zeroed() }));
		}
		link.changed.wait(&mut st);
	}
}

/// Why the status the spawner reported for `pid` is not its own: the
/// helper that waited for it ended first. `None` for every other process.
pub(super) fn lost(pid: i32) -> Option<String> {
	let link = link_of(pid)?;
	let st = link.state.lock();
	st.kids
		.get(&pid)
		.filter(|kid| kid.lost && kid.exit.is_none())
		.map(|_| {
			"the helper that led its terminal's session ended: its exit status is lost".to_owned()
		})
}

/// Send `m` with `fds` attached.
fn send_msg(sock: RawFd, m: &Msg, fds: &[RawFd]) -> io::Result<()> {
	let mut iov =
		libc::iovec { iov_base: ptr::from_ref(m).cast_mut().cast(), iov_len: size_of::<Msg>() };
	let mut control = [0u8; 512];
	// SAFETY: msghdr is plain data, valid zeroed.
	let mut hdr: libc::msghdr = unsafe { std::mem::zeroed() };
	hdr.msg_iov = &raw mut iov;
	hdr.msg_iovlen = 1;
	if !fds.is_empty() {
		let bytes = size_of_val(fds) as u32;
		// SAFETY: CMSG_SPACE only computes.
		let space = unsafe { libc::CMSG_SPACE(bytes) } as usize;
		if space > control.len() {
			return Err(io::Error::from_raw_os_error(libc::EMFILE));
		}
		hdr.msg_control = control.as_mut_ptr().cast();
		hdr.msg_controllen = space as libc::socklen_t;
		// SAFETY: the control buffer holds one header of `space` bytes.
		unsafe {
			let cmsg = libc::CMSG_FIRSTHDR(&raw const hdr);
			(*cmsg).cmsg_level = libc::SOL_SOCKET;
			(*cmsg).cmsg_type = libc::SCM_RIGHTS;
			(*cmsg).cmsg_len = libc::CMSG_LEN(bytes) as libc::socklen_t;
			ptr::copy_nonoverlapping(fds.as_ptr(), libc::CMSG_DATA(cmsg).cast::<RawFd>(), fds.len());
		}
	}
	loop {
		// SAFETY: the header and its buffers are valid for the call.
		let n = unsafe { libc::sendmsg(sock, &raw const hdr, 0) };
		if n == size_of::<Msg>() as isize {
			return Ok(());
		}
		if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
			continue;
		}
		return Err(io::Error::from_raw_os_error(libc::EPIPE));
	}
}

/// Read one whole message, with the descriptors attached to it; `None` at
/// the socket's end or a failed read.
fn read_msg(sock: RawFd) -> Option<(Msg, Vec<RawFd>)> {
	let mut m = MaybeUninit::<Msg>::zeroed();
	let mut got = 0;
	let mut fds = Vec::new();
	while got < size_of::<Msg>() {
		let mut control = [0u8; 512];
		let mut iov = libc::iovec {
			// SAFETY: the rest of the message's buffer.
			iov_base: unsafe { m.as_mut_ptr().cast::<u8>().add(got) }.cast(),
			iov_len:  size_of::<Msg>() - got,
		};
		// SAFETY: msghdr is plain data, valid zeroed.
		let mut hdr: libc::msghdr = unsafe { std::mem::zeroed() };
		hdr.msg_iov = &raw mut iov;
		hdr.msg_iovlen = 1;
		hdr.msg_control = control.as_mut_ptr().cast();
		hdr.msg_controllen = control.len() as libc::socklen_t;
		// SAFETY: the header and its buffers are valid for the call.
		let n = unsafe { libc::recvmsg(sock, &raw mut hdr, 0) };
		if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
			continue;
		}
		if n <= 0 {
			for fd in fds {
				// SAFETY: descriptors passed to us; nothing else owns them.
				unsafe { libc::close(fd) };
			}
			return None;
		}
		got += n as usize;
		// SAFETY: the kernel filled the control buffer it reported.
		unsafe { take_fds(&raw const hdr, |fd| fds.push(fd)) };
	}
	// SAFETY: every byte was read.
	Some((unsafe { m.assume_init() }, fds))
}

/// Call `each` on every descriptor a received header carries.
///
/// # Safety
///
/// `hdr` is a header `recvmsg` filled.
unsafe fn take_fds(hdr: *const libc::msghdr, mut each: impl FnMut(RawFd)) {
	// SAFETY: the caller's header; the macros walk its control buffer.
	unsafe {
		let mut cmsg = libc::CMSG_FIRSTHDR(hdr);
		while !cmsg.is_null() {
			if (*cmsg).cmsg_level == libc::SOL_SOCKET && (*cmsg).cmsg_type == libc::SCM_RIGHTS {
				let data = libc::CMSG_DATA(cmsg).cast::<RawFd>();
				let bytes = (*cmsg).cmsg_len as usize - (data as usize - cmsg as usize);
				for i in 0..bytes / size_of::<RawFd>() {
					each(ptr::read_unaligned(data.add(i)));
				}
			}
			cmsg = libc::CMSG_NXTHDR(hdr, cmsg);
		}
	}
}

// ---- The helper. Everything below runs in the forked helper or in its
// children: system calls only, on memory mapped before the fork; no
// allocation, no lock, no return to the host's code.

/// A program the helper waits for.
#[derive(Clone, Copy)]
struct Slot {
	pid:      i32,
	/// Its exit was reported; the host reaps it.
	reported: bool,
}

/// The helper's life (see the module docs).
///
/// # Safety
///
/// Only in the forked helper, with `shared` and `private` mapped before the
/// fork and `texts` valid in its copy of the host's memory.
unsafe fn serve(
	sock: RawFd,
	slave: RawFd,
	shared: *mut u8,
	private: *mut u8,
	texts: &[Vec<u8>],
) -> ! {
	// SAFETY: system calls on plain data, in the helper.
	unsafe {
		let mut all = MaybeUninit::<libc::sigset_t>::zeroed();
		libc::sigfillset(all.as_mut_ptr());
		libc::sigprocmask(libc::SIG_SETMASK, all.as_ptr(), ptr::null_mut());
		// Its programs' ends are its to wait for, never discarded.
		libc::signal(libc::SIGCHLD, libc::SIG_DFL);
		close_all_but(&[sock, slave]);
		let failed = |errno: c_int| -> ! {
			let _ = send_msg(sock, &Msg::new(FAILED, 0, 0, errno as u32), &[]);
			libc::_exit(127)
		};
		if libc::setsid() < 0 {
			failed(errno());
		}
		// Argument 0: a terminal that is another session's is refused, not
		// taken from it.
		if libc::ioctl(slave, libc::TIOCSCTTY.into(), 0) < 0 {
			failed(errno());
		}
		libc::close(slave);
		let kq = libc::kqueue();
		if kq < 0 {
			failed(errno());
		}
		libc::fcntl(kq, libc::F_SETFD, libc::FD_CLOEXEC);
		let mut ev: [libc::kevent; 2] = std::mem::zeroed();
		ev[0].ident = sock as usize;
		ev[0].filter = libc::EVFILT_READ;
		ev[0].flags = libc::EV_ADD;
		ev[1].ident = libc::SIGCHLD as usize;
		ev[1].filter = libc::EVFILT_SIGNAL;
		ev[1].flags = libc::EV_ADD;
		if libc::kevent(kq, ev.as_ptr(), 2, ptr::null_mut(), 0, ptr::null()) < 0 {
			failed(errno());
		}
		let _ = send_msg(sock, &Msg::new(READY, libc::getpid(), 0, 0), &[]);
		let mut slots = [Slot { pid: 0, reported: false }; KIDS];
		// Children are checked at each wake, and once a second: a `SIGCHLD`
		// the kernel merged with an earlier one still gets its report.
		let second = libc::timespec { tv_sec: 1, tv_nsec: 0 };
		loop {
			let mut out: [libc::kevent; 4] = std::mem::zeroed();
			let n = libc::kevent(kq, ptr::null(), 0, out.as_mut_ptr(), 4, &raw const second);
			if n < 0 && errno() != libc::EINTR {
				libc::_exit(0);
			}
			for e in out.iter().take(n.max(0) as usize) {
				let request = e.filter == libc::EVFILT_READ && e.ident == sock as usize;
				if request && !serve_one(sock, shared, private, &mut slots, texts) {
					// The host dropped its hold or ended: exit as zsh's zpty
					// child does at the command's end.
					libc::_exit(0);
				}
			}
			report_children(sock, &mut slots);
		}
	}
}

/// Serve the next request on `sock`; false at the socket's end.
///
/// # Safety
///
/// Only in the helper.
unsafe fn serve_one(
	sock: RawFd,
	shared: *mut u8,
	private: *mut u8,
	slots: &mut [Slot; KIDS],
	texts: &[Vec<u8>],
) -> bool {
	let mut fds = [-1; FDS];
	// SAFETY: in the helper; buffers on its stack.
	let Some((m, nfds)) = (unsafe { raw_read(sock, &mut fds) }) else {
		return false;
	};
	let fds = &fds[..nfds];
	let answer = match m.kind {
		// SAFETY: in the helper.
		RUN => Some(unsafe { spawn_one(sock, m.len as usize, fds, shared, private, slots, texts) }),
		REAP => {
			let mut answer = Msg::new(REAPED, m.pid, 0, 0);
			if let Some(slot) = slots.iter_mut().find(|s| s.pid == m.pid) {
				let mut st = 0;
				// SAFETY: our child; valid buffers.
				while unsafe { libc::wait4(m.pid, &raw mut st, 0, &raw mut answer.usage) } < 0
					&& errno() == libc::EINTR
				{}
				*slot = Slot { pid: 0, reported: false };
			}
			Some(answer)
		},
		_ => None,
	};
	for &fd in fds {
		// SAFETY: the passed descriptors; a child has its copies.
		unsafe { libc::close(fd) };
	}
	if let Some(answer) = answer {
		let _ = send_msg(sock, &answer, &[]);
	}
	true
}

/// Report each program's stop, continue and exit not yet reported; an
/// exited program stays unreaped until the host asks.
///
/// # Safety
///
/// Only in the helper.
unsafe fn report_children(sock: RawFd, slots: &mut [Slot; KIDS]) {
	for slot in slots.iter_mut().filter(|s| s.pid > 0 && !s.reported) {
		loop {
			// SAFETY: siginfo_t is plain data, valid zeroed.
			let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
			let options =
				libc::WEXITED | libc::WSTOPPED | libc::WCONTINUED | libc::WNOHANG | libc::WNOWAIT;
			// SAFETY: a valid buffer.
			let rc =
				unsafe { libc::waitid(libc::P_PID, slot.pid as libc::id_t, &raw mut info, options) };
			// SAFETY: filled by waitid, or still zeroed.
			if rc != 0 || unsafe { info.si_pid() } == 0 {
				break;
			}
			// SAFETY: as above.
			let status = unsafe { info.si_status() };
			let (kind, n) = match info.si_code {
				libc::CLD_EXITED => (EXITED, status),
				libc::CLD_KILLED | libc::CLD_DUMPED => (KILLED, status),
				libc::CLD_STOPPED => (STOPPED, status),
				libc::CLD_CONTINUED => (CONTINUED, 0),
				_ => break,
			};
			if kind == EXITED || kind == KILLED {
				slot.reported = true;
				let _ = send_msg(sock, &Msg::new(kind, slot.pid, n, 0), &[]);
				break;
			}
			// Consume the stop or continue: without `WNOWAIT` it is not
			// reported again (no `WEXITED`: this never reaps).
			// SAFETY: as above.
			let mut seen: libc::siginfo_t = unsafe { std::mem::zeroed() };
			let options = libc::WSTOPPED | libc::WCONTINUED | libc::WNOHANG;
			// SAFETY: a valid buffer.
			let rc =
				unsafe { libc::waitid(libc::P_PID, slot.pid as libc::id_t, &raw mut seen, options) };
			// SAFETY: as above.
			if rc != 0 || unsafe { seen.si_pid() } == 0 {
				break;
			}
			let _ = send_msg(sock, &Msg::new(kind, slot.pid, n, 0), &[]);
		}
	}
}

/// Fork the program of the request of `len` bytes in `shared`, with the
/// passed `fds`: the answer for the host.
///
/// # Safety
///
/// Only in the helper.
unsafe fn spawn_one(
	sock: RawFd,
	len: usize,
	fds: &[RawFd],
	shared: *mut u8,
	private: *mut u8,
	slots: &mut [Slot; KIDS],
	texts: &[Vec<u8>],
) -> Msg {
	let fail = |errno: c_int| Msg::new(FAILED, 0, 0, errno as u32);
	if len < size_of::<Request>() || len > AREA {
		return fail(libc::EINVAL);
	}
	let Some(slot) = slots.iter().position(|s| s.pid == 0) else {
		return fail(libc::EAGAIN);
	};
	// SAFETY: both mappings hold `AREA` bytes; the host wrote `len` and
	// waits for this answer before it writes again.
	unsafe { ptr::copy_nonoverlapping(shared, private, len) };
	// SAFETY: the request's head, aligned at the start.
	let plain = unsafe { (*private.cast::<Request>()).nsteps } == u32::MAX;
	// The plain path answers at the exec: the child reports a failed step
	// on this pipe, which the exec closes.
	let mut pipe = [-1; 2];
	if plain {
		// SAFETY: a valid array.
		if unsafe { libc::pipe(pipe.as_mut_ptr()) } != 0 {
			return fail(errno());
		}
		for fd in pipe {
			// SAFETY: our new descriptors.
			unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
		}
	}
	// SAFETY: the child runs `run_child`, which execs or exits.
	let pid = unsafe { libc::fork() };
	if pid == 0 {
		// SAFETY: the forked child, with its copy of the request.
		unsafe { run_child(&Child { private, len, fds, report: pipe[1], sock, texts }) }
	}
	let forked = if pid < 0 { errno() } else { 0 };
	if plain {
		// SAFETY: our descriptor.
		unsafe { libc::close(pipe[1]) };
	}
	if pid < 0 {
		if plain {
			// SAFETY: our descriptor.
			unsafe { libc::close(pipe[0]) };
		}
		return fail(forked);
	}
	if plain {
		let mut code: c_int = 0;
		let n = loop {
			// SAFETY: a valid buffer.
			let n = unsafe { libc::read(pipe[0], (&raw mut code).cast(), size_of::<c_int>()) };
			if n < 0 && errno() == libc::EINTR {
				continue;
			}
			break n;
		};
		// SAFETY: our descriptor.
		unsafe { libc::close(pipe[0]) };
		if n == size_of::<c_int>() as isize {
			// SAFETY: our child, which exits after its report.
			while unsafe { libc::waitpid(pid, ptr::null_mut(), 0) } < 0 && errno() == libc::EINTR {}
			return fail(code);
		}
	}
	slots[slot] = Slot { pid, reported: false };
	Msg::new(STARTED, pid, 0, 0)
}

/// Bounds-checked reads of a request copy.
struct View {
	base: *const u8,
	len:  usize,
}

impl View {
	fn at(&self, off: u64, bytes: usize) -> Option<*const u8> {
		let off = usize::try_from(off).ok()?;
		(off.checked_add(bytes)? <= self.len).then(|| self.base.wrapping_add(off))
	}

	fn slice<T>(&self, off: u64, n: u32) -> &[T] {
		let n = n as usize;
		match self.at(off, n * size_of::<T>()) {
			// SAFETY: in bounds, and aligned by the writer.
			Some(p) if n > 0 => unsafe { std::slice::from_raw_parts(p.cast::<T>(), n) },
			_ => &[],
		}
	}

	fn bytes(&self, off: u64, n: u32) -> &[u8] {
		self.slice(off, n)
	}

	/// The C string at `off`; an empty one where it is out of bounds.
	fn cstr(&self, off: u64) -> *const libc::c_char {
		self.at(off, 1).unwrap_or(b"\0".as_ptr()).cast()
	}
}

/// What a forked program has of the helper's.
struct Child<'a> {
	/// Its copy of the request, `len` bytes.
	private: *mut u8,
	len:     usize,
	/// The passed descriptors.
	fds:     &'a [RawFd],
	/// The plain path's pipe for a failed step's errno; -1 otherwise.
	report:  RawFd,
	/// The helper's socket (close-on-exec).
	sock:    RawFd,
	/// The fork path's errno texts.
	texts:   &'a [Vec<u8>],
}

/// The forked program: apply the request's setup, in the fork path's
/// order, and exec. A failed step is reported on `report` (the plain
/// path, where the host reports the error) or printed as the fork path's
/// child prints it.
///
/// # Safety
///
/// Only in a child of the helper, with its private copy of a request.
unsafe fn run_child(c: &Child<'_>) -> ! {
	let view = View { base: c.private, len: c.len };
	// SAFETY: checked by the helper: the head is in bounds.
	let req = unsafe { *c.private.cast::<Request>() };
	let plain = req.nsteps == u32::MAX;
	let exec_diag = view.bytes(req.exec_diag, req.ndiag);
	let map: &[[i32; 2]] = view.slice(req.map, req.nmap);
	let closed: &[i32] = view.slice(req.closed, req.nclosed);
	// Above every descriptor the setup names: the passed ones and the
	// report pipe go there first, so no dup below overwrites one still
	// needed.
	let top = map
		.iter()
		.map(|m| m[0])
		.chain(closed.iter().copied())
		.max()
		.unwrap_or(2)
		.max(2)
		+ 1;
	let report = if plain {
		// SAFETY: plain syscalls on our descriptors.
		unsafe {
			let moved = libc::fcntl(c.report, libc::F_DUPFD_CLOEXEC, top);
			if moved < 0 {
				let e = errno();
				libc::write(c.report, (&raw const e).cast(), size_of::<c_int>());
				libc::_exit(126);
			}
			libc::close(c.report);
			moved
		}
	} else {
		-1
	};
	let die = |e: c_int, diag: &[u8], status: c_int| -> ! {
		if plain {
			// SAFETY: a valid buffer; the helper reads it.
			unsafe { libc::write(report, (&raw const e).cast(), size_of::<c_int>()) };
		} else {
			let text = usize::try_from(e)
				.ok()
				.and_then(|n| c.texts.get(n))
				.map_or(&b"Unknown error"[..], Vec::as_slice);
			for part in [diag, text, b"\n"] {
				// SAFETY: valid buffers.
				unsafe { libc::write(2, part.as_ptr().cast(), part.len()) };
			}
		}
		// SAFETY: ends the child without the host's code.
		unsafe { libc::_exit(status) }
	};
	// SAFETY: system calls on plain data, in the child.
	unsafe {
		if libc::chdir(view.cstr(req.cwd)) != 0 {
			die(errno(), exec_diag, 126);
		}
		let mut moved = [-1; FDS];
		for (i, &fd) in c.fds.iter().enumerate() {
			moved[i] = libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, top);
			if moved[i] < 0 {
				die(errno(), exec_diag, 126);
			}
			libc::close(fd);
		}
		for m in map {
			let Some(&src) = usize::try_from(m[1]).ok().and_then(|i| moved.get(i)) else {
				die(libc::EBADF, exec_diag, 126);
			};
			if libc::dup2(src, m[0]) < 0 {
				die(errno(), exec_diag, 126);
			}
		}
		for &fd in closed {
			libc::close(fd);
		}
		// What the exec would close, closed before any redirection: an open
		// that waits holds nothing of the host's then.
		if !plain {
			for &fd in moved.iter().take(c.fds.len()) {
				if !map.iter().any(|m| m[0] == fd) {
					libc::close(fd);
				}
			}
			libc::close(c.sock);
		}
		libc::umask(req.umask as libc::mode_t);
		for n in 1..=32 {
			if n == libc::SIGKILL || n == libc::SIGSTOP {
				continue;
			}
			let ign = req.ignored & (1 << (n - 1)) != 0;
			libc::signal(n, if ign { libc::SIG_IGN } else { libc::SIG_DFL });
		}
		// Only now may pending signals arrive: they act as on the program.
		let empty = MaybeUninit::<libc::sigset_t>::zeroed();
		libc::sigprocmask(libc::SIG_SETMASK, empty.as_ptr(), ptr::null_mut());
		for l in view.slice::<[i64; 3]>(req.limits, req.nlimits) {
			let lim = libc::rlimit { rlim_cur: l[1] as libc::rlim_t, rlim_max: l[2] as libc::rlim_t };
			if libc::setrlimit(l[0] as c_int, &raw const lim) != 0 {
				die(errno(), exec_diag, 126);
			}
		}
		if !plain {
			for s in view.slice::<Step>(req.steps, req.nsteps) {
				let diag = view.bytes(s.diag, s.ndiag);
				let targets = view.slice::<i32>(s.fds, s.nfds);
				match s.kind {
					0 => {
						let fd = libc::open(view.cstr(s.path), s.flags, s.mode as c_int);
						if fd < 0 {
							die(errno(), diag, 1);
						}
						for &target in targets {
							if target != fd && libc::dup2(fd, target) < 0 {
								die(errno(), diag, 1);
							}
						}
						if !targets.contains(&fd) {
							libc::close(fd);
						}
					},
					1 => {
						if libc::dup2(s.src, s.fd) < 0 {
							die(errno(), diag, 1);
						}
					},
					2 => {
						libc::close(s.fd);
					},
					_ => {
						libc::write(2, diag.as_ptr().cast(), diag.len());
						libc::_exit(1);
					},
				}
			}
		}
		// Each array of offsets becomes an array of pointers, in place.
		for arr in [req.argv, req.envp] {
			let mut i = 0;
			while let Some(p) = view.at(arr + i * 8, 8) {
				let slot = p.cast_mut().cast::<u64>();
				let off = *slot;
				if off == 0 {
					break;
				}
				*slot = view.cstr(off) as u64;
				i += 1;
			}
		}
		let argv = view
			.at(req.argv, 8)
			.unwrap_or(ptr::null())
			.cast::<*const libc::c_char>();
		let envp = view
			.at(req.envp, 8)
			.unwrap_or(ptr::null())
			.cast::<*const libc::c_char>();
		let path = view.cstr(req.path);
		libc::execve(path, argv, envp);
		let mut e = errno();
		// The fork path tries a busy program again
		// ([`super::super::BUSY_WAITS_MS`]).
		if !plain {
			for &ms in &super::super::BUSY_WAITS_MS {
				if e != libc::ETXTBSY {
					break;
				}
				let pause = libc::timespec {
					tv_sec:  (ms / 1000) as libc::time_t,
					tv_nsec: ((ms % 1000) * 1_000_000) as libc::c_long,
				};
				libc::nanosleep(&raw const pause, ptr::null_mut());
				libc::execve(path, argv, envp);
				e = errno();
			}
			if e == libc::ETXTBSY && req.busy_status >= 0 {
				let text = view.bytes(req.busy, req.nbusy);
				libc::write(2, text.as_ptr().cast(), text.len());
				libc::_exit(req.busy_status);
			}
		}
		die(e, exec_diag, if e == libc::ENOENT { 127 } else { 126 })
	}
}

/// Close every descriptor but `keep`, listed by the kernel.
///
/// # Safety
///
/// Only in the helper.
unsafe fn close_all_but(keep: &[RawFd]) {
	let mut list = [libc::proc_fdinfo { proc_fd: 0, proc_fdtype: 0 }; 4096];
	// SAFETY: a valid buffer of its size.
	let bytes = unsafe {
		libc::proc_pidinfo(
			libc::getpid(),
			libc::PROC_PIDLISTFDS,
			0,
			list.as_mut_ptr().cast::<c_void>(),
			size_of_val(&list) as c_int,
		)
	};
	let n = (bytes.max(0) as usize) / size_of::<libc::proc_fdinfo>();
	for info in &list[..n.min(list.len())] {
		if !keep.contains(&info.proc_fd) {
			// SAFETY: a descriptor of ours.
			unsafe { libc::close(info.proc_fd) };
		}
	}
	if n >= list.len() {
		// More than the list holds: close the rest by number.
		let mut lim = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		// SAFETY: a valid buffer.
		unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut lim) };
		let top = lim.rlim_cur.min(1 << 16) as c_int;
		for fd in 0..top {
			if !keep.contains(&fd) {
				// SAFETY: as above.
				unsafe { libc::close(fd) };
			}
		}
	}
}

/// `errno`, without allocating.
fn errno() -> c_int {
	// SAFETY: the calling thread's errno location.
	unsafe { *libc::__error() }
}

/// [`read_msg`] for the helper: the descriptors go into `fds`; their count.
///
/// # Safety
///
/// Only in the helper.
unsafe fn raw_read(sock: RawFd, fds: &mut [RawFd; FDS]) -> Option<(Msg, usize)> {
	let mut m = MaybeUninit::<Msg>::zeroed();
	let mut got = 0;
	let mut nfds = 0;
	while got < size_of::<Msg>() {
		let mut control = [0u8; 512];
		let mut iov = libc::iovec {
			// SAFETY: the rest of the message's buffer.
			iov_base: unsafe { m.as_mut_ptr().cast::<u8>().add(got) }.cast(),
			iov_len:  size_of::<Msg>() - got,
		};
		// SAFETY: msghdr is plain data, valid zeroed.
		let mut hdr: libc::msghdr = unsafe { std::mem::zeroed() };
		hdr.msg_iov = &raw mut iov;
		hdr.msg_iovlen = 1;
		hdr.msg_control = control.as_mut_ptr().cast();
		hdr.msg_controllen = control.len() as libc::socklen_t;
		// SAFETY: the header and its buffers are valid for the call.
		let n = unsafe { libc::recvmsg(sock, &raw mut hdr, 0) };
		if n < 0 && errno() == libc::EINTR {
			continue;
		}
		if n <= 0 {
			return None;
		}
		got += n as usize;
		// SAFETY: the kernel filled the control buffer it reported.
		unsafe {
			take_fds(&raw const hdr, |fd| {
				if nfds < FDS {
					libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
					fds[nfds] = fd;
					nfds += 1;
				} else {
					libc::close(fd);
				}
			});
		}
	}
	// SAFETY: every byte was read.
	Some((unsafe { m.assume_init() }, nfds))
}
