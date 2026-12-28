//! A test's skip, said in the test's own record also where its body ran in a
//! process of its own.

/// Set in a process that runs a test's body for that test, to the file where
/// the body says it skipped ([`say_skip`]).
pub(crate) const ALONE_SKIPS: &str = "PI_SHELL_TEST_ALONE_SKIPS";

/// Says that the running test checked nothing, or left a row out, and why:
/// `skipping: <why>` in its record, and, in a process that names
/// [`ALONE_SKIPS`], in that file, which the test that started the process
/// reads back and says in its own record ([`repeat_skips`]). libtest keeps
/// a passing test's output to itself, so a skip said only there would reach
/// no reader, and the summary would read a check that could not fail as a
/// pass. Only this call says a skip there: the other output of the body
/// stays in its process, whatever its words.
pub(crate) fn say_skip(why: &str) {
	use std::io::Write as _;

	eprintln!("skipping: {why}");
	if let Some(path) = std::env::var_os(ALONE_SKIPS) {
		let mut skips = std::fs::OpenOptions::new()
			.append(true)
			.open(&path)
			.unwrap_or_else(|e| panic!("open {}, which {ALONE_SKIPS} names: {e}", path.display()));
		writeln!(skips, "{}", why.replace('\n', " ")).unwrap();
	}
}

/// Says in this test's record each skip that its body said in a process of
/// its own, in the file `skips` ([`ALONE_SKIPS`]): the body's skip is this
/// test's skip.
pub(crate) fn repeat_skips(skips: &std::path::Path) {
	for why in std::fs::read_to_string(skips).unwrap().lines() {
		eprintln!("skipping: {why}");
	}
}

/// The body of a fixture of [`assert_only_its_skip_is_said`]: ordinary
/// lines that start like a skip, and then a skip.
pub(crate) fn skip_after_ordinary_lines() {
	println!("skipped: this line is the body's own output, not a skip");
	println!("skipping: this line is the body's own output, not a skip");
	say_skip("this fixture's body checks no property");
}

/// Runs the fixture `test` (its path in this crate), whose body is
/// [`skip_after_ordinary_lines`] in a process of its own, as its own test,
/// and asserts that its record holds the body's skip and nothing else that
/// its process wrote, libtest's lines there included.
#[track_caller]
pub(crate) fn assert_only_its_skip_is_said(test: &str) {
	let output = std::process::Command::new(std::env::current_exe().unwrap())
		.args(["--ignored", "--exact", test, "--show-output"])
		.env_remove(ALONE_SKIPS)
		// It would leave the test without a record.
		.env_remove("RUST_TEST_NOCAPTURE")
		.stdin(std::process::Stdio::null())
		.output()
		.unwrap();
	let said = format!(
		"{}{}",
		String::from_utf8_lossy(&output.stdout),
		String::from_utf8_lossy(&output.stderr)
	);
	assert!(
		output.status.success() && said.contains("1 passed"),
		"the fixture did not pass: {said}"
	);
	assert!(
		said
			.lines()
			.any(|line| line == "skipping: this fixture's body checks no property"),
		"the skip of the process run alone is not in its test's record: {said}"
	);
	assert!(
		!said.contains("the body's own output"),
		"the body's own output reached its test's record: {said}"
	);
	let record = said
		.split_once(&format!("---- {test} stdout ----\n"))
		.and_then(|(_, rest)| rest.split_once("\nsuccesses:\n"))
		.map_or("", |(record, _)| record.trim_end());
	assert!(
		!record.is_empty()
			&& record
				.lines()
				.all(|line| line == "skipping: this fixture's body checks no property"),
		"the test's record is not its body's skip alone: {said}"
	);
}
