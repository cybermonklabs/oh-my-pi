//! Round 5 rows: a builtin part loop that never reads ends at a cancel and
//! at the run's deadline (`probe::pace_part`), a read held across a snapshot
//! keeps its bytes and its line count, a cancel ends an endless read under
//! CPU load, and a stop that comes after a run ended does not cancel the
//! next run.

#![allow(clippy::disallowed_methods, reason = "test fixtures, not command input the shell holds")]

use std::{
	sync::{
		Arc, Mutex,
		atomic::{AtomicBool, Ordering},
	},
	time::Instant,
};

use super::{
	read_runaway::{Ran, aborted_after, assert_stopped, run_bounded, run_bounded_held, shown},
	read_runaway_kit::{assert_linear, sparse},
	*,
};
use crate::{
	cancel::AbortReason,
	testkit::{FakeHost, Fault, Outcome, run_script},
};

/// When the deadline or the cancel comes: 1 s after the run starts.
const STOP: Duration = Duration::from_secs(1);

/// The most a run may take to report after its deadline or cancel (the
/// owner's bound).
const REPORT_SLACK: Duration = Duration::from_secs(1);

fn assert_reported_in_time(ran: &Ran, command: &str) {
	eprintln!("{command}: reported after {:?}, {:?}", ran.elapsed, ran.result);
	assert!(
		ran.elapsed <= STOP + REPORT_SLACK,
		"{command}: reported after {:?}, more than {REPORT_SLACK:?} after the stop at {STOP:?}: \
		 {:?} {}",
		ran.elapsed,
		ran.result,
		shown(&ran.output)
	);
}

// ── A builtin part loop that never reads ────────────────────────────────

/// A PATH of 16 directories that do not exist: each name of the rows below
/// costs 16 probes, so their op of 300 000 names outlasts [`STOP`] on any
/// runner. With one such directory the whole op ended by itself in
/// 0.63-0.97 s on a 4-CPU Ubuntu runner (platform checks run 52525087615),
/// before the stop at 1 s: the rows saw no cancel and failed on `after`.
fn missing_path() -> String {
	let sep = if cfg!(windows) { ";" } else { ":" };
	(1..=16)
		.map(|i| format!("/definitely-missing-{i}"))
		.collect::<Vec<_>>()
		.join(sep)
}

/// `hash` asks one PATH search per name: 300 000 parts in one op, none of
/// them a read. Before, no part paced the op, so neither a cancel nor the
/// run's deadline ended it: the run reported only when its task was dropped
/// after `CANCEL_RUN_GRACE` (3.00 s ubuntu, 6.02 s Windows).
fn hash_many() -> String {
	format!("PATH='{}'; hash {{1..300000}} 2>/dev/null; echo after", missing_path())
}

/// `type -P`, one PATH search per name.
fn type_many() -> String {
	format!("PATH='{}'; type -P {{1..300000}} >/dev/null 2>&1; echo after", missing_path())
}

/// Control: the same 300 000 words expanded for a builtin that asks no
/// probe end at once, so the time of the rows below is the part loop's.
#[test]
fn part_loop_control_the_words_expand_at_once() {
	super::read_runaway_kit::alone!();
	let command = "PATH=/definitely-missing; : {1..300000}; echo after";
	let ran = run_bounded(command, None, CancelToken::default());
	eprintln!("{command}: {:?}", ran.elapsed);
	assert!(ran.output.contains("after"), "{}", shown(&ran.output));
	assert!(ran.elapsed < Duration::from_secs(10), "{command}: took {:?}", ran.elapsed);
}

/// Control: `hash` of a few names ends and the script goes on.
#[test]
fn part_loop_control_hash_of_a_few_names_ends() {
	super::read_runaway_kit::alone!();
	let command = "PATH=/definitely-missing; hash {1..20} 2>/dev/null; echo after";
	let ran = run_bounded(command, None, CancelToken::default());
	assert!(ran.output.contains("after"), "{}", shown(&ran.output));
}

/// The precondition of the rows below: their op was still running when
/// the stop came at [`STOP`]. A run whose `after` reached the test before
/// then finished by itself first, saw no stop, and tells nothing: it fails
/// here, by that name, never as "the script ran on". (Each run starts
/// after its token, so `after` seen at or past `STOP` came after the stop.)
fn assert_running_at_the_stop(ran: &Ran, command: &str) {
	if let Some(at) = ran.seen_at("after") {
		assert!(
			at >= STOP,
			"precondition: {command} finished by itself {at:?} after its start, before the stop at \
			 {STOP:?}, so the row saw no stop: its work is too short for this runner: {:?}",
			ran.result
		);
	}
}

#[test]
fn a_cancel_ends_hash_of_many_names() {
	super::read_runaway_kit::alone!();
	let command = hash_many();
	let ran = run_bounded(&command, None, aborted_after(STOP));
	assert_running_at_the_stop(&ran, &command);
	assert_reported_in_time(&ran, &command);
	assert_stopped(&ran, &command);
}

#[test]
fn the_deadline_ends_hash_of_many_names() {
	super::read_runaway_kit::alone!();
	let command = hash_many();
	let ran = run_bounded(&command, None, CancelToken::with_timeout(Some(STOP)));
	assert_running_at_the_stop(&ran, &command);
	assert!(ran.result.timed_out, "no timeout: {:?} {}", ran.result, shown(&ran.output));
	assert_reported_in_time(&ran, &command);
	assert_stopped(&ran, &command);
}

#[test]
fn a_cancel_ends_type_of_many_names() {
	super::read_runaway_kit::alone!();
	let command = type_many();
	let ran = run_bounded(&command, None, aborted_after(STOP));
	assert_running_at_the_stop(&ran, &command);
	assert_reported_in_time(&ran, &command);
	assert_stopped(&ran, &command);
}

/// `dir/names`: the names `1` to `n`, one per line.
fn names(dir: &std::path::Path, n: usize) {
	let text = (1..=n).fold(String::new(), |mut text, i| {
		use std::fmt::Write as _;
		writeln!(text, "{i}").expect("writing to a String cannot fail");
		text
	});
	std::fs::write(dir.join("names"), text).expect("write names");
}

/// `command` over the names of `names` takes time linear in their count:
/// each part continues at its name ([`Ctx::operands_start`]). Before, each
/// part ran the builtin again from its first name and walked every answer
/// before it: O(n²) for the op.
///
/// [`Ctx::operands_start`]: crate::bash::vm::builtins::Ctx::operands_start
fn assert_names_take_linear_time(command: &str) {
	assert_linear(command, names, |ran, n| {
		assert!(ran.output.contains("after"), "{command} over {n} names: {}", shown(&ran.output));
	});
}

#[test]
fn hash_of_many_names_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_names_take_linear_time(
		"PATH=/definitely-missing; hash $(<names) 2>/dev/null; echo after",
	);
}

#[test]
fn type_of_many_names_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_names_take_linear_time(
		"PATH=/definitely-missing; type -P $(<names) >/dev/null 2>&1; echo after",
	);
}

#[test]
fn command_v_of_many_names_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_names_take_linear_time(
		"PATH=/definitely-missing; command -v $(<names) >/dev/null 2>&1; echo after",
	);
}

#[test]
fn zsh_hash_of_many_names_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_names_take_linear_time(
		"emulate zsh -c 'PATH=/definitely-missing; hash $(<names)' 2>/dev/null; echo after",
	);
}

#[test]
fn zsh_whence_of_many_names_takes_linear_time() {
	super::read_runaway_kit::alone!();
	assert_names_take_linear_time(
		"emulate zsh -c 'PATH=/definitely-missing; whence -p $(<names)' >/dev/null 2>&1; echo after",
	);
}

// ── A read held across a snapshot ───────────────────────────────────────

/// `src` with no snapshot and with one at every op (and every other block).
/// `delay` is a native command pending for 4 polls: the writer waits there,
/// so the reader runs and blocks holding part of its input, and a snapshot
/// lands while it holds it. (A writer that never waits runs to its end
/// first: the reader then reads everything in one turn, and no snapshot
/// sees a read half done.)
fn under_snapshots(src: &[u8]) -> (Outcome, Outcome) {
	let host = || {
		let mut host = FakeHost::new();
		host.countdown("delay", 4, 0);
		host
	};
	let base = run_script(host(), src, &[], Fault::None);
	let hit = run_script(host(), src, &[], Fault::Snapshot { every: 1 });
	eprintln!(
		"base: {:?} {:?} {}; snapshots: {:?} {:?} {} ({} snapshots)",
		String::from_utf8_lossy(&base.stdout),
		String::from_utf8_lossy(&base.stderr),
		base.status,
		String::from_utf8_lossy(&hit.stdout),
		String::from_utf8_lossy(&hit.stderr),
		hit.status,
		hit.snapshots
	);
	(base, hit)
}

/// `read` of a pipe whose writer waits after `ab`: the reader blocks holding
/// `ab`, a snapshot lands, and the restored read still has `ab`. A restore
/// that dropped the bytes a read held would print `got c`.
#[test]
fn a_read_held_across_a_snapshot_keeps_its_bytes() {
	super::read_runaway_kit::alone!();
	let src = b"{ printf ab; delay; printf 'c\\n'; } | { read x; echo \"got $x\"; }";
	let (base, hit) = under_snapshots(src);
	assert_eq!(String::from_utf8_lossy(&base.stdout), "got abc\n", "the run with no snapshot");
	assert!(hit.snapshots > 0, "no snapshot landed");
	assert_eq!(
		(String::from_utf8_lossy(&hit.stdout), hit.status),
		(String::from_utf8_lossy(&base.stdout), base.status),
		"differs under snapshots"
	);
}

/// `mapfile -n 3` of a pipe whose writer waits after two lines: the reader
/// blocks holding `a\nb\n` (two delimiters seen), a snapshot lands, and the
/// restored read still stops at the third line, leaving `d` for the next
/// reader. Before, a restore set the delimiters seen to 0 (the image keeps
/// the bytes, not the count), so the read went on past `c` and took `d`.
#[test]
fn mapfile_n_held_across_a_snapshot_stops_at_its_last_line() {
	super::read_runaway_kit::alone!();
	let src = b"{ echo a; echo b; delay; echo c; echo d; } | { mapfile -t -n 3 x; echo \"${#x[@]} ${x[*]}\"; read y; echo \"rest=$y\"; }";
	let (base, hit) = under_snapshots(src);
	assert_eq!(
		String::from_utf8_lossy(&base.stdout),
		"3 a b c\nrest=d\n",
		"the run with no snapshot"
	);
	assert!(hit.snapshots > 0, "no snapshot landed");
	assert_eq!(
		(String::from_utf8_lossy(&hit.stdout), hit.status),
		(String::from_utf8_lossy(&base.stdout), base.status),
		"differs under snapshots"
	);
}

// ── A cancel under CPU load ─────────────────────────────────────────────

/// A run cancelled under load, with the times that say where its report
/// went: when the token's own thread fired the cancel (that thread is
/// starved by the load too) and when the run reported.
///
/// The rows measure from the moment the cancel fired, not from when it was
/// asked: on the Windows runners the starved sender is the late part. At
/// 36e19feb (run 52411213161) it fired at 1.50 s and 1.61 s for a cancel
/// asked at 1 s, and the run reported 1.52 s and 1.64 s after it fired,
/// for the read that waits as much as for the endless read: neither time
/// is the read loop's. With the cancel looked at in the read loop
/// (run 52413202014) the waiting read's cancel fired at 1.41 s and the run
/// reported 0.80 s after it. Six loaded runs of each row (run 52422457268)
/// hold the 1 s bound on every platform: on Windows the cancel fired at
/// 1.08-1.37 s and the run reported 0.39-0.93 s after it; on Ubuntu it
/// fired at 1.00-1.01 s and the run reported 2-25 ms after it.
///
/// Where the Windows time goes (a probe run with a mark at each thread hop
/// of the cancel path, run 52450020624, three runs of each row): of the
/// 340-648 ms between the cancel firing and the run reporting, all but
/// 0.5 ms passes between the thread that saw the abort (`await_run`, 0.1 ms
/// after the cancel fired) and the poll of the session's `run_with` task
/// that sees the session's cancel. Every later hop (the driver applies the
/// cancel, the run ends, the reply, the join) takes less than 0.5 ms. On
/// Ubuntu the same hop takes 0.2-2.9 ms. Under the same load a thread on
/// the Windows runner waits 33-63 ms for a CPU (sleep overshoot 33-60 ms,
/// gaps between its runs a median of 38 ms and at most 63 ms), so the hop
/// is 5 to 10 such waits, not one. On Windows the woken `run_with` task was
/// polled on the driver's own worker thread every time, on Ubuntu on
/// another one.
///
/// So the rows hold the owner's bound ([`REPORT_SLACK`]) where a woken
/// thread gets a CPU within a tenth of it, and past that measure the run
/// against a control in the same run ([`Loaded::waited`]): how long a woken
/// thread waited for a CPU under this load while the cancel went through.
/// Ten loaded runs of the waiting read on Windows (run 52656493374) reported
/// 0.34-0.70 s after the cancel nine times in ten, and 1.43 s and 1.08 s
/// once each, at head and base alike.
struct Loaded {
	ran:    Ran,
	/// When the cancel fired, from the start.
	fired:  Duration,
	/// The longest a woken thread waited for a CPU while the cancel went
	/// through: the most a sleep of [`RULER_SLEEP`] beside the run
	/// overshot, of the sleeps that ended after the cancel fired and began
	/// before the run reported.
	waited: Duration,
	/// Load threads and CPUs.
	load:   (usize, usize),
}

/// The sleep whose overshoot [`Loaded::waited`] reads.
const RULER_SLEEP: Duration = Duration::from_millis(1);

/// The most waits for a CPU the cancel's path holds: run 52450020624 found
/// its time in 5 to 10 waits of a woken thread (above).
const PATH_WAITS: u32 = 10;

/// `command` in `cwd`, cancelled [`STOP`] after it starts while twice as
/// many threads as CPUs spin. The load stops before this returns. It holds
/// the shell test lock over the load, so no other shell run of this process
/// runs starved beside it (nextest gives these rows every test thread:
/// `.config/nextest.toml`).
fn cancel_under_load(command: &str, cwd: Option<&std::path::Path>) -> Loaded {
	let _guard = shell_test_lock().blocking_lock();
	let spin = Arc::new(AtomicBool::new(true));
	let cpus = std::thread::available_parallelism().map_or(2, |n| n.get());
	let threads: Vec<_> = (0..2 * cpus)
		.map(|_| {
			let spin = Arc::clone(&spin);
			std::thread::spawn(move || {
				let mut x = 0u64;
				while spin.load(Ordering::Relaxed) {
					x = std::hint::black_box(x.wrapping_mul(6364136223846793005).wrapping_add(1));
				}
			})
		})
		.collect();
	let started = Instant::now();
	let ruling = Arc::new(AtomicBool::new(true));
	let ruler = {
		let ruling = Arc::clone(&ruling);
		std::thread::spawn(move || {
			let mut sleeps = Vec::new();
			while ruling.load(Ordering::Relaxed) {
				let from = started.elapsed();
				std::thread::sleep(RULER_SLEEP);
				sleeps.push((from, started.elapsed()));
			}
			sleeps
		})
	};
	let fired = Arc::new(Mutex::new(None));
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	{
		let fired = Arc::clone(&fired);
		std::thread::spawn(move || {
			std::thread::sleep(STOP);
			*fired.lock().expect("fired") = Some(started.elapsed());
			abort.abort(AbortReason::User);
		});
	}
	let ran = run_bounded_held(command, cwd, token);
	ruling.store(false, Ordering::Relaxed);
	let sleeps = ruler.join().expect("the ruler");
	spin.store(false, Ordering::Relaxed);
	for t in threads {
		t.join().expect("load thread");
	}
	let fired = fired.lock().expect("fired").unwrap_or(ran.elapsed);
	// The ruler sleeps until it is told to stop, after the run reported, so
	// one of its sleeps spans the report.
	let waited = sleeps
		.iter()
		.filter(|&&(from, to)| to >= fired && from <= ran.elapsed)
		.map(|&(from, to)| (to - from).saturating_sub(RULER_SLEEP))
		.max()
		.expect("UNKNOWN: no sleep of the ruler spans the cancel");
	eprintln!(
		"{command}: under {} load threads on {cpus} CPUs the cancel fired at {fired:?} (asked at \
		 {STOP:?}), the run reported at {:?}, {:?} after it fired; a woken thread waited up to \
		 {waited:?} for a CPU meanwhile ({} sleeps of {RULER_SLEEP:?}): {:?}",
		2 * cpus,
		ran.elapsed,
		ran.elapsed.saturating_sub(fired),
		sleeps.len(),
		ran.result
	);
	Loaded { ran, fired, waited, load: (2 * cpus, cpus) }
}

/// The run of `loaded` reported within [`REPORT_SLACK`] of the moment its
/// cancel fired, or within [`PATH_WAITS`] of the longest wait for a CPU the
/// same run saw ([`Loaded::waited`]) where those are longer. Either bound
/// stays below [`CANCEL_RUN_GRACE`], after which a run reports with no
/// cancel seen; where ten such waits reach it the row can tell neither.
fn assert_reported_after_the_cancel(loaded: &Loaded, command: &str) {
	let after = loaded.ran.elapsed.saturating_sub(loaded.fired);
	if after <= REPORT_SLACK {
		return;
	}
	let waits = loaded.waited * PATH_WAITS;
	assert!(
		waits < CANCEL_RUN_GRACE,
		"UNKNOWN: {command}: reported {after:?} after the cancel, and a woken thread waited up to \
		 {:?} for a CPU meanwhile: {PATH_WAITS} such waits reach the {CANCEL_RUN_GRACE:?} after \
		 which a run reports with no cancel seen",
		loaded.waited
	);
	assert!(
		after <= waits,
		"{command}: reported {after:?} after the cancel fired at {:?}, more than {REPORT_SLACK:?} \
		 and more than {PATH_WAITS} waits of the longest {:?} a woken thread waited for a CPU \
		 meanwhile: {:?} {}",
		loaded.fired,
		loaded.waited,
		loaded.ran.result,
		shown(&loaded.ran.output)
	);
}

/// `read x < huge` (1 TiB of NULs, a regular file on every platform; the
/// read drops NULs, so it holds nothing and never ends) cancelled at 1 s
/// while twice as many threads as CPUs spin: the run reports within 1 s of
/// the cancel, or within the same run's ten waits for a CPU where those are
/// longer ([`assert_reported_after_the_cancel`]), and the process is idle
/// once the load stops.
#[test]
fn a_cancel_ends_an_endless_read_under_cpu_load() {
	super::read_runaway_kit::alone!();
	let dir = tempfile::tempdir().expect("temp dir");
	sparse(dir.path(), "huge");
	let command = "read x < huge; echo after";
	let loaded = cancel_under_load(command, Some(dir.path()));
	eprintln!("load {:?}, fired {:?}", loaded.load, loaded.fired);
	assert_reported_after_the_cancel(&loaded, command);
	assert_stopped(&loaded.ran, command);
}

/// Control for [`a_cancel_ends_an_endless_read_under_cpu_load`]: under the
/// same load, a cancel of a read that waits (a pipe from `sleep`, no CPU of
/// its own). Its time is the cancel's path through the threads (the token's
/// thread, the run's task, the session's driver, the test's thread), with no
/// read loop in it: it says how much of the endless read's time is the
/// read's own.
#[test]
fn a_cancel_ends_a_waiting_read_under_cpu_load() {
	super::read_runaway_kit::alone!();
	let command = "PATH=/definitely-missing; { sleep 1000; } | read x; echo after";
	let loaded = cancel_under_load(command, None);
	eprintln!("load {:?}, fired {:?}", loaded.load, loaded.fired);
	assert_reported_after_the_cancel(&loaded, command);
	assert_stopped(&loaded.ran, command);
}

// ── A stop after the run ended ──────────────────────────────────────────

/// A stop that comes after the run's script ended, but before the run's
/// reply reached its future, does not cancel the next run.
///
/// `await_run` stops a run through the session's [`RunStopper`]: it raises
/// the cancel level of the run in flight, and the driver reads that level
/// only while that run runs, so a run that already ended takes nothing from
/// it. A cancel sent straight to the engine at that point
/// ([`ControlHandle::cancel`]) finds no run to stop: the engine keeps it and
/// applies it at its next step. If that step is the start of the next run,
/// the run ends at once with status 143 before its first command; if the
/// driver takes an idle turn first, the turn absorbs the cancel and nothing
/// shows it. That race let a plant of the direct cancel pass this row (2 of 2
/// runs on Ubuntu, 1 of 2 on Windows). So the driver runs on a runtime of its
/// own with one worker, and the row holds that worker from the end of run 1's
/// script until run 2 is queued: the driver's next step is then the start of
/// run 2, and a cancel kept from run 1 always lands on it.
///
/// [`ControlHandle::cancel`]: crate::bash::ControlHandle::cancel
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stop_after_the_run_ended_does_not_cancel_the_next_run() {
	let dir = tempfile::tempdir().expect("temp dir");
	let env = std::env::vars()
		.map(|(k, v)| (BString::from(k), BString::from(v)))
		.collect();
	let cwd = BString::from(dir.path().to_string_lossy().replace('\\', "/"));
	// The driver's own runtime: one worker, which the row can hold. It is shut
	// down without waiting, also when the row panics: a runtime dropped inside
	// the test's own runtime would panic again.
	struct DriverRuntime(Option<tokio::runtime::Runtime>);
	impl Drop for DriverRuntime {
		fn drop(&mut self) {
			if let Some(rt) = self.0.take() {
				rt.shutdown_background();
			}
		}
	}
	let driver_rt = DriverRuntime(Some(
		tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.expect("the driver's runtime"),
	));
	let driver = driver_rt
		.0
		.as_ref()
		.expect("the driver's runtime")
		.handle()
		.clone();
	let session = Session::new(SessionConfig {
		env,
		cwd,
		fs: Box::new(crate::sys::StdFs::default()),
		vfs: None,
		runtime: driver.clone(),
		output_decoding: None,
		term_grace: crate::host::TERM_GRACE,
	})
	.expect("session");
	let stopper = Arc::new(std::sync::OnceLock::new());
	let _ = stopper.set(session.stopper());
	let cancel = CancellationToken::new();
	let (ended_tx, ended_rx) = tokio::sync::oneshot::channel();
	let done1 = dir.path().join("done1");
	let mut task = tokio::spawn({
		let cancel = cancel.clone();
		async move {
			let mut session = session;
			let outcome = {
				let run = session.run_with(
					RunOptions::new(": > done1; sleep 0.3"),
					RunStdio::default(),
					cancel.clone(),
				);
				tokio::pin!(run);
				// Poll the run until its script has written `done1`.
				let started = Instant::now();
				while !done1.exists() {
					assert!(started.elapsed() < Duration::from_secs(20), "run 1 did not start");
					let polled = tokio::time::timeout(Duration::from_millis(10), &mut run).await;
					assert!(polled.is_err(), "run 1 reported before its script wrote done1");
				}
				// From here the run's future is not polled: its script ends
				// (`sleep 0.3`), and its reply waits unread.
				tokio::time::sleep(Duration::from_secs(1)).await;
				let _ = ended_tx.send(());
				cancel.cancelled().await;
				run.await
			};
			(session, outcome)
		}
	});
	ended_rx.await.expect("run 1's script ended");
	// Hold the driver's worker: until it is released, the driver takes no
	// step, so no idle turn can take a cancel before run 2 is queued.
	let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
	let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
	driver.spawn(async move {
		let _ = held_tx.send(());
		let _ = release_rx.recv();
	});
	held_rx
		.recv_timeout(Duration::from_secs(20))
		.expect("the driver's worker is held");
	let mut ct = CancelToken::default();
	let abort = ct.emplace_abort_token();
	abort.abort(AbortReason::User);
	let stopped = await_run(&mut task, &ct, &RunDeadline::default(), &cancel, &stopper).await;
	let (mut session, outcome) = match stopped {
		Err((AbortReason::User, Some(Ok(joined)))) => joined,
		Err((reason, Some(Ok(_)))) => panic!("await_run stopped run 1 for {reason:?}, not the abort"),
		Err((_, Some(Err(err)))) => panic!("run 1's task failed: {err}"),
		Err((_, None)) => panic!("run 1 did not wind down after the stop: its task was dropped"),
		Ok(_) => panic!("await_run returned run 1 without the abort"),
	};
	let outcome = outcome.expect("run 1");
	assert_eq!(outcome.status, 0, "run 1: {outcome:?}");
	let ran2 = dir.path().join("ran2");
	let run2 = session.run_with(
		RunOptions::new(": > ran2; echo after"),
		RunStdio::default(),
		CancellationToken::new(),
	);
	tokio::pin!(run2);
	// The first poll queues run 2; no reply can come while the driver is held.
	assert!(
		tokio::time::timeout(Duration::from_millis(50), &mut run2)
			.await
			.is_err(),
		"run 2 reported while the driver was held"
	);
	release_tx.send(()).expect("release the driver's worker");
	let run2 = tokio::time::timeout(Duration::from_secs(10), run2)
		.await
		.expect("run 2 reports within 10 s")
		.expect("run 2");
	eprintln!(
		"run 2: status {}, cancelled {}, ran2 exists {}",
		run2.status,
		run2.cancelled,
		ran2.exists()
	);
	assert_eq!(run2.status, 0, "run 2: {run2:?}");
	assert!(!run2.cancelled, "run 2: {run2:?}");
	assert!(ran2.exists(), "run 2 did not run its first command: {run2:?}");
}
