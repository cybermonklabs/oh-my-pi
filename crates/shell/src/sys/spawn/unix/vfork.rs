//! The Linux spawn path's child: a `clone(CLONE_VM | CLONE_VFORK)` child
//! that sets the program up and execs it while the thread that cloned it
//! waits.
//!
//! The child shares the host's memory, so the clone copies none of it (a
//! `fork` copies the page tables of the whole host, in time growing with the
//! host's size), and its write to `/proc/self/oom_score_adj` changes its own
//! value alone: the kernel updates every other process sharing the writer's
//! memory, except when the writer is a vfork child (`__set_oom_adj` in
//! `fs/proc/base.c`). Sharing the host's memory, its thread-local storage
//! and every lock in them, the child makes only system calls on data
//! prepared before the clone: no allocation, no lock, no formatting and
//! nothing that can panic. It calls `libc` functions that are plain
//! system-call wrappers, and makes through `libc::syscall` the calls whose
//! `libc` wrappers are cancellation points, refuse glibc's internal signals
//! or can take a lock (musl's `setrlimit`).
//!
//! The clone runs on a launcher: a thread each spawning thread starts for
//! its spawns ([`prepare`]) and hands every spawn to, so the spawning
//! thread's own signal mask never changes, and the spawns of two threads
//! never wait for each other. The launcher blocks every signal across the
//! clone, glibc's internal ones included, so none can run a host handler in
//! the child, and unblocks them after; where the block is refused, it fails
//! the spawn with that error and does not clone. The child, in order: sets
//! every signal's disposition (ignored if the program starts with it
//! ignored, else the default), leads a new session or process group, hands
//! a foreground job's terminal to its group, sets the umask, changes to the
//! working directory, installs the fds and closes the closed ones and those
//! it has from the host ([`omp_builtins::HostFiles`]), empties its signal mask,
//! sets its OOM adjustment to 1000 (best effort; before the limits, so a low
//! open-files limit cannot refuse it), sets the resource limits, takes the
//! spawner's last step where it has one ([`Child::last`]) and execs. It
//! runs at the host's nice value, as the launcher waits for its exec; the
//! spawner lowers the program after it ([`omp_builtins::lower_tool_priority`]).
//! A failed step, a refused disposition or mask change
//! included, stores the step and its errno for the launcher and exits with
//! status 127; the launcher reaps it and fails the spawn with that error and
//! that step ([`Failure`]): nothing of the program ran.
//!
//! A launcher that cannot unblock its signals after the program exec'd
//! kills and reaps the program and fails the spawn with that error and
//! [`Stage::Ran`]: the program may have run, and its caller must not start
//! it again. The launcher then ends: it starts no child with its signals
//! left blocked, and the thread's next spawn starts another launcher. Where
//! it cannot confirm that a program it was to end has ended (a refused kill
//! or wait), the spawn fails saying so, and the launcher keeps the program
//! until it reaps it; where its own wait is refused (a syscall filter), it
//! hands the program to the process's reaper ([`start_reaper`]) and ends.
//!
//! The child inherits from the launcher what a child inherits from the
//! thread that clones it (seccomp filters, CPU affinity, scheduling
//! priority, capabilities): the launcher has what its spawning thread had
//! when it started the launcher. Between spawns the launcher blocks every
//! signal but the ones its libc keeps for itself ([`IDLE_SIGNALS`]); a
//! launcher that cannot block them does not start. The reaper blocks those
//! too, but the fault signals ([`FAULT_SIGNALS`]), which it keeps as its
//! creator had them (see `crate::sys::thread` for what that gives a host
//! that owns its signals). Each starts with the host's signals blocked
//! ([`spawn_blocked`]), so they reach the host's threads.
//!
//! A `zpty` command's programs start in the session of its pty instead
//! ([`Holder`]): a process of the host's that leads that session, with the
//! pty as its controlling terminal, clones each with the same steps, as a
//! child of the host's.
//!
//! This file builds on its own, with `std`, `libc` and `omp_builtins` (the
//! OOM adjustment and the host's descriptors, shared with the fork path and
//! the builtins' tool processes) only: an integration test
//! (`tests/vfork_child.rs`) includes it to run the clone under an allocator
//! that test controls.

use std::{
	cell::{Cell, UnsafeCell},
	ffi::{c_char, c_int, c_long, c_void},
	fmt, io, ptr,
	sync::{
		Arc, Condvar, LazyLock, Mutex, PoisonError,
		atomic::{AtomicI32, AtomicU32, Ordering},
	},
	thread,
	time::Duration,
};

/// Bytes of a child's stack above its guard page. The child's frames take
/// a few hundred bytes; glibc gives its `posix_spawn` child 32 KiB.
const STACK: usize = 64 << 10;

/// Bytes of a launcher's or the reaper's own stack: they wait, clone,
/// signal and reap.
const THREAD_STACK: usize = 64 << 10;

/// The highest signal number (the kernel's 64-signal sets).
const SIGMAX: c_int = 64;

/// Every signal: the set a launcher blocks across its clone. A static, so a
/// syscall filter can tell this block from the libc's own.
pub(super) static ALL_SIGNALS: u64 = !0;

/// The signals a launcher blocks between spawns: every signal but the ones
/// its libc keeps for itself, which the libc may send every thread (glibc's
/// `setuid` waits for each to take one): those below `SIGRTMIN` from 32 on,
/// 32 and 33 for glibc, 32 to 34 for musl. A static, so a syscall filter can
/// tell this change of mask from others.
pub(super) static IDLE_SIGNALS: LazyLock<u64> =
	LazyLock::new(|| (32..libc::SIGRTMIN()).fold(ALL_SIGNALS, |set, n| set & !(1 << (n - 1))));

/// How long the reaper first waits before it asks again for a child that
/// has not exited, and at most.
const REAP_PAUSE: (Duration, Duration) = (Duration::from_millis(1), Duration::from_secs(1));

/// Tests: while set, the child reports its exec busy (`ETXTBSY`) without
/// trying it: a busy program on any kernel, gVisor's too, which runs a
/// program held open for writing. Process-wide, as the child runs on a
/// launcher thread, so only a test run in a process of its own sets it.
#[cfg(test)]
pub(super) static FAKE_BUSY_EXEC: std::sync::atomic::AtomicBool =
	std::sync::atomic::AtomicBool::new(false);

/// A resource id of `setrlimit` (the spawner's `rlimit::Resource`).
#[cfg(target_env = "gnu")]
pub(super) type Resource = libc::__rlimit_resource_t;
/// A resource id of `setrlimit` (the spawner's `rlimit::Resource`).
#[cfg(not(target_env = "gnu"))]
pub(super) type Resource = c_int;

/// What the child does before it execs: C strings and NULL-terminated
/// pointer arrays the caller keeps alive, plain data, and a last step.
pub(super) struct Child<'a> {
	/// The program to exec.
	pub(super) path:    *const c_char,
	/// The program's arguments, NULL-terminated.
	pub(super) argv:    *const *const c_char,
	/// The program's environment, NULL-terminated.
	pub(super) envp:    *const *const c_char,
	/// The working directory.
	pub(super) cwd:     *const c_char,
	/// Lead a new session (`setsid`).
	pub(super) session: bool,
	/// `setpgid(0, pgid)`: `0` leads a new group.
	pub(super) group:   Option<c_int>,
	/// A foreground job's terminal: the child makes its process group the
	/// terminal's foreground group.
	pub(super) tty:     Option<c_int>,
	pub(super) umask:   libc::mode_t,
	/// `(target, source)`, installed in this order. A target equal to its
	/// source stays, without close-on-exec (as glibc's
	/// `posix_spawn_file_actions_adddup2`).
	pub(super) fds:     &'a [(c_int, c_int)],
	/// Targets closed once the fds are installed.
	pub(super) closed:  &'a [c_int],
	/// The signals the program starts with ignored, bit `n - 1` for signal
	/// `n`; every other signal starts at its default.
	pub(super) ignored: u64,
	pub(super) limits:  &'a [(Resource, libc::rlimit)],
	/// The host's descriptors, closed before the exec.
	pub(super) host:    Option<&'a omp_builtins::HostFiles>,
	/// The spawner's own step, the last before the exec: the filter that
	/// tracks the program's file changes, which must not see the steps above.
	/// It has the child's limits: system calls on data prepared before the
	/// clone, with no wait for another thread of the host's, whose locks and
	/// memory the child shares. It returns, or ends the child with `_exit`;
	/// the spawn then counts as started, and the child's status tells.
	pub(super) last:    Option<&'a (dyn Fn() + Sync)>,
}

/// A step of the child (see the module docs), in their order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Step {
	/// The signals' dispositions.
	Dispositions,
	/// `setsid`.
	Session,
	/// `setpgid`: the group to lead or join.
	Group,
	/// `chdir`.
	Dir,
	/// The fds.
	Fds,
	/// The empty signal mask.
	Mask,
	/// The resource limits.
	Limits,
	/// The program's exec.
	Exec,
}

impl Step {
	/// The steps by their number.
	const ALL: [Self; 8] = [
		Self::Dispositions,
		Self::Session,
		Self::Group,
		Self::Dir,
		Self::Fds,
		Self::Mask,
		Self::Limits,
		Self::Exec,
	];

	/// The step numbered `n` (`step as u32`).
	fn from_number(n: u32) -> Self {
		Self::ALL.get(n as usize).copied().unwrap_or(Self::Exec)
	}
}

/// Where a spawn failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Stage {
	/// Before any child: the launcher's start, its block of its signals, or
	/// the clone.
	Launcher,
	/// A step of the child, before the program ran; its exec included.
	Child(Step),
	/// After the program exec'd, the launcher could not unblock its
	/// signals: it ended the program, which may have run, or (`unended`)
	/// could not confirm that the program ended (its kill or its wait was
	/// refused), and reaps it once it exits.
	Ran { unended: Option<c_int> },
	/// The leader of the pty session the spawn was posted to ([`Holder`])
	/// ended before it reported (it was killed): the child it had cloned,
	/// which may have run the program, was ended, or (`unended`) could not
	/// be confirmed ended, and is reaped once it exits.
	Leader { unended: Option<c_int> },
}

/// A spawn that failed: where, the OS error, and the group of its own the
/// child made the foreground of its terminal (0: none, or the launcher's
/// kill of a program of it was refused).
#[derive(Debug)]
pub(super) struct Failure {
	stage:  Stage,
	errno:  c_int,
	handed: c_int,
}

impl Failure {
	/// Where the spawn failed.
	#[cfg(test)]
	pub(super) const fn stage(&self) -> Stage {
		self.stage
	}

	/// The OS error the spawn failed with.
	#[cfg(test)]
	pub(super) const fn errno(&self) -> c_int {
		self.errno
	}

	/// The group the child made, as the leader of a group of its own, its
	/// terminal's foreground group (`tcsetpgrp`) before the spawn failed,
	/// where nothing of that group the launcher may signal can still run:
	/// the child failed before its exec, or the launcher's `SIGKILL` to the
	/// whole group took (whether or not its wait for the program was then
	/// allowed). A kill takes once it reached one member: a member running
	/// under another user id survives it, and loses the terminal. `None`
	/// where it made no handover, joined another group, or the launcher's
	/// kill was refused.
	pub(super) const fn handed(&self) -> Option<c_int> {
		if self.handed > 0 {
			Some(self.handed)
		} else {
			None
		}
	}

	/// Whether the child's `setpgid` was refused with `EPERM` (the group to
	/// join emptied or moved to another session): nothing of the program
	/// ran, and a spawn that leads a group of its own may start it.
	pub(super) const fn refused_join(&self) -> bool {
		matches!(self.stage, Stage::Child(Step::Group)) && self.errno == libc::EPERM
	}
}

impl From<Failure> for io::Error {
	/// The OS error, or for [`Stage::Ran`] an error of that kind carrying
	/// [`Ran`] as its inner error ([`io::Error::get_ref`]): no caller takes
	/// it for a program that did not start (the tests read it with
	/// `program_ran`).
	fn from(failure: Failure) -> Self {
		match failure.stage {
			Stage::Ran { unended } => {
				let kind = Self::from_raw_os_error(failure.errno).kind();
				Self::new(kind, Ran { errno: failure.errno, unended })
			},
			Stage::Leader { unended } => Self::other(LeaderEnded { unended }),
			Stage::Launcher | Stage::Child(_) => Self::from_raw_os_error(failure.errno),
		}
	}
}

/// The error of a spawn that failed after its program exec'd: the program
/// may have run, and must not be started again.
#[derive(Debug)]
pub(super) struct Ran {
	errno:   c_int,
	unended: Option<c_int>,
}

impl fmt::Display for Ran {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		let error = io::Error::from_raw_os_error(self.errno);
		match self.unended {
			None => write!(f, "{error}; its program had started and was ended"),
			Some(pid) => write!(
				f,
				"{error}; its program (pid {pid}) had started, was not confirmed ended (its kill or \
				 its wait was refused) and is reaped once it exits"
			),
		}
	}
}

impl std::error::Error for Ran {}

/// The error of a spawn whose pty session leader ended before it reported
/// ([`Stage::Leader`]): the program may have run, and must not be started
/// again.
#[derive(Debug)]
pub(super) struct LeaderEnded {
	unended: Option<c_int>,
}

impl fmt::Display for LeaderEnded {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str("the leader of its terminal's session ended during the spawn")?;
		match self.unended {
			None => f.write_str("; its program, which may have started, was ended"),
			Some(pid) => write!(
				f,
				"; its program (pid {pid}), which may have started, was not confirmed ended and is \
				 reaped once it exits"
			),
		}
	}
}

impl std::error::Error for LeaderEnded {}

/// Whether `err` failed a spawn after its program exec'd ([`Ran`]): the
/// program may have run, and must not be started again. Only tests ask:
/// this error has no OS error number, and no caller here retries a spawn
/// on such an error.
#[cfg(test)]
pub(super) fn program_ran(err: &io::Error) -> bool {
	err.get_ref().is_some_and(|source| source.is::<Ran>())
}

/// The clone's argument: the child's data and its report, the step that
/// failed and its errno, and the group it made the foreground of its
/// terminal (0: none).
struct ChildArg<'a> {
	child:  &'a Child<'a>,
	step:   AtomicU32,
	errno:  AtomicI32,
	handed: AtomicI32,
}

/// A child's stack: an anonymous mapping whose lowest page is a guard.
struct Stack {
	base: *mut c_void,
	len:  usize,
}

// SAFETY: a mapping its owner, a launcher's thread, alone uses.
unsafe impl Send for Stack {}

impl Stack {
	fn new() -> io::Result<Self> {
		Self::sized(STACK)
	}

	/// A stack of `bytes` above its guard page.
	fn sized(bytes: usize) -> io::Result<Self> {
		// SAFETY: sysconf takes no pointers.
		let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) })
			.ok()
			.filter(|&page| page > 0)
			.unwrap_or(4096);
		let len = bytes + page;
		// SAFETY: a new private anonymous mapping; the result is checked.
		let base = unsafe {
			libc::mmap(
				ptr::null_mut(),
				len,
				libc::PROT_READ | libc::PROT_WRITE,
				libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_STACK,
				-1,
				0,
			)
		};
		if base == libc::MAP_FAILED {
			return Err(io::Error::last_os_error());
		}
		// Unmapped on drop from here on.
		let stack = Self { base, len };
		// SAFETY: the lowest page of the mapping above.
		if unsafe { libc::mprotect(base, page, libc::PROT_NONE) } != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(stack)
	}

	/// Where the child's stack starts: stacks grow down on every
	/// architecture Linux runs this on.
	const fn top(&self) -> *mut c_void {
		self.base.wrapping_byte_add(self.len)
	}
}

impl Drop for Stack {
	fn drop(&mut self) {
		// SAFETY: the mapping `new` made, which no child uses any more: each
		// ran to its exec or exit before its clone returned.
		unsafe { libc::munmap(self.base, self.len) };
	}
}

/// A spawn's outcome, as its launcher reports it.
#[derive(Clone, Copy)]
enum Outcome {
	/// The program runs: its pid.
	Started(c_int),
	/// The spawn failed at `stage` with `errno`; the child made `handed` the
	/// foreground group of its terminal (0: none).
	Failed { stage: Stage, errno: c_int, handed: c_int },
}

/// A spawn handed to a launcher, and its outcome.
#[derive(Clone, Copy)]
struct Job {
	/// The child to start: valid while its poster waits for the outcome.
	child:   *const Child<'static>,
	outcome: Outcome,
	/// The launcher ended with this spawn: it starts no other.
	retired: bool,
}

// SAFETY: the child it points to is read only on the launcher's thread,
// while the thread that posted it waits for the outcome and keeps it alive.
unsafe impl Send for Job {}

impl Job {
	const NONE: Self = Self {
		child:   ptr::null(),
		outcome: Outcome::Failed { stage: Stage::Launcher, errno: 0, handed: 0 },
		retired: false,
	};
}

// A launcher's states: starting, waiting for a spawn, given one, done with
// it, told to end, unable to start (its job holds the errno).
const STARTING: u32 = 0;
const IDLE: u32 = 1;
const POSTED: u32 = 2;
const DONE: u32 = 3;
const EXIT: u32 = 4;
const FAILED: u32 = 5;

/// What a spawning thread and its launcher share: the launcher's state and
/// the spawn in hand.
struct Slot {
	state: AtomicU32,
	job:   UnsafeCell<Job>,
}

// SAFETY: one side at a time touches `job`: the spawning thread while the
// state is `IDLE`, `DONE` or `FAILED`, the launcher while it is `STARTING`
// or `POSTED`; the release store of each state and the acquire load that
// sees it hand it over. The child pointer is read only while its poster
// waits.
unsafe impl Sync for Slot {}

/// A spawning thread's launcher: the thread that clones its children.
struct Launcher {
	slot: Arc<Slot>,
	/// The process that started it: a `fork` copies the slot, not the
	/// thread.
	pid:  u32,
}

impl Launcher {
	/// Start a launcher on a thread of its own, which has what the calling
	/// thread has, and the process's reaper where it has none. Returns once
	/// the launcher blocks the host's signals, or fails with the error of
	/// that block: its start allocates, and nothing after it does.
	fn start() -> io::Result<Self> {
		start_reaper()?;
		let stack = Stack::new()?;
		let slot =
			Arc::new(Slot { state: AtomicU32::new(STARTING), job: UnsafeCell::new(Job::NONE) });
		let theirs = Arc::clone(&slot);
		spawn_blocked("omp-spawn", move || serve(&theirs, &stack))?;
		if wait_for(&slot.state, |state| state != STARTING) == FAILED {
			// SAFETY: `FAILED`: the launcher ended; it touches the job no more.
			let job = unsafe { *slot.job.get() };
			let errno = match job.outcome {
				Outcome::Failed { errno, .. } => errno,
				Outcome::Started(_) => libc::EAGAIN,
			};
			return Err(io::Error::from_raw_os_error(errno));
		}
		Ok(Self { slot, pid: std::process::id() })
	}

	/// Whether this process started it: a `fork`'s copy has no thread.
	fn ours(&self) -> bool {
		self.pid == std::process::id()
	}

	/// Hand `child` to the launcher and wait for the spawn: its result, and
	/// whether the launcher ended with it.
	///
	/// # Safety
	///
	/// As [`spawn`].
	unsafe fn run(&self, child: &Child<'_>) -> (Result<c_int, Failure>, bool) {
		let slot = &*self.slot;
		// SAFETY: `IDLE`: the launcher reads the job only once it is posted.
		unsafe { *slot.job.get() = Job { child: ptr::from_ref(child).cast(), ..Job::NONE } };
		slot.state.store(POSTED, Ordering::Release);
		futex_wake(&slot.state);
		wait_for(&slot.state, |state| state == DONE);
		// SAFETY: `DONE`: the launcher no longer touches the job.
		let job = unsafe { *slot.job.get() };
		slot.state.store(IDLE, Ordering::Relaxed);
		let result = match job.outcome {
			Outcome::Started(pid) => Ok(pid),
			Outcome::Failed { stage, errno, handed } => Err(Failure { stage, errno, handed }),
		};
		(result, job.retired)
	}
}

impl Drop for Launcher {
	fn drop(&mut self) {
		if self.ours() {
			self.slot.state.store(EXIT, Ordering::Release);
			futex_wake(&self.slot.state);
		}
	}
}

thread_local! {
	/// The calling thread's launcher, from its first spawn on.
	static LAUNCHER: Cell<Option<Launcher>> = const { Cell::new(None) };
}

/// The calling thread's launcher, taken out of its slot; a new one where it
/// has none, its launcher ended, or its launcher is a `fork`'s copy.
fn launcher() -> io::Result<Launcher> {
	match LAUNCHER
		.try_with(Cell::take)
		.ok()
		.flatten()
		.filter(Launcher::ours)
	{
		Some(launcher) => Ok(launcher),
		None => Launcher::start(),
	}
}

/// Put `launcher` back as the calling thread's (dropped, and so ended, while
/// the thread's slot is being destroyed).
fn keep(launcher: Launcher) {
	let _ = LAUNCHER.try_with(|slot| slot.set(Some(launcher)));
}

/// Start the calling thread's launcher where it has none, and the process's
/// reaper where it has none. That allocates; the thread's spawns after it do
/// not, until a spawn ends its launcher. [`spawn`] starts one too.
pub(super) fn prepare() -> io::Result<()> {
	keep(launcher()?);
	Ok(())
}

/// Start a child that sets up and execs `child`, on the calling thread's
/// launcher ([`prepare`]); its pid once it exec'd. When a step fails, the
/// child is reaped and the spawn fails with that step's error (`ENOENT`,
/// `EACCES`, `ENOEXEC`, `E2BIG` from the exec; `EPERM` from a refused
/// `setpgid`, …) and that step, a disposition or mask change that a syscall
/// filter refuses included. The calling thread's signal mask does not
/// change.
///
/// Where the launcher cannot block its signals, the spawn fails with that
/// error and does not clone. Where it cannot unblock them after the clone,
/// the program, which exec'd, is killed and reaped, the spawn fails with
/// that error and [`Stage::Ran`], and the launcher ends. Where the kill or
/// the reap is refused, the spawn fails with an error that names the
/// program, and the launcher keeps it: it waits for the program to end and
/// reaps it, or hands it to the reaper where its wait is refused, then ends.
/// A failed clone or step decides the error before a failed unblock.
///
/// Past [`prepare`], neither the calling thread, the launcher nor the child
/// allocates or takes a lock.
///
/// # Safety
///
/// The pointers of `child` are valid C strings and NULL-terminated arrays of
/// them for the call.
pub(super) unsafe fn spawn(child: &Child<'_>) -> Result<c_int, Failure> {
	let launcher = launcher().map_err(|err| Failure {
		stage:  Stage::Launcher,
		errno:  err.raw_os_error().unwrap_or(libc::EAGAIN),
		handed: 0,
	})?;
	// SAFETY: the caller vouches for `child`.
	let (result, retired) = unsafe { launcher.run(child) };
	if !retired {
		keep(launcher);
	}
	result
}

/// A launcher's thread: block the host's signals ([`IDLE_SIGNALS`]), or end
/// with the error of that block; then run each spawn posted to `slot`,
/// cloning on `stack`, until told to end or a spawn left it unable to start
/// another.
fn serve(slot: &Slot, stack: &Stack) {
	let idle: &u64 = &IDLE_SIGNALS;
	// SAFETY: a valid set; no old set wanted.
	if unsafe { sigprocmask(libc::SIG_SETMASK, idle, ptr::null_mut()) } != 0 {
		let errno = errno_now();
		// SAFETY: `STARTING`: the starting thread waits for the state below.
		unsafe {
			(*slot.job.get()).outcome = Outcome::Failed { stage: Stage::Launcher, errno, handed: 0 }
		};
		slot.state.store(FAILED, Ordering::Release);
		futex_wake(&slot.state);
		return;
	}
	slot.state.store(IDLE, Ordering::Release);
	futex_wake(&slot.state);
	while wait_for(&slot.state, |state| state == POSTED || state == EXIT) == POSTED {
		let job = slot.job.get();
		// SAFETY: `POSTED`: the poster waits for `DONE`, its child's pointers
		// valid until then, and touches the job only then.
		let launched = unsafe { launch(&*(*job).child, stack) };
		// SAFETY: as above, before the `DONE` below.
		unsafe {
			(*job).outcome = launched.outcome;
			(*job).retired = launched.retire;
		}
		slot.state.store(DONE, Ordering::Release);
		futex_wake(&slot.state);
		if let Some(pid) = launched.keep {
			own(pid);
		}
		if launched.retire {
			return;
		}
	}
}

/// What one spawn left its launcher: the spawn's outcome, a child it could
/// not reap, and whether the launcher ends (its signals stay blocked, or it
/// keeps a child).
struct Launched {
	outcome: Outcome,
	keep:    Option<c_int>,
	retire:  bool,
}

/// One spawn of `child` on `stack`, on a launcher's thread: block every
/// signal, clone, unblock what the block added.
///
/// # Safety
///
/// Only on a launcher's thread, with `child` as [`spawn`] takes it and
/// `stack` that thread's own.
unsafe fn launch(child: &Child<'_>, stack: &Stack) -> Launched {
	let arg = ChildArg {
		child,
		step: AtomicU32::new(0),
		errno: AtomicI32::new(0),
		handed: AtomicI32::new(0),
	};
	let mut old = 0u64;
	// SAFETY: both sets are valid for the call.
	if unsafe { sigprocmask(libc::SIG_BLOCK, &raw const ALL_SIGNALS, &raw mut old) } != 0 {
		let outcome = Outcome::Failed { stage: Stage::Launcher, errno: errno_now(), handed: 0 };
		return Launched { outcome, keep: None, retire: false };
	}
	// SAFETY: the child runs on `stack`, which nothing else uses (the clone
	// returns only once the child exec'd or exited), and reads `arg`, which
	// outlives it for the same reason; the caller vouches for `child`.
	let pid = unsafe {
		libc::clone(
			entry,
			stack.top(),
			libc::CLONE_VM | libc::CLONE_VFORK | libc::SIGCHLD,
			(&raw const arg).cast_mut().cast(),
		)
	};
	// Read before anything else can change errno; a child that ran may have
	// written the thread's errno too.
	let cloned = if pid < 0 { Err(errno_now()) } else { Ok(pid) };
	// Unblock what the block added: the mask as it was, which nothing else
	// changes on this thread.
	let added = ALL_SIGNALS & !old;
	// SAFETY: a valid set; no old set wanted.
	let unblocked = added == 0
		|| unsafe { sigprocmask(libc::SIG_UNBLOCK, &raw const added, ptr::null_mut()) } == 0;
	let unblock_errno = if unblocked { 0 } else { errno_now() };
	let pid = match cloned {
		Ok(pid) => pid,
		Err(errno) => {
			let outcome = Outcome::Failed { stage: Stage::Launcher, errno, handed: 0 };
			return Launched { outcome, keep: None, retire: !unblocked };
		},
	};
	let errno = arg.errno.load(Ordering::Relaxed);
	if errno != 0 {
		// A step failed and the child exited: nothing of the program ran.
		let stage = Stage::Child(Step::from_number(arg.step.load(Ordering::Relaxed)));
		let keep = reap(pid).is_err().then_some(pid);
		let retire = !unblocked || keep.is_some();
		let handed = arg.handed.load(Ordering::Relaxed);
		return Launched { outcome: Outcome::Failed { stage, errno, handed }, keep, retire };
	}
	if unblocked {
		return Launched { outcome: Outcome::Started(pid), keep: None, retire: false };
	}
	// The program runs, cloned by a launcher whose signals stay blocked: end
	// it, and what it forked meanwhile where it leads a group of its own (a
	// foreground job's group would keep the terminal with nobody to wait
	// for it).
	#[cfg(test)]
	if RAN_WAITS_FOR_A_CHILD.load(Ordering::Relaxed) {
		tests_wait_for_a_child(pid);
	}
	let target = if child.group == Some(0) { -pid } else { pid };
	// SAFETY: a signal to our unreaped child, or the group it leads.
	let killed = unsafe { libc::kill(target, libc::SIGKILL) } == 0;
	let ended = killed && reap(pid).is_ok();
	let unended = (!ended).then_some(pid);
	// The group the child led goes back once the kill reached all of it,
	// also where the wait for the program is refused (the reaper takes it);
	// a program whose kill was refused keeps its group's terminal.
	let handed = if killed {
		arg.handed.load(Ordering::Relaxed)
	} else {
		0
	};
	let outcome = Outcome::Failed { stage: Stage::Ran { unended }, errno: unblock_errno, handed };
	Launched { outcome, keep: unended, retire: true }
}

/// Tests: a launcher waits until a program that exec'd while its signals
/// stayed blocked has a child before it ends it ([`launch`]).
#[cfg(test)]
pub(super) static RAN_WAITS_FOR_A_CHILD: std::sync::atomic::AtomicBool =
	std::sync::atomic::AtomicBool::new(false);

/// Tests: wait, up to ten seconds, until process `pid` has a child
/// (`/proc/<pid>/task/<pid>/children`), so a test can end a job whose
/// program forked.
#[cfg(test)]
pub(super) fn tests_wait_for_a_child(pid: c_int) {
	let children = format!("/proc/{pid}/task/{pid}/children");
	let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
	while std::fs::read_to_string(&children).is_ok_and(|kids| kids.trim().is_empty())
		&& std::time::Instant::now() < until
	{
		thread::sleep(std::time::Duration::from_millis(5));
	}
}

// A pty session leader's state beside the launcher's: it exited (or was
// killed); it takes no post.
const GONE: u32 = 6;

/// Bytes of a pty session leader's stack above its guard page: the fork
/// path's child ([`Holder::fork`]) runs on its copy of it.
const LEAD_STACK: usize = 256 << 10;

/// How long a poster waits for a pty session leader before it sends it
/// `SIGCONT`: a `SIGSTOP` to the leader's group stops the leader too.
const LEAD_PAUSE: Duration = Duration::from_millis(100);

/// A `zpty` command's session ([`Holder::start`]): a process of the host's,
/// its leader, that leads a new session with the pty as its controlling
/// terminal (zsh's zpty child: `setsid`, then `ioctl(TIOCSCTTY, 0)`) and
/// starts each program posted to it, so the program runs in that session:
/// in the leader's process group, which is the terminal's foreground, and
/// with the pty as its `/dev/tty`.
///
/// The leader shares the host's memory, descriptor table and working
/// directory (`CLONE_VM | CLONE_FILES | CLONE_FS`) and the thread-local
/// storage of the thread that clones it, which meanwhile only waits for the
/// leader's exit, in a raw system call that writes no `errno`
/// ([`quiet_waitid`]): it still takes the libc's own signals (glibc's
/// `setuid` waits for every thread to take one). The leader blocks every
/// signal: its handlers are copies of the host's, whose code must not run
/// in it, and a signal to its group (the terminal's `SIGINT`, `SIGTSTP` or
/// `SIGWINCH`, zsh's `SIGHUP` at `zpty -d`) is for its programs. It dies
/// with its thread (`PR_SET_PDEATHSIG`), so with the host. It serves a post
/// as a launcher serves a spawn, with `CLONE_PARENT` too: the child is the
/// host's, so the host waits for it and sees its stops as for any other
/// spawn. The fork path's child ([`Holder::fork`]) is cloned the same way,
/// with memory of its own. The leader makes only system calls, on data
/// prepared before each post.
///
/// Dropped, the holder tells the leader to exit: the kernel then sends
/// `SIGHUP` to the terminal's foreground process group, as at the exit of
/// zsh's zpty child, and the terminal is no process's controlling terminal
/// any more. A leader that ended (it was killed) takes no post:
/// [`Holder::spawn`] and [`Holder::fork`] return `None`.
pub(super) struct Holder {
	held:  Arc<Held>,
	/// Posts one at a time.
	post:  Mutex<()>,
	/// The leader's pid.
	pid:   c_int,
	/// The process that started it: a `fork`'s copy has no leader.
	owner: u32,
}

/// What a holder, its thread and its leader share.
struct Held {
	/// `STARTING`, then `IDLE`, `POSTED` and `DONE` as a launcher's slot,
	/// `EXIT` once the holder is dropped; `FAILED` where the leader could
	/// not lead (the outcome holds the errno), `GONE` once it exited.
	state:   AtomicU32,
	task:    UnsafeCell<Option<Task>>,
	outcome: UnsafeCell<Outcome>,
	/// The pid of the child the leader cloned for the task in hand, written
	/// by the kernel as it creates the child (`CLONE_PARENT_SETTID`), 0
	/// before: a child whose leader was killed before it reported, which
	/// the poster ends and reaps.
	child:   AtomicI32,
	/// The leader's pid, once it leads.
	leader:  AtomicI32,
	/// Held while a signal goes to the leader's pid or group
	/// ([`Holder::unreaped`]); its thread takes it after it marks the
	/// leader `GONE` and before it reaps it, so no signal reaches a number
	/// the kernel gave to another process meanwhile.
	signals: Mutex<()>,
}

// SAFETY: one side at a time touches `task` and `outcome`: the poster while
// the state is `IDLE` or `DONE`, the leader while it is `POSTED`, and the
// leader or its thread before `FAILED`; the release store of each state and
// the acquire load that sees it hand them over. The pointers a task holds
// are read only while its poster waits.
unsafe impl Sync for Held {}
#[allow(
	clippy::non_send_fields_in_send_ty,
	reason = "the task's raw pointers are read only under the handover protocol above"
)]
// SAFETY: as above; the task's pointers are only read, under that protocol.
unsafe impl Send for Held {}

/// A post to a pty session's leader.
#[derive(Clone, Copy)]
enum Task {
	/// Start this child, as a launcher does ([`Holder::spawn`]).
	Spawn(*const Child<'static>),
	/// Fork a child that runs this ([`Holder::fork`]).
	Fork(*const &'static dyn Fn()),
}

impl Holder {
	/// Start the leader of a session on the pty whose slave is `slave` (a
	/// descriptor the caller keeps open until this returns). Fails with the
	/// error of its thread's start, of its clone, or of a step of its own:
	/// `EPERM` from `TIOCSCTTY` where the pty is another session's
	/// controlling terminal.
	pub(super) fn start(slave: c_int) -> io::Result<Self> {
		start_reaper()?;
		let leader_stack = Stack::sized(LEAD_STACK)?;
		let child_stack = Stack::new()?;
		let held = Arc::new(Held {
			state:   AtomicU32::new(STARTING),
			task:    UnsafeCell::new(None),
			outcome: UnsafeCell::new(Outcome::Started(0)),
			child:   AtomicI32::new(0),
			leader:  AtomicI32::new(0),
			signals: Mutex::new(()),
		});
		let theirs = Arc::clone(&held);
		spawn_blocked("omp-pty", move || hold(&theirs, slave, &leader_stack, &child_stack))?;
		match wait_for(&held.state, |state| state != STARTING) {
			IDLE => {},
			FAILED => {
				// SAFETY: `FAILED`: nothing touches the outcome any more.
				let errno = match unsafe { *held.outcome.get() } {
					Outcome::Failed { errno, .. } => errno,
					Outcome::Started(_) => libc::EAGAIN,
				};
				return Err(io::Error::from_raw_os_error(errno));
			},
			_ => return Err(io::Error::from_raw_os_error(libc::ESRCH)),
		}
		let pid = held.leader.load(Ordering::Relaxed);
		Ok(Self { held, post: Mutex::new(()), pid, owner: std::process::id() })
	}

	/// Start `child` in the session, as [`spawn`] does: its pid once it
	/// exec'd, or the failure of a step (the child reaped). `None` where the
	/// leader ended before it took the post: nothing of the child exists.
	///
	/// # Safety
	///
	/// As [`spawn`].
	pub(super) unsafe fn spawn(&self, child: &Child<'_>) -> Option<Result<c_int, Failure>> {
		Some(match self.post(Task::Spawn(ptr::from_ref(child).cast()))? {
			(Outcome::Started(pid), _) => Ok(pid),
			(Outcome::Failed { stage, errno, handed }, pid) => {
				if pid > 0 {
					own(pid);
				}
				Err(Failure { stage, errno, handed })
			},
		})
	}

	/// Fork a child in the session that runs `body` with memory of its own
	/// (a copy of the host's as it is now) and every signal blocked, as a
	/// `fork` of the host's thread would: its pid. `body` has a fork
	/// child's limits (async-signal-safe calls, no allocation) and ends in
	/// `execve` or `_exit`. `None` where the leader ended before it took
	/// the post.
	pub(super) fn fork(&self, body: &dyn Fn()) -> Option<io::Result<c_int>> {
		Some(match self.post(Task::Fork(ptr::from_ref(&body).cast()))? {
			(Outcome::Started(pid), _) => Ok(pid),
			(Outcome::Failed { stage, errno, handed }, _) => {
				Err(io::Error::from(Failure { stage, errno, handed }))
			},
		})
	}

	/// Send `SIGHUP` to the leader's process group (zsh's
	/// `kill(-pid, SIGHUP)` at `zpty -d`): its programs there; the leader
	/// blocks it. Whether it was sent: not once the leader ended.
	pub(super) fn hangup(&self) -> bool {
		// SAFETY: plain syscall, on the unreaped leader's group number.
		self.unreaped(|pid| unsafe { libc::killpg(pid, libc::SIGHUP) })
	}

	/// Run `signal` with the leader's pid while the leader is unreaped (not
	/// `GONE`), so the pid and the group's number are still its own: its
	/// thread reaps it only once `signal` returned. Whether it ran and
	/// returned 0.
	fn unreaped(&self, signal: impl FnOnce(c_int) -> c_int) -> bool {
		let _held = self
			.held
			.signals
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		self.held.state.load(Ordering::Acquire) != GONE && signal(self.pid) == 0
	}

	/// Hand `task` to the leader and wait for its outcome, with the pid of
	/// the child it cloned; `None` where the leader ended before it took the
	/// task or without having cloned a child for it.
	fn post(&self, task: Task) -> Option<(Outcome, c_int)> {
		let _one = self.post.lock().unwrap_or_else(PoisonError::into_inner);
		let held = &*self.held;
		if held.state.load(Ordering::Acquire) != IDLE {
			return None;
		}
		// SAFETY: `IDLE`: the leader reads the task only once it is posted.
		unsafe { *held.task.get() = Some(task) };
		held.child.store(0, Ordering::Relaxed);
		// The leader's thread marks it `GONE` meanwhile where it exited.
		held
			.state
			.compare_exchange(IDLE, POSTED, Ordering::Release, Ordering::Acquire)
			.ok()?;
		futex_wake_all(&held.state);
		loop {
			match held.state.load(Ordering::Acquire) {
				DONE => break,
				GONE => return self.lost(),
				now => {
					if !futex_wait_timed(&held.state, now, LEAD_PAUSE) {
						// A stopped leader serves nothing: go on with it.
						// SAFETY: plain syscall, on the unreaped leader.
						let _ = self.unreaped(|pid| unsafe { libc::kill(pid, libc::SIGCONT) });
					}
				},
			}
		}
		// SAFETY: `DONE`: the leader no longer touches the outcome.
		let outcome = unsafe { *held.outcome.get() };
		let child = held.child.load(Ordering::Acquire);
		let _ = held
			.state
			.compare_exchange(DONE, IDLE, Ordering::Relaxed, Ordering::Relaxed);
		Some((outcome, child))
	}

	/// The leader was killed with a task in hand: end the child it had
	/// cloned (it may have run the program) and reap it, or hand it to the
	/// reaper where the kill or the wait is refused; `None` where it had
	/// cloned none.
	fn lost(&self) -> Option<(Outcome, c_int)> {
		let pid = self.held.child.load(Ordering::Acquire);
		if pid <= 0 {
			return None;
		}
		// SAFETY: a signal to our unreaped child.
		let killed = unsafe { libc::kill(pid, libc::SIGKILL) } == 0;
		let unended = if killed && reap(pid).is_ok() {
			None
		} else {
			hand_off(pid);
			Some(pid)
		};
		let outcome =
			Outcome::Failed { stage: Stage::Leader { unended }, errno: libc::ESRCH, handed: 0 };
		Some((outcome, 0))
	}
}

impl Drop for Holder {
	fn drop(&mut self) {
		if self.owner == std::process::id()
			&& self
				.held
				.state
				.compare_exchange(IDLE, EXIT, Ordering::Release, Ordering::Relaxed)
				.is_ok()
		{
			futex_wake_all(&self.held.state);
		}
	}
}

/// What a pty session's leader reads: what it shares with its holder, the
/// pty's slave, the host's pid, and the stack its spawned children run on.
struct LeadArg<'a> {
	held:  &'a Held,
	slave: c_int,
	host:  c_int,
	stack: &'a Stack,
}

/// A holder's thread: clone the leader on `leader_stack`, wait for its exit
/// without touching `errno`, mark it `GONE`, then reap it. Where the wait
/// is refused (a syscall filter), the leader is marked `GONE` at once and
/// dies as this thread ends (`PR_SET_PDEATHSIG`).
fn hold(held: &Held, slave: c_int, leader_stack: &Stack, child_stack: &Stack) {
	let arg = LeadArg { held, slave, host: std::process::id() as c_int, stack: child_stack };
	// SAFETY: the leader runs on `leader_stack`, which nothing else uses,
	// and reads `arg`; both outlive it, as this thread waits for its exit.
	let pid = unsafe {
		libc::clone(
			lead,
			leader_stack.top(),
			libc::CLONE_VM | libc::CLONE_FS | libc::CLONE_FILES | libc::SIGCHLD,
			(&raw const arg).cast_mut().cast(),
		)
	};
	if pid < 0 {
		let errno = errno_now();
		// SAFETY: `STARTING`, and no leader: the starting thread reads the
		// outcome once it sees `FAILED`.
		unsafe { *held.outcome.get() = Outcome::Failed { stage: Stage::Launcher, errno, handed: 0 } };
		held.state.store(FAILED, Ordering::Release);
		futex_wake_all(&held.state);
		return;
	}
	let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
	// SAFETY: a valid buffer for each call.
	while unsafe { quiet_waitid(pid, info.as_mut_ptr()) } == -(libc::EINTR as isize) {}
	// `FAILED` stays: the starting thread reads it.
	let mut state = held.state.load(Ordering::Acquire);
	while state != FAILED {
		match held
			.state
			.compare_exchange_weak(state, GONE, Ordering::AcqRel, Ordering::Acquire)
		{
			Ok(_) => break,
			Err(now) => state = now,
		}
	}
	futex_wake_all(&held.state);
	// A signal under way to the leader's pid ends before the reap frees it.
	drop(held.signals.lock().unwrap_or_else(PoisonError::into_inner));
	own(pid);
}

/// A pty session's leader (see [`Holder`]): lead, then serve each post until
/// told to exit.
extern "C" fn lead(arg: *mut c_void) -> c_int {
	// SAFETY: the `LeadArg` of `hold`, alive while this process runs.
	let arg = unsafe { &*arg.cast::<LeadArg<'_>>() };
	let held = arg.held;
	// SAFETY: this is the leader `hold` cloned.
	if let Err(errno) = unsafe { take_terminal(arg.slave, arg.host) } {
		// SAFETY: `STARTING`: the starting thread reads the outcome once it
		// sees `FAILED`.
		unsafe { *held.outcome.get() = Outcome::Failed { stage: Stage::Launcher, errno, handed: 0 } };
		held.state.store(FAILED, Ordering::Release);
		futex_wake_all(&held.state);
		// SAFETY: ends the leader without running any code of the host's.
		unsafe { libc::_exit(127) }
	}
	// SAFETY: getpid takes nothing.
	held
		.leader
		.store(unsafe { libc::getpid() }, Ordering::Relaxed);
	held.state.store(IDLE, Ordering::Release);
	futex_wake_all(&held.state);
	while wait_for(&held.state, |state| state == POSTED || state == EXIT) == POSTED {
		// SAFETY: `POSTED`: the poster waits for `DONE`, the task's pointers
		// valid until then, and touches the task and the outcome only then.
		unsafe {
			let outcome = serve_post(*held.task.get(), arg.stack, &held.child);
			*held.outcome.get() = outcome;
		}
		held.state.store(DONE, Ordering::Release);
		futex_wake_all(&held.state);
	}
	// SAFETY: as above.
	unsafe { libc::_exit(0) }
}

/// The leader's own steps: block every signal; die with its thread, and do
/// not start where its parent is no longer the host (the host ended); lead
/// a new session; take the pty as its controlling terminal. The errno of
/// the step that failed.
///
/// # Safety
///
/// Only in the leader.
unsafe fn take_terminal(slave: c_int, host: c_int) -> Result<(), c_int> {
	// SAFETY: system calls on plain data.
	unsafe {
		if sigprocmask(libc::SIG_SETMASK, &raw const ALL_SIGNALS, ptr::null_mut()) != 0 {
			return Err(errno_now());
		}
		if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL as std::ffi::c_ulong) != 0 {
			return Err(errno_now());
		}
		if libc::getppid() != host {
			return Err(libc::ESRCH);
		}
		if libc::setsid() < 0 {
			return Err(errno_now());
		}
		// Argument 0: a terminal that is another session's is refused, not
		// taken from it.
		if libc::ioctl(slave, libc::TIOCSCTTY, 0) < 0 {
			return Err(errno_now());
		}
	}
	Ok(())
}

/// One post in the leader: a child cloned as the host's (`CLONE_PARENT`),
/// its pid written to `child` as the kernel creates it.
///
/// # Safety
///
/// Only in the leader, with a task as [`Holder::post`] hands it.
unsafe fn serve_post(task: Option<Task>, stack: &Stack, child: &AtomicI32) -> Outcome {
	let tid = child.as_ptr();
	match task {
		Some(Task::Spawn(spawned)) => {
			// SAFETY: the poster vouches for the child while it waits.
			let target = unsafe { &*spawned };
			let arg = ChildArg {
				child:  target,
				step:   AtomicU32::new(0),
				errno:  AtomicI32::new(0),
				handed: AtomicI32::new(0),
			};
			// SAFETY: as `launch`'s clone: the child runs on `stack`, which
			// nothing else uses, and reads `arg`; the clone returns only once
			// it exec'd or exited.
			let pid = unsafe {
				libc::clone(
					entry,
					stack.top(),
					libc::CLONE_VM
						| libc::CLONE_VFORK
						| libc::CLONE_PARENT
						| libc::CLONE_PARENT_SETTID
						| libc::SIGCHLD,
					(&raw const arg).cast_mut().cast(),
					tid,
				)
			};
			if pid < 0 {
				return Outcome::Failed { stage: Stage::Launcher, errno: errno_now(), handed: 0 };
			}
			match arg.errno.load(Ordering::Relaxed) {
				0 => Outcome::Started(pid),
				errno => Outcome::Failed {
					stage: Stage::Child(Step::from_number(arg.step.load(Ordering::Relaxed))),
					errno,
					handed: arg.handed.load(Ordering::Relaxed),
				},
			}
		},
		Some(Task::Fork(body)) => {
			// A fork: the child goes on from here, on its copy of this stack.
			// SAFETY: the flags make a process with memory of its own; the
			// pointer argument is valid, the others null.
			let pid = unsafe {
				libc::syscall(
					libc::SYS_clone,
					(libc::CLONE_PARENT | libc::CLONE_PARENT_SETTID | libc::SIGCHLD) as c_long,
					0 as c_long,
					tid,
					0 as c_long,
					0 as c_long,
				)
			};
			if pid == 0 {
				// SAFETY: the child's copy of the poster's body, which ends in
				// `execve` or `_exit`.
				unsafe {
					(*body)();
					libc::_exit(127)
				}
			}
			if pid < 0 {
				Outcome::Failed { stage: Stage::Launcher, errno: errno_now(), handed: 0 }
			} else {
				Outcome::Started(pid as c_int)
			}
		},
		None => Outcome::Failed { stage: Stage::Launcher, errno: libc::EINVAL, handed: 0 },
	}
}

/// `waitid(P_PID, pid, info, WEXITED | WNOWAIT)` as a raw system call,
/// which writes no `errno`: for a pty session leader's thread, whose
/// thread-local storage the leader and its children use. 0 once `pid`
/// exited (left unreaped), else the negated errno.
///
/// # Safety
///
/// `info` is valid for the kernel's write.
#[cfg(target_arch = "x86_64")]
unsafe fn quiet_waitid(pid: c_int, info: *mut libc::siginfo_t) -> isize {
	let ret: isize;
	// SAFETY: the system call writes only `info`; rcx and r11 are clobbered.
	unsafe {
		std::arch::asm!(
			"syscall",
			inlateout("rax") libc::SYS_waitid as isize => ret,
			in("rdi") libc::P_PID as usize,
			in("rsi") pid as usize,
			in("rdx") info,
			in("r10") (libc::WEXITED | libc::WNOWAIT) as usize,
			in("r8") 0usize,
			lateout("rcx") _,
			lateout("r11") _,
			options(nostack),
		);
	}
	ret
}

/// As the `x86_64` one.
///
/// # Safety
///
/// `info` is valid for the kernel's write.
#[cfg(target_arch = "aarch64")]
unsafe fn quiet_waitid(pid: c_int, info: *mut libc::siginfo_t) -> isize {
	let ret: isize;
	// SAFETY: the system call writes only `info`.
	unsafe {
		std::arch::asm!(
			"svc 0",
			in("x8") libc::SYS_waitid as usize,
			inlateout("x0") libc::P_PID as usize => ret,
			in("x1") pid as usize,
			in("x2") info,
			in("x3") (libc::WEXITED | libc::WNOWAIT) as usize,
			in("x4") 0usize,
			options(nostack),
		);
	}
	ret
}

/// Elsewhere through the libc: an interrupted wait writes `errno`, which a
/// child the leader clones meanwhile may read as its own.
///
/// # Safety
///
/// `info` is valid for the kernel's write.
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
unsafe fn quiet_waitid(pid: c_int, info: *mut libc::siginfo_t) -> isize {
	let options = libc::WEXITED | libc::WNOWAIT;
	// SAFETY: a valid buffer; no rusage wanted.
	let rc =
		unsafe { libc::syscall(libc::SYS_waitid, libc::P_PID, pid, info, options, 0 as c_long) };
	if rc < 0 { -(errno_now() as isize) } else { 0 }
}

/// Keep `pid`, a child a spawn left unreaped, until it is reaped: wait for
/// it, and where this thread's wait is refused (a syscall filter), hand it
/// to the reaper, which waits from a thread of its own.
fn own(pid: c_int) {
	if reap(pid).is_err() {
		hand_off(pid);
	}
}

/// Reap `pid`, our child that exited or was sent `SIGKILL`: done once its
/// status is taken, or once it is no child of ours (`ECHILD`: another
/// waiter took it). A wait a signal interrupts waits again; the errno of a
/// wait that failed otherwise, the child then still unreaped.
pub(super) fn reap(pid: c_int) -> Result<(), c_int> {
	loop {
		// SAFETY: no status wanted.
		if unsafe { libc::waitpid(pid, ptr::null_mut(), 0) } >= 0 {
			return Ok(());
		}
		match errno_now() {
			libc::EINTR => {},
			libc::ECHILD => return Ok(()),
			errno => return Err(errno),
		}
	}
}

/// Children launchers could not reap, for the reaper.
static ORPHANS: Mutex<Vec<c_int>> = Mutex::new(Vec::new());

/// Signalled when [`ORPHANS`] gains a child.
static ORPHANED: Condvar = Condvar::new();

/// The process whose reaper runs (`0`: none started): a `fork` copies this,
/// not the thread.
static REAPER: Mutex<u32> = Mutex::new(0);

/// Start the process's reaper where it has none: a thread that waits for the
/// children launchers hand it ([`own`]). It has what the thread that started
/// the process's first launcher had (its syscall filter), so it can wait
/// where a launcher started later, under a filter that refuses its waits,
/// cannot.
fn start_reaper() -> io::Result<()> {
	let mut started = REAPER.lock().unwrap_or_else(PoisonError::into_inner);
	let process = std::process::id();
	if *started != process {
		spawn_blocked("omp-reap", reaper)?;
		*started = process;
	}
	drop(started);
	Ok(())
}

/// Hand `pid`, a child of ours this thread cannot wait for, to the reaper.
fn hand_off(pid: c_int) {
	ORPHANS
		.lock()
		.unwrap_or_else(PoisonError::into_inner)
		.push(pid);
	ORPHANED.notify_one();
}

/// The signals an instruction raises in the thread that runs it (an
/// illegal, a dividing or a trapping instruction, an address it cannot
/// reach, a system call a filter traps). Blocked, such a signal ends the
/// process with its default action, and no handler of the host's runs:
/// Rust's report of a stack overflow, or an embedding runtime's.
const FAULT_SIGNALS: u64 = 1 << (libc::SIGILL - 1)
	| 1 << (libc::SIGTRAP - 1)
	| 1 << (libc::SIGBUS - 1)
	| 1 << (libc::SIGFPE - 1)
	| 1 << (libc::SIGSEGV - 1)
	| 1 << (libc::SIGSYS - 1);

/// Start `f` on a thread of its own named `name`, on [`THREAD_STACK`],
/// with every signal but the libc's own and the fault signals
/// ([`IDLE_SIGNALS`] less [`FAULT_SIGNALS`]) blocked from its first
/// instruction: the calling thread blocks them around the thread's
/// creation, which the new thread inherits, then puts its own mask back
/// exactly (glibc's internal signals included), and a signal that came
/// meanwhile is delivered to it then. The kernel gives a signal sent to the
/// process to a thread that does not block it, so one of these with the
/// host's signals open would run the host's handler on its own time, after
/// the host's thread had acted on what came after the signal (the end of
/// the child that sent it). That block only adds to the caller's mask: a
/// fault signal the caller blocked stays blocked on the new thread, and
/// one it left open stays open (see `crate::sys::thread` for what that
/// gives a host that owns its signals). The launcher then blocks them too
/// ([`serve`]); the reaper keeps them so. Fails with the error of the block
/// or of the start, the caller's mask as it was. A restore that fails ends
/// the process, naming the error: the caller would go on with the host's
/// signals blocked, and a signal sent to the process would wait for
/// another thread (in `obash`, whose engine thread takes them all, none).
pub(super) fn spawn_blocked<F>(name: &str, f: F) -> io::Result<()>
where
	F: FnOnce() + Send + 'static,
{
	let blocked = *IDLE_SIGNALS & !FAULT_SIGNALS;
	let mut old = 0u64;
	// SAFETY: valid sets for the call.
	if unsafe { sigprocmask(libc::SIG_BLOCK, &raw const blocked, &raw mut old) } != 0 {
		return Err(io::Error::from_raw_os_error(errno_now()));
	}
	let spawned = thread::Builder::new()
		.name(name.into())
		.stack_size(THREAD_STACK)
		.spawn(f);
	// SAFETY: `old` is the mask the call above read from this thread.
	if unsafe { sigprocmask(libc::SIG_SETMASK, &raw const old, ptr::null_mut()) } != 0 {
		let err = io::Error::from_raw_os_error(errno_now());
		// Straight to descriptor 2: the process ends next, and output a
		// harness captures (libtest's) would be lost with it.
		let line = format!(
			"omp-shell: the signal mask could not be restored after starting thread {name}: {err}; \
			 the thread would go on with the shell's signals blocked\n"
		);
		// SAFETY: write takes a valid buffer of `line.len()` bytes; abort
		// takes nothing.
		unsafe {
			libc::write(libc::STDERR_FILENO, line.as_ptr().cast(), line.len());
			libc::abort()
		}
	}
	spawned.map(drop)
}

/// The reaper: wait for each child handed to it, asking again after a
/// pause, doubled each time, for one that has not exited or whose wait was
/// refused.
fn reaper() {
	let mut held: Vec<c_int> = Vec::new();
	let mut pause = REAP_PAUSE.0;
	loop {
		let mut orphans = ORPHANS.lock().unwrap_or_else(PoisonError::into_inner);
		if held.is_empty() {
			while orphans.is_empty() {
				orphans = ORPHANED
					.wait(orphans)
					.unwrap_or_else(PoisonError::into_inner);
			}
		} else if orphans.is_empty() {
			orphans = ORPHANED
				.wait_timeout(orphans, pause)
				.unwrap_or_else(PoisonError::into_inner)
				.0;
		}
		if !orphans.is_empty() {
			held.append(&mut orphans);
			pause = REAP_PAUSE.0;
		}
		drop(orphans);
		held.retain(|&pid| !collected(pid));
		pause = (pause * 2).min(REAP_PAUSE.1);
	}
}

/// Whether `pid`, our child, has been reaped now (or is no child of ours);
/// false where it has not exited yet or the wait was refused.
fn collected(pid: c_int) -> bool {
	loop {
		// SAFETY: no status wanted; `WNOHANG` does not wait.
		match unsafe { libc::waitpid(pid, ptr::null_mut(), libc::WNOHANG) } {
			0 => return false,
			rc if rc > 0 => return true,
			_ => match errno_now() {
				libc::EINTR => {},
				libc::ECHILD => return true,
				_ => return false,
			},
		}
	}
}

/// The child: set up and exec; on a failure report its step and errno and
/// exit 127.
extern "C" fn entry(arg: *mut c_void) -> c_int {
	// SAFETY: `arg` is the `ChildArg` of `launch`, alive until the clone
	// returns.
	let arg = unsafe { &*arg.cast::<ChildArg<'_>>() };
	// SAFETY: this is the vfork child of `launch`, which blocked every
	// signal; its caller vouches for the pointers.
	let (step, errno) = unsafe { run(arg.child, &arg.handed) };
	arg.step.store(step as u32, Ordering::Relaxed);
	arg.errno.store(errno, Ordering::Relaxed);
	// SAFETY: ends the child without running any code of the host's.
	unsafe { libc::_exit(127) }
}

/// The child's steps (see the module docs); the step that failed and its
/// errno (`execve` returns only when it failed). A handover of the terminal
/// that took writes the child's group to `handed`, for the launcher to
/// report with a failure after it.
///
/// # Safety
///
/// Only in a vfork child of a thread that blocked every signal.
unsafe fn run(child: &Child<'_>, handed: &AtomicI32) -> (Step, c_int) {
	// SAFETY: system calls on data the caller prepared, none allocating or
	// locking; the C strings and arrays are NUL- and NULL-terminated.
	unsafe {
		for sig in 1..=SIGMAX {
			if sig != libc::SIGKILL && sig != libc::SIGSTOP {
				let ignored = (child.ignored >> (sig - 1)) & 1 != 0;
				let handler = if ignored {
					libc::SIG_IGN
				} else {
					libc::SIG_DFL
				};
				if set_action(sig, handler) != 0 {
					return (Step::Dispositions, errno_now());
				}
			}
		}
		if child.session && libc::setsid() < 0 {
			return (Step::Session, errno_now());
		}
		if let Some(pgid) = child.group
			&& libc::setpgid(0, pgid) < 0
		{
			return (Step::Group, errno_now());
		}
		// Allowed although the group may be in the background: `SIGTTOU` is
		// blocked. Only a handover to a group the child leads is recorded:
		// a group it joined is a live job's, whose terminal stays its own.
		if let Some(tty) = child.tty {
			let group = libc::getpgrp();
			if libc::tcsetpgrp(tty, group) == 0 && child.group == Some(0) {
				handed.store(group, Ordering::Relaxed);
			}
		}
		libc::umask(child.umask);
		if libc::chdir(child.cwd) != 0 {
			return (Step::Dir, errno_now());
		}
		for &(target, source) in child.fds {
			if target == source {
				let flags = libc::fcntl(target, libc::F_GETFD);
				if flags < 0 || libc::fcntl(target, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
					return (Step::Fds, errno_now());
				}
			} else if libc::dup3(source, target, 0) < 0 {
				return (Step::Fds, errno_now());
			}
		}
		for &fd in child.closed {
			libc::syscall(libc::SYS_close, fd);
		}
		if let Some(host) = child.host {
			host.close();
		}
		// Only now may pending signals arrive: they act as on the program.
		let empty = 0u64;
		if sigprocmask(libc::SIG_SETMASK, &raw const empty, std::ptr::null_mut()) != 0 {
			return (Step::Mask, errno_now());
		}
		// Before the limits: a low `RLIMIT_NOFILE` (`ulimit -n 3`) would
		// refuse the open.
		omp_builtins::prefer_oom_kill();
		for (resource, limit) in child.limits {
			if set_limit(*resource, limit) != 0 {
				return (Step::Limits, errno_now());
			}
		}
		if let Some(last) = child.last {
			last();
		}
		#[cfg(test)]
		if FAKE_BUSY_EXEC.load(Ordering::Relaxed) {
			return (Step::Exec, libc::ETXTBSY);
		}
		libc::execve(child.path, child.argv, child.envp);
		(Step::Exec, errno_now())
	}
}

/// `rt_sigaction(sig, handler)` with no flags and an empty mask; glibc's
/// `sigaction` refuses its internal signals. 0, or -1 with errno set.
unsafe fn set_action(sig: c_int, handler: libc::sighandler_t) -> c_long {
	// The kernel's `struct sigaction`: the handler, the flags, `sa_restorer`
	// and the mask (x86-64, 64-bit Arm). Only the handler is set, so an
	// architecture without `sa_restorer` reads the same action from it.
	let action: [usize; 4] = [handler, 0, 0, 0];
	// SAFETY: a valid action, no old action wanted, the kernel's set size.
	unsafe {
		libc::syscall(
			libc::SYS_rt_sigaction,
			sig,
			action.as_ptr(),
			std::ptr::null_mut::<usize>(),
			size_of::<u64>(),
		)
	}
}

/// `rt_sigprocmask` on the kernel's 64-signal set; glibc's `sigprocmask`
/// leaves its internal signals out. 0, or -1 with errno set.
unsafe fn sigprocmask(how: c_int, set: *const u64, old: *mut u64) -> c_long {
	// SAFETY: the caller passes sets valid for the call (or null `old`).
	unsafe { libc::syscall(libc::SYS_rt_sigprocmask, how, set, old, size_of::<u64>()) }
}

// `prlimit64` reads the kernel's `struct rlimit64`, two 64-bit values:
// `libc::rlimit` on the 64-bit targets the child runs on.
const _: () = assert!(size_of::<libc::rlimit>() == 2 * size_of::<u64>());

/// `prlimit64(0, resource, limit, NULL)`: musl's `setrlimit` answers the
/// call's `ENOSYS` (a syscall filter's) with `__synccall`, which takes its
/// threads' lock. 0, or -1 with errno set.
unsafe fn set_limit(resource: Resource, limit: &libc::rlimit) -> c_long {
	// This process.
	let pid: libc::pid_t = 0;
	// SAFETY: a valid limit, no old limit wanted.
	unsafe {
		libc::syscall(
			libc::SYS_prlimit64,
			pid,
			resource,
			std::ptr::from_ref(limit),
			std::ptr::null_mut::<libc::rlimit>(),
		)
	}
}

/// The calling thread's errno. The parent module's `errno` does the same,
/// but this file builds on its own (`tests/vfork_child.rs` includes it),
/// without that module.
fn errno_now() -> c_int {
	// SAFETY: libc's errno location of the calling thread, always valid.
	unsafe { *libc::__errno_location() }
}

/// Sleep while `word` holds `value`, until woken; at once where it holds
/// another.
fn futex_wait(word: &AtomicU32, value: u32) {
	// SAFETY: a private futex on a valid word, without a timeout.
	unsafe {
		libc::syscall(
			libc::SYS_futex,
			word.as_ptr(),
			libc::FUTEX_WAIT | libc::FUTEX_PRIVATE_FLAG,
			value,
			ptr::null::<libc::timespec>(),
		)
	};
}

/// Wake the thread that waits on `word`.
fn futex_wake(word: &AtomicU32) {
	// SAFETY: a private futex on a valid word.
	unsafe {
		libc::syscall(libc::SYS_futex, word.as_ptr(), libc::FUTEX_WAKE | libc::FUTEX_PRIVATE_FLAG, 1)
	};
}

/// Sleep while `word` holds `value`, until woken or `pause` passed: false
/// once it passed.
fn futex_wait_timed(word: &AtomicU32, value: u32, pause: Duration) -> bool {
	let timeout = libc::timespec {
		tv_sec:  pause.as_secs() as libc::time_t,
		tv_nsec: pause.subsec_nanos() as _,
	};
	// SAFETY: a private futex on a valid word, with a valid relative timeout.
	let rc = unsafe {
		libc::syscall(
			libc::SYS_futex,
			word.as_ptr(),
			libc::FUTEX_WAIT | libc::FUTEX_PRIVATE_FLAG,
			value,
			&raw const timeout,
		)
	};
	!(rc < 0 && errno_now() == libc::ETIMEDOUT)
}

/// Wake every thread and process (of the same memory) that waits on `word`.
fn futex_wake_all(word: &AtomicU32) {
	// SAFETY: a private futex on a valid word.
	unsafe {
		libc::syscall(
			libc::SYS_futex,
			word.as_ptr(),
			libc::FUTEX_WAKE | libc::FUTEX_PRIVATE_FLAG,
			c_int::MAX,
		)
	};
}

/// Wait until `word` holds a value `done` takes; that value.
fn wait_for(word: &AtomicU32, done: impl Fn(u32) -> bool) -> u32 {
	loop {
		let now = word.load(Ordering::Acquire);
		if done(now) {
			return now;
		}
		futex_wait(word, now);
	}
}
