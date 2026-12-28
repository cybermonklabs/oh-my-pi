use std::{
	ffi::CString,
	fs::{self, File, OpenOptions},
	io,
	os::unix::{
		ffi::OsStrExt,
		fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
	},
	path::{Path, PathBuf},
};

use super::{AnchorState, EntryKind, Identity, Probe};
use crate::file_lock::unix as file_lock;

/// Errno-style name for a raw OS error.
pub const fn os_error_code(errno: i32) -> Option<&'static str> {
	Some(match errno {
		libc::ENOENT => "ENOENT",
		libc::EEXIST => "EEXIST",
		libc::EXDEV => "EXDEV",
		libc::ELOOP => "ELOOP",
		libc::ENOTDIR => "ENOTDIR",
		libc::EISDIR => "EISDIR",
		libc::EACCES => "EACCES",
		libc::EPERM => "EPERM",
		libc::ENOLCK => "ENOLCK",
		libc::EBADF => "EBADF",
		libc::EINVAL => "EINVAL",
		libc::EBUSY => "EBUSY",
		libc::ENOSPC => "ENOSPC",
		libc::EROFS => "EROFS",
		libc::ENOTSUP => "ENOTSUP",
		libc::ENOSYS => "ENOTSUP",
		code if code == libc::EOPNOTSUPP => "EOPNOTSUPP",
		_ => return None,
	})
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "ios"))]
fn c_path(path: &Path) -> io::Result<CString> {
	Ok(CString::new(path.as_os_str().as_bytes())?)
}

/// A directory opened by handle; its gate is `flock` on that handle.
pub struct Directory {
	file:    File,
	volume:  u64,
	file_id: u64,
	held:    bool,
}

impl Directory {
	pub fn open(path: &Path) -> io::Result<Self> {
		let file = OpenOptions::new()
			.read(true)
			.custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
			.open(path)?;
		let metadata = file.metadata()?;
		Ok(Self { volume: metadata.dev(), file_id: metadata.ino(), file, held: false })
	}

	pub const fn identity(&self) -> (u64, u64) {
		(self.volume, self.file_id)
	}

	/// `flock(LOCK_EX | LOCK_NB)` on the directory's own descriptor. Two
	/// handles contend even inside one process: the lock belongs to the open
	/// file description.
	pub fn try_lock(&mut self) -> io::Result<bool> {
		if self.held {
			return Ok(true);
		}
		match try_flock(&self.file) {
			Ok(true) => {
				self.held = true;
				Ok(true)
			},
			other => other,
		}
	}

	pub fn unlock(&mut self) -> io::Result<()> {
		if !self.held {
			return Ok(());
		}
		flock(&self.file, libc::LOCK_UN)?;
		self.held = false;
		Ok(())
	}
}

/// `flock(2)` on `file`'s own descriptor.
fn flock(file: &File, operation: libc::c_int) -> io::Result<()> {
	use std::os::fd::AsRawFd;

	// SAFETY: `file` owns a live descriptor for the duration of the call.
	if unsafe { libc::flock(file.as_raw_fd(), operation) } == 0 {
		return Ok(());
	}
	Err(io::Error::last_os_error())
}

/// Exclusive `flock` without waiting: `false` on contention.
fn try_flock(file: &File) -> io::Result<bool> {
	match flock(file, libc::LOCK_EX | libc::LOCK_NB) {
		Ok(()) => Ok(true),
		Err(error) if error.raw_os_error() == Some(libc::EWOULDBLOCK) => Ok(false),
		Err(error) => Err(error),
	}
}

/// A lease on an existing record file.
pub struct Lease {
	file:    File,
	volume:  u64,
	file_id: u64,
	held:    bool,
}

impl Lease {
	/// Opens read-write (the Linux record lock needs it), never creates, never
	/// follows a final symlink, never blocks on a FIFO.
	pub fn open_existing(path: &Path, _windows_key: &str) -> io::Result<Self> {
		let file = OpenOptions::new()
			.read(true)
			.write(true)
			.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
			.open(path)?;
		let metadata = file.metadata()?;
		if !metadata.is_file() {
			return Err(io::Error::new(
				io::ErrorKind::InvalidInput,
				"lease target is not a regular file",
			));
		}
		Ok(Self { volume: metadata.dev(), file_id: metadata.ino(), file, held: false })
	}

	pub const fn identity(&self) -> (u64, u64) {
		(self.volume, self.file_id)
	}

	pub fn try_lock(&mut self) -> io::Result<bool> {
		if self.held {
			return Ok(true);
		}
		let acquired = file_lock::lock_exclusive(&self.file)?;
		self.held = acquired;
		Ok(acquired)
	}

	pub fn unlock(&mut self) -> io::Result<()> {
		if !self.held {
			return Ok(());
		}
		unlock_exclusive(&self.file)?;
		self.held = false;
		Ok(())
	}
}

#[cfg(target_os = "linux")]
fn unlock_exclusive(file: &File) -> io::Result<()> {
	file_lock::whole_file_lock(file, libc::F_OFD_SETLK, libc::F_UNLCK as libc::c_short).map(|_| ())
}

#[cfg(not(target_os = "linux"))]
fn unlock_exclusive(file: &File) -> io::Result<()> {
	file.unlock()
}

/// Observes the lease without taking it (see `file_lock::unix::is_held`).
#[cfg(not(target_os = "android"))]
pub fn probe(path: &Path, _windows_key: &str) -> io::Result<Probe> {
	let file = match OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
		.open(path)
	{
		Ok(file) => file,
		Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Probe::Absent),
		Err(error) => return Err(error),
	};
	let conflicting =
		file_lock::whole_file_lock(&file, file_lock::PROBE_COMMAND, libc::F_RDLCK as libc::c_short)?;
	Ok(if conflicting == libc::F_UNLCK as libc::c_short {
		Probe::Free
	} else {
		Probe::Held
	})
}

#[cfg(target_os = "android")]
pub fn probe(_path: &Path, _windows_key: &str) -> io::Result<Probe> {
	Err(io::ErrorKind::Unsupported.into())
}

pub fn identity(path: &Path, follow: bool) -> io::Result<Option<Identity>> {
	let metadata = if follow {
		fs::metadata(path)
	} else {
		fs::symlink_metadata(path)
	};
	let metadata = match metadata {
		Ok(metadata) => metadata,
		Err(error)
			if error.kind() == io::ErrorKind::NotFound
				|| error.raw_os_error() == Some(libc::ENOTDIR) =>
		{
			return Ok(None);
		},
		Err(error) => return Err(error),
	};
	let file_type = metadata.file_type();
	let kind = if file_type.is_symlink() {
		EntryKind::Symlink
	} else if file_type.is_dir() {
		EntryKind::Directory
	} else if file_type.is_file() {
		EntryKind::File
	} else {
		EntryKind::Other
	};
	Ok(Some(Identity {
		volume: metadata.dev(),
		file_id: metadata.ino(),
		kind,
		nlink: metadata.nlink(),
		size: metadata.len(),
	}))
}

/// Never replaces `to`.
#[cfg(target_os = "linux")]
pub fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
	let from = c_path(from)?;
	let to = c_path(to)?;
	// SAFETY: both paths are live NUL-terminated strings for the duration of
	// the call; `renameat2` takes no other pointers.
	let result = unsafe {
		libc::syscall(
			libc::SYS_renameat2,
			libc::AT_FDCWD,
			from.as_ptr(),
			libc::AT_FDCWD,
			to.as_ptr(),
			libc::RENAME_NOREPLACE,
		)
	};
	if result == 0 {
		return Ok(());
	}
	let error = io::Error::last_os_error();
	// EINVAL: the filesystem does not implement RENAME_NOREPLACE. ENOSYS: the
	// kernel predates renameat2. Neither is a reason to fall back to a replace.
	match error.raw_os_error() {
		Some(libc::EINVAL | libc::ENOSYS) => Err(io::Error::from_raw_os_error(libc::ENOTSUP)),
		_ => Err(error),
	}
}

/// Never replaces `to`.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
	let from = c_path(from)?;
	let to = c_path(to)?;
	// SAFETY: both paths are live NUL-terminated strings for the duration of
	// the call.
	if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) } == 0 {
		return Ok(());
	}
	Err(io::Error::last_os_error())
}

/// No primitive that never replaces: refuse instead of risking a replace.
#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "ios")))]
pub fn rename_no_replace(_from: &Path, _to: &Path) -> io::Result<()> {
	Err(io::Error::from_raw_os_error(libc::ENOTSUP))
}

#[cfg(target_os = "linux")]
const ANCHOR_BASE: Option<&str> = Some("/var/lib/omp/session-locks");
#[cfg(target_os = "macos")]
const ANCHOR_BASE: Option<&str> = Some("/var/db/omp/session-locks");
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const ANCHOR_BASE: Option<&str> = None;

/// The anchor path for this account (`None` where the platform has none),
/// and the account it belongs to.
#[expect(
	clippy::unnecessary_wraps,
	reason = "the Windows twin reads the account SID, which can fail"
)]
pub fn anchor_location() -> io::Result<(Option<PathBuf>, String)> {
	// SAFETY: getuid has no preconditions and cannot fail.
	let uid = unsafe { libc::getuid() };
	let account = uid.to_string();
	Ok((ANCHOR_BASE.map(|base| Path::new(base).join(&account)), account))
}

/// State of the anchor at `path` for `account` (a decimal uid). Never creates
/// it.
pub fn anchor_state(path: &Path, account: &str) -> io::Result<AnchorState> {
	let metadata = match fs::symlink_metadata(path) {
		Ok(metadata) => metadata,
		Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(AnchorState::Missing),
		Err(error) => return Err(error),
	};
	if !metadata.file_type().is_dir() {
		return Ok(AnchorState::InsecureMode);
	}
	if account.parse::<u32>().ok() != Some(metadata.uid()) {
		return Ok(AnchorState::WrongOwner);
	}
	if metadata.permissions().mode() & 0o077 != 0 {
		return Ok(AnchorState::InsecureMode);
	}
	Ok(AnchorState::Ok)
}
