//! A stopped run whose task does not wind down within `CANCEL_RUN_GRACE`
//! is dropped with no word that it ended: its result says its stop is not
//! confirmed (`stop_unconfirmed`), so a caller does not report it stopped.
//!
//! The clock is paused, so the grace passes at once.

use super::*;

/// The run's task: it ends once the run's cancel fires, or never.
fn run_task(
	cancel: &CancellationToken,
	ends_on_cancel: bool,
) -> tokio::task::JoinHandle<Result<CommandResult>> {
	let cancel = cancel.clone();
	tokio::spawn(async move {
		if ends_on_cancel {
			cancel.cancelled().await;
		} else {
			std::future::pending::<()>().await;
		}
		Err(Error::msg("stopped"))
	})
}

/// A cancel that the run's task answers within the grace is a confirmed
/// stop; a task that never answers is dropped at the grace, and its result
/// says the stop is not confirmed, for a cancel and for a deadline alike.
#[tokio::test(start_paused = true)]
async fn a_run_dropped_at_the_grace_reports_its_stop_unconfirmed() {
	for reason in [AbortReason::Signal, AbortReason::Timeout] {
		for ends_on_cancel in [true, false] {
			let what = format!("{reason:?}, task ends on its cancel: {ends_on_cancel}");
			let mut ct = CancelToken::default();
			let abort = ct.emplace_abort_token();
			let cancel = CancellationToken::new();
			let deadline = RunDeadline::default();
			let mut task = run_task(&cancel, ends_on_cancel);
			abort.abort(reason);
			let started = time::Instant::now();
			let Err(stopped) = await_run(&mut task, &ct, &deadline, &cancel, false).await else {
				panic!("{what}: the run was not stopped");
			};
			let waited = started.elapsed();
			let result = stopped.result();
			assert_eq!(
				(result.cancelled, result.timed_out),
				(matches!(reason, AbortReason::Signal), matches!(reason, AbortReason::Timeout)),
				"{what}"
			);
			assert_eq!(result.exit_code, None, "{what}");
			assert_eq!(result.stop_unconfirmed, !ends_on_cancel, "{what}");
			// The dropped task waited out the whole grace; the other ended at
			// once.
			assert_eq!(waited >= CANCEL_RUN_GRACE, !ends_on_cancel, "{what}: waited {waited:?}");
		}
	}
}
