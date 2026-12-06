//! A probe, not a contract (INFRA-3907 plan item 15): what `env`, `entr`,
//! `flock`, `watchexec` and `direnv exec` print and return when the program
//! they run is one that `execve` refuses with `EPERM`, run through the
//! shell's real runner (`Shell::run`, whose extras run each command through
//! `Runner::start` in `src/tools/extra.rs`), and what each prints for a
//! missing program (`ENOENT`) beside it. Each test prints its measurements,
//! read them with `--show-output`; no test asserts what a utility prints.
#![cfg(target_os = "linux")]

use std::{
	collections::HashMap,
	path::{Path, PathBuf},
};

use omp_shell::{Shell, ShellOptions, ShellRunOptions, cancel::CancelToken};

/// A copy of `/bin/true` in `dir` that `execve` refuses with `EPERM`, or
/// `None`, with the reason on stderr, where this process cannot make one.
/// The copy gets a file capability, with the effective bit, that the
/// process's bounding set lacks, and the kernel refuses to run such a
/// file with `EPERM`. That takes a `/bin/true` to copy, `CAP_SETFCAP` (a
/// process that is not root lacks it), a file system that keeps
/// `security.capability` and is not mounted `nosuid`, and a bounding set
/// that lacks a capability.
///
/// A `cp` child makes the copy: had this process written it, a child that
/// another test forks meanwhile would hold the write descriptor until its
/// own `exec`, and running the copy could fail with `ETXTBSY` (`Text file
/// busy`) instead.
///
/// The body is the fixture `eperm_program` of cybermonklabs/oh-my-pi
/// `3210a6c9` (`crates/builtins/src/host.rs:3441-3521`) unchanged, but for
/// `io`, which it imports here; the file is Linux only, as the fixture is.
fn eperm_program(dir: &Path) -> Option<PathBuf> {
	use std::{ffi::CString, io, os::unix::ffi::OsStrExt as _};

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
	match std::process::Command::new("cp").arg("/bin/true").arg(&program).status() {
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
	let set = unsafe {
		libc::setxattr(path.as_ptr(), attr.as_ptr(), data.as_ptr().cast(), data.len(), 0)
	};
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

/// The two programs each test runs: `refused`, which `execve` refuses with
/// `EPERM`, and `missing`, which does not exist.
struct Programs {
	refused: String,
	missing: String,
	_dir:    tempfile::TempDir,
}

/// [`eperm_program`], checked by spawning it from this process: `None`, with
/// a `skipped:` line, unless that spawn fails with `EPERM`.
fn programs() -> Option<Programs> {
	let dir = tempfile::tempdir().expect("program directory");
	let refused = eperm_program(dir.path())?;
	match std::process::Command::new(&refused).status() {
		Err(error) if error.raw_os_error() == Some(libc::EPERM) => {
			println!("setup: spawning {} from the test process fails: {error:?}", refused.display());
		},
		Err(error) => {
			println!("skipped: spawning {} fails with another error: {error:?}", refused.display());
			return None;
		},
		Ok(status) => {
			println!("skipped: {} ran ({status}): no EPERM", refused.display());
			return None;
		},
	}
	let text = |path: PathBuf| path.to_str().expect("utf-8 path").to_owned();
	Some(Programs { missing: text(dir.path().join("missing")), refused: text(refused), _dir: dir })
}

/// `word` single-quoted for the shell.
fn quoted(word: &str) -> String {
	format!("'{}'", word.replace('\'', r"'\''"))
}

/// Runs `line` in a fresh shell from `cwd`, with its stdout and its stderr
/// sent to files and its status (`$?`) written to a third, and prints the
/// line, both texts exactly (`{:?}`) and the status.
async fn measure(case: &str, cwd: &Path, line: &str) {
	let results = tempfile::tempdir().expect("results directory");
	let file = |name: &str| results.path().join(name);
	let path = |name: &str| quoted(file(name).to_str().expect("utf-8 path"));
	let script = format!("{line} >{} 2>{}; echo $? >{}", path("out"), path("err"), path("status"));
	let shell = Shell::new(Some(ShellOptions {
		session_env: Some(HashMap::from([("PI_DISABLE_UUTILS_BUILTINS".into(), "0".into())])),
		..Default::default()
	}));
	let (tx, rx) = flume::unbounded::<String>();
	let result = shell
		.run(
			ShellRunOptions {
				command: script,
				cwd: Some(cwd.to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(tx),
			CancelToken::new(Some(30_000)),
		)
		.await
		.expect("shell execution");
	let read = |name: &str| match std::fs::read(file(name)) {
		Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
		Err(error) => format!("<not written: {error}>"),
	};
	let other: String = rx.drain().collect();
	println!("case {case}");
	println!("  cwd:    {}", cwd.display());
	println!("  line:   {line}");
	println!("  stdout: {:?}", read("out"));
	println!("  stderr: {:?}", read("err"));
	println!("  status: {}", read("status").trim_end());
	println!(
		"  shell:  exit {:?}, timed out {}, cancelled {}, other output {other:?}",
		result.exit_code, result.timed_out, result.cancelled
	);
}

/// `env PROGRAM`.
#[tokio::test(flavor = "multi_thread")]
async fn env_launch_refusal() {
	let Some(programs) = programs() else { return };
	let cwd = tempfile::tempdir().expect("working directory");
	for (case, program) in [("EPERM", &programs.refused), ("ENOENT", &programs.missing)] {
		measure(&format!("env {case}"), cwd.path(), &format!("env {}", quoted(program))).await;
	}
}

/// `flock FILE PROGRAM`.
#[tokio::test(flavor = "multi_thread")]
async fn flock_launch_refusal() {
	let Some(programs) = programs() else { return };
	let cwd = tempfile::tempdir().expect("working directory");
	for (case, program) in [("EPERM", &programs.refused), ("ENOENT", &programs.missing)] {
		measure(&format!("flock {case}"), cwd.path(), &format!("flock lock {}", quoted(program))).await;
	}
}

/// `entr -z PROGRAM`, the smallest form that runs the utility once, with
/// the list on stdin from a pipe; and `entr -nz PROGRAM`, which does not
/// read the terminal.
#[tokio::test(flavor = "multi_thread")]
async fn entr_launch_refusal() {
	let Some(programs) = programs() else { return };
	let cwd = tempfile::tempdir().expect("working directory");
	std::fs::write(cwd.path().join("a.txt"), "").expect("watched file");
	for flags in ["-z", "-nz"] {
		for (case, program) in [("EPERM", &programs.refused), ("ENOENT", &programs.missing)] {
			let line = format!("printf 'a.txt\\n' | entr {flags} {}", quoted(program));
			measure(&format!("entr {flags} {case}"), cwd.path(), &line).await;
		}
	}
}

/// `watchexec -1 -n PROGRAM`: one run of the program with no shell
/// (`-n`), and no watch loop (`-1`, as `watchexec/tests.rs`'s `once`).
#[tokio::test(flavor = "multi_thread")]
async fn watchexec_launch_refusal() {
	let Some(programs) = programs() else { return };
	let cwd = tempfile::tempdir().expect("working directory");
	std::fs::create_dir(cwd.path().join("sub")).expect("watched directory");
	std::fs::write(cwd.path().join("sub/file"), "").expect("watched file");
	for (case, program) in [("EPERM", &programs.refused), ("ENOENT", &programs.missing)] {
		let line = format!("watchexec -1 -n {}", quoted(program));
		measure(&format!("watchexec {case}"), cwd.path(), &line).await;
	}
}

/// `direnv exec . PROGRAM`, from a directory with no `.envrc`.
#[tokio::test(flavor = "multi_thread")]
async fn direnv_exec_launch_refusal() {
	let Some(programs) = programs() else { return };
	let cwd = tempfile::tempdir().expect("working directory");
	for (case, program) in [("EPERM", &programs.refused), ("ENOENT", &programs.missing)] {
		let line = format!("direnv exec . {}", quoted(program));
		measure(&format!("direnv exec {case}"), cwd.path(), &line).await;
	}
}
