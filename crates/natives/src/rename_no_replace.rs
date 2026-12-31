//! A rename that never replaces the file at its target, on the JS thread.
//!
//! `rename(2)` replaces whatever its target names, so a caller that must keep a
//! file another process put there can only look first and rename after, and a
//! file created between the two is replaced. One call closes that window:
//! [`fs_publication::rename_no_replace`](crate::fs_publication) refuses an
//! existing target in the same step that would rename. `renameNoReplace`
//! returns it as a promise from the thread pool; this one returns before the
//! event loop runs again, for a caller that must not yield in between.

use std::{io, path::Path};

use napi::JsString;
use napi_derive::napi;

use crate::{fs_publication::rename_no_replace as rename_exclusive, js};

/// Rename `from` to `to` only while nothing is under `to`, without yielding.
///
/// The check and the rename are one call to the kernel, so a file another
/// process creates under `to` meanwhile is never replaced. Returns `true` when
/// the file moved, and `false` when `to` already names something: both names
/// then keep what they held. Returns `null` where the platform or the file
/// system refuses a rename that never replaces (a kernel or a file system
/// without it): the caller then has no atomic way to keep `to`. Linux, macOS
/// and Windows have one; on any other system (the repository builds no addon
/// for one) the call reads as refused.
///
/// On Linux and macOS a move that is invalid in itself (a directory into its
/// own subtree) answers `EINVAL` too, so it reads as refused as well: a caller
/// that then looks and renames gets that error from its own rename.
///
/// # Errors
///
/// Any other failure of the rename (a missing `from`, a denied directory); then
/// nothing moved.
#[napi(js_name = "renameNoReplaceSync")]
pub fn rename_no_replace_sync(from: JsString, to: JsString) -> napi::Result<Option<bool>> {
	let from = js::utf8(from)?;
	let to = js::utf8(to)?;
	rename_no_replace_path(Path::new(&*from), Path::new(&*to)).map_err(|error| {
		napi::Error::from_reason(format!("Failed to rename {} to {}: {error}", &*from, &*to))
	})
}

/// [`rename_no_replace_sync`] on native paths: `Some(true)` when the file
/// moved, `Some(false)` when `to` was taken, `None` when the call is refused
/// here.
pub(crate) fn rename_no_replace_path(from: &Path, to: &Path) -> io::Result<Option<bool>> {
	match rename_exclusive(from, to) {
		Ok(()) => Ok(Some(true)),
		Err(error) => outcome_of(error),
	}
}

/// What a failed no-replace rename tells its caller.
fn outcome_of(error: io::Error) -> io::Result<Option<bool>> {
	if error.kind() == io::ErrorKind::AlreadyExists {
		Ok(Some(false))
	} else if error.kind() == io::ErrorKind::Unsupported || is_refusal(&error) {
		Ok(None)
	} else {
		Err(error)
	}
}

/// A file system without the flag answers `EINVAL`, a kernel without the call
/// (or a filter that hides it) `ENOSYS`; `EOPNOTSUPP` is `ENOTSUP` here.
#[cfg(target_os = "linux")]
fn is_refusal(error: &io::Error) -> bool {
	matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP))
}

/// A file system without `RENAME_EXCL` answers `ENOTSUP`.
#[cfg(target_os = "macos")]
fn is_refusal(error: &io::Error) -> bool {
	matches!(
		error.raw_os_error(),
		Some(libc::EINVAL | libc::ENOSYS | libc::ENOTSUP | libc::EOPNOTSUPP)
	)
}

/// A file system driver answers a request it does not support with
/// `ERROR_NOT_SUPPORTED` or `ERROR_INVALID_FUNCTION`.
#[cfg(windows)]
fn is_refusal(error: &io::Error) -> bool {
	use windows_sys::Win32::Foundation::{ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED};

	matches!(
		error.raw_os_error(),
		Some(code) if code == ERROR_NOT_SUPPORTED as i32 || code == ERROR_INVALID_FUNCTION as i32
	)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
const fn is_refusal(_error: &io::Error) -> bool {
	false
}

#[cfg(test)]
mod tests {
	use std::fs;

	use super::*;

	fn names() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
		let dir = tempfile::tempdir().expect("temp dir");
		let from = dir.path().join("from");
		let to = dir.path().join("to");
		fs::write(&from, "mine").expect("write from");
		(dir, from, to)
	}

	#[cfg(any(target_os = "linux", target_os = "macos", windows))]
	#[test]
	fn rename_no_replace_moves_a_file_onto_a_free_name() {
		let (_dir, from, to) = names();
		assert_eq!(rename_no_replace_path(&from, &to).expect("rename"), Some(true));
		assert_eq!(fs::read_to_string(&to).expect("read to"), "mine");
		assert!(!from.exists());
	}

	#[cfg(any(target_os = "linux", target_os = "macos", windows))]
	#[test]
	fn rename_no_replace_keeps_a_file_already_at_the_target() {
		let (_dir, from, to) = names();
		fs::write(&to, "theirs").expect("write to");
		assert_eq!(rename_no_replace_path(&from, &to).expect("rename"), Some(false));
		assert_eq!(fs::read_to_string(&to).expect("read to"), "theirs");
		assert_eq!(fs::read_to_string(&from).expect("read from"), "mine");
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn rename_no_replace_keeps_a_dangling_link_at_the_target() {
		let (dir, from, to) = names();
		std::os::unix::fs::symlink(dir.path().join("nowhere"), &to).expect("link");
		assert_eq!(rename_no_replace_path(&from, &to).expect("rename"), Some(false));
		assert!(
			fs::symlink_metadata(&to)
				.expect("lstat to")
				.file_type()
				.is_symlink()
		);
		assert_eq!(fs::read_to_string(&from).expect("read from"), "mine");
	}

	#[cfg(any(target_os = "linux", target_os = "macos", windows))]
	#[test]
	fn rename_no_replace_fails_when_the_source_is_missing() {
		let (_dir, from, to) = names();
		fs::remove_file(&from).expect("remove from");
		let error = rename_no_replace_path(&from, &to).expect_err("a missing source");
		assert_eq!(error.kind(), io::ErrorKind::NotFound);
		assert!(!to.exists());
	}

	/// No rename that never replaces elsewhere: the call reads as refused and
	/// moves nothing.
	#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
	#[test]
	fn rename_no_replace_reads_as_refused_where_the_system_has_none() {
		let (_dir, from, to) = names();
		assert_eq!(rename_no_replace_path(&from, &to).expect("rename"), None);
		assert_eq!(fs::read_to_string(&from).expect("read from"), "mine");
		assert!(!to.exists());
	}

	#[cfg(target_os = "linux")]
	const REFUSALS: &[i32] = &[libc::EINVAL, libc::ENOSYS, libc::EOPNOTSUPP];
	#[cfg(target_os = "macos")]
	const REFUSALS: &[i32] = &[libc::EINVAL, libc::ENOSYS, libc::ENOTSUP, libc::EOPNOTSUPP];
	#[cfg(windows)]
	const REFUSALS: &[i32] = &[
		windows_sys::Win32::Foundation::ERROR_NOT_SUPPORTED as i32,
		windows_sys::Win32::Foundation::ERROR_INVALID_FUNCTION as i32,
	];

	#[cfg(unix)]
	const TAKEN: &[i32] = &[libc::EEXIST];
	#[cfg(windows)]
	const TAKEN: &[i32] = &[
		windows_sys::Win32::Foundation::ERROR_ALREADY_EXISTS as i32,
		windows_sys::Win32::Foundation::ERROR_FILE_EXISTS as i32,
	];

	#[cfg(unix)]
	const DENIED: i32 = libc::EACCES;
	#[cfg(windows)]
	const DENIED: i32 = windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED as i32;

	#[cfg(any(unix, windows))]
	#[test]
	fn rename_no_replace_reads_each_failure_as_taken_refused_or_an_error() {
		for &code in TAKEN {
			let outcome = outcome_of(io::Error::from_raw_os_error(code));
			assert!(matches!(outcome, Ok(Some(false))), "{code}: {outcome:?}");
		}
		#[cfg(any(target_os = "linux", target_os = "macos", windows))]
		for &code in REFUSALS {
			let outcome = outcome_of(io::Error::from_raw_os_error(code));
			assert!(matches!(outcome, Ok(None)), "{code}: {outcome:?}");
		}
		let outcome = outcome_of(io::Error::from(io::ErrorKind::Unsupported));
		assert!(matches!(outcome, Ok(None)), "{outcome:?}");
		let outcome = outcome_of(io::Error::from_raw_os_error(DENIED));
		assert!(
			matches!(&outcome, Err(error) if error.raw_os_error() == Some(DENIED)),
			"{outcome:?}"
		);
	}
}
