//! One lock per git repository for the steps that write or delete a linked
//! worktree's registration (`<common dir>/worktrees/<id>`).
//!
//! Git takes no lock there. `git worktree add` reads every registration (each
//! one's `gitdir`, `commondir` and `HEAD`) and dies when another add is still
//! writing one (`fatal: failed to read .git/worktrees/m/commondir: Success`:
//! the file exists and is still empty) or a removal is deleting one. Isolated
//! subagents that start together in one repository each add a worktree (the
//! rcopy backend) and soon delete its registration again (pi-vcs
//! `detach_git_dir`), so without this lock one of them fails now and then.
//! Each step that writes or deletes a registration holds the lock of its
//! repository; the slow work around them (the checkout, the post-checkout
//! hook, copying uncommitted changes) runs outside it.
//!
//! The lock holds across omp processes: its holder also holds the OS lock
//! (`flock`, `LockFileEx`) of [`LOCK_FILE`] in the common dir, and names its
//! process in [`HOLDER_FILE`] ([`name_holder`]). A wait for the lock is
//! bounded and visible: past [`WAIT_NOTICE`] it says once which process holds
//! it, past [`WAIT_LIMIT`] it gives up with
//! [`RegistrationLockError::TimedOut`], and the start it waits for can cancel
//! it ([`with_wait_hooks`]). Only a lock file that cannot be created for want
//! of permission (or on a read-only filesystem), or whose filesystem refuses
//! file locks (`ENOLCK`, as on an NFS mount without a lock daemon), makes the
//! lock fall back to one within this process, which it says once. Any other
//! failure to open or lock the file is waited out like a held lock: a Windows
//! sharing violation, for one, is another process that has the file open.
//!
//! A holder that died (killed during its `git worktree add`) can leave a
//! registration half written, which every later `git worktree add` of the
//! repository dies on. Before an omp step writes a registration it records an
//! intent ([`RegistrationGuard::intend`], [`INTENT_FILE`]): the registration's
//! name, its own pid and that pid's start time. The next holder removes a
//! half-written registration only when an intent names it and its writer is
//! dead: the pid is gone, or now names a process that started at another
//! time ([`remove_dead_writers_registrations`]). When that removal fails (a
//! permission taken away, a file another process keeps open), the intent
//! stays, also past the intents of the holders after it, and each later
//! holder tries again. It reads that registration alone: every start of the
//! repository waits for the lock, twice, so what a holder does under it adds
//! up over a burst of starts. A half-written registration that no intent
//! names is left alone and told once: a `git worktree add` run outside omp,
//! which takes no lock (stock Git takes none either), may be writing it. A
//! holder looks for those at most once per [`UNCLAIMED_LOOK_INTERVAL`]
//! ([`tell_unclaimed_registrations`]), and at once after a `git worktree add`
//! under the lock failed ([`RegistrationGuard::tell_after_failed_add`]): such
//! an add dies on one, so its start hears why with the failure.

use std::{
	cell::RefCell,
	collections::{HashMap, HashSet},
	fmt,
	fs::{self, File, OpenOptions, TryLockError},
	io::{self, Read as _, Write},
	path::{Component, Path, PathBuf},
	sync::{Arc, Condvar, LazyLock, Mutex, PoisonError},
	thread,
	time::{Duration, Instant},
};

use crate::git_process::git_spelling;

/// The file in a repository's common dir whose OS lock an omp process holds
/// while it writes or deletes a registration of that repository. It is never
/// deleted: a process that opened it before a deletion would lock the deleted
/// file while the next one locks its successor.
const LOCK_FILE: &str = "omp-worktree-registrations.lock";

/// Beside [`LOCK_FILE`]: the pid of the process that last took the lock, for
/// the notice of a wait. A file of its own because Windows lets no other
/// process read a locked file.
const HOLDER_FILE: &str = "omp-worktree-registrations.holder";

/// Beside [`LOCK_FILE`]: the intent of the holder that is writing a
/// registration now (the registration's name, the holder's pid and that
/// pid's start time, and the checkout), removed when it lets go of the lock;
/// after it, the intents of dead writers whose registration a holder could
/// not remove, which stay for the next holder. One file, as one holder at a
/// time writes.
const INTENT_FILE: &str = "omp-worktree-registrations.intent";

/// How long a wait goes on before it says which process holds the lock.
pub const WAIT_NOTICE: Duration = Duration::from_secs(5);

/// How long a wait goes on before it gives up.
///
/// A holder keeps the lock for one `git worktree add` (rcopy kills a git call
/// after 10 minutes) or a few file operations (pi-vcs), so this is longer than
/// a live holder can keep it.
pub const WAIT_LIMIT: Duration = Duration::from_mins(11);

/// Longest pause between two tries of the lock file; the first pauses are
/// shorter, as most holders let go within milliseconds.
const MAX_PAUSE: Duration = Duration::from_millis(25);

/// Longest wait on [`RELEASED`] before a waiter of this process checks again
/// whether its start was cancelled or its time is up.
const IN_PROCESS_PAUSE: Duration = Duration::from_millis(50);

/// How long after a holder of this process looked over every registration of
/// a repository for half-written ones that no intent names
/// ([`tell_unclaimed_registrations`]) the next one looks again. The look reads
/// each registration under the lock.
const UNCLAIMED_LOOK_INTERVAL: Duration = Duration::from_mins(1);

/// Common dirs whose registrations this process is writing or deleting now.
static HELD: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);
/// Signalled each time a common dir leaves [`HELD`].
static RELEASED: Condvar = Condvar::new();
/// Common dirs whose fall-back to a lock within this process has been told.
static TOLD_FALLBACK: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);
/// Half-written registrations whose being left alone has been told.
static TOLD_UNCLAIMED: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);
/// When a holder of this process next looks over the registrations of each
/// common dir for half-written ones that no intent names: one
/// [`UNCLAIMED_LOOK_INTERVAL`] after the last look.
static UNCLAIMED_LOOK_DUE: LazyLock<Mutex<HashMap<PathBuf, Instant>>> =
	LazyLock::new(Mutex::default);
/// When this process started, as [`process_start`] reads it.
static OWN_START: LazyLock<Option<u64>> = LazyLock::new(|| process_start(std::process::id()));

/// What the start a thread runs for hears from, and asks of, the
/// registration-lock waits on that thread ([`with_wait_hooks`]).
#[derive(Clone)]
pub struct WaitHooks {
	cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
	notice:    Arc<dyn Fn(&str) + Send + Sync>,
}

impl WaitHooks {
	/// `cancelled` is asked between tries of the lock: `true` ends the wait;
	/// `notice` is told what the waits have to say (who holds the lock, a
	/// fall-back, a dead holder's registration removed).
	pub fn new(
		cancelled: impl Fn() -> bool + Send + Sync + 'static,
		notice: impl Fn(&str) + Send + Sync + 'static,
	) -> Self {
		Self { cancelled: Arc::new(cancelled), notice: Arc::new(notice) }
	}
}

thread_local! {
	static HOOKS: RefCell<Option<WaitHooks>> = const { RefCell::new(None) };
}

/// Run `work` with `hooks` for the registration-lock waits it makes on this
/// thread.
///
/// Those are the waits of the start the natives run: rcopy's `start` and
/// pi-vcs `detach_git_dir`. Without hooks a wait is never cancelled and its
/// notices go nowhere.
pub fn with_wait_hooks<R>(hooks: WaitHooks, work: impl FnOnce() -> R) -> R {
	struct Restore(Option<WaitHooks>);
	impl Drop for Restore {
		fn drop(&mut self) {
			let previous = self.0.take();
			HOOKS.with(|slot| *slot.borrow_mut() = previous);
		}
	}
	let _restore = Restore(HOOKS.with(|slot| slot.replace(Some(hooks))));
	work()
}

/// Tell `message` to this thread's [`WaitHooks`]; whether any heard it.
fn notice(message: &str) -> bool {
	let hooks = HOOKS.with(|slot| slot.borrow().clone());
	hooks.is_some_and(|hooks| {
		(hooks.notice)(message);
		true
	})
}

/// Whether this thread's start was cancelled.
fn cancelled() -> bool {
	let hooks = HOOKS.with(|slot| slot.borrow().clone());
	hooks.is_some_and(|hooks| (hooks.cancelled)())
}

/// Why a wait for a registration lock ended without it. Each message starts
/// with the error's name, which callers can match.
#[derive(Debug, Clone)]
pub enum RegistrationLockError {
	/// Waited [`WAIT_LIMIT`].
	TimedOut {
		common_dir: PathBuf,
		waited:     Duration,
		/// Who held the lock when the wait gave up (`held by pid 1234`).
		holder:     String,
	},
	/// The start that waited was cancelled.
	Cancelled { common_dir: PathBuf },
}

impl fmt::Display for RegistrationLockError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::TimedOut { common_dir, waited, holder } => write!(
				f,
				"WorktreeRegistrationLockTimeout: gave up after {}s waiting for the worktree \
				 registration lock of {} ({holder})",
				waited.as_secs(),
				common_dir.display()
			),
			Self::Cancelled { common_dir } => write!(
				f,
				"WorktreeRegistrationLockCancelled: the start was cancelled while it waited for the \
				 worktree registration lock of {}",
				common_dir.display()
			),
		}
	}
}

impl std::error::Error for RegistrationLockError {}

impl From<RegistrationLockError> for crate::IsoError {
	fn from(err: RegistrationLockError) -> Self {
		Self::other(err.to_string())
	}
}

/// Held while one worktree registration of a repository is written or
/// deleted; dropping it lets the next step of that repository run.
#[must_use = "the lock is released when the guard is dropped"]
pub struct RegistrationGuard {
	key:      PathBuf,
	/// The OS lock of [`LOCK_FILE`]; `None` while it is not taken yet, and
	/// where it fell back to this process only.
	file:     Option<File>,
	/// The registration this holder recorded its intent to write
	/// ([`INTENT_FILE`]), once it did.
	intended: Option<String>,
	/// The intents of dead writers whose half-written registration this
	/// holder could not remove ([`remove_dead_writers_registrations`]). They
	/// stay in [`INTENT_FILE`], after this holder's own, for the next holder.
	kept:     Vec<Intent>,
	/// Whether this holder could not read [`INTENT_FILE`] as its last write
	/// left it ([`restore_staged_intents`]). It then knows no
	/// record in it and writes over none: it records no intent of its own, so
	/// it writes no registration, and leaves the record for a holder that can
	/// read it.
	unread:   bool,
	/// The half-written registrations no intent names that this holder told
	/// as it took the lock ([`tell_unclaimed_registrations`]).
	told:     Vec<PathBuf>,
}

impl RegistrationGuard {
	/// Record, before this holder writes the registration `name` for the
	/// checkout `checkout`, that it does, so that the next holder can remove
	/// it should this process die half way. The checkout is recorded the way
	/// `git worktree add` records it ([`as_git_records_it`]), so that the two
	/// records of one checkout read the same where the caller named it
	/// through a symlink; as given, where that spelling cannot be read. A
	/// no-op under the fallback to this process, where no intent is read, and
	/// where this process cannot read its own start time.
	pub fn intend(&mut self, name: &str, checkout: &Path) -> io::Result<()> {
		let (Some(_), Some(start)) = (&self.file, *OWN_START) else {
			return Ok(());
		};
		// A record this holder could not read holds what it does not know.
		// Writing its own over it would take away the one thing that names
		// the registrations dead writers left, so it writes none and the
		// step that would register goes no further.
		if self.unread {
			return Err(io::Error::other(format!(
				"{INTENT_FILE} could not be read as its last write left it, so this registration \
				 cannot be recorded in it"
			)));
		}
		let checkout = as_git_records_it(checkout).unwrap_or_else(|_| checkout.to_path_buf());
		let mut record = intent_record(name, std::process::id(), start, &checkout);
		// The dead writers' intents this holder kept stay after its own.
		record.extend(self.kept.iter().map(Intent::record));
		self.intended = Some(name.to_owned());
		write_intents(&self.key, &record).map_err(Unwritten::into_error)
	}

	/// [`Self::intend`] for the registration `git worktree add <checkout>`
	/// is about to write: [`git_worktree_name`] of `checkout`, or that name
	/// with the first number that is free appended, as Git names it. Records
	/// nothing where that function names nothing: what such an add leaves
	/// half written is then left alone.
	pub fn intend_add(&mut self, checkout: &Path) -> io::Result<()> {
		let Some(base) = git_worktree_name(checkout) else {
			return Ok(());
		};
		let root = self.key.join("worktrees");
		let mut name = base.clone();
		let mut n = 0u32;
		while fs::symlink_metadata(root.join(&name)).is_ok() {
			n += 1;
			name = format!("{base}{n}");
		}
		self.intend(&name, checkout)
	}

	/// Tell at once, after a `git worktree add` under this guard failed, each
	/// half-written registration of the repository that no intent names: such
	/// an add dies on one (`fatal: failed to read .../commondir`), which a
	/// `git worktree add` outside omp may still be writing, and the next look
	/// may be up to [`UNCLAIMED_LOOK_INTERVAL`] away. The start hears why it
	/// failed with the failure, also when this process told another start
	/// before; what this holder told as it took the lock is not told twice.
	/// The look puts the next one an interval away, as each look does. A no-op
	/// under the fallback to this process, and where no one hears notices.
	pub fn tell_after_failed_add(&mut self) {
		if self.file.is_none() || !HOOKS.with(|hooks| hooks.borrow().is_some()) {
			return;
		}
		UNCLAIMED_LOOK_DUE
			.lock()
			.unwrap_or_else(PoisonError::into_inner)
			.insert(self.key.clone(), Instant::now() + UNCLAIMED_LOOK_INTERVAL);
		let claimed: Vec<&str> = self
			.intended
			.iter()
			.map(String::as_str)
			.chain(self.kept.iter().map(|intent| intent.name.as_str()))
			.collect();
		if let Ok(entries) = fs::read_dir(self.key.join("worktrees")) {
			tell_unclaimed_among(entries, &claimed, &mut self.told, true);
		}
	}
}

/// The name `git worktree add <checkout>` (Git 2.23 and later) gives the
/// registration it writes, before it appends a number to make it free: the
/// last component of `checkout` as given, without trailing separators, made a
/// valid ref name component (`sanitize_refname_component` of Git's `refs.c`).
/// A forbidden character (a control character, space, `~`, `^`, `:`, `?`,
/// `*`, `[`, `\`, DEL) and the `{` of `@{` become `-`, `..` becomes `.`, a
/// leading `.` becomes `-`, and every trailing `.lock` goes. `None` for a
/// name that is not UTF-8 (on Windows, a path Git cannot be handed as such),
/// and for the base name `@`, which Git registers as the nested `-/@` that
/// its own commands cannot read.
fn git_worktree_name(checkout: &Path) -> Option<String> {
	#[cfg(unix)]
	let path = std::os::unix::ffi::OsStrExt::as_bytes(checkout.as_os_str());
	#[cfg(not(unix))]
	let path = checkout.to_str()?.as_bytes();
	let separator = |b: &u8| *b == b'/' || (cfg!(windows) && *b == b'\\');
	let end = path.len() - path.iter().rev().take_while(|b| separator(b)).count();
	let path = &path[..end];
	let base = &path[path.iter().rposition(separator).map_or(0, |at| at + 1)..];
	if base.is_empty() || base == b"@" {
		return None;
	}
	let mut name = Vec::with_capacity(base.len());
	let mut last = 0u8;
	for &ch in base {
		match ch {
			b'.' if last == b'.' => {},
			b'{' if last == b'@' => name.push(b'-'),
			0x00..=0x1f | 0x7f | b' ' | b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\' => {
				name.push(b'-');
			},
			_ => name.push(ch),
		}
		last = ch;
	}
	if base[0] == b'.' {
		name[0] = b'-';
	}
	if base.ends_with(b".lock") {
		while name.ends_with(b".lock") {
			name.truncate(name.len() - b".lock".len());
		}
	}
	String::from_utf8(name).ok().filter(|name| !name.is_empty())
}

/// Wait for the registration lock of the repository whose common dir is
/// `common_dir`, then hold it.
///
/// The wait lasts while another step of this process or of another omp
/// process holds the lock. It blocks the calling thread: call it from blocking
/// code, as the backends and pi-vcs run. The wait is bounded, told and
/// cancellable as the module says.
pub fn lock_worktree_registrations(
	common_dir: &Path,
) -> Result<RegistrationGuard, RegistrationLockError> {
	lock(common_dir, &Policy {
		notice_after: WAIT_NOTICE,
		limit:        WAIT_LIMIT,
		cancellable:  true,
	})
}

/// [`lock_worktree_registrations`] for a step that undoes a registration as
/// its start ends (a failed add's removal, a stop): a cancel of that start
/// does not end this wait, as the step is part of ending it.
pub fn lock_worktree_registrations_to_clean_up(
	common_dir: &Path,
) -> Result<RegistrationGuard, RegistrationLockError> {
	lock(common_dir, &Policy {
		notice_after: WAIT_NOTICE,
		limit:        WAIT_LIMIT,
		cancellable:  false,
	})
}

/// How one wait for the lock goes.
struct Policy {
	notice_after: Duration,
	limit:        Duration,
	cancellable:  bool,
}

/// One wait for the lock of `common_dir`, from its first try.
struct Wait<'a> {
	common_dir: &'a Path,
	policy:     &'a Policy,
	started:    Instant,
	told:       bool,
	pause:      Duration,
}

impl Wait<'_> {
	/// Whether the wait goes on, `holder` naming who holds the lock: an error
	/// once the start is cancelled or the wait reached its limit; the notice
	/// once it passes the notice time.
	fn check(&mut self, holder: impl FnOnce() -> String) -> Result<(), RegistrationLockError> {
		if self.policy.cancellable && cancelled() {
			return Err(RegistrationLockError::Cancelled {
				common_dir: self.common_dir.to_path_buf(),
			});
		}
		let waited = self.started.elapsed();
		if waited >= self.policy.limit {
			return Err(RegistrationLockError::TimedOut {
				common_dir: self.common_dir.to_path_buf(),
				waited,
				holder: holder(),
			});
		}
		if !self.told && waited >= self.policy.notice_after {
			self.told = true;
			notice(&format!(
				"the worktree registration lock of {} is {}; waiting up to {}s for it",
				self.common_dir.display(),
				holder(),
				self.policy.limit.as_secs()
			));
		}
		Ok(())
	}

	/// [`Self::check`], then a pause before the next try of the lock file.
	fn pause(&mut self, holder: impl FnOnce() -> String) -> Result<(), RegistrationLockError> {
		self.check(holder)?;
		thread::sleep(self.pause);
		self.pause = (self.pause * 2).min(MAX_PAUSE);
		Ok(())
	}
}

/// Who holds the lock file of `common_dir`, as [`HOLDER_FILE`] names it.
fn file_holder(common_dir: &Path) -> String {
	fs::read_to_string(common_dir.join(HOLDER_FILE))
		.ok()
		.map(|pid| pid.trim().to_owned())
		.filter(|pid| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()))
		.map_or_else(
			|| "held by a process that did not name itself".to_owned(),
			|pid| format!("held by pid {pid}"),
		)
}

/// Write this process's pid to [`HOLDER_FILE`] of `common_dir`, unless the
/// file names it already, as it does while this process takes the lock again
/// and again (each isolated start takes it twice). A rewrite truncates the
/// file, and ext4 (`auto_da_alloc`) and XFS start writing out a file that was
/// truncated and written again when it is closed: under write load the close
/// waits, under the lock that every start of the repository waits for. Only
/// a holder writes the file, so what it says under the lock holds.
fn name_holder(common_dir: &Path) {
	let path = common_dir.join(HOLDER_FILE);
	let pid = format!("{}\n", std::process::id());
	if fs::read(&path).is_ok_and(|named| named == pid.as_bytes()) {
		return;
	}
	let _ = fs::write(path, pid);
}

fn lock(common_dir: &Path, policy: &Policy) -> Result<RegistrationGuard, RegistrationLockError> {
	let key = fs::canonicalize(common_dir).unwrap_or_else(|_| common_dir.to_path_buf());
	let mut wait = Wait {
		common_dir,
		policy,
		started: Instant::now(),
		told: false,
		pause: Duration::from_millis(1),
	};
	let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
	while held.contains(&key) {
		wait.check(|| format!("held by pid {} (this process)", std::process::id()))?;
		held = RELEASED
			.wait_timeout(held, IN_PROCESS_PAUSE)
			.unwrap_or_else(PoisonError::into_inner)
			.0;
	}
	held.insert(key.clone());
	drop(held);
	// From here on the guard lets go of `key` however this ends. One thread of
	// this process at a time waits for the file; the others wait above.
	let mut guard = RegistrationGuard {
		key,
		file: None,
		intended: None,
		kept: Vec::new(),
		unread: false,
		told: Vec::new(),
	};
	let path = guard.key.join(LOCK_FILE);
	let file = loop {
		match OpenOptions::new()
			.read(true)
			.write(true)
			.create(true)
			.truncate(false)
			.open(&path)
		{
			Ok(file) => break Some(file),
			Err(err) if falls_back(&err) => {
				tell_fallback(&guard.key, &path, "create", &err);
				break None;
			},
			Err(_) => wait.pause(|| file_holder(&guard.key))?,
		}
	};
	let file = match file {
		Some(file) => loop {
			match file.try_lock() {
				Ok(()) => break Some(file),
				Err(TryLockError::Error(err)) if lock_refused(&err) => {
					tell_fallback(&guard.key, &path, "lock", &err);
					break None;
				},
				Err(TryLockError::WouldBlock | TryLockError::Error(_)) => {
					wait.pause(|| file_holder(&guard.key))?;
				},
			}
		},
		None => None,
	};
	if let Some(file) = file {
		name_holder(&guard.key);
		guard.file = Some(file);
		// Only with the lock of every omp process: under the fallback another
		// process may be writing a registration now. Where the record of what
		// is being written could not be read, nothing is claimed and nothing
		// is told: every registration of the repository may be a dead
		// writer's, and telling them as unclaimed would say the opposite.
		match remove_dead_writers_registrations(&guard.key) {
			Some(kept) => {
				guard.kept = kept;
				let claimed: Vec<&str> = guard
					.kept
					.iter()
					.map(|intent| intent.name.as_str())
					.collect();
				tell_unclaimed_registrations(&guard.key, &claimed, &mut guard.told);
			},
			None => guard.unread = true,
		}
	}
	Ok(guard)
}

/// Whether a failure to create the lock file makes the lock fall back to
/// this process: want of permission, or a read-only filesystem. On Windows a
/// sharing or lock violation (`ERROR_SHARING_VIOLATION`,
/// `ERROR_LOCK_VIOLATION`) is another process that has the file open, and is
/// waited out, whatever kind std gives it.
fn falls_back(err: &io::Error) -> bool {
	#[cfg(windows)]
	if matches!(err.raw_os_error(), Some(32 | 33)) {
		return false;
	}
	matches!(err.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem)
}

/// Whether a failure to lock the open lock file is its filesystem refusing
/// file locks, which no wait ends: `ENOLCK` (an NFS mount without a lock
/// daemon), locks unsupported (`EOPNOTSUPP`, `ENOTSUP`, `ENOSYS`; on Windows
/// `ERROR_INVALID_FUNCTION`, `ERROR_NOT_SUPPORTED`). The lock then falls back
/// to this process, as for a lock file that cannot be created.
fn lock_refused(err: &io::Error) -> bool {
	#[cfg(unix)]
	if err.raw_os_error().is_some_and(|code| {
		code == libc::ENOLCK
			|| code == libc::EOPNOTSUPP
			|| code == libc::ENOTSUP
			|| code == libc::ENOSYS
	}) {
		return true;
	}
	#[cfg(windows)]
	if matches!(err.raw_os_error(), Some(1 | 50)) {
		return true;
	}
	err.kind() == io::ErrorKind::Unsupported
}

/// Say, once per common dir and process, that the lock of `common_dir` holds
/// within this process only because `lock_file` cannot be created or locked
/// (`step`).
fn tell_fallback(common_dir: &Path, lock_file: &Path, step: &str, err: &io::Error) {
	let mut told = TOLD_FALLBACK.lock().unwrap_or_else(PoisonError::into_inner);
	if told.contains(common_dir) {
		return;
	}
	let heard = notice(&format!(
		"cannot {step} {} ({err}): worktree registrations of {} are locked within this process only",
		git_spelling(lock_file).display(),
		git_spelling(common_dir).display()
	));
	// Told only once someone heard it.
	if heard {
		told.insert(common_dir.to_path_buf());
	}
}

/// Tell that the registration `admin` cannot be read, and so is left as it
/// is: its dead writer's intent stays, and a later holder looks again.
fn cannot_look(admin: &Path, err: &io::Error) {
	notice(&format!(
		"cannot read the worktree registration {}: {err}; the next start of the repository looks \
		 again",
		git_spelling(admin).display()
	));
}

/// Tell that which checkout the registration `admin` belongs to cannot be
/// told, and so it is left as it is: its dead writer's intent stays, and a
/// later holder looks again. `intended` is the checkout the dead writer was
/// writing; `why` names the side that could not be read, so that the notice
/// does not blame the writer's checkout for a failure on the registration's.
/// The notice says what to look at and how a person removes the
/// registration ([`removal_advice`]).
fn cannot_own(admin: &Path, intended: &Path, why: &Unproven) {
	let intended = git_spelling(intended);
	let intended = intended.display();
	let reading = match why {
		Unproven::Gitdir(err) => format!(
			"its gitdir cannot be read ({err}), and the omp process that died was writing {intended}"
		),
		Unproven::NotAFile { what } => format!(
			"its gitdir is {what}, where git writes a file, and the omp process that died was \
			 writing {intended}"
		),
		Unproven::NoCheckout { text, why } => format!(
			"its gitdir holds {}, which names no checkout: {why} (git writes there the absolute path \
			 of <checkout>/.git and a newline, or that path relative to the registration where the \
			 repository sets extensions.relativeWorktrees), and the omp process that died was \
			 writing {intended}",
			escaped(text)
		),
		Unproven::Writing { pid } => format!(
			"nothing is written in its gitdir yet, and omp process {pid}, which recorded that it \
			 writes {intended}, still runs"
		),
		Unproven::Recorded { recorded, err } => format!(
			"the checkout it records, {}, cannot be read ({err}), and the omp process that died was \
			 writing {intended}",
			git_spelling(recorded).display()
		),
		Unproven::Intended { recorded, err } => format!(
			"it records the checkout {}, and the checkout the omp process that died was writing, \
			 {intended}, cannot be read ({err})",
			git_spelling(recorded).display()
		),
		Unproven::Gone { recorded, gone } => format!(
			"it records the checkout {}, and the omp process that died was writing {intended}; {}, \
			 on the way to the second, is gone, and may have been a symlink that led to the first",
			git_spelling(recorded).display(),
			git_spelling(gone).display()
		),
		Unproven::Identity { recorded, err } => format!(
			"it records the checkout {}, and the omp process that died was writing {intended}; both \
			 are there, and the file system gives no identity to compare them by ({err})",
			git_spelling(recorded).display()
		),
	};
	let shown = git_spelling(admin);
	notice(&format!(
		"cannot tell which checkout the worktree registration {} belongs to: {reading}; it is left \
		 as it is, and the next start of the repository looks again. Until it is gone, `git \
		 worktree add` can fail on it (it dies on an empty commondir), and so can an isolated start \
		 of the repository: look at {} and at {intended}, and once no git command is writing that \
		 registration, {}",
		shown.display(),
		shown.display(),
		removal_advice(admin)
	));
}

/// How a person removes the half-written registration `admin`, once they
/// have looked at it: the command for the platform's shell, and, where it
/// holds ([`git_cannot_remove`]), that git's own commands do not do it.
fn removal_advice(admin: &Path) -> String {
	let shell = if cfg!(windows) { " in PowerShell" } else { "" };
	let git = if git_cannot_remove(admin) {
		" (no git command removes it: `git worktree prune` keeps it while it is locked, and `git \
		 worktree unlock` and `git worktree remove` die on its empty commondir or do not find it)"
	} else {
		""
	};
	format!("remove it{shell} with `{}`{git}", removal_command(admin))
}

/// Whether no git command removes the half-written registration `admin`:
/// it holds a `locked` file, for which `git worktree prune` keeps a
/// registration, and an empty `commondir`, on which `git worktree unlock`
/// and `git worktree remove` (and `list` and `add`) die where its `gitdir`
/// holds a text, and which they skip where its `gitdir` is empty, missing or
/// cannot be read (`get_linked_worktree`), so they find no worktree to act
/// on. Run with git 2.47.3; read in the source of git 2.39.5, 2.48.0 and
/// master (`get_common_dir_noenv` dies on an empty read,
/// `should_prune_worktree` keeps a locked registration, `unlock` and
/// `remove` find their worktree through `get_worktrees`). Elsewhere git can:
/// without `locked`, `git worktree prune` removes a registration whose
/// `gitdir` names nothing that is there, and with a `commondir` that is
/// missing rather than empty, `git worktree unlock` and then `prune` removed
/// one whose checkout was gone (git 2.47.3).
fn git_cannot_remove(admin: &Path) -> bool {
	let locked = fs::symlink_metadata(admin.join("locked")).is_ok();
	let empty_commondir =
		fs::metadata(admin.join("commondir")).is_ok_and(|meta| meta.is_file() && meta.len() == 0);
	locked && empty_commondir
}

/// The command that removes the directory `dir`, for a person to run once
/// they have looked at it: `rm -rf` for a POSIX shell, and on Windows
/// `Remove-Item` for PowerShell, whose single-quoted string expands nothing
/// (`cmd`'s `rmdir /s /q` is no command there, and in `cmd` a `%NAME%` in
/// the path expands). Each quote in the path is escaped as its shell reads
/// it: PowerShell also reads the typographic single quotes as quotes.
fn removal_command(dir: &Path) -> String {
	let dir = git_spelling(dir).display().to_string();
	if cfg!(windows) {
		let mut quoted = String::with_capacity(dir.len());
		for c in dir.chars() {
			if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201a}' | '\u{201b}') {
				quoted.push(c);
			}
			quoted.push(c);
		}
		format!("Remove-Item -LiteralPath '{quoted}' -Recurse -Force")
	} else {
		format!("rm -rf -- '{}'", dir.replace('\'', r"'\''"))
	}
}

/// `text` in double quotes, with each quote, backslash, control character
/// and white space other than a space escaped, so that a notice shows every
/// character that is there.
fn escaped(text: &str) -> String {
	let mut shown = String::with_capacity(text.len() + 2);
	shown.push('"');
	for c in text.chars() {
		match c {
			'"' | '\\' => {
				shown.push('\\');
				shown.push(c);
			},
			' ' => shown.push(' '),
			c if c.is_control() || c.is_whitespace() => shown.extend(c.escape_default()),
			c => shown.push(c),
		}
	}
	shown.push('"');
	shown
}

/// Remove each registration of `common_dir` that a holder of the lock left
/// half written when it died, as its intent names it, then the intents.
/// `git worktree add` writes `locked` (`initializing`), `gitdir`, `commondir`
/// and `HEAD`, each created empty and then filled; with the lock held, no omp
/// step is writing one now, and every `git worktree add` of the repository
/// dies on one. Only the registrations dead writers' intents name are read;
/// one locked with a reason of its own stays. A registration goes only where
/// it is proven to be the one its intent names ([`Intent::owns`]), and an
/// intent goes only once its registration is proven gone, proven whole, or
/// removed: every other end of the look, a read that fails among them, keeps
/// it in [`INTENT_FILE`], so that a later holder looks again (once a
/// permission is given back, or a file let go). The intents kept are
/// returned; `None` where [`INTENT_FILE`] itself could not be read as its
/// last write left it ([`restore_staged_intents`]), and so nothing was looked
/// at and nothing is claimed.
fn remove_dead_writers_registrations(common_dir: &Path) -> Option<Vec<Intent>> {
	// A write whose rename a crash or a power loss undid comes first: the
	// record may be older than that write.
	if !restore_staged_intents(common_dir) {
		return None;
	}
	let intent_file = common_dir.join(INTENT_FILE);
	let intents = match fs::read_to_string(&intent_file) {
		Ok(text) => Intent::parse_all(&text),
		// Nothing is written: no writer intended a registration since the
		// last holder took its own away.
		Err(err) if err.kind() == io::ErrorKind::NotFound => Vec::new(),
		// The record of what is being written cannot be read. It is the one
		// thing that says which registrations a dead writer left, so this
		// holder looks at none and writes over none: a holder that read it as
		// empty would take the record away and strand every registration it
		// names.
		Err(err) => {
			notice(&format!(
				"cannot read {}, which names the worktree registrations omp processes are writing: \
				 {err}; the next start of the repository reads it again",
				git_spelling(&intent_file).display()
			));
			return None;
		},
	};
	let mut kept = Vec::new();
	// A live writer no longer holds the lock: its add is over, whatever
	// became of its intent.
	for intent in intents.into_iter().filter(|intent| !intent.writer_alive()) {
		// A name of more than one component names no registration
		// (`Intent::owns` compares the last one with the whole name).
		let admin = common_dir.join("worktrees").join(&intent.name);
		match fs::symlink_metadata(&admin) {
			// Proven gone: no registration of that name is left.
			Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
			// The look itself failed (`worktrees/` without search permission,
			// say). Nothing is proven, so the intent stays.
			Err(err) => {
				cannot_look(&admin, &err);
				kept.push(intent);
				continue;
			},
			// A file of that name is no registration either.
			Ok(meta) if !meta.is_dir() => continue,
			Ok(_) => {},
		}
		// The look comes first: a registration that cannot be read at all is
		// told as that, and its record of whose it is cannot be read either.
		let gap = match look(&admin) {
			// Proven whole, or locked by someone for a reason of their own:
			// the intent has nothing left to name.
			Look::Whole => continue,
			// The registration is there and cannot be read (its directory
			// without read or search permission, say): the intent stays.
			Look::Unreadable(err) => {
				cannot_look(&admin, &err);
				kept.push(intent);
				continue;
			},
			Look::Incomplete(gap) => gap,
		};
		match intent.owns(&admin) {
			// It names another checkout: not this intent's registration, and
			// no business of this holder's.
			Owned::Other => continue,
			// Which checkout it belongs to cannot be told. Another process's
			// registration is removed by taking that for a yes, and the one
			// record that can prove it this writer's is lost by taking it for
			// a no, so nothing is removed and the intent stays.
			Owned::Unknown(why) => {
				cannot_own(&admin, &intent.checkout, &why);
				kept.push(intent);
				continue;
			},
			Owned::Ours => {},
		}
		match fs::remove_dir_all(&admin) {
			Ok(()) => {
				notice(&format!(
					"removed the incomplete worktree registration {} ({gap}), left by omp process {} \
					 that died while it wrote it",
					git_spelling(&admin).display(),
					intent.pid
				));
			},
			Err(err) => {
				notice(&format!(
					"cannot remove the incomplete worktree registration {} ({gap}): {err}; the next \
					 start of the repository tries again",
					git_spelling(&admin).display()
				));
				kept.push(intent);
			},
		}
	}
	// After the registrations: a removal cut short leaves the intents for the
	// next holder.
	keep_only(common_dir, &kept);
	Some(kept)
}

/// Leave in [`INTENT_FILE`] of `dir` the intents `kept` alone, or no file
/// where there are none. A write that falls short says what it left
/// ([`Unwritten`]): where nothing took the place of the file, the file as it
/// was, with every intent it held (a later holder then reads intents whose
/// registrations are gone, which name nothing); where only the flush of the
/// rename failed, the new file. Where none are left, the copy a write left
/// staged goes first ([`restore_staged_intents`] would put it back), then the
/// file. Neither removal is flushed: a power loss that brings the file back
/// brings back intents whose registrations are gone, which name nothing.
fn keep_only(dir: &Path, kept: &[Intent]) {
	let intent_file = dir.join(INTENT_FILE);
	let written = if kept.is_empty() {
		remove_if_there(&staging_path(dir))
			.and_then(|()| remove_if_there(&intent_file))
			.map_err(Unwritten::Kept)
	} else {
		write_intents(dir, &kept.iter().map(Intent::record).collect::<String>())
	};
	let shown = git_spelling(&intent_file);
	match written {
		Ok(()) => {},
		Err(Unwritten::Kept(err)) => {
			notice(&format!(
				"cannot write {}, which names the worktree registrations omp processes are writing: \
				 {err}; it is left as it was, with every intent it held, and the next start of the \
				 repository reads it again",
				shown.display()
			));
		},
		Err(Unwritten::Unflushed(err)) => {
			notice(&format!(
				"cannot flush to the disk the rename that put {} in place, which names the worktree \
				 registrations omp processes are writing ({err}): it holds the intents left, and a \
				 power loss may bring back the ones it held before, which the next start of the \
				 repository reads again",
				shown.display()
			));
		},
	}
}

/// Remove the file `path`; nothing to do where no entry has that name.
fn remove_if_there(path: &Path) -> io::Result<()> {
	match fs::remove_file(path) {
		Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err),
		_ => Ok(()),
	}
}

/// What a write of [`INTENT_FILE`] that fell short left ([`write_intents`]).
enum Unwritten {
	/// Nothing took the place of the file: it is as it was.
	Kept(io::Error),
	/// The new file is in place, and its rename could not be flushed to the
	/// disk: a power loss may bring back the file it replaced.
	Unflushed(io::Error),
}

impl Unwritten {
	/// As the error of [`RegistrationGuard::intend`], which fails the step
	/// that would register either way.
	fn into_error(self) -> io::Error {
		match self {
			Self::Kept(err) => err,
			Self::Unflushed(err) => io::Error::new(
				err.kind(),
				format!(
					"{INTENT_FILE} was written, and its rename cannot be flushed to the disk ({err}), \
					 so a power loss may take the intent away"
				),
			),
		}
	}
}

/// The name [`write_intents`] stages [`INTENT_FILE`] of `dir` under.
fn staging_path(dir: &Path) -> PathBuf {
	dir.join(format!("{INTENT_FILE}.next"))
}

/// The start of the last line of each write of [`INTENT_FILE`]
/// ([`with_check`]).
const CHECK_LINE: &str = "# omp intents ";

/// The intents `body` as a write of [`INTENT_FILE`] holds them: then a last
/// line with the byte count of `body` and its 64-bit FNV-1a hash, by which
/// the next holder tells a staged copy that is whole from one a write left
/// cut short ([`record_body`]). A reader of the intents alone
/// ([`Intent::parse_all`], and omp before this line was written) reads that
/// line as an intent cut short, which ends the intents.
fn with_check(body: &str) -> String {
	format!("{body}{}", check_line(body.as_bytes()))
}

/// The last line [`with_check`] writes after `body`.
fn check_line(body: &[u8]) -> String {
	let hash = body.iter().fold(0xcbf2_9ce4_8422_2325_u64, |hash, &byte| {
		(hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3)
	});
	format!("{CHECK_LINE}{} {hash:016x}\n", body.len())
}

/// The intents a whole write of [`INTENT_FILE`] holds in `bytes`
/// ([`with_check`]); `None` where its last line does not check them.
fn record_body(bytes: &[u8]) -> Option<&[u8]> {
	let rest = bytes.strip_suffix(b"\n")?;
	let end = rest
		.iter()
		.rposition(|&byte| byte == b'\n')
		.map_or(0, |at| at + 1);
	let (body, line) = bytes.split_at(end);
	(line == check_line(body).as_bytes()).then_some(body)
}

/// Put in place what a write of [`INTENT_FILE`] in `common_dir` left staged
/// ([`write_intents`]) and never renamed, before the holder reads the
/// record; whether the record can then be read as the last write left it.
/// Only the holder of the lock of every omp process calls this, so no write
/// is under way. A crash or a power loss can undo a rename that has not
/// reached the disk; on Windows a tested power loss left the copy whole
/// beside the record before it, or beside no record ([`flush_rename`]).
///
/// A whole copy ([`record_body`]) is as new as the record or newer: each
/// write unlinks the copy before it makes its own, the rename takes the copy
/// away, and [`keep_only`] removes it before the record. It takes the place
/// of a record that differs or is not there, and the user is told; one equal
/// to the record goes. A copy that is not whole (a write cut short before
/// its rename) goes, told, and the record is read as the last whole write
/// left it. An entry that no write of omp makes there (a symlink, a
/// directory, a file with another link to it) is told, and not read.
/// `false` where the copy cannot be read, or a whole one cannot be put in
/// place: the record may then be older than the last write.
fn restore_staged_intents(common_dir: &Path) -> bool {
	let file = common_dir.join(INTENT_FILE);
	let next = staging_path(common_dir);
	let (shown, staged) = (git_spelling(&file), git_spelling(&next));
	let copy = match read_staged(&next) {
		Ok(None) => return true,
		Ok(Some(copy)) => copy,
		Err(Staged::NotOurs(what)) => {
			notice(&format!(
				"did not read {} as a copy of {}: it is {what}, which no write of it makes",
				staged.display(),
				shown.display()
			));
			return true;
		},
		Err(Staged::Unreadable(err)) => {
			notice(&format!(
				"cannot read {}, which may hold a newer copy of {} than the file itself: {err}; the \
				 next start of the repository reads it again",
				staged.display(),
				shown.display()
			));
			return false;
		},
	};
	if record_body(&copy).is_none() {
		let removed = match fs::remove_file(&next) {
			Ok(()) => format!("removed {}", staged.display()),
			Err(err) => format!("cannot remove {} ({err})", staged.display()),
		};
		notice(&format!(
			"{removed}, a copy of {} that a write of it left cut short (a killed process, a crash or \
			 a power loss before its rename): it is not whole, so it is not used, and {} is read as \
			 the last whole write left it",
			shown.display(),
			shown.display()
		));
		return true;
	}
	let was = match fs::read(&file) {
		Ok(held) if held == copy => {
			// The rename and its copy both outlived what came after it.
			let _ = fs::remove_file(&next);
			return true;
		},
		Ok(_) => "held the record before it",
		Err(err) if err.kind() == io::ErrorKind::NotFound => "was not there",
		Err(_) => "could not be read",
	};
	if let Err(err) = put_in_place(&next, &file) {
		notice(&format!(
			"cannot restore {} from {}, the whole copy a write of it left that never took its place: \
			 {err}; nothing is claimed or recorded until a start of the repository restores it",
			shown.display(),
			staged.display()
		));
		return false;
	}
	let flushed = match flush_rename(common_dir, &file) {
		Ok(()) => String::new(),
		Err(err) => format!(
			"; the restore cannot be flushed to the disk ({err}), and should a power loss undo it, \
			 the next start of the repository restores it again"
		),
	};
	notice(&format!(
		"restored {} from {}, the whole copy its last write left beside it: that write's rename \
		 never took effect (a crash or a power loss undid it, or it failed), and {} {was}{flushed}",
		shown.display(),
		staged.display(),
		shown.display()
	));
	true
}

/// Why the copy a write of [`INTENT_FILE`] left staged is not read
/// ([`read_staged`]).
enum Staged {
	/// The entry is `what`, which no write of omp makes there.
	NotOurs(String),
	/// It cannot be read.
	Unreadable(io::Error),
}

/// The bytes of the copy at `path` that a write of [`INTENT_FILE`] left
/// staged, where it is one such a write makes ([`fresh_file`]): a regular
/// file with no other link to it (on Unix), read without following a link.
/// `None` where no entry has the name.
fn read_staged(path: &Path) -> Result<Option<Vec<u8>>, Staged> {
	let entry = match fs::symlink_metadata(path) {
		Ok(entry) => entry,
		Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(Staged::Unreadable(err)),
	};
	staged_by_a_write(path, &entry)?;
	// The entry can change between the look and the open: what was opened is
	// read only where it is such a file too.
	let mut file = open_no_follow(path).map_err(Staged::Unreadable)?;
	staged_by_a_write(path, &file.metadata().map_err(Staged::Unreadable)?)?;
	let mut bytes = Vec::new();
	file.read_to_end(&mut bytes).map_err(Staged::Unreadable)?;
	Ok(Some(bytes))
}

/// Whether the entry `path`, whose metadata is `meta`, is one a write of
/// [`INTENT_FILE`] stages: not where it is anything but a regular file, or
/// (on Unix) a file with another link to it.
fn staged_by_a_write(path: &Path, meta: &fs::Metadata) -> Result<(), Staged> {
	if !meta.file_type().is_file() {
		return Err(Staged::NotOurs(kind_of_entry(path, meta)));
	}
	#[cfg(unix)]
	if std::os::unix::fs::MetadataExt::nlink(meta) != 1 {
		return Err(Staged::NotOurs("a file with another link to it".to_owned()));
	}
	Ok(())
}

/// Write `text` as the whole of [`INTENT_FILE`] in `dir`, or leave that
/// file as it was. `text`, with a last line that checks it ([`with_check`]),
/// goes to a file beside it that is made new for this write ([`fresh_file`]),
/// so that no write reaches another file through a link at that name; that
/// file is flushed to the disk, renamed over [`INTENT_FILE`]
/// ([`put_in_place`]), and the rename flushed ([`flush_rename`]). A write cut
/// short (a full disk, a killed process) never leaves the record short of an
/// intent it held. Where a crash or a power loss undoes the rename and
/// leaves the copy whole, the next holder puts the copy in place
/// ([`restore_staged_intents`]); [`flush_rename`] says what each platform
/// covers, and what none does. One name serves every holder: only the
/// holder of the lock writes it, and what a holder that died part way left
/// there the next one puts in place or unlinks.
fn write_intents(dir: &Path, text: &str) -> Result<(), Unwritten> {
	let file = dir.join(INTENT_FILE);
	let next = staging_path(dir);
	let placed = fresh_file(&next)
		.and_then(|mut out| {
			write_all_of(&mut out, with_check(text).as_bytes())?;
			// `fsync`; `F_FULLFSYNC` on Apple systems, `FlushFileBuffers` on
			// Windows.
			out.sync_all()
		})
		.and_then(|()| put_in_place(&next, &file));
	if placed.is_err() {
		// Nothing took the place of the file; what is at `next` is this
		// write's own file, or what it could not unlink.
		let _ = fs::remove_file(&next);
	}
	placed.map_err(Unwritten::Kept)?;
	flush_rename(dir, &file).map_err(Unwritten::Unflushed)
}

/// A file made new at `path` for writing: whatever has that name (a file a
/// holder that died left there, or a link to another file) is unlinked
/// first, and the file is created only where no entry has the name
/// (`O_CREAT | O_EXCL`), so a write to it never reaches another file.
fn fresh_file(path: &Path) -> io::Result<File> {
	remove_if_there(path)?;
	OpenOptions::new().write(true).create_new(true).open(path)
}

/// Rename `next` over `file`. `rename` changes nothing where it fails.
#[cfg(not(windows))]
fn put_in_place(next: &Path, file: &Path) -> io::Result<()> {
	fs::rename(next, file)
}

/// Rename `next` over `file` with `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`:
/// the rename of the shape that the test [`flush_rename`] cites found
/// renamed in every cut once the renamed file is flushed (`fs::rename` may
/// rename another way). A rename that fails changes nothing.
#[cfg(windows)]
fn put_in_place(next: &Path, file: &Path) -> io::Result<()> {
	use std::os::windows::ffi::OsStrExt as _;

	use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_REPLACE_EXISTING, MoveFileExW};
	let wide = |path: &Path| {
		path
			.as_os_str()
			.encode_wide()
			.chain(Some(0))
			.collect::<Vec<u16>>()
	};
	let (from, to) = (wide(next), wide(file));
	// SAFETY: both are NUL-terminated wide strings that outlive the call.
	if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING) } != 0 {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}

/// Flush to the disk the rename that just put `file` in place in `dir`
/// ([`put_in_place`]), as far as the platform lets a rename outlive a power
/// loss.
///
/// On Unix, `fsync` of the directory; a file system that has no such flush
/// for a directory (`EINVAL`, `ENOTSUP`) has nothing more to do. On Apple
/// systems `fsync` can leave the rename in the drive's cache, so the flush
/// is `F_FULLFSYNC`, and `fsync` only where the file system refuses that.
///
/// Windows documents no flush that makes a rename outlive a power loss, so
/// the one made here is measured, not promised: `FlushFileBuffers` of the
/// renamed file. In a published NTFS crash-replay test (QEMU, the disk cut
/// at its last flush, 30 cuts per shape), a rename with
/// `MOVEFILE_WRITE_THROUGH` and no other flush came back as the old file in
/// 20 cuts and as no file in 8, with the flushed copy whole beside it in
/// those 8; the rename followed by this flush came back renamed in 30 of 30,
/// which bounds the rate of a loss (under 9.5%, one-sided 95%) and does not
/// rule one out. Where the rename is lost and the copy is left whole, the
/// next holder puts the copy in place ([`restore_staged_intents`]).
///
/// Not covered on any platform: a power loss that takes away both the
/// record and its copy. A dead writer's half-written registration is then
/// left, and told as one that no intent names.
fn flush_rename(dir: &Path, file: &Path) -> io::Result<()> {
	#[cfg(test)]
	if RENAME_FLUSH_FAILS.with(std::cell::Cell::get) {
		return Err(io::Error::other("the row failed this flush"));
	}
	#[cfg(unix)]
	{
		use std::os::fd::AsRawFd as _;

		let _ = file;
		let handle = File::open(dir)?;
		#[cfg(target_vendor = "apple")]
		// SAFETY: `fcntl` of a descriptor that `handle` owns and keeps open.
		if unsafe { libc::fcntl(handle.as_raw_fd(), libc::F_FULLFSYNC) } != -1 {
			#[cfg(test)]
			RENAME_FLUSHES.with(|flushes| flushes.borrow_mut().push("F_FULLFSYNC"));
			return Ok(());
		}
		// SAFETY: `fsync` of a descriptor that `handle` owns and keeps open.
		if unsafe { libc::fsync(handle.as_raw_fd()) } != 0 {
			let err = io::Error::last_os_error();
			let unsupported = err.raw_os_error().is_some_and(|code| {
				code == libc::EINVAL || code == libc::ENOTSUP || code == libc::EOPNOTSUPP
			});
			if !unsupported {
				return Err(err);
			}
		}
		#[cfg(test)]
		RENAME_FLUSHES.with(|flushes| flushes.borrow_mut().push("fsync"));
	}
	#[cfg(windows)]
	{
		let _ = dir;
		OpenOptions::new().write(true).open(file)?.sync_all()?;
		#[cfg(test)]
		RENAME_FLUSHES.with(|flushes| flushes.borrow_mut().push("FlushFileBuffers"));
	}
	Ok(())
}

#[cfg(test)]
thread_local! {
	/// Set by a row: each write of [`write_all_of`] on this thread writes this
	/// many bytes and then fails, as a full disk would.
	static WRITES_FAIL_AFTER: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
	/// Set by a row: each flush of a rename ([`flush_rename`]) on this thread
	/// fails.
	static RENAME_FLUSH_FAILS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
	/// The flushes of a rename ([`flush_rename`]) made on this thread, by the
	/// call that made each, for a row that checks the one of its platform.
	static RENAME_FLUSHES: RefCell<Vec<&'static str>> = const { RefCell::new(Vec::new()) };
}

/// `out.write_all(bytes)`, which a row can cut short.
fn write_all_of(out: &mut impl Write, bytes: &[u8]) -> io::Result<()> {
	#[cfg(test)]
	if let Some(after) = WRITES_FAIL_AFTER.with(std::cell::Cell::get) {
		out.write_all(&bytes[..after.min(bytes.len())])?;
		return Err(io::Error::new(io::ErrorKind::StorageFull, "the row cut this write short"));
	}
	out.write_all(bytes)
}

/// Tell ([`tell_unclaimed`]) each half-written registration of `common_dir`
/// that no intent names (`claimed`: the names of the dead writers' intents
/// this holder kept), which the holder leaves alone, and add each one told to
/// `told`. Only a holder whose notices someone hears looks, and at most once
/// per [`UNCLAIMED_LOOK_INTERVAL`] in this process: the look reads every
/// registration of the repository, under the lock.
fn tell_unclaimed_registrations(common_dir: &Path, claimed: &[&str], told: &mut Vec<PathBuf>) {
	if !HOOKS.with(|hooks| hooks.borrow().is_some()) {
		return;
	}
	{
		let mut due = UNCLAIMED_LOOK_DUE
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		let now = Instant::now();
		if due.get(common_dir).is_some_and(|at| now < *at) {
			return;
		}
		due.insert(common_dir.to_path_buf(), now + UNCLAIMED_LOOK_INTERVAL);
	}
	let Ok(entries) = fs::read_dir(common_dir.join("worktrees")) else {
		return;
	};
	tell_unclaimed_among(entries, claimed, told, false);
}

/// Tell ([`tell_unclaimed`]) each half-written registration among `entries`
/// (a read of `<common dir>/worktrees`) whose name `claimed` does not hold
/// and that `told` (this holder's) does not hold yet, and add it to `told`;
/// `again`: also one this process told another holder before.
fn tell_unclaimed_among(
	entries: fs::ReadDir,
	claimed: &[&str],
	told: &mut Vec<PathBuf>,
	again: bool,
) {
	for entry in entries.filter_map(Result::ok) {
		if !entry.file_type().is_ok_and(|kind| kind.is_dir())
			|| claimed.iter().any(|name| entry.file_name() == **name)
		{
			continue;
		}
		let admin = entry.path();
		if !told.contains(&admin)
			&& let Look::Incomplete(gap) = look(&admin)
			&& tell_unclaimed(&admin, &gap, again)
		{
			told.push(admin);
		}
	}
}

/// Say, once per registration and process unless `again`, that the
/// half-written registration `admin` stays because no dead omp writer's
/// intent names it, and how a person removes it ([`removal_advice`]);
/// whether it was told now. The notice spells it as Git does (no `\\?\` on
/// Windows).
fn tell_unclaimed(admin: &Path, gap: &str, again: bool) -> bool {
	let mut told = TOLD_UNCLAIMED
		.lock()
		.unwrap_or_else(PoisonError::into_inner);
	if !again && told.contains(admin) {
		return false;
	}
	let heard = notice(&format!(
		"left the incomplete worktree registration {} ({gap}) alone: no intent of an omp process \
		 that died names it, so a git command outside omp may be writing it; once none is, {}",
		git_spelling(admin).display(),
		removal_advice(admin)
	));
	if heard {
		told.insert(admin.to_path_buf());
	}
	heard
}

/// An intent record ([`RegistrationGuard::intend`]).
#[derive(Debug)]
struct Intent {
	name:     String,
	pid:      u32,
	start:    u64,
	checkout: PathBuf,
}

/// The text of an intent record: the registration's name, the writer's pid
/// and that pid's start time, and the checkout, one line each.
fn intent_record(name: &str, pid: u32, start: u64, checkout: &Path) -> String {
	format!("{name}\n{pid}\n{start}\n{}\n", checkout.display())
}

/// Whose registration a holder is looking at ([`Intent::owns`]). A holder
/// removes a registration only where it is proven to be the one the dead
/// writer's intent names; a reading that proves nothing leaves the
/// registration and the intent alone.
enum Owned {
	/// Its `gitdir` names the intent's checkout, or no `gitdir` is written
	/// yet to name another.
	Ours,
	/// Its `gitdir` names another checkout.
	Other,
	/// What could be read proves neither.
	Unknown(Unproven),
}

/// Why a reading of whose registration this is proves neither way. Each
/// names the side that could not be read, for [`cannot_own`] to tell.
enum Unproven {
	/// Its `gitdir` cannot be read.
	Gitdir(io::Error),
	/// Its `gitdir` is `what` (a symlink, a directory, a special file), not
	/// the file git writes ([`read_gitdir`]).
	NotAFile { what: String },
	/// Its `gitdir` holds `text`, which git does not write there, for the
	/// reason `why` ([`checkout_in_gitdir`]): it is no record of whose
	/// registration this is.
	NoCheckout { text: String, why: String },
	/// Nothing is written in its `gitdir` yet, and the process that recorded
	/// the intent, `pid`, still runs: it may be writing it now.
	Writing { pid: u32 },
	/// The checkout its `gitdir` records cannot be read.
	Recorded { recorded: PathBuf, err: io::Error },
	/// The checkout the dead writer's intent names cannot be read.
	Intended { recorded: PathBuf, err: io::Error },
	/// The intent's checkout is not there, and neither is the directory
	/// `gone` on the way to it: it may have been the symlink that led to
	/// `recorded`, which an intent written before omp recorded a checkout as
	/// git does still names, and nothing is left to read whether it was.
	Gone { recorded: PathBuf, gone: PathBuf },
	/// Both are there, and the file system gives no identity to compare them
	/// by.
	Identity { recorded: PathBuf, err: io::Error },
}

/// `path` spelled as `git worktree add` records a checkout: every part of it
/// that is there resolved, as `realpath` resolves it, and the rest, which no
/// directory holds yet, as given. Git writes a registration's `gitdir` from
/// the checkout's real path, so a symlink, another case or a short name in
/// the path omp was given spells one checkout two ways. The error of the
/// deepest part that is there and cannot be read, where there is one:
/// nothing is then known about which directory the path leads to.
fn as_git_records_it(path: &Path) -> io::Result<PathBuf> {
	resolve_as_git(path).map(|(real, _)| real)
}

/// [`as_git_records_it`], and the first directory of `path` that is not
/// there, where more of it than its last part is gone: whether that
/// directory was a symlink can no longer be read, so the spelling after it
/// may name another place than the one it led to.
fn resolve_as_git(path: &Path) -> io::Result<(PathBuf, Option<PathBuf>)> {
	let path = std::path::absolute(path)?;
	let mut head = path.as_path();
	let mut gone = Vec::new();
	loop {
		match fs::canonicalize(head) {
			Ok(mut real) => {
				// `gone` holds the parts that are not there, the last part first.
				let gone_dir = match gone.as_slice() {
					[_, .., first] => Some(real.join(first)),
					_ => None,
				};
				real.extend(gone.iter().rev());
				return Ok((real, gone_dir));
			},
			Err(err) if err.kind() == io::ErrorKind::NotFound => {
				let (Some(parent), Some(leaf)) = (head.parent(), head.file_name()) else {
					return Err(err);
				};
				gone.push(leaf.to_owned());
				head = parent;
			},
			Err(err) => return Err(err),
		}
	}
}

/// Whether `recorded`, the checkout a registration's `gitdir` names, is
/// `intended`, the checkout its intent names. The same path, written the
/// same way, is the same checkout without reading either. Otherwise each is
/// spelled as git records a checkout ([`resolve_as_git`]), which resolves a
/// symlink, another case or a `\\?\` prefix in the part that is there, and
/// keeps the part that is gone: a checkout taken away while its registration
/// was half written is still one directory, spelled two ways. Two spellings
/// with nothing left to resolve lead to two directories, unless the file
/// system gives one directory both (a bind mount, a share of a local drive),
/// which its identity says where both are there. Where the intent's checkout
/// is gone past its last part, a symlink on the way to it may be gone too
/// (an intent written before omp recorded a checkout as git does), and the
/// two spellings prove nothing. A part that is there and cannot be read
/// proves neither way; the reading names which side it was.
fn same_checkout(recorded: &Path, intended: &Path) -> Owned {
	if recorded.components().eq(intended.components()) {
		return Owned::Ours;
	}
	let with_recorded = || recorded.to_path_buf();
	let (real_recorded, _) = match resolve_as_git(recorded) {
		Ok(resolved) => resolved,
		Err(err) => return Owned::Unknown(Unproven::Recorded { recorded: with_recorded(), err }),
	};
	let (real_intended, intended_gone) = match resolve_as_git(intended) {
		Ok(resolved) => resolved,
		Err(err) => return Owned::Unknown(Unproven::Intended { recorded: with_recorded(), err }),
	};
	if real_recorded == real_intended {
		return Owned::Ours;
	}
	match crate::same_file(&real_recorded, &real_intended) {
		Ok(true) => Owned::Ours,
		Ok(false) => Owned::Other,
		Err(err) => {
			// Which side the identity could not be read on.
			let unreadable = |path: &Path| {
				fs::metadata(path)
					.err()
					.filter(|err| err.kind() != io::ErrorKind::NotFound)
			};
			if let Some(err) = unreadable(&real_recorded) {
				Owned::Unknown(Unproven::Recorded { recorded: with_recorded(), err })
			} else if let Some(err) = unreadable(&real_intended) {
				Owned::Unknown(Unproven::Intended { recorded: with_recorded(), err })
			} else if fs::metadata(&real_recorded).is_ok() && fs::metadata(&real_intended).is_ok() {
				Owned::Unknown(Unproven::Identity { recorded: with_recorded(), err })
			} else if let Some(gone) = intended_gone {
				Owned::Unknown(Unproven::Gone { recorded: with_recorded(), gone })
			} else {
				// One of them is not there, and only its last part is gone: the
				// spellings of the directories that hold the two say they are
				// two.
				Owned::Other
			}
		},
	}
}

impl Intent {
	/// The intents [`INTENT_FILE`]'s text `text` holds, one after another,
	/// up to the first one cut short.
	fn parse_all(text: &str) -> Vec<Self> {
		let mut lines = text.split('\n');
		std::iter::from_fn(|| Self::parse(&mut lines)).collect()
	}

	/// The intent the next four of `lines` hold; `None` at the end, or where
	/// it was cut short.
	fn parse<'a>(lines: &mut impl Iterator<Item = &'a str>) -> Option<Self> {
		let name = lines.next().filter(|name| !name.is_empty())?.to_owned();
		let pid = lines.next()?.parse().ok()?;
		let start = lines.next()?.parse().ok()?;
		let checkout = PathBuf::from(lines.next().filter(|path| !path.is_empty())?);
		Some(Self { name, pid, start, checkout })
	}

	/// This intent as [`INTENT_FILE`] holds it.
	fn record(&self) -> String {
		intent_record(&self.name, self.pid, self.start, &self.checkout)
	}

	/// Whether the process that wrote this intent still runs: its pid names
	/// a process that started when it did.
	fn writer_alive(&self) -> bool {
		process_start(self.pid) == Some(self.start)
	}

	/// Whether `admin` is the registration this intent names: its name, and
	/// a `gitdir` naming this intent's checkout, or none written yet by a
	/// writer known to be dead. A `gitdir` answers yes or no only where it is
	/// the file git writes ([`read_gitdir`]) and its text is one git writes
	/// ([`checkout_in_gitdir`]); anything else, and a `gitdir` that cannot be
	/// read, answers neither: it is the record of whose registration this is,
	/// and a holder that reads it as a yes removes another checkout's
	/// registration, and as a no drops the one record that names this one.
	fn owns(&self, admin: &Path) -> Owned {
		if admin
			.file_name()
			.is_none_or(|name| name != self.name.as_str())
		{
			return Owned::Other;
		}
		let text = match read_gitdir(&admin.join("gitdir")) {
			Ok(text) => text,
			Err(why) => return Owned::Unknown(why),
		};
		if text.is_empty() {
			// `git worktree add` creates the file and then writes it in one
			// write: nothing is written yet that could name another checkout.
			// The registration is this intent's where the process that
			// recorded it, under this very name, is known to be dead; while it
			// runs, it may be the one writing it.
			return if self.writer_alive() {
				Owned::Unknown(Unproven::Writing { pid: self.pid })
			} else {
				Owned::Ours
			};
		}
		match checkout_in_gitdir(&text, admin) {
			Ok(checkout) => same_checkout(&checkout, &self.checkout),
			Err(why) => Owned::Unknown(Unproven::NoCheckout { text, why }),
		}
	}
}

/// The text of the registration file `path` (a `gitdir`), where it is the
/// file git writes: a regular file, read without following a link. No text
/// where no entry has the name (git has not created it yet). Any other entry
/// is no record git writes, and reads as neither way: a symlink (one that
/// leads nowhere would read as no file, and so as nothing written yet; one
/// that leads to a file would read another file's text), a directory, or a
/// special file (whose open could wait for a writer).
fn read_gitdir(path: &Path) -> Result<String, Unproven> {
	let entry = match fs::symlink_metadata(path) {
		Ok(entry) => entry,
		Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(String::new()),
		Err(err) => return Err(Unproven::Gitdir(err)),
	};
	if !entry.file_type().is_file() {
		return Err(Unproven::NotAFile { what: kind_of_entry(path, &entry) });
	}
	// The entry can change between the look and the open: the open follows
	// no link and waits for no writer, and what it opened is read only where
	// it is a regular file.
	let mut file = open_no_follow(path).map_err(Unproven::Gitdir)?;
	match file.metadata() {
		Ok(opened) if opened.file_type().is_file() => {},
		Ok(opened) => return Err(Unproven::NotAFile { what: kind_of_entry(path, &opened) }),
		Err(err) => return Err(Unproven::Gitdir(err)),
	}
	let mut text = String::new();
	file.read_to_string(&mut text).map_err(Unproven::Gitdir)?;
	Ok(text)
}

/// `path` opened to read: the open follows no link there (on Windows, no
/// reparse point), and does not wait for a writer where `path` is a special
/// file.
fn open_no_follow(path: &Path) -> io::Result<File> {
	let mut options = OpenOptions::new();
	options.read(true);
	#[cfg(unix)]
	std::os::unix::fs::OpenOptionsExt::custom_flags(
		&mut options,
		libc::O_NOFOLLOW | libc::O_NONBLOCK,
	);
	#[cfg(windows)]
	std::os::windows::fs::OpenOptionsExt::custom_flags(
		&mut options,
		windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
	);
	options.open(path)
}

/// What the entry `path`, whose metadata is `meta` and which is not a
/// regular file, is, for a notice: a symlink names where it leads.
fn kind_of_entry(path: &Path, meta: &fs::Metadata) -> String {
	let kind = meta.file_type();
	if kind.is_symlink() {
		match fs::read_link(path) {
			Ok(target) => format!("a symlink to {}", escaped(&target.to_string_lossy())),
			Err(_) => "a symlink".to_owned(),
		}
	} else if kind.is_dir() {
		"a directory".to_owned()
	} else {
		"neither a file nor a directory".to_owned()
	}
}

/// The checkout the text `text` of the registration `admin`'s `gitdir`
/// names, where it is a text git writes there; else why it is not. Only what
/// every check proves passes, and anything else is refused: the path and one
/// newline, with no other white space at its ends and no control character
/// in it; no `.` part, and no `..` part but those a relative path starts
/// with; an absolute path in the platform's own form (a `\\?\` spelling
/// among them), or a relative one where the repository sets
/// `extensions.relativeWorktrees`; and, with repeated or trailing separators
/// taken away, a last part of `.git` whose directory is not the root of a
/// file system.
///
/// The parts are read from the text itself: [`Path::components`] drops a
/// `.` part, so `<checkout>/./.git` and `<checkout>/.git/.` would read as
/// `<checkout>/.git`. Git writes the checkout's real path, which holds no
/// `.` or `..`; after a symlink, `..` leads where the file system says, not
/// the text, and in a `\\?\` path neither is resolved. Git 2.48 and later
/// write the path relative to the registration under
/// `worktree.useRelativePaths`, which sets that extension:
/// `relative_path(<checkout>, <registration>)` and `/.git`, of both real
/// paths, whose `..` parts all come first (`write_worktree_linking_files`).
/// Git reads it through the file system, not as text:
/// `strbuf_realpath_forgiving` of `<registration>/<text>`
/// (`get_linked_worktree`, `should_prune_worktree`), so a `..` after a
/// symlink climbs from where the symlink leads. This reads it from the
/// registration's real path ([`from_registration`]), which holds no symlink,
/// so each `..` the text starts with leads where git's reading leads; a `..`
/// after a name, which git never writes, is refused.
fn checkout_in_gitdir(text: &str, admin: &Path) -> Result<PathBuf, String> {
	let ended = text.strip_suffix('\n');
	let path = ended.unwrap_or(text);
	if path.is_empty() {
		return Err("it holds no path".to_owned());
	}
	if path.starts_with(char::is_whitespace) || path.ends_with(char::is_whitespace) {
		return Err("it begins or ends with white space".to_owned());
	}
	if path.contains(char::is_control) {
		return Err("it holds a control character".to_owned());
	}
	// The parts as the text spells them, before a reading of the path drops
	// any of them.
	let parts: Vec<&str> = path
		.split(std::path::is_separator)
		.filter(|part| !part.is_empty())
		.collect();
	let climbs = parts.iter().take_while(|part| **part == "..").count();
	let path = Path::new(path);
	let gitdir = if path.is_absolute() {
		if parts.iter().any(|part| matches!(*part, "." | "..")) {
			return Err(
				"it holds a `.` or `..` part, which the real path git writes never holds (after a \
				 symlink, `..` leads where the file system says, not the text)"
					.to_owned(),
			);
		}
		path.components().collect::<PathBuf>()
	} else {
		if !path.components().all(|part| {
			matches!(part, Component::Normal(_) | Component::CurDir | Component::ParentDir)
		}) {
			return Err("it is relative to a drive or a root, not to the registration".to_owned());
		}
		let names = &parts[climbs..];
		if names.contains(&".") {
			return Err("it holds a `.` part, which the path git writes never holds".to_owned());
		}
		if names.contains(&"..") {
			return Err(
				"it holds a `..` part after a name, which the path git writes never holds (its `..` \
				 parts all come first; after a symlink, `..` leads where the file system says, not \
				 the text)"
					.to_owned(),
			);
		}
		match admin
			.parent()
			.and_then(Path::parent)
			.map(relative_worktrees)
		{
			Some(Ok(true)) => {},
			Some(Ok(false)) | None => {
				return Err(
					"it is a relative path, and the repository does not set \
					 extensions.relativeWorktrees"
						.to_owned(),
				);
			},
			Some(Err(err)) => {
				return Err(format!(
					"it is a relative path, and whether the repository sets \
					 extensions.relativeWorktrees cannot be read ({err})"
				));
			},
		}
		let base = fs::canonicalize(admin).map_err(|err| {
			format!(
				"it is a relative path, and the real path of the registration it leads from cannot be \
				 read ({err})"
			)
		})?;
		from_registration(base, climbs, names)
	};
	let checkout = match (gitdir.parent(), gitdir.file_name()) {
		(Some(checkout), Some(leaf)) if leaf == ".git" => match checkout.parent() {
			Some(_) => checkout.to_path_buf(),
			None => return Err("it names the root of a file system as the checkout".to_owned()),
		},
		(_, Some(_)) => return Err("its last part is not .git".to_owned()),
		(_, None) => return Err("it names no file".to_owned()),
	};
	if ended.is_none() {
		return Err("it does not end in a newline, as the text git writes does".to_owned());
	}
	Ok(checkout)
}

/// The path a relative `gitdir` names from `base`, the real path of its
/// registration: `climbs` parts up, then the parts `names`. A real path
/// holds no symlink, so the directory a `..` from it leads to is the one its
/// text names, as git's reading through the file system finds it; the names
/// may pass through a symlink, which [`same_checkout`] resolves as git does.
/// Part by part, not `base.join(...)`: Windows reads `/` as a separator in
/// the text and not after the `\\?\` of a real path.
fn from_registration(base: PathBuf, climbs: usize, names: &[&str]) -> PathBuf {
	let mut read = base;
	for _ in 0..climbs {
		read.pop();
	}
	read.extend(names);
	read
}

/// Whether the repository whose common dir is `common_dir` sets
/// `extensions.relativeWorktrees`, as git reads its own config file there:
/// git writes the paths of a registration relative to it only then.
fn relative_worktrees(common_dir: &Path) -> io::Result<bool> {
	let mut cmd = std::process::Command::new("git");
	crate::git_process::clear_local_git_env(&mut cmd);
	let read = cmd
		.arg("config")
		.arg("--file")
		.arg(git_spelling(&common_dir.join("config")))
		.args(["--bool", "--get", "extensions.relativeWorktrees"])
		.stdin(std::process::Stdio::null())
		.output()?;
	match read.status.code() {
		Some(0) => Ok(String::from_utf8_lossy(&read.stdout).trim() == "true"),
		// Not set.
		Some(1) => Ok(false),
		_ => Err(io::Error::other(format!(
			"git config: {}",
			String::from_utf8_lossy(&read.stderr).trim()
		))),
	}
}

/// When the process `pid` started, in a unit of the platform's; `None` when
/// no such process runs (a zombie has ended), or it cannot be read.
#[cfg(target_os = "linux")]
fn process_start(pid: u32) -> Option<u64> {
	let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
	// Fields after the command, which may hold spaces and parentheses: the
	// state, then 18 more, then the start time in clock ticks since boot.
	let mut fields = stat.get(stat.rfind(')')? + 1..)?.split_whitespace();
	if matches!(fields.next()?, "Z" | "X" | "x") {
		return None;
	}
	fields.nth(18)?.parse().ok()
}

/// When the process `pid` started, in microseconds since the epoch.
#[cfg(target_os = "macos")]
fn process_start(pid: u32) -> Option<u64> {
	/// `SZOMB` of `<sys/proc.h>`.
	const ZOMBIE: u32 = 5;
	let pid = libc::c_int::try_from(pid).ok()?;
	// SAFETY: proc_bsdinfo is plain data; proc_pidinfo writes at most `size`
	// bytes into it.
	let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
	let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
	if got != size || info.pbi_status == ZOMBIE {
		return None;
	}
	Some(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
}

/// When the process `pid` was created, as a `FILETIME`.
#[cfg(windows)]
fn process_start(pid: u32) -> Option<u64> {
	use windows_sys::Win32::{
		Foundation::{CloseHandle, FILETIME},
		System::Threading::{
			GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
		},
	};
	/// `STILL_ACTIVE`: the exit code of a process that runs.
	const STILL_ACTIVE: u32 = 259;
	// SAFETY: the handle is checked, used for queries only, and closed.
	unsafe {
		let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
		if handle.is_null() {
			return None;
		}
		let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
		let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
		let mut code = 0u32;
		let running = GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE;
		let timed = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
		CloseHandle(handle);
		(running && timed)
			.then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
	}
}

/// Elsewhere no start time is read, so no intent is written, and what a
/// dead holder leaves half written is left alone.
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
const fn process_start(_pid: u32) -> Option<u64> {
	None
}

/// What a look at a registration found.
enum Look {
	/// An add was still writing it, and it lacks this (`commondir is empty`).
	Incomplete(String),
	/// It is whole, or locked by someone for a reason of their own.
	Whole,
	/// It cannot be read, so nothing about it is known.
	Unreadable(io::Error),
}

/// What a look at the registration `admin` found. A read that fails gives
/// [`Look::Unreadable`], which proves nothing: the dead writer's intent then
/// stays, so that a later holder looks again.
fn look(admin: &Path) -> Look {
	match fs::read_to_string(admin.join("locked")) {
		Ok(reason) if !matches!(reason.trim(), "" | "initializing") => return Look::Whole,
		Err(err) if err.kind() != io::ErrorKind::NotFound => return Look::Unreadable(err),
		_ => {},
	}
	for name in ["gitdir", "commondir", "HEAD"] {
		match fs::metadata(admin.join(name)) {
			Ok(meta) if meta.len() > 0 => {},
			Ok(_) => return Look::Incomplete(format!("{name} is empty")),
			Err(err) if err.kind() == io::ErrorKind::NotFound => {
				return Look::Incomplete(format!("{name} is missing"));
			},
			Err(err) => return Look::Unreadable(err),
		}
	}
	Look::Whole
}

impl Drop for RegistrationGuard {
	fn drop(&mut self) {
		// With the lock still held: this holder's add is over, done or undone.
		// The dead writers' intents it kept stay for the next holder. A holder
		// that could not read the record never recorded an intent in it
		// (`intend` refuses), so it never comes here with one to take away.
		if self.intended.is_some() {
			keep_only(&self.key, &self.kept);
		}
		// Unlocked before it is closed: a child forked but not yet exec'd
		// shares the open file, and would keep the lock until it execs.
		if let Some(file) = self.file.take() {
			let _ = file.unlock();
		}
		let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
		held.remove(&self.key);
		drop(held);
		RELEASED.notify_all();
	}
}

#[cfg(test)]
mod tests {
	use std::{
		process::{Command, Stdio},
		sync::{
			Arc,
			atomic::{AtomicBool, AtomicUsize, Ordering},
		},
		thread,
		time::{Duration, Instant},
	};

	use super::*;

	/// Where the tests below tell their child process the common dir to lock.
	const CHILD_DIR: &str = "PI_ISO_TEST_REGISTRATION_CHILD_DIR";

	/// A fresh scratch dir named for `name` and this process.
	fn scratch(name: &str) -> PathBuf {
		let dir =
			std::env::temp_dir().join(format!("pi-iso-registration-{name}-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();
		dir
	}

	/// The notices the waits of `work` give, with its result.
	fn noticed<R>(cancel: Arc<AtomicBool>, work: impl FnOnce() -> R) -> (R, Vec<String>) {
		let notices = Arc::new(Mutex::new(Vec::new()));
		let sink = Arc::clone(&notices);
		let hooks = WaitHooks::new(
			move || cancel.load(Ordering::SeqCst),
			move |message| sink.lock().unwrap().push(message.to_owned()),
		);
		let result = with_wait_hooks(hooks, work);
		let notices = notices.lock().unwrap().clone();
		(result, notices)
	}

	/// A policy with short times, for the tests.
	const fn quick(notice_after: Duration, limit: Duration) -> Policy {
		Policy { notice_after, limit, cancellable: true }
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

	/// A child process of this test binary that takes the lock of `dir`
	/// ([`take_the_lock_in_a_child`]) and holds it until `dir/release` exists.
	fn holder_process(dir: &Path) -> std::process::Child {
		Command::new(std::env::current_exe().unwrap())
			.args([
				"--exact",
				"registration::tests::take_the_lock_in_a_child",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env(CHILD_DIR, dir)
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.spawn()
			.unwrap()
	}

	/// Polls `ready` for up to a minute, or until `child` ends.
	fn wait_for(child: &mut std::process::Child, ready: impl Fn() -> bool) -> bool {
		let started = Instant::now();
		while !ready() && started.elapsed() < Duration::from_mins(1) {
			if child.try_wait().unwrap().is_some() {
				return ready();
			}
			thread::sleep(Duration::from_millis(10));
		}
		ready()
	}

	/// The lock holds across processes: a child process of this test binary
	/// gets it only after this process lets go of it.
	#[test]
	fn another_process_waits_for_the_lock() {
		let dir = scratch("processes");
		let (asked, took) = (dir.join("asked"), dir.join("took"));
		fs::write(dir.join("release"), "").unwrap();
		let held = lock_worktree_registrations(&dir).unwrap();
		let mut child = holder_process(&dir);
		wait_for(&mut child, || asked.exists());
		// The child asks for the lock and, unless this process's lock stops
		// it, writes `took` a moment later.
		thread::sleep(Duration::from_millis(500));
		let took_while_held = took.exists();
		drop(held);
		let output = child.wait_with_output().unwrap();
		let stdout = String::from_utf8_lossy(&output.stdout);
		assert!(output.status.success(), "{stdout}{}", String::from_utf8_lossy(&output.stderr));
		assert!(stdout.contains("1 passed"), "the child ran no test: {stdout}");
		assert!(asked.exists(), "the child never asked for the lock");
		assert!(!took_while_held, "the child took the lock while this process held it");
		assert!(took.exists(), "the child never took the lock");
		let _ = fs::remove_dir_all(dir);
	}

	/// Run by the tests above and below in a child process: asks for the lock
	/// of the dir it is told, says it took it, and holds it until `release`
	/// exists there.
	#[test]
	#[ignore = "run by another test, in a child process"]
	fn take_the_lock_in_a_child() {
		let dir = std::env::var_os(CHILD_DIR).expect("run by another test");
		let dir = Path::new(&dir);
		fs::write(dir.join("asked"), "").unwrap();
		let guard = lock_worktree_registrations(dir).unwrap();
		fs::write(dir.join("took"), "").unwrap();
		let started = Instant::now();
		while !dir.join("release").exists() && started.elapsed() < Duration::from_mins(1) {
			thread::sleep(Duration::from_millis(10));
		}
		drop(guard);
	}

	/// A wait for a lock another process holds says once, past the notice
	/// time, which process holds it, and then gets the lock when it is let go.
	#[test]
	fn a_wait_says_once_which_process_holds_the_lock() {
		let dir = scratch("notice");
		let mut child = holder_process(&dir);
		assert!(wait_for(&mut child, || dir.join("took").exists()), "the child never took the lock");
		let releaser = {
			let release = dir.join("release");
			thread::spawn(move || {
				thread::sleep(Duration::from_millis(1500));
				fs::write(release, "").unwrap();
			})
		};
		let policy = quick(Duration::from_millis(300), Duration::from_secs(30));
		let (result, notices) = noticed(Arc::default(), || lock(&dir, &policy).map(drop));
		releaser.join().unwrap();
		assert!(child.wait().unwrap().success());
		assert!(result.is_ok(), "{result:?}");
		let holder = format!("held by pid {}", child.id());
		assert_eq!(notices.len(), 1, "{notices:?}");
		assert!(notices[0].contains(&holder), "{notices:?} does not say {holder}");
		let _ = fs::remove_dir_all(dir);
	}

	/// A holder whose process the holder file names already leaves the file
	/// as it is: a rewrite truncates it, and the close of a file truncated and
	/// written again can wait for the disk ([`name_holder`]), under the lock.
	/// A holder of another process than the file names writes its own pid.
	#[test]
	fn a_holder_the_holder_file_names_leaves_the_file_alone() {
		let dir = scratch("holder-named");
		let holder = dir.join(HOLDER_FILE);
		let own = format!("{}\n", std::process::id());
		// A time no write gives the file: a rewrite sets it to now.
		let long_ago = std::time::SystemTime::UNIX_EPOCH + Duration::from_hours(24);
		let age = |path: &Path| {
			File::options()
				.write(true)
				.open(path)
				.unwrap()
				.set_modified(long_ago)
				.unwrap();
		};
		let written = |path: &Path| fs::metadata(path).unwrap().modified().unwrap() != long_ago;
		drop(lock_worktree_registrations(&dir).unwrap());
		let first = fs::read_to_string(&holder).unwrap();
		age(&holder);
		drop(lock_worktree_registrations(&dir).unwrap());
		let again = (fs::read_to_string(&holder).unwrap(), written(&holder));
		// Control: a file that names another process is written again.
		fs::write(&holder, "1\n").unwrap();
		age(&holder);
		drop(lock_worktree_registrations(&dir).unwrap());
		let other = (fs::read_to_string(&holder).unwrap(), written(&holder));
		assert_eq!(
			(first, again, other),
			(own.clone(), (own.clone(), false), (own, true)),
			"(first holder's file, the same process's next holder: file and rewritten, another \
			 process's file then: file and rewritten)"
		);
		let _ = fs::remove_dir_all(dir);
	}

	/// A wait that reaches its limit gives up with an error that names itself
	/// and the holder.
	#[test]
	fn a_wait_gives_up_at_its_limit_with_a_named_error() {
		let dir = scratch("limit");
		let held = lock_worktree_registrations(&dir).unwrap();
		let policy = quick(Duration::from_secs(60), Duration::from_millis(300));
		let started = Instant::now();
		let (result, _) = noticed(Arc::default(), || lock(&dir, &policy).map(drop));
		let took = started.elapsed();
		drop(held);
		let err = result.expect_err("the wait got a lock that was held");
		let message = err.to_string();
		assert!(message.starts_with("WorktreeRegistrationLockTimeout:"), "{message}");
		assert!(message.contains(&format!("held by pid {}", std::process::id())), "{message}");
		assert!(took < Duration::from_secs(10), "the wait went on for {took:?}");
		let _ = fs::remove_dir_all(dir);
	}

	/// A cancel of the start reaches its wait, in this process and for a lock
	/// another process holds; a cleanup's wait is not cancelled.
	#[test]
	fn a_cancel_of_the_start_ends_its_wait() {
		let dir = scratch("cancel");
		let mut child = holder_process(&dir);
		assert!(wait_for(&mut child, || dir.join("took").exists()), "the child never took the lock");
		for policy in [quick(Duration::from_secs(60), Duration::from_secs(60)), Policy {
			cancellable: false,
			..quick(Duration::from_secs(60), Duration::from_millis(1500))
		}] {
			let cancel = Arc::new(AtomicBool::new(false));
			let canceller = {
				let cancel = Arc::clone(&cancel);
				thread::spawn(move || {
					thread::sleep(Duration::from_millis(300));
					cancel.store(true, Ordering::SeqCst);
				})
			};
			let started = Instant::now();
			let (result, _) = noticed(cancel, || lock(&dir, &policy).map(drop));
			canceller.join().unwrap();
			let message = result
				.expect_err("the wait got a lock that was held")
				.to_string();
			let expected = if policy.cancellable {
				"WorktreeRegistrationLockCancelled:"
			} else {
				"WorktreeRegistrationLockTimeout:"
			};
			assert!(message.starts_with(expected), "{message}");
			assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
		}
		fs::write(dir.join("release"), "").unwrap();
		assert!(child.wait().unwrap().success());
		let _ = fs::remove_dir_all(dir);
	}

	/// A lock file that cannot be opened for another reason than permission
	/// is waited out, not fallen back from: a directory in its place, and, on
	/// every OS, a common dir that is a regular file.
	#[test]
	fn a_lock_file_that_cannot_be_opened_is_waited_out() {
		let dir = scratch("unopenable");
		fs::create_dir_all(dir.join(LOCK_FILE)).unwrap();
		let policy = quick(Duration::from_millis(100), Duration::from_millis(600));
		let waited_out = |result: Result<(), RegistrationLockError>, notices: Vec<String>| {
			let message = result
				.expect_err("the lock was taken without its file")
				.to_string();
			assert!(message.starts_with("WorktreeRegistrationLockTimeout:"), "{message}");
			assert!(
				notices
					.iter()
					.all(|n| !n.contains("within this process only")),
				"{notices:?}"
			);
		};
		let (result, notices) = noticed(Arc::default(), || lock(&dir, &policy).map(drop));
		// Windows reports a directory opened as a file as access denied, which
		// is a permission error there.
		if cfg!(windows) {
			assert!(result.is_ok(), "{result:?}");
		} else {
			waited_out(result, notices);
		}
		let file = dir.join("a-file");
		fs::write(&file, "not a common dir\n").unwrap();
		let (result, notices) = noticed(Arc::default(), || lock(&file, &policy).map(drop));
		waited_out(result, notices);
		let _ = fs::remove_dir_all(dir);
	}

	/// A common dir where the lock file cannot be created falls back to a
	/// lock within this process, and says so once.
	#[cfg(unix)]
	#[test]
	fn a_common_dir_without_write_permission_falls_back_and_says_so_once() {
		use std::os::unix::fs::PermissionsExt as _;
		let dir = scratch("readonly");
		fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
		if fs::write(dir.join("probe"), "").is_ok() {
			fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
			let _ = fs::remove_dir_all(dir);
			eprintln!("UNKNOWN: this user can write a mode-0555 dir (root), so no fall-back happens");
			return;
		}
		let (result, notices) = noticed(Arc::default(), || {
			let first = lock_worktree_registrations(&dir).map(drop);
			let second = lock_worktree_registrations(&dir).map(drop);
			first.and(second)
		});
		fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
		assert!(result.is_ok(), "{result:?}");
		let told = notices
			.iter()
			.filter(|n| n.contains("within this process only"))
			.count();
		assert_eq!(told, 1, "{notices:?}");
		let _ = fs::remove_dir_all(dir);
	}

	/// A handle that another process opened sharing only reads makes a lock
	/// wait (Windows error 32, a sharing violation), not fall back.
	#[cfg(windows)]
	#[test]
	fn a_sharing_violation_waits_instead_of_falling_back() {
		use std::os::windows::fs::OpenOptionsExt as _;
		const FILE_SHARE_READ: u32 = 1;
		let dir = scratch("sharing");
		let holder = OpenOptions::new()
			.read(true)
			.write(true)
			.create(true)
			.truncate(false)
			.share_mode(FILE_SHARE_READ)
			.open(dir.join(LOCK_FILE))
			.unwrap();
		let probe = OpenOptions::new()
			.read(true)
			.write(true)
			.open(dir.join(LOCK_FILE));
		assert_eq!(
			probe.err().and_then(|err| err.raw_os_error()),
			Some(32),
			"control: no sharing violation"
		);
		let done = Arc::new(AtomicBool::new(false));
		let waiter = {
			let (dir, done) = (dir.clone(), Arc::clone(&done));
			thread::spawn(move || {
				let policy = quick(Duration::from_millis(100), Duration::from_secs(30));
				let result = noticed(Arc::default(), || lock(&dir, &policy).map(drop));
				done.store(true, Ordering::SeqCst);
				result
			})
		};
		thread::sleep(Duration::from_millis(800));
		let done_while_open = done.load(Ordering::SeqCst);
		drop(holder);
		let (result, notices) = waiter.join().unwrap();
		assert!(!done_while_open, "the lock was taken while another handle kept the file to itself");
		assert!(result.is_ok(), "{result:?}");
		assert!(
			notices
				.iter()
				.all(|n| !n.contains("within this process only")),
			"{notices:?}"
		);
		let _ = fs::remove_dir_all(dir);
	}

	/// Half-written registrations as each test below leaves them in `dir`:
	/// `name`, `locked` still `initializing`, `commondir` still empty.
	fn half_written(dir: &Path, name: &str) -> PathBuf {
		let admin = dir.join("worktrees").join(name);
		fs::create_dir_all(&admin).unwrap();
		fs::write(admin.join("locked"), "initializing\n").unwrap();
		fs::write(admin.join("gitdir"), format!("{}\n", dir.join(name).join(".git").display()))
			.unwrap();
		fs::write(admin.join("HEAD"), "0123456789012345678901234567890123456789\n").unwrap();
		fs::write(admin.join("commondir"), "").unwrap();
		fs::create_dir_all(dir.join(name)).unwrap();
		admin
	}

	/// The intent a writer `pid` that started at `start` left in `dir` for
	/// the registration `name`.
	fn intent_of(dir: &Path, name: &str, pid: u32, start: u64) {
		let checkout = dir.join(name);
		fs::write(dir.join(INTENT_FILE), format!("{name}\n{pid}\n{start}\n{}\n", checkout.display()))
			.unwrap();
	}

	/// The intents [`INTENT_FILE`] of `dir` holds, in their order.
	fn intents_in(dir: &Path) -> Vec<Intent> {
		fs::read_to_string(dir.join(INTENT_FILE))
			.map_or_else(|_| Vec::new(), |text| Intent::parse_all(&text))
	}

	/// How the notice that a half-written registration no intent names stays
	/// begins for `admin`: the registration in full, under the common dir's
	/// canonical path as Git spells it. That can differ from the temp dir's
	/// spelling: `C:\Users\runneradmin\...` for `C:\Users\RUNNER~1\...` (and
	/// no `\\?\`) on Windows, `/private/var/...` for `/var/...` on macOS.
	fn unclaimed_prefix(admin: &Path) -> String {
		format!(
			"left the incomplete worktree registration {} (",
			git_spelling(&fs::canonicalize(admin).unwrap()).display()
		)
	}

	/// While it lives, the files of the registration `admin` cannot be
	/// removed: its dir's write permission is taken away on Unix, and its
	/// `HEAD` is held open without delete sharing on Windows.
	struct RemovalBlocked {
		#[cfg(unix)]
		admin: PathBuf,
		#[cfg(windows)]
		_head: File,
	}

	fn block_removal(admin: &Path) -> RemovalBlocked {
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt as _;
			fs::set_permissions(admin, fs::Permissions::from_mode(0o555)).unwrap();
			RemovalBlocked { admin: admin.to_path_buf() }
		}
		#[cfg(windows)]
		{
			use std::os::windows::fs::OpenOptionsExt as _;
			const FILE_SHARE_READ: u32 = 1;
			let head = OpenOptions::new()
				.read(true)
				.share_mode(FILE_SHARE_READ)
				.open(admin.join("HEAD"))
				.unwrap();
			RemovalBlocked { _head: head }
		}
	}

	impl Drop for RemovalBlocked {
		fn drop(&mut self) {
			#[cfg(unix)]
			{
				use std::os::unix::fs::PermissionsExt as _;
				let _ = fs::set_permissions(&self.admin, fs::Permissions::from_mode(0o755));
			}
		}
	}

	/// The pid and start time of a process that was killed.
	fn killed_process() -> (u32, u64) {
		let mut child = Command::new(std::env::current_exe().unwrap())
			.args([
				"--exact",
				"registration::tests::read_stdin_to_its_end",
				"--ignored",
				"--test-threads=1",
			])
			.stdin(Stdio::piped())
			.stdout(Stdio::null())
			.stderr(Stdio::null())
			.spawn()
			.unwrap();
		let pid = child.id();
		let start = process_start(pid).expect("the start of a running child");
		child.kill().unwrap();
		child.wait().unwrap();
		(pid, start)
	}

	#[test]
	#[ignore = "run by another test, in a child process"]
	fn read_stdin_to_its_end() {
		let _ = io::copy(&mut io::stdin(), &mut io::sink());
	}

	/// The next holder removes the registration an omp process that was
	/// killed left half written, as its intent names it, with a notice, and
	/// the intent; whole ones and one locked for a reason of its own stay.
	#[test]
	fn a_killed_writers_half_written_registration_is_removed() {
		let dir = scratch("killed-writer");
		let partial = half_written(&dir, "partial");
		let whole = dir.join("worktrees/whole");
		fs::create_dir_all(&whole).unwrap();
		fs::write(whole.join("gitdir"), "/somewhere/whole/.git\n").unwrap();
		fs::write(whole.join("commondir"), "../..\n").unwrap();
		fs::write(whole.join("HEAD"), "0123456789012345678901234567890123456789\n").unwrap();
		let kept = dir.join("worktrees/kept");
		fs::create_dir_all(&kept).unwrap();
		fs::write(kept.join("locked"), "on a USB stick\n").unwrap();
		let (pid, start) = killed_process();
		intent_of(&dir, "partial", pid, start);
		let (result, notices) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(result.is_ok(), "{result:?}");
		assert!(!partial.exists(), "the killed writer's registration stayed");
		assert!(whole.exists() && kept.exists(), "a registration that is not a dead add's went");
		assert!(!dir.join(INTENT_FILE).exists(), "the dead writer's intent stayed");
		assert_eq!(notices.len(), 1, "{notices:?}");
		assert!(notices[0].contains("removed the incomplete worktree registration"), "{notices:?}");
		assert!(notices[0].contains("commondir is empty"), "{notices:?}");
		let _ = fs::remove_dir_all(dir);
	}

	/// A half-written registration that no intent names, as a `git worktree
	/// add` outside omp writes it, stays, told once; so does the one a live
	/// writer's intent names.
	#[test]
	fn a_registration_no_dead_writers_intent_names_stays() {
		let dir = scratch("unclaimed");
		let outside = half_written(&dir, "outside");
		let (first, notices) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(first.is_ok(), "{first:?}");
		assert!(outside.exists(), "an outside git's fresh registration went");
		assert_eq!(notices.len(), 1, "{notices:?}");
		assert!(notices[0].contains("left the incomplete worktree registration"), "{notices:?}");
		let (again, notices) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(again.is_ok() && notices.is_empty(), "{again:?} {notices:?}");
		let live = half_written(&dir, "live");
		intent_of(&dir, "live", std::process::id(), OWN_START.expect("this process's start"));
		let (result, _) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(result.is_ok(), "{result:?}");
		assert!(live.exists(), "a live writer's registration went");
		assert!(outside.exists(), "an outside git's fresh registration went");
		let _ = fs::remove_dir_all(dir);
	}

	/// A burst of holders looks over the registrations of their repository
	/// for half-written ones that no intent names once, not each holder: the
	/// look reads every registration under the lock, which each start of the
	/// repository waits for twice, so a look per holder adds up over a burst
	/// of starts.
	#[test]
	fn a_burst_of_holders_looks_over_the_registrations_once() {
		let dir = scratch("look-burst");
		half_written(&dir, "first");
		let (looked, first) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		half_written(&dir, "second");
		let (next, second) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(looked.is_ok() && next.is_ok(), "{looked:?} {next:?}");
		assert_eq!(first.len(), 1, "{first:?}");
		assert!(second.is_empty(), "the next holder looked over the registrations again: {second:?}");
		let _ = fs::remove_dir_all(dir);
	}

	/// The first holder past [`UNCLAIMED_LOOK_INTERVAL`] after a look looks
	/// again, tells what was half written since by its full name, and puts
	/// the next look an interval away again: the holder right after it does
	/// not look.
	#[test]
	fn the_first_holder_past_the_interval_looks_again() {
		let dir = scratch("look-again");
		let (looked, first) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let second = half_written(&dir, "second");
		// As if the interval had passed since that look: the next look is due
		// now.
		UNCLAIMED_LOOK_DUE
			.lock()
			.unwrap()
			.insert(fs::canonicalize(&dir).unwrap(), Instant::now());
		let (again, notices) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let third = half_written(&dir, "third");
		let (next, later) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(looked.is_ok() && again.is_ok() && next.is_ok(), "{looked:?} {again:?} {next:?}");
		assert!(first.is_empty(), "{first:?}");
		assert_eq!(notices.len(), 1, "{notices:?}");
		assert!(
			notices[0].starts_with(&unclaimed_prefix(&second)),
			"{notices:?} does not begin {:?}",
			unclaimed_prefix(&second)
		);
		assert!(
			later.is_empty(),
			"the holder right after the look past the interval looked again ({}): {later:?}",
			third.display()
		);
		let _ = fs::remove_dir_all(dir);
	}

	/// A dead writer's half-written registration that cannot be removed keeps
	/// its intent, also past the intent of a holder after it, and the first
	/// holder once it can be removed removes it. A holder that cannot remove
	/// it says why, and does not tell it as one that no intent names.
	#[test]
	fn a_registration_that_cannot_be_removed_keeps_its_dead_writers_intent() {
		let dir = scratch("removal-denied");
		let partial = half_written(&dir, "partial");
		let (pid, start) = killed_process();
		intent_of(&dir, "partial", pid, start);
		let blocked = block_removal(&partial);
		assert!(
			fs::remove_file(partial.join("HEAD")).is_err(),
			"control: a file of the blocked registration could be removed"
		);
		let names = |intents: Vec<Intent>| {
			intents
				.into_iter()
				.map(|intent| intent.name)
				.collect::<Vec<_>>()
		};
		let (first, denied) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(first.is_ok(), "{first:?}");
		assert!(partial.join("HEAD").exists(), "the blocked registration went");
		assert_eq!(denied.len(), 1, "{denied:?}");
		let shown = git_spelling(&fs::canonicalize(&partial).unwrap());
		assert!(
			denied[0].starts_with(&format!(
				"cannot remove the incomplete worktree registration {} (",
				shown.display()
			)),
			"{denied:?}"
		);
		let kept = intents_in(&dir);
		assert_eq!(
			kept
				.iter()
				.map(|intent| (intent.name.as_str(), intent.pid))
				.collect::<Vec<_>>(),
			[("partial", pid)],
			"the dead writer's intent went with the failed removal"
		);
		// A holder after it records its own intent, and lets go.
		let (held, _) = noticed(Arc::default(), || {
			let mut guard = lock_worktree_registrations(&dir)?;
			guard.intend("other", &dir.join("other")).unwrap();
			Ok::<_, RegistrationLockError>(names(intents_in(&dir)))
		});
		assert_eq!(held.unwrap(), ["other", "partial"], "the holder's own intent did not come first");
		assert_eq!(
			names(intents_in(&dir)),
			["partial"],
			"the dead writer's intent went with a later holder's"
		);
		drop(blocked);
		let (last, removed) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(last.is_ok(), "{last:?}");
		assert!(!partial.exists(), "the registration stayed once it could be removed");
		assert!(
			!dir.join(INTENT_FILE).exists(),
			"the dead writer's intent outlived its registration"
		);
		assert_eq!(removed.len(), 1, "{removed:?}");
		assert!(
			removed[0].starts_with("removed the incomplete worktree registration "),
			"{removed:?}"
		);
		let _ = fs::remove_dir_all(dir);
	}

	/// After a `git worktree add` under the lock failed, the holder tells at
	/// once each half-written registration that no intent names, though the
	/// next look is not due, and again though this process told it before:
	/// such an add dies on one. The registration it intended is not told, nor
	/// told twice one it told as it took the lock.
	#[test]
	fn a_failed_add_tells_at_once_what_no_intent_names() {
		let dir = scratch("failed-add");
		let (looked, first) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let outside = half_written(&dir, "outside");
		let (guard, at_lock) = noticed(Arc::default(), || lock_worktree_registrations(&dir));
		let mut guard = guard.unwrap();
		guard.intend("mine", &dir.join("mine")).unwrap();
		let mine = half_written(&dir, "mine");
		let ((), after) = noticed(Arc::default(), || guard.tell_after_failed_add());
		drop(guard);
		fs::remove_dir_all(mine).unwrap();
		let (guard, _) = noticed(Arc::default(), || lock_worktree_registrations(&dir));
		let mut guard = guard.unwrap();
		let ((), again) = noticed(Arc::default(), || guard.tell_after_failed_add());
		drop(guard);
		// A holder whose look at the lock tells `fresh` (the look is due).
		let fresh = half_written(&dir, "fresh");
		UNCLAIMED_LOOK_DUE
			.lock()
			.unwrap()
			.insert(fs::canonicalize(&dir).unwrap(), Instant::now());
		let (guard, looked_fresh) = noticed(Arc::default(), || lock_worktree_registrations(&dir));
		let mut guard = guard.unwrap();
		let ((), after_fresh) = noticed(Arc::default(), || guard.tell_after_failed_add());
		drop(guard);
		assert!(looked.is_ok() && first.is_empty(), "{looked:?} {first:?}");
		assert!(at_lock.is_empty(), "control: the look at the lock was due: {at_lock:?}");
		assert_eq!(after.len(), 1, "{after:?}");
		assert!(after[0].starts_with(&unclaimed_prefix(&outside)), "{after:?}");
		assert_eq!(again.len(), 1, "{again:?}");
		assert!(again[0].starts_with(&unclaimed_prefix(&outside)), "{again:?}");
		assert_eq!(looked_fresh.len(), 1, "{looked_fresh:?}");
		assert!(looked_fresh[0].starts_with(&unclaimed_prefix(&fresh)), "{looked_fresh:?}");
		assert_eq!(after_fresh.len(), 1, "{after_fresh:?}");
		assert!(after_fresh[0].starts_with(&unclaimed_prefix(&outside)), "{after_fresh:?}");
		let _ = fs::remove_dir_all(dir);
	}

	/// A dead writer's intent whose name is more than one path component
	/// removes nothing, also a half-written registration where that name
	/// leads: no omp writes such a name.
	#[test]
	fn an_intent_named_past_the_registrations_removes_nothing() {
		let dir = scratch("intent-escape");
		let target = dir.join("aside");
		fs::create_dir_all(dir.join("worktrees")).unwrap();
		fs::create_dir_all(&target).unwrap();
		fs::write(target.join("locked"), "initializing\n").unwrap();
		fs::write(target.join("gitdir"), "").unwrap();
		let (pid, start) = killed_process();
		intent_of(&dir, "../aside", pid, start);
		let (result, notices) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(result.is_ok(), "{result:?}");
		assert!(target.exists(), "a dead writer's intent removed {} {notices:?}", target.display());
		assert!(!dir.join(INTENT_FILE).exists(), "the dead writer's intent stayed");
		let _ = fs::remove_dir_all(dir);
	}

	/// An intent whose pid now names another process, one that started at
	/// another time, is a dead writer's.
	#[test]
	fn an_intent_whose_pid_names_another_process_is_a_dead_writers() {
		let dir = scratch("reused-pid");
		let partial = half_written(&dir, "partial");
		let start = OWN_START.expect("this process's start");
		intent_of(&dir, "partial", std::process::id(), start + 1);
		let (result, notices) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(result.is_ok(), "{result:?}");
		assert!(!partial.exists(), "the registration of a writer whose pid was reused stayed");
		assert_eq!(notices.len(), 1, "{notices:?}");
		let _ = fs::remove_dir_all(dir);
	}

	/// The intent a holder records names the registration `git worktree add`
	/// writes, and goes when the holder lets go.
	#[test]
	fn an_add_intends_the_name_git_gives_its_registration() {
		let dir = scratch("intent-name");
		fs::create_dir_all(dir.join("worktrees/merged")).unwrap();
		fs::create_dir_all(dir.join("worktrees/merged1")).unwrap();
		let mut guard = lock_worktree_registrations(&dir).unwrap();
		guard.intend_add(&dir.join("trees/merged")).unwrap();
		let intent = intents_in(&dir).into_iter().next().expect("an intent");
		assert_eq!((intent.name.as_str(), intent.pid), ("merged2", std::process::id()));
		assert!(intent.writer_alive());
		drop(guard);
		assert!(!dir.join(INTENT_FILE).exists(), "the intent outlived its holder");
		let _ = fs::remove_dir_all(dir);
	}

	/// Runs stock `git` with `args` in `dir`, without the repository-local Git
	/// variables this test process may have, and asserts that it succeeded.
	fn stock_git<I: IntoIterator<Item = S>, S: AsRef<std::ffi::OsStr>>(dir: &Path, args: I) {
		let mut cmd = Command::new("git");
		cmd.current_dir(dir).args(args);
		crate::git_process::clear_local_git_env(&mut cmd);
		let out = cmd.output().unwrap();
		assert!(out.status.success(), "{cmd:?}: {}", String::from_utf8_lossy(&out.stderr));
	}

	/// For a checkout whose base name Git rewrites, or keeps, the intent names
	/// the registration stock `git worktree add` writes for it: also when that
	/// name is taken and Git appends a number, and when the checkout is given
	/// with a trailing separator.
	#[test]
	fn an_add_intends_the_name_git_gives_a_base_name_it_rewrites() {
		let dir = scratch("intent-rewrite");
		let repo = dir.join("repo");
		fs::create_dir_all(&repo).unwrap();
		stock_git(&repo, ["init", "-q"]);
		stock_git(&repo, [
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"init",
		]);
		let common = repo.join(".git");
		let registrations = || -> HashSet<String> {
			fs::read_dir(common.join("worktrees")).map_or_else(
				|_| HashSet::new(),
				|entries| {
					entries
						.filter_map(Result::ok)
						.map(|entry| entry.file_name().to_string_lossy().into_owned())
						.collect()
				},
			)
		};
		let check = |checkout: &Path| {
			fs::create_dir_all(checkout.parent().unwrap()).unwrap();
			let before = registrations();
			let mut guard = lock_worktree_registrations(&common).unwrap();
			guard.intend_add(checkout).unwrap();
			let intended = intents_in(&guard.key)
				.into_iter()
				.next()
				.map(|intent| intent.name);
			drop(guard);
			let add = ["worktree", "add", "--detach", "--no-checkout"];
			stock_git(
				&repo,
				add.iter()
					.map(std::ffi::OsStr::new)
					.chain([checkout.as_os_str(), std::ffi::OsStr::new("HEAD")]),
			);
			let made: Vec<String> = registrations().difference(&before).cloned().collect();
			assert_eq!(made.len(), 1, "checkout {checkout:?}: {made:?}");
			assert_eq!(intended.as_deref(), Some(made[0].as_str()), "checkout {checkout:?}");
		};
		// Names Windows does not allow in a path are tried on Unix alone.
		let unix_only: &[&str] = if cfg!(unix) {
			&["tab\there", "colon:q?", "star*", "back\\slash", "trail.", "del\u{7f}"]
		} else {
			&[]
		};
		let bases: Vec<&str> =
			["m", "two words", "a~b^c[d", "x..y", "at@{now}", ".dot", "end.lock.lock", "ünï"]
				.into_iter()
				.chain(unix_only.iter().copied())
				.collect();
		// Each name twice: the second add finds the first one's name taken.
		for (i, base) in bases.iter().chain(&bases).enumerate() {
			check(&dir.join(format!("trees{i}")).join(base));
		}
		let mut slash = dir.join("trees-slash").join("slash end").into_os_string();
		slash.push(std::path::MAIN_SEPARATOR_STR);
		check(Path::new(&slash));
		let _ = fs::remove_dir_all(dir);
	}

	/// What [`reader_probe_mode`] answers: whether `HEAD` could not be read
	/// under the mode (the control), then (both holders took the lock, the
	/// intents kept after the first, the registration still there after the
	/// second, the intent file still there after the second), then each
	/// holder's notices.
	#[cfg(unix)]
	type ProbeMode = (bool, (bool, Vec<String>, bool, bool), Vec<String>, Vec<String>);

	/// Reader probe: a dead writer's half-written registration, its dir set
	/// to `mode` for one holder and then given back (0o755) for the next.
	#[cfg(unix)]
	fn reader_probe_mode(label: &str, mode: u32) -> ProbeMode {
		use std::os::unix::fs::PermissionsExt as _;
		let dir = scratch(label);
		let partial = half_written(&dir, "partial");
		let (pid, start) = killed_process();
		intent_of(&dir, "partial", pid, start);
		fs::set_permissions(&partial, fs::Permissions::from_mode(mode)).unwrap();
		let unreadable = fs::metadata(partial.join("HEAD")).is_err();
		let (first, blocked) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let kept: Vec<String> = intents_in(&dir)
			.into_iter()
			.map(|intent| intent.name)
			.collect();
		fs::set_permissions(&partial, fs::Permissions::from_mode(0o755)).unwrap();
		let (last, after) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let outcome =
			(first.is_ok() && last.is_ok(), kept, partial.exists(), dir.join(INTENT_FILE).exists());
		let _ = fs::remove_dir_all(&dir);
		(unreadable, outcome, blocked, after)
	}

	/// The start of the notice a holder gives for a registration it cannot
	/// read, and of the one for a registration it cannot remove.
	#[cfg(unix)]
	const CANNOT_READ: &str = "cannot read the worktree registration ";
	#[cfg(unix)]
	const CANNOT_REMOVE: &str = "cannot remove the incomplete worktree registration ";

	/// Reader probe control: the builder's case (no write permission on the
	/// registration's dir) through the same steps keeps the intent, and the
	/// next holder removes the registration.
	#[cfg(unix)]
	#[test]
	fn reader_probe_control_a_read_only_registration_keeps_its_intent() {
		let (unreadable, outcome, blocked, after) = reader_probe_mode("reader-mode-555", 0o555);
		assert!(!unreadable, "control: HEAD of a 0o555 registration could not be read");
		// This one is read, so the holder says it cannot REMOVE it, not that
		// it cannot read it: the two notices are told apart.
		assert!(
			blocked
				.iter()
				.any(|notice| notice.starts_with(CANNOT_REMOVE))
				&& !blocked.iter().any(|notice| notice.starts_with(CANNOT_READ)),
			"PROBE-MODE-555 the 0o555 holder's notices: {blocked:?}"
		);
		assert_eq!(
			outcome,
			(true, vec!["partial".to_owned()], false, false),
			"PROBE-MODE-555 {blocked:?} {after:?}"
		);
	}

	/// Reader probe: a registration whose dir has no search permission (its
	/// files cannot be read, so not removed either) keeps the dead writer's
	/// intent, and the next holder once the permission is back removes it.
	#[cfg(unix)]
	#[test]
	fn reader_probe_an_unsearchable_registration_keeps_its_dead_writers_intent() {
		let (unreadable, outcome, blocked, after) = reader_probe_mode("reader-mode-444", 0o444);
		assert!(unreadable, "control: HEAD of a 0o444 registration could be read (run as root?)");
		assert!(
			blocked.iter().any(|notice| notice.starts_with(CANNOT_READ)),
			"PROBE-MODE-444 the holder said nothing about the registration it could not read: \
			 {blocked:?}"
		);
		assert_eq!(
			outcome,
			(true, vec!["partial".to_owned()], false, false),
			"PROBE-MODE-444 {blocked:?} {after:?}"
		);
	}

	/// Reader probe: the same with no permission at all (0o000).
	#[cfg(unix)]
	#[test]
	fn reader_probe_a_registration_with_no_permission_keeps_its_dead_writers_intent() {
		let (unreadable, outcome, blocked, after) = reader_probe_mode("reader-mode-000", 0o000);
		assert!(unreadable, "control: HEAD of a 0o000 registration could be read (run as root?)");
		assert!(
			blocked.iter().any(|notice| notice.starts_with(CANNOT_READ)),
			"PROBE-MODE-000 the holder said nothing about the registration it could not read: \
			 {blocked:?}"
		);
		assert_eq!(
			outcome,
			(true, vec!["partial".to_owned()], false, false),
			"PROBE-MODE-000 {blocked:?} {after:?}"
		);
	}

	/// Reader probe: after a failed add, the holder does not tell a
	/// registration whose dead writer's intent it kept (its removal failed
	/// at the lock) as one that no intent names.
	#[test]
	fn reader_probe_a_failed_add_does_not_tell_a_kept_registration_as_unclaimed() {
		let dir = scratch("reader-kept-after-add");
		let partial = half_written(&dir, "partial");
		let (pid, start) = killed_process();
		intent_of(&dir, "partial", pid, start);
		let blocked = block_removal(&partial);
		let prefix = unclaimed_prefix(&partial);
		let (guard, at_lock) = noticed(Arc::default(), || lock_worktree_registrations(&dir));
		let mut guard = guard.unwrap();
		let ((), after) = noticed(Arc::default(), || guard.tell_after_failed_add());
		drop(guard);
		drop(blocked);
		let _ = fs::remove_dir_all(&dir);
		assert!(
			at_lock
				.iter()
				.any(|notice| notice.starts_with("cannot remove the incomplete worktree registration ")),
			"control: the removal at the lock did not fail: {at_lock:?}"
		);
		assert!(
			!after.iter().any(|notice| notice.starts_with(&prefix)),
			"PROBE-AFTERKEPT a failed add told the kept registration as one no intent names: \
			 {after:?}"
		);
	}
	/// Reader probe: while a dead writer's registration cannot be removed,
	/// its kept intent stays one record through many later holders, and a
	/// later holder that died while it wrote adds only its own intent, which
	/// the next holder clears with its registration; once the registration
	/// can be removed, the next holder removes it and the intent file goes.
	#[test]
	fn reader_probe_kept_intents_do_not_grow_with_later_holders() {
		let dir = scratch("reader-kept-growth");
		let partial = half_written(&dir, "partial");
		let (pid, start) = killed_process();
		intent_of(&dir, "partial", pid, start);
		let kept_record = fs::read_to_string(dir.join(INTENT_FILE)).unwrap();
		let blocked = block_removal(&partial);
		let names = |dir: &Path| -> Vec<String> {
			intents_in(dir)
				.into_iter()
				.map(|intent| intent.name)
				.collect()
		};
		let mut after_each = Vec::new();
		for i in 0..20 {
			let (held, _) = noticed(Arc::default(), || {
				let mut guard = lock_worktree_registrations(&dir)?;
				guard
					.intend(&format!("other{i}"), &dir.join(format!("other{i}")))
					.unwrap();
				Ok::<_, RegistrationLockError>(names(dir.as_path()).len())
			});
			after_each.push((held.unwrap(), names(dir.as_path()).len()));
		}
		// A later holder that died while it wrote its registration `died`
		// (removable): its intent first, the kept one after it.
		let died = half_written(&dir, "died");
		let (pid2, start2) = killed_process();
		fs::write(
			dir.join(INTENT_FILE),
			format!("died\n{pid2}\n{start2}\n{}\n{kept_record}", dir.join("died").display()),
		)
		.unwrap();
		let (next, _) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let after_died = (next.is_ok(), died.exists(), names(dir.as_path()));
		drop(blocked);
		let (last, _) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let at_end = (last.is_ok(), partial.exists(), dir.join(INTENT_FILE).exists());
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(after_each, vec![(2, 1); 20], "PROBE-GROWTH (while held, after) per holder");
		assert_eq!(
			after_died,
			(true, false, vec!["partial".to_owned()]),
			"PROBE-GROWTH after a holder that died"
		);
		assert_eq!(at_end, (true, false, false), "PROBE-GROWTH once removable");
	}

	/// What a reading of [`same_checkout`] says, for a row to compare.
	fn owned(read: &Owned) -> &'static str {
		match read {
			Owned::Ours => "ours",
			Owned::Other => "other",
			Owned::Unknown(_) => "unknown",
		}
	}

	/// One checkout the registration and the intent spell the same way is
	/// read as one, whether it is there or gone, and two checkouts are read
	/// as two. These readings are the ones `git worktree add` leaves on
	/// every platform, so each platform's test run reads them.
	#[test]
	fn same_checkout_reads_one_spelling_of_a_checkout_and_two_checkouts() {
		let dir = scratch("own-spellings");
		let (checkout, other) = (dir.join("m"), dir.join("other"));
		fs::create_dir_all(&checkout).unwrap();
		fs::create_dir_all(&other).unwrap();
		let there =
			(owned(&same_checkout(&checkout, &checkout)), owned(&same_checkout(&other, &checkout)));
		fs::remove_dir_all(&checkout).unwrap();
		fs::remove_dir_all(&other).unwrap();
		let gone =
			(owned(&same_checkout(&checkout, &checkout)), owned(&same_checkout(&other, &checkout)));
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(there, ("ours", "other"), "the checkout is there");
		assert_eq!(gone, ("ours", "other"), "the checkout is gone");
	}

	/// `git worktree add` records a checkout by its real path, so a start
	/// that named it through a symlink leaves two spellings of one checkout.
	/// They are one checkout to this reading, also once the checkout is
	/// gone, and a symlink to another directory is still another checkout.
	#[cfg(unix)]
	#[test]
	fn same_checkout_reads_the_real_path_git_records_and_the_path_omp_was_given_as_one() {
		let dir = scratch("own-symlink");
		let real = dir.join("real");
		let other = dir.join("other");
		fs::create_dir_all(&real).unwrap();
		fs::create_dir_all(&other).unwrap();
		std::os::unix::fs::symlink(&real, dir.join("link")).unwrap();
		std::os::unix::fs::symlink(&other, dir.join("elsewhere")).unwrap();
		let recorded = fs::canonicalize(&real).unwrap().join("m");
		let (named, away) = (dir.join("link").join("m"), dir.join("elsewhere").join("m"));
		// The control of the fixture: the two spellings differ.
		assert_ne!(recorded, named, "the fixture spells the checkout one way");
		fs::create_dir_all(&named).unwrap();
		fs::create_dir_all(&away).unwrap();
		let there =
			(owned(&same_checkout(&recorded, &named)), owned(&same_checkout(&recorded, &away)));
		fs::remove_dir_all(&recorded).unwrap();
		fs::remove_dir_all(&away).unwrap();
		let gone =
			(owned(&same_checkout(&recorded, &named)), owned(&same_checkout(&recorded, &away)));
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(there, ("ours", "other"), "the checkout is there");
		assert_eq!(gone, ("ours", "other"), "the checkout is gone");
	}

	/// Windows spells one directory with either separator, and resolved with
	/// a `\\?\` prefix: each spelling is the one checkout, there or gone.
	/// Windows reads `/` and `\` as one separator, so the two are one path to
	/// a comparison of paths and two to a comparison of what is written. An
	/// intent records the checkout resolved (`\\?\C:\...\m`), and git writes
	/// it as `C:/.../m`: their prefixes differ, so only resolving the part
	/// that is there reads them as one once the checkout is gone.
	#[cfg(windows)]
	#[test]
	fn same_checkout_reads_the_windows_spellings_of_one_checkout_as_one() {
		let dir = scratch("own-windows");
		let checkout = dir.join("m");
		fs::create_dir_all(&checkout).unwrap();
		let shown = checkout.display().to_string();
		let slashed = PathBuf::from(shown.replace('\\', "/"));
		let resolved = fs::canonicalize(&checkout).unwrap();
		// What git writes in `gitdir`: the real path, without the prefix,
		// with `/` between its parts.
		let as_git = PathBuf::from(
			git_spelling(&resolved)
				.display()
				.to_string()
				.replace('\\', "/"),
		);
		// The control of the fixture: each is written differently from the
		// spelling the intent would hold, and the intent's spelling and git's
		// differ in their first component, so no comparison of components
		// reads them as one.
		assert_ne!(
			slashed.as_os_str(),
			checkout.as_os_str(),
			"the fixture writes the checkout one way"
		);
		assert_ne!(
			resolved.as_os_str(),
			checkout.as_os_str(),
			"canonicalize writes the same spelling"
		);
		assert!(
			!as_git.components().eq(resolved.components()),
			"{as_git:?} and {resolved:?} compare as one path"
		);
		let other = dir.join("other");
		let there = (
			owned(&same_checkout(&slashed, &checkout)),
			owned(&same_checkout(&resolved, &checkout)),
			owned(&same_checkout(&as_git, &resolved)),
			owned(&same_checkout(&other, &checkout)),
		);
		fs::remove_dir_all(&checkout).unwrap();
		let gone = (
			owned(&same_checkout(&slashed, &checkout)),
			owned(&same_checkout(&as_git, &resolved)),
			owned(&same_checkout(&resolved, &as_git)),
			owned(&same_checkout(&other, &checkout)),
		);
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(
			there,
			("ours", "ours", "ours", "other"),
			"the checkout is there: {slashed:?}, {resolved:?}, {as_git:?}, {other:?} against \
			 {checkout:?}"
		);
		assert_eq!(
			gone,
			("ours", "ours", "ours", "other"),
			"the checkout is gone: {slashed:?}, {as_git:?} against {resolved:?} both ways, {other:?} \
			 against {checkout:?}"
		);
	}

	/// A part of a path that is there and cannot be read tells nothing: the
	/// reading is neither this checkout nor another.
	#[cfg(unix)]
	#[test]
	fn same_checkout_tells_neither_way_where_a_path_cannot_be_read() {
		use std::os::unix::fs::PermissionsExt as _;

		let dir = scratch("own-blocked");
		let shut = dir.join("shut");
		let checkout = shut.join("m");
		fs::create_dir_all(&checkout).unwrap();
		let mode = fs::metadata(&shut).unwrap().permissions().mode() & 0o777;
		fs::set_permissions(&shut, fs::Permissions::from_mode(0o000)).unwrap();
		// The control: with no permission left, the read this asks for fails.
		// Nothing blocks a process that runs as root, and the row says so
		// rather than reading a pass out of it.
		let blocked = fs::canonicalize(&checkout).is_err();
		let read = owned(&same_checkout(&checkout, &dir.join("m")));
		fs::set_permissions(&shut, fs::Permissions::from_mode(mode)).unwrap();
		let _ = fs::remove_dir_all(&dir);
		assert!(blocked, "the permission taken from {} blocks no read", shut.display());
		assert_eq!(read, "unknown");
	}

	/// The intent records the checkout as git will write it, so that one
	/// checkout a start named through a symlink reads as one checkout.
	#[cfg(unix)]
	#[test]
	fn an_intent_records_the_checkout_as_git_writes_it() {
		let dir = scratch("intent-real-path");
		let real = dir.join("real");
		fs::create_dir_all(&real).unwrap();
		std::os::unix::fs::symlink(&real, dir.join("link")).unwrap();
		let named = dir.join("link").join("m");
		// Read while the holder holds the lock: it takes its own intent away
		// again when it lets go.
		let (recorded, _) = noticed(Arc::default(), || {
			let mut guard = lock_worktree_registrations(&dir).unwrap();
			guard.intend("m", &named).unwrap();
			intents_in(&dir)
				.into_iter()
				.map(|intent| intent.checkout)
				.collect::<Vec<_>>()
		});
		let as_git_writes_it = fs::canonicalize(&real).unwrap().join("m");
		let _ = fs::remove_dir_all(&dir);
		assert!(OWN_START.is_some(), "this platform reads no start time, so no intent is written");
		assert_eq!(recorded, vec![as_git_writes_it]);
		// The control: what the start named is not what is recorded.
		assert_ne!(recorded, vec![named]);
	}

	/// A `gitdir` that names no checkout proves nothing: git writes
	/// `<checkout>/.git` there, so a path with no parent (`/`, `//`, `C:\`),
	/// or one whose last part is not `.git`, reads as neither this checkout
	/// nor another.
	#[test]
	fn owns_reads_a_gitdir_that_names_no_checkout_as_neither() {
		let dir = scratch("own-no-checkout");
		let admin = dir.join(".git").join("worktrees").join("m");
		let checkout = dir.join("iso").join("m");
		let other = dir.join("other").join("m");
		fs::create_dir_all(&admin).unwrap();
		fs::create_dir_all(&checkout).unwrap();
		fs::create_dir_all(&other).unwrap();
		let intent = Intent {
			name:     "m".to_owned(),
			pid:      std::process::id(),
			start:    0,
			checkout: checkout.clone(),
		};
		let read = |text: String| {
			fs::write(admin.join("gitdir"), format!("{text}\n")).unwrap();
			let reading = owned(&intent.owns(&admin));
			(text, reading)
		};
		// The controls: a `gitdir` that names this checkout, and one that
		// names another.
		let controls = [
			read(checkout.join(".git").display().to_string()),
			read(other.join(".git").display().to_string()),
		];
		let mut texts = vec![
			"/".to_owned(),
			"//".to_owned(),
			".git".to_owned(),
			"x".to_owned(),
			checkout.join("not-dot-git").display().to_string(),
			checkout.display().to_string(),
		];
		if cfg!(windows) {
			texts.extend([r"C:\".to_owned(), "C:/".to_owned()]);
		}
		let probes: Vec<_> = texts.into_iter().map(read).collect();
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(
			controls
				.iter()
				.map(|(_, reading)| *reading)
				.collect::<Vec<_>>(),
			["ours", "other"],
			"{controls:?}"
		);
		for (text, reading) in &probes {
			assert_eq!(*reading, "unknown", "gitdir {text:?} names no checkout: {probes:?}");
		}
	}

	/// What a holder leaves of a dead writer's registration `m` in a fresh
	/// common dir named for `label`, once `record` (given the writer's
	/// checkout and another checkout, whose `.git` names the registration)
	/// says what its `gitdir` holds: whether the registration and the intent
	/// are left, and the notices of the holder that looked.
	fn left_of_a_registration_whose_gitdir_holds(
		label: &str,
		record: impl FnOnce(&Path, &Path) -> String,
	) -> (bool, bool, Vec<String>) {
		let dir = scratch(label);
		let admin = half_written(&dir, "m");
		let own = dir.join("m");
		let other = dir.join("other");
		fs::create_dir_all(&other).unwrap();
		fs::write(other.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
		fs::write(admin.join("gitdir"), format!("{}\n", record(&own, &other))).unwrap();
		let (pid, start) = killed_process();
		intent_of(&dir, "m", pid, start);
		// The control: the dead writer's intent is there to be read.
		assert_eq!(intents_in(&dir).len(), 1, "the intent of the fixture");
		let ((), notices) =
			noticed(Arc::default(), || drop(lock_worktree_registrations(&dir).unwrap()));
		let left = (admin.is_dir(), dir.join(INTENT_FILE).is_file(), notices);
		let _ = fs::remove_dir_all(&dir);
		left
	}

	/// A `gitdir` that names another checkout leaves that checkout's
	/// registration alone, and the dead writer's intent, which named its
	/// name only, goes.
	#[test]
	fn a_registration_whose_gitdir_names_another_checkout_stays_and_its_intent_goes() {
		let (registration, intent, notices) =
			left_of_a_registration_whose_gitdir_holds("own-foreign", |_, other| {
				other.join(".git").display().to_string()
			});
		assert_eq!((registration, intent), (true, false), "{notices:?}");
	}

	/// A `gitdir` that names no checkout is no proof that the registration is
	/// the dead writer's: the registration and the intent stay, and the
	/// holder says that it cannot tell whose it is and what the `gitdir`
	/// holds.
	#[test]
	fn a_registration_whose_gitdir_names_no_checkout_stays_with_its_intent() {
		for (label, text) in [("own-root", "/"), ("own-root2", "//")] {
			let (registration, intent, notices) =
				left_of_a_registration_whose_gitdir_holds(label, |_, _| text.to_owned());
			assert_eq!((registration, intent), (true, true), "gitdir {text:?}: {notices:?}");
			assert!(
				notices.iter().any(|notice| {
					notice.starts_with("cannot tell which checkout the worktree registration ")
						&& notice.contains(&format!(
							"belongs to: its gitdir holds \"{text}\\n\", which names no checkout: "
						))
				}),
				"gitdir {text:?}: {notices:?}"
			);
		}
		let (registration, intent, notices) =
			left_of_a_registration_whose_gitdir_holds("own-leaf", |own, _| {
				own.join("not-dot-git").display().to_string()
			});
		assert_eq!((registration, intent), (true, true), "a gitdir not ending in .git: {notices:?}");
		assert!(
			notices
				.iter()
				.any(|notice| notice.contains("not-dot-git\\n\", which names no checkout: ")),
			"{notices:?}"
		);
	}

	/// An intent written before omp recorded a checkout as git does names it
	/// as the start was given it, through a symlink; git's `gitdir` names its
	/// real path. With the checkout gone, the symlink that joined the two
	/// spellings proves them one while it is there; once it is gone too,
	/// nothing does, so the registration and the intent stay, and the holder
	/// says it cannot tell whose the registration is (rather than that no
	/// dead writer's intent names it). `remove_alias`: the symlink is gone.
	#[cfg(unix)]
	fn left_of_an_older_intent_through_a_symlink(remove_alias: bool) -> (bool, bool, Vec<String>) {
		let dir = scratch(if remove_alias {
			"own-older-alias-gone"
		} else {
			"own-older-alias"
		});
		let real = dir.join("real");
		let alias = dir.join("alias");
		let recorded = real.join("checkout");
		let intended = alias.join("checkout");
		fs::create_dir_all(&recorded).unwrap();
		std::os::unix::fs::symlink(&real, &alias).unwrap();
		// The controls of the fixture: two spellings of one checkout.
		assert_ne!(recorded, intended);
		assert!(crate::same_file(&recorded, &intended).unwrap());
		let admin = half_written(&dir, "m");
		fs::write(admin.join("gitdir"), format!("{}\n", recorded.join(".git").display())).unwrap();
		let (pid, start) = killed_process();
		let intent = intent_record("m", pid, start, &intended);
		fs::write(dir.join(INTENT_FILE), &intent).unwrap();
		fs::remove_dir(&recorded).unwrap();
		if remove_alias {
			fs::remove_file(&alias).unwrap();
		}
		for spelling in [&recorded, &intended] {
			assert_eq!(fs::metadata(spelling).unwrap_err().kind(), io::ErrorKind::NotFound);
		}
		assert_eq!(fs::symlink_metadata(&alias).is_ok(), !remove_alias);
		let ((), notices) =
			noticed(Arc::default(), || drop(lock_worktree_registrations(&dir).unwrap()));
		let left = (
			admin.is_dir(),
			fs::read_to_string(dir.join(INTENT_FILE)).is_ok_and(|text| body_of(&text) == intent),
			notices,
		);
		let _ = fs::remove_dir_all(&dir);
		left
	}

	/// The control: the symlink is there, so it proves the two spellings
	/// one, and the registration is removed.
	#[cfg(unix)]
	#[test]
	fn an_older_intent_through_a_symlink_that_is_there_removes_its_registration() {
		let (registration, intent, notices) = left_of_an_older_intent_through_a_symlink(false);
		assert_eq!((registration, intent), (false, false), "{notices:?}");
		assert!(
			notices
				.iter()
				.any(|notice| notice.contains("removed the incomplete worktree registration")),
			"{notices:?}"
		);
	}

	#[cfg(unix)]
	#[test]
	fn an_older_intent_through_a_symlink_that_is_gone_keeps_its_registration_and_says_why() {
		let (registration, intent, notices) = left_of_an_older_intent_through_a_symlink(true);
		assert_eq!((registration, intent), (true, true), "{notices:?}");
		assert!(
			notices.iter().any(
				|notice| notice.starts_with("cannot tell which checkout the worktree registration ")
			),
			"{notices:?}"
		);
		assert!(
			!notices
				.iter()
				.any(|notice| notice.contains("no intent of an omp process that died names it")),
			"{notices:?}"
		);
	}

	/// The notice names the side that cannot be read: the checkout the
	/// registration records, or the one the dead writer was writing. Each
	/// sits in a directory without permissions; the other side is there.
	#[cfg(unix)]
	#[test]
	fn the_notice_names_the_side_whose_checkout_cannot_be_read() {
		use std::os::unix::fs::PermissionsExt as _;

		let side = |label: &str, blocked_recorded: bool| {
			let dir = scratch(label);
			let admin = half_written(&dir, "m");
			let shut = dir.join("shut");
			let there = dir.join("there");
			fs::create_dir_all(shut.join("inside")).unwrap();
			fs::create_dir_all(&there).unwrap();
			let (recorded, intended) = if blocked_recorded {
				(shut.join("inside"), dir.join("m"))
			} else {
				(there, shut.join("inside"))
			};
			fs::write(admin.join("gitdir"), format!("{}\n", recorded.join(".git").display())).unwrap();
			let (pid, start) = killed_process();
			fs::write(dir.join(INTENT_FILE), intent_record("m", pid, start, &intended)).unwrap();
			let mode = fs::metadata(&shut).unwrap().permissions().mode() & 0o777;
			fs::set_permissions(&shut, fs::Permissions::from_mode(0o000)).unwrap();
			// The control: nothing blocks a process that runs as root.
			let blocked = fs::canonicalize(shut.join("inside")).is_err();
			let ((), notices) =
				noticed(Arc::default(), || drop(lock_worktree_registrations(&dir).unwrap()));
			fs::set_permissions(&shut, fs::Permissions::from_mode(mode)).unwrap();
			let left = (admin.is_dir(), dir.join(INTENT_FILE).is_file());
			let _ = fs::remove_dir_all(&dir);
			assert!(blocked, "the permission taken from {} blocks no read", shut.display());
			(recorded, intended, left, notices)
		};
		let (recorded, intended, left, notices) = side("own-side-recorded", true);
		assert_eq!(left, (true, true), "{notices:?}");
		assert!(
			notices.iter().any(|notice| notice.contains(&format!(
				"belongs to: the checkout it records, {}, cannot be read (",
				recorded.display()
			)) && notice.contains(&format!(
				"), and the omp process that died was writing {}; it is left",
				intended.display()
			))),
			"the registration's side: {notices:?}"
		);
		let (recorded, intended, left, notices) = side("own-side-intended", false);
		assert_eq!(left, (true, true), "{notices:?}");
		assert!(
			notices.iter().any(|notice| notice.contains(&format!(
				"belongs to: it records the checkout {}, and the checkout the omp process that died \
				 was writing, {}, cannot be read (",
				recorded.display(),
				intended.display()
			))),
			"the dead writer's side: {notices:?}"
		);
	}

	/// The registration `m` of the repository whose git dir is `dir/.git`,
	/// the checkout `dir/iso/m` a writer meant it for, another checkout
	/// `dir/other/m`, and the intent of that writer: `start` is its start
	/// time (0: a writer that is dead).
	fn gitdir_fixture(label: &str, start: u64) -> (PathBuf, PathBuf, PathBuf, PathBuf, Intent) {
		let dir = scratch(label);
		let admin = dir.join(".git").join("worktrees").join("m");
		let checkout = dir.join("iso").join("m");
		let other = dir.join("other").join("m");
		fs::create_dir_all(&admin).unwrap();
		fs::create_dir_all(checkout.join("sub")).unwrap();
		fs::create_dir_all(&other).unwrap();
		let intent = Intent {
			name: "m".to_owned(),
			pid: std::process::id(),
			start,
			checkout: checkout.clone(),
		};
		(dir, admin, checkout, other, intent)
	}

	/// A `gitdir` answers whose registration it is only where its text is one
	/// git writes: the absolute path of `<checkout>/.git` and one newline.
	/// Any other text reads as neither this checkout nor another, so that the
	/// registration and the intent stay: white space at either end (a text
	/// of white space alone among them), a control character, a `.` or `..`
	/// part (also where a reading of the path drops a `.`: inside it, after
	/// `.git`, after the root), no newline at its end, a relative path where
	/// the repository does not set `extensions.relativeWorktrees`, the root
	/// of a file system as the checkout, and, on Windows, a path relative to
	/// a drive. The controls: a trailing separator and a repeated one are
	/// only spellings, and another checkout reads as another.
	#[test]
	fn owns_reads_only_a_gitdir_text_git_writes() {
		let (dir, admin, checkout, other, intent) = gitdir_fixture("own-default-deny", 0);
		let own = checkout.join(".git").display().to_string();
		let sep = std::path::MAIN_SEPARATOR;
		let read = |text: String| {
			fs::write(admin.join("gitdir"), &text).unwrap();
			let reading = owned(&intent.owns(&admin));
			(text, reading)
		};
		let controls = [
			(read(format!("{own}\n")), "ours"),
			(read(format!("{own}{sep}\n")), "ours"),
			(read(format!("{}{sep}{sep}.git\n", checkout.display())), "ours"),
			(read(format!("{}\n", other.join(".git").display())), "other"),
		];
		let parent = checkout.parent().unwrap().display().to_string();
		let mut texts = vec![
			own.clone(),
			format!("{}{sep}.{sep}.git\n", checkout.display()),
			format!("{own}{sep}.\n"),
			format!("{parent}{sep}.{sep}m{sep}.git\n"),
			"\n".to_owned(),
			" \t\n".to_owned(),
			" \n".to_owned(),
			format!(" {own}\n"),
			format!("{own} \n"),
			format!("{own}\t\n"),
			format!("\t{own}\n"),
			format!("{own}\r\n"),
			format!("{own}\n\n"),
			format!("{own}\x0c\n"),
			format!("{own}\u{a0}\n"),
			format!("{own}\0\n"),
			format!("\x1b{own}\n"),
			format!("{own}\x1b\n"),
			format!("m{sep}.git\n"),
			format!(".{sep}m{sep}.git\n"),
			format!("{}{sep}sub{sep}..{sep}.git\n", checkout.display()),
			format!("{sep}.git\n"),
			format!("{sep}{sep}.git\n"),
		];
		if cfg!(windows) {
			texts.extend(["C:m\\.git\n".to_owned(), "C:.git\n".to_owned(), "\\m\\.git\n".to_owned()]);
		}
		if cfg!(unix) {
			texts.push(format!("{sep}.{}{sep}.git\n", checkout.display()));
		}
		let probes: Vec<_> = texts.into_iter().map(read).collect();
		let _ = fs::remove_dir_all(&dir);
		for ((text, reading), expected) in &controls {
			assert_eq!(reading, expected, "control gitdir {text:?}: {controls:?}");
		}
		let wrong: Vec<_> = probes
			.iter()
			.filter(|(_, reading)| *reading != "unknown")
			.collect();
		assert!(wrong.is_empty(), "read as a checkout: {wrong:?}");
	}

	/// Nothing written in `gitdir` yet (the file empty, or not there) reads
	/// as the intent's registration only where its writer is dead: while it
	/// runs, it may be the one writing it. The control: the same registration
	/// of a dead writer reads as its own.
	#[test]
	fn owns_reads_a_gitdir_not_yet_written_as_ours_only_once_its_writer_is_dead() {
		let start = OWN_START.expect("this process's start");
		let read = |label: &str, start: u64| {
			let (dir, admin, _, _, intent) = gitdir_fixture(label, start);
			fs::write(admin.join("gitdir"), "").unwrap();
			let empty = owned(&intent.owns(&admin));
			fs::remove_file(admin.join("gitdir")).unwrap();
			let missing = owned(&intent.owns(&admin));
			let _ = fs::remove_dir_all(&dir);
			(empty, missing)
		};
		let dead = read("own-empty-dead", 0);
		let alive = read("own-empty-alive", start);
		assert_eq!(dead, ("ours", "ours"), "the control: a dead writer's registration");
		assert_eq!(alive, ("unknown", "unknown"), "a live writer's registration");
	}

	/// Git writes a registration's `gitdir` relative to the registration
	/// under `worktree.useRelativePaths` (Git 2.48 and later), which sets
	/// `extensions.relativeWorktrees` in the repository's config. Only there
	/// is a relative path read, from the registration's real path, not from
	/// this process's working directory; anywhere else it reads as neither
	/// checkout, and so does a config git cannot read as a yes or a no. Git
	/// writes no `.` part, and its `..` parts all come first: a text with a
	/// `.` part, or a `..` after a name, reads as neither checkout also where
	/// the extension is set.
	#[test]
	fn owns_reads_a_relative_gitdir_only_where_the_repository_sets_relative_worktrees() {
		let (dir, admin, _, _, intent) = gitdir_fixture("own-relative", 0);
		let config = dir.join(".git").join("config");
		let texts = [
			"../../../iso/m/.git\n",
			"../../../other/m/.git\n",
			"./../../../iso/m/.git\n",
			"../../../iso/x/../m/.git\n",
		];
		let read_with = |config_text: Option<&str>| {
			if let Some(config_text) = config_text {
				fs::write(&config, config_text).unwrap();
			}
			texts
				.iter()
				.map(|text| {
					fs::write(admin.join("gitdir"), text).unwrap();
					owned(&intent.owns(&admin))
				})
				.collect::<Vec<_>>()
		};
		let no_config = read_with(None);
		let set = read_with(Some("[extensions]\n\trelativeWorktrees = true\n"));
		let unset = read_with(Some("[core]\n\tbare = false\n"));
		let off = read_with(Some("[extensions]\n\trelativeWorktrees = false\n"));
		let unreadable = read_with(Some("[extensions]\n\trelativeWorktrees = maybe\n"));
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(set, ["ours", "other", "unknown", "unknown"], "the extension is set");
		for (label, readings) in [
			("no config", &no_config),
			("unset", &unset),
			("set to false", &off),
			("not a boolean", &unreadable),
		] {
			assert_eq!(readings, &["unknown"; 4], "the extension is {label}");
		}
	}

	/// A `gitdir` of white space alone is no record of whose registration
	/// this is: the holder leaves the registration and the intent, and tells
	/// what the `gitdir` holds, every character shown, why it proves nothing,
	/// what to look at and the command that removes the registration, in the
	/// shell it is for, and, as the registration is locked and its
	/// `commondir` empty, that no git command removes it.
	#[test]
	fn a_registration_whose_gitdir_holds_white_space_stays_and_the_notice_says_what_to_do() {
		let (registration, intent, notices) =
			left_of_a_registration_whose_gitdir_holds("own-blank", |_, _| " \t".to_owned());
		assert_eq!((registration, intent), (true, true), "{notices:?}");
		let told = notices.iter().find(|notice| {
			notice.starts_with("cannot tell which checkout the worktree registration ")
		});
		let Some(told) = told else {
			panic!("not told: {notices:?}")
		};
		assert!(
			told.contains(r#"belongs to: its gitdir holds " \t\n", which names no checkout: it begins or ends with white space"#),
			"{told}"
		);
		let removal = if cfg!(windows) {
			"in PowerShell with `Remove-Item -LiteralPath '"
		} else {
			"remove it with `rm -rf -- '"
		};
		assert!(told.contains(removal), "no command to remove it: {told}");
		assert!(told.contains("worktrees"), "{told}");
		assert!(told.contains("(no git command removes it: "), "{told}");
	}

	/// The control of the row above: a `gitdir` that names the dead writer's
	/// own checkout, as git writes it, removes the registration.
	#[test]
	fn a_registration_whose_gitdir_names_the_dead_writers_checkout_goes() {
		let (registration, intent, notices) =
			left_of_a_registration_whose_gitdir_holds("own-written", |own, _| {
				own.join(".git").display().to_string()
			});
		assert_eq!((registration, intent), (false, false), "{notices:?}");
	}

	/// The reading of a `gitdir` text, file system aside: each text git does
	/// not write is refused for its own reason, and the spellings of a path
	/// git writes give its checkout.
	#[test]
	fn checkout_in_gitdir_refuses_each_text_git_does_not_write_for_its_reason() {
		let dir = scratch("gitdir-reasons");
		let admin = dir.join(".git").join("worktrees").join("m");
		fs::create_dir_all(&admin).unwrap();
		let root = if cfg!(windows) { r"C:\" } else { "/" };
		let sep = std::path::MAIN_SEPARATOR;
		let mut refused = vec![
			(String::new(), "it holds no path"),
			("\n".to_owned(), "it holds no path"),
			(" \t\n".to_owned(), "white space"),
			(format!("{root}a{sep}.git\r\n"), "white space"),
			(format!("{root}a{sep}.g\x01it\n"), "control character"),
			(format!("\x1b{root}a{sep}.git\n"), "control character"),
			(format!("{root}a{sep}b{sep}..{sep}.git\n"), "`..`"),
			(format!("{root}a{sep}.{sep}.git\n"), "`.`"),
			(format!("{root}a{sep}.git{sep}.\n"), "`.`"),
			(format!("{root}a{sep}b{sep}.git"), "does not end in a newline"),
			(format!("{root}.git\n"), "root of a file system"),
			(format!("{root}a{sep}git\n"), "last part is not .git"),
			(format!("m{sep}.git\n"), "does not set extensions.relativeWorktrees"),
			(format!(".{sep}..{sep}m{sep}.git\n"), "a `.` part"),
			(format!("..{sep}x{sep}..{sep}m{sep}.git\n"), "a `..` part after a name"),
		];
		let mut read = vec![
			(format!("{root}a{sep}b{sep}.git\n"), PathBuf::from(format!("{root}a{sep}b"))),
			(format!("{root}a{sep}b{sep}.git{sep}\n"), PathBuf::from(format!("{root}a{sep}b"))),
			(format!("{root}a{sep}{sep}b{sep}.git\n"), PathBuf::from(format!("{root}a{sep}b"))),
		];
		if cfg!(windows) {
			refused.extend([
				(r"C:m\.git".to_owned(), "relative to a drive or a root"),
				(r"\m\.git".to_owned(), "relative to a drive or a root"),
				(r"\\server\share\.git".to_owned(), "root of a file system"),
				(r"\\?\C:\m\.\.git".to_owned(), "`.`"),
				(r"\\?\C:\m\..\.git".to_owned(), "`..`"),
			]);
			read.extend([
				(r"\\server\share\m\.git".to_owned() + "\n", PathBuf::from(r"\\server\share\m")),
				(
					r"\\?\UNC\server\share\m\.git".to_owned() + "\n",
					PathBuf::from(r"\\?\UNC\server\share\m"),
				),
				(r"\\?\C:\a\b\.git".to_owned() + "\n", PathBuf::from(r"\\?\C:\a\b")),
				("C:/a/b/.git\n".to_owned(), PathBuf::from(r"C:\a\b")),
			]);
		}
		let refusals: Vec<_> = refused
			.iter()
			.map(|(text, _)| (text, checkout_in_gitdir(text, &admin)))
			.collect();
		let readings: Vec<_> = read
			.iter()
			.map(|(text, _)| (text, checkout_in_gitdir(text, &admin)))
			.collect();
		let _ = fs::remove_dir_all(&dir);
		for ((_, expected), (text, reading)) in read.iter().zip(&readings) {
			assert_eq!(reading.as_ref(), Ok(expected), "gitdir {text:?}");
		}
		for ((_, why), (text, refusal)) in refused.iter().zip(&refusals) {
			assert!(
				refusal.as_ref().is_err_and(|reason| reason.contains(why)),
				"gitdir {text:?}: {refusal:?}, not refused for {why:?}"
			);
		}
	}

	/// Each character of a `gitdir` shows in a notice: white space other than
	/// a space and each control character escaped, and so are a quote and a
	/// backslash, so that the quoted text ends where the text does.
	#[test]
	fn escaped_shows_every_character_of_a_text() {
		assert_eq!(escaped(" \t\n"), r#"" \t\n""#);
		assert_eq!(escaped("a\0b\x1b\r\u{a0}"), r#""a\u{0}b\u{1b}\r\u{a0}""#);
		assert_eq!(escaped(r#"C:\m "x""#), r#""C:\\m \"x\"""#);
		assert_eq!(escaped("/ä/.git"), r#""/ä/.git""#);
	}

	/// The common dir `dir` with three dead writers' intents: `a`, whose
	/// registration names its own checkout (it goes), and `b` and `c`, whose
	/// registrations name none (they stay). Returns the text of the intents.
	fn three_dead_intents(dir: &Path) -> String {
		let (pid, start) = killed_process();
		let mut text = String::new();
		for name in ["a", "b", "c"] {
			let admin = half_written(dir, name);
			if name != "a" {
				fs::write(admin.join("gitdir"), "/\n").unwrap();
			}
			text.push_str(&intent_record(name, pid, start, &dir.join(name)));
		}
		fs::write(dir.join(INTENT_FILE), &text).unwrap();
		text
	}

	/// A write of the intents a holder keeps that fails part way leaves the
	/// file as it was, with every intent it held, and says so; the control,
	/// the same holder with nothing cut short, leaves the two it kept. The
	/// write is cut short after a few bytes, as a full disk cuts it.
	#[test]
	fn a_failed_write_of_the_intents_keeps_every_intent_and_says_so() {
		let run = |label: &str, fails: bool| {
			let dir = scratch(label);
			let before = three_dead_intents(&dir);
			let ((), notices) = noticed(Arc::default(), || {
				WRITES_FAIL_AFTER.with(|after| after.set(fails.then_some(5)));
				let guard = lock_worktree_registrations(&dir);
				WRITES_FAIL_AFTER.with(|after| after.set(None));
				drop(guard.unwrap());
			});
			let after = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
			let removed = !dir.join("worktrees").join("a").exists();
			let strays = fs::read_dir(&dir)
				.unwrap()
				.filter_map(Result::ok)
				.map(|entry| entry.file_name().to_string_lossy().into_owned())
				.filter(|name| name.starts_with(INTENT_FILE) && name != INTENT_FILE)
				.collect::<Vec<_>>();
			let _ = fs::remove_dir_all(&dir);
			(before, after, removed, strays, notices)
		};
		let (before, after, removed, strays, notices) = run("intents-write-fails", true);
		assert!(removed, "the registration a is proven its writer's: {notices:?}");
		assert_eq!(after, before, "the intents after a failed write: {notices:?}");
		assert!(strays.is_empty(), "left beside the intents: {strays:?}");
		assert!(
			notices
				.iter()
				.any(|notice| notice.starts_with("cannot write ")
					&& notice.contains("it is left as it was, with every intent it held")),
			"{notices:?}"
		);
		let (before, after, removed, strays, notices) = run("intents-write-whole", false);
		let kept: String = before.split_inclusive('\n').skip(4).collect();
		assert!(removed, "{notices:?}");
		assert_eq!(body_of(&after), kept, "the control: b and c stay, a goes: {notices:?}");
		assert!(strays.is_empty(), "left beside the intents: {strays:?}");
		assert!(
			!notices
				.iter()
				.any(|notice| notice.starts_with("cannot write ")),
			"{notices:?}"
		);
	}

	/// A holder's own intent that cannot be written fails the step that
	/// would register, and leaves the intents the file held whole.
	#[test]
	fn an_intent_that_cannot_be_written_fails_and_keeps_the_intents_there() {
		let dir = scratch("intend-write-fails");
		let before = three_dead_intents(&dir);
		let ((intended, held), notices) = noticed(Arc::default(), || {
			let mut guard = lock_worktree_registrations(&dir).unwrap();
			let held = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
			WRITES_FAIL_AFTER.with(|after| after.set(Some(3)));
			let intended = guard.intend("d", &dir.join("d"));
			WRITES_FAIL_AFTER.with(|after| after.set(None));
			let after = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
			drop(guard);
			(intended.map_err(|err| err.kind()), (held, after))
		});
		let after_drop = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
		let _ = fs::remove_dir_all(&dir);
		assert!(OWN_START.is_some(), "this platform reads no start time, so no intent is written");
		assert_eq!(intended, Err(io::ErrorKind::StorageFull), "{notices:?}");
		let (held, after) = held;
		// The control: the holder kept b and c, and that is what it held.
		assert_eq!(body_of(&held).lines().count(), 8, "{before:?} {held:?}");
		assert_eq!(after, held, "the intents after a failed write of its own");
		assert_eq!(after_drop, held, "the intents once the holder let go");
	}

	/// `intent.owns(admin)` read on another thread, or `"hung"` where it has
	/// not answered within 5 s (the row then gives what it waits on a writer).
	fn owns_within_a_bound(intent: &Intent, admin: &Path) -> &'static str {
		let (send, answer) = std::sync::mpsc::channel();
		let intent = Intent {
			name:     intent.name.clone(),
			pid:      intent.pid,
			start:    intent.start,
			checkout: intent.checkout.clone(),
		};
		let admin = admin.to_path_buf();
		thread::spawn(move || {
			let _ = send.send(owned(&intent.owns(&admin)));
		});
		answer
			.recv_timeout(Duration::from_secs(5))
			.unwrap_or("hung")
	}

	/// A `gitdir` answers whose registration it is only where it is the file
	/// git writes: a regular file. A symlink that leads nowhere is no file to
	/// an open, and so would read as nothing written yet, and so as the dead
	/// writer's; a symlink to a file that names the writer's checkout, a
	/// directory and a FIFO read as neither way too, the FIFO without waiting
	/// for a writer. The controls: no entry of that name, and a regular file
	/// that names the writer's checkout, read as the dead writer's.
	#[test]
	fn owns_reads_only_a_gitdir_that_is_the_file_git_writes() {
		let (dir, admin, checkout, _, intent) = gitdir_fixture("own-not-a-file", 0);
		let gitdir = admin.join("gitdir");
		let own = format!("{}\n", checkout.join(".git").display());
		let elsewhere = dir.join("elsewhere");
		fs::write(&elsewhere, &own).unwrap();
		let mut readings = Vec::new();
		readings.push(("no entry (control)", owns_within_a_bound(&intent, &admin), "ours"));
		fs::write(&gitdir, &own).unwrap();
		readings.push((
			"a file naming the writer's checkout (control)",
			owns_within_a_bound(&intent, &admin),
			"ours",
		));
		fs::remove_file(&gitdir).unwrap();
		fs::create_dir(&gitdir).unwrap();
		readings.push(("a directory", owns_within_a_bound(&intent, &admin), "unknown"));
		fs::remove_dir(&gitdir).unwrap();
		#[cfg(unix)]
		{
			use std::os::unix::ffi::OsStrExt as _;

			std::os::unix::fs::symlink(dir.join("nowhere"), &gitdir).unwrap();
			readings.push((
				"a symlink that leads nowhere",
				owns_within_a_bound(&intent, &admin),
				"unknown",
			));
			fs::remove_file(&gitdir).unwrap();
			std::os::unix::fs::symlink(&elsewhere, &gitdir).unwrap();
			readings.push((
				"a symlink to a file naming the writer's checkout",
				owns_within_a_bound(&intent, &admin),
				"unknown",
			));
			fs::remove_file(&gitdir).unwrap();
			let fifo = std::ffi::CString::new(gitdir.as_os_str().as_bytes()).unwrap();
			// SAFETY: a NUL-terminated path.
			assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0, "mkfifo");
			let reading = owns_within_a_bound(&intent, &admin);
			if reading == "hung" {
				// A writer lets the read that waits end.
				let _ = OpenOptions::new().write(true).open(&gitdir);
			}
			readings.push(("a FIFO", reading, "unknown"));
		}
		let _ = fs::remove_dir_all(&dir);
		let wrong: Vec<_> = readings
			.iter()
			.filter(|(_, reading, expected)| reading != expected)
			.collect();
		assert!(wrong.is_empty(), "read wrongly: {wrong:?} (all: {readings:?})");
	}

	/// A holder leaves a dead writer's registration whose `gitdir` is a
	/// symlink that leads nowhere, and its intent, and tells what the
	/// `gitdir` is: the symlink is no file git writes, and the file it once
	/// led to may name another checkout. The control: the same registration
	/// with no `gitdir` at all (git has not created it yet) is removed.
	#[cfg(unix)]
	#[test]
	fn a_registration_whose_gitdir_is_a_symlink_that_leads_nowhere_stays_with_its_intent() {
		let run = |label: &str, symlink: bool| {
			let dir = scratch(label);
			let admin = half_written(&dir, "m");
			let other = dir.join("other");
			fs::create_dir_all(&other).unwrap();
			fs::write(other.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
			fs::remove_file(admin.join("gitdir")).unwrap();
			if symlink {
				std::os::unix::fs::symlink(other.join("nowhere"), admin.join("gitdir")).unwrap();
			}
			let (pid, start) = killed_process();
			intent_of(&dir, "m", pid, start);
			assert_eq!(intents_in(&dir).len(), 1, "the intent of the fixture");
			let ((), notices) =
				noticed(Arc::default(), || drop(lock_worktree_registrations(&dir).unwrap()));
			let left = (admin.is_dir(), dir.join(INTENT_FILE).is_file());
			let _ = fs::remove_dir_all(&dir);
			(left, notices)
		};
		let (left, notices) = run("own-gitdir-absent", false);
		assert_eq!(left, (false, false), "the control: no gitdir yet: {notices:?}");
		let (left, notices) = run("own-gitdir-dangling", true);
		assert_eq!(left, (true, true), "a gitdir symlink that leads nowhere: {notices:?}");
		assert!(
			notices.iter().any(|notice| {
				notice.starts_with("cannot tell which checkout the worktree registration ")
					&& notice.contains("belongs to: its gitdir is a symlink to \"")
					&& notice.contains("nowhere\", where git writes a file")
			}),
			"{notices:?}"
		);
	}

	/// The config line git 2.48 writes under `worktree.useRelativePaths`.
	#[cfg(unix)]
	const RELATIVE_WORKTREES: &str = "[extensions]\n\trelativeWorktrees = true\n";

	/// In a repository that sets `extensions.relativeWorktrees`, a relative
	/// `gitdir` that passes through a symlink and then `..` names, as git
	/// reads it (`strbuf_realpath_forgiving` of `<registration>/<text>`),
	/// another checkout than its text alone names. Git never writes a `..`
	/// after a name, so it reads as neither checkout. The controls in the
	/// same run: the text git writes for the intent's checkout reads as its
	/// own, and the file system leads the probe text to the other checkout.
	#[cfg(unix)]
	#[test]
	fn owns_reads_a_relative_gitdir_that_climbs_after_a_symlink_as_neither() {
		let dir = scratch("own-relative-symlink");
		let common = dir.join(".git");
		let admin = common.join("worktrees").join("m");
		let checkout = dir.join("iso").join("m");
		let far = dir.join("far");
		let other = far.join("iso").join("m");
		fs::create_dir_all(&admin).unwrap();
		fs::create_dir_all(&checkout).unwrap();
		fs::create_dir_all(far.join("sub")).unwrap();
		fs::create_dir_all(&other).unwrap();
		std::os::unix::fs::symlink(far.join("sub"), dir.join("link")).unwrap();
		fs::write(common.join("config"), RELATIVE_WORKTREES).unwrap();
		let intent = Intent { name: "m".to_owned(), pid: std::process::id(), start: 0, checkout };
		let read = |text: &str| {
			fs::write(admin.join("gitdir"), text).unwrap();
			owned(&intent.owns(&admin))
		};
		let git_written = read("../../../iso/m/.git\n");
		let fs_reads = fs::canonicalize(admin.join("../../../link/../iso/m")).ok();
		let other_real = fs::canonicalize(&other).ok();
		let probe = read("../../../link/../iso/m/.git\n");
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(git_written, "ours", "control: the text git writes for this checkout");
		assert_eq!(fs_reads, other_real, "control: the file system leads the probe text elsewhere");
		assert_eq!(probe, "unknown", "a relative gitdir that climbs after a symlink");
	}

	/// A holder leaves a dead writer's registration whose relative `gitdir`
	/// leads, through a symlink and then `..`, to another checkout whose
	/// `.git` names the registration. The controls in the same run: the text
	/// git writes for the writer's own checkout removes it, and the file
	/// system leads the probe text to the other checkout.
	#[cfg(unix)]
	#[test]
	fn a_holder_keeps_a_registration_whose_relative_gitdir_climbs_after_a_name() {
		let diverges = std::cell::RefCell::new(None);
		let run = |label: &str, text: &'static str| {
			left_of_a_registration_whose_gitdir_holds(label, |own, _| {
				let dir = own.parent().unwrap().to_path_buf();
				let admin = dir.join("worktrees").join("m");
				fs::write(dir.join("config"), RELATIVE_WORKTREES).unwrap();
				let far = dir.join("far");
				let elsewhere = far.join("m");
				fs::create_dir_all(far.join("sub")).unwrap();
				fs::create_dir_all(&elsewhere).unwrap();
				fs::write(elsewhere.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
				std::os::unix::fs::symlink(far.join("sub"), dir.join("link")).unwrap();
				if text.contains("link") {
					let fs_reads = fs::canonicalize(admin.join("../../link/../m")).ok();
					*diverges.borrow_mut() = Some((fs_reads, fs::canonicalize(&elsewhere).ok()));
				}
				text.to_owned()
			})
		};
		let control = run("own-climb-control", "../../m/.git");
		let probe = run("own-climb-probe", "../../link/../m/.git");
		let (fs_reads, elsewhere) = diverges.borrow().clone().expect("the probe fixture ran");
		assert_eq!((control.0, control.1), (false, false), "control: {:?}", control.2);
		assert!(
			fs_reads.is_some() && fs_reads == elsewhere,
			"control: the file system leads elsewhere"
		);
		assert_eq!((probe.0, probe.1), (true, true), "{:?}", probe.2);
		assert!(
			probe
				.2
				.iter()
				.any(|notice| notice.contains("it holds a `..` part after a name")),
			"{:?}",
			probe.2
		);
	}

	/// The command a notice gives removes the registration it names and
	/// nothing beside it, with a quote in the path. The control in the same
	/// run: the command with the quote not escaped fails in `sh` and removes
	/// nothing, so the check can fail.
	#[cfg(unix)]
	#[test]
	fn the_removal_command_removes_only_the_registration_it_names() {
		let dir = scratch("removal-command");
		let target = dir.join("work'trees").join("m");
		let sibling = dir.join("work");
		fs::create_dir_all(target.join("inner")).unwrap();
		fs::create_dir_all(&sibling).unwrap();
		fs::write(sibling.join("keep"), "x").unwrap();
		let sh = |command: &str| {
			Command::new("sh")
				.arg("-c")
				.arg(command)
				.stderr(Stdio::null())
				.status()
				.unwrap()
				.success()
		};
		let naive_ok = sh(&format!("rm -rf -- '{}'", target.display()));
		let after_naive = target.exists();
		let command = removal_command(&target);
		let ok = sh(&command);
		let gone = !target.exists();
		let kept = sibling.join("keep").exists();
		let _ = fs::remove_dir_all(&dir);
		assert!(!naive_ok && after_naive, "control: an unescaped quote fails and removes nothing");
		assert!(ok && gone && kept, "{command}: ok={ok} gone={gone} kept={kept}");
	}

	/// On Windows the command a notice gives is for PowerShell, and removes
	/// the registration it names and nothing beside it, with quotes (also a
	/// typographic one), `%`, `$` and brackets in the path, none of which
	/// PowerShell's single-quoted string expands. The controls in the same
	/// run: `cmd`'s `rmdir /s /q`, which C16 gave, removes nothing in
	/// PowerShell, and neither does the command with a quote not doubled.
	#[cfg(windows)]
	#[test]
	fn the_powershell_removal_command_removes_only_the_registration_it_names() {
		let dir = scratch("removal-command-ps");
		let target = dir.join("work'trees \u{2019}%TEMP%$HOME[x]").join("m");
		let sibling = dir.join("work");
		fs::create_dir_all(target.join("inner")).unwrap();
		fs::create_dir_all(&sibling).unwrap();
		fs::write(sibling.join("keep"), "x").unwrap();
		let shown = git_spelling(&target).display().to_string();
		let ps = |command: &str| {
			Command::new("powershell")
				.args(["-NoProfile", "-NonInteractive", "-Command", command])
				.stdout(Stdio::null())
				.stderr(Stdio::null())
				.status()
				.unwrap()
				.success()
		};
		let _ = ps(&format!("rmdir /s /q \"{shown}\""));
		let after_cmd = target.exists();
		let _ = ps(&format!("Remove-Item -LiteralPath '{shown}' -Recurse -Force"));
		let after_naive = target.exists();
		let command = removal_command(&target);
		let ok = ps(&command);
		let gone = !target.exists();
		let kept = sibling.join("keep").exists();
		let _ = fs::remove_dir_all(&dir);
		assert!(after_cmd, "control: cmd's rmdir removes nothing in PowerShell");
		assert!(after_naive, "control: a quote not doubled removes nothing");
		assert!(ok && gone && kept, "{command}: ok={ok} gone={gone} kept={kept}");
	}

	/// The name the intents are staged under ([`write_intents`]).
	fn staging_name(dir: &Path) -> PathBuf {
		dir.join(format!("{INTENT_FILE}.next"))
	}

	/// A write of the intents never reaches the live file through a link at
	/// the name it stages them under: a hard link there to the live intents
	/// (and, on Unix, a symlink) is unlinked, not written through, so a write
	/// cut short leaves the live intents whole, as the notice says, by the
	/// cleanup and by `intend`. The control: a file a holder that died left
	/// at that name is unlinked, and the write goes through.
	#[test]
	fn a_write_of_the_intents_never_reaches_the_live_file_through_a_link() {
		let cleanup = |label: &str, plant: &dyn Fn(&Path), fails: bool| {
			let dir = scratch(label);
			let before = three_dead_intents(&dir);
			plant(&dir);
			let ((), notices) = noticed(Arc::default(), || {
				WRITES_FAIL_AFTER.with(|after| after.set(fails.then_some(5)));
				let guard = lock_worktree_registrations(&dir);
				WRITES_FAIL_AFTER.with(|after| after.set(None));
				drop(guard.unwrap());
			});
			let after = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
			let staged = fs::symlink_metadata(staging_name(&dir)).is_ok();
			let _ = fs::remove_dir_all(&dir);
			(before, after, staged, notices)
		};
		let told_kept = |notices: &[String]| {
			notices.iter().any(|notice| {
				notice.starts_with("cannot write ")
					&& notice.contains("it is left as it was, with every intent it held")
			})
		};
		let hard_link = |dir: &Path| fs::hard_link(dir.join(INTENT_FILE), staging_name(dir)).unwrap();
		let (before, after, staged, notices) = cleanup("intents-hard-link", &hard_link, true);
		assert_eq!(after, before, "a hard link at the staging name: {notices:?}");
		assert!(!staged && told_kept(&notices), "{notices:?}");
		#[cfg(unix)]
		{
			let symlink = |dir: &Path| {
				std::os::unix::fs::symlink(dir.join(INTENT_FILE), staging_name(dir)).unwrap();
			};
			let (before, after, staged, notices) = cleanup("intents-symlink", &symlink, true);
			assert_eq!(after, before, "a symlink at the staging name: {notices:?}");
			assert!(!staged && told_kept(&notices), "{notices:?}");
		}
		let stale = |dir: &Path| fs::write(staging_name(dir), "stale\n").unwrap();
		let (before, after, staged, notices) = cleanup("intents-stale", &stale, false);
		let kept: String = before.split_inclusive('\n').skip(4).collect();
		assert_eq!(
			body_of(&after),
			kept,
			"the control: a stale staged file goes, b and c stay: {notices:?}"
		);
		assert!(!staged, "the stale staged file is left: {notices:?}");
		assert!(!notices.iter().any(|notice| told_unwritten(notice)), "{notices:?}");
		// The holder's own intent, written over a hard link at the staging
		// name, cut short.
		let dir = scratch("intend-hard-link");
		three_dead_intents(&dir);
		let ((intended, held, after), notices) = noticed(Arc::default(), || {
			let mut guard = lock_worktree_registrations(&dir).unwrap();
			let held = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
			hard_link(&dir);
			WRITES_FAIL_AFTER.with(|after| after.set(Some(3)));
			let intended = guard.intend("d", &dir.join("d"));
			WRITES_FAIL_AFTER.with(|after| after.set(None));
			let after = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
			drop(guard);
			(intended.map_err(|err| err.kind()), held, after)
		});
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(intended, Err(io::ErrorKind::StorageFull), "{notices:?}");
		assert_eq!(
			body_of(&held).lines().count(),
			8,
			"the control: the holder kept b and c: {held:?}"
		);
		assert_eq!(after, held, "the intents after a failed write over a hard link");
	}

	/// Each write of the intents flushes its rename ([`flush_rename`]), so
	/// that a power loss is less likely to take the new record away; a flush
	/// that fails is told as what it is: the new record is in place (not "left
	/// as it was"), and a power loss may bring back the one it replaced, and
	/// `intend` fails, as its intent may not outlive a power loss. The
	/// control: the same holder whose flushes go through tells nothing.
	#[test]
	fn a_failed_flush_of_the_intents_directory_is_told_as_what_it_is() {
		let run = |label: &str, fails: bool| {
			let dir = scratch(label);
			let before = three_dead_intents(&dir);
			let ((intended, held, after), notices) = noticed(Arc::default(), || {
				RENAME_FLUSH_FAILS.with(|flush| flush.set(fails));
				let mut guard = lock_worktree_registrations(&dir).unwrap();
				let held = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
				let intended = guard.intend("d", &dir.join("d"));
				let after = fs::read_to_string(dir.join(INTENT_FILE)).unwrap_or_default();
				RENAME_FLUSH_FAILS.with(|flush| flush.set(false));
				drop(guard);
				(intended.map_err(|err| err.to_string()), held, after)
			});
			let _ = fs::remove_dir_all(&dir);
			let kept: String = before.split_inclusive('\n').skip(4).collect();
			(kept, intended, held, after, notices)
		};
		let (kept, intended, held, after, notices) = run("intents-flush-fails", true);
		assert_eq!(body_of(&held), kept, "the new record is in place: {notices:?}");
		assert!(
			notices.iter().any(|notice| {
				notice.starts_with("cannot flush to the disk the rename that put ")
					&& notice.contains("it holds the intents left, and a power loss may bring back")
			}),
			"{notices:?}"
		);
		assert!(
			!notices
				.iter()
				.any(|notice| notice.contains("left as it was")),
			"{notices:?}"
		);
		assert!(
			intended
				.as_ref()
				.is_err_and(|err| err.contains("its rename cannot be flushed to the disk")),
			"{intended:?}"
		);
		assert!(
			after.starts_with("d\n"),
			"the intent is in place, and told as not flushed: {after:?}"
		);
		let (kept, intended, held, after, notices) = run("intents-flush-goes", false);
		assert_eq!(body_of(&held), kept, "the control: {notices:?}");
		assert!(intended.is_ok() && after.starts_with("d\n"), "the control: {intended:?} {after:?}");
		assert!(!notices.iter().any(|notice| told_unwritten(notice)), "{notices:?}");
	}

	/// Whether `notice` tells of a write of the intents that failed, or of a
	/// flush of its rename that failed.
	fn told_unwritten(notice: &str) -> bool {
		notice.starts_with("cannot write ") || notice.starts_with("cannot flush ")
	}

	/// How a crash or a power loss left a write of the intents
	/// ([`after_a_replay`]).
	#[derive(Clone, Copy, Debug)]
	enum Replay {
		/// The rename reached the disk: the new record is in place.
		Renamed,
		/// The rename reached the disk, and the name of the copy came back
		/// too.
		Both,
		/// The rename was undone: the record before the write, and the copy
		/// whole beside it (20 of the 30 cuts of the cited test).
		Before,
		/// The rename was undone: no record, and the copy whole beside where
		/// it was (8 of the 30).
		NoRecord,
		/// The record before the write, and no copy: what no holder can put
		/// back.
		CopyLost,
	}

	/// A holder of the lock of a repository where a dead writer left its
	/// registration `m` half written, after a crash or a power loss left a
	/// write of the intents as `replay` says. The write is [`write_intents`]
	/// itself. Where `names_m`, it adds the dead writer's intent for `m` to
	/// the record before it, which holds the intent of a dead writer whose
	/// registration is gone; else it takes the intent for `m` away from that
	/// record. `plant` leaves at the staging name what the write staged there
	/// (the bytes, and the intents they hold). Returns whether `m`, the
	/// intents file and the staging name are left after the holder, and its
	/// notices.
	fn after_a_replay(
		label: &str,
		replay: Replay,
		names_m: bool,
		plant: impl FnOnce(&Path, Vec<u8>, &str),
	) -> (bool, bool, bool, Vec<String>) {
		let dir = scratch(label);
		let admin = half_written(&dir, "m");
		let (pid, start) = killed_process();
		let gone = intent_record("gone", pid, start, &dir.join("gone"));
		let with_m = format!("{}{gone}", intent_record("m", pid, start, &dir.join("m")));
		let (before, written) = if names_m {
			(gone, with_m)
		} else {
			(with_m, gone)
		};
		fs::write(dir.join(INTENT_FILE), &before).unwrap();
		assert!(write_intents(&dir, &written).is_ok(), "the write of the intents failed");
		let staged = fs::read(dir.join(INTENT_FILE)).unwrap();
		match replay {
			Replay::Renamed => {},
			Replay::Both => plant(&staging_name(&dir), staged, &written),
			Replay::Before => {
				fs::write(dir.join(INTENT_FILE), &before).unwrap();
				plant(&staging_name(&dir), staged, &written);
			},
			Replay::NoRecord => {
				fs::remove_file(dir.join(INTENT_FILE)).unwrap();
				plant(&staging_name(&dir), staged, &written);
			},
			Replay::CopyLost => fs::write(dir.join(INTENT_FILE), &before).unwrap(),
		}
		let (result, notices) =
			noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		assert!(result.is_ok(), "{result:?}");
		let left = (
			admin.is_dir(),
			dir.join(INTENT_FILE).exists(),
			fs::symlink_metadata(staging_name(&dir)).is_ok(),
			notices,
		);
		let _ = fs::remove_dir_all(&dir);
		left
	}

	/// The staged bytes as the write left them.
	fn as_staged(at: &Path, staged: Vec<u8>, _: &str) {
		fs::write(at, staged).unwrap();
	}

	/// Whether `notices` hold one that begins `start` and holds `text`.
	fn told(notices: &[String], start: &str, text: &str) -> bool {
		notices
			.iter()
			.any(|notice| notice.starts_with(start) && notice.contains(text))
	}

	/// A write of the intents whose rename a crash or a power loss undid, as
	/// the cited NTFS replay left it (the record before the write, or none,
	/// with the copy whole beside it), is put in place by the next holder,
	/// who says so; the dead writer's half-written registration it names is
	/// removed, and nothing is left. The controls, in the same run: a write
	/// that was renamed, and one whose copy's name came back beside it,
	/// remove the registration with no word of a restore; one whose copy was
	/// lost too leaves it, told as one that no intent names.
	#[test]
	fn a_write_of_the_intents_a_power_loss_undid_is_put_in_place_by_the_next_holder() {
		for (label, replay, was) in [
			("replay-before", Replay::Before, "held the record before it"),
			("replay-no-record", Replay::NoRecord, "was not there"),
		] {
			let (left, file, staged, notices) = after_a_replay(label, replay, true, as_staged);
			assert!(!left, "{replay:?}: the registration its intent names is left: {notices:?}");
			assert!(!file && !staged, "{replay:?}: file {file}, copy {staged}: {notices:?}");
			assert!(told(&notices, "restored ", was), "{replay:?}: {notices:?}");
			assert!(
				told(&notices, "removed the incomplete worktree registration ", ""),
				"{replay:?}: {notices:?}"
			);
		}
		for (label, replay) in [("replay-renamed", Replay::Renamed), ("replay-both", Replay::Both)] {
			let (left, file, staged, notices) = after_a_replay(label, replay, true, as_staged);
			assert!(!left && !file && !staged, "the control, {replay:?}: {notices:?}");
			assert!(!told(&notices, "restored ", ""), "the control, {replay:?}: {notices:?}");
		}
		let (left, _, _, notices) =
			after_a_replay("replay-copy-lost", Replay::CopyLost, true, as_staged);
		assert!(left, "the control, the copy lost too: {notices:?}");
		assert!(
			told(&notices, "", "left the incomplete worktree registration "),
			"the control, the copy lost too: {notices:?}"
		);
	}

	/// A copy at the staging name that is not whole is not put in place: cut
	/// short, a byte changed, zeros where a file system kept the length and
	/// not the data, or no line that checks it (as omp wrote it before). The
	/// next holder removes it, says so, and reads the record as the last
	/// whole write left it. The record names the dead writer's registration
	/// and the copy does not, so a copy put in place would leave it. The
	/// control, in the same run: the same copy whole is put in place, and the
	/// registration is left, told.
	#[test]
	fn a_staged_copy_that_is_not_whole_is_not_put_in_place() {
		/// What a cut makes of the staged bytes and the intents they hold.
		type Cut = fn(Vec<u8>, &str) -> Vec<u8>;
		let cuts: [(&str, Cut); 5] = [
			("short", |staged, _| staged[..staged.len() - 1].to_vec()),
			("half", |staged, _| staged[..staged.len() / 2].to_vec()),
			("changed", |mut staged, _| {
				staged[0] ^= 1;
				staged
			}),
			("zeros", |staged, _| vec![0; staged.len()]),
			("unchecked", |_, written| written.as_bytes().to_vec()),
		];
		for (label, cut) in cuts {
			let plant = |at: &Path, staged: Vec<u8>, written: &str| {
				fs::write(at, cut(staged, written)).unwrap();
			};
			let (left, _, staged, notices) =
				after_a_replay(&format!("replay-cut-{label}"), Replay::Before, false, plant);
			assert!(!left, "{label}: the copy was put in place: {notices:?}");
			assert!(!staged, "{label}: the copy is left: {notices:?}");
			assert!(
				told(&notices, "removed ", "it is not whole, so it is not used"),
				"{label}: {notices:?}"
			);
			assert!(!told(&notices, "restored ", ""), "{label}: {notices:?}");
		}
		let (left, _, staged, notices) =
			after_a_replay("replay-cut-control", Replay::Before, false, as_staged);
		assert!(left && !staged, "the control: the whole copy was not put in place: {notices:?}");
		assert!(told(&notices, "restored ", "held the record before it"), "the control: {notices:?}");
	}

	/// An entry at the staging name that no write of omp makes, a symlink or
	/// a hard link to a whole copy, is not read as a copy: the record is read
	/// as it is, the holder says so, and the file the link leads to is not
	/// changed. Once no intents are left, the link goes with the record
	/// ([`keep_only`]). The control is the one of
	/// [`a_staged_copy_that_is_not_whole_is_not_put_in_place`]: the same copy
	/// as a file of its own is put in place.
	#[cfg(unix)]
	#[test]
	fn a_link_at_the_staging_name_is_not_read_as_a_copy() {
		/// A link to the first path made at the second.
		type Link = fn(&Path, &Path);
		let links: [(&str, &str, Link); 2] = [
			("symlink", "it is a symlink to ", |to, at| std::os::unix::fs::symlink(to, at).unwrap()),
			("hard-link", "it is a file with another link to it", |to, at| {
				fs::hard_link(to, at).unwrap();
			}),
		];
		for (label, what, link) in links {
			let away = scratch(&format!("replay-link-{label}-away"));
			let to = away.join("copy");
			let copied = Arc::new(Mutex::new(Vec::new()));
			let plant = {
				let (to, copied) = (to.clone(), Arc::clone(&copied));
				move |at: &Path, staged: Vec<u8>, _: &str| {
					fs::write(&to, &staged).unwrap();
					link(&to, at);
					*copied.lock().unwrap() = staged;
				}
			};
			let (left, file, staged, notices) =
				after_a_replay(&format!("replay-link-{label}"), Replay::Before, false, plant);
			let after = fs::read(&to).unwrap_or_default();
			let _ = fs::remove_dir_all(&away);
			let copied = copied.lock().unwrap().clone();
			assert!(!left, "{label}: the linked copy was put in place: {notices:?}");
			assert!(told(&notices, "did not read ", what), "{label}: {notices:?}");
			assert!(!told(&notices, "restored ", ""), "{label}: {notices:?}");
			assert!(!file && !staged, "{label}: file {file}, staging name {staged}: {notices:?}");
			assert!(!copied.is_empty(), "{label}: nothing was planted");
			assert_eq!(after, copied, "{label}: the file the link leads to changed");
		}
	}

	/// Each write of the intents ends with a line that checks them
	/// ([`with_check`]), and a reader of the intents alone reads them as
	/// before: the line reads as an intent cut short, which ends them. The
	/// controls: the intents without the line, and with a byte changed, are
	/// not whole.
	#[test]
	fn a_write_of_the_intents_ends_with_a_line_that_checks_them() {
		let dir = scratch("intents-checked");
		let body = format!(
			"{}{}",
			intent_record("a", 1, 2, &dir.join("a")),
			intent_record("b", 3, 4, &dir.join("b"))
		);
		let wrote = write_intents(&dir, &body).is_ok();
		let written = fs::read(dir.join(INTENT_FILE)).unwrap_or_default();
		let _ = fs::remove_dir_all(&dir);
		assert!(wrote, "the write failed");
		let text = String::from_utf8_lossy(&written).into_owned();
		assert_eq!(record_body(&written), Some(body.as_bytes()), "{text:?}");
		let line = &text[body.len()..];
		assert!(line.starts_with(CHECK_LINE) && line.lines().count() == 1, "{text:?}");
		let names: Vec<String> = Intent::parse_all(&text)
			.into_iter()
			.map(|intent| intent.name)
			.collect();
		assert_eq!(names, ["a", "b"], "a reader of the intents alone: {text:?}");
		assert_eq!(record_body(body.as_bytes()), None, "the control: the intents alone");
		let mut changed = written;
		changed[body.len() - 2] ^= 1;
		assert_eq!(record_body(&changed), None, "the control: a byte changed");
	}

	/// Each write of the intents flushes its rename as its platform can
	/// ([`flush_rename`]): `FlushFileBuffers` of the renamed file on Windows,
	/// `F_FULLFSYNC` of the directory on Apple systems, `fsync` of the
	/// directory on other Unix systems. A row sees which call was made, not
	/// what the disk kept.
	#[test]
	fn each_platform_flushes_the_rename_of_the_intents_as_it_can() {
		let dir = scratch("intents-flush-call");
		RENAME_FLUSHES.with(|flushes| flushes.borrow_mut().clear());
		let wrote = write_intents(&dir, &intent_record("a", 1, 2, &dir.join("a"))).is_ok();
		let flushes = RENAME_FLUSHES.with(RefCell::take);
		let _ = fs::remove_dir_all(&dir);
		let platform = if cfg!(windows) {
			"FlushFileBuffers"
		} else if cfg!(target_vendor = "apple") {
			"F_FULLFSYNC"
		} else {
			"fsync"
		};
		assert!(wrote, "the write failed");
		assert_eq!(flushes, [platform]);
	}

	/// A whole copy that cannot be put in place (here a directory has the
	/// name of the intents file) leaves the holder claiming nothing: it says
	/// so, removes no registration, keeps the copy, and records no intent of
	/// its own, so its step writes no registration. The control, in the same
	/// run: once the directory is gone, the next holder puts the copy in
	/// place and removes the registration.
	#[test]
	fn a_whole_copy_that_cannot_be_put_in_place_claims_nothing() {
		let dir = scratch("replay-blocked");
		let admin = half_written(&dir, "m");
		let (pid, start) = killed_process();
		let wrote = write_intents(&dir, &intent_record("m", pid, start, &dir.join("m"))).is_ok();
		assert!(wrote, "the write of the intent failed");
		fs::rename(dir.join(INTENT_FILE), staging_name(&dir)).unwrap();
		fs::create_dir_all(dir.join(INTENT_FILE).join("in-the-way")).unwrap();
		let (intended, notices) = noticed(Arc::default(), || {
			let mut guard = lock_worktree_registrations(&dir).unwrap();
			guard
				.intend("d", &dir.join("d"))
				.map_err(|err| err.to_string())
		});
		let blocked = (admin.is_dir(), staging_name(&dir).is_file());
		fs::remove_dir_all(dir.join(INTENT_FILE)).unwrap();
		let (result, after) = noticed(Arc::default(), || lock_worktree_registrations(&dir).map(drop));
		let control = (result.is_ok(), admin.is_dir(), staging_name(&dir).exists());
		let _ = fs::remove_dir_all(&dir);
		assert!(told(&notices, "cannot restore ", "nothing is claimed or recorded"), "{notices:?}");
		assert_eq!(blocked, (true, true), "the registration and the copy: {notices:?}");
		assert!(
			intended
				.as_ref()
				.is_err_and(|err| err.contains("could not be read as its last write left it")),
			"{intended:?}"
		);
		assert_eq!(control, (true, false, false), "the control: {after:?}");
		assert!(told(&after, "restored ", "was not there"), "the control: {after:?}");
	}

	/// The intents `text` holds, as a write of them holds them, without the
	/// line that checks them ([`with_check`]); `text` itself where it has no
	/// such line.
	fn body_of(text: &str) -> String {
		record_body(text.as_bytes())
			.map_or_else(|| text.to_owned(), |body| String::from_utf8_lossy(body).into_owned())
	}

	/// `git` with `args` in `dir`, with no config of the user's or the
	/// system's: whether it exited 0.
	fn git_in(dir: &Path, args: &[&str]) -> bool {
		let mut cmd = Command::new("git");
		crate::git_process::clear_local_git_env(&mut cmd);
		cmd.arg("-C")
			.arg(dir)
			.args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
			.args(args)
			.env("GIT_CONFIG_NOSYSTEM", "1")
			.env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null())
			.status()
			.is_ok_and(|status| status.success())
	}

	/// A notice says no git command removes a half-written registration only
	/// where none does, and every notice gives the command that does, for the
	/// unclaimed one too. In a real repository, after the holder's look, each
	/// git command a person would try (`worktree list`, `unlock`, `prune`,
	/// `remove --force --force`) runs on the registration: where the notice
	/// says git cannot, the registration is still there after them; where it
	/// does not say so, it is the state where git does remove it (no
	/// `locked`, or a missing `commondir` and a gone checkout), so the
	/// instrument can see a removal.
	#[test]
	fn a_notice_says_no_git_command_removes_a_registration_only_where_none_does() {
		struct State {
			label:     &'static str,
			locked:    bool,
			commondir: Option<&'static str>,
			gitdir:    Option<&'static str>,
			checkout:  bool,
			intent:    bool,
			claims:    bool,
		}
		let states = [
			// A dead writer's: its gitdir names no checkout (Unknown).
			State {
				label:     "locked",
				locked:    true,
				commondir: Some(""),
				gitdir:    Some(" \t\n"),
				checkout:  true,
				intent:    true,
				claims:    true,
			},
			State {
				label:     "unlocked",
				locked:    false,
				commondir: Some(""),
				gitdir:    Some(" \t\n"),
				checkout:  true,
				intent:    true,
				claims:    false,
			},
			// No intent names them: told as unclaimed.
			State {
				label:     "unclaimed-empty-gitdir",
				locked:    true,
				commondir: Some(""),
				gitdir:    Some(""),
				checkout:  true,
				intent:    false,
				claims:    true,
			},
			State {
				label:     "unclaimed-no-commondir",
				locked:    true,
				commondir: None,
				gitdir:    None,
				checkout:  false,
				intent:    false,
				claims:    false,
			},
		];
		let mut seen = Vec::new();
		for state in &states {
			let dir = scratch(&format!("git-removes-{}", state.label));
			let repo = dir.join("repo");
			fs::create_dir_all(&repo).unwrap();
			assert!(git_in(&repo, &["init", "-q"]), "git init");
			assert!(git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]), "git commit");
			let common = repo.join(".git");
			let admin = common.join("worktrees").join("m");
			let checkout = dir.join("m");
			fs::create_dir_all(&admin).unwrap();
			if state.locked {
				fs::write(admin.join("locked"), "initializing\n").unwrap();
			}
			// The checkout as git writes and reads it: its real path, with `/`
			// on Windows (git strips a `/.git` suffix only).
			let written = git_spelling(&fs::canonicalize(&dir).unwrap())
				.join("m")
				.display()
				.to_string();
			let written = if cfg!(windows) {
				written.replace('\\', "/")
			} else {
				written
			};
			let gitdir = state
				.gitdir
				.map_or_else(|| format!("{written}/.git\n"), str::to_owned);
			fs::write(admin.join("gitdir"), gitdir).unwrap();
			if let Some(commondir) = state.commondir {
				fs::write(admin.join("commondir"), commondir).unwrap();
				fs::write(admin.join("HEAD"), "ref: refs/heads/main\n").unwrap();
			}
			if state.checkout {
				fs::create_dir_all(&checkout).unwrap();
				fs::write(checkout.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
			}
			if state.intent {
				let (pid, start) = killed_process();
				fs::write(common.join(INTENT_FILE), intent_record("m", pid, start, &checkout)).unwrap();
			}
			let ((), notices) =
				noticed(Arc::default(), || drop(lock_worktree_registrations(&common).unwrap()));
			let command = removal_command(&fs::canonicalize(&admin).unwrap());
			let told = notices
				.iter()
				.find(|notice| {
					notice.starts_with("cannot tell which checkout the worktree registration ")
						|| notice.starts_with("left the incomplete worktree registration ")
				})
				.cloned()
				.unwrap_or_default();
			let claims = told.contains("no git command removes");
			let gives_command = told.contains(&format!("with `{command}`"));
			let shown = written;
			git_in(&repo, &["worktree", "list"]);
			git_in(&repo, &["worktree", "unlock", &shown]);
			git_in(&repo, &["worktree", "prune", "--expire=now"]);
			git_in(&repo, &["worktree", "remove", "--force", "--force", &shown]);
			let git_removed = !admin.exists();
			let _ = fs::remove_dir_all(&dir);
			seen.push((state.label, !told.is_empty(), gives_command, claims, git_removed, told));
		}
		for ((label, told, gives_command, claims, git_removed, notice), state) in
			seen.iter().zip(&states)
		{
			assert!(*told && *gives_command, "{label}: no notice with the command: {notice:?}");
			assert_eq!(*claims, state.claims, "{label}: {notice:?}");
			assert_eq!(*claims, !*git_removed, "{label}: git removed it: {git_removed}: {notice:?}");
		}
	}
}
