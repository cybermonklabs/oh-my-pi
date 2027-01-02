//! Cross-process advisory locks backed by platform ownership primitives.
//!
//! Windows uses named mutexes, so it leaves no filesystem artifact; a lock
//! takes the name of its path as given. Unix platforms lock a lock file: Linux
//! takes an open-file-description record lock, other Unix platforms
//! `flock(2)`. Linux also treats a path as held while an older build still
//! binds its abstract-socket name.
//!
//! A lock taken with `removeOnRelease` differs in three ways. It removes its
//! lock file while it still holds it, as it is let go. On Unix it keeps a lock
//! only on the file its path still names. On Windows it also takes the name of
//! the path's canonical form folded to one case, so every spelling of one file
//! names one lock.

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

/// The 128-bit digest a lock name carries, in hex.
#[cfg(any(test, target_os = "linux", target_os = "windows"))]
fn lock_digest(bytes: &[u8]) -> String {
	const HIGH_SEED: u64 = 0x4f4d_502d_4c4f_434b;
	const LOW_SEED: u64 = 0x5049_2d46_494c_454c;
	let high = xxhash_rust::xxh64::xxh64(bytes, HIGH_SEED);
	let low = xxhash_rust::xxh64::xxh64(bytes, LOW_SEED);
	format!("{high:016x}{low:016x}")
}

/// The name of the lock of `path` as given, one for each spelling of a path:
/// the abstract-socket name older Linux builds bind, and the mutex name older
/// Windows builds take.
#[cfg(any(test, target_os = "linux", target_os = "windows"))]
fn memory_lock_name(path: &str) -> String {
	format!("omp-file-lock-{}", lock_digest(path.as_bytes()))
}

/// The name of the Windows lock of the file the canonical path `canonical`
/// names, the same for each case of it: Windows compares file names without
/// case, so `C:\Omp\wt` and `c:\omp\WT` are one dir, and their locks one
/// mutex.
#[cfg(any(test, target_os = "windows"))]
fn folded_lock_name(canonical: &str) -> String {
	format!("omp-file-lock-folded-{}", lock_digest(fold_case(canonical).as_bytes()))
}

/// `name` with each character that has a one-character upper case replaced
/// by it, as Windows maps names to compare them without case (`ß` stays `ß`).
#[cfg(any(test, target_os = "windows"))]
fn fold_case(name: &str) -> String {
	name
		.chars()
		.map(|c| {
			let mut upper = c.to_uppercase();
			match (upper.next(), upper.next()) {
				(Some(single), None) => single,
				_ => c,
			}
		})
		.collect()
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
	inner:   Option<platform::PlatformFileLock>,
	/// The lock file this handle removes as it lets go (`removeOnRelease`),
	/// set only while it holds the lock.
	removes: Option<String>,
}

/// How a [`FileLock`] taken by `tryAcquire()` ends, and which lease
/// `isHeld()` looks for. Without options a lock is the one older builds take.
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
	///
	/// Such a lock differs in two more ways. On Unix an attempt keeps its lock
	/// only while the path still names the file it locked, and otherwise opens
	/// the path again. On Windows it also takes the name of the path's
	/// canonical form folded to one case, so every spelling of one file names
	/// one lock. Every holder and every `isHeld()` probe of such a path passes
	/// this option.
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
		let inner = if remove_on_release {
			platform::try_acquire_removable(path)?
		} else {
			platform::try_acquire(path)?
		};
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
		Self::probe(path, false)
	}

	/// Whether `path` is held; with `removable`, by the names and files a lease
	/// taken with `removeOnRelease` holds.
	fn probe(path: &str, removable: bool) -> io::Result<bool> {
		let held = if removable {
			platform::is_held_removable(path)?
		} else {
			platform::is_held(path)?
		};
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

	/// Claim the file `path` names without creating it
	/// ([`Self::try_acquire_existing`]); its release removes no file.
	fn claim_existing(path: &str) -> io::Result<Self> {
		let inner = platform::try_acquire_existing(path)?;
		#[cfg(target_os = "linux")]
		let inner = if inner.is_some() && legacy_abstract::is_bound(path)? {
			None
		} else {
			inner
		};
		Ok(Self { inner, removes: None })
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
		Self::claim_existing(&path).map_err(|error| acquire_error(&path, &error))
	}

	/// Whether any handle, in any process including this one, holds `path`.
	///
	/// Observes without taking the lock: an `F_OFD_GETLK` query plus a
	/// `connect(2)` probe of the older abstract-socket name on Linux, an
	/// `F_GETLK` query on other Unix platforms, a `\BaseNamedObjects` directory
	/// listing on Windows. A concurrent `tryAcquire()` never meets it. Pass the
	/// options the lease was taken with: with `removeOnRelease`, a Windows probe
	/// also looks for the folded name such a lease takes.
	#[napi]
	pub fn is_held(path: JsString, options: Option<FileLockOptions>) -> napi::Result<bool> {
		let path = js::utf8(path)?;
		let removable = options.and_then(|options| options.remove_on_release) == Some(true);
		let held = if removable {
			Self::probe(&path, true)
		} else {
			Self::is_held_path(&path)
		};
		held.map_err(|error| {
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

	/// If this regresses, two spellings of one Windows path that differ in
	/// case name two mutexes: `omp worktree clear --all` takes a second lease
	/// on a slot a run holds under the other spelling, and removes the slot.
	#[test]
	fn two_cases_of_a_windows_path_name_one_lock() {
		use super::{folded_lock_name, memory_lock_name};

		let path = r"\\?\C:\Users\Omp\.omp\wt\t0123456789abcdef.lock";
		let name = folded_lock_name(path);
		assert_eq!(name, folded_lock_name(r"\\?\c:\users\OMP\.OMP\WT\T0123456789ABCDEF.LOCK"));
		assert_eq!(folded_lock_name(r"C:\Ärger\Ωmega"), folded_lock_name(r"c:\ärger\ωMEGA"));
		// Controls: another path names another lock, and the name of the path as
		// given (the one an older build takes) still tells the cases apart.
		assert_ne!(name, folded_lock_name(r"\\?\C:\Users\Omp\.omp\wt\t0123456789abcdee.lock"));
		assert_ne!(memory_lock_name(path), memory_lock_name(&path.to_lowercase()));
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

	/// If this regresses, a lock taken without `removeOnRelease` is no longer
	/// the lock older builds take: it checks that its path still names the file
	/// it locked, and opens the path again when it does not. `perf/wal.ts`
	/// takes such a lock and removes its file after each release; the next lock
	/// makes the file again, with no check, as before.
	#[cfg(unix)]
	#[test]
	fn a_default_lock_whose_file_is_removed_after_its_release_checks_no_path() {
		use std::path::Path;

		use super::{FileLock, platform::LINK_CHECKS};

		let path = unique_lock_path("removed-after-release");
		LINK_CHECKS.set(0);
		let mut first = FileLock::try_acquire_path(Path::new(&path)).expect("acquire");
		assert!(first.is_acquired());
		let rival = FileLock::try_acquire_path(Path::new(&path)).expect("rival attempt");
		assert!(!rival.is_acquired());
		first.release_native().expect("release");
		assert!(Path::new(&path).exists(), "a lock without the option removed its file");
		std::fs::remove_file(&path).expect("remove the file, as perf/wal.ts does");

		let mut second = FileLock::try_acquire_path(Path::new(&path)).expect("acquire again");

		assert!(second.is_acquired(), "the path is free once its file is gone");
		assert!(FileLock::is_held_path(&path).expect("probe the second"));
		second.release_native().expect("release the second");
		assert!(!FileLock::is_held_path(&path).expect("probe after the release"));
		assert_eq!(LINK_CHECKS.get(), 0, "a lock without removeOnRelease checked the path it locked");
		// Control: a lock taken with the option checks it.
		let mut removable =
			FileLock::acquire(Path::new(&path), true).expect("acquire with the option");
		assert!(removable.is_acquired());
		removable.release_native().expect("release with the option");
		assert!(LINK_CHECKS.get() > 0, "the counter missed the check of a removeOnRelease lock");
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
