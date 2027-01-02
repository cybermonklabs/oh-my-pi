#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "`obash_support` is shared by the test binaries, and each uses part of it"
)]
//! What is left of a line the shell refused for passing the input limit
//! (`EngineConfig::input_limit`) reaches no reader. The reader that meets
//! the limit reads the rest of that line up to its delimiter and drops it
//! (`probe::drain`) before it reports the refusal, so the next reader of the
//! input, in the shell or in a program it starts, starts at the next line,
//! as after a line bash read whole. Before, the unread rest stayed in the
//! stream, and the next reader took it as its own: the script parser ran
//! the end of a refused `#` comment as a command.
//!
//! Each row puts text on the refused line after the limit (`TAIL`, or a
//! command after a `#`) and, where a reader follows, a line after it
//! (`NEXT`): the first must never be read or run, and the second must reach
//! the next reader whole. A drain that stops short fails the first; one that
//! reads on past its line fails the second.
//!
//! Two routes give a second descriptor for the same input: a redirection of
//! `/dev/fd/N` (`exec 3</dev/fd/0`) installs the SAME object on the new
//! descriptor, and zsh's `sysopen -u 3 /dev/fd/0` makes a DUPLICATE, a new
//! object that shares the stream (`FdRef::dup`). On a regular file a seek
//! can hide a miss, as the duplicates share the kernel's file position; on
//! a pipe or a socket nothing can be seeked, so those rows run over them as
//! well as over a file.
//!
//! The bash `read` case and its control are rows of `process_input_limit`.
//! Each row here drives a real `obash`, the one built with omp-shell's
//! `test-support` feature at a 256 KiB limit (`obash_small`), as the default
//! limit, 256 MiB, takes a read of a pipe a byte at a time for minutes. Each
//! row carries its own control: the
//! same shape with a short line delivers what follows, so a row cannot pass
//! by failing everything. A pipe or socket feed is written by a thread of
//! this test and ends with a broken pipe once the shell is gone.
#![cfg(target_os = "linux")]

mod obash_support;

use std::{
	ffi::OsStr,
	fs,
	io::Write,
	os::{
		fd::OwnedFd,
		unix::{net::UnixStream, process::CommandExt as _},
	},
	path::{Path, PathBuf},
	process::{Command, Stdio},
	time::{Duration, Instant},
};

use crate::obash_support::{
	SMALL_LIMIT, SMALL_REFUSED, command, finish, obash_small, obash_test_support_path,
	with_small_limit,
};

/// One byte past the rows' input limit ([`SMALL_LIMIT`]).
const PAST_LIMIT: usize = SMALL_LIMIT + 1;

/// The time after which a run is killed: a run that never ends. A `read` of
/// a pipe takes a byte per read (bash's `read` does too: nothing past the
/// line may be taken): 256 MiB that way took 337 s on the CI's ubuntu runner
/// (`drain_cost`, run 52632721436), about 1.3 s per MiB, and under gVisor
/// the pipe rows of `process_input_pin` took up to 3782 s for 256 MiB, about
/// 15 s per MiB (sami-checks run 52701968361). It is past
/// [`CUT_DEADLINE`] + [`CUT_GRACE`], the longest a run here waits on
/// purpose, and the nextest bound of a row (`.config/nextest.toml`, 240 s)
/// is past it, so a run that never ends fails here.
const KILL_AFTER: Duration = Duration::from_secs(120);

/// What the shell says when it refuses an input.
const REFUSED: &str = SMALL_REFUSED;

/// How the shell's standard input is fed.
#[derive(Clone, Copy, Debug)]
enum Feed {
	/// The input file itself: seekable, the shell reads ahead and gives back.
	File,
	/// A pipe this test writes the input file into: nothing can be seeked,
	/// and a duplicate shares the stream only through the shell.
	Pipe,
	/// One end of a socket pair this test writes the input file into.
	Socket,
}

/// Both feeds, for the rows whose answer must not depend on a seek.
const BOTH: [Feed; 2] = [Feed::File, Feed::Pipe];

/// A file in `dir` of `lead`, then `bytes` bytes of `b'x'`, then `tail`.
fn input(dir: &Path, name: &str, lead: &[u8], bytes: usize, tail: &[u8]) -> PathBuf {
	let path = dir.join(name);
	let mut file = fs::File::create(&path).expect("create the input file");
	file.write_all(lead).expect("write the lead");
	let piece = vec![b'x'; 1 << 20];
	let mut left = bytes;
	while left > 0 {
		let take = left.min(piece.len());
		file.write_all(&piece[..take]).expect("write the filler");
		left -= take;
	}
	file.write_all(tail).expect("write the tail");
	file.sync_all().expect("flush the input file");
	path
}

/// A script file in `dir`.
fn script(dir: &Path, name: &str, text: &str) -> PathBuf {
	let path = dir.join(name);
	fs::write(&path, text).expect("write the script");
	path
}

/// What one run printed, and its exit status.
struct Ran {
	stdout: String,
	stderr: String,
	code:   Option<i32>,
}

/// Run `obash` (as zsh when `zsh`) with `args`, its standard input fed from
/// the file `stdin` by `feed`.
fn run(zsh: bool, args: &[&OsStr], stdin: &Path, feed: Feed) -> Ran {
	let mut command = obash_small();
	if zsh {
		command.arg0("zsh");
	}
	command.args(args);
	run_fed(command, stdin, feed)
}

/// Run `command` to its end, stdout and stderr captured, its standard
/// input fed from the file `stdin` by `feed`.
fn run_fed(mut command: Command, stdin: &Path, feed: Feed) -> Ran {
	command.stdout(Stdio::piped()).stderr(Stdio::piped());
	let mut socket = None;
	match feed {
		Feed::File => {
			command.stdin(Stdio::from(fs::File::open(stdin).expect("open the input file")));
		},
		Feed::Pipe => {
			command.stdin(Stdio::piped());
		},
		Feed::Socket => {
			let (ours, theirs) = UnixStream::pair().expect("socket pair");
			command.stdin(Stdio::from(OwnedFd::from(theirs)));
			socket = Some(ours);
		},
	}
	let mut child = command.spawn().expect("spawn");
	// The child's end of a socket stays open in `command` until it is
	// dropped: the feed would never see the shell go.
	drop(command);
	let sink: Option<Box<dyn Write + Send>> = match (child.stdin.take(), socket) {
		(Some(pipe), _) => Some(Box::new(pipe)),
		(None, Some(socket)) => Some(Box::new(socket)),
		(None, None) => None,
	};
	let writer = sink.map(|mut sink| {
		let path = stdin.to_owned();
		std::thread::spawn(move || {
			let mut file = fs::File::open(path).expect("open the input file");
			// A broken pipe ends the copy: the shell stopped reading and exited.
			let _ = std::io::copy(&mut file, &mut sink);
		})
	});
	let out = finish(child, KILL_AFTER);
	if let Some(writer) = writer {
		writer.join().expect("the feed thread");
	}
	Ran {
		stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
		stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
		code:   out.status.code(),
	}
}

/// What follows the filler of every refused line here: the rest of that
/// line (`TAIL`, which no reader may get) and the line after it (`NEXT`,
/// which the next reader must get).
const AFTER: &[u8] = b" ; echo TAIL\necho NEXT\n";

/// A builtin of a `-s` script that reads the script's own standard input and
/// is refused leaves nothing of its line for the parser: no `TAIL`, the
/// limit reported, and the parser goes on at the next line (`NEXT`). Its
/// control, with a short line, reaches `NEXT` too.
fn refused_read_runs_nothing_after_it(zsh: bool, lead: &[u8], feeds: &[Feed]) {
	let dir = tempfile::tempdir().expect("temp dir");
	let small = input(dir.path(), "small", lead, 16, AFTER);
	let big = input(dir.path(), "big", lead, PAST_LIMIT, AFTER);
	for &feed in feeds {
		let ok = run(zsh, &[OsStr::new("-s")], &small, feed);
		assert!(
			ok.stdout.contains("NEXT"),
			"{feed:?}: the control did not reach the next line, so the row proves nothing: stdout \
			 {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = run(zsh, &[OsStr::new("-s")], &big, feed);
		assert!(
			!ran.stdout.contains("TAIL"),
			"{feed:?}: the refused line's tail ran: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			!ran.stderr.contains("command not found"),
			"{feed:?}: the refused bytes ran as a command: stderr {:?}",
			ran.stderr
		);
		assert!(
			ran.stderr.contains(REFUSED),
			"{feed:?}: the limit was not reported: stderr {:?}",
			ran.stderr
		);
		assert!(
			ran.stdout.contains("NEXT"),
			"{feed:?}: the parser did not go on at the next line: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
	}
}

/// zsh's `read` takes the same route through its own builtin.
#[test]
fn a_refused_zsh_read_leaves_nothing_for_the_script() {
	refused_read_runs_nothing_after_it(true, b"read -r v\n", &[Feed::File]);
}

/// `mapfile` reads whole lines of standard input.
#[test]
fn a_refused_mapfile_leaves_nothing_for_the_script() {
	refused_read_runs_nothing_after_it(false, b"mapfile -n 1 a\n", &[Feed::File]);
}

/// `. /dev/stdin` reads the parser's own object in one go.
#[test]
fn a_refused_dot_of_dev_stdin_leaves_nothing_for_the_script() {
	refused_read_runs_nothing_after_it(false, b". /dev/stdin\n", &BOTH);
}

/// A redirection of `/dev/fd/0` made BEFORE the refused read installs the
/// parser's own input object on fd 3: `. /dev/fd/3` is refused, and the
/// parser, reading fd 0, goes on at the next line. The same object is read
/// both ways, so this route holds whatever `dup` does; the duplicate rows
/// below are the ones that test `dup`.
#[test]
fn a_redirection_of_the_input_made_before_the_refusal_leaves_nothing_for_the_parser() {
	refused_read_runs_nothing_after_it(false, b"exec 3</dev/fd/0\n. /dev/fd/3\n", &BOTH);
}

/// zsh's `sysopen -u 3 /dev/fd/0`: a duplicate of the parser's input, made
/// BEFORE the refused read. `. /dev/fd/3` is refused, and the parser reads
/// fd 0, which shares the stream: the drain through fd 3 moved it past the
/// line.
#[test]
fn a_duplicate_made_before_the_refusal_leaves_nothing_for_the_parser() {
	refused_read_runs_nothing_after_it(
		true,
		b"zmodload zsh/system\nsysopen -r -u 3 /dev/fd/0\n. /dev/fd/3\n",
		&BOTH,
	);
}

/// Run the script file `text` (as zsh when `zsh`) with standard input
/// `data` (by each feed), and check that no `TAIL` came out, the limit was
/// reported, a later reader got the next line (`NEXT`) and the script ran
/// to its end (`DONE`). `control` is the same script with a short input,
/// which must reach `NEXT` too, so the readers after the refusal do read.
fn refused_stdin_reaches_no_later_reader(zsh: bool, name: &str, text: &str, control: &str) {
	let dir = tempfile::tempdir().expect("temp dir");
	let main = script(dir.path(), &format!("{name}.sh"), text);
	let check = script(dir.path(), &format!("{name}-control.sh"), control);
	let small = input(dir.path(), "small", b"", 16, AFTER);
	let big = input(dir.path(), "big", b"", PAST_LIMIT, AFTER);
	for feed in BOTH {
		let ok = run(zsh, &[check.as_os_str()], &small, feed);
		assert!(
			ok.stdout.contains("NEXT"),
			"{feed:?}: the control did not reach the next line, so the row proves nothing: stdout \
			 {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = run(zsh, &[main.as_os_str()], &big, feed);
		assert!(
			!ran.stdout.contains("TAIL"),
			"{feed:?}: a later reader got the refused line's tail: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			ran.stderr.contains(REFUSED),
			"{feed:?}: the limit was not reported: stderr {:?}",
			ran.stderr
		);
		assert!(
			ran.stdout.contains("NEXT"),
			"{feed:?}: the later reader did not get the next line: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			ran.stdout.contains("DONE"),
			"{feed:?}: the script stopped at the refusal, so its later readers never read: stdout \
			 {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
	}
}

/// A duplicate made BEFORE the refusal, read by a builtin: zsh's `sysopen`
/// duplicates fd 0 on fd 3, `. /dev/fd/3` is refused, then `. /dev/stdin`
/// reads the original, which shares the stream the drain moved.
#[test]
fn a_duplicate_made_before_the_refusal_reads_on_from_the_next_line() {
	refused_stdin_reaches_no_later_reader(
		true,
		"dup-before",
		"zmodload zsh/system\nsysopen -r -u 3 /dev/fd/0\n. /dev/fd/3\n. /dev/stdin\necho DONE\n",
		"zmodload zsh/system\nsysopen -r -u 3 /dev/fd/0\nread -r v <&3\n. /dev/stdin\necho DONE\n",
	);
}

/// A duplicate made AFTER the refusal: `. /dev/stdin` is refused, then
/// zsh's `sysopen` duplicates fd 0 on fd 3 and `. /dev/fd/3` reads it.
#[test]
fn a_duplicate_made_after_the_refusal_reads_on_from_the_next_line() {
	refused_stdin_reaches_no_later_reader(
		true,
		"dup-after",
		"zmodload zsh/system\n. /dev/stdin\nsysopen -r -u 3 /dev/fd/0\n. /dev/fd/3\necho DONE\n",
		"zmodload zsh/system\nread -r v\nsysopen -r -u 3 /dev/fd/0\n. /dev/fd/3\necho DONE\n",
	);
}

/// A native child that inherits the refused standard input, here `dash`
/// through `/bin/sh`, gets the next line and nothing of the refused one.
#[test]
fn a_native_child_that_inherits_a_refused_input_reads_from_the_next_line() {
	refused_stdin_reaches_no_later_reader(
		false,
		"native-inherit-dash",
		". /dev/stdin\n/bin/sh -c 'exec cat'\necho DONE\n",
		"read -r v\n/bin/sh -c 'exec cat'\necho DONE\n",
	);
}

/// A native child fed by the pump from a pipeline gets the next line and
/// nothing of the refused one: the pump reads the object after the drain.
#[test]
fn a_native_child_pumped_from_a_refused_pipe_reads_from_the_next_line() {
	let dir = tempfile::tempdir().expect("temp dir");
	let small = input(dir.path(), "small", b"", 16, AFTER);
	let big = input(dir.path(), "big", b"", PAST_LIMIT, AFTER);
	let control = script(
		dir.path(),
		"pumped-control.sh",
		&format!("cat {} | {{ read -r v; /bin/cat; echo DONE; }}\n", small.display()),
	);
	let main = script(
		dir.path(),
		"pumped.sh",
		&format!("cat {} | {{ . /dev/stdin; /bin/cat; echo DONE; }}\n", big.display()),
	);
	let null = dir.path().join("null");
	fs::write(&null, b"").expect("write the empty input");
	let ok = run(false, &[control.as_os_str()], &null, Feed::File);
	assert!(
		ok.stdout.contains("NEXT"),
		"the control's child did not get the rest of the pipe, so the row proves nothing: stdout \
		 {:?} stderr {:?}",
		ok.stdout,
		ok.stderr
	);
	let ran = run(false, &[main.as_os_str()], &null, Feed::File);
	assert!(
		!ran.stdout.contains("TAIL"),
		"the pump handed the refused line's tail to the child: stdout {:?} stderr {:?}",
		ran.stdout,
		ran.stderr
	);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: stderr {:?}", ran.stderr);
	assert!(
		ran.stdout.contains("NEXT") && ran.stdout.contains("DONE"),
		"the child did not get the next line, or the group stopped at the refusal: stdout {:?}",
		ran.stdout
	);
}

/// The interactive prompt reports a line past the limit and ends with
/// status 1, as a failed read of the terminal does, in both dialects. Before
/// the repair the limit reached the prompt as an ordinary end of input, and
/// the shell exited 0 in silence. The control, a short line, still runs and
/// exits 0.
#[test]
fn the_prompt_reports_a_line_past_the_limit() {
	let dir = tempfile::tempdir().expect("temp dir");
	let small = input(dir.path(), "small", b"echo SHORT", 0, b"\n");
	let big = input(dir.path(), "big", b"", PAST_LIMIT, b"\necho TAIL\n");
	for (zsh, args) in [(false, ["--norc", "-i", "-s"]), (true, ["-f", "-i", "-s"])] {
		let args: Vec<&OsStr> = args.iter().map(OsStr::new).collect();
		let shell = if zsh { "zsh" } else { "bash" };
		let ok = run(zsh, &args, &small, Feed::File);
		assert!(
			ok.stdout.contains("SHORT") && ok.code == Some(0),
			"{shell}: the short line did not run, so the row proves nothing: code {:?} stdout {:?} \
			 stderr {:?}",
			ok.code,
			ok.stdout,
			ok.stderr
		);
		let ran = run(zsh, &args, &big, Feed::File);
		assert!(
			ran.stderr.contains(REFUSED),
			"{shell}: the prompt said nothing about the limit: code {:?} stderr {:?}",
			ran.code,
			ran.stderr
		);
		assert_eq!(
			ran.code,
			Some(1),
			"{shell}: status after the refused line; stderr {:?}",
			ran.stderr
		);
		assert!(
			!ran.stdout.contains("TAIL"),
			"{shell}: the refused tail ran: stdout {:?}",
			ran.stdout
		);
	}
}

/// A FRESH open of a live named pipe after a refusal starts at the next
/// line: the drain read the rest of the refused line out of the pipe's one
/// queue before the refusal, so what the new descriptor reads is the line
/// after it. The writer holds the pipe open until the shell's fresh open is
/// in, so that open does not wait for a writer and the queue is still there.
#[test]
fn a_fresh_open_of_a_live_named_pipe_starts_at_the_next_line() {
	let dir = tempfile::tempdir().expect("temp dir");
	let fifo = dir.path().join("fifo");
	let opened = dir.path().join("opened");
	let made = std::process::Command::new("mkfifo")
		.arg(&fifo)
		.status()
		.expect("run mkfifo");
	assert!(made.success(), "mkfifo failed");
	let main = script(
		dir.path(),
		"fifo.sh",
		&format!(
			"exec 3<'{fifo}'\n. /dev/fd/3\necho same-handle-done\nexec 4<'{fifo}'\n: > '{opened}'\n. \
			 /dev/fd/4\n",
			fifo = fifo.display(),
			opened = opened.display()
		),
	);
	let writer = std::thread::spawn(move || {
		let mut pipe = fs::OpenOptions::new()
			.write(true)
			.open(&fifo)
			.expect("open the fifo to write");
		let piece = vec![b'x'; 1 << 20];
		let mut left = PAST_LIMIT;
		while left > 0 {
			let take = left.min(piece.len());
			if pipe.write_all(&piece[..take]).is_err() {
				return;
			}
			left -= take;
		}
		let _ = pipe.write_all(AFTER);
		let deadline = Instant::now() + KILL_AFTER;
		while !opened.exists() && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(5));
		}
	});
	let null = dir.path().join("null");
	fs::write(&null, b"").expect("write the empty input");
	let ran = run(false, &[main.as_os_str()], &null, Feed::File);
	writer.join().expect("the fifo writer");
	assert!(ran.stderr.contains(REFUSED), "the first read was not refused: stderr {:?}", ran.stderr);
	assert_eq!(
		ran.stdout, "same-handle-done\nNEXT\n",
		"a fresh open of the live pipe must read the line after the refused one and nothing of the \
		 refused one: stderr {:?}",
		ran.stderr
	);
}

/// The process that started the shell shares its standard input: a reader
/// after the shell (`{ obash -s; cat; } < input`) starts at the line after a
/// refused one, on a file (the drain gave back what it read past the line)
/// and on a pipe (the drain read a byte at a time, so it took nothing past
/// the line). Its control, with a short line, hands `cat` the same.
#[test]
fn a_reader_after_the_shell_starts_at_the_next_line() {
	let dir = tempfile::tempdir().expect("temp dir");
	// `exit` ends the shell before its parser reaches the line after the
	// read: what is left is the reader's, not the script's.
	let small = input(dir.path(), "small", b"read -r v; exit\n", 16, AFTER);
	let big = input(dir.path(), "big", b"read -r v; exit\n", PAST_LIMIT, AFTER);
	let after = |stdin: &Path, feed: Feed| {
		let mut command = command("/bin/sh");
		command.args(["-c", "\"$0\" -s; cat", obash_test_support_path()]);
		with_small_limit(&mut command);
		run_fed(command, stdin, feed)
	};
	for feed in BOTH {
		let ok = after(&small, feed);
		assert!(
			ok.stdout.contains("echo NEXT"),
			"{feed:?}: the control's reader after the shell did not get the next line, so the row \
			 proves nothing: stdout {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = after(&big, feed);
		assert!(
			ran.stderr.contains(REFUSED),
			"{feed:?}: the limit was not reported: {:?}",
			ran.stderr
		);
		assert!(
			!ran.stdout.contains("TAIL"),
			"{feed:?}: the reader after the shell got the refused line's tail: stdout {:?} stderr \
			 {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			ran.stdout.contains("echo NEXT"),
			"{feed:?}: the reader after the shell did not get the next line: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
	}
}

/// What a refused line ends with, on the line itself: the text after the
/// limit, which a reader that starts in the middle of the line runs as a
/// command of its own.
const CANARY: &[u8] = b" ; printf 'SAME_LINE_CANARY\\n'\n";

/// What that text prints when it runs.
const CANARY_RAN: &str = "SAME_LINE_CANARY";

/// Run `text` (bash) with an input whose FIRST line passes the limit and
/// ends with [`CANARY`] after a `#`, so the bytes past the limit are a
/// command only to a reader that starts inside the line. No reader, in the
/// shell or started by it, may run it.
///
/// Its control is the same script with a SHORT first line that starts with
/// `: ` instead of `#`: the whole line reads, so whatever reads it runs the
/// canary. Without the control a row would pass against a shell that
/// refused everything.
fn no_reader_runs_the_canary(zsh: bool, name: &str, text: &str, feeds: &[Feed]) {
	let dir = tempfile::tempdir().expect("temp dir");
	let main = script(dir.path(), &format!("{name}.sh"), text);
	let small = input(dir.path(), "small", b": ", 16, CANARY);
	let big = input(dir.path(), "big", b"#", PAST_LIMIT, CANARY);
	for &feed in feeds {
		let ok = run(zsh, &[main.as_os_str()], &small, feed);
		assert!(
			ok.stdout.contains(CANARY_RAN),
			"{name} {feed:?}: the control never reached the end of its short line, so the row proves \
			 nothing: stdout {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = run(zsh, &[main.as_os_str()], &big, feed);
		assert!(
			!ran.stdout.contains(CANARY_RAN),
			"{name} {feed:?}: the text past the limit ran: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			ran.stderr.contains(REFUSED),
			"{name} {feed:?}: the limit was not reported: stderr {:?}",
			ran.stderr
		);
		assert!(
			!ran.stderr.contains("command not found"),
			"{name} {feed:?}: the refused bytes ran as a command: stderr {:?}",
			ran.stderr
		);
	}
}

/// The shell's own next read of the input it refused runs nothing of the
/// line: the drain dropped the rest of it, and what the shell reads next
/// is the line after.
#[test]
fn the_shell_itself_runs_nothing_of_a_refused_line() {
	no_reader_runs_the_canary(
		false,
		"canary-shell",
		". /dev/stdin; echo REFUSE=$?; . /dev/stdin; echo NEXT=$?\n",
		&BOTH,
	);
}

/// A native child started after the refusal, with the shell's own standard
/// input: it reads the stream through the pump, which gives it nothing of
/// the refused line.
#[test]
fn a_child_after_a_refusal_runs_nothing_of_the_line() {
	no_reader_runs_the_canary(
		false,
		"canary-child",
		". /dev/stdin; echo REFUSE=$?; /bin/sh -s; echo CHILD=$?\n",
		&[Feed::File, Feed::Pipe, Feed::Socket],
	);
}

/// A child reading a DUPLICATE of the input made before the refusal
/// (`exec 3<&0`, the descriptor the shell refused on): the duplicate is the
/// same stream, so it holds the same refusal.
#[test]
fn a_child_on_a_duplicate_made_before_the_refusal_runs_nothing_of_the_line() {
	no_reader_runs_the_canary(
		false,
		"canary-dup",
		"exec 3<&0\n. /dev/stdin; echo REFUSE=$?; /bin/sh -s <&3; echo CHILD=$?\n",
		&BOTH,
	);
}

/// Each half in a subshell of its own: the refusal is the stream's, not the
/// shell process's, so the second subshell runs nothing of the line either.
#[test]
fn a_subshell_after_a_refusal_runs_nothing_of_the_line() {
	no_reader_runs_the_canary(
		false,
		"canary-subshell",
		"(. /dev/stdin; echo REFUSE=$?)\n(. /dev/stdin; echo NEXT=$?)\n",
		&BOTH,
	);
}

/// The input reaching the refusing shell through a pipeline of the shell's
/// own (an engine pipe, no host descriptor): the stage after the refusal is
/// a native child fed by the pump.
#[test]
fn a_pumped_child_after_a_refusal_runs_nothing_of_the_line() {
	let dir = tempfile::tempdir().expect("temp dir");
	let small = input(dir.path(), "small", b": ", 16, CANARY);
	let big = input(dir.path(), "big", b"#", PAST_LIMIT, CANARY);
	let null = dir.path().join("null");
	fs::write(&null, b"").expect("write the empty input");
	let piped = |source: &Path, name: &str| {
		let text = format!(
			"/bin/cat {} | {{ . /dev/stdin; echo REFUSE=$?; /bin/sh -s; echo CHILD=$?; }}\n",
			source.display()
		);
		let path = script(dir.path(), name, &text);
		run(false, &[path.as_os_str()], &null, Feed::File)
	};
	let ok = piped(&small, "canary-pumped-control.sh");
	assert!(
		ok.stdout.contains(CANARY_RAN),
		"the control never reached the end of its short line, so the row proves nothing: stdout \
		 {:?} stderr {:?}",
		ok.stdout,
		ok.stderr
	);
	let ran = piped(&big, "canary-pumped.sh");
	assert!(
		!ran.stdout.contains(CANARY_RAN),
		"the text past the limit ran: stdout {:?} stderr {:?}",
		ran.stdout,
		ran.stderr
	);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: stderr {:?}", ran.stderr);
}

/// Run `code` with `obash -c`, started by `/bin/sh -c wrapper` (`$0` is the
/// obash binary, `$1` the code), standard input fed from `stdin` by `feed`.
fn under_sh(wrapper: &str, code: &str, stdin: &Path, feed: Feed) -> Ran {
	let mut command = command("/bin/sh");
	command.args(["-c", wrapper, obash_test_support_path(), code]);
	with_small_limit(&mut command);
	run_fed(command, stdin, feed)
}

/// [`no_reader_runs_the_canary`] for a shell started by `/bin/sh -c
/// wrapper` ([`under_sh`]).
fn no_reader_under_sh_runs_the_canary(name: &str, wrapper: &str, code: &str, feeds: &[Feed]) {
	let dir = tempfile::tempdir().expect("temp dir");
	let small = input(dir.path(), "small", b": ", 16, CANARY);
	let big = input(dir.path(), "big", b"#", PAST_LIMIT, CANARY);
	for &feed in feeds {
		let ok = under_sh(wrapper, code, &small, feed);
		assert!(
			ok.stdout.contains(CANARY_RAN),
			"{name} {feed:?}: the control never reached the end of its short line, so the row proves \
			 nothing: stdout {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = under_sh(wrapper, code, &big, feed);
		assert!(
			!ran.stdout.contains(CANARY_RAN),
			"{name} {feed:?}: the text past the limit ran: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			ran.stderr.contains(REFUSED),
			"{name} {feed:?}: the limit was not reported: stderr {:?}",
			ran.stderr
		);
	}
}

/// A descriptor the process that STARTED the shell opened and the shell
/// inherited on fd 3 (`exec 3<&0` before `exec obash`): the shell refuses
/// the read of it, and a child it starts with that descriptor runs nothing
/// of the line. The descriptor is no engine object of the shell's, only
/// the same host stream.
#[test]
fn a_child_on_a_preinherited_descriptor_runs_nothing_of_the_line() {
	no_reader_under_sh_runs_the_canary(
		"canary-preinherited",
		"exec 3<&0; exec \"$0\" -c \"$1\"",
		". /dev/fd/3; echo REFUSE=$?; /bin/sh -s <&3; echo CHILD=$?",
		&BOTH,
	);
}

/// A fresh open of the same pipe by its `/proc/PID/fd/0` name, made after
/// the refusal: a new open file description of the one pipe, which starts
/// after the refused line.
#[test]
fn a_reopen_of_the_input_through_proc_runs_nothing_of_the_line() {
	no_reader_under_sh_runs_the_canary(
		"canary-proc-reopen",
		"export REAL_PID=$$; exec \"$0\" -c \"$1\"",
		". /dev/stdin; echo REFUSE=$?; exec 3<\"/proc/$REAL_PID/fd/0\"; echo OPEN=$?; . /dev/fd/3; \
		 echo NEXT=$?",
		&[Feed::Pipe],
	);
}

/// zsh's `MULTIOS` input: `. /dev/stdin <&3 </dev/null` reads fd 3, then
/// the null device, through a pump of the shell's own. The refusal of that
/// read leaves nothing of the line for the next reader of fd 3.
#[test]
fn a_multios_input_after_a_refusal_runs_nothing_of_the_line() {
	no_reader_runs_the_canary(
		true,
		"canary-multios",
		"setopt MULTIOS\nexec 3<&0\n. /dev/stdin <&3 </dev/null; echo REFUSE=$?\n. /dev/fd/3; echo \
		 NEXT=$?\n",
		&BOTH,
	);
}

/// A child started BEFORE the refusal, with its own duplicate of the input,
/// held until the refusal is done (`proceed`): the drain ran before the
/// refusal, so what the child reads then starts after the refused line.
#[test]
fn a_child_started_before_the_refusal_runs_nothing_of_the_line() {
	let marks = tempfile::tempdir().expect("temp dir");
	let ready = marks.path().join("ready");
	let proceed = marks.path().join("proceed");
	// The script clears the marks first: the control's run leaves them.
	let text = format!(
		"rm -f '{ready}' '{proceed}'\nexec 3<&0\n/bin/sh -c 'printf ready > \"$0\"; while [ ! -e \
		 \"$1\" ]; do sleep 0.01; done; exec /bin/sh -s' '{ready}' '{proceed}' <&3 &\nwhile [ ! -e \
		 '{ready}' ]; do sleep 0.01; done\n. /dev/stdin; echo REFUSE=$?\n: > '{proceed}'\nwait; \
		 echo CHILD=$?\n",
		ready = ready.display(),
		proceed = proceed.display()
	);
	no_reader_runs_the_canary(false, "canary-prestarted", &text, &BOTH);
}

/// `read v` (no `-r`): a backslash before the newline continues the line,
/// so a line past the limit ends only at a newline no backslash escapes.
/// The limit counts what the line holds across its parts (`Line::held`),
/// so the parts are of `x`, which is held byte for byte. No part passes
/// the limit; the second one takes the line past it, and the third
/// physical line (`CONTINUATION_CANARY`) is still the same line: the drain
/// drops it, and the parser goes on at `DONE`. Its control, two parts of a
/// quarter of the limit each, reads the whole line into `v`: the canary is
/// data there too.
#[test]
fn a_refused_continued_line_runs_nothing_of_its_continuations() {
	let dir = tempfile::tempdir().expect("temp dir");
	let make = |name: &str, parts: &[usize]| {
		let path = dir.path().join(name);
		let mut out = std::io::BufWriter::new(fs::File::create(&path).expect("create the input"));
		out.write_all(b"read v; printf 'READ=%s LEN=%s\\n' \"$?\" \"${#v}\"\n")
			.expect("write the script line");
		let chunk = vec![b'x'; 1 << 20];
		for &len in parts {
			let mut left = len;
			while left > 0 {
				let take = left.min(chunk.len());
				out.write_all(&chunk[..take]).expect("write a part");
				left -= take;
			}
			out.write_all(b"\\\n").expect("write a continuation");
		}
		out.write_all(b"printf 'CONTINUATION_CANARY\\n'\nprintf 'DONE\\n'\n")
			.expect("write the tail");
		out.flush().expect("flush the input");
		path
	};
	let small = make("small", &[SMALL_LIMIT / 4, SMALL_LIMIT / 4]);
	let cross = make("cross", &[32 << 10, SMALL_LIMIT - (16 << 10)]);
	let ok = run(false, &[OsStr::new("-s")], &small, Feed::File);
	assert!(
		ok.stdout.contains("READ=0") && ok.stdout.contains("DONE"),
		"the control did not read its continued line and go on, so the row proves nothing: stdout \
		 {:?} stderr {:?}",
		ok.stdout,
		ok.stderr
	);
	let ran = run(false, &[OsStr::new("-s")], &cross, Feed::File);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: stderr {:?}", ran.stderr);
	assert!(
		!ran.stdout.contains("CONTINUATION_CANARY"),
		"a continuation of the refused line ran: stdout {:?} stderr {:?}",
		ran.stdout,
		ran.stderr
	);
	assert!(
		!ran.stderr.contains("command not found"),
		"the refused bytes ran as a command: stderr {:?}",
		ran.stderr
	);
	assert!(
		ran.stdout.contains("READ=1") && ran.stdout.contains("DONE"),
		"the refused read did not fail, or the parser did not go on at the next line: stdout {:?} \
		 stderr {:?}",
		ran.stdout,
		ran.stderr
	);
}

/// A `-s` script whose first line is `read` of the script's own standard
/// input, then the line that read takes: `escapes` pairs `\x`, then `tail`.
/// The line after it prints `NEXT`.
fn escaped_line(dir: &Path, name: &str, read: &str, escapes: usize, tail: &[u8]) -> PathBuf {
	let mut text = format!("{read}; printf 'READ=%s\\n' \"$?\"\n").into_bytes();
	text.extend_from_slice(&b"\\x".repeat(escapes));
	text.extend_from_slice(tail);
	text.extend_from_slice(b"printf 'NEXT\\n'\n");
	let path = dir.join(name);
	fs::write(&path, text).expect("write the input");
	path
}

/// `read -n N` (no `-r`) of a line of `\x` pairs: each character keeps its
/// byte and 4 for its escape (`Line::held`), so the N characters pass the
/// limit in 2N bytes, under the bound on bytes. The read stops at N
/// characters, inside the line: the refusal drops the rest of the line,
/// [`CANARY`] after more pairs, and the parser goes on at `NEXT`. Before,
/// `read` refused the line itself, past its input probe, and the parser ran
/// the rest of it. Its control, `read -n 3` of a short line of pairs, leaves
/// the rest of its line to the parser, which runs the canary: the canary is
/// where a reader that starts inside the line runs it.
#[test]
fn a_read_of_n_escaped_characters_past_the_limit_runs_nothing_of_its_line() {
	let dir = tempfile::tempdir().expect("temp dir");
	let n = SMALL_LIMIT / 3;
	let small = escaped_line(dir.path(), "small", "read -n 3 v", 16, CANARY);
	let big = escaped_line(dir.path(), "big", &format!("read -n {n} v"), n + 1000, CANARY);
	for feed in BOTH {
		let ok = run(false, &[OsStr::new("-s")], &small, feed);
		assert!(
			ok.stdout.contains("READ=0") && ok.stdout.contains(CANARY_RAN),
			"{feed:?}: the control's read did not leave the rest of its line to the parser, so the \
			 row proves nothing: stdout {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = run(false, &[OsStr::new("-s")], &big, feed);
		assert!(
			!ran.stdout.contains(CANARY_RAN),
			"{feed:?}: the rest of the refused line ran: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			ran.stderr.contains(REFUSED),
			"{feed:?}: the limit was not reported: {:?}",
			ran.stderr
		);
		assert!(
			!ran.stderr.contains("command not found"),
			"{feed:?}: the refused bytes ran as a command: stderr {:?}",
			ran.stderr
		);
		assert!(
			ran.stdout.contains("READ=1") && ran.stdout.contains("NEXT"),
			"{feed:?}: the refused read did not fail, or the parser did not go on at the next line: \
			 stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
	}
}

/// A timed `read` (no `-r`) of a pipe ends a part at each continued line,
/// so its deadline is checked between them. A line of `\x` pairs passes the
/// limit in what it keeps while its first part is under the bound on bytes,
/// and that part ends at the backslash and newline that continue the line:
/// the next physical line (`CONTINUATION_CANARY`) is still the same line.
/// The refusal drops it, and the parser goes on at `NEXT`. Before, the
/// parser ran it. Its control, a short line of pairs continued the same way,
/// reads both physical lines into `v`: the canary is data there.
#[test]
fn a_timed_read_of_escapes_past_the_limit_runs_nothing_of_its_continuations() {
	const CONTINUED: &[u8] = b"\\\nprintf 'CONTINUATION_CANARY\\n'\n";
	let dir = tempfile::tempdir().expect("temp dir");
	let small = escaped_line(dir.path(), "small", "read -t 60 v", 16, CONTINUED);
	let big = escaped_line(dir.path(), "big", "read -t 60 v", SMALL_LIMIT / 3, CONTINUED);
	let ok = run(false, &[OsStr::new("-s")], &small, Feed::Pipe);
	assert!(
		ok.stdout.contains("READ=0")
			&& ok.stdout.contains("NEXT")
			&& !ok.stdout.contains("CONTINUATION_CANARY"),
		"the control did not read its continued line and go on, so the row proves nothing: stdout \
		 {:?} stderr {:?}",
		ok.stdout,
		ok.stderr
	);
	let ran = run(false, &[OsStr::new("-s")], &big, Feed::Pipe);
	assert!(
		!ran.stdout.contains("CONTINUATION_CANARY"),
		"a continuation of the refused line ran: stdout {:?} stderr {:?}",
		ran.stdout,
		ran.stderr
	);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: stderr {:?}", ran.stderr);
	assert!(
		ran.stdout.contains("READ=1") && ran.stdout.contains("NEXT"),
		"the refused read did not fail, or the parser did not go on at the next line: stdout {:?} \
		 stderr {:?}",
		ran.stdout,
		ran.stderr
	);
}

/// The deadline of the `read -t` of the row below. The read takes the
/// refused line from a pipe a byte at a time, about 1.3 s per MiB on the
/// CI's ubuntu runner and up to about 15 s per MiB under gVisor
/// ([`KILL_AFTER`]), so about 4 s at most for the [`SMALL_LIMIT`]. The row's
/// precondition holds the limit to the first half of this deadline, so the
/// drain waits on the stalled pipe for the other half or more.
const CUT_DEADLINE: Duration = Duration::from_secs(24);

/// How long past its deadline the row's writer waits for the read to end
/// before it sends the rest of the line anyway: a drain the deadline did not
/// cut then reads that rest to the line's end, and the row fails at its
/// assertion, not at the run's bound ([`KILL_AFTER`] is past both).
const CUT_GRACE: Duration = Duration::from_secs(10);

const _: () = assert!(CUT_DEADLINE.as_secs() + CUT_GRACE.as_secs() < KILL_AFTER.as_secs());

/// A drain waits for the rest of the line it drops, and the read's deadline
/// (`read -t`, set as the read starts and kept over its parts) cuts it
/// there. The writer sends the limit + 1 bytes of one line as fast as the
/// shell takes them, with no newline, then holds the pipe open and sends
/// nothing: the read meets the limit long before its deadline
/// ([`CUT_DEADLINE`]), and its drain waits on the stalled pipe until the
/// deadline cuts it inside the line. The stream is then refused for good: a
/// child started after the read reads nothing, neither the rest of the
/// refused line (`TAIL`) nor the line after (`NEXT`), which the writer sends
/// only once the read has ended. Its control, a short line with no newline
/// read with a 3 s deadline, shows the same child does read the line the
/// writer sends after the read's: zsh's `-t` times only the wait for the
/// first byte, so that read ends at the line end the writer sends
/// [`CUT_GRACE`] past the deadline.
#[test]
fn a_drain_cut_by_its_deadline_leaves_nothing_for_a_child() {
	let dir = tempfile::tempdir().expect("temp dir");
	let read_done = dir.path().join("read-done");
	let text = format!(
		"rm -f '{done}'\nread -t \"$1\" -r v; print \"READ=$?\"\n: > '{done}'\n/bin/sh -c 'exec \
		 cat'\nprint DONE\n",
		done = read_done.display()
	);
	let main = script(dir.path(), "cut.zsh", &text);
	// The run, and how long after its start the writer had sent `bytes`
	// (`None`: the shell stopped reading first).
	let feed_run = |bytes: usize, deadline: Duration| {
		let mut command = obash_small();
		command
			.arg0("zsh")
			.arg(&main)
			.arg(deadline.as_secs().to_string())
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped());
		let start = Instant::now();
		let mut child = command.spawn().expect("spawn");
		let mut pipe = child.stdin.take().expect("the shell's standard input");
		let done = read_done.clone();
		let writer = std::thread::spawn(move || {
			let piece = vec![b'x'; 1 << 20];
			let mut left = bytes;
			while left > 0 {
				let take = left.min(piece.len());
				if pipe.write_all(&piece[..take]).is_err() {
					return None;
				}
				left -= take;
			}
			let fed = start.elapsed();
			let send_by = start + deadline + CUT_GRACE;
			while !done.exists() && Instant::now() < send_by {
				std::thread::sleep(Duration::from_millis(5));
			}
			let _ = pipe.write_all(AFTER);
			Some(fed)
		});
		let out = finish(child, KILL_AFTER);
		let fed = writer.join().expect("the feed thread");
		let ran = Ran {
			stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
			stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
			code:   out.status.code(),
		};
		(ran, fed)
	};
	let (ok, _) = feed_run(16, Duration::from_secs(3));
	assert!(
		ok.stdout.contains("NEXT") && ok.stdout.contains("DONE"),
		"the control's child did not read what the writer sent after the read, so the row proves \
		 nothing: stdout {:?} stderr {:?}",
		ok.stdout,
		ok.stderr
	);
	let (ran, fed) = feed_run(PAST_LIMIT, CUT_DEADLINE);
	assert!(
		fed.is_some_and(|fed| fed < CUT_DEADLINE / 2),
		"precondition: the limit came {fed:?} after the start, not well before the {CUT_DEADLINE:?} \
		 deadline, so the row tells nothing: stderr {:?}",
		ran.stderr
	);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: stderr {:?}", ran.stderr);
	assert!(
		!ran.stdout.contains("TAIL") && !ran.stdout.contains("NEXT"),
		"a child read the stream after a drain its deadline cut: stdout {:?} stderr {:?}",
		ran.stdout,
		ran.stderr
	);
	assert!(
		ran.stdout.contains("DONE"),
		"the script stopped at the cut: stdout {:?} stderr {:?}",
		ran.stdout,
		ran.stderr
	);
}

/// The drain leaves the stream at the NEXT line: a reader after the refusal
/// reads the line that follows the refused one, whole. A drain that stopped
/// short would hand `read -r w` the rest of the refused line; one that read
/// on past its line, or a refusal that ended the stream, would hand it
/// nothing.
#[test]
fn a_reader_after_a_refusal_reads_the_next_line_whole() {
	let dir = tempfile::tempdir().expect("temp dir");
	let big = input(dir.path(), "big", b"", PAST_LIMIT, b" tail-of-the-refused-line\nNEXT_LINE\n");
	let main = script(
		dir.path(),
		"next-line.sh",
		"read -r v; echo \"READ=$? v=[${v:0:20}]\"\nread -r w; echo \"SECOND=$? w=[$w]\"\n",
	);
	for feed in BOTH {
		let ran = run(false, &[main.as_os_str()], &big, feed);
		assert!(
			ran.stderr.contains(REFUSED),
			"{feed:?}: the limit was not reported, so the row proves nothing: stderr {:?}",
			ran.stderr
		);
		assert!(
			ran.stdout.contains("READ=1 v=[]"),
			"{feed:?}: the refused read kept input: stdout {:?}",
			ran.stdout
		);
		assert!(
			ran.stdout.contains("SECOND=0 w=[NEXT_LINE]"),
			"{feed:?}: the reader after the refusal did not get the next line whole: stdout {:?} \
			 stderr {:?}",
			ran.stdout,
			ran.stderr
		);
	}
}

/// zsh's `read -d` with a multibyte delimiter (`é`, the bytes C3 A9) drops
/// the rest of a refused line up to the whole delimiter. The line holds `ĩ`
/// (C4 A9), whose last byte is the delimiter's, before the real `é`: past
/// the limit, where the drain reads it, and as the byte past the limit,
/// where the read stops. Failure caught: the drain, and the check that the
/// line ended at the limit, matched only the delimiter's last byte, so both
/// took `ĩ` for the line's end and the rest of the refused line (`TAIL`)
/// reached the next `read`. Its control, a short line, shows that the
/// delimiter is the whole character: the next `read` gets `NEXT` and no
/// stray byte.
#[test]
fn a_refused_zsh_read_drops_up_to_its_whole_multibyte_delimiter() {
	let dir = tempfile::tempdir().expect("temp dir");
	let main = script(
		dir.path(),
		"multibyte.zsh",
		"LC_ALL=C.UTF-8\nread -r -d é v\nprint -r -- \"read=$? v=${#v}\"\nread -r w\nprint -r -- \
		 \"next=[$w]\"\n",
	);
	let tail = " TAILéNEXT\n".as_bytes();
	let line = ["ĩ".as_bytes(), tail].concat();
	let short = input(dir.path(), "short", "xĩ".as_bytes(), 0, tail);
	// The limit is passed in the `x`s: the drain reads `ĩ`.
	let past = input(dir.path(), "past", b"", PAST_LIMIT, &line);
	// The last byte of `ĩ` is the byte past the limit.
	let at = input(dir.path(), "at", b"", SMALL_LIMIT - 1, &line);
	for feed in BOTH {
		let ok = run(true, &[main.as_os_str()], &short, feed);
		assert!(
			ok.stdout.contains("read=0") && ok.stdout.contains("next=[NEXT]\n"),
			"{feed:?}: the control did not read up to the whole `é`, so the row proves nothing: \
			 stdout {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		for (name, path) in [("past", &past), ("at", &at)] {
			let ran = run(true, &[main.as_os_str()], path, feed);
			assert!(
				ran.stderr.contains(REFUSED) && ran.stdout.contains("read=1"),
				"{name} {feed:?}: precondition: the read did not pass the limit: stdout {:?} stderr \
				 {:?}",
				ran.stdout,
				ran.stderr
			);
			assert!(
				!ran.stdout.contains("TAIL") && ran.stdout.contains("next=[NEXT]\n"),
				"{name} {feed:?}: the drain did not drop the refused line up to the whole `é`: stdout \
				 {:?} stderr {:?}",
				ran.stdout,
				ran.stderr
			);
		}
	}
}

/// zsh's `read -d က` (the bytes E1 80 80) ends a probe part at each 80, so
/// a delimiter can end in a part past the limit that holds only its last
/// byte: the first part reads up to the first 80 and keeps the limit
/// whole, and the next part, with no room left, reads the last 80. The
/// line ended there: the refusal answers at once and the next `read` gets
/// `NEXT`. Failure caught: the check that the line ended saw only the last
/// part, took the line as cut at its last 80 and drained the next line (up
/// to a `က` that never comes). Without `-r` a backslash before the split
/// delimiter escapes it, so the line goes on to the next `က` and the drain
/// drops `TAIL`: the escape counts across parts too. The controls, short
/// lines, show that each script reads up to its whole delimiter.
#[test]
fn a_refused_zsh_read_sees_its_multibyte_delimiter_split_across_parts() {
	let dir = tempfile::tempdir().expect("temp dir");
	let raw = script(
		dir.path(),
		"split-raw.zsh",
		"LC_ALL=C.UTF-8\nread -r -d က v\nprint -r -- \"read=$?\"\nread -r w\nprint -r -- \
		 \"next=[$w]\"\n",
	);
	let cont = script(
		dir.path(),
		"split-cont.zsh",
		"LC_ALL=C.UTF-8\nread -d က v\nprint -r -- \"read=$?\"\nread -r w\nprint -r -- \
		 \"next=[$w]\"\n",
	);
	let raw_short = input(dir.path(), "raw-short", b"", 1, "ကNEXT\n".as_bytes());
	let raw_split = input(dir.path(), "raw-split", b"", SMALL_LIMIT - 2, "ကNEXT\n".as_bytes());
	let cont_short = input(dir.path(), "cont-short", b"", 1, "\\ကTAILကNEXT\n".as_bytes());
	let cont_split =
		input(dir.path(), "cont-split", b"", SMALL_LIMIT - 3, "\\ကTAILကNEXT\n".as_bytes());
	for feed in BOTH {
		for (name, main, short, split) in
			[("raw", &raw, &raw_short, &raw_split), ("continued", &cont, &cont_short, &cont_split)]
		{
			let ok = run(true, &[main.as_os_str()], short, feed);
			assert!(
				ok.stdout.contains("read=0") && ok.stdout.contains("next=[NEXT]\n"),
				"{name} {feed:?}: the control did not read up to the whole `က`, so the row proves \
				 nothing: stdout {:?} stderr {:?}",
				ok.stdout,
				ok.stderr
			);
			let ran = run(true, &[main.as_os_str()], split, feed);
			assert!(
				ran.stderr.contains(REFUSED) && ran.stdout.contains("read=1"),
				"{name} {feed:?}: precondition: the read did not pass the limit: stdout {:?} stderr \
				 {:?}",
				ran.stdout,
				ran.stderr
			);
			assert!(
				!ran.stdout.contains("TAIL") && ran.stdout.contains("next=[NEXT]\n"),
				"{name} {feed:?}: the refusal did not see the `က` split across the read's parts: \
				 stdout {:?} stderr {:?}",
				ran.stdout,
				ran.stderr
			);
		}
	}
}
