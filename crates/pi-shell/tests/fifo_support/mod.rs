//! The test's own reader of a FIFO, where a row would run `cat fifo`. On
//! macOS a reader asleep in a FIFO read can miss the end of file of a last
//! writer that closes then (XNU's `soreceive`) and sleep for ever. This one
//! cannot. Its open blocks, and XNU's `fifo_open` sleeps once, until a writer
//! opens (`if (fip->fi_writers == 0) msleep(...)`; only a writer's open
//! wakes it, or a caught signal, which this thread has none of), so the open
//! returning shows a writer opened the FIFO. Then it reads without blocking,
//! polling 50 ms at a time, and a read with no writer left returns end of
//! file at once (`fifo_read` returns 0 before it would sleep in
//! `soreceive`), so a lost wakeup costs one poll. It reads the FIFO's bytes
//! exactly, up to that end of file: no line or sentinel of the writer's ends
//! the read.

#![allow(dead_code, reason = "each test binary uses part of this module")]

use std::{
	io::Read,
	os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
		mpsc,
	},
	thread::JoinHandle,
	time::{Duration, Instant},
};

/// How a [`FifoReader`] ended without end of file.
#[derive(Debug)]
pub enum FifoFailure {
	/// No writer opened the FIFO.
	NoWriter,
	/// A writer opened it, and end of file did not come: something still
	/// holds a write end. What it read so far.
	NoEof(Vec<u8>),
	/// The reader's gate ([`Signals::gate`]) never came.
	NoGate,
	/// The deadline passed before the reader had its result: what it had
	/// when it was stopped, or the result it reached only after the deadline.
	/// A result reached after the deadline does not count, even one already
	/// waiting when [`FifoReader::finish_by`] looks.
	Late(Box<Self>),
	/// The reader's thread did not end within 10 s of being stopped (it is
	/// left running, detached).
	Stuck,
	/// An open, `fcntl`, poll or read failed.
	Io(String),
}

impl std::fmt::Display for FifoFailure {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::NoWriter => write!(f, "no writer opened the FIFO"),
			Self::NoEof(bytes) => write!(
				f,
				"a writer opened the FIFO and no end of file came (read {:?})",
				String::from_utf8_lossy(bytes)
			),
			Self::NoGate => write!(f, "the reader's gate never came: the script did not reach it"),
			Self::Late(then) => write!(f, "no result by the deadline; when stopped: {then}"),
			Self::Stuck => write!(f, "the reader's thread did not end within 10 s of being stopped"),
			Self::Io(e) => write!(f, "{e}"),
		}
	}
}

/// A reader of one FIFO on a thread of its own ([`read_to_eof`]).
pub struct FifoReader {
	/// The FIFO.
	path:   PathBuf,
	/// Tells the reader to stop: the test gave up.
	stop:   Arc<AtomicBool>,
	/// What the reader read up to end of file, or why it has none, with the
	/// moment it reached that.
	result: mpsc::Receiver<(Instant, Result<Vec<u8>, FifoFailure>)>,
	/// The reader's thread, joined (or, past 10 s, detached) before the
	/// reader is done with.
	thread: Option<JoinHandle<()>>,
}

/// Where a [`FifoReader`] waits and what it marks.
#[derive(Default)]
pub struct Signals {
	/// A file whose appearance lets the reader open the FIFO: none, open at
	/// once.
	pub gate:     Option<PathBuf>,
	/// A file the reader makes once it has read end of file: none, make
	/// nothing.
	pub eof_mark: Option<PathBuf>,
	/// Test only: the reader tells the first once it has passed its last
	/// check of the stop flag before its open, then waits for the second to
	/// let it open.
	pub at_open:  Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
}

impl FifoReader {
	/// Starts reading the FIFO `path`, as `signals` say.
	pub fn start(path: &Path, signals: Signals) -> Self {
		let stop = Arc::new(AtomicBool::new(false));
		let (tx, result) = mpsc::channel();
		let (fifo, stopped) = (path.to_owned(), Arc::clone(&stop));
		let thread = std::thread::spawn(move || {
			let got = read_to_eof(&fifo, &signals, &stopped);
			let _ = tx.send((Instant::now(), got));
		});
		Self { path: path.to_owned(), stop, result, thread: Some(thread) }
	}

	/// What the reader read up to end of file, if it reached that by
	/// `deadline` (set once, before the run the FIFO belongs to started, and
	/// shared with it). Otherwise [`FifoFailure::Late`]: the reader is
	/// stopped if it still runs, and a result it reached after the deadline
	/// (the reader sends the moment it reached it) is late however soon this
	/// looks. Either way its thread has ended (or is detached,
	/// [`Self::give_up`]) when this returns.
	pub fn finish_by(mut self, deadline: Instant) -> Result<Vec<u8>, FifoFailure> {
		let left = deadline.saturating_duration_since(Instant::now());
		let (at, result) = self.result.recv_timeout(left).unwrap_or_else(|_| {
			let ended = self.give_up();
			self.result.try_recv().unwrap_or_else(|_| {
				let why = if ended {
					FifoFailure::Io("the reader ended with no result".to_owned())
				} else {
					FifoFailure::Stuck
				};
				(Instant::now(), Err(why))
			})
		});
		let _ = self.give_up();
		if at <= deadline {
			return result;
		}
		Err(FifoFailure::Late(Box::new(match result {
			Ok(bytes) => FifoFailure::NoEof(bytes),
			Err(e) => e,
		})))
	}

	/// Stops the reader and waits for its thread to end; whether it did. A
	/// reader still in its open (no writer came) is let go by a write end
	/// this opens and closes. The open is tried again until the thread has
	/// ended, since a try can come before the reader has entered its open
	/// (`ENXIO`: no reader yet) and leave it blocked there. A thread that has
	/// not ended 10 s on is detached, not joined, and this returns false
	/// without panicking, so a `Drop` during a panic does not panic again.
	pub fn give_up(&mut self) -> bool {
		self.give_up_watching(|_| {})
	}

	/// [`Self::give_up`], telling `first` how its first wake-up open went
	/// (test only: a test holds the reader before its open until it has seen
	/// that open fail).
	pub fn give_up_watching(&mut self, first: impl FnOnce(&std::io::Result<std::fs::File>)) -> bool {
		self.stop.store(true, Ordering::SeqCst);
		let deadline = Instant::now() + Duration::from_secs(10);
		let mut first = Some(first);
		while self.thread.as_ref().is_some_and(|t| !t.is_finished()) {
			if Instant::now() >= deadline {
				// Detached: the thread holds only its own state.
				drop(self.thread.take());
				return false;
			}
			let opened = std::fs::OpenOptions::new()
				.write(true)
				.custom_flags(libc::O_NONBLOCK)
				.open(&self.path);
			if let Some(first) = first.take() {
				first(&opened);
			}
			drop(opened);
			std::thread::sleep(Duration::from_millis(5));
		}
		if let Some(thread) = self.thread.take() {
			// A panic in the reader shows as an `Io` result, not a second one
			// here.
			let _ = thread.join();
		}
		true
	}

	/// Whether the reader's thread has ended (or been joined).
	pub fn ended(&self) -> bool {
		self.thread.as_ref().is_none_or(JoinHandle::is_finished)
	}
}

impl Drop for FifoReader {
	fn drop(&mut self) {
		if self.thread.is_some() {
			let _ = self.give_up();
		}
	}
}

/// The body of [`FifoReader`]'s thread: wait for the gate, open `fifo`
/// (blocking until a writer opens it), then read it without blocking until
/// end of file, and make the end-of-file mark.
fn read_to_eof(fifo: &Path, signals: &Signals, stop: &AtomicBool) -> Result<Vec<u8>, FifoFailure> {
	if let Some(gate) = &signals.gate {
		while !gate.exists() {
			if stop.load(Ordering::SeqCst) {
				return Err(FifoFailure::NoGate);
			}
			std::thread::sleep(Duration::from_millis(5));
		}
	}
	if stop.load(Ordering::SeqCst) {
		return Err(FifoFailure::NoWriter);
	}
	if let Some((told, go_on)) = &signals.at_open {
		// Test only: past the check above, the reader opens only when the
		// test lets it, once it has seen `give_up`'s first wake-up open fail
		// for want of a reader, the order a one-try wake-up open cannot let
		// go.
		let _ = told.send(());
		let _ = go_on.recv();
	}
	let file =
		std::fs::File::open(fifo).map_err(|e| FifoFailure::Io(format!("open the FIFO: {e}")))?;
	if stop.load(Ordering::SeqCst) {
		// The open returned only because the test gave up and opened a
		// write end itself.
		return Err(FifoFailure::NoWriter);
	}
	let fd = file.as_raw_fd();
	// SAFETY: fcntl of an fd this function holds open.
	let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
	// SAFETY: as above.
	if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
		return Err(FifoFailure::Io(format!(
			"make the FIFO's read end non-blocking: {}",
			std::io::Error::last_os_error()
		)));
	}
	let mut bytes = Vec::new();
	let mut buf = [0u8; 4096];
	while !stop.load(Ordering::SeqCst) {
		let mut ready = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
		// SAFETY: one pollfd for an fd this function holds open.
		let n = unsafe { libc::poll(&raw mut ready, 1, 50) };
		if n < 0 {
			let e = std::io::Error::last_os_error();
			if e.kind() != std::io::ErrorKind::Interrupted {
				return Err(FifoFailure::Io(format!("poll the FIFO: {e}")));
			}
		} else if ready.revents & (libc::POLLNVAL | libc::POLLERR) != 0 {
			return Err(FifoFailure::Io(format!("poll the FIFO: revents {:#x}", ready.revents)));
		}
		match (&file).read(&mut buf) {
			Ok(0) => {
				if let Some(mark) = &signals.eof_mark {
					std::fs::write(mark, b"")
						.map_err(|e| FifoFailure::Io(format!("make {}: {e}", mark.display())))?;
				}
				return Ok(bytes);
			},
			Ok(n) => bytes.extend_from_slice(&buf[..n]),
			Err(e)
				if matches!(
					e.kind(),
					std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
				) => {},
			Err(e) => return Err(FifoFailure::Io(format!("read the FIFO: {e}"))),
		}
	}
	Err(FifoFailure::NoEof(bytes))
}
