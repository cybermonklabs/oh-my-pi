//! A packed ref is read beside a packed ref whose name is not UTF-8.
//!
//! git stores a ref name as the bytes it was given. With the files ref
//! backend, `git pack-refs --all` and a clone can write such a name into the
//! `packed-refs` file, so a tag or branch whose name is not UTF-8 puts those
//! bytes into the file on every platform, and the other refs in it must still
//! be read.
//!
//! The first three rows pack `main` and then add `refs/tags/x<0xFF>` to the
//! file, in the sorted place git keeps it in. The control in each: git itself
//! still resolves `main` from that file, and this crate reads `main` from the
//! same file without the extra line. The last row reads a packed branch whose
//! name ends in U+00A0, a space that is not ASCII, by every byte of its name.

mod common;

use std::{fs, path::Path, process::Command};

use omp_vcs::{HeadState, git::GitRepo};

fn git(dir: &Path, args: &[&str]) -> String {
	let out = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args([
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
		])
		.args(args)
		.output()
		.expect("spawn git");
	assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
	String::from_utf8(out.stdout)
		.expect("git output is text")
		.trim_ascii()
		.to_owned()
}

/// A repository whose `main` lives only in `packed-refs`, and its commit.
/// With `non_utf8`, the file also names `refs/tags/x<0xFF>`.
fn packed_repo(non_utf8: bool) -> (tempfile::TempDir, std::path::PathBuf, String) {
	let temp = tempfile::tempdir().expect("tempdir");
	let root = temp.path().join("repo");
	fs::create_dir(&root).expect("create repo");
	git(&root, &["init", "-q", "-b", "main"]);
	git(&root, &["commit", "-q", "--allow-empty", "-m", "base"]);
	let sha = git(&root, &["rev-parse", "HEAD"]);
	git(&root, &["pack-refs", "--all"]);
	assert!(
		!root.join(".git/refs/heads/main").exists(),
		"fixture: main is still a loose ref after pack-refs --all"
	);
	if non_utf8 {
		let packed = root.join(".git/packed-refs");
		let mut content = fs::read(&packed).expect("read packed-refs");
		// refs/tags/... sorts after refs/heads/main, the one other ref.
		content.extend_from_slice(sha.as_bytes());
		content.extend_from_slice(b" refs/tags/x\xff\n");
		fs::write(&packed, content).expect("write packed-refs");
	}
	// git reads main from the file as it now stands.
	assert_eq!(
		git(&root, &["rev-parse", "--verify", "refs/heads/main"]),
		sha,
		"control: git cannot read main from the packed-refs file"
	);
	(temp, root, sha)
}

#[test]
fn head_reads_a_packed_branch_beside_a_name_that_is_not_utf8() {
	let (_c, control, sha) = packed_repo(false);
	let head = GitRepo::require(&control).unwrap().head().unwrap();
	assert_eq!(head.commit(), Some(sha.as_str()), "control: {head:?}");

	let (_t, root, sha) = packed_repo(true);
	let head = GitRepo::require(&root).unwrap().head().unwrap();
	assert!(
		matches!(&head, HeadState::Ref { branch: Some(branch), .. } if branch == "main"),
		"{head:?}"
	);
	assert_eq!(head.commit(), Some(sha.as_str()), "HEAD's branch read as unborn: {head:?}");
}

#[test]
fn resolve_ref_reads_a_packed_ref_beside_a_name_that_is_not_utf8() {
	let (_c, control, sha) = packed_repo(false);
	let repo = GitRepo::require(&control).unwrap();
	assert_eq!(repo.resolve_ref("refs/heads/main").unwrap(), Some(sha), "control");

	let (_t, root, sha) = packed_repo(true);
	let repo = GitRepo::require(&root).unwrap();
	assert_eq!(repo.resolve_ref("refs/heads/main").unwrap(), Some(sha));
	assert!(repo.ref_exists("refs/heads/main").unwrap(), "main read as missing");
}

#[test]
fn worktree_list_reads_a_packed_head_beside_a_name_that_is_not_utf8() {
	let (_c, control, sha) = packed_repo(false);
	let listed = GitRepo::require(&control).unwrap().worktrees().unwrap();
	assert_eq!(listed[0].head.as_deref(), Some(sha.as_str()), "control: {listed:?}");

	let (_t, root, sha) = packed_repo(true);
	let listed = GitRepo::require(&root).unwrap().worktrees().unwrap();
	assert_eq!(
		listed[0].head.as_deref(),
		Some(sha.as_str()),
		"the main tree's HEAD read as unborn: {listed:?}"
	);
}

/// git names a branch by every byte of its name, so HEAD's `ref:` line keeps
/// a trailing U+00A0, and the branch's packed line is found by that name.
/// The control: git itself resolves HEAD to the commit and names the branch
/// with its U+00A0.
#[test]
fn head_reads_a_packed_branch_whose_name_ends_in_a_space_that_is_not_ascii() {
	let temp = tempfile::tempdir().expect("tempdir");
	let root = temp.path().join("repo");
	fs::create_dir(&root).expect("create repo");
	let branch = "nb\u{a0}";
	git(&root, &["init", "-q", "-b", branch]);
	git(&root, &["commit", "-q", "--allow-empty", "-m", "base"]);
	git(&root, &["pack-refs", "--all"]);
	assert!(
		!root.join(".git/refs/heads").join(branch).exists(),
		"fixture: the branch is still a loose ref after pack-refs --all"
	);
	let sha = git(&root, &["rev-parse", "--verify", "HEAD"]);
	assert_eq!(
		git(&root, &["symbolic-ref", "HEAD"]),
		format!("refs/heads/{branch}"),
		"control: git names HEAD's branch"
	);

	let repo = GitRepo::require(&root).unwrap();
	let head = repo.head().unwrap();
	assert_eq!(head.commit(), Some(sha.as_str()), "HEAD's branch read as unborn: {head:?}");
	assert!(
		matches!(&head, HeadState::Ref { branch: Some(name), .. } if name == branch),
		"HEAD named another branch: {head:?}"
	);
	let listed = repo.worktrees().unwrap();
	assert_eq!(
		listed[0].head.as_deref(),
		Some(sha.as_str()),
		"the main tree's HEAD read as unborn: {listed:?}"
	);
}
