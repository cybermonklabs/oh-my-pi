//! zsh `kill` of the shell itself with a trapped signal (zsh 5.9
//! `bin_kill`, `zhandler`, `dotrapargs`): the signals are queued while
//! `kill` reads its operands and handled before it returns, so each trap
//! runs inside the command, after its messages and with its redirections,
//! and `kill`'s own status then replaces `$?`. Expected output comes from
//! `zsh -f -c` 5.9 (`zsh -f -i < input` for the interactive rows), and
//! from `bash -c` 5.3.0 for the rows that name bash.

use super::zsh;
use crate::{
	bash::{ModeId, Origin, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

fn out(s: &str) -> (String, String, i32) {
	(s.into(), String::new(), 0)
}

#[test]
fn a_function_trap_runs_inside_kill() {
	assert_eq!(zsh("TRAPUSR1() { print hi; }; kill -USR1 $$; echo after:$?"), out("hi\nafter:0\n"));
	assert_eq!(
		zsh("TRAPUSR1() { echo T:$?; }; false; kill -USR1 $$; echo after:$?"),
		out("T:1\nafter:0\n")
	);
	assert_eq!(
		zsh("TRAPUSR1() { print $((1/0)); }; kill -USR1 $$ $$; echo after:$?"),
		("after:0\n".into(), "TRAPUSR1: division by zero\nTRAPUSR1: division by zero\n".into(), 0)
	);
}

#[test]
fn kills_status_replaces_the_status_the_trap_left() {
	assert_eq!(
		zsh("trap 'print $((1/0))' USR1; kill -USR1 $$; echo after:$?"),
		("after:0\n".into(), "zsh:1: division by zero\n".into(), 0)
	);
	assert_eq!(
		zsh("trap 'echo T:$?' USR1; false; kill -USR1 $$; echo after:$?"),
		out("T:1\nafter:0\n")
	);
	assert_eq!(
		zsh("trap 'echo T:$?; print $((1/0))' USR1; kill -USR1 $$ $$; echo after:$?"),
		(
			"T:0\nT:1\nafter:0\n".into(),
			"zsh:1: division by zero\nzsh:1: division by zero\n".into(),
			0
		)
	);
}

// zsh `dotrapargs` then `execcmd_exec`: a trap that ends in an error (zsh's
// error flag) inside `kill` leaves `$?` to `kill`'s own status, also in a
// function trap, under `eval`, in a condition and around an always-list;
// the error flag then ends the always-list's command line. The join left
// the trap's status 1.
#[test]
fn a_trap_error_inside_kill_leaves_kills_status() {
	check(zsh, &[
		(
			"trap 'print $((1/0))' USR1; kill -USR1 $$; print st:$?",
			"st:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0)); print after' USR1; kill -USR1 $$; print st:$?",
			"st:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap '{ false; print $((1/0)); } always { print A:$?:$TRY_BLOCK_ERROR; }' USR1; kill \
			 -USR1 $$; print st:$?",
			"A:1:1\nst:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"TRAPUSR1() { print $((1/0)); }; kill -USR1 $$; print st:$?",
			"st:0\n",
			"TRAPUSR1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; false; kill -USR1 $$; print st:$?",
			"st:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; kill -USR1 $$ $$; print st:$?",
			"st:0\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
		(
			"f() { trap 'print $((1/0))' USR1; kill -USR1 $$; print fst:$?; }; f; print st:$?",
			"fst:0\nst:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; kill -USR1 $$ 99999999 2>/dev/null; print st:$?",
			"st:1\n",
			"",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; { kill -USR1 $$ } always { print A:$?; }; print st:$?",
			"A:0\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'print $((1/0))' USR1; kill -USR1 $$ && print and:$?; print st:$?",
			"and:0\nst:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; if kill -USR1 $$; then print then:$?; fi; print st:$?",
			"then:0\nst:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; x=$(print hi); kill -USR1 $$; print st:$?",
			"st:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; eval 'kill -USR1 $$'; print st:$?",
			"st:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; kill -USR1 $$; print st:$?; print again:$?",
			"st:0\nagain:0\n",
			"zsh:1: division by zero\n",
			0,
		),
	]);
}

// zsh `exectry`: `endval = lastval ? lastval : errflag`. A trap's error
// inside `kill` in a try-list ends the list with `$?` 0 (kill's status) and
// the error flag set, so the list's status is 1 once the always-list clears
// the error; the always-list itself starts with `$?` 0.
#[test]
fn a_kill_trap_error_a_try_list_ends_in_leaves_the_list_status_1() {
	check_bounded(true, &[
		(
			"trap ': $((1/0))' USR1; { kill -USR1 $$; } always { TRY_BLOCK_ERROR=0; }; echo after:$?",
			"after:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap ': $((1/0))' USR1; { kill -USR1 $$; } always { echo always:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; echo after:$?",
			"always:0:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
	]);
}

// zsh `dotrapargs` after an error in the ZERR trap: `$?` is 1 (`traperr`)
// and the return flag is put back, so a `return N` the trap ran for goes on
// with 1; `execlist` then reads `ERR_RETURN` with `$?` 1, so an
// `ERR_RETURN` the trap set returns too.
#[test]
fn an_error_in_the_zerr_trap_keeps_the_return_and_err_return() {
	check_bounded(true, &[
		(
			"trap ': $((1/0))' ZERR; f(){ return 3; echo bad; }; f; echo ok:$?",
			"ok:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"TRAPZERR(){ : $((1/0)); }; f(){ return 3; echo bad; }; f; echo ok:$?",
			"ok:1\n",
			"TRAPZERR: division by zero\n",
			0,
		),
		(
			"trap 'setopt ERR_RETURN; : $((1/0))' ZERR; f(){ false; echo bad; }; f; echo ok:$?",
			"ok:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"TRAPZERR(){ setopt ERR_RETURN; : $((1/0)); }; f(){ false; echo bad; }; f; echo ok:$?",
			"ok:1\n",
			"TRAPZERR: division by zero\n",
			0,
		),
	]);
}

// zsh `execcmd_exec` after an error in a command's words keeps a non-zero
// `$?` (exec.c 3385), and the `EXIT` or ZERR trap `ERR_EXIT` ran still reads
// `ERR_EXIT`: the shell leaves with the status the function returned. A
// builtin's error, an assignment's, a glob's and `FUNCNEST` set their own
// status (1) first (zsh 5.9).
#[test]
fn an_expansion_error_in_the_errexit_exit_trap_keeps_the_status() {
	check_bounded(true, &[
		(
			"set -e; f(){ trap ': $((1/0))' EXIT; return 5; }; f; echo tail",
			"",
			"f: division by zero\n",
			5,
		),
		(
			"set -e; trap ': $((1/0))' ZERR; f(){ return 5; }; f; echo tail",
			"",
			"f: division by zero\n",
			5,
		),
		(
			"set -e; f(){ trap 'break' EXIT; return 5; }; f; echo tail",
			"",
			"f:break: not in while, until, select, or repeat loop\n",
			1,
		),
		(
			"set -e; f(){ trap 'x=$((1/0))' EXIT; return 5; }; f; echo tail",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"set -e; f(){ trap 'echo nomatch*' EXIT; return 5; }; f; echo tail",
			"",
			"f: no matches found: nomatch*\n",
			1,
		),
		(
			"set -e; trap 'echo z:$?; typeset 1x; echo no' ZERR; f(){ return 5; }; f; echo tail",
			"z:5\n",
			"f:typeset: not an identifier: 1x\n",
			1,
		),
		(
			"set -e; FUNCNEST=3; g(){ g; }; f(){ trap 'g' EXIT; return 5; }; f; echo tail",
			"",
			"g: maximum nested function level reached; increase FUNCNEST?\n",
			1,
		),
	]);
}

// zsh `execcmd_exec`: an error in a command's words leaves `$?` as it was
// when that is not 0 (exec.c 3385), for `eval`, an always-list and the
// shell's own status alike. Not so an assignment's error, a redirection's,
// a glob's or one in a loop's or condition's words: status 1 (zsh 5.9).
#[test]
fn an_error_in_a_commands_words_keeps_a_non_zero_status() {
	check_bounded(true, &[
		("(exit 3); eval ': $((1/0))'; echo r:$?", "r:3\n", "(eval):1: division by zero\n", 0),
		("f(){ (exit 3); : $((1/0)); }; f; echo r:$?", "", "f: division by zero\n", 3),
		("(exit 3); : $((1/0))", "", "zsh:1: division by zero\n", 3),
		("(exit 3); echo ${x[1/0]}", "", "zsh:1: division by zero\n", 3),
		(
			"{ (exit 3); : $((1/0)); } always { echo al:$?; }; echo after:$?",
			"al:3\n",
			"zsh:1: division by zero\n",
			3,
		),
		("(exit 3); ${y[1/0]}", "", "zsh:1: division by zero\n", 3),
		(
			"f(){ (exit 3); : $((1/0)); }; trap 'echo z' ZERR; f; echo r:$?",
			"z\n",
			"f: division by zero\n",
			3,
		),
		("(exit 3); eval 'echo $((1/0))' || echo or:$?", "or:3\n", "(eval):1: division by zero\n", 0),
		("(exit 3); x=$((1/0))", "", "zsh:1: division by zero\n", 1),
		("(exit 3); x=$((1/0)) :", "", "zsh:1: division by zero\n", 1),
		("(exit 3); echo hi > ${y[1/0]}", "", "zsh:1: division by zero\n", 1),
		("(exit 3); echo nomatch*", "", "zsh:1: no matches found: nomatch*\n", 1),
		("(exit 3); eval 'x=$((1/0))'; echo r:$?", "r:1\n", "(eval):1: division by zero\n", 0),
		(
			"(exit 3); eval 'typeset 1x'; echo r:$?",
			"r:1\n",
			"(eval):typeset:1: not an identifier: 1x\n",
			0,
		),
		("(exit 3); for i in $((1/0)); do :; done; echo r:$?", "", "zsh:1: division by zero\n", 1),
		("(exit 3); [[ $((1/0)) = 1 ]]; echo r:$?", "", "zsh:1: division by zero\n", 1),
	]);
}

// An ERR trap set in bash emulation (`emulate bash -c`) that a zsh failure
// or `return N` runs: the return goes on and the shell stays, as with a
// ZERR trap set in zsh (zsh 5.9 with its own bash emulation).
#[test]
fn a_bash_err_trap_keeps_a_zsh_return_and_the_shell() {
	check_bounded(true, &[
		(
			"emulate bash -c 'trap \"echo B:\\$?\" ERR'; f(){ return 5; echo bad; }; f; echo after:$?",
			"B:5\nafter:5\n",
			"",
			0,
		),
		(
			"emulate bash -c 'trap \"echo B:\\$?\" ERR'; f(){ false; echo body:$?; }; f; echo \
			 after:$?",
			"B:1\nbody:1\nafter:0\n",
			"",
			0,
		),
	]);
}

// bash 5.3.0 `parser_error` under `set -e`: the shell exits with 2 where it
// reports a syntax error (error.c), before `report_syntax_error` prints the
// offending line, and no ERR trap runs: in a trap's text, `eval`, `.`, a
// subshell and the script alike. Where `set -e` is off when the error is
// read (a condition, a command substitution, a `set +e` on an earlier line,
// a line that fails before its `set -e` runs), both lines, and the text
// ends with 2. The message prefix is not checked here.
#[test]
fn bash_a_syntax_error_under_errexit_exits_2_after_one_line() {
	let rows: [(&str, &str, i32, usize); 24] = [
		("set -e; trap 'echo )' EXIT; exit 7", "", 2, 1),
		("set -e; trap 'echo )' EXIT; echo body", "body\n", 2, 1),
		("set -e; trap 'echo )' USR1; kill -USR1 $$; echo after", "", 2, 1),
		("set -e; trap 'echo W; echo )' USR1; kill -USR1 $$; echo after:$?", "", 2, 1),
		("trap 'echo )' ERR; set -e; false; echo after", "", 2, 1),
		("set -e; trap 'echo )' ERR; false; echo after:$?", "", 2, 1),
		("trap $'set -e\\necho )' ERR; false; echo after:$?", "", 2, 1),
		("set -e; eval 'echo )'; echo after:$?", "", 2, 1),
		("set -e; trap 'echo E' ERR; eval 'echo )'; echo after:$?", "", 2, 1),
		("set -e\necho )\necho after", "", 2, 1),
		("set -e; trap 'echo X:$?' EXIT; eval 'echo )'; echo after", "X:2\n", 2, 1),
		("set -e; f(){ eval 'echo )'; }; f; echo after", "", 2, 1),
		("set -e; eval 'set +e; echo )'; echo after:$?", "", 2, 1),
		("set -e; (eval 'echo )'); echo after:$?", "", 2, 1),
		("set -e; . /dev/stdin <<'E'\necho )\nE\necho after:$?", "", 2, 1),
		("set -e; if eval 'echo )'; then :; fi; echo after:$?", "after:0\n", 0, 2),
		("set -e; eval 'echo )' || echo or:$?; echo after", "or:2\nafter\n", 0, 2),
		("set -e; trap $'set +e\\necho )' ERR; false; echo after:$?", "after:1\n", 0, 2),
		("set -e; eval $'set +e\\necho )'; echo after:$?", "after:2\n", 0, 2),
		(
			"set -e; trap 'set -e; echo )' USR1; set +e; kill -USR1 $$; echo after:$?",
			"after:0\n",
			0,
			2,
		),
		("set -e; x=$(echo ')'; eval 'echo )'); echo after:$?", "", 2, 2),
		("trap 'echo )' EXIT; echo body", "body\n", 0, 2),
		("set -e; echo )", "", 2, 2),
		("set -e; echo a; echo )", "", 2, 2),
	];
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|&(script, stdout, status, lines)| {
			let (out, err, st) = bounded(false, script);
			let ok = (out.as_str(), st) == (stdout, status)
				&& err.contains("syntax error near unexpected token")
				&& err.lines().count() == lines;
			(!ok).then(|| {
				format!("{script}\n  want {:?}\n  got  {:?}", (stdout, status, lines), (out, err, st))
			})
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

// bash 5.3.0 reads `set -e` once the ERR trap has run
// (`execute_simple_command`, `execute_command_internal`): a `set +e` in the
// action keeps the shell, a `set -e` there ends it. A function without
// `set -E` runs no ERR trap, so `set -e` ends the shell there.
#[test]
fn bash_decides_errexit_after_the_err_trap() {
	check_bounded(false, &[
		("set -e; trap 'set +e' ERR; false; echo after:$?", "after:1\n", "", 0),
		("set -e; trap $'set +e\\necho hi' ERR; false; echo after:$?", "hi\nafter:1\n", "", 0),
		("trap 'set -e' ERR; false; echo after:$?", "", "", 1),
		("set -e; trap 'set +e' ERR; (exit 3); echo after:$?", "after:3\n", "", 0),
		("set -e; trap 'set +e' ERR; false | false; echo after:$?", "after:1\n", "", 0),
		("set -e; trap 'set +e' ERR; { false; }; echo after:$?", "after:1\n", "", 0),
		("set -e; trap 'set +e' ERR; x=$(false); echo after:$?", "after:1\n", "", 0),
		("set -e; trap 'echo E; set +e' ERR; false; false; echo after:$?", "E\nE\nafter:1\n", "", 0),
		(
			"set -eE; trap 'set +e' ERR; f(){ false; echo inf:$?; }; f; echo after:$?",
			"inf:1\nafter:0\n",
			"",
			0,
		),
		("set -e; trap 'set +e' ERR; if true; then false; fi; echo after:$?", "after:1\n", "", 0),
		(
			"set -e; trap 'set +e' ERR; while false; do :; done; false; echo after:$?",
			"after:1\n",
			"",
			0,
		),
		("set -e; trap 'set +o errexit' ERR; ! true; false; echo after:$?", "after:1\n", "", 0),
		("set -e; trap 'set +e' ERR; [[ a = b ]]; echo after:$?", "after:1\n", "", 0),
		("set -e; trap 'set +e' ERR; f(){ false; echo inf:$?; }; f; echo after:$?", "", "", 1),
		("trap 'set -e' ERR; f(){ false; echo inf; }; f; echo after:$?", "inf\nafter:0\n", "", 0),
		("set -e; trap 'set +e; return 4' ERR; f(){ false; echo inf; }; f; echo after:$?", "", "", 1),
	]);
}

#[test]
fn each_operand_naming_the_shell_runs_the_trap_once() {
	assert_eq!(
		zsh("trap 'echo T' USR1; kill -USR1 $$ $$ $$; echo after:$?"),
		out("T\nT\nT\nafter:0\n")
	);
	assert_eq!(
		zsh(
			"trap 'echo U1' USR1; trap 'echo U2' USR2; kill -USR2 $$; kill -USR1 $$ $$; echo after:$?"
		),
		out("U2\nU1\nU1\nafter:0\n")
	);
	assert_eq!(
		zsh("trap 'echo T:$?' USR1; f() { false; kill -USR1 $$ $$; }; f; echo after:$?"),
		out("T:1\nT:1\nafter:0\n")
	);
	assert_eq!(
		zsh("f() { echo T; }; trap f USR1; kill -USR1 $$ $$; echo after:$?"),
		out("T\nT\nafter:0\n")
	);
	assert_eq!(
		zsh("TRAPUSR1() { echo T; return 0 }; kill -USR1 $$ $$; echo after:$?"),
		out("T\nT\nafter:0\n")
	);
}

#[test]
fn the_traps_run_with_kills_redirections_after_its_messages() {
	assert_eq!(
		zsh("trap 'echo T:$1' USR1; kill -USR1 $$ $$ >/dev/null; echo after:$?"),
		out("after:0\n")
	);
	assert_eq!(
		zsh("exec 2>&1; trap 'echo T' USR1; kill -USR1 $$ nosuch $$; echo after:$?"),
		out("zsh:kill:1: illegal pid: nosuch\nT\nT\nafter:1\n")
	);
	assert_eq!(
		// A pid no process can have (the test host signals no real one).
		zsh("exec 2>&1; TRAPUSR1() { echo T; }; kill -USR1 nosuch $$ 1073741999; echo after:$?"),
		out(
			"zsh:kill:1: illegal pid: nosuch\nzsh:kill:1: kill 1073741999 failed: no such \
			 process\nT\nafter:2\n"
		)
	);
}

#[test]
fn a_return_in_the_trap_returns_with_kills_status() {
	assert_eq!(
		zsh("trap 'return 3' USR1; f() { kill -USR1 $$ nosuch; echo f:$?; }; f; echo after:$?"),
		("after:1\n".into(), "f:kill: illegal pid: nosuch\n".into(), 0)
	);
	assert_eq!(
		zsh(
			"trap 'return 3' USR1; f() { for i in 1 2; do kill -USR1 $$; echo i$i; done; echo f; }; \
			 f; echo after:$?"
		),
		out("after:0\n")
	);
	assert_eq!(
		zsh("trap 'echo T; return 4' USR1; f() { kill -USR1 $$ $$; echo f:$?; }; f; echo after:$?"),
		out("T\nT\nafter:0\n")
	);
}

#[test]
fn a_function_traps_nonzero_return_ends_the_line_and_the_traps() {
	assert_eq!(zsh("TRAPUSR1() { return 3 }; kill -USR1 $$; echo after:$?"), out(""));
	assert_eq!(
		zsh("TRAPUSR1() { return 3 }; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?"),
		out("")
	);
	assert_eq!(zsh("TRAPUSR1() { echo T; return 3 }; kill -USR1 $$ $$; echo after:$?"), out("T\n"));
	assert_eq!(
		zsh("TRAPUSR1() { echo T; return 3 }; f() { kill -USR1 $$ $$; echo f; }; f; echo after:$?"),
		out("T\n")
	);
	// In a function too, and in its loop: kill's status 0 is the shell's.
	assert_eq!(
		zsh("TRAPUSR1(){ return 3; }; f(){ kill -USR1 $$; print no; }; f; print after:$?"),
		out("")
	);
	assert_eq!(
		zsh(
			"TRAPUSR1(){ return 3; }; f(){ for i in 1; do kill -USR1 $$; print no; done; print inf; \
			 }; f; print after:$?"
		),
		out("")
	);
	// After an interrupt `$?` keeps the status the trap returned.
	assert_eq!(
		zsh("TRAPINT() { echo T; return 3 }; kill -INT $$ $$; echo after:$?"),
		("T\n".into(), String::new(), 3)
	);
	assert_eq!(
		zsh("TRAPQUIT() { echo T; return 3 }; kill -QUIT $$ $$; echo after:$?"),
		("T\n".into(), String::new(), 3)
	);
	// One nested in a list trap ends that trap alone, which leaves `$?` 1.
	assert_eq!(
		zsh(
			"TRAPUSR1() { echo T; return 3 }; trap 'echo U2:$?; kill -USR1 $$; echo tail' USR2; f() \
			 { kill -USR2 $$ $$; echo f; }; f; echo after:$?"
		),
		out("U2:0\nT\nU2:1\nT\nf\nafter:0\n")
	);
	// Also when the nested signal comes from another process.
	assert_eq!(
		zsh(
			"TRAPUSR1() { echo T; return 3 }; trap 'echo U2:$?; (kill -USR1 $$); echo tail' USR2; \
			 f() { kill -USR2 $$ $$; echo f; }; f; echo after:$?"
		),
		out("U2:0\nT\nU2:1\nT\nf\nafter:0\n")
	);
	// A trap that ends in an error forces no return, and `$?` is `kill`'s;
	// a function trap whose `kill` ran such a trap goes on, and its own
	// `return 3` then ends the line.
	let err = |o: &str, e: &str| (o.to_owned(), e.to_owned(), 0);
	assert_eq!(
		zsh("TRAPUSR1() { print $((1/0)); return 3; }; kill -USR1 $$; echo after:$?"),
		err("after:0\n", "TRAPUSR1: division by zero\n")
	);
	assert_eq!(
		zsh(
			"TRAPUSR1() { print $((1/0)); return 3; }; f() { kill -USR1 $$; echo f:$?; }; f; echo \
			 after:$?"
		),
		err("f:0\nafter:0\n", "TRAPUSR1: division by zero\n")
	);
	assert_eq!(
		zsh(
			"TRAPUSR2() { print $((1/0)); }; TRAPUSR1() { kill -USR2 $$; echo t1:$?; return 3; }; \
			 f() { kill -USR1 $$; echo f:$?; }; f; echo after:$?"
		),
		err("t1:0\n", "TRAPUSR2: division by zero\n")
	);
}

#[test]
fn an_exit_in_the_trap_exits_once_kill_is_done() {
	let exits = |s: &str| (s.to_owned(), String::new(), 7);
	assert_eq!(zsh("TRAPUSR1() { echo T; exit 7; }; kill -USR1 $$; echo after:$?"), exits("T\n"));
	assert_eq!(zsh("TRAPUSR1() { echo T; exit 7; }; kill -USR1 $$ $$; echo after:$?"), exits("T\n"));
	assert_eq!(
		zsh("TRAPUSR1() { echo T; exit 7; }; f() { kill -USR1 $$ $$; echo f; }; f; echo after:$?"),
		exits("T\n")
	);
	assert_eq!(
		zsh("trap 'echo T; exit 7' USR1; f() { kill -USR1 $$ $$; echo f; }; f; echo after:$?"),
		exits("T\nT\n")
	);
	assert_eq!(
		zsh(
			"trap '{ echo T; exit 7; } always { echo A; }' USR1; f() { kill -USR1 $$ $$; echo f; }; \
			 f; echo after:$?"
		),
		exits("T\nA\nT\nA\n")
	);
	assert_eq!(
		zsh(
			"trap 'echo T; exit 7' USR1; f() { g() { kill -USR1 $$; echo g; }; g; echo f; }; f; echo \
			 after:$?"
		),
		exits("T\n")
	);
	// The trap's forced return leaves `$?` at zsh's `trap_return`.
	assert_eq!(
		zsh("trap 'echo T:$?; exit 7' USR1; f() { kill -USR1 $$ $$; }; f"),
		exits("T:0\nT:-2\n")
	);
	assert_eq!(
		zsh("trap 'echo T:$?; g' USR1; g() { exit 7; }; f() { kill -USR1 $$ $$; }; f"),
		exits("T:0\nT:-3\n")
	);
	// The depth counts from where `exit` ran, not from the last function
	// that returned; a new `exit` starts again.
	assert_eq!(
		zsh("trap 'echo T:$?; g' USR1; h() { exit 7; }; g() { h; }; f() { kill -USR1 $$ $$; }; f"),
		exits("T:0\nT:-4\n")
	);
	assert_eq!(
		zsh(
			"trap 'echo T:$?; g' USR1; i() { exit 7; }; h() { i; }; g() { h; }; f() { kill -USR1 $$ \
			 $$; }; f"
		),
		exits("T:0\nT:-5\n")
	);
	assert_eq!(
		zsh(
			"TRAPUSR2() { echo U2; exit 7; }; i=0; trap 'echo T:$?; case $((++i)) in 1) kill -USR2 \
			 $$;; 2) exit 9;; esac' USR1; f(){ kill -USR1 $$ $$ $$; echo tail; }; f; echo after"
		),
		("T:0\nU2\nT:1\nT:-2\n".into(), String::new(), 9)
	);
}

#[test]
fn an_exit_in_a_function_trap_inside_a_function_is_an_error_until_it_returns() {
	let exits = |s: &str| (s.to_owned(), String::new(), 7);
	assert_eq!(
		zsh(
			"TRAPUSR2() { echo U2; exit 7; }; f() { kill -USR2 $$; echo function-tail; }; g() { f; \
			 echo g-tail; }; g; echo after"
		),
		exits("U2\n")
	);
	assert_eq!(
		zsh(
			"TRAPUSR2() { echo U2; exit 7; }; trap 'echo U1:$?; kill -USR2 $$; echo trap-tail' USR1; \
			 f() { kill -USR1 $$ $$; echo function-tail; }; f; echo after:$?"
		),
		exits("U1:0\nU2\nU1:1\nU2\nfunction-tail\n")
	);
	assert_eq!(
		zsh(
			"TRAPUSR2() { echo U2; exit 7; }; trap 'echo U1; h; echo trap-tail' USR1; h() { kill \
			 -USR2 $$; echo h-tail; }; f() { kill -USR1 $$; echo function-tail; }; f; echo after:$?"
		),
		exits("U1\nU2\nfunction-tail\n")
	);
	assert_eq!(
		zsh(
			"TRAPUSR2() { echo U2; exit 7; }; f() { eval 'kill -USR2 $$; echo eval-tail'; echo \
			 function-tail; }; f; echo after:$?"
		),
		exits("U2\n")
	);
	// The error keeps a function's own EXIT trap from running.
	assert_eq!(
		zsh(
			"trap 'echo GLOBAL:$?' EXIT; TRAPUSR1() { echo T; exit 7; }; f() { trap 'echo LOCAL:$?' \
			 EXIT; kill -USR1 $$ $$; echo after:$?; }; f"
		),
		exits("T\nGLOBAL:7\n")
	);
	assert_eq!(
		zsh(
			"trap 'echo GLOBAL:$?' EXIT; trap 'echo T; exit 7' USR1; f() { trap 'echo LOCAL:$?' \
			 EXIT; kill -USR1 $$ $$; echo after:$?; }; f"
		),
		exits("T\nT\nLOCAL:0\nGLOBAL:7\n")
	);
}

#[test]
fn a_pending_exit_forces_only_the_trap_it_ran_in() {
	let exits = |s: &str| (s.to_owned(), String::new(), 7);
	let u2 = "TRAPUSR2() { echo U2; exit 7; }; ";
	// A later trap that returns normally, or calls a function, or runs
	// `eval`, is not the one the `exit` forced.
	for hup in ["return 0", "false"] {
		assert_eq!(
			zsh(&format!(
				"{u2}TRAPHUP() {{ echo H; {hup}; }}; i=0; trap 'echo U1; if (( ++i == 1 )); then kill \
				 -USR2 $$; else kill -HUP $$; echo kept; fi' USR1; f() {{ kill -USR1 $$ $$; echo \
				 function-tail; }}; f; echo after"
			)),
			exits("U1\nU2\nU1\nH\nkept\nfunction-tail\n")
		);
	}
	assert_eq!(
		zsh(&format!(
			"{u2}i=0; trap 'echo U1; if (( ++i == 1 )); then kill -USR2 $$; else eval \"echo H\"; \
			 echo kept; fi' USR1; f() {{ kill -USR1 $$ $$; echo function-tail; }}; f; echo after"
		)),
		exits("U1\nU2\nU1\nH\nkept\nfunction-tail\n")
	);
	// A function's return then ends that trap's text alone.
	assert_eq!(
		zsh(&format!(
			"{u2}h() {{ echo H; }}; i=0; trap 'echo U1; if (( ++i == 1 )); then kill -USR2 $$; else \
			 h; echo kept; fi' USR1; f() {{ kill -USR1 $$ $$; echo function-tail; }}; f; echo after"
		)),
		exits("U1\nU2\nU1\nH\nfunction-tail\n")
	);
	assert_eq!(
		zsh(&format!(
			"{u2}h() {{ echo H; }}; i=0; trap 'echo U1; if (( ++i == 1 )); then (kill -USR2 $$); \
			 else h; echo kept; fi' USR1; f() {{ (kill -USR1 $$); (kill -USR1 $$); echo \
			 function-tail; }}; f; echo after"
		)),
		exits("U1\nU2\nU1\nH\nfunction-tail\n")
	);
	// An `exit` in a `.` file does not force the trap the file runs in (zsh
	// `source` makes `trap_state` inactive).
	assert_eq!(
		zsh(
			"TRAPUSR1() { echo T; . =(print -r -- 'exit 7; echo no'); echo t-tail; }; f() { kill \
			 -USR1 $$; echo f-tail; }; f; echo top"
		),
		exits("T\nf-tail\n")
	);
	assert_eq!(
		zsh(
			"trap 'echo T:$?; . =(print -r -- \"exit 7; echo no\"); echo t-tail' USR1; f() { kill \
			 -USR1 $$ $$; echo f-tail; }; f; echo top"
		),
		exits("T:0\nT:0\nf-tail\n")
	);
}

#[test]
fn eval_and_dot_end_the_error_but_not_the_pending_exit() {
	let exits = |s: &str| (s.to_owned(), String::new(), 7);
	let u2 = "TRAPUSR2() { echo U2; exit 7; }; ";
	assert_eq!(
		zsh(&format!(
			"{u2}trap 'echo T:$?; eval \"kill -USR2 $$; echo eval-tail\"; echo trap-tail' USR1; f() \
			 {{ kill -USR1 $$ $$; echo function-tail; }}; f; echo after"
		)),
		exits("T:0\nU2\nT:0\nU2\nfunction-tail\n")
	);
	assert_eq!(
		zsh(&format!(
			"{u2}trap 'echo T:$?; eval \"(kill -USR2 $$); echo eval-tail\"; echo trap-tail' USR1; \
			 f() {{ (kill -USR1 $$); (kill -USR1 $$); echo function-tail; }}; f; echo after"
		)),
		exits("T:0\nU2\nT:0\nU2\nfunction-tail\n")
	);
	// `eval` returns the error flag, `.` 128 less `SOURCE_ERROR`.
	assert_eq!(
		zsh(&format!(
			"{u2}f() {{ trap 'echo LOCAL:$?' EXIT; eval 'kill -USR2 $$; echo eval-tail'; echo \
			 function-tail; }}; f; echo after:$?"
		)),
		exits("U2\nLOCAL:1\n")
	);
	assert_eq!(
		zsh(&format!(
			"{u2}f() {{ trap 'echo LOCAL:$?' EXIT; . =(print -r -- 'kill -USR2 $$; echo src-tail'); \
			 echo function-tail; }}; f; echo after:$?"
		)),
		exits("U2\nLOCAL:126\n")
	);
	assert_eq!(
		zsh(". =(print -r -- ': $((1/0)); echo no') 2>/dev/null; echo st:$?"),
		out("st:126\n")
	);
	assert_eq!(
		zsh(
			"f() { . =(print -r -- ': $((1/0)); echo no') 2>/dev/null; echo st:$?; }; f; echo \
			 after:$?"
		),
		out("st:126\nafter:0\n")
	);
}

#[test]
fn a_function_traps_exit_ends_the_trap_before_the_callers_always_lists() {
	let exits = |s: &str| (s.to_owned(), String::new(), 7);
	let u2 = "TRAPUSR2() { echo U2; exit 7; }; ";
	let always = "always { echo ALWAYS:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }";
	// The error the forced return sets reaches the caller's always-list:
	// `$?` is `kill`'s, or the trap's after a signal from another process.
	assert_eq!(
		zsh(&format!(
			"{u2}f() {{ {{ kill -USR2 $$; echo try-tail; }} {always}; echo function-tail; }}; f; \
			 echo after"
		)),
		exits("U2\nALWAYS:0:1\n")
	);
	assert_eq!(
		zsh(&format!(
			"{u2}f() {{ {{ (kill -USR2 $$); echo try-tail; }} {always}; echo function-tail; }}; f; \
			 echo after"
		)),
		exits("U2\nALWAYS:-2:1\n")
	);
	// With no function left the shell exits at once.
	assert_eq!(
		zsh(&format!("{u2}{{ kill -USR2 $$; echo try-tail; }} {always}; echo after")),
		exits("U2\n")
	);
	assert_eq!(
		zsh(&format!("{u2}{{ (kill -USR2 $$); echo try-tail; }} {always}; echo after")),
		exits("U2\n")
	);
	// A function's always-lists and EXIT trap run as it returns, before its
	// caller's always-list.
	assert_eq!(
		zsh(
			"f() { { g; echo ft; } always { echo FA; }; }; g() { trap 'echo GX' EXIT; { exit 7; } \
			 always { echo GA; }; }; f"
		),
		exits("GA\nGX\nFA\n")
	);
	// A function an always-list calls meanwhile runs to its end; the
	// always-list then returns too (zsh `exit_level` stays where `exit` ran).
	assert_eq!(
		zsh(
			"f() { { h; } always { g; echo after-g; }; }; h() { exit 7; }; g() { echo G; }; f; echo \
			 top"
		),
		exits("G\n")
	);
	// The always-lists below the last function do not run.
	assert_eq!(
		zsh(
			"TRAPZERR() { echo Z:$?; exit 7; }; f() { false; echo f-tail; }; { f; } always { echo \
			 A:$?:$TRY_BLOCK_ERROR; }; echo after"
		),
		exits("Z:1\n")
	);
}

#[test]
fn an_exit_in_any_function_trap_is_the_traps_forced_return() {
	// Under ERREXIT the shell leaves with the trap's `exit` status.
	assert_eq!(
		zsh("setopt ERREXIT; TRAPZERR() { echo Z; exit 7; }; f() { false; }; f"),
		("Z\n".into(), String::new(), 7)
	);
	let exits = |s: &str| (s.to_owned(), String::new(), 7);
	assert_eq!(zsh("TRAPZERR() { echo Z; exit 7; }; false; echo after"), exits("Z\n"));
	assert_eq!(
		zsh("TRAPZERR() { echo Z; exit 7; }; f() { false; echo f-tail; }; f; echo after"),
		exits("Z\n")
	);
	assert_eq!(
		zsh(
			"TRAPZERR() { echo Z; exit 7; }; f() { g() { false; echo g-tail; }; g; echo f-tail; }; \
			 f; echo after"
		),
		exits("Z\n")
	);
	assert_eq!(
		zsh("TRAPZERR() { echo Z; g; }; g() { exit 7; }; f() { false; echo f-tail; }; f; echo after"),
		exits("Z\n")
	);
	assert_eq!(
		zsh("TRAPZERR() { echo Z; exit 7; }; f() { eval false; echo f-tail:$?; }; f; echo after"),
		exits("Z\n")
	);
	// The function's own EXIT trap does not run; the forced return leaves
	// `$?` -2 for the always-list.
	assert_eq!(
		zsh(
			"TRAPZERR() { echo Z:$?; exit 7; }; trap 'echo X:$?' EXIT; f() { trap 'echo L:$?' EXIT; \
			 false; echo f-tail; }; f; echo after"
		),
		exits("Z:1\nX:7\n")
	);
	assert_eq!(
		zsh(
			"TRAPZERR() { echo Z; exit 7; }; f() { { false; echo t; } always { echo A:$?; }; echo \
			 f-tail; }; f; echo after"
		),
		exits("Z\nA:-2\n")
	);
	assert_eq!(
		zsh("TRAPDEBUG() { echo D; exit 7; }; f() { echo f1; }; f; echo after"),
		exits("D\n")
	);
	// The same in a signal trap that `kill` runs.
	assert_eq!(
		zsh("TRAPUSR1(){ exit 7; }; f(){ kill -USR1 $$; print after; }; f; print top"),
		exits("")
	);
	assert_eq!(
		zsh(
			"g(){ exit 7; }; TRAPUSR1(){ g; print tno; }; f(){ kill -USR1 $$; print after; }; f; \
			 print top"
		),
		exits("")
	);
	assert_eq!(zsh("TRAPUSR1(){ exit 7; }; kill -USR1 $$; print top"), exits(""));
	assert_eq!(
		zsh("TRAPUSR1(){ print T; }; f(){ { exit 7; } always { kill -USR1 $$; print A:$?; }; }; f"),
		exits("T\nA:0\n")
	);
	assert_eq!(
		zsh("f(){ trap 'exit 7; print no' USR1; kill -USR1 $$; print after; }; f; print top"),
		exits("")
	);
}

#[test]
fn a_return_no_trap_forced_ends_the_trap_alone() {
	assert_eq!(
		zsh(
			"trap 'echo U1; kill -USR2 $$; echo inside' USR1; trap 'echo U2; return 4' USR2; f() { \
			 kill -USR1 $$ $$; echo function; }; f; echo after:$?"
		),
		out("U1\nU2\nU1\nU2\nfunction\nafter:0\n")
	);
	assert_eq!(
		zsh(
			"trap 'echo U1; kill -USR2 $$; echo inside' USR1; trap 'echo U2; return 4' USR2; f() { \
			 kill -USR1 $$ nosuch; echo function:$?; }; f; echo after:$?"
		),
		("U1\nU2\nfunction:1\nafter:0\n".into(), "f:kill: illegal pid: nosuch\n".into(), 0)
	);
	assert_eq!(
		zsh(
			"trap 'echo U2; return 4' USR2; TRAPUSR1() { kill -USR2 $$; echo inside; }; f() { kill \
			 -USR1 $$ $$; echo function; }; f; echo after:$?"
		),
		out("U2\nU2\nfunction\nafter:0\n")
	);
	// A trap the signal of a subshell's `kill` runs.
	assert_eq!(
		zsh(
			"trap 'echo U1; kill -USR2 $$; echo inside' USR1; trap 'echo U2; return 4' USR2; f() { \
			 (kill -USR1 $$); echo function:$?; }; f; echo after:$?"
		),
		out("U1\nU2\nfunction:0\nafter:0\n")
	);
}

#[test]
fn a_bare_return_under_posix_traps_ends_the_trap_alone() {
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; trap 'echo T; false; return; echo trap-tail' USR1; f() { kill -USR1 \
			 $$ $$; echo function; }; f; echo after:$?"
		),
		out("T\nT\nfunction\nafter:0\n")
	);
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; trap 'echo T:$?; false; return; echo tail' USR1; f() { true; kill \
			 -USR1 $$; echo function:$?; }; f; echo after:$?"
		),
		out("T:0\nfunction:0\nafter:0\n")
	);
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; TRAPUSR1() { echo T; false; return; }; f() { kill -USR1 $$ $$; echo \
			 function; }; f; echo after:$?"
		),
		out("T\nT\nfunction\nafter:0\n")
	);
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; trap 'echo T; false; return; echo trap-tail' USR1; f() { (kill \
			 -USR1 $$); echo function; }; f; echo after:$?"
		),
		out("T\nfunction\nafter:0\n")
	);
	// A return with a status is forced; outside a function one leaves.
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; trap 'echo T; return 5; echo tail' USR1; f() { kill -USR1 $$ $$; \
			 echo function; }; f; echo after:$?"
		),
		out("T\nT\nafter:0\n")
	);
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; trap 'echo T; false; return; echo tail' USR1; kill -USR1 $$; echo \
			 after:$?"
		),
		("T\n".into(), String::new(), 1)
	);
	// `--` is the option break: `return --` is bare, `return -- 1` is not.
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; trap 'echo T; false; return --' USR1; f() { kill -USR1 $$; echo \
			 function; }; f"
		),
		out("T\nfunction\n")
	);
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; trap 'echo T; false; return -- 1' USR1; f() { kill -USR1 $$; echo \
			 function; }; f"
		),
		out("T\n")
	);
}

#[test]
fn a_trap_an_earlier_one_removed_does_not_run() {
	assert_eq!(
		zsh("trap 'echo T:$?; trap - USR1' USR1; false; kill -USR1 $$ $$; echo after:$?"),
		out("T:1\nafter:0\n")
	);
	assert_eq!(
		zsh("trap 'echo T:$?; trap - TERM' TERM; false; kill -TERM $$ $$; echo after:$?"),
		out("T:1\nafter:0\n")
	);
	assert_eq!(
		zsh("trap 'echo T:$?; trap \"\" USR1' USR1; false; kill -USR1 $$ $$; echo after:$?"),
		out("T:1\nafter:0\n")
	);
}

#[test]
fn a_signal_sent_in_its_own_trap_runs_the_trap_after_it() {
	assert_eq!(
		zsh(
			"x=; trap 'echo T:$?; if [[ -z $x ]]; then x=1; kill -USR1 $$; echo in:$?; fi' USR1; \
			 false; kill -USR1 $$; echo after:$?"
		),
		out("T:1\nin:0\nT:1\nafter:0\n")
	);
}

#[test]
fn a_chld_the_shell_sends_itself_runs_no_trap() {
	assert_eq!(zsh("trap 'echo c' CHLD; kill -CHLD $$; echo after:$?"), out("after:0\n"));
}

// bash 5.3.0 (`run_pending_traps`): a signal the shell sends itself in the
// trap of that signal runs the trap again, inside it, once `kill` is done.
#[test]
fn bash_runs_a_signals_trap_again_inside_that_trap() {
	assert_eq!(
		super::run(
			"trap 'echo A:$?; if ((k++==0)); then kill -USR1 $$; fi; echo Aend' USR1; kill -USR1 $$"
		),
		out("A:0\nA:0\nAend\nAend\n")
	);
	assert_eq!(
		super::run(
			"trap 'echo A:$?; if ((k++==0)); then kill -USR1 $$; echo mid:$?; fi; echo Aend' USR1; \
			 kill -USR1 $$; echo after:$?"
		),
		out("A:0\nA:0\nAend\nmid:0\nAend\nafter:0\n")
	);
	assert_eq!(
		super::run(
			"trap 'echo A; if ((k++==0)); then kill -USR1 $$; (exit 3); fi; echo Aend:$?' USR1; kill \
			 -USR1 $$; echo after:$?"
		),
		out("A\nA\nAend:0\nAend:3\nafter:0\n")
	);
	assert_eq!(
		super::run(
			"trap 'echo A; if ((k++==0)); then kill -INT $$; echo mid; fi; echo Aend' INT; kill -INT \
			 $$; echo after"
		),
		out("A\nA\nAend\nmid\nAend\nafter\n")
	);
	assert_eq!(
		super::run(
			"trap 'echo A; if ((k++<2)); then kill -HUP $$; fi; echo Aend' HUP; kill -HUP $$; echo \
			 after"
		),
		out("A\nA\nA\nAend\nAend\nAend\nafter\n")
	);
}

// bash 5.3.0: no trap runs while a `WINCH` trap holds another `WINCH`,
// which is lost when that trap ends; a `CHLD` the shell sends itself runs
// no trap (its handler runs it for children that ended).
#[test]
fn bash_holds_a_winch_in_its_trap_and_runs_no_trap_for_a_chld_it_sends() {
	assert_eq!(
		super::run(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; kill -USR1 $$; echo mid; fi; echo \
			 Wend' WINCH; trap 'echo U' USR1; kill -WINCH $$; echo after"
		),
		out("W\nmid\nWend\nU\nafter\n")
	);
	assert_eq!(
		super::run(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; fi; echo Wend' WINCH; kill -WINCH $$; \
			 echo after; kill -WINCH $$; echo after2"
		),
		out("W\nWend\nafter\nW\nWend\nafter2\n")
	);
	assert_eq!(
		super::run(
			"trap 'echo c; if ((k++==0)); then kill -CHLD $$; echo mid; fi' CHLD; kill -CHLD $$; \
			 echo after"
		),
		out("after\n")
	);
}

// zsh `bin_trap` parses the text it sets (`parse_string`): a parse error
// sets no trap, keeps the old one and returns 1; `trap` lists the text the
// parsed code prints back (`getpermtext`), not the text as given.
#[test]
fn trap_parses_its_text_when_it_sets_it() {
	assert_eq!(
		zsh("trap ':    ok' USR1; trap -- \"'\" USR1; print -r -- $?; trap"),
		(
			"1\ntrap -- ': ok' USR1\n".into(),
			"zsh:1: unmatched '\nzsh:trap:1: couldn't parse trap command\n".into(),
			0
		)
	);
	assert_eq!(
		zsh("trap 'echo a' INT; trap 'echo b' USR1; trap 'if' INT USR1; print st=$?; trap"),
		(
			"st=1\ntrap -- 'echo a' INT\ntrap -- 'echo b' USR1\n".into(),
			"zsh:1: parse error near `if'\nzsh:trap:1: couldn't parse trap command\n".into(),
			0
		)
	);
	assert_eq!(
		zsh("trap 'echo )' USR1; print st=$?; trap"),
		(
			"st=1\n".into(),
			"zsh:1: parse error near `)'\nzsh:trap:1: couldn't parse trap command\n".into(),
			0
		)
	);
	assert_eq!(
		zsh("trap 'echo $(( 1+2 ))  \"x\"  # note' USR1; trap"),
		out("trap -- 'echo $(( 1+2 )) \"x\"' USR1\n")
	);
	assert_eq!(
		zsh("trap -- 'echo ${x:-y}|cat' USR1; trap"),
		out("trap -- 'echo ${x:-y} | cat' USR1\n")
	);
	assert_eq!(zsh("trap 'echo a; ' USR1; trap"), out("trap -- 'echo a' USR1\n"));
	assert_eq!(zsh("f() { trap 'echo  x' EXIT; trap; }; f"), out("trap -- 'echo x' EXIT\nx\n"));
	// Control: text zsh prints back as it was given.
	assert_eq!(
		zsh("trap 'print -r -- \\$x' USR1; trap 'echo \"$x\" ${(q)y}' USR2; trap"),
		out("trap -- 'print -r -- \\$x' USR1\ntrap -- 'echo \"$x\" ${(q)y}' USR2\n")
	);
}

// zsh expands the aliases of a trap's text once, when `trap` parses it:
// the trap runs and lists with them, whatever the aliases are later.
#[test]
fn trap_text_keeps_the_aliases_it_was_set_with() {
	assert_eq!(zsh("alias e=echo; trap 'e a' USR1; unalias e; kill -USR1 $$"), out("a\n"));
	assert_eq!(
		zsh("alias e=echo; trap 'e d' DEBUG; unalias e; true; trap - DEBUG"),
		out("d\nd\nd\n")
	);
	assert_eq!(zsh("alias e=echo; f() { trap 'e x' EXIT; unalias e; }; f"), out("x\n"));
	assert_eq!(
		zsh("alias e=echo; trap 'e hi' USR1; unalias e; trap"),
		out("trap -- 'echo hi' USR1\n")
	);
	assert_eq!(
		zsh("alias e=echo; trap 'e a' USR1; alias e=print; kill -USR1 $$; trap"),
		out("a\ntrap -- 'echo a' USR1\n")
	);
	// An alias defined after the trap was set does not expand in it.
	assert_eq!(
		zsh("trap 'e hi' USR1; alias e=echo; kill -USR1 $$; print st=$?"),
		("st=0\n".into(), "zsh:1: command not found: e\n".into(), 0)
	);
	assert_eq!(
		zsh(
			"alias e=echo; trap 'e a' USR1; unalias e; trap -- 'e b' USR2; kill -USR1 $$; kill -USR2 \
			 $$; print st=$?"
		),
		("a\nst=0\n".into(), "zsh:1: command not found: e\n".into(), 0)
	);
}

// zsh `bin_trap` parses the text once, when it sets the trap: a reserved
// word `disable -r` had turned off stays a plain word in it, and one turned
// off later stays reserved there. The join parsed the text as it ran it.
#[test]
fn trap_text_keeps_the_reserved_words_it_was_set_with() {
	check(zsh, &[
		(
			"PATH=/nonexistent; disable -r time; trap 'time echo payload' USR1; enable -r time; kill \
			 -USR1 $$; echo st:$?",
			"st:0\n",
			"zsh:1: command not found: time\n",
			0,
		),
		(
			"disable -r repeat; trap 'repeat 2 echo p' USR1; enable -r repeat; kill -USR1 $$; echo \
			 st:$?",
			"st:0\n",
			"zsh:1: command not found: repeat\n",
			0,
		),
		(
			"trap 'repeat 2 echo p' USR1; disable -r repeat; kill -USR1 $$; echo st:$?",
			"p\np\nst:0\n",
			"",
			0,
		),
	]);
}

/// `src` run by zsh with a snapshot and restore every `every` ops
/// ([`Fault::Snapshot`]): its stdout, stderr and status, and the snapshots
/// taken.
fn zsh_snapshots(src: &str, every: u32) -> ((String, String, i32), u32) {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(FakeHost::new(), init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::Snapshot { every });
	let text = |b: Vec<u8>| String::from_utf8_lossy(&b).into_owned();
	((text(rig.host.stdout.bytes()), text(rig.host.stderr.bytes()), status), rig.snapshots)
}

// The parse a trap keeps (its aliases, the reserved words turned off) is
// part of the trap's record: a shell restored between `trap` and the
// signal, or inside the action, runs the text as it was set.
#[test]
fn a_traps_kept_parse_survives_a_restore() {
	let rows = [
		(
			"alias e=echo; disable -r repeat; trap 'e a; repeat 2 e b' USR1; unalias e; enable -r \
			 repeat; kill -USR1 $$; echo st:$?",
			("a\nst:0\n", "zsh:1: command not found: repeat\n"),
		),
		(
			"alias e=echo; trap 'e a; repeat 2 e b' USR1; unalias e; disable -r repeat; kill -USR1 \
			 $$; echo st:$?",
			("a\nb\nb\nst:0\n", ""),
		),
	];
	for (src, (stdout, stderr)) in rows {
		for every in [1, 3, 7] {
			let (got, snapshots) = zsh_snapshots(src, every);
			assert!(snapshots > 0, "no snapshot landed: {src}");
			assert_eq!(got, (stdout.into(), stderr.into(), 0), "{src}, every {every} ops");
		}
	}
}

fn status(code: i32) -> (String, String, i32) {
	(String::new(), String::new(), code)
}

// zsh `dotrapargs`: a `TRAPNAL` function's non-zero `return` sets the
// return flag beside the error flag. `eval` ends the error alone, so the
// function around it returns with `eval`'s status (at top level the `-c`
// string ends); a list trap between ends its text alone.
#[test]
fn eval_ends_the_error_of_a_trap_function_return_but_not_the_return() {
	let f = "TRAPUSR1(){ return 3 }; ";
	assert_eq!(
		zsh(&format!("{f}f(){{ eval 'kill -USR1 $$; print e:$?'; print in:$?; }}; f; print out:$?")),
		out("out:1\n")
	);
	assert_eq!(zsh(&format!("{f}eval 'kill -USR1 $$; print e:$?'; print top:$?")), status(1));
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ eval 'kill -USR1 $$; print e:$?'; print in:$?; }}; g(){{ f; print g:$?; }}; g; \
			 print out:$?"
		)),
		out("g:1\nout:0\n")
	);
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ {{ eval 'kill -USR1 $$'; print in:$?; }} always {{ print al:$?; }}; }}; f; \
			 print out:$?"
		)),
		out("al:1\nout:1\n")
	);
	assert_eq!(
		zsh(&format!("trap 'echo EXIT:$?' EXIT; {f}eval 'kill -USR1 $$'; echo after:$?")),
		("EXIT:1\n".into(), String::new(), 1)
	);
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ trap 'eval \"kill -USR1 \\$\\$\"; echo t:$?' USR2; kill -USR2 $$; echo in:$?; \
			 }}; f; echo out:$?"
		)),
		out("in:0\nout:0\n")
	);
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ eval 'eval \"kill -USR1 \\$\\$\"; print e1:$?'; print in:$?; }}; f; print \
			 out:$?"
		)),
		out("out:1\n")
	);
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ eval 'kill -USR1 $$'; print in:$?; }}; trap 'f; echo t:$?' USR2; kill -USR2 \
			 $$; echo out:$?"
		)),
		out("t:1\nout:0\n")
	);
	// The return goes with that error: a later one `eval` ends returns none.
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ eval 'kill -USR1 $$'; print in:$?; }}; f; g(){{ eval ': $((1/0))'; print g:$?; \
			 }}; g 2>/dev/null; print out:$?"
		)),
		out("g:1\nout:0\n")
	);
	// Control: a zero return forces nothing.
	assert_eq!(
		zsh(
			"TRAPUSR1(){ return 0 }; f(){ eval 'kill -USR1 $$; print e:$?'; print in:$?; }; f; print \
			 out:$?"
		),
		out("e:0\nin:0\nout:0\n")
	);
}

// zsh `exectry` puts `retflag` back after the always-list: the return a
// `TRAPNAL` function's non-zero `return` forced beside the error goes on
// once the always-list clears `TRY_BLOCK_ERROR`, with the try-list's
// status (1 for the error); at top level the `-c` string ends. A list
// trap's `return` forces none.
#[test]
fn a_cleared_try_block_error_keeps_a_trap_functions_return() {
	let f = "TRAPUSR1(){ return 3; }; ";
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ {{ kill -USR1 $$; }} always {{ TRY_BLOCK_ERROR=0; }}; echo body; }}; f; echo \
			 after:$?"
		)),
		out("after:1\n")
	);
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ {{ kill -USR1 $$; }} always {{ echo al:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; \
			 }}; echo body; }}; f; echo after:$?"
		)),
		out("al:0:1\nafter:1\n")
	);
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ {{ kill -USR1 $$; }} always {{ TRY_BLOCK_ERROR=0; echo al; }}; echo body; }}; \
			 f; echo after:$?; f; echo again:$?"
		)),
		out("al\nafter:1\nal\nagain:1\n")
	);
	assert_eq!(
		zsh(&format!("{f}{{ kill -USR1 $$; }} always {{ TRY_BLOCK_ERROR=0; }}; echo body:$?")),
		status(1)
	);
	// Without the clear the error ends the string.
	assert_eq!(
		zsh(&format!(
			"{f}f(){{ {{ kill -USR1 $$; echo in; }} always {{ :; }}; echo body; }}; f; echo after:$?"
		)),
		status(1)
	);
	assert_eq!(
		zsh(
			"trap 'return 3' USR1; f(){ { kill -USR1 $$; } always { TRY_BLOCK_ERROR=0; }; echo body; \
			 }; f; echo after:$?"
		),
		out("after:0\n")
	);
}

// zsh: after `TRAPINT` or `TRAPQUIT` returns non-zero the error is an
// interrupt (`ERRFLAG_INT`), which neither `eval` nor a trap ends; a trap
// it ends leaves `$?` 1 (`traperr`).
#[test]
fn an_interrupt_trap_return_passes_eval_and_traps() {
	let i = "TRAPINT(){ return 3 }; ";
	assert_eq!(
		zsh(&format!("{i}f(){{ eval 'kill -INT $$; print e:$?'; print in:$?; }}; f; print out:$?")),
		status(3)
	);
	assert_eq!(
		zsh(
			"TRAPQUIT(){ return 4 }; f(){ eval 'kill -QUIT $$; print e:$?'; print in:$?; }; f; print \
			 out:$?"
		),
		status(4)
	);
	assert_eq!(
		zsh(&format!("{i}{{ eval 'kill -INT $$'; echo in; }} always {{ echo al:$?; }}; echo after")),
		("al:3\n".into(), String::new(), 3)
	);
	assert_eq!(
		zsh(&format!("trap 'kill -INT $$; echo u:$?' USR1; {i}kill -USR1 $$; echo after:$?")),
		status(1)
	);
	assert_eq!(
		zsh(&format!("TRAPUSR1(){{ kill -INT $$; echo x; }}; {i}kill -USR1 $$; echo after:$?")),
		status(1)
	);
	assert_eq!(
		zsh(&format!(
			"trap 'kill -INT $$; echo u' USR1; {i}{{ kill -USR1 $$; echo in; }} always {{ echo \
			 al:$?; }}; echo after:$?"
		)),
		("al:1\n".into(), String::new(), 1)
	);
	assert_eq!(
		zsh(&format!(
			"trap '{{ kill -INT $$; echo u; }} always {{ echo tal:$?; }}' USR1; {i}kill -USR1 $$; \
			 echo after:$?"
		)),
		("tal:3\n".into(), String::new(), 1)
	);
	assert_eq!(
		zsh(&format!(
			"trap 'kill -INT $$; echo u' USR1; {i}f(){{ eval 'kill -USR1 $$'; echo in:$?; }}; f; \
			 echo after:$?"
		)),
		status(1)
	);
}

#[test]
fn an_error_in_an_always_list_helper_keeps_the_pending_exit() {
	assert_eq!(
		zsh(
			"exec 2>/dev/null; h() { echo H; : $((1/0)); }; g() { exit 7; }; f() { { g; } always { \
			 h; echo cleanup-tail; }; }; f"
		),
		("H\n".into(), String::new(), 7)
	);
}

#[test]
fn a_trap_error_inside_a_try_list_ends_the_list() {
	// The error stays (zsh `try_tryflag`): no other trap runs, and the
	// always-list sees it.
	assert_eq!(
		zsh(
			"trap 'echo T; : $((1/0))' USR1; { kill -USR1 $$ $$ 2>/dev/null; echo tail; } always { \
			 echo A:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo top"
		),
		out("T\nA:1\ntop\n")
	);
}

#[test]
fn an_exit_keeps_the_status_an_earlier_return_in_the_trap_set() {
	assert_eq!(
		zsh("trap 'echo T:$?; { return 4; } always { exit 7; }' USR1; f() { kill -USR1 $$ $$; }; f"),
		("T:0\nT:4\n".into(), String::new(), 7)
	);
	// A function trap's forced return with 0 forces nothing.
	assert_eq!(
		zsh(
			"TRAPUSR1() { echo T:$?; { return 0; } always { exit 7; }; }; f() { trap 'echo X' EXIT; \
			 kill -USR1 $$ $$; echo F; }; f; echo top"
		),
		("T:0\nT:0\nF\nX\n".into(), String::new(), 7)
	);
}

#[test]
fn a_later_trap_starts_without_the_pending_exits_return() {
	assert_eq!(
		zsh(
			"exec 2>/dev/null; TRAPUSR2() { echo U2; exit 7; }; n=0; trap 'echo U1; if (( ++n == 1 \
			 )); then kill -USR2 $$; else eval \": \\$((1/0))\"; echo kept:$?; fi' USR1; f() { kill \
			 -USR1 $$ $$; echo F; }; f; echo top"
		),
		("U1\nU2\nU1\nkept:1\nF\n".into(), String::new(), 7)
	);
}

#[test]
fn an_exit_in_a_function_the_shells_exit_trap_calls_returns_from_it() {
	assert_eq!(
		zsh(
			"setopt POSIX_TRAPS; h() { echo H; exit 9; echo H-tail; }; trap 'echo EXIT; h; echo \
			 X-tail' EXIT; f() { exit 7; }; f; echo top"
		),
		("EXIT\nH\nX-tail\n".into(), String::new(), 9)
	);
	assert_eq!(
		zsh("h() { echo H; exit 9; }; trap 'echo EXIT; h; echo X-tail:$?' EXIT; exit 7"),
		("EXIT\nH\nX-tail:0\n".into(), String::new(), 9)
	);
	assert_eq!(
		zsh("h() { echo H; exit 9; }; TRAPEXIT() { h; echo X-tail; }; exit 7"),
		("H\nX-tail\n".into(), String::new(), 9)
	);
	// A function's own EXIT trap is not the shell's: the exit goes on.
	assert_eq!(
		zsh("h() { echo H; exit 9; }; f() { trap 'h; echo X-tail' EXIT; echo F; }; f; echo top"),
		("F\nH\n".into(), String::new(), 9)
	);
}

/// Each row's script run by `run` gives its stdout, stderr and status.
fn check(run: fn(&str) -> (String, String, i32), rows: &[(&str, &str, &str, i32)]) {
	for &(script, stdout, stderr, status) in rows {
		assert_eq!(run(script), (stdout.into(), stderr.into(), status), "{script}");
	}
}

/// How many turns [`bounded`] gives a run ([`Rig::run_turns`]; a turn is at
/// most 20,000 ops without a fault). Each row it runs ends in its first
/// turn; a run that trap code keeps going for ever fails its row by this
/// bound, not by the test runner's time limit.
const ROW_TURNS: u64 = 16;

/// How long [`bounded`] waits for a run that ends no turn at all: at the
/// join the trap loops of two rows ran inside one step, where no turn bound
/// applies, and kept allocating. The rows end in milliseconds.
const ROW_WALL: std::time::Duration = std::time::Duration::from_secs(15);

/// [`bounded_turns`] on a thread of its own. A run not done after
/// [`ROW_WALL`] writes the test's name, the row and the bound to stderr,
/// past libtest's output capture, and ends the test binary with 101,
/// libtest's failure code: its thread cannot be stopped and would keep
/// allocating (as `vars.rs`'s `bounded` does).
fn bounded(zsh: bool, src: &str) -> (String, String, i32) {
	let owned = src.to_owned();
	let (tx, rx) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let _ = tx.send(bounded_turns(zsh, &owned));
	});
	rx.recv_timeout(ROW_WALL).unwrap_or_else(|_| {
		use std::io::Write;
		let test = std::thread::current()
			.name()
			.unwrap_or("<unnamed>")
			.to_owned();
		let _ = writeln!(
			std::io::stderr(),
			"test {test} ... FAILED: `{src}` not done after {ROW_WALL:?}: no turn ended; ending the \
			 test binary"
		);
		std::process::exit(101)
	})
}

/// `src` run as [`zsh`] (`zsh`) or [`super::run`] runs it, counted: a run
/// not done after [`ROW_TURNS`] turns, or one whose every vproc waits with
/// nothing left to wake it, gives status -1, its first KiB of output, and
/// `not done` with the reason as its stderr.
fn bounded_turns(zsh: bool, src: &str) -> (String, String, i32) {
	let init = if zsh {
		ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) }
	} else {
		skeleton_init(&[])
	};
	let mut rig = Rig::new(FakeHost::new(), init);
	let ran = rig.run_turns(Script::command(src.as_bytes().to_vec()), Fault::None, ROW_TURNS);
	let mut stdout = String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned();
	match ran {
		Ok(status) => {
			let stderr = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			(stdout, stderr, status)
		},
		Err(why) => {
			if stdout.len() > 1024 {
				let end = (0..=1024)
					.rev()
					.find(|&i| stdout.is_char_boundary(i))
					.unwrap_or(0);
				stdout.truncate(end);
				stdout.push_str("...");
			}
			(stdout, format!("not done after {ROW_TURNS} turns: {why:?}"), -1)
		},
	}
}

/// Each row's script run by [`bounded`] (`zsh`: in zsh mode) gives its
/// stdout, stderr and status. Every row runs and the failures are reported
/// together, so a row that never ends shows its `not done` stderr even after
/// an earlier row failed.
fn check_bounded(zsh: bool, rows: &[(&str, &str, &str, i32)]) {
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|&(script, stdout, stderr, status)| {
			let got = bounded(zsh, script);
			(got != (stdout.into(), stderr.into(), status))
				.then(|| format!("{script}\n  want {:?}\n  got  {got:?}", (stdout, stderr, status)))
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

// zsh `execlist` under `ERR_EXIT` (exec.c:1566-1572): `dotrap(SIGEXIT)` runs
// the `EXIT` trap in effect, none inside a trap (`intrap`) nor inside a
// function but the function's own (`starttrapscope`), then `realexit`: no
// always-list, no `zshexit` hook, and the status is `exit_val` while the shell
// exits or an `exit` is pending, else `$?`. `return` outside any function is
// `zexit` and returns 0 (builtin.c:5700).
#[test]
fn zsh_errexit_runs_the_exit_trap_in_effect_then_ends_at_once() {
	check(zsh, &[
		(
			"h() { echo H; exit 19; }; trap 'h; setopt ERREXIT; false; echo X' EXIT; exit 7",
			"H\n",
			"",
			19,
		),
		(
			"h() { echo H; exit 19; }; TRAPEXIT() { h; setopt ERREXIT; false; echo X; }; exit 7",
			"H\n",
			"",
			19,
		),
		("trap 'setopt ERREXIT; false; echo X' EXIT; exit 7", "", "", 7),
		("trap 'setopt ERREXIT; false; echo X' EXIT; true", "", "", 1),
		("trap 'setopt ERREXIT; false; echo X' EXIT; false", "", "", 1),
		(
			"h() { echo H; exit 19; }; trap 'h; setopt ERREXIT; false; echo X' EXIT; f() { exit 7; \
			 }; f",
			"H\n",
			"",
			19,
		),
		("trap 'setopt ERREXIT; false; echo X' EXIT; f() { exit 7; }; f", "", "", 7),
		("trap 'setopt ERRRETURN; false; echo X' EXIT; exit 7", "", "", 7),
		("setopt ERREXIT; f() { { exit 7; } always { false; echo A; }; }; f; echo after", "", "", 7),
		("(trap 'setopt ERREXIT; false; echo X' EXIT; exit 7); echo sub:$?", "sub:7\n", "", 0),
		(
			"(h() { echo H; exit 19; }; trap 'h; setopt ERREXIT; false; echo X' EXIT; exit 7); echo \
			 sub:$?",
			"H\nsub:19\n",
			"",
			0,
		),
		("TRAPEXIT() { setopt ERREXIT; false; echo X; }; exit 7", "", "", 7),
		("trap 'setopt ERREXIT; return 5; echo X' EXIT; exit 7", "", "", 5),
	]);
}

// zsh `realexit` after `ERR_EXIT` in a function, in a trap or at the top level.
// The function's `TRAPEXIT` runs once, and the shell's trap does not run after
// it (at the join the last row ran without end).
#[test]
fn zsh_errexit_runs_no_hook_and_in_a_function_only_its_own_exit_trap() {
	check_bounded(true, &[
		("setopt ERREXIT; zshexit() { echo HOOK; }; false; echo no", "", "", 1),
		("zshexit() { echo HOOK; }; trap 'setopt ERREXIT; false' EXIT; exit 3", "", "", 3),
		("setopt ERREXIT; zshexit() { echo HOOK:$?; }; trap 'echo X:$?' EXIT; false", "X:1\n", "", 1),
		(
			"setopt ERREXIT; trap 'echo X' EXIT; trap 'f' USR1; f() { false; }; kill -USR1 $$; echo \
			 after",
			"",
			"",
			1,
		),
		("setopt ERREXIT; f() { trap 'echo FX:$?' EXIT; g; }; g() { false; }; f", "", "", 1),
		(
			"setopt ERREXIT; f() { trap 'echo FX:$?' EXIT; false; }; trap 'echo X:$?' EXIT; f",
			"FX:1\n",
			"",
			1,
		),
		("(setopt ERREXIT; trap 'echo X:$?' EXIT; f() { false; }; f); echo sub:$?", "sub:1\n", "", 0),
		("setopt ERREXIT; f() { { false; } always { echo A; }; }; f; echo after", "", "", 1),
		("setopt ERREXIT; trap 'echo X:$?' EXIT; f() { return 3; }; f; echo after", "", "", 3),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; f() { return 3; echo no; }; g() { f; echo g; }; g",
			"",
			"",
			3,
		),
		("setopt ERREXIT; f() { trap 'echo FX:$?' EXIT; return 3; }; f", "FX:3\n", "", 3),
		("setopt ERREXIT; trap 'echo X:$?' EXIT; () { false; }; echo after", "", "", 1),
		("setopt ERREXIT; zshexit() { echo HOOK; }; f() { false; }; f", "", "", 1),
		("setopt ERREXIT; trap 'echo X:$?; exit 9' EXIT; false", "X:1\n", "", 9),
		("setopt ERREXIT; trap 'echo X:$?' EXIT; f() { (exit 3); }; f", "", "", 3),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; f() { false; }; if true; then f; fi; echo after",
			"",
			"",
			1,
		),
		("setopt errexit; f(){ TRAPEXIT(){ print F:$?; }; false; }; f", "F:1\n", "", 1),
		(
			"setopt errexit; trap 'print X:$?' EXIT; f(){ TRAPEXIT(){ print F:$?; }; false; }; f",
			"F:1\n",
			"",
			1,
		),
	]);
}

// zsh: an `exit` in a function the `EXIT` trap `ERR_EXIT` ran calls is pending
// there and the trap goes on (`in_exit_trap`); an `exit` in that trap itself,
// inside a function, forces the trap's return and `realexit` follows; it
// then runs no hook. `return` outside any function is `zexit`.
#[test]
fn zsh_errexit_in_the_exit_trap_and_a_top_level_return() {
	check(zsh, &[
		(
			"zshexit() { echo HOOK:$?; }; setopt ERREXIT; h() { echo H; exit 9; }; trap 'echo X:$?; \
			 h; echo X2:$?' EXIT; false; echo no",
			"X:1\nH\nX2:0\n",
			"",
			9,
		),
		(
			"setopt ERREXIT; h() { echo H; exit 9; }; trap 'echo X:$?; h; echo X2:$?' EXIT; false; \
			 echo no",
			"X:1\nH\nX2:0\n",
			"",
			9,
		),
		(
			"zshexit() { echo HOOK:$?; }; setopt ERREXIT; trap 'echo X:$?; exit 9' EXIT; false",
			"X:1\nHOOK:9\n",
			"",
			9,
		),
		(
			"zshexit() { echo HOOK:$?; }; setopt ERREXIT; f() { trap 'echo FX:$?; exit 9' EXIT; \
			 false; }; f; echo no",
			"FX:1\n",
			"",
			9,
		),
		("setopt ERREXIT; trap 'echo X:$?' EXIT; return 3; echo no", "X:3\n", "", 3),
		("setopt ERREXIT; TRAPZERR() { echo Z; }; return 3; echo no", "", "", 3),
		("zshexit() { echo HOOK:$?; }; setopt ERREXIT; return 3; echo no", "HOOK:3\n", "", 3),
		(
			"setopt ERREXIT; f() { trap 'echo FX:$?; exit 9; echo no' EXIT; false; }; f; echo no",
			"FX:1\n",
			"",
			9,
		),
		(
			"setopt ERREXIT; g() { exit 9; }; f() { trap 'echo FX:$?; g; echo FX2' EXIT; false; }; \
			 f; echo no",
			"FX:1\nFX2\n",
			"",
			9,
		),
		(
			"setopt ERREXIT; f() { trap 'echo FX:$?; { exit 9; } always { echo AL; }' EXIT; false; \
			 }; f; echo no",
			"FX:1\nAL\n",
			"",
			9,
		),
		("trap 'return 5; echo X' EXIT; exit 7", "", "", 5),
	]);
}

// zsh `execlist` after `dotrap(SIGZERR)`: `$?` is what `dotrapargs` left, -2
// after an `exit` a list trap ran in a function (`TRAP_STATE_FORCE_RETURN`),
// and a function trap's forced return sets `errflag`, which keeps the `EXIT`
// trap away; at depth 0 an `exit` in the trap function is `zexit`
// (`doshfunc`). The options the trap left decide before the forced return
// goes on: `ERR_EXIT` runs the `EXIT` trap in effect, then `realexit`; else
// the function returns and the shell exits (`exit_pending`).
#[test]
fn zsh_errexit_after_zerr_takes_the_status_the_trap_left() {
	check(zsh, &[
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; TRAPZERR() { echo Z; exit 7; }; f() { { false; } \
			 always { echo A:$TRY_BLOCK_ERROR; }; }; f",
			"Z\n",
			"",
			7,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; trap 'echo Z; exit 7' ZERR; f() { { false; } \
			 always { echo A:$TRY_BLOCK_ERROR; }; }; f",
			"Z\n",
			"",
			7,
		),
		("setopt ERREXIT; trap 'echo X:$?' EXIT; f() { false; }; f; echo after", "", "", 1),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; f() { { false; } always { echo A; }; }; f",
			"",
			"",
			1,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; trap 'echo Z' ZERR; f() { false; }; f",
			"Z\n",
			"",
			1,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; TRAPZERR() { echo Z; exit 7; }; false",
			"Z\nX:7\n",
			"",
			7,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; trap 'echo Z; exit 7' ZERR; false",
			"Z\nX:7\n",
			"",
			7,
		),
		(
			"trap 'echo X:$?' EXIT; trap 'echo Z; exit 7' ZERR; f() { false; echo f-after; }; f; \
			 echo after:$?",
			"Z\nX:7\n",
			"",
			7,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; TRAPZERR() { echo Z; return 3; }; f() { false; \
			 echo f; }; f",
			"Z\n",
			"",
			3,
		),
		("setopt ERREXIT; f() { trap 'echo FX:$?' EXIT; false; }; f", "FX:1\n", "", 1),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; TRAPZERR() { echo Z; exit 7; }; f() { false; \
			 echo f; }; f",
			"Z\n",
			"",
			7,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; trap 'echo Z; exit 7' ZERR; f() { false; echo f; \
			 }; f",
			"Z\n",
			"",
			7,
		),
		(
			"setopt ERREXIT; f() { trap 'echo FX:$?' EXIT; trap 'echo Z; exit 7' ZERR; { false; } \
			 always { echo A; }; }; f",
			"Z\nFX:-2\n",
			"",
			7,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; TRAPZERR() { echo Z; exit 7; }; { false; } \
			 always { echo A; }",
			"Z\nX:7\n",
			"",
			7,
		),
		(
			"setopt ERREXIT; trap 'echo X:$?' EXIT; trap 'echo Z; exit 7' ZERR; { false; } always { \
			 echo A; }",
			"Z\nX:7\n",
			"",
			7,
		),
		(
			"trap 'print X' EXIT; trap 'print Z; exit 7' ZERR; f() { false; print f2; }; f; print no2",
			"Z\nX\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print Z; exit 7' ZERR; f() { trap 'print FX' EXIT; false; print \
			 f2; }; f; print no2",
			"Z\nFX\n",
			"",
			7,
		),
		(
			"setopt errreturn; trap 'print Z; exit 7' ZERR; f() { false; print f2; }; f; print no2",
			"Z\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'print Z; unsetopt errexit; exit 7' ZERR; f() \
			 { false; print f2; }; f; print no2",
			"Z\nX\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print Z:$?; exit 7' ZERR; f() { trap 'print FX:$?' EXIT; false; \
			 }; f",
			"Z:1\nFX:-2\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print X' EXIT; trap 'print Z; exit 7' ZERR; f() { false; print \
			 no; }; f; print no2",
			"Z\n",
			"",
			7,
		),
		// zsh 5.9 runs the ZERR trap once more for the always-list's status
		// (`Z\nA:-2\nZ\nX:7\n`); that second run is not in this change.
		(
			"trap 'print X:$?' EXIT; trap 'print Z; exit 7' ZERR; f() { { false; print f2; } always \
			 { print A:$?; }; print f3; }; f; print no2",
			"Z\nA:-2\nX:7\n",
			"",
			7,
		),
	]);
}

// zsh: an error in the ZERR action under `ERR_EXIT` stays set (no `EXIT` trap)
// and the shell ends with 1; one in the `EXIT` trap `ERR_EXIT` ran ends it with
// `realexit`.
#[test]
fn zsh_errexit_after_an_error_in_the_trap() {
	check(zsh, &[
		(
			"exec 2>/dev/null; setopt ERREXIT; trap 'echo X; : $((1/0)); echo Y' EXIT; false; echo no",
			"X\n",
			"",
			1,
		),
		(
			"exec 2>/dev/null; setopt ERREXIT; trap 'echo Z; : $((1/0)); echo Z2' ZERR; false; echo \
			 no",
			"Z\n",
			"",
			1,
		),
		(
			"exec 2>/dev/null; setopt ERREXIT; trap 'echo X:$?' EXIT; trap 'echo Z; : $((1/0))' \
			 ZERR; false; echo no",
			"Z\n",
			"",
			1,
		),
		(
			"exec 2>/dev/null; setopt ERREXIT; f() { trap 'echo FX:$?; : $((1/0)); echo FY' EXIT; \
			 false; }; f; echo no",
			"FX:1\n",
			"",
			1,
		),
		(
			"exec 2>/dev/null; (setopt ERREXIT; trap 'echo X; : $((1/0)); echo Y' EXIT; false; echo \
			 no); echo sub:$?",
			"X\nsub:1\n",
			"",
			0,
		),
	]);
}

// zsh `zexit`: an error in the shell's own `EXIT` trap leaves `$?` 1 for the
// hooks (`traperr`), and the shell leaves with `exit_val`.
#[test]
fn zsh_an_error_in_the_exit_trap_keeps_the_exit_status() {
	check(zsh, &[
		(
			"exec 2>/dev/null; h() { echo H; : $((1/0)); }; trap 'echo X; h; echo X-tail' EXIT; f() \
			 { exit 7; }; f",
			"X\nH\n",
			"",
			7,
		),
		(
			"exec 2>/dev/null; h() { echo H; : $((1/0)); }; trap 'echo X; h; echo X-tail' EXIT; exit \
			 7",
			"X\nH\n",
			"",
			7,
		),
		(
			"exec 2>/dev/null; trap 'echo X; : $((1/0)); echo X-tail' EXIT; f() { exit 7; }; f",
			"X\n",
			"",
			7,
		),
		("exec 2>/dev/null; trap 'echo X; : $((1/0)); echo X-tail' EXIT; exit 7", "X\n", "", 7),
		("exec 2>/dev/null; trap 'echo X; : $((1/0)); echo X-tail' EXIT; true", "X\n", "", 1),
		("exec 2>/dev/null; trap 'echo X; : $((1/0)); echo X-tail' EXIT; false", "X\n", "", 1),
		(
			"exec 2>/dev/null; TRAPEXIT() { echo X; : $((1/0)); echo X-tail; }; f() { exit 7; }; f",
			"X\n",
			"",
			7,
		),
		(
			"exec 2>/dev/null; (h() { echo H; : $((1/0)); }; trap 'echo X; h; echo X-tail' EXIT; f() \
			 { exit 7; }; f); echo sub:$?",
			"X\nH\nsub:7\n",
			"",
			0,
		),
	]);
}

// zsh `zexit` sets `lastval` to `exit_val` before the `EXIT` trap; an `exit` in
// the trap changes `exit_val` only, and the trap puts `$?` back (`dotrapargs`):
// the `zshexit` hooks see it, and the shell leaves with `exit_val`.
#[test]
fn zsh_hooks_see_the_status_the_exit_trap_put_back() {
	check(zsh, &[
		(
			"zshexit() { echo HOOK:$?; }; exec 2>/dev/null; trap 'echo X; : $((1/0))' EXIT; exit 7",
			"X\nHOOK:1\n",
			"",
			7,
		),
		(
			"zshexit() { echo HOOK:$?; }; trap 'echo X:$?; exit 9' EXIT; exit 3",
			"X:3\nHOOK:3\n",
			"",
			9,
		),
	]);
}

// The same in a subshell, and after an `exit` in a function the trap calls.
#[test]
fn zsh_hooks_after_the_exit_trap_in_a_subshell_and_after_a_function_exit() {
	check(zsh, &[
		(
			"(zshexit() { echo HOOK:$?; }; trap 'echo X:$?; exit 9' EXIT; exit 3); echo sub:$?",
			"X:3\nHOOK:3\nsub:9\n",
			"",
			0,
		),
		(
			"(zshexit() { echo HOOK:$?; }; h() { exit 19; }; trap 'h; echo X:$?' EXIT; exit 7); echo \
			 sub:$?",
			"X:0\nHOOK:7\nsub:19\n",
			"",
			0,
		),
		(
			"(zshexit() { echo HOOK:$?; }; exec 2>/dev/null; trap 'echo X; : $((1/0))' EXIT; exit \
			 7); echo sub:$?",
			"X\nHOOK:1\nsub:7\n",
			"",
			0,
		),
		(
			"zshexit() { echo HOOK:$?; }; h() { exit 19; }; trap 'h; echo X:$?' EXIT; exit 7",
			"X:0\nHOOK:7\n",
			"",
			19,
		),
	]);
}

// zsh `bin_break`: the `exit` builtin in a function returns 0, so `$?` is 0 in
// the always-lists and `EXIT` traps that run while the functions return
// (`exit_pending`).
#[test]
fn zsh_status_is_0_after_exit_in_a_function() {
	check(zsh, &[
		("f() { { exit 7; } always { echo A:$?; }; }; f", "A:0\n", "", 7),
		("f() { trap 'echo L:$?' EXIT; exit 7; }; f", "L:0\n", "", 7),
		("f() { exit 7; }; g() { trap 'echo G:$?' EXIT; f; echo no; }; g", "G:0\n", "", 7),
		(
			"setopt ERREXIT; g() { trap 'echo G:$?' EXIT; { exit 7; } always { false; echo A; }; }; g",
			"G:1\n",
			"",
			7,
		),
	]);
}

// zsh `doshfunc` and `exectry` pass a pending `exit` on with `retflag` and
// leave `lastval`: `$?` is the status the command before left (`eval`'s, the
// try-list's).
#[test]
fn zsh_a_pending_exit_passed_on_keeps_the_status() {
	check(zsh, &[
		("h() { echo H; exit 19; }; trap 'h; echo X:$?' EXIT; exit 7", "H\nX:0\n", "", 19),
		(
			"TRAPUSR2(){ exit 7; }; f(){ trap 'echo L:$?' EXIT; { eval 'kill -USR2 $$'; } always { \
			 :; }; }; f",
			"L:1\n",
			"",
			7,
		),
		(
			"TRAPUSR2() { echo U2; exit 7; }; g() { trap 'echo GX:$?' EXIT; { eval 'kill -USR2 $$'; \
			 echo g-try-tail; } always { echo GA:$TRY_BLOCK_ERROR; }; }; f() { { g; echo f-try-tail; \
			 } always { echo FA:$TRY_BLOCK_ERROR; }; }; f; echo top",
			"U2\nGA:0\nGX:1\nFA:0\n",
			"",
			7,
		),
		(
			"TRAPUSR2() { echo U2; exit 7; }; g() { trap 'echo GX:$?' EXIT; { if eval 'kill -USR2 \
			 $$'; then echo yes; else echo no; fi; echo g-try-tail; } always { echo \
			 GA:$TRY_BLOCK_ERROR; }; }; f() { { g; echo f-try-tail; } always { echo \
			 FA:$TRY_BLOCK_ERROR; }; }; f; echo top",
			"U2\nGA:0\nGX:1\nFA:0\n",
			"",
			7,
		),
		(
			"trap 'echo GLOBAL' EXIT; TRAPUSR2() { echo INNER; exit 7; }; f() { trap 'echo X:$?' \
			 EXIT; { eval 'echo EVAL; kill -USR2 $$; echo eval-tail'; echo f-try-tail; } always { \
			 echo A:$?:$TRY_BLOCK_ERROR; }; echo f-tail; }; f; echo top",
			"EVAL\nINNER\nA:1:0\nX:1\nGLOBAL\n",
			"",
			7,
		),
		(
			"TRAPUSR2(){ exit 7; }; f(){ trap 'echo L:$?' EXIT; eval 'kill -USR2 $$'; echo f-tail; \
			 }; f",
			"L:1\n",
			"",
			7,
		),
		(
			"TRAPUSR2(){ exit 7; }; f(){ trap 'echo L:$?' EXIT; { eval 'kill -USR2 $$'; } always { \
			 echo A:$?; }; }; f",
			"A:1\nL:1\n",
			"",
			7,
		),
		(
			"TRAPUSR2(){ exit 7; }; f(){ trap 'echo L:$?' EXIT; { kill -USR2 $$; } always { :; }; }; \
			 f",
			"",
			"",
			7,
		),
		("f(){ trap 'echo L:$?' EXIT; { exit 7; } always { :; }; }; f", "L:0\n", "", 7),
		("f(){ trap 'echo L:$?' EXIT; { exit 7; } always { (exit 3); }; }; f", "L:0\n", "", 7),
		(
			"g(){ exit 7; }; f(){ trap 'echo L:$?' EXIT; { eval g; } always { :; }; }; f",
			"L:0\n",
			"",
			7,
		),
		(
			"TRAPUSR2(){ exit 7; }; f(){ trap 'echo L:$?' EXIT; { eval 'kill -USR2 $$'; } always { \
			 (exit 4); }; }; f",
			"L:1\n",
			"",
			7,
		),
	]);
}

// zsh: while the shell's `EXIT` trap runs, an `exit` in an anonymous function
// it calls notes the new status and returns from that function; the trap goes
// on.
#[test]
fn zsh_an_anonymous_function_exit_in_the_exit_trap_returns_from_it() {
	check(zsh, &[
		("trap '() { echo H; exit 19; }; echo X:$?' EXIT; exit 7", "H\nX:0\n", "", 19),
		(
			"(trap '() { echo H; exit 19; }; echo X:$?' EXIT; exit 7); echo sub:$?",
			"H\nX:0\nsub:19\n",
			"",
			0,
		),
		("trap 'h() { echo H; exit 19; }; h; echo X:$?' EXIT; exit 7", "H\nX:0\n", "", 19),
		("trap '() { echo H; exit 19; }; echo X:$?' EXIT; f() { exit 7; }; f", "H\nX:0\n", "", 19),
		("trap '() { echo H; exit 19; echo H2; }; echo X:$?' EXIT; true", "H\nX:0\n", "", 19),
		("f() { () { echo A; exit 5; }; echo f:$?; }; f; echo after:$?", "A\n", "", 5),
	]);
}

// zsh `bin_trap` sets `ZSIG_ALIAS` for a signal named by another name (`CLD`,
// `IO`, `ERR`), and `getsigname` lists the trap under it.
#[test]
fn zsh_lists_a_trap_under_the_name_it_was_set_with() {
	check(zsh, &[
		("trap 'echo c' CLD; trap", "trap -- 'echo c' CLD\n", "", 0),
		("trap 'echo c' CHLD; trap", "trap -- 'echo c' CHLD\n", "", 0),
		("trap 'echo c' SIGCLD; trap", "trap -- 'echo c' CLD\n", "", 0),
		("trap 'echo c' 17; trap", "trap -- 'echo c' CHLD\n", "", 0),
		("trap 'echo c' CLD; trap 'echo d' CHLD; trap", "trap -- 'echo d' CHLD\n", "", 0),
		("trap 'echo c' CHLD; trap 'echo d' CLD; trap", "trap -- 'echo d' CLD\n", "", 0),
		("trap 'echo e' ERR; trap", "trap -- 'echo e' ERR\n", "", 0),
		("trap 'echo e' ZERR; trap", "trap -- 'echo e' ZERR\n", "", 0),
		("trap 'echo p' IO; trap", "trap -- 'echo p' IO\n", "", 0),
		("trap 'echo p' POLL; trap", "trap -- 'echo p' POLL\n", "", 0),
		(
			"f() { trap 'echo c' CLD; trap; }; f; trap",
			"trap -- 'echo c' CLD\ntrap -- 'echo c' CLD\n",
			"",
			0,
		),
		(
			"trap 'echo c' CLD; f() { trap 'echo d' USR1; trap; }; f; trap",
			"trap -- 'echo d' USR1\ntrap -- 'echo c' CLD\ntrap -- 'echo d' USR1\ntrap -- 'echo c' \
			 CLD\n",
			"",
			0,
		),
		("trap 'echo c' CLD; trap -p CLD; trap -p CHLD", "", "", 0),
		("trap 'echo c' CLD; trap - CLD; trap; echo end", "end\n", "", 0),
		("trap 'echo e' ERR; false; trap - ZERR; trap; echo end", "e\nend\n", "", 0),
		("TRAPCLD() { echo c; }; trap", "TRAPCLD () {\n\techo c\n}\n", "", 0),
		("trap 'echo c' CLD; (trap); trap", "trap -- 'echo c' CLD\n", "", 0),
		(
			"setopt localtraps; f() { trap 'echo d' CLD; }; trap 'echo c' CHLD; f; trap",
			"trap -- 'echo c' CHLD\n",
			"",
			0,
		),
	]);
}

// bash 5.3.0 `run_pending_traps`: the signals owed run in signal-number order,
// each trap to its end; a `WINCH` its own trap holds is lost when the trap
// ends, and stays owed past an `exit` (it runs before the `EXIT` trap's
// commands), where an `exit` ends the shell with nothing owed run
// (`run_exit_trap` catches it); `wait` returns 128+N at once while a trap is
// owed (wait.def), and reaps no child. The children are subshells: the
// testkit host spawns no program. The runs are bounded: at the join the
// WINCH an exiting trap held ran again after each `exit`, without end.
#[test]
fn bash_runs_the_owed_traps_in_signal_order_each_to_its_end() {
	check_bounded(false, &[
		(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; kill -USR2 $$; kill -USR1 $$; kill \
			 -WINCH $$; fi; echo W-end' WINCH; trap 'echo U1' USR1; trap 'echo U2' USR2; kill -WINCH \
			 $$; echo after",
			"W\nW-end\nU1\nU2\nafter\n",
			"",
			0,
		),
		(
			"trap 'echo W:$n; ((n++ < 3)) && kill -WINCH $$; exit 7' WINCH; trap 'echo X:$?' EXIT; \
			 kill -WINCH $$; echo after",
			"W:\nW:1\n",
			"",
			7,
		),
		(
			"trap 'echo W; kill -WINCH $$; exit 7' WINCH; trap 'echo X:$?' EXIT; kill -WINCH $$; \
			 echo after",
			"W\nW\n",
			"",
			7,
		),
		(
			"trap 'echo W; if ((n++==0)); then kill -WINCH $$; exit 7; fi' WINCH; trap 'echo X:$?' \
			 EXIT; kill -WINCH $$; echo after",
			"W\nW\nX:7\n",
			"",
			7,
		),
		(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; (:) & wait; fi; echo W-end' WINCH; \
			 trap 'echo C' CHLD; kill -WINCH $$; echo after",
			"W\nW-end\nafter\n",
			"",
			0,
		),
		(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; (:) & wait; echo wait:$?; fi; echo \
			 Wend' WINCH; kill -WINCH $$; echo after",
			"W\nwait:156\nWend\nafter\n",
			"",
			0,
		),
		(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; (:) & (:); echo s:$?; fi; echo Wend' \
			 WINCH; trap 'echo C' CHLD; kill -WINCH $$; echo after",
			"W\ns:0\nWend\nC\nC\nafter\n",
			"",
			0,
		),
		(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; (:) & wait $!; echo wait:$?; fi; echo \
			 Wend' WINCH; kill -WINCH $$; echo after",
			"W\nwait:156\nWend\nafter\n",
			"",
			0,
		),
		(
			"trap 'echo W; if ((k++==0)); then kill -USR2 $$; kill -USR1 $$; echo mid; fi; echo \
			 Wend' WINCH; trap 'echo U1' USR1; trap 'echo U2' USR2; kill -WINCH $$; echo after",
			"W\nU2\nU1\nmid\nWend\nafter\n",
			"",
			0,
		),
		(
			"trap 'echo W; if ((k++==0)); then kill -WINCH $$; kill -USR1 $$; return 3 2>/dev/null; \
			 exit 5; fi; echo Wend' WINCH; trap 'echo U' USR1; trap 'echo X:$?' EXIT; kill -WINCH \
			 $$; echo after",
			"W\nU\nW\nWend\nX:5\n",
			"",
			5,
		),
	]);
}

// zsh `bin_trap`: the parser's warnings come before the parse error, as for
// any zsh parse error (`defining function based on alias`).
#[test]
fn trap_prints_the_parsers_warnings_before_its_parse_error() {
	assert_eq!(
		zsh("alias xx=echo; trap 'xx() { echo old; }' USR1; echo set:$?; trap"),
		(
			"set:1\n".into(),
			"zsh:1: defining function based on alias `xx'\nzsh:1: parse error near `()'\nzsh:trap:1: \
			 couldn't parse trap command\n"
				.into(),
			0
		)
	);
}

// bash 5.3.0: a syntax error in a trap's text ends that text; the trap then
// ends as at the end of its text (`run_pending_traps`, `run_exit_trap` put
// `$?` back). The message prefix is not checked here.
#[test]
fn bash_a_syntax_error_in_a_trap_ends_its_text_and_puts_the_status_back() {
	let rows: [(&str, &str, i32); 4] = [
		("trap 'echo )' USR1; echo set:$?; kill -USR1 $$; echo after:$?", "set:0\nafter:0\n", 0),
		("trap 'echo )' USR1; false; kill -USR1 $$; echo after:$?", "after:0\n", 0),
		(
			"trap $'echo a\\necho )\\necho b' USR1; (exit 3); kill -USR1 $$; echo after:$?",
			"a\nafter:0\n",
			0,
		),
		("trap 'echo )' EXIT; (exit 4)", "", 4),
	];
	for (script, stdout, status) in rows {
		let (out, err, st) = super::run(script);
		assert_eq!((out.as_str(), st), (stdout, status), "{script}");
		assert!(err.contains("syntax error near unexpected token"), "{script}: {err}");
	}
}

// zsh `bin_kill` queues each signal it sends the shell; at its end
// `run_queued_signals` hands every one to `dotrap`, which takes the trap
// program before any trap runs. So the traps run once per operand, one after
// another, whatever else they change, until a trap (any: that signal's,
// another's, a function's under `localtraps`) sets or removes that signal's
// trap: `removetrap` frees the program the signals still held took, and they
// run nothing (the same output in 10 of 10 zsh 5.9 runs). The next `kill` takes
// the new trap. 126 and 127 operands run as many traps.
#[test]
fn zsh_kill_runs_held_traps_once_each_until_one_changes_the_signals_trap() {
	check(zsh, &[
		(
			"trap 'echo T; trap \"echo R\" USR1' USR1; kill -USR1 $$ $$; echo first:$?; kill -USR1 \
			 $$; echo second:$?",
			"T\nfirst:0\nR\nsecond:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; trap \"echo T; :\" USR1' USR1; kill -USR1 $$ $$; echo first:$?",
			"T\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; trap \"echo V\" USR2; echo T2' USR1; kill -USR1 $$ $$; echo first:$?",
			"T\nT2\nT\nT2\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; trap - USR2; echo T2' USR1; kill -USR1 $$ $$; echo first:$?",
			"T\nT2\nT\nT2\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; trap \"echo R\" USR1; echo T2' USR1; kill -USR1 $$ $$ $$; echo first:$?; \
			 kill -USR1 $$; echo second:$?",
			"T\nT2\nfirst:0\nR\nsecond:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; trap \"echo V\" USR2; echo T2' USR1; kill -USR1 $$ $$ $$; echo first:$?",
			"T\nT2\nT\nT2\nT\nT2\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$n; ((n++)); trap \"echo V\" USR2; echo T2:$n' USR1; kill -USR1 $$ $$; \
			 echo first:$?",
			"T:\nT2:1\nT:1\nT2:2\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; unset x; echo T2' USR1; kill -USR1 $$ $$; echo first:$?",
			"T\nT2\nT\nT2\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; kill -USR2 $$; echo T2' USR1; trap 'echo U; trap \"echo R\" USR1' USR2; \
			 kill -USR1 $$ $$; echo first:$?; kill -USR1 $$; echo second:$?",
			"T\nU\nT2\nfirst:0\nR\nsecond:0\n",
			"",
			0,
		),
		(
			"f() { setopt localtraps; trap 'echo L' USR1; }; trap 'echo T; f; echo T2' USR1; kill \
			 -USR1 $$ $$; echo first:$?; kill -USR1 $$; echo second:$?",
			"T\nT2\nfirst:0\nT\nT2\nsecond:0\n",
			"",
			0,
		),
		(
			"t='echo T; trap \"$t\" USR1'; trap \"$t\" USR1; kill -USR1 $$ $$; echo first:$?",
			"T\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$((++n)); ((n==2)) && trap \"echo R\" USR1' USR1; kill -USR1 $$ $$ $$; \
			 echo first:$?",
			"T:1\nT:2\nfirst:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; trap \"\" USR1' USR1; kill -USR1 $$ $$; echo first:$?; kill -USR1 $$; \
			 echo second:$?",
			"T\nfirst:0\nsecond:0\n",
			"",
			0,
		),
		("TRAPUSR1() { echo F; }; kill -USR1 $$ $$; echo first:$?", "F\nF\nfirst:0\n", "", 0),
		(
			"trap 'echo T; trap \"echo R\" USR1' USR1; kill -USR1 $$ $$; kill -USR1 $$ $$; echo \
			 first:$?",
			"T\nR\nR\nfirst:0\n",
			"",
			0,
		),
		(
			"pids=(); repeat 127 pids+=($$); trap '((n++))' USR1; kill -USR1 $pids; echo $n:$?",
			"127:0\n",
			"",
			0,
		),
		(
			"pids=(); repeat 126 pids+=($$); trap '((n++))' USR1; kill -USR1 $pids; echo $n:$?",
			"126:0\n",
			"",
			0,
		),
	]);
}

// zsh `execlist` runs a failed command's ZERR trap first and reads `ERR_EXIT`
// and `ERR_RETURN` after it (exec.c 1553-1578): `unsetopt errexit` in the trap
// keeps the shell, `setopt errexit` there ends it, and `ERR_RETURN` returns
// from the function. Under `ERR_EXIT` the `EXIT` trap in effect runs
// (inside a function only the function's own), then `realexit` leaves with
// `exit_val` while an `exit` is pending, else with the `$?` the trap left: a
// forced `return N` there gives N. An `exit` in that trap is `zexit`, which
// runs the `zshexit` hooks.
#[test]
fn zsh_errexit_reads_the_options_the_zerr_trap_left_and_the_exit_trap_status() {
	check(zsh, &[
		(
			"setopt errexit; f() { trap 'print local:$?' EXIT; { exit 7 } always { false }; }; f",
			"local:1\n",
			"",
			7,
		),
		(
			"setopt errexit; trap 'print X:$?' EXIT; f() { { exit 7 } always { false }; }; f",
			"",
			"",
			7,
		),
		(
			"setopt errexit; f() { trap 'print local:$?' EXIT; { exit 7 } always { false }; print \
			 after; }; f; print top",
			"local:1\n",
			"",
			7,
		),
		(
			"setopt errexit; TRAPEXIT() { unsetopt errexit; print trap; return 7; }; false",
			"trap\n",
			"",
			7,
		),
		("setopt errexit; trap 'print trap; return 7' EXIT; false", "trap\n", "", 7),
		("setopt errexit; TRAPEXIT() { print trap; false; }; false", "trap\n", "", 1),
		("setopt errexit; TRAPEXIT() { print trap; return 0; }; false", "trap\n", "", 1),
		(
			"setopt errexit; TRAPEXIT() { print trap:$?; : $((1/0)); }; false",
			"trap:1\n",
			"TRAPEXIT: division by zero\n",
			1,
		),
		(
			"setopt errexit; f() { TRAPEXIT() { print ftrap; return 9; }; false; }; f",
			"ftrap\n",
			"",
			9,
		),
		(
			"setopt errexit; zshexit() { print hook:$?; }; trap 'print trap:$?; exit 5' EXIT; false",
			"trap:1\nhook:5\n",
			"",
			5,
		),
		(
			"setopt errexit; trap 'unsetopt errexit; print err' ZERR; trap 'print exit' EXIT; false; \
			 print next",
			"err\nnext\nexit\n",
			"",
			0,
		),
		(
			"setopt errexit; TRAPZERR() { unsetopt errexit; print err; }; trap 'print exit' EXIT; \
			 false; print next",
			"err\nnext\nexit\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print err; return 0' ZERR; trap 'print exit' EXIT; false; print \
			 next",
			"err\nexit\n",
			"",
			0,
		),
		(
			"setopt errexit; f() { trap 'unsetopt errexit; print err' ZERR; false; print fnext; }; \
			 f; print next:$?",
			"err\nfnext\nnext:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f() { trap 'unsetopt errreturn; print err' ZERR; false; print fnext; \
			 }; f; print next:$?",
			"err\nfnext\nnext:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'setopt localoptions; unsetopt errexit; print err' ZERR; false; \
			 print next",
			"err\nnext\n",
			"",
			0,
		),
		(
			"setopt errreturn; f() { trap 'print err' ZERR; false; print fnext; }; f; print next:$?",
			"err\nnext:1\n",
			"",
			0,
		),
		(
			"trap 'setopt errexit; print err' ZERR; trap 'print exit' EXIT; false; print next",
			"err\nexit\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'unsetopt errexit; setopt errreturn; print err' ZERR; f() { false; \
			 print fnext; }; f; print next:$?",
			"err\nnext:1\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'unsetopt errexit; print err; : $((1/0)); print err2' ZERR; false; \
			 print next",
			"err\nnext\n",
			"zsh:1: division by zero\n",
			0,
		),
	]);
}

// zsh `execlist` counts `return N` (N != 0) as a failed command: the ZERR
// trap runs inside the function (its locals, `$funcstack`), then `ERR_EXIT`
// with the options the trap left; else the return goes on, the function's
// `EXIT` trap and always-list run, and the call runs no check of its own
// (`donetrap`). `return 0` runs no trap.
#[test]
fn zsh_return_n_runs_the_zerr_trap_in_the_function() {
	check(zsh, &[
		(
			"trap 'print zerr; unsetopt errexit' ZERR; setopt errexit; f() { return 3; }; f; print \
			 end:$?",
			"zerr\nend:3\n",
			"",
			0,
		),
		(
			"trap 'print zerr:$?; unsetopt errexit' ZERR; setopt errexit; f() { return 3; }; g() { \
			 f; print g:$?; }; g; print end:$?",
			"zerr:3\ng:3\nend:0\n",
			"",
			0,
		),
		(
			"trap 'print zerr; unsetopt errexit' ZERR; setopt errexit; f() { return 0; }; f; print \
			 end:$?",
			"end:0\n",
			"",
			0,
		),
		("trap 'print zerr' ZERR; f() { return 0; }; f; print end:$?", "end:0\n", "", 0),
		(
			"setopt errexit; trap 'print zerr' ZERR; f() { return 0; print no; }; f; print end:$?",
			"end:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit' ZERR; f() { return 3; }; f; print \
			 end:$?",
			"zerr\nend:3\n",
			"",
			0,
		),
		("trap 'print zerr; setopt errexit' ZERR; f() { return 3; }; f; print end", "zerr\n", "", 3),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit' ZERR; f() { trap 'print fexit:$?' \
			 EXIT; return 3; }; f; print end:$?",
			"zerr\nfexit:3\nzerr\nend:3\n",
			"",
			0,
		),
		(
			"trap 'print zerr; return 5' ZERR; f() { return 3; }; f; print end:$?",
			"zerr\nend:5\n",
			"",
			0,
		),
		(
			"setopt errexit; TRAPZERR() { print zerr; unsetopt errexit; }; f() { return 3; print no; \
			 }; f; print end:$?",
			"zerr\nend:3\n",
			"",
			0,
		),
		(
			"n=0; f() { return $((n++ + 3)); }; setopt errexit; trap 'print zerr:$n; unsetopt \
			 errexit' ZERR; f; print end:$?:$n",
			"zerr:1\nend:3:1\n",
			"",
			0,
		),
		(
			"trap 'print zerr:${funcstack[1]}' ZERR; f() { return 3; }; f; print end:$?",
			"zerr:f\nend:3\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; f() { local x=1; return 3; }; trap 'print zerr:${x-unset}' \
			 ZERR; f; print end:$?",
			"zerr:1\nend:3\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; f() { return 3; }; f; print end:$?",
			"zerr\nend:3\n",
			"",
			0,
		),
		(
			"trap 'print zerr:$?' ZERR; f() { { return 3 } always { print al } }; f; print end:$?",
			"zerr:3\nal\nzerr:3\nend:3\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit; setopt errreturn' ZERR; f() { \
			 return 3; }; g() { f; print gafter; }; g; print end:$?",
			"zerr\ngafter\nend:0\n",
			"",
			0,
		),
		("trap 'print zerr:$?' ZERR; f() { return 3; }; f; print end:$?", "zerr:3\nend:3\n", "", 0),
		(
			"setopt errreturn; trap 'print zerr' ZERR; f() { return 3; }; g() { f; print gafter; }; \
			 g; print end:$?",
			"zerr\ngafter\nend:0\n",
			"",
			0,
		),
		("setopt errexit; trap 'print zerr:$?' ZERR; f() { return 3; }; f", "zerr:3\n", "", 3),
		(
			"trap 'print zerr' ZERR; f() { return 3; }; if f; then :; fi; print end:$?",
			"end:0\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; f() { return 3; }; f; f; print end:$?",
			"zerr\nzerr\nend:3\n",
			"",
			0,
		),
		(
			"TRAPZERR() { print zerr:$?; }; f() { return 3; print no; }; f; print end:$?",
			"zerr:3\nend:3\n",
			"",
			0,
		),
		(
			"TRAPZERR() { print zerr:$?; return 5; }; f() { return 3; print no; }; f; print end:$?",
			"zerr:3\n",
			"",
			5,
		),
	]);
}

// zsh has one `donetrap` (exec.c 1299): set once the ZERR trap ran (an empty
// one, `trap '' ZERR`, counts), cleared as each command starts at any depth
// (a function's `EXIT` trap too). A command that finds it set runs no check:
// no ZERR trap, no `ERR_EXIT`, no `ERR_RETURN`. So a function the trap let
// return (`ERR_RETURN`) does not make its caller return or the shell exit,
// and one whose last command failed without the trap runs its caller's.
#[test]
fn zsh_a_call_whose_last_command_ran_the_zerr_trap_runs_no_check_of_its_own() {
	check(zsh, &[
		("trap 'print zerr; setopt errexit' ZERR; false; print after", "zerr\n", "", 1),
		(
			"trap 'print zerr; setopt errreturn' ZERR; f() { false; print after; }; f; print end:$?",
			"zerr\nend:1\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit; setopt errreturn' ZERR; f() { \
			 false; print after; }; f; print end:$?",
			"zerr\nend:1\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; f() { false; print after; }; if f; then print \
			 yes; else print no; fi; print end",
			"no\nend\n",
			"",
			0,
		),
		(
			"trap 'print zerr; setopt errreturn' ZERR; f() { false; print after; }; if f; then print \
			 yes; else print no; fi; print end",
			"after\nyes\nend\n",
			"",
			0,
		),
		(
			"setopt errreturn; f() { trap 'print zerr; unsetopt errreturn' ZERR; false; print after; \
			 }; f; print end:$?",
			"zerr\nafter\nend:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; f() { trap 'print zerr; unsetopt errreturn' ZERR; false; print after; \
			 }; if f; then print y; fi; print end:$?",
			"end:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr' ZERR; f() { false; print after; }; if f; then print \
			 y; fi; print end",
			"after\ny\nend\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; f() { false; print after; }; f; print end:$?",
			"zerr\nend:1\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit' ZERR; f() { false; print after; }; \
			 f; print end:$?",
			"zerr\nafter\nend:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit; setopt errreturn' ZERR; g() { f; \
			 print gafter; }; f() { false; print fafter; }; g; print end:$?",
			"zerr\ngafter\nend:0\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit' ZERR; f() { false; }; f; print \
			 end:$?",
			"zerr\nend:1\n",
			"",
			0,
		),
		("setopt errreturn; trap 'print zerr' ZERR; f() { false; print after; }; f", "zerr\n", "", 1),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit' ZERR; f() { false; setopt errexit; \
			 }; f; print end:$?",
			"zerr\nend:0\n",
			"",
			0,
		),
		(
			"trap 'print zerr; unsetopt errexit' ZERR; setopt errexit; f() { false; setopt errexit; \
			 return 2; }; f; print end:$?",
			"zerr\nzerr\nend:2\n",
			"",
			0,
		),
		(
			"setopt errexit; TRAPZERR() { print err; unsetopt errexit; return 0; }; trap 'print \
			 exit' EXIT; false; print next",
			"err\nnext\nexit\n",
			"",
			0,
		),
		(
			"setopt errexit; TRAPZERR() { print err; unsetopt errexit; return 3; }; false; print next",
			"err\n",
			"",
			3,
		),
		("trap 'print zerr' ZERR; f() { false; }; f; print end:$?", "zerr\nend:1\n", "", 0),
		(
			"trap 'print zerr' ZERR; f() { false; }; f; setopt errexit; f; print end",
			"zerr\nzerr\n",
			"",
			1,
		),
		(
			"trap 'print zerr' ZERR; f() { false; }; f && print and; f || print or; print end:$?",
			"or\nend:0\n",
			"",
			0,
		),
		(
			"trap 'print zerr; setopt errexit' ZERR; f() { false; }; g() { f; print gafter; }; g; \
			 print end:$?",
			"zerr\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print err; unsetopt errexit; return 3' ZERR; f() { false; print \
			 fnext; }; f; print next:$?",
			"err\nnext:3\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print err; unsetopt errexit; return 0' ZERR; f() { false; print \
			 fnext; }; f; print next:$?",
			"err\nnext:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; f() { false; print after; }; g() { f; print \
			 gafter; }; g; print end:$?",
			"zerr\ngafter\nend:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; f() { eval false; print fafter; }; f; print \
			 end:$?",
			"zerr\nend:1\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit' ZERR; f() { false; setopt errexit; \
			 [[ -n '' ]] && :; }; f; print end",
			"zerr\nzerr\nend\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr; unsetopt errexit' ZERR; f() { false; }; g() { f; \
			 setopt errexit; }; g; print end:$?",
			"zerr\nend:0\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; f() { false; [[ -n '' ]] && :; }; f; print end:$?",
			"zerr\nzerr\nend:1\n",
			"",
			0,
		),
		("trap 'print zerr' ZERR; f() { false; }; f; f; print end:$?", "zerr\nzerr\nend:1\n", "", 0),
		(
			"trap 'print zerr:$?' ZERR; f() { false; true; }; g() { f; false; }; g; print end:$?",
			"zerr:1\nzerr:1\nend:1\n",
			"",
			0,
		),
		("trap 'print zerr' ZERR; ( false ); print end:$?", "zerr\nzerr\nend:1\n", "", 0),
		(
			"trap 'print zerr' ZERR; f() { false }; { f } always { print al }; print end:$?",
			"zerr\nal\nzerr\nend:1\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; setopt errreturn; f() { { false; print inner } always { print \
			 always }; print after; }; f; print end:$?",
			"zerr\nalways\nzerr\nend:1\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; f() { if true; then false; fi; }; f; print end:$?",
			"zerr\nend:1\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; f() { false; }; g() { f; }; g; print end:$?",
			"zerr\nend:1\n",
			"",
			0,
		),
		("trap 'print zerr' ZERR; f() { false; }; eval f; print end:$?", "zerr\nend:1\n", "", 0),
		(
			"setopt errreturn; trap '' ZERR; f() { false; echo f; }; g() { f; echo g:$?; }; g; echo \
			 top:$?",
			"g:1\ntop:0\n",
			"",
			0,
		),
	]);
}

// zsh runs no ZERR trap inside another trap (`dotrapargs`, signals.c
// 1325-1332: `intrap` keeps EXIT, DEBUG and ZERR out), nor in a function
// that trap calls; `ERR_EXIT` and `ERR_RETURN` still apply there. A failure
// the trap would run for sets `donetrap` all the same (exec.c 1553-1558),
// so the call it ended in runs no check of its own.
#[test]
fn zsh_runs_no_zerr_trap_inside_another_trap() {
	check(zsh, &[
		(
			"trap 'print zerr' ZERR; trap 'false; print x' USR1; kill -USR1 $$; print end",
			"x\nend\n",
			"",
			0,
		),
		("trap 'print zerr' ZERR; trap 'false; print x' EXIT; print end", "end\nx\n", "", 0),
		(
			"trap 'print zerr' ZERR; TRAPUSR1() { false; print x; }; kill -USR1 $$; print end",
			"x\nend\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; f() { false; print fx; }; trap 'f' USR1; kill -USR1 $$; print \
			 end",
			"fx\nend\n",
			"",
			0,
		),
		(
			"setopt errexit; trap 'print zerr' ZERR; trap 'false; print x' USR1; kill -USR1 $$; \
			 print end",
			"",
			"",
			1,
		),
		(
			"trap 'print zerr' ZERR; f() { false; print fx; }; TRAPEXIT() { f; }; print end",
			"end\nfx\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; f() { trap 'false; print fexit' EXIT; }; f; print end",
			"fexit\nend\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; trap 'f() { return 3; }; f; print x:$?' USR1; kill -USR1 $$; \
			 print end",
			"x:3\nend\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; trap 'false; print dbg' DEBUG; true; trap - DEBUG; print end",
			"dbg\ndbg\nend\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; g() { false; print gx; }; trap 'g; print x' \
			 USR1; kill -USR1 $$; print end",
			"x\nend\n",
			"",
			0,
		),
		(
			"trap 'print zerr' ZERR; trap 'print exit; false; print after' EXIT; false",
			"zerr\nexit\nafter\n",
			"",
			1,
		),
		(
			"trap 'print zerr' ZERR; f() { false; }; trap 'f; print x:$?' USR1; kill -USR1 $$; f; \
			 print end:$?",
			"x:1\nzerr\nend:1\n",
			"",
			0,
		),
		(
			"f() { trap 'print fexit' EXIT; }; trap 'f; print x' USR1; kill -USR1 $$; print end",
			"x\nend\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap '' ZERR; g() { false; print gx; }; trap 'g; print x:$?' USR1; \
			 kill -USR1 $$; print end:$?",
			"x:1\nend:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; TRAPZERR() { print zerr; }; g() { false; print gx; }; trap 'g; print \
			 x:$?' USR1; kill -USR1 $$; print end:$?",
			"x:1\nend:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; g() { return 3; }; trap 'g; print x:$?' USR1; \
			 kill -USR1 $$; print end:$?",
			"x:3\nend:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; g() { return 3; }; trap 'g; print x:$?' USR1; kill -USR1 $$; print \
			 end:$?",
			"",
			"",
			3,
		),
		(
			"setopt errreturn; trap 'print zerr' ZERR; g() { false; print gx; }; trap 'g; print \
			 x:$?' USR1; kill -USR1 $$; print end:$?",
			"x:1\nend:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; g() { false; print gx; }; trap 'g; print x' USR1; kill -USR1 $$; \
			 print end",
			"",
			"",
			1,
		),
	]);
}

// A trap `kill` runs for the signal it sends the shell sees the `$?` from
// before `kill` (zsh's `lastval` is not yet `kill`'s), and an error in it
// ends that trap alone: `kill` then gives its own status.
#[test]
fn zsh_a_trap_kill_runs_sees_the_status_before_kill_and_kill_keeps_its_own() {
	check(zsh, &[
		("trap 'print in:$?' USR1; false; kill -USR1 $$; print end:$?", "in:1\nend:0\n", "", 0),
		(
			"trap 'print $((1/0)); print fin' USR1; kill -USR1 $$; print end:$?",
			"end:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap '[[ -n $((1/0)) ]] && echo in; echo fin' USR1; kill -USR1 $$; echo end $?",
			"end 0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap '[[ -n $((1/0)) ]]; echo fin' USR1; kill -USR1 $$; echo end $?; echo next:$?",
			"end 0\nnext:0\n",
			"zsh:1: division by zero\n",
			0,
		),
	]);
}

/// zsh: an error in the trap of a signal that interrupts `wait` (zsh's error
/// flag) ends that trap alone, and the command line goes on. zsh 5.9's `wait`
/// then gives 128 + the signal or 0, by timing (1 and 7 of 8 runs with the
/// child's `sleep 1` before its `kill`).
#[test]
fn an_error_in_a_trap_that_interrupts_wait_ends_the_trap_alone() {
	let script = "trap 'print $((1/0))' USR1; (kill -USR1 $$) & wait; echo after:$?";
	let (out, err, status) = zsh(script);
	assert!(out == "after:138\n" || out == "after:0\n", "{script}: {out}");
	assert_eq!((err.as_str(), status), ("zsh:1: division by zero\n", 0), "{script}");
}

/// An interactive zsh reading `input` (`zsh -f -i < input`): its stdout and
/// its status when the input ends.
fn interactive(input: &str) -> (String, i32) {
	let init =
		ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), interactive: true, ..skeleton_init(&[]) };
	let mut rig = Rig::new(FakeHost::new().with_stdin(input.as_bytes()), init);
	let status =
		rig.run(Script { origin: Origin::Stdin, ..Script::command(Vec::new()) }, Fault::None);
	(String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(), status)
}

#[test]
fn at_the_interactive_command_line_the_traps_end_as_in_a_function() {
	// The trap's forced return ends the line once `kill` is done, with
	// `kill`'s status.
	assert_eq!(
		interactive(
			"trap 'echo T; return 4; echo tail' USR1\nkill -USR1 $$; echo after:$?\necho next:$?\n"
		),
		("T\nnext:0\n".into(), 0)
	);
	// The return `kill` then makes ends only the trap it ran in.
	assert_eq!(
		interactive(
			"trap 'echo U1; kill -USR2 $$; echo inside' USR1; trap 'echo U2; return 4' USR2\nkill \
			 -USR1 $$; echo after:$?\necho next:$?\n"
		),
		("U1\nU2\nafter:0\nnext:0\n".into(), 0)
	);
	// So does a bare return under POSIX_TRAPS.
	assert_eq!(
		interactive(
			"setopt POSIX_TRAPS; trap 'echo T; false; return; echo tail' USR1\nkill -USR1 $$; echo \
			 after:$?\necho next:$?\n"
		),
		("T\nafter:0\nnext:0\n".into(), 0)
	);
}

// zsh `entersubsh`, then `sigtrapped[SIGEXIT] = 0` (exec.c 2812): no fork
// keeps the `EXIT` trap, so none runs when the fork ends, `trap` lists
// none there and a function's trap scope puts none back; only an `EXIT`
// trap the fork sets runs. The join ran the shell's trap again when a
// function in the fork restored it.
#[test]
fn no_fork_keeps_the_shells_exit_trap() {
	check(zsh, &[
		(
			"trap 'echo G:$?' EXIT; ( f(){ trap 'echo X:$?' EXIT; false; }; f; echo in:$? ); echo \
			 S:$?",
			"X:1\nin:1\nS:0\nG:0\n",
			"",
			0,
		),
		(
			"trap 'echo G' EXIT; { f(){ trap 'echo X' EXIT; }; f; echo a; } | while read -r l; do \
			 echo $l; done; echo S",
			"X\na\nS\nG\n",
			"",
			0,
		),
		("trap 'echo G' EXIT; ( trap ); echo S", "S\nG\n", "", 0),
		("trap 'echo G' EXIT; { trap; } | while read -r l; do echo $l; done", "G\n", "", 0),
		(
			"trap 'echo G' EXIT; x=$(f(){ trap 'echo X' EXIT; }; f; echo a); echo \"[$x]\"",
			"[X\na]\nG\n",
			"",
			0,
		),
		(
			"trap 'echo G' EXIT; { f(){ trap 'echo X' EXIT; }; f; echo a; } & wait; echo S",
			"X\na\nS\nG\n",
			"",
			0,
		),
		("trap 'echo G' EXIT; x=$(trap); echo \"[$x]\"", "[]\nG\n", "", 0),
		(
			"trap 'print Global:$?' EXIT; f(){ trap 'print X:$?; false' EXIT; false; }; g(){ f; }; g \
			 | while read -r s; do print P:$s; done; print T:$?",
			"P:X:1\nT:0\nGlobal:0\n",
			"",
			0,
		),
		// A fork's own trap runs and lists; the shell's runs once, at its end.
		(
			"trap 'echo G:$?' EXIT; ( trap 'echo I' EXIT; f(){ trap 'echo X:$?' EXIT; false; }; f ); \
			 echo S:$?",
			"X:1\nI\nS:1\nG:0\n",
			"",
			0,
		),
		(
			"trap 'echo G' EXIT; ( trap 'echo I' EXIT; trap ); echo S",
			"trap -- 'echo I' EXIT\nI\nS\nG\n",
			"",
			0,
		),
		(
			"trap 'echo G' EXIT; { trap 'echo I' EXIT; echo a; } | while read -r l; do echo $l; \
			 done; echo S",
			"a\nI\nS\nG\n",
			"",
			0,
		),
		("trap 'echo G:$?' EXIT; ( : ); echo S:$?", "S:0\nG:0\n", "", 0),
		("trap 'echo G' EXIT; ( f(){ :; }; f ); echo S", "S\nG\n", "", 0),
		("trap 'echo G' EXIT; ( f(){ trap; }; f )", "G\n", "", 0),
		("TRAPEXIT(){ echo T; }; ( : ); echo S", "S\nT\n", "", 0),
	]);
}

// zsh `entersubsh` alone, without `execcmd_fork`'s `sigtrapped[SIGEXIT] =
// 0`: under `POSIX_TRAPS` an ignored `EXIT` trap stays in a substitution and
// in the last `( … )` of the code a process ends with, which zsh runs
// without a fork (`execcmd_exec`'s `last1`) while no trap that counts is
// set (zsh 5.9).
#[test]
fn an_unforked_subshell_keeps_an_ignored_exit_trap_under_posix_traps() {
	let p = "setopt POSIX_TRAPS; trap '' EXIT; ";
	let rows: Vec<(String, &str)> = vec![
		(format!("{p}x=$(trap; echo B); echo \"[$x]\""), "[trap -- '' EXIT\nB]\n"),
		(
			format!("{p}while read l; do echo \"P:$l\"; done < =(trap; echo B); echo S"),
			"P:trap -- '' EXIT\nP:B\nS\n",
		),
		(format!("{p}x=$( (trap; echo B) ); echo \"[$x]\""), "[trap -- '' EXIT\nB]\n"),
		(format!("{p}x=$(echo A; (trap; echo B)); echo \"[$x]\""), "[A\ntrap -- '' EXIT\nB]\n"),
		(
			format!("{p}trap 'echo I' INT; x=$( (trap; echo B) ); echo \"[$x]\""),
			"[trap -- '' EXIT\nB]\n",
		),
		(
			format!("{p}x=$( if true; then (trap; echo B); fi ); echo \"[$x]\""),
			"[trap -- '' EXIT\nB]\n",
		),
		(format!("{p}( trap )"), "trap -- '' EXIT\n"),
		(format!("{p}true; ( trap )"), "trap -- '' EXIT\n"),
		// A fork drops it: a `( … )` with more to run after it, a stage.
		(format!("{p}( trap; echo B ); echo S"), "B\nS\n"),
		(format!("{p}x=$( (trap; echo B); echo C ); echo \"[$x]\""), "[B\nC]\n"),
		(format!("{p}trap | while read l; do echo \"P:$l\"; done; echo S"), "S\n"),
		// Without `POSIX_TRAPS`, or with an action, `entersubsh` drops it.
		("trap '' EXIT; x=$(trap; echo B); echo \"[$x]\"".into(), "[B]\n"),
		("trap '' EXIT; ( trap )".into(), ""),
		(
			"setopt POSIX_TRAPS; trap 'echo X' EXIT; x=$(trap; echo B); echo \"[$x]\"".into(),
			"[B]\nX\n",
		),
	];
	let rows: Vec<(&str, &str, &str, i32)> =
		rows.iter().map(|(s, o)| (s.as_str(), *o, "", 0)).collect();
	check_bounded(true, &rows);
}

// zsh `execcase`: an error expanding the subject or a pattern leaves
// `lastval` 0 while no arm has matched (`if (!anypatok) lastval = 0`),
// else the last arm's; `exectry`'s status is 1 for the error (zsh 5.9).
#[test]
fn a_case_expansion_error_leaves_status_0_until_an_arm_matched() {
	let t = |body: &str| {
		format!(
			"{{ (exit 7); {body} echo tail; }} always {{ echo always:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }}; echo after:$?"
		)
	};
	let err = "zsh:1: division by zero\n";
	let rows = [
		(t("case $((1/0)) in (*) echo b;; esac;"), "always:0:1\nafter:1\n", err),
		(t("case word in ($((1/0))) echo a;; (*) echo b;; esac;"), "always:0:1\nafter:1\n", err),
		(t("case word in (x) echo a;; ($((1/0))) echo b;; esac;"), "always:0:1\nafter:1\n", err),
		(t("case word in ($((1/0))|word) echo a;; esac;"), "always:0:1\nafter:1\n", err),
		(t("case word in (word) (exit 3);| ($((1/0))) echo b;; esac;"), "always:3:1\nafter:3\n", err),
		(
			t("case word in (word) echo a;; ($((1/0))) echo b;; esac;"),
			"a\ntail\nalways:0:0\nafter:0\n",
			"",
		),
		("(exit 7); case $((1/0)) in (*) echo b;; esac; echo bad\necho st:$?".into(), "", err),
	];
	let rows: Vec<(&str, &str, &str, i32)> = rows
		.iter()
		.map(|(s, o, e)| (s.as_str(), *o, *e, 0))
		.collect();
	check_bounded(true, &rows);
}

// zsh `typeset_single`: an arithmetic error in a value still returns the
// parameter (`assignsparam` does), so `bin_typeset`'s status is what the
// names before it came to, and `execcmd_exec` makes it `lastval` (exec.c
// 4154) with the error set (zsh 5.9).
#[test]
fn a_typeset_arithmetic_error_keeps_the_builtins_status() {
	let t = |body: &str| {
		format!(
			"{{ (exit 7); {body} echo bad; }} always {{ echo always:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }}; echo after:$?"
		)
	};
	let err = "zsh:1: division by zero\n";
	let rows = [
		(t("export -i v=1/0;"), "always:0:1\nafter:1\n", err),
		(t("typeset -i v=1/0;"), "always:0:1\nafter:1\n", err),
		(t("integer v=1/0;"), "always:0:1\nafter:1\n", err),
		(t("export -i v=1/0 w=2;"), "always:0:1\nafter:1\n", err),
		(
			"f(){ (exit 7); local -i v=1/0; echo bad; }\n{ f; echo tail; } always { echo \
			 always:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?"
				.into(),
			"always:0:1\nafter:1\n",
			"f: division by zero\n",
		),
		("(exit 7); export -i v=1/0; echo bad\necho st:$?".into(), "", err),
		// A word's error keeps the status; an assignment's is 1.
		(t("typeset -A a; a[x]=$((1/0));"), "always:1:1\nafter:1\n", err),
	];
	let rows: Vec<(&str, &str, &str, i32)> = rows
		.iter()
		.map(|(s, o, e)| (s.as_str(), *o, *e, 0))
		.collect();
	check_bounded(true, &rows);
	check_bounded(true, &[(
		"(exit 7); export v=$((1/0)); echo bad\necho st:$?",
		"",
		"zsh:1: division by zero\n",
		7,
	)]);
}

// zsh keeps `TRY_BLOCK_ERROR` (`try_errflag`) apart from the return the
// always-list holds (`save_retflag`): setting it to 1 over a pending return
// ends the always-list with both (zsh 5.9).
#[test]
fn try_block_error_set_over_a_pending_return_keeps_both() {
	check_bounded(true, &[
		(
			"TRAPUSR1(){ return 3; }; f(){ { kill -USR1 $$; } always { TRY_BLOCK_ERROR=0; \
			 TRY_BLOCK_ERROR=1; echo flag:$TRY_BLOCK_ERROR; }; }; f; echo after:$?",
			"flag:1\n",
			"",
			1,
		),
		(
			"f(){ { return 3; } always { TRY_BLOCK_ERROR=1; echo flag:$TRY_BLOCK_ERROR; }; }; f; \
			 echo after:$?",
			"flag:1\n",
			"",
			3,
		),
	]);
}

// zsh `dotrapargs`: a `TRAPINT` function's non-zero return is an
// interrupt's error (`ERRFLAG_INT`), which `exectry` shows in
// `TRY_BLOCK_INTERRUPT` (`try_interrupt`), not in `TRY_BLOCK_ERROR`; each
// clears its own kind (zsh 5.9).
#[test]
fn try_block_interrupt_holds_a_trapints_error() {
	let f = |clear: &str| {
		format!(
			"TRAPINT(){{ return 3; }}; f(){{ {{ kill -INT $$; }} always {{ echo \
			 always:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; {clear} }}; echo body; }}; f; echo \
			 after:$?"
		)
	};
	let rows = [
		(f("TRY_BLOCK_ERROR=0;"), "always:3:0:1\n", 3),
		(f("TRY_BLOCK_INTERRUPT=0;"), "always:3:0:1\nafter:3\n", 0),
		(f("TRY_BLOCK_ERROR=0; TRY_BLOCK_INTERRUPT=0;"), "always:3:0:1\nafter:3\n", 0),
		(
			"TRAPINT(){ return 3; }; f(){ { { kill -INT $$; } always { echo \
			 inner:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_ERROR=0; }; echo outer-body; \
			 } always { echo outer:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; \
			 TRY_BLOCK_ERROR=0; }; echo body; }; f; echo after:$?"
				.into(),
			"inner:3:0:1\nouter:3:0:1\nafter:3\n",
			0,
		),
	];
	let rows: Vec<(&str, &str, &str, i32)> = rows
		.iter()
		.map(|(s, o, st)| (s.as_str(), *o, "", *st))
		.collect();
	check_bounded(true, &rows);
	// Both flags at once (zsh's errflag holds both bits), through a return.
	check_bounded(true, &[
		(TRY_BOTH, "a:1:0\nb:1:1\nc:0:1\n", "zsh:1: division by zero\n", 1),
		(
			"TRAPINT(){ return 3; }; f(){ { kill -INT $$; } always { TRY_BLOCK_ERROR=1; echo \
			 b:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; echo \
			 c:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo body; }; f; echo after:$?",
			"b:1:1\nc:1:0\n",
			"",
			3,
		),
		(
			"{ : $((1/0)); } always { TRY_BLOCK_INTERRUPT=1; TRY_BLOCK_INTERRUPT=0; echo \
			 b:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"b:1:0\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"f(){ { : $((1/0)); } always { TRY_BLOCK_INTERRUPT=1; }; echo body; }; { f; echo tail; } \
			 always { echo o:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; \
			 TRY_BLOCK_ERROR=0; }; echo after:$?",
			"o:1:1:1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
	]);
}

const TRY_BOTH: &str = "{ : $((1/0)); } always { echo a:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; \
                        TRY_BLOCK_INTERRUPT=1; echo b:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; \
                        TRY_BLOCK_ERROR=0; echo c:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo \
                        after:$?";

// Both try-list flags held at once live in the saved image
// (`VprocZsh::error_ordinary`): a shell restored from a snapshot between
// the two assignments keeps them (zsh 5.9 values).
#[test]
fn both_try_flags_survive_a_restore() {
	for every in [1, 3, 7] {
		let (got, snapshots) = zsh_snapshots(TRY_BOTH, every);
		assert!(snapshots > 0, "no snapshot landed, every {every} ops");
		assert_eq!(
			got,
			("a:1:0\nb:1:1\nc:0:1\n".into(), "zsh:1: division by zero\n".into(), 1),
			"every {every} ops"
		);
	}
}

// bash `parser_error` under `set -e` calls `exit_shell` with no jump: the
// EXIT trap runs inside the `.` file, with its positional parameters, as
// `source_file` restores them in an unwind the exit never reaches. An
// `exit` in the file jumps out first (bash 5.2).
#[test]
fn bash_a_syntax_error_exit_runs_the_exit_trap_inside_the_sourced_file() {
	let rows: [(&str, &str, i32); 6] = [
		(
			"set -- orig; set -e; trap 'echo EXIT:$?:$*' EXIT; . /dev/stdin arg <<'E'\necho \
			 )\nE\necho after",
			"EXIT:2:arg\n",
			2,
		),
		(
			"set -- orig; set -e; trap 'echo EXIT:$?:$*' EXIT; . /dev/stdin arg <<'E'\neval 'echo \
			 )'\nE\necho after",
			"EXIT:2:arg\n",
			2,
		),
		(
			"set -e; trap 'echo EXIT:$?:$*' EXIT; set -- orig; . /dev/stdin arg <<'E'\nset -- \
			 changed\necho )\nE",
			"EXIT:2:changed\n",
			2,
		),
		(
			"set -- orig; set -e; trap 'echo EXIT:$?:$* ${FUNCNAME[*]}' EXIT; f(){ . /dev/stdin arg \
			 <<'E'\necho )\nE\n}; f a; echo after",
			"EXIT:2:arg source f\n",
			2,
		),
		(
			"set -- orig; set -e; trap 'echo EXIT:$?:$*' EXIT; . /dev/stdin arg <<'E'\nexit 2\nE",
			"EXIT:2:orig\n",
			2,
		),
		(
			"set -- orig; trap 'echo EXIT:$?:$*' EXIT; . /dev/stdin arg <<'E'\necho )\nE\necho \
			 after:$?",
			"after:2\nEXIT:0:orig\n",
			0,
		),
	];
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|&(script, stdout, status)| {
			let (out, err, st) = bounded(false, script);
			let ok = (out.as_str(), st) == (stdout, status)
				&& (script.contains("exit 2") || err.contains("syntax error near unexpected token"));
			(!ok).then(|| {
				format!("{script}\n  want {:?}\n  got  {:?}", (stdout, status), (out, err, st))
			})
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

// zsh runs a `( … )` body as code it exits after (`execlist(state, 0, 1)`),
// forked or not, and the body of what it forks at once with `last1` (a
// job's lone command, a pipeline stage before the last, a coprocess): the
// last `( … )` there runs without `execcmd_fork`, so under POSIX_TRAPS it
// keeps an ignored EXIT trap. A `( … )` that is not last forks and drops
// it. Values from zsh 5.9.
#[test]
fn a_terminal_subshell_inside_a_child_keeps_an_ignored_exit_trap() {
	let all = "trap -- '' EXIT\ntrap -- '' INT\ntrap -- '' QUIT\nX\ntail\n";
	check_bounded(true, &[
		(
			"setopt POSIX_TRAPS; trap '' EXIT; x=$( ( (trap) ) ); print -r -- \"[$x]\"",
			"[trap -- '' EXIT]\n",
			"",
			0,
		),
		("setopt POSIX_TRAPS; (trap '' EXIT; (trap)); :", "trap -- '' EXIT\n", "", 0),
		("setopt POSIX_TRAPS; (trap '' EXIT; (trap); :); :", "", "", 0),
		(
			"setopt POSIX_TRAPS; trap '' EXIT; { trap '' EXIT; (trap; echo X); } & wait; echo tail",
			all,
			"",
			0,
		),
		(
			"setopt POSIX_TRAPS; trap '' EXIT; (trap '' EXIT; (trap; echo X)) | while read -r l; do \
			 print -r -- \"$l\"; done; echo tail",
			"trap -- '' EXIT\nX\ntail\n",
			"",
			0,
		),
		(
			"setopt POSIX_TRAPS; trap '' EXIT; coproc { trap '' EXIT; (trap; echo X); }; while read \
			 -r -p l; do print -r -- \"$l\"; done; echo tail",
			all,
			"",
			0,
		),
		(
			"setopt POSIX_TRAPS; ! { trap '' EXIT; (trap; echo child); } & wait; echo status:$?",
			"trap -- '' EXIT\ntrap -- '' INT\ntrap -- '' QUIT\nchild\nstatus:0\n",
			"",
			0,
		),
	]);
}

// zsh forks a command it runs no builtin or function for (`execcmd_fork`,
// which drops the EXIT trap, exec.c 3575) before it makes the command's
// redirections (from exec.c 3639): a process substitution there starts
// from the fork. A builtin's redirection starts it from the shell, and so
// does the last command of a child zsh runs with `last1` (no fork). zsh
// `command NAME` runs an external unless POSIX_BUILTINS. The command
// substitution after it makes the shell wait, so the process substitution
// runs before the shell ends (zsh does not wait for it). Values from zsh
// 5.9.
#[test]
fn a_process_substitution_in_a_forked_commands_redirection_has_no_exit_trap() {
	check_bounded(true, &[
		(
			"setopt POSIX_TRAPS; trap '' EXIT; nosuchcmd > >(trap) 2>/dev/null; x=$(:); :",
			"trap -- '' INT\ntrap -- '' QUIT\n",
			"",
			0,
		),
		(
			"setopt POSIX_TRAPS; trap '' EXIT; : > >(trap); x=$(:); :",
			"trap -- '' EXIT\ntrap -- '' INT\ntrap -- '' QUIT\n",
			"",
			0,
		),
		(
			"setopt POSIX_TRAPS; trap '' EXIT; while read l; do echo \"P:$l\"; done < <(trap); :",
			"P:trap -- '' EXIT\nP:trap -- '' INT\nP:trap -- '' QUIT\n",
			"",
			0,
		),
		(
			"setopt POSIX_TRAPS; trap '' EXIT; (trap '' EXIT; nosuchcmd > >(trap) 2>/dev/null); \
			 x=$(:); :",
			"trap -- '' EXIT\ntrap -- '' INT\ntrap -- '' QUIT\n",
			"",
			0,
		),
		(
			"setopt POSIX_TRAPS; trap '' EXIT; command echo token 2>/dev/null > >(trap); x=$(:); :",
			"trap -- '' INT\ntrap -- '' QUIT\n",
			"",
			0,
		),
		(
			"setopt POSIX_BUILTINS POSIX_TRAPS; trap '' EXIT; command echo token 2>/dev/null > \
			 >(trap); x=$(:); :",
			"trap -- '' EXIT\ntrap -- '' INT\ntrap -- '' QUIT\n",
			"",
			0,
		),
	]);
}

// bash `source_builtin` installs the arguments of `. file args` before it
// opens the file: under `set -e` the open error (`report_error`) exits with
// them in place, so the EXIT trap sees them; without `set -e`, or where a
// condition turns it off for `.` (`!`, `||`, `command .`), they come back.
// Values from bash 5.2.
#[test]
fn bash_a_dot_file_that_cannot_be_read_exits_with_its_arguments() {
	let err = "bash: line 1: ./absent-ktreview8.bash: No such file or directory\n";
	check_bounded(false, &[
		(
			"set -- original; set -e; trap 'echo EXIT:$?:$*' EXIT; . ./absent-ktreview8.bash deeper; \
			 echo bad",
			"EXIT:1:deeper\n",
			err,
			1,
		),
		(
			"set -- original; trap 'echo EXIT:$?:$*' EXIT; . ./absent-ktreview8.bash deeper; echo \
			 after:$?:$*",
			"after:1:original\nEXIT:0:original\n",
			err,
			0,
		),
		(
			"set -- original; set -e; trap 'echo EXIT:$?:$*' EXIT; . ./absent-ktreview8.bash inside \
			 || echo after:$?:$*",
			"after:1:original\nEXIT:0:original\n",
			err,
			0,
		),
		(
			"set -- original; set -e; trap 'echo EXIT:$?:$*' EXIT; ! . ./absent-ktreview8.bash \
			 inside; echo after:$?:$*",
			"after:0:original\nEXIT:0:original\n",
			err,
			0,
		),
		(
			"set -- original; set -e; trap 'echo EXIT:$?:$*' EXIT; command . ./absent-ktreview8.bash \
			 inside || echo fallback:$?:$*",
			"fallback:1:original\nEXIT:0:original\n",
			err,
			0,
		),
	]);
}

// zsh `execcase`: after an error in a pattern it still tries the later
// arms, where with `errflag` set only a plain string (after quote removal)
// can match; a match keeps `$?` (no arm's body runs), none makes it 0.
// Values from zsh 5.9.
#[test]
fn a_bad_case_pattern_keeps_the_status_when_a_later_literal_matches() {
	let t = |pre: &str, arms: &str| {
		format!(
			"p='['; {{ {pre}; case x in ($~p) echo bad;; {arms} esac; }} always {{ echo \
			 t:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }}; echo after:$?"
		)
	};
	let err = "zsh:1: bad pattern: [\n";
	let rows = [
		(t("false", "(x) echo bad;;"), "t:1:1\nafter:1\n"),
		(t("(exit 7)", "(x) (exit 3);;"), "t:7:1\nafter:7\n"),
		(t("false", "(y) echo bad;;"), "t:0:1\nafter:1\n"),
		(t("(exit 7)", "('x') echo bad;;"), "t:7:1\nafter:7\n"),
		(t("(exit 7)", "(\"x\") echo bad;;"), "t:7:1\nafter:7\n"),
		(t("(exit 7)", "(\\x) echo bad;;"), "t:7:1\nafter:7\n"),
	];
	let rows: Vec<(&str, &str, &str, i32)> =
		rows.iter().map(|(s, o)| (s.as_str(), *o, err, 0)).collect();
	check_bounded(true, &rows);
}

// zsh `bin_typeset` goes on after an arithmetic error in a value: the later
// names are still done, a numeric one takes 0 (`mathevali` returns at once
// with `errflag` set) and their errors print nothing but count. Values from
// zsh 5.9.
#[test]
fn typeset_goes_on_after_an_arithmetic_error() {
	let err = "zsh:1: division by zero\n";
	check_bounded(true, &[
		(
			"{ typeset -i a=1/0 1bad; } always { echo always:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; \
			 }; echo after:$?",
			"always:1:1\nafter:1\n",
			err,
			0,
		),
		(
			"{ typeset -i a=1/0 b=42; } always { echo always:$?:$TRY_BLOCK_ERROR:b=${b-absent}; \
			 TRY_BLOCK_ERROR=0; }; echo after:$?:${b-absent}",
			"always:0:1:b=0\nafter:1:0\n",
			err,
			0,
		),
		(
			"a=1/0; b=42; { typeset -im \"[ab]\"; } always { print -r -- before:$?:$TRY_BLOCK_ERROR; \
			 typeset -p a b; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"before:0:1\ntypeset -i a=0\ntypeset -i b=0\nafter:1\n",
			err,
			0,
		),
	]);
}

// zsh `typeset_single` after an arithmetic error in an earlier operand: a
// name without a value, or with an array, is not given 0; an existing
// parameter that keeps its type fails while `errflag` is set (builtin.c
// 2286), a read-only one too, and the loop goes on. `-m` tries a later
// pattern only if it is a plain string (`patmatch` stops on the error),
// and a bad one prints nothing. Values from zsh 5.9.
#[test]
fn typeset_operands_after_an_arithmetic_error_follow_zsh() {
	let ty = |pre: &str, cmd: &str, names: &str| {
		format!(
			"{pre}{{ typeset {cmd}; }} always {{ echo t:$?:$TRY_BLOCK_ERROR; typeset -p {names}; \
			 TRY_BLOCK_ERROR=0; }}; echo after:$?"
		)
	};
	let ro = "t:1:1\ntypeset -i a=0\ntypeset -ir b=42\ntypeset -i c=0\nafter:1\n";
	let rows = [
		(
			ty("typeset -i b=42; c=x; ", "-i a=1/0 b c=12", "a b c"),
			"t:1:1\ntypeset -i a=0\ntypeset -i b=42\ntypeset -i c=0\nafter:1\n",
		),
		(ty("typeset -ir b=42; c=x; ", "-i a=1/0 b=90 c=12", "a b c"), ro),
		(ty("typeset -ir b=42; c=x; ", "-i a=1/0 b c=12", "a b c"), ro),
		(
			ty("b=X; c=Y; ", "-i a=1/0 b=(3 4) c=9", "a b c"),
			"t:1:1\ntypeset -i a=0\ntypeset b=X\ntypeset -i c=0\nafter:1\n",
		),
		(
			ty("b=X; c=Y; ", "-i a=1/0 a b=8 c=9", "a b c"),
			"t:1:1\ntypeset -i a=0\ntypeset -i b=0\ntypeset -i c=0\nafter:1\n",
		),
		(
			ty("a=1/0; c=5; ", "-im a \"[\" c", "a c"),
			"t:1:1\ntypeset -i a=0\ntypeset -i c=0\nafter:1\n",
		),
		(
			ty("a=1/0; b=42; c=5; ", "-im a '[bc]'", "a b c"),
			"t:0:1\ntypeset -i a=0\ntypeset b=42\ntypeset c=5\nafter:1\n",
		),
		(
			ty("a=1/0; b=42; c=5; ", "-im a b c", "a b c"),
			"t:0:1\ntypeset -i a=0\ntypeset -i b=0\ntypeset -i c=0\nafter:1\n",
		),
		(
			ty("typeset -i b=42; a=1/0; ", "-im a b", "a b"),
			"t:1:1\ntypeset -i a=0\ntypeset -i b=42\nafter:1\n",
		),
		(ty("typeset -ir b=42; a=1/0; c=5; ", "-im \"[abc]\"", "a b c"), ro),
	];
	let rows: Vec<(&str, &str, &str, i32)> = rows
		.iter()
		.map(|(s, o)| (s.as_str(), *o, "zsh:1: division by zero\n", 0))
		.collect();
	check_bounded(true, &rows);
}

// zsh `exectry` keeps each always-list's own `try_errflag` and
// `try_interrupt` (saved around it, any integer) and sets `errflag` from
// them only as the list ends; `retflag`, `breaks` and `contflag` come back
// beside it. Values from zsh 5.9.
#[test]
fn each_always_list_keeps_its_own_try_flags() {
	let intr = "TRAPINT(){ return 3; }; f(){ { kill -INT $$; } always {";
	let rows: Vec<(String, &str, &str, i32)> = vec![
		(
			format!(
				"{intr} {{ :; }} always {{ TRY_BLOCK_ERROR=1; TRY_BLOCK_ERROR=0; }}; echo \
				 outer:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }}; echo \
				 function-tail; }}; f; echo caller:$?"
			),
			"outer:0:1\ncaller:3\n",
			"",
			0,
		),
		(
			"{ : $((1/0)); } always { TRY_BLOCK_INTERRUPT=1; { :; } always { TRY_BLOCK_INTERRUPT=1; \
			 TRY_BLOCK_ERROR=1; TRY_BLOCK_ERROR=0; TRY_BLOCK_INTERRUPT=0; }; echo \
			 outer:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; TRY_BLOCK_ERROR=0; \
			 }; echo after:$?"
				.into(),
			"outer:1:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			format!(
				"{intr} {{ : $((1/0)); }} always {{ echo inner:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; \
				 TRY_BLOCK_ERROR=0; }}; echo outer:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; \
				 TRY_BLOCK_INTERRUPT=0; }}; }}; f; echo caller:$?"
			),
			"inner:1:0\nouter:0:1\ncaller:3\n",
			"f: division by zero\n",
			0,
		),
		(
			"for i in x y; do { break; } always { TRY_BLOCK_ERROR=1; echo \
			 flags:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo body; done; echo after:$?"
				.into(),
			"flags:0:1:0\n",
			"",
			0,
		),
		(
			"for i in x y; do { continue; } always { TRY_BLOCK_INTERRUPT=1; echo \
			 flags:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo body; done; echo after:$?"
				.into(),
			"flags:0:0:1\n",
			"",
			1,
		),
		(
			"{ :; } always { TRY_BLOCK_INTERRUPT=1; echo I:$TRY_BLOCK_INTERRUPT; }; echo bad".into(),
			"I:1\n",
			"",
			0,
		),
		(
			"{ :; } always { TRY_BLOCK_ERROR=1; echo E:$TRY_BLOCK_ERROR; }; echo bad".into(),
			"E:1\n",
			"",
			0,
		),
		(
			"{ (exit 7); } always { TRY_BLOCK_INTERRUPT=1; echo I:$TRY_BLOCK_INTERRUPT; }; echo bad"
				.into(),
			"I:1\n",
			"",
			7,
		),
		(
			"{ :; } always { TRY_BLOCK_INTERRUPT=-1; echo I:$TRY_BLOCK_INTERRUPT; \
			 TRY_BLOCK_INTERRUPT=0; }; echo after:$?"
				.into(),
			"I:-1\nafter:0\n",
			"",
			0,
		),
		(
			"{ :; } always { TRY_BLOCK_ERROR=2; echo E:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo \
			 after:$?"
				.into(),
			"E:2\nafter:0\n",
			"",
			0,
		),
		(
			"echo out:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; { :; } always { echo \
			 in:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }"
				.into(),
			"out:-1:-1\nin:0:0\n",
			"",
			0,
		),
		// `endval = lastval ? lastval : errflag` (loop.c 752): 2 for an
		// interrupt, 3 for both kinds.
		(
			"{ { :; } always { TRY_BLOCK_INTERRUPT=2; }; echo bad-inner; } always { echo \
			 outer:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo after:$?"
				.into(),
			"outer:0:0:1\nafter:2\n",
			"",
			0,
		),
		(
			"{ { :; } always { TRY_BLOCK_ERROR=1; TRY_BLOCK_INTERRUPT=1; }; } always { echo \
			 flags:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_ERROR=0; \
			 TRY_BLOCK_INTERRUPT=0; }; echo after:$?"
				.into(),
			"flags:0:1:1\nafter:3\n",
			"",
			0,
		),
	];
	let rows: Vec<(&str, &str, &str, i32)> = rows
		.iter()
		.map(|(s, o, e, st)| (s.as_str(), *o, *e, *st))
		.collect();
	check_bounded(true, &rows);
}

// The always-list's flags ride the saved image: a restore inside the list
// keeps an assigned value and the outer list's own. Values from zsh 5.9.
#[test]
fn try_flags_survive_a_restore() {
	let script = "{ : $((1/0)); } always { TRY_BLOCK_INTERRUPT=5; { :; } always { \
	              TRY_BLOCK_ERROR=2; echo inner:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; \
	              TRY_BLOCK_ERROR=0; }; echo outer:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; \
	              TRY_BLOCK_INTERRUPT=0; TRY_BLOCK_ERROR=0; }; echo after:$?";
	for every in [1, 3, 7] {
		let (got, snapshots) = zsh_snapshots(script, every);
		assert!(snapshots > 0, "no snapshot landed, every {every} ops");
		assert_eq!(
			got,
			("inner:2:0\nouter:1:5\nafter:1\n".into(), "zsh:1: division by zero\n".into(), 0),
			"every {every} ops"
		);
	}
}
