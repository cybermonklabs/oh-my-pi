//! N-API bindings for cross-platform process tree management.
//!
//! The platform-specific implementation lives in [`omp_shell::proctree`]; this
//! module is a thin shim that exposes that crate's `Process` surface to
//! JavaScript and re-exports the termination primitives used by other native
//! modules (e.g. [`crate::pty`]).

use std::time::Duration;

use napi::{
	Env, JsString, Result,
	bindgen_prelude::{PromiseRaw, Unknown},
};
use napi_derive::napi;
use omp_shell::proctree::{self as core_process, ProcessStatus as CoreProcessStatus};
pub use omp_shell::proctree::{KILL_SIGNAL, TERM_SIGNAL, TerminationTargets, kill_process_group};

use crate::{js::into_string, task};

#[derive(Default)]
#[napi(object)]
pub struct ProcessTerminateOptions<'env> {
	/// Also signal the process group when supported by the platform.
	pub group:              Option<bool>,
	/// On Unix, send TERM to this process alone: it forwards the signal and
	/// exits once what it runs is gone. A hard kill still reaches the group and
	/// all descendants.
	pub root_forwards_term: Option<bool>,
	/// Milliseconds to wait after polite termination before hard-killing.
	/// Omit to use the default grace period. Pass a negative value to skip the
	/// graceful phase and hard-kill immediately. The wait keeps this bound by
	/// the clock, and can end past it by one check (in group mode, a scan of
	/// the process table), plus its first check when that alone outlasts the
	/// bound, plus any delay of the scheduler.
	pub graceful_ms:        Option<i32>,
	/// Milliseconds to wait after hard-kill for the process tree to exit. The
	/// wait keeps this bound by the clock, and can end past it by one check
	/// (in group mode, a scan of the process table), plus its first check when
	/// that alone outlasts the bound, plus any delay of the scheduler.
	pub timeout_ms:         Option<u32>,
	/// Abort signal for cancelling termination while waiting.
	pub signal:             Option<Unknown<'env>>,
}

/// Options for waiting on a process exit.
#[derive(Default)]
#[napi(object)]
pub struct ProcessWaitOptions<'env> {
	/// Milliseconds to wait before returning false. Omit to wait indefinitely.
	pub timeout_ms: Option<u32>,
	/// Abort signal for cancelling the wait.
	pub signal:     Option<Unknown<'env>>,
}

/// Current state of a process reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum ProcessStatus {
	/// The referenced process is still running.
	#[napi(value = "running")]
	Running,
	/// The referenced process has exited or is no longer observable.
	#[napi(value = "exited")]
	Exited,
}

impl From<CoreProcessStatus> for ProcessStatus {
	fn from(value: CoreProcessStatus) -> Self {
		match value {
			CoreProcessStatus::Running => Self::Running,
			CoreProcessStatus::Exited => Self::Exited,
		}
	}
}

/// Stable process reference.
#[napi]
#[derive(Clone)]
pub struct Process {
	inner: core_process::Process,
}

#[napi]
#[allow(clippy::use_self, reason = "napi return types must name the exported class")]
impl Process {
	/// Open a stable process reference from a PID: `null` when the process is
	/// gone, or cannot be read to pin it (no descriptor left). Where
	/// `pidfd_open` is unavailable (`ENOSYS`, or `EPERM` from a seccomp or LSM
	/// filter), the process is pinned by its start time instead.
	#[napi]
	pub fn from_pid(pid: i32) -> Option<Process> {
		core_process::Process::from_pid(pid).map(Self::from_inner)
	}

	/// Open stable process references whose executable path matches exactly.
	#[napi]
	pub fn from_path(path: JsString) -> Result<Vec<Process>> {
		Ok(core_process::Process::from_path(into_string(path)?)
			.into_iter()
			.map(Self::from_inner)
			.collect())
	}

	/// Operating-system process identifier for this process reference.
	#[napi(getter)]
	pub const fn pid(&self) -> i32 {
		self.inner.pid()
	}

	/// Parent process id for this process, when available.
	#[napi(getter)]
	pub fn ppid(&self) -> Option<i32> {
		self.inner.ppid()
	}

	/// The kernel's start mark of this process, read when it was pinned: on
	/// Linux the boot id and the start in clock ticks since that boot
	/// (`/proc/<pid>/stat` field 22); on macOS and Windows the start time the
	/// kernel recorded. A pid recorded with its mark names that process
	/// alone (one that reused the pid has another mark), whatever the wall
	/// clock did since. `null` when the boot id cannot be read (no descriptor
	/// left, a sandbox that hides it): no mark is known, which proves nothing
	/// about the process.
	#[napi(getter)]
	pub fn start_mark(&self) -> Option<String> {
		self.inner.start_mark()
	}

	/// Launch arguments for this process.
	#[napi]
	pub fn args(&self) -> Vec<String> {
		self.inner.args()
	}

	/// Basename of the running process's OS executable image, not `argv[0]`.
	/// Returns null when the image is unreadable or the process has exited.
	#[napi]
	pub fn executable_name(&self) -> Option<String> {
		self.inner.executable_name()
	}

	/// Send `signal` to an owned POSIX process group, even after its leader
	/// exits. Defaults to hard-kill. Returns false if no signal was delivered
	/// or the platform does not support process groups.
	#[napi]
	pub fn kill_group(pgid: i32, signal: Option<i32>) -> bool {
		kill_process_group(pgid, signal.unwrap_or(KILL_SIGNAL))
	}

	/// Signal only this process through its pinned identity.
	#[napi]
	pub fn signal(&self, signal: i32) -> bool {
		self.inner.signal(signal)
	}

	/// Send `signal` to this process and its descendants, children first.
	///
	/// On Linux and macOS the signal is forwarded as-is. On Windows there is no
	/// signal abstraction, so the `signal` argument is ignored and the entire
	/// tree is hard-killed via `TerminateProcess`. Defaults to the POSIX
	/// hard-kill signal.
	#[napi]
	pub fn kill_tree(&self, signal: Option<i32>) -> u32 {
		self.inner.kill_tree(signal)
	}

	/// Gracefully terminate this process and its descendants.
	///
	/// By default this waits 1000ms after polite termination before
	/// hard-killing. Pass `graceful_ms < 0` to skip the graceful phase.
	///
	/// The call can take longer than `graceful_ms` and `timeout_ms` together:
	/// before each signal it walks the process tree, and the hard signal also
	/// walks the tree of each process the polite signal reached that has left
	/// it; a walk can wait for processes to stop, up to about 5 s for each
	/// level of the tree, and on Linux with a grace period the polite signal's
	/// walk steps each process it stopped itself that blocks the signal, one
	/// after another, up to about 5 s of steps for each, then one more wait of
	/// up to about 5 s for it to stop (about 10 s in all). Each wait can also
	/// end past its bound by one check, plus its first check when that alone
	/// outlasts the bound, plus any delay of the scheduler. Resolves `false`
	/// when the hard wait's last look did not see the tree, and with `group`
	/// the process group, ended: a process still ran, or the group could not
	/// be read. `true` can come past the bound, when a look that ran late
	/// finds them ended.
	#[napi]
	pub fn terminate<'env>(
		&self,
		env: &'env Env,
		options: Option<ProcessTerminateOptions<'env>>,
	) -> Result<PromiseRaw<'env, bool>> {
		let options = options.unwrap_or_default();
		let group = options.group.unwrap_or(false);
		let root_forwards_term = options.root_forwards_term.unwrap_or(false);
		let graceful_ms = options.graceful_ms.unwrap_or(1000);
		let timeout_ms = options.timeout_ms.unwrap_or(5000);
		let ct = task::CancelToken::new(None, options.signal);
		let process = self.inner.clone();
		task::future(env, "process.terminate", async move {
			process
				.terminate_tree(group, root_forwards_term, graceful_ms, timeout_ms, ct.into_core())
				.await
				.map_err(|err| napi::Error::from_reason(err.to_string()))
		})
	}

	/// Wait until this process exits.
	///
	/// When `options.timeout_ms` is omitted, waits until the process exits.
	#[napi]
	pub fn wait_for_exit<'env>(
		&self,
		env: &'env Env,
		options: Option<ProcessWaitOptions<'env>>,
	) -> Result<PromiseRaw<'env, bool>> {
		let options = options.unwrap_or_default();
		let ct = task::CancelToken::new(None, options.signal);
		let timeout = options
			.timeout_ms
			.map(|ms| Duration::from_millis(u64::from(ms)));
		let process = self.inner.clone();
		task::future(env, "process.wait_for_exit", async move {
			process
				.wait_for_exit(timeout, ct.into_core())
				.await
				.map_err(|err| napi::Error::from_reason(err.to_string()))
		})
	}

	/// Process group id for this process, when supported by the platform.
	#[napi]
	#[allow(clippy::missing_const_for_fn, reason = "#[napi] generates a non-const wrapper")]
	pub fn group_id(&self) -> Option<i32> {
		self.inner.group_id()
	}

	/// Direct children of this process as stable process references.
	#[napi]
	pub fn children(&self) -> Vec<Process> {
		self
			.inner
			.children()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Current status of this process reference.
	#[napi]
	pub fn status(&self) -> ProcessStatus {
		self.inner.status().into()
	}

	/// Process start time in milliseconds since the Unix epoch, when the
	/// platform reports it; a pid-reuse guard for re-adopting processes.
	#[napi]
	pub fn start_time(&self) -> Option<f64> {
		start_time_ms(self.inner.pid())
	}
}

impl Process {
	pub(crate) const fn from_inner(inner: core_process::Process) -> Self {
		Self { inner }
	}
}

/// Start time of `pid` in milliseconds since the Unix epoch.
#[cfg(target_os = "linux")]
fn start_time_ms(pid: i32) -> Option<f64> {
	Some(start_to_epoch_ms()?(omp_builtins::proc_sys::start_time(pid)?))
}

/// Converts a kernel start time (`/proc/<pid>/stat` clock ticks since boot,
/// the unit of `omp_shell::sys::proc::ProcInfo::start`) to milliseconds since
/// the Unix epoch.
#[cfg(target_os = "linux")]
fn start_to_epoch_ms() -> Option<impl Fn(u64) -> f64> {
	// The clock fallback is read once per process: recomputed per scan it drifts
	// by the gap between its two clock reads, and the reused-pid check compares
	// start times across scans.
	static CLOCK_BOOT_SECS: std::sync::LazyLock<Option<f64>> =
		std::sync::LazyLock::new(boot_secs_from_clock);
	// SAFETY: sysconf reads a process-global constant.
	let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
	if hz <= 0 {
		return None;
	}
	let hz = hz as f64;
	let boot_secs = boot_secs_from_proc_stat().or_else(|| *CLOCK_BOOT_SECS)?;
	Some(move |ticks: u64| (boot_secs + ticks as f64 / hz) * 1000.0)
}

/// Kernel boot time in seconds since the epoch, from the `btime` line of
/// `/proc/stat`.
#[cfg(target_os = "linux")]
fn boot_secs_from_proc_stat() -> Option<f64> {
	let stat = std::fs::read_to_string("/proc/stat").ok()?;
	stat
		.lines()
		.find_map(|line| line.strip_prefix("btime "))?
		.trim()
		.parse()
		.ok()
}

/// Kernel boot time in seconds since the epoch, as `CLOCK_REALTIME -
/// CLOCK_BOOTTIME` (boottime counts suspend), for kernels that deny
/// `/proc/stat` such as Android under `SELinux`.
#[cfg(target_os = "linux")]
fn boot_secs_from_clock() -> Option<f64> {
	let read = |clock| {
		let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
		// SAFETY: `ts` is a valid, writable timespec.
		(unsafe { libc::clock_gettime(clock, &mut ts) } == 0)
			.then_some(ts.tv_sec as f64 + ts.tv_nsec as f64 / 1e9)
	};
	Some(read(libc::CLOCK_REALTIME)? - read(libc::CLOCK_BOOTTIME)?)
}

/// Converts a kernel start time (µs since the epoch on macOS, the unit of
/// `omp_shell::sys::proc::ProcInfo::start`) to milliseconds since the epoch.
#[cfg(target_os = "macos")]
#[allow(clippy::unnecessary_wraps, reason = "matches the Linux conversion, which can fail")]
fn start_to_epoch_ms() -> Option<impl Fn(u64) -> f64> {
	Some(|micros: u64| micros as f64 / 1000.0)
}

/// Start time of `pid` in milliseconds since the Unix epoch.
#[cfg(target_os = "macos")]
fn start_time_ms(pid: i32) -> Option<f64> {
	let info = omp_builtins::proc_sys::bsdinfo(pid)?;
	Some((info.pbi_start_tvsec as f64).mul_add(1000.0, info.pbi_start_tvusec as f64 / 1000.0))
}

/// Start time of `pid` in milliseconds since the Unix epoch.
#[cfg(windows)]
fn start_time_ms(pid: i32) -> Option<f64> {
	use omp_builtins::proc_sys as sys;
	/// FILETIME ticks (100 ns) between 1601-01-01 and 1970-01-01.
	const EPOCH_DELTA_TICKS: u64 = 116_444_736_000_000_000;
	let handle =
		sys::open_process(u32::try_from(pid).ok()?, sys::PROCESS_QUERY_LIMITED_INFORMATION)?;
	let creation = sys::process_times(&handle)?.0;
	Some(creation.checked_sub(EPOCH_DELTA_TICKS)? as f64 / 10_000.0)
}

/// Start time of `pid` in milliseconds since the Unix epoch.
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn start_time_ms(_pid: i32) -> Option<f64> {
	None
}

/// A live process, as an environment scan or a pid lookup found it.
#[napi(object)]
pub struct TaggedProcess {
	pub pid:            i32,
	pub ppid:           i32,
	/// Session id; equal to `pid` for a session leader, `-1` when the kernel
	/// does not say.
	pub sid:            i32,
	/// ms since the epoch
	pub started_at:     f64,
	/// full command line, args joined by spaces
	pub command:        String,
	/// SIGHUP is ignored (nohup)
	pub ignores_hangup: bool,
	pub stopped:        bool,
	/// The scanned variable's value ([`list_processes_with_env_prefix`]);
	/// unset for a pid lookup.
	pub env_value:      Option<String>,
}

/// Regular files a process's stdout/stderr point at.
#[napi(object)]
pub struct ProcessOutputFiles {
	pub stdout: Option<String>,
	pub stderr: Option<String>,
}

/// Live processes (never the caller) whose environment sets `name` to a
/// value starting with `prefix`, each with that value.
///
/// Reads the environment each process was exec'd with: only the caller's
/// user's processes are readable (every process for root), others are
/// skipped. macOS also withholds the environment of Apple platform binaries
/// (`/bin/sh`, `/bin/sleep`, …) even from the same user, so those never match
/// there. Empty on platforms without a readable process environment
/// (Windows).
///
/// On Linux the scan opens no file of a process whose environment it cannot
/// read (another user's, or for root a kernel thread), and reads the rest of
/// a record only for a match; it still walks every entry of `/proc`, tens of
/// milliseconds on a host with thousands of kernel threads. macOS reads the
/// whole process table. Prefer [`list_processes_with_env_prefix_async`]
/// unless the caller cannot wait: this one blocks the JS thread.
#[napi]
pub fn list_processes_with_env_prefix(name: String, prefix: String) -> Result<Vec<TaggedProcess>> {
	scan::with_env_prefix(&name, &prefix).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Same result as [`list_processes_with_env_prefix`], but the scan runs on the
/// native blocking pool, so it never stalls the JavaScript event loop.
#[napi]
pub fn list_processes_with_env_prefix_async(
	name: String,
	prefix: String,
) -> task::Promise<Vec<TaggedProcess>> {
	task::blocking("ps.list_processes_with_env_prefix", (), move |_| {
		list_processes_with_env_prefix(name, prefix)
	})
}

/// The record of each of `pids` that is alive, whichever user it runs as.
///
/// Zombies, unknown pids and threads that lead no thread group are skipped.
/// Linux reads only those pids; macOS reads the whole process table. Empty
/// on Windows.
///
/// Prefer [`process_info_async`] unless the caller cannot wait: the reads
/// block the JS thread.
#[napi]
pub fn process_info(pids: Vec<i32>) -> Result<Vec<TaggedProcess>> {
	scan::info(&pids).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Same result as [`process_info`], but the reads run on the native blocking
/// pool, so they never stall the JavaScript event loop.
#[napi]
pub fn process_info_async(pids: Vec<i32>) -> task::Promise<Vec<TaggedProcess>> {
	task::blocking("ps.process_info", (), move |_| process_info(pids))
}

/// Regular files a process's stdout/stderr (fd 1/2) point at; a field is
/// undefined when that descriptor is not a regular file (pipe, terminal,
/// socket, deleted file) or unreadable.
#[napi]
pub fn process_output_files(pid: i32) -> ProcessOutputFiles {
	ProcessOutputFiles { stdout: scan::output_file(pid, 1), stderr: scan::output_file(pid, 2) }
}

/// SIGKILL every process of the family of `pids`; returns the number
/// signalled.
///
/// One process-table snapshot, the ppid walk plus every group/session a
/// member leads, then SIGCONT the stopped ones. Windows kills each pid's tree.
/// Prefer [`kill_process_family_async`] unless the caller cannot wait: the
/// snapshot blocks the JS thread.
#[napi]
pub fn kill_process_family(pids: Vec<i32>) -> Result<u32> {
	scan::kill_family(&pids).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Same as [`kill_process_family`], but the snapshot and the signals run on the
/// native blocking pool, so they never stall the JavaScript event loop.
#[napi]
pub fn kill_process_family_async(pids: Vec<i32>) -> task::Promise<u32> {
	task::blocking("ps.kill_process_family", (), move |_| kill_process_family(pids))
}

/// Environment-tagged process scans and family kills over the shell's
/// process table.
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod scan {
	use std::io;

	use omp_builtins::proc_sys;
	use omp_shell::sys::proc::{self, ProcInfo, ProcState};

	use super::TaggedProcess;

	/// Reads only the processes whose environment this process may read
	/// (see [`linux::Readable`]): their environment first, the rest of the
	/// record only for a match. Reading every process's `stat` and trying
	/// every `environ` took most of a turn end on a host with thousands of
	/// kernel threads.
	#[cfg(target_os = "linux")]
	pub fn with_env_prefix(name: &str, prefix: &str) -> io::Result<Vec<TaggedProcess>> {
		let epoch_ms = epoch_ms()?;
		let me = std::process::id() as i32;
		let readable = linux::Readable::now();
		let mut out = Vec::new();
		for entry in std::fs::read_dir("/proc")? {
			let Ok(entry) = entry else { continue };
			let Some(pid) = entry
				.file_name()
				.to_str()
				.and_then(|n| n.parse::<i32>().ok())
			else {
				continue;
			};
			if pid == me || !readable.may_read(pid) || env_match(pid, name, prefix).is_none() {
				continue;
			}
			// The environment is read again after the record, and only that
			// read decides: a pid that an untagged process took between the
			// first read and the record is dropped, not reported under our tag
			// (the host kills a leftover by pid).
			let Some(p) = proc::info(pid).filter(|p| p.state != ProcState::Zombie) else {
				continue;
			};
			if let Some(value) = env_match(pid, name, prefix) {
				out.push(tagged(&p, &epoch_ms, Some(value)));
			}
		}
		Ok(out)
	}

	#[cfg(target_os = "macos")]
	pub fn with_env_prefix(name: &str, prefix: &str) -> io::Result<Vec<TaggedProcess>> {
		let me = std::process::id() as i32;
		live(|p| {
			if p.pid == me {
				None
			} else {
				env_match(p.pid, name, prefix).map(Some)
			}
		})
	}

	/// Reads only the asked pids, in pid order without repeats, as the
	/// table listed them. A thread that leads no thread group has a readable
	/// `/proc/<tid>/stat` but is no entry of `/proc`, so it is left out as
	/// the table left it out. That check comes after the record, so a pid
	/// reused as a thread's id in between is left out too.
	#[cfg(target_os = "linux")]
	pub fn info(pids: &[i32]) -> io::Result<Vec<TaggedProcess>> {
		let epoch_ms = epoch_ms()?;
		// The table scan failed where `/proc` cannot be opened; so does this.
		drop(std::fs::read_dir("/proc")?);
		let mut pids = pids.to_vec();
		pids.sort_unstable();
		pids.dedup();
		Ok(pids
			.into_iter()
			.filter(|&pid| pid > 0)
			.filter_map(proc::info)
			.filter(|p| p.state != ProcState::Zombie && linux::leads_its_group(p.pid))
			.map(|p| tagged(&p, &epoch_ms, None))
			.collect())
	}

	#[cfg(target_os = "macos")]
	pub fn info(pids: &[i32]) -> io::Result<Vec<TaggedProcess>> {
		live(|p| pids.contains(&p.pid).then_some(None))
	}

	/// `name`'s value in `pid`'s environment, when it starts with `prefix`.
	fn env_match(pid: i32, name: &str, prefix: &str) -> Option<String> {
		#[cfg(test)]
		if super::tests::environ_read_refused(pid) {
			return None;
		}
		let value = String::from_utf8(proc_sys::env_value(pid, name.as_bytes())?).ok()?;
		value.starts_with(prefix).then_some(value)
	}

	fn epoch_ms() -> io::Result<impl Fn(u64) -> f64> {
		super::start_to_epoch_ms()
			.ok_or_else(|| io::Error::other("the kernel boot time is unavailable"))
	}

	/// The records of the live (not zombie) processes `select` picks, from
	/// one process-table scan; `select` also gives the record's `env_value`.
	#[cfg(target_os = "macos")]
	fn live(select: impl Fn(&ProcInfo) -> Option<Option<String>>) -> io::Result<Vec<TaggedProcess>> {
		let epoch_ms = epoch_ms()?;
		Ok(proc::list()?
			.into_iter()
			.filter(|p| p.state != ProcState::Zombie)
			.filter_map(|p| select(&p).map(|env_value| tagged(&p, &epoch_ms, env_value)))
			.collect())
	}

	fn tagged(
		p: &ProcInfo,
		epoch_ms: &impl Fn(u64) -> f64,
		env_value: Option<String>,
	) -> TaggedProcess {
		TaggedProcess {
			pid: p.pid,
			ppid: p.ppid,
			sid: p.sid,
			started_at: epoch_ms(p.start),
			command: command_line(p),
			ignores_hangup: proc_sys::ignores_hangup(p.pid).unwrap_or(false),
			stopped: p.state == ProcState::Stopped,
			env_value,
		}
	}

	/// Which processes' files an environment scan may skip on Linux.
	#[cfg(target_os = "linux")]
	pub(super) mod linux {
		use std::{ffi::CString, fs, io};

		/// How this process tells, without opening a file, whose environment
		/// it may read; decided once per scan by its effective user.
		pub enum Readable {
			/// Not root: the kernel's own permission check of
			/// `/proc/<pid>/environ` ([`environ_access`]). Another user's
			/// process fails it; one in a user namespace this user owns can
			/// pass it though `/proc/<pid>` shows another owner.
			Checked,
			/// Root: every process with a memory map; the kernel threads have
			/// none, so no environment.
			All,
		}

		impl Readable {
			pub fn now() -> Self {
				// SAFETY: plain call without arguments.
				if unsafe { libc::geteuid() } == 0 {
					Self::All
				} else {
					Self::Checked
				}
			}

			/// Whether `pid`'s environment may be readable: `false` only on
			/// the kernel's refusal, for root a kernel thread, for any other
			/// user `EACCES` from the permission check ([`refused`]).
			pub fn may_read(&self, pid: i32) -> bool {
				match self {
					Self::Checked => !refused(&environ_access(pid)),
					Self::All => !kernel_thread(pid),
				}
			}
		}

		/// `faccessat(2)` of `/proc/<pid>/environ` for reading, as this
		/// process's effective user (`AT_EACCESS`): the permission step of an
		/// open, without the open.
		fn environ_access(pid: i32) -> io::Result<()> {
			let path = CString::new(format!("/proc/{pid}/environ")).expect("a path without NUL");
			// SAFETY: `path` is a NUL-terminated string that outlives the call.
			let rc =
				unsafe { libc::faccessat(libc::AT_FDCWD, path.as_ptr(), libc::R_OK, libc::AT_EACCESS) };
			if rc == 0 {
				Ok(())
			} else {
				Err(io::Error::last_os_error())
			}
		}

		/// Whether an access check lets the scan skip a process: only on
		/// `EACCES`, the kernel's answer that this user may not read the file.
		/// Any other failure reads the environment as before. `AT_EACCESS`
		/// takes `faccessat2`, which a seccomp filter older than that call can
		/// refuse with `EPERM` (libc falls back only on `ENOSYS`): skipping on
		/// that, a scan there would find nothing and say nothing.
		pub fn refused(access: &io::Result<()>) -> bool {
			matches!(access, Err(error) if error.raw_os_error() == Some(libc::EACCES))
		}

		/// A process without a memory map: a kernel thread (or one that has
		/// given its map up on the way out), whose `exe` link is absent.
		fn kernel_thread(pid: i32) -> bool {
			fs::read_link(format!("/proc/{pid}/exe"))
				.is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
		}

		/// Whether `pid` leads a thread group, which makes it an entry of
		/// `/proc`.
		pub fn leads_its_group(pid: i32) -> bool {
			pid > 0
				&& fs::read_to_string(format!("/proc/{pid}/status")).is_ok_and(|status| {
					status
						.lines()
						.find_map(|line| line.strip_prefix("Tgid:"))
						.and_then(|tgid| tgid.trim().parse::<i32>().ok())
						== Some(pid)
				})
		}
	}

	/// argv joined by spaces; the command name when argv is unreadable.
	fn command_line(p: &ProcInfo) -> String {
		#[cfg(target_os = "linux")]
		let args = proc_sys::cmdline(p.pid).unwrap_or_default();
		#[cfg(target_os = "macos")]
		let args = proc_sys::args(p.pid);
		if args.is_empty() {
			p.name.to_string()
		} else {
			args.join(" ")
		}
	}

	pub fn output_file(pid: i32, fd: i32) -> Option<String> {
		proc_sys::output_file(pid, fd)?
			.into_os_string()
			.into_string()
			.ok()
	}

	pub fn kill_family(pids: &[i32]) -> io::Result<u32> {
		let table = proc::list()?;
		let roots: Vec<ProcInfo> = table
			.iter()
			.filter(|p| pids.contains(&p.pid))
			.cloned()
			.collect();
		let members = proc::family(&table, &roots);
		let sent = proc::signal_each(&members, libc::SIGKILL)?;
		Ok(u32::try_from(sent).unwrap_or(u32::MAX))
	}
}

/// No readable process environment: scans find nothing, family kills take
/// each pid's tree.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod scan {
	use std::io;

	use super::{TaggedProcess, core_process};

	#[allow(clippy::unnecessary_wraps, reason = "matches the Unix scan, which can fail")]
	pub const fn with_env_prefix(_name: &str, _prefix: &str) -> io::Result<Vec<TaggedProcess>> {
		Ok(Vec::new())
	}

	#[allow(clippy::unnecessary_wraps, reason = "matches the Unix scan, which can fail")]
	pub const fn info(_pids: &[i32]) -> io::Result<Vec<TaggedProcess>> {
		Ok(Vec::new())
	}

	#[allow(
		clippy::missing_const_for_fn,
		reason = "the Unix version reads /proc; const here would make the #[napi] caller const off \
		          Unix only"
	)]
	pub fn output_file(_pid: i32, _fd: i32) -> Option<String> {
		None
	}

	#[allow(clippy::unnecessary_wraps, reason = "matches the Unix kill, which can fail")]
	pub fn kill_family(pids: &[i32]) -> io::Result<u32> {
		Ok(pids
			.iter()
			.filter_map(|&pid| core_process::Process::from_pid(pid))
			.map(|process| process.kill_tree(None))
			.sum())
	}
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
	use std::{
		cell::RefCell,
		os::unix::process::CommandExt,
		process::{Child, Command, Stdio},
		sync::atomic::{AtomicU32, Ordering},
		time::{Duration, Instant},
	};

	use omp_shell::sys::proc::{self, ProcState};

	use super::{
		TaggedProcess, kill_process_family, list_processes_with_env_prefix, process_info,
		process_output_files,
	};

	thread_local! {
		/// The pid of each environment read of this thread's scans, in order.
		static ENVIRON_READS: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
		/// Environment reads that fail on this thread, by pid and the read's
		/// number (1-based): the pid reused by an untagged process meanwhile.
		static REFUSED_ENVIRON: RefCell<Vec<(i32, usize)>> = const { RefCell::new(Vec::new()) };
	}

	/// Notes a scan's read of `pid`'s environment; whether it is refused.
	pub(super) fn environ_read_refused(pid: i32) -> bool {
		ENVIRON_READS.with_borrow_mut(|reads| {
			reads.push(pid);
			REFUSED_ENVIRON.with_borrow(|refused| {
				refused.iter().any(|&(at, nth)| {
					at == pid && reads.iter().filter(|&&read| read == pid).count() == nth
				})
			})
		})
	}

	const TAG: &str = "OMP_PS_TEST_TAG";
	/// Set in [`sleeper`]'s environment when a test spawns it.
	const SLEEPER: &str = "OMP_PS_TEST_SLEEPER";
	/// [`sleeper`]'s libtest name.
	const SLEEPER_TEST: &str = "ps::tests::sleeper";

	/// The child process of these tests: this test binary re-run for this
	/// test alone. macOS withholds the environment of Apple platform binaries
	/// (`/bin/sleep`, `/bin/sh`) from `KERN_PROCARGS2`; the test binary is not
	/// one, so its tag is readable on both platforms.
	#[test]
	#[ignore = "a child process of the tests above; idles only when they spawn it"]
	fn sleeper() {
		if std::env::var_os(SLEEPER).is_some() {
			std::thread::sleep(Duration::from_secs(60));
		}
	}

	fn test_binary() -> String {
		std::env::current_exe()
			.expect("test binary path")
			.into_os_string()
			.into_string()
			.expect("UTF-8 test binary path")
	}

	/// The command line of a [`sleeper`] spawned for `role`: an extra libtest
	/// filter that matches no test and tells the sleepers apart.
	fn sleeper_command_line(role: &str) -> String {
		format!("{} {SLEEPER_TEST} {role} --exact --ignored", test_binary())
	}

	/// A tag value no other test (or test run) shares, nor starts with: all
	/// of one run's values have the same length.
	fn unique_value() -> String {
		static NEXT: AtomicU32 = AtomicU32::new(0);
		format!("{}-{:06}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
	}

	/// Processes spawned with one tag; on drop SIGKILLs every process still
	/// carrying it and reaps the direct children.
	struct Tagged {
		value:    String,
		children: Vec<Child>,
	}

	impl Tagged {
		fn new() -> Self {
			Self { value: unique_value(), children: Vec::new() }
		}

		/// Spawns `command` tagged, with SIGHUP at `hangup` whatever the test
		/// runner inherited; returns its pid.
		fn spawn(&mut self, mut command: Command, hangup: libc::sighandler_t, stdout: Stdio) -> i32 {
			command
				.env(TAG, &self.value)
				.env(SLEEPER, "1")
				.stdin(Stdio::null())
				.stdout(stdout)
				.stderr(Stdio::null());
			// SAFETY: signal(2) is async-signal-safe.
			unsafe {
				command.pre_exec(move || {
					libc::signal(libc::SIGHUP, hangup);
					Ok(())
				});
			}
			let child = command.spawn().expect("spawn tagged child");
			let pid = child.id() as i32;
			self.children.push(child);
			pid
		}

		fn sleeper(&mut self, role: &str, hangup: libc::sighandler_t, stdout: Stdio) -> i32 {
			let mut command = Command::new(test_binary());
			command.args([SLEEPER_TEST, role, "--exact", "--ignored"]);
			self.spawn(command, hangup, stdout)
		}

		/// `/bin/sh -c script` with `$BIN` the test binary and `$TEST` the
		/// sleeper's name.
		fn shell(&mut self, script: &str) -> i32 {
			let mut command = Command::new("/bin/sh");
			command
				.args(["-c", script])
				.env("BIN", test_binary())
				.env("TEST", SLEEPER_TEST);
			self.spawn(command, libc::SIG_DFL, Stdio::null())
		}

		fn list(&self) -> Vec<TaggedProcess> {
			list_processes_with_env_prefix(TAG.to_owned(), self.value.clone())
				.expect("scan")
				.into_iter()
				.filter(|p| p.env_value.as_deref() == Some(self.value.as_str()))
				.collect()
		}

		/// The tagged processes once the sleepers of every one of `roles` run.
		fn wait_for(&self, roles: &[&str]) -> Vec<TaggedProcess> {
			let deadline = Instant::now() + Duration::from_secs(10);
			loop {
				let found = self.list();
				if roles.iter().all(|role| by_role(&found, role).is_some()) {
					return found;
				}
				assert!(
					Instant::now() < deadline,
					"sleepers {roles:?} never all ran: {:?}",
					found.iter().map(|p| &p.command).collect::<Vec<_>>()
				);
				std::thread::sleep(Duration::from_millis(20));
			}
		}
	}

	impl Drop for Tagged {
		fn drop(&mut self) {
			let scan =
				list_processes_with_env_prefix(TAG.to_owned(), self.value.clone()).unwrap_or_default();
			for p in scan
				.iter()
				.filter(|p| p.env_value.as_deref() == Some(self.value.as_str()))
			{
				// SAFETY: plain syscall; the pids carry this test's tag.
				unsafe { libc::kill(p.pid, libc::SIGKILL) };
			}
			for child in &mut self.children {
				let _ = child.kill();
				let _ = child.wait();
			}
		}
	}

	/// The sleeper spawned for `role` (a shell whose script names the role
	/// does not count).
	fn by_role<'a>(found: &'a [TaggedProcess], role: &str) -> Option<&'a TaggedProcess> {
		let command = sleeper_command_line(role);
		found.iter().find(|p| p.command == command)
	}

	fn gone_now(pid: i32) -> bool {
		proc::info(pid).is_none_or(|p| p.state == ProcState::Zombie)
	}

	fn gone(pid: i32) -> bool {
		let deadline = Instant::now() + Duration::from_secs(10);
		while !gone_now(pid) {
			if Instant::now() >= deadline {
				return false;
			}
			std::thread::sleep(Duration::from_millis(20));
		}
		true
	}

	fn now_ms() -> f64 {
		std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.unwrap()
			.as_millis() as f64
	}

	#[test]
	fn env_scan_reports_tagged_processes_with_kind_and_command() {
		let mut tagged = Tagged::new();
		let ignoring = tagged.sleeper("ignoring", libc::SIG_IGN, Stdio::null());
		let default = tagged.sleeper("default", libc::SIG_DFL, Stdio::null());
		let found = tagged.wait_for(&["ignoring", "default"]);
		assert_eq!(found.len(), 2, "only the tagged pair");
		let me = std::process::id() as i32;
		let nohup = by_role(&found, "ignoring").unwrap();
		let plain = by_role(&found, "default").unwrap();
		assert_eq!((nohup.pid, plain.pid), (ignoring, default));
		assert_eq!((nohup.ppid, plain.ppid), (me, me));
		assert!(nohup.ignores_hangup && !plain.ignores_hangup);
		assert!(!nohup.stopped && !plain.stopped);
		let now = now_ms();
		assert!(
			(now - 60_000.0..=now + 60_000.0).contains(&plain.started_at),
			"start time {} is about now ({now})",
			plain.started_at
		);
		assert!(
			found
				.iter()
				.all(|p| p.env_value.as_deref() == Some(tagged.value.as_str()))
		);
		assert!(
			list_processes_with_env_prefix(TAG.to_owned(), "absent".to_owned())
				.unwrap()
				.is_empty()
		);
	}

	#[test]
	fn process_info_reports_live_pids_only() {
		let mut tagged = Tagged::new();
		let live = tagged.sleeper("live", libc::SIG_IGN, Stdio::null());
		let zombie = tagged.zombie();
		let found = process_info(vec![live, zombie, i32::MAX]).unwrap();
		assert_eq!(found.len(), 1, "only the live pid");
		let p = &found[0];
		assert_eq!((p.pid, p.ppid), (live, std::process::id() as i32));
		assert_eq!(p.command, sleeper_command_line("live"));
		assert!(p.ignores_hangup && !p.stopped);
		let now = now_ms();
		assert!((now - 60_000.0..=now + 60_000.0).contains(&p.started_at));
		assert!(process_info(Vec::new()).unwrap().is_empty());
	}

	impl Tagged {
		/// An exited, unreaped child (a filter matching no test exits at
		/// once): a zombie until the guard reaps it.
		fn zombie(&mut self) -> i32 {
			let mut exits = Command::new(test_binary());
			exits.args(["no-such-test", "--exact"]);
			let zombie = self.spawn(exits, libc::SIG_DFL, Stdio::null());
			let deadline = Instant::now() + Duration::from_secs(10);
			while proc::info(zombie).is_some_and(|p| p.state != ProcState::Zombie) {
				assert!(Instant::now() < deadline, "the child never exited");
				std::thread::sleep(Duration::from_millis(20));
			}
			zombie
		}
	}

	/// The owner of `/proc/<pid>`, the effective user of a live process.
	#[cfg(target_os = "linux")]
	fn owner(pid: i32) -> Option<u32> {
		use std::os::unix::fs::MetadataExt;
		std::fs::metadata(format!("/proc/{pid}"))
			.ok()
			.map(|m| m.uid())
	}

	/// The owner of `/proc/<pid>/environ`, a file only its owner may read
	/// (mode 0400): the process's effective user, or for a process that is
	/// not dumpable the root of its user namespace.
	#[cfg(target_os = "linux")]
	fn environ_owner(pid: i32) -> Option<u32> {
		use std::os::unix::fs::MetadataExt;
		std::fs::metadata(format!("/proc/{pid}/environ"))
			.ok()
			.map(|m| m.uid())
	}

	/// The pids `/proc` lists.
	#[cfg(target_os = "linux")]
	fn table_pids() -> Vec<i32> {
		std::fs::read_dir("/proc")
			.expect("/proc")
			.filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
			.collect()
	}

	/// Whether `pid` is a kernel thread: `PF_KTHREAD` in the flags of its
	/// `stat`, a sign that does not change while it lives. `false` once it is
	/// gone.
	#[cfg(target_os = "linux")]
	fn kernel_thread_flag(pid: i32) -> bool {
		const PF_KTHREAD: u64 = 0x0020_0000;
		std::fs::read_to_string(format!("/proc/{pid}/stat"))
			.ok()
			.and_then(|stat| {
				stat[stat.rfind(')')? + 2..]
					.split(' ')
					.nth(6)?
					.parse::<u64>()
					.ok()
			})
			.is_some_and(|flags| flags & PF_KTHREAD != 0)
	}

	/// This scan of the table, with the pid of each `stat` and `environ` read
	/// it made.
	#[cfg(target_os = "linux")]
	fn scan_reads(value: &str) -> (Vec<TaggedProcess>, Vec<i32>, Vec<i32>) {
		let ((found, environ), stat) = proc::record_stat_reads(|| {
			ENVIRON_READS.take();
			let found = super::scan::with_env_prefix(TAG, value).expect("scan");
			(found, ENVIRON_READS.take())
		});
		(found, stat, environ)
	}

	/// The scan opens no file of a process whose environment it cannot read,
	/// and reads a record only for a match. Before, it read the `stat` of
	/// every process on the host and tried every `environ`.
	#[cfg(target_os = "linux")]
	#[test]
	fn env_scan_reads_only_what_can_match() {
		let mut tagged = Tagged::new();
		let plain = tagged.sleeper("plain", libc::SIG_DFL, Stdio::null());
		tagged.shell(r#"setsid "$BIN" "$TEST" detached --exact --ignored & wait"#);
		let zombie = tagged.zombie();
		let detached = by_role(&tagged.wait_for(&["plain", "detached"]), "detached")
			.unwrap()
			.pid;
		// SAFETY: plain call without arguments.
		let euid = unsafe { libc::geteuid() };
		// The pids the scan must skip, by a sign that holds after a process
		// exits mid-scan (an exited process loses its `exe` link): for root the
		// kernel threads, for another reader the processes whose environment
		// another user owns. Bazel's linux-sandbox shows neither (one uid, a
		// pid namespace of its own); there the `stat` check below holds the
		// test alone.
		let skipped = |pid: i32| {
			if euid == 0 {
				kernel_thread_flag(pid)
			} else {
				environ_owner(pid).is_some_and(|uid| uid != euid)
			}
		};
		// A pid counts only when the sign held before and after the scan, for
		// the same process (its start time): a process of this user can turn
		// non-dumpable meanwhile, which gives its environment to root, and one
		// started during the scan has no sign before it.
		let signed = |pid: i32| proc::info(pid).map(|p| p.start).filter(|_| skipped(pid));
		let before: std::collections::HashMap<i32, u64> = table_pids()
			.into_iter()
			.filter_map(|pid| Some((pid, signed(pid)?)))
			.collect();

		let (found, stat, environ) = scan_reads(&tagged.value);
		let mut pids: Vec<i32> = found.iter().map(|p| p.pid).collect();
		assert!(pids.contains(&plain) && pids.contains(&detached), "{pids:?}");
		assert!(!pids.contains(&zombie), "a zombie was reported");
		let leader = found.iter().find(|p| p.pid == detached).unwrap();
		assert_eq!(leader.sid, leader.pid, "the setsid child leads its own session");
		// Each match is read twice: once to find it, once after its record.
		assert!(environ.contains(&plain), "the planted pid's environment was not read");
		let foreign: Vec<i32> = environ
			.iter()
			.copied()
			.filter(|&pid| {
				before
					.get(&pid)
					.is_some_and(|&start| signed(pid) == Some(start))
			})
			.collect();
		assert!(
			foreign.is_empty(),
			"read the environment of {} skippable pids: {foreign:?}",
			foreign.len()
		);
		let mut stat = stat;
		stat.sort_unstable();
		stat.dedup();
		pids.sort_unstable();
		assert_eq!(
			stat,
			pids,
			"stat read beyond the matches ({} skippable pids listed)",
			before.len()
		);
	}

	/// A pid whose environment matched, then no longer does once its record
	/// is read (the pid reused by an untagged process), is not reported:
	/// the environment is read again after the record.
	#[cfg(target_os = "linux")]
	#[test]
	fn env_scan_reports_no_pid_whose_tag_is_gone_after_its_record() {
		let mut tagged = Tagged::new();
		let reused = tagged.sleeper("reused", libc::SIG_DFL, Stdio::null());
		let kept = tagged.sleeper("kept", libc::SIG_DFL, Stdio::null());
		tagged.wait_for(&["reused", "kept"]);
		REFUSED_ENVIRON.set(vec![(reused, 2)]);
		let (found, stat, environ) = scan_reads(&tagged.value);
		REFUSED_ENVIRON.take();
		let pids: Vec<i32> = found.iter().map(|p| p.pid).collect();
		assert!(pids.contains(&kept), "{pids:?}");
		assert!(!pids.contains(&reused), "reported a pid whose tag was gone at the last read");
		assert!(stat.contains(&reused), "the second environment read came before the record");
		assert_eq!(environ.iter().filter(|&&pid| pid == reused).count(), 2);
	}

	/// `process_info` reads only the asked pids, whoever runs them: the
	/// ancestor walk and the owner lookup need other users' processes. A
	/// thread that leads no thread group is no entry of `/proc` and is left
	/// out, as the table scan left it out.
	#[cfg(target_os = "linux")]
	#[test]
	fn process_info_reads_only_the_asked_pids_of_any_user() {
		let mut tagged = Tagged::new();
		let live = tagged.sleeper("live", libc::SIG_IGN, Stdio::null());
		let zombie = tagged.zombie();
		// SAFETY: plain call without arguments.
		let euid = unsafe { libc::geteuid() };
		// Another user's process: the oldest, so it outlives the call. Bazel's
		// linux-sandbox shows none (one uid, a pid namespace of its own).
		let foreign = table_pids()
			.into_iter()
			.filter(|&pid| owner(pid).is_some_and(|uid| uid != euid))
			.filter(|&pid| super::scan::linux::leads_its_group(pid))
			.filter_map(proc::info)
			.filter(|p| p.state != ProcState::Zombie)
			.min_by_key(|p| p.start)
			.map(|p| p.pid);
		let (tid_tx, tid_rx) = std::sync::mpsc::channel();
		let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
		let thread = std::thread::spawn(move || {
			// SAFETY: plain syscall without arguments.
			tid_tx
				.send(unsafe { libc::syscall(libc::SYS_gettid) } as i32)
				.unwrap();
			let _ = stop_rx.recv();
		});
		let tid = tid_rx.recv().unwrap();
		assert!(proc::info(tid).is_some(), "the thread's stat is readable");

		let mut asked = vec![zombie, live, tid, i32::MAX, live, 0, -1];
		asked.extend(foreign);
		let (found, stat) = proc::record_stat_reads(|| process_info(asked.clone()).unwrap());
		drop(stop_tx);
		thread.join().unwrap();
		let mut expected: Vec<i32> = std::iter::once(live).chain(foreign).collect();
		expected.sort_unstable();
		assert_eq!(found.iter().map(|p| p.pid).collect::<Vec<_>>(), expected, "in pid order");
		// Each asked pid once (the thread and the unknown pid too: they drop
		// out after their record), and nothing else of the table.
		let mut read = stat;
		read.sort_unstable();
		let mut allowed: Vec<i32> = [zombie, live, tid, i32::MAX]
			.into_iter()
			.chain(foreign)
			.collect();
		allowed.sort_unstable();
		assert_eq!(read, allowed, "stat read beyond the asked pids, or one of them twice");
	}

	/// A non-root scan skips a process only when the kernel's permission
	/// check refuses its environment with `EACCES`. `EPERM` (a seccomp filter
	/// that does not know `faccessat2`), `ENOSYS`, any other failure and a
	/// pass all go on to read it, so such a filter makes the scan slower,
	/// never blind.
	#[cfg(target_os = "linux")]
	#[test]
	fn only_eacces_lets_the_scan_skip_a_process() {
		use super::scan::linux::refused;
		let failed = |errno: i32| Err(std::io::Error::from_raw_os_error(errno));
		assert!(refused(&failed(libc::EACCES)));
		for errno in [libc::EPERM, libc::ENOSYS, libc::EINVAL, libc::ENOENT] {
			assert!(!refused(&failed(errno)), "errno {errno} skipped a process");
		}
		assert!(!refused(&Ok(())));
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn family_kill_does_not_signal_a_root_the_scan_cannot_read() {
		let mut tagged = Tagged::new();
		let root = tagged.sleeper("unreadable", libc::SIG_DFL, Stdio::null());
		tagged.wait_for(&["unreadable"]);
		let failure = proc::fail_reads(vec![(Some(root), libc::ENOENT)]);
		let killed = kill_process_family(vec![root]);
		drop(failure);
		assert_eq!(killed.unwrap(), 0, "an unreadable root was signalled");
		assert!(!gone_now(root), "an unreadable root was killed by bare pid");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn family_kill_reports_signal_failure_before_scan_failure_and_attempts_other_members() {
		let mut tagged = Tagged::new();
		let refused = tagged.sleeper("refused", libc::SIG_DFL, Stdio::null());
		let readable = tagged.sleeper("readable", libc::SIG_DFL, Stdio::null());
		let unrelated = tagged.sleeper("unrelated", libc::SIG_DFL, Stdio::null());
		tagged.wait_for(&["refused", "readable", "unrelated"]);
		let reads = proc::fail_reads(vec![(Some(unrelated), libc::EIO)]);
		let signals = proc::fail_signals(vec![(refused, libc::EACCES)]);
		let error = kill_process_family(vec![refused, readable]).unwrap_err();
		drop(signals);
		drop(reads);
		let message = error.to_string();
		assert!(message.contains("Permission denied"), "{message}");
		assert!(!message.contains("but one the walk could not read"), "{message}");
		assert!(!gone_now(refused), "a refused signal must leave its target alive");
		assert!(gone(readable), "one failure spared another readable member");
		assert!(!gone_now(unrelated), "an unrelated process was killed");
	}

	#[test]
	fn family_kill_includes_hangup_ignoring_members_and_their_descendants() {
		let mut tagged = Tagged::new();
		let root = tagged.shell(
			r#""$BIN" "$TEST" plain --exact --ignored &
(trap '' HUP; (trap - HUP; exec "$BIN" "$TEST" child --exact --ignored) & exec "$BIN" "$TEST" parent --exact --ignored) &
wait"#,
		);
		let found = tagged.wait_for(&["child", "parent", "plain"]);
		let (child, parent, plain) = (
			by_role(&found, "child").unwrap(),
			by_role(&found, "parent").unwrap(),
			by_role(&found, "plain").unwrap(),
		);
		assert!(parent.ignores_hangup && !child.ignores_hangup && !plain.ignores_hangup);
		assert_eq!(child.ppid, parent.pid);
		assert_eq!((parent.ppid, plain.ppid), (root, root));
		assert_eq!(kill_process_family(vec![root]).unwrap(), 4);
		assert!(gone(plain.pid) && gone(parent.pid) && gone(child.pid));
	}

	#[test]
	fn output_files_name_a_regular_stdout_only() {
		let dir = tempfile::tempdir().expect("temp dir");
		let log = dir.path().join("nohup.out");
		let file = std::fs::File::create(&log).expect("create log");
		let mut tagged = Tagged::new();
		let pid = tagged.sleeper("output", libc::SIG_DFL, Stdio::from(file));
		let files = process_output_files(pid);
		assert_eq!(
			files
				.stdout
				.map(|path| std::fs::canonicalize(path).unwrap()),
			Some(std::fs::canonicalize(&log).unwrap())
		);
		assert_eq!(files.stderr, None, "/dev/null is no regular file");
	}

	/// The clock fallback used where `/proc/stat` is denied (#20984) names the
	/// same boot second.
	#[cfg(target_os = "linux")]
	#[test]
	fn clock_boot_time_matches_proc_stat_btime() {
		let btime = super::boot_secs_from_proc_stat().expect("btime readable on the test host");
		let clock = super::boot_secs_from_clock().expect("clock fallback");
		assert!((clock - btime).abs() < 2.0, "clock boot time {clock} vs btime {btime}");
	}
}
