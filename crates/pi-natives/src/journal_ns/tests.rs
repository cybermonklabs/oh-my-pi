//! Rows for the journal namespace primitives. The two case-alias rows re-run
//! this test binary as a second process (`OMP_NS_CHILD` names its role).

use std::{
	env, fs,
	io::{BufRead, BufReader, Write},
	path::{Path, PathBuf},
	process::{Command, Stdio},
	time::{SystemTime, UNIX_EPOCH},
};

use super::{AnchorState, EntryKind, Probe, error_code, platform};

const CHILD_ROLE: &str = "OMP_NS_CHILD";
const CHILD_DIR: &str = "OMP_NS_DIR";
const MARK: &str = "omp-ns-child:";

fn nonce() -> u128 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.expect("system clock")
		.as_nanos()
}

fn scratch(label: &str) -> PathBuf {
	let path = env::temp_dir().join(format!("omp-ns-{label}-{}-{}", std::process::id(), nonce()));
	fs::create_dir_all(&path).expect("create scratch directory");
	path
}

fn code_of(result: std::io::Result<impl Sized>) -> &'static str {
	match result {
		Ok(_) => "ok",
		Err(error) => error_code(&error),
	}
}

#[cfg(unix)]
fn link_dir(target: &Path, link: &Path) -> bool {
	std::os::unix::fs::symlink(target, link).expect("create directory symlink");
	true
}

#[cfg(windows)]
fn link_dir(target: &Path, link: &Path) -> bool {
	match std::os::windows::fs::symlink_dir(target, link) {
		Ok(()) => true,
		Err(error) => {
			println!("skip: cannot create a directory symlink here: {error}");
			false
		},
	}
}

#[cfg(unix)]
fn link_file(target: &Path, link: &Path) -> bool {
	std::os::unix::fs::symlink(target, link).expect("create file symlink");
	true
}

#[cfg(windows)]
fn link_file(target: &Path, link: &Path) -> bool {
	match std::os::windows::fs::symlink_file(target, link) {
		Ok(()) => true,
		Err(error) => {
			println!("skip: cannot create a file symlink here: {error}");
			false
		},
	}
}

#[test]
fn gate_contends_between_two_handles() {
	let root = scratch("gate");
	let mut first = platform::Directory::open(&root).expect("open first handle");
	let mut second = platform::Directory::open(&root).expect("open second handle");
	assert!(first.try_lock().expect("first gate"));
	assert!(!second.try_lock().expect("second gate while held"));
	first.unlock().expect("release first");
	assert!(second.try_lock().expect("second gate after release"));
	second.unlock().expect("release second");
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn gate_independent_for_different_dirs() {
	let root = scratch("gate-pair");
	fs::create_dir(root.join("a")).expect("create a");
	fs::create_dir(root.join("b")).expect("create b");
	let mut a = platform::Directory::open(&root.join("a")).expect("open a");
	let mut b = platform::Directory::open(&root.join("b")).expect("open b");
	assert!(a.try_lock().expect("gate a"));
	assert!(b.try_lock().expect("gate b while a is held"));
	a.unlock().expect("release a");
	b.unlock().expect("release b");
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn identity_same_through_symlinked_parent() {
	let root = scratch("identity");
	let real = root.join("real");
	fs::create_dir(&real).expect("create real");
	if !link_dir(&real, &root.join("link")) {
		return;
	}
	let through_link = platform::Directory::open(&root.join("link")).expect("open through link");
	let direct = platform::Directory::open(&real).expect("open real");
	assert_eq!(through_link.identity(), direct.identity());
	let followed = platform::identity(&root.join("link"), true)
		.expect("identify")
		.expect("present");
	assert_eq!((followed.volume, followed.file_id), direct.identity());
	assert_eq!(followed.kind, EntryKind::Directory);
	let itself = platform::identity(&root.join("link"), false)
		.expect("identify link")
		.expect("present");
	assert_eq!(itself.kind, EntryKind::Symlink);
	assert!(
		platform::identity(&root.join("absent"), false)
			.expect("identify absent")
			.is_none()
	);
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn rename_no_replace_refuses_occupied() {
	let root = scratch("rename");
	let from = root.join("stage");
	let to = root.join("target.jsonl");
	fs::write(&from, b"stage").expect("write stage");
	fs::write(&to, b"target").expect("write target");
	assert_eq!(code_of(platform::rename_no_replace(&from, &to)), "EEXIST");
	assert_eq!(fs::read(&to).expect("read target"), b"target");
	assert_eq!(fs::read(&from).expect("read stage"), b"stage");
	fs::remove_file(&to).expect("vacate target");
	platform::rename_no_replace(&from, &to).expect("publish at a vacant name");
	assert_eq!(fs::read(&to).expect("read published"), b"stage");
	assert!(!from.exists());
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn rename_no_replace_refuses_dangling_symlink_target() {
	let root = scratch("rename-dangling");
	let from = root.join("stage");
	let to = root.join("target.jsonl");
	fs::write(&from, b"stage").expect("write stage");
	if !link_file(&root.join("nowhere"), &to) {
		return;
	}
	assert_eq!(code_of(platform::rename_no_replace(&from, &to)), "EEXIST");
	assert!(
		fs::symlink_metadata(&to)
			.expect("link stays")
			.file_type()
			.is_symlink()
	);
	assert_eq!(fs::read(&from).expect("read stage"), b"stage");
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn lease_open_existing_never_creates() {
	let root = scratch("lease-missing");
	let path = root.join("record");
	assert_eq!(code_of(platform::Lease::open_existing(&path, "omp-ns-test-missing")), "ENOENT");
	assert!(!path.exists());
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn lease_open_existing_refuses_symlink() {
	let root = scratch("lease-link");
	let real = root.join("record");
	fs::write(&real, b"").expect("write record");
	let link = root.join("record-link");
	if !link_file(&real, &link) {
		return;
	}
	assert_eq!(code_of(platform::Lease::open_existing(&link, "omp-ns-test-link")), "ELOOP");
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn lease_contends_and_probe_sees_holder() {
	let root = scratch("lease");
	let path = root.join("record");
	fs::write(&path, b"").expect("write record");
	let key = format!("omp-ns-test-lease-{}-{}", std::process::id(), nonce());
	assert_eq!(platform::probe(&path, &key).expect("probe free"), Probe::Free);
	let mut first = platform::Lease::open_existing(&path, &key).expect("open first");
	let mut second = platform::Lease::open_existing(&path, &key).expect("open second");
	assert_eq!(first.identity(), second.identity());
	assert!(first.try_lock().expect("first lease"));
	assert_eq!(platform::probe(&path, &key).expect("probe held"), Probe::Held);
	assert!(!second.try_lock().expect("second lease while held"));
	first.unlock().expect("release first");
	assert_eq!(platform::probe(&path, &key).expect("probe released"), Probe::Free);
	assert!(second.try_lock().expect("second lease after release"));
	second.unlock().expect("release second");
	assert_eq!(platform::probe(&root.join("absent"), &key).expect("probe absent"), Probe::Absent);
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn anchor_missing_is_reported() {
	let root = scratch("anchor");
	let (_, account) = platform::anchor_location().expect("locate anchor");
	assert_eq!(
		platform::anchor_state(&root.join("absent"), &account).expect("inspect"),
		AnchorState::Missing
	);
	let _ = fs::remove_dir_all(&root);
}

/// The anchor has a location even where the environment does not name
/// `ProgramData`: the shell's own folder answers, so no Windows host reads
/// `unsupported`. A child of this test binary runs with the variable removed
/// from its environment block and locates the same anchor.
#[cfg(windows)]
#[test]
fn anchor_location_does_not_rest_on_the_environment() {
	if env::var(CHILD_ROLE).is_ok() {
		assert!(
			env::var_os("ProgramData").is_none(),
			"the child was given ProgramData, so it proves nothing"
		);
		let (path, account) = platform::anchor_location().expect("child locates anchor");
		let path = path.expect("the Windows anchor has a location with no ProgramData");
		println!("{MARK}path={}", path.display());
		println!("{MARK}account={account}");
		return;
	}
	let (path, account) = platform::anchor_location().expect("locate anchor");
	let path = path.expect("the Windows anchor has a location");
	assert!(path.ends_with(&account), "{} does not end with {account}", path.display());
	// Control: this process has the variable, and the anchor rests under its
	// value.
	let from_env = PathBuf::from(env::var_os("ProgramData").expect("the host names ProgramData"));
	assert!(path.starts_with(&from_env), "{} is not under {}", path.display(), from_env.display());
	// The child, whose environment block names no ProgramData, reads the same
	// location from the shell.
	let mut child = Command::new(env::current_exe().expect("test binary"))
		.args([
			"--exact",
			"journal_ns::tests::anchor_location_does_not_rest_on_the_environment",
			"--nocapture",
			"--test-threads=1",
		])
		.env(CHILD_ROLE, "no-program-data")
		.env_remove("ProgramData")
		.stdout(Stdio::piped())
		.spawn()
		.expect("spawn child test process");
	let mut lines = BufReader::new(child.stdout.take().expect("child stdout")).lines();
	let child_path = next_mark(&mut lines);
	let child_account = next_mark(&mut lines);
	child.wait().expect("child ends");
	assert_eq!(child_path, format!("path={}", path.display()));
	assert_eq!(child_account, format!("account={account}"));
}

#[cfg(unix)]
#[test]
fn anchor_mode_and_owner_are_checked() {
	use std::os::unix::fs::PermissionsExt;

	let root = scratch("anchor-mode");
	let anchor = root.join("anchor");
	fs::create_dir(&anchor).expect("create anchor");
	let (_, account) = platform::anchor_location().expect("locate anchor");
	fs::set_permissions(&anchor, fs::Permissions::from_mode(0o755)).expect("chmod 0755");
	assert_eq!(
		platform::anchor_state(&anchor, &account).expect("inspect"),
		AnchorState::InsecureMode
	);
	fs::set_permissions(&anchor, fs::Permissions::from_mode(0o700)).expect("chmod 0700");
	assert_eq!(platform::anchor_state(&anchor, &account).expect("inspect"), AnchorState::Ok);
	let other = if account == "0" { "1" } else { "0" };
	assert_eq!(platform::anchor_state(&anchor, other).expect("inspect"), AnchorState::WrongOwner);
	let _ = fs::remove_dir_all(&root);
}

/// Whether a name written in `root` is found under another case.
fn probe_folds(root: &Path) -> bool {
	fs::write(root.join("fold-probe"), b"").expect("write fold probe");
	root.join("FOLD-PROBE").exists()
}

/// Whether names fold in `root`. The runner temporary directories of macOS and
/// Windows fold by default, so a non-folding one fails the row there.
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn names_fold(root: &Path) -> bool {
	assert!(probe_folds(root), "names do not fold in {}", root.display());
	true
}

/// Whether names fold in `root`. A non-folding directory skips the row here.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn names_fold(root: &Path) -> bool {
	if probe_folds(root) {
		return true;
	}
	println!("skip: names do not fold in {}", root.display());
	false
}

/// Re-run this binary for one row as the child `role`, with `dir` as its
/// directory.
fn spawn_child(row: &str, role: &str, dir: &Path) -> std::process::Child {
	Command::new(env::current_exe().expect("test binary"))
		.args(["--exact", &format!("journal_ns::tests::{row}"), "--nocapture", "--test-threads=1"])
		.env(CHILD_ROLE, role)
		.env(CHILD_DIR, dir)
		.stdin(Stdio::piped())
		.stdout(Stdio::piped())
		.spawn()
		.expect("spawn child test process")
}

fn next_mark(lines: &mut impl Iterator<Item = std::io::Result<String>>) -> String {
	for line in lines {
		let line = line.expect("child stdout");
		if let Some(index) = line.find(MARK) {
			return line[index + MARK.len()..].trim().to_owned();
		}
	}
	panic!("child ended without a mark");
}

fn child_dir() -> PathBuf {
	PathBuf::from(env::var_os(CHILD_DIR).expect("child directory"))
}

#[test]
fn case_alias_gate_contends_across_processes() {
	if let Ok(role) = env::var(CHILD_ROLE) {
		if role == "gate" {
			let mut handle =
				platform::Directory::open(&child_dir().join("sess")).expect("child opens sess");
			println!("{MARK}first={}", handle.try_lock().expect("child gate"));
			let mut line = String::new();
			std::io::stdin()
				.read_line(&mut line)
				.expect("wait for the parent");
			println!("{MARK}second={}", handle.try_lock().expect("child gate again"));
			handle.unlock().expect("child release");
		}
		return;
	}
	let root = scratch("alias-gate");
	if !names_fold(&root) {
		return;
	}
	fs::create_dir(root.join("Sess")).expect("create Sess");
	let mut held =
		platform::Directory::open(&root.join("SESS")).expect("open through the absent alias");
	assert!(held.try_lock().expect("parent gate"));
	let mut child = spawn_child("case_alias_gate_contends_across_processes", "gate", &root);
	let mut lines = BufReader::new(child.stdout.take().expect("child stdout")).lines();
	assert_eq!(next_mark(&mut lines), "first=false");
	held.unlock().expect("parent release");
	child
		.stdin
		.as_mut()
		.expect("child stdin")
		.write_all(b"go\n")
		.expect("signal the child");
	assert_eq!(next_mark(&mut lines), "second=true");
	assert!(child.wait().expect("child exit").success());
	let _ = fs::remove_dir_all(&root);
}

#[test]
fn case_alias_publish_refused_across_processes() {
	if let Ok(role) = env::var(CHILD_ROLE) {
		if role == "publish" {
			let dir = child_dir();
			fs::write(dir.join("stage-b"), b"B").expect("child writes its stage");
			let result = platform::rename_no_replace(
				&dir.join("stage-b"),
				&dir.join("SESS").join("ALPHA.jsonl"),
			);
			println!("{MARK}result={}", code_of(result));
		}
		return;
	}
	let root = scratch("alias-publish");
	if !names_fold(&root) {
		return;
	}
	fs::create_dir(root.join("Sess")).expect("create Sess");
	fs::write(root.join("stage-a"), b"A").expect("write stage a");
	platform::rename_no_replace(&root.join("stage-a"), &root.join("Sess").join("Alpha.jsonl"))
		.expect("parent publishes");
	let mut child = spawn_child("case_alias_publish_refused_across_processes", "publish", &root);
	let mut lines = BufReader::new(child.stdout.take().expect("child stdout")).lines();
	assert_eq!(next_mark(&mut lines), "result=EEXIST");
	assert!(child.wait().expect("child exit").success());
	assert_eq!(fs::read(root.join("Sess").join("Alpha.jsonl")).expect("read published"), b"A");
	assert_eq!(fs::read(root.join("stage-b")).expect("read child stage"), b"B");
	let _ = fs::remove_dir_all(&root);
}
