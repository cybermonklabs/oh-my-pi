//! Git's `worktree prune` (git 2.54 and later start one in the background
//! after a commit) removes at once a registration that has no `gitdir` yet
//! and no `locked` file. Adds of linked worktrees made while prunes of stock
//! git run beside them must all keep their registrations: at least 3000 adds,
//! then more until 200 prunes ran beside one or the prune runs allowed are
//! spent, and not one may fail or lose its registration. A stress row: how
//! many prunes land where it matters is chance. The unit row
//! `a_git_prune_where_the_add_made_its_registration_dir_takes_nothing` runs
//! one exactly there.
//!
//! Unix only: 3000 adds with a `git` process started beside each take longer
//! than the test time bound on a Windows runner.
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

/// The adds the row makes at least.
const ADDS: usize = 3000;
/// The prunes that must have run beside an add before the row judges its
/// coverage. A prune counts when its pruner found the process it launched
/// as `git` not yet exited between two looks that saw the same add in
/// progress: the span from just before one `worktree_add` call to just
/// after it returns. A count, not a time, so slow process starts only make
/// the row longer.
const OVERLAPS: usize = 200;
/// How long a pruner sleeps between two looks at the git it runs.
const POLL: Duration = Duration::from_millis(2);
/// The looks a pruner takes at one git at most. It stops at the first look
/// that sees the git beside an add or that finds it exited or cannot tell,
/// or when the row stops. Then it calls `wait` on the git to reap it: `wait`
/// blocks until the git exits (or fails), so a git that hangs costs no more
/// looks.
const LOOKS: usize = 1000;
/// The threads that run stock git's prune beside the adds, one prune at a
/// time each. Under load one prune can take seconds while an add takes
/// milliseconds (5 to 12 s on a host at load 150 to 175 with 16 CPUs);
/// prunes side by side reach [`OVERLAPS`] in a part of the time one thread
/// of prunes takes, within the one time bound of a test
/// (`.config/nextest.toml`). All but the first start no new prune once
/// [`OVERLAPS`] prunes ran beside an add, so where prunes are fast they run
/// side by side for a moment only, and one thread prunes beside the rest of
/// the adds.
const PRUNERS: usize = 16;
/// The prune runs the pruners may reserve after the row's snapshot of the
/// runs reserved so far, taken once the first [`ADDS`] adds are made, when
/// by then fewer than [`OVERLAPS`] prunes ran beside an add. A run counts
/// when a pruner reserves it, before its git starts. The pruners reserve no
/// run past it. Once every pruner has ended the overlaps are final; if then
/// no pruner panicked, no add failed or lost its registration, and fewer
/// than [`OVERLAPS`] prunes ran beside an add, the row cannot tell, and
/// fails as UNKNOWN. A prune that hangs keeps its pruner from ending, and
/// the test's time bound ends the row.
const EXTRA_RUNS: usize = 4 * OVERLAPS;
/// The adds that each run reserved after the snapshot allows. An add past
/// [`ADDS`] waits for such a run to allow it, so the adds stop when the
/// pruners stop reserving: the row makes at most
/// `ADDS + ADDS_PER_RUN * EXTRA_RUNS` adds, however the prunes go.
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

/// The prune runs the pruners started, the count past which they start none,
/// and the pruners that have ended.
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

	/// Pruner `index`: prunes one after another until told to stop or until
	/// the runs reach their limit; a pruner other than the first also stops
	/// once enough prunes ran beside an add.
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
			// could not tell: `wait` blocks until the git exits (or fails), and
			// the prune counts only when it returns a successful exit status.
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
	// Past the first adds, adds go on until enough prunes ran beside one:
	// each run the pruners reserve from here allows ADDS_PER_RUN adds, and
	// they reserve at most EXTRA_RUNS runs. A lost registration already
	// fails the row, so no add starts after one.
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
