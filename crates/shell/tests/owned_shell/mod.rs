//! A shell a test starts as the leader of a process group of its own, which
//! the test owns ([`Owned`]): however the test leaves it, nothing the shell
//! left in that group outlives the test.

#![allow(dead_code, reason = "each test crate uses a subset")]

use std::{
	io::Read,
	path::Path,
	process::{Child, Command, Output, Stdio},
	sync::{Arc, Mutex, mpsc},
	thread::{self, JoinHandle},
	time::Duration,
};

/// `shell -c script` with `$D` set to `dir`, stdin `/dev/null` and stdout
/// and stderr pipes, leading a process group of its own, which the test
/// owns ([`Owned`]).
pub fn start(shell: &Path, script: &str, dir: &Path) -> Owned {
	use std::os::unix::process::CommandExt;

	let child = Command::new(shell)
		.args(["-c", script])
		.env("D", dir)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.process_group(0)
		.spawn()
		.expect("start the shell");
	let group = libc::pid_t::try_from(child.id()).unwrap();
	Owned { child: Some(child), group }
}

/// A shell the test started ([`start`]) and its process group: everything
/// the shell starts that stays in it. However the test leaves it (the shell
/// ended, the test failed or timed out), the group is killed while the shell
/// is not reaped yet, so no process of it outlives the test, and the group's
/// number cannot name another group meanwhile.
pub struct Owned {
	pub child: Option<Child>,
	pub group: libc::pid_t,
}

impl Owned {
	/// Once the shell has ended (still unreaped), kill its group, reap it,
	/// and return what it wrote to whichever of its pipes the test did not
	/// take.
	pub fn end(self) -> Output {
		self.end_reaping(&Mutex::new(false))
	}

	/// [`end`](Self::end), which kills the group and reaps the shell while it
	/// holds `reaped`, and sets it once the shell is reaped: whoever else
	/// signals the group under that lock while it reads `false` signals a
	/// group whose leader is not reaped yet.
	fn end_reaping(mut self, reaped: &Mutex<bool>) -> Output {
		let mut child = self.child.take().expect("the shell is still the test's");
		let stdout = drain(child.stdout.take());
		let stderr = drain(child.stderr.take());
		let pid = libc::id_t::try_from(child.id()).unwrap();
		// SAFETY: siginfo_t is plain data; waitid with WNOWAIT waits for the
		// child's end and leaves it unreaped.
		unsafe {
			let mut info = std::mem::zeroed::<libc::siginfo_t>();
			libc::waitid(libc::P_PID, pid, &raw mut info, libc::WEXITED | libc::WNOWAIT);
		}
		let status = {
			let mut reaped = reaped.lock().unwrap();
			kill_group(self.group);
			let status = child.wait().expect("reap the shell");
			*reaped = true;
			status
		};
		Output { status, stdout: stdout.join().unwrap(), stderr: stderr.join().unwrap() }
	}

	/// [`end`](Self::end) within `limit`. A shell that has not ended by then
	/// is killed with its group and reaped, and the `Err` holds what `hung`
	/// returns, called with the group first (to list what is in it, say).
	/// `hung` and the kill run while the shell cannot be reaped, so the
	/// group's number names no other group meanwhile. A shell reaped just
	/// after the limit gives an `Err` that says so, and `hung` is not called.
	/// A wait that ends with no result (the reap failed, or a pipe's reader
	/// panicked) is no hang: it panics.
	pub fn end_within(
		self,
		limit: Duration,
		hung: impl FnOnce(libc::pid_t) -> String,
	) -> Result<Output, String> {
		let group = self.group;
		let reaped = Arc::new(Mutex::new(false));
		let (tx, done) = mpsc::channel();
		let reaping = Arc::clone(&reaped);
		thread::spawn(move || tx.send(self.end_reaping(&reaping)));
		match done.recv_timeout(limit) {
			Ok(out) => Ok(out),
			Err(mpsc::RecvTimeoutError::Timeout) => {
				let said = {
					let reaped = reaped.lock().unwrap();
					if *reaped {
						format!("the shell ended, but only after {limit:?}")
					} else {
						let said = hung(group);
						kill_group(group);
						said
					}
				};
				let _ = done.recv_timeout(limit);
				Err(said)
			},
			Err(mpsc::RecvTimeoutError::Disconnected) => {
				panic!("the thread that waits for the shell ended with no result")
			},
		}
	}
}

impl Drop for Owned {
	fn drop(&mut self) {
		if let Some(mut child) = self.child.take() {
			kill_group(self.group);
			let _ = child.wait();
		}
	}
}

/// SIGKILL to every process of `group`, a shell's own group ([`Owned`]).
pub fn kill_group(group: libc::pid_t) {
	// SAFETY: a signal to a process group the test owns; its leader is not
	// reaped yet, so the number names no other group.
	unsafe { libc::killpg(group, libc::SIGKILL) };
}

/// Everything `pipe` yields up to end of file, read on a thread of its own
/// (nothing for a pipe the test took).
fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> JoinHandle<Vec<u8>> {
	thread::spawn(move || {
		let mut bytes = Vec::new();
		if let Some(mut pipe) = pipe {
			let _ = pipe.read_to_end(&mut bytes);
		}
		bytes
	})
}
