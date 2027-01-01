#![allow(
	dead_code,
	unused_imports,
	unused_macros,
	reason = "`obash_support` is shared by the test binaries, and each uses part of it"
)]
//! A stream the shell refused for good (a cut inside a line past the input
//! limit, `EngineConfig::input_limit`) is keyed by its device and inode. Once
//! every descriptor of it is closed, a new pipe, socket or FIFO could take that
//! inode number and read as refused. The refusal holds a pin of the inode
//! (`sys::pin_inode`: an `O_PATH` open, which reads nothing), so no new file
//! takes it while the refusal lives, and the stream's writer still gets its
//! broken pipe once no real reader is left. The refusal lives while some
//! process holds the stream open: at each cut, the shell drops the refusals
//! whose streams lost all their ends, with their pins
//! (`sys::streams_in_use`). Where the `O_PATH` open fails there is no pin, so
//! no descriptor of the shell keeps a reader open.
//!
//! A regular file is never refused by key: its cut moves the shared position
//! to the end, so every descriptor of that open file reads end of file, and
//! nothing pins it.
//!
//! Each row gives the stream to obash on descriptor 3, which obash takes
//! over as its own (`process::inherited_fds`), refuses it with `read -N`
//! (a count, no delimiter: the cut comes at the limit), closes descriptor
//! 3, and then looks at the shell's descriptors in `/proc` while it
//! sleeps. Not on standard input: obash holds its host fd 0 for its life
//! (`exec 0<…` moves only the shell's own fd 0), so a stream there keeps
//! a reader whatever the pin is.
#![cfg(target_os = "linux")]

mod obash_support;

use std::{
	fs,
	io::{BufRead as _, BufReader, ErrorKind, Read as _, Write},
	os::{
		fd::{AsRawFd as _, OwnedFd},
		unix::{
			fs::{MetadataExt as _, OpenOptionsExt as _},
			net::UnixStream,
		},
	},
	path::PathBuf,
	process::{Child, Stdio},
};

use crate::obash_support::{
	INPUT_LIMIT_ENV, SMALL_LIMIT, command, kill_all, obash_test_support_path, with_small_limit,
};

/// One byte past the rows' input limit ([`SMALL_LIMIT`]): obash runs at a
/// 256 KiB limit, the one built with omp-shell's `test-support` feature with
/// the limit in its environment ([`with_small_limit`]), as a pipe read a byte
/// at a time to the default limit (256 MiB) takes minutes.
const PAST_LIMIT: usize = SMALL_LIMIT + 1;

/// The script: a counted read of descriptor 3 that the limit cuts, then
/// descriptor 3 closed, then a sleep while the test looks.
const SCRIPT: &str =
	"read -N 400000000 v <&3; echo \"READ=$?\"; exec 3<&-; echo CUT; sleep 120; echo DONE";

/// `bytes` bytes of `x` into `w`.
fn fill(w: &mut impl Write, bytes: usize) {
	let piece = vec![b'x'; 1 << 20];
	let mut left = bytes;
	while left > 0 {
		let take = left.min(piece.len());
		w.write_all(&piece[..take]).expect("write the filler");
		left -= take;
	}
}

/// Start the script with `stream` on its descriptor 3 (`/bin/sh` moves it
/// there and gives obash `/dev/null` as standard input, then becomes
/// obash); feed it with `feed`; wait for `CUT`.
fn cut_with(stream: Stdio, feed: impl FnOnce() + Send + 'static) -> Child {
	let mut command = std::process::Command::new("/bin/sh");
	command
		.args(["-c", "exec \"$0\" -c \"$1\" 3<&0 </dev/null"])
		.arg(obash_test_support_path())
		.arg(SCRIPT)
		.stdin(stream)
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	with_small_limit(&mut command);
	let mut child = command.spawn().expect("spawn obash");
	drop(command);
	let feeding = std::thread::spawn(feed);
	let mut out = BufReader::new(child.stdout.take().expect("stdout"));
	let mut seen = String::new();
	loop {
		let mut line = String::new();
		let n = out.read_line(&mut line).expect("read obash's stdout");
		seen.push_str(&line);
		if n == 0 || line.trim() == "CUT" {
			break;
		}
	}
	feeding.join().expect("the feed");
	assert!(seen.contains("READ=1"), "the counted read was not refused: {seen:?}");
	assert!(seen.contains("CUT"), "the script did not reach its sleep: {seen:?}");
	child
}

/// What each of `pid`'s descriptors links to.
fn links(pid: u32) -> Vec<String> {
	fs::read_dir(format!("/proc/{pid}/fd"))
		.expect("list the shell's descriptors")
		.filter_map(|e| fs::read_link(e.ok()?.path()).ok())
		.map(|p| p.to_string_lossy().into_owned())
		.collect()
}

/// End the shell.
fn end(mut child: Child) {
	let _ = child.kill();
	let _ = child.wait();
}

/// Whether a write to `w` now fails with a broken pipe: no reader is left.
fn broken(w: &mut impl Write) -> bool {
	matches!(w.write_all(b"after\n"), Err(e) if e.kind() == ErrorKind::BrokenPipe)
}

/// A refused pipe: the shell keeps its inode pinned after it closed its
/// descriptor 3, and the pin is no reader (the writer gets a broken pipe).
#[test]
fn a_refused_pipe_s_inode_stays_pinned_and_its_writer_breaks() {
	let (r, w) = std::io::pipe().expect("a pipe");
	let ino = fs::metadata(format!("/proc/self/fd/{}", r.as_raw_fd()))
		.expect("stat the pipe")
		.ino();
	let mut w2 = w.try_clone().expect("clone the write end");
	let child = cut_with(Stdio::from(OwnedFd::from(r)), move || fill(&mut w2, PAST_LIMIT));
	let link = format!("pipe:[{ino}]");
	let held = links(child.id());
	let pinned = held.contains(&link);
	let mut w = w;
	let broke = broken(&mut w);
	end(child);
	assert!(pinned, "no descriptor of the shell holds the refused pipe {link}: {held:?}");
	assert!(broke, "the pin reads the pipe: its writer did not get a broken pipe");
}

/// A refused socket-pair end: pinned in the same way, and the pin is no
/// reader (the peer gets a broken pipe).
#[test]
fn a_refused_socket_s_inode_stays_pinned_and_its_peer_breaks() {
	let (ours, theirs) = UnixStream::pair().expect("socket pair");
	let ino = fs::metadata(format!("/proc/self/fd/{}", theirs.as_raw_fd()))
		.expect("stat the socket")
		.ino();
	let mut writer = ours.try_clone().expect("clone our end");
	let child = cut_with(Stdio::from(OwnedFd::from(theirs)), move || fill(&mut writer, PAST_LIMIT));
	let link = format!("socket:[{ino}]");
	let held = links(child.id());
	let pinned = held.contains(&link);
	let mut ours = ours;
	let broke = broken(&mut ours);
	end(child);
	assert!(pinned, "no descriptor of the shell holds the refused socket {link}: {held:?}");
	assert!(broke, "the pin reads the socket: its peer did not get a broken pipe");
}

/// A refused FIFO: pinned in the same way, and the pin is no reader (the
/// writer gets a broken pipe).
#[test]
fn a_refused_fifo_s_inode_stays_pinned_and_its_writer_breaks() {
	let dir = tempfile::tempdir().expect("temp dir");
	let path: PathBuf = dir.path().join("fifo");
	let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).expect("a path");
	// SAFETY: mkfifo reads the NUL-terminated path, which lives for the call.
	assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo");
	let r = fs::File::options()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(&path)
		.expect("open the fifo to read");
	let w = fs::File::options()
		.write(true)
		.open(&path)
		.expect("open the fifo to write");
	// SAFETY: fcntl on a descriptor `r` owns, with int arguments.
	unsafe { libc::fcntl(r.as_raw_fd(), libc::F_SETFL, 0) };
	let mut w2 = w.try_clone().expect("clone the write end");
	let child = cut_with(Stdio::from(r), move || fill(&mut w2, PAST_LIMIT));
	let link = path.to_string_lossy().into_owned();
	let held = links(child.id());
	let pinned = held.contains(&link);
	let mut w = w;
	let broke = broken(&mut w);
	end(child);
	assert!(pinned, "no descriptor of the shell holds the refused FIFO {link}: {held:?}");
	assert!(broke, "the pin reads the FIFO: its writer did not get a broken pipe");
}

/// A regular file is not refused by key: its cut moves the shared position
/// to the end (a descriptor of the same open file reads nothing next), and
/// the shell holds no descriptor of it once it closed its descriptor 3.
#[test]
fn a_cut_regular_file_goes_to_its_end_and_nothing_pins_it() {
	let dir = tempfile::tempdir().expect("temp dir");
	let path = dir.path().join("big");
	{
		let mut f = fs::File::create(&path).expect("create the file");
		fill(&mut f, PAST_LIMIT);
		f.write_all(b"\nAFTER\n").expect("write the rest");
	}
	let file = fs::File::open(&path).expect("open the file");
	let mut shared = file.try_clone().expect("share the open file");
	let child = cut_with(Stdio::from(file), || {});
	let held = links(child.id());
	let name = path.to_string_lossy().into_owned();
	let pinned = held.contains(&name);
	let mut rest = Vec::new();
	shared
		.read_to_end(&mut rest)
		.expect("read the shared open file");
	end(child);
	assert!(!pinned, "the shell holds the cut regular file {name}: {held:?}");
	assert!(rest.is_empty(), "the cut left {} bytes for the open file's next reader", rest.len());
}

/// How many FIFOs [`a_refusal_and_its_pin_go_once_no_process_holds_the_stream`]
/// cuts, one after another: more than the one pin the shell may keep of
/// streams nobody holds.
const CUTS: usize = 20;

/// The input limit of that row's shell: each FIFO gets past it in one write.
const FEW_BYTES: &str = "64";

/// That row's script: each of [`CUTS`] turns opens the FIFO `f<i>` to read
/// and write (so the open does not wait for a writer), writes past the limit
/// into it, reads it with a count the limit cuts, and closes it; then a sleep
/// while the test looks.
fn cut_loop() -> String {
	format!(
		"i=0; while [ \"$i\" -lt {CUTS} ]; do exec 5<>\"f$i\" || break; printf %0100d 0 >&5; read \
		 -N 400000000 v <&5; echo \"READ=$?\"; exec 5<&-; i=$((i + 1)); done; echo LOOPED; sleep \
		 120; echo DONE"
	)
}

/// The FIFO `name` in `dir`.
fn mkfifo(dir: &std::path::Path, name: &str) -> PathBuf {
	let path = dir.join(name);
	let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).expect("a path");
	// SAFETY: mkfifo reads the NUL-terminated path, which lives for the call.
	assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo");
	path
}

/// A refusal goes, with its pin, once no process holds its stream open: at
/// the next cut the shell drops it, so cut after cut of streams nobody
/// holds keeps one pin, not one each. A refusal whose stream a process
/// still holds keeps its pin. Here the shell cuts [`CUTS`] FIFOs in turn,
/// closing each, while this test holds the first one open; after the last
/// cut the shell pins the first FIFO and at most the last. Failure caught:
/// every refusal held its pin for the life of the process, one descriptor
/// per cut, until the descriptors ran out. Its control, the first FIFO,
/// which this test holds, stays pinned.
#[test]
fn a_refusal_and_its_pin_go_once_no_process_holds_the_stream() {
	let dir = tempfile::tempdir().expect("temp dir");
	let fifos: Vec<PathBuf> = (0..CUTS)
		.map(|i| mkfifo(dir.path(), &format!("f{i}")))
		.collect();
	let held = fs::File::options()
		.read(true)
		.write(true)
		.open(&fifos[0])
		.expect("hold the first fifo open");
	let mut cmd = command(obash_test_support_path());
	cmd.args(["--no-extras", "-c", &cut_loop()])
		.current_dir(dir.path());
	with_small_limit(&mut cmd).env(INPUT_LIMIT_ENV, FEW_BYTES);
	let mut child = cmd.spawn().expect("spawn obash");
	let mut out = BufReader::new(child.stdout.take().expect("stdout"));
	let mut seen = String::new();
	loop {
		let mut line = String::new();
		let n = out.read_line(&mut line).expect("read obash's stdout");
		seen.push_str(&line);
		if n == 0 || line.trim() == "LOOPED" {
			break;
		}
	}
	let links = links(child.id());
	kill_all(&mut child);
	let _ = child.wait();
	drop(held);
	assert_eq!(
		seen.matches("READ=1").count(),
		CUTS,
		"precondition: not every counted read was refused: {seen:?}"
	);
	let pinned: Vec<&PathBuf> = fifos
		.iter()
		.filter(|f| links.contains(&f.to_string_lossy().into_owned()))
		.collect();
	assert!(
		pinned.contains(&&fifos[0]),
		"the control: the shell dropped the pin of the first FIFO, which this test holds open: \
		 pinned {pinned:?}"
	);
	let nobody: Vec<&&PathBuf> = pinned
		.iter()
		.filter(|f| ***f != fifos[0] && ***f != fifos[CUTS - 1])
		.collect();
	assert!(
		nobody.is_empty(),
		"after {CUTS} cuts the shell still pins {} FIFOs that no process holds open: {nobody:?}",
		nobody.len()
	);
}
