#![allow(dead_code, unused_imports, unused_macros)]
//! Round 5 rows of the in-process utilities: `jq` values held by a slurp of
//! whitespace-separated scalars, by the array a filter builds of them or by
//! the array `+` grows of them, the
//! same values read one by one by a filter that keeps none, the time `jq`
//! takes to read and print them one by one, `diff -i`'s case-folded copies,
//! and `sed s///e`, whose command's output passes the limit beside the hold
//! space.
//!
//! The memory is the peak resident set on Linux and macOS and the peak
//! working set on Windows. A watchdog cancels a run that grows past
//! [`WATCH_CAP`], so a holder with no limit cannot take the runner's memory;
//! such a run fails its row.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use std::time::Duration;

use super::{
	read_runaway::{INPUT_MAX, TOO_LONG, number_after, shown},
	read_runaway_kit::{Fixture, Measured, run_measured},
	*,
};

/// The most the peak resident set may grow: the limit and 128 MiB.
const HELD_MAX: usize = INPUT_MAX + (128 << 20);

/// The watchdog cancels a run whose peak resident set grew past this.
const WATCH_CAP: usize = 640 << 20;

/// `measured` failed with the named error and `status`, within
/// [`HELD_MAX`] and not cancelled by the watchdog.
fn assert_failed_bounded(measured: &Measured, status: i64) {
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert!(measured.ran.output.contains(TOO_LONG), "no {TOO_LONG:?}: {out}");
	assert_eq!(number_after(&measured.ran.output, "status="), Some(status), "status: {out}");
	assert!(measured.grew < HELD_MAX, "grew by {} MiB", measured.grew_mib());
}

// ── jq: values held by a slurp of whitespace-separated scalars ──────────

/// The values: 50 Mi numbers, 100 MiB of text (`0\n` each). Each parsed
/// number takes a `Val` slot (16 bytes, twice that in an array that grows
/// by doubling), many times its one byte of text.
const JQ_NUMBERS: usize = 50 << 20;

/// `jq`'s status for a system error, 2. jq 1.7.1 src/main.c:173
/// `JQ_ERROR_SYSTEM = 2`; src/util.c:306-307 an input error counts a failure,
/// and src/main.c:761-762 then sets `ret = JQ_ERROR_SYSTEM`;
/// docs/content/manual/manual.yml:287-288 "jq exits with 2 if there was any
/// usage problem or system error".
const JQ_ERROR_SYSTEM: i64 = 2;

/// The text of [`JQ_NUMBERS`] numbers, which `jq` holds whole as it holds
/// each file operand: 100 MiB.
const JQ_TEXT: usize = 2 * JQ_NUMBERS;

/// The most the control row may grow the peak resident set: the text held
/// whole and 64 MiB for the value read and its output.
const ONE_BY_ONE_MAX: usize = JQ_TEXT + (64 << 20);

/// The most `jq -c . n` of [`JQ_NUMBERS`] numbers may take: under the
/// time the same row took with jq as it was before the held-input limit
/// (c4b40f06's jq.rs in this tree): 103.8 s and 118.9 s on ubuntu
/// (platform checks 52412630403 and 52412577724), 89.8 s before.
const JQ_ONE_BY_ONE_MAX: Duration = Duration::from_secs(100);

fn numbers() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "n")
		.repeat(b"0\n", JQ_NUMBERS)
		.done();
	dir
}

fn assert_jq_fails_bounded(command: &str) {
	let dir = numbers();
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	assert_failed_bounded(&measured, JQ_ERROR_SYSTEM);
}

/// `jq -s` holds every value at once: 50 Mi numbers take far more than the
/// limit as values. It fails with the named error and [`JQ_ERROR_SYSTEM`],
/// and the peak resident set grows by less than [`HELD_MAX`]. Before, a
/// number counted one byte for each digit and nothing for its slot, so the
/// values counted 50 MiB beside the 100 MiB of text, under the limit, and
/// grew until the watchdog cancelled the run.
#[test]
fn p3_jq_slurp_of_numbers_whose_values_pass_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_jq_fails_bounded(
		r#"PATH=/definitely-missing; jq -s length n > /dev/null; echo "status=$?""#,
	);
}

/// `jq -n '[inputs]'`, the documented spelling of a slurp: the array the
/// filter builds holds every value `inputs` reads, so the values count
/// together in it, each by what it takes kept, and past the limit the array
/// fails. Before, nothing counted what an array keeps, and each value read
/// counted slot by digit: the values grew until the watchdog cancelled the
/// run.
#[test]
fn p3_jq_inputs_of_numbers_whose_values_pass_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_jq_fails_bounded(
		r#"PATH=/definitely-missing; jq -n '[inputs] | length' n > /dev/null; echo "status=$?""#,
	);
}

/// `jq -n 'reduce inputs as $x ([]; . + [$x])'`: the array `+` grows keeps
/// every value `inputs` reads, so what it takes kept counts (pi-builtins'
/// jq `read::sum_size`), and past the limit the sum fails. Before, `+`
/// counted nothing: the array grew until the watchdog cancelled the run.
#[test]
fn p3_jq_reduce_of_numbers_into_an_array_by_add_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_jq_fails_bounded(
		r#"PATH=/definitely-missing; jq -n 'reduce inputs as $x ([]; . + [$x]) | length' n > /dev/null; echo "status=$?""#,
	);
}

/// The numbers of the streaming row: 12 Mi, 24 MiB of text. Counted
/// together, each by its slot, they take far more than the limit.
const JQ_STREAM_NUMBERS: usize = 12 << 20;

/// `jq -n 'reduce inputs as $x (0; . + 1)'` keeps a count, not the values
/// `inputs` reads: it passes with status 0, without the named error, and
/// prints how many values it read, though together they take more than the
/// limit; the peak resident set grows by less than [`HELD_MAX`]. With every
/// value `inputs` read for one filter run counted together, as round 5
/// first did, it failed with the named error.
#[test]
fn p3_jq_reduce_inputs_of_numbers_whose_values_pass_the_limit_counts_them() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "n")
		.repeat(b"0\n", JQ_STREAM_NUMBERS)
		.done();
	let measured = run_measured(
		r#"PATH=/definitely-missing; jq -n 'reduce inputs as $x (0; . + 1)' n; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
	);
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "cancelled: {out}");
	assert!(!measured.ran.output.contains(TOO_LONG), "{TOO_LONG:?}: {out}");
	assert_eq!(number_after(&measured.ran.output, "status="), Some(0), "status: {out}");
	assert!(
		measured
			.ran
			.output
			.contains(&format!("{JQ_STREAM_NUMBERS}\n")),
		"count: {out}"
	);
	assert!(measured.grew < HELD_MAX, "grew by {} MiB", measured.grew_mib());
}

/// Run `jq` (with its operands and output) on the [`JQ_NUMBERS`] numbers,
/// print its time, and check that it passed with status 0.
fn jq_timed(jq: &str) -> Measured {
	let dir = numbers();
	let command = format!(r#"PATH=/definitely-missing; {jq}; echo "status=$?""#);
	let measured = run_measured(&command, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	eprintln!("{jq} of {JQ_NUMBERS} numbers took {:?}", measured.ran.elapsed);
	assert!(!measured.watched, "cancelled: {out}");
	assert_eq!(number_after(&measured.ran.output, "status="), Some(0), "status: {out}");
	measured
}

/// Control: the same input value by value holds one value at a time: it
/// passes, with status 0 and growth under [`ONE_BY_ONE_MAX`] (the text and
/// little more), in less than [`JQ_ONE_BY_ONE_MAX`]. Before, each file
/// operand was read through the limit's byte-by-byte reader, whose parser
/// is built with this crate's unoptimized code in a test build, and the row
/// took over 120 s on ubuntu and Windows; a file operand is parsed from its
/// slice again, by jaq's own optimized parser, with a scan before each value
/// for its size, and off a terminal jq writes its outputs into the pipe in
/// 64 KiB batches, not one write each.
#[test]
fn p3_control_jq_of_the_numbers_one_by_one_passes() {
	if super::read_runaway_kit::skips_for_unoptimized_dependencies("jaq's parser") {
		return;
	}
	super::read_runaway_kit::alone!();
	let measured = jq_timed("jq -c . n | tail -n 1");
	assert!(measured.grew < ONE_BY_ONE_MAX, "grew by {} MiB", measured.grew_mib());
	assert!(
		measured.ran.elapsed < JQ_ONE_BY_ONE_MAX,
		"took {:?}, past {JQ_ONE_BY_ONE_MAX:?}",
		measured.ran.elapsed
	);
}

/// Diagnostic for the control's time: the same values printed to a regular
/// file, which `jq` writes in 64 KiB blocks, not line by line into the
/// shell's pipe. It prints its time beside the control's and fails only when
/// `jq` fails. In platform checks 52422102713, before jq batched its output
/// into a pipe, it took 43.2 s on ubuntu and 60.8 s on Windows where the
/// control took 84.8 s and over 120 s: one write for each output into the
/// pipe took half the control's time.
#[test]
fn p3_diagnostic_jq_of_the_numbers_to_a_file() {
	if super::read_runaway_kit::skips_for_unoptimized_dependencies("jaq's parser") {
		return;
	}
	super::read_runaway_kit::alone!();
	jq_timed("jq -c . n > out");
}

// ── diff -i: the case-folded copies ─────────────────────────────────────

/// The length of the one line of each file of the `diff -i` row: 72 MiB.
const FOLDED_LINE: usize = 72 << 20;

/// GNU `diff`'s status for trouble, 2. GNU diffutils 3.10 src/system.h:58
/// `#define EXIT_TROUBLE 2`; src/io.c:85-86 a failed read calls
/// `pfatal_with_name`, which is `die (EXIT_TROUBLE, ...)` (src/util.c:87-91);
/// src/diff.c:299 `exit_failure = EXIT_TROUBLE` for a buffer it cannot grow.
const DIFF_EXIT_TROUBLE: i64 = 2;

/// `diff -i a b` of two files that differ only in case, one line of
/// [`FOLDED_LINE`] bytes each: 144 MiB of text, under the limit, and
/// 288 MiB with the copies `-i` folds each line into. The copies count
/// against the same limit: the named error, [`DIFF_EXIT_TROUBLE`] (not the
/// 0 of files that compare equal), and growth under [`HELD_MAX`]. Before,
/// the copies were not counted: status 0, and the peak resident set grew
/// by 261.5 MiB past what diff counted.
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
	assert_failed_bounded(&measured, DIFF_EXIT_TROUBLE);
}

// ── sed s///e: the command's output beside the hold space ───────────────

/// The first line of `large`, which the sed rows keep in the hold space:
/// 120 MiB of `A`.
const HOLD: usize = 120 << 20;

/// What the `e` flag's command prints: 144 MiB, under the limit alone and
/// past it beside the hold space.
const COMMAND_OUTPUT: usize = 144 << 20;

/// GNU `sed`'s status when the pattern space cannot grow, 1, also while it
/// reads the output of the `e` flag's command: GNU sed 4.9
/// sed/execute.c:1156 appends each read of that output with `str_append`,
/// which grows the line with `resize_line` (:163-164), and :153 `REALLOC`
/// (basicdefs.h:36, `xnrealloc`, lib/xalloc.h:143-145 `xreallocarray`);
/// lib/xmalloc.c:82-86 calls `xalloc_die` when that fails,
/// lib/xalloc-die.c:34 `error (exit_failure, ...)`, lib/exitfail.c:24
/// `exit_failure = EXIT_FAILURE`. That is before the `p` flag (:1176-1177)
/// or the `w` flag (:1178-1179) writes the line.
const SED_EXIT_SPACE: i64 = 1;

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
/// (120 MiB), and the second becomes the output of a command (144 MiB) that
/// `p` prints. The two together pass the limit, so sed fails with the named
/// error and [`SED_EXIT_SPACE`] before `p` writes anything: `out` is empty.
/// Before, the limit was checked after the command, so `p` had written the
/// 144 MiB and its newline (150,994,945 bytes) by then.
#[test]
fn sed_s_ep_whose_command_output_passes_the_limit_writes_nothing() {
	super::read_runaway_kit::alone!();
	let (dir, command) = sed_e("-n '1h;1d;2s|.*|CMD|ep'");
	let measured = run_measured(&command, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	let written = fs::metadata(dir.path().join("out")).expect("out").len();
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert!(measured.ran.output.contains(TOO_LONG), "no {TOO_LONG:?}: {out}");
	assert_eq!(number_after(&measured.ran.output, "status="), Some(SED_EXIT_SPACE), "status: {out}");
	assert_eq!(written, 0, "wrote {written} bytes: {out}");
}

/// `sed '1h;1d;2s|.*|CMD|e'`: the same pattern space past the limit beside
/// the hold space, with no flag that writes it. Only the check after each
/// command finds it, so sed fails there with the named error and
/// [`SED_EXIT_SPACE`], before the end of the cycle prints the pattern
/// space: `out` is empty. Without that check sed prints the 144 MiB and
/// ends with status 0.
#[test]
fn sed_s_e_whose_command_output_passes_the_limit_fails_after_the_command() {
	super::read_runaway_kit::alone!();
	let (dir, command) = sed_e("'1h;1d;2s|.*|CMD|e'");
	let measured = run_measured(&command, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	let written = fs::metadata(dir.path().join("out")).expect("out").len();
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert!(measured.ran.output.contains(TOO_LONG), "no {TOO_LONG:?}: {out}");
	assert_eq!(number_after(&measured.ran.output, "status="), Some(SED_EXIT_SPACE), "status: {out}");
	assert_eq!(written, 0, "wrote {written} bytes: {out}");
}
