//! zsh's `LINES` and `COLUMNS` on a terminal: obash run as `zsh` on a pty
//! of a given size. At startup each is the terminal's size (an imported
//! value not positive, or one the size no longer matches, takes it), and
//! exported only when imported; a value not positive assigned later takes
//! the size again, and without one (a 0 × 0 terminal) the terminal
//! database's `li`/`co` in an interactive shell, else 24 and 80. A resize
//! the shell takes while it waits for a foreground command (its
//! `SIGWINCH`), or one it missed while a job of its own owned the terminal
//! (job control), is read when the command is over. Expected output from
//! zsh 5.9 run the same way (under `zpty`, the terminal set by `stty rows
//! 30 cols 100` first; a new `zpty` terminal is 0 × 0), the same in 3 runs.

#![cfg(unix)]

mod pty_support;
mod zsh_oracle;

use pty_support::{Spawn, TIMEOUT};

/// One shell run on a pty: its size, environment, whether it is
/// interactive (`-i`, with job control), the `-c` script and zsh's output.
struct Row {
	rows:        u16,
	cols:        u16,
	env:         &'static [(&'static str, &'static str)],
	interactive: bool,
	script:      &'static str,
	out:         &'static str,
}

/// A 30 × 100 terminal.
const fn row(
	env: &'static [(&'static str, &'static str)],
	interactive: bool,
	script: &'static str,
	out: &'static str,
) -> Row {
	Row { rows: 30, cols: 100, env, interactive, script, out }
}

/// What obash as `zsh -f [-i] -c script` writes on the row's terminal,
/// carriage returns removed.
fn run(r: &Row) -> String {
	let mut spawn = Spawn::zsh().size(r.rows, r.cols);
	for &(name, value) in r.env {
		spawn = spawn.env(name, value);
	}
	let args: &[&str] = if r.interactive {
		&["-f", "-i", "-c"]
	} else {
		&["-f", "-c"]
	};
	let mut pty = spawn
		.args(args)
		.arg(r.script)
		.spawn()
		.expect("the shell starts on a pty");
	pty.wait(TIMEOUT).expect("the shell exits");
	pty.output().replace('\r', "")
}

/// The rows whose output differs from zsh's, described.
fn mismatches(rows: &[Row]) -> Vec<String> {
	rows
		.iter()
		.filter_map(|r| {
			let got = run(r);
			(got != r.out).then(|| {
				format!(
					"{}x{} {:?} -i={} {:?}\n  want {:?}\n  got  {got:?}",
					r.rows, r.cols, r.env, r.interactive, r.script, r.out
				)
			})
		})
		.collect()
}

/// At startup `LINES` and `COLUMNS` are the terminal's size, exported only
/// when imported: an imported value not positive takes the size, one that
/// is positive stays unless the other one's import read the size again
/// (zsh `adjustwinsize(0)` at startup takes a size the values do not
/// match, and exports it again). The environment keeps an entry the shell
/// did not export again as it came (`LINES=0`). A function's `local
/// COLUMNS` starts at the size too.
#[test]
fn startup_values_are_the_terminals_size() {
	let rows = [
		row(
			&[],
			false,
			"print $COLUMNS $LINES; typeset -p COLUMNS LINES; printenv COLUMNS LINES; print st=$?",
			"100 30\ntypeset -i10 COLUMNS=100\ntypeset -i10 LINES=30\nst=1\n",
		),
		row(
			&[("COLUMNS", "-3"), ("LINES", "0x1e")],
			false,
			"print $COLUMNS $LINES; printenv COLUMNS LINES",
			"100 30\n-3\n0x1e\n",
		),
		row(
			&[("COLUMNS", "70")],
			false,
			"print $COLUMNS $LINES; printenv COLUMNS; printenv LINES; print st=$?",
			"100 30\n100\nst=1\n",
		),
		row(
			&[("COLUMNS", "70"), ("LINES", "0")],
			false,
			"print $COLUMNS $LINES; printenv COLUMNS LINES",
			"70 30\n70\n0\n",
		),
		row(&[], false, "f(){ local COLUMNS; print $COLUMNS }; f; print $COLUMNS", "100\n100\n"),
	];
	let bad = mismatches(&rows);
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// A value not positive assigned to `LINES` or `COLUMNS` takes the
/// terminal's size (`zlevarsetfn`), a prefix assignment's too, shown in
/// the variable's base (`16#64`); on a 0 × 0 terminal an interactive
/// shell takes the terminal database's `li`/`co` for `TERM` (`sun`: 34
/// lines; `dumb` has no `li`, which gives 24), one that is not interactive
/// 24 and 80. A `LINES` or `COLUMNS` the environment did not have is set
/// all the same, and not exported. An interactive shell reads the database
/// once, when it opens the terminal, with the size the terminal had then in
/// place of `li`/`co` (ncurses' screen size): a terminal resized to 0 × 0
/// later gives that size.
#[test]
fn a_value_not_positive_takes_the_size() {
	let rows = [
		row(
			&[],
			false,
			"COLUMNS=0; LINES=-1; print $COLUMNS $LINES; COLUMNS=5; print $COLUMNS",
			"100 30\n5\n",
		),
		row(&[], true, "COLUMNS=-1; print $COLUMNS; LINES=0; print $LINES", "100\n30\n"),
		Row {
			rows: 0,
			cols: 0,
			..row(&[], false, "print $COLUMNS $LINES; COLUMNS=0; print $COLUMNS", "80 24\n80\n")
		},
		Row {
			rows: 0,
			cols: 0,
			..row(
				&[("TERM", "sun")],
				true,
				"print $COLUMNS $LINES; LINES=0; print $LINES",
				"80 34\n34\n",
			)
		},
		Row {
			rows: 0,
			cols: 0,
			..row(
				&[("TERM", "dumb")],
				true,
				"print ${COLUMNS-unset} ${LINES-unset}; typeset -p COLUMNS LINES; printenv COLUMNS \
				 LINES; print st=$?",
				"80 24\ntypeset -i10 COLUMNS=80\ntypeset -i10 LINES=24\nst=1\n",
			)
		},
		row(
			&[("TERM", "sun")],
			true,
			"stty rows 0 cols 0; print $COLUMNS/$LINES; COLUMNS=0 LINES=0; print $COLUMNS/$LINES",
			"100/30\n100/30\n",
		),
		row(
			&[("TERM", "sun")],
			false,
			"stty rows 0 cols 0; print $COLUMNS/$LINES; COLUMNS=0 LINES=0; print $COLUMNS/$LINES",
			"80/24\n80/24\n",
		),
		row(&[], false, "typeset -i16 COLUMNS; COLUMNS=0 printenv COLUMNS", "16#64\n"),
		row(&[], false, "COLUMNS=0 printenv COLUMNS", "100\n"),
	];
	let bad = mismatches(&rows);
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// `stty` resizing the terminal in the foreground: the shell takes the
/// resize once the command is over. With job control the job's group got
/// the `SIGWINCH` and the shell finds the size changed when it takes the
/// terminal back (`adjustwinsize(0)`, which also puts back a value the
/// terminal does not have, `COLUMNS=70` or `LINES=50` before a job);
/// without, the shell got the signal itself (`adjustwinsize(1)`, before a
/// `WINCH` trap runs) and a value assigned stays while no resize comes,
/// `unsetopt monitor` included, and one past the terminal's width by a
/// multiple of 2^32 is still replaced. A subshell takes the resize as
/// well. An exported `COLUMNS` passes the new size on; a read-only one
/// takes it too. zsh compares the old value as a C `int`: an exported value
/// that the new size equals once cut to an `int` takes the size, and the
/// environment keeps the entry it had.
#[test]
fn a_resize_during_a_foreground_command_is_taken() {
	let rows = [
		row(&[], true, "stty cols 120; print $COLUMNS $LINES", "120 30\n"),
		row(&[], false, "stty cols 120; print $COLUMNS $LINES", "120 30\n"),
		row(&[], true, "setopt nomonitor; stty cols 120; print $COLUMNS", "120\n"),
		row(&[], true, "stty rows 40 cols 120; f() { print $COLUMNS $LINES }; f", "120 40\n"),
		row(
			&[("COLUMNS", "100")],
			true,
			"stty cols 120; printenv COLUMNS; print $COLUMNS",
			"120\n120\n",
		),
		row(&[], true, "COLUMNS=70; print $COLUMNS; /bin/true; print $COLUMNS", "70\n100\n"),
		row(&[], true, "LINES=50; /bin/true; print $LINES $COLUMNS", "30 100\n"),
		row(&[], true, "COLUMNS=70; print $COLUMNS; :; print $COLUMNS", "70\n70\n"),
		row(&[], false, "COLUMNS=70; /bin/true; print $COLUMNS", "70\n"),
		row(
			&[],
			false,
			"trap 'print W=$COLUMNS' WINCH; stty cols 120; print $COLUMNS",
			"W=120\n120\n",
		),
		row(&[], true, "readonly COLUMNS; stty cols 120; print $COLUMNS", "120\n"),
		row(
			&[],
			true,
			"setopt nomonitor; COLUMNS=70; /bin/true; print $COLUMNS; stty cols 120; print $COLUMNS",
			"70\n120\n",
		),
		row(&[], false, "(stty cols 120; print $COLUMNS/$LINES)", "120/30\n"),
		row(&[], false, "COLUMNS=4294967396; stty rows 40; print $COLUMNS/$LINES", "100/40\n"),
		row(
			&[],
			false,
			"export COLUMNS=4294967396; stty rows 40; print $COLUMNS/$LINES; printenv COLUMNS; :",
			"100/40\n4294967396\n",
		),
		row(
			&[],
			false,
			"export COLUMNS=4294967306; stty rows 40; print $COLUMNS/$LINES; printenv COLUMNS; :",
			"100/40\n100\n",
		),
		row(
			&[],
			false,
			"export LINES=4294967326; stty cols 120; print $COLUMNS/$LINES; printenv LINES; :",
			"120/30\n4294967326\n",
		),
		// A wide value that stays still differs from its own C `int` cut:
		// an exported one is passed on again, in its base.
		row(
			&[],
			true,
			"export COLUMNS=4294967296; typeset -i16 COLUMNS; /bin/true; print $COLUMNS/$LINES; \
			 printenv COLUMNS; :",
			"16#100000000/30\n16#100000000\n",
		),
		row(
			&[],
			true,
			"export LINES=4294967296; typeset -i16 LINES; /bin/true; print $COLUMNS/$LINES; printenv \
			 LINES; :",
			"100/16#100000000\n16#100000000\n",
		),
	];
	let bad = mismatches(&rows);
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// The shell restored from a snapshot before every op (obash's fault
/// injector, in this process and through `exec`) still catches `WINCH`
/// when it is not interactive, and holds the size for a job: the rows give
/// what zsh 5.9 gives without a restore.
#[test]
fn a_resize_is_taken_after_a_restore() {
	let mut rows = Vec::new();
	for mode in ["step", "exec"] {
		let env: &'static [(&'static str, &'static str)] = if mode == "step" {
			&[("PI_SHELL_FAULT", "1:1"), ("PI_SHELL_FAULT_MODE", "step")]
		} else {
			&[("PI_SHELL_FAULT", "1:1"), ("PI_SHELL_FAULT_MODE", "exec")]
		};
		rows.push(row(env, false, "stty cols 120; print $COLUMNS $LINES", "120 30\n"));
		rows.push(row(
			env,
			false,
			"trap 'print W=$COLUMNS' WINCH; stty cols 120; print $COLUMNS",
			"W=120\n120\n",
		));
		rows.push(row(
			env,
			true,
			"COLUMNS=70; print $COLUMNS; /bin/true; print $COLUMNS",
			"70\n100\n",
		));
	}
	let bad = mismatches(&rows);
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// A `zpty` command's terminal is its own (zpty.c:365): a value not
/// positive, a prefix assignment's too, takes that terminal's size, not the
/// shell's; what the command sets or holds leaves the shell's held size
/// alone (a missed resize is still found after a job), and a resize of the
/// shell's terminal reaches the shell, not the command. The controls run
/// without the command's assignment or the resize.
#[test]
fn a_zpty_commands_terminal_is_its_own() {
	let rows = [
		row(
			&[],
			false,
			"zmodload zsh/zpty; zpty y 'stty rows 20 cols 50; COLUMNS=-3 LINES=0 /usr/bin/printenv \
			 COLUMNS LINES; COLUMNS=0; print $COLUMNS; print E2'; zpty -r y o '*E2*'; print -r -- \
			 ${(q+)o//$'\\r'/}",
			"$'50\\n20\\n50\\nE2'\n",
		),
		row(
			&[],
			true,
			"COLUMNS=70; zmodload zsh/zpty; zpty y 'stty rows 30 cols 100; COLUMNS=100; print E2'; \
			 zpty -r y o '*E2*'; /bin/true; print $COLUMNS",
			"100\n",
		),
		row(
			&[],
			true,
			"COLUMNS=70; zmodload zsh/zpty; zpty y 'stty rows 30 cols 100; print E2'; zpty -r y o \
			 '*E2*'; /bin/true; print $COLUMNS",
			"100\n",
		),
		row(
			&[],
			false,
			"zmodload zsh/zpty; zpty y 'stty rows 30 cols 50; COLUMNS=70; read x; print \
			 C=$COLUMNS.'; stty cols 120; zpty -w y go; zpty -r y o '*C=*.*'; print -r -- \
			 ${(q+)o//$'\\r'/}; print $COLUMNS",
			"'C=70.'\n120\n",
		),
		row(
			&[],
			false,
			"zmodload zsh/zpty; zpty y 'stty rows 30 cols 50; COLUMNS=70; read x; print \
			 C=$COLUMNS.'; zpty -w y go; zpty -r y o '*C=*.*'; print -r -- ${(q+)o//$'\\r'/}; print \
			 $COLUMNS",
			"'C=70.'\n100\n",
		),
	];
	let bad = mismatches(&rows);
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// Control: the pty has the size a row gives (`stty size` reads it), so
/// the rows above see the terminal they name, and a wrong expectation is
/// reported.
#[test]
fn control_the_pty_has_the_rows_size() {
	let rows = [row(&[], false, "stty size", "30 100\n"), Row {
		rows: 0,
		cols: 0,
		..row(&[], false, "stty size", "0 0\n")
	}];
	let bad = mismatches(&rows);
	assert!(bad.is_empty(), "{}", bad.join("\n"));
	let wrong = [row(&[], false, "stty size", "24 80\n")];
	assert_eq!(mismatches(&wrong).len(), 1, "a wrong expectation is reported");
}
