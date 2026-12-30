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
	git::{GitRepo, detach_git_dir},
	types::{
		CleanOptions, DetachGitDirResult, DiffOptions, NumstatEntry, ResetMode, RestoreOptions,
	},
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

/// `git` with arguments that need not be UTF-8, its output as bytes.
fn git_bytes(dir: &Path, args: &[&[u8]]) -> Vec<u8> {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args.iter().map(|arg| OsStr::from_bytes(arg)))
		.output()
		.unwrap();
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	output.stdout
}

fn counts(path: &str, added: u32, removed: u32) -> NumstatEntry {
	NumstatEntry { path: path.to_owned(), added: Some(added), removed: Some(removed) }
}

/// Per-file counts in path order: the order two changes leave the diff in
/// is not what a row checks.
fn sorted(mut entries: Vec<NumstatEntry>) -> Vec<NumstatEntry> {
	entries.sort_by(|left, right| left.path.cmp(&right.path));
	entries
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

/// Staging every path stages an untracked name that is not UTF-8 beside a
/// UTF-8 one: the stage walks the worktree as bytes, as `git add -A` does.
#[test]
fn staging_every_path_stages_an_untracked_name() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join(name(0xfd)), "new\n").unwrap();
	fs::write(root.join("y.txt"), "new\n").unwrap();
	assert_eq!(status(&root), "?? \"x\\375\"\n?? y.txt", "the control: both names are untracked");

	repo.stage_files(&[]).unwrap();

	assert_eq!(status(&root), "A  \"x\\375\"\nA  y.txt", "the stage left an untracked name out");
}

/// A stage of a directory stages each untracked name below it, the one
/// that is not UTF-8 too, and nothing outside it.
#[test]
fn staging_a_directory_stages_an_untracked_name_below_it() {
	let (_temp, root, repo) = fixture();
	fs::create_dir(root.join("d")).unwrap();
	fs::write(root.join("d").join(name(0xfd)), "new\n").unwrap();
	fs::write(root.join("d/y.txt"), "new\n").unwrap();
	fs::write(root.join("z.txt"), "outside\n").unwrap();

	repo.stage_files(&["d".to_owned()]).unwrap();

	assert_eq!(
		status(&root),
		"A  \"d/x\\375\"\nA  d/y.txt\n?? z.txt",
		"the stage of d left an untracked name out, or took one outside d"
	);
}

/// The tracked list holds both names that render alike, each once.
#[test]
fn the_tracked_list_keeps_names_that_render_alike() {
	let (_temp, _root, repo) = fixture();

	assert_eq!(repo.ls_files(false, true).unwrap(), vec!["link", "x\u{FFFD}", "x\u{FFFD}"]);
}

/// `.gitmodules` is read as bytes: a submodule path that is not UTF-8 is
/// listed, with U+FFFD, beside the others, and the others stay listed.
#[test]
fn submodule_paths_list_a_path_that_is_not_utf8() {
	let (_temp, root, repo) = fixture();
	for dir in [OsStr::new("plain"), name(0xfd)] {
		fs::create_dir_all(root.join(dir).join(".git")).unwrap();
	}
	let plain = b"[submodule \"plain\"]\n\tpath = plain\n".to_vec();
	fs::write(root.join(".gitmodules"), &plain).unwrap();
	assert_eq!(repo.submodule_paths().unwrap(), vec!["plain"], "the control: a UTF-8 file");
	let mut both = plain;
	both.extend_from_slice(b"[submodule \"other\"]\n\tpath = x\xfd\n");
	fs::write(root.join(".gitmodules"), both).unwrap();

	assert_eq!(repo.submodule_paths().unwrap(), vec!["plain", "x\u{FFFD}"]);
}

/// A diff of the worktree against a commit keeps each changed name apart:
/// two names that render alike are two changes, each with its own lines.
#[test]
fn a_diff_against_a_commit_keeps_names_that_render_alike_apart() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join("y.txt"), "one\n").unwrap();
	commit_all(&root, "add y.txt");
	fs::write(root.join(name(0xfe)), "two\n").unwrap();
	fs::write(root.join(name(0xff)), "three\n").unwrap();
	fs::write(root.join("y.txt"), "two\n").unwrap();
	let options = DiffOptions { base: Some("HEAD".to_owned()), ..DiffOptions::default() };

	assert_eq!(sorted(repo.numstat(&options).unwrap()), vec![
		counts("x\u{FFFD}", 1, 1),
		counts("x\u{FFFD}", 1, 1),
		counts("y.txt", 1, 1),
	]);
	let patch = repo.diff_text(&options).unwrap();
	assert!(patch.contains("-one\n+two\n") && patch.contains("-one\n+three\n"), "{patch}");
}

/// A name changed in the index and again in the worktree is one change from
/// the commit to the worktree: the worktree side joins the staged change
/// under the name's own bytes instead of replacing it.
#[test]
fn a_diff_against_a_commit_joins_a_names_staged_and_worktree_changes() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join(name(0xfe)), "two\n").unwrap();
	git_bytes(&root, &[b"add", b"--", b"x\xfe"]);
	fs::write(root.join(name(0xfe)), "three\n").unwrap();
	let options = DiffOptions { base: Some("HEAD".to_owned()), ..DiffOptions::default() };

	assert_eq!(repo.numstat(&options).unwrap(), vec![counts("x\u{FFFD}", 1, 1)]);
	let patch = repo.diff_text(&options).unwrap();
	assert!(patch.contains("-one\n+three\n") && !patch.contains("two"), "{patch}");
}

/// A diff of the worktree against the index reads each changed name's own
/// file: a change to one name is a change, not a removal.
#[test]
fn a_worktree_diff_reads_the_changed_names_own_file() {
	let (_temp, root, repo) = fixture();
	fs::write(root.join("y.txt"), "one\n").unwrap();
	commit_all(&root, "add y.txt");
	fs::write(root.join(name(0xfe)), "two\n").unwrap();
	fs::write(root.join("y.txt"), "two\n").unwrap();

	assert_eq!(sorted(repo.numstat(&DiffOptions::default()).unwrap()), vec![
		counts("x\u{FFFD}", 1, 1),
		counts("y.txt", 1, 1),
	]);
	let patch = repo.diff_text(&DiffOptions::default()).unwrap();
	assert_eq!(patch.matches("-one\n+two\n").count(), 2, "{patch}");
	// The changed name keeps its file on the worktree side: read under
	// another name, it reads as deleted.
	assert!(!patch.contains("deleted file mode"), "{patch}");
}

/// A tag whose name is not UTF-8 is listed, with U+FFFD, not left out.
#[test]
fn tags_at_list_a_tag_name_that_is_not_utf8() {
	let (_temp, root, repo) = fixture();
	git(&root, &["tag", "v1"]);
	assert_eq!(repo.tags_at("HEAD").unwrap(), vec!["v1"], "the control: a UTF-8 tag");
	git_bytes(&root, &[b"update-ref", b"refs/tags/x\xfd", b"HEAD"]);

	let mut tags = repo.tags_at("HEAD").unwrap();
	tags.sort();
	assert_eq!(tags, vec!["v1", "x\u{FFFD}"]);
}

/// A remote whose name is not UTF-8 is listed, with U+FFFD, not left out;
/// two that render alike are two remotes.
#[test]
fn remote_list_lists_remote_names_that_are_not_utf8() {
	let (_temp, root, repo) = fixture();
	git(&root, &["remote", "add", "origin", "/nowhere"]);
	assert_eq!(repo.remote_list().unwrap(), vec!["origin"], "the control: a UTF-8 remote");
	let mut config = fs::read(root.join(".git/config")).unwrap();
	config.extend_from_slice(
		b"[remote \"x\xfe\"]\n\turl = /nowhere\n[remote \"x\xff\"]\n\turl = /nowhere\n",
	);
	fs::write(root.join(".git/config"), config).unwrap();

	assert_eq!(repo.remote_list().unwrap(), vec!["origin", "x\u{FFFD}", "x\u{FFFD}"]);
}

/// Detaching a linked worktree writes each ref under its own bytes: two
/// branch names that render alike keep their own commits, and no third
/// name appears.
#[test]
fn detaching_a_worktree_keeps_branch_names_that_render_alike() {
	let (temp, root, _repo) = fixture();
	let first = git(&root, &["rev-parse", "HEAD"]);
	fs::write(root.join("y.txt"), "two\n").unwrap();
	let second = commit_all(&root, "second");
	git_bytes(&root, &[b"update-ref", b"refs/heads/x\xfe", first.as_bytes()]);
	git_bytes(&root, &[b"update-ref", b"refs/heads/x\xff", second.as_bytes()]);
	let tree = temp.path().join("wt");
	git(&root, &["worktree", "add", "-q", "--detach", tree.to_str().unwrap(), "HEAD"]);
	let refs = |dir: &Path| {
		git_bytes(dir, &[b"for-each-ref", b"--format=%(objectname) %(refname)", b"refs/heads"])
	};
	let expected = {
		let mut bytes = format!("{second} refs/heads/main\n").into_bytes();
		bytes.extend_from_slice(format!("{first} refs/heads/x").as_bytes());
		bytes.extend_from_slice(b"\xfe\n");
		bytes.extend_from_slice(format!("{second} refs/heads/x").as_bytes());
		bytes.extend_from_slice(b"\xff\n");
		bytes
	};
	assert_eq!(refs(&tree), expected, "the control: the linked tree reads both refs");

	assert_eq!(detach_git_dir(&tree, &root.join(".git")).unwrap(), DetachGitDirResult::Detached);

	assert_eq!(
		String::from_utf8_lossy(&refs(&tree)),
		String::from_utf8_lossy(&expected),
		"the detached tree lost a ref or wrote one under another name"
	);
	assert_eq!(refs(&tree), expected, "the names are the bytes git stores");
}
