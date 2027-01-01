//! Fixture processes of a test: children that must still run when the test
//! looks at them, and must not outlive it.
//!
//! A test of what ends a process waits for that end, with no bound of its
//! own: a loaded host makes any bound wrong (`.config/nextest.toml`, which
//! fails a test whose event never comes after 4 minutes). So a fixture must
//! not end by itself while the test runs — [`LIFETIME`] is past that bound —
//! and must not survive the test, whether it passed, failed or was killed:
//! [`dies_with_this_process`] ends a direct child of the test with it, as
//! `kill_on_drop` cannot when the test process is killed.

use std::time::Duration;

/// How long a fixture process runs when nothing ends it.
///
/// Past the 4 minutes after which the test runner fails a test whose event
/// never came, and well inside the hour a stray process would otherwise sit
/// on a shared host.
pub const LIFETIME: Duration = Duration::from_secs(600);

/// Ends `command`'s child when this process ends, however it ends (Linux's
/// `PR_SET_PDEATHSIG`; on other Unixes the child is left to its own
/// [`LIFETIME`]).
///
/// The signal arrives when the *thread* that forked ends, so spawn from a
/// thread that lives as long as the test (any Tokio worker, or the test's
/// own thread).
#[cfg(unix)]
pub fn dies_with_this_process(command: &mut std::process::Command) -> &mut std::process::Command {
	use std::os::unix::process::CommandExt as _;

	// SAFETY: `pre_exec` runs in the forked child before its exec. `prctl`
	// is a plain syscall without pointer arguments, and async-signal-safe.
	unsafe {
		command.pre_exec(|| {
			set_pdeathsig();
			Ok(())
		})
	}
}

/// [`dies_with_this_process`] for a Tokio command.
#[cfg(unix)]
pub fn tokio_dies_with_this_process(
	command: &mut tokio::process::Command,
) -> &mut tokio::process::Command {
	// SAFETY: as for `dies_with_this_process`.
	unsafe {
		command.pre_exec(|| {
			set_pdeathsig();
			Ok(())
		})
	}
}

/// The first executable `name` on this process's `PATH`, as an absolute path.
///
/// A fixture's external program, wherever the machine keeps it (`/usr/bin`
/// on Debian, `/run/current-system/sw/bin` on NixOS), for a shell command
/// where the bare name would run the shell's builtin.
#[cfg(unix)]
pub fn on_path(name: &str) -> String {
	use std::os::unix::fs::PermissionsExt as _;

	let path = std::env::var_os("PATH").unwrap_or_default();
	std::env::split_paths(&path)
		.map(|dir| dir.join(name))
		.find(|file| {
			file.is_absolute()
				&& std::fs::metadata(file)
					.is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
		})
		.unwrap_or_else(|| panic!("no executable {name} on PATH"))
		.display()
		.to_string()
}

/// The variable in which a [`below_sudo`] or `below_login` command finds the
/// pid of this user's process above root's.
#[cfg(unix)]
pub const ABOVE_ROOT: &str = "PI_SHELL_TEST_ABOVE_ROOT";

/// A `sh` of this user that runs the arguments the caller adds as a command
/// of this user too, with `sudo`, a process of root's, between the two.
///
/// # Errors
///
/// Why this user cannot have such a chain, for the test's `skipped: ` line.
#[cfg(unix)]
pub fn below_sudo() -> Result<std::process::Command, String> {
	// SAFETY: geteuid has no preconditions.
	let uid = unsafe { libc::geteuid() };
	if uid == 0 {
		return Err("this user is root, so root's process is not another user's".into());
	}
	let probe = std::process::Command::new("sudo")
		.args(["-n", "true"])
		.output();
	if !probe.as_ref().is_ok_and(|out| out.status.success()) {
		return Err(format!("this user may not run `sudo -n true`: {probe:?}"));
	}
	let mut sh = std::process::Command::new("sh");
	// The `exit` keeps `sh` from replacing itself with `sudo`, its last command.
	sh.args(["-c", &format!("sudo -n -u '#{uid}' env \"{ABOVE_ROOT}=$$\" \"$@\"; exit $?"), "sh"]);
	Ok(sh)
}

/// `login` on a terminal of its own, as a macOS terminal window starts it.
///
/// It is a process of root's below this one and runs the arguments the caller
/// adds as a command of this user, whom it asks for no password. The terminal
/// lasts as long as the returned descriptor.
#[cfg(target_os = "macos")]
pub fn below_login() -> (std::process::Command, std::os::fd::OwnedFd) {
	use std::os::unix::process::CommandExt as _;

	let user = std::process::Command::new("id")
		.arg("-un")
		.output()
		.expect("start id");
	let user = String::from_utf8(user.stdout).expect("a UTF-8 user name");
	let (terminal, stdin, _) = crate::sys::tty::open_pty(None).expect("a terminal");
	let mut login = std::process::Command::new("/usr/bin/login");
	login
		.args(["-pfq", user.trim()])
		.env(ABOVE_ROOT, std::process::id().to_string())
		.stdin(stdin);
	// SAFETY: `pre_exec` runs in the forked child before its exec. `setsid`
	// and `ioctl` are plain syscalls without pointer arguments here.
	unsafe {
		login.pre_exec(|| {
			if libc::setsid() == -1 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY.into(), 0) == -1
			{
				return Err(std::io::Error::last_os_error());
			}
			Ok(())
		});
	}
	(login, terminal)
}

/// `sh` text that waits until the [`Gate`] on its fd 3 opens.
///
/// It reads fd 3 to end of file. `sh` runs a trap during the read, and under
/// dash a trapped signal also makes `read` fail, so the wait ends without
/// end of file too: a fixture's trap should end the script (`exit`), never
/// return to the wait.
#[cfg(unix)]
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
#[cfg(unix)]
#[derive(Debug)]
pub struct Gate {
	reader: std::fs::File,
	writer: Option<std::io::PipeWriter>,
	/// A copy of the read end without close-on-exec, made by the first
	/// [`Gate::link`] from this gate's read end.
	linked: std::sync::OnceLock<std::os::fd::OwnedFd>,
}

#[cfg(unix)]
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

#[cfg(unix)]
impl Default for Gate {
	fn default() -> Self {
		Self::new()
	}
}

/// Ask for `SIGKILL` when this child's parent thread ends (Linux only).
#[cfg(unix)]
#[cfg_attr(
	not(target_os = "linux"),
	expect(clippy::missing_const_for_fn, reason = "a syscall on Linux, nothing elsewhere")
)]
fn set_pdeathsig() {
	#[cfg(target_os = "linux")]
	// SAFETY: plain syscall without pointer arguments.
	unsafe {
		libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
	}
}
