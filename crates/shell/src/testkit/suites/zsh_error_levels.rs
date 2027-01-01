//! zsh `execlist`'s failure checks for an error (`errflag`): they run at
//! the failing command's own list, while the error is still set, and then
//! at each list around it up to the `eval`, `.` file or trap action that
//! catches the error. There `ERR_EXIT` exits at once (no `EXIT` trap, no
//! always-list), the `ZERR` trap does not run but counts as run
//! (`donetrap`), and `ERR_RETURN` returns from the function around it. A
//! list skips the checks in a condition, after a `&&` skipped its end, and
//! once a compound command around it ended (`this_noerrexit`). Expected
//! output comes from `/bin/zsh -f -c` 5.9 with the same files, and for the
//! bash rows from bash 5.3.0 `bash -c`.

#![expect(
	clippy::literal_string_with_formatting_args,
	reason = "zsh brace groups and expansions in the rows are shell syntax, not Rust formatting."
)]

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// Run `src` as `zsh -f -c src` with `/tmp/pz/err.zsh` (an error, then
/// `echo in`), `/tmp/pz/err2.zsh` (`f; echo in:$?`), `/tmp/pz/ret.zsh` (a
/// `return` in braces left of `||`) and `/tmp/pz/z1.zsh` (`false; print S`):
/// stdout, stderr, status.
fn zsh(src: &str) -> (String, String, i32) {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	host
		.fs
		.add_file("/tmp/pz/err.zsh", b"print $((1/0)); echo in\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/err2.zsh", b"f; echo in:$?\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/ret.zsh", b"{ return 7; } || x=9; print no\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/z1.zsh", b"false; print S\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// Run `src` as `bash -c src`: stdout, stderr, status.
fn bash(src: &str) -> (String, String, i32) {
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(FakeHost::new(), init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// Each `(src, stdout, stderr, status)` row as zsh 5.9 gives it.
fn check(rows: &[(&str, &str, &str, i32)]) {
	for &(src, out, err, st) in rows {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// Each `(src, stdout, stderr, status)` row as bash 5.3.0 gives it.
fn check_bash(rows: &[(&str, &str, &str, i32)]) {
	for &(src, out, err, st) in rows {
		let (o, e, s) = bash(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// `ERR_EXIT` and an error in an `eval`, `.` file or function: the
/// failing command's list exits the shell at once, not the command that
/// ran the `eval`; no `EXIT` trap or always-list runs. Controls: a
/// condition, `!`, a skipped `&&`, a compound command that ended (also a
/// `case` after an error in its word) or an always-list that ends with one
/// keep `ERR_EXIT` off there and at every list further out.
#[test]
fn errexit_exits_at_the_list_of_the_failing_command() {
	check(&[
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) || echo no'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'if true; then print $((1/0)); fi'; echo \
			 after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ print $((1/0)) }'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'for i in 1; do print $((1/0)); done'; echo \
			 after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'case x in x) print $((1/0));; esac'; echo \
			 after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'eval \"print \\$((1/0))\"'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { eval 'print $((1/0))'; }; f; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'f() { print $((1/0)); }; f'; echo after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'true && print $((1/0))'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'x=$((1/0))'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '[[ $((1/0)) = 1 ]]'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) || echo no; echo in'; echo \
			 after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { print $((1/0)) && echo no; }; eval f; echo \
			 after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) && echo no || echo alt'; echo \
			 after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ print $((1/0)) } always { print A }'; echo \
			 after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'repeat 1 print $((1/0))'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { print $((1/0)); }; eval 'f || echo alt'; \
			 echo after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) >/dev/null'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; () { print $((1/0)); }; echo after:$?",
			"",
			"(anon): division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '() { print $((1/0)) && :; }'; echo after:$?",
			"",
			"(anon): division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'for i in $((1/0)); do :; done'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { { print $((1/0)) && : } always { print A }; \
			 }; f; echo after:$?",
			"A\n",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { true | print $((1/0)) && :; }; f; echo \
			 after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; true | eval 'print $((1/0))'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { . /tmp/pz/err.zsh; echo f; }; f; echo \
			 after:$?",
			"",
			"/tmp/pz/err.zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '! print $((1/0))'; echo after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'while print $((1/0)); do :; done'; echo \
			 after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'if print $((1/0)); then :; fi; echo in'; \
			 echo after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ print $((1/0)) && echo no }'; echo after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) && echo no'; echo after:$?",
			"X\n",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'case $((1/0)) in x) :;; esac'; echo after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'case x in x) print $((1/0)) && :;; esac; \
			 echo in'; echo after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ if print $((1/0)); then :; fi } always { \
			 print A }'; echo after:$?",
			"A\n",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ print $((1/0)) && : } always { if true; \
			 then print A; fi }'; echo after:$?",
			"A\nafter:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; if eval 'if true; then print $((1/0)); fi'; then echo y; else echo \
			 n:$?; fi; echo after",
			"n:1\nafter\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { eval 'print $((1/0))' || echo alt:$?; }; f; \
			 echo after:$?",
			"alt:1\nafter:0\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
	]);
}

/// An error in an `eval`, `.` file or function runs no `ZERR` trap: the
/// failing command's list sets `donetrap` without it (`dotrap` does
/// nothing while the error is set), and the command that ran the `eval`
/// skips its own check, as do the calls that end with it. Controls: the
/// next failure runs the trap; a failure that is no error (`(( 1/0 ))`,
/// `let`) runs it; so does the `eval` in a condition.
#[test]
fn zerr_does_not_run_for_an_error() {
	check(&[
		(
			"trap 'echo Z:$?' ZERR; eval 'print $((1/0)) || :'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'if print $((1/0)); then :; fi'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'if true; then print $((1/0)); fi'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { print $((1/0)); }; eval f; echo after:$?",
			"after:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { eval 'print $((1/0))'; echo f:$?; }; f; echo after:$?",
			"f:1\nafter:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval '! print $((1/0))'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval '{ print $((1/0)) } always { print A }'; echo after:$?",
			"A\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'eval \"print \\$((1/0))\"'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"TRAPZERR() { echo Z:$?; }; eval 'print $((1/0))'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'x=$((1/0))'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval '[[ $((1/0)) = 1 ]]'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'repeat $((1/0)) :'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { eval 'print $((1/0))'; }; f; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { eval 'print $((1/0))'; }; g() { f; }; g; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { eval 'print $((1/0))'; echo in; }; g() { f; false; }; g; \
			 echo after:$?",
			"in\nZ:1\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'print $((1/0)) || ! echo b'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'print $((1/0)) && echo no || echo alt'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { print $((1/0)) && :; }; eval 'if true; then f; fi'; echo \
			 after:$?",
			"after:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'time print $((1/0))'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'print $((1/0))'; false; echo after:$?",
			"Z:1\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { eval 'print $((1/0))'; false && true; }; f; echo after:$?",
			"Z:1\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'print $((1/0))' | :; echo after:$?",
			"after:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; true | eval 'print $((1/0))'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { eval 'print $((1/0))'; }; true | f; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; . /tmp/pz/err.zsh; echo after",
			"after\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f() { . /tmp/pz/err.zsh; echo f; }; f; echo after",
			"f\nafter\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'print $((1/0)) && :'; echo after:$?",
			"Z:1\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'print $((1/0))' || echo cond:$?; echo after:$?",
			"cond:1\nafter:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval '(( 1/0 ))'; echo after:$?",
			"Z:2\nafter:2\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; eval 'let 1/0'; echo after:$?",
			"Z:1\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap '' ZERR; setopt errexit; eval 'print $((1/0)) && :'; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
	]);
}

/// The `ZERR` trap that ran for the last stage of a pipeline (the shell
/// runs it) is the pipeline's: it does not run again for the pipeline. A
/// pipeline after such a command still has its own check.
#[test]
fn a_pipelines_last_stage_check_is_the_pipelines() {
	check(&[
		("trap 'echo Z' ZERR; f() { false; }; true | f; echo after:$?", "Z\nafter:1\n", "", 0),
		("trap 'echo Z' ZERR; false; false | false; echo after:$?", "Z\nZ\nafter:1\n", "", 0),
		("trap 'echo Z' ZERR; true | false; false | true; echo after:$?", "Z\nafter:0\n", "", 0),
	]);
}

/// `ERR_RETURN` and an error in an `eval`: the failing command's list sets
/// `retflag`, so the function that ran the `eval` returns; once `ZERR` is
/// trapped, its `donetrap` stops the callers' checks. After a failure's
/// `ZERR` trap, `ERR_RETURN` still returns from the function, and the
/// callers skip their checks.
#[test]
fn errreturn_returns_from_the_list_of_the_error() {
	check(&[
		(
			"setopt errreturn; trap 'echo Z:$?' ZERR; f() { eval 'print $((1/0))'; echo f; }; f; \
			 echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z:$?' ZERR; f() { print $((1/0)); echo f; }; g() { eval f; \
			 echo g:$?; }; g; echo after:$?",
			"g:1\nafter:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z:$?' ZERR; f() { eval 'if true; then print $((1/0)); fi'; \
			 echo f; }; f; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z' ZERR; f() { eval 'eval \"print \\$((1/0))\"'; echo f; \
			 }; f; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; f() { eval 'if true; then print $((1/0)); fi'; echo f; }; f; echo \
			 after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errreturn; f() { eval 'print $((1/0))'; echo f; }; g() { f; echo g:$?; }; g; \
			 echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errreturn; trap 'echo Z:$?' ZERR; f() { false; echo f; }; f; echo after:$?",
			"Z:1\nafter:1\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z:$?' ZERR; f() { false; echo f; }; g() { f; echo g:$?; }; \
			 g; echo after:$?",
			"Z:1\ng:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z' ZERR; g() { false; }; f() { g; false | false; echo f; \
			 }; f; echo after:$?",
			"Z\nZ\nafter:1\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z:$?' ZERR; f() { false; echo f; }; . /tmp/pz/err2.zsh; \
			 echo after:$?",
			"Z:1\nin:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; TRAPZERR() { echo Z:$?; }; f() { false; echo f; }; f; echo after:$?",
			"Z:1\nafter:1\n",
			"",
			0,
		),
	]);
}

/// An error in a trap action (a `ZERR` or signal trap, a `TRAPNAL`
/// function): under `ERR_EXIT` the action's failing list exits the shell
/// at once, with no `EXIT` trap or always-list. The signal traps here run
/// from `kill -USR1 $$` before the `:` after it. Controls: without
/// `ERR_EXIT`, or in a condition or a skipped `&&`, the action ends and the
/// shell goes on.
#[test]
fn an_error_in_a_trap_action_is_checked_at_its_list() {
	check(&[
		(
			"setopt errexit; trap 'print X' EXIT; trap 'print $((1/0))' ZERR; false; echo after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; TRAPZERR() { print $((1/0)); }; false; echo \
			 after:$?",
			"",
			"TRAPZERR: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'print $((1/0))' USR1; kill -USR1 $$; :; echo \
			 after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f() { trap 'print $((1/0))' USR1; kill -USR1 $$; \
			 :; echo f; }; f; echo after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap '{ print $((1/0)) } always { print A }' USR1; \
			 kill -USR1 $$; :; echo after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; TRAPUSR1() { print $((1/0)); }; kill -USR1 $$; :; \
			 echo after:$?",
			"",
			"TRAPUSR1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'print $((1/0)); echo no' ZERR; f() { false; \
			 echo f; }; f; echo after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print $((1/0))' ZERR; false; echo after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'echo Z; print $((1/0)); echo tail' ZERR; false; echo after:$?",
			"Z\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print $((1/0))' ZERR; f() { false; echo f; }; f; echo after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; TRAPZERR() { print $((1/0)); }; false; echo after:$?",
			"",
			"TRAPZERR: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print $((1/0))' EXIT ZERR; false; echo after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errreturn; trap 'print $((1/0))' ZERR; f() { false; echo f; }; f; echo after:$?",
			"after:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'if print $((1/0)); then :; fi' ZERR; false; \
			 echo after:$?",
			"X\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errreturn; trap 'if print $((1/0)); then :; fi' ZERR; f() { false; echo f; }; f; \
			 echo after:$?",
			"after:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0)); echo no' ZERR; false; echo after:$?",
			"after:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'if print $((1/0)); then :; fi' USR1; kill \
			 -USR1 $$; :; echo after:$?",
			"after:0\nX\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'print $((1/0)) && :' USR1; kill -USR1 $$; :; \
			 echo after:$?",
			"after:0\nX\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; trap 'print $((1/0))' USR1; kill -USR1 $$; :; echo after:$?",
			"after:0\n",
			"zsh:1: division by zero\n",
			0,
		),
	]);
}

/// The `ZERR` trap runs once for a failure: the calls that end with the
/// failure skip it (`donetrap`), and it does not run inside another trap's
/// action (zsh `dotrap` while `intrap`), which still counts as run. An
/// error in a signal trap that `wait` runs exits under `ERR_EXIT`.
#[test]
fn zerr_runs_once_for_a_failure() {
	check(&[
		("TRAPZERR(){ print Z; }; f(){ false; }; f; print after", "Z\nafter\n", "", 0),
		(
			"TRAPZERR(){ print Z; }; f(){ trap 'print F' EXIT; false; }; f; print after",
			"Z\nF\nZ\nafter\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ print Z:$?; }; f(){ trap 'print F' EXIT; false; }; f; print after:$?",
			"Z:1\nF\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { false; } always { :; }; }; f; print after:$?",
			"Z:1\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ print Z; }; f(){ trap 'false' EXIT; false; }; f; print after",
			"Z\nafter\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ trap 'false' EXIT; false; }; f; print after",
			"Z\nafter\n",
			"",
			0,
		),
		("trap 'print Z' ZERR; trap 'false' USR1; kill -USR1 $$; :; print after", "after\n", "", 0),
		(
			"setopt errexit; trap 'print $((1/0))' USR1; (kill -USR1 $$) & wait; print after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print $((1/0))' USR1; kill -USR1 $$; print after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"TRAPZERR(){ print Z; }; f(){ trap 'print F' EXIT; false; }; f; f; print after",
			"Z\nF\nZ\nZ\nF\nZ\nafter\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; trap 'print U; false' USR1; f(){ kill -USR1 $$; false; }; f; \
			 print after:$?",
			"U\nZ:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ trap 'print F; false' EXIT; false; }; f; print after:$?",
			"Z\nF\nafter:1\n",
			"",
			0,
		),
		("TRAPZERR(){ print Z; }; trap 'false' DEBUG; print a; print b", "a\nb\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'false' DEBUG; TRAPZERR(){ print Z; }; f(){ false; }; f; \
			 print after",
			"Z\nafter\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap ':' DEBUG; TRAPZERR(){ print Z; }; f(){ false; }; f; \
			 print after",
			"Z\nafter\n",
			"",
			0,
		),
		(
			"trap 'print $((1/0))' ZERR; f(){ false; }; f; echo after:$?",
			"after:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'print Z; :' ZERR; f(){ false; print no; }; f; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print Z; :' ZERR; f(){ false; print no; }; g(){ f; print g; }; \
			 g; print after:$?",
			"Z\ng\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; true; eval 'x=$((1/0))'; echo st=$?",
			"st=1\n",
			"(eval):1: division by zero\n",
			0,
		),
	]);
}

/// A compound command (`if`, `case`, a loop, `{ }`, not a try-list) or a
/// `!` pipeline that ends sets `this_noerrexit`: the rest of its list,
/// and the call of a function whose last list it ends, skip the ZERR
/// trap, `ERR_EXIT` and `ERR_RETURN` until the next list (a `return`
/// clears it). Without `DEBUG_BEFORE_CMD` the DEBUG trap after a list
/// runs before that list's checks.
#[test]
fn checks_skip_after_a_compound_and_follow_a_debug_trap() {
	check(&[
		(
			"trap 'echo Z' ZERR; eval ': $((1/0))'; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z' ZERR; f(){ eval ': $((1/0))'; echo in:$?; }; f; echo after:$?",
			"in:1\nafter:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		("trap 'echo Z:$?' ZERR; f(){ ! true; }; f; echo S:$?", "S:1\n", "", 0),
		("setopt ERR_RETURN; f(){ ! true; }; f; echo S:$?", "S:1\n", "", 0),
		("setopt errexit; f(){ ! true; }; f; echo S:$?", "S:1\n", "", 0),
		("trap 'echo Z:$?' ZERR; g(){ ! true; }; f(){ g; }; f; echo S:$?", "S:1\n", "", 0),
		("trap 'echo Z:$?' ZERR; f(){ ! true; }; f; false; echo S:$?", "Z:1\nS:1\n", "", 0),
		(
			"setopt ERR_RETURN; g(){ ! true; }; f(){ g; echo in:$?; }; f; echo S:$?",
			"in:1\nS:0\n",
			"",
			0,
		),
		("setopt errexit; if true; then :; fi && false; echo after:$?", "after:1\n", "", 0),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'if true; then :; fi && print $((1/0))'; echo \
			 after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ true } && print $((1/0))'; echo after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		("trap 'print Z' ZERR; if true; then :; fi && false; echo after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; { true } && false; echo after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; { false && true; }; echo after:$?", "after:1\n", "", 0),
		(
			"trap 'print Z' ZERR; { false && true; } always { :; }; echo after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		("trap 'print Z' ZERR; for i in 1; do :; done && false; echo after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; case a in a) :;; esac && false; echo after:$?", "after:1\n", "", 0),
		("setopt errexit; repeat 1 do :; done && false; echo after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; true | { true } && false; echo after:$?", "after:1\n", "", 0),
		(
			"trap 'print Z' ZERR; f(){ :; }; { true } && f && false; echo after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		("trap 'print Z' ZERR; [[ -n x ]] && false; echo after:$?", "Z\nafter:1\n", "", 0),
		("trap 'print Z' ZERR; ( true ) && false; echo after:$?", "Z\nafter:1\n", "", 0),
		("trap 'print Z' ZERR; { true } && false; false; echo after:$?", "Z\nafter:1\n", "", 0),
		("trap 'print Z' ZERR; f(){ { true } && false; }; f; echo after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ { true } && false; }; f; echo after:$?", "after:1\n", "", 0),
		("setopt errexit; eval '{ true } && false'; echo after:$?", "after:1\n", "", 0),
		(
			"trap 'print Z' ZERR; f(){ if true; then ! true; fi; }; f; echo after:$?",
			"after:1\n",
			"",
			0,
		),
		("trap 'print Z' ZERR; f(){ ! true; }; f; echo after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ ! true; }; f; echo after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; f(){ ! true; }; g(){ f; }; g; echo after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; f(){ ! true; return; }; f; echo after:$?", "Z\nafter:1\n", "", 0),
		(
			"trap 'print Z' ZERR; f(){ if true; then :; fi && return 1; }; f; echo after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D' DEBUG; TRAPZERR(){ print Z; }; f(){ false; }; \
			 f; print after",
			"D\nD\nD\nD\nZ\nD\nafter\nD\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D; false' DEBUG; TRAPZERR(){ print Z; }; f(){ \
			 false; }; f; print after",
			"D\nD\nD\nD\nZ\nD\nafter\nD\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; false; print \
			 after",
			"D:0\nD:1\nZ:1\nafter\nD:0\n",
			"",
			0,
		),
		("setopt errexit nodebugbeforecmd; trap 'print D' DEBUG; false; echo no", "D\nD\n", "", 1),
		(
			"setopt errexit nodebugbeforecmd; trap 'print D' DEBUG; trap 'print Z:$?' ZERR; false; \
			 echo no",
			"D\nD\nD\nZ:1\n",
			"",
			1,
		),
		(
			"setopt errreturn nodebugbeforecmd; trap 'print D' DEBUG; f(){ false; print no; }; f; \
			 print after:$?",
			"D\nD\nD\nD\n",
			"",
			1,
		),
		(
			"setopt errreturn nodebugbeforecmd; trap 'print D' DEBUG; trap 'print Z' ZERR; f(){ \
			 false; print no; }; f; print after:$?",
			"D\nD\nD\nD\nZ\nD\nafter:1\nD\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D' DEBUG; TRAPZERR(){ print Z; }; if true; then :; \
			 fi && false; print after",
			"D\nD\nD\nD\nD\nafter\nD\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D' DEBUG; TRAPZERR(){ print Z; }; false && true; \
			 print after",
			"D\nD\nD\nafter\nD\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print $((1/0))' DEBUG; TRAPZERR(){ print Z; }; f(){ \
			 false; }; f; print after",
			"Z\nafter\n",
			"zsh:1: division by zero\nzsh:1: division by zero\nzsh:1: division by zero\nf: division \
			 by zero\nzsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
	]);
}

/// An error in a DEBUG trap action leaves `$?` as it was before the trap
/// and turns `ERR_EXIT` back on (zsh `execlist` around `dotrap`): the next
/// failure exits.
#[test]
fn a_debug_trap_error_keeps_status_and_errexit() {
	check(&[
		(
			"setopt errexit; trap 'print X' EXIT; trap 'print $((1/0))' DEBUG; echo a; echo after:$?",
			"a\nafter:0\nX\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0)); echo no' DEBUG; echo a; echo after:$?",
			"a\nafter:0\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print $((1/0))' DEBUG; echo a; false; echo after",
			"a\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'echo D; print $((1/0))' DEBUG; echo a",
			"D\na\nX\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'print $((1/0))' DEBUG; echo a; false; echo after:$?",
			"a\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			1,
		),
	]);
}

/// `ERR_EXIT`, `ERR_RETURN` and the `ZERR` trap are read when the checks
/// run: after the `ZERR` trap, after a DEBUG trap that follows the list,
/// and at each level as a function's return left them (`LOCAL_OPTIONS`,
/// a sticky emulation, `LOCAL_TRAPS`).
#[test]
fn checks_read_options_and_zerr_where_they_run() {
	check(&[
		(
			"setopt errexit; trap 'unsetopt errexit; print Z:$?' ZERR; false; print after:$?",
			"Z:0\nafter:1\n",
			"",
			0,
		),
		("trap 'setopt errexit; print Z' ZERR; false; print after:$?", "Z\n", "", 1),
		(
			"setopt errreturn; trap 'unsetopt errreturn; print Z' ZERR; f(){ false; print in:$?; }; \
			 f; print after:$?",
			"Z\nin:1\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'setopt errreturn; print Z' ZERR; f(){ false; print in:$?; }; f; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'if (( $? )); then setopt errreturn; fi' DEBUG; f(){ \
			 false; print in:$?; }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"setopt nodebugbeforecmd; trap 'if (( $? )); then trap \"print Z\" ZERR; fi' DEBUG; \
			 false; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'case $? in 1) setopt errreturn;; esac' DEBUG; f(){ \
			 false; print in:$?; }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"f(){ setopt localoptions noerrexit; print $((1/0)); }; setopt errexit; trap 'print X' \
			 EXIT; eval f; print after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"f(){ setopt localoptions errexit; print $((1/0)) && :; }; trap 'print X' EXIT; eval f; \
			 print after:$?",
			"after:1\nX\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ setopt localtraps; trap '' ZERR; false; }; f; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ setopt localtraps; trap 'print L' ZERR; false; }; f; print \
			 after:$?",
			"L\nafter:1\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; emulate zsh -c 'f(){ print $((1/0)); }'; eval f; \
			 print after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f(){ unsetopt errexit; print $((1/0)); }; eval f; \
			 print after:$?",
			"after:1\nX\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ setopt localtraps; trap 'print L' ZERR; print $((1/0)); }; eval f; print after:$?",
			"after:1\n",
			"f: division by zero\n",
			0,
		),
	]);
}

/// `donetrap` and `this_noerrexit` are cleared at a list start only. A
/// compound command that succeeds sets `this_noerrexit` too; a trap
/// action's lists leave the flags of the code it interrupted; a `return`
/// clears `this_noerrexit` but not `donetrap`; a function that a final `!`
/// pipeline calls clears the flag that the `!` set.
#[test]
fn donetrap_and_this_noerrexit_last_to_the_end_of_the_list() {
	check(&[
		(
			"trap 'print Z' ZERR; f(){ trap ':' EXIT; { true } && false; }; f; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ trap 'print $((1/0))' EXIT; { true } && false; }; f; print \
			 after:$?",
			"after:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ trap ':' EXIT; false; }; f; print after:$?",
			"Z\nZ\nafter:1\n",
			"",
			0,
		),
		("setopt errexit; f(){ :; }; ! f; print after:$?", "", "", 1),
		("setopt errexit; f(){ :; }; g(){ ! f; }; g; print after:$?", "", "", 1),
		("setopt errexit; f(){ ! false; }; f && false; print after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; { true } && [[ a = a ]] && false; print after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; { true } && ((1)) && false; print after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; { true } && [[ a = b ]] || false; print after:$?", "after:1\n", "", 0),
		(
			"trap 'print Z' ZERR; { false && :; } || [[ a = a ]] && false; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; { false && :; } || ((1)) && false; print after:$?",
			"after:1\n",
			"",
			0,
		),
		("setopt errexit; repeat 1 do :; done && false; print after:$?", "after:1\n", "", 0),
		("setopt errexit; case a in a) :;; esac && false; print after:$?", "after:1\n", "", 0),
		("setopt errexit; while false; do :; done && false; print after:$?", "after:1\n", "", 0),
		("setopt errexit; ! true; print after:$?", "after:1\n", "", 0),
		("setopt errexit; ! true && false; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ if true; then return 1; fi; }; f; print after:$?", "", "", 1),
		(
			"trap 'print Z:$?' ZERR; f(){ false || return 3; }; f; print after:$?",
			"Z:3\nafter:3\n",
			"",
			0,
		),
		("setopt errexit; f(){ if false; then :; else (exit 2); fi; }; f; print after:$?", "", "", 2),
		(
			"f(){ setopt localoptions errexit; { false && :; } || return 7; }; f; print after:$?",
			"after:7\n",
			"",
			0,
		),
		("f(){ setopt localoptions errexit; true && return 7; }; f; print after:$?", "", "", 7),
		("trap 'print Z' ZERR; eval '{ :; } && return 7'; print after:$?", "", "", 7),
		(
			"trap 'print Z' ZERR; f(){ trap ':' EXIT; { false && :; }; }; f; print after:$?",
			"after:1\n",
			"",
			0,
		),
		("trap 'print Z' ZERR; f(){ { false && :; }; }; f; print after:$?", "after:1\n", "", 0),
		(
			"setopt errreturn; trap 'print Z' ZERR; f(){ if true; then g; print no; fi; print in:$?; \
			 }; g(){ false; print lost; }; f; print after:$?",
			"Z\nno\nin:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ print $((1/0)) && :; } always { false && { \
			 :; }; }'; print after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ print $((1/0)) && :; } always { true && { \
			 :; }; }'; print after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval '{ print $((1/0)) && :; } always { false && ! \
			 true; }'; print after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f(){ { :; } && :; }; eval '{ print $((1/0)) && :; \
			 } always { f; }'; print after:$?",
			"after:1\nX\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) || ((0))'; print after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) || ((1)) || :'; print after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"setopt errexit; trap 'print X' EXIT; eval 'print $((1/0)) && > /dev/null'; print \
			 after:$?",
			"X\n",
			"(eval):1: division by zero\n",
			1,
		),
		(
			"trap 'print Z' ZERR; for (( i = 0; 1/0; i++ )); do :; done; print after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; for (( i = 0; 1/0; i++ )); do :; done; print after:$?",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'print Z' ZERR; for (( i = 0; i < 0; i++ )); do :; done && false; print after:$?",
			"after:1\n",
			"",
			0,
		),
	]);
}

/// The checks of a list's failed last command run once it is over: after
/// its redirections are undone and, without `DEBUG_BEFORE_CMD`, after the
/// DEBUG trap that follows the list.
#[test]
fn checks_wait_for_the_end_of_the_list() {
	check(&[
		("trap 'print Z' ZERR; false >/dev/null; print after:$?", "Z\nafter:1\n", "", 0),
		("trap 'print Z' ZERR; [[ a = b ]] >/dev/null; print after:$?", "Z\nafter:1\n", "", 0),
		("trap 'print Z' ZERR; { false; } >/dev/null; print after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; (( 0 )) >/dev/null; print after:$?", "Z\nafter:1\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; [[ a = b ]] \
			 >/dev/null; print after:$?",
			"D:0\nD:0\nD:1\nZ:1\nafter:1\nD:0\n",
			"",
			0,
		),
		(
			"setopt errexit nodebugbeforecmd; TRAPDEBUG(){ print D:$?; }; trap 'print Z:$?' ZERR; \
			 false; print after",
			"D:0\nD:0\nD:1\nZ:1\n",
			"",
			1,
		),
		(
			"setopt errexit nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; \
			 false; print after",
			"D:0\nD:0\nD:1\nZ:1\n",
			"",
			1,
		),
		(
			"setopt errexit nodebugbeforecmd; trap ': $(:); print D:$?' DEBUG; trap 'print Z:$?' \
			 ZERR; false; print after",
			"D:0\nD:0\nD:0\nZ:1\n",
			"",
			1,
		),
		(
			"setopt nodebugbeforecmd; TRAPDEBUG(){ if (( $? )); then return 7; fi; return 0; }; trap \
			 'print Z:$?' ZERR; f(){ false; print in; }; f; print after:$?",
			"",
			"",
			7,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; setopt errexit; print $((1/0)); print \
			 after",
			"D:0\nD:0\n",
			"zsh:1: division by zero\n",
			1,
		),
	]);
}

/// `ERR_RETURN` in a trap's action text ends only the action, after its
/// always-lists; the code it interrupted goes on with its own checks. A
/// trap that forces a return under `ERR_EXIT` exits with its value, with
/// no `EXIT` trap.
#[test]
fn errreturn_in_a_trap_action_ends_the_action() {
	check(&[
		(
			"setopt errreturn; trap 'print Z:$?; (exit 3); print tail' ZERR; f(){ (exit 7); print \
			 in; }; f; print after:$?",
			"Z:7\nafter:7\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print Z; false; print tail' ZERR; false; print after:$?",
			"Z\n",
			"",
			1,
		),
		(
			"setopt errreturn; trap 'print Z:$?; false; print tail' ZERR; f(){ (exit 7); print in; \
			 }; f; print after:$?",
			"Z:7\nafter:7\n",
			"",
			0,
		),
		(
			"setopt errreturn; TRAPZERR(){ print Z:$?; false; print tail; }; f(){ (exit 7); print \
			 in; }; f; print after:$?",
			"Z:7\nafter:7\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap '{ false; print in; } always { print A; }; print tail' ZERR; \
			 f(){ (exit 7); print f; }; f; print after:$?",
			"A\nafter:7\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap '{ false; print in; } always { print A; }; print tail' ZERR; \
			 false; print after:$?",
			"",
			"",
			1,
		),
		(
			"setopt errreturn; f(){ trap 'false; print t' USR1; kill -USR1 $$; print f:$?; }; f; \
			 print after:$?",
			"f:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'g; print t:$?' USR1; g(){ false; print g; }; f(){ kill -USR1 \
			 $$; print f:$?; }; f; print after:$?",
			"f:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'echo EXIT' EXIT; TRAPZERR(){ return 3 }; f(){ false; echo inf }; \
			 f; echo after:$?",
			"",
			"",
			3,
		),
		(
			"setopt errreturn; trap 'print Z; return 4' ZERR; f(){ false; echo inf }; f; echo \
			 after:$?",
			"Z\nafter:4\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'echo EXIT' EXIT; trap 'print Z; return 3' ZERR; false; echo \
			 after:$?",
			"Z\nEXIT\n",
			"",
			3,
		),
		(
			"setopt errexit nodebugbeforecmd; trap 'echo EXIT' EXIT; TRAPDEBUG(){ (( $? )) && return \
			 5; return 0; }; false; echo after:$?",
			"",
			"",
			5,
		),
		("setopt errexit; TRAPZERR(){ return 3 }; false; echo after:$?", "", "", 3),
		("TRAPZERR(){ return 3 }; f(){ false; echo inf }; f; echo after:$?", "", "", 3),
		(
			"setopt errreturn; TRAPZERR(){ return 3 }; f(){ false; echo inf }; f; echo after:$?",
			"",
			"",
			3,
		),
		("setopt errexit; TRAPZERR(){ print Z; return 0 }; false; echo after:$?", "Z\n", "", 1),
		("setopt errexit; TRAPZERR(){ print Z; false }; false; echo after:$?", "Z\n", "", 1),
		("setopt errexit; trap 'print Z; return 3' ZERR; false; echo after:$?", "Z\n", "", 3),
		(
			"setopt errexit nodebugbeforecmd; TRAPDEBUG(){ if [[ $GO = y ]]; then return 7; fi; }; \
			 GO=y; print unreachable",
			"",
			"",
			7,
		),
		(
			"setopt errexit; TRAPDEBUG(){ if [[ $GO = y ]]; then return 7; fi; }; GO=y; print \
			 unreachable",
			"",
			"",
			7,
		),
		(
			"setopt nodebugbeforecmd; trap 'print Z:$?' ZERR; TRAPDEBUG(){ if [[ $GO = y ]]; then \
			 return 7; fi; }; GO=y; print unreachable",
			"",
			"",
			7,
		),
		(
			"setopt errexit nodebugbeforecmd; TRAPDEBUG(){ if [[ $GO = y ]]; then return 7; fi; }; \
			 GO=y",
			"",
			"",
			7,
		),
		(
			"setopt errexit nodebugbeforecmd; TRAPDEBUG(){ if [[ $GO = y ]]; then return 7; fi; }; \
			 f(){ GO=y; print inf; }; f; print after",
			"",
			"",
			7,
		),
	]);
}

/// In a DEBUG trap zsh runs no `ZERR` trap and no `ERR_EXIT`, and
/// `ERR_RETURN` only in a function the trap calls (`noerrexit`).
#[test]
fn a_debug_trap_runs_no_zerr_or_errexit() {
	check(&[
		(
			"setopt nodebugbeforecmd; trap 'g' DEBUG; g(){ setopt localoptions errreturn; false; \
			 print g-tail; }; print one; print two",
			"one\ntwo\n",
			"zsh:1: command not found: g\n",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'setopt errexit; false; print dtail' DEBUG; print one; \
			 print after:$?",
			"dtail\none\ndtail\nafter:0\ndtail\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print Z' ZERR; trap 'false; print dtail:$?' DEBUG; print \
			 one",
			"dtail:1\none\ndtail:1\n",
			"",
			0,
		),
		(
			"setopt errreturn nodebugbeforecmd; trap 'print D:$?; false' DEBUG; print after",
			"D:0\nafter\nD:0\n",
			"",
			0,
		),
		("setopt errreturn; trap 'print D:$?; false' DEBUG; print after", "D:0\nafter\n", "", 0),
	]);
}

/// `return N` (N not 0) has its list's checks where it ran: the DEBUG
/// trap after the list, the `ZERR` trap, then `ERR_EXIT` as the trap left
/// it; the caller's list then skips them. At the top level of a script
/// `return` exits at once.
#[test]
fn an_explicit_return_has_its_checks_in_the_function() {
	check(&[
		(
			"trap 'print Z:$funcstack; setopt errexit' ZERR; f(){ return 7; }; f; print after:$?",
			"Z:f\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print Z:$funcstack; unsetopt errexit' ZERR; f(){ return 7; }; f; \
			 print after:$?",
			"Z:f\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ return 7; }; f; print after:$?",
			"Z:f\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ setopt localtraps; trap 'print L:$funcstack' ZERR; \
			 return 7; }; f; print after:$?",
			"L:f\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ return 7 || print ALT; }; f; print after:$?",
			"Z:f\nafter:7\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?:$funcstack' DEBUG; trap 'print \
			 Z:$?:$funcstack' ZERR; f(){ return 7; }; f; print after:$?",
			"D:0:\nD:0:\nD:0:\nD:7:f\nZ:7:f\nD:7:\nafter:7\nD:0:\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print Z:$?' ZERR; trap 'print X' EXIT; return 7; print after",
			"X\n",
			"",
			7,
		),
		(
			"TRAPZERR(){ print Z:$funcstack; }; f(){ return 7; }; f; print after:$?",
			"Z:TRAPZERR f\nafter:7\n",
			"",
			0,
		),
		(
			"setopt errexit nodebugbeforecmd; trap 'print D:$?:$funcstack' DEBUG; trap 'print \
			 Z:$?:$funcstack' ZERR; f(){ return 7; }; f; print after:$?",
			"D:0:\nD:0:\nD:0:\nD:7:f\nZ:7:f\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print Z:$funcstack' ZERR; f(){ return 7; }; f || print alt:$?; \
			 print after:$?",
			"alt:7\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'unsetopt errexit; print Z:$funcstack' ZERR; f(){ return 7; }; f; \
			 print after:$?",
			"Z:f\nafter:7\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print Z:$funcstack' ZERR; f(){ return 7 || :; }; f; print \
			 after:$?",
			"Z:f\nafter:7\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; f(){ return \
			 3; }; true | f; print after:$?",
			"D:0\nD:0\nD:0\nD:3\nZ:3\nD:3\nafter:3\nD:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ return 7; print no; }; f; print after:$?",
			"Z:f\nafter:7\n",
			"",
			0,
		),
		("setopt errexit; trap 'print X' EXIT; f(){ return 7; }; f; print after", "", "", 7),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ true | return 7; print no; }; f; print after:$?",
			"Z:f\nafter:7\n",
			"",
			0,
		),
		("setopt errexit; trap 'print X' EXIT; f(){ false; }; f; print after", "", "", 1),
		("setopt errexit; trap 'print X' EXIT; g(){ false; }; f(){ g; }; f; print after", "", "", 1),
		("setopt errexit; trap 'print X' EXIT; false; print after", "X\n", "", 1),
		("setopt errexit; f(){ trap 'print FX' EXIT; false; }; f; print after", "FX\n", "", 1),
	]);
}

/// The last stage of a pipeline, which the shell runs itself, has no
/// list of its own: the checks are the pipeline's, at its list's end.
#[test]
fn the_last_pipeline_stage_has_the_pipelines_checks() {
	check(&[
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; true | false; \
			 print after:$?",
			"D:0\nD:0\nD:1\nZ:1\nafter:1\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; true | { \
			 false && :; } always { :; }; print after:$?",
			"D:0\nD:0\nD:1\nD:0\nD:1\nZ:1\nafter:1\nD:0\n",
			"",
			0,
		),
		(
			"setopt errexit nodebugbeforecmd; trap 'print D:$?' DEBUG; true | false; print after:$?",
			"D:0\nD:1\n",
			"",
			1,
		),
		(
			"setopt errreturn nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; \
			 f(){ true | false; print in; }; f; print after:$?",
			"D:0\nD:0\nD:0\nD:1\nZ:1\nD:1\nafter:1\nD:0\n",
			"",
			0,
		),
		("trap 'print Z:$?' ZERR; true | false; print after:$?", "Z:1\nafter:1\n", "", 0),
		("setopt errexit; true | false; print after:$?", "", "", 1),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; true | false \
			 >/dev/null; print after:$?",
			"D:0\nD:0\nD:1\nZ:1\nafter:1\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; true | false \
			 && print no; print after:$?",
			"D:0\nD:0\nD:1\nafter:1\nD:0\n",
			"",
			0,
		),
		("setopt errexit; ! true | true; print after:$?", "after:1\n", "", 0),
		("trap 'print Z:$?' ZERR; false | true; print after:$?", "after:0\n", "", 0),
		("setopt errreturn; f(){ true | false; print in:$?; }; f; print after:$?", "", "", 1),
	]);
}

/// A final `!` pipeline sets `this_noerrexit` before it runs, so a list
/// it runs in the shell (a function's, also one whose body is a single
/// command, an anonymous function's) clears it again; a subshell's or
/// an empty body's does not.
#[test]
fn a_list_a_negated_pipeline_runs_clears_its_flag() {
	check(&[
		("setopt errexit; f() :; ! f; print after:$?", "", "", 1),
		("setopt errexit; f(){ }; ! f; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f() ( : ); ! f; print after:$?", "", "", 1),
		("setopt errexit; f(){ :; }; true && ! f; print after:$?", "", "", 1),
		("setopt errexit; f(){ :; }; ! true | f; print after:$?", "", "", 1),
		("setopt errexit; ! [[ -z a ]]; print after:$?", "after:0\n", "", 0),
		("setopt errexit; if true; then :; fi && ! [[ -z a ]]; print after:$?", "after:0\n", "", 0),
		("setopt errexit; f(){ (true) & wait; }; ! f; print after:$?", "", "", 1),
		("setopt errexit; f(){ ! ( : ); }; f; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ ! true | :; }; f; print after:$?", "after:1\n", "", 0),
		("setopt errexit; ! () { :; }; print after:$?", "", "", 1),
		("setopt errexit; f(){ ! :; }; f; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f() ( : ); true && ! f; print after:$?", "", "", 1),
		("setopt errexit; f() :; ! true | f; print after:$?", "", "", 1),
		("setopt errexit; f(){ }; ! true | f; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ :; }; f && ! true | :; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ false; }; f || ! true | :; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ :; }; f; ! true | :; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ :; }; ! f | :; print after:$?", "after:1\n", "", 0),
		("setopt errexit; f(){ :; }; ! { f; }; print after:$?", "after:1\n", "", 0),
		("setopt errexit; ! true | () { :; }; print after:$?", "", "", 1),
		("setopt errexit; g(){ :; }; f(){ ! g; }; f; print after:$?", "", "", 1),
		("setopt errexit; g(){ :; }; f(){ ! true | g; }; f; print after:$?", "", "", 1),
	]);
}

/// A function body that is not in braces is a list of one command: it
/// has its own DEBUG trap and its own checks.
#[test]
fn a_function_body_not_in_braces_is_a_list() {
	check(&[
		("trap 'print D' DEBUG; f() print X; f; print after", "D\nD\nD\nX\nD\nafter\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f() false; f; print after:$?",
			"D:0\nD:0\nD:1\nD:1\nafter:1\nD:0\n",
			"",
			0,
		),
		("trap 'print Z' ZERR; f() false; f; print after:$?", "Z\nafter:1\n", "", 0),
		("setopt errreturn; g() false; f(){ g; print inf:$?; }; f; print after:$?", "", "", 1),
	]);
}

/// A compound command's failed redirection is checked like the command;
/// a signal trap's lists keep the checks the code it interrupted holds;
/// `ERR_RETURN` in an `eval` in a trap's action ends the action; a trap's
/// error in a try-list ends the try-list; `ERR_RETURN` still applies after a
/// failure's ZERR trap.
#[test]
fn redirections_signal_traps_eval_in_traps_and_try_lists() {
	check(&[
		(
			"trap 'print Z:$?' ZERR; if true; then :; fi && { :; } \
			 </definitely-missing-errlevel-round2; print after:$?",
			"after:1\n",
			"zsh:1: no such file or directory: /definitely-missing-errlevel-round2\n",
			0,
		),
		(
			"setopt errexit; if true; then :; fi && { :; } </definitely-missing-errlevel-round2; \
			 print after:$?",
			"after:1\n",
			"zsh:1: no such file or directory: /definitely-missing-errlevel-round2\n",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; { :; } </definitely-missing-errlevel-round2; print after:$?",
			"Z:1\nafter:1\n",
			"zsh:1: no such file or directory: /definitely-missing-errlevel-round2\n",
			0,
		),
		(
			"trap 'false; print U' USR1; trap 'print Z:$?' ZERR; kill -USR1 $$ 2147483647; print \
			 after:$?",
			"U\nZ:1\nafter:1\n",
			"zsh:kill:1: kill 2147483647 failed: no such process\n",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'false; print U' USR1; trap \
			 'print Z:$?' ZERR; kill -USR1 $$ 2147483647; print after:$?",
			"D:0\nD:0\nD:0\nU\nD:1\nZ:1\nafter:1\nD:0\n",
			"zsh:kill:1: kill 2147483647 failed: no such process\n",
			0,
		),
		(
			"setopt errreturn; trap 'print $((1/0)); print TAIL' ZERR; f(){ (exit 7); print F; }; f; \
			 print after:$?",
			"after:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'eval \"false; print E\"; print TAIL' ZERR; f(){ (exit 7); print \
			 F; }; f; print after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ setopt localtraps; trap '' ZERR; eval 'print $((1/0))'; }; f; \
			 print after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'print Z' ZERR; f(){ eval 'print $((1/0))' || print inner:$?; \
			 print in; }; f || print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; f(){ eval 'false; print inner'; print F; }; f || print alt:$?; print \
			 after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'if [[ $go = 1 ]]; then go=0; print $((1/0)); fi' DEBUG; \
			 { go=1; print continued; } always { print A:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; \
			 print after",
			"A:1\nafter\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'go=0; print $((1/0))' ZERR; { false; print continued; } always { print \
			 A:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after",
			"A:1\nafter\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; trap 'go=0; print $((1/0))' ZERR; f(){ { (exit 7); print continued; } \
			 always { print A:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; }; f; print after:$?",
			"A:1\nafter:1\n",
			"f: division by zero\nf: division by zero\n",
			0,
		),
		("trap 'print Z:$?' ZERR; [[ ! a = a ]] >/dev/null; print after:$?", "Z:1\nafter:1\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; (( 0 )) \
			 >/dev/null; print after:$?",
			"D:0\nD:0\nD:1\nZ:1\nafter:1\nD:0\n",
			"",
			0,
		),
		("setopt errreturn; trap 'false; print D' DEBUG; print A", "D\nA\n", "", 0),
		(
			"setopt nodebugbeforecmd; TRAPDEBUG(){ print D:$?:$LINENO; }; TRAPZERR(){ print \
			 Z:$?:$LINENO; }; false; print after:$?",
			"D:0:0\nD:0:0\nD:1:0\nZ:1:0\nafter:1\nD:0:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print X' EXIT; f(){ setopt localoptions noerrexit; g; }; g(){ \
			 setopt localoptions errexit; print $((1/0)) && :; }; eval f; print after:$?",
			"",
			"g: division by zero\n",
			1,
		),
		(
			"setopt localtraps; trap 'print Z:$?' ZERR; f(){ trap '' ZERR; false; }; f && :; print \
			 after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ setopt localoptions noerrreturn; print $((1/0)); }; eval f; \
			 print after:$?",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errexit nodebugbeforecmd; trap 'unsetopt errexit; print D:$?' DEBUG; trap 'print \
			 Z:$?' ZERR; false; print after:$?",
			"D:0\nD:0\nD:0\nZ:1\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'f() { setopt localoptions noerrexit; :; }; f; unsetopt errexit' \
			 ZERR; false; print after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'print $((1/0))' ZERR; { false; } always { print A:$?; }; print after",
			"A:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'print $((1/0))' ZERR; f(){ { false; } always { print A:$?; }; print after; }; f",
			"A:1\n",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errreturn; trap 'echo Z' ZERR; f() { false; print no; }; f; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z' ZERR; f() { eval 'false'; print no; }; f; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'echo Z' ZERR; f() { eval 'false; print in'; print no; }; f; \
			 print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ echo Z; }; setopt errreturn; f(){ false; print no; }; f; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'echo Z' ZERR; setopt errreturn; f(){ false; print no; }; f; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ echo Z:$?; }; setopt errreturn; f(){ g(){ false; print no-g; }; g; print \
			 no-f; }; f; print after:$?",
			"Z:1\nno-f\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ echo Z; }; setopt errreturn; f(){ false || print or; print yes; }; f; print \
			 after:$?",
			"or\nyes\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ echo Z; return 0; }; setopt errreturn; f(){ false; print no; }; f; print \
			 after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ echo Z; return 5; }; setopt errreturn; f(){ false; print no; }; f; print \
			 after:$?",
			"Z\n",
			"",
			5,
		),
		("TRAPZERR(){ echo Z; }; setopt errreturn; false; print top:$?", "Z\n", "", 1),
		(
			"TRAPZERR(){ echo Z; }; setopt errreturn; f(){ { false; print no; } always { print \
			 al:$?; }; print F:$?; }; f; print after:$?",
			"Z\nal:1\nZ\nafter:1\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ echo Z; }; setopt errreturn; . /tmp/pz/z1.zsh; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ echo Z; }; setopt errreturn; f(){ for i in 1 2; do false; print no:$i; \
			 done; print no-f; }; f; print after:$?",
			"Z\nafter:1\n",
			"",
			0,
		),
		("setopt errreturn; f() { eval 'false'; print no; }; f; print after:$?", "", "", 1),
		("set -e\ntrap 'echo a:$LINENO' EXIT\nf() {\n  false\n}\nf\necho no", "", "", 1),
		(
			"trap 'print Z:$?' ZERR; f(){ eval 'return 3 || :'; print no; }; f; print after:$?",
			"Z:3\nafter:3\n",
			"",
			0,
		),
	]);
}

/// As a `return` or `ERR_RETURN` leaves lists, each list it leaves runs
/// its DEBUG trap after it (`NO_DEBUG_BEFORE_CMD`), innermost first: the
/// returning command's own list, then each list around it in the function
/// and in the `eval`s it is in, once the redirections of the compound
/// commands it left are undone; an always-list runs where its try-list is
/// left. Controls: no DEBUG trap, or `DEBUG_BEFORE_CMD`.
#[test]
fn a_return_runs_the_debug_trap_of_each_list_it_leaves() {
	check(&[
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ return 0; print no; }; f; print \
			 after:$?",
			"D:0\nD:0\nD:0\nD:0\nafter:0\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ if true; then return 0; fi; \
			 print no; }; f; print after:$?",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter:0\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ while true; do return 3; done; \
			 print no; }; f; print after:$?",
			"D:0\nD:0\nD:0\nD:3\nD:3\nD:3\nafter:3\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ { { return 4; }; print no1; }; \
			 print no2; }; f; print after:$?",
			"D:0\nD:0\nD:4\nD:4\nD:4\nD:4\nafter:4\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ { return 5; } always { print A; \
			 }; print no; }; f; print after:$?",
			"D:0\nD:0\nD:5\nA\nD:0\nD:5\nD:5\nafter:5\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ eval 'return 6'; print no; }; f; \
			 print after:$?",
			"D:0\nD:0\nD:6\nD:6\nD:6\nafter:6\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd errreturn; trap 'print D:$?' DEBUG; f(){ if true; then false; \
			 fi; print no; }; f; print after:$?",
			"D:0\nD:0\nD:0\nD:1\nD:1\nD:1\n",
			"",
			1,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$? >&2' DEBUG; f(){ { return 4; } 2>/dev/null; \
			 print no; }; f; print after:$?",
			"after:4\n",
			"D:0\nD:0\nD:4\nD:4\nD:0\n",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$? >&2' DEBUG; f(){ { { return 4; } 2>/dev/null; \
			 print no; } 2>&1; print no2; }; f; print after:$?",
			"D:4\nafter:4\n",
			"D:0\nD:0\nD:4\nD:4\nD:0\n",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z' ZERR; f(){ for i in 1 \
			 2; do if true; then return 2; fi; done; print no; }; f; print after:$?",
			"D:0\nD:0\nD:0\nD:0\nD:2\nZ\nD:2\nD:2\nD:2\nafter:2\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ case a in a) return 3;; esac; \
			 print no; }; f; print after:$?",
			"D:0\nD:0\nD:3\nD:3\nD:3\nafter:3\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ while true; do { return 2; } \
			 always { print A; }; done; }; f; print after:$?",
			"D:0\nD:0\nD:0\nD:2\nA\nD:0\nD:2\nD:2\nD:2\nafter:2\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd errreturn; trap 'print D:$?' DEBUG; f(){ eval 'false; print \
			 no'; print no2; }; f; print after:$?",
			"D:0\nD:0\nD:1\nD:1\nD:1\n",
			"",
			1,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ { return 4; }; }; g(){ f; print \
			 g:$?; }; g; print after:$?",
			"D:0\nD:0\nD:0\nD:4\nD:4\nD:4\ng:4\nD:0\nD:0\nafter:0\nD:0\n",
			"",
			0,
		),
		(
			"setopt debugbeforecmd; trap 'print D:$?' DEBUG; f(){ if true; then return 3; fi; print \
			 no; }; f; print after:$?",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:3\nafter:3\n",
			"",
			0,
		),
		("f(){ { { return 4; }; print no1; }; print no2; }; f; print after:$?", "after:4\n", "", 0),
		("setopt errreturn; f(){ if true; then false; fi; print no; }; f; print after:$?", "", "", 1),
		(
			"trap 'unsetopt debugbeforecmd; trap \"print D\" DEBUG; print Z' ZERR; f(){ { return 7; \
			 }; }; f; print out:$?",
			"Z\nD\nD\nout:7\nD\n",
			"",
			0,
		),
		(
			"trap 'unsetopt debugbeforecmd; trap \"print D\" DEBUG; print Z' ZERR; f(){ return 7; }; \
			 f; print out:$?",
			"Z\nD\nout:7\nD\n",
			"",
			0,
		),
	]);
}

/// The same for `break` and `continue` (also `break 2`, `continue 2`, a
/// try-list, a redirected compound command, a loop in a function).
/// Control: no DEBUG trap.
#[test]
fn break_and_continue_run_the_debug_trap_of_each_list_they_leave() {
	check(&[
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1 2; do break; print no; \
			 done; print after",
			"D:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1 2; do if true; then break; \
			 fi; print no; done; print after:$?",
			"D:0\nD:0\nD:0\nD:0\nD:0\nafter:0\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; while true; do { { break; }; print \
			 no1; }; print no2; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1 2; do { continue; }; print \
			 no; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1; do for j in 1; do break \
			 2; done; print no; done; print after",
			"D:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$? >&2' DEBUG; for i in 1; do { break; } \
			 2>/dev/null; done; print after",
			"after\n",
			"D:0\nD:0\nD:0\nD:0\n",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ while true; do if true; then \
			 break; fi; done; print inf; }; f; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nD:0\ninf\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1; do { break; } always { \
			 print A; }; print no; done; print after",
			"D:0\nD:0\nA\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1 2; do for j in 1; do \
			 continue 2; done; print no; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; i=0; while (( i++ < 3 )); do if (( i \
			 == 2 )); then break; fi; done; print after:$i",
			"D:0\nD:0\nD:0\nD:1\nD:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter:2\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1 2; do false; continue; \
			 done; print after:$?",
			"D:0\nD:1\nD:0\nD:1\nD:0\nD:0\nafter:0\nD:0\n",
			"",
			0,
		),
		(
			"for i in 1 2; do { { break; }; print no1; }; print no2; done; print after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ break; }; for i in 1 2; do f; \
			 print no; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ continue; }; for i in 1 2; do f; \
			 print no; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ break 2; }; for i in 1; do for j \
			 in 1; do f; print no; done; print no2; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; for i in 1 2; do eval 'break'; print \
			 no; done; print after",
			"D:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ { break; }; print nof; }; g(){ \
			 f; print nog; }; for i in 1 2; do g; print no; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ setopt localoptions localloops; \
			 break; }; for i in 1 2; do f; print in:$i; done; print after",
			"D:0\nD:0\nD:0\nD:0\nD:0\nD:0\nafter\nD:0\n",
			"",
			0,
		),
		("f(){ break; }; for i in 1 2; do f; print no; done; print after", "after\n", "", 0),
	]);
}

/// The connectors after a failed `return` decide its list's checks: a
/// `||` keeps them, a `&&` to the list's end skips them, a `!` it reaches
/// inverts the status; at an `eval`'s end the checks are the `eval`
/// command's. Controls: `&&`, a compound command, an `if` test.
#[test]
fn the_connectors_after_a_return_decide_its_checks() {
	check(&[
		(
			"trap 'print Z:$funcstack' ZERR; f(){ return 3 || print more; print no; }; f; print \
			 after:$?",
			"Z:f\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ eval 'return 3' || print more; print no; }; f; \
			 print after:$?",
			"Z:f\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ ! return 3; print no; }; f; print after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ return 3 || ! print x; print no; }; f; print after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$zsh_eval_context' ZERR; f(){ eval 'return 7'; print no; }; f; print \
			 after:$?",
			"Z:cmdarg shfunc eval trap\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$zsh_eval_context' ZERR; f(){ eval 'return 3 || :'; print no; }; f; print \
			 after:$?",
			"Z:cmdarg shfunc eval trap\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$zsh_eval_context' ZERR; f(){ eval 'return 3' || print more; print no; }; \
			 f; print after:$?",
			"Z:cmdarg shfunc trap\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ return 3 && print more; print no; }; f; print \
			 after:$?",
			"Z:\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ eval 'return 3' && print more; print no; }; f; \
			 print after:$?",
			"Z:\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ { return 3; } || print more; print no; }; f; print \
			 after:$?",
			"Z:\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ if return 3; then print t; fi; print no; }; f; \
			 print after:$?",
			"Z:\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f(){ return 3 && print x || print y; print no; }; f; print after:$?",
			"Z\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print Z:$zsh_eval_context' ZERR; f(){ eval 'return 3' && print more; print no; }; \
			 f; print after:$?",
			"Z:cmdarg trap\nafter:3\n",
			"",
			0,
		),
	]);
}

/// `ERR_EXIT` after a `TRAPNAL` function's forced return or an error in a
/// try-list exits without the always-list. Controls: a plain failure in a
/// try-list; no `ERR_EXIT`.
#[test]
fn errexit_after_a_forced_return_or_error_in_a_try_list() {
	check(&[
		(
			"setopt errexit; TRAPINT() { setopt localoptions noerrexit; return 5; }; { (kill -INT \
			 $$); } always { echo A:$?:$TRY_BLOCK_INTERRUPT; }; echo after",
			"",
			"",
			5,
		),
		(
			"setopt errexit; TRAPUSR1() { setopt localoptions noerrexit; return 5; }; { (kill -USR1 \
			 $$); } always { echo A:$?:$TRY_BLOCK_ERROR; }; echo after",
			"",
			"",
			5,
		),
		(
			"setopt errexit; { print $((1/0)) } always { echo A:$?:$TRY_BLOCK_ERROR; }; echo after",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; TRAPUSR1() { setopt localoptions noerrexit; return 5; }; f() { (kill \
			 -USR1 $$); echo f; }; { f } always { echo A:$?:$TRY_BLOCK_ERROR; }; echo after",
			"",
			"",
			5,
		),
		("setopt errexit; { false; echo no } always { echo A:$?; }; echo after", "", "", 1),
		(
			"TRAPUSR1() { return 5; }; { (kill -USR1 $$); echo in:$?; } always { echo \
			 A:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"A:5:1\n",
			"",
			5,
		),
	]);
}

/// `ERR_RETURN` in a function called from a condition: left of `&&`/`||`
/// in it does not turn `ERR_RETURN` off (zsh sets `NOERREXIT_RETURN` there
/// only where `noerrexit` was 0), an `if`/`while` test or a `!` does.
/// Controls: the function called outside a condition; `ERR_EXIT`.
#[test]
fn errreturn_in_a_function_called_from_a_condition() {
	check(&[
		(
			"setopt errreturn; f(){ { false; print x; } || print inner; print in; }; f || print \
			 alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ { false; print x; } && print inner; print in; }; f || print \
			 alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ { false; print x; } || print inner; print in; }; if f; then \
			 print t; fi; print after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; g(){ { false; print x; } || print inner; print G; }; f(){ g; print F; \
			 }; f || print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ eval 'false; print x' || print inner; print in; }; f || print \
			 alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn errexit; f(){ { false; print x; } || print inner; print in; }; f || \
			 print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print Z' ZERR; f(){ { false; print x; } || print inner; print \
			 in; }; f || print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ { false; print x; } || print inner; print in; }; while f; do \
			 break; done; print after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ { false; print x; } || print inner; print in; }; ! f; print \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ eval 'false' || print inner:$?; print in; }; f || print alt:$?; \
			 print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ eval 'eval \"false; print in2\"; print inner'; print F; }; f || \
			 print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; g(){ eval 'false; print inner'; print G; }; f(){ g; print F; }; f || \
			 print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print Z' ZERR; f(){ eval 'false; print inner'; print F; }; f || \
			 print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ { false; print x; } || print inner; print in; }; f; print \
			 after:$?",
			"x\nin\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ if { false; print x; }; then print t; fi; print in; }; f || \
			 print alt:$?; print after:$?",
			"x\nt\nin\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ! { false; print x; }; print in; }; f || print alt:$?; print \
			 after:$?",
			"x\nin\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ false && print x; print in; }; f || print alt:$?; print after:$?",
			"in\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ false || print inner; print in; }; f || print alt:$?; print \
			 after:$?",
			"inner\nin\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errexit; f(){ { false; print x; } || print inner; print in; }; f || print \
			 alt:$?; print after:$?",
			"x\nin\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ eval 'false; print inner'; print F; }; f; print after:$?",
			"",
			"",
			1,
		),
		(
			"setopt errreturn; f(){ eval 'false; print inner' || print x; print F; }; f; print \
			 after:$?",
			"inner\nF\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ false; print inner; }; f || print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errexit; f(){ eval 'false; print inner'; print F; }; f || print alt:$?; print \
			 after:$?",
			"inner\nF\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ if eval 'false; print inner'; then print t; fi; print F; }; f; \
			 print after:$?",
			"inner\nt\nF\nafter:0\n",
			"",
			0,
		),
		(
			"f(){ eval 'print $((1/0))' || print inner:$?; print in; }; f || print alt:$?; print \
			 after:$?",
			"inner:1\nin\nafter:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; f(){ ! false; print in; }; f || print alt:$?; print after:$?",
			"in\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ! eval 'false; print x'; print in; }; f || print alt:$?; print \
			 after:$?",
			"x\nalt:1\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ if eval 'false; print x'; then print t; fi; print in; }; f || \
			 print alt:$?; print after:$?",
			"x\nt\nin\nafter:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ true || eval 'false; print x'; false || eval 'false; print y'; \
			 print in; }; f || print alt:$?; print after:$?",
			"alt:1\nafter:0\n",
			"",
			0,
		),
	]);
}

/// A `return` or `ERR_RETURN` that leaves an always-list leaves with the
/// try-list's status (zsh `exectry` returns it whatever ends the
/// always-list), also as the lists it leaves run their DEBUG trap.
/// Controls: an always-list that ends on its own; a ZERR trap.
#[test]
fn a_return_from_an_always_list_keeps_the_try_lists_status() {
	check(&[
		("f(){ { return 7; } always { return 9; }; }; f; print out:$?", "out:7\n", "", 0),
		("f(){ { :; } always { return 9; }; }; f; print out:$?", "out:0\n", "", 0),
		(
			"setopt errreturn; f(){ { :; } always { false; }; print no; }; f; print out:$?",
			"out:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap ':' ZERR; f(){ { :; } always { false; }; }; f; print out:$?",
			"out:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap ':' ZERR; f(){ { { :; } always { false; }; } always { print \
			 cleanup:$?; }; }; f; print out:$?",
			"cleanup:0\nout:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ { return 7; } always { return 9; \
			 }; }; f; print out:$?",
			"D:0\nD:0\nD:7\nD:9\nD:7\nD:7\nout:7\nD:0\n",
			"",
			0,
		),
		(
			"setopt errreturn nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ { :; } always { false; \
			 }; print no; }; f; print out:$?",
			"D:0\nD:0\nD:0\nD:1\nD:0\nD:0\nout:0\nD:0\n",
			"",
			0,
		),
		("f(){ { :; } always { false; }; }; f; print out:$?", "out:0\n", "", 0),
	]);
}

/// After a `return`, the `&&`/`||` chain of each list it leaves goes on
/// (zsh `execlist` with `retflag`), also out of an `eval` in a function's
/// subshell: a pipeline zsh parsed simple runs (scalar assignments, a
/// function definition, an anonymous function without arguments, `[[ ]]`,
/// `(( ))`, or a compound command of only those, whose own lists do not
/// run and whose loops leave after one pass); any other leaves the status
/// (a skipped `!` inverts it, a skipped `coproc` sets 0); a command
/// substitution in it runs nothing; an anonymous function ends the return
/// (an empty one sets 0). A return out of a pipeline's last stage goes on
/// in the pipeline's list once the pipeline is over (`$pipestatus`). The
/// next list never runs. Controls: `false`, a subshell, `typeset`,
/// `nocorrect`, an array, a redirection (also before a definition or after
/// its braced body), `&&` after a failure, no connector, a first stage.
#[test]
fn a_return_goes_on_through_the_connectors_of_each_list_it_leaves() {
	check(&[
		("f(){ return 0 && false && x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ return 7 || false || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ return 0 && print hi && x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ return 7 || false && x=1; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || ! [[ a = b ]]; }; f; print out:$?", "out:0\n", "", 0),
		("f(){ return 7 || ! [[ a = a ]]; }; f; print out:$?", "out:0\n", "", 0),
		("f(){ return 7 || { x=1; }; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || x=1 y=2; }; f; print out:$?:${x-unset}:${y-unset}", "out:0:1:2\n", "", 0),
		("f(){ return 7 || typeset -g x=1; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || x=1 true; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || [[ a = b ]] || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("setopt errexit; f(){ return 7 || [[ a = b ]]; print no; }; f; print after:$?", "", "", 1),
		(
			"trap 'print Z:$?' ZERR; f(){ return 7 || [[ a = b ]]; print no; }; f; print after:$?",
			"Z:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ return 7 || [[ a = a ]]; print no; }; f; print after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ return 7 || [[ a = b ]]; }; f; \
			 print out:$?",
			"D:0\nD:0\nD:1\nD:1\nout:1\nD:0\n",
			"",
			0,
		),
		("f(){ return 7 || (( x = 5 )); }; f; print out:$?:${x-unset}", "out:0:5\n", "", 0),
		("f(){ return 7 || x=$(print sub); }; f; print out:$?:${x-unset}", "out:7:\n", "", 0),
		("f(){ eval 'return 7 || x=8'; print no; }; f; print out:$?:${x-unset}", "out:0:8\n", "", 0),
		("f(){ return 0 || x=1; }; f; print out:$?:${x-unset}", "out:0:unset\n", "", 0),
		("f(){ return 0 && x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ return 7 || [[ a = b ]] 2>/dev/null; }; f; print out:$?", "out:7\n", "", 0),
		("f(){ return 7 || ( exit 3 ); }; f; print out:$?", "out:7\n", "", 0),
		(
			"f(){ return 7 || g(){ :; }; }; f; print out:$?; whence -w g",
			"out:0\ng: function\n",
			"",
			0,
		),
		(
			"f(){ return 7 || x=1; y=2; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:1:unset\n",
			"",
			0,
		),
		("f(){ return 7 || false; }; f; print out:$?", "out:7\n", "", 0),
		("f(){ return 0 && [[ a = b ]] || x=3; }; f; print out:$?:${x-unset}", "out:0:3\n", "", 0),
		("f(){ ! return 7 || x=1; }; f; print out:$?:${x-unset}", "out:0:unset\n", "", 0),
		("f(){ return 7 || x=1 && print hi; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ { return 7; } || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ { return 7; } && x=1; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ { return 0; } && x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		(
			"f(){ if true; then return 7; fi || (( y = 2 )); }; f; print out:$?:${y-unset}",
			"out:0:2\n",
			"",
			0,
		),
		(
			"f(){ while true; do return 7; done || x=1; }; f; print out:$?:${x-unset}",
			"out:0:1\n",
			"",
			0,
		),
		(
			"f(){ { { return 7; } || [[ a = b ]]; } || x=1; }; f; print out:$?:${x-unset}",
			"out:0:1\n",
			"",
			0,
		),
		("f(){ { return 7; } || false; }; f; print out:$?", "out:7\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ { return 7; } || x=1; }; f; \
			 print out:$?:${x-unset}",
			"D:0\nD:0\nD:7\nD:0\nD:0\nout:0:1\nD:0\n",
			"",
			0,
		),
		("f(){ eval 'return 7' || x=1; print no; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		(
			"setopt errreturn; f(){ { false; } || x=1; print no:$?; }; f; print out:$?:${x-unset}",
			"no:0\nout:0:1\n",
			"",
			0,
		),
		(
			"g(){ return 7; }; f(){ g || x=1; print in:$?; }; f; print out:$?:${x-unset}",
			"in:0\nout:0:1\n",
			"",
			0,
		),
		(". /tmp/pz/ret.zsh; print out:$?:${x-unset}", "out:0:9\n", "", 0),
		(
			"trap 'print Z:$?' ZERR; f(){ return 7 || { x=1; }; }; f; print out:$?",
			"Z:7\nout:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ return 7 || { x=1; } 2>/dev/null; }; f; print out:$?",
			"Z:7\nout:7\n",
			"",
			0,
		),
		(
			"f(){ return 7 || if [[ a = b ]]; then x=1; fi; }; f; print out:$?:${x-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"f(){ return 0 && if [[ a = b ]]; then x=1; fi; }; f; print out:$?:${x-unset}",
			"out:0:unset\n",
			"",
			0,
		),
		(
			"f(){ return 0 && while (( i < 3 )); do (( i++ )); done; }; f; print out:$?:${i-unset}",
			"out:0:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || while (( i < 3 )); do (( i++ )); done; }; f; print out:$?:${i-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || until [[ a = a ]]; do x=1; done; }; f; print out:$?:${x-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || for i in a b; do x=$i; done; }; f; print out:$?:${i-unset}:${x-unset}",
			"out:7:a:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || for i in; do x=1; done; }; f; print out:$?:${i-unset}",
			"out:0:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || for i; do x=1; done; }; f q r; print out:$?:${i-unset}",
			"out:7:q\n",
			"",
			0,
		),
		(
			"f(){ return 7 || for ((i=5; i<9; i++)); do x=1; done; }; f; print \
			 out:$?:${i-unset}:${x-unset}",
			"out:0:5:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || repeat 3 (( n++ )); }; f; print out:$?:${n-unset}",
			"out:0:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || repeat 0 (( n++ )); }; f; print out:$?:${n-unset}",
			"out:0:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || case a in a) x=1;; esac; }; f; print out:$?:${x-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || case a in b) x=1;; esac; }; f; print out:$?:${x-unset}",
			"out:0:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || { x=1 } always { y=2 }; print no; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"out:7:unset:2\n",
			"",
			0,
		),
		(
			"f(){ return 7 || () { y=2; }; print after:$?; }; f; print out:$?:${y-unset}",
			"after:7\nout:0:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || () { y=2; } a; print after:$?; }; f; print out:$?:${y-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		("f(){ return 0 && x=$(print sub); }; f; print out:$?:${x-unset}", "out:0:\n", "", 0),
		("f(){ return 0 && [[ $(print a) = a ]]; }; f; print out:$?", "out:1\n", "", 0),
		(
			"f(){ return 7 || (( y = $(print 5) + 1 )); }; f; print out:$?:${y-unset}",
			"out:0:1\n",
			"",
			0,
		),
		(
			"f(){ return 7 || x=1; }; setopt xtrace; f; unsetopt xtrace; print out:$?",
			"out:0\n",
			"+zsh:1> f\n+f:0> return 7\n+f:0> x=1 \n+zsh:1> unsetopt xtrace\n",
			0,
		),
		("f(){ return 7 || { { x=1; }; }; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		(
			"f(){ return 7 || g() { :; } 2>/dev/null; }; f; print out:$?; whence -w g",
			"out:7\ng: none\n",
			"",
			1,
		),
		(
			"setopt errreturn; f(){ eval 'false; print a' || x=1; print b; }; f; print \
			 out:$?:${x-unset}",
			"a\nb\nout:0:unset\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 7; } || false; }; f; print out:$?",
			"Z:7\nout:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ { return 0; } && [[ a = b ]]; }; f; print out:$?",
			"Z:1\nout:1\n",
			"",
			0,
		),
		(
			"setopt errexit; f(){ { return 0; } && [[ a = b ]]; print no; }; f; print out:$?",
			"",
			"",
			1,
		),
		("f(){ ! { return 7; } || x=1; }; f; print out:$?:${x-unset}", "out:0:unset\n", "", 0),
		("f(){ ! { return 0; } || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		(
			"f(){ { if true; then while true; do return 7; done; fi; } || x=1; }; f; print \
			 out:$?:${x-unset}",
			"out:0:1\n",
			"",
			0,
		),
		(
			"f(){ { { return 7; } || y=2; } && x=1; }; f; print out:$?:${y-unset}:${x-unset}",
			"out:0:2:1\n",
			"",
			0,
		),
		(
			"f(){ case a in a) return 7;; esac || x=1; }; f; print out:$?:${x-unset}",
			"out:0:1\n",
			"",
			0,
		),
		(
			"f(){ for i in a b; do return 7; done || x=$i; }; f; print out:$?:${x-unset}",
			"out:0:a\n",
			"",
			0,
		),
		(
			"f(){ { return 7 } always { y=1 } || x=1; }; f; print out:$?:${y-unset}:${x-unset}",
			"out:0:1:1\n",
			"",
			0,
		),
		("f(){ { eval 'return 7'; } || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		(
			"f(){ if return 7; then x=1; fi || y=2; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:unset:2\n",
			"",
			0,
		),
		(
			"f(){ while return 0; do x=1; done && y=2; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:unset:2\n",
			"",
			0,
		),
		(
			"f3(){ return 3; }; f2(){ f3; return; }; f1(){ f2; return; }; f1; print out:$?",
			"out:3\n",
			"",
			0,
		),
		(
			"f(){ return 7 || { x=1 } always { { y=2; } 2>/dev/null; }; }; f; print out:$?:${y-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || [[ -n $(print a) ]] && x=1; }; f; print out:$?:${x-unset}",
			"out:1:unset\n",
			"",
			0,
		),
		(
			"f(){ return 0 && x=$((y=4)); }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:4:4\n",
			"",
			0,
		),
		(
			"f(){ return 7 || ( x=1 ) || y=2; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:unset:2\n",
			"",
			0,
		),
		(
			"f(){ trap 'return 7 || x=1; print t' USR1; kill -USR1 $$; print in; }; f; print \
			 out:$?:${x-unset}",
			"out:0:1\n",
			"",
			0,
		),
		(
			"f(){ eval 'return 7 || x=1' || y=2; print no; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:1:unset\n",
			"",
			0,
		),
		("f(){ ! { return 7 || x=1; }; }; f; print out:$?:${x-unset}", "out:1:1\n", "", 0),
		(
			"f(){ if { return 7 || x=1; }; then y=1; fi; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:1:unset\n",
			"",
			0,
		),
		(
			"f(){ while { return 7 || x=1; }; do y=1; done; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:1:unset\n",
			"",
			0,
		),
		(
			"f(){ return 0 && x=1 && y=2 || z=3; }; f; print out:$?:${x-unset}:${y-unset}:${z-unset}",
			"out:0:1:2:unset\n",
			"",
			0,
		),
		("setopt errreturn; f(){ return 7 || [[ a = b ]]; print no; }; f; print out:$?", "", "", 1),
		(
			"trap 'print Z:$?' ZERR; f(){ return 0 && [[ a = b ]] && x=1; print no; }; f; print \
			 out:$?:${x-unset}",
			"Z:1\nout:1:unset\n",
			"",
			0,
		),
		(
			"f(){ g(){ return 7 || x=1; }; g || y=2; print in:$?; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"in:0\nout:0:1:unset\n",
			"",
			0,
		),
		(
			"f(){ for i in a b; do { return 7; } || x=$i; done; print no; }; f; print \
			 out:$?:${x-unset}",
			"out:0:a\n",
			"",
			0,
		),
		(
			"f(){ return 7 || case a in a) x=1;& b) y=2;; esac; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"out:7:unset:unset\n",
			"",
			0,
		),
		("f(){ return 7 || noglob x=1; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || x=1 2>/dev/null; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || x=1 <<<a; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("g(){ x=g; }; f(){ return 7 || g; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		(
			"f(){ return 7 || { () { y=2; }; }; print after:$?; }; f; print out:$?:${y-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || if true; then { x=1 } always { y=2 }; fi; print no; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"out:7:unset:unset\n",
			"",
			0,
		),
		(
			"f(){ for i in a b; do break || x=1; done; print in:$?:${x-unset}; }; f; print out:$?",
			"in:0:unset\nout:0\n",
			"",
			0,
		),
		(
			"f3(){ return 3; }; f2(){ f3; return; }; f1(){ if true; then { f2; return; }; fi; }; f1; \
			 print out:$?",
			"out:3\n",
			"",
			0,
		),
		(
			"f(){ true | { return 7 || x=1; }; print no; }; f; print out:$?:${x-unset}",
			"out:0:1\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ true | { return 7 || x=1; }; \
			 print no; }; f; print out:$?:${x-unset}",
			"D:0\nD:0\nD:0\nD:0\nD:0\nout:0:1\nD:0\n",
			"",
			0,
		),
		("f(){ true | { return 7; }; print no; }; f; print out:$?", "out:7\n", "", 0),
		("f(){ ! { return 7; }; }; f; print out:$?", "out:0\n", "", 0),
		("f(){ ! { return 0; }; print no; }; f; print out:$?", "out:1\n", "", 0),
		("f(){ ! if true; then return 7; fi; }; f; print out:$?", "out:0\n", "", 0),
		("f(){ { ! { return 7; }; } || x=1; }; f; print out:$?:${x-unset}", "out:0:unset\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ true | { return 0; }; print no; \
			 }; f; print out:$?",
			"D:0\nD:0\nD:0\nD:0\nD:0\nout:0\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ true | { return 7; }; print no; \
			 }; f; print out:$?",
			"D:0\nD:0\nD:7\nD:7\nD:7\nout:7\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ true | return 7; print no; }; f; \
			 print out:$?",
			"D:0\nD:0\nD:7\nD:7\nout:7\nD:0\n",
			"",
			0,
		),
		("f(){ true | { return 7; } || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ true | { return 0; } && x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ ! true | { return 0; } || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ true | return 7 || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		("f(){ { true | { return 7; } } || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		(
			"f(){ true | { return 7; } || { x=1; y=2; }; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:7:unset:unset\n",
			"",
			0,
		),
		(
			"f(){ if true | { return 7; }; then x=1; else y=2; fi; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"out:7:unset:unset\n",
			"",
			0,
		),
		(
			"f(){ while true | { return 0; }; do x=1; break; done && y=2; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"out:0:unset:2\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?' ZERR; f(){ true | { return 7; } || false; }; f; print out:$?",
			"Z:7\nout:7\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ true | { return 7; } || x=1; \
			 print no; }; f; print out:$?:${x-unset}",
			"D:0\nD:0\nD:7\nD:0\nD:0\nout:0:1\nD:0\n",
			"",
			0,
		),
		(
			"f(){ true | { return 0; } && x=$(print sub); }; f; print out:$?:${x-unset}",
			"out:0:\n",
			"",
			0,
		),
		(
			"f(){ { return 7; } | true || x=1; print after; }; f; print out:$?:${x-unset}",
			"after\nout:0:unset\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?:${funcstack[1]-top}' ZERR; f(){ true | { return 7; } || false; }; f; \
			 print out:$?",
			"Z:7:top\nout:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?:${funcstack[1]-top}' ZERR; f(){ true | { return 7; }; print no; }; f; \
			 print out:$?",
			"Z:7:f\nout:7\n",
			"",
			0,
		),
		(
			"trap 'print Z:$?:${funcstack[1]-top}' ZERR; f(){ true | { return 7; } && x=1; }; f; \
			 print out:$?:${x-unset}",
			"Z:7:top\nout:7:unset\n",
			"",
			0,
		),
		("f(){ return 7 || x=`print sub`; }; f; print out:$?:${x-unset}", "out:7:\n", "", 0),
		(
			"f(){ return 7 || x=$(print a; print b >&2); }; f; print out:$?:${x-unset}",
			"out:7:\n",
			"",
			0,
		),
		(
			"f(){ return 7 || x=$(trap 'print T >&2' EXIT; print a); }; f; print out:$?:${x-unset}",
			"out:7:\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$? >&2' DEBUG; f(){ return 7 || x=$(print a); }; \
			 f; print out:$?:${x-unset}",
			"out:7:\n",
			"D:0\nD:0\nD:7\nD:7\nD:0\n",
			0,
		),
		(
			"f(){ while true; do { true | { return 7; } } || x=1; break; done; print after; }; f; \
			 print out:$?:${x-unset}",
			"out:0:1\n",
			"",
			0,
		),
		(
			"f(){ { false | { return 0; } } && x=$pipestatus; }; f; print out:$?:${x-unset}",
			"out:0:1 0\n",
			"",
			0,
		),
		(
			"f(){ { { true | { return 7; } } || x=1; } always { y=2; }; print after; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"out:0:1:2\n",
			"",
			0,
		),
		(
			"f(){ false | { return 0; } && x=$pipestatus; }; f; print out:$?:${x-unset}",
			"out:0:1 0\n",
			"",
			0,
		),
		("f(){ true | eval 'return 7' || x=1; }; f; print out:$?:${x-unset}", "out:0:1\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; f(){ true | eval 'return 7'; print \
			 no; }; f; print out:$?",
			"D:0\nD:0\nD:7\nD:7\nD:7\nout:7\nD:0\n",
			"",
			0,
		),
		(
			"f(){ true | { true | { return 7; } || x=1; } || y=2; }; f; print \
			 out:$?:${x-unset}:${y-unset}",
			"out:0:1:unset\n",
			"",
			0,
		),
		(
			"f(){ true | { { return 7; } 2>/dev/null; } || x=1; }; f; print -u2 err; print \
			 out:$?:${x-unset}",
			"out:0:1\n",
			"err\n",
			0,
		),
		(
			"f(){ return 7 || g() ( : ) 2>/dev/null; }; f; print out:$?; whence -w g",
			"out:0\ng: function\n",
			"",
			0,
		),
		(
			"f(){ return 7 || function g { :; } 2>/dev/null; }; f; print out:$?; whence -w g",
			"out:7\ng: none\n",
			"",
			1,
		),
		(
			"f(){ return 7 || g() x=1 2>/dev/null; }; f; print out:$?; whence -w g",
			"out:0\ng: function\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; f(){ true | \
			 return 7; print no; }; f; print out:$?",
			"D:0\nD:0\nD:0\nD:7\nZ:7\nD:7\nout:7\nD:0\n",
			"",
			0,
		),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; f(){ true | \
			 eval 'return 7'; print no; }; f; print out:$?",
			"D:0\nD:0\nD:0\nD:7\nZ:7\nD:7\nD:7\nout:7\nD:0\n",
			"",
			0,
		),
		(
			"f(){ false | eval 'return 0' && x=$pipestatus; }; f; print out:$?:${x-unset}",
			"out:0:1 0\n",
			"",
			0,
		),
		(
			"f(){ return 0 && for i in $((1/0)); do x=1; done; }; f; print out:$?:${x-unset}",
			"",
			"f: division by zero\n",
			1,
		),
		("f(){ return 7 || ! : && x=$?; }; f; print out:$?:${x-unset}", "out:0:0\n", "", 0),
		(
			"f(){ return 7 || { x=bad; } always { y=ran; g(){ :; } >/dev/null; }; }; f; print \
			 out:$?:${y-unset}:${+functions[g]}",
			"out:7:unset:0\n",
			"",
			0,
		),
		(
			"f(){ return 7 || coproc x=bad && y=hit; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:unset:hit\n",
			"",
			0,
		),
		(
			"unset x n\nf(){ return 7 || nocorrect x=2; print BAD; }\nf\nprint \
			 out:$?:${x-unset}:${n-unset}",
			"out:7:unset:unset\n",
			"",
			0,
		),
		("f(){ return 7 || x=($((n=3)) two); }; f; print out:$?:${(j:,:)x}:$n", "out:7::\n", "", 0),
		(
			"f(){ return 7 || >/dev/null g() x=1; }; f; print out:$?:${+functions[g]}",
			"out:7:0\n",
			"",
			0,
		),
		("f(){ return 7 || () {}; }; f; print out:$?", "out:0\n", "", 0),
		(
			"f(){ trap 'print X:$?:${(j:,:)pipestatus}' EXIT; false | return 7; }; f; print out:$?",
			"X:7:1,7\nout:7\n",
			"",
			0,
		),
		(
			"f(){ ( eval \"return 7\" || x=bad ); n=$?; }; f; print out:$?:${n-unset}:${x-unset}",
			"out:0:0:unset\n",
			"",
			0,
		),
		(
			"f(){ trap 'print X:${(j:,:)pipestatus}' EXIT; false | { return 7; print no; }; }; f; \
			 print out:$?",
			"X:1,7\nout:7\n",
			"",
			0,
		),
		("f(){ false | return 7; }; f; print out:$?:${(j:,:)pipestatus}", "out:7:7\n", "", 0),
		("f(){ false | { return 7; }; }; f; print out:$?:${(j:,:)pipestatus}", "out:7:7\n", "", 0),
		(
			"f(){ ( eval 'return 7' || x=bad ); n=$?; }; f; print out:$?:${n-unset}",
			"out:0:0\n",
			"",
			0,
		),
		("f(){ ( return 7; print in ); n=$?; }; f; print out:$?:${n-unset}", "out:0:7\n", "", 0),
		("f(){ ( return 7 || print hi ); n=$?; }; f; print out:$?:${n-unset}", "out:0:7\n", "", 0),
		(
			"f(){ ( return 7 || x=bad; print in ); n=$?; }; f; print out:$?:${n-unset}",
			"out:0:0\n",
			"",
			0,
		),
		(
			"f(){ y=$( return 7 || x=1; print in ); n=$?; }; f; print out:$?:${n-unset}:$y",
			"out:0:0:\n",
			"",
			0,
		),
		("() {}; print out:$?", "out:0\n", "", 0),
		("f(){ return 7 || () { : }; }; f; print out:$?", "out:7\n", "", 0),
		(
			"f(){ return 7 || coproc print hi && y=hit; }; f; print out:$?:${y-unset}",
			"out:0:hit\n",
			"",
			0,
		),
		("f(){ return 7 || ! print hi && x=$?; }; f; print out:$?:${x-unset}", "out:0:0\n", "", 0),
		(
			"f(){ return 7 || ! y=1 && x=$?; }; f; print out:$?:${x-unset}:${y-unset}",
			"out:0:0:unset\n",
			"",
			0,
		),
		(
			"unset x; f(){ return 7 || nocorrect x=2; print BAD; }; f; print out:$?:${x-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"unset x; f(){ return 7 || noglob x=2; print BAD; }; f; print out:$?:${x-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		("f(){ return 7 || x=(a b); }; f; print out:$?:${(j:,:)x}", "out:7:\n", "", 0),
		("f(){ return 7 || x[2]=b; }; f; print out:$?:${(j:,:)x}", "out:0:,b\n", "", 0),
		(
			"f(){ return 7 || g() x=1 >/dev/null; }; f; print out:$?:${+functions[g]}",
			"out:0:1\n",
			"",
			0,
		),
		("f(){ return 7 || x=1 >/dev/null; }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		(
			"f(){ return 7 || { g(){ :; } >/dev/null; }; }; f; print out:$?:${+functions[g]}",
			"out:7:0\n",
			"",
			0,
		),
		(
			"f(){ return 7 || if true; then g(){ :; } >/dev/null; fi; }; f; print \
			 out:$?:${+functions[g]}",
			"out:7:0\n",
			"",
			0,
		),
		(
			"f(){ return 7 || () { : } >/dev/null; print after:$?; }; f; print out:$?",
			"out:7\n",
			"",
			0,
		),
		(
			"f(){ return 7 || >/dev/null () { : }; print after:$?; }; f; print out:$?",
			"out:7\n",
			"",
			0,
		),
		("f(){ return 7 || () { : }; print after:$?; }; f; print out:$?", "after:7\nout:0\n", "", 0),
		("f(){ return 7 || () {}; print after:$?; }; f; print out:$?", "after:0\nout:0\n", "", 0),
		("f(){ return 7 || () { }; print after:$?; }; f; print out:$?", "after:0\nout:0\n", "", 0),
		("f(){ return 7 || () {} && x=$?; }; f; print out:$?:${x-unset}", "out:0:0\n", "", 0),
		("f(){ return 7 || () {} >/dev/null; print after:$?; }; f; print out:$?", "out:7\n", "", 0),
		("f(){ return 7 || () { : } a; print after:$?; }; f; print out:$?", "out:7\n", "", 0),
		(
			"f(){ return 7 || nocorrect () { x=1 }; print after:$?; }; f; print out:$?:${x-unset}",
			"out:7:unset\n",
			"",
			0,
		),
		(
			"f(){ return 7 || nocorrect g() x=1; print after:$?; }; f; print out:$?:${+functions[g]}",
			"out:7:0\n",
			"",
			0,
		),
		(
			"f(){ return 7 || nocorrect g() { x=1 }; print after:$?; }; f; print \
			 out:$?:${+functions[g]}",
			"out:7:0\n",
			"",
			0,
		),
		(
			"f(){ return 7 || g() { x=1 }; print after:$?; }; f; print out:$?:${+functions[g]}",
			"out:0:1\n",
			"",
			0,
		),
		("false; () {}; print a:$?; false; () { }; print b:$?", "a:0\nb:0\n", "", 0),
		(
			"f(){ return 7 || () {\n# c\n}; print after:$?; }; f; print out:$?",
			"after:0\nout:0\n",
			"",
			0,
		),
		("f(){ return 7 || () { ; }; print after:$?; }; f; print out:$?", "after:0\nout:0\n", "", 0),
		(
			"f(){ trap 'print Z:$?:${(j:,:)pipestatus}' ZERR; false | return 7; }; f; print out:$?",
			"Z:7:1,7\nout:7\n",
			"",
			0,
		),
		(
			"f(){ trap 'print X:${(j:,:)pipestatus}' EXIT; false | { true | return 7; }; }; f; print \
			 out:$?",
			"X:1,7\nout:7\n",
			"",
			0,
		),
		(
			"f(){ trap 'print X:${(j:,:)pipestatus}' EXIT; false | { { return 7 } always { print \
			 A:$? } }; print no; }; f; print out:$?",
			"A:7\nX:1,7\nout:7\n",
			"",
			0,
		),
		(
			"f(){ { false | return 7; print no } always { print A:$?:${(j:,:)pipestatus} }; }; f; \
			 print out:$?",
			"A:7:1,7\nout:7\n",
			"",
			0,
		),
		(
			"f(){ trap 'print X:${(j:,:)pipestatus}' EXIT; false | true | return 7; }; f; print \
			 out:$?",
			"X:1,0,7\nout:7\n",
			"",
			0,
		),
		(
			"f(){ trap 'print X:${(j:,:)pipestatus}' EXIT; setopt localoptions errexit; false | \
			 return 7; print no; }; f; print out:$?",
			"X:1,7\n",
			"",
			7,
		),
		(
			"f(){ ( trap 'print X:${(j:,:)pipestatus}' EXIT; false | return 7 ); print sub:$?; }; f; \
			 print out:$?",
			"X:1,7\nsub:7\nout:0\n",
			"",
			0,
		),
		(
			"f(){ ( eval \"return 7\"; print in ); n=$?; }; f; print out:$?:${n-unset}",
			"out:0:7\n",
			"",
			0,
		),
		(
			"f(){ ( eval \"return 7\" || print hi ); n=$?; }; f; print out:$?:${n-unset}",
			"out:0:7\n",
			"",
			0,
		),
		(
			"f(){ y=$( eval \"return 7\" || x=1; print in ); n=$?; }; f; print out:$?:${n-unset}:$y",
			"out:0:0:\n",
			"",
			0,
		),
		("f(){ return 7 || nocorrect () {}; print after:$?; }; f; print out:$?", "out:7\n", "", 0),
		("f(){ return 7 || x=<(print hi); }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || x=>(cat); }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || x==(print hi); }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
		("f(){ return 7 || x=a<(print hi); }; f; print out:$?:${x-unset}", "out:7:unset\n", "", 0),
	]);
}

/// A `&&` after a failure that skips the rest of a function's last list
/// (zsh `execlist` sets `this_donetrap`) runs no checks there: the braces
/// of the body are part of the definition, no compound command, so the
/// call's checks come in the caller. Controls: `false` last, a try-list
/// last, a brace group in a command substitution or an `eval`.
#[test]
fn a_skip_to_the_end_of_a_functions_last_list_leaves_the_checks_to_the_caller() {
	check(&[
		(
			"trap 'print Z:$funcstack' ZERR; f(){ false; false && :; }; f; print X:$?",
			"Z:f\nZ:\nX:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; f(){ false; false && :; }; f; print X:$?; g(){ false && \
			 :; }; g; print Y:$?",
			"Z:f\nZ:\nX:1\nZ:\nY:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; g(){ false && : || false && :; }; g; print Y:$?",
			"Z:\nY:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; g(){ false && :; }; h(){ g; print H:$?; }; h; print Y:$?",
			"Z:h\nH:1\nY:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; g(){ false && :; }; g | while read -r l; do print -r -- \
			 $l; done; print Y:$?",
			"Y:0\n",
			"",
			0,
		),
		("trap 'print Z:$funcstack' ZERR; () { false && :; }; print Y:$?", "Z:\nY:1\n", "", 0),
		(
			"trap 'print Z:$funcstack' ZERR; function g { false && :; }; g; print Y:$?",
			"Z:\nY:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; g(){ [[ -n '' ]] && :; }; g; print Y:$?",
			"Z:\nY:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; g(){ false && :; } 2>/dev/null; g; print Y:$?",
			"Z:\nY:1\n",
			"",
			0,
		),
		("trap 'print Z:$funcstack' ZERR; g(){ false; }; g; print Y:$?", "Z:g\nY:1\n", "", 0),
		(
			"trap 'print Z:$funcstack' ZERR; g(){ { false && :; } always { :; }; }; g; print Y:$?",
			"Z:g\nY:1\n",
			"",
			0,
		),
		(
			"setopt errexit; g(){ false && :; print in; }; g | while read -r l; do print -r -- $l; \
			 done; print Y:$?",
			"in\nY:0\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; x=$( { false && :; } ); print \"x=[$x]:$?\"",
			"Z:\nx=[]:1\n",
			"",
			0,
		),
		(
			"trap 'print Z:$funcstack' ZERR; g(){ eval '{ false && :; }'; }; g; print Y:$?",
			"Y:1\n",
			"",
			0,
		),
	]);
}

/// The command of a forked job (a pipeline stage other than the last, a
/// job of `&` or `coproc`) runs no ZERR trap and no `ERR_EXIT`: zsh's fork
/// runs it with `execcmd`, outside `execlist`. Controls: the last stage
/// (the pipeline's check), the lists inside a forked brace group,
/// subshell, function or command substitution, an `if` stage.
#[test]
fn a_forked_jobs_own_command_has_no_checks() {
	check(&[
		(
			"TRAPZERR() { print -r -- \"err $LINENO\" }; false | while read -r l; do print -r -- $l; \
			 done; print out:$?",
			"out:0\n",
			"",
			0,
		),
		(
			"trap 'print -r -- err' ZERR; false | while read -r l; do print -r -- $l; done; print \
			 out:$?",
			"out:0\n",
			"",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; false | false | true; print out:$?:${(j:,:)pipestatus}",
			"out:0:1,1,0\n",
			"",
			0,
		),
		("trap 'print -u2 err:$?' ZERR; false 2>/dev/null | true; print out:$?", "out:0\n", "", 0),
		("f(){ trap 'print -u2 err:$?' ZERR; false | true; }; f; print out:$?", "out:0\n", "", 0),
		("trap 'print -u2 Z:$?' ZERR; false & wait $!; print out:$?", "out:1\n", "Z:1\n", 0),
		("trap 'print -u2 Z:$?' ZERR; coproc false; wait $!; print out:$?", "out:1\n", "Z:1\n", 0),
		("trap 'print -u2 err:$?' ZERR; ( false ) | true; print out:$?", "out:0\n", "err:1\n", 0),
		("trap 'print -u2 Z:$?' ZERR; ( false ) & wait $!; print out:$?", "out:1\n", "Z:1\nZ:1\n", 0),
		("setopt errexit; false | true; print out:$?", "out:0\n", "", 0),
		("trap 'print -u2 err:$?' ZERR; true | false; print out:$?", "out:1\n", "err:1\n", 0),
		(
			"trap 'print -u2 err:$?' ZERR; { false; true } | while read -r l; do print -r -- $l; \
			 done; print out:$?",
			"out:0\n",
			"err:1\n",
			0,
		),
		(
			"g(){ false; }; trap 'print -u2 err:$?' ZERR; g | while read -r l; do print -r -- $l; \
			 done; print out:$?",
			"out:0\n",
			"err:1\n",
			0,
		),
		("trap 'print -u2 Z:$?' ZERR; { false } & wait $!; print out:$?", "out:1\n", "Z:1\nZ:1\n", 0),
		("trap 'print -u2 Z:$?' ZERR; ( false ); print out:$?", "out:1\n", "Z:1\nZ:1\n", 0),
		(
			"trap 'print -u2 err:$?' ZERR; print $(false) | while read -r l; do print -r -- $l; \
			 done; print out:$?",
			"\nout:0\n",
			"err:1\n",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; if false; then :; fi | while read -r l; do print -r -- \
			 $l; done; print out:$?",
			"out:0\n",
			"",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; true | ( false ); print out:$?",
			"out:1\n",
			"err:1\nerr:1\n",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; true | ( false ) 2>/dev/null; print out:$?",
			"out:1\n",
			"err:1\n",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; ( false ) 2>/dev/null | true; print out:$?",
			"out:0\n",
			"",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; ( ( false ) ) | true; print out:$?",
			"out:0\n",
			"err:1\nerr:1\n",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; coproc ( false ); wait $!; print out:$?",
			"out:1\n",
			"err:1\nerr:1\n",
			0,
		),
		("trap 'print -u2 err:$?' ZERR; true | { false }; print out:$?", "out:1\n", "err:1\n", 0),
		(
			"f(){ trap 'print -u2 err:$?' ZERR; true | ( false ); print in:$?; }; f; print out:$?",
			"in:1\nout:0\n",
			"err:1\nerr:1\n",
			0,
		),
		("setopt errexit; ( false ) | true; print out:$?", "out:0\n", "", 0),
		("setopt errexit; true | ( false ); print out:$?", "", "", 1),
		(
			"trap 'print -u2 err:$?' ZERR; ( false; true ) | true; print out:$?",
			"out:0\n",
			"err:1\n",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; ( exit 3 ) | true; print out:$?:${(j:,:)pipestatus}",
			"out:0:3,0\n",
			"",
			0,
		),
		(
			"trap 'print -u2 err:$?' ZERR; true | ( false ) | true; print out:$?",
			"out:0\n",
			"err:1\n",
			0,
		),
	]);
}

/// The action of a signal trap, a `TRAPNAL` function or the EXIT trap
/// runs with the `noerrexit` of the code it interrupted (zsh's `execsave`
/// keeps none): in a function called from a condition, or in a command
/// left of `&&`/`||`, an error or failure in the action runs no ZERR trap
/// and no `ERR_EXIT`; `ERR_RETURN` follows the interrupted list. Controls:
/// the same traps outside a condition.
#[test]
fn a_trap_action_keeps_the_noerrexit_of_the_code_it_interrupted() {
	check(&[
		(
			"setopt errexit; f() { trap 'print $((1/0))' USR1; kill -USR1 $$; echo f; }; f || echo \
			 failed; echo after",
			"f\nafter\n",
			"f: division by zero\n",
			0,
		),
		(
			"setopt errexit; { trap 'print $((1/0))' USR1; kill -USR1 $$; echo f; } || echo failed; \
			 echo after",
			"f\nafter\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"setopt errexit; f() { trap 'print $((1/0))' USR1; kill -USR1 $$; echo f; }; if f; then \
			 echo t; fi; echo after",
			"f\nt\nafter\n",
			"f: division by zero\n",
			0,
		),
		(
			"setopt errexit; f() { trap 'false' USR1; kill -USR1 $$; echo f; }; f || echo failed; \
			 echo after",
			"f\nafter\n",
			"",
			0,
		),
		(
			"trap 'print Z' ZERR; f() { trap 'false' USR1; kill -USR1 $$; echo f; }; f || echo \
			 failed; echo after",
			"f\nafter\n",
			"",
			0,
		),
		("setopt errexit; trap 'false' USR1; kill -USR1 $$; echo after", "", "", 1),
		("trap 'print Z' ZERR; trap 'false' USR1; kill -USR1 $$; echo after", "after\n", "", 0),
		(
			"setopt errexit; TRAPUSR1() { false; print in; }; f() { kill -USR1 $$; echo f; }; f || \
			 echo failed; echo after",
			"in\nf\nafter\n",
			"",
			0,
		),
		("setopt errexit; TRAPUSR1() { false; print in; }; kill -USR1 $$; echo after", "", "", 1),
		(
			"setopt errreturn; f() { trap 'false; print a' USR1; kill -USR1 $$; echo f; }; f || echo \
			 failed; echo after",
			"f\nafter\n",
			"",
			0,
		),
		(
			"setopt errreturn; { trap 'false; print a' USR1; kill -USR1 $$; echo f; } || echo \
			 failed; echo after",
			"a\nf\nafter\n",
			"",
			0,
		),
		("setopt errexit; trap 'false; print x' EXIT; f() { exit 0; }; f || :", "x\n", "", 0),
		(
			"setopt errexit; f() { trap '( false; print s ); print a' USR1; kill -USR1 $$; echo f; \
			 }; f || echo failed; echo after",
			"s\na\nf\nafter\n",
			"",
			0,
		),
		(
			"setopt errexit; f() { trap 'false' USR1; kill -USR1 $$; echo f; }; f && echo ok; echo \
			 after",
			"f\nok\nafter\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print $((1/0))' USR1; kill -USR1 $$; echo after",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"setopt errexit; f() { trap 'print $((1/0))' USR1; kill -USR1 $$; echo f; }; f; echo \
			 after",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"setopt errreturn; f(){ trap 'false; print ACTION' USR1; kill -USR1 $$ && :; print BODY; \
			 }; f; print OUT",
			"ACTION\nBODY\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ trap 'false; print ACTION' USR1; kill -USR1 $$ || :; print BODY; \
			 }; f; print OUT",
			"ACTION\nBODY\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ trap 'false; print ACTION' USR1; ! kill -USR1 $$; print BODY; }; \
			 f; print OUT",
			"ACTION\nBODY\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'false; print ACTION' USR1; ! kill -USR1 $$; print OUT",
			"ACTION\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; ( trap 'false; print ACTION' EXIT; true ) || print FAIL; print OUT",
			"ACTION\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'false; print ACTION' USR1; ! kill -USR1 $$ 2>/dev/null; print OUT",
			"ACTION\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ trap 'false; print ACTION' USR1; kill -USR1 $$ 2>/dev/null && :; \
			 print BODY; }; f; print OUT",
			"ACTION\nBODY\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; TRAPUSR1(){ false; print ACTION; }; ! kill -USR1 $$; print OUT",
			"ACTION\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'false; print ACTION' USR1; kill -USR1 $$; ! false; print OUT",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'false; print ACTION' USR1; kill -USR1 $$; false || :; print OUT",
			"",
			"",
			1,
		),
		(
			"setopt errreturn; f(){ trap 'false; print ACTION' USR1; kill -USR1 $$; false || :; \
			 print BODY; }; f; print OUT",
			"BODY\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'false; print ACTION' USR1; true && kill -USR1 $$; print OUT",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'false; print ACTION' USR1; g(){ kill -USR1 $$; }; ! g; print OUT",
			"ACTION\n",
			"",
			1,
		),
		(
			"setopt errreturn; f(){ trap 'false; print ACTION' USR1; while kill -USR1 $$; do break; \
			 done; print BODY; }; f; print OUT",
			"ACTION\nBODY\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; f(){ ( trap 'false; print ACTION' EXIT; true ); }; f || print FAIL; \
			 print OUT",
			"ACTION\nOUT\n",
			"",
			0,
		),
		("setopt errexit; ( trap 'false; print ACTION' EXIT; true ); print OUT", "", "", 1),
		(
			"setopt errexit; ! ( trap 'false; print ACTION' EXIT; true ); print OUT:$?",
			"ACTION\nOUT:1\n",
			"",
			0,
		),
		(
			"setopt errexit; { trap 'false; print ACTION' EXIT; true } | while read -r l; do print \
			 -r -- $l; done || print FAIL; print OUT",
			"ACTION\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print ENTER; false; print ACTION' USR1; [[ ! $(kill -USR1 $$; \
			 print x) = y ]]; print OUT",
			"ENTER\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print ENTER; false; print ACTION' USR1; [[ $(kill -USR1 $$; print \
			 x) = x && x = x ]]; print OUT",
			"ENTER\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print ENTER; false; print ACTION' USR1; [[ x = x && $(kill -USR1 \
			 $$; print x) = x ]]; print OUT",
			"ENTER\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print ENTER; false; print ACTION' USR1; [[ $(kill -USR1 $$; print \
			 x) = x ]] || :; print OUT",
			"ENTER\nACTION\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print ENTER; false; print ACTION' USR1; ! [[ $(kill -USR1 $$; \
			 print x) = y ]]; print OUT",
			"ENTER\nACTION\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( false; print A ); print F:$?; }; f || print FAIL; print OUT",
			"FAIL\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( trap 'print E; false; print A' EXIT; true ); print F; }; f || \
			 print FAIL; print OUT",
			"E\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; ( trap 'print E; false; print A' EXIT; true ) || print FAIL; print OUT",
			"E\nA\nOUT\n",
			"",
			0,
		),
		(
			"f(){ ( setopt errreturn; trap 'print E; false; print A' EXIT; true ); print F; }; f || \
			 print FAIL; print OUT",
			"E\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( trap 'print E; false; print A' EXIT; exit 0 ); print F; }; f \
			 || print FAIL; print OUT",
			"E\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; f(){ ( trap 'print E; false; print A' EXIT; true ); print F; }; f || \
			 print FAIL; print OUT",
			"E\nA\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print E; false; print A' EXIT; f(){ exit 0; }; f || :",
			"E\nA\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( false; print A ) && print B; print F:$?; }; f || print FAIL; \
			 print OUT",
			"F:1\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ if ( false; print A ); then print T; fi; print F; }; f || print \
			 FAIL; print OUT",
			"A\nT\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ { false; print A } & wait $!; print F:$?; }; f || print FAIL; \
			 print OUT",
			"FAIL\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ { false; print A } | while read -r l; do print -r -- $l; done; \
			 print F; }; f || print FAIL; print OUT",
			"F\nOUT\n",
			"",
			0,
		),
		(
			"setopt errexit; f(){ ( false; print A ); print F:$?; }; f || print FAIL; print OUT",
			"A\nF:0\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( trap 'print E; false; print A' EXIT; if exit 0; then :; fi ); \
			 print F; }; f || print FAIL; print OUT",
			"E\nA\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( trap 'print E; false; print A' EXIT; if true; then exit 0; fi \
			 ); print F; }; f || print FAIL; print OUT",
			"E\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( trap 'print E; false; print A' EXIT; g(){ exit 0; }; g ); \
			 print F; }; f || print FAIL; print OUT",
			"E\nF\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; ( trap 'print E; false; print A' EXIT; g(){ exit 0; }; g || : ); \
			 print OUT",
			"E\nA\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( false; print A ); }; f || print FAIL; print OUT",
			"FAIL\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( false; print A ) | cat; print F; }; f || print FAIL; print OUT",
			"F\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ ( ( false; print A ); print B ); print F:$?; }; f || print FAIL; \
			 print OUT",
			"FAIL\nOUT\n",
			"",
			0,
		),
		(
			"setopt errreturn; f(){ x=$(false; print A); print F:$x:$?; }; f || print FAIL; print OUT",
			"FAIL\nOUT\n",
			"",
			0,
		),
	]);
}

/// An error that stops a `.` file makes `.` return 126 (zsh `bin_dot`:
/// `128 - SOURCE_ERROR`), whatever status the error left: after it, in a
/// condition, a function, a subshell, a pipeline, an `eval`, an always-list.
/// Controls: a file that ends without an error, a `return` in the file.
#[test]
fn an_error_that_stops_a_dot_file_makes_its_status_126() {
	check(&[
		(
			". /tmp/pz/err.zsh; echo after:$?",
			"after:126\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z' ZERR; . /tmp/pz/err.zsh; echo after:$?",
			"after:126\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo Z:$?' ZERR; f(){ . /tmp/pz/err.zsh; }; f; echo after:$?",
			"after:126\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"f(){ . /tmp/pz/err.zsh; echo f:$?; }; f; echo after:$?",
			"f:126\nafter:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			". /tmp/pz/err.zsh || echo alt:$?; echo after:$?",
			"alt:126\nafter:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			". /tmp/pz/err.zsh && echo no; echo after:$?",
			"after:126\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"( . /tmp/pz/err.zsh; echo in:$? ); echo after:$?",
			"in:126\nafter:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			". /tmp/pz/err.zsh | while read -r l; do print -r -- $l; done; echo after:$? $pipestatus",
			"after:0 126 0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"setopt errreturn; f(){ . /tmp/pz/err.zsh; echo f:$?; }; f; echo after:$?",
			"",
			"/tmp/pz/err.zsh:1: division by zero\n",
			126,
		),
		(
			"! . /tmp/pz/err.zsh; echo after:$?",
			"after:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"if . /tmp/pz/err.zsh; then echo t; else echo e:$?; fi; echo after:$?",
			"e:126\nafter:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(". /tmp/pz/z1.zsh; echo after:$?", "S\nafter:0\n", "", 0),
		(". /tmp/pz/ret.zsh; echo after:$?", "after:0\n", "", 0),
		(
			"f(){ . /tmp/pz/err.zsh; }; . /tmp/pz/err2.zsh; echo after:$?",
			"in:126\nafter:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"f(){ print $((1/0)); }; . /tmp/pz/err2.zsh; echo after:$?",
			"after:126\n",
			"f: division by zero\n",
			0,
		),
		(
			"eval '. /tmp/pz/err.zsh; echo e:$?'; echo after:$?",
			"e:126\nafter:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"x=$( . /tmp/pz/err.zsh ); echo \"after:$?:[$x]\"",
			"after:126:[]\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"{ . /tmp/pz/err.zsh } always { echo A:$? }; echo after:$?",
			"A:126\nafter:126\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
		(
			"setopt errexit; f(){ . /tmp/pz/err.zsh; echo f:$?; }; f || echo alt:$?; echo after:$?",
			"f:126\nafter:0\n",
			"/tmp/pz/err.zsh:1: division by zero\n",
			0,
		),
	]);
}

/// `$?` in a `[[ ]]` primary is the status before the command, or a
/// command substitution's in an earlier primary, not an earlier test's.
/// Controls: the first test, `(( ))`, `case` patterns, `$((…))`.
#[test]
fn status_in_a_conditional_is_the_status_before_it() {
	check(&[
		("false; [[ a = a && $? = 1 ]] && print yes || print no:$?", "yes\n", "", 0),
		("false; [[ -n x && $? -eq 1 ]] && print yes || print no:$?", "yes\n", "", 0),
		("(exit 2); [[ a = b || $? = 2 ]] && print yes || print no:$?", "yes\n", "", 0),
		("false; [[ ! -z x && $? = 1 ]] && print yes || print no:$?", "yes\n", "", 0),
		("false; [[ ( a = a ) && ( $? = 1 ) ]] && print yes || print no:$?", "yes\n", "", 0),
		("(exit 3); [[ -n x && $? = 3 && $? = 3 ]]; print st:$?", "st:0\n", "", 0),
		("false; [[ a = a && $(print $?) = 1 ]] && print yes || print no:$?", "yes\n", "", 0),
		("f(){ return 4; }; f; [[ a = a && $? = 4 ]] && print yes || print no:$?", "yes\n", "", 0),
		(
			"setopt nodebugbeforecmd; TRAPDEBUG(){ if [[ $GO = y && $? = 1 ]]; then return 7; fi; }; \
			 GO=y; f(){ false; print lost; }; f || print alt:$?; print after:$?",
			"",
			"",
			7,
		),
		("[[ a = b && $? = 0 ]]; print st:$?", "st:1\n", "", 0),
		("false; [[ $? = 1 ]] && print yes || print no:$?", "yes\n", "", 0),
		("false; (( $? == 1 && $? == 1 )) && print yes || print no:$?", "yes\n", "", 0),
		("false; case 1 in 0) print zero;; $?) print one;; *) print other;; esac", "one\n", "", 0),
		("false; case 1 in 0|$?) print hit:$?;; esac", "hit:1\n", "", 0),
		("[[ $(exit 3) == '' && $? == 3 ]]; print st:$?", "st:0\n", "", 0),
		("false; [[ $(exit 3) == '' && $? == 3 ]]; print st:$?", "st:0\n", "", 0),
		("false; [[ $(true) == '' && $? == 0 ]]; print st:$?", "st:0\n", "", 0),
		("false; [[ $? == 1 && $(exit 4) == '' && $? == 4 ]]; print st:$?", "st:0\n", "", 0),
		("false; [[ $((1)) == 1 && $? == 1 ]]; print st:$?", "st:0\n", "", 0),
		("f(){ return 5; }; false; [[ $(f) == '' && $? == 5 ]]; print st:$?", "st:0\n", "", 0),
	]);
}

/// The same in bash 5.3.0.
#[test]
fn bash_status_in_a_conditional_is_the_status_before_it() {
	check_bash(&[
		("false; [[ a = a && $? = 1 ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("false; [[ -n x && $? -eq 1 ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("(exit 2); [[ a = b || $? = 2 ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("false; [[ ! -z x && $? = 1 ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("false; [[ ( a = a ) && ( $? = 1 ) ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("(exit 3); [[ -n x && $? = 3 && $? = 3 ]]; echo st:$?", "st:0\n", "", 0),
		("false; [[ a = a && $(echo $?) = 1 ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("f(){ return 4; }; f; [[ a = a && $? = 4 ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("[[ a = b && $? = 0 ]]; echo st:$?", "st:1\n", "", 0),
		("false; [[ $? = 1 ]] && echo yes || echo no:$?", "yes\n", "", 0),
		("false; (( $? == 1 && $? == 1 )) && echo yes || echo no:$?", "yes\n", "", 0),
		("false; case 1 in 0) echo zero;; $?) echo one;; *) echo other;; esac", "one\n", "", 0),
		("false; case 1 in 0|$?) echo hit:$?;; esac", "hit:1\n", "", 0),
		("[[ $(exit 3) == '' && $? == 3 ]]; echo st:$?", "st:0\n", "", 0),
		("false; [[ $(exit 3) == '' && $? == 3 ]]; echo st:$?", "st:0\n", "", 0),
		("false; [[ $(true) == '' && $? == 0 ]]; echo st:$?", "st:0\n", "", 0),
		("false; [[ $? == 1 && $(exit 4) == '' && $? == 4 ]]; echo st:$?", "st:0\n", "", 0),
		("false; [[ $((1)) == 1 && $? == 1 ]]; echo st:$?", "st:0\n", "", 0),
		("f(){ return 5; }; false; [[ $(f) == '' && $? == 5 ]]; echo st:$?", "st:0\n", "", 0),
	]);
}
