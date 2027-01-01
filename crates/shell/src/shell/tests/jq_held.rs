#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "one import list for the lane's rows; some rows are Unix-only"
)]
//! Rows of the in-process `jq`: an array whose values pass the input
//! limit, a slurp, `[inputs]` and a `reduce` that keeps every value, and
//! `--rawfile` and `--slurpfile` of a file past the limit, each fail with
//! the named error and jq's status, within [`HELD_MAX`]; the same values
//! one by one pass (controls). Each row runs at the small
//! limit `alone!` sets ([`INPUT_MAX`], 4 MiB). Moved from E9's
//! `read_runaway_held` and `read_runaway_utils_r5` (c0315fc5); the shared
//! helpers are in `read_runaway_kit`.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use std::time::Duration;

use super::{
	read_runaway_kit::{
		DIFF_EXIT_TROUBLE, EXIT_FAILURE, Fixture, HALF, HELD_MAX, JQ_ERROR_SYSTEM, LINE, Measured,
		PAST, SED_EXIT_PANIC, SED_EXIT_SPACE, SORT_FAILURE, STREAMED_MAX, WATCH_CAP,
		assert_failed_bounded, assert_streams, assert_xs_fails, lines, peak_resets, resident_now,
		run_measured, xs, zeros,
	},
	read_runaway_rest::{INPUT_MAX, TOO_LONG, number_after, run_bounded, shown},
	*,
};

/// The numbers in the array of
/// [`jq_of_an_array_whose_values_pass_the_limit_fails`] and in the input of
/// the slurp rows: a quarter of [`INPUT_MAX`] (1 Mi), half the limit as text
/// (`0,` or `0\n` each). Each parsed number takes a `Val` slot (16 bytes,
/// twice that in an array that grows by doubling), many times its one byte
/// of text, so the values pass the limit many times over.
const JQ_NUMBERS: usize = INPUT_MAX / 4;

/// F2, the limit counts the values a command builds from its input: `jq
/// length` of `[0,0,...,0]`, half the limit as text, under it, parses
/// [`JQ_NUMBERS`] numbers, each a value many times its two bytes of text.
/// Past the limit it fails with the named error. Counting the text alone
/// lets the values grow past it.
#[test]
fn jq_of_an_array_whose_values_pass_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "j")
		.bytes(b"[")
		.repeat(b"0,", JQ_NUMBERS - 1)
		.bytes(b"0]\n")
		.done();
	let measured = run_measured(
		r#"PATH=/definitely-missing; jq length j > /dev/null; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(JQ_ERROR_SYSTEM));
}

// ── jq: values held by a slurp of whitespace-separated scalars ──────────

/// The numbers of the control rows: an eighth of [`INPUT_MAX`] (512 Ki), a
/// quarter of the limit as text, which `jq` holds whole as it holds each
/// file operand, within the limit. As values, each counted by its slot
/// (omp-builtins' jq `SLOT_BYTES`, two `Val`s, at least 16 bytes), together
/// they take at least twice the limit, past it.
const ONE_BY_ONE_NUMBERS: usize = INPUT_MAX / 8;

/// The most the control row may grow the peak resident set: the text held
/// whole and 64 MiB for the value read and its output.
const ONE_BY_ONE_MAX: usize = 2 * ONE_BY_ONE_NUMBERS + (64 << 20);

/// The most `jq -c . n` of [`ONE_BY_ONE_NUMBERS`] numbers may take: half
/// the run's bound ([`BOUND`](super::read_runaway_rest::BOUND)).
const JQ_ONE_BY_ONE_MAX: Duration =
	Duration::from_secs(super::read_runaway_rest::BOUND.as_secs() / 2);

/// The last number in `n` ([`numbers`]), unlike the zeros before it: the
/// control row sees it at the end of `jq`'s output, so the output is whole.
const JQ_SENTINEL: &str = "123456789";

/// A directory holding `n`: `count` numbers, one a line, zeros and last
/// [`JQ_SENTINEL`].
fn numbers(count: usize) -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "n")
		.repeat(b"0\n", count - 1)
		.bytes(format!("{JQ_SENTINEL}\n").as_bytes())
		.done();
	dir
}

fn assert_jq_fails_bounded(command: &str) {
	let dir = numbers(JQ_NUMBERS);
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	assert_failed_bounded(&measured, TOO_LONG, Some(JQ_ERROR_SYSTEM));
}

/// `jq -s` holds every value at once: [`JQ_NUMBERS`] numbers take far more
/// than the limit as values. It fails with the named error and
/// [`JQ_ERROR_SYSTEM`], and the peak resident set grows by less than
/// [`HELD_MAX`]. Before, a number counted one byte for each digit and
/// nothing for its slot, so the values counted a quarter of the limit
/// beside half of it in text, under the limit, and the slurp passed (with
/// 50 Mi numbers at the default limit, it grew until the watchdog cancelled
/// the run).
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
/// every value `inputs` reads, so what it takes kept counts (omp-builtins'
/// jq `read::math_size`), and past the limit the sum fails. Before, `+`
/// counted nothing: the array grew until the watchdog cancelled the run.
#[test]
fn p3_jq_reduce_of_numbers_into_an_array_by_add_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_jq_fails_bounded(
		r#"PATH=/definitely-missing; jq -n 'reduce inputs as $x ([]; . + [$x]) | length' n > /dev/null; echo "status=$?""#,
	);
}

/// `jq --rawfile` of [`xs`] ([`PAST`] bytes, many times the limit): the
/// file loads only up to the limit, so jq fails with the named error and
/// [`JQ_ERROR_SYSTEM`], and the peak resident set grows by less than
/// [`HELD_MAX`]. A load with no bound keeps the whole file, and its
/// string, before the value is counted.
#[test]
fn jq_rawfile_of_a_file_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; jq -n --rawfile a xs '$a | length' > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(JQ_ERROR_SYSTEM),
	);
}

/// `jq --slurpfile` of numbers whose text alone is [`PAST`] bytes: the
/// file loads only up to the limit, so jq fails with the named error and
/// [`JQ_ERROR_SYSTEM`], and the peak resident set grows by less than
/// [`HELD_MAX`]. A load with no bound keeps the whole file and parses
/// every number in it before the array is counted.
#[test]
fn jq_slurpfile_of_a_file_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = numbers(PAST / 2);
	let measured = run_measured(
		r#"PATH=/definitely-missing; jq -n --slurpfile a n '$a | length' > /dev/null; echo "status=$?""#,
		Some(dir.path()),
		WATCH_CAP,
	);
	assert_failed_bounded(&measured, TOO_LONG, Some(JQ_ERROR_SYSTEM));
}

/// The numbers of the streaming row: [`JQ_NUMBERS`]. Counted together,
/// each by its slot, they take far more than the limit.
const JQ_STREAM_NUMBERS: usize = JQ_NUMBERS;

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
	assert!(!measured.ran.output.contains(TOO_LONG), "{TOO_LONG:?}: {out}");
	assert!(!measured.watched, "cancelled: {out}");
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

/// Run `jq` (with its operands and output) on the `count` numbers in `dir`,
/// print its time, and check that it passed with status 0 and no named
/// error.
fn jq_timed(dir: &std::path::Path, count: usize, jq: &str) -> Measured {
	let command = format!(r#"PATH=/definitely-missing; {jq}; echo "status=$?""#);
	let measured = run_measured(&command, Some(dir), WATCH_CAP);
	let out = shown(&measured.ran.output);
	eprintln!("{jq} of {count} numbers took {:?}", measured.ran.elapsed);
	assert!(!measured.ran.output.contains("input exceeds"), "refused: {out}");
	assert!(!measured.watched, "cancelled: {out}");
	assert_eq!(number_after(&measured.ran.output, "status="), Some(0), "status: {out}");
	measured
}

/// Control: values read one by one pass even when together they pass the
/// limit. `jq -s length` of
/// [`ONE_BY_ONE_NUMBERS`] numbers holds every value at once and fails with
/// the named error and [`JQ_ERROR_SYSTEM`]; `jq -c . n | tail -n 1` of the
/// same numbers holds one value at a time and passes: under `pipefail`
/// the pipeline's status is 0 only when `jq`'s is too, and the last line
/// is [`JQ_SENTINEL`], the last number, so `jq` printed every value. It
/// grows the resident set by less than [`ONE_BY_ONE_MAX`] (the text and
/// little more), in less than [`JQ_ONE_BY_ONE_MAX`]. A file operand is read
/// as standard input is, in jq's chunks, by jaq's parser, with a scan of
/// each chunk for the size of its values, and off a terminal jq writes its
/// outputs into the pipe in 64 KiB batches, not one write each. E9's row
/// read 50 Mi numbers under the default limit. Here jaq's crates are
/// members of the workspace, which `[profile.dev.package."*"]` in
/// Cargo.toml does not optimize, and that row took over 120 s at the join
/// and with this change alike (platform checks 52981818610), so this one
/// reads fewer numbers under the small limit.
#[test]
fn p3_control_jq_of_the_numbers_one_by_one_passes() {
	if super::read_runaway_kit::skips_for_unoptimized_dependencies("jaq's parser") {
		return;
	}
	super::read_runaway_kit::alone!();
	let dir = numbers(ONE_BY_ONE_NUMBERS);
	let slurp = run_bounded(
		r#"PATH=/definitely-missing; jq -s length n > /dev/null; echo "status=$?""#,
		Some(dir.path()),
		CancelToken::default(),
	);
	let out = shown(&slurp.output);
	assert!(slurp.output.contains(TOO_LONG), "no {TOO_LONG:?}: {out}");
	assert_eq!(number_after(&slurp.output, "status="), Some(JQ_ERROR_SYSTEM), "status: {out}");
	let measured =
		jq_timed(dir.path(), ONE_BY_ONE_NUMBERS, "set -o pipefail; jq -c . n | tail -n 1");
	let out = shown(&measured.ran.output);
	let last = format!("{JQ_SENTINEL}\nstatus=0");
	assert!(measured.ran.output.contains(&last), "no {last:?}: {out}");
	assert!(measured.grew < ONE_BY_ONE_MAX, "grew by {} MiB", measured.grew_mib());
	assert!(
		measured.ran.elapsed < JQ_ONE_BY_ONE_MAX,
		"took {:?}, past {JQ_ONE_BY_ONE_MAX:?}",
		measured.ran.elapsed
	);
}

/// Diagnostic for the control's time: the same values printed to a regular
/// file, which `jq` writes in 64 KiB blocks, not line by line into the
/// shell's pipe, for [`ONE_BY_ONE_NUMBERS`] numbers and twice as many. It
/// prints both times, which grow with the
/// count where a stopped run would not, and fails only when `jq` fails.
#[test]
fn p3_diagnostic_jq_of_the_numbers_to_a_file() {
	if super::read_runaway_kit::skips_for_unoptimized_dependencies("jaq's parser") {
		return;
	}
	super::read_runaway_kit::alone!();
	for count in [ONE_BY_ONE_NUMBERS, 2 * ONE_BY_ONE_NUMBERS] {
		let dir = numbers(count);
		jq_timed(dir.path(), count, "jq -c . n > out");
	}
}
