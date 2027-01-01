//! `omp_shell::sys`: the OS-facing pieces of the bash engine.
//!
//! - [`NativeSpawner`]: spawns externals for a [`Host`](crate::bash::Host) and
//!   reports them as [`ExtProc`](crate::bash::ExtProc)s. Unix: each external
//!   leads its own session or process group, or stays in the host's
//!   ([`Sessions`]), via `posix_spawn` where possible; signals, `stop` and
//!   `cont` go to the whole group (the pid alone in the host's); an abandoned
//!   external gets TERM, then KILL after the grace. Windows: `CreateProcessW`
//!   into a Job Object per job (pause via `NtSuspendProcess`, KILL via
//!   `TerminateJobObject`, TERM via `CTRL_BREAK`). Leak checks list and kill
//!   what survives a command.
//! - [`StdFs`] and [`StdFile`]: the engine's [`Fs`](crate::bash::Fs) and
//!   [`File`](crate::bash::File) over `std::fs`, always `Ready` (local
//!   syscalls), for `obash` and tests.
//! - [`std_stream`]: the process's own stdin/stdout/stderr as engine files.
//! - [`Parker`]: blocks a drive loop's thread until the engine may make
//!   progress; on Linux it also waits for the exits of externals spawned with
//!   [`Exits::Park`].
//! - `work` (tests and the `test-support` feature): counts of the engine's own
//!   work (lost wakes, spins, jobs handed to helper threads) that a test reads
//!   from another process.
//! - `proc` (Unix): the process table, session and group membership,
//!   identity-pinned signals.
//! - [`pathext`]: Windows `PATHEXT` executable resolution.
//! - [`shebang`]: `#!` parsing and the in-engine (`SelfShell`) mapping.
//! - [`cmdline`]: Windows command-line quoting.
//!
//! Executors that sandbox or virtualize the filesystem wrap or replace these.

pub mod cmdline;
#[cfg(windows)]
pub mod console;
mod fs;
mod fs_ops;
#[cfg(any(windows, test))]
mod job;
pub mod langinfo;
mod lifecycle;
mod park;
pub mod pathext;
pub mod pcre;
#[cfg(unix)]
pub mod proc;
mod pump;
#[cfg(unix)]
mod ready;
pub mod regex;
mod relay;
pub mod rlimit;
#[cfg(any(target_os = "linux", target_os = "android"))]
mod room;
pub mod shebang;
#[cfg(unix)]
pub mod socket;
mod spawn;
pub mod thread;
pub mod tty;
pub mod uname;
pub mod user;
pub mod utmp;
mod wakers;
#[cfg(any(test, feature = "test-support"))]
pub mod work;

#[cfg(not(unix))]
pub(crate) use fs::BLOCKING_WRITE_CHUNK;
#[cfg(all(test, unix))]
pub(crate) use fs::lag_writers;
#[cfg(all(test, target_os = "linux"))]
pub(crate) use fs::test_probe;
#[cfg(all(test, target_os = "linux"))]
pub(crate) use fs::{CHUNKS_FAILED, hold_writers, in_blocking_writer_process, set_nonblocking};
#[cfg(unix)]
pub(crate) use ready::WRITE_CHUNK;

#[cfg(windows)]
pub(crate) use crate::sys::spawn::break_console_groups;
#[cfg(all(target_os = "linux", any(test, feature = "test-support")))]
#[doc(hidden)]
pub use crate::sys::spawn::timed_waits;
pub(crate) use crate::sys::{
	fs::host_path,
	pump::{
		End,
		os::{OsPipe, pipe as pump_pipe},
	},
	relay::Relays,
	spawn::Started,
};
pub use crate::sys::{
	fs::{StdFile, StdFs, std_stream},
	park::Parker,
	pump::os::settle_kicks as settle_feed_ends,
	relay::{ByteDecoder, OutputDecoding},
	spawn::{
		Exits, Leftover, NativeSpawner, Sessions, SpawnChanges, SpawnConfig, dispositions_changed,
		has_seccomp_tracking,
	},
	wakers::{WaitKey, Wakers},
};

/// The C library's `PATH_MAX`, which zsh sizes path buffers by. Windows has
/// no such limit for the engine's paths, so it takes Linux's.
#[cfg(unix)]
pub const PATH_MAX: usize = libc::PATH_MAX as usize;
#[cfg(not(unix))]
pub const PATH_MAX: usize = 4096;

/// Put back `old`, the mask `pthread_sigmask` read from the calling thread,
/// or the error that refused it. On Linux with the system call on the
/// kernel's 64-signal set, the first word of `old`: glibc's
/// `pthread_sigmask` leaves its internal signals 32 and 33 out of a set it
/// sets, so it would drop a block of them the thread had (one made with
/// the system call). For a forked child (a `pre_exec`, which reports the
/// error over its pipe) and the terminal handovers, which block `SIGTTOU`
/// alone: their callers act on the error. Async-signal-safe.
#[cfg(unix)]
pub(crate) fn try_restore_mask(old: &libc::sigset_t) -> std::io::Result<()> {
	#[cfg(test)]
	if let Some(errno) = injected_restore_failure() {
		return Err(std::io::Error::from_raw_os_error(errno));
	}
	#[cfg(any(target_os = "linux", target_os = "android"))]
	{
		const _: () = assert!(size_of::<libc::sigset_t>() >= size_of::<u64>());
		// SAFETY: `old` is an initialized set at least as large as the
		// kernel's, which the kernel only reads; no old set is wanted.
		let rc = unsafe {
			libc::syscall(
				libc::SYS_rt_sigprocmask,
				libc::SIG_SETMASK,
				std::ptr::from_ref(old).cast::<u64>(),
				std::ptr::null_mut::<u64>(),
				size_of::<u64>(),
			)
		};
		if rc == 0 {
			Ok(())
		} else {
			Err(std::io::Error::last_os_error())
		}
	}
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	{
		// SAFETY: `old` is the mask pthread_sigmask gave this thread.
		let rc = unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, old, std::ptr::null_mut()) };
		if rc == 0 {
			Ok(())
		} else {
			Err(std::io::Error::from_raw_os_error(rc))
		}
	}
}

/// [`try_restore_mask`] in a thread of the shell's process that blocked
/// the shell's signals for a moment (a helper thread's start, the fork with
/// redirections): a restore that fails ends the process
/// ([`mask_not_restored`]), as the thread would go on with them blocked: a
/// signal sent to the process would wait for another thread to take it,
/// and in `obash`, whose engine thread takes them all, none would. Never in
/// a forked child.
#[cfg(unix)]
pub(crate) fn restore_mask(old: &libc::sigset_t) {
	if let Err(err) = try_restore_mask(old) {
		mask_not_restored(err.raw_os_error().unwrap_or(0));
	}
}

#[cfg(all(test, unix))]
thread_local! {
	/// Tests: each restore of the mask on this thread fails with this errno
	/// ([`fail_restores`]); with a pid, not in that process, only in the
	/// children it forks from this thread, which copy the value.
	static FAIL_RESTORES: std::cell::Cell<Option<(i32, Option<u32>)>> =
		const { std::cell::Cell::new(None) };
}

/// Tests: make each restore of the mask on this thread fail with `errno`
/// (`children_only`: only in the processes this thread forks), or with
/// `errno` 0 none any more.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn fail_restores(errno: i32, children_only: bool) {
	let failing = (errno != 0).then(|| (errno, children_only.then(std::process::id)));
	FAIL_RESTORES.with(|f| f.set(failing));
}

/// Tests: the errno a restore on this thread is to fail with now
/// ([`fail_restores`]). Async-signal-safe: a constant thread-local and
/// `getpid`.
#[cfg(all(test, unix))]
fn injected_restore_failure() -> Option<i32> {
	let (errno, spared) = FAIL_RESTORES.with(std::cell::Cell::get)?;
	(spared != Some(std::process::id())).then_some(errno)
}

/// Say on standard error that a thread's signal mask could not be put back
/// ([`restore_mask`]), with the `errno`, and end the process (`abort`).
/// Async-signal-safe: it writes from a buffer on the stack.
#[cfg(unix)]
fn mask_not_restored(errno: i32) -> ! {
	const HEAD: &[u8] = b"omp-shell: the signal mask could not be restored (errno ";
	const TAIL: &[u8] = b"); the thread would go on with the signals it blocked\n";
	let mut line = [0u8; HEAD.len() + 11 + TAIL.len()];
	line[..HEAD.len()].copy_from_slice(HEAD);
	let mut digits = [0u8; 11];
	let mut at = digits.len();
	let mut n = errno.unsigned_abs();
	loop {
		at -= 1;
		digits[at] = b'0' + (n % 10) as u8;
		n /= 10;
		if n == 0 {
			break;
		}
	}
	let number = &digits[at..];
	let mut len = HEAD.len();
	line[len..len + number.len()].copy_from_slice(number);
	len += number.len();
	line[len..len + TAIL.len()].copy_from_slice(TAIL);
	len += TAIL.len();
	// SAFETY: write and abort are async-signal-safe; `line` is valid for
	// `len` bytes.
	unsafe {
		libc::write(libc::STDERR_FILENO, line.as_ptr().cast(), len);
		libc::abort()
	}
}

/// A duplicate of OS handle `h`, close-on-exec: it shares the open file
/// and its position. The caller keeps the object owning `h` alive for the
/// call.
#[cfg(unix)]
pub(crate) fn duplicate_handle(h: crate::bash::OsHandle) -> std::io::Result<std::fs::File> {
	use std::os::fd::{BorrowedFd, RawFd};
	let raw =
		RawFd::try_from(h.0).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
	// SAFETY: the engine object owning `raw` is alive (the caller holds it)
	// for the duration of the borrow, which only duplicates it.
	let fd = unsafe { BorrowedFd::borrow_raw(raw) };
	Ok(std::fs::File::from(fd.try_clone_to_owned()?))
}

#[cfg(windows)]
pub(crate) fn duplicate_handle(h: crate::bash::OsHandle) -> std::io::Result<std::fs::File> {
	use std::os::windows::io::BorrowedHandle;
	let addr =
		usize::try_from(h.0).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
	let raw = std::ptr::with_exposed_provenance_mut::<std::ffi::c_void>(addr);
	// SAFETY: the engine object owning the handle is alive (the caller holds
	// it) for the duration of the borrow, which only duplicates it.
	let borrowed = unsafe { BorrowedHandle::borrow_raw(raw) };
	Ok(std::fs::File::from(borrowed.try_clone_to_owned()?))
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn duplicate_handle(_h: crate::bash::OsHandle) -> std::io::Result<std::fs::File> {
	Err(std::io::ErrorKind::Unsupported.into())
}

/// Whether OS handle `h` is open for writing only (`O_WRONLY`): the write
/// end of a pipe has the read end's inode, so a stream key must leave it
/// out. Windows keys no handle by identity, so nothing there needs it.
#[cfg(unix)]
pub(crate) fn write_only(h: crate::bash::OsHandle) -> bool {
	let Ok(raw) = i32::try_from(h.0) else {
		return false;
	};
	// SAFETY: `fcntl(F_GETFL)` only reads the status flags of a descriptor
	// the caller's object keeps open.
	let flags = unsafe { libc::fcntl(raw, libc::F_GETFL) };
	flags >= 0 && flags & libc::O_ACCMODE == libc::O_WRONLY
}

#[cfg(not(unix))]
pub(crate) const fn write_only(_h: crate::bash::OsHandle) -> bool {
	false
}

/// A reference that keeps the inode of OS handle `h` allocated while it
/// lives, so no new file takes its number: on Linux an `O_PATH` open of the
/// descriptor, which neither reads nor writes. A pipe's writer does not
/// count it as a reader and still gets its broken pipe once every real
/// reader closed. `None` where that open is not there (macOS, Windows, a
/// Linux without `/proc`) or fails: a duplicate of the handle would be a
/// reader, and would keep the writer of a refused pipe or FIFO from its
/// broken pipe until this process exits.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) fn pin_inode(h: crate::bash::OsHandle) -> Option<std::fs::File> {
	use std::os::unix::fs::OpenOptionsExt as _;
	let raw = i32::try_from(h.0).ok()?;
	std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_PATH)
		.open(format!("/proc/self/fd/{raw}"))
		.ok()
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub(crate) const fn pin_inode(_h: crate::bash::OsHandle) -> Option<std::fs::File> {
	None
}

/// The device and inode of every file a descriptor of some process holds
/// open, this process's `pins` ([`pin_inode`]) left out: a pinned pipe,
/// socket or FIFO missing from it has lost both its ends. Read from
/// `/proc/PID/fd`; a process whose descriptors cannot be read (another
/// user's) is left out. `None` when `/proc` cannot be listed.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) fn streams_in_use(
	pins: &[&std::fs::File],
) -> Option<std::collections::HashSet<(u64, u64)>> {
	use std::os::{fd::AsRawFd as _, unix::fs::MetadataExt as _};
	let pins: Vec<i32> = pins.iter().map(|f| f.as_raw_fd()).collect();
	let me = std::process::id();
	let mut open = std::collections::HashSet::new();
	for entry in std::fs::read_dir("/proc").ok()?.flatten() {
		let Some(pid) = entry
			.file_name()
			.to_str()
			.and_then(|s| s.parse::<u32>().ok())
		else {
			continue;
		};
		let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) else {
			continue;
		};
		for fd in fds.flatten() {
			if pid == me
				&& fd
					.file_name()
					.to_str()
					.and_then(|s| s.parse::<i32>().ok())
					.is_some_and(|n| pins.contains(&n))
			{
				continue;
			}
			if let Ok(meta) = std::fs::metadata(fd.path()) {
				open.insert((meta.dev(), meta.ino()));
			}
		}
	}
	Some(open)
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub(crate) const fn streams_in_use(
	_pins: &[&std::fs::File],
) -> Option<std::collections::HashSet<(u64, u64)>> {
	None
}

/// Discard the input a terminal holds and nobody has read yet
/// (`tcflush(TCIFLUSH)`; on Windows `FlushConsoleInputBuffer`). Best effort:
/// `false` when the terminal refused it. What its writer sends after this
/// call is not discarded.
#[cfg(unix)]
pub(crate) fn flush_terminal_input(f: &std::fs::File) -> bool {
	use std::os::fd::AsRawFd as _;
	// SAFETY: tcflush takes a descriptor this `File` owns and an int.
	unsafe { libc::tcflush(f.as_raw_fd(), libc::TCIFLUSH) == 0 }
}

#[cfg(windows)]
pub(crate) fn flush_terminal_input(f: &std::fs::File) -> bool {
	use std::os::windows::io::AsRawHandle as _;
	// SAFETY: the handle is owned by `f`, which lives for the call.
	unsafe {
		windows_sys::Win32::System::Console::FlushConsoleInputBuffer(f.as_raw_handle().cast()) != 0
	}
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn flush_terminal_input(_f: &std::fs::File) -> bool {
	false
}

#[cfg(test)]
mod suites;
