//! A prefix assignment's temporary is removed by unset, revealing the value
//! below it; a real local remains declared but unset, as in bash.

#![cfg(unix)]

mod obash_support;

#[derive(Clone, Copy, Debug)]
enum Mode {
	C,
	Script,
}

/// Goldens use `SH` for the shell-name prefix so they do not depend on the
/// runner's executable path: under `-c`, the shell's name (`$0`) is the path
/// obash was started by ([`obash_support::obash_path`]); the script prefix
/// is `s.sh`.
fn run(script: &str, mode: Mode) -> (String, Option<i32>) {
	let dir = tempfile::tempdir().expect("a row directory");
	let script = format!("exec 2>&1; {script}");
	let mut cmd = obash_support::obash();
	cmd.current_dir(dir.path());
	let name = match mode {
		Mode::C => {
			cmd.args(["-c", &script]);
			obash_support::obash_path()
		},
		Mode::Script => {
			std::fs::write(dir.path().join("s.sh"), format!("{script}\n")).expect("the script file");
			cmd.arg("s.sh");
			"s.sh"
		},
	};
	let out = obash_support::output(&mut cmd);
	let prefix = format!("{name}: ");
	let text = String::from_utf8_lossy(&out.stdout)
		.lines()
		.map(|l| match l.strip_prefix(&prefix) {
			Some(rest) => format!("SH: {rest}\n"),
			None => format!("{l}\n"),
		})
		.collect();
	(text, out.status.code())
}

fn assert_rows(rows: &[(&str, &str, &str, i32)]) {
	let mut mismatches = Vec::new();
	for &(name, script, want, status) in rows {
		for mode in [Mode::C, Mode::Script] {
			let got = run(script, mode);
			if got != (want.to_owned(), Some(status)) {
				mismatches.push(format!("{name} ({mode:?}): {got:?}, want ({want:?}, {status})"));
			}
		}
	}
	assert!(mismatches.is_empty(), "{} rows differ:\n{}", mismatches.len(), mismatches.join("\n"));
}

#[test]
fn unset_removes_a_builtins_temporary() {
	let f = "printf '%s\\n' 'unset x; declare -p x; echo \"[$x]\"' > f; x=1; ";
	let dot = format!("{f}x=3 . ./f");
	let source = format!("{f}x=3 source ./f; declare -p x");
	assert_rows(&[
		(
			"eval",
			"x=1; x=3 eval 'unset x; declare -p x; echo \"[$x]\"'",
			"declare -- x=\"1\"\n[1]\n",
			0,
		),
		("eval unset -v", "x=1; x=3 eval 'unset -v x; echo \"[$x]\"'", "[1]\n", 0),
		(
			"no global",
			"unset y; y=3 eval 'unset y; declare -p y 2>/dev/null || echo none'",
			"none\n",
			0,
		),
		(
			"twice",
			"x=1; x=3 eval 'unset x; unset x; declare -p x 2>/dev/null || echo none'",
			"none\n",
			0,
		),
		("then assigned", "x=1; x=3 eval 'unset x; x=5'; declare -p x", "declare -- x=\"5\"\n", 0),
		(
			"assigned, no global",
			"unset y; y=3 eval 'unset y; y=5; declare -p y'; declare -p y",
			"declare -- y=\"5\"\ndeclare -- y=\"5\"\n",
			0,
		),
		(
			"an array below",
			"a=(1 2); a=3 eval 'unset a; declare -p a'",
			"declare -a a=([0]=\"1\" [1]=\"2\")\n",
			0,
		),
		(
			"an outer temporary",
			"x=1; x=2 eval 'x=3 eval \"unset x; declare -p x\"; declare -p x'",
			"declare -x x=\"2\"\ndeclare -x x=\"2\"\n",
			0,
		),
		("two names", "x=1; x=3 y=4 eval 'unset x y; echo \"[$x][$y]\"'", "[1][]\n", 0),
		("not listed", "x=1; x=3 eval 'unset x; declare -p | grep -c \"^declare -x x$\"'", "0\n", 1),
		(
			"command eval",
			"x=1; x=3 command eval 'unset x; declare -p x; echo \"[$x]\"'",
			"declare -- x=\"1\"\n[1]\n",
			0,
		),
		(
			"builtin eval",
			"x=1; x=3 builtin eval 'unset x; declare -p x; echo \"[$x]\"'",
			"declare -- x=\"1\"\n[1]\n",
			0,
		),
		(".", &dot, "declare -- x=\"1\"\n[1]\n", 0),
		("source", &source, "declare -- x=\"1\"\n[1]\ndeclare -- x=\"1\"\n", 0),
		(
			"mapfile callback",
			"cb() { unset x; declare -p x; echo \"[$x]\"; }; x=1; x=3 mapfile -t -C cb -c 1 a <<< q",
			"declare -- x=\"1\"\n[1]\n",
			0,
		),
		(
			"a function in eval",
			"x=1; x=3 eval 'f() { unset x; declare -p x; echo \"[$x]\"; }; f'",
			"declare -- x=\"1\"\n[1]\n",
			0,
		),
		(
			"over a local",
			"f() { local x=2; x=3 eval 'unset x; declare -p x; echo \"[$x]\"'; declare -p x; }; f",
			"declare -- x=\"2\"\n[2]\ndeclare -- x=\"2\"\n",
			0,
		),
		(
			"in a function",
			"x=1; f() { x=3 eval 'unset x; declare -p x; echo \"[$x]\"'; }; f",
			"declare -- x=\"1\"\n[1]\n",
			0,
		),
		("PATH", "PATH=/nowhere eval 'unset PATH; ls / > /dev/null && echo found'", "found\n", 0),
		("IFS", "IFS=,; IFS=: eval 'unset IFS; v=\"a,b c\"; set -- $v; echo \"$1\"'", "a\n", 0),
	]);
}

#[test]
fn unset_removes_a_function_calls_temporary() {
	let shown = "declare -- x=\"1\"\n[1]\n";
	assert_rows(&[
		("the function", "x=1; f() { unset x; declare -p x; echo \"[$x]\"; }; x=3 f", shown, 0),
		(
			"no global",
			"unset y; f() { unset y; declare -p y 2>/dev/null || echo none; }; y=3 f",
			"none\n",
			0,
		),
		(
			"twice",
			"x=1; f() { unset x; unset x; declare -p x 2>/dev/null || echo none; }; x=3 f; declare \
			 -p x 2>/dev/null || echo none",
			"none\nnone\n",
			0,
		),
		(
			"a callee",
			"x=1; g() { unset x; declare -p x; echo \"[$x]\"; }; f() { g; }; x=3 f",
			shown,
			0,
		),
		(
			"assigned first",
			"x=1; f() { x=5; unset x; declare -p x; echo \"[$x]\"; }; x=3 f",
			shown,
			0,
		),
		("eval", "x=1; f() { eval 'unset x'; declare -p x; echo \"[$x]\"; }; x=3 f", shown, 0),
		(
			"then assigned",
			"x=1; f() { unset x; x=5; }; x=3 f; declare -p x",
			"declare -- x=\"5\"\n",
			0,
		),
		(
			"over a caller's local",
			"x=1; f() { local x=2; g; declare -p x; }; g() { x=3 h; }; h() { unset x; declare -p x; \
			 echo \"[$x]\"; }; f",
			"declare -- x=\"2\"\n[2]\ndeclare -- x=\"2\"\n",
			0,
		),
		(
			"seen first",
			"x=1; f() { declare -p x; unset x; declare -p x; echo \"[$x]\"; }; x=3 f",
			"declare -x x=\"3\"\ndeclare -- x=\"1\"\n[1]\n",
			0,
		),
		(
			"posix mode",
			"set -o posix; x=1; f() { unset x; echo \"[$x]\"; }; x=3 f; declare -p x",
			"[1]\ndeclare -- x=\"1\"\n",
			0,
		),
	]);
}

#[test]
fn localvar_unset_keeps_no_temporary() {
	let shown = "declare -- x=\"1\"\n[1]\n";
	assert_rows(&[
		(
			"eval",
			"shopt -s localvar_unset; x=1; x=3 eval 'unset x; declare -p x; echo \"[$x]\"'",
			shown,
			0,
		),
		(
			"a function call",
			"shopt -s localvar_unset; x=1; f() { unset x; declare -p x; echo \"[$x]\"; }; x=3 f",
			shown,
			0,
		),
		(
			"a callee",
			"shopt -s localvar_unset; x=1; g() { unset x; declare -p x; echo \"[$x]\"; }; f() { g; \
			 }; x=3 f",
			shown,
			0,
		),
		(
			"over a local",
			"shopt -s localvar_unset; f() { local x=2; x=3 eval 'unset x; declare -p x; echo \
			 \"[$x]\"'; declare -p x; }; f",
			"declare -- x=\"2\"\n[2]\ndeclare -- x=\"2\"\n",
			0,
		),
	]);
}

#[test]
fn unset_removes_a_temporary_in_a_subshell() {
	let shown = "declare -- x=\"1\"\n[1]\n";
	assert_rows(&[
		("eval", "( x=1; x=3 eval 'unset x; declare -p x; echo \"[$x]\"' )", shown, 0),
		("eval's subshell", "x=1; x=3 eval '( unset x; declare -p x; echo \"[$x]\" )'", shown, 0),
		(
			"a function call",
			"( x=1; f() { unset x; declare -p x; echo \"[$x]\"; }; x=3 f )",
			shown,
			0,
		),
		("a pipeline", "x=1; x=3 eval 'unset x; echo \"[$x]\"' | cat", "[1]\n", 0),
		(
			"twice",
			"( x=1; x=3 eval 'unset x; unset x; declare -p x 2>/dev/null || echo none' )",
			"none\n",
			0,
		),
	]);
}

#[test]
fn a_local_stays_declared_but_unset() {
	assert_rows(&[
		(
			"own local",
			"x=1; f() { local x=2; unset x; declare -p x; echo \"[$x]\"; }; f",
			"declare -- x\n[]\n",
			0,
		),
		(
			"in a subshell",
			"( x=1; f() { local x=2; unset x; declare -p x; echo \"[$x]\"; }; f )",
			"declare -- x\n[]\n",
			0,
		),
		(
			"a caller's local",
			"x=1; g() { unset x; declare -p x; echo \"[$x]\"; }; f() { local x=2; g; }; f",
			"declare -- x=\"1\"\n[1]\n",
			0,
		),
		(
			"a caller's local, localvar_unset",
			"shopt -s localvar_unset; x=1; g() { unset x; declare -p x; echo \"[$x]\"; }; f() { \
			 local x=2; g; }; f",
			"declare -- x\n[]\n",
			0,
		),
		(
			"a temporary made local",
			"x=1; f() { local x; unset x; declare -p x; echo \"[$x]\"; }; x=3 f",
			"declare -x x\n[]\n",
			0,
		),
		(
			"a temporary given a local value",
			"x=1; f() { local x=7; unset x; declare -p x; echo \"[$x]\"; }; x=3 f",
			"declare -x x\n[]\n",
			0,
		),
		(
			"made local, localvar_unset",
			"shopt -s localvar_unset; x=1; f() { local x; unset x; declare -p x; echo \"[$x]\"; }; \
			 x=3 f",
			"declare -x x\n[]\n",
			0,
		),
		("after eval", "x=1; x=3 eval 'unset x'; declare -p x", "declare -- x=\"1\"\n", 0),
		("after a function", "x=1; f() { unset x; }; x=3 f; declare -p x", "declare -- x=\"1\"\n", 0),
		("unset's own", "x=1; x=3 unset x; declare -p x", "declare -- x=\"1\"\n", 0),
		("declare's own", "x=1; x=3 declare -p x", "declare -x x=\"3\"\n", 0),
		("exported global", "export x=1; x=3 eval 'unset x; printenv x'", "1\n", 0),
	]);
}

/// A trap's `BASH_TRAPSIG` is bash's variable set for the trap, its old
/// value put back after it (trap.c): `unset` in the trap leaves it unset
/// until the trap ends, in a nested trap too, and the value from before
/// comes back: the signal's number on this platform (`USR2` is 12 on Linux,
/// 31 on macOS). bash 5.2.21 has no `BASH_TRAPSIG`.
#[test]
fn bash_trapsig_stays_unset_until_the_trap_ends() {
	let nested = format!("in[]\nout[{}]\n", libc::SIGUSR2);
	assert_rows(&[
		(
			"a global",
			"BASH_TRAPSIG=7; trap 'unset BASH_TRAPSIG; echo \"[$BASH_TRAPSIG]\"' USR1; kill -USR1 \
			 $$; echo \"after[$BASH_TRAPSIG]\"",
			"[]\nafter[7]\n",
			0,
		),
		(
			"nested",
			"trap 'unset BASH_TRAPSIG; echo \"in[$BASH_TRAPSIG]\"' USR1; trap 'kill -USR1 $$; echo \
			 \"out[$BASH_TRAPSIG]\"' USR2; kill -USR2 $$",
			&nested,
			0,
		),
	]);
}
