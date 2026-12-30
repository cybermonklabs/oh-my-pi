#![allow(dead_code, unused_imports, unused_macros)]
//! Commands stopped by the run's deadline or a cancel through the one
//! check of the fix (`probe::pace`: the control word and the turn, between
//! every two parts of a builtin and before every read): an in-process
//! producer that never waits (`yes` or `seq` writing to the null device), a
//! `read` that waits on input that never comes (a pipe from `sleep`, a FIFO
//! with no writer), and a loop of reads of input that never ends. The
//! in-process `cat` and `head` reading a regular file that is always ready
//! (a sparse 1 TiB file, on every platform) stop at a cancel and at their
//! own `timeout`, whether the file is an operand or stdin.
//!
//! The bound for each: the run reports within [`REPORT_SLACK`] (1 s) of
//! its deadline or cancel, the script goes no further (no `after`), and
//! the process is idle (< 500 ms of CPU in the 2 s after the run reported).
//! The slack is less than `CANCEL_RUN_GRACE` (2 s; 5 s on Windows), the most
//! a stopped run waits for its command before it drops it and reports: a
//! run that reports within the slack had its command stop, and did not
//! leave it running, or blocked with no CPU, behind a dropped task.

use super::{
	read_runaway::{Ran, aborted_after, assert_idle, assert_stopped, run_bounded, shown},
	read_runaway_kit::sparse,
	*,
};

/// When the deadline or the cancel comes: 1 s after the run starts.
const STOP: Duration = Duration::from_secs(1);

/// The most a run may take to report after its deadline or cancel.
const REPORT_SLACK: Duration = Duration::from_secs(1);

// The slack is shorter than the grace, so a run that reports within it
// had its command stop: a dropped one reports only at the grace.
const _: () = assert!(REPORT_SLACK.as_millis() < CANCEL_RUN_GRACE.as_millis());

/// `ran` of `command` reported within [`REPORT_SLACK`] of [`STOP`].
fn assert_reported_in_time(ran: &Ran, command: &str) {
	eprintln!("{command}: reported after {:?}, {:?}", ran.elapsed, ran.result);
	assert!(
		ran.elapsed <= STOP + REPORT_SLACK,
		"{command}: reported after {:?}, more than {:?} after the stop at {STOP:?} (the grace is \
		 {CANCEL_RUN_GRACE:?}): {:?} {}",
		ran.elapsed,
		REPORT_SLACK,
		ran.result,
		shown(&ran.output)
	);
}

/// `command`, under a run deadline of [`STOP`], reports a timeout within
/// [`REPORT_SLACK`] of it, goes no further and leaves the process idle.
fn assert_deadline_stops(command: &str) {
	let ran = run_bounded(command, None, CancelToken::with_timeout(Some(STOP)));
	assert!(ran.result.timed_out, "{command}: no timeout: {:?} {}", ran.result, shown(&ran.output));
	assert_reported_in_time(&ran, command);
	assert_stopped(&ran, command);
}

/// `command` in `cwd`, cancelled [`STOP`] after it starts, reports within
/// [`REPORT_SLACK`] of the cancel, goes no further and leaves the process
/// idle.
fn assert_cancel_stops(command: &str, cwd: Option<&std::path::Path>) {
	let ran = run_bounded(command, cwd, aborted_after(STOP));
	assert_reported_in_time(&ran, command);
	assert_stopped(&ran, command);
}

/// The in-process `yes` writing to the null device never waits for its
/// reader. The run's deadline ends it: a timeout within 1 s of the
/// deadline, an idle process.
#[test]
fn the_deadline_ends_yes_to_the_null_device() {
	super::read_runaway_kit::alone!();
	assert_deadline_stops("PATH=/definitely-missing; yes > /dev/null; echo after");
}

/// As [`the_deadline_ends_yes_to_the_null_device`], for a cancel.
#[test]
fn a_cancel_ends_yes_to_the_null_device() {
	super::read_runaway_kit::alone!();
	assert_cancel_stops("PATH=/definitely-missing; yes > /dev/null; echo after", None);
}

/// The in-process `seq` of 10^15 numbers to the null device never waits:
/// the run's deadline ends it within 1 s, and the process is idle.
#[test]
fn the_deadline_ends_seq_to_the_null_device() {
	super::read_runaway_kit::alone!();
	assert_deadline_stops(
		"PATH=/definitely-missing; seq 1 1000000000000000 > /dev/null; echo after",
	);
}

/// As [`the_deadline_ends_seq_to_the_null_device`], for a cancel.
#[test]
fn a_cancel_ends_seq_to_the_null_device() {
	super::read_runaway_kit::alone!();
	assert_cancel_stops(
		"PATH=/definitely-missing; seq 1 1000000000000000 > /dev/null; echo after",
		None,
	);
}

/// omp 19's `cancel_stops_an_endless_read`: the run's deadline ends `read`
/// of `/dev/zero`, whose input never runs out and never waits, within 1 s
/// of the deadline, and the process is idle.
#[cfg(unix)]
#[test]
fn the_deadline_ends_a_read_of_an_always_ready_fd() {
	super::read_runaway_kit::alone!();
	assert_deadline_stops("read x < /dev/zero; echo after");
}

/// A `read` that waits on a pipe whose writer (the in-process `sleep
/// 1000`) never writes: the cancel ends the wait and the writer within
/// 1 s. A wait that went on would hold no CPU, so the bound on the report
/// is what shows it.
#[test]
fn a_cancel_ends_a_read_of_a_pipe_that_never_writes() {
	super::read_runaway_kit::alone!();
	assert_cancel_stops("PATH=/definitely-missing; { sleep 1000; } | read x; echo after", None);
}

/// A loop of reads of a pipe that never runs dry (`yes`): each `read`
/// ends at its line, so only the cancel ends the loop, within 1 s.
#[test]
fn a_cancel_ends_a_loop_of_reads_of_yes() {
	super::read_runaway_kit::alone!();
	assert_cancel_stops(
		"PATH=/definitely-missing; yes | while read x; do :; done; echo after",
		None,
	);
}

/// A directory holding `huge`: 1 TiB of NULs in a sparse file
/// ([`sparse`]), a regular file that is always ready, on every platform.
fn huge() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	sparse(dir.path(), "huge");
	dir
}

/// A cancel ends the in-process `cat` and `head -c -1` reading a huge
/// regular file named as an operand: the host file's reads look at the
/// run's cancel. Each reports within 1 s of the cancel and leaves the
/// process idle. A read that ignored the cancel would go on through 1 TiB.
/// The unix rows on `/dev/zero` show the same; this one runs on Windows
/// too.
#[test]
fn a_cancel_ends_cat_and_head_of_a_huge_file() {
	super::read_runaway_kit::alone!();
	let dir = huge();
	for command in [
		"PATH=/definitely-missing cat huge > /dev/null; echo after",
		"PATH=/definitely-missing head -c -1 huge > /dev/null; echo after",
	] {
		assert_cancel_stops(command, Some(dir.path()));
	}
}

/// A cancel ends the in-process `cat` and `head -c -1` reading a huge
/// regular file as stdin: the builtin's stdin looks at the cancel. Each
/// reports within 1 s of the cancel and leaves the process idle, on every
/// platform.
#[test]
fn a_cancel_ends_cat_and_head_of_a_huge_stdin() {
	super::read_runaway_kit::alone!();
	let dir = huge();
	for command in [
		"PATH=/definitely-missing cat < huge > /dev/null; echo after",
		"PATH=/definitely-missing head -c -1 < huge > /dev/null; echo after",
	] {
		assert_cancel_stops(command, Some(dir.path()));
	}
}

/// `timeout 1` ends the in-process `cat` and `head -c -1` reading a huge
/// regular file, by an operand and as stdin: the command's own deadline
/// reaches the host file's reads. Status 124, the run reports within 1 s of
/// the deadline, and the process is idle, on every platform.
#[test]
fn timeout_ends_cat_and_head_of_a_huge_file() {
	super::read_runaway_kit::alone!();
	let dir = huge();
	for command in [
		"PATH=/definitely-missing timeout 1 cat huge > /dev/null; echo \"status=$?\"",
		"PATH=/definitely-missing timeout 1 head -c -1 huge > /dev/null; echo \"status=$?\"",
		"PATH=/definitely-missing timeout 1 cat < huge > /dev/null; echo \"status=$?\"",
	] {
		let ran = run_bounded(command, Some(dir.path()), CancelToken::default());
		eprintln!("{command}: reported after {:?}", ran.elapsed);
		// 124: GNU coreutils manual, "timeout invocation": "124 if command times
		// out, and --preserve-status is not specified".
		assert!(ran.output.ends_with("status=124\n"), "{command}: {}", shown(&ran.output));
		assert!(
			ran.elapsed >= STOP && ran.elapsed <= STOP + REPORT_SLACK,
			"{command}: reported after {:?}, not within {REPORT_SLACK:?} of the 1 s timeout",
			ran.elapsed
		);
		assert_idle(command);
	}
}

/// `read x < f` of a FIFO with no writer waits in its open: the cancel
/// ends it within 1 s, and once the run reported no reader is left on the
/// FIFO, so an open for writing with `O_NONBLOCK` fails with `ENXIO`
/// (POSIX.1-2024 `open`, ERRORS: "`O_NONBLOCK` is set, the named file is a
/// FIFO, `O_WRONLY` is set, and no process has the file open for reading").
/// A reader left waiting would hold no CPU. Unix only: Windows has no FIFO
/// special file (its named pipes are not files in a directory), and no
/// in-process `mkfifo` exists.
#[cfg(unix)]
#[test]
fn a_cancel_ends_a_read_of_a_fifo_with_no_writer() {
	super::read_runaway_kit::alone!();
	use std::os::unix::ffi::OsStrExt as _;

	let dir = tempfile::tempdir().expect("temp dir");
	let fifo = std::ffi::CString::new(dir.path().join("f").as_os_str().as_bytes()).expect("path");
	// SAFETY: `fifo` is a valid NUL-terminated path.
	let made = unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) };
	assert_eq!(made, 0, "mkfifo: {}", std::io::Error::last_os_error());
	assert_cancel_stops("read x < f; echo after", Some(dir.path()));
	// SAFETY: `fifo` is a valid NUL-terminated path.
	let fd = unsafe { libc::open(fifo.as_ptr(), libc::O_WRONLY | libc::O_NONBLOCK) };
	if fd >= 0 {
		// SAFETY: `fd` is the descriptor just opened. Closing it gives a reader
		// still waiting its end of file.
		unsafe { libc::close(fd) };
		panic!(
			"a reader is still open on the FIFO after the run reported: an open for writing worked"
		);
	}
	let error = std::io::Error::last_os_error();
	assert_eq!(error.raw_os_error(), Some(libc::ENXIO), "open for writing: {error}");
}
