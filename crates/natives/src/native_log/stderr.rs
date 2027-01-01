//! The stderr path for native log records that no logger takes: those logged
//! after omp's logger closed the native log, and those still queued when the
//! process exits without a logger. omp's logger writes its own stderr lines
//! here too (`__ompNativeLogWriteStderr`), so none of them waits for stderr.
//!
//! A line never waits for stderr: it joins a bounded queue that one writer
//! thread drains with blocking writes, so a full stderr pipe holds that thread
//! and no other. No other thread writes to fd 2 here: a check that stderr has
//! room, then a write, can still block when another writer fills the pipe in
//! between. A line that finds the queue full is dropped and counted, and a
//! line that gives the count is written where the dropped lines were logged:
//! before the next line queued, or after the last one. One short lock orders
//! each line queued, each drop, and the writer's check for an empty queue, so
//! a count is always written at its place.
//!
//! An exiting process waits for the writer until one deadline, `EXIT_WAIT`
//! after the first exit path asks ([`finish_at_exit`]), and tells the caller
//! how many lines, and how many bytes, stderr did not take whole. Each exit
//! path reads that, so the figure only grows: a line that stderr had not taken
//! at one reading stays counted when the writer writes it later. Nothing
//! writes a count of them to stderr: only a write that waits could, and stderr
//! took nothing in that time.

use std::{
	sync::{
		LazyLock,
		atomic::{AtomicUsize, Ordering},
	},
	thread,
	time::{Duration, Instant},
};

use parking_lot::Mutex;

/// Lines the writer thread holds while stderr does not take them.
pub(crate) const STDERR_CAPACITY: usize = 256;

/// One queued line, and how many lines were dropped just before it.
struct Line {
	dropped_before: u64,
	text:           String,
}

/// The counts the lock keeps together, so a reader sees them at one moment.
#[derive(Default)]
struct Counts {
	/// Lines dropped because the queue was full since the last line queued.
	dropped:                    u64,
	/// Lines handed to [`write_line`].
	accepted:                   u64,
	/// Bytes of the lines handed to [`write_line`], newlines included.
	accepted_bytes:             u64,
	/// Lines stderr took whole.
	written:                    u64,
	/// Bytes of the lines stderr took whole.
	written_bytes:              u64,
	/// Lines in the queue or being written.
	in_flight:                  u64,
	/// The oldest of the lines in flight that a reading counted as not taken:
	/// the writer takes lines in the order they were queued.
	counted_in_flight:          u64,
	/// Lines, and their bytes, that a reading counted as not taken and that
	/// stderr took whole afterwards.
	counted_then_written:       u64,
	counted_then_written_bytes: u64,
}

struct StderrLines {
	sender:   flume::Sender<Line>,
	receiver: flume::Receiver<Line>,
	/// Lines in the queue or being written by the writer thread.
	pending:  AtomicUsize,
	/// Held while a line is queued or dropped, while the writer checks for an
	/// empty queue, and while the counts are read; never while stderr is
	/// written.
	counts:   Mutex<Counts>,
}

static LINES: LazyLock<StderrLines> = LazyLock::new(|| {
	let (sender, receiver) = flume::bounded(STDERR_CAPACITY);
	StderrLines::new(sender, receiver)
});

/// Whether the writer thread runs. It starts with the first line queued.
static WRITER: LazyLock<bool> = LazyLock::new(|| {
	thread::Builder::new()
		.name("omp-native-log-stderr".to_owned())
		.spawn(|| LINES.run_writer())
		.is_ok()
});

/// Write `line` and a newline to stderr without waiting for it: the writer
/// thread's bounded queue takes it, or counts it as dropped when full.
pub(super) fn write_line(line: &str) {
	LINES.write(format!("{line}\n"), *WRITER);
}

/// When an exiting process stops waiting for stderr: `EXIT_WAIT` after the
/// first exit path asked. Every exit path shares it, so their waits together
/// stay within that bound.
static EXIT_DEADLINE: LazyLock<Instant> = LazyLock::new(|| Instant::now() + super::EXIT_WAIT);

/// What stderr did not take whole of the lines handed to the stderr path.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Unwritten {
	/// Lines stderr did not take whole: queued or being written at a reading
	/// (still counted when the writer writes them later), dropped from a full
	/// queue, or refused by a closed stderr.
	pub(super) lines: u64,
	/// Those lines' bytes, newlines included. A line stderr took part of counts
	/// whole.
	pub(super) bytes: u64,
}

/// The process exits: wait until the exit deadline for the writer thread to
/// write every line it holds. Every exit path calls this; a later call waits
/// only for what is left of the same deadline. Returns what stderr did not
/// take whole since the process started, as this call or an earlier one
/// counted it: the figure never falls.
pub(super) fn finish_at_exit() -> Unwritten {
	let deadline = *EXIT_DEADLINE;
	while LINES.pending.load(Ordering::SeqCst) > 0 {
		let left = deadline.saturating_duration_since(Instant::now());
		if left.is_zero() {
			break;
		}
		thread::sleep(left.min(Duration::from_millis(5)));
	}
	LINES.unwritten()
}

/// The line that reports `dropped` lines logged at its place in the stream.
fn dropped_line(dropped: u64) -> String {
	format!(
		"omp: {dropped} native log line(s) logged here were dropped: stderr was not taking them and \
		 its queue was full\n"
	)
}

/// Widens a length for the byte counters.
fn byte_len(text: &str) -> u64 {
	u64::try_from(text.len()).unwrap_or(u64::MAX)
}

impl StderrLines {
	fn new(sender: flume::Sender<Line>, receiver: flume::Receiver<Line>) -> Self {
		Self { sender, receiver, pending: AtomicUsize::new(0), counts: Mutex::default() }
	}

	/// Queue `text` for the writer, or count it as dropped when the queue is
	/// full or no writer runs.
	fn write(&self, text: String, writer: bool) {
		let mut counts = self.counts.lock();
		counts.accepted += 1;
		counts.accepted_bytes += byte_len(&text);
		let line = Line { dropped_before: std::mem::take(&mut counts.dropped), text };
		if !writer {
			counts.dropped += line.dropped_before + 1;
			return;
		}
		self.pending.fetch_add(1, Ordering::SeqCst);
		match self.sender.try_send(line) {
			Ok(()) => counts.in_flight += 1,
			Err(error) => {
				self.pending.fetch_sub(1, Ordering::SeqCst);
				// The line, and the drops it carried, are dropped.
				counts.dropped += error.into_inner().dropped_before + 1;
			},
		}
	}

	fn run_writer(&self) {
		while let Ok(line) = self.receiver.recv() {
			if line.dropped_before > 0 {
				write_all_blocking(dropped_line(line.dropped_before).as_bytes());
			}
			let whole = write_all_blocking(line.text.as_bytes());
			let dropped_after = self.line_done(&line.text, whole);
			if dropped_after > 0 {
				write_all_blocking(dropped_line(dropped_after).as_bytes());
			}
			self.pending.fetch_sub(1, Ordering::SeqCst);
		}
	}

	/// The writer is done with `text`, the oldest line in flight: count it, and
	/// return the drops to report after it.
	fn line_done(&self, text: &str, whole: bool) -> u64 {
		let mut counts = self.counts.lock();
		// A reading counted the oldest lines in flight; this is the oldest.
		let counted = counts.counted_in_flight > 0;
		if counted {
			counts.counted_in_flight -= 1;
		}
		counts.in_flight = counts.in_flight.saturating_sub(1);
		if whole {
			counts.written += 1;
			counts.written_bytes += byte_len(text);
			if counted {
				counts.counted_then_written += 1;
				counts.counted_then_written_bytes += byte_len(text);
			}
		}
		// Drops after the last line queued are reported after it. No line is
		// queued or dropped while the lock is held, so these drops came after
		// this line and before any line queued later.
		if self.receiver.is_empty() {
			std::mem::take(&mut counts.dropped)
		} else {
			0
		}
	}

	/// The lines, and their bytes, that stderr had not taken whole at this
	/// reading or an earlier one. A reading counts every line in flight, and a
	/// line it counted stays counted when the writer writes it later, so a
	/// later reading never reports less, and a line first lost after a line
	/// that drained is still counted.
	fn unwritten(&self) -> Unwritten {
		let mut counts = self.counts.lock();
		counts.counted_in_flight = counts.in_flight;
		Unwritten {
			lines: counts.accepted.saturating_sub(counts.written) + counts.counted_then_written,
			bytes: counts.accepted_bytes.saturating_sub(counts.written_bytes)
				+ counts.counted_then_written_bytes,
		}
	}
}

/// Write all of `bytes` to stderr, waiting for it as long as it takes, and
/// return whether stderr took them all. Only the writer thread calls this. A
/// stderr that fails other than by being full (closed, or gone) takes nothing
/// more, and nothing is left to tell.
#[cfg(unix)]
fn write_all_blocking(mut bytes: &[u8]) -> bool {
	while !bytes.is_empty() {
		// SAFETY: `bytes` is valid for `bytes.len()` bytes.
		let written = unsafe { libc::write(libc::STDERR_FILENO, bytes.as_ptr().cast(), bytes.len()) };
		if let Ok(written) = usize::try_from(written) {
			bytes = &bytes[written..];
			continue;
		}
		match std::io::Error::last_os_error().kind() {
			std::io::ErrorKind::Interrupted => {},
			// A stderr another process set to non-blocking: wait until it takes
			// more.
			std::io::ErrorKind::WouldBlock => {
				let mut poll =
					libc::pollfd { fd: libc::STDERR_FILENO, events: libc::POLLOUT, revents: 0 };
				// SAFETY: `poll` is one valid `pollfd`; -1 waits until stderr is
				// ready.
				unsafe { libc::poll(&raw mut poll, 1, -1) };
			},
			_ => return false,
		}
	}
	true
}

#[cfg(not(unix))]
fn write_all_blocking(bytes: &[u8]) -> bool {
	use std::io::Write as _;
	let stderr = std::io::stderr();
	// With no stderr handle (a detached Windows process) std takes every write
	// and discards it: those lines are not taken.
	if stderr_is_missing(&stderr) {
		return false;
	}
	stderr.lock().write_all(bytes).is_ok()
}

/// Whether the process has no stderr handle: none was given (null), or the
/// lookup failed (`INVALID_HANDLE_VALUE`).
#[cfg(windows)]
fn stderr_is_missing(stderr: &std::io::Stderr) -> bool {
	use std::os::windows::io::AsRawHandle as _;
	let handle = stderr.as_raw_handle();
	handle.is_null() || handle.addr() == usize::MAX
}

#[cfg(not(any(unix, windows)))]
const fn stderr_is_missing(_stderr: &std::io::Stderr) -> bool {
	false
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn unwritten_counts_every_line_stderr_did_not_take_whole() {
		let (sender, receiver) = flume::bounded(1);
		let lines = StderrLines::new(sender, receiver);
		{
			let mut counts = lines.counts.lock();
			counts.accepted = 3;
			counts.accepted_bytes = 30;
			counts.written = 1;
			counts.written_bytes = 12;
		}
		assert_eq!(lines.unwritten(), Unwritten { lines: 2, bytes: 18 });
	}

	#[test]
	fn a_full_queue_counts_the_lines_it_drops_on_the_next_line_queued() {
		// The channel holds one line, and no writer drains it.
		let (sender, receiver) = flume::bounded(1);
		let lines = StderrLines::new(sender, receiver);
		lines.write("first\n".to_owned(), true);
		lines.write("dropped\n".to_owned(), true);
		lines.write("dropped too\n".to_owned(), true);
		assert_eq!(lines.counts.lock().dropped, 2);
		assert_eq!(lines.pending.load(Ordering::SeqCst), 1);
		// Nothing was written: every line handed over is unwritten.
		assert_eq!(lines.unwritten(), Unwritten { lines: 3, bytes: 6 + 8 + 12 });
		let first = lines.receiver.try_recv().expect("the first line is queued");
		assert_eq!((first.dropped_before, first.text.as_str()), (0, "first\n"));
		// The next line queued carries the two drops before it.
		lines.write("next\n".to_owned(), true);
		let next = lines.receiver.try_recv().expect("the next line is queued");
		assert_eq!((next.dropped_before, next.text.as_str()), (2, "next\n"));
		assert_eq!(lines.counts.lock().dropped, 0);
	}

	#[test]
	fn with_no_writer_every_line_is_counted_as_dropped() {
		let (sender, receiver) = flume::bounded(4);
		let lines = StderrLines::new(sender, receiver);
		lines.write("a\n".to_owned(), false);
		lines.write("b\n".to_owned(), false);
		assert!(lines.receiver.is_empty());
		assert_eq!(lines.counts.lock().dropped, 2);
		assert_eq!(lines.unwritten(), Unwritten { lines: 2, bytes: 4 });
	}

	/// A detached Windows process has no stderr handle; std then takes every
	/// write and discards it. The line must not count as taken.
	#[cfg(windows)]
	#[test]
	fn with_no_stderr_handle_a_line_is_not_taken() {
		use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, SetStdHandle};
		// SAFETY: plain query of the process's own standard handle.
		let saved = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
		// The same-run control: with the handle, stderr takes the line.
		let with_handle = write_all_blocking(b"native_log stderr test: a control line\n");
		// SAFETY: the process's own standard handle; it is put back below, and
		// nothing else in this test process writes stderr meanwhile.
		unsafe { SetStdHandle(STD_ERROR_HANDLE, std::ptr::null_mut()) };
		let without_handle = write_all_blocking(b"native_log stderr test: a line with no stderr\n");
		// SAFETY: as above; `saved` is the handle the process had.
		unsafe { SetStdHandle(STD_ERROR_HANDLE, saved) };
		assert_eq!((with_handle, without_handle), (true, false));
	}
}

#[cfg(test)]
mod later_readings {
	use super::*;

	/// The writer takes the oldest queued line, as `run_writer` does, without
	/// stderr: `whole` says whether stderr took it.
	fn take_and_finish(lines: &StderrLines, whole: bool) {
		let line = lines.receiver.try_recv().expect("a line is queued");
		lines.line_done(&line.text, whole);
	}

	#[test]
	fn a_line_counted_then_written_stays_counted_and_a_later_loss_adds_to_it() {
		let (sender, receiver) = flume::bounded(4);
		let lines = StderrLines::new(sender, receiver);
		lines.write("earlier\n".to_owned(), true);
		// The first reading finds the earlier line in flight.
		assert_eq!(lines.unwritten(), Unwritten { lines: 1, bytes: 8 });
		// Stderr takes it after that reading: it stays counted.
		take_and_finish(&lines, true);
		assert_eq!(lines.unwritten(), Unwritten { lines: 1, bytes: 8 });
		// A later line that stderr does not take adds to the count.
		lines.write("report\n".to_owned(), true);
		assert_eq!(lines.unwritten(), Unwritten { lines: 2, bytes: 15 });
	}

	#[test]
	fn control_with_the_earlier_line_still_in_flight_both_lines_count() {
		let (sender, receiver) = flume::bounded(4);
		let lines = StderrLines::new(sender, receiver);
		lines.write("earlier\n".to_owned(), true);
		assert_eq!(lines.unwritten(), Unwritten { lines: 1, bytes: 8 });
		lines.write("report\n".to_owned(), true);
		assert_eq!(lines.unwritten(), Unwritten { lines: 2, bytes: 15 });
	}

	#[test]
	fn a_line_written_before_any_reading_is_not_counted() {
		let (sender, receiver) = flume::bounded(4);
		let lines = StderrLines::new(sender, receiver);
		lines.write("taken\n".to_owned(), true);
		take_and_finish(&lines, true);
		lines.write("refused\n".to_owned(), true);
		take_and_finish(&lines, false);
		assert_eq!(lines.unwritten(), Unwritten { lines: 1, bytes: 8 });
	}
}
