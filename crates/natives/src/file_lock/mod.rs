//! Cross-process advisory locks backed by platform ownership primitives.
//!
//! Windows uses named mutexes, so it leaves no filesystem artifact. Unix
//! platforms lock a persistent sidecar: Linux takes an open-file-description
//! record lock, other Unix platforms `flock(2)`. Linux also treats a path as
//! held while an older build still binds its abstract-socket name.

use std::{io, path::Path};

use napi::{JsString, bindgen_prelude::BigInt};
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
compile_error!("omp-natives file locks require Unix or Windows");

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn memory_lock_name(path: &str) -> String {
	const HIGH_SEED: u64 = 0x4f4d_502d_4c4f_434b;
	const LOW_SEED: u64 = 0x5049_2d46_494c_454c;
	let bytes = path.as_bytes();
	let high = xxhash_rust::xxh64::xxh64(bytes, HIGH_SEED);
	let low = xxhash_rust::xxh64::xxh64(bytes, LOW_SEED);
	format!("omp-file-lock-{high:016x}{low:016x}")
}

/// The error a failed claim of `path` reports to JavaScript.
fn acquire_error(path: &str, error: &io::Error) -> napi::Error {
	napi::Error::from_reason(format!("Failed to acquire native file lock for {path}: {error}"))
}

/// The device and inode of the file a lock is on ([`FileLock::locked_file`]),
/// as `fs.statSync(path, { bigint: true })` reports them.
#[napi(object, object_from_js = false)]
pub struct FileLockIdentity {
	pub dev: BigInt,
	pub ino: BigInt,
}

/// Process-owned cross-platform advisory lock.
///
/// `tryAcquire()` is non-blocking; its returned handle reports whether it won
/// through `acquired`. Ownership ends on `release()`, garbage collection, or
/// process exit; `release()` is idempotent.
#[napi(js_name = "FileLock")]
pub struct FileLock {
	inner: Option<platform::PlatformFileLock>,
}

#[napi]
impl FileLock {
	/// Try to acquire a lock directly from native Rust code.
	///
	/// This is crate-only so native subsystems share the same kernel-backed
	/// ownership primitive without exposing another JavaScript API.
	pub(crate) fn try_acquire_path(path: &Path) -> io::Result<Self> {
		Self::claim_path(path, platform::try_acquire)
	}

	/// Claim `path` through the platform's `claim`, which creates the path or
	/// not.
	fn claim_path(
		path: &Path,
		claim: fn(&str) -> io::Result<Option<platform::PlatformFileLock>>,
	) -> io::Result<Self> {
		let path = path.to_str().ok_or_else(|| {
			io::Error::new(io::ErrorKind::InvalidInput, "lock path is not valid UTF-8")
		})?;
		let inner = claim(path)?;
		#[cfg(target_os = "linux")]
		let inner = if inner.is_some() && legacy_abstract::is_bound(path)? {
			None
		} else {
			inner
		};
		Ok(Self { inner })
	}

	pub(crate) fn is_held_path(path: &str) -> io::Result<bool> {
		let held = platform::is_held(path)?;
		#[cfg(target_os = "linux")]
		let held = held || legacy_abstract::is_bound(path)?;
		Ok(held)
	}

	/// Try to acquire `path` without blocking.
	#[napi(factory)]
	pub fn try_acquire(path: JsString) -> napi::Result<Self> {
		let path = js::utf8(path)?;
		Self::try_acquire_path(Path::new(&*path)).map_err(|error| acquire_error(&path, &error))
	}

	/// Try to acquire `path` without blocking, only when `path` exists. Unlike
	/// `tryAcquire()`, it never creates `path`: a missing path fails, and
	/// nothing is left behind. On Unix the lock is taken on the file it opened,
	/// so it can lock a file in a directory where no new file can be created,
	/// and a missing path fails with "No such file or directory". On Windows
	/// the lock is the named mutex of `tryAcquire()`: the call checks first
	/// that `path` exists, and holds no file, which can go after that check.
	#[napi(factory)]
	pub fn try_acquire_existing(path: JsString) -> napi::Result<Self> {
		let path = js::utf8(path)?;
		Self::claim_path(Path::new(&*path), platform::try_acquire_existing)
			.map_err(|error| acquire_error(&path, &error))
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

	/// The device and inode of the file this handle's lock is on, read from
	/// the descriptor that holds the lock (`fstat(2)`). A path looked up
	/// before or after the claim can name another file than the one the claim
	/// opened; this cannot. `null` when the handle holds no lock, and on
	/// Windows, where the lock is a named mutex and covers no file.
	#[napi]
	pub fn locked_file(&self) -> napi::Result<Option<FileLockIdentity>> {
		let Some(inner) = self.inner.as_ref() else {
			return Ok(None);
		};
		let identity = inner.identity().map_err(|error| {
			napi::Error::from_reason(format!("Failed to read the locked file: {error}"))
		})?;
		Ok(identity
			.map(|(dev, ino)| FileLockIdentity { dev: BigInt::from(dev), ino: BigInt::from(ino) }))
	}

	/// Release this handle's ownership without affecting a successor.
	#[napi]
	pub fn release(&mut self) -> napi::Result<()> {
		self.release_native().map_err(|error| {
			napi::Error::from_reason(format!("Failed to release native file lock: {error}"))
		})
	}

	/// Release native ownership while preserving the handle on failure.
	pub(crate) fn release_native(&mut self) -> io::Result<()> {
		let Some(mut inner) = self.inner.take() else {
			return Ok(());
		};
		if let Err(error) = inner.release() {
			self.inner = Some(inner);
			return Err(error);
		}
		Ok(())
	}
}

impl Drop for FileLock {
	fn drop(&mut self) {
		if let Some(inner) = self.inner.as_mut() {
			let _ = inner.release();
		}
	}
}

// Android has no probe (`unix::is_held` reports Unsupported).
#[cfg(all(test, not(target_os = "android")))]
mod tests {
	use std::time::{SystemTime, UNIX_EPOCH};

	use super::platform::{is_held, try_acquire, try_acquire_existing};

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
	fn an_existing_only_claim_creates_nothing() {
		let path = unique_lock_path("existing-only");
		let path = path.as_str();
		let Err(missing) = try_acquire_existing(path) else {
			panic!("a missing path is refused");
		};
		assert_eq!(missing.kind(), std::io::ErrorKind::NotFound);
		assert!(!std::path::Path::new(path).exists());

		std::fs::write(path, b"journal").expect("write the file");
		let mut lease = try_acquire_existing(path)
			.expect("acquire")
			.expect("free lease");
		assert!(try_acquire(path).expect("contend").is_none());
		lease.release().expect("release");
		assert_eq!(std::fs::read(path).expect("read the file"), b"journal");
		let _ = std::fs::remove_file(path);
	}

	#[test]
	fn a_claim_reports_the_file_its_lock_is_on() {
		let path = unique_lock_path("locked-file");
		let path = path.as_str();
		std::fs::write(path, b"journal").expect("write the file");
		let mut lease = try_acquire_existing(path)
			.expect("acquire")
			.expect("free lease");
		#[cfg(unix)]
		{
			use std::os::unix::fs::MetadataExt;

			let locked = std::fs::metadata(path).expect("look at the file");
			let locked = Some((locked.dev(), locked.ino()));
			assert_eq!(lease.identity().expect("identity"), locked);
			// Another file takes the name: the lock is still on the file the
			// claim opened, and so is the identity.
			let moved = format!("{path}.moved");
			std::fs::rename(path, &moved).expect("move the locked file away");
			std::fs::write(path, b"other").expect("write another file");
			let other = std::fs::metadata(path).expect("look at the other file");
			assert_ne!(Some((other.dev(), other.ino())), locked);
			assert_eq!(lease.identity().expect("identity"), locked);
			let _ = std::fs::remove_file(&moved);
		}
		#[cfg(windows)]
		assert_eq!(lease.identity().expect("identity"), None);
		lease.release().expect("release");
		assert_eq!(lease.identity().expect("identity after release"), None);
		let _ = std::fs::remove_file(path);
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
		// An abstract name stays bound while any copy of its socket is open
		// anywhere, and a test beside this one forks a child that waits before
		// its `exec`
		// (`release_frees_the_lock_while_a_child_forked_meanwhile_has_not_exec_d`).
		// Such a child, forked between the bind above and this drop, holds a
		// copy of the socket until it execs, so the name can stay bound for a
		// few milliseconds after the older build is gone.
		let gone = std::time::Instant::now();
		while FileLock::is_held_path(&path).expect("probe after the older build exits") {
			assert!(
				gone.elapsed() < std::time::Duration::from_secs(10),
				"the older build's name is still bound 10 s after its socket was closed"
			);
			std::thread::sleep(std::time::Duration::from_millis(5));
		}
		let mut lock = FileLock::try_acquire_path(Path::new(&path)).expect("acquire");
		assert!(lock.is_acquired());
		lock.release_native().expect("release");
		let _ = std::fs::remove_file(&path);
	}

	/// Makes every later `socket(2)` of the calling thread fail with `EPERM`, as
	/// a sandbox's seccomp policy does.
	#[cfg(target_os = "linux")]
	fn deny_sockets_on_this_thread() {
		const fn op(code: u32, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
			libc::sock_filter { code: code as u16, jt, jf, k }
		}

		let mut filter = [
			// `seccomp_data.nr` is at offset 0.
			op(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, 0, 0, 0),
			op(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, 0, 1, libc::SYS_socket as u32),
			op(libc::BPF_RET | libc::BPF_K, 0, 0, libc::SECCOMP_RET_ERRNO | libc::EPERM as u32),
			op(libc::BPF_RET | libc::BPF_K, 0, 0, libc::SECCOMP_RET_ALLOW),
		];
		let program = libc::sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
		// SAFETY: `program` and the filter it points to outlive the calls, which
		// copy them; both settings apply to the calling thread only.
		let installed = unsafe {
			libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0
				&& libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &raw const program) == 0
		};
		assert!(installed, "install the filter: {}", std::io::Error::last_os_error());
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn lock_works_where_a_sandbox_denies_socket_creation() {
		use std::{io::ErrorKind, os::unix::net::UnixDatagram, path::Path};

		use super::FileLock;

		let path = unique_lock_path("no-sockets");
		std::thread::scope(|scope| {
			scope.spawn(|| {
				deny_sockets_on_this_thread();
				let denied = UnixDatagram::unbound().expect_err("the filter denies sockets");
				assert_eq!(denied.kind(), ErrorKind::PermissionDenied);

				assert!(!FileLock::is_held_path(&path).expect("probe the free path"));
				let mut lock = FileLock::try_acquire_path(Path::new(&path)).expect("acquire");
				assert!(lock.is_acquired());
				assert!(FileLock::is_held_path(&path).expect("probe the held path"));
				let rival = FileLock::try_acquire_path(Path::new(&path)).expect("rival attempt");
				assert!(!rival.is_acquired());
				lock.release_native().expect("release");
			});
		});
		let _ = std::fs::remove_file(&path);
	}

	/// A child that another thread forks while the lock is held keeps a copy
	/// of its descriptor until the child execs; a release frees the lock at
	/// once all the same. The child stops before its `exec` only until the
	/// test has released, probed and taken the lock again.
	#[cfg(unix)]
	#[test]
	fn release_frees_the_lock_while_a_child_forked_meanwhile_has_not_exec_d() {
		use std::{
			io::{PipeWriter, Read as _, Write as _},
			os::{fd::AsRawFd as _, unix::process::CommandExt as _},
			process::Command,
		};

		/// Lets the child go on to its `exec`, also when an assertion fails.
		struct LetGo(PipeWriter);

		impl Drop for LetGo {
			fn drop(&mut self) {
				let _ = self.0.write_all(b"g");
			}
		}

		let path = unique_lock_path("forked");
		let path = path.as_str();
		let mut lease = try_acquire(path).expect("acquire").expect("free lease");
		let (mut forked, tell) = std::io::pipe().expect("pipe");
		let (wait, go) = std::io::pipe().expect("pipe");
		let go = LetGo(go);
		let spawner = std::thread::spawn(move || {
			let (tell_fd, wait_fd) = (tell.as_raw_fd(), wait.as_raw_fd());
			let mut command = Command::new("true");
			// SAFETY: write(2) and read(2) are async-signal-safe, and the child
			// has its own copies of `tell_fd` and `wait_fd` from the fork.
			unsafe {
				command.pre_exec(move || {
					libc::write(tell_fd, b"f".as_ptr().cast(), 1);
					let mut byte = 0u8;
					libc::read(wait_fd, (&raw mut byte).cast(), 1);
					Ok(())
				});
			}
			let status = command.status().expect("run the child");
			drop((tell, wait));
			status
		});
		forked
			.read_exact(&mut [0; 1])
			.expect("the child has forked");
		lease.release().expect("release");
		assert!(!is_held(path).expect("probe"), "the child forked meanwhile kept the lock");
		let mut successor = try_acquire(path)
			.expect("reacquire")
			.expect("the lock is free");
		successor.release().expect("release successor");
		drop(go);
		assert!(spawner.join().expect("spawner").success());
		let _ = std::fs::remove_file(path);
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
