//! How omp starts a git process.
//!
//! - With none of the repository-local Git variables of omp's own environment
//!   ([`LOCAL_GIT_ENV`]). omp started from a git hook, or by a user who
//!   exported `GIT_DIR`, carries them, and each points git at another
//!   repository than the one omp names: `git -C <new checkout> reset --hard`
//!   under the source's `GIT_DIR` and `GIT_WORK_TREE` resets the source and
//!   loses its uncommitted changes, and a `GIT_INDEX_FILE` overrides even an
//!   explicit `--git-dir`.
//! - The rcopy backend's git children that write or delete a registration (`git
//!   worktree add`, `git worktree remove`) die with omp
//!   ([`spawn_dying_with_this_process`]): a `git worktree add` that outlived a
//!   killed omp would go on writing its registration after the registration
//!   lock (`crate::registration`) was released with omp, under the next
//!   holder's feet.

use std::{
	io,
	path::{Path, PathBuf},
	process::{Child, Command},
};

/// The repository-local Git variables: what `git rev-parse --local-env-vars`
/// prints (Git 2.47.3). A test reads the list from the installed git and
/// fails on a name missing here. Without `GIT_CONFIG_COUNT`, git reads no
/// `GIT_CONFIG_KEY_<n>`.
pub const LOCAL_GIT_ENV: [&str; 15] = [
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_CONFIG",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_OBJECT_DIRECTORY",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_GRAFT_FILE",
	"GIT_INDEX_FILE",
	"GIT_NO_REPLACE_OBJECTS",
	"GIT_REPLACE_REF_BASE",
	"GIT_PREFIX",
	"GIT_SHALLOW_FILE",
	"GIT_COMMON_DIR",
];

/// Remove every [`LOCAL_GIT_ENV`] variable from the environment `cmd` passes
/// on.
pub fn clear_local_git_env(cmd: &mut Command) {
	for name in LOCAL_GIT_ENV {
		cmd.env_remove(name);
	}
}

/// `path` as Git reads it: without the `\\?\` prefix of a Windows canonical
/// path (`\\?\C:\x` is `C:\x`, `\\?\UNC\host\share` is `\\host\share`),
/// which Git for Windows does not open as a repository (`fatal: not a git
/// repository`). Elsewhere `path` as it is.
pub(crate) fn git_spelling(path: &Path) -> PathBuf {
	if !path.as_os_str().is_empty() {
		return path.to_path_buf();
	}
	#[cfg(windows)]
	if let Some(text) = path.to_str() {
		if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
			return PathBuf::from(format!(r"\\{share}"));
		}
		if let Some(rest) = text.strip_prefix(r"\\?\") {
			return PathBuf::from(rest);
		}
	}
	path.to_path_buf()
}

/// Spawn `cmd` so that its process dies with this one, however this one ends
/// (also by `SIGKILL` or `TerminateProcess`):
///
/// - Linux: `PR_SET_PDEATHSIG` with `SIGKILL`. The kernel sends it when the
///   thread that spawned the child exits, so the caller must wait for the child
///   on the thread that spawned it, as rcopy's `run_program` does.
/// - macOS, which has no parent-death signal: a watchdog process forked between
///   fork and exec waits (`kqueue`, `EVFILT_PROC`/`NOTE_EXIT`) for this process
///   or the child to end, and kills the child when this process ends first.
/// - Windows: the child starts suspended, joins a job object that kills its
///   processes when its last handle closes (this process holds the only one,
///   until it ends), and then runs. Its own children are in the job too.
///
/// Elsewhere it is a plain spawn.
pub fn spawn_dying_with_this_process(cmd: &mut Command) -> io::Result<Child> {
	#[cfg(target_os = "linux")]
	{
		use std::os::unix::process::CommandExt as _;
		let parent = std::process::id();
		// SAFETY: the hook calls only async-signal-safe functions (`prctl`,
		// `getppid`) between fork and exec.
		unsafe {
			cmd.pre_exec(move || {
				if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
					return Err(io::Error::last_os_error());
				}
				// This process may have ended before the signal was armed;
				// then nothing would ever send it.
				if libc::getppid().cast_unsigned() != parent {
					return Err(io::Error::from_raw_os_error(libc::ESRCH));
				}
				Ok(())
			});
		}
		cmd.spawn()
	}
	#[cfg(target_os = "macos")]
	{
		use std::os::unix::process::CommandExt as _;
		let parent = std::process::id().cast_signed();
		// SAFETY: between fork and exec the hook calls only `fork`, `getpid`,
		// `close`, `kqueue`, `kevent`, `kill` and `_exit`.
		unsafe {
			cmd.pre_exec(move || match libc::fork() {
				-1 => Err(io::Error::last_os_error()),
				0 => watch_for_parent_exit(parent),
				_ => Ok(()),
			});
		}
		cmd.spawn()
	}
	#[cfg(windows)]
	{
		windows_job::spawn(cmd)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
	{
		cmd.spawn()
	}
}

/// The macOS watchdog of [`spawn_dying_with_this_process`], run in a process
/// forked from the child before it execs: kill the child (this process's
/// parent) when `omp` ends before it. Never returns.
///
/// # Safety
/// Only in a process forked from one forked from `omp`, between fork and exec.
#[cfg(target_os = "macos")]
unsafe fn watch_for_parent_exit(omp: libc::pid_t) -> ! {
	// SAFETY: async-signal-safe calls on this process's own descriptors and on
	// a kqueue it owns.
	unsafe {
		let git = libc::getppid();
		// Hold none of the child's descriptors: a copy of its output pipes or of
		// std's exec-status pipe kept open here would hold up omp's reads.
		let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		let open = if libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) == 0 {
			limit.rlim_cur.min(1 << 16) as libc::c_int
		} else {
			1 << 12
		};
		for fd in 0..open {
			libc::close(fd);
		}
		let queue = libc::kqueue();
		if queue < 0 {
			libc::_exit(0);
		}
		let watch = |pid: libc::pid_t| {
			let change = libc::kevent {
				ident:  pid as libc::uintptr_t,
				filter: libc::EVFILT_PROC,
				flags:  libc::EV_ADD | libc::EV_ONESHOT,
				fflags: libc::NOTE_EXIT,
				data:   0,
				udata:  std::ptr::null_mut(),
			};
			libc::kevent(queue, &raw const change, 1, std::ptr::null_mut(), 0, std::ptr::null()) == 0
		};
		// omp already gone: it can no longer stop the child itself.
		if !watch(omp) {
			libc::kill(git, libc::SIGKILL);
			libc::_exit(0);
		}
		if !watch(git) {
			libc::_exit(0);
		}
		let mut event = std::mem::zeroed::<libc::kevent>();
		loop {
			let n = libc::kevent(queue, std::ptr::null(), 0, &raw mut event, 1, std::ptr::null());
			if n > 0 {
				if event.ident == omp as libc::uintptr_t {
					libc::kill(git, libc::SIGKILL);
				}
				libc::_exit(0);
			}
			if n < 0 && *libc::__error() != libc::EINTR {
				libc::_exit(0);
			}
		}
	}
}

#[cfg(windows)]
mod windows_job {
	use std::{
		io,
		os::windows::{
			io::AsRawHandle as _,
			process::{ChildExt as _, CommandExt as _},
		},
		process::{Child, Command},
		sync::LazyLock,
	};

	use windows_sys::Win32::{
		Foundation::HANDLE,
		System::{
			JobObjects::{
				AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
				JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
				SetInformationJobObject,
			},
			Threading::{CREATE_SUSPENDED, ResumeThread},
		},
	};

	/// The job of every child [`spawn`] starts, made once per process and never
	/// closed, so that it closes, and kills them, when this process ends.
	/// `None` when it could not be made.
	static JOB: LazyLock<Option<usize>> = LazyLock::new(|| {
		// SAFETY: plain Win32 calls on a job handle this initializer owns.
		unsafe {
			let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
			if job.is_null() {
				return None;
			}
			let mut limits = std::mem::zeroed::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
			limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
			let set = SetInformationJobObject(
				job,
				JobObjectExtendedLimitInformation,
				(&raw const limits).cast(),
				size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
			);
			(set != 0).then_some(job as usize)
		}
	});

	pub(super) fn spawn(cmd: &mut Command) -> io::Result<Child> {
		// Suspended until it is in the job: a `git` launcher that started its
		// real git before joining would leave that one outside.
		cmd.creation_flags(CREATE_SUSPENDED);
		let mut child = cmd.spawn()?;
		if let Some(job) = *JOB {
			// SAFETY: both handles are live; a refusal (a job this process is in
			// forbids it) leaves the child outside the job, as before.
			let _ =
				unsafe { AssignProcessToJobObject(job as HANDLE, child.as_raw_handle() as HANDLE) };
		}
		// SAFETY: std keeps the main thread's handle open as long as `child`.
		if unsafe { ResumeThread(child.main_thread_handle().as_raw_handle() as HANDLE) } == u32::MAX {
			let err = io::Error::last_os_error();
			let _ = child.kill();
			let _ = child.wait();
			return Err(err);
		}
		Ok(child)
	}
}

#[cfg(test)]
mod tests {
	use std::{
		fs::{self, File},
		path::{Path, PathBuf},
		process::Stdio,
		thread,
		time::{Duration, Instant},
	};

	use super::*;

	/// Where the tests below tell their child processes their scratch dir.
	const DIR: &str = "PI_ISO_TEST_GIT_PROCESS_DIR";

	/// The installed git names no repository-local variable that
	/// [`LOCAL_GIT_ENV`] lacks.
	#[test]
	fn local_git_env_names_what_git_names() {
		let output = Command::new("git")
			.args(["rev-parse", "--local-env-vars"])
			.output()
			.expect("run git");
		assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
		let listed = String::from_utf8(output.stdout).expect("git prints UTF-8");
		let listed: Vec<_> = listed.lines().filter(|name| !name.is_empty()).collect();
		assert!(!listed.is_empty(), "UNKNOWN: git listed no variable");
		let missing: Vec<_> = listed
			.iter()
			.filter(|name| !LOCAL_GIT_ENV.contains(name))
			.collect();
		assert!(missing.is_empty(), "git names {missing:?}, which LOCAL_GIT_ENV lacks");
	}

	/// This test binary run as a child: `test` with `--ignored`, told `dir`.
	fn child(test: &str, dir: &Path) -> Command {
		let mut cmd = Command::new(std::env::current_exe().unwrap());
		cmd.args(["--exact", test, "--ignored", "--nocapture", "--test-threads=1"])
			.env(DIR, dir)
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null());
		cmd
	}

	/// Polls `ready` for up to a minute.
	fn wait_for(mut ready: impl FnMut() -> bool) -> bool {
		let started = Instant::now();
		while !ready() {
			if started.elapsed() > Duration::from_mins(1) {
				return false;
			}
			thread::sleep(Duration::from_millis(20));
		}
		true
	}

	/// A process spawned by [`spawn_dying_with_this_process`] ends when the
	/// process that spawned it is killed. The grandchild holds an OS file lock
	/// while it lives; the lock coming free is its end (a zombie it left would
	/// still answer a signal probe, but holds no lock).
	#[test]
	fn a_child_dies_with_the_process_that_spawned_it() {
		let dir = std::env::temp_dir().join(format!("pi-iso-git-process-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();
		let mut spawner = child("git_process::tests::spawn_a_lock_holder", &dir)
			.spawn()
			.unwrap();
		let locked = dir.join("locked");
		assert!(
			wait_for(|| locked.exists() || spawner.try_wait().unwrap().is_some()),
			"the grandchild never took its lock"
		);
		assert!(locked.exists(), "the spawner ended before the grandchild took its lock");
		let lock = File::options()
			.read(true)
			.write(true)
			.open(dir.join("lock"))
			.unwrap();
		assert!(lock.try_lock().is_err(), "control: the grandchild does not hold the lock");
		spawner.kill().unwrap();
		spawner.wait().unwrap();
		let started = Instant::now();
		while lock.try_lock().is_err() {
			assert!(
				started.elapsed() < Duration::from_secs(10),
				"the grandchild outlived the process that spawned it by 10 s"
			);
			thread::sleep(Duration::from_millis(20));
		}
		let _ = fs::remove_dir_all(dir);
	}

	/// Run by [`a_child_dies_with_the_process_that_spawned_it`]: spawns a
	/// grandchild that holds the lock, then waits to be killed.
	#[test]
	#[ignore = "run by a_child_dies_with_the_process_that_spawned_it, in a child process"]
	fn spawn_a_lock_holder() {
		let dir = PathBuf::from(std::env::var_os(DIR).expect("run by its parent test"));
		let mut holder = child("git_process::tests::hold_the_lock", &dir);
		let _grandchild = spawn_dying_with_this_process(&mut holder).unwrap();
		// The parent kills this process; the grandchild must not outlive it.
		thread::sleep(Duration::from_mins(2));
	}

	/// Run by [`spawn_a_lock_holder`]: holds the lock until killed.
	#[test]
	#[ignore = "run by spawn_a_lock_holder, in a grandchild process"]
	fn hold_the_lock() {
		let dir = PathBuf::from(std::env::var_os(DIR).expect("run by its parent test"));
		let lock = File::options()
			.read(true)
			.write(true)
			.create(true)
			.truncate(false)
			.open(dir.join("lock"))
			.unwrap();
		lock.lock().unwrap();
		fs::write(dir.join("locked"), "").unwrap();
		thread::sleep(Duration::from_mins(2));
	}
}
