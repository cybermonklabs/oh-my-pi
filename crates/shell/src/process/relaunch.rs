//! The OS side of continuing a shell in another process image: a signal
//! set as OS numbers, the calling thread's signal mask, the dispositions a
//! new image inherits, and the shell's image in an inherited descriptor.
//! The process host hands the work the root left running to a new process
//! with them, and the fault injector's `exec` mode re-executes with them.

#[cfg(unix)]
use std::{
	ffi::{CString, OsString},
	fs,
	io::{self, Read, Seek, SeekFrom, Write},
	os::{
		fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
		unix::ffi::OsStringExt,
	},
	path::PathBuf,
	ptr,
};

use crate::bash::{Platform, SigSet, Signal};

/// OS signal numbers of `set` as bits (n - 1).
pub fn bits_of_set(set: SigSet) -> u64 {
	set.iter()
		.map(|sig| sig.number(Platform::current()))
		.filter(|n| (1..=64).contains(n))
		.fold(0, |bits, n| bits | (1u64 << (n - 1)))
}

/// The signals whose OS numbers are the bits (n - 1) of `bits`.
pub fn set_of_bits(bits: u64) -> SigSet {
	(1..=64u8)
		.filter(|n| bits & (1u64 << (n - 1)) != 0)
		.filter_map(|n| Signal::from_number(n, Platform::current()))
		.fold(SigSet::EMPTY, SigSet::with)
}

/// Bits (n - 1) of the signals 1..=64 in `set`.
#[cfg(unix)]
#[cfg_attr(
	target_os = "macos",
	expect(clippy::trivially_copy_pass_by_ref, reason = "a sigset_t is 128 bytes on Linux")
)]
fn bits_of(set: &libc::sigset_t) -> u64 {
	let mut bits = 0;
	for n in 1..=64 {
		// SAFETY: sigismember only reads the initialized set; a number the
		// platform does not have answers -1.
		if unsafe { libc::sigismember(set, n) } == 1 {
			bits |= 1u64 << (n - 1);
		}
	}
	bits
}

/// The set of signals whose bits (n - 1) are set in `bits`.
#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
fn set_of(bits: u64) -> libc::sigset_t {
	// SAFETY: sigset_t is plain data; sigemptyset initializes it.
	let mut set: libc::sigset_t = unsafe { std::mem::zeroed() };
	// SAFETY: the set is valid and writable.
	unsafe { libc::sigemptyset(&raw mut set) };
	for n in 1..=64 {
		if bits & (1u64 << (n - 1)) != 0 {
			// SAFETY: as above; a number the platform lacks fails harmlessly.
			unsafe { libc::sigaddset(&raw mut set, n) };
		}
	}
	set
}

/// Block every signal in this thread (they stay pending, and pending
/// signals survive `exec` and wait for whichever process takes them);
/// the previous mask.
///
/// # Errors
///
/// When `pthread_sigmask` fails.
#[cfg(unix)]
pub fn block_signals() -> io::Result<u64> {
	// SAFETY: plain data, initialized by sigfillset.
	let mut all: libc::sigset_t = unsafe { std::mem::zeroed() };
	// SAFETY: the set is valid and writable.
	unsafe { libc::sigfillset(&raw mut all) };
	// SAFETY: plain data, written by pthread_sigmask.
	let mut old: libc::sigset_t = unsafe { std::mem::zeroed() };
	// SAFETY: both sets are valid for the call.
	let rc = unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, &raw const all, &raw mut old) };
	if rc != 0 {
		return Err(io::Error::from_raw_os_error(rc));
	}
	Ok(bits_of(&old))
}

/// Set this thread's signal mask to the signals in `bits`.
///
/// On Linux with the system call on the kernel's 64-signal set, which
/// `bits` is: glibc's `sigaddset` refuses its internal signals 32 and 33
/// and its `pthread_sigmask` leaves them out of a set it sets, so either
/// would drop a block of them that [`block_signals`] read.
///
/// # Errors
///
/// When the system call fails.
#[cfg(unix)]
pub fn set_signal_mask(bits: u64) -> io::Result<()> {
	#[cfg(any(target_os = "linux", target_os = "android"))]
	{
		// SAFETY: the kernel only reads the set; the old mask is not
		// wanted.
		let rc = unsafe {
			libc::syscall(
				libc::SYS_rt_sigprocmask,
				libc::SIG_SETMASK,
				&raw const bits,
				ptr::null_mut::<u64>(),
				size_of::<u64>(),
			)
		};
		if rc == 0 {
			Ok(())
		} else {
			Err(io::Error::last_os_error())
		}
	}
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	{
		let set = set_of(bits);
		// SAFETY: the set is valid; the old mask is not wanted.
		let rc = unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &raw const set, ptr::null_mut()) };
		if rc == 0 {
			Ok(())
		} else {
			Err(io::Error::from_raw_os_error(rc))
		}
	}
}

/// Give every signal that is ignored now but not in `entry` (bits n - 1)
/// its default disposition: a new image keeps what `trap ''` ignored, and
/// the restored traps must not mistake it for ignored on entry.
///
/// # Errors
///
/// When a disposition cannot be set.
#[cfg(unix)]
pub fn reset_ignored(entry: u64) -> io::Result<()> {
	for n in 1..=64 {
		if entry & (1u64 << (n - 1)) != 0 || n == libc::SIGKILL || n == libc::SIGSTOP {
			continue;
		}
		// SAFETY: plain data, written by sigaction on success.
		let mut current: libc::sigaction = unsafe { std::mem::zeroed() };
		// SAFETY: a null new action only queries; numbers the platform
		// lacks fail with EINVAL.
		if unsafe { libc::sigaction(n, ptr::null(), &raw mut current) } != 0
			|| current.sa_sigaction != libc::SIG_IGN
		{
			continue;
		}
		// SAFETY: plain data; SIG_DFL with an empty mask is a valid action.
		let mut default: libc::sigaction = unsafe { std::mem::zeroed() };
		default.sa_sigaction = libc::SIG_DFL;
		// SAFETY: the mask is valid and writable.
		unsafe { libc::sigemptyset(&raw mut default.sa_mask) };
		// SAFETY: a valid action for a signal the query accepted.
		if unsafe { libc::sigaction(n, &raw const default, ptr::null_mut()) } != 0 {
			return Err(io::Error::last_os_error());
		}
		crate::sys::dispositions_changed();
	}
	Ok(())
}

/// An unlinked temporary file (no name outlives the hand-over) holding
/// `bytes`, at their start; close-on-exec. No other user can open it: on
/// Linux it has no name at all where the directory allows (`O_TMPFILE`),
/// else it is made new, for its owner alone (mode 0600), and unlinked
/// before anything is written to it.
///
/// # Errors
///
/// When no temporary file can be made or written.
#[cfg(unix)]
pub fn image_file(bytes: &[u8]) -> io::Result<fs::File> {
	use std::os::unix::fs::OpenOptionsExt;
	let fill = |mut file: fs::File| -> io::Result<fs::File> {
		file.write_all(bytes)?;
		file.seek(SeekFrom::Start(0))?;
		Ok(file)
	};
	let pid = std::process::id();
	let mut last = io::Error::from(io::ErrorKind::AlreadyExists);
	for dir in [std::env::temp_dir(), PathBuf::from("/tmp")] {
		// A file system without `O_TMPFILE` refuses it: a named file then.
		#[cfg(target_os = "linux")]
		if let Ok(file) = fs::OpenOptions::new()
			.read(true)
			.write(true)
			.mode(0o600)
			.custom_flags(libc::O_TMPFILE)
			.open(&dir)
		{
			return fill(file);
		}
		for n in 0..16u32 {
			let path = dir.join(format!(".obash-frames-{pid}-{n}"));
			// New (never a file another user made at that name) and for
			// its owner alone: no one else opens it before the unlink.
			let file = match fs::OpenOptions::new()
				.read(true)
				.write(true)
				.create_new(true)
				.mode(0o600)
				.open(&path)
			{
				Ok(file) => file,
				Err(err) => {
					let taken = err.kind() == io::ErrorKind::AlreadyExists;
					last = err;
					if taken {
						continue;
					}
					break;
				},
			};
			fs::remove_file(&path)?;
			return fill(file);
		}
	}
	Err(last)
}

/// [`image_file`] at an fd above the standard streams, without
/// close-on-exec, for the next image of this process.
///
/// # Errors
///
/// As [`image_file`], or when the fd cannot be duplicated.
#[cfg(unix)]
pub fn image_fd(bytes: &[u8]) -> io::Result<RawFd> {
	let file = image_file(bytes)?;
	// F_DUPFD: the lowest free fd ≥ 10, close-on-exec clear (a closed
	// standard stream would otherwise get the image).
	// SAFETY: the fd is open; the duplicate is owned by the caller and
	// handed to the next process image.
	let fd = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD, 10) };
	if fd < 0 {
		return Err(io::Error::last_os_error());
	}
	Ok(fd)
}

/// Read the image from the inherited `fd` and close it.
///
/// # Errors
///
/// When `fd` is not open or cannot be read.
#[cfg(unix)]
pub fn read_image(fd: RawFd) -> io::Result<Vec<u8>> {
	// SAFETY: F_GETFD only reads the descriptor flags.
	if unsafe { libc::fcntl(fd, libc::F_GETFD) } == -1 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: the process that handed the shell over opened this fd for
	// this one alone; nothing in this process has taken it over.
	let mut file = unsafe { fs::File::from_raw_fd(fd) };
	let mut bytes = Vec::new();
	file.read_to_end(&mut bytes)?;
	Ok(bytes)
}

/// A pipe, both ends close-on-exec.
///
/// # Errors
///
/// When the system has no descriptor left.
#[cfg(unix)]
pub fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
	let mut fds = [0 as RawFd; 2];
	#[cfg(any(target_os = "linux", target_os = "android"))]
	// SAFETY: `fds` has room for both ends.
	let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
	#[cfg(not(any(target_os = "linux", target_os = "android")))]
	// SAFETY: as above; close-on-exec is set right after.
	let rc = unsafe {
		let rc = libc::pipe(fds.as_mut_ptr());
		if rc == 0 {
			libc::fcntl(fds[0], libc::F_SETFD, libc::FD_CLOEXEC);
			libc::fcntl(fds[1], libc::F_SETFD, libc::FD_CLOEXEC);
		}
		rc
	};
	if rc != 0 {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: both fds are new and owned here.
	Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// `s` as a C string.
///
/// # Errors
///
/// When `s` holds a NUL byte.
#[cfg(unix)]
pub fn c_string(s: OsString) -> io::Result<CString> {
	CString::new(s.into_vec()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
}

/// The environment of this process as C strings, without `drop`, with
/// `add` (`NAME=value`) at its end.
///
/// # Errors
///
/// When `add` holds a NUL byte.
#[cfg(unix)]
pub fn environment_with(drop: &str, add: OsString) -> io::Result<Vec<CString>> {
	let mut envp: Vec<CString> = std::env::vars_os()
		.filter(|(k, _)| k != drop)
		.map(|(k, v)| {
			let mut pair = k;
			pair.push("=");
			pair.push(v);
			c_string(pair)
		})
		.collect::<io::Result<_>>()?;
	envp.push(c_string(add)?);
	Ok(envp)
}

/// `posix_spawn` of `exe` with each of `sources` at `first` on, in order,
/// and every signal blocked; with `defaults`, every signal at its default
/// too (one this process ignores as well). Nothing of this process runs
/// in the child, and it inherits no other descriptor but the standard
/// streams `streams` marks (in, out, err): the others are the null device
/// in it, so that it holds open no pipe this process's reader waits on
/// unless its work holds it.
///
/// # Errors
///
/// When the spawn fails.
#[cfg(unix)]
pub fn spawn(
	exe: &CString,
	argv: &[CString],
	envp: &[CString],
	sources: &[RawFd],
	first: RawFd,
	defaults: bool,
	streams: [bool; 3],
) -> io::Result<libc::pid_t> {
	let argv: Vec<*mut libc::c_char> = argv
		.iter()
		.map(|a| a.as_ptr().cast_mut())
		.chain([ptr::null_mut()])
		.collect();
	let envp: Vec<*mut libc::c_char> = envp
		.iter()
		.map(|a| a.as_ptr().cast_mut())
		.chain([ptr::null_mut()])
		.collect();
	let check = |rc: libc::c_int| {
		if rc == 0 {
			Ok(())
		} else {
			Err(io::Error::from_raw_os_error(rc))
		}
	};
	let mut flags = libc::POSIX_SPAWN_SETSIGMASK;
	if defaults {
		flags |= libc::POSIX_SPAWN_SETSIGDEF;
	}
	// Only what the file actions name is inherited.
	#[cfg(target_vendor = "apple")]
	{
		flags |= libc::POSIX_SPAWN_CLOEXEC_DEFAULT;
	}
	#[cfg(not(target_vendor = "apple"))]
	let closed: Vec<RawFd> = inherited_fds()
		.into_iter()
		.filter(|fd| !sources.contains(fd))
		.collect();
	// SAFETY: plain data, initialized by the init calls below before use
	// and destroyed after the spawn; every pointer passed stays valid for
	// the call.
	unsafe {
		let mut actions: libc::posix_spawn_file_actions_t = std::mem::zeroed();
		check(libc::posix_spawn_file_actions_init(&raw mut actions))?;
		let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
		if let Err(err) = check(libc::posix_spawnattr_init(&raw mut attr)) {
			libc::posix_spawn_file_actions_destroy(&raw mut actions);
			return Err(err);
		}
		let mut all: libc::sigset_t = std::mem::zeroed();
		libc::sigfillset(&raw mut all);
		// `KILL` and `STOP` keep their only disposition.
		let mut dfl = all;
		libc::sigdelset(&raw mut dfl, libc::SIGKILL);
		libc::sigdelset(&raw mut dfl, libc::SIGSTOP);
		let mut result = check(libc::posix_spawnattr_setsigmask(&raw mut attr, &raw const all))
			.and_then(|()| check(libc::posix_spawnattr_setsigdefault(&raw mut attr, &raw const dfl)))
			.and_then(|()| check(libc::posix_spawnattr_setflags(&raw mut attr, flags as _)));
		#[cfg(not(target_vendor = "apple"))]
		for &fd in &closed {
			result = result
				.and_then(|()| check(libc::posix_spawn_file_actions_addclose(&raw mut actions, fd)));
		}
		for (n, &src) in sources.iter().enumerate() {
			result = result.and_then(|()| {
				check(libc::posix_spawn_file_actions_adddup2(&raw mut actions, src, first + n as RawFd))
			});
		}
		for (fd, mode) in [(0, libc::O_RDONLY), (1, libc::O_WRONLY), (2, libc::O_WRONLY)] {
			let kept = streams[fd as usize];
			result = result.and_then(|()| match kept {
				// Named, so that it stays open (Apple: `CLOEXEC_DEFAULT`).
				true if cfg!(target_vendor = "apple") => {
					check(libc::posix_spawn_file_actions_adddup2(&raw mut actions, fd, fd))
				},
				true => Ok(()),
				false => check(libc::posix_spawn_file_actions_addopen(
					&raw mut actions,
					fd,
					c"/dev/null".as_ptr(),
					mode,
					0,
				)),
			});
		}
		let mut pid: libc::pid_t = 0;
		let result = result.and_then(|()| {
			check(libc::posix_spawn(
				&raw mut pid,
				exe.as_ptr(),
				&raw const actions,
				&raw const attr,
				argv.as_ptr(),
				envp.as_ptr(),
			))
		});
		libc::posix_spawnattr_destroy(&raw mut attr);
		libc::posix_spawn_file_actions_destroy(&raw mut actions);
		result.map(|()| pid)
	}
}

/// The descriptors above the standard streams that a new image of this
/// process would inherit (no close-on-exec).
#[cfg(all(unix, not(target_vendor = "apple")))]
fn inherited_fds() -> Vec<RawFd> {
	let inherited = |fd: RawFd| {
		// SAFETY: F_GETFD only reads the descriptor flags.
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
		flags != -1 && flags & libc::FD_CLOEXEC == 0
	};
	#[cfg(any(target_os = "linux", target_os = "android"))]
	if let Ok(dir) = fs::read_dir("/proc/self/fd") {
		// The directory's own fd is close-on-exec.
		return dir
			.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
			.filter(|&fd| fd > 2 && inherited(fd))
			.collect();
	}
	// SAFETY: getdtablesize takes no argument.
	let top = unsafe { libc::getdtablesize() }.clamp(3, 65536);
	(3..top).filter(|&fd| inherited(fd)).collect()
}
