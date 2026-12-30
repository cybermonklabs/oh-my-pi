//! What the 256 MiB input limit does at the two callers that read a whole
//! input in one go: the script reader on standard input, and `zpty -w`.
//!
//! The limit (`probe::INPUT_MAX`) came in with the fix for a read of an
//! always-ready input that never ended. Both of these callers took the
//! probe's answer as "input", and a limit error is NOT input, so both
//! quietly did the wrong thing with it:
//!
//! - the script reader dropped the error and read on, leaving the parser in the
//!   MIDDLE of the line it had refused, so the rest of that line ran as the
//!   next command: a comment longer than the limit ran whatever followed it;
//! - `zpty -w` reported status 0 for a write it never made, so the caller
//!   waited for the reply of a command that was never sent.
//!
//! Both rows take their input from a FILE of 256 MiB + 1 bytes, one byte
//! past the limit. A pipe would park the writer as soon as the shell stops
//! reading, which is the very behaviour under test.
#![cfg(target_os = "linux")]

mod obash_support;

use std::{
	fs,
	io::Write,
	os::unix::process::CommandExt as _,
	path::{Path, PathBuf},
	process::Stdio,
	time::Duration,
};

use crate::obash_support::{finish, obash};

/// One byte past the input limit (`probe::INPUT_MAX`, 256 MiB).
const PAST_LIMIT: usize = (256 << 20) + 1;

/// The time after which a run is killed: a run that never ends. The rows
/// take about 4 s each on an idle machine and this box can carry a load of
/// thousands, so the bound is far above the work, not near it.
const KILL_AFTER: Duration = Duration::from_secs(180);

/// A file of `lead`, then `bytes` bytes of `b'x'`, then `tail`, removed when
/// the row ends.
struct Big(PathBuf);

impl Big {
	fn new(name: &str, lead: &[u8], bytes: usize, tail: &[u8]) -> Self {
		let path =
			std::env::temp_dir().join(format!("pi-shell-input-limit-{name}-{}", std::process::id()));
		let mut file = fs::File::create(&path).expect("create the input file");
		file.write_all(lead).expect("write the lead");
		let piece = vec![b'x'; 1 << 20];
		let mut left = bytes;
		while left > 0 {
			let take = left.min(piece.len());
			file.write_all(&piece[..take]).expect("write the filler");
			left -= take;
		}
		file.write_all(tail).expect("write the tail");
		file.sync_all().expect("flush the input file");
		Self(path)
	}

	fn path(&self) -> &Path {
		&self.0
	}
}

impl Drop for Big {
	fn drop(&mut self) {
		let _ = fs::remove_file(&self.0);
	}
}

/// A comment line longer than the limit runs nothing: not the text after the
/// limit, and not the command the line itself ends with. The shell says the
/// input was too long and stops reading that input.
///
/// Before the repair the run printed `TAIL` and reported `xx…: command not
/// found`: the bytes of the comment past the limit became the next command.
#[test]
fn a_script_line_past_the_limit_runs_nothing_after_it() {
	let big = Big::new("script", b"# ", PAST_LIMIT, b" ; echo TAIL\n");
	let input = fs::File::open(big.path()).expect("open the input file");
	let child = obash()
		.arg("-s")
		.stdin(Stdio::from(input))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
	assert!(!stdout.contains("TAIL"), "the text after the limit ran: stdout {stdout:?}");
	assert!(
		!stderr.contains("command not found"),
		"the comment's own bytes ran as a command: stderr {stderr:?}"
	);
	assert!(stderr.contains("input longer than"), "the limit was not reported: stderr {stderr:?}");
}

/// `zpty -w` of an input longer than the limit fails and says so, instead of
/// reporting a write it never made. A write inside the limit still succeeds
/// in the same run, so the row cannot pass by failing everything.
#[test]
fn a_zpty_write_past_the_limit_fails_and_a_small_one_still_works() {
	let big = Big::new("zpty", b"", PAST_LIMIT, b"\n");
	let script =
		std::env::temp_dir().join(format!("pi-shell-input-limit-zpty-{}.zsh", std::process::id()));
	fs::write(
		&script,
		format!(
			"zmodload zsh/zpty\nzpty tag cat\nzpty -w tag hello\nprint \"small=$?\"\nzpty -w tag < \
			 {}\nprint \"big=$?\"\n",
			big.path().display()
		),
	)
	.expect("write the script");
	let child = obash()
		.arg0("zsh")
		.arg(&script)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	let _ = fs::remove_file(&script);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
	assert!(
		stdout.contains("small=0"),
		"a write inside the limit failed, so this row proves nothing: stdout {stdout:?} stderr \
		 {stderr:?}"
	);
	assert!(
		stdout.contains("big=1"),
		"a write past the limit reported success: stdout {stdout:?} stderr {stderr:?}"
	);
	assert!(
		stderr.contains("input longer than"),
		"the dropped write was not reported: stderr {stderr:?}"
	);
}

/// A builtin that reads past the limit from the SAME stream the script is
/// read from leaves nothing for the parser to run. The limit refuses the
/// input and marks the stream, so the script's next read sees end of file
/// rather than the middle of a message the shell never saw whole.
///
/// Measured before the stream was marked: `read -r v` of an oversized line
/// failed with the limit diagnostic, and the shell then ran `echo TAIL` from
/// inside the refused input. The same held for `. /dev/stdin`, `select`, the
/// zsh prompt and a file confirmation, which is why the mark is on the
/// stream rather than at each caller.
#[test]
fn a_capped_read_leaves_nothing_for_the_script_to_run() {
	let big = Big::new("shared", b"read -r v\n", PAST_LIMIT, b"\necho TAIL\n");
	let input = fs::File::open(big.path()).expect("open the input file");
	let child = obash()
		.arg("-s")
		.stdin(Stdio::from(input))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
	assert!(
		!stdout.contains("TAIL"),
		"the script ran a command out of the refused input: stdout {stdout:?}"
	);
	assert!(
		stderr.contains("input longer than"),
		"the refused read was not reported: stderr {stderr:?}"
	);
	assert_eq!(
		out.status.code(),
		Some(1),
		"a script whose input was refused reported success: stderr {stderr:?}"
	);
}

/// Control for the row above: the same shape INSIDE the limit reads the
/// line and runs the command after it. Without this, the row above would
/// pass against a shell that refused every input.
#[test]
fn a_read_inside_the_limit_still_feeds_the_script() {
	let path =
		std::env::temp_dir().join(format!("pi-shell-input-limit-small-{}", std::process::id()));
	fs::write(&path, b"read -r v\nhello\necho TAIL $v\n").expect("write the script");
	let input = fs::File::open(&path).expect("open the input file");
	let child = obash()
		.arg("-s")
		.stdin(Stdio::from(input))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	let _ = fs::remove_file(&path);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	assert!(
		stdout.contains("TAIL hello"),
		"an ordinary read of a line stopped the script: stdout {stdout:?}"
	);
	assert_eq!(out.status.code(), Some(0), "stdout {stdout:?}");
}
