//! A builtin reading input that never runs out and never waits
//! (`/dev/zero`), in the shapes of a memory runaway of a long-running
//! shell: the read gives the turn back, so `read -t` ends at its deadline
//! and a cancel ends the read; NULs hold no memory; and a read that keeps
//! its input fails at `EngineConfig::input_limit` (256 MiB) instead of
//! growing.
//!
//! Each run is on a thread and runtime of its own, and the test waits for
//! it at most a bound of its own. A read that never yields never lets its
//! runtime check a timer, so a bound inside that runtime could not fire:
//! the test's own thread holds it. A run past the bound keeps its thread;
//! the test fails and its process (one per test under nextest) ends it.

#![allow(
	clippy::disallowed_methods,
	reason = "test fixtures and /proc reads, not command input the shell holds"
)]

use std::{
	sync::{
		Arc, Mutex, PoisonError,
		atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
	},
	time::Instant,
};

use super::*;
use crate::cancel::AbortReason;

/// The longest a run here may take unless it says otherwise.
pub(super) const BOUND: Duration = Duration::from_secs(60);

/// What a bounded run gave: its result, its output (stdout and stderr) and
/// how long it took.
pub(super) struct Ran {
	pub(super) output:  String,
	pub(super) elapsed: Duration,
}

/// Run `command` in `cwd`, stopped by `cancel`, and wait for it at most
/// `bound`. `None` when it did not report by then.
pub(super) fn run_within(
	command: &str,
	cwd: Option<&std::path::Path>,
	cancel: CancelToken,
	bound: Duration,
) -> Option<Ran> {
	let _guard = shell_test_lock().blocking_lock();
	let (tx, rx) = std::sync::mpsc::channel();
	let command = command.to_owned();
	let cwd = cwd.map(|path| path.to_string_lossy().into_owned());
	let started = Instant::now();
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(2)
			.enable_all()
			.build()
			.expect("runtime");
		let output = runtime.block_on(async move {
			let (chunks, output) = flume::unbounded::<String>();
			let options = ShellExecuteOptions { command, cwd, ..Default::default() };
			execute_shell(options, Some(chunks), cancel)
				.await
				.expect("execute_shell");
			let mut text = String::new();
			while let Ok(chunk) = output.recv_async().await {
				text.push_str(&chunk);
			}
			text
		});
		let _ = tx.send(output);
	});
	rx.recv_timeout(bound)
		.ok()
		.map(|output| Ran { output, elapsed: started.elapsed() })
}

/// [`run_within`] [`BOUND`]; panics when the run did not report by then.
pub(super) fn run_bounded(
	command: &str,
	cwd: Option<&std::path::Path>,
	cancel: CancelToken,
) -> Ran {
	run_within(command, cwd, cancel, BOUND)
		.unwrap_or_else(|| panic!("{command}: the run did not end within {BOUND:?}"))
}

/// A token aborted `delay` from now, as the bash tool's cancel aborts a
/// run.
pub(super) fn aborted_after(delay: Duration) -> CancelToken {
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	std::thread::spawn(move || {
		std::thread::sleep(delay);
		abort.abort(AbortReason::User);
	});
	token
}

/// The CPU time this process used, user and system.
fn cpu_time() -> Duration {
	// SAFETY: an all-zero `rusage` is a valid value of the plain C struct.
	let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
	// SAFETY: `usage` is a valid, writable `rusage` for the call.
	let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, &raw mut usage) };
	assert_eq!(rc, 0, "UNKNOWN: getrusage failed");
	let time = |t: libc::timeval| {
		Duration::from_secs(u64::try_from(t.tv_sec).unwrap_or(0))
			+ Duration::from_micros(u64::try_from(t.tv_usec).unwrap_or(0))
	};
	time(usage.ru_utime) + time(usage.ru_stime)
}

/// The CPU time this thread used.
fn thread_cpu_time() -> Duration {
	// SAFETY: an all-zero `timespec` is a valid value of the plain C struct.
	let mut now: libc::timespec = unsafe { std::mem::zeroed() };
	// SAFETY: `now` is a valid, writable `timespec` for the call.
	let rc = unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &raw mut now) };
	assert_eq!(rc, 0, "UNKNOWN: clock_gettime failed");
	Duration::from_secs(u64::try_from(now.tv_sec).unwrap_or(0))
		+ Duration::from_nanos(u64::try_from(now.tv_nsec).unwrap_or(0))
}

/// The CPU time this process uses in the next 2 s: a read that goes on
/// after its run reported keeps a worker thread busy, as in the incident.
pub(super) fn cpu_in_next_2s() -> Duration {
	let before = cpu_time();
	std::thread::sleep(Duration::from_secs(2));
	cpu_time().saturating_sub(before)
}

/// Reset the peak resident set to the current one (`clear_refs` 5).
fn reset_peak() {
	fs::write("/proc/self/clear_refs", "5").expect("UNKNOWN: cannot reset the peak resident set");
}

/// A field of `/proc/self/status` given in kB, in bytes.
fn status_bytes(field: &str) -> usize {
	let status = fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
	let line = status
		.lines()
		.find(|line| line.starts_with(field))
		.unwrap_or_else(|| panic!("UNKNOWN: /proc/self/status has no {field} line"));
	line[field.len()..]
		.trim()
		.trim_end_matches(" kB")
		.parse::<usize>()
		.unwrap_or_else(|_| panic!("{field} in kB"))
		* 1024
}

/// The peak resident set of this process, in bytes (`VmHWM`).
fn peak_rss() -> usize {
	status_bytes("VmHWM:")
}

/// The anonymous resident memory of this process, in bytes (`RssAnon`):
/// what a read keeps, without the pages of the binary's code.
fn anon_rss() -> usize {
	status_bytes("RssAnon:")
}

/// The loop of the incident, verbatim: it waits for a
/// process the shell did not start, so `wait` fails at once and `read -t 20`
/// of `/dev/zero` is what paces the loop.
const WAIT_LOOP: &str = "while kill -0 $PID 2>/dev/null; do wait $PID 2>/dev/null || read -t 20 < \
                         /dev/zero 2>/dev/null || true; done";

/// The most a row's peak may grow after [`warm_up`]. In Bazel's build it
/// grew less than 1 MiB there (30 to 33 MiB without the warm-up), and a
/// `read` that kept its NULs grew it 18 MiB by 30 s of [`WAIT_LOOP`].
const FLAT: usize = 8 << 20;

/// Run the engine once in this process, in the shape of [`WAIT_LOOP`]
/// (one turn of it with a 0.5 s `read -t`), before a row takes its peak.
/// The peak resident set counts the pages of the test binary's code that a
/// process's first run of the engine brings in: 22 MiB in a cargo test
/// build, and 28 MiB in the first 0.5 s and 31 MiB in all in Bazel's, whose
/// text is 149 MiB. The rows' anonymous memory grew less than 1 MiB. The
/// turn echoes from inside the loop's body, so a loop that never ran its
/// body fails here.
fn warm_up() {
	let ran = run_bounded(
		"n=0; while [ $n = 0 ] && kill -0 $$ 2>/dev/null; do wait $$ 2>/dev/null || read -t 0.5 < \
		 /dev/zero 2>/dev/null || true; s=$?; n=1; echo \"warm turn status=$s\"; done",
		None,
		CancelToken::default(),
	);
	assert_eq!(ran.output, "warm turn status=0\n", "the first run of the engine ran one turn");
}

/// A `sleep 45` this test starts, so it is not a child of the shell and
/// `wait $PID` fails at once, as in the incident. A reaper thread reaps it, so
/// `kill -0` stops seeing it when it exits (a zombie would still answer),
/// and records when that was. The reaper waits for the exit without
/// reaping (`WNOWAIT`), then records and reaps under the lock that `drop`
/// takes, so `drop` never signals a reaped child, whose process ID may be
/// another process's by then. The wait blocks: a reaper that polled used
/// CPU in the 2 s that [`brief_wait_loop_cancel`] requires to be idle.
struct Sleeper {
	pid:       u32,
	child:     Arc<Mutex<std::process::Child>>,
	exited_ms: Arc<AtomicU64>,
}

impl Sleeper {
	fn start(started: Instant) -> Self {
		let child = std::process::Command::new("sleep")
			.arg("45")
			.spawn()
			.expect("spawn sleep 45");
		let pid = child.id();
		let child = Arc::new(Mutex::new(child));
		let exited_ms = Arc::new(AtomicU64::new(0));
		let (reap, mark) = (Arc::clone(&child), Arc::clone(&exited_ms));
		std::thread::spawn(move || {
			// SAFETY: an all-zero `siginfo_t` is a valid value of the plain C
			// struct.
			let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
			loop {
				// SAFETY: waitid(2) of this test's child into `info`, a valid,
				// writable `siginfo_t`; `WNOWAIT` leaves the child unreaped.
				let rc = unsafe {
					libc::waitid(libc::P_PID, pid, &raw mut info, libc::WEXITED | libc::WNOWAIT)
				};
				if rc == 0 || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
				{
					break;
				}
			}
			let mut child = reap.lock().unwrap_or_else(PoisonError::into_inner);
			let ms = u64::try_from(started.elapsed().as_millis())
				.unwrap_or(u64::MAX)
				.max(1);
			mark.store(ms, Ordering::Release);
			let _ = child.wait();
		});
		Self { pid, child, exited_ms }
	}

	/// When the sleep exited, from the test's start; `None` while it runs.
	fn exited_at(&self) -> Option<Duration> {
		match self.exited_ms.load(Ordering::Acquire) {
			0 => None,
			ms => Some(Duration::from_millis(ms)),
		}
	}
}

impl Drop for Sleeper {
	fn drop(&mut self) {
		let mut child = self.child.lock().unwrap_or_else(PoisonError::into_inner);
		// Under the lock the reaper has not reaped the child unless it
		// recorded the exit.
		if self.exited_at().is_none() {
			let _ = child.kill();
			let _ = child.wait();
		}
	}
}

/// The incident's loop around a live `sleep 45`, with no cancel: each
/// `read -t 20` of `/dev/zero` ends at its deadline, so the loop ends
/// within one deadline of the sleep's exit, and memory stays flat. Before,
/// the read never yielded, so its deadline was never looked at: the loop
/// never ended and the read kept every byte (97 MiB in 30 s on the
/// release line). A watchdog cancels the run at 75 s. The peak is taken
/// after a first run of the engine ([`warm_up`]). The peak is the
/// process's, so the test runs in a process of its own.
#[test]
fn brief_wait_loop() {
	const STOP: Duration = Duration::from_secs(75);
	const MARKER: &str = "PI_SHELL_TEST_BRIEF_WAIT_LOOP";
	if std::env::var_os(MARKER).is_none() {
		in_own_process("shell::tests::read_runaway::brief_wait_loop", MARKER);
		return;
	}
	warm_up();
	reset_peak();
	let before = peak_rss();
	let started = Instant::now();
	let sleeper = Sleeper::start(started);
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	let done = Arc::new(AtomicBool::new(false));
	let at30 = Arc::new(AtomicUsize::new(usize::MAX));
	let watchdog = {
		let (done, at30) = (Arc::clone(&done), Arc::clone(&at30));
		std::thread::spawn(move || {
			while !done.load(Ordering::Acquire) {
				let t = started.elapsed();
				if t >= Duration::from_secs(30) && at30.load(Ordering::Acquire) == usize::MAX {
					at30.store(peak_rss().saturating_sub(before), Ordering::Release);
				}
				if t >= STOP {
					abort.abort(AbortReason::User);
					return;
				}
				std::thread::sleep(Duration::from_millis(20));
			}
		})
	};
	let command = format!("PID={}\n{WAIT_LOOP}\necho \"loop ended status=$?\"", sleeper.pid);
	let ran = run_within(&command, None, token, STOP + Duration::from_secs(10));
	let elapsed = started.elapsed();
	done.store(true, Ordering::Release);
	watchdog.join().expect("watchdog");
	let grew = peak_rss().saturating_sub(before);
	let grew_at_30s = at30.load(Ordering::Acquire);
	let output = ran.map(|r| r.output);
	let report = format!(
		"ended at {elapsed:?}, the sleep exited at {:?}, the peak grew {} KiB by 30 s and {} KiB in \
		 all, output {output:?}",
		sleeper.exited_at(),
		if grew_at_30s == usize::MAX {
			"?".to_owned()
		} else {
			(grew_at_30s >> 10).to_string()
		},
		grew >> 10,
	);
	assert!(
		output
			.as_deref()
			.is_some_and(|o| o.contains("loop ended status=0")),
		"the loop did not end; {report}"
	);
	let exited = sleeper.exited_at().expect("the sleep exited");
	// The loop ran while the sleep lived.
	assert!(elapsed >= exited, "the loop ended before the sleep exited; {report}");
	assert!(
		elapsed <= exited + Duration::from_secs(21),
		"the loop ended more than one read deadline after the sleep exited; {report}"
	);
	assert!(grew_at_30s < FLAT, "the peak grew more than {} MiB by 30 s; {report}", FLAT >> 20);
	assert!(grew < FLAT, "the peak grew more than {} MiB; {report}", FLAT >> 20);
}

/// The incident's loop around a live `sleep 45`, cancelled 15 s in, during
/// its first `read -t 20`: the run reports within 1 s of the cancel, the
/// script goes no further, the process is idle after, and memory stays
/// flat. Before, the cancel never reached the read: the run reported at
/// the 2 s cancel grace, and the read went on using a CPU. The peak is
/// taken after a first run of the engine ([`warm_up`]). The anonymous
/// memory is read at the cancel: a read that keeps its input holds what it
/// read of `/dev/zero` there. In Bazel's build such a read kept 3216 KiB
/// by a 10 s cancel in one run and 40472 KiB (19.8 times `KEPT`) by this
/// 15 s cancel in another; a cargo test build kept 15048 KiB by 10 s. The
/// loop itself added less than 1 MiB. The CPU time and the memory are the
/// process's, so the test runs in a process of its own.
#[test]
fn brief_wait_loop_cancel() {
	const CANCEL_AT: Duration = Duration::from_secs(15);
	/// The most the anonymous memory may grow by the cancel.
	const KEPT: usize = 2 << 20;
	const MARKER: &str = "PI_SHELL_TEST_BRIEF_WAIT_LOOP_CANCEL";
	if std::env::var_os(MARKER).is_none() {
		in_own_process("shell::tests::read_runaway::brief_wait_loop_cancel", MARKER);
		return;
	}
	warm_up();
	reset_peak();
	let before = peak_rss();
	let started = Instant::now();
	let sleeper = Sleeper::start(started);
	let command = format!("PID={}\n{WAIT_LOOP}\necho \"loop ended status=$?\"", sleeper.pid);
	let anon_before = anon_rss();
	let anon_at_cancel = Arc::new(AtomicUsize::new(0));
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let at_cancel = Arc::clone(&anon_at_cancel);
	std::thread::spawn(move || {
		std::thread::sleep(CANCEL_AT);
		at_cancel.store(anon_rss(), Ordering::Release);
		abort.abort(AbortReason::User);
	});
	let ran = run_within(&command, None, cancel, BOUND);
	let elapsed = started.elapsed();
	let cpu_after = cpu_in_next_2s();
	let grew = peak_rss().saturating_sub(before);
	let kept = anon_at_cancel
		.load(Ordering::Acquire)
		.saturating_sub(anon_before);
	let report = format!(
		"reported {:?} after the cancel, {cpu_after:?} of CPU in the 2 s after, the anonymous \
		 memory grew {} KiB by the cancel, the peak grew {} KiB, the sleep still ran: {}, output \
		 {:?}",
		elapsed.saturating_sub(CANCEL_AT),
		kept >> 10,
		grew >> 10,
		sleeper.exited_at().is_none(),
		ran.as_ref().map(|r| &r.output),
	);
	let ran = ran.unwrap_or_else(|| panic!("the run did not report within {BOUND:?}; {report}"));
	assert!(!ran.output.contains("loop ended"), "the script ran on; {report}");
	assert!(
		elapsed <= CANCEL_AT + Duration::from_secs(1),
		"reported more than 1 s after the cancel; {report}"
	);
	assert!(cpu_after < Duration::from_millis(500), "still running; {report}");
	assert!(kept < KEPT, "the anonymous memory grew more than {} MiB; {report}", KEPT >> 20);
	assert!(grew < FLAT, "the peak grew more than {} MiB; {report}", FLAT >> 20);
}

/// The longest a row's process of its own may run: a read that runs away
/// there fails the row instead of holding the test run.
const OWN_PROCESS_BOUND: Duration = Duration::from_secs(120);

/// Run this test again in a process of its own with `marker` set, and
/// require it to run there and pass within [`OWN_PROCESS_BOUND`]: the
/// test-only input limit and tallies are the process's. A name that matches
/// no test runs nothing and exits 0, so the count of tests run is checked
/// too. A row that passes prints nothing; the child's output (its panic
/// message with the row's numbers) is in the failure message.
pub(super) fn in_own_process(test_name: &str, marker: &str) {
	let child = std::process::Command::new(std::env::current_exe().expect("test executable"))
		.args(["--exact", test_name, "--nocapture"])
		.env(marker, "1")
		.stdout(std::process::Stdio::piped())
		.stderr(std::process::Stdio::piped())
		.spawn()
		.expect("isolated test process");
	let pid = libc::pid_t::try_from(child.id()).expect("pid");
	let (tx, rx) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let _ = tx.send(child.wait_with_output());
	});
	let Ok(out) = rx.recv_timeout(OWN_PROCESS_BOUND) else {
		// SAFETY: kill(2) of this test's child, which `wait_with_output` has
		// not reaped: it has not answered.
		unsafe { libc::kill(pid, libc::SIGKILL) };
		panic!("{test_name} did not end within {OWN_PROCESS_BOUND:?} in its own process");
	};
	let out = out.expect("isolated test process");
	let stdout = String::from_utf8_lossy(&out.stdout);
	let stderr = String::from_utf8_lossy(&out.stderr);
	assert!(
		out.status.success(),
		"{test_name} failed in its own process: {}\n{stdout}{stderr}",
		out.status
	);
	assert!(
		stdout.contains("test result: ok. 1 passed"),
		"{test_name} did not run in its own process:\n{stdout}{stderr}"
	);
}

/// `readarray` (and `mapfile`) of `/dev/zero` keeps its input, so it ends
/// at the input limit with a message and status 1, and assigns nothing.
/// Before, it kept every byte until the process ran out of memory. The
/// sessions keep at most `EngineConfig::default()`'s 256 MiB in one read;
/// those of the test's own process keep at most 1 MiB, so the
/// byte-at-a-time read of `/dev/zero` reaches the limit in a second. The
/// peak is taken after a first run of the engine ([`warm_up`]).
#[test]
fn readarray_of_dev_zero_fails_at_the_input_limit() {
	const MARKER: &str = "PI_SHELL_TEST_READARRAY_DEV_ZERO";
	if std::env::var_os(MARKER).is_none() {
		assert_eq!(crate::bash::EngineConfig::default().input_limit, 256 << 20);
		in_own_process(
			"shell::tests::read_runaway::readarray_of_dev_zero_fails_at_the_input_limit",
			MARKER,
		);
		return;
	}
	crate::session::TEST_INPUT_LIMIT.store(1 << 20, Ordering::Relaxed);
	warm_up();
	reset_peak();
	let before = peak_rss();
	let ran = run_bounded(
		"readarray a < /dev/zero; echo \"status=$? n=${#a[@]}\"",
		None,
		CancelToken::default(),
	);
	let grew = peak_rss().saturating_sub(before);
	let report =
		format!("took {:?}, the peak grew {} KiB: {:?}", ran.elapsed, grew >> 10, ran.output);
	assert!(
		ran.output
			.contains("readarray: input exceeds 1 MiB, the most a read keeps"),
		"{report}"
	);
	assert!(ran.output.ends_with("status=1 n=0\n"), "{report}");
	assert!(grew < FLAT, "the peak grew more than {} MiB; {report}", FLAT >> 20);
}

/// A cancel stops `mapfile -n 1` of `/dev/zero` (one line, so it reads a
/// byte at a time and never waits): the script goes no further, and the
/// process is idle once the run reported. The CPU time is the process's, so
/// the test runs in a process of its own.
#[test]
fn a_cancel_ends_mapfile_of_an_always_ready_fd() {
	const MARKER: &str = "PI_SHELL_TEST_MAPFILE_CANCEL";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::read_runaway::a_cancel_ends_mapfile_of_an_always_ready_fd",
			MARKER,
		);
		return;
	}
	let command = "mapfile -n 1 a < /dev/zero; echo after";
	let ran = run_bounded(command, None, aborted_after(Duration::from_secs(1)));
	let cpu_after = cpu_in_next_2s();
	assert!(!ran.output.contains("after"), "the script ran on: {:?}", ran.output);
	assert!(
		ran.elapsed < Duration::from_secs(2),
		"reported {:?} after it started, the cancel at 1 s",
		ran.elapsed
	);
	assert!(cpu_after < Duration::from_millis(500), "still running: {cpu_after:?} of CPU in 2 s");
}

/// `read` keeps a run of NULs as one byte (bash drops them): 128 MiB of
/// NULs (a sparse file) read as one line take no memory and do not reach
/// the input limit, which this test's own process sets to 1 MiB: status 1
/// (no newline), an empty line, no message. Without the squeeze every NUL
/// was kept until the line ended, and the read failed at the limit. The
/// read gives the turn back twice (16 Ki reads of 4 KiB a turn) and goes
/// on. Each byte goes through the squeeze, which test builds do not
/// optimize: in Bazel's build 512 MiB took 13 to 21 s of CPU, and 19 to
/// 58 s beside the binary's other tests. The peak is taken after a first
/// run of the engine ([`warm_up`]). The input limit and the peak are the
/// process's, so the test runs in a process of its own.
#[test]
fn nuls_read_as_one_line_hold_no_memory() {
	const MARKER: &str = "PI_SHELL_TEST_NULS_ONE_LINE";
	if std::env::var_os(MARKER).is_none() {
		in_own_process("shell::tests::read_runaway::nuls_read_as_one_line_hold_no_memory", MARKER);
		return;
	}
	crate::session::TEST_INPUT_LIMIT.store(1 << 20, Ordering::Relaxed);
	let dir = tempfile::tempdir().expect("temp dir");
	let file = fs::File::create(dir.path().join("zeros")).expect("create zeros");
	file.set_len(128 << 20).expect("size zeros");
	drop(file);
	warm_up();
	reset_peak();
	let before = peak_rss();
	let ran = run_bounded(
		"read x < zeros; echo \"status=$? x=[$x]\"",
		Some(dir.path()),
		CancelToken::default(),
	);
	let grew = peak_rss().saturating_sub(before);
	let report =
		format!("took {:?}, the peak grew {} KiB: {:?}", ran.elapsed, grew >> 10, ran.output);
	assert_eq!(ran.output, "status=1 x=[]\n", "{report}");
	assert!(grew < FLAT, "the peak grew more than {} MiB; {report}", FLAT >> 20);
}

/// `src` (a `read v` and `echo ${#v}`) on `input` from a stdin that is a
/// pipe always ready (a byte a read, never a wait): the CPU time it took,
/// and what it printed. The script runs on this thread (`run_script`), so
/// the CPU time of this thread is its cost, whatever else runs.
fn time_read(src: &[u8], input: &[u8]) -> (Duration, String) {
	use crate::testkit::{FakeHost, Fault, run_script};
	let started = thread_cpu_time();
	let outcome = run_script(FakeHost::new().with_stdin(input), src, &[], Fault::None);
	let took = thread_cpu_time().saturating_sub(started);
	(took, String::from_utf8_lossy(&outcome.stdout).into_owned())
}

/// Input of `parts` lines of `len` bytes each, all but the last continued
/// with `\`: one logical line of `parts * len` bytes for `read`.
fn continued_lines(parts: usize, len: usize) -> Vec<u8> {
	let mut input = Vec::with_capacity(parts * (len + 2));
	for part in 0..parts {
		input.resize(input.len() + len, b'a');
		input.extend_from_slice(if part + 1 < parts { b"\\\n" } else { b"\n" });
	}
	input
}

/// A `read` gives the turn back every so many reads; going on afterwards
/// costs no more than not stopping. A line of two continued parts takes
/// less than twice the CPU time of one line of the same length. Before,
/// each turn given back during the second part ran the builtin again,
/// which replayed the first part: the second part cost its turns times the
/// first part, which grows as the square of the part, so parts of 1 MiB
/// (64 turns each) show it and still end soon. The input is never waited
/// for, so only the turns given back run the builtin again. The read is
/// under Big5, where a `\` byte may end a character, so the probe does not
/// take the continuation itself and each line is a part. CPU time, not wall
/// time: beside the binary's other tests in Bazel, two parts took from 0.7
/// to 2.25 times the wall time of one line.
#[test]
fn going_on_after_a_turn_does_not_replay_earlier_parts() {
	const LEN: usize = 1 << 20;
	let src = b"export LC_ALL=zh_TW.big5; read v; echo ${#v}";
	let (one, one_out) = time_read(src, &continued_lines(1, 2 * LEN));
	let (two, two_out) = time_read(src, &continued_lines(2, LEN));
	let report = format!(
		"one line of {} MiB took {one:?} of CPU and printed {one_out:?}, two parts {two:?} and \
		 {two_out:?}",
		(2 * LEN) >> 20
	);
	assert_eq!(one_out, format!("{}\n", 2 * LEN), "{report}");
	assert_eq!(two_out, format!("{}\n", 2 * LEN), "{report}");
	assert!(two < one * 2, "two parts took twice the CPU of one line or more; {report}");
}

/// `read v` of one line of `len` bytes from `host`'s stdin, in this test's
/// own process: the turns the read gave back, the times it waited for
/// input, and the bytes its delimiter count looked at.
fn count_while_reading(host: crate::testkit::FakeHost, len: usize) -> (usize, usize, usize) {
	use crate::{
		bash::input_tally::{COUNTED, TURNS, WAITS},
		testkit::{Fault, run_script},
	};
	let tallies = || {
		[
			TURNS.load(Ordering::Relaxed),
			WAITS.load(Ordering::Relaxed),
			COUNTED.load(Ordering::Relaxed),
		]
	};
	let [turns, waits, counted] = tallies();
	let outcome = run_script(
		host.with_stdin(&continued_lines(1, len)),
		b"read v; echo ${#v}",
		&[],
		Fault::None,
	);
	assert_eq!(String::from_utf8_lossy(&outcome.stdout), format!("{len}\n"));
	let [turns_after, waits_after, counted_after] = tallies();
	(turns_after - turns, waits_after - waits, counted_after - counted)
}

/// Going on after a turn given back does not count the delimiters of the
/// input so far again. The line here takes 64 turns (16 Ki one-byte reads
/// each from the stdin pipe, which never waits), and the count looks at no
/// byte: the read starts with no input. Counting every byte read so far on
/// each turn grows with the square of the line's length: in upstream's
/// form of the read a 300 MB line through a pipe did not end in 15
/// minutes. The tallies are the process's, so the test runs in a process
/// of its own.
#[test]
fn going_on_after_a_turn_does_not_count_the_input_again() {
	const MARKER: &str = "PI_SHELL_TEST_TURN_COUNTS_ONCE";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::read_runaway::going_on_after_a_turn_does_not_count_the_input_again",
			MARKER,
		);
		return;
	}
	const LEN: usize = 1 << 20;
	let (turns, waits, counted) = count_while_reading(crate::testkit::FakeHost::new(), LEN);
	assert_eq!((turns, waits), (LEN / (16 << 10), 0), "turns given back, waits");
	assert_eq!(counted, 0, "the count looked at {counted} bytes over {turns} turns");
}

/// Going on after a wait for input does not count the input so far again
/// either: the line here arrives with a pause every 64 KiB, so the read
/// waits 15 times, and the count looks at no byte. Before, each wait
/// counted every byte read so far.
#[test]
fn going_on_after_a_wait_does_not_count_the_input_again() {
	const MARKER: &str = "PI_SHELL_TEST_WAIT_COUNTS_ONCE";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::read_runaway::going_on_after_a_wait_does_not_count_the_input_again",
			MARKER,
		);
		return;
	}
	const LEN: usize = 1 << 20;
	const EVERY: usize = (64 << 10) + 1;
	let host = crate::testkit::FakeHost::new().with_stdin_pauses(EVERY);
	let (_, waits, counted) = count_while_reading(host, LEN);
	assert_eq!(waits, LEN / EVERY, "the read waited {waits} times");
	assert_eq!(counted, 0, "the count looked at {counted} bytes over {waits} waits");
}

/// `read -n 1` takes a run of NUL bytes and the character after it in one
/// part: bash drops NUL bytes and does not count them, and the read keeps
/// a run of them as one byte. Before, each NUL ended a part, whose answer
/// the builtin kept and replayed each time it ran again, so
/// `read -n 1 x < /dev/zero` grew without end while it kept nothing (6 MiB
/// in its first 135 s, still growing, in a debug `obash`). The run holds
/// over the turns the read gives back (40 Ki NULs) and the waits for input
/// (a pause every 1,001 bytes). A `\` before the NULs still takes the run
/// as the character it escapes, which vanishes. The first input, 16 NULs,
/// is short so a read that ends a part at each NUL fails here quickly. The
/// tally is the process's, so the test runs in a process of its own.
#[test]
fn a_read_of_n_characters_takes_a_run_of_nul_bytes_in_one_part() {
	use crate::{
		bash::input_tally::ANSWERS,
		testkit::{FakeHost, Fault, run_script},
	};
	const MARKER: &str = "PI_SHELL_TEST_NUL_RUN_ONE_PART";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::read_runaway::a_read_of_n_characters_takes_a_run_of_nul_bytes_in_one_part",
			MARKER,
		);
		return;
	}
	let nuls = [0; 4096];
	let text = |nuls: usize| [&vec![0; nuls][..], b"ab"].concat();
	for (input, pause, src, out) in [
		(text(16), None, "read -n 1 x; echo \"st=$? x=$x\"", "st=0 x=a\n"),
		(text(4096), None, "read -n 1 x; echo \"st=$? x=$x\"", "st=0 x=a\n"),
		(text(40 << 10), None, "read -n 1 x; echo \"st=$? x=$x\"", "st=0 x=a\n"),
		(text(4096), Some(1001), "read -n 1 x; echo \"st=$? x=$x\"", "st=0 x=a\n"),
		([&b"\\"[..], &nuls, b"\nb"].concat(), None, "read -n 2 x; echo \"st=$? x=$x\"", "st=0 x=\n"),
	] {
		let mut host = FakeHost::new();
		if let Some(every) = pause {
			host = host.with_stdin_pauses(every);
		}
		let before = ANSWERS.load(Ordering::Relaxed);
		let outcome = run_script(host.with_stdin(&input), src.as_bytes(), &[], Fault::None);
		let answers = ANSWERS.load(Ordering::Relaxed) - before;
		let shape = format!("{src} on {} bytes, pauses {pause:?}", input.len());
		assert_eq!(String::from_utf8_lossy(&outcome.stdout), out, "{shape}");
		assert_eq!(answers, 1, "{shape}: the read took {answers} parts");
	}
}

/// The stdout of `src` run as zsh on `stdin` (`FakeHost`), with a pause
/// every `pause` bytes of it.
fn zsh_on(stdin: &[u8], pause: Option<usize>, src: &str) -> String {
	use crate::{
		bash::{ModeId, Script, ShellInit},
		testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
	};
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut host = FakeHost::new().with_stdin(stdin);
	if let Some(every) = pause {
		host = host.with_stdin_pauses(every);
	}
	let mut rig = Rig::new(host, init);
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned()
}

/// `read` takes `\` continued lines in one part, and of a run of `\`
/// newlines it keeps one: they vanish, so the read keeps nothing of them.
/// Before, each continued line ended a part, whose answer the builtin kept
/// and replayed each time it ran again, so `yes '\' | read x` grew without
/// end while it kept nothing (4.1 MiB in 75 s in a debug `obash`, still
/// growing), and many continued lines took time quadratic in their count.
/// The run holds over the turns the read gives back (40 Ki lines), the
/// waits for input (a pause every 1,001 bytes), `-n 1`, and zsh's `read`.
/// The first input, 16 lines, is short so a read that ends a part at each
/// line fails here quickly. The tally is the process's, so the test runs in
/// a process of its own.
#[test]
fn continued_lines_of_one_read_take_one_part() {
	use crate::{
		bash::input_tally::ANSWERS,
		testkit::{FakeHost, Fault, run_script},
	};
	const MARKER: &str = "PI_SHELL_TEST_CONTINUED_ONE_PART";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::read_runaway::continued_lines_of_one_read_take_one_part",
			MARKER,
		);
		return;
	}
	let lines = |n: usize, end: &[u8]| [b"\\\n".repeat(n), end.to_vec()].concat();
	let bash_read = "read x; echo \"st=$? x=$x\"";
	let zsh_read = "read x; print -r -- \"st=$? x=$x\"";
	for (input, pause, zsh, src, out) in [
		(lines(16, b"end\n"), None, false, bash_read, "st=0 x=end\n"),
		(lines(4096, b"end\n"), None, false, bash_read, "st=0 x=end\n"),
		(lines(40 << 10, b"end\n"), None, false, bash_read, "st=0 x=end\n"),
		(lines(4096, b"end\n"), Some(1001), false, bash_read, "st=0 x=end\n"),
		(b"a\\\nb\\\n\\\nc\n".to_vec(), None, false, bash_read, "st=0 x=abc\n"),
		(lines(4096, b"ab"), None, false, "read -n 1 x; echo \"st=$? x=$x\"", "st=0 x=a\n"),
		(lines(40 << 10, b"end\n"), None, true, zsh_read, "st=0 x=end\n"),
		(b"a\\\nb\\\n\\\nc\n".to_vec(), None, true, zsh_read, "st=0 x=abc\n"),
	] {
		let before = ANSWERS.load(Ordering::Relaxed);
		let stdout = if zsh {
			zsh_on(&input, pause, src)
		} else {
			let mut host = FakeHost::new();
			if let Some(every) = pause {
				host = host.with_stdin_pauses(every);
			}
			let outcome = run_script(host.with_stdin(&input), src.as_bytes(), &[], Fault::None);
			String::from_utf8_lossy(&outcome.stdout).into_owned()
		};
		let answers = ANSWERS.load(Ordering::Relaxed) - before;
		let shape = format!("{src} (zsh: {zsh}) on {} bytes, pauses {pause:?}", input.len());
		assert_eq!(stdout, out, "{shape}");
		assert_eq!(answers, 1, "{shape}: the read took {answers} parts");
	}
}

/// A NUL ends an open multibyte character of `read -N 1`, as in bash: in
/// UTF-8, `\302` and a NUL are the character `\302`, and the `X` after the
/// NUL is left for the next read. Before, the part that took the byte to
/// end the character did not count the NUL, and took the `X` too.
#[test]
fn a_nul_ends_an_open_multibyte_character_of_read_n() {
	use crate::testkit::{FakeHost, Fault, run_script};
	let outcome = run_script(
		FakeHost::new().with_stdin(b"\xc2\0X\n"),
		b"export LC_ALL=C.UTF-8; read -r -N 1 x; read -r y; printf 'x=%s y=%s\\n' \"$x\" \"$y\"",
		&[],
		Fault::None,
	);
	assert_eq!(String::from_utf8_lossy(&outcome.stdout), "x=\u{fffd} y=X\n");
}

/// A NUL, or a run of NULs, inside a multibyte sequence ends the open
/// character, as in bash 5.2.21 in C.UTF-8 (each expected value is bash's).
/// From a pipe, `read -N 1` and `read -n 1` take the lead bytes and the
/// first NUL, and leave the byte after the run for the next read. From a
/// regular file, `read -N 2` takes the lead byte and its NUL in one part,
/// where a NUL run is kept as one NUL: that NUL ends `\302`, so `\240` is the
/// second character and `B` is left for the next read. Dropping every NUL of
/// the run would join `\302` and `\240` into U+00A0 and take the `B` too.
/// Only `y` and the length of `x` are compared on a file: obash keeps the
/// bytes after the NUL in `x`, where bash cuts `x` there (as before this
/// change).
#[test]
fn a_nul_run_inside_a_multibyte_sequence_ends_the_character_as_in_bash() {
	use crate::testkit::{FakeHost, Fault, run_script};
	for (input, rest) in [
		(&b"\xc2\0\xa0\n"[..], &b"\xc2 y=\xa0\n"[..]),
		(b"\xc2\0\0\0\xa0\n", b"\xc2 y=\xa0\n"),
		(b"\xe2\x82\0\xac\n", b"\xe2\x82 y=\xac\n"),
		(b"\xe2\x82\0\0\xac\n", b"\xe2\x82 y=\xac\n"),
	] {
		for n in ["-N 1", "-n 1"] {
			let src = format!(
				"export LC_ALL=C.UTF-8; read -r {n} x; read -r y; printf 'x=%s y=%s\\n' \"$x\" \"$y\""
			);
			let outcome =
				run_script(FakeHost::new().with_stdin(input), src.as_bytes(), &[], Fault::None);
			assert_eq!(
				outcome.stdout,
				[&b"x="[..], rest].concat(),
				"read {n} on {input:x?}: {}",
				String::from_utf8_lossy(&outcome.stderr)
			);
		}
	}
	let fs = crate::testkit::MemFs::new();
	for file in [&b"\xc2\0\xa0B\n"[..], b"\xc2\0\0\0\xa0B\n"] {
		for n in ["-N 2", "-n 2"] {
			fs.add_file("/tmp/f", file, 0o644);
			let src = format!(
				"export LC_ALL=C.UTF-8; {{ read -r {n} x; read -r y; }} < /tmp/f; printf 'y=%s \
				 n=%s\\n' \"$y\" \"${{#x}}\""
			);
			let outcome =
				run_script(FakeHost::new().with_fs(fs.clone()), src.as_bytes(), &[], Fault::None);
			assert_eq!(
				String::from_utf8_lossy(&outcome.stdout),
				"y=B n=1\n",
				"read {n} on the file {file:x?}: {}",
				String::from_utf8_lossy(&outcome.stderr)
			);
		}
	}
}

/// `select` keeps no answer of an empty reply: it shows the menu and asks
/// again with its scratch started over, so endless empty replies
/// (`yes '' | select x in a b`) neither grow nor replay one another.
/// Before, each empty reply was an answer kept and replayed each time the
/// loop ran again after a wait: memory grew 17 MiB in 75 s in a debug
/// `obash`. Here 16 and then 2,000 empty replies come with a pause before
/// each byte, and no answer is replayed; the 16 fail quickly where each
/// empty reply is kept. The tally is the process's, so the test runs in a
/// process of its own.
#[test]
fn select_keeps_no_answer_of_an_empty_reply() {
	use crate::{
		bash::input_tally::REPLAYS,
		testkit::{FakeHost, Fault, run_script},
	};
	const MARKER: &str = "PI_SHELL_TEST_SELECT_EMPTY_REPLIES";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::read_runaway::select_keeps_no_answer_of_an_empty_reply",
			MARKER,
		);
		return;
	}
	for empty in [16, 2000] {
		let input = [b"\n".repeat(empty), b"1\n".to_vec()].concat();
		let before = REPLAYS.load(Ordering::Relaxed);
		let outcome = run_script(
			FakeHost::new().with_stdin(&input).with_stdin_pauses(1),
			b"select x in a b; do echo \"x=$x r=$REPLY\"; break; done",
			&[],
			Fault::None,
		);
		let replays = REPLAYS.load(Ordering::Relaxed) - before;
		assert_eq!(String::from_utf8_lossy(&outcome.stdout), "x=a r=1\n", "{empty} empty replies");
		assert_eq!(replays, 0, "select replayed {replays} answers of {empty} empty replies");
	}
}

/// A builtin gives the turn back every 16 input parts, so a read whose
/// parts never wait still reaches the engine's safepoint: zsh `read -d é`
/// of `\é` lines ends a part at each, as the probe does not take a
/// two-byte delimiter escaped. 101 parts give the turn back 6 times. The
/// tally is the process's, so the test runs in a process of its own.
#[test]
fn a_read_of_many_parts_gives_the_turn_back() {
	use crate::bash::input_tally::PART_TURNS;
	const MARKER: &str = "PI_SHELL_TEST_PARTS_GIVE_THE_TURN_BACK";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::read_runaway::a_read_of_many_parts_gives_the_turn_back",
			MARKER,
		);
		return;
	}
	let input = format!("{}x\u{e9}", "\\\u{e9}".repeat(100));
	let before = PART_TURNS.load(Ordering::Relaxed);
	let out = zsh_on(
		input.as_bytes(),
		None,
		"export LC_ALL=C.UTF-8; read -d \u{e9} x; print -r -- \"st=$? x=$x\"",
	);
	let turns = PART_TURNS.load(Ordering::Relaxed) - before;
	assert_eq!(out, "st=0 x=x\n");
	assert_eq!(turns, 101 / 16, "the read gave the turn back {turns} times");
}
