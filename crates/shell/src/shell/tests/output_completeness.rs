//! EOF is complete on every platform. A read that stops short of EOF (a
//! cancel while the pipe's writer is still open) is not, on every platform
//! and for every reader: the byte reader, the streaming text reader and the
//! buffered text reader.

use std::io::Write as _;

use super::*;

const WRITTEN: &str = "complete output\n";

fn ended_output() -> fs::File {
	let (reader, mut writer) = pipe_to_files("output").expect("pipe");
	writer.write_all(WRITTEN.as_bytes()).expect("write");
	drop(writer);
	reader
}

#[tokio::test]
async fn readers_report_complete_output_at_eof() {
	let (activity, _seen) = flume::unbounded();
	let (bytes, received_bytes) = flume::unbounded();
	assert!(
		read_output_bytes(
			ended_output(),
			Some(bytes),
			CancellationToken::new(),
			activity.clone(),
			OnDisconnect::ClosePipe,
		)
		.await
	);
	let read: Vec<u8> = received_bytes
		.drain()
		.flat_map(|chunk| chunk.to_vec())
		.collect();
	assert_eq!(read, WRITTEN.as_bytes());

	let (text, received_text) = flume::unbounded();
	assert!(
		!read_output(ended_output(), Some(text), CancellationToken::new(), activity.clone()).await
	);
	assert_eq!(received_text.drain().collect::<String>(), WRITTEN);

	let (text, received_text) = flume::unbounded();
	let buffered =
		read_output_buffered(ended_output(), Some(text), CancellationToken::new(), activity, 1024)
			.await;
	assert!(!buffered.incomplete && !buffered.exceeded);
	assert_eq!((buffered.text.as_str(), buffered.input_bytes), (WRITTEN, WRITTEN.len()));
	assert_eq!(received_text.drain().collect::<String>(), WRITTEN);
}

#[tokio::test]
async fn a_cancelled_byte_reader_reports_incomplete_before_eof() {
	let (reader, writer) = pipe_to_files("output").expect("pipe");
	let cancel = CancellationToken::new();
	cancel.cancel();
	let (activity, _seen) = flume::unbounded();
	// A sink asks for the stream: an ignored stream cut off is complete.
	let (sink, _received) = flume::unbounded();
	let result = time::timeout(
		Duration::from_secs(5),
		read_output_bytes(reader, Some(sink), cancel, activity, OnDisconnect::ClosePipe),
	)
	.await;
	drop(writer);
	assert!(!result.expect("byte reader must stop without EOF"));
}

#[tokio::test]
async fn a_cancelled_streaming_reader_reports_incomplete_before_eof() {
	let (reader, writer) = pipe_to_files("output").expect("pipe");
	let cancel = CancellationToken::new();
	cancel.cancel();
	let (activity, _seen) = flume::unbounded();
	let result =
		time::timeout(Duration::from_secs(5), read_output(reader, None, cancel, activity)).await;
	drop(writer);
	assert!(result.expect("streaming reader must stop without EOF"));
}

#[tokio::test]
async fn a_cancelled_buffered_reader_reports_incomplete_before_eof() {
	let (reader, writer) = pipe_to_files("output").expect("pipe");
	let cancel = CancellationToken::new();
	cancel.cancel();
	let (activity, _seen) = flume::unbounded();
	let result = time::timeout(
		Duration::from_secs(5),
		read_output_buffered(reader, None, cancel, activity, 1024),
	)
	.await;
	drop(writer);
	assert!(
		result
			.expect("buffered reader must stop without EOF")
			.incomplete
	);
}

/// A run whose command ends while a writer it left behind, a background
/// job (`sleep` the builtin, in-process on every platform), still holds the
/// output pipe: the run returns once the pipe has been
/// quiet, keeps what the command wrote, and reports its output incomplete,
/// since the job may write more. Without the job the same output is
/// complete.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_that_leaves_a_writer_behind_keeps_its_output_and_is_incomplete() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);
	for (command, left_behind) in [("printf done", false), ("sleep 30 & printf done", true)] {
		let (tx, rx) = flume::unbounded::<String>();
		let result = shell
			.run(
				ShellRunOptions { command: command.into(), ..Default::default() },
				Some(tx),
				CancelToken::default(),
			)
			.await
			.expect("run");
		assert_eq!(result.exit_code, Some(0), "{command}");
		assert_eq!(rx.drain().collect::<String>(), "done", "{command}");
		assert_eq!(result.incomplete, left_behind, "{command}");
	}
	let stop = shell
		.run(
			ShellRunOptions { command: "kill %1".into(), ..Default::default() },
			None,
			CancelToken::default(),
		)
		.await
		.expect("stop the job");
	assert_eq!(stop.exit_code, Some(0), "the job the run left behind was not running");
}

/// A run that observes its jobs (the coding agent's bash tool) gives a
/// background job output of its own: the job does not hold the run's pipe,
/// and the run's output is complete.
#[tokio::test(flavor = "multi_thread")]
async fn an_observed_background_job_leaves_the_runs_output_complete() {
	let _guard = shell_test_lock().lock().await;
	let shell = Shell::new(None);
	let (tx, rx) = flume::unbounded::<String>();
	let result = shell
		.run(
			ShellRunOptions {
				command: "sleep 30 & printf done".into(),
				observe_jobs: true,
				..Default::default()
			},
			Some(tx),
			CancelToken::default(),
		)
		.await
		.expect("run");
	let [job]: [crate::units::UnitInfo; 1] = result
		.jobs
		.clone()
		.try_into()
		.expect("the run published its job");
	assert_eq!(result.exit_code, Some(0));
	assert_eq!(rx.drain().collect::<String>(), "done");
	assert!(!result.incomplete, "an observed job held the run's output");
	assert!(shell.cancel_job(job.token), "the published job was not running");
}
