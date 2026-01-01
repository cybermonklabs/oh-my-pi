//! A run keeps the output its command wrote however late the reader that
//! takes it runs. Once the command has ended, the run waits for more output
//! only until the pipe has been quiet for 250 ms (2 s at most), because a job
//! the command left running may hold the pipe open for ever; that wait's end
//! must not drop what the pipe already holds.
//!
//! The clock is paused, so a consumer that takes the output only 10 s after
//! the command ended (well past the wait) holds the reader there without any
//! real time passing: no verdict here depends on the machine's speed.
//!
//! The consumer counts those 10 s from the command's end, which the command
//! marks by writing the file `done`, and not from the test's start: a paused
//! clock jumps to the next timer whenever the runtime has nothing to run, and
//! a 10 s wait counted from the start is that timer until the command starts
//! its `sleep`. A consumer that wakes then takes `one` before the command has
//! ended, so the test checks nothing; on Windows the run then hangs, because
//! the reader's next read waits on tokio's blocking pool, which keeps the
//! paused clock still, for `two`, which the command writes only once its
//! `sleep 1` on that clock has ended.

use std::{path::Path, time::Duration};

#[cfg(unix)]
use bytes::Bytes;
use pi_shell::{Shell, ShellRunOptions, cancel::CancelToken};
#[cfg(unix)]
use pi_shell::{ShellExecuteOptions, StreamSinks, execute_shell_streams};

/// `one`, then, once the reader has taken `one` (the in-process `sleep`
/// lets it run), `two`: the pipe holds `two` when the post-exit wait ends,
/// while the reader still waits for the consumer to take `one`. The file
/// `done` marks the command's end.
const COMMAND: &str = "echo one; sleep 1; echo two; : > done";
const WRITTEN: &str = "one\ntwo\n";

/// When the consumer starts taking output, counted from the command's end:
/// well past the post-exit wait.
const CONSUMER_LATE: Duration = Duration::from_secs(10);

/// How long the consumer looks for `done` before it starts its wait anyway,
/// in real time, so a command that never writes it fails an assertion
/// instead of hanging the test. A run takes well under a second.
const DONE_GIVE_UP: Duration = Duration::from_secs(60);

/// No bound on the run: once the command has ended, the paused clock would
/// jump to the bound's deadline while the consumer waits to see `done`,
/// which arms no timer, and the run would read as past its deadline.
fn cancel() -> CancelToken {
	CancelToken::new(None)
}

/// Resolves once `dir/done` exists (or after `DONE_GIVE_UP`). A thread of its
/// own looks for it: the wait arms no timer, which the paused clock would
/// jump to, and holds no task on tokio's blocking pool, which would keep the
/// clock still.
fn command_end(dir: &Path) -> tokio::sync::oneshot::Receiver<()> {
	let done = dir.join("done");
	let (tx, rx) = tokio::sync::oneshot::channel();
	std::thread::spawn(move || {
		let start = std::time::Instant::now();
		while !done.exists() && start.elapsed() < DONE_GIVE_UP {
			std::thread::sleep(Duration::from_millis(1));
		}
		let _ = tx.send(());
	});
	rx
}

/// Takes every chunk of `rx` into one value with `take`, starting
/// `CONSUMER_LATE` after the command run in `dir` ended; also says whether
/// the command had ended when the consumer took its first chunk.
fn late_consumer<T, A>(
	rx: flume::Receiver<T>,
	dir: &Path,
	take: fn(&mut A, T),
) -> tokio::task::JoinHandle<(A, bool)>
where
	T: Send + 'static,
	A: Default + Send + 'static,
{
	let ended = command_end(dir);
	let done = dir.join("done");
	tokio::spawn(async move {
		ended.await.expect("the command-end watcher");
		tokio::time::sleep(CONSUMER_LATE).await;
		let mut taken = A::default();
		let mut after_end = None;
		while let Ok(chunk) = rx.recv_async().await {
			after_end.get_or_insert_with(|| done.exists());
			take(&mut taken, chunk);
		}
		(taken, after_end.unwrap_or(false))
	})
}

/// Moves the paused clock past `CONSUMER_LATE` once the spawned consumer has
/// started waiting, as auto-advance does when the runtime has nothing to run
/// before the command starts its `sleep`.
async fn jump_the_clock() {
	tokio::task::yield_now().await;
	tokio::time::advance(CONSUMER_LATE).await;
}

/// `Shell::run`'s reader, parked on a consumer that takes its first chunk
/// after the post-exit wait, still delivers all the command wrote; `jump`
/// first moves the clock (see [`jump_the_clock`]).
async fn run_keeps_what_a_late_consumer_takes(jump: bool) {
	let dir = tempfile::tempdir().expect("temp dir");
	// No room in the channel: every chunk waits for the consumer.
	let (tx, rx) = flume::bounded::<String>(0);
	let consumer = late_consumer(rx, dir.path(), |taken: &mut String, chunk: String| {
		taken.push_str(&chunk);
	});
	if jump {
		jump_the_clock().await;
	}
	let result = Shell::new(None)
		.run(
			ShellRunOptions {
				command: COMMAND.to_owned(),
				cwd: Some(dir.path().to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(tx),
			cancel(),
		)
		.await
		.expect("run");
	assert_eq!(result.exit_code, Some(0));
	let (taken, after_end) = consumer.await.expect("consumer");
	assert!(after_end, "the consumer took output before the command ended");
	assert_eq!(taken, WRITTEN);
}

#[tokio::test(start_paused = true)]
async fn a_run_keeps_what_a_late_consumer_takes() {
	run_keeps_what_a_late_consumer_takes(false).await;
}

/// The consumer is still late when the paused clock passes its wait before
/// the command has started.
#[tokio::test(start_paused = true)]
async fn a_run_keeps_what_a_late_consumer_takes_after_an_early_clock_jump() {
	run_keeps_what_a_late_consumer_takes(true).await;
}

/// `execute_shell_streams`' stdout reader, parked on a sink whose consumer
/// takes its first chunk after the post-exit wait, still delivers all the
/// command wrote; `jump` first moves the clock (see [`jump_the_clock`]).
///
/// Unix only: on Windows the readers' reads run on tokio's blocking pool, and
/// the stderr reader's read in flight (its pipe stays empty until the command
/// ends) keeps the paused clock from moving, so `sleep 1` never ends there.
/// The Windows byte reader's stop is `output_drain`'s.
#[cfg(unix)]
async fn streams_keep_what_a_late_consumer_takes_after(jump: bool) {
	let dir = tempfile::tempdir().expect("temp dir");
	let (tx, rx) = flume::bounded::<Bytes>(0);
	let consumer = late_consumer(rx, dir.path(), |taken: &mut Vec<u8>, chunk: Bytes| {
		taken.extend_from_slice(&chunk);
	});
	if jump {
		jump_the_clock().await;
	}
	let result = execute_shell_streams(
		ShellExecuteOptions {
			command: COMMAND.to_owned(),
			cwd: Some(dir.path().to_string_lossy().into_owned()),
			..Default::default()
		},
		StreamSinks { stdout: Some(tx), stderr: None },
		cancel(),
	)
	.await
	.expect("execute");
	assert_eq!(result.exit_code, Some(0));
	let (taken, after_end) = consumer.await.expect("consumer");
	assert!(after_end, "the consumer took output before the command ended");
	assert_eq!(taken, WRITTEN.as_bytes());
}

#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn streams_keep_what_a_late_consumer_takes() {
	streams_keep_what_a_late_consumer_takes_after(false).await;
}

#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn streams_keep_what_a_late_consumer_takes_after_an_early_clock_jump() {
	streams_keep_what_a_late_consumer_takes_after(true).await;
}
