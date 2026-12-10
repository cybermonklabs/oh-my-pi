//! Programs a test writes and then runs.
//!
//! A test binary runs its tests as threads of one process. While this
//! process holds a file open for writing, every child that another thread
//! forks gets a copy of the descriptor and keeps it until the child execs or
//! exits, and the kernel refuses to run a file that someone holds open for
//! writing (`ETXTBSY`, "Text file busy"). So [`write()`] never opens the
//! program in this process: a child `sh` writes it and exits before `write`
//! returns, and no fork of this process can inherit a descriptor that was
//! never here.
//!
//! The shell under test runs in this process too, so a test script that
//! writes a program with the shell's own `>` has the same problem; such a
//! script has a child `/bin/sh` write the file instead.

use std::{os::unix::fs::PermissionsExt as _, path::Path, process::Command};

/// Writes `text` to `path` through a child `/bin/sh`, then gives the file
/// `mode`.
///
/// # Panics
///
/// If the child cannot start or fails, or the mode cannot be set.
pub fn write(path: &Path, text: &str, mode: u32) {
	let mut writer = Command::new("/bin/sh")
		.args(["-c", "printf '%s' \"$2\" > \"$1\"", "sh"])
		.arg(path)
		.arg(text)
		.spawn()
		.unwrap_or_else(|error| panic!("writing {}: {error}", path.display()));
	#[cfg(test)]
	let status = tests::wait_for_writer(&mut writer);
	#[cfg(not(test))]
	let status = writer.wait();
	let status = status.unwrap_or_else(|error| panic!("writing {}: {error}", path.display()));
	assert!(status.success(), "writing {}: {status}", path.display());
	std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
		.unwrap_or_else(|error| panic!("setting the mode of {}: {error}", path.display()));
}

#[cfg(test)]
mod tests {
	use std::{
		cell::Cell,
		io,
		process::{Child, ExitStatus},
		thread,
		time::{Duration, Instant},
	};

	use super::*;

	const LIMIT: Duration = Duration::from_secs(10);

	thread_local! {
		/// Inject a fork only into this test thread's call to [`write`].
		static LINGER: Cell<bool> = const { Cell::new(false) };
		/// The child keeps every inherited descriptor until cleanup.
		static LINGERING: Cell<Option<libc::pid_t>> = const { Cell::new(None) };
	}

	/// Kill and reap even if the writer, execution or an assertion fails.
	struct LingerOnDrop;

	impl Drop for LingerOnDrop {
		fn drop(&mut self) {
			LINGER.set(false);
			let result = end_lingering();
			if !thread::panicking() {
				result.expect("kill and reap the child forked during the write");
			}
		}
	}

	/// Ordinary callers keep the helper's original blocking wait. Only the
	/// injected-fork case needs a deadline and a child cleanup guard.
	pub(super) fn wait_for_writer(writer: &mut Child) -> io::Result<ExitStatus> {
		if !LINGER.get() {
			return writer.wait();
		}
		let mut writer = KillOnDrop(writer);
		// SAFETY: the child uses only async-signal-safe calls, never closes
		// a descriptor or execs, and never returns to the test harness.
		let pid = unsafe { libc::fork() };
		assert!(pid >= 0, "fork: {}", io::Error::last_os_error());
		if pid == 0 {
			// SAFETY: sleep and _exit are async-signal-safe. The backstop is
			// longer than the writer and program deadlines combined.
			unsafe {
				libc::sleep(30);
				libc::_exit(0);
			}
		}
		LINGERING.set(Some(pid));
		writer.wait()
	}

	fn end_lingering() -> io::Result<()> {
		let Some(pid) = LINGERING.take() else {
			return Ok(());
		};
		// SAFETY: pid is this thread's own child and has not been reaped.
		let killed = unsafe { libc::kill(pid, libc::SIGKILL) };
		let kill_result = if killed == 0 {
			Ok(())
		} else {
			Err(io::Error::last_os_error())
		};
		loop {
			// SAFETY: wait for exactly the child owned above.
			let waited = unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
			if waited == pid {
				return kill_result;
			}
			let error = io::Error::last_os_error();
			if error.kind() != io::ErrorKind::Interrupted {
				return Err(error);
			}
		}
	}

	/// A completed program must not be explained by the lingering child
	/// having already exited and released its descriptor table.
	fn assert_lingering() {
		let pid = LINGERING
			.get()
			.expect("a child was forked during the write");
		loop {
			let mut status = 0;
			// SAFETY: inspect only our unreaped child, without blocking.
			let waited = unsafe { libc::waitpid(pid, &raw mut status, libc::WNOHANG) };
			if waited == 0 {
				return;
			}
			if waited == pid {
				LINGERING.set(None);
				panic!("the child forked during the write exited early: {status}");
			}
			let error = io::Error::last_os_error();
			if error.kind() == io::ErrorKind::Interrupted {
				continue;
			}
			if error.raw_os_error() == Some(libc::ECHILD) {
				LINGERING.set(None);
			}
			panic!("inspect the child forked during the write: {error}");
		}
	}

	struct KillOnDrop<'a>(&'a mut Child);

	impl KillOnDrop<'_> {
		fn wait(&mut self) -> io::Result<ExitStatus> {
			let deadline = Instant::now() + LIMIT;
			loop {
				if let Some(status) = self.0.try_wait()? {
					return Ok(status);
				}
				if Instant::now() >= deadline {
					return Err(io::Error::new(io::ErrorKind::TimedOut, "program did not finish"));
				}
				thread::sleep(Duration::from_millis(5));
			}
		}
	}

	impl Drop for KillOnDrop<'_> {
		fn drop(&mut self) {
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	/// A fork in the middle of writing a program retains every descriptor
	/// this process holds. The program must run before that child is killed.
	#[test]
	fn a_child_forked_while_the_program_is_written_leaves_it_runnable() {
		let dir = tempfile::tempdir().expect("create the program's directory");
		let program = dir.path().join("forked-while-written");
		let lingering = LingerOnDrop;
		LINGER.set(true);
		write(&program, "#!/bin/sh\nexit 7\n", 0o755);
		LINGER.set(false);
		assert!(LINGERING.get().is_some(), "a child was forked during the write");
		let mut child = Command::new(&program).spawn().expect("run the program");
		let status = KillOnDrop(&mut child).wait().expect("wait for the program");
		assert_eq!(status.code(), Some(7));
		assert_lingering();
		drop(lingering);
	}
}
