//! A `worktree add` stopped by a signal before it finishes leaves a
//! registration git reports as locked (`locked initializing`, what git's own
//! add holds while it fills a tree). An add of another path leaves it alone; an
//! add of the same path empties the partial tree (the directory stays) and
//! removes that registration, while both are still what the stopped add left,
//! and refuses otherwise. While the stopped add's process lives, an add of its
//! path is refused.
//!
//! The add runs in a child process: this test binary run again with
//! [`CHILD_SOURCE`] set, on the test [`interrupted_add_child`] alone.
#![cfg(target_os = "linux")]

mod common;

use std::{
	cell::Cell,
	env, fs,
	io::{self, Write},
	os::unix::process::{CommandExt, ExitStatusExt},
	path::{Path, PathBuf},
	process::{Child, Command, Stdio},
	rc::Rc,
	thread,
	time::{Duration, Instant},
};

use omp_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};
use tempfile::TempDir;

const CHILD_SOURCE: &str = "PI_VCS_TEST_INTERRUPT_SOURCE";
const CHILD_TARGET: &str = "PI_VCS_TEST_INTERRUPT_TARGET";
const CHILD_CLONE: &str = "PI_VCS_TEST_INTERRUPT_CLONE";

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

const fn options(clone: WorktreeClone) -> WorktreeAddOptions {
	WorktreeAddOptions { detach: true, clone, keep_changes: false, lock: None }
}

/// The child process's add. Without [`CHILD_SOURCE`] (the test run itself) it
/// does nothing.
#[test]
fn interrupted_add_child() {
	let (Ok(source), Ok(target), Ok(clone)) =
		(env::var(CHILD_SOURCE), env::var(CHILD_TARGET), env::var(CHILD_CLONE))
	else {
		return;
	};
	let clone = if clone == "off" {
		WorktreeClone::Off
	} else {
		WorktreeClone::Auto
	};
	GitRepo::require(Path::new(&source))
		.unwrap()
		.worktree_add(Path::new(&target), "HEAD", options(clone))
		.unwrap();
}

/// A source whose add takes long enough to stop midway: `count` files, tracked
/// (`tracked`) or in the ignored `node_modules` cache the clone carries.
fn fixture(count: usize, tracked: bool) -> (Fixture, PathBuf, GitRepo) {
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
		// 10,000 loose objects pass `gc.auto`'s threshold, and a background
		// `git gc --auto` would pack and delete them under a running add.
		("gc.auto", "0"),
	] {
		git(&source, &["config", key, value]);
	}
	fs::write(source.join("a.txt"), "tracked\n").unwrap();
	fs::write(source.join(".gitignore"), "node_modules/\n").unwrap();
	let root = if tracked { "files" } else { "node_modules" };
	for dir in 0..count / 10 {
		let dir_path = source.join(root).join(format!("d{dir:04}"));
		fs::create_dir_all(&dir_path).unwrap();
		for file in 0..10 {
			fs::write(dir_path.join(format!("f{file}")), format!("{dir} {file}\n")).unwrap();
		}
	}
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "base"]);
	let repo = GitRepo::require(&source).unwrap();
	(Fixture { temp: Some(temp), keep: Rc::default() }, source, repo)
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

/// A fixture's temp dir. It stays on disk, named on stderr, when the end of an
/// add child the test started was not confirmed ([`AddChild`]): removing files
/// a live process writes into races it, and can block where that process
/// blocks.
struct Fixture {
	temp: Option<TempDir>,
	keep: Rc<Cell<bool>>,
}

impl Fixture {
	fn path(&self) -> &Path {
		self.temp.as_ref().unwrap().path()
	}
}

impl Drop for Fixture {
	fn drop(&mut self) {
		if !self.keep.get() {
			return;
		}
		if let Some(temp) = self.temp.take() {
			let _ = writeln!(
				io::stderr(),
				"kept {}: the add child's end was not confirmed",
				temp.keep().display()
			);
		}
	}
}

/// The add's child process. A drop before the test reaped it, as when the
/// test fails midway, kills it and waits up to [`REAP_WAIT`] to reap it
/// (`SIGKILL` ends a stopped process too), so it is gone before the fixture
/// is removed: dropping a [`Child`] leaves its process running, stopped or
/// writing into the fixture. A child still running after the wait, as
/// one in uninterruptible I/O can be, or one whose wait fails, keeps the
/// fixture on disk ([`Fixture`]), and the drop returns.
struct AddChild {
	child: Option<Child>,
	keep:  Rc<Cell<bool>>,
}

/// How long the drop of an [`AddChild`] waits for the killed child to end.
const REAP_WAIT: Duration = Duration::from_secs(10);

/// How long the test waits for the add child to stop, or to end, once it
/// signalled it.
const STEP_WAIT: Duration = Duration::from_secs(60);

impl Drop for AddChild {
	fn drop(&mut self) {
		let Some(child) = &mut self.child else {
			return;
		};
		// Neither signals nor waits once `wait` or `try_wait` reaped it.
		let _ = child.kill();
		let deadline = Instant::now() + REAP_WAIT;
		loop {
			match child.try_wait() {
				Ok(Some(_)) => return,
				Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
				Ok(None) => {
					self.keep.set(true);
					let _ = writeln!(
						io::stderr(),
						"add child {} still runs {REAP_WAIT:?} after SIGKILL: its fixture stays",
						child.id()
					);
					return;
				},
				Err(err) => {
					self.keep.set(true);
					let _ = writeln!(
						io::stderr(),
						"add child {}: its end could not be confirmed ({err}): its fixture stays",
						child.id()
					);
					return;
				},
			}
		}
	}
}

/// Starts the add in a child process, in a process group of its own: the
/// tests stop it with `SIGSTOP`, and a stopped member makes some kernels
/// (gVisor) send `SIGHUP` to its whole group, the test runner's too, when
/// another member exits while that group has no parent outside it.
fn spawn_add(fixture: &Fixture, source: &Path, target: &Path, clone: &str) -> AddChild {
	AddChild {
		child: Some(
			Command::new(env::current_exe().unwrap())
				.process_group(0)
				.args(common::KEEP_ENV)
				.args(["interrupted_add_child", "--exact", "--nocapture", "--test-threads=1"])
				.env(CHILD_SOURCE, source)
				.env(CHILD_TARGET, target)
				.env(CHILD_CLONE, clone)
				.stdout(Stdio::null())
				.stderr(Stdio::null())
				.spawn()
				.unwrap(),
		),
		keep:  Rc::clone(&fixture.keep),
	}
}

/// Entries below `dir`, 0 when it is missing.
fn count_entries(dir: &Path) -> usize {
	let Ok(entries) = fs::read_dir(dir) else {
		return 0;
	};
	entries
		.filter_map(Result::ok)
		.map(|entry| {
			1 + match entry.file_type() {
				Ok(kind) if kind.is_dir() => count_entries(&entry.path()),
				_ => 0,
			}
		})
		.sum()
}

fn signal(child: &Child, signal: libc::c_int) {
	let pid = libc::pid_t::try_from(child.id()).unwrap();
	// SAFETY: `kill` takes plain integers; `pid` is our own child, not yet
	// reaped.
	assert_eq!(unsafe { libc::kill(pid, signal) }, 0, "kill({pid}, {signal})");
}

/// Waits until the child has written `min` entries below `target`, then stops
/// it, and checks that it stopped rather than exited. An add that finishes
/// first fails the test: the fixture is too small to stop it midway.
fn stop_mid_add(add: &mut AddChild, target: &Path, min: usize) {
	let child = add.child.as_mut().unwrap();
	let pid = libc::pid_t::try_from(child.id()).unwrap();
	while count_entries(target) < min {
		if let Some(status) = child.try_wait().unwrap() {
			panic!("the add ended ({status}) before it was stopped: enlarge the fixture");
		}
	}
	signal(child, libc::SIGSTOP);
	let mut status = 0;
	// SAFETY: `status` is a live `c_int` the call writes; `pid` is our own
	// child, not yet reaped. WUNTRACED reports the stop without reaping it.
	let deadline = Instant::now() + STEP_WAIT;
	loop {
		// SAFETY: as above; WNOHANG returns at once.
		let got = unsafe { libc::waitpid(pid, &mut status, libc::WUNTRACED | libc::WNOHANG) };
		if got == pid {
			break;
		}
		assert_eq!(got, 0, "waitpid({pid})");
		assert!(Instant::now() < deadline, "the add did not stop within {STEP_WAIT:?}");
		thread::sleep(Duration::from_millis(10));
	}
	if !libc::WIFSTOPPED(status) {
		// It ended, and this wait reaped it: nothing is left to kill.
		add.child = None;
		panic!("the add ended (status {status:#x}) before the stop took: enlarge the fixture");
	}
}

/// Ends the stopped child with `kill`: SIGKILL directly, SIGTERM once it runs
/// again. Checks it died of that signal.
fn end_stopped(mut add: AddChild, kill: libc::c_int) {
	let child = add.child.as_mut().unwrap();
	signal(child, kill);
	if kill != libc::SIGKILL {
		signal(child, libc::SIGCONT);
	}
	let deadline = Instant::now() + STEP_WAIT;
	let status = loop {
		if let Some(status) = child.try_wait().unwrap() {
			break status;
		}
		assert!(
			Instant::now() < deadline,
			"the add did not end within {STEP_WAIT:?} of signal {kill}"
		);
		thread::sleep(Duration::from_millis(10));
	};
	assert_eq!(status.signal(), Some(kill), "the add did not die of signal {kill}: {status}");
}

/// The `git worktree list --porcelain` block of `worktree`, if listed.
fn listed_block(source: &Path, worktree: &Path) -> Option<String> {
	let listed = git(source, &["worktree", "list", "--porcelain"]);
	let canonical = fs::canonicalize(worktree.parent().unwrap())
		.unwrap()
		.join(worktree.file_name().unwrap());
	listed
		.split("\n\n")
		.find(|block| {
			let first = block.lines().next().unwrap_or_default();
			first == format!("worktree {}", worktree.display())
				|| first == format!("worktree {}", canonical.display())
		})
		.map(str::to_owned)
}

fn registrations(source: &Path) -> usize {
	fs::read_dir(source.join(".git/worktrees")).map_or(0, |entries| entries.count())
}

/// Stops an add midway, checks what git and other adds see while it lives,
/// ends it with `kill`, checks that an add of another path leaves what it
/// left, and that an add of its path removes it and says so.
fn interrupt_and_recover(clone: &str, tracked: bool, kill: libc::c_int) {
	let (temp, source, repo) = fixture(10_000, tracked);
	if clone != "off" && !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return;
	}
	let target = temp.path().join("interrupted");
	let mut child = spawn_add(&temp, &source, &target, clone);
	stop_mid_add(&mut child, &target, 50);
	let listed_while_adding = listed_block(&source, &target);

	// While the add lives, an add of another path leaves it alone, and an
	// add of its path is refused.
	let beside = temp.path().join("beside");
	repo
		.worktree_add(&beside, "HEAD", options(WorktreeClone::Off))
		.unwrap();
	let refused = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_err()
		.to_string();
	assert!(refused.contains("another worktree add that is still running"), "{refused}");
	assert!(count_entries(&target) >= 50, "an add removed the tree of an add that is still running");

	end_stopped(child, kill);
	let partial = count_entries(&target);
	let after_kill = listed_block(&source, &target);

	// An add of another path leaves what the stopped add left.
	let next = temp.path().join("next");
	repo
		.worktree_add(&next, "HEAD", options(WorktreeClone::Off))
		.unwrap();
	assert_eq!(
		count_entries(&target),
		partial,
		"an add of another path changed the stopped add's tree"
	);
	assert!(
		listed_block(&source, &target).is_some(),
		"an add of another path removed the registration"
	);

	// An add of the same path empties the partial tree and removes its
	// registration.
	let again = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_or_else(|err| {
			panic!("adding {} again ({partial} entries left): {err}", target.display())
		});
	assert!(
		again
			.notes
			.iter()
			.any(|note| note.contains("emptied the partial tree")),
		"{:?}",
		again.notes
	);
	assert_eq!(fs::read_to_string(target.join("a.txt")).unwrap(), "tracked\n");
	assert_eq!(
		registrations(&source),
		3,
		"registrations other than `beside`, `next` and the new add remain"
	);
	let block = listed_block(&source, &target).unwrap();
	assert!(!block.contains("locked"), "the new add is locked:\n{block}");

	// While it ran, git saw the add's registration locked as its own add
	// locks one, and after the kill it still did, so `git worktree prune`
	// could not take it from under the cleanup.
	for (when, block) in
		[("while the add ran", &listed_while_adding), ("after the kill", &after_kill)]
	{
		let block = block
			.as_deref()
			.unwrap_or_else(|| panic!("{when}, git listed no registration for {}", target.display()));
		assert!(
			block.lines().any(|line| line == "locked initializing"),
			"{when}, git listed the add's registration without `locked initializing`:\n{block}"
		);
	}
}

#[test]
fn a_clone_killed_midway_is_emptied_by_an_add_of_its_path() {
	interrupt_and_recover("auto", false, libc::SIGKILL);
}

#[test]
fn a_clone_terminated_midway_is_emptied_by_an_add_of_its_path() {
	interrupt_and_recover("auto", false, libc::SIGTERM);
}

#[test]
fn a_checkout_killed_midway_is_emptied_by_an_add_of_its_path() {
	interrupt_and_recover("off", true, libc::SIGKILL);
}

#[test]
fn a_checkout_terminated_midway_is_emptied_by_an_add_of_its_path() {
	interrupt_and_recover("off", true, libc::SIGTERM);
}

/// A checkout killed midway: the temp dir, the source, the repository and the
/// partial tree.
fn abandoned() -> (Fixture, PathBuf, GitRepo, PathBuf) {
	let (temp, source, repo) = fixture(10_000, true);
	let target = temp.path().join("interrupted");
	let mut child = spawn_add(&temp, &source, &target, "off");
	stop_mid_add(&mut child, &target, 50);
	end_stopped(child, libc::SIGKILL);
	(temp, source, repo, target)
}

/// The administrative directory of the registration that names `tree`.
fn admin_of(source: &Path, tree: &Path) -> PathBuf {
	let wanted = format!("{}\n", tree.join(".git").display());
	fs::read_dir(source.join(".git/worktrees"))
		.unwrap()
		.map(|entry| entry.unwrap().path())
		.find(|admin| fs::read_to_string(admin.join("gitdir")).is_ok_and(|back| back == wanted))
		.unwrap_or_else(|| panic!("no registration names {}", tree.display()))
}

/// Someone unlocked the killed add's worktree and works in it: an add of the
/// path refuses, naming the registration, and removes nothing.
#[test]
fn an_add_refuses_a_killed_adds_tree_someone_unlocked() {
	let (_temp, source, repo, target) = abandoned();
	git(&source, &["worktree", "unlock", target.to_str().unwrap()]);
	fs::write(target.join("my-work.txt"), "written after the add was killed\n").unwrap();
	let refused = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_err()
		.to_string();
	assert!(refused.contains("lock was changed or removed"), "{refused}");
	assert!(refused.contains(&admin_of(&source, &target).display().to_string()), "{refused}");
	assert!(target.join("my-work.txt").is_file(), "the unlocked tree was removed");
	assert!(listed_block(&source, &target).is_some(), "the unlocked registration was removed");
}

/// Someone removed the killed add's tree and made the directory again with
/// work of their own: an add of the path refuses and removes nothing.
#[test]
fn an_add_refuses_a_directory_made_again_in_a_killed_adds_place() {
	let (_temp, source, repo, target) = abandoned();
	let before = std::os::unix::fs::MetadataExt::ino(&fs::metadata(&target).unwrap());
	fs::remove_dir_all(&target).unwrap();
	fs::create_dir(&target).unwrap();
	let after = std::os::unix::fs::MetadataExt::ino(&fs::metadata(&target).unwrap());
	eprintln!("made again with the same inode: {}", before == after);
	fs::write(target.join("my-work.txt"), "a directory of someone else's\n").unwrap();
	let refused = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_err()
		.to_string();
	assert!(refused.contains("cannot be told apart"), "{refused}");
	assert!(target.join("my-work.txt").is_file(), "the directory made again was removed");
	assert!(listed_block(&source, &target).is_some(), "the registration was removed");
}

/// Someone replaced the killed add's `.git` with a repository of their own
/// and committed there: an add of the path refuses, as git refuses a path
/// that exists, and the repository stays.
#[test]
fn an_add_refuses_a_killed_adds_tree_holding_a_repository_of_its_own() {
	let (_temp, source, repo, target) = abandoned();
	fs::remove_file(target.join(".git")).unwrap();
	git(&target, &["init", "-q", "-b", "main"]);
	fs::write(target.join("my-work.txt"), "committed after the add was killed\n").unwrap();
	git(&target, &["add", "my-work.txt"]);
	git(&target, &[
		"-c",
		"user.name=T",
		"-c",
		"user.email=t@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"mine",
	]);
	let refused = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_err()
		.to_string();
	assert!(refused.contains("`.git` that is not this registration's"), "{refused}");
	assert_eq!(git(&target, &["log", "-1", "--format=%s"]), "mine", "the repository was removed");
	assert!(listed_block(&source, &target).is_some(), "the registration was removed");
}

/// Someone cloned a repository below the root of the killed add's tree and
/// committed there: an add of the path refuses, as git refuses a path that
/// exists, and the clone and its commit stay.
#[test]
fn an_add_refuses_a_killed_adds_tree_with_a_repository_cloned_below_its_root() {
	let (_temp, source, repo, target) = abandoned();
	let dep = target.join("vendor/dep");
	fs::create_dir_all(target.join("vendor")).unwrap();
	git(&target.join("vendor"), &["clone", "-q", source.to_str().unwrap(), "dep"]);
	fs::write(dep.join("my-work.txt"), "committed after the add was killed\n").unwrap();
	git(&dep, &["add", "my-work.txt"]);
	git(&dep, &[
		"-c",
		"user.name=T",
		"-c",
		"user.email=t@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"unpushed",
	]);
	let refused = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_err()
		.to_string();
	assert!(refused.contains("holds a repository ("), "{refused}");
	assert_eq!(git(&dep, &["log", "-1", "--format=%s"]), "unpushed", "the clone was removed");
	assert!(listed_block(&source, &target).is_some(), "the registration was removed");
}

/// The agent kept working in the killed add's tree and committed on its
/// detached HEAD: git records that commit only in the registration
/// (`HEAD`, `logs/HEAD`). An add of the path refuses, as git refuses a path
/// that exists, and the commit stays reachable.
#[test]
fn an_add_refuses_a_killed_adds_tree_with_a_commit_on_its_head() {
	let (_temp, source, repo, target) = abandoned();
	git(&target, &[
		"-c",
		"user.name=T",
		"-c",
		"user.email=t@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"fix",
	]);
	let commit = git(&target, &["rev-parse", "HEAD"]);
	let refused = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_err()
		.to_string();
	assert!(refused.contains("HEAD moved"), "{refused}");
	assert_eq!(git(&target, &["rev-parse", "HEAD"]), commit, "the commit is gone");
	assert_eq!(git(&target, &["log", "-1", "--format=%s"]), "fix");
	assert!(listed_block(&source, &target).is_some(), "the registration was removed");
}

/// A killed add whose registration names its tree by a relative `gitdir`,
/// as `git worktree repair` writes it under `worktree.useRelativePaths`, is
/// resolved against the registration, not the working directory.
#[test]
fn an_add_reclaims_a_killed_add_whose_gitdir_is_relative() {
	let (_temp, source, repo, target) = abandoned();
	let admin = admin_of(&source, &target);
	// `<temp>/source/.git/worktrees/<id>` to `<temp>/interrupted/.git`.
	fs::write(admin.join("gitdir"), "../../../../interrupted/.git\n").unwrap();
	let again = repo
		.worktree_add(&target, "HEAD", options(WorktreeClone::Off))
		.unwrap_or_else(|err| panic!("adding {} again: {err}", target.display()));
	assert!(!admin.join("omp-add-in-progress").exists());
	assert_eq!(fs::read_to_string(target.join("a.txt")).unwrap(), "tracked\n");
	assert!(
		again
			.notes
			.iter()
			.any(|note| note.contains("emptied the partial tree")),
		"{:?}",
		again.notes
	);
}

/// Rows for the guards above when a test fails midway. Each row runs in a
/// copy of this test binary, on itself alone ([`run_copy`]). There it runs
/// [`interrupt_and_recover`] with a `git` first on `PATH` that refuses
/// `git worktree list`: the first git command that test runs once it has
/// stopped the add child midway, so the test fails while that child lives.
/// At the refusal, that `git` records the add child it finds ([`recorded`]).
mod fixture_faults {
	use std::{
		fs::File,
		os::unix::{ffi::OsStrExt, fs::PermissionsExt},
		panic,
		process::ExitStatus,
		sync::atomic::{AtomicBool, Ordering},
		thread,
		time::{Duration, Instant},
	};

	use super::*;

	/// Set in the copy a row starts.
	const IN_COPY: &str = "PI_VCS_TEST_FIXTURE_FAULTS_COPY";

	/// Names the `git` that the refusing `git` runs otherwise.
	const REAL_GIT: &str = "PI_VCS_TEST_FIXTURE_FAULTS_GIT";

	/// Names the file where the refusing `git` records, at the refusal, each
	/// add child of the process that ran it: `<pid> <start time>` a line.
	const RECORD: &str = "PI_VCS_TEST_FIXTURE_FAULTS_RECORD";

	/// What the refusing `git` says when it refuses.
	const REFUSAL: &str = "this row refuses git worktree list";

	/// How long a row waits for its copy, below the bound nextest gives a
	/// test (4 periods of 60 s).
	const COPY_WAIT: Duration = Duration::from_secs(200);

	/// How long a row waits for a process it killed to end.
	const KILL_WAIT: Duration = Duration::from_secs(10);

	/// Waits up to `within` for `child` to end; `None` when it did not.
	fn wait_for(child: &mut Child, within: Duration) -> Option<ExitStatus> {
		let deadline = Instant::now() + within;
		loop {
			if let Some(status) = child.try_wait().unwrap() {
				return Some(status);
			}
			if Instant::now() >= deadline {
				return None;
			}
			thread::sleep(Duration::from_millis(20));
		}
	}

	/// The state, parent and start time of process `pid`, from
	/// `/proc/<pid>/stat`; `None` once it is gone.
	fn stat_of(pid: libc::pid_t) -> Option<(String, String, String)> {
		let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
		// `<pid> (<name>) <state> <parent> ...`: the name may hold spaces and
		// parentheses, and the start time is the 22nd field.
		let fields: Vec<&str> = stat.rsplit_once(") ")?.1.split(' ').collect();
		Some((
			(*fields.first()?).to_owned(),
			(*fields.get(1)?).to_owned(),
			(*fields.get(19)?).to_owned(),
		))
	}

	/// The state of `pid` while it is still the process that started at
	/// `start`, a zombie too; `None` once that process is gone.
	fn state_of(pid: libc::pid_t, start: &str) -> Option<String> {
		stat_of(pid)
			.filter(|(_, _, started)| started == start)
			.map(|(state, ..)| state)
	}

	/// The add children the refusing `git` recorded in `record`, as
	/// `(pid, start time)`; none when it never refused.
	fn recorded(record: &Path) -> Vec<(libc::pid_t, String)> {
		fs::read_to_string(record)
			.unwrap_or_default()
			.lines()
			.map(|line| {
				let (pid, start) = line.split_once(' ').unwrap();
				(pid.parse().unwrap(), start.to_owned())
			})
			.collect()
	}

	/// The processes whose environment names `tmp` as their temporary
	/// directory (the copy a row started, and the processes it started),
	/// each killed, as `<pid> (<state>)`; and those of them still there
	/// [`KILL_WAIT`] later.
	fn tagged_ended(tmp: &Path) -> (Vec<String>, Vec<String>) {
		let tag = [b"TMPDIR=".as_slice(), tmp.as_os_str().as_bytes()].concat();
		let mut found = Vec::new();
		for entry in fs::read_dir("/proc").unwrap().flatten() {
			let Ok(pid) = entry.file_name().to_string_lossy().parse::<libc::pid_t>() else {
				continue;
			};
			let Ok(environ) = fs::read(entry.path().join("environ")) else {
				continue;
			};
			if !environ
				.split(|&byte| byte == 0)
				.any(|var| var == tag.as_slice())
			{
				continue;
			}
			let Some((state, _, start)) = stat_of(pid) else {
				continue;
			};
			// SAFETY: `kill` takes plain integers; `pid` was a process of the
			// copy's an instant ago.
			unsafe { libc::kill(pid, libc::SIGKILL) };
			found.push((pid, start, state));
		}
		let deadline = Instant::now() + KILL_WAIT;
		let mut alive = found.clone();
		while !alive.is_empty() && Instant::now() < deadline {
			thread::sleep(Duration::from_millis(20));
			alive.retain(|(pid, start, _)| state_of(*pid, start).is_some());
		}
		let show = |list: Vec<(libc::pid_t, String, String)>| -> Vec<String> {
			list
				.into_iter()
				.map(|(pid, _, state)| format!("{pid} ({state})"))
				.collect()
		};
		(show(found), show(alive))
	}

	/// Runs the row `test` alone in a copy of this binary, with a temporary
	/// directory of its own and the refusing `git` first on `PATH`, and checks
	/// that the row ran there and passed. First it kills what the copy left
	/// running ([`tagged_ended`]); what outlives that keeps the row's
	/// directory on disk. Returns what the copy printed, and the add children
	/// the refusing `git` recorded.
	fn run_copy(test: &str) -> (String, Vec<(libc::pid_t, String)>) {
		let work = tempfile::tempdir().unwrap();
		let (bin, tmp) = (work.path().join("bin"), work.path().join("tmp"));
		let record = work.path().join("record");
		fs::create_dir(&bin).unwrap();
		fs::create_dir(&tmp).unwrap();
		let path = env::var_os("PATH").unwrap_or_default();
		let git = env::split_paths(&path)
			.map(|dir| dir.join("git"))
			.find(|git| git.is_file())
			.expect("no git on PATH");
		let script = format!(
			r#"#!/bin/sh
previous=
for arg in "$@"; do
	if [ "$previous" = worktree ] && [ "$arg" = list ]; then
		for stat in /proc/[0-9]*/stat; do
			read -r line 2>/dev/null <"$stat" || continue
			set -- ${{line##*") "}}
			[ "$2" = "$PPID" ] || continue
			dir=${{stat%/stat}}
			case "$(tr '\0' ' ' 2>/dev/null <"$dir/cmdline")" in
			*interrupted_add_child*) echo "${{dir#/proc/}} ${{20}}" ;;
			esac
		done >"${RECORD}"
		echo '{REFUSAL}' >&2
		exit 1
	fi
	previous=$arg
done
exec "${REAL_GIT}" "$@"
"#
		);
		fs::write(bin.join("git"), script).unwrap();
		fs::set_permissions(bin.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
		let path = env::join_paths(std::iter::once(bin).chain(env::split_paths(&path))).unwrap();
		let name = common::test_name(module_path!(), test);
		let (out, err) = (work.path().join("stdout"), work.path().join("stderr"));
		let mut copy = Command::new(env::current_exe().unwrap())
			.args(common::KEEP_ENV)
			.args([name.as_str(), "--exact", "--nocapture", "--test-threads=1"])
			.env(IN_COPY, "1")
			.env(REAL_GIT, &git)
			.env(RECORD, &record)
			.env("TMPDIR", &tmp)
			.env("PATH", path)
			.stdout(File::create(&out).unwrap())
			.stderr(File::create(&err).unwrap())
			.spawn()
			.unwrap();
		let status = wait_for(&mut copy, COPY_WAIT);
		if status.is_none() {
			let _ = copy.kill();
			let _ = wait_for(&mut copy, KILL_WAIT);
		}
		let (killed, alive) = tagged_ended(&tmp);
		let text = fs::read_to_string(&out).unwrap() + &fs::read_to_string(&err).unwrap();
		if !alive.is_empty() {
			let kept = work.keep();
			panic!(
				"{alive:?}, of the copy running {name}, still run {KILL_WAIT:?} after SIGKILL: kept \
				 {}\n{text}",
				kept.display()
			);
		}
		let status = status.unwrap_or_else(|| {
			panic!(
				"the copy running {name} did not end within {COPY_WAIT:?}; killed {killed:?}:\n{text}"
			)
		});
		assert!(killed.is_empty(), "the copy running {name} left {killed:?} ({status}):\n{text}");
		assert!(
			status.success() && text.contains(" 1 passed;"),
			"{name} in a copy of this binary ({status}):\n{text}"
		);
		(text, recorded(&record))
	}

	/// In the copy: runs [`interrupt_and_recover`], which fails at the refused
	/// `git worktree list` while the add child is stopped midway. Returns what
	/// it failed with; `None` when it passed.
	fn fail_midway() -> Option<String> {
		let failed =
			panic::catch_unwind(|| interrupt_and_recover("off", true, libc::SIGKILL)).err()?;
		Some(
			failed
				.downcast_ref::<String>()
				.cloned()
				.or_else(|| failed.downcast_ref::<&str>().map(|text| (*text).to_owned()))
				.unwrap_or_default(),
		)
	}

	/// Checks that the test failed at the refusal.
	fn assert_failed_at_refusal(failed: Option<&str>) {
		let failed = failed.expect("the test passed with `git worktree list` refused");
		assert!(
			failed.contains(REFUSAL),
			"the test failed before it stopped the add child: {failed}"
		);
	}

	/// In the copy: the add children the refusing `git` recorded, as
	/// `(pid, start time)`, and the state of each of them still there.
	fn recorded_child() -> (Vec<(libc::pid_t, String)>, Vec<String>) {
		let recorded = recorded(Path::new(&env::var_os(RECORD).unwrap()));
		let outlived = recorded
			.iter()
			.filter_map(|(pid, start)| state_of(*pid, start).map(|state| format!("{pid} ({state})")))
			.collect();
		(recorded, outlived)
	}

	/// The child processes of this process, each as `<pid> (<state>)`, killed
	/// and reaped; `not reaped` when that wait did not reap it.
	fn children_ended() -> Vec<String> {
		let me = libc::pid_t::try_from(std::process::id()).unwrap();
		let mut seen_me = false;
		let mut left = Vec::new();
		for entry in fs::read_dir("/proc").unwrap().flatten() {
			let Ok(pid) = entry.file_name().to_string_lossy().parse::<libc::pid_t>() else {
				continue;
			};
			let Some((state, parent, _)) = stat_of(pid) else {
				continue;
			};
			seen_me |= pid == me;
			if parent.parse() != Ok(me) {
				continue;
			}
			// SAFETY: `kill` takes plain integers; `pid` is a child of this
			// process, not yet reaped.
			unsafe { libc::kill(pid, libc::SIGKILL) };
			let deadline = Instant::now() + KILL_WAIT;
			let mut status = 0;
			let reaped = loop {
				// SAFETY: `status` is a live `c_int` the call writes; WNOHANG
				// returns at once.
				let got = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
				if got != 0 || Instant::now() >= deadline {
					break got == pid;
				}
				thread::sleep(Duration::from_millis(10));
			};
			left.push(format!("{pid} ({state}){}", if reaped { "" } else { ", not reaped" }));
		}
		assert!(seen_me, "/proc does not list this process ({me}), so it shows no child either");
		left
	}

	/// The entries of this process's temporary directory.
	fn fixtures() -> Vec<PathBuf> {
		fs::read_dir(env::temp_dir())
			.unwrap()
			.map(|entry| entry.unwrap().path())
			.collect()
	}

	/// A test that fails while its add child lives ends that child, and its
	/// fixture goes.
	#[test]
	fn a_test_failing_while_its_add_child_lives_ends_it_and_removes_its_fixture() {
		if env::var_os(IN_COPY).is_none() {
			run_copy("a_test_failing_while_its_add_child_lives_ends_it_and_removes_its_fixture");
			return;
		}
		let failed = fail_midway();
		let (recorded, outlived) = recorded_child();
		let left = children_ended();
		let fixtures = fixtures();
		assert_failed_at_refusal(failed.as_deref());
		assert_eq!(recorded.len(), 1, "the refusing git recorded {recorded:?} as the add child");
		assert!(outlived.is_empty(), "the add child outlived the failed test: {outlived:?}");
		assert!(left.is_empty(), "the failed test left child processes: {left:?}");
		assert!(fixtures.is_empty(), "the failed test left {fixtures:?}");
	}

	/// Whether the failure below set `SIGCHLD` to be ignored.
	static IGNORED: AtomicBool = AtomicBool::new(false);

	/// A test that fails while its add child lives, and cannot confirm that
	/// child's end, keeps its fixture. Here the wait for the killed child
	/// fails: the failure ignores `SIGCHLD` before the guards run, so the
	/// system reaps the child once it ends, and a wait for it finds no child
	/// (`ECHILD`). The copy's output must show that wait error for that
	/// child.
	#[test]
	fn a_failed_test_that_cannot_confirm_its_add_child_ended_keeps_its_fixture() {
		if env::var_os(IN_COPY).is_none() {
			let (text, recorded) =
				run_copy("a_failed_test_that_cannot_confirm_its_add_child_ended_keeps_its_fixture");
			let [(pid, _)] = recorded.as_slice() else {
				panic!("the refusing git recorded {recorded:?} as the add child:\n{text}");
			};
			let confirmed = format!("add child {pid}: its end could not be confirmed (");
			let no_child = format!("(os error {})", libc::ECHILD);
			assert!(
				text
					.lines()
					.any(|line| line.starts_with(&confirmed) && line.contains(&no_child)),
				"the wait for add child {pid} did not fail with ECHILD:\n{text}"
			);
			return;
		}
		let default = panic::take_hook();
		panic::set_hook(Box::new(move |info| {
			// SAFETY: `signal` changes this process's handling of one signal,
			// and no handler of this process's runs.
			let previous = unsafe { libc::signal(libc::SIGCHLD, libc::SIG_IGN) };
			IGNORED.store(previous != libc::SIG_ERR, Ordering::SeqCst);
			default(info);
		}));
		let failed = fail_midway();
		drop(panic::take_hook());
		// SAFETY: as above.
		unsafe { libc::signal(libc::SIGCHLD, libc::SIG_DFL) };
		let (recorded, outlived) = recorded_child();
		let left = children_ended();
		let fixtures = fixtures();
		assert_failed_at_refusal(failed.as_deref());
		assert!(IGNORED.load(Ordering::SeqCst), "the failure could not ignore SIGCHLD");
		assert_eq!(recorded.len(), 1, "the refusing git recorded {recorded:?} as the add child");
		assert!(
			fixtures.len() == 1 && fixtures[0].join("source").is_dir(),
			"the failed test did not keep its fixture, and only it: {fixtures:?}"
		);
		assert!(outlived.is_empty(), "the add child outlived the failed test: {outlived:?}");
		assert!(left.is_empty(), "the failed test left child processes: {left:?}");
	}
}
