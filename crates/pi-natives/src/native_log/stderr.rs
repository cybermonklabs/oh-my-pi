//! The stderr path for native log records that no logger takes: those logged
//! after omp's logger closed the native log, and those still queued when the
//! process exits without a logger.
//!
//! A record never waits for stderr. A line is written at once when stderr
//! takes it without blocking. Otherwise it joins a bounded queue that one
//! writer thread drains with blocking writes, so a full stderr pipe holds that
//! thread and no other. A line that finds the queue full is dropped and
//! counted, and a line that gives the count is written where the dropped lines
//! were logged: before the next line queued, or after the last one.

use std::{
	sync::{
		LazyLock,
		atomic::{AtomicU64, AtomicUsize, Ordering},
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

struct StderrLines {
	sender:   flume::Sender<Line>,
	receiver: flume::Receiver<Line>,
	/// Lines in the queue or being written by the writer thread.
	pending:  AtomicUsize,
	/// Lines dropped because the queue was full since the last line queued.
	dropped:  AtomicU64,
	/// Held across a write from a logging thread, so two do not interleave.
	direct:   Mutex<()>,
}

static LINES: LazyLock<StderrLines> = LazyLock::new(|| {
	let (sender, receiver) = flume::bounded(STDERR_CAPACITY);
	StderrLines {
		sender,
		receiver,
		pending: AtomicUsize::new(0),
		dropped: AtomicU64::new(0),
		direct: Mutex::new(()),
	}
});

/// Whether the writer thread runs. It starts with the first line queued.
static WRITER: LazyLock<bool> = LazyLock::new(|| {
	thread::Builder::new()
		.name("omp-native-log-stderr".to_owned())
		.spawn(|| LINES.run_writer())
		.is_ok()
});

/// Write `line` and a newline to stderr without waiting for it: at once when
/// stderr takes it now, else through the writer thread's bounded queue.
pub(super) fn write_line(line: &str) {
	LINES.write(format!("{line}\n"));
}

/// Wait up to `timeout` for the writer thread to write every line it holds.
/// For a process that exits: the thread ends with it. Returns whether every
/// line was written.
pub(super) fn wait_until_written(timeout: Duration) -> bool {
	let deadline = Instant::now() + timeout;
	while LINES.pending.load(Ordering::SeqCst) > 0 {
		if Instant::now() >= deadline {
			return false;
		}
		thread::sleep(Duration::from_millis(5));
	}
	true
}

/// The line that reports `dropped` lines logged at its place in the stream.
fn dropped_line(dropped: u64) -> String {
	format!(
		"omp: {dropped} native log line(s) logged here were dropped: stderr was not taking them and \
		 its queue was full\n"
	)
}

impl StderrLines {
	fn write(&self, text: String) {
		// A line goes out directly only while the writer holds none, so lines
		// keep their order.
		if self.pending.load(Ordering::SeqCst) == 0
			&& let Some(_guard) = self.direct.try_lock()
			&& self.pending.load(Ordering::SeqCst) == 0
		{
			let dropped_before = self.dropped.swap(0, Ordering::AcqRel);
			let mut bytes = if dropped_before > 0 {
				dropped_line(dropped_before)
			} else {
				String::new()
			};
			bytes.push_str(&text);
			match try_write_now(bytes.as_bytes()) {
				0 => self.enqueue(Line { dropped_before, text }),
				written if written == bytes.len() => {},
				// Part of a line reached stderr: the writer finishes it.
				written => {
					self.enqueue(Line { dropped_before: 0, text: bytes.split_off(written) });
				},
			}
			return;
		}
		let dropped_before = self.dropped.swap(0, Ordering::AcqRel);
		self.enqueue(Line { dropped_before, text });
	}

	/// Queue `line` for the writer thread, or count it, and the drops it
	/// carries, as dropped.
	fn enqueue(&self, line: Line) {
		if !*WRITER {
			self
				.dropped
				.fetch_add(line.dropped_before + 1, Ordering::AcqRel);
			return;
		}
		self.pending.fetch_add(1, Ordering::SeqCst);
		if let Err(error) = self.sender.try_send(line) {
			self.pending.fetch_sub(1, Ordering::SeqCst);
			let carried = error.into_inner().dropped_before;
			self.dropped.fetch_add(carried + 1, Ordering::AcqRel);
		}
	}

	fn run_writer(&self) {
		while let Ok(line) = self.receiver.recv() {
			if line.dropped_before > 0 {
				write_all_blocking(dropped_line(line.dropped_before).as_bytes());
			}
			write_all_blocking(line.text.as_bytes());
			// Drops after the last line queued are reported after it.
			if self.receiver.is_empty() {
				let dropped = self.dropped.swap(0, Ordering::AcqRel);
				if dropped > 0 {
					write_all_blocking(dropped_line(dropped).as_bytes());
				}
			}
			self.pending.fetch_sub(1, Ordering::SeqCst);
		}
	}
}

/// Write as much of `bytes` to stderr as it takes now, without blocking, and
/// return how many bytes that was. A write is tried only when `poll` says
/// stderr takes one, and only for at most `PIPE_BUF` bytes, which a pipe takes
/// whole or not at all. A write can still wait if another writer fills the
/// pipe between the `poll` and the `write`.
#[cfg(unix)]
fn try_write_now(bytes: &[u8]) -> usize {
	if bytes.len() > libc::PIPE_BUF {
		return 0;
	}
	let mut poll = libc::pollfd { fd: libc::STDERR_FILENO, events: libc::POLLOUT, revents: 0 };
	// SAFETY: `poll` is one valid `pollfd`, and a zero timeout never waits.
	let ready = unsafe { libc::poll(&raw mut poll, 1, 0) };
	if ready != 1 || poll.revents & libc::POLLOUT == 0 {
		return 0;
	}
	loop {
		// SAFETY: `bytes` is valid for `bytes.len()` bytes.
		let written = unsafe { libc::write(libc::STDERR_FILENO, bytes.as_ptr().cast(), bytes.len()) };
		if let Ok(written) = usize::try_from(written) {
			return written;
		}
		if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
			return 0;
		}
	}
}

/// Without `poll`, every line goes through the writer thread.
#[cfg(not(unix))]
const fn try_write_now(_bytes: &[u8]) -> usize {
	0
}

/// Write all of `bytes` to stderr, waiting for it as long as it takes. Only
/// the writer thread calls this. A stderr that fails other than by being
/// full (closed, or gone) takes nothing more, and nothing is left to tell.
#[cfg(unix)]
fn write_all_blocking(mut bytes: &[u8]) {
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
			_ => return,
		}
	}
}

#[cfg(not(unix))]
fn write_all_blocking(bytes: &[u8]) {
	use std::io::Write as _;
	let _ = std::io::stderr().write_all(bytes);
}
