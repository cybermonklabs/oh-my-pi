//! Cross-process advisory locks backed by platform ownership primitives.
//!
//! Windows uses named mutexes, so it leaves no filesystem artifact. Unix
//! platforms lock a lock file: Linux takes an open-file-description record
//! lock, other Unix platforms `flock(2)`. A lock taken with `removeOnRelease`
//! removes its lock file while it still holds it, as it is let go, and every
//! Unix attempt keeps a lock only on the file its path still names. Linux also
//! treats a path as held while an older build still binds its abstract-socket
//! name.

use std::{io, path::Path};

use napi::JsString;
use napi_derive::napi;

use crate::js;

#[cfg(target_os = "linux")]
mod legacy_abstract;
#[cfg(unix)]
mod unix;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(unix)]
use unix as platform;
#[cfg(target_os = "windows")]
use windows as platform;

#[cfg(not(any(unix, target_os = "windows")))]
compile_error!("pi-natives file locks require Unix or Windows");

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn memory_lock_name(path: &str) -> String {
	const HIGH_SEED: u64 = 0x4f4d_502d_4c4f_434b;
	const LOW_SEED: u64 = 0x5049_2d46_494c_454c;
	let bytes = path.as_bytes();
	let high = xxhash_rust::xxh64::xxh64(bytes, HIGH_SEED);
	let low = xxhash_rust::xxh64::xxh64(bytes, LOW_SEED);
	format!("omp-file-lock-{high:016x}{low:016x}")
}

/// Process-owned cross-platform advisory lock.
///
/// `tryAcquire()` is non-blocking; its returned handle reports whether it won
/// through `acquired`. Ownership ends on `release()`, garbage collection, or
/// process exit; `release()` is idempotent.
#[napi(js_name = "FileLock")]
pub struct FileLock {
	inner:   Option<platform::PlatformFileLock>,
	/// The lock file this handle removes as it lets go (`removeOnRelease`),
	/// set only while it holds the lock.
	removes: Option<String>,
}

/// How a [`FileLock`] taken by `tryAcquire()` ends.
#[napi(object)]
pub struct FileLockOptions {
	/// Remove the lock file as the lock is let go, while it is still held, so a
	/// released lock leaves no file (Unix; a Windows lock has no file). A
	/// release that cannot remove the file lets go of the lock still, leaves
	/// the file, which reads as not held, and then throws an error naming the
	/// file and the errno. A lock that ends with its process leaves its file,
	/// and the next holder removes it. Use it only for a path that no older
	/// build locks: an older build can keep a lock on the removed file while
	/// the next holder locks the new file at that path.
	pub remove_on_release: Option<bool>,
}

#[napi]
impl FileLock {
	/// Try to acquire a lock directly from native Rust code.
	///
	/// This is crate-only so native subsystems share the same kernel-backed
	/// ownership primitive without exposing another JavaScript API.
	pub(crate) fn try_acquire_path(path: &Path) -> io::Result<Self> {
		Self::acquire(path, false)
	}

	/// Try to acquire `path`; with `remove_on_release`, the release removes its
	/// lock file while it still holds it.
	fn acquire(path: &Path, remove_on_release: bool) -> io::Result<Self> {
		let path = path.to_str().ok_or_else(|| {
			io::Error::new(io::ErrorKind::InvalidInput, "lock path is not valid UTF-8")
		})?;
		let inner = platform::try_acquire(path)?;
		#[cfg(target_os = "linux")]
		let inner = if inner.is_some() && legacy_abstract::is_bound(path)? {
			None
		} else {
			inner
		};
		let removes = (remove_on_release && inner.is_some()).then(|| path.to_owned());
		Ok(Self { inner, removes })
	}

	pub(crate) fn is_held_path(path: &str) -> io::Result<bool> {
		let held = platform::is_held(path)?;
		#[cfg(target_os = "linux")]
		let held = held || legacy_abstract::is_bound(path)?;
		Ok(held)
	}

	/// Try to acquire `path` without blocking.
	#[napi(factory)]
	pub fn try_acquire(path: JsString, options: Option<FileLockOptions>) -> napi::Result<Self> {
		let path = js::utf8(path)?;
		let remove_on_release = options.and_then(|options| options.remove_on_release) == Some(true);
		Self::acquire(Path::new(&*path), remove_on_release).map_err(|error| {
			napi::Error::from_reason(format!(
				"Failed to acquire native file lock for {}: {error}",
				&*path
			))
		})
	}

	/// Whether any handle, in any process including this one, holds `path`.
	///
	/// Observes without taking the lock: an `F_OFD_GETLK` query plus a
	/// `connect(2)` probe of the older abstract-socket name on Linux, an
	/// `F_GETLK` query on other Unix platforms, a `\BaseNamedObjects` directory
	/// listing on Windows. A concurrent `tryAcquire()` never meets it.
	#[napi]
	pub fn is_held(path: JsString) -> napi::Result<bool> {
		let path = js::utf8(path)?;
		Self::is_held_path(&path).map_err(|error| {
			napi::Error::from_reason(format!(
				"Failed to probe native file lock for {}: {error}",
				&*path
			))
		})
	}

	/// Whether this handle owns the requested lock.
	#[napi(getter)]
	#[allow(clippy::missing_const_for_fn, reason = "napi method signature")]
	pub fn acquired(&self) -> bool {
		self.is_acquired()
	}

	/// Whether this native handle owns the requested lock.
	pub(crate) const fn is_acquired(&self) -> bool {
		self.inner.is_some()
	}

	/// Release this handle's ownership without affecting a successor. A
	/// `removeOnRelease` lock whose file could not be removed is released
	/// still, and then throws an error that names the file and the errno.
	#[napi]
	pub fn release(&mut self) -> napi::Result<()> {
		self.release_native().map_err(|error| {
			if error
				.get_ref()
				.is_some_and(|inner| inner.is::<LockFileKept>())
			{
				napi::Error::from_reason(error.to_string())
			} else {
				napi::Error::from_reason(format!("Failed to release native file lock: {error}"))
			}
		})
	}

	/// Release native ownership while preserving the handle on failure. A
	/// handle taken with `removeOnRelease` first removes its lock file, while it
	/// still holds the lock. A removal that fails does not keep the lock: the
	/// release goes on, and then returns a [`LockFileKept`] error.
	pub(crate) fn release_native(&mut self) -> io::Result<()> {
		let Some(mut inner) = self.inner.take() else {
			return Ok(());
		};
		let removed = self
			.removes
			.take()
			.map_or(Ok(()), |path| inner.remove_file(&path));
		if let Err(error) = inner.release() {
			self.inner = Some(inner);
			return Err(error);
		}
		removed.map_err(|error| io::Error::new(error.kind(), LockFileKept(error)))
	}
}

/// The error of a release that let go of its lock but could not remove its
/// lock file (`removeOnRelease`). The file stays, and reads as not held: the
/// next holder takes it, and removes it as it lets go.
#[derive(Debug)]
struct LockFileKept(io::Error);

impl std::fmt::Display for LockFileKept {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "{}; the lock is released, and the file stays, where it reads as not held", self.0)
	}
}

impl std::error::Error for LockFileKept {
	fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
		Some(&self.0)
	}
}

impl Drop for FileLock {
	fn drop(&mut self) {
		let _ = self.release_native();
	}
}

// Android has no probe (`unix::is_held` reports Unsupported).
#[cfg(all(test, not(target_os = "android")))]
mod tests {
	use std::time::{SystemTime, UNIX_EPOCH};

	use super::platform::{is_held, try_acquire};

	fn unique_lock_path(label: &str) -> String {
		let nonce = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.expect("system clock")
			.as_nanos();
		let path =
			std::env::temp_dir().join(format!("omp-file-lock-{label}-{}-{nonce}", std::process::id()));
		path.to_str().expect("utf-8 temp path").to_owned()
	}

	#[test]
	fn probe_sees_holder_without_taking_the_lock() {
		let path = unique_lock_path("probe");
		let path = path.as_str();
		assert!(!is_held(path).expect("probe unlocked path"));
		let mut lease = try_acquire(path).expect("acquire").expect("free lease");
		assert!(is_held(path).expect("probe held path"));
		lease.release().expect("release");
		assert!(!is_held(path).expect("probe released path"));
		// A probe never leaves the path held for the next acquirer.
		let mut successor = try_acquire(path)
			.expect("reacquire")
			.expect("probe left the lease free");
		successor.release().expect("release successor");
		let _ = std::fs::remove_file(path);
	}

	#[test]
	fn a_lock_taken_to_remove_its_file_leaves_none_once_released() {
		use std::path::Path;

		use super::FileLock;

		let path = unique_lock_path("remove-on-release");
		let mut lock = FileLock::acquire(Path::new(&path), true).expect("acquire");
		assert!(lock.is_acquired());
		// A refused attempt removes nothing as it lets go.
		let mut refused = FileLock::acquire(Path::new(&path), true).expect("contend");
		assert!(!refused.is_acquired());
		refused
			.release_native()
			.expect("release the refused attempt");
		assert_eq!(Path::new(&path).exists(), cfg!(unix), "a held Unix lock has its file");
		assert!(FileLock::is_held_path(&path).expect("probe while held"));

		lock.release_native().expect("release");

		assert!(!Path::new(&path).exists(), "the released lock left its file");
		assert!(!FileLock::is_held_path(&path).expect("probe after the release"));
		// Without the option the lock file stays, as before.
		let mut kept = FileLock::try_acquire_path(Path::new(&path)).expect("acquire again");
		assert!(kept.is_acquired());
		kept.release_native().expect("release again");
		assert_eq!(Path::new(&path).exists(), cfg!(unix), "a lock without the option keeps its file");
		let _ = std::fs::remove_file(&path);
	}

	/// If this regresses, a release whose lock file the filesystem refuses to
	/// remove says nothing, and the file stays behind with no error naming it;
	/// or the release keeps the lock, and the path stays held.
	#[cfg(unix)]
	#[test]
	fn a_lock_file_that_cannot_be_removed_is_reported_once_the_lock_is_released() {
		use std::path::Path;

		use super::{FileLock, LockFileKept, platform::UNLINK_FAULT};

		let path = unique_lock_path("kept-file");
		let mut lock = FileLock::acquire(Path::new(&path), true).expect("acquire");
		assert!(lock.is_acquired());
		UNLINK_FAULT.set(Some(libc::EACCES));

		let error = lock
			.release_native()
			.expect_err("a refused removal is an error");

		let injected = UNLINK_FAULT.take().is_none();
		let message = error.to_string();
		assert_eq!(
			(
				injected,
				error
					.get_ref()
					.is_some_and(|inner| inner.is::<LockFileKept>()),
				message.contains(&format!("the lock file {path} could not be removed (EACCES: ")),
				message.contains("the lock is released"),
				lock.is_acquired(),
				Path::new(&path).exists(),
				FileLock::is_held_path(&path).expect("probe after the release"),
			),
			(true, true, true, true, false, true, false),
			"{message}"
		);
		// The file that stayed is free: the next holder takes it, and removes it.
		let mut next = FileLock::acquire(Path::new(&path), true).expect("acquire the kept file");
		assert!(next.is_acquired());
		next.release_native().expect("release the next holder");
		assert!(!Path::new(&path).exists(), "the next holder left the file");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn lock_held_by_an_older_build_is_respected() {
		use std::{
			os::{
				linux::net::SocketAddrExt,
				unix::net::{SocketAddr, UnixDatagram},
			},
			path::Path,
		};

		use super::FileLock;

		let path = unique_lock_path("legacy");
		let name = super::memory_lock_name(&path);
		let address = SocketAddr::from_abstract_name(name.as_bytes()).expect("abstract name");
		let older_build = UnixDatagram::bind_addr(&address).expect("bind the older build's name");

		let refused = FileLock::try_acquire_path(Path::new(&path)).expect("acquire attempt");
		assert!(!refused.is_acquired());
		assert!(FileLock::is_held_path(&path).expect("probe while the older build holds it"));

		drop(older_build);
		assert!(!FileLock::is_held_path(&path).expect("probe after the older build exits"));
		let mut lock = FileLock::try_acquire_path(Path::new(&path)).expect("acquire");
		assert!(lock.is_acquired());
		lock.release_native().expect("release");
		let _ = std::fs::remove_file(&path);
	}

	/// Keep the calling thread, and only it, from creating Unix sockets, as a
	/// sandbox's seccomp policy does: `socket(AF_UNIX, ..)` fails with `EPERM`.
	/// A filter installed without `SECCOMP_FILTER_FLAG_TSYNC` binds this thread
	/// alone and ends with it, so other tests are unaffected.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn refuse_unix_sockets_on_this_thread() {
		#[repr(C)]
		struct SockFilter {
			code: u16,
			jt:   u8,
			jf:   u8,
			k:    u32,
		}
		#[repr(C)]
		struct SockFprog {
			len:    libc::c_ushort,
			filter: *const SockFilter,
		}
		#[cfg(target_arch = "x86_64")]
		const AUDIT_ARCH: u32 = 0xc000_003e;
		#[cfg(target_arch = "aarch64")]
		const AUDIT_ARCH: u32 = 0xc000_00b7;
		const LOAD_WORD: u16 = 0x20; // BPF_LD | BPF_W | BPF_ABS
		const JUMP_IF_EQUAL: u16 = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
		const RETURN: u16 = 0x06; // BPF_RET | BPF_K
		const ALLOW: u32 = 0x7fff_0000; // SECCOMP_RET_ALLOW
		const FAIL_WITH: u32 = 0x0005_0000; // SECCOMP_RET_ERRNO
		// struct seccomp_data: nr at 0, arch at 4, args[0] at 16 (its low word on
		// little-endian).
		let load = |offset: u32| SockFilter { code: LOAD_WORD, jt: 0, jf: 0, k: offset };
		let jump = |value: u32, jt: u8, jf: u8| SockFilter { code: JUMP_IF_EQUAL, jt, jf, k: value };
		let ret = |value: u32| SockFilter { code: RETURN, jt: 0, jf: 0, k: value };
		let filter = [
			load(4),
			jump(AUDIT_ARCH, 1, 0),
			ret(ALLOW),
			load(0),
			jump(libc::SYS_socket as u32, 1, 0),
			ret(ALLOW),
			load(16),
			jump(libc::AF_UNIX as u32, 0, 1),
			ret(FAIL_WITH | libc::EPERM as u32),
			ret(ALLOW),
		];
		let program = SockFprog { len: filter.len() as libc::c_ushort, filter: filter.as_ptr() };
		// SAFETY: both calls change only this thread's syscall filter, and the
		// kernel copies `program` before `prctl` returns.
		unsafe {
			assert_eq!(
				libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0),
				0,
				"no_new_privs: {}",
				std::io::Error::last_os_error()
			);
			assert_eq!(
				libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &raw const program),
				0,
				"seccomp filter: {}",
				std::io::Error::last_os_error()
			);
		}
	}

	/// A sandbox that refuses Unix sockets must not break locking: the probe of
	/// the older build's name then reads it as not bound.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_process_kept_from_unix_sockets_still_takes_locks() {
		use std::{os::unix::net::UnixDatagram, path::Path};

		use super::FileLock;

		let path = unique_lock_path("no-unix-sockets");
		let thread_path = path.clone();
		let outcome = std::thread::spawn(move || {
			refuse_unix_sockets_on_this_thread();
			// The filter is in force on this thread.
			let refused = UnixDatagram::unbound().expect_err("the filter refuses Unix sockets");
			assert_eq!(refused.raw_os_error(), Some(libc::EPERM));

			let mut lock = FileLock::try_acquire_path(Path::new(&thread_path))
				.expect("acquire without Unix sockets");
			assert!(lock.is_acquired());
			assert!(FileLock::is_held_path(&thread_path).expect("probe while held"));
			lock.release_native().expect("release");
			assert!(!FileLock::is_held_path(&thread_path).expect("probe after release"));
		})
		.join();
		let _ = std::fs::remove_file(&path);
		if let Err(panic) = outcome {
			std::panic::resume_unwind(panic);
		}
	}
}
