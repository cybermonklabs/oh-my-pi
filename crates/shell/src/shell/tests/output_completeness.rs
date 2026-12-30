//! EOF is complete on every platform; non-Unix cancellation before EOF is not.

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

#[cfg(not(unix))]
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

#[cfg(not(unix))]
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

#[cfg(not(unix))]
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
