//! `/dev/null` takes every write only where it is open for writing: a
//! descriptor opened on it for reading only fails a write with `EBADF`, as
//! any file does, so `exec 3< /dev/null; echo hi >&3` is bash's
//! `echo: write error: Bad file descriptor` with status 1.
//!
//! Each row runs twice, as `-c` text and from a script file, with stderr
//! on stdout; a line that starts with the shell's name starts with `SH`
//! instead. Every row was measured against bash 5.3.0 and 5.2.21 both ways.

#![cfg(unix)]

mod obash_support;

/// How a row runs: as the text of `-c`, or from the script file `s.sh`.
#[derive(Clone, Copy, Debug)]
enum Mode {
	C,
	Script,
}

/// Runs `script` with stderr on stdout in a private directory. Returns the
/// output, each line that starts with the shell's name (`$0` under `-c`:
/// the path obash was started by, [`obash_support::obash_path`]; `s.sh` for
/// the script) starting with `SH` instead, and the exit status.
fn run(script: &str, mode: Mode) -> (String, Option<i32>) {
	let dir = tempfile::tempdir().expect("a row directory");
	let script = format!("exec 2>&1; {script}");
	let mut cmd = obash_support::obash();
	cmd.current_dir(dir.path());
	let name = match mode {
		Mode::C => {
			cmd.args(["-c", &script]);
			obash_support::obash_path()
		},
		Mode::Script => {
			std::fs::write(dir.path().join("s.sh"), format!("{script}\n")).expect("the script file");
			cmd.arg("s.sh");
			"s.sh"
		},
	};
	let out = obash_support::output(&mut cmd);
	let prefix = format!("{name}: ");
	let text = String::from_utf8_lossy(&out.stdout)
		.lines()
		.map(|l| match l.strip_prefix(&prefix) {
			Some(rest) => format!("SH: {rest}\n"),
			None => format!("{l}\n"),
		})
		.collect();
	(text, out.status.code())
}

/// A write to `/dev/null` opened for reading only fails, from a builtin's
/// output and through a duplicate of the descriptor; opened for writing,
/// or for reading and writing, it takes the write.
#[test]
fn a_write_to_dev_null_opened_for_reading_fails() {
	let failed = |cmd: &str| format!("SH: line 1: {cmd}: write error: Bad file descriptor\ns=1\n");
	let rows = [
		("exec", "exec 3< /dev/null; echo hi >&3; echo \"s=$?\"", failed("echo")),
		("a command's own", "echo hi 3< /dev/null >&3; echo \"s=$?\"", failed("echo")),
		("standard input", "printf x < /dev/null >&0; echo \"s=$?\"", failed("printf")),
		("for writing", "exec 3> /dev/null; echo hi >&3; echo \"s=$?\"", "s=0\n".to_owned()),
		("both ways", "exec 3<> /dev/null; echo hi >&3; echo \"s=$?\"", "s=0\n".to_owned()),
	];
	let mut mismatches = Vec::new();
	for (name, script, want) in &rows {
		for mode in [Mode::C, Mode::Script] {
			let got = run(script, mode);
			if got != (want.clone(), Some(0)) {
				mismatches.push(format!("{name} ({mode:?}): {got:?}, want ({want:?}, 0)"));
			}
		}
	}
	assert!(mismatches.is_empty(), "{} rows differ:\n{}", mismatches.len(), mismatches.join("\n"));
}
