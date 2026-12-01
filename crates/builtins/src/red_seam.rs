//! RED seam (not for merge): [`hold`] forks a child that keeps a copy of
//! every descriptor this process has at that moment, as a child another test
//! thread forks keeps them until it execs, only longer: `RED_HOLD_MS` ms
//! (1000 when unset), then it exits without exec.

/// Forks the holder, and reaps it on a thread of its own once it exits.
pub(crate) fn hold() {
	let ms: libc::c_long = std::env::var("RED_HOLD_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(1000);
	let pause = libc::timespec { tv_sec: ms / 1000, tv_nsec: ms % 1000 * 1_000_000 };
	// SAFETY: the child calls only async-signal-safe functions, then _exit.
	let pid = unsafe { libc::fork() };
	assert!(pid >= 0, "fork: {}", std::io::Error::last_os_error());
	if pid == 0 {
		unsafe {
			libc::nanosleep(&pause, std::ptr::null_mut());
			libc::_exit(0);
		}
	}
	std::thread::spawn(move || unsafe {
		libc::waitpid(pid, std::ptr::null_mut(), 0);
	});
}

/// `fs::write` and a chmod to 0755, with [`hold`] in the middle of the
/// write: the old way the tests wrote a program, with a fork while the
/// program is open for writing.
pub(crate) fn write_program(path: &std::path::Path, text: &str) {
	use std::{io::Write as _, os::unix::fs::PermissionsExt as _};

	let mut file = std::fs::File::create(path).unwrap();
	hold();
	file.write_all(text.as_bytes()).unwrap();
	drop(file);
	std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}
