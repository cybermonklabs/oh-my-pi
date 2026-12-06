//! pi's extras through a [`Session`]: utilities and process builtins as engine
//! tasks, the command-running extras as tool calls, pi's gates, and the
//! withheld `suspend`, with real processes.

#![cfg(unix)]

use std::{
	io::{self, Read as _, Seek as _},
	os::unix::ffi::OsStrExt as _,
	path::Path,
	sync::Arc,
	time::{Duration, Instant},
};

use async_trait::async_trait;
use bstr::BString;
use omp_vfs::{FileHandle, FileSystem, FileType, Metadata, OpenOptions, Permissions, ReadDir};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
	session::{RunStdio, Session, SessionConfig},
	vfs::VfsFs,
};

/// The process environment without pi's switches, plus `extra`.
fn env_with(extra: &[(&str, &str)]) -> Vec<(BString, BString)> {
	std::env::vars_os()
		.filter(|(name, _)| !name.as_bytes().starts_with(b"PI_"))
		.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
		.chain(
			extra
				.iter()
				.map(|&(k, v)| (BString::from(k), BString::from(v))),
		)
		.collect()
}

fn session_in(dir: &Path, extra: &[(&str, &str)]) -> Session {
	Session::new(SessionConfig {
		env:             env_with(extra),
		cwd:             BString::from(dir.as_os_str().as_bytes()),
		fs:              Box::new(crate::sys::StdFs::default()),
		vfs:             None,
		runtime:         tokio::runtime::Handle::current(),
		extras:          None,
		output_decoding: None,
	})
	.unwrap()
}

fn session() -> Session {
	session_in(&std::env::current_dir().unwrap(), &[])
}

struct Ran {
	status:    i32,
	cancelled: bool,
	stdout:    String,
	stderr:    String,
	elapsed:   Duration,
}

fn read_back(mut file: std::fs::File) -> String {
	file.rewind().unwrap();
	let mut text = String::new();
	file.read_to_string(&mut text).unwrap();
	text
}

async fn run_with(s: &mut Session, command: &str, cancel: CancellationToken) -> Ran {
	let (out, err) = (tempfile::tempfile().unwrap(), tempfile::tempfile().unwrap());
	let stdio = RunStdio {
		stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
		stdout: Some(out.try_clone().unwrap()),
		stderr: Some(err.try_clone().unwrap()),
	};
	let started = Instant::now();
	let outcome = s.run(command, stdio, cancel).await.unwrap();
	Ran {
		status:    outcome.status,
		cancelled: outcome.cancelled,
		stdout:    read_back(out),
		stderr:    read_back(err),
		elapsed:   started.elapsed(),
	}
}

async fn run(s: &mut Session, command: &str) -> Ran {
	run_with(s, command, CancellationToken::new()).await
}

/// stdout of `command`, which must succeed.
async fn out(s: &mut Session, command: &str) -> String {
	let ran = run(s, command).await;
	assert_eq!(ran.status, 0, "{command}: stderr {:?}", ran.stderr);
	ran.stdout
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sort_is_pis_extra() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | sort").await, "a\nb\n");
	assert_eq!(out(&mut s, "type sort").await, "sort is a shell builtin\n");
	assert_eq!(out(&mut s, "command -v sort").await, "sort\n");
	// No PATH needed: the extra is not a program.
	assert_eq!(out(&mut s, "(PATH=/nonexistent; printf 'b\\na\\n' | sort)").await, "a\nb\n");
	// Process builtins are extras too.
	assert_eq!(out(&mut s, "type -t sleep ps").await, "builtin\nbuiltin\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extras_compose_with_builtins_and_each_other() {
	let mut s = session();
	assert_eq!(out(&mut s, "echo x | cat | head -n1").await, "x\n");
	assert_eq!(out(&mut s, "printf '1\\n2\\n3\\n' | cat | head -n1").await, "1\n");
	assert_eq!(
		out(&mut s, "printf 'b\\na\\n' | sort | while read -r l; do echo \"<$l>\"; done").await,
		"<a>\n<b>\n"
	);
	assert_eq!(out(&mut s, "x=$(printf 'b\\na\\n' | sort); echo \"[$x]\"").await, "[a\nb]\n");
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | sort | tr a-z A-Z").await, "A\nB\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_extra_reads_no_input_it_does_not_use() {
	let mut s = session();
	// `basename` never reads fd 0: the loop keeps every line.
	assert_eq!(
		out(&mut s, "printf 'a\\nb\\nc\\n' | while read -r l; do basename \"/x/$l\"; done").await,
		"a\nb\nc\n"
	);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failures_keep_their_status() {
	let mut s = session();
	let ran = run(&mut s, "sort < /definitely/missing").await;
	assert_eq!(ran.status, 1, "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("/definitely/missing"), "stderr: {:?}", ran.stderr);
	let ran = run(&mut s, "sort /definitely/missing").await;
	assert_ne!(ran.status, 0);
	assert!(ran.stderr.starts_with("sort: "), "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("No such file or directory"), "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn background_extras_are_jobs() {
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let ran = run(
		&mut s,
		"printf 'b\\na\\n' > in.txt; sort < in.txt > out.txt & wait $!; echo \"status $?\"; cat \
		 out.txt",
	)
	.await;
	assert_eq!(
		(ran.status, ran.stdout.as_str()),
		(0, "status 0\na\nb\n"),
		"stderr: {:?}",
		ran.stderr
	);
	assert_eq!(out(&mut s, "sleep 0.1 & sleep 0.1 & wait; echo done").await, "done\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_ends_an_extra_promptly() {
	let mut s = session();
	let cancel = CancellationToken::new();
	let trigger = cancel.clone();
	tokio::spawn(async move {
		tokio::time::sleep(Duration::from_millis(200)).await;
		trigger.cancel();
	});
	let ran = run_with(&mut s, "sleep 30", cancel).await;
	assert!(ran.cancelled);
	assert!(ran.elapsed < Duration::from_secs(5), "took {:?}", ran.elapsed);
	// The session stays usable.
	assert_eq!(out(&mut s, "echo alive").await, "alive\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pis_switches_hand_utilities_to_path() {
	let dir = std::env::current_dir().unwrap();
	let mut off = session_in(&dir, &[("PI_DISABLE_UUTILS_BUILTINS", "1")]);
	assert_eq!(out(&mut off, "type -t sort").await, "file\n");
	assert_eq!(out(&mut off, "printf 'b\\na\\n' | sort").await, "a\nb\n");
	assert_eq!(out(&mut off, "type -t sleep").await, "builtin\n", "process builtins stay");
	let mut rm_off = session_in(&dir, &[("PI_DISABLE_RM_BUILTIN", "1")]);
	assert_eq!(out(&mut rm_off, "type -t rm mv").await, "file\nbuiltin\n");
	let mut destructive = session_in(&dir, &[("PI_DISABLE_UUTILS_DESTRUCTIVE", "true")]);
	assert_eq!(out(&mut destructive, "type -t cp cat").await, "file\nbuiltin\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_runs_its_command_through_the_shell() {
	let mut s = session();
	assert_eq!(out(&mut s, "type -t env xargs find").await, "builtin\nbuiltin\nbuiltin\n");
	assert_eq!(out(&mut s, "env FOO=1 sh -c 'echo $FOO'").await, "1\n");
	assert_eq!(out(&mut s, "HOME=/h; env -u HOME sh -c 'echo ${HOME-unset}'").await, "unset\n");
	assert_eq!(out(&mut s, "env -i FOO=2 sh -c 'echo \"$FOO-${HOME-none}\"'").await, "2-none\n");
	assert_eq!(out(&mut s, "env -i FOO=2 printenv FOO").await, "2\n");
	// The change stays in the command's subshell.
	assert_eq!(out(&mut s, "export BAR=x; env BAR=y true; echo $BAR").await, "x\n");
	// Its stdin is the caller's.
	assert_eq!(out(&mut s, "echo piped | env cat").await, "piped\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_clear_and_unset_remove_inherited_non_shell_entries() {
	// What a program spawned with an empty environment sees anyway: a test
	// runner may add variables to every process this one spawns (cango's
	// tracer adds `CANGO_TRACE`).
	let injected = std::process::Command::new("/usr/bin/env")
		.env_clear()
		.output()
		.unwrap()
		.stdout;
	let injected: Vec<&[u8]> = injected
		.split(|&b| b == b'\n')
		.filter_map(|line| line.split(|&b| b == b'=').next())
		.filter(|name| !name.is_empty())
		.collect();
	let own = |out: String| -> String {
		let mut kept = String::new();
		for line in out.lines() {
			if !injected.contains(&line.split('=').next().unwrap_or_default().as_bytes()) {
				kept.push_str(line);
				kept.push('\n');
			}
		}
		kept
	};
	let mut s = session_in(&std::env::current_dir().unwrap(), &[
		("PI_PROBE-DASH", "1"),
		("PI_PROBE_PLAIN", "1"),
	]);
	let plain = out(&mut s, "/usr/bin/env").await;
	assert!(plain.lines().any(|line| line == "PI_PROBE-DASH=1"));
	assert!(plain.lines().any(|line| line == "PI_PROBE_PLAIN=1"));
	assert_eq!(own(out(&mut s, "env -i /usr/bin/env").await), "");
	assert_eq!(own(out(&mut s, "env -i A=1 /usr/bin/env").await), "A=1\n");
	assert_eq!(own(out(&mut s, "env -i 'PI_PROBE-DASH=2' /usr/bin/env").await), "PI_PROBE-DASH=2\n");
	// A command-prefix assignment shadows the exported global: clearing or
	// removing the binding must not uncover the global's value.
	assert_eq!(own(out(&mut s, "PI_PROBE_PLAIN=temp env -i /usr/bin/env").await), "");
	let shadowed = out(&mut s, "PI_PROBE_PLAIN=temp env -u PI_PROBE_PLAIN /usr/bin/env").await;
	assert!(
		!shadowed
			.lines()
			.any(|line| line.starts_with("PI_PROBE_PLAIN="))
	);
	assert_eq!(
		own(out(&mut s, "f() { local -x PI_PROBE_PLAIN=local; env -i /usr/bin/env; }; f").await),
		""
	);
	let unset = out(&mut s, "env -u 'PI_PROBE-DASH' /usr/bin/env").await;
	assert!(!unset.lines().any(|line| line.starts_with("PI_PROBE-DASH=")));
	assert!(unset.lines().any(|line| line == "PI_PROBE_PLAIN=1"));
}

/// `env` goes on past a `PATH` candidate whose `#!` interpreter lies under a
/// file: `execve` refuses it with `ENOTDIR`, which `execvp` passes over, as it
/// does `ENOENT`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_goes_on_past_a_script_whose_interpreter_is_under_a_file() {
	use std::os::unix::fs::{PermissionsExt as _, symlink};

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for sub in ["a", "b"] {
		std::fs::create_dir(root.join(sub)).unwrap();
	}
	std::fs::write(root.join("plain"), "data").unwrap();
	std::fs::write(root.join("a/foo"), format!("#!{}/plain/x\n", root.display())).unwrap();
	std::fs::set_permissions(root.join("a/foo"), std::fs::Permissions::from_mode(0o755)).unwrap();
	symlink("/bin/echo", root.join("b/foo")).unwrap();
	let line = format!("PATH={r}/a:{r}/b env foo went-on; echo \"status $?\"", r = root.display());
	let ran = run(&mut session_in(&root, &[]), &line).await;
	assert_eq!(ran.stdout, "went-on\nstatus 0\n", "{line}: stderr {:?}", ran.stderr);
}

/// `command` with a `PATH` whose only entry is a file (`ENOTDIR` for every
/// name searched in it), followed by `echo "status $?"`.
async fn with_a_file_for_path(command: &str) -> Ran {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	std::fs::write(root.join("plain"), "data").unwrap();
	let line = format!("PATH={}/plain {command}; echo \"status $?\"", root.display());
	run(&mut session_in(&root, &[]), &line).await
}

/// A `PATH` search that ends with an error other than `ENOENT` ends `env` with
/// it, as `execvp` returns it: `env` exits 126 for every such error (127 only
/// for `ENOENT`). A `PATH` entry that is a file makes it `ENOTDIR`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_exits_126_where_a_path_entry_is_a_file() {
	let ran = with_a_file_for_path("env foo").await;
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 126\n", "env: 'foo': Not a directory\n")
	);
}

/// The same for a name the shell runs itself (`sh`): a search that ends with
/// an error other than `ENOENT` finds no program for the shell to stand in
/// for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_does_not_run_the_shells_own_sh_where_a_path_entry_is_a_file() {
	let ran = with_a_file_for_path("env sh -c :").await;
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 126\n", "env: 'sh': Not a directory\n")
	);
}

/// An error that `execvp` does not pass over ends the search at that
/// candidate, with it: a symlink loop is `ELOOP`, and a later entry that has
/// the program is not tried.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_stops_its_path_search_at_a_candidate_execve_refuses() {
	use std::os::unix::fs::symlink;

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for sub in ["a", "b"] {
		std::fs::create_dir(root.join(sub)).unwrap();
	}
	symlink("foo", root.join("a/foo")).unwrap();
	symlink("/bin/echo", root.join("b/foo")).unwrap();
	let line = format!("PATH={r}/a:{r}/b env foo went-on; echo \"status $?\"", r = root.display());
	let ran = run(&mut session_in(&root, &[]), &line).await;
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 126\n", "env: 'foo': Too many levels of symbolic links\n"),
		"{line}"
	);
}

/// The other ends of `execvp`'s search: a candidate that cannot be executed is
/// remembered while the search goes on to run a later one, and is the error
/// where none runs, even past a later `ENOTDIR` (126); a search whose last
/// candidate is missing ends with `ENOENT` (127), and runs the shell's own
/// `sh` where `PATH` has none.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_ends_its_path_search_with_eacces_or_enoent() {
	use std::os::unix::fs::{PermissionsExt as _, symlink};

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for sub in ["a", "b"] {
		std::fs::create_dir(root.join(sub)).unwrap();
	}
	std::fs::write(root.join("plain"), "data").unwrap();
	std::fs::write(root.join("a/foo"), "#!/bin/sh\n").unwrap();
	std::fs::set_permissions(root.join("a/foo"), std::fs::Permissions::from_mode(0o644)).unwrap();
	symlink("/bin/echo", root.join("b/foo")).unwrap();
	let r = root.display();
	let denied = "env: 'foo': Permission denied\n";
	let missing = "env: 'foo': No such file or directory\n";
	for (path, command, status, stdout, stderr) in [
		(format!("{r}/a:{r}/b"), "env foo went-on", 0, "went-on\n", ""),
		(format!("{r}/a"), "env foo", 126, "", denied),
		(format!("{r}/a:{r}/plain"), "env foo", 126, "", denied),
		(format!("{r}/plain:{r}/none"), "env foo", 127, "", missing),
		(format!("{r}/none"), "env foo", 127, "", missing),
		(format!("{r}/plain:{r}/none"), "env sh -c 'echo ran'", 0, "ran\n", ""),
	] {
		let line = format!("PATH={path} {command}; echo \"status $?\"");
		let ran = run(&mut session_in(&root, &[]), &line).await;
		let expected = (format!("{stdout}status {status}\n"), stderr);
		assert_eq!((ran.stdout, ran.stderr.as_str()), (expected.0, expected.1), "{line}");
	}
}

/// A `PATH` entry of `PATH_MAX` bytes or more is passed over, as musl's
/// `execvp` skips it (glibc's passes over it too, then tries the current
/// directory, which holds no `echo` or `foo` here): the search goes on to a
/// later entry, and an overlong last entry leaves the search ending with what
/// the earlier entries left (`ENOENT`, 127; `EACCES`, 126). Where
/// `/usr/bin/env` is GNU's, it runs each case too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_passes_over_a_path_entry_of_path_max_bytes_or_more() {
	use std::os::unix::{
		fs::{PermissionsExt as _, symlink},
		process::CommandExt as _,
	};

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for sub in ["a", "b"] {
		std::fs::create_dir(root.join(sub)).unwrap();
	}
	std::fs::write(root.join("a/foo"), "#!/bin/sh\n").unwrap();
	std::fs::set_permissions(root.join("a/foo"), std::fs::Permissions::from_mode(0o644)).unwrap();
	symlink("/bin/echo", root.join("b/foo")).unwrap();
	let long = "x".repeat(5000);
	let r = root.display();
	let gnu_env = std::process::Command::new("/usr/bin/env")
		.arg("--version")
		.output()
		.is_ok_and(|out| {
			String::from_utf8_lossy(&out.stdout)
				.lines()
				.next()
				.is_some_and(|line| line.contains("(GNU coreutils)"))
		});
	let denied = "env: 'foo': Permission denied\n";
	let missing = "env: 'foo': No such file or directory\n";
	for (path, command, status, stdout, stderr) in [
		(format!("{long}:/bin"), "env echo ok", 0, "ok\n", ""),
		(format!("{long}:{r}/b"), "env foo went-on", 0, "went-on\n", ""),
		(format!("{r}/none:{long}"), "env foo", 127, "", missing),
		(format!("{r}/a:{long}"), "env foo", 126, "", denied),
	] {
		let line = format!("PATH={path} {command}; echo \"status $?\"");
		let case = format!("PATH=<{} bytes> {command}", path.len());
		let ran = run(&mut session_in(&root, &[]), &line).await;
		let expected = (format!("{stdout}status {status}\n"), stderr);
		assert_eq!((ran.stdout, ran.stderr.as_str()), (expected.0, expected.1), "{case}");
		if !gnu_env {
			continue;
		}
		let gnu = std::process::Command::new("/usr/bin/env")
			.arg0("env")
			.args(command.split_whitespace().skip(1))
			.current_dir(&root)
			.env("PATH", &path)
			.env("LC_ALL", "C")
			.stdin(std::process::Stdio::null())
			.output()
			.unwrap();
		let gnu = (
			gnu.status.code(),
			String::from_utf8_lossy(&gnu.stdout).into_owned(),
			String::from_utf8_lossy(&gnu.stderr).into_owned(),
		);
		let expected = (Some(status), stdout.to_owned(), stderr.to_owned());
		assert_eq!(gnu, expected, "{case}: /usr/bin/env itself");
	}
}

/// Creates a real directory under `root` whose full pathname is longer than
/// `PATH_MAX` bytes, stepping down with `mkdirat`/`openat` so the test
/// process's own working directory never moves.
#[cfg(target_os = "linux")]
fn overlong_dir(root: &Path) -> std::path::PathBuf {
	use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};

	let mut dir: OwnedFd = std::fs::File::open(root).unwrap().into();
	let mut full = root.to_path_buf();
	let seg = "d".repeat(200);
	let c_seg = std::ffi::CString::new(seg.as_str()).unwrap();
	while full.as_os_str().as_encoded_bytes().len() <= crate::sys::PATH_MAX {
		// SAFETY: `dir` is an open directory fd and `c_seg` is NUL-terminated.
		let rc = unsafe { libc::mkdirat(dir.as_raw_fd(), c_seg.as_ptr(), 0o755) };
		assert_eq!(rc, 0, "mkdirat failed: {}", io::Error::last_os_error());
		// SAFETY: `dir` is an open directory fd and `c_seg` is NUL-terminated.
		let next = unsafe {
			libc::openat(
				dir.as_raw_fd(),
				c_seg.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
			)
		};
		assert!(next >= 0, "openat failed: {}", io::Error::last_os_error());
		// SAFETY: `next` is a fresh open file descriptor owned here.
		dir = unsafe { OwnedFd::from_raw_fd(next) };
		full.push(&seg);
	}
	full
}

/// Under an absolute `cwd` longer than `PATH_MAX` bytes, a relative `PATH`
/// entry whose joined candidate reaches `PATH_MAX` only because of `cwd` is
/// passed over rather than ending the search at 126, so `env` and `xargs`
/// reach `/bin` and the shell's own `sh`, as on `main`; a relative name with a
/// slash that only `cwd` makes too long is missing (127), as on `main`. A
/// relative candidate that is itself too long (a component over `NAME_MAX`)
/// still ends at 126.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_and_xargs_pass_over_a_relative_path_entry_under_an_overlong_cwd() {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	let deep = overlong_dir(&root);
	let long_name = "n".repeat(300);
	let long_dir = "a".repeat(300);
	let cases = [
		("PATH=.:/bin env sh -c :".to_owned(), 0, "", String::new()),
		("PATH=:/bin env sh -c :".to_owned(), 0, "", String::new()),
		("PATH=.:/bin xargs sh -c :".to_owned(), 0, "", String::new()),
		(
			"env ./missing".to_owned(),
			127,
			"",
			"env: './missing': No such file or directory\n".to_owned(),
		),
		("env bin/foo".to_owned(), 127, "", "env: 'bin/foo': No such file or directory\n".to_owned()),
		(
			"xargs ./missing".to_owned(),
			127,
			"",
			"xargs: ./missing: No such file or directory\n".to_owned(),
		),
		(
			format!("PATH=. env {long_name}"),
			126,
			"",
			format!("env: '{long_name}': File name too long\n"),
		),
		(
			format!("PATH={long_dir}:/bin env sh -c :"),
			126,
			"",
			"env: 'sh': File name too long\n".to_owned(),
		),
	];
	let mut s = session_in(&deep, &[("LC_ALL", "C")]);
	let mut outcomes = Vec::new();
	let mut expected = Vec::new();
	for (command, status, stdout, stderr) in cases {
		let ran = run(&mut s, &command).await;
		outcomes.push((command.clone(), ran.status, ran.stdout, ran.stderr));
		expected.push((command, status, stdout.to_owned(), stderr));
	}
	assert_eq!(outcomes, expected, "cwd len {}", deep.as_os_str().as_encoded_bytes().len());
}

/// Under an absolute `cwd` longer than `PATH_MAX` bytes, a script on an
/// absolute `PATH` entry whose `#!` interpreter is relative is not refused for
/// the `ENAMETOOLONG` that only the joined `cwd` gives: the kernel would
/// resolve the interpreter from the working directory, so the lookup leaves
/// the script to the run without looking the interpreter up, and `env` and
/// `xargs` run the shell's own `sh` in its place, as on `main`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_and_xargs_run_a_script_with_a_relative_interpreter_under_an_overlong_cwd() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	std::fs::create_dir(root.join("a")).unwrap();
	std::fs::write(root.join("a/sh"), "#!interp\n").unwrap();
	std::fs::set_permissions(root.join("a/sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
	let deep = overlong_dir(&root);
	let r = root.display();
	let commands = [format!("PATH={r}/a env sh -c :"), format!("PATH={r}/a xargs sh -c :")];
	let mut s = session_in(&deep, &[("LC_ALL", "C")]);
	let mut outcomes = Vec::new();
	let mut expected = Vec::new();
	for command in commands {
		let ran = run(&mut s, &command).await;
		outcomes.push((command.clone(), ran.status, ran.stdout, ran.stderr));
		expected.push((command, 0, String::new(), String::new()));
	}
	assert_eq!(outcomes, expected, "cwd len {}", deep.as_os_str().as_encoded_bytes().len());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_runs_builtins_and_programs() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf '1\\n2\\n' | xargs -n1 echo").await, "1\n2\n");
	assert_eq!(out(&mut s, "echo hi | xargs sh -c 'echo \"[$1]\"' sh").await, "[hi]\n");
	assert_eq!(out(&mut s, "echo hi | xargs /bin/echo").await, "hi\n");
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | xargs -n1 echo | sort").await, "a\nb\n");
}

/// `tail -f` writing into an engine pipe (no native handle) notices while
/// idle that the extra reading it exited, as it does on a native pipe.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tail_follow_stops_once_the_extra_reading_it_exits() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("log"), "first\nsecond\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	let ran = tokio::time::timeout(Duration::from_secs(20), run(&mut s, "tail -f log | head -n1"))
		.await
		.expect("tail -f kept following after head exited");
	assert_eq!(ran.stdout, "first\n", "stderr: {:?}", ran.stderr);
}

/// Files an extra creates get the shell's `umask`, whether it runs as a task
/// (`touch`, `mkdir`) or a tool call (`find -fprint`), looser or stricter
/// than the process's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extras_create_files_under_the_shell_umask() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let mode = |name: &str| {
		std::fs::metadata(dir.path().join(name))
			.unwrap()
			.permissions()
			.mode()
			& 0o777
	};
	out(&mut s, "umask 077; touch strict; mkdir strict-dir; find . -maxdepth 0 -fprint strict-find")
		.await;
	assert_eq!(mode("strict"), 0o600);
	assert_eq!(mode("strict-dir"), 0o700);
	assert_eq!(mode("strict-find"), 0o600);
	out(&mut s, "umask 000; touch loose; mkdir loose-dir; find . -maxdepth 0 -fprint loose-find")
		.await;
	assert_eq!(mode("loose"), 0o666);
	assert_eq!(mode("loose-dir"), 0o777);
	assert_eq!(mode("loose-find"), 0o666);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_does_not_run_functions_and_reports_missing_commands() {
	let mut s = session();
	// pi's runner never ran shell functions: `f` is looked up as a program.
	let ran = run(&mut s, "f(){ echo fn; }; echo a | xargs f; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 127\n", "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("xargs: f"), "stderr: {:?}", ran.stderr);
	let ran = run(&mut s, "echo a | xargs no-such-command-here; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 127\n", "stderr: {:?}", ran.stderr);
}

/// `command` in a directory that holds one file, `x`, with a `PATH` whose
/// first entry has `foo` as a symlink loop and whose second has `foo` as
/// `/bin/echo`, followed by `echo "status $?"`. `execvp` ends its search at
/// the loop with `ELOOP`, so `foo` does not run.
async fn with_a_symlink_loop_first_on_path(command: &str) -> Ran {
	use std::os::unix::fs::symlink;

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for sub in ["a", "b"] {
		std::fs::create_dir(root.join(sub)).unwrap();
	}
	symlink("foo", root.join("a/foo")).unwrap();
	symlink("/bin/echo", root.join("b/foo")).unwrap();
	std::fs::write(root.join("x"), "x\n").unwrap();
	let line = format!("PATH={r}/a:{r}/b; {command}; echo \"status $?\"", r = root.display());
	run(&mut session_in(&root, &[]), &line).await
}

/// `xargs` prints the error that ends a `PATH` search as `strerror` words,
/// with no ` (os error N)` suffix: a symlink loop is `ELOOP`, and `xargs`
/// exits 126.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_prints_a_path_search_error_as_strerror_words() {
	let ran = with_a_symlink_loop_first_on_path("echo x | xargs foo").await;
	assert!(!ran.stderr.contains(" (os error "), "stderr: {:?}", ran.stderr);
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 126\n", "xargs: Command could not be run: Too many levels of symbolic links\n")
	);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_runs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("x"), "hello\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	assert_eq!(out(&mut s, "find . -name x -exec echo {} \\;").await, "./x\n");
	assert_eq!(out(&mut s, "find . -name x -exec cat {} +").await, "hello\n");
}

/// `sh` behind a symlink at a path of about 3500 bytes (the directory goes
/// with the guard). Linux's `execve` copies the program's path onto the new
/// stack with the command line, while xargs counts only the command line
/// and the environment against `sysconf(_SC_ARG_MAX)`, with 2048 bytes to
/// spare: Linux refuses a line xargs filled.
#[cfg(target_os = "linux")]
fn sh_at_a_long_path() -> (tempfile::TempDir, String) {
	let dir = tempfile::tempdir().unwrap();
	let mut path = dir.path().to_path_buf();
	while path.as_os_str().len() < 3300 {
		path.push("d".repeat(250));
	}
	std::fs::create_dir_all(&path).unwrap();
	path.push("sh");
	std::os::unix::fs::symlink("/bin/sh", &path).unwrap();
	let path = path.into_os_string().into_string().unwrap();
	assert!(path.len() < 4000, "{} bytes is too close to PATH_MAX", path.len());
	(dir, path)
}

/// A `sh -c` script that prints an `@ N` line for its N arguments, then
/// each of them on a line of its own.
#[cfg(target_os = "linux")]
const SHOW_ARGS: &str = r#"echo "@ $#"; printf "%s\n" "$@""#;

/// The arguments of each line [`SHOW_ARGS`] ran, in order.
#[cfg(target_os = "linux")]
fn lines_run(stdout: &str) -> Vec<Vec<&str>> {
	let mut lines: Vec<(usize, Vec<&str>)> = Vec::new();
	for row in stdout.lines() {
		match row.strip_prefix("@ ") {
			Some(count) => lines.push((count.parse().unwrap(), Vec::new())),
			None => lines
				.last_mut()
				.expect("an argument before any line")
				.1
				.push(row),
		}
	}
	for (count, args) in &lines {
		assert_eq!(*count, args.len(), "a line printed its arguments whole");
	}
	lines.into_iter().map(|(_, args)| args).collect()
}

/// Words of 255 bytes, more than one line holds, written one per line to
/// `words` in `dir`.
#[cfg(target_os = "linux")]
fn words_past_a_full_line(dir: &Path) -> Vec<String> {
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	let words: Vec<String> = (0..arg_max / 256)
		.map(|i| format!("{i:07}{}", "x".repeat(248)))
		.collect();
	std::fs::write(dir.join("words"), words.join("\n") + "\n").unwrap();
	words
}

/// Whether the running kernel refuses as too long (`E2BIG`) an `execve` of
/// `argv` from `cwd` with the environment of a session made with `extra`;
/// the program runs to its end otherwise, its output discarded. Panics on
/// any other failure.
///
/// The kernels count different things. Linux counts the program's path, and
/// a pointer for each argument and environment entry, against a quarter of
/// the stack rlimit; gVisor counts the argument strings alone against 2
/// MiB, and the environment apart. xargs and find size a line as Linux
/// does, but less 2048 bytes and with an environment that may not be the
/// command's. So a test of a line the kernel may refuse asks it, and holds
/// the utility to its answer.
#[cfg(target_os = "linux")]
fn kernel_refuses(argv: &[&str], extra: &[(&str, &str)], cwd: &Path) -> bool {
	use std::{ffi::OsStr, process::Stdio};

	let mut command = std::process::Command::new(argv[0]);
	command.args(&argv[1..]).current_dir(cwd).env_clear();
	for (name, value) in env_with(extra) {
		command.env(OsStr::from_bytes(&name), OsStr::from_bytes(&value));
	}
	command
		.stdin(Stdio::null())
		.stdout(Stdio::null())
		.stderr(Stdio::null());
	match command.spawn() {
		Ok(mut child) => {
			child.wait().unwrap();
			false
		},
		Err(error) if error.raw_os_error() == Some(libc::E2BIG) => true,
		Err(error) => panic!("exec of a {}-word line failed otherwise: {error}", argv.len()),
	}
}

/// xargs in the shell: a full line the kernel refuses as too long runs
/// again as two halves, with nothing printed for the refusal, and every
/// argument still runs once, in order; one argument too long on its own is
/// xargs' error, GNU's, printed once. The test asks the kernel about each
/// line ([`kernel_refuses`]) and holds xargs to the answer.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_splits_a_line_the_kernel_refuses_as_too_long() {
	let dir = tempfile::tempdir().unwrap();
	let words = words_past_a_full_line(dir.path());
	let mut s = session_in(dir.path(), &[]);
	let (_long, sh) = sh_at_a_long_path();
	let ran = run(&mut s, &format!("xargs -t -a words {sh} -c '{SHOW_ARGS}' sh")).await;
	// `-t` traces each line before it is tried.
	let (traces, reported): (Vec<&str>, Vec<&str>) =
		ran.stderr.lines().partition(|line| line.starts_with(&sh));
	assert_eq!((ran.status, reported), (0, vec![]), "every line runs, and nothing else");
	let lines = lines_run(&ran.stdout);
	assert!(lines.concat() == words, "the arguments did not each run once, in order");
	let tried: Vec<usize> = traces
		.iter()
		.map(|trace| trace.split(' ').filter(|word| word.len() == 255).count())
		.collect();
	let full = tried[0];
	let line: Vec<&str> = [sh.as_str(), "-c", SHOW_ARGS, "sh"]
		.into_iter()
		.chain(words[..full].iter().map(String::as_str))
		.collect();
	if kernel_refuses(&line, &[], dir.path()) {
		let next = tried.get(1);
		assert!(
			lines[0].len() < full && next == Some(&(full / 2)),
			"the kernel refuses the full line of {full}, which ran as {}, then {next:?}",
			lines[0].len()
		);
	} else {
		assert_eq!(lines[0].len(), full, "the kernel runs the full line, so xargs must too");
	}

	// One argument that fits xargs' count after the long path (a full
	// line's arguments, 256 bytes and an argv pointer each, less a margin).
	let big = "x".repeat(full * (256 + size_of::<*const u8>()) - 128);
	std::fs::write(dir.path().join("big"), format!("{big}\n")).unwrap();
	let ran = run(&mut s, &format!("xargs -a big {sh} -c '{SHOW_ARGS}' sh")).await;
	let line = [sh.as_str(), "-c", SHOW_ARGS, "sh", big.as_str()];
	if kernel_refuses(&line, &[], dir.path()) {
		assert_eq!((ran.status, ran.stdout.as_str()), (1, ""), "{}", ran.stderr);
		assert_eq!(ran.stderr, "xargs: can't call exec() due to argument size restrictions\n");
	} else {
		assert_eq!((ran.status, ran.stderr.as_str()), (0, ""));
		assert!(lines_run(&ran.stdout) == [[big.as_str()]], "the argument did not run");
	}
}

/// `find -exec ... {} +` in the shell sizes its batches against the
/// process's environment, but its commands get the shell's: a large
/// exported variable the process lacks can make the kernel refuse a full
/// batch, which then runs again as two halves with nothing printed for the
/// refusal, and every file still runs once, in find's order. A line of one
/// file the kernel refuses is find's error, printed once. The test asks the
/// kernel about each line ([`kernel_refuses`]) and holds find to the answer.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_plus_splits_a_batch_the_kernel_refuses_as_too_long() {
	let show_files = format!("find many -type f -exec /bin/sh -c '{SHOW_ARGS}' sh {{}} +");
	let dir = tempfile::tempdir().unwrap();
	std::fs::create_dir(dir.path().join("many")).unwrap();
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	// More file arguments, of about 260 bytes each, than one line holds.
	for i in 0..arg_max / 250 {
		let name = format!("{i:06}{}", "f".repeat(240));
		std::fs::write(dir.path().join("many").join(name), b"").unwrap();
	}
	// The lines find builds, from the builtin `echo`: no exec limit refuses
	// it.
	let ran = run(&mut session_in(dir.path(), &[]), "find many -type f -exec echo {} +").await;
	assert_eq!((ran.status, ran.stderr.as_str()), (0, ""));
	let echoed: Vec<Vec<&str>> = ran
		.stdout
		.lines()
		.map(|line| line.split(' ').collect())
		.collect();
	// A full line for the `sh` command holds as many files, or one fewer:
	// its words take less room than one more file.
	let full = echoed[0].len();

	let pad = "x".repeat(16 * 1024);
	let padded = [("FIND_TEST_PAD", pad.as_str())];
	let ran = run(&mut session_in(dir.path(), &padded), &show_files).await;
	assert_eq!((ran.status, ran.stderr.as_str()), (0, ""), "every line runs, and nothing else");
	let lines = lines_run(&ran.stdout);
	assert!(lines.concat() == echoed.concat(), "the files did not each run once, in order");
	let line: Vec<&str> = ["/bin/sh", "-c", SHOW_ARGS, "sh"]
		.into_iter()
		.chain(echoed[0].iter().copied())
		.collect();
	let first = lines[0].len();
	if kernel_refuses(&line, &padded, dir.path()) {
		assert!(first + 1 < full, "the kernel refuses the full line: {first} of {full} ran first");
	} else {
		assert!(first + 1 >= full, "the kernel runs the full line: {first} of {full} ran first");
	}

	// An environment as large as the whole limit leaves no room for any line.
	let one = tempfile::tempdir().unwrap();
	std::fs::create_dir(one.path().join("many")).unwrap();
	std::fs::write(one.path().join("many/only"), b"").unwrap();
	let pad = "x".repeat(arg_max);
	let padded = [("FIND_TEST_PAD", pad.as_str())];
	let ran = run(&mut session_in(one.path(), &padded), &show_files).await;
	let line = ["/bin/sh", "-c", SHOW_ARGS, "sh", "many/only"];
	if kernel_refuses(&line, &padded, one.path()) {
		assert_eq!((ran.status, ran.stdout.as_str()), (1, ""), "{}", ran.stderr);
		assert_eq!(ran.stderr, "find: ‘/bin/sh’: Argument list too long\n");
	} else {
		assert_eq!((ran.status, ran.stderr.as_str()), (0, ""));
		assert!(lines_run(&ran.stdout) == [["many/only"]], "the file did not run");
	}
}

/// A builtin's own `exec` that the system refuses as too long is the
/// shell's: its diagnostic and status 126 (`xargs` 123, `find` 1), and the
/// builtin runs once. Retrying it in halves, as for a program `xargs` or
/// `find` runs, would repeat what the builtin did before the `exec`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_builtins_refused_exec_is_not_retried() {
	let dir = tempfile::tempdir().unwrap();
	// SAFETY: plain call without pointer arguments.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize;
	// An environment string longer than the whole limit: the `exec` is
	// refused with `E2BIG` whatever its arguments.
	std::fs::write(dir.path().join("pad"), "x".repeat(arg_max + 1)).unwrap();
	std::fs::create_dir(dir.path().join("many")).unwrap();
	for n in 1..=10 {
		std::fs::write(dir.path().join("many").join(n.to_string()), b"").unwrap();
	}
	let side_then_exec = r#"'echo SIDE; PAD=$(cat pad) exec /bin/sh -c "echo ran" sh'"#;
	let mut s = session_in(dir.path(), &[]);
	for (command, status) in [
		(format!("printf '%s\\n' 1 2 3 4 5 6 7 8 9 10 | xargs eval {side_then_exec}"), 123),
		(format!("find many -type f -exec eval {side_then_exec} {{}} +"), 1),
	] {
		let ran = run(&mut s, &command).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str()),
			(status, "SIDE\n"),
			"{command}: {}",
			ran.stderr
		);
		let refused = ran.stderr.matches("Argument list too long").count();
		assert_eq!(refused, 1, "{command}: {}", ran.stderr);
	}
}

/// `find -exec ... ;` prints the error that ends a `PATH` search as
/// `strerror` words, with no ` (os error N)` suffix: a symlink loop is
/// `ELOOP`. The command counts as false, and `find` exits 0.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_prints_a_path_search_error_as_strerror_words() {
	let ran = with_a_symlink_loop_first_on_path("find x -exec foo {} \\;").await;
	assert!(!ran.stderr.contains(" (os error "), "stderr: {:?}", ran.stderr);
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 0\n", "Failed to run foo: Too many levels of symbolic links\n")
	);
}

/// `find -exec ... +`, which runs its batch through other code than
/// `-exec ... ;`, prints the error that ends a `PATH` search as `strerror`
/// words, with no ` (os error N)` suffix: a symlink loop is `ELOOP`, and
/// `find` exits 1.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_plus_prints_a_path_search_error_as_strerror_words() {
	let ran = with_a_symlink_loop_first_on_path("find x -exec foo {} +").await;
	assert!(!ran.stderr.contains(" (os error "), "stderr: {:?}", ran.stderr);
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 1\n", "Failed to run foo: Too many levels of symbolic links\n")
	);
}

/// A shell a utility starts in another directory (`find -execdir`) has that
/// directory as `$PWD`: like bash, it does not keep an inherited `$PWD` that
/// names another one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_run_in_another_directory_gets_it_as_pwd() {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	std::fs::create_dir_all(root.join("sub/inner")).unwrap();
	let mut s = session_in(&root, &[]);
	let sub = root.join("sub").display().to_string();
	let command = "find sub -mindepth 1 -name inner -execdir sh -c 'echo \"$PWD\"; pwd' {} \\;";
	assert_eq!(out(&mut s, command).await, format!("{sub}\n{sub}\n"));
}

/// A new shell keeps an inherited absolute `$PWD` that names its working
/// directory, however it is spelled (`D/`, a symlink to `D`), as bash 5.2.37
/// does, and the inherited `$PWD` where the working directory is gone; any
/// other `$PWD` gives way to the working directory, before `BASH_ENV` is
/// expanded. Only a bash or `sh` started in POSIX mode (`--posix`,
/// `-o posix`, `POSIXLY_CORRECT`) writes the kept `$PWD` in its lexical form
/// (a leading `//` kept), or the working directory where that form is no
/// directory; not `sh` itself, an imported `SHELLOPTS`, nor a script with no
/// `#!`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_inherited_pwd_stays_only_where_it_names_the_working_directory() {
	use std::os::unix::fs::{PermissionsExt as _, symlink};

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for path in ["d/real", "s/r/sub", "s/r/q", "dd/x"] {
		std::fs::create_dir_all(root.join(path)).unwrap();
	}
	symlink("real", root.join("d/link")).unwrap();
	symlink("r/sub", root.join("s/l")).unwrap();
	std::fs::write(root.join("d/nosb"), "echo \"$PWD\"\n").unwrap();
	std::fs::write(root.join("d/rc"), "echo rc-in-d\n").unwrap();
	std::fs::write(root.join("s/rc"), "echo rc-in-s\n").unwrap();
	std::fs::set_permissions(root.join("d/nosb"), std::fs::Permissions::from_mode(0o755)).unwrap();
	let d = root.join("d").display().to_string();
	let top = root.join("s").display().to_string();
	let gone = root.join("dd/x").display().to_string();
	let both = "'echo \"$PWD\"; pwd'";
	let one = "'echo \"$PWD\"'";
	let mut s = session_in(&root, &[]);
	for (command, expected) in [
		(format!("cd {d} && PWD={d}/ bash -c {both}"), format!("{d}/\n{d}\n")),
		(format!("cd {d} && PWD={d}/ sh -c {both}"), format!("{d}/\n{d}\n")),
		(format!("cd {d} && PWD={d}/ bash --posix -c {both}"), format!("{d}\n{d}\n")),
		(format!("cd {d} && sh -c 'PWD={d}/ ./nosb'"), format!("{d}/\n")),
		(format!("cd {d} && env SHELLOPTS=posix PWD={d}/ bash -c {one}"), format!("{d}/\n")),
		(format!("cd {d}/real && PWD={d}/link bash -c {one}"), format!("{d}/link\n")),
		(format!("cd {d} && PWD=/ bash -c {both}"), format!("{d}\n{d}\n")),
		(format!("cd {d} && PWD={top} BASH_ENV='$PWD/rc' bash -c {one}"), format!("rc-in-d\n{d}\n")),
		(format!("cd / && PWD=// bash --posix -c {one}"), "//\n".to_owned()),
		(format!("cd {d} && PWD=/{d} bash --posix -c {one}"), format!("/{d}\n")),
		(format!("cd {top}/r/q && PWD={top}/l/../q bash --posix -c {one}"), format!("{top}/r/q\n")),
		(format!("cd {gone} && rmdir ../x && PWD=/ bash -c {one}"), "/\n".to_owned()),
	] {
		assert_eq!(out(&mut s, &command).await, expected, "{command}");
	}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fd_exec_runs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("x"), "hello\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	assert_eq!(out(&mut s, "fd -x echo {/}").await, "x\n");
	assert_eq!(out(&mut s, "fd -X cat").await, "hello\n");
}

/// `fd -x` prints the error that ends a `PATH` search as `strerror` words,
/// with no ` (os error N)` suffix: a symlink loop is `ELOOP`, and `fd` exits
/// 1. `-d 1` keeps the loop's directory out of the walk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fd_exec_prints_a_path_search_error_as_strerror_words() {
	let ran = with_a_symlink_loop_first_on_path("fd -d 1 '^x$' -x foo").await;
	assert!(!ran.stderr.contains(" (os error "), "stderr: {:?}", ran.stderr);
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 1\n", "fd: Problem while executing command: Too many levels of symbolic links\n")
	);
}

/// awk's command strings are command lines of the shell itself, so pi's
/// builtins run in them; a missing command is the shell's 127.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn awk_runs_command_lines_in_the_shell() {
	let mut s = session();
	assert_eq!(
		out(&mut s, "awk 'BEGIN { system(\"type sort\") }'").await,
		"sort is a shell builtin\n"
	);
	assert_eq!(
		out(&mut s, "printf 'b\\na\\n' | awk '{ print | \"sort\" } END { close(\"sort\") }'").await,
		"a\nb\n"
	);
	assert_eq!(
		out(&mut s, "awk 'BEGIN { while ((\"echo hi\" | getline line) > 0) print \"got \" line }'")
			.await,
		"got hi\n"
	);
	let ran = run(&mut s, "awk 'BEGIN { print system(\"no-such-command-here\") }'").await;
	assert_eq!(ran.stdout, "127\n", "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ifne_runs_its_command_on_input() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf 'x\\n' | ifne cat").await, "x\n");
	assert_eq!(out(&mut s, "printf '' | ifne echo nonempty; echo \"s $?\"").await, "s 0\n");
}

/// `ifne` prints the error that ends a `PATH` search as `strerror` words, with
/// no ` (os error N)` suffix: a symlink loop is `ELOOP`, and `ifne` exits 1.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ifne_prints_a_path_search_error_as_strerror_words() {
	let ran = with_a_symlink_loop_first_on_path("echo x | ifne foo").await;
	assert!(!ran.stderr.contains(" (os error "), "stderr: {:?}", ran.stderr);
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 1\n", "ifne: foo: Too many levels of symbolic links\n")
	);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn suspend_is_withheld_and_exec_spares_pi() {
	let mut s = session();
	let ran = run(&mut s, "suspend -f; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 1\n");
	assert_eq!(ran.stderr, "suspend: not available in this shell\n");
	assert_eq!(out(&mut s, "(exec /bin/echo hi); echo after").await, "hi\nafter\n");
	// `exec` of a program ends the run, not pi; the session goes on.
	assert_eq!(out(&mut s, "exec /bin/echo bye; echo unreachable").await, "bye\n");
	assert_eq!(out(&mut s, "echo alive").await, "alive\n");
}

// ---------------------------------------------------------------------------
// A provider filesystem.

const NOTES: &[u8] = b"pear\napple\n";

/// One read-only provider file, `mem://notes`; every other path is the host's.
#[derive(Debug)]
struct Notes;

#[async_trait]
impl FileSystem for Notes {
	fn is_native_local(&self, path: &Path) -> bool {
		!omp_vfs::is_virtual_path(path)
	}

	async fn open(&self, path: &Path, _options: &OpenOptions) -> io::Result<omp_vfs::File> {
		if path != Path::new("mem://notes") {
			return Err(io::ErrorKind::NotFound.into());
		}
		Ok(omp_vfs::File::from_handle(NotesHandle { pos: Mutex::new(0) }))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		if path != Path::new("mem://notes") {
			return Err(io::ErrorKind::NotFound.into());
		}
		Ok(notes_meta())
	}

	async fn read_dir(&self, _path: &Path) -> io::Result<ReadDir> {
		Err(io::ErrorKind::NotFound.into())
	}
}

fn notes_meta() -> Metadata {
	Metadata::new(
		FileType::from_kind(omp_vfs::FileKind::File),
		NOTES.len() as u64,
		Permissions::from_mode(0o644),
	)
}

#[derive(Debug)]
struct NotesHandle {
	pos: Mutex<usize>,
}

#[async_trait]
impl FileHandle for NotesHandle {
	async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
		let mut pos = self.pos.lock();
		let n = (NOTES.len() - *pos).min(buf.len());
		buf[..n].copy_from_slice(&NOTES[*pos..*pos + n]);
		*pos += n;
		Ok(n)
	}

	async fn write(&self, _buf: &[u8]) -> io::Result<usize> {
		Err(io::ErrorKind::PermissionDenied.into())
	}

	async fn seek(&self, pos: io::SeekFrom) -> io::Result<u64> {
		let mut at = self.pos.lock();
		*at = match pos {
			io::SeekFrom::Start(to) => usize::try_from(to).unwrap_or(usize::MAX).min(NOTES.len()),
			_ => return Err(io::ErrorKind::Unsupported.into()),
		};
		Ok(*at as u64)
	}

	async fn metadata(&self) -> io::Result<Metadata> {
		Ok(notes_meta())
	}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn utilities_read_provider_files() {
	let vfs = VfsFs::new(omp_vfs::Fs::new(Arc::new(Notes)), tokio::runtime::Handle::current());
	let cwd = std::env::current_dir().unwrap();
	let mut s = Session::new(SessionConfig {
		env:             env_with(&[]),
		cwd:             BString::from(cwd.as_os_str().as_bytes()),
		fs:              Box::new(vfs.clone()),
		vfs:             Some(vfs),
		runtime:         tokio::runtime::Handle::current(),
		extras:          None,
		output_decoding: None,
	})
	.unwrap();
	assert_eq!(out(&mut s, "sort mem://notes").await, "apple\npear\n");
	assert_eq!(out(&mut s, "head -n1 mem://notes").await, "pear\n");
	assert_eq!(out(&mut s, "cat mem://notes | sort | head -n1").await, "apple\n");
	assert_eq!(out(&mut s, "x=$(sort mem://notes); echo \"[$x]\"").await, "[apple\npear]\n");
}

/// A directory holding `a.txt`, by its real path.
fn watched_dir() -> (tempfile::TempDir, std::path::PathBuf) {
	let dir = tempfile::tempdir().unwrap();
	let root = dir.path().canonicalize().unwrap();
	std::fs::write(root.join("a.txt"), "first\n").unwrap();
	(dir, root)
}

/// `entr` runs its utility as a command of the shell: a builtin, a shell
/// command line with the changed file as `$0`, and a missing command in
/// entr's own words.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn entr_runs_its_utility_through_the_shell() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[("SHELL", "/bin/sh")]);
	let file = root.join("a.txt");
	assert_eq!(
		out(&mut s, "echo a.txt | entr -z echo ran /_").await,
		format!("ran {}\n", file.display())
	);

	let ran = run(&mut s, "echo a.txt | entr -zs 'echo \"changed $0\"; exit 4'").await;
	assert_eq!(
		(ran.status, ran.stdout),
		(4, format!("changed {}\n", file.display())),
		"{}",
		ran.stderr
	);

	let ran = run(&mut s, "echo a.txt | entr -z no-such-utility").await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(1, "entr: exec no-such-utility: No such file or directory\n")
	);
}

/// `entr -r` ends the running utility's process before it starts the next,
/// and a cancelled `entr` leaves none behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn entr_reload_replaces_the_process_and_cancel_ends_it() {
	let (_dir, root) = watched_dir();
	let logs = tempfile::tempdir().unwrap();
	let pids = logs.path().join("pids");
	let started = || -> Vec<i32> {
		std::fs::read_to_string(&pids)
			.unwrap_or_default()
			.lines()
			.filter_map(|line| line.parse().ok())
			.collect()
	};
	let alive = |pid: i32| {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	};
	let mut s = session_in(&root, &[]);
	let cancel = CancellationToken::new();
	let command =
		format!("echo a.txt | entr -r /bin/sh -c 'echo $$ >> {}; exec sleep 30'", pids.display());
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		// A change `entr` discounts right after the start is made again.
		while started().len() < 2 {
			assert!(Instant::now() < deadline, "started {:?}", started());
			if !started().is_empty() && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("a.txt"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		let pids = started();
		let replaced = !alive(pids[0]);
		trigger.cancel();
		(pids, replaced)
	};
	let (ran, (pids, replaced)) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert!(replaced, "the first utility {} was still running beside the second", pids[0]);
	let gone = Instant::now();
	while pids.iter().any(|&pid| alive(pid)) {
		assert!(gone.elapsed() < Duration::from_secs(5), "a utility of {pids:?} survived the cancel");
		tokio::time::sleep(Duration::from_millis(20)).await;
	}
}

/// `watchexec` runs its command as a command line of the shell itself, or
/// with `-n` as an argv, and `-1` reports the command's status.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_runs_its_command_through_the_shell() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[]);
	assert_eq!(
		out(&mut s, "watchexec -1 -q 'greet() { echo \"hello $1\"; }; greet shell; type cat'").await,
		"hello shell\ncat is a shell builtin\n"
	);
	assert_eq!(out(&mut s, "watchexec -1 -q -n -- echo 'a  b' '$HOME'").await, "a  b $HOME\n");
	let ran = run(&mut s, "watchexec -1 -E CODE=7 'exit $CODE'").await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(7, "[Running: exit $CODE]\n[Command exited with 7]\n")
	);
}

/// `watchexec -r` stops the running command's process before it starts the
/// next, `-s` signals the command where it runs, and a cancelled `watchexec`
/// leaves no process behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_restarts_signals_and_cancels_its_command() {
	let (_dir, root) = watched_dir();
	let logs = tempfile::tempdir().unwrap();
	let pids = logs.path().join("pids");
	let started = || -> Vec<i32> {
		std::fs::read_to_string(&pids)
			.unwrap_or_default()
			.lines()
			.filter_map(|line| line.parse().ok())
			.collect()
	};
	let alive = |pid: i32| {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	};
	let mut s = session_in(&root, &[]);
	let cancel = CancellationToken::new();
	let command = format!(
		"watchexec -r -e trigger -n -- /bin/sh -c 'echo $$ >> {}; exec sleep 30'",
		pids.display()
	);
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		while started().len() < 2 {
			assert!(Instant::now() < deadline, "started {:?}", started());
			if !started().is_empty() && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("a.trigger"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		let pids = started();
		let replaced = !alive(pids[0]);
		trigger.cancel();
		(pids, replaced)
	};
	let (ran, (pids, replaced)) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert!(replaced, "the first command {} was still running beside the second", pids[0]);
	let gone = Instant::now();
	while pids.iter().any(|&pid| alive(pid)) {
		assert!(gone.elapsed() < Duration::from_secs(5), "a command of {pids:?} survived the cancel");
		tokio::time::sleep(Duration::from_millis(20)).await;
	}

	// A signal reaches a command that runs in the shell itself: its trap
	// runs, and the command goes on.
	let log = logs.path().join("log");
	let seen = || std::fs::read_to_string(&log).unwrap_or_default();
	let cancel = CancellationToken::new();
	let command = format!(
		"watchexec -s USR1 -e trigger 'trap \"echo reloaded >> {log}\" USR1; echo ready >> {log}; \
		 while :; do sleep 0.05; done'",
		log = log.display()
	);
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		while !seen().contains("reloaded") {
			assert!(Instant::now() < deadline, "saw {:?}", seen());
			if seen().contains("ready") && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("b.trigger"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		trigger.cancel();
	};
	let (ran, ()) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert_eq!(seen().matches("ready").count(), 1, "the command was restarted: {:?}", seen());
}

/// `watchexec -j` runs its filter programs as the shell's `jq` over each
/// event: only events a program answers `true` for reach the command, and a
/// program that does not compile ends `watchexec` before it watches.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_filter_programs_decide_which_events_run_the_command() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[]);
	let ran = run(&mut s, "watchexec -1 -j 'any(.tags[' -n true").await;
	assert_eq!(ran.status, 1, "{}", ran.stdout);
	assert!(ran.stderr.contains("invalid filter program: any(.tags["), "{}", ran.stderr);

	let command = r#"watchexec -p -1 -q -e trigger --emit-events-to=stdio -j 'any(.tags[] | select(.kind == "path"); .absolute | test("keep"))' cat"#;
	let done = std::sync::atomic::AtomicBool::new(false);
	let probe = async {
		while !done.load(std::sync::atomic::Ordering::Relaxed) {
			std::fs::write(root.join("drop.trigger"), "x").unwrap();
			std::fs::write(root.join("keep.trigger"), "x").unwrap();
			tokio::time::sleep(Duration::from_millis(200)).await;
		}
	};
	let watching = async {
		let ran = run(&mut s, command).await;
		done.store(true, std::sync::atomic::Ordering::Relaxed);
		ran
	};
	let (ran, ()) = tokio::join!(watching, probe);
	assert_eq!(ran.status, 0, "{}", ran.stderr);
	let keep = root.join("keep.trigger");
	assert!(!ran.stdout.is_empty(), "{}", ran.stderr);
	for line in ran.stdout.lines() {
		assert!(line.ends_with(&format!(":{}", keep.display())), "{}", ran.stdout);
	}
}

/// A copy of `/bin/true` in `dir` that `execve` refuses with `EPERM`, or
/// `None`, with the reason on stderr, where this process cannot make one.
/// It is `omp-builtins`' test fixture of the same name
/// (`crates/builtins/src/host.rs`), which this crate cannot reach. The copy
/// gets a file capability, with the effective bit, that the process's
/// bounding set lacks, and the kernel refuses to run such a file with
/// `EPERM`. That takes a `/bin/true` to copy, `CAP_SETFCAP` (a process that
/// is not root lacks it), a file system that keeps `security.capability` and
/// is not mounted `nosuid`, and a bounding set that lacks a capability.
///
/// A `cp` child makes the copy: had this process written it, a child that
/// another test forks meanwhile would hold the write descriptor until its
/// own `exec`, and running the copy could fail with `ETXTBSY` (`Text file
/// busy`) instead.
#[cfg(target_os = "linux")]
fn eperm_program(dir: &Path) -> Option<std::path::PathBuf> {
	use std::ffi::CString;

	let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
	let bounding = status
		.lines()
		.find_map(|line| line.strip_prefix("CapBnd:"))
		.and_then(|bits| u64::from_str_radix(bits.trim(), 16).ok());
	let last = std::fs::read_to_string("/proc/sys/kernel/cap_last_cap")
		.ok()
		.and_then(|cap| cap.trim().parse::<u32>().ok());
	let (Some(bounding), Some(last)) = (bounding, last) else {
		eprintln!("skipped: no bounding set to read");
		return None;
	};
	let Some(cap) = (0..=last.min(63)).find(|&cap| bounding & (1 << cap) == 0) else {
		eprintln!("skipped: the bounding set lacks no capability");
		return None;
	};
	let program = dir.join("capped");
	let mut copy = std::process::Command::new("cp");
	copy.arg("/bin/true").arg(&program);
	match copy.status() {
		Ok(status) if status.success() => {},
		Ok(status) => {
			eprintln!("skipped: cp /bin/true: {status}");
			return None;
		},
		Err(error) => {
			eprintln!("skipped: cp /bin/true: {error}");
			return None;
		},
	}
	let path = CString::new(program.as_os_str().as_bytes()).unwrap();
	// `vfs_cap_data` revision 2 with the effective bit: `cap` in the
	// permitted set, nothing in the inheritable set.
	let permitted = 1u64 << cap;
	let mut data = Vec::with_capacity(20);
	data.extend_from_slice(&0x0200_0001u32.to_le_bytes());
	for half in [permitted as u32, (permitted >> 32) as u32] {
		data.extend_from_slice(&half.to_le_bytes());
		data.extend_from_slice(&0u32.to_le_bytes());
	}
	let attr = c"security.capability";
	// SAFETY: both names are NUL-terminated and `data` outlives the call.
	let set =
		unsafe { libc::setxattr(path.as_ptr(), attr.as_ptr(), data.as_ptr().cast(), data.len(), 0) };
	if set != 0 {
		eprintln!("skipped: setxattr: {}", io::Error::last_os_error());
		return None;
	}
	// SAFETY: a `statvfs` of zeros is valid; the call fills it.
	let mut mount: libc::statvfs = unsafe { std::mem::zeroed() };
	// SAFETY: `path` is NUL-terminated and `mount` is writable.
	let stat = unsafe { libc::statvfs(path.as_ptr(), &raw mut mount) };
	if stat != 0 {
		eprintln!("skipped: statvfs: {}", io::Error::last_os_error());
		return None;
	}
	if mount.f_flag & libc::ST_NOSUID != 0 {
		eprintln!("skipped: the file system is mounted nosuid");
		return None;
	}
	Some(program)
}

/// `command` from a new directory holding the file `x`, with its `bin` first
/// on `PATH`, where `name` is a program that `execve` refuses with `EPERM`
/// ([`eperm_program`]), followed by `echo "status $?"`; and the directory.
/// `None` where the program cannot be made.
#[cfg(target_os = "linux")]
async fn with_a_refused_program(name: &str, command: &str) -> Option<(Ran, std::path::PathBuf)> {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	let bin = root.join("bin");
	std::fs::create_dir(&bin).unwrap();
	std::fs::rename(eperm_program(&bin)?, bin.join(name)).unwrap();
	std::fs::write(root.join("x"), "x\n").unwrap();
	let line = format!("PATH={}:$PATH; {command}; echo \"status $?\"", bin.display());
	let ran = run(&mut session_in(&root, &[]), &line).await;
	Some((ran, root))
}

/// [`with_a_refused_program`] for a program named `capped`: `command` prints
/// `stdout` (which ends with the `status` line) and `stderr`. Returns early
/// where the program cannot be made.
#[cfg(target_os = "linux")]
async fn assert_refused(command: &str, stdout: &str, stderr: &str) {
	let Some((ran, _)) = with_a_refused_program("capped", command).await else {
		return;
	};
	assert_eq!((ran.stdout.as_str(), ran.stderr.as_str()), (stdout, stderr), "{command}");
}

/// `env` reports a program `execve` refuses (`EPERM`) in its own words and
/// status, as GNU's does, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_reports_a_refused_launch_in_its_own_words() {
	assert_refused("env capped", "status 126\n", "env: 'capped': Operation not permitted\n").await;
}

/// `flock` reports a command `execve` refuses (`EPERM`) as util-linux's does,
/// with status 69, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flock_reports_a_refused_launch_in_its_own_words() {
	let stderr = "flock: failed to execute capped: Operation not permitted\n";
	assert_refused("flock lock capped", "status 69\n", stderr).await;
}

/// `entr` reports a utility `execve` refuses (`EPERM`) as entr's does, with
/// status 1, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn entr_reports_a_refused_launch_in_its_own_words() {
	let stderr = "entr: exec capped: Operation not permitted\n";
	assert_refused("printf 'x\\n' | entr -nz capped", "status 1\n", stderr).await;
}

/// `watchexec` reports a command `execve` refuses (`EPERM`) in the form of
/// its own missing-program case, with the refusal's words, and ends with
/// status 126; the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_reports_a_refused_launch_as_a_missing_program() {
	let stderr = concat!(
		"[Running: capped]\n",
		"watchexec: capped: Operation not permitted\n",
		"[Command exited with 126]\n",
	);
	assert_refused("watchexec -1 -n capped", "status 126\n", stderr).await;
}

/// `direnv exec` reports a command `execve` refuses (`EPERM`) as direnv's
/// does, with status 1, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn direnv_exec_reports_a_refused_launch_in_its_own_words() {
	let stderr = "\u{1b}[31mdirenv: error operation not permitted\u{1b}[0m\n";
	assert_refused("direnv exec . capped", "status 1\n", stderr).await;
}

/// `direnv fetchurl` reports a `curl` that `execve` refuses (`EPERM`) in its
/// own words, with status 1, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn direnv_fetchurl_reports_a_refused_launch_of_curl_in_its_own_words() {
	let command = "XDG_CACHE_HOME=$PWD/cache direnv fetchurl http://127.0.0.1:9/x";
	let Some((ran, _)) = with_a_refused_program("curl", command).await else {
		return;
	};
	let stderr = concat!(
		"\u{1b}[31mdirenv: error Get \"http://127.0.0.1:9/x\": ",
		"operation not permitted\u{1b}[0m\n",
	);
	assert_eq!((ran.stdout.as_str(), ran.stderr.as_str()), ("status 1\n", stderr));
}

/// `xargs` reports a command `execve` refuses (`EPERM`) as a command it
/// could not run, with status 126, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_reports_a_refused_launch_in_its_own_words() {
	let stderr = "xargs: Command could not be run: Operation not permitted\n";
	assert_refused("echo x | xargs capped", "status 126\n", stderr).await;
}

/// `find -exec ... ;` reports a command `execve` refuses (`EPERM`) as one it
/// failed to run, which counts as false (status 0), and the shell prints
/// nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_reports_a_refused_launch_in_its_own_words() {
	let stderr = "Failed to run capped: Operation not permitted\n";
	assert_refused("find x -exec capped {} \\;", "status 0\n", stderr).await;
}

/// `find -exec ... +`, which runs its batch through other code than
/// `-exec ... ;`, reports a command `execve` refuses (`EPERM`) as one it
/// failed to run, with status 1, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_plus_reports_a_refused_launch_in_its_own_words() {
	let stderr = "Failed to run capped: Operation not permitted\n";
	assert_refused("find x -exec capped {} +", "status 1\n", stderr).await;
}

/// `fd -x` reports a command `execve` refuses (`EPERM`) as a problem while
/// executing it, with status 1, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fd_exec_reports_a_refused_launch_in_its_own_words() {
	let stderr = "fd: Problem while executing command: Operation not permitted\n";
	assert_refused("fd -d 1 '^x$' -x capped", "status 1\n", stderr).await;
}

/// `fd -X`, which runs its batch through other code than `-x`, reports a
/// command `execve` refuses (`EPERM`) as a problem while executing it, with
/// status 1, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fd_exec_batch_reports_a_refused_launch_in_its_own_words() {
	let stderr = "fd: Problem while executing command: Operation not permitted\n";
	assert_refused("fd -d 1 '^x$' -X capped", "status 1\n", stderr).await;
}

/// `ifne` reports a command `execve` refuses (`EPERM`) in its own words,
/// with status 126, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ifne_reports_a_refused_launch_in_its_own_words() {
	let stderr = "ifne: capped: Operation not permitted\n";
	assert_refused("echo x | ifne capped", "status 126\n", stderr).await;
}

/// `say` reports a speech synthesizer that `execve` refuses (`EPERM`) in its
/// own words, with status 1, and the shell prints nothing of its own.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn say_reports_a_refused_launch_of_its_synthesizer_in_its_own_words() {
	let Some((ran, root)) = with_a_refused_program("spd-say", "say hi").await else {
		return;
	};
	let stderr = format!("say: {}/bin/spd-say: Operation not permitted\n", root.display());
	assert_eq!((ran.stdout.as_str(), ran.stderr.as_str()), ("status 1\n", stderr.as_str()));
}

/// Perl's `system` returns -1 for a program `execve` refuses (`EPERM`), with
/// `$!` set to the refusal, as perl's does, and the shell prints nothing.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn perl_system_returns_minus_one_for_a_refused_launch() {
	let command = r#"perl -e 'my $r = system("capped"); print "$r $!\n"'"#;
	assert_refused(command, "-1 Operation not permitted\nstatus 0\n", "").await;
}

/// Perl's backticks give `undef` for a program `execve` refuses (`EPERM`),
/// with `$?` -1 and `$!` set to the refusal, as perl's do, and the shell
/// prints nothing.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn perl_backticks_return_undef_for_a_refused_launch() {
	let command = r#"perl -e 'my $o = `capped`; print defined($o) ? "out" : "undef", " $? $!\n"'"#;
	assert_refused(command, "undef -1 Operation not permitted\nstatus 0\n", "").await;
}

/// `IPC::Open3`'s child that `execve` refuses (`EPERM`) waits as -1, with
/// `$?` -1 and `$!` set to the refusal, and the shell prints nothing.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn perl_open3_waits_as_minus_one_for_a_refused_launch() {
	let command = concat!(
		"perl -e 'use IPC::Open3; my $pid = open3(my $in, my $out, undef, \"capped\"); ",
		r#"my $w = waitpid($pid, 0); print "$w $? $!\n"'"#,
	);
	assert_refused(command, "-1 -1 Operation not permitted\nstatus 0\n", "").await;
}

/// `perl` with an option it lacks (`-U`) hands the program to the `perl` on
/// `PATH`; where `execve` refuses that one (`EPERM`), it runs the program
/// itself, as for a `perl` it cannot start, and the shell prints nothing.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn perl_runs_itself_after_a_refused_launch_of_the_system_perl() {
	let command = r#"perl -U -e 'print "ran\n"'"#;
	let Some((ran, _)) = with_a_refused_program("perl", command).await else {
		return;
	};
	assert_eq!((ran.stdout.as_str(), ran.stderr.as_str()), ("ran\nstatus 0\n", ""));
}

/// A directory holding the script `s`, whose `#!` interpreter `mid` is a
/// script beside it whose own interpreter is missing, and `bin`, which holds
/// another `mid` that runs (`echo ran`). The lookup of `./s` finds `mid` and
/// leaves `s` to the run; `execve` of `s` then fails with `ENOENT`.
#[cfg(target_os = "linux")]
fn a_script_whose_interpreter_cannot_run() -> (tempfile::TempDir, std::path::PathBuf) {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	std::fs::create_dir(root.join("bin")).unwrap();
	for (name, text) in
		[("s", "#!mid\n"), ("mid", "#!missing-interpreter\n"), ("bin/mid", "#!/bin/sh\necho ran\n")]
	{
		std::fs::write(root.join(name), text).unwrap();
		std::fs::set_permissions(root.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
	}
	(dir, root)
}

/// `env` reports a script `execve` refuses (`ENOENT`: its interpreter's own
/// interpreter is missing) in its own words and status, as GNU's does, where
/// the shell would report a bad interpreter.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_reports_a_refused_launch_of_a_script_in_its_own_words() {
	let (_dir, root) = a_script_whose_interpreter_cannot_run();
	let ran = run(&mut session_in(&root, &[]), "env ./s; echo \"status $?\"").await;
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 127\n", "env: './s': No such file or directory\n")
	);
}

/// In zsh's dialect too, `env` reports a program `execve` refuses (`EPERM`)
/// in its own words, where zsh would report it.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_in_zsh_reports_a_refused_launch_in_its_own_words() {
	let stderr = "env: 'capped': Operation not permitted\n";
	assert_refused("zsh -fc 'env capped'", "status 126\n", stderr).await;
}

/// In zsh's dialect, `env` reports a script `execve` refuses (`ENOENT`) in
/// its own words where zsh finds no interpreter for it on `PATH` and would
/// report a bad interpreter.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_in_zsh_reports_a_refused_launch_of_a_script_in_its_own_words() {
	let (_dir, root) = a_script_whose_interpreter_cannot_run();
	let ran = run(&mut session_in(&root, &[]), "zsh -fc 'env ./s'; echo \"status $?\"").await;
	assert_eq!(
		(ran.stdout.as_str(), ran.stderr.as_str()),
		("status 127\n", "env: './s': No such file or directory\n")
	);
}

/// In zsh's dialect, a script `execve` refuses with `ENOENT` whose `#!`
/// interpreter zsh finds on `PATH` still runs under `env`: zsh turns the
/// refusal into a run, which stays the shell's.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_in_zsh_still_runs_a_refused_launch_that_zsh_turns_into_a_run() {
	let (_dir, root) = a_script_whose_interpreter_cannot_run();
	let line = "PATH=$PWD/bin:$PATH; zsh -fc 'env ./s'; echo \"status $?\"";
	let ran = run(&mut session_in(&root, &[]), line).await;
	assert_eq!((ran.stdout.as_str(), ran.stderr.as_str()), ("ran\nstatus 0\n", ""));
}
