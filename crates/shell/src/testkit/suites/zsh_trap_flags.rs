//! zsh's error and return flags around trap actions (signals.c
//! `dotrapargs`, loop.c `exectry`, builtin.c `bin_eval`): a `TRAPNAL`
//! function that `return`s non-zero forces a return (`retflag`) with the
//! error set, or the interrupt for `TRAPINT` and `TRAPQUIT`; an error in a
//! trap action inside a try-list sets the error again; `eval` clears only
//! the error; `TRY_BLOCK_INTERRUPT` reads and sets the interrupt an
//! always-list resumes.
//! Expected output comes from `zsh -f -c` 5.9 (`zshusers/zsh:5.9`) with the
//! same `/tmp/pz/d1.zsh` and `/tmp/pz/i1.zsh`.

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// Run `src` as `zsh -f -c src` with `/tmp/pz/d1.zsh` and `/tmp/pz/i1.zsh`
/// (each signals the shell, with `USR1` and `INT`, then prints): stdout,
/// stderr, status.
fn zsh(src: &str) -> (String, String, i32) {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/pz");
	host
		.fs
		.add_file("/tmp/pz/d1.zsh", b"(kill -USR1 $$); echo in-dot\n", 0o644);
	host
		.fs
		.add_file("/tmp/pz/i1.zsh", b"(kill -INT $$); echo in-dot\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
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
