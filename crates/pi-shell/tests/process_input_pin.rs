#![allow(dead_code, unused_imports, unused_macros)]
//! A stream the shell refused for good (a cut inside a line past the input
//! limit, `probe::INPUT_MAX`) is keyed by its device and inode. Once every
//! descriptor of it is closed, a new pipe, socket or FIFO could take that
//! inode number and read as refused. The refusal holds a pin of the inode
//! (`sys::pin_inode`: on Linux an `O_PATH` open, which reads nothing), so no
//! new file takes it while the refusal lives, and the stream's writer still
//! gets its broken pipe once no real reader is left.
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

use crate::obash_support::obash_path;

/// One byte past the input limit (`probe::INPUT_MAX`, 256 MiB).
const PAST_LIMIT: usize = (256 << 20) + 1;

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
		.arg(obash_path())
		.arg(SCRIPT)
		.stdin(stream)
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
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
	eprintln!("obash printed {seen:?}");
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
	if crate::obash_support::unchecked_on_gvisor() {
		return;
	}
	let (r, w) = std::io::pipe().expect("a pipe");
	let ino = fs::metadata(format!("/proc/self/fd/{}", r.as_raw_fd()))
		.expect("stat the pipe")
		.ino();
	let mut w2 = w.try_clone().expect("clone the write end");
	let child = cut_with(Stdio::from(OwnedFd::from(r)), move || fill(&mut w2, PAST_LIMIT));
	let link = format!("pipe:[{ino}]");
	let held = links(child.id());
	eprintln!("shell descriptors: {held:?}");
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
	if crate::obash_support::unchecked_on_gvisor() {
		return;
	}
	let (ours, theirs) = UnixStream::pair().expect("socket pair");
	let ino = fs::metadata(format!("/proc/self/fd/{}", theirs.as_raw_fd()))
		.expect("stat the socket")
		.ino();
	let mut writer = ours.try_clone().expect("clone our end");
	let child = cut_with(Stdio::from(OwnedFd::from(theirs)), move || fill(&mut writer, PAST_LIMIT));
	let link = format!("socket:[{ino}]");
	let held = links(child.id());
	eprintln!("shell descriptors: {held:?}");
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
	if crate::obash_support::unchecked_on_gvisor() {
		return;
	}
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
	eprintln!("shell descriptors: {held:?}");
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
	eprintln!("shell descriptors: {held:?}");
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
