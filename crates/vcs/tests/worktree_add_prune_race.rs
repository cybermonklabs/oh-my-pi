//! Git's `worktree prune` (git 2.54 and later start one in the background
//! after a commit) removes at once a registration that has no `gitdir` yet
//! and no `locked` file. Adds of linked worktrees made while prunes run
//! beside them must all keep their registrations, and not one add may fail.
//! A stress row: how many prunes land where it matters is chance, so the row
//! counts the prunes that ran beside an add and fails as UNKNOWN when too
//! few did. The unit row
//! `a_git_prune_where_the_add_made_its_registration_dir_takes_nothing` runs
//! one exactly there.
//!
//! Unix only.
#![cfg(unix)]

mod common;

use std::{
	any::Any,
	fs, mem, panic,
	path::{Path, PathBuf},
	process::Command,
	sync::{
		Arc, Condvar, Mutex, MutexGuard, PoisonError,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
	thread::{self, JoinHandle},
	time::Duration,
};

use omp_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};

/// The adds the row makes first, whatever they find.
const ADDS: usize = 3000;
/// The prunes that must have run beside an add for the row to judge its
/// coverage. A prune counts when its pruner found the process it launched
/// as `git` not yet exited between two looks that saw the same add in
/// progress (the span from just before one `worktree_add` call to just after
/// it returns), and `wait` then returned a successful exit status for it. A
/// count, not a time, so slow process starts only make the row longer.
const OVERLAPS: usize = 200;
/// How long a pruner sleeps between two looks at the git it runs.
const POLL: Duration = Duration::from_millis(2);
/// The looks a pruner takes at one git at most. It stops looking at the
/// first look that sees the git beside an add or that finds it exited or
/// cannot tell, or once it sees the row stop. Then it calls `wait`, which
/// blocks while the git runs and returns its exit status or an error; a git
/// that hangs blocks its pruner there and costs no more looks.
const LOOKS: usize = 1000;
/// The threads that run `git worktree prune` (the first `git` on PATH)
/// beside the adds, one prune at a time each. Under load one prune can take
/// seconds (5 to 12 s on a host at load 150 to 175 with 16 CPUs) while an
/// add takes milliseconds; prunes side by side reach [`OVERLAPS`] in a part
/// of the time one thread of prunes takes. All but the first reserve no new
/// run once [`OVERLAPS`] prunes ran beside an add; a run one reserved before
/// still runs.
const PRUNERS: usize = 16;
/// The prune runs the pruners may reserve after the row's snapshot of the
/// runs reserved so far, which it takes once the first [`ADDS`] adds are
/// made. A run counts when a pruner reserves it, before its git starts.
const EXTRA_RUNS: usize = 4 * OVERLAPS;
/// The adds past the first [`ADDS`] that each run reserved after the
/// snapshot allows. An add past [`ADDS`] starts only while such runs allow
/// one, so the row makes at most `ADDS + ADDS_PER_RUN * EXTRA_RUNS` adds,
/// however the prunes go.
const ADDS_PER_RUN: usize = 20;

fn git(dir: &Path, args: &[&str]) {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.expect("run git");
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

/// The registration the linked worktree `tree`'s `.git` file names, when it
/// still holds its `gitdir`.
fn live_registration(tree: &Path) -> Option<PathBuf> {
	let pointer = fs::read_to_string(tree.join(".git")).ok()?;
	let admin = PathBuf::from(pointer.trim_end().strip_prefix("gitdir: ")?);
	admin.join("gitdir").is_file().then_some(admin)
}

/// The prune runs the pruners reserved, the count past which they reserve
/// none, and the pruners that have ended.
struct Runs {
	started: usize,
	limit:   usize,
	ended:   usize,
}

/// What the pruners and the adds share.
struct Shared {
	source:   PathBuf,
	stop:     AtomicBool,
	/// The adds started.
	adds:     AtomicUsize,
	/// True while an add runs.
	adding:   AtomicBool,
	prunes:   AtomicUsize,
	overlaps: AtomicUsize,
	runs:     Mutex<Runs>,
	changed:  Condvar,
}

impl Shared {
	fn runs(&self) -> MutexGuard<'_, Runs> {
		self.runs.lock().unwrap_or_else(PoisonError::into_inner)
	}

	/// Pruner `index`: reserves and runs one prune after another until it sees
	/// the row stop or the runs reach their limit; a pruner other than the
	/// first also reserves no new run once enough prunes ran beside an add.
	fn prune(&self, index: usize) {
		// However this pruner ends, a panic too, the adds' wait sees it.
		let _ended = Ended(self);
		loop {
			{
				let mut runs = self.runs();
				if self.stop.load(Ordering::SeqCst)
					|| runs.started >= runs.limit
					|| (index > 0 && self.overlaps.load(Ordering::SeqCst) >= OVERLAPS)
				{
					return;
				}
				runs.started += 1;
				self.changed.notify_all();
			}
			let Ok(mut child) = Command::new("git")
				.arg("-C")
				.arg(&self.source)
				.args(["worktree", "prune"])
				.spawn()
			else {
				continue;
			};
			// `spawn` returns once the launched program runs: stock git when
			// the first `git` on PATH is git, a wrapper when it is one. A look
			// that finds that process not yet exited, between two looks that
			// saw the same add in progress, saw it beside that add.
			let mut beside = false;
			for look in 0..LOOKS {
				if look > 0 {
					thread::sleep(POLL);
				}
				if self.stop.load(Ordering::SeqCst) {
					break;
				}
				let before = self.add_in_progress();
				if !matches!(child.try_wait(), Ok(None)) {
					break;
				}
				if before.is_some() && self.add_in_progress() == before {
					beside = true;
					break;
				}
			}
			// Calls `wait` to reap the git, also after a look found it exited or
			// could not tell. `wait` blocks while the git runs and returns its
			// exit status (the one a look already got, if one did) or an error;
			// the prune counts only on a successful exit status.
			if child.wait().is_ok_and(|status| status.success()) {
				self.prunes.fetch_add(1, Ordering::SeqCst);
				if beside {
					// Under the lock, so a wait of the adds sees it.
					let _runs = self.runs();
					self.overlaps.fetch_add(1, Ordering::SeqCst);
					self.changed.notify_all();
				}
			}
		}
	}

	/// The number of the add in progress now, if one is. An add counts itself
	/// in `adds` before it sets `adding` and clears `adding` before the next
	/// add counts itself, so `adding` read between two equal counts belongs
	/// to that add.
	fn add_in_progress(&self) -> Option<usize> {
		let count = self.adds.load(Ordering::SeqCst);
		let adding = self.adding.load(Ordering::SeqCst);
		(adding && self.adds.load(Ordering::SeqCst) == count).then_some(count)
	}
}

/// Counts a pruner as ended when it is dropped, on a panic too.
struct Ended<'a>(&'a Shared);

impl Drop for Ended<'_> {
	fn drop(&mut self) {
		let mut runs = self.0.runs();
		runs.ended += 1;
		self.0.changed.notify_all();
	}
}

/// The pruner threads. Dropping them, on a panic too, stops them and waits
/// for each.
struct Pruners {
	shared:  Arc<Shared>,
	threads: Vec<JoinHandle<()>>,
}

impl Pruners {
	/// Starts the pruners. The guard exists before the first thread, so a
	/// thread that cannot start stops and joins those that did.
	fn start(shared: &Arc<Shared>) -> Self {
		let mut pruners = Self { shared: Arc::clone(shared), threads: Vec::with_capacity(PRUNERS) };
		for index in 0..PRUNERS {
			let shared = Arc::clone(shared);
			pruners
				.threads
				.push(thread::spawn(move || shared.prune(index)));
		}
		pruners
	}

	/// Stops the pruners and joins every one; the first pruner panic is
	/// raised again once all are joined.
	fn finish(&mut self) {
		if let Some(panic) = self.stop_and_join() {
			panic::resume_unwind(panic);
		}
	}

	fn stop_and_join(&mut self) -> Option<Box<dyn Any + Send>> {
		self.shared.stop.store(true, Ordering::SeqCst);
		let mut first = None;
		for thread in mem::take(&mut self.threads) {
			if let Err(panic) = thread.join() {
				first.get_or_insert(panic);
			}
		}
		first
	}
}

impl Drop for Pruners {
	fn drop(&mut self) {
		let _ = self.stop_and_join();
	}
}

/// Adds linked worktree `i` below `trees` and removes it again; says how the
/// add failed or lost its registration.
fn add(repo: &GitRepo, trees: &Path, i: usize, shared: &Shared) -> Option<String> {
	let tree = trees.join(format!("wt{i}"));
	shared.adds.fetch_add(1, Ordering::SeqCst);
	shared.adding.store(true, Ordering::SeqCst);
	let added = repo.worktree_add(&tree, "HEAD", WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Off,
		keep_changes: false,
		lock:         None,
	});
	shared.adding.store(false, Ordering::SeqCst);
	let loss = match added {
		Ok(_) if live_registration(&tree).is_some() => None,
		Ok(_) => Some(format!("add {i}: its registration is gone after the add")),
		Err(err) => Some(format!("add {i}: {err}")),
	};
	// A prune may take the registration of a tree being removed; only the
	// adds are judged.
	let _ = repo.worktree_remove(&tree, true);
	let _ = fs::remove_dir_all(&tree);
	loss
}

#[test]
fn adds_keep_their_registrations_while_git_prunes_run() {
	let temp = tempfile::tempdir().unwrap();
	let source = temp.path().join("repo");
	fs::create_dir(&source).unwrap();
	git(&source, &["init", "-q", "-b", "main"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("core.hooksPath", ".git/hooks"),
		("core.autocrlf", "false"),
		("maintenance.auto", "false"),
		("gc.auto", "0"),
	] {
		git(&source, &["config", key, value]);
	}
	fs::write(source.join("a"), "one\n").unwrap();
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "base"]);
	let repo = GitRepo::require(&source).unwrap();
	let trees = temp.path().join("trees");
	fs::create_dir(&trees).unwrap();

	let shared = Arc::new(Shared {
		source,
		stop: AtomicBool::new(false),
		adds: AtomicUsize::new(0),
		adding: AtomicBool::new(false),
		prunes: AtomicUsize::new(0),
		overlaps: AtomicUsize::new(0),
		runs: Mutex::new(Runs { started: 0, limit: usize::MAX, ended: 0 }),
		changed: Condvar::new(),
	});
	let mut pruners = Pruners::start(&shared);

	let mut lost = Vec::new();
	let mut made = 0;
	while made < ADDS {
		lost.extend(add(&repo, &trees, made, &shared));
		made += 1;
	}
	// The first ADDS adds run whatever they find. Past them, adds are let in
	// only while no add failed or lost its registration and fewer than
	// OVERLAPS prunes ran beside an add: each run the pruners reserve from
	// here lets in ADDS_PER_RUN adds, and they reserve at most EXTRA_RUNS
	// runs. The extra adds also end once every pruner has ended. Coverage is
	// checked when an add is let in, so an add let in just before the
	// OVERLAPS-th prune counts still runs.
	let first = {
		let mut runs = shared.runs();
		runs.limit = runs.started + EXTRA_RUNS;
		runs.started
	};
	let mut extra = 0;
	while lost.is_empty() && shared.overlaps.load(Ordering::SeqCst) < OVERLAPS {
		let runs = shared
			.changed
			.wait_while(shared.runs(), |runs| {
				runs.ended < PRUNERS
					&& shared.overlaps.load(Ordering::SeqCst) < OVERLAPS
					&& (runs.started - first) * ADDS_PER_RUN <= extra
			})
			.unwrap_or_else(PoisonError::into_inner);
		// Enough prunes ran beside an add; or every pruner ended (the extra
		// runs are spent, or a pruner panicked), so the overlaps are final.
		if runs.ended == PRUNERS || shared.overlaps.load(Ordering::SeqCst) >= OVERLAPS {
			break;
		}
		drop(runs);
		lost.extend(add(&repo, &trees, made, &shared));
		made += 1;
		extra += 1;
	}
	// Stops and joins every pruner; the first pruner panic is raised again
	// here, before the counts print and the asserts run. A git that hangs
	// blocks its pruner in `wait` and so this join; the test's time bound
	// (`.config/nextest.toml`) then ends the row.
	pruners.finish();

	let runs = shared.runs().started;
	let (prunes, overlaps) =
		(shared.prunes.load(Ordering::SeqCst), shared.overlaps.load(Ordering::SeqCst));
	eprintln!(
		"{made} adds; {overlaps} of {prunes} prunes ({runs} runs, {extra} adds past {ADDS}) ran \
		 beside an add"
	);
	// A lost registration fails the row whatever the coverage.
	assert!(
		lost.is_empty(),
		"{} of {made} adds failed or lost their registration ({overlaps} of {prunes} prunes ran \
		 beside an add), first: {:?}",
		lost.len(),
		&lost[..lost.len().min(5)]
	);
	assert!(
		overlaps >= OVERLAPS,
		"UNKNOWN: only {overlaps} of {prunes} prunes ({runs} runs) ran beside one of the {made} \
		 adds; the row cannot tell"
	);
}
