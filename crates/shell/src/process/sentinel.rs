//! The sentinel: a process of the shell's own binary, in the shell's
//! process group, that tells a signal another process sent the whole group
//! (`kill -TERM -PGID`, `timeout`, a runner's cancel) from one it sent the
//! shell's pid alone. Both reach obash as `SI_USER`; only the first reaches
//! the sentinel too. The engine gives a group's signal to each vproc in the
//! shell's process group, as the kernel gives it to each of a real shell's
//! children, and one sent to the pid to the root alone
//! ([`SigTarget::Group`](crate::bash::SigTarget::Group),
//! [`SigTarget::Alone`](crate::bash::SigTarget::Alone)).
//!
//! It runs while the root is alive and a vproc beside it runs shell code
//! ([`Shell::signal_work`](crate::bash::Shell::signal_work)), and only in a
//! binary whose `main` serves it first ([`enter`]): obash's. The thread that
//! drives the shell starts it and ends it. It inherits no descriptor but
//! its two pipes ([`spawn`]), and ends with obash: on Linux the kernel
//! kills it when that thread ends (`PR_SET_PDEATHSIG`), elsewhere it reads
//! the end of its request pipe. `ps` shows it as obash's child, named
//! [`NAME`]. The shell's language does not see it: it is no job, no `$!`,
//! and obash reaps it by its pid alone.
//!
//! **Linux.** Every signal is blocked in it and at its default, so a group's
//! signal stays pending there (`ShdPnd` in `/proc/PID/status`), where obash
//! reads it without the sentinel running. The kernel walks a process group
//! from its newest member (`attach_pid` adds at the head; `__kill_pgrp_info`
//! walks from there under `tasklist_lock`, with preemption off), so the
//! sentinel, newer than obash, has a group's signal before obash does; one
//! more read after a yield covers an order that differs. A group's signal
//! is then consumed: obash asks the sentinel to take it (`sigtimedwait`)
//! and waits for its answer, so that the bit is clear for the next one.
//!
//! **Elsewhere.** The sentinel catches every signal and writes each to its
//! answer pipe; obash asks it to sync and takes what it caught before the
//! answer.
//!
//! A second instance of a signal that reached obash while the sentinel
//! still held the first one is a group's too ([`Witness::classify`]). A
//! sentinel that does not answer in [`ANSWER_WAIT`], or ended, is a failure
//! named on standard error; obash kills it by its pid and starts another.

use std::{
	ffi::{CString, OsStr, OsString},
	fs::File,
	io::{self, Read, Write},
	os::fd::{AsRawFd, FromRawFd, OwnedFd},
	sync::{
		Mutex, MutexGuard,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, Instant},
};

use super::relaunch::{c_string, environment_with, pipe, spawn};

/// The environment variable that makes obash serve as a sentinel:
/// `fd=N,ppid=N`. It reads requests from fd `N` and answers on `N + 1`.
pub const ENV: &str = "PI_SHELL_SENTINEL";

/// The sentinel's command line, as `ps` shows it.
pub const NAME: &str = "obash-sentinel";

/// How long obash waits for the sentinel's answer.
const ANSWER_WAIT: Duration = Duration::from_secs(5);

/// Whether this binary's `main` serves a sentinel ([`enter`]).
static SERVES: AtomicBool = AtomicBool::new(false);

/// The sentinel of this process, and what the signals it classified left.
static WITNESS: Mutex<Witness> = Mutex::new(Witness::new());

/// `PENDING`-style bit of signal `number`.
const fn bit(number: u8) -> u64 {
	1 << (number - 1)
}

/// Call first in `main`: serve as a sentinel when the environment says so
/// (never returns then); else note that this binary can run one.
pub fn enter() {
	if let Some(text) = std::env::var_os(ENV) {
		serve(&text);
	}
	SERVES.store(true, Ordering::Relaxed);
}

/// Whether this binary's `main` serves a sentinel ([`enter`]).
pub(super) fn serves() -> bool {
	false && SERVES.load(Ordering::Relaxed)
}

/// What a signal obash caught was ([`Witness::classify`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
	/// Sent to the shell's process group.
	Group,
	/// Sent to the shell's pid alone.
	Alone,
	/// No arrival that an earlier one did not count: nothing to deliver.
	Coalesced,
	/// No sentinel to tell.
	Unknown,
}

/// The sentinel of this process.
pub(super) fn witness() -> MutexGuard<'static, Witness> {
	WITNESS
		.lock()
		.unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The sentinel, if one runs, and per signal what its classification
/// counted.
pub(super) struct Witness {
	sentinel: Option<Sentinel>,
	/// Whether one should run ([`Self::want`]).
	wanted:   bool,
	/// Per signal number, the arrivals ([`super::signals::arrivals`]) already
	/// classified.
	seen:     [u64; 65],
	/// Per signal number, arrivals up to this count came while the sentinel
	/// held a group's instance obash took: they are a group's too.
	carry:    [u64; 65],
}

impl Witness {
	const fn new() -> Self {
		Self { sentinel: None, wanted: false, seen: [0; 65], carry: [0; 65] }
	}

	/// Start the sentinel (`on`, in a binary that serves one) or end it.
	/// Called by the thread that drives the shell, whose end ends it.
	pub fn want(&mut self, on: bool) {
		let on = on && SERVES.load(Ordering::Relaxed);
		self.wanted = on;
		if !on {
			self.sentinel = None;
		} else if self.sentinel.is_none() {
			self.start();
		}
	}

	fn start(&mut self) {
		match Sentinel::spawn() {
			Ok(sentinel) => self.sentinel = Some(sentinel),
			Err(err) => failed(&format!("cannot start: {err}")),
		}
	}

	/// The sentinel failed (`err`): named on standard error; it is killed,
	/// and another one starts.
	fn fail(&mut self, err: &io::Error) {
		failed(&format!("{err}; starting another"));
		self.sentinel = None;
		if self.wanted {
			self.start();
		}
	}

	/// Whether signal `number`, which obash caught, was its process group's
	/// or its pid's alone. `kernel`: the kernel sent it (a terminal's), to
	/// the group; the sentinel's copy, if any, is taken all the same.
	pub fn classify(&mut self, number: u8, kernel: bool) -> Kind {
		let n = usize::from(number);
		let arrived = super::signals::arrivals(number);
		if self.sentinel.is_none() {
			self.seen[n] = arrived;
			return Kind::Unknown;
		}
		if arrived == self.seen[n] && !kernel {
			return Kind::Coalesced;
		}
		let carried = self.carry[n] > self.seen[n];
		self.seen[n] = arrived;
		let Some(sentinel) = self.sentinel.as_mut() else {
			return Kind::Unknown;
		};
		match sentinel.holds(number) {
			Ok(true) => {
				let taken = sentinel.take(number);
				// What reached obash by now came while the sentinel held the
				// group's instance it took.
				self.carry[n] = super::signals::arrivals(number) + u64::from(own_pending(number));
				if let Err(err) = taken {
					self.fail(&err);
				}
				Kind::Group
			},
			Ok(false) if carried => Kind::Group,
			Ok(false) => Kind::Alone,
			Err(err) => {
				self.fail(&err);
				if carried { Kind::Group } else { Kind::Unknown }
			},
		}
	}

	/// obash catches the signals of `bits` (n - 1) from now on: a copy the
	/// sentinel holds came before, and is no one's.
	pub fn flush(&mut self, bits: u64) {
		for number in (1..=64u8).filter(|&n| bits & bit(n) != 0) {
			self.seen[usize::from(number)] = super::signals::arrivals(number);
		}
		let Some(sentinel) = self.sentinel.as_mut() else {
			return;
		};
		let flushed = sentinel.held().and_then(|held| {
			(1..=64u8)
				.filter(|&n| held & bits & bit(n) != 0)
				.try_for_each(|n| sentinel.take(n))
		});
		if let Err(err) = flushed {
			self.fail(&err);
		}
	}
}

/// Name failure `what` on standard error.
fn failed(what: &str) {
	let _ = writeln!(io::stderr(), "obash: signal sentinel: {what}");
}

/// A running sentinel, obash's child.
struct Sentinel {
	pid:     libc::pid_t,
	/// Requests: a signal number to take (Linux), 0 to sync (elsewhere).
	request: File,
	/// Answers: `[number, found]`; elsewhere also `[number, 1]` for each
	/// signal it caught.
	answer:  File,
	/// Signals it reported caught and obash has not taken (not Linux).
	#[cfg(not(target_os = "linux"))]
	caught:  u64,
}

impl Sentinel {
	fn spawn() -> io::Result<Self> {
		let (request_r, request_w) = pipe()?;
		let (answer_r, answer_w) = pipe()?;
		let sources = [request_r.as_raw_fd(), answer_w.as_raw_fd()];
		// Above every source, so that no dup2 replaces one still to be read.
		let first = sources.iter().copied().max().unwrap_or(2).max(9) + 1;
		let exe = if cfg!(target_os = "linux") {
			OsString::from("/proc/self/exe")
		} else {
			std::env::current_exe()?.into_os_string()
		};
		let exe = c_string(exe)?;
		let argv = [CString::from(c"obash-sentinel")];
		// SAFETY: getpid takes no argument and cannot fail.
		let ppid = unsafe { libc::getpid() };
		let envp = environment_with(ENV, OsString::from(format!("{ENV}=fd={first},ppid={ppid}")))?;
		let pid = spawn(&exe, &argv, &envp, &sources, first, true, [false; 3])?;
		drop((request_r, answer_w));
		let sentinel = Self {
			pid,
			request: File::from(request_w),
			answer: File::from(answer_r),
			#[cfg(not(target_os = "linux"))]
			caught: 0,
		};
		Ok(sentinel)
	}

	/// Fail when the sentinel has ended (reaped here).
	fn alive(&self) -> io::Result<()> {
		let mut status = 0;
		// SAFETY: waitpid of this process's own child into a valid int.
		match unsafe { libc::waitpid(self.pid, &raw mut status, libc::WNOHANG) } {
			0 => Ok(()),
			-1 => Err(io::Error::last_os_error()),
			_ if libc::WIFSIGNALED(status) => Err(io::Error::other(format!(
				"{} ended by signal {}",
				self.pid,
				libc::WTERMSIG(status)
			))),
			_ => Err(io::Error::other(format!("{} exited", self.pid))),
		}
	}

	/// Whether the sentinel holds signal `number` pending.
	#[cfg(target_os = "linux")]
	fn holds(&mut self, number: u8) -> io::Result<bool> {
		if self.held()? & bit(number) != 0 {
			return Ok(true);
		}
		// A group's signal reaches the sentinel first; read once more after
		// a yield, for an order that differs.
		// SAFETY: sched_yield takes no argument.
		unsafe { libc::sched_yield() };
		Ok(self.held()? & bit(number) != 0)
	}

	/// The signals pending in the sentinel.
	#[cfg(target_os = "linux")]
	fn held(&mut self) -> io::Result<u64> {
		self.alive()?;
		pending_of(&format!("/proc/{}/status", self.pid))
	}

	/// Whether the sentinel caught signal `number` and obash has not taken
	/// it ([`Self::held`]).
	#[cfg(not(target_os = "linux"))]
	fn holds(&mut self, number: u8) -> io::Result<bool> {
		Ok(self.held()? & bit(number) != 0)
	}

	/// The signals the sentinel caught and obash has not taken: what it
	/// caught before it answers a sync.
	#[cfg(not(target_os = "linux"))]
	fn held(&mut self) -> io::Result<u64> {
		self.alive()?;
		self.request.write_all(&[0])?;
		loop {
			match self.answer_record()? {
				[0, _] => break,
				[caught, _] if (1..=64).contains(&caught) => self.caught |= bit(caught),
				_ => {},
			}
		}
		Ok(self.caught)
	}

	/// The sentinel takes signal `number`, pending there, and answers.
	#[cfg(target_os = "linux")]
	fn take(&mut self, number: u8) -> io::Result<()> {
		self.request.write_all(&[number])?;
		loop {
			let [taken, _] = self.answer_record()?;
			if taken == number {
				return Ok(());
			}
		}
	}

	/// obash takes signal `number`, which the sentinel caught.
	#[cfg(not(target_os = "linux"))]
	#[expect(clippy::unnecessary_wraps, reason = "mirrors the Linux signature")]
	fn take(&mut self, number: u8) -> io::Result<()> {
		self.caught &= !bit(number);
		Ok(())
	}

	/// The next two-byte record on the answer pipe, within [`ANSWER_WAIT`].
	fn answer_record(&mut self) -> io::Result<[u8; 2]> {
		let deadline = Instant::now() + ANSWER_WAIT;
		let mut record = [0u8; 2];
		let mut got = 0;
		while got < 2 {
			let left = deadline.saturating_duration_since(Instant::now());
			if left.is_zero() {
				return Err(io::Error::new(
					io::ErrorKind::TimedOut,
					format!("{} did not answer in {} s", self.pid, ANSWER_WAIT.as_secs()),
				));
			}
			let mut poll =
				libc::pollfd { fd: self.answer.as_raw_fd(), events: libc::POLLIN, revents: 0 };
			let ms = libc::c_int::try_from(left.as_millis())
				.unwrap_or(libc::c_int::MAX)
				.max(1);
			// SAFETY: one valid pollfd.
			match unsafe { libc::poll(&raw mut poll, 1, ms) } {
				0 => continue,
				n if n < 0 => {
					let err = io::Error::last_os_error();
					if err.kind() == io::ErrorKind::Interrupted {
						continue;
					}
					return Err(err);
				},
				_ => {},
			}
			match self.answer.read(&mut record[got..]) {
				Ok(0) => return Err(io::Error::other(format!("{} closed its answers", self.pid))),
				Ok(n) => got += n,
				Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
				Err(err) => return Err(err),
			}
		}
		Ok(record)
	}
}

impl Drop for Sentinel {
	fn drop(&mut self) {
		// SAFETY: plain kill and waitpid of this process's own child, by its
		// pid; it may have been reaped already ([`Sentinel::alive`]).
		unsafe {
			libc::kill(self.pid, libc::SIGKILL);
			libc::waitpid(self.pid, std::ptr::null_mut(), 0);
		}
	}
}

/// The pending signals (`SigPnd` and `ShdPnd`) in the `/proc/PID/status`
/// file at `path`.
#[cfg(target_os = "linux")]
fn pending_of(path: &str) -> io::Result<u64> {
	let mut text = Vec::with_capacity(4096);
	File::open(path)?.read_to_end(&mut text)?;
	Ok(pending_in(&text))
}

/// The pending signals a `/proc/PID/status` text holds: `SigPnd` and
/// `ShdPnd` together.
#[cfg(target_os = "linux")]
fn pending_in(text: &[u8]) -> u64 {
	text
		.split(|&b| b == b'\n')
		.filter_map(|line| {
			line
				.strip_prefix(b"SigPnd:\t")
				.or_else(|| line.strip_prefix(b"ShdPnd:\t"))
		})
		.filter_map(|hex| u64::from_str_radix(std::str::from_utf8(hex).ok()?.trim(), 16).ok())
		.fold(0, |all, bits| all | bits)
}

/// Whether signal `number` is pending in this process, not yet taken by
/// a thread (Linux: `ShdPnd`); `false` elsewhere.
fn own_pending(number: u8) -> bool {
	#[cfg(target_os = "linux")]
	{
		pending_of("/proc/self/status").is_ok_and(|bits| bits & bit(number) != 0)
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = number;
		false
	}
}

/// The sentinel's side, `text` being [`ENV`]'s value. Never returns.
fn serve(text: &OsStr) -> ! {
	let field = |name: &str| -> Option<i32> {
		text
			.to_str()?
			.split(',')
			.find_map(|kv| kv.strip_prefix(name)?.strip_prefix('='))?
			.parse()
			.ok()
	};
	let (Some(fd), Some(ppid)) = (field("fd"), field("ppid")) else {
		// SAFETY: `_exit` has no preconditions.
		unsafe { libc::_exit(2) }
	};
	// SAFETY: plain prctl and getppid calls; the name is NUL-terminated
	// and within the 16 bytes the kernel keeps.
	unsafe {
		#[cfg(target_os = "linux")]
		{
			libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0);
			// `ps -e` shows this name, where `/proc/self/exe` left "exe".
			libc::prctl(libc::PR_SET_NAME, c"obash-sentinel".as_ptr(), 0, 0, 0);
		}
		if libc::getppid() != ppid {
			libc::_exit(0);
		}
	}
	// SAFETY: obash passed both fds for this process alone.
	let (mut request, mut answer) =
		unsafe { (File::from(OwnedFd::from_raw_fd(fd)), File::from(OwnedFd::from_raw_fd(fd + 1))) };
	#[cfg(not(target_os = "linux"))]
	catch_all(fd + 1);
	let mut byte = [0u8];
	loop {
		match request.read(&mut byte) {
			Ok(1) => {},
			Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
			// obash ended.
			// SAFETY: `_exit` has no preconditions.
			_ => unsafe { libc::_exit(0) },
		}
		#[cfg(target_os = "linux")]
		let found = take_pending(byte[0]);
		#[cfg(not(target_os = "linux"))]
		let found = 0;
		if answer.write_all(&[byte[0], found]).is_err() {
			// SAFETY: `_exit` has no preconditions.
			unsafe { libc::_exit(0) }
		}
	}
}

/// Take every instance of signal `number` pending (Linux: a real-time
/// signal queues one per send); 1 when one was.
#[cfg(target_os = "linux")]
fn take_pending(number: u8) -> u8 {
	let mut found = 0;
	// SAFETY: a set initialized by sigemptyset, a zero timeout, and a null
	// info pointer, which sigtimedwait accepts.
	unsafe {
		let mut set: libc::sigset_t = std::mem::zeroed();
		libc::sigemptyset(&raw mut set);
		libc::sigaddset(&raw mut set, i32::from(number));
		let zero = libc::timespec { tv_sec: 0, tv_nsec: 0 };
		while libc::sigtimedwait(&raw const set, std::ptr::null_mut(), &raw const zero) > 0 {
			found = 1;
		}
	}
	found
}

/// The fd the signal handler reports on (not Linux).
#[cfg(not(target_os = "linux"))]
static REPORT: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

/// Report each signal caught on `fd` as `[number, 1]` (not Linux).
#[cfg(not(target_os = "linux"))]
extern "C" fn report(number: libc::c_int) {
	let fd = REPORT.load(Ordering::Relaxed);
	if let Ok(number) = u8::try_from(number) {
		let record = [number, 1];
		// SAFETY: write is async-signal-safe; the buffer is valid.
		unsafe { libc::write(fd, record.as_ptr().cast(), 2) };
	}
}

/// Catch every signal but `KILL` and `STOP` and report it on `fd`, then
/// unblock them all (not Linux).
#[cfg(not(target_os = "linux"))]
fn catch_all(fd: std::os::fd::RawFd) {
	REPORT.store(fd, Ordering::Relaxed);
	// SAFETY: each sigaction gets a zeroed action with a valid handler and
	// an emptied mask; the mask set is initialized by sigemptyset.
	unsafe {
		// Numbers the system lacks fail, and stay as they are.
		for number in 1..=64 {
			if number == libc::SIGKILL || number == libc::SIGSTOP {
				continue;
			}
			let mut action: libc::sigaction = std::mem::zeroed();
			let handler: extern "C" fn(libc::c_int) = report;
			action.sa_sigaction = handler as libc::sighandler_t;
			action.sa_flags = libc::SA_RESTART;
			libc::sigemptyset(&raw mut action.sa_mask);
			libc::sigaction(number, &raw const action, std::ptr::null_mut());
		}
		let mut none: libc::sigset_t = std::mem::zeroed();
		libc::sigemptyset(&raw mut none);
		libc::pthread_sigmask(libc::SIG_SETMASK, &raw const none, std::ptr::null_mut());
	}
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
	use super::*;

	/// Both pending lines count; other lines and bad hex do not.
	#[test]
	fn the_pending_set_is_both_lines() {
		let text = b"Name:\tx\nSigPnd:\t0000000000000100\nShdPnd:\t0000000000004000\nSigBlk:\tffff\n";
		assert_eq!(pending_in(text), 0x4100);
		assert_eq!(pending_in(b"ShdPnd:\tzz\n"), 0);
	}
}
