//! What the 256 MiB input limit does at the two callers that read a whole
//! input in one go: the script reader on standard input, and `zpty -w`.
//!
//! The limit (`probe::INPUT_MAX`) came in with the fix for a read of an
//! always-ready input that never ended. Both of these callers took the
//! probe's answer as "input", and a limit error is NOT input, so both
//! quietly did the wrong thing with it:
//!
//! - the script reader dropped the error and read on, leaving the parser in
//!   the MIDDLE of the line it had refused, so the rest of that line ran as
//!   the next command: a comment longer than the limit ran whatever followed
//!   it;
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
/// that read a file take about 4 s each on an idle machine. The pipe row
/// is the slow one: the writer must push 256 MiB through a pipe for the
/// shell to meet the limit, which took 122 s on this box at a load of
/// about 150, so the bound is far above the work rather than near it.
const KILL_AFTER: Duration = Duration::from_secs(900);

/// A file of `lead`, then `bytes` bytes of `b'x'`, then `tail`, removed when
/// the row ends.
struct Big(PathBuf);

impl Big {
	fn new(name: &str, lead: &[u8], bytes: usize, tail: &[u8]) -> Self {
		let path = std::env::temp_dir().join(format!("pi-shell-input-limit-{name}-{}", std::process::id()));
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
	assert!(
		stderr.contains("input longer than"),
		"the limit was not reported: stderr {stderr:?}"
	);
}

/// `zpty -w` of an input longer than the limit fails and says so, instead of
/// reporting a write it never made. A write inside the limit still succeeds
/// in the same run, so the row cannot pass by failing everything.
#[test]
fn a_zpty_write_past_the_limit_fails_and_a_small_one_still_works() {
	let big = Big::new("zpty", b"", PAST_LIMIT, b"\n");
	let script = std::env::temp_dir().join(format!("pi-shell-input-limit-zpty-{}.zsh", std::process::id()));
	fs::write(
		&script,
		format!(
			"zmodload zsh/zpty\n\
			 zpty tag cat\n\
			 zpty -w tag hello\n\
			 print \"small=$?\"\n\
			 zpty -w tag < {}\n\
			 print \"big=$?\"\n",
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
		"a write inside the limit failed, so this row proves nothing: stdout {stdout:?} stderr {stderr:?}"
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
	let path = std::env::temp_dir().join(format!("pi-shell-input-limit-small-{}", std::process::id()));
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

/// Run `script` with an input whose first line passes the limit and whose
/// last line prints `TAIL`, in the dialect `argv0` names, and give back
/// (stdout, stderr, status code).
fn refused_run(name: &str, argv0: &str, script: &[u8], args: &[&str]) -> (String, String, Option<i32>) {
	let big = Big::new(name, script, PAST_LIMIT, b"\nprintf 'TAIL\\n'\n");
	let input = fs::File::open(big.path()).expect("open the input file");
	let mut cmd = obash();
	cmd.arg0(argv0);
	for arg in args {
		cmd.arg(arg);
	}
	let child = cmd
		.stdin(Stdio::from(input))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code(),
	)
}

/// A DUPLICATE of the refused input is refused too. `zsh/system`'s
/// `sysopen` takes a duplicate, which shares the open file's position and
/// therefore holds the same refused tail; a duplicate with its own flags
/// would read it. Both orders are covered: the duplicate made before the
/// refusal, and after it.
///
/// Measured on a build whose duplicates did not carry the mark: both
/// orders printed TAIL out of the refused input.
#[test]
fn a_duplicate_of_a_refused_input_is_refused_too() {
	// One line: the shell reads the script from the same stream, so the
	// oversized line must be the NEXT line for the builtin to meet it.
	let before = b"zmodload zsh/system; sysopen -r -u 3 /dev/fd/0; read -r -u 3 v; print READ=$?\n";
	let (stdout, stderr, _) = refused_run("dup-before", "zsh", before, &["-s"]);
	assert!(
		!stdout.contains("TAIL"),
		"a duplicate made before the refusal read the refused tail: stdout {stdout:?} stderr {stderr:?}"
	);
	let after = b"zmodload zsh/system; read -r v; print READ=$?; sysopen -r -u 3 /dev/fd/0; . /dev/fd/3\n";
	let (stdout, stderr, _) = refused_run("dup-after", "zsh", after, &["-s"]);
	assert!(
		!stdout.contains("TAIL"),
		"a duplicate made after the refusal read the refused tail: stdout {stdout:?} stderr {stderr:?}"
	);
}

/// A NATIVE CHILD that inherits the refused input gets end of file. The
/// shell's mark cannot travel into another program, so a seekable input is
/// also moved to its end, which a child sharing the open file's position
/// sees; an input the host pumps is stopped at the pump.
///
/// Measured before those two repairs: the child ran the refused tail as
/// its own script.
#[test]
fn a_native_child_does_not_get_the_refused_tail() {
	let script = b"read -r v; printf 'READ=%s\\n' \"$?\"; /usr/bin/bash -s; printf 'NATIVE=%s\\n' \"$?\"\n";
	let (stdout, stderr, _) = refused_run("native", "obash", script, &["-s"]);
	assert!(
		stdout.contains("READ=1"),
		"the read was not refused, so this row proves nothing: stdout {stdout:?} stderr {stderr:?}"
	);
	assert!(
		!stdout.contains("TAIL"),
		"a native child ran a command out of the refused input: stdout {stdout:?}"
	);
}

/// AT A PROMPT a refused line is reported and ends the shell with a
/// failure, rather than passing as an ordinary end of input. An
/// interactive shell that treats the limit error as end of file exits 0
/// and says nothing about the line it dropped.
#[test]
fn a_refused_line_at_a_prompt_is_reported() {
	let script = b"true\n#";
	let (stdout, stderr, code) = refused_run("prompt", "obash", script, &["--norc", "-i", "-s"]);
	assert!(
		stderr.contains("input longer than"),
		"the prompt dropped a refused line without a word: stdout {stdout:?} stderr {stderr:?}"
	);
	assert_eq!(code, Some(1), "stdout {stdout:?} stderr {stderr:?}");
	assert!(!stdout.contains("TAIL"), "stdout {stdout:?}");
}

/// Control for the row above: a short line at the same prompt runs and the
/// shell ends with success. Without it, the row above would pass against a
/// shell that refused every interactive line.
#[test]
fn a_short_line_at_a_prompt_still_runs() {
	let path = std::env::temp_dir().join(format!("pi-shell-input-limit-prompt-{}", std::process::id()));
	fs::write(&path, b"printf 'INDEPENDENT\\n'\n").expect("write the script");
	let input = fs::File::open(&path).expect("open the input file");
	let child = obash()
		.args(["--norc", "-i", "-s"])
		.stdin(Stdio::from(input))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	let _ = fs::remove_file(&path);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	assert!(stdout.contains("INDEPENDENT"), "stdout {stdout:?}");
	assert_eq!(out.status.code(), Some(0), "stdout {stdout:?}");
}

/// A duplicate of a refused input taken BEFORE the limit was reached, on a
/// PIPE, is refused too. This row and the one above look alike and are not:
/// on a regular file the refusal also seeks to the end, so a duplicate
/// sharing that position reads end of file whether or not it holds the
/// mark. A pipe has no position to move, so only a mark shared by the
/// duplicate can stop it, and that is what this row measures.
///
/// Control: the same row on a build whose duplicates carry their own copy
/// of the mark, taken before the refusal and therefore unmarked, prints
/// `TAIL` out of the refused input.
#[test]
fn a_duplicate_taken_before_the_limit_is_refused_on_a_pipe() {
	// One line: the shell reads its script from the same stream, so the
	// oversized line must be the next one for the builtin to meet it. The
	// duplicate is taken FIRST, while nothing is refused yet.
	let lead = b"zmodload zsh/system; sysopen -r -u 3 /dev/fd/0; read -r v; print READ=$?; . /dev/fd/3\n";
	let big = Big::new("dup-pipe", lead, PAST_LIMIT, b"\nprintf 'TAIL\\n'\n");
	let mut producer = std::process::Command::new("/usr/bin/cat")
		.arg(big.path())
		.stdout(Stdio::piped())
		.stderr(Stdio::null())
		.spawn()
		.expect("spawn the writer");
	let pipe = producer.stdout.take().expect("the writer's pipe");
	let mut cmd = obash();
	cmd.arg0("zsh");
	let child = cmd
		.arg("-s")
		.stdin(Stdio::from(pipe))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	// The writer parks as soon as the shell stops reading: end it here, or
	// it holds the pipe until the row's process does.
	let _ = producer.kill();
	let _ = producer.wait();
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
	assert!(
		stdout.contains("READ=1"),
		"the read was not refused, so this row proves nothing: stdout {stdout:?} stderr {stderr:?}"
	);
	assert!(
		!stdout.contains("TAIL"),
		"a duplicate taken before the limit read the refused tail from a pipe: stdout {stdout:?} stderr {stderr:?}"
	);
}
