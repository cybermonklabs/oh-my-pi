//! Whether a process and those below it have reached their waits: every
//! thread blocked at one moment, and an obash blocked in the call its
//! engine waits in ([`super::wait_blocked`]).

#[cfg(target_os = "linux")]
use std::fs;
use std::time::Duration;

use super::children;

/// The pause between the two looks of [`super::wait_blocked`] and
/// [`super::wait_until_it_waits`]. Short, so that a command that polls (a
/// loop around `/bin/sleep 0.01`, whose shell wakes every 10 ms) is found
/// still between two of its wakes. Where no context switch is counted
/// (gVisor) one look ends the wait ([`Looks::take`]).
pub(super) const LOOK_GAP: Duration = Duration::from_millis(3);

/// The pause after a look that found a thread running.
pub(super) const RUN_PAUSE: Duration = Duration::from_millis(5);

/// One thread or process found not yet at its wait: its id, what was seen
/// (its state, or why its wait is not proven), and its name.
pub type Running = (i32, String, String);

/// Looks in a row at a process, each one telling whether it and the one
/// before make a still moment ([`Looks::take`]).
#[derive(Default)]
pub(super) struct Looks {
	/// The last look, when it found nothing running: each still thread's id
	/// with its count of context switches, and when that look ended.
	last:   Option<(Vec<(i32, u64)>, u64)>,
	/// A process held to obash's park whatever program it runs
	/// ([`super::wait_parked`]).
	parked: Option<i32>,
}

impl Looks {
	/// Looks that also hold process `pid` to obash's park.
	pub(super) const fn parked(pid: i32) -> Self {
		Self { last: None, parked: Some(pid) }
	}

	/// One look at `pid`, and below it with `below`: the threads found not
	/// at their waits, and, where none is and the last look found the same
	/// threads still with the same counts, the still moment the two looks
	/// prove, from the end of the last look to the start of this one, in
	/// `CLOCK_MONOTONIC` nanoseconds ([`now`]). No thread switched between
	/// its reads in the two looks, so every thread was blocked all through
	/// that span ([`look_itself`]).
	///
	/// Where no context switch is counted ([`uncounted`]: gVisor), a look
	/// that finds every thread blocked is the wait's end, and its span is
	/// the look itself, from its start to its end: each thread was blocked
	/// at its own read, and nothing more can be read there. gVisor counts a
	/// thread's `sched_yield` calls alone, so a second look would miss every
	/// other run between the two and require only the same threads with the
	/// same yields: no proof the wait needs, and one a tree that polls
	/// breaks. A shell that forks `/bin/sleep 0.01` in a loop has a new
	/// thread each 10 ms or so, and two looks of gVisor's `/proc` (each read
	/// a round trip into its kernel) with [`LOOK_GAP`] between can take
	/// longer than that. Each look then found another `sleep`, and the wait
	/// ran out at its bound with nothing running (`process_signals`' INT
	/// test as root under gVisor, Job
	/// builds/infra-psigint-r13-gvisor-root-p9q4n).
	pub(super) fn take(&mut self, pid: i32, below: bool) -> (Option<(u64, u64)>, Vec<Running>) {
		let (mut running, mut still) = (Vec::new(), Vec::new());
		let start = now();
		if below {
			look_below(pid, self.parked, &mut running, &mut still);
		} else {
			look_itself(pid, self.parked == Some(pid), &mut running, &mut still);
		}
		let end = now();
		still.sort_unstable();
		if !running.is_empty() {
			self.last = None;
			return (None, running);
		}
		if uncounted() {
			return (Some((start, end)), running);
		}
		let window = match &self.last {
			Some((seen, ended)) if *seen == still => Some((*ended, start)),
			_ => None,
		};
		self.last = Some((still, end));
		(window, running)
	}
}

/// Now on `CLOCK_MONOTONIC`, in nanoseconds: one clock for every process
/// of the machine, so a test's child can log its own times on it.
#[must_use]
pub fn now() -> u64 {
	let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
	// SAFETY: `t` is a valid timespec for the call to fill.
	unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut t) };
	u64::try_from(t.tv_sec).unwrap_or(0) * 1_000_000_000 + u64::try_from(t.tv_nsec).unwrap_or(0)
}

/// One look at `pid` and the processes below it ([`look_itself`]), each
/// obash, and `parked`, held to obash's park; one gone is none.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn look_below(
	pid: i32,
	parked: Option<i32>,
	running: &mut Vec<Running>,
	still: &mut Vec<(i32, u64)>,
) {
	if look_itself(pid, parked == Some(pid), running, still) {
		for kid in children(pid) {
			look_below(kid, parked, running, still);
		}
	}
}

/// One look at `pid`: into `running` each thread of it that is running or
/// in an uninterruptible wait (state `R` or `D` in
/// `/proc/PID/task/TID/stat`), or whose count of context switches
/// (`voluntary_ctxt_switches` and `nonvoluntary_ctxt_switches` of its
/// `status`, read before and after its state) moved meanwhile; into
/// `still` each other thread's id with that count. Whether `pid` is there
/// at all.
///
/// A thread can block again only by being switched out, which raises its
/// count; one woken but not yet run reads `R`. So a thread found blocked
/// with the same count in two looks did not run between its reads in them.
///
/// An obash, and `park` (a process held to obash's park), counts as
/// parked only once its first thread, which runs its engine, is blocked in
/// the `poll` its engine parks in (`sys::park`'s `Parker::park`, on an
/// eventfd and a pidfd per awaited program) ([`parked`]), read between the
/// thread's two counts of context switches: a thread still in two looks
/// was in that call all through them. That excludes the launcher window:
/// before a program's wait begins (`wait_starts`, `bash/vm/command.rs`),
/// that thread waits on a futex in `Launcher::run` while the launcher
/// thread finishes the spawn, which two still looks cannot tell from the
/// wait. It proves the wait itself only because a spawn's future is ready
/// at once (`process::host`'s `NativeHost::spawn`, `Started::Done`), so the
/// engine goes from that futex to `wait_starts` with no park between: the
/// engine parks in the same `poll` for any blocked step, also a spawn the
/// kernel refused as busy (`ETXTBSY`), which waits on a timer before its
/// next try with no process started yet ([`super::wait_blocked`]). A
/// stopped obash is parked. Where no thread's system call can be read
/// (gVisor has no `/proc/PID/task/TID/syscall`), only each thread's state
/// at its read holds ([`Looks::take`] ends at one look there).
#[cfg(target_os = "linux")]
fn look_itself(
	pid: i32,
	park: bool,
	running: &mut Vec<Running>,
	still: &mut Vec<(i32, u64)>,
) -> bool {
	let Ok(tasks) = fs::read_dir(format!("/proc/{pid}/task")) else {
		return false;
	};
	let held = park || is_obash(pid);
	for task in tasks.flatten() {
		let tid = task
			.file_name()
			.to_str()
			.and_then(|t| t.parse().ok())
			.unwrap_or(pid);
		// A thread may have ended meanwhile.
		let Some(before) = switches(&task.path()) else {
			continue;
		};
		let call = (held && tid == pid).then(|| parked(pid));
		let Ok(stat) = fs::read_to_string(task.path().join("stat")) else {
			continue;
		};
		let Some(after) = switches(&task.path()) else {
			continue;
		};
		let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
			continue;
		};
		let state = stat[close + 1..].split_whitespace().next().unwrap_or("");
		let name = &stat[open + 1..close];
		if matches!(state, "R" | "D") {
			running.push((tid, state.to_owned(), name.to_owned()));
		} else if before != after {
			running.push((tid, format!("{state}, switched"), name.to_owned()));
		} else if let Some(Err(seen)) = call
			&& !matches!(state, "T" | "t" | "Z" | "X")
		{
			running.push((tid, seen, name.to_owned()));
		} else {
			still.push((tid, before));
		}
	}
	true
}

/// Whether the first thread of `pid` is blocked in the `poll` obash's
/// engine parks in: `Err` with what it is in instead. `/proc/PID/task/PID/
/// syscall` reads `running`, `-1` and two addresses (blocked outside a
/// system call), or the call's number, its six arguments and two
/// addresses. Absent (gVisor): `Ok`, nothing to prove it by. The file is
/// read with ptrace's attach permission, which a test has for the
/// processes it started (Yama's `ptrace_scope` 1 lets an ancestor in); a
/// refusal is an `Err`, so the wait fails at its bound and names it.
#[cfg(target_os = "linux")]
fn parked(pid: i32) -> Result<(), String> {
	let line = match fs::read_to_string(format!("/proc/{pid}/task/{pid}/syscall")) {
		Ok(line) => line,
		Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
		Err(e) => return Err(format!("its system call unreadable: {e}")),
	};
	let first = line.split_whitespace().next().unwrap_or("");
	match first.parse::<libc::c_long>() {
		Ok(nr) if POLLS.contains(&nr) => Ok(()),
		Ok(-1) => Err("blocked outside a system call, not in obash's park (poll)".to_owned()),
		Ok(nr) => Err(format!("in system call {nr}, not in obash's park (poll)")),
		Err(_) => Err(format!("{}, not in obash's park (poll)", line.trim())),
	}
}

/// The system calls obash's engine parks in: `poll` (glibc's `poll` on
/// x86-64), and `ppoll` (its `poll` where the kernel has no `poll`).
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const POLLS: [libc::c_long; 2] = [libc::SYS_poll, libc::SYS_ppoll];
/// The system call obash's engine parks in: `ppoll` (glibc's `poll` where
/// the kernel has no `poll`).
#[cfg(all(target_os = "linux", not(target_arch = "x86_64")))]
const POLLS: [libc::c_long; 1] = [libc::SYS_ppoll];

/// Whether `pid` runs the obash under test ([`super::obash`]).
#[cfg(target_os = "linux")]
fn is_obash(pid: i32) -> bool {
	static OBASH: std::sync::LazyLock<Option<std::path::PathBuf>> =
		std::sync::LazyLock::new(|| fs::canonicalize(super::obash()).ok());
	OBASH
		.as_deref()
		.is_some_and(|obash| super::program_path(pid).is_some_and(|p| p == obash))
}

/// A thread's context switches so far, voluntary and not
/// (`/proc/PID/task/TID/status`); `None` once it has gone.
#[cfg(target_os = "linux")]
fn switches(task: &std::path::Path) -> Option<u64> {
	let status = fs::read_to_string(task.join("status")).ok()?;
	let mut sum = 0u64;
	for line in status.lines() {
		if let Some(n) = line
			.strip_prefix("voluntary_ctxt_switches:")
			.or_else(|| line.strip_prefix("nonvoluntary_ctxt_switches:"))
		{
			sum += n.trim().parse::<u64>().ok()?;
		}
	}
	Some(sum)
}

/// One look at `pid` ([`task_counts`], read twice): into `running` its
/// running thread count and its name if a thread of it runs or its context
/// switches moved between the two reads, else into `still` its pid with its
/// context switches. Whether it is there at all.
///
/// macOS has no reading of the call a thread waits in: `proc_threadinfo`
/// (`PROC_PIDTHREADINFO`) gives a thread's run state, flags and times, no
/// wait channel and no system call, so `park` holds nothing here and the
/// two looks are all. And `pti_csw` is no atomic reading: XNU's
/// `fill_taskprocinfo` (`osfmk/kern/bsd_kern.c`) sums the threads' counts
/// one thread at a time, so a thread can switch between the sum's reads.
/// obash spawns on its engine thread there (its launcher thread is Linux's:
/// `sys/spawn/unix.rs` declares `mod vfork` for Linux only), so no handoff
/// precedes its wait for a program.
#[cfg(target_os = "macos")]
fn look_itself(
	pid: i32,
	_park: bool,
	running: &mut Vec<Running>,
	still: &mut Vec<(i32, u64)>,
) -> bool {
	let (Some((n1, before)), Some((n2, after))) = (task_counts(pid), task_counts(pid)) else {
		return false;
	};
	if n1 > 0 || n2 > 0 || before != after {
		let name = super::bsd_info(pid).map_or_else(String::new, |info| super::comm(&info));
		running.push((pid, format!("{} running", n1.max(n2)), name));
	} else {
		still.push((pid, before));
	}
	true
}

/// `pid`'s task counts (`proc_pidinfo`'s `PROC_PIDTASKINFO`): the threads
/// running now (`pti_numrunning`) and the context switches so far
/// (`pti_csw`); `None` where that cannot be read: a process that has gone,
/// a zombie whose task is gone, and anything else that refuses the read.
#[cfg(target_os = "macos")]
pub(super) fn task_counts(pid: i32) -> Option<(i32, u64)> {
	let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::zeroed();
	let want = libc::c_int::try_from(std::mem::size_of::<libc::proc_taskinfo>()).unwrap_or(0);
	// SAFETY: `info` has room for one `proc_taskinfo`.
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, info.as_mut_ptr().cast(), want) };
	// SAFETY: proc_pidinfo filled it when it returned its size.
	let info = (got == want).then(|| unsafe { info.assume_init() })?;
	Some((info.pti_numrunning, u64::try_from(info.pti_csw).unwrap_or(0)))
}

/// Whether this system counts no thread's context switches
/// ([`switches_absent`], probed once per test process): gVisor. A look's
/// counts prove nothing there ([`Looks::take`]).
fn uncounted() -> bool {
	static UNCOUNTED: std::sync::LazyLock<bool> =
		std::sync::LazyLock::new(|| switches_absent().is_some());
	*UNCOUNTED
}

/// Where a thread's context switches are not counted, the `ABSENT:` line a
/// test prints that proves its stillness by them; `None` where they are.
/// A new thread sleeps a millisecond and reads its own
/// `voluntary_ctxt_switches` (`/proc/thread-self/status`): Linux counts the
/// sleep's switch; gVisor counts only `sched_yield` (`Task.Yield`, the
/// only writer of `yieldCount`, `pkg/sentry/kernel/task_run.go:431-433`,
/// read as `VoluntarySwitches`, `task_sched.go:186`) and prints
/// `nonvoluntary_ctxt_switches` as 0 (`pkg/sentry/fsimpl/proc/
/// task_files.go:1114-1117`, release-20261116.0). macOS's `pti_csw`
/// counts every switch: `None`.
///
/// # Panics
///
/// When the count cannot be read: the probe proves nothing then.
#[must_use]
pub fn switches_absent() -> Option<String> {
	if cfg!(target_os = "macos") {
		return None;
	}
	let count = std::thread::spawn(|| {
		std::thread::sleep(Duration::from_millis(1));
		let status = std::fs::read_to_string("/proc/thread-self/status")
			.expect("read /proc/thread-self/status");
		status
			.lines()
			.find_map(|line| line.strip_prefix("voluntary_ctxt_switches:"))
			.and_then(|n| n.trim().parse::<u64>().ok())
			.expect("a voluntary_ctxt_switches line in /proc/thread-self/status")
	})
	.join()
	.expect("the probe's thread");
	(count == 0).then(|| {
		format!(
			"ABSENT: voluntary_ctxt_switches: {count} after a 1 ms sleep (/proc/thread-self/status)"
		)
	})
}

/// Where no thread's system call can be read, the `ABSENT:` line a test
/// prints that proves a wait by it; `None` where one can be. gVisor has no
/// `syscall` file among a task's (`pkg/sentry/fsimpl/proc/task.go:75-103`,
/// release-20261116.0).
///
/// # Panics
///
/// When the file is there but cannot be read: the probe proves nothing then.
#[cfg(target_os = "linux")]
#[must_use]
pub fn calls_absent() -> Option<String> {
	match std::fs::read_to_string("/proc/thread-self/syscall") {
		Ok(_) => None,
		Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
			Some(format!("ABSENT: /proc/thread-self/syscall: {e}"))
		},
		Err(e) => panic!("read /proc/thread-self/syscall: {e}"),
	}
}
