//! A `worktree add` that fails leaves what `git worktree add` leaves when it
//! fails: no tree, no registration and no lock.

mod common;

use std::{
	fs,
	path::{Path, PathBuf},
	process::Command,
};

use omp_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};
use tempfile::TempDir;

fn git_output(dir: &Path, args: &[&str]) -> std::process::Output {
	Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.unwrap()
}

fn git(dir: &Path, args: &[&str]) -> String {
	let output = git_output(dir, args);
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	String::from_utf8(output.stdout)
		.unwrap()
		.trim_end()
		.to_owned()
}

/// A repository at `B` whose parent commit `A` holds `blob.txt` = `v1`, with
/// that blob's object deleted: checking out `A` fails, as it does in a partial
/// clone whose blobs were never fetched. Returns the temp dir, the source, the
/// repository and `A`.
fn fixture() -> (TempDir, PathBuf, GitRepo, String) {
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
	] {
		git(&source, &["config", key, value]);
	}
	fs::write(source.join("a.txt"), "tracked\n").unwrap();
	fs::write(source.join("blob.txt"), "v1\n").unwrap();
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "A"]);
	let first = git(&source, &["rev-parse", "HEAD"]);
	let blob = git(&source, &["rev-parse", "HEAD:blob.txt"]);
	fs::write(source.join("blob.txt"), "v2\n").unwrap();
	git(&source, &["commit", "-qam", "B"]);
	let object = source
		.join(".git/objects")
		.join(&blob[..2])
		.join(&blob[2..]);
	fs::remove_file(&object)
		.unwrap_or_else(|err| panic!("the v1 blob is not loose at {}: {err}", object.display()));
	let repo = GitRepo::require(&source).unwrap();
	(temp, source, repo, first)
}

/// The registrations under `.git/worktrees`, by name.
fn registrations(source: &Path) -> Vec<String> {
	let Ok(entries) = fs::read_dir(source.join(".git/worktrees")) else {
		return Vec::new();
	};
	let mut names: Vec<String> = entries
		.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
		.collect();
	names.sort();
	names
}

/// Whether a clone backend works on the filesystem holding `root`.
fn clone_works_on(root: &Path) -> bool {
	let source = root.join("clone-probe-source");
	let target = root.join("clone-probe-target");
	fs::create_dir_all(&source).unwrap();
	fs::write(source.join("file"), "probe\n").unwrap();
	let works = omp_iso::clone_candidates(None).into_iter().any(|kind| {
		let _ = fs::remove_dir_all(&target);
		omp_iso::backend(kind)
			.clone_tree(&source, &target, &omp_iso::CloneExclusions::default())
			.is_ok()
	});
	fs::remove_dir_all(source).unwrap();
	let _ = fs::remove_dir_all(target);
	works
}

/// Control: git's own add of the same commit fails and leaves nothing, with a
/// lock asked for or not.
#[test]
fn git_leaves_nothing_when_the_same_add_fails() {
	let locks: [&[&str]; 2] = [&["--lock", "--reason", "in use"], &[]];
	for lock in locks {
		let (temp, source, _repo, first) = fixture();
		let target = temp.path().join("by-git");
		let mut args = vec!["worktree", "add", "-q", "--detach"];
		args.extend_from_slice(lock);
		args.extend([target.to_str().unwrap(), first.as_str()]);
		let output = git_output(&source, &args);
		assert!(
			!output.status.success(),
			"{lock:?}: git's add of the commit with a missing blob succeeded"
		);
		assert!(!target.exists(), "{lock:?}: git left {}", target.display());
		assert_eq!(registrations(&source), Vec::<String>::new(), "{lock:?}: git left a registration");
	}
}

/// A failed checkout, on the ordinary path and after a failed clone attempt,
/// leaves no tree, no registration and no lock, with a lock asked for or not.
#[test]
fn a_failed_add_leaves_no_tree_and_no_registration() {
	for clone in [WorktreeClone::Off, WorktreeClone::Auto] {
		for lock in [Some("in use"), None] {
			let (temp, source, repo, first) = fixture();
			if clone != WorktreeClone::Off && !clone_works_on(temp.path()) {
				eprintln!("SKIP: no working clone backend on this filesystem ({clone:?} case)");
				continue;
			}
			let target = temp.path().join("target");
			let result = repo.worktree_add(&target, &first, WorktreeAddOptions {
				detach: true,
				clone,
				keep_changes: false,
				lock: lock.map(str::to_owned),
			});
			assert!(
				result.is_err(),
				"{clone:?} {lock:?}: the add of a commit with a missing blob succeeded"
			);
			assert!(!target.exists(), "{clone:?} {lock:?}: the failed add left {}", target.display());
			assert_eq!(
				registrations(&source),
				Vec::<String>::new(),
				"{clone:?} {lock:?}: the failed add left a registration:\n{}",
				git(&source, &["worktree", "list", "--porcelain"])
			);
		}
	}
}

/// A failed add into an empty directory that was already there leaves the
/// directory, empty, as it found it.
#[test]
fn a_failed_add_into_an_existing_empty_directory_leaves_it_empty() {
	let (temp, source, repo, first) = fixture();
	let target = temp.path().join("target");
	fs::create_dir(&target).unwrap();
	let result = repo.worktree_add(&target, &first, WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Off,
		keep_changes: false,
		lock:         Some("in use".to_owned()),
	});
	assert!(result.is_err());
	assert_eq!(fs::read_dir(&target).map(|entries| entries.count()).ok(), Some(0));
	assert_eq!(registrations(&source), Vec::<String>::new());
}

/// A clone copies the source root's mode onto the tree. From a source whose
/// root is 0500 and holds nothing but `.git`, the clone leaves the tree
/// unwritable and its add fails; the plain checkout that follows still gets
/// a tree it can write.
#[cfg(unix)]
#[test]
fn a_failed_clone_leaves_the_checkout_a_writable_tree() {
	use std::os::unix::fs::PermissionsExt;
	let temp = tempfile::tempdir().unwrap();
	if !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return;
	}
	let source = temp.path().join("source");
	fs::create_dir(&source).unwrap();
	git(&source, &["init", "-q", "-b", "main"]);
	for (key, value) in
		[("user.name", "Test"), ("user.email", "test@example.com"), ("commit.gpgsign", "false")]
	{
		git(&source, &["config", key, value]);
	}
	git(&source, &["commit", "-q", "--allow-empty", "-m", "empty"]);
	git(&source, &["read-tree", "HEAD"]);
	let repo = GitRepo::require(&source).unwrap();
	fs::set_permissions(&source, fs::Permissions::from_mode(0o500)).unwrap();
	if fs::write(source.join("probe"), "").is_ok() {
		fs::set_permissions(&source, fs::Permissions::from_mode(0o755)).unwrap();
		eprintln!("SKIP: running as root, where a 0500 directory is still writable");
		return;
	}
	let target = temp.path().join("target");
	let result = repo.worktree_add(&target, "HEAD", WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Auto,
		keep_changes: false,
		lock:         None,
	});
	fs::set_permissions(&source, fs::Permissions::from_mode(0o755)).unwrap();
	let result = result.unwrap_or_else(|err| panic!("the add failed: {err}"));
	assert!(target.join(".git").is_file(), "{result:?}");
	assert_eq!(git(&target, &["rev-parse", "HEAD"]), git(&source, &["rev-parse", "HEAD"]));
}

/// An add into an empty directory the user can write but does not own (a
/// mount point, or one in a directory owned by root) succeeds, as git's does:
/// where a clone attempt fails, the directory keeps its mode, and only its
/// owner may change a mode, even to the same value.
///
/// It needs such a directory, which a test run as an unprivileged user cannot
/// make: the builds Job makes one as root and names it in
/// `PI_VCS_TEST_FOREIGN_EMPTY_DIR`. Run with `--ignored`.
#[cfg(unix)]
#[test]
#[ignore = "needs an empty directory owned by another user: PI_VCS_TEST_FOREIGN_EMPTY_DIR"]
fn an_add_into_an_empty_directory_someone_else_owns_succeeds() {
	use std::os::unix::fs::MetadataExt;
	let target = PathBuf::from(
		std::env::var("PI_VCS_TEST_FOREIGN_EMPTY_DIR")
			.expect("PI_VCS_TEST_FOREIGN_EMPTY_DIR names an empty directory owned by another user"),
	);
	// SAFETY: `geteuid` takes nothing and cannot fail.
	let me = unsafe { libc::geteuid() };
	let meta = fs::metadata(&target).unwrap();
	assert_ne!(meta.uid(), me, "{} is owned by this user", target.display());
	assert_eq!(fs::read_dir(&target).unwrap().count(), 0, "{} is not empty", target.display());
	let mode = meta.mode() & 0o7777;
	let temp = tempfile::tempdir().unwrap();
	let source = temp.path().join("source");
	fs::create_dir(&source).unwrap();
	git(&source, &["init", "-q", "-b", "main"]);
	for (key, value) in
		[("user.name", "Test"), ("user.email", "test@example.com"), ("commit.gpgsign", "false")]
	{
		git(&source, &["config", key, value]);
	}
	fs::write(source.join("a.txt"), "tracked\n").unwrap();
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "A"]);
	let repo = GitRepo::require(&source).unwrap();
	let result = repo
		.worktree_add(&target, "HEAD", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Auto,
			keep_changes: false,
			lock:         None,
		})
		.unwrap_or_else(|err| panic!("the add into {} failed: {err}", target.display()));
	eprintln!("cloned_with={:?} clone_error={:?}", result.cloned_with, result.clone_error);
	assert_eq!(fs::read_to_string(target.join("a.txt")).unwrap(), "tracked\n");
	let after = fs::metadata(&target).unwrap();
	assert_eq!((after.ino(), after.mode() & 0o7777), (meta.ino(), mode), "the directory changed");
}

/// Whether `path` is a symbolic link, whatever it leads to.
#[cfg(unix)]
fn is_link(path: &Path) -> bool {
	fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// A link at the destination that leads to nothing is the caller's, and
/// `Path::exists` reads it as absent: the add is refused and the link stays.
/// The control: git's own add refuses the same link and keeps it.
#[cfg(unix)]
#[test]
fn a_destination_holding_a_dangling_link_is_refused_and_the_link_stays() {
	let (temp, source, repo, _first) = fixture();
	let by_git = temp.path().join("by-git");
	std::os::unix::fs::symlink(temp.path().join("nowhere-for-git"), &by_git).unwrap();
	let output =
		git_output(&source, &["worktree", "add", "-q", "--detach", by_git.to_str().unwrap(), "HEAD"]);
	assert!(!output.status.success(), "control: git added a tree through a link to nothing");
	assert!(is_link(&by_git), "control: git's refused add removed the link");

	let link = temp.path().join("link");
	std::os::unix::fs::symlink(temp.path().join("nowhere"), &link).unwrap();
	let result = repo.worktree_add(&link, "HEAD", WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Off,
		keep_changes: false,
		lock:         None,
	});
	assert!(
		is_link(&link),
		"the refused add removed the link that was there: {:?}",
		result.as_ref().err()
	);
	assert!(result.is_err(), "the add went through a link to nothing");
	assert_eq!(registrations(&source), Vec::<String>::new(), "the refused add left a registration");
}

/// A failed add through a link to an empty directory keeps the link, and the
/// directory behind it, empty, as a failed add keeps an empty directory that
/// was there. The control: git's own failed add through such a link keeps it.
#[cfg(unix)]
#[test]
fn a_failed_add_through_a_link_to_an_empty_directory_keeps_the_link() {
	let (temp, source, repo, first) = fixture();
	let git_dir = temp.path().join("empty-for-git");
	fs::create_dir(&git_dir).unwrap();
	let by_git = temp.path().join("by-git");
	std::os::unix::fs::symlink(&git_dir, &by_git).unwrap();
	let output =
		git_output(&source, &["worktree", "add", "-q", "--detach", by_git.to_str().unwrap(), &first]);
	assert!(
		!output.status.success(),
		"control: git's add of the commit with a missing blob succeeded"
	);
	assert!(is_link(&by_git), "control: git's failed add removed the link");
	assert!(git_dir.is_dir(), "control: git's failed add removed the directory behind the link");

	let dir = temp.path().join("empty");
	fs::create_dir(&dir).unwrap();
	let link = temp.path().join("link");
	std::os::unix::fs::symlink(&dir, &link).unwrap();
	let result = repo.worktree_add(&link, &first, WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Off,
		keep_changes: false,
		lock:         Some("in use".to_owned()),
	});
	assert!(result.is_err(), "the add of a commit with a missing blob succeeded");
	assert!(is_link(&link), "the failed add removed the link that was there");
	assert!(dir.is_dir(), "the failed add removed the directory behind the link");
	// Off Linux the add holds no directory behind a link, so what it wrote
	// stays there.
	#[cfg(target_os = "linux")]
	assert_eq!(
		fs::read_dir(&dir).map(|entries| entries.count()).ok(),
		Some(0),
		"the failed add left something in the directory behind the link"
	);
	assert_eq!(registrations(&source), Vec::<String>::new(), "the failed add left a registration");
}

/// A clone backend puts a directory of its own at the destination, so an
/// add that asks for a clone and fails through a link to an empty directory
/// must still keep the link, and the directory behind it, empty. The
/// control: the add failed.
#[cfg(target_os = "linux")]
#[test]
fn a_failed_add_through_a_link_with_a_clone_asked_for_keeps_the_link() {
	for clone in [WorktreeClone::Auto, WorktreeClone::Prefer(omp_iso::BackendKind::LinuxReflink)] {
		let (temp, source, repo, first) = fixture();
		let dir = temp.path().join("empty");
		fs::create_dir(&dir).unwrap();
		let link = temp.path().join("link");
		std::os::unix::fs::symlink(&dir, &link).unwrap();
		let result = repo.worktree_add(&link, &first, WorktreeAddOptions {
			detach: true,
			clone,
			keep_changes: false,
			lock: None,
		});
		assert!(
			result.is_err(),
			"{clone:?}: control: the add of a commit with a missing blob succeeded"
		);
		assert!(is_link(&link), "{clone:?}: the failed add removed the link that was there");
		assert_eq!(
			fs::read_dir(&dir).map(|entries| entries.count()).ok(),
			Some(0),
			"{clone:?}: the failed add removed the directory behind the link, or left something in it"
		);
		assert_eq!(
			registrations(&source),
			Vec::<String>::new(),
			"{clone:?}: a registration was left"
		);
	}
}

/// A failed add through a link empties only the directory the link led to
/// when the add began. Here a checkout filter turns the link to another
/// directory of the caller's and fails; that directory and its file stay.
/// The control: the filter ran.
#[cfg(target_os = "linux")]
#[test]
fn a_failed_add_never_empties_a_directory_the_link_was_turned_to() {
	let (temp, source, repo, _first) = fixture();
	fs::write(source.join(".gitattributes"), "a.txt filter=swap\n").unwrap();
	git(&source, &["add", ".gitattributes"]);
	git(&source, &["commit", "-qm", "C"]);
	let initial = temp.path().join("initial-empty");
	let other = temp.path().join("other");
	let link = temp.path().join("link");
	let replacement = temp.path().join("replacement");
	let witness = temp.path().join("filter-ran");
	fs::create_dir(&initial).unwrap();
	fs::create_dir(&other).unwrap();
	fs::write(other.join("keep.txt"), "the caller's file\n").unwrap();
	std::os::unix::fs::symlink(&initial, &link).unwrap();
	std::os::unix::fs::symlink(&other, &replacement).unwrap();
	let smudge = format!(
		"mv -Tf '{}' '{}' && printf ran > '{}'; exit 9",
		replacement.display(),
		link.display(),
		witness.display()
	);
	git(&source, &["config", "filter.swap.smudge", &smudge]);
	git(&source, &["config", "filter.swap.required", "true"]);
	let result = repo.worktree_add(&link, "HEAD", WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Off,
		keep_changes: false,
		lock:         None,
	});
	assert!(result.is_err(), "the add through a failing filter succeeded");
	assert_eq!(fs::read_to_string(&witness).ok().as_deref(), Some("ran"), "control: the filter ran");
	assert_eq!(
		fs::read_to_string(other.join("keep.txt")).ok().as_deref(),
		Some("the caller's file\n"),
		"the failed add emptied the directory the link was turned to"
	);
}

/// A failed add through a link empties only the directory the link led to
/// when the add began, wherever that directory is by then. Here a checkout
/// filter renames that directory away, moves another directory of the
/// caller's, holding a file, to its old path, leaves the link as it is or
/// turns it to a third directory, and fails. The directory at the old path
/// keeps its file, the link stays, and the directory the add began in is
/// left empty. The controls: the filter ran, and each directory is where the
/// filter put it.
///
/// The checkout starts the filter before it opens the entry's file, and an
/// open that fails ends the add at once, while the filter still runs. An open
/// between the filter's first two moves finds no directory at the old path:
/// the add then ends before the filter has written its witness or made its
/// last moves. So the filter first writes more output than a pipe holds,
/// which it gets past only once the checkout reads that output, after the
/// open: the moves always come after the open, and the add ends only after
/// the filter has exited.
#[cfg(target_os = "linux")]
#[test]
fn a_failed_add_never_empties_a_directory_moved_to_the_old_path() {
	use std::os::unix::fs::MetadataExt;
	for turned in [false, true] {
		let (temp, source, repo, _first) = fixture();
		fs::write(source.join(".gitattributes"), "a.txt filter=swap\n").unwrap();
		git(&source, &["add", ".gitattributes"]);
		git(&source, &["commit", "-qm", "C"]);
		let initial = temp.path().join("initial-empty");
		let moved = temp.path().join("initial-moved");
		let other = temp.path().join("other");
		let elsewhere = temp.path().join("elsewhere");
		let link = temp.path().join("link");
		let replacement = temp.path().join("replacement");
		let witness = temp.path().join("filter-ran");
		for dir in [&initial, &other, &elsewhere] {
			fs::create_dir(dir).unwrap();
		}
		fs::write(other.join("keep.txt"), "the caller's file\n").unwrap();
		let initial_inode = fs::metadata(&initial).unwrap().ino();
		let other_inode = fs::metadata(&other).unwrap().ino();
		std::os::unix::fs::symlink(&initial, &link).unwrap();
		std::os::unix::fs::symlink(&elsewhere, &replacement).unwrap();
		let turn = if turned {
			format!("mv -Tf '{}' '{}' && ", replacement.display(), link.display())
		} else {
			String::new()
		};
		// Twice the most an unprivileged process may ask a pipe to hold
		// (`/proc/sys/fs/pipe-max-size`, 1 MiB by default; a pipe holds 64 KiB
		// unless asked): the write ends only once the checkout reads.
		let fill = 2 << 20;
		let smudge = format!(
			"head -c {fill} /dev/zero && mv -T '{}' '{}' && mv -T '{}' '{}' && {turn}printf ran > \
			 '{}'; exit 9",
			initial.display(),
			moved.display(),
			other.display(),
			initial.display(),
			witness.display()
		);
		git(&source, &["config", "filter.swap.smudge", &smudge]);
		git(&source, &["config", "filter.swap.required", "true"]);
		let err = match repo.worktree_add(&link, "HEAD", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Off,
			keep_changes: false,
			lock:         None,
		}) {
			Ok(added) => {
				panic!("turned {turned}: the add through a failing filter succeeded: {added:?}")
			},
			Err(err) => err,
		};
		assert_eq!(
			fs::read_to_string(&witness).ok().as_deref(),
			Some("ran"),
			"turned {turned}: control: the filter ran (the add failed with: {err})"
		);
		assert_eq!(
			fs::symlink_metadata(&initial).map(|meta| meta.ino()).ok(),
			Some(other_inode),
			"turned {turned}: control: the other directory is not at the old path"
		);
		assert_eq!(
			fs::symlink_metadata(&moved).map(|meta| meta.ino()).ok(),
			Some(initial_inode),
			"turned {turned}: control: the directory the add began in was not moved away"
		);
		assert_eq!(
			fs::read_to_string(initial.join("keep.txt")).ok().as_deref(),
			Some("the caller's file\n"),
			"turned {turned}: the failed add emptied the directory moved to the old path"
		);
		assert!(is_link(&link), "turned {turned}: the failed add removed the link that was there");
		assert_eq!(
			fs::read_dir(&moved).map(|entries| entries.count()).ok(),
			Some(0),
			"turned {turned}: the failed add left what it wrote in the directory it began in"
		);
	}
}
