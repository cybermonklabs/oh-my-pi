//! A linked worktree pi-vcs creates can be locked as
//! `git worktree add --lock --reason <reason>` locks one, on the clone path and
//! the ordinary-checkout path alike.

use std::{
	fs,
	path::{Path, PathBuf},
	process::Command,
};

use pi_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};
use tempfile::TempDir;

fn git(dir: &Path, args: &[&str]) -> String {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.unwrap();
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	String::from_utf8(output.stdout)
		.unwrap()
		.trim_end()
		.to_owned()
}

fn fixture() -> (TempDir, PathBuf, GitRepo) {
	let temp = tempfile::tempdir().unwrap();
	let source = temp.path().join("source");
	fs::create_dir(&source).unwrap();
	git(&source, &["init", "-q", "-b", "main"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgsign", "false"),
		("core.excludesFile", ".git/no-global-excludes"),
		("core.hooksPath", ".git/hooks"),
		// `git commit` starts a detached auto maintenance whose worktree-prune
		// task removes a `worktrees/<id>` directory that has neither `locked` nor
		// `gitdir`, as a worktree add (git's or ours) has for a moment between
		// its `mkdir` and its lock.
		("maintenance.auto", "false"),
	] {
		git(&source, &["config", key, value]);
	}
	fs::write(source.join("a.txt"), "tracked\n").unwrap();
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "base"]);
	let repo = GitRepo::require(&source).unwrap();
	(temp, source, repo)
}

/// The administrative directory a linked worktree's `.git` file names.
fn admin(worktree: &Path) -> PathBuf {
	let pointer = fs::read_to_string(worktree.join(".git")).unwrap();
	PathBuf::from(pointer.strip_prefix("gitdir: ").unwrap().trim_end())
}

fn options(clone: WorktreeClone, lock: Option<&str>) -> WorktreeAddOptions {
	WorktreeAddOptions { detach: true, clone, keep_changes: false, lock: lock.map(str::to_owned) }
}

/// Whether a clone backend works on the filesystem holding `root`.
fn clone_works_on(root: &Path) -> bool {
	let source = root.join("clone-probe-source");
	let target = root.join("clone-probe-target");
	fs::create_dir_all(&source).unwrap();
	fs::write(source.join("file"), "probe\n").unwrap();
	let works = pi_iso::clone_candidates(None).into_iter().any(|kind| {
		let _ = fs::remove_dir_all(&target);
		pi_iso::backend(kind)
			.clone_tree(&source, &target, &pi_iso::CloneExclusions::default())
			.is_ok()
	});
	fs::remove_dir_all(source).unwrap();
	let _ = fs::remove_dir_all(target);
	works
}

/// Adds `target` with `clone` and `lock`. The clone case must have run on the
/// clone path; where no clone backend works it is skipped, and says so, since
/// the ordinary checkout would pass it without testing the clone path.
/// `None` when skipped.
fn add(
	temp: &Path,
	repo: &GitRepo,
	target: &Path,
	clone: WorktreeClone,
	lock: Option<&str>,
) -> Option<()> {
	if clone != WorktreeClone::Off && !clone_works_on(temp) {
		eprintln!("SKIP: no working clone backend on this filesystem ({clone:?} case)");
		return None;
	}
	let result = repo
		.worktree_add(target, "HEAD", options(clone, lock))
		.unwrap();
	assert_eq!(
		result.cloned_with.is_some(),
		clone != WorktreeClone::Off,
		"{clone:?}: cloned_with {:?}, clone error {:?}",
		result.cloned_with,
		result.clone_error
	);
	Some(())
}

/// The `locked` file holds exactly the bytes git writes for the same reason
/// (an empty reason, and one that already ends in a newline, included), and
/// `git worktree list` reports it as it reports git's own.
#[test]
fn worktree_add_writes_the_lock_git_writes() {
	for clone in [WorktreeClone::Off, WorktreeClone::Auto] {
		for reason in ["agent session: locked on add (prune guard)", "", "in use\n"] {
			let (temp, source, repo) = fixture();
			let by_git = temp.path().join("by-git");
			git(&source, &[
				"worktree",
				"add",
				"-q",
				"--detach",
				"--lock",
				"--reason",
				reason,
				by_git.to_str().unwrap(),
				"HEAD",
			]);
			let target = temp.path().join("target");
			if add(temp.path(), &repo, &target, clone, Some(reason)).is_none() {
				continue;
			}
			assert_eq!(
				fs::read(admin(&target).join("locked")).unwrap(),
				fs::read(admin(&by_git).join("locked")).unwrap(),
				"{clone:?} {reason:?}"
			);
			let listed = git(&source, &["worktree", "list", "--porcelain"]);
			// The block whose listed path leads to `worktree`. git lists each
			// registration as its `gitdir` file spells it: git's own add writes
			// its real path (symlinks resolved; on Windows the long name of a
			// temporary directory spelled `RUNNER~1`), pi-vcs the caller's
			// spelling, and on Windows both with forward slashes. So the paths are
			// compared as locations, not as text.
			let lock_line = |worktree: &Path| {
				let canonical = fs::canonicalize(worktree).unwrap();
				listed
					.split("\n\n")
					.find(|block| {
						block
							.lines()
							.next()
							.and_then(|line| line.strip_prefix("worktree "))
							.and_then(|path| fs::canonicalize(path).ok())
							.is_some_and(|path| path == canonical)
					})
					.unwrap_or_else(|| panic!("{} is not listed:\n{listed}", worktree.display()))
					.lines()
					.find(|line| line.starts_with("locked"))
					.map(str::to_owned)
			};
			let ours = lock_line(&target);
			assert!(ours.is_some(), "{clone:?} {reason:?}: listed unlocked:\n{listed}");
			assert_eq!(ours, lock_line(&by_git), "{clone:?} {reason:?}");
		}
	}
}

/// Without a lock, nothing is written: the registration is git's default one.
#[test]
fn worktree_add_without_a_lock_leaves_the_registration_unlocked() {
	for clone in [WorktreeClone::Off, WorktreeClone::Auto] {
		let (temp, _source, repo) = fixture();
		let target = temp.path().join("target");
		if add(temp.path(), &repo, &target, clone, None).is_none() {
			continue;
		}
		assert!(
			fs::symlink_metadata(admin(&target).join("locked")).is_err(),
			"{clone:?}: an unlocked add wrote a lock"
		);
	}
}

/// The lock does what it is for: `git worktree prune` keeps a locked
/// registration whose tree is out of reach, and removes an unlocked one.
#[test]
fn a_locked_registration_survives_prune_while_its_tree_is_away() {
	let (temp, source, repo) = fixture();
	let mut admins = Vec::new();
	for (name, lock) in [("locked", Some("checked out on another machine")), ("unlocked", None)] {
		let target = temp.path().join(name);
		repo
			.worktree_add(&target, "HEAD", options(WorktreeClone::Off, lock))
			.unwrap();
		admins.push(admin(&target));
		fs::rename(&target, temp.path().join(format!("{name}-away"))).unwrap();
	}
	git(&source, &["worktree", "prune"]);
	assert!(admins[0].is_dir(), "prune removed a locked registration");
	assert!(!admins[1].exists(), "control: prune kept an unlocked registration whose tree is gone");
}
