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
//! - Descriptors open before [`install`] keep using POSIX locks, even in strict
//!   mode. A fresh descriptor cannot take POSIX locks in strict mode, and
//!   cannot mix OFD locks with legacy POSIX locks on the same inode.

use std::{
	collections::{HashMap, hash_map::Entry},
	ffi::{CStr, c_char, c_int, c_void},
	mem::MaybeUninit,
	os::unix::{ffi::OsStrExt, fs::MetadataExt},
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
}

static INODES: LazyLock<Mutex<HashMap<Inode, Locks>>> =
	LazyLock::new(|| Mutex::new(HashMap::new()));

// Track descriptors already open before patching SQLite's syscall table. An
// older connection may issue another fcntl after install without giving up
// all its old POSIX locks, so a registry entry alone does not make reads safe.
static PRE_INSTALL: Mutex<Option<HashMap<c_int, Inode>>> = Mutex::new(None);

fn existing_descriptors() -> std::io::Result<HashMap<c_int, Inode>> {
	let mut descriptors = HashMap::new();
	for fd in super::linux::local_fds()? {
		let fd = fd?;
		match fd_stat(fd) {
			Ok(stat) if stat.st_mode & libc::S_IFMT == libc::S_IFREG => {
				descriptors.insert(fd, Inode { dev: stat.st_dev, ino: stat.st_ino });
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
		|| PRE_INSTALL
			.lock()
			.as_ref()
			.is_none_or(|open| !open.is_empty())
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

fn fd_stat(fd: c_int) -> std::io::Result<libc::stat> {
	let mut stat = MaybeUninit::<libc::stat>::uninit();
	// SAFETY: `stat` is valid for writes of one `struct stat`.
	if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: a successful `fstat` filled `stat`.
	Ok(unsafe { stat.assume_init() })
}

/// Whether this process holds a POSIX lock on `inode` (`/proc/locks`).
fn holds_posix_lock(inode: Inode) -> bool {
	let Ok(locks) = std::fs::read_to_string("/proc/locks") else {
		return false;
	};
	let pid = std::process::id().to_string();
	let (major, minor) = (libc::major(inode.dev), libc::minor(inode.dev));
	let device = format!("{major:02x}:{minor:02x}:{}", inode.ino);
	locks.lines().any(|line| {
		let fields: Vec<&str> = line.split_whitespace().filter(|f| *f != "->").collect();
		fields.get(1) == Some(&"POSIX")
			&& fields.get(4) == Some(&pid.as_str())
			&& fields.get(5) == Some(&device.as_str())
	})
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
	// Do not convert even an unlock or a lock query: the descriptor may still
	// own POSIX locks, including where /proc/locks cannot report them.
	if PRE_INSTALL
		.lock()
		.as_ref()
		.is_some_and(|open| open.get(&fd) == Some(&inode))
	{
		return real_fcntl(fd, cmd, arg);
	}
	let lock_fd = {
		let mut inodes = INODES.lock();
		let locks = match inodes.entry(inode) {
			Entry::Occupied(entry) if strict && entry.get().lock_fd < 0 => return unavailable_lock(),
			Entry::Occupied(entry) => entry.into_mut(),
			Entry::Vacant(entry) => {
				let legacy = PRE_INSTALL
					.lock()
					.as_ref()
					.is_some_and(|open| has_pre_install_descriptor(open, inode));
				let lock_fd = if legacy || holds_posix_lock(inode) {
					-1
				} else {
					reopen(fd)
				};
				if strict && lock_fd < 0 {
					// Do not cache a failed strict attempt. The legacy
					// descriptors may close before SQLite tries again.
					return unavailable_lock();
				}
				if lock_fd < 0 {
					HAD_COMPAT_POSIX.store(true, Ordering::Release);
				}
				entry.insert(Locks { lock_fd, users: Vec::new() })
			},
		};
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
	let released = {
		let mut inodes = INODES.lock();
		let mut released = None;
		inodes.retain(|_, locks| {
			let Some(position) = locks.users.iter().position(|&user| user == fd) else {
				return true;
			};
			locks.users.swap_remove(position);
			if locks.users.is_empty() {
				released = Some(locks.lock_fd);
				return false;
			}
			true
		});
		released
	};
	// Retire the snapshot entry before the kernel can recycle the fd.
	if let Some(open) = PRE_INSTALL.lock().as_mut() {
		open.remove(&fd);
	}
	let result = real_close(fd);
	if let Some(lock_fd) = released.filter(|&lock_fd| lock_fd >= 0) {
		real_close(lock_fd);
	}
	result
}

/// Points SQLite's `open`, `fcntl`, and `close` at the OFD shims; `false`
/// when Bun's SQLite table is not found. Idempotent.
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
		*PRE_INSTALL.lock() = existing_descriptors().ok();
		open
			.current
			.store(ofd_open as *mut c_void, Ordering::Release);
		fcntl
			.current
			.store(ofd_fcntl as *mut c_void, Ordering::Release);
		close
			.current
			.store(ofd_close as *mut c_void, Ordering::Release);
		true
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
	use super::{AtomicPtr, CStr, SyscallEntry, TABLE_NAMES, executable_segments, find_table_in};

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
}
