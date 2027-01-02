//! zsh parity: the name and line zsh reports inside `eval` and `emulate <shell>
//! -c`, and the function stack it keeps for them.
//!
//! zsh 5.9 `eval` (builtin.c 5993-6069) names its code `(eval)` and counts its
//! lines only with `EVALLINENO` set; without it (`ineval`) errors keep the
//! caller's name and `lineno` stays at the line the eval started at, in the
//! functions, subshells and traps it runs too (exec.c 1250, 1346, 1946). A `.`
//! file read then reports the line its reader reached (input.c 333).
//! `emulate <shell> -c` runs its code through eval under the new emulation's
//! options (builtin.c 6172-6180): `EVALLINENO` is off in sh and ksh emulation.
//! An eval with `EVALLINENO` is a level of `$funcstack`, `$functrace`,
//! `$funcfiletrace` and `$funcsourcetrace` (Modules/parameter.c 626-768), of
//! `%e`, and the base of `%I` (prompt.c 830-870), whose every expansion there
//! takes 1 off `lineno`. A function defined in an eval records the line zsh
//! computes for it (exec.c 5292-5296). `0=` sets `argzero`, the caller of the
//! bottom level (params.c 4706).
//!
//! A trap action given as text runs on the line it interrupted (zsh.h 2981),
//! and a `TRAPNAL` function records that line as its call. The EXIT trap runs
//! on the line where the shell began to end: an `exit`, a `set -e` stop, the
//! end of the body of a last compound command (exec.c 1297-1600).
//!
//! Each row is zsh 5.9's output for `zsh -f -c SCRIPT` in a directory that
//! holds [`FILES`]. The rows after "Controls" in each test were already right
//! before the change.

#![allow(
	clippy::literal_string_with_formatting_args,
	reason = "zsh parameter expansions and brace groups are fixture text, not Rust formatting"
)]

use std::{
	io,
	task::{Context, Poll},
};

use crate::{
	bash::{ExitStatus, ExtProc, ModeId, Script, ShellInit, Signal, SpawnSpec},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// The files the rows source, in the working directory `/work/zl`.
const FILES: [(&str, &str); 26] = [
	("d1.zsh", "true\neval \"true\necho \\$((1/0))\"\necho dot:$?\n"),
	("d2.zsh", "true\nunsetopt evallineno\neval \"true\necho \\$((1/0))\"\necho dot:$?\n"),
	(
		"d3.zsh",
		concat!(
			"g() {\n  true\n  eval \"true\nprint -P %N:%i:%I:%x\"\n",
			"}\ng\nunsetopt evallineno\ng\n"
		),
	),
	("d4.zsh", "true\nemulate sh -c \"true\necho \\$((1/0))\"\necho dot:$?\n"),
	(
		"d5.zsh",
		concat!(
			"h() {\n  true\n  eval \"true\nprint -l -- \\$funcfiletrace \\$func",
			"sourcetrace \\$functrace \\$funcstack\"\n",
			"}\nh\nunsetopt evallineno\nh\n"
		),
	),
	("e1.zsh", "f\n"),
	("e2.zsh", "print -P %x\n(print -P %x)\necho \"$(print -P %x)\"\n"),
	("e3.zsh", "0=dotted; echo $0\n"),
	("fs1.zsh", "print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsourcetrace\"\n"),
	("fs2.zsh", "f() { eval \"$p\"; }\nf\n"),
	("h5b.zsh", "f\n"),
	("h5c.zsh", "f\nreturn\n"),
	("h5h.zsh", ": $((1/0))\nprint -r -- unreached\n"),
	("root.txt", "root\n"),
	("s1.zsh", "true\ntrue\necho $((1/0))\necho s1:$?\n"),
	("s10.zsh", "true\nk() {\n  print -l -- $funcsourcetrace\n  print -P %I:%i\n}\nk\n"),
	(
		"s2.zsh",
		concat!(
			"true\nprint -l -- $funcstack $functrace $funcfiletrace $funcsource",
			"trace\nprint -P %N:%i:%I:%x:%e\n"
		),
	),
	(
		"s3.zsh",
		concat!(
			"true; echo L1:$LINENO\necho L2:$LINENO; echo L2b:$LINENO\n",
			"if true\nthen\n  echo L5:$LINENO\n",
			"fi\nf3() {\n  echo F:$LINENO\n}\n",
			"f3\neval \"echo E:\\$LINENO\"\necho $((1/0))\n"
		),
	),
	(
		"s3b.zsh",
		concat!(
			"true; echo L1:$LINENO\necho L2:$LINENO; echo L2b:$LINENO\n",
			"if true\nthen\n  echo L5:$LINENO\n",
			"fi\nf3() {\n  echo F:$LINENO\n}\n",
			"f3\neval \"echo E:\\$LINENO\"\nprint ${u?unset here}\n",
			"echo not\n"
		),
	),
	("s4.zsh", "echo A:$LINENO\necho B:$LINENO"),
	(
		"s5.zsh",
		concat!(
			"echo A:$LINENO\n(echo S:$LINENO)\n",
			"echo C:$(echo $LINENO)\nprint -P %N:%i:%I:%x\n"
		),
	),
	(
		"s6.zsh",
		concat!(
			"echo a1:$LINENO\necho a2:$LINENO;\n",
			"true; echo a3:$LINENO\necho a4:$LINENO; true\n",
			"echo a5:$LINENO && true\necho a6:$LINENO | while IFS= read -r l; d",
			"o print -r -- \"$l\"; done\n{ echo a7:$LINENO }\n",
			"echo a8:$LINENO # c\necho a9:$LINENO &&\n",
			"echo a10:$LINENO\n\necho a12:$LINENO\n",
			"x=$LINENO; echo a13:$x\necho a14:$LINENO; echo a14b:$LINENO; echo ",
			"a14c:$LINENO\nfor i in 1; do echo a15:$LINENO; done\n",
			"echo a16:$LINENO\n"
		),
	),
	(
		"s7.zsh",
		concat!(
			"echo b1:$LINENO\nif true; then echo b2:$LINENO; fi\n",
			"echo b3:$LINENO\nif true\nthen echo b5:$LINENO\n",
			"fi\necho b7:$LINENO\n{\n  echo b9:$LINENO\n",
			"}\necho b11:$LINENO\ng() { true; }\n",
			"echo b13:$LINENO\nh() {\n  true\n",
			"}\necho b17:$LINENO\necho b18:$LINENO\n",
			"echo b19:$LINENO 'x\ny'\necho b21:$LINENO\n"
		),
	),
	("s8.zsh", "true\necho s8:$LINENO\necho $((\n"),
	("s9.zsh", "g() { print -l -- $functrace; echo G:$LINENO; }\ntrue\ng\n"),
	("xe8.zsh", ":\n:\n:\nexit 2\n"),
];

/// An external that has exited 0 by the time it exists: the rows' one
/// program, `/bin/sleep`, which gives zsh's pipeline time to start.
struct Exited;

impl ExtProc for Exited {
	fn pid(&self) -> u32 {
		78
	}

	fn poll_wait(&mut self, _cx: &mut Context<'_>) -> Poll<ExitStatus> {
		Poll::Ready(ExitStatus::Exited(0))
	}

	fn signal(&mut self, _sig: Signal) -> io::Result<()> {
		Ok(())
	}

	fn stop(&mut self) -> io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// A host whose only program is `/bin/sleep` ([`Exited`]).
fn host() -> FakeHost {
	FakeHost::new().with_spawner(Box::new(|spec: SpawnSpec<'_>| {
		if spec.path == "/bin/sleep" {
			Ok(Box::new(Exited) as Box<dyn ExtProc>)
		} else {
			Err(io::ErrorKind::Unsupported.into())
		}
	}))
}

/// Every `(script, stdout, stderr, status)` row run as `zsh -f -c` in
/// `/work/zl` plainly and with the shell externalized and restored after every
/// op and after every third; the mismatches together.
fn check(rows: &[(&str, &str, &str, i32)]) {
	let mut bad = Vec::new();
	for &(src, out, err, status) in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let host = host();
			host.fs.add_dir("/work/zl");
			for (name, text) in FILES {
				host
					.fs
					.add_file(&format!("/work/zl/{name}"), text.as_bytes(), 0o644);
			}
			let init = ShellInit {
				mode: ModeId::Zsh,
				argv0: "zsh".into(),
				cwd: "/work/zl".into(),
				..skeleton_init(&[])
			};
			let mut rig = Rig::new(host, init);
			let st = rig.run(Script::command(src.as_bytes().to_vec()), fault);
			let got = (
				String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
				String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
				st,
			);
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			if got != (out.to_owned(), err.to_owned(), status) {
				bad.push(format!(
					"{src:?} (restored every {every} ops)\n  want {:?}\n  got  {got:?}",
					(out, err, status)
				));
			}
		}
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// Errors in an eval without `EVALLINENO` and in `emulate sh|ksh -c`.
#[test]
fn an_eval_without_evallineno_keeps_the_callers_name_and_line() {
	check(&[
		("emulate sh -c 'echo $((1/0))'; echo st=$?", "st=1\n", "zsh:1: division by zero\n", 0),
		(
			"unsetopt evallineno; eval 'echo $((1/0))'; echo st=$?",
			"st=1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"true\ntrue\nunsetopt evallineno; eval $'true\\necho $((1/0))'; echo st=$?",
			"st=1\n",
			"zsh:3: division by zero\n",
			0,
		),
		(
			concat!(
				"f() {\n  true\n  unsetopt evallineno\n",
				"  eval $'true\\necho $((1/0))'\n}\n",
				"f; echo st=$?"
			),
			"st=1\n",
			"f:3: division by zero\n",
			0,
		),
		(
			"true\nunsetopt evallineno\neval 'true; eval \"true\necho \\$((1/0))\"'",
			"",
			"zsh:3: division by zero\n",
			1,
		),
		(
			"true\nemulate ksh -c 'true\necho $((1/0))'; echo st=$?",
			"st=1\n",
			"zsh:2: division by zero\n",
			0,
		),
		(
			"f() {\n  emulate -L sh\n  eval 'true\necho $((1/0))'\n}\ntrue\nf; echo st=$?",
			"st=1\n",
			"f:2: division by zero\n",
			0,
		),
		(
			"true\nunsetopt evallineno\neval 'print ${unset_x?boom}'; echo st=$?",
			"",
			"zsh:3: unset_x: boom\n",
			1,
		),
		(
			"true\nemulate sh -c 'true\nprint ${unset_x?boom}'; echo st=$?",
			"",
			"zsh:2: unset_x: boom\n",
			1,
		),
		(
			"true\nemulate sh -c 'cd /nonexistent'; echo st=$?",
			"st=1\n",
			"zsh:cd:2: no such file or directory: /nonexistent\n",
			0,
		),
		(
			"true\nunsetopt evallineno; eval 'true\ncd /nonexistent'; echo st=$?",
			"st=1\n",
			"zsh:cd:2: no such file or directory: /nonexistent\n",
			0,
		),
		(
			"true\nemulate sh -c 'true\nnosuchcmd_x'; echo st=$?",
			"st=127\n",
			"zsh:2: command not found: nosuchcmd_x\n",
			0,
		),
		(
			"true\nunsetopt evallineno; eval 'true\nnosuchcmd_x'; echo st=$?",
			"st=127\n",
			"zsh:2: command not found: nosuchcmd_x\n",
			0,
		),
		("true\nunsetopt evallineno\neval 'x=1\nprint ${x:?}${y:?yy}'", "", "zsh:3: y: yy\n", 1),
		(
			"true\nemulate zsh +o evallineno -c 'true\necho $((1/0))'; echo st=$?",
			"st=1\n",
			"zsh:2: division by zero\n",
			0,
		),
		(
			concat!(
				"true\nsetopt evallineno\neval 'unsetopt evallineno; eval \"true\n",
				"echo \\$((1/0))\"'; echo st=$?"
			),
			"st=1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"f() { eval 'echo $((1/0))'; }; true; unsetopt evallineno; f; echo st=$?",
			"st=1\n",
			"f: division by zero\n",
			0,
		),
		// Controls: the same at the join.
		(
			"true\ntrue\neval $'true\\necho $((1/0))'; echo st=$?",
			"st=1\n",
			"(eval):2: division by zero\n",
			0,
		),
		(
			"f() {\n  true\n  eval $'true\\necho $((1/0))'\n}\nf; echo st=$?",
			"st=1\n",
			"(eval):2: division by zero\n",
			0,
		),
		("true\neval 'true; eval \"true\necho \\$((1/0))\"'", "", "(eval):2: division by zero\n", 1),
		(
			"true\neval 'true\ncd /nonexistent'; echo st=$?",
			"st=1\n",
			"(eval):cd:2: no such file or directory: /nonexistent\n",
			0,
		),
		(
			"true\nemulate zsh -c 'true\necho $((1/0))'; echo st=$?",
			"st=1\n",
			"(eval):2: division by zero\n",
			0,
		),
		(
			"true\nemulate sh -c 'emulate zsh -c \"true\necho \\$((1/0))\"'; echo st=$?",
			"st=1\n",
			"(eval):2: division by zero\n",
			0,
		),
		(
			concat!(
				"true\nemulate sh -c 'setopt evallineno; eval \"true\n",
				"echo \\$((1/0))\"'; echo st=$?"
			),
			"st=1\n",
			"(eval):2: division by zero\n",
			0,
		),
		(
			"true\nemulate sh -o evallineno -c 'true\necho $((1/0))'; echo st=$?",
			"st=1\n",
			"(eval):2: division by zero\n",
			0,
		),
	]);
}

/// Functions, subshells, command substitutions and traps run from such an eval.
#[test]
fn the_held_line_reaches_functions_forks_and_traps() {
	check(&[
		(
			concat!(
				"g() {\n  true\n  echo $((1/0))\n}\n",
				"true\nunsetopt evallineno\neval $'true\\ng'; echo st=$?"
			),
			"st=1\n",
			"g:7: division by zero\n",
			0,
		),
		("f() {\n  echo L:$LINENO\n}\ntrue\nunsetopt evallineno\neval 'true\nf'", "L:6\n", "", 0),
		(
			"true\nunsetopt evallineno\neval $'true\\n(echo $((1/0)))'; echo st=$?",
			"st=1\n",
			"zsh:3: division by zero\n",
			0,
		),
		(
			"true\nunsetopt evallineno\neval $'true\\nx=$(echo $((1/0)))'; echo st=$?",
			"st=1\n",
			"zsh:3: division by zero\n",
			0,
		),
		(
			"true\nemulate sh -c 'true\n(echo $((1/0)))'; echo st=$?",
			"st=1\n",
			"zsh:2: division by zero\n",
			0,
		),
		(
			"true\nemulate sh -c 'f() { echo $((1/0)); }; true\nf'; echo st=$?",
			"st=1\n",
			"f:2: division by zero\n",
			0,
		),
		(
			"trap 'print -P \"D:%N:%i\"' DEBUG\nunsetopt evallineno\neval $'true\\ntrue'",
			"D:zsh:2\nD:zsh:3\nD:zsh:3\nD:zsh:3\n",
			"",
			0,
		),
		(
			"emulate sh -c 'trap \"echo \\$((1/0))\" USR1; (kill -USR1 $$); echo after'",
			"after\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			concat!(
				"trap 'echo $((1/0))' USR1\nunsetopt evallineno\n",
				"eval '(kill -USR1 $$); echo after'"
			),
			"after\n",
			"zsh:3: division by zero\n",
			0,
		),
		("trap 'eval \"print -P %i:%I\"' DEBUG\ntrue\ntrap - DEBUG", "2:2\n3:3\n", "", 0),
		// Controls: the same at the join.
		(
			"true\neval $'true\\n(echo $((1/0)))'; echo st=$?",
			"st=1\n",
			"(eval):2: division by zero\n",
			0,
		),
		(
			"g() {\n  true\n  echo $((1/0))\n}\ntrue\neval $'true\\ng'; echo st=$?",
			"st=1\n",
			"g:2: division by zero\n",
			0,
		),
		(
			"true\nemulate sh -c 'f() { true; echo $((1/0)); }'\ntrue\nf; echo st=$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			concat!(
				"true\nunsetopt evallineno\neval 'f() { echo $((1/0)); }'\n",
				"true\nf; echo st=$?"
			),
			"",
			"f: division by zero\n",
			1,
		),
		(
			concat!(
				"true\nunsetopt evallineno\neval 'f() {\n",
				"true\necho $((1/0))\n}'\ntrue\nf; echo st=$?"
			),
			"",
			"f:2: division by zero\n",
			1,
		),
		(
			"true\neval 'true\nf() {\ntrue\necho $((1/0))\n}'\ntrue\nf; echo st=$?",
			"",
			"f:2: division by zero\n",
			1,
		),
		("f() { echo f:$LINENO; }\ntrap 'eval f' DEBUG\ntrue\ntrap - DEBUG", "f:0\nf:0\n", "", 0),
	]);
}

/// zsh parses the eval text whole first, counting its lines from 1.
#[test]
fn a_parse_error_reports_the_line_of_the_eval_text() {
	check(&[
		(
			"true\nunsetopt evallineno\neval 'true\necho $(('; echo st=$?",
			"st=1\n",
			"zsh:2: parse error near `$(('\n",
			0,
		),
		(
			"true\nemulate sh -c 'true\necho $(('; echo st=$?",
			"st=1\n",
			"zsh:2: parse error near `$(('\n",
			0,
		),
		(
			concat!(
				"f() {\n  true\n  unsetopt localoptions evallineno\n",
				"  eval 'true\necho $(('\n}\nf; echo st=$?"
			),
			"st=1\n",
			"f:2: parse error near `$(('\n",
			0,
		),
		// Controls: the same at the join.
		(
			"true\neval 'true\necho $(('; echo st=$?",
			"st=1\n",
			"(eval):2: parse error near `$(('\n",
			0,
		),
	]);
}

/// `$LINENO` and xtrace's `%N:%i`.
#[test]
fn lineno_and_xtrace_keep_the_eval_line() {
	check(&[
		("true\nunsetopt evallineno\neval $'echo L:$LINENO\\necho L:$LINENO'", "L:3\nL:3\n", "", 0),
		("true\nemulate sh -c 'echo L:$LINENO\necho L:$LINENO'", "L:2\nL:2\n", "", 0),
		(
			"PS4='+%N:%i> '\nsetopt xtrace\nunsetopt evallineno\neval $'true a\\ntrue b'",
			"",
			concat!(
				"+zsh:3> unsetopt evallineno\n+zsh:4> eval $'true a\\ntrue b'\n",
				"+zsh:4> true a\n+zsh:4> true b\n"
			),
			0,
		),
		(
			"PS4='+%N:%i> '\nsetopt xtrace\nemulate sh -c 'true a\ntrue b'",
			"",
			"+zsh:3> emulate sh -c $'true a\\ntrue b'\n+zsh:3> true a\n+zsh:3> true b\n",
			0,
		),
		(
			concat!(
				"PS4='+%N:%i> '\nf() {\n  true a\n",
				"}\nsetopt xtrace\nunsetopt evallineno\n",
				"eval 'true\nf'"
			),
			"",
			concat!(
				"+zsh:6> unsetopt evallineno\n+zsh:7> eval $'true\\nf'\n",
				"+zsh:7> true\n+zsh:7> f\n+f:7> true a\n"
			),
			0,
		),
		// Controls: the same at the join.
		("true\neval $'echo L:$LINENO\\necho L:$LINENO'", "L:1\nL:2\n", "", 0),
		(
			"PS4='+%N:%i> '\nsetopt xtrace\neval $'true a\\ntrue b'",
			"",
			"+zsh:3> eval $'true a\\ntrue b'\n+(eval):1> true a\n+(eval):2> true b\n",
			0,
		),
		(
			concat!(
				"unsetopt evallineno; eval 'print $ZSH_EVAL_CONTEXT'; emulate sh -c",
				" 'print $ZSH_EVAL_CONTEXT'"
			),
			"cmdarg:eval\ncmdarg:eval\n",
			"",
			0,
		),
	]);
}

/// `print -P` with `%N`, `%i`, `%I`, `%x` and `%e`.
#[test]
fn prompt_escapes_follow_the_eval_levels() {
	check(&[
		("true\neval $'print -P %N:%i:%I:%x\\nprint -P %N:%i'", "(eval):1:3:zsh\n(eval):2\n", "", 0),
		(
			"true\nunsetopt evallineno\neval $'print -P %N:%i:%I:%x\\nprint -P %N:%i'",
			"zsh:3:3:zsh\nzsh:3\n",
			"",
			0,
		),
		("true\nemulate sh -c 'print -P %N:%i:%I:%x'", "zsh:2:2:zsh\n", "", 0),
		("true\nunsetopt evallineno\neval 'true\nprint -P %N:%i:%I:%x'", "zsh:3:3:zsh\n", "", 0),
		(
			concat!(
				"f() {\n  true\n  unsetopt evallineno\n",
				"  eval 'true\nprint -P %N:%i:%I:%x'\n",
				"}\nf"
			),
			"f:3:4:zsh\n",
			"",
			0,
		),
		("true\nunsetopt evallineno\neval 'true\nprint ${(%):-%N:%i}'", "zsh:3\n", "", 0),
		("true\neval 'print -P \"%I:%i\"; print -P \"%i\"'", "3:0\n1\n", "", 0),
		("true\neval $'true\\nprint -P \"%I %i %I %i\"'", "4 1 3 0\n", "", 0),
		(
			concat!(
				"true\nunsetopt evallineno\neval 'print -P \"%N:%i\"; setopt evalli",
				"neno; print -P \"%N:%i\"; eval \"print -P %N:%i\"'"
			),
			"zsh:3\nzsh:3\n(eval):1\n",
			"",
			0,
		),
		(
			concat!(
				"eval 'print -P %e; eval \"print -P %e\"'; unsetopt evallineno; eva",
				"l 'print -P %e'"
			),
			"1\n2\n0\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh -c 'print -P %e\nprint -l -- $funcstack\n",
				"f() { print -P %e; print -l -- $funcstack; }\n",
				"f'"
			),
			"0\n\n1\nf\n",
			"",
			0,
		),
		(
			"true\nemulate sh -c 'print -P %N:%i:%I:%x:%e; print ${u?gone}'",
			"zsh:2:2:zsh:0\n",
			"zsh:2: u: gone\n",
			1,
		),
		(
			"trap 'print -P T:%N:%i:%I:%x' DEBUG\nf() {\n  true\n}\nf",
			"T:zsh:2:2:zsh\nT:zsh:5:5:zsh\nT:f:1:1:zsh\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPDEBUG() { print -P T:%N:%i:%I }\n",
				"unsetopt evallineno\neval $'true\\ntrue'"
			),
			"T:TRAPDEBUG:0:1\nT:TRAPDEBUG:0:1\nT:TRAPDEBUG:3:4\nT:TRAPDEBUG:3:4\n",
			"",
			0,
		),
		// Controls: the same at the join.
		("true\nunsetopt evallineno\neval 'print -P \"%I:%i\"; print -P \"%I\"'", "3:3\n3\n", "", 0),
	]);
}

/// `$funcstack`, `$functrace`, `$funcfiletrace` and `$funcsourcetrace`.
/// A `.` file is a level too; an eval a function, a `.` file or a trap action
/// runs is one under it.
#[test]
fn funcstack_and_traces_list_the_eval_levels() {
	check(&[
		(
			concat!(
				"f() {\n  eval $'true\\nprint -l -- $funcstack $functrace $funcfile",
				"trace $funcsourcetrace'\n}\ntrue\n",
				"f"
			),
			"(eval)\nf\nf:1\nzsh:5\nzsh:2\nzsh:5\nzsh:2\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"g() { print -l -- $funcstack $functrace $funcfiletrace $funcsource",
				"trace; }\ntrue\neval $'true\\ng'"
			),
			"g\n(eval)\n(eval):2\nzsh:3\nzsh:4\nzsh:3\nzsh:1\nzsh:3\n",
			"",
			0,
		),
		(
			concat!(
				"g() { print -l -- $funcstack $functrace $funcfiletrace $funcsource",
				"trace; }\ntrue\nunsetopt evallineno\n",
				"eval $'true\\ng'"
			),
			"g\nzsh:4\nzsh:4\nzsh:1\n",
			"",
			0,
		),
		("true\neval $'true\\n(print -l -- $funcstack $functrace)'", "(eval)\nzsh:2\n", "", 0),
		(
			"true\neval $'true\\nprint -l -- $(print -l -- $funcstack $functrace)'",
			"(eval)\nzsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  eval $'true\\neval \"true\n",
				"g\"'\n}\ng() {\n  print -l -- $funcstack $functrace $funcfiletrace",
				" $funcsourcetrace\n  print -P %N:%i:%I:%x:%e\n",
				"}\ntrue\nf"
			),
			concat!(
				"g\n(eval)\n(eval)\nf\n(eval):2\n(eval):2\n",
				"f:1\nzsh:10\nzsh:4\nzsh:3\nzsh:2\n",
				"zsh:10\nzsh:5\nzsh:3\nzsh:2\nzsh:1\n",
				"g:2:7:zsh:4\n"
			),
			"",
			0,
		),
		(
			concat!(
				"true\nunsetopt evallineno\neval $'true\\neval \"true\\nprint -l --",
				" \\\\$funcstack \\\\$functrace; print -P %N:%i:%I\"'"
			),
			"\nzsh:3:3\n",
			"",
			0,
		),
		(
			"() { print -l -- $funcstack $functrace; eval 'print -l -- $funcstack' }",
			"(anon)\nzsh:1\n(eval)\n(anon)\n",
			"",
			0,
		),
		(
			concat!(
				"setopt functionargzero; f() { print -l -- $0 $funcstack; eval 'pri",
				"nt -l -- $0 $funcstack' }; f"
			),
			"f\nf\nf\n(eval)\nf\n",
			"",
			0,
		),
		(
			". /work/zl/s2.zsh",
			concat!(
				"/work/zl/s2.zsh\nzsh:1\nzsh:1\n/work/zl/s2.zsh:0\n",
				"/work/zl/s2.zsh:3:3:/work/zl/s2.zsh:1\n"
			),
			"",
			0,
		),
		(
			"f() {\n  . /work/zl/s2.zsh\n}\ntrue\nf",
			concat!(
				"/work/zl/s2.zsh\nf\nf:1\nzsh:5\nzsh:2\n",
				"zsh:5\n/work/zl/s2.zsh:0\nzsh:1\n",
				"/work/zl/s2.zsh:3:3:/work/zl/s2.zsh:2\n"
			),
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\nf(){ eval \"$p\"; }\n",
				"f"
			),
			"fs:(eval) f|f:0 zsh:3|zsh:2 zsh:3|zsh:2 zsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\nf(){ eval 'eval \"$p\"'; }\n",
				"f"
			),
			"fs:(eval) (eval) f|(eval):1 f:0 zsh:3|zsh:2 zsh:2 zsh:3|zsh:2 zsh:2 zsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\nf(){ . /work/zl/fs1.zsh; }\n",
				"f"
			),
			"fs:/work/zl/fs1.zsh f|f:0 zsh:3|zsh:2 zsh:3|/work/zl/fs1.zsh:0 zsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\nf(){ eval '. /work/zl/fs1.zsh'; }\n",
				"f"
			),
			concat!(
				"fs:/work/zl/fs1.zsh (eval) f|(eval):1 f:0 zsh:3|zsh:2 zsh:2 zsh:3|",
				"/work/zl/fs1.zsh:0 zsh:2 zsh:2\n"
			),
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\n. /work/zl/fs2.zsh"
			),
			concat!(
				"fs:(eval) f /work/zl/fs2.zsh|f:0 /work/zl/fs2.zsh:2 zsh:2|/work/zl",
				"/fs2.zsh:1 /work/zl/fs2.zsh:2 zsh:2|/work/zl/fs2.zsh:1 /work/zl/fs",
				"2.zsh:1 /work/zl/fs2.zsh:0\n"
			),
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\neval \"$p\""
			),
			"fs:(eval)|zsh:2|zsh:2|zsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\neval 'eval \"$p\"'"
			),
			"fs:(eval) (eval)|(eval):1 zsh:2|zsh:2 zsh:2|zsh:2 zsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\ntrap 'eval \"$p\"' USR1\n",
				"f(){ eval 'kill -USR1 $$'; }\nf"
			),
			"fs:(eval) (eval) f|(eval):1 f:0 zsh:4|zsh:3 zsh:3 zsh:4|zsh:3 zsh:3 zsh:3\n",
			"",
			0,
		),
		(
			concat!(
				"p='print -r -- \"fs:$funcstack|$functrace|$funcfiletrace|$funcsour",
				"cetrace\"'\ng(){ eval \"$p\"; }\n",
				"f(){ eval g; }\nf"
			),
			concat!(
				"fs:(eval) g (eval) f|g:0 (eval):1 f:0 zsh:4|zsh:2 zsh:3 zsh:3 zsh:",
				"4|zsh:2 zsh:2 zsh:3 zsh:3\n"
			),
			"",
			0,
		),
		(
			". /work/zl/fs1.zsh; echo st=$?",
			"fs:/work/zl/fs1.zsh|zsh:1|zsh:1|/work/zl/fs1.zsh:0\nst=0\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(
			concat!(
				"f() {\n  unsetopt localoptions evallineno\n",
				"  eval $'true\\nprint -l -- $funcstack $functrace $funcfiletrace $",
				"funcsourcetrace'\n}\ntrue\nf"
			),
			"f\nzsh:6\nzsh:6\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  eval 'true; g'\n}\ng() {\n",
				"  true\n  print -l -- $funcstack $functrace $funcfiletrace $funcso",
				"urcetrace\n}\ntrue\nunsetopt evallineno\n",
				"f"
			),
			"g\nf\nf:1\nzsh:10\nzsh:2\nzsh:10\nzsh:4\nzsh:1\n",
			"",
			0,
		),
	]);
}

/// A `.` file read where lines stay put: its reader's line.
#[test]
fn a_dot_file_under_an_eval_without_evallineno_counts_the_read_lines() {
	check(&[
		(
			"unsetopt evallineno; eval '. /work/zl/s6.zsh'",
			concat!(
				"a1:2\na2:3\na3:4\na4:5\na5:6\na6:7\n",
				"a7:8\na8:9\na9:11\na10:11\na12:13\n",
				"a13:14\na14:15\na14b:15\na14c:15\n",
				"a15:16\na16:17\n"
			),
			"",
			0,
		),
		(
			"unsetopt evallineno; eval '. /work/zl/s7.zsh'",
			concat!(
				"b1:2\nb2:3\nb3:4\nb5:7\nb7:8\nb9:11\n",
				"b11:12\nb13:14\nb17:18\nb18:19\nb19:21 x\n",
				"y\nb21:22\n"
			),
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval 'true\n. /work/zl/s9.zsh'",
			"/work/zl/s9.zsh:4\nzsh:2\nG:4\n",
			"",
			0,
		),
		(
			"true\nemulate sh -c '(. /work/zl/s5.zsh)'",
			"A:2\nS:3\nC:4\n/work/zl/s5.zsh:5:5:/work/zl/s5.zsh\n",
			"",
			0,
		),
		(
			concat!(
				"true\nunsetopt evallineno; eval 'true\n",
				". /work/zl/s4.zsh; echo after:$LINENO'"
			),
			"A:2\nB:2\nafter:2\n",
			"",
			0,
		),
		(
			"true\n(unsetopt evallineno; eval '. /work/zl/s1.zsh'); true",
			"",
			"/work/zl/s1.zsh:4: division by zero\n",
			0,
		),
		(
			"true\n(emulate ksh -c 'true\n. /work/zl/s1.zsh'); true",
			"",
			"/work/zl/s1.zsh:4: division by zero\n",
			0,
		),
		(
			"true\nemulate sh -c '. /work/zl/s2.zsh'",
			concat!(
				"/work/zl/s2.zsh\nzsh:2\nzsh:2\n/work/zl/s2.zsh:0\n",
				"/work/zl/s2.zsh:4:4:/work/zl/s2.zsh:1\n"
			),
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval '. /work/zl/s5.zsh'",
			"A:2\nS:3\nC:4\n/work/zl/s5.zsh:5:5:/work/zl/s5.zsh\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval '. /work/zl/s9.zsh; true'; g",
			"/work/zl/s9.zsh:4\nzsh:2\nG:4\nzsh:2\nG:0\n",
			"",
			0,
		),
		(
			"true\n(emulate sh -c '. /work/zl/s3b.zsh'); true",
			"L1:2\nL2:3\nL2b:3\nL5:7\nF:11\nE:12\n",
			"/work/zl/s3b.zsh:13: u: unset here\n",
			0,
		),
		(
			"true\n(unsetopt evallineno; eval '. /work/zl/s3b.zsh'); true",
			"L1:2\nL2:3\nL2b:3\nL5:7\nF:11\nE:12\n",
			"/work/zl/s3b.zsh:13: u: unset here\n",
			0,
		),
		(
			"true\n(unsetopt evallineno\neval 'true\n. /work/zl/s1.zsh'); true",
			"",
			"/work/zl/s1.zsh:4: division by zero\n",
			0,
		),
		(
			"true\neval '. /work/zl/s2.zsh'",
			concat!(
				"/work/zl/s2.zsh\n(eval)\n(eval):1\n",
				"zsh:2\nzsh:2\nzsh:2\n/work/zl/s2.zsh:0\n",
				"zsh:2\n/work/zl/s2.zsh:3:3:/work/zl/s2.zsh:2\n"
			),
			"",
			0,
		),
		(
			"true\nunsetopt evallineno\neval '. /work/zl/s2.zsh'",
			concat!(
				"/work/zl/s2.zsh\nzsh:3\nzsh:3\n/work/zl/s2.zsh:0\n",
				"/work/zl/s2.zsh:4:4:/work/zl/s2.zsh:1\n"
			),
			"",
			0,
		),
		(
			"f() {\n  true\n  eval 'true\n. /work/zl/s2.zsh'\n}\ntrue\nf",
			concat!(
				"/work/zl/s2.zsh\n(eval)\nf\n(eval):2\n",
				"f:2\nzsh:7\nzsh:4\nzsh:3\nzsh:7\n",
				"/work/zl/s2.zsh:0\nzsh:3\nzsh:1\n",
				"/work/zl/s2.zsh:3:3:/work/zl/s2.zsh:3\n"
			),
			"",
			0,
		),
		("true\nunsetopt evallineno\neval '. /work/zl/s4.zsh'", "A:2\nB:2\n", "", 0),
		(
			"true\nunsetopt evallineno\neval '. /work/zl/s5.zsh'",
			"A:2\nS:3\nC:4\n/work/zl/s5.zsh:5:5:/work/zl/s5.zsh\n",
			"",
			0,
		),
		(
			". /work/zl/d2.zsh; echo st=$?",
			"dot:1\nst=0\n",
			"/work/zl/d2.zsh:3: division by zero\n",
			0,
		),
		(". /work/zl/d3.zsh", "(eval):2:5:/work/zl/d3.zsh\ng:2:3:/work/zl/d3.zsh\n", "", 0),
		(
			". /work/zl/d4.zsh; echo st=$?",
			"dot:1\nst=0\n",
			"/work/zl/d4.zsh:2: division by zero\n",
			0,
		),
		(
			". /work/zl/d5.zsh",
			concat!(
				"/work/zl/d5.zsh:3\n/work/zl/d5.zsh:6\n",
				"zsh:1\n/work/zl/d5.zsh:3\n/work/zl/d5.zsh:1\n",
				"/work/zl/d5.zsh:0\nh:2\n/work/zl/d5.zsh:6\n",
				"zsh:1\n(eval)\nh\n/work/zl/d5.zsh\n",
				"/work/zl/d5.zsh:8\nzsh:1\n/work/zl/d5.zsh:1\n",
				"/work/zl/d5.zsh:0\n/work/zl/d5.zsh:8\n",
				"zsh:1\nh\n/work/zl/d5.zsh\n"
			),
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval '. /work/zl/s8.zsh'",
			"s8:3\n",
			"/work/zl/s8.zsh:4: parse error near `$(('\n",
			126,
		),
		(
			concat!(
				"f() { (print -l -- $functrace); print -l -- $functrace; }\n",
				"unsetopt evallineno; eval '. /work/zl/e1.zsh'"
			),
			"/work/zl/e1.zsh:2\nzsh:2\n/work/zl/e1.zsh:2\nzsh:2\n",
			"",
			0,
		),
		(
			"unsetopt evallineno; eval '. /work/zl/e2.zsh'",
			"/work/zl/e2.zsh\n/work/zl/e2.zsh\n/work/zl/e2.zsh\n",
			"",
			0,
		),
		(
			concat!(
				"f() { (print -l -- $functrace $funcfiletrace) }\n",
				"unsetopt evallineno\ntrue\neval $'true\\n. /work/zl/e1.zsh'"
			),
			"/work/zl/e1.zsh:2\nzsh:4\n/work/zl/e1.zsh:2\nzsh:4\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(". /work/zl/d1.zsh; echo st=$?", "dot:1\nst=0\n", "(eval):2: division by zero\n", 0),
		(". /work/zl/s8.zsh", "s8:2\n", "/work/zl/s8.zsh:4: parse error near `$(('\n", 126),
	]);
}

/// A subshell or command substitution in functions, one and two levels deep.
#[test]
fn forks_in_functions_keep_each_levels_definition_line() {
	check(&[
		(
			concat!(
				"f() {\n  true\n  (print -l -- $funcstack $funcsourcetrace $funcfil",
				"etrace; print -P %I)\n}\ntrue\nf"
			),
			"f\nzsh:1\nzsh:6\n3\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  true\n  (print -l -- $funcstack $funcsourcetrace $funcfil",
				"etrace; print -P %I:%i)\n}\ng() {\n",
				"  f\n}\ntrue\ng"
			),
			"f\ng\nzsh:1\nzsh:5\nzsh:6\nzsh:9\n3:2\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  true\n  print -l -- $(print -l -- $funcstack $funcsourcet",
				"race $funcfiletrace $functrace; print -P %I:%i)\n",
				"}\ng() {\n  true\n  f\n}\ntrue\ng"
			),
			"f\ng\nzsh:1\nzsh:5\nzsh:7\nzsh:10\ng:2\nzsh:10\n3:2\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  true\n  echo $(print -l -- $funcsourcetrace $funcfiletrac",
				"e; print -P %I)\n}\ntrue\nf"
			),
			"zsh:1 zsh:6 3\n",
			"",
			0,
		),
		(
			concat!(
				"true\neval $'\\nf() {\\n  (print -l -- $funcsourcetrace; print -P ",
				"%I)\\n}'\nf"
			),
			"zsh:4\n5\n",
			"",
			0,
		),
	]);
}

/// zsh `execfuncdef`'s `shf->lineno`: `$funcsourcetrace` and `%I` in it; its
/// own lines do not move. `functions[f]=` records no file and line 0.
#[test]
fn a_function_defined_in_an_eval_records_zshs_definition_line() {
	check(&[
		("true\neval $'\\nf() { print -l -- $funcsourcetrace; }'\nf", "zsh:4\n", "", 0),
		(
			concat!(
				"true\nunsetopt evallineno\neval $'\\nf() { print -l -- $funcsource",
				"trace; }'\nf"
			),
			"zsh:3\n",
			"",
			0,
		),
		("true\neval 'print -P %x; f() { print -P %x:%I; }; f'", "zsh\nzsh:3\n", "", 0),
		(
			"true\neval $'\\n() { print -l -- $funcsourcetrace; print -P %I }'",
			"zsh:4\nzsh:2\n4\n",
			"",
			0,
		),
		(
			concat!(
				"true\nunsetopt evallineno\neval $'\\n() { print -l -- $funcsourcet",
				"race; print -P %I }'"
			),
			"zsh:3\n6\n",
			"",
			0,
		),
		(
			concat!(
				"true\neval $'true\\nf() {\\n  print -l -- $funcsourcetrace\\n  pri",
				"nt -P %I:%i\\n}\\nf'"
			),
			"zsh:4\nzsh:2\n6:2\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno\neval '. /work/zl/s10.zsh'",
			"/work/zl/s10.zsh:6\n/work/zl/s10.zsh:0\n13:7\n",
			"",
			0,
		),
		(
			concat!(
				"true\neval $'\\nf() {\\n  g() { print -l -- $funcsourcetrace; prin",
				"t -P %I }\\n  g\\n}'\nf"
			),
			"zsh:5\nzsh:4\n5\n",
			"",
			0,
		),
		(
			concat!(
				"true\neval $'true\\nfunction f$((1+1)) {\\n  print -l -- $funcsour",
				"cetrace\\n}'\nf2"
			),
			"zsh:4\n",
			"",
			0,
		),
		(
			concat!(
				"functions[f]=$'print -l -- $funcsourcetrace $LINENO\\nprint -P %x:",
				"%I:%i'; f; print -r -- \"[${functions_source[f]}]\""
			),
			":0\n1\n:2:2\n[]\n",
			"",
			0,
		),
		(
			concat!(
				"true\nunsetopt evallineno; eval $'\\n\\n\\n\\nf() { print -l -- $f",
				"uncsourcetrace; }'\nf"
			),
			"zsh:2\n",
			"",
			0,
		),
		(
			"f() { print -l -- $funcsourcetrace; }; functions[f]=$functions[f]; eval f",
			":0\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"true\nunsetopt evallineno\neval $'true\\ntrue\\nf() {\\n  print -l",
				" -- $funcsourcetrace\\n  echo $((1/0))\\n}'\n",
				"f; echo st=$?"
			),
			"zsh:3\n",
			"f:2: division by zero\n",
			1,
		),
		(
			concat!(
				"true\nunsetopt evallineno\neval $'true\\ntrue\\nfunction f {\\n  g",
				"() {\\n    print -l -- $funcsourcetrace\\n  }\\n  g\\n}'\n",
				"f"
			),
			"zsh:4\nzsh:3\n",
			"",
			0,
		),
		(
			concat!(
				"functions[f]='print -l -- $funcsourcetrace'; functions[f]=$functio",
				"ns[f]; f; functions=(f $functions[f]); f"
			),
			":0\n:0\n",
			"",
			0,
		),
		// Controls: the same at the join.
		("true\nemulate sh -c $'true\\nf() { print -l -- $funcsourcetrace; }'\nf", "zsh:2\n", "", 0),
		(
			concat!(
				"true\nunsetopt evallineno\neval $'true\\nf() {\\n  echo $((1/0))\\",
				"n}'\nf; echo st=$?"
			),
			"",
			"f:1: division by zero\n",
			1,
		),
		(
			concat!(
				"true\neval $'true\\nf() {\\n  true\\n  echo L:$LINENO\\n  echo $((",
				"1/0))\\n}'\nf; echo st=$?"
			),
			"L:2\n",
			"f:3: division by zero\n",
			1,
		),
	]);
}

/// zsh prompt.c 840-841: `%I` in an eval level decrements `lineno` itself.
#[test]
fn percent_i_lowers_the_line_until_the_next_command() {
	check(&[
		("true\neval 'print -P \"%I\" \"%I\" \"%i\"'", "3 2 -1\n", "", 0),
		("true\neval 'echo ${(%):-%I} ${(%):-%I} $LINENO'", "3 2 -1\n", "", 0),
		("true\neval 'echo ${(%):-%I} $LINENO; echo $LINENO'", "3 0\n1\n", "", 0),
		("true\neval 'x=${(%):-%I}${(%):-%I}; echo $x $LINENO'", "32 1\n", "", 0),
		("true\neval 'echo ${(%):-%I} $((1/0))'", "", "(eval): division by zero\n", 1),
		(
			"true\neval $'true\\ntrue\\nprint -P \"%I\" \"%I\" \"%i\"; echo $LINENO'",
			"5 4 1\n3\n",
			"",
			0,
		),
		(
			"true\neval $'true\\ntrue\\necho ${(%):-%I} $((1/0))'",
			"",
			"(eval):2: division by zero\n",
			1,
		),
		(
			concat!(
				"true\neval $'true\\ntrue\\necho ${(%):-%I}${(%):-%I} $LINENO $(ech",
				"o $LINENO)'"
			),
			"54 1 1\n",
			"",
			0,
		),
		(
			"eval $'true\\ntrue\\necho ${(%):-%I}${(%):-%I} $LINENO $(echo $LINENO)'",
			"43 1 1\n",
			"",
			0,
		),
		("true\neval 'echo ${(%):-%I} $(echo $LINENO) $LINENO'", "3 0 0\n", "", 0),
		("eval 'print -P %I; f() { print -l -- $funcsourcetrace; }; f'", "2\nzsh:2\nzsh:1\n", "", 0),
		("eval 'echo ${(%):-%I}${(%):-%I} $((1/0))'", "", "(eval):-1: division by zero\n", 1),
		(
			"eval 'emulate sh -c '\\''print -P %I:%i; print -P %I:%i; echo $LINENO'\\'''",
			"2:0\n1:-1\n-1\n",
			"",
			0,
		),
		(
			"f() { print -l -- $functrace; }\neval $'true\\ntrue\\nf ${(%):-%I}'",
			"(eval):2\nzsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"eval $'true\\ntrue\\ng() { print -l -- $funcsourcetrace; }; print ",
				"-P %I%I; g'"
			),
			"43\nzsh:4\nzsh:1\n",
			"",
			0,
		),
		(
			"true\neval 'print -P %I%I; () { print -l -- $funcsourcetrace $functrace }'",
			"32\nzsh:3\nzsh:2\n(eval):1\nzsh:2\n",
			"",
			0,
		),
		(
			"true\neval 'print -P %I%I%I; echo $(echo $LINENO; echo ${(%):-%I}) $LINENO'",
			"321\n1 3 1\n",
			"",
			0,
		),
		("eval 'print -P %I%I; for x in ${(%):-%i}; do echo $x; done'", "21\n1\n", "", 0),
		("eval 'print -P %I%I; case ${(%):-%i} in (*) echo $LINENO;; esac'", "21\n1\n", "", 0),
		("eval 'print -P %I; x=${(%):-%i}; echo $x'", "2\n1\n", "", 0),
		("eval 'print -P %I%I; [[ ${(%):-%i} = 1 ]] && echo yes'", "21\nyes\n", "", 0),
		("eval 'print -P %I%I; echo $(( LINENO ))'", "21\n1\n", "", 0),
		("eval 'print -P %I%I; if [[ -n ${(%):-%i} ]]; then echo $LINENO; fi'", "21\n1\n", "", 0),
		("eval 'print -P %I%I; { echo ${(%):-%i} }'", "21\n1\n", "", 0),
		("eval 'print -P %I%I; while ((0)); do :; done; echo ${(%):-%i}'", "21\n1\n", "", 0),
		("eval 'print -P %I%I; local y=${(%):-%i}; echo $y'", "21\n1\n", "", 0),
		("eval 'print -P %I%I; (( ${(%):-%i} + 0 )); echo $?'", "21\n0\n", "", 0),
		(
			"true\neval $'PS4=\"+%I> \"\\nsetopt xtrace\\ntrue a\\necho $LINENO'",
			"4\n",
			"+5> true a\n+6> echo 4\n",
			0,
		),
		("true\neval 'for i in 1 2; do print -P %I:%i; done'", "3:0\n3:0\n", "", 0),
		("true\neval 'print -P %I:%I:%I:%i'", "3:2:1:-2\n", "", 0),
	]);
}

/// `0=` sets `argzero` (params.c 4706): held by the call that named `$0` under
/// `FUNCTION_ARGZERO` until its return, else the shell's; the bottom level's
/// caller is `argzero` at the call. `POSIX_ARGZERO` makes `$0` read-only and
/// the shell's `argv[0]`.
#[test]
fn zero_assignment_names_the_bottom_caller() {
	check(&[
		("0=changed; eval 'print -P %x; print -l -- $functrace'", "changed\nchanged:1\n", "", 0),
		(
			concat!(
				"0=changed; f() { print -l -- $functrace $funcfiletrace; print -P %",
				"x; echo $0 }; f; echo $0"
			),
			"changed:1\nchanged:1\nzsh\nf\nchanged\n",
			"",
			0,
		),
		(
			concat!(
				"0=changed; (print -P %x%N; eval 'print -P %x; print -l -- $funcsta",
				"ck $functrace')"
			),
			"zshzsh\nchanged\n(eval)\nchanged:1\n",
			"",
			0,
		),
		("setopt posixargzero; 0=x; echo st=$?", "", "zsh:1: read-only variable: 0\n", 1),
		("0=x; setopt posixargzero; echo $0; f() { echo $0 }; f", "zsh\nzsh\n", "", 0),
		("setopt nofunctionargzero; f() { 0=y; echo $0 }; f; echo $0", "y\ny\n", "", 0),
		("0=changed; print -P %N; echo ${0} ${(%):-%x}", "zsh\nchanged zsh\n", "", 0),
		("setopt posixargzero; f() { echo $0 }; f; echo $0", "zsh\nzsh\n", "", 0),
		("0=changed; f() { print -l -- $funcfiletrace }; eval f", "changed:1\nchanged:1\n", "", 0),
		("0=changed; echo $(echo $0; print -P %x)", "changed zsh\n", "", 0),
		("f() { 0=inner; echo $0 }; f; echo $0", "inner\nzsh\n", "", 0),
		("f() { 0=inner; g; echo $0 }; g() { echo $0 }; f; echo $0", "g\ninner\nzsh\n", "", 0),
		(". /work/zl/e3.zsh; echo $0", "dotted\nzsh\n", "", 0),
		(
			"setopt nofunctionargzero; f() { 0=y; print -l -- $functrace }; f; echo $0",
			"zsh:1\ny\n",
			"",
			0,
		),
		("eval '0=y; print -l -- $functrace; print -P %x'; echo $0", "zsh:1\nzsh\ny\n", "", 0),
		("f() { (0=sub; echo $0); echo $0 }; f", "sub\nf\n", "", 0),
		("setopt nofunctionargzero; . /work/zl/e3.zsh; echo $0", "dotted\ndotted\n", "", 0),
		("f() { emulate -L sh; 0=x; echo $0 }; f; echo $0", "x\nzsh\n", "", 0),
		("() { 0=anon; echo $0 }; echo $0", "anon\nzsh\n", "", 0),
		// Controls: the same at the join.
		(
			concat!(
				"f() { 0=inner; print -l -- $functrace; g }; g() { print -l -- $fun",
				"ctrace }; f"
			),
			"zsh:1\nf:0\nzsh:1\n",
			"",
			0,
		),
	]);
}

/// An eval level stays on `$funcstack` and the traces (Modules/parameter.c
/// 626-768) in the traps, functions, subshells and command substitutions run
/// under it. A trap action given as text adds no level.
#[test]
fn eval_levels_stay_on_the_stack_in_traps_and_forks() {
	check(&[
		(
			concat!(
				"eval 'print -l -- ${#funcstack} $funcstack / $functrace / $funcfil",
				"etrace / $funcsourcetrace'"
			),
			"1\n(eval)\n/\nzsh:1\n/\nzsh:1\n/\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"f() { eval 'print -l -- ${#funcstack} $funcstack / $functrace / $f",
				"uncfiletrace / $funcsourcetrace'; }; f"
			),
			"2\n(eval)\nf\n/\nf:0\nzsh:1\n/\nzsh:1\nzsh:1\n/\nzsh:1\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  eval 'true\nprint -l -- ${#funcstack} $funcstack / $funct",
				"race / $funcfiletrace / $funcsourcetrace'\n",
				"}\ntrue\nf"
			),
			"2\n(eval)\nf\n/\nf:1\nzsh:6\n/\nzsh:2\nzsh:6\n/\nzsh:2\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"eval 'eval \"print -l -- \\${#funcstack} \\$funcstack / \\$functra",
				"ce / \\$funcfiletrace / \\$funcsourcetrace\"'"
			),
			"2\n(eval)\n(eval)\n/\n(eval):1\nzsh:1\n/\nzsh:1\nzsh:1\n/\nzsh:1\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"f() { eval 'eval \"print -l -- \\${#funcstack} \\$funcstack / \\$f",
				"unctrace / \\$funcfiletrace / \\$funcsourcetrace\"'; }; f"
			),
			concat!(
				"3\n(eval)\n(eval)\nf\n/\n(eval):1\n",
				"f:0\nzsh:1\n/\nzsh:1\nzsh:1\nzsh:1\n",
				"/\nzsh:1\nzsh:1\nzsh:1\n"
			),
			"",
			0,
		),
		(
			concat!(
				"f() { eval 'g'; }; g() { print -l -- ${#funcstack} $funcstack / $f",
				"unctrace / $funcfiletrace / $funcsourcetrace; }; f"
			),
			concat!(
				"3\ng\n(eval)\nf\n/\n(eval):1\nf:0\n",
				"zsh:1\n/\nzsh:1\nzsh:1\nzsh:1\n/\n",
				"zsh:1\nzsh:1\nzsh:1\n"
			),
			"",
			0,
		),
		(
			concat!(
				"trap 'eval \"print -l -- \\${#funcstack} \\$funcstack / \\$functra",
				"ce / \\$funcfiletrace / \\$funcsourcetrace\"' DEBUG; true; trap - ",
				"DEBUG"
			),
			concat!(
				"1\n(eval)\n/\nzsh:1\n/\nzsh:1\n/\n",
				"zsh:1\n1\n(eval)\n/\nzsh:1\n/\nzsh:1\n",
				"/\nzsh:1\n"
			),
			"",
			0,
		),
		(
			concat!(
				"trap 'print -l -- ${#funcstack} $funcstack / $functrace / $funcfil",
				"etrace / $funcsourcetrace' ZERR; f() { eval 'false'; }; f"
			),
			"2\n(eval)\nf\n/\nf:0\nzsh:1\n/\nzsh:1\nzsh:1\n/\nzsh:1\nzsh:1\n",
			"",
			1,
		),
		(
			concat!(
				"trap 'eval \"print -l -- \\${#funcstack} \\$funcstack / \\$functra",
				"ce / \\$funcfiletrace / \\$funcsourcetrace\"' ZERR; f() { eval 'fa",
				"lse'; }; f"
			),
			concat!(
				"3\n(eval)\n(eval)\nf\n/\n(eval):1\n",
				"f:0\nzsh:1\n/\nzsh:1\nzsh:1\nzsh:1\n",
				"/\nzsh:1\nzsh:1\nzsh:1\n"
			),
			"",
			1,
		),
		(
			concat!(
				"TRAPZERR() { print -l -- ${#funcstack} $funcstack / $functrace / $",
				"funcfiletrace / $funcsourcetrace; }; f() { eval 'false'; }; f"
			),
			concat!(
				"3\nTRAPZERR\n(eval)\nf\n/\n(eval):1\n",
				"f:0\nzsh:1\n/\nzsh:1\nzsh:1\nzsh:1\n",
				"/\nzsh:1\nzsh:1\nzsh:1\n"
			),
			"",
			1,
		),
		(
			concat!(
				"trap 'print -l -- ${#funcstack} $funcstack / $functrace / $funcfil",
				"etrace / $funcsourcetrace' USR1; f() { eval 'kill -USR1 $$'; }; f"
			),
			"2\n(eval)\nf\n/\nf:0\nzsh:1\n/\nzsh:1\nzsh:1\n/\nzsh:1\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPUSR1() { print -l -- ${#funcstack} $funcstack / $functrace / $",
				"funcfiletrace / $funcsourcetrace; }; f() { eval 'kill -USR1 $$'; }",
				"; f"
			),
			concat!(
				"3\nTRAPUSR1\n(eval)\nf\n/\n(eval):1\n",
				"f:0\nzsh:1\n/\nzsh:1\nzsh:1\nzsh:1\n",
				"/\nzsh:1\nzsh:1\nzsh:1\n"
			),
			"",
			0,
		),
		(
			concat!(
				"f() { eval '(eval \"print -l -- \\${#funcstack} \\$funcstack / \\$",
				"functrace / \\$funcfiletrace / \\$funcsourcetrace\")'; }; f"
			),
			concat!(
				"3\n(eval)\n(eval)\nf\n/\n(eval):1\n",
				"f:0\nzsh:1\n/\nzsh:1\nzsh:1\nzsh:1\n",
				"/\nzsh:1\nzsh:1\nzsh:1\n"
			),
			"",
			0,
		),
		(
			concat!(
				"f() { eval 'echo \"$(eval \"print -l -- \\${#funcstack} \\$funcsta",
				"ck / \\$functrace / \\$funcfiletrace / \\$funcsourcetrace\")\"'; }",
				"; f"
			),
			concat!(
				"3\n(eval)\n(eval)\nf\n/\n(eval):1\n",
				"f:0\nzsh:1\n/\nzsh:1\nzsh:1\nzsh:1\n",
				"/\nzsh:1\nzsh:1\nzsh:1\n"
			),
			"",
			0,
		),
		(
			concat!(
				"trap 'print -l -- ${#funcstack} $funcstack / $functrace / $funcfil",
				"etrace / $funcsourcetrace' ZERR; eval 'false'"
			),
			"1\n(eval)\n/\nzsh:1\n/\nzsh:1\n/\nzsh:1\n",
			"",
			1,
		),
		(
			concat!(
				"f() { eval 'false'; }; trap 'print -l -- ${#funcstack} $funcstack ",
				"/ $functrace / $funcfiletrace / $funcsourcetrace' ZERR; f"
			),
			"2\n(eval)\nf\n/\nf:0\nzsh:1\n/\nzsh:1\nzsh:1\n/\nzsh:1\nzsh:1\n",
			"",
			1,
		),
		// Controls: the same at the join.
		(
			concat!(
				"trap 'print -l -- ${#funcstack} $funcstack / $functrace / $funcfil",
				"etrace / $funcsourcetrace' DEBUG; true; trap - DEBUG"
			),
			"0\n/\n/\n/\n0\n/\n/\n/\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -l -- ${#funcstack} $funcstack / $functrace / $funcfil",
				"etrace / $funcsourcetrace' EXIT; f() { eval 'exit 0'; }; f"
			),
			"0\n/\n/\n/\n",
			"",
			0,
		),
		(
			concat!(
				"f() { trap 'print -l -- ${#funcstack} $funcstack / $functrace / $f",
				"uncfiletrace / $funcsourcetrace' EXIT; eval 'true'; }; f"
			),
			"0\n/\n/\n/\n",
			"",
			0,
		),
		(
			concat!(
				"unsetopt evallineno; f() { eval 'print -l -- ${#funcstack} $funcst",
				"ack / $functrace / $funcfiletrace / $funcsourcetrace'; }; f"
			),
			"1\nf\n/\nzsh:1\n/\nzsh:1\n/\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"f() { emulate sh -c 'print -l -- ${#funcstack} $funcstack / $funct",
				"race / $funcfiletrace / $funcsourcetrace'; }; f"
			),
			"1\nf\n/\nzsh:1\n/\nzsh:1\n/\nzsh:1\n",
			"",
			0,
		),
	]);
}

/// A `TRAPNAL` function's call (signals.c 1373) records the `lineno` the trap
/// interrupted: `$functrace`, `$funcfiletrace` and `%I` in it.
#[test]
fn a_trap_function_records_the_interrupted_line() {
	check(&[
		(
			concat!(
				"TRAPUSR1() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\ntrue\nkill -USR1 $$"
			),
			"zsh:3\n/\nzsh:3\n/\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPUSR1() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\nf() {\n  true\n  kill -USR1 $$\n",
				"}\ntrue\nf"
			),
			"f:2\nzsh:7\n/\nzsh:4\nzsh:7\n/\nzsh:1\nzsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPUSR1() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\ntrue\neval 'true\nkill -USR1 $$'"
			),
			"(eval):2\nzsh:3\n/\nzsh:4\nzsh:3\n/\nzsh:1\nzsh:3\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPUSR1() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\nunsetopt evallineno\ntrue\n",
				"eval 'true\nkill -USR1 $$'"
			),
			"zsh:4\n/\nzsh:4\n/\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPZERR() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\ntrue\nfalse"
			),
			"zsh:3\n/\nzsh:3\n/\nzsh:1\n",
			"",
			1,
		),
		(
			concat!(
				"TRAPZERR() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\nf() {\n  true\n  false\n",
				"}\ntrue\nf"
			),
			"f:2\nzsh:7\n/\nzsh:4\nzsh:7\n/\nzsh:1\nzsh:2\n",
			"",
			1,
		),
		(
			concat!(
				"TRAPZERR() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\ntrue\neval 'true\nfalse'"
			),
			"(eval):2\nzsh:3\n/\nzsh:4\nzsh:3\n/\nzsh:1\nzsh:3\n",
			"",
			1,
		),
		(
			concat!(
				"TRAPDEBUG() { print -l -- $functrace / $funcfiletrace / $funcsourc",
				"etrace; }\ntrue\nunfunction TRAPDEBUG"
			),
			"zsh:2\n/\nzsh:2\n/\nzsh:1\nzsh:3\n/\nzsh:3\n/\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPEXIT() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\ntrue\nexit 0"
			),
			"zsh:3\n/\nzsh:3\n/\nzsh:1\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  TRAPEXIT() { print -l -- $functrace / $funcfiletrace / $f",
				"uncsourcetrace; }\n  true\n}\ntrue\n",
				"f"
			),
			"zsh:6\n/\nzsh:6\n/\nzsh:2\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPUSR1() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\ntrue\neval 'true\neval \"true\n",
				"kill -USR1 \\$\\$\"'"
			),
			"(eval):2\n(eval):2\nzsh:3\n/\nzsh:5\nzsh:4\nzsh:3\n/\nzsh:1\nzsh:4\nzsh:3\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPUSR1() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\ntrue\neval 'print -P %I%I >/dev/null; kill -USR1 $$'"
			),
			"(eval):1\nzsh:3\n/\nzsh:3\nzsh:3\n/\nzsh:1\nzsh:3\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -l -- $functrace / $funcfiletrace / $funcsourcetrace' ",
				"USR1\ntrue\neval 'true\nkill -USR1 $$'"
			),
			"zsh:3\n/\nzsh:3\n/\nzsh:3\n",
			"",
			0,
		),
		(
			concat!(
				"TRAPZERR() { print -l -- $functrace / $funcfiletrace / $funcsource",
				"trace; }\nf() {\n  true\n  eval 'true\n",
				"false'\n}\ntrue\nf"
			),
			"(eval):2\nf:2\nzsh:8\n/\nzsh:5\nzsh:4\nzsh:8\n/\nzsh:1\nzsh:4\nzsh:2\n",
			"",
			1,
		),
		(
			concat!(
				"trap 'g' USR1\ng() { print -l -- $functrace / $funcfiletrace }\n",
				"f() {\n  kill -USR1 $$\n}\ntrue\n",
				"f"
			),
			"f:1\nzsh:7\n/\nzsh:4\nzsh:7\n",
			"",
			0,
		),
		("TRAPEXIT() { print -l -- $functrace; }\ntrue\ntrue", "zsh:1\n", "", 0),
		(
			"TRAPEXIT() { print -l -- $functrace $funcfiletrace; }\ntrue\nexit",
			"zsh:3\nzsh:3\n",
			"",
			0,
		),
		(
			"TRAPEXIT() { print -l -- $functrace; }\ntrue\n\n(true; exit 2)\necho st:$?",
			"st:2\nzsh:1\n",
			"",
			0,
		),
		// Controls: the same at the join.
		("f() { print -l -- $functrace / $funcfiletrace }\ntrue\nf", "zsh:3\n/\nzsh:3\n", "", 0),
		(
			concat!(
				"trap 'print -l -- $functrace / $funcfiletrace' USR1\n",
				"f() {\n  true\n  kill -USR1 $$\n}\n",
				"true\nf"
			),
			"zsh:7\n/\nzsh:7\n",
			"",
			0,
		),
	]);
}

/// A trap action given as text runs on the line it interrupted (zsh
/// `IN_EVAL_TRAP`, zsh.h 2981; exec.c 1250, 1346, 1946): `$LINENO`, `%i` and
/// `%I` there, and in the evals, subshells and command substitutions it runs.
/// A DEBUG trap runs on the line of the list it comes before or after (exec.c
/// 1371-1388, 1530-1543).
/// After a pipeline whose last stage is a compound command, that stage's line:
/// its lists put back the `lineno` they began with (exec.c 1324, 1593).
/// So does the list of an eval or a `.` file that such a stage runs, also when
/// an error abandons it.
#[test]
fn a_trap_action_holds_the_interrupted_line() {
	check(&[
		(
			"trap 'echo a:$LINENO\necho b:$LINENO' USR1\ntrue\ntrue\nkill -USR1 $$",
			"a:5\nb:5\n",
			"",
			0,
		),
		(
			"trap 'echo a:$LINENO\necho b:$LINENO' DEBUG\ntrue\ntrap - DEBUG",
			"a:3\nb:3\na:4\nb:4\n",
			"",
			0,
		),
		("trap 'echo a:$LINENO\necho b:$LINENO' ZERR\ntrue\nfalse", "a:4\nb:4\n", "", 1),
		("trap 'echo a:$LINENO\necho b:$LINENO' EXIT\ntrue\nexit 0", "a:4\nb:4\n", "", 0),
		("trap 'true\nprint -P %N:%i:%I' USR1\ntrue\nkill -USR1 $$", "zsh:4:4\n", "", 0),
		(
			concat!(
				"f() {\n  trap 'echo a:$LINENO\necho b:$LINENO' USR1\n",
				"  true\n  kill -USR1 $$\n}\ntrue\n",
				"f"
			),
			"a:4\nb:4\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'f' USR1\nf() {\n  echo a:$LINENO\n",
				"  print -l -- $functrace\n}\ntrue\n",
				"true\nkill -USR1 $$"
			),
			"a:1\nzsh:8\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'echo a:$LINENO; (echo s:$LINENO); echo c:$(echo $LINENO)' US",
				"R1\ntrue\nkill -USR1 $$"
			),
			"a:3\ns:3\nc:3\n",
			"",
			0,
		),
		(
			"trap 'true\necho a:$LINENO' USR1\nf() {\n  true\n  kill -USR1 $$\n}\ntrue\nf",
			"a:2\n",
			"",
			0,
		),
		(
			"trap 'true\necho $((1/0))' USR1\ntrue\nkill -USR1 $$\necho after",
			"after\n",
			"zsh:4: division by zero\n",
			0,
		),
		("trap $'echo a\\nprint $LINENO' USR1; kill -USR1 $$", "a\n1\n", "", 0),
		("trap $'echo d\\nprint L$LINENO' DEBUG; true; trap - DEBUG", "d\nL1\nd\nL1\n", "", 0),
		(
			concat!(
				"trap 'print -r -- \"signal:$LINENO\"' USR1\n",
				"{\n  :\n  (kill -USR1 $$)\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"signal:4\nafter:5\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  :\n  kill -USR1 $$\n}\ntrap '(print -P \"sub:%i:%I\"); pr",
				"int -r -- \"cmd:$(print -P %i:%I)\"; print -P \"own:%i:%I\"' USR1",
				"\n:\nf"
			),
			"sub:2:2\ncmd:2:2\nown:2:2\n",
			"",
			0,
		),
		(
			concat!(
				"trap '(eval \"print -r -- eval:\\$LINENO\"); print -r -- after:$LI",
				"NENO' USR1\n:\n:\nkill -USR1 $$"
			),
			"eval:4\nafter:4\n",
			"",
			0,
		),
		(
			concat!(
				"g() {\n  print -r -- \"body:$LINENO call:$functrace[1]\"\n",
				"}\ntrap 'eval \"(g)\"' USR1\n:\n:\n",
				"kill -USR1 $$"
			),
			"body:1 call:(eval):7\n",
			"",
			0,
		),
		(
			concat!(
				"unsetopt debugbeforecmd\ntrap 'print -r -- \"D:$LINENO\"' DEBUG\n",
				"true &&\n  true\ntrap - DEBUG"
			),
			"D:2\nD:4\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"D:$LINENO\"' DEBUG\neval 'print -P \"%I%I\"\ntrue'",
			"D:2\nD:1\n32\nD:2\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"{\n  :\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    {\n      :\n    }\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:5\nafter:8\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() { :; }\n{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    f\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:5\nafter:6\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() {\n  :\n}\n(/bin/sleep .1; kill -USR1 $$) |\n",
				"  f\nprint -r -- \"after:$LINENO\""
			),
			"sig:6\nafter:7\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() {\n  :\n}\n{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    f\n}\nprint -r -- \"after:$LINENO\""
			),
			"sig:7\nafter:9\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    :\n}\nprint -r -- \"after:$LINENO\""
			),
			"sig:4\nafter:6\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() { :; }\n{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    eval 'f'\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:5\nafter:6\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() { :; }\n{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    . /work/zl/h5b.zsh\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:5\nafter:6\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() { :; }\n{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    . /work/zl/h5c.zsh\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:5\nafter:6\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() { :; }\n{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    eval 'eval f'\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:5\nafter:6\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"f() { :; }\n{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    eval ':'\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:5\nafter:6\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    eval ': $((1/0))'\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:4\nafter:5\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    eval ': $((1/1))'\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:4\nafter:5\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"sig:$LINENO\"' USR1\n",
				"{\n  (/bin/sleep .1; kill -USR1 $$) |\n",
				"    . /work/zl/h5h.zsh\n  print -r -- \"after:$LINENO\"\n",
				"}"
			),
			"sig:4\nafter:5\n",
			"/work/zl/h5h.zsh:1: division by zero\n",
			0,
		),
		// Controls: the same at the join.
		(
			"TRAPUSR1() {\n  echo a:$LINENO\n  echo b:$LINENO\n}\ntrue\nkill -USR1 $$",
			"a:1\nb:2\n",
			"",
			0,
		),
		("trap $'echo a\\n\\nprint $LINENO' USR1\n\nkill -USR1 $$", "a\n3\n", "", 0),
		(
			concat!(
				"unsetopt debugbeforecmd\ntrap 'print -r -- \"D:$LINENO\"' DEBUG\n",
				"true ||\n  true\ntrap - DEBUG"
			),
			"D:2\nD:3\n",
			"",
			0,
		),
	]);
}

/// A function defined in a trap action given as text records the line the
/// trap interrupted (exec.c 5292-5296): `$funcsourcetrace` in it.
#[test]
fn a_function_defined_in_a_trap_action_records_the_interrupted_line() {
	check(&[
		(
			concat!(
				"trap 'f() { print -l -- $funcsourcetrace; print f:$LINENO; }; f' U",
				"SR1\ntrue\ntrue\nkill -USR1 $$"
			),
			"zsh:4\nf:0\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'echo a\nf() {\nprint -l -- $funcsourcetrace\n",
				"print f:$LINENO\n}\nf' USR1\ntrue\n",
				"kill -USR1 $$"
			),
			"a\nzsh:8\nf:2\n",
			"",
			0,
		),
		(
			concat!(
				"h() {\n  trap 'f() { print -l -- $funcsourcetrace $functrace; }; f",
				"' USR1\n  true\n  kill -USR1 $$\n",
				"}\n\nh"
			),
			"zsh:4\nzsh:1\nh:3\nzsh:7\n",
			"",
			0,
		),
		(
			"h() { trap 'f() { print -l -- $funcsourcetrace; }; f' EXIT; true; }\n\nh",
			"zsh:3\n",
			"",
			0,
		),
		("trap 'f() { print -l -- $funcsourcetrace; }' USR1\n\nkill -USR1 $$\nf", "zsh:3\n", "", 0),
		(
			concat!(
				"trap 'function f { print -l -- $funcsourcetrace; }; f' USR1\n",
				"\n\nkill -USR1 $$"
			),
			"zsh:4\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'eval \"f() { print -l -- \\$funcsourcetrace; }\"; f' USR1\n",
				"\nkill -USR1 $$"
			),
			"zsh:6\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(
			"trap 'g() { print -l -- $funcsourcetrace; }; g; trap - DEBUG' DEBUG\ntrue",
			"zsh:2\n",
			"",
			0,
		),
		("trap 'f() { print -l -- $funcsourcetrace; }; f' ZERR\n\nfalse", "zsh:3\n", "", 1),
		("trap 'f() { print -l -- $funcsourcetrace; }; f' EXIT\ntrue\ntrue", "zsh:1\n", "", 0),
		(
			"trap 'f() { echo ${x?oops}; }; f' USR1\n\nkill -USR1 $$\necho after",
			"",
			"f: x: oops\n",
			1,
		),
		("f() { print -l -- $funcsourcetrace; }\ntrap 'f' USR1\n\nkill -USR1 $$", "zsh:1\n", "", 0),
	]);
}

/// The EXIT trap of the shell or a subshell runs on the line where it began to
/// end (exec.c 1566-1568, 1597-1600; builtin.c 5886): an `exit`, a `set -e`
/// stop, a subshell's start line; a function's EXIT trap runs on its call's
/// line.
/// A subshell that a `break` or `continue` of its parent's loop ends holds its
/// start line too.
#[test]
fn the_exit_trap_holds_the_line_the_shell_began_to_end_on() {
	check(&[
		("(trap 'echo a:$LINENO' EXIT\n\nexit 2)\necho st:$?", "a:3\nst:2\n", "", 0),
		("trap 'echo a:$LINENO' EXIT\ntrue\n\nexit", "a:4\n", "", 0),
		("trap 'echo a:$LINENO' EXIT\nf() {\n  true\n  exit 3\n}\nf", "a:6\n", "", 3),
		("f() { trap 'echo a:$LINENO' EXIT; true; }\n\n\nf\necho m:$LINENO", "a:4\nm:5\n", "", 0),
		("set -e\ntrap 'echo a:$LINENO' EXIT\ntrue\n\nfalse\necho no", "a:5\n", "", 1),
		("trap 'echo a:$LINENO' EXIT\ntrue\n\neval 'true\nexit 5'", "a:2\n", "", 5),
		("true\n(\n  trap 'echo a:$LINENO' EXIT\n  true\n)", "a:2\n", "", 0),
		("f() {\n  (trap 'echo a:$LINENO' EXIT; true)\n}\n\nf", "a:1\n", "", 0),
		("true\nx=$(trap 'echo a:$LINENO >&2' EXIT\ntrue)\n", "", "a:2\n", 0),
		("true\n\n(trap 'echo a:$LINENO' EXIT; exit 1)\necho st:$?", "a:3\nst:1\n", "", 0),
		("true\ntrap 'echo a:$LINENO\necho b:$LINENO' EXIT\n\ntrue", "a:1\nb:1\n", "", 0),
		("trap 'echo a:$LINENO' EXIT\neval 'true\n\nexit'", "a:3\n", "", 0),
		("trap 'echo a:$LINENO' EXIT\nunsetopt evallineno\n\neval 'true\n\nexit'", "a:4\n", "", 0),
		(
			concat!(
				"true\n{ trap 'echo a:$LINENO' EXIT\n",
				"\ntrue\n} | while IFS= read -r l; do print -r -- \"$l\"; done"
			),
			"a:2\n",
			"",
			0,
		),
		("true\n\nx=$(trap 'echo a:$LINENO >&2' EXIT; exit 2)\necho st:$?", "st:2\n", "a:3\n", 0),
		("f() {\n  true\n  (trap 'echo a:$LINENO' EXIT\n  exit 4)\n}\n\nf", "a:3\n", "", 4),
		(
			concat!(
				"trap 'f() { print -l -- $funcsourcetrace; }; f; echo a:$LINENO' EX",
				"IT\ntrue\n\nexit"
			),
			"zsh:4\na:4\n",
			"",
			0,
		),
		(
			concat!(
				"f() {\n  trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"  :\n  false\n}\n:\nx=$(set -e; f)\n",
				"print -r -- \"$x\""
			),
			"exit:3\n",
			"",
			0,
		),
		(
			"set -e\ntrap 'print -r -- \"exit:$LINENO\"' EXIT\n{\n  :\n  (false)\n}\n:",
			"exit:5\n",
			"",
			1,
		),
		(
			concat!(
				"f() {\n  if (( $1 )); then\n    f 0\n",
				"  else\n    trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"    true\n    return 0\n  fi\n}\n",
				"f 1"
			),
			"exit:2\n",
			"",
			0,
		),
		(
			concat!(
				"for i in x; do\n  :\n  (\n    trap 'print -r -- \"exit:$LINENO\"' ",
				"EXIT\n    break\n  )\n  print after\n",
				"done"
			),
			"exit:3\nafter\n",
			"",
			0,
		),
		(
			concat!(
				"for i in x; do\n  :\n  (\n    trap 'print -r -- \"exit:$LINENO\"' ",
				"EXIT\n    continue\n  )\n  print after\n",
				"done"
			),
			"exit:3\nafter\n",
			"",
			0,
		),
		// Controls: the same at the join.
		("trap 'echo a:$LINENO' EXIT\ntrue\ntrue", "a:1\n", "", 0),
		("trap 'echo a:$LINENO' EXIT\n\n\nf() { true; }\nf", "a:1\n", "", 0),
		("(trap 'echo a:$LINENO' EXIT\ntrue\n\ntrue)\necho st:$?", "a:1\nst:0\n", "", 0),
		("trap 'echo a:$LINENO' EXIT\ntrue\n\nfalse", "a:1\n", "", 1),
		("trap 'echo a:$LINENO' EXIT\ntrue\n\n: $(exit 4)\necho m:$LINENO", "m:5\na:1\n", "", 0),
		(
			concat!(
				"(trap 'echo a:$LINENO' EXIT\ntrue\n",
				"\ntrue) | while IFS= read -r l; do print -r -- \"$l\"; done"
			),
			"a:1\n",
			"",
			0,
		),
	]);
}

/// zsh passes `exiting` to the last command of a `-c` string or a subshell
/// (exec.c 1444, 4240), and on into the body of a last `{ }`, `if`, `case`,
/// `always` or the last pass of a `for` (exec.c 3957-3959; loop.c 175, 582,
/// 681, 774): the EXIT trap runs at the end of that body, on its line (exec.c
/// 1597). Not after a `!`, a `while` or a `break`, nor when a command follows.
/// A trailing comment leaves the last command last. An `if` branch with no
/// command runs its empty list so too (loop.c 582); an empty `{ }`, `for` body
/// or `case` arm does not. A pipeline stage before the last and a background
/// job run their command so in their own process (exec.c 1946), and so does a
/// nested `zsh -c`.
/// A `;` after the last command is no command: zsh's parser skips it, and a
/// `;;` there is a parse error. A `!` stops the passing at any depth, also in
/// the body of a background job.
/// A DEBUG trap that runs in a list takes its `exiting` (`exiting = donetrap`,
/// exec.c 1383, 1538): before each list under `DEBUG_BEFORE_CMD`, after each
/// item without it, an ignored trap too; the EXIT trap then holds the line
/// where the shell ends.
/// A subshell, a pipeline stage or a job in its own process, or a command
/// substitution, then runs no EXIT trap as its code ends. The list stays
/// without `exiting` once the trap is gone; a DEBUG trap that ran only in
/// a body inside the list takes nothing from it.
#[test]
fn a_last_compound_command_passes_exiting_into_its_body() {
	check(&[
		("trap 'echo a:$LINENO' EXIT\nfor i in 1 2; do\n  true\ndone", "a:2\n", "", 0),
		("trap 'echo a:$LINENO' EXIT\necho x | {\n  read y\n}\n", "a:2\n", "", 0),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nfor i in x; do\n  :\ndone", "exit:3\n", "", 0),
		(
			concat!(
				":\nx=$(trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				":\nfor i in x; do\n  :\ndone)\nprint -r -- \"$x\""
			),
			"exit:4\n",
			"",
			0,
		),
		(
			concat!(
				":\n(trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				":\n:\nfor i in x; do\n  :\ndone)"
			),
			"exit:5\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				":\nif true; then\n  :\n  {\n    :\n",
				"  }\nfi"
			),
			"exit:5\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\ncase x in\n  x) : ;;\nesac",
			"exit:3\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n} always {\n  :\n}",
			"exit:3\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nfor i in x; do\n  :\ndone\n\n",
			"exit:3\n",
			"",
			0,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\ntrue && {\n  :\n}", "exit:3\n", "", 0),
		(
			"f() { :; }\ntrap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n  f\n}",
			"exit:4\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n# final comment",
			"exit:3\n",
			"",
			0,
		),
		(
			concat!(
				":\nx=$(trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"{\n :\n}\n# final comment\n)\nprint -r -- \"$x\""
			),
			"exit:3\n",
			"",
			0,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nif true; then fi", "exit:3\n", "", 0),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nif false; then :; else fi", "exit:3\n", "", 0),
		(
			concat!(
				"{\n  trap 'print -r -- \"left:$LINENO\"' EXIT\n",
				"  {\n    :\n  }\n} | while IFS= read -r l; do print -r -- \"$l\"; ",
				"done"
			),
			"left:3\n",
			"",
			0,
		),
		(
			"{\n  trap 'print -r -- \"left:$LINENO\"' EXIT\n  {\n    :\n  }\n} &\nwait",
			"left:3\n",
			"",
			0,
		),
		(
			concat!(
				": | {\n  trap 'print -r -- \"left:$LINENO\"' EXIT\n",
				"  {\n    :\n  }\n} &\nwait"
			),
			"left:3\n",
			"",
			0,
		),
		(
			"zsh -f -c 'trap '\\''print -r -- \"exit:$LINENO\"'\\'' EXIT\n:\n{\n  :\n}'",
			"exit:3\n",
			"",
			0,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n\\\n", "exit:3\n", "", 0),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n  \\\n\n", "exit:3\n", "", 0),
		(
			"! {\n  trap 'print -r -- \"bg:$LINENO\"' EXIT\n  {\n    :\n  }\n} &\nwait",
			"bg:3\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n: | {\n  trap 'print -r -- \"bg:$LINENO\"' EXIT\n",
				"  {\n    :\n  }\n}\n:"
			),
			"bg:4\n",
			"",
			0,
		),
		(
			concat!(
				"! {\n  trap 'print -r -- \"bg:$LINENO\"' EXIT\n",
				"  {\n    :\n  }\n} | while IFS= read -r l; do print -r -- \"$l\"; ",
				"done\n:"
			),
			"bg:3\n",
			"",
			0,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n;", "exit:3\n", "", 0),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n; # trailing comment",
			"exit:3\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n;;",
			"",
			"zsh:6: parse error near `;;'\n",
			1,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n;\\\n;", "exit:3\n", "", 0),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n; ;\n;", "exit:3\n", "", 0),
		(
			concat!(
				"{\n  :\n  : | {\n    trap 'print -r -- \"bg:$LINENO\"' EXIT\n",
				"    {\n      :\n    }\n  }\n} &\n",
				"wait"
			),
			"bg:5\n",
			"",
			0,
		),
		("trap 'print e:$LINENO' EXIT\ntrap : DEBUG\nif true; then\n  :\nfi", "e:1\n", "", 0),
		(
			concat!(
				"trap 'print e:$LINENO' EXIT\n{\n  if true; then\n",
				"    trap : DEBUG\n    :\n  fi\n}"
			),
			"e:2\n",
			"",
			0,
		),
		("( trap 'print e:$LINENO' EXIT\ntrap : DEBUG\nif true; then\n  :\nfi\n)", "", "", 0),
		(
			concat!(
				"{ trap 'print -u2 e:$LINENO' EXIT\n",
				"trap : DEBUG\nif true; then\n  :\n",
				"fi; } | :"
			),
			"",
			"",
			0,
		),
		(
			concat!(
				"x=$(trap 'print e:$LINENO' EXIT\n",
				"trap : DEBUG\nif true; then\n  :\n",
				"fi); print -r -- $x"
			),
			"\n",
			"",
			0,
		),
		("( trap 'print e:$LINENO' EXIT; trap : DEBUG; if true; then :; fi )", "", "", 0),
		("( trap 'print e' EXIT; trap 'trap - DEBUG' DEBUG; : )", "", "", 0),
		(
			"x=$(trap 'print e' EXIT; trap 'trap - DEBUG' DEBUG; :); print -r -- \"[$x]\"",
			"[]\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print e:$LINENO' EXIT\n",
				"{ trap : DEBUG; :; trap - DEBUG; }\n",
				"if true; then\n  :\nfi"
			),
			"e:4\n",
			"",
			0,
		),
		("unsetopt debugbeforecmd; (trap 'print e' EXIT; trap : DEBUG)", "", "", 0),
		("(trap 'print e:$?' EXIT; trap : DEBUG; false); print st:$?", "st:1\n", "", 0),
		("(trap 'print e' EXIT; trap : DEBUG; :)", "", "", 0),
		(
			concat!(
				"unsetopt debugbeforecmd; v=$(trap 'print e' EXIT; trap : DEBUG); p",
				"rint -r -- \"[$v]\""
			),
			"[]\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nfor i in x; do\n  :\ndone\n:",
			"exit:1\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nfor i in 1 2; do\n  break\ndone",
			"exit:1\n",
			"",
			0,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nif false; then\n  :\nfi", "exit:1\n", "", 0),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n! {\n  :\n}", "exit:1\n", "", 1),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nwhile true; do\n  break\ndone",
			"exit:1\n",
			"",
			0,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{ }", "exit:1\n", "", 0),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\nfor i in x; do done", "exit:1\n", "", 0),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\ncase x in\n  x) ;;\nesac", "exit:1\n", "", 0),
		(
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n\r\n",
			"exit:1\n",
			"zsh:6: command not found: ^M\n",
			127,
		),
		(
			"{\n  trap 'print -r -- \"bg:$LINENO\"' EXIT\n  {\n    :\n  }\n} && : &\nwait",
			"bg:1\n",
			"",
			0,
		),
		("trap 'print -r -- \"exit:$LINENO\"' EXIT\n:\n{\n  :\n}\n;:", "exit:1\n", "", 0),
		(
			concat!(
				"{\n  :\n  ! : | {\n    trap 'print -r -- \"bg:$LINENO\"' EXIT\n",
				"    {\n      :\n    }\n  }\n} &\n",
				"wait"
			),
			"bg:1\n",
			"",
			0,
		),
		(
			concat!(
				"unsetopt debugbeforecmd\ntrap 'print e:$LINENO' EXIT\n",
				"trap : DEBUG\nif true; then\n  :\n",
				"fi"
			),
			"e:1\n",
			"",
			0,
		),
		("trap 'print e:$LINENO' EXIT\nif true; then\n  trap : DEBUG\n  :\nfi", "e:1\n", "", 0),
		(
			concat!(
				"unsetopt debugbeforecmd\ntrap 'print e:$LINENO' EXIT\n",
				"if true; then\n  trap : DEBUG\nfi"
			),
			"e:1\n",
			"",
			0,
		),
		("trap 'print e:$LINENO' EXIT\ntrap '' DEBUG\nif true; then\n  :\nfi", "e:1\n", "", 0),
		(
			concat!(
				"trap 'print e:$LINENO' EXIT\ntrap 'trap - DEBUG' DEBUG\n",
				"if true; then\n  :\nfi"
			),
			"e:1\n",
			"",
			0,
		),
		(
			concat!(
				"trap 'print e:$LINENO' EXIT\ntrap : DEBUG\n",
				"trap - DEBUG\nif true; then\n  :\n",
				"fi"
			),
			"e:1\n",
			"",
			0,
		),
		("( { trap : DEBUG; :; trap - DEBUG; }; trap 'print e' EXIT; : )", "e\n", "", 0),
		("(trap 'print e' EXIT; trap : DEBUG)", "e\n", "", 0),
		("v=$(trap 'print e' EXIT; trap : DEBUG); print -r -- \"[$v]\"", "[e]\n", "", 0),
		("{ trap 'print -u2 e' EXIT; trap : DEBUG; } | :", "", "e\n", 0),
		("{ trap 'print e' EXIT; trap : DEBUG; } & wait", "e\n", "", 0),
		(
			concat!(
				"emulate sh; : | { trap 'print e' EXIT; setopt debugbeforecmd; trap",
				" : DEBUG; }; print after"
			),
			"e\nafter\n",
			"",
			0,
		),
		("(trap 'print e' EXIT; trap '' DEBUG)", "e\n", "", 0),
		("(trap 'print e' EXIT; if true; then trap : DEBUG; fi)", "e\n", "", 0),
		("v=$(trap 'print e' EXIT; { trap : DEBUG; }); print -r -- \"[$v]\"", "[e]\n", "", 0),
	]);
}

/// Under sh emulation zsh forks the last stage of a pipeline too, unless the
/// pipeline gets `last1` (exec.c 2910: `last1 == 2`): as the last command of a
/// `-c` string, also at the end of an and-or list or a `{ }` that ends it, but
/// not after a `!`, before another command or in a function. Then the stage
/// runs in the shell: what it sets stays, and the EXIT trap runs on its line.
/// zsh emulation runs the last stage in the shell always. The emulation in
/// force when the pipeline runs decides, also where the script changes it.
/// A pipeline inside the forked stage gets `last1` only where it ends the
/// stage. Where such a stage runs a list with `exiting` (an empty `if` branch
/// too), the EXIT trap runs as that list ends, with its redirections and the
/// stage's stdin, and then no more: its action runs with the trap set, and that
/// trap and any trap the action sets are gone as the action ends, before a
/// DEBUG trap run after the command (`unsetopt debugbeforecmd`). A DEBUG trap
/// that runs in such a list first takes its `exiting`: the trap runs where the
/// shell ends, with the shell's stdin. An error that ends the list removes
/// it unrun. An `exit` or `set -e` in the stage runs it where the shell is,
/// with the trap set, also after `emulate zsh` in the stage. A stage that
/// runs no such list, or a function, leaves it to the shell's end.
#[test]
fn a_pipelines_last_stage_forks_under_sh_emulation_unless_the_shell_ends_there() {
	check(&[
		(
			concat!(
				"emulate sh\nn=parent\ntrap 'print -r -- \"exit:$LINENO:$n\"' EXIT",
				"\n:\n: |\n  {\n    n=tail\n  }"
			),
			"exit:6:tail\n",
			"",
			0,
		),
		(
			"emulate sh\nn=parent\ntrap 'print -r -- \"exit:$n\"' EXIT\n: | n=tail",
			"exit:tail\n",
			"",
			0,
		),
		(
			"emulate sh\nn=parent\ntrap 'print -r -- \"exit:$n\"' EXIT\n: && : | n=tail",
			"exit:tail\n",
			"",
			0,
		),
		(
			"emulate sh\nn=parent\ntrap 'print -r -- \"exit:$n\"' EXIT\n{ : | n=tail; }",
			"exit:tail\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"{\n  emulate zsh\n  : |\n    {\n      :\n",
				"    }\n}"
			),
			"exit:6\n",
			"",
			0,
		),
		(
			concat!(
				"emulate zsh\ntrap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"{\n  emulate zsh\n  : |\n    {\n      :\n",
				"    }\n}"
			),
			"exit:6\n",
			"",
			0,
		),
		(
			concat!(
				"{\n  emulate sh\n  : |\n    {\n      trap 'print -r -- \"in:$LINEN",
				"O\"' EXIT\n      {\n        :\n      }\n",
				"    }\n  :\n}"
			),
			"in:6\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n(\n  emulate zsh\n  : |\n",
				"    {\n      trap 'print -r -- \"in:$LINENO\"' EXIT\n",
				"      {\n        :\n      }\n    }\n",
				"  :\n)"
			),
			"in:2\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n(\n  : |\n    {\n      trap 'print -r -- \"in:$LINENO",
				"\"' EXIT\n      {\n        :\n      }\n",
				"    }\n  :\n)"
			),
			"in:6\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh; : | {\n  emulate zsh\n",
				"  trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"  : | { :; }\n}; :"
			),
			"exit:4\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"print -r -- pipe | { :; }"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe |\n  {\n    trap 'read -r n; print -r -- \"exit:$",
				"n:$LINENO\"' EXIT\n    :\n  }"
			),
			"exit:pipe:4\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nf() { trap 'read -r n; print -r -- \"ex",
				"it:$n\"' EXIT; }\nprint -r -- pipe | f"
			),
			"exit:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | if trap 'read -r n; ",
				"print -r -- \"exit:$n\"' EXIT; false; then :; fi"
			),
			"exit:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"} <<< other"
			),
			"exit:other\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"} >&2"
			),
			"",
			"exit:pipe\n",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' ",
				"EXIT\n  : $((1/0))\n}"
			),
			"",
			"zsh:5: division by zero\n",
			1,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"  { :; } >&2\n}"
			),
			"",
			"exit:pipe\n",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"  while :; do : $((1/0)); done\n}"
			),
			"",
			"zsh:5: division by zero\n",
			1,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\ntrap 'read -r n; print -r -- \"exit:$n",
				"\"' EXIT\nprint -r -- pipe | if emulate zsh; exit 4; then :; fi"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nprint -r -- pipe | if trap 'read -r n; print -r -- \"e",
				"xit:$n\"' EXIT; then; fi <<< other"
			),
			"exit:other\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | for x in a b; do\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"  break\ndone >&2"
			),
			"exit:root\n",
			"",
			0,
		),
		(
			concat!(
				"exec <<< root\nprint -r -- pipe | { trap 'read -r n; print -r -- ",
				"\"exit:$n\"' EXIT; emulate sh; exit 4; }"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\ntrap 'read -r n; print -r -- \"exit:$n",
				"\"' EXIT\nprint -r -- pipe | { emulate zsh; exit 4; }"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\ntrap 'read -r n; print -r -- \"exit:$n",
				"\"' EXIT\nprint -r -- pipe | if emulate zsh; false; then :; else e",
				"xit 4; fi"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nprint -r -- pipe | { if trap 'read -r n; print -r -- ",
				"\"exit:$n\"' EXIT; then; fi; } <<< other"
			),
			"exit:other\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | if emulate zsh; then",
				" trap 'read -r n; print -r -- \"exit:$n\"' EXIT; false; fi <<< oth",
				"er"
			),
			"exit:other\n",
			"",
			1,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | { trap 'read -r n; p",
				"rint -r -- \"exit:$n\"' EXIT; emulate zsh; } <<< other"
			),
			"exit:other\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nunsetopt debugbeforecmd\n",
				"print -r -- pipe | {\n  trap 'if [[ $LINENO == 7 ]]; then (( ++see",
				"n == 2 )) && trap \"read -r n; print -r -- r:\\$n\" EXIT; fi' DEBU",
				"G\n  trap ':' EXIT\n  { :; }\n}"
			),
			"r:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'ran=yes; read -r n; print -r -- \"e:$LINENO:$n\"' EXIT\n",
				"  { :; }\n}"
			),
			"e:5:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nunsetopt debugbeforecmd\n",
				"chk() { print -r -- \"d:$LINENO:${ran-unset}\"; }\n",
				"print -r -- pipe | {\n  trap chk DEBUG\n",
				"  trap 'ran=yes; read -r n; print -r -- \"e:$LINENO:$n\"' EXIT\n",
				"  { :; }\n}"
			),
			"d:0:unset\nd:0:unset\nd:0:unset\nd:0:unset\nd:0:unset\ne:1:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nchk() { print -r -- \"d:$LINENO:${ran-u",
				"nset}\"; }\nprint -r -- pipe | {\n",
				"  trap chk DEBUG\n  trap 'ran=yes; read -r n; print -r -- \"e:$LIN",
				"ENO:$n\"' EXIT\n  { :; }\n}"
			),
			"d:0:unset\nd:0:unset\nd:0:unset\ne:1:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nunsetopt debugbeforecmd\n",
				"chk() { print -r -- \"d:$LINENO:${ran-unset}\"; }\n",
				"print -r -- pipe | {\n  trap chk DEBUG\n",
				"  trap 'ran=yes; read -r n; print -r -- \"e:$LINENO:$n\"' EXIT\n",
				"  :\n}"
			),
			"d:0:unset\nd:0:unset\nd:0:unset\nd:0:unset\ne:1:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nunsetopt debugbeforecmd\n",
				"chk() { print -r -- \"d:$LINENO:${ran-unset}\"; }\n",
				"print -r -- pipe | {\n  trap chk DEBUG\n",
				"  trap 'ran=yes; read -r n; print -r -- \"e:$LINENO:$n\"' EXIT\n",
				"  { :; }\n}\n"
			),
			"d:0:unset\nd:0:unset\nd:0:unset\nd:0:unset\nd:0:unset\ne:1:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nunsetopt debugbeforecmd\n",
				"chk() { print -r -- \"d:$LINENO:${ran-unset}\"; }\n",
				"trap chk DEBUG\nprint -r -- pipe | {\n",
				"  trap 'ran=yes; read -r n; print -r -- \"e:$LINENO:$n\"' EXIT\n",
				"  { :; }\n}"
			),
			"d:0:unset\nd:0:unset\nd:0:unset\nd:0:unset\nd:0:unset\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nunsetopt debugbeforecmd\n",
				"print -r -- pipe | {\n  trap 'print -r -- d:$LINENO:${ran-unset}' ",
				"DEBUG\n  trap 'ran=yes; read -r n; print -r -- \"e:$LINENO:$n\"' E",
				"XIT\n  { :; }\n}"
			),
			"d:5:unset\nd:6:unset\nd:7:unset\nd:7:unset\nd:4:unset\ne:1:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nunsetopt debugbeforecmd\n",
				"print -r -- pipe | {\n  trap 'print -r -- d:$LINENO:${ran-unset}' ",
				"DEBUG\n  trap 'ran=yes; read -r n; print -r -- \"e:$LINENO:$n\"' E",
				"XIT\n  if :; then :; fi\n}"
			),
			"d:5:unset\nd:6:unset\nd:7:unset\nd:7:unset\nd:7:unset\nd:4:unset\ne:1:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- e:$n' EXIT\n",
				"  trap '' DEBUG\n  { :; }\n}"
			),
			"e:root\n",
			"",
			0,
		),
		(
			"emulate sh\ntrap 'print -r -- ran' EXIT\n: | { : $((1/0)); }",
			"",
			"zsh:3: division by zero\n",
			1,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- e:$LINENO:$n' EXIT\n",
				"  if true; then\n    trap : DEBUG\n",
				"    :\n  fi\n}"
			),
			"e:3:pipe\n",
			"",
			0,
		),
		("emulate sh\ntrap 'print ${x-unset}' EXIT\n: | { x=1; trap : DEBUG; }", "1\n", "", 0),
		(
			"emulate sh\ntrap : DEBUG\n: | { trap 'print in' EXIT\n{ :; }; }\nprint after",
			"after\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"{ trap : DEBUG; :; trap - DEBUG; }\n",
				": | { x=1; }"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- e:$n' EXIT\n",
				"  trap 'trap - DEBUG' DEBUG\n  { :; }\n",
				"}"
			),
			"e:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nf() { trap : DEBUG; :; trap - DEBUG; }\n",
				"f\ntrap 'print ${x-unset}' EXIT\n",
				": | { x=1; }"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\neval 'trap : DEBUG; :; trap - DEBUG'\n",
				"trap 'print ${x-unset}' EXIT\n: | { x=1; }"
			),
			"1\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(
			concat!(
				"emulate sh\nn=parent\ntrap 'print -r -- \"exit:$LINENO:$n\"' EXIT",
				"\n:\n: |\n  {\n    n=tail\n  }\n:"
			),
			"exit:1:parent\n",
			"",
			0,
		),
		(
			"emulate sh\nn=parent\ntrap 'print -r -- \"exit:$n\"' EXIT\n: | n=tail\n:",
			"exit:parent\n",
			"",
			0,
		),
		(
			"emulate sh\nn=parent\ntrap 'print -r -- \"exit:$n\"' EXIT\n! : | n=tail",
			"exit:parent\n",
			"",
			1,
		),
		(
			concat!(
				"emulate sh\nn=parent\n( : | n=tail; print -r -- \"in:$n\" )\n",
				"( : | n=tail\n)\nprint -r -- \"out:$n\""
			),
			"in:parent\nout:parent\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nn=parent\nprint -r -- $(: | n=tail; print -r -- \"$n\"",
				") $(: | { n=tail; print -r -- \"$n\"; })"
			),
			"parent tail\n",
			"",
			0,
		),
		("n=parent\ntrap 'print -r -- \"exit:$n\"' EXIT\n: | n=tail\n:", "exit:tail\n", "", 0),
		("emulate sh\nn=parent\nf() { : | n=tail; }\nf\nprint -r -- \"f:$n\"", "f:parent\n", "", 0),
		(
			concat!(
				"emulate sh; : | {\n  emulate zsh\n",
				"  trap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"  : | { :; }\n  :\n}; :"
			),
			"exit:1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh; : | {\n  emulate zsh\n",
				"  : | { emulate sh; : | n=tail; }\n",
				"  print -r -- \"${n-parent}\"\n}; :"
			),
			"parent\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' ",
				"EXIT\n}"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  emulate zsh\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"}"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | if :; then\n  trap 'read -r n; print -r -- \"ex",
				"it:$n\"' EXIT\nfi"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | { print -r -- inner | {\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"}; }"
			),
			"exit:inner\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"(\n  print -r -- pipe | {\n    trap 'read -r n; print -r -- \"exit",
				":$n\"' EXIT\n  }\n)"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | for x in a; do\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"done"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  TRAPEXIT() { read -r n; print -r -- \"exit",
				":$n\"; }\n}"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"; ",
				"exit 5' EXIT\n}"
			),
			"exit:pipe\n",
			"",
			5,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' ",
				"EXIT\n  exit 4\n}"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | case x in\n  x)\n",
				"    trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"    ;;\nesac"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"{ print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"",
				"' EXIT\n}; }"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | if trap 'read -r n; print -r -- \"exit:$n\"' EX",
				"IT; exit 4; then :; fi"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"f() { exit 4; }\nprint -r -- pipe | {\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"  f\n}"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nset -e\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' ",
				"EXIT\n  false\n  :\n}"
			),
			"exit:pipe\n",
			"",
			1,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\ntrap 'read -r n; print -r -- \"exit:$n",
				"\"' EXIT\nprint -r -- pipe | if false; then :; fi"
			),
			"exit:root\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' ",
				"EXIT\n}\n:"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXI",
				"T; } && :"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nprint -r -- pipe | {\n",
				"  trap 'print -r -- \"exit:$?\"' EXIT\n",
				"  (exit 3)\n}"
			),
			"exit:3\n",
			"",
			3,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' ",
				"EXIT\n  false\n}\nprint -r -- unreached"
			),
			"exit:pipe\nunreached\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec < /work/zl/root.txt\n",
				"print -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' ",
				"EXIT\n}; :"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | if trap 'read -r n; ",
				"print -r -- \"exit:$n\"' EXIT; then; fi"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			"emulate sh\n: | { trap 'print first; trap \"print second\" EXIT' EXIT; }",
			"first\n",
			"",
			0,
		),
		(
			"emulate sh\n: | { TRAPEXIT() { whence -w TRAPEXIT; print -r -- ran; }; }",
			"TRAPEXIT: function\nran\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n: | { trap 'if [[ -n $(trap) ]]; then print present; e",
				"lse print absent; fi' EXIT; }"
			),
			"present\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | { trap 'read -r n; p",
				"rint -r -- \"exit:$n\"' EXIT; emulate zsh; exit 4; }"
			),
			"exit:pipe\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | { trap 'read -r n; p",
				"rint -r -- \"exit:$n\"' EXIT; emulate zsh; set -e; false; }"
			),
			"exit:pipe\n",
			"",
			1,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | if emulate zsh; then",
				" trap 'read -r n; print -r -- \"exit:$n\"' EXIT; fi"
			),
			"exit:pipe\n",
			"",
			0,
		),
		("emulate sh\n: | { TRAPEXIT() { print fn; trap 'print text' EXIT; }; }", "fn\n", "", 0),
		(
			"emulate sh\n: | { trap 'print first; trap \"print second\" EXIT' EXIT; }\n:",
			"first\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | { emulate zsh; trap ",
				"'read -r n; print -r -- \"exit:$n\"' EXIT; }"
			),
			"exit:pipe\n",
			"",
			0,
		),
		("emulate sh\n: | { trap 'print first; trap - EXIT; trap' EXIT; }", "first\n", "", 0),
		(
			concat!(
				"emulate sh\n: | { trap 'print first; trap \"print second\" EXIT; t",
				"rap' EXIT; }; :"
			),
			"first\ntrap -- 'print second' EXIT\n",
			"",
			0,
		),
		("emulate sh\n: | { trap 'print first' EXIT; exit 3; }", "first\n", "", 3),
		(
			concat!(
				"emulate sh\n: | { trap 'print first; trap \"print second\" EXIT' E",
				"XIT; exit 3; }"
			),
			"first\n",
			"",
			3,
		),
		(
			concat!(
				"emulate sh\nprint -r -- pipe | if trap 'print -r -- \"st:$?\"' EXI",
				"T; false; then :; else; fi <<< other"
			),
			"st:0\n",
			"",
			0,
		),
		("emulate sh\n: | { trap 'print first; exit 5' EXIT; }", "first\n", "", 5),
		(
			concat!(
				"emulate sh\n: | { : | { trap 'print in; trap \"print again\" EXIT'",
				" EXIT; }; }"
			),
			"in\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | { trap 'read -r n; p",
				"rint -r -- \"exit:$n\"' EXIT; emulate zsh; print -r -- mid; }"
			),
			"mid\nexit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | if emulate zsh; then",
				" TRAPEXIT() { read -r n; print -r -- \"fn:$n\"; }; fi"
			),
			"fn:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nprint -r -- pipe | { if :; then; fi; trap 'read -r n; ",
				"print -r -- \"exit:$n\"' EXIT; }"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nprint -r -- pipe | { if :; then; fi <<< other; trap 'r",
				"ead -r n; print -r -- \"exit:$n\"' EXIT; }"
			),
			"exit:pipe\n",
			"",
			0,
		),
		("emulate sh\n: | { trap 'print first' EXIT; }\nprint -r -- after", "first\nafter\n", "", 0),
		(
			"emulate sh\n( : | { trap 'print first; trap \"print second\" EXIT' EXIT; } )",
			"first\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n: | { trap 'print first; trap \"print second\" EXIT' E",
				"XIT; emulate zsh; }"
			),
			"first\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n: | { TRAPEXIT() { print fn; whence -w TRAPEXIT; }; };",
				" whence -w TRAPEXIT"
			),
			"fn\nTRAPEXIT: function\nTRAPEXIT: none\n",
			"",
			1,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | for x in a; do\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"  break\ndone"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nexec <<< root\nprint -r -- pipe | for x in a; do\n",
				"  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n",
				"  continue\ndone"
			),
			"exit:pipe\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n: | { trap 'print first; trap \"print second\" EXIT' E",
				"XIT; }; :\nprint -r -- later"
			),
			"first\nlater\n",
			"",
			0,
		),
		(
			"emulate sh\n: | { TRAPEXIT() { print fn; }; }\nwhence -w TRAPEXIT",
			"fn\nTRAPEXIT: none\n",
			"",
			1,
		),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				": | {\n  trap 'if [[ $ran == yes ]]; then exit 0; fi' DEBUG\n",
				"  trap 'ran=yes; print first' EXIT\n",
				"  { :; }\n}"
			),
			"first\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				": | {\n  trap 'if [[ $ran == yes ]]; then exit 0; fi' DEBUG\n",
				"  if trap 'ran=yes; print first' EXIT; then; fi\n",
				"}"
			),
			"first\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				": | {\n  trap 'if [[ $LINENO == 6 ]]; then (( ++seen == 2 )) && tr",
				"ap \"print replacement\" EXIT; fi' DEBUG\n",
				"  trap ':' EXIT\n  { :; }\n}"
			),
			"replacement\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				"chk() { if [[ $ran == yes ]]; then if [[ $(trap) == *EXIT* ]]; the",
				"n print stale; else print gone; fi; fi; }\n",
				": | {\n  trap chk DEBUG\n  trap 'ran=yes; print first' EXIT\n",
				"  { :; }\n}"
			),
			"first\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\n: | { trap 'if [[ -n $(trap) ]]; then print present; e",
				"lse print absent; fi' EXIT; exit 4; }"
			),
			"present\n",
			"",
			4,
		),
		(
			concat!(
				"emulate sh\nset -e\n: | { trap 'if [[ -n $(trap) ]]; then print pr",
				"esent; else print absent; fi' EXIT; false; }"
			),
			"present\n",
			"",
			1,
		),
		(
			"emulate sh\n: | { TRAPEXIT() { whence -w TRAPEXIT; }; exit 4; }",
			"TRAPEXIT: function\n",
			"",
			4,
		),
		("emulate sh\n: | { trap 'print x; trap \"print y\" EXIT' EXIT; }", "x\n", "", 0),
		("emulate sh\n: | { TRAPEXIT() { print f; }; }", "f\n", "", 0),
		("emulate sh\n: | { trap 'print x; trap \"print y\" EXIT' EXIT; exit 3; }", "x\n", "", 3),
		("emulate sh\n: | { TRAPEXIT() { print f; }; exit 3; }", "f\n", "", 3),
		("emulate sh\n: | { trap 'print x' EXIT; set -e; false; }", "x\n", "", 1),
		("emulate sh\n: | { trap 'print x' EXIT; emulate zsh; exit 3; }", "x\n", "", 3),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				": | {\n  trap 'if [[ $ran == yes ]]; then exit 0; fi' DEBUG\n",
				"  TRAPEXIT() { ran=yes; print first; }\n",
				"  { :; }\n}"
			),
			"first\n",
			"",
			0,
		),
		("emulate sh\ntrap : DEBUG\ntrap 'print ${x-unset}' EXIT\n: | { x=1; }", "unset\n", "", 0),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				"trap : DEBUG\ntrap 'print ${x-unset}' EXIT\n",
				": | { x=1; }"
			),
			"unset\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'trap - DEBUG' DEBUG\n",
				"trap 'print ${x-unset}' EXIT\n: | { x=1; }"
			),
			"unset\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap : DEBUG\ntrap - DEBUG\n",
				"trap 'print ${x-unset}' EXIT\n: | { x=1; }"
			),
			"unset\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				"trap 'trap - DEBUG' DEBUG\ntrap 'print ${x-unset}' EXIT\n",
				": | { x=1; }"
			),
			"unset\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nTRAPDEBUG() { unfunction TRAPDEBUG; }\n",
				"trap 'print ${x-unset}' EXIT\n: | { x=1; }"
			),
			"unset\n",
			"",
			0,
		),
	]);
}

/// `exit` or a `set -e` stop in an eval or a `.` file runs the EXIT trap there
/// (builtin.c 5886; exec.c 1566-1568): that level is still on `$functrace`, and
/// `%N`, `%i` and `%I` name it.
#[test]
fn an_exit_in_an_eval_or_dot_file_keeps_its_level_for_the_exit_trap() {
	check(&[
		(
			concat!(
				"g() { print -r -- \"$functrace[1]|$functrace[2]\"; }\n",
				"trap 'g; print -P \"%N:%i:%I\"' EXIT\n",
				":\neval ':\nexit 2'"
			),
			"(eval):2|zsh:4\n(eval):2:2\n",
			"",
			2,
		),
		(
			concat!(
				"g() { print -r -- \"$functrace[1]|$functrace[2]\"; }\n",
				"trap 'g; print -P \"%N:%i:%I\"' EXIT\n",
				". /work/zl/xe8.zsh"
			),
			"/work/zl/xe8.zsh:4|zsh:3\n/work/zl/xe8.zsh:4:4\n",
			"",
			2,
		),
		(
			concat!(
				"set -e\ng() { print -r -- \"$functrace[1]|$functrace[2]\"; }\n",
				"trap 'g; print -P \"%N:%i:%I\"' EXIT\n",
				"eval ':\nfalse\n:'"
			),
			"(eval):2|zsh:4\n(eval):2:2\n",
			"",
			1,
		),
		// Controls: the same at the join.
		(
			concat!(
				"g() { print -r -- \"$functrace[1]|$functrace[2]\"; }\n",
				"trap 'g; print -P \"%N:%i:%I\"' EXIT\n",
				"x=$(eval ':\nexit 3')\nprint -r -- \"$x\""
			),
			"\nzsh:1|\nzsh:1:1\n",
			"",
			0,
		),
	]);
}

/// A `TRAPEXIT` function that `exit` or a `set -e` stop in an eval starts
/// ends the shell with that status: the code after the `exit` does not run
/// again (builtin.c 5886).
#[test]
fn a_trapexit_function_ends_the_shell_after_an_exit_in_an_eval() {
	check(&[
		(
			concat!(
				"n=0\nTRAPEXIT() { print -r -- \"exit:$n:$functrace[1]\"; }\n",
				"eval 'exit $((++n))'"
			),
			"exit:1:(eval):1\n",
			"",
			1,
		),
		(
			concat!(
				"set -e\nTRAPEXIT() { print -r -- \"exit:$functrace[1]\"; }\n",
				"eval 'false\nprint escaped'\nprint escaped-outer"
			),
			"exit:(eval):1\n",
			"",
			1,
		),
		// Controls: the same at the join.
		("n=0\ntrap 'print -r -- \"exit:$n\"' EXIT\neval 'exit $((++n))'", "exit:1\n", "", 1),
		(
			concat!(
				"set -e\ntrap 'print -r -- \"exit:$LINENO\"' EXIT\n",
				"eval 'false\nprint escaped'\nprint escaped-outer"
			),
			"exit:1\n",
			"",
			1,
		),
	]);
}

/// zsh runs the DEBUG trap only out of every trap (`!intrap`, exec.c 1371,
/// 1530), also in a subshell, substitution or eval that a trap action runs.
#[test]
fn a_subshell_of_a_trap_action_runs_no_debug_trap() {
	check(&[
		(
			"trap 'eval \"echo \\$LINENO; (echo \\$LINENO)\"' DEBUG\ntrue\ntrap - DEBUG",
			"2\n2\n3\n3\n",
			"",
			0,
		),
		("trap '(echo $LINENO)' DEBUG\ntrue\ntrap - DEBUG", "2\n3\n", "", 0),
		("trap 'eval \"(echo \\$LINENO)\"' DEBUG\ntrue\ntrap - DEBUG", "2\n3\n", "", 0),
		(
			concat!(
				"trap '(echo a:$LINENO)' USR1\ntrap 'echo D' DEBUG\n",
				"kill -USR1 $$\ntrap - DEBUG"
			),
			"D\na:3\nD\n",
			"",
			0,
		),
		// Controls: the same at the join.
		("trap 'x=$(echo $LINENO); echo $x' DEBUG\ntrue\ntrap - DEBUG", "2\n3\n", "", 0),
		("trap 'echo D:$LINENO' DEBUG\n(true)\ntrap - DEBUG", "D:2\nD:2\nD:3\n", "", 0),
	]);
}

/// An error that abandons a `.` file (zsh `errflag`) makes `source` return
/// `SOURCE_ERROR`, which `.` returns as 126 (init.c 1477-1493, builtin.c
/// 5986); an eval's status stays 1.
#[test]
fn a_dot_file_an_error_abandons_returns_126() {
	check(&[
		(
			"true\nunsetopt evallineno\neval 'true\n. /work/zl/s1.zsh'; echo st=$?",
			"st=126\n",
			"/work/zl/s1.zsh:4: division by zero\n",
			0,
		),
		(
			"true\nunsetopt evallineno\neval '. /work/zl/s3.zsh'; echo st=$?",
			"L1:2\nL2:3\nL2b:3\nL5:7\nF:11\nE:12\nst=126\n",
			"/work/zl/s3.zsh:13: division by zero\n",
			0,
		),
		(
			"true\nemulate sh -c '. /work/zl/s3.zsh'; echo st=$?",
			"L1:2\nL2:3\nL2b:3\nL5:7\nF:11\nE:12\nst=126\n",
			"/work/zl/s3.zsh:13: division by zero\n",
			0,
		),
		(
			"true\n. /work/zl/s3.zsh; echo st=$?",
			"L1:1\nL2:2\nL2b:2\nL5:5\nF:1\nE:1\nst=126\n",
			"/work/zl/s3.zsh:12: division by zero\n",
			0,
		),
		(
			"true\nunsetopt evallineno\neval '. /work/zl/s1.zsh'",
			"",
			"/work/zl/s1.zsh:4: division by zero\n",
			126,
		),
		(
			"true\nemulate sh -c 'true\n. /work/zl/s1.zsh'",
			"",
			"/work/zl/s1.zsh:4: division by zero\n",
			126,
		),
		(
			"f() { . /work/zl/s1.zsh; echo in:$?; }\nf; echo st=$?",
			"in:126\nst=0\n",
			"/work/zl/s1.zsh:3: division by zero\n",
			0,
		),
		// Controls: the same at the join.
		("eval 'echo $((1/0))'; echo st=$?", "st=1\n", "(eval):1: division by zero\n", 0),
	]);
}

/// zsh parses a `-c` string or an eval text whole before any of it runs
/// (`parse_string`, exec.c 243; `execstring`, exec.c 1186; builtin.c 6046):
/// a syntax error in a later command stops it before the first runs. A
/// script file and standard input run event by event.
#[test]
fn a_string_parses_whole_before_it_runs() {
	check(&[
		("echo a\n)\necho b", "", "zsh:2: parse error near `)'\n", 1),
		(
			"trap 'echo a:$LINENO' EXIT\ntrue\n)\ntrue\ntrue\ntrue\ntrue\n",
			"",
			"zsh:3: parse error near `)'\n",
			1,
		),
		("eval $'echo a\\n)\\necho b'; echo st=$?", "st=1\n", "(eval):2: parse error near `)'\n", 0),
		// Controls: the same at the join.
		(")\necho b", "", "zsh:1: parse error near `)'\n", 1),
		("eval ')'; echo st=$?", "st=1\n", "(eval):1: parse error near `)'\n", 0),
		("x=$(echo a\n)\necho b); echo st=$?:$x", "", "zsh:3: parse error near `)'\n", 1),
	]);
}

/// zsh keeps `exiting = donetrap` (exec.c 1383, 1538) for one `execlist`
/// call: an `if`'s condition and each of its branches, a `while` condition,
/// a `case` arm (also one that `;&` reaches) and each pass of a loop's body
/// are calls of their own (loop.c 174-175, 561, 582). A DEBUG trap that ran
/// in one of them takes nothing from the next: under sh emulation, a
/// pipeline that gets `last1` there runs its last stage in the shell. One
/// that ran before the pipeline in the same run of its list takes `last1`:
/// the stage forks.
#[test]
fn a_debug_trap_takes_the_exiting_of_one_list_run() {
	check(&[
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"if\n  trap 'trap - DEBUG' DEBUG\n",
				"  true\nthen\n  : | { x=1; }\nfi"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"for i in 1 2; do\n  if [[ $i = 1 ]]; then trap 'trap - DEBUG' DEBU",
				"G; fi\n  :\n  : | { x=$i; }\ndone"
			),
			"2\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"if trap 'trap - DEBUG' DEBUG; false; then :; else : | { x=1; }; fi"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"case a in\na) trap 'trap - DEBUG' DEBUG; : ;&\n",
				"b) : | { x=1; } ;;\nesac"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"for i in 1 2; do\n  if [ $i = 1 ]; then trap 'trap - DEBUG' DEBUG;",
				" :; continue; else : | { x=$i; }; fi\n",
				"done"
			),
			"2\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"i=0\nwhile trap 'trap - DEBUG' DEBUG; [ $i -lt 1 ]; do i=1; done\n",
				": | { x=1; }"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"if trap 'trap - DEBUG' DEBUG; true; then { : | { x=1; }; }; fi"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"if false; then :; elif trap 'trap - DEBUG' DEBUG; true; then : | {",
				" x=1; }; fi"
			),
			"1\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"for i in 1 2; do case $i in 1) trap 'trap - DEBUG' DEBUG; : ;; 2) ",
				": | { x=$i; } ;; esac; done"
			),
			"2\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"for i in 1 2; do\n  if true; then\n",
				"    [ $i = 1 ] && trap 'trap - DEBUG' DEBUG\n",
				"    :\n    [ $i = 1 ] && continue\n",
				"    : | { x=$i; }\n  fi\ndone"
			),
			"2\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\nunsetopt debugbeforecmd\n",
				"trap 'print ${x-unset}' EXIT\nif trap 'trap - DEBUG' DEBUG; then :",
				" | { x=1; }; fi"
			),
			"1\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"for i in 1; do trap 'trap - DEBUG' DEBUG; :; : | { x=$i; }; done"
			),
			"unset\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"if true; then trap 'trap - DEBUG' DEBUG; :; : | { x=1; }; fi"
			),
			"unset\n",
			"",
			0,
		),
		(
			concat!(
				"emulate sh\ntrap 'print ${x-unset}' EXIT\n",
				"for i in 1 2; do\n  [ $i = 2 ] && trap 'trap - DEBUG' DEBUG\n",
				"  :\n  : | { x=$i; }\ndone"
			),
			"unset\n",
			"",
			0,
		),
	]);
}

// Stated limits, no rows: zsh gives a line below 0 where several `%I`
// escapes in one command, more than the eval's line number, come before
// it. The engine keeps these lines unsigned and gives 0 (zsh 5.9 output,
// then the engine's):
// - a definition line (`exec::zsh_defined_body`): `eval 'function
//   f${(%):-%I%I%I} { print -l -- $funcsourcetrace; }; f210'` gives
//   `zsh:-1\nzsh:1\n`, here `zsh:0\nzsh:1\n`;
// - a call line (`callstack::push_function`): `f() { print -l -- $functrace };
//   eval 'f ${(%):-%I%I%I}'` gives `(eval):-2\nzsh:1\n`, here
//   `(eval):0\nzsh:1\n`;
// - a command substitution's start line (`exec::zsh_child_text`): `eval 'echo
//   ${(%):-%I}${(%):-%I} $LINENO $(echo $LINENO)'` gives `21 -1 -1\n`, here `21
//   -1 0\n`.

/// A subshell of a script file keeps zsh's `scriptfilename` after `0=`:
/// `%x` there and in a function defined there, whose bottom caller is `$0`
/// at the call (`zsh -f ./sc1.zsh`), plainly and restored after every op
/// and after every third.
#[test]
fn a_subshell_of_a_script_file_keeps_its_file_after_zero() {
	use crate::bash::Origin;
	let src = "0=changed\n(print -P %x)\nprint -P %x\necho $(print -P %x)\nf() { print -P %x; \
	           print -l -- $functrace }\n(f)\n";
	let want = "./sc1.zsh\n./sc1.zsh\n./sc1.zsh\n./sc1.zsh\nchanged:6\n";
	let mut bad = Vec::new();
	for (every, fault) in
		[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
	{
		let host = FakeHost::new();
		host.fs.add_dir("/work/zl");
		let init = ShellInit {
			mode: ModeId::Zsh,
			argv0: "./sc1.zsh".into(),
			cwd: "/work/zl".into(),
			..skeleton_init(&[])
		};
		let mut rig = Rig::new(host, init);
		let script = Script {
			origin: Origin::File("./sc1.zsh".into()),
			..Script::command(src.as_bytes().to_vec())
		};
		let st = rig.run(script, fault);
		let got = (
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			st,
		);
		let (shell, host, store) = rig.parts();
		host.assert_no_leaks(shell, store);
		if got != (want.to_owned(), String::new(), 0) {
			bad.push(format!("restored every {every} ops: got {got:?}"));
		}
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// The EXIT trap of a script file that ends without `exit` holds zsh's
/// `lineno` past the file's last newline (zsh reads the file to its end),
/// which a `TRAPEXIT` function's call records too; after an `exit` in a
/// function, the line of the call; after a parse error, past the newline
/// of the line it is on (zsh's lexer reads that line whole). Standard
/// input is read the same way (`zsh -f /work/zl/exN.zsh`, `zsh -f <
/// /work/zl/exN.zsh`), plainly and restored after every op and after every
/// third. After a parse error standard input reads on and a script file stops;
/// both keep a non-zero `$?` a command left (`loop`, init.c 150-168). The last
/// two rows are controls.
#[test]
fn the_exit_trap_of_a_script_file_holds_the_line_it_ended_on() {
	use crate::bash::Origin;
	let trap = "trap 'echo a:$LINENO' EXIT\n";
	let error = |file: &str, line: u32, what: &str| format!("{file}:{line}: {what}\n");
	let rows: [(&str, bool, String, &str, String, i32); 19] = [
		("/work/zl/ex1.zsh", false, format!("{trap}true\ntrue\n"), "a:4\n", String::new(), 0),
		("/work/zl/ex2.zsh", false, format!("{trap}true\ntrue"), "a:3\n", String::new(), 0),
		("/work/zl/ex3.zsh", false, format!("{trap}true\n\n\n"), "a:5\n", String::new(), 0),
		(
			"/work/zl/ex4.zsh",
			false,
			"TRAPEXIT() { print -l -- $functrace; }\ntrue\ntrue\n".into(),
			"/work/zl/ex4.zsh:4\n",
			String::new(),
			0,
		),
		(
			"/work/zl/ex6.zsh",
			false,
			format!("f() {{\n  true\n  exit 3\n}}\n{trap}\nf\n"),
			"a:7\n",
			String::new(),
			3,
		),
		(
			"/work/zl/ex8.zsh",
			false,
			format!("{trap}true\n)\ntrue\ntrue\ntrue\ntrue\n"),
			"a:4\n",
			error("/work/zl/ex8.zsh", 3, "parse error near `)'"),
			1,
		),
		(
			"/work/zl/ex10.zsh",
			false,
			format!("{trap}true\nfor i in x; do\n  true\ndone\n"),
			"a:6\n",
			String::new(),
			0,
		),
		(
			"/work/zl/ex11.zsh",
			false,
			format!("{trap}true\nif true; then\n  true\n"),
			"a:5\n",
			error("/work/zl/ex11.zsh", 5, "parse error near `\\n'"),
			1,
		),
		(
			"/work/zl/ex12.zsh",
			false,
			format!("{trap}true\ntrue )"),
			"a:3\n",
			error("/work/zl/ex12.zsh", 3, "parse error near `)'"),
			1,
		),
		(
			"/work/zl/ex13.zsh",
			false,
			format!("{trap}true\necho ${{\ntrue\n"),
			"a:5\n",
			error("/work/zl/ex13.zsh", 5, "closing brace expected"),
			1,
		),
		("zsh", true, format!("{trap}true\ntrue\n"), "a:4\n", String::new(), 0),
		// After a parse error, standard input reads on (the error's line
		// goes, `$?` is 1 unless a command left it set); a script file
		// stops, keeping a non-zero `$?`.
		(
			"zsh",
			true,
			format!("{trap}true\n)\ntrue\ntrue\ntrue\ntrue\n"),
			"a:8\n",
			"zsh: parse error near `)'\n".into(),
			0,
		),
		(
			"zsh",
			true,
			"(exit 3)\n)\necho st:$?\ntrue )\necho st:$?\n".into(),
			"st:3\nst:1\n",
			"zsh: parse error near `)'\nzsh: parse error near `)'\n".into(),
			0,
		),
		(
			"/work/zl/sin2.zsh",
			false,
			"(exit 3)\n)\necho st:$?\ntrue )\necho st:$?\n".into(),
			"",
			error("/work/zl/sin2.zsh", 2, "parse error near `)'"),
			3,
		),
		// The lines of the rejected text are read: the next line counts on.
		(
			"zsh",
			true,
			"trap 'print -r -- \"exit:$LINENO\"' EXIT\n)\nprint -r -- \"next:$LINENO\"\n".into(),
			"next:3\nexit:4\n",
			"zsh: parse error near `)'\n".into(),
			0,
		),
		(
			"zsh",
			true,
			"trap 'print -r -- \"exit:$LINENO:$?\"' EXIT\n(exit 3)\n)\nprint unread\n".into(),
			"unread\nexit:5:0\n",
			"zsh: parse error near `)'\n".into(),
			0,
		),
		(
			"/work/zl/sin5.zsh",
			false,
			"trap 'print -r -- \"exit:$LINENO:$?\"' EXIT\n(exit 3)\n)\nprint unread\n".into(),
			"exit:4:3\n",
			error("/work/zl/sin5.zsh", 3, "parse error near `)'"),
			3,
		),
		// Controls.
		(
			"/work/zl/pe1.zsh",
			false,
			"echo a\n)\necho b\n".into(),
			"a\n",
			error("/work/zl/pe1.zsh", 2, "parse error near `)'"),
			1,
		),
		("/work/zl/ex7.zsh", false, "trap 'echo a' EXIT\ntrue\n".into(), "a\n", String::new(), 0),
	];
	let mut bad = Vec::new();
	for (file, stdin, src, out, err, status) in &rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let host = FakeHost::new();
			host.fs.add_dir("/work/zl");
			let init = ShellInit {
				mode: ModeId::Zsh,
				argv0: (*file).into(),
				cwd: "/work/zl".into(),
				..skeleton_init(&[])
			};
			let (host, script) = if *stdin {
				(host.with_stdin(src.as_bytes()), Script {
					origin: Origin::Stdin,
					..Script::command(Vec::new())
				})
			} else {
				(host, Script {
					origin: Origin::File((*file).into()),
					..Script::command(src.as_bytes().to_vec())
				})
			};
			let mut rig = Rig::new(host, init);
			let st = rig.run(script, fault);
			let got = (
				String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
				String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
				st,
			);
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			if got != ((*out).to_owned(), err.clone(), *status) {
				bad.push(format!("{file} restored every {every} ops: got {got:?}"));
			}
		}
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// On Windows a one-letter first directory is an MSYS drive alias
/// (`omp_vfs::msys_drive`, crates/vfs/src/path.rs:48): `. /w/e3.zsh` reads
/// `W:/e3.zsh`, not the file the host holds at `/w/e3.zsh`, which Linux
/// reads. So the rows' files are in `/work/zl`. Plainly and restored after
/// every op and after every third.
#[test]
fn a_one_letter_first_directory_is_a_drive_on_windows() {
	let want: (&str, &str, i32) = if cfg!(windows) {
		("zsh\n", "zsh:.:1: no such file or directory: /w/e3.zsh\n", 0)
	} else {
		("dotted\nzsh\n", "", 0)
	};
	let mut bad = Vec::new();
	for (every, fault) in
		[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
	{
		let host = host();
		host.fs.add_file("/w/e3.zsh", b"0=dotted; echo $0\n", 0o644);
		let init = ShellInit {
			mode: ModeId::Zsh,
			argv0: "zsh".into(),
			cwd: "/w".into(),
			..skeleton_init(&[])
		};
		let mut rig = Rig::new(host, init);
		let st = rig.run(Script::command(b". /w/e3.zsh; echo $0".to_vec()), fault);
		let got = (
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			st,
		);
		let (shell, host, store) = rig.parts();
		host.assert_no_leaks(shell, store);
		if got != (want.0.to_owned(), want.1.to_owned(), want.2) {
			bad.push(format!("restored every {every} ops: want {want:?}, got {got:?}"));
		}
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// The EXIT trap of a pipeline's last stage that runs in the shell by
/// `last1` under sh emulation runs once as `exit`, `set -e` or the end of
/// the stage's list ends the shell; after it the trap is gone, with any its
/// action set, so the shell's next run (a new `zsh -f -c`) runs none. The
/// first runs' values are zsh 5.9's. Plainly and restored after every op
/// and after every third.
#[test]
fn a_last1_stage_exit_trap_goes_with_the_run_it_ends() {
	let rows: [(&str, (&str, &str, i32)); 6] = [
		("emulate sh; : | { trap 'print x' EXIT; exit 3; }", ("x\n", "", 3)),
		("emulate sh; : | { TRAPEXIT() { print f; }; exit 3; }", ("f\n", "", 3)),
		("emulate sh; : | { trap 'print x' EXIT; set -e; false; }", ("x\n", "", 1)),
		("emulate sh; : | { trap 'print x; trap \"print y\" EXIT' EXIT; exit 3; }", ("x\n", "", 3)),
		("emulate sh; : | { trap 'print x; trap \"print y\" EXIT' EXIT; }", ("x\n", "", 0)),
		("emulate sh; : | { TRAPEXIT() { print f; }; }", ("f\n", "", 0)),
	];
	let mut bad = Vec::new();
	for (src, first) in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
			let mut rig = Rig::new(host(), init);
			let mut got = Vec::new();
			for run in [src, "print g"] {
				let out0 = rig.host.stdout.bytes().len();
				let err0 = rig.host.stderr.bytes().len();
				let st = rig.run(Script::command(run.as_bytes().to_vec()), fault);
				got.push((
					String::from_utf8_lossy(&rig.host.stdout.bytes()[out0..]).into_owned(),
					String::from_utf8_lossy(&rig.host.stderr.bytes()[err0..]).into_owned(),
					st,
				));
			}
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			let want = [
				(first.0.to_owned(), first.1.to_owned(), first.2),
				("g\n".to_owned(), String::new(), 0),
			];
			if got != want {
				bad.push(format!(
					"{src:?} (restored every {every} ops)\n  want {want:?}\n  got  {got:?}"
				));
			}
		}
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}
