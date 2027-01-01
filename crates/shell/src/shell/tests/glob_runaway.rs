//! A pathname expansion over many names, in the shape of the incident of
//! 2026-12-31: `ls -d …/session-tmp/*/*/*/joined-checkout-*.log`, over
//! 3,007,408 names at its last level, kept a worker thread of the host at a
//! full core for hours after its cancel. The walk noted each question with
//! a search of the questions noted so far, so a run of it took a time in
//! the square of its names, and it answered every question in one step of
//! the engine, which looks at a cancel, a kill and the run's timeout only
//! between ops.
//!
//! The runs here go through [`super::read_runaway`]'s harness: each is on a
//! thread and runtime of its own, and the test waits for it at most a bound
//! of its own.

#![allow(
	clippy::disallowed_methods,
	reason = "test fixtures and /proc reads, not command input the shell holds"
)]

use std::{
	fs,
	path::Path,
	sync::{Arc, atomic::Ordering},
	time::Instant,
};

use tokio::time;

use super::{
	read_runaway::{BOUND, aborted_after, cpu_in_next_2s, in_own_process, run_bounded, run_within},
	*,
};

/// The pattern of the incident, below the tree's root.
const PATTERN: &str = "*/*/*/joined-checkout-*.log";

/// The directories at the pattern's second level, each with one match.
const MATCHES: usize = 10 * 100;

/// A tree of `MATCHES * per_dir` names at the level of the pattern's last
/// `*` under `root`: in each directory of the second level, `f0` is a
/// directory holding the one match `joined-checkout-0.log`, and `f1` to
/// `f{per_dir - 1}` are files.
fn tree(root: &Path, per_dir: usize) {
	for a in 0..10 {
		for b in 0..100 {
			let dir = root.join(format!("{a}/{b}"));
			fs::create_dir_all(dir.join("f0")).expect("make the tree");
			fs::write(dir.join("f0/joined-checkout-0.log"), "").expect("make the tree");
			for c in 1..per_dir {
				fs::write(dir.join(format!("f{c}")), "").expect("make the tree");
			}
		}
	}
}

/// A command that expands the pattern under `root` until it is stopped.
fn expand_forever(root: &Path) -> String {
	format!("while :; do set -- '{}'/{PATTERN}; done; echo after", root.display())
}

/// An expansion over four times the names takes about four times as long,
/// and finds every match: 20,000 against 80,000 names at the last level.
/// Before, the walk noted each question with a search of those noted so
/// far, and the second took 16 times as long (828 ms against 12.2 s on the
/// host of the incident). The time is the fastest of two runs.
#[test]
fn an_expansion_over_four_times_the_names_takes_about_four_times_as_long() {
	let dir = tempfile::tempdir().expect("tempdir");
	let (small, large) = (dir.path().join("small"), dir.path().join("large"));
	tree(&small, 20);
	tree(&large, 80);
	let took = |root: &Path| {
		let command = format!("set -- '{}'/{PATTERN}; echo \"matched $#\"", root.display());
		(0..2)
			.map(|_| {
				let ran = run_bounded(&command, None, CancelToken::default());
				assert_eq!(ran.output, format!("matched {MATCHES}\n"), "{command}");
				ran.elapsed
			})
			.min()
			.expect("two runs")
	};
	let (small_took, large_took) = (took(&small), took(&large));
	let ratio = large_took.as_secs_f64() / small_took.as_secs_f64();
	eprintln!("20,000 names: {small_took:?}; 80,000 names: {large_took:?}; ratio {ratio:.1}");
	assert!(
		ratio < 8.0,
		"four times the names took {ratio:.1} times as long ({small_took:?} against {large_took:?})"
	);
}

/// Check that a run stopped `stopped_at` from its start ran until then
/// (it did not end early) and reported within a second of it, that the
/// script went no further, and that the process is idle after: the
/// expansion did not go on behind the run.
fn assert_ended(what: &str, elapsed: Duration, output: &str, stopped_at: Duration) {
	let cpu_after = cpu_in_next_2s();
	eprintln!(
		"{what}: reported {:?} after it, {cpu_after:?} of CPU in the 2 s after",
		elapsed.saturating_sub(stopped_at)
	);
	assert!(!output.contains("after"), "the script ran on: {output:?}");
	assert!(elapsed >= stopped_at, "the run ended at {elapsed:?}, before the {what}: {output:?}");
	assert!(
		elapsed <= stopped_at + Duration::from_secs(1),
		"{what} at {stopped_at:?}: the run reported at {elapsed:?}"
	);
	assert!(cpu_after < Duration::from_millis(500), "still running: {cpu_after:?} of CPU in 2 s");
}

/// One expansion over 80,000 names gives the turn back as it goes, once
/// per 4,096 answers (`glob::ANSWERS_PER_TURN`), so the engine can look at
/// a cancel, a kill and the run's timeout in between, and still finds
/// every match. Before, it answered every question in one step. The tally
/// is the process's, so the test runs in a process of its own.
#[test]
fn an_expansion_gives_the_turn_back_as_it_goes() {
	use crate::bash::glob_tally::TURNS;
	const MARKER: &str = "PI_SHELL_TEST_GLOB_TURNS";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::glob_runaway::an_expansion_gives_the_turn_back_as_it_goes",
			MARKER,
		);
		return;
	}
	let dir = tempfile::tempdir().expect("tempdir");
	tree(dir.path(), 80);
	let command = format!("set -- '{}'/{PATTERN}; echo \"matched $#\"", dir.path().display());
	let before = TURNS.load(std::sync::atomic::Ordering::Relaxed);
	let ran = run_bounded(&command, None, CancelToken::default());
	let turns = TURNS.load(std::sync::atomic::Ordering::Relaxed) - before;
	assert_eq!(ran.output, format!("matched {MATCHES}\n"));
	assert!(turns >= 80_000 / 4096, "the expansion gave the turn back {turns} times");
}

/// An earlier pattern's matches are copied out of the op's cache once,
/// while a later pattern's walk gives the turn back: with 80,000 matches
/// of `*/*/*` and a walk of 80,000 names after them, each turn of the walk
/// runs the op again. Before, every turn copied the 80,000 matches, about
/// 20 times in all. The tally is the process's, so the test runs in a
/// process of its own.
#[test]
fn an_earlier_patterns_matches_are_copied_once_while_a_later_one_walks() {
	use crate::bash::glob_tally::{COPIED, TURNS};
	const MARKER: &str = "PI_SHELL_TEST_GLOB_COPIED";
	if std::env::var_os(MARKER).is_none() {
		in_own_process(
			"shell::tests::glob_runaway::an_earlier_patterns_matches_are_copied_once_while_a_later_one_walks",
			MARKER,
		);
		return;
	}
	let dir = tempfile::tempdir().expect("tempdir");
	tree(dir.path(), 80);
	let root = dir.path().display();
	let command = format!("set -- '{root}'/*/*/* '{root}'/{PATTERN}; echo \"matched $#\"");
	let (turns, copied) = (TURNS.load(Ordering::Relaxed), COPIED.load(Ordering::Relaxed));
	let ran = run_bounded(&command, None, CancelToken::default());
	let turns = TURNS.load(Ordering::Relaxed) - turns;
	let copied = COPIED.load(Ordering::Relaxed) - copied;
	eprintln!("{turns} turns given; {copied} paths copied out of the cache");
	assert_eq!(ran.output, format!("matched {}\n", 80_000 + MATCHES));
	assert!(turns >= 80_000 / 4096, "the second walk gave the turn back {turns} times");
	assert!(copied <= 80_000, "the 80,000 matches were copied {copied} times over");
}

/// A background program whose words hold a long expansion in a command
/// substitution is known by its OS pid, as bash's child is: `$!`, read
/// while the expansion gives the turn back, `jobs -p` and the pid the
/// program reports are one number, and `kill $!` and `wait $!` reach it.
/// A command substitution parked on a file-system answer makes a reader of
/// `$!` settle the job on its virtual pid; a turn given back is no wait.
#[cfg(unix)]
#[test]
fn a_background_program_keeps_its_pid_through_a_long_expansion() {
	let dir = tempfile::tempdir().expect("tempdir");
	tree(&dir.path().join("t"), 20);
	let command = format!(
		"/bin/sh -c 'echo $$ > own.pid; exec sleep 30' $(set -- t/{PATTERN}; echo $#) & p=$!\njobs \
		 -p > jobs.txt\nuntil [ -s own.pid ]; do sleep 0.05; done\nread own < own.pid; read j < \
		 jobs.txt\necho \"bang=$p own=$own jobs=$j\"\nkill $p; wait $p; echo \"status=$?\""
	);
	let ran = run_bounded(&command, Some(dir.path()), CancelToken::default());
	let field = |name: &str| {
		ran.output
			.split_whitespace()
			.find_map(|w| w.strip_prefix(name))
			.unwrap_or_else(|| panic!("no {name} in {:?}", ran.output))
			.to_owned()
	};
	let (bang, own, jobs) = (field("bang="), field("own="), field("jobs="));
	assert_eq!(bang, own, "$! is not the program's pid: {:?}", ran.output);
	assert_eq!(jobs, own, "jobs -p is not the program's pid: {:?}", ran.output);
	assert_eq!(
		field("status="),
		"143",
		"kill $!; wait $! did not end the program: {:?}",
		ran.output
	);
}

/// A run timeout of 1 s ends a loop of expansions over 80,000 names within
/// a second of the timeout. Before, the first expansion ran to its end
/// first, 12 s on the host of the incident. The CPU time is the process's,
/// so the test runs in a process of its own.
#[test]
fn a_run_timeout_ends_a_long_expansion() {
	const MARKER: &str = "PI_SHELL_TEST_GLOB_TIMEOUT";
	if std::env::var_os(MARKER).is_none() {
		in_own_process("shell::tests::glob_runaway::a_run_timeout_ends_a_long_expansion", MARKER);
		return;
	}
	let dir = tempfile::tempdir().expect("tempdir");
	tree(dir.path(), 80);
	let ran = run_within(&expand_forever(dir.path()), None, CancelToken::new(Some(1000)), BOUND)
		.unwrap_or_else(|| panic!("the run did not end within {BOUND:?}"));
	assert_ended("the timeout", ran.elapsed, &ran.output, Duration::from_secs(1));
}

/// A cancel (the bash tool's abort signal) 1 s in ends a loop of
/// expansions over 80,000 names within a second. Before, the first
/// expansion ran to its end first. The CPU time is the process's, so the
/// test runs in a process of its own.
#[test]
fn a_cancel_ends_a_long_expansion() {
	const MARKER: &str = "PI_SHELL_TEST_GLOB_CANCEL";
	if std::env::var_os(MARKER).is_none() {
		in_own_process("shell::tests::glob_runaway::a_cancel_ends_a_long_expansion", MARKER);
		return;
	}
	let dir = tempfile::tempdir().expect("tempdir");
	tree(dir.path(), 80);
	let at = Duration::from_secs(1);
	let ran = run_within(&expand_forever(dir.path()), None, aborted_after(at), BOUND)
		.unwrap_or_else(|| panic!("the run did not end within {BOUND:?}"));
	assert_ended("the cancel", ran.elapsed, &ran.output, at);
}

/// A kill of the session's run (`Shell::abort`, as the bash tool's kill of
/// a job does) 1 s in ends a loop of expansions over 80,000 names within a
/// second. Before, the first expansion ran to its end first. The CPU time
/// is the process's, so the test runs in a process of its own.
#[test]
fn a_kill_ends_a_long_expansion() {
	const MARKER: &str = "PI_SHELL_TEST_GLOB_KILL";
	if std::env::var_os(MARKER).is_none() {
		in_own_process("shell::tests::glob_runaway::a_kill_ends_a_long_expansion", MARKER);
		return;
	}
	let dir = tempfile::tempdir().expect("tempdir");
	tree(dir.path(), 80);
	let at = Duration::from_secs(1);
	let command = expand_forever(dir.path());
	let _guard = shell_test_lock().blocking_lock();
	let (tx, rx) = std::sync::mpsc::channel();
	let started = Instant::now();
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(2)
			.enable_all()
			.build()
			.expect("runtime");
		let result = runtime.block_on(async move {
			let shell = Arc::new(Shell::new(None));
			let (chunks, output) = flume::unbounded::<String>();
			let run = tokio::spawn({
				let shell = Arc::clone(&shell);
				async move {
					shell
						.run(
							ShellRunOptions { command, ..Default::default() },
							Some(chunks),
							CancelToken::default(),
						)
						.await
				}
			});
			time::sleep(at).await;
			shell.abort().await;
			let result = run.await.expect("run task").expect("run result");
			let mut text = String::new();
			while let Ok(chunk) = output.recv_async().await {
				text.push_str(&chunk);
			}
			(result.cancelled, text)
		});
		let _ = tx.send((result, started.elapsed()));
	});
	let ((cancelled, output), elapsed) = rx
		.recv_timeout(BOUND)
		.unwrap_or_else(|_| panic!("the run did not end within {BOUND:?}"));
	assert!(cancelled, "the run was not reported cancelled");
	assert_ended("the kill", elapsed, &output, at);
}
