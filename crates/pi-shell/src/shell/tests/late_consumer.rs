//! A run keeps the output its command wrote however late the reader that
//! takes it runs. Once the command has ended, the run waits for more output
//! only until the pipe has been quiet for 250 ms (2 s at most), because a job
//! the command left running may hold the pipe open for ever; that wait's end
//! cancels the readers, and the cancel must not drop what the pipe already
//! holds.
//!
//! The consumer takes nothing until that wait has ended ([`PostExitEnd`],
//! told where the run cancels its readers), and each test checks that it
//! took nothing before. Before that it holds the reader on `one` (a channel
//! with no room), so `two` is still in the pipe at the cancel. The clock is
//! paused, so the post-exit wait and `sleep 1` take no real time, and the
//! consumer has no timer of its own: a paused clock moves to the next timer
//! whenever every task waits, also while the shell waits for its own pipe
//! writer (a thread tokio does not see), so a consumer that slept a fixed
//! time could wake before `sleep 1` had started. On Windows the reader's
//! read of the empty pipe then held the paused clock still (a read on
//! tokio's blocking pool, see `Shell::run`), so `sleep 1` never ended.
//! Each test runs on a thread of its own and fails after
//! [`REAL_TIME_GUARD`] of real time, which the paused clock cannot hold off.

use super::*;

/// `one`, then, once the reader has taken `one` (the in-process `sleep`
/// lets it run), `two`.
const COMMAND: &str = "echo one; sleep 1; echo two";
const WRITTEN: &str = "one\ntwo\n";

/// No deadline for the run: on the paused clock a deadline is reached at
/// once whenever every task waits on one of the shell's own threads (the
/// driver then parks in 1 s steps, `MAX_PARK`, each moving the clock), and it
/// would end the run. A run that hangs fails at [`REAL_TIME_GUARD`].
fn no_deadline() -> CancelToken {
	CancelToken::default()
}

/// How long in real time a test here may run before it fails. The paused
/// clock makes the run's own waits take no real time, so a run ends well
/// within a second; one whose consumer is never released (a lost
/// [`PostExitEnd`]) or whose reader holds the paused clock still (the old
/// Windows read) never ends, and a deadline on the paused clock cannot end
/// it either.
const REAL_TIME_GUARD: Duration = Duration::from_secs(60);

/// Runs `test` on a thread of its own, on a current-thread runtime with the
/// clock paused, watching that thread's runs for the end of their post-exit
/// wait, and fails if it has not ended within [`REAL_TIME_GUARD`]. The thread
/// is joined either way: past the guard, `test` is cancelled (dropped, with
/// the run it awaits) and the runtime shut down, and the test fails after
/// the join, or names a thread that did not end within 10 s more. Only this
/// thread is joined: `shutdown_timeout` waits at most 5 s for tokio's
/// blocking pool, then returns and leaves a blocking task still running and
/// not joined, so on Windows a reader's `ReadFile` still in flight there is
/// left running (the test's process ends it).
fn paused_with_real_time_guard<F, Fut>(test: F)
where
	F: FnOnce(Arc<PostExitEnd>) -> Fut + Send + 'static,
	Fut: Future<Output = ()>,
{
	let (cancel, cancelled) = tokio::sync::oneshot::channel::<()>();
	let worker = std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.start_paused(true)
			.build()
			.expect("runtime");
		let end = watch_post_exit_end();
		let ended = runtime.block_on(async {
			tokio::select! {
				() = test(end) => true,
				_ = cancelled => false,
			}
		});
		runtime.shutdown_timeout(Duration::from_secs(5));
		ended
	});
	let ended_within = |bound: Duration| {
		let deadline = std::time::Instant::now() + bound;
		while !worker.is_finished() && std::time::Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(5));
		}
		worker.is_finished()
	};
	if !ended_within(REAL_TIME_GUARD) {
		let _ = cancel.send(());
		assert!(
			ended_within(Duration::from_secs(10)),
			"the run did not end within {REAL_TIME_GUARD:?} of real time, and its thread did not end \
			 within 10 s of being cancelled"
		);
		let _ = worker.join();
		panic!(
			"the run did not end within {REAL_TIME_GUARD:?} of real time (cancelled, its thread \
			 joined)"
		);
	}
	match worker.join() {
		Ok(true) => {},
		Ok(false) => unreachable!("cancelled before the guard passed"),
		Err(panic) => std::panic::resume_unwind(panic),
	}
}

/// Watches the runs on this thread for the end of their post-exit wait.
fn watch_post_exit_end() -> Arc<PostExitEnd> {
	let end = Arc::new(PostExitEnd::default());
	POST_EXIT_END.with_borrow_mut(|watch| *watch = Some(Arc::clone(&end)));
	end
}

/// The chunks a consumer took once the run's post-exit wait had ended (or
/// once `over` closed: the run returned without it), and how many it took
/// before that wait ended.
async fn take_late<T: Send>(
	rx: flume::Receiver<T>,
	end: Arc<PostExitEnd>,
	over: tokio::sync::oneshot::Receiver<()>,
) -> (Vec<T>, usize) {
	tokio::select! {
		() = end.notify.notified() => {},
		_ = over => {},
	}
	let mut taken = Vec::new();
	let mut early = 0;
	while let Ok(chunk) = rx.recv_async().await {
		if !end.ended.load(Ordering::SeqCst) {
			early += 1;
		}
		taken.push(chunk);
	}
	(taken, early)
}

/// `Shell::run`'s reader, parked on a consumer that takes its first chunk
/// only after the post-exit wait has ended, still delivers all the command
/// wrote.
#[test]
fn a_run_keeps_what_a_late_consumer_takes() {
	paused_with_real_time_guard(|end| async move {
		let (over_tx, over) = tokio::sync::oneshot::channel::<()>();
		// No room in the channel: every chunk waits for the consumer.
		let (tx, rx) = flume::bounded::<String>(0);
		let consumer = tokio::spawn(take_late(rx, Arc::clone(&end), over));
		let result = Shell::new(None)
			.run(
				ShellRunOptions { command: COMMAND.to_owned(), ..Default::default() },
				Some(tx),
				no_deadline(),
			)
			.await
			.expect("run");
		drop(over_tx);
		let (taken, early) = consumer.await.expect("consumer");
		assert_eq!(
			(result.exit_code, taken.concat().as_str(), early),
			(Some(0), WRITTEN, 0),
			"(status, what the consumer took, chunks it took before the post-exit wait ended)"
		);
	});
}

/// `execute_shell_streams`' stdout reader, parked on a sink whose consumer
/// takes its first chunk only after the post-exit wait has ended, still
/// delivers all the command wrote.
///
/// Unix only: on Windows the readers' reads run on tokio's blocking pool, and
/// the stderr reader's read in flight (its pipe stays empty until the command
/// ends) keeps the paused clock from moving, so `sleep 1` never ends there.
/// The Windows byte reader's stop is `output_drain`'s.
#[cfg(unix)]
#[test]
fn streams_keep_what_a_late_consumer_takes() {
	paused_with_real_time_guard(|end| async move {
		let (over_tx, over) = tokio::sync::oneshot::channel::<()>();
		let (tx, rx) = flume::bounded::<Bytes>(0);
		let consumer = tokio::spawn(take_late(rx, Arc::clone(&end), over));
		let result = execute_shell_streams(
			ShellExecuteOptions { command: COMMAND.to_owned(), ..Default::default() },
			StreamSinks { stdout: Some(tx), stderr: None },
			no_deadline(),
		)
		.await
		.expect("execute");
		drop(over_tx);
		let (taken, early) = consumer.await.expect("consumer");
		assert_eq!(
			(result.exit_code, taken.concat(), early),
			(Some(0), WRITTEN.as_bytes().to_vec(), 0),
			"(status, what the consumer took, chunks it took before the post-exit wait ended)"
		);
	});
}
