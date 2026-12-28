//! Renames that never replace what is at the destination.
//!
//! Node's `fs.rename` replaces a destination file and an empty destination
//! directory. A caller that must keep whatever is there checks first, and an
//! entry made between the check and the rename is lost. The kernel can refuse
//! in the same step: Linux `renameat2(RENAME_NOREPLACE)`, macOS
//! `renamex_np(RENAME_EXCL)`.

use napi_derive::napi;

/// Rename `from` to `to` only while nothing is at `to`, in one step.
///
/// Returns `"renamed"`; `"exists"` when anything is at `to`, an empty
/// directory included; or `"unsupported"` when this platform or the
/// filesystem has no such rename (Windows, other Unix systems, a filesystem
/// without the flag), so the caller must check and rename under a lock of its
/// own. Throws for every other failure.
#[napi(js_name = "renameNoReplace")]
pub fn rename_no_replace(from: String, to: String) -> napi::Result<String> {
	platform::rename_no_replace(&from, &to)
		.map(str::to_owned)
		.map_err(|error| napi::Error::from_reason(format!("renameNoReplace {from} -> {to}: {error}")))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod platform {
	use std::{ffi::CString, io};

	pub fn rename_no_replace(from: &str, to: &str) -> io::Result<&'static str> {
		let from = CString::new(from)?;
		let to = CString::new(to)?;
		if rename_exclusive(&from, &to) {
			return Ok("renamed");
		}
		let error = io::Error::last_os_error();
		match error.raw_os_error() {
			Some(libc::EEXIST) => Ok("exists"),
			// The kernel or the filesystem lacks the flag.
			Some(libc::ENOSYS | libc::EINVAL | libc::ENOTSUP) => Ok("unsupported"),
			_ => Err(error),
		}
	}

	/// `renameat2(AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE)`; whether
	/// it renamed. Called through `syscall`, which every libc Linux builds
	/// with has, glibc older than 2.28 and musl included.
	#[cfg(target_os = "linux")]
	fn rename_exclusive(from: &CString, to: &CString) -> bool {
		const RENAME_NOREPLACE: libc::c_uint = 1;
		// SAFETY: both paths are NUL-terminated strings that live for the
		// call, and `AT_FDCWD` resolves them as `rename(2)` does.
		let result = unsafe {
			libc::syscall(
				libc::SYS_renameat2,
				libc::AT_FDCWD,
				from.as_ptr(),
				libc::AT_FDCWD,
				to.as_ptr(),
				RENAME_NOREPLACE,
			)
		};
		result == 0
	}

	/// `renamex_np(from, to, RENAME_EXCL)` (macOS 10.12 and later); whether
	/// it renamed.
	#[cfg(target_os = "macos")]
	fn rename_exclusive(from: &CString, to: &CString) -> bool {
		const RENAME_EXCL: libc::c_uint = 0x0000_0004;
		unsafe extern "C" {
			fn renamex_np(
				from: *const libc::c_char,
				to: *const libc::c_char,
				flags: libc::c_uint,
			) -> libc::c_int;
		}
		// SAFETY: both paths are NUL-terminated strings that live for the call.
		unsafe { renamex_np(from.as_ptr(), to.as_ptr(), RENAME_EXCL) == 0 }
	}
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod platform {
	#[allow(clippy::unnecessary_wraps, reason = "uniform cross-platform interface")]
	pub fn rename_no_replace(_from: &str, _to: &str) -> std::io::Result<&'static str> {
		Ok("unsupported")
	}
}
