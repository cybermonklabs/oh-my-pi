//! Whether two paths name one file or directory.
//!
//! Git writes the paths it records resolved, while a caller may reach the
//! same directory through a symlink, another case on a case-insensitive
//! volume, a short (8.3) name, a `\\?\` prefix, or a share of the local
//! drive. No spelling of a path, resolved or not, says which of these lead to
//! one directory; the file system's identity of what each opens does.

use std::{io, path::Path};

/// Whether `a` and `b` name the same file or directory, following symlinks.
/// An error when either cannot be opened, or its file system gives it no
/// identity to compare.
pub fn same_file(a: &Path, b: &Path) -> io::Result<bool> {
	imp::same_file(a, b)
}

#[cfg(unix)]
mod imp {
	use std::{fs, io, os::unix::fs::MetadataExt as _, path::Path};

	pub fn same_file(a: &Path, b: &Path) -> io::Result<bool> {
		Ok(identity(a)? == identity(b)?)
	}

	/// The device and inode of what `path` leads to.
	fn identity(path: &Path) -> io::Result<(u64, u64)> {
		let metadata = fs::metadata(path)?;
		Ok((metadata.dev(), metadata.ino()))
	}
}

/// Compares as <https://devblogs.microsoft.com/oldnewthing/20220128-00?p=106201>
/// does. A share of a local drive reports the drive's own identities.
#[cfg(windows)]
mod imp {
	use std::{
		ffi::c_void,
		fs::{File, OpenOptions},
		io,
		os::windows::{fs::OpenOptionsExt as _, io::AsRawHandle as _},
		path::Path,
	};

	use windows_sys::Win32::Storage::FileSystem::{
		BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO, FILE_READ_ATTRIBUTES,
		FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FileIdInfo, GetFileInformationByHandle,
		GetFileInformationByHandleEx,
	};

	pub fn same_file(a: &Path, b: &Path) -> io::Result<bool> {
		let (a, b) = (open(a)?, open(b)?);
		// The 128-bit ids where both files have one: ReFS gives every file
		// whose id does not fit 64 bits the same 64-bit id. The two queries
		// report the volume serial number at different widths, so both
		// files are read with the same one.
		if let (Ok(a), Ok(b)) = (id_128(&a), id_128(&b)) {
			return Ok(a == b);
		}
		Ok(id_64(&a)? == id_64(&b)?)
	}

	fn open(path: &Path) -> io::Result<File> {
		// Backup semantics opens a directory as well as a file. Reading
		// attributes is all the queries need, and sharing everything lets
		// the open succeed whatever else holds the file open.
		OpenOptions::new()
			.access_mode(FILE_READ_ATTRIBUTES)
			.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
			.custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
			.open(path)
	}

	/// The volume serial number and 128-bit file id of `file`.
	fn id_128(file: &File) -> io::Result<(u64, [u8; 16])> {
		let mut info = FILE_ID_INFO::default();
		// SAFETY: `file` owns a valid handle for the call, and `info` is a live,
		// writable buffer of the size passed.
		let ok = unsafe {
			GetFileInformationByHandleEx(
				file.as_raw_handle() as _,
				FileIdInfo,
				(&raw mut info).cast::<c_void>(),
				size_of::<FILE_ID_INFO>() as u32,
			)
		};
		if ok == 0 {
			return Err(io::Error::last_os_error());
		}
		Ok((info.VolumeSerialNumber, info.FileId.Identifier))
	}

	/// The volume serial number and 64-bit file index of `file`.
	fn id_64(file: &File) -> io::Result<(u32, u64)> {
		let mut info = BY_HANDLE_FILE_INFORMATION::default();
		// SAFETY: `file` owns a valid handle for the call, and `info` is a live,
		// writable buffer of the expected type.
		if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &raw mut info) } == 0 {
			return Err(io::Error::last_os_error());
		}
		let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
		// A file system without unique 64-bit ids reports 0, and ReFS reports
		// all ones for an id that does not fit; neither tells files apart.
		if index == 0 || index == u64::MAX {
			return Err(io::Error::other("the file system gives the file no unique id"));
		}
		Ok((info.dwVolumeSerialNumber, index))
	}
}

#[cfg(test)]
mod tests {
	use std::fs;

	use super::same_file;

	#[test]
	fn one_directory_and_its_own_paths_match() {
		let temp = scratch();
		let dir = temp.join("dir");
		fs::create_dir(&dir).unwrap();
		assert!(same_file(&dir, &dir).unwrap());
		assert!(same_file(&dir, &dir.join(".")).unwrap());
		assert!(same_file(&dir, &fs::canonicalize(&dir).unwrap()).unwrap());
		fs::remove_dir_all(temp).unwrap();
	}

	#[test]
	fn two_directories_differ() {
		let temp = scratch();
		let (a, b) = (temp.join("a"), temp.join("b"));
		fs::create_dir(&a).unwrap();
		fs::create_dir(&b).unwrap();
		assert!(!same_file(&a, &b).unwrap());
		fs::remove_dir_all(temp).unwrap();
	}

	#[test]
	fn a_missing_path_is_an_error() {
		let temp = scratch();
		assert!(same_file(&temp, &temp.join("missing")).is_err());
		fs::remove_dir_all(temp).unwrap();
	}

	#[cfg(unix)]
	#[test]
	fn a_symlink_matches_what_it_leads_to() {
		let temp = scratch();
		let dir = temp.join("dir");
		fs::create_dir(&dir).unwrap();
		let link = temp.join("link");
		std::os::unix::fs::symlink(&dir, &link).unwrap();
		assert!(
			fs::symlink_metadata(&link)
				.unwrap()
				.file_type()
				.is_symlink()
		);
		assert!(same_file(&link, &dir).unwrap());
		fs::remove_dir_all(temp).unwrap();
	}

	#[cfg(windows)]
	#[test]
	fn another_case_and_a_verbatim_prefix_match() {
		let temp = scratch();
		let dir = temp.join("Mixed Case");
		fs::create_dir(&dir).unwrap();
		let upper = temp.join("MIXED CASE");
		let verbatim = fs::canonicalize(&dir).unwrap();
		assert!(verbatim.as_os_str().to_string_lossy().starts_with(r"\\?\"));
		assert!(same_file(&dir, &upper).unwrap());
		assert!(same_file(&dir, &verbatim).unwrap());
		fs::remove_dir_all(temp).unwrap();
	}

	/// A fresh directory of this test's own.
	fn scratch() -> std::path::PathBuf {
		use std::sync::atomic::{AtomicU32, Ordering};
		static NEXT: AtomicU32 = AtomicU32::new(0);
		let dir = std::env::temp_dir().join(format!(
			"omp-iso-identity-{}-{}",
			std::process::id(),
			NEXT.fetch_add(1, Ordering::Relaxed)
		));
		fs::create_dir(&dir).unwrap();
		dir
	}
}
