#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "rows and helpers that run on only some platforms leave the others unused there"
)]
//! Rows of command substitution: the output of `cat`, of a builtin and of
//! an external program past the input limit fails with the named error,
//! an empty value and a non-zero status, within [`HELD_MAX`]. Control:
//! `$(< file)` holds at most the limit. Moved from E9's
//! `read_runaway_held` and `read_runaway_review` (c0315fc5); the shared
//! helpers are in `read_runaway_kit`.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use super::{
	read_runaway_kit::{
		DIFF_EXIT_TROUBLE, EXIT_FAILURE, Fixture, HALF, HELD_MAX, JQ_ERROR_SYSTEM, LINE, Measured,
		PAST, SED_EXIT_PANIC, SED_EXIT_SPACE, SORT_FAILURE, STREAMED_MAX, WATCH_CAP,
		assert_failed_bounded, assert_streams, assert_xs_fails, lines, peak_resets, resident_now,
		run_measured, xs, zeros,
	},
	read_runaway_rest::{INPUT_MAX, TOO_LONG, number_after, run_bounded, shown},
	*,
};

/// F2: `$(cat file)` with the in-process `cat`: the substitution's buffer
/// fails past the limit (`command substitution: ...`), the value is empty
/// and the status non-zero. Before, it kept every byte (537 MiB for
/// 512 MiB).
#[test]
fn comsub_of_cat_past_the_limit_fails() {
	super::read_runaway_kit::alone!();
	assert_xs_fails(
		r#"PATH=/definitely-missing; x=$(cat xs); echo "status=$? len=${#x}""#,
		TOO_LONG,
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
	let measured = run_measured(&command, None, WATCH_CAP);
	let out = shown(&measured.ran.output);
	// The message first: with the bound removed the value takes the field, and
	// the row fails here, not at the watchdog's cap.
	assert!(measured.ran.output.contains(TOO_LONG), "{out}");
	assert!(!measured.watched, "grew past {} MiB and was cancelled: {out}", WATCH_CAP >> 20);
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
	assert_xs_fails(&command, TOO_LONG, None);
}

/// `command`, in a directory holding `zeros` ([`PAST`] NULs, no newline),
/// grows the peak resident set by less than [`HELD_MAX`]: a read that kept
/// the whole file would grow it by more than [`PAST`].
fn assert_zeros_held_bounded(command: &str) {
	let dir = tempfile::tempdir().expect("temp dir");
	zeros(dir.path(), "zeros", PAST);
	let measured = run_measured(command, Some(dir.path()), WATCH_CAP);
	assert!(
		measured.grew < HELD_MAX,
		"{command}: the peak resident set grew by {} MiB for {} MiB of input",
		measured.grew_mib(),
		PAST >> 20
	);
	assert!(!measured.watched, "{command}: cancelled by the watchdog");
}

/// Control: `$(< file)` holds at most [`INPUT_MAX`].
#[test]
fn comsub_of_a_file_holds_bounded() {
	super::read_runaway_kit::alone!();
	assert_zeros_held_bounded("x=$(< zeros); echo \"len=${#x}\"");
}
