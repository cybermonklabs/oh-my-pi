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
//!   holder's feet. On Linux that spawn copies none of omp's process: std arms
//!   the parent-death signal only in a fork of omp, whose copy of omp's page
//!   tables takes time growing with omp's size, under that lock
//!   (`linux_spawn`).

use std::{
	io,
	path::{Path, PathBuf},
	process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio},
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

/// A started child process and its pipes, as [`spawn_piped`] and
/// [`spawn_dying_with_this_process`] return it. As with a std
/// [`Child`], dropping it neither kills nor reaps the process.
pub struct Spawned {
	pub stdin:  Option<ChildStdin>,
	pub stdout: Option<ChildStdout>,
	pub stderr: Option<ChildStderr>,
	process:    Process,
}

/// The process of a [`Spawned`].
enum Process {
	Std(Child),
	/// Started by `linux_spawn`, which std cannot wait for.
	#[cfg(target_os = "linux")]
	Cloned(linux_spawn::Cloned),
}

impl From<Child> for Spawned {
	fn from(mut child: Child) -> Self {
		Self {
			stdin:   child.stdin.take(),
			stdout:  child.stdout.take(),
			stderr:  child.stderr.take(),
			process: Process::Std(child),
		}
	}
}

impl Spawned {
	/// Its exit status once it has exited, reaping it; `None` while it runs.
	pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
		match &mut self.process {
			Process::Std(child) => child.try_wait(),
			#[cfg(target_os = "linux")]
			Process::Cloned(child) => child.try_wait(),
		}
	}

	/// Wait for it to exit and reap it. Its stdin is closed first, as std
	/// does, so that a child reading it to the end can exit.
	pub fn wait(&mut self) -> io::Result<ExitStatus> {
		drop(self.stdin.take());
		match &mut self.process {
			Process::Std(child) => child.wait(),
			#[cfg(target_os = "linux")]
			Process::Cloned(child) => child.wait(),
		}
	}

	/// Kill it (`SIGKILL`; `TerminateProcess` on Windows).
	pub fn kill(&mut self) -> io::Result<()> {
		match &mut self.process {
			Process::Std(child) => child.kill(),
			#[cfg(target_os = "linux")]
			Process::Cloned(child) => child.kill(),
		}
	}
}

/// Spawn `cmd` plainly, its stdout and stderr to pipes, its stdin to a pipe
/// when `pipe_stdin`, else to the null device.
pub fn spawn_piped(cmd: &mut Command, pipe_stdin: bool) -> io::Result<Spawned> {
	set_pipes(cmd, pipe_stdin);
	cmd.spawn().map(Spawned::from)
}

/// Connect `cmd`'s standard streams as [`spawn_piped`] says.
fn set_pipes(cmd: &mut Command, pipe_stdin: bool) {
	cmd.stdin(if pipe_stdin {
		Stdio::piped()
	} else {
		Stdio::null()
	})
	.stdout(Stdio::piped())
	.stderr(Stdio::piped());
}

/// Spawn `cmd` as [`spawn_piped`] does, so that its process dies with this
/// one, however this one ends (also by `SIGKILL` or `TerminateProcess`):
///
/// - Linux: `PR_SET_PDEATHSIG` with `SIGKILL`, armed by a child that shares
///   this process's memory until it execs (`linux_spawn`), so the spawn copies
///   none of this process (std arms it only in a fork). The kernel sends it
///   when the thread that spawned the child exits, so the caller must wait for
///   the child on the thread that spawned it, as rcopy's `run_program` does.
///   Only the program, arguments, environment changes and working directory of
///   `cmd` count, all that std shows of a `Command`: an `env_clear` is not
///   seen.
/// - macOS, which has no parent-death signal: a watchdog process forked between
///   fork and exec waits (`kqueue`, `EVFILT_PROC`/`NOTE_EXIT`) for this process
///   or the child to end, and kills the child when this process ends first.
/// - Windows: the child starts suspended, joins a job object that kills its
///   processes when its last handle closes (this process holds the only one,
///   until it ends), and then runs. Its own children are in the job too.
///
/// Elsewhere it is a plain spawn.
pub fn spawn_dying_with_this_process(cmd: &mut Command, pipe_stdin: bool) -> io::Result<Spawned> {
	#[cfg(target_os = "linux")]
	{
		use std::os::unix::process::CommandExt as _;
		set_pipes(cmd, pipe_stdin);
		let parent = std::process::id();
		// SAFETY: plant m8-fork: the fork path of the previous commit.
		unsafe {
			cmd.pre_exec(move || {
				if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
					return Err(io::Error::last_os_error());
				}
				if libc::getppid().cast_unsigned() != parent {
					return Err(io::Error::from_raw_os_error(libc::ESRCH));
				}
				Ok(())
			});
		}
		let _ = linux_spawn::spawn;
		cmd.spawn().map(Spawned::from)
	}
	#[cfg(target_os = "macos")]
	{
		use std::os::unix::process::CommandExt as _;
		set_pipes(cmd, pipe_stdin);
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
		cmd.spawn().map(Spawned::from)
	}
	#[cfg(windows)]
	{
		set_pipes(cmd, pipe_stdin);
		windows_job::spawn(cmd).map(Spawned::from)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
	{
		spawn_piped(cmd, pipe_stdin)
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

/// The Linux spawn of [`spawn_dying_with_this_process`]: a `clone(CLONE_VM |
/// CLONE_VFORK)` child, as glibc's `posix_spawn` makes, that arms the
/// parent-death signal and execs while the thread that cloned it waits.
///
/// The child shares this process's memory, so the clone copies none of it (a
/// fork copies the page tables of the whole process, in time growing with its
/// size). Sharing its heap, its thread-local storage and every lock in them,
/// the child makes only system calls on data prepared before the clone: no
/// allocation, no lock, nothing that can panic. Every signal, glibc's internal
/// ones included, is blocked across the clone, so that no handler of this
/// process runs in the child. The child, in order: sets every signal this
/// process does not ignore, and `SIGPIPE`, to its default (std does the same
/// for its children: Rust ignores `SIGPIPE`); arms the parent-death signal
/// and checks that this process is still its parent; installs its stdin,
/// stdout and stderr; changes to the working directory; empties its signal
/// mask; and execs the program, trying each `PATH` entry in turn as `execvp`
/// does. A failed step stores its errno for the parent and exits with status
/// 127; the parent reaps it and fails the spawn with that error (`ENOENT`
/// when no entry has the program): nothing of the program ran.
#[cfg(target_os = "linux")]
mod linux_spawn {
	use std::{
		collections::BTreeMap,
		ffi::{CString, OsStr, OsString, c_char, c_int, c_long, c_void},
		fs::File,
		io,
		os::{
			fd::{AsRawFd as _, FromRawFd as _, OwnedFd},
			unix::{ffi::OsStrExt as _, process::ExitStatusExt as _},
		},
		process::{ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus},
		ptr,
		sync::atomic::{AtomicI32, Ordering},
	};

	use super::{Process, Spawned};

	/// Bytes of the child's stack above its guard page. Its frames take a few
	/// hundred bytes; glibc gives its `posix_spawn` child 32 KiB.
	const STACK: usize = 64 << 10;

	/// The highest signal number (the kernel's 64-signal sets).
	const SIGMAX: c_int = 64;

	/// Where `execvp` looks for a program when there is no `PATH`.
	const DEFAULT_PATH: &[u8] = b"/bin:/usr/bin";

	/// A child [`spawn`] started: its pid, and its status once it is reaped.
	pub(super) struct Cloned {
		pid:    libc::pid_t,
		status: Option<ExitStatus>,
	}

	impl Cloned {
		pub(super) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
			self.reap(libc::WNOHANG)
		}

		pub(super) fn wait(&mut self) -> io::Result<ExitStatus> {
			loop {
				if let Some(status) = self.reap(0)? {
					return Ok(status);
				}
			}
		}

		pub(super) fn kill(&mut self) -> io::Result<()> {
			if self.status.is_some() {
				return Ok(());
			}
			// SAFETY: a signal to our own child, not yet reaped, so its pid is
			// not anyone else's.
			if unsafe { libc::kill(self.pid, libc::SIGKILL) } != 0 {
				return Err(io::Error::last_os_error());
			}
			Ok(())
		}

		/// `waitpid` with `flags`, again when a signal interrupts it.
		fn reap(&mut self, flags: c_int) -> io::Result<Option<ExitStatus>> {
			if let Some(status) = self.status {
				return Ok(Some(status));
			}
			let mut raw = 0;
			loop {
				// SAFETY: a wait for our own child, not yet reaped.
				match unsafe { libc::waitpid(self.pid, &raw mut raw, flags) } {
					0 => return Ok(None),
					-1 => {
						let err = io::Error::last_os_error();
						if err.kind() != io::ErrorKind::Interrupted {
							return Err(err);
						}
					},
					_ => {
						let status = ExitStatus::from_raw(raw);
						self.status = Some(status);
						return Ok(Some(status));
					},
				}
			}
		}
	}

	/// What the child reads, all of it built before the clone and alive until
	/// the clone returns.
	struct Plan {
		/// The paths to exec, in `PATH` order (one when the program names a
		/// path; none for an empty name).
		programs: Vec<CString>,
		/// NULL-terminated, pointing into `_args`.
		argv:     Vec<*const c_char>,
		/// NULL-terminated, pointing into `_env`.
		envp:     Vec<*const c_char>,
		cwd:      Option<CString>,
		/// The child's stdin, stdout and stderr: close-on-exec descriptors
		/// above 2, so installing one cannot overwrite another.
		fds:      [c_int; 3],
		/// The signals this process ignores (bit `sig - 1`), `SIGPIPE` aside:
		/// they stay ignored.
		ignored:  u64,
		/// This process, the child's parent while it lives.
		parent:   libc::pid_t,
		/// The errno of the child's step that failed; 0 when it exec'd.
		errno:    AtomicI32,
		_args:    Vec<CString>,
		_env:     Vec<CString>,
	}

	pub(super) fn spawn(cmd: &Command, pipe_stdin: bool) -> io::Result<Spawned> {
		let env = environment(cmd);
		let programs =
			programs(cmd.get_program(), env.get(OsStr::new("PATH")).map(OsString::as_os_str))?;
		let args = std::iter::once(cmd.get_program())
			.chain(cmd.get_args())
			.map(|arg| c_string(arg.as_bytes()))
			.collect::<io::Result<Vec<_>>>()?;
		let env = env
			.iter()
			.map(|(name, value)| {
				let mut entry = name.as_bytes().to_vec();
				entry.push(b'=');
				entry.extend_from_slice(value.as_bytes());
				c_string(&entry)
			})
			.collect::<io::Result<Vec<_>>>()?;
		let cwd = cmd
			.get_current_dir()
			.map(|dir| c_string(dir.as_os_str().as_bytes()))
			.transpose()?;
		let (stdin_child, stdin) = if pipe_stdin {
			let (read, write) = pipe()?;
			(read, Some(write))
		} else {
			(above_stdio(File::open("/dev/null")?.into())?, None)
		};
		let (stdout, stdout_child) = pipe()?;
		let (stderr, stderr_child) = pipe()?;
		let plan = Plan {
			programs,
			argv: nul_terminated(&args),
			envp: nul_terminated(&env),
			cwd,
			fds: [stdin_child.as_raw_fd(), stdout_child.as_raw_fd(), stderr_child.as_raw_fd()],
			ignored: ignored_signals(),
			parent: std::process::id().cast_signed(),
			errno: AtomicI32::new(0),
			_args: args,
			_env: env,
		};
		let stack = Stack::new()?;
		// SAFETY: `plan` and `stack` live until it returns.
		let pid = unsafe { clone_child(&plan, &stack) }?;
		drop((stdin_child, stdout_child, stderr_child, stack));
		let mut child = Cloned { pid, status: None };
		let errno = plan.errno.load(Ordering::Relaxed);
		if errno != 0 {
			let _ = child.wait();
			return Err(io::Error::from_raw_os_error(errno));
		}
		Ok(Spawned {
			stdin:   stdin.map(ChildStdin::from),
			stdout:  Some(ChildStdout::from(stdout)),
			stderr:  Some(ChildStderr::from(stderr)),
			process: Process::Cloned(child),
		})
	}

	/// The child's environment: this process's, with `cmd`'s changes.
	fn environment(cmd: &Command) -> BTreeMap<OsString, OsString> {
		let mut env: BTreeMap<_, _> = std::env::vars_os().collect();
		for (name, value) in cmd.get_envs() {
			match value {
				Some(value) => env.insert(name.to_owned(), value.to_owned()),
				None => env.remove(name),
			};
		}
		env
	}

	/// The paths `execvp` tries for `program` with `path` as `PATH`.
	fn programs(program: &OsStr, path: Option<&OsStr>) -> io::Result<Vec<CString>> {
		let name = program.as_bytes();
		if name.is_empty() {
			return Ok(Vec::new());
		}
		if name.contains(&b'/') {
			return Ok(vec![c_string(name)?]);
		}
		path
			.map_or(DEFAULT_PATH, OsStr::as_bytes)
			.split(|&byte| byte == b':')
			.map(|dir| {
				// An empty entry is the working directory.
				let mut full = dir.to_vec();
				if !full.is_empty() {
					full.push(b'/');
				}
				full.extend_from_slice(name);
				c_string(&full)
			})
			.collect()
	}

	fn c_string(bytes: &[u8]) -> io::Result<CString> {
		CString::new(bytes).map_err(|_| {
			io::Error::new(io::ErrorKind::InvalidInput, "nul byte found in provided data")
		})
	}

	/// Pointers to `strings`, then NULL.
	fn nul_terminated(strings: &[CString]) -> Vec<*const c_char> {
		strings
			.iter()
			.map(|string| string.as_ptr())
			.chain(std::iter::once(ptr::null()))
			.collect()
	}

	/// A pipe's read and write ends, close-on-exec and above 2.
	fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
		let (read, write) = io::pipe()?;
		Ok((above_stdio(read.into())?, above_stdio(write.into())?))
	}

	/// `fd`, or a close-on-exec copy of it above 2 where it is 0, 1 or 2 (in a
	/// process started with a standard stream closed).
	fn above_stdio(fd: OwnedFd) -> io::Result<OwnedFd> {
		if fd.as_raw_fd() > 2 {
			return Ok(fd);
		}
		// SAFETY: a copy of a descriptor we own.
		let copy = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
		if copy < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: a new descriptor that nothing else owns.
		Ok(unsafe { OwnedFd::from_raw_fd(copy) })
	}

	/// The signals this process ignores now, `SIGPIPE` aside, as bits
	/// `sig - 1`.
	fn ignored_signals() -> u64 {
		let mut ignored = 0;
		for sig in 1..=SIGMAX {
			// The kernel's `struct sigaction`, the handler first: three or
			// four words on every architecture Linux runs this on.
			let mut action = [0usize; 4];
			// SAFETY: no new action; room for the old one.
			let read = unsafe {
				libc::syscall(
					libc::SYS_rt_sigaction,
					sig,
					ptr::null::<usize>(),
					action.as_mut_ptr(),
					size_of::<u64>(),
				)
			};
			if read == 0 && action[0] == libc::SIG_IGN && sig != libc::SIGPIPE {
				ignored |= 1 << (sig - 1);
			}
		}
		ignored
	}

	/// Clone the child of `plan` on `stack` with every signal blocked, and
	/// unblock them again; its pid, once it exec'd or exited.
	///
	/// # Safety
	/// `plan` and `stack` stay alive until it returns (the clone returns only
	/// once the child exec'd or exited).
	unsafe fn clone_child(plan: &Plan, stack: &Stack) -> io::Result<libc::pid_t> {
		let all = !0u64;
		let mut old = 0u64;
		// SAFETY: valid sets.
		if unsafe { sigprocmask(libc::SIG_BLOCK, &raw const all, &raw mut old) } != 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: the child runs on `stack`, which nothing else uses, and
		// reads `plan`; the caller keeps both alive.
		let pid = unsafe {
			libc::clone(
				entry,
				stack.top(),
				libc::CLONE_VM | libc::CLONE_VFORK | libc::SIGCHLD,
				ptr::from_ref(plan).cast_mut().cast(),
			)
		};
		// Read before anything else changes errno.
		let cloned = if pid < 0 {
			Err(io::Error::last_os_error())
		} else {
			Ok(pid)
		};
		let added = all & !old;
		// SAFETY: a valid set; no old set wanted.
		if unsafe { sigprocmask(libc::SIG_UNBLOCK, &raw const added, ptr::null_mut()) } != 0 {
			let err = io::Error::last_os_error();
			if let Ok(pid) = cloned {
				let mut child = Cloned { pid, status: None };
				let _ = child.kill();
				let _ = child.wait();
			}
			return Err(err);
		}
		cloned
	}

	/// The child: set up and exec; on a failure store its errno and exit 127.
	extern "C" fn entry(arg: *mut c_void) -> c_int {
		// SAFETY: `arg` is the `Plan` of `clone_child`, alive until the clone
		// returns.
		let plan = unsafe { &*arg.cast::<Plan>() };
		// SAFETY: the vfork child of `clone_child`, which blocked every signal.
		let errno = unsafe { run(plan) };
		plan.errno.store(errno, Ordering::Relaxed);
		// SAFETY: ends the child without running any code of this process's.
		unsafe { libc::_exit(127) }
	}

	/// The child's steps (see the module docs); the errno of the one that
	/// failed (`execve` returns only when it failed).
	///
	/// # Safety
	/// Only in a vfork child of a thread that blocked every signal.
	unsafe fn run(plan: &Plan) -> c_int {
		// SAFETY: system calls on data the caller prepared, none allocating or
		// locking; the strings and arrays are NUL- and NULL-terminated.
		unsafe {
			for sig in 1..=SIGMAX {
				if sig == libc::SIGKILL || sig == libc::SIGSTOP {
					continue;
				}
				let handler = if (plan.ignored >> (sig - 1)) & 1 != 0 {
					libc::SIG_IGN
				} else {
					libc::SIG_DFL
				};
				if set_action(sig, handler) != 0 {
					return errno_now();
				}
			}
			if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
				return errno_now();
			}
			// This process may have ended before the signal was armed; then
			// nothing would ever send it.
			if libc::getppid() != plan.parent {
				return libc::ESRCH;
			}
			for (target, &fd) in (0..).zip(&plan.fds) {
				if libc::dup2(fd, target) < 0 {
					return errno_now();
				}
			}
			if let Some(cwd) = &plan.cwd
				&& libc::chdir(cwd.as_ptr()) != 0
			{
				return errno_now();
			}
			// Only now may pending signals arrive: they act as on the program.
			let empty = 0u64;
			if sigprocmask(libc::SIG_SETMASK, &raw const empty, ptr::null_mut()) != 0 {
				return errno_now();
			}
			let mut errno = libc::ENOENT;
			let mut denied = false;
			for program in &plan.programs {
				libc::execve(program.as_ptr(), plan.argv.as_ptr(), plan.envp.as_ptr());
				errno = errno_now();
				match errno {
					libc::EACCES => denied = true,
					libc::ENOENT | libc::ENOTDIR | libc::ESTALE | libc::ENODEV | libc::ETIMEDOUT => {},
					_ => return errno,
				}
			}
			if denied { libc::EACCES } else { errno }
		}
	}

	/// `rt_sigaction(sig, handler)` with no flags and an empty mask; glibc's
	/// `sigaction` refuses its internal signals. 0, or -1 with errno set.
	unsafe fn set_action(sig: c_int, handler: libc::sighandler_t) -> c_long {
		// The kernel's `struct sigaction`: the handler, the flags, `sa_restorer`
		// and the mask (x86-64, 64-bit Arm). Only the handler is set, so an
		// architecture without `sa_restorer` reads the same action from it.
		let action: [usize; 4] = [handler, 0, 0, 0];
		// SAFETY: a valid action, no old action wanted, the kernel's set size.
		unsafe {
			libc::syscall(
				libc::SYS_rt_sigaction,
				sig,
				action.as_ptr(),
				ptr::null_mut::<usize>(),
				size_of::<u64>(),
			)
		}
	}

	/// `rt_sigprocmask` on the kernel's 64-signal set; glibc's `sigprocmask`
	/// leaves its internal signals out. 0, or -1 with errno set.
	unsafe fn sigprocmask(how: c_int, set: *const u64, old: *mut u64) -> c_long {
		// SAFETY: the caller passes sets valid for the call (or a null `old`).
		unsafe { libc::syscall(libc::SYS_rt_sigprocmask, how, set, old, size_of::<u64>()) }
	}

	/// The calling thread's errno.
	fn errno_now() -> c_int {
		// SAFETY: libc's errno location of the calling thread, always valid.
		unsafe { *libc::__errno_location() }
	}

	/// The child's stack: an anonymous mapping whose lowest page is a guard.
	struct Stack {
		base: *mut c_void,
		len:  usize,
	}

	impl Stack {
		fn new() -> io::Result<Self> {
			// SAFETY: sysconf takes no pointers.
			let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) })
				.ok()
				.filter(|&page| page > 0)
				.unwrap_or(4096);
			let len = STACK + page;
			// SAFETY: a new private anonymous mapping; the result is checked.
			let base = unsafe {
				libc::mmap(
					ptr::null_mut(),
					len,
					libc::PROT_READ | libc::PROT_WRITE,
					libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_STACK,
					-1,
					0,
				)
			};
			if base == libc::MAP_FAILED {
				return Err(io::Error::last_os_error());
			}
			// Unmapped on drop from here on.
			let stack = Self { base, len };
			// SAFETY: the lowest page of the mapping above.
			if unsafe { libc::mprotect(base, page, libc::PROT_NONE) } != 0 {
				return Err(io::Error::last_os_error());
			}
			Ok(stack)
		}

		/// Where the child's stack starts: stacks grow down on every
		/// architecture Linux runs this on.
		const fn top(&self) -> *mut c_void {
			self.base.wrapping_byte_add(self.len)
		}
	}

	impl Drop for Stack {
		fn drop(&mut self) {
			// SAFETY: the mapping `new` made, which the child no longer uses: it
			// exec'd or exited before its clone returned.
			unsafe { libc::munmap(self.base, self.len) };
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
		let _grandchild = spawn_dying_with_this_process(&mut holder, false).unwrap();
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

	/// This test binary run as a child, `test` with `--ignored` alone in its
	/// process; its output, once it passed.
	#[cfg(target_os = "linux")]
	fn run_alone(test: &str) -> String {
		let output = Command::new(std::env::current_exe().unwrap())
			.args(["--exact", test, "--ignored", "--nocapture", "--test-threads=1"])
			.stdin(Stdio::null())
			.output()
			.unwrap();
		let text = format!(
			"{}{}",
			String::from_utf8_lossy(&output.stdout),
			String::from_utf8_lossy(&output.stderr)
		);
		assert!(output.status.success(), "{test} failed:\n{text}");
		assert!(text.contains("1 passed"), "UNKNOWN: {test} did not run:\n{text}");
		text
	}

	/// On Linux [`spawn_dying_with_this_process`] copies none of this process.
	/// A fork would (std arms the parent-death signal only in a fork, which
	/// copies the page tables of the whole process, in time growing with its
	/// size), and every page this process wrote then faults again on its next
	/// write. Counted in a process of its own, so that no fork by another
	/// test's thread lands in the count.
	#[cfg(target_os = "linux")]
	#[test]
	fn spawning_copies_none_of_this_process() {
		run_alone("git_process::tests::count_page_faults_around_spawns");
	}

	/// Run by [`spawning_copies_none_of_this_process`], alone in its process.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run by spawning_copies_none_of_this_process, in a child process"]
	fn count_page_faults_around_spawns() {
		use std::os::unix::process::CommandExt as _;
		const PAGES: usize = 16 << 10;
		// SAFETY: sysconf takes no pointers.
		let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).unwrap();
		let len = PAGES * page;
		// SAFETY: a new private anonymous mapping, checked below.
		let region = unsafe {
			libc::mmap(
				std::ptr::null_mut(),
				len,
				libc::PROT_READ | libc::PROT_WRITE,
				libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
				-1,
				0,
			)
		};
		assert_ne!(region, libc::MAP_FAILED, "mmap: {}", io::Error::last_os_error());
		// Small pages, so that a fork write-protects each one apart.
		// SAFETY: the mapping above.
		unsafe { libc::madvise(region, len, libc::MADV_NOHUGEPAGE) };
		let bytes = region.cast::<u8>();
		// The faults of writing every page once more.
		let rewrite = || {
			let before = minor_faults();
			for n in 0..PAGES {
				// SAFETY: inside the mapping.
				unsafe { bytes.add(n * page).write_volatile(1) };
			}
			minor_faults() - before
		};
		rewrite();
		let idle = rewrite();
		assert!(
			idle < PAGES / 8,
			"control: rewriting {PAGES} written pages faulted {idle} times with no spawn"
		);
		let mut forked = Command::new("true");
		// SAFETY: the hook does nothing; it only makes std fork.
		unsafe { forked.pre_exec(|| Ok(())) };
		assert!(forked.status().unwrap().success());
		let after_fork = rewrite();
		assert!(
			after_fork > PAGES / 2,
			"control: after a fork {after_fork} of {PAGES} rewritten pages faulted; the count cannot \
			 see a fork"
		);
		let mut child = spawn_dying_with_this_process(&mut Command::new("true"), false).unwrap();
		assert!(child.wait().unwrap().success());
		let after_spawn = rewrite();
		assert!(
			after_spawn < PAGES / 8,
			"after spawn_dying_with_this_process {after_spawn} of {PAGES} rewritten pages faulted: \
			 it copied this process, as a fork does"
		);
		// SAFETY: the mapping above, no longer used.
		unsafe { libc::munmap(region, len) };
	}

	/// The calling thread's minor page faults so far.
	#[cfg(target_os = "linux")]
	fn minor_faults() -> usize {
		let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
		// SAFETY: room for the usage.
		assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_THREAD, usage.as_mut_ptr()) }, 0);
		// SAFETY: filled in above.
		usize::try_from(unsafe { usage.assume_init() }.ru_minflt).unwrap()
	}

	/// On Linux a child of [`spawn_dying_with_this_process`] starts as std
	/// starts one: no signal blocked, though the spawning thread blocks one,
	/// and `SIGPIPE` at its default, though this process (Rust) ignores it.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_child_spawned_to_die_starts_with_no_signal_blocked_and_sigpipe_at_its_default() {
		use std::io::Read as _;
		let bit = |sig: libc::c_int| 1u64 << (sig - 1);
		let mut usr2 = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
		let mut old = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
		// SAFETY: valid sets; only this thread's mask changes, and is restored
		// below.
		unsafe {
			libc::sigemptyset(usr2.as_mut_ptr());
			libc::sigaddset(usr2.as_mut_ptr(), libc::SIGUSR2);
			assert_eq!(libc::pthread_sigmask(libc::SIG_BLOCK, usr2.as_ptr(), old.as_mut_ptr()), 0);
		}
		let own = fs::read_to_string("/proc/thread-self/status").unwrap();
		let spawned =
			spawn_dying_with_this_process(Command::new("cat").arg("/proc/self/status"), false);
		// SAFETY: the mask saved above.
		unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, old.as_ptr(), std::ptr::null_mut()) };
		let mut child = spawned.unwrap();
		let mut text = String::new();
		child
			.stdout
			.take()
			.unwrap()
			.read_to_string(&mut text)
			.unwrap();
		assert!(child.wait().unwrap().success());
		assert!(
			signal_set(&own, "SigBlk") & bit(libc::SIGUSR2) != 0,
			"control: the spawning thread does not block SIGUSR2:\n{own}"
		);
		assert!(
			signal_set(&own, "SigIgn") & bit(libc::SIGPIPE) != 0,
			"control: this process does not ignore SIGPIPE:\n{own}"
		);
		assert_eq!(signal_set(&text, "SigBlk"), 0, "the child starts with signals blocked:\n{text}");
		assert_eq!(
			signal_set(&text, "SigIgn") & bit(libc::SIGPIPE),
			0,
			"the child starts ignoring SIGPIPE:\n{text}"
		);
	}

	/// The signal set on the `name:` line of a `/proc/<pid>/status`.
	#[cfg(target_os = "linux")]
	fn signal_set(status: &str, name: &str) -> u64 {
		let hex = status
			.lines()
			.find_map(|line| line.strip_prefix(name)?.strip_prefix(':'))
			.unwrap_or_else(|| panic!("UNKNOWN: no {name} line in:\n{status}"));
		u64::from_str_radix(hex.trim(), 16).unwrap()
	}

	/// A child of [`spawn_dying_with_this_process`] runs the program it is
	/// given, looked for on `PATH`, with its arguments, this process's
	/// environment with the command's changes, in the command's working
	/// directory, reading the stdin it is fed; its output and exit status come
	/// back.
	#[cfg(unix)]
	#[test]
	fn a_child_spawned_to_die_runs_the_command_it_was_given() {
		use std::io::{Read as _, Write as _};
		assert!(std::env::var_os("HOME").is_some(), "UNKNOWN: this process has no HOME to remove");
		let dir =
			std::env::temp_dir().join(format!("pi-iso-git-process-command-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();
		let mut cmd = Command::new("sh");
		cmd.args([
			"-c",
			r#"printf '%s|%s|%s|' "$1" "$PI_ISO_ADDED" "${HOME-removed}"; pwd; cat; exit 3"#,
			"sh",
			"one two",
		])
		.env("PI_ISO_ADDED", "added")
		.env_remove("HOME")
		.current_dir(&dir);
		let mut child = spawn_dying_with_this_process(&mut cmd, true).unwrap();
		let mut stdin = child.stdin.take().unwrap();
		stdin.write_all(b"fed").unwrap();
		drop(stdin);
		let mut out = String::new();
		child
			.stdout
			.take()
			.unwrap()
			.read_to_string(&mut out)
			.unwrap();
		let status = child.wait().unwrap();
		let real = fs::canonicalize(&dir).unwrap();
		let _ = fs::remove_dir_all(&dir);
		assert_eq!(out, format!("one two|added|removed|{}\nfed", real.display()));
		assert_eq!(status.code(), Some(3));
	}

	/// A program found nowhere fails [`spawn_dying_with_this_process`] with
	/// `NotFound`, which rcopy reports as git missing, both looked for on
	/// `PATH` and named by a path.
	#[cfg(unix)]
	#[test]
	fn a_program_found_nowhere_fails_the_spawn_as_not_found() {
		for program in ["pi-iso-no-such-program", "/nonexistent/pi-iso-no-such-program"] {
			let err = spawn_dying_with_this_process(&mut Command::new(program), false)
				.err()
				.unwrap_or_else(|| panic!("{program} started"));
			assert_eq!(err.kind(), io::ErrorKind::NotFound, "{program}: {err}");
		}
	}
}
