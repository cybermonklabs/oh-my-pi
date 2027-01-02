//! Moves Bun's SQLite record locks onto open-file-description locks (Linux).
//!
//! A POSIX record lock belongs to the process, so closing *any* descriptor of
//! the file releases it — including closes the addon cannot see: Bun's own file
//! APIs close with raw syscalls, and extension or eval code runs through them.
//! An open-file-description (OFD) lock belongs to one open file description and
//! survives every other close. OFD and POSIX locks conflict with each other, so
//! omp processes on either kind still exclude one another.
//!
//! SQLite's unix VFS calls `open`, `fcntl`, and `close` through `aSyscall`,
//! the table `xSetSystemCall` overrides. Bun links SQLite statically and
//! exports no `sqlite3_*` symbol, so [`install`] finds the table in Bun's
//! writable segments by its fixed name sequence and points those entries
//! here. It uses the dynamic linker's program headers for the main program
//! first, so it does not depend on a path spelling that can differ inside
//! `PRoot`. The fallback uses `/proc/self/maps` and executable identity.
//!
//! - Managed lock requests are applied, as the matching `F_OFD_*` command, to
//!   one private descriptor of the same inode (`/proc/self/fd` reopened). One
//!   open file description per inode keeps POSIX's per-process semantics inside
//!   omp: locks taken through one connection's descriptor and released through
//!   another's are the same locks, and the process never conflicts with itself.
//! - SQLite's closes are counted per inode; the private descriptor closes with
//!   the last descriptor SQLite took a lock through, releasing what that close
//!   would have released under POSIX (the WAL-index `DMS` lock, notably).
//! - Descriptors open before [`install`] retain POSIX locking. The one-time
//!   `/proc/self/fdinfo` snapshot also preserves inodes with existing POSIX
//!   locks until a SQLite close releases them. An unreadable `fdinfo` keeps
//!   that inode on POSIX locks; an unreadable descriptor table prevents OFD
//!   locking entirely. `/proc/locks` is not used: reading it blocks lock,
//!   unlock and close operations on the machine behind a global kernel lock.
//! - Strict mode refuses to take POSIX locks on fresh SQLite descriptors. It
//!   cannot put an OFD lock on an inode still using this process's POSIX locks:
//!   the two would conflict.
//!
//! Install while no SQLite operation is in flight: a lock already on its way
//! through the old table could otherwise land after the snapshot.

use std::{
	collections::{HashMap, HashSet, hash_map::Entry},
	ffi::{CStr, c_char, c_int, c_void},
	io::ErrorKind,
	mem::MaybeUninit,
	os::unix::{ffi::OsStrExt, fs::MetadataExt},
	path::Path,
	sync::{
		LazyLock,
		atomic::{AtomicBool, AtomicPtr, Ordering},
	},
};

use parking_lot::Mutex;

/// The leading names of SQLite's `aSyscall` table, in its fixed order.
const TABLE_NAMES: [&[u8]; 8] =
	[b"open", b"close", b"access", b"getcwd", b"stat", b"fstat", b"ftruncate", b"fcntl"];
const OPEN_INDEX: usize = 0;
const CLOSE_INDEX: usize = 1;
const FCNTL_INDEX: usize = 7;

/// `struct unix_syscall { const char *zName; sqlite3_syscall_ptr pCurrent,
/// pDefault; }`.
#[repr(C)]
struct SyscallEntry {
	name:    *const c_char,
	current: AtomicPtr<c_void>,
	default: AtomicPtr<c_void>,
}

type OpenFn = unsafe extern "C" fn(*const c_char, c_int, c_int) -> c_int;
type FcntlFn = unsafe extern "C" fn(c_int, c_int, ...) -> c_int;
type CloseFn = unsafe extern "C" fn(c_int) -> c_int;

static REAL_OPEN: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static REAL_FCNTL: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static REAL_CLOSE: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static REQUIRE_OFD: AtomicBool = AtomicBool::new(false);
static STRICT_READY: AtomicBool = AtomicBool::new(false);
static HAD_COMPAT_POSIX: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct Inode {
	pub(super) dev: u64,
	pub(super) ino: u64,
}

struct Locks {
	/// The private descriptor the inode's locks live on; `-1` for an inode
	/// left on POSIX locks.
	lock_fd: c_int,
	/// SQLite's descriptors of the inode that have issued lock requests.
	users:   Vec<c_int>,
	/// Closes of the inode's last users on POSIX locks that have not returned;
	/// the entry stays while one runs.
	closing: usize,
}

static INODES: LazyLock<Mutex<HashMap<Inode, Locks>>> =
	LazyLock::new(|| Mutex::new(HashMap::new()));

/// Which inodes keep POSIX locks.
enum PosixHeld {
	/// [`install`] could not read this process's descriptors, so any inode may
	/// hold POSIX locks: every one keeps them, as without the shim.
	All,
	/// The inodes this process held POSIX locks on when [`install`] ran. Each
	/// keeps them until SQLite closes a descriptor of it, which releases them.
	Inodes(HashSet<Inode>),
}

impl PosixHeld {
	fn contains(&self, inode: &Inode) -> bool {
		match self {
			Self::All => true,
			Self::Inodes(inodes) => inodes.contains(inode),
		}
	}

	/// Whether a close can give an inode back to OFD locks.
	fn releasable(&self) -> bool {
		matches!(self, Self::Inodes(inodes) if !inodes.is_empty())
	}

	fn release(&mut self, inode: &Inode) {
		if let Self::Inodes(inodes) = self {
			inodes.remove(inode);
		}
	}
}

static POSIX_HELD: LazyLock<Mutex<PosixHeld>> =
	LazyLock::new(|| Mutex::new(PosixHeld::Inodes(HashSet::new())));

// fdinfo only shows current locks. A pre-existing SQLite descriptor might
// still take POSIX locks later, even if no lock is active at install.
static PRE_INSTALL: Mutex<Option<HashMap<c_int, Inode>>> = Mutex::new(None);

fn existing_descriptors() -> std::io::Result<HashMap<c_int, Inode>> {
	let mut descriptors = HashMap::new();
	for fd in super::linux::local_fds()? {
		let fd = fd?;
		match fd_stat(fd) {
			Ok(stat) if stat.st_mode & libc::S_IFMT == libc::S_IFREG => {
				// SQLite needs a readable descriptor even for a connection that
				// writes. Write-only logs and O_PATH handles cannot be legacy
				// connections. SAFETY: F_GETFL reads flags without accessing or
				// closing the descriptor.
				let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
				if flags < 0 {
					let error = std::io::Error::last_os_error();
					if error.raw_os_error() == Some(libc::EBADF) {
						continue;
					}
					return Err(error);
				}
				if flags & libc::O_PATH == 0 && flags & libc::O_ACCMODE != libc::O_WRONLY {
					descriptors.insert(fd, Inode { dev: stat.st_dev, ino: stat.st_ino });
				}
			},
			Ok(_) => {},
			Err(error) if error.raw_os_error() == Some(libc::EBADF) => {},
			Err(error) => return Err(error),
		}
	}
	Ok(descriptors)
}

fn has_pre_install_descriptor(open: &HashMap<c_int, Inode>, inode: Inode) -> bool {
	open.iter().any(|(&fd, &before)| {
		before == inode
			&& match fd_stat(fd) {
				Ok(stat) => stat.st_dev == inode.dev && stat.st_ino == inode.ino,
				Err(error) => error.raw_os_error() != Some(libc::EBADF),
			}
	})
}

pub(super) fn has_managed_locks(inode: Inode) -> bool {
	if !INODES
		.lock()
		.get(&inode)
		.is_some_and(|locks| locks.lock_fd >= 0 && inode_of(locks.lock_fd) == Some(inode))
	{
		return false;
	}
	// An unrelated descriptor opened after the shim does not make an
	// OFD-managed inode unsafe. A still-open pre-install descriptor does.
	PRE_INSTALL
		.lock()
		.as_ref()
		.is_some_and(|open| !has_pre_install_descriptor(open, inode))
}

pub(super) fn may_hold_legacy_locks(inode: Inode) -> bool {
	if !STRICT_READY.load(Ordering::Acquire) {
		return true;
	}
	// Compatibility mode may already have taken POSIX locks before strict
	// mode was required. That inode stays on the child-probe path.
	if INODES
		.lock()
		.get(&inode)
		.is_some_and(|locks| locks.lock_fd < 0)
		|| POSIX_HELD.lock().contains(&inode)
	{
		return true;
	}
	PRE_INSTALL
		.lock()
		.as_ref()
		.is_none_or(|open| has_pre_install_descriptor(open, inode))
}

pub(super) fn may_have_legacy_locks() -> bool {
	!STRICT_READY.load(Ordering::Acquire)
		|| HAD_COMPAT_POSIX.load(Ordering::Acquire)
		|| POSIX_HELD.lock().releasable()
		|| PRE_INSTALL.lock().as_ref().is_none_or(|open| {
			open
				.iter()
				.any(|(&fd, &inode)| is_legacy_sqlite_descriptor(fd, inode))
		})
}

fn is_legacy_sqlite_descriptor(fd: c_int, inode: Inode) -> bool {
	let stat = match fd_stat(fd) {
		Ok(stat) => stat,
		Err(error) => return error.raw_os_error() != Some(libc::EBADF),
	};
	if stat.st_dev != inode.dev || stat.st_ino != inode.ino {
		return false;
	}
	// A connection can take its first lock before it writes a header.
	if stat.st_size == 0 {
		return true;
	}
	match super::linux::header_kind(fd, None) {
		Ok(kind) => kind.is_some(),
		Err(error) => error.raw_os_error() != Some(libc::EBADF),
	}
}

/// A readable loaded segment of the executable.
struct Segment {
	start:    usize,
	end:      usize,
	/// Writable after relocation: a `PF_W` segment minus its RELRO range.
	writable: bool,
}

/// The main program's readable `PT_LOAD` segments, as the dynamic linker
/// mapped them. `dl_iterate_phdr` reports the main program first.
fn executable_segments() -> Vec<Segment> {
	unsafe extern "C" fn main_program(
		info: *mut libc::dl_phdr_info,
		_size: libc::size_t,
		data: *mut c_void,
	) -> c_int {
		// SAFETY: `data` is the `Vec` passed below; `info` is valid for the call.
		let (segments, info) = unsafe { (&mut *data.cast::<Vec<Segment>>(), &*info) };
		// SAFETY: the loader's program headers for this object.
		let headers =
			unsafe { std::slice::from_raw_parts(info.dlpi_phdr, usize::from(info.dlpi_phnum)) };
		let bias = info.dlpi_addr as usize;
		#[cfg(target_pointer_width = "64")]
		type Phdr = libc::Elf64_Phdr;
		#[cfg(target_pointer_width = "32")]
		type Phdr = libc::Elf32_Phdr;
		let range = |h: &Phdr| {
			let start = bias + h.p_vaddr as usize;
			(start, start + h.p_memsz as usize)
		};
		let relro = headers
			.iter()
			.find(|h| h.p_type == libc::PT_GNU_RELRO)
			.map(range);
		for header in headers {
			if header.p_type != libc::PT_LOAD || header.p_flags & libc::PF_R == 0 {
				continue;
			}
			let (start, end) = range(header);
			match relro.filter(|_| header.p_flags & libc::PF_W != 0) {
				// RELRO is remapped read-only after relocation.
				Some((relro_start, relro_end)) if start <= relro_start && relro_start < end => {
					if start < relro_start {
						segments.push(Segment { start, end: relro_start, writable: true });
					}
					segments.push(Segment {
						start:    relro_start,
						end:      relro_end.min(end),
						writable: false,
					});
					if relro_end < end {
						segments.push(Segment { start: relro_end, end, writable: true });
					}
				},
				_ => segments.push(Segment { start, end, writable: header.p_flags & libc::PF_W != 0 }),
			}
		}
		1
	}
	let mut segments = Vec::new();
	// SAFETY: the callback only touches `segments` and the loader's headers.
	unsafe { libc::dl_iterate_phdr(Some(main_program), (&raw mut segments).cast()) };
	segments
}

fn executable_mappings() -> Option<Vec<Segment>> {
	let identity = std::fs::metadata("/proc/self/exe")
		.ok()
		.map(|meta| (libc::major(meta.dev()), libc::minor(meta.dev()), meta.ino()));
	let executable = std::fs::read_link("/proc/self/exe").ok();
	let maps = std::fs::read("/proc/self/maps").ok()?;
	let mut by_identity = Vec::new();
	let mut by_path = Vec::new();
	for line in maps.split(|&byte| byte == b'\n') {
		let Some((mapping, identity_match)) = executable_mapping(
			line,
			identity,
			executable
				.as_deref()
				.map(|path| path.as_os_str().as_bytes()),
		) else {
			continue;
		};
		if identity_match {
			by_identity.push(mapping);
		} else {
			by_path.push(mapping);
		}
	}
	// An older overlayfs exports the backing inode in maps and the overlay
	// inode from stat. Only use the complete pathname if no identity matches.
	Some(if by_identity.is_empty() {
		by_path
	} else {
		by_identity
	})
}

fn executable_mapping(
	line: &[u8],
	identity: Option<(u32, u32, u64)>,
	executable: Option<&[u8]>,
) -> Option<(Segment, bool)> {
	let mut fields = line
		.split(|byte| byte.is_ascii_whitespace())
		.filter(|field| !field.is_empty());
	let (range, perms) = (fields.next()?, fields.next()?);
	if perms.first() != Some(&b'r') {
		return None;
	}
	let device = std::str::from_utf8(fields.nth(1)?).ok()?;
	let (major, minor) = device.split_once(':')?;
	let inode = fields.next()?;
	let matched = identity
		== Some((
			u32::from_str_radix(major, 16).ok()?,
			u32::from_str_radix(minor, 16).ok()?,
			std::str::from_utf8(inode).ok()?.parse().ok()?,
		));
	if !matched {
		// Do not split the path itself: executable names can contain spaces.
		let end = inode.as_ptr().addr() - line.as_ptr().addr() + inode.len();
		let path = line[end..].trim_ascii_start();
		if path != executable? {
			return None;
		}
	}
	let (start, end) = std::str::from_utf8(range).ok()?.split_once('-')?;
	Some((
		Segment {
			start:    usize::from_str_radix(start, 16).ok()?,
			end:      usize::from_str_radix(end, 16).ok()?,
			writable: perms.get(1) == Some(&b'w'),
		},
		matched,
	))
}

/// The NUL-terminated string at `address`, when it lies inside a readable
/// segment of the executable.
fn name_at(address: usize, exe: &[Segment]) -> Option<&'static [u8]> {
	let segment = exe.iter().find(|s| s.start <= address && address < s.end)?;
	let available = segment.end - address;
	// SAFETY: `address..segment.end` is mapped readable for the process
	// lifetime.
	let bytes = unsafe { std::slice::from_raw_parts(address as *const u8, available.min(32)) };
	Some(CStr::from_bytes_until_nul(bytes).ok()?.to_bytes())
}

/// SQLite's `aSyscall` table inside the executable (Bun), found by its names.
fn find_table() -> Option<&'static [SyscallEntry]> {
	find_table_in(&executable_segments()).or_else(|| find_table_in(&executable_mappings()?))
}

fn find_table_in(exe: &[Segment]) -> Option<&'static [SyscallEntry]> {
	const STRIDE: usize = size_of::<SyscallEntry>();
	for segment in exe.iter().filter(|s| s.writable) {
		let mut at = segment.start.next_multiple_of(align_of::<usize>());
		while at + STRIDE * TABLE_NAMES.len() <= segment.end {
			// SAFETY: `at` is pointer-aligned inside a readable segment.
			let first = unsafe { *(at as *const usize) };
			if name_at(first, exe) == Some(TABLE_NAMES[0])
				&& TABLE_NAMES.iter().enumerate().all(|(index, name)| {
					// SAFETY: every entry checked lies inside the segment (loop
					// bound).
					let pointer = unsafe { *((at + index * STRIDE) as *const usize) };
					name_at(pointer, exe) == Some(name)
				}) {
				// SAFETY: the names match SQLite's table layout; entries stay
				// mapped.
				return Some(unsafe {
					std::slice::from_raw_parts(at as *const SyscallEntry, TABLE_NAMES.len())
				});
			}
			at += size_of::<usize>();
		}
	}
	None
}

fn real_fcntl(fd: c_int, cmd: c_int, arg: usize) -> c_int {
	// SAFETY: set from SQLite's table before any call can reach here.
	let real: FcntlFn = unsafe { std::mem::transmute(REAL_FCNTL.load(Ordering::Acquire)) };
	// SAFETY: forwards the caller's arguments unchanged.
	unsafe { real(fd, cmd, arg) }
}

fn real_close(fd: c_int) -> c_int {
	// SAFETY: set from SQLite's table before any call can reach here.
	let real: CloseFn = unsafe { std::mem::transmute(REAL_CLOSE.load(Ordering::Acquire)) };
	// SAFETY: closing a descriptor number has no memory-safety requirement.
	unsafe { real(fd) }
}

pub(super) fn inode_of(fd: c_int) -> Option<Inode> {
	let stat = fd_stat(fd).ok()?;
	Some(Inode { dev: stat.st_dev, ino: stat.st_ino })
}

pub(super) fn fd_stat(fd: c_int) -> std::io::Result<libc::stat> {
	let mut stat = MaybeUninit::<libc::stat>::uninit();
	// SAFETY: `stat` is valid for writes of one `struct stat`.
	if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: a successful `fstat` filled `stat`.
	Ok(unsafe { stat.assume_init() })
}

/// The inodes this process holds POSIX locks on, read from `proc_self`
/// (`/proc/self`). A descriptor's `fdinfo` entry lists the locks the process
/// took through its open file description, and every POSIX lock was taken
/// through a descriptor that is still open, since closing one releases them
/// all. A descriptor whose `fdinfo` cannot be read (`EMFILE`, a policy on
/// `/proc`) keeps its inode on POSIX locks; a descriptor table that cannot be
/// read keeps every inode on them.
fn posix_locked_inodes(proc_self: &Path) -> PosixHeld {
	let Ok(fds) = std::fs::read_dir(proc_self.join("fd")) else {
		return PosixHeld::All;
	};
	let mut held = HashSet::new();
	for entry in fds {
		let Ok(entry) = entry else {
			return PosixHeld::All;
		};
		let Some(fd) = entry
			.file_name()
			.to_str()
			.and_then(|name| name.parse::<c_int>().ok())
		else {
			continue;
		};
		let info = match std::fs::read_to_string(proc_self.join("fdinfo").join(fd.to_string())) {
			Ok(info) => Some(info),
			// The descriptor closed, which released its POSIX locks.
			Err(error) if error.kind() == ErrorKind::NotFound => continue,
			Err(_) => None,
		};
		// `lock:\t1: POSIX  ADVISORY  WRITE <pid> <dev>:<ino> <start> <end>`
		let posix = |info: &str| {
			info.lines().any(|line| {
				line.starts_with("lock:") && line.split_whitespace().nth(2) == Some("POSIX")
			})
		};
		if info.as_deref().is_some_and(|info| !posix(info)) {
			continue;
		}
		let Some(inode) = inode_of(fd) else {
			// A descriptor that closed since released its POSIX locks.
			if std::io::Error::last_os_error().raw_os_error() == Some(libc::EBADF) {
				continue;
			}
			return PosixHeld::All;
		};
		// A descriptor number closed and reused since its fdinfo was read
		// names another file. An older kernel prints no `ino:` line.
		let ino = info
			.as_deref()
			.and_then(|info| info.lines().find_map(|line| line.strip_prefix("ino:")));
		if ino.is_none_or(|ino| ino.trim().parse() == Ok(inode.ino)) {
			held.insert(inode);
		}
	}
	PosixHeld::Inodes(held)
}

/// A private descriptor of `fd`'s inode: its own open file description.
fn reopen(fd: c_int) -> c_int {
	let path = std::ffi::CString::new(format!("/proc/self/fd/{fd}")).expect("no NUL");
	for mode in [libc::O_RDWR, libc::O_RDONLY] {
		// SAFETY: `path` is NUL-terminated.
		let reopened = unsafe { libc::open(path.as_ptr(), mode | libc::O_CLOEXEC) };
		if reopened >= 0 {
			return reopened;
		}
	}
	-1
}

fn unavailable_lock() -> c_int {
	// SAFETY: the pointer refers to the calling thread's errno.
	unsafe { *libc::__errno_location() = libc::EOPNOTSUPP };
	-1
}

/// A new SQLite open cannot inherit a snapshot entry for a recycled fd, even
/// when it is reopening the exact same inode after a close outside SQLite.
extern "C" fn ofd_open(path: *const c_char, flags: c_int, mode: c_int) -> c_int {
	// SAFETY: SQLite's table uses a fixed three-argument open wrapper.
	let real: OpenFn = unsafe { std::mem::transmute(REAL_OPEN.load(Ordering::Acquire)) };
	// SAFETY: forwards SQLite's original arguments unchanged.
	let fd = unsafe { real(path, flags, mode) };
	if fd >= 0
		&& let Some(open) = PRE_INSTALL.lock().as_mut()
	{
		open.remove(&fd);
	}
	fd
}

/// SQLite's `fcntl`, with record-lock requests moved onto the inode's private
/// open file description.
extern "C" fn ofd_fcntl(fd: c_int, cmd: c_int, arg: usize) -> c_int {
	let ofd_cmd = match cmd {
		libc::F_GETLK => libc::F_OFD_GETLK,
		libc::F_SETLK => libc::F_OFD_SETLK,
		libc::F_SETLKW => libc::F_OFD_SETLKW,
		_ => return real_fcntl(fd, cmd, arg),
	};
	let strict = REQUIRE_OFD.load(Ordering::Relaxed);
	let Some(inode) = inode_of(fd) else {
		if strict {
			return unavailable_lock();
		}
		return real_fcntl(fd, cmd, arg);
	};
	// Keep pre-install descriptors on POSIX even for unlock requests, and
	// track their close in the same inode entry as other POSIX users.
	let lock_fd = {
		let mut inodes = INODES.lock();
		let pre_install = PRE_INSTALL.lock();
		let legacy_fd = pre_install
			.as_ref()
			.is_some_and(|open| open.get(&fd) == Some(&inode));
		let locks = match inodes.entry(inode) {
			Entry::Occupied(entry) if strict && !legacy_fd && entry.get().lock_fd < 0 => {
				return unavailable_lock();
			},
			Entry::Occupied(entry) => entry.into_mut(),
			Entry::Vacant(entry) => {
				let legacy = legacy_fd
					|| POSIX_HELD.lock().contains(&inode)
					|| pre_install
						.as_ref()
						.is_some_and(|open| has_pre_install_descriptor(open, inode));
				let lock_fd = if legacy { -1 } else { reopen(fd) };
				if strict && !legacy_fd && lock_fd < 0 {
					// Do not cache a failed strict attempt. The legacy
					// descriptors may close before SQLite tries again.
					return unavailable_lock();
				}
				entry.insert(Locks { lock_fd, users: Vec::new(), closing: 0 })
			},
		};
		if locks.lock_fd < 0 && !legacy_fd {
			HAD_COMPAT_POSIX.store(true, Ordering::Release);
		}
		if !locks.users.contains(&fd) {
			locks.users.push(fd);
		}
		locks.lock_fd
	};
	if lock_fd < 0 {
		return real_fcntl(fd, cmd, arg);
	}
	let request = arg as *mut libc::flock;
	// SAFETY: SQLite passes a valid `struct flock` for lock commands.
	let mut probe = unsafe { request.read() };
	// OFD requests require `l_pid == 0`; SQLite leaves it unset.
	probe.l_pid = 0;
	let result = real_fcntl(lock_fd, ofd_cmd, std::ptr::from_mut(&mut probe) as usize);
	if result == 0 && cmd == libc::F_GETLK {
		// SAFETY: as above; `F_GETLK` reports back through the caller's struct.
		unsafe { request.write(probe) };
	}
	result
}

/// SQLite's `close`: the inode's private descriptor closes with the last
/// descriptor SQLite locked through, releasing its locks as POSIX would.
extern "C" fn ofd_close(fd: c_int) -> c_int {
	let (released, posix_inode, posix_entry) = {
		let mut inodes = INODES.lock();
		// Read while `fd` still names the inode. This close releases the
		// process's POSIX locks on it, so the set gives it up after the close.
		let posix_inode = if POSIX_HELD.lock().releasable() {
			inode_of(fd)
		} else {
			None
		};
		let mut released = None;
		let mut posix_entry = None;
		inodes.retain(|inode, locks| {
			let Some(position) = locks.users.iter().position(|&user| user == fd) else {
				return true;
			};
			locks.users.swap_remove(position);
			if !locks.users.is_empty() {
				return true;
			}
			if locks.lock_fd < 0 {
				// An inode on POSIX locks keeps its entry until the close
				// returns, for the same reason as the set below.
				locks.closing += 1;
				posix_entry = Some(*inode);
				return true;
			}
			released = Some(locks.lock_fd);
			false
		});
		(released, posix_inode, posix_entry)
	};
	let result = real_close(fd);
	// Until the close, the descriptor can account for POSIX locks that
	// fdinfo missed. ofd_open clears any reused SQLite fd itself.
	if let Some(open) = PRE_INSTALL.lock().as_mut() {
		open.remove(&fd);
	}
	if let Some(inode) = posix_entry {
		// A first lock during the close joined the entry, or another close of
		// the inode is still running: either keeps it.
		let mut inodes = INODES.lock();
		if let Some(locks) = inodes.get_mut(&inode) {
			// No entry with closes in flight is removed, so this is the entry
			// the close counted on; a panic here would abort the process.
			locks.closing = locks.closing.saturating_sub(1);
			if locks.users.is_empty() && locks.closing == 0 {
				inodes.remove(&inode);
			}
		}
	}
	if let Some(inode) = posix_inode {
		// Only now are the locks gone: a first lock on the inode before this
		// stays on POSIX locks instead of conflicting with them.
		POSIX_HELD.lock().release(&inode);
	}
	if let Some(lock_fd) = released.filter(|&lock_fd| lock_fd >= 0) {
		real_close(lock_fd);
	}
	result
}

/// Points SQLite's `open`, `fcntl`, and `close` at the OFD shims. Returns
/// false if the syscall table or current descriptor table cannot be read.
/// Idempotent.
pub fn install() -> bool {
	static INSTALLED: LazyLock<bool> = LazyLock::new(|| {
		let Some(table) = find_table() else {
			return false;
		};
		let (open, close, fcntl) = (&table[OPEN_INDEX], &table[CLOSE_INDEX], &table[FCNTL_INDEX]);
		REAL_OPEN.store(open.current.load(Ordering::Acquire), Ordering::Release);
		REAL_CLOSE.store(close.current.load(Ordering::Acquire), Ordering::Release);
		REAL_FCNTL.store(fcntl.current.load(Ordering::Acquire), Ordering::Release);
		if REAL_OPEN.load(Ordering::Acquire).is_null()
			|| REAL_CLOSE.load(Ordering::Acquire).is_null()
			|| REAL_FCNTL.load(Ordering::Acquire).is_null()
		{
			return false;
		}
		// `xSetSystemCall` keeps the original in `pDefault` on first override.
		for entry in [open, close, fcntl] {
			let _ = entry.default.compare_exchange(
				std::ptr::null_mut(),
				entry.current.load(Ordering::Acquire),
				Ordering::AcqRel,
				Ordering::Acquire,
			);
		}
		let descriptors = existing_descriptors().ok();
		let descriptors_readable = descriptors.is_some();
		*PRE_INSTALL.lock() = descriptors;
		// Block newly routed lock calls until the post-swap snapshot is ready.
		let mut held = POSIX_HELD.lock();
		open
			.current
			.store(ofd_open as *mut c_void, Ordering::Release);
		fcntl
			.current
			.store(ofd_fcntl as *mut c_void, Ordering::Release);
		close
			.current
			.store(ofd_close as *mut c_void, Ordering::Release);
		*held = posix_locked_inodes(Path::new("/proc/self"));
		descriptors_readable && !matches!(*held, PosixHeld::All)
	});
	*INSTALLED
}

pub fn require() -> bool {
	REQUIRE_OFD.store(true, Ordering::Relaxed);
	let installed = install();
	if installed {
		STRICT_READY.store(true, Ordering::Release);
	}
	installed
}

#[cfg(test)]
mod tests {
	use std::{
		fs::File,
		io::Read,
		os::fd::{AsRawFd, IntoRawFd},
		path::PathBuf,
		sync::atomic::{AtomicBool, AtomicI32},
	};

	use super::*;

	/// Shaped like SQLite's `aSyscall`; the test binary links no SQLite, so
	/// this is the only table the scan can find. Unlike Bun (non-PIE, no
	/// RELRO), the test binary is a PIE with a RELRO prefix: a wrong load bias
	/// or RELRO split makes the shim silently not install.
	struct Table([SyscallEntry; TABLE_NAMES.len()]);
	// SAFETY: the name pointers are `'static` literals; the rest is atomic.
	unsafe impl Sync for Table {}

	const fn entry(name: &'static CStr) -> SyscallEntry {
		SyscallEntry {
			name:    name.as_ptr(),
			current: AtomicPtr::new(std::ptr::null_mut()),
			default: AtomicPtr::new(std::ptr::null_mut()),
		}
	}

	static TABLE: Table = Table([
		entry(c"open"),
		entry(c"close"),
		entry(c"access"),
		entry(c"getcwd"),
		entry(c"stat"),
		entry(c"fstat"),
		entry(c"ftruncate"),
		entry(c"fcntl"),
	]);

	#[test]
	fn finds_syscall_table_in_main_executable_segments() {
		let found = find_table_in(&executable_segments())
			.expect("table in a writable segment of the executable");
		assert_eq!(found.as_ptr(), TABLE.0.as_ptr());
	}

	#[test]
	fn legacy_descriptor_inventory_keeps_the_reader_and_ignores_the_write_only_log() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("log");
		let log = File::create(&path).unwrap();
		let reader = File::open(&path).unwrap();

		let descriptors = existing_descriptors().unwrap();

		assert!(descriptors.contains_key(&reader.as_raw_fd()));
		assert!(!descriptors.contains_key(&log.as_raw_fd()));
	}

	#[test]
	fn a_pre_install_plain_reader_does_not_disable_repository_comparison() {
		let _serial = SERIAL.lock();
		let dir = tempfile::tempdir().unwrap();
		let input_path = dir.path().join("input");
		let sqlite_path = dir.path().join("store.db");
		std::fs::write(&input_path, b"an ordinary prompt on stdin\n").unwrap();
		std::fs::write(&sqlite_path, b"SQLite format 3\0").unwrap();
		let input = File::open(input_path).unwrap();
		let sqlite = read_write(&sqlite_path);
		assert_eq!(posix_lock(&sqlite), 0);
		let old_strict = STRICT_READY.swap(true, Ordering::AcqRel);
		let old_compat = HAD_COMPAT_POSIX.swap(false, Ordering::AcqRel);
		let old_posix = std::mem::replace(&mut *POSIX_HELD.lock(), PosixHeld::Inodes(HashSet::new()));
		let old_descriptors = PRE_INSTALL
			.lock()
			.replace(HashMap::from([(input.as_raw_fd(), inode_of(input.as_raw_fd()).unwrap())]));
		let plain = may_have_legacy_locks();
		PRE_INSTALL
			.lock()
			.as_mut()
			.unwrap()
			.insert(sqlite.as_raw_fd(), inode_of(sqlite.as_raw_fd()).unwrap());
		let database = may_have_legacy_locks();
		*PRE_INSTALL.lock() = old_descriptors;
		*POSIX_HELD.lock() = old_posix;
		HAD_COMPAT_POSIX.store(old_compat, Ordering::Release);
		STRICT_READY.store(old_strict, Ordering::Release);

		assert!(!plain, "an ordinary prompt must allow the Git checkout comparison");
		assert!(database, "an open legacy database must keep the Git comparison off");
	}

	/// SQLite's syscalls, as they are before [`install`] replaces them.
	fn use_libc_syscalls() {
		REAL_FCNTL.store(libc::fcntl as *mut c_void, Ordering::Release);
		REAL_CLOSE.store(libc::close as *mut c_void, Ordering::Release);
	}

	fn temp_files(test: &str, count: usize) -> (PathBuf, Vec<File>) {
		let dir = std::env::temp_dir().join(format!("pi-natives-ofd-{test}-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let files = (0..count)
			.map(|index| File::create_new(dir.join(index.to_string())).unwrap())
			.collect();
		(dir, files)
	}

	/// A request for a write lock on SQLite's `PENDING` byte.
	fn write_lock() -> libc::flock {
		// SAFETY: `flock` is plain data; all-zero is a valid value.
		let mut lock: libc::flock = unsafe { std::mem::zeroed() };
		lock.l_type = libc::F_WRLCK as libc::c_short;
		lock.l_whence = libc::SEEK_SET as libc::c_short;
		lock.l_start = 0x4000_0000;
		lock.l_len = 1;
		lock
	}

	/// The `read` calls this thread has made (`syscr`); the call reading it is
	/// counted from the next one on.
	fn thread_reads() -> u64 {
		let mut io = [0_u8; 4096];
		let read = File::open("/proc/thread-self/io")
			.unwrap()
			.read(&mut io)
			.unwrap();
		let io = std::str::from_utf8(&io[..read]).unwrap();
		let line = io.lines().find(|line| line.starts_with("syscr:")).unwrap();
		line["syscr:".len()..].trim().parse().unwrap()
	}

	/// Serializes the tests that set [`POSIX_HELD`] or the real syscalls: a scan
	/// in one could read another's lock just before that test's close releases
	/// it.
	static SERIAL: Mutex<()> = Mutex::new(());

	#[test]
	fn first_lock_on_an_inode_reads_nothing() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("reads", 32);
		let one_probe = {
			let before = thread_reads();
			thread_reads() - before
		};
		let before = thread_reads();
		for file in &files {
			let mut lock = write_lock();
			assert_eq!(
				ofd_fcntl(file.as_raw_fd(), libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize),
				0
			);
		}
		let reads = thread_reads() - before;
		for file in files {
			ofd_close(file.into_raw_fd());
		}
		std::fs::remove_dir_all(dir).unwrap();
		// A first lock on an inode makes no `read`: each `read` of `/proc/locks`
		// takes the kernel's global file-lock rwsem for writing, so every lock,
		// unlock and close of a locked file on the machine waits for it.
		assert_eq!(reads, one_probe);
	}

	fn proc_self() -> &'static Path {
		Path::new("/proc/self")
	}

	/// A descriptor as SQLite opens one: read-write.
	fn read_write(path: &std::path::Path) -> File {
		std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open(path)
			.unwrap()
	}

	/// A write lock through `file` as SQLite takes it without the shim.
	fn posix_lock(file: &File) -> c_int {
		let mut lock = write_lock();
		// SAFETY: `lock` is a valid `flock` for the call.
		unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETLK, &mut lock) }
	}

	/// A write lock through `file` and the shim.
	fn shim_lock(file: &File) -> c_int {
		let mut lock = write_lock();
		ofd_fcntl(file.as_raw_fd(), libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize)
	}

	#[test]
	fn an_inode_locked_before_install_stays_on_posix_locks_until_sqlite_closes_it() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("posix", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());

		// An OFD request through another descriptor would conflict with the
		// process's own POSIX lock; on POSIX it does not.
		let second = read_write(&path);
		assert_eq!(shim_lock(&second), 0);
		// SQLite's close releases the process's POSIX locks on the inode, so the
		// next connection gets an OFD lock, which the process's POSIX requests
		// conflict with.
		ofd_close(second.into_raw_fd());
		let third = read_write(&path);
		assert_eq!(shim_lock(&third), 0);
		assert_eq!(posix_lock(&files[0]), -1);

		ofd_close(third.into_raw_fd());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_close_without_a_shim_lock_also_returns_the_inode_to_ofd_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("stray", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());

		// A connection opened before install closes without having locked
		// through the shim; its close still releases the POSIX locks.
		ofd_close(read_write(&path).into_raw_fd());
		let next = read_write(&path);
		assert_eq!(shim_lock(&next), 0);
		assert_eq!(posix_lock(&files[0]), -1);

		ofd_close(next.into_raw_fd());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn an_unreadable_fdinfo_keeps_its_inode_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("unreadable", 2);
		assert_eq!(posix_lock(&files[0]), 0);
		let (locked, unlocked) = (files[0].as_raw_fd(), files[1].as_raw_fd());
		// A `/proc/self` whose `fdinfo` for the locked descriptor cannot be read
		// (a directory, `EISDIR`) and has none for the other (`ENOENT`, as for a
		// descriptor that closed).
		let fake = dir.join("proc-self");
		std::fs::create_dir_all(fake.join("fd")).unwrap();
		std::fs::create_dir_all(fake.join("fdinfo").join(locked.to_string())).unwrap();
		for fd in [locked, unlocked] {
			File::create(fake.join("fd").join(fd.to_string())).unwrap();
		}
		let held = posix_locked_inodes(&fake);
		assert!(held.contains(&inode_of(locked).unwrap()));
		assert!(!held.contains(&inode_of(unlocked).unwrap()));

		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn an_unreadable_descriptor_table_keeps_every_inode_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("no-table", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(&dir.join("no-proc-self"));

		let second = read_write(&path);
		assert_eq!(shim_lock(&second), 0);
		// A close gives nothing back: the next lock is a POSIX lock too, which
		// the process's own POSIX requests never conflict with.
		ofd_close(second.into_raw_fd());
		let third = read_write(&path);
		assert_eq!(shim_lock(&third), 0);
		assert_eq!(posix_lock(&files[0]), 0);

		ofd_close(third.into_raw_fd());
		*POSIX_HELD.lock() = PosixHeld::Inodes(HashSet::new());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	/// The descriptor [`close_after_a_racing_lock`] locks through the shim.
	static RACING: AtomicI32 = AtomicI32::new(-1);
	/// What that lock returned.
	static RACING_RESULT: AtomicI32 = AtomicI32::new(i32::MIN);

	/// `close`, with another thread's first lock on the inode in between the
	/// shim's bookkeeping and the close itself.
	extern "C" fn close_after_a_racing_lock(fd: c_int) -> c_int {
		let racing = RACING.swap(-1, Ordering::AcqRel);
		if racing >= 0 {
			let mut lock = write_lock();
			let result = ofd_fcntl(racing, libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize);
			RACING_RESULT.store(result, Ordering::Release);
		}
		// SAFETY: closing a descriptor number has no memory-safety requirement.
		unsafe { libc::close(fd) }
	}

	#[test]
	fn a_pre_install_descriptor_keeps_its_posix_entry_until_close_returns() {
		extern "C" fn close_then_try_lock(fd: c_int) -> c_int {
			// SAFETY: closing a descriptor number has no memory-safety
			// requirement.
			let result = unsafe { libc::close(fd) };
			let racing = RACING.swap(-1, Ordering::AcqRel);
			let mut lock = write_lock();
			let raced = ofd_fcntl(racing, libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize);
			RACING_RESULT.store(raced, Ordering::Release);
			result
		}

		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, mut files) = temp_files("legacy-close", 1);
		let legacy = files.pop().unwrap();
		let fd = legacy.as_raw_fd();
		*PRE_INSTALL.lock() = Some(HashMap::from([(fd, inode_of(fd).unwrap())]));
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());
		REQUIRE_OFD.store(true, Ordering::Relaxed);
		let first = shim_lock(&legacy);

		let fresh = read_write(&dir.join("0"));
		RACING_RESULT.store(i32::MIN, Ordering::Release);
		RACING.store(fresh.as_raw_fd(), Ordering::Release);
		REAL_CLOSE.store(close_then_try_lock as *mut c_void, Ordering::Release);
		let closed = ofd_close(legacy.into_raw_fd());
		use_libc_syscalls();
		let next = shim_lock(&fresh);
		ofd_close(fresh.into_raw_fd());
		REQUIRE_OFD.store(false, Ordering::Relaxed);
		*PRE_INSTALL.lock() = None;
		std::fs::remove_dir_all(dir).unwrap();

		assert_eq!(first, 0, "the existing descriptor still uses POSIX locks");
		assert_eq!(closed, 0);
		assert_eq!(RACING_RESULT.load(Ordering::Acquire), -1, "the POSIX close has not returned");
		assert_eq!(next, 0, "a fresh descriptor can lock after the close returns");
	}

	#[test]
	fn a_first_lock_while_sqlite_closes_a_descriptor_stays_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, files) = temp_files("closing", 1);
		let path = dir.join("0");
		assert_eq!(posix_lock(&files[0]), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());

		// Until the close returns, the process still holds its POSIX lock, so a
		// first lock on the inode must not be an OFD lock, which conflicts with
		// it.
		let racing = read_write(&path);
		RACING_RESULT.store(i32::MIN, Ordering::Release);
		RACING.store(racing.as_raw_fd(), Ordering::Release);
		REAL_CLOSE.store(close_after_a_racing_lock as *mut c_void, Ordering::Release);
		ofd_close(read_write(&path).into_raw_fd());
		use_libc_syscalls();
		assert_eq!(RACING_RESULT.load(Ordering::Acquire), 0);

		ofd_close(racing.into_raw_fd());
		drop(files);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_first_lock_while_the_last_posix_user_closes_stays_on_posix_locks() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, mut files) = temp_files("last-posix-user", 1);
		let path = dir.join("0");
		let first = files.pop().unwrap();
		assert_eq!(posix_lock(&first), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());
		// A second connection locks while the inode is in the set, so its
		// entry is on POSIX locks. The first connection's close takes the inode
		// out of the set and releases every POSIX lock, then the second locks
		// again: its POSIX lock is now recorded only by its entry.
		let second = read_write(&path);
		assert_eq!(shim_lock(&second), 0);
		ofd_close(first.into_raw_fd());
		assert_eq!(shim_lock(&second), 0);

		// Until the second's close returns, its POSIX lock holds, so a first
		// lock on the inode must not be an OFD lock, which conflicts with it.
		let third = read_write(&path);
		RACING_RESULT.store(i32::MIN, Ordering::Release);
		RACING.store(third.as_raw_fd(), Ordering::Release);
		REAL_CLOSE.store(close_after_a_racing_lock as *mut c_void, Ordering::Release);
		ofd_close(second.into_raw_fd());
		use_libc_syscalls();
		assert_eq!(RACING_RESULT.load(Ordering::Acquire), 0);

		ofd_close(third.into_raw_fd());
		std::fs::remove_dir_all(dir).unwrap();
	}

	/// The descriptors [`overlapping_closes`] runs the first and second close
	/// of.
	static FIRST_CLOSE: AtomicI32 = AtomicI32::new(-1);
	static SECOND_CLOSE: AtomicI32 = AtomicI32::new(-1);
	/// How far the two closes have got.
	static STAGE: AtomicI32 = AtomicI32::new(0);
	/// Whether a wait for a stage timed out: the order the test needs did not
	/// happen, so its result proves nothing.
	static STAGE_TIMED_OUT: AtomicBool = AtomicBool::new(false);

	/// Waits up to 10 s for `stage`; whether it came.
	fn wait_for_stage(stage: i32) -> bool {
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		while STAGE.load(Ordering::Acquire) < stage {
			if std::time::Instant::now() > deadline {
				STAGE_TIMED_OUT.store(true, Ordering::Release);
				return false;
			}
			std::thread::yield_now();
		}
		true
	}

	/// `close` for two overlapping closes of an inode's last users on POSIX
	/// locks. The first closes in the kernel, then waits while the second
	/// starts. The second waits until the first close has returned, then runs a
	/// first lock on the inode before its own kernel close.
	extern "C" fn overlapping_closes(fd: c_int) -> c_int {
		if fd == FIRST_CLOSE.load(Ordering::Acquire) {
			// SAFETY: closing a descriptor number has no memory-safety
			// requirement.
			let result = unsafe { libc::close(fd) };
			STAGE.store(1, Ordering::Release);
			wait_for_stage(2);
			return result;
		}
		if fd == SECOND_CLOSE.load(Ordering::Acquire) {
			STAGE.store(2, Ordering::Release);
			wait_for_stage(3);
			let racing = RACING.swap(-1, Ordering::AcqRel);
			let mut lock = write_lock();
			let result = ofd_fcntl(racing, libc::F_SETLK, std::ptr::from_mut(&mut lock) as usize);
			RACING_RESULT.store(result, Ordering::Release);
		}
		// SAFETY: as above.
		unsafe { libc::close(fd) }
	}

	#[test]
	fn overlapping_closes_of_the_last_posix_users_keep_the_entry_until_both_return() {
		let _serial = SERIAL.lock();
		use_libc_syscalls();
		let (dir, mut files) = temp_files("overlapping", 1);
		let path = dir.join("0");
		let first = files.pop().unwrap();
		assert_eq!(posix_lock(&first), 0);
		*POSIX_HELD.lock() = posix_locked_inodes(proc_self());
		// As in the test above, the entry becomes the only record of a POSIX
		// lock, here `one`'s.
		let one = read_write(&path);
		assert_eq!(shim_lock(&one), 0);
		ofd_close(first.into_raw_fd());
		assert_eq!(shim_lock(&one), 0);

		let (two, three) = (read_write(&path), read_write(&path));
		STAGE.store(0, Ordering::Release);
		STAGE_TIMED_OUT.store(false, Ordering::Release);
		RACING_RESULT.store(i32::MIN, Ordering::Release);
		RACING.store(three.as_raw_fd(), Ordering::Release);
		FIRST_CLOSE.store(one.as_raw_fd(), Ordering::Release);
		SECOND_CLOSE.store(two.as_raw_fd(), Ordering::Release);
		REAL_CLOSE.store(overlapping_closes as *mut c_void, Ordering::Release);
		let one = one.into_raw_fd();
		let closing = std::thread::spawn(move || {
			ofd_close(one);
			STAGE.store(3, Ordering::Release);
		});
		// After `one`'s kernel close, `two` locks, joins the kept entry and
		// closes. `one`'s close returns while `two`'s still runs, and a first
		// lock in that window must stay on POSIX locks: `two`'s still holds.
		assert!(wait_for_stage(1));
		assert_eq!(shim_lock(&two), 0);
		ofd_close(two.into_raw_fd());
		closing.join().unwrap();
		use_libc_syscalls();
		FIRST_CLOSE.store(-1, Ordering::Release);
		SECOND_CLOSE.store(-1, Ordering::Release);
		assert!(!STAGE_TIMED_OUT.load(Ordering::Acquire));
		assert_eq!(RACING_RESULT.load(Ordering::Acquire), 0);

		ofd_close(three.into_raw_fd());
		std::fs::remove_dir_all(dir).unwrap();
	}
}
