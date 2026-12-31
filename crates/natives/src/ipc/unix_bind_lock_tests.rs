//! Unit tests of the bind sidecar `<socket>.bind.lock` and of the check of
//! the shared relocation directory, in `unix.rs`.

use std::{
	cell::Cell,
	os::unix::fs::symlink,
	sync::atomic::{AtomicU32, Ordering},
};

use super::*;

/// A new directory of the test's own in the system's temporary directory.
fn scratch(name: &str) -> PathBuf {
	static NEXT: AtomicU32 = AtomicU32::new(0);
	let dir = std::env::temp_dir().join(format!(
		"omp-bind-lock-{}-{}-{name}",
		std::process::id(),
		NEXT.fetch_add(1, Ordering::Relaxed)
	));
	DirBuilder::new().mode(0o700).create(&dir).unwrap();
	dir
}

/// `remove_bind_lock` on `socket`; an error fails the test with its code and
/// message.
fn removed(socket: &Path) -> bool {
	remove_bind_lock(socket).unwrap_or_else(|error| panic!("{}: {}", error.code, error.message))
}

#[test]
fn a_symbolic_link_at_the_sidecar_fails_the_bind_and_stays() {
	let dir = scratch("link");
	let target = dir.join("real.lock");
	fs::write(&target, b"kept").unwrap();
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	symlink(&target, &lock).unwrap();
	let error = bind_locked(socket.clone())
		.err()
		.expect("a bind whose sidecar is a symbolic link must fail");
	assert_eq!(error.code, "ELOOP", "{}", error.message);
	assert!(error.message.contains(&lock.display().to_string()), "{}", error.message);
	assert!(
		fs::symlink_metadata(&lock)
			.unwrap()
			.file_type()
			.is_symlink()
	);
	assert_eq!(fs::read(&target).unwrap(), b"kept");
	assert!(fs::symlink_metadata(&socket).is_err(), "the failed bind made a socket");
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_dangling_symbolic_link_at_the_sidecar_fails_the_bind_and_makes_nothing() {
	let dir = scratch("dangling");
	let target = dir.join("missing.lock");
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	symlink(&target, &lock).unwrap();
	let error = bind_locked(socket.clone())
		.err()
		.expect("a bind whose sidecar is a dangling symbolic link must fail");
	assert_eq!(error.code, "ELOOP", "{}", error.message);
	assert!(error.message.contains(&lock.display().to_string()), "{}", error.message);
	assert!(
		fs::symlink_metadata(&lock)
			.unwrap()
			.file_type()
			.is_symlink()
	);
	assert!(fs::symlink_metadata(&target).is_err(), "the bind made the link's target");
	assert!(fs::symlink_metadata(&socket).is_err(), "the failed bind made a socket");
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_sidecar_the_path_never_names_again_ends_the_acquire_with_an_error() {
	let dir = scratch("bound");
	let lock = dir.join("s.sock.bind.lock");
	let looks = Cell::new(0_u32);
	let error = BindLock::acquire_with(lock.clone(), true, LockWait::Block, |_| {
		looks.set(looks.get() + 1);
		// An acquire that opens past its bound fails here, at once, rather than
		// looping on until the test times out.
		if looks.get() > MAX_LOCK_OPENS {
			return Err(io::Error::other("looked past the bound"));
		}
		Ok((u64::MAX, u64::MAX))
	})
	.err()
	.expect("an acquire whose identity never matches must fail");
	assert_eq!(error.code, "EAGAIN", "{}", error.message);
	assert!(
		error
			.message
			.contains(&format!("{} was replaced {MAX_LOCK_OPENS} times", lock.display())),
		"{}",
		error.message
	);
	assert_eq!(looks.get(), MAX_LOCK_OPENS);
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn remove_bind_lock_removes_a_left_sidecar_and_makes_none() {
	let dir = scratch("remove");
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	fs::write(&lock, b"").unwrap();
	assert!(removed(&socket));
	assert!(fs::symlink_metadata(&lock).is_err(), "the left sidecar is still there");
	assert!(!removed(&socket));
	assert!(fs::symlink_metadata(&lock).is_err(), "removing an absent sidecar made one");
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn remove_bind_lock_leaves_a_symbolic_link() {
	let dir = scratch("remove-link");
	let target = dir.join("real.lock");
	fs::write(&target, b"kept").unwrap();
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	symlink(&target, &lock).unwrap();
	let error =
		remove_bind_lock(&socket).expect_err("removing a sidecar that is a symbolic link must fail");
	assert_eq!(error.code, "ELOOP", "{}", error.message);
	assert!(
		fs::symlink_metadata(&lock)
			.unwrap()
			.file_type()
			.is_symlink()
	);
	assert_eq!(fs::read(&target).unwrap(), b"kept");
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn remove_bind_lock_leaves_a_sidecar_another_process_holds() {
	let dir = scratch("remove-held");
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	fs::write(&lock, b"held").unwrap();
	// A lock on another open file description conflicts as another process's
	// would.
	let holder = OpenOptions::new()
		.read(true)
		.write(true)
		.open(&lock)
		.unwrap();
	holder.lock().unwrap();
	// On a thread of its own, so that a removal that waits for the lock fails
	// this test at the bound below rather than hanging it; that removal ends
	// once the holder lets go.
	let (sent, outcome) = std::sync::mpsc::channel();
	let removal = {
		let socket = socket.clone();
		std::thread::spawn(move || sent.send(remove_bind_lock(&socket)).unwrap())
	};
	let while_held = outcome.recv_timeout(Duration::from_secs(2));
	let content = fs::read(&lock).unwrap();
	drop(holder);
	removal.join().unwrap();
	let error = match while_held {
		Ok(Err(error)) => error,
		Ok(Ok(removed)) => panic!("a removal while another holder has the lock returned {removed}"),
		Err(timeout) => panic!("a removal waited 2 s for the lock another holder has: {timeout}"),
	};
	assert_eq!(error.code, "EBUSY", "{}", error.message);
	assert_eq!(content, b"held");
	assert!(removed(&socket));
	assert!(fs::symlink_metadata(&lock).is_err(), "the released sidecar is still there");
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn remove_bind_lock_fails_and_reports_no_removal_when_the_sidecar_stays() {
	// Root unlinks in a directory it cannot write, so only another user can
	// make the unlink fail. As root the test says so in the skip form that
	// sami-checks reads from a passing test's output (SKIP_MARKER in
	// .github/sami-checks/sc.py), so it reads skipped there, not passed.
	if euid() == 0 {
		eprintln!("skipped: root may unlink in a directory it cannot write; run as nonroot");
		return;
	}
	let dir = scratch("remove-stays");
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	fs::write(&lock, b"").unwrap();
	fs::set_permissions(&dir, Permissions::from_mode(0o500)).unwrap();
	let outcome = remove_bind_lock(&socket);
	fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
	let error = outcome.expect_err("a removal whose unlink fails must fail");
	assert_eq!(error.code, "EACCES", "{}", error.message);
	assert!(fs::symlink_metadata(&lock).is_ok(), "the sidecar is gone");
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_relocation_directory_that_is_a_symbolic_link_fails_the_bind_and_the_removal() {
	let dir = scratch("reloc-link");
	let target = dir.join("target");
	DirBuilder::new().mode(0o700).create(&target).unwrap();
	let relocation = dir.join("omp-reloc");
	symlink(&target, &relocation).unwrap();
	let error = bind_locked_in(relocation.join("b.sock"), &relocation)
		.err()
		.expect("a bind in a relocation directory that is a symbolic link must fail");
	assert_eq!(error.code, "EACCES", "{}", error.message);
	let planted = target.join("r.sock.bind.lock");
	fs::write(&planted, b"kept").unwrap();
	let error = remove_bind_lock_in(&relocation.join("r.sock"), &relocation)
		.expect_err("a removal in a relocation directory that is a symbolic link must fail");
	assert_eq!(error.code, "EACCES", "{}", error.message);
	assert_eq!(fs::read(&planted).unwrap(), b"kept");
	let mut names: Vec<_> = fs::read_dir(&target)
		.unwrap()
		.map(|entry| entry.unwrap().file_name())
		.collect();
	names.sort();
	assert_eq!(names, vec![std::ffi::OsString::from("r.sock.bind.lock")]);
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_relocation_directory_that_is_a_file_fails_the_bind_and_the_removal() {
	let dir = scratch("reloc-file");
	let relocation = dir.join("omp-reloc");
	fs::write(&relocation, b"not a directory").unwrap();
	let error = bind_locked_in(relocation.join("b.sock"), &relocation)
		.err()
		.expect("a bind in a relocation directory that is a file must fail");
	assert_eq!(error.code, "EACCES", "{}", error.message);
	let error = remove_bind_lock_in(&relocation.join("r.sock"), &relocation)
		.expect_err("a removal in a relocation directory that is a file must fail");
	assert_eq!(error.code, "EACCES", "{}", error.message);
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_relocation_directory_open_to_others_is_made_private_and_an_absent_one_is_not_made() {
	let dir = scratch("reloc-mode");
	let relocation = dir.join("omp-reloc");
	DirBuilder::new().mode(0o755).create(&relocation).unwrap();
	fs::set_permissions(&relocation, Permissions::from_mode(0o755)).unwrap();
	assert!(
		open_private_dir(&relocation, euid(), false)
			.unwrap()
			.is_some()
	);
	assert_eq!(fs::symlink_metadata(&relocation).unwrap().mode() & 0o777, 0o700);
	let absent = dir.join("absent");
	assert!(
		!remove_bind_lock_in(&absent.join("r.sock"), &absent)
			.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message))
	);
	assert!(fs::symlink_metadata(&absent).is_err(), "a removal made the relocation directory");
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_relocation_directory_link_reached_by_another_spelling_fails_the_bind_and_the_removal() {
	// Short names: macOS's sockaddr_un holds 104 bytes, and its temporary
	// directory takes about 50 of them.
	let dir = scratch("sp-link");
	let target = dir.join("target");
	DirBuilder::new().mode(0o700).create(&target).unwrap();
	let relocation = dir.join("r");
	symlink(&target, &relocation).unwrap();
	DirBuilder::new().mode(0o700).create(dir.join("a")).unwrap();
	symlink(&dir, dir.join("up")).unwrap();
	let planted = target.join("r.sock.bind.lock");
	fs::write(&planted, b"kept").unwrap();
	// `..` after a real directory, a link to the relocation directory's
	// parent, and a trailing `.`: each names the relocation directory.
	for spelled in [dir.join("a/../r"), dir.join("up/r"), dir.join("r/.")] {
		let error = bind_locked_in(spelled.join("b.sock"), &relocation)
			.err()
			.unwrap_or_else(|| panic!("a bind through {} must fail", spelled.display()));
		assert_eq!(error.code, "EACCES", "{}: {}", spelled.display(), error.message);
		let error = remove_bind_lock_in(&spelled.join("r.sock"), &relocation).expect_err(
			"a removal through another spelling of a linked relocation directory must fail",
		);
		assert_eq!(error.code, "EACCES", "{}: {}", spelled.display(), error.message);
	}
	assert_eq!(fs::read(&planted).unwrap(), b"kept");
	let names: Vec<_> = fs::read_dir(&target)
		.unwrap()
		.map(|entry| entry.unwrap().file_name())
		.collect();
	assert_eq!(names, vec![std::ffi::OsString::from("r.sock.bind.lock")]);
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_relocation_directory_open_to_others_reached_by_another_spelling_is_made_private() {
	// Short names, as in the row above: the bind must fit macOS's sockaddr_un.
	let dir = scratch("sp-mode");
	let relocation = dir.join("r");
	DirBuilder::new().mode(0o755).create(&relocation).unwrap();
	DirBuilder::new().mode(0o700).create(dir.join("a")).unwrap();
	// A parent that exists is left as it is unless the relocation check runs
	// on it, which makes it 0700, as for its own spelling.
	for removal in [false, true] {
		let spelled = dir.join("a/../r");
		fs::set_permissions(&relocation, Permissions::from_mode(0o755)).unwrap();
		if removal {
			assert!(
				!remove_bind_lock_in(&spelled.join("r.sock"), &relocation)
					.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message))
			);
		} else {
			let (listener, bound) = bind_locked_in(spelled.join("b.sock"), &relocation)
				.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message));
			drop(listener);
			release(bound);
		}
		let meta = fs::symlink_metadata(&relocation).unwrap();
		assert_eq!(meta.mode() & 0o777, 0o700, "removal {removal}");
	}
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_sidecar_renamed_before_the_listen_undoes_the_bind_and_the_other_binder_listens() {
	let dir = scratch("renamed-before-listen");
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	let moved = dir.join("moved.lock");
	let other = Cell::new(None);
	// Right after the first binder's bind, before it reads its socket's
	// identity and listens, its sidecar is renamed and a second binder of the
	// path runs to its end: the identity the first then reads is the second's.
	let first = bind_locked_with(socket.clone(), &dir, || {
		fs::rename(&lock, &moved).unwrap();
		other.set(Some(bind_locked_in(socket.clone(), &dir)));
	});
	let second = other
		.take()
		.expect("the second binder ran")
		.unwrap_or_else(|error| panic!("the second binder: {}: {}", error.code, error.message));
	let error = first
		.err()
		.expect("both binders reported listening on one path");
	assert_eq!(error.code, "EAGAIN", "{}", error.message);
	// The path reaches the second binder's listener.
	let _client = StdUnixStream::connect(&socket).unwrap();
	second.0.set_nonblocking(false).unwrap();
	second.0.accept().unwrap();
	// The first binder removed neither the second's socket nor the file it
	// locked, which the path no longer names.
	assert!(
		fs::symlink_metadata(&socket)
			.unwrap()
			.file_type()
			.is_socket()
	);
	assert!(fs::symlink_metadata(&moved).is_ok(), "the renamed sidecar was removed");
	assert!(fs::symlink_metadata(&lock).is_err(), "the second binder's sidecar stayed");
	release(second.1);
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_bind_whose_sidecar_stays_named_listens_and_removes_it() {
	// Control of the row above: the same window with no rename.
	let dir = scratch("kept-before-listen");
	let socket = dir.join("s.sock");
	let (listener, bound) = bind_locked_with(socket.clone(), &dir, || {})
		.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message));
	assert!(fs::symlink_metadata(bind_lock_path(&socket)).is_err(), "the sidecar stayed");
	drop(listener);
	release(bound);
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_bind_undone_with_no_other_binder_leaves_a_stale_socket_the_next_bind_replaces() {
	let dir = scratch("undone-alone");
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	let moved = dir.join("moved.lock");
	let error = bind_locked_with(socket.clone(), &dir, || fs::rename(&lock, &moved).unwrap())
		.err()
		.expect("a bind whose sidecar was renamed must be undone");
	assert_eq!(error.code, "EAGAIN", "{}", error.message);
	// The undone bind left the path as it is: its socket, which no longer
	// listens.
	let refused = StdUnixStream::connect(&socket).expect_err("the undone bind still listens");
	assert_eq!(refused.kind(), io::ErrorKind::ConnectionRefused, "{refused}");
	let (listener, bound) = bind_locked_in(socket.clone(), &dir)
		.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message));
	let _client = StdUnixStream::connect(&socket).unwrap();
	listener.set_nonblocking(false).unwrap();
	listener.accept().unwrap();
	drop(listener);
	release(bound);
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_removal_leaves_a_sidecar_that_replaced_the_locked_one() {
	let dir = scratch("replaced");
	let path = dir.join("s.sock.bind.lock");
	let moved = dir.join("moved.lock");
	// remove (ipcRemoveBindLock) and drop (the end of a bind) each check the
	// file the path names before they unlink it.
	for by_drop in [false, true] {
		let lock = BindLock::acquire(path.clone()).unwrap();
		fs::rename(&path, &moved).unwrap();
		fs::write(&path, b"other").unwrap();
		if by_drop {
			drop(lock);
		} else {
			assert!(!lock.remove().unwrap(), "a removal of a replaced sidecar reported it removed");
		}
		assert_eq!(fs::read(&path).unwrap(), b"other", "by_drop {by_drop}");
		assert!(fs::symlink_metadata(&moved).is_ok(), "by_drop {by_drop}");
		fs::remove_file(&path).unwrap();
		fs::remove_file(&moved).unwrap();
	}
	// Control: with the path untouched, each removes the file.
	for by_drop in [false, true] {
		let lock = BindLock::acquire(path.clone()).unwrap();
		if by_drop {
			drop(lock);
		} else {
			assert!(lock.remove().unwrap());
		}
		assert!(fs::symlink_metadata(&path).is_err(), "by_drop {by_drop}: the sidecar stayed");
	}
	fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_sidecar_a_failed_unlink_left_is_reused_by_the_next_bind() {
	// As in remove_bind_lock_fails_and_reports_no_removal_when_the_sidecar_stays:
	// only a nonroot user's unlink fails in a directory it cannot write.
	if euid() == 0 {
		eprintln!("skipped: root may unlink in a directory it cannot write; run as nonroot");
		return;
	}
	let dir = scratch("unlink-fails");
	let socket = dir.join("s.sock");
	let lock = bind_lock_path(&socket);
	fs::write(&lock, b"").unwrap();
	fs::set_permissions(&dir, Permissions::from_mode(0o500)).unwrap();
	let outcome = bind_locked_in(socket.clone(), &dir);
	fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
	let error = outcome
		.err()
		.expect("a bind in a directory it cannot write must fail");
	assert_eq!(error.code, "EACCES", "{}", error.message);
	assert!(
		fs::symlink_metadata(&lock).is_ok(),
		"the unlink of a 0500 directory removed the sidecar"
	);
	let (listener, bound) = bind_locked_in(socket, &dir)
		.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message));
	assert!(fs::symlink_metadata(&lock).is_err(), "the next bind left the sidecar");
	drop(listener);
	release(bound);
	fs::remove_dir_all(&dir).unwrap();
}

/// Set in the child test process of the row below to the case it runs.
const BARE_NAME_CASE: &str = "OMP_TEST_BIND_LOCK_BARE_NAME_CASE";
/// Set with [`BARE_NAME_CASE`] to the relocation directory of the case.
const BARE_NAME_RELOCATION: &str = "OMP_TEST_BIND_LOCK_BARE_NAME_RELOCATION";

#[test]
fn a_bare_socket_name_in_the_relocation_directory_gets_its_checks() {
	// A bare name binds in the working directory. Each case runs in a child
	// test process whose working directory is the relocation directory: a test
	// that changed its own would change it for every test in this binary.
	if let (Ok(case), Ok(relocation)) =
		(std::env::var(BARE_NAME_CASE), std::env::var(BARE_NAME_RELOCATION))
	{
		bare_name_case(&case, Path::new(&relocation));
		return;
	}
	let module = module_path!();
	let test = format!(
		"{}::a_bare_socket_name_in_the_relocation_directory_gets_its_checks",
		module.split_once("::").map_or(module, |(_, rest)| rest)
	);
	for case in ["mode", "link"] {
		let dir = scratch("bare");
		let relocation = dir.join("r");
		if case == "link" {
			let target = dir.join("target");
			DirBuilder::new().mode(0o700).create(&target).unwrap();
			fs::write(target.join("r.sock.bind.lock"), b"kept").unwrap();
			symlink(&target, &relocation).unwrap();
		} else {
			DirBuilder::new().mode(0o755).create(&relocation).unwrap();
		}
		let output = std::process::Command::new(std::env::current_exe().unwrap())
			.args([test.as_str(), "--exact", "--nocapture", "--test-threads=1"])
			.current_dir(&relocation)
			.env(BARE_NAME_CASE, case)
			.env(BARE_NAME_RELOCATION, &relocation)
			.output()
			.unwrap();
		let stdout = String::from_utf8_lossy(&output.stdout);
		// A filter that matched no test also exits 0.
		assert!(
			output.status.success() && stdout.contains("1 passed"),
			"case {case}: {}\n{stdout}\n{}",
			output.status,
			String::from_utf8_lossy(&output.stderr)
		);
		fs::remove_dir_all(&dir).unwrap();
	}
}

/// One case of the row above, run with the working directory at `relocation`
/// (for `link`, at the directory the link names).
fn bare_name_case(case: &str, relocation: &Path) {
	match case {
		// As for an absolute spelling, a bind and a removal make an open
		// relocation directory private.
		"mode" => {
			for removal in [false, true] {
				fs::set_permissions(relocation, Permissions::from_mode(0o755)).unwrap();
				if removal {
					assert!(
						!remove_bind_lock_in(Path::new("r.sock"), relocation)
							.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message))
					);
				} else {
					let (listener, bound) = bind_locked_in(PathBuf::from("b.sock"), relocation)
						.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message));
					drop(listener);
					release(bound);
				}
				let meta = fs::symlink_metadata(relocation).unwrap();
				assert_eq!(meta.mode() & 0o777, 0o700, "removal {removal}");
			}
		},
		// A link at the relocation directory fails both, and the bind makes
		// nothing in the directory it names.
		"link" => {
			let error = bind_locked_in(PathBuf::from("b.sock"), relocation)
				.err()
				.expect("a bind of a bare name through a linked relocation directory must fail");
			assert_eq!(error.code, "EACCES", "{}", error.message);
			let error = remove_bind_lock_in(Path::new("r.sock"), relocation)
				.expect_err("a removal of a bare name through a linked relocation directory must fail");
			assert_eq!(error.code, "EACCES", "{}", error.message);
			assert_eq!(fs::read("r.sock.bind.lock").unwrap(), b"kept");
			let names: Vec<_> = fs::read_dir(".")
				.unwrap()
				.map(|entry| entry.unwrap().file_name())
				.collect();
			assert_eq!(names, vec![std::ffi::OsString::from("r.sock.bind.lock")]);
		},
		_ => panic!("unknown case {case}"),
	}
}
