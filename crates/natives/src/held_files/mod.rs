//! Protects SQLite locks and files during filesystem access.
//!
//! Closing another descriptor of an inode releases the process's POSIX record
//! locks on it. Move Bun's SQLite locks onto open-file descriptions and guard
//! mutations and reads that could still damage a live connection.

#[cfg(target_os = "linux")]
mod deferred_open;
#[cfg(target_os = "linux")]
mod ofd_locks;
#[cfg(target_os = "linux")]
pub(crate) use deferred_open::open_sqlite_child_redirection;
use napi_derive::napi;

/// The kind of a file held with record locks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum HeldFileKind {
	/// A SQLite database held with record locks.
	#[napi(value = "database")]
	Database,
	/// A SQLite WAL (`-wal`) protected by a lock on its database or WAL index.
	#[napi(value = "wal")]
	Wal,
	/// A SQLite WAL-index (`-shm`) file held with record locks.
	#[napi(value = "wal-index")]
	WalIndex,
	/// A locked file whose SQLite format is not known.
	#[napi(value = "locked")]
	Locked,
	/// The caller does not have permission to inspect the target.
	#[napi(value = "probe-denied")]
	ProbeDenied,
	/// A locally open SQLite file not protected by the shim.
	#[napi(value = "unguarded-sqlite")]
	UnguardedSqlite,
	/// The guard could not establish that the file is safe to access.
	#[napi(value = "unknown")]
	Unknown,
}

/// A mutation refusal and, for a recognized sidecar, the database it protects.
#[napi(object)]
pub struct HeldFileMutation {
	pub kind:          HeldFileKind,
	pub database_path: Option<String>,
	pub reason:        Option<String>,
	pub errno:         Option<i32>,
}

#[cfg(target_os = "linux")]
mod verdict {
	use std::io;

	use super::{HeldFileKind, HeldFileMutation};

	#[derive(Debug, PartialEq, Eq)]
	pub(super) enum Verdict {
		Clear,
		Held { kind: HeldFileKind, database: Option<String> },
		Unknown { reason: Unknown, errno: Option<i32> },
	}

	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) enum Unknown {
		ProbeDenied,
		FdTableUnreadable,
		HardLinkedSqlite,
		UnreadableHardLink,
		Replaced,
		Unresolved,
		ProbeFailed,
	}

	impl Unknown {
		const fn label(self) -> &'static str {
			match self {
				Self::ProbeDenied => "probe-denied",
				Self::FdTableUnreadable => "fd-table-unreadable",
				Self::HardLinkedSqlite => "hard-linked-sqlite",
				Self::UnreadableHardLink => "unreadable-hard-link",
				Self::Replaced => "replaced",
				Self::Unresolved => "unresolved",
				Self::ProbeFailed => "probe-failed",
			}
		}
	}

	impl Verdict {
		pub(super) const fn held(kind: HeldFileKind) -> Self {
			Self::Held { kind, database: None }
		}

		pub(super) const fn unknown(reason: Unknown) -> Self {
			Self::Unknown { reason, errno: None }
		}

		pub(super) const fn kind(&self) -> Option<HeldFileKind> {
			match self {
				Self::Clear => None,
				Self::Held { kind, .. } => Some(*kind),
				Self::Unknown { reason: Unknown::ProbeDenied, .. } => Some(HeldFileKind::ProbeDenied),
				Self::Unknown { .. } => Some(HeldFileKind::Unknown),
			}
		}

		pub(super) const fn refusal_errno(&self) -> Option<i32> {
			match self {
				Self::Clear => None,
				Self::Unknown { reason: Unknown::ProbeDenied, .. } => Some(libc::EACCES),
				Self::Unknown {
					errno: Some(errno @ (libc::EMFILE | libc::ENFILE | libc::ENOMEM | libc::ENOLCK)),
					..
				} => Some(*errno),
				Self::Held { .. } | Self::Unknown { .. } => Some(libc::EBUSY),
			}
		}

		pub(super) fn check(&self) -> io::Result<()> {
			self
				.refusal_errno()
				.map_or(Ok(()), |errno| Err(io::Error::from_raw_os_error(errno)))
		}

		pub(super) fn mutation(self) -> Option<HeldFileMutation> {
			let kind = self.kind()?;
			let (database_path, reason, errno) = match self {
				Self::Clear => return None,
				Self::Held { database, .. } => (database, None, None),
				Self::Unknown { reason, errno } => (None, Some(reason.label().to_owned()), errno),
			};
			Some(HeldFileMutation { kind, database_path, reason, errno })
		}
	}

	impl From<io::Error> for Verdict {
		fn from(error: io::Error) -> Self {
			let reason = if error.kind() == io::ErrorKind::PermissionDenied {
				Unknown::ProbeDenied
			} else {
				Unknown::ProbeFailed
			};
			Self::Unknown { reason, errno: error.raw_os_error() }
		}
	}
}

#[cfg(target_os = "linux")]
use verdict::{Unknown, Verdict};

/// Classifies a SQLite file open in this process or held with locks by a peer.
///
/// Also reports other record-locked files held in this process.
/// For mutation checks, also reports WAL and rollback-journal paths whose
/// SQLite sibling files are held.
///
/// With `raw_read`, limits the check to locally open files that could have
/// process-owned SQLite locks. Returns `null` when the check found no conflict
/// and outside Linux, `probe-denied` for a permission failure, and `unknown`
/// when some other inspection failure prevents a decision.
#[napi(js_name = "heldFileKind")]
#[allow(clippy::missing_const_for_fn, reason = "napi macro is incompatible with const fn")]
pub fn held_file_kind(path: String, raw_read: Option<bool>) -> Option<HeldFileKind> {
	#[cfg(target_os = "linux")]
	return linux::path_kind(std::path::Path::new(&path), raw_read.unwrap_or(false), false).kind();
	#[cfg(not(target_os = "linux"))]
	{
		let _ = (path, raw_read);
		None
	}
}

/// Classifies a mutation refusal and returns its sidecar database when known.
#[napi(js_name = "heldFileMutation")]
pub fn held_file_mutation(path: String) -> Option<HeldFileMutation> {
	#[cfg(target_os = "linux")]
	return linux::path_kind(std::path::Path::new(&path), false, true).mutation();
	#[cfg(not(target_os = "linux"))]
	{
		let _ = path;
		None
	}
}

/// Moves this process's SQLite record locks onto open-file-description locks.
///
/// Closing another descriptor does not release these locks. Install before the
/// first SQLite open. Returns false outside Linux or when the syscall table or
/// descriptor snapshot is unavailable.
#[napi(js_name = "installSqliteLockShim")]
#[allow(clippy::missing_const_for_fn, reason = "napi macro is incompatible with const fn")]
pub fn install_sqlite_lock_shim() -> bool {
	#[cfg(target_os = "linux")]
	{
		ofd_locks::install()
	}
	#[cfg(not(target_os = "linux"))]
	{
		false
	}
}

/// Installs the SQLite shim and requires OFD locks on new SQLite descriptors.
/// Returns false outside Linux or when the syscall table or descriptor snapshot
/// is unavailable.
#[napi(js_name = "ensureSqliteOfdLocks")]
pub fn ensure_sqlite_ofd_locks() -> bool {
	#[cfg(target_os = "linux")]
	{
		ofd_locks::require()
	}
	#[cfg(not(target_os = "linux"))]
	{
		false
	}
}

pub(crate) fn guarded_fs(fs: omp_vfs::Fs) -> omp_vfs::Fs {
	#[cfg(target_os = "linux")]
	let fs = fs
		.with_native_mutation_guard(check_sqlite_mutation)
		.with_native_child_open(open_sqlite_child_redirection)
		.with_native_read_guard(check_sqlite_read, sqlite_read_guard_needed)
		.with_native_at_guard(linux::check_at);
	fs
}

pub(crate) fn native_filesystem() -> omp_vfs::Fs {
	guarded_fs(omp_vfs::Fs::native())
}

/// Guard an embedded filesystem mutation without routing a native path through
/// JS.
pub(crate) fn check_sqlite_mutation(path: &std::path::Path) -> std::io::Result<()> {
	#[cfg(target_os = "linux")]
	return linux::path_kind(path, false, false).check();
	#[cfg(not(target_os = "linux"))]
	{
		let _ = path;
		Ok(())
	}
}

/// Refuse a native read whose descriptor could release legacy SQLite locks.
pub(crate) fn check_sqlite_read(path: &std::path::Path) -> std::io::Result<()> {
	#[cfg(target_os = "linux")]
	return linux::check_native_read(path);
	#[cfg(not(target_os = "linux"))]
	{
		let _ = path;
		Ok(())
	}
}

pub(crate) fn sqlite_read_guard_needed() -> bool {
	#[cfg(target_os = "linux")]
	return ofd_locks::may_have_legacy_locks();
	#[cfg(not(target_os = "linux"))]
	false
}

#[cfg(target_os = "linux")]
mod linux {
	use std::{
		ffi::{CStr, CString, OsStr, c_int},
		fs::{Metadata, OpenOptions},
		io,
		os::{
			fd::{AsRawFd, BorrowedFd, FromRawFd},
			unix::{
				ffi::OsStrExt,
				fs::{MetadataExt, OpenOptionsExt},
			},
		},
		path::Path,
	};

	use super::{HeldFileKind, Unknown, Verdict};

	/// `"SQLite format 3\0"`, the first 16 bytes of every database file.
	const DATABASE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
	/// `WALINDEX_MAX_VERSION`: `iVersion` of both copies of a `-shm` header.
	const WAL_INDEX_VERSION: u32 = 3_007_000;
	/// Size of one `WalIndexHdr` copy; the second starts right after the first.
	const WAL_INDEX_HEADER: usize = 48;

	/// Query a whole-file write conflict without taking any lock.
	pub(super) fn is_locked(fd: c_int, command: c_int) -> io::Result<bool> {
		// SAFETY: `flock` is plain data; all-zero is a valid value.
		let mut probe: libc::flock = unsafe { std::mem::zeroed() };
		probe.l_type = libc::F_WRLCK as libc::c_short;
		probe.l_whence = libc::SEEK_SET as libc::c_short;
		// SAFETY: `probe` is a valid `flock` for the call; `l_pid` must be 0.
		let probed = unsafe { libc::fcntl(fd, command, &mut probe) };
		if probed == 0 {
			return Ok(probe.l_type != libc::F_UNLCK as libc::c_short);
		}
		let error = io::Error::last_os_error();
		// A kernel or filesystem that does not implement OFD locks cannot
		// have accepted one. Its POSIX query still has to succeed.
		if command == libc::F_OFD_GETLK
			&& matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP))
		{
			return Ok(false);
		}
		Err(error)
	}

	/// The SQLite file kind a header shows.
	pub(super) fn header_kind(
		fd: c_int,
		linked_sidecar_size: Option<u64>,
	) -> io::Result<Option<HeldFileKind>> {
		let mut header = [0_u8; 2 * WAL_INDEX_HEADER];
		// SAFETY: the buffer is writable for its full length; pread does not
		// change the descriptor's offset or take ownership of the descriptor.
		let read = unsafe { libc::pread(fd, header.as_mut_ptr().cast(), header.len(), 0) };
		if read < 0 {
			return Err(io::Error::last_os_error());
		}
		let header = &header[..read as usize];
		if header.starts_with(DATABASE_MAGIC) {
			return Ok(Some(HeldFileKind::Database));
		}
		if let Some(size) = linked_sidecar_size
			&& is_sidecar_header(header, size)
		{
			return Ok(Some(HeldFileKind::Locked));
		}
		let version = |at: usize| {
			header
				.get(at..at + 4)
				.map(|b| u32::from_ne_bytes([b[0], b[1], b[2], b[3]]))
		};
		Ok((version(0) == Some(WAL_INDEX_VERSION)
			&& version(WAL_INDEX_HEADER) == Some(WAL_INDEX_VERSION))
		.then_some(HeldFileKind::WalIndex))
	}

	// SQLite's documented WAL and rollback-journal formats. Before syncing
	// a rollback journal, SQLite can leave the magic and page count zero.
	// For that form require the size fields, zero padding and a full record.
	fn is_sidecar_header(header: &[u8], size: u64) -> bool {
		match header {
			[0x37, 0x7f, 0x06, 0x82 | 0x83, 0x00, 0x2d, 0xe2, 0x18, ..] if header.len() >= 32 => true,
			[0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7, ..] if header.len() >= 28 => true,
			[..]
				if header.len() == 2 * WAL_INDEX_HEADER
					&& header[..12].iter().all(|&byte| byte == 0)
					&& header[28..].iter().all(|&byte| byte == 0) =>
			{
				let sector = u32::from_be_bytes(header[20..24].try_into().expect("sector field"));
				let page = u32::from_be_bytes(header[24..28].try_into().expect("page field"));
				(512..=65_536).contains(&sector)
					&& sector.is_power_of_two()
					&& (512..=65_536).contains(&page)
					&& page.is_power_of_two()
					&& size >= u64::from(sector) + u64::from(page) + 8
			},
			_ => false,
		}
	}

	fn same_inode(left: &Metadata, right: &Metadata) -> bool {
		left.dev() == right.dev() && left.ino() == right.ino()
	}

	pub(super) fn local_fds() -> io::Result<impl Iterator<Item = io::Result<c_int>>> {
		Ok(std::fs::read_dir("/proc/self/fd")?.filter_map(|entry| match entry {
			Ok(entry) => entry.file_name().to_str()?.parse().ok().map(Ok),
			Err(error) => Some(Err(error)),
		}))
	}

	const PROBE_CLEAR: c_int = 0;
	const PROBE_SQLITE: c_int = 1;
	const PROBE_LOCKED: c_int = 2;
	const PROBE_REPLACED: c_int = 3;
	const PROBE_FAILED: c_int = 4;
	const PROBE_DATABASE_LOCKED: c_int = 5;
	const PROBE_WAL_INDEX_LOCKED: c_int = 6;
	const PROBE_HARDLINK: c_int = 7;
	const PROBE_UNREADABLE_LINK: c_int = 8;
	const PROBE_ERRNO_BASE: c_int = 9;

	enum ProbeHeaders {
		Ignore,
		RequireFdScan,
		ClassifyLocked,
		Direct,
	}

	// In the fork child, use only async-signal-safe syscalls and stack data.
	// The descriptor, including on error, is closed by _exit in the child.
	fn probe_in_child(
		dir: c_int,
		path: &CStr,
		target: &Metadata,
		raw_read: bool,
		headers: ProbeHeaders,
	) -> io::Result<c_int> {
		let flags = libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOCTTY;
		// SAFETY: `path` is NUL-terminated and the flags do not create a file.
		let mut fd = unsafe { libc::openat(dir, path.as_ptr(), flags | libc::O_RDONLY) };
		let readable = fd >= 0;
		if !readable {
			let error = io::Error::last_os_error();
			if raw_read || error.kind() != io::ErrorKind::PermissionDenied {
				return Err(error);
			}
			// SAFETY: as above; O_WRONLY does not change the file by itself.
			fd = unsafe { libc::openat(dir, path.as_ptr(), flags | libc::O_WRONLY) };
			if fd < 0 {
				return Err(io::Error::last_os_error());
			}
		}
		let inode = super::ofd_locks::inode_of(fd).ok_or_else(io::Error::last_os_error)?;
		if inode.dev != target.dev() || inode.ino != target.ino() {
			return Ok(PROBE_REPLACED);
		}
		if matches!(headers, ProbeHeaders::Direct) {
			return direct_probe(fd, readable, target);
		}
		let linked_sidecar_size = (!raw_read && target.nlink() > 1).then_some(target.len());
		if matches!(headers, ProbeHeaders::RequireFdScan)
			&& readable
			&& header_kind(fd, linked_sidecar_size)?.is_some()
		{
			return Ok(PROBE_SQLITE);
		}
		// An empty SQLite file can already hold a record lock. For raw reads
		// only a POSIX lock can be released by closing an unrelated descriptor.
		if !is_locked(fd, libc::F_GETLK)? && (raw_read || !is_locked(fd, libc::F_OFD_GETLK)?) {
			if !raw_read && !readable && target.nlink() > 1 && target.len() != 0 {
				return Ok(PROBE_UNREADABLE_LINK);
			}
			return Ok(PROBE_CLEAR);
		}
		if readable && matches!(headers, ProbeHeaders::ClassifyLocked) {
			// The lock already requires refusal. If the header cannot identify
			// its owner, keep the generic refusal rather than changing the error.
			match header_kind(fd, None) {
				Ok(Some(HeldFileKind::Database)) => return Ok(PROBE_DATABASE_LOCKED),
				Ok(Some(HeldFileKind::WalIndex)) => return Ok(PROBE_WAL_INDEX_LOCKED),
				_ => {},
			}
		}
		Ok(PROBE_LOCKED)
	}

	fn probe_from_child(
		dir: c_int,
		path: &Path,
		target: &Metadata,
		raw_read: bool,
		headers: ProbeHeaders,
	) -> io::Result<Verdict> {
		let path = CString::new(path.as_os_str().as_bytes())?;
		// POSIX locks are not inherited. Opening and closing the inode in
		// the child cannot release a legacy SQLite lock owned by the parent.
		// SAFETY: the child only probes with async-signal-safe calls and exits
		// without running inherited destructors or exit handlers.
		let pid = unsafe { libc::fork() };
		if pid < 0 {
			return Err(io::Error::last_os_error());
		}
		if pid == 0 {
			let status = match probe_in_child(dir, &path, target, raw_read, headers) {
				Ok(status) => status,
				Err(error) => match error.raw_os_error() {
					// Linux userspace errno values fit in the rest of the exit byte.
					Some(errno) if (1..=255 - PROBE_ERRNO_BASE).contains(&errno) => {
						PROBE_ERRNO_BASE + errno
					},
					_ => PROBE_FAILED,
				},
			};
			// SAFETY: the child must exit without running any inherited handlers.
			unsafe { libc::_exit(status) };
		}
		let mut status = 0;
		loop {
			// SAFETY: wait for this child only; status points to writable memory.
			if unsafe { libc::waitpid(pid, &mut status, 0) } == pid {
				break;
			}
			let error = io::Error::last_os_error();
			if error.kind() != io::ErrorKind::Interrupted {
				return Err(error);
			}
		}
		if !libc::WIFEXITED(status) {
			return Ok(Verdict::unknown(Unknown::ProbeFailed));
		}
		Ok(probe_result(libc::WEXITSTATUS(status)))
	}

	fn probe_result(status: c_int) -> Verdict {
		match status {
			PROBE_CLEAR => Verdict::Clear,
			PROBE_SQLITE => Verdict::unknown(Unknown::FdTableUnreadable),
			PROBE_LOCKED => Verdict::held(HeldFileKind::Locked),
			PROBE_DATABASE_LOCKED => Verdict::held(HeldFileKind::Database),
			PROBE_WAL_INDEX_LOCKED => Verdict::held(HeldFileKind::WalIndex),
			PROBE_HARDLINK => Verdict::unknown(Unknown::HardLinkedSqlite),
			PROBE_UNREADABLE_LINK => Verdict::unknown(Unknown::UnreadableHardLink),
			PROBE_REPLACED => Verdict::unknown(Unknown::Replaced),
			code if code > PROBE_ERRNO_BASE => {
				Verdict::from(io::Error::from_raw_os_error(code - PROBE_ERRNO_BASE))
			},
			_ => Verdict::unknown(Unknown::ProbeFailed),
		}
	}

	fn direct_probe(fd: c_int, readable: bool, target: &Metadata) -> io::Result<c_int> {
		let locked = is_locked(fd, libc::F_GETLK)? || is_locked(fd, libc::F_OFD_GETLK)?;
		if !locked && (target.nlink() <= 1 || target.len() == 0) {
			return Ok(PROBE_CLEAR);
		}
		if !readable {
			return Ok(if locked {
				PROBE_LOCKED
			} else {
				PROBE_UNREADABLE_LINK
			});
		}
		let linked_size = (target.nlink() > 1).then_some(target.len());
		match header_kind(fd, linked_size)? {
			Some(_) if !locked => Ok(PROBE_HARDLINK),
			Some(HeldFileKind::Database) => Ok(PROBE_DATABASE_LOCKED),
			Some(HeldFileKind::WalIndex) => Ok(PROBE_WAL_INDEX_LOCKED),
			_ if locked => Ok(PROBE_LOCKED),
			_ => Ok(PROBE_CLEAR),
		}
	}

	fn metadata_at(dir: c_int, path: &Path, follow: bool) -> io::Result<Option<Metadata>> {
		if dir == libc::AT_FDCWD {
			return path_metadata(path, follow);
		}
		let path = CString::new(path.as_os_str().as_bytes())?;
		let flags = libc::O_PATH | libc::O_CLOEXEC | if follow { 0 } else { libc::O_NOFOLLOW };
		// SAFETY: the directory remains borrowed and the pathname is
		// NUL-terminated.
		let fd = unsafe { libc::openat(dir, path.as_ptr(), flags) };
		if fd < 0 {
			let error = io::Error::last_os_error();
			return match error.kind() {
				io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => Ok(None),
				_ => Err(error),
			};
		}
		// SAFETY: the open returned an owned O_PATH descriptor. Closing it
		// does not release the record locks of an ordinary open description.
		unsafe { std::fs::File::from_raw_fd(fd) }
			.metadata()
			.map(Some)
	}

	pub(super) fn check_at(
		dir: BorrowedFd<'_>,
		leaf: &OsStr,
		access: omp_vfs::NativeAtAccess,
	) -> io::Result<()> {
		use omp_vfs::NativeAtAccess::{Create, Entry, Read};

		let dir = dir.as_raw_fd();
		let path = Path::new(leaf);
		let follow = matches!(access, Read { follow: true });
		let target = match metadata_at(dir, path, follow) {
			Ok(target) => target,
			Err(error) => return Verdict::from(error).check(),
		};
		let verdict = match (access, target.as_ref()) {
			(Read { .. }, Some(target)) => legacy_read_kind(dir, path, target),
			(Entry | Create, Some(target)) if target.is_file() => {
				let verdict = file_kind_at(dir, path, target, false, LockTarget::Direct)
					.unwrap_or_else(Verdict::from);
				if matches!(verdict, Verdict::Clear) {
					sidecar_kind_at(dir, path).unwrap_or_else(Verdict::from)
				} else {
					verdict
				}
			},
			(Create, None) => sidecar_kind_at(dir, path).unwrap_or_else(Verdict::from),
			_ => Verdict::Clear,
		};
		verdict.check()
	}

	fn path_metadata(path: &Path, follow: bool) -> io::Result<Option<Metadata>> {
		let result = if follow {
			std::fs::metadata(path)
		} else {
			std::fs::symlink_metadata(path)
		};
		match result {
			Ok(target) => Ok(Some(target)),
			Err(error)
				if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) =>
			{
				Ok(None)
			},
			Err(error) => Err(error),
		}
	}

	pub(super) fn check_native_read(path: &Path) -> io::Result<()> {
		if !super::sqlite_read_guard_needed() {
			return Ok(());
		}
		match path_metadata(path, true) {
			Ok(Some(target)) => legacy_read_kind(libc::AT_FDCWD, path, &target).check(),
			Ok(None) => Ok(()),
			Err(error) => Verdict::from(error).check(),
		}
	}

	fn legacy_read_kind(dir: c_int, path: &Path, target: &Metadata) -> Verdict {
		let inode = super::ofd_locks::Inode { dev: target.dev(), ino: target.ino() };
		if target.is_file() && super::ofd_locks::may_hold_legacy_locks(inode) {
			return file_kind_at(dir, path, target, true, LockTarget::Direct)
				.unwrap_or_else(Verdict::from);
		}
		Verdict::Clear
	}

	pub(super) fn path_kind(path: &Path, raw_read: bool, attribute_database: bool) -> Verdict {
		path_verdict(path, raw_read, attribute_database).unwrap_or_else(Verdict::from)
	}

	fn path_verdict(path: &Path, raw_read: bool, attribute_database: bool) -> io::Result<Verdict> {
		let entry = path_metadata(path, raw_read)?;
		let symlink = entry.as_ref().is_some_and(|entry| entry.is_symlink());
		let target = if symlink {
			path_metadata(path, true)?
		} else {
			entry
		};
		if let Some(target) = target.as_ref() {
			let verdict = file_kind_at(libc::AT_FDCWD, path, target, raw_read, LockTarget::Direct)?;
			match verdict {
				Verdict::Clear => {},
				Verdict::Unknown { .. } => return Ok(verdict),
				Verdict::Held { mut kind, .. } => {
					if !raw_read
						&& kind == HeldFileKind::Locked
						&& path
							.file_name()
							.is_some_and(|name| name.as_bytes().ends_with(b"-wal"))
						&& matches!(
							sidecar_kind_at(libc::AT_FDCWD, path),
							Ok(Verdict::Held { kind: HeldFileKind::Wal, .. })
						) {
						kind = HeldFileKind::Wal;
					}
					if kind == HeldFileKind::WalIndex && (target.nlink() != 1 || symlink) {
						// An index header identifies a format, not the owning
						// database.
						if attribute_database
							&& target.nlink() == 1
							&& let Ok(resolved) = std::fs::canonicalize(path)
							&& let Ok(Some(resolved_target)) = path_metadata(&resolved, true)
							&& resolved_target.nlink() == 1
							&& same_inode(target, &resolved_target)
						{
							return Ok(attribute(Verdict::held(kind), &resolved, true));
						}
						return Ok(Verdict::held(kind));
					}
					return Ok(attribute(Verdict::held(kind), path, attribute_database));
				},
			}
		}
		if raw_read || target.as_ref().is_some_and(|target| !target.is_file()) {
			return Ok(Verdict::Clear);
		}
		let verdict = sidecar_kind_at(libc::AT_FDCWD, path)?;
		if !matches!(verdict, Verdict::Clear) || !symlink || target.is_none() {
			return Ok(attribute(verdict, path, attribute_database));
		}
		let resolved = std::fs::canonicalize(path)?;
		let resolved_target = path_metadata(&resolved, true)?;
		if !matches!((target, resolved_target), (Some(original), Some(resolved)) if same_inode(&original, &resolved))
		{
			return Ok(Verdict::unknown(Unknown::Replaced));
		}
		Ok(attribute(sidecar_kind_at(libc::AT_FDCWD, &resolved)?, &resolved, attribute_database))
	}

	fn attribute(verdict: Verdict, probed_path: &Path, attribute_database: bool) -> Verdict {
		let Verdict::Held { kind, .. } = verdict else {
			return verdict;
		};
		let Some(name) = probed_path.file_name().filter(|_| attribute_database) else {
			return verdict;
		};
		let base = match kind {
			HeldFileKind::Wal => name.as_bytes().strip_suffix(b"-wal"),
			HeldFileKind::WalIndex => name.as_bytes().strip_suffix(b"-shm"),
			_ => None,
		};
		if let Some(base) = base
			&& !base.is_empty()
			&& base != b"."
			&& base != b".."
		{
			let candidate = probed_path.with_file_name(OsStr::from_bytes(base));
			// An index header does not tie it to its apparent database. Be
			// specific only when that sibling also has a known SQLite holder.
			if kind != HeldFileKind::WalIndex || database_is_held(&candidate) {
				return Verdict::Held { kind, database: candidate.into_os_string().into_string().ok() };
			}
		}
		verdict
	}

	fn database_is_held(path: &Path) -> bool {
		let Ok(Some(target)) = path_metadata(path, true) else {
			return false;
		};
		matches!(
			file_kind_at(libc::AT_FDCWD, path, &target, false, LockTarget::WalSibling),
			Ok(Verdict::Held { kind: HeldFileKind::Database | HeldFileKind::UnguardedSqlite, .. })
		)
	}

	fn sidecar_kind_at(dir: c_int, path: &Path) -> io::Result<Verdict> {
		let Some((base, wal)) = path
			.file_name()
			.and_then(|name| sidecar_base(name.as_bytes()))
		else {
			return Ok(Verdict::Clear);
		};
		let mut sibling = path.with_file_name(OsStr::from_bytes(base));
		let sibling_target = if wal {
			LockTarget::WalSibling
		} else {
			LockTarget::JournalSibling
		};
		let verdict = sibling_kind(dir, &sibling, sibling_target)?;
		if wal && matches!(verdict, Verdict::Clear) {
			sibling.as_mut_os_string().push("-shm");
			return sibling_kind(dir, &sibling, sibling_target);
		}
		Ok(verdict)
	}

	fn sibling_kind(dir: c_int, path: &Path, sibling: LockTarget) -> io::Result<Verdict> {
		let Some(target) = metadata_at(dir, path, true)? else {
			return Ok(Verdict::Clear);
		};
		let verdict = file_kind_at(dir, path, &target, false, sibling)?;
		Ok(match verdict {
			Verdict::Held { kind, .. }
				if matches!(sibling, LockTarget::WalSibling) && kind != HeldFileKind::Locked =>
			{
				Verdict::held(HeldFileKind::Wal)
			},
			_ => verdict,
		})
	}

	pub(super) fn sidecar_base(name: &[u8]) -> Option<(&[u8], bool)> {
		let (base, wal) = if let Some(base) = name.strip_suffix(b"-wal") {
			(base, true)
		} else {
			(name.strip_suffix(b"-journal")?, false)
		};
		(!base.is_empty() && base != b"." && base != b"..").then_some((base, wal))
	}

	#[derive(Clone, Copy)]
	enum LockTarget {
		Direct,
		WalSibling,
		JournalSibling,
	}

	fn file_kind_at(
		dir: c_int,
		path: &Path,
		target: &Metadata,
		raw_read: bool,
		lock_target: LockTarget,
	) -> io::Result<Verdict> {
		if !target.is_file() {
			return Ok(Verdict::Clear);
		}
		let inode = super::ofd_locks::Inode { dev: target.dev(), ino: target.ino() };
		if raw_read && !super::ofd_locks::may_hold_legacy_locks(inode) {
			return Ok(Verdict::Clear);
		}
		// gVisor cannot report this process's own POSIX locks via GETLK.
		// Recognize local SQLite files by fstat identity and their header
		// instead. Never open and close another descriptor to classify them.
		let mut open_here = false;
		let mut header_checked = false;
		let Ok(fds) = local_fds() else {
			return probe_from_child(dir, path, target, raw_read, ProbeHeaders::RequireFdScan);
		};
		for fd in fds {
			let Ok(fd) = fd else {
				return probe_from_child(dir, path, target, raw_read, ProbeHeaders::RequireFdScan);
			};
			let Some(open_inode) = super::ofd_locks::inode_of(fd) else {
				continue;
			};
			if open_inode != inode {
				continue;
			}
			// SAFETY: F_GETFL uses only the descriptor and no pointer argument.
			let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
			if flags == -1 {
				let error = io::Error::last_os_error();
				if error.raw_os_error() == Some(libc::EBADF) {
					continue;
				}
				return Err(error);
			}
			// O_PATH descriptors cannot hold a lock, and GETLK rejects them.
			if flags & libc::O_PATH != 0 {
				continue;
			}
			open_here = true;
			let write_only = flags & libc::O_ACCMODE == libc::O_WRONLY;
			if !write_only {
				header_checked = true;
				let linked_sidecar_size =
					(!raw_read && matches!(lock_target, LockTarget::Direct) && target.nlink() > 1)
						.then_some(target.len());
				if let Some(kind) = header_kind(fd, linked_sidecar_size)? {
					if kind == HeldFileKind::Locked {
						return Ok(
							if is_locked(fd, libc::F_GETLK)? || is_locked(fd, libc::F_OFD_GETLK)? {
								Verdict::held(kind)
							} else {
								Verdict::unknown(Unknown::HardLinkedSqlite)
							},
						);
					}
					if !super::ofd_locks::has_managed_locks(inode)
						&& (raw_read || kind != HeldFileKind::WalIndex)
					{
						return Ok(Verdict::held(HeldFileKind::UnguardedSqlite));
					}
					return Ok(if raw_read {
						Verdict::Clear
					} else {
						Verdict::held(kind)
					});
				}
			}
			if !raw_read && (is_locked(fd, libc::F_OFD_GETLK)? || is_locked(fd, libc::F_GETLK)?) {
				return Ok(Verdict::held(HeldFileKind::Locked));
			}
		}
		let headers = if matches!(lock_target, LockTarget::WalSibling) {
			ProbeHeaders::ClassifyLocked
		} else {
			ProbeHeaders::Ignore
		};
		if open_here {
			if !raw_read && target.nlink() > 1 && target.len() != 0 && !header_checked {
				// A local write-only descriptor cannot tell whether the path is
				// readable.
				let headers = if matches!(lock_target, LockTarget::Direct) {
					ProbeHeaders::Direct
				} else {
					headers
				};
				return probe_from_child(dir, path, target, false, headers);
			}
			if !super::ofd_locks::may_hold_legacy_locks(inode) {
				return Ok(Verdict::Clear);
			}
			// The caller's own F_GETLK cannot see its process-owned locks.
			return probe_from_child(dir, path, target, raw_read, headers);
		}
		if raw_read {
			return Ok(Verdict::Clear);
		}
		if !matches!(lock_target, LockTarget::Direct) {
			// A connection might open the sibling after the fd scan. Probe
			// it in a child so closing the probe cannot release its locks.
			return probe_from_child(dir, path, target, false, headers);
		}
		if dir != libc::AT_FDCWD || super::ofd_locks::may_hold_legacy_locks(inode) {
			return probe_from_child(dir, path, target, false, ProbeHeaders::Direct);
		}
		// NONBLOCK avoids hanging if the path became a FIFO before the open.
		let mut options = OpenOptions::new();
		options
			.read(true)
			.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
		let (peer, readable) = match options.open(path) {
			Ok(peer) => (peer, true),
			Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
				(options.read(false).write(true).open(path)?, false)
			},
			Err(error) => return Err(error),
		};
		let peer_metadata = peer.metadata()?;
		if !same_inode(&peer_metadata, target) {
			return Ok(Verdict::unknown(Unknown::Replaced));
		}
		Ok(probe_result(direct_probe(peer.as_raw_fd(), readable, &peer_metadata)?))
	}

	#[test]
	fn unlocked_write_only_hard_link_requires_a_readable_header() {
		let dir = tempfile::tempdir().unwrap();
		let original = dir.path().join("original");
		let alias = dir.path().join("alias");
		std::fs::write(&original, b"nonempty file").unwrap();
		std::fs::hard_link(&original, &alias).unwrap();
		let file = OpenOptions::new().write(true).open(&alias).unwrap();
		let probe = || direct_probe(file.as_raw_fd(), false, &file.metadata().unwrap()).unwrap();
		assert_eq!(probe_result(probe()), Verdict::unknown(Unknown::UnreadableHardLink));

		file.set_len(0).unwrap();
		assert_eq!(probe_result(probe()), Verdict::Clear);
	}

	#[test]
	fn probe_result_preserves_the_reason_and_refuses_unknowns() {
		for (status, expected, errno) in [
			(PROBE_CLEAR, Verdict::Clear, None),
			(PROBE_SQLITE, Verdict::unknown(Unknown::FdTableUnreadable), Some(libc::EBUSY)),
			(PROBE_LOCKED, Verdict::held(HeldFileKind::Locked), Some(libc::EBUSY)),
			(PROBE_REPLACED, Verdict::unknown(Unknown::Replaced), Some(libc::EBUSY)),
			(PROBE_FAILED, Verdict::unknown(Unknown::ProbeFailed), Some(libc::EBUSY)),
			(PROBE_DATABASE_LOCKED, Verdict::held(HeldFileKind::Database), Some(libc::EBUSY)),
			(PROBE_WAL_INDEX_LOCKED, Verdict::held(HeldFileKind::WalIndex), Some(libc::EBUSY)),
			(PROBE_HARDLINK, Verdict::unknown(Unknown::HardLinkedSqlite), Some(libc::EBUSY)),
			(PROBE_UNREADABLE_LINK, Verdict::unknown(Unknown::UnreadableHardLink), Some(libc::EBUSY)),
			(
				PROBE_ERRNO_BASE + libc::EACCES,
				Verdict::Unknown { reason: Unknown::ProbeDenied, errno: Some(libc::EACCES) },
				Some(libc::EACCES),
			),
			(
				PROBE_ERRNO_BASE + libc::ENFILE,
				Verdict::Unknown { reason: Unknown::ProbeFailed, errno: Some(libc::ENFILE) },
				Some(libc::ENFILE),
			),
			(
				PROBE_ERRNO_BASE + libc::EIO,
				Verdict::Unknown { reason: Unknown::ProbeFailed, errno: Some(libc::EIO) },
				Some(libc::EBUSY),
			),
		] {
			let verdict = probe_result(status);
			assert_eq!(verdict, expected);
			assert_eq!(verdict.refusal_errno(), errno);
		}
		let ordinary = tempfile::NamedTempFile::new().unwrap();
		assert_eq!(path_kind(ordinary.path(), false, false), Verdict::Clear);
		let invalid = Path::new(OsStr::from_bytes(b"invalid\0name"));
		assert!(matches!(path_kind(invalid, false, false), Verdict::Unknown {
			reason: Unknown::ProbeFailed,
			..
		}));
	}
}
