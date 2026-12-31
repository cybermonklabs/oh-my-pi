use std::{io, path::Path};

/// Admission check for operations that open a new host file descriptor for
/// reading. It does not reserve the inode against path replacement.
#[derive(Clone, Copy, Debug, Default)]
pub struct NativeReads {
	pub(crate) check:    Option<fn(&Path) -> io::Result<()>>,
	pub(crate) needed:   Option<fn() -> bool>,
	#[cfg(target_os = "linux")]
	pub(crate) check_at: Option<crate::NativeAtGuard>,
}

impl NativeReads {
	pub(crate) fn needed(self) -> bool {
		self.needed.is_some_and(|needed| needed())
	}

	/// Check a host path before opening it, following symlinks.
	pub fn check(self, path: &Path) -> io::Result<()> {
		match self.check {
			Some(check) => check(path),
			None => Ok(()),
		}
	}

	pub(crate) fn check_open(self, path: &Path, options: &crate::OpenOptions) -> io::Result<()> {
		if !options.is_read()
			|| options.is_create_new()
			|| options.is_writable()
			|| options.is_truncate()
		{
			return Ok(());
		}
		#[cfg(unix)]
		{
			let extra = options.get_custom_flags();
			let exclusive = libc::O_EXCL | libc::O_CREAT;
			if extra & exclusive == exclusive || extra & libc::O_TRUNC != 0 {
				return Ok(());
			}
			if extra & libc::O_NOFOLLOW != 0 {
				return self.check_nofollow(path);
			}
		}
		self.check(path)
	}

	/// Check an open that will not follow the final symlink.
	#[cfg(unix)]
	pub fn check_nofollow(self, path: &Path) -> io::Result<()> {
		if self.needed() && !std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink()) {
			return self.check(path);
		}
		Ok(())
	}

	/// Check the leaf of the same pinned directory that the caller will pass
	/// to `openat`, even if its original path now names a different inode.
	#[cfg(target_os = "linux")]
	pub fn check_at(
		self,
		dir: std::os::fd::BorrowedFd<'_>,
		leaf: &std::ffi::OsStr,
		follow: bool,
	) -> io::Result<()> {
		if !self.needed() {
			return Ok(());
		}
		self.check_at_needed(dir, leaf, follow)
	}

	/// As [`Self::check_at`], after the caller has found that checks are needed.
	#[cfg(target_os = "linux")]
	pub(crate) fn check_at_needed(
		self,
		dir: std::os::fd::BorrowedFd<'_>,
		leaf: &std::ffi::OsStr,
		follow: bool,
	) -> io::Result<()> {
		use std::{
			ffi::OsStr,
			io::Write as _,
			os::{fd::AsRawFd as _, unix::ffi::OsStrExt as _},
		};
		// A Linux path component is at most 255 bytes. The rest holds
		// `/proc/self/fd/`, the decimal descriptor, and one slash.
		let mut bytes = [0; 255 + 32];
		let capacity = bytes.len();
		let mut prefix = bytes.as_mut_slice();
		write!(prefix, "/proc/self/fd/{}", dir.as_raw_fd())?;
		let end = capacity - prefix.len();
		// An inaccessible procfs directory must not look like a missing leaf.
		if let Err(error) = std::fs::metadata(Path::new(OsStr::from_bytes(&bytes[..end]))) {
			return self
				.check_at
				.map_or(Err(error), |check| check(dir, leaf, crate::NativeAtAccess::Read { follow }));
		}
		bytes[end] = b'/';
		let len = end + 1 + leaf.as_bytes().len();
		let Some(tail) = bytes.get_mut(end + 1..len) else {
			return Err(io::Error::from_raw_os_error(libc::ENAMETOOLONG));
		};
		tail.copy_from_slice(leaf.as_bytes());
		let path = Path::new(OsStr::from_bytes(&bytes[..len]));
		if !follow && std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink()) {
			return Ok(());
		}
		self.check(path)
	}
}
