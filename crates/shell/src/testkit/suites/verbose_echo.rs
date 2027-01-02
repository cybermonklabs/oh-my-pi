//! `bash -v` (`set -v`, `-o verbose`) and zsh's `VERBOSE`: the shell writes
//! its input to standard error as it reads it. Each case runs a nested
//! shell (`bash ARGS`, `zsh ARGS`) through a [`Session`], as a program's
//! `bash -v …` does, with its files in the session's working directory.
//! The goldens are bash 5.3.0's and zsh 5.9's (`bash ARGS`, `zsh ARGS`
//! with `LANG=C`, `TERM=dumb` and the same files), the same in each of 3
//! runs: standard output, standard error and the status apart, then both
//! streams merged (`2>&1`).
//!
//! The session's `PATH` holds no program, so the nested shell is the
//! engine's and `cat` is pi's own. A session's shell, a program's, keeps
//! no history, so the `fc` cases run over the test kit's host instead.

#![cfg(unix)]

use std::{
	io::{Read as _, Seek as _, Write as _},
	os::unix::ffi::OsStrExt as _,
};

use bstr::BString;
use tokio_util::sync::CancellationToken;

use crate::{
	bash::Script,
	session::{RunStdio, Session, SessionConfig},
	testkit::{FakeHost, Fault, Rig, fault::skeleton_init},
};

/// One measured case.
struct Case {
	id:     &'static str,
	/// `bash` or `zsh`.
	shell:  &'static str,
	args:   &'static [&'static str],
	/// Files (name, text) in the working directory.
	files:  &'static [(&'static str, &'static str)],
	stdin:  Option<&'static str>,
	/// Standard output, standard error and the status.
	apart:  (&'static str, &'static str, i32),
	/// Both streams in one, and the status.
	merged: (&'static str, i32),
}

/// A `PATH` no program is on.
const NO_PATH: &str = "/nonexistent-verbose-echo";

/// `arg` as one shell word.
fn quoted(arg: &str) -> String {
	format!("'{}'", arg.replace('\'', "'\\''"))
}

/// The text of `file`, from its start.
fn read_back(mut file: std::fs::File) -> String {
	file.rewind().unwrap();
	let mut bytes = Vec::new();
	file.read_to_end(&mut bytes).unwrap();
	String::from_utf8_lossy(&bytes).into_owned()
}

/// Run case `c` as a nested shell; `merged`: with its standard error on
/// its standard output.
async fn run_case(c: &Case, merged: bool) -> (String, String, i32) {
	let dir = tempfile::tempdir().unwrap();
	for (name, text) in c.files {
		std::fs::write(dir.path().join(name), text).unwrap();
	}
	let env = [("LANG", "C"), ("TERM", "dumb"), ("PATH", NO_PATH), ("HOME", "/nonexistent")]
		.map(|(k, v)| (BString::from(k), BString::from(v)))
		.to_vec();
	let mut session = Session::new(SessionConfig {
		env,
		cwd: BString::from(dir.path().as_os_str().as_bytes()),
		fs: Box::new(crate::sys::StdFs::default()),
		vfs: None,
		runtime: tokio::runtime::Handle::current(),
		extras: None,
		output_decoding: None,
		term_grace: crate::host::TERM_GRACE,
	})
	.unwrap();
	let mut stdin = tempfile::tempfile().unwrap();
	stdin
		.write_all(c.stdin.unwrap_or_default().as_bytes())
		.unwrap();
	stdin.rewind().unwrap();
	let (out, err) = (tempfile::tempfile().unwrap(), tempfile::tempfile().unwrap());
	let stdio = RunStdio {
		stdin:  Some(stdin),
		stdout: Some(out.try_clone().unwrap()),
		stderr: Some(err.try_clone().unwrap()),
	};
	let args: Vec<String> = c.args.iter().map(|a| quoted(a)).collect();
	let redirect = if merged { " 2>&1" } else { "" };
	let command = format!("{} {}{redirect}", c.shell, args.join(" "));
	let outcome = session
		.run(&command, stdio, CancellationToken::new())
		.await
		.unwrap();
	(fc_names(&read_back(out)), fc_names(&read_back(err)), outcome.status)
}

/// `s` with each name of the file `fc` gives its editor as `bash-fc.N`:
/// bash ends it with random letters, the engine with its pid and a count.
/// The goldens hold it so.
fn fc_names(s: &str) -> String {
	const NAME: &str = "bash-fc.";
	let mut out = String::with_capacity(s.len());
	let mut rest = s;
	while let Some(i) = rest.find(NAME) {
		out.push_str(&rest[..i + NAME.len()]);
		out.push('N');
		let tail = &rest[i + NAME.len()..];
		rest = tail.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '.');
	}
	out.push_str(rest);
	out
}

/// Run case `c` as a nested shell of a shell over the test kit's host, its
/// files at the root, the shell's working directory.
fn run_in_kit(c: &Case, merged: bool) -> (String, String, i32) {
	let mut host = FakeHost::new();
	for (name, text) in c.files {
		host
			.fs
			.add_file(&format!("/{name}"), text.as_bytes(), 0o644);
	}
	if let Some(input) = c.stdin {
		host = host.with_stdin(input.as_bytes());
	}
	let mut rig = Rig::new(host, skeleton_init(c.args));
	let redirect = if merged { " 2>&1" } else { "" };
	let script = format!("{} \"$@\"{redirect}", c.shell);
	let status = rig.run(Script::command(script.into_bytes()), Fault::None);
	(
		fc_names(&String::from_utf8_lossy(&rig.host.stdout.bytes())),
		fc_names(&String::from_utf8_lossy(&rig.host.stderr.bytes())),
		status,
	)
}

/// Where case `c` did not give its goldens, the lines saying so.
fn judge(c: &Case, apart: (String, String, i32), merged: (String, String, i32)) -> Vec<String> {
	let mut wrong = Vec::new();
	if (apart.0.as_str(), apart.1.as_str(), apart.2) != c.apart {
		wrong.push(format!("{}: apart {apart:?}, want {:?}", c.id, c.apart));
	}
	if (merged.0.as_str(), merged.2) != c.merged || !merged.1.is_empty() {
		wrong.push(format!("{}: merged {merged:?}, want {:?}", c.id, c.merged));
	}
	wrong
}

/// Each case of `cases` gives its goldens; the failure lists every case
/// that does not.
async fn check(cases: &[Case]) {
	let mut wrong = Vec::new();
	for c in cases {
		let apart = run_case(c, false).await;
		let merged = run_case(c, true).await;
		wrong.extend(judge(c, apart, merged));
	}
	assert!(wrong.is_empty(), "{} of {} cases:\n{}", wrong.len(), cases.len(), wrong.join("\n"));
}

/// [`check`] over the test kit's host ([`run_in_kit`]).
fn check_in_kit(cases: &[Case]) {
	let mut wrong = Vec::new();
	for c in cases {
		wrong.extend(judge(c, run_in_kit(c, false), run_in_kit(c, true)));
	}
	assert!(wrong.is_empty(), "{} of {} cases:\n{}", wrong.len(), cases.len(), wrong.join("\n"));
}

/// Control: without `-v`, with `set -v` only in a subshell or a pipeline's
/// child, or only in a trap action (whose end puts the echo back off),
/// nothing is echoed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_verbose_no_line_is_echoed() {
	check(&[
		Case {
			id:     "b_c_subshell",
			shell:  "bash",
			args:   &["-c", "(set -v; echo a\necho b)\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "", 0),
			merged: ("a\nb\nc\n", 0),
		},
		Case {
			id:     "b_c_setv_pipeline",
			shell:  "bash",
			args:   &["-c", "set -v | true\necho a"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "", 0),
			merged: ("a\n", 0),
		},
		Case {
			id:     "b3_trap_set_v",
			shell:  "bash",
			args:   &["-c", "trap \"set -v\" USR1\nkill -USR1 $$\necho a\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nhvBc\n", "", 0),
			merged: ("a\nhvBc\n", 0),
		},
		Case {
			id:     "b3_debug_trap_set_v",
			shell:  "bash",
			args:   &["-c", "trap \"set -v\" DEBUG\necho a\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "", 0),
			merged: ("a\nb\n", 0),
		},
		Case {
			id:     "b8_substr_funsub_doc",
			shell:  "bash",
			args:   &[
				"-c",
				"x=abc; echo \"${x:${ case x in x) printf 0;; esac; }:$(cat <<E\n1\nE\n)}\"",
			],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "", 0),
			merged: ("a\n", 0),
		},
	])
	.await;
}

/// bash echoes each line `shell_getc` reads (parse.y:2712): of a `-c`
/// string, a script, standard input, a `.` file, `eval` text and a trap
/// action, before the commands on it run and before their `set -x` trace;
/// `set -v` takes effect from the next line.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_echoes_each_line_as_it_reads_it() {
	check(&[
		Case {
			id:     "b_c_lines",
			shell:  "bash",
			args:   &["-vc", "echo a; echo b\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo a; echo b\necho c\n", 0),
			merged: ("echo a; echo b\na\nb\necho c\nc\n", 0),
		},
		Case {
			id:     "b_c_setv_mid",
			shell:  "bash",
			args:   &["-c", "set -v; echo a\necho b\nset +v\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo b\nset +v\n", 0),
			merged: ("a\necho b\nb\nset +v\nc\n", 0),
		},
		Case {
			id:     "b_c_xtrace",
			shell:  "bash",
			args:   &["-vxc", "echo a\necho b; echo c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo a\n+ echo a\necho b; echo c\n+ echo b\n+ echo c\n", 0),
			merged: ("echo a\n+ echo a\na\necho b; echo c\n+ echo b\nb\n+ echo c\nc\n", 0),
		},
		Case {
			id:     "b_c_setx_after",
			shell:  "bash",
			args:   &["-vc", "set -x\necho a\nset +x\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "set -x\necho a\n+ echo a\nset +x\n+ set +x\necho b\n", 0),
			merged: ("set -x\necho a\n+ echo a\na\nset +x\n+ set +x\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_eval",
			shell:  "bash",
			args:   &["-vc", "eval \"echo e1\necho e2\"\necho after"],
			files:  &[],
			stdin:  None,
			apart:  (
				"e1\ne2\nafter\n",
				"eval \"echo e1\necho e2\"\necho e1\necho e2\necho after\n",
				0,
			),
			merged: ("eval \"echo e1\necho e2\"\necho e1\ne1\necho e2\ne2\necho after\nafter\n", 0),
		},
		Case {
			id:     "b_c_eval_setv",
			shell:  "bash",
			args:   &["-c", "eval 'set -v; echo a\necho b'\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo b\necho c\n", 0),
			merged: ("a\necho b\nb\necho c\nc\n", 0),
		},
		Case {
			id:     "b_c_source",
			shell:  "bash",
			args:   &["-vc", ". ./s.sh\necho after"],
			files:  &[("s.sh", "echo s1\necho s2\n")],
			stdin:  None,
			apart:  ("s1\ns2\nafter\n", ". ./s.sh\necho s1\necho s2\necho after\n", 0),
			merged: (". ./s.sh\necho s1\ns1\necho s2\ns2\necho after\nafter\n", 0),
		},
		Case {
			id:     "b_c_source_setv",
			shell:  "bash",
			args:   &["-c", ". ./s.sh\necho after\necho after2"],
			files:  &[("s.sh", "echo s1\nset -v\necho s2\n")],
			stdin:  None,
			apart:  ("s1\ns2\nafter\nafter2\n", "echo s2\necho after\necho after2\n", 0),
			merged: ("s1\necho s2\ns2\necho after\nafter\necho after2\nafter2\n", 0),
		},
		Case {
			id:     "b_c_alias",
			shell:  "bash",
			args:   &["-vc", "shopt -s expand_aliases\nalias foo='echo aliased'\nfoo\nfoo; foo"],
			files:  &[],
			stdin:  None,
			apart:  (
				"aliased\naliased\naliased\n",
				"shopt -s expand_aliases\nalias foo='echo aliased'\nfoo\nfoo; foo\n",
				0,
			),
			merged: (
				"shopt -s expand_aliases\nalias foo='echo aliased'\nfoo\naliased\nfoo; \
				 foo\naliased\naliased\n",
				0,
			),
		},
		Case {
			id:     "b_c_alias_nl",
			shell:  "bash",
			args:   &[
				"-vc",
				"shopt -s expand_aliases\nalias two='echo one\necho two'\ntwo\necho done",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"one\ntwo\ndone\n",
				"shopt -s expand_aliases\nalias two='echo one\necho two'\ntwo\necho done\n",
				0,
			),
			merged: (
				"shopt -s expand_aliases\nalias two='echo one\necho two'\ntwo\none\ntwo\necho \
				 done\ndone\n",
				0,
			),
		},
		Case {
			id:     "b_c_func",
			shell:  "bash",
			args:   &["-vc", "f() {\n  echo in f\n}\nf; f"],
			files:  &[],
			stdin:  None,
			apart:  ("in f\nin f\n", "f() {\n  echo in f\n}\nf; f\n", 0),
			merged: ("f() {\n  echo in f\n}\nf; f\nin f\nin f\n", 0),
		},
		Case {
			id:     "b_c_func_eval",
			shell:  "bash",
			args:   &["-vc", "f() { eval 'echo ev'; }\nf\nf"],
			files:  &[],
			stdin:  None,
			apart:  ("ev\nev\n", "f() { eval 'echo ev'; }\nf\necho ev\nf\necho ev\n", 0),
			merged: ("f() { eval 'echo ev'; }\nf\necho ev\nev\nf\necho ev\nev\n", 0),
		},
		Case {
			id:     "b_c_backtick",
			shell:  "bash",
			args:   &["-vc", "x=`echo sub\necho sub2`\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("sub sub2\n", "x=`echo sub\necho sub2`\necho $x\n", 0),
			merged: ("x=`echo sub\necho sub2`\necho $x\nsub sub2\n", 0),
		},
		Case {
			id:     "b_c_trap_exit",
			shell:  "bash",
			args:   &["-vc", "trap 'echo bye' EXIT\necho a"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nbye\n", "trap 'echo bye' EXIT\necho a\necho bye\n", 0),
			merged: ("trap 'echo bye' EXIT\necho a\na\necho bye\nbye\n", 0),
		},
		Case {
			id:     "b_c_trap_debug",
			shell:  "bash",
			args:   &["-vc", "trap 'echo dbg' DEBUG\necho a\necho b"],
			files:  &[],
			stdin:  None,
			apart:  (
				"dbg\na\ndbg\nb\n",
				"trap 'echo dbg' DEBUG\necho a\necho dbg\necho b\necho dbg\n",
				0,
			),
			merged: ("trap 'echo dbg' DEBUG\necho a\necho dbg\ndbg\na\necho b\necho dbg\ndbg\nb\n", 0),
		},
		Case {
			id:     "b_c_empty",
			shell:  "bash",
			args:   &["-vc", "echo a\n\n\necho b\n"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "echo a\n\n\necho b\n", 0),
			merged: ("echo a\na\n\n\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_trailing_nl",
			shell:  "bash",
			args:   &["-vc", "echo a\n"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "echo a\n", 0),
			merged: ("echo a\na\n", 0),
		},
		Case {
			id:     "b_c_cont",
			shell:  "bash",
			args:   &["-vc", "echo a \\\nb\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a b\nc\n", "echo a \\\nb\necho c\n", 0),
			merged: ("echo a \\\nb\na b\necho c\nc\n", 0),
		},
		Case {
			id:     "b_c_if",
			shell:  "bash",
			args:   &["-vc", "if true\nthen echo t\nfi\necho after"],
			files:  &[],
			stdin:  None,
			apart:  ("t\nafter\n", "if true\nthen echo t\nfi\necho after\n", 0),
			merged: ("if true\nthen echo t\nfi\nt\necho after\nafter\n", 0),
		},
		Case {
			id:     "b_c_for",
			shell:  "bash",
			args:   &["-vc", "for i in 1 2\ndo\n echo $i\ndone"],
			files:  &[],
			stdin:  None,
			apart:  ("1\n2\n", "for i in 1 2\ndo\n echo $i\ndone\n", 0),
			merged: ("for i in 1 2\ndo\n echo $i\ndone\n1\n2\n", 0),
		},
		Case {
			id:     "b_c_case",
			shell:  "bash",
			args:   &["-vc", "case x in\nx) echo x;;\nesac"],
			files:  &[],
			stdin:  None,
			apart:  ("x\n", "case x in\nx) echo x;;\nesac\n", 0),
			merged: ("case x in\nx) echo x;;\nesac\nx\n", 0),
		},
		Case {
			id:     "b_c_comment",
			shell:  "bash",
			args:   &["-vc", "# a comment\necho a # trailing"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "# a comment\necho a # trailing\n", 0),
			merged: ("# a comment\necho a # trailing\na\n", 0),
		},
		Case {
			id:     "b_c_o_verbose",
			shell:  "bash",
			args:   &["-c", "set -o verbose\necho a\nset +o verbose\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "echo a\nset +o verbose\n", 0),
			merged: ("echo a\na\nset +o verbose\nb\n", 0),
		},
		Case {
			id:     "b_o_verbose_flag",
			shell:  "bash",
			args:   &["-o", "verbose", "-c", "echo a\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "echo a\necho b\n", 0),
			merged: ("echo a\na\necho b\nb\n", 0),
		},
		Case {
			id:     "b_long_verbose",
			shell:  "bash",
			args:   &["--verbose", "-c", "echo a\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "echo a\necho b\n", 0),
			merged: ("echo a\na\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_setv_func",
			shell:  "bash",
			args:   &["-c", "f() { set -v; }\nf; echo a\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "echo b\n", 0),
			merged: ("a\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_dollar_dash",
			shell:  "bash",
			args:   &["-vc", "echo $-"],
			files:  &[],
			stdin:  None,
			apart:  ("hvBc\n", "echo $-\n", 0),
			merged: ("echo $-\nhvBc\n", 0),
		},
		Case {
			id:     "b_c_redirect_stderr",
			shell:  "bash",
			args:   &["-vc", "exec 2>/dev/null\necho a\necho b >&2"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "exec 2>/dev/null\n", 0),
			merged: ("exec 2>/dev/null\na\n", 0),
		},
		Case {
			id:     "b_c_stderr_redirected_cmd",
			shell:  "bash",
			args:   &["-vc", "{ echo a\necho b; } 2>/dev/null\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "{ echo a\necho b; } 2>/dev/null\necho c\n", 0),
			merged: ("{ echo a\necho b; } 2>/dev/null\na\nb\necho c\nc\n", 0),
		},
		Case {
			id:     "b_file",
			shell:  "bash",
			args:   &["-v", "s.sh"],
			files:  &[(
				"s.sh",
				"echo a; echo b\necho c\nx=$(echo sub\necho sub2)\necho $x\ncat <<E\nbody\nE\nf() {\n \
				 echo in f\n}\nf; f\n",
			)],
			stdin:  None,
			apart:  (
				"a\nb\nc\nsub sub2\nbody\nin f\nin f\n",
				"echo a; echo b\necho c\nx=$(echo sub\necho $x\ncat <<E\nbody\nE\nf() {\n echo in \
				 f\n}\nf; f\n",
				0,
			),
			merged: (
				"echo a; echo b\na\nb\necho c\nc\nx=$(echo sub\necho $x\nsub sub2\ncat \
				 <<E\nbody\nE\nbody\nf() {\n echo in f\n}\nf; f\nin f\nin f\n",
				0,
			),
		},
		Case {
			id:     "b_file_x",
			shell:  "bash",
			args:   &["-vx", "s.sh"],
			files:  &[(
				"s.sh",
				"echo a; echo b\necho c\nx=$(echo sub\necho sub2)\necho $x\ncat <<E\nbody\nE\nf() {\n \
				 echo in f\n}\nf; f\n",
			)],
			stdin:  None,
			apart:  (
				"a\nb\nc\nsub sub2\nbody\nin f\nin f\n",
				"echo a; echo b\n+ echo a\n+ echo b\necho c\n+ echo c\nx=$(echo sub\n++ echo sub\n++ \
				 echo sub2\n+ x=$'sub\\nsub2'\necho $x\n+ echo sub sub2\ncat <<E\nbody\nE\n+ cat\nf() \
				 {\n echo in f\n}\nf; f\n+ f\n+ echo in f\n+ f\n+ echo in f\n",
				0,
			),
			merged: (
				"echo a; echo b\n+ echo a\na\n+ echo b\nb\necho c\n+ echo c\nc\nx=$(echo sub\n++ echo \
				 sub\n++ echo sub2\n+ x=$'sub\\nsub2'\necho $x\n+ echo sub sub2\nsub sub2\ncat \
				 <<E\nbody\nE\n+ cat\nbody\nf() {\n echo in f\n}\nf; f\n+ f\n+ echo in f\nin f\n+ \
				 f\n+ echo in f\nin f\n",
				0,
			),
		},
		Case {
			id:     "b_file_setv",
			shell:  "bash",
			args:   &["s.sh"],
			files:  &[("s.sh", "echo a\nset -v\necho b\nset +v\necho c\n")],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo b\nset +v\n", 0),
			merged: ("a\necho b\nb\nset +v\nc\n", 0),
		},
		Case {
			id:     "b_file_noeol",
			shell:  "bash",
			args:   &["-v", "s.sh"],
			files:  &[("s.sh", "echo a\necho b")],
			stdin:  None,
			apart:  ("a\nb\n", "echo a\necho b\n", 0),
			merged: ("echo a\na\necho b\nb\n", 0),
		},
		Case {
			id:     "b_stdin",
			shell:  "bash",
			args:   &["-v"],
			files:  &[],
			stdin:  Some(
				"echo a; echo b\necho c\nx=$(echo sub\necho sub2)\necho $x\ncat <<E\nbody\nE\nf() {\n \
				 echo in f\n}\nf; f\n",
			),
			apart:  (
				"a\nb\nc\nsub sub2\nbody\nin f\nin f\n",
				"echo a; echo b\necho c\nx=$(echo sub\necho $x\ncat <<E\nbody\nE\nf() {\n echo in \
				 f\n}\nf; f\n",
				0,
			),
			merged: (
				"echo a; echo b\na\nb\necho c\nc\nx=$(echo sub\necho $x\nsub sub2\ncat \
				 <<E\nbody\nE\nbody\nf() {\n echo in f\n}\nf; f\nin f\nin f\n",
				0,
			),
		},
		Case {
			id:     "b_stdin_s",
			shell:  "bash",
			args:   &["-vs"],
			files:  &[],
			stdin:  Some("echo a\necho b\n"),
			apart:  ("a\nb\n", "echo a\necho b\n", 0),
			merged: ("echo a\na\necho b\nb\n", 0),
		},
		Case {
			id:     "b_stdin_setv",
			shell:  "bash",
			args:   &[],
			files:  &[],
			stdin:  Some("echo a\nset -v\necho b\n"),
			apart:  ("a\nb\n", "echo b\n", 0),
			merged: ("a\necho b\nb\n", 0),
		},
		Case {
			id:     "b_stdin_read",
			shell:  "bash",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("read x\nhello\necho got $x\n"),
			apart:  ("got hello\n", "read x\necho got $x\n", 0),
			merged: ("read x\necho got $x\ngot hello\n", 0),
		},
		Case {
			id:     "b_c_arith_ml",
			shell:  "bash",
			args:   &["-vc", "echo $((1 +\n2))\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("3\nb\n", "echo $((1 +\n2))\necho b\n", 0),
			merged: ("echo $((1 +\n2))\n3\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_subshell_eval",
			shell:  "bash",
			args:   &["-vc", "(eval 'echo hi')\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("hi\nb\n", "(eval 'echo hi')\necho hi\necho b\n", 0),
			merged: ("(eval 'echo hi')\necho hi\nhi\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_pipeline_eval",
			shell:  "bash",
			args:   &["-vc", "eval 'echo hi' | cat\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("hi\nb\n", "eval 'echo hi' | cat\necho hi\necho b\n", 0),
			merged: ("eval 'echo hi' | cat\necho hi\nhi\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_source_redirect",
			shell:  "bash",
			args:   &["-vc", ". ./s.sh 2>/dev/null\necho after"],
			files:  &[("s.sh", "echo s1\n")],
			stdin:  None,
			apart:  ("s1\nafter\n", ". ./s.sh 2>/dev/null\necho after\n", 0),
			merged: (". ./s.sh 2>/dev/null\ns1\necho after\nafter\n", 0),
		},
		Case {
			id:     "b_c_eval_redirect",
			shell:  "bash",
			args:   &["-vc", "eval 'echo a' 2>/dev/null\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "eval 'echo a' 2>/dev/null\necho b\n", 0),
			merged: ("eval 'echo a' 2>/dev/null\na\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_eval_x",
			shell:  "bash",
			args:   &["-vxc", "eval 'echo a'\necho b"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nb\n",
				"eval 'echo a'\n+ eval 'echo a'\necho a\n++ echo a\necho b\n+ echo b\n",
				0,
			),
			merged: ("eval 'echo a'\n+ eval 'echo a'\necho a\n++ echo a\na\necho b\n+ echo b\nb\n", 0),
		},
		Case {
			id:     "b_c_source_x",
			shell:  "bash",
			args:   &["-vxc", ". ./s.sh\necho b"],
			files:  &[("s.sh", "echo s1\n")],
			stdin:  None,
			apart:  ("s1\nb\n", ". ./s.sh\n+ . ./s.sh\necho s1\n++ echo s1\necho b\n+ echo b\n", 0),
			merged: (". ./s.sh\n+ . ./s.sh\necho s1\n++ echo s1\ns1\necho b\n+ echo b\nb\n", 0),
		},
		Case {
			id:     "b_c_func_setv_eval",
			shell:  "bash",
			args:   &["-c", "f() { set -v; eval 'echo e'; }\nf\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("e\nb\n", "echo e\necho b\n", 0),
			merged: ("echo e\ne\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_setv_eval_same_line",
			shell:  "bash",
			args:   &["-c", "set -v; eval 'echo e'\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("e\nb\n", "echo e\necho b\n", 0),
			merged: ("echo e\ne\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_backtick_rest",
			shell:  "bash",
			args:   &["-vc", "x=`echo a\necho b`; echo after\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("after\nc\n", "x=`echo a\necho b`; echo after\necho c\n", 0),
			merged: ("x=`echo a\necho b`; echo after\nafter\necho c\nc\n", 0),
		},
		Case {
			id:     "b_c_func_multi_then",
			shell:  "bash",
			args:   &["-vc", "f() {\n echo in\n}; f\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("in\nb\n", "f() {\n echo in\n}; f\necho b\n", 0),
			merged: ("f() {\n echo in\n}; f\nin\necho b\nb\n", 0),
		},
		Case {
			id:     "b_stdin_noeol",
			shell:  "bash",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("echo a\necho b"),
			apart:  ("a\nb\n", "echo a\necho b\n", 0),
			merged: ("echo a\na\necho b\nb\n", 0),
		},
		Case {
			id:     "b_c_trap_x",
			shell:  "bash",
			args:   &["-vxc", "trap 'echo t' EXIT\necho a"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nt\n",
				"trap 'echo t' EXIT\n+ trap 'echo t' EXIT\necho a\n+ echo a\necho t\n+ echo t\n",
				0,
			),
			merged: (
				"trap 'echo t' EXIT\n+ trap 'echo t' EXIT\necho a\n+ echo a\na\necho t\n+ echo t\nt\n",
				0,
			),
		},
	])
	.await;
}

/// A here-document's lines are echoed as `make_here_document` reads them
/// (`make_cmd.c:584`): joined at an unquoted `\`-newline, with `<<-`'s tabs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_echoes_here_documents_as_it_reads_them() {
	check(&[
		Case {
			id:     "b_c_heredoc",
			shell:  "bash",
			args:   &["-vc", "cat <<E\nbody $X\nE\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("body \ndone\n", "cat <<E\nbody $X\nE\necho done\n", 0),
			merged: ("cat <<E\nbody $X\nE\nbody \necho done\ndone\n", 0),
		},
		Case {
			id:     "b_c_heredoc_q",
			shell:  "bash",
			args:   &["-vc", "cat <<-'E'\n\tbody $X\n\tE\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("body $X\ndone\n", "cat <<-'E'\n\tbody $X\n\tE\necho done\n", 0),
			merged: ("cat <<-'E'\n\tbody $X\n\tE\nbody $X\necho done\ndone\n", 0),
		},
		Case {
			id:     "b_c_two_heredocs",
			shell:  "bash",
			args:   &["-vc", "cat <<A; cat <<B\none\nA\ntwo\nB\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("one\ntwo\ndone\n", "cat <<A; cat <<B\none\nA\ntwo\nB\necho done\n", 0),
			merged: ("cat <<A; cat <<B\none\nA\ntwo\nB\none\ntwo\necho done\ndone\n", 0),
		},
		Case {
			id:     "b_c_heredoc_dash_x",
			shell:  "bash",
			args:   &["-vxc", "cat <<E\nb1\nE\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("b1\ndone\n", "cat <<E\nb1\nE\n+ cat\necho done\n+ echo done\n", 0),
			merged: ("cat <<E\nb1\nE\n+ cat\nb1\necho done\n+ echo done\ndone\n", 0),
		},
		Case {
			id:     "b_c_heredoc_then_cmd",
			shell:  "bash",
			args:   &["-vc", "cat <<E; echo same\nb1\nE\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("b1\nsame\ndone\n", "cat <<E; echo same\nb1\nE\necho done\n", 0),
			merged: ("cat <<E; echo same\nb1\nE\nb1\nsame\necho done\ndone\n", 0),
		},
		Case {
			id:     "b_c_heredoc_eof",
			shell:  "bash",
			args:   &["-vc", "cat <<E\nb1"],
			files:  &[],
			stdin:  None,
			apart:  (
				"b1\n",
				"cat <<E\nb1\nbash: line 2: warning: here-document at line 1 delimited by end-of-file \
				 (wanted `E')\n",
				0,
			),
			merged: (
				"cat <<E\nb1\nbash: line 2: warning: here-document at line 1 delimited by end-of-file \
				 (wanted `E')\nb1\n",
				0,
			),
		},
		Case {
			id:     "b_stdin_heredoc",
			shell:  "bash",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("cat <<E\nb1\nE\necho done\n"),
			apart:  ("b1\ndone\n", "cat <<E\nb1\nE\necho done\n", 0),
			merged: ("cat <<E\nb1\nE\nb1\necho done\ndone\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_cont",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<E\na \\\nb\nE\n)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("a b\n", "x=$(cat <<E\na b\nE\na b\nE\necho $x\n", 0),
			merged: ("x=$(cat <<E\na b\nE\na b\nE\necho $x\na b\n", 0),
		},
	])
	.await;
}

/// A line that starts inside `$( )`, `${ }`, `<( )` or `>( )` is read while
/// `parse_comsub` has set `shell_eof_token`, and is not echoed; lines inside
/// backquotes and `$(( ))` are.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_echoes_no_line_inside_a_command_substitution() {
	check(&[
		Case {
			id:     "b_c_comsub",
			shell:  "bash",
			args:   &["-vc", "x=$(echo sub\necho sub2)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("sub sub2\n", "x=$(echo sub\necho $x\n", 0),
			merged: ("x=$(echo sub\necho $x\nsub sub2\n", 0),
		},
		Case {
			id:     "b_c_comsub_x",
			shell:  "bash",
			args:   &["-vxc", "x=$(echo sub\necho sub2)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  (
				"sub sub2\n",
				"x=$(echo sub\n++ echo sub\n++ echo sub2\n+ x=$'sub\\nsub2'\necho $x\n+ echo sub \
				 sub2\n",
				0,
			),
			merged: (
				"x=$(echo sub\n++ echo sub\n++ echo sub2\n+ x=$'sub\\nsub2'\necho $x\n+ echo sub \
				 sub2\nsub sub2\n",
				0,
			),
		},
		Case {
			id:     "b_c_procsub",
			shell:  "bash",
			args:   &["-vc", "cat <(echo p\necho q)\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("p\nq\ndone\n", "cat <(echo p\necho done\n", 0),
			merged: ("cat <(echo p\np\nq\necho done\ndone\n", 0),
		},
		Case {
			id:     "b_c_comsub_dq",
			shell:  "bash",
			args:   &["-vc", "x=\"$(echo a\necho b)\"\necho \"$x\""],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "x=\"$(echo a\necho \"$x\"\n", 0),
			merged: ("x=\"$(echo a\necho \"$x\"\na\nb\n", 0),
		},
		Case {
			id:     "b_c_comsub_rest",
			shell:  "bash",
			args:   &["-vc", "x=$(echo a\necho b); echo after\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("after\nc\n", "x=$(echo a\necho c\n", 0),
			merged: ("x=$(echo a\nafter\necho c\nc\n", 0),
		},
		Case {
			id:     "b_c_comsub_nested_nl",
			shell:  "bash",
			args:   &["-vc", "x=$(echo $(echo a\necho b)\necho c)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("a b c\n", "x=$(echo $(echo a\necho $x\n", 0),
			merged: ("x=$(echo $(echo a\necho $x\na b c\n", 0),
		},
		Case {
			id:     "b_c_procsub_ml",
			shell:  "bash",
			args:   &["-vc", "cat <(echo p\necho q) <(echo r)\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("p\nq\nr\ndone\n", "cat <(echo p\necho done\n", 0),
			merged: ("cat <(echo p\np\nq\nr\necho done\ndone\n", 0),
		},
		Case {
			id:     "b_c_alias_comsub",
			shell:  "bash",
			args:   &[
				"-vc",
				"shopt -s expand_aliases\nalias a1='x=$(echo in'\na1\necho more)\necho $x",
			],
			files:  &[],
			stdin:  None,
			apart:  ("in more\n", "shopt -s expand_aliases\nalias a1='x=$(echo in'\na1\necho $x\n", 0),
			merged: ("shopt -s expand_aliases\nalias a1='x=$(echo in'\na1\necho $x\nin more\n", 0),
		},
		Case {
			id:     "b_stdin_comsub",
			shell:  "bash",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("x=$(echo a\necho b)\necho $x\n"),
			apart:  ("a b\n", "x=$(echo a\necho $x\n", 0),
			merged: ("x=$(echo a\necho $x\na b\n", 0),
		},
		Case {
			id:     "b8_unterminated_comsub",
			shell:  "bash",
			args:   &["-vc", "x=$(\necho in\necho also"],
			files:  &[],
			stdin:  None,
			apart:  ("", "x=$(\nbash: -c: line 4: unexpected EOF while looking for matching `)'\n", 2),
			merged: ("x=$(\nbash: -c: line 4: unexpected EOF while looking for matching `)'\n", 2),
		},
		Case {
			id:     "b8_unterminated_funsub",
			shell:  "bash",
			args:   &["-vc", "x=${ \necho in\necho also"],
			files:  &[],
			stdin:  None,
			apart:  (
				"",
				"x=${ \nbash: -c: line 4: unexpected EOF while looking for matching `}'\n",
				2,
			),
			merged: ("x=${ \nbash: -c: line 4: unexpected EOF while looking for matching `}'\n", 2),
		},
		Case {
			id:     "b8_unterminated_procsub",
			shell:  "bash",
			args:   &["-vc", "cat <(\necho in\necho also"],
			files:  &[],
			stdin:  None,
			apart:  (
				"",
				"cat <(\nbash: -c: line 4: unexpected EOF while looking for matching `)'\n",
				2,
			),
			merged: ("cat <(\nbash: -c: line 4: unexpected EOF while looking for matching `)'\n", 2),
		},
	])
	.await;
}

/// Blank and comment lines after the last command are echoed as the input
/// ends, and a syntax error stops the echo at the line the parser reached.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_echoes_the_lines_read_to_the_end_of_the_input() {
	check(&[
		Case {
			id:     "b_c_trailing_2nl",
			shell:  "bash",
			args:   &["-vc", "echo a\n\n"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "echo a\n\n", 0),
			merged: ("echo a\na\n\n", 0),
		},
		Case {
			id:     "b_file_trailing_blank",
			shell:  "bash",
			args:   &["-v", "s.sh"],
			files:  &[("s.sh", "echo a\n\n")],
			stdin:  None,
			apart:  ("a\n", "echo a\n\n", 0),
			merged: ("echo a\na\n\n", 0),
		},
		Case {
			id:     "b_file_comment_end",
			shell:  "bash",
			args:   &["-v", "s.sh"],
			files:  &[("s.sh", "echo a\n# end\n")],
			stdin:  None,
			apart:  ("a\n", "echo a\n# end\n", 0),
			merged: ("echo a\na\n# end\n", 0),
		},
		Case {
			id:     "b_stdin_trailing_blank",
			shell:  "bash",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("echo a\n\n"),
			apart:  ("a\n", "echo a\n\n", 0),
			merged: ("echo a\na\n\n", 0),
		},
		Case {
			id:     "b_c_syntax_err",
			shell:  "bash",
			args:   &["-vc", "echo a\necho (\necho b"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\n",
				"echo a\necho (\nbash: -c: line 2: syntax error near unexpected token \
				 `newline'\nbash: -c: line 2: `echo ('\n",
				2,
			),
			merged: (
				"echo a\na\necho (\nbash: -c: line 2: syntax error near unexpected token \
				 `newline'\nbash: -c: line 2: `echo ('\n",
				2,
			),
		},
		Case {
			id:     "b_c_syntax_err_mid",
			shell:  "bash",
			args:   &["-vc", "echo a; if\necho b"],
			files:  &[],
			stdin:  None,
			apart:  (
				"",
				"echo a; if\necho b\nbash: -c: line 3: syntax error: unexpected end of file from `if' \
				 command on line 1\n",
				2,
			),
			merged: (
				"echo a; if\necho b\nbash: -c: line 3: syntax error: unexpected end of file from `if' \
				 command on line 1\n",
				2,
			),
		},
	])
	.await;
}

/// The child of `$( )` and of `<( )` runs with `set -v` off (subst.c:7347,
/// 6437): its `$-` lacks `v`, its `eval` and `.` text is not echoed, and a
/// `set -v` in it echoes the lines it reads after.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_substitution_children_start_with_verbose_off() {
	check(&[
		Case {
			id:     "b_c_comsub_dash",
			shell:  "bash",
			args:   &["-vc", "echo $(echo $-)"],
			files:  &[],
			stdin:  None,
			apart:  ("hBc\n", "echo $(echo $-)\n", 0),
			merged: ("echo $(echo $-)\nhBc\n", 0),
		},
		Case {
			id:     "b_c_procsub_dash",
			shell:  "bash",
			args:   &["-vc", "cat <(echo $-)"],
			files:  &[],
			stdin:  None,
			apart:  ("hBc\n", "cat <(echo $-)\n", 0),
			merged: ("cat <(echo $-)\nhBc\n", 0),
		},
		Case {
			id:     "b_c_comsub_setv",
			shell:  "bash",
			args:   &["-c", "x=$(set -v\necho in)\necho $x\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("in\nb\n", "echo in\n", 0),
			merged: ("echo in\nin\nb\n", 0),
		},
		Case {
			id:     "b_c_comsub_eval",
			shell:  "bash",
			args:   &["-vc", "x=$(eval 'echo hi')\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("hi\n", "x=$(eval 'echo hi')\necho $x\n", 0),
			merged: ("x=$(eval 'echo hi')\necho $x\nhi\n", 0),
		},
		Case {
			id:     "b_c_comsub_source",
			shell:  "bash",
			args:   &["-vc", "x=$(. ./s.sh)\necho $x"],
			files:  &[("s.sh", "echo s1\n")],
			stdin:  None,
			apart:  ("s1\n", "x=$(. ./s.sh)\necho $x\n", 0),
			merged: ("x=$(. ./s.sh)\necho $x\ns1\n", 0),
		},
		Case {
			id:     "b3_funsub_comsub_child",
			shell:  "bash",
			args:   &["-c", "x=${ set -v; }\ny=$(echo $-)\necho $y\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("hBc\nhBc\n", "y=$(echo $-)\necho $y\necho $-\n", 0),
			merged: ("y=$(echo $-)\necho $y\nhBc\necho $-\nhBc\n", 0),
		},
	])
	.await;
}

/// `${ }` runs with `set -v` off and puts back only `verbose_flag` as it
/// ends (subst.c:7010): the echo stays as the body left it, so later lines
/// are not echoed while `$-` shows `v`, until `set -v` again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_funsub_restores_the_flag_but_not_the_echo() {
	check(&[
		Case {
			id:     "b_c_funsub",
			shell:  "bash",
			args:   &["-vc", "x=${ echo f1\necho f2; }\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("f1 f2\n", "x=${ echo f1\n", 0),
			merged: ("x=${ echo f1\nf1 f2\n", 0),
		},
		Case {
			id:     "b_c_funsub_nl",
			shell:  "bash",
			args:   &["-vc", "x=${\necho a; }\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "x=${\n", 0),
			merged: ("x=${\na\n", 0),
		},
		Case {
			id:     "b_c_funsub_after",
			shell:  "bash",
			args:   &["-vc", "x=${ :; }\necho a\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "x=${ :; }\n", 0),
			merged: ("x=${ :; }\na\nb\n", 0),
		},
		Case {
			id:     "b_c_funsub_dash",
			shell:  "bash",
			args:   &["-vc", "x=${ echo $-; }; echo $x"],
			files:  &[],
			stdin:  None,
			apart:  ("hBc\n", "x=${ echo $-; }; echo $x\n", 0),
			merged: ("x=${ echo $-; }; echo $x\nhBc\n", 0),
		},
		Case {
			id:     "b3_funsub_set_v_off",
			shell:  "bash",
			args:   &["-c", "x=${ set -v; }\necho a\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nhBc\n", "echo a\necho $-\n", 0),
			merged: ("echo a\na\necho $-\nhBc\n", 0),
		},
		Case {
			id:     "b3_funsub_set_v_on",
			shell:  "bash",
			args:   &["-vc", "x=${ set -v; }\necho a\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nhvBc\n", "x=${ set -v; }\necho a\necho $-\n", 0),
			merged: ("x=${ set -v; }\necho a\na\necho $-\nhvBc\n", 0),
		},
		Case {
			id:     "b3_funsub_stop",
			shell:  "bash",
			args:   &["-vc", "x=${ :; }\necho a\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\n", "x=${ :; }\n", 0),
			merged: ("x=${ :; }\na\nb\n", 0),
		},
		Case {
			id:     "b3_funsub_dash",
			shell:  "bash",
			args:   &["-vc", "x=${ echo $-; }; echo $x"],
			files:  &[],
			stdin:  None,
			apart:  ("hBc\n", "x=${ echo $-; }; echo $x\n", 0),
			merged: ("x=${ echo $-; }; echo $x\nhBc\n", 0),
		},
		Case {
			id:     "b3_funsub_then_set_v",
			shell:  "bash",
			args:   &["-vc", "x=${ :; }\necho a\nset -v\necho b\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nhvBc\n", "x=${ :; }\necho b\necho $-\n", 0),
			merged: ("x=${ :; }\na\necho b\nb\necho $-\nhvBc\n", 0),
		},
		Case {
			id:     "b3_funsub_subshell",
			shell:  "bash",
			args:   &["-vc", "x=${ :; }\n(eval \"echo in\")\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("in\nhvBc\n", "x=${ :; }\n", 0),
			merged: ("x=${ :; }\nin\nhvBc\n", 0),
		},
		Case {
			id:     "b3_funsub_eval",
			shell:  "bash",
			args:   &["-vc", "x=${ :; }\neval \"echo ev\"\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("ev\nhvBc\n", "x=${ :; }\n", 0),
			merged: ("x=${ :; }\nev\nhvBc\n", 0),
		},
		Case {
			id:     "b3_local_dash",
			shell:  "bash",
			args:   &["-vc", "f() { local -; set +v; }\nx=${ :; }\nf\necho a\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nhvBc\n", "f() { local -; set +v; }\nx=${ :; }\necho a\necho $-\n", 0),
			merged: ("f() { local -; set +v; }\nx=${ :; }\necho a\na\necho $-\nhvBc\n", 0),
		},
	])
	.await;
}

/// A trap action saves and restores the parser's state, which holds the
/// echo (trap.c:1162): a `set -v` or `set +v` in it changes `$-` for the
/// shell but not whether it echoes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_trap_action_restores_the_echo_but_not_the_flag() {
	check(&[
		Case {
			id:     "b3_trap_unset_v",
			shell:  "bash",
			args:   &["-vc", "trap \"set +v\" USR1\nkill -USR1 $$\necho a\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nhBc\n", "trap \"set +v\" USR1\nkill -USR1 $$\nset +v\necho a\necho $-\n", 0),
			merged: ("trap \"set +v\" USR1\nkill -USR1 $$\nset +v\necho a\na\necho $-\nhBc\n", 0),
		},
		Case {
			id:     "b3_funsub_in_trap",
			shell:  "bash",
			args:   &["-vc", "trap 'x=${ :; }' USR1\nkill -USR1 $$\necho a\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nhvBc\n",
				"trap 'x=${ :; }' USR1\nkill -USR1 $$\nx=${ :; }\necho a\necho $-\n",
				0,
			),
			merged: ("trap 'x=${ :; }' USR1\nkill -USR1 $$\nx=${ :; }\necho a\na\necho $-\nhvBc\n", 0),
		},
		Case {
			id:     "b3_trap_funsub_set_v",
			shell:  "bash",
			args:   &["-vc", "trap 'x=${ set +v; }' USR1\nkill -USR1 $$\necho a\necho $-"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nhvBc\n",
				"trap 'x=${ set +v; }' USR1\nkill -USR1 $$\nx=${ set +v; }\necho a\necho $-\n",
				0,
			),
			merged: (
				"trap 'x=${ set +v; }' USR1\nkill -USR1 $$\nx=${ set +v; }\necho a\na\necho $-\nhvBc\n",
				0,
			),
		},
	])
	.await;
}

/// Each expansion of a `$( )`, `${ }` or `<( )` parses its text again in the
/// shell (`xparse_dolparen`), and `make_here_document` echoes each
/// here-document in it with its delimiter line: once per run, twice in
/// double quotes (`string_extract_double_quoted` parses it first); a
/// backquote's text is not parsed again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_echoes_a_comsub_here_document_each_time_it_expands() {
	check(&[
		Case {
			id:     "b_c_comsub_heredoc",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<E\nbody\nE\n)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=$(cat <<E\nbody\nE\nbody\nE\necho $x\n", 0),
			merged: ("x=$(cat <<E\nbody\nE\nbody\nE\necho $x\nbody\n", 0),
		},
		Case {
			id:     "b_file_comsub_heredoc",
			shell:  "bash",
			args:   &["-v", "s.sh"],
			files:  &[("s.sh", "x=$(cat <<E\nbody\nE\n)\necho $x\n")],
			stdin:  None,
			apart:  ("body\n", "x=$(cat <<E\nbody\nE\nbody\nE\necho $x\n", 0),
			merged: ("x=$(cat <<E\nbody\nE\nbody\nE\necho $x\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<E\nbody\nE\n)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=$(cat <<E\nbody\nE\nbody\nE\necho $x\n", 0),
			merged: ("x=$(cat <<E\nbody\nE\nbody\nE\necho $x\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_loop",
			shell:  "bash",
			args:   &["-vc", "for i in 1 2; do x=$(cat <<E\nb$i\nE\n); echo $x; done"],
			files:  &[],
			stdin:  None,
			apart:  ("b1\nb2\n", "for i in 1 2; do x=$(cat <<E\nb$i\nE\nb$i\nE\nb$i\nE\n", 0),
			merged: ("for i in 1 2; do x=$(cat <<E\nb$i\nE\nb$i\nE\nb1\nb$i\nE\nb2\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_dash",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<-E\n\tbody\n\tE\n)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=$(cat <<-E\n\tbody\n\tE\nbody\nE\necho $x\n", 0),
			merged: ("x=$(cat <<-E\n\tbody\n\tE\nbody\nE\necho $x\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_quoted",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<'E'\n$HOME\nE\n)\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("done\n", "x=$(cat <<'E'\n$HOME\nE\n$HOME\nE\necho done\n", 0),
			merged: ("x=$(cat <<'E'\n$HOME\nE\n$HOME\nE\necho done\ndone\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_two",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<E; cat <<F\n1\nE\n2\nF\n)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("1 2\n", "x=$(cat <<E; cat <<F\n1\nE\n2\nF\n1\nE\n2\nF\necho $x\n", 0),
			merged: ("x=$(cat <<E; cat <<F\n1\nE\n2\nF\n1\nE\n2\nF\necho $x\n1 2\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_dq",
			shell:  "bash",
			args:   &["-vc", "x=\"$(cat <<E\nbody\nE\n)\"\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=\"$(cat <<E\nbody\nE\nbody\nE\nbody\nE\necho $x\n", 0),
			merged: ("x=\"$(cat <<E\nbody\nE\nbody\nE\nbody\nE\necho $x\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_nested",
			shell:  "bash",
			args:   &["-vc", "x=$(echo $(cat <<E\nin\nE\n))\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("in\n", "x=$(echo $(cat <<E\nin\nE\nin\nE\necho $x\n", 0),
			merged: ("x=$(echo $(cat <<E\nin\nE\nin\nE\necho $x\nin\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_func",
			shell:  "bash",
			args:   &["-vc", "f() { x=$(cat <<E\nbody\nE\n); echo $x; }\nf\nf"],
			files:  &[],
			stdin:  None,
			apart:  ("body\nbody\n", "f() { x=$(cat <<E\nbody\nE\nf\nbody\nE\nf\nbody\nE\n", 0),
			merged: ("f() { x=$(cat <<E\nbody\nE\nf\nbody\nE\nbody\nf\nbody\nE\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_sameline",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<E\nbody\nE\n); echo $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=$(cat <<E\nbody\nE\nbody\nE\n", 0),
			merged: ("x=$(cat <<E\nbody\nE\nbody\nE\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_eval",
			shell:  "bash",
			args:   &["-vc", "eval 'x=$(cat <<E\nbody\nE\n)'\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  (
				"body\n",
				"eval 'x=$(cat <<E\nbody\nE\n)'\nx=$(cat <<E\nbody\nE\nbody\nE\necho $x\n",
				0,
			),
			merged: (
				"eval 'x=$(cat <<E\nbody\nE\n)'\nx=$(cat <<E\nbody\nE\nbody\nE\necho $x\nbody\n",
				0,
			),
		},
		Case {
			id:     "b3_comsub_doc_empty",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<E\nE\n)\necho \"[$x]\""],
			files:  &[],
			stdin:  None,
			apart:  ("[]\n", "x=$(cat <<E\nE\nE\necho \"[$x]\"\n", 0),
			merged: ("x=$(cat <<E\nE\nE\necho \"[$x]\"\n[]\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_off",
			shell:  "bash",
			args:   &["-vc", "set +v\nx=$(cat <<E\nbody\nE\n)\nset -v\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "set +v\necho $x\n", 0),
			merged: ("set +v\necho $x\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_funsub_off",
			shell:  "bash",
			args:   &["-vc", "x=${ :; }\ny=$(cat <<E\nbody\nE\n)\necho $y"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=${ :; }\n", 0),
			merged: ("x=${ :; }\nbody\n", 0),
		},
		Case {
			id:     "b3_funsub_doc",
			shell:  "bash",
			args:   &["-vc", "x=${ cat <<E\nbody\nE\n}\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=${ cat <<E\nbody\nE\nbody\nE\n", 0),
			merged: ("x=${ cat <<E\nbody\nE\nbody\nE\nbody\n", 0),
		},
		Case {
			id:     "b3_procsub_doc",
			shell:  "bash",
			args:   &["-vc", "cat <(cat <<E\nbody\nE\n)\necho b"],
			files:  &[],
			stdin:  None,
			apart:  ("body\nb\n", "cat <(cat <<E\nbody\nE\nbody\nE\necho b\n", 0),
			merged: ("cat <(cat <<E\nbody\nE\nbody\nE\nbody\necho b\nb\n", 0),
		},
		Case {
			id:     "b3_backtick_doc",
			shell:  "bash",
			args:   &["-vc", "x=`cat <<E\nbody\nE\n`\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=`cat <<E\nbody\nE\n`\necho $x\n", 0),
			merged: ("x=`cat <<E\nbody\nE\n`\necho $x\nbody\n", 0),
		},
		Case {
			id:     "b3_comsub_doc_nul_noeol",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<E\nbody\nE)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  (
				"body\n",
				"x=$(cat <<E\nbody\nE)\nbash: line 3: warning: here-document at line 1 delimited by \
				 end-of-file (wanted `E')\nbody\nE\necho $x\n",
				0,
			),
			merged: (
				"x=$(cat <<E\nbody\nE)\nbash: line 3: warning: here-document at line 1 delimited by \
				 end-of-file (wanted `E')\nbody\nE\necho $x\nbody\n",
				0,
			),
		},
		Case {
			id:     "b4_funsub_doc_dq",
			shell:  "bash",
			args:   &["-vc", "x=\"${ cat <<E\nbody\nE\n}\"\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=\"${ cat <<E\nbody\nE\nbody\nE\nbody\nE\n", 0),
			merged: ("x=\"${ cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\n", 0),
		},
		Case {
			id:     "b4_valsub_doc",
			shell:  "bash",
			args:   &["-vc", "x=${| REPLY=$(cat <<E\nbody\nE\n); }\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("body\n", "x=${| REPLY=$(cat <<E\nbody\nE\nbody\nE\n", 0),
			merged: ("x=${| REPLY=$(cat <<E\nbody\nE\nbody\nE\nbody\n", 0),
		},
		Case {
			id:     "b4_comsub_doc_word_dq",
			shell:  "bash",
			args:   &["-vc", "echo \"$(cat <<E\nbody\nE\n)\"\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("body\ndone\n", "echo \"$(cat <<E\nbody\nE\nbody\nE\nbody\nE\necho done\n", 0),
			merged: ("echo \"$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\necho done\ndone\n", 0),
		},
		Case {
			id:     "b4_comsub_doc_word",
			shell:  "bash",
			args:   &["-vc", "echo $(cat <<E\nbody\nE\n)\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("body\ndone\n", "echo $(cat <<E\nbody\nE\nbody\nE\necho done\n", 0),
			merged: ("echo $(cat <<E\nbody\nE\nbody\nE\nbody\necho done\ndone\n", 0),
		},
		Case {
			id:     "b4_procsub_doc_loop",
			shell:  "bash",
			args:   &["-vc", "for i in 1 2; do cat <(cat <<E\nb$i\nE\n); done"],
			files:  &[],
			stdin:  None,
			apart:  ("b1\nb2\n", "for i in 1 2; do cat <(cat <<E\nb$i\nE\nb$i\nE\nb$i\nE\n", 0),
			merged: ("for i in 1 2; do cat <(cat <<E\nb$i\nE\nb$i\nE\nb1\nb$i\nE\nb2\n", 0),
		},
		Case {
			id:     "b4_comsub_doc_x",
			shell:  "bash",
			args:   &["-vxc", "x=$(cat <<E\nbody\nE\n)\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  (
				"body\n",
				"x=$(cat <<E\nbody\nE\nbody\nE\n++ cat\n+ x=body\necho $x\n+ echo body\n",
				0,
			),
			merged: (
				"x=$(cat <<E\nbody\nE\nbody\nE\n++ cat\n+ x=body\necho $x\n+ echo body\nbody\n",
				0,
			),
		},
		Case {
			id:     "b4_comsub_doc_dash_q",
			shell:  "bash",
			args:   &["-vc", "x=$(cat <<-'E'\n\t$a\n\tE\n)\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("done\n", "x=$(cat <<-'E'\n\t$a\n\tE\n$a\nE\necho done\n", 0),
			merged: ("x=$(cat <<-'E'\n\t$a\n\tE\n$a\nE\necho done\ndone\n", 0),
		},
		Case {
			id:     "b4_funsub_doc_loop",
			shell:  "bash",
			args:   &["-vc", "for i in 1 2; do x=${ cat <<E\nb$i\nE\n}; done\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("b2\n", "for i in 1 2; do x=${ cat <<E\nb$i\nE\nb$i\nE\n", 0),
			merged: ("for i in 1 2; do x=${ cat <<E\nb$i\nE\nb$i\nE\nb2\n", 0),
		},
		Case {
			id:     "b4_backtick_doc_loop",
			shell:  "bash",
			args:   &["-vc", "for i in 1 2; do x=`cat <<E\nb$i\nE\n`; done\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("b2\n", "for i in 1 2; do x=`cat <<E\nb$i\nE\n`; done\necho $x\n", 0),
			merged: ("for i in 1 2; do x=`cat <<E\nb$i\nE\n`; done\necho $x\nb2\n", 0),
		},
		Case {
			id:     "b4_comsub_doc_case",
			shell:  "bash",
			args:   &["-vc", "case $(cat <<E\nbody\nE\n) in body) echo yes;; esac"],
			files:  &[],
			stdin:  None,
			apart:  ("yes\n", "case $(cat <<E\nbody\nE\nbody\nE\n", 0),
			merged: ("case $(cat <<E\nbody\nE\nbody\nE\nyes\n", 0),
		},
	])
	.await;
}

/// zsh echoes each line `inputline` reads (input.c:436) as it is: of a
/// script, standard input and a `.` file, a last line without its newline;
/// lines inside a command substitution too; not `eval` text or a trap.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn zsh_echoes_each_line_it_reads() {
	check(&[
		Case {
			id:     "z_file",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[(
				"s.zsh",
				"echo a; echo b\necho c\nx=$(echo sub\necho sub2)\necho $x\ncat <<E\nbody\nE\nf() {\n \
				 echo in f\n}\nf; f\nalias foo='echo aliased'\nfoo\n",
			)],
			stdin:  None,
			apart:  (
				"a\nb\nc\nsub\nsub2\nbody\nin f\nin f\naliased\n",
				"echo a; echo b\necho c\nx=$(echo sub\necho sub2)\necho $x\ncat <<E\nbody\nE\nf() {\n \
				 echo in f\n}\nf; f\nalias foo='echo aliased'\nfoo\n",
				0,
			),
			merged: (
				"echo a; echo b\na\nb\necho c\nc\nx=$(echo sub\necho sub2)\necho $x\nsub\nsub2\ncat \
				 <<E\nbody\nE\nbody\nf() {\n echo in f\n}\nf; f\nin f\nin f\nalias foo='echo \
				 aliased'\nfoo\naliased\n",
				0,
			),
		},
		Case {
			id:     "z_file_setopt",
			shell:  "zsh",
			args:   &["s.zsh"],
			files:  &[("s.zsh", "echo a\nsetopt verbose\necho b\nunsetopt verbose\necho c\n")],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo b\nunsetopt verbose\n", 0),
			merged: ("a\necho b\nb\nunsetopt verbose\nc\n", 0),
		},
		Case {
			id:     "z_file_set_v",
			shell:  "zsh",
			args:   &["s.zsh"],
			files:  &[("s.zsh", "echo a\nset -v\necho b\nset +v\necho c\n")],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo b\nset +v\n", 0),
			merged: ("a\necho b\nb\nset +v\nc\n", 0),
		},
		Case {
			id:     "z_file_set_o",
			shell:  "zsh",
			args:   &["s.zsh"],
			files:  &[("s.zsh", "echo a\nset -o verbose\necho b\nset +o verbose\necho c\n")],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo b\nset +o verbose\n", 0),
			merged: ("a\necho b\nb\nset +o verbose\nc\n", 0),
		},
		Case {
			id:     "z_file_eval",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "eval 'echo e1\necho e2'\necho after\n")],
			stdin:  None,
			apart:  ("e1\ne2\nafter\n", "eval 'echo e1\necho e2'\necho after\n", 0),
			merged: ("eval 'echo e1\necho e2'\ne1\ne2\necho after\nafter\n", 0),
		},
		Case {
			id:     "z_file_empty",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "echo a\n\n\necho b\n")],
			stdin:  None,
			apart:  ("a\nb\n", "echo a\n\n\necho b\n", 0),
			merged: ("echo a\na\n\n\necho b\nb\n", 0),
		},
		Case {
			id:     "z_file_noeol",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "echo a\necho b")],
			stdin:  None,
			apart:  ("a\nb\n", "echo a\necho b", 0),
			merged: ("echo a\na\necho bb\n", 0),
		},
		Case {
			id:     "z_file_cont",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "echo a \\\nb\necho c\n")],
			stdin:  None,
			apart:  ("a b\nc\n", "echo a \\\nb\necho c\n", 0),
			merged: ("echo a \\\nb\na b\necho c\nc\n", 0),
		},
		Case {
			id:     "z_file_alias_nl",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "alias two='echo one\necho two'\ntwo\necho done\n")],
			stdin:  None,
			apart:  ("one\ntwo\ndone\n", "alias two='echo one\necho two'\ntwo\necho done\n", 0),
			merged: ("alias two='echo one\necho two'\ntwo\none\ntwo\necho done\ndone\n", 0),
		},
		Case {
			id:     "z_file_procsub",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "cat <(echo p\necho q)\necho done\n")],
			stdin:  None,
			apart:  ("p\nq\ndone\n", "cat <(echo p\necho q)\necho done\n", 0),
			merged: ("cat <(echo p\necho q)\np\nq\necho done\ndone\n", 0),
		},
		Case {
			id:     "z_file_setopt_func",
			shell:  "zsh",
			args:   &["s.zsh"],
			files:  &[("s.zsh", "f() { setopt verbose; }\nf; echo a\necho b\n")],
			stdin:  None,
			apart:  ("a\nb\n", "echo b\n", 0),
			merged: ("a\necho b\nb\n", 0),
		},
		Case {
			id:     "z_file_if",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "if true\nthen echo t\nfi\necho after\n")],
			stdin:  None,
			apart:  ("t\nafter\n", "if true\nthen echo t\nfi\necho after\n", 0),
			merged: ("if true\nthen echo t\nfi\nt\necho after\nafter\n", 0),
		},
		Case {
			id:     "z_file_comment",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "# a comment\necho a # trailing\n")],
			stdin:  None,
			apart:  ("a\n", "# a comment\necho a # trailing\n", 0),
			merged: ("# a comment\necho a # trailing\na\n", 0),
		},
		Case {
			id:     "z_file_source",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", ". ./t.zsh\necho after\n"), ("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  ("t1\nafter\n", ". ./t.zsh\necho t1\necho after\n", 0),
			merged: (". ./t.zsh\necho t1\nt1\necho after\nafter\n", 0),
		},
		Case {
			id:     "z_file_trap",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "trap 'echo dbg' DEBUG\necho a\n")],
			stdin:  None,
			apart:  ("dbg\na\n", "trap 'echo dbg' DEBUG\necho a\n", 0),
			merged: ("trap 'echo dbg' DEBUG\necho a\ndbg\na\n", 0),
		},
		Case {
			id:     "z_file_heredoc_q",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "cat <<-'E'\n\tbody $X\n\tE\necho done\n")],
			stdin:  None,
			apart:  ("body $X\ndone\n", "cat <<-'E'\n\tbody $X\n\tE\necho done\n", 0),
			merged: ("cat <<-'E'\n\tbody $X\n\tE\nbody $X\necho done\ndone\n", 0),
		},
		Case {
			id:     "z_stdin",
			shell:  "zsh",
			args:   &["-v"],
			files:  &[],
			stdin:  Some(
				"echo a; echo b\necho c\nx=$(echo sub\necho sub2)\necho $x\ncat <<E\nbody\nE\nf() {\n \
				 echo in f\n}\nf; f\n",
			),
			apart:  (
				"a\nb\nc\nsub\nsub2\nbody\nin f\nin f\n",
				"echo a; echo b\necho c\nx=$(echo sub\necho sub2)\necho $x\ncat <<E\nbody\nE\nf() {\n \
				 echo in f\n}\nf; f\n",
				0,
			),
			merged: (
				"echo a; echo b\na\nb\necho c\nc\nx=$(echo sub\necho sub2)\necho $x\nsub\nsub2\ncat \
				 <<E\nbody\nE\nbody\nf() {\n echo in f\n}\nf; f\nin f\nin f\n",
				0,
			),
		},
		Case {
			id:     "z_stdin_s",
			shell:  "zsh",
			args:   &["-vs"],
			files:  &[],
			stdin:  Some("echo a\necho b\n"),
			apart:  ("a\nb\n", "echo a\necho b\n", 0),
			merged: ("echo a\na\necho b\nb\n", 0),
		},
		Case {
			id:     "z_stdin_read",
			shell:  "zsh",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("read x\nhello\necho got $x\n"),
			apart:  ("got hello\n", "read x\necho got $x\n", 0),
			merged: ("read x\necho got $x\ngot hello\n", 0),
		},
		Case {
			id:     "z_file_comsub_source",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "x=$(. ./t.zsh)\necho $x\n"), ("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  ("t1\n", "x=$(. ./t.zsh)\necho t1\necho $x\n", 0),
			merged: ("x=$(. ./t.zsh)\necho t1\necho $x\nt1\n", 0),
		},
		Case {
			id:     "z_file_source_redirect",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", ". ./t.zsh 2>/dev/null\necho after\n"), ("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  ("t1\nafter\n", ". ./t.zsh 2>/dev/null\necho after\n", 0),
			merged: (". ./t.zsh 2>/dev/null\nt1\necho after\nafter\n", 0),
		},
		Case {
			id:     "z_file_trailing_blank",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "echo a\n\n")],
			stdin:  None,
			apart:  ("a\n", "echo a\n\n", 0),
			merged: ("echo a\na\n\n", 0),
		},
		Case {
			id:     "z_file_comment_end",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "echo a\n# end\n")],
			stdin:  None,
			apart:  ("a\n", "echo a\n# end\n", 0),
			merged: ("echo a\na\n# end\n", 0),
		},
		Case {
			id:     "z_file_comsub_heredoc",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "x=$(cat <<E\nbody\nE\n)\necho $x\n")],
			stdin:  None,
			apart:  ("body\n", "x=$(cat <<E\nbody\nE\n)\necho $x\n", 0),
			merged: ("x=$(cat <<E\nbody\nE\n)\necho $x\nbody\n", 0),
		},
		Case {
			id:     "z_file_heredoc_then_cmd",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "cat <<E; echo same\nb1\nE\necho done\n")],
			stdin:  None,
			apart:  ("b1\nsame\ndone\n", "cat <<E; echo same\nb1\nE\necho done\n", 0),
			merged: ("cat <<E; echo same\nb1\nE\nb1\nsame\necho done\ndone\n", 0),
		},
		Case {
			id:     "z_file_arith_ml",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "echo $((1 +\n2))\necho b\n")],
			stdin:  None,
			apart:  ("3\nb\n", "echo $((1 +\n2))\necho b\n", 0),
			merged: ("echo $((1 +\n2))\n3\necho b\nb\n", 0),
		},
		Case {
			id:     "z_file_func_then",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "f() {\n echo in\n}; f\necho b\n")],
			stdin:  None,
			apart:  ("in\nb\n", "f() {\n echo in\n}; f\necho b\n", 0),
			merged: ("f() {\n echo in\n}; f\nin\necho b\nb\n", 0),
		},
		Case {
			id:     "z_file_subshell_source",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "(. ./t.zsh)\necho b\n"), ("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  ("t1\nb\n", "(. ./t.zsh)\necho t1\necho b\n", 0),
			merged: ("(. ./t.zsh)\necho t1\nt1\necho b\nb\n", 0),
		},
		Case {
			id:     "z_file_source_x",
			shell:  "zsh",
			args:   &["-vx", "s.zsh"],
			files:  &[("s.zsh", ". ./t.zsh\necho b\n"), ("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  (
				"t1\nb\n",
				". ./t.zsh\n+s.zsh:1> . ./t.zsh\necho t1\n+./t.zsh:1> echo t1\necho b\n+s.zsh:2> echo \
				 b\n",
				0,
			),
			merged: (
				". ./t.zsh\n+s.zsh:1> . ./t.zsh\necho t1\n+./t.zsh:1> echo t1\nt1\necho b\n+s.zsh:2> \
				 echo b\nb\n",
				0,
			),
		},
		Case {
			id:     "z_file_heredoc_eof",
			shell:  "zsh",
			args:   &["-v", "s.zsh"],
			files:  &[("s.zsh", "cat <<E\nb1")],
			stdin:  None,
			apart:  ("b1", "cat <<E\nb1", 0),
			merged: ("cat <<E\nb1b1", 0),
		},
		Case {
			id:     "z_stdin_comsub",
			shell:  "zsh",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("x=$(echo a\necho b)\necho $x\n"),
			apart:  ("a\nb\n", "x=$(echo a\necho b)\necho $x\n", 0),
			merged: ("x=$(echo a\necho b)\necho $x\na\nb\n", 0),
		},
		Case {
			id:     "z_stdin_noeol",
			shell:  "zsh",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("echo a\necho b"),
			apart:  ("a\nb\n", "echo a\necho b", 0),
			merged: ("echo a\na\necho bb\n", 0),
		},
		Case {
			id:     "z_stdin_trailing_blank",
			shell:  "zsh",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("echo a\n\n"),
			apart:  ("a\n", "echo a\n\n", 0),
			merged: ("echo a\na\n\n", 0),
		},
		Case {
			id:     "z_c_source_setv",
			shell:  "zsh",
			args:   &["-c", ". ./s.zsh\necho after"],
			files:  &[("s.zsh", "echo s1\nsetopt verbose\necho s2\n")],
			stdin:  None,
			apart:  ("s1\ns2\nafter\n", "echo s2\n", 0),
			merged: ("s1\necho s2\ns2\nafter\n", 0),
		},
		Case {
			id:     "z_c_source_setv_after",
			shell:  "zsh",
			args:   &["-c", ". ./s.zsh\n. ./t.zsh"],
			files:  &[("s.zsh", "setopt verbose\n"), ("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  ("t1\n", "echo t1\n", 0),
			merged: ("echo t1\nt1\n", 0),
		},
		Case {
			id:     "z_c_verbose_then_source",
			shell:  "zsh",
			args:   &["-c", "setopt verbose\n. ./t.zsh\necho after"],
			files:  &[("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  ("t1\nafter\n", "echo t1\n", 0),
			merged: ("echo t1\nt1\nafter\n", 0),
		},
	])
	.await;
}

/// zsh's `execstring` echoes a `-c` string whole with a newline before it
/// parses it (exec.c:1181); a `setopt verbose` in it echoes nothing of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn zsh_echoes_a_string_whole_before_it_runs() {
	check(&[
		Case {
			id:     "z_c_lines",
			shell:  "zsh",
			args:   &["-vc", "echo a; echo b\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "echo a; echo b\necho c\n", 0),
			merged: ("echo a; echo b\necho c\na\nb\nc\n", 0),
		},
		Case {
			id:     "z_c_setv_mid",
			shell:  "zsh",
			args:   &["-c", "setopt verbose; echo a\necho b\nunsetopt verbose\necho c"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nb\nc\n", "", 0),
			merged: ("a\nb\nc\n", 0),
		},
		Case {
			id:     "z_c_xtrace",
			shell:  "zsh",
			args:   &["-vxc", "echo a\necho b; echo c"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nb\nc\n",
				"echo a\necho b; echo c\n+zsh:1> echo a\n+zsh:2> echo b\n+zsh:2> echo c\n",
				0,
			),
			merged: (
				"echo a\necho b; echo c\n+zsh:1> echo a\na\n+zsh:2> echo b\nb\n+zsh:2> echo c\nc\n",
				0,
			),
		},
		Case {
			id:     "z_c_eval",
			shell:  "zsh",
			args:   &["-vc", "eval \"echo e1\necho e2\"\necho after"],
			files:  &[],
			stdin:  None,
			apart:  ("e1\ne2\nafter\n", "eval \"echo e1\necho e2\"\necho after\n", 0),
			merged: ("eval \"echo e1\necho e2\"\necho after\ne1\ne2\nafter\n", 0),
		},
		Case {
			id:     "z_c_source",
			shell:  "zsh",
			args:   &["-vc", ". ./s.zsh\necho after"],
			files:  &[("s.zsh", "echo s1\necho s2\n")],
			stdin:  None,
			apart:  ("s1\ns2\nafter\n", ". ./s.zsh\necho after\necho s1\necho s2\n", 0),
			merged: (". ./s.zsh\necho after\necho s1\ns1\necho s2\ns2\nafter\n", 0),
		},
		Case {
			id:     "z_c_heredoc",
			shell:  "zsh",
			args:   &["-vc", "cat <<E\nbody\nE\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("body\ndone\n", "cat <<E\nbody\nE\necho done\n", 0),
			merged: ("cat <<E\nbody\nE\necho done\nbody\ndone\n", 0),
		},
		Case {
			id:     "z_c_trailing_nl",
			shell:  "zsh",
			args:   &["-vc", "echo a\n"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "echo a\n\n", 0),
			merged: ("echo a\n\na\n", 0),
		},
		Case {
			id:     "z_c_empty",
			shell:  "zsh",
			args:   &["-vc", ""],
			files:  &[],
			stdin:  None,
			apart:  ("", "\n", 0),
			merged: ("\n", 0),
		},
		Case {
			id:     "z_c_func_eval",
			shell:  "zsh",
			args:   &["-vc", "f() { eval 'echo ev'; }\nf"],
			files:  &[],
			stdin:  None,
			apart:  ("ev\n", "f() { eval 'echo ev'; }\nf\n", 0),
			merged: ("f() { eval 'echo ev'; }\nf\nev\n", 0),
		},
		Case {
			id:     "z_c_trap",
			shell:  "zsh",
			args:   &["-vc", "trap 'echo bye' EXIT\necho a"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nbye\n", "trap 'echo bye' EXIT\necho a\n", 0),
			merged: ("trap 'echo bye' EXIT\necho a\na\nbye\n", 0),
		},
		Case {
			id:     "z_o_verbose",
			shell:  "zsh",
			args:   &["-o", "verbose", "-c", "echo a"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "echo a\n", 0),
			merged: ("echo a\na\n", 0),
		},
		Case {
			id:     "z_c_set_v",
			shell:  "zsh",
			args:   &["-c", "set -v\necho a"],
			files:  &[],
			stdin:  None,
			apart:  ("a\n", "", 0),
			merged: ("a\n", 0),
		},
		Case {
			id:     "z_c_source_x",
			shell:  "zsh",
			args:   &["-vxc", ". ./t.zsh\necho b"],
			files:  &[("t.zsh", "echo t1\n")],
			stdin:  None,
			apart:  (
				"t1\nb\n",
				". ./t.zsh\necho b\n+zsh:1> . ./t.zsh\necho t1\n+./t.zsh:1> echo t1\n+zsh:2> echo b\n",
				0,
			),
			merged: (
				". ./t.zsh\necho b\n+zsh:1> . ./t.zsh\necho t1\n+./t.zsh:1> echo t1\nt1\n+zsh:2> echo \
				 b\nb\n",
				0,
			),
		},
		Case {
			id:     "z_c_func_def",
			shell:  "zsh",
			args:   &["-vc", "f() {\n echo in\n}\nf"],
			files:  &[],
			stdin:  None,
			apart:  ("in\n", "f() {\n echo in\n}\nf\n", 0),
			merged: ("f() {\n echo in\n}\nf\nin\n", 0),
		},
	])
	.await;
}

/// `fc` after the editor runs the edited commands with the echo on,
/// whatever `set -v` says, each line as it is read (fc.def:539); after
/// them the echo follows `set -v` again (fc.def:174), and a DEBUG trap
/// under them runs with the echo off (trap.c:1285). `fc -s` prints its
/// command, and under `set -v` the line is echoed again as it is read.
#[test]
fn bash_fc_echoes_the_commands_it_runs_as_it_reads_them() {
	check_in_kit(&[
		Case {
			id:     "b5_fc_edit_plain",
			shell:  "bash",
			args:   &["-c", "set -o history\necho a\necho c\nfc -e true -2 -1\necho d"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nc\na\nc\nd\n", "echo a\necho c\n", 0),
			merged: ("a\nc\necho a\na\necho c\nc\nd\n", 0),
		},
		Case {
			id:     "b5_fc_edit_after_funsub",
			shell:  "bash",
			args:   &["-vc", "set -o history\nx=${ :; }\necho a\nfc -e true -1\necho d"],
			files:  &[],
			stdin:  None,
			apart:  ("a\na\nd\n", "set -o history\nx=${ :; }\necho a\necho d\n", 0),
			merged: ("set -o history\nx=${ :; }\na\necho a\na\necho d\nd\n", 0),
		},
		Case {
			id:     "b5_fc_edit_after_setv_off",
			shell:  "bash",
			args:   &["-c", "set -o history\necho a\nfc -e true -1\necho d"],
			files:  &[],
			stdin:  None,
			apart:  ("a\na\nd\n", "echo a\n", 0),
			merged: ("a\necho a\na\nd\n", 0),
		},
		Case {
			id:     "b5_fc_s_plain",
			shell:  "bash",
			args:   &["-c", "set -o history\necho a\nfc -s\necho d"],
			files:  &[],
			stdin:  None,
			apart:  ("a\na\nd\n", "echo a\n", 0),
			merged: ("a\necho a\na\nd\n", 0),
		},
		Case {
			id:     "b5_fc_s_v",
			shell:  "bash",
			args:   &["-vc", "set -o history\necho a\nfc -s\necho d"],
			files:  &[],
			stdin:  None,
			apart:  ("a\na\nd\n", "set -o history\necho a\nfc -s\necho a\necho a\necho d\n", 0),
			merged: ("set -o history\necho a\na\nfc -s\necho a\necho a\na\necho d\nd\n", 0),
		},
		Case {
			id:     "b5_fc_edit_debug_trap",
			shell:  "bash",
			args:   &["-c", "set -o history\ntrap 'x=1' DEBUG\necho a\nfc -e true -1\necho d"],
			files:  &[],
			stdin:  None,
			apart:  ("a\na\nd\n", "echo a\n", 0),
			merged: ("a\necho a\na\nd\n", 0),
		},
		Case {
			id:     "b5_fc_edit_v",
			shell:  "bash",
			args:   &["-vc", "set -o history\necho a\necho c\nfc -e true -2 -1\necho d"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nc\na\nc\nd\n",
				"set -o history\necho a\necho c\nfc -e true -2 -1\ntrue /tmp/bash-fc.N\necho a\necho \
				 c\necho d\n",
				0,
			),
			merged: (
				"set -o history\necho a\na\necho c\nc\nfc -e true -2 -1\ntrue /tmp/bash-fc.N\necho \
				 a\na\necho c\nc\necho d\nd\n",
				0,
			),
		},
		Case {
			id:     "b5_fc_edit_setv_inside",
			shell:  "bash",
			args:   &["-c", "set -o history\nset -v; echo a\nfc -e true -1\necho d"],
			files:  &[],
			stdin:  None,
			apart:  ("a\na\nd\n", "fc -e true -1\ntrue /tmp/bash-fc.N\nset -v; echo a\necho d\n", 0),
			merged: ("a\nfc -e true -1\ntrue /tmp/bash-fc.N\nset -v; echo a\na\necho d\nd\n", 0),
		},
	]);
}

/// bash parses the text of a `$( )`, `${ }` or `<( )` again at each pass
/// that extracts text holding it (`xparse_dolparen`), and each parse
/// echoes its here-documents: the scan of a word with a `{` for brace
/// expansion (braces.c:746, 692), a double-quoted string (subst.c:948),
/// the operator words of a `${…}` (subst.c:1905; not its subscript, nor a
/// `${ }` outside quotes), a `-`, `=` or `+` word in double quotes
/// (subst.c:7978), a `/` pattern (subst.c:2300), a `$(( ))`
/// (subst.c:1426), and the run, also when the word is not used. A `$( )`
/// in arithmetic text is read as the parser reads one: its lines are not
/// echoed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_echoes_a_here_document_at_each_parse_of_its_text() {
	check(&[
		Case {
			id:     "b6_assign_param",
			shell:  "bash",
			args:   &["-vc", "x=${u:-$(cat <<E\nb\nE\n)}\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "x=${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\necho $x\n", 0),
			merged: ("x=${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\necho $x\nb\n", 0),
		},
		Case {
			id:     "b6_assign_param_dq",
			shell:  "bash",
			args:   &["-vc", "x=\"${u:-$(cat <<E\nb\nE\n)}\"\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "x=\"${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\necho $x\n", 0),
			merged: ("x=\"${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\necho $x\nb\n", 0),
		},
		Case {
			id:     "b6_param_set",
			shell:  "bash",
			args:   &["-vc", "u=1\necho ${u:-$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("1\n", "u=1\necho ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=1\necho ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\n1\n", 0),
		},
		Case {
			id:     "b6_param_set_dq",
			shell:  "bash",
			args:   &["-vc", "u=1\necho \"${u:-$(cat <<E\nb\nE\n)}\""],
			files:  &[],
			stdin:  None,
			apart:  ("1\n", "u=1\necho \"${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=1\necho \"${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n1\n", 0),
		},
		Case {
			id:     "b6_param_plus",
			shell:  "bash",
			args:   &["-vc", "u=1\necho ${u:+$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "u=1\necho ${u:+$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=1\necho ${u:+$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_pat_hash",
			shell:  "bash",
			args:   &["-vc", "u=abc\necho ${u#$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("abc\n", "u=abc\necho ${u#$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=abc\necho ${u#$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nabc\n", 0),
		},
		Case {
			id:     "b6_pat_hash_dq",
			shell:  "bash",
			args:   &["-vc", "u=abc\necho \"${u#$(cat <<E\nb\nE\n)}\""],
			files:  &[],
			stdin:  None,
			apart:  ("abc\n", "u=abc\necho \"${u#$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=abc\necho \"${u#$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nabc\n", 0),
		},
		Case {
			id:     "b6_pat_subst",
			shell:  "bash",
			args:   &["-vc", "u=abc\necho ${u/$(cat <<E\nb\nE\n)/r}"],
			files:  &[],
			stdin:  None,
			apart:  ("arc\n", "u=abc\necho ${u/$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=abc\necho ${u/$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\narc\n", 0),
		},
		Case {
			id:     "b6_nested_param",
			shell:  "bash",
			args:   &["-vc", "echo ${u:-${v:-$(cat <<E\nb\nE\n)}}"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "echo ${u:-${v:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo ${u:-${v:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_brace_real",
			shell:  "bash",
			args:   &["-vc", "echo {a,b}$(cat <<E\nb\nE\n)"],
			files:  &[],
			stdin:  None,
			apart:  ("ab bb\n", "echo {a,b}$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo {a,b}$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nab bb\n", 0),
		},
		Case {
			id:     "b6_brace_off",
			shell:  "bash",
			args:   &["-vc", "set +B\necho ${u:-$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "set +B\necho ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("set +B\necho ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_brace_lone",
			shell:  "bash",
			args:   &["-vc", "echo x{$(cat <<E\nb\nE\n)"],
			files:  &[],
			stdin:  None,
			apart:  ("x{b\n", "echo x{$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo x{$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nx{b\n", 0),
		},
		Case {
			id:     "b6_brace_sq",
			shell:  "bash",
			args:   &["-vc", "echo '{'$(cat <<E\nb\nE\n)"],
			files:  &[],
			stdin:  None,
			apart:  ("{b\n", "echo '{'$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo '{'$(cat <<E\nb\nE\nb\nE\nb\nE\n{b\n", 0),
		},
		Case {
			id:     "b6_declare",
			shell:  "bash",
			args:   &["-vc", "declare x=${u:-$(cat <<E\nb\nE\n)}\necho $x"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "declare x=${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\necho $x\n", 0),
			merged: ("declare x=${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\necho $x\nb\n", 0),
		},
		Case {
			id:     "b6_cond",
			shell:  "bash",
			args:   &["-vc", "[[ -n ${u:-$(cat <<E\nb\nE\n)} ]] && echo y"],
			files:  &[],
			stdin:  None,
			apart:  ("y\n", "[[ -n ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("[[ -n ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\ny\n", 0),
		},
		Case {
			id:     "b6_arith",
			shell:  "bash",
			args:   &["-vc", "echo $(( $(cat <<E\n0\nE\n) + 1 ))"],
			files:  &[],
			stdin:  None,
			apart:  ("1\n", "echo $(( $(cat <<E\n0\nE\n0\nE\n0\nE\n", 0),
			merged: ("echo $(( $(cat <<E\n0\nE\n0\nE\n0\nE\n1\n", 0),
		},
		Case {
			id:     "b6_subscript",
			shell:  "bash",
			args:   &["-vc", "a=(p q)\necho ${a[$(cat <<E\n0\nE\n)]}"],
			files:  &[],
			stdin:  None,
			apart:  ("p\n", "a=(p q)\necho ${a[$(cat <<E\n0\nE\n0\nE\n0\nE\n", 0),
			merged: ("a=(p q)\necho ${a[$(cat <<E\n0\nE\n0\nE\n0\nE\np\n", 0),
		},
		Case {
			id:     "b6_for",
			shell:  "bash",
			args:   &["-vc", "for i in ${u:-$(cat <<E\nb\nE\n)}; do echo $i; done"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "for i in ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("for i in ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_doc_body",
			shell:  "bash",
			args:   &["-vc", "cat <<X\n$(cat <<E\nb\nE\n)\nX"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "cat <<X\n$(cat <<E\nb\nE\n)\nX\nb\nE\n", 0),
			merged: ("cat <<X\n$(cat <<E\nb\nE\n)\nX\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_doc_body_param",
			shell:  "bash",
			args:   &["-vc", "cat <<X\n${u:-$(cat <<E\nb\nE\n)}\nX"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "cat <<X\n${u:-$(cat <<E\nb\nE\n)}\nX\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("cat <<X\n${u:-$(cat <<E\nb\nE\n)}\nX\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_redir",
			shell:  "bash",
			args:   &["-vc", "echo hi > ${u:-/dev/null}\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("done\n", "echo hi > ${u:-/dev/null}\necho done\n", 0),
			merged: ("echo hi > ${u:-/dev/null}\necho done\ndone\n", 0),
		},
		Case {
			id:     "b6_dq_brace_word",
			shell:  "bash",
			args:   &["-vc", "echo \"x{\"$(cat <<E\nb\nE\n)"],
			files:  &[],
			stdin:  None,
			apart:  ("x{b\n", "echo \"x{\"$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo \"x{\"$(cat <<E\nb\nE\nb\nE\nb\nE\nx{b\n", 0),
		},
		Case {
			id:     "b6_local",
			shell:  "bash",
			args:   &["-vc", "f(){ local x=${u:-$(cat <<E\nb\nE\n)}; echo $x; }\nf"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "f(){ local x=${u:-$(cat <<E\nb\nE\nf\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("f(){ local x=${u:-$(cat <<E\nb\nE\nf\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_herestr",
			shell:  "bash",
			args:   &["-vc", "cat <<< ${u:-$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "cat <<< ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("cat <<< ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b6_case_pat",
			shell:  "bash",
			args:   &["-vc", "case b in ${u:-$(cat <<E\nb\nE\n)}) echo m;; esac"],
			files:  &[],
			stdin:  None,
			apart:  ("m\n", "case b in ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("case b in ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nm\n", 0),
		},
		Case {
			id:     "b6_two_words",
			shell:  "bash",
			args:   &["-vc", "echo ${u:-$(cat <<E\nb\nE\n)} $(cat <<E\nb\nE\n)"],
			files:  &[],
			stdin:  None,
			apart:  ("b b\n", "echo ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb b\n", 0),
		},
		Case {
			id:     "b7_brace_alt_sub",
			shell:  "bash",
			args:   &["-vc", "echo {a,$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("a b\n", "echo {a,$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo {a,$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\na b\n", 0),
		},
		Case {
			id:     "b7_dq_two_docs",
			shell:  "bash",
			args:   &["-vc", "echo \"$(cat <<E\nb\nE\n) $(cat <<F\nc\nF\n)\""],
			files:  &[],
			stdin:  None,
			apart:  ("b c\n", "echo \"$(cat <<E\nb\nE\nc\nF\nb\nE\nc\nF\nb\nE\nc\nF\n", 0),
			merged: ("echo \"$(cat <<E\nb\nE\nc\nF\nb\nE\nc\nF\nb\nE\nc\nF\nb c\n", 0),
		},
		Case {
			id:     "b7_two_words_order",
			shell:  "bash",
			args:   &["-vc", "echo ${u:-$(cat <<E\nb\nE\n)} x{$(cat <<F\nc\nF\n)"],
			files:  &[],
			stdin:  None,
			apart:  (
				"b x{c\n",
				"echo ${u:-$(cat <<E\nb\nE\nc\nF\nb\nE\nc\nF\nc\nF\nb\nE\nb\nE\nc\nF\n",
				0,
			),
			merged: (
				"echo ${u:-$(cat <<E\nb\nE\nc\nF\nb\nE\nc\nF\nc\nF\nb\nE\nb\nE\nc\nF\nb x{c\n",
				0,
			),
		},
		Case {
			id:     "b7_alt_dq_inner",
			shell:  "bash",
			args:   &["-vc", "x=1\necho ${x:+\"$(cat <<E\nb\nE\n)\"}"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "x=1\necho ${x:+\"$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("x=1\necho ${x:+\"$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b7_dq_rhs_dq_inner",
			shell:  "bash",
			args:   &["-vc", "echo \"${u:-\"$(cat <<E\nb\nE\n)\"}\""],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "echo \"${u:-\"$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo \"${u:-\"$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b7_funsub_in_param",
			shell:  "bash",
			args:   &["-vc", "echo ${u:-${ cat <<E\nb\nE\n}}"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "echo ${u:-${ cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo ${u:-${ cat <<E\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b7_replay_before",
			shell:  "bash",
			args:   &["-vc", "echo $(echo a) ${u:-$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("a b\n", "echo $(echo a) ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("echo $(echo a) ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\na b\n", 0),
		},
		Case {
			id:     "b7_pat_dq",
			shell:  "bash",
			args:   &["-vc", "u=abc\necho \"${u/$(cat <<E\nb\nE\n)/r}\""],
			files:  &[],
			stdin:  None,
			apart:  ("arc\n", "u=abc\necho \"${u/$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=abc\necho \"${u/$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\narc\n", 0),
		},
		Case {
			id:     "b7_error_op",
			shell:  "bash",
			args:   &["-vc", "u=1\necho ${u?$(cat <<E\nb\nE\n)}"],
			files:  &[],
			stdin:  None,
			apart:  ("1\n", "u=1\necho ${u?$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("u=1\necho ${u?$(cat <<E\nb\nE\nb\nE\nb\nE\n1\n", 0),
		},
		Case {
			id:     "b7_set_plus_v",
			shell:  "bash",
			args:   &["-vc", "set +v\necho ${u:-$(cat <<E\nb\nE\n)}\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("b\ndone\n", "set +v\n", 0),
			merged: ("set +v\nb\ndone\n", 0),
		},
		Case {
			id:     "b7_case_subject_param",
			shell:  "bash",
			args:   &["-vc", "case ${u:-$(cat <<E\nb\nE\n)} in b) echo y;; esac"],
			files:  &[],
			stdin:  None,
			apart:  ("y\n", "case ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("case ${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\ny\n", 0),
		},
		Case {
			id:     "b7_select_like_for_dq",
			shell:  "bash",
			args:   &["-vc", "for i in \"${u:-$(cat <<E\nb\nE\n)}\"; do echo $i; done"],
			files:  &[],
			stdin:  None,
			apart:  ("b\n", "for i in \"${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\n", 0),
			merged: ("for i in \"${u:-$(cat <<E\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\nE\nb\n", 0),
		},
		Case {
			id:     "b4_comsub_doc_in_param",
			shell:  "bash",
			args:   &["-vc", "echo ${u:-$(cat <<E\nbody\nE\n)}\necho done"],
			files:  &[],
			stdin:  None,
			apart:  (
				"body\ndone\n",
				"echo ${u:-$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\necho done\n",
				0,
			),
			merged: (
				"echo ${u:-$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nbody\necho done\ndone\n",
				0,
			),
		},
		Case {
			id:     "b4_comsub_doc_in_param_dq",
			shell:  "bash",
			args:   &["-vc", "echo \"${u:-$(cat <<E\nbody\nE\n)}\"\necho done"],
			files:  &[],
			stdin:  None,
			apart:  (
				"body\ndone\n",
				"echo \"${u:-$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nbody\nE\necho \
				 done\n",
				0,
			),
			merged: (
				"echo \"${u:-$(cat \
				 <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nbody\necho done\ndone\n",
				0,
			),
		},
		Case {
			id:     "b8_array_brace_doc",
			shell:  "bash",
			args:   &["-vc", "a=({a,b}$(cat <<E\nbody\nE\n)); echo ${a[@]}"],
			files:  &[],
			stdin:  None,
			apart:  ("abody bbody\n", "a=({a,b}$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\n", 0),
			merged: ("a=({a,b}$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nabody bbody\n", 0),
		},
		Case {
			id:     "b8_redir_target_doc",
			shell:  "bash",
			args:   &["-vc", ": > ${u:-$(cat <<E\nbody\nE\n)}; echo done"],
			files:  &[],
			stdin:  None,
			apart:  ("done\n", ": > ${u:-$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\n", 0),
			merged: (": > ${u:-$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\ndone\n", 0),
		},
		Case {
			id:     "b9_redir_seq_doc",
			shell:  "bash",
			args:   &["-vc", ": > x{1..1}$(cat <<E\nbody\nE\n)\nprintf '%s\\n' *"],
			files:  &[],
			stdin:  None,
			apart:  (
				"x1body\n",
				": > x{1..1}$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nprintf '%s\\n' *\n",
				0,
			),
			merged: (": > x{1..1}$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nprintf '%s\\n' *\nx1body\n", 0),
		},
	])
	.await;
}

/// `set -x`: bash runs the EXIT trap of a shell whose input ended (`-c`
/// string, script, command substitution) after that input's
/// `parse_and_execute` or `reader_loop` returned (`run_exit_trap`), at
/// the level the input was read at, whatever `eval`, `.` file or
/// function the `exit` ran in; an `eval` in the trap is one deeper.
/// Control: a subshell's EXIT trap runs one level deeper, inside its
/// parent's input.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_traces_an_exit_time_exit_trap_at_the_level_of_its_input() {
	check(&[
		Case {
			id:     "b10_exit_trap_x",
			shell:  "bash",
			args:   &["-xc", "trap 'echo t' EXIT; echo a"],
			files:  &[],
			stdin:  None,
			apart:  ("a\nt\n", "+ trap 'echo t' EXIT\n+ echo a\n+ echo t\n", 0),
			merged: ("+ trap 'echo t' EXIT\n+ echo a\na\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_eval_x",
			shell:  "bash",
			args:   &["-xc", "trap 'echo t' EXIT; eval 'exit 0'"],
			files:  &[],
			stdin:  None,
			apart:  ("t\n", "+ trap 'echo t' EXIT\n+ eval 'exit 0'\n++ exit 0\n+ echo t\n", 0),
			merged: ("+ trap 'echo t' EXIT\n+ eval 'exit 0'\n++ exit 0\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_func_x",
			shell:  "bash",
			args:   &["-xc", "trap 'echo t' EXIT; f() { exit 0; }; f"],
			files:  &[],
			stdin:  None,
			apart:  ("t\n", "+ trap 'echo t' EXIT\n+ f\n+ exit 0\n+ echo t\n", 0),
			merged: ("+ trap 'echo t' EXIT\n+ f\n+ exit 0\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_source_x",
			shell:  "bash",
			args:   &["-xc", ". ./s.sh"],
			files:  &[("s.sh", "trap 'echo t' EXIT\necho s\n")],
			stdin:  None,
			apart:  ("s\nt\n", "+ . ./s.sh\n++ trap 'echo t' EXIT\n++ echo s\n+ echo t\n", 0),
			merged: ("+ . ./s.sh\n++ trap 'echo t' EXIT\n++ echo s\ns\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_file_x",
			shell:  "bash",
			args:   &["-x", "s.sh"],
			files:  &[("s.sh", "trap 'echo t' EXIT\necho s\n")],
			stdin:  None,
			apart:  ("s\nt\n", "+ trap 'echo t' EXIT\n+ echo s\n+ echo t\n", 0),
			merged: ("+ trap 'echo t' EXIT\n+ echo s\ns\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_comsub_x",
			shell:  "bash",
			args:   &["-xc", "x=$(trap 'echo t' EXIT; :); echo \"$x\""],
			files:  &[],
			stdin:  None,
			apart:  ("t\n", "++ trap 'echo t' EXIT\n++ :\n++ echo t\n+ x=t\n+ echo t\n", 0),
			merged: ("++ trap 'echo t' EXIT\n++ :\n++ echo t\n+ x=t\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_comsub_lines_x",
			shell:  "bash",
			args:   &["-xc", "x=$(trap 'echo t' EXIT; :)\necho \"$x\""],
			files:  &[],
			stdin:  None,
			apart:  ("t\n", "++ trap 'echo t' EXIT\n++ :\n++ echo t\n+ x=t\n+ echo t\n", 0),
			merged: ("++ trap 'echo t' EXIT\n++ :\n++ echo t\n+ x=t\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_subshell_x",
			shell:  "bash",
			args:   &["-xc", "( trap 'echo t' EXIT; : )"],
			files:  &[],
			stdin:  None,
			apart:  ("t\n", "+ trap 'echo t' EXIT\n+ :\n++ echo t\n", 0),
			merged: ("+ trap 'echo t' EXIT\n+ :\n++ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_v_x",
			shell:  "bash",
			args:   &["-vxc", "trap 'echo t' EXIT; echo a"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nt\n",
				"trap 'echo t' EXIT; echo a\n+ trap 'echo t' EXIT\n+ echo a\necho t\n+ echo t\n",
				0,
			),
			merged: (
				"trap 'echo t' EXIT; echo a\n+ trap 'echo t' EXIT\n+ echo a\na\necho t\n+ echo t\nt\n",
				0,
			),
		},
		Case {
			id:     "b10_exit_trap_func_eval_x",
			shell:  "bash",
			args:   &["-xc", "trap 'echo t' EXIT; f() { eval 'exit 0'; }; f"],
			files:  &[],
			stdin:  None,
			apart:  ("t\n", "+ trap 'echo t' EXIT\n+ f\n+ eval 'exit 0'\n++ exit 0\n+ echo t\n", 0),
			merged: ("+ trap 'echo t' EXIT\n+ f\n+ eval 'exit 0'\n++ exit 0\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_func_source_x",
			shell:  "bash",
			args:   &["-xc", "trap 'echo t' EXIT; f() { . ./e.sh; }; f"],
			files:  &[("e.sh", "exit 0\n")],
			stdin:  None,
			apart:  ("t\n", "+ trap 'echo t' EXIT\n+ f\n+ . ./e.sh\n++ exit 0\n+ echo t\n", 0),
			merged: ("+ trap 'echo t' EXIT\n+ f\n+ . ./e.sh\n++ exit 0\n+ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_eval_func_x",
			shell:  "bash",
			args:   &["-xc", "trap 'echo t' EXIT; eval 'f() { exit 0; }; f'"],
			files:  &[],
			stdin:  None,
			apart:  (
				"t\n",
				"+ trap 'echo t' EXIT\n+ eval 'f() { exit 0; }; f'\n++ f\n++ exit 0\n+ echo t\n",
				0,
			),
			merged: (
				"+ trap 'echo t' EXIT\n+ eval 'f() { exit 0; }; f'\n++ f\n++ exit 0\n+ echo t\nt\n",
				0,
			),
		},
		Case {
			id:     "b10_exit_trap_own_eval_x",
			shell:  "bash",
			args:   &["-xc", "trap 'eval \"echo t\"' EXIT; echo a"],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\nt\n",
				"+ trap 'eval \"echo t\"' EXIT\n+ echo a\n+ eval 'echo t'\n++ echo t\n",
				0,
			),
			merged: ("+ trap 'eval \"echo t\"' EXIT\n+ echo a\na\n+ eval 'echo t'\n++ echo t\nt\n", 0),
		},
		Case {
			id:     "b10_exit_trap_comsub_func_eval_x",
			shell:  "bash",
			args:   &["-xc", "x=$(trap 'echo t' EXIT; f() { eval 'exit 0'; }; f); echo \"$x\""],
			files:  &[],
			stdin:  None,
			apart:  (
				"t\n",
				"++ trap 'echo t' EXIT\n++ f\n++ eval 'exit 0'\n+++ exit 0\n++ echo t\n+ x=t\n+ echo \
				 t\n",
				0,
			),
			merged: (
				"++ trap 'echo t' EXIT\n++ f\n++ eval 'exit 0'\n+++ exit 0\n++ echo t\n+ x=t\n+ echo \
				 t\nt\n",
				0,
			),
		},
	])
	.await;
}

/// Under `-v` each parse of a `$( )` text (here the brace scan before
/// the words expand, braces.c:746) echoes its here-documents once, also
/// when the command's words wait for a job `$!` names before they
/// expand.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_echoes_each_parse_once_when_the_expansion_waits() {
	check(&[
		Case {
			id:     "b11_bang_brace_doc",
			shell:  "bash",
			args:   &[
				"-vc",
				"/bin/sleep 0.01 &\necho \"$!\" ${u:-$(cat <<E\nbody\nE\n)} > /dev/null\nwait\n",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"",
				"/bin/sleep 0.01 &\necho \"$!\" ${u:-$(cat \
				 <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nwait\n",
				0,
			),
			merged: (
				"/bin/sleep 0.01 &\necho \"$!\" ${u:-$(cat \
				 <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nwait\n",
				0,
			),
		},
		Case {
			id:     "b11_bang_brace_doc_builtin",
			shell:  "bash",
			args:   &[
				"-vc",
				"sleep 0.01 &\necho \"$!\" ${u:-$(cat <<E\nbody\nE\n)} > /dev/null\nwait\n",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"",
				"sleep 0.01 &\necho \"$!\" ${u:-$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nwait\n",
				0,
			),
			merged: (
				"sleep 0.01 &\necho \"$!\" ${u:-$(cat <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\nwait\n",
				0,
			),
		},
		Case {
			id:     "b11_bang_brace_doc_control",
			shell:  "bash",
			args:   &[
				"-vc",
				"/bin/sleep 0.01 &\nwait\necho \"$!\" ${u:-$(cat <<E\nbody\nE\n)} > /dev/null\n",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"",
				"/bin/sleep 0.01 &\nwait\necho \"$!\" ${u:-$(cat \
				 <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\n",
				0,
			),
			merged: (
				"/bin/sleep 0.01 &\nwait\necho \"$!\" ${u:-$(cat \
				 <<E\nbody\nE\nbody\nE\nbody\nE\nbody\nE\n",
				0,
			),
		},
	])
	.await;
}

/// `set -x`: bash runs the text of `$( )` and `<( )` with
/// `parse_and_execute`, one level deeper than the shell, its EXIT trap
/// at that level, also when the text is parsed again with the aliases
/// in effect. Control: the re-parsed `$( )` body, the same before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_traces_a_substitution_body_one_level_deeper() {
	check(&[
		Case {
			id:     "b11_procsub_x",
			shell:  "bash",
			args:   &["-xc", "cat < <(echo a)\necho done"],
			files:  &[],
			stdin:  None,
			apart:  ("a\ndone\n", "+ cat\n++ echo a\n+ echo done\n", 0),
			merged: ("+ cat\n++ echo a\na\n+ echo done\ndone\n", 0),
		},
		Case {
			id:     "b11_procsub_exit_x",
			shell:  "bash",
			args:   &["-xc", "cat < <(trap 'echo P >&2' EXIT; f() { eval 'exit 0'; }; f)\necho done"],
			files:  &[],
			stdin:  None,
			apart:  (
				"done\n",
				"+ cat\n++ trap 'echo P >&2' EXIT\n++ f\n++ eval 'exit 0'\n+++ exit 0\n++ echo \
				 P\nP\n+ echo done\n",
				0,
			),
			merged: (
				"+ cat\n++ trap 'echo P >&2' EXIT\n++ f\n++ eval 'exit 0'\n+++ exit 0\n++ echo \
				 P\nP\n+ echo done\ndone\n",
				0,
			),
		},
		Case {
			id:     "b11_comsub_reparse_exit_x",
			shell:  "bash",
			args:   &[
				"-xc",
				"shopt -s expand_aliases; alias sentinel=:\nx=$(trap 'echo S >&2' EXIT; f() { eval \
				 'exit 0'; }; f)\necho done",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"done\n",
				"+ shopt -s expand_aliases\n+ alias sentinel=:\n++ trap 'echo S >&2' EXIT\n++ f\n++ \
				 eval 'exit 0'\n+++ exit 0\n++ echo S\nS\n+ x=\n+ echo done\n",
				0,
			),
			merged: (
				"+ shopt -s expand_aliases\n+ alias sentinel=:\n++ trap 'echo S >&2' EXIT\n++ f\n++ \
				 eval 'exit 0'\n+++ exit 0\n++ echo S\nS\n+ x=\n+ echo done\ndone\n",
				0,
			),
		},
		Case {
			id:     "b11_comsub_reparse_x",
			shell:  "bash",
			args:   &["-xc", "shopt -s expand_aliases; alias sentinel=:\nx=$(echo a)\necho \"$x\""],
			files:  &[],
			stdin:  None,
			apart:  (
				"a\n",
				"+ shopt -s expand_aliases\n+ alias sentinel=:\n++ echo a\n+ x=a\n+ echo a\n",
				0,
			),
			merged: (
				"+ shopt -s expand_aliases\n+ alias sentinel=:\n++ echo a\n+ x=a\n+ echo a\na\n",
				0,
			),
		},
	])
	.await;
}

/// bash's `shell_getc` (parse.y:2556) drops each NUL byte of a script
/// or standard input, also of a file without `#!` it runs as a script:
/// not in the `-v` echo, not in the command.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_drops_nul_bytes_from_its_input() {
	check(&[
		Case {
			id:     "b11_file_nul_v",
			shell:  "bash",
			args:   &["-v", "s.sh"],
			files:  &[("s.sh", "echo 1\necho a\u{0}b\n")],
			stdin:  None,
			apart:  ("1\nab\n", "echo 1\necho ab\n", 0),
			merged: ("echo 1\n1\necho ab\nab\n", 0),
		},
		Case {
			id:     "b8_stdin_nul",
			shell:  "bash",
			args:   &["-v"],
			files:  &[],
			stdin:  Some("echo a\u{0}b\necho c\n"),
			apart:  ("ab\nc\n", "echo ab\necho c\n", 0),
			merged: ("echo ab\nab\necho c\nc\n", 0),
		},
		Case {
			id:     "b12_enoexec_nul_v",
			shell:  "bash",
			args:   &["-c", "chmod +x plain.sh; ./plain.sh"],
			files:  &[("plain.sh", "set -v\necho a\u{0}b\n")],
			stdin:  None,
			apart:  ("ab\n", "echo ab\n", 0),
			merged: ("echo ab\nab\n", 0),
		},
	])
	.await;
}

/// bash brace-expands a command's words, or the elements of a compound
/// array assignment, before any of them expands (`expand_word_list_internal`):
/// a `${ set +B; }` in a word changes nothing for them, also when the
/// expansion runs again after a `$( )`. The compound of a `declare a=(…)`
/// decides as it expands, apart from the words around it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_decides_brace_expansion_before_the_words_expand() {
	check(&[
		Case {
			id:     "b12_braces_off_midword",
			shell:  "bash",
			args:   &[
				"-c",
				"echo {$(printf left),$(printf right)}\"${ set +B; printf mark; }\"$(printf \
				 end)\necho {a,b}",
			],
			files:  &[],
			stdin:  None,
			apart:  ("leftmarkend rightmarkend\n{a,b}\n", "", 0),
			merged: ("leftmarkend rightmarkend\n{a,b}\n", 0),
		},
		Case {
			id:     "b12_braces_off_midword_v",
			shell:  "bash",
			args:   &[
				"-vc",
				"echo {$(printf left),$(printf right)}\"${ set +B; printf mark; }\"$(cat \
				 <<E\nbody\nE\n)",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"leftmarkbody rightmarkbody\n",
				"echo {$(printf left),$(printf right)}\"${ set +B; printf mark; }\"$(cat \
				 <<E\nbody\nE\nbody\nE\n",
				0,
			),
			merged: (
				"echo {$(printf left),$(printf right)}\"${ set +B; printf mark; }\"$(cat \
				 <<E\nbody\nE\nbody\nE\nleftmarkbody rightmarkbody\n",
				0,
			),
		},
		Case {
			id:     "b13_compound_braces_off",
			shell:  "bash",
			args:   &[
				"-c",
				"a=({$(printf left),$(printf right)}\"${ set +B; printf mark; }\"$(printf end)); \
				 printf \"%s\\n\" \"${a[@]}\"\nb=({x,y}); printf \"%s\\n\" \"${b[@]}\"\n",
			],
			files:  &[],
			stdin:  None,
			apart:  ("leftmarkend\nrightmarkend\n{x,y}\n", "", 0),
			merged: ("leftmarkend\nrightmarkend\n{x,y}\n", 0),
		},
		Case {
			id:     "b13_declare_compound_braces_off",
			shell:  "bash",
			args:   &[
				"-c",
				"declare -a a=({$(printf left),$(printf right)}\"${ set +B; printf mark; }\"$(printf \
				 end)); printf \"%s\\n\" \"${a[@]}\"\nb=({x,y}); printf \"%s\\n\" \"${b[@]}\"\n",
			],
			files:  &[],
			stdin:  None,
			apart:  ("leftmarkend\nrightmarkend\n{x,y}\n", "", 0),
			merged: ("leftmarkend\nrightmarkend\n{x,y}\n", 0),
		},
		Case {
			id:     "b14_declare_compound_braces_after_toggle",
			shell:  "bash",
			args:   &[
				"-c",
				"declare -a \"${ set +B; printf t; }\" a=({j,k}) {x,y}; declare -p a t x y\n",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"declare -a a=([0]=\"{j,k}\")\ndeclare -a t\ndeclare -a x\ndeclare -a y\n",
				"",
				0,
			),
			merged: ("declare -a a=([0]=\"{j,k}\")\ndeclare -a t\ndeclare -a x\ndeclare -a y\n", 0),
		},
		Case {
			id:     "b14_declare_compound_braces_after_toggle_on",
			shell:  "bash",
			args:   &[
				"-c",
				"set +B; declare -a \"${ set -B; printf t; }\" a=({j,k}) {x,y}; declare -p a t x y\n",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"declare -a a=([0]=\"j\" [1]=\"k\")\ndeclare -a t\n",
				"bash: line 1: declare: `{x,y}': not a valid identifier\nbash: line 1: declare: x: \
				 not found\nbash: line 1: declare: y: not found\n",
				1,
			),
			merged: (
				"bash: line 1: declare: `{x,y}': not a valid identifier\ndeclare -a a=([0]=\"j\" \
				 [1]=\"k\")\ndeclare -a t\nbash: line 1: declare: x: not found\nbash: line 1: \
				 declare: y: not found\n",
				1,
			),
		},
		Case {
			id:     "b14_declare_compound_braces_before_toggle",
			shell:  "bash",
			args:   &[
				"-c",
				"declare -a a=({j,k}) \"${ set +B; printf t; }\" {x,y}; declare -p a t x y\n",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"declare -a a=([0]=\"j\" [1]=\"k\")\ndeclare -a t\ndeclare -a x\ndeclare -a y\n",
				"",
				0,
			),
			merged: (
				"declare -a a=([0]=\"j\" [1]=\"k\")\ndeclare -a t\ndeclare -a x\ndeclare -a y\n",
				0,
			),
		},
	])
	.await;
}

/// zsh reads a script as it is: a NUL byte on its first line makes it no
/// binary file, and zsh keeps the byte, in the `-v` echo too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn zsh_runs_a_script_with_a_nul_on_its_first_line() {
	check(&[Case {
		id:     "z12_nul_first_line_v",
		shell:  "zsh",
		args:   &["-v", "s.sh"],
		files:  &[("s.sh", "echo a\u{0}b\necho POST\n")],
		stdin:  None,
		apart:  ("a\u{0}b\nPOST\n", "echo a\u{0}b\necho POST\n", 0),
		merged: ("echo a\u{0}b\na\u{0}b\necho POST\nPOST\n", 0),
	}])
	.await;
}

/// A `$( )` whose text holds a here-document forks once: its echo under
/// `set -v` is kept with the expansion before the output, also without
/// `-v` (the second case).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bash_forks_a_here_document_substitution_once() {
	check(&[
		Case {
			id:     "b13_comsub_doc_count_v",
			shell:  "bash",
			args:   &[
				"-vc",
				"x=$(printf x >> count; cat <<E\nbody\nE\n); read -r n < count; echo \"$x $n\"\necho \
				 {a,b}\n",
			],
			files:  &[],
			stdin:  None,
			apart:  (
				"body x\na b\n",
				"x=$(printf x >> count; cat <<E\nbody\nE\nbody\nE\necho {a,b}\n",
				0,
			),
			merged: ("x=$(printf x >> count; cat <<E\nbody\nE\nbody\nE\nbody x\necho {a,b}\na b\n", 0),
		},
		Case {
			id:     "b13_comsub_doc_count",
			shell:  "bash",
			args:   &[
				"-c",
				"x=$(printf x >> count; cat <<E\nbody\nE\n); read -r n < count; echo \"$x $n\"\necho \
				 {a,b}\n",
			],
			files:  &[],
			stdin:  None,
			apart:  ("body x\na b\n", "", 0),
			merged: ("body x\na b\n", 0),
		},
	])
	.await;
}
