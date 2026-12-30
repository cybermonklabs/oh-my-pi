#![allow(dead_code, unused_imports, unused_macros)]
//! The two reviews' rows that held at the fix's first round, moved here:
//! the `read -t` timer and the line limit kept across continuation lines,
//! the deadline and cancel on pipes and regular files (every platform),
//! the limit of `mapfile -n` and of `.`, `timeout` of a held native pipe,
//! and memory controls. Their findings, changed to assert the fix, are in
//! `read_runaway_parts` and `read_runaway_held`.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use std::time::Instant;

#[cfg(unix)]
use super::{read_runaway::assert_stopped, read_runaway_kit::run_measured_until};
use super::{
	read_runaway::{INPUT_MAX, TOO_LONG, aborted_after, assert_idle, run_bounded, shown},
	read_runaway_kit::{Fixture, run_measured, zeros},
	*,
};

/// The `read -t` deadline runs from the start of the read through every
/// continuation line (the timer is kept for the next part). Lines that
/// come 0.1 s apart for 3 s: bash ends the read at 1 s with status 142. A
/// timer started again for each part never fires.
#[test]
fn read_t_deadline_holds_across_trickled_continuation_lines() {
	super::read_runaway_kit::alone!();
	let ran = run_bounded(
		r#"i=0; while [ $i -lt 30 ]; do printf 'a\\\n'; sleep 0.1; i=$((i+1)); done | { read -t 1 x; echo "status=$?"; }"#,
		None,
		CancelToken::default(),
	);
	// 142: bash 5.3 builtins/read.def:552 "retval = 128+SIGALRM;" (SIGALRM is
	// 14).
	assert!(ran.output.contains("status=142\n"), "after {:?}: {:?}", ran.elapsed, ran.output);
}

/// The line limit counts every continuation line: 255 MiB, `\` newline,
/// then 2 MiB more fail as one line past [`INPUT_MAX`] does, although no
/// part passes the limit.
#[test]
fn read_of_continuation_lines_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "two")
		.repeat(b"x", INPUT_MAX - (1 << 20))
		.bytes(b"\\\n")
		.repeat(b"x", 2 << 20)
		.bytes(b"\n")
		.done();
	let ran = run_bounded(
		"read x < two; echo \"status=$? len=${#x}\"",
		Some(dir.path()),
		CancelToken::default(),
	);
	assert!(
		ran.output
			.contains(&format!("read: read error: 0: {TOO_LONG}")),
		"{:?}",
		ran.output
	);
	// 1 on a read error: bash 5.3 builtins/read.def:909-913 (builtin_error "read
	// error", then EXECUTION_FAILURE), shell.h:52 "#define EXECUTION_FAILURE 1".
	assert!(ran.output.ends_with("status=1 len=0\n"), "{:?}", ran.output);
}

/// `read -t` of a pipe that never runs dry ends at its deadline, on every
/// platform (the `/dev/zero` rows run only on unix).
#[test]
fn read_t_ends_at_its_deadline_on_a_pipe_that_never_runs_dry() {
	super::read_runaway_kit::alone!();
	let ran = run_bounded(
		r#"PATH=/definitely-missing; yes x | tr -d '\n' | { read -t 1 x; echo "status=$?"; }"#,
		None,
		CancelToken::default(),
	);
	// 142: bash 5.3 builtins/read.def:552 "retval = 128+SIGALRM;" (SIGALRM is
	// 14).
	assert!(ran.output.contains("status=142\n"), "after {:?}: {}", ran.elapsed, shown(&ran.output));
}

/// `command` in `cwd`, cancelled 1 s after it starts: once the run
/// reports, the process is idle. (The script may have ended before the
/// cancel; then it is idle too.)
fn assert_cancel_idle(command: &str, cwd: Option<&std::path::Path>) {
	let ran = run_bounded(command, cwd, aborted_after(Duration::from_secs(1)));
	eprintln!(
		"{command}: reported after {:?}, {} bytes of output, {:?}",
		ran.elapsed,
		ran.output.len(),
		ran.result
	);
	assert_idle(command);
}

/// A cancel ends a `read` of a pipe that never runs dry, on every
/// platform: the process is idle once the run reported.
#[test]
fn a_cancel_ends_a_read_of_a_pipe_that_never_runs_dry() {
	super::read_runaway_kit::alone!();
	assert_cancel_idle(
		r"PATH=/definitely-missing; yes x | tr -d '\n' | { read x; echo after; }",
		None,
	);
}

/// `read -t`'s deadline runs from the start of the read even when input is
/// there at the first read (bash's alarm): the pipe fills while `sleep`
/// runs, so the read never waits. On every platform.
#[test]
fn read_t_deadline_starts_with_the_read_on_a_full_pipe() {
	super::read_runaway_kit::alone!();
	let ran = run_bounded(
		r#"PATH=/definitely-missing; yes x | tr -d '\n' | { sleep 1; read -t 1 x; echo "status=$?"; }"#,
		None,
		CancelToken::default(),
	);
	// 142: bash 5.3 builtins/read.def:552 "retval = 128+SIGALRM;" (SIGALRM is
	// 14).
	assert!(ran.output.contains("status=142\n"), "after {:?}: {}", ran.elapsed, shown(&ran.output));
}

/// `mapfile` with a count fails past the limit as `mapfile` without one
/// does.
#[test]
fn mapfile_with_a_count_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "big")
		.repeat(b"x", INPUT_MAX + 1)
		.done();
	for count in [1, 2] {
		let ran = run_bounded(
			&format!("mapfile -n {count} a < big; echo \"status=$? n=${{#a[@]}}\""),
			Some(dir.path()),
			CancelToken::default(),
		);
		eprintln!("mapfile -n {count}: {:?}", ran.elapsed);
		assert!(
			ran.output
				.contains(&format!("mapfile: read error: 0: {TOO_LONG}")),
			"-n {count}: {:?}",
			ran.output
		);
		// 1: the contract's status for mapfile's read error, as at c4b40f06
		// (bash's own mapfile.def:219 returns 0); 1 is EXECUTION_FAILURE,
		// shell.h:52.
		assert!(ran.output.ends_with("status=1 n=0\n"), "-n {count}: {:?}", ran.output);
	}
}

/// A cancel ends a `read` of a regular file, on every platform: a regular
/// file never makes a read wait, so the read sees the cancel only at its
/// turn's end. `2 * INPUT_MAX` NULs (one held byte) take many seconds.
#[test]
fn a_cancel_ends_a_read_of_a_regular_file() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	zeros(dir.path(), "zeros", 2 * INPUT_MAX);
	assert_cancel_idle("read x < zeros; echo after", Some(dir.path()));
}

/// `command`, in a directory holding `zeros` (`2 * INPUT_MAX` NULs, no
/// newline), grows the peak resident set by less than 1.5 [`INPUT_MAX`].
fn assert_zeros_held_bounded(command: &str) {
	let dir = tempfile::tempdir().expect("temp dir");
	zeros(dir.path(), "zeros", 2 * INPUT_MAX);
	let measured = run_measured(command, Some(dir.path()), 640 << 20);
	assert!(!measured.watched, "{command}: cancelled by the watchdog");
	assert!(
		measured.grew < INPUT_MAX + INPUT_MAX / 2,
		"{command}: the peak resident set grew by {} MiB for {} MiB of input",
		measured.grew_mib(),
		(2 * INPUT_MAX) >> 20
	);
}

/// Control: `$(< file)` holds at most [`INPUT_MAX`].
#[test]
fn comsub_of_a_file_holds_bounded() {
	super::read_runaway_kit::alone!();
	assert_zeros_held_bounded("x=$(< zeros); echo \"len=${#x}\"");
}

/// Control: `wc -l` streams.
#[test]
fn wc_of_long_input_holds_bounded() {
	super::read_runaway_kit::alone!();
	assert_zeros_held_bounded("PATH=/definitely-missing; cat zeros | wc -l");
}

/// `.` of a named file past the limit fails with the named error (status
/// 1); a small file sources.
#[test]
fn source_of_a_named_file_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "big")
		.bytes(b"#")
		.repeat(b"x", INPUT_MAX)
		.done();
	fs::write(dir.path().join("small"), "echo source-control\n").expect("write small");
	let ran = run_bounded(
		". ./small; echo \"small=$?\"; . ./big; echo \"big=$?\"",
		Some(dir.path()),
		CancelToken::default(),
	);
	// small=0: `.` returns the status of the last command it ran (bash.1, ".":
	// "returns the exit status of the last command executed from filename"),
	// `echo`'s 0. big=1: bash 5.3 builtins/evalfile.c:173-176 and :129 (a file
	// that cannot be read returns EXECUTION_FAILURE, 1 in shell.h:52);
	// source.def:36 "fails if FILENAME cannot be read".
	assert!(ran.output.starts_with("source-control\nsmall=0\n"), "{:?}", ran.output);
	assert!(ran.output.contains(TOO_LONG), "{:?}", ran.output);
	assert!(ran.output.ends_with("big=1\n"), "{:?}", ran.output);
}

/// `timeout 1 head -n 2` of a native pipe whose writer stays open ends at
/// its deadline (status 124); a complete line before it returns 0.
#[tokio::test(flavor = "multi_thread")]
async fn timeout_ends_head_of_a_held_native_pipe() {
	use std::io::Write as _;

	let mut session = default_session().await;
	let (reader, writer) = pipe_to_files("held stdin control").expect("pipe");
	(&writer).write_all(b"control\n").expect("seed the control");
	let control = tempfile::tempfile().expect("capture control");
	let params = TestStdio::null().stdin(&reader).stdout(&control);
	let completed = time::timeout(
		Duration::from_secs(5),
		session.run_test("PATH=/definitely-missing timeout 2 head -n 1", &params),
	)
	.await
	.expect("a complete line returns while the writer is held")
	.expect("run control");
	// 0: GNU coreutils manual, "timeout invocation": "the exit status of command
	// otherwise"; "Exit status": zero indicates success (`head` is not an
	// exception).
	assert_eq!(exit_code(&completed), 0);
	assert_eq!(read_capture(&control), "control\n");

	let output = tempfile::tempfile().expect("capture blocked read");
	let (second_reader, second_writer) = pipe_to_files("held stdin").expect("pipe");
	(&second_writer)
		.write_all(b"x\n")
		.expect("seed the blocked read");
	let params = TestStdio::null().stdin(&second_reader).stdout(&output);
	let run = session.run_test("PATH=/definitely-missing timeout 1 head -n 2", &params);
	tokio::pin!(run);
	let started = Instant::now();
	if let Ok(result) = time::timeout(Duration::from_secs(5), &mut run).await {
		let result = result.expect("run");
		eprintln!(
			"returned {} after {:?} with the writer held",
			exit_code(&result),
			started.elapsed()
		);
		// 124: GNU coreutils manual, "timeout invocation": "124 if command times
		// out, and --preserve-status is not specified".
		assert_eq!(exit_code(&result), 124);
		assert!(started.elapsed() >= Duration::from_millis(800));
	} else {
		drop(second_writer);
		let closed = time::timeout(Duration::from_secs(5), &mut run)
			.await
			.expect("the run ends once the writer closes")
			.expect("run after the writer closed");
		panic!(
			"timeout 1 did not end head within 5 s with the writer held; closing it returned {} \
			 after {:?} (output {:?})",
			exit_code(&closed),
			started.elapsed(),
			read_capture(&output)
		);
	}
}

/// `command`, cancelled after 2 s, streams an endless input: the peak
/// resident set grows by less than 64 MiB, and the process is idle once
/// the run reported.
#[cfg(unix)]
fn assert_endless_streams(command: &str) {
	let measured = run_measured_until(command, None, 640 << 20, Some(Duration::from_secs(2)));
	assert!(!measured.watched, "{command}: cancelled by the watchdog");
	assert!(measured.grew < 64 << 20, "{command}: grew {} MiB", measured.grew_mib());
	assert_stopped(&measured.ran, command);
}

/// Control: `head -c -1` streams `/dev/zero` (all but the last byte holds
/// one byte). Unix only: Windows has no `/dev/zero`.
#[cfg(unix)]
#[test]
fn head_c_of_an_endless_file_streams() {
	super::read_runaway_kit::alone!();
	assert_endless_streams("PATH=/definitely-missing head -c -1 /dev/zero > /dev/null; echo after");
}

/// Control: `cat` streams a redirected `/dev/zero`. Unix only: Windows has
/// no `/dev/zero`.
#[cfg(unix)]
#[test]
fn cat_of_an_endless_stdin_streams() {
	super::read_runaway_kit::alone!();
	assert_endless_streams("PATH=/definitely-missing cat < /dev/zero > /dev/null; echo after");
}
