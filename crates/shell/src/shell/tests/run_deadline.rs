//! A run's deadline bounds its command, not the reading of what the command
//! wrote (`RunDeadline`). A command that ended before the deadline keeps its
//! status however slowly its output is taken; past the deadline, a consumer
//! that takes nothing for `DRAIN_STALL` ends the drain, and the run says the
//! output was dropped (`output_dropped`); a command still running at the
//! deadline, or not yet started, times out. A run with no deadline drains at
//! its consumer's pace until it is aborted.
//!
//! The clock is paused, so every time below is the runtime's, not the
//! machine's, and each line of output is read as a chunk of its own
//! (`READ_LEN`), so the drain's length does not depend on how the pipe's
//! bytes happen to be read. The slow-consumer and no-deadline tests off
//! Linux, the drain-stall test and the close tests at the end are the
//! exceptions (see there). The abort tests start their times where the
//! script has written its output (`written`).

use super::*;
use crate::{
	cancel::Deadline,
	commands::{
		SessionCommandFuture, SessionCommandHandler, SessionCommandRequest, SessionCommandResult,
	},
};

/// Ten lines of seven bytes each.
const TEN_LINES: &str = "for i in 0 1 2 3 4 5 6 7 8 9; do echo chunk$i; done";
const LINE_LEN: usize = "chunk0\n".len();

/// The deadline of every run here.
const DEADLINE: Duration = Duration::from_millis(1500);

fn deadline() -> CancelToken {
	CancelToken::with_timeout(Some(DEADLINE))
}

/// The configured deadlines of the abort tests: none, one that does not
/// pass, and one that passes before the abort.
const ABORT_TIMEOUTS: [Option<Duration>; 3] = [None, Some(Duration::from_secs(60)), Some(DEADLINE)];

/// The command `written`, which a test provides and its script ends with: at
/// its call all the script wrote is in the run's pipe.
///
/// The paused clock does not wait for the thread that writes a run's output
/// on macOS and Windows (`sys::fs::BlockingWriter`), so while the script
/// writes, the clock can move to any timer that is set. The times of a test
/// whose script writes therefore start at this call.
struct Written {
	deadline:  Option<Arc<Deadline>>,
	called:    CancellationToken,
	/// The machine's time of the call.
	called_at: Arc<std::sync::OnceLock<std::time::Instant>>,
}

impl SessionCommandHandler for Written {
	fn call(&self, _request: SessionCommandRequest) -> SessionCommandFuture {
		let _ = self.called_at.set(std::time::Instant::now());
		if let Some(deadline) = &self.deadline {
			deadline.resume();
		}
		self.called.cancel();
		Box::pin(async {
			Ok::<_, String>(SessionCommandResult {
				stdout:    String::new(),
				stderr:    String::new(),
				exit_code: 0,
			})
		})
	}
}

/// What [`from_written`] gives one run.
struct FromWritten {
	/// The command `written`.
	commands:  SessionCommands,
	/// The run's token, whose `timeout` starts at the call of `written`.
	cancel:    CancelToken,
	/// Cancelled at that call.
	called:    CancellationToken,
	/// The machine's time of that call, once made.
	called_at: Arc<std::sync::OnceLock<std::time::Instant>>,
}

/// `written` for one run whose deadline, if any, is `timeout`.
fn from_written(timeout: Option<Duration>) -> FromWritten {
	let deadline = timeout.map(|timeout| Arc::new(Deadline::new(timeout)));
	if let Some(deadline) = &deadline {
		deadline.pause();
	}
	let called = CancellationToken::new();
	let called_at = Arc::new(std::sync::OnceLock::new());
	let handler = Written {
		deadline:  deadline.clone(),
		called:    called.clone(),
		called_at: Arc::clone(&called_at),
	};
	FromWritten {
		commands: SessionCommands::new(["written".to_owned()], Arc::new(handler)),
		cancel: CancelToken::with_deadline(deadline),
		called,
		called_at,
	}
}

/// What `run` gives, within `limit` of the call that cancels `written`.
async fn within<T>(
	limit: Duration,
	written: &CancellationToken,
	run: impl Future<Output = T>,
) -> T {
	let late = async {
		written.cancelled().await;
		time::sleep(limit).await;
	};
	tokio::select! {
		given = run => given,
		() = late => panic!("the run did not end within {limit:?} of its output"),
	}
}

/// Reads of this thread's output pipes take one line each while it lives.
struct OneReadPerLine;

impl OneReadPerLine {
	fn new() -> Self {
		READ_LEN.set(LINE_LEN);
		Self
	}
}

impl Drop for OneReadPerLine {
	fn drop(&mut self) {
		READ_LEN.set(usize::MAX);
	}
}

/// A consumer that takes a chunk, then works on it for `pause`.
fn pausing_consumer<T: Send + 'static>(
	rx: flume::Receiver<T>,
	pause: Duration,
) -> tokio::task::JoinHandle<Vec<T>> {
	tokio::spawn(async move {
		let mut taken = Vec::new();
		while let Ok(chunk) = rx.recv_async().await {
			taken.push(chunk);
			time::sleep(pause).await;
		}
		taken
	})
}

/// A consumer that takes a chunk, then works on it for a second.
fn slow_consumer<T: Send + 'static>(rx: flume::Receiver<T>) -> tokio::task::JoinHandle<Vec<T>> {
	pausing_consumer(rx, Duration::from_secs(1))
}

fn ten_chunks() -> Vec<String> {
	(0..10).map(|i| format!("chunk{i}\n")).collect()
}

/// The reviewer's case: a command that ends at once, a 1.5 s deadline, and a
/// consumer that takes its ten chunks a second apart. The drain outlasts the
/// deadline; the run reports the command's status and every chunk.
///
/// The clock is paused on Linux only. On macOS and Windows each write to the
/// run's output pipe goes to the descriptor's writer thread
/// (`sys::fs::BlockingWriter`), a thread the paused clock does not wait
/// for: while the shell waits for it to write a line, every task may be
/// waiting, and the runtime would move its clock on to the deadline before
/// the command has ended. There the clock runs: the command has `DEADLINE`
/// to run, and the consumer's second between chunks is within `DRAIN_STALL`.
#[cfg_attr(target_os = "linux", tokio::test(start_paused = true))]
#[cfg_attr(not(target_os = "linux"), tokio::test)]
async fn a_slow_consumer_past_the_deadline_keeps_the_status_and_every_chunk() {
	let _lines = OneReadPerLine::new();
	let (tx, rx) = flume::bounded::<String>(0);
	let consumer = slow_consumer(rx);
	let started = time::Instant::now();
	let result = Shell::new(None)
		.run(
			ShellRunOptions { command: TEN_LINES.into(), ..Default::default() },
			Some(tx),
			deadline(),
		)
		.await
		.expect("run");
	let ran = started.elapsed();
	assert_eq!(
		(result.exit_code, result.timed_out, result.cancelled, result.output_dropped),
		(Some(0), false, false, false)
	);
	assert_eq!(consumer.await.expect("consumer"), ten_chunks());
	// The tenth chunk was taken 9 s in: the drain went on past the deadline.
	assert!(ran >= Duration::from_secs(9), "the run ended after {ran:?}");
}

/// The same through `execute_shell_streams`' byte readers, on Unix and on
/// the same clocks. The Windows byte reader's drain of what its pipe holds
/// is `output_drain`'s.
#[cfg(unix)]
#[cfg_attr(target_os = "linux", tokio::test(start_paused = true))]
#[cfg_attr(not(target_os = "linux"), tokio::test)]
async fn streams_with_a_slow_consumer_past_the_deadline_keep_the_status_and_every_chunk() {
	let _lines = OneReadPerLine::new();
	let (tx, rx) = flume::bounded::<Bytes>(0);
	let consumer = slow_consumer(rx);
	let result = execute_shell_streams(
		ShellExecuteOptions { command: TEN_LINES.into(), ..Default::default() },
		StreamSinks { stdout: Some(tx), stderr: None },
		deadline(),
	)
	.await
	.expect("execute");
	assert_eq!(
		(result.exit_code, result.timed_out, result.cancelled, result.output_dropped),
		(Some(0), false, false, false)
	);
	let taken: Vec<String> = consumer
		.await
		.expect("consumer")
		.iter()
		.map(|chunk| String::from_utf8_lossy(chunk).into_owned())
		.collect();
	assert_eq!(taken, ten_chunks());
}

/// Past the deadline, a consumer that takes nothing ends the drain after
/// `DRAIN_STALL`: the run reports the command's status and that the output
/// it did not take was dropped.
///
/// The clock runs here: the command's output goes through the descriptor's
/// writer thread on macOS (and on Linux for a pipe whose private
/// description cannot be opened), a thread the paused clock does not wait
/// for, so a paused runtime can move its clock to the deadline while the
/// line is still on its way, and the run then reads as timed out. Its times
/// are therefore the machine's: the command has `DEADLINE` to run, and the
/// run ends once the drain has stalled, which a loaded machine reaches late
/// but never early. It must end within the release base's bound, 250 ms
/// after the stall (Unix 3.75 s, Windows 6.75 s); a drain that never ends
/// fails once a second `DRAIN_STALL` has passed instead of hanging. The next
/// test holds the same bound on the paused clock, for `drain_readers` alone.
#[tokio::test]
async fn past_the_deadline_a_consumer_that_takes_nothing_ends_the_drain_after_drain_stall() {
	let (tx, rx) = flume::bounded::<String>(0);
	let started = time::Instant::now();
	let shell = Shell::new(None);
	let run = shell.run(
		ShellRunOptions { command: "echo one".into(), ..Default::default() },
		Some(tx),
		deadline(),
	);
	let bound = DEADLINE + DRAIN_STALL + Duration::from_millis(250);
	let watchdog = DEADLINE + 2 * DRAIN_STALL;
	let result = time::timeout(watchdog, run)
		.await
		.unwrap_or_else(|_| panic!("the drain did not end within {watchdog:?}"))
		.expect("run");
	let ran = started.elapsed();
	assert_eq!(
		(result.exit_code, result.timed_out, result.cancelled, result.output_dropped),
		(Some(0), false, false, true)
	);
	assert!(result.incomplete);
	assert!(
		ran >= DEADLINE + DRAIN_STALL && ran < bound,
		"the run ended after {ran:?}, not between the stall ({:?}) and {bound:?}",
		DEADLINE + DRAIN_STALL
	);
	assert!(rx.try_recv().is_err(), "the chunk nobody took is dropped");
}

/// The timing of the test above on the paused clock: past the deadline,
/// `drain_readers` ends a drain whose consumer takes nothing `DRAIN_STALL`
/// after the deadline, or after the last chunk taken past it, not later
/// (within the 250 ms the release base's bound allowed). The readers never
/// end and the consumer's activity is this test's own writer, on the paused
/// clock: the times are exact on every platform. A drain that never ends
/// fails at a second `DRAIN_STALL`, a timer the paused clock moves to.
#[tokio::test(start_paused = true)]
async fn a_stalled_drain_ends_drain_stall_after_the_deadline_or_its_last_chunk() {
	for taken in [None, Some(DEADLINE + Duration::from_secs(1))] {
		let deadline = Arc::new(RunDeadline::default());
		let (activity, heard) = flume::unbounded::<()>();
		let started = time::Instant::now();
		let passes = Arc::clone(&deadline);
		tokio::spawn(async move {
			time::sleep(DEADLINE).await;
			passes.pass();
		});
		// The consumer takes one chunk at `taken`, then nothing, and stays.
		let writer = tokio::spawn(async move {
			if let Some(at) = taken {
				time::sleep(at).await;
				let _ = activity.send(());
			}
			std::future::pending::<()>().await;
			drop(activity);
		});
		let stalled_from = taken.unwrap_or(DEADLINE);
		let watchdog = stalled_from + 2 * DRAIN_STALL;
		let cancel = CancellationToken::new();
		let drained = time::timeout(
			watchdog,
			drain_readers(
				std::future::pending::<()>(),
				&heard,
				&deadline,
				&cancel,
				DrainLimits::PACED,
			),
		)
		.await
		.unwrap_or_else(|_| panic!("a chunk taken at {taken:?}: the drain never ended"));
		let ran = started.elapsed();
		writer.abort();
		assert!(drained.is_none(), "the stalled drain ended");
		assert!(
			deadline.dropped.load(Ordering::SeqCst),
			"the stalled drain reports its output dropped"
		);
		assert!(
			ran >= stalled_from + DRAIN_STALL
				&& ran < stalled_from + DRAIN_STALL + Duration::from_millis(250),
			"a chunk taken at {taken:?}: the drain ended after {ran:?}, not {DRAIN_STALL:?} after \
			 {stalled_from:?}"
		);
	}
}

/// Without a deadline the drain waits at its consumer's pace: a consumer
/// that works on each chunk for `2 * DRAIN_STALL`, longer than any stall or
/// shutdown bound a drain has, still gets every chunk, and the run reports
/// the command's status with nothing lost. The clock is paused on Linux
/// only, as in the slow-consumer tests above: elsewhere a paused runtime
/// could move its clock to the watchdog while the writer thread writes.
#[cfg_attr(target_os = "linux", tokio::test(start_paused = true))]
#[cfg_attr(not(target_os = "linux"), tokio::test)]
async fn a_no_deadline_drain_waits_at_its_consumers_pace_without_a_stall_bound() {
	let _lines = OneReadPerLine::new();
	let (tx, rx) = flume::bounded::<String>(0);
	let pause = 2 * DRAIN_STALL;
	let consumer = pausing_consumer(rx, pause);
	let started = time::Instant::now();
	let shell = Shell::new(None);
	let run = shell.run(
		ShellRunOptions { command: "echo chunk0; echo chunk1".into(), ..Default::default() },
		Some(tx),
		CancelToken::default(),
	);
	let watchdog = 6 * pause;
	let result = time::timeout(watchdog, run)
		.await
		.unwrap_or_else(|_| panic!("the drain did not end within {watchdog:?}"))
		.expect("run");
	let ran = started.elapsed();
	assert_eq!((result.exit_code, result.cancelled, result.timed_out), (Some(0), false, false));
	assert!(!result.incomplete, "a slow consumer must not lose the tail");
	assert!(!result.output_dropped, "no deadline passed");
	assert_eq!(consumer.await.expect("consumer"), ["chunk0\n", "chunk1\n"]);
	assert!(ran >= pause, "the run ended before the second chunk was taken: {ran:?}");
}

/// An abort's reader grace is a total bound, not an inactivity timeout,
/// with no configured deadline or before or after one has passed. Its
/// times start where the script has written its ten lines (`written`).
#[tokio::test(start_paused = true)]
async fn an_explicit_abort_bounds_a_progressing_drain() {
	for timeout in ABORT_TIMEOUTS {
		abort_bounds_a_progressing_drain(timeout).await;
	}
}

/// One case of [`an_explicit_abort_bounds_a_progressing_drain`], with the
/// deadline `timeout`. Returns the machine's time of the call of `written`.
async fn abort_bounds_a_progressing_drain(timeout: Option<Duration>) -> std::time::Instant {
	let _lines = OneReadPerLine::new();
	let (tx, rx) = flume::bounded::<String>(0);
	let FromWritten { commands, mut cancel, called, called_at } = from_written(timeout);
	let abort = cancel.emplace_abort_token();
	let shell = Shell::new(None);
	let run = shell.run(
		ShellRunOptions {
			command: format!("{TEN_LINES}; written"),
			commands: Some(commands),
			..Default::default()
		},
		Some(tx),
		cancel,
	);
	let aborting = tokio::spawn({
		let called = called.clone();
		async move {
			called.cancelled().await;
			let started = time::Instant::now();
			let consumer = slow_consumer(rx);
			time::sleep(Duration::from_secs(2)).await;
			abort.abort(AbortReason::Signal);
			(started, consumer)
		}
	});
	let result = within(Duration::from_secs(60), &called, run)
		.await
		.expect("run");
	let ended = time::Instant::now();
	assert_eq!(
		(result.exit_code, result.cancelled, result.timed_out),
		(None, true, false),
		"deadline {timeout:?}"
	);
	assert!(result.incomplete, "deadline {timeout:?}: the cut output reads as complete");
	assert!(
		!result.output_dropped,
		"deadline {timeout:?}: explicit cancellation is not a deadline stall"
	);
	let (started, consumer) = aborting.await.expect("abort");
	let ran = ended - started;
	assert!(
		ran <= Duration::from_secs(2) + CANCEL_RUN_GRACE + Duration::from_millis(250),
		"deadline {timeout:?}: progress extended abort shutdown to {ran:?}"
	);
	let taken = consumer.await.expect("consumer");
	assert!(
		taken.len() >= 2 && taken.len() < 10,
		"deadline {timeout:?}: expected progress followed by a cut, {} chunks taken",
		taken.len()
	);
	assert_eq!(taken, ten_chunks()[..taken.len()]);
	*called_at.get().expect("the script called written")
}

/// An explicit abort bounds a stalled drain with no deadline and before or
/// after a configured deadline. Its lost output is incomplete, not a
/// past-deadline stall drop, and clean cancellation keeps the session usable.
/// Its times start where the script has written its line (`written`).
#[tokio::test(start_paused = true)]
async fn an_explicit_abort_bounds_the_drain_and_keeps_its_session() {
	for timeout in ABORT_TIMEOUTS {
		abort_bounds_the_drain_and_keeps_its_session(timeout).await;
	}
}

/// One case of [`an_explicit_abort_bounds_the_drain_and_keeps_its_session`],
/// with the deadline `timeout`. Returns the machine's time of the call of
/// `written`.
async fn abort_bounds_the_drain_and_keeps_its_session(
	timeout: Option<Duration>,
) -> std::time::Instant {
	let shell = Shell::new(None);
	let FromWritten { commands, mut cancel, called, called_at } = from_written(timeout);
	let abort = cancel.emplace_abort_token();
	let (tx, _unread) = flume::bounded::<String>(0);
	let run = shell.run(
		ShellRunOptions {
			command: "saved=kept; echo parked; written".into(),
			commands: Some(commands),
			..Default::default()
		},
		Some(tx),
		cancel,
	);
	tokio::spawn({
		let called = called.clone();
		async move {
			called.cancelled().await;
			time::sleep(Duration::from_secs(2)).await;
			abort.abort(AbortReason::Signal);
		}
	});
	let result = within(Duration::from_secs(10), &called, run)
		.await
		.expect("run");
	assert_eq!((result.cancelled, result.timed_out), (true, false), "deadline {timeout:?}");
	assert!(result.incomplete, "deadline {timeout:?}: the cut output reads as complete");
	assert!(!result.output_dropped, "deadline {timeout:?}");
	let next = shell
		.run(
			ShellRunOptions { command: "test \"$saved\" = kept".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("next run");
	assert_eq!(
		next.exit_code,
		Some(0),
		"deadline {timeout:?}: clean cancellation discarded the session"
	);
	*called_at.get().expect("the script called written")
}

/// How long the held-write tests hold the writer threads, of the machine's
/// time.
#[cfg(target_os = "linux")]
const HELD: Duration = Duration::from_millis(200);

/// Runs `case` for each of [`ABORT_TIMEOUTS`] on a paused runtime with the
/// writer threads held for [`HELD`] from the run's start: the macOS and
/// Windows case, where the paused clock moves on to any timer that is set
/// while the script's output waits for its writer thread. The script's call
/// of `written` must come after the hold ended; otherwise its output never
/// waited for the hold, and the case tested nothing.
#[cfg(target_os = "linux")]
fn after_a_held_write<F: Future<Output = std::time::Instant>>(
	case: impl Fn(Option<Duration>) -> F,
) {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.start_paused(true)
		.build()
		.expect("a paused runtime");
	for timeout in ABORT_TIMEOUTS {
		let held = crate::sys::hold_writers();
		let release = std::thread::spawn(move || {
			std::thread::sleep(HELD);
			let released = std::time::Instant::now();
			drop(held);
			released
		});
		let called = runtime.block_on(case(timeout));
		let released = release.join().expect("the writers' release");
		assert!(
			called >= released,
			"deadline {timeout:?}: the script's output did not wait for the held writer thread"
		);
	}
}

/// [`an_explicit_abort_bounds_a_progressing_drain`] on the writer-thread
/// route, Darwin's only one, forced on Linux in a child process, with the
/// writer thread held while the script writes.
#[cfg(target_os = "linux")]
#[test]
fn an_explicit_abort_bounds_a_progressing_drain_after_a_held_write() {
	crate::sys::in_blocking_writer_process(
		concat!(module_path!(), "::an_explicit_abort_bounds_a_progressing_drain_after_a_held_write"),
		|| after_a_held_write(abort_bounds_a_progressing_drain),
	);
}

/// [`an_explicit_abort_bounds_the_drain_and_keeps_its_session`] on the
/// writer-thread route, as above.
#[cfg(target_os = "linux")]
#[test]
fn an_explicit_abort_bounds_the_drain_and_keeps_its_session_after_a_held_write() {
	crate::sys::in_blocking_writer_process(
		concat!(
			module_path!(),
			"::an_explicit_abort_bounds_the_drain_and_keeps_its_session_after_a_held_write"
		),
		|| after_a_held_write(abort_bounds_the_drain_and_keeps_its_session),
	);
}

/// A command still running at the deadline times out. Unix only: on
/// Windows the reader's blocking read of the pipe the sleeping command
/// holds stays in flight, and the paused clock does not move while it does.
#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn a_command_running_at_the_deadline_times_out() {
	let (tx, rx) = flume::unbounded::<String>();
	let result = Shell::new(None)
		.run(
			ShellRunOptions { command: "echo one; sleep 10; echo two".into(), ..Default::default() },
			Some(tx),
			deadline(),
		)
		.await
		.expect("run");
	assert_eq!((result.exit_code, result.timed_out), (None, true));
	assert!(!rx.drain().any(|chunk| chunk.contains("two")));
}

/// A chain's next segment does not start once the deadline has passed in
/// the drain of the segment before it: the chain times out.
#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn a_chain_segment_after_the_deadline_does_not_start() {
	let root = unique_temp_dir("run-deadline-chain");
	let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
	let shell = Shell::new(Some(ShellOptions { minimizer: Some(minimizer), ..Default::default() }));
	let marker = root.join("second-segment-ran");
	let command = format!("printf 'one\\n'; : > '{}'", marker.display());
	// Nobody takes the first segment's output: its drain is still waiting
	// when the deadline passes.
	let (tx, _rx) = flume::bounded::<String>(0);
	let result = shell
		.run(ShellRunOptions { command, ..Default::default() }, Some(tx), deadline())
		.await
		.expect("run");
	let ran = marker.exists();
	let _ = std::fs::remove_dir_all(&root);
	assert_eq!((result.exit_code, result.timed_out), (None, true));
	assert!(!ran, "the second segment started after the deadline");
}

/// Closing a file the command dropped is part of the command: a provider
/// whose close takes `SLOW_CLOSE` keeps the command from ending, so a
/// deadline that passes during the close stops the run, which times out.
///
/// The clock is paused, as above: the shell runs on the test's runtime, so
/// no time passes until it waits, and the first wait after the command's
/// work is the close. The deadline then comes first however slow the
/// machine is, and the file has been written by then. Unix only: on Windows
/// the reader's blocking read of the still-open pipe is in flight during
/// the close, and the paused clock does not move while it does.
#[cfg(unix)]
mod slow_close {
	use std::{io::SeekFrom, path::Path};

	use async_trait::async_trait;
	use parking_lot::Mutex;

	use super::*;

	const CLOSE_DEADLINE: Duration = Duration::from_secs(1);
	const SLOW_CLOSE: Duration = Duration::from_secs(10);
	const COMMAND: &str = "echo x > slow://f; echo done";

	/// `slow://`: a directory whose files take what is written to them and
	/// close after `SLOW_CLOSE`.
	#[derive(Debug, Default)]
	struct SlowClose {
		written: Arc<Mutex<Vec<u8>>>,
	}

	#[derive(Debug)]
	struct SlowHandle {
		written: Arc<Mutex<Vec<u8>>>,
	}

	fn file_meta(len: u64) -> omp_vfs::Metadata {
		omp_vfs::Metadata::new(
			omp_vfs::FileType::from_kind(omp_vfs::FileKind::File),
			len,
			omp_vfs::Permissions::from_mode(0o644),
		)
	}

	#[async_trait]
	impl omp_vfs::FileHandle for SlowHandle {
		async fn read(&self, _buf: &mut [u8]) -> io::Result<usize> {
			Ok(0)
		}

		async fn write(&self, buf: &[u8]) -> io::Result<usize> {
			self.written.lock().extend_from_slice(buf);
			Ok(buf.len())
		}

		async fn seek(&self, _pos: SeekFrom) -> io::Result<u64> {
			Ok(self.written.lock().len() as u64)
		}

		async fn metadata(&self) -> io::Result<omp_vfs::Metadata> {
			Ok(file_meta(self.written.lock().len() as u64))
		}

		async fn close(&self) -> io::Result<()> {
			time::sleep(SLOW_CLOSE).await;
			Ok(())
		}
	}

	#[async_trait]
	impl omp_vfs::FileSystem for SlowClose {
		async fn open(
			&self,
			path: &Path,
			_options: &omp_vfs::OpenOptions,
		) -> io::Result<omp_vfs::File> {
			if path == Path::new("slow://") {
				return Err(io::ErrorKind::IsADirectory.into());
			}
			Ok(omp_vfs::File::from_handle(SlowHandle { written: self.written.clone() }))
		}

		async fn metadata(&self, path: &Path) -> io::Result<omp_vfs::Metadata> {
			if path == Path::new("slow://") {
				return Ok(omp_vfs::Metadata::new(
					omp_vfs::FileType::from_kind(omp_vfs::FileKind::Dir),
					0,
					omp_vfs::Permissions::from_mode(0o755),
				));
			}
			Ok(file_meta(self.written.lock().len() as u64))
		}

		async fn read_dir(&self, _path: &Path) -> io::Result<omp_vfs::ReadDir> {
			Ok(omp_vfs::ReadDir::from_entries(Vec::new()))
		}
	}

	/// The provider, and what was written to it.
	fn slow_close() -> (omp_vfs::Fs, Arc<Mutex<Vec<u8>>>) {
		let provider = SlowClose::default();
		let written = provider.written.clone();
		(omp_vfs::Fs::new(Arc::new(provider)), written)
	}

	/// A run that times out at the deadline: the file was written, and the
	/// run did not wait for its close.
	fn assert_timed_out_at_the_deadline(
		(exit_code, timed_out): (Option<i32>, bool),
		ran: Duration,
		written: &Mutex<Vec<u8>>,
	) {
		assert_eq!((exit_code, timed_out), (None, true), "after {ran:?}");
		assert!(ran < SLOW_CLOSE, "the run waited {ran:?} for the file's close");
		assert_eq!(written.lock().as_slice(), b"x\n");
	}

	#[tokio::test(start_paused = true)]
	async fn the_deadline_stops_shell_run_while_a_dropped_file_closes() {
		let (filesystem, written) = slow_close();
		let (tx, _rx) = flume::unbounded::<String>();
		let started = time::Instant::now();
		let result = Shell::new(Some(ShellOptions { filesystem, ..Default::default() }))
			.run(
				ShellRunOptions { command: COMMAND.into(), ..Default::default() },
				Some(tx),
				CancelToken::with_timeout(Some(CLOSE_DEADLINE)),
			)
			.await
			.expect("run");
		assert_timed_out_at_the_deadline(
			(result.exit_code, result.timed_out),
			started.elapsed(),
			&written,
		);
	}

	#[tokio::test(start_paused = true)]
	async fn the_deadline_stops_execute_shell_while_a_dropped_file_closes() {
		let (filesystem, written) = slow_close();
		let (tx, _rx) = flume::unbounded::<String>();
		let started = time::Instant::now();
		let result = execute_shell(
			ShellExecuteOptions { command: COMMAND.into(), filesystem, ..Default::default() },
			Some(tx),
			CancelToken::with_timeout(Some(CLOSE_DEADLINE)),
		)
		.await
		.expect("execute");
		assert_timed_out_at_the_deadline(
			(result.exit_code, result.timed_out),
			started.elapsed(),
			&written,
		);
	}

	#[tokio::test(start_paused = true)]
	async fn the_deadline_stops_execute_shell_streams_while_a_dropped_file_closes() {
		let (filesystem, written) = slow_close();
		let (tx, _rx) = flume::unbounded::<Bytes>();
		let started = time::Instant::now();
		let result = execute_shell_streams(
			ShellExecuteOptions { command: COMMAND.into(), filesystem, ..Default::default() },
			StreamSinks { stdout: Some(tx), stderr: None },
			CancelToken::with_timeout(Some(CLOSE_DEADLINE)),
		)
		.await
		.expect("execute");
		assert_timed_out_at_the_deadline(
			(result.exit_code, result.timed_out),
			started.elapsed(),
			&written,
		);
	}
}
