//! `GitRepo::worktree_add` writes its registration under the repository's
//! registration lock (`omp_iso::worktree_registration`).
//!
//! The rcopy isolation backend holds that lock around its
//! `git worktree add`, which reads every registration of the repository and
//! dies on one still being written (`fatal: failed to read
//! .git/worktrees/<id>/commondir`). This test holds the lock as that add holds
//! it. Once the add waits for the lock (a barrier, not a time window), no
//! registration of it may be in `worktrees/`; once the lock is let go, the add
//! finishes with its registration whole.

mod common;

use std::{fs, path::Path, process::Command, thread, time::Duration};

use omp_iso::worktree_registration::{lock_worktree_registrations, threads_waiting_for};
use omp_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};

fn git(dir: &Path, args: &[&str]) {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.expect("run git");
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

/// The names in `worktrees/` of the common dir `common`.
fn registrations(common: &Path) -> Vec<String> {
	fs::read_dir(common.join("worktrees")).map_or_else(
		|_| Vec::new(),
		|entries| {
			entries
				.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
				.collect()
		},
	)
}

#[test]
fn an_add_writes_no_registration_while_the_registration_lock_is_held() {
	let temp = tempfile::tempdir().unwrap();
	let source = temp.path().join("repo");
	fs::create_dir(&source).unwrap();
	git(&source, &["init", "-q", "-b", "main"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		// The file is compared byte for byte; Git for Windows' system
		// `core.autocrlf=true` would check it out with CRLF.
		("core.autocrlf", "false"),
		("maintenance.auto", "false"),
		("gc.auto", "0"),
	] {
		git(&source, &["config", key, value]);
	}
	fs::write(source.join("a"), "one\n").unwrap();
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "base"]);
	let common = GitRepo::require(&source).unwrap().info().common_dir.clone();
	let tree = temp.path().join("wt");

	let held = lock_worktree_registrations(&common).unwrap();
	let adder = {
		let tree = tree.clone();
		thread::spawn(move || {
			GitRepo::require(&source)
				.unwrap()
				.worktree_add(&tree, "HEAD", WorktreeAddOptions {
					detach:       true,
					clone:        WorktreeClone::Off,
					keep_changes: false,
					lock:         None,
				})
				.map(drop)
				.map_err(|err| err.to_string())
		})
	};
	// The add either waits for the lock or, not waiting, finishes.
	let waited = loop {
		if threads_waiting_for(&common) > 0 {
			break true;
		}
		if adder.is_finished() {
			break false;
		}
		thread::sleep(Duration::from_millis(1));
	};
	let seen = registrations(&common);
	drop(held);
	let added = adder.join().unwrap();

	assert!(waited, "the add finished without waiting for the registration lock ({added:?})");
	assert!(
		seen.is_empty(),
		"the add wrote its registration {seen:?} before it took the registration lock"
	);
	added.expect("the add, once the lock was let go");
	let names = registrations(&common);
	assert_eq!(names.len(), 1, "{names:?}");
	let admin = common.join("worktrees").join(&names[0]);
	for file in ["gitdir", "commondir", "HEAD"] {
		let text = fs::read_to_string(admin.join(file)).unwrap();
		assert!(!text.trim().is_empty(), "the registration's {file} is empty");
	}
	assert_eq!(fs::read_to_string(tree.join("a")).unwrap(), "one\n");
}
