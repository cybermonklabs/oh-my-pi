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
//! repository; the slow work around them (the checkout, copying uncommitted
//! changes) runs outside it.
//!
//! The lock holds across omp processes: its holder also holds the OS lock
//! (`flock`, `LockFileEx`) of [`LOCK_FILE`] in the common dir. Git commands
//! that are not omp's take neither, and can still meet a registration being
//! written.

use std::{
	collections::HashSet,
	fs::{File, OpenOptions},
	path::{Path, PathBuf},
	sync::{Condvar, LazyLock, Mutex, PoisonError},
};

/// The file in a repository's common dir whose OS lock an omp process holds
/// while it writes or deletes a registration of that repository. It is never
/// deleted: a process that opened it before a deletion would lock the deleted
/// file while the next one locks its successor.
const LOCK_FILE: &str = "omp-worktree-registrations.lock";

/// Common dirs whose registrations this process is writing or deleting now.
static HELD: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);
/// Signalled each time a common dir leaves [`HELD`].
static RELEASED: Condvar = Condvar::new();

/// Held while one worktree registration of a repository is written or
/// deleted; dropping it lets the next step of that repository run.
#[must_use = "the lock is released when the guard is dropped"]
pub struct RegistrationGuard {
	key:  PathBuf,
	/// The OS lock of [`LOCK_FILE`]; `None` where [`lock_file`] could not
	/// take it.
	file: Option<File>,
}

/// Wait until no other step of this process or of another omp process holds
/// the registration lock of the repository whose common dir is `common_dir`,
/// then hold it. Blocks the calling thread: call it from blocking code, as
/// the backends and pi-vcs run.
pub fn lock_worktree_registrations(common_dir: &Path) -> RegistrationGuard {
	let key = std::fs::canonicalize(common_dir).unwrap_or_else(|_| common_dir.to_path_buf());
	let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
	while held.contains(&key) {
		held = RELEASED.wait(held).unwrap_or_else(PoisonError::into_inner);
	}
	held.insert(key.clone());
	drop(held);
	// One thread of this process at a time waits for the file; the others
	// wait above.
	let file = lock_file(&key);
	RegistrationGuard { key, file }
}

/// Opens [`LOCK_FILE`] in `common_dir`, making it when it is missing, and
/// waits for its exclusive OS lock. `None` when the file cannot be opened or
/// locked (a common dir this process cannot write, a filesystem without
/// locks): the lock then holds within this process only. Opened for writing
/// too: an NFS client emulates `flock` with a whole-file `fcntl` lock, and an
/// exclusive one needs a writable descriptor.
fn lock_file(common_dir: &Path) -> Option<File> {
	let file = OpenOptions::new()
		.read(true)
		.write(true)
		.create(true)
		.truncate(false)
		.open(common_dir.join(LOCK_FILE))
		.ok()?;
	file.lock().ok()?;
	Some(file)
}

impl Drop for RegistrationGuard {
	fn drop(&mut self) {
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
			atomic::{AtomicUsize, Ordering},
		},
		thread,
		time::{Duration, Instant},
	};

	use super::*;

	/// Where [`another_process_waits_for_the_lock`] tells its child the
	/// common dir to lock.
	const CHILD_DIR: &str = "PI_ISO_TEST_REGISTRATION_CHILD_DIR";

	/// Steps of one repository never overlap; another repository's step does
	/// not wait for them.
	#[test]
	fn one_step_per_repository_at_a_time() {
		let dir = std::env::temp_dir().join(format!("pi-iso-registration-{}", std::process::id()));
		let (a, b) = (dir.join("a"), dir.join("b"));
		std::fs::create_dir_all(&a).unwrap();
		std::fs::create_dir_all(&b).unwrap();
		let inside = Arc::new(AtomicUsize::new(0));
		let most = Arc::new(AtomicUsize::new(0));
		let workers: Vec<_> = (0..8)
			.map(|_| {
				let (a, inside, most) = (a.clone(), Arc::clone(&inside), Arc::clone(&most));
				thread::spawn(move || {
					let _guard = lock_worktree_registrations(&a);
					let now = inside.fetch_add(1, Ordering::SeqCst) + 1;
					most.fetch_max(now, Ordering::SeqCst);
					thread::sleep(Duration::from_millis(5));
					inside.fetch_sub(1, Ordering::SeqCst);
				})
			})
			.collect();
		let held = lock_worktree_registrations(&a);
		// Another repository's lock is free while `a`'s is held.
		drop(lock_worktree_registrations(&b));
		drop(held);
		for worker in workers {
			worker.join().unwrap();
		}
		assert_eq!(most.load(Ordering::SeqCst), 1);
		let _ = std::fs::remove_dir_all(dir);
	}

	/// The lock holds across processes: a child process of this test binary
	/// ([`take_the_lock_in_a_child`]) gets it only after this process lets go
	/// of it.
	#[test]
	fn another_process_waits_for_the_lock() {
		let dir =
			std::env::temp_dir().join(format!("pi-iso-registration-processes-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let (asked, took) = (dir.join("asked"), dir.join("took"));
		let held = lock_worktree_registrations(&dir);
		let mut child = Command::new(std::env::current_exe().unwrap())
			.args([
				"--exact",
				"registration::tests::take_the_lock_in_a_child",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env(CHILD_DIR, &dir)
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.spawn()
			.unwrap();
		let started = Instant::now();
		while !asked.exists() && started.elapsed() < Duration::from_mins(1) {
			if child.try_wait().unwrap().is_some() {
				break;
			}
			thread::sleep(Duration::from_millis(10));
		}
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
		let _ = std::fs::remove_dir_all(dir);
	}

	/// Run by [`another_process_waits_for_the_lock`] in a child process.
	#[test]
	#[ignore = "run by another_process_waits_for_the_lock, in a child process"]
	fn take_the_lock_in_a_child() {
		let dir =
			std::env::var_os(CHILD_DIR).expect("run through another_process_waits_for_the_lock");
		let dir = Path::new(&dir);
		std::fs::write(dir.join("asked"), "").unwrap();
		let guard = lock_worktree_registrations(dir);
		std::fs::write(dir.join("took"), "").unwrap();
		drop(guard);
	}
}
