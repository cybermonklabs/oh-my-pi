//! An unterminated quote is reported on the line it opened on, including
//! when the opening quote is the first character of its line.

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

fn assert_line_2(rows: &[(&str, &str, &str)]) {
	let mut mismatches = Vec::new();
	for (name, script, quote) in rows {
		for (mode, c) in [(Mode::C, "-c: "), (Mode::Script, "")] {
			let want =
				format!("l1\nSH: {c}line 2: unexpected EOF while looking for matching `{quote}'\n");
			let got = run(script, mode);
			if got != (want.clone(), Some(2)) {
				mismatches.push(format!("{name} ({mode:?}): {got:?}, want ({want:?}, 2)"));
			}
		}
	}
	assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[test]
fn a_quote_that_opens_a_line_is_reported_on_it() {
	assert_line_2(&[
		("a double quote", "echo l1\n\"abc", "\""),
		("a single quote", "echo l1\n'abc", "'"),
		("a backquote", "echo l1\n`abc", "`"),
	]);
}

#[test]
fn a_quote_inside_a_line_is_reported_on_it() {
	assert_line_2(&[
		("after a word", "echo l1\necho \"abc", "\""),
		("in a subshell", "echo l1\n( \"abc )", "\""),
	]);
}
