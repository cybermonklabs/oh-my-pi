#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "`obash_support` is shared by the test binaries, and each uses part of it"
)]
//! What the input limit does at the two callers that read a whole input in
//! one go: the script reader on standard input, and `zpty -w`.
//!
//! The limit (`EngineConfig::input_limit`) came in with the fix for a read of
//! an always-ready input that never ended. Both of these callers took the
//! probe's answer as "input", and a limit error is NOT input, so both
//! quietly did the wrong thing with it:
//!
//! - the script reader dropped the error and read on, leaving the parser in the
//!   MIDDLE of the line it had refused, so the rest of that line ran as the
//!   next command: a comment longer than the limit ran whatever followed it;
//! - `zpty -w` reported status 0 for a write it never made, so the caller
//!   waited for the reply of a command that was never sent.
//!
//! A here-document whose body the limit cuts is one more case of the first:
//! once the reader stopped, the parser ran the open command with the part
//! of its body read before the limit, a cut nobody was told of. It runs
//! nothing now, and the shell ends with status 1.
//!
//! Every row runs the obash built with omp-shell's `test-support` feature at
//! a 256 KiB limit (`obash_small`): the default, 256 MiB, takes a read of a
//! pipe a byte at a time for minutes, and the limit's value is not what a row
//! here checks. The rows past the limit take their input from a FILE of the
//! limit + 1 bytes, and the shared-stream row from a pipe as well: its writer
//! thread ends with a broken pipe once the shell is gone.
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

use crate::obash_support::{
	INPUT_LIMIT_ENV, SMALL_LIMIT, SMALL_REFUSED, command, finish, obash_path, obash_small,
	product_built_apart,
};

/// One byte past the rows' input limit ([`SMALL_LIMIT`]).
const PAST_LIMIT: usize = SMALL_LIMIT + 1;

/// The time after which a run is killed: a run that never ends. A `read` of
/// a pipe takes a byte per read (bash's `read` does too: nothing past the
/// line may be taken): 256 MiB that way took 337 s on the CI's ubuntu runner
/// (`drain_cost`, run 52632721436), about 1.3 s per MiB, and under gVisor
/// the pipe rows of `process_input_pin` took up to 3782 s for 256 MiB, about
/// 15 s per MiB (sami-checks run 52701968361). The nextest bound of a row
/// (`.config/nextest.toml`, 240 s) is past this one, so a run that never ends
/// fails here.
const KILL_AFTER: Duration = Duration::from_secs(120);

/// A file of `lead`, then `bytes` bytes of `b'x'`, then `tail`, in a
/// directory of its own that goes when the row ends. Every row has its own
/// directory: the rows of one libtest process share its id, so a name made
/// from the id is one file for all of them (the gate runs this binary so).
struct Big {
	_dir: tempfile::TempDir,
	path: PathBuf,
}

impl Big {
	fn new(name: &str, lead: &[u8], bytes: usize, tail: &[u8]) -> Self {
		let dir = tempfile::tempdir().expect("temp dir");
		let path = dir.path().join(name);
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
		Self { _dir: dir, path }
	}

	fn path(&self) -> &Path {
		&self.path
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
	let child = obash_small()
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
	assert!(stderr.contains(SMALL_REFUSED), "the limit was not reported: stderr {stderr:?}");
	assert_eq!(
		out.status.code(),
		Some(1),
		"a shell whose script line was refused did not report it in its status: stderr {stderr:?}"
	);
}

/// The command that owns a here-document whose body the limit cut does NOT
/// run, and the shell ends non-zero (1) with the limit on standard error.
/// Running `cat` on the part of the body read before the limit, and ending
/// 0, would be a cut nobody is told of.
///
/// bash runs such a command: a here-document ended by the end of the input
/// is a warning there. Here the input did not end; the shell cut it, so it
/// reports the cut instead of acting on part of it.
#[test]
fn a_here_document_cut_by_the_limit_runs_nothing_and_fails() {
	let big = Big::new(
		"heredoc",
		b"cat <<EOF\nbody before\n",
		PAST_LIMIT,
		b"\nbody after\nEOF\necho TAIL\n",
	);
	let input = fs::File::open(big.path()).expect("open the input file");
	let child = obash_small()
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
		!stdout.contains("body before"),
		"`cat` ran on the part of its body read before the limit: stdout {stdout:?}"
	);
	assert!(!stdout.contains("TAIL"), "the text after the cut ran: stdout {stdout:?}");
	assert!(stderr.contains(SMALL_REFUSED), "the cut was not reported: stderr {stderr:?}");
	assert_eq!(
		out.status.code(),
		Some(1),
		"a shell that cut a here-document did not report it in its status: stderr {stderr:?}"
	);
}

/// Control for the row above: the same shape INSIDE the limit runs the
/// command with its whole body and the script goes on, status 0. Without
/// this, the row above would pass against a shell that refused every
/// here-document.
#[test]
fn a_here_document_inside_the_limit_still_feeds_its_command() {
	let dir = tempfile::tempdir().expect("temp dir");
	let path = dir.path().join("heredoc");
	fs::write(&path, b"cat <<EOF\nbody before\nbody after\nEOF\necho TAIL\n")
		.expect("write the script");
	let input = fs::File::open(&path).expect("open the input file");
	let child = obash_small()
		.arg("-s")
		.stdin(Stdio::from(input))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	drop(dir);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
	assert!(
		stdout.contains("body before"),
		"the here-document did not reach its command: {stdout:?}"
	);
	assert!(stdout.contains("TAIL"), "the script stopped after the here-document: {stdout:?}");
	assert_eq!(out.status.code(), Some(0), "stdout {stdout:?} stderr {stderr:?}");
}

/// `zpty -w` of an input longer than the limit fails and says so, instead of
/// reporting a write it never made. A write inside the limit still reaches
/// the command in the same run (its line comes back), so the row cannot pass
/// by failing everything.
#[test]
fn a_zpty_write_past_the_limit_fails_and_a_small_one_still_works() {
	let big = Big::new("zpty", b"", PAST_LIMIT, b"\n");
	let dir = tempfile::tempdir().expect("temp dir");
	let script = dir.path().join("zpty.zsh");
	fs::write(
		&script,
		format!(
			"zmodload zsh/zpty\nzpty tag cat\nzpty -w tag hello\nprint \"small=$?\"\nzpty -r tag \
			 reply\nprint -r \"reply=${{reply%%$'\\r'*}}\"\nzpty -w tag < {}\nprint \"big=$?\"\n",
			big.path().display()
		),
	)
	.expect("write the script");
	let child = obash_small()
		.arg0("zsh")
		.arg(&script)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	drop(dir);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
	assert!(
		stdout.contains("small=0"),
		"a write inside the limit failed, so this row proves nothing: stdout {stdout:?} stderr \
		 {stderr:?}"
	);
	// The status alone would pass with the small write dropped: its line
	// must come back from the command on the pty.
	assert!(
		stdout.contains("reply=hello"),
		"the write inside the limit never reached the command, so this row proves nothing: stdout \
		 {stdout:?} stderr {stderr:?}"
	);
	assert!(
		stdout.contains("big=1"),
		"a write past the limit reported success: stdout {stdout:?} stderr {stderr:?}"
	);
	assert!(stderr.contains(SMALL_REFUSED), "the dropped write was not reported: stderr {stderr:?}");
}

/// A builtin that reads past the limit from the SAME stream the script is
/// read from drops the rest of its line, and the parser goes on at the next
/// line: nothing of the refused line runs (`TAIL`), the next line does
/// (`NEXT`), and the script ends 0 with it. On a file and on a pipe: a seek
/// to the end of a file would hide a drain that stopped short, as the next
/// line would not run either; a pipe cannot be seeked.
///
/// Measured before the stream was handled at all: `read -r v` of an
/// oversized line failed with the limit diagnostic, and the shell then ran
/// the end of the refused line as a command.
#[test]
fn a_capped_read_drops_the_rest_of_its_line_and_the_script_goes_on() {
	let big = Big::new("shared", b"read -r v\n", PAST_LIMIT, b" ; echo TAIL\necho NEXT\n");
	for pipe in [false, true] {
		let mut command = obash_small();
		command
			.arg("-s")
			.stdout(Stdio::piped())
			.stderr(Stdio::piped());
		if pipe {
			command.stdin(Stdio::piped());
		} else {
			command.stdin(Stdio::from(fs::File::open(big.path()).expect("open the input file")));
		}
		let mut child = command.spawn().expect("spawn");
		let writer = child.stdin.take().map(|mut sink| {
			let path = big.path().to_owned();
			std::thread::spawn(move || {
				let mut file = fs::File::open(path).expect("open the input file");
				// A broken pipe ends the copy: the shell stopped reading.
				let _ = std::io::copy(&mut file, &mut sink);
			})
		});
		let out = finish(child, KILL_AFTER);
		if let Some(writer) = writer {
			writer.join().expect("the feed thread");
		}
		let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
		let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
		assert!(
			!stdout.contains("TAIL"),
			"pipe={pipe}: the script ran the end of the refused line: stdout {stdout:?}"
		);
		assert!(
			stderr.contains(SMALL_REFUSED),
			"pipe={pipe}: the refused read was not reported: stderr {stderr:?}"
		);
		assert!(
			stdout.contains("NEXT"),
			"pipe={pipe}: the script did not go on at the next line: stdout {stdout:?} stderr \
			 {stderr:?}"
		);
		assert_eq!(
			out.status.code(),
			Some(0),
			"pipe={pipe}: the script's last command was `echo NEXT`: stderr {stderr:?}"
		);
	}
}

/// Control for the row above: the same shape INSIDE the limit reads the
/// line and runs the command after it. Without this, the row above would
/// pass against a shell that refused every input.
#[test]
fn a_read_inside_the_limit_still_feeds_the_script() {
	let dir = tempfile::tempdir().expect("temp dir");
	let path = dir.path().join("small");
	fs::write(&path, b"read -r v\nhello\necho TAIL $v\n").expect("write the script");
	let input = fs::File::open(&path).expect("open the input file");
	let child = obash_small()
		.arg("-s")
		.stdin(Stdio::from(input))
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()
		.expect("spawn");
	let out = finish(child, KILL_AFTER);
	drop(dir);
	let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
	assert!(
		stdout.contains("TAIL hello"),
		"an ordinary read of a line stopped the script: stdout {stdout:?}"
	);
	assert_eq!(out.status.code(), Some(0), "stdout {stdout:?}");
}

/// The input limit in the environment ([`INPUT_LIMIT_ENV`]) is the
/// test-support build's alone. That build takes the variable out of its
/// environment and refuses a line one byte past it; the product obash leaves
/// the variable to its shell and reads the same line whole, at its default
/// limit (256 MiB). The product half runs where the runner builds the product
/// apart (Bazel's `:obash`, beside `:obash_test_support`): Cargo builds one
/// obash, with the features the workspace gives omp-shell, and on Linux the
/// tests of omp-natives give it `test-support`.
#[test]
fn the_product_obash_ignores_the_input_limit_variable() {
	let big = Big::new("line", b"", PAST_LIMIT, b"\n");
	let probe = "read -r v; echo \"READ=$? LEN=${#v} VAR=${PI_SHELL_INPUT_LIMIT-unset}\"";
	let run = |mut command: std::process::Command| {
		let input = fs::File::open(big.path()).expect("open the input file");
		let child = command
			.args(["-c", probe])
			.stdin(Stdio::from(input))
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.spawn()
			.expect("spawn");
		let out = finish(child, KILL_AFTER);
		(
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
		)
	};
	let (stdout, stderr) = run(obash_small());
	assert_eq!(
		stdout, "READ=1 LEN=0 VAR=unset\n",
		"the test-support obash did not take the limit from the variable: stderr {stderr:?}"
	);
	assert!(stderr.contains(SMALL_REFUSED), "the limit was not reported: stderr {stderr:?}");
	if !product_built_apart() {
		// This runner builds one obash, with the workspace's features: there
		// is no product obash to run. A row prints nothing when it passes.
		return;
	}
	let mut product = command(obash_path());
	product
		.arg("--no-extras")
		.env(INPUT_LIMIT_ENV, SMALL_LIMIT.to_string());
	let (stdout, stderr) = run(product);
	assert_eq!(
		stdout,
		format!("READ=0 LEN={PAST_LIMIT} VAR={SMALL_LIMIT}\n"),
		"the product obash took the input limit from the variable: stderr {stderr:?}"
	);
	assert!(
		!stderr.contains(SMALL_REFUSED),
		"the product obash refused the line: stderr {stderr:?}"
	);
}
