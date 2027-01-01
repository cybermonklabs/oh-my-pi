//! How the cli tests start processes, all through [`command`]: hermetic (no
//! variable of the caller that changes what obash does, stdin `/dev/null`,
//! stdout and stderr pipes, on Unix nothing but stdio inherited) and bounded
//! (on Unix in its own process group, killed with whatever it left in it).

#![allow(dead_code, reason = "each test crate uses a subset")]

mod executable;
use std::{
	ffi::OsStr,
	io::Read,
	process::{Child, Command, ExitStatus, Output, Stdio},
	thread::{self, JoinHandle},
	time::{Duration, Instant},
};

pub use executable::obash_path;

/// The variable in which a runner that builds obash twice names the build
/// with omp-shell's `test-support` feature: Bazel names `:obash_test_support`
/// there, as `CARGO_BIN_EXE_obash` names the product `:obash`.
pub const OBASH_TEST_SUPPORT: &str = "CARGO_BIN_EXE_obash_test_support";

/// Whether the runner built the product obash apart from the test-support
/// one ([`OBASH_TEST_SUPPORT`] set): Cargo builds one obash per package, with
/// the features the workspace gives omp-shell (on Linux omp-natives' tests
/// give it `test-support`), and Bazel builds both.
pub fn product_built_apart() -> bool {
	std::env::var_os(OBASH_TEST_SUPPORT).is_some()
}

/// The obash built with omp-shell's `test-support` feature, as an absolute
/// path: the one [`OBASH_TEST_SUPPORT`] names, else, in a test Cargo built,
/// Cargo's one obash ([`obash_path`]). Whether that obash has the feature is
/// [`with_small_limit`]'s precondition.
pub fn obash_test_support_path() -> &'static str {
	static PATH: std::sync::LazyLock<String> =
		std::sync::LazyLock::new(|| match std::env::var_os(OBASH_TEST_SUPPORT) {
			// Bazel's path is relative to the runfiles directory, the test's
			// working directory.
			Some(executable) => std::path::absolute(executable)
				.expect("absolute test-support obash path")
				.into_os_string()
				.into_string()
				.expect("UTF-8 test-support obash path"),
			None if option_env!("CARGO").is_some() => obash_path().to_owned(),
			None => panic!(
				"{OBASH_TEST_SUPPORT} is unset: this test runs obash built with omp-shell's \
				 `test-support` feature, and only a test that Cargo built, whose one obash has the \
				 workspace's features, may leave it unset"
			),
		});
	&PATH
}

/// Variables of the caller that change what obash does: the startup files
/// and options bash imports, the fault injector's, the fs mode, and the
/// test-support build's input limit ([`INPUT_LIMIT_ENV`]).
const CALLER_VARS: [&str; 14] = [
	"BASH_ENV",
	"ENV",
	"SHELLOPTS",
	"BASHOPTS",
	"POSIXLY_CORRECT",
	"POSIX_PEDANTIC",
	"PI_SHELL_FAULT",
	"PI_SHELL_FAULT_MODE",
	"PI_SHELL_FAULT_LOST",
	"PI_SHELL_FAULT_STATS",
	"PI_SHELL_FAULT_DEPTH",
	"PI_SHELL_LOST_LOG",
	"PI_SHELL_FS",
	INPUT_LIMIT_ENV,
];

/// How long a test process may run before it is killed.
pub const LIMIT: Duration = Duration::from_secs(30);

/// The fds above 2 this test process has open.
#[cfg(unix)]
pub fn open_fds() -> Vec<i32> {
	let dir = if cfg!(target_os = "linux") {
		"/proc/self/fd"
	} else {
		"/dev/fd"
	};
	std::fs::read_dir(dir)
		.unwrap()
		.filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
		.filter(|&fd| fd > 2)
		.collect()
}

/// `program`, started hermetically (see the module docs). On Unix every fd
/// above 2 gets close-on-exec before `exec`, so the process inherits
/// nothing but stdio whatever the runner left open; fds other threads open
/// after the listing fall in a 64-fd margin.
pub fn command(program: impl AsRef<OsStr>) -> Command {
	let mut cmd = Command::new(program);
	for var in CALLER_VARS {
		cmd.env_remove(var);
	}
	cmd.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	#[cfg(unix)]
	{
		use std::os::unix::process::CommandExt;

		let top = open_fds().into_iter().max().unwrap_or(2) + 64;
		cmd.process_group(0);
		// SAFETY: the hook runs in the forked child before `exec` and only
		// calls fcntl (async-signal-safe) on the child's own descriptor table.
		unsafe {
			cmd.pre_exec(move || {
				for fd in 3..=top {
					libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
				}
				Ok(())
			});
		}
	}
	cmd
}

/// [`command`] for the obash under test, without pi's extras: the tests
/// hold it to bash and zsh, whose commands come from `PATH`.
pub fn obash() -> Command {
	let mut cmd = command(obash_path());
	cmd.arg("--no-extras");
	cmd
}

/// The variable in which a test gives the test-support obash its input
/// limit, a byte count (`omp_shell::process::INPUT_LIMIT_ENV`, which a test
/// crate built without the feature cannot name). That obash takes it out of
/// its environment; the product obash ignores it.
pub const INPUT_LIMIT_ENV: &str = "PI_SHELL_INPUT_LIMIT";

/// The input limit of the rows that pass it ([`obash_small`]): 256 KiB, a
/// 1024th of the default (256 MiB), which takes a read of a pipe or a
/// terminal a byte at a time for minutes, and under gVisor for an hour. It is
/// still past the 64 KiB a pipe holds, so a refused line takes the shell more
/// than one read of the pipe.
pub const SMALL_LIMIT: usize = 256 << 10;

/// What obash says when it refuses an input past [`SMALL_LIMIT`]
/// (`probe::limit_message`).
pub const SMALL_REFUSED: &str = "input exceeds 262144 bytes, the most a read keeps";

/// Give `cmd`, which runs [`obash_test_support_path`] or a shell that starts
/// it, the input limit [`SMALL_LIMIT`]. Its precondition, checked once per
/// test process: that obash takes the variable out of its environment, as
/// only a build with the feature does, so the limit holds.
pub fn with_small_limit(cmd: &mut Command) -> &mut Command {
	static CHECKED: std::sync::Once = std::sync::Once::new();
	CHECKED.call_once(|| {
		let mut probe = command(obash_test_support_path());
		probe
			.args(["--no-extras", "-c", "echo \"${PI_SHELL_INPUT_LIMIT-unset}\""])
			.env(INPUT_LIMIT_ENV, SMALL_LIMIT.to_string());
		let out = output(&mut probe);
		assert_eq!(
			String::from_utf8_lossy(&out.stdout),
			"unset\n",
			"precondition: {} gave its shell {INPUT_LIMIT_ENV}, so it is no build with omp-shell's \
			 `test-support` feature and the limit {SMALL_LIMIT} does not hold: stderr {:?}",
			obash_test_support_path(),
			String::from_utf8_lossy(&out.stderr)
		);
	});
	cmd.env(INPUT_LIMIT_ENV, SMALL_LIMIT.to_string())
}

/// [`obash`] for a row that passes the input limit: the test-support obash
/// ([`obash_test_support_path`]) with the limit [`SMALL_LIMIT`]
/// ([`with_small_limit`]).
pub fn obash_small() -> Command {
	let mut cmd = command(obash_test_support_path());
	cmd.arg("--no-extras");
	with_small_limit(&mut cmd);
	cmd
}

/// Run `cmd` (from [`command`]) to its end within [`LIMIT`]: its output and
/// pid.
pub fn run(cmd: &mut Command) -> (Output, u32) {
	let child = cmd.spawn().unwrap();
	let pid = child.id();
	(finish(child, LIMIT), pid)
}

/// [`run`]'s output.
pub fn output(cmd: &mut Command) -> Output {
	run(cmd).0
}

/// The output of `child` (spawned from [`command`]) once it exits; it is
/// killed after `limit` (the test fails). Its pipes are drained meanwhile,
/// so a chatty process cannot block on them, and what it left in its
/// process group is killed after it exits.
pub fn finish(mut child: Child, limit: Duration) -> Output {
	let stdout = drain(child.stdout.take());
	let stderr = drain(child.stderr.take());
	let deadline = Instant::now() + limit;
	let status: ExitStatus = loop {
		if let Some(status) = child.try_wait().unwrap() {
			break status;
		}
		if Instant::now() >= deadline {
			kill_all(&mut child);
			let _ = child.wait();
			panic!("pid {} did not finish within {limit:?}", child.id());
		}
		thread::sleep(Duration::from_millis(5));
	};
	kill_all(&mut child);
	Output { status, stdout: stdout.join().unwrap(), stderr: stderr.join().unwrap() }
}

/// Read `pipe` to its end on a thread.
fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> JoinHandle<Vec<u8>> {
	thread::spawn(move || {
		let mut bytes = Vec::new();
		if let Some(mut pipe) = pipe {
			pipe.read_to_end(&mut bytes).unwrap();
		}
		bytes
	})
}

/// Kill `child` (spawned from [`command`]) and, on Unix, everything in its
/// process group.
pub fn kill_all(child: &mut Child) {
	#[cfg(unix)]
	{
		let group = i32::try_from(child.id()).unwrap();
		// SAFETY: signals the process group `command` created; a group
		// already gone answers ESRCH.
		unsafe { libc::killpg(group, libc::SIGKILL) };
	}
	// The process itself (on Unix the group took it already).
	let _ = child.kill();
}
