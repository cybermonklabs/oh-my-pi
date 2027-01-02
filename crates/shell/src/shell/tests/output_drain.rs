//! A cancelled reader keeps what the pipe holds (`next_read`; on Windows,
//! `PipeReader`).

use std::io::Write as _;

use super::*;

/// What the command under test wrote before it ended. The pipe's writer stays
/// open, as a background job keeps it, so the reader sees no end of file.
const WRITTEN: &str = "written before the end\n";

/// A pipe holding [`WRITTEN`], with its writer still open, and a cancel that
/// already fired: the post-exit wait cancels a reader once the pipe has been
/// quiet for 250 ms, and on a loaded machine that can come before the reader
/// has run at all.
fn written_and_cancelled() -> (fs::File, fs::File, CancellationToken) {
	let (reader, mut writer) = pipe_to_files("output").expect("pipe");
	writer.write_all(WRITTEN.as_bytes()).expect("write");
	let cancel = CancellationToken::new();
	cancel.cancel();
	(reader, writer, cancel)
}

/// What the pipe of `file` can hold: `F_GETPIPE_SZ` on Linux; elsewhere
/// 64 KiB, the most a macOS or BSD pipe's buffer grows to.
fn pipe_capacity(file: &fs::File) -> usize {
	#[cfg(target_os = "linux")]
	{
		use std::os::fd::AsRawFd as _;
		// SAFETY: `F_GETPIPE_SZ` only reads the pipe's size, and `file` keeps
		// its descriptor open for the call.
		let size = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPIPE_SZ) };
		usize::try_from(size).expect("F_GETPIPE_SZ")
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = file;
		64 * 1024
	}
}

/// The streaming reader keeps what the pipe held when it was cancelled, and
/// reports it incomplete: the still-open writer may write more.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_streaming_reader_keeps_what_the_pipe_holds() {
	let (reader, _writer, cancel) = written_and_cancelled();
	let (tx, rx) = flume::unbounded::<String>();
	let (activity, _seen) = flume::bounded::<()>(1);
	let incomplete = read_output(reader, Some(tx), cancel, activity).await;
	assert_eq!(rx.drain().collect::<String>(), WRITTEN);
	assert!(incomplete, "a read cut off before the end of file reads as complete");
}

/// The buffered reader keeps what the pipe held when it was cancelled, in its
/// capture and in what it streamed, and reports it incomplete.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_buffered_reader_keeps_what_the_pipe_holds() {
	let (reader, _writer, cancel) = written_and_cancelled();
	let (tx, rx) = flume::unbounded::<String>();
	let (activity, _seen) = flume::bounded::<()>(1);
	let output = read_output_buffered(reader, Some(tx), cancel, activity, 1 << 20).await;
	assert_eq!((output.text.as_str(), output.input_bytes), (WRITTEN, WRITTEN.len()));
	assert_eq!(rx.drain().collect::<String>(), WRITTEN);
	assert!(output.incomplete, "a read cut off before the end of file reads as complete");
}

/// The text readers, cancelled once the writer has closed the pipe, keep
/// what it held and end complete: the cancel cut nothing off.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_text_reader_is_complete_at_end_of_file() {
	let (reader, writer, cancel) = written_and_cancelled();
	drop(writer);
	let (tx, rx) = flume::unbounded::<String>();
	let (activity, _seen) = flume::bounded::<()>(1);
	assert!(!read_output(reader, Some(tx), cancel, activity).await);
	assert_eq!(rx.drain().collect::<String>(), WRITTEN);

	let (reader, writer, cancel) = written_and_cancelled();
	drop(writer);
	let (tx, rx) = flume::unbounded::<String>();
	let (activity, _seen) = flume::bounded::<()>(1);
	let output = read_output_buffered(reader, Some(tx), cancel, activity, 1 << 20).await;
	assert!(!output.incomplete);
	assert_eq!((output.text.as_str(), output.input_bytes), (WRITTEN, WRITTEN.len()));
	assert_eq!(rx.drain().collect::<String>(), WRITTEN);
}

/// The byte reader of `execute_shell_streams` keeps what the pipe held when it
/// was cancelled.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_byte_reader_keeps_what_the_pipe_holds() {
	let (reader, _writer, cancel) = written_and_cancelled();
	let (tx, rx) = flume::unbounded::<Bytes>();
	let (activity, _seen) = flume::bounded::<()>(1);
	// The still-open writer makes this a cutoff, even after draining all queued
	// bytes.
	assert!(!read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::ClosePipe).await);
	let read: Vec<u8> = rx.drain().flat_map(|chunk| chunk.to_vec()).collect();
	assert_eq!(read, WRITTEN.as_bytes());
}

/// A reader cancelled while its sink was slow still ends complete when the
/// writer has closed the pipe.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_byte_reader_is_complete_at_end_of_file() {
	let (reader, writer, cancel) = written_and_cancelled();
	drop(writer);
	let (tx, rx) = flume::unbounded::<Bytes>();
	let (activity, _seen) = flume::bounded::<()>(1);
	assert!(read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::Drain).await);
	let read: Vec<u8> = rx.drain().flat_map(|chunk| chunk.to_vec()).collect();
	assert_eq!(read, WRITTEN.as_bytes());
}

/// A failed read must flag lost output even if the writer exited successfully.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn byte_reader_marks_eio_incomplete() {
	let (reader, mut writer) = pipe_to_files("output").expect("pipe");
	writer.write_all(WRITTEN.as_bytes()).expect("write");
	drop(writer);
	assert_incomplete_on_eio(reader, CancellationToken::new()).await;
}

/// Cancellation must not mask an error reading bytes already in the pipe.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn cancelled_byte_reader_marks_drain_eio_incomplete() {
	let (reader, _writer, cancel) = written_and_cancelled();
	assert_incomplete_on_eio(reader, cancel).await;
}

/// Reads `reader` with an injected `EIO` (`INJECT_PIPE_EIO`, which only the
/// Unix non-blocking read takes) and asserts the drain reports lost output.
#[cfg(unix)]
async fn assert_incomplete_on_eio(reader: fs::File, cancel: CancellationToken) {
	let (tx, _rx) = flume::unbounded();
	let (activity, _seen) = flume::bounded(1);
	let complete = INJECT_PIPE_EIO
		.scope((), read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::ClosePipe))
		.await;
	assert!(!complete, "EIO was reported as a clean end of output");
}

/// A cancelled reader stops at what the pipe held at the cancel: a writer
/// that keeps writing after it (a background `yes`) does not keep it reading.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_reader_stops_at_what_the_pipe_held() {
	let (reader, mut writer) = pipe_to_files("output").expect("pipe");
	let capacity = pipe_capacity(&reader);
	let cancel = CancellationToken::new();
	cancel.cancel();
	let stop = Arc::new(AtomicBool::new(false));
	let writing = std::thread::spawn({
		let stop = stop.clone();
		move || {
			while !stop.load(Ordering::Relaxed) {
				if writer.write_all(&[b'y'; 4096]).is_err() {
					break;
				}
			}
		}
	});
	let (tx, rx) = flume::unbounded::<Bytes>();
	let (activity, _seen) = flume::bounded::<()>(1);
	read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::ClosePipe).await;
	stop.store(true, Ordering::Relaxed);
	// The reader returned while the writer still writes; the writer's next
	// write then fails on the closed pipe and it ends.
	writing.join().expect("writer");
	let read: usize = rx.drain().map(|chunk| chunk.len()).sum();
	assert!(read <= capacity, "read {read} bytes, more than the pipe holds ({capacity})");
}

/// How long a run whose reader is parked is left before its abort: longer
/// than the post-exit wait (at most 2 s) and `DRAIN_STALL`, the longest
/// stall bound a drain has, together, so a run that ended without the abort
/// reads as not cancelled.
const PARKED: Duration = DRAIN_STALL.saturating_add(Duration::from_secs(3));

/// Without a run deadline, a reader parked on a consumer that stopped
/// taking chunks holds the run, which waits at its consumer's pace, until an
/// explicit abort; the abort ends it, and the run reports incomplete output.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_whose_consumer_stopped_reading_lasts_until_its_abort() {
	// Full, and never read: the reader's first send parks.
	let (tx, _unread) = flume::bounded::<String>(1);
	tx.send(String::new()).expect("fill the channel");
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let options = ShellExecuteOptions { command: "echo parked".to_string(), ..Default::default() };
	let run = execute_shell(options, Some(tx), cancel);
	let aborting = async {
		time::sleep(PARKED).await;
		abort.abort(AbortReason::Signal);
	};
	let (result, ()) = tokio::join!(time::timeout(PARKED + Duration::from_secs(30), run), aborting);
	let result = result
		.expect("the abort did not end a run parked on its consumer")
		.expect("execute should succeed");
	assert_eq!(result.exit_code, None);
	assert!(result.cancelled, "the run ended before its abort, while its consumer was parked");
	assert!(!result.timed_out);
	assert!(result.incomplete, "aborting the parked reader must report missing output");
	assert!(!result.output_dropped, "no run deadline passed");
}

/// The same for `execute_shell_streams`, whose byte reader must park on its
/// full sink, not block the runtime thread under it, or the abort could not
/// end the run. The run gets a runtime and thread of its own, and the abort
/// and the bound live on this thread, as in `capture_on_runtime`: a blocked
/// runtime thread would keep a timer on that runtime, and the runtime's
/// shutdown, from ever ending.
#[test]
fn a_streams_run_whose_consumer_stopped_reading_lasts_until_its_abort() {
	let mut cancel = CancelToken::default();
	let abort = cancel.emplace_abort_token();
	let (done_tx, done) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.expect("single-worker runtime");
		// Full, and never read: the reader's first send parks.
		let (tx, _unread) = flume::bounded::<Bytes>(1);
		tx.send(Bytes::new()).expect("fill the channel");
		let options =
			ShellExecuteOptions { command: "echo parked".to_string(), ..Default::default() };
		let streams = StreamSinks { stdout: Some(tx), stderr: None };
		let run = execute_shell_streams(options, streams, cancel);
		let _ = done_tx.send(runtime.block_on(run));
	});
	std::thread::sleep(PARKED);
	abort.abort(AbortReason::Signal);
	let result = done
		.recv_timeout(Duration::from_secs(30))
		.expect("the abort did not end a run parked on its consumer")
		.expect("execute should succeed");
	assert_eq!(result.exit_code, None);
	assert!(result.cancelled, "the run ended before its abort, while its consumer was parked");
	assert!(!result.timed_out);
	assert!(result.incomplete, "aborting the parked byte reader must report missing output");
	assert!(!result.output_dropped, "no run deadline passed");
}

/// A disconnected byte consumer loses output even when the reader ends
/// normally.
#[tokio::test(flavor = "multi_thread")]
async fn a_streams_run_reports_a_dropped_output_sink() {
	let (tx, rx) = flume::unbounded::<Bytes>();
	drop(rx);
	let options = ShellExecuteOptions { command: "echo lost".to_owned(), ..Default::default() };
	let result = execute_shell_streams(
		options,
		StreamSinks { stdout: Some(tx), stderr: None },
		CancelToken::default(),
	)
	.await
	.expect("execute should succeed");
	assert!(result.incomplete, "a dropped sink must report missing output");
	assert!(!result.cancelled);
	assert!(!result.timed_out);
}

/// A descriptor that cannot supply pipe bytes reports failure rather than a
/// clean EOF. The descriptor is a directory opened for reading, which only
/// Unix opens. The readers then fail before any read on Linux, where epoll
/// refuses to register a directory (`EPERM`); a read of one fails with
/// `EISDIR`. Windows refuses the open before any reader runs.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn output_readers_report_io_failure() {
	let dir = tempfile::tempdir().unwrap();
	let cancel = CancellationToken::new();
	cancel.cancel();
	let (activity, _seen) = flume::bounded::<()>(1);
	let reader = || fs::File::open(dir.path()).unwrap();
	assert!(
		!read_output_bytes(reader(), None, cancel.clone(), activity.clone(), OnDisconnect::ClosePipe)
			.await
	);
	assert!(read_output(reader(), None, cancel.clone(), activity.clone()).await);
	let output = read_output_buffered(reader(), None, cancel, activity, 1 << 20).await;
	assert!(output.incomplete, "a buffered reader must report its I/O failure");
}

/// The text API also reports chunks rejected by a disconnected callback.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_reports_a_dropped_output_callback() {
	let (tx, rx) = flume::unbounded::<String>();
	drop(rx);
	let options = ShellExecuteOptions { command: "echo lost".to_owned(), ..Default::default() };
	let result = execute_shell(options, Some(tx), CancelToken::default())
		.await
		.unwrap();
	assert!(result.incomplete, "a dropped callback must report missing output");
	assert_eq!(result.exit_code, Some(0));
}
