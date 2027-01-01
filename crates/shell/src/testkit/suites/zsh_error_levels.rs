//! zsh `execlist`'s failure checks for an error (`errflag`): they run at
//! the failing command's own list, while the error is still set, and then
//! at each list around it up to the `eval`, `.` file or trap action that
//! catches the error. There `ERR_EXIT` exits at once (no `EXIT` trap, no
//! always-list), the `ZERR` trap does not run but counts as run
//! (`donetrap`), and `ERR_RETURN` returns from the function around it. A
//! list skips the checks in a condition, after a `&&` skipped its end, and
//! once a compound command around it ended (`this_noerrexit`). Expected
//! output comes from `/bin/zsh -f -c` 5.9 with the same files.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// Run `src` as `zsh -f -c src` with `/tmp/pz/err.zsh` (an error, then
/// `echo in`) and `/tmp/pz/err2.zsh` (`f; echo in:$?`): stdout, stderr,
/// status.
fn zsh(src: &str) -> (String, String, i32) {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	host
		.fs
		.add_file("/tmp/pz/err.zsh", b"print $((1/0)); echo in\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/err2.zsh", b"f; echo in:$?\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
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
			"setopt errexit; trap 'print $((1/0))' USR1; (sleep 0.2; kill -USR1 $$; sleep 0.5) & wait",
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
/// its redirections are undone, after a `time` report and, without
/// `DEBUG_BEFORE_CMD`, after the DEBUG trap that follows the list.
#[test]
fn checks_wait_for_the_end_of_the_list() {
	check(&[
		("trap 'print Z' ZERR; false >/dev/null; print after:$?", "Z\nafter:1\n", "", 0),
		("trap 'print Z' ZERR; [[ a = b ]] >/dev/null; print after:$?", "Z\nafter:1\n", "", 0),
		("trap 'print Z' ZERR; { false; } >/dev/null; print after:$?", "after:1\n", "", 0),
		("trap 'print Z' ZERR; (( 0 )) >/dev/null; print after:$?", "Z\nafter:1\n", "", 0),
		(
			"setopt nodebugbeforecmd; trap 'print D:$?' DEBUG; trap 'print Z:$?' ZERR; \
			 TIMEFMT=TIMED; time false; print after:$?",
			"D:0\nD:0\nD:0\nD:1\nZ:1\nafter:1\nD:0\n",
			"",
			0,
		),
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
			"setopt errexit nodebugbeforecmd; trap 'sleep 0.01; print D:$?' DEBUG; trap 'print Z:$?' \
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
			"setopt errexit; trap 'echo EXIT' EXIT; TRAPZERR(){ return 3 }; false; echo after:$?",
			"",
			"",
			3,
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
		(
			"trap 'print Z:$funcstack' ZERR; f(){ eval 'return 7'; print no; }; f; print after:$?",
			"Z:(eval) f\nafter:7\n",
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
/// error in a try-list ends the try-list.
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
			"setopt errreturn; trap 'eval \"print \\$((1/0))\"; print TAIL' ZERR; f(){ (exit 7); \
			 print F; }; f; print after:$?",
			"after:7\n",
			"(eval): division by zero\n",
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
			"trap 'print X' EXIT; TRAPZERR(){ return 7; }; f(){ eval 'false'; print F; }; f; print \
			 after:$?",
			"after:7\nX\n",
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
		(
			"setopt errexit nodebugbeforecmd; trap 'print X' EXIT; TRAPDEBUG(){ if [[ $GO = y ]]; \
			 then return 7; fi; }; GO=y; print after",
			"",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print X' EXIT; TRAPDEBUG(){ if [[ $GO = y ]]; then return 7; fi; \
			 }; GO=y; print after",
			"",
			"",
			7,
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
			"setopt nodebugbeforecmd; TRAPDEBUG(){ if [[ $GO = y && $? = 1 ]]; then return 7; fi; }; \
			 GO=y; f(){ false; print lost; }; f || print alt:$?; print after:$?",
			"",
			"",
			7,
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
	]);
}
