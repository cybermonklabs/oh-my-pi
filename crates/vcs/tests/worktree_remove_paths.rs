//! `GitRepo::worktree_remove` removes the linked worktree a path leads to,
//! with its registration, however the repository and the path are spelled;
//! and it refuses a path that does not lead to the root of one of the
//! repository's linked worktrees, deleting nothing.
//!
//! Git writes a registration's paths resolved: through no symlink, with long
//! names, and with the drive letter it was given. Each row spells the
//! repository or the target otherwise, and its control shows the spelling is
//! what the row says.
#![expect(
	clippy::unnecessary_debug_formatting,
	reason = "rows about path spelling show each failing path quoted and escaped"
)]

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

/// A repository of one commit at `dir`.
fn init(dir: &Path) {
	fs::create_dir(dir).unwrap();
	git(dir, &["init", "-q", "-b", "main"]);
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
		assert!(self.source.join(".git/HEAD").is_file(), "the repository is gone: {:?}", self.source);
		assert!(
			self.target.join(".git").is_file(),
			"the checkout's .git file is gone: {:?}",
			self.target
		);
		assert!(self.admin.join("HEAD").is_file(), "the registration is gone: {:?}", self.admin);
		assert!(
			self.admin.join("gitdir").is_file(),
			"the registration names no checkout: {:?}",
			self.admin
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
			"control: {tree:?} does not lead to the linked worktree"
		);
		let removed = repo.worktree_remove(tree, true);
		assert!(
			matches!(removed, Ok(true)),
			"worktree_remove({tree:?}) through {repository:?}: {removed:?}"
		);
		assert!(!self.target.exists(), "the checkout is still there: {:?}", self.target);
		assert!(
			!self.admin.exists(),
			"the registration is still there: {:?}; the repository was opened as {:?}",
			self.admin,
			repo.info().common_dir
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
				panic!("worktree_remove({tree:?}) through {:?}: Ok({removed})", repo.info().common_dir)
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
