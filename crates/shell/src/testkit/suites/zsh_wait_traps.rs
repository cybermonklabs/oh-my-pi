//! zsh runs the trap of a signal that arrives while the `wait` builtin
//! waits inside the wait. As the wait wakes it checks the last signal the
//! shell took, and ends with 128 + its number only if that signal is still
//! trapped (jobs.c `zwaitjob`, `waitforpid`): a child that ends while the trap
//! runs makes it `SIGCHLD`, as does an untrapped `SIGCHLD` or `SIGWINCH` sent
//! meanwhile, and the wait goes on. Reading the signal does not forget it; a
//! wait that blocks again waits for a new one. `wait` takes its operands one
//! at a time (`bin_fg`) and no options, and a job spec gives `lastval2`, the
//! status of the last job that ended. bash's `wait` ends on any trapped
//! signal. Expected output comes from `zsh -f -c` 5.9 and `bash --norc
//! --noprofile -c` 5.3.20, the same values in 5 runs. The signal comes from a
//! job after a count; where the wait must end on it, the job then runs on until
//! the script kills it, and where a child must end inside the trap, the trap
//! waits until that child is gone. No row names a job by a number that a job
//! started later could take: a pid or `%+` names it. A row that an engine could
//! wait on for ever runs in a test of its own, which nextest's bound ends.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// Every `(script, stdout, stderr, status)` row run in `mode` plainly and
/// with the shell externalized and restored after every op and after every
/// third; the mismatches together.
fn check(mode: ModeId, rows: &[(&str, &str, &str, i32)]) {
	let argv0 = if mode == ModeId::Zsh { "zsh" } else { "bash" };
	let mut bad = Vec::new();
	for &(src, out, err, status) in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let init = ShellInit { mode, argv0: argv0.into(), ..skeleton_init(&[]) };
			let mut rig = Rig::new(FakeHost::new(), init);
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

/// A child that ends while the trap runs (the job, which the trap kills
/// and waits out, a `( )`, a `$( )` or a pipeline stage of the trap,
/// another job the trap kills, a function trap's `( )`) makes the last
/// signal `SIGCHLD`: zsh's `wait` goes on, to the job's status (0 without
/// operands). The trap's error does not change that. A trapped signal with
/// no child ending in its trap ends the wait with 138 (the control row).
#[test]
fn zsh_wait_goes_on_when_a_child_ends_while_the_trap_runs() {
	check(ModeId::Zsh, &[
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; print $((1/0))' USR1; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; \
			 wait; echo after:$?",
			"after:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; print T' USR1; { n=0; while \
			 (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; wait $p; \
			 echo after:$?",
			"T\nafter:137\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; print T' USR1; { n=0; while \
			 (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; wait %1; \
			 echo after:$?",
			"T\nafter:137\n",
			"",
			0,
		),
		(
			"trap '(:); print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; \
			 n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait $!; echo after:$?",
			"T\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'x=$(print hi); print $x' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait %1; echo after:$?",
			"hi\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print T | read y; print got:$y' USR1; { n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait; echo after:$?",
			"got:T\nafter:0\n",
			"",
			0,
		),
		(
			"while :; do :; done & q=$!; trap 'kill -9 $q; while kill -0 $q 2>/dev/null; do :; done; \
			 print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( \
			 n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; echo after:$?",
			"T\nafter:7\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { (:); print T; }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 \
			 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait $!; echo after:$?",
			"T\nafter:7\n",
			"",
			0,
		),
		// Control: no child ends in the trap.
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while \
			 :; do :; done; } & p=$!; wait $p; echo after:$?; kill -9 $p",
			"T\nafter:138\n",
			"",
			0,
		),
	]);
}

/// The signal must still be trapped once its trap is over: a trap that
/// removes itself lets the wait go on. A trap whose action fails, or a
/// function trap that returns 0, ends it with 138 (the control rows).
#[test]
fn zsh_wait_ends_only_on_a_signal_still_trapped() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T; trap - USR1' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait $!; echo after:$?",
			"T\nafter:7\n",
			"",
			0,
		),
		// Controls.
		(
			"trap 'print $((1/0))' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; \
			 while :; do :; done; } & p=$!; wait; echo after:$?; kill -9 $p",
			"after:138\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while \
			 :; do :; done; } & p=$!; wait %1; echo after:$?; kill -9 $p",
			"T\nafter:138\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print T; return 0; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; while :; do :; done; } & p=$!; wait; echo after:$?; kill -9 $p",
			"T\nafter:138\n",
			"",
			0,
		),
	]);
}

/// The last signal the shell took counts, whatever sent it: a `SIGCHLD` or
/// `SIGWINCH` the trap sends, untrapped, lets the wait go on (zsh handles both
/// itself), and so does a trapped one, whose trap runs once this trap is over.
/// The control rows: a trapped signal sent after the child ended, or a trapped
/// `SIGWINCH`, ends the wait with 128 + its number; an ignored signal never
/// reaches the shell, so the trapped one stays (138).
#[test]
fn zsh_wait_reads_the_last_signal_the_shell_took() {
	check(ModeId::Zsh, &[
		(
			"trap 'kill -CHLD $$; print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; echo \
			 after:$?",
			"T\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'kill -WINCH $$; print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait; echo \
			 after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'kill -WINCH $$; print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; echo \
			 after:$?",
			"T\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print C' CHLD; trap 'kill -CHLD $$; print T' USR1; { n=0; while (( n++ < 20000 \
			 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & \
			 p=$!; wait $p; echo after:$?",
			"T\nC\nafter:7\n",
			"",
			0,
		),
		(
			"TRAPCHLD() { print C; }; trap 'kill -CHLD $$; print T' USR1; { n=0; while (( n++ < \
			 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; \
			 } & p=$!; wait $p; echo after:$?",
			"T\nC\nafter:7\n",
			"",
			0,
		),
		// Controls.
		(
			"trap 'print U2' USR2; trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; kill \
			 -USR2 $$; print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; \
			 while :; do :; done; } & p=$!; wait $p; echo after:$?",
			"U2\nT\nafter:140\n",
			"",
			0,
		),
		(
			"trap 'print W' WINCH; trap 'kill -WINCH $$; print T' USR1; { n=0; while (( n++ < 20000 \
			 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; wait $p; echo after:$?; \
			 kill -9 $p",
			"W\nT\nafter:156\n",
			"",
			0,
		),
		(
			"trap '' USR2; trap 'kill -USR2 $$; print T' USR1; { n=0; while (( n++ < 20000 )); do :; \
			 done; kill -USR1 $$; while :; do :; done; } & p=$!; wait $p; echo after:$?; kill -9 $p",
			"T\nafter:138\n",
			"",
			0,
		),
	]);
}

/// A `wait` in the trap that waits for the job takes its `SIGCHLD` and
/// the child: the outer wait goes on and finds the child gone, and gives 0
/// without operands (it goes on to the next job), the child's status for its
/// pid, and for a job spec that of the last job that ended, the same child. One
/// that does not wait (a finished child) leaves the trapped signal to the outer
/// wait, which ends with 138. A trapped signal that ends the inner wait ends
/// the outer one too, 140 each. Those are the control rows.
#[test]
fn zsh_wait_in_a_trap_inside_wait() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T; wait; print W:$?' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait; echo after:$?",
			"T\nW:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T; wait; print W:$?' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; echo \
			 after:$?",
			"T\nW:0\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print T; wait; print W:$?' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; echo \
			 after:$?",
			"T\nW:0\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print T; wait $p; print W:$?' USR1; { n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait; echo \
			 after:$?",
			"T\nW:7\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T; wait $p; print W:$?' USR1; { n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; \
			 echo after:$?",
			"T\nW:7\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'print T; wait %1; print W:$?' USR1; { n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; \
			 echo after:$?",
			"T\nW:7\nafter:7\n",
			"",
			0,
		),
		// Controls.
		(
			"(exit 4) & d=$!; trap 'print T; wait $d; print W:$?' USR1; { n=0; while (( n++ < 20000 \
			 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; wait $p; echo after:$?; \
			 kill -9 $p",
			"T\nW:4\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'print U2' USR2; trap 'print U1; wait; print inner:$?' USR1; { n=0; while (( n++ < \
			 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR2 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait; echo \
			 outer:$?",
			"U1\nU2\ninner:140\nouter:140\n",
			"",
			0,
		),
		(
			"trap 'print U2' USR2; trap 'print U1; wait $p; print inner:$?' USR1; { n=0; while (( \
			 n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR2 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; \
			 echo outer:$?",
			"U1\nU2\ninner:140\nouter:140\n",
			"",
			0,
		),
		(
			"trap 'print U2' USR2; trap 'print U1; wait %1; print inner:$?' USR1; { n=0; while (( \
			 n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR2 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; \
			 echo outer:$?",
			"U1\nU2\ninner:140\nouter:140\n",
			"",
			0,
		),
	]);
}

/// A function trap that `return`s non-zero inside `wait` sets zsh's error
/// flag, which abandons the script; the shell exits with the wait's
/// status: 138 when no child ended in the trap (the check as the wait wakes
/// comes first), else 0 without operands (the flag ends the wait's loop), and
/// for a job spec the status of the last job that ended. The control rows: a
/// trap action's own `return 3` leaves with 3, as do `INT` and `QUIT` function
/// traps, whose flag `zwaitjob` does not see.
#[test]
fn zsh_function_trap_returning_non_zero_inside_wait() {
	check(ModeId::Zsh, &[
		(
			"TRAPUSR1() { (:); return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 \
			 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait; echo after:$?",
			"",
			"",
			0,
		),
		(
			"TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait; echo after:$?",
			"T\n",
			"",
			138,
		),
		(
			"TRAPUSR1() { (:); return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 \
			 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait $!; echo after:$?",
			"",
			"",
			0,
		),
		(
			"TRAPUSR1() { (exit 6); return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; echo \
			 after:$?",
			"",
			"",
			6,
		),
		// Controls.
		(
			"trap 'print T; return 3' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 \
			 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait; echo after:$?",
			"T\n",
			"",
			3,
		),
		(
			"TRAPINT() { (exit 6); return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -INT $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; echo \
			 after:$?",
			"",
			"",
			3,
		),
		(
			"TRAPQUIT() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -QUIT $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; echo \
			 after:$?",
			"T\n",
			"",
			3,
		),
	]);
}

/// With the error flag set, zsh's `wait PID…` goes through the rest of its
/// operands and waits for none (`bin_fg`): the operand it waited for gives its
/// child's status if it ended, else the status of the last job that ended; a
/// pid of a child still running is skipped after a non-zero status, a finished
/// child gives its status, and a bad pid or job spec gives 127, with no
/// message. The control rows: an `INT` function trap leaves with 3 whatever the
/// operands.
#[test]
fn zsh_function_trap_error_flag_and_the_rest_of_the_operands() {
	check(ModeId::Zsh, &[
		(
			"TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; exit 0; } & p=$!; wait $p %99; echo after:$?",
			"T\n",
			"",
			127,
		),
		(
			"TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; exit 0; } & p=$!; wait $p %1; echo after:$?",
			"T\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; exit 0; } & p=$!; wait $p $p; echo after:$?",
			"T\n",
			"",
			138,
		),
		(
			"TRAPUSR1() { print T; return 3; }; (exit 5) & q=$!; { n=0; while (( n++ < 20000 )); do \
			 :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; exit 0; } & p=$!; wait $p $q; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; exit 0; } & p=$!; wait $p 99999; echo after:$?",
			"T\n",
			"",
			127,
		),
		(
			"TRAPUSR1() { (exit 6); return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; echo \
			 after:$?",
			"",
			"",
			6,
		),
		(
			"TRAPUSR1() { print x | (exit 6); return 3; }; { n=0; while (( n++ < 20000 )); do :; \
			 done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait \
			 $p; echo after:$?",
			"",
			"",
			6,
		),
		(
			"TRAPUSR1() { x=$(exit 6); return 3; }; (exit 2); { n=0; while (( n++ < 20000 )); do :; \
			 done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait \
			 $p; echo after:$?",
			"",
			"",
			2,
		),
		(
			"(exit 2) & q=$!; while kill -0 $q 2>/dev/null; do :; done; TRAPUSR1() { print T; return \
			 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < \
			 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; exit 0; } & p=$!; wait \
			 $p %1; echo after:$?",
			"T\n",
			"",
			2,
		),
		(
			"TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; n=0; \
			 while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; n=0; \
			 while (( n++ < 20000 )); do :; done; exit 0; } & r=$!; { n=0; while (( n++ < 20000 )); \
			 do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ \
			 < 20000 )); do :; done; exit 0; } & p=$!; wait $p $r; echo after:$?",
			"T\n",
			"",
			138,
		),
		// Controls.
		(
			"TRAPINT() { (exit 6); return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -INT $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; echo \
			 after:$?",
			"",
			"",
			3,
		),
		(
			"TRAPINT() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill -INT \
			 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; echo after:$?",
			"T\n",
			"",
			3,
		),
	]);
}

/// A job that the trap kills and waits out is gone when the outer wait goes
/// on: for a job spec zsh gives `lastval2`, the status of the last job that
/// ended, here one the trap ran: a `( )`, a pipeline (its last process), a job,
/// in a brace group or in a function; a `$( )` is no job. For the pid it gives
/// the child's own status (137). The control row: a job that ends by itself.
#[test]
fn zsh_wait_for_a_job_gone_in_the_trap_gives_the_last_job_status() {
	check(ModeId::Zsh, &[
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; (:); print T' USR1; { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; wait \
			 %1; echo after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; (exit 4); print T' USR1; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; \
			 wait %1; echo after:$?",
			"T\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; print x | (exit 6); print \
			 T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; \
			 done; } & p=$!; wait %1; echo after:$?",
			"T\nafter:6\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; (exit 3) & while kill -0 $! \
			 2>/dev/null; do :; done; print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR1 $$; while :; do :; done; } & p=$!; wait %1; echo after:$?",
			"T\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; (exit 6) | print x; print \
			 T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; \
			 done; } & p=$!; wait %1; echo after:$?",
			"x\nT\nafter:6\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; { (exit 6); }; print T' \
			 USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } \
			 & p=$!; wait %1; echo after:$?",
			"T\nafter:6\n",
			"",
			0,
		),
		(
			"f() { (exit 6); }; trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; f; print \
			 T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; \
			 done; } & p=$!; wait %1; echo after:$?",
			"T\nafter:6\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; x=$(exit 6); print T' USR1; \
			 { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } & \
			 p=$!; wait %1; echo after:$?",
			"T\nafter:137\n",
			"",
			0,
		),
		(
			"trap 'kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; (:); print T' USR1; { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; while :; do :; done; } & p=$!; wait \
			 $p; echo after:$?",
			"T\nafter:137\n",
			"",
			0,
		),
		// Control.
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; exit 4; } & wait %1; echo after:$?",
			"after:4\n",
			"",
			0,
		),
	]);
}

/// zsh's `wait PID…` takes one operand at a time: a pid of a child still
/// running is waited for only while the status so far is 0 (after 138 from
/// an interrupted one, or a finished child's non-zero status, it is
/// skipped); a job spec is always waited for; a bad job spec ends the
/// builtin with 127 at once, after the operands before it. The control rows
/// give the same value either way.
#[test]
fn zsh_wait_takes_its_operands_one_at_a_time() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; \
			 while (( n++ < 20000 )); do :; done; } & p=$!; { while kill -0 $p 2>/dev/null; do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; exit 5; } & wait $p %+; echo after:$?",
			"T\nafter:5\n",
			"",
			0,
		),
		(
			"(exit 5) & p1=$!; { while kill -0 $p1 2>/dev/null; do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; exit 3; } & wait $p1 $!; echo after:$?",
			"after:5\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; exit 3; } & wait %1 %9; echo after:$?",
			"after:127\n",
			"zsh:wait:1: %9: no such job\n",
			0,
		),
		// Controls.
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; \
			 while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; } & \
			 p=$!; { while kill -0 $p 2>/dev/null; do :; done; exit 5; } & wait $p $!; echo after:$?",
			"T\nafter:138\n",
			"",
			0,
		),
		(
			"(exit 5) & p1=$!; { while kill -0 $p1 2>/dev/null; do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; exit 3; } & wait $p1 %+; echo after:$?",
			"after:3\n",
			"",
			0,
		),
	]);
}

/// zsh's `wait %N` moves the current and previous jobs as `fg` does
/// (`bin_fg`): the job it waits for, if current, becomes the previous job, and
/// the previous job becomes current; once the job ends, it leaves the table and
/// there is no previous job. The control row: `%+` names the last job started.
#[test]
fn zsh_wait_for_a_job_moves_the_current_job() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; exit 4; } & { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; exit 5; } & wait %2 %+; echo after:$?",
			"T\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; exit 4; } & { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; exit 5; } & wait %2 %-; echo after:$?",
			"T\nafter:5\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; \
			 n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; \
			 n=0; while (( n++ < 20000 )); do :; done; exit 4; } & { n=0; while (( n++ < 20000 )); \
			 do :; done; exit 5; } & wait %2 %-; echo after:$?",
			"after:127\n",
			"zsh:wait:1: no previous job\n",
			0,
		),
		// Control.
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; \
			 n=0; while (( n++ < 20000 )); do :; done; exit 4; } & { n=0; while (( n++ < 20000 )); \
			 do :; done; exit 5; } & wait %+; echo after:$?",
			"after:5\n",
			"",
			0,
		),
	]);
}

/// After `wait %2` for the current job, `%+` names the job before it, which
/// `wait %+` waits for. An engine that names the ended job waits for ever, so
/// this row runs alone; `zsh_wait_for_a_job_moves_the_current_job` holds its
/// control.
#[test]
fn zsh_wait_for_the_job_current_after_a_wait() {
	check(ModeId::Zsh, &[(
		"{ n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; n=0; \
		 while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; n=0; while \
		 (( n++ < 20000 )); do :; done; exit 4; } & { n=0; while (( n++ < 20000 )); do :; done; \
		 exit 5; } & wait %2 %+; echo after:$?",
		"after:4\n",
		"",
		0,
	)]);
}

/// zsh's `wait` takes no options: it drops a first `--`, and `-n`, `-f` and
/// `-p` are job specs that name no job (127). The control row: `wait -- %1`.
#[test]
fn zsh_wait_takes_no_options() {
	check(ModeId::Zsh, &[
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; exit 3; } & wait -n; echo after:$?",
			"after:127\n",
			"zsh:wait:1: job not found: -n\n",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; exit 3; } & wait -f %1; echo after:$?",
			"after:127\n",
			"zsh:wait:1: job not found: -f\n",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; exit 3; } & wait -p x $!; echo after:$? x=$x",
			"after:127 x=\n",
			"zsh:wait:1: job not found: -p\n",
			0,
		),
		// Control.
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; exit 3; } & wait -- %1; echo after:$?",
			"after:3\n",
			"",
			0,
		),
	]);
}

/// zsh's `wait -` reads `-` as a number (`isanum`), pid 0, which is no child:
/// it says so and goes on to the next operand. An engine that waits for pid 0
/// waits for ever, so this row runs alone; `zsh_wait_takes_no_options` holds
/// its control.
#[test]
fn zsh_wait_dash_is_a_pid() {
	check(ModeId::Zsh, &[(
		"{ n=0; while (( n++ < 20000 )); do :; done; exit 3; } & wait - %1; echo after:$?",
		"after:3\n",
		"zsh:wait:1: pid 0 is not a child of this shell\n",
		0,
	)]);
}

/// zsh's `wait` without operands waits for each job in turn and returns
/// what the last one returned: after an interrupted job it goes on to the
/// next one still running, a job the trap started too, and ends with 0. A
/// job that finished before the wait began is not waited for, so 138 stays
/// (the control row).
#[test]
fn zsh_wait_without_operands_goes_on_to_the_next_job() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; \
			 while (( n++ < 20000 )); do :; done; } & p=$!; { while kill -0 $p 2>/dev/null; do :; \
			 done; exit 4; } & wait; echo after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T; { n=0; while (( n++ < 20000 )); do :; done; } &' USR1; { n=0; while (( \
			 n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; } \
			 & wait; echo after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		// Control.
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; } & \
			 p=$!; (exit 3) & q=$!; while kill -0 $q 2>/dev/null; do :; done; wait; echo after:$?",
			"T\nafter:138\n",
			"",
			0,
		),
	]);
}

/// bash's `wait` ends with 128 + the number of any trapped signal that
/// arrives while it waits (`wait_builtin`'s `wait_intr_buf`), whatever its
/// trap runs: these rows hold bash's `wait` as it was.
#[test]
fn bash_wait_ends_on_a_trapped_signal_whatever_its_trap_runs() {
	check(ModeId::Bash, &[
		(
			"trap '(:); echo T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; \
			 n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait $!; echo after:$?",
			"T\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'echo T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; \
			 while (( n++ < 20000 )); do :; done; exit 7; } & wait; echo after:$?",
			"T\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'x=$(echo hi); echo $x' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill \
			 -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & wait %1; echo after:$?",
			"hi\nafter:138\n",
			"",
			0,
		),
	]);
}
