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

/// The bash script of
/// [`a_drain_handed_to_an_image_goes_on_with_the_same_host_pipe`]: a `read`
/// of the shell's standard input refuses a line past [`SMALL_LIMIT`], and a
/// second `read` takes the next line.
const HANDED_OVER: &str = "read -r v; echo \"read=$?\" >&2; read -r w; echo \"next=[$w]\" >&2\n";

/// Run [`HANDED_OVER`] on a fake host whose engine keeps at most
/// [`SMALL_LIMIT`] bytes in one read, and whose standard input is one
/// descriptor of a named pipe: each time the shell asks for its input (a
/// restore asks again) it gets a duplicate of that descriptor, so a
/// restored shell reads the same host pipe. The filler passes the limit.
/// Once the drain waits on the empty pipe, with `restore` the shell is
/// imaged, dropped and restored from that image in this process; then the
/// rest of the line and the next line come. The shell's stderr, `None` when
/// it waited with nothing left to wake it; and whether it was restored.
fn handed_over(restore: bool) -> (Option<String>, bool) {
	use std::task::{Context, Waker};

	use crate::{
		bash::{Budget, EngineConfig, ModeId, Script, ShellInit},
		testkit::{
			FakeHost, Rig,
			fault::skeleton_init,
			run::{Stop, advance_or_blocked},
		},
	};
	let dir = tempfile::tempdir().expect("temp dir");
	let mut fifo = Fifo::new(dir.path(), "stdin");
	let stdin = std::fs::File::options()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&fifo.path)
		.expect("open the fifo for the shell");
	let host = FakeHost::new().with_stdin_file(move || {
		let file = stdin.try_clone().ok()?;
		Some(Box::new(crate::sys::StdFile::new(file)) as Box<dyn crate::bash::fs::File>)
	});
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
	let cfg = EngineConfig { input_limit: SMALL_LIMIT, ..EngineConfig::default() };
	let mut rig = Rig::with_config(host, init, cfg);
	let id = rig
		.shell()
		.submit(Script::command(HANDED_OVER.as_bytes().to_vec()));
	let mut writer = fifo
		.writer
		.try_clone()
		.expect("a second writer of the fifo");
	let filler = std::thread::spawn(move || fill(&mut writer, PAST_LIMIT));
	let (mut restored, mut wrote) = (false, false);
	let deadline = Instant::now() + Duration::from_secs(60);
	loop {
		let (shell, host, store) = rig.parts();
		match advance_or_blocked(shell, host, store, id, Budget::default()) {
			Stop::Done(_) => break,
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
				// Every filler byte read: the limit has been met, and the
				// drain waits on the empty pipe.
				let waits = filler.is_finished() && fifo.unread() == 0;
				if waits && restore && !restored {
					rig.snapshot();
					restored = true;
				} else if waits && !wrote {
					fifo
						.writer
						.write_all(b" TAIL\nNEXT\n")
						.expect("write the rest of the line and the next line");
					wrote = true;
				} else if Instant::now() > deadline {
					return (None, restored);
				} else {
					std::thread::sleep(Duration::from_millis(1));
				}
			},
		}
	}
	filler.join().expect("the filler");
	(Some(String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned()), restored)
}

/// A drain handed to an image goes on in the shell restored from it, on the
/// same host pipe: the restored drain reads the rest of the refused line,
/// and the next `read` gets the next line. Here the imaged shell is dropped
/// before the restore, in the same process, and the restored shell gets the
/// same pipe as its standard input again. Failure caught: the drop of the
/// imaged shell cut its drain, which refused the pipe for the life of the
/// process, so the restored drain read end of input at once, and so did the
/// next `read`: it got nothing, and the rest of the line and the next line
/// were never read. Its control, the same run not restored, reads the next
/// line.
#[test]
fn a_drain_handed_to_an_image_goes_on_with_the_same_host_pipe() {
	super::read_runaway_kit::alone!();
	let (control, _) = handed_over(false);
	assert!(
		control.as_deref().is_some_and(|err| err.contains(TOO_LONG)
			&& err.contains("read=1\n")
			&& err.contains("next=[NEXT]\n")),
		"the control, not restored, did not refuse the line and read the next one, so the row \
		 proves nothing: {control:?}"
	);
	let (err, restored) = handed_over(true);
	assert!(restored, "precondition: the run was not restored while its drain waited: {err:?}");
	assert!(
		err.as_deref()
			.is_some_and(|err| err.contains("next=[NEXT]\n")),
		"the drain handed to the image did not go on with the same host pipe: the next read did not \
		 get the next line (stderr {err:?})"
	);
	assert!(
		err.as_deref()
			.is_some_and(|err| err.contains(TOO_LONG) && err.contains("read=1\n")),
		"the restored run did not report the refusal: {err:?}"
	);
}

/// The bash script of the rows of [`drain_across`] that read on after the
/// refused line: a `read` of the shell's standard input refuses a line past
/// [`SMALL_LIMIT`], `grab` starts with that input, and a second `read`
/// takes the next line.
const ACROSS: &str = "read -r v; echo \"read=$?\" >&2; PATH=/bin grab; echo \"grab=$?\" >&2; read \
                      -r w; echo \"next=[$w]\" >&2\n";

/// The bash script of the new standard input row: `. /dev/fd/7` of a
/// duplicate of the standard input refuses a line past [`SMALL_LIMIT`], and a
/// `read` of fd 7 takes the next line.
const ACROSS_DOT: &str =
	"exec 7<&0; . /dev/fd/7; echo \"dot=$?\" >&2; read -r v <&7; echo \"v=[$v]\" >&2\n";

/// What [`Across::NewStdin`] gives the restored shell as its standard input.
const NEW_STDIN: &[u8] = b"FIRST\nSECOND\n";

/// How [`drain_across`] takes its image once the drain waits on the empty
/// pipe.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Across {
	/// No image: the control.
	NotImaged,
	/// The shell is imaged and kept, suspended, beside the shell restored
	/// from the image in this process ([`Rig::snapshot_kept`]); it never
	/// steps again, and it is dropped at the end.
	Kept,
	/// [`Across::Kept`], and once the restored drain waits, the kept shell
	/// steps (it runs on) and is dropped.
	KeptRunsOn,
	/// The shell is imaged and dropped; the first restore fails after it
	/// applied the image, and a second restore from the same store runs
	/// ([`Rig::snapshot_failing_once`]).
	FailedFirst,
	/// The shell is imaged, dropped and restored with a new standard input,
	/// a regular file that holds [`NEW_STDIN`]; nothing more comes on the
	/// pipe.
	NewStdin,
}

/// What [`drain_across`] saw.
struct Seen {
	/// The shell's stderr; `None` when it waited with nothing left to wake
	/// it, or parked ([`Seen::parked`]).
	err:    Option<String>,
	/// The image was taken as asked (and for [`Across::FailedFirst`], its
	/// first restore failed).
	taken:  bool,
	/// The starts of `grab`.
	grabs:  usize,
	/// The shell waited to start `grab` with the drain over: the pipe held
	/// only the line after the refused one, and nothing would wake it.
	parked: bool,
}

/// Run `script` on a fake host whose engine keeps at most [`SMALL_LIMIT`]
/// bytes in one read, and whose standard input is one descriptor of a named
/// pipe (each time the shell asks for it, a duplicate of that descriptor):
/// the filler passes the limit. Once the drain waits on the empty pipe,
/// `how` takes the image; then `tail` comes (the rest of the line and the
/// next line). `/bin/grab` is a program that reads nothing and exits 0.
fn drain_across(script: &str, how: Across, tail: &[u8]) -> Seen {
	use std::{
		sync::{
			Arc, Mutex,
			atomic::{AtomicUsize, Ordering},
		},
		task::{Context, Waker},
	};

	use crate::{
		bash::{Budget, Cx, EngineConfig, ModeId, Script, ShellInit, SpawnSpec},
		testkit::{
			FakeHost, MemFs, Rig,
			fault::skeleton_init,
			run::{Stop, advance_or_blocked},
		},
	};
	let dir = tempfile::tempdir().expect("temp dir");
	let mut fifo = Fifo::new(dir.path(), "stdin");
	let first = std::fs::File::options()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&fifo.path)
		.expect("open the fifo for the shell");
	let stdin = Arc::new(Mutex::new(first));
	let given = Arc::clone(&stdin);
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
		.with_stdin_file(move || {
			let file = given.lock().ok()?.try_clone().ok()?;
			Some(Box::new(crate::sys::StdFile::new(file)) as Box<dyn crate::bash::fs::File>)
		});
	let init = ShellInit { mode: ModeId::Bash, argv0: "bash".into(), ..skeleton_init(&[]) };
	let cfg = EngineConfig { input_limit: SMALL_LIMIT, ..EngineConfig::default() };
	let mut rig = Rig::with_config(host, init, cfg);
	let id = rig
		.shell()
		.submit(Script::command(script.as_bytes().to_vec()));
	let mut writer = fifo
		.writer
		.try_clone()
		.expect("a second writer of the fifo");
	let filler = std::thread::spawn(move || fill(&mut writer, PAST_LIMIT));
	// What the pipe holds once the drain took the rest of the refused line.
	let next_len = tail.len() - tail.iter().position(|&b| b == b'\n').map_or(0, |at| at + 1);
	let mut seen = Seen { err: None, taken: how == Across::NotImaged, grabs: 0, parked: false };
	let mut kept = None;
	let (mut imaged, mut ran_on, mut wrote) = (false, false, false);
	let deadline = Instant::now() + Duration::from_secs(60);
	let done = loop {
		let (shell, host, store) = rig.parts();
		match advance_or_blocked(shell, host, store, id, Budget::default()) {
			Stop::Done(_) => break true,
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
				// Every filler byte read: the limit has been met, and the
				// drain waits on the empty pipe.
				let waits = filler.is_finished() && fifo.unread() == 0;
				if waits && how != Across::NotImaged && !imaged {
					imaged = true;
					match how {
						Across::Kept | Across::KeptRunsOn => {
							kept = Some(rig.snapshot_kept());
							seen.taken = true;
						},
						Across::FailedFirst => seen.taken = rig.snapshot_failing_once().is_some(),
						Across::NewStdin => {
							let path = dir.path().join("new-stdin");
							std::fs::write(&path, NEW_STDIN).expect("write the new standard input");
							*stdin.lock().expect("the standard input") =
								std::fs::File::open(&path).expect("open the new standard input");
							rig.snapshot();
							seen.taken = true;
							wrote = true;
						},
						Across::NotImaged => {},
					}
				} else if waits && how == Across::KeptRunsOn && !ran_on {
					// The restored drain waits: the kept shell runs on, then
					// goes.
					ran_on = true;
					if let Some((mut source, mut store)) = kept.take() {
						let _ = source
							.step(&mut Cx { host: &mut rig.host, store: &mut store }, Budget::default());
						drop(source);
					}
				} else if waits && !wrote {
					fifo
						.writer
						.write_all(tail)
						.expect("write the rest of the line and the next line");
					wrote = true;
				} else if wrote
					&& script.contains("grab")
					&& fifo.unread() == next_len
					&& grabs.load(Ordering::Relaxed) == 0
				{
					seen.parked = true;
					break false;
				} else if Instant::now() > deadline {
					break false;
				} else {
					std::thread::sleep(Duration::from_millis(1));
				}
			},
		}
	};
	filler.join().expect("the filler");
	if done {
		seen.err = Some(String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned());
	}
	seen.grabs = grabs.load(Ordering::Relaxed);
	drop(kept);
	seen
}

/// The control of the rows of [`drain_across`] that read on: not imaged,
/// the run refuses the line, starts `grab` and reads the next line.
fn across_control() {
	let control = drain_across(ACROSS, Across::NotImaged, b" TAIL\nNEXT\n");
	assert!(
		control.grabs == 1
			&& control
				.err
				.as_deref()
				.is_some_and(|err| err.contains(TOO_LONG)
					&& err.contains("read=1\n")
					&& err.contains("grab=0\n")
					&& err.contains("next=[NEXT]\n")),
		"the control, not imaged, did not refuse the line, start `grab` and read the next line, so \
		 the row proves nothing: grab started {} times, stderr {:?}",
		control.grabs,
		control.err
	);
}

/// A shell kept after its image, suspended, leaves the drain it handed to
/// the image to the shell restored from it in the same process: once the
/// restored drain ends, a program the restored shell starts on the stream
/// starts, and the next `read` gets the next line. Failure caught: the
/// restore added a second hold of the stream beside the kept shell's, so
/// when the restored drain ended, the kept shell's hold still said a drain
/// ran, and `grab` waited for it for good (it would start only once the
/// kept shell went). Its control, the same run not imaged, starts `grab`
/// and reads the next line.
#[test]
fn a_kept_source_shell_leaves_the_restored_drain_s_stream_to_it() {
	super::read_runaway_kit::alone!();
	across_control();
	let seen = drain_across(ACROSS, Across::Kept, b" TAIL\nNEXT\n");
	assert!(
		seen.taken,
		"precondition: the run was not imaged while its drain waited: {:?}",
		seen.err
	);
	assert!(
		!seen.parked,
		"`grab` never started: the restored drain had ended, and the restored shell waited for the \
		 kept shell's drain of the same stream"
	);
	assert!(
		seen.grabs == 1
			&& seen
				.err
				.as_deref()
				.is_some_and(|err| err.contains("grab=0\n") && err.contains("next=[NEXT]\n")),
		"the restored run did not start `grab` and read the next line: grab started {} times, \
		 stderr {:?}",
		seen.grabs,
		seen.err
	);
}

/// A shell kept after its image that runs on once the shell restored from
/// it goes on with the drain, and then goes, cuts nothing: the restored
/// drain reads the rest of the line and the next `read` gets the next line.
/// Failure caught: the kept shell took its drain back when it stepped, so
/// its drop cut the stream the restored drain read (a named pipe is
/// refused for the life of the process), and the restored drain and the
/// next `read` read end of input: the next line was never read.
#[test]
fn a_kept_source_shell_that_runs_on_cuts_no_stream_of_the_restored_drain() {
	super::read_runaway_kit::alone!();
	across_control();
	let seen = drain_across(ACROSS, Across::KeptRunsOn, b" TAIL\nNEXT\n");
	assert!(
		seen.taken,
		"precondition: the run was not imaged while its drain waited: {:?}",
		seen.err
	);
	assert!(
		seen
			.err
			.as_deref()
			.is_some_and(|err| err.contains("next=[NEXT]\n")),
		"the kept shell, run on and dropped, cut the stream of the restored drain: the next read \
		 did not get the next line (stderr {:?}, grab started {} times)",
		seen.err,
		seen.grabs
	);
}

/// A restore that fails after it applied the image takes no hold of the
/// stream it could cut: a second restore from the same store goes on with
/// the drain, and the next `read` gets the next line. Here the store fails
/// the delete of the frames blob (a transient backend error). Failure
/// caught: the failed restore had taken the drain's hold, and the drop of
/// the shell it built cut the stream (a named pipe is refused for the life
/// of the process), so the second restore's drain and the next `read` read
/// end of input.
#[test]
fn a_failed_restore_leaves_the_drain_to_the_next_restore() {
	super::read_runaway_kit::alone!();
	across_control();
	let seen = drain_across(ACROSS, Across::FailedFirst, b" TAIL\nNEXT\n");
	assert!(
		seen.taken,
		"precondition: the run was not imaged while its drain waited, or its first restore did not \
		 fail: {:?}",
		seen.err
	);
	assert!(
		seen
			.err
			.as_deref()
			.is_some_and(|err| err.contains("next=[NEXT]\n")),
		"the failed restore cut the stream of the drain: after the second restore, the next read \
		 did not get the next line (stderr {:?})",
		seen.err
	);
}

/// A drain restored onto another stream than the one it drained drops
/// nothing of that stream. Here the run refuses a line of `. /dev/fd/7`,
/// fd 7 a duplicate of the standard input, and is restored with a new
/// standard input, a file that holds `FIRST` and `SECOND`; fd 7 then reads
/// the new input. The `read` of fd 7 after the refusal gets `FIRST`.
/// Failure caught: the restore went on with the drain on the new stream, so
/// it dropped `FIRST` as the rest of the refused line, and the `read` got
/// `SECOND`. Its control, not imaged, with ` TAIL` and `FIRST` to come on
/// the pipe, reads `FIRST`.
#[test]
fn a_drain_restored_onto_a_new_stream_drops_nothing_of_it() {
	super::read_runaway_kit::alone!();
	let control = drain_across(ACROSS_DOT, Across::NotImaged, b" TAIL\nFIRST\n");
	assert!(
		control
			.err
			.as_deref()
			.is_some_and(|err| err.contains(TOO_LONG) && err.contains("v=[FIRST]\n")),
		"the control, not imaged, did not refuse the line of `.` and read the next one, so the row \
		 proves nothing: {:?}",
		control.err
	);
	let seen = drain_across(ACROSS_DOT, Across::NewStdin, b"");
	assert!(
		seen.taken,
		"precondition: the run was not imaged while its drain waited: {:?}",
		seen.err
	);
	assert!(
		seen
			.err
			.as_deref()
			.is_some_and(|err| err.contains("v=[FIRST]\n")),
		"the restored drain dropped the first line of the new standard input: stderr {:?}",
		seen.err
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
