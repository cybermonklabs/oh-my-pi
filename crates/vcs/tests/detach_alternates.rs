//! `detach_git_dir` severs a copied linked worktree from its source's
//! metadata, and the detached repository borrows the source's objects through
//! its `objects/info/alternates`. Every reader omp has of a detached tree's
//! objects must read them through that file: the git binary, and gix, which
//! `GitRepo` reads objects with and whose object database jj-lib shares
//! (Cargo.lock holds one gix-odb). `git rev-parse HEAD` reads only the ref and
//! passes with an alternate git cannot open, so each row reads an object.

mod common;

use std::{fs, path::Path, process::Command};

use omp_vcs::{
	git::{GitRepo, detach_git_dir},
	types::DetachGitDirResult,
};

fn git_out(dir: &Path, args: &[&str]) -> std::process::Output {
	Command::new("git")
		.current_dir(dir)
		.args(args)
		.output()
		.unwrap()
}

fn git_in(dir: &Path, args: &[&str]) {
	let out = git_out(dir, args);
	assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A checkout at `dir` with one commit that holds `file.txt`.
fn a_checkout(dir: &Path) {
	fs::create_dir_all(dir).unwrap();
	git_in(dir, &["init", "-q", "-b", "main"]);
	git_in(dir, &["config", "user.name", "Test"]);
	git_in(dir, &["config", "user.email", "test@example.com"]);
	git_in(dir, &["config", "commit.gpgsign", "false"]);
	fs::write(dir.join("file.txt"), "content\n").unwrap();
	git_in(dir, &["add", "file.txt"]);
	git_in(dir, &["commit", "-q", "-m", "base"]);
}

/// What `git cat-file -p HEAD:file.txt` prints in `dir`, which reads the
/// commit, its tree and the blob: the error text where git cannot.
fn the_file_as_git_reads_it(dir: &Path) -> Result<String, String> {
	let out = git_out(dir, &["cat-file", "-p", "HEAD:file.txt"]);
	if out.status.success() {
		Ok(String::from_utf8_lossy(&out.stdout).into_owned())
	} else {
		Err(String::from_utf8_lossy(&out.stderr).into_owned())
	}
}

/// The bytes of `HEAD:file.txt` as gix reads them in `dir`, through a
/// repository opened afresh, so an object store opened before cannot answer:
/// the error text where gix cannot.
fn the_file_as_gix_reads_it(dir: &Path) -> Result<String, String> {
	GitRepo::require(dir)
		.and_then(|repo| repo.show_blob("HEAD:file.txt", None))
		.map(|shown| String::from_utf8_lossy(&shown.bytes).into_owned())
		.map_err(|err| err.to_string())
}

/// A detached tree as
/// `a_detached_worktree_reads_its_objects_through_the_source` makes it: the
/// source checkout, and the linked tree detached from it.
fn a_detached_tree(temp: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
	let source = temp.join("source");
	a_checkout(&source);
	git_in(&source, &["worktree", "add", "-q", "--detach", "../linked"]);
	let linked = temp.join("linked");
	assert_eq!(detach_git_dir(&linked, &source.join(".git")).unwrap(), DetachGitDirResult::Detached);
	(source, linked)
}

/// A linked worktree git added is detached from its source. Git must still
/// read the commit's file in it, through the alternates the detach wrote. The
/// controls: git reads the same file in the linked tree before the detach;
/// on Windows the alternates hold the verbatim `\\?\` spelling this row is
/// about; and with the alternates emptied git cannot read the file, so the
/// objects it reads come through them alone.
#[test]
fn a_detached_worktree_reads_its_objects_through_the_source() {
	let temp = tempfile::tempdir().unwrap();
	let source = temp.path().join("source");
	a_checkout(&source);
	git_in(&source, &["worktree", "add", "-q", "--detach", "../linked"]);
	let linked = temp.path().join("linked");
	assert_eq!(
		the_file_as_git_reads_it(&linked).as_deref(),
		Ok("content\n"),
		"control: git reads the file in the linked tree"
	);

	assert_eq!(detach_git_dir(&linked, &source.join(".git")).unwrap(), DetachGitDirResult::Detached);
	let file = linked.join(".git/objects/info/alternates");
	let alternates = fs::read_to_string(&file).unwrap();
	println!("alternates: {alternates:?}");
	assert!(
		!cfg!(windows) || alternates.starts_with(r"\\?\"),
		"control: on Windows the alternates are written verbatim: {alternates:?}"
	);
	assert_eq!(
		the_file_as_git_reads_it(&linked).as_deref(),
		Ok("content\n"),
		"git cannot read the detached tree's objects through the alternates it was given: \
		 {alternates:?}"
	);

	fs::write(&file, "").unwrap();
	let without = the_file_as_git_reads_it(&linked);
	fs::write(&file, &alternates).unwrap();
	assert!(
		without.is_err(),
		"control: git read the objects with the alternates emptied: {without:?}"
	);
	assert_eq!(
		the_file_as_git_reads_it(&linked).as_deref(),
		Ok("content\n"),
		"control: git reads the file again with the alternates restored"
	);
}

/// The gix side of the row above: `GitRepo` reads the detached tree's file
/// through the alternates the detach wrote. The controls: on Windows the
/// alternates hold the verbatim `\\?\` spelling; with them emptied gix cannot
/// read the file, so the objects it reads come through them alone; and gix
/// reads it again with them restored.
#[test]
fn gix_reads_a_detached_worktrees_objects_through_the_source() {
	let temp = tempfile::tempdir().unwrap();
	let (_source, linked) = a_detached_tree(temp.path());
	let file = linked.join(".git/objects/info/alternates");
	let alternates = fs::read_to_string(&file).unwrap();
	println!("alternates: {alternates:?}");
	assert!(
		!cfg!(windows) || alternates.starts_with(r"\\?\"),
		"control: on Windows the alternates are written verbatim: {alternates:?}"
	);
	assert_eq!(
		the_file_as_gix_reads_it(&linked).as_deref(),
		Ok("content\n"),
		"gix cannot read the detached tree's objects through the alternates it was given: \
		 {alternates:?}"
	);

	fs::write(&file, "").unwrap();
	let without = the_file_as_gix_reads_it(&linked);
	fs::write(&file, &alternates).unwrap();
	assert!(
		without.is_err(),
		"control: gix read the objects with the alternates emptied: {without:?}"
	);
	assert_eq!(
		the_file_as_gix_reads_it(&linked).as_deref(),
		Ok("content\n"),
		"control: gix reads the file again with the alternates restored"
	);
}
