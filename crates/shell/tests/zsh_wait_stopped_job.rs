//! zsh's `wait` for a job whose program stopped itself, as zsh 5.9 runs a
//! script: zsh waits with `WUNTRACED` with or without job control, so it
//! learns of the stop. `wait %N` continues the stopped job (`bin_fg`:
//! `makerunning`, then `killjb(SIGCONT)`) and waits for its end; `wait`
//! without operands waits until something else continues it (`zwaitjob`
//! passes a stopped job by only in an interactive shell).
#![cfg(unix)]

mod obash_support;

use std::os::unix::process::CommandExt;

use crate::obash_support::{obash, output};

/// Runs each script with obash as `zsh -f -c` and asserts zsh 5.9's output
/// and exit status, reporting every row that differs; a shell that does not
/// end is killed at the obash tests' bound and counts as a row that differs.
/// `TMPDIR` is a directory of the test's own, removed at the end, for the
/// files the rows leave.
fn assert_zsh_rows(rows: &[(&str, &str, i32)]) {
	let tmp = std::env::temp_dir().join(format!("zsh-wait-stopped-job.{}", std::process::id()));
	std::fs::create_dir_all(&tmp).expect("a scratch directory");
	let mut mismatches = Vec::new();
	for &(script, expected, code) in rows {
		let run = std::panic::catch_unwind(|| {
			output(
				obash()
					.arg0("zsh")
					.env("TMPDIR", &tmp)
					.args(["-f", "-c", script]),
			)
		});
		match run {
			Ok(out) => {
				let stdout = String::from_utf8_lossy(&out.stdout);
				if (out.status.code(), stdout.as_ref()) != (Some(code), expected) {
					mismatches.push(format!(
						"`{script}`\n  zsh: Some({code}) {expected:?}\n  omp: {:?} {stdout:?} (stderr \
						 {:?})",
						out.status.code(),
						String::from_utf8_lossy(&out.stderr)
					));
				}
			},
			Err(panic) => {
				let msg = panic
					.downcast_ref::<String>()
					.cloned()
					.or_else(|| panic.downcast_ref::<&str>().map(|s| (*s).to_owned()))
					.unwrap_or_default();
				mismatches.push(format!(
					"`{script}`\n  zsh: Some({code}) {expected:?}\n  omp: no end ({msg})"
				));
			},
		}
	}
	let _ = std::fs::remove_dir_all(&tmp);
	assert!(
		mismatches.is_empty(),
		"{} of {} rows differ from zsh:\n{}",
		mismatches.len(),
		rows.len(),
		mismatches.join("\n")
	);
}

/// The program stops itself; `wait %1` and `wait %+` continue it and give
/// its status, and `jobs` lists it suspended first. `wait` without operands
/// gives 0 once another job continued it and it ended. A foreground
/// program that stops itself is waited for until another job continues it
/// (zsh's wait for it goes on while it is stopped). The stop runs the
/// `CHLD` trap, as the end does (`update_job`). A function trap that stops
/// the child `wait PID` waits for and returns non-zero ends the wait with
/// the status of the stop (`getbgstatus`), and the error flag ends the
/// script; one that stops another job ends `wait %1` with the stop's status,
/// which the stop made `lastval2` (`update_job`). Each row first waits until
/// `jobs` lists the job suspended (or, for the foreground program, continues it
/// until it has gone past its stop), so no row depends on how fast the program
/// starts. The control rows: a program that does not stop, in the background
/// and in the foreground; a `CHLD` trap for a job that only ends; the function
/// traps that stop nothing.
#[test]
fn zsh_wait_continues_a_job_whose_program_stopped() {
	// Waits until `jobs` lists the job suspended.
	const SUSPENDED: &str = "T=${TMPDIR:-/tmp}/zwst.$$; /bin/sh -c 'kill -STOP $$; exit 7' & p=$!; \
	                         until jobs >$T; [[ $(<$T) == *suspended* ]]; do /bin/sleep .05; done; \
	                         /bin/rm -f $T";
	let lead = format!("{SUSPENDED}; wait %1; print waited:$?");
	let plus = format!("{SUSPENDED}; wait %+; print waited:$?");
	let jobs = format!("{SUSPENDED}; jobs; wait %1; print waited:$?");
	let none = format!("{SUSPENDED}; ( /bin/sleep .3; kill -CONT $p ) & wait; print w:$?");
	let chld = format!("trap 'print C' CHLD; {SUSPENDED}; print waiting; wait %1; print after:$?");
	assert_zsh_rows(&[
		(&lead, "waited:7\n", 0),
		(&plus, "waited:7\n", 0),
		(&jobs, "[1]  + suspended (signal)  /bin/sh -c 'kill -STOP $$; exit 7'\nwaited:7\n", 0),
		(&none, "w:0\n", 0),
		(
			"T=${TMPDIR:-/tmp}/zwfg.$$; : >$T; ( until [[ -e $T.c ]]; do [[ -s $T ]] && kill -CONT \
			 $(<$T) 2>/dev/null; /bin/sleep .1; done ) & /bin/sh -c \"echo \\$\\$ >$T; kill -STOP \
			 \\$\\$; : >$T.c; exit 7\"; print fg:$?; wait; print w:$?; /bin/rm -f $T $T.c",
			"fg:7\nw:0\n",
			0,
		),
		(&chld, "C\nwaiting\nC\nafter:7\n", 0),
		(
			"TRAPUSR1() { kill -STOP $p; /bin/sleep .15; print T; return 3; }; { /bin/sleep .15; \
			 kill -USR1 $$; /bin/sleep .5; exit 7; } & p=$!; wait $p; print after:$?",
			"T\n",
			147,
		),
		(
			"T=${TMPDIR:-/tmp}/zwlv.$$; TRAPUSR1() { kill -STOP $p; while :; do jobs >$T; while IFS= \
			 read -r row; do [[ $row == *suspended* ]] && break 2; done <$T; done; print T; return \
			 3; }; { /bin/sleep .45; kill -USR1 $$; /bin/sleep 2; exit 5; } & q=$!; { /bin/sleep 5; \
			 exit 7; } & p=$!; wait %1; print after:$?",
			"T\n",
			147,
		),
		// Controls.
		("/bin/sh -c 'exit 7' & wait %1; print waited:$?", "waited:7\n", 0),
		("/bin/sh -c 'exit 7'; print fg:$?", "fg:7\n", 0),
		(
			"trap 'print C' CHLD; /bin/sh -c 'exit 7' & /bin/sleep .3; print waiting; wait %1; print \
			 after:$?",
			"C\nwaiting\nafter:127\n",
			0,
		),
		(
			"TRAPUSR1() { /bin/sleep .15; print T; return 3; }; { /bin/sleep .15; kill -USR1 $$; \
			 /bin/sleep .5; exit 7; } & p=$!; wait $p; print after:$?",
			"T\n",
			0,
		),
		(
			"TRAPUSR1() { print T; return 3; }; { /bin/sleep .45; kill -USR1 $$; /bin/sleep 2; exit \
			 5; } & q=$!; { /bin/sleep 5; exit 7; } & p=$!; wait %1; print after:$?",
			"T\n",
			138,
		),
	]);
}
