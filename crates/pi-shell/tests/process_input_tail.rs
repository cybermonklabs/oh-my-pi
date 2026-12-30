//! What is left of an input the shell refused for passing the limit
//! (`probe::INPUT_MAX`, 256 MiB) reaches no later reader. Before the refusal
//! mark, the unread tail stayed in the stream and the next reader took it as
//! its own: a `read -r v` of a 256 MiB + 1 line was followed by the script
//! parser running `echo TAIL` out of the refused bytes.
//!
//! The mark belongs to the open file description, so it is shared by the
//! object and every duplicate of it (`/dev/fd/N`), whichever was made first.
//! A duplicate taken BEFORE the refusal is the case a mark copied forward at
//! `dup` misses. On a regular file a seek to the end can hide that miss, as
//! the duplicates share the kernel's file position; on a pipe nothing can be
//! seeked, so those rows run over a pipe as well as a file.
//!
//! The bash `read` case and its control are rows of `process_input_limit`.
//! Each row here drives a real `obash`, and carries its own control: the same
//! shape with a short input still delivers what follows, so a row cannot pass
//! by failing everything. A pipe feed is written by a thread of this test and
//! ends with a broken pipe once the shell is gone.
#![cfg(target_os = "linux")]

mod obash_support;

use std::{
	ffi::OsStr,
	fs,
	io::Write,
	os::unix::process::CommandExt as _,
	path::{Path, PathBuf},
	process::Stdio,
	time::{Duration, Instant},
};

use crate::obash_support::{command, finish, obash, obash_path};

/// One byte past the input limit (`probe::INPUT_MAX`, 256 MiB).
const PAST_LIMIT: usize = (256 << 20) + 1;

/// The time after which a run is killed: a run that never ends. A row takes
/// a few seconds on an idle machine, as the rows of `process_input_limit`
/// do, so the bound is far above the work.
const KILL_AFTER: Duration = Duration::from_secs(180);

/// What the shell says when it refuses an input.
const REFUSED: &str = "input longer than";

/// How the shell's standard input is fed.
#[derive(Clone, Copy, Debug)]
enum Feed {
	/// The input file itself: seekable, the shell reads ahead and gives back.
	File,
	/// A pipe this test writes the input file into: nothing can be seeked,
	/// and a duplicate shares the stream only through the shell.
	Pipe,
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
	let mut command = obash();
	if zsh {
		command.arg0("zsh");
	}
	command
		.args(args)
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	match feed {
		Feed::File => {
			command.stdin(Stdio::from(fs::File::open(stdin).expect("open the input file")));
		},
		Feed::Pipe => {
			command.stdin(Stdio::piped());
		},
	}
	let mut child = command.spawn().expect("spawn obash");
	let writer = child.stdin.take().map(|mut pipe| {
		let path = stdin.to_owned();
		std::thread::spawn(move || {
			let mut file = fs::File::open(path).expect("open the input file");
			// A broken pipe ends the copy: the shell stopped reading and exited.
			let _ = std::io::copy(&mut file, &mut pipe);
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

/// A builtin of a `-s` script that reads the script's own standard input and
/// is refused leaves nothing for the parser: no `TAIL`, the limit reported.
/// Its control, with a short line, does run `TAIL`.
fn refused_read_runs_nothing_after_it(zsh: bool, lead: &[u8], feeds: &[Feed]) {
	let dir = tempfile::tempdir().expect("temp dir");
	let small = input(dir.path(), "small", lead, 16, b"\necho TAIL\n");
	let big = input(dir.path(), "big", lead, PAST_LIMIT, b"\necho TAIL\n");
	for &feed in feeds {
		let ok = run(zsh, &[OsStr::new("-s")], &small, feed);
		assert!(
			ok.stdout.contains("TAIL"),
			"{feed:?}: the control did not reach its own tail, so the row proves nothing: stdout \
			 {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = run(zsh, &[OsStr::new("-s")], &big, feed);
		assert!(
			!ran.stdout.contains("TAIL"),
			"{feed:?}: the refused tail ran: stdout {:?} stderr {:?}",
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
	}
}

/// zsh's `read` takes the same route through its own builtin.
#[test]
fn a_refused_zsh_read_leaves_nothing_for_the_script() {
	refused_read_runs_nothing_after_it(true, b"read -r v\n", &[Feed::File]);
}

/// `select` reads its answer from standard input.
#[test]
fn a_refused_select_leaves_nothing_for_the_script() {
	refused_read_runs_nothing_after_it(false, b"select x in a; do break; done\n", &[Feed::File]);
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

/// A duplicate made BEFORE the refused read: `exec 3</dev/fd/0` duplicates
/// the parser's input, `. /dev/fd/3` is refused, and the parser reads fd 0.
/// A mark copied forward at `dup` leaves fd 0 clear, and on a pipe the tail
/// then runs; the shared mark refuses both.
#[test]
fn a_duplicate_made_before_the_refusal_leaves_nothing_for_the_parser() {
	refused_read_runs_nothing_after_it(false, b"exec 3</dev/fd/0\n. /dev/fd/3\n", &BOTH);
}

/// Run the script file `text` with standard input `data` (by each feed), and
/// check that no `TAIL` came out, the limit was reported and the script ran
/// to its end (`DONE`). `control` is the same script with a short input,
/// which must print `TAIL`, so the readers after the refusal do read.
fn refused_stdin_reaches_no_later_reader(name: &str, text: &str, control: &str, tail: &[u8]) {
	let dir = tempfile::tempdir().expect("temp dir");
	let main = script(dir.path(), &format!("{name}.sh"), text);
	let check = script(dir.path(), &format!("{name}-control.sh"), control);
	let small = input(dir.path(), "small", b"", 16, tail);
	let big = input(dir.path(), "big", b"", PAST_LIMIT, tail);
	for feed in BOTH {
		let ok = run(false, &[check.as_os_str()], &small, feed);
		assert!(
			ok.stdout.contains("TAIL"),
			"{feed:?}: the control did not reach its own tail, so the row proves nothing: stdout \
			 {:?} stderr {:?}",
			ok.stdout,
			ok.stderr
		);
		let ran = run(false, &[main.as_os_str()], &big, feed);
		assert!(
			!ran.stdout.contains("TAIL"),
			"{feed:?}: a later reader got the refused tail: stdout {:?} stderr {:?}",
			ran.stdout,
			ran.stderr
		);
		assert!(
			ran.stderr.contains(REFUSED),
			"{feed:?}: the limit was not reported: stderr {:?}",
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

/// A duplicate made BEFORE the refusal, read by a builtin: `. /dev/fd/3`
/// is refused, then `. /dev/stdin` reads the original.
#[test]
fn a_duplicate_made_before_the_refusal_is_refused_too() {
	refused_stdin_reaches_no_later_reader(
		"dup-before",
		"exec 3</dev/fd/0\n. /dev/fd/3\n. /dev/stdin\necho DONE\n",
		"exec 3</dev/fd/0\nread -r v <&3\n. /dev/stdin\necho DONE\n",
		b"\necho TAIL\n",
	);
}

/// A duplicate made AFTER the refusal: `. /dev/stdin` is refused, then a
/// duplicate of fd 0 is read.
#[test]
fn a_duplicate_made_after_the_refusal_is_refused_too() {
	refused_stdin_reaches_no_later_reader(
		"dup-after",
		". /dev/stdin\nexec 3</dev/fd/0\n. /dev/fd/3\necho DONE\n",
		"read -r v\nexec 3</dev/fd/0\n. /dev/fd/3\necho DONE\n",
		b"\necho TAIL\n",
	);
}

/// A native child that inherits the refused standard input, here `dash`
/// through `/bin/sh`, gets none of the tail: the shell does not hand it the
/// descriptor, whose kernel position (a pipe's buffer, a file's offset) is
/// just past the refused bytes, but feeds it through the pump, which reads
/// the refused object as end of file.
#[test]
fn a_native_child_that_inherits_a_refused_input_gets_nothing() {
	refused_stdin_reaches_no_later_reader(
		"native-inherit-dash",
		". /dev/stdin\n/bin/sh -c 'exec cat'\necho DONE\n",
		"read -r v\n/bin/sh -c 'exec cat'\necho DONE\n",
		b"\nTAIL\n",
	);
}

/// A native child fed by the pump from a pipeline gets none of the tail
/// either: the pump reads the object past its feeds, and that read honours
/// the mark too.
#[test]
fn a_native_child_pumped_from_a_refused_pipe_gets_nothing() {
	let dir = tempfile::tempdir().expect("temp dir");
	let small = input(dir.path(), "small", b"", 16, b"\nTAIL\n");
	let big = input(dir.path(), "big", b"", PAST_LIMIT, b"\nTAIL\n");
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
		ok.stdout.contains("TAIL"),
		"the control's child did not get the rest of the pipe, so the row proves nothing: stdout \
		 {:?} stderr {:?}",
		ok.stdout,
		ok.stderr
	);
	let ran = run(false, &[main.as_os_str()], &null, Feed::File);
	assert!(
		!ran.stdout.contains("TAIL"),
		"the pump handed the refused tail to the child: stdout {:?} stderr {:?}",
		ran.stdout,
		ran.stderr
	);
	assert!(ran.stderr.contains(REFUSED), "the limit was not reported: stderr {:?}", ran.stderr);
	assert!(
		ran.stdout.contains("DONE"),
		"the group stopped at the refusal: stdout {:?}",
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

/// A LIMIT, recorded so that a change to it is seen. The refusal is a mark
/// on the open file description, so a FRESH open of the same named pipe is
/// a new stream and is not refused: while a writer holds the pipe, what is
/// left of the refused input is still in the kernel's buffer, and the fresh
/// open reads it and runs it. Refusing it would need a mark keyed by path or
/// inode, which would also refuse a later, legitimate reader of that pipe.
/// The same handle read again IS refused (`same-handle-done` comes first and
/// nothing runs before it).
#[test]
fn a_fresh_open_of_a_live_named_pipe_reads_what_the_refusal_left() {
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
			"exec 3<'{fifo}'\n. /dev/fd/3\n. /dev/fd/3\necho same-handle-done\nexec 4<'{fifo}'\n: > \
			 '{opened}'\n. /dev/fd/4\n",
			fifo = fifo.display(),
			opened = opened.display()
		),
	);
	let writer = std::thread::spawn({
		let fifo = fifo.clone();
		let opened = opened.clone();
		move || {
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
			let _ = pipe.write_all(b"\necho TAIL\n");
			// Hold the pipe open until the shell's fresh open is in, so that
			// open does not wait for a writer and the buffer is still there.
			let deadline = Instant::now() + KILL_AFTER;
			while !opened.exists() && Instant::now() < deadline {
				std::thread::sleep(Duration::from_millis(5));
			}
		}
	});
	let null = dir.path().join("null");
	fs::write(&null, b"").expect("write the empty input");
	let ran = run(false, &[main.as_os_str()], &null, Feed::File);
	writer.join().expect("the fifo writer");
	assert!(ran.stderr.contains(REFUSED), "the first read was not refused: stderr {:?}", ran.stderr);
	assert_eq!(
		ran.stdout, "same-handle-done\nTAIL\n",
		"the same handle read twice must give nothing, and a fresh open of the live pipe reads what \
		 the refusal left (this limit changed): stderr {:?}",
		ran.stderr
	);
}

/// The process that started the shell shares its standard input's file
/// position: a reader after the shell (`{ obash -s; cat; } < file`) gets
/// none of a refused FILE, because the refusal moves a seekable input to its
/// end. Its control, with a short line, does hand `cat` the rest. A pipe
/// cannot be moved; that case stays a limit.
#[test]
fn a_reader_after_the_shell_gets_nothing_of_a_refused_file() {
	let dir = tempfile::tempdir().expect("temp dir");
	// `exit` ends the shell before its parser reaches the line after the
	// read: what is left is the reader's, not the script's.
	let small = input(dir.path(), "small", b"read -r v; exit\n", 16, b"\nTAIL\n");
	let big = input(dir.path(), "big", b"read -r v; exit\n", PAST_LIMIT, b"\nTAIL\n");
	let after = |stdin: &Path| {
		let child = command("/bin/sh")
			.args(["-c", "\"$0\" -s; cat", obash_path()])
			.stdin(Stdio::from(fs::File::open(stdin).expect("open the input file")))
			.spawn()
			.expect("spawn /bin/sh");
		let out = finish(child, KILL_AFTER);
		(
			String::from_utf8_lossy(&out.stdout).into_owned(),
			String::from_utf8_lossy(&out.stderr).into_owned(),
		)
	};
	let (stdout, stderr) = after(&small);
	assert!(
		stdout.contains("TAIL"),
		"the control's reader after the shell got nothing, so the row proves nothing: stdout \
		 {stdout:?} stderr {stderr:?}"
	);
	let (stdout, stderr) = after(&big);
	assert!(stderr.contains(REFUSED), "the limit was not reported: stderr {stderr:?}");
	assert!(
		!stdout.contains("TAIL"),
		"the reader after the shell got the refused tail: stdout {stdout:?} stderr {stderr:?}"
	);
}
