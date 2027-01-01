//! zsh's error and return flags around trap actions (signals.c
//! `dotrapargs`, loop.c `exectry`, builtin.c `bin_eval` and `bin_break`):
//! a `TRAPNAL` function that `return`s non-zero forces a return (`retflag`)
//! with the error set, or the interrupt for `TRAPINT` and `TRAPQUIT`; an
//! error in a trap action inside a try-list sets the error again, in a fork
//! of one too; `eval` clears only the error; `TRY_BLOCK_INTERRUPT` reads and
//! sets the interrupt an always-list resumes, beside a pending `break` or
//! `exit`; a fork of a trap action runs no DEBUG, ZERR or EXIT trap
//! (`intrap`). zsh runs the EXIT trap where the shell stands (exec.c
//! `execlist`, builtin.c `zexit`): at the end of its last list, at `exit`
//! and at ERR_EXIT, inside the redirections around; and it waits at the end
//! of a job for its process substitutions (jobs.c `waitjobs`).
//! Expected output comes from `zsh -f -c` 5.9 (`zshusers/zsh:5.9`) with the
//! same `/tmp/pz/d1.zsh` and `/tmp/pz/i1.zsh`, from `zsh -f /tmp/pz/s.zsh`
//! for a script file, and from `bash -c` 5.3.0 for bash.

use crate::{
	bash::{Budget, Cx, ModeId, Script, ShellInit, Signal, Step, event::Origin},
	testkit::{
		FakeHost, Fault, Rig,
		fault::skeleton_init,
		run::{Stop, advance},
	},
};

/// A zsh rig with `/tmp/pz/d1.zsh` and `/tmp/pz/i1.zsh` (each signals the
/// shell, with `USR1` and `INT`, then prints) and `/tmp/pz/z1.zsh` (a
/// failed command, then a print).
fn zsh_rig() -> Rig {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	host
		.fs
		.add_file("/tmp/pz/d1.zsh", b"(kill -USR1 $$); echo in-dot\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/i1.zsh", b"(kill -INT $$); echo in-dot\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/z1.zsh", b"false; print S\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	Rig::new(host, init)
}

/// Stdout, stderr and `status` of the run `rig` did.
fn outputs(rig: &Rig, status: i32) -> (String, String, i32) {
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// Run `src` as `zsh -f -c src` ([`zsh_rig`]): stdout, stderr, status.
fn zsh(src: &str) -> (String, String, i32) {
	let mut rig = zsh_rig();
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	outputs(&rig, status)
}

/// The turns a run of [`zsh_bounded`] may take, a pause every 64 ops
/// ([`Rig::run_turns`]): about four times the 2 its longest row
/// takes, so a chain of forks that never ends fails its row instead of
/// taking the test's memory.
const TURNS: u64 = 8;

/// [`zsh`], counted: a run not done after [`TURNS`] turns fails the test.
fn zsh_bounded(src: &str) -> (String, String, i32) {
	let mut rig = zsh_rig();
	let script = Script::command(src.as_bytes().to_vec());
	match rig.run_turns(script, Fault::PauseResume { every: 64 }, TURNS) {
		Ok(status) => outputs(&rig, status),
		Err(why) => panic!("`{src}` did not finish: {why:?}"),
	}
}

/// The turns a run of [`zsh_spinning`] may take: its substitution spins
/// until the shell makes a file, so a wait for it that never ends takes
/// every turn instead of the test's time.
const SPIN_TURNS: u64 = 4096;

/// [`zsh`], counted: a run not done after [`SPIN_TURNS`] turns fails the
/// test.
fn zsh_spinning(src: &str) -> (String, String, i32) {
	let mut rig = zsh_rig();
	let script = Script::command(src.as_bytes().to_vec());
	match rig.run_turns(script, Fault::PauseResume { every: 64 }, SPIN_TURNS) {
		Ok(status) => outputs(&rig, status),
		Err(why) => panic!("`{src}` did not finish: {why:?}"),
	}
}

/// [`zsh`] with a checkpoint and a restore every `every` ops, for several
/// `every`: each run gives the same output, which is returned.
fn zsh_snapshots(src: &str) -> (String, String, i32) {
	let mut first = None;
	for every in [1, 2, 3, 5, 8, 13, 21, 34] {
		let mut rig = zsh_rig();
		let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::Snapshot { every });
		let got = outputs(&rig, status);
		match &first {
			None => first = Some(got),
			Some(want) => assert_eq!(&got, want, "`{src}` with a snapshot every {every} ops"),
		}
	}
	first.expect("one run at least")
}

/// [`zsh_spinning`] with a checkpoint and a restore every op, then every
/// third op: each run gives the output of the run without them, which is
/// returned. The state the shell keeps of a wait for a process
/// substitution survives in the frames image.
fn zsh_restored(src: &str) -> (String, String, i32) {
	let want = zsh_spinning(src);
	for every in [1, 3] {
		let mut rig = zsh_rig();
		let script = Script::command(src.as_bytes().to_vec());
		let got = match rig.run_turns(script, Fault::Snapshot { every }, SPIN_TURNS) {
			Ok(status) => outputs(&rig, status),
			Err(why) => panic!("`{src}` with a snapshot every {every} ops did not finish: {why:?}"),
		};
		assert_eq!(got, want, "`{src}` with a snapshot every {every} ops");
	}
	want
}

/// Run `src` as the script file `/tmp/pz/s.zsh` (`zsh -f /tmp/pz/s.zsh`).
fn zsh_file(src: &str) -> (String, String, i32) {
	let mut rig = zsh_rig();
	let script = Script {
		origin: Origin::File("/tmp/pz/s.zsh".into()),
		..Script::command(src.as_bytes().to_vec())
	};
	let status = rig.run(script, Fault::None);
	outputs(&rig, status)
}

/// Run `src` as `bash -c src`.
fn bash(src: &str) -> (String, String, i32) {
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(FakeHost::new(), init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	outputs(&rig, status)
}

/// zsh `dotrapargs`: a `TRAPNAL` function that `return`s non-zero sets
/// `retflag` and the error. `eval` clears the error alone, so the return
/// goes on past it to the interrupted function (or the top level, which
/// ends with the trap's status and runs the `EXIT` trap); a `.` file ends
/// both (126); always-lists on the way run with `TRY_BLOCK_ERROR` 1 and
/// resume both. Controls: a zero return, a non-zero status without
/// `return`, a string trap's `return`.
#[test]
fn a_trap_function_that_returns_non_zero_forces_a_return_with_the_error() {
	for (src, out, err, st) in [
		(
			"TRAPUSR1() { echo T; return 5; }; eval '(kill -USR1 $$); echo inside'; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; { (kill -USR1 $$); echo try; } always { echo \
			 always:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"T\nalways:5:1\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; { (kill -USR1 $$); echo try; } always { echo \
			 always:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"T\nalways:5:1\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { eval '(kill -USR1 $$); echo inside'; echo \
			 f-after; }; f; echo after:$?",
			"T\nafter:5\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { { (kill -USR1 $$); echo try; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo f-after:$?; }; f; echo after:$?",
			"T\nal:5:1\nafter:5\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; eval 'eval \"(kill -USR1 \\$\\$); echo in2\"; echo \
			 in1'; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; for i in 1 2; do eval '(kill -USR1 $$); echo in$i'; \
			 echo loop$i; done; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { eval '(kill -USR1 $$)'; echo f-after; }; g() { \
			 f; echo g:$?; }; g; echo after:$?",
			"T\ng:5\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; eval '(kill -USR1 $$); echo inside' || echo or:$?; \
			 echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; if eval '(kill -USR1 $$); echo inside'; then echo \
			 yes; else echo no:$?; fi; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { { eval '(kill -USR1 $$); echo inside'; echo \
			 try; } always { echo al:$?:$TRY_BLOCK_ERROR; }; echo f-after; }; f; echo after:$?",
			"T\nal:5:0\nafter:5\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { eval '{ (kill -USR1 $$); echo try; } always { \
			 echo al:$?:$TRY_BLOCK_ERROR; }; echo e-after'; echo f-after; }; f; echo after:$?",
			"T\nal:5:1\nafter:5\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { eval '{ true } always { (kill -USR1 $$); echo \
			 al; }; echo e-after'; echo f-after; }; f; echo after:$?",
			"T\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; trap 'echo EXIT:$?' EXIT; eval '(kill -USR1 $$); echo \
			 in'; echo after:$?",
			"T\nEXIT:5\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; { eval '{ (kill -USR1 $$) } always { \
			 TRY_BLOCK_ERROR=0; echo a1:$?; }; echo e-after:$?'; echo try:$?; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"T\na1:0\nal:5:0\n",
			"",
			5,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { trap 'echo FEXIT:$?' EXIT; eval '(kill -USR1 \
			 $$); echo in'; echo f-after; }; f; echo after:$?",
			"T\nFEXIT:5\nafter:5\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 5; }; f() { . /tmp/pz/d1.zsh; echo f:$?; }; f; echo after:$?",
			"T\nf:126\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; eval \"(kill -USR2 \\$\\$); echo \
			 in\"; echo t-after' USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nT2\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; (kill -USR2 $$); echo t-after:$?' \
			 USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nT2\nf:1\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; return 0; }; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { echo T; false; }; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T; return 3' USR1; f() { (kill -USR1 $$); echo f; }; f; echo after:$?",
			"T\nafter:3\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrapargs` after an action that ended with the error set: `$?`
/// is 1, and inside a try-list (`try_tryflag`) the error is set again in
/// the code the trap interrupted, up to its own catcher. Controls: outside
/// a try-list (an always-list is not one) the error ends the action alone.
#[test]
fn a_trap_error_in_a_try_list_sets_the_error_again() {
	for (src, out, err, st) in [
		(
			"trap 'echo T:$?; print $((1/0))' USR1; { (kill -USR1 $$); echo TRY:$?; } always { echo \
			 ALWAYS:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"T:0\nALWAYS:1:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo T:$?; print $((1/0))' USR1; { (kill -USR1 $$); echo TRY:$?; } always { echo \
			 ALWAYS:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"T:0\nALWAYS:1:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'print $((1/0))' USR1; f() { (kill -USR1 $$); echo f:$?; }; { f; echo TRY:$?; } \
			 always { echo A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"A:1:1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; { eval '(kill -USR1 $$); echo E:$?'; echo TRY:$?; } always \
			 { echo A:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"TRY:1\nA:0:0\nafter:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; { { true; } always { (kill -USR1 $$); echo AL:$?; }; echo \
			 TRY:$?; } always { echo A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"TRY:0\nA:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"TRAPUSR1() { print $((1/0)); echo tail; }; { (kill -USR1 $$); echo TRY:$?; } always { \
			 echo A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"A:1:1\nafter:1\n",
			"TRAPUSR1: division by zero\n",
			0,
		),
		(
			"TRAPUSR1() { return 1/0 }; { (kill -USR1 $$); echo TRY:$?; } always { echo \
			 A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"A:1:1\nafter:1\n",
			"TRAPUSR1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; f() { { (kill -USR1 $$); echo TRY:$?; } always { echo \
			 A:$?:$TRY_BLOCK_ERROR; }; echo f-after; }; f; echo after:$?",
			"A:1:1\n",
			"f: division by zero\n",
			1,
		),
		(
			"{ trap 'print $((1/0))' ZERR; false; echo next:$?; } always { echo \
			 A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"A:1:1\nafter:1\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
		(
			"f() { trap 'print $((1/0))' EXIT; echo f; }; { f; echo TRY:$?; } always { echo \
			 A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo after:$?",
			"f\nA:1:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; for i in 1 2; do { (kill -USR1 $$); echo TRY$i; } always { \
			 echo A$i:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; done; echo after:$?",
			"A1:1\nA2:1\nafter:1\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
		(
			"{ trap 'print $((1/0))' DEBUG; echo a; echo b; } always { trap - DEBUG; echo \
			 A:$TRY_BLOCK_ERROR; }; echo after:$?",
			"A:1\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			1,
		),
		(
			"trap 'print $((1/0)); echo tail' USR1; (kill -USR1 $$); echo after:$?",
			"after:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"TRAPUSR1() { print $((1/0)); }; (kill -USR1 $$); echo after:$?",
			"after:1\n",
			"TRAPUSR1: division by zero\n",
			0,
		),
		(
			"trap 'print $((1/0))' USR1; { true; } always { (kill -USR1 $$); echo AL:$?; }; echo \
			 after:$?",
			"AL:1\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		("trap 'echo Z' ZERR; { false } always { true }; echo after:$?", "Z\nZ\nafter:1\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// `return` with a bad argument sets `retflag` and the error: `eval` clears
/// the error (its status 1) and the function still returns; a trap
/// action's own `return` forces the return and drops the error.
#[test]
fn a_return_with_an_error_goes_on_past_eval() {
	for (src, out, err, st) in [
		(
			"f() { eval 'return 1/0'; echo f-after; }; f; echo after:$?",
			"after:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"f() { { eval 'return 1/0'; echo try; } always { echo al:$?:$TRY_BLOCK_ERROR; }; echo \
			 f-after; }; f; echo after:$?",
			"al:1:0\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'return 1/0' USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"after:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"trap 'echo T; return 1/0; echo tail' USR1; f() { { (kill -USR1 $$); echo try; } always \
			 { echo al:$TRY_BLOCK_ERROR; }; echo f:$?; }; f; echo after:$?",
			"T\nal:0\nafter:0\n",
			"f: division by zero\n",
			0,
		),
		("f() { eval 'return 3'; echo f-after; }; f; echo after:$?", "after:3\n", "", 0),
		("f() { return 1/0; echo f-after; }; f; echo after:$?", "", "f: division by zero\n", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrapargs`: the forced return of `TRAPINT` or `TRAPQUIT` sets the
/// interrupt (`ERRFLAG_INT`), which no `eval`, `.` file or trap action
/// clears and after which the shell's `EXIT` trap does not run; an
/// always-list reads it in `TRY_BLOCK_INTERRUPT` (1) and clears it with 0,
/// and the return goes on. Controls: a zero return, a string trap, no
/// interrupt.
#[test]
fn a_trapint_return_sets_the_interrupt() {
	for (src, out, err, st) in [
		(
			"TRAPINT() { echo T; return 5; }; { (kill -INT $$); echo try; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"T\nal:5:0:1\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; { (kill -INT $$); echo try; } always { echo \
			 al:$?:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo after:$?",
			"T\nal:5:1\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; f() { { (kill -INT $$); echo try; } always { echo \
			 al:$?:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo f-after; }; f; echo after:$?",
			"T\nal:5:1\nafter:5\n",
			"",
			0,
		),
		(
			"TRAPINT() { echo T; return 5; }; f() { (kill -INT $$); echo f; }; { f; echo try:$?; } \
			 always { echo al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"T\nal:5:0:1\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; { eval '(kill -INT $$); echo in'; echo try:$?; } \
			 always { echo al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"T\nal:5:0:1\n",
			"",
			5,
		),
		(
			"TRAPQUIT() { echo T; return 5; }; f() { eval '(kill -QUIT $$); echo in'; echo f-after; \
			 }; f; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; trap 'echo EXIT:$?' EXIT; (kill -INT $$); echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; f() { { (kill -INT $$); echo try; } always { echo \
			 al:$?:$TRY_BLOCK_INTERRUPT; }; echo f-after; }; f; echo after:$?",
			"T\nal:5:1\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; f() { eval '(kill -INT $$); echo in'; echo f-after; }; \
			 f; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; for i in 1 2; do { (kill -INT $$); echo try$i; } \
			 always { echo al$i:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo loop$i; done; \
			 echo after:$?",
			"T\nal1:1\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo TI; return 5; }; trap 'echo T1; (kill -INT $$); echo t-after' USR1; \
			 (kill -USR1 $$); echo after:$?",
			"T1\nTI\n",
			"",
			1,
		),
		(
			"TRAPINT() { echo TI; return 5; }; trap 'echo T1; (kill -INT $$); echo t-after' USR1; \
			 f() { (kill -USR1 $$); echo f:$?; }; { f; echo try; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo after:$?",
			"T1\nTI\nal:1:1:1\n",
			"",
			1,
		),
		(
			"TRAPINT() { echo T; return 5; }; f() { . /tmp/pz/i1.zsh; echo f:$?; }; f; echo after:$?",
			"T\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo T; return 5; }; f() { . /tmp/pz/i1.zsh; echo f:$?; }; { f; echo try; } \
			 always { echo al:$?:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo after:$?",
			"T\nal:5:1\nafter:5\n",
			"",
			0,
		),
		(
			"TRAPINT() { echo T; return 5; }; { eval '{ (kill -INT $$) } always { \
			 TRY_BLOCK_INTERRUPT=0; echo a1:$?; }; echo e-after:$?'; echo try:$?; } always { echo \
			 al:$?:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"T\na1:0\nal:5:0\n",
			"",
			5,
		),
		(
			"TRAPINT() { echo I:$?; return 7; }; trap 'echo U:$?; kill -INT $$; echo tail' USR1; f() \
			 { kill -USR1 $$ $$; echo f; }; f; echo after:$?",
			"U:0\nI:0\n",
			"",
			1,
		),
		(
			"TRAPINT() { echo I; return 7; }; trap 'echo EXIT:$?' EXIT; kill -INT $$; echo after:$?",
			"I\n",
			"",
			7,
		),
		(
			"TRAPINT() { echo I:$?; return 7; }; trap 'echo U:$?; (kill -INT $$); echo tail' USR1; \
			 f() { (kill -USR1 $$); echo f; }; f; echo after:$?",
			"U:0\nI:0\n",
			"",
			1,
		),
		(
			"TRAPINT() { echo T; return 0; }; { (kill -INT $$); echo try:$?; } always { echo \
			 al:$?:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"T\ntry:0\nal:0:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T' INT; { (kill -INT $$); echo next:$?; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"T\nnext:0\nal:0:0:0\nafter:0\n",
			"",
			0,
		),
		(
			"{ false } always { echo al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"al:1:0:0\nafter:1\n",
			"",
			0,
		),
		(
			"{ print $((1/0)) } always { echo al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo \
			 after:$?",
			"al:1:1:0\n",
			"zsh:1: division by zero\n",
			1,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `TRY_BLOCK_INTERRUPT` (`try_interrupt`): -1 or what was assigned
/// outside any always-list, 0 or 1 in one; a non-zero value there sets the
/// interrupt after it (the try-list's status becomes 2 when it was 0, as
/// does `eval`'s), 0 clears it.
#[test]
fn try_block_interrupt_reads_and_sets_the_interrupt() {
	for (src, out, err, st) in [
		(
			"echo $TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=3; echo $TRY_BLOCK_INTERRUPT; { true } \
			 always { echo in:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=7; echo \
			 in2:$TRY_BLOCK_INTERRUPT; }; echo out:$TRY_BLOCK_INTERRUPT",
			"-1\n3\nin:0\nin2:7\n",
			"",
			0,
		),
		("{ true } always { TRY_BLOCK_INTERRUPT=1; }; echo after:$?", "", "", 0),
		(
			"f() { { true } always { TRY_BLOCK_INTERRUPT=1; }; echo f; }; { f; echo try; } always { \
			 echo al:$?:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo after:$?",
			"al:0:1\nafter:2\n",
			"",
			0,
		),
		(
			"{ { false } always { TRY_BLOCK_INTERRUPT=1; }; echo in; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; echo after:$?",
			"al:1:0:1\n",
			"",
			1,
		),
		("eval '{ true } always { TRY_BLOCK_INTERRUPT=1; }; echo in'; echo after:$?", "", "", 2),
		(
			"{ true } always { TRY_BLOCK_INTERRUPT=1; TRY_BLOCK_INTERRUPT=0; }; echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"f() { { true } always { TRY_BLOCK_INTERRUPT=1; }; }; trap 'echo EXIT:$?' EXIT; f; echo \
			 after:$?",
			"",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh's fork copies `try_tryflag`, `try_errflag` and `try_interrupt`: a
/// subshell, command substitution, pipeline stage or background job of a
/// try-list sets the error again after an error in a trap action, and
/// reads `TRY_BLOCK_ERROR` and `TRY_BLOCK_INTERRUPT` as its parent does.
/// Controls: outside a try-list, in an always-list, no error.
#[test]
fn a_fork_keeps_the_try_state() {
	for (src, out, err, st) in [
		(
			"zmodload zsh/system; { ( trap 'print $((1/0))' USR1; (kill -USR1 $sysparams[ppid]); \
			 echo in-sub:$? ); echo try:$?; } always { echo al:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"try:1\nal:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zmodload zsh/system; { x=$( trap 'print $((1/0))' USR1; (kill -USR1 $sysparams[ppid]); \
			 echo in-cs ); echo try:$?:$x; } always { echo al:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"try:1:\nal:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zmodload zsh/system; { ( trap 'print $((1/0))' USR1; (kill -USR1 $sysparams[ppid]); \
			 echo in-sub:$? ) | while read -r l; do echo got:$l; done; echo try:$?; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"try:0\nal:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zmodload zsh/system; f() { (kill -USR1 $sysparams[ppid]); echo f:$?; }; { ( trap 'print \
			 $((1/0))' USR1; f; echo in-sub:$? ); echo try:$?; } always { echo \
			 al:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"try:1\nal:0:0\nafter:0\n",
			"f: division by zero\n",
			0,
		),
		(
			"zmodload zsh/system; { ( trap 'print $((1/0))' USR1; (kill -USR1 $sysparams[ppid]); \
			 echo in-bg ) & wait $!; echo try:$?; } always { echo al:$?:$TRY_BLOCK_ERROR; }; echo \
			 after:$?",
			"try:1\nal:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zmodload zsh/system; { ( ( trap 'print $((1/0))' USR1; (kill -USR1 $sysparams[ppid]); \
			 echo in-sub2 ); echo in-sub:$? ); echo try:$?; } always { echo al:$?:$TRY_BLOCK_ERROR; \
			 }; echo after:$?",
			"in-sub:1\ntry:0\nal:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zmodload zsh/system; { ( { trap 'print $((1/0))' USR1; (kill -USR1 $sysparams[ppid]); \
			 echo in-try2 } always { echo al2:$TRY_BLOCK_ERROR; }; echo in-sub:$? ); echo try:$?; } \
			 always { echo al:$?:$TRY_BLOCK_ERROR; }; echo after:$?",
			"al2:1\ntry:1\nal:0:0\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ print $((1/0)) } always { ( echo sub:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT ); echo \
			 cs:$(echo $TRY_BLOCK_ERROR); echo p:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0 }; echo after:$?",
			"sub:1:0\ncs:1\np:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ true } always { TRY_BLOCK_INTERRUPT=3; TRY_BLOCK_ERROR=4; ( echo \
			 sub:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT ); echo \
			 p:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_ERROR=0; TRY_BLOCK_INTERRUPT=0 }; \
			 echo after:$?",
			"sub:4:3\np:4:3\nafter:0\n",
			"",
			0,
		),
		(
			"TRY_BLOCK_INTERRUPT=5; TRY_BLOCK_ERROR=6; ( echo \
			 sub:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT ); echo \
			 p:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT",
			"sub:6:5\np:6:5\n",
			"",
			0,
		),
		(
			"zmodload zsh/system; ( trap 'print $((1/0))' USR1; (kill -USR1 $sysparams[ppid]); echo \
			 in-sub:$? ); echo after:$?",
			"in-sub:1\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zmodload zsh/system; { true } always { ( trap 'print $((1/0))' USR1; (kill -USR1 \
			 $sysparams[ppid]); echo in-sub:$? ); echo al; }; echo after:$?",
			"in-sub:1\nal\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ ( echo sub:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT ) } always { true }",
			"sub:-1:-1\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exectry`: after an always-list `errflag` is `try_errflag` and
/// `try_interrupt` together, so an always-list that sets
/// `TRY_BLOCK_INTERRUPT` after an error leaves both set, and an outer
/// always-list reads both; `eval` clears the error alone.
#[test]
fn the_error_and_the_interrupt_both_stay_set() {
	for (src, out, err, st) in [
		(
			"{ { print $((1/0)) } always { TRY_BLOCK_INTERRUPT=1 } } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo after:$?",
			"al:1:1:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"{ { print $((1/0)) } always { TRY_BLOCK_INTERRUPT=1 } } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; TRY_BLOCK_ERROR=0; \
			 }; echo after:$?",
			"al:1:1:1\nafter:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ eval '{ print $((1/0)) } always { TRY_BLOCK_INTERRUPT=1 }'; echo e:$? } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo after:$?",
			"al:1:0:1\nafter:1\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"f() { { return 1/0 } always { TRY_BLOCK_INTERRUPT=1 } }; { f; echo f:$? } always { echo \
			 al:$?:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; TRY_BLOCK_ERROR=0 \
			 }; echo after:$?",
			"al:1:1:1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"eval '{ print $((1/0)) } always { TRY_BLOCK_INTERRUPT=1 }'; echo e:$?; echo after:$?",
			"",
			"(eval):1: division by zero\n",
			1,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrapargs` restores `retflag` after a string trap action: a
/// nested `TRAPNAL` function's forced return that an always-list in the
/// action resumes ends the action (or a function it called), not the
/// function the action interrupted; a `return` of the action's own
/// (`TRAP_STATE_FORCE_RETURN`) before or after it sends the return on
/// past the action with the first such `return`'s status. Controls: the
/// action's own `return`, two of them, a function's.
#[test]
fn a_forced_return_into_a_trap_action_ends_the_action() {
	for (src, out, err, st) in [
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { (kill -USR2 $$); echo in; } always \
			 { echo al:$?; }; echo t-after' USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo \
			 after:$?",
			"T1\nT2\nal:5\nf:1\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { (kill -USR2 $$); echo in; } always \
			 { echo al:$?; TRY_BLOCK_ERROR=0 }; echo t-after' USR1; f() { (kill -USR1 $$); echo \
			 f:$?; }; f; echo after:$?",
			"T1\nT2\nal:5\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; g() { { (kill -USR2 $$); echo in; } \
			 always { echo al:$?; TRY_BLOCK_ERROR=0 }; echo g-after; }; g; echo t-after:$?' USR1; \
			 f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nT2\nal:5\nt-after:5\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; eval \"{ (kill -USR2 \\$\\$); echo \
			 in; } always { echo al:\\$?; }\"; echo t-after:$?' USR1; f() { (kill -USR1 $$); echo \
			 f:$?; }; f; echo after:$?",
			"T1\nT2\nal:5\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { { (kill -USR2 $$); echo in; } \
			 always { echo al1:$?; } } always { echo al2:$?; TRY_BLOCK_ERROR=0 }; echo t-after' \
			 USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nT2\nal1:5\nal2:5\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { echo try } always { (kill -USR2 \
			 $$); echo al:$?; }; echo t-after' USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo \
			 after:$?",
			"T1\ntry\nT2\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { (kill -USR2 $$); echo in } always { \
			 (kill -USR2 $$); echo al:$?; }; echo t-after' USR1; f() { (kill -USR1 $$); echo f:$?; \
			 }; f; echo after:$?",
			"T1\nT2\nT2\nf:1\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; g() { return 4 }; { (kill -USR2 $$); \
			 echo in } always { echo al:$?; g; echo g:$? }; echo t-after' USR1; f() { (kill -USR1 \
			 $$); echo f:$?; }; f; echo after:$?",
			"T1\nT2\nal:5\ng:4\nf:1\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { return 3 } always { (kill -USR2 \
			 $$); echo al:$?; }; echo t-after' USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo \
			 after:$?",
			"T1\nT2\nafter:3\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { (kill -USR2 $$); echo in } always { \
			 echo al:$?; return 3 }; echo t-after' USR1; f() { (kill -USR1 $$); echo f:$?; }; f; \
			 echo after:$?",
			"T1\nT2\nal:5\nafter:3\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { (kill -USR2 $$); echo in } always { \
			 echo al:$?; TRY_BLOCK_ERROR=0; return 3 }; echo t-after' USR1; f() { (kill -USR1 $$); \
			 echo f:$?; }; f; echo after:$?",
			"T1\nT2\nal:5\nafter:3\n",
			"",
			0,
		),
		(
			"TRAPUSR2() { echo T2; return 5; }; trap 'echo T1; { { return 3 } always { (kill -USR2 \
			 $$); echo al1 } } always { echo al2:$?; TRY_BLOCK_ERROR=0 }; echo t-after' USR1; f() { \
			 (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nT2\nal2:3\nafter:3\n",
			"",
			0,
		),
		(
			"trap '{ return 3 } always { echo al:$?; }; echo tail' USR1; f() { (kill -USR1 $$); echo \
			 f:$?; }; f; echo after:$?",
			"al:3\nafter:3\n",
			"",
			0,
		),
		(
			"trap 'echo T1; { return 3 } always { return 4 }; echo t-after' USR1; f() { (kill -USR1 \
			 $$); echo f:$?; }; f; echo after:$?",
			"T1\nafter:3\n",
			"",
			0,
		),
		("f() { { return 3 } always { return 4 } }; f; echo f:$?", "f:3\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` under `ERR_RETURN` sets `retflag`, which `dotrapargs`
/// sets back after a trap action: a failed command ends the action (its
/// always-lists run), and the function it interrupted goes on with the
/// status from before the trap. Controls: a function the action calls
/// returns; at the top level the shell exits.
#[test]
fn err_return_in_a_trap_action_ends_the_action() {
	for (src, out, err, st) in [
		(
			"setopt err_return; trap 'echo T1; false; echo t-after' USR1; f() { (kill -USR1 $$); \
			 echo f:$?; }; f; echo after:$?",
			"T1\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo T1; false; echo t-after' USR1; f() { setopt local_options err_return; (kill \
			 -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"f() { setopt local_options err_return; trap 'echo T1; { false; echo in } always { echo \
			 al:$?; }; echo t-after' USR1; (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nal:1\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"f() { setopt local_options err_return; trap 'echo T1; eval \"false; echo e-after\"; \
			 echo t-after' USR1; (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"T1\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'g() { setopt local_options err_return; false; echo g-after; }; g; echo t:$?' \
			 USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"t:1\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt err_return; trap 'echo T1; false; echo t-after' USR1; (kill -USR1 $$); echo \
			 after:$?",
			"T1\n",
			"",
			1,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrap` returns while `intrap` is set, and a fork keeps it: a
/// subshell, pipeline stage, background job or command substitution
/// started by a DEBUG, ZERR or signal trap action runs no DEBUG or ZERR
/// trap, no EXIT trap of its own and no function's EXIT trap (before,
/// the DEBUG and ZERR forms started each other without end). The `exit`
/// builtin there runs its EXIT trap (`zexit` clears `intrap` first).
/// Controls: a fork outside any trap runs them; a signal trap still runs
/// in the fork of a trap action.
#[test]
fn a_fork_of_a_trap_action_runs_no_debug_zerr_or_exit_trap() {
	for (src, out, err, st) in [
		("trap '(echo in)' DEBUG\ntrue\ntrap - DEBUG", "in\nin\n", "", 0),
		("trap 'eval \"echo a; (echo b)\"' DEBUG\ntrue\ntrap - DEBUG", "a\nb\na\nb\n", "", 0),
		("trap 'echo $LINENO; (echo $LINENO)' DEBUG\ntrue\ntrap - DEBUG", "2\n2\n3\n3\n", "", 0),
		("trap '(echo in; (echo in2))' DEBUG\ntrue\ntrap - DEBUG", "in\nin2\nin\nin2\n", "", 0),
		(
			"trap '{ (echo in) } always { echo al }' DEBUG\ntrue\ntrap - DEBUG",
			"in\nal\nin\nal\n",
			"",
			0,
		),
		(
			"trap '(echo in) | while read l; do echo r:$l; done' DEBUG\ntrue\ntrap - DEBUG",
			"r:in\nr:in\n",
			"",
			0,
		),
		("trap '(echo in) &; wait' DEBUG\ntrue\ntrap - DEBUG", "in\nin\n", "", 0),
		(
			"trap '(echo in; false; echo x)' ZERR\nfalse\ntrap - ZERR\necho after:$?",
			"in\nx\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'x=$(echo in; false; echo y); echo got:$x' ZERR; false; trap - ZERR; echo after",
			"got:in\ny\nafter\n",
			"",
			0,
		),
		(
			"trap 'echo Z' ZERR; trap '(echo in; false; echo x)' USR1; (kill -USR1 $$); echo after:$?",
			"in\nx\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"echo Z2\" ZERR; false; echo in )' USR1; (kill -USR1 $$); echo after:$?",
			"in\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"echo D2\" DEBUG; echo in )' USR1; (kill -USR1 $$); echo after:$?",
			"in\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'echo Z' ZERR; TRAPUSR1() { ( false; echo x ) }; (kill -USR1 $$); echo after:$?",
			"x\nafter:0\n",
			"",
			0,
		),
		(
			"trap '(echo in; trap \"echo SUBEXIT\" EXIT; echo x)' EXIT; echo main",
			"main\nin\nx\n",
			"",
			0,
		),
		(
			"trap '( trap \"echo SE\" EXIT; echo in )' USR1; (kill -USR1 $$); echo after:$?",
			"in\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { ( trap 'echo SE' EXIT; echo in ) }; (kill -USR1 $$); echo after:$?",
			"in\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'x=$(trap \"echo SE\" EXIT; echo in); echo got:$x' USR1; (kill -USR1 $$); echo \
			 after:$?",
			"got:in\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"echo SE\" EXIT; echo in; exit 2 ); echo st:$?' USR1; (kill -USR1 $$); \
			 echo after:$?",
			"in\nSE\nst:2\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"echo SE\" EXIT; echo in; print $((1/0)) ); echo st:$?' USR1; (kill -USR1 \
			 $$); echo after:$?",
			"in\nst:1\nafter:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'x=$(trap \"echo SE\" EXIT; echo in; exit 3); echo got:$x:$?' USR1; (kill -USR1 \
			 $$); echo after:$?",
			"got:in\nSE:3\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( f() { trap \"echo FE\" EXIT; echo f; }; f; echo in )' USR1; (kill -USR1 $$); \
			 echo after:$?",
			"f\nin\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( setopt err_exit; trap \"echo SE\" EXIT; false; echo in )' USR1; (kill -USR1 \
			 $$); echo after:$?",
			"after:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"print T\" EXIT; false ); print st:$?' DEBUG\ntrue\ntrap - DEBUG",
			"st:1\nst:1\n",
			"",
			0,
		),
		(
			"trap '( trap \"print T\" EXIT; false ); print st:$?' ZERR\nfalse\ntrap - ZERR\necho \
			 after",
			"st:1\nafter\n",
			"",
			0,
		),
		("trap 'print Z' ZERR; trap '( false; print in )' EXIT; exit 4", "in\n", "", 4),
		("trap 'print D' DEBUG; trap '( print in )' EXIT; exit 4", "D\nD\nin\n", "", 4),
		(
			"trap '( trap \"echo SE\" EXIT; f() { trap; }; f; echo in )' USR1; (kill -USR1 $$); echo \
			 after:$?",
			"trap -- 'echo SE' EXIT\nin\nafter:0\n",
			"",
			0,
		),
		("trap 'echo D' DEBUG\n(echo in)\ntrap - DEBUG", "D\nD\nin\nD\n", "", 0),
		("( trap 'echo SE' EXIT; echo in ); echo after:$?", "in\nSE\nafter:0\n", "", 0),
		(
			"trap 'echo D' DEBUG; trap '(echo in)' USR1; (kill -USR1 $$); trap - DEBUG; echo after",
			"D\nD\nD\nin\nD\nafter\n",
			"",
			0,
		),
		(
			"( trap \"echo SE\" EXIT; f() { trap; }; f; echo in ); echo after:$?",
			"in\nSE\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"echo U2\" USR2; kill -USR2 $sysparams[pid]; echo in )' USR1; zmodload \
			 zsh/system; (kill -USR1 $$); echo after:$?",
			"U2\nin\nafter:0\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh_bounded(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `zexit` sets `shell_exiting` to -1 before the EXIT trap it runs,
/// and a fork of that trap action keeps it with `exit_val` 0
/// (`entersubsh`): the fork ends with that value (`_realexit`), runs no
/// EXIT trap, and `exit N` there sets the value and returns (`retflag`)
/// instead of exiting. Controls: an EXIT trap that no `zexit` runs (the
/// end of the `-c` string, of a function, of a subshell); `exit` in a
/// fork of a signal trap action runs its EXIT trap.
#[test]
fn a_fork_of_an_exiting_shell_ends_with_its_exit_value() {
	for (src, out, err, st) in [
		("trap '( trap \"print T:\\$?\" EXIT; false ); print st:$?' EXIT; exit 4", "st:0\n", "", 4),
		("trap '( trap \"print T:\\$?\" EXIT; exit 3 ); print st:$?' EXIT; exit 4", "st:3\n", "", 4),
		("trap 'x=$( trap \"print T\" EXIT; false ); print st:$?:$x' EXIT; exit 4", "st:0:\n", "", 4),
		(
			"trap 'x=$( trap \"print T\" EXIT; exit 3 ); print st:$?:$x' EXIT; exit 4",
			"st:3:\n",
			"",
			4,
		),
		(
			"trap '( f() { exit 3; echo f-after; }; f; echo sub-after:$? ); print st:$?' EXIT; exit 4",
			"sub-after:0\nst:3\n",
			"",
			4,
		),
		(
			"trap '( for i in 1 2; do exit 3; echo no; done; echo sub-after:$? ); print st:$?' EXIT; \
			 exit 4",
			"st:3\n",
			"",
			4,
		),
		("trap '( ( false ); echo inner:$? ); print st:$?' EXIT; exit 4", "inner:0\nst:0\n", "", 4),
		(
			"trap '( ( exit 5 ); echo inner:$?; false ); print st:$?' EXIT; exit 4",
			"inner:5\nst:0\n",
			"",
			4,
		),
		("trap '( exit 3; echo sub-after ); print st:$?' EXIT; exit 4", "st:3\n", "", 4),
		("trap '( false ) & wait $!; print st:$?' EXIT; exit 4", "st:0\n", "", 4),
		(
			"( trap '( trap \"print T\" EXIT; false ); print st:$?' EXIT; exit 6 ); print sub:$?",
			"st:0\nsub:6\n",
			"",
			0,
		),
		(
			"trap '( for i in 1 2; do f() { exit 3; }; f; echo in:$i; done; echo after:$? ); print \
			 st:$?' EXIT; exit 4",
			"in:1\nin:2\nafter:0\nst:3\n",
			"",
			4,
		),
		(
			"trap '( f() { for j in a b; do exit 3; echo no; done; echo f-after; }; f; echo after:$? \
			 ); print st:$?' EXIT; exit 4",
			"after:0\nst:3\n",
			"",
			4,
		),
		(
			"trap '( g() { exit 3; echo g-after; }; f() { for j in a b; do g; echo f-in:$j; done; \
			 echo f-after; }; f; echo after:$? ); print st:$?' EXIT; exit 4",
			"f-in:a\nf-in:b\nf-after\nafter:0\nst:3\n",
			"",
			4,
		),
		(
			"trap '( f() { { exit 3 } always { echo al }; echo f-after; }; f; echo after:$? ); print \
			 st:$?' EXIT; exit 4",
			"al\nafter:0\nst:3\n",
			"",
			4,
		),
		(
			"trap '( trap \"print T\" EXIT; false ); print st:$?' EXIT; print main",
			"main\nst:1\n",
			"",
			0,
		),
		(
			"f() { trap '( trap \"print T:\\$?\" EXIT; false ); print st:$?' EXIT; }; f; print after",
			"st:1\nafter\n",
			"",
			0,
		),
		(
			"( trap '( trap \"print T\" EXIT; false ); print st:$?' EXIT; true ); print sub:$?",
			"st:1\nsub:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"print T:\\$?\" EXIT; exit 3 ); print st:$?' USR1; (kill -USR1 $$); print \
			 after:$?",
			"T:3\nst:3\nafter:0\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh_bounded(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exectry` keeps `breaks` beside `errflag`: a `break` or `continue`
/// an always-list resumes with the error or the interrupt set goes on,
/// each loop they leave takes one from it, an outer always-list that
/// clears them resumes the rest, and past an `eval` (which clears the
/// error) it goes on. Controls: with the error or the interrupt left set
/// the loops end with the rest; no error.
#[test]
fn a_break_goes_on_beside_the_error_or_the_interrupt() {
	for (src, out, err, st) in [
		(
			"for i in 1 2; do { { break; } always { TRY_BLOCK_INTERRUPT=1; }; } always { echo \
			 outer:$?:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo body:$i; done; echo \
			 after:$?",
			"outer:0:1\nafter:2\n",
			"",
			0,
		),
		(
			"for i in 1 2; do { { break; } always { TRY_BLOCK_ERROR=1; }; } always { echo \
			 outer:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo body:$i; done; echo after:$?",
			"outer:0:1\nafter:1\n",
			"",
			0,
		),
		(
			"for i in 1 2; do eval '{ break } always { TRY_BLOCK_ERROR=1 }'; echo body:$i:$?; done; \
			 echo after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"for i in 1 2; do { { continue; } always { TRY_BLOCK_INTERRUPT=1; }; } always { echo \
			 outer:$?:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo body:$i; done; echo \
			 after:$?",
			"outer:0:1\nouter:0:1\nafter:2\n",
			"",
			0,
		),
		(
			"f() { for i in 1 2; do { { break; } always { TRY_BLOCK_ERROR=1; }; } always { echo \
			 outer:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo body:$i; done; echo f:$?; }; f; \
			 echo after:$?",
			"outer:0:1\nf:1\nafter:0\n",
			"",
			0,
		),
		(
			"for i in 1 2; do for j in a b; do { { break 2; } always { TRY_BLOCK_ERROR=1; }; } \
			 always { echo outer:$i$j:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; echo body:$i$j; done; \
			 echo mid:$i; done; echo after:$?",
			"outer:1a:1\nafter:1\n",
			"",
			0,
		),
		(
			"trap 'echo T; for i in 1 2; do eval \"{ break } always { TRY_BLOCK_ERROR=1 }\"; echo \
			 tb:$i; done; echo t-after' USR1; (kill -USR1 $$); echo after:$?",
			"T\nt-after\nafter:0\n",
			"",
			0,
		),
		(
			"for i in 1 2; do while true; do { { break 2; } always { TRY_BLOCK_ERROR=1; }; }; done; \
			 echo mid:$i; done; echo after:$?",
			"",
			"",
			0,
		),
		(
			"for i in 1 2; do for k in a b; do { for j in x y; do { break 2 } always { \
			 TRY_BLOCK_ERROR=1 }; done } always { TRY_BLOCK_ERROR=0 }; echo k:$i$k; done; echo i:$i; \
			 done; echo after:$?",
			"i:1\ni:2\nafter:0\n",
			"",
			0,
		),
		(
			"for i in 1 2; do for k in a b; do eval 'for j in x y; do { break 2 } always { \
			 TRY_BLOCK_ERROR=1 }; done'; echo k:$i$k; done; echo i:$i; done; echo after:$?",
			"i:1\ni:2\nafter:0\n",
			"",
			0,
		),
		(
			"for i in 1 2; do eval '{ break } always { TRY_BLOCK_INTERRUPT=1 }'; echo body:$i:$?; \
			 done; echo after:$?",
			"",
			"",
			2,
		),
		(
			"for i in 1 2; do { break } always { TRY_BLOCK_ERROR=1 }; echo body:$i; done; echo \
			 after:$?",
			"",
			"",
			0,
		),
		(
			"for i in 1 2; do { { break; } always { :; }; } always { echo outer:$?; }; echo body:$i; \
			 done; echo after:$?",
			"outer:0\nafter:0\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exectry`: an always-list that sets `TRY_BLOCK_INTERRUPT` beside a
/// pending `exit` leaves the interrupt set, not the error, for the outer
/// always-lists to read and clear. Control: the error.
#[test]
fn a_pending_exit_keeps_the_interrupt() {
	for (src, out, err, st) in [
		(
			"f() { { { exit 7; } always { TRY_BLOCK_INTERRUPT=1; }; } always { echo \
			 outer:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; }; }; f",
			"outer:0:1\n",
			"",
			7,
		),
		(
			"f() { { { exit 7; } always { TRY_BLOCK_INTERRUPT=1; }; } always { echo \
			 outer:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; echo f-after; }; \
			 trap 'echo EXIT:$?' EXIT; f; echo after",
			"outer:0:1\nEXIT:7\n",
			"",
			7,
		),
		(
			"f() { { { exit 7; } always { TRY_BLOCK_ERROR=1; }; } always { echo \
			 outer:$TRY_BLOCK_ERROR:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_ERROR=0; }; echo f-after; }; \
			 trap 'echo EXIT:$?' EXIT; f; echo after",
			"outer:1:0\nEXIT:7\n",
			"",
			7,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `bin_break`: the first `return` at a trap action's own level (its
/// text, or the `TRAPNAL` function's own level) sets
/// `TRAP_STATE_FORCE_RETURN` with its status, which `dotrapargs` sets as
/// the action ends: a later status of the try-list does not replace it,
/// and an outer always-list in the action still reads the try-list's. A
/// `TRAPNAL` function's forced non-zero return also stands when the error
/// or the interrupt its always-list left ends the function first
/// (`dotrapargs` sets `retflag` beside them). A bare `return` under
/// `POSIX_TRAPS` forces nothing: it ends the action alone, also in a
/// function, and at a script's top level it exits. Controls: a forced 0;
/// a string trap; an explicit status under `POSIX_TRAPS`; a bare `return`
/// without it.
#[test]
fn the_first_return_of_a_trap_action_sets_the_forced_status() {
	for (src, out, err, st) in [
		(
			"TRAPUSR1() { { :; } always { return 7; }; }; f() { eval '(kill -USR1 $$); echo inside'; \
			 echo f-body; }; f; echo after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { { false; } always { return 0; }; }; f() { eval '(kill -USR1 $$); echo \
			 inside'; echo f-body; }; f; echo after:$?",
			"inside\nf-body\nafter:0\n",
			"",
			0,
		),
		(
			"trap '{ { false; } always { return 7; }; } always { echo outer:$?:$TRY_BLOCK_ERROR; }; \
			 echo bad-trap' USR1; f() { (kill -USR1 $$); echo bad-f; }; f; echo after:$?",
			"outer:1:0\nafter:7\n",
			"",
			0,
		),
		(
			"setopt posixtraps; trap '{ :; } always { false; return; }; echo bad-trap' USR1; f() { \
			 (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"f:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt posixtraps; trap '{ :; } always { false; return 7; }; echo bad-trap' USR1; f() { \
			 (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"trap '{ :; } always { false; return; }; echo bad-trap' USR1; f() { (kill -USR1 $$); \
			 echo f:$?; }; f; echo after:$?",
			"after:1\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { { return 7; } always { TRY_BLOCK_ERROR=1; }; }; f() { eval '(kill -USR1 \
			 $$); echo inside'; echo f-body; }; f; echo after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { { { return 7; } always { TRY_BLOCK_INTERRUPT=1; }; } always { echo \
			 outer:$?; }; }; f() { eval '(kill -USR1 $$); echo inside'; echo f-body; }; f; echo \
			 after:$?",
			"outer:7\n",
			"",
			7,
		),
		(
			"TRAPINT() { { return 7; } always { TRY_BLOCK_ERROR=1; }; }; f() { eval '(kill -INT $$); \
			 echo inside'; echo f-body; }; f; echo after:$?",
			"",
			"",
			7,
		),
		(
			"TRAPUSR1() { { return 7; } always { TRY_BLOCK_ERROR=1; }; }; f() { { eval '(kill -USR1 \
			 $$); echo inside'; echo f-body; } always { echo al:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; echo f-after; }; f; echo after:$?",
			"al:7:0\nafter:7\n",
			"",
			0,
		),
		(
			"TRAPUSR1() { { { return 7; } always { TRY_BLOCK_INTERRUPT=1; }; } always { echo \
			 outer:$?:$TRY_BLOCK_INTERRUPT; }; }; f() { (kill -USR1 $$); echo f-body; }; f; echo \
			 after:$?",
			"outer:7:1\n",
			"",
			7,
		),
		(
			"TRAPUSR1() { { return 7; } always { TRY_BLOCK_ERROR=1; }; }; f() { for i in 1 2; do \
			 eval '(kill -USR1 $$); echo inside'; echo f-body:$i; done; echo f-end; }; f; echo \
			 after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"trap '{ return 7; } always { TRY_BLOCK_INTERRUPT=1; }' USR1; f() { eval '(kill -USR1 \
			 $$); echo inside'; echo f-body; }; f; echo after:$?",
			"",
			"",
			7,
		),
		(
			"TRAPUSR1() { { return 0; } always { TRY_BLOCK_ERROR=1; }; }; f() { eval '(kill -USR1 \
			 $$); echo inside'; echo f-body; }; f; echo after:$?",
			"inside\nf-body\nafter:0\n",
			"",
			0,
		),
		(
			"trap '{ return 7; } always { TRY_BLOCK_ERROR=1; }' USR1; f() { eval '(kill -USR1 $$); \
			 echo inside'; echo f-body; }; f; echo after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"trap '{ return 7; } always { TRY_BLOCK_ERROR=1; }' USR1; f() { (kill -USR1 $$); echo \
			 f-body; }; f; echo after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"setopt posixtraps; trap 'false; return; echo bad-trap' USR1; f() { (kill -USR1 $$); \
			 echo f:$?; }; f; echo after:$?",
			"f:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt posixtraps; trap 'eval return; echo bad-trap' USR1; f() { (kill -USR1 $$); echo \
			 f:$?; }; f; echo after:$?",
			"f:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt posixtraps; trap 'g() { return 4; }; g; echo t:$?; false; return; echo bad-trap' \
			 USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo after:$?",
			"t:4\nf:0\nafter:0\n",
			"",
			0,
		),
		(
			"setopt posixtraps; trap 'false; return; echo bad-trap' USR1; (kill -USR1 $$); echo \
			 after:$?",
			"",
			"",
			1,
		),
		(
			"setopt posixtraps; trap 'false; return 3; echo bad-trap' USR1; f() { (kill -USR1 $$); \
			 echo f:$?; }; f; echo after:$?",
			"after:3\n",
			"",
			0,
		),
		(
			"trap 'false; return; echo bad-trap' USR1; f() { (kill -USR1 $$); echo f:$?; }; f; echo \
			 after:$?",
			"after:1\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exectry` restores `retflag` after the always-list, and `execlist`
/// sets it again for the try command's status under `ERR_RETURN`: in a
/// `TRAPNAL` function or a trap's text that return ends the action as if
/// it ran out (`dotrapargs` restores `retflag` and `lastval`; only the
/// `return` builtin forces more). The interrupted function goes on.
/// Controls: in a function the trap calls; a plain function; no
/// always-list.
#[test]
fn an_errreturn_an_always_list_resumes_ends_a_trap_action_alone() {
	for (src, out, err, st) in [
		(
			"setopt errreturn; TRAPUSR1(){ { false; print bad1; } always { print clean; }; print \
			 bad2; }; f(){ (kill -USR1 $$); print in:$?; }; f; print out:$?",
			"clean\nin:0\nout:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; TRAPUSR1(){ { false; print bad1; } always { print \
			 clean:$TRY_BLOCK_ERROR; }; print bad2; }; (kill -USR1 $$); print top:$?",
			"clean:0\ntop:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; trap '{ false; print bad1; } always { print clean; }; print bad2' \
			 USR1; f(){ (kill -USR1 $$); print in:$?; }; f; print out:$?",
			"clean\nin:0\nout:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; TRAPUSR1(){ for i in 1 2; do { false; print bad1; } always { print \
			 clean:$i; }; done; print bad2; }; f(){ (kill -USR1 $$); print in:$?; }; f; print out:$?",
			"clean:1\nin:0\nout:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; TRAPUSR1(){ { false; print bad1; } always { print clean; }; print \
			 bad2; }; f(){ kill -USR1 $$; print in; }; f; print out:$?",
			"clean\nin\nout:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; TRAPUSR1(){ g(){ { false; print bad1; } always { print clean; }; \
			 print bad2; }; g; print t:$?; }; f(){ (kill -USR1 $$); print in:$?; }; f; print out:$?",
			"clean\nin:0\nout:0\n",
			"",
			0,
		),
		(
			"setopt errreturn; g(){ { false; print bad1; } always { print clean; }; print bad2; }; \
			 g; print out:$?",
			"clean\n",
			"",
			1,
		),
		(
			"setopt errreturn; TRAPUSR1(){ false; print bad1; }; f(){ (kill -USR1 $$); print in:$?; \
			 }; f; print out:$?",
			"in:0\nout:0\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrapargs`: a `TRAPZERR` function's forced return sets
/// `retflag` beside the error. `eval` clears the error alone, so the
/// function that ran it returns with the trap's status, at the top level
/// the shell leaves; a `.` file ends both (126); the loops end; after an
/// always-list the try command's own status runs the trap again.
/// Controls: no `eval`; a forced 0; a string trap's `return`.
#[test]
fn a_forced_zerr_return_goes_on_past_eval() {
	for (src, out, err, st) in [
		(
			"trap 'print X' EXIT; TRAPZERR(){ return 7; }; f(){ eval 'false'; print F; }; f; print \
			 after:$?",
			"after:7\nX\n",
			"",
			0,
		),
		(
			"trap 'print X' EXIT; TRAPZERR(){ return 7; }; eval 'false; print E'; print after:$?",
			"X\n",
			"",
			7,
		),
		(
			"TRAPZERR(){ return 7; }; f(){ eval 'false; print E'; print F:$?; }; f; print after:$?",
			"after:7\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ return 7; }; f(){ . /tmp/pz/z1.zsh; print F:$?; }; f; print after:$?",
			"F:126\nafter:0\n",
			"",
			0,
		),
		(
			"TRAPZERR(){ return 7; }; f(){ { eval 'false; print E'; print T; } always { print \
			 al:$?:$TRY_BLOCK_ERROR; }; print F:$?; }; f; print after:$?",
			"al:7:0\n",
			"",
			7,
		),
		(
			"TRAPZERR(){ return 7; }; f(){ for i in 1 2; do eval 'false; print E'; print L:$i; done; \
			 print F:$?; }; f; print after:$?",
			"after:7\n",
			"",
			0,
		),
		("TRAPZERR(){ return 7; }; f(){ false; print F; }; f; print after:$?", "", "", 7),
		(
			"TRAPZERR(){ return 0; }; f(){ eval 'false; print E'; print F:$?; }; f; print after:$?",
			"E\nF:0\nafter:0\n",
			"",
			0,
		),
		(
			"trap 'return 7' ZERR; f(){ eval 'false; print E'; print F:$?; }; f; print after:$?",
			"after:7\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` under `ERR_EXIT` runs `dotrap(SIGEXIT)` before
/// `realexit`: after a `TRAPZERR` function's forced return the error it
/// set makes `dotrap` return, and inside a trap action `intrap` does, so
/// no `EXIT` trap runs, the shell's or a function's, and the shell leaves
/// with the status. Controls: a forced 0; a string trap's `return`.
#[test]
fn a_forced_zerr_return_under_errexit_runs_no_exit_trap() {
	for (src, out, err, st) in [
		(
			"setopt errexit; trap 'echo EXIT' EXIT; TRAPZERR(){ return 3 }; false; echo after:$?",
			"",
			"",
			3,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; f(){ TRAPZERR(){ return 3 }; false; echo \
			 f-after:$?; }; f; echo after:$?",
			"",
			"",
			3,
		),
		("trap 'echo EXIT:$?' EXIT; TRAPZERR(){ return 3 }; false; echo after:$?", "", "", 3),
		(
			"setopt errexit; f(){ trap 'echo FX' EXIT; TRAPZERR(){ return 3 }; false; echo f-after; \
			 }; f; echo after:$?",
			"",
			"",
			3,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; TRAPZERR(){ return 3 }; { false } always { \
			 echo al:$?; }; echo after:$?",
			"",
			"",
			3,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; TRAPUSR1(){ return 3 }; (kill -USR1 $$); echo \
			 after:$?",
			"",
			"",
			3,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; TRAPZERR(){ false }; false; echo after:$?",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; TRAPUSR1(){ false }; (kill -USR1 $$); echo \
			 after:$?",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; trap 'false; echo in' USR1; (kill -USR1 $$); \
			 echo after:$?",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; trap 'false; echo in' ZERR; false; echo \
			 after:$?",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; TRAPZERR(){ return 0 }; false; echo after:$?",
			"EXIT:1\n",
			"",
			1,
		),
		(
			"setopt errexit; trap 'echo EXIT:$?' EXIT; trap 'return 3' ZERR; false; echo after:$?",
			"EXIT:3\n",
			"",
			3,
		),
		(
			"trap 'echo EXIT:$?' EXIT; trap 'exit 5' USR1; (kill -USR1 $$); echo after:$?",
			"EXIT:5\n",
			"",
			5,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` runs the EXIT trap at the end of the list it runs as
/// the shell's last (`exiting`, exec.c:1597): inside the redirections of
/// the compound commands around that list, a subshell's and a command
/// substitution's too. Controls: a command after it, a list not run, a
/// `;|` case, a function's body, `eval`, a DEBUG trap, `&&`.
#[test]
fn the_exit_trap_runs_at_the_end_of_the_last_list() {
	for (src, out, err, st) in [
		("trap 'print x' EXIT; { : } >&2", "", "x\n", 0),
		("trap 'print x' EXIT; if true; then :; fi >&2", "", "x\n", 0),
		("trap 'print x:$i' EXIT; for i in 1 2; do :; done >&2", "", "x:2\n", 0),
		("trap 'print x' EXIT; { { : } >&2 }", "", "x\n", 0),
		("trap 'print x' EXIT; { : } always { : } >&2", "", "x\n", 0),
		("trap 'print x' EXIT; case a in a) : ;& b) : ;; esac >&2", "", "x\n", 0),
		("trap 'print x' EXIT; false || { : } >&2", "", "x\n", 0),
		("trap 'print x' EXIT; print p | { : } >&2", "", "x\n", 0),
		("( trap 'print x' EXIT; if true; then :; fi >&2 ); print st:$?", "st:0\n", "x\n", 0),
		("v=$( trap 'print x' EXIT; { : } >&2 ); print v:$v", "v:\n", "x\n", 0),
		("trap 'print x' EXIT; { : } >&2 ;", "", "x\n", 0),
		("trap 'print x' EXIT; { ( : ) } >&2", "", "x\n", 0),
		("trap 'print x' EXIT\n{\n  :\n} >&2\n", "", "x\n", 0),
		("trap 'print x; exit 5' EXIT; { : } >&2", "", "x\n", 5),
		("trap 'print x' EXIT; { : } 2>/dev/null >&2", "", "", 0),
		("trap 'print x' EXIT; { : } >&2; print after", "after\nx\n", "", 0),
		("trap 'print x' EXIT; true || { : } >&2", "x\n", "", 0),
		("trap 'print x' EXIT; case a in a) : ;& b) : ;| esac >&2", "x\n", "", 0),
		("f() { { : } >&2 }; trap 'print x' EXIT; f", "x\n", "", 0),
		("trap 'print x' EXIT; eval '{ : } >&2'", "x\n", "", 0),
		("trap 'print x' EXIT; trap ': ' DEBUG; { : } >&2", "x\n", "", 0),
		("trap 'print x' EXIT; { trap ': ' DEBUG; : } >&2", "x\n", "", 0),
		("trap 'print x' EXIT; { : } >&2 && :", "x\n", "", 0),
		("trap 'print x:$?' EXIT; { ( exit 4 ) } >&2; print no", "no\nx:0\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `zexit` (`exit`, `return` at the top level, an `exit` in a trap
/// action or a function, `eval`) and `execlist`'s ERR_EXIT run the EXIT
/// trap where the shell stands, inside the redirections around; `zexit`
/// runs the `zshexit` hooks there too, after the trap, and ERR_EXIT
/// (`realexit`) runs none. Controls: an always-list, no compound command,
/// a subshell.
#[test]
fn an_exit_runs_the_exit_trap_where_the_shell_stands() {
	for (src, out, err, st) in [
		("trap 'print x' EXIT; { exit 3 } >&2; print no", "", "x\n", 3),
		("setopt errexit; trap 'print x' EXIT; { false; : } >&2", "", "x\n", 1),
		("setopt errexit; trap 'print x' EXIT; { false } >&2", "", "x\n", 1),
		("trap 'print x:$?' EXIT; { exit 3 } >&2", "", "x:3\n", 3),
		("trap 'print x' EXIT; { return 2 2>/dev/null } >&2; print no", "", "x\n", 2),
		("trap 'print x' EXIT; { return 3 } >&2", "", "x\n", 3),
		("trap 'print x' EXIT; exit 3 >&2", "", "x\n", 3),
		("trap 'print x' EXIT; f() { exit 3 }; { f } >&2", "", "x\n", 3),
		("trap 'print x' EXIT; setopt errexit; for i in 1 2; do false; done >&2", "", "x\n", 1),
		("trap 'print x' EXIT; trap 'exit 4' USR1; { kill -USR1 $$; print no } >&2", "", "x\n", 4),
		("zshexit() { print hook }; trap 'print x' EXIT; { exit 3 } >&2", "", "x\nhook\n", 3),
		("trap 'print x' EXIT; { eval 'exit 3' } >&2", "", "x\n", 3),
		("zshexit() { print hook:$? }; { exit 3 } >&2", "", "hook:3\n", 3),
		(
			"setopt errexit; zshexit() { print hook }; trap 'print x' EXIT; { false } >&2",
			"",
			"x\n",
			1,
		),
		("trap 'print x' EXIT; { exit 3 } always { print A }", "x\n", "", 3),
		("setopt errexit; trap 'print x' EXIT; false >&2", "x\n", "", 1),
		("( trap 'print x' EXIT; { exit 3 } >&2 ); print st:$?", "st:3\n", "x\n", 0),
		("setopt errexit; trap 'print x' EXIT; ( { false } >&2 ); print no", "x\n", "", 1),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist`: a `break` or `continue` that ends the shell's last
/// loop leaves the list it ran in exiting, so the EXIT trap runs at that
/// list's end, inside the loop's redirections. Controls: a `break` after
/// `&&` or alone in the body, a redirected `break`, a command after the
/// loop, a function's loop.
#[test]
fn a_break_that_ends_the_last_loop_runs_the_exit_trap_inside_it() {
	for (src, out, err, st) in [
		(
			"trap 'print x' EXIT; for i in 1 2; do if [[ $i = 2 ]]; then break; fi; :; done >&2",
			"",
			"x\n",
			0,
		),
		("trap 'print x' EXIT; for i in 1 2; do continue; done >&2", "", "x\n", 0),
		("trap 'print x' EXIT; for i in 1; do for j in 1; do break 2; done; done >&2", "", "x\n", 0),
		(
			"trap 'print x:$i' EXIT; for i in 1 2 3; do [[ $i = 2 ]] && break; done >&2",
			"x:2\n",
			"",
			0,
		),
		(
			"trap 'print x:$i' EXIT; for i in 1 2; do { break } always { print al:$i }; done >&2",
			"x:1\n",
			"al:1\n",
			0,
		),
		("trap 'print x' EXIT; while :; do break; done >&2", "x\n", "", 0),
		("trap 'print x' EXIT; for i in 1 2; do break; done >&2", "x\n", "", 0),
		("trap 'print x' EXIT; for i in 1 2; do { break } >&3; done >&2 3>/dev/null", "x\n", "", 0),
		(
			"trap 'print x' EXIT; for i in 1 2; do if break; then :; fi >&3; done >&2 3>/dev/null",
			"x\n",
			"",
			0,
		),
		(
			"trap 'print x' EXIT; for i in 1 2; do continue; done >&2; print after",
			"after\nx\n",
			"",
			0,
		),
		("trap 'print x' EXIT; f() { for i in 1 2; do continue; done >&2 }; f", "x\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` runs the EXIT trap at the end of an empty last list too
/// (`{ } >&2`). Controls: a command after it, no redirection.
#[test]
fn an_empty_last_list_runs_the_exit_trap_inside_the_redirections() {
	for (src, out, err, st) in [
		("trap 'print x' EXIT; { } >&2", "", "x\n", 0),
		("( trap 'print x' EXIT; { } >&2 ); print st:$?", "st:0\n", "x\n", 0),
		("trap 'print x' EXIT; { { } } >&2", "", "x\n", 0),
		("trap 'print x' EXIT; { } >&2; print after", "after\nx\n", "", 0),
		("trap 'print x' EXIT; { }", "x\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist`'s ERR_EXIT runs the EXIT trap in effect and leaves
/// (`realexit`): inside a function that is the function's own, or none
/// (`starttrapscope` keeps the shell's away while a function runs), so
/// the shell's trap and the `zshexit` hooks do not run. Controls: the
/// function's own trap, a subshell, `exit` in a function.
#[test]
fn errexit_in_a_function_runs_the_function_s_exit_trap_only() {
	for (src, out, err, st) in [
		("setopt errexit; trap 'print x' EXIT; f() { false; print no }; { f } >&2", "", "", 1),
		("setopt errexit; trap 'print x' EXIT; f() { false; print no }; f", "", "", 1),
		("setopt errexit; trap 'print x' EXIT; f() { false; print no }; f; print after", "", "", 1),
		(
			"setopt errexit; TRAPEXIT() { print tx }; f() { false; print no }; f; print after",
			"",
			"",
			1,
		),
		(
			"setopt errexit; trap 'print x' EXIT; g() { false; print no }; f() { g; print f }; f",
			"",
			"",
			1,
		),
		(
			"setopt errexit; zshexit() { print hook }; trap 'print x' EXIT; f() { false; print no }; \
			 f",
			"",
			"",
			1,
		),
		(
			"setopt errexit; f() { trap 'print fx' EXIT; false; print no }; trap 'print x' EXIT; { f \
			 } >&2",
			"",
			"fx\n",
			1,
		),
		(
			"setopt errexit; f() { trap 'print fx' EXIT; false; print no }; trap 'print x' EXIT; f; \
			 print after",
			"fx\n",
			"",
			1,
		),
		(
			"trap 'print x' EXIT; f() { false; print no }; setopt errexit; (f; print after)",
			"x\n",
			"",
			1,
		),
		("trap 'print x' EXIT; f() { exit 3; print no }; f; print after", "x\n", "", 3),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh adds the `>(…)` substitutions it starts to the job (`getproc`),
/// and those of a redirection of a command it does not fork (`getpipe`,
/// not for a lone `exec`), and waits for them at the job's end: their
/// output comes before the next command's, and the EXIT trap at the end
/// of the last list writes into them.
#[test]
fn zsh_waits_for_its_process_substitutions_at_the_end_of_a_job() {
	for (src, out, err, st) in [
		("{ print body } > >(read l; print got:$l); print next", "got:body\nnext\n", "", 0),
		(": > >(print late); print next", "late\nnext\n", "", 0),
		("print body > >(read l; print got:$l); print next", "got:body\nnext\n", "", 0),
		("f() { print body }; f > >(read l; print got:$l); print next", "got:body\nnext\n", "", 0),
		("( print body ) > >(read l; print got:$l); print next", "got:body\nnext\n", "", 0),
		(": >(print late); print next", "late\nnext\n", "", 0),
		(": < <(print late); print next", "next\n", "", 0),
		("read x < <(print in; print late); print got:$x; print next", "got:in\nnext\n", "", 0),
		("trap 'print x' EXIT; { print body } > >(read l; print got:$l)", "got:body\n", "", 0),
		("v=$( : > >(print late); print next ); print v:$v", "v:late\nnext\n", "", 0),
		(
			"if true; then print body; fi > >(read l; print got:$l); print next",
			"got:body\nnext\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `getpipe` adds no wait for the substitution of `exec` with no
/// command, of an assignment alone (`nullexec`) or of a `{fd}`
/// redirection (`varid`); each substitution here waits for a file the
/// shell makes after it. A substitution's child holds no other's pipe
/// (zsh closes them there), and the `MULTIOS` tee holds its targets
/// until the compound command ends. Run with a bound on the turns.
#[test]
fn zsh_does_not_wait_where_the_redirection_is_not_the_shell_s() {
	for (src, out, err, st) in [
		(
			"exec 3> >(until [[ -e /tmp/pz/done ]]; do :; done); exec 3>&-; : > /tmp/pz/done; print \
			 next",
			"next\n",
			"",
			0,
		),
		(
			": {fd}> >(until [[ -e /tmp/pz/done ]]; do :; done); exec {fd}>&-; : > /tmp/pz/done; \
			 print next",
			"next\n",
			"",
			0,
		),
		(
			"v=1 > >(until [[ -e /tmp/pz/done ]]; do :; done); : > /tmp/pz/done; print next",
			"next\n",
			"",
			0,
		),
		(
			"v=1 < <(until [[ -e /tmp/pz/done ]]; do :; done); : > /tmp/pz/done; print next",
			"next\n",
			"",
			0,
		),
		(
			"{ print body; } >/dev/null > >(while read -r line; do print -u2 got:$line; done) \
			 3>\"$(print /dev/null)\"; print next",
			"next\n",
			"got:body\n",
			0,
		),
		(
			"unsetopt multios; { : } > >(while read -r line; do :; done; : > /tmp/pz/done) > >(until \
			 [[ -e /tmp/pz/done ]]; do :; done; print -u2 sub); print next",
			"next\n",
			"sub\n",
			0,
		),
	] {
		let (o, e, s) = zsh_spinning(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// The waits for process substitutions at the end of a job are in the
/// checkpoint image: a run checkpointed and restored at any point gives
/// zsh's output.
#[test]
fn the_waits_for_substitutions_outlive_a_checkpoint() {
	for (src, out, err, st) in [
		(
			"{ print body; } > >(while read -r l; do :; done; print -u2 done); print -u2 next",
			"",
			"done\nnext\n",
			0,
		),
		("print body > >(read l; print got:$l); print next", "got:body\nnext\n", "", 0),
		(": > >(print late); print next", "late\nnext\n", "", 0),
		("trap 'print x' EXIT; { print body } > >(read l; print got:$l)", "got:body\n", "", 0),
	] {
		let (o, e, s) = zsh_snapshots(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh runs the text of a `$( )`, `<( )` or `>( )` with `exiting`
/// (`execode(…, 1, …)`): its EXIT trap runs as its last list ends,
/// inside the redirections of the compound command around it. So does
/// `return` at the top level, inside its own redirection.
#[test]
fn a_substitution_runs_its_exit_trap_at_the_end_of_its_last_list() {
	for (src, out, err, st) in [
		("v=$( trap 'print x' EXIT; print in; { : } >&2 ); print v:$v", "v:in\n", "x\n", 0),
		("v=$( trap 'print x' EXIT; print in; { : } >/dev/null ); print v:$v", "v:in\n", "", 0),
		(
			"{ read -r a; read -r b; print got:$a:$b:$? } < <( trap 'print x' EXIT; print in; { : } \
			 >&2 )",
			"got:in::1\n",
			"x\n",
			0,
		),
		(": > >( trap 'print x' EXIT; print in; { : } >&2 ); print next", "in\nnext\n", "x\n", 0),
		("trap 'print x' EXIT; return 3 >&2", "", "x\n", 3),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` restores `lineno` as it ends (exec.c:1593): an EXIT
/// trap at the end of a list sees the line of the compound command whose
/// body the list is. Control: the end of the string.
#[test]
fn the_exit_trap_at_the_end_of_a_list_sees_the_compound_s_line() {
	for (src, out, err, st) in [
		("trap 'print line:$LINENO' EXIT\n{ :; } >&2", "", "line:2\n", 0),
		("trap 'print line:$LINENO' EXIT\n{\n  :\n} >&2", "", "line:2\n", 0),
		("trap 'print line:$LINENO' EXIT\n:\n{\n  :\n  :\n} >&2", "", "line:3\n", 0),
		("trap 'print line:$LINENO' EXIT\nif true; then\n  :\n  :\nfi >&2", "", "line:2\n", 0),
		("trap 'print line:$LINENO' EXIT\nfor i in 1; do\n  :\n  :\ndone >&2", "", "line:2\n", 0),
		("trap 'print line:$LINENO' EXIT\n:\n:\n:", "line:1\n", "", 0),
		("trap 'print line:$LINENO' EXIT\n{ :\n  { :\n    :\n  } >&2\n}", "", "line:3\n", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `break` ends the lists inside the loop it leaves; the innermost
/// one zsh runs with `exiting` runs the EXIT trap inside the loop's
/// redirections, also when the `break` comes from an `eval`, a function
/// or an always-list. Controls: a command after the `break`, a loop
/// pass left, `localloops`.
#[test]
fn a_break_from_a_call_or_an_always_list_runs_the_exit_trap() {
	for (src, out, err, st) in [
		("trap 'print x' EXIT; for i in 1; do { eval break; } >&2; done", "", "x\n", 0),
		("trap 'print x' EXIT; for i in 1; do { :; } always { break; } >&2; done", "", "x\n", 0),
		("trap 'print x' EXIT; f() { break }; for i in 1; do { f; } >&2; done", "", "x\n", 0),
		(
			"trap 'print x' EXIT; for i in 1; do { eval 'break'; print no; } >&2; print no2; done",
			"x\n",
			"",
			0,
		),
		("trap 'print x' EXIT; for i in 1 2; do { eval break; } >&2; done", "x\n", "", 0),
		(
			"trap 'print x' EXIT; for i in 1; do { { :; } always { break; }; print no; } >&2; done",
			"",
			"x\n",
			0,
		),
		("trap 'print x' EXIT; for i in 1; do { :; } always { eval break; } >&2; done", "", "x\n", 0),
		(
			"setopt localloops; trap 'print x' EXIT; f() { break }; for i in 1; do { f; print in; } \
			 >&2; done",
			"",
			"zsh:1: `break' active at end of function scope\nin\nx\n",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exectry` runs the always-list with `exiting` and the try-list's
/// error cleared: the EXIT trap runs as it ends, with the always-list's
/// `$?` and `TRY_BLOCK_ERROR`; `endval` and the error come after it.
/// Controls: a command after the `try`, `return` at the top level.
#[test]
fn an_always_list_runs_the_exit_trap_with_its_own_status() {
	for (src, out, err, st) in [
		("trap 'echo EXIT:$?' EXIT; { false } always { echo alw:$? }", "alw:1\nEXIT:0\n", "", 1),
		(
			"trap 'echo EXIT:$?' EXIT; { [[ -n $((1/0)) ]] } always { echo alw:$? }; echo after",
			"alw:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		("trap 'echo EXIT:$?' EXIT; { return 3 } always { echo alw:$? }", "EXIT:3\n", "", 3),
		(
			"trap 'echo EXIT:$?' EXIT; { [[ -n $((1/0)) ]] } always { echo alw:$? } >&2",
			"",
			"zsh:1: division by zero\nalw:1\nEXIT:0\n",
			1,
		),
		("trap 'echo EXIT:$?' EXIT; { x=1 } always { echo alw:$? }", "alw:0\nEXIT:0\n", "", 0),
		("trap 'echo EXIT:$?' EXIT; { false } always { true }", "EXIT:0\n", "", 1),
		("trap 'echo EXIT:$?' EXIT; { false } always { true; false }", "EXIT:1\n", "", 1),
		(
			"trap 'echo EXIT:$?' EXIT; { [[ -n $((1/0)) ]] } always { (exit 4) }",
			"EXIT:4\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?:$TRY_BLOCK_ERROR' EXIT; { [[ -n $((1/0)) ]] } always { echo alw }",
			"alw\nEXIT:0:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; f() { [[ -n $((1/0)) ]] }; { f } always { echo alw:$? }",
			"alw:1\nEXIT:0\n",
			"f: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; { [[ -n $((1/0)) ]] } always { TRY_BLOCK_ERROR=0; echo alw:$? \
			 }",
			"alw:0\nEXIT:0\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; for i in 1; do { [[ -n $((1/0)) ]] } always { echo alw:$? }; \
			 done",
			"alw:1\nEXIT:0\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; if true; then { [[ -n $((1/0)) ]] } always { echo alw:$? }; fi",
			"alw:1\nEXIT:0\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"( trap 'echo EXIT:$?' EXIT; { [[ -n $((1/0)) ]] } always { echo alw:$? } ); echo st:$?",
			"alw:1\nEXIT:0\nst:1\n",
			"zsh:1: division by zero\n",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrap` does nothing while `errflag` is set, and the end of the
/// list zsh runs with `exiting` then drops the EXIT trap (exec.c:1597):
/// after an error ends the list no EXIT trap runs. Controls: `eval`, a
/// subshell and `$( )` catch the error first, `${x:?}` exits (`zexit`
/// clears the error), the `zshexit` hook still runs.
#[test]
fn an_error_that_ends_the_list_drops_the_exit_trap() {
	for (src, out, err, st) in [
		(
			"trap 'echo EXIT:$?' EXIT; [[ -n $((1/0)) ]]; echo after",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		("trap 'echo EXIT:$?' EXIT; [[ -n $((1/0)) ]]", "", "zsh:1: division by zero\n", 1),
		(
			"trap 'echo EXIT:$?' EXIT; echo ${x:?unset}; echo after",
			"EXIT:1\n",
			"zsh:1: x: unset\n",
			1,
		),
		(
			"( trap 'echo EXIT:$?' EXIT; [[ -n $((1/0)) ]]; echo after ); echo st:$?",
			"st:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"v=$( trap 'echo EXIT:$?' EXIT; [[ -n $((1/0)) ]]; echo after ); echo v:$v st:$?",
			"v: st:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo EXIT:$?' EXIT; f() { [[ -n $((1/0)) ]] }; f; echo after",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; { [[ -n $((1/0)) ]] } always { echo alw }; echo after",
			"alw\n",
			"zsh:1: division by zero\n",
			1,
		),
		("trap 'echo EXIT:$?' EXIT; x=$((1/0)); echo after", "", "zsh:1: division by zero\n", 1),
		("trap 'echo EXIT:$?' EXIT; echo $((1/0)); echo after", "", "zsh:1: division by zero\n", 1),
		("trap 'echo EXIT:$?' EXIT; true; echo $((1/0))", "", "zsh:1: division by zero\n", 1),
		(
			"trap 'echo EXIT:$?' EXIT; eval '[[ -n $((1/0)) ]]'; echo after:$?",
			"after:1\nEXIT:0\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"trap 'echo EXIT:$?' EXIT; ( [[ -n $((1/0)) ]] ); echo after:$?",
			"after:1\nEXIT:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"TRAPEXIT() { echo TX:$? }; [[ -n $((1/0)) ]]; echo after",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; { echo in; [[ -n $((1/0)) ]] } >&2; echo after",
			"",
			"in\nzsh:1: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; if true; then [[ -n $((1/0)) ]]; fi; echo after",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"zshexit() { echo hook:$? }; [[ -n $((1/0)) ]]; echo after",
			"hook:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'echo EXIT:$?' EXIT; v=$(echo ${x:?unset}); echo after:$?",
			"after:1\nEXIT:0\n",
			"zsh:1: x: unset\n",
			0,
		),
		(
			"f() { trap 'echo FX:$?' EXIT; [[ -n $((1/0)) ]] }; trap 'echo EXIT:$?' EXIT; f; echo \
			 after",
			"",
			"f: division by zero\n",
			1,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `exectry` sets the error after the always-list from
/// `try_errflag` (loop.c:776-779): an error in the always-list is
/// dropped, and the code after the `try` goes on with `endval`.
/// Controls: an error in the try-list, `TRY_BLOCK_ERROR=0`, `eval`.
#[test]
fn an_error_in_an_always_list_is_dropped() {
	for (src, out, err, st) in [
		("{ x=1 } always { [[ -n $((1/0)) ]] }; echo end", "end\n", "zsh:1: division by zero\n", 0),
		(
			"{ x=1 } always { [[ -n $((1/0)) ]]; echo inalw }; echo end:$?",
			"end:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ [[ -n $((1/0)) ]] } always { echo alw }; echo end",
			"alw\n",
			"zsh:1: division by zero\n",
			1,
		),
		("{ x=1 } always { echo ${y:?unset} }; echo end:$?", "", "zsh:1: y: unset\n", 1),
		(
			"f() { { x=1 } always { [[ -n $((1/0)) ]] }; echo inf }; f; echo end:$?",
			"inf\nend:0\n",
			"f: division by zero\n",
			0,
		),
		("{ x=1 } always { [[ -n $((1/0)) ]] }", "", "zsh:1: division by zero\n", 0),
		(
			"{ [[ -n $((1/0)) ]] } always { TRY_BLOCK_ERROR=0 }; echo end",
			"end\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"trap 'echo EXIT:$?' EXIT; { x=1 } always { [[ -n $((1/0)) ]] }; echo end",
			"end\nEXIT:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ x=1 } always { [[ -n $((1/0)) ]] } && echo and; echo end",
			"and\nend\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ false } always { [[ -n $((1/0)) ]] }; echo end:$?",
			"end:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"for i in 1 2; do { x=1 } always { [[ -n $((1/0)) ]] }; echo i:$i; done",
			"i:1\ni:2\n",
			"zsh:1: division by zero\nzsh:1: division by zero\n",
			0,
		),
		(
			"{ x=1 } always { (exit 3); [[ -n $((1/0)) ]] }; echo end:$?",
			"end:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ x=1 } always { { y=1 } always { [[ -n $((1/0)) ]] }; echo mid }; echo end",
			"mid\nend\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"{ x=1 } always { eval '[[ -n $((1/0)) ]]'; echo mid:$? }; echo end",
			"mid:1\nend\n",
			"(eval):1: division by zero\n",
			0,
		),
		(
			"( { x=1 } always { [[ -n $((1/0)) ]] }; echo insub ); echo end:$?",
			"insub\nend:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		("{ return 3 } always { [[ -n $((1/0)) ]] }; echo end:$?", "", "", 3),
		(
			"f() { { return 3 } always { [[ -n $((1/0)) ]] }; echo inf }; f; echo end:$?",
			"end:3\n",
			"f: division by zero\n",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `break` from a function or `eval` whose own code holds a try
/// construct: the always-list runs first (`exectry` clears `breaks` for
/// it and sets it again after), then the EXIT trap at the end of the
/// loop body's list, inside its redirections. Controls: an error in the
/// try-list (no trap), a `return` pending beside the `break`.
#[test]
fn a_break_past_a_try_in_a_call_runs_the_exit_trap_after_the_always_list() {
	for (src, out, err, st) in [
		(
			"trap 'print x' EXIT; f() { { break } always { : } }; for i in 1; do { f; } >&2; done",
			"",
			"x\n",
			0,
		),
		(
			"trap 'print x' EXIT; f() { { : } always { break } }; for i in 1; do { f; } >&2; done",
			"",
			"x\n",
			0,
		),
		(
			"trap 'print x' EXIT; for i in 1; do { eval '{ break } always { : }'; } >&2; done",
			"",
			"x\n",
			0,
		),
		(
			"trap 'print x' EXIT; f() { { break } always { print -u2 al } }; for i in 1; do { f; } \
			 >&2; done",
			"",
			"al\nx\n",
			0,
		),
		(
			"trap 'print x' EXIT; f() { { [[ -n $((1/0)) ]] } always { break } }; for i in 1; do { \
			 f; } >&2; done",
			"",
			"f: division by zero\n",
			1,
		),
		(
			"trap 'print x' EXIT; f() { { eval break } always { print -u2 al } }; for i in 1; do { \
			 f; } >&2; done",
			"",
			"al\nx\n",
			0,
		),
		(
			"trap 'print x:$?' EXIT; f() { { return 3 } always { break } }; for i in 1; do { f; } \
			 >&2; done",
			"",
			"x:3\n",
			3,
		),
		(
			"trap 'print x' EXIT; for i in 1; do { eval '{ break } always { print -u2 al }'; print \
			 no; } >&2; done",
			"",
			"al\nx\n",
			0,
		),
		(
			"trap 'print x' EXIT; g() { break }; f() { { g } always { print -u2 al } }; for i in 1; \
			 do { f; } >&2; done",
			"",
			"al\nx\n",
			0,
		),
		(
			"trap 'print x' EXIT; g() { break }; f() { { : } always { g } }; for i in 1; do { f; } \
			 >&2; done",
			"",
			"x\n",
			0,
		),
		(
			"trap 'print x' EXIT; f() { { continue } always { print -u2 al } }; for i in 1; do { f; \
			 } >&2; done",
			"",
			"al\nx\n",
			0,
		),
		(
			"trap 'print x' EXIT; f() { { break 2 } always { print -u2 al } }; for j in 1; do for i \
			 in 1; do { f; } >&2; done; done",
			"",
			"al\nx\n",
			0,
		),
		(
			"trap 'print x' EXIT; f() { { { break } always { print -u2 in } } always { print -u2 out \
			 } }; for i in 1; do { f; } >&2; done",
			"",
			"in\nout\nx\n",
			0,
		),
		(
			"setopt localloops; trap 'print x' EXIT; f() { { break } always { print -u2 al } }; for \
			 i in 1; do { f; } >&2; done",
			"",
			"al\nzsh:1: `break' active at end of function scope\nx\n",
			0,
		),
		(
			"trap 'print x' EXIT; for i in 1; do { eval '{ eval break } always { print -u2 al }'; } \
			 >&2; done",
			"",
			"al\nx\n",
			0,
		),
		(
			"trap 'print x:$?' EXIT; f() { { break } always { TRY_BLOCK_ERROR=1 } }; for i in 1; do \
			 { f; } >&2; done",
			"",
			"",
			0,
		),
		(
			"f() { { break } always { TRY_BLOCK_ERROR=1 } }; { for i in 1; do f; done; } always { \
			 print A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:0:1\nafter:1\n",
			"",
			0,
		),
		(
			"f() { { continue } always { TRY_BLOCK_ERROR=1 } }; { for i in 1 2; do f; done; } always \
			 { print A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1:1\nafter:1\n",
			"",
			0,
		),
		(
			"setopt localloops; f() { { break } always { TRY_BLOCK_ERROR=1 } }; { for i in 1; do f; \
			 done; } always { print A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1:1\nafter:1\n",
			"",
			0,
		),
		(
			"f() { { break } always { TRY_BLOCK_ERROR=1 } }; { select x in a; do f; done <<< 1; } \
			 always { print A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:0:1\nafter:1\n",
			"1) a  \n?# ",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrapargs` sets `$?` to 1 after a trap action that ended with
/// the error (`traperr`): the `zshexit` hooks that `zexit` runs after its
/// EXIT trap see 1, where the trap ran, and the shell leaves with the
/// `exit`'s status. Control: a trap that fails without the error.
#[test]
fn the_hooks_after_an_exit_trap_error_see_status_one() {
	for (src, out, err, st) in [
		(
			"zshexit(){ echo H:$?; }; trap 'echo X:$?; print $((1/0))' EXIT; exit 7",
			"X:7\nH:1\n",
			"zsh:1: division by zero\n",
			7,
		),
		(
			"zshexit(){ echo H:$?; }; TRAPEXIT(){ echo X:$?; print $((1/0)); }; exit 7",
			"X:7\nH:1\n",
			"TRAPEXIT: division by zero\n",
			7,
		),
		(
			"zshexit(){ echo H:$?; }; trap 'echo X:$?; print $((1/0))' EXIT; f() { exit 7; }; f",
			"X:7\nH:1\n",
			"zsh:1: division by zero\n",
			7,
		),
		(
			"zshexit(){ echo H:$?; }; trap 'echo X:$?; print $((1/0))' EXIT; { exit 7; } >&2",
			"",
			"X:7\nzsh:1: division by zero\nH:1\n",
			7,
		),
		("zshexit(){ echo H:$?; }; trap 'echo X:$?; false' EXIT; exit 7", "X:7\nH:7\n", "", 7),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` runs the EXIT trap at the end of an empty list only
/// when it runs that list with `exiting`: not for an empty list before
/// the last command. Control: the last empty list.
#[test]
fn an_empty_list_that_is_not_last_runs_no_exit_trap() {
	for (src, out, err, st) in [
		("trap 'print x' EXIT; { } >&2; :", "x\n", "", 0),
		("trap 'print x' EXIT; { } >&2; { } >&2", "", "x\n", 0),
		("trap 'print x' EXIT; for i in 1; do done >&2; print after", "after\nx\n", "", 0),
		("trap 'print x' EXIT; if true; then { } >&2; fi; print after", "after\nx\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `return` with a bad argument sets `retflag` beside the error: the
/// loops it leaves end with `retflag` first and keep their status; the
/// loops outside the function see the error.
#[test]
fn a_return_with_an_error_leaves_its_loops_without_the_error() {
	for (src, out, err, st) in [
		("f(){ while :; do return 1/0; done; }; f; print after:$?", "", "f: division by zero\n", 0),
		(
			"f(){ repeat 2; do return 1/0; done; }; { f; } always { print A:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:0:1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
		(
			"f(){ for i in 1; do return 1/0; done; }; { for j in 1; do f; print in; done; } always { \
			 print A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1:1\nafter:1\n",
			"f: division by zero\n",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` under `ERR_EXIT` in a function runs the function's
/// `TRAPEXIT` once and leaves (`realexit`): not again as the function's
/// scope ends, and not the shell's; with an `exit` pending it leaves with
/// that `exit`'s status. Control: a string trap.
#[test]
fn errexit_in_a_function_runs_its_exit_function_once() {
	for (src, out, err, st) in [
		("setopt errexit; g(){ false; }; f(){ TRAPEXIT(){ print F:$?; }; g; }; f", "", "", 1),
		(
			"setopt errexit; TRAPEXIT(){ print S:$?; }; f(){ TRAPEXIT(){ print F:$?; }; false; }; f",
			"F:1\n",
			"",
			1,
		),
		("setopt errexit; f(){ trap 'print F:$?' EXIT; false; }; f; print no", "F:1\n", "", 1),
		(
			"setopt errexit; f(){ trap 'print F:$?' EXIT; { exit 7; } always { false; }; }; f",
			"F:1\n",
			"",
			7,
		),
		(
			"setopt errexit; f(){ TRAPEXIT(){ print F:$?; }; { exit 7; } always { false; }; }; f",
			"F:1\n",
			"",
			7,
		),
		("setopt errexit; f(){ { exit 7; } always { false; }; }; f", "", "", 7),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `break N` or `continue N` out of a function's own loops (and the
/// always-lists of its try constructs, which run first) into the caller's
/// loop on its last pass ends the caller's lists: the innermost that runs
/// with `exiting` runs the `EXIT` trap inside the caller's redirections.
/// `LOCAL_LOOPS` ends the `break` at the function. Control: a command
/// after the loop.
#[test]
fn a_break_out_of_a_function_s_loops_runs_the_exit_trap_in_the_caller() {
	for (src, out, err, st) in [
		(
			"trap 'print trap' EXIT; f(){ for j in 1; do { break 2; } always { print -u2 always; }; \
			 done; }; for i in 1; do { f; } >&2; done",
			"",
			"always\ntrap\n",
			0,
		),
		(
			"trap 'print trap' EXIT; f(){ for j in 1; do break 2; done; }; for i in 1; do { f; } \
			 >&2; done",
			"",
			"trap\n",
			0,
		),
		(
			"trap 'print trap' EXIT; f(){ while :; do eval 'break 2'; done; }; for i in 1; do { f; } \
			 >&2; done",
			"",
			"trap\n",
			0,
		),
		(
			"setopt localloops; trap 'print trap' EXIT; f(){ for j in 1; do break 2; done; }; for i \
			 in 1; do { f; } >&2; done",
			"",
			"zsh:1: `break' active at end of function scope\ntrap\n",
			0,
		),
		(
			"trap 'print trap' EXIT; f(){ for j in 1; do continue 2; done; }; for i in 1 2; do { f; \
			 } >&2; done",
			"",
			"trap\n",
			0,
		),
		(
			"trap 'print trap' EXIT; f(){ for j in 1; do break 2; done; }; for i in 1; do { f; } \
			 >&2; done; :",
			"trap\n",
			"",
			0,
		),
		(
			"trap 'print trap' EXIT; f(){ for j in 1; do { break 2; } always { print -u2 al; }; \
			 print -u2 no; done; }; for i in 1; do { f; print no2; } >&2; done",
			"",
			"al\ntrap\n",
			0,
		),
		(
			"trap 'print trap' EXIT; g(){ for k in 1; do break 3; done; }; f(){ for j in 1; do g; \
			 done; }; for i in 1; do { f; } >&2; done",
			"",
			"trap\n",
			0,
		),
		(
			"trap 'print trap' EXIT; f(){ for j in 1; do { : } always { break 2; }; done; }; for i \
			 in 1; do { f; } >&2; done",
			"",
			"trap\n",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `break` or `continue` in the last stage of a pipeline, which the
/// shell runs itself, leaves the stage: on the loop's last pass the
/// `EXIT` trap runs in the loop's list, inside its redirections.
/// Control: a command after the loop.
#[test]
fn a_break_in_a_pipeline_s_last_stage_runs_the_exit_trap_in_the_loop() {
	for (src, out, err, st) in [
		("trap 'print X' EXIT; for i in 1; do { print p | break; } >&2; done", "", "X\n", 0),
		(
			"trap 'print X' EXIT; for i in 1 2; do { print p | break; } >&2; done; print after",
			"after\nX\n",
			"",
			0,
		),
		("trap 'print X' EXIT; for i in 1; do { print p | continue; } >&2; done", "", "X\n", 0),
		("trap 'print X' EXIT; for i in 1; do { print p | { break; }; } >&2; done", "", "X\n", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` runs the `EXIT` trap as the list it runs with `exiting`
/// ends (exec.c 1597-1601), also when the trap was set inside that list:
/// inside the compound command's redirections, and in the last stage of a
/// pipeline with the stage's input. Controls: a command after the
/// compound command or the pipeline.
#[test]
fn an_exit_trap_set_in_the_last_compound_runs_inside_it() {
	for (src, out, err, st) in [
		("( { trap 'print -r -- t' EXIT; :; } > f ); print -r -- \"f:$(<f)\"", "f:t\n", "", 0),
		("( { trap 'print -r -- t' EXIT; } > f ); print -r -- \"f:$(<f)\"", "f:t\n", "", 0),
		("( if :; then trap 'print -r -- t' EXIT; fi > f ); print -r -- \"f:$(<f)\"", "f:t\n", "", 0),
		(
			"f() { :; }; ( { trap 'print -r -- t' EXIT; f; } > f ); print -r -- \"f:$(<f)\"",
			"f:t\n",
			"",
			0,
		),
		(
			"print -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXIT; }",
			"exit:pipe\n",
			"",
			0,
		),
		(
			"print -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXIT; :; }",
			"exit:pipe\n",
			"",
			0,
		),
		(
			"emulate sh; print -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXIT; }",
			"exit:pipe\n",
			"",
			0,
		),
		(
			"emulate sh; print -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXIT; }; :",
			"exit:pipe\n",
			"",
			0,
		),
		(
			"print -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXIT; }; :",
			"exit:\n",
			"",
			0,
		),
		("( { trap 'print -r -- t' EXIT; :; } > f; : ); print -r -- \"f:$(<f)\"", "t\nf:\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrap(SIGEXIT)` that ends with the error set leaves `$?` 1
/// (`traperr`) and `zexit` runs the `zshexit` hooks with it; one that ends
/// with the interrupt set after an `exit` runs no hook function and the
/// shell leaves with the exit's status (the module hooks still run). A
/// subshell that ends on an error leaves through `_realexit`: no hook.
#[test]
fn an_exit_trap_that_ends_with_the_error_or_the_interrupt_sets_the_status() {
	for (src, out, err, st) in [
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; exit \
			 7",
			"",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; \
			 TRY_BLOCK_ERROR=1; }' EXIT; exit 7",
			"",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; :",
			"hook:1\n",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; false",
			"hook:1\n",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; \
			 (exit 5)",
			"hook:5\nhook:1\n",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; for \
			 i in 1 2; do print $i; done",
			"1\n2\nhook:1\n",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; eval \
			 'exit 7'",
			"",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; g(){ \
			 exit 7; }; g; print no",
			"",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; { \
			 exit 7; } always { print al; }",
			"",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }; print \
			 more' EXIT; exit 7",
			"",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; setopt errexit; trap '{ :; } always { \
			 TRY_BLOCK_INTERRUPT=1; }' EXIT; false; print no",
			"",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; f(){ trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; \
			 }; f; print after:$?",
			"hook:1\n",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; f(){ trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; \
			 }; f; print after:$?; exit 3",
			"hook:1\n",
			"",
			1,
		),
		(
			"f(){ trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; }; { f; } always { print \
			 A:$?:$TRY_BLOCK_INTERRUPT; TRY_BLOCK_INTERRUPT=0; }; print after:$?",
			"A:1:1\n",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_ERROR=1; }' EXIT; exit 7",
			"hook:1\n",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_ERROR=1; }' EXIT; :",
			"hook:1\n",
			"",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; f(){ trap '{ :; } always { TRY_BLOCK_ERROR=1; }' EXIT; }; \
			 f; print after:$?",
			"after:1\nhook:0\n",
			"",
			0,
		),
		(
			"f(){ trap '{ :; } always { TRY_BLOCK_ERROR=1; }' EXIT; true; }; { f; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print after:$?",
			"A:1:1\nafter:1\n",
			"",
			0,
		),
		(
			"zshexit(){ print hook:$?; }; trap 'print $((1/0))' EXIT; exit 7",
			"hook:1\n",
			"zsh:1: division by zero\n",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap 'print $((1/0))' EXIT; :",
			"hook:1\n",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"zshexit(){ print hook:$?; }; ( trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; \
			 exit 7 ); print st:$?",
			"st:7\nhook:0\n",
			"",
			0,
		),
		(
			"zshexit(){ print hook:$?; }; ( trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; : \
			 ); print st:$?",
			"st:1\nhook:0\n",
			"",
			0,
		),
		(
			"zshexit(){ print hook:$?; }; ( print $((1/0)) ); print st:$?",
			"st:1\nhook:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zshexit(){ print hook:$?; }; ( trap 'print $((1/0))' EXIT; : ); print st:$?",
			"st:1\nhook:0\n",
			"zsh:1: division by zero\n",
			0,
		),
		(
			"zshexit(){ print hook:$?; }; ( { :; } always { TRY_BLOCK_INTERRUPT=1; }; print no ); \
			 print st:$?",
			"st:0\nhook:0\n",
			"",
			0,
		),
		(
			"zshexit(){ print hook:$?; }; ( trap '{ :; } always { TRY_BLOCK_INTERRUPT=1; }' EXIT; \
			 for i in 1; do :; done ); print st:$?",
			"st:1\nhook:0\n",
			"",
			0,
		),
		("zshexit(){ print hook:$?; }; ( : ); print st:$?", "st:0\nhook:0\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh runs the last list of a `-c` string with `exiting` also when blank
/// lines and comments follow it: the `EXIT` trap runs inside the compound
/// command that ends the text, in its redirections. Control: a command
/// after the comment.
#[test]
fn blank_lines_and_comments_after_the_last_command_leave_it_the_last() {
	for (src, out, err, st) in [
		("trap 'print x' EXIT\n{ :; } >&2\n# tail\n", "", "x\n", 0),
		("v=$(\ntrap 'print x' EXIT\n{ :; } >&2\n# tail\n); print -r -- \"v:$v\"", "v:\n", "x\n", 0),
		("trap 'print x' EXIT\n{ :; } >&2\n\n\n", "", "x\n", 0),
		("trap 'print x' EXIT\n{ :; } >&2\n   # tail\n  	\n", "", "x\n", 0),
		("trap 'print x' EXIT\n{ :; } >&2 # tail", "", "x\n", 0),
		("trap 'print x' EXIT\n{ :; } >&2\n# tail\n:", "x\n", "", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh runs a background pipeline's last stage as the job itself
/// (`execpline2` with `exiting`): an `EXIT` trap set in a compound command
/// there runs inside that compound's redirections, with or without `!`.
/// Control: a single-stage background job.
#[test]
fn a_background_pipeline_runs_its_last_stage_with_exiting() {
	for (src, out, err, st) in [
		("true | { trap 'print child' EXIT; { :; } >&2; } & wait", "", "child\n", 0),
		("! true | { trap 'print child' EXIT; { :; } >&2; } & wait", "", "child\n", 0),
		("true | case x in x) trap 'print child' EXIT; { :; } >&2;; esac & wait", "", "child\n", 0),
		("{ trap 'print child' EXIT; { :; } >&2; } & wait", "", "child\n", 0),
		("{ trap 'print child' EXIT; { :; } >&2; } | true & wait", "", "child\n", 0),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `doshfunc` ends a pending `break` at a function whose return
/// leaves `LOCAL_LOOPS` set (the caller's value, restored): past it the
/// error alone counts, and the caller's loop stops with status 1.
/// Controls: the option set only inside the function, or with
/// `LOCAL_OPTIONS`; the option off.
#[test]
fn a_pending_break_ends_where_a_function_s_return_restores_local_loops() {
	for (src, out, err, st) in [
		(
			"f() { setopt localloops; for j in 1; do { break 2; } always { TRY_BLOCK_ERROR=1; }; \
			 done; }; { for i in 1; do f; print no; done; } always { print A:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; print next:$?",
			"A:0:1\nnext:1\n",
			"",
			0,
		),
		(
			"setopt localloops; f(){ { break; } always { TRY_BLOCK_ERROR=1; }; }; for i in 1 2; do \
			 eval 'f; print unreachable'; print survived:$i:$?; done; print done",
			"survived:1:1\nsurvived:2:1\ndone\n",
			"",
			0,
		),
		(
			"f(){ { break; } always { TRY_BLOCK_ERROR=1; }; }; for i in 1 2; do eval 'f; print \
			 unreachable'; print survived:$i:$?; done; print done",
			"done\n",
			"",
			0,
		),
		(
			"setopt localloops; f() { for j in 1; do { break 2; } always { TRY_BLOCK_ERROR=1; }; \
			 done; }; { for i in 1; do f; print no; done; } always { print A:$?:$TRY_BLOCK_ERROR; \
			 TRY_BLOCK_ERROR=0; }; print next:$?",
			"A:1:1\nnext:1\n",
			"",
			0,
		),
		(
			"f() { setopt localoptions localloops; for j in 1; do { break 2; } always { \
			 TRY_BLOCK_ERROR=1; }; done; }; { for i in 1; do f; print no; done; } always { print \
			 A:$?:$TRY_BLOCK_ERROR; TRY_BLOCK_ERROR=0; }; print next:$?",
			"A:0:1\nnext:1\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `execlist` after a list it runs with `exiting` ends with the error
/// set: `dotrap(SIGEXIT)` does nothing under `errflag` and the trap is
/// dropped (exec.c 1597-1601), so the exit runs none, in a `-c` string and
/// in a subshell. Controls: a try construct, a function's list, a try that
/// clears the error, and `${x?}`, whose exit runs the trap.
#[test]
fn an_error_that_ends_the_exiting_list_removes_the_exit_trap() {
	for (src, out, err, st) in [
		("emulate sh\ntrap 'print -r -- t' EXIT\n: $((1/0))", "", "zsh:3: division by zero\n", 1),
		("trap 'print -r -- t' EXIT\n: $((1/0))", "", "zsh:2: division by zero\n", 1),
		("trap 'print -r -- t' EXIT; : $((1/0)); print no", "", "zsh:1: division by zero\n", 1),
		("trap 'print -r -- t' EXIT; x=$((1/0))", "", "zsh:1: division by zero\n", 1),
		("trap 'print -r -- t' EXIT; print ok; : $((1/0))", "ok\n", "zsh:1: division by zero\n", 1),
		("trap 'print -r -- t' EXIT\n: $((1/0))\nprint no", "", "zsh:2: division by zero\n", 1),
		(
			"( trap 'print -r -- t' EXIT; : $((1/0)) ); print st:$?",
			"st:1\n",
			"zsh:1: division by zero\n",
			0,
		),
		("trap 'print -r -- t' EXIT; if : $((1/0)); then :; fi", "", "zsh:1: division by zero\n", 1),
		(
			"trap 'print -r -- t' EXIT; : | if : $((1/0)); then :; fi",
			"",
			"zsh:1: division by zero\n",
			1,
		),
		(
			"trap 'print -r -- t' EXIT; { : $((1/0)); } always { print al; }",
			"al\nt\n",
			"zsh:1: division by zero\n",
			1,
		),
		("f(){ trap 'print -r -- t' EXIT; : $((1/0)); }; f", "", "f: division by zero\n", 1),
		(
			"trap 'print -r -- t' EXIT; { : $((1/0)); } always { TRY_BLOCK_ERROR=0; }; print after",
			"after\nt\n",
			"zsh:1: division by zero\n",
			0,
		),
		("trap 'print -r -- t' EXIT; : ${x?unset}", "t\n", "zsh:1: x: unset\n", 1),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh runs the `EXIT` trap as the innermost list it runs with `exiting`
/// ends: in a pipeline's last stage, which the shell runs itself, the trap
/// reads the stage's input. Control: a trap set inside a `while` loop's
/// body, which runs at the shell's end.
#[test]
fn the_exit_trap_of_a_last_stage_reads_the_stage_s_input() {
	for (src, out, err, st) in [
		(
			"exec <<< root\nprint -r -- pipe | {\n  trap 'read -r n; print -r -- \"exit:$n\"' EXIT\n}",
			"exit:pipe\n",
			"",
			0,
		),
		(
			"exec <<< root\ntrap 'read -r n; print -r -- \"exit:$n\"' EXIT\nprint -r -- pipe | { :; }",
			"exit:pipe\n",
			"",
			0,
		),
		(
			"exec <<< root\nprint -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXIT; :; }",
			"exit:pipe\n",
			"",
			0,
		),
		(
			"exec <<< root\nprint -r -- pipe | { trap 'read -r n; print -r -- \"exit:$n\"' EXIT; \
			 emulate sh; exit 4; }",
			"exit:pipe\n",
			"",
			4,
		),
		(
			"emulate sh\nsetopt continueonerror\n: | { trap 'print -r -- ran' EXIT; : $((1/0)); }",
			"",
			"zsh:3: division by zero\n",
			1,
		),
		(
			"exec <<< root\nprint -r -- pipe | while read -r n; do trap 'read -r m; print -r -- \
			 \"exit:$m\"' EXIT; done",
			"exit:root\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh waits for the process substitution of a compound command's or a
/// function's redirection as that command's job ends, not before its body
/// runs: with `MULTIOS` off a later redirection of the same fd leaves the
/// shell no end of the pipe, and the substitution waits for a file the
/// body makes. An `exit` in a command substitution does not wait for an
/// input substitution. Control: a substitution whose command is over is
/// waited for before the next command.
#[test]
fn a_compound_command_s_substitution_is_waited_for_at_its_end() {
	for (src, out, err, st) in [
		(
			"unsetopt multios; { print -u2 body; : > /tmp/pz/done; } > >(while read -r l; do :; \
			 done; until [[ -e /tmp/pz/done ]]; do :; done; print -u2 sub) >/dev/null; print -u2 next",
			"",
			"body\nsub\nnext\n",
			0,
		),
		(
			"unsetopt multios; { print -u2 body; : > /tmp/pz/done; } < <(until [[ -e /tmp/pz/done \
			 ]]; do :; done; print -u2 sub) </dev/null; print -u2 next",
			"",
			"body\nsub\nnext\n",
			0,
		),
		(
			"unsetopt multios; f() { print -u2 body; : > /tmp/pz/done; }; f > >(while read -r l; do \
			 :; done; until [[ -e /tmp/pz/done ]]; do :; done; print -u2 sub) >/dev/null; print -u2 \
			 next",
			"",
			"body\nsub\nnext\n",
			0,
		),
		(
			"unsetopt multios; if true; then print -u2 body; : > /tmp/pz/done; fi > >(while read -r \
			 l; do :; done; until [[ -e /tmp/pz/done ]]; do :; done; print -u2 sub) >/dev/null; \
			 print -u2 next",
			"",
			"body\nsub\nnext\n",
			0,
		),
		(
			"v=$(exit 3 < <(until [[ -e /tmp/pz/done ]]; do :; done; print -u2 released; : > \
			 /tmp/pz/r2)); print -u2 \"status:$? capture:<$v>\"; : > /tmp/pz/done; until [[ -e \
			 /tmp/pz/r2 ]]; do :; done",
			"",
			"status:3 capture:<>\nreleased\n",
			0,
		),
	] {
		let (o, e, s) = zsh_spinning(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh's `readoutput` reads a command substitution's capture to its end:
/// the output of a process substitution the shell does not wait for (an
/// assignment's, `exec`'s, a `{fd}` one's) or of one still running when
/// the shell exits is in the capture. Control: a subshell's exit leaves
/// its parent shell to wait for it at the job's end.
#[test]
fn a_substitution_that_writes_to_a_capture_keeps_it_open() {
	for (src, out, err, st) in [
		(
			"v=$(x=1 > >(for i in {1..300}; do :; done; print c)); print -r -- \"v:$v\"",
			"v:c\n",
			"",
			0,
		),
		(
			"v=$(exec > >(for i in {1..300}; do :; done; print c); print body); print -r -- \"v:$v\"",
			"v:c\n",
			"",
			0,
		),
		(
			"v=$(: {fd}> >(for i in {1..300}; do :; done; print c)); print -r -- \"v:$v\"",
			"v:c\n",
			"",
			0,
		),
		(
			"v=$(exit 3 > >(for i in {1..300}; do :; done; print c)); print -r -- \"status:$? v:$v\"",
			"status:3 v:c\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh_spinning(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// The redirection scope that holds a wait for a process substitution
/// and the capture it writes to survive a snapshot and a restore of the
/// shell, taken every op and every third op.
#[test]
fn a_wait_for_a_process_substitution_survives_a_restore() {
	for (src, out, err, st) in [
		(
			"unsetopt multios; { print -u2 body; : > /tmp/pz/done; } > >(while read -r l; do :; \
			 done; until [[ -e /tmp/pz/done ]]; do :; done; print -u2 sub) >/dev/null; print -u2 next",
			"",
			"body\nsub\nnext\n",
			0,
		),
		(
			"v=$(x=1 > >(for i in {1..300}; do :; done; print c)); print -r -- \"v:$v\"",
			"v:c\n",
			"",
			0,
		),
	] {
		let (o, e, s) = zsh_restored(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `dotrapargs` after a trap action that ended with the error set
/// (`traperr`) sets `$?` to 1, but under `sh` emulation keeps the one
/// from before the trap (signals.c 1418-1425): the `zshexit` hooks and
/// the shell's status see it. Control: without the emulation, 1.
#[test]
fn under_sh_emulation_a_trap_error_keeps_the_status_from_before_it() {
	for (src, out, err, st) in [
		(
			"emulate sh; zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_ERROR=1; }' \
			 EXIT; :",
			"hook:0\n",
			"",
			0,
		),
		(
			"emulate sh; zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_ERROR=1; }' \
			 EXIT; exit 7",
			"hook:7\n",
			"",
			7,
		),
		(
			"zshexit(){ print hook:$?; }; trap '{ :; } always { TRY_BLOCK_ERROR=1; }' EXIT; :",
			"hook:1\n",
			"",
			1,
		),
	] {
		let (o, e, s) = zsh(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh `loop` under `CONTINUE_ON_ERROR` goes on with a script file's next
/// line after an error, but not after the interrupt a `TRAPINT` or
/// `TRAPQUIT` function's forced return sets. Controls: the error alone
/// goes on; without the option the error ends the script.
#[test]
fn the_interrupt_ends_a_script_under_continueonerror() {
	for (src, out, err, st) in [
		(
			"setopt continueonerror\nTRAPINT() { return 7; }\n(kill -INT $$); echo \
			 bad-same-line\necho after:$?\n",
			"",
			"",
			7,
		),
		(
			"setopt continueonerror\nTRAPQUIT() { return 7; }\n(kill -QUIT $$); echo \
			 bad-same-line\necho after:$?\n",
			"",
			"",
			7,
		),
		(
			"setopt continueonerror\nTRAPUSR1() { return 7; }\n(kill -USR1 $$); echo \
			 bad-same-line\necho after:$?\n",
			"after:7\n",
			"",
			0,
		),
		("TRAPUSR1() { return 7; }\n(kill -USR1 $$); echo bad-same-line\necho after:$?\n", "", "", 7),
	] {
		let (o, e, s) = zsh_file(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// bash 5.3.0: a fork of a trap action runs the DEBUG trap only under
/// `functrace` and the ERR trap only under `errtrace`, and its own EXIT
/// trap; the zsh rule above does not reach bash mode.
#[test]
fn bash_forks_of_trap_actions_keep_their_traps_rule() {
	for (src, out, err, st) in [
		("trap '(echo in)' DEBUG\ntrue\ntrap - DEBUG", "in\nin\n", "", 0),
		(
			"trap '(echo in; false; echo x)' ERR\nfalse\ntrap - ERR\necho after:$?",
			"in\nx\nafter:0\n",
			"",
			0,
		),
		(
			"trap '( trap \"echo SE\" EXIT; echo in )' USR1; (kill -USR1 $$); echo after:$?",
			"in\nSE\nafter:0\n",
			"",
			0,
		),
		(
			"set -E; trap 'echo Z' ERR; trap '(echo in; false; echo x)' USR1; (kill -USR1 $$); echo \
			 after:$?",
			"in\nZ\nx\nafter:0\n",
			"",
			0,
		),
		("set -T; trap 'echo D' DEBUG\n(echo in)\ntrap - DEBUG", "D\nin\nD\n", "", 0),
	] {
		let (o, e, s) = bash(src);
		assert_eq!((o.as_str(), e.as_str(), s), (out, err, st), "{src}");
	}
}

/// zsh waits at the end of `: > >(while :; do :; done)` for the
/// substitution, which never ends; the cancel a tool's abort or timeout
/// sends ([`crate::bash::ControlHandle::cancel`]) still ends the run, and
/// the substitution with it.
#[test]
fn a_cancel_ends_the_wait_for_a_process_substitution() {
	for (sig, want) in [(Signal::Term, 143), (Signal::Int, 130), (Signal::Kill, 137)] {
		let mut rig = zsh_rig();
		let (shell, host, store) = rig.parts();
		let run = shell.submit(Script::command(&b": > >(while :; do :; done); print next"[..]));
		for turn in 0..64 {
			let stop = advance(shell, host, store, run, Budget::default());
			assert_eq!(
				stop,
				Stop::Yield,
				"{sig:?}: turn {turn}, the shell waits for the substitution"
			);
		}
		assert_eq!(host.stdout.bytes(), b"", "{sig:?}: the run went on past the substitution");
		shell.control().cancel(sig);
		let stop = loop {
			match advance(shell, host, store, run, Budget::default()) {
				Stop::Yield => {},
				stop => break stop,
			}
		};
		assert_eq!(stop, Stop::Done(want), "{sig:?}");
		assert_eq!(host.stdout.bytes(), b"", "{sig:?}");
		// Nothing of the run is left: the substitution ended with it.
		let next = shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default());
		assert!(matches!(next, Step::Idle), "{sig:?}: {next:?}, the substitution still runs");
	}
}
