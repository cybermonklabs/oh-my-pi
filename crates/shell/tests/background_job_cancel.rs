//! Cancelling a run reaches the in-process background jobs it started, so a
//! run cancelled while it `wait`s on one ends at once and reports why (its
//! result says it timed out; like bash killed by a signal, the shell prints
//! nothing).
#![cfg(unix)]

use omp_shell::{Shell, ShellOptions, ShellRunOptions, cancel::CancelToken, testkit};

/// Each `&` job had a token of its own that the run's token did not reach, so
/// the cancelled run sat in `wait` until the host's grace aborted it.
///
/// The shell's cancel grace ([`ShellOptions::cancel_grace`]) widens its inner
/// TERM and reader grace past the test runner's own bound, not the fixed outer
/// abort of the run task (`CANCEL_RUN_GRACE`). A run whose cancel never
/// reaches its background job, or whose output shutdown waits for the reader
/// grace, hits that abort, which marks its output incomplete. Asserting
/// `!result.output_incomplete` rejects that fallback rather than a wall-clock
/// assertion that a loaded host beats. Each job outlives the runner's bound.
#[tokio::test(flavor = "multi_thread")]
async fn cancelled_run_stops_waiting_on_its_background_job() {
	let secs = testkit::child::LIFETIME.as_secs();
	for script in [
		format!("sleep {secs} & wait; echo after"),
		format!("{{ sleep {secs}; }} & wait %1; echo after"),
	] {
		let (tx, rx) = flume::unbounded::<String>();
		let shell = Shell::new(Some(ShellOptions {
			cancel_grace: Some(testkit::child::LIFETIME),
			..Default::default()
		}));
		let result = shell
			.run(
				ShellRunOptions { command: script.clone(), ..Default::default() },
				Some(tx),
				CancelToken::new(Some(300)),
			)
			.await
			.expect("run");
		let output: String = rx.drain().collect();

		assert!(!output.contains("after"), "`{script}` kept running: {output:?}");
		assert_eq!((result.exit_code, result.timed_out), (None, true), "`{script}`");
		assert!(
			!result.output_incomplete,
			"`{script}` did not complete cancellation and output shutdown: {result:?}"
		);
	}
}
