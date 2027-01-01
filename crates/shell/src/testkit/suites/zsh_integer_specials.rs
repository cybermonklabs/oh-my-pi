//! zsh's integer specials (`COLUMNS`, `LINES`, `FUNCNEST`, `OPTIND`,
//! `SHLVL`, `ERRNO`, `ZLE_RPROMPT_INDENT`) as zsh 5.9 starts, imports,
//! types and uses them, without a terminal (the terminal's rows are in
//! `tests/zsh_integer_specials_pty.rs`). Expected output from `zsh -f -c`
//! 5.9 (`--emulate sh` or `--emulate ksh` for the rows in those modes),
//! and from `bash -c` 5.3.0 for the bash rows, the same in 3 runs; a
//! row's `printenv` is a program that reports the values it was handed, a
//! fake here. The rows run on a Linux engine on every host, as the shells
//! that gave their output did: a Windows engine finds a program only by a
//! `PATHEXT` extension.

use std::{
	io,
	sync::Arc,
	task::{Context, Poll},
};

use bstr::BString;
use parking_lot::Mutex;

use crate::{
	bash::{
		EngineConfig, ExitStatus, ExtProc, ModeId, Platform, Script, ShellInit, Signal, SpawnSpec,
	},
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init},
};

/// One row: the mode, the environment, the script, and zsh's stdout,
/// stderr, the values its `printenv` runs printed (one per name set) and
/// its status.
struct Row {
	mode:    ModeId,
	env:     &'static [(&'static str, &'static str)],
	src:     &'static str,
	out:     &'static str,
	err:     &'static str,
	printed: &'static [&'static str],
	status:  i32,
}

/// A `printenv` that has exited: 0 when every name was set, else 1.
struct Printed(i32);

impl ExtProc for Printed {
	fn pid(&self) -> u32 {
		7001
	}

	fn poll_wait(&mut self, _: &mut Context<'_>) -> Poll<ExitStatus> {
		Poll::Ready(ExitStatus::Exited(self.0))
	}

	fn signal(&mut self, _: Signal) -> io::Result<()> {
		Ok(())
	}

	fn stop(&mut self) -> io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// A host whose `/usr/bin/printenv` adds the value of each name it is given
/// that its environment holds to `log`.
fn host(log: &Arc<Mutex<Vec<BString>>>) -> FakeHost {
	let fs = MemFs::new();
	fs.add_file("/usr/bin/printenv", b"", 0o755);
	let log = Arc::clone(log);
	FakeHost::new()
		.with_fs(fs)
		.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
			let mut status = 0;
			for name in &spec.argv[1..] {
				match spec.env.get(name) {
					Some(value) => log.lock().push(value.to_owned()),
					None => status = 1,
				}
			}
			Ok(Box::new(Printed(status)) as Box<dyn ExtProc>)
		}))
}

/// A rig over `host(log)` and `init` on a Linux engine.
fn linux_rig(log: &Arc<Mutex<Vec<BString>>>, init: ShellInit) -> Rig {
	let cfg = EngineConfig { platform: Platform::Linux, ..EngineConfig::default() };
	Rig::with_config(host(log), init, cfg)
}

/// Each row run plainly and with the shell externalized and restored after
/// every op and after every third: the runs that differ from zsh.
fn mismatches(rows: &[Row]) -> Vec<String> {
	let mut bad = Vec::new();
	for r in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let log = Arc::default();
			let argv0 = if matches!(r.mode, ModeId::Bash) {
				"bash"
			} else {
				"zsh"
			};
			let mut init = ShellInit { mode: r.mode, argv0: argv0.into(), ..skeleton_init(&[]) };
			init.env.extend(
				r.env
					.iter()
					.map(|&(n, v)| (BString::from(n), BString::from(v))),
			);
			let mut rig = linux_rig(&log, init);
			let status = rig.run(Script::command(r.src.as_bytes().to_vec()), fault);
			let printed: Vec<String> = log
				.lock()
				.iter()
				.map(|v| String::from_utf8_lossy(v).into_owned())
				.collect();
			let got = (
				String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
				String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
				printed,
				status,
			);
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			let want = (
				r.out.to_owned(),
				r.err.to_owned(),
				r.printed.iter().map(|&p| p.to_owned()).collect(),
				r.status,
			);
			if got != want {
				bad.push(format!(
					"{:?} {:?} {:?} (restored every {every} ops)\n  want {want:?}\n  got  {got:?}",
					r.mode, r.env, r.src
				));
			}
		}
	}
	bad
}

/// Every row matches zsh.
fn check(rows: &[Row]) {
	let bad = mismatches(rows);
	assert!(bad.is_empty(), "{} of {} runs differ:\n{}", bad.len(), rows.len() * 3, bad.join("\n"));
}

/// `LINES` and `COLUMNS` are set at startup in every emulation: 0 without a
/// terminal, or the imported number, and exported only when imported;
/// arithmetic and `${(t)…}` see integer specials. A float one is refused
/// (`can't change type of a special parameter`).
#[test]
#[expect(
	clippy::literal_string_with_formatting_args,
	reason = "zsh parameter expansion is intentional fixture syntax, not Rust formatting."
)]
fn startup_sets_lines_and_columns() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print ${+COLUMNS} x${COLUMNS}x ${+LINES} x${LINES}x; typeset -p COLUMNS LINES; \
			          print st=$?",
			out:     "1 x0x 1 x0x\ntypeset -i10 COLUMNS=0\ntypeset -i10 LINES=0\nst=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::ZshSh,
			env:     &[],
			src:     "echo \"[$COLUMNS] [$LINES]\"; typeset -p COLUMNS LINES",
			out:     "[0] [0]\ntypeset -i10 COLUMNS=0\ntypeset -i10 LINES=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Ksh,
			env:     &[],
			src:     "echo \"[$COLUMNS] [$LINES]\"; typeset -p COLUMNS LINES",
			out:     "[0] [0]\ntypeset -i10 COLUMNS=0\ntypeset -i10 LINES=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::ZshSh,
			env:     &[("COLUMNS", "77")],
			src:     "echo \"[$COLUMNS] [$LINES]\"",
			out:     "[77] [0]\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "printenv COLUMNS LINES; print st=$?; export COLUMNS; printenv COLUMNS LINES; \
			          print st=$?",
			out:     "st=1\nst=1\n",
			err:     "",
			printed: &["0"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "integer COLUMNS; typeset -p COLUMNS; float LINES=2; print not reached",
			out:     "typeset -i10 COLUMNS=0\n",
			err:     "zsh:float:1: LINES: can't change type of a special parameter\n",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print $(( COLUMNS + 1 )) $(( LINES * 2 )) ${COLUMNS:-d} ${COLUMNS-d} \
			          ${(t)COLUMNS}",
			out:     "1 0 0 0 integer-special\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		// A subshell holds them as its parent does; an `unset` in it leaves
		// the parent's, and one in the parent reaches the subshell and a
		// command substitution only for the name unset.
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "(print -r -- \"[$COLUMNS]\" \"[$LINES]\")",
			out:     "[0] [0]\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "(unset COLUMNS LINES; print -r -- \"[$COLUMNS]\" \"[$LINES]\" ${+COLUMNS}); \
			          print -r -- \"[$COLUMNS]\" ${+COLUMNS}",
			out:     "[] [] 0\n[0] 1\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "unset COLUMNS; (print -r -- \"[$COLUMNS]\" ${+COLUMNS}); print $(print -r -- \
			          \"[$LINES]\")",
			out:     "[] 0\n[0]\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// An integer special from the environment is the number
/// `zstrtol_underscore` reads in base 0 with `_` skipped, never evaluated:
/// `abc` and the empty string are 0, ` 12` 12, `0x10` 16, `1_000` 1000,
/// `3+4` 3, `010` 8. `OPTIND` is not imported at all.
#[test]
fn imported_integer_specials_are_read_not_evaluated() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "abc"), ("LINES", "-5")],
			src:     "print x${COLUMNS}x x${LINES}x; typeset -p COLUMNS LINES",
			out:     "x0x x-5x\nexport -i10 COLUMNS=0\nexport -i10 LINES=-5\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", " 12"), ("LINES", "0x10")],
			src:     "print $COLUMNS $LINES",
			out:     "12 16\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "1_000"), ("LINES", "3+4")],
			src:     "print $COLUMNS $LINES",
			out:     "1000 3\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", ""), ("LINES", "12abc")],
			src:     "print x${COLUMNS}x x${LINES}x",
			out:     "x0x x12x\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "010"), ("LINES", "99999999999")],
			src:     "print $COLUMNS $LINES",
			out:     "8 99999999999\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("FUNCNEST", "abc"), ("OPTIND", "7")],
			src:     "print x${FUNCNEST}x x${OPTIND}x ${(t)FUNCNEST}",
			out:     "x0x x1x integer-export-special\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("FUNCNEST", "0x10")],
			src:     "print ${(t)FUNCNEST} $FUNCNEST",
			out:     "integer-export-special 16\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("SHLVL", "0x10")],
			src:     "print $SHLVL",
			out:     "17\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("OPTIND", "7")],
			src:     "getopts ab: o -a; print $o $OPTIND",
			out:     "a 1\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// The environment the shell's commands get keeps an imported entry as it
/// came (`COLUMNS=0x10`, an `OPTIND` or `IFS` zsh does not import, a
/// `BASH_FUNC_` entry, from which zsh defines no function) until the shell
/// exports a value of its own; `unset`, `typeset +x` and a `local` remove
/// it, and `export X; unset X` removes one zsh does not import.
#[test]
fn the_environment_keeps_an_entrys_spelling() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "printenv COLUMNS; COLUMNS=16; printenv COLUMNS; print $COLUMNS",
			out:     "16\n",
			err:     "",
			printed: &["0x10", "16"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("IFS", "xy")],
			src:     "printenv IFS; export IFS; printenv IFS; unset IFS; printenv IFS; print st=$?",
			out:     "st=1\n",
			err:     "",
			printed: &["xy", " \t\n"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "typeset +x COLUMNS; printenv COLUMNS; print st=$? $COLUMNS",
			out:     "st=1 16\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10"), ("LINES", "abc"), ("FUNCNEST", "012")],
			src:     "print $COLUMNS $LINES $FUNCNEST; printenv COLUMNS LINES FUNCNEST",
			out:     "16 0 10\n",
			err:     "",
			printed: &["0x10", "abc", "012"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "f(){ local COLUMNS; printenv COLUMNS; print st=$? }; f; printenv COLUMNS",
			out:     "st=1\n",
			err:     "",
			printed: &["16"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "unset COLUMNS; printenv COLUMNS; print st=$?; COLUMNS=4; printenv COLUMNS",
			out:     "st=1\n",
			err:     "",
			printed: &["4"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("OPTIND", "7")],
			src:     "printenv OPTIND; OPTIND=3; printenv OPTIND; export OPTIND; printenv OPTIND",
			out:     "",
			err:     "",
			printed: &["7", "7", "3"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("OPTIND", "7")],
			src:     "unset OPTIND; printenv OPTIND; export OPTIND; printenv OPTIND; print st=$?",
			out:     "st=0\n",
			err:     "",
			printed: &["7", "7"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "typeset -x COLUMNS; printenv COLUMNS; export COLUMNS; printenv COLUMNS",
			out:     "",
			err:     "",
			printed: &["0x10", "0x10"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "(( COLUMNS = 7 )); printenv COLUMNS",
			out:     "",
			err:     "",
			printed: &["7"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("LINES", "0x10")],
			src:     "read LINES <<< 5; printenv LINES; print $LINES",
			out:     "5\n",
			err:     "",
			printed: &["5"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "f(){ local COLUMNS=3; printenv COLUMNS; print st=$? }; f; printenv COLUMNS; \
			          print $COLUMNS",
			out:     "st=1\n16\n",
			err:     "",
			printed: &["16"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "f(){ local -x COLUMNS=3; printenv COLUMNS }; f; printenv COLUMNS",
			out:     "",
			err:     "",
			printed: &["3", "16"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("OPTIND", "7")],
			src:     "print ${(t)OPTIND} $OPTIND; printenv OPTIND",
			out:     "integer-special 1\n",
			err:     "",
			printed: &["7"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("KEYBOARD_HACK", "q")],
			src:     "export KEYBOARD_HACK; unset KEYBOARD_HACK; printenv KEYBOARD_HACK; print st=$?",
			out:     "st=1\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("ZLE_RPROMPT_INDENT", "0x3"), ("ERRNO", "7")],
			src:     "printenv ZLE_RPROMPT_INDENT ERRNO",
			out:     "",
			err:     "",
			printed: &["0x3", "7"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("TRY_BLOCK_ERROR", "5")],
			src:     "printenv TRY_BLOCK_ERROR; print ${TRY_BLOCK_ERROR}",
			out:     "-1\n",
			err:     "",
			printed: &["5"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("BASH_FUNC_f%%", "() {  echo hi\n}")],
			src:     "whence -w f; printenv 'BASH_FUNC_f%%'; f(){ echo hi; }; printenv \
			          'BASH_FUNC_f%%'",
			out:     "f: none\n",
			err:     "",
			printed: &["() {  echo hi\n}", "() {  echo hi\n}"],
			status:  0,
		},
	]);
}

/// A `local` of a stored integer special starts at 0; over a read-only
/// special (`COLUMNS`, `HOME`) it keeps the value and stays read-only, so an
/// assignment to it fails.
#[test]
fn a_new_special_local_is_zero_or_keeps_a_read_only_value() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local COLUMNS; print -r -- x${COLUMNS}x ${+COLUMNS}; }; f",
			out:     "x0x 1\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local SHLVL; print x${SHLVL}x; local FUNCNEST; print x${FUNCNEST}x; \
			          local HOME; print x${HOME}x ${+HOME}; local OPTIND; print x${OPTIND}x }; f",
			out:     "x0x\nx0x\nxx 1\nx0x\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "readonly COLUMNS=9; f() { local COLUMNS; print x${COLUMNS}x; COLUMNS=3; print \
			          y${COLUMNS}y; }; f; print st=$?",
			out:     "x9x\n",
			err:     "f: read-only variable: COLUMNS\n",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "HOME=/x; readonly HOME; f() { local HOME; print x${HOME}x; }; f",
			out:     "x/xx\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		// In a command substitution: the error ends the subshell, whose
		// status (zsh's 0 there) the row leaves out.
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "readonly COLUMNS=9; f(){ local COLUMNS=5 }; print -r -- \"[$(f 2>&1)]\" \
			          $COLUMNS",
			out:     "[f: read-only variable: COLUMNS] 9\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "readonly COLUMNS; f() { local COLUMNS; print x${COLUMNS}x $?; }; f; COLUMNS=4; \
			          print st=$?",
			out:     "x0x 0\n",
			err:     "zsh:1: read-only variable: COLUMNS\n",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local OPTIND; print x${OPTIND}x; }; f; print $OPTIND",
			out:     "x0x\n1\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "33")],
			src:     "f() { local COLUMNS; print x${COLUMNS}x }; f",
			out:     "x0x\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// `typeset -p` shows the stored integer specials with base 10 (`-i10`), as
/// zsh's table gives it; a base given (`-i8`, `-i16`) replaces it, and
/// `local -i COLUMNS` has none (`-i`) while `local COLUMNS` keeps 10.
#[test]
fn typeset_shows_the_integer_specials_base() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "typeset -p SHLVL OPTIND COLUMNS LINES",
			out:     "export -i10 SHLVL=1\ntypeset -i10 OPTIND=1\ntypeset -i10 COLUMNS=0\ntypeset \
			          -i10 LINES=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f(){ local -i COLUMNS; typeset -p COLUMNS; local LINES; typeset -p LINES; \
			          local -i16 FUNCNEST; typeset -p FUNCNEST }; f",
			out:     "typeset -i COLUMNS=0\ntypeset -i10 LINES=0\ntypeset -i16 FUNCNEST=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=16#20; typeset -p COLUMNS; typeset -i COLUMNS; typeset -p COLUMNS; \
			          typeset -i8 LINES; typeset -p LINES",
			out:     "typeset -i10 COLUMNS=32\ntypeset -i10 COLUMNS=32\ntypeset -i8 LINES=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local COLUMNS; typeset -p COLUMNS; local -i 8 LINES=9; typeset -p LINES; \
			          print $LINES }; f; typeset -p LINES",
			out:     "typeset -i10 COLUMNS=0\ntypeset -i8 LINES=9\n8#11\ntypeset -i10 LINES=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "unset COLUMNS; COLUMNS=5; typeset -p COLUMNS; unset COLUMNS; typeset -i 16 \
			          COLUMNS=17; typeset -p COLUMNS",
			out:     "typeset -i10 COLUMNS=5\ntypeset -i16 COLUMNS=17\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("OPTIND", "7")],
			src:     "typeset -p OPTIND; OPTIND=3; typeset -p OPTIND",
			out:     "typeset -i10 OPTIND=1\ntypeset -i10 OPTIND=3\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// `print -c` fits `$COLUMNS` as zsh holds it, 0 without a terminal (one
/// word per line), in C `int` arithmetic: a negative width prints no rows,
/// or a lone word.
#[test]
fn print_c_fits_zterm_columns() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print -c a b c d; COLUMNS=6 print -c a b c d; print st=$?",
			out:     "a\nb\nc\nd\na  c\nb  d\nst=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print $COLUMNS $LINES; unset COLUMNS LINES; print -c a b c d e f g h",
			out:     "0 0\na\nb\nc\nd\ne\nf\ng\nh\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=-5; print $COLUMNS; LINES=0; print $LINES; print -c a b; print -c a; \
			          print -ac a b; print st=$?",
			out:     "-5\n0\na\nst=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "20")],
			src:     "print -c aa bb cc dd ee ff gg hh",
			out:     "aa  cc  ee  gg\nbb  dd  ff  hh\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=4; print -c a b c; COLUMNS=3; print -c a b c",
			out:     "a\nb\nc\na\nb\nc\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// `select` lays its menu out by `$COLUMNS` and `$LINES` as zsh holds them,
/// in `size_t` arithmetic: 0 or less wraps to a huge width or height.
#[test]
fn select_pages_by_zterm_lines_and_columns() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "select x in {1..12}; do print got=$x; break; done <<< 2",
			out:     "got=2\n",
			err:
				"1) 1    2) 2    3) 3    4) 4    5) 5    6) 6    7) 7    8) 8    9) 9    10) 10  11) \
				 11  12) 12  \n?# ",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=-5; select x in aa bb cc dd; do print got=$x; break; done <<< 2",
			out:     "got=bb\n",
			err:     "1) aa  2) bb  3) cc  4) dd  \n?# ",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=20 LINES=1; select x in aa bb cc dd ee ff; do print got=$x; break; \
			          done <<< 2",
			out:     "got=bb\n",
			err:     "1) aa    4) dd    \n2) bb    5) ee    \n3) cc    6) ff    \n?# ",
			printed: &[],
			status:  0,
		},
	]);
}

/// `unset` leaves zsh's C variable behind an integer special as it was: the
/// nesting limit, `print -c`, `select` and `getopts` still use the last
/// value.
#[test]
fn an_unset_integer_special_keeps_its_value_for_the_shell() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=10; unset COLUMNS; select x in aa bb cc dd; do print got=$x; break; \
			          done <<< 1",
			out:     "got=aa\n",
			err:     "1) aa    \n2) bb    \n3) cc    \n4) dd    \n?# ",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "FUNCNEST=2; unset FUNCNEST; f() { g }; g() { h }; h() { print deep }; f; print \
			          st=$?",
			out:     "",
			err:     "h: maximum nested function level reached; increase FUNCNEST?\n",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "unset FUNCNEST; f(){ print ${+FUNCNEST}; }; f; FUNCNEST=1; g(){ f }; g; print \
			          st=$?",
			out:     "0\n",
			err:     "f: maximum nested function level reached; increase FUNCNEST?\n",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=7; unset COLUMNS; print -c a b c d e f; print $(( COLUMNS )) \
			          ${+COLUMNS}",
			out:     "a  d\nb  e\nc  f\n0 0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "LINES=3; unset LINES; select x in a b c d; do print got=$x; break; done <<< 1",
			out:     "got=a\n",
			err:     "1) a  2) b  3) c  4) d  \n?# ",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "OPTIND=2; unset OPTIND; getopts ab x -a -b; print \"x=$x\"",
			out:     "x=b\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// `FUNCNEST` starts at 500 (zsh's `MAX_FUNCTION_DEPTH`) in every
/// emulation; reaching it is zsh's error.
#[test]
fn funcnest_starts_at_five_hundred() {
	check(&[
		Row {
			mode:    ModeId::ZshSh,
			env:     &[],
			src:     "echo \"[$FUNCNEST] [$OPTIND]\"; typeset -p FUNCNEST OPTIND",
			out:     "[500] [1]\ntypeset -i10 FUNCNEST=500\ntypeset -i10 OPTIND=1\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "typeset -p SHLVL FUNCNEST OPTIND MAILCHECK",
			out:     "export -i10 SHLVL=1\ntypeset -i10 FUNCNEST=500\ntypeset -i10 OPTIND=1\ntypeset \
			          -i MAILCHECK=60\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { (( $1 < 520 )) && f $(( $1 + 1 )) || print d=$1 }; f 1; print st=$?",
			out:     "",
			err:     "f: maximum nested function level reached; increase FUNCNEST?\n",
			printed: &[],
			status:  1,
		},
	]);
}

/// The `FUNCNEST` error is written at once, through the redirections in
/// effect at the call (`f 2>&1 | …` carries it, `{ f } 2>/dev/null` hides
/// it), and the command list is abandoned.
#[test]
fn the_nesting_error_goes_through_the_redirections() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "FUNCNEST=1; f() { g }; g() { print deep }; f 2>&1 | { read -r l; print -r -- \
			          E:$l }; print st=$?",
			out:     "E:g: maximum nested function level reached; increase FUNCNEST?\nst=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "FUNCNEST=1; f() { g }; g() { print deep }; { f } 2>/dev/null; print st=$?",
			out:     "",
			err:     "",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "FUNCNEST=0; f() { print in }; f 2>/dev/null; print st=$?",
			out:     "",
			err:     "",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "FUNCNEST=1; f() { g 2>&1 }; g() { print deep }; f | { read -r l; print -r -- \
			          E:$l }",
			out:     "E:g: maximum nested function level reached; increase FUNCNEST?\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// `ERRNO` and `ZLE_RPROMPT_INDENT` are integer specials with base 10,
/// unset at startup and imported as numbers; a local of one is 0, a float
/// one is refused.
#[test]
fn errno_and_zle_rprompt_indent_are_integer_specials() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("ZLE_RPROMPT_INDENT", "0x3"), ("ERRNO", "7")],
			src:     "print ${+ZLE_RPROMPT_INDENT} $ZLE_RPROMPT_INDENT ${+ERRNO} \
			          ${(t)ZLE_RPROMPT_INDENT}",
			out:     "1 3 1 integer-export-special\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print ${+ERRNO} ${+ZLE_RPROMPT_INDENT} x${(t)ERRNO} x${(t)ZLE_RPROMPT_INDENT}; \
			          typeset -p ERRNO ZLE_RPROMPT_INDENT; print st=$?",
			out:     "0 0 x x\nst=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f(){ local ERRNO ZLE_RPROMPT_INDENT; print ${+ERRNO} x${ERRNO}x \
			          ${+ZLE_RPROMPT_INDENT} x${ZLE_RPROMPT_INDENT}x }; f",
			out:     "1 x0x 1 x0x\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "ERRNO=5; print ${(t)ERRNO}; ZLE_RPROMPT_INDENT=2+3; print $ZLE_RPROMPT_INDENT \
			          ${(t)ZLE_RPROMPT_INDENT}; typeset -p ZLE_RPROMPT_INDENT; unset \
			          ZLE_RPROMPT_INDENT; print ${+ZLE_RPROMPT_INDENT}",
			out:     "integer-special\n5 integer-special\ntypeset -i10 ZLE_RPROMPT_INDENT=5\n0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print ${(t)COLUMNS} ${(t)FUNCNEST} ${(t)OPTIND} ${(t)ERRNO}",
			out:     "integer-special integer-special integer-special\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "float ZLE_RPROMPT_INDENT=1; print not reached",
			out:     "",
			err:     "zsh:float:1: ZLE_RPROMPT_INDENT: can't change type of a special parameter\n",
			printed: &[],
			status:  1,
		},
		// A value past the C `int` range is truncated with zsh's warning
		// and the assignment succeeds. The value read after it is the C
		// library's `errno` at that moment in zsh, so it is not compared.
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "ERRNO=4294967297; print st=$?",
			out:     "st=0\n",
			err:     "zsh:1: errno truncated on assignment\n",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "ERRNO=-4294967297; print st=$?",
			out:     "st=0\n",
			err:     "zsh:1: errno truncated on assignment\n",
			printed: &[],
			status:  0,
		},
		// A prefix assignment is cut the same way, with the warning, for a
		// builtin or a function as for an external (which gets `errno` as
		// zsh exports it: not compared).
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print a\nERRNO=4294967297 true; print st=$?",
			out:     "a\nst=0\n",
			err:     "zsh:2: errno truncated on assignment\n",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { print in; }; ERRNO=2**32+1 f; ERRNO=-4294967297 true; ERRNO=2147483647 \
			          true",
			out:     "in\n",
			err:     "zsh:1: errno truncated on assignment\nzsh:1: errno truncated on assignment\n",
			printed: &[],
			status:  0,
		},
		// A local that hides the special is an ordinary parameter: an
		// integer with -i, else a scalar.
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local -hi ERRNO=7; ERRNO=4294967297 printenv ERRNO; print -r -- $ERRNO; \
			          }; f",
			out:     "7\n",
			err:     "",
			printed: &["4294967297"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local -h ERRNO=word; print -r -- ${(t)ERRNO}; ERRNO='2**32+1' printenv \
			          ERRNO; print -r -- $ERRNO; }; f",
			out:     "scalar-local-hide\nword\n",
			err:     "",
			printed: &["2**32+1"],
			status:  0,
		},
		// `select` assigns through the special's setter too.
		Row {
			mode:    ModeId::Zsh,
			env:     &[("ERRNO", "7")],
			src:     "select ERRNO in 4294967297; do print -r -- sel; break; done <<<1; print st=$?",
			out:     "sel\nst=0\n",
			err:     "1) 4294967297  \n?# zsh:1: errno truncated on assignment\n",
			printed: &[],
			status:  0,
		},
	]);
}

/// zsh's `select` assigns its variable as `for` does (`setsparam`): an
/// exported one's environment entry follows, also one imported in its own
/// spelling.
#[test]
fn select_assigns_through_the_parameter_code() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x64")],
			src:     "select COLUMNS in 4; do print -r -- \"$COLUMNS\"; printenv COLUMNS; break; \
			          done <<<1; :",
			out:     "4\n",
			err:     "1) 4  \n?# ",
			printed: &["4"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "x=1; export x; select x in 4; do printenv x; break; done <<<1",
			out:     "",
			err:     "1) 4  \n?# ",
			printed: &["4"],
			status:  0,
		},
	]);
}

/// A prefix assignment (`COLUMNS=0x10 cmd`) passes the value as the
/// variable's type stores it: an integer special evaluates it, and an
/// integer with a base shows it (`16#14`, or `0x14` and `010` under
/// `cbases`).
#[test]
fn a_prefix_assignment_takes_the_variables_type() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "COLUMNS=0x10 printenv COLUMNS; COLUMNS=3+4 printenv COLUMNS; print $COLUMNS",
			out:     "0\n",
			err:     "",
			printed: &["16", "7"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "integer n; export n; n=2+3 printenv n; typeset -i16 m; export m; m=20 printenv \
			          m",
			out:     "",
			err:     "",
			printed: &["5", "16#14"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "typeset -i16 COLUMNS; export COLUMNS; COLUMNS=20 printenv COLUMNS; print \
			          $COLUMNS",
			out:     "16#0\n",
			err:     "",
			printed: &["16#14"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "setopt cbases; typeset -i16 m; export m; m=255 printenv m; typeset -i8 o; \
			          export o; setopt octalzeroes; o=8 printenv o",
			out:     "",
			err:     "",
			printed: &["0xFF", "010"],
			status:  0,
		},
	]);
}

/// `getopts` reads the number behind `OPTIND` in any base (`16#2`) and sets
/// it in the variable's base, as zsh's C variable: an unset `OPTIND` stays
/// unset, and a read-only one still advances.
#[test]
fn getopts_reads_and_sets_optind_as_a_number() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "unset OPTIND; getopts ab x -a; print \"x=$x set=${+OPTIND} ind=$OPTIND\"",
			out:     "x=a set=0 ind=\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "typeset -i16 OPTIND=2; getopts ab x -a -b; print \"x=$x ind=$OPTIND\"",
			out:     "x=b ind=16#2\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "readonly OPTIND=1; getopts a: x -a value; print \"x=$x ind=$OPTIND arg=$OPTARG \
			          st=$?\"",
			out:     "x=a ind=3 arg=value st=0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// Under `ALLEXPORT` an assignment to an existing scalar or number, or an
/// arithmetic one, exports it with its new value, in place of an entry the
/// environment held (`OPTIND=7`).
#[test]
fn allexport_exports_an_existing_parameter_when_assigned() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("OPTIND", "7")],
			src:     "setopt allexport; (( OPTIND = 4 )); printenv OPTIND",
			out:     "",
			err:     "",
			printed: &["4"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "x=1; setopt allexport; x=2; printenv x",
			out:     "",
			err:     "",
			printed: &["2"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "x=1; setopt allexport; (( x = 3 )); printenv x",
			out:     "",
			err:     "",
			printed: &["3"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "integer y=1; setopt allexport; (( y = 3 )); printenv y; y=4; printenv y",
			out:     "",
			err:     "",
			printed: &["3", "4"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("OPTIND", "7")],
			src:     "setopt allexport; OPTIND=4; printenv OPTIND",
			out:     "",
			err:     "",
			printed: &["4"],
			status:  0,
		},
	]);
}

/// A prefix assignment to an imported integer special before a builtin or
/// function sets it in the shell (zsh `addvars`): the command sees the new
/// value, and after it the environment holds the special's own number in
/// place of the entry as it came (`0x10` becomes `16`).
#[test]
fn a_builtins_prefix_assignment_exports_the_special_again() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "f(){ printenv COLUMNS; }; COLUMNS=8 f; printenv COLUMNS; :",
			out:     "",
			err:     "",
			printed: &["8", "16"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("COLUMNS", "0x10")],
			src:     "COLUMNS=8 :; printenv COLUMNS; :",
			out:     "",
			err:     "",
			printed: &["16"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("LINES", "010")],
			src:     "LINES=3 eval 'printenv LINES'; printenv LINES; :",
			out:     "",
			err:     "",
			printed: &["3", "8"],
			status:  0,
		},
	]);
}

/// A run's environment changes from the host ([`Script::env`],
/// [`Script::unexport_env`]) replace an imported `COLUMNS=0x10` as the
/// shell's own assignment and unexport do: zsh 5.9 with that import prints
/// 19 for `(COLUMNS=19; printenv COLUMNS; :)` and `sub=1` for `(typeset +x
/// COLUMNS; printenv COLUMNS; print sub=$?)`. Control: with no change the
/// entry passes on as it came.
#[test]
fn a_hosts_environment_change_replaces_an_imported_entry() {
	use crate::bash::VprocSel;
	type Case = (fn() -> Script, &'static str, &'static [&'static str]);
	let cases: [Case; 4] = [
		(
			|| Script {
				env: vec![("COLUMNS".into(), "19".into())],
				..Script::command(&b"printenv COLUMNS; :"[..])
			},
			"",
			&["19"],
		),
		(
			|| Script {
				vproc: VprocSel::NewSubshell,
				env: vec![("COLUMNS".into(), "19".into())],
				..Script::command(&b"printenv COLUMNS; :"[..])
			},
			"",
			&["19"],
		),
		(
			|| Script {
				vproc: VprocSel::NewSubshell,
				unexport_env: vec!["COLUMNS".into()],
				..Script::command(&b"printenv COLUMNS; print sub=$?"[..])
			},
			"sub=1
",
			&[],
		),
		(|| Script::command(&b"printenv COLUMNS; :"[..]), "", &["0x10"]),
	];
	let mut bad = Vec::new();
	for (i, (script, out, printed)) in cases.iter().enumerate() {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let log = Arc::default();
			let mut init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
			init.env.push(("COLUMNS".into(), "0x10".into()));
			let mut rig = linux_rig(&log, init);
			rig.run(script(), fault);
			let got_printed: Vec<String> = log
				.lock()
				.iter()
				.map(|v| String::from_utf8_lossy(v).into_owned())
				.collect();
			let got_out = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			if got_out != *out || got_printed != *printed {
				bad.push(format!(
					"case {i} (restored every {every} ops): want {out:?} {printed:?}, got {got_out:?} \
					 {got_printed:?}"
				));
			}
		}
	}
	assert!(
		bad.is_empty(),
		"{}",
		bad.join(
			"
"
		)
	);
}

/// bash's `SHLVL` is the imported level plus one in C `int` arithmetic, and
/// 0 when that is below 0 (`adjust_shell_level`): `2147483647` and `-5`
/// start at 0, and so does a nested `bash` given `-3`.
#[test]
fn bash_starts_a_level_below_zero_at_zero() {
	check(&[
		Row {
			mode:    ModeId::Bash,
			env:     &[("SHLVL", "2147483647")],
			src:     "echo $SHLVL; :",
			out:     "0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Bash,
			env:     &[("SHLVL", "-5")],
			src:     "echo $SHLVL; :",
			out:     "0\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Bash,
			env:     &[("SHLVL", "1")],
			src:     "export SHLVL=-3; bash -c 'echo $SHLVL'; echo $SHLVL",
			out:     "0\n-3\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// The environment keeps the entry zsh last exported until zsh writes a
/// new one: `local -x COLUMNS` without a value has none (`pm->env` is
/// NULL), `typeset -i8` of an exported `COLUMNS` keeps `18` until the next
/// assignment, and `getopts` leaves an exported `OPTIND` at the value
/// exported.
#[test]
fn an_exported_special_keeps_the_entry_zsh_last_wrote() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local -x COLUMNS; printenv COLUMNS; print st=$? }; f",
			out:     "st=1\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "export COLUMNS=18; typeset -i8 COLUMNS; printenv COLUMNS; typeset -p COLUMNS; \
			          COLUMNS=18; printenv COLUMNS",
			out:     "export -i8 COLUMNS=18\n",
			err:     "",
			printed: &["18", "8#22"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "export OPTIND; getopts a: x -a value; print \"x=$x ind=$OPTIND\"; printenv \
			          OPTIND",
			out:     "x=a ind=3\n",
			err:     "",
			printed: &["1"],
			status:  0,
		},
	]);
}

/// Under `CBASES` and `OCTAL_ZEROES` a base-8 integer special shows as
/// `011`, and `typeset -p` and `print -c` read that text in base 8.
#[test]
fn octal_text_of_an_integer_special_is_read_in_base_eight() {
	check(&[Row {
		mode:    ModeId::Zsh,
		env:     &[],
		src:     "setopt cbases octalzeroes; typeset -i8 COLUMNS=9; typeset -p COLUMNS; print -c \
		          aaa bbb ccc",
		out:     "typeset -i8 COLUMNS=9\naaa  ccc\nbbb\n",
		err:     "",
		printed: &[],
		status:  0,
	}]);
}

/// zsh's `SHLVL` is the imported number plus one as a 64-bit integer, and
/// the environment gets it as a C `int` (params.c:913-916): 2147483647
/// becomes 2147483648 in the shell and -2147483648 in the environment.
#[test]
fn zsh_exports_shlvl_as_a_c_int() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("SHLVL", "2147483647")],
			src:     "print $SHLVL; printenv SHLVL; :",
			out:     "2147483648\n",
			err:     "",
			printed: &["-2147483648"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("SHLVL", "4294967295")],
			src:     "print $SHLVL; printenv SHLVL; :",
			out:     "4294967296\n",
			err:     "",
			printed: &["0"],
			status:  0,
		},
	]);
}

/// A computed integer special (`RANDOM`, `SECONDS`) shows the base it was
/// given: `local -i` gives none, `local` keeps base 10, and a local with a
/// base has it until the function returns.
#[test]
fn a_computed_specials_base_is_the_one_given() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local -i RANDOM; print -r -- ${$(typeset -p RANDOM)%%=*} }; f; f() { \
			          local RANDOM; print -r -- ${$(typeset -p RANDOM)%%=*} }; f",
			out:     "typeset -i RANDOM\ntypeset -i10 RANDOM\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "print -r -- ${$(typeset -p RANDOM)%%=*}; f() { local -i 16 RANDOM=5; print -r \
			          -- ${$(typeset -p RANDOM)%%=*} }; f; print -r -- ${$(typeset -p RANDOM)%%=*}",
			out:     "typeset -i10 RANDOM\ntypeset -i16 RANDOM\ntypeset -i10 RANDOM\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "f() { local -i SECONDS; print -r -- ${$(typeset -p SECONDS)%%=*} }; f",
			out:     "typeset -i SECONDS\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// An exported value ends at its first NUL byte, as the C string zsh puts
/// in the environment: the default `IFS` (space, tab, newline, NUL) passes
/// on as its first three.
#[test]
fn an_exported_value_ends_at_a_nul() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "export IFS; printenv IFS",
			out:     "",
			err:     "",
			printed: &[" \t\n"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "IFS=$'a\\0b'; export IFS; printenv IFS; print ${#IFS}",
			out:     "3\n",
			err:     "",
			printed: &["a"],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "x=$'p\\0q'; export x; printenv x",
			out:     "",
			err:     "",
			printed: &["p"],
			status:  0,
		},
	]);
}

/// Control: rows where the engine already matched zsh or bash before these
/// changes (`select`'s layout of a short menu and with `LINES` and `COLUMNS`
/// set, a base given to `COLUMNS`, an imported `FUNCNEST` with a leading
/// blank or no number, a `printenv` of a set and an unset name, bash's
/// `SHLVL` from 4): the harness passes them, and reports a wrong
/// expectation.
#[test]
fn control_rows_zsh_and_the_engine_agreed_on_already() {
	check(&[
		Row {
			mode:    ModeId::Zsh,
			env:     &[("FUNCNEST", " 2")],
			src:     "f() { g }; g() { h }; h() { print deep }; f; print st=$?",
			out:     "",
			err:     "h: maximum nested function level reached; increase FUNCNEST?\n",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "select x in a b c; do print got=$x; break; done <<< 2; print st=$?",
			out:     "got=b\nst=0\n",
			err:     "1) a  2) b  3) c  \n?# ",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "LINES=10 COLUMNS=30; select x in aa bb cc dd ee ff gg hh; do print got=$x; \
			          break; done <<< 2",
			out:     "got=bb\n",
			err:     "1) aa  3) cc  5) ee  7) gg  \n2) bb  4) dd  6) ff  8) hh  \n?# ",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[],
			src:     "typeset -i 16 COLUMNS=255; typeset -p COLUMNS; print $COLUMNS; typeset -i \
			          COLUMNS; typeset -p COLUMNS; print $COLUMNS",
			out:     "typeset -i16 COLUMNS=255\n16#FF\ntypeset -i16 COLUMNS=255\n16#FF\n",
			err:     "",
			printed: &[],
			status:  0,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("FUNCNEST", "abc")],
			src:     "f() { print hi }; f; print st=$?",
			out:     "",
			err:     "f:1: maximum nested function level reached; increase FUNCNEST?\n",
			printed: &[],
			status:  1,
		},
		Row {
			mode:    ModeId::Zsh,
			env:     &[("XV", "v1")],
			src:     "printenv XV; print st=$?; printenv NOSUCH_X; print st=$?",
			out:     "st=0\nst=1\n",
			err:     "",
			printed: &["v1"],
			status:  0,
		},
		Row {
			mode:    ModeId::Bash,
			env:     &[("SHLVL", "4")],
			src:     "echo $SHLVL; :",
			out:     "5\n",
			err:     "",
			printed: &[],
			status:  0,
		},
	]);
}

/// Control: a wrong expectation is reported, in each of the three runs.
#[test]
fn control_a_wrong_expectation_is_reported() {
	let row = Row {
		mode:    ModeId::Zsh,
		env:     &[],
		src:     "print $COLUMNS",
		out:     "80\n",
		err:     "",
		printed: &[],
		status:  0,
	};
	assert_eq!(mismatches(&[row]).len(), 3);
}
