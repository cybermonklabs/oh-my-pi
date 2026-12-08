//! Descriptor-relative fixtures for cp's deep-tree tests.
//!
//! Building or checking a chain by path looks every component up again at
//! every level. Each `Level` instead opens relative to the one above. The
//! descriptor-limit guard stays alive through the copy and its assertions,
//! then restores the limit before the fixture's ordinary removal runs.

use std::path::PathBuf;

/// A temporary directory under Bazel's per-test directory when available.
pub(crate) fn tempdir() -> tempfile::TempDir {
	let root = std::env::var_os("TEST_TMPDIR")
		.map(PathBuf::from)
		.filter(|dir| dir.is_dir())
		.unwrap_or_else(std::env::temp_dir);
	tempfile::tempdir_in(root).unwrap()
}

/// Removes `0` before its containing `TempDir` drops, also after a failure.
pub(crate) struct RemoveTree(pub(crate) PathBuf);

impl Drop for RemoveTree {
	fn drop(&mut self) {
		let removed = std::fs::remove_dir_all(&self.0);
		if !std::thread::panicking() {
			match removed {
				Ok(()) => {},
				Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
				Err(error) => panic!("removing {}: {error}", self.0.display()),
			}
		}
	}
}

/// A directory open by descriptor, one level of a chain.
struct Level(std::os::fd::OwnedFd);

impl Level {
	fn open(path: &std::path::Path) -> Self {
		use std::os::unix::ffi::OsStrExt as _;
		Self(open_at(libc::AT_FDCWD, path.as_os_str().as_bytes(), libc::O_RDONLY | libc::O_DIRECTORY))
	}

	fn make_dir(&self, name: &str) -> Self {
		use std::os::fd::AsRawFd as _;
		let c_name = std::ffi::CString::new(name).unwrap();
		// SAFETY: `c_name` is NUL-terminated and outlives the call.
		let made = unsafe { libc::mkdirat(self.0.as_raw_fd(), c_name.as_ptr(), 0o755) };
		assert_eq!(made, 0, "mkdirat {name}: {}", std::io::Error::last_os_error());
		self.dir(name)
	}

	fn dir(&self, name: &str) -> Self {
		use std::os::fd::AsRawFd as _;
		Self(open_at(self.0.as_raw_fd(), name.as_bytes(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW))
	}

	fn write(&self, name: &str, contents: &[u8]) {
		use std::{io::Write as _, os::fd::AsRawFd as _};
		let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW;
		std::fs::File::from(open_at(self.0.as_raw_fd(), name.as_bytes(), flags)).write_all(contents).unwrap();
	}

	fn read(&self, name: &str) -> Vec<u8> {
		use std::{io::Read as _, os::fd::AsRawFd as _};
		let mut contents = Vec::new();
		let flags = libc::O_RDONLY | libc::O_NOFOLLOW;
		std::fs::File::from(open_at(self.0.as_raw_fd(), name.as_bytes(), flags))
			.read_to_end(&mut contents)
			.unwrap();
		contents
	}
}

/// `openat(at, name, flags)`, with mode 0644 for a created file.
fn open_at(at: libc::c_int, name: &[u8], flags: libc::c_int) -> std::os::fd::OwnedFd {
	use std::os::fd::FromRawFd as _;
	let c_name = std::ffi::CString::new(name).unwrap();
	let mode: libc::c_uint = 0o644;
	// SAFETY: `c_name` is NUL-terminated and outlives the call; `mode` only
	// counts when `flags` create the file.
	let fd = unsafe { libc::openat(at, c_name.as_ptr(), flags | libc::O_CLOEXEC, mode) };
	assert!(fd >= 0, "openat {}: {}", String::from_utf8_lossy(name), std::io::Error::last_os_error());
	// SAFETY: `openat` returned a fresh descriptor owned from here.
	unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) }
}

/// Makes `depth` directories `d` below `top`, with file `f` at each level.
pub(crate) fn file_chain(top: &std::path::Path, depth: usize) {
	std::fs::create_dir(top).unwrap();
	let mut level = Level::open(top);
	for number in 0..depth {
		level.write("f", number.to_string().as_bytes());
		level = level.make_dir("d");
	}
}

/// Checks every level's data and the empty last directory.
pub(crate) fn assert_file_chain(copy: &std::path::Path, depth: usize) {
	let mut level = Level::open(copy);
	for number in 0..depth {
		assert_eq!(level.read("f"), number.to_string().as_bytes(), "level {number}");
		level = level.dir("d");
	}
	let last: PathBuf = (0..depth).fold(copy.to_path_buf(), |path, _| path.join("d"));
	assert_eq!(std::fs::read_dir(last).unwrap().count(), 0, "the last level is empty");
}

/// Restores the process's descriptor limit before fixture cleanup runs.
pub(crate) struct DescriptorLimit(libc::rlimit);

impl Drop for DescriptorLimit {
	fn drop(&mut self) {
		// SAFETY: this isolated test owns its process's resource limits.
		let restored = unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const self.0) };
		assert_eq!(restored, 0, "restore descriptor limit: {}", std::io::Error::last_os_error());
	}
}

/// Lowers the process's open-file limit until the returned guard drops.
/// The caller must run in its own process and retain the guard through all
/// assertions, declaring it after the fixture cleanup guards.
#[must_use]
pub(crate) fn limit_descriptors(limit: libc::rlim_t) -> DescriptorLimit {
	let mut old = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
	// SAFETY: a plain getrlimit and setrlimit of this isolated test's process.
	assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut old) }, 0);
	let new = libc::rlimit { rlim_cur: limit, rlim_max: old.rlim_max };
	assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const new) }, 0);
	DescriptorLimit(old)
}
