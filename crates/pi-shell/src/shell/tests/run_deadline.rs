//! A run's deadline bounds its command, not the reading of what the command
//! wrote (`RunDeadline`). A command that ended before the deadline keeps its
//! status however slowly its output is taken; past the deadline, a consumer
//! that takes nothing for `DRAIN_STALL` ends the drain, and the run says the
//! output was dropped (`output_dropped`); a command still running at the
//! deadline, or not yet started, times out. A run that times out or is
//! cancelled after such a drop still says the output was dropped, and so
//! does a stopped run dropped before the drain of its output ended.
//!
//! The clock is paused, so every time below is the runtime's, not the
//! machine's, and each line of output is read as a chunk of its own
//! (`READ_LEN`), so the drain's length does not depend on how the pipe's
//! bytes happen to be read. The close tests at the end are the exception
//! (see there). Where the deadline must pass only once the command (or a
//! chain's first segment) has ended, the clock is held until then
//! ([`ClockHold`]).

use std::sync::atomic::{AtomicBool, Ordering};

use super::*;

/// Ten lines of seven bytes each.
#[cfg(target_os = "linux")]
const TEN_LINES: &str = "for i in 0 1 2 3 4 5 6 7 8 9; do echo chunk$i; done";
#[cfg(target_os = "linux")]
const LINE_LEN: usize = "chunk0\n".len();

/// The deadline of every run here.
const DEADLINE: Duration = Duration::from_millis(1500);

fn deadline() -> CancelToken {
	CancelToken::with_timeout(Some(DEADLINE))
}

/// Reads of this thread's output pipes take one line each while it lives.
#[cfg(target_os = "linux")]
struct OneReadPerLine;

#[cfg(target_os = "linux")]
impl OneReadPerLine {
	fn new() -> Self {
		READ_LEN.set(LINE_LEN);
		Self
	}
}

#[cfg(target_os = "linux")]
impl Drop for OneReadPerLine {
	fn drop(&mut self) {
		READ_LEN.set(usize::MAX);
	}
}

/// A consumer that takes a chunk, then works on it for a second.
#[cfg(target_os = "linux")]
fn slow_consumer<T: Send + 'static>(rx: flume::Receiver<T>) -> tokio::task::JoinHandle<Vec<T>> {
	tokio::spawn(async move {
		let mut taken = Vec::new();
		while let Ok(chunk) = rx.recv_async().await {
			taken.push(chunk);
			time::sleep(Duration::from_secs(1)).await;
		}
		taken
	})
}

#[cfg(target_os = "linux")]
fn ten_chunks() -> Vec<String> {
	(0..10).map(|i| format!("chunk{i}\n")).collect()
}

/// The reviewer's case: a command that ends at once, a 1.5 s deadline, and a
/// consumer that takes its ten chunks a second apart. The drain outlasts the
/// deadline; the run reports the command's status and every chunk.
///
/// Linux only: on macOS and Windows each write to the run's output pipe goes
/// to the descriptor's writer thread (`sys::fs::BlockingWriter`), a thread
/// the paused clock does not wait for. While the shell waits for it to write
/// a line, every task may be waiting, and the runtime then moves its clock
/// on to the next timer: the deadline comes before the command has ended,
/// and the run reads as timed out.
#[cfg(target_os = "linux")]
#[tokio::test(start_paused = true)]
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

/// The same through `execute_shell_streams`' byte readers. Linux only, as
/// above; on Windows, too, the stderr reader's blocking read of its empty
/// pipe stays in flight, and the paused clock does not move while it does.
#[cfg(target_os = "linux")]
#[tokio::test(start_paused = true)]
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

/// How long a hold ([`ClockHold`]) waits for the command's last step, in
/// real time, before it lets the clock go anyway, so a command that never
/// takes that step fails an assertion instead of hanging the test. A run
/// here takes well under a second.
const HOLD_GIVE_UP: Duration = Duration::from_secs(60);

/// Keeps the paused clock still until the command (or the part of it a test
/// waits for) has taken its last step: a task in flight on tokio's blocking
/// pool keeps a paused clock from moving, and the hold is one.
///
/// Without it the clock moves on to the run's deadline whenever every task
/// waits, and a task can wait, while the command still runs, for a thread
/// the clock does not wait for: on macOS and Windows, the writer thread of
/// the run's output pipe (`sys::fs::BlockingWriter`). The command, still
/// running at the deadline, then times out.
///
/// While the hold keeps the clock still, a held command must not sleep on
/// that clock (the `sleep` builtin): the sleep would end only once the hold
/// gives up (`HOLD_GIVE_UP`), and the row would fail.
struct ClockHold {
	saw_end:  tokio::task::JoinHandle<bool>,
	released: Arc<AtomicBool>,
}

impl ClockHold {
	/// Holds the clock until `done` says the step it waits for has been
	/// taken, [`Self::release`] is called, or `HOLD_GIVE_UP` of real time has
	/// passed.
	fn until(done: impl Fn() -> bool + Send + 'static) -> Self {
		let released = Arc::new(AtomicBool::new(false));
		let stop = Arc::clone(&released);
		let saw_end = tokio::task::spawn_blocking(move || {
			let start = std::time::Instant::now();
			while !stop.load(Ordering::SeqCst) && start.elapsed() < HOLD_GIVE_UP {
				if done() {
					return true;
				}
				std::thread::sleep(Duration::from_millis(1));
			}
			done()
		});
		Self { saw_end, released }
	}

	/// Lets the clock go and says whether the hold saw the step it waited
	/// for. Call it once the run has returned: the runtime's end waits for
	/// the hold's thread.
	async fn release(self) -> bool {
		self.released.store(true, Ordering::SeqCst);
		self.saw_end.await.expect("the hold")
	}
}

/// Past the deadline, a consumer that takes nothing ends the drain after
/// `DRAIN_STALL`: the run of `command` (in `cwd`) by `shell` reports the
/// command's status and that the output it did not take was dropped. The
/// clock is held until `done` says the command has taken its last step, so
/// the deadline passes in the drain (see [`ClockHold`]).
async fn a_consumer_that_takes_nothing_past_the_deadline(
	shell: Shell,
	command: &str,
	cwd: Option<String>,
	done: impl Fn() -> bool + Send + 'static,
) {
	let (tx, rx) = flume::bounded::<String>(0);
	let started = time::Instant::now();
	let hold = ClockHold::until(done);
	// The runtime's clock moves only to timers: with no bound on the drain
	// this one would be the next, and the test fails instead of waiting.
	let run = shell.run(
		ShellRunOptions { command: command.into(), cwd, ..Default::default() },
		Some(tx),
		deadline(),
	);
	let result = time::timeout(Duration::from_secs(60), run).await;
	let ran = started.elapsed();
	let saw_end = hold.release().await;
	let result = result
		.expect("the drain ended past the deadline")
		.expect("run");
	assert_eq!(
		(result.exit_code, result.timed_out, result.cancelled, result.output_dropped),
		(Some(0), false, false, true)
	);
	assert!(
		ran >= DEADLINE + DRAIN_STALL && ran < DEADLINE + DRAIN_STALL + Duration::from_millis(250),
		"the run ended after {ran:?}"
	);
	assert!(saw_end, "the hold never saw the command's last step");
	assert!(rx.try_recv().is_err(), "the chunk nobody took is dropped");
}

/// Past the deadline, a consumer that takes nothing ends the drain after
/// `DRAIN_STALL`: the run reports the command's status and that the output
/// it did not take was dropped. The file `done` marks the command's end.
#[tokio::test(start_paused = true)]
async fn past_the_deadline_a_consumer_that_takes_nothing_ends_the_drain_after_drain_stall() {
	let dir = tempfile::tempdir().expect("temp dir");
	let done = dir.path().join("done");
	a_consumer_that_takes_nothing_past_the_deadline(
		Shell::new(None),
		"echo one; : > done",
		Some(dir.path().to_string_lossy().into_owned()),
		move || done.exists(),
	)
	.await;
}

/// A run cancelled after the deadline passed in its drain, while that drain
/// waits for a consumer that takes nothing, still says the output was
/// dropped. The drain stalls `DRAIN_STALL` after the deadline, before the
/// cancelled run's grace (`CANCEL_RUN_GRACE` after the later cancel) ends,
/// so the run winds down by itself and reports the cancel and the drop. The
/// file `done` marks the command's end (see [`ClockHold`]).
#[tokio::test(start_paused = true)]
async fn a_run_cancelled_after_its_drain_stalled_says_the_output_was_dropped() {
	let dir = tempfile::tempdir().expect("temp dir");
	let done = dir.path().join("done");
	let (tx, rx) = flume::bounded::<String>(0);
	let mut ct = deadline();
	let abort = ct.emplace_abort_token();
	let canceller = tokio::spawn(async move {
		time::sleep(DEADLINE + DRAIN_STALL / 2).await;
		abort.abort(AbortReason::Signal);
	});
	let hold = ClockHold::until(move || done.exists());
	let shell = Shell::new(None);
	let run = shell.run(
		ShellRunOptions {
			command: "echo one; : > done".into(),
			cwd: Some(dir.path().to_string_lossy().into_owned()),
			..Default::default()
		},
		Some(tx),
		ct,
	);
	let result = time::timeout(Duration::from_secs(60), run).await;
	let saw_end = hold.release().await;
	canceller.await.expect("the cancel");
	let result = result.expect("the cancelled run ended").expect("run");
	assert_eq!(
		(result.exit_code, result.cancelled, result.timed_out, result.output_dropped),
		(None, true, false, true)
	);
	assert!(saw_end, "the hold never saw the command's last step");
	assert!(rx.try_recv().is_err(), "the chunk nobody took is dropped");
}

/// How long a write to a `held://` file waits for its thread.
const WRITE_OFF_THE_CLOCK: Duration = Duration::from_millis(50);

/// `held://`: a directory whose files take a write only once a thread of
/// their own has slept `WRITE_OFF_THE_CLOCK` of real time, which the paused
/// clock does not wait for, as a write to the run's output pipe waits for
/// its writer thread on macOS and Windows; `done` is set once `held://done`
/// is opened. Every other path is a directory.
#[derive(Debug, Default)]
struct Held {
	done: Arc<AtomicBool>,
}

#[derive(Debug)]
struct HeldFile;

const fn held_meta(kind: pi_vfs::FileKind, mode: u32) -> pi_vfs::Metadata {
	pi_vfs::Metadata::new(pi_vfs::FileType::from_kind(kind), 0, pi_vfs::Permissions::from_mode(mode))
}

fn is_held_file(path: &std::path::Path) -> bool {
	let name = path.to_str().and_then(|p| p.strip_prefix("held://"));
	name.is_some_and(|name| !name.is_empty())
}

#[async_trait::async_trait]
impl pi_vfs::FileHandle for HeldFile {
	async fn read(&self, _buf: &mut [u8]) -> io::Result<usize> {
		Ok(0)
	}

	async fn write(&self, buf: &[u8]) -> io::Result<usize> {
		let (taken, take) = tokio::sync::oneshot::channel();
		std::thread::spawn(move || {
			std::thread::sleep(WRITE_OFF_THE_CLOCK);
			let _ = taken.send(());
		});
		let _ = take.await;
		Ok(buf.len())
	}

	async fn seek(&self, _pos: std::io::SeekFrom) -> io::Result<u64> {
		Ok(0)
	}

	async fn metadata(&self) -> io::Result<pi_vfs::Metadata> {
		Ok(held_meta(pi_vfs::FileKind::File, 0o644))
	}
}

#[async_trait::async_trait]
impl pi_vfs::FileSystem for Held {
	async fn open(
		&self,
		path: &std::path::Path,
		_options: &pi_vfs::OpenOptions,
	) -> io::Result<pi_vfs::File> {
		if !is_held_file(path) {
			return Err(io::ErrorKind::IsADirectory.into());
		}
		if path == std::path::Path::new("held://done") {
			self.done.store(true, Ordering::SeqCst);
		}
		Ok(pi_vfs::File::from_handle(HeldFile))
	}

	async fn metadata(&self, path: &std::path::Path) -> io::Result<pi_vfs::Metadata> {
		if is_held_file(path) {
			return Ok(held_meta(pi_vfs::FileKind::File, 0o644));
		}
		Ok(held_meta(pi_vfs::FileKind::Dir, 0o755))
	}

	async fn read_dir(&self, _path: &std::path::Path) -> io::Result<pi_vfs::ReadDir> {
		Ok(pi_vfs::ReadDir::from_entries(Vec::new()))
	}
}

/// The same with a command that waits for a thread before it ends, on every
/// platform: its write to `held://f` is taken only once a thread has slept
/// (see [`Held`]). Without the hold the clock reaches the deadline during
/// that write, and the run times out. `held://done` marks the command's end.
#[tokio::test(start_paused = true)]
async fn past_the_deadline_a_consumer_that_takes_nothing_ends_the_drain_after_a_held_write() {
	let provider = Held::default();
	let done = Arc::clone(&provider.done);
	let filesystem = pi_vfs::Fs::new(Arc::new(provider));
	a_consumer_that_takes_nothing_past_the_deadline(
		Shell::new(Some(ShellOptions { filesystem, ..Default::default() })),
		"echo one; echo x > held://f; : > held://done",
		None,
		move || done.load(Ordering::SeqCst),
	)
	.await;
}

/// A command still running at the deadline times out. Its consumer takes
/// every chunk, so the stopped run winds down within its grace and says no
/// output was dropped. Unix only: on Windows the reader's blocking read of
/// the pipe the sleeping command holds stays in flight, and the paused clock
/// does not move while it does.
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
	assert_eq!((result.exit_code, result.timed_out, result.output_dropped), (None, true, false));
	assert!(!rx.drain().any(|chunk| chunk.contains("two")));
}

/// A command still running at the deadline whose consumer takes nothing:
/// the stopped run's reader waits for the consumer to take the line it
/// holds, so the run does not wind down within `CANCEL_RUN_GRACE`, and it is
/// dropped before the drain of its output ended. It times out and says the
/// output was dropped. The clock is held until the command has written its
/// line (`started`), so the reader holds that line when the deadline passes
/// (see [`ClockHold`]); the `sleep` that follows runs on the clock. Unix
/// only, as above.
#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn a_run_dropped_before_its_drain_ended_says_the_output_was_dropped() {
	let dir = tempfile::tempdir().expect("temp dir");
	let started = dir.path().join("started");
	let (tx, _rx) = flume::bounded::<String>(0);
	let hold = ClockHold::until(move || started.exists());
	let result = Shell::new(None)
		.run(
			ShellRunOptions {
				command: "echo one; : > started; sleep 10; echo two".into(),
				cwd: Some(dir.path().to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(tx),
			deadline(),
		)
		.await;
	let saw_start = hold.release().await;
	let result = result.expect("run");
	assert_eq!((result.exit_code, result.timed_out, result.output_dropped), (None, true, true));
	assert!(saw_start, "the hold never saw the command write its line");
}

/// A chain's next segment does not start once the deadline has passed in
/// the drain of the segment before it: the chain times out, and it says the
/// output of the first segment, which nobody took, was dropped.
///
/// The first segment is a call of the function `first`, whose last step
/// writes the file `first-segment-ended`, and the clock is held until then
/// ([`ClockHold`]): the deadline passes in that segment's drain, not while
/// the segment still runs. A run that times out while its first segment
/// runs never reaches the second segment, whatever the shell would do there.
/// A segment of a chain is a simple command, so `printf` cannot be followed
/// by that write in the segment itself; a run of its own defines `first`.
/// The second segment is a `printf`: the shell splits a chain into segments
/// only when one segment is a program the minimizer knows (one with a filter,
/// or a common utility such as `printf`), and a shell function is not one.
#[cfg(unix)]
async fn the_chain_times_out_before_its_second_segment() {
	// A guard: the directory goes however the row ends.
	let root = tempfile::tempdir().expect("temp dir");
	let minimizer = printf_minimizer(&root.path().join("minimizer.toml"), None);
	let shell = Shell::new(Some(ShellOptions { minimizer: Some(minimizer), ..Default::default() }));
	let first_ended = root.path().join("first-segment-ended");
	let marker = root.path().join("second-segment-ran");
	let defined = shell
		.run(
			ShellRunOptions {
				command: format!("first() {{ printf 'one\\n'; : > '{}'; }}", first_ended.display()),
				..Default::default()
			},
			None,
			CancelToken::default(),
		)
		.await
		.expect("define first");
	assert_eq!(defined.exit_code, Some(0), "the definition of first");
	let command = format!("first; printf '' > '{}'", marker.display());
	// Nobody takes the first segment's output: its drain is still waiting
	// when the deadline passes.
	let (tx, _rx) = flume::bounded::<String>(0);
	let hold = ClockHold::until(move || first_ended.exists());
	let result = shell
		.run(ShellRunOptions { command, ..Default::default() }, Some(tx), deadline())
		.await;
	let saw_end = hold.release().await;
	let result = result.expect("run");
	let ran = marker.exists();
	assert_eq!((result.exit_code, result.timed_out), (None, true));
	assert!(saw_end, "the hold never saw the first segment's last step");
	assert!(!ran, "the second segment started after the deadline");
	assert!(result.output_dropped, "the chain's timeout hid the first segment's dropped output");
}

#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn a_chain_segment_after_the_deadline_does_not_start() {
	the_chain_times_out_before_its_second_segment().await;
}

/// The same on the writer-thread route, Darwin's only one, forced on Linux
/// in this test's child process (`sys::in_blocking_writer_process`): the
/// first segment's write waits for a thread the paused clock does not wait
/// for.
#[cfg(target_os = "linux")]
#[test]
fn a_chain_segment_after_the_deadline_does_not_start_on_the_writer_thread_route() {
	crate::sys::in_blocking_writer_process(
		concat!(
			module_path!(),
			"::a_chain_segment_after_the_deadline_does_not_start_on_the_writer_thread_route"
		),
		|| {
			tokio::runtime::Builder::new_current_thread()
				.enable_all()
				.start_paused(true)
				.build()
				.expect("a paused runtime")
				.block_on(the_chain_times_out_before_its_second_segment());
		},
	);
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

	fn file_meta(len: u64) -> pi_vfs::Metadata {
		pi_vfs::Metadata::new(
			pi_vfs::FileType::from_kind(pi_vfs::FileKind::File),
			len,
			pi_vfs::Permissions::from_mode(0o644),
		)
	}

	#[async_trait]
	impl pi_vfs::FileHandle for SlowHandle {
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

		async fn metadata(&self) -> io::Result<pi_vfs::Metadata> {
			Ok(file_meta(self.written.lock().len() as u64))
		}

		async fn close(&self) -> io::Result<()> {
			time::sleep(SLOW_CLOSE).await;
			Ok(())
		}
	}

	#[async_trait]
	impl pi_vfs::FileSystem for SlowClose {
		async fn open(
			&self,
			path: &Path,
			_options: &pi_vfs::OpenOptions,
		) -> io::Result<pi_vfs::File> {
			if path == Path::new("slow://") {
				return Err(io::ErrorKind::IsADirectory.into());
			}
			Ok(pi_vfs::File::from_handle(SlowHandle { written: self.written.clone() }))
		}

		async fn metadata(&self, path: &Path) -> io::Result<pi_vfs::Metadata> {
			if path == Path::new("slow://") {
				return Ok(pi_vfs::Metadata::new(
					pi_vfs::FileType::from_kind(pi_vfs::FileKind::Dir),
					0,
					pi_vfs::Permissions::from_mode(0o755),
				));
			}
			Ok(file_meta(self.written.lock().len() as u64))
		}

		async fn read_dir(&self, _path: &Path) -> io::Result<pi_vfs::ReadDir> {
			Ok(pi_vfs::ReadDir::from_entries(Vec::new()))
		}
	}

	/// The provider, and what was written to it.
	fn slow_close() -> (pi_vfs::Fs, Arc<Mutex<Vec<u8>>>) {
		let provider = SlowClose::default();
		let written = provider.written.clone();
		(pi_vfs::Fs::new(Arc::new(provider)), written)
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
