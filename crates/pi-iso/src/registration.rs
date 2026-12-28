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
//! Each of those steps holds the lock of its repository; the slow work around
//! them (the checkout, copying uncommitted changes) runs outside it.
//!
//! The lock is held only in this process: other processes, and git commands
//! that are not omp's, can still meet a registration being written.

use std::{
	collections::HashSet,
	path::{Path, PathBuf},
	sync::{Condvar, LazyLock, Mutex, PoisonError},
};

/// Common dirs whose registrations are being written or deleted now.
static HELD: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);
/// Signalled each time a common dir leaves [`HELD`].
static RELEASED: Condvar = Condvar::new();

/// Held while one worktree registration of a repository is written or
/// deleted; dropping it lets the next step of that repository run.
#[must_use = "the lock is released when the guard is dropped"]
pub struct RegistrationGuard {
	key: PathBuf,
}

/// Wait until no other step of this process holds the registration lock of
/// the repository whose common dir is `common_dir`, then hold it. Blocks the
/// calling thread: call it from blocking code, as the backends and pi-vcs run.
pub fn lock_worktree_registrations(common_dir: &Path) -> RegistrationGuard {
	let key = std::fs::canonicalize(common_dir).unwrap_or_else(|_| common_dir.to_path_buf());
	let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
	while held.contains(&key) {
		held = RELEASED.wait(held).unwrap_or_else(PoisonError::into_inner);
	}
	held.insert(key.clone());
	RegistrationGuard { key }
}

impl Drop for RegistrationGuard {
	fn drop(&mut self) {
		let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
		held.remove(&self.key);
		drop(held);
		RELEASED.notify_all();
	}
}

#[cfg(test)]
mod tests {
	use std::{
		sync::{
			Arc,
			atomic::{AtomicUsize, Ordering},
		},
		thread,
		time::Duration,
	};

	use super::*;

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
}
