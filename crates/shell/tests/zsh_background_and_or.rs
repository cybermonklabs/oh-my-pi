//! zsh 5.9 runs an and-or list put in the background (`a && b &`) as its
//! manual says: every pipeline but the last runs in the foreground, in the
//! shell, and the last one alone is the job. A list that stops before its
//! last pipeline starts no job. zsh 5.9 `time` of a function definition
//! defines nothing and returns at once. Each row is zsh 5.9's output for
//! `zsh -f -c SCRIPT` (obash run as `zsh`, with real `sleep`).
#![cfg(target_os = "linux")]

mod obash_support;

use std::time::{Duration, Instant};

/// `script` through obash as `zsh -f -c` in a fresh directory: standard
/// output, standard error, exit status and how long it ran.
fn run(script: &str) -> (String, String, Option<i32>, Duration) {
	let dir = tempfile::tempdir().unwrap();
	let mut cmd = obash_support::obash();
	cmd.current_dir(dir.path());
	std::os::unix::process::CommandExt::arg0(&mut cmd, "zsh");
	cmd.arg("-f");
	let start = Instant::now();
	let out = obash_support::output(cmd.args(["-c", script]));
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code(),
		start.elapsed(),
	)
}

/// Each row (`script`, stdout) prints its stdout, nothing on stderr, and
/// exits 0; every row that does not is listed.
fn assert_rows(rows: &[(&str, &str)]) {
	let bad: Vec<String> = rows
		.iter()
		.filter_map(|&(script, out)| {
			let (o, e, st, _) = run(script);
			let want = (out.to_owned(), String::new(), Some(0));
			((o.clone(), e.clone(), st) != want)
				.then(|| format!("{script:?}: got {:?}, want {want:?}", (o, e, st)))
		})
		.collect();
	assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// The pipelines before the last run in the foreground: the shell waits for
/// a first `sleep`, and the job is the last pipeline alone.
#[test]
fn the_pipelines_before_the_last_run_in_the_foreground() {
	assert_rows(&[
		(
			"typeset -F SECONDS; s=$SECONDS; sleep 0.5 && : &\n(( SECONDS - s > 0.4 )) && echo \
			 blocked || echo async; wait",
			"blocked\n",
		),
		(
			"typeset -F SECONDS; s=$SECONDS; x=1 && sleep 0.5 &\n(( SECONDS - s > 0.4 )) && echo \
			 blocked || echo async; wait; echo $x",
			"async\n1\n",
		),
		("x=1 && sleep 0.3 &\njobs; wait", "[1]  + running    sleep 0.3\n"),
		("x=1 && y=1 && sleep 0.3 &\njobs; wait; echo $x$y", "[1]  + running    sleep 0.3\n11\n"),
		(
			"sleep 0.2 & x=1 && sleep 0.3 &\njobs; wait",
			"[1]  - running    sleep 0.2\n[2]  + running    sleep 0.3\n",
		),
		// The list stops before its last pipeline: no job.
		("x=1 || sleep 0.3 &\nprint ${!:+bang}; jobs; wait; echo st:$?", "bang\nst:0\n"),
		("false && sleep 0.3 &\nprint ${!:+bang}; jobs; wait; echo st:$?", "bang\nst:0\n"),
		// Controls: right before the change.
		("x=1 && sleep 0.3 &\nprint ${!:+bang}; wait $!; echo st:$?", "bang\nst:0\n"),
		("x=1 && sleep 0.3 &\necho $#jobstates; wait", "1\n"),
	]);
}

/// `time f(){ :; }`: the timed pipeline is not complex, so zsh 5.9 runs
/// nothing (no definition) and returns at once with status 0.
#[test]
fn time_of_a_function_definition_returns_at_once() {
	let (out, err, st, took) = run("time f(){ :; }; echo end $?; whence -w f");
	assert_eq!((out.as_str(), err.as_str(), st), ("end 0\nf: none\n", "", Some(1)));
	assert!(took < Duration::from_secs(10), "took {took:?}");
}
