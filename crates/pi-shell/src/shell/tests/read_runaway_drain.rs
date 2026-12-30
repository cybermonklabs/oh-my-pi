//! A drain of a refused line (`probe::drain`) that a cancel cuts inside the
//! line: the stream is refused for good, in every shell of the process, so a
//! program started later with a descriptor of it reads nothing of the rest
//! of that line. The stream is a named pipe here: two runs of the shell in
//! this test process open it by name, as two commands of one session would.
//!
//! A refusal keyed by a FIFO's inode must not outlive the FIFO: once it is
//! deleted, a new FIFO can take its inode number, and it must read whole.
//! The refusal pins the inode (`sys::pin_inode`), so no new file takes it
//! while the entry lives.

use std::{
	io::Write as _,
	os::{
		fd::AsRawFd as _,
		unix::fs::{MetadataExt as _, OpenOptionsExt as _},
	},
	path::{Path, PathBuf},
	time::{Duration, Instant},
};

use pi_builtins::held::INPUT_MAX;

use super::{read_runaway::run_bounded_held, *};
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

/// Refuse `fifo` by a cancel inside its drain: a run sources it, the filler
/// passes the limit and the drain waits for the rest of the line, which
/// never comes before the cancel. What the run printed.
fn cut_by_a_cancel(fifo: &mut Fifo) -> String {
	let mut token = CancelToken::default();
	let abort = token.emplace_abort_token();
	let command = format!(". '{}'; echo after", fifo.path.display());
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

/// Make FIFOs in `dir` (none deleted, so each takes a new inode) until one
/// takes inode `ino`, at most `bound` of them: that FIFO, and every one
/// made.
fn fifo_with_inode(dir: &Path, ino: u64, bound: usize) -> (Option<PathBuf>, Vec<PathBuf>) {
	let mut made = Vec::new();
	for i in 0..bound {
		let path = dir.join(format!("n{i}"));
		gate_fifo(&path);
		made.push(path.clone());
		if std::fs::metadata(&path).expect("stat the fifo").ino() == ino {
			return (Some(path), made);
		}
	}
	(None, made)
}

/// The most FIFOs made to find a deleted one's inode again.
const REUSE_BOUND: usize = 4096;

/// Rounds of the control, each with a new probe FIFO: a round can miss when
/// another process takes the freed inode first.
const CONTROL_ROUNDS: usize = 8;

/// A FIFO refused by a cut drain, then deleted: no new FIFO takes its inode
/// while the refusal lives, so no new FIFO reads as refused. The control
/// shows first that this directory hands a deleted FIFO's inode to a new one
/// within the bound. Its probe FIFOs are never refused, so the pin cannot
/// hide a reuse from it. A run whose control sees no reuse prints an
/// `UNKNOWN:` line and returns: such a run checks nothing, and the gate
/// reads a passing test's `UNKNOWN:` line as a self-skip, which fails its
/// unit unless `.github/sami-checks/known-failures.txt` names it (`skips: `;
/// it does for the gVisor rows, where no run has seen a reuse). The row runs
/// alone (`.config/nextest.toml`), so no other test of the run can take a
/// freed inode first. In platform checks run 52651819249 the control saw no
/// reuse in 4096 tries at the head, with other rows running beside it, and a
/// reuse after one FIFO in the plant leg.
#[test]
fn a_refused_fifo_s_inode_goes_to_no_new_fifo() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let dir = tempfile::tempdir().expect("temp dir");
	let mut round = 0;
	let reused = loop {
		round += 1;
		let probe = dir.path().join(format!("probe{round}"));
		gate_fifo(&probe);
		let ino = std::fs::metadata(&probe).expect("stat the probe").ino();
		std::fs::remove_file(&probe).expect("delete the probe");
		let (found, made) = fifo_with_inode(dir.path(), ino, REUSE_BOUND);
		for path in &made {
			std::fs::remove_file(path).expect("delete a control fifo");
		}
		if found.is_some() {
			break Some(made.len());
		}
		if round == CONTROL_ROUNDS {
			break None;
		}
	};
	let Some(after) = reused else {
		eprintln!(
			"UNKNOWN: in {CONTROL_ROUNDS} rounds of {REUSE_BOUND} tries no new FIFO took a deleted \
			 one's inode under {}: this run cannot show a reuse, so the row checks nothing",
			dir.path().display()
		);
		return;
	};
	eprintln!("control: a deleted FIFO's inode came back after {after} new FIFOs (round {round})");

	let mut cut = Fifo::new(dir.path(), "cut");
	let first = cut_by_a_cancel(&mut cut);
	assert!(!first.contains("after"), "the cancel did not stop the run: {first:?}");
	let ino = std::fs::metadata(&cut.path)
		.expect("stat the refused fifo")
		.ino();
	let path = cut.path.clone();
	drop(cut);
	std::fs::remove_file(&path).expect("delete the refused fifo");
	let (found, made) = fifo_with_inode(dir.path(), ino, REUSE_BOUND);
	eprintln!("refused inode {ino}: taken again: {}", found.is_some());
	// The FIFO that took the inode, or else the last one made: either must
	// read whole.
	let next = found
		.clone()
		.unwrap_or_else(|| made.last().expect("a fifo made").clone());
	let mut writer = std::fs::File::options()
		.read(true)
		.write(true)
		.open(&next)
		.expect("open the new fifo");
	writer
		.write_all(b"NEW_FIFO_LINE\n")
		.expect("write the new fifo");
	let read = run_bounded_held(
		&format!("read -r v < '{}'; echo \"READ=$? v=[$v]\"", next.display()),
		None,
		CancelToken::default(),
	);
	assert!(
		read.output.contains("READ=0 v=[NEW_FIFO_LINE]"),
		"a new FIFO (inode reused: {}) read as the refused one: {}",
		found.is_some(),
		read.output
	);
	assert!(found.is_none(), "a new FIFO took the refused one's inode while the refusal lives");
}
