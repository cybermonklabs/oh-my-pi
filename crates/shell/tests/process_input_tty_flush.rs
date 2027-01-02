#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "`obash_support` and `tty_input_support` are shared by the test binaries, and each \
	          uses part of them"
)]
//! A terminal's refusal past the drain's bound, and a read bounded by a
//! count, flush the terminal and say so. Past the drain's bound
//! (`probe::TERMINAL_DRAIN_NS`, 5 s) the shell discards what the terminal
//! holds unread (`tcflush`), goes on discarding until a delimiter comes
//! (`probe::TERMINAL_AFTER_FLUSH_NS`, 10 s), and says so in the refusal. A
//! read bounded by a count (`read -N`) has no line to drain: it flushes at
//! once. Either way the terminal's next reader, the shell that started obash,
//! gets nothing of the refused input. The drain itself is in
//! `process_input_tty`; the run, the pty and the rows' time are in
//! `tty_input_support`.
#![cfg(target_os = "linux")]

mod obash_support;
mod tty_input_support;

use crate::{
	obash_support::{INPUT_LIMIT_ENV, SMALL_LIMIT},
	tty_input_support::{DISCARDED, Feed, REFUSED, SENTINEL, TRAPPED_SCRIPT, on_tty},
};

/// A writer that is still sending the refused line past the drain's first
/// bound: the shell flushes the terminal, goes on discarding until the
/// newline, and says so; the next reader gets the line after it, and
/// nothing of the line's rest.
#[test]
fn a_slow_writer_s_rest_of_a_refused_line_reaches_no_next_reader() {
	let ran = on_tty(&["-s"], &[], Feed::Slow);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: {:?}", ran.stderr);
	assert!(ran.stderr.contains(DISCARDED), "the flush was not reported: {:?}", ran.stderr);
	assert!(!ran.next.contains('x'), "the next reader got the rest of the line: {:?}", ran.next);
	assert_eq!(ran.next, "echo NEXT", "the next reader did not get the next line whole");
}

/// `read -n` of a line of `\x` pairs refuses it for the 4 bytes it keeps
/// beside each escaped character while the bytes read are under the limit,
/// and the rest of the line drains as the rest of a line past the limit
/// does. The writer is still sending it past the drain's first bound: the
/// shell flushes the terminal, goes on discarding until the newline, and
/// the refusal `read` reports says so. The next reader gets the line after
/// it. Before, `read` reported its own refusal, which did not name what
/// the drain discarded.
#[test]
fn a_read_refused_for_its_escapes_on_a_terminal_says_what_its_drain_discarded() {
	let n = SMALL_LIMIT / 3;
	let script = format!("read -n {n} v; echo \"READ=$?\"");
	let ran = on_tty(&["-c", &script], &[], Feed::SlowEscaped(n));
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: {:?}", ran.stderr);
	assert!(ran.stderr.contains(DISCARDED), "the flush was not reported: {:?}", ran.stderr);
	assert!(ran.stdout.contains("READ=1"), "the read did not fail: {:?}", ran.stdout);
	assert!(!ran.next.contains('x'), "the next reader got the rest of the line: {:?}", ran.next);
	assert_eq!(ran.next, "echo NEXT", "the next reader did not get the next line whole");
}

/// The input limit of
/// [`a_counted_read_past_the_limit_flushes_the_terminal_and_says_so`]:
/// its line, past it, fits on the terminal whole before obash starts.
const FEW_BYTES: usize = 1024;

/// `read -N` of a terminal has no line to drain: at the limit it flushes
/// the terminal at once, which also discards the line queued after the
/// refused bytes, and says so. The line and the one after it are on the
/// terminal before obash starts, so both are queued when the flush comes.
/// The next reader gets only what comes after obash exits. Without the
/// flush it would get the queued ` TAIL` line.
#[test]
fn a_counted_read_past_the_limit_flushes_the_terminal_and_says_so() {
	let mut line = vec![b'x'; FEW_BYTES + 1];
	line.extend_from_slice(b" TAIL\nNEXT\n");
	let limit = FEW_BYTES.to_string();
	let ran = on_tty(
		&["-c", "read -N 400000000 v; echo \"READ=$?\""],
		&[(INPUT_LIMIT_ENV, &limit)],
		Feed::Prefilled(line),
	);
	let refused = format!("input exceeds {FEW_BYTES} bytes, the most a read keeps");
	assert!(ran.stderr.contains(&refused), "the limit was not reported: {:?}", ran.stderr);
	assert!(ran.stderr.contains(DISCARDED), "the flush was not reported: {:?}", ran.stderr);
	assert!(ran.stdout.contains("READ=1"), "the read did not fail: {:?}", ran.stdout);
	assert_eq!(ran.next, SENTINEL, "the next reader got what obash left on the terminal");
}

/// A trap that ends obash while a read drains a terminal's refused line
/// cuts the drain, and the cut discards what the terminal holds unread: the
/// rest of the line and the line after it, written while the trap sleeps
/// (the read waits under it), reach no next reader. Without that flush the
/// shell that started obash reads the rest of the refused line as its next
/// line.
#[test]
fn a_trap_s_exit_during_a_terminal_s_drain_leaves_nothing_for_the_next_reader() {
	let ran = on_tty(&["-c", TRAPPED_SCRIPT], &[], Feed::Trapped);
	assert_eq!(
		ran.status.trim(),
		"3",
		"the trap did not end obash: stdout {:?}, stderr {:?}",
		ran.stdout,
		ran.stderr
	);
	assert_eq!(ran.next, SENTINEL, "the next reader got what obash left on the terminal");
}
