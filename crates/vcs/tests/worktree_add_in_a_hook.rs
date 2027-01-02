//! A git hook that runs an omp add during an rcopy isolation start.
//!
//! The start holds the repository's registration lock while its
//! `git worktree add` runs, and the add waits for its hooks:
//! `reference-transaction` (for the new tree's `HEAD`) with every git, and
//! `post-checkout` where a git older than 2.36 runs the whole add under the
//! lock. `GitRepo::worktree_add` writes its registration under the same lock,
//! which is not shared: an add in such a hook that waited for it would wait
//! for ever, and the start with it. It runs under the start's lock instead
//! (`omp_iso::worktree_registration::HOLDER_ENV`).
//!
//! Each row's hook runs an omp add of another worktree of the repository (in
//! a child process of this test binary) while the start runs. Both the start
//! and the add must finish, each with its own registration whole. Unix only:
//! the hook and the `git` that says it is older are shell scripts.
#![cfg(unix)]

mod common;

use std::{
	fs,
	os::unix::fs::PermissionsExt as _,
	path::{Path, PathBuf},
	process::Command,
	sync::mpsc,
	thread,
	time::Duration,
};

use omp_iso::BackendKind;
use omp_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};
use tempfile::TempDir;

/// The repository and the tree of the add [`add_in_a_hook`] runs.
const HOOK_REPO: &str = "OMP_VCS_TEST_HOOK_ADD_REPO";
const HOOK_TREE: &str = "OMP_VCS_TEST_HOOK_ADD_TREE";
/// The source and the tree of the start [`start_in_a_child`] runs.
const CHILD_LOWER: &str = "OMP_VCS_TEST_CHILD_LOWER";
const CHILD_MERGED: &str = "OMP_VCS_TEST_CHILD_MERGED";
/// How long a hook's add waits for the registration lock before it gives up
/// and fails the hook: one that waits for the start's lock would wait for
/// ever, and the start with it.
const ADD_DEADLINE: Duration = Duration::from_secs(30);
/// The shell test of the `reference-transaction` row's hook: it passes only
/// in the `prepared` run of the transaction of the start's own
/// `git worktree add`, the one that creates the new tree's `HEAD`
/// (`<zero id> <commit> HEAD` on the hook's input). The split start's
/// checkout runs the hook too, outside the lock, for the tree's `ORIG_HEAD`,
/// `HEAD` and `AUTO_MERGE`.
const IN_THE_ADDS_HEAD_TRANSACTION: &str = r#"[ "$1" = prepared ] && read -r old new ref && [ "$ref" = HEAD ] && [ -z "$(printf %s "$old" | tr -d 0)" ]"#;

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

/// The registration the linked worktree `tree` names, after checking that
/// it is whole and that git can use the tree.
fn registration_of(tree: &Path) -> PathBuf {
	let pointer = fs::read_to_string(tree.join(".git")).unwrap();
	let admin = PathBuf::from(pointer.trim_end().strip_prefix("gitdir: ").unwrap());
	for file in ["gitdir", "commondir", "HEAD"] {
		let text = fs::read_to_string(admin.join(file))
			.unwrap_or_else(|err| panic!("{}: {err}", admin.join(file).display()));
		assert!(!text.trim().is_empty(), "{}: the registration's {file} is empty", tree.display());
	}
	git(tree, &["status", "--porcelain"]);
	admin
}

/// A repository with one commit and a hook that runs the add of this test
/// binary, once.
struct Fixture {
	temp:   TempDir,
	source: PathBuf,
	/// The tree the hook's add makes.
	hooked: PathBuf,
	/// What the hook wrote: whether it ran under a holder of the registration
	/// lock, and its add's output and exit code.
	log:    PathBuf,
}

impl Fixture {
	/// The fixture, with the hook `hook`, which runs the add the first time
	/// the shell test `when` passes.
	fn new(hook: &str, when: &str) -> Self {
		let temp = tempfile::tempdir().unwrap();
		let source = temp.path().join("source");
		fs::create_dir(&source).unwrap();
		git(&source, &["init", "-q", "-b", "main"]);
		for (key, value) in [
			("user.name", "Test"),
			("user.email", "test@example.org"),
			("commit.gpgsign", "false"),
			("maintenance.auto", "false"),
			("gc.auto", "0"),
			("core.autocrlf", "false"),
		] {
			git(&source, &["config", key, value]);
		}
		fs::write(source.join("a.txt"), "tracked\n").unwrap();
		git(&source, &["add", "."]);
		git(&source, &["commit", "-qm", "base"]);
		let hooked = temp.path().join("hooked");
		let ran = temp.path().join("hook-ran");
		let log = temp.path().join("hook.log");
		let exe = std::env::current_exe().unwrap();
		let script = format!(
			"#!/bin/sh\n{when} || exit 0\nmkdir '{ran}' 2>/dev/null || exit 0\nprintf 'hook %s \
			 holder=%s\\n' \"$(basename \"$0\")\" \"${{OMP_WORKTREE_REGISTRATION_HOLDER:+set}}\" \
			 >>'{log}'\n{HOOK_REPO}='{source}' {HOOK_TREE}='{hooked}' '{exe}' {keep} --exact \
			 add_in_a_hook --ignored --nocapture --test-threads=1 >>'{log}' 2>&1\ncode=$?\nprintf \
			 'add exit %s\\n' \"$code\" >>'{log}'\nexit \"$code\"\n",
			ran = ran.display(),
			log = log.display(),
			source = source.display(),
			hooked = hooked.display(),
			exe = exe.display(),
			keep = common::KEEP_ENV.join(" "),
		);
		let path = source.join(".git").join("hooks").join(hook);
		fs::create_dir_all(path.parent().unwrap()).unwrap();
		fs::write(&path, script).unwrap();
		fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
		Self { temp, source, hooked, log }
	}

	/// The start succeeded, the hook ran its add under the start's lock and
	/// the add finished, and the started tree and the added one are whole
	/// linked worktrees of the source, each with its own registration.
	fn assert_started(&self, started: &str, merged: &Path) {
		let log = fs::read_to_string(&self.log).unwrap_or_default();
		assert_eq!(started, "Ok(())", "the start failed; the hook wrote:\n{log}");
		assert!(log.contains("holder=set"), "the hook ran under no holder of the lock:\n{log}");
		assert!(!log.contains("DEADLOCK"), "{log}");
		assert!(log.contains("add exit 0"), "the hook's add did not finish:\n{log}");
		assert_ne!(
			registration_of(merged),
			registration_of(&self.hooked),
			"the started tree and the added one name one registration"
		);
		let listed = git(&self.source, &["worktree", "list", "--porcelain"]);
		let trees: Vec<PathBuf> = listed
			.lines()
			.filter_map(|line| fs::canonicalize(line.strip_prefix("worktree ")?).ok())
			.collect();
		for tree in [merged, self.hooked.as_path()] {
			let tree = fs::canonicalize(tree).unwrap();
			assert!(trees.contains(&tree), "the source does not list {}:\n{listed}", tree.display());
		}
	}
}

/// The `reference-transaction` hook of the start's own `git worktree add`,
/// which runs while the start holds the registration lock, runs an omp add.
#[test]
fn a_reference_transaction_hook_that_runs_omp_add_during_a_start() {
	let f = Fixture::new("reference-transaction", IN_THE_ADDS_HEAD_TRANSACTION);
	let merged = f.temp.path().join("merged");
	let started = omp_iso::backend(BackendKind::Rcopy).start(&f.source, &merged);
	f.assert_started(&format!("{started:?}"), &merged);
}

/// With a git older than 2.36 (a `git` that says so), the whole add runs
/// under the registration lock, and its `post-checkout` hook runs an omp
/// add. The start runs in a child process, whose `PATH` leads to that `git`
/// first.
#[test]
fn a_post_checkout_hook_that_runs_omp_add_during_a_start_on_a_git_without_hook_run() {
	let f = Fixture::new("post-checkout", "true");
	let real = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
		.map(|dir| dir.join("git"))
		.find(|git| fs::metadata(git).is_ok_and(|meta| meta.is_file()))
		.expect("git on PATH");
	let bin = f.temp.path().join("bin");
	fs::create_dir(&bin).unwrap();
	let asked = f.temp.path().join("asked-version");
	let shim = bin.join("git");
	fs::write(
		&shim,
		format!(
			"#!/bin/sh\nif [ \"$1\" = -C ] && [ \"$3\" = version ]; then : >'{}'; echo 'git version \
			 2.35.8'; exit 0; fi\nexec '{}' \"$@\"\n",
			asked.display(),
			real.display()
		),
	)
	.unwrap();
	fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
	let mut path = vec![bin];
	path.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
	let merged = f.temp.path().join("merged");
	let output = Command::new(std::env::current_exe().unwrap())
		.args(common::KEEP_ENV)
		.args(["--exact", "start_in_a_child", "--ignored", "--nocapture", "--test-threads=1"])
		.env("PATH", std::env::join_paths(path).unwrap())
		.env(CHILD_LOWER, &f.source)
		.env(CHILD_MERGED, &merged)
		.output()
		.unwrap();
	let stdout = String::from_utf8_lossy(&output.stdout);
	assert!(
		output.status.success(),
		"the child failed:\n{stdout}{}",
		String::from_utf8_lossy(&output.stderr)
	);
	assert!(asked.exists(), "control: the start never asked the git that says 2.35.8");
	// The test harness prints `test start_in_a_child ... ` before the line.
	let started = stdout
		.lines()
		.find_map(|line| line.split_once("START: ").map(|(_, result)| result))
		.unwrap_or_else(|| panic!("the child ran no start:\n{stdout}"));
	f.assert_started(started, &merged);
}

/// Run by [`a_post_checkout_hook_that_runs_omp_add_during_a_start_on_a_git_without_hook_run`]
/// in a child process: one rcopy start, its result printed after `START: `.
#[test]
#[ignore = "run by another row, in a child process"]
fn start_in_a_child() {
	let lower = PathBuf::from(std::env::var_os(CHILD_LOWER).expect("run by another row"));
	let merged = PathBuf::from(std::env::var_os(CHILD_MERGED).expect("run by another row"));
	let started = omp_iso::backend(BackendKind::Rcopy).start(&lower, &merged);
	println!("\nSTART: {started:?}");
}

/// Run by the rows' hooks: an omp add of [`HOOK_TREE`] in [`HOOK_REPO`].
/// Exits 3, naming the deadlock, when the add still waits for the
/// registration lock after [`ADD_DEADLINE`].
#[test]
#[ignore = "run by the rows' hooks"]
fn add_in_a_hook() {
	let repo = PathBuf::from(std::env::var_os(HOOK_REPO).expect("run by a hook"));
	let tree = PathBuf::from(std::env::var_os(HOOK_TREE).expect("run by a hook"));
	let (done, finished) = mpsc::channel();
	thread::spawn(move || {
		let added = GitRepo::require(&repo)
			.and_then(|repo| {
				repo.worktree_add(&tree, "HEAD", WorktreeAddOptions {
					detach:       true,
					clone:        WorktreeClone::Off,
					keep_changes: false,
					lock:         None,
				})
			})
			.map(drop)
			.map_err(|err| err.to_string());
		let _ = done.send(added);
	});
	match finished.recv_timeout(ADD_DEADLINE) {
		Ok(Ok(())) => println!("added"),
		Ok(Err(err)) => panic!("the add failed: {err}"),
		Err(_) => {
			println!("DEADLOCK: the add waited {ADD_DEADLINE:?} for the registration lock");
			std::process::exit(3);
		},
	}
}
