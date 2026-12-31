use std::{
	ffi::{CStr, c_int},
	io::{self, Write as _},
	os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd},
};

use omp_vfs::NativeChildOpenError;

use super::{
	HeldFileKind,
	linux::{is_locked, sidecar_base},
	ofd_locks::fd_stat,
	verdict::{Unknown, Verdict},
};

const SYMLINK_LIMIT: usize = 40;
const PATH_CAPACITY: usize = libc::PATH_MAX as usize;

/// Open a deferred redirection after the child has applied the earlier ones.
///
/// The last lookup of the requested name is the point at which it must name
/// the checked inode. Later renames cannot redirect the descriptor's writes.
/// With procfs hidden, a device substituted for a regular file can be opened
/// before the descriptor check refuses it.
///
/// Only async-signal-safe calls and stack data may be used here.
pub(crate) unsafe fn open_sqlite_child_redirection(
	path: &CStr,
	flags: c_int,
	mode: u32,
) -> Result<c_int, NativeChildOpenError> {
	if flags & libc::O_EXCL != 0 || flags & (libc::O_ACCMODE | libc::O_TRUNC) == 0 {
		return Ok(open(path, flags & !libc::O_TRUNC, mode)?.into_raw_fd());
	}
	guarded_open(path, flags, mode, &mut Child).map(OwnedFd::into_raw_fd)
}

/// The points between a deferred open's checks. The forked child uses
/// [`Child`]; tests change the filesystem at each point.
trait Steps {
	/// Whether `/proc/self/fd` can reopen a pinned descriptor.
	fn procfs(&self) -> bool;

	/// After the requested name is resolved and checked, before the open.
	fn walked(&mut self) {}

	/// After the descriptor is opened and checked, before the requested name
	/// is checked again.
	fn opened(&mut self) {}

	fn truncate(&mut self, fd: c_int) -> io::Result<()>;
}

struct Child;

impl Steps for Child {
	fn procfs(&self) -> bool {
		matches!(stat_name(c"/proc/self/fd", true), Ok(Some(_)))
	}

	fn truncate(&mut self, fd: c_int) -> io::Result<()> {
		truncate_locked(fd)
	}
}

fn guarded_open(
	path: &CStr,
	flags: c_int,
	mode: u32,
	steps: &mut impl Steps,
) -> Result<OwnedFd, NativeChildOpenError> {
	let expected = stat_name(path, true).map_err(unresolved)?;
	if let Some(info) = &expected
		&& !is_regular(info)
	{
		let flags = flags & !(libc::O_TRUNC | libc::O_CREAT);
		let fd = open_existing(path, flags, mode, info, steps.procfs())?;
		verify_name(path, info, flags & libc::O_NOFOLLOW == 0)?;
		return Ok(fd);
	}
	open_regular(path, flags, mode, expected, steps)
}

fn open_regular(
	path: &CStr,
	flags: c_int,
	mode: u32,
	expected: Option<libc::stat>,
	steps: &mut impl Steps,
) -> Result<OwnedFd, NativeChildOpenError> {
	let open_flags = flags & !(libc::O_TRUNC | libc::O_CREAT);

	let truncating = flags & libc::O_TRUNC != 0;
	let mut siblings: [Option<OwnedFd>; 2 * (SYMLINK_LIMIT + 1)] = std::array::from_fn(|_| None);
	let mut next = siblings.as_chunks_mut::<2>().0.iter_mut();
	let mut buffer = [0; PATH_CAPACITY];
	let resolved = resolve_names(path, &mut buffer, expected.as_ref(), |name| {
		if let Some((stem, wal)) = sidecar_stem(name) {
			let slots = next
				.next()
				.ok_or_else(|| refusal(Verdict::unknown(Unknown::Unresolved)))?;
			check_siblings(stem, wal, truncating, slots)?;
		}
		Ok(())
	})?;
	steps.walked();
	let procfs = steps.procfs();
	let fd = match expected.as_ref() {
		Some(info) => open_existing(resolved, open_flags | libc::O_NOFOLLOW, mode, info, procfs)?,
		None if flags & libc::O_CREAT != 0 => {
			open(resolved, open_flags | libc::O_CREAT | libc::O_EXCL, mode)?
		},
		None => return Err(io::Error::from_raw_os_error(libc::ENOENT).into()),
	};
	let opened = fd_stat(fd.as_raw_fd()).map_err(unresolved)?;
	if expected.is_some() {
		check_locks(fd.as_raw_fd()).check()?;
		check_hard_link(resolved, &opened, procfs)?;
	}
	if truncating {
		// Check all descriptors before reserving anything. Closing a regular
		// descriptor of an inode releases this child's POSIX reservations on it.
		for sibling in siblings.iter().flatten() {
			set_write_lock(sibling.as_raw_fd(), libc::F_WRLCK).map_err(unreservable)?;
		}
	}
	steps.opened();
	verify_name(path, &opened, true)?;
	if truncating {
		steps.truncate(fd.as_raw_fd())?;
	}
	Ok(fd)
}

fn stat_name(path: &CStr, follow: bool) -> io::Result<Option<libc::stat>> {
	let mut info = std::mem::MaybeUninit::<libc::stat>::uninit();
	let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
	// SAFETY: path is NUL-terminated and info has space for a stat result.
	if unsafe { libc::fstatat(libc::AT_FDCWD, path.as_ptr(), info.as_mut_ptr(), flags) } == 0 {
		// SAFETY: fstatat initialized info.
		return Ok(Some(unsafe { info.assume_init() }));
	}
	let error = io::Error::last_os_error();
	match error.raw_os_error() {
		Some(libc::ENOENT) => Ok(None),
		_ => Err(error),
	}
}

const fn is_regular(info: &libc::stat) -> bool {
	info.st_mode & libc::S_IFMT == libc::S_IFREG
}

fn verify_inode(expected: &libc::stat, actual: &libc::stat) -> io::Result<()> {
	if (expected.st_dev, expected.st_ino, expected.st_mode & libc::S_IFMT)
		== (actual.st_dev, actual.st_ino, actual.st_mode & libc::S_IFMT)
	{
		Ok(())
	} else {
		Verdict::unknown(Unknown::Replaced).check()
	}
}

fn verify_name(path: &CStr, expected: &libc::stat, follow: bool) -> io::Result<()> {
	match stat_name(path, follow).map_err(unresolved)? {
		Some(actual) => verify_inode(expected, &actual),
		None => Verdict::unknown(Unknown::Replaced).check(),
	}
}

fn open_existing(
	path: &CStr,
	flags: c_int,
	mode: u32,
	expected: &libc::stat,
	procfs: bool,
) -> io::Result<OwnedFd> {
	let follow = flags & libc::O_NOFOLLOW == 0;
	let open_by_name = |flags, mode| {
		open(path, flags, mode).or_else(|error| {
			verify_name(path, expected, follow)?;
			Err(error)
		})
	};
	if procfs {
		let pin = open_by_name(libc::O_PATH | libc::O_CLOEXEC | (flags & libc::O_NOFOLLOW), 0)?;
		verify_inode(expected, &fd_stat(pin.as_raw_fd()).map_err(unresolved)?)?;
		let mut buffer = [0_u8; 32];
		write!(&mut buffer[..], "/proc/self/fd/{}", pin.as_raw_fd())?;
		let proc_path = CStr::from_bytes_until_nul(&buffer).expect("fd path fits in the buffer");
		if let Ok(Some(info)) = stat_name(proc_path, true) {
			verify_inode(expected, &info)?;
			// The procfs path is a magic link to the pinned inode.
			let fd = open(proc_path, flags & !libc::O_NOFOLLOW, mode)?;
			verify_inode(expected, &fd_stat(fd.as_raw_fd()).map_err(unresolved)?)?;
			return Ok(fd);
		}
	}
	// A substituted FIFO must never make a regular-file open wait for a peer.
	// A target already known to be a special file keeps its blocking semantics.
	let added_flags = if is_regular(expected) {
		libc::O_NONBLOCK | libc::O_NOCTTY
	} else {
		0
	};
	let fd = open_by_name(flags | added_flags, mode)?;
	verify_inode(expected, &fd_stat(fd.as_raw_fd()).map_err(unresolved)?)?;
	if added_flags != 0 && flags & libc::O_NONBLOCK == 0 {
		let fd = fd.as_raw_fd();
		// SAFETY: F_GETFL and F_SETFL operate on the owned descriptor.
		unsafe {
			let status = libc::fcntl(fd, libc::F_GETFL);
			if status < 0 || libc::fcntl(fd, libc::F_SETFL, status & !libc::O_NONBLOCK) != 0 {
				return Err(io::Error::last_os_error());
			}
		}
	}
	Ok(fd)
}

fn open(path: &CStr, flags: c_int, mode: u32) -> io::Result<OwnedFd> {
	// SAFETY: path is NUL-terminated and mode is the creation mode.
	let fd = unsafe { libc::open(path.as_ptr(), flags, mode) };
	if fd < 0 {
		Err(io::Error::last_os_error())
	} else {
		// SAFETY: open returned a new descriptor owned by this child.
		Ok(unsafe { OwnedFd::from_raw_fd(fd) })
	}
}

fn unresolved(error: io::Error) -> io::Error {
	let errno = error.raw_os_error();
	let verdict = if error.kind() == io::ErrorKind::PermissionDenied {
		Verdict::from(error)
	} else {
		Verdict::Unknown { reason: Unknown::Unresolved, errno }
	};
	refusal(verdict)
}

fn refusal(verdict: Verdict) -> io::Error {
	io::Error::from_raw_os_error(verdict.refusal_errno().unwrap_or(libc::EBUSY))
}

fn unreservable(error: io::Error) -> io::Error {
	refusal(Verdict::Unknown { reason: Unknown::ProbeFailed, errno: error.raw_os_error() })
}

fn check_locks(fd: c_int) -> Verdict {
	let conflicts = is_locked(fd, libc::F_GETLK).and_then(|held| {
		if held {
			Ok(true)
		} else {
			is_locked(fd, libc::F_OFD_GETLK)
		}
	});
	match conflicts {
		Ok(false) => Verdict::Clear,
		Ok(true) => Verdict::held(HeldFileKind::Locked),
		Err(error) => Verdict::from(error),
	}
}

fn check_hard_link(
	path: &CStr,
	info: &libc::stat,
	procfs: bool,
) -> Result<(), NativeChildOpenError> {
	if info.st_nlink <= 1 || info.st_size == 0 {
		return Ok(());
	}
	let flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOFOLLOW;
	let read = match open_existing(path, flags, 0, info, procfs) {
		Ok(fd) => fd,
		Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
			return Err(NativeChildOpenError {
				errno:  Verdict::unknown(Unknown::UnreadableHardLink)
					.refusal_errno()
					.unwrap_or(libc::EBUSY),
				detail: Some(
					"Cannot read a nonempty file with multiple hard links to check for SQLite data",
				),
			});
		},
		Err(error) => return Err(error.into()),
	};
	let fd = read.as_raw_fd();
	let actual = fd_stat(fd).map_err(unresolved)?;
	let verdict = match super::linux::header_kind(fd, Some(actual.st_size as u64)) {
		Ok(None) => Verdict::Clear,
		Ok(Some(_)) => Verdict::unknown(Unknown::HardLinkedSqlite),
		Err(error) => Verdict::from(error),
	};
	Ok(verdict.check()?)
}

fn set_write_lock(fd: c_int, kind: c_int) -> io::Result<()> {
	set_lock(fd, kind, libc::F_SETLK)
}

fn set_lock(fd: c_int, kind: c_int, command: c_int) -> io::Result<()> {
	// SAFETY: flock is plain data. Zero length means through end of file.
	let mut lock: libc::flock = unsafe { std::mem::zeroed() };
	lock.l_type = kind as libc::c_short;
	lock.l_whence = libc::SEEK_SET as libc::c_short;
	// SAFETY: lock is initialized and fd is the regular writable file.
	if unsafe { libc::fcntl(fd, command, &lock) } == 0 {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}

fn truncate_locked(fd: c_int) -> io::Result<()> {
	// Reserve the target inode as well as its siblings until ftruncate
	// completes.
	set_write_lock(fd, libc::F_WRLCK).map_err(|error| match error.raw_os_error() {
		Some(libc::EAGAIN | libc::EACCES) => refusal(Verdict::held(HeldFileKind::Locked)),
		_ => error,
	})?;
	// SAFETY: fd is an open, writable regular file owned by this child.
	if unsafe { libc::ftruncate(fd, 0) } != 0 {
		return Err(io::Error::last_os_error());
	}
	set_write_lock(fd, libc::F_UNLCK)
}

fn resolve_names<'a>(
	path: &CStr,
	resolved: &'a mut [u8; PATH_CAPACITY],
	expected: Option<&libc::stat>,
	mut visit: impl FnMut(&CStr) -> io::Result<()>,
) -> io::Result<&'a CStr> {
	let unknown = || refusal(Verdict::unknown(Unknown::Unresolved));
	let mut len = path.to_bytes().len();
	if len == 0 || len >= resolved.len() {
		return Err(unknown());
	}
	resolved[..len].copy_from_slice(path.to_bytes());
	let mut target = [0_u8; PATH_CAPACITY];
	for hop in 0..=SYMLINK_LIMIT {
		resolved[len] = 0;
		// SAFETY: path components come from C strings or the kernel's readlink.
		let current = unsafe { CStr::from_bytes_with_nul_unchecked(&resolved[..=len]) };
		let entry = stat_name(current, false).map_err(unresolved)?;
		visit(current)?;
		match (entry, expected) {
			(Some(info), expected) if info.st_mode & libc::S_IFMT != libc::S_IFLNK => {
				verify_inode(expected.ok_or_else(unknown)?, &info)?;
				break;
			},
			(None, None) => break,
			(None, Some(_)) => return Err(unknown()),
			(Some(_), _) if hop == SYMLINK_LIMIT => return Err(unknown()),
			(Some(_), _) => {},
		}
		// SAFETY: current is NUL-terminated and target is writable.
		let count =
			unsafe { libc::readlink(current.as_ptr(), target.as_mut_ptr().cast(), target.len()) };
		if count < 0 {
			return Err(unresolved(io::Error::last_os_error()));
		}
		let count = count as usize;
		let dir_len = if target[0] == b'/' {
			0
		} else {
			resolved[..len]
				.iter()
				.rposition(|&byte| byte == b'/')
				.map_or(0, |at| at + 1)
		};
		len = dir_len + count;
		if count == 0 || len >= resolved.len() {
			return Err(unknown());
		}
		resolved[dir_len..len].copy_from_slice(&target[..count]);
	}
	// SAFETY: the final iteration left a single terminator at len.
	Ok(unsafe { CStr::from_bytes_with_nul_unchecked(&resolved[..=len]) })
}

fn check_siblings(
	stem: &[u8],
	wal: bool,
	truncating: bool,
	slots: &mut [Option<OwnedFd>],
) -> io::Result<()> {
	let mut sibling = [0_u8; PATH_CAPACITY];
	for (slot, suffix) in slots
		.iter_mut()
		.zip([b"".as_slice(), b"-shm"])
		.take(if wal { 2 } else { 1 })
	{
		let end = stem.len() + suffix.len();
		if end >= sibling.len() {
			return Err(refusal(Verdict::unknown(Unknown::Unresolved)));
		}
		sibling[..stem.len()].copy_from_slice(stem);
		sibling[stem.len()..end].copy_from_slice(suffix);
		// SAFETY: the stack buffer includes a zero terminator after the path.
		let name = unsafe { CStr::from_bytes_with_nul_unchecked(&sibling[..=end]) };
		*slot = check_sibling(name, truncating)?;
	}
	Ok(())
}

fn sidecar_stem(path: &CStr) -> Option<(&[u8], bool)> {
	let path = path.to_bytes();
	let name = path.rsplit(|&byte| byte == b'/').next().unwrap_or_default();
	let (base, wal) = sidecar_base(name)?;
	Some((&path[..path.len() - name.len() + base.len()], wal))
}

fn check_sibling(path: &CStr, truncating: bool) -> io::Result<Option<OwnedFd>> {
	let pin = match open(path, libc::O_PATH | libc::O_CLOEXEC, 0) {
		Ok(pin) => pin,
		Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
		Err(error) if truncating => return Err(unreservable(error)),
		Err(error) => return Err(refusal(Verdict::from(error))),
	};
	let info = fd_stat(pin.as_raw_fd()).map_err(unresolved)?;
	if !is_regular(&info) {
		return Ok(None);
	}
	let flags = libc::O_CLOEXEC | libc::O_NONBLOCK;
	let open = if truncating {
		open(path, flags | libc::O_WRONLY, 0).map_err(unreservable)
	} else {
		open(path, flags | libc::O_RDONLY, 0)
			.or_else(|error| {
				if error.kind() == io::ErrorKind::PermissionDenied {
					open(path, flags | libc::O_WRONLY, 0)
				} else {
					Err(error)
				}
			})
			.map_err(|error| refusal(Verdict::from(error)))
	};
	let fd = open?;
	verify_inode(&info, &fd_stat(fd.as_raw_fd()).map_err(unresolved)?)?;
	check_locks(fd.as_raw_fd()).check()?;
	Ok(truncating.then_some(fd))
}

#[cfg(test)]
mod tests {
	use std::{
		ffi::CString,
		fs::{self, File},
		os::unix::{
			ffi::OsStrExt,
			fs::{FileTypeExt, OpenOptionsExt, symlink},
		},
		path::{Path, PathBuf},
		sync::mpsc,
		time::Duration,
	};

	use super::*;

	fn c_path(path: &Path) -> CString {
		CString::new(path.as_os_str().as_bytes()).unwrap()
	}

	const WRITE_TRUNCATE: c_int = libc::O_WRONLY | libc::O_TRUNC;
	const MARKER: &[u8] = b"ordinary initial bytes";

	type Change<'a> = Option<Box<dyn FnOnce() + 'a>>;
	type Truncate<'a> = Box<dyn FnMut(c_int) -> io::Result<()> + 'a>;

	/// Runs the child's checks with procfs shown or hidden, and changes the
	/// filesystem at the chosen step.
	struct Script<'a> {
		procfs:    bool,
		walked:    Change<'a>,
		opened:    Change<'a>,
		truncate:  Truncate<'a>,
		truncated: bool,
	}

	impl Script<'_> {
		fn new(procfs: bool) -> Self {
			Self {
				procfs,
				walked: None,
				opened: None,
				truncate: Box::new(truncate_locked),
				truncated: false,
			}
		}
	}

	impl Steps for Script<'_> {
		fn procfs(&self) -> bool {
			self.procfs
		}

		fn walked(&mut self) {
			if let Some(change) = self.walked.take() {
				change();
			}
		}

		fn opened(&mut self) {
			if let Some(change) = self.opened.take() {
				change();
			}
		}

		fn truncate(&mut self, fd: c_int) -> io::Result<()> {
			self.truncated = true;
			(self.truncate)(fd)
		}
	}

	#[derive(Clone, Copy, Debug)]
	enum At {
		Walked,
		Opened,
	}

	/// Opens `path` for truncation and applies `change` at `at`. Returns the
	/// refusal errno, if any, and whether the truncate step ran. The open runs
	/// on its own thread, so a wait for a FIFO reader fails the test.
	fn truncate_with_change(
		path: &Path,
		procfs: bool,
		at: At,
		change: impl FnOnce() + Send + 'static,
	) -> (Option<c_int>, bool) {
		let requested = c_path(path);
		let (sender, receiver) = mpsc::channel();
		std::thread::spawn(move || {
			let mut script = Script::new(procfs);
			let change: Box<dyn FnOnce()> = Box::new(change);
			match at {
				At::Walked => script.walked = Some(change),
				At::Opened => script.opened = Some(change),
			}
			let result = guarded_open(&requested, WRITE_TRUNCATE, 0, &mut script);
			let _ = sender.send((result.err().map(|error| error.errno), script.truncated));
		});
		receiver
			.recv_timeout(Duration::from_secs(10))
			.unwrap_or_else(|_| {
				// Give the blocked writer a reader so the thread can end.
				let _ = fs::OpenOptions::new()
					.read(true)
					.custom_flags(libc::O_NONBLOCK)
					.open(path);
				panic!("the open of {} waited (procfs {procfs}, change {at:?})", path.display())
			})
	}

	fn make_fifo(path: &Path) {
		// SAFETY: the path is NUL-terminated.
		assert_eq!(unsafe { libc::mkfifo(c_path(path).as_ptr(), 0o600) }, 0);
	}

	fn assert_refused(path: &Path) {
		let error = guarded_open(&c_path(path), WRITE_TRUNCATE, 0, &mut Child).unwrap_err();
		assert_eq!(error.errno, libc::EBUSY);
	}

	#[test]
	fn unresolved_target_refuses_before_truncate() {
		let dir = tempfile::tempdir().unwrap();
		let target = dir.path().join("target");
		let moved = dir.path().join("moved");
		fs::write(&target, b"keep these bytes").unwrap();
		let expected = stat_name(&c_path(&target), true).unwrap();
		fs::rename(&target, &moved).unwrap();
		fs::write(&target, b"replacement inode").unwrap();
		let mut script = Script::new(true);
		let error =
			open_regular(&c_path(&target), WRITE_TRUNCATE, 0, expected, &mut script).unwrap_err();
		assert_eq!(error.errno, libc::EBUSY);
		assert!(!script.truncated);
		assert_eq!(fs::read(&moved).unwrap(), b"keep these bytes");
		assert_eq!(fs::read(&target).unwrap(), b"replacement inode");
	}

	#[test]
	fn a_fifo_swapped_in_after_the_walk_is_refused_without_waiting() {
		for procfs in [true, false] {
			let dir = tempfile::tempdir().unwrap();
			let plain = dir.path().join("plain");
			let original = dir.path().join("original");
			fs::write(&plain, MARKER).unwrap();
			let (from, to) = (plain.clone(), original.clone());
			let outcome = truncate_with_change(&plain, procfs, At::Walked, move || {
				fs::rename(&from, &to).unwrap();
				make_fifo(&from);
			});
			assert_eq!(outcome, (Some(libc::EBUSY), false), "procfs {procfs}");
			assert_eq!(fs::read(&original).unwrap(), MARKER);
			assert!(fs::symlink_metadata(&plain).unwrap().file_type().is_fifo());
		}
	}

	#[test]
	fn a_device_swapped_in_through_a_parent_directory_is_refused() {
		for procfs in [true, false] {
			let dir = tempfile::tempdir().unwrap();
			fs::create_dir(dir.path().join("regular-dir")).unwrap();
			let original = dir.path().join("regular-dir/null");
			fs::write(&original, MARKER).unwrap();
			let parent = dir.path().join("redirect-dir");
			symlink("regular-dir", &parent).unwrap();
			let staged = dir.path().join("dev-dir");
			symlink("/dev", &staged).unwrap();
			let requested = parent.join("null");
			let swap_to: PathBuf = parent;
			let outcome = truncate_with_change(&requested, procfs, At::Walked, move || {
				fs::rename(&staged, &swap_to).unwrap();
			});
			assert!(
				fs::metadata(&requested)
					.unwrap()
					.file_type()
					.is_char_device()
			);
			assert_eq!(outcome, (Some(libc::EBUSY), false), "procfs {procfs}");
			assert_eq!(fs::read(&original).unwrap(), MARKER);
		}
	}

	#[test]
	fn a_symlink_retargeted_after_the_walk_is_refused_and_its_old_target_kept() {
		for at in [At::Walked, At::Opened] {
			for procfs in [true, false] {
				let dir = tempfile::tempdir().unwrap();
				let ordinary = dir.path().join("ordinary");
				let other = dir.path().join("other");
				let alias = dir.path().join("alias");
				let staged = dir.path().join("staged");
				fs::write(&ordinary, MARKER).unwrap();
				fs::write(&other, b"other bytes").unwrap();
				symlink("ordinary", &alias).unwrap();
				symlink("other", &staged).unwrap();
				let swap_to = alias.clone();
				let outcome = truncate_with_change(&alias, procfs, at, move || {
					fs::rename(&staged, &swap_to).unwrap();
				});
				assert_eq!(outcome, (Some(libc::EBUSY), false), "procfs {procfs}, change {at:?}");
				assert_eq!(fs::read(&ordinary).unwrap(), MARKER);
				assert_eq!(fs::read(&other).unwrap(), b"other bytes");
			}
		}
	}

	#[test]
	fn a_checked_regular_descriptor_keeps_the_requested_flags() {
		for procfs in [true, false] {
			let dir = tempfile::tempdir().unwrap();
			let path = dir.path().join("plain");
			fs::write(&path, MARKER).unwrap();
			let flags = libc::O_WRONLY | libc::O_APPEND;
			let fd = guarded_open(&c_path(&path), flags, 0, &mut Script::new(procfs)).unwrap();
			// SAFETY: F_GETFL reads the flags of the owned descriptor.
			let status = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFL) };
			let checked = libc::O_ACCMODE | libc::O_APPEND | libc::O_NONBLOCK;
			assert_eq!(status & checked, flags, "procfs {procfs}");
			assert_eq!(fs::read(&path).unwrap(), MARKER);
		}
	}

	#[test]
	fn symlink_alias_to_wal_checks_database_siblings() {
		let dir = tempfile::tempdir().unwrap();
		let database = File::create(dir.path().join("store")).unwrap();
		let wal = dir.path().join("store-wal");
		let alias = dir.path().join("alias");
		fs::write(&wal, b"original WAL").unwrap();
		symlink("store-wal", &alias).unwrap();
		set_lock(database.as_raw_fd(), libc::F_WRLCK, libc::F_OFD_SETLK).unwrap();
		assert_refused(&alias);
		assert_eq!(fs::read(&wal).unwrap(), b"original WAL");
	}

	#[test]
	fn relative_chain_checks_an_intermediate_sidecar_name() {
		let dir = tempfile::tempdir().unwrap();
		let database = File::create(dir.path().join("store")).unwrap();
		let target = dir.path().join("final");
		let alias = dir.path().join("alias");
		fs::create_dir(dir.path().join("sub")).unwrap();
		fs::write(&target, b"original WAL").unwrap();
		symlink("sub/../store-wal", &alias).unwrap();
		symlink("final", dir.path().join("store-wal")).unwrap();
		set_lock(database.as_raw_fd(), libc::F_WRLCK, libc::F_OFD_SETLK).unwrap();
		assert_refused(&alias);
		assert_eq!(fs::read(&target).unwrap(), b"original WAL");
		drop(database);
		let opened = guarded_open(&c_path(&alias), WRITE_TRUNCATE, 0, &mut Child).unwrap();
		assert_eq!(fd_stat(opened.as_raw_fd()).unwrap().st_size, 0);
	}

	#[test]
	fn alias_to_an_ordinary_file_truncates() {
		let dir = tempfile::tempdir().unwrap();
		let target = dir.path().join("ordinary");
		let alias = dir.path().join("alias");
		fs::write(&target, b"ordinary data").unwrap();
		symlink("ordinary", &alias).unwrap();
		guarded_open(&c_path(&alias), WRITE_TRUNCATE, 0, &mut Child).unwrap();
		assert_eq!(fs::read(&target).unwrap(), b"");
	}

	#[test]
	fn hard_link_to_wal_refuses_but_empty_links_truncate() {
		let dir = tempfile::tempdir().unwrap();
		let wal = dir.path().join("store-wal");
		let alias = dir.path().join("alias");
		let mut bytes = [0; 32];
		bytes[..8].copy_from_slice(&[0x37, 0x7f, 0x06, 0x82, 0x00, 0x2d, 0xe2, 0x18]);
		fs::write(&wal, bytes).unwrap();
		fs::hard_link(&wal, &alias).unwrap();
		assert_refused(&alias);
		assert_eq!(fs::read(&wal).unwrap(), bytes);
		fs::write(&wal, []).unwrap();
		let opened = guarded_open(&c_path(&alias), WRITE_TRUNCATE, 0, &mut Child).unwrap();
		assert_eq!(fd_stat(opened.as_raw_fd()).unwrap().st_size, 0);
	}

	#[test]
	fn wal_truncation_keeps_both_sibling_locks_until_the_truncate() {
		let dir = tempfile::tempdir().unwrap();
		let database = File::create(dir.path().join("store")).unwrap();
		let shm = File::create(dir.path().join("store-shm")).unwrap();
		let path = dir.path().join("store-wal");
		std::fs::write(&path, b"previous WAL data").unwrap();
		let siblings = [database.as_raw_fd(), shm.as_raw_fd()];
		let assert_locked = |locked| {
			for sibling in siblings {
				assert_eq!(is_locked(sibling, libc::F_OFD_GETLK).unwrap(), locked);
			}
		};
		assert_locked(false);
		let mut script = Script::new(true);
		script.truncate = Box::new(|fd| {
			assert_locked(true);
			truncate_locked(fd)
		});
		let wal = guarded_open(&c_path(&path), WRITE_TRUNCATE, 0, &mut script).unwrap();
		assert_eq!(fd_stat(wal.as_raw_fd()).unwrap().st_size, 0);
		assert_locked(false);
	}
}
