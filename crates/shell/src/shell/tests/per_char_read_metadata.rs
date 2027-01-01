#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "rows and helpers that run on only some platforms leave the others unused there"
)]
//! Rows of `read`'s per-character metadata: one escape holds no more than
//! a plain line, and a line whose metadata passes the input limit fails as
//! a line past the limit does. Control: `mapfile -n 2` returns both lines
//! with no gross slowdown over `-n 1`. Moved from E9's `read_runaway_held`
//! (c0315fc5); the shared helpers are in `read_runaway_kit`.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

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

/// The length of the escape row's line: half the limit, so the line and the
/// 4 bytes of its one escape fit, where 16 bytes of metadata for each of its
/// characters (8 times the limit) do not.
const ESCAPED_LINE: usize = INPUT_MAX / 2;

/// The most the escaped line may grow the resident set past the plain
/// control: twice the limit, a quarter of what 16 bytes a character keep.
const METADATA_MARGIN: usize = 2 * INPUT_MAX;

/// Metadata: `read` of a line of half the limit with one leading escaped
/// character succeeds and grows the resident set no more than the same line
/// with no escape, plus [`METADATA_MARGIN`]. Before, one escape made `read`
/// keep 16 bytes of metadata for every character, past the limit's check
/// (at the 256 MiB default, a 32 MiB line: 639 MiB against 146 MiB for the
/// plain control, Linux).
///
/// Each growth is the run's own where the peak resets ([`peak_resets`]) or
/// the resident set can be read ([`resident_now`]: gVisor, where 256 MiB the
/// control row freed left the resident set, sami-checks run 52706161550).
/// Elsewhere (macOS, Windows) the plain control runs first and the escaped
/// line's growth is past the control's peak.
#[test]
fn read_of_a_line_with_one_escape_holds_no_more_than_a_plain_line() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	for (name, prefix) in [("plain", b"x".as_slice()), ("escaped", b"\\x".as_slice())] {
		Fixture::create(dir.path(), name)
			.bytes(prefix)
			.repeat(b"x", ESCAPED_LINE)
			.bytes(b"\n")
			.done();
	}
	let mut grew = Vec::new();
	for name in ["plain", "escaped"] {
		let measured = run_measured(
			&format!(r#"read line < {name}; echo "status=$? len=${{#line}}""#),
			Some(dir.path()),
			WATCH_CAP,
		);
		// 0: bash 5.3 builtins/read.def:947 "retval = eof ? EXECUTION_FAILURE :
		// EXECUTION_SUCCESS;" (the line ends before end of file), shell.h:53.
		assert_eq!(measured.ran.output, format!("status=0 len={}\n", ESCAPED_LINE + 1), "{name}");
		assert!(!measured.watched, "{name}: grew past {} MiB", WATCH_CAP >> 20);
		grew.push(measured.grew);
	}
	let (plain, escaped) = (grew[0], grew[1]);
	let allowed = if peak_resets() || resident_now().is_some() {
		plain + METADATA_MARGIN
	} else {
		METADATA_MARGIN
	};
	assert!(
		escaped <= allowed,
		"one escape grew the peak resident set by {} MiB, the plain line by {} MiB",
		escaped >> 20,
		plain >> 20
	);
}

/// Metadata: a line whose bytes are under the limit but whose per-character
/// metadata passes it fails as a line past the limit does. A quarter of the
/// limit in `\a` pairs (half the limit of bytes): a quarter of the limit of
/// text and as many escaped characters, each a 4-byte position, 1.25 times
/// the limit in all. Before, `read` assigned it (16 bytes of metadata a
/// character, 4 times the limit, not counted).
#[test]
fn read_of_a_line_whose_metadata_passes_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "esc")
		.repeat(b"\\a", INPUT_MAX / 4)
		.bytes(b"\n")
		.done();
	let measured =
		run_measured(r#"read x < esc; echo "status=$? len=${#x}""#, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	// The message first: with the metadata not counted the line is assigned,
	// and the row fails here.
	assert!(measured.ran.output.contains(&format!("read: {TOO_LONG}")), "{out}");
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	// 1 on a read error: bash 5.3 builtins/read.def:909-913 (builtin_error "read
	// error", then EXECUTION_FAILURE), shell.h:52 "#define EXECUTION_FAILURE 1".
	assert!(measured.ran.output.ends_with("status=1 len=0\n"), "{out}");
}

/// The first line of the `mapfile` control: three quarters of the limit, so
/// `-n 2` holds both lines within it.
const MAPFILE_LINE: usize = INPUT_MAX / 4 * 3;

/// Control, `mapfile` cost: `-n 1` and `-n 2` of a long first line and a
/// short second return their counts, and `-n 2` takes less than 3 times as
/// long as `-n 1` (the best of five runs of each). It catches a gross
/// slowdown only. E9 found that a read of more than one line counted the
/// delimiters of all it held again at every turn: at the 256 MiB default,
/// 19.0 s against 6.5 s, under this bound. The join's input probe also
/// counts them again each time it resumes after it gave the turn back
/// (vm/probe.rs:470, every 16,384 reads), which series 254f3686 fixes (it
/// carries the counts across turns). This 3 MiB line of a regular file is
/// read in one turn, so the row cannot see either. One run here took 1.51
/// times as long with nothing changed. E9's row was
/// `mapfile_with_a_count_does_not_recount_its_lines`.
#[test]
fn mapfile_with_a_count_has_no_gross_slowdown() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "long")
		.repeat(b"x", MAPFILE_LINE)
		.bytes(b"\ny\n")
		.done();
	let mut best = [Duration::MAX; 2];
	for _ in 0..5 {
		for (i, count) in [1, 2].into_iter().enumerate() {
			let ran = run_bounded(
				&format!(r#"mapfile -n {count} a < long; echo "status=$? n=${{#a[@]}}""#),
				Some(dir.path()),
				CancelToken::default(),
			);
			// 0: bash 5.3 builtins/mapfile.def:219 "return EXECUTION_SUCCESS;".
			assert_eq!(ran.output, format!("status=0 n={count}\n"));
			best[i] = best[i].min(ran.elapsed);
		}
	}
	let ratio = best[1].as_secs_f64() / best[0].as_secs_f64();
	assert!(
		ratio < 3.0,
		"mapfile -n 2 took {ratio:.2}x as long as -n 1 ({:?} against {:?})",
		best[1],
		best[0]
	);
}
