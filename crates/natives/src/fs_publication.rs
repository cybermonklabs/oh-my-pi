//! Publish a prepared file or directory under a name that must still be free.
//!
//! Checking that a destination is absent and then renaming is not exclusive:
//! an ordinary rename replaces a file or a symlink (dangling or not), and on
//! POSIX an empty directory, that appears between the check and the call.
//! Each platform call here refuses an occupied destination inside the same
//! operation that moves the entry, so whatever a concurrent creator put there
//! stays. Linux calls `renameat2(AT_FDCWD, source, AT_FDCWD, destination,
//! RENAME_NOREPLACE)` and macOS `renamex_np(source, destination, RENAME_EXCL)`;
//! both refuse with `EEXIST`. Windows calls `MoveFileExW(source, destination,
//! 0)`, which refuses with `ERROR_ALREADY_EXISTS` or `ERROR_FILE_EXISTS`.
//!
//! All three refusals are [`io::ErrorKind::AlreadyExists`]. Nothing here
//! copies, and nothing retries with a replacing rename. A kernel or filesystem
//! that cannot refuse an occupied name (Linux before 3.15: `ENOSYS`; a Linux
//! filesystem without `RENAME_NOREPLACE`: `EINVAL`; a macOS volume without
//! `RENAME_EXCL`: `ENOTSUP`), a move to another filesystem (`EXDEV`,
//! `ERROR_NOT_SAME_DEVICE`) and a permission failure are errors, and the
//! source stays where it was. Other operating systems have no such call here
//! and always fail with [`io::ErrorKind::Unsupported`].

use std::{io, path::Path};

use napi::Error;
use napi_derive::napi;

use crate::task;

/// `RENAME_NOREPLACE` from the kernel's `<linux/fs.h>`.
#[cfg(target_os = "linux")]
const RENAME_NOREPLACE: libc::c_uint = 1;

/// Move `source` to `destination` in one rename that never replaces an
/// existing entry.
///
/// Resolves `true` when `source` now lives at `destination`, and `false` when
/// anything already occupied `destination`: a file, a directory (empty or
/// not) or a symlink (dangling or not). `source` is then left where it was.
/// Every other failure rejects with the operating system's error, including a
/// move to another filesystem and a filesystem that cannot refuse an occupied
/// name; it never copies and never falls back to a replacing rename.
///
/// Linux uses `renameat2` with `RENAME_NOREPLACE` (kernel 3.15 or later),
/// macOS `renamex_np` with `RENAME_EXCL`, and Windows `MoveFileExW` without
/// `MOVEFILE_REPLACE_EXISTING` or `MOVEFILE_COPY_ALLOWED`. Other operating
/// systems reject as unsupported. Runs on the libuv thread pool.
#[napi(js_name = "renameNoReplace")]
pub fn rename_no_replace_promise(source: String, destination: String) -> task::Promise<bool> {
	task::blocking("fs_publication.rename_no_replace", (), move |_| {
		match rename_no_replace(Path::new(&source), Path::new(&destination)) {
			Ok(()) => Ok(true),
			Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
			Err(error) => {
				Err(Error::from_reason(format!("Moving {source} to {destination} failed: {error}")))
			},
		}
	})
}

/// Rename `source` to `destination` only while `destination` does not exist;
/// [`io::ErrorKind::AlreadyExists`] when it does (see the module docs).
///
/// Called through `syscall(2)`: the addon's glibc 2.17 floor predates glibc's
/// `renameat2` wrapper (2.28), and musl needs no wrapper either.
#[cfg(target_os = "linux")]
pub(crate) fn rename_no_replace(source: &Path, destination: &Path) -> io::Result<()> {
	let (source, destination) = (c_path(source)?, c_path(destination)?);
	// SAFETY: both pointers are live NUL-terminated paths for the duration of
	// the call, resolved against the working directory like rename(2); the
	// only flag is the documented no-replace request.
	let result = unsafe {
		libc::syscall(
			libc::SYS_renameat2,
			libc::AT_FDCWD,
			source.as_ptr(),
			libc::AT_FDCWD,
			destination.as_ptr(),
			RENAME_NOREPLACE,
		)
	};
	if result != 0 {
		return Err(io::Error::last_os_error());
	}
	Ok(())
}

/// Rename `source` to `destination` only while `destination` does not exist;
/// [`io::ErrorKind::AlreadyExists`] when it does (see the module docs).
#[cfg(target_os = "macos")]
pub(crate) fn rename_no_replace(source: &Path, destination: &Path) -> io::Result<()> {
	let (source, destination) = (c_path(source)?, c_path(destination)?);
	// SAFETY: both pointers are live NUL-terminated paths for the duration of
	// the call; the only flag is the documented no-replace request.
	if unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) } != 0 {
		return Err(io::Error::last_os_error());
	}
	Ok(())
}

/// Rename `source` to `destination` only while `destination` does not exist;
/// [`io::ErrorKind::AlreadyExists`] when it does (see the module docs).
///
/// Paths reach `MoveFileExW` as given, so a path longer than `MAX_PATH` needs
/// the `\\?\` prefix unless the process opted into long paths.
#[cfg(windows)]
pub(crate) fn rename_no_replace(source: &Path, destination: &Path) -> io::Result<()> {
	use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

	let (source, destination) = (wide_path(source)?, wide_path(destination)?);
	// SAFETY: both pointers are live NUL-terminated UTF-16 paths for the
	// duration of the call. Flags 0 omit MOVEFILE_REPLACE_EXISTING, so an
	// occupied name fails, and MOVEFILE_COPY_ALLOWED, so another volume fails
	// instead of copying.
	if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), 0) } == 0 {
		return Err(io::Error::last_os_error());
	}
	Ok(())
}

/// No exclusive rename is wired up for this operating system.
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(crate) fn rename_no_replace(_source: &Path, _destination: &Path) -> io::Result<()> {
	Err(io::Error::new(io::ErrorKind::Unsupported, "no exclusive rename on this operating system"))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn c_path(path: &Path) -> io::Result<std::ffi::CString> {
	use std::os::unix::ffi::OsStrExt as _;

	std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| nul_error(path))
}

#[cfg(windows)]
fn wide_path(path: &Path) -> io::Result<Vec<u16>> {
	use std::os::windows::ffi::OsStrExt as _;

	let units = path.as_os_str();
	// WTF-8 never needs fewer bytes than UTF-16 units, so this never regrows.
	let mut wide = Vec::with_capacity(units.len() + 1);
	wide.extend(units.encode_wide());
	if wide.contains(&0) {
		return Err(nul_error(path));
	}
	wide.push(0);
	Ok(wide)
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn nul_error(path: &Path) -> io::Error {
	io::Error::new(io::ErrorKind::InvalidInput, format!("NUL byte in {}", path.display()))
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos", windows)))]
mod tests {
	use std::{
		fs,
		sync::{Arc, Barrier},
		thread,
	};

	use super::*;

	fn assert_refused(source: &Path, destination: &Path) {
		let error = rename_no_replace(source, destination).expect_err("occupied name must stay");
		assert_eq!(error.kind(), io::ErrorKind::AlreadyExists, "{error}");
	}

	#[cfg(unix)]
	fn identity(path: &Path) -> (u64, u64) {
		use std::os::unix::fs::MetadataExt as _;

		let metadata = fs::symlink_metadata(path).expect("inspect entry");
		(metadata.dev(), metadata.ino())
	}

	#[test]
	fn moves_a_populated_directory_to_a_free_name() {
		let root = tempfile::tempdir().expect("temp dir");
		let source = root.path().join("stage");
		fs::create_dir_all(source.join("nested")).expect("create stage");
		fs::write(source.join("nested").join("file.txt"), b"staged").expect("write staged file");
		#[cfg(unix)]
		let before = identity(&source);
		let destination = root.path().join("live");

		rename_no_replace(&source, &destination).expect("publish stage");

		let gone = fs::symlink_metadata(&source).expect_err("stage name is free again");
		assert_eq!(gone.kind(), io::ErrorKind::NotFound);
		let published = fs::read(destination.join("nested").join("file.txt")).expect("read file");
		assert_eq!(published, b"staged");
		#[cfg(unix)]
		assert_eq!(identity(&destination), before);
	}

	/// The archive's race: `rename(2)` replaces an empty directory.
	#[test]
	fn keeps_an_empty_directory_at_the_destination() {
		let root = tempfile::tempdir().expect("temp dir");
		let source = root.path().join("stage");
		fs::create_dir(&source).expect("create stage");
		fs::write(source.join("file.txt"), b"staged").expect("write staged file");
		let destination = root.path().join("live");
		fs::create_dir(&destination).expect("create live directory");
		#[cfg(unix)]
		let occupant = identity(&destination);

		assert_refused(&source, &destination);

		let mut entries = fs::read_dir(&destination).expect("list live directory");
		assert!(entries.next().is_none());
		#[cfg(unix)]
		assert_eq!(identity(&destination), occupant);
		assert_eq!(fs::read(source.join("file.txt")).expect("read staged file"), b"staged");
	}

	#[test]
	fn keeps_a_file_at_the_destination() {
		let root = tempfile::tempdir().expect("temp dir");
		let source = root.path().join("staged.txt");
		fs::write(&source, b"staged").expect("write staged file");
		let destination = root.path().join("live.txt");
		fs::write(&destination, b"live").expect("write live file");

		assert_refused(&source, &destination);

		assert_eq!(fs::read(&destination).expect("read live file"), b"live");
		assert_eq!(fs::read(&source).expect("read staged file"), b"staged");
	}

	/// An existence check that follows links reports this name as free.
	#[cfg(unix)]
	#[test]
	fn keeps_a_dangling_symlink_at_the_destination() {
		let root = tempfile::tempdir().expect("temp dir");
		let source = root.path().join("staged.txt");
		fs::write(&source, b"staged").expect("write staged file");
		let target = root.path().join("missing");
		let destination = root.path().join("link");
		std::os::unix::fs::symlink(&target, &destination).expect("create dangling link");

		assert_refused(&source, &destination);

		assert_eq!(fs::read_link(&destination).expect("read live link"), target);
		assert!(fs::symlink_metadata(&target).is_err());
		assert_eq!(fs::read(&source).expect("read staged file"), b"staged");
	}

	/// Empty stages: a check-then-rename would let the second replace the first.
	#[test]
	fn concurrent_publishers_have_exactly_one_winner() {
		let root = tempfile::tempdir().expect("temp dir");
		let destination = root.path().join("live");
		let barrier = Arc::new(Barrier::new(2));
		let publishers: Vec<_> = ["first", "second"]
			.into_iter()
			.map(|name| {
				let source = root.path().join(name);
				fs::create_dir(&source).expect("create stage");
				let destination = destination.clone();
				let barrier = Arc::clone(&barrier);
				thread::spawn(move || {
					barrier.wait();
					rename_no_replace(&source, &destination)
				})
			})
			.collect();
		let (mut won, mut refused) = (0, 0);
		for publisher in publishers {
			match publisher.join().expect("publisher should not panic") {
				Ok(()) => won += 1,
				Err(error) if error.kind() == io::ErrorKind::AlreadyExists => refused += 1,
				Err(error) => panic!("publisher failed: {error}"),
			}
		}

		assert_eq!((won, refused), (1, 1));
		// The losing stage is untouched; only the winner's name is free again.
		assert_ne!(root.path().join("first").is_dir(), root.path().join("second").is_dir());
		assert!(destination.is_dir());
	}
}
