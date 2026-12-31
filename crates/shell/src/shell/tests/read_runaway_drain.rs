//! A drain of a refused line (`probe::drain`) on a named pipe. A cancel that
//! cuts it inside the line leaves the stream refused for good, in every
//! shell of the process, so a program started later with a descriptor of it
//! reads nothing of the rest of that line. A program started to read it
//! while the drain runs waits for the drain to end, and reads from the next
//! line; one started to write to it does not wait. Two runs of the shell in
//! this test process open the pipe by name, as two commands of one session
//! would.

use std::{
	io::Write as _,
	os::{fd::AsRawFd as _, unix::fs::OpenOptionsExt as _},
	path::{Path, PathBuf},
	time::{Duration, Instant},
};

use super::{
	read_runaway_rest::{INPUT_MAX, run_bounded_held},
	*,
};
use crate::cancel::AbortReason;

/// One byte past the limit.
const PAST_LIMIT: usize = INPUT_MAX + 1;

/// What follows the filler of a refused line: the rest of that line
/// (`TAIL`) and the line after it (`NEXT`).
const AFTER: &[u8] = b" ; echo TAIL\necho NEXT\n";

/// A named pipe, with a writer and a reader this test holds: the reader
/// lets the writer write while no shell reads (no broken pipe), and the
/// writer lets a shell open the pipe by name without waiting.
struct Fifo {
	path:   PathBuf,
	_keep:  std::fs::File,
	writer: std::fs::File,
}

impl Fifo {
	/// The pipe `name` in `dir`.
	fn new(dir: &Path, name: &str) -> Self {
		let path = dir.join(name);
		gate_fifo(&path);
		let keep = std::fs::File::options()
			.read(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(&path)
			.expect("open the fifo to read");
		let writer = std::fs::File::options()
			.write(true)
			.open(&path)
			.expect("open the fifo to write");
		Self { path, _keep: keep, writer }
	}

	/// The bytes written and not yet read.
	fn unread(&self) -> usize {
		let mut n: libc::c_int = 0;
		// SAFETY: FIONREAD writes one int through the pointer, which lives
		// for the call; the descriptor is open.
		let rc = unsafe { libc::ioctl(self.writer.as_raw_fd(), libc::FIONREAD, &raw mut n) };
		assert_eq!(rc, 0, "FIONREAD: {}", std::io::Error::last_os_error());
		usize::try_from(n).expect("a byte count")
	}
}

/// `bytes` bytes of `x` into `w`.
fn fill(w: &mut std::fs::File, bytes: usize) {
	let piece = vec![b'x'; 1 << 20];
	let mut left = bytes;
	while left > 0 {
		let take = left.min(piece.len());
		w.write_all(&piece[..take]).expect("write the filler");
		left -= take;
	}
}

/// What `timeout 3 cat` of the pipe `path` prints, opened by name by a new
/// run: a run that is not refused prints what the pipe holds, then waits
/// for an end that only the timeout gives.
fn cat_later(path: &Path) -> String {
	run_bounded_held(
		&format!("/usr/bin/timeout 3 /bin/cat < '{}'; echo DONE", path.display()),
		None,
		CancelToken::default(),
	)
	.output
}

/// Refuse `fifo` by a cancel inside its drain: a run reads it whole as a
/// script (`. /dev/fd/3`), the filler passes the limit and the drain waits
/// for the rest of the line, which never comes before the cancel. What the
/// run printed.
fn cut_by_a_cancel(fifo: &mut Fifo) -> String {
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	let command = format!("exec 3<'{}'; . /dev/fd/3; echo after", fifo.path.display());
	let first = std::thread::spawn(move || run_bounded_held(&command, None, token));
	fill(&mut fifo.writer, PAST_LIMIT);
	// Every filler byte read: the limit has been met, and the drain waits.
	let deadline = Instant::now() + Duration::from_secs(60);
	while fifo.unread() > 0 {
		assert!(
			Instant::now() < deadline,
			"the shell stopped reading the filler: {} left",
			fifo.unread()
		);
		std::thread::sleep(Duration::from_millis(10));
	}
	std::thread::sleep(Duration::from_millis(300));
	abort.abort(AbortReason::User);
	first.join().expect("the cancelled run").output
}

/// A cancel that cuts a drain inside its line leaves the stream refused: a
/// program a later run starts with a descriptor of it reads neither the
/// rest of the line nor the line after. Its control, a short line read
/// whole, leaves the next line for that program.
#[test]
fn a_cancel_inside_a_drain_leaves_nothing_for_a_later_child() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let dir = tempfile::tempdir().expect("temp dir");
	let mut control = Fifo::new(dir.path(), "control");
	control
		.writer
		.write_all(b"short")
		.expect("write the short line");
	control.writer.write_all(AFTER).expect("write the rest");
	let read = run_bounded_held(
		&format!("read -r v < '{}'; echo \"READ=$? v=[$v]\"", control.path.display()),
		None,
		CancelToken::default(),
	);
	assert!(read.output.contains("READ=0 v=[short ; echo TAIL]"), "{}", read.output);
	let later = cat_later(&control.path);
	assert!(
		later.contains("echo NEXT") && later.contains("DONE"),
		"the control's later child did not read the pipe, so the row proves nothing: {later:?}"
	);

	let mut cut = Fifo::new(dir.path(), "cut");
	let first = cut_by_a_cancel(&mut cut);
	assert!(!first.contains("after"), "the cancel did not stop the run: {first:?}");
	cut.writer
		.write_all(AFTER)
		.expect("write the rest of the line");
	let later = cat_later(&cut.path);
	eprintln!("cut run: {first:?}; later child: {later:?}");
	assert!(
		!later.contains("TAIL") && !later.contains("NEXT"),
		"a child read the stream after a cancel cut its drain: {later:?}"
	);
	assert!(later.contains("DONE"), "the later run did not end: {later:?}");
}

/// What a second run prints when it starts `program` with the pipe of
/// `fifo` as its input (`exec 3<pipe; program <&3`). `refused`: while a
/// first run's drain waits on that pipe for the rest of a refused line (as
/// in [`cut_by_a_cancel`]); the rest of the line comes two seconds after
/// the second run starts, then the next line and the pipe's end. Else, the
/// control: after a short line read whole by a first run, which leaves the
/// next line in the pipe.
fn started_during_a_drain(mut fifo: Fifo, program: &str, refused: bool) -> String {
	let path = fifo.path.display().to_string();
	let first = if refused {
		let command = format!("exec 3<'{path}'; . /dev/fd/3; echo after");
		let first =
			std::thread::spawn(move || run_bounded_held(&command, None, CancelToken::default()));
		fill(&mut fifo.writer, PAST_LIMIT);
		// Every filler byte read: the limit has been met, and the drain waits.
		let deadline = Instant::now() + Duration::from_secs(60);
		while fifo.unread() > 0 {
			assert!(
				Instant::now() < deadline,
				"the shell stopped reading the filler: {} left",
				fifo.unread()
			);
			std::thread::sleep(Duration::from_millis(10));
		}
		std::thread::sleep(Duration::from_millis(300));
		Some(first)
	} else {
		fifo
			.writer
			.write_all(b"short")
			.expect("write the short line");
		fifo.writer.write_all(AFTER).expect("write the rest");
		let read = run_bounded_held(
			&format!("read -r v < '{path}'; echo \"READ=$? v=[$v]\""),
			None,
			CancelToken::default(),
		);
		assert!(read.output.contains("READ=0 v=[short ; echo TAIL]"), "{}", read.output);
		None
	};
	let command = format!("exec 3<'{path}'; {program} <&3; echo DONE");
	let second =
		std::thread::spawn(move || run_bounded_held(&command, None, CancelToken::default()));
	std::thread::sleep(Duration::from_secs(2));
	if refused {
		fifo
			.writer
			.write_all(AFTER)
			.expect("write the rest of the line");
	}
	drop(fifo);
	let second = second.join().expect("the second run").output;
	if let Some(first) = first {
		let first = first.join().expect("the draining run").output;
		eprintln!("draining run: {first:?}; second run: {second:?}");
	}
	second
}

/// [`started_during_a_drain`] with its control: `program` reads the next
/// line and nothing of the refused one. A program started while the drain
/// waits waits for the drain to end: started at once, it would read the
/// rest of the refused line.
fn assert_started_during_a_drain_reads_the_next_line(program: &str) {
	let dir = tempfile::tempdir().expect("temp dir");
	let control = started_during_a_drain(Fifo::new(dir.path(), "control"), program, false);
	assert!(
		control.contains("echo NEXT") && control.contains("DONE"),
		"the control's program did not read the pipe, so the row proves nothing: {control:?}"
	);
	let second = started_during_a_drain(Fifo::new(dir.path(), "drained"), program, true);
	assert!(
		!second.contains("TAIL"),
		"a program started during the drain read the rest of the refused line: {second:?}"
	);
	assert!(
		second.contains("echo NEXT") && second.contains("DONE"),
		"the program did not read the next line, or its run did not end: {second:?}"
	);
}

/// An external program (`/bin/cat`) that a run starts with a pipe while
/// another run's drain of a refused line waits on it reads from the next
/// line.
#[test]
fn a_program_started_during_a_drain_reads_from_the_next_line() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	assert_started_during_a_drain_reads_the_next_line("/bin/cat");
}

/// A command the engine runs in its own process (the `cat` extra) that a
/// run starts with a pipe while another run's drain of a refused line
/// waits on it reads from the next line.
#[test]
fn a_native_program_started_during_a_drain_reads_from_the_next_line() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let kind = run_bounded_held("type -t cat", None, CancelToken::default()).output;
	assert_eq!(kind, "builtin\n", "`cat` is no extra here, so the row proves nothing");
	assert_started_during_a_drain_reads_the_next_line("cat");
}

/// A program that a run starts to WRITE to the pipe while another run's
/// drain of a refused line waits on it does not wait for that drain: the
/// write end has the read end's inode, and the drain waits for what that
/// program writes. Waiting, it would wait for ever; its run's timeout
/// (10 s) ends it.
#[test]
fn a_writer_started_during_a_drain_of_its_pipe_goes_on() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let dir = tempfile::tempdir().expect("temp dir");
	let mut fifo = Fifo::new(dir.path(), "written");
	let path = fifo.path.display().to_string();
	let command = format!("exec 3<'{path}'; . /dev/fd/3; echo after");
	let first = std::thread::spawn(move || run_bounded_held(&command, None, CancelToken::default()));
	fill(&mut fifo.writer, PAST_LIMIT);
	// Every filler byte read: the limit has been met, and the drain waits.
	let deadline = Instant::now() + Duration::from_secs(60);
	while fifo.unread() > 0 {
		assert!(
			Instant::now() < deadline,
			"the shell stopped reading the filler: {} left",
			fifo.unread()
		);
		std::thread::sleep(Duration::from_millis(10));
	}
	std::thread::sleep(Duration::from_millis(300));
	let started = Instant::now();
	let wrote = run_bounded_held(
		&format!("exec 3>'{path}'; /bin/printf ' ; echo TAIL\\necho NEXT\\n' >&3; echo WROTE"),
		None,
		CancelToken::new(Some(10_000)),
	);
	let took = started.elapsed();
	// End the drain whatever the writer did.
	fifo.writer.write_all(b"\n").expect("end the line");
	drop(fifo);
	let first = first.join().expect("the draining run").output;
	eprintln!("draining run: {first:?}; writer's run ({took:?}): {:?}", wrote.output);
	assert!(
		wrote.output.contains("WROTE"),
		"a writer started during the drain of its own pipe waited for that drain ({took:?}): {:?}",
		wrote.output
	);
}
