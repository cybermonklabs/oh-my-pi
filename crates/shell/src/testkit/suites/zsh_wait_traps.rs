//! zsh runs the trap of a signal that arrives while the `wait` builtin
//! waits inside the wait. As the wait wakes it checks the last signal the
//! shell took, and ends with 128 + its number only if that signal is still
//! trapped (jobs.c `zwaitjob`, `waitforpid`): a child that ends while the trap
//! runs makes it `SIGCHLD`, as does an untrapped `SIGCHLD` or `SIGWINCH` sent
//! meanwhile, and the wait goes on. Reading the signal does not forget it; a
//! wait that blocks again waits for a new one. `wait` takes its operands one
//! at a time (`bin_fg`) and no options, and a job spec gives `lastval2`, the
//! status of the last job that ended. bash's `wait` ends on any trapped
//! signal. While zsh reads a `$( )`, a trapped signal runs its trap at once,
//! with the status from before the substitution; bash runs it once the
//! substitution is over. bash runs the traps pending together one after
//! another, in signal order. A native command or host tool that ends stands
//! in for a child that ends: bash counts it for its `CHLD` trap, and zsh
//! takes it as a `SIGCHLD` and keeps its status as `lastval2`. zsh takes a
//! pipeline job's status from its last process, `pipefail` or not. Expected
//! output comes from `zsh -f -c` 5.9 and `bash --norc --noprofile -c` 5.3.0,
//! the same values in 5 runs or more, but in the one test that says zsh
//! varies. The signal comes from a job after a count; where the wait must end
//! on it, the job then runs on until the script kills it, and where a child
//! must end inside the trap, the trap waits until that child is gone. No row
//! names a job by a number that a job started later could take: a pid or
//! `%+` names it. Every run of a row has a bound in turns, so a row that an
//! engine never ends fails at its bound instead of holding the test.

use std::sync::Arc;

use bstr::BString;

use crate::{
	bash::{CallOutcome, EventKind, EventMask, ModeId, Script, ShellApi, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// Every `(script, stdout, stderr, status)` row run in `mode` under each of
/// [`faults`]; the mismatches together.
fn check(mode: ModeId, rows: &[(&str, &str, &str, i32)]) {
	check_on(mode, "", FakeHost::new, rows);
}

/// The faults a row runs under, each with the turns it may take: plainly,
/// and with the shell externalized and restored after every 331st op and
/// after every 1009th; after every op too for a row with no count loop. A
/// count loop of 20000 takes some 10^5 ops and a snapshot takes about a
/// millisecond, so a snapshot after every op would hold such a row for
/// minutes. [`check_under`] adds the run after every op for a row with a
/// count loop whose run after every 331st op took at most 10 snapshots:
/// that run takes some 3500 at most. A run not done in its turns, or whose
/// every vproc waits with nothing to end the wait, is a mismatch at once.
fn faults(src: &str) -> Vec<(Fault, u64)> {
	let mut faults = vec![
		(Fault::None, 400),
		(Fault::Snapshot { every: 331 }, 30_000),
		(Fault::Snapshot { every: 1009 }, 10_000),
	];
	if !src.contains("while") {
		faults.push((Fault::Snapshot { every: 1 }, 30_000));
	}
	faults
}

/// [`check`] on the host `make` returns, which `with` names.
fn check_on(mode: ModeId, with: &str, make: fn() -> FakeHost, rows: &[(&str, &str, &str, i32)]) {
	check_under(mode, with, make, faults, rows);
}

/// [`check_on`] under the faults `under` gives each row. The shell reports
/// only `Restored` events: the rows read none, and the host keeps every
/// event it gets, so the default kinds would keep each command's events of
/// a run of 10^6 ops, and the units every restore announces again.
fn check_under(
	mode: ModeId,
	with: &str,
	make: fn() -> FakeHost,
	under: fn(&str) -> Vec<(Fault, u64)>,
	rows: &[(&str, &str, &str, i32)],
) {
	let argv0 = match mode {
		ModeId::Zsh => "zsh",
		ModeId::ZshSh => "sh",
		_ => "bash",
	};
	let mut bad = Vec::new();
	for &(src, out, err, status) in rows {
		let mut faults = under(src);
		let mut at = 0;
		while let Some(&(fault, turns)) = faults.get(at) {
			at += 1;
			let init = ShellInit { mode, argv0: argv0.into(), ..skeleton_init(&[]) };
			let host = make();
			let mut rig = Rig::new(host, init);
			rig.shell()
				.set_event_mask(EventMask::of(EventKind::Restored));
			let run = rig.run_turns(Script::command(src.as_bytes().to_vec()), fault, turns);
			let every_op = (Fault::Snapshot { every: 1 }, 30_000);
			if fault == (Fault::Snapshot { every: 331 })
				&& rig.snapshots <= 10
				&& !faults.contains(&every_op)
			{
				faults.push(every_op);
			}
			let st = match run {
				Ok(st) => st,
				Err(why) => {
					bad.push(format!("{src:?} ({fault:?}{with})\n  not done: {why:?}"));
					continue;
				},
			};
			let got = (
				String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
				String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
				st,
			);
			let (shell, host, store) = rig.parts();
			host.assert_no_leaks(shell, store);
			if got != (out.to_owned(), err.to_owned(), status) {
				bad.push(format!(
					"{src:?} ({fault:?}{with})\n  want {:?}\n  got  {got:?}",
					(out, err, status)
				));
			}
		}
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// A host whose `sleep` is a native command, pending for three polls, then
/// exiting with 0.
fn native_sleep() -> FakeHost {
	let mut host = FakeHost::new();
	host.countdown("sleep", 3, 0);
	host
}

/// A host whose `sleep` is a host tool that exits with 0.
fn tool_sleep() -> FakeHost {
	let mut host = FakeHost::new();
	host.tool("sleep", Arc::new(|_: &mut ShellApi<'_, '_>, _: &[BString]| CallOutcome::Exit(0)));
	host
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
/// itself). So does a trapped `SIGCHLD`: its trap runs only when a job ends
/// (`update_job`), here the job, once this trap is over.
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
/// the outer one too, 140 each. Those are the control rows. zsh's outer wait
/// without operands, or for a job spec, waits on the job's slot
/// (`zwaitjob`): a job the trap starts once the inner wait took the old job
/// has that slot, and the outer wait waits for it too (a job spec then gives
/// its status), and without operands for the jobs after it.
#[test]
fn zsh_wait_in_a_trap_inside_wait_1() {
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
	]);
}

/// More rows of [`zsh_wait_in_a_trap_inside_wait_1`].
#[test]
fn zsh_wait_in_a_trap_inside_wait_2() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T; wait %1; print W:$?' USR1; { n=0; while (( n++ < 20000 )); do :; done; \
			 kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; \
			 echo after:$?",
			"T\nW:7\nafter:7\n",
			"",
			0,
		),
		(
			"trap 'wait $p; print inner:$?; { n=0; while (( n++ < 20000 )); do :; done; print late; \
			 } & print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; \
			 while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait; print after:$?",
			"inner:7\nT\nlate\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'wait $p; print inner:$?; { n=0; while (( n++ < 20000 )); do :; done; print late1; \
			 } & r=$!; { while kill -0 $r 2>/dev/null; do :; done; print late2; } & print T' USR1; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); \
			 do :; done; exit 7; } & p=$!; wait; print after:$?",
			"inner:7\nT\nlate1\nlate2\nafter:0\n",
			"",
			0,
		),
	]);
}

/// More rows of [`zsh_wait_in_a_trap_inside_wait_1`].
#[test]
fn zsh_wait_in_a_trap_inside_wait_3() {
	check(ModeId::Zsh, &[
		(
			"trap 'wait %1; print inner:$?; { n=0; while (( n++ < 20000 )); do :; done; print late; \
			 } & print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; \
			 while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait; print after:$?",
			"inner:7\nT\nlate\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'wait $p; print inner:$?; { n=0; while (( n++ < 20000 )); do :; done; print late; \
			 } & print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; \
			 while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; print after:$?",
			"inner:7\nT\nlate\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'wait $p; print inner:$?; { n=0; while (( n++ < 20000 )); do :; done; print late; \
			 exit 3; } & print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; \
			 n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait %1; print after:$?",
			"inner:7\nT\nlate\nafter:3\n",
			"",
			0,
		),
	]);
}

/// More rows of [`zsh_wait_in_a_trap_inside_wait_1`].
#[test]
fn zsh_wait_in_a_trap_inside_wait_4() {
	check(ModeId::Zsh, &[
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
/// status: 138 when no child ended in the trap and no job is left after the
/// one it waited for (the check as the wait wakes comes first; a job after it,
/// one the trap started too, gives 0), else 0 without operands (the flag ends
/// the wait's loop), and for a job spec the status of the last job that ended.
/// The control rows: a trap action's own `return 3` leaves with 3, as do `INT`
/// and `QUIT` function traps, whose flag `zwaitjob` does not see.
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
		(
			"TRAPUSR1() { { n=0; while (( n++ < 20000 )); do :; done; } & print T; return 3; }; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); \
			 do :; done; exit 7; } & p=$!; wait; print after:$?",
			"T\n",
			"",
			0,
		),
		(
			"(exit 2); TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; \
			 done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; exit 0; } & p=$!; wait %1; echo after:$?",
			"T\n",
			"",
			138,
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
/// child gives its status once (`getbgstatus` forgets it, for the operand it
/// waited for too), and a bad pid, a pid whose status was read, or a bad job
/// spec gives 127, with no message. The control rows: an `INT` function trap
/// leaves with 3 whatever the operands, and a finished child's pid given once
/// gives its status.
#[test]
fn zsh_function_trap_error_flag_and_the_rest_of_the_operands_1() {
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
	]);
}

/// More rows of
/// [`zsh_function_trap_error_flag_and_the_rest_of_the_operands_1`].
#[test]
fn zsh_function_trap_error_flag_and_the_rest_of_the_operands_2() {
	check(ModeId::Zsh, &[
		(
			"(exit 2) & q=$!; while kill -0 $q 2>/dev/null; do :; done; TRAPUSR1() { print T; return \
			 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < \
			 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; exit 0; } & p=$!; wait \
			 $p %+; echo after:$?",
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
		(
			"(exit 5) & d=$!; while kill -0 $d 2>/dev/null; do :; done; TRAPUSR1() { print T; return \
			 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < \
			 20000 )); do :; done; exit 7; } & p=$!; wait $p $d $d; print after:$?",
			"T\n",
			"",
			127,
		),
		(
			"(exit 2); TRAPUSR1() { print T; return 3; }; { n=0; while (( n++ < 20000 )); do :; \
			 done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; exit 0; } & p=$!; wait $p %1; echo after:$?",
			"T\n",
			"",
			2,
		),
		(
			"TRAPUSR1() { kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; print T; return 3; \
			 }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 \
			 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p $p; \
			 print after:$?",
			"T\n",
			"",
			127,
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
		(
			"(exit 5) & d=$!; while kill -0 $d 2>/dev/null; do :; done; TRAPUSR1() { print T; return \
			 3; }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < \
			 20000 )); do :; done; exit 7; } & p=$!; wait $p $d; print after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { kill -9 $p; while kill -0 $p 2>/dev/null; do :; done; print T; return 3; \
			 }; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 \
			 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; \
			 print after:$?",
			"T\n",
			"",
			137,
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
/// skipped); a job spec is always waited for, the job a trap started as the
/// current job too; a bad job spec ends the builtin with 127 at once, after the
/// operands before it. The control rows give the same value either way; in the
/// last, the pid of a finished child given twice is no child the second time
/// (127).
#[test]
fn zsh_wait_takes_its_operands_one_at_a_time_1() {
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
	]);
}

/// More rows of [`zsh_wait_takes_its_operands_one_at_a_time_1`].
#[test]
fn zsh_wait_takes_its_operands_one_at_a_time_2() {
	check(ModeId::Zsh, &[
		(
			"trap '{ n=0; while (( n++ < 20000 )); do :; done; exit 5; } & print T' USR1; { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; } & p=$!; wait $p %+; echo after:$?",
			"T\nafter:5\n",
			"",
			0,
		),
		(
			"trap '{ n=0; while (( n++ < 20000 )); do :; done; exit 5; } & print T' USR1; { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; } & p=$!; wait $p %9; echo after:$?",
			"T\nafter:127\n",
			"zsh:wait:1: %9: no such job\n",
			0,
		),
		(
			"(exit 2); TRAPUSR1() { print T; return 0; }; { n=0; while (( n++ < 20000 )); do :; \
			 done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < \
			 20000 )); do :; done; exit 0; } & p=$!; wait $p %1; echo after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"trap '{ n=0; while (( n++ < 20000 )); do :; done; exit 5; } & print T' USR1; { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; n=0; while (( n++ < 20000 )); do :; done; exit 6; } & p=$!; wait %+ %+; echo \
			 after:$?",
			"T\nafter:5\n",
			"",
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
		(
			"(exit 5) & d=$!; while kill -0 $d 2>/dev/null; do :; done; wait $d $d 2>/dev/null; \
			 print after:$?",
			"after:127\n",
			"",
			0,
		),
	]);
}

/// zsh's `wait %N` moves the current and previous jobs as `fg` does
/// (`bin_fg`): the job it waits for, if current, becomes the previous job, and
/// the previous job becomes current; once the job ends, it leaves the table and
/// there is no previous job. A job that ended meanwhile has left the table too:
/// with none left, `%+` names no current job. The control row: `%+` names the
/// last job started.
#[test]
fn zsh_wait_for_a_job_moves_the_current_job_1() {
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
	]);
}

/// More rows of [`zsh_wait_for_a_job_moves_the_current_job_1`].
#[test]
fn zsh_wait_for_a_job_moves_the_current_job_2() {
	check(ModeId::Zsh, &[
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; \
			 n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; \
			 n=0; while (( n++ < 20000 )); do :; done; exit 4; } & { n=0; while (( n++ < 20000 )); \
			 do :; done; exit 5; } & wait %2 %-; echo after:$?",
			"after:127\n",
			"zsh:wait:1: no previous job\n",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; n=0; while (( n++ < 20000 )); do :; done; \
			 n=0; while (( n++ < 20000 )); do :; done; exit 4; } & { n=0; while (( n++ < 20000 )); \
			 do :; done; exit 5; } & wait %1 %+; echo after:$?",
			"after:127\n",
			"zsh:wait:1: no current job\n",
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
/// `wait %+` waits for. An engine that names the ended job waits for ever,
/// which the row's bound turns into a failure;
/// `zsh_wait_for_a_job_moves_the_current_job_2` holds its control.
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

/// A trapped signal that arrives while zsh reads a `$( )` runs its trap at
/// once (exec.c `readoutput`), and one that arrives once the output is over
/// runs before `getoutput` sets `$?` (`waitforpid`): the trap sees the status
/// from before the substitution, or from the one before it in the same
/// command, wherever the substitution is (words, an assignment, `case`, `for`,
/// `repeat`, `(( ))`, an arithmetic `for` header, a redirection, a function).
/// A trap error or a status the trap leaves does not change `$?`. The control
/// rows: a `( )` the shell waits for as a job runs the trap once the job has
/// ended, with its status.
#[test]
fn zsh_trap_runs_while_the_shell_reads_a_command_substitution() {
	check(ModeId::Zsh, &[
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(kill -USR1 $$; exit 4); echo after:$?",
			"T:3\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; exit 4); echo after:$?",
			"T:3\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(exec >&-; kill -USR1 $$; n=0; while (( n++ < 20000 \
			 )); do :; done; exit 4); echo after:$?",
			"T:3\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); echo x$(kill -USR1 $$; exit 4)y; echo after:$?",
			"T:3\nxy\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); case $(kill -USR1 $$; exit 4) in *) echo in:$?;; esac; \
			 echo after:$?",
			"T:3\nin:4\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(kill -USR1 $$; exit 4) y=$(exit 5); echo after:$?",
			"T:3\nafter:5\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(exit 5) y=$(kill -USR1 $$; exit 4); echo after:$?",
			"T:5\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=`kill -USR1 $$; exit 4`; echo after:$?",
			"T:3\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); (( $(kill -USR1 $$; echo 0; exit 4) )); echo after:$?",
			"T:3\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); for (( i = $(kill -USR1 $$; echo 0; exit 4); i < 1; \
			 i++ )); do echo body:$?; done; echo after:$?",
			"T:3\nbody:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); repeat $(kill -USR1 $$; echo 1; exit 4) echo body:$?; \
			 echo after:$?",
			"T:3\nbody:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); if [ -z \"$(kill -USR1 $$; exit 4)\" ]; then echo \
			 then:$?; fi; echo after:$?",
			"T:3\nthen:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(y=$(kill -USR1 $$; exit 4); exit 5); echo after:$?",
			"T:3\nafter:5\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); : > /dev/null$(kill -USR1 $$; exit 4); echo after:$?",
			"T:3\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); for x in $(kill -USR1 $$; echo a; exit 4); do echo \
			 body:$?; done; echo after:$?",
			"T:3\nbody:4\nafter:0\n",
			"",
			0,
		),
		(
			"f() { x=$(kill -USR1 $$; exit 4); echo f:$?; }; trap 'echo T:$?' USR1; (exit 3); f; \
			 echo after:$?",
			"T:3\nf:4\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; (exit 9)' USR1; (exit 3); x=$(kill -USR1 $$; exit 4); echo after:$?",
			"T:3\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; (exit 3); x=$(kill -USR1 $$; exit 4); echo after:$?",
			"after:4\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"TRAPUSR1() { echo T:$? }; (exit 3); x=$(kill -USR1 $$; exit 4); echo after:$?",
			"T:3\nafter:4\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T:$?; return 1 }; (exit 3); x=$(kill -USR1 $$; exit 4); echo after:$?",
			"T:3\n",
			"",
			1,
		),
		// Controls.
		(
			"trap 'echo T:$?' USR1; (exit 3); (kill -USR1 $$; exit 4); echo after:$?",
			"T:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); (kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; exit 4); echo after:$?",
			"T:4\nafter:4\n",
			"",
			0,
		),
		(
			"(exit 3); for (( i = $(echo 0; exit 4); i < 1; i++ )); do echo body:$?; done; echo \
			 after:$?",
			"body:0\nafter:0\n",
			"",
			0,
		),
	]);
}

/// zsh runs its `CHLD` trap as a job ends (jobs.c `update_job` calls
/// `dotrap`, which no wait queues): a job that ends while zsh reads a `$( )`
/// or waits for a `( )` runs the trap at once, with the status from before.
/// The job runs until the substitution or the subshell signals it, and that one
/// waits until the job is gone. The control row: a `$( )` alone is no job.
#[test]
fn zsh_chld_trap_runs_as_the_job_ends() {
	check(ModeId::Zsh, &[
		(
			"trap 'echo C:$?' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; false; \
			 x=$(kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:1\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; false; \
			 (kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:1\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?; false' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; \
			 x=$(kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:0\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; { trap \
			 'exit 0' USR2; while :; do :; done; } & q=$!; false; x=$(kill -USR2 $p $q; while kill \
			 -0 $p 2>/dev/null || kill -0 $q 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:1\nC:1\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?' CHLD; for i in 1 2 3; do { trap 'exit 0' USR2; while :; do :; done; } \
			 & p=$!; false; x=$(kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); \
			 done; echo after:$?",
			"C:1\nC:1\nC:1\nafter:4\n",
			"",
			0,
		),
		// Control.
		("trap 'echo C:$?' CHLD; false; x=$(exit 4); echo after:$?", "after:4\n", "", 0),
	]);
}

/// bash runs its `CHLD` trap once for each child it counted, one run after
/// another (`run_sigchld_trap`): a run sees the `$?` the run before it left,
/// and `$?` comes back once the last run is over. Here a job ends while the
/// shell reads a `$( )` or waits for a `( )`, so both children are counted
/// when the trap runs. The control row: one child.
#[test]
fn bash_chld_trap_runs_see_the_status_the_run_before_left() {
	check(ModeId::Bash, &[
		(
			"trap 'echo C:$?' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; false; \
			 x=$(kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:4\nC:0\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; false; \
			 (kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:4\nC:0\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?; false' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; \
			 x=$(kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:4\nC:1\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?' CHLD; { trap 'exit 0' USR2; while :; do :; done; } & p=$!; { trap \
			 'exit 0' USR2; while :; do :; done; } & q=$!; false; x=$(kill -USR2 $p $q; while kill \
			 -0 $p 2>/dev/null || kill -0 $q 2>/dev/null; do :; done; exit 4); echo after:$?",
			"C:4\nC:0\nC:0\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?' CHLD; for i in 1 2 3; do { trap 'exit 0' USR2; while :; do :; done; } \
			 & p=$!; false; x=$(kill -USR2 $p; while kill -0 $p 2>/dev/null; do :; done; exit 4); \
			 done; echo after:$?",
			"C:4\nC:0\nC:4\nC:0\nC:4\nC:0\nafter:4\n",
			"",
			0,
		),
		// Control.
		("trap 'echo C:$?' CHLD; false; x=$(exit 4); echo after:$?", "C:4\nafter:4\n", "", 0),
	]);
}

/// bash runs the trap of a signal that arrives while it reads a `$( )` once
/// the substitution is over, with its status: these rows hold bash as it
/// was.
#[test]
fn bash_trap_waits_until_the_command_substitution_is_over() {
	check(ModeId::Bash, &[
		// Controls.
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(kill -USR1 $$; exit 4); echo after:$?",
			"T:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(exec >&-; kill -USR1 $$; n=0; while (( n++ < 20000 \
			 )); do :; done; exit 4); echo after:$?",
			"T:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); echo x$(kill -USR1 $$; exit 4)y; echo after:$?",
			"xy\nT:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); case $(kill -USR1 $$; exit 4) in *) echo in:$?;; esac; \
			 echo after:$?",
			"T:4\nin:4\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; (exit 3); x=$(exit 5) y=$(kill -USR1 $$; exit 4); echo after:$?",
			"T:4\nafter:4\n",
			"",
			0,
		),
	]);
}

/// bash runs the traps pending at a check one after another, in signal
/// order, each to its end and each with the `$?` from before the check
/// (`run_pending_traps`). Inside a trap it checks again only once a signal
/// came since (`catch_flag`), and that check runs every trap then pending,
/// inside the trap: a trap pending from before too. Here the signals come
/// while the shell reads a `$( )` or waits for a `( )`, and the first trap
/// forks, reads a `$( )` or sends a signal. The control row: a signal sent
/// inside a trap runs its trap there.
#[test]
fn bash_traps_pending_together_run_one_after_another() {
	check(ModeId::Bash, &[
		(
			"trap 'echo T1:$?' USR1; trap 'echo T2:$?' USR2; (exit 3); x=$(kill -USR1 $$; kill -USR2 \
			 $$; exit 4); echo after:$?",
			"T1:4\nT2:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T1a:$?; echo T1b:$?' USR1; trap 'echo T2:$?' USR2; (exit 3); x=$(kill -USR1 \
			 $$; kill -USR2 $$; exit 4); echo after:$?",
			"T1a:4\nT1b:0\nT2:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T1a:$?; echo T1b:$?' USR1; trap 'echo T2:$?' USR2; (exit 3); x=$(kill -USR2 \
			 $$; kill -USR1 $$; exit 4); echo after:$?",
			"T1a:4\nT1b:0\nT2:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T1a:$?; echo T1b:$?' USR1; trap 'echo T2:$?' USR2; (kill -USR1 $$; kill \
			 -USR2 $$; exit 4); echo after:$?",
			"T1a:4\nT1b:0\nT2:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T1a:$?; (:); echo T1b:$?' USR1; trap 'echo T2:$?' USR2; (kill -USR1 $$; kill \
			 -USR2 $$; exit 4); echo after:$?",
			"T1a:4\nT1b:0\nT2:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T1a:$?; y=$(:); echo T1b:$?' USR1; trap 'echo T2:$?' USR2; (kill -USR1 $$; \
			 kill -USR2 $$; exit 4); echo after:$?",
			"T1a:4\nT1b:0\nT2:4\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T1a:$?; kill -HUP $$; echo T1b:$?' USR1; trap 'echo T2:$?' USR2; trap 'echo \
			 H:$?' HUP; (exit 3); x=$(kill -USR2 $$; kill -USR1 $$; exit 4); echo after:$?",
			"T1a:4\nH:0\nT2:0\nT1b:0\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo T1a:$?; kill -USR2 $$; echo T1b:$?' USR1; trap 'echo T2:$?' USR2; trap 'echo \
			 H:$?' HUP; (exit 3); x=$(kill -HUP $$; kill -USR1 $$; exit 4); echo after:$?",
			"H:4\nT1a:4\nT2:0\nT1b:0\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'echo C:$?' CHLD; trap 'echo T1a:$?; echo T1b:$?' USR1; (exit 3); x=$(kill -USR1 \
			 $$; exit 4); echo after:$?",
			"C:3\nT1a:4\nT1b:0\nC:4\nafter:4\n",
			"",
			0,
		),
		// Control.
		(
			"trap 'echo T1a:$?; kill -USR2 $$; echo T1b:$?' USR1; trap 'echo T2:$?' USR2; (exit 3); \
			 kill -USR1 $$; echo after:$?",
			"T1a:0\nT2:0\nT1b:0\nafter:0\n",
			"",
			0,
		),
	]);
}

/// zsh takes the status of a job whose whole command is a pipeline from its
/// last process (jobs.c `update_job`): its process runs the last stage itself
/// (exec.c `last1`), or under sh emulation forks it, so `wait` for the job,
/// by spec or by pid, gives that stage's status under `pipefail` too. The
/// control rows: the last stage fails; a `{ }` or `( )` job that runs the
/// pipeline in it gives the `pipefail` status; no `pipefail`; a foreground
/// pipeline under sh emulation.
#[test]
fn zsh_pipeline_job_ends_with_its_last_stage_status() {
	check(ModeId::Zsh, &[
		(
			"setopt pipefail; (exit 3) | { n=0; while (( n++ < 20000 )); do :; done; } & wait %1; \
			 print $?",
			"0\n",
			"",
			0,
		),
		(
			"setopt pipefail; (exit 3) | { n=0; while (( n++ < 20000 )); do :; done; } & wait $!; \
			 print $?",
			"0\n",
			"",
			0,
		),
		(
			"setopt pipefail; (exit 3) | { n=0; while (( n++ < 20000 )); do :; done; } & wait %+; \
			 print $?",
			"0\n",
			"",
			0,
		),
		(
			"setopt pipefail; (exit 3) | (exit 5) | { n=0; while (( n++ < 20000 )); do :; done; } & \
			 wait %1; print $?",
			"0\n",
			"",
			0,
		),
		(
			"emulate sh; setopt pipefail; (exit 3) | { n=0; while [ $n -lt 20000 ]; do n=$((n+1)); \
			 done; } & wait %1; echo $?",
			"0\n",
			"",
			0,
		),
		(
			"emulate sh; setopt pipefail; (exit 3) | { n=0; while [ $n -lt 20000 ]; do n=$((n+1)); \
			 done; } & wait $!; echo $?",
			"0\n",
			"",
			0,
		),
		// Controls.
		(
			"setopt pipefail; : | { n=0; while (( n++ < 20000 )); do :; done; exit 4; } & wait %1; \
			 print $?",
			"4\n",
			"",
			0,
		),
		(
			"setopt pipefail; { (exit 3) | { n=0; while (( n++ < 20000 )); do :; done; }; } & wait \
			 %1; print $?",
			"3\n",
			"",
			0,
		),
		(
			"setopt pipefail; ( (exit 3) | { n=0; while (( n++ < 20000 )); do :; done; } ) & wait \
			 %1; print $?",
			"3\n",
			"",
			0,
		),
		(
			"(exit 3) | { n=0; while (( n++ < 20000 )); do :; done; } & wait %1; print $?",
			"0\n",
			"",
			0,
		),
		(
			"emulate sh; setopt pipefail; : | { n=0; while [ $n -lt 20000 ]; do n=$((n+1)); done; \
			 exit 4; } & wait %1; echo $?",
			"4\n",
			"",
			0,
		),
		(
			"emulate sh; (exit 3) | { n=0; while [ $n -lt 20000 ]; do n=$((n+1)); done; } & wait %1; \
			 echo $?",
			"0\n",
			"",
			0,
		),
		("emulate sh; setopt pipefail; (exit 3) | (exit 0); echo $?", "3\n", "", 0),
	]);
}

/// zsh started as `sh` forks the last stage of a job's pipeline too, and
/// takes the job's status from that last process (jobs.c `update_job`)
/// under `pipefail`. The control rows: a foreground pipeline and a `{ }` job
/// that runs the pipeline in it give the `pipefail` status.
#[test]
fn zsh_as_sh_pipeline_job_ends_with_its_last_stage_status() {
	check(ModeId::ZshSh, &[
		("set -o pipefail; (exit 3) | : & wait $!; echo a:$?", "a:0\n", "", 0),
		// Controls.
		("set -o pipefail; (exit 3) | :; echo f:$?", "f:3\n", "", 0),
		("set -o pipefail; { (exit 3) | :; } & wait $!; echo g:$?", "g:3\n", "", 0),
	]);
}

/// zsh's `lastval2` is the status of the last process of the job that
/// ended last (jobs.c `update_job`), `pipefail` or not: of a pipeline, the
/// `( )` its last stage forks, else its last forked stage, not a last stage
/// the shell runs itself. Here the trap waits until the job is gone, then
/// runs a pipeline, so `wait` for the job spec gives the pipeline's
/// `lastval2`. The control rows: a `( )` alone; a `$( )` is no job, so
/// `lastval2` stays the job's.
#[test]
fn zsh_lastval2_is_the_status_of_the_last_process_of_the_job() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; (exit 3) | (exit 0) | :; print \
			 T2' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; \
			 wait %+; print after:$?",
			"T\nT2\nafter:0\n",
			"",
			0,
		),
		(
			"setopt pipefail; trap 'print T; while kill -0 $p 2>/dev/null; do :; done; (exit 3) | \
			 (exit 0) | :; print T2' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 \
			 $$; exit 4; } & p=$!; wait %+; print after:$?",
			"T\nT2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; (exit 3) | :; print T2' USR1; \
			 { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait %+; \
			 print after:$?",
			"T\nT2\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; : | (exit 3); print T2' USR1; \
			 { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait %+; \
			 print after:$?",
			"T\nT2\nafter:3\n",
			"",
			0,
		),
		(
			"setopt pipefail; trap 'print T; while kill -0 $p 2>/dev/null; do :; done; (exit 3) | \
			 (exit 0); print T2' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; \
			 exit 4; } & p=$!; wait %+; print after:$?",
			"T\nT2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; (exit 3) | (exit 0); print T2' \
			 USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait \
			 %+; print after:$?",
			"T\nT2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; (exit 0) | (exit 3) | :; print \
			 T2' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; \
			 wait %+; print after:$?",
			"T\nT2\nafter:3\n",
			"",
			0,
		),
		// Controls.
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; (exit 5); print T2' USR1; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait %+; \
			 print after:$?",
			"T\nT2\nafter:5\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; x=$(exit 5); print T2' USR1; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait %+; \
			 print after:$?",
			"T\nT2\nafter:4\n",
			"",
			0,
		),
	]);
}

/// zsh runs a `( )` that is the whole body of a job in the job's own
/// process, so the subshell's end is the job's, as the end of a `{ }` job's
/// body is. Here the job signals the shell and then ends. zsh 5.9 itself
/// varies: the job's `SIGCHLD` comes during the trap or after it (in 20 runs
/// the `( )` rows gave 0 or 3 in 13 and 15, 138 in the rest; the `{ }` rows
/// 15 and 15). The rows hold the common value, which this shell gives for
/// both forms. The control rows: the `{ }` jobs.
#[test]
fn zsh_job_subshell_body_ends_with_the_job() {
	check(ModeId::Zsh, &[
		(
			"trap 'print T' USR1; ( n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$ ) & \
			 wait; print after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T' USR1; ( n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 3 \
			 ) & wait $!; print after:$?",
			"T\nafter:3\n",
			"",
			0,
		),
		// Controls.
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; } & \
			 wait; print after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T' USR1; { n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 3; \
			 } & wait $!; print after:$?",
			"T\nafter:3\n",
			"",
			0,
		),
	]);
}

/// A native command or a host tool stands in for the program bash would run,
/// so bash counts its end for the `CHLD` trap as a child's, in a function or
/// a trap too, and runs the trap once the command is over. The control rows:
/// no trap, the trap reset.
#[test]
fn bash_chld_trap_counts_a_native_command_that_ends() {
	let rows = &[
		("trap 'echo C:$?' CHLD; false; sleep 0.6; echo after:$?", "C:0\nafter:0\n", "", 0),
		(
			"trap 'echo C:$?' CHLD; false; sleep 0.1; sleep 0.1; echo after:$?",
			"C:0\nC:0\nafter:0\n",
			"",
			0,
		),
		("trap 'echo C:$?' CHLD; sleep 0.1 && echo ok; echo after:$?", "C:0\nok\nafter:0\n", "", 0),
		(
			"trap 'echo C:$?' CHLD; f() { sleep 0.1; return 3; }; f; echo after:$?",
			"C:0\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'echo T; sleep 0.1; echo T2' USR1; trap 'echo C:$?' CHLD; kill -USR1 $$; echo \
			 after:$?",
			"T\nC:0\nT2\nafter:0\n",
			"",
			0,
		),
		// Controls.
		("sleep 0.1; echo after:$?", "after:0\n", "", 0),
		("trap 'echo C:$?' CHLD; trap - CHLD; sleep 0.1; echo after:$?", "after:0\n", "", 0),
	];
	check_on(ModeId::Bash, " with a native `sleep`", native_sleep, rows);
	check_on(ModeId::Bash, " with a tool `sleep`", tool_sleep, rows);
}

/// A native command or a host tool stands in for the program zsh would run:
/// zsh runs no `CHLD` trap for its foreground job, but the end makes the last
/// signal `SIGCHLD` and sets `lastval2`. So a `wait` whose trap runs one goes
/// on, and `wait` for a job spec then gives the command's status. The control
/// rows: the trap runs none; the job ends in the trap; no `CHLD` trap runs for
/// it, in a trap either.
#[test]
fn zsh_native_command_that_ends_is_a_child_that_ends() {
	let rows = &[
		(
			"trap 'print T; sleep 0.1' USR1; { kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; \
			 done; exit 4; } & wait $!; print after:$?",
			"T\nafter:4\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; sleep 0.1; print T2' USR1; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait %+; \
			 print after:$?",
			"T\nT2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; sleep 0.1; print T2' USR1; { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait $p; \
			 print after:$?",
			"T\nT2\nafter:4\n",
			"",
			0,
		),
		// Controls.
		(
			"trap 'print T' USR1; { kill -USR1 $$; n=0; while (( n++ < 20000 )); do :; done; exit 4; \
			 } & wait $!; print after:$?",
			"T\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'print T; while kill -0 $p 2>/dev/null; do :; done; print T2' USR1; { n=0; while \
			 (( n++ < 20000 )); do :; done; kill -USR1 $$; exit 4; } & p=$!; wait %+; print after:$?",
			"T\nT2\nafter:4\n",
			"",
			0,
		),
		("trap 'echo C:$?' CHLD; false; sleep 0.6; echo after:$?", "after:0\n", "", 0),
		("trap 'echo C:$?' CHLD; false; sleep 0.1; sleep 0.1; echo after:$?", "after:0\n", "", 0),
		("trap 'echo C:$?' CHLD; sleep 0.1 && echo ok; echo after:$?", "ok\nafter:0\n", "", 0),
		("trap 'echo C:$?' CHLD; f() { sleep 0.1; return 3; }; f; echo after:$?", "after:3\n", "", 0),
		(
			"trap 'echo T; sleep 0.1; echo T2' USR1; trap 'echo C:$?' CHLD; kill -USR1 $$; echo \
			 after:$?",
			"T\nT2\nafter:0\n",
			"",
			0,
		),
		("sleep 0.1; echo after:$?", "after:0\n", "", 0),
		("trap 'echo C:$?' CHLD; trap - CHLD; sleep 0.1; echo after:$?", "after:0\n", "", 0),
	];
	check_on(ModeId::Zsh, " with a native `sleep`", native_sleep, rows);
	check_on(ModeId::Zsh, " with a tool `sleep`", tool_sleep, rows);
}

/// zsh's `wait %N` continues a stopped job (`bin_fg`: `makerunning`, then
/// `killjb(SIGCONT)`) and waits for its end; `wait PID` of a stopped job's
/// process continues the job, and waits for the process to end while it is
/// stopped (`waitforpid`); a script's `wait` without operands waits for a
/// stopped job until something else continues it (`zwaitjob` skips one only
/// in an interactive shell). zsh keeps a status for each stop (128 + the
/// signal) and continue (255) of a background job's process, and then its
/// end's (`addbgstatus`): `wait PID` reads the first one left and forgets it
/// (`getbgstatus`), so a job stopped once gives 147, then 255, then its
/// status, then 127 (no child). The control rows: jobs never stopped.
#[test]
fn zsh_wait_continues_a_stopped_job_1() {
	check(ModeId::Zsh, &[
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; wait %1; print w:$?",
			"J\nw:7\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; wait %1 %1; print w:$?",
			"J\nw:127\n",
			"zsh:wait:1: %1: no such job\n",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; wait %1; print w:$?; wait $p; print a:$?; \
			 wait $p; print b:$?; wait $p; print c:$?",
			"J\nw:7\na:147\nb:255\nc:7\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; wait $p; print a:$?; wait $p; print b:$?; \
			 wait $p; print c:$?",
			"J\na:147\nb:255\nc:7\n",
			"",
			0,
		),
	]);
}

/// More rows of [`zsh_wait_continues_a_stopped_job_1`].
#[test]
fn zsh_wait_continues_a_stopped_job_2() {
	check(ModeId::Zsh, &[
		(
			"setopt posixbuiltins; { n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & \
			 p=$!; kill -STOP $p; n=0; while (( n++ < 20000 )); do :; done; wait $p; print a:$?; \
			 wait $p; print b:$?; wait $p; print c:$?; wait $p; print d:$?",
			"J\na:147\nb:255\nc:7\nd:127\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; kill -CONT $p; wait $p; print a:$?; wait $p; \
			 print b:$?; wait $p; print c:$?",
			"J\na:147\nb:255\nc:7\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; kill -CONT $p; wait %1; print w:$?",
			"J\nw:7\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; ( n=0; while (( n++ < 20000 )); do :; done; \
			 kill -CONT $p ) & wait; print w:$?",
			"J\nw:0\n",
			"",
			0,
		),
	]);
}

/// More rows of [`zsh_wait_continues_a_stopped_job_1`].
#[test]
fn zsh_wait_continues_a_stopped_job_3() {
	check(ModeId::Zsh, &[
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; jobs; wait %1; print w:$?; jobs",
			"[1]  + suspended (signal)  { n=0 ; while (( n++ < 20000 )); do; :; done; print J; exit \
			 7; }\nJ\nw:7\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; kill -CONT %1; wait $p; print a:$?; wait $p; \
			 print b:$?",
			"J\na:147\nb:255\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; kill -STOP $p; \
			 n=0; while (( n++ < 20000 )); do :; done; wait $p $p $p; print a:$?",
			"J\na:7\n",
			"",
			0,
		),
		// Controls.
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; exit 7; } & p=$!; wait $p; print a:$?",
			"a:7\n",
			"",
			0,
		),
		(
			"{ n=0; while (( n++ < 20000 )); do :; done; print J; exit 7; } & p=$!; wait %1; print \
			 w:$?",
			"J\nw:7\n",
			"",
			0,
		),
	]);
}

/// The bound of [`check`] fires: a row that never ends is a mismatch, not
/// done after its turns, plainly and under snapshots.
#[test]
fn a_row_that_never_ends_fails_at_its_bound() {
	let run = std::panic::catch_unwind(|| {
		check_under(
			ModeId::Zsh,
			"",
			FakeHost::new,
			|_| vec![(Fault::None, 50), (Fault::Snapshot { every: 331 }, 50)],
			&[("while :; do :; done", "", "", 0)],
		);
	});
	let msg = run
		.expect_err("a row that never ends fails")
		.downcast::<String>()
		.expect("a message");
	assert_eq!(msg.matches("not done: Turns(50)").count(), 2, "{msg}");
}
