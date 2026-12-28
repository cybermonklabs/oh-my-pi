//! The process shell's whole reads are bounded (`pi_shell::process`): a
//! script operand, a startup file and a script on stdin longer than the
//! limit of held input (`INPUT_MAX`, 256 MiB) fail with the named error, as
//! the builtins do. Before, each was read to its end with no limit:
//! `omp bash /dev/zero` grew until the process ran out of memory.
//!
//! Each input here is one byte past the limit, a sparse file of NULs (no
//! disk taken where the filesystem allows), so the code before the fix reads
//! it to its end and the row fails at its own assertion, not by a lost
//! runner.

mod obash_support;

use std::{fs, path::Path, process::Stdio};

use crate::obash_support::{obash, output};

/// What the shell prints for input past the limit.
const TOO_LONG: &str = "input longer than 268435456 bytes";

/// The limit of held input, `pi_builtins::held::INPUT_MAX`.
const INPUT_MAX: u64 = 256 << 20;

/// `dir/name`: [`INPUT_MAX`] + 1 NUL bytes, made by setting the length.
fn past_the_limit(dir: &Path, name: &str) -> std::path::PathBuf {
	let path = dir.join(name);
	fs::File::create(&path)
		.and_then(|f| f.set_len(INPUT_MAX + 1))
		.expect("make the file");
	path
}

/// `bytes` as text, cut to its first and last 300 characters.
fn text(bytes: &[u8]) -> String {
	let s = String::from_utf8_lossy(bytes);
	let n = s.chars().count();
	if n > 600 {
		let head: String = s.chars().take(300).collect();
		let tail: String = s.chars().skip(n - 300).collect();
		format!("{head} ... {tail}")
	} else {
		s.into_owned()
	}
}

/// `bash FILE` with a script past the limit: `bash: FILE: input longer than
/// 268435456 bytes`, status 126: bash 5.2 `open_shell_script` (shell.c
/// 1655-1676) exits `EX_NOEXEC` (126, shell.h 64) when the read of the
/// script fails. Before, the whole file was read and then refused as a
/// binary file.
#[test]
fn a_bash_script_past_the_limit_fails() {
	let dir = tempfile::tempdir().expect("temp dir");
	let big = past_the_limit(dir.path(), "big");
	let out = output(obash().arg(&big));
	let err = text(&out.stderr);
	assert!(err.contains(TOO_LONG), "no {TOO_LONG:?}: {err}");
	assert_eq!(out.status.code(), Some(126), "{err}");
}

/// `zsh FILE` with a script past the limit: the named error, status 127,
/// the status the process gives a script zsh cannot read
/// (`read_zsh_script`: zsh 5.9 `setupshin`'s "can't open input file"
/// status). Before, the whole file was read. Unix only: the dialect comes
/// from `argv[0]`, which `std` sets only on Unix (`CommandExt::arg0`).
#[cfg(unix)]
#[test]
fn a_zsh_script_past_the_limit_fails() {
	use std::os::unix::process::CommandExt as _;
	let dir = tempfile::tempdir().expect("temp dir");
	let big = past_the_limit(dir.path(), "big");
	let out = output(obash().arg0("zsh").arg(&big));
	let err = text(&out.stderr);
	assert!(err.contains(TOO_LONG), "no {TOO_LONG:?}: {err}");
	assert_eq!(out.status.code(), Some(127), "{err}");
}

/// `bash --pretty-print` reads its script from stdin whole: past the limit,
/// `bash: -: input longer than 268435456 bytes` and status 2, the status
/// this path already gives a failed read of stdin (`process::input`).
/// Before, stdin was read to its end.
#[test]
fn a_script_on_stdin_past_the_limit_fails() {
	let dir = tempfile::tempdir().expect("temp dir");
	let big = past_the_limit(dir.path(), "big");
	let stdin = fs::File::open(&big).expect("open big");
	let out = output(obash().arg("--pretty-print").stdin(Stdio::from(stdin)));
	let err = text(&out.stderr);
	assert!(err.contains(&format!("-: {TOO_LONG}")), "no {TOO_LONG:?}: {err}");
	assert_eq!(out.status.code(), Some(2), "{err}");
}

/// A startup file past the limit (`$BASH_ENV`, which a non-interactive bash
/// reads before its command; no system file comes before it): the file is
/// reported with the named error and the shell goes on to its command, as a
/// startup file it cannot read is reported. Before, the whole file was read
/// and run.
#[test]
fn a_startup_file_past_the_limit_is_reported() {
	let dir = tempfile::tempdir().expect("temp dir");
	let big = past_the_limit(dir.path(), "env-file");
	let out = output(obash().env("BASH_ENV", &big).args(["-c", "echo after"]));
	let err = text(&out.stderr);
	assert!(err.contains(&format!("env-file: {TOO_LONG}")), "no {TOO_LONG:?}: {err}");
	assert_eq!(text(&out.stdout), "after\n", "{err}");
	assert_eq!(out.status.code(), Some(0), "{err}");
}

/// Control: a short script runs.
#[test]
fn a_short_script_runs() {
	let dir = tempfile::tempdir().expect("temp dir");
	let script = dir.path().join("short");
	fs::write(&script, "echo short\n").expect("write short");
	let out = output(obash().arg(&script));
	assert_eq!(text(&out.stdout), "short\n", "{}", text(&out.stderr));
	assert_eq!(out.status.code(), Some(0));
}
