#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "`obash_support` and `tty_input_support` are shared by the test binaries, and each \
	          uses part of them"
)]
//! A line past the input limit (`EngineConfig::input_limit`) on a terminal
//! leaves nothing of itself for the terminal's next reader. That
//! reader is here what it is in use: the shell that started obash, reading the
//! same terminal once obash exits. Had obash left the rest of the refused line
//! in the terminal's input queue, that shell would read it as its next line and
//! run it as commands.
//!
//! A terminal's refusal drains the rest of the line for a bound
//! (`probe::TERMINAL_DRAIN_NS`, 5 s): a line queued after the refused one
//! then reaches the next reader whole. Past that bound the shell flushes the
//! terminal (`process_input_tty_flush`). The run, the pty and the rows' time
//! are in `tty_input_support`.
#![cfg(target_os = "linux")]

mod obash_support;
mod tty_input_support;

use crate::tty_input_support::{Feed, REFUSED, bulk, on_tty};

/// The shell's own script on a terminal (`obash -s`): the refused line's
/// rest is drained, and the line queued after it reaches the shell that
/// started obash whole. Before, the script reader left the rest of the line
/// (`OnLimit::Leave`) and that shell read ` ; echo TAIL` as its next line.
#[test]
fn a_script_line_past_the_limit_on_a_terminal_leaves_the_next_line_whole() {
	let ran = on_tty(&["-s"], &[], Feed::Bulk(bulk(b" ; echo TAIL\necho NEXT\n")));
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: {:?}", ran.stderr);
	assert!(!ran.stdout.contains("TAIL"), "obash ran the refused line's rest: {:?}", ran.stdout);
	assert_eq!(ran.next, "echo NEXT", "the next reader did not get the next line whole");
}

/// The interactive prompt without a line editor (`TERM=emacs`) reads the
/// terminal through the same refusal: the rest of the line is drained, and
/// the line queued after it reaches the next reader whole.
#[test]
fn a_prompt_line_past_the_limit_on_a_terminal_leaves_the_next_line_whole() {
	let ran = on_tty(
		&["--norc", "-i"],
		&[("TERM", "emacs")],
		Feed::Bulk(bulk(b" ; echo TAIL\necho NEXT\n")),
	);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: {:?}", ran.stderr);
	assert!(!ran.stdout.contains("TAIL"), "obash ran the refused line's rest: {:?}", ran.stdout);
	assert_eq!(ran.next, "echo NEXT", "the next reader did not get the next line whole");
}
