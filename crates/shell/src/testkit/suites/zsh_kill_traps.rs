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
