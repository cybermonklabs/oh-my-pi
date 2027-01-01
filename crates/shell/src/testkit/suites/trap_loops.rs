//! `break` and `continue` in a trap action leave the loops of the code the
//! trap interrupted, and end the trap as its end does; a `break` or
//! `continue` in a `while` or `until` test ends the loop by the test's
//! status; bash's `wait` that a trapped signal ends returns 128 + the
//! signal's number before the trap runs; a zsh DEBUG trap that fails keeps
//! `$?` and `ERR_EXIT` as they were. Expected output comes from `bash
//! --norc --noprofile -c` 5.2.37 and `zsh -f -c` 5.9, the same values in
//! every run (3 runs, 5 for the `wait` rows).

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
			"trap 'break' RETURN; f() { :; }; for i in 1 2; do f; echo i$i; done; echo after:$?",
			"i1\ni2\nafter:0\n",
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
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$ | cat; echo i$i; done; echo after:$?",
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
			"trap 'break' USR1; for i in 1 2; do kill -USR1 $$ | cat; echo i$i; done; echo after:$?",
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
			"trap 'echo T:$?' USR1; while :; do :; done & p=$!; { n=0; while (( n++ < 20000 )); do \
			 :; done; kill -USR1 $$; } & wait $p; echo W:$?; kill -9 $p",
			"T:138\nW:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' USR1; while :; do :; done & p=$!; for i in 1 2; do { n=0; while \
			 (( n++ < 20000 )); do :; done; kill -USR1 $$; } & wait $p; echo i$i:$?; done; echo \
			 after:$?; kill -9 $p",
			"T:138\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; continue' USR1; while :; do :; done & p=$!; for i in 1 2; do { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; } & wait $p; echo i$i:$?; done; \
			 echo after:$?; kill -9 $p",
			"T:138\nT:138\nafter:138\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; while :; do :; done & p=$!; for i in 1 2; do { n=0; while (( n++ < \
			 20000 )); do :; done; kill -USR1 $$; } & wait $p || echo failed:$?; echo i$i; done; \
			 echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; while :; do :; done & p=$!; while { n=0; while (( n++ < 20000 )); do \
			 :; done; kill -USR1 $$; } & wait $p; do echo body; done; echo after:$?; kill -9 $p",
			"after:0\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; while :; do :; done & p=$!; until { n=0; while (( n++ < 20000 )); do \
			 :; done; kill -USR1 $$; } & wait $p; do echo body; done; echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'return' USR1; while :; do :; done & p=$!; f() { { n=0; while (( n++ < 20000 )); \
			 do :; done; kill -USR1 $$; } & wait $p; echo no; }; f; echo f:$?; kill -9 $p",
			"f:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?; break' INT; while :; do :; done & p=$!; for i in 1 2; do { n=0; while \
			 (( n++ < 20000 )); do :; done; kill -INT $$; } & wait $p; echo i$i; done; echo \
			 after:$?; kill -9 $p",
			"T:130\nafter:130\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; while :; do :; done & p=$!; i=0; while (( i++ < 1 )) || { { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; } & wait $p; }; do (exit 4); done; \
			 echo after:$?; kill -9 $p",
			"after:4\n",
			"",
			0,
		),
		(
			"trap 'break' USR1; while :; do :; done & p=$!; i=0; until (( i++ > 0 )) && { { n=0; \
			 while (( n++ < 20000 )); do :; done; kill -USR1 $$; } & wait $p; }; do (exit 4); done; \
			 echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'break 2' USR1; while :; do :; done & p=$!; for j in a b; do for i in 1 2; do { \
			 n=0; while (( n++ < 20000 )); do :; done; kill -USR1 $$; } & wait $p; echo i$i; done; \
			 echo j$j; done; echo after:$?; kill -9 $p",
			"after:138\n",
			"",
			0,
		),
		(
			"trap 'echo T:$?' USR1; while :; do :; done & p=$!; { n=0; while (( n++ < 20000 )); do \
			 :; done; kill -USR1 $$; } & wait $p; echo W:$?; trap - USR1; (exit 3); trap 'echo U:$?' \
			 USR1; kill -USR1 $$; echo V:$?; kill -9 $p",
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
