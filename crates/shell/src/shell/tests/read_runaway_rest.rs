#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "helpers shared by the read_runaway rows; each branch builds only some rows"
)]
//! A builtin reading input that never runs out and never waits
//! (`/dev/zero`): `read -t` ends at its deadline, a cancel ends the read,
//! NULs hold no memory, and input past the probe limit
//! (`EngineConfig::input_limit`) fails with a message instead of growing.
//! Each row runs in a process of its own, where the limit is
//! [`INPUT_MAX`] (`read_runaway_kit::SMALL_LIMIT`, 4 MiB); one row
//! (`the_engines_default_limit_holds_without_the_test_hook`) keeps the
//! engine's default, [`DEFAULT_INPUT_MAX`].
//!
//! Each run is on a thread and runtime of its own, and the test waits for
//! it at most [`BOUND`]. A read that never yields never lets its runtime
//! check a timer, so a bound inside that runtime could not fire: the
//! test's own thread holds it. A run past the bound keeps its thread; the
//! test fails and its process (one per test under nextest) ends it.
//!
//! The helpers here serve the other `read_runaway_*` modules too: reads of
//! many parts (`read_runaway_parts`), input held in full
//! (`read_runaway_held`) and the reviewers' rows (`read_runaway_review`).

#![allow(
	clippy::disallowed_methods,
	reason = "test fixtures and /proc reads, not command input the shell holds"
)]

use std::time::Instant;

use super::*;
use crate::cancel::AbortReason;

/// The longest a run here may take. At [`INPUT_MAX`] each ends within a
/// few seconds, also under Bazel's load; a run that hangs fails here, well
/// inside the bound of the row's process (`read_runaway_kit::ALONE_FOR`).
pub(super) const BOUND: Duration = Duration::from_secs(30);

/// The most input one read holds in a row's process: the engine's limit
/// there (`read_runaway_kit::SMALL_LIMIT`, which `alone!` sets).
pub(super) const INPUT_MAX: usize = super::read_runaway_kit::SMALL_LIMIT;

/// What the shell prints for input past [`INPUT_MAX`].
pub(super) const TOO_LONG: &str = "input exceeds 4 MiB, the most a read keeps";

/// The engine's default limit on one read (`EngineConfig::input_limit`).
pub(super) const DEFAULT_INPUT_MAX: usize = 256 << 20;

/// What the shell prints for input past [`DEFAULT_INPUT_MAX`].
pub(super) const DEFAULT_TOO_LONG: &str = "input exceeds 256 MiB, the most a read keeps";

/// What a bounded run gave: its result, its output (stdout and stderr),
/// how long it took, and when each output chunk reached the test.
pub(super) struct Ran {
	pub(super) result:  ShellExecuteResult,
	pub(super) output:  String,
	pub(super) elapsed: Duration,
	/// Each output chunk, with the time it reached the test from the run's
	/// start.
	pub(super) chunks:  Vec<(Duration, String)>,
}

impl Ran {
	/// When the first chunk holding `text` reached the test, from the run's
	/// start; `None` when no chunk held it.
	pub(super) fn seen_at(&self, text: &str) -> Option<Duration> {
		self
			.chunks
			.iter()
			.find(|(_, chunk)| chunk.contains(text))
			.map(|(at, _)| *at)
	}
}

/// Run `command` in `cwd`, stopped by `cancel`, and wait for it at most
/// [`BOUND`]. Panics when the run did not end by then.
pub(super) fn run_bounded(
	command: &str,
	cwd: Option<&std::path::Path>,
	cancel: CancelToken,
) -> Ran {
	let _guard = shell_test_lock().blocking_lock();
	run_bounded_held(command, cwd, cancel)
}

/// [`run_bounded`] for a caller that holds the shell test lock (a row that
/// loads the CPU while no other shell run of this process runs).
pub(super) fn run_bounded_held(
	command: &str,
	cwd: Option<&std::path::Path>,
	cancel: CancelToken,
) -> Ran {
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
		let ran = runtime.block_on(async move {
			let (chunks, output) = flume::unbounded::<String>();
			// Read as the run writes, so each chunk's time is when it came.
			let reader = tokio::spawn(async move {
				let mut stamped = Vec::new();
				while let Ok(chunk) = output.recv_async().await {
					stamped.push((started.elapsed(), chunk));
				}
				stamped
			});
			let options = ShellExecuteOptions { command, cwd, ..Default::default() };
			let result = execute_shell(options, Some(chunks), cancel)
				.await
				.expect("execute_shell");
			(result, reader.await.expect("the output reader"))
		});
		let _ = tx.send(ran);
	});
	match rx.recv_timeout(BOUND) {
		Ok((result, chunks)) => Ran {
			result,
			output: chunks.iter().map(|(_, chunk)| chunk.as_str()).collect(),
			elapsed: started.elapsed(),
			chunks,
		},
		Err(error) => panic!("the run did not end within {BOUND:?} ({error})"),
	}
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

/// A directory holding `big`: `#` and `limit` bytes `x`, no newline, one
/// byte past `limit`.
fn big_file(limit: usize) -> tempfile::TempDir {
	use std::io::Write as _;
	let dir = tempfile::tempdir().expect("temp dir");
	let mut file =
		std::io::BufWriter::new(fs::File::create(dir.path().join("big")).expect("create big"));
	file.write_all(b"#").expect("write big");
	let chunk = vec![b'x'; 1 << 20];
	for _ in 0..limit / chunk.len() {
		file.write_all(&chunk).expect("write big");
	}
	file.flush().expect("flush big");
	dir
}

/// Defect 1: bash's `read -t` alarm runs from the start of the read, so an
/// fd that is always readable ends at the deadline too (status 142).
/// Before, the timeout was looked at only when a read had to wait, and
/// `/dev/zero` never waits: the read never ended.
#[cfg(unix)]
#[test]
fn read_t_ends_at_its_deadline_on_an_always_ready_fd() {
	super::read_runaway_kit::alone!();
	let ran = run_bounded(
		"read -t 1 x < /dev/zero; echo \"status=$? x=[$x]\"",
		None,
		CancelToken::default(),
	);
	// 142 = 128 + SIGALRM (14 on Linux and macOS): bash 5.3
	// builtins/read.def:552 "retval = 128+SIGALRM;"; bash.1, read: "the exit
	// status is greater than 128".
	assert_eq!(ran.output, "status=142 x=[]\n");
	assert!(ran.elapsed >= Duration::from_secs(1), "ended before its deadline: {:?}", ran.elapsed);
}

/// Defect 1, the incident's loop: `read -t` of `/dev/zero` in a loop ends
/// once each time round.
#[cfg(unix)]
#[test]
fn read_t_in_a_loop_ends_each_time() {
	super::read_runaway_kit::alone!();
	let ran = run_bounded(
		"for i in 1 2; do read -t 1 < /dev/zero || echo \"timed out $?\"; done",
		None,
		CancelToken::default(),
	);
	// 142: bash 5.3 builtins/read.def:552 "retval = 128+SIGALRM;" (SIGALRM is
	// 14).
	assert_eq!(ran.output, "timed out 142\ntimed out 142\n");
}

/// `read -t` with `-n 1` and `-N 1` of `/dev/zero` ends at its deadline too.
/// Each probe of such a read takes one byte (a NUL, which bash drops) and ends
/// before the turn boundary that looks at the timer; with counters that start
/// again with each probe, the deadline was never seen. The line read in the
/// same run is the control: it ended at its deadline before this fix as well.
#[cfg(unix)]
#[test]
fn read_t_with_a_char_count_ends_at_its_deadline_on_an_always_ready_fd() {
	super::read_runaway_kit::alone!();
	let ran = run_bounded(
		"read -t .15 x < /dev/zero; echo \"line=$?\"; read -t .15 -n 1 x < /dev/zero; echo \"n=$? \
		 x=[$x]\"; read -t .15 -N 1 x < /dev/zero; echo \"N=$? x=[$x]\"",
		None,
		CancelToken::default(),
	);
	// 142 = 128 + SIGALRM: bash 5.3 builtins/read.def:552 "retval =
	// 128+SIGALRM;".
	assert_eq!(ran.output, "line=142\nn=142 x=[]\nN=142 x=[]\n");
	assert!(
		ran.elapsed >= Duration::from_millis(450),
		"ended before its deadlines: {:?}",
		ran.elapsed
	);
	assert!(ran.elapsed < Duration::from_secs(10), "missed its deadlines: {:?}", ran.elapsed);
}

/// The CPU time this process used, user and system.
#[cfg(unix)]
pub(super) fn cpu_time() -> Duration {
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

/// The CPU time this process used, kernel and user.
#[cfg(windows)]
pub(super) fn cpu_time() -> Duration {
	use windows_sys::Win32::{
		Foundation::FILETIME,
		System::Threading::{GetCurrentProcess, GetProcessTimes},
	};
	let empty = || FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
	let (mut created, mut exited, mut kernel, mut user) = (empty(), empty(), empty(), empty());
	// SAFETY: the pseudo handle of this process, and four writable FILETIMEs.
	let ok = unsafe {
		GetProcessTimes(
			GetCurrentProcess(),
			&raw mut created,
			&raw mut exited,
			&raw mut kernel,
			&raw mut user,
		)
	};
	assert_ne!(ok, 0, "UNKNOWN: GetProcessTimes failed");
	let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
	// FILETIME counts 100 ns.
	Duration::from_nanos((ticks(kernel) + ticks(user)) * 100)
}

/// The process is idle after `command` reported: a read that goes on keeps
/// a worker thread busy, as in the incident.
pub(super) fn assert_idle(command: &str) {
	let before = cpu_time();
	std::thread::sleep(Duration::from_secs(2));
	let used = cpu_time().saturating_sub(before);
	assert!(
		used < Duration::from_millis(500),
		"{command}: still running after the cancel: {used:?} of CPU in 2 s"
	);
}

/// `text` cut to its first and last 300 characters: a run's output can
/// hold millions of `select` menus.
pub(super) fn shown(text: &str) -> String {
	let chars: Vec<char> = text.chars().collect();
	if chars.len() <= 600 {
		return format!("{text:?}");
	}
	let head: String = chars[..300].iter().collect();
	let tail: String = chars[chars.len() - 300..].iter().collect();
	format!("{head:?} … ({} characters) … {tail:?}", chars.len())
}

/// The cancelled run `ran` of `command` stopped: the script went no
/// further, and the process is idle once the run reported. A cancelled
/// run reports after `CANCEL_RUN_GRACE` even when its command never
/// stops (the run's task is dropped).
pub(super) fn assert_stopped(ran: &Ran, command: &str) {
	eprintln!(
		"{command}: reported after {:?}, {} bytes of output, {:?}",
		ran.elapsed,
		ran.output.len(),
		ran.result
	);
	assert!(
		!ran.output.contains("after"),
		"{command}: the script ran on: {} {:?}",
		shown(&ran.output),
		ran.result
	);
	assert_idle(command);
}

/// Defect 2: a cancel stops a `read` of `/dev/zero`. Before, the read
/// never let the session look at the cancel: the run reported once its
/// task was dropped, and the read went on.
#[cfg(unix)]
#[test]
fn a_cancel_ends_a_read_of_an_always_ready_fd() {
	super::read_runaway_kit::alone!();
	let command = "read x < /dev/zero; echo after";
	let ran = run_bounded(command, None, aborted_after(Duration::from_secs(1)));
	assert_stopped(&ran, command);
}

/// The field case (2026-12-29): `read -t 1 < /dev/zero` in a loop in a bash
/// job; the job was cancelled, and the read's buffer grew for two hours
/// more. Here the same read with no `-t` is cancelled after 1 s: the
/// resident set grows by less than 32 MiB in the run and by less than 8 MiB
/// in the 2 s after it, the run reports within 1 s of the cancel, and the
/// script goes no further. Linux only, where the 2 s after the run are
/// measured from their start ([`Growth`](super::read_runaway_kit::Growth)):
/// from the reset peak, or where the peak has no reset (gVisor) from the
/// resident set then, which a read that went on would grow.
#[cfg(target_os = "linux")]
#[test]
fn a_cancel_ends_a_read_of_an_always_ready_fd_and_its_growth() {
	super::read_runaway_kit::alone!();
	use super::read_runaway_kit::{Growth, run_measured_until};
	let command = "read x < /dev/zero; echo after";
	let measured = run_measured_until(command, None, 512 << 20, Some(Duration::from_secs(1)));
	let after = Growth::start();
	std::thread::sleep(Duration::from_secs(2));
	let after = after.grew();
	eprintln!("{command}: after the run the resident set grew {} KiB in 2 s", after >> 10);
	assert!(!measured.watched, "{command}: the run grew past 512 MiB");
	assert!(measured.grew < 32 << 20, "{command}: the run grew {} MiB", measured.grew_mib());
	assert!(after < 8 << 20, "{command}: {} KiB more in the 2 s after the run", after >> 10);
	assert!(
		measured.ran.elapsed < Duration::from_secs(2),
		"{command}: reported {:?} after it started, the cancel at 1 s",
		measured.ran.elapsed
	);
	assert_stopped(&measured.ran, command);
}

/// Defect 2 for `mapfile` (one line, so it reads a byte at a time).
#[cfg(unix)]
#[test]
fn a_cancel_ends_mapfile_of_an_always_ready_fd() {
	super::read_runaway_kit::alone!();
	let command = "mapfile -n 1 a < /dev/zero; echo after";
	let ran = run_bounded(command, None, aborted_after(Duration::from_secs(1)));
	assert_stopped(&ran, command);
}

/// Defect 2 for `read -n 1`: every NUL is dropped, so no character comes
/// and each part of the read ends at once without waiting (omp 19's
/// `cancel_stops_a_read_whose_parts_never_wait`).
#[cfg(unix)]
#[test]
fn a_cancel_ends_read_n_1_of_an_always_ready_fd() {
	super::read_runaway_kit::alone!();
	let command = "read -n 1 x < /dev/zero; echo after";
	let ran = run_bounded(command, None, aborted_after(Duration::from_secs(1)));
	assert_stopped(&ran, command);
}

/// The in-process `cat` and `head` reading a host file stop at a cancel.
/// (`head -c -1` streams: all but the last line, `-n -1`, would hold every
/// byte of a line that never ends.)
#[cfg(unix)]
#[test]
fn a_cancel_ends_cat_and_head_of_an_always_ready_file() {
	super::read_runaway_kit::alone!();
	for command in [
		"PATH=/definitely-missing cat /dev/zero > /dev/null; echo after",
		"PATH=/definitely-missing head -c -1 /dev/zero > /dev/null; echo after",
	] {
		let ran = run_bounded(command, None, aborted_after(Duration::from_secs(1)));
		assert_stopped(&ran, command);
	}
}

/// The in-process `cat` and `head` reading the shell's stdin stop at a
/// cancel.
#[cfg(unix)]
#[test]
fn a_cancel_ends_cat_and_head_of_an_always_ready_stdin() {
	super::read_runaway_kit::alone!();
	for command in [
		"PATH=/definitely-missing cat < /dev/zero > /dev/null; echo after",
		"PATH=/definitely-missing head -c -1 < /dev/zero > /dev/null; echo after",
	] {
		let ran = run_bounded(command, None, aborted_after(Duration::from_secs(1)));
		assert_stopped(&ran, command);
	}
}

/// The in-process `cat` and `head` reading a host file stop at
/// `timeout`'s deadline, which cancels the command alone, not the run:
/// status 124 and an idle process.
#[cfg(unix)]
#[test]
fn timeout_ends_cat_and_head_of_an_always_ready_file() {
	super::read_runaway_kit::alone!();
	for command in [
		"PATH=/definitely-missing timeout 1 cat /dev/zero > /dev/null; echo \"status=$?\"",
		"PATH=/definitely-missing timeout 1 head -c -1 /dev/zero > /dev/null; echo \"status=$?\"",
	] {
		let ran = run_bounded(command, None, CancelToken::default());
		// 124: GNU coreutils manual, "timeout invocation": "124 if command times
		// out, and --preserve-status is not specified".
		assert!(ran.output.ends_with("status=124\n"), "{command}: {:?}", ran.output);
		assert_idle(command);
	}
}

/// Defect 3: `read` drops NULs as bash does (bash 5.2.37 prints this), a
/// run of them as one NUL.
#[test]
fn read_drops_nuls() {
	super::read_runaway_kit::alone!();
	let ran = run_bounded(
		"printf 'a\\0b\\0\\0\\0c\\n\\0\\0\\nd\\\\\\0\\0e\\n' | { read x; read y; read -r z; read w; \
		 echo \"[$x] [$y] [$z] [$w]\"; }",
		None,
		CancelToken::default(),
	);
	assert_eq!(ran.output, "[abc] [] [d\\e] []\n");
}

/// Defect 3: a run of NULs holds one byte. NULs (a sparse file of 8 times
/// [`INPUT_MAX`]) read as one line take no memory and no limit: status 1
/// (no newline), an empty line, no message. Before, every NUL was kept
/// until the line ended: such a read passes the limit 8 times over and
/// fails with its message, and the peak resident set grew by more than the
/// file. On every platform (the peak working set on Windows).
#[test]
fn nuls_read_as_one_line_hold_no_memory() {
	super::read_runaway_kit::alone!();
	use super::read_runaway_kit::{STREAMED_MAX, WATCH_CAP, run_measured, zeros};
	let dir = tempfile::tempdir().expect("temp dir");
	zeros(dir.path(), "zeros", 8 * INPUT_MAX);
	let measured =
		run_measured("read x < zeros; echo \"status=$? x=[$x]\"", Some(dir.path()), WATCH_CAP);
	// 1 at end of file: bash 5.3 builtins/read.def:947 "retval = eof ?
	// EXECUTION_FAILURE : EXECUTION_SUCCESS;", shell.h:52 "#define
	// EXECUTION_FAILURE 1".
	assert_eq!(measured.ran.output, "status=1 x=[]\n");
	assert!(!measured.watched, "cancelled by the watchdog");
	assert!(
		measured.grew < STREAMED_MAX,
		"the peak resident set grew by {} MiB",
		measured.grew_mib()
	);
}

/// Defect 3: a line past [`INPUT_MAX`] fails with bash's read error (status
/// 1, nothing assigned). Before, it was read to its end.
#[test]
fn read_of_a_line_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = big_file(INPUT_MAX);
	let ran = run_bounded(
		"read x < big; echo \"status=$? len=${#x}\"",
		Some(dir.path()),
		CancelToken::default(),
	);
	assert!(ran.output.contains(&format!("read: {TOO_LONG}")), "{:?}", ran.output);
	// 1 on a read error: bash 5.3 builtins/read.def:909-913 (builtin_error "read
	// error", then EXECUTION_FAILURE), shell.h:52 "#define EXECUTION_FAILURE 1".
	assert!(ran.output.ends_with("status=1 len=0\n"), "{:?}", ran.output);
}

/// The engine's own limit, [`DEFAULT_INPUT_MAX`], and its message hold in a
/// session without the test hook, as the tool starts one: every other row
/// runs at [`INPUT_MAX`]. `$(< zeros)` of zeros one byte past the default
/// fails with [`DEFAULT_TOO_LONG`] and a non-zero status, and keeps
/// nothing. The zeros are a sparse file, so the row writes no 256 MiB
/// fixture; `read` of a line that long took 10.6 s (platform checks run
/// 53049832563), the longest of these rows.
#[test]
fn the_engines_default_limit_holds_without_the_test_hook() {
	super::read_runaway_kit::alone!();
	// The engine's own default, in place of the small limit `alone!` set.
	crate::session::TEST_INPUT_LIMIT.store(0, std::sync::atomic::Ordering::Relaxed);
	let dir = tempfile::tempdir().expect("temp dir");
	super::read_runaway_kit::zeros(dir.path(), "zeros", DEFAULT_INPUT_MAX + 1);
	let ran = run_bounded(
		"x=$(< zeros); echo \"comsub=$? len=${#x}\"",
		Some(dir.path()),
		CancelToken::default(),
	);
	let out = &ran.output;
	assert!(out.contains(DEFAULT_TOO_LONG), "{out:?}");
	assert!(out.contains(" len=0\n"), "{out:?}");
	// Non-zero only, as in `whole_input_reads_past_the_limit_fail`.
	assert!(
		number_after(out, "comsub=").is_some_and(|status| status != 0),
		"the substitution's status is 0: {out:?}"
	);
}

/// The probe limit holds for `mapfile`, `$(< file)` and `.` too. `$(< file)`
/// past the limit is empty with a non-zero status (before, status 0).
#[test]
fn whole_input_reads_past_the_limit_fail() {
	super::read_runaway_kit::alone!();
	let dir = big_file(INPUT_MAX);
	let ran = run_bounded(
		"mapfile a < big; echo \"mapfile=$? n=${#a[@]}\"\nx=$(< big); echo \"comsub=$? \
		 len=${#x}\"\n. ./big; echo \"source=$?\"",
		Some(dir.path()),
		CancelToken::default(),
	);
	let out = &ran.output;
	assert!(out.contains(&format!("mapfile: {TOO_LONG}")), "{out:?}");
	// 1: the contract's status for mapfile's read error, as at c4b40f06. Bash's
	// own mapfile (builtins/mapfile.def:187-219) stops at a failed zgetline and
	// returns EXECUTION_SUCCESS; 1 is EXECUTION_FAILURE (shell.h:52), as
	// read.def:913 returns.
	assert!(out.contains("mapfile=1 n=0\n"), "{out:?}");
	assert!(out.contains(&format!("line 2: {TOO_LONG}\ncomsub=")), "{out:?}");
	assert!(out.contains(" len=0\n"), "{out:?}");
	// Non-zero only: the contract asks a non-zero status here, not a value.
	assert!(
		number_after(out, "comsub=").is_some_and(|status| status != 0),
		"the substitution's status is 0: {out:?}"
	);
	assert!(out.contains(&format!("big: {TOO_LONG}")), "{out:?}");
	// 1: bash 5.3 builtins/evalfile.c:173-176 (a failed read goes to
	// file_error_and_exit) and :129 (with FEVAL_BUILTIN, set by source_file, it
	// returns EXECUTION_FAILURE, 1 in shell.h:52); source.def:36 "fails if
	// FILENAME cannot be read".
	assert!(out.contains("source=1\n"), "{out:?}");
}

/// The number printed after the last `key` in `text` (`status=` and the
/// like); `None` when there is none.
pub(super) fn number_after(text: &str, key: &str) -> Option<i64> {
	let at = text.rfind(key)? + key.len();
	let digits: String = text[at..]
		.chars()
		.take_while(|c| c.is_ascii_digit() || *c == '-')
		.collect();
	digits.parse().ok()
}

/// How long a row over input that never ends lets the run go on before it
/// cancels it ([`super::read_runaway_kit::run_measured_until`]). At
/// [`INPUT_MAX`] the run fails at the limit in about two seconds, `mapfile`
/// reading a byte at a time; a run with no limit is cancelled here, inside
/// [`BOUND`], and fails at the message, not at the bound.
const ENDLESS_STOP: Duration = Duration::from_secs(20);

/// `mapfile` of input that never ends reaches the limit and fails, in
/// a bounded time.
#[cfg(unix)]
#[test]
fn mapfile_of_an_endless_fd_fails_at_the_limit() {
	super::read_runaway_kit::alone!();
	use super::read_runaway_kit::{WATCH_CAP, run_measured_until};
	let measured = run_measured_until(
		"mapfile a < /dev/zero; echo \"status=$? n=${#a[@]}\"",
		None,
		WATCH_CAP,
		Some(ENDLESS_STOP),
	);
	let out = &measured.ran.output;
	assert!(out.contains(&format!("mapfile: {TOO_LONG}")), "{out:?}");
	// 1: the contract's status for mapfile's read error (see
	// `whole_input_reads_past_the_limit_fail`; bash's own mapfile.def:219
	// returns 0).
	assert!(out.ends_with("status=1 n=0\n"), "{out:?}");
}

/// `.` of a descriptor on a device that never ends (`/dev/zero`, through
/// `/dev/fd/3`) fails at the limit in a bounded time. A device queues
/// nothing for a later reader, so the refusal drains nothing of its line;
/// a drain of `/dev/zero` to a newline would never end.
#[cfg(unix)]
#[test]
fn source_of_an_endless_fd_fails_at_the_limit() {
	super::read_runaway_kit::alone!();
	use super::read_runaway_kit::{WATCH_CAP, run_measured_until};
	let measured = run_measured_until(
		"exec 3< /dev/zero; . /dev/fd/3; echo \"status=$?\"",
		None,
		WATCH_CAP,
		Some(ENDLESS_STOP),
	);
	let out = &measured.ran.output;
	assert!(out.contains(TOO_LONG), "{out:?}");
	// 1, as for `.` of a file past the limit
	// (`whole_input_reads_past_the_limit_fail`).
	assert!(out.ends_with("status=1\n"), "{out:?}");
}
