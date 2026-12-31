use std::{
	io,
	os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
	path::PathBuf,
	ptr,
};

use windows_sys::{
	Wdk::{
		Foundation::OBJECT_ATTRIBUTES,
		Storage::FileSystem::{NtOpenDirectoryObject, NtQueryDirectoryObject},
	},
	Win32::{
		Foundation::{
			ERROR_ALREADY_EXISTS, GetLastError, NTSTATUS, OBJ_CASE_INSENSITIVE, RtlNtStatusToDosError,
			STATUS_MORE_ENTRIES, STATUS_NO_MORE_ENTRIES, SetLastError, UNICODE_STRING,
		},
		System::Threading::{CreateMutexExW, SYNCHRONIZATION_SYNCHRONIZE},
	},
};

/// Windows lease held by the exclusive lifetime of a named kernel object, the
/// name of the path as given. A lease of [`try_acquire_removable`] also holds
/// the folded name of the path, which decides between its spellings.
pub struct PlatformFileLock {
	given:  Option<OwnedHandle>,
	folded: Option<OwnedHandle>,
}

/// `path` made absolute, its longest existing ancestor canonicalized (the long
/// names Windows stores, a junction or link followed) and the rest as given:
/// every spelling of one file then folds to one name
/// ([`super::folded_lock_name`]). A path with no ancestor that canonicalizes
/// stays as made absolute.
fn canonical_lock_path(path: &str) -> String {
	#[cfg(test)]
	CANONICALIZED.set(CANONICALIZED.get() + 1);
	let absolute = std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path));
	let mut rest = Vec::new();
	let mut existing = absolute.as_path();
	loop {
		if let Ok(mut canonical) = std::fs::canonicalize(existing) {
			canonical.extend(rest.iter().rev());
			return canonical.to_string_lossy().into_owned();
		}
		match (existing.parent(), existing.file_name()) {
			(Some(parent), Some(name)) => {
				rest.push(name);
				existing = parent;
			},
			_ => return absolute.to_string_lossy().into_owned(),
		}
	}
}

#[cfg(test)]
thread_local! {
	/// How many times [`canonical_lock_path`] ran on this thread: only a lease
	/// taken with `removeOnRelease`, and its probe, canonicalize the path.
	pub(super) static CANONICALIZED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The names a lease of `path` holds: the folded name of its canonical path,
/// then the name of the path as given.
fn lock_names(path: &str) -> [String; 2] {
	[super::folded_lock_name(&canonical_lock_path(path)), super::memory_lock_name(path)]
}

fn wide_name(name: &str) -> Vec<u16> {
	format!(r"Global\{name}")
		.encode_utf16()
		.chain(std::iter::once(0))
		.collect()
}

/// Take the name of the path as given, the one lock older builds take.
pub fn try_acquire(path: &str) -> io::Result<Option<PlatformFileLock>> {
	let given = create_lease(&super::memory_lock_name(path))?;
	Ok(given.map(|given| PlatformFileLock { given: Some(given), folded: None }))
}

/// The folded name decides between holders of this build, whatever spelling
/// of the path each was given. An older build takes only the name of the path
/// as given, so a lease takes that name too: a holder of either name keeps the
/// other out. An attempt that loses the second name lets go of the first.
pub fn try_acquire_removable(path: &str) -> io::Result<Option<PlatformFileLock>> {
	let [folded, given] = lock_names(path);
	let Some(folded) = create_lease(&folded)? else {
		return Ok(None);
	};
	let Some(given) = create_lease(&given)? else {
		return Ok(None);
	};
	Ok(Some(PlatformFileLock { given: Some(given), folded: Some(folded) }))
}

/// Create the mutex `name`; `None` when it exists, so another handle holds it.
fn create_lease(name: &str) -> io::Result<Option<OwnedHandle>> {
	let wide_name = wide_name(name);

	// The name's existence, not thread-affine mutex ownership, is the lease.
	// A handle can therefore be released from a different native worker thread.
	// Contenders see ERROR_ALREADY_EXISTS and immediately close their handle.
	// CreateMutexW requests MUTEX_ALL_ACCESS for an existing object. A lease
	// only needs a handle, so do not reject a contender allowed to synchronize
	// but not to modify the owner's security descriptor.
	// SAFETY: SetLastError(0) safely resets the thread-local error status before
	// the call.
	unsafe { SetLastError(0) };
	// SAFETY: the attributes pointer is null, and `wide_name` is a live,
	// NUL-terminated UTF-16 string for the duration of the call.
	let raw_handle =
		unsafe { CreateMutexExW(ptr::null(), wide_name.as_ptr(), 0, SYNCHRONIZATION_SYNCHRONIZE) };
	if raw_handle.is_null() {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: `CreateMutexExW` returned a fresh owned handle. `OwnedHandle`
	// closes it exactly once on every return path.
	let handle = unsafe { OwnedHandle::from_raw_handle(raw_handle) };
	// SAFETY: this immediately observes the last-error value set by
	// `CreateMutexExW`; no intervening system call can overwrite it.
	if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
		return Ok(None);
	}
	Ok(Some(handle))
}

/// [`try_acquire`] only for a path that exists. The lease is a named kernel
/// object, not the file, so the path is checked first: a missing path fails
/// with `NotFound`.
pub fn try_acquire_existing(path: &str) -> io::Result<Option<PlatformFileLock>> {
	std::fs::metadata(path)?;
	try_acquire(path)
}

/// The object-manager directory that `Global\` names live in.
const BASE_NAMED_OBJECTS: &str = r"\BaseNamedObjects";
/// `DIRECTORY_QUERY` access (wdm.h), defined here to avoid the large
/// `Wdk_System_SystemServices` feature for one constant.
const DIRECTORY_QUERY: u32 = 0x0001;
/// First listing buffer, enough for a typical `\BaseNamedObjects` in one call.
const LISTING_START_BYTES: usize = 64 * 1024;
/// Largest listing buffer before falling back to paging (tens of thousands of
/// objects).
const LISTING_MAX_BYTES: usize = 4 * 1024 * 1024;

/// One `NtQueryDirectoryObject` entry (`OBJECT_DIRECTORY_INFORMATION`).
#[repr(C)]
struct ObjectDirectoryInformation {
	name:      UNICODE_STRING,
	type_name: UNICODE_STRING,
}

fn nt_result(status: NTSTATUS) -> io::Result<()> {
	if status >= 0 {
		return Ok(());
	}
	// SAFETY: a pure status-code translation.
	let code = unsafe { RtlNtStatusToDosError(status) };
	Err(io::Error::from_raw_os_error(code.cast_signed()))
}

/// Whether the mutex of `path` as given exists, the one lease older builds
/// take.
pub fn is_held(path: &str) -> io::Result<bool> {
	listed(&[super::memory_lock_name(path)])
}

/// Whether either name a lease of [`try_acquire_removable`] holds
/// ([`lock_names`]) exists: an older build's holder takes only the name of the
/// path as given.
pub fn is_held_removable(path: &str) -> io::Result<bool> {
	listed(&lock_names(path))
}

/// Looks the names up by listing `\BaseNamedObjects` instead of opening the
/// mutex: any open handle, even one that only observes, keeps a releasing
/// holder's object alive, so a racing `try_acquire` would see
/// `ERROR_ALREADY_EXISTS` with no owner left. A directory listing references
/// no object, so a concurrent `try_acquire` never meets this probe. The listing
/// needs no access to the mutex itself, so an owner that denies access still
/// reads as held.
// shortcut: lists the whole directory per probe. A listing that fits one call
// is a snapshot taken under the directory's lock, so the buffer grows (up to
// LISTING_MAX_BYTES) until it does; only a larger directory is read in pages,
// where an insert between pages can skip the name and misreport a held lease
// as free (never blocking a claim).
fn listed(names: &[String]) -> io::Result<bool> {
	let names: Vec<Vec<u16>> = names
		.iter()
		.map(|name| name.encode_utf16().collect())
		.collect();
	let directory_name: Vec<u16> = BASE_NAMED_OBJECTS.encode_utf16().collect();
	let directory_bytes = u16::try_from(directory_name.len() * 2).expect("short directory name");
	let directory_unicode = UNICODE_STRING {
		Length:        directory_bytes,
		MaximumLength: directory_bytes,
		Buffer:        directory_name.as_ptr().cast_mut(),
	};
	let attributes = OBJECT_ATTRIBUTES {
		Length:                   u32::try_from(size_of::<OBJECT_ATTRIBUTES>())
			.expect("attributes size"),
		RootDirectory:            ptr::null_mut(),
		ObjectName:               &raw const directory_unicode,
		Attributes:               OBJ_CASE_INSENSITIVE,
		SecurityDescriptor:       ptr::null(),
		SecurityQualityOfService: ptr::null(),
	};
	let mut raw_directory = ptr::null_mut();
	// SAFETY: `attributes` and the name it points to outlive the call, and
	// `raw_directory` receives the opened handle.
	nt_result(unsafe {
		NtOpenDirectoryObject(&raw mut raw_directory, DIRECTORY_QUERY, &raw const attributes)
	})?;
	// SAFETY: the successful call returned one owned handle.
	let directory = unsafe { OwnedHandle::from_raw_handle(raw_directory) };

	// u64 elements keep the buffer aligned for the pointer-bearing entries.
	let mut buffer = vec![0_u64; LISTING_START_BYTES / size_of::<u64>()];
	let mut context = 0_u32;
	let mut restart = true;
	loop {
		let buffer_bytes = u32::try_from(buffer.len() * size_of::<u64>()).expect("buffer size");
		let mut returned = 0_u32;
		// SAFETY: `buffer` is writable for `buffer_bytes` and outlives the call;
		// `context` and `returned` are valid out-parameters.
		let status = unsafe {
			NtQueryDirectoryObject(
				directory.as_raw_handle(),
				buffer.as_mut_ptr().cast(),
				buffer_bytes,
				false,
				restart,
				&raw mut context,
				&raw mut returned,
			)
		};
		if restart
			&& status == STATUS_MORE_ENTRIES
			&& buffer.len() * size_of::<u64>() < LISTING_MAX_BYTES
		{
			// Retake the whole listing in one call rather than paging it.
			buffer = vec![0_u64; buffer.len() * 2];
			continue;
		}
		restart = false;
		if status == STATUS_NO_MORE_ENTRIES {
			return Ok(false);
		}
		nt_result(status)?;
		// Scan no further than the bytes this call wrote (and the buffer), so a
		// missing terminator can never expose a previous page's stale entries.
		let written = usize::try_from(returned)
			.unwrap_or(usize::MAX)
			.min(buffer.len() * size_of::<u64>());
		let entries = buffer.as_ptr().cast::<ObjectDirectoryInformation>();
		for index in 0..written / size_of::<ObjectDirectoryInformation>() {
			// SAFETY: `index` addresses an entry inside the `written` bytes this
			// call filled; their names point into `buffer`, which is still
			// borrowed.
			let entry = unsafe { &*entries.add(index) };
			if entry.name.Buffer.is_null() {
				break;
			}
			// SAFETY: `Length` bytes of UTF-16 at `Buffer`, inside `buffer`.
			let found = unsafe {
				std::slice::from_raw_parts(entry.name.Buffer, usize::from(entry.name.Length / 2))
			};
			if names.iter().any(|name| found == name.as_slice()) {
				return Ok(true);
			}
		}
		if status != STATUS_MORE_ENTRIES {
			return Ok(false);
		}
	}
}

impl PlatformFileLock {
	#[allow(clippy::unnecessary_wraps, reason = "uniform cross-platform interface")]
	pub fn release(&mut self) -> io::Result<()> {
		// The folded name goes last, so a holder of this build that takes the
		// lease next never finds the other name still held by this one.
		drop(self.given.take());
		drop(self.folded.take());
		Ok(())
	}

	/// A named mutex has no file, so a Windows lock has nothing to remove as it
	/// is let go.
	#[allow(
		clippy::unused_self,
		clippy::missing_const_for_fn,
		clippy::unnecessary_wraps,
		reason = "uniform cross-platform interface"
	)]
	pub fn remove_file(&self, _path: &str) -> io::Result<()> {
		Ok(())
	}

	/// A named mutex covers no file.
	#[allow(
		clippy::unnecessary_wraps,
		clippy::unused_self,
		reason = "uniform cross-platform interface"
	)]
	pub const fn identity(&self) -> io::Result<Option<(u64, u64)>> {
		Ok(None)
	}
}

#[cfg(test)]
mod tests {
	use std::{
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		thread,
		time::{SystemTime, UNIX_EPOCH},
	};

	use windows_sys::Win32::Security::{
		ACL_REVISION, AddAccessAllowedAce, InitializeAcl, SE_DACL_PRESENT, SECURITY_ATTRIBUTES,
		SECURITY_DESCRIPTOR, SECURITY_WORLD_SID_AUTHORITY, SID,
	};

	use super::*;

	/// The mutex an older build's holder of `path` creates (the name of the
	/// path as given), with a DACL that allows only `allowed_access`.
	fn restricted_mutex(path: &str, allowed_access: u32) -> OwnedHandle {
		let mut sid = SID {
			Revision:            1,
			SubAuthorityCount:   1,
			IdentifierAuthority: SECURITY_WORLD_SID_AUTHORITY,
			SubAuthority:        [0],
		};
		let mut acl_storage = [0_u32; 16];
		let acl = acl_storage.as_mut_ptr().cast();
		// SAFETY: storage is DWORD-aligned and has room for an ACL and one
		// allowed ACE containing the complete Everyone SID.
		unsafe {
			assert_ne!(InitializeAcl(acl, 64, ACL_REVISION), 0);
			assert_ne!(
				AddAccessAllowedAce(acl, ACL_REVISION, allowed_access, (&raw mut sid).cast()),
				0
			);
		}
		let mut descriptor = SECURITY_DESCRIPTOR {
			Revision: 1,
			Control: SE_DACL_PRESENT,
			Dacl: acl,
			..SECURITY_DESCRIPTOR::default()
		};
		let attributes = SECURITY_ATTRIBUTES {
			nLength:              size_of::<SECURITY_ATTRIBUTES>()
				.try_into()
				.expect("attributes size"),
			lpSecurityDescriptor: (&raw mut descriptor).cast(),
			bInheritHandle:       0,
		};
		let name = wide_name(&super::super::memory_lock_name(path));
		// SAFETY: descriptor, ACL, SID, and NUL-terminated name all remain
		// valid for the call. Zero access is enough to hold the object's
		// lifetime.
		let handle = unsafe { CreateMutexExW(&raw const attributes, name.as_ptr(), 0, 0) };
		assert!(!handle.is_null(), "{}", io::Error::last_os_error());
		// SAFETY: the successful call returned one owned handle.
		unsafe { OwnedHandle::from_raw_handle(handle) }
	}

	/// Each way to take a lease: without options, and with `removeOnRelease`.
	type Acquire = fn(&str) -> io::Result<Option<PlatformFileLock>>;
	const ACQUIRES: [(&str, Acquire); 2] =
		[("default", try_acquire), ("removeOnRelease", try_acquire_removable)];
	/// Each probe, for the lease of the same index in [`ACQUIRES`].
	type Probe = fn(&str) -> io::Result<bool>;
	const PROBES: [(&str, Probe); 2] =
		[("default", is_held), ("removeOnRelease", is_held_removable)];

	/// Two spellings, in different cases, of a path in a new dir.
	fn two_spellings(label: &str) -> (std::path::PathBuf, String, String) {
		let nonce = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.expect("system clock")
			.as_nanos();
		let dir =
			std::env::temp_dir().join(format!("omp-lock-{label}-{}-{nonce}", std::process::id()));
		std::fs::create_dir(&dir).expect("lock dir");
		let given = dir
			.join("Slot.lock")
			.to_str()
			.expect("utf-8 temp path")
			.to_owned();
		let other = given.to_uppercase();
		assert_ne!(given, other, "the two spellings must differ");
		(dir, given, other)
	}

	/// If this regresses, a lease taken under one spelling of a path with
	/// `removeOnRelease` does not keep out an attempt under another case of
	/// it: `omp worktree clear --all` takes a second lease on a slot a run
	/// holds, and removes it.
	#[test]
	fn two_cases_of_one_path_take_one_lease() {
		let (dir, given, other) = two_spellings("case");
		let mut lease = try_acquire_removable(&given)
			.expect("acquire")
			.expect("free lease");
		assert!(
			try_acquire_removable(&other).expect("contend").is_none(),
			"another case of the path took a second lease"
		);
		assert!(is_held_removable(&other).expect("probe the other case"));
		// The probe without the option looks up the name of the path as given
		// only, as older builds do.
		assert!(is_held(&given).expect("probe the spelling as given"));
		assert!(!is_held(&other).expect("probe the other case without the option"));
		lease.release().expect("release");
		assert!(!is_held_removable(&other).expect("probe after the release"));
		let mut successor = try_acquire_removable(&other)
			.expect("acquire the other case")
			.expect("released lease");
		successor.release().expect("release successor");
		let _ = std::fs::remove_dir(&dir);
	}

	/// If this regresses, a lease taken without options is no longer the lease
	/// older builds take: it canonicalizes its path and takes a second, folded
	/// name, so a caller that never asked for it meets new names and new
	/// errors.
	#[test]
	fn a_default_lease_takes_only_the_name_of_the_path_as_given() {
		let (dir, given, other) = two_spellings("default");
		CANONICALIZED.set(0);
		let mut lease = try_acquire(&given).expect("acquire").expect("free lease");
		assert!(is_held(&given).expect("probe the lease"));
		assert!(!is_held(&other).expect("probe another case"));
		let mut other_lease = try_acquire(&other)
			.expect("acquire another case")
			.expect("another case of the path is another lease, as in older builds");
		other_lease.release().expect("release the other case");
		assert_eq!(CANONICALIZED.get(), 0, "a lease without removeOnRelease canonicalized its path");
		let folded = create_lease(&super::super::folded_lock_name(&canonical_lock_path(&given)))
			.expect("take the folded name");
		assert!(folded.is_some(), "a lease without removeOnRelease took the folded name");
		drop(folded);
		assert!(
			create_lease(&super::super::memory_lock_name(&given))
				.expect("take the name as given")
				.is_none(),
			"the lease does not hold the name of the path as given"
		);
		lease.release().expect("release");
		// Control: a lease taken with the option canonicalizes.
		CANONICALIZED.set(0);
		let mut removable = try_acquire_removable(&given)
			.expect("acquire with the option")
			.expect("free lease");
		removable.release().expect("release with the option");
		assert!(CANONICALIZED.get() > 0, "the counter missed the canonical path of the option");
		let _ = std::fs::remove_dir(&dir);
	}

	/// If this regresses, an older build that runs beside this one takes a
	/// lease this build holds.
	#[test]
	fn a_lease_holds_the_name_an_older_build_takes() {
		for (way, acquire) in ACQUIRES {
			let path = format!("oauth-lock-older-build-{way}-{}", std::process::id());
			let mut lease = acquire(&path).expect("acquire").expect("free lease");
			let older =
				create_lease(&super::super::memory_lock_name(&path)).expect("older build's attempt");
			assert!(older.is_none(), "an older build took a held {way} lease");
			lease.release().expect("release");
			let older =
				create_lease(&super::super::memory_lock_name(&path)).expect("older build's attempt");
			assert!(older.is_some(), "the released {way} lease kept the older build's name");
		}
	}

	#[test]
	fn limited_access_contender_observes_held_lease_and_can_acquire_after_release() {
		for (way, acquire) in ACQUIRES {
			let path = format!("oauth-lock-limited-{way}-{}", std::process::id());
			let owner = restricted_mutex(&path, SYNCHRONIZATION_SYNCHRONIZE);
			assert!(
				acquire(&path).expect("limited-access contention").is_none(),
				"a {way} attempt took a held lease"
			);
			drop(owner);
			let mut successor = acquire(&path)
				.expect("acquire after release")
				.expect("exclusive lease");
			successor.release().expect("release successor");
		}
	}

	#[test]
	fn denied_access_is_not_treated_as_contention() {
		for (way, acquire) in ACQUIRES {
			let path = format!("oauth-lock-denied-{way}-{}", std::process::id());
			let _owner = restricted_mutex(&path, 0);
			let Err(error) = acquire(&path) else {
				panic!("denied access must remain an error for a {way} attempt");
			};
			assert_eq!(error.kind(), io::ErrorKind::PermissionDenied, "{way}");
		}
	}

	#[test]
	fn probe_reports_an_owner_that_denies_access_as_held() {
		for (way, probe) in PROBES {
			let path = format!("oauth-lock-probe-denied-{way}-{}", std::process::id());
			assert!(!probe(&path).expect("probe free name"), "{way}");
			let owner = restricted_mutex(&path, 0);
			assert!(probe(&path).expect("probe denied owner"), "{way}");
			drop(owner);
			assert!(!probe(&path).expect("probe released name"), "{way}");
		}
	}

	#[test]
	fn probe_never_makes_a_racing_acquire_fail() {
		let path = format!("oauth-lock-probe-race-{}", std::process::id());
		let stop = Arc::new(AtomicBool::new(false));
		let probe_thread = {
			let (path, stop) = (path.clone(), Arc::clone(&stop));
			thread::spawn(move || {
				let (mut probes, mut held) = (0_u64, 0_u64);
				while !stop.load(Ordering::Relaxed) {
					probes += 1;
					held += u64::from(is_held(&path).expect("probe"));
				}
				(probes, held)
			})
		};
		let mut failures = 0;
		for _ in 0..20_000 {
			match try_acquire(&path).expect("acquire") {
				Some(mut lease) => lease.release().expect("release"),
				None => failures += 1,
			}
		}
		stop.store(true, Ordering::Relaxed);
		let (probes, held) = probe_thread.join().expect("probe thread");
		assert_eq!(failures, 0, "{held} of {probes} probes saw the lease");
		assert!(held > 0, "the probe never overlapped a holder ({probes} probes)");
	}

	#[test]
	fn releases_from_a_different_worker_thread() {
		let nonce = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.expect("system clock")
			.as_nanos();
		let path = format!("oauth-lock-thread-{}-{nonce}", std::process::id());
		let mut lease = try_acquire(&path)
			.expect("acquire lease")
			.expect("exclusive lease");
		assert!(try_acquire(&path).expect("contend").is_none());
		thread::spawn(move || lease.release().expect("release on another worker"))
			.join()
			.expect("worker completed");
		let mut successor = try_acquire(&path)
			.expect("acquire successor")
			.expect("released lease");
		successor.release().expect("release successor");
	}
}
