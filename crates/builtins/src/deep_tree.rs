//! Descriptor-relative deep-tree fixtures with bounded native cleanup.
//!
//! A chain is built and checked through one directory descriptor at a time,
//! without looking up every preceding component again at every level. Cleanup
//! uses omp-vfs's bounded removal instead of `TempDir`'s recursive removal,
//! which can exhaust the process's descriptors on a deep tree.

#[cfg(any(unix, feature = "util.du", feature = "util.find"))]
use std::path::PathBuf;

/// Where a deep test makes its trees: Bazel's per-test `TEST_TMPDIR` when it
/// is set, else the system's temporary directory. `TEST_TMPDIR` lies below
/// the test's sandbox directory, which Bazel removes, also after it kills the
/// test; under the process-wrapper sandbox `/tmp` is the host's, where a
/// killed test's tree would stay. A Bazel 9.2.0 server that removed a chain
/// of 1,215 levels left in its sandbox died (exit 37; it survived 1,205), so
/// a chain stays far shorter unless its depth is what the test is about:
/// cp's `copies_a_tree_deeper_than_the_stack` and its chains past `PATH_MAX`,
/// and rm's chain of 5,000 levels.
#[cfg(any(unix, feature = "util.du", feature = "util.find"))]
pub(crate) fn temp_root() -> PathBuf {
	std::env::var_os("TEST_TMPDIR")
		.map(PathBuf::from)
		.filter(|dir| dir.is_dir())
		.unwrap_or_else(std::env::temp_dir)
}

/// A temporary directory under Bazel's per-test directory when available.
#[cfg(any(unix, feature = "util.du", feature = "util.find"))]
pub(crate) fn tempdir() -> tempfile::TempDir {
	tempfile::tempdir_in(temp_root()).unwrap()
}

/// Removes `0` through the native filesystem before its containing `TempDir`
/// drops, also after a failure. Declare it after that `TempDir`.
#[cfg(any(unix, feature = "util.du", feature = "util.find"))]
pub(crate) struct RemoveTree(pub(crate) PathBuf);

#[cfg(any(unix, feature = "util.du", feature = "util.find"))]
impl Drop for RemoveTree {
	fn drop(&mut self) {
		let removed = omp_vfs::BlockingFs::native().remove_dir_all(&self.0);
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
#[cfg(unix)]
struct Level(std::os::fd::OwnedFd);

#[cfg(unix)]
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

	#[cfg(any(feature = "util.cp", feature = "util.mv"))]
	fn read(&self, name: &str) -> Vec<u8> {
		use std::{io::Read as _, os::fd::AsRawFd as _};
		let mut contents = Vec::new();
		let flags = libc::O_RDONLY | libc::O_NOFOLLOW;
		std::fs::File::from(open_at(self.0.as_raw_fd(), name.as_bytes(), flags))
			.read_to_end(&mut contents)
			.unwrap();
		contents
	}

	#[cfg(any(feature = "util.cp", feature = "util.mv"))]
	fn entry_count(self) -> usize {
		let mut dir = rustix::fs::Dir::new(self.0).unwrap();
		let mut count = 0;
		while let Some(entry) = dir.read() {
			let entry = entry.unwrap();
			if !matches!(entry.file_name().to_bytes(), b"." | b"..") {
				count += 1;
			}
		}
		count
	}
}

/// `openat(at, name, flags)`, with mode 0644 for a created file.
#[cfg(unix)]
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
#[cfg(unix)]
pub(crate) fn file_chain(top: &std::path::Path, depth: usize) {
	std::fs::create_dir(top).unwrap();
	let mut level = Level::open(top);
	for number in 0..depth {
		level.write("f", number.to_string().as_bytes());
		level = level.make_dir("d");
	}
}

/// Checks every level's data and the empty last directory.
#[cfg(all(unix, any(feature = "util.cp", feature = "util.mv")))]
pub(crate) fn assert_file_chain(copy: &std::path::Path, depth: usize) {
	let mut level = Level::open(copy);
	for number in 0..depth {
		assert_eq!(level.read("f"), number.to_string().as_bytes(), "level {number}");
		level = level.dir("d");
	}
	assert_eq!(level.entry_count(), 0, "the last level is empty");
}

/// Builds an empty directory chain through descriptors on Unix, by path elsewhere.
#[cfg(any(feature = "util.du", feature = "util.find"))]
pub(crate) fn dir_chain(top: &std::path::Path, depth: usize) {
	#[cfg(unix)]
	{
		std::fs::create_dir(top).unwrap();
		let mut level = Level::open(top);
		for _ in 0..depth {
			level = level.make_dir("d");
		}
	}
	#[cfg(not(unix))]
	std::fs::create_dir_all((0..depth).fold(top.to_path_buf(), |path, _| path.join("d"))).unwrap();
}

/// Restores the process's descriptor limit before fixture cleanup runs.
#[cfg(unix)]
pub(crate) struct DescriptorLimit(libc::rlimit);

#[cfg(unix)]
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
#[cfg(unix)]
#[must_use]
pub(crate) fn limit_descriptors(limit: libc::rlim_t) -> DescriptorLimit {
	let mut old = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
	// SAFETY: a plain getrlimit and setrlimit of this isolated test's process.
	assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut old) }, 0);
	let new = libc::rlimit { rlim_cur: limit, rlim_max: old.rlim_max };
	assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const new) }, 0);
	DescriptorLimit(old)
}

#[cfg(unix)]
mod tests {
	use super::{RemoveTree, file_chain, limit_descriptors, tempdir};

	/// Under a limit of 32, native removal empties a 1,000-level chain where
	/// std runs out of descriptors. The isolated process owns that limit.
	#[test]
	fn removes_a_chain_deeper_than_the_descriptor_limit() {
		if !crate::own_process::own_process() {
			return;
		}
		let ours = tempdir();
		let our_tree = ours.path().join("deep");
		let _ours = RemoveTree(our_tree.clone());
		file_chain(&our_tree, 1_000);
		let stds = tempdir();
		let std_tree = stds.path().join("deep");
		let _stds = RemoveTree(std_tree.clone());
		file_chain(&std_tree, 1_000);
		let _limit = limit_descriptors(32);

		let std_removal = std::fs::remove_dir_all(&std_tree);
		assert_eq!(std_removal.map_err(|e| e.raw_os_error()), Err(Some(libc::EMFILE)), "the premise");
		assert!(std_tree.exists());

		let host = omp_vfs::BlockingFs::native();
		host.remove_dir_all(&our_tree).unwrap();
		assert!(!our_tree.exists());
		host.remove_dir_all(&std_tree).unwrap();
		assert!(!std_tree.exists());
	}
}
