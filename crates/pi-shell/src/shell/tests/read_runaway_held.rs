#![allow(dead_code, unused_imports, unused_macros)]
//! Input held whole: command substitution's buffer, the in-process
//! utilities that read a whole input or a whole line, `read`'s line with
//! its per-character metadata, and `mapfile`. Each holds at most
//! [`INPUT_MAX`]; past it the command fails with the named error and a
//! non-zero status, and the peak resident set grows by less than the
//! limit plus 128 MiB. Before, these held every byte: 512 MiB of input
//! grew the peak resident set by 537 to 541 MiB, and `/dev/zero` grew it
//! until the host process was killed.
//!
//! The memory is the peak resident set on Linux and macOS and the peak
//! working set on Windows. A watchdog cancels a run that grows past
//! [`WATCH_CAP`], so a holder with no limit cannot take the runner's
//! memory; such a run fails its row.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use super::{
	read_runaway::{INPUT_MAX, TOO_LONG, number_after, run_bounded, shown},
	read_runaway_kit::{Fixture, Measured, peak_resets, resident_now, run_measured},
	*,
};

/// The input past the limit: 512 MiB.
const PAST: usize = 2 * INPUT_MAX;

/// The most the peak resident set may grow for input past the limit: the
/// limit and 128 MiB.
const HELD_MAX: usize = INPUT_MAX + (128 << 20);

/// The watchdog cancels a run whose peak resident set grew past this.
const WATCH_CAP: usize = 640 << 20;

/// The most a streaming utility may grow the peak resident set: it keeps
/// a few short lines.
const STREAMED_MAX: usize = 128 << 20;

/// A directory holding `xs`: [`PAST`] bytes `x`, one line with no newline
/// and no NUL.
fn xs() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "xs").repeat(b"x", PAST).done();
	dir
}

/// The length of each line of [`lines`]: `x`s and a newline.
const LINE: usize = 128;

/// A directory holding `lines`: [`PAST`] bytes in lines of [`LINE`] bytes
/// (4 Mi lines).
fn lines() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	let mut line = vec![b'x'; LINE - 1];
	line.push(b'\n');
	Fixture::create(dir.path(), "lines")
		.repeat(&line, PAST / LINE)
		.done();
	dir
}

/// GNU coreutils' status for a failed read in `tac`, `tail`, `head`, `uniq`,
/// `comm` and `paste`, 1 (`EXIT_FAILURE`). GNU coreutils 9.5: src/tac.c:342
/// and :393 report a read error and fail, :585 `main_exit (ok ? EXIT_SUCCESS
/// : EXIT_FAILURE)`; src/tail.c:833-834 and :2526 the same; src/head.c:811-812
/// and :1096 `return ok ? EXIT_SUCCESS : EXIT_FAILURE`; src/uniq.c:403-404 and
/// :450-451 `error (EXIT_FAILURE, errno, _("error reading %s"), ...)`;
/// src/comm.c:296-297 and :378-379 `error (EXIT_FAILURE, errno, ...)`;
/// src/paste.c:264-267 and :516 `return ok ? EXIT_SUCCESS : EXIT_FAILURE`. A
/// buffer they cannot grow is `xalloc_die`: lib/xalloc-die.c:34 `error
/// (exit_failure, ...)`, lib/exitfail.c:24 `exit_failure = EXIT_FAILURE`.
const EXIT_FAILURE: i64 = 1;

/// GNU `sort`'s status for any failure, 2. GNU coreutils 9.5 src/sort.c:126
/// `SORT_FAILURE = 2`; :1802-1803 a failed read is `sort_die (_("read
/// failed"), file)`, which is `error (SORT_FAILURE, ...)` (:403-405); :4351
/// `initialize_exit_failure (SORT_FAILURE)` for a buffer it cannot grow;
/// `--files0-from`: :4731-4732 `error (SORT_FAILURE, 0, _("cannot read file
/// names from %s"), ...)`.
const SORT_FAILURE: i64 = 2;

/// GNU `sed`'s status for a failed read, a line it cannot hold among them,
/// 4. GNU sed 4.9 sed/utils.h:25 `EXIT_PANIC = 4`; sed/utils.c:258-259
/// `ck_getdelim` calls `panic (_("read error on %s: %s"), ...)`, which ends
/// in :86 `exit (EXIT_PANIC)`; doc/sed.texi:512-513 "4 An I/O error, or a
/// serious processing error during runtime".
const SED_EXIT_PANIC: i64 = 4;

/// GNU `sed`'s status when a command cannot grow the pattern space, 1. GNU
/// sed 4.9 sed/execute.c:153 `resize_line` grows it with `REALLOC`
/// (basicdefs.h:36, `xnrealloc`, lib/xalloc.h:143-145 `xreallocarray`), and
/// lib/xmalloc.c:84-86 calls `xalloc_die` when that fails; lib/xalloc-die.c:34
/// `error (exit_failure, ...)`, lib/exitfail.c:24 `exit_failure =
/// EXIT_FAILURE`.
const SED_EXIT_SPACE: i64 = 1;

/// GNU `diff`'s status for trouble, 2. GNU diffutils 3.10 src/system.h:58
/// `#define EXIT_TROUBLE 2`; src/io.c:85-86 a failed read calls
/// `pfatal_with_name`, which is `die (EXIT_TROUBLE, ...)` (src/util.c:87-91);
/// src/diff.c:299 `exit_failure = EXIT_TROUBLE` for a buffer it cannot grow.
const DIFF_EXIT_TROUBLE: i64 = 2;

/// `jq`'s status for a system error, 2. jq 1.7.1 src/main.c:173
/// `JQ_ERROR_SYSTEM = 2`; src/util.c:306-307 an input error counts a failure,
/// and src/main.c:761-762 then sets `ret = JQ_ERROR_SYSTEM`;
/// docs/content/manual/manual.yml:287-288 "jq exits with 2 if there was any
/// usage problem or system error".
const JQ_ERROR_SYSTEM: i64 = 2;

/// `measured` failed past the limit: its output holds `error` (the named
/// error with its prefix), the status after `status=` is `status` (any
/// non-zero one when `None`), and the peak resident set grew by less than
/// [`HELD_MAX`].
fn assert_failed_bounded(measured: &Measured, error: &str, status: Option<i64>) {
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert!(measured.ran.output.contains(error), "no {error:?}: {out}");
	let got = number_after(&measured.ran.output, "status=");
	match status {
		Some(want) => assert_eq!(got, Some(want), "status: {out}"),
		None => assert!(got.is_some_and(|got| got != 0), "status 0: {out}"),
	}
	assert!(
		measured.grew < HELD_MAX,
		"the peak resident set grew by {} MiB for {} MiB of input",
		measured.grew_mib(),
		PAST >> 20
	);
}

/// `command`, in a directory holding [`xs`], fails past the limit with
/// `error` and `status` ([`assert_failed_bounded`]).
fn assert_xs_fails(command: &str, error: &str, status: Option<i64>) {
	let dir = xs();
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	assert_failed_bounded(&measured, error, status);
}

/// F2: `$(cat file)` with the in-process `cat`: the substitution's buffer
/// fails past the limit (`command substitution: ...`), the value is empty
/// and the status non-zero. Before, it kept every byte (537 MiB for
/// 512 MiB).
#[test]
fn comsub_of_cat_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; x=$(cat xs); echo "status=$? len=${#x}""#,
		&format!("command substitution: {TOO_LONG}"),
		// Non-zero only: the contract asks a non-zero status for `$(...)`, not a
		// value.
		None,
	);
}

/// F2: a builtin writing past the limit into `$(...)` (`printf` with a
/// field one byte wider than the limit) fails as a utility does. Before,
/// the value held all of it. The builtin's own output buffer is not
/// input, so only the watchdog bounds the memory here.
#[test]
fn comsub_of_a_builtin_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let width = INPUT_MAX + 1;
	let command = format!(r#"x=$(printf '%0{width}d' 0); echo "status=$? len=${{#x}}""#);
	let measured = run_measured(&command, None, 1 << 30);
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "grew past 1 GiB and was cancelled: {out}");
	assert!(
		measured
			.ran
			.output
			.contains(&format!("command substitution: {TOO_LONG}")),
		"{out}"
	);
	// Non-zero only: the contract asks a non-zero status for `$(...)`, not a
	// value.
	assert!(number_after(&measured.ran.output, "status=").is_some_and(|s| s != 0), "{out}");
	assert!(measured.ran.output.ends_with(" len=0\n"), "{out}");
}

/// An external program that copies `xs` to its stdout, as a command: the
/// system `cat` on unix; on Windows Git for Windows' `cat` where the
/// runner has it, else `cmd /c type`. Panics (UNKNOWN) when there is none.
fn external_cat() -> String {
	#[cfg(unix)]
	let found = ["/bin/cat", "/usr/bin/cat"]
		.into_iter()
		.find(|path| std::path::Path::new(path).exists())
		.map(|path| format!("{path} xs"));
	#[cfg(windows)]
	let found = {
		let git = std::path::Path::new(r"C:\Program Files\Git\usr\bin\cat.exe");
		let cmd = std::env::var_os("SystemRoot")
			.map(|root| std::path::Path::new(&root).join("System32").join("cmd.exe"));
		let slashes = |path: &std::path::Path| path.to_string_lossy().replace('\\', "/");
		if git.exists() {
			Some(format!("'{}' xs", slashes(git)))
		} else {
			cmd.filter(|cmd| cmd.exists())
				.map(|cmd| format!("'{}' /d /c type xs", slashes(&cmd)))
		}
	};
	let found = found.expect("UNKNOWN: no external program to write the file");
	eprintln!("external writer: {found}");
	found
}

/// F2: an external program writing past the limit into `$(...)` fails with
/// `command substitution: ...`, an empty value and a non-zero status; the
/// writer gets a broken pipe and stops. Before, the buffer kept every
/// byte.
#[test]
fn comsub_of_an_external_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let command = format!(r#"x=$({}); echo "status=$? len=${{#x}}""#, external_cat());
	// Non-zero only: the contract asks a non-zero status for `$(...)`, not a
	// value.
	assert_xs_fails(&command, &format!("command substitution: {TOO_LONG}"), None);
}

/// F2: the in-process `tac` reads its input to the end: past the limit it
/// fails. Before, it kept all of it (538 MiB).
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
/// it kept the line (541 MiB).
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
/// all of it (539 MiB).
#[test]
fn sort_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | sort > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(SORT_FAILURE),
	);
}

/// F2: the in-process `sed` pattern space of a line past the limit fails.
/// Before, it kept the line (538 MiB).
#[test]
fn sed_of_a_line_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; cat xs | sed -n '$p' > /dev/null; echo "status=$?""#,
		TOO_LONG,
		Some(SED_EXIT_PANIC),
	);
}

/// F2: the in-process `uniq` of a line past the limit fails. Before, it
/// kept the line (538 MiB).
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

/// One input of a pair: 150 MiB, under the limit alone; the two together
/// pass it.
const HALF: usize = 150 << 20;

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
/// each file at once, 300 MiB in two lines of 150 MiB. Past the limit it
/// fails as one line past it does. A limit for each line alone lets it
/// hold both.
#[test]
fn comm_of_two_lines_past_the_limit_together_fails() {
	super::read_runaway_kit::alone!();
	assert_two_long_lines_fail(
		r#"PATH=/definitely-missing; comm a b > /dev/null; echo "status=$?""#,
	);
}

/// F2, as [`comm_of_two_lines_past_the_limit_together_fails`]: `paste a b`
/// joins a line of each file, 300 MiB in two lines of 150 MiB.
#[test]
fn paste_of_two_lines_past_the_limit_together_fails() {
	super::read_runaway_kit::alone!();
	assert_two_long_lines_fail(
		r#"PATH=/definitely-missing; paste a b > /dev/null; echo "status=$?""#,
	);
}

/// F2, the limit counts all one command holds: `diff a b` reads both files
/// whole, 150 MiB each of 128-byte lines that differ in the last line. The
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

/// The numbers in the array of
/// [`jq_of_an_array_whose_values_pass_the_limit_fails`]: 50 Mi, 100 MiB of
/// text.
const JQ_NUMBERS: usize = 50 << 20;

/// F2, the limit counts the values a command builds from its input: `jq
/// length` of `[0,0,...,0]`, 100 MiB of text, under the limit, parses
/// 50 Mi numbers, each a value many times its two bytes of text. Past the
/// limit it fails with the named error. Counting the text alone lets the
/// values grow past it.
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

/// The most `sed`'s doubling substitution may grow the peak resident set:
/// it builds the new pattern space beside the old, so twice the limit.
const SUBSTITUTED_MAX: usize = 2 * INPUT_MAX;

/// F2: a substitution that doubles the pattern space at each turn
/// (`:a;s/.*/&&/;ba`) of one short line fails once the pattern space would
/// pass the limit: the named error and [`SED_EXIT_SPACE`] (1). The new pattern
/// space is built beside the old one, so the peak resident set may grow by
/// up to [`SUBSTITUTED_MAX`] (512 MiB). With no limit on what a
/// substitution builds, it doubles until the watchdog cancels it.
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
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert!(measured.ran.output.contains(TOO_LONG), "{out}");
	assert_eq!(number_after(&measured.ran.output, "status="), Some(SED_EXIT_SPACE), "{out}");
	assert!(
		measured.grew < SUBSTITUTED_MAX,
		"the peak resident set grew by {} MiB",
		measured.grew_mib()
	);
}

/// F2 on an endless input: `head -n -1 /dev/zero` (one line that never
/// ends) fails at the limit by itself. Before, it grew until cancelled
/// (321 MiB in 4 s). Unix only: Windows has no `/dev/zero`.
#[cfg(unix)]
#[test]
fn head_of_an_endless_line_fails_at_the_limit() {
	super::read_runaway_kit::alone!();
	let measured = run_measured(
		r#"PATH=/definitely-missing head -n -1 /dev/zero > /dev/null; echo "status=$?""#,
		None,
		WATCH_CAP,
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
	let measured = run_measured(
		r#"PATH=/definitely-missing sort --files0-from=- < /dev/zero > /dev/null; echo "status=$?""#,
		None,
		WATCH_CAP,
	);
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	assert_eq!(number_after(&measured.ran.output, "status="), Some(SORT_FAILURE), "{out}");
	assert!(measured.grew < HELD_MAX, "grew {} MiB", measured.grew_mib());
}

/// `command` over [`lines`] (512 MiB of short lines) succeeds and grows
/// the peak resident set by less than [`STREAMED_MAX`]: it keeps only the
/// lines its semantics need. `out` gets the utility's output; its length
/// is `want`.
fn assert_streams(command: &str, want: u64) {
	let dir = lines();
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
	// 0: GNU coreutils manual, "Exit status": "an exit status of zero indicates
	// success" (head, tail and uniq are not among its exceptions); GNU sed
	// manual, "Exit status": "0 Successful completion".
	assert_eq!(measured.ran.output, "status=0\n");
	let got = fs::metadata(dir.path().join("out")).expect("out").len();
	assert_eq!(got, want, "{command}: output length");
	assert!(
		measured.grew < STREAMED_MAX,
		"{command}: the peak resident set grew by {} MiB over short lines",
		measured.grew_mib()
	);
}

/// Control: `tail -n 2` of 512 MiB of short lines from a pipe keeps two
/// lines.
#[test]
fn tail_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | tail -n 2 > out; echo "status=$?""#,
		2 * LINE as u64,
	);
}

/// Control: `head -n -2` of 512 MiB of short lines from a pipe keeps two
/// lines.
#[test]
fn head_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | head -n -2 > out; echo "status=$?""#,
		(PAST - 2 * LINE) as u64,
	);
}

/// Control: `uniq` of 512 MiB of equal short lines from a pipe keeps one
/// line.
#[test]
fn uniq_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | uniq > out; echo "status=$?""#,
		LINE as u64,
	);
}

/// Control: `sed -n '$p'` of 512 MiB of short lines from a pipe keeps one
/// line.
#[test]
fn sed_of_short_lines_streams() {
	super::read_runaway_kit::alone!();
	assert_streams(
		r#"PATH=/definitely-missing; cat lines | sed -n '$p' > out; echo "status=$?""#,
		LINE as u64,
	);
}

/// The most the escaped line may grow the resident set past the plain
/// control.
const METADATA_MARGIN: usize = 64 << 20;

/// Metadata: `read` of a 32 MiB line with one leading escaped character
/// succeeds and grows the resident set no more than the same line with no
/// escape, plus [`METADATA_MARGIN`]. Before, one escape made `read` keep 16
/// bytes of metadata for every character, past the limit's check: 639 MiB
/// against 146 MiB for the plain control (Linux).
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
			.repeat(b"x", 32 << 20)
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
		assert!(!measured.watched, "{name}: grew past {} MiB", WATCH_CAP >> 20);
		// 0: bash 5.3 builtins/read.def:947 "retval = eof ? EXECUTION_FAILURE :
		// EXECUTION_SUCCESS;" (the line ends before end of file), shell.h:53.
		assert_eq!(measured.ran.output, "status=0 len=33554433\n", "{name}");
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
/// metadata passes it fails as a line past the limit does. 128 MiB of `\a`
/// pairs: 64 MiB of text and 64 Mi escaped characters, each a 4-byte
/// position, 320 MiB in all. Before, `read` assigned it (16 bytes of
/// metadata a character, 1 GiB, not counted).
#[test]
fn read_of_a_line_whose_metadata_passes_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "esc")
		.repeat(b"\\a", 64 << 20)
		.bytes(b"\n")
		.done();
	let measured =
		run_measured(r#"read x < esc; echo "status=$? len=${#x}""#, Some(dir.path()), 1 << 30);
	let out = shown(&measured.ran.output);
	assert!(!measured.watched, "grew past 1 GiB and was cancelled: {out}");
	assert!(
		measured
			.ran
			.output
			.contains(&format!("read: read error: 0: {TOO_LONG}")),
		"{out}"
	);
	// 1 on a read error: bash 5.3 builtins/read.def:909-913 (builtin_error "read
	// error", then EXECUTION_FAILURE), shell.h:52 "#define EXECUTION_FAILURE 1".
	assert!(measured.ran.output.ends_with("status=1 len=0\n"), "{out}");
}

/// `mapfile` cost: `-n 2` of a long first line (160 MiB) and a short second
/// takes about as long as `-n 1` of the same file. Before, a read of more
/// than one line counted the delimiters of all it held again at every
/// turn (each MiB): on 256 MiB, 19.0 s against 6.5 s.
#[test]
fn mapfile_with_a_count_does_not_recount_its_lines() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "long")
		.repeat(b"x", 160 << 20)
		.bytes(b"\ny\n")
		.done();
	let mut best = [Duration::MAX; 2];
	for _ in 0..2 {
		for (i, count) in [1, 2].into_iter().enumerate() {
			let ran = run_bounded(
				&format!(r#"mapfile -n {count} a < long; echo "status=$? n=${{#a[@]}}""#),
				Some(dir.path()),
				CancelToken::default(),
			);
			eprintln!("mapfile -n {count}: {:?}", ran.elapsed);
			// 0: bash 5.3 builtins/mapfile.def:219 "return EXECUTION_SUCCESS;".
			assert_eq!(ran.output, format!("status=0 n={count}\n"));
			best[i] = best[i].min(ran.elapsed);
		}
	}
	let ratio = best[1].as_secs_f64() / best[0].as_secs_f64();
	assert!(
		ratio < 1.5,
		"mapfile -n 2 took {ratio:.2}x as long as -n 1 ({:?} against {:?})",
		best[1],
		best[0]
	);
}
