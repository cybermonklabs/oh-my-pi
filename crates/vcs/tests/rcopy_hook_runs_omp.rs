//! A git hook that runs omp during an rcopy isolation start.
//!
//! The start holds the repository's registration lock while its
//! `git worktree add` runs, and the add waits for its hooks:
//! `reference-transaction` (for the new tree's `HEAD`) with every git, and
//! `post-checkout` where a git older than 2.36 runs the whole add under the
//! lock. An omp step that such a hook runs and that waited for the lock would
//! wait for ever. It runs under the start's lock instead
//! (`omp_iso::worktree_registration::HOLDER_ENV`).
//!
//! Each row's hook runs omp's prune of the repository
//! (`GitRepo::worktree_prune`, in a child process of this test binary) while
//! the start runs. The start must finish with its registration whole, and the
//! prune must take away a dead registration, which shows it ran.

mod common;

use std::{
	fs,
	path::{Path, PathBuf},
	process::Command,
	sync::mpsc,
	thread,
	time::Duration,
};

use omp_iso::BackendKind;
use omp_vcs::git::GitRepo;
use tempfile::TempDir;

/// The repository whose prune [`prune_in_a_hook`] runs.
const HOOK_REPO: &str = "OMP_VCS_TEST_HOOK_REPO";
/// The source and the tree of the start [`start_in_a_child`] runs.
const CHILD_LOWER: &str = "OMP_VCS_TEST_CHILD_LOWER";
const CHILD_MERGED: &str = "OMP_VCS_TEST_CHILD_MERGED";
/// How long a hook's prune waits for the registration lock before it gives
/// up and fails the hook: one that waits for the start's lock would wait for
/// ever, and the start with it.
const PRUNE_DEADLINE: Duration = Duration::from_secs(30);
/// The shell test of the `reference-transaction` rows' hook: it passes only
/// in the `prepared` run of the transaction of the start's own
/// `git worktree add`, the one that creates the new tree's `HEAD`
/// (`<zero id> <commit> HEAD` on the hook's input). The split start's
/// checkout, the `git reset --hard` that `git worktree add` runs too, runs
/// the hook as well, for the tree's `ORIG_HEAD`, `HEAD` and `AUTO_MERGE`
/// (four `prepared` runs with git 2.47). That checkout runs outside the
/// lock and writes no registration, so its runs carry no holder, and a
/// prune one of them ran would take the lock itself.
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

/// A repository with one commit, a registration whose checkout is gone (a
/// prune takes it away), and a hook that runs the prune of this test binary.
struct Fixture {
	temp:   TempDir,
	source: PathBuf,
	/// The dead registration.
	dead:   PathBuf,
	/// What the hook wrote: its prunes' output and exit codes, and whether
	/// it ran under a holder of the registration lock.
	log:    PathBuf,
	/// How many prunes the hook runs at once.
	prunes: usize,
}

impl Fixture {
	/// The fixture, with the hook `hook`, which runs the prune when the shell
	/// test `when` passes.
	fn new(hook: &str, when: &str) -> Self {
		Self::with_prunes(hook, when, 1)
	}

	/// [`Fixture::new`], whose hook runs `prunes` prunes at once and waits
	/// for them all.
	fn with_prunes(hook: &str, when: &str, prunes: usize) -> Self {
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
		let gone = temp.path().join("gone");
		git(&source, &["worktree", "add", "-q", "--detach", gone.to_str().unwrap(), "HEAD"]);
		let dead = PathBuf::from(git(&gone, &["rev-parse", "--absolute-git-dir"]));
		fs::remove_dir_all(&gone).unwrap();
		assert!(dead.join("gitdir").is_file(), "control: no dead registration at {}", dead.display());
		let log = temp.path().join("hook.log");
		let exe = std::env::current_exe().unwrap();
		let script = if prunes == 1 {
			format!(
				"#!/bin/sh\n{when} || exit 0\nprintf 'hook %s holder=%s\\n' \"$(basename \"$0\")\" \
				 \"${{OMP_WORKTREE_REGISTRATION_HOLDER:+set}}\" >>'{log}'\n{HOOK_REPO}='{source}' \
				 '{exe}' {keep} --exact prune_in_a_hook --ignored --nocapture --test-threads=1 \
				 >>'{log}' 2>&1\ncode=$?\nprintf 'prune exit %s\\n' \"$code\" >>'{log}'\nexit \
				 \"$code\"\n",
				log = log.display(),
				source = source.display(),
				exe = exe.display(),
				keep = common::KEEP_ENV.join(" "),
			)
		} else {
			use std::fmt::Write as _;
			// Each prune writes a file of its own, and the hook appends them to
			// the log once all ended: shells that append to one file at once
			// lose lines on Windows.
			let mut script = format!(
				"#!/bin/sh\n{when} || exit 0\nprintf 'hook %s holder=%s\\n' \"$(basename \"$0\")\" \
				 \"${{OMP_WORKTREE_REGISTRATION_HOLDER:+set}}\" >>'{log}'\n",
				log = log.display(),
			);
			for n in 1..=prunes {
				writeln!(
					script,
					"({HOOK_REPO}='{source}' '{exe}' {keep} --exact prune_in_a_hook --ignored \
					 --nocapture --test-threads=1 >'{log}.{n}' 2>&1; printf 'prune exit %s\\n' \"$?\" \
					 >>'{log}.{n}') &",
					log = log.display(),
					source = source.display(),
					exe = exe.display(),
					keep = common::KEEP_ENV.join(" "),
				)
				.unwrap();
			}
			script.push_str("wait\n");
			for n in 1..=prunes {
				writeln!(script, "cat '{log}.{n}' >>'{log}'", log = log.display()).unwrap();
			}
			script
		};
		let path = source.join(".git").join("hooks").join(hook);
		fs::create_dir_all(path.parent().unwrap()).unwrap();
		fs::write(&path, script).unwrap();
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt as _;
			fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
		}
		Self { temp, source, dead, log, prunes }
	}

	/// The start succeeded, the hook ran its prunes under the start's lock,
	/// each finished and one took the dead registration away, and the started
	/// tree is a whole linked worktree of the source.
	fn assert_started(&self, started: &str, merged: &Path) {
		let log = fs::read_to_string(&self.log).unwrap_or_default();
		assert_eq!(started, "Ok(())", "the start failed; the hook wrote:\n{log}");
		assert!(log.contains("holder=set"), "the hook ran under no holder of the lock:\n{log}");
		assert_eq!(log.matches("prune exit 0").count(), self.prunes, "a prune failed:\n{log}");
		assert!(!log.contains("DEADLOCK"), "{log}");
		assert!(!self.dead.exists(), "the hook's prune left the dead registration:\n{log}");
		git(merged, &["status", "--porcelain"]);
		// Both sides canonical: git lists `C:/...`, where the test's path may
		// be spelled `\\?\C:\...` or with a short (8.3) name.
		let listed = git(&self.source, &["worktree", "list", "--porcelain"]);
		let merged = fs::canonicalize(merged).unwrap();
		assert!(
			listed
				.lines()
				.filter_map(|line| line.strip_prefix("worktree "))
				.any(|tree| fs::canonicalize(tree).is_ok_and(|tree| tree == merged)),
			"the source does not list {}:\n{listed}",
			merged.display()
		);
	}
}

/// The `reference-transaction` hook of the start's own `git worktree add`,
/// which runs while the start holds the registration lock, runs omp's prune.
#[test]
fn a_reference_transaction_hook_that_runs_omp_prune_during_a_start() {
	let f = Fixture::new("reference-transaction", IN_THE_ADDS_HEAD_TRANSACTION);
	let merged = f.temp.path().join("merged");
	let started = omp_iso::backend(BackendKind::Rcopy).start(&f.source, &merged);
	f.assert_started(&format!("{started:?}"), &merged);
}

/// A hook may start two omp steps and wait for both: the
/// `reference-transaction` hook of the start's own `git worktree add` runs
/// two of omp's prunes at once. Both run under the start's lock, one after
/// the other, and both finish.
#[test]
fn a_reference_transaction_hook_that_runs_two_omp_prunes_at_once_during_a_start() {
	let f = Fixture::with_prunes("reference-transaction", IN_THE_ADDS_HEAD_TRANSACTION, 2);
	let merged = f.temp.path().join("merged");
	let started = omp_iso::backend(BackendKind::Rcopy).start(&f.source, &merged);
	f.assert_started(&format!("{started:?}"), &merged);
}

/// With a git older than 2.36 (a `git` that says so), the whole add runs
/// under the registration lock, and its `post-checkout` hook runs omp's
/// prune. The start runs in a child process, whose `PATH` leads to that
/// `git` first.
#[cfg(unix)]
#[test]
fn a_post_checkout_hook_that_runs_omp_prune_during_a_start_on_a_git_without_hook_run() {
	use std::os::unix::fs::PermissionsExt as _;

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

/// Run by [`a_post_checkout_hook_that_runs_omp_prune_during_a_start_on_a_git_without_hook_run`]
/// in a child process: one rcopy start, its result printed after `START: `.
#[test]
#[ignore = "run by another row, in a child process"]
fn start_in_a_child() {
	let lower = PathBuf::from(std::env::var_os(CHILD_LOWER).expect("run by another row"));
	let merged = PathBuf::from(std::env::var_os(CHILD_MERGED).expect("run by another row"));
	let started = omp_iso::backend(BackendKind::Rcopy).start(&lower, &merged);
	println!("\nSTART: {started:?}");
}

/// Run by the rows' hooks: omp's prune of [`HOOK_REPO`]. Exits 3, naming the
/// deadlock, when the prune still waits for the registration lock after
/// [`PRUNE_DEADLINE`].
#[test]
#[ignore = "run by the rows' hooks"]
fn prune_in_a_hook() {
	let repo = PathBuf::from(std::env::var_os(HOOK_REPO).expect("run by a hook"));
	let (done, finished) = mpsc::channel();
	thread::spawn(move || {
		let pruned = GitRepo::require(&repo)
			.and_then(|repo| repo.worktree_prune())
			.map_err(|err| err.to_string());
		let _ = done.send(pruned);
	});
	match finished.recv_timeout(PRUNE_DEADLINE) {
		Ok(Ok(())) => println!("pruned"),
		Ok(Err(err)) => panic!("the prune failed: {err}"),
		Err(_) => {
			println!("DEADLOCK: the prune waited {PRUNE_DEADLINE:?} for the registration lock");
			std::process::exit(3);
		},
	}
}
