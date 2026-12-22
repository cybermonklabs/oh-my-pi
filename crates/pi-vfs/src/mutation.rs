use std::{fs, io, path::Path};

use crate::OpenOptions;

/// Admission checks for content and namespace mutations of host files.
///
/// Native fast paths use the same policy as [`crate::Fs`]. Neither these
/// checks nor the following syscalls reserve the inode against a concurrent
/// lock acquisition or path replacement.
#[derive(Clone, Copy, Default)]
pub struct NativeMutations(pub(crate) Option<fn(&Path) -> io::Result<()>>);

impl NativeMutations {
	/// Check a host target whose contents may change, following symlinks.
	pub fn check(self, path: &Path) -> io::Result<()> {
		match self.0 {
			Some(check) => check(path),
			None => Ok(()),
		}
	}

	/// Check the directory entry itself, not a symlink's target.
	pub fn check_entry(self, path: &Path) -> io::Result<()> {
		if let Some(check) = self.0 {
			match fs::symlink_metadata(path) {
				Ok(meta) if meta.is_file() => check(path)?,
				Ok(_) => {},
				Err(err) if absent(&err) => {},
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
		use std::os::fd::AsRawFd as _;

		if self.0.is_some() {
			let mut path = std::path::PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd()));
			fs::metadata(&path)?;
			path.push(leaf);
			self.check_entry(&path)?;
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
					self.check_entry(path)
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

	pub(crate) fn rename(self, from: &Path, to: &Path) -> io::Result<()> {
		self.check_entry(from)?;
		self.check_entry(to)?;
		fs::rename(from, to)
	}

	pub(crate) fn remove_file(self, path: &Path) -> io::Result<()> {
		self.check_entry(path)?;
		fs::remove_file(path)
	}

	pub(crate) fn remove_dir_all(self, path: &Path) -> io::Result<()> {
		if let Some(check) = self.0
			&& fs::symlink_metadata(path)?.is_dir()
		{
			// Check every file before asking std to perform its normal no-follow,
			// descriptor-relative removal. The preflight never deletes entries.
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
		fs::remove_dir_all(path)
	}
}

fn absent(err: &io::Error) -> bool {
	matches!(err.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory)
}
