//! `GitRepo::worktree_remove` removes the linked worktree a path leads to,
//! with its registration, however the repository and the path are spelled;
//! and it refuses a path that does not lead to the root of one of the
//! repository's linked worktrees, deleting nothing.
//!
//! Git writes a registration's paths resolved: through no symlink, with long
//! names, and with the drive letter it was given. Each row spells the
//! repository or the target otherwise, and its control shows the spelling is
//! what the row says.

mod common;

use std::{
	fs,
	path::{Path, PathBuf},
	process::Command,
};

use omp_vcs::git::GitRepo;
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

/// The registration a linked worktree's `.git` file names, resolved while it
/// is there: a relative one spelled through the checkout would read as gone
/// once the checkout is.
fn admin_of(worktree: &Path) -> PathBuf {
	let pointer = fs::read_to_string(worktree.join(".git")).unwrap();
	let admin = Path::new(pointer.strip_prefix("gitdir: ").unwrap().trim_end());
	fs::canonicalize(worktree.join(admin)).unwrap()
}

/// A repository at `source` and one linked worktree of it at `target`, made
/// by git itself. The names have spaces and are long enough to have short
/// (8.3) names on Windows.
struct Fixture {
	temp:   TempDir,
	source: PathBuf,
	target: PathBuf,
	admin:  PathBuf,
}

impl Fixture {
	fn new() -> Self {
		Self::with_add_args(&[])
	}

	/// The fixture, its worktree added with the extra `git worktree add`
	/// arguments `args`.
	fn with_add_args(args: &[&str]) -> Self {
		let temp = tempfile::tempdir().unwrap();
		let source = temp.path().join("Long Review Repository");
		init(&source);
		let target = temp.path().join("Linked Worktree");
		let mut add = vec!["worktree", "add", "--detach"];
		add.extend_from_slice(args);
		add.extend([target.to_str().unwrap(), "HEAD"]);
		git(&source, &add);
		let admin = admin_of(&target);
		let fixture = Self { temp, source, target, admin };
		fixture.assert_untouched();
		fixture
	}

	/// The worktree and its registration are as git made them: the control
	/// of each row's setup, and the check of each refusal.
	fn assert_untouched(&self) {
		assert!(
			self.source.join(".git/HEAD").is_file(),
			"the repository is gone: {}",
			self.source.display()
		);
		assert!(
			self.target.join(".git").is_file(),
			"the checkout's .git file is gone: {}",
			self.target.display()
		);
		assert!(
			self.admin.join("HEAD").is_file(),
			"the registration is gone: {}",
			self.admin.display()
		);
		assert!(
			self.admin.join("gitdir").is_file(),
			"the registration names no checkout: {}",
			self.admin.display()
		);
		let listed = git(&self.source, &["worktree", "list", "--porcelain"]);
		assert_eq!(
			listed
				.lines()
				.filter(|line| line.starts_with("worktree "))
				.count(),
			2,
			"{listed}"
		);
	}

	/// Removes the worktree through `repository` and `tree`, spellings of
	/// `source` and `target`; the checkout and its registration must be gone.
	fn remove(&self, repository: &Path, tree: &Path) {
		let repo = GitRepo::require(repository).unwrap();
		let linked = GitRepo::require(tree).unwrap();
		assert!(
			linked.is_linked_worktree() && linked.info().git_dir.join("HEAD").is_file(),
			"control: {} does not lead to the linked worktree",
			tree.display()
		);
		let removed = repo.worktree_remove(tree, true);
		assert!(
			matches!(removed, Ok(true)),
			"worktree_remove({}) through {}: {removed:?}",
			tree.display(),
			repository.display()
		);
		assert!(!self.target.exists(), "the checkout is still there: {}", self.target.display());
		assert!(
			!self.admin.exists(),
			"the registration is still there: {}; the repository was opened as {}",
			self.admin.display(),
			repo.info().common_dir.display()
		);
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

	/// `repo.worktree_remove(tree)` must fail, naming `tree`, and delete
	/// nothing.
	fn refuse(&self, repo: &GitRepo, tree: &Path) {
		let err = match repo.worktree_remove(tree, true) {
			Err(err) => err,
			Ok(removed) => {
				panic!(
					"worktree_remove({}) through {}: Ok({removed})",
					tree.display(),
					repo.info().common_dir.display()
				)
			},
		};
		let message = err.to_string();
		assert!(
			message.contains(&tree.display().to_string()),
			"the error names no target: {message}"
		);
		self.assert_untouched();
	}
}

fn with_separator(path: &Path) -> PathBuf {
	let mut text = path.as_os_str().to_os_string();
	text.push(std::path::MAIN_SEPARATOR_STR);
	PathBuf::from(text)
}

#[test]
fn trailing_separators_on_the_repository_and_the_target() {
	let f = Fixture::new();
	let (repository, tree) = (with_separator(&f.source), with_separator(&f.target));
	assert!(
		tree.as_os_str().len() == f.target.as_os_str().len() + 1,
		"control: {tree:?} has no trailing separator"
	);
	f.remove(&repository, &tree);
}

/// Git 2.48's `--relative-paths` writes the registration's `gitdir` relative
/// to the registration, and the checkout's `.git` file relative to it.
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
	let f = Fixture::with_add_args(&["--relative-paths"]);
	let back = fs::read_to_string(f.admin.join("gitdir")).unwrap();
	assert!(Path::new(back.trim_end()).is_relative(), "control: the registration names {back:?}");
	f.remove(&f.source, &f.target);
}

#[cfg(unix)]
#[test]
fn a_symlink_among_the_parents_of_the_repository_and_the_target() {
	let f = Fixture::new();
	let links = tempfile::tempdir().unwrap();
	let alias = links.path().join("parent-alias");
	std::os::unix::fs::symlink(f.temp.path(), &alias).unwrap();
	let repository = alias.join(f.source.file_name().unwrap());
	let opened = GitRepo::require(&repository).unwrap();
	assert!(
		opened.info().common_dir.starts_with(&alias),
		"control: the repository was not opened through the symlink: {:?}",
		opened.info().common_dir
	);
	f.remove(&repository, &alias.join(f.target.file_name().unwrap()));
}

/// A symlink passed as the target leads to the checkout: the checkout and its
/// registration go, and the link stays, as `git worktree remove` leaves it.
#[cfg(unix)]
#[test]
fn a_symlink_passed_as_the_target_removes_the_checkout_it_leads_to() {
	let f = Fixture::new();
	let alias = f.temp.path().join("linked-alias");
	std::os::unix::fs::symlink(&f.target, &alias).unwrap();
	assert!(
		fs::symlink_metadata(&alias)
			.unwrap()
			.file_type()
			.is_symlink(),
		"control: {alias:?} is not a symlink"
	);
	assert!(alias.join(".git").is_file(), "control: {alias:?} does not lead to the checkout");
	f.remove(&f.source, &alias);
	assert!(!f.target.join(".git").exists(), "the checkout's .git file is still there");
	assert!(fs::symlink_metadata(&alias).is_ok(), "the link went too");
}

/// A directory inside a linked worktree is not the worktree: as
/// `git worktree remove` does, it is refused, and nothing is deleted.
#[test]
fn a_directory_inside_a_linked_worktree_is_refused() {
	let f = Fixture::new();
	let inner = f.target.join("inner");
	fs::create_dir(&inner).unwrap();
	fs::write(inner.join("file"), "kept\n").unwrap();
	let found = GitRepo::require(&inner).unwrap();
	assert!(
		found.is_linked_worktree()
			&& fs::canonicalize(found.root()).unwrap() == fs::canonicalize(&f.target).unwrap(),
		"control: {inner:?} is not inside the linked worktree: {:?}",
		found.root()
	);
	f.refuse(&GitRepo::require(&f.source).unwrap(), &inner);
	assert_eq!(fs::read_to_string(inner.join("file")).unwrap(), "kept\n");
}

/// The repository's own checkout is no linked worktree: it is refused, and
/// nothing is deleted.
#[test]
fn the_repositorys_own_checkout_is_refused() {
	let f = Fixture::new();
	let repo = GitRepo::require(&f.source).unwrap();
	assert!(
		!repo.is_linked_worktree() && f.source.join(".git").is_dir(),
		"control: {:?} is not the repository's own checkout",
		f.source
	);
	f.refuse(&repo, &f.source);
}

/// A linked worktree of another repository is not this repository's to
/// remove: it is refused, and nothing of either repository is deleted.
#[test]
fn a_linked_worktree_of_another_repository_is_refused() {
	let f = Fixture::new();
	let other = f.temp.path().join("Other Repository");
	init(&other);
	let repo = GitRepo::require(&other).unwrap();
	let linked = GitRepo::require(&f.target).unwrap();
	assert!(
		linked.is_linked_worktree()
			&& fs::canonicalize(&linked.info().common_dir).unwrap()
				== fs::canonicalize(f.source.join(".git")).unwrap()
			&& fs::canonicalize(&repo.info().common_dir).unwrap()
				!= fs::canonicalize(f.source.join(".git")).unwrap(),
		"control: {:?} is not a linked worktree of the first repository only",
		f.target
	);
	f.refuse(&repo, &f.target);
	assert!(other.join(".git/HEAD").is_file(), "the other repository is gone");
}

/// The kinds of `.git` that make another directory look like the linked
/// worktree: a copy of the worktree's `.git` file, a symlink to it, a hard
/// link of it.
enum Alias {
	Copy,
	#[cfg(unix)]
	Symlink,
	HardLink,
}

/// A directory with data of its own whose `.git` is `alias` of the linked
/// worktree's is not that worktree. `git worktree remove` refuses it, and so
/// must `worktree_remove`, deleting nothing of either.
fn a_directory_with_an_alias_of_the_worktrees_git_is_refused(alias: Alias) {
	let f = Fixture::new();
	let foreign = f.temp.path().join("Foreign Directory");
	fs::create_dir(&foreign).unwrap();
	fs::write(foreign.join("precious"), "unrelated data\n").unwrap();
	let (marker, alias_of) = (foreign.join(".git"), f.target.join(".git"));
	match alias {
		Alias::Copy => drop(fs::copy(&alias_of, &marker).unwrap()),
		#[cfg(unix)]
		Alias::Symlink => std::os::unix::fs::symlink(&alias_of, &marker).unwrap(),
		Alias::HardLink => fs::hard_link(&alias_of, &marker).unwrap(),
	}
	let found = GitRepo::require(&foreign).unwrap();
	assert!(
		found.is_linked_worktree()
			&& fs::canonicalize(&found.info().git_dir).unwrap() == fs::canonicalize(&f.admin).unwrap(),
		"control: {} does not look like the linked worktree: {}",
		foreign.display(),
		found.info().git_dir.display()
	);
	let stock = Command::new("git")
		.arg("-C")
		.arg(&f.source)
		.args(["worktree", "remove", "--force"])
		.arg(&foreign)
		.output()
		.unwrap();
	assert!(!stock.status.success(), "control: git worktree remove took {}", foreign.display());
	f.refuse(&GitRepo::require(&f.source).unwrap(), &foreign);
	assert_eq!(fs::read_to_string(foreign.join("precious")).unwrap(), "unrelated data\n");
	git(&f.target, &["status", "--porcelain"]);
}

#[test]
fn a_directory_whose_git_is_a_copy_of_a_worktrees_is_refused() {
	a_directory_with_an_alias_of_the_worktrees_git_is_refused(Alias::Copy);
}

#[cfg(unix)]
#[test]
fn a_directory_whose_git_is_a_symlink_to_a_worktrees_is_refused() {
	a_directory_with_an_alias_of_the_worktrees_git_is_refused(Alias::Symlink);
}

#[test]
fn a_directory_whose_git_is_a_hard_link_of_a_worktrees_is_refused() {
	a_directory_with_an_alias_of_the_worktrees_git_is_refused(Alias::HardLink);
}

/// A linked worktree under a parent whose name is not UTF-8 is removed: on
/// Unix any bytes name a path, and git writes them as they are.
#[cfg(unix)]
#[test]
fn a_worktree_under_a_parent_whose_name_is_not_utf8() {
	use std::{ffi::OsStr, os::unix::ffi::OsStrExt as _};
	let temp = tempfile::tempdir().unwrap();
	let source = temp.path().join("Repository");
	init(&source);
	let parent = temp.path().join(OsStr::from_bytes(b"parent_\xff"));
	if let Err(err) = fs::create_dir(&parent) {
		eprintln!(
			"UNKNOWN: this file system refuses a name that is not UTF-8 ({err}); this row tested \
			 nothing"
		);
		return;
	}
	let target = parent.join("linked");
	let added = Command::new("git")
		.arg("-C")
		.arg(&source)
		.args(["worktree", "add", "--detach"])
		.arg(&target)
		.arg("HEAD")
		.output()
		.unwrap();
	assert!(added.status.success(), "git worktree add: {}", String::from_utf8_lossy(&added.stderr));
	assert!(target.to_str().is_none(), "control: {target:?} is UTF-8");
	git(&target, &["status", "--porcelain"]);
	let admin = admin_of(&target);
	let removed = GitRepo::require(&source)
		.unwrap()
		.worktree_remove(&target, true);
	assert!(matches!(removed, Ok(true)), "worktree_remove({target:?}): {removed:?}");
	assert!(!target.exists(), "the checkout is still there");
	assert!(!admin.exists(), "the registration is still there: {admin:?}");
}

/// A worktree whose `.git` file and registration name each other by
/// relative paths, written by hand as git 2.48's `--relative-paths` writes
/// them, is removed: git still reads it.
#[test]
fn a_worktree_whose_pointers_are_relative_written_by_hand() {
	let f = Fixture::new();
	let root = fs::canonicalize(f.temp.path()).unwrap();
	let (tree, admin) = (root.join(f.target.file_name().unwrap()), f.admin.clone());
	// `to`, as seen from the directory `from`; both are under `root`.
	let relative = |from: &Path, to: &Path| {
		let mut path = PathBuf::new();
		for _ in from.strip_prefix(&root).unwrap().components() {
			path.push("..");
		}
		path.join(to.strip_prefix(&root).unwrap())
	};
	let forward = relative(&tree, &admin);
	let back = relative(&admin, &tree.join(".git"));
	fs::write(tree.join(".git"), format!("gitdir: {}\n", forward.display())).unwrap();
	fs::write(admin.join("gitdir"), format!("{}\n", back.display())).unwrap();
	git(&f.target, &["status", "--porcelain"]);
	assert!(forward.is_relative() && back.is_relative(), "control: {forward:?}, {back:?}");
	f.remove(&f.source, &f.target);
}

/// A junction passed as the target leads to the checkout: the checkout and
/// its registration go, and the junction stays.
#[cfg(windows)]
#[test]
fn windows_a_junction_passed_as_the_target_removes_the_checkout_it_leads_to() {
	use std::os::windows::fs::MetadataExt as _;
	const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
	let f = Fixture::new();
	let alias = f.temp.path().join("linked-alias");
	let output = Command::new("cmd")
		.args(["/C", "mklink", "/J"])
		.arg(&alias)
		.arg(&f.target)
		.output()
		.unwrap();
	assert!(output.status.success(), "mklink /J: {}", String::from_utf8_lossy(&output.stderr));
	let attributes = fs::symlink_metadata(&alias).unwrap().file_attributes();
	assert!(attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0, "control: {alias:?} is not a junction");
	assert!(alias.join(".git").is_file(), "control: {alias:?} does not lead to the checkout");
	f.remove(&f.source, &alias);
	assert!(!f.target.join(".git").exists(), "the checkout's .git file is still there");
	assert!(fs::symlink_metadata(&alias).is_ok(), "the junction went too");
}

#[cfg(windows)]
#[test]
fn windows_another_case_on_the_repository_and_the_target() {
	let f = Fixture::new();
	let wrong_case = |path: &Path| {
		path.with_file_name(
			path
				.file_name()
				.unwrap()
				.to_str()
				.unwrap()
				.to_ascii_uppercase(),
		)
	};
	let (repository, tree) = (wrong_case(&f.source), wrong_case(&f.target));
	assert!(repository != f.source && tree != f.target, "control: the case did not change");
	assert!(
		repository.join(".git").is_dir() && tree.join(".git").is_file(),
		"control: the volume does not fold case"
	);
	f.remove(&repository, &tree);
}

#[cfg(windows)]
#[test]
fn windows_verbatim_drive_paths() {
	let f = Fixture::new();
	let repository = fs::canonicalize(&f.source).unwrap();
	let tree = fs::canonicalize(&f.target).unwrap();
	assert!(
		repository.to_string_lossy().starts_with(r"\\?\")
			&& tree.to_string_lossy().starts_with(r"\\?\"),
		"control: {repository:?} and {tree:?} are not verbatim"
	);
	f.remove(&repository, &tree);
}

#[cfg(windows)]
#[test]
fn windows_short_names_on_the_repository_and_the_target() {
	use std::os::windows::ffi::{OsStrExt as _, OsStringExt as _};
	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn GetShortPathNameW(long: *const u16, short: *mut u16, capacity: u32) -> u32;
	}
	fn short(path: &Path) -> PathBuf {
		let input: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
		let mut output = vec![0u16; 32768];
		// SAFETY: `input` is NUL-terminated, and `output` is writable for the
		// capacity passed.
		let n = unsafe { GetShortPathNameW(input.as_ptr(), output.as_mut_ptr(), 32768) } as usize;
		assert!(n > 0 && n < output.len(), "GetShortPathNameW failed for {path:?}");
		PathBuf::from(std::ffi::OsString::from_wide(&output[..n]))
	}
	let f = Fixture::new();
	let (repository, tree) = (short(&f.source), short(&f.target));
	let registered = fs::read_to_string(f.admin.join("gitdir")).unwrap();
	if !tree.to_string_lossy().contains('~') || registered.contains('~') {
		eprintln!(
			"UNKNOWN: the volume gave {tree:?} no short name the registration ({registered:?}) \
			 lacks; this row tested nothing"
		);
		return;
	}
	assert!(
		repository.join(".git").is_dir() && tree.join(".git").is_file(),
		"control: the short names do not lead to the repository and the checkout"
	);
	f.remove(&repository, &tree);
}

/// The repository opened through the local drive's administrative share and
/// the target passed through its verbatim UNC form, while git registered the
/// worktree with the drive letter. No resolved spelling matches the two; the
/// same file does.
#[cfg(windows)]
#[test]
fn windows_unc_and_verbatim_unc_against_a_drive_registration() {
	let f = Fixture::new();
	let as_share = |path: &Path| {
		let text = path.to_str().unwrap();
		assert_eq!(&text[1..3], ":\\", "control: {path:?} is not on a drive");
		PathBuf::from(format!(r"\\localhost\{}${}", &text[..1], &text[2..]))
	};
	let repository = as_share(&f.source);
	if let Err(err) = fs::metadata(repository.join(".git")) {
		eprintln!(
			"UNKNOWN: the local administrative share is unavailable ({err}); this row tested nothing"
		);
		return;
	}
	let tree = fs::canonicalize(as_share(&f.target)).unwrap();
	assert!(
		tree.to_string_lossy().starts_with(r"\\?\UNC\"),
		"control: {tree:?} is not verbatim UNC"
	);
	fs::write(f.source.join("share-control"), "same repository").unwrap();
	assert_eq!(
		fs::read_to_string(repository.join("share-control")).unwrap(),
		"same repository",
		"control: the share is not the drive"
	);
	let opened = GitRepo::require(&repository).unwrap();
	assert!(
		opened
			.info()
			.common_dir
			.to_string_lossy()
			.starts_with(r"\\localhost\"),
		"control: the repository was not opened through the share: {:?}",
		opened.info().common_dir
	);
	let registered = fs::read_to_string(f.admin.join("gitdir")).unwrap();
	assert_eq!(
		registered.as_bytes().get(1),
		Some(&b':'),
		"control: the registration names {registered:?}"
	);
	f.remove(&repository, &tree);
}
