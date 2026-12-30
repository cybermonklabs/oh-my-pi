//! `pi_shell::sys`: the OS-facing pieces of the bash engine.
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
#[cfg(target_os = "macos")]
pub(crate) mod fifo_pair;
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

#[cfg(not(unix))]
pub(crate) use fs::BLOCKING_WRITE_CHUNK;
#[cfg(all(test, target_os = "linux"))]
pub(crate) use fs::{CHUNKS_FAILED, hold_writers, in_blocking_writer_process, test_probe};
#[cfg(unix)]
pub(crate) use ready::WRITE_CHUNK;

#[cfg(windows)]
pub(crate) use crate::sys::spawn::break_console_groups;
pub use crate::sys::{
	fs::{StdFile, StdFs, std_stream},
	park::Parker,
	relay::{ByteDecoder, OutputDecoding},
	spawn::{Exits, Leftover, NativeSpawner, Sessions, SpawnConfig, dispositions_changed},
	wakers::{WaitKey, Wakers},
};
pub(crate) use crate::sys::{pump::End, relay::Relays, spawn::Started};

/// The C library's `PATH_MAX`, which zsh sizes path buffers by. Windows has
/// no such limit for the engine's paths, so it takes Linux's.
#[cfg(unix)]
pub const PATH_MAX: usize = libc::PATH_MAX as usize;
#[cfg(not(unix))]
pub const PATH_MAX: usize = 4096;

/// Put back `old`, the mask `pthread_sigmask` read from the calling thread.
/// On Linux with the system call on the kernel's 64-signal set, the first
/// word of `old`: glibc's `pthread_sigmask` leaves its internal signals 32
/// and 33 out of a set it sets, so it would drop a block of them the thread
/// had (one made with the system call). Async-signal-safe: a forked child
/// calls it too.
#[cfg(unix)]
pub(crate) fn restore_mask(old: &libc::sigset_t) {
	#[cfg(any(target_os = "linux", target_os = "android"))]
	{
		const _: () = assert!(size_of::<libc::sigset_t>() >= size_of::<u64>());
		// SAFETY: `old` is an initialized set at least as large as the
		// kernel's, which the kernel only reads; no old set is wanted.
		unsafe {
			libc::syscall(
				libc::SYS_rt_sigprocmask,
				libc::SIG_SETMASK,
				std::ptr::from_ref(old).cast::<u64>(),
				std::ptr::null_mut::<u64>(),
				size_of::<u64>(),
			)
		};
	}
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	{
		// SAFETY: `old` is the mask pthread_sigmask gave this thread.
		unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, old, std::ptr::null_mut()) };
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
pub(crate) fn write_only(_h: crate::bash::OsHandle) -> bool {
	false
}

/// A reference that keeps the inode of OS handle `h` allocated while it
/// lives, so no new file takes its number. On Linux it is an `O_PATH` open
/// of the descriptor, which neither reads nor writes: a pipe's writer does
/// not count it as a reader and still gets its broken pipe once every real
/// reader closed. Where that open is not there (macOS, Windows, a Linux
/// without `/proc`) it is a duplicate of the handle, which does count as a
/// reader: the writer of a refused pipe or FIFO then gets its broken pipe
/// only once this process exits. `None` when neither can be made.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) fn pin_inode(h: crate::bash::OsHandle) -> Option<std::fs::File> {
	use std::os::unix::fs::OpenOptionsExt as _;
	let raw = i32::try_from(h.0).ok()?;
	std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_PATH)
		.open(format!("/proc/self/fd/{raw}"))
		.or_else(|_| duplicate_handle(h))
		.ok()
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub(crate) fn pin_inode(h: crate::bash::OsHandle) -> Option<std::fs::File> {
	duplicate_handle(h).ok()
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
