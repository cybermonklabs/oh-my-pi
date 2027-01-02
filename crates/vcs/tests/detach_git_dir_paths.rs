//! `detach_git_dir` severs a linked worktree from its source repository and
//! deletes the worktree's registration there, however the source's common
//! dir and the worktree are spelled.
//!
//! Git writes a registration's paths resolved, with the drive letter it was
//! given and relative where `--relative-paths` asks. A caller may spell the
//! source through a symlink or a share of the drive. Each row's control shows
//! the spelling is what the row says.

mod common;

use std::{
	fs,
	path::{Path, PathBuf},
	process::Command,
};

use omp_vcs::{DetachGitDirResult, git::detach_git_dir};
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

/// A repository of one commit at `dir`. Git for Windows' system
/// `core.autocrlf=true` is off here, and so is background maintenance.
fn init(dir: &Path) {
	fs::create_dir(dir).unwrap();
	git(dir, &["init", "-q", "-b", "main"]);
	git(dir, &["config", "core.autocrlf", "false"]);
	git(dir, &["config", "maintenance.auto", "false"]);
	git(dir, &[
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.org",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"base",
		"--allow-empty",
	]);
}

/// A repository at `source` and one linked worktree of it at `target`, made
/// by git itself.
struct Fixture {
	temp:   TempDir,
	source: PathBuf,
	target: PathBuf,
	/// The registration, resolved while it is there.
	admin:  PathBuf,
}

impl Fixture {
	/// The fixture, its worktree added with the extra `git worktree add`
	/// arguments `args`.
	fn new(args: &[&str]) -> Self {
		let temp = tempfile::tempdir().unwrap();
		let source = temp.path().join("Long Review Repository");
		init(&source);
		let target = temp.path().join("Linked Worktree");
		let mut add = vec!["worktree", "add", "--detach"];
		add.extend_from_slice(args);
		add.extend([target.to_str().unwrap(), "HEAD"]);
		git(&source, &add);
		let pointer = fs::read_to_string(target.join(".git")).unwrap();
		let admin = Path::new(pointer.strip_prefix("gitdir: ").unwrap().trim_end());
		let admin = fs::canonicalize(target.join(admin)).unwrap();
		assert!(admin.join("HEAD").is_file(), "control: git made no registration");
		Self { temp, source, target, admin }
	}

	/// Detaches the worktree through `tree` and `common`, spellings of
	/// `target` and the source's common dir: the worktree must have a git
	/// dir of its own, and its registration in the source must be gone.
	fn detach(&self, tree: &Path, common: &Path) {
		let detached = detach_git_dir(tree, common);
		assert!(
			matches!(detached, Ok(DetachGitDirResult::Detached)),
			"detach_git_dir({}, {}): {detached:?}",
			tree.display(),
			common.display()
		);
		assert!(self.target.join(".git").is_dir(), "the worktree has no git dir of its own");
		assert!(!self.admin.exists(), "the registration is still there: {}", self.admin.display());
		let listed = git(&self.source, &["worktree", "list", "--porcelain"]);
		assert_eq!(
			listed
				.lines()
				.filter(|line| line.starts_with("worktree "))
				.count(),
			1,
			"{listed}"
		);
	}

	/// Rewrites the worktree's `.git` and its registration's `gitdir` as
	/// paths relative to each other's directory, as git 2.48's
	/// `--relative-paths` writes them; git still opens the worktree.
	fn write_relative_pointers(&self) {
		let root = fs::canonicalize(self.temp.path()).unwrap();
		let tree = root.join(self.target.file_name().unwrap());
		// `to`, as seen from the directory `from`, with `/` (which git reads
		// on every platform); both are under `root`.
		let relative = |from: &Path, to: &Path| {
			let ups = from
				.strip_prefix(&root)
				.unwrap()
				.components()
				.map(|_| "..".to_owned());
			let downs = to
				.strip_prefix(&root)
				.unwrap()
				.components()
				.map(|part| part.as_os_str().to_str().unwrap().to_owned());
			ups.chain(downs).collect::<Vec<_>>().join("/")
		};
		let forward = relative(&tree, &self.admin);
		let back = relative(&self.admin, &tree.join(".git"));
		assert!(forward.starts_with("..") && back.starts_with(".."), "control: {forward}, {back}");
		fs::write(tree.join(".git"), format!("gitdir: {forward}\n")).unwrap();
		fs::write(self.admin.join("gitdir"), format!("{back}\n")).unwrap();
		git(&self.target, &["status", "--porcelain"]);
	}
}

/// Git 2.48's `--relative-paths` writes the registration's `gitdir` relative
/// to the registration, as `worktree.useRelativePaths` makes every add do.
#[test]
fn a_worktree_registered_with_relative_paths() {
	let version = git(Path::new("."), &["version"]);
	let probe = tempfile::tempdir().unwrap();
	init(&probe.path().join("probe"));
	let supported = Command::new("git")
		.arg("-C")
		.arg(probe.path().join("probe"))
		.args(["worktree", "add", "--detach", "--relative-paths", "../linked", "HEAD"])
		.output()
		.unwrap()
		.status
		.success();
	if !supported {
		eprintln!(
			"UNKNOWN: {version} has no `worktree add --relative-paths`; this row tested nothing"
		);
		return;
	}
	let f = Fixture::new(&["--relative-paths"]);
	let back = fs::read_to_string(f.admin.join("gitdir")).unwrap();
	assert!(Path::new(back.trim_end()).is_relative(), "control: the registration names {back:?}");
	f.detach(&f.target, &f.source.join(".git"));
}

/// A worktree whose `.git` and registration name each other by relative
/// paths, written here by hand so that a git older than 2.48 runs the row.
#[test]
fn a_worktree_whose_pointers_are_relative_written_by_hand() {
	let f = Fixture::new(&[]);
	f.write_relative_pointers();
	f.detach(&f.target, &f.source.join(".git"));
}

/// The same worktree reached through a symlink to it: git resolves the `..`
/// of its relative `.git` from where the worktree is, not from the
/// symlink's directory.
#[cfg(unix)]
#[test]
fn a_worktree_with_relative_pointers_reached_through_a_symlink_to_it() {
	let f = Fixture::new(&[]);
	f.write_relative_pointers();
	let links = tempfile::tempdir().unwrap();
	let alias = links.path().join("worktree-alias");
	std::os::unix::fs::symlink(&f.target, &alias).unwrap();
	git(&alias, &["status", "--porcelain"]);
	f.detach(&alias, &f.source.join(".git"));
}

/// The source and the worktree each spelled through a symlink in a parent,
/// while git registered the worktree resolved.
#[cfg(unix)]
#[test]
fn a_symlink_among_the_parents_of_the_source_and_the_worktree() {
	let f = Fixture::new(&[]);
	let links = tempfile::tempdir().unwrap();
	let alias = links.path().join("parent-alias");
	std::os::unix::fs::symlink(f.temp.path(), &alias).unwrap();
	let common = alias.join(f.source.file_name().unwrap()).join(".git");
	let tree = alias.join(f.target.file_name().unwrap());
	assert!(
		common.join("HEAD").is_file() && tree.join(".git").is_file(),
		"control: the alias leads nowhere"
	);
	assert_ne!(
		fs::canonicalize(&common).unwrap(),
		common,
		"control: {common:?} is spelled resolved"
	);
	f.detach(&tree, &common);
}

/// `path`, on a drive, spelled through the drive's local administrative
/// share.
#[cfg(windows)]
fn through_the_share(path: &Path) -> PathBuf {
	let text = path.to_str().unwrap();
	assert_eq!(&text[1..3], ":\\", "control: {} is not on a drive", path.display());
	PathBuf::from(format!(r"\\localhost\{}${}", &text[..1], &text[2..]))
}

/// Whether the share of the fixture's drive is that drive (what the drive
/// spelling writes, the share spelling reads), after saying UNKNOWN where the
/// share is unavailable; and the control that the registration names the
/// drive letter.
#[cfg(windows)]
fn share_is_the_drive(f: &Fixture) -> bool {
	let sentinel = f.temp.path().join("share-control");
	fs::write(&sentinel, "same drive").unwrap();
	match fs::read_to_string(through_the_share(&sentinel)) {
		Ok(read) => assert_eq!(read, "same drive", "control: the share is not the drive"),
		Err(err) => {
			eprintln!(
				"UNKNOWN: the local administrative share is unavailable ({err}); this row tested \
				 nothing"
			);
			return false;
		},
	}
	let registered = fs::read_to_string(f.admin.join("gitdir")).unwrap();
	assert_eq!(
		registered.as_bytes().get(1),
		Some(&b':'),
		"control: the registration names {registered:?}"
	);
	true
}

/// The source's common dir passed through the drive's administrative share,
/// while the worktree's `.git` file and its registration name the drive
/// letter: the registration in the source must go.
#[cfg(windows)]
#[test]
fn windows_a_source_spelled_through_the_share_against_a_drive_registration() {
	let f = Fixture::new(&[]);
	if !share_is_the_drive(&f) {
		return;
	}
	f.detach(&f.target, &through_the_share(&f.source.join(".git")));
}

/// The source's common dir and the worktree both passed through the share:
/// the worktree's `.git` file is then not spelled as its registration names
/// it either.
#[cfg(windows)]
#[test]
fn windows_the_source_and_the_worktree_spelled_through_the_share() {
	let f = Fixture::new(&[]);
	if !share_is_the_drive(&f) {
		return;
	}
	let tree = through_the_share(&f.target);
	assert!(tree.join(".git").is_file(), "control: {tree:?} does not lead to the worktree");
	f.detach(&tree, &through_the_share(&f.source.join(".git")));
}

/// A copy of the worktree whose `.git` is a hard link of the worktree's (as
/// a clone that links files makes it) is detached from the source, and the
/// worktree's registration stays: it names the worktree, not the copy. No
/// comparison of the two `.git` files tells them apart; their directories
/// do.
#[test]
fn a_copy_whose_git_is_a_hard_link_of_the_worktrees_keeps_the_worktrees_registration() {
	let f = Fixture::new(&[]);
	let copy = f.temp.path().join("Linked Copy");
	fs::create_dir(&copy).unwrap();
	fs::hard_link(f.target.join(".git"), copy.join(".git")).unwrap();
	let found = omp_vcs::git::GitRepo::require(&copy).unwrap();
	assert!(
		found.is_linked_worktree() && fs::canonicalize(&found.info().git_dir).unwrap() == f.admin,
		"control: {copy:?} does not look like the linked worktree: {:?}",
		found.info().git_dir
	);
	let detached = detach_git_dir(&copy, &f.source.join(".git"));
	assert!(
		matches!(detached, Ok(DetachGitDirResult::Detached)),
		"detach_git_dir({copy:?}): {detached:?}"
	);
	assert!(copy.join(".git").is_dir(), "the copy has no git dir of its own");
	assert!(f.admin.join("gitdir").is_file(), "the worktree's registration went: {:?}", f.admin);
	assert!(f.target.join(".git").is_file(), "the worktree's .git went");
	git(&f.target, &["status", "--porcelain"]);
}
