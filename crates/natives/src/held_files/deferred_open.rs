use std::{
	ffi::{CStr, c_int},
	io,
	os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd},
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
		return open(path, flags, mode).map(OwnedFd::into_raw_fd);
	}
	if flags & libc::O_CREAT != 0 && sidecar_stem(path).is_some() && is_missing(path) {
		// Refuse a held sibling before creating an absent sidecar.
		check_siblings(path, false)?;
	}
	let fd = open(path, flags & !libc::O_TRUNC, mode)?;
	check_opened(path, fd.as_raw_fd(), flags, truncate_locked)?;
	Ok(fd.into_raw_fd())
}

fn check_opened(
	path: &CStr,
	fd: c_int,
	flags: c_int,
	truncate: impl FnOnce(c_int) -> io::Result<()>,
) -> io::Result<()> {
	// On Linux O_TRUNC has no effect on FIFOs and terminal devices.
	if fd_stat(fd)?.st_mode & libc::S_IFMT != libc::S_IFREG {
		return Ok(());
	}
	let truncating = flags & libc::O_TRUNC != 0;
	let requested = check_siblings(path, truncating)?;
	let mut resolved = [0; libc::PATH_MAX as usize];
	let resolved = match fd_path(fd, &mut resolved) {
		Some(resolved) if resolved != path => check_siblings(resolved, truncating)?,
		_ => [None, None],
	};
	check_locks(fd)?;
	if truncating {
		// A WAL writer can hold locks on either sibling while the WAL itself is
		// unlocked. A write-protected regular sibling prevents taking the
		// reservation, so refuse. An absent sibling has no inode to reserve
		// against concurrent creation.
		for sibling in requested.iter().chain(&resolved).flatten() {
			set_write_lock(sibling.as_raw_fd(), libc::F_WRLCK).map_err(|_| busy())?;
		}
		// Keep every sibling descriptor until truncation ends: closing even one
		// descriptor would drop the child's POSIX locks on any matching inode.
		truncate(fd)?;
	}
	Ok(())
}

fn is_missing(path: &CStr) -> bool {
	let mut info = std::mem::MaybeUninit::<libc::stat>::uninit();
	// SAFETY: path is NUL-terminated and info has space for a stat result.
	let result = unsafe { libc::stat(path.as_ptr(), info.as_mut_ptr()) };
	result < 0 && io::Error::last_os_error().kind() == io::ErrorKind::NotFound
}

fn open(path: &CStr, flags: c_int, mode: u32) -> io::Result<OwnedFd> {
	// SAFETY: path is NUL-terminated and mode is the creation mode.
	let fd = unsafe { libc::open(path.as_ptr(), flags, mode) };
	if fd < 0 {
		Err(io::Error::last_os_error())
	} else {
		// SAFETY: open returned a new descriptor owned by this child.
		Ok(unsafe { OwnedFd::from_raw_fd(fd) })
	}
}

fn busy() -> io::Error {
	io::Error::from_raw_os_error(libc::EBUSY)
}

fn check_locks(fd: c_int) -> io::Result<()> {
	if is_locked(fd, libc::F_GETLK)? || is_locked(fd, libc::F_OFD_GETLK)? {
		return Err(busy());
	}
	Ok(())
}

fn set_write_lock(fd: c_int, kind: c_int) -> io::Result<()> {
	// SAFETY: flock is plain data. Zero length means through end of file.
	let mut lock: libc::flock = unsafe { std::mem::zeroed() };
	lock.l_type = kind as libc::c_short;
	lock.l_whence = libc::SEEK_SET as libc::c_short;
	// SAFETY: lock is initialized and fd is the child's regular writable file.
	if unsafe { libc::fcntl(fd, libc::F_SETLK, &lock) } == 0 {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}

fn truncate_locked(fd: c_int) -> io::Result<()> {
	// Reserve the target inode as well as its siblings until ftruncate
	// completes.
	set_write_lock(fd, libc::F_WRLCK).map_err(|error| match error.raw_os_error() {
		Some(libc::EAGAIN | libc::EACCES) => busy(),
		_ => error,
	})?;
	// SAFETY: fd is an open, writable regular file owned by this child.
	if unsafe { libc::ftruncate(fd, 0) } != 0 {
		return Err(io::Error::last_os_error());
	}
	set_write_lock(fd, libc::F_UNLCK)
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

fn check_siblings(path: &CStr, truncating: bool) -> io::Result<[Option<OwnedFd>; 2]> {
	let mut opened = [None, None];
	let Some((stem, wal)) = sidecar_stem(path) else {
		return Ok(opened);
	};
	let mut sibling = [0_u8; libc::PATH_MAX as usize];
	for (slot, suffix) in opened
		.iter_mut()
		.zip([b"".as_slice(), b"-shm"])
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
		*slot = check_sibling(name, truncating)?;
	}
	Ok(opened)
}

fn sidecar_stem(path: &CStr) -> Option<(&[u8], bool)> {
	let path = path.to_bytes();
	let name = path.rsplit(|&byte| byte == b'/').next().unwrap_or_default();
	let (base, wal) = sidecar_base(name)?;
	Some((&path[..path.len() - name.len() + base.len()], wal))
}

fn check_sibling(path: &CStr, truncating: bool) -> io::Result<Option<OwnedFd>> {
	let flags = libc::O_CLOEXEC | libc::O_NONBLOCK;
	let readable = open(path, flags | libc::O_RDONLY, 0);
	let (fd, writable) = match readable {
		Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
			(open(path, flags | libc::O_WRONLY, 0), true)
		},
		result => (result, false),
	};
	let fd = match fd {
		Ok(fd) => fd,
		Err(error)
			if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) =>
		{
			return Ok(None);
		},
		Err(_) if truncating => return Err(busy()),
		Err(error) => return Err(error),
	};
	let info = fd_stat(fd.as_raw_fd())?;
	if info.st_mode & libc::S_IFMT != libc::S_IFREG {
		return Ok(None);
	}
	check_locks(fd.as_raw_fd())?;
	if !truncating {
		return Ok(None);
	}
	if writable {
		return Ok(Some(fd));
	}
	let write_fd = open(path, flags | libc::O_WRONLY, 0).map_err(|_| busy())?;
	let write_info = fd_stat(write_fd.as_raw_fd()).map_err(|_| busy())?;
	if (info.st_dev, info.st_ino) != (write_info.st_dev, write_info.st_ino) {
		return Err(busy());
	}
	Ok(Some(write_fd))
}

#[cfg(test)]
mod tests {
	use std::{ffi::CString, fs::File, os::unix::ffi::OsStrExt};

	use super::*;

	#[test]
	fn wal_truncation_keeps_both_sibling_locks_until_the_truncate() {
		let dir = tempfile::tempdir().unwrap();
		let database = File::create(dir.path().join("store")).unwrap();
		let shm = File::create(dir.path().join("store-shm")).unwrap();
		let path = dir.path().join("store-wal");
		std::fs::write(&path, b"previous WAL data").unwrap();
		let wal = File::options().write(true).open(&path).unwrap();
		let path = CString::new(path.as_os_str().as_bytes()).unwrap();
		let siblings = [database.as_raw_fd(), shm.as_raw_fd()];
		let assert_locked = |locked| {
			for sibling in siblings {
				assert_eq!(is_locked(sibling, libc::F_OFD_GETLK).unwrap(), locked);
			}
		};
		assert_locked(false);
		check_opened(&path, wal.as_raw_fd(), libc::O_TRUNC, |fd| {
			assert_locked(true);
			truncate_locked(fd)
		})
		.unwrap();
		assert_eq!(wal.metadata().unwrap().len(), 0);
		assert_locked(false);
	}
}
