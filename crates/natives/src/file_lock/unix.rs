#[cfg(not(target_os = "linux"))]
use std::fs::TryLockError;
use std::{
	fs::{File, OpenOptions},
	io,
	os::unix::fs::{MetadataExt, OpenOptionsExt},
};

/// Unix lock held by an open file description of the lock file.
pub struct PlatformFileLock {
	file: Option<File>,
}

/// Lock the file at `path`, made when missing, for a path whose lock file no
/// holder removes.
pub fn try_acquire(path: &str) -> io::Result<Option<PlatformFileLock>> {
	let file = open_lock_file(path)?;
	Ok(lock_exclusive(&file)?.then(|| PlatformFileLock { file: Some(file) }))
}

/// [`try_acquire`] without creating `path`: a missing path fails with
/// `NotFound`, and the lock is taken on the file that exists.
pub fn try_acquire_existing(path: &str) -> io::Result<Option<PlatformFileLock>> {
	let file = OpenOptions::new().read(true).write(true).open(path)?;
	Ok(lock_exclusive(&file)?.then(|| PlatformFileLock { file: Some(file) }))
}

/// As [`try_acquire`], for a path whose holders remove its lock file.
///
/// A holder removes its lock file as it lets go
/// ([`PlatformFileLock::remove_file`]), so a process that opened the file just
/// before can lock it just after, on a file no path names any more. An attempt
/// therefore keeps its lock only while `path` still names the file it locked,
/// and otherwise opens `path` again.
pub fn try_acquire_removable(path: &str) -> io::Result<Option<PlatformFileLock>> {
	lock_opened(path, open_lock_file(path)?)
}

#[cfg(target_os = "linux")]
fn lock_exclusive(file: &File) -> io::Result<bool> {
	match whole_file_lock(file, libc::F_OFD_SETLK, libc::F_WRLCK as libc::c_short) {
		Ok(_) => Ok(true),
		Err(error) if matches!(error.raw_os_error(), Some(libc::EAGAIN | libc::EACCES)) => Ok(false),
		Err(error) => Err(error),
	}
}

#[cfg(not(target_os = "linux"))]
fn lock_exclusive(file: &File) -> io::Result<bool> {
	match file.try_lock() {
		Ok(()) => Ok(true),
		Err(TryLockError::WouldBlock) => Ok(false),
		Err(TryLockError::Error(error)) => Err(error),
	}
}

#[cfg(target_os = "linux")]
const PROBE_COMMAND: libc::c_int = libc::F_OFD_GETLK;
#[cfg(not(any(target_os = "linux", target_os = "android")))]
const PROBE_COMMAND: libc::c_int = libc::F_GETLK;

/// `flock(2)` has no query, but macOS and the BSDs keep `flock` and `fcntl`
/// locks on one per-vnode list, and `F_GETLK` returns the first lock there
/// that conflicts with the query, `flock` ones included (XNU `lf_getblock`;
/// their owner reads back as pid -1). Querying a whole-file read lock therefore
/// observes an exclusive holder without locking anything, so a concurrent
/// `try_acquire` never meets the probe. A missing sidecar means nobody ever
/// locked the path.
#[cfg(not(target_os = "android"))]
pub fn is_held(path: &str) -> io::Result<bool> {
	let file = match OpenOptions::new().read(true).open(path) {
		Ok(file) => file,
		Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
		Err(error) => return Err(error),
	};
	let conflicting = whole_file_lock(&file, PROBE_COMMAND, libc::F_RDLCK as libc::c_short)?;
	Ok(conflicting != libc::F_UNLCK as libc::c_short)
}

/// Android runs a Linux kernel, which keeps `flock` locks apart from `fcntl`
/// ones, so `F_GETLK` cannot see a holder; report the probe as unsupported.
#[cfg(target_os = "android")]
pub fn is_held(_path: &str) -> io::Result<bool> {
	Err(io::ErrorKind::Unsupported.into())
}

/// As [`is_held`]: a lease of [`try_acquire_removable`] locks the file its
/// path names, as every lease does.
pub fn is_held_removable(path: &str) -> io::Result<bool> {
	is_held(path)
}

#[cfg(not(target_os = "android"))]
fn whole_file_lock(
	file: &File,
	command: libc::c_int,
	lock_type: libc::c_short,
) -> io::Result<libc::c_short> {
	use std::os::fd::AsRawFd;

	// SAFETY: an all-zero `flock` is valid. Zero `l_whence` is `SEEK_SET`, zero
	// `l_start`/`l_len` from there covers the whole file, and zero `l_pid` is
	// what the `F_OFD_*` commands require.
	let mut lock: libc::flock = unsafe { std::mem::zeroed() };
	lock.l_type = lock_type;
	// SAFETY: `file` owns a live descriptor and `lock` is a valid `flock` for
	// the duration of the call.
	if unsafe { libc::fcntl(file.as_raw_fd(), command, &raw mut lock) } == -1 {
		return Err(io::Error::last_os_error());
	}
	Ok(lock.l_type)
}

impl PlatformFileLock {
	/// Unlocks, then closes. A child that another thread forks while the lock
	/// is held shares its open file description until the child execs, so
	/// closing this descriptor alone would leave the lock held until then;
	/// the unlock frees it at once. A failed unlock leaves it to the close.
	#[allow(clippy::unnecessary_wraps, reason = "uniform cross-platform interface")]
	pub fn release(&mut self) -> io::Result<()> {
		if let Some(file) = self.file.take() {
			let _ = unlock(&file);
		}
		Ok(())
	}

	/// The device and inode of the locked file, read from the descriptor that
	/// holds the lock; `None` once released.
	pub fn identity(&self) -> io::Result<Option<(u64, u64)>> {
		let Some(file) = self.file.as_ref() else {
			return Ok(None);
		};
		let metadata = file.metadata()?;
		Ok(Some((metadata.dev(), metadata.ino())))
	}

	/// Remove the lock file at `path` while this handle still holds its lock,
	/// when `path` still names the file this handle locked. An attempt that
	/// opened the file before the removal and locks it after finds the path
	/// gone or naming a new file, and does not keep that lock
	/// ([`try_acquire_removable`]).
	/// A file that cannot be removed stays, as every lock file did before, and
	/// the error names the path and the errno; the release that follows lets
	/// go of the lock either way, so the file that stays reads as not held.
	pub fn remove_file(&self, path: &str) -> io::Result<()> {
		let Some(file) = self.file.as_ref() else {
			return Ok(());
		};
		let removed = match is_linked_at(file, path) {
			Ok(true) => unlink(path),
			Ok(false) => return Ok(()),
			Err(error) => Err(error),
		};
		match removed {
			Ok(()) => Ok(()),
			// Gone between the check and the removal: nothing is left to remove.
			Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
			Err(error) => Err(io::Error::new(
				error.kind(),
				format!("the lock file {path} could not be removed ({}: {error})", errno_name(&error)),
			)),
		}
	}
}

/// Remove `path`. In a test, the next removal on a thread fails once with the
/// errno [`UNLINK_FAULT`] holds there, as a removal the filesystem refuses
/// does, whatever the user running the test may write.
fn unlink(path: &str) -> io::Result<()> {
	#[cfg(test)]
	if let Some(errno) = UNLINK_FAULT.take() {
		return Err(io::Error::from_raw_os_error(errno));
	}
	std::fs::remove_file(path)
}

#[cfg(test)]
thread_local! {
	/// The errno the next [`unlink`] on this thread fails with, once.
	pub(super) static UNLINK_FAULT: std::cell::Cell<Option<i32>> = const { std::cell::Cell::new(None) };
	/// How many times [`is_linked_at`] ran on this thread: only a lease taken
	/// to be removed checks the path it locked.
	pub(super) static LINK_CHECKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The symbolic name of the errno `error` carries, for the errors `stat(2)`
/// and `unlink(2)` report; `os error N` for another errno, and the error's
/// kind when it carries none.
fn errno_name(error: &io::Error) -> String {
	let Some(code) = error.raw_os_error() else {
		return format!("{:?}", error.kind());
	};
	let name = match code {
		libc::EACCES => "EACCES",
		libc::EBADF => "EBADF",
		libc::EBUSY => "EBUSY",
		libc::EFAULT => "EFAULT",
		libc::EIO => "EIO",
		libc::EISDIR => "EISDIR",
		libc::ELOOP => "ELOOP",
		libc::ENAMETOOLONG => "ENAMETOOLONG",
		libc::ENOENT => "ENOENT",
		libc::ENOMEM => "ENOMEM",
		libc::ENOTDIR => "ENOTDIR",
		libc::EOVERFLOW => "EOVERFLOW",
		libc::EPERM => "EPERM",
		libc::EROFS => "EROFS",
		_ => return format!("os error {code}"),
	};
	name.to_owned()
}

/// Times an attempt opens the path again after the file it locked was removed
/// or replaced. Each time, another holder took and gave back the path in
/// between; past this many the attempt fails instead of trying forever.
const REOPEN_LIMIT: usize = 64;

fn open_lock_file(path: &str) -> io::Result<File> {
	OpenOptions::new()
		.read(true)
		.write(true)
		.create(true)
		.truncate(false)
		.mode(0o600)
		.open(path)
}

/// Lock `file`, which was opened from `path`, and keep the lock only while
/// `path` still names that file; otherwise open `path` again and retry.
fn lock_opened(path: &str, mut file: File) -> io::Result<Option<PlatformFileLock>> {
	for _ in 0..REOPEN_LIMIT {
		if !lock_exclusive(&file)? {
			return Ok(None);
		}
		if is_linked_at(&file, path)? {
			return Ok(Some(PlatformFileLock { file: Some(file) }));
		}
		// A holder removed the file between this open and this lock; closing it
		// lets go of the lock on a file nobody can open any more.
		drop(file);
		file = open_lock_file(path)?;
	}
	Err(io::Error::other(format!(
		"the lock file {path} was removed or replaced {REOPEN_LIMIT} times while it was being locked"
	)))
}

/// Whether `path` names the file `file` has open: the same device and inode.
/// A missing path names no file.
fn is_linked_at(file: &File, path: &str) -> io::Result<bool> {
	#[cfg(test)]
	LINK_CHECKS.set(LINK_CHECKS.get() + 1);
	let held = file.metadata()?;
	match std::fs::metadata(path) {
		Ok(linked) => Ok(linked.dev() == held.dev() && linked.ino() == held.ino()),
		Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
		Err(error) => Err(error),
	}
}

#[cfg(target_os = "linux")]
fn unlock(file: &File) -> io::Result<()> {
	whole_file_lock(file, libc::F_OFD_SETLK, libc::F_UNLCK as libc::c_short).map(drop)
}

#[cfg(not(target_os = "linux"))]
fn unlock(file: &File) -> io::Result<()> {
	file.unlock()
}

#[cfg(test)]
mod tests {
	use std::{
		os::unix::fs::MetadataExt,
		path::Path,
		time::{SystemTime, UNIX_EPOCH},
	};

	use super::{lock_opened, open_lock_file, try_acquire, try_acquire_removable};

	fn unique_lock_path(label: &str) -> String {
		let nonce = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.expect("system clock")
			.as_nanos();
		let path =
			std::env::temp_dir().join(format!("omp-unix-lock-{label}-{}-{nonce}", std::process::id()));
		path.to_str().expect("utf-8 temp path").to_owned()
	}

	/// The race a removed lock file opens: a second process opens the file while
	/// its holder still holds it, the holder removes it and lets go, a third
	/// takes the path and so makes a new file, and the second then locks the
	/// file it opened. The kernel grants that lock, since nobody holds the
	/// removed file; it must not count as a hold, or two processes hold the
	/// lock of one path.
	#[test]
	fn a_lock_on_a_removed_lock_file_is_not_a_hold() {
		let path = unique_lock_path("removed-race");
		let mut first = try_acquire_removable(&path)
			.expect("acquire")
			.expect("free lock");
		let opened_before_the_removal = open_lock_file(&path).expect("open while held");
		first.remove_file(&path).expect("remove the first's file");
		first.release().expect("release the first");
		let mut third = try_acquire_removable(&path)
			.expect("acquire after the removal")
			.expect("the path is free once the first let go");

		let second = lock_opened(&path, opened_before_the_removal).expect("lock the opened file");

		assert!(second.is_none(), "the second holds the lock of a path the third holds");
		third.remove_file(&path).expect("remove the third's file");
		third.release().expect("release the third");
		assert!(!Path::new(&path).exists(), "the third's lock file is gone");
	}

	/// The same race with no third process: the second opens the path again and
	/// ends up holding the file the path names.
	#[test]
	fn a_lock_on_a_removed_lock_file_opens_the_path_again() {
		let path = unique_lock_path("removed-reopen");
		let mut first = try_acquire_removable(&path)
			.expect("acquire")
			.expect("free lock");
		let opened_before_the_removal = open_lock_file(&path).expect("open while held");
		first.remove_file(&path).expect("remove the first's file");
		first.release().expect("release the first");

		let mut second = lock_opened(&path, opened_before_the_removal)
			.expect("lock the opened file")
			.expect("the path is free");

		let held = second
			.file
			.as_ref()
			.expect("a held lock has its file")
			.metadata()
			.expect("stat the held file");
		let linked = std::fs::metadata(&path).expect("the path names a file");
		assert_eq!(
			(held.dev(), held.ino()),
			(linked.dev(), linked.ino()),
			"the second holds a file the path does not name"
		);
		second.remove_file(&path).expect("remove the second's file");
		second.release().expect("release the second");
	}

	/// A holder whose lock file was replaced behind its back (not by a holder:
	/// by a process outside the lock) removes nothing as it lets go, since the
	/// path names a file it does not hold.
	#[test]
	fn a_holder_removes_only_the_file_it_locked() {
		let path = unique_lock_path("replaced");
		let mut holder = try_acquire(&path).expect("acquire").expect("free lock");
		std::fs::remove_file(&path).expect("remove the held file from outside");
		std::fs::write(&path, b"another file").expect("make another file at the path");

		holder
			.remove_file(&path)
			.expect("a replaced file is not this holder's to remove");
		holder.release().expect("release");

		assert_eq!(std::fs::read(&path).expect("the other file stays"), b"another file".to_vec());
		std::fs::remove_file(&path).expect("clean up");
	}
}
