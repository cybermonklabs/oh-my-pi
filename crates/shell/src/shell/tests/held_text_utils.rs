#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "one import list for the lane's rows; some rows are Unix-only"
)]
//! Rows of the in-process utilities that hold a whole input or a whole line
//! (`sort` with `--files0-from`, `tac`, `head`, `tail`, `uniq`, `comm`,
//! `paste`, `uptime`): past the input limit each fails with the named error
//! and GNU's status, and the peak resident set grows by less than the limit
//! plus 64 MiB ([`HELD_MAX`]). Each row runs at the small limit `alone!`
//! sets ([`INPUT_MAX`], 4 MiB), over [`PAST`] (128 MiB) of input. Moved
//! from E9's `read_runaway_held` (c0315fc5); the shared helpers are in
//! `read_runaway_kit`.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use super::{
	read_runaway_kit::{
		DIFF_EXIT_TROUBLE, EXIT_FAILURE, Fixture, HALF, HELD_MAX, JQ_ERROR_SYSTEM, LINE, Measured,
		PAST, SED_EXIT_PANIC, SED_EXIT_SPACE, SORT_FAILURE, STREAMED_MAX, WATCH_CAP,
		assert_failed_bounded, assert_streams, assert_xs_fails, lines, peak_resets, resident_now,
		run_measured, run_measured_until, xs, zeros,
	},
	read_runaway_rest::{INPUT_MAX, TOO_LONG, number_after, run_bounded, shown},
	*,
};

/// How long a row on an endless input runs before it stops the run itself
/// (as `read_runaway_rest`'s endless rows do): past the watchdog's
/// [`WATCH_CAP`], or under a load that grows the input slowly, a row whose
/// limit is removed still ends within the run bound and fails at its
/// message, not at the bound.
const ENDLESS_STOP: std::time::Duration = std::time::Duration::from_secs(20);

/// F2: the in-process `tac` reads its input to the end: past the limit it
/// fails. Before, it kept all of it (538 MiB for 512 MiB of input).
#[test]
fn tac_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | tac > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(EXIT_FAILURE),
	);
}

/// F2: the in-process `tail -n 1` of one line past the limit fails. Before,
/// it kept the line (541 MiB for a line of 512 MiB).
#[test]
fn tail_of_a_line_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | tail -n 1 > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(EXIT_FAILURE),
	);
}

/// F2: the in-process `sort` of input past the limit fails. Before, it kept
/// all of it (539 MiB for 512 MiB of input).
#[test]
fn sort_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | sort > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(SORT_FAILURE),
	);
}

/// F2: the in-process `uniq` of a line past the limit fails. Before, it
/// kept the line (538 MiB for a line of 512 MiB).
#[test]
fn uniq_of_a_line_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | uniq > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(EXIT_FAILURE),
	);
}

/// F2: the in-process `head -n -1` (all but the last line) of a line past
/// the limit, from a pipe, fails. Before, it kept the line.
#[test]
fn head_of_a_line_past_the_limit_from_a_pipe_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | head -n -1 > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(EXIT_FAILURE),
	);
}

/// F2: `head -n -1 < file` of a line past the limit fails, and the short
/// control works. Before, on Windows a 384 MiB line grew the peak working
/// set by 385 MiB and `head` exited 0.
#[test]
fn head_of_a_line_past_the_limit_from_a_file_fails() {
	super::read_runaway_kit::alone!();
	let dir = xs();
	fs::write(dir.path().join("short"), "one\ntwo\n").expect("write short");
	let control = run_bounded(
		r#"PATH=/definitely-missing head -n -1 < short; echo "status=$?""#,
		Some(dir.path()),
		CancelToken::default(),
	);
	// 0: GNU coreutils manual, "Exit status": "an exit status of zero indicates
	// success"; `head` is not among its exceptions.
	assert_eq!(control.output, "one\nstatus=0\n");
	let measured = run_measured(
		r#"PATH=/definitely-missing head -n -1 < xs > /dev/null; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(EXIT_FAILURE));
}

/// F2: `sort --files0-from=-` reads its list of names from stdin to the
/// end before it parses them: a name past the limit fails. Before, it kept
/// all of stdin.
#[test]
fn sort_files0_from_stdin_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing sort --files0-from=- < xs > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(SORT_FAILURE),
	);
}

/// F2: `sort --files0-from=FILE` splits the named file at NULs with no
/// limit: a name past the limit fails.
#[test]
fn sort_files0_from_a_file_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing sort --files0-from=xs > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(SORT_FAILURE),
	);
}

/// F2: the in-process `uptime FILE` holds the login-records file whole:
/// past the limit it fails with GNU's status for a failed `read_utmp`, 1
/// (GNU coreutils 9.5 src/uptime.c:129-133, :139), and prints no report.
/// Before, it read all of a regular file (on Windows none of it) and
/// reported it as a file of no users.
#[test]
fn uptime_of_a_file_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	zeros(dir.path(), "zeros", PAST);
	let measured = run_measured(
		r#"PATH=/definitely-missing uptime zeros; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(EXIT_FAILURE));
}

/// F2, the limit is the engine's own: a session whose engine keeps at most
/// 1 MiB in one read (`EngineConfig::input_limit`, set through the test
/// hook [`TEST_INPUT_LIMIT`](crate::session::TEST_INPUT_LIMIT)) gives its
/// utilities that limit. `uniq` of a 2 MiB line fails at 1 MiB with GNU
/// uniq's status for a failed read, 1; a line of 512 KiB passes. Before, the
/// utilities held any line; with a limit of their own (256 MiB) they would
/// hold this one.
#[test]
fn uniq_holds_at_most_the_engines_own_limit() {
	super::read_runaway_kit::alone!();
	// This process runs this test alone: no other test's session sees it.
	crate::session::TEST_INPUT_LIMIT.store(1 << 20, std::sync::atomic::Ordering::Relaxed);
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "short")
		.repeat(b"y", (1 << 19) - 1)
		.bytes(b"\n")
		.done();
	Fixture::create(dir.path(), "long")
		.repeat(b"x", (2 << 20) - 1)
		.bytes(b"\n")
		.done();
	let ran = run_bounded(
		r#"PATH=/definitely-missing; uniq short > /dev/null; echo "short=$?"; uniq long > /dev/null; echo "long=$?""#,
		Some(dir.path()),
		CancelToken::default(),
	);
	let output = shown(&ran.output);
	assert!(ran.output.contains("short=0\n"), "{output}");
	assert!(
		ran.output
			.contains("uniq: long: input exceeds 1 MiB, the most a read keeps"),
		"{output}"
	);
	assert!(ran.output.contains("long=1\n"), "{output}");
}

/// A directory holding `a` and `b`, each one line of [`HALF`] bytes: `x`s
/// in `a`, `y`s in `b`, each ending in a newline.
fn two_long_lines() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "a")
		.repeat(b"x", HALF - 1)
		.bytes(b"\n")
		.done();
	Fixture::create(dir.path(), "b")
		.repeat(b"y", HALF - 1)
		.bytes(b"\n")
		.done();
	dir
}

/// `command`, in a directory holding [`two_long_lines`], fails past the
/// limit with GNU coreutils' status for a failed read, [`EXIT_FAILURE`]
/// ([`assert_failed_bounded`]).
fn assert_two_long_lines_fail(command: &str) {
	let dir = two_long_lines();
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	assert_failed_bounded(&measured, TOO_LONG, Some(EXIT_FAILURE));
}

/// F2, the limit counts all one command holds: `comm a b` keeps a line of
/// each file at once, two lines of [`HALF`] (five eighths of the limit
/// each). Past the limit it fails as one line past it does. A limit for
/// each line alone lets it hold both.
#[test]
fn comm_of_two_lines_past_the_limit_together_fails() {
	super::read_runaway_kit::alone!();
	assert_two_long_lines_fail(
		r#"PATH=/definitely-missing; comm a b > /dev/null; echo "status=$?""#,
	);
}

/// F2, as [`comm_of_two_lines_past_the_limit_together_fails`]: `paste a b`
/// joins a line of each file, two lines of [`HALF`].
#[test]
fn paste_of_two_lines_past_the_limit_together_fails() {
	super::read_runaway_kit::alone!();
	assert_two_long_lines_fail(
		r#"PATH=/definitely-missing; paste a b > /dev/null; echo "status=$?""#,
	);
}

/// F2 on an endless input: `head -n -1 /dev/zero` (one line that never
/// ends) fails at the limit by itself. Before, it grew until cancelled
/// (321 MiB in 4 s). Unix only: Windows has no `/dev/zero`.
#[cfg(unix)]
#[test]
fn head_of_an_endless_line_fails_at_the_limit() {
	super::read_runaway_kit::alone!();
	let measured = run_measured_until(
		r#"PATH=/definitely-missing head -n -1 /dev/zero > /dev/null; echo "status=$?""#,
		None,
		WATCH_CAP,
		Some(ENDLESS_STOP),
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(EXIT_FAILURE));
}

/// F2 on an endless input: `sort --files0-from=- < /dev/zero` ends by
/// itself with [`SORT_FAILURE`] (2; for the limit, or for the first
/// zero-length name, as GNU `sort` reports it) and bounded memory. Before, it
/// read stdin to the end and grew until cancelled (327 MiB in 4 s). Unix only:
/// Windows has no `/dev/zero`.
#[cfg(unix)]
#[test]
fn sort_files0_from_endless_stdin_ends() {
	super::read_runaway_kit::alone!();
	let measured = run_measured_until(
		r#"PATH=/definitely-missing sort --files0-from=- < /dev/zero > /dev/null; echo "status=$?""#,
		None,
		WATCH_CAP,
		Some(ENDLESS_STOP),
	);
	let out = shown(&measured.ran.output);
	assert_eq!(
		number_after(&measured.ran.output, "status="),
		Some(SORT_FAILURE),
		"watched {}: {out}",
		measured.watched
	);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert!(measured.grew < HELD_MAX, "grew {} MiB", measured.grew_mib());
}

/// Control: `tail -n 2` of [`PAST`] bytes of short lines from a pipe keeps
/// two lines.
#[test]
fn tail_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | tail -n 2 > out; echo "status=$?""#,
		2 * LINE as u64,
	);
}

/// Control: `head -n -2` of [`PAST`] bytes of short lines from a pipe keeps
/// two lines.
#[test]
fn head_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | head -n -2 > out; echo "status=$?""#,
		(PAST - 2 * LINE) as u64,
	);
}

/// Control: `uniq` of [`PAST`] bytes of equal short lines from a pipe keeps
/// one line.
#[test]
fn uniq_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | uniq > out; echo "status=$?""#,
		LINE as u64,
	);
}
