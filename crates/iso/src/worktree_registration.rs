//! A per-repository lock for writing or deleting linked worktree
//! registrations, and readers of a worktree's registration files.
//!
//! A registration is `<common dir>/worktrees/<id>`. The readers read the
//! files that tie a linked worktree to it as git reads them.
//!
//! Git takes no lock there. `git worktree add` reads every registration (each
//! one's `gitdir`, `commondir` and `HEAD`) and dies when another add is still
//! writing one (`fatal: failed to read .git/worktrees/m/commondir: Success`:
//! the file exists and is still empty) or a removal is deleting one. Isolated
//! subagents that start together in one repository each add a worktree (the
//! rcopy backend) and soon delete its registration again (omp-vcs
//! `detach_git_dir`), so without this lock one of them fails now and then, and
//! its subagent never starts. The rcopy backend's `git worktree add`, the
//! removal of a registration whose checkout failed, and its stop, and omp-vcs
//! `worktree_add` while it writes its registration, the removal of a failed
//! add's registration and the reclaim of an abandoned one, `worktree_remove`,
//! `worktree_prune` and `detach_git_dir`, hold the lock of the repository
//! while they write or delete a registration.
//!
//! The lock holds across omp processes: its holder also holds the OS lock
//! (`flock`, `LockFileEx`) of [`LOCK_FILE`] in the common dir. A lock that
//! cannot be taken (the file cannot be made or opened, the file system has no
//! locks) is an error, and the step that asked for it does not run; only
//! omp-vcs `worktree_add` runs without the lock where the file system has no
//! locks at all, as git's add does. Git commands that are not omp's take
//! neither, and can still meet a registration being written.
//!
//! A git hook can run omp while a holder's `git worktree add` runs, and the
//! add waits for the hook: an omp step in the hook that waited for the lock
//! would wait for ever. The holder writes a fresh token into its lock file
//! when it takes the OS lock and clears it before it lets the lock go, and it
//! gives the git commands it runs under the lock [`HOLDER_ENV`], which names
//! the repository, the holder's process, the token and the holder's level. A
//! step that finds [`HOLDER_ENV`] naming its repository, a holder still
//! running and the token still in that holder's file runs under the holder's
//! lock: it takes the OS lock of the next level's file instead of
//! [`LOCK_FILE`] (`omp-worktree-registrations.<level>.lock`). So the steps a
//! holder's hooks run take turns among themselves (a hook may start two),
//! and a hook of such a step runs under that step in turn.
//!
//! A hook can also leave such a step running after its git command exits
//! (a step it puts in the background), and the holder then lets go while
//! the step still holds the next level's lock. So every step, once it holds
//! the OS lock of its own level, waits for the OS lock of each level past
//! its own in turn (it takes it and lets it go) until a level has no lock
//! file: a step of no holder waits for every step that hooks left running.
//! A step admitted under a holder looks again once it holds its level's
//! lock: when the holder's token is no longer in the holder's file (the
//! holder let go meanwhile, and the next step may hold the lock already), it
//! lets its level's lock go and waits for the lock as a step of no holder.
//! Once the holder lets go, its token is gone, so a process the hook left
//! running that asks for the lock then waits as any other step does. A step
//! that is killed leaves its token, and its process can still look alive (a
//! zombie, or a new process with its pid): the wait for the levels past a
//! step's own empties each level's file while it holds that level's lock,
//! so nothing gets in under a killed step once the next step passed. Limit:
//! a step a hook left running holds off every later step of the repository
//! until it ends, so one that never ends blocks every later start and stop.

use std::{
	collections::{HashMap, HashSet},
	ffi::{OsStr, OsString},
	fs::{self, File, OpenOptions},
	hash::{BuildHasher as _, Hasher as _, RandomState},
	io::{self, Seek as _, SeekFrom, Write as _},
	path::{Path, PathBuf},
	sync::{
		Condvar, LazyLock, Mutex, MutexGuard, PoisonError,
		atomic::{AtomicU64, Ordering},
	},
	time::{SystemTime, UNIX_EPOCH},
};

/// The file whose OS lock guards a repository's worktree registrations.
///
/// It is in the common dir. An omp process holds its OS lock while it writes
/// or deletes a registration of that repository. It is never
/// deleted: a process that opened it before a deletion would lock the deleted
/// file while the next one locks its successor. While it is held it holds the
/// holder's token, and nothing else. The steps that a holder's hooks run lock
/// the file of the next level instead ([`lock_file_name`]), which is kept the
/// same way.
pub const LOCK_FILE: &str = "omp-worktree-registrations.lock";

/// The environment variable a holder of a repository's lock gives the git
/// commands it runs under it: `<pid>:<token>:<level>:<canonical common dir>`.
pub const HOLDER_ENV: &str = "OMP_WORKTREE_REGISTRATION_HOLDER";

/// The lock file of `level` in the common dir: [`LOCK_FILE`] for level 0,
/// the lock of a step no holder's hook runs, and
/// `omp-worktree-registrations.<level>.lock` for a step that a hook of a
/// holder of level `level - 1` runs.
fn lock_file_name(level: u32) -> String {
	if level == 0 {
		LOCK_FILE.to_owned()
	} else {
		format!("omp-worktree-registrations.{level}.lock")
	}
}

/// Common dirs whose registrations this process is writing or deleting now,
/// and how many threads wait for each.
#[derive(Default)]
struct Table {
	held:    HashSet<PathBuf>,
	waiting: HashMap<PathBuf, usize>,
}

static TABLE: LazyLock<Mutex<Table>> = LazyLock::new(Mutex::default);
/// Signalled each time a common dir leaves [`Table::held`].
static RELEASED: Condvar = Condvar::new();

fn table() -> MutexGuard<'static, Table> {
	TABLE.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Table {
	fn wait_starts(&mut self, key: &Path) {
		*self.waiting.entry(key.to_path_buf()).or_default() += 1;
	}

	fn wait_ends(&mut self, key: &Path) {
		if let Some(count) = self.waiting.get_mut(key) {
			*count -= 1;
			if *count == 0 {
				self.waiting.remove(key);
			}
		}
	}
}

/// Held while one worktree registration of a repository is written or
/// deleted; dropping it lets the next step of that repository run.
#[must_use = "the lock is released when the guard is dropped"]
pub struct RegistrationGuard {
	key: PathBuf,
	/// The OS lock this step holds, of its level's file, and the token
	/// written into it.
	os:  Option<OsLock>,
}

struct OsLock {
	file:  File,
	token: String,
	level: u32,
}

impl OsLock {
	/// Clears the token and lets the OS lock go. The token goes first: a
	/// process that read it after the OS lock went could run under a lock
	/// nobody holds. Unlocked before it is closed: a child forked but not
	/// yet exec'd shares the open file, and would keep the lock until it
	/// execs.
	fn release(self) {
		let _ = self.file.set_len(0);
		let _ = os::unlock(&self.file);
	}
}

impl RegistrationGuard {
	/// [`HOLDER_ENV`] and its value for the git commands run under this
	/// guard, whose hooks then run their omp steps under it.
	pub fn holder_env(&self) -> Option<(&'static str, OsString)> {
		let os = self.os.as_ref()?;
		let mut value = OsString::from(format!("{}:{}:{}:", std::process::id(), os.token, os.level));
		value.push(self.key.as_os_str());
		Some((HOLDER_ENV, value))
	}
}

/// Hold the registration lock of the repository whose common dir is
/// `common_dir`.
///
/// Waits until no other step of this process or of another omp process holds
/// it, unless [`HOLDER_ENV`] names a holder of this repository's lock whose
/// git command ran the hook this process runs in: the step then runs under
/// that holder's lock, and waits only for the other steps that the holder's
/// hooks run (the OS lock of the next level's file). Either way it then
/// waits for every step of a level past its own, such as one a hook left
/// running after its holder let go. Blocks the calling thread: call it from
/// blocking code, as the backends and omp-vcs run.
///
/// # Errors
/// When `common_dir` cannot be resolved, or the lock file cannot be made,
/// opened, locked or written. Nothing holds the lock then, and the caller
/// must not write or delete a registration.
pub fn lock_worktree_registrations(common_dir: &Path) -> io::Result<RegistrationGuard> {
	let key = fs::canonicalize(common_dir).map_err(|err| {
		io::Error::new(
			err.kind(),
			format!(
				"cannot resolve the common dir {} to lock its worktree registrations: {err}",
				common_dir.display()
			),
		)
	})?;
	// The level of the holder whose hook this process runs in.
	let marker = std::env::var_os(HOLDER_ENV);
	let under = marker
		.as_deref()
		.and_then(|value| holder_admits(value, &key));
	let level = under
		.map_or(Some(0), |holder| holder.checked_add(1))
		.ok_or_else(|| {
			io::Error::other(format!(
				"{HOLDER_ENV} names no level a lock of {} can take",
				key.display()
			))
		})?;
	let mut held = table();
	if held.held.contains(&key) {
		held.wait_starts(&key);
		while held.held.contains(&key) {
			held = RELEASED.wait(held).unwrap_or_else(PoisonError::into_inner);
		}
		held.wait_ends(&key);
	}
	held.held.insert(key.clone());
	// One thread of this process at a time waits for the file; the others
	// wait above. It counts as waiting while it does.
	held.wait_starts(&key);
	drop(held);
	let os = lock_levels(&key, marker.as_deref(), under, level);
	let mut held = table();
	held.wait_ends(&key);
	match os {
		Ok(os) => Ok(RegistrationGuard { key, os: Some(os) }),
		Err((level, err)) => {
			held.held.remove(&key);
			drop(held);
			RELEASED.notify_all();
			Err(io::Error::new(
				err.kind(),
				format!(
					"cannot lock the worktree registrations of {} ({}): {err}",
					key.display(),
					key.join(lock_file_name(level)).display()
				),
			))
		},
	}
}

/// Takes the OS lock of `level`, the level `marker` gives a step admitted
/// under the holder of level `under`, and then waits for each level past
/// it. A step admitted under a holder that let go before the step held its
/// level's lock lets that lock go again and runs as a step of no holder:
/// the next step may hold the lock already, and the holder's token is no
/// longer in the holder's file once it let go. Taking the level's lock and
/// then reading the holder's file, while a holder writes its token and only
/// then waits for the next level, leaves no order in which both run: the
/// holder waits for a step that read its predecessor's token, and a step
/// that read after that holder wrote its own is not admitted.
///
/// # Errors
/// The level of the lock file that could not be opened, locked or written,
/// and the error. Nothing of this step holds an OS lock then.
fn lock_levels(
	key: &Path,
	marker: Option<&OsStr>,
	mut under: Option<u32>,
	mut level: u32,
) -> Result<OsLock, (u32, io::Error)> {
	loop {
		#[cfg(test)]
		tests::before_the_level_lock(level);
		let os = lock_file(key, level).map_err(|err| (level, err))?;
		if let (Some(holder), Some(marker)) = (under, marker)
			&& holder_admits(marker, key) != Some(holder)
		{
			os.release();
			#[cfg(test)]
			tests::admitted_after_the_holder_let_go();
			(under, level) = (None, 0);
			continue;
		}
		if let Err(err) = wait_for_levels_past(key, level) {
			os.release();
			return Err(err);
		}
		return Ok(os);
	}
}

/// Waits until no step holds the OS lock of a level past `level`: takes and
/// lets go the lock of each level in turn, from the next one up to the
/// first level that has no lock file. A level's file is made by the first
/// step of that level, which a holder of the level before admitted, so the
/// files of a repository are those of the levels from 0 up to its deepest.
/// No step can take a level's lock meanwhile: a step of the next level gets
/// in only under the holder of this level, which has given its holder
/// variable to no command yet.
///
/// While it holds a level's lock it empties the file: no step holds that
/// level then, so a token in it is one a step left that ended without
/// letting go (it was killed). Such a step's process can still look alive
/// (a zombie its parent has not reaped, or a new process with its pid), and
/// a process that a hook of it started could otherwise get in under it at
/// the level past it. A step that read the token before it went took the
/// lock of the level past this one first, so this wait waits for it there.
///
/// # Errors
/// The level whose lock file could not be opened, locked, emptied or let
/// go, and the error.
fn wait_for_levels_past(key: &Path, level: u32) -> Result<(), (u32, io::Error)> {
	let mut past = level;
	while let Some(next) = past.checked_add(1) {
		past = next;
		// Opened for writing for an NFS client's `flock`, as in `lock_file`.
		let file = match OpenOptions::new()
			.read(true)
			.write(true)
			.open(key.join(lock_file_name(past)))
		{
			Ok(file) => file,
			Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
			Err(err) => return Err((past, err)),
		};
		#[cfg(test)]
		tests::waits_for_a_level_past_its_own();
		os::lock(&file).map_err(|err| (past, err))?;
		let emptied = file.set_len(0);
		os::unlock(&file).map_err(|err| (past, err))?;
		emptied.map_err(|err| (past, err))?;
	}
	Ok(())
}

/// How many threads of this process wait now for the registration lock of
/// the repository whose common dir is `common_dir`, for its in-process lock
/// or its OS lock. Tests wait for a step to be inside that wait.
#[doc(hidden)]
pub fn threads_waiting_for(common_dir: &Path) -> usize {
	let Ok(key) = fs::canonicalize(common_dir) else {
		return 0;
	};
	table().waiting.get(&key).copied().unwrap_or(0)
}

/// Opens the lock file of `level` in `common_dir`, making it when it is
/// missing, waits for its exclusive OS lock, and writes a fresh token into
/// it. Opened for writing: the token is written there, and an NFS client
/// emulates `flock` with a whole-file `fcntl` lock, for which an exclusive one
/// needs a writable descriptor.
fn lock_file(common_dir: &Path, level: u32) -> io::Result<OsLock> {
	let file = OpenOptions::new()
		.read(true)
		.write(true)
		.create(true)
		.truncate(false)
		.open(common_dir.join(lock_file_name(level)))?;
	os::lock(&file)?;
	let token = fresh_token();
	let written = file
		.set_len(0)
		.and_then(|()| (&file).seek(SeekFrom::Start(0)))
		.and_then(|_| (&file).write_all(token.as_bytes()));
	if let Err(err) = written {
		let _ = os::unlock(&file);
		return Err(err);
	}
	Ok(OsLock { file, token, level })
}

/// 128 random bits as 32 hex digits. `RandomState` keys each hasher from the
/// operating system's randomness (once per thread, then a step apart); the
/// counter and the clock tell two tokens of one thread apart besides.
fn fresh_token() -> String {
	use std::fmt::Write as _;

	static NEXT: AtomicU64 = AtomicU64::new(0);
	let nanos = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |since| since.as_nanos());
	let mut token = String::with_capacity(32);
	for _ in 0..2 {
		let mut hasher = RandomState::new().build_hasher();
		hasher.write_u64(NEXT.fetch_add(1, Ordering::Relaxed));
		hasher.write_u128(nanos);
		hasher.write_u32(std::process::id());
		let _ = write!(token, "{:016x}", hasher.finish());
	}
	token
}

/// The level of the holder `value`, a [`HOLDER_ENV`] value, names, when it
/// names the repository whose canonical common dir is `key`, a process that
/// is still running, and the token that is in the lock file of its level
/// now. The repository is compared by file identity: the hook may reach it
/// through another spelling (a share of the drive, a symlink) than the
/// holder did.
fn holder_admits(value: &OsStr, key: &Path) -> Option<u32> {
	let bytes = value.as_encoded_bytes();
	let mut parts = bytes.splitn(4, |byte| *byte == b':');
	let (Some(pid), Some(token), Some(level), Some(dir)) =
		(parts.next(), parts.next(), parts.next(), parts.next())
	else {
		return None;
	};
	if token.is_empty() || dir.is_empty() {
		return None;
	}
	let number = |field: &[u8]| std::str::from_utf8(field).ok()?.parse::<u32>().ok();
	let (pid, level) = (number(pid)?, number(level)?);
	// SAFETY: `dir` is what follows an ASCII `:` in an `OsStr`'s encoded
	// bytes, a split `from_encoded_bytes_unchecked` accepts.
	let dir = Path::new(unsafe { OsStr::from_encoded_bytes_unchecked(dir) });
	(crate::identity::same_file(dir, key).unwrap_or(false)
		&& os::process_runs(pid)
		&& fs::read(key.join(lock_file_name(level))).is_ok_and(|held| held == token))
	.then_some(level)
}

impl Drop for RegistrationGuard {
	fn drop(&mut self) {
		if let Some(os) = self.os.take() {
			os.release();
		}
		let mut held = table();
		held.held.remove(&self.key);
		drop(held);
		RELEASED.notify_all();
	}
}

#[cfg(unix)]
mod os {
	use std::{fs::File, io};

	pub fn lock(file: &File) -> io::Result<()> {
		file.lock()
	}

	pub fn unlock(file: &File) -> io::Result<()> {
		file.unlock()
	}

	/// Whether the process `pid` runs: signal 0 checks without sending.
	pub fn process_runs(pid: u32) -> bool {
		// pid 0 and anything past `pid_t` name a process group or nothing.
		let Ok(pid) = libc::pid_t::try_from(pid) else {
			return false;
		};
		if pid <= 0 {
			return false;
		}
		// SAFETY: kill with signal 0 sends nothing; it only checks the pid.
		if unsafe { libc::kill(pid, 0) } == 0 {
			return true;
		}
		io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
	}
}

/// A Windows lock bars every other handle from reading the bytes it covers,
/// and a process that runs under the holder's lock reads the token at the
/// start of the file: the lock covers one byte far past it instead of the
/// whole file, as `File::lock` would.
#[cfg(windows)]
mod os {
	use std::{fs::File, io, os::windows::io::AsRawHandle as _};

	use windows_sys::Win32::{
		Foundation::{CloseHandle, STILL_ACTIVE},
		Storage::FileSystem::{LOCKFILE_EXCLUSIVE_LOCK, LockFileEx, UnlockFileEx},
		System::{
			IO::{OVERLAPPED, OVERLAPPED_0, OVERLAPPED_0_0},
			Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
		},
	};

	/// The one byte every omp process locks.
	const LOCKED_BYTE: u64 = 1 << 40;

	const fn at_locked_byte() -> OVERLAPPED {
		OVERLAPPED {
			Internal:     0,
			InternalHigh: 0,
			Anonymous:    OVERLAPPED_0 {
				Anonymous: OVERLAPPED_0_0 {
					Offset:     LOCKED_BYTE as u32,
					OffsetHigh: (LOCKED_BYTE >> 32) as u32,
				},
			},
			hEvent:       std::ptr::null_mut(),
		}
	}

	pub fn lock(file: &File) -> io::Result<()> {
		let mut overlapped = at_locked_byte();
		// SAFETY: `file` owns a valid synchronous handle for the call, which
		// waits for the lock; `overlapped` is live and only names the offset.
		let ok = unsafe {
			LockFileEx(
				file.as_raw_handle() as _,
				LOCKFILE_EXCLUSIVE_LOCK,
				0,
				1,
				0,
				&raw mut overlapped,
			)
		};
		if ok == 0 {
			Err(io::Error::last_os_error())
		} else {
			Ok(())
		}
	}

	pub fn unlock(file: &File) -> io::Result<()> {
		let mut overlapped = at_locked_byte();
		// SAFETY: as in `lock`, for the byte `lock` locked.
		let ok = unsafe { UnlockFileEx(file.as_raw_handle() as _, 0, 1, 0, &raw mut overlapped) };
		if ok == 0 {
			Err(io::Error::last_os_error())
		} else {
			Ok(())
		}
	}

	/// Whether the process `pid` runs: it opens, and has no exit code yet.
	pub fn process_runs(pid: u32) -> bool {
		// SAFETY: OpenProcess takes no pointers; a null handle means failure.
		let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
		if process.is_null() {
			return false;
		}
		let mut code = 0u32;
		// SAFETY: `process` is a live handle owned here, and `code` a live
		// u32 for the call to write.
		let ok = unsafe { GetExitCodeProcess(process, &raw mut code) };
		// SAFETY: `process` is owned here and not used after this.
		unsafe { CloseHandle(process) };
		ok != 0 && code == STILL_ACTIVE as u32
	}
}

#[cfg(not(any(unix, windows)))]
mod os {
	use std::{fs::File, io};

	pub fn lock(file: &File) -> io::Result<()> {
		file.lock()
	}

	pub fn unlock(file: &File) -> io::Result<()> {
		file.unlock()
	}

	/// No way to ask here: a step always waits for the OS lock.
	pub fn process_runs(_pid: u32) -> bool {
		false
	}
}

/// The registration a linked worktree's `.git` file names.
///
/// Read as git reads it (`read_gitfile_gently`, git's setup.c): a regular file
/// (a symlink is followed) of at most 1 MiB that starts with `gitdir: `, whose
/// path is the rest of the file less every trailing `\n` and `\r`, taken
/// relative to the file's directory unless it is absolute, and that names a
/// git directory ([`is_git_directory`]). A file git refuses is an
/// [`io::ErrorKind::InvalidData`] error: a trailing space, for one, is part of
/// the path, which then names no registration, and a registration without
/// its `HEAD` is no git directory.
pub fn read_gitfile(git_file: &Path) -> io::Result<PathBuf> {
	const MAX_LEN: u64 = 1 << 20;
	let metadata = fs::metadata(git_file)?;
	if !metadata.is_file() {
		return Err(invalid(format!("{} is not a file", git_file.display())));
	}
	if metadata.len() > MAX_LEN {
		return Err(invalid(format!("{} is larger than git reads", git_file.display())));
	}
	let bytes = fs::read(git_file)?;
	let Some(rest) = bytes.strip_prefix(b"gitdir: ") else {
		return Err(invalid(format!("{} does not start with `gitdir: `", git_file.display())));
	};
	let named = trim_line_end(rest);
	if named.is_empty() {
		return Err(invalid(format!("{} names no path", git_file.display())));
	}
	let named = path_from_bytes(named)?;
	let named = if named.is_absolute() {
		named
	} else {
		git_file
			.parent()
			.unwrap_or_else(|| Path::new(""))
			.join(named)
	};
	if !is_git_directory(&named) {
		return Err(invalid(format!(
			"{} names {}, which is not a git directory",
			git_file.display(),
			named.display()
		)));
	}
	Ok(named)
}

/// Whether git takes `dir` for a git directory, as `is_git_directory` in
/// git's setup.c does.
///
/// Its `HEAD` is a symbolic ref into `refs/` or an object id, and its common
/// dir (the one its `commondir` file names, else `dir` itself) holds `refs`
/// and `objects`. It reads the disk alone: git also takes a directory that
/// `GIT_OBJECT_DIRECTORY` names for `objects`, but omp runs its git commands
/// without that variable (the rcopy backend and omp-vcs remove it), so the
/// variable of omp's own process says nothing of what they will find.
pub fn is_git_directory(dir: &Path) -> bool {
	if !valid_head(&dir.join("HEAD")) {
		return false;
	}
	let common = match fs::read(dir.join("commondir")) {
		Ok(bytes) => match path_from_bytes(trim_line_end(&bytes)) {
			// Git dies on an empty `commondir`.
			Ok(named) if !named.as_os_str().is_empty() => dir.join(named),
			_ => return false,
		},
		Err(err) if err.kind() == io::ErrorKind::NotFound => dir.to_path_buf(),
		Err(_) => return false,
	};
	searchable(&common.join("objects")) && searchable(&common.join("refs"))
}

/// Whether `head` is a `HEAD` git takes (`validate_headref`, git's setup.c):
/// a symlink to `refs/…`, or a file that starts with `ref:`, any blanks and
/// `refs/`, or with an object id.
fn valid_head(head: &Path) -> bool {
	use std::io::Read as _;

	let Ok(metadata) = fs::symlink_metadata(head) else {
		return false;
	};
	if metadata.file_type().is_symlink() {
		return fs::read_link(head)
			.is_ok_and(|target| target.as_os_str().as_encoded_bytes().starts_with(b"refs/"));
	}
	let mut text = Vec::new();
	let read = File::open(head).and_then(|file| file.take(255).read_to_end(&mut text));
	if read.is_err() {
		return false;
	}
	if let Some(mut rest) = text.strip_prefix(b"ref:") {
		// Git's `isspace`.
		while let [b' ' | b'\t' | b'\n' | b'\r', after @ ..] = rest {
			rest = after;
		}
		if rest.starts_with(b"refs/") {
			return true;
		}
	}
	// The shortest object id git reads: SHA-1's 40 hex digits.
	text.len() >= 40 && text[..40].iter().all(u8::is_ascii_hexdigit)
}

/// Whether `path` passes git's `access(path, X_OK)`: a directory it may
/// enter. Windows has no such bit, and git there asks only that it is there.
fn searchable(path: &Path) -> bool {
	#[cfg(unix)]
	{
		use std::os::unix::ffi::OsStrExt as _;
		let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
			return false;
		};
		// SAFETY: `path` is a live NUL-terminated string for the call.
		unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
	}
	#[cfg(not(unix))]
	{
		path.exists()
	}
}

/// The checkout the registration `admin` names back.
///
/// The path in its `gitdir` file, read as `git worktree prune` reads it (less
/// every trailing `\n` and `\r`, relative to the registration unless absolute),
/// less its final `.git`.
pub fn registered_checkout(admin: &Path) -> io::Result<PathBuf> {
	let gitdir = admin.join("gitdir");
	let named = trim_line_end(&fs::read(&gitdir)?).to_vec();
	if named.is_empty() {
		return Err(invalid(format!("{} names no path", gitdir.display())));
	}
	let named = admin.join(path_from_bytes(&named)?);
	match (named.file_name(), named.parent()) {
		(Some(name), Some(checkout)) if name == ".git" => Ok(checkout.to_path_buf()),
		_ => Err(invalid(format!(
			"{} names {}, not a worktree's .git",
			gitdir.display(),
			named.display()
		))),
	}
}

/// The common dir the registration `admin` names.
///
/// Read as git reads it (`get_common_dir_noenv`): its `commondir` file less
/// every trailing `\n` and `\r`, relative to the registration unless absolute.
/// Git takes a registration without `commondir` for a common dir of its own,
/// which holds no objects, and dies on an empty one: both are errors here.
pub fn registered_common_dir(admin: &Path) -> io::Result<PathBuf> {
	let commondir = admin.join("commondir");
	let named = trim_line_end(&fs::read(&commondir)?).to_vec();
	if named.is_empty() {
		return Err(invalid(format!("{} is empty", commondir.display())));
	}
	Ok(admin.join(path_from_bytes(&named)?))
}

/// Whether `checkout`, the tree a registration names, is `tree`.
///
/// By file identity ([`crate::identity::same_file`]); or, once `tree` is
/// gone, by the identity of the two parent directories and equal names. Git
/// writes the path ([`registered_checkout`]) resolved, while `tree` may be
/// spelled through a symlink, a short (8.3) name or a share of the drive.
pub fn names_tree(checkout: &Path, tree: &Path) -> bool {
	use crate::identity::same_file;
	if same_file(checkout, tree).unwrap_or(false) {
		return true;
	}
	let tree_gone =
		matches!(fs::symlink_metadata(tree), Err(err) if err.kind() == io::ErrorKind::NotFound);
	tree_gone
		&& matches!((checkout.parent(), tree.parent()), (Some(a), Some(b)) if same_file(a, b).unwrap_or(false))
		&& checkout.file_name().is_some()
		&& checkout.file_name() == tree.file_name()
}

/// The directory of a common dir that [`take_registration`] moves
/// registrations to: as deep as `worktrees/`, so a relative path in a moved
/// registration still leads where it did.
pub const TAKEN_REGISTRATIONS: &str = "omp-detached-registrations";

/// Moves the registration `admin` of the tree `tree` out of `worktrees/`.
///
/// It goes to a name of this call's own in [`TAKEN_REGISTRATIONS`] of the
/// common dir `common`, and where it went is returned with where it was, for
/// the caller to delete while it holds the repository's lock. Moved in one
/// rename, it is never half there; out of `worktrees/`, no `git worktree
/// prune` or add of the repository reads it, and its name is free.
///
/// When the moved registration no longer names `tree` ([`names_tree`]; stock
/// git replaced it after the caller read it), it is another tree's: it goes
/// back and `None` is returned. Limit: when a registration of that name
/// appeared meanwhile, it cannot go back; the error names where it is.
///
/// The move stays in the spelling of `admin`, which git wrote, when its
/// parent is the `worktrees/` of `common`: Windows refuses a rename between
/// two spellings of one drive, such as `C:\` and `\\localhost\C$`
/// (`ERROR_NOT_SAME_DEVICE`), and the caller may spell `common` through a
/// share.
///
/// # Errors
/// When [`TAKEN_REGISTRATIONS`] cannot be made or the move fails; or when the
/// moved registration cannot go back.
pub fn take_registration(
	admin: &Path,
	tree: &Path,
	common: &Path,
) -> io::Result<Option<(PathBuf, PathBuf)>> {
	use crate::identity::same_file;
	static NEXT: AtomicU64 = AtomicU64::new(0);
	let nanos = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |since| since.as_nanos());
	let base = admin
		.parent()
		.filter(|registrations| same_file(registrations, &common.join("worktrees")).unwrap_or(false))
		.and_then(Path::parent)
		.unwrap_or(common);
	let taken = base.join(TAKEN_REGISTRATIONS).join(format!(
		"{}-{nanos}-{}",
		std::process::id(),
		NEXT.fetch_add(1, Ordering::Relaxed)
	));
	fs::create_dir_all(base.join(TAKEN_REGISTRATIONS))?;
	fs::rename(admin, &taken)?;
	if registered_checkout(&taken).is_ok_and(|checkout| names_tree(&checkout, tree)) {
		return Ok(Some((taken, admin.to_path_buf())));
	}
	return_registration(&taken, admin)?;
	Ok(None)
}

/// How many times [`return_registration`] tries its move.
const RETURN_TRIES: u32 = 8;

/// Moves a registration that [`take_registration`] moved back.
///
/// It goes from `taken` to where it was, `admin`: it turned out to be a
/// tree's. The move replaces nothing ([`rename_no_replace`]): anything at
/// `admin` meanwhile, also the empty directory of a stock add of another
/// tree that has taken the name and not yet written its files, fails it, and
/// both stay as they are. The take may have left `worktrees/` empty, and
/// stock `git worktree prune` and `git worktree remove` delete an empty one
/// (`delete_worktrees_dir_if_empty` in git's `builtin/worktree.c`): then it
/// is made again and the move tried again, [`RETURN_TRIES`] tries in all.
///
/// Limit: when anything is at `admin` meanwhile, or the file system has no
/// rename that replaces nothing (`Unsupported`), the registration does not
/// go back; it stays at `taken`, which the error names. A `mkdir` of `admin`
/// and then a rename would not do: a stock prune deletes the empty directory
/// ("gitdir file does not exist"), and a stock add can take the name again
/// before the rename.
///
/// # Errors
/// When the move back fails.
pub fn return_registration(taken: &Path, admin: &Path) -> io::Result<()> {
	let mut tries = 0;
	loop {
		let err = match rename_no_replace(taken, admin) {
			Ok(()) => return Ok(()),
			Err(err) => err,
		};
		tries += 1;
		let made_again = err.kind() == io::ErrorKind::NotFound
			&& tries < RETURN_TRIES
			&& fs::symlink_metadata(taken).is_ok()
			&& admin
				.parent()
				.is_some_and(|registrations| match fs::create_dir(registrations) {
					Ok(()) => true,
					Err(err) => err.kind() == io::ErrorKind::AlreadyExists,
				});
		if !made_again {
			return Err(io::Error::new(
				err.kind(),
				format!(
					"{} is a tree's registration; moved to {}, it cannot go back: {err}",
					admin.display(),
					taken.display()
				),
			));
		}
	}
}

/// Renames `from` to `to` in one step that replaces nothing.
///
/// Anything at `to` fails it with `AlreadyExists` and changes nothing. That
/// is `renameat2` with `RENAME_NOREPLACE` on Linux, `renamex_np` with
/// `RENAME_EXCL` on macOS and `MoveFileExW` without
/// `MOVEFILE_REPLACE_EXISTING` on Windows. Where the filesystem has no such
/// rename (`EINVAL`, `ENOSYS` or `ENOTSUP`, as on NFS or CIFS) or the system
/// has none, it fails with `Unsupported` and changes nothing: a check and
/// then a rename would replace an empty directory another registrar made
/// between the two ([`fs::rename`] replaces an empty directory on Unix).
///
/// # Errors
/// `AlreadyExists` when anything is at `to`, `Unsupported` as above, and
/// any other error of the rename.
pub fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
	if test_hooks::exclusive_rename_unsupported() {
		return Err(io::ErrorKind::Unsupported.into());
	}
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	{
		use std::os::unix::ffi::OsStrExt as _;
		let from = std::ffi::CString::new(from.as_os_str().as_bytes())?;
		let to = std::ffi::CString::new(to.as_os_str().as_bytes())?;
		if rename_exclusive(&from, &to) == 0 {
			return Ok(());
		}
		let err = io::Error::last_os_error();
		if matches!(err.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::ENOTSUP)) {
			return Err(io::Error::new(io::ErrorKind::Unsupported, err));
		}
		Err(err)
	}
	#[cfg(windows)]
	{
		rename_exclusive(from, to)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
	{
		let _ = (from, to);
		Err(io::ErrorKind::Unsupported.into())
	}
}

/// `renameat2` with `RENAME_NOREPLACE`, through the system call so no C
/// library version is needed (a kernel before 3.15 answers `ENOSYS`):
/// `EEXIST` when anything is at `to`.
#[cfg(target_os = "linux")]
fn rename_exclusive(from: &std::ffi::CStr, to: &std::ffi::CStr) -> libc::c_long {
	// SAFETY: both pointers are live NUL-terminated paths, and the flag is
	// the documented no-replace one.
	unsafe {
		libc::syscall(
			libc::SYS_renameat2,
			libc::AT_FDCWD,
			from.as_ptr(),
			libc::AT_FDCWD,
			to.as_ptr(),
			libc::RENAME_NOREPLACE,
		)
	}
}

/// `renamex_np` with `RENAME_EXCL`: `EEXIST` when anything is at `to`.
#[cfg(target_os = "macos")]
fn rename_exclusive(from: &std::ffi::CStr, to: &std::ffi::CStr) -> libc::c_int {
	// SAFETY: both pointers are live NUL-terminated paths, and the flag is
	// the documented no-replace one.
	unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) }
}

/// `MoveFileExW` with no flag, so neither a replace nor a copy:
/// `ERROR_ALREADY_EXISTS` when anything is at `to`. A file in `from` that
/// another program (a virus scanner, an indexer) holds open without
/// sharing its deletion refuses the move with `ERROR_ACCESS_DENIED` or
/// `ERROR_SHARING_VIOLATION` for a moment; the move is tried again then, as
/// Git for Windows retries its renames.
#[cfg(windows)]
fn rename_exclusive(from: &Path, to: &Path) -> io::Result<()> {
	use std::os::windows::ffi::OsStrExt;

	use windows_sys::Win32::{
		Foundation::{ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION},
		Storage::FileSystem::MoveFileExW,
	};
	let wide = |path: &Path| {
		path
			.as_os_str()
			.encode_wide()
			.chain([0])
			.collect::<Vec<u16>>()
	};
	// A common dir found as a DOS or UNC path can pass MAX_PATH with the
	// staging name, and `MoveFileExW` takes a longer path only in its
	// verbatim form, which `fs::canonicalize` gives for the parents.
	let verbatim = |path: &Path| match (path.parent().map(fs::canonicalize), path.file_name()) {
		(Some(Ok(parent)), Some(name)) => parent.join(name),
		_ => path.to_path_buf(),
	};
	let (from_wide, to_wide) = (wide(verbatim(from).as_path()), wide(verbatim(to).as_path()));
	let mut attempt = 0;
	loop {
		// SAFETY: both pointers are live NUL-terminated wide paths, and no
		// flag lets the move replace anything.
		if unsafe { MoveFileExW(from_wide.as_ptr(), to_wide.as_ptr(), 0) } != 0 {
			return Ok(());
		}
		let err = io::Error::last_os_error();
		// The move failed and changed nothing; what is at `to` is why.
		if fs::symlink_metadata(to).is_ok() {
			return Err(io::Error::new(io::ErrorKind::AlreadyExists, err));
		}
		let busy = err
			.raw_os_error()
			.and_then(|code| u32::try_from(code).ok())
			.is_some_and(|code| code == ERROR_ACCESS_DENIED || code == ERROR_SHARING_VIOLATION);
		if !busy || attempt == 10 {
			return Err(err);
		}
		attempt += 1;
		std::thread::sleep(std::time::Duration::from_millis(10 * attempt));
	}
}

/// A test seam of [`rename_no_replace`], on the calling thread. It is
/// public because a crate's `cfg(test)` is off where another crate's tests
/// (omp-vcs) build it; production code does not call it.
#[doc(hidden)]
pub mod test_hooks {
	use std::cell::Cell;

	thread_local! {
		static EXCLUSIVE_RENAME_UNSUPPORTED: Cell<bool> = const { Cell::new(false) };
	}

	/// Makes [`super::rename_no_replace`] on this thread find no rename that
	/// replaces nothing, as on NFS or CIFS (`true`), or find it again
	/// (`false`).
	pub fn set_exclusive_rename_unsupported(unsupported: bool) {
		EXCLUSIVE_RENAME_UNSUPPORTED.with(|flag| flag.set(unsupported));
	}

	/// Whether [`set_exclusive_rename_unsupported`] holds on this thread.
	pub fn exclusive_rename_unsupported() -> bool {
		EXCLUSIVE_RENAME_UNSUPPORTED.with(Cell::get)
	}
}

/// `bytes` less every trailing `\n` and `\r`, as git strips the files above.
const fn trim_line_end(mut bytes: &[u8]) -> &[u8] {
	while let [rest @ .., b'\n' | b'\r'] = bytes {
		bytes = rest;
	}
	bytes
}

/// A path git wrote or printed. Git's paths are bytes on Unix, so any bytes
/// name a path there; elsewhere git writes UTF-8.
pub fn path_from_bytes(bytes: &[u8]) -> io::Result<PathBuf> {
	#[cfg(unix)]
	{
		use std::os::unix::ffi::OsStrExt as _;
		Ok(PathBuf::from(OsStr::from_bytes(bytes)))
	}
	#[cfg(not(unix))]
	{
		std::str::from_utf8(bytes)
			.map(PathBuf::from)
			.map_err(|err| invalid(format!("a path git wrote is not UTF-8: {err}")))
	}
}

fn invalid(message: String) -> io::Error {
	io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
	use std::{
		process::{Child, Command, Stdio},
		sync::{
			Arc,
			atomic::{AtomicUsize, Ordering},
		},
		thread,
		time::Duration,
	};

	use super::*;

	/// Where a child process of this test binary finds the common dir to
	/// lock.
	const CHILD_DIR: &str = "OMP_ISO_TEST_REGISTRATION_CHILD_DIR";
	/// The name of the files a child process writes, and whether it holds the
	/// lock until told to let go.
	const CHILD_NAME: &str = "OMP_ISO_TEST_REGISTRATION_CHILD_NAME";
	const CHILD_HOLD: &str = "OMP_ISO_TEST_REGISTRATION_CHILD_HOLD";
	/// With it, a child admitted under a holder waits, once admitted and
	/// before it takes its level's lock, until `go-<name>` is there.
	const CHILD_PAUSE: &str = "OMP_ISO_TEST_REGISTRATION_CHILD_PAUSE";

	/// Writes `<what>-<name>` in [`CHILD_DIR`] when this process is a child
	/// that [`child_command`] started, and nothing in any other process.
	fn child_says(what: &str) -> Option<(PathBuf, String)> {
		let dir = PathBuf::from(std::env::var_os(CHILD_DIR)?);
		let name = std::env::var(CHILD_NAME).ok()?;
		fs::write(child_file(&dir, what, &name), "").unwrap();
		Some((dir, name))
	}

	/// Test seam: a step admitted under a holder is about to take the lock of
	/// its level. With [`CHILD_PAUSE`] it writes `admitted-<name>` and waits
	/// for `go-<name>`.
	pub(super) fn before_the_level_lock(level: u32) {
		if level == 0 || std::env::var_os(CHILD_PAUSE).is_none() {
			return;
		}
		let Some((dir, name)) = child_says("admitted") else {
			return;
		};
		let go = child_file(&dir, "go", &name);
		let deadline = std::time::Instant::now() + Duration::from_mins(2);
		while !go.exists() && std::time::Instant::now() < deadline {
			thread::sleep(Duration::from_millis(2));
		}
	}

	/// Test seam: a step admitted under a holder found the holder's token
	/// gone once it held its level's lock (`fell-back-<name>`).
	pub(super) fn admitted_after_the_holder_let_go() {
		child_says("fell-back");
	}

	/// Test seam: a step that holds its level's lock is about to wait for the
	/// lock of a level past its own (`past-<name>`).
	pub(super) fn waits_for_a_level_past_its_own() {
		child_says("past");
	}

	/// A fresh directory of this test's own.
	fn scratch(name: &str) -> PathBuf {
		static NEXT: AtomicUsize = AtomicUsize::new(0);
		let dir = std::env::temp_dir().join(format!(
			"omp-iso-registration-{name}-{}-{}",
			std::process::id(),
			NEXT.fetch_add(1, Ordering::Relaxed)
		));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();
		dir
	}

	/// Steps of one repository never overlap; another repository's step does
	/// not wait for them.
	#[test]
	fn one_step_per_repository_at_a_time() {
		let dir = scratch("steps");
		let (a, b) = (dir.join("a"), dir.join("b"));
		fs::create_dir_all(&a).unwrap();
		fs::create_dir_all(&b).unwrap();
		let inside = Arc::new(AtomicUsize::new(0));
		let most = Arc::new(AtomicUsize::new(0));
		let workers: Vec<_> = (0..8)
			.map(|_| {
				let (a, inside, most) = (a.clone(), Arc::clone(&inside), Arc::clone(&most));
				thread::spawn(move || {
					let _guard = lock_worktree_registrations(&a).unwrap();
					let now = inside.fetch_add(1, Ordering::SeqCst) + 1;
					most.fetch_max(now, Ordering::SeqCst);
					thread::sleep(Duration::from_millis(5));
					inside.fetch_sub(1, Ordering::SeqCst);
				})
			})
			.collect();
		let held = lock_worktree_registrations(&a).unwrap();
		// Another repository's lock is free while `a`'s is held.
		drop(lock_worktree_registrations(&b).unwrap());
		drop(held);
		for worker in workers {
			worker.join().unwrap();
		}
		assert_eq!(most.load(Ordering::SeqCst), 1);
		let _ = fs::remove_dir_all(dir);
	}

	/// A lock file that cannot be opened refuses the lock: the step that
	/// asked does not run under a lock of this process alone.
	#[test]
	fn a_lock_file_that_cannot_be_opened_refuses_the_lock() {
		let dir = scratch("refused");
		fs::create_dir(dir.join(LOCK_FILE)).unwrap();
		let err = lock_worktree_registrations(&dir)
			.err()
			.expect("a lock it could not take");
		assert!(err.to_string().contains(LOCK_FILE), "{err}");
		// Nothing holds the lock after the refusal.
		assert!(!table().held.contains(&fs::canonicalize(&dir).unwrap()));
		let missing = dir.join("missing");
		assert!(lock_worktree_registrations(&missing).is_err(), "a common dir that is not there");
		let _ = fs::remove_dir_all(dir);
	}

	/// The holder's token is in the lock file while it holds the lock, and
	/// gone once it lets go.
	#[test]
	fn the_holder_writes_its_token_and_clears_it() {
		let dir = scratch("token");
		let held = lock_worktree_registrations(&dir).unwrap();
		let (name, value) = held.holder_env().expect("a holder of the OS lock");
		assert_eq!(name, HOLDER_ENV);
		let key = fs::canonicalize(&dir).unwrap();
		assert_eq!(holder_admits(&value, &key), Some(0), "{value:?}");
		drop(held);
		assert_eq!(fs::read(dir.join(LOCK_FILE)).unwrap(), b"");
		assert_eq!(holder_admits(&value, &key), None, "a marker of a holder that let go");
		let _ = fs::remove_dir_all(dir);
	}

	/// A marker that names another repository, a process that no longer runs,
	/// a level whose file does not hold its token, or nothing readable admits
	/// no step.
	#[test]
	fn a_marker_of_another_repository_or_a_gone_holder_admits_nothing() {
		let dir = scratch("marker");
		let other = scratch("marker-other");
		let held = lock_worktree_registrations(&dir).unwrap();
		let (_, value) = held.holder_env().unwrap();
		let key = fs::canonicalize(&dir).unwrap();
		assert_eq!(holder_admits(&value, &fs::canonicalize(&other).unwrap()), None);
		let token = fs::read_to_string(dir.join(LOCK_FILE)).unwrap();
		let mut gone = Command::new(std::env::current_exe().unwrap())
			.arg("--list")
			.stdout(Stdio::null())
			.spawn()
			.unwrap();
		let gone_pid = gone.id();
		gone.wait().unwrap();
		let marker = |pid: u32, level: u32| {
			let mut marker = OsString::from(format!("{pid}:{token}:{level}:"));
			marker.push(key.as_os_str());
			marker
		};
		assert_eq!(holder_admits(&marker(std::process::id(), 0), &key), Some(0), "control");
		assert_eq!(holder_admits(&marker(gone_pid, 0), &key), None, "a process that exited");
		assert_eq!(holder_admits(&marker(std::process::id(), 1), &key), None, "another level");
		for junk in ["", "1", "x:y:z", &format!("0:{token}:0:"), &format!("1:{token}::")] {
			assert_eq!(holder_admits(OsStr::new(junk), &key), None, "{junk:?}");
		}
		drop(held);
		let _ = fs::remove_dir_all(dir);
		let _ = fs::remove_dir_all(other);
	}

	/// The file `<what>-<name>` that the child `name` writes or reads in the
	/// common dir `dir`.
	fn child_file(dir: &Path, what: &str, name: &str) -> PathBuf {
		dir.join(format!("{what}-{name}"))
	}

	/// The command that runs [`take_the_lock_in_a_child`] in a child process
	/// of this test binary for the common dir `dir`, with `marker` as its
	/// [`HOLDER_ENV`]. With `hold`, the child holds the lock until
	/// `release-<name>` is there.
	fn child_command(dir: &Path, marker: Option<&OsStr>, name: &str, hold: bool) -> Command {
		let mut command = Command::new(std::env::current_exe().unwrap());
		command
			.args([
				"--exact",
				"worktree_registration::tests::take_the_lock_in_a_child",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env(CHILD_DIR, dir)
			.env(CHILD_NAME, name)
			.env_remove(CHILD_HOLD)
			.env_remove(CHILD_PAUSE)
			.env_remove(HOLDER_ENV)
			.stdout(Stdio::piped())
			.stderr(Stdio::piped());
		if hold {
			command.env(CHILD_HOLD, "1");
		}
		if let Some(marker) = marker {
			command.env(HOLDER_ENV, marker);
		}
		command
	}

	/// Starts [`child_command`].
	fn child_takes_the_lock(dir: &Path, marker: Option<&OsStr>, name: &str, hold: bool) -> Child {
		child_command(dir, marker, name, hold).spawn().unwrap()
	}

	/// Waits until the child `name` has written one of the files `whats`, or
	/// exits, or a minute passes. The first of `whats`, in that order, that
	/// is there; none when the child wrote none of them.
	fn child_reached<'a>(
		child: &mut Child,
		dir: &Path,
		name: &str,
		whats: &[&'a str],
	) -> Option<&'a str> {
		let deadline = std::time::Instant::now() + Duration::from_mins(1);
		loop {
			let exited = child.try_wait().unwrap().is_some();
			if let Some(what) = whats
				.iter()
				.find(|what| child_file(dir, what, name).exists())
			{
				return Some(*what);
			}
			if exited || std::time::Instant::now() >= deadline {
				return None;
			}
			thread::sleep(Duration::from_millis(2));
		}
	}

	/// Waits until the child `name` writes `waiting-<name>` (it is inside the
	/// wait for the lock) or exits. True when it is waiting.
	fn child_waits(child: &mut Child, dir: &Path, name: &str) -> bool {
		let waiting = child_file(dir, "waiting", name);
		loop {
			if waiting.exists() {
				return true;
			}
			if child.try_wait().unwrap().is_some() {
				return waiting.exists();
			}
			thread::sleep(Duration::from_millis(2));
		}
	}

	/// Waits until the child `name` has taken the lock, or exits, or a minute
	/// passes: a child that waits for a lock nobody lets go waits for ever.
	/// True when it took the lock.
	fn child_took(child: &mut Child, dir: &Path, name: &str) -> bool {
		let took = child_file(dir, "took", name);
		let deadline = std::time::Instant::now() + Duration::from_mins(1);
		while std::time::Instant::now() < deadline {
			if took.exists() {
				return true;
			}
			if child.try_wait().unwrap().is_some() {
				return took.exists();
			}
			thread::sleep(Duration::from_millis(2));
		}
		false
	}

	/// Asserts the child exited 0 after running its test.
	fn child_finished(child: Child) {
		let output = child.wait_with_output().unwrap();
		let stdout = String::from_utf8_lossy(&output.stdout);
		assert!(output.status.success(), "{stdout}{}", String::from_utf8_lossy(&output.stderr));
		assert!(stdout.contains("1 passed"), "the child ran no test: {stdout}");
	}

	/// The lock holds across processes: a child process gets it only after
	/// this process lets go of it. The child says when it is inside the wait
	/// for the lock, so the lock is let go only then.
	#[test]
	fn another_process_waits_for_the_lock() {
		let dir = scratch("processes");
		let held = lock_worktree_registrations(&dir).unwrap();
		let mut child = child_takes_the_lock(&dir, None, "child", false);
		let waited = child_waits(&mut child, &dir, "child");
		let took_while_held = child_file(&dir, "took", "child").exists();
		drop(held);
		child_finished(child);
		assert!(waited, "the child never waited for the lock this process held");
		assert!(!took_while_held, "the child took the lock while this process held it");
		assert!(child_file(&dir, "took", "child").exists(), "the child never took the lock");
		let _ = fs::remove_dir_all(dir);
	}

	/// A child given the holder's marker, as a hook of the holder's git
	/// command is, takes the lock while the holder holds it. Given the same
	/// marker after the holder let go, while the lock is held again, it waits
	/// like any other process.
	#[test]
	fn a_hook_of_the_holder_runs_under_its_lock_until_it_lets_go() {
		let dir = scratch("reentry");
		let held = lock_worktree_registrations(&dir).unwrap();
		let (_, marker) = held.holder_env().unwrap();
		let mut child = child_takes_the_lock(&dir, Some(&marker), "hook", false);
		let took_while_held = child_took(&mut child, &dir, "hook");
		// A child that waits for the lock would wait for ever: let it go.
		drop(held);
		child_finished(child);
		assert!(took_while_held, "a child with the holder's marker waited for the holder's lock");

		let again = lock_worktree_registrations(&dir).unwrap();
		let mut child = child_takes_the_lock(&dir, Some(&marker), "late", false);
		let waited = child_waits(&mut child, &dir, "late");
		let took_while_held = child_file(&dir, "took", "late").exists();
		drop(again);
		child_finished(child);
		assert!(waited, "a child with a marker of a holder that let go did not wait");
		assert!(!took_while_held, "a stale marker let a child take a held lock");
		let _ = fs::remove_dir_all(dir);
	}

	/// A hook of the holder may start two omp steps and wait for both. Both
	/// run under the holder's lock, and one after the other: the second waits
	/// while the first holds the lock, and takes it once the first lets go.
	#[test]
	fn the_steps_a_holders_hooks_run_take_turns() {
		let dir = scratch("siblings");
		let held = lock_worktree_registrations(&dir).unwrap();
		let (_, marker) = held.holder_env().unwrap();
		let mut first = child_takes_the_lock(&dir, Some(&marker), "first", true);
		let first_took = child_took(&mut first, &dir, "first");
		let mut second = child_takes_the_lock(&dir, Some(&marker), "second", false);
		let second_waited = first_took && child_waits(&mut second, &dir, "second");
		let both_held = child_file(&dir, "took", "second").exists();
		fs::write(child_file(&dir, "release", "first"), "").unwrap();
		drop(held);
		child_finished(first);
		child_finished(second);
		assert!(first_took, "the first step of the holder's hook never took the lock");
		assert!(!both_held, "the second step took the lock while the first held it");
		assert!(second_waited, "the second step never waited for the first");
		assert!(child_file(&dir, "took", "second").exists(), "the second step never took the lock");
		let _ = fs::remove_dir_all(dir);
	}

	/// A step that a holder's hook runs gives its own git commands its own
	/// marker: a hook of theirs runs its omp step under that step's lock,
	/// while the step holds it.
	#[test]
	fn a_hook_of_a_step_under_a_holder_runs_under_that_step() {
		let dir = scratch("nested");
		let held = lock_worktree_registrations(&dir).unwrap();
		let (_, marker) = held.holder_env().unwrap();
		let mut outer = child_takes_the_lock(&dir, Some(&marker), "outer", true);
		let outer_took = child_took(&mut outer, &dir, "outer");
		let inner_marker =
			fs::read_to_string(child_file(&dir, "marker", "outer")).unwrap_or_default();
		let mut inner = child_takes_the_lock(&dir, Some(OsStr::new(&inner_marker)), "inner", false);
		let inner_took = outer_took && child_took(&mut inner, &dir, "inner");
		fs::write(child_file(&dir, "release", "outer"), "").unwrap();
		drop(held);
		child_finished(outer);
		child_finished(inner);
		assert!(outer_took, "the step of the holder's hook never took the lock");
		assert!(inner_marker.contains(":1:"), "the step's marker is not of level 1: {inner_marker}");
		assert!(inner_took, "a hook of the step waited for the step's lock");
		let _ = fs::remove_dir_all(dir);
	}

	/// A hook can leave a step it started under the holder running after its
	/// git command exits (it put the step in the background); the holder then
	/// lets go while that step still holds the next level's lock. A step of
	/// no holder that takes the lock then waits for that step too: the two
	/// would write registrations at once.
	#[test]
	fn a_step_a_holders_hook_left_running_holds_off_the_next_step() {
		let dir = scratch("left-running");
		let held = lock_worktree_registrations(&dir).unwrap();
		let (_, marker) = held.holder_env().unwrap();
		let mut left = child_takes_the_lock(&dir, Some(&marker), "left", true);
		let left_took = child_took(&mut left, &dir, "left");
		drop(held);
		let mut next = child_takes_the_lock(&dir, None, "next", false);
		// The next step either takes the lock, or says it waits for the level
		// past its own, which the left step holds until it is let go below.
		let reached = if left_took {
			child_reached(&mut next, &dir, "next", &["took", "past"])
		} else {
			None
		};
		fs::write(child_file(&dir, "release", "left"), "").unwrap();
		child_finished(left);
		child_finished(next);
		assert!(left_took, "the step of the holder's hook never took the lock");
		assert_eq!(
			reached,
			Some("past"),
			"the next step took the lock while a step the holder's hook left running held level 1"
		);
		assert!(child_file(&dir, "took", "next").exists(), "the next step never took the lock");
		let _ = fs::remove_dir_all(dir);
	}

	/// A step a hook of the holder starts, admitted just before the holder
	/// lets go and another step takes the lock, does not run under that other
	/// step: once it holds the next level's lock it finds the holder's token
	/// gone, and waits for the lock as a step of no holder. The child waits,
	/// once admitted, until the next step holds the lock.
	#[test]
	fn a_step_admitted_as_its_holder_lets_go_waits_for_the_next_holder() {
		let dir = scratch("admitted-late");
		let held = lock_worktree_registrations(&dir).unwrap();
		let (_, marker) = held.holder_env().unwrap();
		let mut late = child_command(&dir, Some(&marker), "late", false)
			.env(CHILD_PAUSE, "1")
			.spawn()
			.unwrap();
		let admitted = child_reached(&mut late, &dir, "late", &["admitted"]).is_some();
		drop(held);
		let next = lock_worktree_registrations(&dir).unwrap();
		fs::write(child_file(&dir, "go", "late"), "").unwrap();
		let reached = if admitted {
			child_reached(&mut late, &dir, "late", &["took", "fell-back"])
		} else {
			None
		};
		drop(next);
		child_finished(late);
		assert!(admitted, "the step was never admitted under the holder");
		assert_eq!(
			reached,
			Some("fell-back"),
			"a step admitted under a holder that let go took level 1 while the next step held the \
			 lock"
		);
		assert!(child_file(&dir, "took", "late").exists(), "the step never took the lock");
		let _ = fs::remove_dir_all(dir);
	}

	/// A step of level 1 that was killed leaves its token in the file of its
	/// level, and its process can still look alive (a zombie, or a new process
	/// with its pid; this process stands in for it). A process that a hook of
	/// that step started carries its marker. Once the next step holds the
	/// lock, the marker admits nothing: the step emptied level 1 as it passed.
	#[test]
	fn a_token_a_killed_step_left_admits_nothing_once_the_next_step_holds_the_lock() {
		let dir = scratch("killed");
		let key = fs::canonicalize(&dir).unwrap();
		let token = "0123456789abcdef0123456789abcdef";
		fs::write(dir.join(lock_file_name(1)), token).unwrap();
		let mut marker = OsString::from(format!("{}:{token}:1:", std::process::id()));
		marker.push(key.as_os_str());
		let before = holder_admits(&marker, &key);
		let held = lock_worktree_registrations(&dir).unwrap();
		let after = holder_admits(&marker, &key);
		drop(held);
		assert_eq!(before, Some(1), "control: the killed step's marker admits before");
		assert_eq!(
			after, None,
			"the killed step's token admitted a step while the next step held the lock"
		);
		let _ = fs::remove_dir_all(dir);
	}

	/// Run by the tests above in a child process: asks for the lock of
	/// [`CHILD_DIR`], writes `waiting-<name>` once a thread of this process
	/// is inside the wait for it, and `took-<name>` once it has it. With
	/// [`CHILD_HOLD`] it writes its marker to `marker-<name>` and holds the
	/// lock until `release-<name>` is there.
	#[test]
	#[ignore = "run by the cross-process tests above, in a child process"]
	fn take_the_lock_in_a_child() {
		let dir = PathBuf::from(std::env::var_os(CHILD_DIR).expect("run by another test"));
		let name = std::env::var(CHILD_NAME).expect("run by another test");
		let hold = std::env::var_os(CHILD_HOLD).is_some();
		let took = child_file(&dir, "took", &name);
		let watcher = {
			let (dir, took) = (dir.clone(), took.clone());
			let waiting = child_file(&dir, "waiting", &name);
			thread::spawn(move || {
				while !took.exists() {
					if threads_waiting_for(&dir) > 0 {
						fs::write(waiting, "").unwrap();
						return;
					}
					thread::sleep(Duration::from_millis(1));
				}
			})
		};
		let guard = lock_worktree_registrations(&dir).unwrap();
		if hold {
			let (_, marker) = guard.holder_env().unwrap();
			fs::write(child_file(&dir, "marker", &name), marker.to_str().unwrap()).unwrap();
		}
		fs::write(&took, "").unwrap();
		if hold {
			let release = child_file(&dir, "release", &name);
			let deadline = std::time::Instant::now() + Duration::from_mins(2);
			while !release.exists() && std::time::Instant::now() < deadline {
				thread::sleep(Duration::from_millis(2));
			}
		}
		drop(guard);
		watcher.join().unwrap();
	}

	/// A git directory as git makes one: `HEAD`, `objects` and `refs`.
	fn git_dir_at(dir: &Path) {
		fs::create_dir_all(dir.join("objects")).unwrap();
		fs::create_dir_all(dir.join("refs")).unwrap();
		fs::write(dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
	}

	/// A registration named `name` in the `worktrees/` of the git dir
	/// `common`, as `git worktree add` makes one: `HEAD` and `commondir`.
	fn registration_at(common: &Path, name: &OsStr) -> PathBuf {
		let admin = common.join("worktrees").join(name);
		fs::create_dir_all(&admin).unwrap();
		fs::write(admin.join("HEAD"), format!("{}\n", "a".repeat(40))).unwrap();
		fs::write(admin.join("commondir"), "../..\n").unwrap();
		admin
	}

	/// What git accepts in a `.git` file, and what it refuses.
	#[test]
	fn read_gitfile_reads_what_git_reads() {
		let dir = scratch("gitfile");
		let common = dir.join("repo").join(".git");
		git_dir_at(&common);
		let admin = registration_at(&common, OsStr::new("a"));
		let tree = dir.join("tree");
		fs::create_dir(&tree).unwrap();
		let file = tree.join(".git");
		let absolute = admin.display().to_string();
		for (text, named) in [
			(format!("gitdir: {absolute}\n"), Some(admin.clone())),
			(format!("gitdir: {absolute}\r\n\n"), Some(admin.clone())),
			(
				"gitdir: ../repo/.git/worktrees/a".to_owned(),
				Some(tree.join("../repo/.git/worktrees/a")),
			),
			(format!("gitdir: {absolute} \n"), None),
			(format!("gitdir:{absolute}\n"), None),
			("gitdir: \n".to_owned(), None),
			(String::new(), None),
		] {
			fs::write(&file, &text).unwrap();
			let read = read_gitfile(&file);
			match &named {
				Some(named) => assert_eq!(&read.unwrap(), named, "{text:?}"),
				None => {
					assert_eq!(read.unwrap_err().kind(), io::ErrorKind::InvalidData, "{text:?}");
				},
			}
		}
		fs::remove_file(admin.join("HEAD")).unwrap();
		fs::write(&file, format!("gitdir: {absolute}\n")).unwrap();
		let read = read_gitfile(&file);
		assert_eq!(
			read.map_err(|err| err.kind()),
			Err(io::ErrorKind::InvalidData),
			"a registration without HEAD"
		);
		let _ = fs::remove_dir_all(dir);
	}

	/// What git takes for a git directory: a registration whose `HEAD` is
	/// gone or holds no ref or object id, or whose common dir lacks `refs`
	/// or `objects`, is none.
	#[test]
	fn is_git_directory_takes_what_git_takes() {
		let dir = scratch("gitdir");
		let common = dir.join(".git");
		git_dir_at(&common);
		assert!(is_git_directory(&common), "control: a repository's git dir");
		let admin = registration_at(&common, OsStr::new("a"));
		for (head, takes) in [
			(format!("{}\n", "a".repeat(40)), true),
			(format!("{}\n", "b".repeat(64)), true),
			("ref: refs/heads/main\n".to_owned(), true),
			("ref:\t refs/heads/main".to_owned(), true),
			("ref: heads/main\n".to_owned(), false),
			(format!("{}\n", "a".repeat(39)), false),
			(format!("{}\n", "g".repeat(40)), false),
			(String::new(), false),
		] {
			fs::write(admin.join("HEAD"), &head).unwrap();
			assert_eq!(is_git_directory(&admin), takes, "HEAD {head:?}");
		}
		fs::remove_file(admin.join("HEAD")).unwrap();
		assert!(!is_git_directory(&admin), "a registration without HEAD");
		#[cfg(unix)]
		{
			std::os::unix::fs::symlink("refs/heads/main", admin.join("HEAD")).unwrap();
			assert!(is_git_directory(&admin), "a HEAD symlink into refs/");
			fs::remove_file(admin.join("HEAD")).unwrap();
			std::os::unix::fs::symlink("heads/main", admin.join("HEAD")).unwrap();
			assert!(!is_git_directory(&admin), "a HEAD symlink elsewhere");
			fs::remove_file(admin.join("HEAD")).unwrap();
		}
		fs::write(admin.join("HEAD"), "ref: refs/heads/main\n").unwrap();
		assert!(is_git_directory(&admin), "control: the registration again");
		fs::write(admin.join("commondir"), "\n").unwrap();
		assert!(!is_git_directory(&admin), "an empty commondir");
		fs::remove_file(admin.join("commondir")).unwrap();
		assert!(!is_git_directory(&admin), "no commondir: a common dir of its own, no objects");
		fs::write(admin.join("commondir"), "../..\n").unwrap();
		assert!(is_git_directory(&admin), "control: commondir again");
		fs::remove_dir(common.join("refs")).unwrap();
		assert!(!is_git_directory(&admin), "a common dir without refs");
		let _ = fs::remove_dir_all(dir);
	}

	/// A `.git` file, `gitdir` and `commondir` may hold any bytes on Unix.
	/// A filesystem that refuses a name that is not UTF-8 (APFS answers
	/// `EILSEQ`) cannot hold such a registration: the row says so and tests
	/// nothing there.
	#[cfg(unix)]
	#[test]
	fn registration_files_name_paths_that_are_not_utf8() {
		use std::os::unix::ffi::OsStrExt as _;

		let dir = scratch("bytes");
		let common = dir.join("repo").join(".git");
		git_dir_at(&common);
		let name = OsStr::from_bytes(b"odd_\xff");
		let worktrees = common.join("worktrees");
		fs::create_dir_all(&worktrees).unwrap();
		match fs::create_dir(worktrees.join(name)) {
			Ok(()) => {},
			Err(err) if err.raw_os_error() == Some(libc::EILSEQ) => {
				eprintln!(
					"UNKNOWN: the file system refuses a name that is not UTF-8 ({err}); untested"
				);
				let _ = fs::remove_dir_all(dir);
				return;
			},
			Err(err) => panic!("make the registration odd_\\xff: {err}"),
		}
		let admin = registration_at(&common, name);
		fs::write(admin.join("gitdir"), b"/trees/odd_\xff/.git\n").unwrap();
		let mut pointer = b"gitdir: ".to_vec();
		pointer.extend_from_slice(admin.as_os_str().as_bytes());
		pointer.push(b'\n');
		fs::write(dir.join(".git"), pointer).unwrap();
		assert_eq!(
			registered_checkout(&admin).unwrap(),
			Path::new(OsStr::from_bytes(b"/trees/odd_\xff"))
		);
		assert_eq!(registered_common_dir(&admin).unwrap(), admin.join("../.."));
		assert_eq!(read_gitfile(&dir.join(".git")).unwrap(), admin);
		fs::write(admin.join("commondir"), b"\n").unwrap();
		assert!(registered_common_dir(&admin).is_err(), "an empty commondir");
		fs::remove_file(admin.join("commondir")).unwrap();
		assert!(registered_common_dir(&admin).is_err(), "a missing commondir");
		fs::write(admin.join("gitdir"), b"/trees/odd/notgit\n").unwrap();
		assert!(registered_checkout(&admin).is_err(), "a gitdir that names no .git");
		let _ = fs::remove_dir_all(dir);
	}
}
