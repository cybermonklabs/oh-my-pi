//! The name bash's messages start with, and what it names a `.` file, a
//! trap action and an exported function by (goldens from bash 5.3).
//!
//! `get_name_for_error` prints `BASH_SOURCE[0]` (the `.` file being read,
//! or the file the running function was defined in) and else `$0`, which a
//! `BASH_ARGV0` assignment sets; `getopts` prints `$0`. A syntax error
//! names what `parse_and_execute` was reading, unless that is the name
//! already: the `.` file, the trap (`trap`, `interrupt trap`, `exit trap`,
//! `debug trap`, `error trap`, `return trap`) or the shell's own input
//! (`-c`, the `$0` it started with). The trap action then ends with the
//! status it found; under `set -e` the shell exits with status 2. An
//! interactive shell prints no line numbers, and at its prompt a syntax
//! error is `bash: msg` alone. A `.` file that the `PATH` search found is
//! named `dir/file` (`./file` for an empty entry). `export -f` gives the
//! one-line text a child bash numbers its lines by, from 0.

use std::sync::{Arc, Mutex};

use bstr::BString;

use crate::{
	bash::{Origin, Script, SpawnSpec},
	testkit::{
		FakeHost, Fault, MemFs,
		fault::{Rig, skeleton_init},
	},
};

/// How a row's script runs.
#[derive(Clone, Copy, Debug)]
enum How {
	/// `bash -c SCRIPT`.
	C,
	/// `bash -c SCRIPT NAME`: `$0` is NAME.
	Named(&'static str),
	/// `bash s.sh`, the script in `s.sh`.
	File,
	/// `bash < script`.
	Stdin,
	/// `bash --norc -i < script`, with `PS1` and `PS2` empty.
	Interactive,
}

/// One script, the files under `/` (its working directory) it reads (a
/// name starting with `+` is an executable file without the `+`), and
/// bash's stdout, stderr and status.
struct Row {
	how:    How,
	files:  Vec<(String, Vec<u8>)>,
	src:    String,
	out:    String,
	err:    String,
	status: i32,
}

fn row(how: How, files: &[(&str, &[u8])], src: &str, out: &str, err: &str, status: i32) -> Row {
	Row {
		how,
		files: files
			.iter()
			.map(|(path, text)| ((*path).to_owned(), text.to_vec()))
			.collect(),
		src: src.to_owned(),
		out: out.to_owned(),
		err: err.to_owned(),
		status,
	}
}

/// Turns enough for every row; a run still going after them (a trap that
/// runs again forever) fails its row instead of hanging the test.
const TURNS: u64 = 10_000;

fn run(row: &Row) -> (String, String, i32) {
	let fs = MemFs::new();
	for (path, text) in &row.files {
		let (path, mode) = path
			.strip_prefix('+')
			.map_or((path.as_str(), 0o644), |p| (p, 0o755));
		fs.add_file(&format!("/{path}"), text, mode);
	}
	let mut host = FakeHost::new().with_fs(fs);
	let mut init = skeleton_init(&[]);
	let source = row.src.as_bytes().to_vec();
	let script = match row.how {
		How::C => Script::command(source),
		How::Named(name) => {
			init.argv0 = name.into();
			Script::command(source)
		},
		How::File => {
			init.argv0 = "s.sh".into();
			Script { origin: Origin::File("s.sh".into()), ..Script::command(source) }
		},
		How::Stdin | How::Interactive => {
			if matches!(row.how, How::Interactive) {
				init.interactive = true;
				init
					.env
					.extend([("PS1".into(), "".into()), ("PS2".into(), "".into())]);
			}
			host = host.with_stdin(&source);
			Script { origin: Origin::Stdin, ..Script::command(Vec::new()) }
		},
	};
	let mut rig = Rig::new(host, init);
	let status = rig
		.run_turns(script, Fault::None, TURNS)
		.unwrap_or_else(|why| panic!("{:?} {:?} did not finish: {why:?}", row.how, row.src));
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// The rows that do not match bash, one entry each.
fn mismatches(rows: &[Row]) -> Vec<String> {
	rows
		.iter()
		.filter_map(|row| {
			let got = run(row);
			let want = (row.out.clone(), row.err.clone(), row.status);
			(got != want)
				.then(|| format!("{:?} {:?}\n  want {want:?}\n  got  {got:?}", row.how, row.src))
		})
		.collect()
}

fn check(rows: &[Row]) {
	let bad = mismatches(rows);
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// `NAME: line LINE: ` and bash's division by zero message.
fn div(name: &str, line: u32) -> String {
	format!("{name}: line {line}: 1/0: division by 0 (error token is \"0\")\n")
}

/// The two lines of a syntax error at `)`, each starting `PREFIX: line LINE:`.
fn paren(prefix: &str, line: u32, text: &str) -> String {
	format!(
		"{prefix}: line {line}: syntax error near unexpected token `)'\n{prefix}: line {line}: \
		 `{text}'\n"
	)
}

/// `get_name_for_error`: an error in a `.` file, or in a function one
/// defined, names the file; after `BASH_ARGV0=foo`, errors name `foo`.
/// Controls: the top level and a function of a `-c` string name `$0`, and
/// a script file names itself.
#[test]
fn errors_name_the_file_being_read_or_bash_argv0() {
	let lib = b"echo $((1/0))\n".as_slice();
	check(&[
		row(
			How::C,
			&[("lib", b"echo $((1/0))\necho next\n".as_slice())],
			". ./lib; echo st=$?",
			"next\nst=0\n",
			&div("./lib", 1),
			0,
		),
		row(
			How::C,
			&[("lib", b"f() {\n  echo $((1/0))\n}\n".as_slice())],
			". ./lib; f; echo st=$?",
			"",
			&div("./lib", 2),
			1,
		),
		row(How::File, &[("lib", lib)], ". ./lib\necho st=$?\n", "st=1\n", &div("./lib", 1), 0),
		row(How::Stdin, &[("lib", lib)], ". ./lib\necho st=$?\n", "st=1\n", &div("./lib", 1), 0),
		row(
			How::C,
			&[("lib", b"g() { break; }; g; echo s\n".as_slice())],
			"for i in 1 2; do . ./lib; echo i$i; done; echo after:$?",
			"s\ni1\ns\ni2\nafter:0\n",
			&"./lib: line 1: break: only meaningful in a `for', `while', or `until' loop\n".repeat(2),
			0,
		),
		row(How::C, &[], "BASH_ARGV0=foo; echo $((1/0)); echo st=$?", "", &div("foo", 1), 1),
		// Controls.
		row(How::C, &[], "f() { echo $((1/0)); }; f; echo st=$?", "", &div("bash", 1), 1),
		row(How::C, &[], "echo $((1/0)); echo st=$?", "", &div("bash", 1), 1),
		row(How::File, &[], "echo $((1/0))\necho st=$?\n", "st=1\n", &div("s.sh", 1), 0),
	]);
}

/// `getopts` starts its own messages with `$0` as it is now (bash's
/// `sh_getopt` is given `dollar_vars[0]`), also in a function. Control:
/// before any `BASH_ARGV0` assignment, `$0` is the shell's name.
#[test]
fn getopts_names_dollar0_as_it_is_now() {
	let bad = |name: &str, c: &str| format!("{name}: illegal option -- {c}\n");
	check(&[
		row(How::C, &[], "BASH_ARGV0=foo; getopts a o -x", "", &bad("foo", "x"), 0),
		row(
			How::C,
			&[],
			"BASH_ARGV0=foo; f() { getopts a: o -a; }; f",
			"",
			"foo: option requires an argument -- a\n",
			0,
		),
		// Control.
		row(How::C, &[], "getopts a o -x", "", &bad("bash", "x"), 0),
	]);
}

/// `set -o` and `set +o` of a name that is no option return 2 (bash's
/// `set_minus_o_option`: `EX_USAGE`, 5.2 and 5.3 alike), also in a
/// function. Control: `shopt -o` of such a name returns 1.
#[test]
fn set_o_of_an_unknown_name_returns_2() {
	let bad = |cmd: &str| format!("bash: line 1: {cmd}: nosuch: invalid option name\n");
	check(&[
		row(How::C, &[], "set -o nosuch; echo st=$?", "st=2\n", &bad("set"), 0),
		row(How::C, &[], "set +o nosuch; echo st=$?", "st=2\n", &bad("set"), 0),
		row(How::C, &[], "f() { set -o nosuch; }; f; echo st=$?", "st=2\n", &bad("set"), 0),
		// Control.
		row(How::C, &[], "shopt -o nosuch; echo st=$?", "st=1\n", &bad("shopt"), 0),
	]);
}

/// A syntax error in a `.` file names the file, with no `-c` after it; an
/// interactive shell prints its own name, then the file. Control: one in
/// the `-c` string itself.
#[test]
fn a_syntax_error_in_a_dot_file_names_the_file() {
	let lib = [("lib", b"echo )\n".as_slice())];
	let eof = "./lib: line 3: syntax error: unexpected end of file from `if' command on line 2\n";
	check(&[
		row(How::C, &lib, ". ./lib; echo st=$?", "st=2\n", &paren("./lib", 1, "echo )"), 0),
		row(How::File, &lib, ". ./lib\necho st=$?\n", "st=2\n", &paren("./lib", 1, "echo )"), 0),
		row(
			How::C,
			&[("lib", b"echo a\nif\n".as_slice())],
			". ./lib; echo st=$?",
			"a\nst=2\n",
			eof,
			0,
		),
		row(
			How::Interactive,
			&lib,
			". ./lib\necho st=$?\n",
			"st=2\n",
			&paren("bash: ./lib", 1, "echo )"),
			0,
		),
		// Control.
		row(How::C, &[], "echo )", "", &paren("bash: -c", 1, "echo )"), 2),
	]);
}

/// Outside a `.` file and a trap action, a syntax error names the shell's
/// own input after the error name, unless the two are the same: `-c` for
/// the `-c` string, else `$0` as the shell started (standard input's
/// `bash`, the script's name), which `BASH_ARGV0` does not change. Controls:
/// standard input and the `-c` string under the shell's own `$0`.
#[test]
fn a_syntax_error_names_the_shells_own_input() {
	let child = [("+child", b"echo )\n".as_slice())];
	check(&[
		row(
			How::Stdin,
			&[],
			"BASH_ARGV0=foo\necho )\necho after\n",
			"",
			&paren("foo: bash", 2, "echo )"),
			2,
		),
		row(How::File, &[], "BASH_ARGV0=foo\necho )\n", "", &paren("s.sh", 2, "echo )"), 2),
		row(How::Named("foo"), &[], "echo )", "", &paren("foo: -c", 1, "echo )"), 2),
		row(How::Named("-c"), &[], "echo )", "", &paren("-c", 1, "echo )"), 2),
		row(How::C, &child, "./child; echo st=$?", "st=2\n", &paren("./child", 1, "echo )"), 0),
		// Controls.
		row(How::Stdin, &[], "echo )\n", "", &paren("bash", 1, "echo )"), 2),
		row(How::C, &[], "echo )", "", &paren("bash: -c", 1, "echo )"), 2),
	]);
}

/// A syntax error in a trap action names the trap it belongs to, after the
/// error name (`./lib: trap:` in a `.` file, `s.sh: trap:` in a script,
/// `interrupt trap` for `INT`), which an interactive shell prints as its
/// name; the tag is left out where it is the error name (`$0` of `trap`).
/// The rows compare stderr alone: the status is the next test's. Control:
/// the `-c` string's own syntax error.
#[test]
fn a_syntax_error_in_a_trap_action_names_the_trap() {
	let err = |prefix: &str| paren(prefix, 1, "echo )");
	let usr1 = "trap 'echo )' USR1; kill -USR1 $$";
	let lib = [("lib", b"trap 'echo )' USR1\nkill -USR1 $$\n".as_slice())];
	let rows = [
		row(How::C, &[], usr1, "", &err("bash: trap"), 0),
		row(How::C, &[], "trap 'echo )' EXIT; echo in", "in\n", &err("bash: exit trap"), 0),
		row(How::C, &[], "trap 'echo )' ERR; false", "", &err("bash: error trap"), 0),
		row(How::C, &[], "trap 'echo )' DEBUG; echo a", "a\n", &err("bash: debug trap"), 0),
		row(How::C, &[], "f() { trap 'echo )' RETURN; }; f", "", &err("bash: return trap"), 0),
		row(How::C, &[], "trap 'echo )' INT; kill -INT $$", "", &err("bash: interrupt trap"), 0),
		row(How::C, &lib, ". ./lib", "", &err("./lib: trap"), 0),
		row(How::File, &[], &format!("{usr1}\n"), "", &err("s.sh: trap"), 0),
		row(How::Stdin, &[], &format!("{usr1}\n"), "", &err("bash: trap"), 0),
		row(How::Named("trap"), &[], usr1, "", &err("trap"), 0),
		row(How::Interactive, &[], &format!("{usr1}\necho st=$?\n"), "st=0\n", &err("bash: trap"), 0),
		// Control.
		row(How::C, &[], "echo )", "", &err("bash: -c"), 2),
	];
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|row| {
			let (_, got, _) = run(row);
			(got != row.err)
				.then(|| format!("{:?} {:?}\n  want {:?}\n  got  {got:?}", row.how, row.src, row.err))
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// bash's `parse_and_execute` of a trap action stops at a syntax error, and
/// the action ends there as at the end of its text: the commands before the
/// error have run, `$?` is what it was before the trap, a RETURN trap runs
/// once, and the EXIT trap's shell exits with the status it was exiting
/// with. The rows send stderr away: the names are the previous test's.
/// Control: an action without an error puts back `$?` too.
#[test]
fn a_trap_action_ends_at_a_syntax_error_with_the_status_it_found() {
	let lib = [("lib", b"true\n".as_slice())];
	let quiet = |src: &str| format!("exec 2>/dev/null; {src}");
	check(&[
		row(How::C, &[], &quiet("trap 'echo )' USR1; kill -USR1 $$; echo st=$?"), "st=0\n", "", 0),
		row(
			How::C,
			&[],
			&quiet("trap $'echo a\\necho )\\necho b' USR1; kill -USR1 $$; echo st=$?"),
			"a\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			&quiet("trap 'echo a; echo )' USR1; kill -USR1 $$; echo st=$?"),
			"st=0\n",
			"",
			0,
		),
		row(How::C, &[], &quiet("trap 'echo )' ERR; false; echo st=$?"), "st=1\n", "", 0),
		row(How::C, &[], &quiet("trap 'echo )' DEBUG; (exit 5); echo st=$?"), "st=5\n", "", 0),
		row(How::C, &[], &quiet("trap 'echo )' EXIT; exit 3"), "", "", 3),
		row(How::C, &lib, &quiet("trap 'echo )' RETURN; . ./lib; echo st=$?"), "st=0\n", "", 0),
		row(
			How::C,
			&[],
			&quiet("f() { trap 'echo )' RETURN; return 4; }; f; echo st=$?"),
			"st=4\n",
			"",
			0,
		),
		// Control.
		row(
			How::C,
			&[],
			&quiet("trap 'echo t; false' USR1; kill -USR1 $$; echo st=$?"),
			"t\nst=0\n",
			"",
			0,
		),
	]);
}

/// Under `set -e` bash's `parser_error` exits the shell with status 2 as
/// soon as it has printed its message: no offending line follows it, no
/// ERR trap runs, the EXIT trap sees 2, and no trap action's ending puts
/// `$?` back; also for an error bash recovers from (`a=(1 ; 2)`) and in a
/// condition. Each row gives stdout, the number of stderr lines (the names
/// are the tests above) and the status. Controls: an `eval` or `.` that a
/// condition runs turns `-e` off inside it, and a trap action's own failing
/// command exits with its status.
#[test]
fn a_syntax_error_under_set_e_exits_with_status_2() {
	let lib = [("lib", b"echo )\n".as_slice())];
	let e = "set -e; ";
	let rows: &[(How, &[(&str, &[u8])], String, &str, usize, i32)] = &[
		(How::C, &[], format!("{e}trap 'echo )' EXIT; exit 7"), "", 1, 2),
		(How::C, &[], format!("{e}trap 'echo )' EXIT; echo in"), "in\n", 1, 2),
		(How::C, &[], format!("{e}trap 'echo )' DEBUG; echo ran"), "", 1, 2),
		(How::C, &[], format!("{e}trap 'echo )' USR1; kill -USR1 $$; echo after"), "", 1, 2),
		(How::C, &[], format!("{e}trap $'echo a\\necho )' USR1; kill -USR1 $$; echo x"), "a\n", 1, 2),
		(How::C, &[], format!("{e}trap 'echo )' ERR; false; echo after"), "", 1, 2),
		(How::C, &[], format!("{e}f() {{ trap 'echo )' RETURN; }}; f; echo after"), "", 1, 2),
		(How::C, &[], format!("{e}trap 'echo )' USR1; if kill -USR1 $$; then echo in; fi"), "", 1, 2),
		(How::C, &[], format!("{e}trap \"echo 'abc\" USR1; kill -USR1 $$; echo after"), "", 1, 2),
		(
			How::C,
			&[],
			format!("{e}trap 'echo x $?' EXIT; trap 'echo )' USR1; kill -USR1 $$"),
			"x 2\n",
			1,
			2,
		),
		(How::C, &[], format!("{e}eval 'echo )'; echo after"), "", 1, 2),
		(How::C, &[], format!("{e}trap 'echo err' ERR; eval 'echo )'; echo after"), "", 1, 2),
		(How::C, &[], format!("{e}trap 'echo x $?' EXIT; eval 'echo )'"), "x 2\n", 1, 2),
		(How::C, &[], format!("{e}eval 'a=(1 ; 2)'; echo after"), "", 1, 2),
		(How::C, &lib, format!("{e}. ./lib; echo after"), "", 1, 2),
		(How::File, &[], "set -e\necho a\necho )\n".to_owned(), "a\n", 1, 2),
		(How::Stdin, &[], "set -e\necho )\necho after\n".to_owned(), "", 1, 2),
		(How::Stdin, &[], "set -e\na=(1 ; 2)\necho after\n".to_owned(), "", 1, 2),
		// Controls.
		(How::C, &[], format!("{e}if eval 'echo )'; then echo in; fi; echo after"), "after\n", 2, 0),
		(How::C, &lib, format!("{e}if . ./lib; then echo in; fi; echo after"), "after\n", 2, 0),
		(How::C, &[], format!("{e}trap 'echo t; false' USR1; kill -USR1 $$; echo x"), "t\n", 0, 1),
	];
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|(how, files, src, out, lines, status)| {
			let (got_out, err, got_status) = run(&row(*how, files, src, out, "", *status));
			let got = (got_out.as_str(), err.lines().count(), got_status);
			(got != (*out, *lines, *status)).then(|| {
				format!("{how:?} {src:?}\n  want {:?}\n  got  {got:?} {err:?}", (out, lines, status))
			})
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// An interactive shell's messages carry no line number (bash's
/// `error_prolog` under `interactive_shell`), also in a `.` file; at the
/// prompt a syntax error, `eval`'s too, is `bash: msg` alone with no
/// offending line (`parser_error` and `report_syntax_error` under
/// `interactive`). Controls: in a subshell an `eval` syntax error keeps its
/// line and offending line, and a shell that is not interactive prints the
/// line number.
#[test]
fn an_interactive_shell_leaves_line_numbers_out() {
	let msg = |token: &str| format!("bash: syntax error near unexpected token `{token}'\n");
	let zero = "bash: 1/0: division by 0 (error token is \"0\")\n";
	let lib = [("lib", b"echo $((1/0))\n".as_slice())];
	let i = How::Interactive;
	check(&[
		row(i, &[], "echo )\necho st=$?\n", "st=2\n", &msg(")"), 0),
		row(i, &[], "a=(1 ; 2)\necho st=$?\n", "st=1\n", &msg(";"), 0),
		row(i, &[], "f() { eval 'echo )'; }; f\necho st=$?\n", "st=2\n", &msg(")"), 0),
		row(i, &[], "echo $((1/0))\necho st=$?\n", "st=1\n", zero, 0),
		row(i, &lib, ". ./lib\necho st=$?\n", "st=1\n", zero, 0),
		// Controls.
		row(
			i,
			&[],
			"( eval 'echo )' )\necho st=$?\n",
			"st=2\n",
			&paren("bash: eval", 1, "echo )"),
			0,
		),
		row(How::Stdin, &[], "echo $((1/0))\necho st=$?\n", "st=1\n", &div("bash", 1), 0),
	]);
}

/// Interactive input that ends inside a command goes to the parser as it
/// is: the construct left open is reported at the prompt, and the shell
/// ends with status 2. The rows compare stdout, the first `bash:` line of
/// stderr and the status: bash then prints `exit`, as at every end of
/// interactive input, which the engine does not print. Control: input that
/// ends between commands ends the shell with the last status, no message.
#[test]
fn interactive_input_that_ends_inside_a_command_reports_it() {
	let rows = [
		("echo 'abc\n", "bash: unexpected EOF while looking for matching `''", 2),
		(
			"if true; then\necho a\n",
			"bash: syntax error: unexpected end of file from `if' command on line 1",
			2,
		),
		// Control.
		("false\n", "", 1),
	];
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|&(src, line, status)| {
			let (out, err, got_status) = run(&row(How::Interactive, &[], src, "", "", status));
			let first = err.lines().find(|l| l.starts_with("bash: ")).unwrap_or("");
			let got = (out.as_str(), first, got_status);
			(got != ("", line, status))
				.then(|| format!("{src:?}\n  want {line:?} {status}\n  got  {got:?} {err:?}"))
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// `.` of a name without a slash names the file the `PATH` search found as
/// bash's `find_path_file` makes it (`BASH_SOURCE`, error names, the binary
/// file message): `dir/file`, `./file` for an empty entry or an empty
/// `PATH`, one slash after a directory ending in one. Controls: a name with
/// a slash, a name the search does not find (read from the working
/// directory) and a name read with `PATH` unset stay as given.
#[test]
fn a_dot_file_found_on_path_is_named_as_found() {
	let show = b"echo \"${BASH_SOURCE[0]}\"\n".as_slice();
	let binary = [b"x".as_slice(), &[0; 600], b"\n"].concat();
	let bin = [("d/lib", binary.as_slice())];
	let bin_err = |name: &str| format!("bash: line 1: .: {name}: cannot execute binary file\n");
	check(&[
		row(
			How::C,
			&[("d/lib", b"echo \"[${BASH_SOURCE[0]}]\"; echo $((1/0))\n".as_slice())],
			"PATH=d:$PATH; . lib; echo st=$?",
			"[d/lib]\nst=1\n",
			&div("d/lib", 1),
			0,
		),
		row(How::C, &[("lib", show)], "PATH=:$PATH; . lib", "./lib\n", "", 0),
		row(How::C, &[("lib", show)], "PATH=; . lib", "./lib\n", "", 0),
		row(How::C, &[("d/lib", show)], "PATH=d/:$PATH; . lib", "d/lib\n", "", 0),
		row(How::C, &[("d/lib", show)], "source -p d lib", "d/lib\n", "", 0),
		row(How::C, &bin, "PATH=d:$PATH; . lib; echo st=$?", "st=126\n", &bin_err("d/lib"), 0),
		// Controls.
		row(How::C, &[("lib", show)], ". ./lib; PATH=/nonexist; . lib", "./lib\nlib\n", "", 0),
		row(How::C, &[("lib", show)], "unset PATH; . lib", "lib\n", "", 0),
		row(How::C, &bin, ". ./d/lib; echo st=$?", "st=126\n", &bin_err("./d/lib"), 0),
	]);
}

/// The `BASH_FUNC_` entries of the environment a program gets after `src`.
fn exported(src: &str) -> Vec<(BString, BString)> {
	let env: Arc<Mutex<Vec<(BString, BString)>>> = Arc::default();
	let fs = MemFs::new();
	fs.add_file("/bin/prog", b"", 0o755);
	let seen = Arc::clone(&env);
	let host = FakeHost::new()
		.with_fs(fs)
		.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
			let mut seen = seen.lock().expect("env log");
			for (name, value) in spec.env.iter() {
				if name.starts_with(b"BASH_FUNC_") {
					seen.push((name.into(), value.into()));
				}
			}
			Err(std::io::Error::other("spawned"))
		}));
	let mut rig = Rig::new(host, skeleton_init(&[]));
	rig.run(Script::command(format!("{src}; /bin/prog").into_bytes()), Fault::None);
	env.lock().expect("env log").clone()
}

/// `export -f` gives bash's one-line text (`named_function_string` without
/// a name or `FUNC_MULTILINE`: `() {  ` then each command on its own line
/// at one space, nested bodies not indented further), the text a child
/// bash reads the function from and numbers its lines by; also for a
/// function named by a reserved word. Control: both environment spellings
/// carry the same text.
#[test]
fn export_f_gives_the_one_line_text_bash_gives() {
	let texts: &[(&str, &str, &str)] = &[
		("f", "f() { echo a; echo $((1/0)); }", "() {  echo a;\n echo $((1/0))\n}"),
		(
			"f",
			"f() { echo a; if true; then echo $((1/0)); fi; for i in 1; do case x in x) echo y;; \
			 esac; done; }",
			"() {  echo a;\n if true; then\n echo $((1/0));\n fi;\n for i in 1;\n do\n case x in \n \
			 x)\n echo y\n ;;\n esac;\n done\n}",
		),
		("f", "f() ( echo sub )", "() {  ( echo sub )\n}"),
		("f", "f() { cat <<E\nx\nE\necho z; } >&2", "() {  cat <<E\nx\nE\n\n echo z\n} 1>&2"),
		("time", "function time { echo body; }", "() {  echo body\n}"),
		("if", "function if { echo i; }", "() {  echo i\n}"),
	];
	let mut bad = Vec::new();
	for (name, def, want) in texts {
		let entry = format!("BASH_FUNC_{name}%%");
		let got = exported(&format!("{def}; export -f {name}"))
			.into_iter()
			.find(|(n, _)| n.as_slice() == entry.as_bytes())
			.map(|(_, v)| String::from_utf8_lossy(&v).into_owned());
		if got.as_deref() != Some(*want) {
			bad.push(format!("{def:?}\n  want {want:?}\n  got  {got:?}"));
		}
	}
	// Control.
	let both = exported("f() { echo a; }; export -f f");
	let text = |name: &[u8]| {
		both
			.iter()
			.find(|(n, _)| n.as_slice() == name)
			.map(|(_, v)| v.clone())
	};
	let (modern, legacy) = (text(b"BASH_FUNC_f%%".as_slice()), text(b"BASH_FUNC_f()".as_slice()));
	if modern.is_none() || modern != legacy {
		bad.push(format!("both spellings: {both:?}"));
	}
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// `src` run by a shell whose environment defines `f` as `text`: stdout,
/// stderr and status.
fn with_imported(text: &str, src: &str) -> (String, String, i32) {
	let mut init = skeleton_init(&[]);
	init.env.push(("BASH_FUNC_f%%".into(), text.into()));
	let mut rig = Rig::new(FakeHost::new(), init);
	let status = rig
		.run_turns(Script::command(src.as_bytes().to_vec()), Fault::None, TURNS)
		.unwrap_or_else(|why| panic!("{src:?} did not finish: {why:?}"));
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// bash reads a function from the environment before it counts lines: the
/// text's first line is line 0 (`declare -F` under `extdebug`, `$LINENO`,
/// messages), and a message on line 0 has no line number (`error_prolog`
/// prints one only above 0). Controls: a builtin's message gives `line 0`
/// (`builtin_error`), and a function the shell defines counts from 1.
#[test]
fn an_imported_function_numbers_its_lines_from_0() {
	let zero = |n: u8| format!("{n}/0: division by 0 (error token is \"0\")\n");
	let rows = [
		(
			"() {  echo L=$LINENO;\n echo $((1/0))\n}",
			"shopt -s extdebug; declare -F f; f; echo st=$?",
			("f 0 environment\nL=0\n".to_owned(), format!("environment: line 1: {}", zero(1)), 1),
		),
		(
			"() {  echo $((2/0));\n echo next\n}",
			"f",
			(String::new(), format!("environment: {}", zero(2)), 1),
		),
		// Controls.
		(
			"() {  cd /nonexist\n}",
			"f; echo st=$?",
			(
				"st=1\n".to_owned(),
				"environment: line 0: cd: /nonexist: No such file or directory\n".to_owned(),
				0,
			),
		),
		("() {  :\n}", "g() { echo L=$LINENO; }; g", ("L=1\n".to_owned(), String::new(), 0)),
	];
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|(text, src, want)| {
			let got = with_imported(text, src);
			(got != *want).then(|| format!("{text:?} {src:?}\n  want {want:?}\n  got  {got:?}"))
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}
