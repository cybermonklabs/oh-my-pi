//! A pipe gate for coordinating fixture processes without polling.

/// `sh` text that waits until the [`Gate`] on its fd 3 opens.
///
/// It reads fd 3 to end of file. `sh` runs a trap during the read, and under
/// dash a trapped signal also makes `read` fail, so the wait ends without
/// end of file too: a fixture's trap should end the script (`exit`), never
/// return to the wait.
pub const AWAIT_GATE: &str = "while read -r _; do :; done <&3";

/// A gate a fixture process waits on ([`AWAIT_GATE`]).
///
/// A pipe whose write end only the test holds once every child has run its
/// program: a child that another test of the same process forks (Bazel runs
/// a crate's tests in one process) holds a copy only until its `exec`, which
/// can delay end of file, never hold it off. The fixture reads the read end
/// to end of file, which comes when the test opens the gate
/// ([`Gate::open`]), or when the test process ends, however it ends: the
/// kernel closes the write end then. A fixture that waits for a file, or
/// loops, instead lives on after a killed test, as nothing ends a process
/// the shell started in a session of its own.
#[derive(Debug)]
pub struct Gate {
	reader: std::fs::File,
	writer: Option<std::io::PipeWriter>,
	/// A copy of the read end without close-on-exec, made by the first
	/// [`Gate::link`] from this gate's read end.
	linked: std::sync::OnceLock<std::os::fd::OwnedFd>,
}

impl Gate {
	/// A closed gate.
	pub fn new() -> Self {
		let (reader, writer) = std::io::pipe().expect("the gate's pipe");
		Self {
			reader: std::fs::File::from(std::os::fd::OwnedFd::from(reader)),
			writer: Some(writer),
			linked: std::sync::OnceLock::new(),
		}
	}

	/// A symlink at `path` to the read end, for a redirection such as `sh
	/// x.sh 3< gate`, also as a background job. A background job whose
	/// redirection open would wait opens it in the child the shell forks,
	/// which first closes this process's close-on-exec descriptors, as its
	/// `exec` would. The shell takes `/dev/fd/N` itself for its own fd `N`,
	/// but opens the symlink on the host.
	///
	/// The link is `/dev/fd/N`, which names the opener's own fd `N`: a copy
	/// of the read end without close-on-exec, so such a child keeps it. Not
	/// `/proc/<pid>/fd/N` of this process: under gVisor, a test binary
	/// exec'd right after a change of user (`setpriv --reuid=1000 <binary>`)
	/// cannot be opened that way, not even by its own child. Every child of
	/// this process inherits the copy while the gate lives; it is a read end,
	/// so it keeps no reader from end of file.
	pub fn link(&self, path: &std::path::Path) {
		use std::os::fd::{AsRawFd as _, FromRawFd as _};
		let linked = self.linked.get_or_init(|| {
			// SAFETY: F_DUPFD makes a new descriptor of the read end, without
			// close-on-exec, which nothing else owns.
			let fd = unsafe { libc::fcntl(self.reader.as_raw_fd(), libc::F_DUPFD, 3) };
			assert!(fd >= 0, "a copy of the gate's read end: {}", std::io::Error::last_os_error());
			// SAFETY: `fd` is new and owned here.
			unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) }
		});
		std::os::unix::fs::symlink(format!("/dev/fd/{}", linked.as_raw_fd()), path)
			.expect("the gate's symlink");
	}

	/// A copy of the read end, for a child's stdin.
	pub fn reader(&self) -> std::fs::File {
		self
			.reader
			.try_clone()
			.expect("a copy of the gate's read end")
	}

	/// Lets every fixture waiting on the gate go on.
	pub fn open(&mut self) {
		self.writer = None;
	}
}

impl Default for Gate {
	fn default() -> Self {
		Self::new()
	}
}
