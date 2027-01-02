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
	read_runaway_kit::SMALL_LIMIT,
	read_runaway_rest::{TOO_LONG, run_bounded_held},
	*,
};
use crate::cancel::AbortReason;

/// One byte past the limit of these rows' runs: [`SMALL_LIMIT`], which
/// `read_runaway_kit::alone!` gives the process it runs the row in.
const PAST_LIMIT: usize = SMALL_LIMIT + 1;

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

/// What `head -n 1` prints, a program that a new run starts with the pipe
/// `path` opened by name: the first line the pipe holds, as soon as it
/// holds one; nothing for a pipe the run refuses, which it gives the
/// program as the null device. `timeout 20` bounds only a pipe that never
/// holds a whole line. (A `timeout 3 cat`, which had to wait for the
/// timeout, was killed before it read when starting it took 3 s, as under
/// a load average of 250.)
fn first_line_later(path: &Path) -> String {
	run_bounded_held(
		&format!("/usr/bin/timeout 20 /usr/bin/head -n 1 < '{}'; echo DONE", path.display()),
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
	let later = first_line_later(&control.path);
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
	let later = first_line_later(&cut.path);
	assert!(
		!later.contains("TAIL") && !later.contains("NEXT"),
		"a child read the stream after a cancel cut its drain: {later:?} (the cut run: {first:?})"
	);
	assert!(later.contains("DONE"), "the later run did not end: {later:?}");
}

/// What a second run prints when it starts `program` with the pipe of
/// `fifo` as its input (`exec 3<pipe; program <&3`). `refused`: while a
/// first run's drain waits on that pipe for the rest of a refused line (as
/// in [`cut_by_a_cancel`]); the rest of the line comes two seconds after
/// the second run starts, then the next line and the pipe's end. Else, the
/// control: after a short line read whole by a first run, which leaves the
/// next line in the pipe. What the second run printed, and what the
/// draining run printed (empty for the control).
fn started_during_a_drain(mut fifo: Fifo, program: &str, refused: bool) -> (String, String) {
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
	let first =
		first.map_or_else(String::new, |first| first.join().expect("the draining run").output);
	(second, first)
}

/// [`started_during_a_drain`] with its control: `program` reads the next
/// line and nothing of the refused one. A program started while the drain
/// waits waits for the drain to end: started at once, it would read the
/// rest of the refused line.
fn assert_started_during_a_drain_reads_the_next_line(program: &str) {
	let dir = tempfile::tempdir().expect("temp dir");
	let (control, _) = started_during_a_drain(Fifo::new(dir.path(), "control"), program, false);
	assert!(
		control.contains("echo NEXT") && control.contains("DONE"),
		"the control's program did not read the pipe, so the row proves nothing: {control:?}"
	);
	let (second, first) = started_during_a_drain(Fifo::new(dir.path(), "drained"), program, true);
	assert!(
		!second.contains("TAIL"),
		"a program started during the drain read the rest of the refused line: {second:?} (the \
		 draining run: {first:?})"
	);
	assert!(
		second.contains("echo NEXT") && second.contains("DONE"),
		"the program did not read the next line, or its run did not end: {second:?} (the draining \
		 run: {first:?})"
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
/// program writes. The program writes the rest of the refused line and the
/// next line; the drain ends at that line's end, and the draining run then
/// reads the next line. Waiting, the program would write nothing until its
/// run's timeout (10 s) ended it, and the draining run would read no next
/// line.
#[test]
fn a_writer_started_during_a_drain_of_its_pipe_goes_on() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let dir = tempfile::tempdir().expect("temp dir");
	let mut fifo = Fifo::new(dir.path(), "written");
	let path = fifo.path.display().to_string();
	let command =
		format!("exec 3<'{path}'; . /dev/fd/3; echo after; read -r n <&3; echo \"NEXT=[$n]\"");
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
	let wrote = run_bounded_held(
		&format!("exec 3>'{path}'; /bin/printf ' ; echo TAIL\\necho NEXT\\n' >&3; echo WROTE"),
		None,
		CancelToken::new(Some(10_000)),
	);
	// End the drain whatever the writer did; this test's writer then
	// closes, so a read past it ends.
	fifo.writer.write_all(b"\n").expect("end the line");
	drop(fifo);
	let first = first.join().expect("the draining run").output;
	assert!(
		first.contains("after\nNEXT=[echo NEXT]\n"),
		"the draining run did not read the line the writer wrote after the refused one, so the \
		 writer did not write while the drain waited: draining run {first:?}, writer's run {:?}",
		wrote.output
	);
	assert!(
		wrote.output.contains("WROTE"),
		"the writer's run did not go on: {:?} (draining run {first:?})",
		wrote.output
	);
}

/// A read to the end of its input (`mapfile` with no count: no delimiter,
/// no count) of a stream that cannot be seeked takes 8 KiB a read, not a
/// byte: `mapfile a < /dev/zero` reaches the limit in about
/// `PAST_LIMIT / 8192` reads. A byte a read, it makes `PAST_LIMIT` reads; at
/// the default limit (256 MiB) that took 107.5 s
/// (`read_runaway_rest::mapfile_of_an_endless_fd_fails_at_the_limit` in run
/// 53040883317, before the kit's rows ran at its small limit). `syscr` in
/// `/proc/self/io` counts the reads of the whole process: the row runs
/// alone.
#[cfg(target_os = "linux")]
#[test]
fn a_read_to_the_end_of_a_stream_takes_8_kib_a_read() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let reads = || -> u64 {
		std::fs::read_to_string("/proc/self/io")
			.expect("procfs")
			.lines()
			.find_map(|line| line.strip_prefix("syscr:"))
			.and_then(|value| value.trim().parse().ok())
			.expect("procfs syscr")
	};
	let before = reads();
	let ran = run_bounded_held(
		"mapfile a < /dev/zero; echo \"status=$? n=${#a[@]}\"",
		None,
		CancelToken::default(),
	);
	let made = reads() - before;
	assert!(
		ran.output.contains(&format!("mapfile: {TOO_LONG}")),
		"precondition: the read did not reach the limit: {:?}",
		ran.output
	);
	assert!(ran.output.ends_with("status=1 n=0\n"), "{:?}", ran.output);
	let most = u64::try_from(PAST_LIMIT / 64).expect("a count");
	assert!(
		made < most,
		"the read to the end made {made} reads for {PAST_LIMIT} bytes, {most} or more: it reads a \
		 byte a read"
	);
}

/// `mapfile` with no count reads to the end of its input and, past the
/// limit, drops the rest of the line the limit cut, up to its delimiter
/// (`OnLimit::DrainTo`). A line of exactly [`SMALL_LIMIT`] bytes whose
/// newline is the byte past the limit ended in what the read took: nothing
/// is dropped, and the next reader gets the next line. Failure caught: the
/// end of that line checked against the read's own delimiter, of which
/// `mapfile` without a count has none, so a drain started after the newline
/// and dropped the next line too (`next=[LAST]`). Its control, a line the
/// limit cuts inside, loses its own rest, and the next reader gets the next
/// line.
#[test]
fn mapfile_refused_at_its_line_end_keeps_the_next_line() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let dir = tempfile::tempdir().expect("temp dir");
	// [`SMALL_LIMIT`] bytes of `x`, then `tail`.
	let write = |name: &str, tail: &[u8]| {
		let mut file = std::fs::File::create(dir.path().join(name)).expect("create the input");
		fill(&mut file, SMALL_LIMIT);
		file.write_all(tail).expect("write the tail");
	};
	write("inside", b"x ; rest\nNEXT\nLAST\n");
	write("at-end", b"\nNEXT\nLAST\n");
	for name in ["inside", "at-end"] {
		let ran = run_bounded_held(
			&format!(
				"{{ mapfile a; echo \"status=$? n=${{#a[@]}}\"; read -r n; echo \"next=[$n]\"; }} < \
				 {name}"
			),
			Some(dir.path()),
			CancelToken::default(),
		);
		assert!(
			ran.output.contains(&format!("mapfile: {TOO_LONG}"))
				&& ran.output.contains("status=1 n=0"),
			"{name}: precondition: the read did not pass the limit: {:?}",
			ran.output
		);
		assert!(
			ran.output.contains("next=[NEXT]"),
			"{name}: the reader after the refused mapfile did not get the next line: {:?}",
			ran.output
		);
	}
}

/// The zsh script of [`a_restored_timed_zsh_drain_ends_at_a_deadline`]: a
/// coprocess writes one line past [`SMALL_LIMIT`] with no `Z` in it, says
/// `WROTE` on stderr, and keeps its end open while it waits for the line
/// the shell sends after its read; the shell reads the coprocess up to `Z`
/// with `read -t5`, which times only its first part.
const TIMED_ZSH_DRAIN: &str = "x=x; repeat 22 x=$x$x
coproc { print -rn -- \"$x tail\"; print -u2 WROTE; read y }
read -r -t5 -dZ -p v
print -u2 \"read=$?\"
print -p end
wait
print -u2 DONE
";

/// The bash script of
/// [`a_restored_timed_bash_read_of_a_pipe_ends_at_its_deadline`]: a coprocess
/// says `WROTE` on stderr and waits for the line the shell sends after its
/// read, writing nothing, so only the deadline of the shell's `read -t5` of the
/// coprocess (an in-memory pipe) ends the read.
const TIMED_BASH_READ: &str = "coproc W { echo WROTE >&2; read y; }
read -t5 -u \"${W[0]}\" v
echo \"read=$?\" >&2
echo end >&\"${W[1]}\"
wait
echo DONE >&2
";

/// The zsh form of [`TIMED_BASH_READ`], for
/// [`a_restored_timed_zsh_read_of_a_pipe_ends_at_its_deadline`]: zsh's
/// `read -t5` times the wait for the first byte.
const TIMED_ZSH_READ: &str = "coproc { print -u2 WROTE; read y }
read -t5 -p v
print -u2 \"read=$?\"
print -p end
wait
print -u2 DONE
";

/// Run `script` in `mode` on a fake host whose engine keeps at most
/// [`SMALL_LIMIT`] bytes in one read, the fake clock jumping to the next
/// timer whenever every process waits. With `restore`, the first time every
/// process waits after the coprocess said `WROTE` (the shell's read waits on
/// the coprocess), the shell is imaged and restored from that image. Its
/// stderr, `None` when every process waited with no timer due and nothing
/// woke the shell; and whether it was restored.
fn run_restored(mode: crate::bash::ModeId, script: &str, restore: bool) -> (Option<String>, bool) {
	use std::task::{Context, Waker};

	use crate::{
		bash::{Budget, EngineConfig, ModeId, Script, ShellInit},
		testkit::{
			FakeHost, Rig,
			fault::skeleton_init,
			run::{Stop, advance_or_blocked},
		},
	};
	let argv0 = if mode == ModeId::Zsh { "zsh" } else { "bash" };
	let init = ShellInit { mode, argv0: argv0.into(), ..skeleton_init(&[]) };
	let cfg = EngineConfig { input_limit: SMALL_LIMIT, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new(), init, cfg);
	let id = rig
		.shell()
		.submit(Script::command(script.as_bytes().to_vec()));
	let mut restored = false;
	loop {
		let (shell, host, store) = rig.parts();
		match advance_or_blocked(shell, host, store, id, Budget::default()) {
			Stop::Done(_) => break,
			Stop::Yield => {},
			Stop::Paused => shell.control().resume(),
			Stop::Blocked => {
				let wrote = String::from_utf8_lossy(&host.stderr.bytes()).contains("WROTE");
				if restore && !restored && wrote {
					rig.snapshot();
					restored = true;
					continue;
				}
				let woken = shell
					.control()
					.poll_runnable(&mut Context::from_waker(Waker::noop()))
					.is_ready();
				if !host.fire_next_timer() && !woken {
					return (None, restored);
				}
			},
		}
	}
	(Some(String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned()), restored)
}

/// [`TIMED_ZSH_DRAIN`] run by [`run_restored`].
fn timed_zsh_drain(restore: bool) -> (Option<String>, bool) {
	run_restored(crate::bash::ModeId::Zsh, TIMED_ZSH_DRAIN, restore)
}

/// A drain restored from an image still ends at a deadline. zsh's `read -t`
/// times only its first part, the wait for the first byte; the drain of a
/// line a later part refused ends at the deadline that first part set,
/// which the op keeps beside it (`Live`), out of every image. The writer
/// here keeps its end open and waits, so only the deadline ends the drain.
/// Failure caught: imaged and restored while its drain waited, the read had
/// no deadline left, and every process waited for ever with no timer due.
/// Its control, the same run not restored, ends at the read's deadline.
#[test]
fn a_restored_timed_zsh_drain_ends_at_a_deadline() {
	super::read_runaway_kit::alone!();
	let (control, _) = timed_zsh_drain(false);
	assert!(
		control.as_deref().is_some_and(|err| err.contains(TOO_LONG)
			&& err.contains("read=1")
			&& err.contains("DONE")),
		"the control, not restored, did not end its drain at the read's deadline, so the row proves \
		 nothing: {control:?}"
	);
	let (err, restored) = timed_zsh_drain(true);
	assert!(restored, "precondition: the run was not restored while its drain waited: {err:?}");
	assert!(
		err.is_some(),
		"restored while its drain waited, the run waited with no timer due: the restored drain of \
		 `read -t5` has no deadline"
	);
	assert!(
		err.as_deref().is_some_and(|err| err.contains(TOO_LONG)
			&& err.contains("read=1")
			&& err.contains("DONE")),
		"the restored run did not report the refusal and go on: {err:?}"
	);
}

/// A timed read restored from an image still ends at its deadline: the
/// deadline (`Live`) is out of every image, and the restored read starts it
/// again when it retries. Here bash's `read -t5` waits on a coprocess (an
/// in-memory pipe) that writes nothing. Failure caught: a wait on an
/// in-memory pipe kept its wake mark through the restore, so the read never
/// retried, had no deadline, and every process waited for ever with no
/// timer due. Its control, the same run not restored, ends at the deadline
/// with status 142.
#[test]
fn a_restored_timed_bash_read_of_a_pipe_ends_at_its_deadline() {
	super::read_runaway_kit::alone!();
	let mode = crate::bash::ModeId::Bash;
	let (control, _) = run_restored(mode, TIMED_BASH_READ, false);
	assert!(
		control
			.as_deref()
			.is_some_and(|err| err.contains("read=142") && err.contains("DONE")),
		"the control, not restored, did not end its read at the deadline, so the row proves \
		 nothing: {control:?}"
	);
	let (err, restored) = run_restored(mode, TIMED_BASH_READ, true);
	assert!(restored, "precondition: the run was not restored while its read waited: {err:?}");
	assert!(
		err.is_some(),
		"restored while its read waited, the run waited with no timer due: the restored `read -t5` \
		 has no deadline"
	);
	assert!(
		err.as_deref()
			.is_some_and(|err| err.contains("read=142") && err.contains("DONE")),
		"the restored run did not end its read at the deadline and go on: {err:?}"
	);
}

/// [`a_restored_timed_bash_read_of_a_pipe_ends_at_its_deadline`] for zsh,
/// whose `read -t5` times the wait for the first byte (status 1 when it
/// passes). Failure caught: the same lost deadline, for zsh's first part.
#[test]
fn a_restored_timed_zsh_read_of_a_pipe_ends_at_its_deadline() {
	super::read_runaway_kit::alone!();
	let mode = crate::bash::ModeId::Zsh;
	let (control, _) = run_restored(mode, TIMED_ZSH_READ, false);
	assert!(
		control
			.as_deref()
			.is_some_and(|err| err.contains("read=1\n") && err.contains("DONE")),
		"the control, not restored, did not end its read at the deadline, so the row proves \
		 nothing: {control:?}"
	);
	let (err, restored) = run_restored(mode, TIMED_ZSH_READ, true);
	assert!(restored, "precondition: the run was not restored while its read waited: {err:?}");
	assert!(
		err.is_some(),
		"restored while its read waited, the run waited with no timer due: the restored `read -t5` \
		 has no deadline"
	);
	assert!(
		err.as_deref()
			.is_some_and(|err| err.contains("read=1\n") && err.contains("DONE")),
		"the restored run did not end its read at the deadline and go on: {err:?}"
	);
}

/// The bash script of the sibling rows below: a background `reader` of a
/// process substitution (`read -r v`, or `. /dev/stdin`) refuses a line
/// past [`SMALL_LIMIT`] and drains it while the writer waits in `hold`, with
/// nothing more written; the shell waits in `hold` too, then starts `grab`
/// with the same pipe as its input. Past `hold`, the writer ends the
/// refused line and writes the next one.
fn sibling_ahead_script(reader: &str) -> String {
	format!(
		"x=x; for i in {{1..22}}; do x=$x$x; done
exec 3< <(printf '%sy' \"$x\"; echo WROTE >&2; hold; printf ' TAIL\\nNEXT\\n')
{{ {reader}; echo \"read=$?\" >&2; }} <&3 &
hold
PATH=/bin grab <&3
echo \"grab=$?\" >&2
wait
echo DONE >&2
"
	)
}

/// A native task that ends once `go` is set, parked until then. It is kept
/// in an image, so a restored one ends as soon as it is polled.
struct Held {
	go:     std::sync::Arc<std::sync::atomic::AtomicBool>,
	wakers: std::sync::Arc<std::sync::Mutex<Vec<std::task::Waker>>>,
}

impl crate::bash::Task for Held {
	fn poll(&mut self, cx: &mut std::task::Context<'_>) -> std::task::Poll<i32> {
		if self.go.load(std::sync::atomic::Ordering::Acquire) {
			return std::task::Poll::Ready(0);
		}
		self
			.wakers
			.lock()
			.expect("the waker list")
			.push(cx.waker().clone());
		std::task::Poll::Pending
	}

	fn signal(&mut self, _sig: crate::bash::Signal) {}

	fn checkpoint(&mut self) -> Option<Vec<u8>> {
		Some(Vec::new())
	}
}

/// An external that has exited with status 0 by the time it exists.
struct Exited;

impl crate::bash::ExtProc for Exited {
	fn pid(&self) -> u32 {
		78
	}

	fn poll_wait(
		&mut self,
		_cx: &mut std::task::Context<'_>,
	) -> std::task::Poll<crate::bash::ExitStatus> {
		std::task::Poll::Ready(crate::bash::ExitStatus::Exited(0))
	}

	fn signal(&mut self, _sig: crate::bash::Signal) -> std::io::Result<()> {
		Ok(())
	}

	fn stop(&mut self) -> std::io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> std::io::Result<()> {
		Ok(())
	}
}

/// Run [`sibling_ahead_script`] of `reader` on a fake host whose engine
/// keeps at most [`SMALL_LIMIT`] bytes in one read. The first time every
/// process waits after the writer said `WROTE` (the drain waits on the
/// pipe, the shell and the writer in `hold`), `hold` may end: with
/// `restore` the shell is imaged and restored from that image, and every
/// process retries, in the image's order, the shell first; without, the
/// tasks are woken. What `grab` found in its input when it started (read to
/// its end, or until it would wait), one entry per start; the shell's
/// stderr, `None` when every process waited with nothing to wake them; and
/// whether it was restored.
fn sibling_ahead(restore: bool, reader: &str) -> (Vec<Vec<u8>>, Option<String>, bool) {
	use std::{
		sync::{Arc, Mutex, atomic::AtomicBool},
		task::{Context, Poll, Waker},
	};

	use crate::{
		bash::{Budget, EngineConfig, ModeId, Script, ShellInit, SpawnSpec, StdioSpec},
		testkit::{
			FakeHost, MemFs, NativeFn, RestoreFn, Rig,
			fault::skeleton_init,
			run::{Stop, advance_or_blocked},
		},
	};
	let go = Arc::new(AtomicBool::new(false));
	let wakers: Arc<Mutex<Vec<Waker>>> = Arc::default();
	let grabbed: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
	let fs = MemFs::new();
	fs.add_file("/bin/grab", b"", 0o755);
	let seen = Arc::clone(&grabbed);
	let mut host = FakeHost::new()
		.with_fs(fs)
		.with_spawner(Box::new(move |spec: SpawnSpec<'_>| {
			let mut got = Vec::new();
			if let StdioSpec::Pipe(input) = &spec.stdio[0] {
				let mut cx = Context::from_waker(Waker::noop());
				let mut buf = [0u8; 256];
				while let Poll::Ready(Ok(n @ 1..)) = input.poll_read(&mut cx, &mut buf) {
					got.extend_from_slice(&buf[..n]);
				}
			} else {
				got.extend_from_slice(b"(no pipe)");
			}
			seen.lock().expect("the grab log").push(got);
			Ok(Box::new(Exited) as Box<dyn crate::bash::ExtProc>)
		}));
	let (make_go, make_wakers) = (Arc::clone(&go), Arc::clone(&wakers));
	let make: NativeFn = Arc::new(move |_: &[bstr::BString]| {
		Box::new(Held { go: Arc::clone(&make_go), wakers: Arc::clone(&make_wakers) })
			as Box<dyn crate::bash::Task>
	});
	let (back_go, back_wakers) = (Arc::clone(&go), Arc::clone(&wakers));
	let back: RestoreFn = Arc::new(move |_: &[u8]| {
		Ok(Box::new(Held { go: Arc::clone(&back_go), wakers: Arc::clone(&back_wakers) })
			as Box<dyn crate::bash::Task>)
	});
	host.native("hold", make, Some(back));
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
	let cfg = EngineConfig { input_limit: SMALL_LIMIT, ..EngineConfig::default() };
	let mut rig = Rig::with_config(host, init, cfg);
	let id = rig
		.shell()
		.submit(Script::command(sibling_ahead_script(reader).into_bytes()));
	let mut restored = false;
	loop {
		let (shell, host, store) = rig.parts();
		match advance_or_blocked(shell, host, store, id, Budget::default()) {
			Stop::Done(_) => break,
			Stop::Yield => {},
			Stop::Paused => shell.control().resume(),
			Stop::Blocked => {
				let wrote = String::from_utf8_lossy(&host.stderr.bytes()).contains("WROTE");
				if wrote && !go.load(std::sync::atomic::Ordering::Acquire) {
					go.store(true, std::sync::atomic::Ordering::Release);
					if restore {
						rig.snapshot();
						restored = true;
					} else {
						for waker in wakers.lock().expect("the waker list").drain(..) {
							waker.wake();
						}
					}
					continue;
				}
				let woken = shell
					.control()
					.poll_runnable(&mut Context::from_waker(Waker::noop()))
					.is_ready();
				if !host.fire_next_timer() && !woken {
					let grabbed = grabbed.lock().expect("the grab log").clone();
					return (grabbed, None, restored);
				}
			},
		}
	}
	let err = String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned();
	let grabbed = grabbed.lock().expect("the grab log").clone();
	(grabbed, Some(err), restored)
}

/// The sibling rows: run `reader` as the background reader of
/// [`sibling_ahead`], not restored (the control, which must start `grab` on
/// the next line) and restored; `grab`, started by the restored shell
/// ahead of the restored drain, must find the next line too.
fn sibling_waits(reader: &str) {
	let shown = |grabbed: &[Vec<u8>]| {
		grabbed
			.iter()
			.map(|g| String::from_utf8_lossy(g).into_owned())
			.collect::<Vec<_>>()
	};
	let (control, err, _) = sibling_ahead(false, reader);
	assert!(
		control == [b"NEXT\n".to_vec()]
			&& err.as_deref().is_some_and(|err| err.contains(TOO_LONG)
				&& err.contains("read=1")
				&& err.contains("grab=0")
				&& err.contains("DONE")),
		"the control, not restored, did not start `grab` on the next line, so the row proves \
		 nothing: grab found {:?}, stderr {err:?}",
		shown(&control)
	);
	let (grabbed, err, restored) = sibling_ahead(true, reader);
	assert!(restored, "precondition: the run was not restored while its drain waited: {err:?}");
	assert!(
		grabbed == [b"NEXT\n".to_vec()],
		"`grab`, started by the restored shell ahead of the restored drain of `{reader}`, did not \
		 wait for the drain: it found {:?} (stderr {err:?})",
		shown(&grabbed)
	);
	assert!(
		err.as_deref().is_some_and(|err| err.contains(TOO_LONG)
			&& err.contains("read=1")
			&& err.contains("DONE")),
		"the restored run did not report the refusal and go on: {err:?}"
	);
}

/// A drain restored from an image takes its hold on the stream again when
/// the restored shell first steps, before any process runs: a process the
/// restored shell starts with that stream, in a sibling the image's order
/// runs first, waits for the drain and reads from the next line. Here the
/// shell, restored past `hold`, runs before the background `read` whose
/// drain waits on the pipe, and starts `grab` on the pipe at once. Failure
/// caught: the hold was taken only at the drain's first read after the
/// restore, so `grab` started before it, with the rest of the refused line
/// still to come (it found an empty pipe, where it would have read the
/// refused tail). Its control, the same run not restored, starts `grab`
/// once the drain ended: `grab` finds the next line.
#[test]
fn a_sibling_run_first_after_a_restore_waits_for_the_restored_drain() {
	super::read_runaway_kit::alone!();
	sibling_waits("read -r v");
}

/// [`a_sibling_run_first_after_a_restore_waits_for_the_restored_drain`]
/// for the drain of a whole read of a descriptor (`. /dev/stdin`), which
/// the restore finds by the path the read names, not by an input probe's
/// fd. Failure caught: the restore took the hold again only for an input
/// probe's drain, so this one's was taken at its first read after the
/// restore, and `grab` started before it, on the rest of the refused line
/// (it found ` TAIL` and the next line).
#[test]
fn a_sibling_run_first_after_a_restore_waits_for_a_restored_dot_drain() {
	super::read_runaway_kit::alone!();
	sibling_waits(". /dev/stdin");
}

/// The most one read keeps in the restore rows below, which run the shell
/// on a fake host in this process: the filler that passes it is quick to
/// write and to read.
const RESTORE_LIMIT: usize = 1 << 16;

/// The refusal of a line past [`RESTORE_LIMIT`].
const RESTORE_TOO_LONG: &str = "input exceeds 65536 bytes, the most a read keeps";

/// The filler of the restore rows' refused line: one byte past
/// [`RESTORE_LIMIT`].
const RESTORE_PAST: usize = RESTORE_LIMIT + 1;

/// What follows that filler: the rest of the refused line (` TAIL`) and the
/// next line.
const TAIL: &[u8] = b" TAIL\nNEXT\n";

/// The bash script of the restore rows: a `read` of the shell's standard
/// input refuses a line past [`RESTORE_LIMIT`], and a second `read` reads
/// on. It prints `next=1[]` for end of input, `next=0[NEXT]` for the next
/// line and `next=0[TAIL]` for the rest of the refused line.
const ACROSS: &str = "read -r v; echo \"read=$?\" >&2; read -r w; echo \"next=$?[$w]\" >&2\n";

/// [`ACROSS`] that starts `grab`, a program that reads nothing and exits
/// 0, with the standard input between the two reads.
const ACROSS_GRAB: &str = "read -r v; echo \"read=$?\" >&2; PATH=/bin grab; echo \"grab=$?\" >&2; \
                           read -r w; echo \"next=$?[$w]\" >&2\n";

/// [`ACROSS`] whose first `read` takes a backslash as an escape: one that
/// ends the input read so far continues the refused line past the next
/// line end.
const ACROSS_ESCAPED: &str = "read v; echo \"read=$?\" >&2; read -r w; echo \"next=$?[$w]\" >&2\n";

/// The bash script of the new standard input row: `. /dev/fd/7` of a
/// duplicate of the standard input refuses a line past [`RESTORE_LIMIT`],
/// and a `read` of fd 7 takes the next line.
const ACROSS_DOT: &str =
	"exec 7<&0; . /dev/fd/7; echo \"dot=$?\" >&2; read -r v <&7; echo \"v=$?[$v]\" >&2\n";

/// What a restore row gives the restored shell as a new stream.
const NEW_STDIN: &[u8] = b"FIRST\nSECOND\n";

/// How long a restore row's run may wait, with no new output and nothing to
/// wake it, before it counts as stalled.
const QUIET: Duration = Duration::from_secs(3);

/// What a restore row's shell reads as its standard input.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Stream {
	/// An anonymous pipe.
	Pipe,
	/// A named pipe.
	Fifo,
	/// A regular file that holds the filler and [`TAIL`]: a read past the
	/// filler waits until the test opens the file's [`Gate`].
	Regular,
	/// A terminal: an anonymous pipe that the shell sees as one ([`Posed`]).
	Tty,
}

/// Holds back what a regular file holds past `at` while it is closed: a
/// read there waits, as a read of an empty pipe does, and is woken when the
/// gate opens.
struct Gate {
	at:    u64,
	open:  std::sync::atomic::AtomicBool,
	/// A read waited at the gate.
	hit:   std::sync::atomic::AtomicBool,
	waker: std::sync::Mutex<Option<std::task::Waker>>,
}

impl Gate {
	fn new(at: usize) -> Self {
		Self {
			at:    u64::try_from(at).expect("an offset"),
			open:  std::sync::atomic::AtomicBool::new(false),
			hit:   std::sync::atomic::AtomicBool::new(false),
			waker: std::sync::Mutex::new(None),
		}
	}

	fn open(&self) {
		self.open.store(true, std::sync::atomic::Ordering::Release);
		let waker = self.waker.lock().expect("the gate's waker").take();
		if let Some(waker) = waker {
			waker.wake();
		}
	}

	/// How far a read from offset `at` may go now; `None` once the gate is
	/// open.
	fn room(&self, at: u64) -> Option<u64> {
		(!self.open.load(std::sync::atomic::Ordering::Acquire)).then_some(self.at.saturating_sub(at))
	}
}

/// A host file as a restore row's shell sees it: `inner`, whose reads wait
/// at `gate`, and with `tty` the kind of a terminal.
struct Posed {
	inner: Box<dyn crate::bash::fs::File>,
	gate:  Option<std::sync::Arc<Gate>>,
	tty:   bool,
}

impl crate::bash::fs::File for Posed {
	fn poll_read(
		&mut self,
		cx: &mut std::task::Context<'_>,
		buf: &mut [u8],
	) -> std::task::Poll<std::io::Result<usize>> {
		let mut len = buf.len();
		if let Some(gate) = &self.gate
			&& len > 0
		{
			let at = match self.inner.seek(std::io::SeekFrom::Current(0)) {
				Ok(at) => at,
				Err(err) => return std::task::Poll::Ready(Err(err)),
			};
			match gate.room(at) {
				Some(0) => {
					*gate.waker.lock().expect("the gate's waker") = Some(cx.waker().clone());
					gate.hit.store(true, std::sync::atomic::Ordering::Release);
					// The gate may have opened since the check.
					if gate.room(at).is_some() {
						return std::task::Poll::Pending;
					}
				},
				Some(room) => len = len.min(usize::try_from(room).unwrap_or(len)),
				None => {},
			}
		}
		self.inner.poll_read(cx, &mut buf[..len])
	}

	fn read_ready(&mut self) -> bool {
		let held = match &self.gate {
			Some(gate) => self
				.inner
				.seek(std::io::SeekFrom::Current(0))
				.is_ok_and(|at| gate.room(at) == Some(0)),
			None => false,
		};
		!held && self.inner.read_ready()
	}

	fn poll_write(
		&mut self,
		cx: &mut std::task::Context<'_>,
		buf: &[u8],
	) -> std::task::Poll<std::io::Result<usize>> {
		self.inner.poll_write(cx, buf)
	}

	fn poll_flush(
		&mut self,
		cx: &mut std::task::Context<'_>,
	) -> std::task::Poll<std::io::Result<()>> {
		self.inner.poll_flush(cx)
	}

	fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
		self.inner.seek(pos)
	}

	fn kind(&self) -> crate::bash::fs::FileKind {
		if self.tty {
			crate::bash::fs::FileKind::Tty
		} else {
			self.inner.kind()
		}
	}

	fn os_handle(&self) -> Option<crate::bash::OsHandle> {
		self.inner.os_handle()
	}

	fn stat(&self) -> std::io::Result<crate::bash::fs::Stat> {
		self.inner.stat()
	}

	fn dup(&self) -> std::io::Result<Box<dyn crate::bash::fs::File>> {
		Ok(Box::new(Self { inner: self.inner.dup()?, gate: self.gate.clone(), tty: self.tty }))
	}
}

/// What the fake host of a restore row gives the shell as its standard
/// input each time it asks (a restore asks again): a new descriptor of
/// `file`, posed as `gate` and `tty` say ([`Posed`]).
#[derive(Default)]
struct Given {
	file: Option<std::fs::File>,
	gate: Option<std::sync::Arc<Gate>>,
	tty:  bool,
}

/// The fake host's standard input for [`Given`].
fn given_stdin(
	given: std::sync::Arc<std::sync::Mutex<Given>>,
) -> impl Fn() -> Option<Box<dyn crate::bash::fs::File>> + Send + Sync + 'static {
	move || {
		let given = given.lock().ok()?;
		let file = crate::sys::StdFile::new(given.file.as_ref()?.try_clone().ok()?);
		if given.gate.is_none() && !given.tty {
			return Some(Box::new(file) as Box<dyn crate::bash::fs::File>);
		}
		Some(Box::new(Posed { inner: Box::new(file), gate: given.gate.clone(), tty: given.tty })
			as Box<dyn crate::bash::fs::File>)
	}
}

/// An anonymous pipe: its read end, non-blocking, and its write end.
fn anonymous_pipe() -> (std::fs::File, std::fs::File) {
	let (reader, writer) = std::io::pipe().expect("a pipe");
	let reader = std::fs::File::from(std::os::fd::OwnedFd::from(reader));
	let fd = reader.as_raw_fd();
	// SAFETY: F_GETFL and F_SETFL take no pointers; the descriptor is open.
	let rc =
		unsafe { libc::fcntl(fd, libc::F_SETFL, libc::fcntl(fd, libc::F_GETFL) | libc::O_NONBLOCK) };
	assert_eq!(rc, 0, "O_NONBLOCK: {}", std::io::Error::last_os_error());
	(reader, std::fs::File::from(std::os::fd::OwnedFd::from(writer)))
}

/// The named pipe `path` opened to read, non-blocking.
fn open_to_read(path: &Path) -> std::fs::File {
	std::fs::File::options()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(path)
		.expect("open the named pipe to read")
}

/// The stream of a restore row, with the test's own ends of it.
struct Input {
	stream: Stream,
	given:  std::sync::Arc<std::sync::Mutex<Given>>,
	/// The path of a named pipe or of a regular file.
	path:   PathBuf,
	/// The end the test writes: of a pipe, a named pipe or a terminal.
	writer: Option<std::fs::File>,
	/// Descriptors the test holds only to keep them open: a named pipe's
	/// reader, so that the writer writes while no shell reads, and the write
	/// end of another terminal the shell was given.
	held:   Vec<std::fs::File>,
	gate:   Option<std::sync::Arc<Gate>>,
	filler: Option<std::thread::JoinHandle<()>>,
}

impl Input {
	/// A stream of kind `stream` in `dir`, whose filler passes
	/// [`RESTORE_LIMIT`].
	fn new(stream: Stream, dir: &Path) -> Self {
		let mut input = Self {
			stream,
			given: std::sync::Arc::default(),
			path: dir.join("stdin"),
			writer: None,
			held: Vec::new(),
			gate: None,
			filler: None,
		};
		let mut given = Given::default();
		match stream {
			Stream::Pipe | Stream::Tty => {
				let (reader, writer) = anonymous_pipe();
				given.file = Some(reader);
				given.tty = stream == Stream::Tty;
				input.writer = Some(writer);
			},
			Stream::Fifo => {
				let Fifo { path, _keep: keep, writer } = Fifo::new(dir, "stdin");
				given.file = Some(open_to_read(&path));
				input.held.push(keep);
				input.writer = Some(writer);
			},
			Stream::Regular => {
				let mut bytes = vec![b'x'; RESTORE_PAST];
				bytes.extend_from_slice(TAIL);
				std::fs::write(&input.path, bytes).expect("write the file");
				given.file = Some(std::fs::File::open(&input.path).expect("open the file"));
				let gate = std::sync::Arc::new(Gate::new(RESTORE_PAST));
				given.gate = Some(std::sync::Arc::clone(&gate));
				input.gate = Some(gate);
			},
		}
		if let Some(writer) = &input.writer {
			let mut writer = writer.try_clone().expect("a second writer");
			input.filler = Some(std::thread::spawn(move || fill(&mut writer, RESTORE_PAST)));
		}
		*input.given.lock().expect("the given input") = given;
		input
	}

	/// Every byte of the filler read: the drain waits on the stream.
	fn drained(&self) -> bool {
		match &self.gate {
			Some(gate) => gate.hit.load(std::sync::atomic::Ordering::Acquire),
			None => {
				self
					.filler
					.as_ref()
					.is_some_and(std::thread::JoinHandle::is_finished)
					&& self.unread() == 0
			},
		}
	}

	/// The bytes a pipe holds unread.
	fn unread(&self) -> usize {
		let Some(writer) = &self.writer else {
			return 0;
		};
		let mut n: libc::c_int = 0;
		// SAFETY: FIONREAD writes one int through the pointer, which lives
		// for the call; the descriptor is open.
		let rc = unsafe { libc::ioctl(writer.as_raw_fd(), libc::FIONREAD, &raw mut n) };
		assert_eq!(rc, 0, "FIONREAD: {}", std::io::Error::last_os_error());
		usize::try_from(n).expect("a byte count")
	}

	/// Let `bytes` come after the filler: written to a pipe; a regular
	/// file, which holds [`TAIL`] already, opens its gate.
	fn tail(&mut self, bytes: &[u8]) {
		if let Some(gate) = &self.gate {
			gate.open();
		} else if let Some(writer) = &mut self.writer {
			writer.write_all(bytes).expect("write to the pipe");
		}
	}

	/// A regular file opens its gate.
	fn open_gate(&self) {
		if let Some(gate) = &self.gate {
			gate.open();
		}
	}

	/// The position of the open of the regular file that the shell is given,
	/// which every descriptor of it shares.
	fn position(&self) -> Option<u64> {
		use std::io::Seek as _;
		if self.stream != Stream::Regular {
			return None;
		}
		let given = self.given.lock().expect("the given input");
		let mut file = given.file.as_ref()?;
		Some(file.stream_position().expect("the file's position"))
	}

	/// Give the shell a regular file that holds `bytes`.
	fn give_file(&self, bytes: &[u8]) {
		let path = self.path.with_file_name("new-stdin");
		std::fs::write(&path, bytes).expect("write the new standard input");
		let file = std::fs::File::open(&path).expect("open the new standard input");
		*self.given.lock().expect("the given input") = Given { file: Some(file), ..Given::default() };
	}

	/// Give the shell another open of the regular file, at its start.
	fn give_another_open(&self) {
		let file = std::fs::File::open(&self.path).expect("open the file again");
		self.given.lock().expect("the given input").file = Some(file);
	}

	/// Give the shell another terminal, which holds `bytes`.
	fn give_another_terminal(&mut self, bytes: &[u8]) {
		let (reader, mut writer) = anonymous_pipe();
		writer
			.write_all(bytes)
			.expect("write to the other terminal");
		self.held.push(writer);
		*self.given.lock().expect("the given input") =
			Given { file: Some(reader), gate: None, tty: true };
	}

	/// Close the test's descriptors of the named pipe and the one it gives
	/// the shell, open the pipe again by name and write `bytes` to it.
	fn reopen(&mut self, bytes: &[u8]) {
		if let Some(filler) = self.filler.take() {
			filler.join().expect("the filler");
		}
		self.writer = None;
		self.held.clear();
		self.given.lock().expect("the given input").file = None;
		self.held.push(open_to_read(&self.path));
		let mut writer = std::fs::File::options()
			.write(true)
			.open(&self.path)
			.expect("open the named pipe to write");
		writer.write_all(bytes).expect("write to the named pipe");
		self.writer = Some(writer);
		self.given.lock().expect("the given input").file = Some(open_to_read(&self.path));
	}
}

/// How a restore row takes its image once the drain waits on the stream,
/// all of the filler read.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Across {
	/// No image: the control.
	NotImaged,
	/// The shell is imaged and left as `execve` leaves a process image: not
	/// dropped and never stepped again ([`Rig::restore_from`]). A shell is
	/// restored from the image in this process, with the same stream.
	Gone,
	/// The shell is imaged, dropped and restored ([`Rig::snapshot`]).
	Dropped,
	/// The shell is imaged and kept, suspended, beside the shell restored
	/// from the image ([`Rig::snapshot_kept`]); it never steps again, and it
	/// is dropped at the end.
	Kept,
	/// [`Across::Kept`], and the kept shell runs on: once the restored shell
	/// waits or is done, the kept shell steps until it waits, the rest of
	/// the line and the next line come, and it steps until it is done.
	KeptRunsOn,
	/// The shell is imaged and dropped; the first restore fails after it
	/// applied the image, and a second restore from the same store runs
	/// ([`Rig::snapshot_failing_once`]).
	FailedFirst,
	/// The shell is imaged, dropped and restored with a new standard input,
	/// a regular file that holds [`NEW_STDIN`].
	NewStdin,
	/// [`Across::Gone`] onto another open of the same regular file, at its
	/// start.
	OtherOpen,
	/// [`Across::Gone`] onto another terminal, which holds [`NEW_STDIN`].
	OtherTerminal,
	/// The shell is imaged (the older image), a backslash comes and the
	/// drain takes it, and the shell is imaged again; then it is left as in
	/// [`Across::Gone`] and a shell is restored from the older image.
	Older,
	/// The shell is imaged and dropped; every descriptor of the named pipe
	/// is closed, and the pipe is opened again by name and holds
	/// [`NEW_STDIN`]; then a shell is restored from the image.
	Reopened,
}

/// What a restore row saw.
#[derive(Default)]
struct Seen {
	/// The stderr of the run, of both shells where two ran; `None` when it
	/// stalled or passed its deadline.
	err:      Option<String>,
	/// The image was taken while the drain waited (for
	/// [`Across::FailedFirst`], and its first restore failed).
	taken:    bool,
	/// The run waited [`QUIET`] with no new output and nothing to wake it.
	stalled:  bool,
	/// The starts of `grab`.
	grabs:    usize,
	/// [`Across::KeptRunsOn`]: what the kept shell wrote once it ran on;
	/// `None` when its run did not end.
	source:   Option<String>,
	/// A regular file: the position of the open that the shell is given, at
	/// the end.
	position: Option<u64>,
	/// A pipe: the bytes it holds unread at the end.
	unread:   usize,
}

/// Step `shell` until its run `id` is done (its status) or every vproc
/// waits with nothing to wake it now (`None`).
fn step_until_waits(
	shell: &mut crate::bash::Shell,
	host: &mut crate::testkit::FakeHost,
	store: &mut dyn crate::bash::StateStore,
	id: crate::bash::RunId,
) -> Option<i32> {
	use std::task::{Context, Waker};

	use crate::testkit::run::{Stop, advance_or_blocked};
	loop {
		match advance_or_blocked(shell, host, store, id, crate::bash::Budget::default()) {
			Stop::Done(status) => return Some(status),
			Stop::Yield => {},
			Stop::Paused => shell.control().resume(),
			Stop::Blocked => {
				if shell
					.control()
					.poll_runnable(&mut Context::from_waker(Waker::noop()))
					.is_ready()
				{
					continue;
				}
				return None;
			},
		}
	}
}

/// Step `shell` until its run `id` is done: its status; `None` when it
/// waited [`QUIET`] with no new output (it stalled), or past `deadline`.
fn run_to_end(
	shell: &mut crate::bash::Shell,
	host: &mut crate::testkit::FakeHost,
	store: &mut dyn crate::bash::StateStore,
	id: crate::bash::RunId,
	deadline: Instant,
) -> Option<i32> {
	let (mut said, mut since) = (host.stderr.bytes().len(), Instant::now());
	loop {
		if let Some(status) = step_until_waits(shell, host, store, id) {
			return Some(status);
		}
		let now = Instant::now();
		let len = host.stderr.bytes().len();
		if len != said {
			(said, since) = (len, now);
		}
		if now.duration_since(since) > QUIET || now > deadline {
			return None;
		}
		std::thread::sleep(Duration::from_millis(1));
	}
}

/// Step the rig's shell until its drain waits on `input`, all of the filler
/// read: false when the run ended first or passed `deadline`.
fn until_drained(
	rig: &mut crate::testkit::Rig,
	input: &Input,
	id: crate::bash::RunId,
	deadline: Instant,
) -> bool {
	loop {
		let (shell, host, store) = rig.parts();
		if step_until_waits(shell, host, store, id).is_some() {
			return false;
		}
		if input.drained() {
			return true;
		}
		if Instant::now() > deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(1));
	}
}

/// Run `script` on a fake host whose engine keeps at most
/// [`RESTORE_LIMIT`] bytes in one read, and whose standard input is a
/// stream of kind `stream` ([`Input`]): the filler passes the limit. Once
/// the drain waits on the stream, `how` takes the image; then `tail` comes
/// (the rest of the line and the next line), when there is one.
/// `/bin/grab` is a program that reads nothing and exits 0.
fn drain_across(script: &str, stream: Stream, how: Across, tail: &[u8]) -> Seen {
	use std::sync::{
		Arc,
		atomic::{AtomicUsize, Ordering},
	};

	use crate::{
		bash::{EngineConfig, ModeId, Script, ShellInit, SpawnSpec},
		testkit::{FakeHost, MemFs, Rig, fault::skeleton_init},
	};
	let dir = tempfile::tempdir().expect("temp dir");
	let mut input = Input::new(stream, dir.path());
	let grabs = Arc::new(AtomicUsize::new(0));
	let started = Arc::clone(&grabs);
	let fs = MemFs::new();
	fs.add_file("/bin/grab", b"", 0o755);
	let host = FakeHost::new()
		.with_fs(fs)
		.with_spawner(Box::new(move |_: SpawnSpec<'_>| {
			started.fetch_add(1, Ordering::Relaxed);
			Ok(Box::new(Exited) as Box<dyn crate::bash::ExtProc>)
		}))
		.with_stdin_file(given_stdin(Arc::clone(&input.given)));
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
	let cfg = EngineConfig { input_limit: RESTORE_LIMIT, ..EngineConfig::default() };
	let mut rig = Rig::with_config(host, init, cfg);
	let id = rig
		.shell()
		.submit(Script::command(script.as_bytes().to_vec()));
	let deadline = Instant::now() + Duration::from_secs(20);
	let mut seen = Seen::default();
	if !until_drained(&mut rig, &input, id, deadline) {
		seen.err = Some(String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned());
		return seen;
	}
	seen.taken = how != Across::NotImaged;
	let mut kept = None;
	let mut ended = false;
	match how {
		Across::NotImaged => {},
		Across::Gone => {
			let image = rig.image();
			input.open_gate();
			rig.restore_from(&image, true);
		},
		Across::Dropped => rig.snapshot(),
		Across::Kept => kept = Some(rig.snapshot_kept()),
		Across::KeptRunsOn => {
			let (mut source, mut store) = rig.snapshot_kept();
			let (shell, host, restored) = rig.parts();
			ended = step_until_waits(shell, host, restored, id).is_some();
			let from = rig.host.stderr.bytes().len();
			let mut done = step_until_waits(&mut source, &mut rig.host, &mut store, id).is_some();
			input.tail(tail);
			if !done {
				done = run_to_end(&mut source, &mut rig.host, &mut store, id, deadline).is_some();
			}
			seen.source =
				done.then(|| String::from_utf8_lossy(&rig.host.stderr.bytes()[from..]).into_owned());
		},
		Across::FailedFirst => seen.taken = rig.snapshot_failing_once().is_some(),
		Across::NewStdin => {
			input.give_file(NEW_STDIN);
			rig.snapshot();
		},
		Across::OtherOpen => {
			let image = rig.image();
			input.open_gate();
			input.give_another_open();
			rig.restore_from(&image, true);
		},
		Across::OtherTerminal => {
			let image = rig.image();
			input.give_another_terminal(NEW_STDIN);
			rig.restore_from(&image, true);
		},
		Across::Older => {
			let older = rig.image();
			input.tail(b"\\");
			seen.taken = until_drained(&mut rig, &input, id, deadline);
			let _later = rig.image();
			rig.restore_from(&older, true);
		},
		Across::Reopened => {
			let image = rig.image();
			rig.drop_shell();
			input.reopen(NEW_STDIN);
			rig.restore_from(&image, false);
		},
	}
	if how != Across::KeptRunsOn && !tail.is_empty() {
		input.tail(tail);
	}
	if !ended {
		let (shell, host, store) = rig.parts();
		ended = run_to_end(shell, host, store, id, deadline).is_some();
	}
	if ended {
		seen.err = Some(String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned());
	}
	seen.stalled = !ended;
	seen.grabs = grabs.load(Ordering::Relaxed);
	seen.position = input.position();
	seen.unread = input.unread();
	drop(kept);
	if let Some(filler) = input.filler.take()
		&& filler.is_finished()
	{
		filler.join().expect("the filler");
	}
	seen
}

/// The control of the restore rows on `stream`: not imaged, the run refuses
/// the line and reads the next one.
fn across_control(stream: Stream) {
	let control = drain_across(ACROSS, stream, Across::NotImaged, TAIL);
	assert!(
		control
			.err
			.as_deref()
			.is_some_and(|err| err.contains(RESTORE_TOO_LONG)
				&& err.contains("read=1\n")
				&& err.contains("next=0[NEXT]\n")),
		"the control on {stream:?}, not imaged, did not refuse the line and read the next one, so \
		 the row proves nothing: {:?}",
		control.err
	);
}

/// The check of a restore row whose restored shell reads end of input on
/// `stream`: the image was taken while the drain waited; the restored run
/// never read the rest of the refused line as a line, and its next `read`
/// read end of input; and it reported the refusal.
fn assert_end_of_input(seen: &Seen, stream: Stream) {
	let err = seen.err.as_deref();
	assert!(
		seen.taken,
		"precondition: the run on {stream:?} was not imaged while its drain waited: {err:?}"
	);
	assert!(
		!err.is_some_and(|err| err.contains("[TAIL]")),
		"the shell restored on {stream:?} read the rest of the refused line as a line: stderr \
		 {err:?}"
	);
	assert!(
		err.is_some_and(|err| err.contains("next=1[]\n")),
		"the shell restored on {stream:?} did not read end of input after the refused line: stderr \
		 {err:?} (stalled: {})",
		seen.stalled
	);
	assert!(
		err.is_some_and(|err| err.contains(RESTORE_TOO_LONG) && err.contains("read=1\n")),
		"the run restored on {stream:?} did not report the refusal: {err:?}"
	);
}

/// A shell restored from an image taken while a drain of a pipe waited
/// reads end of input on that pipe, never the rest of the refused line:
/// the restore cuts the pipe, as the drop of the drain would. Here the
/// imaged shell is left as `execve` leaves a process image (no drop, no
/// step), and the rest of the line and the next line come after the
/// restore. Failures caught: the restored shell went on with the drain, so
/// its next `read` got the next line; and the restore did not cut the pipe,
/// so the next `read` got `TAIL`. Its control, the same run not imaged,
/// reads the next line.
#[test]
fn a_shell_restored_during_a_drain_of_a_pipe_reads_end_of_input() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Pipe);
	assert_end_of_input(&drain_across(ACROSS, Stream::Pipe, Across::Gone, TAIL), Stream::Pipe);
}

/// [`a_shell_restored_during_a_drain_of_a_pipe_reads_end_of_input`] for a
/// named pipe.
#[test]
fn a_shell_restored_during_a_drain_of_a_named_pipe_reads_end_of_input() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Fifo);
	assert_end_of_input(&drain_across(ACROSS, Stream::Fifo, Across::Gone, TAIL), Stream::Fifo);
}

/// A shell restored from an image taken while a drain of a regular file
/// waited reads that file from its end: the open the drain read is at the
/// position the image kept, so the restore moves it to its end. Here the
/// imaged shell is left as `execve` leaves a process image. Failures
/// caught: the restored shell went on with the drain, so its next `read`
/// got the next line; the restore did not cut the file, so the next `read`
/// got `TAIL`; and the restore refused the descriptor but left the open's
/// position inside the line, where another descriptor of it reads on. Its
/// control, the same run not imaged, reads the next line.
#[test]
fn a_shell_restored_during_a_drain_of_a_file_reads_it_from_its_end() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Regular);
	let seen = drain_across(ACROSS, Stream::Regular, Across::Gone, TAIL);
	assert_end_of_input(&seen, Stream::Regular);
	let end = u64::try_from(RESTORE_PAST + TAIL.len()).expect("a length");
	assert!(
		seen.position == Some(end),
		"the restore left the open of the file at {:?}, not at its end ({end}): stderr {:?}",
		seen.position,
		seen.err
	);
}

/// A shell restored once the imaged shell went reads end of input on the
/// pipe its drain read. Here the imaged shell is dropped before the
/// restore. Failure caught: the drop handed the drain to the image, and the
/// restored shell went on with it, so its next `read` got the next line.
/// Its control, the same run not imaged, reads the next line.
#[test]
fn a_shell_restored_after_its_imaged_shell_went_reads_end_of_input() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Pipe);
	assert_end_of_input(&drain_across(ACROSS, Stream::Pipe, Across::Dropped, TAIL), Stream::Pipe);
}

/// A shell kept after its image, suspended, holds back no program of the
/// shell restored from it: the restore cut the stream of the kept shell's
/// drain, so a program the restored shell starts on it does not wait for
/// that drain. The restored shell starts `grab` and reads end of input.
/// Failures caught: the restored shell waited to start `grab` for the kept
/// shell's drain, which never steps again, for good; and the restored
/// shell went on with the drain, so its next `read` got the next line. Its
/// control, the same run not imaged, starts `grab` and reads the next line.
#[test]
fn a_kept_source_shell_holds_back_no_program_of_the_restored_shell() {
	super::read_runaway_kit::alone!();
	let control = drain_across(ACROSS_GRAB, Stream::Fifo, Across::NotImaged, TAIL);
	assert!(
		control.grabs == 1
			&& control
				.err
				.as_deref()
				.is_some_and(|err| err.contains(RESTORE_TOO_LONG)
					&& err.contains("grab=0\n")
					&& err.contains("next=0[NEXT]\n")),
		"the control, not imaged, did not refuse the line, start `grab` and read the next line, so \
		 the row proves nothing: grab started {} times, stderr {:?}",
		control.grabs,
		control.err
	);
	let seen = drain_across(ACROSS_GRAB, Stream::Fifo, Across::Kept, TAIL);
	assert!(
		!(seen.taken && seen.stalled && seen.grabs == 0),
		"`grab` never started: the restored shell waited for the drain of the kept shell, which \
		 never steps again"
	);
	assert_end_of_input(&seen, Stream::Fifo);
	assert!(
		seen.grabs == 1
			&& seen
				.err
				.as_deref()
				.is_some_and(|err| err.contains("grab=0\n")),
		"the restored run did not start `grab` once: grab started {} times, stderr {:?}",
		seen.grabs,
		seen.err
	);
}

/// A shell kept after its image that runs on once a shell was restored from
/// it never reads the rest of the refused line as a line: the restore cut
/// the stream, so the kept shell's drain and its next `read` read end of
/// input. Failure caught: the kept shell had handed its drain to the image,
/// so once it ran on, its next `read` got `TAIL`, the rest of the line it
/// refused. Its control, the same run not imaged, reads the next line.
#[test]
fn a_kept_source_shell_that_runs_on_never_reads_the_rest_of_the_line() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Fifo);
	let seen = drain_across(ACROSS, Stream::Fifo, Across::KeptRunsOn, TAIL);
	assert!(
		seen.taken,
		"precondition: the run was not imaged while its drain waited: {:?}",
		seen.err
	);
	assert!(
		seen.source.is_some(),
		"the kept shell, run on after the restore, did not end its run: stderr {:?}",
		seen.err
	);
	assert!(
		seen
			.source
			.as_deref()
			.is_some_and(|out| !out.contains("[TAIL]")),
		"the kept shell, run on after the restore, read the rest of the refused line as a line: it \
		 wrote {:?}",
		seen.source
	);
}

/// A restore that fails after it applied the image, then a restore from the
/// same store, leave a shell that reads end of input. Here the store fails
/// the delete of the frames blob (a transient backend error). Failure
/// caught: the second restore went on with the drain, so its next `read`
/// got the next line. Its control, the same run not imaged, reads the next
/// line.
#[test]
fn a_failed_restore_then_a_restore_reads_end_of_input() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Fifo);
	let seen = drain_across(ACROSS, Stream::Fifo, Across::FailedFirst, TAIL);
	assert_end_of_input(&seen, Stream::Fifo);
}

/// A drain restored onto another stream than the one it drained drops
/// nothing of that stream, and the restore cuts nothing of it. Here the run
/// refuses a line of `. /dev/fd/7`, fd 7 a duplicate of the standard input,
/// and is restored with a new standard input, a file that holds `FIRST` and
/// `SECOND`; fd 7 then reads the new input. The `read` of fd 7 after the
/// refusal gets `FIRST`. Failures caught: the restore went on with the
/// drain on the new stream, so it dropped `FIRST` as the rest of the
/// refused line; and the restore cut the new stream, which has another
/// device and inode than the one the image names, so the `read` read end of
/// input. Its control, not imaged, with ` TAIL` and `FIRST` to come on the
/// pipe, reads `FIRST`.
#[test]
fn a_drain_restored_onto_a_new_stream_drops_nothing_of_it() {
	super::read_runaway_kit::alone!();
	let control = drain_across(ACROSS_DOT, Stream::Fifo, Across::NotImaged, b" TAIL\nFIRST\n");
	assert!(
		control
			.err
			.as_deref()
			.is_some_and(|err| err.contains(RESTORE_TOO_LONG) && err.contains("v=0[FIRST]\n")),
		"the control, not imaged, did not refuse the line of `.` and read the next one, so the row \
		 proves nothing: {:?}",
		control.err
	);
	let seen = drain_across(ACROSS_DOT, Stream::Fifo, Across::NewStdin, b"");
	assert!(
		seen.taken,
		"precondition: the run was not imaged while its drain waited: {:?}",
		seen.err
	);
	assert!(
		seen
			.err
			.as_deref()
			.is_some_and(|err| err.contains("v=0[FIRST]\n")),
		"the restored shell did not read the first line of the new standard input: stderr {:?}",
		seen.err
	);
}

/// A restore onto another open of the regular file the drain read refuses
/// that descriptor and leaves the open's position where it is: its
/// position is not the one the image kept, so it is not the drain's to
/// move. The restored shell reads end of input. Here the imaged shell is
/// left as `execve` leaves a process image, and the restored shell is given
/// an open of the same file at its start. Failures caught: the restored
/// shell went on with the drain on that open, so it dropped the filler and
/// ` TAIL` and its next `read` got the next line; and the restore left the
/// descriptor as it was, so the next `read` read the whole line from the
/// start and moved the open's position past it. Its control, the same run
/// not imaged, reads the next line.
#[test]
fn a_restore_refuses_another_open_of_the_file_and_leaves_its_position() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Regular);
	let seen = drain_across(ACROSS, Stream::Regular, Across::OtherOpen, TAIL);
	assert_end_of_input(&seen, Stream::Regular);
	assert!(
		seen.position == Some(0),
		"the restore onto another open of the file moved its position to {:?}: stderr {:?}",
		seen.position,
		seen.err
	);
}

/// A drain of a terminal restored onto another terminal drops nothing of
/// it: the terminal has no device and inode to name in the image, so the
/// restored drain ends without a read. Here the imaged shell is left as
/// `execve` leaves a process image, and the restored shell is given
/// another terminal that holds `FIRST` and `SECOND`. Failure caught: the
/// restored shell went on with the drain on the other terminal, so it
/// dropped `FIRST` as the rest of the refused line, and its next `read` got
/// `SECOND`. Its control, the same run not imaged, reads the next line.
#[test]
fn a_drain_restored_onto_another_terminal_drops_nothing_of_it() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Tty);
	let seen = drain_across(ACROSS, Stream::Tty, Across::OtherTerminal, b"");
	assert!(
		seen.taken,
		"precondition: the run was not imaged while its drain waited: {:?}",
		seen.err
	);
	assert!(
		seen
			.err
			.as_deref()
			.is_some_and(|err| err.contains("next=0[FIRST]\n")),
		"the shell restored onto another terminal did not read its first line: stderr {:?}",
		seen.err
	);
}

/// A shell restored from an image older than its drain's progress never
/// reads the rest of the refused line as a line. Here the first `read`
/// takes a backslash as an escape; after the older image, a backslash comes
/// and the drain takes it, so the line end after it is escaped, and the
/// shell is imaged again. A shell is restored from the older image, which
/// knows nothing of the backslash; then the escaped line end, ` TAIL`'s
/// line and the next line come. Failure caught: the restored shell went on
/// with the drain from the older image, which took the escaped line end as
/// the end of the refused line, so its next `read` got `TAIL`. Its control,
/// not imaged, with the backslash, the line end, `TAIL` and the next line to
/// come, reads the next line.
#[test]
fn a_shell_restored_from_an_older_image_never_reads_the_rest_of_the_line() {
	super::read_runaway_kit::alone!();
	let control = drain_across(ACROSS_ESCAPED, Stream::Fifo, Across::NotImaged, b"\\\nTAIL\nNEXT\n");
	assert!(
		control
			.err
			.as_deref()
			.is_some_and(|err| err.contains(RESTORE_TOO_LONG) && err.contains("next=0[NEXT]\n")),
		"the control, not imaged, did not continue the refused line past the escaped line end and \
		 read the next line, so the row proves nothing: {:?}",
		control.err
	);
	let seen = drain_across(ACROSS_ESCAPED, Stream::Fifo, Across::Older, b"\nTAIL\nNEXT\n");
	assert_end_of_input(&seen, Stream::Fifo);
}

/// A drain restored onto a named pipe opened again by name reads end of
/// input on it: the pipe is the same file, the one the image names, and a
/// cut of it holds for the life of the process. Here the imaged shell is
/// dropped, every descriptor of the pipe closed, and the pipe opened again
/// and given `FIRST` and `SECOND` before the restore. Failure caught: the
/// restored shell went on with the drain on the reopened pipe, so it
/// dropped `FIRST` as the rest of the refused line, and its next `read` got
/// `SECOND`. Its control, the same run not imaged, reads the next line.
#[test]
fn a_drain_restored_onto_a_reopened_named_pipe_reads_end_of_input() {
	super::read_runaway_kit::alone!();
	across_control(Stream::Fifo);
	let seen = drain_across(ACROSS, Stream::Fifo, Across::Reopened, b"");
	assert_end_of_input(&seen, Stream::Fifo);
	assert!(
		seen.unread == NEW_STDIN.len(),
		"the restored shell read the reopened named pipe: {} of its {} bytes left",
		seen.unread,
		NEW_STDIN.len()
	);
}

/// A program whose own redirections close an fd (`4<&-`, left to the
/// program after an open it makes itself) before it reads it does not wait
/// for a drain of the stream on that fd: it gets no descriptor of it. Here
/// that fd holds the read end of the pipe the program writes, and another
/// run's drain of a refused line waits on that pipe for what the program
/// writes: the rest of the refused line and the next line. Failure caught:
/// the spawn waited for drains on every extra fd of the shell, the closed one
/// included, so the program and the drain waited on each other until the
/// writer's run timed out (10 s), and the draining run read no next line.
#[test]
fn a_program_that_closes_the_drained_fd_goes_on() {
	super::read_runaway_kit::alone!();
	let _guard = shell_test_lock().blocking_lock();
	let dir = tempfile::tempdir().expect("temp dir");
	let mut fifo = Fifo::new(dir.path(), "closed");
	let path = fifo.path.display().to_string();
	let command =
		format!("exec 3<'{path}'; . /dev/fd/3; echo after; read -r n <&3; echo \"NEXT=[$n]\"");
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
	let wrote = run_bounded_held(
		&format!(
			"exec 4<'{path}'; /bin/printf ' ; echo TAIL\\necho NEXT\\n' >'{path}' 4<&- & wait $!; \
			 echo \"WROTE $?\""
		),
		None,
		CancelToken::new(Some(10_000)),
	);
	// End the drain whatever the writer did; this test's writer then
	// closes, so a read past it ends.
	fifo.writer.write_all(b"\n").expect("end the line");
	drop(fifo);
	let first = first.join().expect("the draining run").output;
	assert!(
		wrote.output.contains("WROTE 0"),
		"the program that closes fd 4 did not start while the drain on fd 4's pipe waited: writer's \
		 run {:?} (draining run {first:?})",
		wrote.output
	);
	assert!(
		first.contains("after\nNEXT=[echo NEXT]\n"),
		"the draining run did not read the line the program wrote after the refused one: draining \
		 run {first:?}, writer's run {:?}",
		wrote.output
	);
}

/// The input limit of the terminal rows below: [`TERMINAL_LINE`] bytes pass
/// it in the shell's first read of the terminal.
const TERMINAL_LIMIT: usize = 64;

/// The bytes of `x` a terminal row types first, with no newline: a line past
/// [`TERMINAL_LIMIT`].
const TERMINAL_LINE: usize = 100;

/// How long [`on_terminal`] waits for the bytes on a terminal to wake the
/// shell that waits for them.
const WAKE_WITHIN: Duration = Duration::from_secs(10);

/// Makes a terminal's file for the shell, each time the host is asked.
type MakeTerminal =
	std::sync::Arc<dyn Fn() -> Option<Box<dyn crate::bash::fs::File>> + Send + Sync>;

/// Types its bytes on a terminal, as a user does.
type TypeOn = Box<dyn Fn(&[u8])>;

/// A terminal the rows below type on: how the shell gets it as its standard
/// input, what it holds unread, and how a user types on it.
struct Terminal {
	make:   MakeTerminal,
	unread: Box<dyn Fn() -> usize>,
	typed:  TypeOn,
}

impl Terminal {
	/// A pty whose terminal side, in raw mode (each byte readable as it
	/// comes), is the shell's standard input; a user types on its master.
	fn pty() -> Self {
		let (master, term, _) = crate::sys::tty::open_pty(None).expect("open a pty");
		let term = std::fs::File::from(term);
		// SAFETY: `termios` is plain data that tcgetattr fills for the open
		// descriptor; cfmakeraw and tcsetattr read and write only it.
		unsafe {
			let mut t: libc::termios = std::mem::zeroed();
			assert_eq!(libc::tcgetattr(term.as_raw_fd(), &raw mut t), 0, "tcgetattr");
			libc::cfmakeraw(&raw mut t);
			assert_eq!(libc::tcsetattr(term.as_raw_fd(), libc::TCSANOW, &raw const t), 0, "tcsetattr");
		}
		let probe = term.try_clone().expect("a duplicate of the terminal");
		let master = std::fs::File::from(master);
		Self {
			make:   std::sync::Arc::new(move || {
				let file = term.try_clone().ok()?;
				Some(Box::new(crate::sys::StdFile::new(file)) as Box<dyn crate::bash::fs::File>)
			}),
			unread: Box::new(move || {
				let mut n: libc::c_int = 0;
				// SAFETY: FIONREAD writes one int for the open descriptor.
				let rc = unsafe { libc::ioctl(probe.as_raw_fd(), libc::FIONREAD, &raw mut n) };
				assert_eq!(rc, 0, "FIONREAD on the terminal");
				usize::try_from(n).unwrap_or(0)
			}),
			typed:  Box::new(move |bytes| {
				(&master).write_all(bytes).expect("type on the terminal");
			}),
		}
	}

	/// A terminal the host cannot duplicate ([`Undup`]): nothing can flush
	/// it.
	fn undup() -> Self {
		let typed: std::sync::Arc<std::sync::Mutex<Typed>> = std::sync::Arc::default();
		let (make, unread) = (std::sync::Arc::clone(&typed), std::sync::Arc::clone(&typed));
		Self {
			make:   std::sync::Arc::new(move || {
				Some(Box::new(Undup(std::sync::Arc::clone(&make))) as Box<dyn crate::bash::fs::File>)
			}),
			unread: Box::new(move || unread.lock().expect("the typed bytes").bytes.len()),
			typed:  Box::new(move |bytes| {
				let mut typed = typed.lock().expect("the typed bytes");
				typed.bytes.extend(bytes);
				if let Some(waker) = typed.waker.take() {
					waker.wake();
				}
			}),
		}
	}

	/// Type `bytes`, and wait until the terminal holds them: a pty moves what
	/// its master gets to the terminal side a moment later.
	fn type_in(&self, bytes: &[u8]) {
		let before = (self.unread)();
		(self.typed)(bytes);
		let deadline = Instant::now() + WAKE_WITHIN;
		while (self.unread)() < before + bytes.len() {
			assert!(
				Instant::now() < deadline,
				"precondition: the terminal did not get what was typed"
			);
			std::thread::sleep(Duration::from_millis(1));
		}
	}
}

/// What the terminal of [`Terminal::undup`] holds: the bytes typed and not
/// read, and the waker of a read that waits for them.
#[derive(Default)]
struct Typed {
	bytes: std::collections::VecDeque<u8>,
	waker: Option<std::task::Waker>,
}

/// A terminal with no OS handle, so the host cannot duplicate it, as a
/// terminal whose duplicate failed: its drain has no flush.
struct Undup(std::sync::Arc<std::sync::Mutex<Typed>>);

impl crate::bash::fs::File for Undup {
	fn poll_read(
		&mut self,
		cx: &mut std::task::Context<'_>,
		buf: &mut [u8],
	) -> std::task::Poll<std::io::Result<usize>> {
		let mut typed = self.0.lock().expect("the typed bytes");
		if typed.bytes.is_empty() {
			typed.waker = Some(cx.waker().clone());
			return std::task::Poll::Pending;
		}
		let n = buf.len().min(typed.bytes.len());
		for (to, from) in buf.iter_mut().zip(typed.bytes.drain(..n)) {
			*to = from;
		}
		std::task::Poll::Ready(Ok(n))
	}

	fn poll_write(
		&mut self,
		_cx: &mut std::task::Context<'_>,
		buf: &[u8],
	) -> std::task::Poll<std::io::Result<usize>> {
		std::task::Poll::Ready(Ok(buf.len()))
	}

	fn poll_flush(
		&mut self,
		_cx: &mut std::task::Context<'_>,
	) -> std::task::Poll<std::io::Result<()>> {
		std::task::Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: crate::bash::fs::SeekFrom) -> std::io::Result<u64> {
		Err(std::io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> crate::bash::fs::FileKind {
		crate::bash::fs::FileKind::Tty
	}

	fn os_handle(&self) -> Option<crate::bash::OsHandle> {
		None
	}

	fn dup(&self) -> std::io::Result<Box<dyn crate::bash::fs::File>> {
		Ok(Box::new(Self(std::sync::Arc::clone(&self.0))))
	}
}

/// A step of [`on_terminal`], taken when every process waits and the
/// terminal holds nothing unread.
enum Then<'t> {
	/// Image the shell, type `typed` on its terminal, and restore a shell
	/// from the image; the imaged shell is kept with no drop and never
	/// stepped again, as `execve` leaves a process image. With `onto`, the
	/// restored shell's standard input is that other terminal.
	Restore { typed: &'static [u8], onto: Option<&'t Terminal> },
	/// Fire the next timer: the clock jumps to it.
	Fire,
	/// Type `typed` on the terminal the shell reads.
	Type(&'static [u8]),
}

/// What [`on_terminal`] saw.
struct OnTerminal {
	/// The shell's stderr; `None` when every process waited and nothing was
	/// left to wake them.
	err:      Option<String>,
	/// A restore ran ([`Then::Restore`]).
	restored: bool,
}

/// Run the bash `script` on a fake host whose standard input is `term`, with
/// the input limit [`TERMINAL_LIMIT`], `first` typed before it starts. Each
/// time every process waits with nothing unread on the terminal the shell
/// reads, the next of `steps` is taken; once they are all taken, the next
/// timer fires if `fire`. A shell that waits while the terminal holds bytes
/// for it waits for the terminal to wake it.
fn on_terminal<'t>(
	term: &'t Terminal,
	first: &[u8],
	script: &str,
	steps: Vec<Then<'t>>,
	fire: bool,
) -> OnTerminal {
	use std::{
		sync::{Arc, Mutex},
		task::{Context, Waker},
	};

	use crate::{
		bash::{Budget, EngineConfig, ModeId, Script, ShellInit},
		testkit::{
			FakeHost, Rig,
			fault::skeleton_init,
			run::{Stop, advance_or_blocked},
		},
	};
	term.type_in(first);
	let picked: Arc<Mutex<MakeTerminal>> = Arc::new(Mutex::new(Arc::clone(&term.make)));
	let make = Arc::clone(&picked);
	let host = FakeHost::new().with_stdin_file(move || {
		let make = Arc::clone(&*make.lock().expect("the terminal in use"));
		make()
	});
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
	let cfg = EngineConfig { input_limit: TERMINAL_LIMIT, ..EngineConfig::default() };
	let mut rig = Rig::with_config(host, init, cfg);
	let id = rig
		.shell()
		.submit(Script::command(script.as_bytes().to_vec()));
	let mut steps = steps.into_iter();
	let mut watch = term;
	let mut restored = false;
	let mut since = Instant::now();
	loop {
		let (shell, host, store) = rig.parts();
		match advance_or_blocked(shell, host, store, id, Budget::default()) {
			Stop::Done(_) => break,
			Stop::Yield => since = Instant::now(),
			Stop::Paused => shell.control().resume(),
			Stop::Blocked => {
				if shell
					.control()
					.poll_runnable(&mut Context::from_waker(Waker::noop()))
					.is_ready()
				{
					since = Instant::now();
					continue;
				}
				if (watch.unread)() > 0 {
					if since.elapsed() > WAKE_WITHIN {
						return OnTerminal { err: None, restored };
					}
					std::thread::sleep(Duration::from_millis(1));
					continue;
				}
				match steps.next() {
					Some(Then::Restore { typed, onto }) => {
						let image = rig.image();
						watch.type_in(typed);
						if let Some(other) = onto {
							*picked.lock().expect("the terminal in use") = Arc::clone(&other.make);
							watch = other;
						}
						rig.restore_from(&image, true);
						restored = true;
					},
					Some(Then::Fire) => {
						if !rig.host.fire_next_timer() {
							return OnTerminal { err: None, restored };
						}
					},
					Some(Then::Type(typed)) => watch.type_in(typed),
					None if fire && rig.host.fire_next_timer() => {},
					None => return OnTerminal { err: None, restored },
				}
				since = Instant::now();
			},
		}
	}
	OnTerminal {
		err: Some(String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned()),
		restored,
	}
}

/// A line read of the terminal that the limit refuses, then the next line.
const LINE_THEN_NEXT: &str = "read v
echo \"read=$?\" >&2
IFS= read -r next
echo \"next=[$next]\" >&2
echo DONE >&2
";

/// A line read of the terminal that the limit refuses, and nothing more.
const LINE_THEN_DONE: &str = "read v
echo \"read=$?\" >&2
echo DONE >&2
";

/// [`LINE_THEN_DONE`] with a read bounded by a count.
const COUNT_THEN_DONE: &str = "read -N 100 v
echo \"read=$?\" >&2
echo DONE >&2
";

/// The bytes of `x` a row types first ([`TERMINAL_LINE`]), then `tail`.
fn line_then(tail: &[u8]) -> Vec<u8> {
	let mut bytes = vec![b'x'; TERMINAL_LINE];
	bytes.extend_from_slice(tail);
	bytes
}

/// What the refusal adds when a drain stopped before its line's end once it
/// had flushed the terminal (`probe::Discarded::Unfinished`).
const UNFINISHED: &str = "; pending terminal input was discarded, and the rest of the line can \
                          still reach the next reader";

/// A shell restored from an image taken during a drain of its terminal
/// discards what the terminal holds, and reads what comes after: the
/// restore flushes the terminal the image names (by device and inode), as
/// the drop of the drain's hold does, and the refusal says so. Here the
/// imaged shell is left as `execve` leaves a process image, ` TAIL` (the
/// rest of the refused line) and the next line are typed while it is
/// imaged, and `LATER` after the restore. Failure caught: the restored
/// drain ended without a flush, so the next `read` got `TAIL`, the rest
/// of the refused line, as a line. Its control, not imaged, drains ` TAIL`
/// and reads the next line.
#[test]
fn a_shell_restored_during_a_drain_of_its_terminal_discards_what_the_terminal_holds() {
	let control = on_terminal(
		&Terminal::pty(),
		&line_then(b""),
		LINE_THEN_NEXT,
		vec![Then::Type(b" TAIL\nNEXT\n")],
		false,
	);
	assert!(
		control
			.err
			.as_deref()
			.is_some_and(|err| err.contains("next=[NEXT]") && err.contains("DONE")),
		"the control, not imaged, did not drain the rest of the line and read the next one, so the \
		 row proves nothing: {:?}",
		control.err
	);
	let ran = on_terminal(
		&Terminal::pty(),
		&line_then(b""),
		LINE_THEN_NEXT,
		vec![Then::Restore { typed: b" TAIL\nNEXT\n", onto: None }, Then::Type(b"LATER\n")],
		false,
	);
	assert!(ran.restored, "precondition: the run was not restored while its drain waited");
	assert!(
		ran.err
			.as_deref()
			.is_some_and(|err| err.contains(UNFINISHED)
				&& err.contains("read=1")
				&& err.contains("next=[LATER]")
				&& err.contains("DONE")),
		"the shell restored on its terminal did not discard what the terminal held and say so: {:?}",
		ran.err
	);
}

/// A drain of a terminal restored onto another terminal discards nothing of
/// it: the restore flushes only the terminal the image names. Here the
/// imaged shell is left as `execve` leaves a process image, and the
/// restored shell's standard input is another terminal, which holds
/// `FIRST` and `SECOND`. Failure caught: the restore flushed the other
/// terminal, so the next `read` waited for a line that never came. Its
/// control, the same restore onto the same terminal, discards and says so.
#[test]
fn a_restore_flushes_no_other_terminal() {
	let control = on_terminal(
		&Terminal::pty(),
		&line_then(b""),
		LINE_THEN_NEXT,
		vec![Then::Restore { typed: b"FIRST\nSECOND\n", onto: None }, Then::Type(b"LATER\n")],
		false,
	);
	assert!(
		control
			.err
			.as_deref()
			.is_some_and(|err| err.contains(UNFINISHED)
				&& err.contains("next=[LATER]")
				&& err.contains("DONE")),
		"the control, restored onto the same terminal, did not discard what it held, so the row \
		 proves nothing: {:?}",
		control.err
	);
	let other = Terminal::pty();
	other.type_in(b"FIRST\nSECOND\n");
	let ran = on_terminal(
		&Terminal::pty(),
		&line_then(b""),
		LINE_THEN_NEXT,
		vec![Then::Restore { typed: b"", onto: Some(&other) }],
		false,
	);
	assert!(ran.restored, "precondition: the run was not restored while its drain waited");
	assert!(
		ran.err
			.as_deref()
			.is_some_and(|err| !err.contains("pending terminal input")
				&& err.contains("read=1")
				&& err.contains("next=[FIRST]")
				&& err.contains("DONE")),
		"the restore onto another terminal discarded what it held: {:?}",
		ran.err
	);
}

/// A terminal the host cannot duplicate has no flush, and its drain keeps
/// its bounds all the same; the refusal says the discard failed. For a line
/// read and for a read bounded by a count, with nothing more typed, the
/// drain stops at its bounds and the run goes on. Failure caught: a
/// terminal was known by its duplicate, so one with none had no bounds, and
/// every process waited for ever with no timer due; and a flush that failed
/// was reported as done. Its control, a terminal that can be duplicated,
/// reports the discard.
#[test]
fn a_terminal_that_cannot_be_duplicated_keeps_its_bounds_and_says_its_flush_failed() {
	for script in [LINE_THEN_DONE, COUNT_THEN_DONE] {
		let control = on_terminal(&Terminal::pty(), &line_then(b""), script, Vec::new(), true);
		assert!(
			control.err.as_deref().is_some_and(|err| err.contains(
				"pending terminal input was discarded, and the rest of the line can still reach the \
				 next reader"
			) && err.contains("DONE")),
			"the control, a terminal that can be duplicated, did not report the discard, so the row \
			 proves nothing: script {script:?}, stderr {:?}",
			control.err
		);
		let ran = on_terminal(&Terminal::undup(), &line_then(b""), script, Vec::new(), true);
		let err = ran.err.unwrap_or_else(|| {
			panic!(
				"the drain of a terminal that cannot be duplicated had no bound: every process waited \
				 with no timer due (script {script:?})"
			)
		});
		assert!(
			err.contains(
				"discarding pending terminal input failed, and the rest of the line can still reach \
				 the next reader"
			) && err.contains("read=1")
				&& err.contains("DONE"),
			"the refusal did not say that the discard failed: script {script:?}, stderr {err:?}"
		);
	}
}

/// The flush at a terminal drain's first bound may discard bytes between
/// what the drain read and what comes next, so the drain starts matching
/// the line's end afresh: a backslash it read before the flush escapes
/// nothing after it. Here `read v` (a backslash escapes the newline) is
/// refused on a line that ends in a backslash; once the bound flushed the
/// terminal, a newline and the next line are typed, and the next reader
/// gets that line. Failure caught: the escape outlived the flush, so the
/// newline continued the refused line, the drain discarded the next line
/// as its rest, and the next reader waited for a line that never came. Its
/// control, the line with no backslash, gets the next line.
#[test]
fn a_terminal_drain_matches_the_line_end_afresh_after_its_flush() {
	let steps = || vec![Then::Fire, Then::Type(b"\nNEXT\n")];
	let control = on_terminal(&Terminal::pty(), &line_then(b""), LINE_THEN_NEXT, steps(), false);
	assert!(
		control
			.err
			.as_deref()
			.is_some_and(|err| err.contains("next=[NEXT]") && err.contains("DONE")),
		"the control, a line with no backslash, did not give the next reader the next line, so the \
		 row proves nothing: {:?}",
		control.err
	);
	let ran = on_terminal(&Terminal::pty(), &line_then(b"\\"), LINE_THEN_NEXT, steps(), false);
	assert!(
		ran.err
			.as_deref()
			.is_some_and(|err| err.contains("pending terminal input was discarded")
				&& err.contains("next=[NEXT]")
				&& err.contains("DONE")),
		"the backslash read before the flush escaped the newline typed after it: the next reader \
		 did not get the next line: {:?}",
		ran.err
	);
}
