use std::{
	ffi::{CStr, c_int},
	io,
};

use super::{
	linux::{is_locked, sidecar_base},
	ofd_locks::fd_stat,
};

/// Open a deferred redirection after the child has applied the earlier ones.
/// Only async-signal-safe calls and stack data may be used here.
pub(crate) unsafe fn open_sqlite_child_redirection(
	path: &CStr,
	flags: c_int,
	mode: u32,
) -> io::Result<c_int> {
	if flags & libc::O_EXCL != 0 || flags & (libc::O_ACCMODE | libc::O_TRUNC) == 0 {
		return open(path, flags, mode);
	}
	check_siblings(path)?;
	// Keep the descriptor used by the lock check for the actual truncation.
	let fd = open(path, flags & !libc::O_TRUNC, mode)?;
	if let Err(error) = check_opened(path, fd, flags) {
		// SAFETY: this child owns fd and has issued no duplicates of it.
		unsafe { libc::close(fd) };
		return Err(error);
	}
	Ok(fd)
}

fn check_opened(path: &CStr, fd: c_int, flags: c_int) -> io::Result<()> {
	// On Linux O_TRUNC has no effect on FIFOs and terminal devices.
	if fd_stat(fd)?.st_mode & libc::S_IFMT != libc::S_IFREG {
		return Ok(());
	}
	check_siblings(path)?;
	let mut resolved = [0; libc::PATH_MAX as usize];
	if let Some(resolved) = fd_path(fd, &mut resolved)
		&& resolved != path
	{
		check_siblings(resolved)?;
	}
	check_locks(fd)?;
	if flags & libc::O_TRUNC != 0 {
		truncate_locked(fd)?;
	}
	Ok(())
}

fn open(path: &CStr, flags: c_int, mode: u32) -> io::Result<c_int> {
	// SAFETY: path is NUL-terminated and mode is the creation mode.
	let fd = unsafe { libc::open(path.as_ptr(), flags, mode) };
	if fd < 0 {
		Err(io::Error::last_os_error())
	} else {
		Ok(fd)
	}
}

fn check_locks(fd: c_int) -> io::Result<()> {
	if is_locked(fd, libc::F_GETLK)? || is_locked(fd, libc::F_OFD_GETLK)? {
		return Err(io::Error::from_raw_os_error(libc::EBUSY));
	}
	Ok(())
}

fn truncate_locked(fd: c_int) -> io::Result<()> {
	// Reserve the whole inode across ftruncate so a peer cannot acquire a
	// conflicting lock between the check and the destructive operation.
	// SAFETY: flock is plain data. Zero length means through end of file.
	let mut lock: libc::flock = unsafe { std::mem::zeroed() };
	lock.l_type = libc::F_WRLCK as libc::c_short;
	lock.l_whence = libc::SEEK_SET as libc::c_short;
	// SAFETY: lock is initialized and fd is the child's regular writable file.
	unsafe {
		if libc::fcntl(fd, libc::F_SETLK, &lock) != 0 {
			let error = io::Error::last_os_error();
			return Err(match error.raw_os_error() {
				Some(libc::EAGAIN | libc::EACCES) => io::Error::from_raw_os_error(libc::EBUSY),
				_ => error,
			});
		}
		if libc::ftruncate(fd, 0) != 0 {
			return Err(io::Error::last_os_error());
		}
		lock.l_type = libc::F_UNLCK as libc::c_short;
		if libc::fcntl(fd, libc::F_SETLK, &lock) != 0 {
			return Err(io::Error::last_os_error());
		}
	}
	Ok(())
}

fn fd_path(fd: c_int, resolved: &mut [u8]) -> Option<&CStr> {
	const PREFIX: &[u8] = b"/proc/self/fd/";
	let mut path = [0_u8; PREFIX.len() + 10 + 1];
	let mut number = fd as u32;
	let mut at = path.len() - 1;
	loop {
		at -= 1;
		path[at] = b'0' + (number % 10) as u8;
		number /= 10;
		if number == 0 {
			break;
		}
	}
	path[at - PREFIX.len()..at].copy_from_slice(PREFIX);
	let path = &path[at - PREFIX.len()..];
	// SAFETY: path is NUL-terminated and resolved is writable for its length.
	let len =
		unsafe { libc::readlink(path.as_ptr().cast(), resolved.as_mut_ptr().cast(), resolved.len()) };
	let len = usize::try_from(len).ok()?;
	*resolved.get_mut(len)? = 0;
	CStr::from_bytes_with_nul(&resolved[..=len]).ok()
}

fn check_siblings(path: &CStr) -> io::Result<()> {
	let path = path.to_bytes();
	let name = path.rsplit(|&byte| byte == b'/').next().unwrap_or_default();
	let Some((base, wal)) = sidecar_base(name) else {
		return Ok(());
	};
	let stem = &path[..path.len() - name.len() + base.len()];
	let mut sibling = [0_u8; libc::PATH_MAX as usize];
	for suffix in [b"".as_slice(), b"-shm"]
		.into_iter()
		.take(if wal { 2 } else { 1 })
	{
		let end = stem.len() + suffix.len();
		if end >= sibling.len() {
			return Err(io::Error::from_raw_os_error(libc::ENAMETOOLONG));
		}
		sibling[..stem.len()].copy_from_slice(stem);
		sibling[stem.len()..end].copy_from_slice(suffix);
		// SAFETY: the stack buffer includes a zero terminator after the path.
		let name = unsafe { CStr::from_bytes_with_nul_unchecked(&sibling[..=end]) };
		check_sibling(name)?;
	}
	Ok(())
}

fn check_sibling(path: &CStr) -> io::Result<()> {
	let flags = libc::O_CLOEXEC | libc::O_NONBLOCK;
	let fd = match open(path, flags | libc::O_RDONLY, 0) {
		Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
			open(path, flags | libc::O_WRONLY, 0)
		},
		result => result,
	};
	let fd = match fd {
		Ok(fd) => fd,
		Err(error)
			if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) =>
		{
			return Ok(());
		},
		Err(error) => return Err(error),
	};
	let result = fd_stat(fd).and_then(|info| {
		if info.st_mode & libc::S_IFMT == libc::S_IFREG {
			check_locks(fd)
		} else {
			Ok(())
		}
	});
	// SAFETY: the child owns the probe and has not taken any locks yet.
	unsafe { libc::close(fd) };
	result
}
