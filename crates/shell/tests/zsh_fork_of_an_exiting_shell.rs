//! A fork of zsh's EXIT trap action, with a real program as its last
//! command. zsh `zexit` sets `shell_exiting` before the trap, and a fork
//! keeps it with `exit_val` 0 (`entersubsh`): a subshell that forks its
//! last program (it set a trap, or the program is not its last command)
//! ends with 0 when its commands run out (`_realexit`), and runs no EXIT
//! trap of its own (`intrap`). And a `zpty` command, which zsh runs without
//! `exiting` (`execode(…, 1, 0, "zpty")`). The testkit's fake host runs no
//! programs and has no terminals, hence this file. Every answer is zsh
//! 5.9's (`zsh -f -c`).

#![cfg(unix)]

mod obash_support;

use std::os::unix::process::CommandExt;

use crate::obash_support::{obash, output};

/// Each row: the script, zsh 5.9's stdout and status (stderr is empty).
const ROWS: [(&str, &str, i32); 8] = [
	(
		r#"trap '( trap "print T" EXIT; /bin/sh -c "exit 1" ); print st:$?' EXIT; exit 4"#,
		"st:0\n",
		4,
	),
	(
		r#"trap '( trap "print T" EXIT; /bin/sh -c "exit 1"; : ); print st:$?' EXIT; exit 4"#,
		"st:0\n",
		4,
	),
	(
		r#"trap '( trap "print T" EXIT; { /bin/sh -c "exit 1" } ); print st:$?' EXIT; exit 4"#,
		"st:0\n",
		4,
	),
	(
		r#"trap '( trap "print T" EXIT; /bin/sh -c "exit 1" ) | cat; print st:$?' EXIT; exit 4"#,
		"st:0\n",
		4,
	),
	(
		r#"trap 'x=$( trap "print T" EXIT; /bin/sh -c "exit 1" ); print st:$?:$x' EXIT; exit 4"#,
		"st:0:\n",
		4,
	),
	(r#"trap '( trap "print T" INT; /bin/sh -c "exit 1" ); print st:$?' EXIT; exit 4"#, "st:0\n", 4),
	// Controls: no trap set, the program not last; no `zexit` (the end of
	// the `-c` string).
	(r#"trap '( /bin/sh -c "exit 1"; : ); print st:$?' EXIT; exit 4"#, "st:0\n", 4),
	(
		r#"trap '( trap "print T:\$?" EXIT; /bin/sh -c "exit 1" ); print st:$?' EXIT; print main"#,
		"main\nst:1\n",
		0,
	),
];

#[test]
fn a_fork_of_an_exiting_shell_ends_with_its_exit_value_after_a_program() {
	let mut mismatches = Vec::new();
	for (script, stdout, status) in ROWS {
		let out = output(obash().arg0("zsh").args(["-f", "-c", script]));
		let got = (
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
			out.status.code(),
		);
		if got != (stdout.to_owned(), String::new(), Some(status)) {
			mismatches.push(format!("`{script}`\n  zsh:  {stdout:?} \"\" {status}\n  omp:  {got:?}"));
		}
	}
	assert!(
		mismatches.is_empty(),
		"{} of {} rows differ from zsh 5.9:\n{}",
		mismatches.len(),
		ROWS.len(),
		mismatches.join("\n")
	);
}

/// zsh runs a `zpty` command's text without `exiting`, unlike a `$( )`'s:
/// its EXIT trap runs as the command's shell exits (`zexit`), into the
/// terminal, not at the end of its last list inside the redirection there.
#[test]
fn a_zpty_command_runs_its_exit_trap_as_it_exits() {
	let script = "zmodload zsh/zpty; zpty z 'trap \"print x\" EXIT; print in; { : } >/dev/null'; \
	              zpty -r z l; zpty -r z m; print got:${l%%$'\\r'*}:${m%%$'\\r'*}; zpty -d z";
	let out = output(obash().arg0("zsh").args(["-f", "-c", script]));
	let got = (
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code(),
	);
	assert_eq!(got, ("got:in:x\n".to_owned(), String::new(), Some(0)), "`{script}`");
}
