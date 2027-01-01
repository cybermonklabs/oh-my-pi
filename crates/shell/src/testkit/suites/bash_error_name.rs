//! The name bash's messages start with, what it names a `.` file, a trap
//! action and a function's file by, and the line it gives a command
//! (goldens from bash 5.3).
//!
//! `get_name_for_error` prints `BASH_SOURCE[0]` (the `.` file being read,
//! or the file the running function was defined in) and else `$0`, which a
//! `BASH_ARGV0` assignment sets; `getopts` prints `$0`. A function records
//! `$0` as it was when its definition was parsed, `main` at an interactive
//! prompt. A syntax error names what `parse_and_execute` was reading,
//! unless that is the name already: the `.` file, the trap (`trap`,
//! `interrupt trap`, `exit trap`, `debug trap`, `error trap`, `return
//! trap`) or the shell's own input (`-c`, the `$0` it started with). The
//! trap action then ends with the status it found; under `set -e` the
//! shell exits with status 2. An interactive shell prints no line numbers,
//! at its prompt a syntax error is `bash: msg` alone, it names its
//! messages by a `BASH_ARGV0` assignment, and `exit` prints `exit` (or
//! `logout`) as it leaves.
//!
//! The `.` `PATH` search passes over files it may not read and
//! directories, expands a `~` entry outside posix mode and names the file
//! `dir/file` (`./file` for an empty entry); `bash_source_fullpath` gives
//! the full path. A `.` file loses its NUL bytes as `_evalfile` removes
//! them. `export -f` gives the one-line text a child bash numbers an
//! imported function's lines by, from 0. A prefix `name=(…)` is a string,
//! which `local -p` leaves out. `set -o` of no option returns 2. `set -x`
//! of a declaration builtin traces its `name=(…)` assignment on its own
//! line. A command's line is where bash's parser made it, and a command
//! substitution numbers the text it printed for it (a here-document's as
//! written) from that line, then runs its EXIT trap at the end of that
//! text.
//!
//! A function, and a `.` file, run without the ERR and DEBUG traps unless
//! `set -E` or `set -T` passes them on, and get them back as they return;
//! so does an `eval` whose status the shell ignores, for the ERR trap. An
//! interactive function counts its lines from its body line, the line of
//! the last function `{` bash's parser read, which also moves as the
//! shell expands a `$( )`; an asynchronous subshell is not interactive.

use std::sync::{Arc, Mutex};

use bstr::BString;

use crate::{
	bash::{EngineConfig, Origin, Platform, Script, SpawnSpec},
	testkit::{
		FakeHost, Fault, MemFs,
		fault::{Rig, skeleton_init},
		run_script,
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
	/// `bash --norc --noediting -i < script`, with `PS1` and `PS2` empty
	/// (the prompts bash prints all the same and its job control notices
	/// are left out of its stderr).
	Interactive,
	/// The same as a login shell (`-l`, with `--noprofile`).
	Login,
}

/// One script, the files under `/` (its working directory) it reads (a
/// name starting with `+` is an executable file without the `+`, with no
/// `#!`: the system will not run it; one starting with `!` a file no one
/// may read), and bash's stdout, stderr and status.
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

/// The error the system gives for an executable file without `#!`
/// (`ENOEXEC`; Windows `ERROR_BAD_EXE_FORMAT`), which the engine then runs
/// as a script, as the real host's spawn reports it.
const ENOEXEC: i32 = if cfg!(windows) { 193 } else { 8 };

fn run(row: &Row) -> (String, String, i32) {
	run_on(row, Platform::default())
}

/// [`run`] on an engine for `platform`.
fn run_on(row: &Row, platform: Platform) -> (String, String, i32) {
	let fs = MemFs::new();
	for (path, text) in &row.files {
		let (path, mode) = match path.as_bytes().first() {
			Some(b'+') => (&path[1..], 0o755),
			Some(b'!') => (&path[1..], 0),
			_ => (path.as_str(), 0o644),
		};
		fs.add_file(&format!("/{path}"), text, mode);
	}
	let mut host = FakeHost::new().with_fs(fs);
	if row.files.iter().any(|(path, _)| path.starts_with('+')) {
		host = host.with_spawner(Box::new(|_: SpawnSpec<'_>| {
			Err(std::io::Error::from_raw_os_error(ENOEXEC))
		}));
	}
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
		How::Stdin | How::Interactive | How::Login => {
			if !matches!(row.how, How::Stdin) {
				init.interactive = true;
				if matches!(row.how, How::Login) {
					init.options.push(("login_shell".into(), true));
				}
				init
					.env
					.extend([("PS1".into(), "".into()), ("PS2".into(), "".into())]);
			}
			host = host.with_stdin(&source);
			Script { origin: Origin::Stdin, ..Script::command(Vec::new()) }
		},
	};
	let mut rig = Rig::with_config(host, init, EngineConfig { platform, ..EngineConfig::default() });
	let status = rig
		.run_turns(script, Fault::None, TURNS)
		.unwrap_or_else(|why| panic!("{:?} {:?} did not finish: {why:?}", row.how, row.src));
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// The stderr of `how` that a row compares: an interactive shell's without
/// the `exit` or `logout` line bash prints last as the shell leaves, which
/// `an_interactive_shell_prints_exit_as_it_leaves` checks.
fn leaving(how: How, err: &str) -> String {
	let interactive = matches!(how, How::Interactive | How::Login);
	let cut = ["exit\n", "logout\n"]
		.iter()
		.find_map(|word| err.strip_suffix(word).filter(|_| interactive));
	cut.unwrap_or(err).to_owned()
}

/// The rows that do not match bash on an engine for `platform`, one entry
/// each; `whole`: stderr with its last line as the shell leaves
/// ([`leaving`]).
fn mismatches(rows: &[Row], whole: bool, platform: Platform) -> Vec<String> {
	rows
		.iter()
		.filter_map(|row| {
			let (out, err, status) = run_on(row, platform);
			let err_of = |err: &str| {
				if whole {
					err.to_owned()
				} else {
					leaving(row.how, err)
				}
			};
			let got = (out, err_of(&err), status);
			let want = (row.out.clone(), err_of(&row.err), row.status);
			(got != want)
				.then(|| format!("{:?} {:?}\n  want {want:?}\n  got  {got:?}", row.how, row.src))
		})
		.collect()
}

fn check(rows: &[Row]) {
	check_on(rows, Platform::default());
}

/// [`check`] on an engine for `platform`.
fn check_on(rows: &[Row], platform: Platform) {
	let bad = mismatches(rows, false, platform);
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
/// defined, names the file as `.` was given it (`lib`, read from the
/// working directory: `PATH` holds no `lib`), not the path it resolved;
/// after `BASH_ARGV0=foo`, errors name `foo`. Controls: the top level and
/// a function of a `-c` string name `$0`, and a script file names itself.
#[test]
fn errors_name_the_file_being_read_or_bash_argv0() {
	let lib = b"echo $((1/0))\n".as_slice();
	check(&[
		row(
			How::C,
			&[("lib", b"echo $((1/0))\necho next\n".as_slice())],
			". lib; echo st=$?",
			"next\nst=0\n",
			&div("lib", 1),
			0,
		),
		row(
			How::C,
			&[("lib", b"f() {\n  echo $((1/0))\n}\n".as_slice())],
			". lib; f; echo st=$?",
			"",
			&div("lib", 2),
			1,
		),
		row(How::File, &[("lib", lib)], ". lib\necho st=$?\n", "st=1\n", &div("lib", 1), 0),
		row(How::Stdin, &[("lib", lib)], ". lib\necho st=$?\n", "st=1\n", &div("lib", 1), 0),
		row(
			How::C,
			&[("lib", b"g() { break; }; g; echo s\n".as_slice())],
			"for i in 1 2; do . lib; echo i$i; done; echo after:$?",
			"s\ni1\ns\ni2\nafter:0\n",
			&"lib: line 1: break: only meaningful in a `for', `while', or `until' loop\n".repeat(2),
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
/// function and for a name that is no text (`$'\xff'`; those rows send the
/// message away). Controls: `shopt -o` of such a name returns 1.
#[test]
fn set_o_of_an_unknown_name_returns_2() {
	let bad = |cmd: &str| format!("bash: line 1: {cmd}: nosuch: invalid option name\n");
	check(&[
		row(How::C, &[], "set -o nosuch; echo st=$?", "st=2\n", &bad("set"), 0),
		row(How::C, &[], "set +o nosuch; echo st=$?", "st=2\n", &bad("set"), 0),
		row(How::C, &[], "f() { set -o nosuch; }; f; echo st=$?", "st=2\n", &bad("set"), 0),
		row(How::C, &[], "set -o $'\\xff' 2>/dev/null; echo st=$?", "st=2\n", "", 0),
		row(How::C, &[], "set +o $'\\xff' 2>/dev/null; echo st=$?", "st=2\n", "", 0),
		row(How::C, &[], "f() { set -o $'\\xff'; }; f 2>/dev/null; echo st=$?", "st=2\n", "", 0),
		// Controls.
		row(How::C, &[], "shopt -o nosuch; echo st=$?", "st=1\n", &bad("shopt"), 0),
		row(How::C, &[], "shopt -o $'\\xff' 2>/dev/null; echo st=$?", "st=1\n", "", 0),
	]);
}

/// `set -x` of a declaration builtin with a `name=(…)` word: bash makes the
/// compound assignment on its own as it expands the word and traces it
/// then (`name=(…)`, the elements as expanded, each single-quoted, before
/// the prefix assignments), and traces the command with the word cut to
/// its name. Controls: a quoted `'q=(1 2)'` word is a plain argument, and a
/// plain compound assignment shows its elements as written.
#[test]
fn xtrace_of_a_declaration_shows_its_compound_assignment_first() {
	let x = |src: &str| format!("set -x; {src}; set +x");
	let end = "+ set +x\n";
	check(&[
		row(
			How::C,
			&[],
			&x("declare -a a=(x 'y z')"),
			"",
			&format!("+ a=('x' 'y z')\n+ declare -a a\n{end}"),
			0,
		),
		row(
			How::C,
			&[],
			&x("declare a=(1 2) b=3"),
			"",
			&format!("+ a=('1' '2')\n+ declare a b=3\n{end}"),
			0,
		),
		row(
			How::C,
			&[],
			&x("declare -a a+=(x)"),
			"",
			&format!("+ a+=('x')\n+ declare -a a\n{end}"),
			0,
		),
		row(How::C, &[], &x("declare -a a=()"), "", &format!("+ a=()\n+ declare -a a\n{end}"), 0),
		row(
			How::C,
			&[],
			&x("x=1 declare -a a=(1)"),
			"",
			&format!("+ a=('1')\n+ x=1\n+ declare -a a\n{end}"),
			0,
		),
		row(
			How::C,
			&[],
			&x("declare -g -a g=(1) h=(2)"),
			"",
			&format!("+ g=('1')\n+ h=('2')\n+ declare -g -a g h\n{end}"),
			0,
		),
		row(
			How::C,
			&[],
			&x("f() { local -a v=(p q); }; f"),
			"",
			&format!("+ f\n+ v=('p' 'q')\n+ local -a v\n{end}"),
			0,
		),
		row(
			How::C,
			&[],
			&x("typeset -A t=([a]=1)"),
			"",
			&format!("+ t=(['a']='1')\n+ typeset -A t\n{end}"),
			0,
		),
		row(
			How::C,
			&[],
			&format!("LC_ALL=C.UTF-8; {}", x("declare -a a=($'\\xc3\\xa9')")),
			"",
			&format!("+ a=('\u{e9}')\n+ declare -a a\n{end}"),
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			&x("declare -a 'q=(1 2)'"),
			"",
			&format!("+ declare -a 'q=(1 2)'\n{end}"),
			0,
		),
		row(How::C, &[], &x("a=(x 'y z')"), "", &format!("+ a=(x 'y z')\n{end}"), 0),
	]);
}

/// A syntax error in a `.` file names the file as `.` was given it, with no
/// `-c` after it; an interactive shell prints its own name, then the file.
/// Control: one in the `-c` string itself.
#[test]
fn a_syntax_error_in_a_dot_file_names_the_file() {
	let lib = [("lib", b"echo )\n".as_slice())];
	let eof = "lib: line 3: syntax error: unexpected end of file from `if' command on line 2\n";
	check(&[
		row(How::C, &lib, ". lib; echo st=$?", "st=2\n", &paren("lib", 1, "echo )"), 0),
		row(How::File, &lib, ". lib\necho st=$?\n", "st=2\n", &paren("lib", 1, "echo )"), 0),
		row(How::C, &[("lib", b"echo a\nif\n".as_slice())], ". lib; echo st=$?", "a\nst=2\n", eof, 0),
		row(
			How::Interactive,
			&lib,
			". lib\necho st=$?\n",
			"st=2\n",
			&paren("bash: lib", 1, "echo )"),
			0,
		),
		// Control.
		row(How::C, &[], "echo )", "", &paren("bash: -c", 1, "echo )"), 2),
	]);
}

/// Outside a `.` file and a trap action, a syntax error names the shell's
/// own input after the error name, unless the two are the same: `-c` for
/// the `-c` string, else `$0` as the shell started (standard input's
/// `bash`, the script's name, a file without `#!` that the system would
/// not run), which `BASH_ARGV0` does not change. Controls: standard input
/// and the `-c` string under the shell's own `$0`.
#[test]
fn a_syntax_error_names_the_shells_own_input() {
	let child = [("+d/child", b"echo )\n".as_slice())];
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
		row(How::C, &child, "d/child; echo st=$?", "st=2\n", &paren("d/child", 1, "echo )"), 0),
		// Controls.
		row(How::Stdin, &[], "echo )\n", "", &paren("bash", 1, "echo )"), 2),
		row(How::C, &[], "echo )", "", &paren("bash: -c", 1, "echo )"), 2),
	]);
}

/// A syntax error in a trap action names the trap it belongs to, after the
/// error name (`lib: trap:` in a `.` file, `s.sh: trap:` in a script,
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
		row(How::C, &[], &format!("{usr1}; echo after:$?"), "", &err("bash: trap"), 0),
		row(
			How::C,
			&[],
			"trap 'echo )' USR1; echo set:$?; kill -USR1 $$; echo after:$?",
			"",
			&err("bash: trap"),
			0,
		),
		row(How::C, &[], "trap 'echo )' EXIT; echo in", "in\n", &err("bash: exit trap"), 0),
		row(How::C, &[], "trap 'echo )' ERR; false", "", &err("bash: error trap"), 0),
		row(How::C, &[], "trap 'echo )' DEBUG; echo a", "a\n", &err("bash: debug trap"), 0),
		row(How::C, &[], "f() { trap 'echo )' RETURN; }; f", "", &err("bash: return trap"), 0),
		row(How::C, &[], "trap 'echo )' INT; kill -INT $$", "", &err("bash: interrupt trap"), 0),
		row(How::C, &lib, ". lib", "", &err("lib: trap"), 0),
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
			let got = leaving(row.how, &run(row).1);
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
		row(How::C, &lib, &quiet("trap 'echo )' RETURN; . lib; echo st=$?"), "st=0\n", "", 0),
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
		(How::C, &lib, format!("{e}. lib; echo after"), "", 1, 2),
		(How::File, &[], "set -e\necho a\necho )\n".to_owned(), "a\n", 1, 2),
		(How::Stdin, &[], "set -e\necho )\necho after\n".to_owned(), "", 1, 2),
		(How::Stdin, &[], "set -e\na=(1 ; 2)\necho after\n".to_owned(), "", 1, 2),
		// Controls.
		(How::C, &[], format!("{e}if eval 'echo )'; then echo in; fi; echo after"), "after\n", 2, 0),
		(How::C, &lib, format!("{e}if . lib; then echo in; fi; echo after"), "after\n", 2, 0),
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
		row(i, &lib, ". lib\necho st=$?\n", "st=1\n", zero, 0),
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
/// ends with status 2. Control: input that ends between commands ends the
/// shell with the last status, no message.
#[test]
fn interactive_input_that_ends_inside_a_command_reports_it() {
	let i = How::Interactive;
	check(&[
		row(i, &[], "echo 'abc\n", "", "bash: unexpected EOF while looking for matching `''\n", 2),
		row(
			i,
			&[],
			"echo hi\nif true; then\n",
			"hi\n",
			"bash: syntax error: unexpected end of file from `if' command on line 2\n",
			2,
		),
		// Control.
		row(i, &[], "false\n", "", "", 1),
	]);
}

/// `.` of a name without a slash names the file the `PATH` search found as
/// bash's `find_path_file` makes it (`BASH_SOURCE`, error names, the binary
/// file message): `dir/file`, `./file` for an empty entry or an empty
/// `PATH`, one slash after a directory ending in one. Controls: a name with
/// a slash, a name the search does not find (read from the working
/// directory) and a name read with `PATH` unset stay as given. The rows'
/// `PATH` lists are bash's on Linux, so they run on a Linux engine on every
/// host; a Windows engine splits `PATH` on `;` and names the file the same.
#[test]
fn a_dot_file_found_on_path_is_named_as_found() {
	let show = b"echo \"${BASH_SOURCE[0]}\"\n".as_slice();
	let binary = [b"x".as_slice(), &[0; 600], b"\n"].concat();
	let bin = [("d/lib", binary.as_slice())];
	let bin_err = |name: &str| format!("bash: line 1: .: {name}: cannot execute binary file\n");
	let rows = [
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
		row(
			How::C,
			&[("d/lib", show), ("lib", show)],
			". d/lib; PATH=/nonexist; . lib",
			"d/lib\nlib\n",
			"",
			0,
		),
		row(How::C, &[("lib", show)], "unset PATH; . lib", "lib\n", "", 0),
		row(How::C, &bin, ". d/lib; echo st=$?", "st=126\n", &bin_err("d/lib"), 0),
	];
	check_on(&rows, Platform::Linux);
	let windows = [
		row(How::C, &[("d/lib", show)], "PATH='x;d'; . lib", "d/lib\n", "", 0),
		row(How::C, &[("lib", show)], "PATH='x;'; . lib", "./lib\n", "", 0),
	];
	check_on(&windows, Platform::Windows);
}

/// The environment the program `/bin/prog` gets when `src` runs it.
fn program_env(src: &str) -> Vec<(BString, BString)> {
	let env: Arc<Mutex<Vec<(BString, BString)>>> = Arc::default();
	let fs = MemFs::new();
	fs.add_file("/bin/prog", b"", 0o755);
	let seen = Arc::clone(&env);
	let host = FakeHost::new()
		.with_fs(fs)
		.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
			let mut seen = seen.lock().expect("env log");
			seen.extend(
				spec
					.env
					.iter()
					.map(|(name, value)| (name.into(), value.into())),
			);
			Err(std::io::Error::other("spawned"))
		}));
	let mut rig = Rig::new(host, skeleton_init(&[]));
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	env.lock().expect("env log").clone()
}

/// The `BASH_FUNC_` entries of the environment a program gets after `src`.
fn exported(src: &str) -> Vec<(BString, BString)> {
	program_env(&format!("{src}; /bin/prog"))
		.into_iter()
		.filter(|(name, _)| name.starts_with(b"BASH_FUNC_"))
		.collect()
}

/// `export -f` gives bash's one-line text (`named_function_string` without
/// a name or `FUNC_MULTILINE`: `() {  ` then each command on its own line
/// at one space, nested bodies not indented further; a function defined in
/// the body prints as `function g () \n { \n …\n }`, and a here-doc body
/// follows its command's line), the text a child bash reads the function
/// from and numbers its lines by; also for a function named by a reserved
/// word. Control: both environment spellings carry the same text.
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
		(
			"f",
			"f(){ echo hi; if true; then echo a; for i in 1; do case $i in 1) echo x;; esac; done; \
			 fi; g() { :; }; cat <<EOF\ndoc $i\nEOF\n}",
			"() {  echo hi;\n if true; then\n echo a;\n for i in 1;\n do\n case $i in \n 1)\n echo \
			 x\n ;;\n esac;\n done;\n fi;\n function g () \n { \n :\n };\n cat <<EOF\ndoc \
			 $i\nEOF\n\n}",
		),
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

/// bash numbers an imported function's lines as in the text `export -f`
/// gives for it, from 0, whatever the environment's text looks like:
/// `$LINENO`, messages, a RETURN trap and `declare -F` count the lines of
/// the one-line text, also when the text is in that form already. Control:
/// a function the shell defines counts from 1.
#[test]
fn an_imported_function_numbers_its_lines_as_export_f_prints_them() {
	let zero = "environment: line 1: 1/0: division by 0 (error token is \"0\")\n";
	let rows: &[(&str, &str, (&str, &str, i32))] = &[
		("() { echo a; echo $LINENO; }", "f", ("a\n1\n", "", 0)),
		("() { echo a; echo b; echo $LINENO; }", "f", ("a\nb\n2\n", "", 0)),
		("() { echo a; echo $((1/0)); }", "f", ("a\n", zero, 1)),
		("() { if true; then echo $LINENO; fi; echo $LINENO; }", "f", ("1\n3\n", "", 0)),
		(
			"() { echo $LINENO; echo $LINENO\necho $LINENO; echo $LINENO\n}",
			"f",
			("0\n1\n2\n3\n", "", 0),
		),
		("() { echo a && echo $LINENO; echo $LINENO; }", "f", ("a\n0\n1\n", "", 0)),
		("() { (echo $LINENO); echo $LINENO; }", "f", ("0\n1\n", "", 0)),
		("() { trap 'echo t$LINENO' RETURN; echo $LINENO; }", "f", ("1\nt0\n", "", 0)),
		("() {\n\n\necho $LINENO\n}", "f", ("0\n", "", 0)),
		("() { # c\n echo $LINENO\n}", "f", ("0\n", "", 0)),
		("() { echo $LINENO\\\n; echo $LINENO; }", "f", ("0\n1\n", "", 0)),
		("() { while false; do :; done; echo $LINENO; }", "f", ("3\n", "", 0)),
		("() { case x in x) echo $LINENO;; esac; echo $LINENO; }", "f", ("2\n5\n", "", 0)),
		("() { { echo $LINENO; echo $LINENO; }; echo $LINENO; }", "f", ("1\n2\n4\n", "", 0)),
		("() { g() { echo $LINENO; echo $LINENO; }; g; echo $LINENO; }", "f", ("2\n3\n6\n", "", 0)),
		("() { echo $LINENO; echo $LINENO & wait; }", "f", ("0\n1\n", "", 0)),
		("() { [[ -n x ]] && echo $LINENO; (( 1 )) && echo $LINENO; }", "f", ("0\n1\n", "", 0)),
		(
			"() { echo a; echo $LINENO; }",
			"declare -f f; f",
			("f () \n{ \n    echo a;\n    echo $LINENO\n}\na\n1\n", "", 0),
		),
		("() { echo a; echo b; }", "shopt -s extdebug; declare -F f", ("f 0 environment\n", "", 0)),
		("() {  echo $LINENO;\n echo $LINENO\n}", "f", ("0\n1\n", "", 0)),
		// Control.
		("() {  :\n}", "g() { echo L=$LINENO; }; g", ("L=1\n", "", 0)),
	];
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|&(text, src, (out, err, status))| {
			let got = with_imported(text, src);
			let want = (out.to_owned(), err.to_owned(), status);
			(got != want).then(|| format!("{text:?} {src:?}\n  want {want:?}\n  got  {got:?}"))
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// A function records as its file `$0` as it was when its definition was
/// parsed (bash's `make_function_def` runs in the parser): a `BASH_ARGV0`
/// assignment changes what the functions of later parsed text record, in
/// the next line of a `-c` string, an `eval`, a trap action or a command
/// substitution's text, and no function of the text parsed with it.
/// Controls: a function on the same parsed line, in a compound command, an
/// `eval` or a trap action that made the assignment itself, in a subshell
/// (also one that assigns again), a pipeline, a function, a background job
/// or read from standard input keeps the old `$0`, and a later assignment
/// changes no recorded file.
#[test]
fn a_function_records_dollar0_as_it_was_parsed() {
	check(&[
		row(How::C, &[], "BASH_ARGV0=new\nf() { echo $((1/0)); }; f", "", &div("new", 2), 1),
		row(How::C, &[], "BASH_ARGV0=new; eval 'f() { echo $((1/0)); }'; f", "", &div("new", 1), 1),
		row(
			How::C,
			&[],
			"shopt -s extdebug; BASH_ARGV0=new; f() { :; }; declare -F f",
			"f 1 bash\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new; trap 'f() { echo $((1/0)); }; f' USR1; kill -USR1 $$",
			"",
			&div("new", 1),
			0,
		),
		row(
			How::C,
			&[],
			"x=$(BASH_ARGV0=new; f() { echo $((1/0)); }; f); echo st=$?",
			"st=1\n",
			&div("bash", 3),
			0,
		),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new; x=$(f() { echo $((1/0)); }; f); echo st=$?",
			"st=1\n",
			&div("new", 3),
			0,
		),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new\n(f() { echo $((1/0)); }; f); echo st=$?",
			"st=1\n",
			&div("new", 2),
			0,
		),
		// Controls.
		row(How::C, &[], "BASH_ARGV0=new; f() { echo $((1/0)); }; f", "", &div("bash", 1), 1),
		row(How::C, &[], "{ BASH_ARGV0=new; f() { echo $((1/0)); }; }; f", "", &div("bash", 1), 1),
		row(
			How::C,
			&[],
			"if true; then BASH_ARGV0=new\nf() { echo $((1/0)); }; fi; f",
			"",
			&div("bash", 2),
			1,
		),
		row(How::C, &[], "eval 'BASH_ARGV0=new; f() { echo $((1/0)); }'; f", "", &div("bash", 1), 1),
		row(
			How::C,
			&[],
			"(BASH_ARGV0=new; f() { echo $((1/0)); }; f); echo st=$?",
			"st=1\n",
			&div("bash", 1),
			0,
		),
		row(How::Stdin, &[], "BASH_ARGV0=new; f() { echo $((1/0)); }; f\n", "", &div("bash", 1), 1),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new; eval ':'; f() { echo $((1/0)); }; f",
			"",
			&div("bash", 1),
			1,
		),
		row(
			How::C,
			&[],
			"f() { BASH_ARGV0=new; g() { echo $((1/0)); }; }; f; g",
			"",
			&div("bash", 1),
			1,
		),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new; f() { echo $((1/0)); }; BASH_ARGV0=next\nf",
			"",
			&div("bash", 1),
			1,
		),
		row(
			How::C,
			&[],
			"trap 'BASH_ARGV0=new; f() { echo $((1/0)); }' USR1; kill -USR1 $$; f",
			"",
			&div("bash", 1),
			1,
		),
		row(How::C, &[], "BASH_ARGV0=new; f() { echo $((1/0)); }; f & wait", "", &div("bash", 1), 0),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new; (f() { echo $((1/0)); }; f); echo st=$?",
			"st=1\n",
			&div("bash", 1),
			0,
		),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new; (BASH_ARGV0=next; f() { echo $((1/0)); }; f); echo st=$?",
			"st=1\n",
			&div("bash", 1),
			0,
		),
		row(
			How::C,
			&[],
			"BASH_ARGV0=new; { f() { echo $((1/0)); }; f; } | :; echo st=$?",
			"st=0\n",
			&div("bash", 1),
			0,
		),
	]);
}

/// An assignment `name=(…)` before a command that is more than assignments
/// assigns a string (bash's `assign_in_env` takes the word's value): the
/// command, `declare -p`, a function, another builtin, a program's
/// environment and the trace see `(…)` with its words expanded as one
/// value (`~` after `:` only), `+=` appends to the old value and `declare
/// -i` adds. Controls: after the command the name is gone, and a plain or
/// assignment-only `name=(…)` still makes an array.
#[test]
fn a_prefix_compound_assignment_is_a_string() {
	check(&[
		row(How::C, &[], "a=(x 'y z') declare -p a", "declare -x a=\"(x y z)\"\n", "", 0),
		row(How::C, &[], "f() { declare -p a; }; a=(x y) f", "declare -x a=\"(x y)\"\n", "", 0),
		row(How::C, &[], "a=(1) eval 'echo \"$a\"'", "(1)\n", "", 0),
		row(How::C, &[], "a=(x y) command declare -p a", "declare -x a=\"(x y)\"\n", "", 0),
		row(How::C, &[], "set -x; a=(x 'y z') :; set +x", "", "+ a='(x y z)'\n+ :\n+ set +x\n", 0),
		row(
			How::C,
			&[],
			"set -x; f() { :; }; a=(1) f; set +x",
			"",
			"+ a='(1)'\n+ f\n+ :\n+ set +x\n",
			0,
		),
		row(How::C, &[], "a=x; a+=(1) declare -p a", "declare -x a=\"x(1)\"\n", "", 0),
		row(
			How::C,
			&[],
			"HOME=/h; a=(~ x:~/p y:~) declare -p a",
			"declare -x a=\"(~ x:/h/p y:~)\"\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x='p q'; a=($x * \"$x\") declare -p a",
			"declare -x a=\"(p q * p q)\"\n",
			"",
			0,
		),
		row(How::C, &[], "a=x; set -x; a+=3 :; set +x", "", "+ a=x3\n+ :\n+ set +x\n", 0),
		row(How::C, &[], "a=([k]=v [j]+=w) declare -p a", "declare -x a=\"([k]=v [j]+=w)\"\n", "", 0),
		row(
			How::C,
			&[],
			"a=(1 2); a+=(3) declare -p a; declare -p a",
			"declare -x a=\"1(3)\"\ndeclare -a a=([0]=\"1\" [1]=\"2\")\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -o posix; a=(1) export b=2; declare -p a",
			"declare -x a=\"(1)\"\n",
			"",
			0,
		),
		row(How::C, &[], "a=() declare -p a", "declare -x a=\"()\"\n", "", 0),
		row(
			How::C,
			&[],
			"set -- 1 2; a=(\"$@\" $*) declare -p a",
			"declare -x a=\"(1 2 1 2)\"\n",
			"",
			0,
		),
		row(How::C, &[], "a=($(echo 'p  q')) declare -p a", "declare -x a=\"(p  q)\"\n", "", 0),
		row(How::C, &[], "declare -i n=2; set -x; n+=3 :; set +x", "", "+ n=5\n+ :\n+ set +x\n", 0),
		// Controls.
		row(How::C, &[], "a=(1) :; declare -p a", "", "bash: line 1: declare: a: not found\n", 1),
		row(How::C, &[], "a=(1); declare -p a", "declare -a a=([0]=\"1\")\n", "", 0),
		row(How::C, &[], "e=; a=(1) $e; declare -p a", "declare -a a=([0]=\"1\")\n", "", 0),
		row(How::C, &[], "set -x; e=; a+=(1) $e; set +x", "", "+ e=\n+ a+=(1)\n+ set +x\n", 0),
	]);
	// A program's environment gets the string.
	let value = |src: &str| {
		program_env(src)
			.into_iter()
			.find(|(name, _)| name.as_slice() == b"b")
			.map(|(_, v)| v)
	};
	assert_eq!(value("b=(1) /bin/prog"), Some(BString::from("(1)")));
	assert_eq!(value("b=(x 'y z') /bin/prog"), Some(BString::from("(x y z)")));
	// Control: an array is not exported.
	assert_eq!(value("b=(1); /bin/prog"), None);
}

/// `local -p NAME` and the listing of `local` and `local -p` show only the
/// variables local to the running function (bash's
/// `show_localname_attributes`: `att_local` at this function's level): the
/// variable of a prefix assignment (`a=1 f`, `a=1 local -p a`) is not one,
/// also after the function assigns it, so `local -p a` reports `a: not
/// found` with status 1. Controls: a `local a` is shown, `declare -p` shows
/// the prefix assignment's variable, and a name local to no function is
/// not found either.
#[test]
fn local_p_leaves_out_a_prefix_assignment() {
	let none = |name: &str| format!("bash: line 1: local: {name}: not found\n");
	check(&[
		row(How::C, &[], "f() { local -p a; }; a=1 f", "", &none("a"), 1),
		row(How::C, &[], "f() { local -p a; }; a=(1) f", "", &none("a"), 1),
		row(How::C, &[], "f() { local -p a; echo st=$?; }; a=1 f", "st=1\n", &none("a"), 0),
		row(How::C, &[], "f() { local -p; echo st=$?; }; a=1 f", "st=0\n", "", 0),
		row(How::C, &[], "f() { local; echo st=$?; }; a=1 f", "st=0\n", "", 0),
		row(How::C, &[], "f() { local b=1; local -p; }; a=1 f", "declare -- b=\"1\"\n", "", 0),
		row(
			How::C,
			&[],
			"f() { local -p a b; echo st=$?; }; a=1 f",
			"st=1\n",
			&format!("{}{}", none("a"), none("b")),
			0,
		),
		row(How::C, &[], "f() { a=3; local -p a; echo st=$?; }; a=1 f", "st=1\n", &none("a"), 0),
		row(How::C, &[], "f() { local a; a=1 local -p a; echo st=$?; }; f", "st=1\n", &none("a"), 0),
		row(
			How::C,
			&[],
			"f() { declare -p a; local -p a; echo st=$?; }; a=1 f",
			"declare -x a=\"1\"\nst=1\n",
			&none("a"),
			0,
		),
		// Controls.
		row(How::C, &[], "f() { local a=2; local -p a; }; a=1 f", "declare -x a=\"2\"\n", "", 0),
		row(How::C, &[], "f() { declare -p a; }; a=1 f", "declare -x a=\"1\"\n", "", 0),
		row(How::C, &[], "f() { local -p a; echo st=$?; }; a=1; f", "st=1\n", &none("a"), 0),
		row(
			How::C,
			&[],
			"f() { g; }; g() { local -p a; echo st=$?; }; a=1 f",
			"st=1\n",
			&none("a"),
			0,
		),
		row(
			How::C,
			&[],
			"f() { local -n r=a; local -p r; echo st=$?; }; a=1 f",
			"declare -n r=\"a\"\nst=0\n",
			"",
			0,
		),
	]);
}

/// bash's `_evalfile` removes each NUL byte of a `.` file and does not look
/// at the byte after it, so of two NULs in a row one stays, and the text
/// ends at the first NUL left: 512 NULs in a row are 256 removals, and the
/// text before them runs. Controls: single NULs go, 256 removals still run
/// the text, and 257 make it a binary file (status 126).
#[test]
fn a_dot_file_loses_its_nul_bytes_as_bash_reads_it() {
	let lib = |text: &[u8]| vec![("lib".to_owned(), text.to_vec())];
	let nuls = |head: &[u8], n: usize, pair: bool| {
		let one: &[u8] = if pair { b"\0x" } else { b"\0" };
		[head, &one.repeat(n), b"\n"].concat()
	};
	let binary = "bash: line 1: .: lib: cannot execute binary file\n";
	let x = "x() { echo ran-x; }; . lib; echo st=$?";
	let wide = format!("a{}\nst=0\n", "x".repeat(256));
	let rows = [
		(lib(b"echo a\0\0\necho b\n"), ". lib; echo st=$?", "a\nst=0\n", ""),
		(lib(b"echo a\0\0\0b\necho c\n"), ". lib; echo st=$?", "a\nst=0\n", ""),
		(lib(&nuls(b"x", 512, false)), x, "ran-x\nst=0\n", ""),
		// Controls.
		(lib(b"echo a\0\necho b\n"), ". lib; echo st=$?", "a\nb\nst=0\n", ""),
		(lib(b"echo a\0x\0y\n"), ". lib; echo st=$?", "axy\nst=0\n", ""),
		(lib(b"\0echo a\n"), ". lib; echo st=$?", "a\nst=0\n", ""),
		(lib(&nuls(b"echo a", 256, true)), ". lib; echo st=$?", wide.as_str(), ""),
		(lib(&nuls(b"echo a", 257, true)), ". lib; echo st=$?", "st=126\n", binary),
		(lib(&nuls(b"x", 513, false)), x, "st=126\n", binary),
	];
	let rows: Vec<Row> = rows
		.into_iter()
		.map(|(files, src, out, err)| Row {
			how: How::C,
			files,
			src: src.to_owned(),
			out: out.to_owned(),
			err: err.to_owned(),
			status: 0,
		})
		.collect();
	check(&rows);
}

/// bash parses a command substitution again when it runs, from the text it
/// printed for it (one command to a line, a function's braces on lines of
/// their own), and numbers those lines from the line of the command the
/// substitution is in: a function defined there numbers its lines so
/// (`$LINENO`, messages), also in posix mode. Controls: text whose own
/// lines give the same numbers, and a function defined outside.
#[test]
fn a_function_defined_in_a_command_substitution_numbers_its_printed_text() {
	check(&[
		row(How::C, &[], "x=$(f() { echo $LINENO; }; f); echo $x", "3\n", "", 0),
		row(How::C, &[], "x=$(f() { echo $((1/0)); }; f); echo st=$?", "st=1\n", &div("bash", 3), 0),
		row(
			How::C,
			&[],
			"x=$(f() { echo $LINENO; }; g() { echo $LINENO; }; f; g); echo $x",
			"3 6\n",
			"",
			0,
		),
		row(How::C, &[], "echo $(f() { echo $LINENO; }\nf)", "3\n", "", 0),
		row(How::C, &[], "echo x \\\n$(f() { echo $LINENO; }; f)", "x 3\n", "", 0),
		row(How::C, &[], "set -o posix; x=$(f() { echo $LINENO; }; f); echo $x", "3\n", "", 0),
		// Controls.
		row(How::C, &[], "x=$(\nf() { echo $LINENO; }; f); echo $x", "4\n", "", 0),
		row(How::C, &[], "x=$(f() {\necho $LINENO\n}; f); echo $x", "5\n", "", 0),
		row(How::C, &[], "x=$(echo a\nf() { echo $LINENO; }; f); echo $x", "a 5\n", "", 0),
		row(How::C, &[], "x=$(f() { echo ${BASH_LINENO[0]} $LINENO; }\nf); echo $x", "6 4\n", "", 0),
		row(
			How::C,
			&[],
			"x=$(shopt -s extdebug; f() { :; }; declare -F f); echo $x",
			"f 1 bash\n",
			"",
			0,
		),
		row(How::C, &[], "f() { echo $((1/0)); }; x=$(f); echo st=$?", "st=1\n", &div("bash", 1), 0),
	]);
}

/// `$LINENO` in a command substitution counts the lines of the text bash
/// printed for it (no blank or comment lines, `&&`, `|` and `;` lists on
/// one line, compound commands over several), from the line of the command
/// it is in, in the shell's input, a script and a `-c` string; a
/// substitution inside it does the same from its line. Controls: text whose
/// own lines give the same numbers, `` ` ` `` and `${ }`, which bash does
/// not parse again, and an alias expanded once in posix mode and out of it.
#[test]
fn lineno_in_a_command_substitution_counts_its_printed_text() {
	check(&[
		row(How::C, &[], "echo $(\necho a\necho $LINENO)", "a 2\n", "", 0),
		row(How::C, &[], "echo $(echo a\n\n\necho $LINENO)", "a 2\n", "", 0),
		row(How::C, &[], "echo $(\n# comment\necho $LINENO\n)", "1\n", "", 0),
		row(How::C, &[], "echo $(\necho $LINENO)", "1\n", "", 0),
		row(How::C, &[], "echo $(if true; then\necho $LINENO\nfi)", "2\n", "", 0),
		row(How::C, &[], "echo $(for i in 1; do echo $LINENO; done)", "3\n", "", 0),
		row(How::C, &[], "echo $(case x in\nx) echo $LINENO;;\nesac)", "2\n", "", 0),
		row(How::C, &[], "echo $(while false; do :; done\necho $LINENO)", "4\n", "", 0),
		row(How::C, &[], "echo $({ echo a\necho $LINENO; })", "a 2\n", "", 0),
		row(How::C, &[], "echo $(echo a &&\necho $LINENO)", "a 1\n", "", 0),
		row(How::C, &[], "echo $(echo a;\necho $LINENO)", "a 1\n", "", 0),
		row(How::C, &[], "echo $(echo a\\\nb $LINENO)", "ab 1\n", "", 0),
		row(How::C, &[], "echo $(echo 'a\nb'\necho $LINENO)", "a b 3\n", "", 0),
		row(How::C, &[], "echo \"$(echo $LINENO\necho $LINENO)\"", "1\n2\n", "", 0),
		row(How::C, &[], "echo $(\n\necho $((1/0)))", "\n", &div("bash", 1), 0),
		row(How::C, &[], "echo $(echo $(echo a\necho $LINENO)\necho $LINENO)", "a 2 3\n", "", 0),
		row(How::C, &[], "echo $(eval 'echo $LINENO\necho $LINENO')", "1 2\n", "", 0),
		row(How::C, &[], "echo $(echo a) $(echo b\necho $LINENO)", "a b 2\n", "", 0),
		row(How::C, &[], "echo $(echo a\n) $(echo $LINENO\necho $LINENO)", "a 1 2\n", "", 0),
		row(How::C, &[], "echo $(echo $LINENO) $(\necho $LINENO)", "1 1\n", "", 0),
		row(How::C, &[], "echo x \\\n$(echo $LINENO)", "x 1\n", "", 0),
		row(How::C, &[], "echo x\\\n$(echo $LINENO)", "x1\n", "", 0),
		row(How::C, &[], "echo x \\\n\\\n$(echo $LINENO) \\\ny", "x 1 y\n", "", 0),
		row(How::C, &[], "echo x \\\n$(echo $LINENO) $LINENO", "x 1 1\n", "", 0),
		row(How::C, &[], "echo x \\\n$(echo a\necho $LINENO)", "x a 2\n", "", 0),
		row(How::C, &[], "echo $(echo $LINENO\n) \\\n$(echo $LINENO)", "1 1\n", "", 0),
		row(How::C, &[], "if true; then echo x \\\n$(echo $LINENO); fi", "x 1\n", "", 0),
		row(How::C, &[], "for i in 1; do\necho x \\\n$(echo $LINENO)\ndone", "x 2\n", "", 0),
		row(How::C, &[], "echo x \\\n$(echo $LINENO) && echo $(echo $LINENO)", "x 1\n2\n", "", 0),
		row(
			How::C,
			&[],
			"echo x \\\n$(echo $LINENO)\necho y \\\n$(echo $LINENO)",
			"x 1\ny 3\n",
			"",
			0,
		),
		row(How::C, &[], "case $(echo $LINENO) in\n*) echo \\\n$(echo $LINENO);; esac", "2\n", "", 0),
		row(
			How::File,
			&[],
			"echo x \\\n$(echo $LINENO)\necho $(\necho a\necho $LINENO)\n",
			"x 1\na 4\n",
			"",
			0,
		),
		row(
			How::Stdin,
			&[],
			"echo x \\\n$(echo $LINENO)\necho $(\necho a\necho $LINENO)\n",
			"x 1\na 4\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"shopt -s expand_aliases; alias e='echo x'\necho $(e\necho $LINENO)",
			"x 3\n",
			"",
			0,
		),
		// Controls.
		row(How::C, &[], "echo $(echo $LINENO)", "1\n", "", 0),
		row(How::C, &[], "echo $(echo a; echo $LINENO)", "a 1\n", "", 0),
		row(How::C, &[], ":\n:\necho $(echo $LINENO)", "3\n", "", 0),
		row(How::C, &[], "echo $(echo a\n)$LINENO", "a1\n", "", 0),
		row(How::C, &[], "x=$(\necho $LINENO); echo $x", "2\n", "", 0),
		row(How::C, &[], "x=a\\\n$(echo $LINENO); echo $x", "a2\n", "", 0),
		row(How::C, &[], "f() {\necho x \\\n$(echo $LINENO)\n}\nf", "x 2\n", "", 0),
		row(How::C, &[], "g() {\necho $(echo a\necho $LINENO)\n}\ng", "a 3\n", "", 0),
		row(How::C, &[], "eval 'echo x \\\n$(echo $LINENO)'", "x 1\n", "", 0),
		row(How::C, &[], "echo `echo a\necho $LINENO`", "a 2\n", "", 0),
		row(How::C, &[], "echo ${ echo a\necho $LINENO; }", "a 2\n", "", 0),
		row(How::C, &[], "set -o posix; echo $(\necho a\necho $LINENO)", "a 2\n", "", 0),
		row(
			How::C,
			&[],
			"set -o posix; shopt -s expand_aliases; e() { echo \"$@\"; }; alias e='e x'\necho $(e)",
			"x\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -o posix; shopt -s expand_aliases; e() { echo \"$@\"; }; alias e='e x'\necho \
			 $(e\necho $LINENO)",
			"x 3\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"shopt -s expand_aliases; e() { echo \"$@\"; }; alias e='e x'\necho $(e)",
			"x\n",
			"",
			0,
		),
	]);
}

/// bash's line for a command (`$LINENO`, messages, `BASH_LINENO`, the
/// DEBUG trap and the line a command substitution counts from) is where
/// its lexer was when the parser made it: for a simple command once its
/// first word, assignment or redirection is read, with the `\`-newlines
/// right after it (`Simple->line`); for `(( ))` at its end; for `[[ ]]`
/// once its last operand is read, or the token after a lone word and after
/// an `&&` or `||` list. Controls: a `\`-newline after a blank, `for`,
/// `case` and a second line that is the command's own.
#[test]
fn a_commands_line_is_where_bash_read_its_first_word() {
	let err = |n: u32, status: i32| row(How::C, &[], "", "", &format!("{n}\n"), status);
	let cond = |src: &str, n: u32, status: i32| Row { src: src.to_owned(), ..err(n, status) };
	let echo2 = "bash: line 2: echo2: command not found\n";
	check(&[
		row(How::C, &[], "echo\\\n$LINENO", "", echo2, 127),
		row(How::C, &[], "echo\\\n$(echo $LINENO)", "", echo2, 127),
		row(How::C, &[], "x=1\\\n echo $LINENO", "2\n", "", 0),
		row(How::C, &[], "f() { echo ${BASH_LINENO[0]}; }\nx=1\\\n f", "3\n", "", 0),
		row(How::C, &[], "x=$(\n:)$LINENO; echo $x", "2\n", "", 0),
		row(How::C, &[], "x=$(\n:) y=$LINENO; echo $y", "2\n", "", 0),
		row(How::C, &[], "x=$(\n:) echo $LINENO", "2\n", "", 0),
		row(How::C, &[], "x=$(\n:) \\\n\\\n echo $LINENO", "2\n", "", 0),
		row(How::C, &[], "x=$(\n:) \\\ny=$(echo $LINENO); echo $y", "2\n", "", 0),
		row(How::C, &[], "f() { x=$(\n:)$LINENO; echo $x; }; f", "2\n", "", 0),
		row(How::C, &[], "$(\necho echo) $LINENO $(echo $LINENO)", "2 2\n", "", 0),
		row(How::C, &[], ">/dev/null $(\necho echo) $(echo $LINENO >&2)", "", "1\n", 0),
		row(How::C, &[], "declare x=$(\n:) y=$(echo $LINENO); echo $y", "1\n", "", 0),
		row(How::C, &[], "echo \"a\nb\" $(echo $LINENO) $LINENO", "a\nb 1 1\n", "", 0),
		row(How::C, &[], "echo a$(\n:)b $(echo $LINENO)", "ab 1\n", "", 0),
		row(
			How::C,
			&[],
			"'ec\nho' $(echo $LINENO)",
			"",
			"bash: line 2: $'ec\\nho': command not found\n",
			127,
		),
		row(How::C, &[], "f() { echo ${BASH_LINENO[0]}; }\nx=$(\n:) f", "3\n", "", 0),
		row(How::C, &[], "x=$(\n:) $((1/0))", "", &div("bash", 2), 1),
		row(How::C, &[], "$((1/0))\\\n", "", &div("bash", 2), 1),
		row(How::C, &[], "trap 'echo D $LINENO' DEBUG\nx=$(\n:) :", "D 3\n", "", 0),
		cond("(( $(echo $LINENO >&2) 1\n ))", 2, 0),
		cond("(( $(echo $LINENO >&2) \\\n+ 1 ))", 2, 0),
		cond("[[ $(echo $LINENO >&2) \\\n== x ]]", 2, 1),
		cond("[[ x \\\n== $(echo $LINENO >&2) ]]", 2, 1),
		cond("[[ -n $(echo $LINENO >&2)\\\n ]]", 2, 1),
		cond("[[ ( $(echo $LINENO >&2) == a )\\\n]]", 2, 1),
		cond("[[ $(echo $LINENO >&2) \\\n]]", 2, 1),
		cond("[[ $(echo $LINENO >&2) ]]\\\n", 2, 1),
		cond("[[ $(echo $LINENO >&2) == a && b == c\n]]", 2, 1),
		cond("[[ $(echo $LINENO >&2) == a ||\n b == c ]]", 2, 1),
		cond("[[ $(echo $LINENO >&2) == a && ( b == c\n) ]]", 2, 1),
		cond("[[ $(echo $LINENO >&2) == a && # c\n b == c ]]", 2, 1),
		cond("[[ a == b || $(echo $LINENO >&2) == c ]]\\\n", 2, 1),
		// Controls.
		row(How::C, &[], "echo \\\n$LINENO", "1\n", "", 0),
		row(How::C, &[], "x=1 \\\n echo $LINENO", "1\n", "", 0),
		row(How::C, &[], "x=1 \\\ny=$LINENO; echo $y", "1\n", "", 0),
		row(How::C, &[], "2>/dev/null\\\n echo $(echo $LINENO)", "2\n", "", 0),
		row(How::C, &[], "echo $(\n:)$LINENO", "1\n", "", 0),
		row(How::C, &[], "x=$(\n:) y=$(echo $LINENO); echo $y", "2\n", "", 0),
		row(How::C, &[], "x=(\n$(echo $LINENO)); echo ${x[@]}", "2\n", "", 0),
		row(How::C, &[], "echo $((\n1))$LINENO", "11\n", "", 0),
		row(How::C, &[], "for i in $(echo $LINENO)\ndo echo $i; done", "1\n", "", 0),
		row(How::C, &[], "for i in 1\ndo echo $(echo $LINENO); done", "2\n", "", 0),
		row(How::C, &[], "case $(echo $LINENO >&2) in\n*) :;; esac", "", "1\n", 0),
		row(How::C, &[], "(( $LINENO \\\n)) && echo $LINENO", "2\n", "", 0),
		cond("(( $(echo $LINENO >&2) ))\\\n", 1, 1),
		cond("[[ $(echo $LINENO >&2) == a\n]]", 1, 1),
		cond("[[ ( $(echo $LINENO >&2) == a )\n]]", 1, 1),
		cond("[[ ( $(echo $LINENO >&2) == a ) \\\n]]", 1, 1),
		cond("[[ -n $(echo $LINENO >&2) \\\n]]", 1, 1),
		cond("[[ ! $(echo $LINENO >&2) == a \\\n]]", 1, 0),
		cond("[[ $(echo $LINENO >&2) == a ]]\\\n", 1, 1),
		cond("[[ $(echo $LINENO >&2) ]] \\\n", 1, 1),
	]);
}

/// A command substitution's child runs its EXIT trap when the text bash
/// parsed again ends, with the status of its last command, which the
/// substitution keeps. Controls: a one-line text and an `exit` run it
/// too, and a `command_not_found_handle` child ends without it.
#[test]
fn a_command_substitution_runs_its_exit_trap_at_the_end_of_its_text() {
	check(&[
		row(How::C, &[], "echo $(trap 'echo T' EXIT\n:)", "T\n", "", 0),
		row(How::C, &[], "echo $(trap 'echo $LINENO' EXIT\necho a)", "a 1\n", "", 0),
		row(How::C, &[], "echo $(\n: ) $(trap 'echo T $LINENO' EXIT\n:)", "T 1\n", "", 0),
		row(How::C, &[], "x=$(trap 'echo T $?' EXIT\nfalse); echo \"[$x]\"", "[T 1]\n", "", 0),
		row(
			How::C,
			&[],
			"x=$(trap 'echo T $?' EXIT\nfalse; (exit 4)); echo \"[$x] $?\"",
			"[T 4] 4\n",
			"",
			0,
		),
		row(How::C, &[], "x=$(trap 'echo T' EXIT\n: | :); echo \"[$x]\"", "[T]\n", "", 0),
		row(
			How::C,
			&[],
			"echo $(trap 'echo T' EXIT\nbreak)",
			"T\n",
			"bash: line 2: break: only meaningful in a `for', `while', or `until' loop\n",
			0,
		),
		// Controls.
		row(How::C, &[], "echo $(trap 'echo T' EXIT; echo a)", "a T\n", "", 0),
		row(How::C, &[], "echo $(trap 'echo T' EXIT\nexit 3); echo $?", "T\n0\n", "", 0),
		row(
			How::C,
			&[],
			"command_not_found_handle() { trap 'echo T' EXIT; echo H; }; nosuch; echo $?",
			"H\n0\n",
			"",
			0,
		),
	]);
}

/// The `.` `PATH` search (bash's `find_in_path_element`) passes over a file
/// it may not read and a directory, takes another file it can read, such
/// as `/dev/null`, and outside posix mode expands a `~` at the start of an
/// entry (`~`, `~/dir`, `~+`, `~-`, `~N`), naming the file by the expanded
/// entry; in posix mode a name it does not find is an error. Controls: a posix
/// mode `~` stays, a `~user` no user database knows stays, and a directory of
/// the name leaves the working directory's file to read. The rows run on a
/// Linux engine on every host: their `PATH` lists split on `:`.
#[test]
fn the_dot_path_search_takes_readable_files_and_expands_tildes() {
	let show = b"printf \"[%s]\\n\" \"${BASH_SOURCE[@]}\"\n".as_slice();
	let home = "HOME=${PWD%/}/h; ";
	let missing = "bash: line 1: .: lib: file not found\n";
	let cwd = ("lib", b"echo cwd\n".as_slice());
	let rows = [
		row(
			How::C,
			&[("!d/lib", b"echo x\n"), ("e/lib", show)],
			"PATH=d:e; . lib; echo st=$?",
			"[e/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("!d/lib", b"echo x\n"), ("e/lib", show)],
			"source -p d:e lib; echo st=$?",
			"[e/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("!d/lib", b"echo x\n")],
			"PATH=d; . lib; echo st=$?",
			"st=1\n",
			"bash: line 1: lib: No such file or directory\n",
			0,
		),
		row(
			How::C,
			&[("!d/lib", b"echo x\n"), cwd],
			"PATH=d; . lib; echo st=$?",
			"cwd\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("!d/lib", b"echo x\n")],
			"PATH=d:e; set -o posix; . lib; echo st=$?",
			"",
			missing,
			1,
		),
		row(
			How::C,
			&[("d/lib/x", b""), ("e/lib", show)],
			"PATH=d:e; . lib; echo st=$?",
			"[e/lib]\nst=0\n",
			"",
			0,
		),
		row(How::C, &[], "PATH=/dev; . null; echo st=$?", "st=0\n", "", 0),
		row(
			How::C,
			&[("h/d/lib", show)],
			&format!("{home}PATH='~/d'; . lib; echo st=$?"),
			"[/h/d/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("h/lib", show)],
			&format!("{home}PATH='~'; . lib; echo st=$?"),
			"[/h/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("h/d/lib", show)],
			&format!("{home}PATH='x:~/d'; . lib; echo st=$?"),
			"[/h/d/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("h/d/lib", show)],
			&format!("{home}source -p '~/d' lib; echo st=$?"),
			"[/h/d/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("d/lib", show)],
			"cd d; PATH='~+'; . lib; echo st=$?",
			"[/d/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("d/lib", show)],
			"OLDPWD=${PWD%/}/d; PATH='~-'; . lib; echo st=$?",
			"[/d/lib]\nst=0\n",
			"",
			0,
		),
		row(
			How::C,
			&[("d/lib", show)],
			"pushd d >/dev/null; pushd .. >/dev/null; PATH='~1'; . lib; echo st=$?",
			"[/d/lib]\nst=0\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[("h/d/lib", show)],
			&format!("{home}set -o posix; PATH='~/d'; . lib; echo st=$?"),
			"",
			missing,
			1,
		),
		row(
			How::C,
			&[("lib", show)],
			"PATH='~nosuchuser/d'; . lib; echo st=$?",
			"[lib]\nst=0\n",
			"",
			0,
		),
		row(How::C, &[("d/lib/x", b""), cwd], "PATH=d; . lib; echo st=$?", "cwd\nst=0\n", "", 0),
	];
	check_on(&rows, Platform::Linux);
}

/// Under `shopt -s bash_source_fullpath` (bash 5.3) `BASH_SOURCE`, and so
/// error names, `caller` and `declare -F`, holds the physical full path of
/// a `.` file and of the file a function was defined in, where it resolves
/// (`sh_realpath`); a syntax error's parser name and `BASH_ARGV` keep the
/// name as read. Controls: the option starts off, a `-c` function's `$0`
/// that names no file stays, and without the option the name stays.
#[test]
fn bash_source_fullpath_gives_the_full_path() {
	let show = b"printf \"[%s]\\n\" \"${BASH_SOURCE[@]}\"\n".as_slice();
	let lib = [("lib", show)];
	let dlib = [("d/lib", show)];
	let def = b"f() { printf \"[%s]\\n\" \"${BASH_SOURCE[@]}\"; }\n".as_slice();
	let on = "shopt -s bash_source_fullpath; ";
	let fun = "f() { printf \"[%s]\\n\" \"${BASH_SOURCE[@]}\"; }; f";
	check(&[
		row(How::C, &lib, &format!("{on}. lib"), "[/lib]\n", "", 0),
		row(How::C, &dlib, &format!("{on}. d/lib"), "[/d/lib]\n", "", 0),
		row(How::C, &dlib, &format!("{on}cd d; . lib"), "[/d/lib]\n", "", 0),
		row(How::C, &dlib, &format!("{on}PATH=d; . lib"), "[/d/lib]\n", "", 0),
		row(How::C, &[("lib", def), ("d/x", b"")], &format!("{on}. lib; cd d; f"), "[/lib]\n", "", 0),
		row(How::C, &[("lib", def)], ". lib; shopt -s bash_source_fullpath; f", "[/lib]\n", "", 0),
		row(How::C, &[("bash", b"")], &format!("{on}{fun}"), "[/bash]\n", "", 0),
		row(How::C, &[("lib", b"echo $((1/0))\n")], &format!("{on}. lib"), "", &div("/lib", 1), 1),
		row(
			How::C,
			&[("lib", b"caller 0; f() { caller 0; }; f\n")],
			&format!("{on}. lib"),
			"1 source /lib\n",
			"",
			0,
		),
		row(
			How::C,
			&[("lib", b"shopt -s extdebug; f() { :; }; declare -F f\n")],
			&format!("{on}. lib"),
			"f 1 /lib\n",
			"",
			0,
		),
		row(
			How::C,
			&[("d/lib", b"echo )\n")],
			&format!("{on}PATH=d; . lib"),
			"",
			&paren("/d/lib: d/lib", 1, "echo )"),
			2,
		),
		// Controls.
		row(
			How::C,
			&[],
			"shopt bash_source_fullpath; shopt -p bash_source_fullpath",
			"bash_source_fullpath\toff\nshopt -u bash_source_fullpath\n",
			"",
			1,
		),
		row(How::C, &[], &format!("{on}{fun}"), "[bash]\n", "", 0),
		row(
			How::C,
			&[("lib", b"printf \"[%s]\\n\" \"${BASH_ARGV[@]}\"\n")],
			&format!("{on}. lib"),
			"[lib]\n",
			"",
			0,
		),
		row(How::C, &lib, ". lib", "[lib]\n", "", 0),
	]);
}

/// bash's `exit` at the interactive prompt (`exit_builtin`, not in a `.`
/// file, a trap action or a subshell) prints `exit` on stderr before the
/// shell leaves, `logout` in a login shell, also in a function, `eval`,
/// `builtin`, `command` and the last stage of a `lastpipe` pipeline, and
/// before it reports a bad argument; the end of interactive input prints
/// it too. Controls: `exit` in a `.` file, in a trap action or with stderr
/// sent away prints nothing, nor does `logout`.
#[test]
fn an_interactive_shell_prints_exit_as_it_leaves() {
	let i = How::Interactive;
	let l = How::Login;
	let lib = [("lib", b"exit 7\n".as_slice())];
	let rows = [
		row(i, &[], "echo hi\n", "hi\n", "exit\n", 0),
		row(i, &[], "false\n", "", "exit\n", 1),
		row(i, &[], "exit\n", "", "exit\n", 0),
		row(i, &[], "exit 3\n", "", "exit\n", 3),
		row(i, &[], "( exit 3 ); exit\n", "", "exit\n", 3),
		row(i, &[], "(exit 5); echo st=$?\n", "st=5\n", "exit\n", 0),
		row(i, &[], "x=$(exit 4); echo st=$?\n", "st=4\n", "exit\n", 0),
		row(i, &[], "exit | :; echo st=$?\n", "st=0\n", "exit\n", 0),
		row(i, &[], "f() { exit 6; }; f\n", "", "exit\n", 6),
		row(i, &[], "eval exit 9\n", "", "exit\n", 9),
		row(i, &[], "builtin exit 3\n", "", "exit\n", 3),
		row(i, &[], "command exit 3\n", "", "exit\n", 3),
		row(i, &[], "shopt -s lastpipe; echo | exit 4; echo st=$?\n", "", "exit\n", 4),
		row(i, &[], "trap 'echo t $?' EXIT\nexit 5\n", "t 5\n", "exit\n", 5),
		row(i, &[], "exec 2>&1; trap 'echo bye' EXIT; exit\n", "exit\nbye\n", "", 0),
		row(
			i,
			&[],
			"exit foo; echo st=$?\n",
			"st=2\n",
			"exit\nbash: exit: foo: numeric argument required\nexit\n",
			0,
		),
		row(i, &[], "exit 1 2; echo st=$?\n", "", "exit\nbash: exit: too many arguments\nexit\n", 2),
		row(
			i,
			&[],
			"logout\necho st=$?\n",
			"st=1\n",
			"bash: logout: not login shell: use `exit'\nexit\n",
			0,
		),
		row(l, &[], "exit\n", "", "logout\n", 0),
		row(l, &[], "echo x\n", "x\n", "logout\n", 0),
		// Controls.
		row(i, &lib, ". lib\necho after\n", "", "", 7),
		row(i, &[], "trap 'exit 8' USR1; kill -USR1 $$\n", "", "", 8),
		row(i, &[], "exit 2>/dev/null\n", "", "", 0),
		row(l, &[], "logout\n", "", "", 0),
		row(l, &[], "logout 4\n", "", "", 4),
		row(l, &[], "f() { logout 6; }; f\n", "", "", 6),
	];
	let bad = mismatches(&rows, true, Platform::default());
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// An interactive shell names its messages by the name a `BASH_ARGV0`
/// assignment gave (bash's `assign_bash_argv0` sets `shell_name`), as far
/// as its last `/`, also in a subshell, a `.` file, a function, a trap
/// action and `getopts`; an empty name leaves `bash`. Controls: a syntax
/// error at the prompt keeps `bash`, as does a shell with no assignment,
/// and `$0` is the name given.
#[test]
fn an_interactive_shell_names_its_messages_by_bash_argv0() {
	let i = How::Interactive;
	let zero = |name: &str| format!("{name}: 1/0: division by 0 (error token is \"0\")\n");
	let lib = [("lib", b"echo $((1/0))\necho )\n".as_slice())];
	check(&[
		row(i, &[], "BASH_ARGV0=changed; echo $((1/0))\n", "", &zero("changed"), 1),
		row(i, &[], "BASH_ARGV0=/x/changed; echo $((1/0))\n", "", &zero("changed"), 1),
		row(i, &[], "BASH_ARGV0=changed; (echo $((1/0)))\n", "", &zero("changed"), 1),
		row(i, &[], "BASH_ARGV0=changed; f() { echo $((1/0)); }; f\n", "", &zero("changed"), 1),
		row(
			i,
			&[],
			"BASH_ARGV0=changed; cd /nonexist\n",
			"",
			"changed: cd: /nonexist: No such file or directory\n",
			1,
		),
		row(i, &[], "BASH_ARGV0=changed; getopts a o -x\n", "", "changed: illegal option -- x\n", 0),
		row(
			i,
			&[],
			"BASH_ARGV0=changed; trap 'echo )' USR1; kill -USR1 $$; echo st=$?\n",
			"st=0\n",
			&paren("changed: trap", 1, "echo )"),
			0,
		),
		row(
			i,
			&lib,
			"BASH_ARGV0=changed; . lib\n",
			"",
			&format!("{}{}", zero("changed"), paren("changed: lib", 2, "echo )")),
			2,
		),
		row(i, &[], "BASH_ARGV0=; echo $((1/0))\n", "", &zero("bash"), 1),
		// Controls.
		row(
			i,
			&[],
			"BASH_ARGV0=changed; echo )\n",
			"",
			"bash: syntax error near unexpected token `)'\n",
			2,
		),
		row(i, &[], "echo $((1/0))\n", "", &zero("bash"), 1),
		row(i, &[], "BASH_ARGV0=changed; echo $0\n", "changed\n", "", 0),
	]);
}

/// A function defined at an interactive prompt records `main` as its file
/// (bash's `make_function_def` when the shell is interactive): `declare
/// -F` and `BASH_SOURCE` show it, also for one an `eval` or a command
/// substitution defines. Controls: its messages still start with the
/// shell's name, and a `-c` string's function records `$0`.
#[test]
fn an_interactive_function_records_main_as_its_file() {
	let i = How::Interactive;
	let src = "echo \"${BASH_SOURCE[0]}\"";
	check(&[
		row(i, &[], "f() { :; }; shopt -s extdebug; declare -F f\n", "f 1 main\n", "", 0),
		row(i, &[], &format!("f() {{ {src}; }}; f\n"), "main\n", "", 0),
		row(i, &[], &format!("eval 'f() {{ {src}; }}'; f\n"), "main\n", "", 0),
		row(i, &[], &format!("x=$(f() {{ {src}; }}; f); echo $x\n"), "main\n", "", 0),
		// Controls.
		row(
			i,
			&[],
			"f() { echo $((1/0)); }; f\n",
			"",
			"bash: 1/0: division by 0 (error token is \"0\")\n",
			1,
		),
		row(How::C, &[], &format!("f() {{ {src}; }}; f"), "bash\n", "", 0),
	]);
}

/// Without `set -E` bash runs a function with no ERR trap (`trap -p ERR`
/// prints none), and as the function returns it puts back the trap it
/// saved unless the function set one: a trap the function sets stays, a
/// `trap - ERR` in it gives the saved trap back, which the function's
/// failing `return` then runs. Controls: a trap a function sets stays
/// after it, also under `set -E`; under `set -E` the function keeps the
/// trap and its `trap - ERR` removes it; an ignored trap is seen in a
/// function; a subshell's `trap -p` prints the shell's traps.
#[test]
fn a_function_runs_without_the_err_trap_and_puts_it_back() {
	check(&[
		row(How::C, &[], "trap \"echo E\" ERR\nf() { trap -p ERR; echo in; }\nf", "in\n", "", 0),
		row(
			How::C,
			&[],
			"f() { g; false; echo f-after; }\ng() { trap \"echo E:$LINENO\" ERR; }\nf",
			"E:2\nf-after\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap \"echo E\" ERR\nf() { trap \"echo F\" ERR; trap - ERR; }\nf\nfalse",
			"E\n",
			"",
			1,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\nf() { trap - ERR; return 1; }\nf\necho end",
			"E\nend\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\nf() { g; }\ng() { trap -p ERR; return 1; }\nf\necho st=$?",
			"E\nst=1\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			"set -E\ntrap \"echo E\" ERR\nf() { trap \"echo F\" ERR; }\nf\nfalse",
			"F\n",
			"",
			1,
		),
		row(How::C, &[], "trap \"echo E\" ERR\nf() { trap \"echo F\" ERR; }\nf\nfalse", "F\n", "", 1),
		row(
			How::C,
			&[],
			"set -E\ntrap 'echo E' ERR\nf() { trap - ERR; return 1; }\nf\necho end",
			"end\n",
			"",
			0,
		),
		row(How::C, &[], "trap '' ERR\nf() { trap -p ERR; }\nf", "trap -- '' ERR\n", "", 0),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\nf() { ( trap - ERR; return 3 ); echo \"sub=$?\"; false; \
			 }\nf\nfalse\ntrap -p ERR",
			"sub=3\nE\nE\ntrap -- 'echo E' ERR\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -E\ntrap 'echo E' ERR\nf() { ( trap - ERR; false; return 3 ); echo \"sub=$?\"; \
			 false; }\nf\ntrap -p ERR",
			"E\nsub=3\nE\nE\ntrap -- 'echo E' ERR\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\nf() { trap -p ERR; }\n( f )\n( set -E; f )",
			"trap -- 'echo E' ERR\ntrap -- 'echo E' ERR\n",
			"",
			0,
		),
	]);
}

/// Without `set -T` (or `declare -ft`) bash runs a function, and a `.`
/// file, with no DEBUG trap, and puts the trap back as it returns unless it
/// set one. Controls: a RETURN trap a function removes or sets stays so;
/// under `set -T` or `declare -ft` the function keeps the DEBUG trap and
/// its removal stays; a `.` file's own DEBUG trap stays; a subshell.
#[test]
fn debug_traps_a_function_or_dot_file_removes_come_back() {
	check(&[
		row(
			How::C,
			&[],
			"trap \"echo D\" DEBUG\nf() { trap - DEBUG; }\nf\ntrap -p DEBUG",
			"D\nD\ntrap -- 'echo D' DEBUG\n",
			"",
			0,
		),
		row(
			How::C,
			&[("s.sh", b"trap -p DEBUG\necho in\n".as_slice())],
			"trap \"echo D\" DEBUG\n. s.sh\ntrap -p DEBUG",
			"D\nin\nD\ntrap -- 'echo D' DEBUG\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			"trap \"echo R\" RETURN\nf() { trap -p RETURN; trap - RETURN; }\nf\ntrap -p RETURN",
			"trap -- 'echo R' RETURN\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap \"echo D\" DEBUG\nf() { trap -p DEBUG; }\ndeclare -ft f\nf\ntrap - DEBUG",
			"D\nD\nD\nD\ntrap -- 'echo D' DEBUG\nD\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -T\ntrap \"echo D\" DEBUG\nf() { trap - DEBUG; }\nf\ntrap -p DEBUG",
			"D\nD\nD\n",
			"",
			0,
		),
		row(
			How::C,
			&[("s.sh", b"trap 'echo S' DEBUG\n".as_slice())],
			"trap \"echo D\" DEBUG\n. s.sh\n:",
			"D\nS\n",
			"",
			0,
		),
		row(
			How::C,
			&[("s.sh", b"trap -p DEBUG\n".as_slice())],
			"set -T\ntrap \"echo D\" DEBUG\n. s.sh\ntrap - DEBUG",
			"D\nD\ntrap -- 'echo D' DEBUG\nD\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"declare -ft g\ntrap 'echo R' RETURN\ng() { :; }\ntrap 'g' DEBUG\n:\ntrap - DEBUG\ntrap \
			 - RETURN\necho end",
			"end\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo D' DEBUG\nf() { ( trap - DEBUG; return 3 ); echo \"sub=$?\"; }\nf\ntrap -p \
			 DEBUG",
			"D\nsub=3\nD\ntrap -- 'echo D' DEBUG\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"f() { trap 'echo R' RETURN; }\nf\ng() { :; }\ng\ntrap -p RETURN",
			"R\ntrap -- 'echo R' RETURN\n",
			"",
			0,
		),
	]);
}

/// bash decides whether a failing command runs the ERR trap before it runs
/// the command (`was_error_trap`): a `trap` that sets the ERR trap and then
/// fails on a bad signal, and an `eval` whose text sets it, run no ERR trap
/// for their own status. Controls: a failing `(( ))`, `[[ ]]` and pipeline
/// run the trap.
#[test]
fn the_err_trap_runs_for_a_command_only_when_it_was_set_before() {
	check(&[
		row(
			How::C,
			&[],
			"trap 'echo E' ERR BADSIG\necho st=$?",
			"st=1\n",
			"bash: line 1: trap: BADSIG: invalid signal specification\n",
			0,
		),
		row(How::C, &[], "eval 'trap \"echo E\" ERR; false'\necho st=$?", "E\nst=1\n", "", 0),
		// Controls.
		row(How::C, &[], "trap 'echo E' ERR\n(( 0 ))\n[[ -z x ]]\necho end", "E\nE\nend\n", "", 0),
		row(How::C, &[], "trap 'echo E' ERR\nfalse | false\necho end", "E\nend\n", "", 0),
	]);
}

/// bash's `execute_builtin` runs `eval`, `.` and a builtin that `command`
/// runs with no ERR trap and with `set -e` off when the shell ignores
/// their status (the left of `||` or `&&`, a condition, `!`), and puts the
/// trap back after them, dropping one their text set. A function `eval`
/// calls runs without it too, and so does an `eval` in a subshell under
/// `set -E`. Controls: `builtin eval` keeps the trap, and so does an `eval`
/// that is a pipeline element, which runs in a child.
#[test]
fn an_eval_whose_status_is_ignored_runs_without_the_err_trap() {
	check(&[
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\neval 'false; echo in' || :\necho st=$?",
			"in\nst=0\n",
			"",
			0,
		),
		row(How::C, &[], "trap 'echo E' ERR\neval 'trap -p ERR' || :\necho end", "end\n", "", 0),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\neval 'trap \"echo X\" ERR' || :\nfalse\ntrap -p ERR",
			"E\ntrap -- 'echo E' ERR\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\neval 'trap - ERR' || :\nfalse\ntrap -p ERR",
			"E\ntrap -- 'echo E' ERR\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\ncommand trap -p ERR || :\ncommand eval 'trap -p ERR' || :\necho end",
			"end\n",
			"",
			0,
		),
		row(
			How::C,
			&[("s.sh", b"trap -p ERR\ntrap 'echo S' ERR\n".as_slice())],
			"trap 'echo E' ERR\n. s.sh || :\nfalse",
			"E\n",
			"",
			1,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\nif eval 'trap -p ERR'; then :; fi\nwhile eval 'trap -p ERR; false'; \
			 do :; done\necho end",
			"end\n",
			"",
			0,
		),
		row(How::C, &[], "trap 'echo E' ERR\n! eval 'trap -p ERR'\necho st=$?", "st=1\n", "", 0),
		row(
			How::C,
			&[],
			"set -e\ntrap 'echo E' ERR\neval 'false; echo in' || :\necho out",
			"in\nout\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\nf() { trap -p ERR; echo f; }\neval f || :\nset -E\neval f || :\necho \
			 end",
			"f\nf\nend\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -E\ntrap 'echo E' ERR\nf() { eval 'trap -p ERR' || :; trap -p ERR; }\nf",
			"trap -- 'echo E' ERR\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\neval 'trap -p ERR' && :\neval 'trap -p ERR'; echo plain",
			"trap -- 'echo E' ERR\nplain\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\neval 'trap \"echo X\" ERR; false' || :\nfalse",
			"E\n",
			"",
			1,
		),
		row(
			How::C,
			&[("s.sh", b"trap -p ERR\n".as_slice())],
			"trap 'echo E' ERR\ncommand . s.sh || :\nfalse",
			"E\n",
			"",
			1,
		),
		row(
			How::C,
			&[],
			"set -E\ntrap 'echo E' ERR\nf() { ( eval 'trap -p ERR' ) || :; echo end; }\nf",
			"end\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\nbuiltin eval 'trap -p ERR' || :\necho end",
			"trap -- 'echo E' ERR\nend\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'echo E' ERR\neval 'trap -p ERR' | while read -r l; do echo \"$l\"; done\n{ eval \
			 'trap -p ERR'; } || :\necho end",
			"trap -- 'echo E' ERR\nend\n",
			"",
			0,
		),
	]);
}

/// An interactive shell counts the lines of a function it runs from the
/// function's body line (bash's `ADJUST_LINE_NUMBER`, the body's line
/// being 1): `$LINENO`, `BASH_LINENO`, `caller`, the DEBUG and ERR traps'
/// `$LINENO`, `eval` text and `$( )` in it, for the commands bash adjusts
/// (simple commands, `(( ))`, `[[ ]]`, an arithmetic `for`'s first
/// expression), not while a `.` file is read. Controls: a `-c` string, a
/// script and standard input count script lines.
#[test]
fn an_interactive_function_counts_its_lines_from_its_body() {
	check(&[
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\necho \"F$LINENO\"\ng\necho \"F2-$LINENO\"\n}\ng() {\n:\n:\necho \
			 \"G$LINENO\"\n}\nf\n",
			"F3\nG4\nF2-5\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\ng\n}\ng() {\necho \"BL=${BASH_LINENO[*]} L=$LINENO\"\ncaller 0\ncaller \
			 1\n}\nf\n",
			"BL=3 11 L=2\n3 f main\n",
			"",
			1,
		),
		row(
			How::Interactive,
			&[],
			":\nset -T\ntrap 'echo \"D$LINENO\"' DEBUG\nf() {\n:\n}\nf\ntrap - DEBUG\n",
			"D7\nD1\nD1\nD8\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nset -E\ntrap 'echo \"E$LINENO\"' ERR\nf() {\n:\nfalse\n}\nf\ntrap - ERR\n",
			"E3\nE8\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\neval 'echo \"V$LINENO\"'\neval ':\necho \"W$LINENO\"'\n}\nf\n",
			"V2\nW4\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\necho \"C$(echo $LINENO)\"\necho \"D$(:\necho $LINENO)\"\n}\nf\n",
			"C1\nD1\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nfor x in $LINENO; do echo \"for$x\"; done\ncase $LINENO in *) echo \
			 \"case$LINENO\";; esac\nif [[ $LINENO ]]; then echo \"if$LINENO\"; fi\nx=$LINENO; echo \
			 \"x$x\"\n((y=LINENO)); echo \"y$y\"\n[[ $((z=LINENO)) ]]; echo \"z$z\"\n}\nf\n",
			"for4\ncase4\nif5\nx6\ny7\nz8\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[("lib.sh", b":\n:\nh() {\n:\necho \"H$LINENO\"\n}\n".as_slice())],
			". lib.sh\nh\n",
			"H3\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[("c.sh", b":\nh\n".as_slice())],
			"h() {\n:\necho \"H$LINENO\"\n}\n. c.sh\n",
			"H3\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nfor ((i=LINENO, j=0; j<1; j++)); do echo \"i$i\"; done\nfor ((k=0; k<1; \
			 k=LINENO)); do :; done; echo \"k$k\"\nfor ((m=0; m<LINENO - 100; m++)); do :; done; \
			 echo \"m$m\"\n}\nf\n",
			"i3\nk5\nm0\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\n( echo \"S$LINENO\" )\necho \"P$LINENO\" | while read -r l; do echo \
			 \"$l\"; done\n{ echo \"B$LINENO\"; }\n}\nf\n",
			"S3\nP4\nB5\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\ng() {\n:\necho \"G$LINENO\"\n}\ng\necho \"F$LINENO\"\n}\nf\n",
			"G3\nF6\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\ntrap 'echo \"R$LINENO\"' RETURN\n:\n}\nf\ntrap - RETURN\ng() {\n:\ntrap \
			 'echo \"D$LINENO\"' DEBUG\n:\ntrap - DEBUG\n}\ng\n",
			"R1\nD1\nD1\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\n:\nf() {\n:\ntrap 'echo \"E$LINENO\"' ERR\n:\nfalse\n}\nf\n",
			"E5\n",
			"",
			1,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nmapfile a <<EOF\nH$LINENO\nEOF\nprintf %s \"${a[@]}\"\n}\nf\nshopt -s \
			 extdebug; declare -F f\n",
			"H3\nf 2 main\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\necho \"N${ :\necho $LINENO; }\"\ng\n}\ng() {\n:\necho \"G${ echo $LINENO; \
			 }\"\n}\nf\n",
			"N1\nG1\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nlocal -n r=x; x=1\necho \"A$LINENO\" >&2\ntime echo \"T$LINENO\"\n! echo \
			 \"N$LINENO\"\n}\nf 2>/dev/null\n",
			"T5\nN6\n",
			"",
			1,
		),
		row(
			How::Interactive,
			&[],
			":\n:\necho \"C$(echo $LINENO)\"\necho \"D$(:\necho $LINENO)\"\n",
			"C1\nD2\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\n:\necho \"N${ echo $LINENO; }\"\necho \"M${ :\necho $LINENO; }\"\n",
			"N2\nM3\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\n:\n( echo \"S$LINENO\" )\necho \"P$LINENO\" | while read -r l; do echo \"$l\"; done\n",
			"S3\nP4\n",
			"",
			0,
		),
		row(How::Interactive, &[], ":\n:\neval 'echo \"V$(echo $LINENO)\"'\n", "V1\n", "", 0),
		row(
			How::Interactive,
			&[],
			":\ntrap 'echo \"T$(echo $LINENO)\"' DEBUG\n:\ntrap - DEBUG\n",
			"T3\nT4\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[("c.sh", b":\necho \"C$(echo $LINENO)\"\n".as_slice())],
			":\n. c.sh\n",
			"C2\n",
			"",
			0,
		),
		row(How::Interactive, &[], ":\n( echo \"S$(echo $LINENO)\" )\n", "S2\n", "", 0),
		row(
			How::Interactive,
			&[("c.sh", b":\nf\n".as_slice())],
			":\nf() {\n:\necho \"F$(echo $LINENO)\"\n}\n. c.sh\n",
			"F4\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\necho \"F$(echo $LINENO)\"\n}\nx=$(f)\necho \"$x\"\n",
			"F2\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\neval 'echo \"V$LINENO\"'\n}\ntrap f DEBUG\n:\ntrap - DEBUG\n",
			"V2\nV2\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\n:\necho \"F$LINENO\"\n}\n:\ntrap 'echo \"T$LINENO\"; f' EXIT\n",
			"T1\nF4\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nfalse\n}\ntrap 'echo \"E$LINENO\"' ERR\nf\n",
			"E7\n",
			"",
			1,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nreturn 0\n}\ntrap 'echo \"R$LINENO\"' RETURN\nset -T\nf\n",
			"R2\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nfor x in 1; do echo \"L$LINENO\"; done\nwhile echo \"W$LINENO\"; false; do \
			 :; done\n}\nf\n",
			"L3\nW4\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\nlet \"a=LINENO\"; echo \"a$a\"\ndeclare b=$LINENO; echo \"b$b\"\ncase x in \
			 x) c=$LINENO;; esac; echo \"c$c\"\n}\nf\n",
			"a3\nb4\nc5\n",
			"",
			0,
		),
		row(How::Interactive, &[], "f() {\n:\necho \"F$LINENO\"\n}\nf\n", "F3\n", "", 0),
		row(How::Interactive, &[], ":\nf() {\necho \"F$LINENO\"; }\nf\n", "F2\n", "", 0),
		row(How::Interactive, &[], ":\nf() { echo \"F$LINENO\"; }\nf\n", "F1\n", "", 0),
		row(How::Interactive, &[], ":\n:\n:\n:\n:\nf() {\necho \"F$LINENO\"\n}\nf\n", "F2\n", "", 0),
		row(
			How::Interactive,
			&[],
			":\nf() {\n:\n(( 1/0 ))\necho \"st=$?\"\n}\nf\n",
			"st=1\n",
			"bash: ((: 1/0 : division by 0 (error token is \"0 \")\n",
			0,
		),
		// Controls.
		row(How::C, &[], ":\nf() {\n:\necho \"F$LINENO\"\n}\nf", "F4\n", "", 0),
		row(How::File, &[], ":\nf() {\n:\necho \"F$LINENO\"\n}\nf\n", "F4\n", "", 0),
		row(
			How::Stdin,
			&[],
			":\n:\necho \"C$(echo $LINENO)\"\necho \"D$(:\necho $LINENO)\"\n",
			"C3\nD5\n",
			"",
			0,
		),
		row(How::Stdin, &[], "f() {\n:\necho \"F$LINENO\"\n}\nf\n", "F3\n", "", 0),
		row(
			How::Stdin,
			&[],
			":\nf() {\n:\nfalse\n}\ntrap 'echo \"E$LINENO\"' ERR\nf\n",
			"E7\n",
			"",
			1,
		),
		row(
			How::Stdin,
			&[],
			":\nf() {\n:\necho \"F$LINENO\"\ng\necho \"F2-$LINENO\"\n}\ng() {\n:\n:\necho \
			 \"G$LINENO\"\n}\nf\n",
			"F4\nG11\nF2-6\n",
			"",
			0,
		),
		row(
			How::Stdin,
			&[],
			":\nset -T\ntrap 'echo \"D$LINENO\"' DEBUG\nf() {\n:\n}\nf\ntrap - DEBUG\n",
			"D7\nD4\nD5\nD8\n",
			"",
			0,
		),
	]);
}

/// bash's `execute_in_subshell` of an asynchronous command turns
/// `interactive_shell` and alias expansion off, not the `i` of `$-`
/// (`forced_interactive`): in an interactive shell's function the lines of
/// `( ) &`, `{ } &`, a background pipeline and a coprocess are script
/// lines, an asynchronous subshell's messages carry line numbers, and it
/// expands no alias. Controls: the same scripts on standard input, where an
/// asynchronous subshell keeps the aliases `shopt -s expand_aliases` turned
/// on.
#[test]
fn an_asynchronous_subshell_of_an_interactive_shell_is_not_interactive() {
	check(&[
		row(
			How::Interactive,
			&[],
			"exec 2>/dev/null\nf()\n\n{\n:\n( echo \"A$LINENO\" ) &\nwait\n( echo \"B$LINENO\" )\n{ \
			 echo \"C$LINENO\"; } &\nwait\necho \"D$LINENO\" &\nwait\n( ( echo \"E$LINENO\" ) ) \
			 &\nwait\n( echo \"G$LINENO\" & wait )\n}\nf\n",
			"A6\nB5\nC9\nD8\nE13\nG12\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"exec 2>/dev/null\nf()\n\n{\n:\n{ echo \"P$LINENO\"; } | while read -r l; do echo \
			 \"$l\"; done &\nwait\necho \"Q$LINENO\" | while read -r l; do echo \"$l\"; done \
			 &\nwait\ncoproc { echo \"R$LINENO\"; }\nread -r l <&${COPROC[0]}; echo \"$l\"\nwait\n( \
			 echo \"T$LINENO\" ) | while read -r l; do echo \"$l\"; done\n}\nf\n",
			"P6\nQ5\nR10\nT10\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"exec 2>/dev/null\n( nosuchcmd_zz 2>&1 ) &\nwait\n( echo \"i=${-//[^i]/}\" ) \
			 &\nwait\nnosuchcmd_yy 2>&1\n",
			"bash: line 2: nosuchcmd_zz: command not found\ni=i\nbash: nosuchcmd_yy: command not \
			 found\n",
			"",
			127,
		),
		row(
			How::Interactive,
			&[],
			"exec 2>/dev/null\nshopt -s expand_aliases\nalias e='echo A'\n( eval e 2>&1 ) &\nwait\n( \
			 eval e )\n",
			"bash: line 4: e: command not found\nA\n",
			"",
			0,
		),
		// Controls.
		row(
			How::Stdin,
			&[],
			"exec 2>/dev/null\nf()\n\n{\n:\n( echo \"A$LINENO\" ) &\nwait\n( echo \"B$LINENO\" )\n{ \
			 echo \"C$LINENO\"; } &\nwait\necho \"D$LINENO\" &\nwait\n( ( echo \"E$LINENO\" ) ) \
			 &\nwait\n( echo \"G$LINENO\" & wait )\n}\nf\n",
			"A6\nB8\nC9\nD11\nE13\nG15\n",
			"",
			0,
		),
		row(
			How::Stdin,
			&[],
			"exec 2>/dev/null\n( nosuchcmd_zz 2>&1 ) &\nwait\n( echo \"i=${-//[^i]/}\" ) \
			 &\nwait\nnosuchcmd_yy 2>&1\n",
			"bash: line 2: nosuchcmd_zz: command not found\ni=\nbash: line 6: nosuchcmd_yy: command \
			 not found\n",
			"",
			127,
		),
		row(
			How::Stdin,
			&[],
			"exec 2>/dev/null\nshopt -s expand_aliases\nalias e='echo A'\n( eval e 2>&1 ) &\nwait\n( \
			 eval e )\n",
			"A\nA\n",
			"",
			0,
		),
	]);
}

/// A function's body line (bash's `function_line_number`: its entry DEBUG
/// trap's `$LINENO`, an interactive function's first line) is the line of
/// the last `{` bash's parser read as the first word of a function body
/// (`function_bstart`) when it had read the definition: a body that is not
/// `{ … }` keeps the value an earlier definition left, 0 before any; a
/// definition in the body, or in a `$( )` of it, moves it; text in
/// backquotes and in a here-document does not. Controls: two of the scripts
/// on standard input.
#[test]
fn a_function_body_line_is_the_last_function_brace_bash_read() {
	check(&[
		row(
			How::Interactive,
			&[],
			"g()\n\n{\n:\n}\nf() ( echo \"F$LINENO\"\n:\necho \"G$LINENO\" )\nf\n",
			"F4\nG6\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"f() ( echo \"F$LINENO\"\necho \"G$LINENO\" )\nf\n",
			"F2\nG3\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"g() {\n:\n}\n\n\nh() {\n:\n}\nf() if true; then\necho \"F$LINENO\"\nfi\nf\n",
			"F5\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"g() {\n:\n}\nf() ( {\necho \"F$LINENO\"\n} )\nf\n",
			"F2\n",
			"",
			0,
		),
		row(How::Interactive, &[], "x=`g() {\n:\n}`\nf() ( echo \"F$LINENO\" )\nf\n", "F5\n", "", 0),
		row(
			How::Interactive,
			&[],
			": <<E >/dev/null\nf() {\nE\ng() ( echo \"G$LINENO\" )\ng\n",
			"G5\n",
			"",
			0,
		),
		row(How::Interactive, &[], "x=$(h() {\n:\n})\nf() ( echo \"F$LINENO\" )\nf\n", "F1\n", "", 0),
		row(
			How::C,
			&[],
			"set -T\nf() {\n:\ng() {\n:\n}\n:\n}\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D10\nD4\nD3\nD7\nD11\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -T\nf() {\ntrap 'echo R$LINENO' RETURN\ng() {\n:\n}\n:\n}\nf",
			"R4\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -T\nf() {\n:\nx=$(h() { :; })\n:\n}\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D8\nD4\nD3\nD4\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -T\ng() {\n:\n}\nf() ( : )\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D7\nD2\nD5\nD8\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"f() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D4\nD0\nD1\nD5\n",
			"",
			0,
		),
		// Controls.
		row(
			How::Stdin,
			&[],
			"g()\n\n{\n:\n}\nf() ( echo \"F$LINENO\"\n:\necho \"G$LINENO\" )\nf\n",
			"F6\nG8\n",
			"",
			0,
		),
		row(How::Stdin, &[], "x=$(h() {\n:\n})\nf() ( echo \"F$LINENO\" )\nf\n", "F4\n", "", 0),
	]);
}

/// As the shell expands a `$( )`, bash parses its text again to find
/// where it ends (`xparse_dolparen`), counting from the line after the one
/// the shell is at, and a function `{` in that text moves
/// `function_bstart` (bash prints every function body in braces, so any
/// definition does): in an assignment, a double-quoted word, a `for` word,
/// a `<( )` in a `$( )`, a `${ }` operand bash does not expand
/// (`extract_dollar_brace_string` parses it all the same) and a builtin's
/// here-document, whose `$( )` text is as written. Controls: `${ }`, a
/// `$( )` that does not run or defines no function, backquotes, a quoted
/// here-document, and a script on standard input.
#[test]
fn expanding_a_command_substitution_moves_the_function_brace_line() {
	check(&[
		row(
			How::C,
			&[],
			"x=$(h() {\n:\n})\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D7\nD5\nD4\nD8\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(h() { :; })\n\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D7\nD3\nD4\nD8\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo $(h() {\n:\n}) >/dev/null\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap \
			 - DEBUG",
			"D7\nD3\nD4\nD8\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(h() { :; }) y=$(\n\nk() { :; })\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D7\nD3\nD4\nD8\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo \"$(h() { :; })\"\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo ${x:+$(h() { :; })}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"for i in $(h() { :; }); do :; done\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read x <<E\n$(h() { :; })\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap \
			 - DEBUG",
			"D8\nD2\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(h() { :; }; g() { :; })\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"D6\nD6\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(echo $(h() { :; }))\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"D6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(h() ( : ))\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"g() { :; }\nx=$(h() {\n:\n})\nf() ( echo \"F$LINENO\" )\nf\n",
			"F1\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"x=$(h() { :; })\n\n\n\nf() ( echo \"F$LINENO\"\n:\n:\n:\necho \"G$LINENO\" )\nf\n",
			"F3\nG7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(: <(h() { :; }))\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo ${x:+$(h() { :; })}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=1; echo ${x:-$(\nh() { :; })}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"1\nD7\nD3\nD4\nD8\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo \"${x:+$(h() { :; })}\"\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap \
			 - DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo ${x:+${y:-$(h() { :; })}}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo ${x:+$(h() { :; })} $(k() (:))\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo $(:) ${x:+$(h() { :; })}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap \
			 - DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo ${x:+$(h() { :; })} ${y:-$(g() {\n:\n}; echo a)}\n\nf() ( : )\nset -T\ntrap 'echo \
			 D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"a\nD8\nD3\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo ${x#$(h() { :; })}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"\nD6\nD3\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read y <<E\n${x:+$(h() { :; })}\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D8\nD2\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read x <<E\n$(h() { :; })\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap \
			 - DEBUG",
			"D8\nD2\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read x <<E\n$(\n\nh() {\n:\n})\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D12\nD4\nD9\nD13\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read x <<E\n$(h() { :; }; g() { :; })\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D8\nD2\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read x <<E\n\n\n$(h() { :; })\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D10\nD2\nD7\nD11\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			": <<E\n$(h() { :; })\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"D8\nD2\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"echo ${x:+$(h() { :; })}\n\n\nf() ( echo \"F$LINENO\"\n:\necho \"G$LINENO\" )\nf\n",
			"\nF2\nG4\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			"x=${ h() { :; }; }\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D6\nD2\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"false && echo $(h() { :; })\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"D6\nD1\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(:)\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D6\nD0\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"g() {\n:\n}\nx=$(:)\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D9\nD1\nD6\nD10\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(echo `h() { :; }`)\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D6\nD0\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"x=$(: <<E\nh() { :; }\nE\n)\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"D9\nD0\nD6\nD10\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"false && echo ${x:+$(h() { :; })}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D6\nD1\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"echo ${x:+`h() { :; }`}\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - \
			 DEBUG",
			"\nD6\nD0\nD3\nD7\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read x <<'E'\n$(h() { :; })\nE\n\nf() ( : )\nset -T\ntrap 'echo D$LINENO' \
			 DEBUG\nf\ntrap - DEBUG",
			"D8\nD0\nD5\nD9\n",
			"",
			0,
		),
		row(
			How::Stdin,
			&[],
			"x=$(h() { :; })\n\n\n\nf() ( echo \"F$LINENO\"\n:\n:\n:\necho \"G$LINENO\" )\nf\n",
			"F5\nG9\n",
			"",
			0,
		),
	]);
}

/// A `$( )` in a here-document is parsed from the text as written
/// (`xparse_dolparen`), not from a printed text, from the line of the
/// command the document is for: its blank lines count. Controls: text
/// whose printed lines are its own (a function defined on one line, a
/// string over two lines), and a `$( )` in a double-quoted word and in
/// arithmetic text, which number the printed text.
#[test]
fn a_command_substitution_in_a_here_document_keeps_its_own_lines() {
	check(&[
		row(
			How::C,
			&[],
			":\n:\nmapfile a <<E\n$(echo $LINENO\n\necho $LINENO)\nE\nprintf %s \"${a[@]}\"",
			"3\n5\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"read -d '' x <<E\n$(f() { echo $LINENO; }\n\nf)\nE\necho \"$x\"",
			"1\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			"mapfile a <<E\n$(echo a\n\n\necho $LINENO)\nE\nprintf %s \"${a[@]}\"",
			"a\n4\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"mapfile a <<E\n$(f() { echo $LINENO; }; f)\nE\nprintf %s \"${a[@]}\"",
			"1\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"mapfile a <<E\n$(echo \"a\nb\"; echo $LINENO)\nE\nprintf %s \"${a[@]}\"",
			"a\nb\n2\n",
			"",
			0,
		),
		row(How::C, &[], "echo \"$(echo a\n\n\necho $LINENO)\"", "a\n2\n", "", 0),
		row(
			How::C,
			&[],
			":\necho $(( $(echo 1\n\n\necho $LINENO) + 0 ))",
			"",
			"bash: line 2: 1\n3 + 0 : arithmetic syntax error in expression (error token is \"3 + 0 \
			 \")\n",
			1,
		),
	]);
}

/// The trap a function saved as it started, the line bash last read a
/// function `{` on and the traps a subshell held as it forked are in the
/// frames image: under `Fault::Snapshot { every: 1 }` a run prints what the
/// run without a snapshot prints.
#[test]
fn saved_traps_and_the_function_brace_line_survive_snapshots() {
	for (src, want) in [
		(
			"trap 'echo E' ERR; f() { false; echo in; }; f; false; trap -p ERR",
			"in\nE\ntrap -- 'echo E' ERR\n",
		),
		(
			"set -T\ng() {\n:\n}\nf() ( : )\ntrap 'echo D$LINENO' DEBUG\nf\ntrap - DEBUG",
			"D7\nD2\nD5\nD8\n",
		),
		("set -E; trap 'echo E' ERR; ( set +E; false; echo after ); trap - ERR", "E\nafter\n"),
	] {
		let base = run_script(FakeHost::new(), src.as_bytes(), &[], Fault::None);
		assert_eq!(String::from_utf8_lossy(&base.stdout), want, "{src}");
		let hit = run_script(FakeHost::new(), src.as_bytes(), &[], Fault::Snapshot { every: 1 });
		assert!(hit.snapshots > 0, "no snapshot landed: {src}");
		assert_eq!((hit.stdout, hit.status), (base.stdout, base.status), "{src}");
	}
}

/// bash's `execute_builtin` turns the ERR trap and `set -e` off for an
/// ignored `eval` or `.` only when it runs that builtin itself, in the
/// shell: the text of one reached through `builtin`, run by another
/// builtin (`mapfile -C`) or run as a forked pipeline element is parsed
/// afresh without `CMD_IGNORE_RETURN`, so its commands run the ERR trap and
/// exit under `set -e`, also in a function whose status is ignored, and an
/// `eval` in that text keeps the trap. Controls: `eval`, `command eval` and
/// `.` named directly, and an `eval` a function runs, ignore them.
#[test]
fn an_ignored_eval_reached_through_builtin_or_a_fork_keeps_err_and_errexit() {
	check(&[
		row(
			How::C,
			&[],
			"trap 'echo ERR:$BASH_COMMAND' ERR\nbuiltin eval 'false; echo in' || :\neval 'false; \
			 echo direct' || :\ncommand eval 'false; echo cmd' || :",
			"ERR:false\nin\ndirect\ncmd\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -E\ntrap 'echo ERR:$BASH_COMMAND' ERR\n! : | eval 'false; echo in'\necho \
			 pipeline=$?\n! : | eval 'trap -p ERR'",
			"ERR:false\nin\npipeline=1\ntrap -- 'echo ERR:$BASH_COMMAND' ERR\n",
			"",
			1,
		),
		row(
			How::C,
			&[],
			"trap 'echo top:$BASH_COMMAND' ERR\nset -E\n! builtin eval 'eval \"trap -p ERR; false; \
			 echo in\"; echo out'\ntrap -p ERR\nf() { eval 'trap -p ERR; false; echo in'; }\n! \
			 f\ntrap -p ERR\ntrap - ERR",
			"trap -- 'echo top:$BASH_COMMAND' ERR\ntop:false\nin\nout\ntrap -- 'echo \
			 top:$BASH_COMMAND' ERR\nin\ntrap -- 'echo top:$BASH_COMMAND' ERR\n",
			"",
			0,
		),
		row(How::C, &[], "set -e\nbuiltin eval 'false; echo in' || :\necho after", "", "", 1),
		row(How::C, &[], "set -e\n! builtin eval 'false; echo in'\necho after", "", "", 1),
		row(
			How::C,
			&[("lib", b"false\necho in\n".as_slice())],
			"set -e\nbuiltin . ./lib || :\necho after",
			"",
			"",
			1,
		),
		row(
			How::C,
			&[],
			"trap 'echo ERR:$BASH_COMMAND' ERR\nmapfile -c 1 -C 'false; :' data <<< hello || :\necho \
			 done=${#data[@]}",
			"ERR:false\ndone=1\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -e\nf() { builtin eval 'false; echo in'; echo f; }\nf || :\necho after",
			"",
			"",
			1,
		),
		// Controls.
		row(
			How::C,
			&[],
			"set -e\neval 'false; echo in' || :\ncommand eval 'false; echo cmd' || :\n. /dev/null || \
			 :\necho after",
			"in\ncmd\nafter\n",
			"",
			0,
		),
	]);
}

/// A subshell holds the DEBUG and RETURN traps it inherited when
/// `functrace` was on as it forked, the ERR trap when `errtrace` was (bash's
/// `reset_signal_handlers`), whatever it sets later: after `set +E` or
/// `set +T` it still runs them, and its functions start without them; after
/// `set -E` or `set -T` it does not start running ones it did not hold,
/// nor does a subshell it forks after turning the option off.
#[test]
fn a_subshell_holds_the_traps_its_options_kept_as_it_forked() {
	check(&[
		row(
			How::C,
			&[],
			"set -E\ntrap 'echo E:$BASH_COMMAND' ERR\n(\n  set +E\n  f() { trap -p ERR; false; echo \
			 f; }\n  f\n  false\n  echo after\n)\ntrap - ERR",
			"f\nE:false\nafter\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -T\ntrap 'printf \"D:%s\\n\" \"$BASH_COMMAND\"' DEBUG\n(\n  set +T\n  f() { trap -p \
			 DEBUG; echo f; }\n  f\n  echo after\n)\ntrap - DEBUG",
			"D:set +T\nD:f\nf\nD:echo after\nafter\nD:trap - DEBUG\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"set -E\ntrap 'echo E:$BASH_COMMAND' ERR\n( set +E; ( false; echo inner ); false; echo \
			 outer )\ntrap - ERR",
			"inner\nE:false\nouter\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			"trap 'echo E:$BASH_COMMAND' ERR\n(\n  set -E\n  f() { false; }\n  f\n  false\n  echo \
			 after\n)\nx=$(set -E; false; echo in)\necho \"x=$x\"\ntrap - ERR",
			"after\nx=in\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"trap 'printf \"D:%s\\n\" \"$BASH_COMMAND\"' DEBUG\n( set -T; f() { echo f; }; f; echo \
			 after )\ntrap - DEBUG",
			"f\nafter\nD:trap - DEBUG\n",
			"",
			0,
		),
	]);
}

/// bash samples whether the ERR trap is set once as a command starts, before
/// its DEBUG trap runs: a DEBUG action that sets the ERR trap does not make
/// the command it runs before fail into it. A function definition that
/// fails (a readonly function) runs the ERR trap and exits under `set -e`
/// as `(( ))` and `[[ ]]` do, unless its status is ignored. A `.` file the
/// DEBUG trap sources keeps the RETURN trap; a function it calls does not.
#[test]
fn err_is_sampled_before_debug_and_a_failed_definition_fails() {
	check(&[
		row(
			How::C,
			&[],
			"trap 'trap \"echo ERR-fired\" ERR' DEBUG\nfalse\nprintf 'simple=%s\\n' \"$?\"\ntrap - \
			 ERR\n((0))\nprintf 'arith=%s\\n' \"$?\"\ntrap - ERR\n[[ -z x ]]\nprintf 'cond=%s\\n' \
			 \"$?\"\nfalse\nprintf 'old=%s\\n' \"$?\"\ntrap - DEBUG ERR",
			"simple=1\narith=1\ncond=1\nERR-fired\nold=1\n",
			"",
			0,
		),
		row(
			How::C,
			&[],
			"f() { :; }\nreadonly -f f\nf() { trap 'trap \"echo ERR-fired\" ERR' DEBUG; }\nprintf \
			 'def=%s\\n' \"$?\"\ntrap - DEBUG ERR",
			"def=1\n",
			"bash: line 3: f: readonly function\n",
			0,
		),
		row(
			How::C,
			&[],
			"f(){ :; }\nreadonly -f f\nset -e\ntrap 'echo ERR' ERR\nf(){ echo changed; }\necho \
			 survived",
			"ERR\n",
			"bash: line 5: f: readonly function\n",
			1,
		),
		row(
			How::C,
			&[],
			"f() { :; }\nreadonly -f f\ntrap 'echo ERR-fired' ERR\nf() { echo replaced; }\nprintf \
			 'definition=%s\\n' \"$?\"\ntrap - ERR\nf() { echo again; } || echo cond=$?",
			"ERR-fired\ndefinition=1\ncond=1\n",
			"bash: line 4: f: readonly function\nbash: line 7: f: readonly function\n",
			0,
		),
		row(
			How::C,
			&[("debug-source", b"trap -p DEBUG RETURN\necho sourced\n".as_slice())],
			"trap 'echo R' RETURN\ntrap 'case $BASH_COMMAND in true) . ./debug-source;; esac' \
			 DEBUG\ntrue\ntrap - DEBUG\ntrap - RETURN",
			"trap -- 'echo R' RETURN\nsourced\nR\n",
			"",
			0,
		),
		// Controls.
		row(
			How::C,
			&[],
			"trap 'echo R' RETURN\ng() { trap -p RETURN; echo g; }\ntrap 'case $BASH_COMMAND in \
			 true) g;; esac' DEBUG\ntrue\ntrap - DEBUG\ntrap - RETURN",
			"g\n",
			"",
			0,
		),
	]);
}

/// `function_bstart`, the line an interactive shell counts a function
/// body's `$LINENO` from, moves to a function `{` bash's parser reads in
/// text it re-parses but does not expand: `$( )` in `$(( ))` or substring
/// text of a parameter operand, a `<( )` operand, a here-document `$( )`
/// with a spaced `( )` header; and to a `{` it read before a syntax error.
/// Controls: an operand that expands, the unspaced header.
#[test]
fn the_function_brace_line_moves_in_unexpanded_and_failed_text() {
	check(&[
		row(
			How::Interactive,
			&[],
			"unset a\n: \"${a:+$(( 1 + $(g() { :; }; echo 0) ))}\"\n\nf() ( : )\nset -T\ntrap \
			 'printf \"D:%s:%s\\n\" \"$LINENO\" \"$BASH_COMMAND\"' DEBUG\nf\ntrap - DEBUG\n",
			"D:7:f\nD:1:f\nD:1::\nD:8:trap - DEBUG\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"unset a\n: \"${a:$(g() { :; }; echo 0):1}\"\n\nf() ( : )\nset -T\ntrap 'printf \
			 \"D:%s:%s\\n\" \"$LINENO\" \"$BASH_COMMAND\"' DEBUG\nf\ntrap - DEBUG\n",
			"D:7:f\nD:1:f\nD:1::\nD:8:trap - DEBUG\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"unset a\n: ${a:+<(g() { :; })}\n\nf() ( : )\nset -T\ntrap 'printf \"D:%s:%s\\n\" \
			 \"$LINENO\" \"$BASH_COMMAND\"' DEBUG\nf\ntrap - DEBUG\n",
			"D:7:f\nD:1:f\nD:1::\nD:8:trap - DEBUG\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"read -r a <<EOF\n$( g ( ) { :; }; echo yes )\nEOF\necho \"$a\"\n\nf() ( : )\nset \
			 -T\ntrap 'printf \"D:%s:%s\\n\" \"$LINENO\" \"$BASH_COMMAND\"' DEBUG\nf\ntrap - DEBUG\n",
			"yes\nD:9:f\nD:1:f\nD:4::\nD:10:trap - DEBUG\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			":\nignored() { )\nf() ( echo result=$LINENO )\nf\n",
			"result=2\n",
			"bash: syntax error near unexpected token `)'\n",
			0,
		),
		row(
			How::Interactive,
			&[],
			"set -T\ntrap 'printf \"D:%s:%s\\n\" \"$LINENO\" \"$BASH_COMMAND\"' DEBUG\nignored() { \
			 )\nf() ( echo result=$LINENO )\nf\ntrap - DEBUG\n",
			"D:5:f\nD:1:f\nD:1:echo result=$LINENO\nresult=2\nD:6:trap - DEBUG\n",
			"bash: syntax error near unexpected token `)'\n",
			0,
		),
		// Controls.
		row(
			How::Interactive,
			&[],
			"a=b; : \"${a:-$(g() { :; })}\"\n\nf() ( : )\nset -T\ntrap 'printf \"D:%s:%s\\n\" \
			 \"$LINENO\" \"$BASH_COMMAND\"' DEBUG\nf\ntrap - DEBUG\n",
			"D:6:f\nD:1:f\nD:1::\nD:7:trap - DEBUG\n",
			"",
			0,
		),
		row(
			How::Interactive,
			&[],
			"read -r a <<EOF\n$( g() { :; }; echo yes )\nEOF\necho \"$a\"\n\nf() ( : )\nset -T\ntrap \
			 'printf \"D:%s:%s\\n\" \"$LINENO\" \"$BASH_COMMAND\"' DEBUG\nf\ntrap - DEBUG\n",
			"yes\nD:9:f\nD:1:f\nD:4::\nD:10:trap - DEBUG\n",
			"",
			0,
		),
	]);
}

/// A login shell's `exit` prints `logout` and then runs `~/.bash_logout`
/// once, traced under `set -x`; `logout` runs it without the word; an
/// `exit` after the file disables `logout` still leaves with its status.
#[test]
fn the_logout_file_runs_once_as_a_login_shell_leaves() {
	check(&[
		row(
			How::Login,
			&[(".bash_logout", b"echo in-file >&2\n".as_slice())],
			"HOME=${PWD%/}; PS4='+ '; unset HISTFILE\nset -x\nexit 7\n",
			"",
			"+ exit 7\nlogout\n++ echo in-file\nin-file\n",
			7,
		),
		row(
			How::Login,
			&[(".bash_logout", b"echo in-file >&2\n".as_slice())],
			"HOME=${PWD%/}; PS4='+ '; unset HISTFILE\nset -x\nlogout 7\n",
			"",
			"+ logout 7\n++ echo in-file\nin-file\n",
			7,
		),
		row(
			How::Login,
			&[(".bash_logout", b"echo logout-file; enable -n logout\n".as_slice())],
			"HOME=${PWD%/}; unset HISTFILE\nexit 7\necho survived\n",
			"logout-file\n",
			"logout\n",
			7,
		),
	]);
}
