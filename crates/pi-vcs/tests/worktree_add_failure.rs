//! A `worktree add` that fails leaves what `git worktree add` leaves when it
//! fails: no tree, no registration and no lock.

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
		// `git commit` starts a detached auto maintenance whose worktree-prune
		// task removes a `worktrees/<id>` directory that has neither `locked` nor
		// `gitdir`, as a worktree add (git's or ours) has for a moment between
		// its `mkdir` and its lock.
		("maintenance.auto", "false"),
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

/// The value of the user extended attribute `name` on `path`, or `None`
/// where there is none.
#[cfg(target_os = "linux")]
fn extended_attribute(path: &std::ffi::CStr, name: &std::ffi::CStr) -> Option<Vec<u8>> {
	let mut value = vec![0_u8; 256];
	// SAFETY: both strings end in NUL, and `value` is live and as long as the
	// length given.
	let read = unsafe {
		libc::getxattr(path.as_ptr(), name.as_ptr(), value.as_mut_ptr().cast(), value.len())
	};
	value.truncate(usize::try_from(read).ok()?);
	Some(value)
}

/// A failed add into an empty directory that was there empties it in place:
/// the directory itself stays, with what the caller kept on it, here a user
/// extended attribute, whether or not a clone was asked for.
#[cfg(target_os = "linux")]
#[test]
fn a_failed_add_keeps_the_directory_that_was_there_and_its_extended_attribute() {
	use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
	let (temp, source, repo, first) = fixture();
	let target = temp.path().join("target");
	fs::create_dir(&target).unwrap();
	let path = std::ffi::CString::new(target.as_os_str().as_bytes()).unwrap();
	let name = c"user.caller-owned";
	let value = b"caller-owned bytes";
	// SAFETY: both strings end in NUL, and `value` is live for the call.
	let set = unsafe {
		libc::setxattr(path.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0)
	};
	assert_eq!(
		set,
		0,
		"UNKNOWN: this filesystem keeps no user extended attribute ({}), so the row cannot see a \
		 directory made again",
		std::io::Error::last_os_error()
	);
	let inode = fs::metadata(&target).unwrap().ino();
	for clone in [WorktreeClone::Off, WorktreeClone::Auto] {
		let result = repo.worktree_add(&target, &first, WorktreeAddOptions {
			detach: true,
			clone,
			keep_changes: false,
			lock: None,
		});
		assert!(result.is_err(), "{clone:?}: the add of a commit with a missing blob succeeded");
		assert_eq!(
			extended_attribute(&path, name).as_deref(),
			Some(&value[..]),
			"{clone:?}: the caller's extended attribute is gone: the directory was made again"
		);
		assert_eq!(
			fs::metadata(&target).unwrap().ino(),
			inode,
			"{clone:?}: the directory was made again"
		);
		assert_eq!(
			fs::read_dir(&target).unwrap().count(),
			0,
			"{clone:?}: the directory was not emptied"
		);
		assert_eq!(
			registrations(&source),
			Vec::<String>::new(),
			"{clone:?}: a registration was left"
		);
	}
}

/// A destination that holds a symbolic link to anything but an empty
/// directory is refused before anything is made, as git refuses it, and the
/// link stays: a dangling one, one to a file, one to a directory that holds
/// something. The control: git's own add refuses the dangling one too.
#[cfg(unix)]
#[test]
fn a_destination_holding_a_link_is_refused_and_the_link_stays() {
	let (temp, source, repo, _first) = fixture();
	fs::create_dir(temp.path().join("full")).unwrap();
	fs::write(temp.path().join("full/theirs.txt"), "theirs\n").unwrap();
	fs::write(temp.path().join("file.txt"), "theirs\n").unwrap();
	for (name, points_to) in
		[("dangling", "missing"), ("to-a-file", "file.txt"), ("to-a-full-directory", "full")]
	{
		let link = temp.path().join(name);
		std::os::unix::fs::symlink(temp.path().join(points_to), &link).unwrap();
		for clone in [WorktreeClone::Off, WorktreeClone::Auto] {
			let refused = repo
				.worktree_add(&link, "HEAD", WorktreeAddOptions {
					detach: true,
					clone,
					keep_changes: false,
					lock: None,
				})
				.expect_err(&format!("{clone:?}: the add into the link {name} succeeded"))
				.to_string();
			assert!(refused.contains("already exists"), "{clone:?} {name}: {refused}");
			assert_eq!(
				fs::read_link(&link).ok(),
				Some(temp.path().join(points_to)),
				"{clone:?}: the refused add removed the link {name}"
			);
		}
	}
	assert_eq!(registrations(&source), Vec::<String>::new(), "a refused add left a registration");
	let dangling = temp.path().join("dangling");
	let by_git =
		git_output(&source, &["worktree", "add", "--detach", dangling.to_str().unwrap(), "HEAD"]);
	assert!(!by_git.status.success(), "control: git's own add into a dangling link succeeded");
	assert!(fs::read_link(&dangling).is_ok(), "control: git's own add removed the dangling link");
}

/// A symbolic link to an empty directory is taken as git takes it: the add
/// writes through it. A failed add leaves the link and the directory it
/// names, empty; an add that succeeds fills that directory and leaves the
/// link a link.
#[cfg(unix)]
#[test]
fn an_add_through_a_link_to_an_empty_directory_keeps_the_link() {
	let (temp, source, repo, first) = fixture();
	let named = temp.path().join("named");
	fs::create_dir(&named).unwrap();
	let link = temp.path().join("link");
	std::os::unix::fs::symlink(&named, &link).unwrap();
	let options = || WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Off,
		keep_changes: false,
		lock:         None,
	};
	let failed = repo.worktree_add(&link, &first, options());
	assert!(failed.is_err(), "the add of a commit with a missing blob succeeded");
	assert_eq!(fs::read_link(&link).ok(), Some(named.clone()), "the failed add removed the link");
	assert_eq!(
		fs::read_dir(&named).unwrap().count(),
		0,
		"the failed add left something in the directory"
	);
	assert_eq!(registrations(&source), Vec::<String>::new(), "the failed add left a registration");

	repo
		.worktree_add(&link, "HEAD", options())
		.unwrap_or_else(|err| panic!("the add through the link failed: {err}"));
	assert_eq!(fs::read_link(&link).ok(), Some(named.clone()), "the add replaced the link");
	assert_eq!(fs::read_to_string(named.join("a.txt")).unwrap(), "tracked\n");
}

/// A destination whose name is not UTF-8 is registered under that name: the
/// registration holds the path's own bytes, and git lists the tree by them,
/// where a lossy rendering would register the sibling ending in U+FFFD. This
/// crate lists it by the same bytes, which it reads back undecoded.
#[cfg(target_os = "linux")]
#[test]
fn a_destination_that_is_not_utf8_is_registered_under_its_own_name() {
	use std::os::unix::ffi::{OsStrExt, OsStringExt};
	let (temp, source, repo, _first) = fixture();
	let target = temp
		.path()
		.join(std::ffi::OsStr::from_bytes(b"linked-\xff"));
	repo
		.worktree_add(&target, "HEAD", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Off,
			keep_changes: false,
			lock:         None,
		})
		.unwrap_or_else(|err| panic!("the add into a name that is not UTF-8 failed: {err}"));
	let gitfile = fs::read(target.join(".git")).unwrap();
	let admin = gitfile
		.strip_prefix(b"gitdir: ")
		.and_then(|rest| rest.strip_suffix(b"\n"))
		.map_or_else(
			|| panic!("the tree's .git is no gitdir pointer: {gitfile:?}"),
			|admin| PathBuf::from(std::ffi::OsString::from_vec(admin.to_vec())),
		);
	let mut expected = target.join(".git").into_os_string().into_vec();
	expected.push(b'\n');
	assert_eq!(
		fs::read(admin.join("gitdir")).unwrap(),
		expected,
		"the registration names another path than the tree"
	);
	let listed = git_output(&source, &["worktree", "list", "--porcelain", "-z"]);
	assert!(listed.status.success(), "{}", String::from_utf8_lossy(&listed.stderr));
	let mut line = b"worktree ".to_vec();
	line.extend(target.as_os_str().as_bytes());
	assert!(
		listed
			.stdout
			.split(|byte| *byte == 0)
			.any(|field| field == line.as_slice()),
		"git does not list the tree by its own name: {:?}",
		String::from_utf8_lossy(&listed.stdout)
	);
	// This crate reads the registration back by the same bytes.
	let entries = repo.worktrees().unwrap();
	assert!(
		entries.iter().any(|entry| entry.path == target),
		"pi-vcs does not list the tree by its own name: {:?}",
		entries.iter().map(|entry| &entry.path).collect::<Vec<_>>()
	);
}

/// Windows: an empty directory that was there, with a named data stream on
/// it, stays with its stream when the add is refused (a parent whose name
/// ends in a dot has no spelling git can be given) and when the add fails
/// (a commit with a missing blob). A dangling link under the dotted parent
/// stays too, where this runner can make one.
#[cfg(windows)]
#[test]
fn a_refused_or_failed_add_keeps_the_directory_that_was_there_and_its_data_stream() {
	const STREAM: &[u8] = b"caller-owned bytes";
	let stream_of = |dir: &Path| {
		let mut stream = dir.as_os_str().to_owned();
		stream.push(":caller-stream");
		PathBuf::from(stream)
	};
	let (temp, source, repo, first) = fixture();
	let root = fs::canonicalize(temp.path()).unwrap();
	let options = || WorktreeAddOptions {
		detach:       true,
		clone:        WorktreeClone::Off,
		keep_changes: false,
		lock:         None,
	};
	// Refused before anything is made: below a missing parent whose name
	// ends in a dot, the add leaves no directory behind.
	let unmade = root.join("missing-parent.");
	let refused = repo
		.worktree_add(&unmade.join("tree"), "HEAD", options())
		.expect_err("an add below a parent whose name ends in a dot was given to git")
		.to_string();
	assert!(refused.contains("cannot be given to git"), "{refused}");
	assert!(unmade.symlink_metadata().is_err(), "the refused add made the parent on the way");

	let parent = root.join("literal-parent.");
	fs::create_dir(&parent).unwrap();
	let refused_into = parent.join("kept");
	let failed_into = root.join("kept");
	for dir in [&refused_into, &failed_into] {
		fs::create_dir(dir).unwrap();
		fs::write(stream_of(dir.as_path()), STREAM).unwrap_or_else(|err| {
			panic!("UNKNOWN: no data stream could be put on {}: {err}", dir.display())
		});
	}

	let refused = repo
		.worktree_add(&refused_into, "HEAD", options())
		.expect_err("an add under a parent whose name ends in a dot was given to git")
		.to_string();
	assert!(refused.contains("cannot be given to git"), "{refused}");
	assert_eq!(
		fs::read(stream_of(refused_into.as_path())).ok().as_deref(),
		Some(STREAM),
		"the refused add removed the directory that was there, or made it again"
	);

	assert!(
		repo.worktree_add(&failed_into, &first, options()).is_err(),
		"the add of a commit with a missing blob succeeded"
	);
	assert_eq!(
		fs::read(stream_of(failed_into.as_path())).ok().as_deref(),
		Some(STREAM),
		"the failed add removed the directory that was there, or made it again"
	);
	assert_eq!(fs::read_dir(&failed_into).unwrap().count(), 0, "the failed add left something");

	let link = parent.join("link");
	if let Err(err) = std::os::windows::fs::symlink_file(root.join("missing"), &link) {
		println!("UNKNOWN: this runner made no symbolic link ({err}); the link was not read");
	} else {
		let refused = repo
			.worktree_add(&link, "HEAD", options())
			.expect_err("an add into a dangling link succeeded")
			.to_string();
		assert!(
			fs::symlink_metadata(&link).is_ok_and(|meta| meta.file_type().is_symlink()),
			"the refused add removed the caller's link: {refused}"
		);
	}
	assert_eq!(registrations(&source), Vec::<String>::new(), "an add left a registration");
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
	// No auto maintenance, as in `fixture`.
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgsign", "false"),
		("maintenance.auto", "false"),
	] {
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
/// the checkout fills it in place, since no clone backend is given a
/// directory that was there, and it keeps its mode, which only its owner may
/// change, even to the same value.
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
	// No auto maintenance, as in `fixture`.
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgsign", "false"),
		("maintenance.auto", "false"),
	] {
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
