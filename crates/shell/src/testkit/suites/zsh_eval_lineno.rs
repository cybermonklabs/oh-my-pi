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
//! Each row is zsh 5.9's output for `zsh -f -c SCRIPT` in a directory that
//! holds [`FILES`]. The rows after "Controls" in each test were already right
//! before the change.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// The files the rows source, in the working directory `/w`.
const FILES: [(&str, &str); 17] = [
	("d1.zsh", "true\neval \"true\necho \\$((1/0))\"\necho dot:$?\n"),
	("d2.zsh", "true\nunsetopt evallineno\neval \"true\necho \\$((1/0))\"\necho dot:$?\n"),
	(
		"d3.zsh",
		"g() {\n  true\n  eval \"true\nprint -P %N:%i:%I:%x\"\n}\ng\nunsetopt evallineno\ng\n",
	),
	("d4.zsh", "true\nemulate sh -c \"true\necho \\$((1/0))\"\necho dot:$?\n"),
	(
		"d5.zsh",
		"h() {\n  true\n  eval \"true\nprint -l -- \\$funcfiletrace \\$funcsourcetrace \\$functrace \
		 \\$funcstack\"\n}\nh\nunsetopt evallineno\nh\n",
	),
	("e1.zsh", "f\n"),
	("e2.zsh", "print -P %x\n(print -P %x)\necho \"$(print -P %x)\"\n"),
	("s1.zsh", "true\ntrue\necho $((1/0))\necho s1:$?\n"),
	("s10.zsh", "true\nk() {\n  print -l -- $funcsourcetrace\n  print -P %I:%i\n}\nk\n"),
	(
		"s2.zsh",
		"true\nprint -l -- $funcstack $functrace $funcfiletrace $funcsourcetrace\nprint -P \
		 %N:%i:%I:%x:%e\n",
	),
	(
		"s3b.zsh",
		"true; echo L1:$LINENO\necho L2:$LINENO; echo L2b:$LINENO\nif true\nthen\n  echo \
		 L5:$LINENO\nfi\nf3() {\n  echo F:$LINENO\n}\nf3\neval \"echo E:\\$LINENO\"\nprint \
		 ${u?unset here}\necho not\n",
	),
	("s4.zsh", "echo A:$LINENO\necho B:$LINENO"),
	("s5.zsh", "echo A:$LINENO\n(echo S:$LINENO)\necho C:$(echo $LINENO)\nprint -P %N:%i:%I:%x\n"),
	(
		"s6.zsh",
		"echo a1:$LINENO\necho a2:$LINENO;\ntrue; echo a3:$LINENO\necho a4:$LINENO; true\necho \
		 a5:$LINENO && true\necho a6:$LINENO | cat\n{ echo a7:$LINENO }\necho a8:$LINENO # c\necho \
		 a9:$LINENO &&\necho a10:$LINENO\n\necho a12:$LINENO\nx=$LINENO; echo a13:$x\necho \
		 a14:$LINENO; echo a14b:$LINENO; echo a14c:$LINENO\nfor i in 1; do echo a15:$LINENO; \
		 done\necho a16:$LINENO\n",
	),
	(
		"s7.zsh",
		"echo b1:$LINENO\nif true; then echo b2:$LINENO; fi\necho b3:$LINENO\nif true\nthen echo \
		 b5:$LINENO\nfi\necho b7:$LINENO\n{\n  echo b9:$LINENO\n}\necho b11:$LINENO\ng() { true; \
		 }\necho b13:$LINENO\nh() {\n  true\n}\necho b17:$LINENO\necho b18:$LINENO\necho \
		 b19:$LINENO 'x\ny'\necho b21:$LINENO\n",
	),
	("s8.zsh", "true\necho s8:$LINENO\necho $((\n"),
	("s9.zsh", "g() { print -l -- $functrace; echo G:$LINENO; }\ntrue\ng\n"),
];

/// Every `(script, stdout, stderr, status)` row run as `zsh -f -c` in `/w`
/// plainly and with the shell externalized and restored after every op and
/// after every third; the mismatches together.
fn check(rows: &[(&str, &str, &str, i32)]) {
	let mut bad = Vec::new();
	for &(src, out, err, status) in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let host = FakeHost::new();
			host.fs.add_dir("/w");
			for (name, text) in FILES {
				host
					.fs
					.add_file(&format!("/w/{name}"), text.as_bytes(), 0o644);
			}
			let init = ShellInit {
				mode: ModeId::Zsh,
				argv0: "zsh".into(),
				cwd: "/w".into(),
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
			"f() {\n  true\n  unsetopt evallineno\n  eval $'true\\necho $((1/0))'\n}\nf; echo st=$?",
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
			"true\nsetopt evallineno\neval 'unsetopt evallineno; eval \"true\necho \\$((1/0))\"'; \
			 echo st=$?",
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
			"true\nemulate sh -c 'setopt evallineno; eval \"true\necho \\$((1/0))\"'; echo st=$?",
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
			"g() {\n  true\n  echo $((1/0))\n}\ntrue\nunsetopt evallineno\neval $'true\\ng'; echo \
			 st=$?",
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
			"trap 'echo $((1/0))' USR1\nunsetopt evallineno\neval '(kill -USR1 $$); echo after'",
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
			"true\nunsetopt evallineno\neval 'f() { echo $((1/0)); }'\ntrue\nf; echo st=$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"true\nunsetopt evallineno\neval 'f() {\ntrue\necho $((1/0))\n}'\ntrue\nf; echo st=$?",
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
			"f() {\n  true\n  unsetopt localoptions evallineno\n  eval 'true\necho $(('\n}\nf; echo \
			 st=$?",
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
			"+zsh:3> unsetopt evallineno\n+zsh:4> eval $'true a\\ntrue b'\n+zsh:4> true a\n+zsh:4> \
			 true b\n",
			0,
		),
		(
			"PS4='+%N:%i> '\nsetopt xtrace\nemulate sh -c 'true a\ntrue b'",
			"",
			"+zsh:3> emulate sh -c $'true a\\ntrue b'\n+zsh:3> true a\n+zsh:3> true b\n",
			0,
		),
		(
			"PS4='+%N:%i> '\nf() {\n  true a\n}\nsetopt xtrace\nunsetopt evallineno\neval 'true\nf'",
			"",
			"+zsh:6> unsetopt evallineno\n+zsh:7> eval $'true\\nf'\n+zsh:7> true\n+zsh:7> f\n+f:7> \
			 true a\n",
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
			"unsetopt evallineno; eval 'print $ZSH_EVAL_CONTEXT'; emulate sh -c 'print \
			 $ZSH_EVAL_CONTEXT'",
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
			"f() {\n  true\n  unsetopt evallineno\n  eval 'true\nprint -P %N:%i:%I:%x'\n}\nf",
			"f:3:4:zsh\n",
			"",
			0,
		),
		("true\nunsetopt evallineno\neval 'true\nprint ${(%):-%N:%i}'", "zsh:3\n", "", 0),
		("true\neval 'print -P \"%I:%i\"; print -P \"%i\"'", "3:0\n1\n", "", 0),
		("true\neval $'true\\nprint -P \"%I %i %I %i\"'", "4 1 3 0\n", "", 0),
		(
			"true\nunsetopt evallineno\neval 'print -P \"%N:%i\"; setopt evallineno; print -P \
			 \"%N:%i\"; eval \"print -P %N:%i\"'",
			"zsh:3\nzsh:3\n(eval):1\n",
			"",
			0,
		),
		(
			"eval 'print -P %e; eval \"print -P %e\"'; unsetopt evallineno; eval 'print -P %e'",
			"1\n2\n0\n",
			"",
			0,
		),
		(
			"emulate sh -c 'print -P %e\nprint -l -- $funcstack\nf() { print -P %e; print -l -- \
			 $funcstack; }\nf'",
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
			"TRAPDEBUG() { print -P T:%N:%i:%I }\nunsetopt evallineno\neval $'true\\ntrue'",
			"T:TRAPDEBUG:0:1\nT:TRAPDEBUG:0:1\nT:TRAPDEBUG:3:4\nT:TRAPDEBUG:3:4\n",
			"",
			0,
		),
		// Controls: the same at the join.
		("true\nunsetopt evallineno\neval 'print -P \"%I:%i\"; print -P \"%I\"'", "3:3\n3\n", "", 0),
	]);
}

/// `$funcstack`, `$functrace`, `$funcfiletrace` and `$funcsourcetrace`.
#[test]
fn funcstack_and_traces_list_the_eval_levels() {
	check(&[
		(
			"f() {\n  eval $'true\\nprint -l -- $funcstack $functrace $funcfiletrace \
			 $funcsourcetrace'\n}\ntrue\nf",
			"(eval)\nf\nf:1\nzsh:5\nzsh:2\nzsh:5\nzsh:2\nzsh:1\n",
			"",
			0,
		),
		(
			"g() { print -l -- $funcstack $functrace $funcfiletrace $funcsourcetrace; }\ntrue\neval \
			 $'true\\ng'",
			"g\n(eval)\n(eval):2\nzsh:3\nzsh:4\nzsh:3\nzsh:1\nzsh:3\n",
			"",
			0,
		),
		(
			"g() { print -l -- $funcstack $functrace $funcfiletrace $funcsourcetrace; \
			 }\ntrue\nunsetopt evallineno\neval $'true\\ng'",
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
			"f() {\n  eval $'true\\neval \"true\ng\"'\n}\ng() {\n  print -l -- $funcstack $functrace \
			 $funcfiletrace $funcsourcetrace\n  print -P %N:%i:%I:%x:%e\n}\ntrue\nf",
			"g\n(eval)\n(eval)\nf\n(eval):2\n(eval):2\nf:1\nzsh:10\nzsh:4\nzsh:3\nzsh:2\nzsh:10\nzsh:\
			 5\nzsh:3\nzsh:2\nzsh:1\ng:2:7:zsh:4\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno\neval $'true\\neval \"true\\nprint -l -- \\\\$funcstack \
			 \\\\$functrace; print -P %N:%i:%I\"'",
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
			"setopt functionargzero; f() { print -l -- $0 $funcstack; eval 'print -l -- $0 \
			 $funcstack' }; f",
			"f\nf\nf\n(eval)\nf\n",
			"",
			0,
		),
		(". ./s2.zsh", "./s2.zsh\nzsh:1\nzsh:1\n./s2.zsh:0\n./s2.zsh:3:3:./s2.zsh:1\n", "", 0),
		(
			"f() {\n  . ./s2.zsh\n}\ntrue\nf",
			"./s2.zsh\nf\nf:1\nzsh:5\nzsh:2\nzsh:5\n./s2.zsh:0\nzsh:1\n./s2.zsh:3:3:./s2.zsh:2\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(
			"f() {\n  unsetopt localoptions evallineno\n  eval $'true\\nprint -l -- $funcstack \
			 $functrace $funcfiletrace $funcsourcetrace'\n}\ntrue\nf",
			"f\nzsh:6\nzsh:6\nzsh:1\n",
			"",
			0,
		),
		(
			"f() {\n  eval 'true; g'\n}\ng() {\n  true\n  print -l -- $funcstack $functrace \
			 $funcfiletrace $funcsourcetrace\n}\ntrue\nunsetopt evallineno\nf",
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
		("f() { print -l -- $functrace }; eval 'f ${(%):-%I%I%I}'", "(eval):-2\nzsh:1\n", "", 0),
		(
			"unsetopt evallineno; eval '. ./s7.zsh'",
			"b1:2\nb2:3\nb3:4\nb5:7\nb7:8\nb9:11\nb11:12\nb13:14\nb17:18\nb18:19\nb19:21 \
			 x\ny\nb21:22\n",
			"",
			0,
		),
		("true\nunsetopt evallineno; eval 'true\n. ./s9.zsh'", "./s9.zsh:4\nzsh:2\nG:4\n", "", 0),
		("true\nemulate sh -c '(. ./s5.zsh)'", "A:2\nS:3\nC:4\n./s5.zsh:5:5:./s5.zsh\n", "", 0),
		(
			"true\nunsetopt evallineno; eval 'true\n. ./s4.zsh; echo after:$LINENO'",
			"A:2\nB:2\nafter:2\n",
			"",
			0,
		),
		(
			"true\n(unsetopt evallineno; eval '. ./s1.zsh'); true",
			"",
			"./s1.zsh:4: division by zero\n",
			0,
		),
		("true\n(emulate ksh -c 'true\n. ./s1.zsh'); true", "", "./s1.zsh:4: division by zero\n", 0),
		(
			"true\nemulate sh -c '. ./s2.zsh'",
			"./s2.zsh\nzsh:2\nzsh:2\n./s2.zsh:0\n./s2.zsh:4:4:./s2.zsh:1\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval '. ./s5.zsh'",
			"A:2\nS:3\nC:4\n./s5.zsh:5:5:./s5.zsh\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval '. ./s9.zsh; true'; g",
			"./s9.zsh:4\nzsh:2\nG:4\nzsh:2\nG:0\n",
			"",
			0,
		),
		(
			"true\n(emulate sh -c '. ./s3b.zsh'); true",
			"L1:2\nL2:3\nL2b:3\nL5:7\nF:11\nE:12\n",
			"./s3b.zsh:13: u: unset here\n",
			0,
		),
		(
			"true\n(unsetopt evallineno; eval '. ./s3b.zsh'); true",
			"L1:2\nL2:3\nL2b:3\nL5:7\nF:11\nE:12\n",
			"./s3b.zsh:13: u: unset here\n",
			0,
		),
		(
			"true\n(unsetopt evallineno\neval 'true\n. ./s1.zsh'); true",
			"",
			"./s1.zsh:4: division by zero\n",
			0,
		),
		(
			"true\neval '. ./s2.zsh'",
			"./s2.zsh\n(eval)\n(eval):1\nzsh:2\nzsh:2\nzsh:2\n./s2.zsh:0\nzsh:2\n./s2.zsh:3:3:./s2.\
			 zsh:2\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno\neval '. ./s2.zsh'",
			"./s2.zsh\nzsh:3\nzsh:3\n./s2.zsh:0\n./s2.zsh:4:4:./s2.zsh:1\n",
			"",
			0,
		),
		(
			"f() {\n  true\n  eval 'true\n. ./s2.zsh'\n}\ntrue\nf",
			"./s2.zsh\n(eval)\nf\n(eval):2\nf:2\nzsh:7\nzsh:4\nzsh:3\nzsh:7\n./s2.zsh:0\nzsh:3\nzsh:\
			 1\n./s2.zsh:3:3:./s2.zsh:3\n",
			"",
			0,
		),
		("true\nunsetopt evallineno\neval '. ./s4.zsh'", "A:2\nB:2\n", "", 0),
		(
			"true\nunsetopt evallineno\neval '. ./s5.zsh'",
			"A:2\nS:3\nC:4\n./s5.zsh:5:5:./s5.zsh\n",
			"",
			0,
		),
		(". ./d1.zsh; echo st=$?", "dot:1\nst=0\n", "(eval):2: division by zero\n", 0),
		(". ./d2.zsh; echo st=$?", "dot:1\nst=0\n", "./d2.zsh:3: division by zero\n", 0),
		(". ./d3.zsh", "(eval):2:5:./d3.zsh\ng:2:3:./d3.zsh\n", "", 0),
		(". ./d4.zsh; echo st=$?", "dot:1\nst=0\n", "./d4.zsh:2: division by zero\n", 0),
		(
			". ./d5.zsh",
			"./d5.zsh:3\n./d5.zsh:6\nzsh:1\n./d5.zsh:3\n./d5.zsh:1\n./d5.zsh:0\nh:2\n./d5.zsh:6\nzsh:\
			 1\n(eval)\nh\n./d5.zsh\n./d5.zsh:8\nzsh:1\n./d5.zsh:1\n./d5.zsh:0\n./d5.zsh:8\nzsh:1\nh\\
			 \
			 n./d5.zsh\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval '. ./s8.zsh'",
			"s8:3\n",
			"./s8.zsh:4: parse error near `$(('\n",
			126,
		),
		(
			"f() { (print -l -- $functrace); print -l -- $functrace; }\nunsetopt evallineno; eval '. \
			 ./e1.zsh'",
			"./e1.zsh:2\nzsh:2\n./e1.zsh:2\nzsh:2\n",
			"",
			0,
		),
		("unsetopt evallineno; eval '. ./e2.zsh'", "./e2.zsh\n./e2.zsh\n./e2.zsh\n", "", 0),
		(
			"f() { (print -l -- $functrace $funcfiletrace) }\nunsetopt evallineno\ntrue\neval \
			 $'true\\n. ./e1.zsh'",
			"./e1.zsh:2\nzsh:4\n./e1.zsh:2\nzsh:4\n",
			"",
			0,
		),
		// Controls: the same at the join.
		(". ./s8.zsh", "s8:2\n", "./s8.zsh:4: parse error near `$(('\n", 126),
	]);
}

/// A subshell or command substitution in functions, one and two levels deep.
#[test]
fn forks_in_functions_keep_each_levels_definition_line() {
	check(&[
		(
			"f() {\n  true\n  (print -l -- $funcstack $funcsourcetrace $funcfiletrace; print -P \
			 %I)\n}\ntrue\nf",
			"f\nzsh:1\nzsh:6\n3\n",
			"",
			0,
		),
		(
			"f() {\n  true\n  (print -l -- $funcstack $funcsourcetrace $funcfiletrace; print -P \
			 %I:%i)\n}\ng() {\n  f\n}\ntrue\ng",
			"f\ng\nzsh:1\nzsh:5\nzsh:6\nzsh:9\n3:2\n",
			"",
			0,
		),
		(
			"f() {\n  true\n  print -l -- $(print -l -- $funcstack $funcsourcetrace $funcfiletrace \
			 $functrace; print -P %I:%i)\n}\ng() {\n  true\n  f\n}\ntrue\ng",
			"f\ng\nzsh:1\nzsh:5\nzsh:7\nzsh:10\ng:2\nzsh:10\n3:2\n",
			"",
			0,
		),
		(
			"f() {\n  true\n  echo $(print -l -- $funcsourcetrace $funcfiletrace; print -P \
			 %I)\n}\ntrue\nf",
			"zsh:1 zsh:6 3\n",
			"",
			0,
		),
		(
			"true\neval $'\\nf() {\\n  (print -l -- $funcsourcetrace; print -P %I)\\n}'\nf",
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
			"true\nunsetopt evallineno\neval $'\\nf() { print -l -- $funcsourcetrace; }'\nf",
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
			"true\nunsetopt evallineno\neval $'\\n() { print -l -- $funcsourcetrace; print -P %I }'",
			"zsh:3\n6\n",
			"",
			0,
		),
		(
			"true\neval $'true\\nf() {\\n  print -l -- $funcsourcetrace\\n  print -P %I:%i\\n}\\nf'",
			"zsh:4\nzsh:2\n6:2\n",
			"",
			0,
		),
		("true\nunsetopt evallineno\neval '. ./s10.zsh'", "./s10.zsh:6\n./s10.zsh:0\n13:7\n", "", 0),
		(
			"true\neval $'\\nf() {\\n  g() { print -l -- $funcsourcetrace; print -P %I }\\n  \
			 g\\n}'\nf",
			"zsh:5\nzsh:4\n5\n",
			"",
			0,
		),
		(
			"true\neval $'true\\nfunction f$((1+1)) {\\n  print -l -- $funcsourcetrace\\n}'\nf2",
			"zsh:4\n",
			"",
			0,
		),
		(
			"functions[f]=$'print -l -- $funcsourcetrace $LINENO\\nprint -P %x:%I:%i'; f; print -r \
			 -- \"[${functions_source[f]}]\"",
			":0\n1\n:2:2\n[]\n",
			"",
			0,
		),
		(
			"true\nunsetopt evallineno; eval $'\\n\\n\\n\\nf() { print -l -- $funcsourcetrace; }'\nf",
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
			"true\nunsetopt evallineno\neval $'true\\ntrue\\nf() {\\n  print -l -- \
			 $funcsourcetrace\\n  echo $((1/0))\\n}'\nf; echo st=$?",
			"zsh:3\n",
			"f:2: division by zero\n",
			1,
		),
		(
			"true\nunsetopt evallineno\neval $'true\\ntrue\\nfunction f {\\n  g() {\\n    print -l \
			 -- $funcsourcetrace\\n  }\\n  g\\n}'\nf",
			"zsh:4\nzsh:3\n",
			"",
			0,
		),
		(
			"functions[f]='print -l -- $funcsourcetrace'; functions[f]=$functions[f]; f; \
			 functions=(f $functions[f]); f",
			":0\n:0\n",
			"",
			0,
		),
		// Controls: the same at the join.
		("true\nemulate sh -c $'true\\nf() { print -l -- $funcsourcetrace; }'\nf", "zsh:2\n", "", 0),
		(
			"true\nunsetopt evallineno\neval $'true\\nf() {\\n  echo $((1/0))\\n}'\nf; echo st=$?",
			"",
			"f:1: division by zero\n",
			1,
		),
		(
			"true\neval $'true\\nf() {\\n  true\\n  echo L:$LINENO\\n  echo $((1/0))\\n}'\nf; echo \
			 st=$?",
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
			"true\neval $'true\\ntrue\\necho ${(%):-%I}${(%):-%I} $LINENO $(echo $LINENO)'",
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
			"eval $'true\\ntrue\\ng() { print -l -- $funcsourcetrace; }; print -P %I%I; g'",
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
		// Controls: the same at the join.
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
/// FUNCTION_ARGZERO until its return, else the shell's; the bottom level's
/// caller is `argzero` at the call. POSIX_ARGZERO makes `$0` read-only and the
/// shell's `argv[0]`.
#[test]
fn zero_assignment_names_the_bottom_caller() {
	check(&[
		("0=changed; eval 'print -P %x; print -l -- $functrace'", "changed\nchanged:1\n", "", 0),
		(
			"0=changed; f() { print -l -- $functrace $funcfiletrace; print -P %x; echo $0 }; f; echo \
			 $0",
			"changed:1\nchanged:1\nzsh\nf\nchanged\n",
			"",
			0,
		),
		(
			"0=changed; (print -P %x%N; eval 'print -P %x; print -l -- $funcstack $functrace')",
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
		(". ./e3.zsh; echo $0", "dotted\nzsh\n", "", 0),
		(
			"setopt nofunctionargzero; f() { 0=y; print -l -- $functrace }; f; echo $0",
			"zsh:1\ny\n",
			"",
			0,
		),
		("eval '0=y; print -l -- $functrace; print -P %x'; echo $0", "zsh:1\nzsh\ny\n", "", 0),
		("f() { (0=sub; echo $0); echo $0 }; f", "sub\nf\n", "", 0),
		("setopt nofunctionargzero; . ./e3.zsh; echo $0", "dotted\ndotted\n", "", 0),
		("f() { emulate -L sh; 0=x; echo $0 }; f; echo $0", "x\nzsh\n", "", 0),
		("() { 0=anon; echo $0 }; echo $0", "anon\nzsh\n", "", 0),
		// Controls: the same at the join.
		(
			"f() { 0=inner; print -l -- $functrace; g }; g() { print -l -- $functrace }; f",
			"zsh:1\nf:0\nzsh:1\n",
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
		host.fs.add_dir("/w");
		let init = ShellInit {
			mode: ModeId::Zsh,
			argv0: "./sc1.zsh".into(),
			cwd: "/w".into(),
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
