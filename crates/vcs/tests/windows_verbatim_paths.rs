//! Windows rows for the verbatim `\\?\C:\…` spelling. `fs::canonicalize`
//! answers in that spelling on Windows, and Git for Windows cannot open a
//! path written in it. A path this crate resolves or is given in that
//! spelling must reach git in a spelling git opens, where one names the
//! same file, and must be refused where none does.
#![cfg(windows)]

use std::{fs, path::Path, process::Command};

use omp_vcs::{
	git::{GitRepo, clone, discover_info},
	types::{CloneOptions, WorktreeAddOptions, WorktreeClone},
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

fn is_verbatim(path: &Path) -> bool {
	path.as_os_str().to_string_lossy().starts_with(r"\\?\")
}

/// `dir`'s verbatim spelling, as `fs::canonicalize` gives it.
fn verbatim(dir: &Path) -> std::path::PathBuf {
	let verbatim = fs::canonicalize(dir).unwrap();
	assert!(
		is_verbatim(&verbatim),
		"canonicalize answers the verbatim spelling: {}",
		verbatim.display()
	);
	verbatim
}

/// A checkout with one commit at `dir`.
fn a_checkout(dir: &Path) {
	fs::create_dir_all(dir).unwrap();
	git_in(dir, &["init", "-q", "-b", "main"]);
	git_in(dir, &["config", "user.name", "Test"]);
	git_in(dir, &["config", "user.email", "test@example.com"]);
	git_in(dir, &["config", "commit.gpgsign", "false"]);
	git_in(dir, &["commit", "-q", "--allow-empty", "-m", "base"]);
}

/// A repository with one commit at `dir/source`, and the URL a clone reads
/// it by.
fn a_source_repository(dir: &Path) -> String {
	let source = dir.join("source");
	a_checkout(&source);
	source
		.to_str()
		.expect("the temporary directory is Unicode text")
		.replace('\\', "/")
}

fn block_on<F: Future>(future: F) -> F::Output {
	tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.unwrap()
		.block_on(future)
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

const fn options() -> WorktreeAddOptions {
	WorktreeAddOptions { detach: true, clone: WorktreeClone::Off, keep_changes: false }
}

/// The text of `git worktree list --porcelain` in `root`.
fn listed(root: &Path) -> String {
	String::from_utf8_lossy(&git_out(root, &["worktree", "list", "--porcelain"]).stdout).into_owned()
}

/// A junction into a checkout's subdirectory: the spelled parents hold no
/// `.git`, so discovery answers with the real path, which every git call of
/// the repository then reads. It must be a path git opens, not
/// `fs::canonicalize`'s verbatim one. The control: the checkout itself is
/// answered as spelled.
#[test]
fn discovery_through_a_junction_answers_a_path_git_accepts() {
	let temp = tempfile::tempdir().unwrap();
	let repo = temp.path().join("monorepo");
	let target = repo.join("projects").join("app");
	a_checkout(&repo);
	fs::create_dir_all(&target).unwrap();
	let direct = discover_info(&repo)
		.unwrap()
		.expect("control: the checkout");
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
	assert!(
		!is_verbatim(&info.repo_root) && !is_verbatim(&info.common_dir),
		"discovery answered the verbatim spelling git cannot open: {} (common dir {})",
		info.repo_root.display(),
		info.common_dir.display()
	);
	let shown = git_out(&info.repo_root, &["rev-parse", "--show-toplevel"]);
	assert!(
		shown.status.success(),
		"git in the discovered root: {}",
		String::from_utf8_lossy(&shown.stderr)
	);
}

/// A worktree added from a checkout reached through a junction is
/// registered under the common directory discovery answered. Git must be
/// able to open the new tree. The control: the same add from the checkout
/// reached as spelled.
#[test]
fn a_worktree_added_through_a_junction_opens_in_git() {
	let temp = tempfile::tempdir().unwrap();
	let repo = temp.path().join("monorepo");
	let target = repo.join("projects").join("app");
	a_checkout(&repo);
	fs::create_dir_all(&target).unwrap();

	let control = temp.path().join("direct-linked");
	GitRepo::require(&repo)
		.unwrap()
		.worktree_add(&control, "main", options())
		.expect("control: an add from the checkout as spelled");
	let opened = git_out(&control, &["rev-parse", "--show-toplevel"]);
	assert!(
		opened.status.success(),
		"control: git in the tree: {}",
		String::from_utf8_lossy(&opened.stderr)
	);

	let link = temp.path().join("app");
	junction(&link, &target);
	let through = temp.path().join("junction-linked");
	let added = GitRepo::require(&link)
		.unwrap()
		.worktree_add(&through, "main", options());
	assert!(
		added.is_ok(),
		"an add from the checkout reached through a junction failed: {:?}",
		added.err()
	);
	let pointer = fs::read_to_string(through.join(".git")).unwrap();
	let opened = git_out(&through, &["rev-parse", "--show-toplevel"]);
	assert!(
		opened.status.success(),
		"git cannot open the tree added through a junction ({}): {}",
		pointer.trim_end(),
		String::from_utf8_lossy(&opened.stderr)
	);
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

	let target = verbatim(temp.path()).join("clone");
	let result = block_on(clone(&url, &target, &CloneOptions::default(), None));
	assert!(result.is_ok(), "a clone into an ordinary verbatim target failed: {result:?}");
	assert!(target.join(".git").is_dir(), "the clone left no checkout at {}", target.display());
}

/// A worktree destination spelled verbatim must be registered in a spelling
/// git opens. The control: a plain destination.
#[test]
fn worktree_add_takes_an_ordinary_verbatim_destination() {
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().join("repo");
	a_checkout(&root);
	let repo = GitRepo::require(&root).unwrap();
	let plain = temp.path().join("plain-linked");
	let control = repo.worktree_add(&plain, "main", options());
	assert!(control.is_ok(), "control: an add at a plain destination: {:?}", control.err());
	assert!(
		git_out(&plain, &["rev-parse", "--show-toplevel"])
			.status
			.success(),
		"control: git in the plain tree"
	);

	let destination = verbatim(temp.path()).join("linked");
	let added = repo.worktree_add(&destination, "main", options());
	let listed = listed(&root);
	assert!(added.is_ok(), "an add at an ordinary verbatim destination failed: {:?}", added.err());
	assert!(
		!listed.contains("//?/") && !listed.contains(r"\\?\"),
		"the registration holds the verbatim spelling git cannot open: {listed}"
	);
	let opened = git_out(&temp.path().join("linked"), &["rev-parse", "--show-toplevel"]);
	assert!(
		opened.status.success(),
		"git cannot open the added tree: {}",
		String::from_utf8_lossy(&opened.stderr)
	);
}

/// Before Windows 11, `COM¹`, `LPT²` and the rest, as the last component of
/// a plain path, are the devices COM1 and LPT2, with or without an
/// extension. A verbatim target of that name is an ordinary directory, and
/// its plain spelling is not the same file, so a clone into it must be
/// refused and nothing made there: written for git in the plain spelling,
/// the clone would go to the device. The control: a plain target whose name
/// only begins like one is cloned into.
#[test]
fn a_verbatim_clone_target_named_for_a_superscript_device_is_never_cloned_into() {
	let temp = tempfile::tempdir().unwrap();
	let url = a_source_repository(temp.path());
	let control = temp.path().join("COM\u{b9}-backup");
	block_on(clone(&url, &control, &CloneOptions::default(), None))
		.expect("control: a clone into an ordinary name");
	assert!(control.join(".git").is_dir(), "control: the clone left no checkout");

	let root = verbatim(temp.path());
	let mut taken = Vec::new();
	for leaf in ["COM\u{b9}", "lpt\u{b2}", "COM\u{b3}.txt", "LPT\u{b9} "] {
		let target = root.join(leaf);
		let result = block_on(clone(&url, &target, &CloneOptions::default(), None));
		let plain = temp.path().join(leaf.trim_end_matches(' '));
		if result.is_ok() || target.exists() || plain.exists() {
			taken.push((leaf, result.is_ok()));
		}
	}
	assert!(
		taken.is_empty(),
		"verbatim targets named for a device were cloned into or made: {taken:?}"
	);
}

/// The worktree side of the row above: a verbatim destination named for a
/// device must be refused, and nothing registered or made for it. The
/// control: a plain destination whose name only begins like one.
#[test]
fn a_verbatim_worktree_destination_named_for_a_superscript_device_is_never_registered() {
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().join("repo");
	a_checkout(&root);
	let repo = GitRepo::require(&root).unwrap();
	let control = temp.path().join("LPT\u{b3}-backup");
	repo
		.worktree_add(&control, "main", options())
		.expect("control: an add at an ordinary name");

	let verbatim_root = verbatim(temp.path());
	let mut taken = Vec::new();
	for leaf in ["COM\u{b2}", "lpt\u{b3}.txt"] {
		let destination = verbatim_root.join(leaf);
		let added = repo.worktree_add(&destination, "main", options());
		if added.is_ok() || destination.exists() {
			taken.push((leaf, added.is_ok()));
		}
	}
	let listed = listed(&root);
	assert!(
		taken.is_empty(),
		"verbatim destinations named for a device were added or made: {taken:?}\n{listed}"
	);
	assert_eq!(listed.matches("\nworktree ").count(), 1, "only the control is registered: {listed}");
}
