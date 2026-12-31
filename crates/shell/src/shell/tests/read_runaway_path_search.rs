//! A builtin that asks a PATH search per name (`hash`, `type -P`) ends at a
//! cancel and at the run's deadline: each search is paced as the reads of
//! an op's turn are, so many names cannot keep the op from its safepoint.
//! The stop comes once a PATH search is under way (the first `stat` of a
//! candidate, `probe::tally`), not during the run's start or its brace
//! expansion. A turn given back looks nothing up again.

use std::{
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::Instant,
};

use parking_lot::Mutex;

use super::{
	read_runaway_kit::on_gvisor,
	read_runaway_rest::{assert_stopped, run_bounded, shown},
	*,
};
use crate::{
	bash::input_tally as probe_tally,
	cancel::{AbortReason, Deadline},
};

/// When the deadline comes: 1 s after its clock starts.
const STOP: Duration = Duration::from_secs(1);

/// The most a run may take to report after its deadline or cancel (the
/// owner's bound).
const REPORT_SLACK: Duration = Duration::from_secs(1);

/// A run whose stop no step saw reports only when its task is dropped,
/// `CANCEL_RUN_GRACE` after the stop: the slack is shorter, so a run that
/// reports within it had its stop seen.
const _: () = assert!(REPORT_SLACK.as_millis() < CANCEL_RUN_GRACE.as_millis());

/// The bound on a report after a stop: [`REPORT_SLACK`], and under gVisor
/// ([`on_gvisor`]) `CANCEL_RUN_GRACE`: a run reported before it saw its
/// stop, and one whose stop no step saw reports only after it.
fn slack() -> Duration {
	if on_gvisor() {
		CANCEL_RUN_GRACE
	} else {
		REPORT_SLACK
	}
}

/// The PATH candidates whose `stat` the shell has asked so far, in this
/// process.
fn stats() -> usize {
	probe_tally::PATH_STATS.load(Ordering::Relaxed)
}

/// The number of entries of [`missing_path`].
const MISSING: usize = 16;

/// A PATH of [`MISSING`] directories that do not exist: each name of the
/// rows below costs that many probes, so their op of 300 000 names outlasts
/// [`STOP`] on any runner.
fn missing_path() -> String {
	let sep = if cfg!(windows) { ";" } else { ":" };
	(1..=MISSING)
		.map(|i| format!("/definitely-missing-{i}"))
		.collect::<Vec<_>>()
		.join(sep)
}

/// `hash` asks one PATH search per name: 300 000 searches in one op, none
/// of them a read.
fn hash_many() -> String {
	format!("PATH='{}'; hash {{1..300000}} 2>/dev/null; echo after", missing_path())
}

/// `type -P`, one PATH search per name.
fn type_many() -> String {
	format!("PATH='{}'; type -P {{1..300000}} >/dev/null 2>&1; echo after", missing_path())
}

/// A token aborted as soon as a PATH search is under way: once the shell
/// asks the first `stat` of a PATH candidate past `before` (the tally when
/// the row starts). With when it was aborted; `None` while no search has
/// started. Set `done` once the run has ended: the watch stops.
fn aborted_in_a_search(
	before: usize,
	done: Arc<AtomicBool>,
) -> (CancelToken, Arc<Mutex<Option<Instant>>>) {
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	let stopped = Arc::new(Mutex::new(None));
	let at = Arc::clone(&stopped);
	std::thread::spawn(move || {
		while !done.load(Ordering::Relaxed) {
			if stats() > before {
				*at.lock() = Some(Instant::now());
				abort.abort(AbortReason::User);
				return;
			}
			std::thread::sleep(Duration::from_millis(1));
		}
	});
	(token, stopped)
}

/// Run `command`, cancelled once its PATH search is under way, and check
/// that it reported within [`slack`] of that cancel and ran nothing after
/// it.
fn assert_a_cancel_in_the_search_ends(command: &str) {
	let before = stats();
	let done = Arc::new(AtomicBool::new(false));
	let (token, stopped) = aborted_in_a_search(before, Arc::clone(&done));
	let ran = run_bounded(command, None, token);
	let ended = Instant::now();
	done.store(true, Ordering::Relaxed);
	let Some(at) = *stopped.lock() else {
		panic!(
			"precondition: {command} asked no PATH stat, so the cancel never came and the row tells \
			 nothing: {:?} {}",
			ran.result,
			shown(&ran.output)
		);
	};
	let after_stop = ended.saturating_duration_since(at);
	eprintln!("{command}: reported {after_stop:?} after the cancel, {:?}", ran.result);
	assert!(
		after_stop < slack(),
		"{command}: reported {after_stop:?} after the cancel in its PATH search, {:?} or more: {:?} \
		 {}",
		slack(),
		ran.result,
		shown(&ran.output)
	);
	assert_stopped(&ran, command);
}

/// Control: `hash` of a few names ends and the script goes on.
#[test]
fn path_search_control_hash_of_a_few_names_ends() {
	super::read_runaway_kit::alone!();
	let command = format!("PATH='{}'; hash {{1..20}} 2>/dev/null; echo after", missing_path());
	let ran = run_bounded(&command, None, CancelToken::default());
	assert!(ran.output.contains("after"), "{}", shown(&ran.output));
}

/// A search that gives the turn back between two names finds every name,
/// on either side of the turn, and asks each candidate once: `type -P` of
/// 20 names that each sit in the last of 17 PATH entries costs 17
/// candidates a name, so the turn comes after the 16th name (272 of 256);
/// the 4 names after it are found as the 16 before it were, and the 340
/// `stat`s are 20 x 17, none asked again.
#[cfg(unix)]
#[test]
fn a_search_given_back_between_names_finds_each_name_once() {
	use std::os::unix::fs::PermissionsExt as _;
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	for i in 1..=20 {
		let path = dir.path().join(format!("n{i}"));
		std::fs::write(&path, "#!/bin/sh\n").expect("write a program");
		std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
			.expect("make it executable");
	}
	let dir_text = dir.path().to_string_lossy().into_owned();
	let command = format!("PATH='{}:{dir_text}'; type -P n{{1..20}}; echo after", missing_path());
	let (stats_before, turns_before) = (stats(), probe_tally::PATH_TURNS.load(Ordering::Relaxed));
	let ran = run_bounded(&command, None, CancelToken::default());
	let asked = stats() - stats_before;
	let turns = probe_tally::PATH_TURNS.load(Ordering::Relaxed) - turns_before;
	let want: String = (1..=20)
		.map(|i| format!("{dir_text}/n{i}"))
		.map(|line| line + "\n")
		.collect::<String>()
		+ "after\n";
	assert_eq!(ran.output, want, "a name on one side of the turn was not found: {:?}", ran.result);
	assert_eq!(
		turns,
		1,
		"the search was to give the turn back once, after the 16th name: {} {:?}",
		shown(&ran.output),
		ran.result
	);
	assert_eq!(
		asked,
		20 * (MISSING + 1),
		"a candidate was asked again after the turn: {} {:?}",
		shown(&ran.output),
		ran.result
	);
}

#[test]
fn a_cancel_ends_hash_of_many_names() {
	super::read_runaway_kit::alone!();
	assert_a_cancel_in_the_search_ends(&hash_many());
}

/// A turn given back is no spin of the engine (`sys::work`): `type -P` of
/// 2000 names over 16 missing entries gives the turn back 125 times, each
/// a park of the same op on the same key with no park of the drive loop
/// between. A spin is counted for a retry that made no progress; each of
/// those turns made some. The bound is a quarter of the turns: counted as
/// retries, they make about as many spins as turns.
#[test]
fn turns_given_back_in_a_search_are_no_spins() {
	super::read_runaway_kit::alone!();
	let command =
		format!("PATH='{}'; type -P {{1..2000}} >/dev/null 2>&1; echo after", missing_path());
	let (spins_before, turns_before) =
		(crate::sys::work::spins(), probe_tally::PATH_TURNS.load(Ordering::Relaxed));
	let ran = run_bounded(&command, None, CancelToken::default());
	let spun = crate::sys::work::spins() - spins_before;
	let turns = probe_tally::PATH_TURNS.load(Ordering::Relaxed) - turns_before;
	assert!(ran.output.contains("after"), "{} {:?}", shown(&ran.output), ran.result);
	assert!(
		turns >= 100,
		"precondition: the search gave the turn back {turns} times, not 125, so the row tells \
		 nothing: {:?}",
		ran.result
	);
	assert!(
		spun * 4 < turns as u64,
		"{spun} spins for {turns} turns given back: a turn was counted as a retry with no progress"
	);
}

/// The run's deadline comes inside its PATH search: its clock stands still
/// (a paused [`Deadline`]) until the shell asks the first PATH `stat`, and
/// then runs [`STOP`]. The run reported within [`slack`] of the deadline's
/// expiry, read from the deadline as its clock started.
#[test]
fn the_deadline_ends_hash_of_many_names() {
	super::read_runaway_kit::alone!();
	let command = hash_many();
	let before = stats();
	let deadline = Arc::new(Deadline::new(STOP));
	deadline.pause();
	let done = Arc::new(AtomicBool::new(false));
	let expiry = Arc::new(Mutex::new(None));
	{
		let (deadline, done, expiry) =
			(Arc::clone(&deadline), Arc::clone(&done), Arc::clone(&expiry));
		std::thread::spawn(move || {
			while !done.load(Ordering::Relaxed) {
				if stats() > before {
					deadline.resume();
					*expiry.lock() = deadline.remaining().map(|left| Instant::now() + left);
					return;
				}
				std::thread::sleep(Duration::from_millis(1));
			}
		});
	}
	let ran = run_bounded(&command, None, CancelToken::with_deadline(Some(deadline)));
	let ended = Instant::now();
	done.store(true, Ordering::Relaxed);
	let Some(expired) = *expiry.lock() else {
		panic!(
			"precondition: {command} asked no PATH stat, so the deadline's clock never started and \
			 the row tells nothing: {:?} {}",
			ran.result,
			shown(&ran.output)
		);
	};
	assert!(ran.result.timed_out, "no timeout: {:?} {}", ran.result, shown(&ran.output));
	let after_expiry = ended.saturating_duration_since(expired);
	eprintln!("{command}: reported {after_expiry:?} after the deadline, {:?}", ran.result);
	assert!(
		after_expiry < slack(),
		"{command}: reported {after_expiry:?} after the deadline in its PATH search, {:?} or more: \
		 {:?} {}",
		slack(),
		ran.result,
		shown(&ran.output)
	);
	assert_stopped(&ran, &command);
}

#[test]
fn a_cancel_ends_type_of_many_names() {
	super::read_runaway_kit::alone!();
	assert_a_cancel_in_the_search_ends(&type_many());
}
