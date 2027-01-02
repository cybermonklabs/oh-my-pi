#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "one import list for the lane's rows; some rows are Unix-only"
)]
//! Rows of the in-process `sed` and `diff`: a line past the input limit,
//! a pattern space that doubles, `s///e` output beside the hold space,
//! two files past the limit together and `diff -i`'s folded copies each
//! fail with the named error and GNU's status, within [`HELD_MAX`]. Each
//! row runs at the small limit `alone!` sets ([`INPUT_MAX`], 4 MiB). Moved
//! from E9's `read_runaway_held` and `read_runaway_utils_r5` (c0315fc5);
//! the shared helpers are in `read_runaway_kit`.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use std::time::Duration;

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
const ENDLESS_STOP: Duration = Duration::from_secs(20);

/// F2: the in-process `sed` pattern space of a line past the limit fails.
/// Before, it kept the line (538 MiB for a line of 512 MiB).
#[test]
fn sed_of_a_line_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | sed -n '$p' > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(SED_EXIT_PANIC),
	);
}

/// F2, the limit counts all one command holds: `diff a b` reads both files
/// whole, [`HALF`] each of 128-byte lines that differ in the last line. The
/// two together pass the limit, so it fails with the named error and GNU
/// `diff`'s status for trouble, [`DIFF_EXIT_TROUBLE`] (2), not the 1 of
/// files that differ.
#[test]
fn diff_of_two_files_past_the_limit_together_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	let mut line = vec![b'x'; LINE - 1];
	line.push(b'\n');
	let mut last = vec![b'y'; LINE - 1];
	last.push(b'\n');
	Fixture::create(dir.path(), "a")
		.repeat(&line, HALF / LINE)
		.done();
	Fixture::create(dir.path(), "b")
		.repeat(&line, HALF / LINE - 1)
		.bytes(&last)
		.done();
	let measured = run_measured(
		r#"PATH=/definitely-missing; diff a b > /dev/null; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(DIFF_EXIT_TROUBLE));
}

/// F2 on an endless operand: `diff a /dev/zero` holds the second operand
/// beside the first only up to the limit, then fails with the named error and
/// [`DIFF_EXIT_TROUBLE`] (2), within [`HELD_MAX`]. Without the bound on each
/// operand's read it reads until the watchdog cancels it (counting the pair
/// after both reads cannot stop a read that never ends). Unix only: Windows
/// has no `/dev/zero`.
#[cfg(unix)]
#[test]
fn diff_of_an_endless_operand_fails_at_the_limit() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "a").bytes(b"a\n").done();
	let measured = run_measured_until(
		r#"PATH=/definitely-missing; diff a /dev/zero > /dev/null; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
		Some(ENDLESS_STOP),
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(DIFF_EXIT_TROUBLE));
}

/// The most `sed`'s doubling substitution may grow the peak resident set:
/// it builds the new pattern space beside the old, so the limit more than
/// [`HELD_MAX`].
const SUBSTITUTED_MAX: usize = HELD_MAX + INPUT_MAX;

/// F2: a substitution that doubles the pattern space at each turn
/// (`:a;s/.*/&&/;ba`) of one short line fails once the pattern space would
/// pass the limit: the named error and [`SED_EXIT_SPACE`] (1). The new pattern
/// space is built beside the old one, so the peak resident set may grow by
/// up to [`SUBSTITUTED_MAX`]. With no limit on what a substitution builds,
/// it doubles until the watchdog cancels it.
#[test]
fn sed_of_a_doubling_pattern_space_fails() {
	if super::read_runaway_kit::skips_for_unoptimized_dependencies("the regex crate's match of `.*`")
	{
		return;
	}
	super::read_runaway_kit::alone!();
	let measured = run_measured(
		r#"PATH=/definitely-missing; echo x | sed ':a;s/.*/&&/;ba' > /dev/null; echo "status=$?""#,
		None,
		WATCH_CAP,
	);
	let out = shown(&measured.ran.output);
	assert!(
		measured.ran.output.contains(TOO_LONG),
		"no {TOO_LONG:?} (watched {}): {out}",
		measured.watched
	);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert_eq!(number_after(&measured.ran.output, "status="), Some(SED_EXIT_SPACE), "{out}");
	assert!(
		measured.grew < SUBSTITUTED_MAX,
		"the peak resident set grew by {} MiB",
		measured.grew_mib()
	);
}

/// Control: `sed -n '$p'` of [`PAST`] bytes of short lines from a pipe keeps
/// one line.
#[test]
fn sed_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | sed -n '$p' > out; echo "status=$?""#,
		LINE as u64,
	);
}

// ── diff -i: the case-folded copies ─────────────────────────────────────

/// The length of the one line of each file of the `diff -i` row: nine
/// thirty-seconds of the limit.
const FOLDED_LINE: usize = INPUT_MAX / 32 * 9;

/// `diff -i a b` of two files that differ only in case, one line of
/// [`FOLDED_LINE`] bytes each: nine sixteenths of the limit as text, under
/// it, and nine eighths with the copies `-i` folds each line into. The
/// copies count against the same limit: the named error,
/// [`DIFF_EXIT_TROUBLE`] (not the 0 of files that compare equal), and growth
/// under [`HELD_MAX`]. Before, the copies were not counted: status 0, and
/// with lines of 72 MiB the peak resident set grew by 261.5 MiB past what
/// diff counted.
#[test]
fn diff_i_of_two_files_whose_folded_copies_pass_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	for (name, byte) in [("a", b'A'), ("b", b'a')] {
		Fixture::create(dir.path(), name)
			.repeat(&[byte], FOLDED_LINE)
			.bytes(b"\n")
			.done();
	}
	let measured = run_measured(
		r#"PATH=/definitely-missing; diff -i a b > /dev/null; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(DIFF_EXIT_TROUBLE));
}

// ── sed s///e: the command's output beside the hold space ───────────────

/// The first line of `large`, which the sed rows keep in the hold space:
/// fifteen thirty-seconds of the limit in `A`s.
const HOLD: usize = INPUT_MAX / 32 * 15;

/// What the `e` flag's command prints: nine sixteenths of the limit, under
/// it alone and past it beside the hold space.
const COMMAND_OUTPUT: usize = INPUT_MAX / 16 * 9;

/// A directory holding `large` (a line of [`HOLD`] `A`s, then `x`) and
/// `big` ([`COMMAND_OUTPUT`] bytes `B`, no newline), and the script that
/// runs `sed <script> large > out` there with no `sed` on `PATH`, so the
/// in-process one runs. The `e` flag's command prints `big`: `type big` in
/// `cmd.exe` on Windows; `/bin/cat big` in `sh` elsewhere, with `PATH`
/// holding only a link to `/bin/sh`, which the flag runs.
fn sed_e(script: &str) -> (tempfile::TempDir, String) {
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "large")
		.repeat(b"A", HOLD)
		.bytes(b"\nx\n")
		.done();
	Fixture::create(dir.path(), "big")
		.repeat(b"B", COMMAND_OUTPUT)
		.done();
	let (path, print) = if cfg!(windows) {
		("/definitely-missing".to_owned(), "type big")
	} else {
		#[cfg(unix)]
		std::os::unix::fs::symlink("/bin/sh", dir.path().join("sh")).expect("link sh");
		(dir.path().display().to_string(), "/bin/cat big")
	};
	let script = script.replace("CMD", print);
	let command = format!(r#"PATH='{path}'; sed {script} large > out; echo "status=$?""#);
	(dir, command)
}

/// `sed -n '1h;1d;2s|.*|CMD|ep'`: the hold space keeps the first line
/// ([`HOLD`]), and the second becomes the output of a command
/// ([`COMMAND_OUTPUT`]) that `p` prints. The two together pass the limit, so
/// sed fails with the named error and [`SED_EXIT_SPACE`] before `p` writes
/// anything: `out` is empty. Before, the limit was checked after the
/// command, so `p` had written the output and its newline by then.
#[test]
fn sed_s_ep_whose_command_output_passes_the_limit_writes_nothing() {
	super::read_runaway_kit::alone!();
	let (dir, command) = sed_e("-n '1h;1d;2s|.*|CMD|ep'");
	let measured = run_measured(&command, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	let written = fs::metadata(dir.path().join("out")).expect("out").len();
	assert!(measured.ran.output.contains(TOO_LONG), "no {TOO_LONG:?}: {out}");
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert_eq!(number_after(&measured.ran.output, "status="), Some(SED_EXIT_SPACE), "status: {out}");
	assert_eq!(written, 0, "wrote {written} bytes: {out}");
}

/// `sed '1h;1d;2s|.*|CMD|e'`: the same command output past the limit beside
/// the hold space, with no flag that writes it. sed reads the output only
/// up to the room the hold space leaves, so it fails there with the named
/// error and [`SED_EXIT_SPACE`], before the end of the cycle prints the
/// pattern space: `out` is empty. Without that bound and the check after
/// each command sed prints the output and ends with status 0.
#[test]
fn sed_s_e_whose_command_output_passes_the_limit_fails_after_the_command() {
	super::read_runaway_kit::alone!();
	let (dir, command) = sed_e("'1h;1d;2s|.*|CMD|e'");
	let measured = run_measured(&command, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	let written = fs::metadata(dir.path().join("out")).expect("out").len();
	assert!(measured.ran.output.contains(TOO_LONG), "no {TOO_LONG:?}: {out}");
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert_eq!(number_after(&measured.ran.output, "status="), Some(SED_EXIT_SPACE), "status: {out}");
	assert_eq!(written, 0, "wrote {written} bytes: {out}");
}

/// F2 on an endless command: `sed 's|.*|/bin/cat /dev/zero|e'` reads the
/// command's output only up to the limit, ends the command, and fails with
/// the named error and [`SED_EXIT_SPACE`], within [`HELD_MAX`]. Without the
/// bound on that read it reads until the watchdog cancels it (the check after
/// the command cannot stop a read that never ends). Unix only: Windows has no
/// `/dev/zero`.
#[cfg(unix)]
#[test]
fn sed_s_e_of_an_endless_command_fails_at_the_limit() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	std::os::unix::fs::symlink("/bin/sh", dir.path().join("sh")).expect("link sh");
	let command = format!(
		r#"PATH='{}'; echo x | sed 's|.*|/bin/cat /dev/zero|e' > /dev/null; echo "status=$?""#,
		dir.path().display()
	);
	let measured = run_measured_until(&command, Some(dir.path()), WATCH_CAP, Some(ENDLESS_STOP));
	assert_failed_bounded(&measured, TOO_LONG, Some(SED_EXIT_SPACE));
}
