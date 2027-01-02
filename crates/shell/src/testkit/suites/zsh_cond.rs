//! zsh conditions (a port of zsh 5.9 `cond.c` and the test
//! grammar of `parse.c`): `[[ ]]` primaries in zsh code, `=~` with zsh's
//! match variables, `-o` statuses, and the `test`/`[` builtin's grammar
//! and messages. Expected output comes from `/bin/zsh -f -c` 5.9.

use super::zsh;

#[test]
fn unknown_condition_abandons_the_line() {
	let (out, err, st) = zsh("[[ -fail badly ]]; echo $?");
	assert_eq!(out, "");
	assert_eq!(err, "zsh:1: unknown condition: -fail\n");
	assert_eq!(st, 2);
}

#[test]
fn patterns_and_arithmetic_operands() {
	let (out, ..) = zsh("[[ a = a* && b != c ]]; echo $?; [[ 3 -lt 04 && 1+1 -eq 2 ]]; echo $?");
	assert_eq!(out, "0\n0\n");
}

#[test]
fn unknown_option_is_status_3_even_negated() {
	let (out, err, _) = zsh("[[ -o invalidoption ]]; echo $?; [[ ! -o invalidoption ]]; echo $?");
	assert_eq!(out, "3\n3\n");
	assert_eq!(err, "zsh:1: no such option: invalidoption\nzsh:1: no such option: invalidoption\n");
}

#[test]
fn test_builtin_messages() {
	let (out, err, _) = zsh("test -n foo scramble; echo $?; [ a; echo $?; test 1 -eq a; echo $?");
	assert_eq!(out, "2\n2\n2\n");
	assert_eq!(
		err,
		"zsh:test:1: too many arguments\nzsh:[:1: ']' expected\nzsh:test:1: integer expression \
		 expected: a\n"
	);
}

#[test]
fn test_treats_bang_as_a_string_sometimes() {
	let (out, ..) =
		zsh(r#"for w in "! -a !" "! = !" "! !" "= -a o"; do eval test $w; print -n $?; done; echo"#);
	assert_eq!(out, "0010\n");
}

#[test]
fn regex_match_sets_zsh_match_variables() {
	let (out, ..) = zsh(
		r#"[[ "this has stuff in it" =~ "h([a-z]*) s([a-z]*) " ]] && print -r "$MATCH|$MBEGIN|$MEND|$match|$mbegin|$mend""#,
	);
	assert_eq!(out, "has stuff |6|15|as tuff|7 11|8 14\n");
}

#[test]
fn v_tests_array_elements() {
	let (out, ..) = zsh("arr=(1 2 3); [[ -v arr[2] && ! -v arr[5] && -v arr ]]; echo $?");
	assert_eq!(out, "0\n");
}

/// What a `[[ ]]` primary reports for the unsupported form, on line 2 of
/// the script.
const UNSUPPORTED: &str = "zsh:2: a command substitution in a `[[ ]]` operand's arithmetic or \
                           subscript: not supported by this engine yet\n";

/// A row of [`WAITS`]: its name, its code, the status, output and error
/// output the run ends with, and the runs of its command substitution.
type Wait = (&'static str, &'static str, (i32, &'static str, &'static str), usize);

/// `[[ ]]` primaries whose operand waits, run after `PATH=/bin1:/bin2`,
/// with the status, output and error output and the runs of their command
/// substitution. A read of `$commands` with an empty command table fills
/// the table first and waits for a listing of each `$PATH` directory
/// (`: ${#commands}` fills the table before): the result is zsh 5.9's. A
/// command substitution in the text that an operand's value gives the
/// primary (arithmetic, a subscript) is reported and ends the line without
/// running; zsh 5.9 runs it once.
const WAITS: [Wait; 6] = [
	("top", "[[ 0 -eq commands[nosuch] ]] && echo yes; echo end", (0, "yes\nend\n", ""), 0),
	(
		"func",
		"f() { [[ 0 -eq commands[nosuch] ]] && echo yes; echo end }; f; echo after",
		(0, "yes\nend\nafter\n", ""),
		0,
	),
	(
		"sub",
		"[[ commands[nosuch] -lt 1 && $(echo x >> /runs/sub; echo 2) -eq 2 ]] && echo both; echo end",
		(0, "both\nend\n", ""),
		1,
	),
	(
		"subst in arithmetic",
		"a=(5 6); [[ 'a[$(echo x >> /runs/sub; echo 1)]' -eq 5 ]] && echo yes; echo end",
		(1, "", UNSUPPORTED),
		0,
	),
	(
		"subst in subscript",
		r#"k='$(echo x >> /runs/sub)'; typeset -A h; [[ -v "h[$k]" ]]; echo $?"#,
		(1, "", UNSUPPORTED),
		0,
	),
	(
		"subst in a value",
		"a=(5 6); x='a[$(echo x >> /runs/sub; echo 1)]'; [[ $x -eq 5 ]] && echo yes; echo end",
		(1, "", UNSUPPORTED),
		0,
	),
];

/// A `[[ ]]` primary whose operand waits ends, with an empty command table
/// and a filled one, every file-system answer at once and every answer
/// pending first: a wait for the file system gives zsh's result and the
/// code goes on; a command substitution in the text an operand's value
/// gives the primary is reported and does not run. Before, the wait for
/// the file system with the empty table ended the shell with status 1 and
/// no message, and after the first repair of that the substitution ran
/// again and again. The ops count across the steps, so a run that does not
/// end fails after the same work on every machine.
#[test]
fn an_operand_that_waits_ends_no_shell() {
	use crate::{
		bash::{Budget, ModeId, Script, ShellInit},
		testkit::{
			FakeHost, MemFs, Rig,
			fault::skeleton_init,
			run::{Stop, advance_or_blocked, wait_runnable},
		},
	};
	const STEP: Budget = Budget { max_ops: 100, max_ns: u64::MAX };
	let run = |fs: &MemFs, src: &str| {
		let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
		let mut rig = Rig::new(FakeHost::new().with_fs(fs.clone()), init);
		let (shell, host, store) = rig.parts();
		let id = shell.submit(Script::command(src.as_bytes().to_vec()));
		while shell.ops() < 1_000 {
			match advance_or_blocked(shell, host, store, id, STEP) {
				Stop::Done(st) => {
					let out = String::from_utf8_lossy(&host.stdout.bytes()).into_owned();
					let err = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
					return Some((st, out, err));
				},
				Stop::Yield => {},
				Stop::Blocked => {
					if !host.fire_next_timer() {
						wait_runnable(&shell.control());
					}
				},
				Stop::Paused => panic!("`{src}`: paused"),
			}
		}
		None
	};
	let mut got = Vec::new();
	let mut want = Vec::new();
	for p_pending in [0.0, 1.0] {
		for (row, code, (status, out, err), runs) in WAITS {
			for (table, pre) in [("empty", ""), ("filled", ": ${#commands}; ")] {
				let fs = MemFs::with_latency(11, p_pending, 0);
				for (path, mode) in [("/bin1/ls", 0o755), ("/bin2/tr", 0o755)] {
					fs.add_file(path, b"", mode);
				}
				fs.add_dir("/runs");
				let ran = run(&fs, &format!("PATH=/bin1:/bin2\n{pre}{code}"));
				let subs = fs.read("/runs/sub").map_or(0, |t| t.len() / 2);
				got.push((p_pending, row, table, ran, subs));
				want.push((
					p_pending,
					row,
					table,
					Some((status, out.to_owned(), err.to_owned())),
					runs,
				));
			}
		}
	}
	assert_eq!(
		got, want,
		"(p_pending, row, table, Some((status, stdout, stderr)) or None if not done, subs run)"
	);
}
