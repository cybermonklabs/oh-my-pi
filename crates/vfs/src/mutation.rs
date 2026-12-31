use std::{ffi::CStr, fs, io, os::raw::c_int, path::Path};

use crate::OpenOptions;

/// Opens a native redirection in the forked child. Implementations may use only
/// async-signal-safe operations. A successful call transfers the descriptor.
pub type NativeChildOpen = unsafe fn(&CStr, c_int, u32) -> Result<c_int, NativeChildOpenError>;

/// A child-open failure with an optional static diagnostic for use after fork.
#[derive(Debug)]
pub struct NativeChildOpenError {
	pub errno:  c_int,
	pub detail: Option<&'static str>,
}

#[cfg(unix)]
impl From<io::Error> for NativeChildOpenError {
	fn from(error: io::Error) -> Self {
		Self { errno: error.raw_os_error().unwrap_or(libc::EIO), detail: None }
	}
}

/// How a native operation uses the final component of a pinned directory.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug)]
pub enum NativeAtAccess {
	/// Read the target of the entry when the caller follows symlinks.
	Read { follow: bool },
	/// Change the directory entry without following a final symlink.
	Entry,
	/// Open an existing entry or create a missing one without following a final
	/// symlink.
	Create,
}

#[cfg(target_os = "linux")]
pub type NativeAtGuard =
	fn(std::os::fd::BorrowedFd<'_>, &std::ffi::OsStr, NativeAtAccess) -> io::Result<()>;

/// Admission checks for content and namespace mutations of host files.
///
/// Native fast paths use the same policy as [`crate::Fs`]. Neither these
/// checks nor the following syscalls reserve the inode against a concurrent
/// lock acquisition or path replacement.
#[derive(Clone, Copy, Debug, Default)]
pub struct NativeMutations(
	pub(crate) Option<fn(&Path) -> io::Result<()>>,
	pub(crate) Option<NativeChildOpen>,
	#[cfg(target_os = "linux")] pub(crate) Option<NativeAtGuard>,
);

impl NativeMutations {
	/// The opener that enforces policy in the process applying a deferred
	/// redirection.
	pub const fn child_open(self) -> Option<NativeChildOpen> {
		self.1
	}

	/// Check a host target whose contents may change, following symlinks.
	pub fn check(self, path: &Path) -> io::Result<()> {
		match self.0 {
			Some(check) => check(path),
			None => Ok(()),
		}
	}

	/// Check the directory entry itself, not a symlink's target.
	pub fn check_entry(self, path: &Path) -> io::Result<()> {
		self.check_nofollow(path, false)
	}

	fn check_nofollow(self, path: &Path, create: bool) -> io::Result<()> {
		if let Some(check) = self.0 {
			match fs::symlink_metadata(path) {
				Ok(meta) if meta.is_file() => check(path)?,
				Ok(_) => {},
				Err(err) if absent(&err) => {
					if create {
						check(path)?;
					}
				},
				Err(err) => return Err(err),
			}
		}
		Ok(())
	}

	/// For a native `*at` operation, resolve the leaf from the same pinned
	/// parent. Do not mistake an inaccessible procfs descriptor for a missing
	/// leaf.
	#[cfg(target_os = "linux")]
	pub fn check_entry_at(
		self,
		dir: std::os::fd::BorrowedFd<'_>,
		leaf: &std::ffi::OsStr,
	) -> io::Result<()> {
		self.check_write_at(dir, leaf, false)
	}

	/// Check a writable native open, including the siblings of a missing
	/// sidecar.
	#[cfg(target_os = "linux")]
	pub fn check_write_at(
		self,
		dir: std::os::fd::BorrowedFd<'_>,
		leaf: &std::ffi::OsStr,
		create: bool,
	) -> io::Result<()> {
		use std::os::fd::AsRawFd as _;

		if self.0.is_some() {
			let mut path = std::path::PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd()));
			if let Err(error) = fs::metadata(&path) {
				let access = if create {
					NativeAtAccess::Create
				} else {
					NativeAtAccess::Entry
				};
				return self.2.map_or(Err(error), |check| check(dir, leaf, access));
			}
			path.push(leaf);
			self.check_nofollow(&path, create)?;
		}
		Ok(())
	}

	pub(crate) fn check_open(self, path: &Path, options: &OpenOptions) -> io::Result<()> {
		if self.0.is_none() || options.is_create_new() {
			return Ok(());
		}
		#[cfg(unix)]
		{
			let extra = options.get_custom_flags();
			let exclusive = libc::O_EXCL | libc::O_CREAT;
			if extra & exclusive == exclusive {
				return Ok(());
			}
			if extra & libc::O_NOFOLLOW != 0 {
				return if options.is_writable() || options.is_truncate() || extra & libc::O_TRUNC != 0 {
					self.check_nofollow(path, options.is_create() || extra & libc::O_CREAT != 0)
				} else {
					Ok(())
				};
			}
			if extra & libc::O_TRUNC != 0 {
				return self.check(path);
			}
		}
		if options.is_writable() || options.is_truncate() {
			self.check(path)
		} else {
			Ok(())
		}
	}

	/// Preflight every file before native no-follow, descriptor-relative
	/// removal. The preflight never deletes entries.
	pub(crate) fn check_remove_dir_all(self, path: &Path) -> io::Result<()> {
		if let Some(check) = self.0
			&& fs::symlink_metadata(path)?.is_dir()
		{
			let mut stack = vec![fs::read_dir(path)?];
			while let Some(dir) = stack.last_mut() {
				let Some(entry) = dir.next() else {
					stack.pop();
					continue;
				};
				let entry = entry?;
				let ty = entry.file_type()?;
				if ty.is_dir() {
					stack.push(fs::read_dir(entry.path())?);
				} else if ty.is_file() {
					check(&entry.path())?;
				}
			}
		}
		Ok(())
	}
}

fn absent(err: &io::Error) -> bool {
	matches!(err.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory)
}
