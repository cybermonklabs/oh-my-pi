//! A line past the input limit (`probe::INPUT_MAX`, 256 MiB) on a terminal
//! leaves nothing of itself for the terminal's next reader. That reader is
//! here what it is in use: the shell that started obash, reading the same
//! terminal once obash exits. Had obash left the rest of the refused line in
//! the terminal's input queue, that shell would read it as its next line and
//! run it as commands.
//!
//! The terminal is a pty in raw mode. In canonical mode the kernel ends a
//! line at 4095 bytes, so no line there reaches the limit; a program that
//! puts its terminal in raw mode (a line editor, `stty raw`) gets every byte
//! its writer sends.
//!
//! A terminal's refusal drains the rest of the line for a bound
//! (`probe::TERMINAL_DRAIN_NS`, 5 s): a line queued after the refused one
//! then reaches the next reader whole. Past that bound the shell discards
//! what the terminal holds unread (`tcflush`), goes on discarding until a
//! delimiter comes (`probe::TERMINAL_AFTER_FLUSH_NS`, 10 s), and says so in
//! the refusal. A read bounded by a count (`read -N`) has no line to drain:
//! it flushes at once.
//!
//! Each row reads 256 MiB from a pty one byte at a time (a byte read past
//! the delimiter of a terminal cannot be given back), which takes minutes:
//! the bound is far above it.
#![cfg(target_os = "linux")]

mod obash_support;

use std::{
	fs,
	io::Write as _,
	os::fd::AsRawFd as _,
	path::{Path, PathBuf},
	process::Stdio,
	time::{Duration, Instant},
};

use pi_shell::{bash::TtyInfo, sys::tty};

use crate::obash_support::{command, finish, obash_path};

/// One byte past the input limit (`probe::INPUT_MAX`, 256 MiB).
const PAST_LIMIT: usize = (256 << 20) + 1;

/// The time after which a run is killed: a run that never ends.
const KILL_AFTER: Duration = Duration::from_secs(1500);

/// What the shell says when it refuses an input.
const REFUSED: &str = "input longer than";

/// What the refusal adds when the terminal's pending input was discarded.
const DISCARDED: &str = "pending terminal input was discarded";

/// The line the test writes once obash has exited, so the next reader
/// always gets a line: what it reads before this one was left by obash.
const SENTINEL: &str = "SENTINEL_AFTER_EXIT";

/// How the terminal is written.
enum Feed {
	/// These bytes, all at once.
	Bulk(Vec<u8>),
	/// [`PAST_LIMIT`] bytes of `x`, then another process writes `x` every
	/// 200 ms for 8 s (past the drain's first bound), then a newline and
	/// `echo NEXT`: bytes that come after the flush.
	Slow,
}

/// What one run left.
struct Ran {
	/// The first line the shell that started obash read after it exited.
	next:   String,
	/// obash's stdout and stderr.
	stdout: String,
	stderr: String,
	/// obash's exit status.
	status: String,
}

/// [`PAST_LIMIT`] bytes of `x`, then `tail`.
fn bulk(tail: &[u8]) -> Vec<u8> {
	let mut bytes = vec![b'x'; PAST_LIMIT];
	bytes.extend_from_slice(tail);
	bytes
}

/// A pty whose terminal side is in raw mode: (master, terminal).
fn raw_pty() -> (fs::File, fs::File) {
	let (master, term, _) = tty::open_pty(Some(TtyInfo { rows: 24, cols: 80 })).expect("open a pty");
	let term = fs::File::from(term);
	// SAFETY: `termios` is plain data that tcgetattr fills for the open
	// descriptor; cfmakeraw and tcsetattr read and write only it.
	unsafe {
		let mut t: libc::termios = std::mem::zeroed();
		assert_eq!(libc::tcgetattr(term.as_raw_fd(), &raw mut t), 0, "tcgetattr");
		libc::cfmakeraw(&raw mut t);
		assert_eq!(libc::tcsetattr(term.as_raw_fd(), libc::TCSANOW, &raw const t), 0, "tcsetattr");
	}
	(fs::File::from(master), term)
}

/// Wait for `path` to exist.
fn wait_for(path: &Path, what: &str) {
	let deadline = Instant::now() + KILL_AFTER;
	while !path.exists() {
		assert!(Instant::now() < deadline, "{what} never came");
		std::thread::sleep(Duration::from_millis(50));
	}
}

/// Run obash with `args` and `env` on a raw pty, started by `/bin/sh`,
/// which then reads one line of the same terminal as the next reader.
fn on_tty(args: &[&str], env: &[(&str, &str)], feed: Feed) -> Ran {
	let dir = tempfile::tempdir().expect("temp dir");
	let at = |name: &str| -> PathBuf { dir.path().join(name) };
	let (master, term) = raw_pty();
	let script = r#"o=$1; shift; "$o" "$@" >out 2>err; echo $? >status; IFS= read -r line; printf '%s' "$line" >next"#;
	let mut sh = command("/bin/sh");
	sh.args(["-c", script, "sh", obash_path()])
		.args(args)
		.current_dir(dir.path());
	for (k, v) in env {
		sh.env(k, v);
	}
	sh.stdin(Stdio::from(term))
		.stdout(Stdio::null())
		.stderr(Stdio::null());
	let child = sh.spawn().expect("spawn sh");
	drop(sh);
	let mut writer = master.try_clone().expect("clone the master");
	let feeding = std::thread::spawn(move || match feed {
		Feed::Bulk(bytes) => {
			let _ = writer.write_all(&bytes);
		},
		Feed::Slow => {
			let _ = writer.write_all(&vec![b'x'; PAST_LIMIT]);
			let mut slow = command("/bin/sh");
			slow.args([
				"-c",
				"i=0; while [ $i -lt 40 ]; do printf x; sleep 0.2; i=$((i+1)); done; printf '\\necho \
				 NEXT\\n'",
			]);
			slow.stdout(Stdio::from(writer)).stderr(Stdio::null());
			let _ = slow.status();
		},
	});
	wait_for(&at("status"), "obash's exit");
	feeding.join().expect("the feed");
	let mut master = master;
	master
		.write_all(format!("{SENTINEL}\n").as_bytes())
		.expect("write the sentinel");
	let _ = finish(child, KILL_AFTER);
	let read = |name: &str| fs::read_to_string(at(name)).unwrap_or_default();
	let ran = Ran {
		next:   read("next"),
		stdout: read("out"),
		stderr: read("err"),
		status: read("status"),
	};
	eprintln!(
		"obash {args:?}: status {:?}; next line {:?}; stdout {:?}; stderr {:?}",
		ran.status.trim(),
		ran.next,
		ran.stdout,
		ran.stderr
	);
	ran
}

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

/// A writer in another process that is still sending the refused line past
/// the drain's first bound: the shell flushes the terminal, goes on
/// discarding until the newline, and says so; the next reader gets the line
/// after it, and nothing of the line's rest.
#[test]
fn a_slow_writer_s_rest_of_a_refused_line_reaches_no_next_reader() {
	let ran = on_tty(&["-s"], &[], Feed::Slow);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: {:?}", ran.stderr);
	assert!(ran.stderr.contains(DISCARDED), "the flush was not reported: {:?}", ran.stderr);
	assert!(!ran.next.contains('x'), "the next reader got the rest of the line: {:?}", ran.next);
	assert_eq!(ran.next, "echo NEXT", "the next reader did not get the next line whole");
}

/// `read -N` of a terminal has no line to drain: at the limit it flushes
/// the terminal at once, which also discards the line queued after the
/// refused bytes, and says so. The next reader gets only what comes after
/// obash exits. Without the flush it would get the queued ` TAIL` line.
#[test]
fn a_counted_read_past_the_limit_flushes_the_terminal_and_says_so() {
	let ran = on_tty(
		&["-c", "read -N 400000000 v; echo \"READ=$?\""],
		&[],
		Feed::Bulk(bulk(b" TAIL\nNEXT\n")),
	);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: {:?}", ran.stderr);
	assert!(ran.stderr.contains(DISCARDED), "the flush was not reported: {:?}", ran.stderr);
	assert!(ran.stdout.contains("READ=1"), "the read did not fail: {:?}", ran.stdout);
	assert_eq!(ran.next, SENTINEL, "the next reader got what obash left on the terminal");
}
