//! Repository-relative paths are compared and opened as the bytes git
//! stores. Two names that differ only in bytes that are not UTF-8 render as
//! the same text (`x\xfe` and `x\xff` both read `x\u{FFFD}`), so a compare
//! of that text takes one file for the other: a change made to one name
//! goes nowhere, or lands on a third file named by the text. Each row holds
//! two such names, one changed and one left as it was. Linux alone: macOS
//! refuses a name that is not UTF-8, and Windows names are UTF-16.
#![cfg(target_os = "linux")]

use std::{
	ffi::OsStr,
	fs,
	os::unix::ffi::OsStrExt,
	path::{Path, PathBuf},
	process::Command,
};

use pi_vcs::{
	git::GitRepo,
	types::{CleanOptions, ResetMode, RestoreOptions},
};
use tempfile::TempDir;

/// `x` followed by the byte `last`, which is not UTF-8 on its own.
fn name(last: u8) -> &'static OsStr {
	match last {
		0xfd => OsStr::from_bytes(b"x\xfd"),
		0xfe => OsStr::from_bytes(b"x\xfe"),
		0xff => OsStr::from_bytes(b"x\xff"),
		_ => unreachable!("only 0xfd, 0xfe and 0xff are used"),
	}
}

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

fn commit_all(dir: &Path, message: &str) -> String {
	git(dir, &["add", "-A"]);
	git(dir, &["commit", "-qm", message]);
	git(dir, &["rev-parse", "HEAD"])
}

/// A repository whose first commit holds `x\xfe` and `x\xff`, both
/// `one\n`, and a symbolic link `link` to `x\xfe`.
fn fixture() -> (TempDir, PathBuf, GitRepo) {
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().join("repo");
	fs::create_dir(&root).unwrap();
	git(&root, &["init", "-q", "-b", "main"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgsign", "false"),
		("core.excludesFile", ".git/no-global-excludes"),
		("core.hooksPath", ".git/hooks"),
		("core.autocrlf", "false"),
		("maintenance.auto", "false"),
	] {
		git(&root, &["config", key, value]);
	}
	fs::write(root.join(name(0xfe)), "one\n").unwrap();
	fs::write(root.join(name(0xff)), "one\n").unwrap();
	std::os::unix::fs::symlink(name(0xfe), root.join("link")).unwrap();
	commit_all(&root, "base");
	let repo = GitRepo::require(&root).unwrap();
	(temp, root, repo)
}

fn read(root: &Path, last: u8) -> Option<Vec<u8>> {
	fs::read(root.join(name(last))).ok()
}

/// Every entry of the checkout, `.git` aside, as bytes.
fn entries(root: &Path) -> Vec<Vec<u8>> {
	let mut names: Vec<Vec<u8>> = fs::read_dir(root)
		.unwrap()
		.map(|entry| entry.unwrap().file_name().as_bytes().to_vec())
		.filter(|entry| entry != b".git")
		.collect();
	names.sort();
	names
}

fn status(root: &Path) -> String {
	git(root, &["status", "--porcelain", "--untracked-files=all"])
}

fn is_clean(root: &Path) -> bool {
	status(root).is_empty()
}

/// Staging every path stages the changed name and keeps the clean one: both
/// stay in the index under their own bytes.
#[test]
fn staging_every_path_keeps_both_names_in_the_index() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join(name(0xfe)), "two\n").unwrap();

	repo.stage_files(&[]).unwrap();

	assert_eq!(status(&root), "M  \"x\\376\"", "the index does not hold the change to x\\xfe alone");
}

/// A name that is UTF-8 text with U+FFFD in it is a third name: unstaging it
/// leaves the staged change to `x\xfe`, which renders as the same text.
#[test]
fn unstaging_a_text_name_leaves_the_name_it_renders_as() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join("x\u{FFFD}"), "one\n").unwrap();
	commit_all(&root, "add the text name");
	fs::write(root.join("x\u{FFFD}"), "two\n").unwrap();
	fs::write(root.join(name(0xfe)), "two\n").unwrap();
	git(&root, &["add", "-A"]);

	repo.unstage(&["x\u{FFFD}".to_owned()]).unwrap();

	assert_eq!(
		status(&root),
		" M \"x\\357\\277\\275\"\nM  \"x\\376\"",
		"the unstage did not take the text name alone"
	);
}

/// Restoring the worktree from the index writes the changed name back and
/// writes no file named by the text.
#[test]
fn restoring_the_worktree_writes_each_name_from_the_index() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join(name(0xfe)), "two\n").unwrap();

	repo.restore(&RestoreOptions::default()).unwrap();

	assert_eq!(
		read(&root, 0xfe).as_deref(),
		Some(&b"one\n"[..]),
		"the restore did not write x\\xfe"
	);
	assert_eq!(read(&root, 0xff).as_deref(), Some(&b"one\n"[..]), "the restore changed x\\xff");
	assert_eq!(
		entries(&root),
		vec![b"link".to_vec(), b"x\xfe".to_vec(), b"x\xff".to_vec()],
		"the restore wrote a file the index does not hold"
	);
	assert!(is_clean(&root), "the checkout does not match the index:\n{}", status(&root));
}

/// Clean removes an untracked name and keeps the tracked names that render
/// as the same text.
#[test]
fn clean_removes_the_untracked_name_alone() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join(name(0xfd)), "untracked\n").unwrap();
	assert_eq!(status(&root), "?? \"x\\375\"", "the control: x\\xfd is untracked");

	repo.clean(&CleanOptions::default()).unwrap();

	assert_eq!(read(&root, 0xfd), None, "the clean kept the untracked x\\xfd");
	assert_eq!(
		entries(&root),
		vec![b"link".to_vec(), b"x\xfe".to_vec(), b"x\xff".to_vec()],
		"the clean removed a tracked name"
	);
}

/// A linked worktree whose tracked names and link match the index is clean,
/// so it is removed without force.
#[test]
fn a_clean_linked_worktree_is_removed_without_force() {
	let (temp, root, repo) = fixture();
	let linked = temp.path().join("linked");
	git(&root, &["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]);
	assert!(is_clean(&linked), "the control: the linked worktree is clean:\n{}", status(&linked));

	let removed = repo.worktree_remove(&linked, false).unwrap();

	assert!(removed, "the clean linked worktree read as dirty");
	assert!(!linked.exists(), "the linked worktree is still on disk");
}

/// A pick of a commit that changes one of the two names brings the change
/// to that name and leaves the other as it was, for either name: the change
/// is neither lost nor written to a third file named by the text.
#[test]
fn a_cherry_pick_changes_the_name_it_was_made_on() {
	let (_temp, root, repo) = fixture();
	for (changed, kept) in [(0xfe, 0xff), (0xff, 0xfe)] {
		git(&root, &["checkout", "-q", "-B", "side", "main"]);
		fs::write(root.join(name(changed)), format!("picked {changed:x}\n")).unwrap();
		let picked = commit_all(&root, &format!("change {changed:x}"));
		git(&root, &["checkout", "-q", "main"]);
		let before = read(&root, kept);

		repo.cherry_pick(&picked).unwrap();

		assert_eq!(
			read(&root, changed).as_deref(),
			Some(format!("picked {changed:x}\n").as_bytes()),
			"the pick did not bring its change to x\\x{changed:x}"
		);
		assert_eq!(
			read(&root, kept),
			before,
			"the pick changed x\\x{kept:x}, which it did not touch"
		);
		assert_eq!(
			entries(&root),
			vec![b"link".to_vec(), b"x\xfe".to_vec(), b"x\xff".to_vec()],
			"the pick wrote a file the commit does not hold"
		);
		assert!(
			is_clean(&root),
			"the checkout does not match the commit the pick made:\n{}",
			git(&root, &["status", "--porcelain", "--untracked-files=all"])
		);
	}
}

/// A hard reset to a commit without `x\xfe` removes it and keeps `x\xff`.
#[test]
fn a_hard_reset_removes_the_name_the_target_drops() {
	let (_temp, root, repo) = fixture();
	fs::remove_file(root.join(name(0xfe))).unwrap();
	let target = commit_all(&root, "drop fe");
	git(&root, &["reset", "-q", "--hard", "HEAD~1"]);
	assert_eq!(read(&root, 0xfe).as_deref(), Some(&b"one\n"[..]), "the control: x\\xfe is back");

	repo.reset(ResetMode::Hard, Some(&target)).unwrap();

	assert_eq!(read(&root, 0xfe), None, "the reset kept x\\xfe, which the target drops");
	assert_eq!(read(&root, 0xff).as_deref(), Some(&b"one\n"[..]), "the reset lost x\\xff");
	assert!(
		is_clean(&root),
		"the checkout does not match the target:\n{}",
		git(&root, &["status", "--porcelain", "--untracked-files=all"])
	);
}

/// A checkout reads each tracked name it changes, and a symbolic link's
/// target, as bytes: a clean checkout is no conflict, and the switch takes
/// both changes.
#[test]
fn a_checkout_reads_a_clean_name_and_link_as_clean() {
	let (_temp, root, repo) = fixture();
	git(&root, &["checkout", "-q", "-b", "side"]);
	fs::write(root.join(name(0xff)), "two\n").unwrap();
	fs::remove_file(root.join("link")).unwrap();
	std::os::unix::fs::symlink(name(0xff), root.join("link")).unwrap();
	commit_all(&root, "change ff and the link");
	git(&root, &["checkout", "-q", "main"]);
	assert!(is_clean(&root), "the control: main is checked out clean");

	repo.checkout("side").unwrap();

	assert_eq!(
		read(&root, 0xff).as_deref(),
		Some(&b"two\n"[..]),
		"the checkout did not write x\\xff"
	);
	assert_eq!(read(&root, 0xfe).as_deref(), Some(&b"one\n"[..]), "the checkout changed x\\xfe");
	assert_eq!(
		fs::read_link(root.join("link")).unwrap().as_os_str(),
		name(0xff),
		"the checkout did not move the link"
	);
	assert!(
		is_clean(&root),
		"the checkout does not match side:\n{}",
		git(&root, &["status", "--porcelain", "--untracked-files=all"])
	);
}
