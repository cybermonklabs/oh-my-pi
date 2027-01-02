//! Git's `worktree prune` (git 2.54 and later start one in the background
//! after a commit) removes at once a registration that has no `gitdir` yet
//! and no `locked` file. Adds of linked worktrees made while prunes of stock
//! git run beside them must all keep their registrations: at least 3000 adds,
//! and more until 200 prunes ran beside one, and not one may fail or lose its
//! registration. A stress row: how many prunes land where it matters is
//! chance. The unit row
//! `a_git_prune_where_the_add_made_its_registration_dir_takes_nothing` runs
//! one exactly there.
//!
//! Unix only: 3000 adds with a `git` process started beside each take longer
//! than the test time bound on a Windows runner.
#![cfg(unix)]

mod common;

use std::{
	fs,
	path::{Path, PathBuf},
	process::Command,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
	thread,
};

use omp_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};

/// The adds the row makes at least.
const ADDS: usize = 3000;
/// The prunes that must have run beside an add in progress before the row
/// judges its coverage: a count, not a time, so slow process starts only make
/// the row longer.
const OVERLAPS: usize = 200;
/// The prune runs after which the row stops adding, though fewer than
/// [`OVERLAPS`] prunes ran beside an add; it then cannot tell, and fails as
/// UNKNOWN. A count of prunes, not of adds: under load one prune can take
/// seconds while an add takes milliseconds, and that must make the row
/// longer, not blind.
const PRUNE_BUDGET: usize = 4 * OVERLAPS;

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

	let stop = Arc::new(AtomicBool::new(false));
	let adding = Arc::new(AtomicBool::new(false));
	let started = Arc::new(AtomicUsize::new(0));
	let runs = Arc::new(AtomicUsize::new(0));
	let prunes = Arc::new(AtomicUsize::new(0));
	let overlaps = Arc::new(AtomicUsize::new(0));
	let pruner = {
		let (stop, adding, started, runs, prunes, overlaps) = (
			Arc::clone(&stop),
			Arc::clone(&adding),
			Arc::clone(&started),
			Arc::clone(&runs),
			Arc::clone(&prunes),
			Arc::clone(&overlaps),
		);
		thread::spawn(move || {
			while !stop.load(Ordering::SeqCst) {
				let (before, during) = (started.load(Ordering::SeqCst), adding.load(Ordering::SeqCst));
				let pruned = Command::new("git")
					.arg("-C")
					.arg(&source)
					.args(["worktree", "prune"])
					.status();
				if pruned.is_ok_and(|status| status.success()) {
					prunes.fetch_add(1, Ordering::SeqCst);
					// An add ran at some point of this prune.
					if during
						|| adding.load(Ordering::SeqCst)
						|| started.load(Ordering::SeqCst) != before
					{
						overlaps.fetch_add(1, Ordering::SeqCst);
					}
				}
				runs.fetch_add(1, Ordering::SeqCst);
			}
		})
	};

	let mut lost = Vec::new();
	let mut made = 0;
	// Past the first adds, adds go on until enough prunes ran beside one,
	// however fast the adds are next to the prunes, or until the prune budget
	// is spent. A lost registration already fails the row.
	while made < ADDS
		|| (lost.is_empty()
			&& overlaps.load(Ordering::SeqCst) < OVERLAPS
			&& runs.load(Ordering::SeqCst) < PRUNE_BUDGET)
	{
		let i = made;
		made += 1;
		let tree = trees.join(format!("wt{i}"));
		started.fetch_add(1, Ordering::SeqCst);
		adding.store(true, Ordering::SeqCst);
		let added = repo.worktree_add(&tree, "HEAD", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Off,
			keep_changes: false,
			lock:         None,
		});
		adding.store(false, Ordering::SeqCst);
		match added {
			Ok(_) if live_registration(&tree).is_some() => {},
			Ok(_) => lost.push(format!("add {i}: its registration is gone after the add")),
			Err(err) => lost.push(format!("add {i}: {err}")),
		}
		// A prune may take the registration of a tree being removed; only the
		// adds are judged.
		let _ = repo.worktree_remove(&tree, true);
		let _ = fs::remove_dir_all(&tree);
	}
	stop.store(true, Ordering::SeqCst);
	pruner.join().unwrap();

	let (runs, prunes, overlaps) =
		(runs.load(Ordering::SeqCst), prunes.load(Ordering::SeqCst), overlaps.load(Ordering::SeqCst));
	eprintln!("{made} adds; {overlaps} of {prunes} prunes ({runs} runs) ran beside an add");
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
