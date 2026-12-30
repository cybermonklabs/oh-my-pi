//! Join check for the E9 member INFRA-3570/pi-vcs-windows-base-sami (head
//! 0dc19103): the member's rows that use only the public API, run on the
//! v19.9 join 464fb05f. Each row was red at the member's old base f49d769f
//! and carries its control. A red row beside a green control means the join
//! has the bug the member fixed. This file is a scratch check, not a fix.

/// The member's `tests/non_utf8_paths.rs`, unchanged but for the crate name.
/// Repository-relative paths are compared and opened as the bytes git
/// stores; two names that differ only in bytes that are not UTF-8 render as
/// the same text. Linux alone: macOS refuses such a name, and Windows names
/// are UTF-16.
#[cfg(target_os = "linux")]
mod non_utf8 {
	use std::{
		ffi::OsStr,
		fs,
		os::unix::ffi::OsStrExt,
		path::{Path, PathBuf},
		process::Command,
	};

	use omp_vcs::{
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
}

/// The clone rows of the member's `git/cli.rs` tests, through the public
/// `clone`.
mod clone_rows {
	use std::{fs, path::Path, process::Command};

	use omp_vcs::{git::clone, types::CloneOptions};

	fn git_in(dir: &Path, args: &[&str]) {
		let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
		assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
	}

	/// A repository with one commit at `dir/source`, and the URL a clone
	/// reads it by.
	pub fn a_source_repository(dir: &Path) -> String {
		let source = dir.join("source");
		fs::create_dir(&source).unwrap();
		git_in(&source, &["init", "-q", "-b", "main"]);
		git_in(&source, &["config", "user.name", "Test"]);
		git_in(&source, &["config", "user.email", "test@example.com"]);
		git_in(&source, &["config", "commit.gpgsign", "false"]);
		git_in(&source, &["commit", "-q", "--allow-empty", "-m", "base"]);
		source
			.to_str()
			.expect("the temporary directory is Unicode text")
			.replace('\\', "/")
	}

	pub fn block_on<F: std::future::Future>(future: F) -> F::Output {
		tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.unwrap()
			.block_on(future)
	}

	/// git refuses a clone into a directory that holds anything. The
	/// directory was the caller's, so the refusal must leave it and what it
	/// holds. The control: a clone into a target that is not there succeeds.
	#[test]
	fn a_refused_clone_leaves_the_destination_that_was_there() {
		let temp = tempfile::tempdir().unwrap();
		let url = a_source_repository(temp.path());
		let fresh = temp.path().join("fresh");
		block_on(clone(&url, &fresh, &CloneOptions::default(), None))
			.expect("control: a clone into a target that is not there");
		assert!(fresh.join(".git").is_dir(), "control: the clone left no checkout");

		let occupied = temp.path().join("occupied");
		fs::create_dir(&occupied).unwrap();
		fs::write(occupied.join("caller-owned.txt"), b"the caller's bytes").unwrap();
		let refused = block_on(clone(&url, &occupied, &CloneOptions::default(), None));
		assert!(refused.is_err(), "git cloned into a directory that holds a file");
		assert_eq!(
			fs::read(occupied.join("caller-owned.txt")).ok().as_deref(),
			Some(&b"the caller's bytes"[..]),
			"the refused clone removed what the caller had in the destination: {refused:?}"
		);
	}

	/// A clone that fails removes what it made and nothing else. Where the
	/// target was not there, it goes (the control: the cleanup runs); where
	/// an empty directory was there, it stays. Two failures: git cannot read
	/// the source, and the pinned commit is not in the clone.
	#[test]
	fn a_failed_clone_removes_only_the_directory_it_made() {
		let temp = tempfile::tempdir().unwrap();
		let url = a_source_repository(temp.path());
		let missing = temp
			.path()
			.join("no-such-source")
			.to_str()
			.expect("the temporary directory is Unicode text")
			.replace('\\', "/");
		let pinned = CloneOptions {
			sha: Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
			..CloneOptions::default()
		};
		for (case, source, options) in [
			("unreadable-source", missing.as_str(), CloneOptions::default()),
			("missing-commit", url.as_str(), pinned),
		] {
			let made = temp.path().join(format!("made-{case}"));
			assert!(
				block_on(clone(source, &made, &options, None)).is_err(),
				"{case}: the clone succeeded"
			);
			assert!(
				fs::symlink_metadata(&made).is_err(),
				"control, {case}: the failed clone left the directory it made"
			);

			let kept = temp.path().join(format!("kept-{case}"));
			fs::create_dir(&kept).unwrap();
			assert!(
				block_on(clone(source, &kept, &options, None)).is_err(),
				"{case}: the clone succeeded"
			);
			assert_eq!(
				fs::read_dir(&kept).map(Iterator::count).ok(),
				Some(0),
				"{case}: the failed clone removed the directory that was there, or left something in it"
			);
		}
	}

	/// A target whose name is not UTF-8 is cloned under that name, never
	/// under the sibling a lossy rendering names. The control: a Unicode
	/// name, the same way.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_clone_target_that_is_not_utf8_is_cloned_under_its_own_name() {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
		let temp = tempfile::tempdir().unwrap();
		let url = a_source_repository(temp.path());
		let unicode = temp.path().join("clone-\u{e9}");
		block_on(clone(&url, &unicode, &CloneOptions::default(), None))
			.expect("control: a clone into a Unicode name");
		assert!(unicode.join(".git").is_dir(), "control: nothing was cloned under the Unicode name");

		let raw = temp.path().join(OsStr::from_bytes(b"clone-\xff"));
		let result = block_on(clone(&url, &raw, &CloneOptions::default(), None));
		assert!(
			fs::symlink_metadata(temp.path().join("clone-\u{fffd}")).is_err(),
			"the clone went to the sibling a lossy rendering names: {result:?}"
		);
		assert!(result.is_ok(), "a clone into a name that is not UTF-8 failed: {result:?}");
		assert!(raw.join(".git").is_dir(), "nothing was cloned under the name asked for");
	}
}

/// A worktree add whose destination holds a dangling symbolic link: git
/// refuses it and the link stays (the control), so the add must too. From
/// the member's `a_destination_holding_a_link_is_refused_and_the_link_stays`.
#[cfg(unix)]
mod worktree_link {
	use std::{fs, path::Path, process::Command};

	use omp_vcs::{
		git::GitRepo,
		types::{WorktreeAddOptions, WorktreeClone},
	};

	fn git_out(dir: &Path, args: &[&str]) -> std::process::Output {
		Command::new("git").arg("-C").arg(dir).args(args).output().unwrap()
	}

	fn is_link(path: &Path) -> bool {
		fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
	}

	#[test]
	fn a_destination_holding_a_dangling_link_is_refused_and_the_link_stays() {
		let temp = tempfile::tempdir().unwrap();
		let root = temp.path().join("repo");
		fs::create_dir(&root).unwrap();
		for args in [
			&["init", "-q", "-b", "main"][..],
			&["config", "user.name", "Test"],
			&["config", "user.email", "test@example.com"],
			&["config", "commit.gpgsign", "false"],
			&["commit", "-q", "--allow-empty", "-m", "base"],
		] {
			assert!(git_out(&root, args).status.success(), "git {args:?}");
		}
		let link = temp.path().join("dangling");
		std::os::unix::fs::symlink(temp.path().join("nowhere"), &link).unwrap();
		let by_git = git_out(&root, &["worktree", "add", "--detach", link.to_str().unwrap(), "HEAD"]);
		assert!(!by_git.status.success(), "control: git added a worktree at a dangling link");
		assert!(is_link(&link), "control: git's refusal removed the link");

		let repo = GitRepo::require(&root).unwrap();
		let added = repo.worktree_add(&link, "main", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Off,
			keep_changes: false,
		});
		let link_stays = is_link(&link);
		assert!(added.is_err(), "the add took a dangling link as its destination");
		assert!(link_stays, "the refused add removed the link that was there: {:?}", added.err());
	}
}

/// The Windows path rows of the member's `git/mod.rs` and `git/mutate.rs`
/// and `git/cli.rs` tests that use only the public API.
#[cfg(windows)]
mod windows_paths {
	use std::{fs, path::Path, process::Command};

	use omp_vcs::{
		git::{GitRepo, clone, discover_info},
		types::{CloneOptions, WorktreeAddOptions, WorktreeClone},
	};

	use super::clone_rows::{a_source_repository, block_on};

	fn git_out(dir: &Path, args: &[&str]) -> std::process::Output {
		Command::new("git").current_dir(dir).args(args).output().unwrap()
	}

	fn is_verbatim(path: &Path) -> bool {
		path.as_os_str().to_string_lossy().starts_with(r"\\?\")
	}

	/// A junction `link` to `target`, made without the privilege a directory
	/// symbolic link needs.
	fn junction(link: &Path, target: &Path) {
		let made = Command::new("cmd")
			.args(["/C", "mklink", "/J"])
			.arg(link)
			.arg(target)
			.output()
			.unwrap();
		assert!(
			made.status.success(),
			"mklink /J: {}{}",
			String::from_utf8_lossy(&made.stdout),
			String::from_utf8_lossy(&made.stderr)
		);
	}

	fn options() -> WorktreeAddOptions {
		WorktreeAddOptions { detach: true, clone: WorktreeClone::Off, keep_changes: false }
	}

	/// A junction into a checkout's subdirectory: the spelled parents hold
	/// no `.git`, so discovery answers with the real path, and every git
	/// call then runs in it. It must be a path git accepts, not
	/// `fs::canonicalize`'s verbatim one. The control: the checkout itself
	/// is answered as spelled.
	#[test]
	fn discovery_through_a_junction_answers_a_path_git_accepts() {
		let temp = tempfile::tempdir().unwrap();
		let repo = temp.path().join("monorepo");
		let target = repo.join("projects").join("app");
		fs::create_dir_all(&target).unwrap();
		assert!(git_out(&repo, &["init", "-q", "-b", "main"]).status.success());
		let direct = discover_info(&repo).unwrap().expect("control: the checkout");
		assert!(
			!is_verbatim(&direct.repo_root),
			"control: the checkout itself was answered verbatim: {}",
			direct.repo_root.display()
		);

		let link = temp.path().join("app");
		junction(&link, &target);
		let info = discover_info(&link)
			.unwrap()
			.expect("the checkout the junction leads into");
		let shown = git_out(&info.repo_root, &["rev-parse", "--show-toplevel"]);
		assert!(
			!is_verbatim(&info.repo_root),
			"discovery answered the verbatim path git refuses: {} (git there: {})",
			info.repo_root.display(),
			String::from_utf8_lossy(&shown.stderr)
		);
		assert!(shown.status.success(), "git in the discovered root: {}", String::from_utf8_lossy(&shown.stderr));
	}

	/// A clone target spelled verbatim is an ordinary directory with a plain
	/// spelling, and must be cloned into. The control: a plain target.
	#[test]
	fn clone_takes_an_ordinary_verbatim_target() {
		let temp = tempfile::tempdir().unwrap();
		let url = a_source_repository(temp.path());
		let plain = temp.path().join("plain-clone");
		block_on(clone(&url, &plain, &CloneOptions::default(), None))
			.expect("control: a clone into a plain target");
		assert!(plain.join(".git").is_dir(), "control: the clone left no checkout");

		let verbatim = fs::canonicalize(temp.path()).unwrap();
		assert!(is_verbatim(&verbatim), "canonicalize answers the verbatim spelling: {}", verbatim.display());
		let target = verbatim.join("clone");
		let result = block_on(clone(&url, &target, &CloneOptions::default(), None));
		assert!(result.is_ok(), "a clone into an ordinary verbatim target failed: {result:?}");
		assert!(target.join(".git").is_dir(), "the clone left no checkout at {}", target.display());
	}

	/// A worktree destination spelled verbatim must be registered in a
	/// spelling git opens. The control: a plain destination.
	#[test]
	fn worktree_add_takes_an_ordinary_verbatim_destination() {
		let temp = tempfile::tempdir().unwrap();
		let root = temp.path().join("repo");
		fs::create_dir(&root).unwrap();
		for args in [
			&["init", "-q", "-b", "main"][..],
			&["config", "user.name", "Test"],
			&["config", "user.email", "test@example.com"],
			&["config", "commit.gpgsign", "false"],
			&["commit", "-q", "--allow-empty", "-m", "base"],
		] {
			assert!(git_out(&root, args).status.success(), "git {args:?}");
		}
		let repo = GitRepo::require(&root).unwrap();
		let plain = temp.path().join("plain-linked");
		let control = repo.worktree_add(&plain, "main", options());
		assert!(control.is_ok(), "control: an add at a plain destination: {:?}", control.err());
		assert!(git_out(&plain, &["rev-parse", "--show-toplevel"]).status.success(), "control: git in the plain tree");

		let verbatim = fs::canonicalize(temp.path()).unwrap().join("linked");
		assert!(is_verbatim(&verbatim), "the destination is spelled verbatim: {}", verbatim.display());
		let added = repo.worktree_add(&verbatim, "main", options());
		let listed = git_out(&root, &["worktree", "list", "--porcelain"]);
		let listed = String::from_utf8_lossy(&listed.stdout);
		assert!(added.is_ok(), "an add at an ordinary verbatim destination failed: {:?}", added.err());
		assert!(
			!listed.contains("//?/") && !listed.contains(r"\\?\"),
			"the registration holds the verbatim spelling git cannot open: {listed}"
		);
		let opened = git_out(&temp.path().join("linked"), &["rev-parse", "--show-toplevel"]);
		assert!(opened.status.success(), "git cannot open the added tree: {}", String::from_utf8_lossy(&opened.stderr));
	}

	/// Before Windows 11, `COM¹` and `LPT²` at the end of a path are the
	/// devices COM1 and LPT2; Git for Windows does not reserve them, so the
	/// member refuses them by name for every supported Windows. The
	/// control: a name that only starts like one is cloned into.
	#[test]
	fn a_clone_target_named_for_a_superscript_device_is_refused_by_name() {
		let temp = tempfile::tempdir().unwrap();
		let url = a_source_repository(temp.path());
		let control = temp.path().join("COM\u{b9}-backup");
		block_on(clone(&url, &control, &CloneOptions::default(), None))
			.expect("control: a clone into an ordinary name");
		let mut taken = Vec::new();
		for leaf in ["COM\u{b9}", "LPT\u{b2}"] {
			if block_on(clone(&url, &temp.path().join(leaf), &CloneOptions::default(), None)).is_ok() {
				taken.push(leaf);
			}
		}
		assert!(taken.is_empty(), "clones went to names Windows 10 opens as devices: {taken:?}");
	}
}

/// The jj rows of the member's `jj/ops.rs` tests that the join's API can
/// state: a path a snapshot leaves out of `@` must still reach the caller,
/// in the status text, the status counts and the untracked list. The
/// control in each: the same workspace without that path.
mod jj_skips {
	use std::{ffi::OsStr, fs, path::Path};

	use omp_vcs::{Repo, types::StatusOptions};

	fn init_jj(root: &Path) {
		let settings = jj_lib::settings::UserSettings::from_config_and_home_dir(
			jj_lib::config::StackedConfig::with_defaults(),
			None,
		)
		.unwrap();
		tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.unwrap()
			.block_on(jj_lib::workspace::Workspace::init_internal_git(
				&settings,
				root,
				jj_lib::ref_name::WorkspaceName::DEFAULT,
				gix::hash::Kind::Sha1,
			))
			.unwrap();
	}

	/// A jj workspace holding `alpha.txt` and `extra`, after one snapshot
	/// (an uncommitted diff, which must show `alpha.txt`).
	fn workspace(extra: Option<(&OsStr, Vec<u8>)>) -> (tempfile::TempDir, Repo) {
		let temp = tempfile::tempdir().unwrap();
		init_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		if let Some((name, bytes)) = extra {
			fs::write(temp.path().join(name), bytes).unwrap();
		}
		let repo = omp_vcs::detect(temp.path()).unwrap().expect("a repository");
		assert!(matches!(repo, Repo::Jj(_)), "the workspace is not read as jj");
		let patch = repo.uncommitted_diff(&[]).unwrap();
		assert!(patch.contains("alpha.txt"), "the snapshot took no change: {patch}");
		(temp, repo)
	}

	fn big() -> (&'static OsStr, Vec<u8>) {
		(OsStr::new("big.bin"), vec![b'a'; 1024 * 1024 + 1])
	}

	fn status(repo: &Repo) -> String {
		repo.status_porcelain(&StatusOptions::default()).unwrap()
	}

	fn check_status(extra: (&OsStr, Vec<u8>), shown: &str) {
		let (_c, control) = workspace(None);
		assert_eq!(status(&control), "A  alpha.txt\n", "control: the workspace without the path");
		let (_t, repo) = workspace(Some(extra));
		assert_eq!(status(&repo), format!("A  alpha.txt\n?? {shown}\n"));
	}

	fn check_untracked(extra: (&OsStr, Vec<u8>), shown: &str) {
		let (_c, control) = workspace(None);
		assert_eq!(control.ls_files(true, true).unwrap(), Vec::<String>::new(), "control");
		let (_t, repo) = workspace(Some(extra));
		assert_eq!(repo.ls_files(true, true).unwrap(), vec![shown.to_owned()]);
	}

	fn check_counts(extra: (&OsStr, Vec<u8>)) {
		let (_c, control) = workspace(None);
		let base = control.status_summary().unwrap();
		assert_eq!(base.untracked, 1, "control: alpha.txt is the one new path");
		let (_t, repo) = workspace(Some(extra));
		assert_eq!(repo.status_summary().unwrap().untracked, base.untracked + 1);
	}

	#[test]
	fn too_large_status() {
		check_status(big(), "big.bin");
	}

	#[test]
	fn too_large_untracked_list() {
		check_untracked(big(), "big.bin");
	}

	#[test]
	fn too_large_status_counts() {
		check_counts(big());
	}

	#[cfg(target_os = "linux")]
	fn not_utf8() -> (&'static OsStr, Vec<u8>) {
		use std::os::unix::ffi::OsStrExt;
		(OsStr::from_bytes(b"x\xfd"), b"new\n".to_vec())
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn not_utf8_status() {
		check_status(not_utf8(), "x\u{FFFD}");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn not_utf8_untracked_list() {
		check_untracked(not_utf8(), "x\u{FFFD}");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn not_utf8_status_counts() {
		check_counts(not_utf8());
	}
}
