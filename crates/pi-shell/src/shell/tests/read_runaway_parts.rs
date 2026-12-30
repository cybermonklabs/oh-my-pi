#![allow(dead_code, unused_imports, unused_macros)]
//! Reads made of many parts: `read` of backslash-newline continuation
//! lines and `select` over empty lines, in bash and zsh. Each line is a
//! part of one read. Before, the builtin ran again from its first part
//! after each part (`run_builtin`'s loop, inside one op), the probe's
//! per-turn counts started again at each part, and nothing yielded
//! between parts: input that is always ready (a regular file, a pipe that
//! never runs dry) never let the run see its `read -t` deadline or a
//! cancel, and the replay made the cost grow with the square of the parts.
//!
//! Every row runs on every platform: the input is a regular file, a pipe
//! from one, or a pipe from the in-process `yes`.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use super::{
	read_runaway::{
		INPUT_MAX, TOO_LONG, aborted_after, assert_stopped, number_after, run_bounded, shown,
	},
	read_runaway_kit::{Fixture, assert_linear},
	*,
};

/// One continuation line: `a`, backslash, newline.
const CONT: &[u8] = b"a\\\n";

/// Continuation lines in the files a cancel must stop: about 120 MB, far
/// more than a read takes in the second before the cancel, however
/// fast each part is.
const CANCEL_PARTS: usize = 40 << 20;

/// Empty lines in the file a cancel of `select` must stop (64 MiB).
const CANCEL_EMPTY_LINES: usize = 64 << 20;

/// `dir/cont`: `parts` continuation lines, then `end` and a newline.
fn continuation_lines(dir: &std::path::Path, parts: usize) {
	Fixture::create(dir, "cont")
		.repeat(CONT, parts)
		.bytes(b"end\n")
		.done();
}

/// `dir/empty`: `lines` empty lines, then `1` (the menu's first item).
fn empty_lines(dir: &std::path::Path, lines: usize) {
	Fixture::create(dir, "empty")
		.repeat(b"\n", lines)
		.bytes(b"1\n")
		.done();
}

/// `read -t 1` of `command`'s pipe ends at its deadline: status 142, after
/// at least the second.
fn assert_read_t_ends(command: &str, cwd: Option<&std::path::Path>) {
	let ran = run_bounded(command, cwd, CancelToken::default());
	eprintln!("{command}: {:?}, {}", ran.elapsed, shown(&ran.output));
	// 142 = 128 + SIGALRM (14 on Linux and macOS): bash 5.3
	// builtins/read.def:552 "retval = 128+SIGALRM;"; bash.1, read: "the exit
	// status is greater than 128".
	assert!(
		ran.output.contains("status=142\n"),
		"{command}: after {:?}: {}",
		ran.elapsed,
		shown(&ran.output)
	);
	assert!(ran.elapsed >= Duration::from_secs(1), "ended before its deadline: {:?}", ran.elapsed);
}

/// F1: `read -t 1` of continuation lines from a pipe that never runs dry
/// (`yes 'a\'`) ends at its deadline with status 142, as bash's alarm
/// does. Before, the read never yielded between its parts, so it never
/// looked at its deadline: it did not end within 150 s.
#[test]
fn read_t_ends_at_its_deadline_through_endless_continuation_lines() {
	super::read_runaway_kit::alone!();
	assert_read_t_ends(
		r#"PATH=/definitely-missing; yes 'a\' | { read -t 1 x; echo "status=$?"; }"#,
		None,
	);
}

/// F1: `read -t 1` of continuation lines piped from a regular file (120 MB,
/// more than a read of a byte at a time takes in a second) ends at its
/// deadline with status 142. Before, as with `yes`, the read never looked
/// at its deadline.
#[test]
fn read_t_ends_at_its_deadline_through_continuation_lines_piped_from_a_file() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	continuation_lines(dir.path(), CANCEL_PARTS);
	assert_read_t_ends(
		r#"PATH=/definitely-missing; cat cont | { read -t 1 x; echo "status=$?"; }"#,
		Some(dir.path()),
	);
}

/// `command` in `cwd`, cancelled 1 s after it starts, stops: the script
/// goes no further, and the process is idle once the run reported.
fn assert_cancel_stops(command: &str, cwd: Option<&std::path::Path>) {
	let ran = run_bounded(command, cwd, aborted_after(Duration::from_secs(1)));
	assert_stopped(&ran, command);
}

/// F1: a cancel ends a `read` of continuation lines from a pipe that never
/// runs dry. Before, the read never saw the cancel: the run reported once
/// its task was dropped, and the read went on using a CPU.
#[test]
fn a_cancel_ends_a_read_of_endless_continuation_lines() {
	super::read_runaway_kit::alone!();
	assert_cancel_stops(r"PATH=/definitely-missing; yes 'a\' | { read x; echo after; }", None);
}

/// F1: a cancel ends a `read` of 40 Mi continuation lines of a regular
/// file, which is ready at every read. Before, the run reported after the
/// grace and the read went on (1.4 to 2.0 s of CPU in the 2 s after, on
/// every platform).
#[test]
fn a_cancel_ends_a_read_of_continuation_lines_in_a_file() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	continuation_lines(dir.path(), CANCEL_PARTS);
	assert_cancel_stops("read x < cont; echo after", Some(dir.path()));
}

/// F1: `select` reads again after each empty line inside one op, as `read`
/// does after a continuation line: a cancel ends `select` over empty lines
/// from a pipe that never runs dry. Before, the cancel did not reach it.
#[test]
fn a_cancel_ends_select_over_endless_empty_lines() {
	super::read_runaway_kit::alone!();
	assert_cancel_stops(
		"PATH=/definitely-missing; yes '' | { select x in a; do break; done; echo after; }",
		None,
	);
}

/// F1: a cancel ends `select` over 64 Mi empty lines of a regular file.
/// Before, the cancel did not reach it.
#[test]
fn a_cancel_ends_select_over_empty_lines_in_a_file() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	empty_lines(dir.path(), CANCEL_EMPTY_LINES);
	assert_cancel_stops("select x in a; do break; done < empty; echo after", Some(dir.path()));
}

/// F1 cost: `read` of n continuation lines of a file takes time linear in
/// n. Before, each part replayed every earlier part: the time grew with
/// the square of n.
#[test]
fn read_of_continuation_lines_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_linear("read x < cont; echo \"len=${#x}\"", continuation_lines, |ran, n| {
		assert_eq!(ran.output, format!("len={}\n", n + 3), "{n} parts");
	});
}

/// F1 cost: `select` over n empty lines of a file takes time linear in n.
/// Before, each empty line replayed every earlier one.
#[test]
fn select_over_empty_lines_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_linear(
		"{ select x in a; do break; done; } 2>/dev/null < empty; echo \"x=$x\"",
		empty_lines,
		|ran, n| assert_eq!(ran.output, "x=a\n", "{n} empty lines"),
	);
}

/// zsh's `read` (`zsh_vars.rs` `read_input`) has the same part loop: each
/// continuation line is a probe of its own, and the parts are appended
/// with no limit. Past [`INPUT_MAX`] across its parts (255 MiB, a
/// continuation, 2 MiB more) it fails as bash's does: the named error, a
/// non-zero status, nothing assigned. Before, it read all 257 MiB.
#[test]
fn zsh_read_of_continuation_lines_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	Fixture::create(dir.path(), "two")
		.repeat(b"x", INPUT_MAX - (1 << 20))
		.bytes(b"\\\n")
		.repeat(b"x", 2 << 20)
		.bytes(b"\n")
		.done();
	let ran = run_bounded(
		r#"emulate zsh -c 'read x < two; echo "status=$? len=${#x}"'"#,
		Some(dir.path()),
		CancelToken::default(),
	);
	let out = shown(&ran.output);
	assert!(ran.output.contains(TOO_LONG), "{out}");
	// Non-zero only: the contract asks zsh's `read` to fail as bash's does, not
	// a value.
	assert!(number_after(&ran.output, "status=").is_some_and(|s| s != 0), "{out}");
	assert!(ran.output.ends_with(" len=0\n"), "{out}");
}

/// zsh's `read` of n continuation lines takes time linear in n. Before,
/// each part replayed every earlier part.
#[test]
fn zsh_read_of_continuation_lines_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_linear(
		r#"emulate zsh -c 'read x < cont; echo "len=${#x}"'"#,
		continuation_lines,
		|ran, n| assert_eq!(ran.output, format!("len={}\n", n + 3), "{n} parts"),
	);
}

/// A cancel ends zsh's `read` of 40 Mi continuation lines of a regular
/// file. Before, it never yielded between parts.
#[test]
fn a_cancel_ends_a_zsh_read_of_continuation_lines_in_a_file() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	continuation_lines(dir.path(), CANCEL_PARTS);
	assert_cancel_stops("emulate zsh -c 'read x < cont; echo after'", Some(dir.path()));
}

/// A cancel ends zsh's `read` of continuation lines from a pipe that never
/// runs dry.
#[test]
fn a_cancel_ends_a_zsh_read_of_endless_continuation_lines() {
	super::read_runaway_kit::alone!();
	assert_cancel_stops(
		r"PATH=/definitely-missing; yes 'a\' | emulate zsh -c 'read x; echo after'",
		None,
	);
}
