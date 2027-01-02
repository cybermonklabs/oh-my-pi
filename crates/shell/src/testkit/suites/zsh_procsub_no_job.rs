//! zsh parity: a process substitution where zsh runs a sublist without a
//! job, and the status each construct comes to once an error stops the
//! list.
//!
//! zsh 5.9 runs a sublist that is one pipeline which is not complex (an
//! assignment-only command, `[[ ]]`, `(( ))`, a compound command whose
//! parts are all such, a function definition; parse.c 733-759) through
//! `execsimple`, which sets `thisjob` to -1 (exec.c 1238-1286). `<(…)`,
//! `>(…)` and `=(…)` expanded there fail with `process substitution <rest
//! of the word> cannot be used here` (exec.c 4826, 4977) and set
//! `errflag`. `time` skips such a pipeline (it does not run, and the status
//! is 0), `nocorrect` makes its own pipeline complex (parse.c 1841-1843),
//! and an and-or list put in the background runs every pipeline but the
//! last in the foreground.
//!
//! zsh expands a simple command's words, then makes its redirections, then
//! expands its assignments (exec.c 3570-4145): an assignment statement's,
//! a command's prefix ones, and a typeset-family builtin's words from its
//! first assignment argument on (`postassigns`, which `$_` never takes).
//! They read and write through the redirections, and so does an error's
//! message.
//!
//! With `errflag` set, zsh stops the list where it is: a reached `&&` or
//! `||` element gives 1 after a pipeline that is not complex, else the
//! status it had; a loop, `if`, `case` or `[[ ]]` comes to the status its
//! remaining tests give with `errflag` set (math is 0, a pattern matches
//! only its plain text, a bad pattern gives 2); a function returns that
//! status; `eval` gives 1 for 0 and `.` gives 126.
//!
//! Each zsh row is zsh 5.9's output for `zsh -f -c SCRIPT`, each bash row
//! bash 5.3.0's for `bash -c SCRIPT`, on a Linux engine. The rows after
//! "Controls" in each test were already right before the change.

#![allow(
	clippy::literal_string_with_formatting_args,
	reason = "zsh parameter expansions and brace groups are fixture text, not Rust formatting"
)]

use crate::{
	bash::{EngineConfig, ModeId, Platform, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// zsh's message for `<(echo c)` where it cannot start.
const NOT_HERE_C: &str = "zsh:1: process substitution <(echo c) cannot be used here\n";

/// zsh's message for `<(echo a)` where it cannot start.
const NOT_HERE_A: &str = "zsh:1: process substitution <(echo a) cannot be used here\n";

/// zsh's message for `$((1/0))`.
const DIV0: &str = "zsh:1: division by zero\n";

/// Every `(script, stdout, stderr, status)` row run in `mode` as `argv0 -c`
/// on an engine for `platform`, plainly and with the shell externalized and
/// restored after every op and after every third; the mismatches together.
fn check_on(mode: ModeId, argv0: &str, platform: Platform, rows: &[(&str, &str, &str, i32)]) {
	let mut bad = Vec::new();
	for &(src, out, err, status) in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let init = ShellInit { mode, argv0: argv0.into(), ..skeleton_init(&[]) };
			let cfg = EngineConfig { platform, ..EngineConfig::default() };
			let mut rig = Rig::with_config(FakeHost::new(), init, cfg);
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

/// [`check_on`] for zsh rows on Linux.
fn check(rows: &[(&str, &str, &str, i32)]) {
	check_on(ModeId::Zsh, "zsh", Platform::Linux, rows);
}

/// A process substitution in a word of a `for`, `case`, `[[ ]]`, `repeat`
/// or `if` whose sublist is not complex fails, with the rest of the word in
/// the message; nothing after it in the list runs.
#[test]
fn a_process_substitution_in_a_sublist_without_a_job_fails() {
	check(&[
		("[[ <(echo c) = /* ]]; echo end", "", NOT_HERE_C, 1),
		("[[ x = <(echo c) ]]; echo end", "", NOT_HERE_C, 2),
		("[[ -z <(echo c) ]]", "", NOT_HERE_C, 1),
		("[[ -n <(echo c) && -n x ]] && echo in; echo end $?", "", NOT_HERE_C, 1),
		("[[ -n x && -n <(echo c) ]] && echo in; echo end $?", "", NOT_HERE_C, 1),
		("[[ ! -n <(echo c) ]] && echo in; echo end $?", "", NOT_HERE_C, 1),
		("[[ ( -n <(echo c) ) ]] && echo in; echo end $?", "", NOT_HERE_C, 1),
		(
			"[[ $(echo hi >&2) = <(echo c) ]]; echo end",
			"",
			"hi\nzsh:1: process substitution <(echo c) cannot be used here\n",
			2,
		),
		(
			"[[ -n <(echo c)<(echo d) ]]; echo end",
			"",
			"zsh:1: process substitution <(echo c)<(echo d) cannot be used here\n",
			0,
		),
		("[[ -n a<(echo c) ]]; echo end", "", NOT_HERE_C, 0),
		(
			"[[ -n <(echo $HOME) ]]; echo end",
			"",
			"zsh:1: process substitution <(echo $HOME) cannot be used here\n",
			0,
		),
		(
			"x=a; [[ -n <(echo \"$x\") ]]; echo end",
			"",
			"zsh:1: process substitution <(echo \"$x\") cannot be used here\n",
			0,
		),
		("[[ -n <(echo c) ]]; echo end $?\n[[ -n <(echo c) ]] || echo or", "", NOT_HERE_C, 0),
		("print -r -- ${#:-a}; [[ -n <(echo c) ]]; print after", "1\n", NOT_HERE_C, 0),
		("[[ -n <(echo c) ]]; echo $? >&2", "", NOT_HERE_C, 0),
		("true && [[ -n <(echo c) ]] && echo in; echo end", "", NOT_HERE_C, 1),
		(
			"for i in <(print ran >&2); do x=1; done; print out:$?:${x-unset}",
			"",
			"zsh:1: process substitution <(print ran >&2) cannot be used here\n",
			1,
		),
		(
			"f(){ for i in <(print ran >&2); do x=1; done; }; f; print out:$?:${x-unset}",
			"",
			"f: process substitution <(print ran >&2) cannot be used here\n",
			1,
		),
		("for i in <(echo a); do [[ -n $i ]]; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do (( 1 )); done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a) >(cat) =(echo b); do x=1; done; echo out:$?", "", NOT_HERE_A, 1),
		(
			"for i in =(echo b); do x=1; done; echo out:$?",
			"",
			"zsh:1: process substitution =(echo b) cannot be used here\n",
			1,
		),
		(
			"for i in >(cat); do x=1; done; echo out:$?",
			"",
			"zsh:1: process substitution >(cat) cannot be used here\n",
			1,
		),
		("for i in a <(echo a); do x=$i; done; echo out:$?:$x", "", NOT_HERE_A, 1),
		("for i in <(echo a); do x=1; y=2; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do x=1 && y=2; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do for j in b; do x=1; done; done; echo out:$?", "", NOT_HERE_A, 1),
		(
			"for i in $(echo a >&2) <(echo b); do x=1; done; echo out:$?",
			"",
			"a\nzsh:1: process substitution <(echo b) cannot be used here\n",
			1,
		),
		(
			"for i in <(echo b)$(echo a >&2); do x=1; done; echo out:$?",
			"",
			"zsh:1: process substitution <(echo b)$(echo a >&2) cannot be used here\n",
			1,
		),
		("false; for i in <(echo c); do x=1; done", "", NOT_HERE_C, 1),
		("false; repeat <(echo c) x=1", "", NOT_HERE_C, 1),
		(
			"f(){ true && for i in <(print ran >&2); do x=1; done; }; f; print out:$?:${x-unset}",
			"",
			"f: process substitution <(print ran >&2) cannot be used here\n",
			1,
		),
		("for i in <(echo a); do x=$(echo <(echo b)); done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do { x=1 } always { y=1 }; done; echo out:$?", "", NOT_HERE_A, 1),
		(
			"for i in <(echo a); do if (( 1 )); then x=1; elif [[ a = a ]]; then y=1; else z=1; fi; \
			 done; echo out:$?",
			"",
			NOT_HERE_A,
			1,
		),
		("for i in <(echo a); do while (( 0 )); do x=1; done; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do repeat 1 x=1; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do case a in a) x=1;; esac; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do f() { echo hi; }; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do () { echo hi }; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do until (( 1 )); do x=1; done; done; echo out:$?", "", NOT_HERE_A, 1),
		("for ((i=0;i<1;i++)); do [[ -n <(echo a) ]]; done; echo out:$?", "", NOT_HERE_A, 1),
		("for ((i=0;i<1;i++)); do [[ -n <(echo a) ]]; : ; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do x=1 && y=2 || z=3; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do x+=1; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do x=\"<(echo b)\"; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do x=${y:-<(echo b)}; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do x=; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); do ; done; echo out:$?", "", NOT_HERE_A, 1),
		("for i in <(echo a); { x=1 }; echo out:$?", "", NOT_HERE_A, 1),
		("for i (<(echo a)) x=1; echo out:$?", "", NOT_HERE_A, 1),
		("foreach i (<(echo a))\nx=1\nend\necho out:$?", "", NOT_HERE_A, 1),
		("case <(echo a) in /*) x=1;; esac; print out:$?:${x-unset}", "", NOT_HERE_A, 0),
		("case x in x) [[ -n <(echo c) ]];; esac; print out:$?", "", NOT_HERE_C, 0),
		("case x in <(echo a)) y=1;; *) x=1;; esac; print out:$?:$x", "", NOT_HERE_A, 0),
		("case <(echo a) in /*) ;; esac; echo out:$?", "", NOT_HERE_A, 0),
		("while [[ -n <(echo c) ]]; do break; done; echo end", "", NOT_HERE_C, 1),
		("repeat 1 [[ -n <(echo c) ]]; echo end $?", "", NOT_HERE_C, 1),
		("while [[ -n <(echo c) ]]; do x=1; break; done; echo end", "", NOT_HERE_C, 1),
		("if true; then [[ -n <(echo c) ]]; fi; echo end $?", "", NOT_HERE_C, 0),
		("if true; then [[ -n <(echo c) ]]; echo in; fi; echo end $?", "", NOT_HERE_C, 0),
		("[[ -n <(echo c) ]]; [[ -n <(echo d) ]]; echo end", "", NOT_HERE_C, 0),
		("if [[ -n x ]]; then [[ -n <(echo c) ]]; else :; fi; echo end $?", "", NOT_HERE_C, 0),
		("function <(echo a) { x=1 }; echo out:$?", "", NOT_HERE_A, 1),
		("function a<(echo a) { x=1 }; echo out:$?", "", NOT_HERE_A, 1),
		("function f <(echo a) { x=1 }; echo out:$?; whence -w f", "", NOT_HERE_A, 1),
		// Controls.
		("[[ -n \"<(echo c)\" ]] && echo lit; echo end", "lit\nend\n", "", 0),
		("echo a | [[ -n <(echo c) ]] && echo in; echo end", "in\nend\n", "", 0),
		("[[ -n x || -n <(echo c) ]] && echo in; echo end $?", "in\nend 0\n", "", 0),
		("f(){ for i in <(print a); do print got; done; }; f; print out:$?", "got\nout:0\n", "", 0),
		("for i in <(echo a); do :; done; echo out:$?", "out:0\n", "", 0),
		("for i in <(echo a); do x=1; done >/dev/null; echo out:$?:$x", "out:0:1\n", "", 0),
		("for i in <(echo a); do x=1; done &\nwait; echo out:$?", "out:0\n", "", 0),
		("case <(echo a) in /*) print got;; esac; print out:$?", "got\nout:0\n", "", 0),
		("case <(echo a) in x) print got;; esac; print out:$?", "out:0\n", "", 0),
		("case x in <(echo a)) print m;; *) x=1;; esac; print out:$?", "out:0\n", "", 0),
		("x=${:-<(echo a)}; print ${x%/*}", "<(echo a)\n", "", 0),
		("x=${y:-<(echo a)}; print ${x%/*}", "<(echo a)\n", "", 0),
		("() { echo ${#:-<(echo c)} }; echo end $?", "9\nend 0\n", "", 0),
		("f() { echo in $# }; f <(echo c); echo end", "in 1\nend\n", "", 0),
		("[[ -n <(echo c) ]] 2>/dev/null && echo in; echo end", "in\nend\n", "", 0),
		(
			"noglob [[ -n <(echo c) ]] && echo in; echo end",
			"end\n",
			"zsh:1: command not found: [[\n",
			0,
		),
		("for i in <(echo a); do nocorrect x=1; done; echo out:$?", "out:0\n", "", 0),
		("for i in <(echo a); do x=(1); done; echo out:$?", "out:0\n", "", 0),
		("for i in <(echo a); do x=<(echo b); done; echo out:$?", "out:0\n", "", 0),
		("y='<(echo a)'; x=${(e)y}; print ${x%/*}", "<(echo a)\n", "", 0),
		("y='<(echo a)'; print ${(e)y%/*}", "<(echo a)\n", "", 0),
		("for i in <(echo a); do () { echo hi } a; done; echo out:$?", "hi\nout:0\n", "", 0),
		(
			"for i in <(echo a); do x=1 & done; wait; echo out:$?",
			"",
			"zsh:1: parse error near `&'\n",
			1,
		),
		("for i in <(echo a); do ! x=1; done; echo out:$?", "out:1\n", "", 0),
		("for i in <(echo a); do x=1 | y=2; done; echo out:$?", "out:0\n", "", 0),
		("for i in <(echo a); do (x=1); done; echo out:$?", "out:0\n", "", 0),
		("for i in <(echo a); do x=1 2>/dev/null; done; echo out:$?", "out:0\n", "", 0),
		("for i in <(echo a); do local x=1; done; echo out:$?", "out:0\n", "", 0),
		(
			"for i in <(echo a); do {x}>/dev/null; done; echo out:$?",
			"out:127\n",
			"zsh:1: command not found: x\n",
			0,
		),
		("for i in <(echo a); do x+=<(echo b); done; echo out:$?", "out:0\n", "", 0),
		("for i in <(echo a); do x==(echo b); done; echo out:$?", "out:0\n", "", 0),
		("read l < <(echo hi); echo $l", "hi\n", "", 0),
		("x=<(echo a); [[ $x = /*/<-> ]] && echo path", "path\n", "", 0),
		("for i in <(echo a); do [[ $i = /*/<-> ]] && echo path; done", "path\n", "", 0),
		("print -r -- ${${$(print <(echo b))%/*}:+dir}", "dir\n", "", 0),
		("function <(echo a) { x=1 } >/dev/null; echo out:$?", "out:0\n", "", 0),
		("x=<(echo a) 2>/dev/null; print ${x:+set}", "set\n", "", 0),
		("f() { :; } <(echo a); echo out:$?", "", "zsh:1: parse error near `<(echo a)'\n", 1),
		("() { echo in } <(echo a); echo out:$?", "in\nout:0\n", "", 0),
	]);
}

/// The error ends the list the way zsh ends it in a function, an anonymous
/// function, `eval`, a subshell, a command substitution, an always-block
/// and under `errexit`.
#[test]
fn the_error_ends_the_list_as_in_zsh() {
	check(&[
		(
			"() { [[ -n <(echo c) ]] && echo in }; echo end $?",
			"",
			"(anon): process substitution <(echo c) cannot be used here\n",
			1,
		),
		(
			"() { [[ -n <(echo c) ]] && echo in } a; echo end $?",
			"",
			"(anon): process substitution <(echo c) cannot be used here\n",
			1,
		),
		(
			"function { [[ -n <(echo c) ]] && echo in } a; echo end $?",
			"",
			"(anon): process substitution <(echo c) cannot be used here\n",
			1,
		),
		("[[ -n <(echo c) ]]\necho next $?", "", NOT_HERE_C, 0),
		("setopt errexit; [[ -n <(echo c) ]] || echo or; echo end", "", NOT_HERE_C, 0),
		(
			"f() { [[ -n <(echo c) ]]; echo after-in-f }; f; echo after:$?",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"f() { [[ -n <(echo c) ]]; echo after-in-f }; f\necho after:$?",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"eval '[[ -n <(echo c) ]]'; echo after:$?",
			"after:1\n",
			"(eval):1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"eval '[[ -n <(echo c) ]]'\necho after:$?",
			"after:1\n",
			"(eval):1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		("{ [[ -n <(echo c) ]] } always { echo always:$? }; echo after", "always:0\n", NOT_HERE_C, 1),
		(
			"{ [[ -n <(echo c) ]] } always { echo always:$? }\necho after:$?",
			"always:0\n",
			NOT_HERE_C,
			1,
		),
		("x=$( [[ -n <(echo c) ]] ); echo st:$?", "st:0\n", NOT_HERE_C, 0),
		("( [[ -n <(echo c) ]] ); echo st:$?", "st:0\n", NOT_HERE_C, 0),
		(
			"f() { [[ -n <(echo c) ]] }; f || echo or:$?; echo end",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"f() { [[ -n <(echo c) ]] }; f || echo or:$?\necho next:$?",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"setopt errexit\n[[ -n <(echo c) ]]\necho next:$?",
			"",
			"zsh:2: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"eval '[[ -n <(echo c) ]]' || echo or:$?; echo end",
			"or:1\nend\n",
			"(eval):1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"f() { eval '[[ -n <(echo c) ]]'; echo inf:$? }; f; echo end:$?",
			"inf:1\nend:0\n",
			"(eval):1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"f(){ [[ -n <(echo c) ]] }; f; echo st:$?",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"f(){ [[ -z <(echo c) ]] }; f",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			1,
		),
		(
			"f(){ [[ -n <(echo c) ]] }; f && echo in",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			1,
		),
		(
			"eval '[[ -n <(echo c) ]]'; echo st:$?",
			"st:1\n",
			"(eval):1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"eval '[[ -z <(echo c) ]]'; echo st:$?",
			"st:1\n",
			"(eval):1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"eval '[[ x = <(echo c) ]]'; echo st:$?",
			"st:2\n",
			"(eval):1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		("{ [[ -n <(echo c) ]] } && echo in; echo end $?", "", NOT_HERE_C, 1),
		("for i in a; do [[ -n <(echo c) ]]; done", "", NOT_HERE_C, 1),
		(
			". /dev/stdin <<<'[[ -n <(echo c) ]]'; echo st:$?",
			"st:126\n",
			"/dev/stdin:1: process substitution <(echo c) cannot be used here\n",
			0,
		),
		(
			"f(){ i=0; until [[ $i = 1 ]] && [[ -n <(echo c) ]]; do i=1; (exit 7); done }; eval 'f \
			 && echo in'; echo end:$?",
			"end:7\n",
			"f: process substitution <(echo c) cannot be used here\n",
			0,
		),
		("emulate sh -c '[[ -n <(echo c) ]]' 2>/dev/null; echo end $?", "end 1\n", "", 0),
		(". /dev/stdin <<<'[[ -n <(echo c) ]]' 2>/dev/null; echo st:$?", "st:126\n", "", 0),
		("x=$( [[ -n <(echo c) ]]; echo no ); echo st:$? $x", "st:0\n", NOT_HERE_C, 0),
		("x=$( [[ -z $((1/0)) ]] ); echo st:$?", "st:0\n", DIV0, 0),
		("echo $( [[ -n <(echo c) ]] ) st:$?", "st:0\n", NOT_HERE_C, 0),
		("x=$(false; [[ -n <(echo c) ]]); echo st:$?", "st:0\n", NOT_HERE_C, 0),
		// Controls.
		("f(){ return 3 && echo after:$?; echo next; }; f; echo st:$?", "st:3\n", "", 0),
		("f(){ return 3 || echo after:$?; echo next; }; f; echo st:$?", "st:3\n", "", 0),
		("f(){ return 0 && echo a:$?; echo next; }; f; echo st:$?", "st:0\n", "", 0),
		("f(){ true && return 0 && echo a; echo next; }; f; echo st:$?", "st:0\n", "", 0),
		("x=$( [[ -z <(echo c) ]] ); echo st:$?", "st:1\n", NOT_HERE_C, 0),
		("x=$( [[ -n $((1/0)) ]] ); echo st:$?", "st:1\n", DIV0, 0),
		("x=$(echo $((1/0))); echo st:$?", "st:1\n", DIV0, 0),
		("x=$( (exit 3); echo $((1/0)) ); echo st:$?", "st:3\n", DIV0, 0),
		("( [[ -z <(echo c) ]] ); echo st:$?", "st:1\n", NOT_HERE_C, 0),
		("( (exit 3); echo $((1/0)) ); echo st:$?", "st:3\n", DIV0, 0),
		("x=$(x=$((1/0))); echo st:$?", "st:1\n", DIV0, 0),
	]);
}

/// After an error in a word, a command ends with the status zsh leaves:
/// the previous one where it was nonzero, else 1; a `typeset` of an
/// assignment keeps the previous status even when it is 0. A command
/// substitution before the error sets that status.
#[test]
fn the_status_after_an_error_is_the_one_zsh_leaves() {
	check(&[
		("typeset x=$((1/0))", "", DIV0, 0),
		("(exit 3); echo $((1/0))", "", DIV0, 3),
		("(exit 3); typeset x=$((1/0))", "", DIV0, 3),
		("(exit 3); echo hi $((1/0))", "", DIV0, 3),
		("(exit 3); $((1/0))", "", DIV0, 3),
		("(exit 3); typeset x=$((1/0)) && echo in", "", DIV0, 3),
		("(exit 3); typeset x=$((1/0)) || echo in", "", DIV0, 3),
		("(exit 3); echo hi $((1/0)); echo no", "", DIV0, 3),
		("(exit 3); print -r -- $((1/0)) || echo or", "", DIV0, 3),
		("(exit 3); typeset x=$((1/0)) y=1; echo $y", "", DIV0, 3),
		("(exit 3); local x=$((1/0)); echo no", "", DIV0, 3),
		("(exit 3); export x=$((1/0)); echo no", "", DIV0, 3),
		("(exit 3); builtin typeset x=$((1/0))", "", DIV0, 3),
		(
			"{ (exit 13); print $((1/0)); } always { print A:$?:$TRY_BLOCK_ERROR; }",
			"A:13:1\n",
			DIV0,
			13,
		),
		(
			"{ (exit 13); local y=$((1/0)); } always { print A:$?:$TRY_BLOCK_ERROR; }",
			"A:13:1\n",
			DIV0,
			13,
		),
		(
			"f(){ print f; }; { (exit 13); f $((1/0)); } always { print A:$?:$TRY_BLOCK_ERROR; }",
			"A:13:1\n",
			DIV0,
			13,
		),
		("{ (exit 13); $((1/0)); } always { print A:$?:$TRY_BLOCK_ERROR; }", "A:13:1\n", DIV0, 13),
		("(exit 13); print $((1/0)); print after:$?", "", DIV0, 13),
		(
			"{ (exit 13); print $(exit 5) $((1/0)); } always { print A:$?:$TRY_BLOCK_ERROR; }",
			"A:5:1\n",
			DIV0,
			5,
		),
		// Controls.
		("[[ -n $((1/0)) ]]", "", DIV0, 1),
		("false; typeset x=$((1/0))", "", DIV0, 1),
		("false; local x=$((1/0))", "", DIV0, 1),
		("false; x=$((1/0))", "", DIV0, 1),
		("false; x=$((1/0)) y=2; echo ${y-unset}", "", DIV0, 1),
		("f(){ false; typeset x=$((1/0)) }; f", "", "f: division by zero\n", 1),
		("x=$((1/0))", "", DIV0, 1),
		("(exit 3); x=$((1/0)) echo hi", "", DIV0, 1),
		("(exit 3); echo hi >$((1/0))", "", DIV0, 1),
		("(exit 3); [[ -n $((1/0)) ]] && echo in", "", DIV0, 1),
		("(exit 3); x=$((1/0)) && echo in", "", DIV0, 1),
		("false; (( 1/0 ))", "", DIV0, 2),
		("false; for i in $((1/0)); do :; done", "", DIV0, 1),
		("false; repeat $((1/0)) x=1", "", DIV0, 1),
		("{ (exit 13); x=$((1/0)); } always { print A:$?:$TRY_BLOCK_ERROR; }", "A:1:1\n", DIV0, 1),
		(
			"{ (exit 13); x=$((1/0)) print hi; } always { print A:$?:$TRY_BLOCK_ERROR; }",
			"A:1:1\n",
			DIV0,
			1,
		),
	]);
}

/// The message of an error goes out through the redirections of the
/// command or compound command it stopped, which were in force: zsh makes
/// them before it runs the compound command or tests the `[[ ]]`, and
/// before it expands a command's assignments.
#[test]
fn the_message_of_an_error_goes_through_the_redirections_in_force() {
	check(&[
		("{ [[ -n $((1/0)) ]] } 2>/dev/null; echo end", "", "", 1),
		("for i in $((1/0)); do :; done 2>/dev/null; echo end", "", "", 1),
		("false; [[ -n $((1/0)) ]] 2>/dev/null", "", "", 1),
		("[[ -n $((1/0)) ]] 2>/dev/null || echo or; echo end $?", "", "", 1),
		("case $((1/0)) in *) ;; esac 2>/dev/null; echo end", "", "", 0),
		("{ echo $((1/0)) } 2>/dev/null; echo end", "", "", 1),
		("while [[ -n $((1/0)) ]]; do :; done 2>/dev/null; echo end", "", "", 0),
		("if [[ -n $((1/0)) ]]; then :; fi 2>/dev/null; echo end", "", "", 1),
		("[[ -n $((1/0)) ]] 2>&1; echo end", "zsh:1: division by zero\n", "", 1),
		(
			"{ [[ -n <(echo c) ]] } 2>&1; echo end $?",
			"zsh:1: process substitution <(echo c) cannot be used here\n",
			"",
			0,
		),
		("{ time y=$((1/0)) true } 2>/dev/null; echo end $?", "", "", 1),
		("{ time print $((1/0)) } 2>/dev/null; echo end $?", "", "", 1),
		("{ time ! [[ -n $((1/0)) ]] } 2>/dev/null; echo end $?", "", "", 1),
		("{ time { [[ -n $((1/0)) ]]; echo in } } 2>/dev/null; echo end $?", "", "", 1),
		("x=$((1/0)) 2>/dev/null; echo end", "", "", 1),
		("x=$((1/0)) y=1 2>/dev/null; echo end", "", "", 1),
		("typeset x=$((1/0)) 2>/dev/null; echo end", "", "", 0),
		("local x=$((1/0)) 2>/dev/null; echo end", "", "", 0),
		("export x=$((1/0)) 2>/dev/null; echo end", "", "", 0),
		("typeset x=$((1/0)) 2>&1; echo end", "zsh:1: division by zero\n", "", 0),
		("x=$((1/0)) 2>&1; echo end", "zsh:1: division by zero\n", "", 1),
		(
			"typeset a=$(print -u2 E7) b=$((1/0)) 2>&1; print st:$?",
			"E7\nzsh:1: division by zero\n",
			"",
			0,
		),
		(
			"{ (exit 4); typeset a=1 $((1/0)) 2>&1; } always { print A:$?; }",
			"zsh:1: division by zero\nA:4\n",
			"",
			4,
		),
		// Controls.
		("echo $((1/0)) 2>/dev/null; echo end", "", DIV0, 1),
		("(( 1/0 )) 2>/dev/null; echo end", "end\n", "", 0),
		("repeat $((1/0)) : 2>/dev/null; echo end", "", DIV0, 1),
	]);
}

/// After an error, the rest of a `[[ ]]` is tested with `errflag` set: math
/// is 0, a pattern matches only its plain text, an unknown option gives 3.
#[test]
fn the_rest_of_a_cond_after_an_error_is_tested_as_in_zsh() {
	check(&[
		("[[ -z $((1/0)) ]]", "", DIV0, 0),
		("false; [[ -n <(echo c) ]]", "", NOT_HERE_C, 0),
		("false; [[ <(echo c) = x ]]", "", NOT_HERE_C, 1),
		("false; [[ x = <(echo c) ]]", "", NOT_HERE_C, 2),
		("[[ -n <(echo c) && -n x ]]", "", NOT_HERE_C, 0),
		("[[ -n <(echo c) && x = x ]]", "", NOT_HERE_C, 0),
		("[[ -n <(echo c) && x = * ]]", "", NOT_HERE_C, 1),
		("[[ -n <(echo c) && x = x* ]]", "", NOT_HERE_C, 1),
		("x=hi; [[ -n <(echo c) && -n $x ]]", "", NOT_HERE_C, 0),
		("x=hi; [[ -n <(echo c) && -z $x ]]", "", NOT_HERE_C, 1),
		("[[ -z $((1/0))a ]]", "", DIV0, 0),
		("[[ x = <(echo c) ]] || { echo hi }", "", NOT_HERE_C, 2),
		("[[ x = <(echo c) ]] || echo hi", "", NOT_HERE_C, 2),
		("[[ -n <(echo c) && x = 'x' ]]", "", NOT_HERE_C, 0),
		("[[ -n <(echo c) && x = \\x ]]", "", NOT_HERE_C, 0),
		("[[ -n <(echo c) && 'x' = x ]]", "", NOT_HERE_C, 1),
		("[[ -n <(echo c) && x == x ]]", "", NOT_HERE_C, 0),
		("[[ -n <(echo c) && x != y ]]", "", NOT_HERE_C, 0),
		("[[ -n <(echo c) && x != x ]]", "", NOT_HERE_C, 1),
		("[[ -n <(echo c) ]] && [[ x = x ]]", "", NOT_HERE_C, 1),
		("(exit 5); [[ 1/0 -eq 0 ]]", "", DIV0, 0),
		("[[ -n $((1/0)) || -n x ]]", "", DIV0, 0),
		("[[ ! -n $((1/0)) ]]", "", DIV0, 0),
		("[[ -z $((1/0)) && 1 -eq 2 ]]", "", DIV0, 0),
		("[[ -z $((1/0)) && -o nosuchopt ]]", "", DIV0, 3),
		("[[ -z $((1/0)) && ( -n x || -z x ) ]]", "", DIV0, 0),
		("[[ -z $((1/0)) && -e / ]]", "", DIV0, 0),
		("[[ -z $((1/0)) && abc = abc ]]", "", DIV0, 0),
		("[[ -z $((1/0)) && a < b ]]", "", DIV0, 0),
		// Controls.
		("false; [[ $((1/0)) = x ]]", "", DIV0, 1),
		("false; [[ x = $((1/0)) ]]", "", DIV0, 1),
		("[[ -n $((1/0)) && -n x ]]", "", DIV0, 1),
		("[[ -z a$((1/0)) ]]", "", DIV0, 1),
		("(exit 5); [[ 1 -eq 1/0 ]]", "", DIV0, 1),
		("(exit 5); [[ 1/0 -ne 0 ]] || echo or", "", DIV0, 1),
		("[[ -n $((1/0)) || -z x ]]", "", DIV0, 1),
		("[[ -n $((1/0)) && 1 -eq 1 ]]", "", DIV0, 1),
		("[[ -z $((1/0)) && ! ( -n x ) ]]", "", DIV0, 1),
		("[[ -z $((1/0)) && -e /nonexistent ]]", "", DIV0, 1),
		("[[ -z $((1/0)) && x == [x] ]]", "", DIV0, 1),
		("[[ -z $((1/0)) && -t 0 ]]", "", DIV0, 1),
	]);
}

/// After an error in its word or a pattern, `case` tests the rest of its
/// patterns with `errflag` set; a matched arm runs nothing, and an empty
/// body sets 0.
#[test]
fn a_case_after_an_error_tests_its_patterns_as_in_zsh() {
	check(&[
		("false; case $((1/0)) in *) echo in;; esac", "", DIV0, 0),
		("false; case $((1/0)) in x) echo in;; esac", "", DIV0, 0),
		("false; case x in $((1/0))) ;; *) y=1;; esac", "", DIV0, 0),
		("false; case x in $((1/0))) ;; esac", "", DIV0, 0),
		("(exit 3); case $((1/0)) in *) ;; esac", "", DIV0, 0),
		("(exit 3); case $((1/0)) in '') echo in;; esac", "", DIV0, 3),
		("(exit 3); case $((1/0)) in \"\") echo in;; esac", "", DIV0, 3),
		(
			"(exit 3); case a in (<(echo a)|a) x=1;; esac; echo out:$?:$x",
			"",
			"zsh:1: process substitution <(echo a)|a cannot be used here\n",
			0,
		),
		("(exit 3); case a in ($((1/0))|a) x=1;; esac; echo out:$?:$x", "", DIV0, 0),
		("(exit 3); case a in b) ;; $((1/0))) ;; a) echo in;; esac", "", DIV0, 3),
		("(exit 3); case a in $((1/0))) ;& b) echo in;; esac", "", DIV0, 0),
		("(exit 3); case $((1/0)) in '') ;| *) echo in;; esac", "", DIV0, 0),
		("(exit 3); case a in [) ;; a) echo in;; esac; echo st:$?", "", "zsh:1: bad pattern: [\n", 3),
		("(exit 3); case $((1/0))a in a) echo in;; esac", "", DIV0, 0),
		("(exit 3); case $'x'$((1/0)) in x) echo in;; esac", "", DIV0, 0),
		(
			"case a in (<(echo a)|a) x=1;; esac; echo out:$?:$x",
			"",
			"zsh:1: process substitution <(echo a)|a cannot be used here\n",
			0,
		),
		("case a in (b|<(echo a)) x=1;; esac; echo out:$?:$x", "", NOT_HERE_A, 0),
		("case a in (a|<(echo a)) x=1;; esac; echo out:$?:$x", "", NOT_HERE_A, 0),
		("case a in (<(echo a)) x=1;; esac; echo out:$?:$x", "", NOT_HERE_A, 0),
		("(exit 3); case $((1/0)) in '') ;| x) echo in;; esac", "", DIV0, 0),
		("(exit 3); case $((1/0)) in '') ;; *) echo in;; esac", "", DIV0, 0),
		(
			"{ (exit 13); case $((1/0)) in *) print hi;; esac; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; }",
			"A:0:1\n",
			DIV0,
			1,
		),
		(
			"{ (exit 13); case x in y) ;; $((1/0))) ;; esac; } always { print A:$?:$TRY_BLOCK_ERROR; \
			 }",
			"A:0:1\n",
			DIV0,
			1,
		),
		(
			"{ case x in x) (exit 13); print $((1/0));; esac; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; }",
			"A:13:1\n",
			DIV0,
			13,
		),
		("(exit 13); case $((1/0)) in *) ;; esac", "", DIV0, 0),
		// Controls.
		("false; case <(echo c) in *) echo in;; esac", "in\n", "", 0),
		("(exit 3); case x in x) ;; $((1/0))) ;; esac; echo st:$?", "st:0\n", "", 0),
		("(exit 3); case x in '') ;| *) echo in;; esac; echo st:$?", "in\nst:0\n", "", 0),
		("(exit 3); case $((1/0)) in '') echo a;| *) echo in;; esac", "", DIV0, 3),
		(
			"{ (exit 13); case x in x) ;& $((1/0))) print fall;; esac; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; }",
			"fall\nA:0:0\n",
			"",
			0,
		),
	]);
}

/// A loop or `if` whose test or body fails comes to the status zsh gives,
/// in a function and an and-or list too.
#[test]
fn a_loop_or_if_after_an_error_comes_to_the_status_zsh_gives() {
	check(&[
		("false; while [[ -n $((1/0)) ]]; do break; done", "", DIV0, 0),
		("false; while [[ -n <(echo c) ]]; do break; done", "", NOT_HERE_C, 1),
		("false; while [[ -z <(echo c) ]]; do break; done", "", NOT_HERE_C, 0),
		("false; until [[ -n <(echo c) ]]; do break; done", "", NOT_HERE_C, 0),
		("false; until [[ -z <(echo c) ]]; do break; done", "", NOT_HERE_C, 1),
		("i=0; while [[ $i = 0 ]] && i=1 || [[ -z <(echo c) ]]; do false; done", "", NOT_HERE_C, 1),
		("i=0; until [[ $i = 1 ]] && [[ -n <(echo c) ]]; do i=1; (exit 7); done", "", NOT_HERE_C, 7),
		("false; while [[ -n $((1/0)) ]]; do break; done; echo st:$?", "", DIV0, 0),
		// Bounded: where `<(…)` works (before this change) the loop must end.
		("i=0; while (( i++ < 2 )); do (exit 5); [[ -z <(echo c) ]]; done", "", NOT_HERE_C, 1),
		("false; if [[ -n <(echo c) ]]; then echo in; fi", "", NOT_HERE_C, 0),
		("false; if [[ -z <(echo c) ]]; then echo in; fi", "", NOT_HERE_C, 1),
		("false; if [[ -z $((1/0)) ]]; then echo in; fi", "", DIV0, 0),
		("if [[ -n <(echo c) ]] && true; then echo in; fi", "", NOT_HERE_C, 1),
		(
			"(exit 4); if [[ -z <(echo c) ]]; then echo in; elif true; then echo el; fi",
			"",
			NOT_HERE_C,
			1,
		),
		("(exit 4); repeat 1 [[ -n <(echo c) ]]", "", NOT_HERE_C, 1),
		(
			"f(){ i=0; until [[ $i = 1 ]] && [[ -n <(echo c) ]]; do i=1; (exit 7); done }; f && echo \
			 in; echo end",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			7,
		),
		(
			"f(){ i=0; until [[ $i = 1 ]] && [[ -n <(echo c) ]]; do i=1; (exit 7); done }; true && f \
			 && echo in; echo end",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			7,
		),
		(
			"f(){ for i in a; do [[ -n <(echo c) ]]; done }; f || echo or; echo end",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			1,
		),
		(
			"f(){ i=0; while (( i++ < 2 )); do (exit 4); [[ -z <(echo c) ]]; done }; f && echo in; \
			 echo end",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			1,
		),
		(
			"f(){ i=0; while [[ $i = 0 ]] && i=1 || [[ -n $((1/0)) ]]; do (exit 6); done }; f && \
			 echo in; echo end",
			"",
			"f: division by zero\n",
			6,
		),
		(
			"g(){ f }; f(){ i=0; until [[ $i = 1 ]] && [[ -n <(echo c) ]]; do i=1; (exit 7); done }; \
			 g && echo in; echo end",
			"",
			"f: process substitution <(echo c) cannot be used here\n",
			7,
		),
		(
			"f(){ { i=0; until [[ $i = 1 ]] && [[ -n <(echo c) ]]; do i=1; (exit 7); done } always { \
			 echo al:$? } }; f && echo in; echo end",
			"al:7\n",
			"f: process substitution <(echo c) cannot be used here\n",
			7,
		),
		(
			"{ (exit 13); while [[ $((1/0)) = 1 ]]; do :; done; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; }",
			"A:0:1\n",
			DIV0,
			1,
		),
		(
			"{ i=0; while (( i++ < 2 )) && [[ $i != 2 || $((1/0)) = 1 ]]; do (exit 5); done; } \
			 always { print A:$?:$TRY_BLOCK_ERROR; }",
			"A:5:1\n",
			DIV0,
			5,
		),
		(
			"{ (exit 13); while print $((1/0)); do :; done; } always { print A:$?:$TRY_BLOCK_ERROR; }",
			"A:0:1\n",
			DIV0,
			1,
		),
		(
			"f(){ (exit 6); while [[ $((1/0)) = 1 ]]; do :; done; }; { f; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; }",
			"A:0:1\n",
			"f: division by zero\n",
			1,
		),
		("(exit 13); while [[ $((1/0)) = 1 ]]; do :; done", "", DIV0, 0),
		// Controls.
		("false; while [[ -z $((1/0)) ]]; do break; done", "", DIV0, 1),
		("i=0; while [[ $i = 0 ]] && i=1 || [[ -n $((1/0)) ]]; do false; done", "", DIV0, 1),
		("false; if [[ -n $((1/0)) ]]; then echo in; fi", "", DIV0, 1),
		(
			"f(){ i=0; until [[ $i = 1 ]] && [[ -n $((1/0))x ]]; do i=1; (exit 7); done; echo \
			 notreached }; f || echo or; echo end",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"{ (exit 13); until [[ $((1/0)) = 1 ]]; do :; done; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; }",
			"A:1:1\n",
			DIV0,
			1,
		),
		(
			"{ for i in 1 2; do (exit 4); while [[ $((1/0)) = 1 ]]; do :; done; done; } always { \
			 print A:$?:$TRY_BLOCK_ERROR; }",
			"A:1:1\n",
			DIV0,
			1,
		),
		(
			"{ (exit 13); if [[ $((1/0)) = 1 ]]; then :; fi; } always { print A:$?:$TRY_BLOCK_ERROR; \
			 }",
			"A:1:1\n",
			DIV0,
			1,
		),
	]);
}

/// `time` of a pipeline that is not complex runs nothing and gives 0 at
/// once; a function definition it times is not defined.
#[test]
fn time_of_a_pipeline_that_is_not_complex_runs_nothing() {
	check(&[
		("time [[ -n x ]]; echo end $?", "end 0\n", "", 0),
		("time [[ -n $((1/0)) ]]; echo end $?", "end 0\n", "", 0),
		("time (( 1/0 )); echo end $?", "end 0\n", "", 0),
		("time [[ -n $((1/0)) ]] && echo in; echo end $?", "in\nend 0\n", "", 0),
		("{ time [[ -n $((1/0)) ]] } 2>&1; echo end $?", "end 0\n", "", 0),
		("time x=$((1/0)); echo end $?", "end 0\n", "", 0),
		("time [[ -n <(echo c) ]] && echo in; echo end $?", "in\nend 0\n", "", 0),
		("time [[ -z x ]]; echo end $?", "end 0\n", "", 0),
		("time (( 0 )); echo end $?", "end 0\n", "", 0),
		("time [[ -n $((1/0)) ]]; echo end $?; [[ -n $((1/0)) ]]; echo after", "end 0\n", DIV0, 1),
		("time x=$((1/0)); echo end $? ${x-unset}", "end 0 unset\n", "", 0),
		("f(){ time [[ -n $((1/0)) ]]; echo in-f $?; }; f; echo end $?", "in-f 0\nend 0\n", "", 0),
		("time [[ -n ${x?unset} ]]; echo end $?", "end 0\n", "", 0),
		("time { [[ -n $((1/0)) ]] }; echo end $?", "end 0\n", "", 0),
		("time [[ -n $((1/0)) ]] || echo or; echo end $?", "end 0\n", "", 0),
		("time f(){ :; }; echo end $?", "end 0\n", "", 0),
		("time x=1; echo end $? $x", "end 0\n", "", 0),
		("time case $((1/0)) in *) echo in;; esac; echo end $?", "", DIV0, 0),
		("time typeset x=$((1/0)); echo end $?", "", DIV0, 0),
		("set -e; time [[ -n $((1/0)) ]]; echo end $?", "end 0\n", "", 0),
		("time while [[ -n $((1/0)) ]]; do break; done; echo end $?", "", DIV0, 0),
		("time x=1; echo ${x-unset}", "unset\n", "", 0),
		("time f(){ echo in; }; f; echo end $?", "end 127\n", "zsh:1: command not found: f\n", 0),
		("time () { echo anon }; echo end $?", "end 0\n", "", 0),
		("! time x=1; echo $? ${x-unset}", "1 unset\n", "", 0),
		("time repeat 2 x=1; echo ${x-unset}", "unset\n", "", 0),
		("time for i in a; do x=1; done; echo ${x-unset}", "unset\n", "", 0),
		("time x=1 && y=1; echo ${x-unset} ${y-unset}", "unset 1\n", "", 0),
		("f(){ time x=1; echo in-f ${x-unset}; }; f", "in-f unset\n", "", 0),
		("set -x; time x=1; echo ${x-unset}", "unset\n", "+zsh:1> echo unset\n", 0),
		("false; time x=1; echo $?", "0\n", "", 0),
		("x=0; y=1 && time x=1; echo $x", "0\n", "", 0),
		("time [[ -n <(echo c) ]]; echo end $?", "end 0\n", "", 0),
		("trap 'echo DBG' DEBUG; time x=1; echo e", "DBG\nDBG\ne\n", "", 0),
		("time (( x=1 )); echo ${x-unset}", "unset\n", "", 0),
		("time if x=1; then y=1; fi; echo ${x-unset}", "unset\n", "", 0),
		("eval 'time x=1'; echo ${x-unset} $?", "unset 0\n", "", 0),
		("time f(){ :; }; echo end $?; whence -w f", "end 0\nf: none\n", "", 1),
		("time x=1; echo end $? ${x-unset}", "end 0 unset\n", "", 0),
		("time [[ -z x ]]; echo end $?", "end 0\n", "", 0),
		("! time x=1; echo $? ${x-unset}", "1 unset\n", "", 0),
		("time [[ -n $((1/0)) ]]; echo end $?", "end 0\n", "", 0),
		("time { x=1 }; echo end $? $x", "end 0\n", "", 0),
		("time (( 0 )); echo end $?", "end 0\n", "", 0),
		("time [[ -n <(echo c) ]]; echo end $? 2>&1", "end 0\n", "", 0),
		// Controls.
		("time { [[ -n $((1/0)) ]]; echo in }; echo end $?", "", DIV0, 1),
		("time print $((1/0)); echo end $?", "", DIV0, 1),
		("time y=$((1/0)) true; echo end $?", "", DIV0, 1),
		("time ! [[ -n $((1/0)) ]]; echo end $?", "", DIV0, 1),
		("time true $((1/0)); echo end $?", "", DIV0, 1),
		("time /bin/echo $((1/0)); echo end $?", "", DIV0, 1),
		("time x=1 &\nwait; echo ${x-unset}", "", "zsh:1: parse error near `&'\n", 1),
		("{ time x=1 2>/dev/null } 2>/dev/null; echo end $? ${x-unset}", "end 0 1\n", "", 0),
		("{ time print hi } 2>/dev/null; echo end $?", "hi\nend 0\n", "", 0),
		("{ time { echo in } } 2>/dev/null; echo end $?", "in\nend 0\n", "", 0),
		("{ time false } 2>/dev/null; echo end $?", "end 1\n", "", 0),
		("{ time false || echo or $? } 2>/dev/null; echo end $?", "or 1\nend 0\n", "", 0),
	]);
}

/// An and-or list put in the background runs its pipelines but the last in
/// the shell: their assignments stay, and a process substitution there
/// fails.
#[test]
fn a_background_and_or_list_runs_all_but_its_last_pipeline_in_the_shell() {
	check(&[
		("x=0; x=1 && true &\nwait; echo $x", "1\n", "", 0),
		("x=0; { x=1; : } && true &\nwait; echo $x", "1\n", "", 0),
		("[[ -n <(echo c) ]] && echo in &\nwait; echo end", "", NOT_HERE_C, 0),
		("[[ -n x ]] && [[ -n <(echo c) ]] && echo in &\nwait; echo end", "", NOT_HERE_C, 0),
		("x=1 && true &!\necho $x; jobs", "1\n", "", 0),
		("f(){ x=1 && true & }; x=0; f; wait; echo $x", "1\n", "", 0),
		("x=0; ! x=1 && true &\nwait; echo $x", "1\n", "", 0),
		("[[ -n <(echo c) ]] && echo in &\nwait; echo end", "", NOT_HERE_C, 0),
		("x=1 && true &!\necho $x", "1\n", "", 0),
		("x=0; nocorrect x=1 && true &\nwait; echo $x", "1\n", "", 0),
		("f(){ x=1 && true &! }; x=0; f; echo $x", "1\n", "", 0),
		("x=0; x=1 && true & x=2 && true &\nwait; echo $x", "2\n", "", 0),
		("x=0; x=1 && true &\necho $x; wait", "1\n", "", 0),
		("x=0; [[ -n x ]] && x=1 && true &\nwait; echo $x", "1\n", "", 0),
		("x=0; x=1 && (( 1 )) && true &\nwait; echo $x", "1\n", "", 0),
		// Controls.
		("x=0; (exit 0) && x=1 &\nwait; echo $x", "", "zsh:1: parse error near `&'\n", 1),
		("x=0; x=1 && y=2 &\nwait; echo $x:${y-unset}", "", "zsh:1: parse error near `&'\n", 1),
		("sleep 0.3 && x=1 &\njobs; wait; echo ${x-unset}", "", "zsh:1: parse error near `&'\n", 1),
		("x=0; x=1 | true && true &\nwait; echo $x", "0\n", "", 0),
		("x=1 && exit 3 &\nwait $!; echo st:$?", "st:3\n", "", 0),
		("trap 'echo DBG' DEBUG; x=1 && true &\nwait", "DBG\nDBG\n", "", 0),
		("x=0; (exit 0) && x=1 &\nwait; echo $x", "", "zsh:1: parse error near `&'\n", 1),
	]);
}

/// `nocorrect` makes its own pipeline complex (parse.c 1841-1843), and so
/// the compound command around it, but no other pipeline of its list.
#[test]
fn nocorrect_makes_only_its_own_pipeline_complex() {
	check(&[
		("[[ -n <(echo c) ]] && nocorrect x=1; echo end $? ${x-unset}", "", NOT_HERE_C, 1),
		// Controls.
		("nocorrect x=1; echo out:$? $x", "out:0 1\n", "", 0),
		("for i in <(echo a); do nocorrect x=1; done; echo out:$?", "out:0\n", "", 0),
	]);
}

/// An assignment statement's assignments, a command's prefix ones and a
/// typeset-family builtin's words from its first assignment argument on
/// are expanded with the command's redirections in place; an error in
/// that last part leaves `$?`, and `$_` is the last word before it. The
/// trace still goes to the standard error from before the redirections.
#[test]
fn assignments_are_expanded_after_the_redirections() {
	check(&[
		("x=$(read -r l; print $l) <<<hi; print x:$x", "x:hi\n", "", 0),
		("typeset x=$(read -r l; print $l) <<<hi; print x:$x", "x:hi\n", "", 0),
		("x=$(read -r l; print $l) y=1 <<<hi; print x:$x y:$y", "x:hi y:1\n", "", 0),
		(
			"g(){ print in:$x; }; x=$(read -r l; print $l) g <<<hi; print out:$x",
			"in:hi\nout:\n",
			"",
			0,
		),
		("typeset a=$(print -u2 E1) 2>&1", "E1\n", "", 0),
		("x=$(print -u2 E2) true 2>&1", "E2\n", "", 0),
		("x=$(print -u2 E3) 2>&1", "E3\n", "", 0),
		("typeset a=1 $(print -u2 E5) 2>&1", "E5\n", "", 0),
		("typeset x=1 y=2 >/dev/null; print -r -- \"$_\"", "typeset\n", "", 0),
		("typeset x=1 y=2; print -r -- \"$_\"", "typeset\n", "", 0),
		("{ (exit 3); typeset a=$((1/0)) >/dev/null; } always { print A:$?; }", "A:3\n", DIV0, 3),
		("{ (exit 3); typeset a=$((1/0)); } always { print A:$?; }", "A:3\n", DIV0, 3),
		(
			"x=0; x=$(print 1) <nofile; print x:$x st:$?",
			"x:0 st:1\n",
			"zsh:1: no such file or directory: nofile\n",
			0,
		),
		(
			"x=$(print -u2 RAN) <nofile; print st:$?",
			"st:1\n",
			"zsh:1: no such file or directory: nofile\n",
			0,
		),
		("x=$(print -u2 E8) 2>&1 >/dev/null", "E8\n", "", 0),
		("export x=$(read -r l; print $l) <<<hi; print x:$x", "x:hi\n", "", 0),
		("g(){ local x=$(read -r l; print $l) <<<hi; print in:$x; }; g", "in:hi\n", "", 0),
		("{ (exit 5); typeset a=1 $((1/0)); } always { print A:$?; }", "A:5\n", DIV0, 5),
		(
			"typeset -a b=($(print -u2 E9; print 1) 2) 2>&1; print -r -- \"b:$b\"",
			"E9\nb:1 2\n",
			"",
			0,
		),
		("typeset a=1 b=$(print -u2 E10) 2>/dev/null; print end", "end\n", "", 0),
		("x=$(print -u2 E11) 2>/dev/null; print end", "end\n", "", 0),
		// Controls.
		("print $(print -u2 E4) 2>&1", "\n", "E4\n", 0),
		("typeset $(print -u2 E6; print -- -g) a=1 2>&1", "", "E6\n", 0),
		("{ (exit 3); x=$((1/0)) >/dev/null; } always { print A:$?; }", "A:1\n", DIV0, 1),
		("{ (exit 3); x=$((1/0)) true >/dev/null; } always { print A:$?; }", "A:1\n", DIV0, 1),
		("setopt xtrace; x=1 2>/dev/null", "", "+zsh:1> x=1 \n", 0),
		("setopt xtrace; typeset y=1 2>/dev/null", "", "+zsh:1> typeset y=1\n", 0),
		("setopt xtrace; y=1 true 2>/dev/null", "", "+zsh:1> y=1 +zsh:1> true\n", 0),
		("(( $(read -r l; print ${#l}) == 2 )) <<<hi; print st:$?", "st:0\n", "", 0),
	]);
}

/// zsh parses the body of a command or process substitution before it runs
/// any of it (exec.c 4633, 4807): a body that does not parse prints the
/// parser's message and `parse error in command substitution` (subst.c 401)
/// or `parse error in process substitution`, and the error ends the command
/// as any error in its words does, in a trap too.
#[test]
fn a_substitution_that_does_not_parse_ends_the_command() {
	check(&[
		(
			"echo $(if); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"trap 'echo $(if)' USR1; kill -USR1 $$; echo after; echo st=$?",
			"after\nst=0\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			0,
		),
		// The `kill` the signal came in sets its own status after the trap.
		(
			"trap 'echo $(if); echo in' USR1; kill -USR1 $$; echo after $?",
			"after 0\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			0,
		),
		(
			"TRAPUSR1() { echo $(if); echo in; }; kill -USR1 $$; echo after $?",
			"after 0\n",
			"TRAPUSR1: parse error near `if'\nTRAPUSR1: parse error in command substitution\n",
			0,
		),
		(
			"x=$(if); echo st=$? x=$x",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"f() { echo $(if); echo in; }; f; echo st=$?",
			"",
			"f: parse error near `if'\nf: parse error in command substitution\n",
			1,
		),
		(
			"echo a$(if)b $(echo c); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"eval 'echo $(if); echo in'; echo st=$?",
			"st=1\n",
			"(eval):1: parse error near `if'\n(eval):1: parse error in command substitution\n",
			0,
		),
		(
			"true $(if) && echo and; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"[[ -n $(if) ]] && echo c; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"echo `if`; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"echo \"a$(if)\"; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"alias x=if; echo $(x); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"cat <(if); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in process substitution\n",
			1,
		),
		(
			"echo =(if); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in process substitution\n",
			1,
		),
		(
			"echo a\necho x$(echo b\nif)y\necho st=$?",
			"a\n",
			"zsh:3: parse error near `if'\nzsh:2: parse error in command substitution\n",
			1,
		),
		(
			"echo x$(echo a >&2; if)y; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"false; echo $(if) || echo or; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"case $(if) in *) echo hit;; esac; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			0,
		),
		(
			"for i in $(if); do echo $i; done; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"{ echo $(if); } always { echo al; }; echo st=$?",
			"al\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"echo x$(echo a >&2\nif)y; echo st=$?",
			"",
			"zsh:2: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"[[ -n <(if) ]]; echo st=$?",
			"",
			"zsh:1: process substitution <(if) cannot be used here\n",
			0,
		),
		(
			"cat >(if); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in process substitution\n",
			1,
		),
		(
			"f() { echo $(if); }; f || echo or $?; echo st=$?",
			"",
			"f: parse error near `if'\nf: parse error in command substitution\n",
			1,
		),
		(
			"setopt err_exit; false || echo $(if); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"x=$(echo a; if) y=b; echo st=$? $x $y",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"typeset x=$(if); echo st=$? x=$x",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"echo $(if) > /dev/null; echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"repeat 2 echo $(if); echo st=$?",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"(echo $(if); echo in); echo st=$?",
			"st=1\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			0,
		),
		(
			"echo $(echo $(if)); echo st=$?",
			"\nst=0\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			0,
		),
		// Controls.
		(
			"echo $({); echo st=$?",
			"",
			"zsh:1: parse error near `)'\nzsh:1: parse error near `$({); echo st=$?'\n",
			1,
		),
		(
			"echo $(a |); echo st=$?",
			"",
			"zsh:1: parse error near `)'\nzsh:1: parse error near `$(a |); echo st=$?'\n",
			1,
		),
		("echo $(a &&); echo st=$?", "\nst=0\n", "zsh:1: command not found: a\n", 0),
		(
			"echo $(<); echo st=$?",
			"",
			"zsh:1: parse error near `)'\nzsh:1: parse error near `$(<); echo st=$?'\n",
			1,
		),
		("echo $(echo a; ); echo st=$?", "a\nst=0\n", "", 0),
		("echo $( ); echo st=$?", "\nst=0\n", "", 0),
		("x=1; : ${x:=$(if)}; echo st=$?", "st=0\n", "", 0),
		("echo $(exit 3); echo st=$?", "\nst=0\n", "", 0),
		("x=$(< /dev/null); echo st=$? x=$x", "st=0 x=\n", "", 0),
		("echo $(if true; then echo y; fi); echo st=$?", "y\nst=0\n", "", 0),
		("trap 'echo $(echo t)' USR1; kill -USR1 $$; echo after $?", "t\nafter 0\n", "", 0),
		("echo `echo b`; echo st=$?", "b\nst=0\n", "", 0),
		("false || echo ${x:-$(echo d)}; echo st=$?", "d\nst=0\n", "", 0),
	]);
}

/// The rest of the and-or list, an inline last pipeline stage, an `if`
/// with an empty `else` or `elif`, a try-list, prefix assignments beside a
/// typeset-family builtin, a probe before the error, `=(…)`, a plain
/// pattern's `(#m)` captures, `NULLCMD` with a process substitution, and
/// the `EXIT` trap after an error, each as zsh leaves them.
#[test]
fn more_errors_come_out_as_in_zsh() {
	check(&[
		(": $(exit 7) $((1/0)) || : | :; print after", "", "zsh:1: division by zero\n", 7),
		(
			"print dummy | { : $(exit 7) $((1/0)); } || z=1; print after",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		("print dummy | { : $(exit 7) $((1/0)); }; print after", "", "zsh:1: division by zero\n", 7),
		(
			"if : $(exit 7) $((1/0)); then x=1; else ; fi; print after",
			"",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"if : $(exit 7) $((1/0)); then x=1; elif ; then x=2; fi; print after",
			"",
			"zsh:1: division by zero\n",
			0,
		),
		("if : $(exit 7) $((1/0)); then x=1; fi; print after", "", "zsh:1: division by zero\n", 7),
		(
			"{ [[ -n <(print x) ]]; } always { print seen:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; \
			 print after:$?",
			"seen:0:1\nafter:1\n",
			"zsh:1: process substitution <(print x) cannot be used here\n",
			0,
		),
		(
			"x=$(print prefix >&2) typeset y=$((1/0)); print after",
			"",
			"prefix\nzsh:1: division by zero\n",
			0,
		),
		("x=outer; x=inner typeset y=$x; print \"$x:$y\"", "outer:inner\n", "", 0),
		("[[ -n $(</dev/null)$((1/0)) ]]; print after", "", "zsh:1: division by zero\n", 1),
		(
			"[[ -z $(</dev/null)$((1/0)) && -e /dev/null ]]; print after",
			"",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"[[ -n $(</dev/null)$(if) ]]; print after",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(": $(exit 7) =(print data) $((1/0)); print after", "", "zsh:1: division by zero\n", 7),
		(": $(exit 7) =(<<<data) $((1/0)); print after", "", "zsh:1: division by zero\n", 7),
		(
			"setopt extendedglob; MATCH=before; { [[ -n <(print x) && xx = (#m)xx ]]; } always { \
			 print -r -- \"$MATCH:${MBEGIN-}:${MEND-}\"; }; print after",
			"xx:1:2\n",
			"zsh:1: process substitution <(print x) cannot be used here\n",
			1,
		),
		(
			"setopt extendedglob; MATCH=before; { [[ -n <(print x) && xx = (#m)* ]]; } always { \
			 print -r -- \"$MATCH:${MBEGIN-}:${MEND-}\"; }; print after",
			"before::\n",
			"zsh:1: process substitution <(print x) cannot be used here\n",
			1,
		),
		// `MEND` counts bytes without multibyte, characters with it.
		(
			"unsetopt multibyte; setopt extendedglob; { [[ -n <(print x) && éé = (#m)éé ]]; } always \
			 { print -r -- \"$MATCH:$MBEGIN:$MEND\"; }",
			"éé:1:4\n",
			"zsh:1: process substitution <(print x) cannot be used here\n",
			1,
		),
		(
			"export LC_ALL=C.UTF-8; setopt extendedglob; { [[ -n <(print x) && éé = (#m)éé ]]; } \
			 always { print -r -- \"$MATCH:$MBEGIN:$MEND\"; }",
			"éé:1:2\n",
			"zsh:1: process substitution <(print x) cannot be used here\n",
			1,
		),
		(
			"print before; > >(print never >&2; if); print after",
			"before\nafter\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in process substitution\n",
			0,
		),
		(
			"print before; : > >(print never >&2; if); print after",
			"before\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in process substitution\n",
			1,
		),
		// An external `NULLCMD` makes the redirections in its fork: what their
		// words assign stays there.
		(
			"NULLCMD=/bin/true; > ${cp_path:=/dev/null} > >(if); print -r -- \"${cp_path-unset}:$?\"",
			"unset:1\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in process substitution\n",
			0,
		),
		// A later `$(…)` in those words reads what an earlier one assigned.
		(
			"NULLCMD=/bin/true; unset w; 3> \"${w:=/dev/null}\" > \"$(print -r -- \
			 \"${w:-/nonexistent/cp-path}\")\" > >(if); print -r -- \"${w-unset}:$?\"",
			"unset:1\n",
			"zsh:1: parse error near `if'\nzsh:1: parse error in process substitution\n",
			0,
		),
		(
			"trap 'print exit:$?' EXIT; : $(if); print after",
			"",
			"zsh:1: parse error near `if'\nzsh:1: parse error in command substitution\n",
			1,
		),
		(
			"trap 'print exit:$?' EXIT; [[ -z <(print x) ]]; print after",
			"",
			"zsh:1: process substitution <(print x) cannot be used here\n",
			1,
		),
		// Controls.
		("trap 'print exit:$?' EXIT; exit 7", "exit:7\n", "", 7),
		(
			"unsetopt multibyte; setopt extendedglob; [[ éé = (#m)éé ]]; print -r -- \
			 \"$MATCH:$MBEGIN:$MEND\"",
			"éé:1:4\n",
			"",
			0,
		),
		("NULLCMD=:; i=0; >&$((++i)); print -r -- \"$i:$?\"", "1:0\n", "", 0),
	]);
}

/// An error in an arithmetic `for` header sets `errflag` (`execfor`, loop.c
/// 79-83, 141-146, 198-203): the loop gives 1 and the list around it stops,
/// a try-list too. `(( ))` clears it and goes on.
#[test]
fn an_arithmetic_for_header_error_stops_the_list() {
	check(&[
		(
			"{ for (( i=1/0; i<1; ++i )); do echo body; done; echo try-tail; } always { echo \
			 always:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"always:1:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ for (( i=0; 1/0; ++i )); do echo body; done; echo try-tail; } always { echo \
			 always:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"always:1:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ for (( i=0; i<1; ++i, 1/0 )); do echo body; done; echo try-tail; } always { echo \
			 always:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"body\nalways:1:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"for ((i=1/0; i<2; i++)); do echo body; done; echo after $?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"for ((i=0; i<1/0; i++)); do echo body; done; echo after $?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"f() { for ((i=0; i<1/0; i++)); do echo body; done; echo tail; }; f; echo after $?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"for (( i=0; i<1; ++i, 1/0 )); do echo body; done || echo or $?; echo after $?",
			"body\n",
			"zsh:1: division by zero\n",
			1,
		),
		// Controls.
		("for (( i=0; i<2; ++i )); do echo $i; done; echo after $?", "0\n1\nafter 0\n", "", 0),
		("(( 1/0 )); echo after $?", "after 2\n", "zsh:1: division by zero\n", 0),
		(
			"{ (( 1/0 )); echo try-tail; } always { echo always:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; echo after:$?",
			"try-tail\nalways:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
	]);
}

/// Bash runs none of it: a process substitution works in every sublist,
/// `time` times an assignment, an and-or list put in the background runs
/// as one job, an error stops the command as before, and the assignments
/// keep bash's place beside the redirections.
#[test]
fn bash_is_unchanged() {
	check_on(ModeId::Bash, "bash", Platform::Linux, &[
		// Controls.
		("[[ -n <(echo c) ]] && echo in; echo end $?", "in\nend 0\n", "", 0),
		("for i in <(echo a); do x=1; done; echo out:$?", "out:0\n", "", 0),
		("x=0; x=1 && true &\nwait; echo $x", "0\n", "", 0),
		("case <(echo a) in /*) x=1;; esac; echo out:$? ${x-unset}", "out:0 1\n", "", 0),
		("x=<(echo a); echo ${x%/*}", "/dev/fd\n", "", 0),
		(
			"echo $((1/0)); echo no",
			"",
			"bash: line 1: 1/0: division by 0 (error token is \"0\")\n",
			1,
		),
		(
			"(exit 3); [[ -n $((1/0)) ]] || echo or; echo end $?",
			"",
			"bash: line 1: 1/0: division by 0 (error token is \"0\")\n",
			1,
		),
		("f() { for i in a; do x=1; done; }; f && echo in", "in\n", "", 0),
		(
			"case x in $((1/0))) ;; esac; echo end $?",
			"",
			"bash: line 1: 1/0: division by 0 (error token is \"0\")\n",
			1,
		),
		(
			"while [[ -n $((1/0)) ]]; do break; done; echo end $?",
			"",
			"bash: line 1: 1/0: division by 0 (error token is \"0\")\n",
			1,
		),
		("TIMEFORMAT=; time x=1; echo end $? ${x-unset}", "end 0 1\n", "", 0),
		("TIMEFORMAT=; time [[ -z x ]]; echo end $?", "end 1\n", "", 0),
		("x=0; ! x=1 && true &\nwait; echo $x", "0\n", "", 0),
		("x=0; { x=1; : ; } && true &\nwait; echo $x", "0\n", "", 0),
		("for i in <(echo a); do [[ $i = /dev/fd/* ]] && echo path; done", "path\n", "", 0),
		("read l < <(echo hi); echo $l", "hi\n", "", 0),
		("f(){ x=1 && true & }; x=0; f; wait; echo $x", "0\n", "", 0),
		("x=$(read -r l; echo $l) <<<hi; echo x:$x", "x:\n", "", 0),
		("declare x=$(read -r l; echo $l) <<<hi; echo x:$x", "x:\n", "", 0),
		("declare a=$(echo >&2 E1) 2>&1", "", "E1\n", 0),
		("x=$(echo >&2 E2) true 2>&1", "", "E2\n", 0),
		("x=$(echo >&2 E3) 2>&1", "", "E3\n", 0),
		(
			"x=0; x=$(echo 1) <nofile; echo x:$x st:$?",
			"x:1 st:1\n",
			"bash: line 1: nofile: No such file or directory\n",
			0,
		),
		("set -x; x=1 2>/dev/null", "", "+ x=1\n", 0),
	]);
}
