//! `break` and `continue` in a trap action leave the loops of the code the trap
//! interrupted, and end the trap as its end does; a `break` or `continue` in a
//! loop test ends the loop by the test's status, and one under `!` has its
//! status inverted; bash's `wait` that a trapped signal ends returns 128 + the
//! signal's number before the trap runs; a zsh DEBUG trap that fails keeps `$?`
//! and `ERR_EXIT` as they were. An arithmetic `for`'s expressions leave `$?`
//! alone; bash names a loop or `case` header, and an arithmetic `for`
//! expression as expanded, in `BASH_COMMAND`; a bash DEBUG trap's `break` in a
//! pipeline starts the stages up to its own, which the next simple command
//! waits for, and its own stage runs no function body; signals that end a bash
//! `wait` together run the trap of the highest one; zsh runs its EXIT trap
//! where its last list ends, inside a `for` on its last word; a bash trap's
//! action leaves `PIPESTATUS` as it found it. Expected output comes from `bash
//! --norc --noprofile -c` 5.3.0 and `zsh -f -c` 5.9, the same values in every
//! run (3 runs, 5 for the `wait` rows). Where bash 5.3.15 (the Debian build) or
//! 5.2.37 printed something else, a comment on the row gives its output.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// Most turns a row takes when restored after every op or every third
/// (each turn at most that many ops); one still running then is a
/// mismatch, not a hang. The longest row here restores 202 times (after
/// every op), in about twice as many turns. A row that does not end (two
/// `sleep` jobs that take the one op of each turn in turn, without the
/// retry of a restored wait) stops at this bound before the events that
/// the fake host keeps take gigabytes.
const TURNS: u64 = 5_000;

/// [`TURNS`] for a row run plainly, whose turns each run up to the default
/// budget of ops: a row takes one turn, and one more for each time every
/// vproc waits (a `sleep`). A row that loops for ever without the change
/// (an arithmetic `for` whose test the DEBUG trap skips) stops after some
/// million ops, before its output takes gigabytes.
const PLAIN_TURNS: u64 = 200;

/// Every `(script, stdout, stderr, status)` row run in `mode` plainly and
/// with the shell externalized and restored after every op and after every
/// third; the mismatches together. A row's `sleep` is the fake host's, on its
/// virtual clock ([`FakeHost::with_sleep`]): the jobs a row orders by their
/// sleeps end in that order, with no real wait.
fn check(mode: ModeId, rows: &[(&str, &str, &str, i32)]) {
	let argv0 = if mode == ModeId::Zsh { "zsh" } else { "bash" };
	let mut bad = Vec::new();
	for &(src, out, err, status) in rows {
		for (every, fault) in
			[(0, Fault::None), (1, Fault::Snapshot { every: 1 }), (3, Fault::Snapshot { every: 3 })]
		{
			let init = ShellInit { mode, argv0: argv0.into(), ..skeleton_init(&[]) };
			let mut rig = Rig::new(FakeHost::new().with_sleep(), init);
			let turns = if every == 0 { PLAIN_TURNS } else { TURNS };
			let st = match rig.run_turns(Script::command(src.as_bytes().to_vec()), fault, turns) {
				Ok(st) => st,
				Err(why) => {
					bad.push(format!("{src:?} (restored every {every} ops)\n  unfinished: {why:?}"));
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
					"{src:?} (restored every {every} ops)\n  want {:?}\n  got  {got:?}",
					(out, err, status)
				));
			}
		}
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// Each run of a session starts outside every loop: the loops that zsh's
/// `exit` left for its EXIT trap
/// (`zsh_runs_its_exit_trap_as_its_last_list_ends`) end with the run. The
/// second run gives what `zsh -f -c` gives for it alone; the first, what it
/// gives for the first.
#[test]
fn a_run_starts_outside_the_loops_the_last_one_left() {
	for fault in [Fault::None, Fault::Snapshot { every: 1 }] {
		let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		let first = rig.run(
			Script::command(
				b"trap 'echo X:$?; trap - EXIT' EXIT; for i in 1; do exit 3; done".to_vec(),
			),
			fault,
		);
		let second = rig.run(Script::command(b"break; echo after:$?".to_vec()), fault);
		let got = (
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			first,
			second,
		);
		let (shell, host, store) = rig.parts();
		host.assert_no_leaks(shell, store);
		let want = (
			"X:3\n".to_owned(),
			"zsh:break:1: not in while, until, select, or repeat loop\n".to_owned(),
			3,
			1,
		);
		assert_eq!(got, want, "{fault:?}");
	}
}

/// The pipeline stages a bash DEBUG trap's `break` left running give the
/// next run of the session no status: each run gives what `bash --norc
/// --noprofile -c` 5.3.0 gives for it alone, whose shell exits without
/// waiting for them.
#[test]
fn a_run_takes_no_status_from_stages_the_last_one_left() {
	for fault in [Fault::None, Fault::Snapshot { every: 1 }] {
		let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new(), init);
		let first = rig.run(
			Script::command(
				b"trap '[[ $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1; do false | \
				  :; done"
					.to_vec(),
			),
			fault,
		);
		let second = rig.run(Script::command(b"echo st:$?; echo st2:$?".to_vec()), fault);
		let got = (
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
			String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
			first,
			second,
		);
		let (shell, host, store) = rig.parts();
		host.assert_no_leaks(shell, store);
		let want = ("st:0\nst2:0\n".to_owned(), String::new(), 0, 0);
		assert_eq!(got, want, "{fault:?}");
	}
}

/// A restore after every op lets a run whose jobs wait on tasks go on: a
/// wait the restore could not keep is taken up again outside the op budget,
/// so the shell still comes to wait as a whole and the fake host's clock
/// moves to the next timer. Before, the two `sleep` jobs took the one op of
/// each turn in turn after every restore, and the run never ended (the
/// host keeps every event: 100k turns held gigabytes). Each row here ends
/// in far fewer than 1000 turns.
#[test]
fn a_restore_after_every_op_lets_waiting_jobs_end() {
	let rows = [
		(
			"trap 'echo T:$?; continue' USR1; sleep 100 & p=$!; for i in 1 2; do { sleep 0.3; kill \
			 -USR1 $$; } & wait $p; echo i$i:$?; done; echo after:$?; kill -9 $p",
			"T:138\nT:138\nafter:138\n",
		),
		(
			"trap 'echo T:$?; break' USR1; sleep 100 & p=$!; for i in 1 2; do { sleep 0.3; kill \
			 -USR1 $$; } & wait $p; echo i$i:$?; done; echo after:$?; kill -9 $p",
			"T:138\nafter:138\n",
		),
	];
	for (src, out) in rows {
		let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new().with_sleep(), init);
		let st = rig.run_turns(
			Script::command(src.as_bytes().to_vec()),
			Fault::Snapshot { every: 1 },
			1_000,
		);
		assert!(matches!(st, Ok(0)), "{src:?}: {st:?}");
		assert_eq!(String::from_utf8_lossy(&rig.host.stdout.bytes()), out, "{src:?}");
		let (shell, host, store) = rig.parts();
		host.assert_no_leaks(shell, store);
	}
}

/// bash's trap action runs inside the loops of the code it interrupted
/// (`_run_trap_internal` leaves `loop_level` as it is): `break N` and
/// `continue N` there leave them, the trap's text after it does not run,
/// and `$?` after it is the one from before it. A `( )` in the action
/// starts at no loop; with none in reach `break` only complains; after
/// the ERR trap `set -e` still exits.
#[test]
fn a_bash_trap_action_breaks_the_loops_it_interrupted() {
	check(ModeId::Bash, &[
		(
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'continue' USR1; for i in 1 2 3; do echo s$i; kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"s1\ns2\ns3\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' ERR; for i in 1 2; do false; echo i$i; done; echo after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'break 2' USR1; for j in a b; do for i in 1 2; do kill -USR1 $$; echo i$i; done; \
			 echo j$j; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'false; break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; kill -USR1 $$; echo after:$?",
			"after:0\n",
			"bash: line 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"trap 'break 5' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'eval break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break; echo no' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; while (( i++ < 3 )); do kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"false; trap 'break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$ | true; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"set -o posix; trap 'break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap '(break; echo sub)' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"sub\ni1\nsub\ni2\nafter:0\n",
			"bash: line 1: break: only meaningful in a `for', `while', or `until' loop\nbash: line \
			 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"trap 'break' DEBUG; for i in 1 2; do echo i$i; done; echo after:$?",
			"after:0\n",
			"bash: line 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"set -e; trap 'break' ERR; for i in 1 2; do false; echo i$i; done; echo after:$?",
			"",
			"",
			1,
		),
		(
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$; for k in x y; do echo k$k; done; \
			 echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'continue 2' USR1; for j in a b; do for i in 1 2; do kill -USR1 $$; echo i$i; \
			 done; echo j$j; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f() { for i in 1 2; do kill -USR1 $$; echo i$i; done; echo f:$?; }; trap 'break' USR1; \
			 f; echo after:$?",
			"f:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do echo $(kill -USR1 $$; echo sub); echo i$i; done; \
			 echo after:$?",
			"sub\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do { kill -USR1 $$; echo in; } > /dev/null; echo i$i; \
			 done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do time kill -USR1 $$; echo i$i; done 2>/dev/null; \
			 echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do eval 'kill -USR1 $$; echo ev'; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; while kill -USR1 $$ && (( i++ < 3 )); do echo body; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
	]);
}

/// zsh `dotrapargs` keeps `loops` and adds the trap's `breaks` to the
/// caller's (at most `loops`), with `lastval` from before the trap: a
/// `break` or `continue` in a trap action or `TRAPNAL` function leaves
/// the loops it interrupted, also through function calls and `eval`.
#[test]
fn a_zsh_trap_action_breaks_the_loops_it_interrupted() {
	check(ModeId::Zsh, &[
		(
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'continue' USR1; for i in 1 2 3; do echo s$i; kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"s1\ns2\ns3\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break 2' USR1; for j in a b; do for i in 1 2; do kill -USR1 $$; echo i$i; done; \
			 echo j$j; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { break }; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"TRAPZERR() { break }; for i in 1 2; do false; echo i$i; done; echo after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"f() { trap 'break' EXIT; }; for i in 1 2; do f; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' ZERR; for i in 1 2; do false; echo i$i; done; echo after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"trap 'false; break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f() { kill -USR1 $$; echo f; }; trap 'break' USR1; for i in 1 2; do f; echo i$i; done; \
			 echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"setopt localloops; trap 'break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; \
			 echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; while (( i++ < 3 )); do kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break 5' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break 0' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"i1\ni2\nafter:0\n",
			"zsh:break:1: argument is not positive: 0\nzsh:break:1: argument is not positive: 0\n",
			0,
		),
		(
			"trap 'eval break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap '(break; echo sub)' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"i1\ni2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break; echo no' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { continue }; for i in 1 2; do echo s$i; kill -USR1 $$; echo i$i; done; echo \
			 after:$?",
			"s1\ns2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do { kill -USR1 $$; echo in } always { echo A }; echo \
			 i$i; done; echo after:$?",
			"A\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; repeat 2 do kill -USR1 $$; echo r; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"false; trap 'break' USR1; for i in 1 2; do kill -USR1 $$; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' DEBUG; for i in 1 2; do echo i$i; done; echo after:$?",
			"after:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\n",
			0,
		),
		(
			"setopt errexit; trap 'break' ZERR; for i in 1 2; do false; echo i$i; done; echo after:$?",
			"",
			"",
			1,
		),
		(
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$; for k in x y; do echo k$k; done; \
			 echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'continue 2' USR1; for j in a b; do for i in 1 2; do kill -USR1 $$; echo i$i; \
			 done; echo j$j; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f() { for i in 1 2; do kill -USR1 $$; echo i$i; done; echo f:$?; }; trap 'break' USR1; \
			 f; echo after:$?",
			"f:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do print -r -- $(kill -USR1 $$; echo sub); echo i$i; \
			 done; echo after:$?",
			"sub\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$ | true; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
	]);
}

/// bash's `wait` that a trapped signal ends returns 128 + the signal's
/// number, then the trap runs (`wait_builtin`'s `wait_intr_buf`): `$?`
/// in the trap and after it is that status, also when the trap leaves
/// the loop or returns from the function the `wait` ran in. The job that
/// sends the signal first counts to 20000, so that real bash is in its
/// `wait` when the signal comes (with no count, or a count to 3000, the
/// signal came first in about 1 run in 20 under load).
#[test]
fn a_bash_wait_a_trapped_signal_ends_returns_before_the_trap() {
	check(ModeId::Bash, &[
		(
			"trap 'echo T:$?' USR1; sleep 100 & p=$!; { sleep 0.3; kill -USR1 $$; } & wait $p; echo \
			 W:$?; kill -9 $p",
			"T:138\nW:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; sleep 100 & p=$!; for i in 1 2; do { sleep 0.3; kill \
			 -USR1 $$; } & wait $p; echo i$i:$?; done; echo after:$?; kill -9 $p",
			"T:138\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; continue' USR1; sleep 100 & p=$!; for i in 1 2; do { sleep 0.3; kill \
			 -USR1 $$; } & wait $p; echo i$i:$?; done; echo after:$?; kill -9 $p",
			"T:138\nT:138\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; sleep 100 & p=$!; for i in 1 2; do { sleep 0.3; kill -USR1 $$; } & \
			 wait $p || echo failed:$?; echo i$i; done; echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; sleep 100 & p=$!; while { sleep 0.3; kill -USR1 $$; } & wait $p; do \
			 echo body; done; echo after:$?; kill -9 $p",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; sleep 100 & p=$!; until { sleep 0.3; kill -USR1 $$; } & wait $p; do \
			 echo body; done; echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'return' USR1; sleep 100 & p=$!; f() { { sleep 0.3; kill -USR1 $$; } & wait $p; \
			 echo no; }; f; echo f:$?; kill -9 $p",
			"f:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' INT; sleep 100 & p=$!; for i in 1 2; do { sleep 0.3; kill -INT \
			 $$; } & wait $p; echo i$i; done; echo after:$?; kill -9 $p",
			"T:130\nafter:130\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; sleep 100 & p=$!; i=0; while (( i++ < 1 )) || { { sleep 0.3; kill \
			 -USR1 $$; } & wait $p; }; do (exit 4); done; echo after:$?; kill -9 $p",
			"after:4\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; sleep 100 & p=$!; i=0; until (( i++ > 0 )) && { { sleep 0.3; kill \
			 -USR1 $$; } & wait $p; }; do (exit 4); done; echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'break 2' USR1; sleep 100 & p=$!; for j in a b; do for i in 1 2; do { sleep 0.3; \
			 kill -USR1 $$; } & wait $p; echo i$i; done; echo j$j; done; echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; sleep 100 & p=$!; { sleep 0.3; kill -USR1 $$; } & wait $p; echo \
			 W:$?; trap - USR1; (exit 3); trap 'echo U:$?' USR1; kill -USR1 $$; echo V:$?; kill -9 $p",
			"T:138\nW:138\nU:0\nV:0\n",
			"",
			0,
		),
	]);
}

/// bash `execute_while_or_until`: a `break` or `continue` in the test
/// ends the test with `$?`; a `while` test that fails or an `until` test
/// that passes ends the loop there with its last body's status, else the
/// body runs as nothing with `$?` and the count is taken. A loop it
/// leaves for one further out passes that status on.
#[test]
fn a_bash_break_in_a_loop_test_ends_the_loop_by_the_test() {
	check(ModeId::Bash, &[
		("i=0; until (( i++ > 0 )) && break; do (exit 4); done; echo $?", "4\n", "", 0),
		(
			"i=0; while (( i++ < 1 )) || { (exit 5); break; }; do (exit 4); done; echo $?",
			"0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; while (( i++ < 1 )) || kill -USR1 $$; do (exit 4); done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; until (( i++ > 0 )) && kill -USR1 $$; do (exit 4); done; echo \
			 after:$?",
			"after:4\n",
			"",
			0,
		),
		(
			"trap 'break' ERR; i=0; while (( i++ < 1 )) || (exit 6); do (exit 4); done; echo after:$?",
			"after:4\n",
			"",
			0,
		),
		(
			"trap 'break' ERR; i=0; until (( i++ > 0 )) && (exit 6); do (exit 4); done; echo after:$?",
			"after:4\n",
			"",
			0,
		),
		(
			"i=0; until (( i++ > 0 )) && { (( i < 5 )) && continue; true; }; do (exit 4); done; echo \
			 $? i=$i",
			"4 i=2\n",
			"",
			0,
		),
		(
			"trap 'continue' USR1; i=0; until (( i++ > 1 )) && kill -USR1 $$; do (exit 4); done; \
			 echo after:$?",
			"after:4\n",
			"",
			0,
		),
		("i=0; while (( i++ < 1 )) || break; do (exit 4); done; echo $?", "0\n", "", 0),
		(
			"for j in a; do i=0; until (( i++ > 0 )) && break 2; do (exit 4); done; echo no; done; \
			 echo $?",
			"4\n",
			"",
			0,
		),
		(
			"for j in a b; do i=0; until (( i++ > 0 )) && continue 2; do (exit 4); done; echo no; \
			 done; echo $?",
			"4\n",
			"",
			0,
		),
		(
			"i=0; while (( i++ < 3 )) && { (( i == 2 )) && continue; true; }; do echo b$i; (exit 4); \
			 done; echo $?",
			"b1\nb3\n4\n",
			"",
			0,
		),
		(
			"i=0; until (( i++ > 2 )) || { (( i == 2 )) && { (exit 3); continue; }; false; }; do \
			 echo b$i; (exit 4); done; echo $?",
			"b1\n4\n",
			"",
			0,
		),
		("i=0; while (( i++ < 1 )) || (exit 7) || break; do (exit 4); done; echo $?", "0\n", "", 0),
		("i=0; until (( i++ > 0 )) && eval break; do (exit 4); done; echo $?", "4\n", "", 0),
		("i=0; until (( i++ > 0 )) && { break; }; do (exit 4); done; echo $?", "4\n", "", 0),
		(
			"f() { until (( i++ > 0 )) && return 3; do (exit 4); done; }; i=0; f; echo $?",
			"3\n",
			"",
			0,
		),
		(
			"for j in a; do i=0; eval 'until (( i++ > 0 )) && break 2; do (exit 4); done'; echo no; \
			 done; echo $?",
			"4\n",
			"",
			0,
		),
	]);
}

/// zsh `execwhile`: a `break` or `continue` in the test ends the test
/// with `lastval`; a `while` test that fails or an `until` test that
/// passes ends the loop with the last body's `lastval` (`oldval`), else
/// the body runs as nothing and the count is taken.
#[test]
fn a_zsh_break_in_a_loop_test_ends_the_loop_by_the_test() {
	check(ModeId::Zsh, &[
		("i=0; until (( i++ > 0 )) && break; do (exit 4); done; echo $?", "4\n", "", 0),
		(
			"i=0; while (( i++ < 1 )) || { (exit 5); break; }; do (exit 4); done; echo $?",
			"0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; while (( i++ < 1 )) || kill -USR1 $$; do (exit 4); done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; until (( i++ > 0 )) && kill -USR1 $$; do (exit 4); done; echo \
			 after:$?",
			"after:4\n",
			"",
			0,
		),
		(
			"trap 'break' ERR; i=0; while (( i++ < 1 )) || (exit 6); do (exit 4); done; echo after:$?",
			"after:4\n",
			"",
			0,
		),
		(
			"trap 'break' ERR; i=0; until (( i++ > 0 )) && (exit 6); do (exit 4); done; echo after:$?",
			"after:4\n",
			"",
			0,
		),
		(
			"i=0; until (( i++ > 0 )) && { (( i < 5 )) && continue; true; }; do (exit 4); done; echo \
			 $? i=$i",
			"4 i=2\n",
			"",
			0,
		),
		(
			"trap 'continue' USR1; i=0; until (( i++ > 1 )) && kill -USR1 $$; do (exit 4); done; \
			 echo after:$?",
			"after:4\n",
			"",
			0,
		),
		("i=0; while (( i++ < 1 )) || break; do (exit 4); done; echo $?", "0\n", "", 0),
		(
			"for j in a; do i=0; until (( i++ > 0 )) && break 2; do (exit 4); done; echo no; done; \
			 echo $?",
			"4\n",
			"",
			0,
		),
		(
			"for j in a b; do i=0; until (( i++ > 0 )) && continue 2; do (exit 4); done; echo no; \
			 done; echo $?",
			"4\n",
			"",
			0,
		),
		(
			"i=0; while (( i++ < 3 )) && { (( i == 2 )) && continue; true; }; do echo b$i; (exit 4); \
			 done; echo $?",
			"b1\nb3\n4\n",
			"",
			0,
		),
		(
			"i=0; until (( i++ > 2 )) || { (( i == 2 )) && { (exit 3); continue; }; false; }; do \
			 echo b$i; (exit 4); done; echo $?",
			"b1\n4\n",
			"",
			0,
		),
		("i=0; while (( i++ < 1 )) || (exit 7) || break; do (exit 4); done; echo $?", "0\n", "", 0),
		("i=0; until (( i++ > 0 )) && eval break; do (exit 4); done; echo $?", "4\n", "", 0),
		("i=0; until (( i++ > 0 )) && { break; }; do (exit 4); done; echo $?", "4\n", "", 0),
		(
			"f() { until (( i++ > 0 )) && return 3; do (exit 4); done; }; i=0; f; echo $?",
			"3\n",
			"",
			0,
		),
		(
			"for j in a; do i=0; eval 'until (( i++ > 0 )) && break 2; do (exit 4); done'; echo no; \
			 done; echo $?",
			"4\n",
			"",
			0,
		),
	]);
}

/// zsh `execlist` around the DEBUG trap: `lastval` comes back unless the
/// trap returned, also when an error (`break` outside a loop) ended it,
/// and `ERR_EXIT` comes back; turned on by the trap, the list is
/// skipped.
#[test]
fn a_zsh_debug_trap_error_keeps_the_status_and_errexit() {
	check(ModeId::Zsh, &[
		(
			"trap 'break' DEBUG; echo after:$?",
			"after:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			0,
		),
		(
			"trap 'break' DEBUG; for i in 1 2; do echo i$i; done; trap - DEBUG; echo after:$?",
			"after:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\n",
			0,
		),
		(
			"for i in 1 2; do trap 'break' DEBUG; echo i$i; done; trap - DEBUG; echo after:$?",
			"after:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			0,
		),
		("trap 'false' DEBUG; echo after:$?", "after:0\n", "", 0),
		(
			"trap 'break' DEBUG; true; echo after:$?",
			"after:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\n",
			0,
		),
		(
			"trap 'break' DEBUG; for i in 1 2; do echo i$i; done",
			"",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			0,
		),
		(
			"trap '[[ $i = 1 ]] && break' DEBUG; i=0; for i in 1 2; do echo i$i; done; trap - DEBUG; \
			 echo after:$? i=$i",
			"after:0 i=1\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			0,
		),
		(
			"false; trap 'break' DEBUG; for i in 1 2; do echo i$i; done; trap - DEBUG; echo after:$?",
			"after:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\n",
			0,
		),
		(
			"trap 'continue' DEBUG; for i in 1 2; do echo i$i; done; trap - DEBUG; echo after:$?",
			"after:0\n",
			"zsh:continue:1: not in while, until, select, or repeat loop\nzsh:continue:1: not in \
			 while, until, select, or repeat loop\n",
			0,
		),
		(
			"setopt errexit; trap 'break' DEBUG; echo a; false; echo b",
			"a\n",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\n",
			1,
		),
		(
			"trap 'setopt errexit; break' DEBUG; echo a; false; echo b:$?",
			"",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\nzsh:break:1: not in while, until, select, or repeat \
			 loop\n",
			0,
		),
		(
			"f() { trap 'break' DEBUG; echo in:$?; }; f; echo after:$?",
			"in:0\nafter:0\n",
			"f:break: not in while, until, select, or repeat loop\nzsh:break:1: not in while, until, \
			 select, or repeat loop\n",
			0,
		),
		(
			"(exit 4); trap 'break' DEBUG; echo after:$?",
			"after:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			0,
		),
		(
			"trap 'break' DEBUG; false; echo after:$?",
			"after:1\n",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\n",
			0,
		),
		(
			"TRAPDEBUG() { break }; echo after:$?",
			"after:0\n",
			"TRAPDEBUG:break: not in while, until, select, or repeat loop\n",
			0,
		),
		(
			"trap 'break; echo no' DEBUG; (exit 5); echo after:$?",
			"after:5\n",
			"zsh:break:1: not in while, until, select, or repeat loop\nzsh:break:1: not in while, \
			 until, select, or repeat loop\nzsh:break:1: not in while, until, select, or repeat \
			 loop\n",
			0,
		),
		(
			"trap 'eval break' DEBUG; true; echo after:$?",
			"after:0\n",
			"(eval):break:1: not in while, until, select, or repeat loop\n(eval):break:1: not in \
			 while, until, select, or repeat loop\n",
			0,
		),
		("trap 'return 7' DEBUG; f() { echo f; }; f; echo after:$?", "", "", 7),
		("trap 'print ${x?oops}' DEBUG; echo after:$?", "", "zsh:1: x: oops\n", 1),
	]);
}

/// bash runs no pending trap inside an arithmetic `for`'s header or a `for`
/// or `case`'s bookkeeping (`execute_command_internal` runs them as a
/// command starts and ends): a trap a `$( )` there sets off runs after
/// the loop or as the body's lone command starts, which runs. bash 5.3
/// looks at a DEBUG trap's `break` or `continue` after the test, before
/// its result: a `break` ends the loop, a one-level `continue` is spent.
#[test]
fn a_bash_arith_for_takes_a_trap_break_after_its_header() {
	check(ModeId::Bash, &[
		(
			"hit=0; trap 'hit=1; continue' USR1; for (( i=0; i < 2 + $(if (( !hit )); then kill \
			 -USR1 $$; fi; echo 0); i++ )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nbody:1\nafter:0:2\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; for j in a b; do for (( i=0; $(kill -USR1 $$; echo 0); \
			 i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?",
			"T:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; continue' USR1; for j in a b; do for (( i=0; $(kill -USR1 $$; echo 0); \
			 i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?",
			"T:0\nT:0\nafter:0\n",
			"",
			0,
		),
		(
			"hits=0; trap '(( ++hits < 4 )) && continue; break' USR1; for (( i=0; $(kill -USR1 $$; \
			 echo 0); i++ )); do echo body:$i; done; echo after:$?:$i:$hits",
			"after:0:0:1\n",
			"bash: line 1: continue: only meaningful in a `for', `while', or `until' loop\nbash: \
			 line 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"hit=0; trap 'hit=1; continue' USR1; for (( i=0; i < 2; i += 1 + $(if (( !hit )); then \
			 kill -USR1 $$; fi; echo 0) )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nbody:1\nafter:0:2\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; for (( i=$(kill -USR1 $$; echo 0); i < 2; i++ )); do echo \
			 body:$i; done; echo after:$?:$i",
			"T:0\nbody:0\nafter:0:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; for j in a; do for (( i=$(kill -USR1 $$; echo 0); i < 2; \
			 i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?:$i",
			"T:0\nbody:0\ntail:a\nafter:0:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'hit=1; break' USR1; for (( i=0; i < 2 + $(if (( !hit )); then kill -USR1 \
			 $$; fi; echo 0); i++ )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nafter:0:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'hit=1; break' USR1; for (( i=0; i < 2 + $(if (( !hit )); then kill -USR1 \
			 $$; fi; echo 0); i++ )); do echo body:$i; echo tail:$i; done; echo after:$?:$i",
			"after:0:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'echo T:$?; hit=1; continue' USR1; for (( i=0; i < 2 + $(if (( !hit )); \
			 then kill -USR1 $$; fi; echo 0); i++ )); do echo body:$i; echo tail:$i; done; echo \
			 after:$?:$i",
			"T:0\nbody:1\ntail:1\nafter:0:2\n",
			"",
			0,
		),
		(
			"hit=0; trap 'echo T:$?; hit=1; continue' USR1; for (( i=0; i < 3; i += 1 + $(if (( !hit \
			 && i == 1 )); then kill -USR1 $$; fi; echo 0) )); do echo body:$i; echo tail:$i; done; \
			 echo after:$?:$i",
			"body:0\ntail:0\nbody:1\ntail:1\nT:0\nafter:0:3\n",
			"",
			0,
		),
		("false; for (( i=0; i < 1; i++ )); do echo $?; done; echo after:$?", "1\nafter:0\n", "", 0),
		("false; for (( i=0; i < 0; i++ )); do :; done; echo $?", "0\n", "", 0),
	]);
}

/// A trap a `$( )` sets off runs as the next command starts or ends, not
/// inside a `for`'s words, a `case` word or a `( )` that ends: a lone
/// simple command whose start ran it still runs (bash looked at
/// `breaking` before it ran the trap), and the loop then takes the count.
#[test]
fn a_bash_trap_in_a_command_word_runs_as_a_command_starts() {
	check(ModeId::Bash, &[
		(
			"trap 'break' USR1; for i in 1 2; do (kill -USR1 $$); echo i$i; done; echo after:$?",
			"i1\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do x=$(kill -USR1 $$); echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do echo $(kill -USR1 $$) a$i; echo i$i; done; echo \
			 after:$?",
			"a1\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do { echo $(kill -USR1 $$) a$i; }; echo i$i; done; \
			 echo after:$?",
			"a1\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do case $(kill -USR1 $$) in *) echo in$i;; esac; echo \
			 i$i; done; echo after:$?",
			"in1\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do for j in $(kill -USR1 $$; echo a b); do echo j$j; \
			 done; echo i$i; done; echo after:$?",
			"ja\ni1\nja\ni2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; while [ $(kill -USR1 $$; echo 1) = 1 ] && (( i++ < 2 )); do \
			 echo b$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do [[ $(kill -USR1 $$) == '' ]] && echo in$i; echo \
			 i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do (( $(kill -USR1 $$; echo 1) )) && echo in$i; echo \
			 i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
	]);
}

/// A `break` or `continue` under `!` leaves its loops with the status
/// inverted as each such pipeline returns (`CMD_INVERT_RETURN`), also in
/// a loop test and from a trap action.
#[test]
fn a_bash_break_under_a_bang_inverts_the_status() {
	check(ModeId::Bash, &[
		("for i in 1; do ! break; done; echo $?", "1\n", "", 0),
		("for i in 1 2; do ! continue; done; echo $?", "1\n", "", 0),
		(
			"i=0; until (( ++i == 3 )) || { (( i == 2 )) && ! continue; }; do (exit 4); done; echo \
			 after:$?:$i",
			"after:1:3\n",
			"",
			0,
		),
		(
			"i=0; until (( ++i > 1 )) && ! break; do (exit 4); done; echo after:$?:$i",
			"after:1:2\n",
			"",
			0,
		),
		(
			"i=0; while ! { (( ++i > 1 )) && break; }; do (exit 4); done; echo after:$?:$i",
			"after:4:2\n",
			"",
			0,
		),
		(
			"i=0; trap 'break' USR1; while ! { (( i++ > 0 )) && kill -USR1 $$; }; do (exit 4); done; \
			 echo after:$?:$i",
			"after:4:2\n",
			"",
			0,
		),
		(
			"i=0; trap 'break' USR1; until ! { (( i++ > 0 )) && kill -USR1 $$; }; do (exit 4); done; \
			 echo after:$?:$i",
			"after:0:1\n",
			"",
			0,
		),
		("for j in a; do for i in 1; do ! break 2; done; done; echo $?", "1\n", "", 0),
		("for j in a; do ! for i in 1; do break 2; done; done; echo $?", "1\n", "", 0),
		(
			"i=0; until ! ! { (( ++i > 1 )) && continue; }; do (exit 4); done; echo after:$?:$i",
			"after:4:2\n",
			"",
			0,
		),
		("trap 'break' USR1; for i in 1; do ! kill -USR1 $$; done; echo $?", "1\n", "", 0),
		(
			"i=0; until (( ++i > 1 )) && ! eval break; do (exit 4); done; echo after:$?:$i",
			"after:1:2\n",
			"",
			0,
		),
	]);
}

/// bash's DEBUG trap runs before a command, and its `break` or `continue`
/// sets `breaking` after `execute_command_internal` looked at it: the
/// command runs, then the loop takes the count. A function, `eval` or
/// `.` body it ran for is skipped.
#[test]
fn a_bash_debug_trap_break_lets_its_command_run() {
	check(ModeId::Bash, &[
		(
			"trap 'if [[ $BASH_COMMAND == \"echo body\" ]]; then break; fi' DEBUG; for i in 1 2; do \
			 echo body; done; echo after:$?",
			"body\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'if [[ $BASH_COMMAND == \"echo body\" ]]; then continue; fi' DEBUG; for i in 1 2; \
			 do echo body; done; echo after:$?",
			"body\nbody\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'if [[ $BASH_COMMAND == \"echo body\" ]]; then kill -USR1 $$; echo tail; fi' \
			 DEBUG; trap 'break' USR1; for i in 1 2; do echo body; done; echo after:$?",
			"body\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'if [[ $BASH_COMMAND == \"echo body\" ]]; then break; fi' DEBUG; for i in 1 2; do \
			 echo body; echo tail; done; echo after:$?",
			"body\nafter:0\n",
			"",
			0,
		),
		(
			"f() { echo f; }; trap 'if [[ $BASH_COMMAND == f ]]; then break; fi' DEBUG; for i in 1 \
			 2; do f; echo tail; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"i=0; trap '[[ $BASH_COMMAND == \"(( i++ < 2 ))\" ]] && break' DEBUG; while (( i++ < 2 \
			 )); do echo body:$i; done; echo after:$?:$i",
			"after:0:1\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == *x* ]] && break' DEBUG; for x in a b; do echo body:$x; done; \
			 echo after:$?:$x",
			"after:0:a\n",
			"bash: line 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"trap 'break' DEBUG; echo after:$?",
			"after:0\n",
			"bash: line 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == case* ]] && break' DEBUG; for i in 1 2; do case x in x) echo \
			 in$i;; esac; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"((i < 2))\" ]] && break' DEBUG; for (( i=0; i < 2; i++ )); \
			 do echo body:$i; done; echo after:$?:$i",
			"after:0:0\n",
			"",
			0,
		),
		// bash 5.2.37: stdout "after:0:0\n", stderr "", status 0.
		(
			"trap '[[ $BASH_COMMAND == \"((i < 0))\" ]] && break' DEBUG; for j in a b; do for (( \
			 i=0; i < 0; i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?:$i",
			"tail:a\ntail:b\nafter:0:0\n",
			"",
			0,
		),
		// bash 5.2.37: stdout "body:0\n", stderr "", status 0.
		(
			"trap '[[ $BASH_COMMAND == \"((i++ ))\" ]] && continue' DEBUG; for (( i=0; i < 3; i++ \
			 )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nbody:1\nbody:2\nafter:0:3\n",
			"",
			0,
		),
		// bash 5.2.37: stdout "body:0\nafter:0:2\n", stderr "", status 0.
		(
			"trap '[[ $BASH_COMMAND == \"((i < 2))\" && i -eq 1 ]] && continue' DEBUG; for (( i=0; i \
			 < 2; i++ )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nbody:1\nafter:0:2\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"((i=0))\" ]] && break' DEBUG; for j in a b; do for (( i=0; \
			 i < 2; i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?:$i",
			"tail:a\ntail:b\nafter:0:0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"((i < 2))\" && i -eq 1 ]] && break' DEBUG; for j in a; do \
			 for (( i=0; i < 2; i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?:$i",
			"body:0\ntail:a\nafter:0:1\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"((i++ ))\" && i -eq 1 ]] && break' DEBUG; for (( i=0; i < \
			 3; i++ )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nbody:1\nafter:0:2\n",
			"",
			0,
		),
		// bash 5.2.37: stdout "body:0\nbody:1\nbody:0\nbody:1\nafter:0:2\n",
		// stderr "", status 0.
		(
			"trap '[[ $BASH_COMMAND == \"((i < 2))\" && i -eq 2 ]] && continue' DEBUG; for j in a b; \
			 do for (( i=0; i < 2; i++ )); do echo body:$i; done; echo tail:$j; done; echo \
			 after:$?:$i",
			"body:0\nbody:1\ntail:a\nbody:0\nbody:1\ntail:b\nafter:0:2\n",
			"",
			0,
		),
		// bash 5.2.37: stdout "body:0\nbody:1\nafter:3:3\n", stderr "", status 0.
		(
			"trap '[[ $BASH_COMMAND == \"((i++ ))\" && i -eq 1 ]] && { (exit 5); continue; }' DEBUG; \
			 for (( i=0; i < 3; i++ )); do echo body:$i; (exit 3); done; echo after:$?:$i",
			"body:0\nbody:1\nbody:2\nafter:3:3\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"(( i++ < 2 ))\" && i -eq 1 ]] && continue' DEBUG; i=0; \
			 while (( i++ < 2 )); do echo body:$i; done; echo after:$?:$i",
			"body:1\nafter:0:3\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"echo body\" ]] && break' DEBUG; for i in 1 2; do case x in \
			 x) echo body;; esac; echo tail; done; echo after:$?",
			"body\nafter:0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"echo body\" ]] && break' DEBUG; for i in 1 2; do ( echo sub \
			 ); echo body; echo tail; done; echo after:$?",
			"sub\nbody\nafter:0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"x=1\" ]] && break' DEBUG; for i in 1 2; do x=1; echo tail; \
			 done; echo after:$?:$x",
			"after:0:1\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"echo body\" ]] && break' DEBUG; for i in 1 2; do if true; \
			 then echo body; fi; echo tail; done; echo after:$?",
			"body\nafter:0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"[[ -n x ]]\" ]] && break' DEBUG; for i in 1 2; do [[ -n x \
			 ]] && echo yes; echo tail; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"false\" ]] && break' DEBUG; for i in 1 2; do false; done; \
			 echo after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"g() { :; }; f() { echo f; }; trap '[[ $BASH_COMMAND == f ]] && break' DEBUG; for i in 1 \
			 2; do f; echo tail; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		// bash 5.2.37: stdout "f\ntail\nf\ntail\nafter:0\n", stderr "environment:
		// line 1: break: only meaningful in a `for', `while', or `until'
		// loop\nenvironment: line 1: break: only meaningful in a `for', `while',
		// or `until' loop\n", status 0.
		(
			"set -T; f() { echo f; }; trap '[[ $BASH_COMMAND == \"echo f\" ]] && break' DEBUG; for i \
			 in 1 2; do f; echo tail; done; echo after:$?",
			"f\ntail\nf\ntail\nafter:0\n",
			"bash: line 1: break: only meaningful in a `for', `while', or `until' loop\nbash: line \
			 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"eval echo body\" ]] && break' DEBUG; for i in 1 2; do eval \
			 echo body; echo tail; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
	]);
}

/// A trap that runs inside `wait` (the `CHLD` trap), the last stage of a
/// `lastpipe` pipeline or a `select` read: the builtin ends as it would,
/// then the loop takes the count. A file `.` reads passes a `break` to
/// the loops around it (`source` keeps `loop_level`), also from its
/// RETURN trap under `set -T`. After the ERR trap's `break`, `set -e`
/// exits with the count still set, so the EXIT trap runs none of its
/// commands.
#[test]
fn a_bash_trap_break_lets_the_interrupted_builtin_end() {
	check(ModeId::Bash, &[
		(
			"trap 'echo CHLD:$?; break' CHLD; for i in 1; do (sleep .1; exit 7) & wait $!; done; \
			 echo after:$?",
			"CHLD:0\nafter:7\n",
			"",
			0,
		),
		(
			"set -o posix; trap 'echo CHLD:$?; break' CHLD; for i in 1; do (sleep .1; exit 7) & wait \
			 $!; done; echo after:$?",
			"CHLD:145\nafter:145\n",
			"",
			0,
		),
		(
			"trap 'echo CHLD:$?; continue' CHLD; for i in 1 2; do (sleep .1; exit 7) & wait $!; echo \
			 no; done; echo after:$?",
			"CHLD:0\nCHLD:0\nafter:7\n",
			"",
			0,
		),
		(
			"shopt -s lastpipe; trap 'break' USR1; for i in 1; do : | { kill -USR1 $$; echo tail; }; \
			 echo body; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"shopt -s lastpipe; trap 'echo T' USR1; : | { kill -USR1 $$; echo tail; }; echo after:$?",
			"T\ntail\nafter:0\n",
			"",
			0,
		),
		(
			"shopt -s lastpipe; trap 'continue' USR1; for i in 1 2; do : | { kill -USR1 $$; echo \
			 tail; }; echo body; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f=/tmp/tl$$; echo 'break; echo s' > $f; for i in 1 2; do . $f; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f=/tmp/tl$$; printf '%s\\n' 'kill -USR1 $$' 'echo s' > $f; trap 'break' USR1; for i in \
			 1 2; do . $f; echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f=/tmp/tl$$; echo 'continue; echo s' > $f; for i in 1 2; do . $f; echo i$i; done; echo \
			 after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f=/tmp/tl$$; echo ': ' > $f; set -T; trap 'break' RETURN; for i in 1 2; do . $f; echo \
			 i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f=/tmp/tl$$; echo 'break 2; echo s' > $f; for j in a b; do for i in 1 2; do . $f; echo \
			 i$i; done; echo j$j; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f=/tmp/tl$$; echo 'for x in a; do break 2; done; echo s' > $f; for i in 1 2; do . $f; \
			 echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		("set -e; trap 'break' ERR; trap 'echo EXIT' EXIT; for i in 1; do false; done", "", "", 1),
		(
			"set -e; trap 'echo E:$?; kill -USR1 $$; echo E-tail' ERR; trap 'echo T:$?; break' USR1; \
			 trap 'echo X:$?' EXIT; for i in 1; do false; done",
			"E:1\nT:0\n",
			"",
			1,
		),
		(
			"set -e; trap 'continue' ERR; trap 'echo EXIT' EXIT; for i in 1 2; do false; echo i$i; \
			 done; echo after",
			"",
			"",
			1,
		),
		// bash 5.2.37: stdout "i1\ni2\nafter:0\n", stderr "environment: line 1:
		// break: only meaningful in a `for', `while', or `until'
		// loop\nenvironment: line 1: break: only meaningful in a `for', `while',
		// or `until' loop\n", status 0.
		(
			"set -T; trap 'break' RETURN; f() { :; }; for i in 1 2; do f; echo i$i; done; echo \
			 after:$?",
			"i1\ni2\nafter:0\n",
			"bash: line 1: break: only meaningful in a `for', `while', or `until' loop\nbash: line \
			 1: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"PS3='choose '; trap 'echo T:$?; break' USR1; select v in a; do echo V:$v; break; done < \
			 <(sleep 0.5; kill -USR1 $$; sleep 0.5; echo 1); echo after:$?",
			"T:0\nafter:0\n",
			"1) a\nchoose ",
			0,
		),
		(
			"PS3='choose '; trap 'echo T:$?; continue' USR1; select v in a; do echo V:$v; break; \
			 done < <(sleep 0.5; kill -USR1 $$; sleep 0.5; echo 1); echo after:$?",
			"T:0\n\nafter:1\n",
			"1) a\nchoose choose ",
			0,
		),
		(
			"PS3='choose '; trap 'echo T:$?; :' USR1; select v in a; do echo V:$v; break; done < \
			 <(sleep 0.5; kill -USR1 $$; sleep 0.5; echo 1); echo after:$?",
			"T:0\nV:a\nafter:0\n",
			"1) a\nchoose ",
			0,
		),
	]);
}

/// A `wait` a trapped signal ended keeps that status for a second signal
/// whose trap runs before the `wait` returns: bash's `wait_builtin`
/// returned before it came. The job that sends the first signal counts
/// to 20000 first, as in the other `wait` rows.
#[test]
fn a_bash_trap_in_a_trap_keeps_the_ended_wait_status() {
	check(ModeId::Bash, &[
		(
			"trap 'echo U1:$?; kill -USR2 $$' USR1; trap 'echo U2:$?' USR2; { sleep 0.3; kill -USR1 \
			 $$; } & p=$!; sleep 100 & q=$!; wait $q; echo W:$?; kill -9 $q",
			"U1:138\nU2:0\nW:138\n",
			"",
			0,
		),
		(
			"trap 'echo A:$?; kill -INT $$; echo Aend:$?' USR1; trap 'echo I:$?' INT; { sleep 0.3; \
			 kill -USR1 $$; } & sleep 100 & q=$!; wait $q; echo W:$?; kill -9 $q",
			"A:138\nI:0\nAend:0\nW:138\n",
			"",
			0,
		),
	]);
}

/// zsh: a `.` file's `break` leaves the loops around it; `!` inverts a
/// `break`'s status; after `exit` in a loop the EXIT trap runs inside
/// that loop (`zexit` keeps `loops`), so its `break` ends the trap as at
/// its end; with `localloops` a function's count ends with a warning per
/// flag; a trapped signal breaks a `select`'s read, which ends as at end
/// of input, also for a trap without `break`.
#[test]
fn a_zsh_trap_break_leaves_sources_exits_and_selects() {
	check(ModeId::Zsh, &[
		(
			"f=/tmp/tl; echo 'break; echo s' > $f; for i in 1 2; do . $f; echo i$i; done; echo \
			 after:$?",
			"i1\ni2\nafter:0\n",
			"/tmp/tl:break:1: not in while, until, select, or repeat loop\n/tmp/tl:break:1: not in \
			 while, until, select, or repeat loop\n",
			0,
		),
		("for i in 1; do ! break; done; echo $?", "1\n", "", 0),
		("for i in 1 2; do ! continue; done; echo $?", "1\n", "", 0),
		(
			"i=0; until (( ++i == 3 )) || { (( i == 2 )) && ! continue; }; do (exit 4); done; echo \
			 after:$?:$i",
			"after:1:3\n",
			"",
			0,
		),
		(
			"i=0; until (( ++i > 1 )) && ! break; do (exit 4); done; echo after:$?:$i",
			"after:1:2\n",
			"",
			0,
		),
		(
			"i=0; while ! { (( ++i > 1 )) && break; }; do (exit 4); done; echo after:$?:$i",
			"after:4:2\n",
			"",
			0,
		),
		("for j in a; do for i in 1; do ! break 2; done; done; echo $?", "1\n", "", 0),
		("for j in a; do ! for i in 1; do break 2; done; done; echo $?", "1\n", "", 0),
		(
			"setopt errexit; trap 'break' ZERR; trap 'echo EXIT' EXIT; for i in 1; do false; done",
			"EXIT\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'break' ZERR; for i in 1 2; do false; echo i$i; done; echo after:$?",
			"",
			"",
			1,
		),
		("trap 'echo X:$?; break; echo tail' EXIT; for i in 1; do exit 7; done", "X:7\n", "", 7),
		("trap 'echo X:$?; continue; echo tail' EXIT; for i in 1 2; do exit 7; done", "X:7\n", "", 7),
		(
			"trap 'echo X:$?; break 2; echo tail' EXIT; for j in a; do for i in 1; do exit 7; done; \
			 done",
			"X:7\n",
			"",
			7,
		),
		(
			"trap 'echo X:$?; break; echo tail' EXIT; for i in 1; do (exit 3); done; echo after",
			"after\nX:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			1,
		),
		(
			"trap 'echo X:$?; for x in a; do break 2; done; echo tail' EXIT; for i in 1; do exit 7; \
			 done",
			"X:7\n",
			"",
			7,
		),
		(
			"setopt localloops; TRAPUSR1() { break; }; for i in 1; do kill -USR1 $$; echo body; done",
			"body\n",
			"zsh:1: `break' active at end of function scope\n",
			0,
		),
		(
			"setopt localloops; trap 'continue 8' USR1; f() { repeat 2 do kill -USR1 $$; echo F; \
			 done; echo Ftail; }; for i in 1 2; do echo outer:$i; f; echo body; done; echo after:$?",
			"outer:1\nbody\nouter:2\nbody\nafter:0\n",
			"zsh:1: `continue' active at end of function scope\nzsh:1: `break' active at end of \
			 function scope\nzsh:1: `continue' active at end of function scope\nzsh:1: `break' \
			 active at end of function scope\n",
			0,
		),
		(
			"setopt localloops; f() { continue; }; for i in 1 2; do f; echo body:$i; done",
			"body:1\nbody:2\n",
			"zsh:1: `continue' active at end of function scope\nzsh:1: `break' active at end of \
			 function scope\nzsh:1: `continue' active at end of function scope\nzsh:1: `break' \
			 active at end of function scope\n",
			0,
		),
		(
			"setopt localloops; f() { break; }; for i in 1 2; do f; echo body:$i; done",
			"body:1\nbody:2\n",
			"zsh:1: `break' active at end of function scope\nzsh:1: `break' active at end of \
			 function scope\n",
			0,
		),
		(
			"setopt localloops; TRAPUSR1() { continue; }; for i in 1; do kill -USR1 $$; echo body; \
			 done",
			"body\n",
			"zsh:1: `continue' active at end of function scope\nzsh:1: `break' active at end of \
			 function scope\n",
			0,
		),
		(
			"trap 'break' USR1; for i in 1; do : | { kill -USR1 $$; echo tail; }; echo body; done; \
			 echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'continue' USR1; for i in 1 2; do : | { kill -USR1 $$; echo tail; }; echo body; \
			 done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"PS3='choose '; trap 'echo T:$?; break' USR1; select v in a; do echo V:$v; break; done < \
			 <(sleep 0.5; kill -USR1 $$; sleep 0.5; echo 1); echo after:$?",
			"T:0\nafter:0\n",
			"1) a  \nchoose \n",
			0,
		),
		(
			"PS3='choose '; trap 'echo T:$?; continue' USR1; select v in a; do echo V:$v; break; \
			 done < <(sleep 0.5; kill -USR1 $$; sleep 0.5; echo 1); echo after:$?",
			"T:0\nafter:0\n",
			"1) a  \nchoose \n",
			0,
		),
		(
			"PS3='choose '; trap 'echo T:$?; :' USR1; select v in a; do echo V:$v; break; done < \
			 <(sleep 0.5; kill -USR1 $$; sleep 0.5; echo 1); echo after:$?",
			"T:0\nafter:0\n",
			"1) a  \nchoose \n",
			0,
		),
	]);
}

/// zsh `execfor` looks at `breaks` only after an arithmetic `for`'s test:
/// a test that holds runs the body as nothing and takes the count; one
/// that fails ends the loop and passes the count on.
#[test]
fn a_zsh_arith_for_takes_a_trap_break_after_its_test() {
	check(ModeId::Zsh, &[
		(
			"hits=0; trap '(( ++hits < 4 )) && continue; break' USR1; for (( i=0; $(kill -USR1 $$; \
			 echo 0); i++ )); do echo body:$i; done; echo after:$?:$i:$hits",
			"",
			"",
			0,
		),
		(
			"trap 'echo T; continue' USR1; for j in a b; do for (( i=0; $(kill -USR1 $$; echo 0); \
			 i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?",
			"T\nT\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; break' USR1; for j in a b; do for (( i=0; $(kill -USR1 $$; echo 0); i++ \
			 )); do echo body:$i; done; echo tail:$j; done; echo after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; break' USR1; for j in a; do for (( i=$(kill -USR1 $$; echo 0); i < 2; i++ \
			 )); do echo body:$i; done; echo tail:$j; done; echo after:$?:$i",
			"T\ntail:a\nafter:0:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'echo T; hit=1; continue' USR1; for (( i=0; i < 3; i += 1 + $(if (( !hit && \
			 i == 1 )); then kill -USR1 $$; fi; echo 0) )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nbody:1\nT\nafter:0:3\n",
			"",
			0,
		),
		(
			"hit=0; trap 'echo T; hit=1; continue' USR1; for j in a; do for (( i=0; i < 2; i += 1 + \
			 $(if (( !hit && i == 1 )); then kill -USR1 $$; fi; echo 0) )); do echo body:$i; done; \
			 echo tail:$j; done; echo after:$?:$i",
			"body:0\nbody:1\nT\nafter:0:2\n",
			"",
			0,
		),
		(
			"hit=0; trap 'echo T; hit=1; break' USR1; for (( i=0; i < 2 + $(if (( !hit )); then kill \
			 -USR1 $$; fi; echo 0); i++ )); do echo body:$i; done; echo after:$?:$i",
			"T\nafter:0:0\n",
			"",
			0,
		),
		("false; for (( i=0; i < 0; i++ )); do :; done; echo $?", "0\n", "", 0),
	]);
}

/// bash's `BASH_COMMAND` in a DEBUG trap run for a `for` iteration, a
/// `select` or `case` command or an arithmetic `for` expression is the
/// header bash prints (`print_for_command_head` and its siblings): the
/// words' source text after single spaces, `"$@"` for a list left out,
/// `case WORD in `, and each expression as `((EXPR))` without its leading
/// blanks (`1` for an empty one, which gets a DEBUG trap too).
#[test]
fn bash_names_a_loop_or_case_header_as_the_command() {
	check(ModeId::Bash, &[
		(
			"x=1; trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; for i in 1 \"2 3\" $x; do :; done",
			"D:[for i in 1 \"2 3\" $x]\nD:[:]\nD:[for i in 1 \"2 3\" $x]\nD:[:]\nD:[for i in 1 \"2 \
			 3\" $x]\nD:[:]\n",
			"",
			0,
		),
		(
			"set -- a b; trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; for i; do :; done",
			"D:[for i in \"$@\"]\nD:[:]\nD:[for i in \"$@\"]\nD:[:]\n",
			"",
			0,
		),
		("trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; for i in; do :; done; :", "D:[:]\n", "", 0),
		(
			"trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; for ((i = 0 ; i<1; i++  )); do :; done",
			"D:[((i = 0 ))]\nD:[((i<1))]\nD:[:]\nD:[((i++  ))]\nD:[((i<1))]\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; for ((;;)); do break; done",
			"D:[((1))]\nD:[((1))]\nD:[break]\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; for (( ; i<1 ; )); do i=1; done",
			"D:[((1))]\nD:[((i<1 ))]\nD:[i=1]\nD:[((1))]\nD:[((i<1 ))]\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; case x in x) :;; esac",
			"D:[case x in ]\nD:[:]\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]\"' DEBUG; select s in a; do break; done <<< 1",
			"D:[select s in a]\nD:[break]\n",
			"1) a\n#? ",
			0,
		),
		(
			"for i in a; do echo \"B:[$BASH_COMMAND]\"; done; case y in y) echo \
			 \"C:[$BASH_COMMAND]\";; esac",
			"B:[echo \"B:[$BASH_COMMAND]\"]\nC:[echo \"C:[$BASH_COMMAND]\"]\n",
			"",
			0,
		),
		(
			"trap 'echo \"E:[$BASH_COMMAND]\"' ERR; for ((i=0; i<1; i++)); do false; done",
			"E:[false]\n",
			"",
			1,
		),
	]);
}

/// bash's `eval_arith_for_expr` does not set `$?`: the body sees the status
/// from before the loop or from the last body, a command substitution in
/// an expression sets it, and the loop returns its last body's status.
#[test]
fn bash_arith_for_expressions_leave_the_status() {
	check(ModeId::Bash, &[
		("false; for ((i=0;i<1;i++)); do echo b:$?; done; echo a:$?", "b:1\na:0\n", "", 0),
		("false; for ((i=0;i<0;i++)); do echo b:$?; done; echo a:$?", "a:0\n", "", 0),
		("for ((i=0;i<2;i++)); do echo b:$?; (exit 4); done; echo a:$?", "b:0\nb:4\na:4\n", "", 0),
		("for ((i=0;i<$(exit 3)1;i++)); do echo b:$?; done; echo a:$?", "b:3\na:0\n", "", 0),
		("for ((i=$(exit 5)0;i<1;i++)); do echo b:$?; done; echo a:$?", "b:5\na:0\n", "", 0),
		("for ((i=0;i<2;i+=$(exit 6)1)); do echo b:$?; done; echo a:$?", "b:0\nb:6\na:0\n", "", 0),
		("false; for ((;;)); do echo b:$?; break; done; echo a:$?", "b:1\na:0\n", "", 0),
		("for ((i=0;i<$(exit 3)2;i++)); do (exit 4); done; echo a:$?", "a:4\n", "", 0),
		(
			"set -x; for ((;i<1;)); do i=1; done",
			"",
			"+ (( 1 ))\n+ (( i<1 ))\n+ i=1\n+ (( 1 ))\n+ (( i<1 ))\n",
			0,
		),
		(
			"for ((i=0;;i++)); do echo b:$?; (exit 4); (( i )) && break; done; echo a:$?",
			"b:0\nb:1\na:0\n",
			"",
			0,
		),
	]);
}

/// zsh `execfor` sets `lastval` to 0 after the first expression and does
/// not set it from an expression's value: a command substitution in the
/// test or step sets it, and the loop returns `lastval`. An error in an
/// expression sets `errflag`: the loop ends with status 1 and the code
/// after it does not run.
#[test]
fn zsh_arith_for_expressions_leave_the_status() {
	check(ModeId::Zsh, &[
		("false; for ((i=0;i<1;i++)); do echo b:$?; done; echo a:$?", "b:0\na:0\n", "", 0),
		("false; for ((i=0;i<0;i++)); do echo b:$?; done; echo a:$?", "a:0\n", "", 0),
		("for ((i=0;i<2;i++)); do echo b:$?; (exit 4); done; echo a:$?", "b:0\nb:4\na:4\n", "", 0),
		("for ((i=0;i<$(exit 3)1;i++)); do echo b:$?; done; echo a:$?", "b:3\na:3\n", "", 0),
		("for ((i=$(exit 5)0;i<1;i++)); do echo b:$?; done; echo a:$?", "b:0\na:0\n", "", 0),
		("for ((i=0;i<2;i+=$(exit 6)1)); do echo b:$?; done; echo a:$?", "b:0\nb:6\na:6\n", "", 0),
		("false; for ((;;)); do echo b:$?; break; done; echo a:$?", "b:0\na:0\n", "", 0),
		("for ((i=0;i<$(exit 3)2;i++)); do (exit 4); done; echo a:$?", "a:3\n", "", 0),
		("for ((i=0;i<1/0;i++)); do echo b; done; echo a:$?", "", "zsh:1: division by zero\n", 1),
		("for ((i=0;i<2;i+=1/0)); do echo b; done; echo a:$?", "b\n", "zsh:1: division by zero\n", 1),
		("for ((i=1/0;i<1;i++)); do echo b; done; echo a:$?", "", "zsh:1: division by zero\n", 1),
		(
			"for ((i=0;;i++)); do echo b:$?; (exit 4); (( i )) && break; done; echo a:$?",
			"b:0\nb:1\na:0\n",
			"",
			0,
		),
	]);
}

/// zsh `execlist` with `exiting` runs the EXIT trap as the list ends
/// (`exec.c:1597`). `execfor` passes `exiting` to a `for` body on the
/// loop's last word, so the trap runs inside that loop, where `break` and
/// `continue` are legal and `$?` is the body's; a try's always-list ends
/// before the try-list's status comes back. A loop that is not the last
/// list, an arithmetic `for` or a `repeat` runs it after the loop. A
/// `break` out of an always-list returns the try-list's status.
#[test]
fn zsh_runs_its_exit_trap_as_its_last_list_ends() {
	check(ModeId::Zsh, &[
		("trap 'echo X:$?; break; echo tail' EXIT; for i in 1; do (exit 3); done", "X:3\n", "", 3),
		("trap 'echo X:$?; break' EXIT; for i in 1 2; do echo i$i; done", "i1\ni2\nX:0\n", "", 0),
		(
			"trap 'echo X:$?; break' EXIT; if true; then for i in 1; do (exit 3); done; fi",
			"X:3\n",
			"",
			3,
		),
		(
			"trap 'echo X:$?; break' EXIT; for i in 1; do for j in 1; do (exit 3); done; done",
			"X:3\n",
			"",
			3,
		),
		("trap 'echo X:$?; break' EXIT; for i in 1; do (exit 3); echo in; done", "in\nX:0\n", "", 0),
		(
			"trap 'echo X:$?; break' EXIT; for i in 1; do { (exit 3) } always { echo al }; done",
			"al\nX:0\n",
			"",
			3,
		),
		(
			"trap 'echo X:$?; break' EXIT; for i in 1; do while false; do :; done; done",
			"X:0\n",
			"",
			0,
		),
		("TRAPEXIT() { echo X:$?; break; }; for i in 1; do (exit 3); done", "X:3\n", "", 3),
		("trap 'echo X:$?; continue' EXIT; for i in 1; do (exit 3); done", "X:3\n", "", 3),
		(
			"trap 'echo X:$?; break' EXIT; for i in 1; do (exit 3); done; :",
			"X:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			1,
		),
		(
			"trap 'echo X:$?; break 2' EXIT; for i in 1; do for j in 1; do (exit 3); done; done; \
			 echo st",
			"st\nX:0\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			1,
		),
		(
			"trap 'echo X:$?; break' EXIT; for ((i=0;i<1;i++)); do (exit 3); done",
			"X:3\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			1,
		),
		(
			"(trap 'echo X:$?; break' EXIT; for i in 1; do (exit 3); done); echo sub:$?",
			"X:3\nsub:3\n",
			"",
			0,
		),
		("for i in 1 2; do { (exit 3) } always { break }; done; echo a:$?", "a:3\n", "", 0),
		("trap 'echo X:$?' EXIT; { (exit 3) } always { echo al }", "al\nX:0\n", "", 3),
	]);
}

/// bash's `wait -f` returns 128 + the signal's number when a trapped signal
/// comes, as `wait` does (`wait_intr_buf` in `wait.def`; `-f` only waits on
/// through a stopped job), and the trap's `break` or `continue` leaves the
/// loop around it.
#[test]
fn bash_wait_f_returns_when_a_trapped_signal_comes() {
	check(ModeId::Bash, &[
		(
			"trap \"echo T\" USR1; sleep 1 & p=$!; (sleep 0.3; kill -USR1 $$) & wait -f $p; echo \
			 st:$?",
			"T\nst:138\n",
			"",
			0,
		),
		(
			"trap \"echo T; break\" USR1; for i in 1 2; do sleep 1 & p=$!; (sleep 0.3; kill -USR1 \
			 $$) & wait -f $p; echo st:$?; done; echo after:$?",
			"T\nafter:138\n",
			"",
			0,
		),
		(
			"trap \"echo T; continue\" USR1; for i in 1 2; do sleep 1 & p=$!; (sleep 0.3; kill -USR1 \
			 $$) & wait -f $p; echo st$i:$?; done; echo after:$?",
			"T\nT\nafter:138\n",
			"",
			0,
		),
	]);
}

/// bash 5.3's arithmetic `for` counts itself as a loop before its first
/// expression and looks at `breaking` and `continuing` after its test, before
/// the test's value: a DEBUG trap's `break` or `continue` at any expression,
/// or one in a `${ }` in the test or step, waits for that point. A `break`
/// ends the loop with its last body's status; a `continue` of one level is
/// spent and the test decides.
#[test]
fn bash_debug_trap_break_in_an_arith_for_header() {
	check(ModeId::Bash, &[
		(
			"n=0; trap '(( ++n == 2 )) && break' DEBUG; for (( i=0; i < 2; i++ )); do echo body:$i; \
			 done; trap - DEBUG; echo after:$?:$i",
			"after:0:0\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 1 )) && break' DEBUG; for (( i=0; i < 2; i++ )); do echo body:$i; \
			 done; trap - DEBUG; echo after:$?:$i",
			"after:0:0\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 4 )) && break' DEBUG; for (( i=0; i < 3; i++ )); do echo body:$i; \
			 done; trap - DEBUG; echo after:$?:$i",
			"body:0\nafter:0:1\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 4 )) && continue' DEBUG; for (( i=0; i < 3; i++ )); do echo \
			 body:$i; done; trap - DEBUG; echo after:$?:$i",
			"body:0\nbody:1\nbody:2\nafter:0:3\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 5 )) && continue' DEBUG; for (( i=0; i < 3; i++ )); do echo \
			 body:$i; done; trap - DEBUG; echo after:$?:$i",
			"body:0\nbody:1\nbody:2\nafter:0:3\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 3 )) && continue 2' DEBUG; for j in a b; do for (( i=0; i < 2; i++ \
			 )); do echo body:$i; done; echo tail:$j; done; trap - DEBUG; echo after:$?:$i",
			"body:0\nbody:1\ntail:b\nafter:0:2\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 3 )) && break' DEBUG; for j in a b; do for (( i=0; i < 0; i++ )); \
			 do echo body:$i; done; echo tail:$j; done; trap - DEBUG; echo after:$?:$i",
			"tail:a\ntail:b\nafter:0:0\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 3 )) && break 2' DEBUG; for j in a b; do for (( i=0; i < 2; i++ \
			 )); do echo body:$i; done; echo tail:$j; done; trap - DEBUG; echo after:$?:$i",
			"after:0:0\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 2 )) && break' DEBUG; for i in 1 2; do case x in x) echo in$i;; \
			 esac; echo i$i; done; trap - DEBUG; echo after:$?:$i",
			"after:0:1\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 1 )) && break' DEBUG; for i in 1 2; do case x in x) echo in$i;; \
			 esac; echo i$i; done; trap - DEBUG; echo after:$?:$i",
			"after:0:1\n",
			"",
			0,
		),
		(
			"n=0; trap '(( ++n == 2 )) && continue' DEBUG; for i in 1 2; do case x in x) echo in$i;; \
			 esac; echo i$i; done; trap - DEBUG; echo after:$?:$i",
			"in2\ni2\nafter:0:2\n",
			"",
			0,
		),
		(
			"for (( i=0; i < 3; i++ )); do echo body:$i; done; i=9; for (( i=0; i < ${ (( i == 1 )) \
			 && break; echo 3; }; i++ )); do echo b:$i; done; echo after:$?:$i",
			"body:0\nbody:1\nbody:2\nb:0\nafter:1:1\n",
			"bash: line 1: ((: i < : arithmetic syntax error: operand expected (error token is \"< \
			 \")\n",
			0,
		),
		(
			"for (( i=0; i < ${ (( i == 1 )) && continue; echo 3; }; i++ )); do echo b:$i; done; \
			 echo after:$?:$i",
			"b:0\nafter:1:1\n",
			"bash: line 1: ((: i < : arithmetic syntax error: operand expected (error token is \"< \
			 \")\n",
			0,
		),
		(
			"for j in a b; do for (( i=0; i < ${ (( i == 1 )) && continue 2; echo 3; }; i++ )); do \
			 echo b:$i; done; echo tail:$j; done; echo after:$?:$i",
			"b:0\nb:0\nafter:1:1\n",
			"bash: line 1: ((: i < : arithmetic syntax error: operand expected (error token is \"< \
			 \")\nbash: line 1: ((: i < : arithmetic syntax error: operand expected (error token is \
			 \"< \")\n",
			0,
		),
		(
			"for (( i=0; i < ${ echo 3; (( i == 1 )) && break; }; i++ )); do echo body:$i; done; \
			 echo after:$?:$i",
			"body:0\nafter:0:1\n",
			"",
			0,
		),
		(
			"for (( i=0; i < ${ echo 3; (( i == 1 )) && continue; }; i++ )); do echo body:$i; done; \
			 echo after:$?:$i",
			"body:0\nbody:1\nbody:2\nafter:0:3\n",
			"",
			0,
		),
		(
			"for j in a b; do for (( i=0; i < ${ echo 3; (( i == 1 )) && continue 2; }; i++ )); do \
			 echo body:$j$i; done; echo tail:$j; done; echo after:$?",
			"body:a0\nbody:b0\nafter:0\n",
			"",
			0,
		),
		(
			"for (( i=0; i < 3; i += ${ echo 1; (( i == 1 )) && break; } )); do echo body:$i; done; \
			 echo after:$?:$i",
			"body:0\nbody:1\nafter:0:2\n",
			"",
			0,
		),
	]);
}

/// A zsh trap that a signal from a command substitution sets off runs
/// while the command's words expand; its `break` or `continue` lets that
/// command finish, and the loops take the count after it. In an
/// arithmetic `for`'s header the loop takes it after its test.
#[test]
fn zsh_trap_break_waits_for_the_interrupted_command() {
	check(ModeId::Zsh, &[
		(
			"trap 'break' USR1; for i in 1 2; do (kill -USR1 $$); echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do x=$(kill -USR1 $$); echo i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do echo $(kill -USR1 $$) a$i; echo i$i; done; echo \
			 after:$?",
			"a1\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do { echo $(kill -USR1 $$) a$i; }; echo i$i; done; \
			 echo after:$?",
			"a1\nafter:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'hit=1; continue' USR1; for (( i=0; i < 2 + $(if (( !hit )); then kill \
			 -USR1 $$; fi; echo 0); i++ )); do echo body:$i; done; echo after:$?:$i",
			"body:1\nafter:0:2\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do case $(kill -USR1 $$) in *) echo in$i;; esac; echo \
			 i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do for j in $(kill -USR1 $$; echo a b); do echo j$j; \
			 done; echo i$i; done; echo after:$?",
			"i1\ni2\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; i=0; while [ $(kill -USR1 $$; echo 1) = 1 ] && (( i++ < 2 )); do \
			 echo b$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do [[ $(kill -USR1 $$) == '' ]] && echo in$i; echo \
			 i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; for i in 1 2; do (( $(kill -USR1 $$; echo 1) )) && echo in$i; echo \
			 i$i; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; for j in a b; do for (( i=0; $(kill -USR1 $$; echo 0); \
			 i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?",
			"T:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; continue' USR1; for j in a b; do for (( i=0; $(kill -USR1 $$; echo 0); \
			 i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?",
			"T:0\nT:0\nafter:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'hit=1; continue' USR1; for (( i=0; i < 2; i += 1 + $(if (( !hit )); then \
			 kill -USR1 $$; fi; echo 0) )); do echo body:$i; done; echo after:$?:$i",
			"body:0\nafter:0:2\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; for (( i=$(kill -USR1 $$; echo 0); i < 2; i++ )); do echo \
			 body:$i; done; echo after:$?:$i",
			"T:0\nbody:0\nbody:1\nafter:0:2\n",
			"zsh:break:1: not in while, until, select, or repeat loop\n",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; for j in a; do for (( i=$(kill -USR1 $$; echo 0); i < 2; \
			 i++ )); do echo body:$i; done; echo tail:$j; done; echo after:$?:$i",
			"T:0\ntail:a\nafter:0:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'hit=1; break' USR1; for (( i=0; i < 2 + $(if (( !hit )); then kill -USR1 \
			 $$; fi; echo 0); i++ )); do echo body:$i; done; echo after:$?:$i",
			"after:0:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'hit=1; break' USR1; for (( i=0; i < 2 + $(if (( !hit )); then kill -USR1 \
			 $$; fi; echo 0); i++ )); do echo body:$i; echo tail:$i; done; echo after:$?:$i",
			"after:0:0\n",
			"",
			0,
		),
		(
			"hit=0; trap 'echo T:$?; hit=1; continue' USR1; for (( i=0; i < 2 + $(if (( !hit )); \
			 then kill -USR1 $$; fi; echo 0); i++ )); do echo body:$i; echo tail:$i; done; echo \
			 after:$?:$i",
			"T:0\nbody:1\ntail:1\nafter:0:2\n",
			"",
			0,
		),
		(
			"hit=0; trap 'echo T:$?; hit=1; continue' USR1; for (( i=0; i < 3; i += 1 + $(if (( !hit \
			 && i == 1 )); then kill -USR1 $$; fi; echo 0) )); do echo body:$i; echo tail:$i; done; \
			 echo after:$?:$i",
			"body:0\ntail:0\nbody:1\ntail:1\nT:0\nafter:0:3\n",
			"",
			0,
		),
	]);
}

/// bash runs a pipeline stage's DEBUG trap in the shell just before it forks
/// the stage, and looks at `breaking` only as the next command starts: a
/// `break` or `continue` there starts the stages up to that one and no later
/// one, and the shell does not wait for them. The next simple command run
/// outside a DEBUG trap waits for them after it runs; their job, with the
/// command's own program last if it forked one, gives its status and
/// `PIPESTATUS`. A `( … )` or pipeline the shell waits for joins them; a
/// command substitution or background job drops them. From the last stage's
/// trap, or a background command's, the whole command runs first. Under
/// `lastpipe` the pipeline waits for them as it ends, with `$?` as it was for
/// the last stage it never ran.
#[test]
fn a_bash_debug_trap_break_starts_the_stages_before_it() {
	check(ModeId::Bash, &[
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; echo \"after:$? \
			 ${PIPESTATUS[*]}\"; echo \"st:$? ${PIPESTATUS[*]}\"",
			"after:0 0\nst:1 1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; set -o pipefail; trap '[[ $BASH_COMMAND \
			 == false ]] && continue' DEBUG; for i in 1 2; do false | c; echo tail; done; (exit 0); \
			 echo \"st:$? ${PIPESTATUS[*]}\"",
			"st:1 1 1 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; (exit 4); echo \"st:$? \
			 ${PIPESTATUS[*]}\"",
			"st:4 1 1 4\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; true | true; echo \"st:$? \
			 ${PIPESTATUS[*]}\"",
			"st:0 1 1 0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; x=$(exit 7); echo \"st:$? \
			 ${PIPESTATUS[*]}\"",
			"st:7 7\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; echo \"c:$(echo x)\"; \
			 echo \"st:$? ${PIPESTATUS[*]}\"",
			"c:x\nst:0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; x=1; echo \"st:$? \
			 ${PIPESTATUS[*]}\"",
			"st:1 1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; f() { echo in:$?; }; trap '[[ \
			 $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1 2; do false | c; echo tail; \
			 done; f; echo \"f:$? ${PIPESTATUS[*]}\"",
			"in:0\nf:1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; f() { return 3; }; trap '[[ \
			 $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1 2; do false | c; echo tail; \
			 done; f; echo \"st:$? ${PIPESTATUS[*]}\"",
			"st:1 1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; [[ 1 ]]; echo \"st:$?\"; \
			 echo \"st2:$? ${PIPESTATUS[*]}\"",
			"st:0\nst2:1 1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; set -e; trap '[[ $BASH_COMMAND == false \
			 ]] && continue' DEBUG; for i in 1; do false | c; done; echo after; echo no",
			"after\n",
			"",
			1,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; ",
			"",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; exit 3",
			"",
			"",
			3,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c & printf t; done; wait; echo \"w:$? \
			 ${PIPESTATUS[*]}\"",
			"w:1 1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; true & wait $!; echo \
			 \"st:$? ${PIPESTATUS[*]}\"",
			"st:0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 break 2' DEBUG; for j in a b; do for i in 1 2; do false | c; done; echo j; done; echo \
			 \"st:$? ${PIPESTATUS[*]}\"",
			"st:0 0\n",
			"",
			1,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == \"echo e \
			 1>&2\" ]] && continue' DEBUG; for i in 1; do echo e >&2 | c; echo tail; done; echo \
			 \"st:$?\"",
			"st:0\n",
			"e\n",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == true ]] && \
			 continue' DEBUG; for i in 1 2; do true | false | c; echo tail; done; echo \"st:$? \
			 ${PIPESTATUS[*]}\"; echo \"st2:$? ${PIPESTATUS[*]}\"",
			"st:0 0\nst2:0 0 0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"echo body\" ]] && continue' DEBUG; for i in 1 2; do : | \
			 echo body; echo tail; done; echo \"after:$? ${PIPESTATUS[*]}\"",
			"body\nbody\nafter:0 0 0\n",
			"",
			0,
		),
		(
			"shopt -s lastpipe; trap '[[ $BASH_COMMAND == \"echo body\" ]] && continue' DEBUG; for i \
			 in 1 2; do : | echo body; echo tail; done; echo \"after:$? ${PIPESTATUS[*]}\"",
			"body\nbody\nafter:0 0 0\n",
			"",
			0,
		),
		(
			"shopt -s lastpipe; trap '[[ $BASH_COMMAND == \"read x\" ]] && continue' DEBUG; for i in \
			 1 2; do echo v$i | read x; echo \"t:$x\"; done; echo \"x:$x $? ${PIPESTATUS[*]}\"",
			"x:v2 0 0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; shopt -s lastpipe; trap '[[ \
			 $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1 2; do (exit 3); false | c; \
			 echo tail; done; echo \"st:$? ${PIPESTATUS[*]}\"",
			"st:3 1 3\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; shopt -s lastpipe; set -o pipefail; \
			 trap '[[ $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1 2; do (exit 3); false \
			 | c; echo tail; done; echo \"st:$? ${PIPESTATUS[*]}\"",
			"st:3 1 3\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"echo bg\" ]] && continue' DEBUG; for i in 1 2; do echo bg & \
			 printf t; done; wait; echo \"w:$?\"",
			"bg\nbg\nw:0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"echo b\" ]] && continue' DEBUG; for i in 1 2; do : | echo b \
			 & printf t; done; wait; echo \"w:$?\"",
			"b\nb\nw:0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; trap - DEBUG; echo \
			 \"st:$? ${PIPESTATUS[*]}\"",
			"st:1 1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap 'echo \"E:$?\"' EXIT; trap '[[ \
			 $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1 2; do false | c; echo tail; \
			 done; ",
			"E:0\n",
			"bash: line 1: continue: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; shopt -s lastpipe; trap '[[ \
			 $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1; do false | c & done; true | \
			 read x; echo \"st:$? ${PIPESTATUS[*]}\"",
			"st:1 1 0 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; shopt -s lastpipe; trap '[[ \
			 $BASH_COMMAND == false ]] && continue' DEBUG; echo x | while read l; do for i in 1; do \
			 false | c & done; echo \"in:$? ${PIPESTATUS[*]}\"; echo \"in2:$? ${PIPESTATUS[*]}\"; \
			 done; echo \"out:$? ${PIPESTATUS[*]}\"",
			"in:0 0\nin2:1 1\nout:0 0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1; do false | c & done; true | read x; echo \"st:$? \
			 ${PIPESTATUS[*]}\"",
			"st:1 1 0 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; shopt -s lastpipe; trap '[[ \
			 $BASH_COMMAND == false ]] && continue' DEBUG; for i in 1; do false | c & done; true | { \
			 read x; echo \"r:$? ${PIPESTATUS[*]}\"; }; echo \"st:$? ${PIPESTATUS[*]}\"",
			"r:1 1\nst:0 1 0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap ': d; [[ $BASH_COMMAND == false ]] \
			 && continue' DEBUG; for i in 1 2; do false | c; done; echo \"a:$? ${PIPESTATUS[*]}\"; \
			 echo \"b:$? ${PIPESTATUS[*]}\"",
			"a:0 0\nb:1 1 1\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; nosuchcmd; echo \"st:$? \
			 ${PIPESTATUS[*]}\"",
			"st:127 1 1 127\n",
			"bash: line 1: nosuchcmd: command not found\n",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == false ]] && \
			 continue' DEBUG; for i in 1 2; do false | c; echo tail; done; coproc true; wait $!; \
			 echo \"st:$? ${PIPESTATUS[*]}\"",
			"st:0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == *SUBSHELL* ]] \
			 && continue' DEBUG; for i in 1; do echo $BASH_SUBSHELL >&2 | c & done; wait",
			"",
			"1\n",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == *SUBSHELL* ]] \
			 && continue' DEBUG; for i in 1; do echo $BASH_SUBSHELL >&2 | c; done; wait",
			"",
			"0\n",
			0,
		),
	]);
}

/// bash expands an arithmetic `for` expression before its DEBUG trap
/// (`eval_arith_for_expr`): the trap sees the status of a command
/// substitution in it, and `BASH_COMMAND` is the expanded text, which stays
/// after the loop. The trap cannot change values already expanded; `set -x`
/// traces the expression after the trap.
#[test]
fn bash_names_an_arith_for_expression_as_expanded() {
	check(ModeId::Bash, &[
		(
			"x=1; trap 'echo \"D:[$BASH_COMMAND]:$?\"' DEBUG; for (( i=$x ; i<2; i++ )); do :; done",
			"D:[((i=1 ))]:0\nD:[((i<2))]:0\nD:[:]:0\nD:[((i++ ))]:0\nD:[((i<2))]:0\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]:$?\"' DEBUG; for ((i=$(echo 0; exit 3); i<1; i++)); do \
			 :; done; echo a:$?",
			"D:[((i=0))]:3\nD:[((i<1))]:3\nD:[:]:3\nD:[((i++))]:0\nD:[((i<1))]:0\nD:[echo \
			 a:$?]:0\na:0\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]:$?\"' DEBUG; for ((i=$(exit 3; ); i<1; i++)); do :; \
			 done; echo a:$?",
			"D:[((i=))]:3\nD:[echo a:$?]:1\na:1\n",
			"bash: line 1: ((: i=: arithmetic syntax error: operand expected (error token is \"=\")\n",
			0,
		),
		(
			"n=2; trap 'n=5; echo \"D:[$BASH_COMMAND]\"' DEBUG; for ((i=0; i<$n; i++)); do break; \
			 done",
			"D:[((i=0))]\nD:[((i<5))]\nD:[break]\n",
			"",
			0,
		),
		(
			"trap \"echo X:\\$BASH_COMMAND\" EXIT; n=1; for ((i=0;i<$n;i++)); do :; done",
			"X:((i<1))\n",
			"",
			0,
		),
		(
			"a=(5 6); trap 'echo \"D:[$BASH_COMMAND]:$?\"' DEBUG; for ((i=${a[1]}; i<7; i++)); do :; \
			 done",
			"D:[((i=6))]:0\nD:[((i<7))]:0\nD:[:]:0\nD:[((i++))]:0\nD:[((i<7))]:0\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]:$?\"' DEBUG; for ((i=0; i<\"1\"; i++)); do :; done",
			"D:[((i=0))]:0\nD:[((i<1))]:0\nD:[:]:0\nD:[((i++))]:0\nD:[((i<1))]:0\n",
			"",
			0,
		),
		(
			"trap 'echo \"D:[$BASH_COMMAND]:$?\"' DEBUG; for ((i=1; i<2; i++)); do :; done",
			"D:[((i=1))]:0\nD:[((i<2))]:0\nD:[:]:0\nD:[((i++))]:0\nD:[((i<2))]:0\n",
			"",
			0,
		),
		(
			"x=1; trap 'echo \"D:[$BASH_COMMAND]\"; x=9' DEBUG; for ((i=$x; i<$x+1; i++)); do echo \
			 i:$i; done",
			"D:[((i=1))]\nD:[((i<9+1))]\nD:[echo i:$i]\ni:1\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo \
			 i:$i]\ni:2\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo \
			 i:$i]\ni:3\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo \
			 i:$i]\ni:4\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo \
			 i:$i]\ni:5\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo \
			 i:$i]\ni:6\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo \
			 i:$i]\ni:7\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo \
			 i:$i]\ni:8\nD:[((i++))]\nD:[((i<9+1))]\nD:[echo i:$i]\ni:9\nD:[((i++))]\nD:[((i<9+1))]\n",
			"",
			0,
		),
		(
			"shopt -s extdebug; trap '[[ $BASH_COMMAND == \"((i<2))\" ]] && false' DEBUG; for \
			 ((i=$(echo 0); i<2; i++)); do echo b:$i; done; echo a:$?",
			"",
			"",
			0,
		),
		(
			"set -x; x=1; trap ':' DEBUG; for ((i=$x; i<2; i++)); do :; done",
			"",
			"+ x=1\n+ trap : DEBUG\n++ :\n+ (( i=1 ))\n++ :\n+ (( i<2 ))\n++ :\n+ :\n++ :\n+ (( i++ \
			 ))\n++ :\n+ (( i<2 ))\n",
			0,
		),
		(
			"shopt -s extdebug; i=5; trap '[[ $BASH_COMMAND != \"((i=0))\" ]]' DEBUG; for ((i=$(echo \
			 0); i<7; i++)); do echo b:$i; done; echo a:$?",
			"b:5\nb:6\na:0\n",
			"",
			0,
		),
	]);
}

/// Trapped signals that reach a bash `wait` together (the shell was stopped
/// while they came) nest their handlers: the highest-numbered one runs first
/// and jumps out of the `wait`, and the traps of the others never run. The
/// `wait` returns 128 + that signal's number.
#[test]
fn bash_signals_that_end_a_wait_together_run_one_trap() {
	check(ModeId::Bash, &[
		(
			"trap 'echo U1:$?' USR1; trap 'echo U2:$?' USR2; sleep 1 & p=$!; (sleep 0.2; kill -STOP \
			 $$; kill -USR1 $$; kill -USR2 $$; kill -CONT $$) & wait $p; echo W:$?",
			"U2:140\nW:140\n",
			"",
			0,
		),
		(
			"trap 'echo U1:$?' USR1; trap 'echo U2:$?' USR2; sleep 1 & p=$!; (sleep 0.2; kill -STOP \
			 $$; kill -USR2 $$; kill -USR1 $$; kill -CONT $$) & wait $p; echo W:$?",
			"U2:140\nW:140\n",
			"",
			0,
		),
		(
			"trap 'echo U1:$?' USR1; trap 'echo U2:$?' USR2; sleep 1 & p=$!; (sleep 0.2; kill -STOP \
			 $$; kill -USR1 $$; kill -CONT $$) & wait $p; echo W:$?",
			"U1:138\nW:138\n",
			"",
			0,
		),
		(
			"trap 'echo U1:$?' USR1; trap 'echo U2:$?' USR2; for i in 1 2; do sleep 1 & p=$!; (sleep \
			 0.2; kill -STOP $$; kill -USR1 $$; kill -USR2 $$; kill -CONT $$) & wait $p; echo \
			 W$i:$?; done",
			"U2:140\nW1:140\nU2:140\nW2:140\n",
			"",
			0,
		),
	]);
}

/// bash forks the stage, or background command, whose DEBUG trap ran `break`
/// or `continue` after the trap, and the child has `breaking` too: a function
/// or `eval` it runs runs none of its commands, as does one that the shell
/// runs itself (`lastpipe`); the stages forked before the trap ran run theirs.
#[test]
fn a_bash_stage_whose_debug_trap_broke_runs_no_function_body() {
	check(ModeId::Bash, &[
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == c ]] && \
			 continue' DEBUG; for i in 1 2; do echo body | c; echo tail; done; echo \"after:$? \
			 ${PIPESTATUS[*]}\"",
			"after:0 0 0\n",
			"",
			0,
		),
		(
			"c() { while read -r l; do echo \"$l\"; done; }; trap '[[ $BASH_COMMAND == c ]] && \
			 continue' DEBUG; for i in 1 2; do echo b | c & printf t; done; wait; echo \"w:$?\"",
			"w:0\n",
			"",
			0,
		),
		(
			"c() { echo in; }; trap '[[ $BASH_COMMAND == c ]] && continue' DEBUG; for i in 1 2; do : \
			 | c; echo tail; done; echo \"after:$? ${PIPESTATUS[*]}\"",
			"after:0 0 0\n",
			"",
			0,
		),
		(
			"shopt -s lastpipe; c() { echo in; }; trap '[[ $BASH_COMMAND == c ]] && continue' DEBUG; \
			 for i in 1 2; do : | c; echo tail; done; echo \"after:$? ${PIPESTATUS[*]}\"",
			"after:0 0 0\n",
			"",
			0,
		),
		(
			"c() { echo in; }; trap '[[ $BASH_COMMAND == c ]] && continue' DEBUG; for i in 1 2; do c \
			 & wait $!; echo \"w:$?\"; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"c() { echo in; return 3; }; trap '[[ $BASH_COMMAND == c ]] && break' DEBUG; for i in 1 \
			 2; do : | c; echo tail; done; echo \"after:$? ${PIPESTATUS[*]}\"",
			"after:0 0 0\n",
			"",
			0,
		),
		(
			"c() { echo in >&2; }; trap '[[ $BASH_COMMAND == c ]] && continue' DEBUG; for i in 1 2; \
			 do c | :; echo tail; done; echo \"after:$? ${PIPESTATUS[*]}\"",
			"after:0 0\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == \"eval echo in\" ]] && continue' DEBUG; for i in 1 2; do : | \
			 eval echo in; echo tail; done; echo \"after:$? ${PIPESTATUS[*]}\"",
			"after:0 0 0\n",
			"",
			0,
		),
		(
			"c() { echo in >&2; }; trap '[[ $BASH_COMMAND == c ]] && continue' DEBUG; for i in 1 2; \
			 do c | : & wait; echo tail; done; echo after:$?",
			"after:0\n",
			"",
			0,
		),
	]);
}

/// bash saves `PIPESTATUS` before a DEBUG, ERR, RETURN or signal trap's
/// action and puts it back after (`run_debug_trap`, `_run_trap_internal`,
/// `run_pending_traps`): the commands of the action leave it as the
/// trapped code had it, also when the action ends with `continue`.
#[test]
fn a_bash_trap_action_leaves_pipestatus_as_it_found_it() {
	check(ModeId::Bash, &[
		("trap ': d' DEBUG; false | false | true; echo \"${PIPESTATUS[*]}\"", "1 1 0\n", "", 0),
		(
			"trap 'true | false' DEBUG; false | true; echo \"${PIPESTATUS[*]}\"; echo \
			 \"${PIPESTATUS[*]}\"",
			"1 0\n0\n",
			"",
			0,
		),
		("trap ': e' ERR; false | false; echo \"${PIPESTATUS[*]}\"", "1 1\n", "", 0),
		(
			"set -T; f() { false | true; }; trap ': r' RETURN; f; echo \"${PIPESTATUS[*]}\"",
			"0\n",
			"",
			0,
		),
		(
			"trap ': d; [[ $BASH_COMMAND == true ]] && continue' DEBUG; for i in 1 2; do false | \
			 false; true; done; echo \"${PIPESTATUS[*]}\"",
			"0\n",
			"",
			0,
		),
		("trap 'x=1' DEBUG; false | (exit 3); echo \"$? ${PIPESTATUS[*]}\"", "3 1 3\n", "", 0),
	]);
}

/// bash's `BASH_COMMAND` is the command as its printer makes it
/// (`print_simple_command`, `print_cond_command`, `print_arith_command` and
/// the `for`, `select` and `case` heads), not its source: words joined by
/// one space, `$'…'` in single quotes, `$"…"` as `"…"`, command
/// substitutions re-printed, the fd of a dup or close written out and a space
/// after a redirection operator, a `|&` as `2>&1`, here-document bodies on
/// the lines after, aliases expanded; `[[ … ]]` without its extra blanks,
/// `(( … ))` as written. Also in an `eval`, a function body and a command
/// substitution.
#[test]
fn a_bash_debug_trap_sees_the_command_as_bash_prints_it() {
	check(ModeId::Bash, &[
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; echo   a    b\t c",
			"<echo a b c>\na b c\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; x=q; echo 'a b' \"c  d\" $'x\\ty' \
			 a\\ b \"$x\"'y'\\z",
			"<x=q>\n<echo 'a b' \"c  d\" 'x\ty' a\\ b \"$x\"'y'\\z>\na b c  d x\ty a b qyz\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; echo $'a\\'b' $\"hi  there\"",
			"<echo 'a'\\''b' \"hi  there\">\na'b hi  there\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; echo e >&2 2>/dev/null",
			"<echo e 1>&2 2> /dev/null>\n",
			"e\n",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; x=1 y=\"a b\" echo hi >/dev/null",
			"<x=1 y=\"a b\" echo hi > /dev/null>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; a=(1 2 \"x y\"); declare -a b=(1  \
			 2); a[1]=x a[2]+=y",
			"<a=(1 2 \"x y\")>\n<declare -a b=(1 2)>\n<a[1]=x a[2]+=y>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; declare -A m=([k]=v [j]=\"a b\"); \
			 export  A=1   B",
			"<declare -A m=([k]=v [j]=\"a b\")>\n<export A=1 B>\n",
			"",
			0,
		),
		// bash 5.2.37: stdout "<: > /dev/null < /dev/null 2>> /dev/null {fd}>
		// /dev/null>\n<: >| /dev/null 0<> /dev/null &>> /dev/null>\n", stderr "",
		// status 0.
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; : 1>/dev/null 0</dev/null \
			 2>>/dev/null {fd}>/dev/null; : >| /dev/null <> /dev/null &>> /dev/null",
			"<: > /dev/null < /dev/null 2>> /dev/null {fd}> /dev/null>\n<: >| /dev/null <> /dev/null \
			 &>> /dev/null>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; : >&- 2>&- 0<&-",
			"<: 1>&- 2>&- 0>&->\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; : <<< $x; : <<< 'a  b'",
			"<: <<< $x>\n<: <<< 'a  b'>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; read x <<EOF\nhi $y\nEOF\necho \
			 \"[$x]\"",
			"<read x <<EOF\nhi $y\nEOF\n>\n<echo \"[$x]\">\n[hi]\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; read x <<-EOF\n\thi\n\tEOF\necho \
			 \"[$x]\"",
			"<read x <<-EOF\nhi\nEOF\n>\n<echo \"[$x]\">\n[hi]\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; read x <<'EOF' >/dev/null\na  \
			 b\nEOF\n",
			"<read x <<'EOF' > /dev/null\na  b\nEOF\n>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; echo \"$(echo hi;   echo x)\" `echo  \
			 y`",
			"<echo \"$(echo hi; echo x)\" `echo  y`>\nhi\nx y\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; [[  -z  $x  ||  a ==  'b  c'* ]]; [[ \
			 ab =~ ^(a)b$ ]]; [[ ! -n x && ( a < b ) ]]",
			"<[[ -z $x || a == 'b  c'* ]]>\n<[[ ab =~ ^(a)b$ ]]>\n<[[ ! -n x && ( a < b ) ]]>\n",
			"",
			1,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; ((   x =  1   )); (( y=x+1 ))",
			"<((   x =  1   ))>\n<(( y=x+1 ))>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; TIMEFORMAT=; time : 2>/dev/null",
			"<TIMEFORMAT=>\n<: 2> /dev/null>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; ! true; ! false >/dev/null",
			"<true>\n<false > /dev/null>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; f() { echo   in \"$1\"; }; f a  b",
			"<f a b>\nin a\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; eval 'echo  x;   echo y'",
			"<eval 'echo  x;   echo y'>\n<echo x>\nx\n<echo y>\ny\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; shopt -s expand_aliases; alias \
			 e='echo  x'\ne  y",
			"<shopt -s expand_aliases>\n<alias e='echo  x'>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; for i in $'a\\tb' $\"x  y\" 'c d'; \
			 do :; done",
			"<for i in 'a\tb' \"x  y\" 'c d'>\n<:>\n<for i in 'a\tb' \"x  y\" 'c d'>\n<:>\n<for i in \
			 'a\tb' \"x  y\" 'c d'>\n<:>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; case $'a\\tb' in x) :;; esac; case \
			 \"a  b\" in *) :;; esac",
			"<case 'a\tb' in >\n<case \"a  b\" in >\n<:>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; select v in $'a\\tb' \"c  d\"; do \
			 break; done <<< 1 2>/dev/null",
			"<select v in 'a\tb' \"c  d\">\n<break>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; echo a \\\n  b >/dev/null",
			"<echo a b > /dev/null>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; set -T; f() { echo \"$(echo   in)\"; \
			 }; x=$(f)",
			"<set -T>\n<x=$(f)>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; echo \"a'b\" 'c\"d' \"\\$x\" \
			 >/dev/null",
			"<echo \"a'b\" 'c\"d' \"\\$x\" > /dev/null>\n",
			"",
			0,
		),
		(
			"trap '[[ $BASH_COMMAND == *\"2>&1\" ]] && printf \"<%s>\\n\" \"$BASH_COMMAND\" >&2' \
			 DEBUG; echo a |& read x; echo a 2>&1 | read x",
			"",
			"<echo a 2>&1>\n<echo a 2>&1>\n",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; set -T; f() { echo   in  \"$1\" \
			 >/dev/null; }; f a",
			"<set -T>\n<f a>\n<f a>\n<echo in \"$1\" > /dev/null>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; eval $'echo  a\\necho   b'",
			"<eval 'echo  a\necho   b'>\n<echo a>\na\n<echo b>\nb\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\" >&2' DEBUG; set -T; x=$(echo   a  $'b\\tc'); \
			 echo \"$x\"",
			"a b\tc\n",
			"<set -T>\n<x=$(echo a 'b\tc')>\n<echo a 'b\tc'>\n<echo \"$x\">\n",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; for w in \"$(echo   a)\"; do :; \
			 done; case `echo  b` in b) :;; esac",
			"<for w in \"$(echo a)\">\n<:>\n<case `echo  b` in >\n<:>\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; shopt -s expand_aliases; alias \
			 e='echo  x'\n:; e  y",
			"<shopt -s expand_aliases>\n<alias e='echo  x'>\n<:>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; shopt -s expand_aliases; alias a='b  \
			 x' b='echo  y'\na  z",
			"<shopt -s expand_aliases>\n<alias a='b  x' b='echo  y'>\n<echo y x z>\ny x z\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; shopt -s expand_aliases; alias a='b  \
			 x' b='echo  y'\n:; a  z",
			"<shopt -s expand_aliases>\n<alias a='b  x' b='echo  y'>\n<:>\n<echo y x z>\ny x z\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; shopt -s expand_aliases; alias \
			 s='echo ' w='x  y'\ns w  z",
			"<shopt -s expand_aliases>\n<alias s='echo ' w='x  y'>\n<echo x y z>\nx y z\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; shopt -s expand_aliases; alias \
			 s='echo ' w='x  y'\n:; s w  z",
			"<shopt -s expand_aliases>\n<alias s='echo ' w='x  y'>\n<:>\n<echo x y z>\nx y z\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG; set -T; f() {\ne  y\n}; f",
			"<set -T>\n<f>\n<f>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG; set -T; f() { :; e  y; }; f",
			"<set -T>\n<f>\n<f>\n<:>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\" \
			 >&2' DEBUG; set -T; v=$(e  y); echo \"$v\"",
			"x y\n",
			"<set -T>\n<v=$(e y)>\n<echo x y>\n<echo \"$v\">\n",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\" \
			 >&2' DEBUG; set -T; v=$(:; e  y); echo \"$v\"",
			"x y\n",
			"<set -T>\n<v=$(:; e y)>\n<:>\n<echo x y>\n<echo \"$v\">\n",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\" \
			 >&2' DEBUG; set -T; v=$(\ne  y\n); echo \"$v\"",
			"x y\n",
			"<set -T>\n<v=$(e y)>\n<echo x y>\n<echo \"$v\">\n",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG; shopt -s expand_aliases; alias \
			 e='echo  x'\ne  y >/dev/null; e  z",
			"<shopt -s expand_aliases>\n<alias e='echo  x'>\n<echo x y > /dev/null>\n<echo x z>\nx \
			 z\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG\n: 2>&01; : 00<&0; : 2>&01-; : \
			 2>&0001-; echo after",
			"<: 2>&1>\n<: 0<&0>\n<: 2>&1->\n<: 2>&1->\n<echo after>\nafter\n",
			"",
			0,
		),
		(
			"trap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG\nexec 3>&1; : 4>&03-; exec 3>&1; : \
			 4<&0003-; echo after",
			"<exec 3>&1>\n<: 4>&3->\n<exec 3>&1>\n<: 4<&3->\n<echo after>\nafter\n",
			"",
			0,
		),
	]);
}

/// A command that starts with an alias is placed at the alias word: its
/// lines (`LINENO`, `BASH_LINENO`, `caller`), its trace, the functions it
/// defines (`declare -f`, `type`, `declare -F`), its error messages and the
/// `BASH_COMMAND` of its DEBUG and ERR traps are bash's, also for an alias
/// in an `eval`, with a here-document, with several commands or a newline
/// in its value, and after an assignment, a redirection or `!`.
#[test]
fn a_command_that_starts_with_an_alias_keeps_its_lines_and_text() {
	check(ModeId::Bash, &[
		(
			"shopt -s expand_aliases; alias e='echo  x'\ne $LINENO\n:; e $LINENO\ne \\\n$LINENO",
			"x 2\nx 3\nx 4\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\nf() { e \"${BASH_LINENO[0]}\" \"$(caller)\" \
			 $LINENO; }\nalias g='f'\n\ng\n:; g",
			"x 5 5 NULL 2\nx 6 6 NULL 2\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\nf() { caller 0; }\nalias g='f '\n\ng e",
			"",
			"",
			1,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\nset -x\ne  y\n:; e  z\ne $(e w)",
			"x y\nx z\nx x w\n",
			"+ echo x y\n+ :\n+ echo x z\n++ echo x w\n+ echo x x w\n",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\nPS4='+$LINENO: '; set -x\ne y\n\ne z; (( \
			 1+1 )); [[ a == a ]]; for i in 1; do :; done",
			"x y\nx z\n",
			"+3: echo x y\n+5: echo x z\n+5: ((  1+1  ))\n+5: [[ a == a ]]\n+5: for i in 1\n+5: :\n",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\nf() {\ne  y\n:; e  z\n}\ndeclare -f f; type \
			 f; f",
			"f () \n{ \n    echo x y;\n    :;\n    echo x z\n}\nf is a function\nf () \n{ \n    echo \
			 x y;\n    :;\n    echo x z\n}\nx y\nx z\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ne y; f() { e  z; }; declare -f f; f",
			"x y\nf () \n{ \n    echo x z\n}\nx z\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias d='f() { echo  in; }'\nd\ndeclare -f f; f",
			"f () \n{ \n    echo in\n}\nin\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\nalias fn='function '\nfn f { e  z; \
			 }\ndeclare -f f; type f; f",
			"f () \n{ \n    echo x z\n}\nf is a function\nf () \n{ \n    echo x z\n}\nx z\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ne ${x!}\necho after",
			"after\n",
			"bash: line 2: ${x!}: bad substitution\n",
			0,
		),
		// bash 5.2.37: stdout "after\n", stderr "bash: line 2: 1+: syntax error:
		// operand expected (error token is \"+\")\n", status 0.
		(
			"shopt -s expand_aliases; alias e='echo  x'\ne $((1+))\necho after",
			"after\n",
			"bash: line 2: 1+: arithmetic syntax error: operand expected (error token is \"+\")\n",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ne ${x?unset here}",
			"",
			"bash: line 2: x: unset here\n",
			127,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ne y )",
			"",
			"bash: -c: line 2: syntax error near unexpected token `)'\nbash: -c: line 2: `e y )'\n",
			2,
		),
		(
			"shopt -s expand_aliases; alias nf='false '\ntrap 'echo \"err[$BASH_COMMAND] $LINENO\"' \
			 ERR\nnf x\n:; nf  y",
			"err[false x] 3\nerr[false y] 4\n",
			"",
			1,
		),
		// bash 5.2.37: stdout "x y\nf 2 environment\n", stderr "", status 0.
		(
			"shopt -s expand_aliases; alias e='echo  x'\ne y; f() { :; }\nshopt -s extdebug; declare \
			 -F f",
			"x y\nf 2 bash\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG\neval $'e  y\\n:; e  z'",
			"<eval 'e  y\n:; e  z'>\n<echo x y>\nx y\n<:>\n<echo x z>\nx z\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'echo \"[$LINENO] $BASH_COMMAND\"' \
			 DEBUG\ne y; if :; then\ne $LINENO\nfi",
			"[3] echo x y\nx y\n[3] :\n[4] echo x $LINENO\nx 4\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias r='read -r v'\ntrap 'printf \"<%s>\\n\" \
			 \"$BASH_COMMAND\"' DEBUG\nr <<EOF\nhello\nEOF\necho \"$v\"",
			"<read -r v <<EOF\nhello\nEOF\n>\n<echo \"$v\">\nhello\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias two='echo a; echo'\ntrap 'printf \"<%s>\\n\" \
			 \"$BASH_COMMAND\"' DEBUG\ntwo  c",
			"<echo a>\na\n<echo c>\nc\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias nl=$'echo a\\necho'\ntrap 'echo \"[$LINENO] \
			 $BASH_COMMAND\"' DEBUG\nnl b $LINENO",
			"[3] echo a\na\n[3] echo b $LINENO\nb 3\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG\nv=1 e  y; >/dev/null e  z; ! e  w",
			"<v=1 echo x y>\nx y\n<echo x z > /dev/null>\n<echo x w>\nx w\n",
			"",
			1,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG\n{\ne  y\n}",
			"<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG\ne  y; {\ne  z\n}",
			"<echo x y>\nx y\n<echo x z>\nx z\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG\ne  y &&\ne  z",
			"<echo x y>\nx y\n<echo x z>\nx z\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases; alias e='echo  x'\nset -x\ne y; f() { e z; }; f",
			"x y\nx z\n",
			"+ echo x y\n+ f\n+ echo x z\n",
			0,
		),
		(
			"shopt -s expand_aliases\nalias echo1='echo E'\nec\\\nho1 \"$LINENO\"\necho after:$LINENO",
			"E 4\nafter:5\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases\nalias echo1='echo E'\ne\\\nc\\\nho1 \"$LINENO\"\necho \
			 after:$LINENO",
			"E 5\nafter:6\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases\nalias echo1='echo E'\ntrap 'printf \"<%s:%s>\\n\" \
			 \"$BASH_COMMAND\" \"$LINENO\"' DEBUG\nec\\\nho1 \"$LINENO\"\necho after:$LINENO",
			"<echo E \"$LINENO\":5>\nE 5\n<echo after:$LINENO:6>\nafter:6\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases\nalias ff='f'\nf() { echo \"in:$LINENO \
			 caller:${BASH_LINENO[0]}\"; }\nf\\\nf\necho after:$LINENO",
			"in:3 caller:5\nafter:6\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases\nalias echo1='echo E'\nset -x\nec\\\nho1 \"$LINENO\" \
			 2>/dev/null\necho after:$LINENO",
			"E 5\nafter:6\n",
			"+ echo E 5\n+ echo after:6\n",
			0,
		),
		(
			"shopt -s expand_aliases\nalias a=$'\\n\\necho  pre'\ntrap 'printf \"<%s>\\n\" \
			 \"$BASH_COMMAND\"' DEBUG\na \"$LINENO\"\necho after:$LINENO",
			"<echo pre \"$LINENO\">\npre 4\n<echo after:$LINENO>\nafter:5\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases\nalias a=$'\\n\\necho  pre'\nalias b='a '\ntrap 'printf \
			 \"<%s>\\n\" \"$BASH_COMMAND\"' DEBUG\nb x \"$LINENO\"\necho after:$LINENO",
			"<echo pre x \"$LINENO\">\npre x 5\n<echo after:$LINENO>\nafter:6\n",
			"",
			0,
		),
		(
			"shopt -s expand_aliases\nalias n=$'\\n'\ntrap 'printf \"<%s>\\n\" \"$BASH_COMMAND\"' \
			 DEBUG\nn echo x \"$LINENO\"\necho after:$LINENO",
			"<echo x \"$LINENO\">\nx 4\n<echo after:$LINENO>\nafter:5\n",
			"",
			0,
		),
	]);
}

/// zsh parses the whole `-c` text first, so an alias it defines works in
/// the text that an `eval` or a `$( )` parses later. A list there that
/// starts with an alias starts at the alias word, and `$ZSH_DEBUG_CMD` is
/// the list as zsh prints its code: aliases expanded, also after an
/// assignment or `!`, in a function definition and where the alias text
/// holds a `;`. `LINENO`, xtrace, `functions`, error messages and the
/// ZERR trap of such lists stay as zsh has them.
#[test]
fn a_zsh_debug_trap_sees_an_aliased_list_as_zsh_prints_it() {
	check(ModeId::Zsh, &[
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'e  y'",
			"<eval 'e  y'>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 $'e  y\\n:; e  z'",
			"<eval $'e  y\\n:; e  z'>\n<echo x y>\nx y\n<:>\n<echo x z>\nx z\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 ':; e  y'",
			"<eval ':; e  y'>\n<:>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\nv=$(e  \
			 y); print -r -- $v",
			"<v=$(e  y) >\n<print -r -- $v>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\nv=$(\ne  y\n); print -r -- $v",
			"<v=$(\ne  y\n) >\n<print -r -- $v>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'f() {\ne  y\n}'; f",
			"<eval 'f() {\ne  y\n}'>\n<f () {\n\techo x y\n}>\n<f>\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'f() { :; e  y; }'; f",
			"<eval 'f() { :; e  y; }'>\n<f () {\n\t:\n\techo x y\n}>\n<f>\n<:>\n<echo \
			 x y>\nx y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'eval \"e  y\"'",
			"<eval 'eval \"e  y\"'>\n<eval \"e  y\">\n<echo x y>\nx y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'v=1 e  y; ! e  w'",
			"<eval 'v=1 e  y; ! e  w'>\n<v=1 echo x y>\nx y\n<! echo x w>\nx w\n",
			"",
			1,
		),
		(
			"alias two='echo a; echo'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'two  c'",
			"<eval 'two  c'>\n<echo a>\na\n<echo c>\nc\n",
			"",
			0,
		),
		(
			"alias a='b  x' b='echo  y'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'a  z'",
			"<eval 'a  z'>\n<echo y x z>\ny x z\n",
			"",
			0,
		),
		(
			"alias s='echo ' w='x  y'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 's w  z'",
			"<eval 's w  z'>\n<echo x y z>\nx y z\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'e  y && e  z'",
			"<eval 'e  y && e  z'>\n<echo x y && echo x z>\nx y\nx z\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'print -r -- $(e  y)'",
			"<eval 'print -r -- $(e  y)'>\n<print -r -- $(e  y)>\n<echo x y> x y\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\ne  y",
			"<e y>\n",
			"zsh:3: command not found: e\n",
			127,
		),
		(
			"trap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval 'echo  y; :'",
			"<eval 'echo  y; :'>\n<echo y>\ny\n<:>\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\neval 'f() {\ne  y\n}'; functions f",
			"f () {\n\techo x y\n}\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\neval $'e $LINENO\\n:; e $LINENO\\ne  $LINENO'",
			"x 1\nx 2\nx 3\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\neval $'g() {\\ne  $LINENO\\n}'; g",
			"x 1\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\nsetopt xtrace\neval $'e  y\\n:; e  z'",
			"x y\nx z\n",
			"+zsh:3> eval $'e  y\\n:; e  z'\n+(eval):1> echo x y\n+(eval):2> \
			 :\n+(eval):2> echo x z\n",
			0,
		),
		(
			"alias e='echo  x'\neval $'f() {\\ne  y\\n}'; setopt xtrace; f",
			"x y\n",
			"+zsh:2> f\n+f:1> echo x y\n",
			0,
		),
		(
			"alias e='echo  x'\neval 'e ${x?unset here}'",
			"",
			"(eval):1: x: unset here\n",
			1,
		),
		(
			"alias e='echo  x'\neval 'e y )'",
			"",
			"(eval):1: parse error near `)'\n",
			1,
		),
		(
			"alias e='echo  x'\nTRAPZERR() { print -r -- \"err $LINENO\" }\nalias \
			 nf='false '\neval $'nf x\\n:; nf  y'",
			"err 0\nerr 0\n",
			"",
			1,
		),
		(
			"alias -s txt='echo open'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'f.txt'",
			"<eval 'f.txt'>\n<echo open f.txt>\nopen f.txt\n",
			"",
			0,
		),
		(
			"alias -s txt='echo open '\nalias e='echo  x'\ntrap 'print -r -- \
			 \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval 'f.txt e  y'",
			"<eval 'f.txt e  y'>\n<echo open f.txt echo x y>\nopen f.txt echo x y\n",
			"",
			0,
		),
		(
			"alias -g G='| read v'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'echo a G; echo v:$v'",
			"<eval 'echo a G; echo v:$v'>\n<echo a | read v>\n<echo v:$v>\nv:a\n",
			"",
			0,
		),
		(
			"alias -g G='echo  g'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'G  x'",
			"<eval 'G  x'>\n<echo g x>\ng x\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'e  e'",
			"<eval 'e  e'>\n<echo x e>\nx e\n",
			"",
			0,
		),
		(
			"alias -g G='| read v'\nalias e='echo  x'\ntrap 'print -r -- \
			 \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval 'e  a G; echo v:$v'",
			"<eval 'e  a G; echo v:$v'>\n<echo x a | read v>\n<echo v:$v>\nv:x a\n",
			"",
			0,
		),
		(
			"alias -g G='| tr a b'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'echo a \"G\"'",
			"<eval 'echo a \"G\"'>\n<echo a \"G\">\na G\n",
			"",
			0,
		),
		(
			"alias -g G='| read v'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'f() { echo a G; }'; f; echo v:$v",
			"<eval 'f() { echo a G; }'>\n<f () {\n\techo a | read v\n}>\n<f>\n<echo a \
			 | read v>\n<echo v:$v>\nv:a\n",
			"",
			0,
		),
		(
			"alias nl=$'echo a\\necho'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'nl b'",
			"<eval 'nl b'>\n<echo a>\na\n<echo b>\nb\n",
			"",
			0,
		),
		(
			"alias nl=$'echo a\\necho'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'nl b; :'",
			"<eval 'nl b; :'>\n<echo a>\na\n<echo b>\nb\n<:>\n",
			"",
			0,
		),
		(
			"alias nl=$'echo a;echo'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' \
			 DEBUG\neval 'nl b'",
			"<eval 'nl b'>\n<echo a>\na\n<echo b>\nb\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 $'e <<EOF\\nbody\\nEOF'",
			"<eval $'e <<EOF\\nbody\\nEOF'>\n<echo x <<EOF\nbody\nEOF>\nx\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 $'e <<EOF\\nbody\\nEOF\\n:'",
			"<eval $'e <<EOF\\nbody\\nEOF\\n:'>\n<echo x <<EOF\nbody\nEOF>\nx\n<:>\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 $'e <<EOF; e <<E2\\nbody\\nEOF\\nb2\\nE2'",
			"<eval $'e <<EOF; e <<E2\\nbody\\nEOF\\nb2\\nE2'>\n<echo x \
			 <<EOF\nbody\nEOF>\nx\n<echo x <<E2\nb2\nE2>\nx\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 $'e <<-EOF\\n\\tbody\\n\\tEOF'",
			"<eval $'e <<-EOF\\n\\tbody\\n\\tEOF'>\n<echo x <<EOF\nbody\nEOF>\nx\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 $'e <<\\'EOF\\'\\nbody\\nEOF'",
			"<eval $'e <<\\'EOF\\'\\nbody\\nEOF'>\n<echo x <<'EOF'\nbody\nEOF>\nx\n",
			"",
			0,
		),
		(
			"alias e='echo  x'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 $'echo y <<EOF\\nbody\\nEOF\\ne z'",
			"<eval $'echo y <<EOF\\nbody\\nEOF\\ne z'>\n<echo y \
			 <<EOF\nbody\nEOF>\ny\n<echo x z>\nx z\n",
			"",
			0,
		),
		(
			"alias -s txt='echo open'\nalias pass='echo '\ntrap 'print -r -- \
			 \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval 'f.txt x; pass f.txt'",
			"<eval 'f.txt x; pass f.txt'>\n<echo open f.txt x>\nopen f.txt x\n<echo \
			 f.txt>\nf.txt\n",
			"",
			0,
		),
		(
			"alias -s txt='echo open'\nalias pass='echo '\ntrap 'print -r -- \
			 \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval 'f.txt x; pass f.txt; g.txt; echo \
			 f.txt'",
			"<eval 'f.txt x; pass f.txt; g.txt; echo f.txt'>\n<echo open f.txt \
			 x>\nopen f.txt x\n<echo f.txt>\nf.txt\n<echo open g.txt>\nopen \
			 g.txt\n<echo f.txt>\nf.txt\n",
			"",
			0,
		),
		(
			"alias echo1='echo E'\ntrap 'print -r -- \"D:$ZSH_DEBUG_CMD\"' \
			 DEBUG\neval 'ec\\\nho1 \"$LINENO\"\necho after:$LINENO'",
			"D:eval 'ec\\\nho1 \"$LINENO\"\necho after:$LINENO'\nD:echo E \
			 \"$LINENO\"\nE 2\nD:echo after:$LINENO\nafter:3\n",
			"",
			0,
		),
		(
			"alias echo1='echo E'\neval 'e\\\nc\\\nho1 \"$LINENO\"\necho \
			 after:$LINENO'",
			"E 3\nafter:4\n",
			"",
			0,
		),
		(
			"alias e='echo  X'\nalias r='read v'\ntrap 'print -r -- \
			 \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval 'r <<EOF\nhello\nEOF\ne $v'",
			"<eval 'r <<EOF\nhello\nEOF\ne $v'>\n<read v <<EOF\nhello\nEOF>\n<echo X \
			 $v>\nX hello\n",
			"",
			0,
		),
		(
			"alias -g G='x y'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\neval \
			 'read l <<EOF\nG\nEOF\necho X G $l'",
			"<eval 'read l <<EOF\nG\nEOF\necho X G $l'>\n<read l \
			 <<EOF\nG\nEOF>\n<echo X x y $l>\nX x y G\n",
			"",
			0,
		),
	]);
}

/// zsh prints a here-document's body in `$ZSH_DEBUG_CMD` for a command of
/// a function body as for one at the top level: the function keeps the
/// syntax its defining command kept, also when its body is lowered at its
/// first call.
#[test]
fn a_zsh_debug_trap_prints_here_documents_in_function_bodies() {
	check(ModeId::Zsh, &[
		(
			"trap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\nf() {\n  read v <<EOF\nhello\nEOF\n  \
			 echo seen:$v\n}\nf",
			"<f () {\n\tread v <<EOF\nhello\nEOF\n\techo seen:$v\n}>\n<f>\n<read v \
			 <<EOF\nhello\nEOF>\n<echo seen:$v>\nseen:hello\n",
			"",
			0,
		),
		(
			"alias r='read v'\ntrap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\nf() {\n  read v \
			 <<EOF\nhello\nEOF\n  echo seen:$v\n}\nf",
			"<f () {\n\tread v <<EOF\nhello\nEOF\n\techo seen:$v\n}>\n<f>\n<read v \
			 <<EOF\nhello\nEOF>\n<echo seen:$v>\nseen:hello\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\ng() {\n  f() {\n    read v \
			 <<EOF\nhi\nEOF\n    echo in:$v\n  }\n  f\n}\ng",
			"<g () {\n\tf () {\n\t\tread v <<EOF\nhi\nEOF\n\t\techo in:$v\n\t}\n\tf\n}>\n<g>\n<f () \
			 {\n\tread v <<EOF\nhi\nEOF\n\techo in:$v\n}>\n<f>\n<read v <<EOF\nhi\nEOF>\n<echo \
			 in:$v>\nin:hi\n",
			"",
			0,
		),
		(
			"trap 'print -r -- \"<$ZSH_DEBUG_CMD>\"' DEBUG\nfunction f {\n  read v \
			 <<-EOF\n\tbody\n\tEOF\n  echo seen:$v\n}\nf; f",
			"<f () {\n\tread v <<EOF\nbody\nEOF\n\techo seen:$v\n}>\n<f>\n<read v \
			 <<EOF\nbody\nEOF>\n<echo seen:$v>\nseen:body\n<f>\n<read v <<EOF\nbody\nEOF>\n<echo \
			 seen:$v>\nseen:body\n",
			"",
			0,
		),
		(
			"f() {\n  read v <<EOF\nhello\nEOF\n  echo seen:$v\n}\ntrap 'print -r -- \
			 \"<$ZSH_DEBUG_CMD>\"' DEBUG\nf",
			"<f>\n<read v <<EOF\nhello\nEOF>\n<echo seen:$v>\nseen:hello\n",
			"",
			0,
		),
	]);
}
