//! Cross-platform process tree management.

use std::{
	collections::{HashMap, HashSet},
	fmt,
	ops::ControlFlow,
	time::Duration,
};

use anyhow::Result;
/// Current state of a process reference.
///
/// Defined in `omp-builtins` alongside the process-table snapshots its process
/// builtins read, and re-exported here so this module — and `omp-natives`
/// through it — keeps one status type for both concerns.
pub use omp_builtins::ProcessStatus;

use crate::cancel::CancelToken;

/// Something a walk of a process's children could not read
/// ([`Process::visit_children`]).
///
/// Out of descriptors, say, so a child may be missing from what the walk
/// passed on. Named by the child's pid where the walk knew it, else as a
/// list of children it could not read. Only Linux walks open a descriptor
/// per child; elsewhere a walk reports none.
#[derive(Debug)]
pub struct Unread {
	/// The process the walk could not pin or check; `None` when it could
	/// not read a list of children, which may name any number of them.
	pub pid:   Option<i32>,
	/// The read that failed: `pidfd_open`, `/proc/<pid>/stat`, `/proc`, …
	pub read:  String,
	/// Why it failed.
	pub error: std::io::Error,
}

impl Unread {
	#[cfg(target_os = "linux")]
	fn of(pid: i32, read: impl Into<String>, error: std::io::Error) -> Self {
		Self { pid: Some(pid), read: read.into(), error }
	}

	#[cfg(target_os = "linux")]
	fn list(read: impl Into<String>, error: std::io::Error) -> Self {
		Self { pid: None, read: read.into(), error }
	}
}

impl fmt::Display for Unread {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self.pid {
			Some(pid) => write!(f, "process {pid} ({}: {})", self.read, self.error),
			None => write!(f, "a list of children ({}: {})", self.read, self.error),
		}
	}
}

/// Hides the `children` files of the thread ids `tids` from this thread
/// until the guard is dropped.
///
/// Each read of `/proc/<pid>/task/<tid>/children` fails with `ENOENT`, as
/// on a kernel built without `CONFIG_PROC_CHILDREN`: the walk then finds
/// those threads' children by their parent.
#[cfg(all(any(test, feature = "test-support"), target_os = "linux"))]
#[doc(hidden)]
pub fn hide_children_files(tids: Vec<i32>) -> impl Drop {
	struct Restore;
	impl Drop for Restore {
		fn drop(&mut self) {
			platform::FAIL_CHILDREN_READS.with_borrow_mut(Vec::clear);
		}
	}
	platform::FAIL_CHILDREN_READS.set(tids.into_iter().map(|tid| (tid, libc::ENOENT)).collect());
	Restore
}

#[cfg(target_os = "linux")]
mod platform {
	use std::{
		collections::HashSet,
		fs, io,
		ops::ControlFlow,
		os::fd::{AsFd, AsRawFd, OwnedFd},
		path::PathBuf,
		sync::Arc,
	};

	use omp_builtins::proc_sys as sys;

	use super::{ProcessStatus, Unread};

	/// Stable Linux process reference: a pidfd, or where the system provides
	/// none, the process's start time, rechecked before each use.
	#[derive(Clone)]
	pub struct Process {
		pid:        i32,
		/// `None` where `pidfd_open` is unavailable
		/// ([`sys::Pidfd::Unavailable`]): the process is then pinned by
		/// `start_time` alone, as `sys::proc::signal_pinned` does there.
		pidfd:      Option<Arc<OwnedFd>>,
		start_time: u64,
	}

	/// `pidfd_open(pid)`, sorted ([`crate::sys::proc::pidfd_open`]).
	fn pidfd_open(pid: i32) -> io::Result<sys::Pidfd> {
		#[cfg(test)]
		if NO_PIDFD.get() {
			return Ok(sys::Pidfd::Unavailable);
		}
		crate::sys::proc::pidfd_open(pid)
	}

	/// How a process stands toward a stop sent to it
	/// ([`Process::pace`]), each state ahead of the ones before it: a
	/// process stands as its furthest thread does.
	#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
	pub enum Pace {
		/// Every thread has stopped, or the process has ended.
		Stopped,
		/// Every thread that has not stopped sleeps in the kernel, or a
		/// tracer is attached: the stop takes only once that sleep ends (a
		/// vfork parent's wait for its child, a read of a disk), if ever.
		Blocked,
		/// A thread that has not stopped can run. It acts on a stop sent to
		/// it the next time it runs, before it returns to user space, so how
		/// long that takes is up to the scheduler, not the process.
		Runnable,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let pidfd = match pidfd_open(pid).ok()? {
				sys::Pidfd::Open(fd) => Some(Arc::new(fd)),
				sys::Pidfd::Gone => return None,
				sys::Pidfd::Unavailable => None,
			};
			let start_time = sys::start_time(pid)?;
			// A zombie is pinned, as `pidfd_open` pins one: it reads as exited
			// ([`Process::status`]) and takes no signal.
			Some(Self { pid, pidfd, start_time })
		}

		/// Pin process `pid` as [`Self::from_pid`] does: `Ok(None)` when no
		/// process has it.
		///
		/// # Errors
		///
		/// A read that says nothing about the process (out of descriptors
		/// for its pidfd or for its stat, say), named.
		pub fn try_from_pid(pid: i32) -> Result<Option<Self>, Unread> {
			Ok(Self::pin(pid)?.map(|(process, ..)| process))
		}

		/// [`Self::try_from_pid`], with the parent pid and the state read from
		/// the same stat as the start time.
		fn pin(pid: i32) -> Result<Option<(Self, i32, crate::sys::proc::ProcState)>, Unread> {
			if pid <= 0 {
				return Ok(None);
			}
			let pidfd = match pidfd_open(pid).map_err(|error| Unread::of(pid, "pidfd_open", error))? {
				sys::Pidfd::Open(fd) => Some(Arc::new(fd)),
				sys::Pidfd::Gone => return Ok(None),
				sys::Pidfd::Unavailable => None,
			};
			let Some(now) = crate::sys::proc::read(pid)
				.map_err(|error| Unread::of(pid, format!("/proc/{pid}/stat"), error))?
			else {
				return Ok(None);
			};
			// A zombie is pinned, as `pidfd_open` pins one: it reads as exited
			// ([`Process::status`]) and takes no signal.
			Ok(Some((Self { pid, pidfd, start_time: now.start }, now.ppid, now.state)))
		}

		/// Whether the process `pid` names is still this one, by its start
		/// time: `None` when that cannot be read for a reason that proves
		/// nothing (no descriptor left).
		fn same_start(&self) -> Option<bool> {
			match crate::sys::proc::read(self.pid) {
				Ok(Some(now)) => Some(
					now.start == self.start_time && now.state != crate::sys::proc::ProcState::Zombie,
				),
				Ok(None) => Some(false),
				Err(_) => None,
			}
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		/// The kernel's start mark of this process, read when it was pinned:
		/// its start time in clock ticks since boot (field 22 of
		/// `/proc/<pid>/stat`). With the boot it is counted from
		/// ([`start_mark`](super::Process::start_mark)), it names this
		/// process alone; no wall-clock step moves it.
		pub const fn start_ticks(&self) -> u64 {
			self.start_time
		}

		pub fn children(&self) -> Vec<Self> {
			if !self.live_identity() {
				return Vec::new();
			}

			// `/proc/{pid}/task/{tid}/children` is per-task: a child fork()ed from
			// a worker thread appears under that thread's `tid`, not the tgid.
			// Walk every task subdir and union the lists, then re-validate
			// parentage.
			let mut seen: HashSet<i32> = HashSet::new();
			let mut out = Vec::new();
			let mut children_file_available = false;
			// The thread list was gone while this process runs on, or a thread
			// left between the list and the read of its children, which the
			// kernel then gave to another thread, maybe one already read
			// ([`Self::gone_while_running`]): the children are found by their
			// parent instead.
			let mut by_parent = false;
			match list_threads(self.pid) {
				Ok(entries) => {
					for entry in entries {
						let entry = match entry {
							Ok(entry) => entry,
							Err(error) if self.gone_while_running(&error) => {
								by_parent = true;
								break;
							},
							Err(_) => continue,
						};
						let name = entry.file_name();
						let Some(tid_str) = name.to_str() else {
							continue;
						};
						if tid_str.parse::<i32>().is_err() {
							continue;
						}
						match read_children(self.pid, tid_str) {
							Ok(content) => {
								// The file is readable -> this kernel has
								// CONFIG_PROC_CHILDREN.
								children_file_available = true;
								for part in content.split_whitespace() {
									let Ok(child_pid) = part.parse::<i32>() else {
										continue;
									};
									self.push_validated_child(child_pid, &mut seen, &mut out);
								}
							},
							// Once the scan is due, no later thread needs the check.
							Err(error) if !by_parent && self.gone_while_running(&error) => {
								by_parent = true;
							},
							Err(_) => {},
						}
					}
				},
				Err(error) if self.gone_while_running(&error) => by_parent = true,
				Err(_) => return out,
			}

			// Some Kata / microVM guest kernels are built without
			// CONFIG_PROC_CHILDREN, so no `.../children` file exists and the
			// walk above finds nothing — which would silently turn descendant
			// signaling (cancellation cleanup) into a no-op inside such
			// containers. Fall back to scanning `/proc` and grouping
			// by parent pid, the same primitive the macOS path uses. Only taken
			// when no `children` file was readable, or a thread list or file
			// was gone, so kernels that support it keep the cheap per-task
			// fast path.
			if !children_file_available || by_parent {
				for child_pid in sys::pids() {
					self.push_validated_child(child_pid, &mut seen, &mut out);
				}
			}
			out
		}

		/// Whether `error`, a failure to list this process's threads or to
		/// read a thread's children, says only that the list or the thread is
		/// gone while this process runs on, pinned by its start time. gVisor
		/// answers `ENOENT` for the thread list from the moment the leader
		/// thread (the one whose id is the pid) exits, while the process runs
		/// on until its last thread exits (`fsimpl/proc/subtasks.go`); Linux,
		/// only once the process is reaped, when its pidfd reads as exited. A
		/// thread that exits between the list and the read of its `children`
		/// file leaves its children to another thread of this process.
		fn gone_while_running(&self, error: &io::Error) -> bool {
			matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) && self.live_identity()
		}

		/// Validate a candidate child pid — dedup, still running, and currently
		/// parented to `self` — then push it onto `out`. Shared by the
		/// `/proc/<pid>/task/<tid>/children` fast path and the `/proc`-scan
		/// fallback (kernels without `CONFIG_PROC_CHILDREN`, or a thread list
		/// or file gone from `/proc`).
		fn push_validated_child(&self, child_pid: i32, seen: &mut HashSet<i32>, out: &mut Vec<Self>) {
			if child_pid == self.pid || !seen.insert(child_pid) {
				return;
			}
			let Some(child) = Self::from_pid(child_pid) else {
				return;
			};
			if child.status() == ProcessStatus::Running && sys::parent_pid(child.pid) == Some(self.pid)
			{
				out.push(child);
			}
		}

		/// Pin each direct child of this process in turn and pass it to
		/// `visit`, until `visit` breaks: a child that runs, whose parent pid
		/// read with its start time is this process's, checked again after
		/// that read to be this process still (once reaped, its pid may name
		/// another process, whose child that would be). The walk keeps no
		/// child it has passed on, so a `visit` that keeps none holds one
		/// child's pidfd at a time. Returns what the walk could not read (out
		/// of descriptors, say), each named: a child it could not pin or
		/// check, or a list of children it could not read. Where that is not
		/// empty, a child may not have been passed; the walk never leaves one
		/// out without naming it. Unlike [`Self::children`], which cleanup
		/// uses, it scans `/proc` by parent whenever a children file or the
		/// thread list cannot be read.
		pub fn visit_children(&self, visit: &mut dyn FnMut(Self) -> ControlFlow<()>) -> Vec<Unread> {
			let mut unread = Vec::new();
			match self.identity() {
				Ok(true) => {},
				Ok(false) => return unread,
				Err(error) => {
					unread.push(error);
					return unread;
				},
			}
			for pid in self.child_pids(&mut unread) {
				let child = match Self::pin(pid) {
					Ok(Some((child, parent, state)))
						if parent == self.pid && state != crate::sys::proc::ProcState::Zombie =>
					{
						child
					},
					Ok(_) => continue,
					Err(error) => {
						unread.push(error);
						continue;
					},
				};
				match self.identity() {
					Ok(true) => {},
					// Gone: its other children are another process's now.
					Ok(false) => break,
					Err(error) => {
						unread.push(Unread { pid: Some(child.pid), ..error });
						continue;
					},
				}
				if visit(child).is_break() {
					break;
				}
			}
			unread
		}

		/// The pids the kernel lists as this process's children. Each list is
		/// read whole before the next read, so the walk holds one descriptor
		/// at a time; what it could not read goes to `unread`.
		///
		/// `/proc/{pid}/task/{tid}/children` is per-task: a child fork()ed from
		/// a worker thread appears under that thread's `tid`, not the tgid, so
		/// every task's list is read. Where the thread list or one of those
		/// files cannot be read, the children are found by their parent pid
		/// instead, from a scan of `/proc` (the primitive the macOS path
		/// uses):
		/// - some Kata / microVM guest kernels are built without
		///   `CONFIG_PROC_CHILDREN`, so no `.../children` file exists, and
		///   reading none would silently turn descendant signaling (cancellation
		///   cleanup) into a no-op inside such containers;
		/// - gVisor answers `ENOENT` for the thread list from the moment the
		///   leader thread (the one whose id is the pid) exits, while the process
		///   runs on until its last thread exits (`fsimpl/proc/subtasks.go`);
		/// - a thread that exits between the list and the read of its `children`
		///   file leaves its children to another thread of this process, maybe
		///   one already read;
		/// - out of descriptors.
		///
		/// Kernels that give every file keep the cheap per-task fast path.
		fn child_pids(&self, unread: &mut Vec<Unread>) -> Vec<i32> {
			let mut pids = Vec::new();
			let mut seen = HashSet::from([self.pid]);
			let mut file_read = false;
			let mut by_parent = false;
			match thread_ids(self.pid) {
				Ok(tids) => {
					for tid in tids {
						match read_children(self.pid, &tid) {
							Ok(content) => {
								file_read = true;
								for pid in content
									.split_whitespace()
									.filter_map(|part| part.parse().ok())
								{
									if seen.insert(pid) {
										pids.push(pid);
									}
								}
							},
							Err(_) => by_parent = true,
						}
					}
				},
				Err(_) => by_parent = true,
			}
			if file_read && !by_parent {
				return pids;
			}
			// Linux fails these reads for a process that has been reaped: it
			// has no children left to find.
			if matches!(self.identity(), Ok(false)) {
				return pids;
			}
			let all = match proc_pids() {
				Ok(all) => all,
				Err(error) => {
					unread.push(Unread::list("/proc", error));
					return pids;
				},
			};
			for pid in all {
				if seen.contains(&pid) {
					continue;
				}
				match crate::sys::proc::read(pid) {
					Ok(Some(now)) if now.ppid == self.pid => {
						seen.insert(pid);
						pids.push(pid);
					},
					Ok(_) => {},
					Err(error) => unread.push(Unread::of(pid, format!("/proc/{pid}/stat"), error)),
				}
			}
			pids
		}

		/// Whether the process `pid` names is still this one and runs, by
		/// its start time; `Err`, naming the read, when its stat cannot be
		/// read for a reason that proves nothing (out of descriptors), which
		/// leaves its children unknown.
		pub(super) fn identity(&self) -> Result<bool, Unread> {
			if self.status() != ProcessStatus::Running {
				return Ok(false);
			}
			match crate::sys::proc::read(self.pid) {
				Ok(now) => Ok(now.is_some_and(|now| {
					now.start == self.start_time && now.state != crate::sys::proc::ProcState::Zombie
				})),
				Err(error) => Err(Unread::list(format!("/proc/{}/stat", self.pid), error)),
			}
		}

		pub fn parent_pid(&self) -> Option<i32> {
			if self.status() == ProcessStatus::Running {
				sys::parent_pid(self.pid)
			} else {
				None
			}
		}

		pub fn args(&self) -> Vec<String> {
			if !self.live_identity() {
				return Vec::new();
			}

			let Some(args) = sys::cmdline(self.pid) else {
				return Vec::new();
			};
			// Re-validate after the read: PID reuse between identity check and
			// read would otherwise leak an impostor's command line to callers.
			if !self.live_identity() {
				return Vec::new();
			}
			args
		}

		pub fn executable_name(&self) -> Option<String> {
			if !self.live_identity() {
				return None;
			}
			let path = executable_path(self.pid)?;
			// The procfs lookup is by numeric PID, so check again after reading.
			self.live_identity().then_some(())?;
			Some(path.file_name()?.to_str()?.to_owned())
		}

		/// Send `signal` to this process: through its pidfd, which can never
		/// reach a recycled pid; without one, by its pid once its start time
		/// says it is still this process (the window between the check and
		/// the signal is `sys::proc::signal_pinned`'s on the same systems).
		pub fn kill(&self, signal: i32) -> bool {
			match &self.pidfd {
				Some(pidfd) => sys::pidfd_send_signal(pidfd.as_fd(), signal),
				None => {
					self.same_start() == Some(true)
						// SAFETY: plain syscall without pointer arguments.
						&& unsafe { libc::kill(self.pid, signal) } == 0
				},
			}
		}

		pub fn group_id(&self) -> Option<i32> {
			if self.status() != ProcessStatus::Running {
				return None;
			}

			// SAFETY: `self.pid` names the process currently referenced by
			// `self.pidfd` unless it exits concurrently. If it exits, `getpgid`
			// reports failure rather than dereferencing caller-owned memory.
			let pgid = unsafe { libc::getpgid(self.pid) };
			if pgid > 0 { Some(pgid) } else { None }
		}

		pub fn status(&self) -> ProcessStatus {
			let Some(pidfd) = &self.pidfd else {
				// A start time that cannot be read proves nothing: running, as
				// for a poll error below.
				return match self.same_start() {
					Some(false) => ProcessStatus::Exited,
					Some(true) | None => ProcessStatus::Running,
				};
			};
			loop {
				let mut pollfd =
					libc::pollfd { fd: pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
				// SAFETY: `pollfd` points to one initialized `pollfd` element, and
				// the pidfd remains open for the duration of the call. Timeout
				// zero makes this a non-blocking readiness probe.
				let ready = unsafe { libc::poll(&raw mut pollfd, 1, 0) };
				if ready < 0 {
					// Retry on EINTR; for any other transient poll error treat the
					// pidfd as still running. The pidfd is still owned and the
					// kernel has not reported the process gone — a spurious
					// `Exited` here makes every downstream signal/kill fall
					// through silently.
					if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
						continue;
					}
					return ProcessStatus::Running;
				}
				if ready == 0 {
					return ProcessStatus::Running;
				}
				if (pollfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL))
					!= 0
				{
					return ProcessStatus::Exited;
				}
				return ProcessStatus::Running;
			}
		}

		/// Resolves once the process exits: its pidfd becomes readable then;
		/// without a pidfd, its start time is rechecked every 20 ms.
		pub async fn exited(&self) -> std::io::Result<()> {
			let Some(pidfd) = &self.pidfd else {
				while self.status() == ProcessStatus::Running {
					tokio::time::sleep(std::time::Duration::from_millis(20)).await;
				}
				return Ok(());
			};
			// SAFETY: the owned clone keeps the descriptor stable until the
			// AsyncFd drops.
			let pidfd = unsafe {
				tokio::io::unix::AsyncFd::register_with_interest(
					pidfd.try_clone()?,
					tokio::io::Interest::READABLE,
				)
			}?;
			let _ready = pidfd.readable().await?;
			Ok(())
		}

		/// True once every thread of the process has stopped (`T`, or `t` under
		/// a tracer), or the process has ended. A thread stops only on its way
		/// back to user space, so a `fork` it was making when the stop signal
		/// came has returned by then, and its child is in [`Self::children`].
		/// A process that ended, or whose threads cannot be read, has nothing
		/// left to wait for.
		pub fn stopped(&self) -> bool {
			self.every_thread(&['T', 't', 'Z', 'X'])
		}

		/// How the process stands toward a stop sent to it, read from the
		/// state of each of its threads (`/proc/<pid>/task/*/stat`): stopped
		/// once every thread has stopped (`T`, `t`) or ended (`Z`, `X`);
		/// runnable while a thread that has not stopped can run (`R`), unless
		/// a tracer is attached; blocked otherwise (`S`, `D`). A process that
		/// ended, or whose threads cannot be read, has nothing left to wait
		/// for: it reads as stopped. A test can make one process read as
		/// runnable at every look, as one the scheduler never runs does.
		pub fn pace(&self) -> Pace {
			#[cfg(test)]
			if super::wave_hook::reads_runnable(self.pid) {
				return Pace::Runnable;
			}
			if !self.live_identity() {
				#[cfg(test)]
				super::wave_hook::count_unread(self.pid);
				return Pace::Stopped;
			}
			let Ok(tasks) = fs::read_dir(format!("/proc/{}/task", self.pid)) else {
				#[cfg(test)]
				super::wave_hook::count_unread(self.pid);
				return Pace::Stopped;
			};
			let mut pace = Pace::Stopped;
			for task in tasks.flatten() {
				// A thread that ended after the listing has no stat left to read.
				let Ok(stat) = read_lossy(task.path().join("stat")) else {
					continue;
				};
				// The state follows the command name, which may itself hold `)`.
				let thread = match stat
					.rfind(')')
					.and_then(|end| stat[end + 1..].trim_start().chars().next())
				{
					Some('T' | 't' | 'Z' | 'X') => Pace::Stopped,
					Some('R') => Pace::Runnable,
					_ => Pace::Blocked,
				};
				pace = pace.max(thread);
			}
			if pace == Pace::Runnable && self.traced() {
				return Pace::Blocked;
			}
			pace
		}

		/// Whether a tracer is attached (`TracerPid` in `/proc/<pid>/status`):
		/// it can take a stop signal away, and the process then runs on. The
		/// status is read as bytes, and its last `TracerPid:` line is the
		/// kernel's: a name that holds a newline can write one of its own
		/// before it (gVisor writes the name as it is).
		fn traced(&self) -> bool {
			read_lossy(format!("/proc/{}/status", self.pid)).is_ok_and(|status| {
				status
					.lines()
					.rev()
					.find_map(|line| line.strip_prefix("TracerPid:"))
					.is_some_and(|tracer| tracer.trim() != "0")
			})
		}

		/// The CPU time the process has used, all its threads together
		/// (`utime` and `stime`, fields 14 and 15 of `/proc/<pid>/stat`, in
		/// clock ticks); `None` when it cannot be read or the process has
		/// ended.
		pub fn cpu_time(&self) -> Option<std::time::Duration> {
			if !self.live_identity() {
				return None;
			}
			let stat = read_lossy(format!("/proc/{}/stat", self.pid)).ok()?;
			// The fields follow the command name, which may itself hold `)`.
			let mut fields = stat[stat.rfind(')')? + 1..].split_whitespace().skip(11);
			let ticks = fields.next()?.parse::<u64>().ok()? + fields.next()?.parse::<u64>().ok()?;
			// SAFETY: sysconf reads a process-global constant.
			let hz = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) })
				.ok()
				.filter(|&hz| hz > 0)?;
			Some(std::time::Duration::from_millis(ticks.saturating_mul(1000) / hz))
		}

		/// Whether the state of every thread (`/proc/<pid>/task/*/stat`) is one
		/// of `states`; true once the process has ended or its threads cannot
		/// be read.
		fn every_thread(&self, states: &[char]) -> bool {
			if !self.live_identity() {
				return true;
			}
			let Ok(tasks) = fs::read_dir(format!("/proc/{}/task", self.pid)) else {
				return true;
			};
			tasks.flatten().all(|task| {
				// A thread that ended after the listing has no stat left to read.
				let Ok(stat) = read_lossy(task.path().join("stat")) else {
					return true;
				};
				// The state follows the command name, which may itself hold `)`.
				let state = stat
					.rfind(')')
					.and_then(|end| stat[end + 1..].trim_start().chars().next());
				state.is_some_and(|state| states.contains(&state))
			})
		}

		/// Whether every thread of the running process blocks `signal`
		/// (`SigBlk` in `/proc/<pid>/task/*/status`). Sent to the process, a
		/// blocked signal stays pending: the process runs on once resumed until
		/// a thread unblocks it, and can fork meanwhile. `None` when the system
		/// shows no masks (gVisor writes no `SigBlk` line); SIGKILL is never
		/// blocked; an ended process blocks nothing.
		pub fn blocks(&self, signal: i32) -> Option<bool> {
			if signal == libc::SIGKILL {
				return Some(false);
			}
			let Some(bit) = u32::try_from(signal - 1)
				.ok()
				.and_then(|shift| 1u64.checked_shl(shift))
			else {
				return Some(false);
			};
			let Ok(tasks) = fs::read_dir(format!("/proc/{}/task", self.pid)) else {
				return Some(false);
			};
			let mut threads = 0_usize;
			for task in tasks.flatten() {
				// A thread that ended after the listing blocks nothing.
				let Ok(status) = read_lossy(task.path().join("status")) else {
					continue;
				};
				let mask = status
					.lines()
					.find_map(|line| line.strip_prefix("SigBlk:"))?;
				let mask = u64::from_str_radix(mask.trim(), 16).ok()?;
				if mask & bit == 0 {
					return Some(false);
				}
				threads += 1;
			}
			Some(threads > 0 && self.live_identity())
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			self.descendants_into(&mut out, &mut visited);
			out
		}

		fn descendants_into(&self, out: &mut Vec<Self>, visited: &mut HashSet<i32>) {
			for child in self.children() {
				if visited.insert(child.pid) {
					child.descendants_into(out, visited);
					out.push(child);
				}
			}
		}

		fn live_identity(&self) -> bool {
			self.status() == ProcessStatus::Running
				&& sys::start_time(self.pid) == Some(self.start_time)
		}
	}

	fn executable_path(pid: i32) -> Option<PathBuf> {
		fs::read_link(format!("/proc/{pid}/exe")).ok()
	}

	#[cfg(test)]
	thread_local! {
		/// Pin this thread's processes as where `pidfd_open` is unavailable.
		pub(crate) static NO_PIDFD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };

		/// Listing the threads of the paired pid on this thread fails with
		/// the paired `errno` while the process is still there, as gVisor
		/// answers `ENOENT` once the process's leader thread has exited,
		/// which Linux does only once the process is reaped.
		pub static FAIL_THREAD_LISTS: std::cell::RefCell<Vec<(i32, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };
	}

	#[cfg(any(test, feature = "test-support"))]
	thread_local! {
		/// Reading the children of the paired thread id on this thread fails
		/// with the paired `errno`, as when that thread exits between the
		/// thread list and the read, or on a kernel built without
		/// `CONFIG_PROC_CHILDREN` ([`super::hide_children_files`]).
		pub static FAIL_CHILDREN_READS: std::cell::RefCell<Vec<(i32, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };
	}

	/// `Err` with the `errno` a test hook pairs with `id` in `fails`.
	#[cfg(any(test, feature = "test-support"))]
	fn failed(
		fails: &'static std::thread::LocalKey<std::cell::RefCell<Vec<(i32, i32)>>>,
		id: i32,
	) -> io::Result<()> {
		fails.with_borrow(|fails| match fails.iter().find(|&&(at, _)| at == id) {
			Some(&(_, errno)) => Err(io::Error::from_raw_os_error(errno)),
			None => Ok(()),
		})
	}

	/// The entries of `/proc/<pid>/task`.
	fn list_threads(pid: i32) -> io::Result<fs::ReadDir> {
		#[cfg(test)]
		failed(&FAIL_THREAD_LISTS, pid)?;
		fs::read_dir(format!("/proc/{pid}/task"))
	}

	/// The thread ids of process `pid` ([`list_threads`]), read whole before
	/// any is used.
	fn thread_ids(pid: i32) -> io::Result<Vec<String>> {
		let mut tids = Vec::new();
		for entry in list_threads(pid)? {
			let name = entry?.file_name();
			if let Some(tid) = name.to_str().filter(|tid| tid.parse::<i32>().is_ok()) {
				tids.push(tid.to_owned());
			}
		}
		Ok(tids)
	}

	/// Every pid `/proc` lists, read whole before any is used.
	fn proc_pids() -> io::Result<Vec<i32>> {
		let mut pids = Vec::new();
		for entry in fs::read_dir("/proc")? {
			if let Some(pid) = entry?
				.file_name()
				.to_str()
				.and_then(|name| name.parse().ok())
			{
				pids.push(pid);
			}
		}
		Ok(pids)
	}

	/// `/proc/<pid>/task/<tid>/children`.
	fn read_children(pid: i32, tid: &str) -> io::Result<String> {
		#[cfg(any(test, feature = "test-support"))]
		failed(&FAIL_CHILDREN_READS, tid.parse().unwrap_or(0))?;
		fs::read_to_string(format!("/proc/{pid}/task/{tid}/children"))
	}

	/// Find processes whose `/proc/{pid}/exe` symlink resolves to exactly
	/// `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		sys::pids()
			.filter(|&pid| executable_path(pid).is_some_and(|resolved| resolved.as_os_str() == target))
			.filter_map(Process::from_pid)
			.collect()
	}

	/// Whether process group `pgid` holds a process that has not ended and
	/// that this process may signal, both read of the same process. A zombie
	/// does not count: it has ended, and waits only for its parent to collect
	/// its status. `None` when the answer may be wrong: `/proc` could not be
	/// listed, or a process's stat file could not be read for a reason other
	/// than the process having ended (out of descriptors, say).
	///
	/// Where [`getpgid_answers_are_the_kernels`] holds, each process's group is
	/// first asked of the kernel (`getpgid`, one system call). A process in
	/// another group, or in group 0 (a group with no id in this PID namespace,
	/// a kernel thread's for one), is passed over unread. One in `pgid`, or
	/// one whose group the call refused, has its stat file read. Any refusal
	/// counts as not giving the group, `ESRCH` too: a seccomp filter can
	/// answer `ESRCH` or `EPERM` for a live process whose stat file this
	/// process may still read and which it may still signal, and only the
	/// stat file tells whether the process is a live member.
	///
	/// Where it does not hold, the thread has a seccomp filter or a tracer,
	/// which can put any value in place of an answer: a filter can return 0
	/// (`SECCOMP_RET_ERRNO`), and one that passes the call to a supervisor
	/// (`SECCOMP_RET_USER_NOTIF`) another positive group. No answer is then
	/// taken as given: every process's stat file is read. The check is read
	/// before the first process and again after the last: when a filter, or
	/// a tracer that is still there, came during the scan, each process
	/// passed over has its stat file read after all. A tracer that attaches,
	/// changes an answer and leaves between the two reads shows in neither:
	/// the scan then passes over the member whose answer it changed, which a
	/// scan of every stat file finds unless the tracer changes that read too.
	///
	/// In a debug test build, with 20,900 to 22,600 processes (15,300 to
	/// 16,600 of them kernel threads) at a load of 690 to 730 on 288 CPUs, a
	/// scan that asked for the group took 0.06 s to 0.08 s, and one that read
	/// every stat file 4.5 s to 10.3 s.
	pub fn group_has_live_member(pgid: i32) -> Option<bool> {
		let entries = list_proc(pgid).ok()?;
		// Read on the thread that makes the `getpgid` calls.
		let answers_hold = getpgid_answers_are_the_kernels();
		#[cfg(test)]
		let answers_hold = answers_hold || super::proc_read_fault::trusts_first(pgid);
		let mut passed_over: Vec<i32> = Vec::new();
		let mut complete = true;
		for entry in entries {
			let Ok(entry) = entry else {
				complete = false;
				continue;
			};
			let Some(pid) = entry
				.file_name()
				.to_str()
				.and_then(|name| name.parse::<i32>().ok())
			else {
				continue;
			};
			if answers_hold {
				// SAFETY: getpgid takes a scalar and reads no caller memory.
				let group = unsafe { libc::getpgid(pid) };
				// A process the kernel puts in another group is not a member. A
				// refusal (`ESRCH` included) gives no group: the stat file then
				// says whether the process is a member.
				if group != pgid && group >= 0 {
					passed_over.push(pid);
					continue;
				}
			}
			match live_member(pid, pgid) {
				Some(true) => return Some(true),
				Some(false) => {},
				None => complete = false,
			}
		}
		// A filter or a tracer that came during the scan (a filter another
		// thread put on this one with `SECCOMP_FILTER_FLAG_TSYNC`, say) could
		// have put a value in place of an answer taken as given.
		if !passed_over.is_empty() && !getpgid_answers_are_the_kernels() {
			for pid in passed_over {
				match live_member(pid, pgid) {
					Some(true) => return Some(true),
					Some(false) => {},
					None => complete = false,
				}
			}
		}
		complete.then_some(false)
	}

	/// Whether `pid`'s stat file shows a process of group `pgid` that has not
	/// ended and that this process may signal. `None` when the file could not
	/// be read for a reason other than the process having ended.
	fn live_member(pid: i32, pgid: i32) -> Option<bool> {
		let stat = match read_stat(pid) {
			Ok(stat) => stat,
			Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => {
				return Some(false);
			},
			Err(_) => return None,
		};
		// The state and the group follow the command name, which may itself
		// hold `)`.
		let Some(end) = stat.rfind(')') else {
			return Some(false);
		};
		let mut fields = stat[end + 1..].split_whitespace();
		let state = fields.next();
		let group = fields.nth(1).and_then(|field| field.parse::<i32>().ok());
		if group != Some(pgid) || matches!(state, Some("Z" | "X")) {
			return Some(false);
		}
		// SAFETY: kill with signal 0 takes scalars and only checks that the
		// process exists and may be signalled.
		Some(unsafe { libc::kill(pid, 0) } == 0)
	}

	/// `/proc/<pid>/stat`. A test can make the read fail for one process.
	fn read_stat(pid: i32) -> std::io::Result<String> {
		#[cfg(test)]
		if super::proc_read_fault::stat_fails(pid) {
			return Err(std::io::Error::from_raw_os_error(libc::EMFILE));
		}
		read_lossy(format!("/proc/{pid}/stat"))
	}

	/// Whether the `getpgid` answers on this thread are the kernel's own: the
	/// thread has no seccomp filter and no tracer (`Seccomp: 0` and
	/// `TracerPid: 0` in `/proc/thread-self/status`). `false` when that file
	/// cannot be read or lacks either field.
	///
	/// A filter can make the call fail with any errno or return 0 in its
	/// place (`SECCOMP_RET_ERRNO`). A filter that passes the call to a
	/// supervisor (`SECCOMP_RET_USER_NOTIF`), and a tracer, can make it
	/// return any value. A tracer that came and left between two reads of
	/// this file shows in neither, and a tracer that has no pid in the pid
	/// namespace of this `/proc` (one in an ancestor namespace) shows as
	/// `TracerPid: 0`.
	pub(super) fn getpgid_answers_are_the_kernels() -> bool {
		read_lossy("/proc/thread-self/status").is_ok_and(|status| no_filter_and_no_tracer(&status))
	}

	/// Whether a status file's text says `Seccomp: 0` and `TracerPid: 0`.
	/// The last line of each field is the kernel's, as for `traced`: gVisor
	/// writes the thread's name, the first line, as it is, so a name that
	/// holds a newline can write a field line of its own before the real one
	/// (Linux escapes the newline).
	pub(super) fn no_filter_and_no_tracer(status: &str) -> bool {
		let field = |name: &str| {
			status
				.lines()
				.rev()
				.find_map(|line| line.strip_prefix(name)?.strip_prefix(':'))
				.map(str::trim)
		};
		field("Seccomp") == Some("0") && field("TracerPid") == Some("0")
	}

	/// `path` read whole, with bytes that are not UTF-8 replaced. A process's
	/// name (`comm`) may hold any bytes: the kernel cuts it at 15 bytes, inside
	/// a character too, and writes it into `stat` and `status` unescaped. A
	/// read that refused such a file would hide the fields after the name.
	fn read_lossy(path: impl AsRef<std::path::Path>) -> std::io::Result<String> {
		fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
	}

	/// The entries of `/proc`. A test can make the listing fail for one group,
	/// or each listing for one group slow.
	fn list_proc(pgid: i32) -> std::io::Result<fs::ReadDir> {
		#[cfg(test)]
		if super::proc_read_fault::fails(pgid) {
			return Err(std::io::Error::from_raw_os_error(libc::EMFILE));
		}
		#[cfg(test)]
		if let Some(delay) = super::proc_read_fault::slow(pgid) {
			std::thread::sleep(delay);
		}
		#[cfg(not(test))]
		let _ = pgid;
		fs::read_dir("/proc")
	}
}

#[cfg(target_os = "macos")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ptr,
	};

	use omp_builtins::proc_sys as sys;

	use super::ProcessStatus;

	/// macOS does not expose pidfds; identity is pinned via the kernel-reported
	/// process start time so a recycled PID does not silently impersonate the
	/// original target.
	#[derive(Clone)]
	pub struct Process {
		pid:          i32,
		start_tvsec:  u64,
		start_tvusec: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let info = sys::bsdinfo(pid)?;
			if i32::try_from(info.pbi_pid).ok()? != pid {
				return None;
			}
			Some(Self { pid, start_tvsec: info.pbi_start_tvsec, start_tvusec: info.pbi_start_tvusec })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		/// The kernel's start mark of this process, read when it was pinned:
		/// µs since the epoch (`pbi_start_tvsec`, `pbi_start_tvusec`), which the
		/// kernel recorded at the start and no later wall-clock step moves.
		pub const fn start_ticks(&self) -> u64 {
			self
				.start_tvsec
				.saturating_mul(1_000_000)
				.saturating_add(self.start_tvusec)
		}

		pub fn children(&self) -> Vec<Self> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			// `proc_listchildpids` (the obvious choice) is broken on recent macOS
			// kernels when queried for the *calling* process — it returns one byte
			// of padding regardless of how many children the process actually
			// has, so a process can never list its own descendants. Confirmed
			// on darwin 25.4 from C, Rust, and Bun callers via
			// `proc_listchildpids(getpid(), …)`, while `ps -P` and `pgrep -P`
			// still see the same children. Walk the whole pid table via
			// `proc_listallpids` and filter on `pbi_ppid` instead; this is the
			// same approach we already use for `find_by_path` and that the
			// Windows implementation uses via Toolhelp snapshots.
			let tree = build_process_tree();
			Self::children_from_tree(self.pid, &tree)
		}

		pub fn parent_pid(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			i32::try_from(info.pbi_ppid).ok().filter(|ppid| *ppid > 0)
		}

		pub fn args(&self) -> Vec<String> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			sys::args(self.pid)
		}

		pub fn executable_name(&self) -> Option<String> {
			self.live_bsdinfo()?;
			let mut path = [0u8; sys::PATH_CAPACITY];
			let path = sys::executable_path(self.pid, &mut path)?;
			// proc_pidpath takes a numeric PID, not a stable process reference.
			self.live_bsdinfo()?;
			let name = path.rsplit(|&byte| byte == b'/').next()?;
			Some(std::str::from_utf8(name).ok()?.to_owned())
		}

		pub fn kill(&self, signal: i32) -> bool {
			// Re-validate identity right before signaling. There is no atomic
			// "kill iff start_time matches" primitive on macOS, so a vanishingly
			// small window remains between this check and the syscall — but
			// matching against the recorded `(pid, start_tvsec, start_tvusec)`
			// triple eliminates the PID-reuse race in every practical case.
			if self.live_bsdinfo().is_none() {
				return false;
			}
			// SAFETY: `kill` takes integer identifiers by value and does not
			// access caller-owned memory.
			unsafe { libc::kill(self.pid, signal) == 0 }
		}

		pub fn group_id(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			i32::try_from(info.pbi_pgid).ok().filter(|pgid| *pgid > 0)
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			// One process-table snapshot per walk — building it inside the
			// recursion would re-scan every pid for every visited node,
			// producing an `O(N · D)` kernel call pattern. Mirrors the Windows
			// implementation.
			let tree = build_process_tree();
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			Self::collect_descendants_from_tree(self.pid, &tree, &mut visited, &mut out);
			out
		}

		fn children_from_tree(parent: i32, tree: &HashMap<i32, Vec<i32>>) -> Vec<Self> {
			let Some(child_pids) = tree.get(&parent) else {
				return Vec::new();
			};
			child_pids
				.iter()
				.copied()
				.filter_map(Self::from_pid)
				.collect()
		}

		fn collect_descendants_from_tree(
			parent: i32,
			tree: &HashMap<i32, Vec<i32>>,
			visited: &mut HashSet<i32>,
			out: &mut Vec<Self>,
		) {
			let Some(child_pids) = tree.get(&parent) else {
				return;
			};
			for &child_pid in child_pids {
				if !visited.insert(child_pid) {
					continue;
				}
				let Some(child) = Self::from_pid(child_pid) else {
					continue;
				};
				// Post-order: grandchildren first, so leaf processes get signalled
				// before their parents during tree termination.
				Self::collect_descendants_from_tree(child_pid, tree, visited, out);
				out.push(child);
			}
		}

		pub fn status(&self) -> ProcessStatus {
			if self.live_bsdinfo().is_some() {
				ProcessStatus::Running
			} else {
				ProcessStatus::Exited
			}
		}

		/// Resolves once the process exits, through a kqueue `NOTE_EXIT`
		/// filter.
		pub async fn exited(&self) -> std::io::Result<()> {
			use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

			// SAFETY: `kqueue` takes no arguments; a negative result is an error.
			let kq = unsafe { libc::kqueue() };
			if kq < 0 {
				return Err(std::io::Error::last_os_error());
			}
			// SAFETY: `kq` is a fresh descriptor nothing else owns.
			let kq = unsafe { OwnedFd::from_raw_fd(kq) };
			// Scoped so the raw record (its `udata` is a `*mut c_void`) is gone
			// before the await below; holding it would make this future `!Send`.
			let registered = {
				let change = libc::kevent {
					ident:  self.pid as libc::uintptr_t,
					filter: libc::EVFILT_PROC,
					flags:  libc::EV_ADD | libc::EV_ONESHOT,
					fflags: libc::NOTE_EXIT,
					data:   0,
					udata:  ptr::null_mut(),
				};
				// SAFETY: `change` is one initialized change record; with no event
				// buffer the call only registers it and the null timeout is unused.
				unsafe {
					libc::kevent(kq.as_raw_fd(), &raw const change, 1, ptr::null_mut(), 0, ptr::null())
				}
			};
			if registered < 0 {
				let err = std::io::Error::last_os_error();
				// No such process: it is already gone.
				return (err.raw_os_error() == Some(libc::ESRCH)).ok_or(err);
			}
			// The pid may have been reused before the filter was registered, in
			// which case it watches another process; confirm identity after.
			if self.status() != ProcessStatus::Running {
				return Ok(());
			}
			// SAFETY: the `OwnedFd` keeps the kqueue open and unchanged for the
			// `AsyncFd`'s lifetime.
			let kq = unsafe {
				tokio::io::unix::AsyncFd::register_with_interest(kq, tokio::io::Interest::READABLE)
			}?;
			let _ready = kq.readable().await?;
			Ok(())
		}

		/// Returns the current `proc_bsdinfo` only if it still describes the same
		/// process this reference was opened on — i.e. the start time has not
		/// changed.
		fn live_bsdinfo(&self) -> Option<libc::proc_bsdinfo> {
			let info = sys::bsdinfo(self.pid)?;
			if info.pbi_start_tvsec == self.start_tvsec && info.pbi_start_tvusec == self.start_tvusec {
				Some(info)
			} else {
				None
			}
		}
	}

	/// Build a `ppid -> [pids]` map from a one-shot scan of `proc_listallpids`.
	///
	/// Used as the foundation of `Process::children` and `Process::descendants`
	/// on macOS where `proc_listchildpids` returns no children for self-queries.
	pub(super) fn build_process_tree() -> HashMap<i32, Vec<i32>> {
		let pids = sys::pids();
		let mut tree: HashMap<i32, Vec<i32>> = HashMap::with_capacity(pids.len() / 2);
		for pid in pids {
			let Some(info) = sys::bsdinfo(pid) else {
				continue;
			};
			let Ok(ppid) = i32::try_from(info.pbi_ppid) else {
				continue;
			};
			if ppid <= 0 {
				continue;
			}
			tree.entry(ppid).or_default().push(pid);
		}
		tree
	}

	/// Find processes whose libproc-reported executable path equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let mut path = [0u8; sys::PATH_CAPACITY];
		sys::pids()
			.into_iter()
			.filter(|pid| *pid > 0 && sys::executable_path(*pid, &mut path) == Some(target.as_bytes()))
			.filter_map(Process::from_pid)
			.collect()
	}

	/// Whether process group `pgid` holds a process that has not ended and
	/// that this process may signal, both read of the same process. A zombie
	/// (`SZOMB`) does not count: it has ended, and waits only for its parent to
	/// collect its status. `None` when no process could be listed. libproc
	/// does not say why a process's record cannot be read, so a process whose
	/// record fails is read as not a member.
	pub fn group_has_live_member(pgid: i32) -> Option<bool> {
		const SZOMB: u32 = 5;
		let pids = sys::pids();
		if pids.is_empty() {
			return None;
		}
		Some(pids.into_iter().any(|pid| {
			let member = sys::bsdinfo(pid).is_some_and(|info| {
				i32::try_from(info.pbi_pgid).ok() == Some(pgid) && info.pbi_status != SZOMB
			});
			// SAFETY: kill with signal 0 takes scalars and only checks that the
			// process exists and may be signalled.
			member && unsafe { libc::kill(pid, 0) } == 0
		}))
	}
}
#[cfg(target_os = "windows")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ffi::OsStr,
		os::windows::{ffi::OsStrExt, io::OwnedHandle},
		sync::Arc,
	};

	use omp_builtins::proc_sys as sys;
	use smallvec::SmallVec;

	use super::ProcessStatus;

	const PROCESS_REFERENCE_ACCESS: u32 =
		sys::PROCESS_TERMINATE | sys::PROCESS_QUERY_LIMITED_INFORMATION | sys::SYNCHRONIZE;

	#[derive(Clone)]
	/// Stable Windows process reference backed by an owned process handle plus
	/// the kernel-reported creation time, which pins identity even if the PID is
	/// recycled while we hold the handle.
	pub struct Process {
		pid:           i32,
		handle:        Arc<OwnedHandle>,
		creation_time: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let handle =
				Arc::new(sys::open_process(u32::try_from(pid).ok()?, PROCESS_REFERENCE_ACCESS)?);
			let creation_time = sys::process_times(&handle)?.0;
			Some(Self { pid, handle, creation_time })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		/// The kernel's start mark of this process: its creation time
		/// (`FILETIME`, 100 ns ticks since 1601), which the kernel recorded at
		/// the start and no later wall-clock step moves.
		pub const fn start_ticks(&self) -> u64 {
			self.creation_time
		}

		pub fn parent_pid(&self) -> Option<i32> {
			sys::parent_pid(&self.handle)
		}

		/// Read through the pinned handle, so it is always this process's
		/// command line even after the pid is reused.
		pub fn args(&self) -> Vec<String> {
			sys::command_line(&self.handle)
				.map_or_default(|command_line| sys::split_command_line(&command_line))
		}

		pub fn executable_name(&self) -> Option<String> {
			if self.status() != ProcessStatus::Running {
				return None;
			}
			let mut path = [0u16; 260];
			let mut long_path;
			let image = if let Some(image) = sys::image_path(&self.handle, &mut path) {
				image
			} else {
				long_path = vec![0u16; 32_768];
				sys::image_path(&self.handle, &mut long_path)?
			};
			// The pinned handle cannot see a process that reused this PID.
			if self.status() != ProcessStatus::Running {
				return None;
			}
			let name = image
				.rsplit(|&unit| unit == u16::from(b'\\') || unit == u16::from(b'/'))
				.next()?;
			String::from_utf16(name).ok()
		}

		pub fn children(&self) -> Vec<Self> {
			let tree = build_process_tree();
			self.children_from_tree(&tree)
		}

		/// Walk the entire descendant tree using a single Toolhelp snapshot.
		///
		/// `children()` recursing per-node would re-snapshot the whole process
		/// table for every visited descendant, making tree termination
		/// `O(N · D)` snapshots. One snapshot per termination wave is enough.
		pub fn descendants(&self) -> Vec<Self> {
			let tree = build_process_tree();
			let Ok(root) = u32::try_from(self.pid) else {
				return Vec::new();
			};
			let mut visited: HashSet<u32> = HashSet::new();
			visited.insert(root);
			let mut out = Vec::new();
			self.collect_descendants_from_tree(&tree, &mut visited, &mut out);
			out
		}

		/// The running process `child_pid`, when it really is a child of
		/// `self`. Windows never rewrites the parent id recorded for a process
		/// whose parent exited, so such an orphan is listed as a child of
		/// whichever process reuses that pid. A real child cannot have been
		/// created before its parent; an orphan older than `self` can.
		fn child(&self, child_pid: u32) -> Option<Self> {
			let child = Self::from_pid(i32::try_from(child_pid).ok()?)?;
			(child.creation_time >= self.creation_time && child.status() == ProcessStatus::Running)
				.then_some(child)
		}

		pub(super) fn children_from_tree(
			&self,
			tree: &HashMap<u32, SmallVec<[u32; 4]>>,
		) -> Vec<Self> {
			let Ok(pid_u32) = u32::try_from(self.pid) else {
				return Vec::new();
			};
			tree
				.get(&pid_u32)
				.into_iter()
				.flatten()
				.filter_map(|&child_pid| self.child(child_pid))
				.collect()
		}

		fn collect_descendants_from_tree(
			&self,
			tree: &HashMap<u32, SmallVec<[u32; 4]>>,
			visited: &mut HashSet<u32>,
			out: &mut Vec<Self>,
		) {
			let Some(children) = u32::try_from(self.pid).ok().and_then(|pid| tree.get(&pid)) else {
				return;
			};
			for &child_pid in children {
				if !visited.insert(child_pid) {
					continue;
				}
				let Some(child) = self.child(child_pid) else {
					continue;
				};
				// Post-order: collect grandchildren first so leaves are signalled
				// before their parents during tree termination.
				child.collect_descendants_from_tree(tree, visited, out);
				out.push(child);
			}
		}

		/// The handle pins the original kernel process object even after the
		/// pid is recycled, so this cannot hit a different process.
		pub fn kill(&self, _signal: i32) -> bool {
			sys::terminate(&self.handle)
		}

		pub const fn group_id() -> Option<i32> {
			None
		}

		pub fn status(&self) -> ProcessStatus {
			if sys::has_exited(&self.handle) {
				ProcessStatus::Exited
			} else {
				ProcessStatus::Running
			}
		}

		/// Resolves once the process exits, through a thread-pool wait on the
		/// process handle, so no thread is parked per waiter.
		pub async fn exited(&self) -> std::io::Result<()> {
			sys::exited(Arc::clone(&self.handle)).await
		}
	}

	/// Build a map of `parent_pid` -> [`child_pids`] for all processes.
	fn build_process_tree() -> HashMap<u32, SmallVec<[u32; 4]>> {
		let mut tree: HashMap<u32, SmallVec<[u32; 4]>> = HashMap::new();
		for entry in sys::processes() {
			tree.entry(entry.ppid).or_default().push(entry.pid);
		}
		tree
	}

	/// Find processes whose `QueryFullProcessImageNameW` result equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let target: Vec<u16> = OsStr::new(target).encode_wide().collect();
		let mut path = vec![0u16; 32_768];
		sys::processes()
			.filter(|entry| {
				sys::open_process(entry.pid, sys::PROCESS_QUERY_LIMITED_INFORMATION)
					.is_some_and(|handle| sys::image_path(&handle, &mut path) == Some(&target[..]))
			})
			.filter_map(|entry| Process::from_pid(i32::try_from(entry.pid).ok()?))
			.collect()
	}
}

/// This boot's id (`/proc/sys/kernel/random/boot_id`), read once per
/// process: a read that fails (no descriptor left, a sandbox that hides
/// the file) is `None` and tried again at the next call; the first that
/// succeeds is kept, so no later failure can change a mark.
#[cfg(target_os = "linux")]
fn boot_id() -> Option<&'static str> {
	static BOOT_ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
	if let Some(id) = BOOT_ID.get() {
		return Some(id);
	}
	let read = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
	let id = read.trim();
	if id.is_empty() {
		return None;
	}
	Some(BOOT_ID.get_or_init(|| id.to_owned()))
}

/// Stable process reference.
#[derive(Clone)]
pub struct Process {
	inner: platform::Process,
}

impl Process {
	/// Open a stable process reference from a PID.
	pub fn from_pid(pid: i32) -> Option<Self> {
		platform::Process::from_pid(pid).map(Self::from_inner)
	}

	/// Open a stable process reference from a PID: `Ok(None)` when no process
	/// has it.
	///
	/// # Errors
	///
	/// A read that says nothing about the process (out of descriptors on
	/// Linux, say), named, where [`Self::from_pid`] reads `None` as for a
	/// process that has gone. Outside Linux it is [`Self::from_pid`] and
	/// never errs: a process it cannot open (access denied, say) reads as
	/// gone.
	pub fn try_from_pid(pid: i32) -> std::result::Result<Option<Self>, Unread> {
		#[cfg(target_os = "linux")]
		{
			Ok(platform::Process::try_from_pid(pid)?.map(Self::from_inner))
		}
		#[cfg(not(target_os = "linux"))]
		{
			Ok(Self::from_pid(pid))
		}
	}

	/// Open stable process references whose executable path matches exactly.
	pub fn from_path(path: String) -> Vec<Self> {
		platform::find_by_path(&path)
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Operating-system process identifier for this process reference.
	#[must_use]
	pub const fn pid(&self) -> i32 {
		self.inner.pid()
	}

	/// The kernel's start mark of this process, read when it was pinned: on
	/// Linux the boot's id (`/proc/sys/kernel/random/boot_id`, read once per
	/// process: it cannot change while this process runs) and the start in
	/// clock ticks since that boot; on macOS and Windows the start time the
	/// kernel recorded. A pid recorded with this mark names this process
	/// alone: one that reused the pid has another. No clock is compared, so
	/// a step of the wall clock changes nothing. `None` when the boot id
	/// cannot be read (no descriptor left, a sandbox that hides it): no mark
	/// is known, which proves nothing about the process.
	#[must_use]
	pub fn start_mark(&self) -> Option<String> {
		#[cfg(target_os = "linux")]
		{
			boot_id().map(|boot| format!("{boot}:{}", self.inner.start_ticks()))
		}
		#[cfg(not(target_os = "linux"))]
		{
			Some(self.inner.start_ticks().to_string())
		}
	}

	/// Parent process id for this process, when available.
	#[must_use]
	pub fn ppid(&self) -> Option<i32> {
		self.inner.parent_pid()
	}

	/// Launch arguments for this process.
	#[must_use]
	pub fn args(&self) -> Vec<String> {
		self.inner.args()
	}

	/// Basename of the running process's OS executable image, not `argv[0]`.
	/// Returns `None` when the image is unreadable or the process has exited.
	#[must_use]
	pub fn executable_name(&self) -> Option<String> {
		self.inner.executable_name()
	}

	/// Send `signal` to this process only, through its pinned identity, so it
	/// never reaches a process that reused the pid after this one was reaped.
	/// On Windows the process is terminated whatever `signal` is.
	pub fn signal(&self, signal: i32) -> bool {
		self.inner.kill(signal)
	}

	/// Send `signal` to this process and its descendants, children first.
	///
	/// On Linux and macOS the signal is forwarded as-is. On Windows there is no
	/// signal abstraction, so the `signal` argument is ignored and the entire
	/// tree is hard-killed via `TerminateProcess`. Defaults to the POSIX
	/// hard-kill signal.
	#[must_use]
	pub fn kill_tree(&self, signal: Option<i32>) -> u32 {
		self.signal_tree(signal.unwrap_or(KILL_SIGNAL))
	}

	/// Process group id for this process, when supported by the platform.
	#[cfg(target_os = "windows")]
	#[must_use]
	pub const fn group_id(&self) -> Option<i32> {
		platform::Process::group_id()
	}

	#[cfg(not(target_os = "windows"))]
	#[must_use]
	pub fn group_id(&self) -> Option<i32> {
		self.inner.group_id()
	}

	/// Direct children of this process as stable process references, each
	/// holding its pidfd on Linux.
	///
	/// Best effort: a child the walk could not read (out of descriptors,
	/// say) is left out and not reported. [`Self::visit_children`] names it,
	/// and holds one child at a time.
	pub fn children(&self) -> Vec<Self> {
		self
			.inner
			.children()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Pass each direct child of this process to `visit` as the walk reads
	/// it, until `visit` breaks. On Linux the walk keeps no child it has
	/// passed on, so a `visit` that keeps none holds one child's descriptors
	/// at a time. Returns what the walk could not read (out of descriptors,
	/// say), each named: where that is not empty, a child may not have been
	/// passed. Outside Linux the walk reads the children as
	/// [`Self::children`] does, holding all of them (Windows opens a handle
	/// per child) before the first is passed, and reports nothing unread.
	pub fn visit_children(&self, mut visit: impl FnMut(Self) -> ControlFlow<()>) -> Vec<Unread> {
		#[cfg(target_os = "linux")]
		{
			self
				.inner
				.visit_children(&mut |child| visit(Self::from_inner(child)))
		}
		#[cfg(not(target_os = "linux"))]
		{
			for child in self.inner.children() {
				if visit(Self::from_inner(child)).is_break() {
					break;
				}
			}
			Vec::new()
		}
	}

	/// Whether this reference still names the process it pinned, and that
	/// process runs: on Linux by its pidfd and its start time, read now.
	/// Outside Linux, [`Self::status`].
	///
	/// # Errors
	///
	/// On Linux, a read that says nothing about the process (out of
	/// descriptors for its stat, say), naming this process and the read,
	/// where [`Self::status`] reads it as running.
	pub fn still_running(&self) -> std::result::Result<bool, Unread> {
		#[cfg(target_os = "linux")]
		{
			self
				.inner
				.identity()
				.map_err(|error| Unread { pid: Some(self.pid()), ..error })
		}
		#[cfg(not(target_os = "linux"))]
		{
			Ok(self.status() == ProcessStatus::Running)
		}
	}

	/// Current status of this process reference.
	#[must_use]
	pub fn status(&self) -> ProcessStatus {
		self.inner.status()
	}

	/// Wait until this process exits, optionally bounded by `timeout`.
	pub async fn wait_for_exit(&self, timeout: Option<Duration>, ct: CancelToken) -> Result<bool> {
		wait_for_exit(self, &[], None, timeout, ct).await
	}
}

impl Process {
	const fn from_inner(inner: platform::Process) -> Self {
		Self { inner }
	}

	/// Walk the live descendant tree from scratch, children first. Cheap and
	/// idempotent — call it again before each signal wave so grandchildren
	/// spawned during a grace period are not missed.
	pub fn live_descendants(&self) -> Vec<Self> {
		self
			.inner
			.descendants()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	fn signal_tree(&self, signal: i32) -> u32 {
		self.signal_tree_excluding(signal, &host_protected_pids())
	}

	/// Signal this process and its live descendants (children first), skipping
	/// any pid in `protected`.
	///
	/// `protected` shields the harness itself: a run-cancellation sweep must
	/// never hard-kill the host. On Windows the
	/// descendant tree is derived from raw `th32ParentProcessID` values that
	/// outlive their recorded parent, so a freshly spawned child whose recycled
	/// pid matches the harness's stale parent pid makes the harness enumerate
	/// as a false descendant; `TerminateProcess`-ing it drops the whole session
	/// with no cleanup and no `session_exit` record (#7452, related #4605).
	fn signal_tree_excluding(&self, signal: i32, protected: &HashSet<i32>) -> u32 {
		let descendants = self.signalable_descendants(protected);
		let mut signaled = 0u32;
		// If self leads its own process group, also signal the group — this
		// catches grandchildren reparented to init when their immediate parent
		// died inside the descendant walk.
		if let Some(pgid) = self.group_id()
			&& pgid == self.inner.pid()
		{
			let _ = kill_process_group(pgid, signal);
		}
		for child in &descendants {
			if child.inner.kill(signal) {
				signaled += 1;
			}
		}
		if !protected.contains(&self.pid()) && self.inner.kill(signal) {
			signaled += 1;
		}
		signaled
	}

	/// Live descendants with every protected subtree pruned, not just the exact
	/// protected pids.
	///
	/// The flattened descendant list can contain a protected node (the harness,
	/// on a Windows PID-reuse false-descendant) *together with* that node's real
	/// children, which were collected by recursing through it. Skipping only the
	/// exact protected pid would still terminate those unrelated worker/tool
	/// subprocesses, so drop every node whose recorded parent chain — within the
	/// enumerated set — passes through a protected pid (#7452 review).
	fn signalable_descendants(&self, protected: &HashSet<i32>) -> Vec<Self> {
		let descendants = self.live_descendants();
		let parents: HashMap<i32, i32> = descendants
			.iter()
			.filter_map(|descendant| descendant.ppid().map(|parent| (descendant.pid(), parent)))
			.collect();
		descendants
			.into_iter()
			.filter(|descendant| !pid_in_protected_subtree(descendant.pid(), protected, &parents))
			.collect()
	}

	/// The tree under this process, read for one termination wave that sends
	/// `signal`.
	///
	/// Level by level from the top, each process is stopped before its
	/// children are read, and the walk waits until it has stopped
	/// ([`platform::Process::stopped`]): a stopped process cannot fork, so no
	/// process joins the tree between this walk and the wave's signal.
	///
	/// No process of the caller's own process group is stopped. Where a
	/// stopped member of a group brings SIGHUP and SIGCONT to every member as
	/// another member is reaped (gVisor before google/gvisor 553528ee), the
	/// caller would be hung up with it. A tree in the caller's group is
	/// therefore read as it runs, as before this walk stopped anything, so a
	/// child one of its processes forks during the walk can still outlive the
	/// termination; the walk holds a tree in a process group of its own.
	///
	/// A process that was already stopped is read as it is and left stopped:
	/// it cannot fork, and its resume is not the walk's to give.
	///
	/// A stopped process that blocks `signal` in every thread would not act on
	/// it once resumed: it would run on until a thread unblocks it, and could
	/// fork meanwhile (dash blocks every signal around each vfork). Such a
	/// process is stepped: resumed, left to run until it forks or unblocks
	/// the signal ([`Self::step`]), and stopped again, until it no longer
	/// blocks the signal or has spent its [`STEP_LIMIT`] ([`StepBudget`]). A
	/// child it forks on the way is read with the others. The time it sleeps
	/// in the kernel and the CPU time it uses are spent; the time it waits for
	/// a CPU is not, so a loaded machine ends no process's steps early. A
	/// process that waits for the signal with it blocked (tini, a
	/// `sigwaitinfo` or signalfd reader) spends its whole limit asleep. The
	/// steps of one process also end once [`STEP_WALL_LIMIT`] has passed
	/// since its first, whatever they spent: a process the scheduler does not
	/// run spends nothing. Where the system shows no signal masks (gVisor), a
	/// stopped process is read as it is. Without `steps` (the polite wave of a
	/// call with no grace period, where the signal has no time to act before
	/// the KILL) no process is stepped.
	///
	/// Each level waits until its processes have stopped
	/// ([`Self::wait_stopped`]): one that can run is waited for up to
	/// [`RUNNABLE_WAIT_LIMIT`], as it acts on the stop the next time it runs;
	/// one asleep in the kernel, or traced, up to [`STOP_WAIT_LIMIT`]. One
	/// that has not stopped by then is read as it runs. A protected process is
	/// neither stopped nor walked into, so its subtree is spared.
	///
	/// `ct` ends the waits and the steps, not the walk: once it has fired,
	/// each process is read as it runs, and the wave still signals what the
	/// walk read.
	#[cfg(target_os = "linux")]
	async fn freeze(
		&self,
		signal: i32,
		protected: &HashSet<i32>,
		steps: bool,
		ct: &CancelToken,
	) -> Frozen {
		#[cfg(all(test, target_os = "linux"))]
		wave_hook::run_before(self.pid(), signal);
		// SAFETY: getpgrp takes no arguments and cannot fail.
		let own_group = unsafe { libc::getpgrp() };
		let mut frozen = Frozen { descendants: Vec::new(), stopped: Vec::new() };
		let mut visited = HashSet::from([self.pid()]);
		let mut level = vec![self.clone()];
		while !level.is_empty() {
			let stopping = frozen.stopped.len();
			for process in &level {
				if protected.contains(&process.pid())
					|| process.group_id() == Some(own_group)
					|| process.inner.stopped()
				{
					continue;
				}
				if process.inner.kill(libc::SIGSTOP) {
					frozen.stopped.push(process.clone());
				}
			}
			Self::wait_stopped(&frozen.stopped[stopping..], ct).await;
			for process in frozen.stopped[stopping..].iter().filter(|_| steps) {
				let mut budget = StepBudget::default();
				while process.inner.blocks(signal) == Some(true) && !budget.spent() && !ct.aborted() {
					#[cfg(all(test, target_os = "linux"))]
					wave_hook::count_step(self.pid());
					process.step(signal, &mut budget, ct).await;
				}
				#[cfg(all(test, target_os = "linux"))]
				if budget.past_wall_limit() {
					wave_hook::count_step_bound(process.pid());
				}
			}
			let mut next = Vec::new();
			for process in &level {
				for child in process.children() {
					if !protected.contains(&child.pid()) && visited.insert(child.pid()) {
						next.push(child.clone());
						frozen.descendants.push(child);
					}
				}
			}
			level = next;
		}
		// Level by level, reversed: every child before its parent.
		frozen.descendants.reverse();
		frozen
	}

	/// Waits until each of `processes`, each sent a SIGSTOP, has stopped
	/// ([`platform::Process::pace`]), or `ct` has fired.
	///
	/// A process with a thread that can run is waited for up to
	/// [`RUNNABLE_WAIT_LIMIT`] from the look that first found it so: a thread
	/// acts on a pending stop the next time it runs, before it returns to user
	/// space, so a fork it was making when the signal came has returned by
	/// then, and its child is in [`platform::Process::children`]. On a loaded
	/// machine that takes longer than the 100 ms a sleeping process gets, and
	/// a process read before its stop took could fork once more. Its SIGSTOP
	/// is sent again at each look, so a SIGCONT from elsewhere, which discards
	/// a pending stop, leaves no such wait without one. A process the
	/// scheduler does not run within the limit (a cgroup throttled past it, a
	/// `SCHED_IDLE` task, one held runnable by a SIGCONT at every look) is
	/// then read as it runs: a fork it was making can complete, and that child
	/// outlives a termination without `group`.
	///
	/// A process whose threads that have not stopped all sleep in the kernel,
	/// or that is traced (a tracer can take the stop away), is waited for up
	/// to [`STOP_WAIT_LIMIT`] from the look that first found it so, and is
	/// then read as it runs: a stop does not end such a sleep (a vfork
	/// parent's wait for its child, a read of a disk), which may last forever.
	#[cfg(target_os = "linux")]
	async fn wait_stopped(processes: &[Self], ct: &CancelToken) {
		// Per process: since when it has read blocked, since when runnable,
		// and whether it is past its bound and read as it runs.
		let mut waits: Vec<(Option<tokio::time::Instant>, Option<tokio::time::Instant>, bool)> =
			vec![(None, None, false); processes.len()];
		loop {
			if ct.aborted() {
				#[cfg(all(test, target_os = "linux"))]
				for process in processes {
					wave_hook::count_cancelled(process.pid());
				}
				return;
			}
			let mut waiting = false;
			for (process, (blocked, runnable, past)) in processes.iter().zip(&mut waits) {
				if *past {
					continue;
				}
				let pace = process.inner.pace();
				#[cfg(all(test, target_os = "linux"))]
				if pace != platform::Pace::Stopped {
					wave_hook::run_not_stopped(process.pid());
				}
				let now = tokio::time::Instant::now();
				match pace {
					platform::Pace::Stopped => {},
					platform::Pace::Runnable => {
						*blocked = None;
						let since = *runnable.get_or_insert(now);
						if now.duration_since(since) < RUNNABLE_WAIT_LIMIT {
							let _ = process.inner.kill(libc::SIGSTOP);
							waiting = true;
						} else {
							*past = true;
							#[cfg(all(test, target_os = "linux"))]
							wave_hook::count_bound(process.pid());
						}
					},
					platform::Pace::Blocked => {
						let since = *blocked.get_or_insert(now);
						if now.duration_since(since) < STOP_WAIT_LIMIT {
							waiting = true;
						} else {
							*past = true;
							#[cfg(all(test, target_os = "linux"))]
							wave_hook::count_blocked_bound(process.pid());
						}
					},
				}
			}
			if !waiting {
				return;
			}
			tokio::time::sleep(STOP_POLL_INTERVAL).await;
		}
	}

	/// One step of a stopped process that blocks `signal`: resume it, let it
	/// run until it has another number of children, no longer blocks `signal`,
	/// ends, or has spent `budget`, or `ct` has fired; then stop it again and
	/// wait until it has stopped ([`Self::wait_stopped`]).
	#[cfg(target_os = "linux")]
	async fn step(&self, signal: i32, budget: &mut StepBudget, ct: &CancelToken) {
		let children = self.inner.children().len();
		budget.resume();
		let _ = self.inner.kill(libc::SIGCONT);
		while self.inner.children().len() == children
			&& self.inner.blocks(signal) == Some(true)
			&& !budget.charge(&self.inner)
			&& !ct.aborted()
		{
			tokio::time::sleep(STOP_POLL_INTERVAL).await;
		}
		let _ = self.inner.kill(libc::SIGSTOP);
		Self::wait_stopped(std::slice::from_ref(self), ct).await;
	}

	/// The tree under this process, read for one termination wave, with every
	/// protected subtree pruned. Nothing is stopped outside Linux.
	#[cfg(not(target_os = "linux"))]
	fn freeze(
		&self,
		_signal: i32,
		protected: &HashSet<i32>,
		_steps: bool,
		_ct: &CancelToken,
	) -> std::future::Ready<Frozen> {
		std::future::ready(Frozen { descendants: self.signalable_descendants(protected) })
	}

	/// Gracefully terminate this process and its descendants.
	///
	/// Sends `TERM_SIGNAL` to the optional process group, every live descendant,
	/// and the root, then optionally waits up to `graceful_ms` for the tree to
	/// exit before escalating to `KILL_SIGNAL`. Pass `graceful_ms < 0` to skip
	/// the wait entirely (the polite signal is still emitted). Both waves are
	/// sent even when `ct` fires: a call cancelled before or during the grace
	/// period sends the hard wave at once, without waiting out the grace, and
	/// then fails with the cancellation, without waiting for the exits.
	/// Returns `true` when the tree has exited by the end of the hard wave's
	/// wait window.
	///
	/// On Linux each wave stops a tree in a process group of its own, top-down,
	/// before it reads it, and resumes it once signalled, so a process cannot
	/// fork a child between the walk and its own signal: such a child used to
	/// outlive the termination, moved to init when its parent died. A stopped
	/// process that blocks the wave's signal is stepped until it unblocks it,
	/// so a child it forks in that window (dash blocks every signal around
	/// each vfork) is read too; stepping one process ends once it has slept
	/// or run for 100 ms, so a process that blocks the signal and sleeps or
	/// runs longer than that before it forks still leaves its child running,
	/// and one that waits for the signal with it blocked (tini) sleeps those
	/// 100 ms. The time a process waits for a CPU is not counted, so a loaded
	/// machine ends no step early; the steps of one process end after 5 s in
	/// all, whatever they counted. Where no signal masks are shown (gVisor), a
	/// stopped process is read as it is, so one stopped while it blocks the
	/// signal forks on after the wave resumes it until it unblocks the
	/// signal, and those children outlive the termination unless `group` ends
	/// them: `fork` in glibc 2.41 and later blocks every signal around its
	/// `clone`, so a process stopped in that window makes one more child.
	/// Each level of the tree waits until its processes have stopped: one
	/// that can run up to 5 s, since it stops the next time it runs; one
	/// asleep in the kernel (a vfork parent waiting for its child, a read of a
	/// disk) or traced up to 100 ms. One that has not stopped by then is read
	/// as it runs: a process the scheduler does not run within 5 s (a cgroup
	/// throttled past it, a `SCHED_IDLE` task) can complete a fork it was
	/// making, and that child outlives a termination without `group`. Once
	/// `ct` has fired, the walk waits for no process and steps none: each is
	/// read as it runs, and the wave's signal is still sent. The walk holds a
	/// pidfd for each process it reads; a child whose pidfd cannot be opened
	/// (out of descriptors) is not read.
	///
	/// A tree in the caller's own process group is not stopped, so it keeps
	/// the plain walk and its race: a child forked while the walk reads can
	/// outlive the termination there. On gVisor before google/gvisor 553528ee
	/// a stopped member of the caller's group brings SIGHUP to the caller as
	/// another member is reaped. A caller that needs the fix runs the tree in
	/// a process group of its own (`detached` in ptree).
	///
	/// Each wave reads the tree before it sends any signal: a group signal
	/// can end the root before the walk, and its children then lose their
	/// parent link, so a child in its own session (`setsid`, a detached
	/// spawn) would be missed. The hard wave signals every process the polite
	/// wave signalled that still runs, and the tree under each, besides the
	/// tree it reads again, so a child that outlived its parent's TERM (one
	/// that ignores TERM, or was stopped) is ended, and so are the children it
	/// forked since.
	///
	/// Without a grace period (`graceful_ms < 0`) the polite wave steps no
	/// process: the signal has no time to act before the KILL.
	///
	/// With `root_forwards_term` (Unix) the root owns the polite stop: it alone
	/// gets `TERM_SIGNAL`, signals what it runs, and exits once that is gone. A
	/// second `TERM` from here would cut a cleanup handler short, so the polite
	/// wave then reads the tree as it runs and stops nothing. The wait and the
	/// hard wave still cover the whole tree.
	///
	/// With `group`, both waits also last until the process group holds no
	/// process that has not ended, so the grace period runs in full while any
	/// member ignores TERM, and the hard wave's wait sends the group its KILL
	/// again on each tick (every 50 ms, each a scan of the process table) while
	/// one is left. A process that left the tree is ended through the group:
	/// one forked during the grace period by a process that then exited (in a
	/// TERM handler, say), which moved to the nearest subreaper or to init
	/// where no walk reads it; one orphaned before the walk; and one the
	/// group's signal missed as it was forked (seen under gVisor). A group
	/// whose members cannot be read counts as alive. A process
	/// that left the group (`setsid`, `setpgid`) is reached by neither; a
	/// subreaper reaches it. Without `group`, a child forked during the grace
	/// period by a process that then exited still outlives the termination.
	///
	/// Each wait ends at its bound by the clock, the time its checks take
	/// counted: the call returns within `graceful_ms` and `timeout_ms`, plus
	/// its walks, and past each bound up to one tick's checks, plus the
	/// wait's first look when that alone outlasts the bound. It walks the
	/// tree before each wave, and the hard wave also walks the tree of each
	/// process the polite wave signalled that still runs and has left the
	/// root's tree. In group mode a tick's checks are a scan of the process
	/// table: one `getpgid` per process, and a stat read of each member and of
	/// each process whose group `getpgid` does not give (0.18 s to 0.25 s for
	/// 23,600 processes at a load of about 1,900 on 288 CPUs, and 0.05 s to
	/// 0.07 s for 16,000 at a load of about 800, in a debug test build). On a
	/// thread with a seccomp filter or a tracer, each kernel thread adds a
	/// stat read (7.0 s to 8.9 s for 10,000 of them there). The scheduler can
	/// add its own delay to any of these. The walks of a tree whose processes
	/// stop at once took 0 ms to 13 ms at 23,600 processes; their own waits
	/// are bounded as said above. Each wait with a positive bound looks at the
	/// group at least once, and in the hard wave each look that
	/// finds a live member sends the group the KILL again: a first look that
	/// finds the tree ended does so at once (that look is a scan, which can
	/// use up the whole timeout), and when the bound passes before any look at
	/// the group, one last look runs after it. A zero `timeout_ms` only looks.
	/// `false` means the hard wait's last look did not see the tree, and with
	/// `group` the group, ended: a process still ran, or the group could not
	/// be read. A member that dies of the KILL after that look returns `false`
	/// too. `true` can come past the bound, when a look that ran late finds
	/// them ended.
	pub async fn terminate_tree(
		&self,
		group: bool,
		root_forwards_term: bool,
		graceful_ms: i32,
		timeout_ms: u32,
		ct: CancelToken,
	) -> Result<bool> {
		if self.status() != ProcessStatus::Running {
			return Ok(true);
		}

		// Elsewhere TERM ends the root at once, before it could forward it.
		let forwarded = root_forwards_term && cfg!(unix);
		let process_group = if group { self.group_id() } else { None };
		let protected = host_protected_pids();

		let polite = if forwarded {
			// Every live descendant is read before the signal: the root can end
			// before the walk, and its children then lose their parent link.
			let descendants = self.signalable_descendants(&protected);
			if !protected.contains(&self.pid()) {
				let _ = self.inner.kill(TERM_SIGNAL);
			}
			descendants
		} else {
			// Polite wave: SIGTERM the group, every live descendant, then the
			// root. The tree is read first (see `terminate_tree`). It is sent even
			// when `ct` has already fired: cancellation ends the waits, the walk's
			// too, not the signal.
			self
				.freeze(TERM_SIGNAL, &protected, graceful_ms >= 0, &ct)
				.await
				.signal(self, TERM_SIGNAL, process_group, &protected)
		};

		// Optional grace wait. A negative `graceful_ms` skips the wait entirely
		// (we still emit the polite signal so cleanup handlers can run before
		// KILL). A cancellation ends the grace wait, not the termination: the
		// hard wave goes out at once, so a process that ignores TERM does not
		// outlive a cancelled call, and the call then reports the
		// cancellation without waiting for the exits.
		let mut cancelled = None;
		if graceful_ms >= 0 {
			match wait_for_exit(
				self,
				&polite,
				process_group.map(|pgid| GroupWait { pgid, resend: None }),
				Some(Duration::from_millis(graceful_ms as u64)),
				ct.clone(),
			)
			.await
			{
				Ok(true) => return Ok(true),
				Ok(false) => {},
				Err(error) => cancelled = Some(error),
			}
		}

		// Hard wave. Re-walk the tree so any grandchild spawned during the grace
		// period — or any process re-parented to the root — is signalled too,
		// along with every process the polite wave signalled that still runs,
		// and the tree under each: one whose parent died has left the tree (a
		// descendant in its own session that ignored SIGTERM is outside the
		// group too), and no walk from the root reaches it or what it forked
		// since.
		let mut frozen = self.freeze(KILL_SIGNAL, &protected, true, &ct).await;
		for survivor in frozen.survivors(polite) {
			if frozen.holds(survivor.pid()) {
				continue;
			}
			let subtree = survivor.freeze(KILL_SIGNAL, &protected, true, &ct).await;
			frozen.absorb(subtree, survivor);
		}
		let process_group = process_group.filter(|&pgid| !self.group_id_reused(pgid));
		let descendants = frozen.signal(self, KILL_SIGNAL, process_group, &protected);
		if let Some(error) = cancelled {
			return Err(error);
		}

		let group = process_group.map(|pgid| GroupWait { pgid, resend: Some(KILL_SIGNAL) });
		wait_for_exit(
			self,
			&descendants,
			group,
			Some(Duration::from_millis(u64::from(timeout_ms))),
			ct,
		)
		.await
	}

	/// Whether `pgid`, the group this process led, now names another group. A
	/// group can outlive its leader, and its id stays taken while it does, so a
	/// live leader after this process exited means the id was reused.
	fn group_id_reused(&self, pgid: i32) -> bool {
		pgid == self.pid()
			&& self.status() != ProcessStatus::Running
			&& Self::from_pid(pgid).is_some_and(|leader| {
				leader.status() == ProcessStatus::Running && leader.group_id() == Some(pgid)
			})
	}
}

/// How long [`Process::wait_stopped`] waits for a process that sleeps in the
/// kernel, or is traced, to stop.
#[cfg(target_os = "linux")]
const STOP_WAIT_LIMIT: Duration = Duration::from_millis(100);

/// How long [`Process::wait_stopped`] waits for a process that can run to
/// stop: it does so the next time it runs, and on a loaded machine that can
/// take longer than [`STOP_WAIT_LIMIT`]. About three times the longest such
/// wait measured in a pod at its CPU quota (64 busy loops in 8 CPUs; 1.7 s,
/// in 2,283 waits).
#[cfg(target_os = "linux")]
const RUNNABLE_WAIT_LIMIT: Duration = Duration::from_secs(5);

/// How often [`Process::freeze`] looks again at the processes it is waiting
/// on.
#[cfg(target_os = "linux")]
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(1);

/// How much [`Process::freeze`] steps one stopped process that blocks the
/// wave's signal, in all, as [`StepBudget`] counts it.
#[cfg(target_os = "linux")]
const STEP_LIMIT: Duration = Duration::from_millis(100);

/// How long [`Process::freeze`] steps one process, in all, from its first
/// step, whatever [`StepBudget`] counts: a process the scheduler does not run
/// spends none of [`STEP_LIMIT`]. About six times the longest stepping
/// measured in a pod at its CPU quota (0.8 s).
#[cfg(target_os = "linux")]
const STEP_WALL_LIMIT: Duration = Duration::from_secs(5);

/// What the steps of one process have spent of [`STEP_LIMIT`]
/// ([`Process::step`]). Between two looks at the process during a step, it
/// spends the time between them when it slept in the kernel (or was
/// stopped) at both, and the CPU time it used between them otherwise. The
/// time it waits for a CPU is not spent: on a loaded machine that is the
/// machine's delay, not the process's, and spending it would end the steps
/// of a process that never ran. Neither is the time between two steps, when
/// the walk holds it stopped. The steps end once [`STEP_WALL_LIMIT`] has
/// passed since the first, spent or not.
#[cfg(target_os = "linux")]
#[derive(Default)]
struct StepBudget {
	spent: Duration,
	last:  Option<Look>,
	/// When the first step resumed the process.
	first: Option<tokio::time::Instant>,
}

/// One look at a process during a step.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
struct Look {
	at:    tokio::time::Instant,
	/// It slept in the kernel, or was stopped: no thread could run.
	quiet: bool,
	cpu:   Option<Duration>,
}

#[cfg(target_os = "linux")]
impl StepBudget {
	/// A step starts: the time since the last look, when the process was
	/// held stopped, is not spent.
	fn resume(&mut self) {
		self.last = None;
		self.first.get_or_insert_with(tokio::time::Instant::now);
	}

	/// Looks at `process` again and spends what it used since the last look;
	/// whether the budget is spent. Where its CPU time cannot be read, the
	/// time between the looks is spent.
	fn charge(&mut self, process: &platform::Process) -> bool {
		let look = Look {
			at:    tokio::time::Instant::now(),
			quiet: process.pace() != platform::Pace::Runnable,
			cpu:   process.cpu_time(),
		};
		if let Some(last) = &self.last {
			let between = look.at.duration_since(last.at);
			self.spent += match (last.quiet && look.quiet, last.cpu, look.cpu) {
				(false, Some(before), Some(now)) => now.saturating_sub(before),
				_ => between,
			};
		}
		self.last = Some(look);
		self.spent()
	}

	fn spent(&self) -> bool {
		self.spent >= STEP_LIMIT || self.past_wall_limit()
	}

	/// Whether [`STEP_WALL_LIMIT`] has passed since the first step.
	fn past_wall_limit(&self) -> bool {
		self
			.first
			.is_some_and(|first| first.elapsed() >= STEP_WALL_LIMIT)
	}
}

/// The processes one termination wave signals, read by [`Process::freeze`].
/// Dropping it resumes the ones it stopped, so no way out of a wave, a
/// cancelled one included, leaves a process stopped.
struct Frozen {
	/// Children before parents, the order the wave signals them in.
	descendants: Vec<Process>,
	/// Top-down, in the order they were stopped.
	#[cfg(target_os = "linux")]
	stopped:     Vec<Process>,
}

impl Frozen {
	/// The processes of `earlier` (an earlier wave's) that still run and that
	/// this walk did not read: each one's parent died, so it left the tree.
	fn survivors(&self, earlier: Vec<Process>) -> Vec<Process> {
		earlier
			.into_iter()
			.filter(|process| !self.holds(process.pid()) && process.status() == ProcessStatus::Running)
			.collect()
	}

	/// Whether this walk holds `pid` among the processes it signals.
	fn holds(&self, pid: i32) -> bool {
		self.descendants.iter().any(|process| process.pid() == pid)
	}

	/// Put `subtree` (the walk of `root`) and `root` ahead of the descendants,
	/// each process once, and take over the processes `subtree` stopped, so
	/// they resume once this wave is signalled.
	fn absorb(&mut self, mut subtree: Self, root: Process) {
		let mut held: HashSet<i32> = self.descendants.iter().map(Process::pid).collect();
		let mut added: Vec<Process> = std::mem::take(&mut subtree.descendants)
			.into_iter()
			.filter(|process| held.insert(process.pid()))
			.collect();
		if held.insert(root.pid()) {
			added.push(root);
		}
		self.descendants.splice(0..0, added);
		#[cfg(target_os = "linux")]
		self.stopped.append(&mut subtree.stopped);
	}

	/// Send `signal` to the group, the descendants, then `root`, and return the
	/// descendants. The stopped processes resume after it, and act on it then.
	fn signal(
		mut self,
		root: &Process,
		signal: i32,
		process_group: Option<i32>,
		protected: &HashSet<i32>,
	) -> Vec<Process> {
		#[cfg(all(test, target_os = "linux"))]
		wave_hook::run(root.pid());
		if let Some(pgid) = process_group {
			let _ = kill_process_group(pgid, signal);
		}
		for child in &self.descendants {
			let _ = child.inner.kill(signal);
		}
		if !protected.contains(&root.pid()) {
			let _ = root.inner.kill(signal);
		}
		#[cfg(all(test, target_os = "linux"))]
		wave_hook::run_after(root.pid(), signal);
		std::mem::take(&mut self.descendants)
	}
}

#[cfg(target_os = "linux")]
impl Drop for Frozen {
	fn drop(&mut self) {
		// Children first: a parent resumed later finds them already acting on
		// the wave's signal.
		for process in self.stopped.iter().rev() {
			let _ = process.inner.kill(libc::SIGCONT);
		}
	}
}

/// Lets a test act before a wave's walk, at a look that finds a process the
/// walk stopped not yet stopped, between a wave's walk and its signal, or
/// right after the signal.
#[cfg(all(test, target_os = "linux"))]
mod wave_hook {
	use std::{
		collections::HashMap,
		sync::{LazyLock, Mutex},
	};

	type Hook = Box<dyn FnOnce() + Send>;

	static HOOKS: LazyLock<Mutex<HashMap<i32, Hook>>> = LazyLock::new(Mutex::default);
	static AFTER: LazyLock<Mutex<HashMap<(i32, i32), Hook>>> = LazyLock::new(Mutex::default);
	static BEFORE: LazyLock<Mutex<HashMap<(i32, i32), Hook>>> = LazyLock::new(Mutex::default);

	/// Run `hook` once, before the next walk of the tree under `root` for a
	/// wave that sends `signal`.
	pub fn set_before(root: i32, signal: i32, hook: Hook) {
		BEFORE
			.lock()
			.expect("wave hooks")
			.insert((root, signal), hook);
	}

	pub fn run_before(root: i32, signal: i32) {
		let hook = BEFORE.lock().expect("wave hooks").remove(&(root, signal));
		if let Some(hook) = hook {
			hook();
		}
	}

	/// Run `hook` once, in the next wave on the tree under `root`.
	pub fn set(root: i32, hook: Hook) {
		HOOKS.lock().expect("wave hooks").insert(root, hook);
	}

	pub fn run(root: i32) {
		let hook = HOOKS.lock().expect("wave hooks").remove(&root);
		if let Some(hook) = hook {
			hook();
		}
	}

	/// Run `hook` once, right after the next wave on the tree under `root`
	/// that sends `signal` has sent it.
	pub fn set_after(root: i32, signal: i32, hook: Hook) {
		AFTER
			.lock()
			.expect("wave hooks")
			.insert((root, signal), hook);
	}

	pub fn run_after(root: i32, signal: i32) {
		let hook = AFTER.lock().expect("wave hooks").remove(&(root, signal));
		if let Some(hook) = hook {
			hook();
		}
	}

	static NOT_STOPPED: LazyLock<Mutex<HashMap<i32, Hook>>> = LazyLock::new(Mutex::default);

	/// Run `hook` once, at the first look of a wave's walk that finds `pid`,
	/// sent a SIGSTOP, not yet stopped; before the walk decides whether to
	/// wait on. Dropped unrun by [`clear_not_stopped`].
	pub fn set_not_stopped(pid: i32, hook: Hook) {
		NOT_STOPPED.lock().expect("wave hooks").insert(pid, hook);
	}

	/// Drop the hook [`set_not_stopped`] set for `pid`, if it has not run.
	pub fn clear_not_stopped(pid: i32) {
		let hook = NOT_STOPPED.lock().expect("wave hooks").remove(&pid);
		drop(hook);
	}

	pub fn run_not_stopped(pid: i32) {
		let hook = NOT_STOPPED.lock().expect("wave hooks").remove(&pid);
		if let Some(hook) = hook {
			hook();
		}
	}

	static STEPS: LazyLock<Mutex<HashMap<i32, usize>>> = LazyLock::new(Mutex::default);

	/// Count one step taken by a wave on the tree under `root`.
	pub fn count_step(root: i32) {
		*STEPS.lock().expect("step counts").entry(root).or_default() += 1;
	}

	/// The steps taken by the waves on the tree under `root`.
	pub fn steps(root: i32) -> usize {
		STEPS
			.lock()
			.expect("step counts")
			.get(&root)
			.copied()
			.unwrap_or(0)
	}

	static RUNNABLE: LazyLock<Mutex<std::collections::HashSet<i32>>> = LazyLock::new(Mutex::default);

	/// Make `pid` read as runnable at every look of the walk
	/// ([`super::platform::Process::pace`]), as a process the scheduler never
	/// runs does, until [`clear_runnable`].
	pub fn set_runnable(pid: i32) {
		RUNNABLE.lock().expect("runnable pids").insert(pid);
	}

	pub fn clear_runnable(pid: i32) {
		RUNNABLE.lock().expect("runnable pids").remove(&pid);
	}

	pub fn reads_runnable(pid: i32) -> bool {
		RUNNABLE.lock().expect("runnable pids").contains(&pid)
	}

	/// Per pid: the waits that ended at the runnable bound, the waits that
	/// the call's cancellation ended, and the steppings that ended at their
	/// wall bound.
	static EVENTS: LazyLock<Mutex<HashMap<(i32, Event), usize>>> = LazyLock::new(Mutex::default);

	#[derive(Clone, Copy, PartialEq, Eq, Hash)]
	pub enum Event {
		Bound,
		BlockedBound,
		Cancelled,
		StepBound,
		/// `pace` could not read the process (it ended, or a read failed)
		/// and read it as stopped.
		Unread,
	}

	fn count(pid: i32, event: Event) {
		*EVENTS
			.lock()
			.expect("walk events")
			.entry((pid, event))
			.or_default() += 1;
	}

	pub fn count_bound(pid: i32) {
		count(pid, Event::Bound);
	}

	pub fn count_cancelled(pid: i32) {
		count(pid, Event::Cancelled);
	}

	pub fn count_step_bound(pid: i32) {
		count(pid, Event::StepBound);
	}

	pub fn count_blocked_bound(pid: i32) {
		count(pid, Event::BlockedBound);
	}

	pub fn count_unread(pid: i32) {
		count(pid, Event::Unread);
	}

	/// What ended the walk's waits on `pid`, for a failure message.
	pub fn wait_ends(pid: i32) -> String {
		format!(
			"runnable bound {}, blocked bound {}, cancelled {}, unread {}",
			events(pid, Event::Bound),
			events(pid, Event::BlockedBound),
			events(pid, Event::Cancelled),
			events(pid, Event::Unread)
		)
	}

	/// How often `event` happened to `pid`.
	pub fn events(pid: i32, event: Event) -> usize {
		EVENTS
			.lock()
			.expect("walk events")
			.get(&(pid, event))
			.copied()
			.unwrap_or(0)
	}
}

/// Lets a test make the listing of `/proc` fail for the group scan of one
/// process group, make each group scan of one group slow, or make the read of
/// one process's stat file fail.
#[cfg(all(test, target_os = "linux"))]
mod proc_read_fault {
	use std::{
		collections::{HashMap, HashSet},
		sync::{LazyLock, Mutex},
		time::Duration,
	};

	static FAILING: LazyLock<Mutex<HashSet<i32>>> = LazyLock::new(Mutex::default);

	pub fn set(pgid: i32) {
		FAILING.lock().expect("faults").insert(pgid);
	}

	pub fn fails(pgid: i32) -> bool {
		FAILING.lock().expect("faults").contains(&pgid)
	}

	static SLOW: LazyLock<Mutex<HashMap<i32, Duration>>> = LazyLock::new(Mutex::default);

	/// Each group scan of `pgid` takes `delay` longer, as a scan of a large
	/// process table on a loaded machine does (one that read every process's
	/// stat file took 0.2 s to 3.0 s for about 24,000 processes at a load of
	/// about 1,900 on 288 CPUs), until the returned guard is dropped: a later
	/// test whose group gets the same id scans at full speed.
	pub fn set_slow(pgid: i32, delay: Duration) -> Slow {
		SLOW.lock().expect("faults").insert(pgid, delay);
		Slow(pgid)
	}

	/// Keeps the scans of one group slow while it lives ([`set_slow`]).
	#[must_use = "the scans are slow only while the guard lives"]
	pub struct Slow(i32);

	impl Drop for Slow {
		fn drop(&mut self) {
			SLOW.lock().expect("faults").remove(&self.0);
		}
	}

	pub fn slow(pgid: i32) -> Option<Duration> {
		SLOW.lock().expect("faults").get(&pgid).copied()
	}

	static STAT: LazyLock<Mutex<HashSet<i32>>> = LazyLock::new(Mutex::default);

	pub fn set_stat(pid: i32) {
		STAT.lock().expect("faults").insert(pid);
	}

	pub fn stat_fails(pid: i32) -> bool {
		STAT.lock().expect("faults").contains(&pid)
	}

	static TRUST_FIRST: LazyLock<Mutex<HashSet<i32>>> = LazyLock::new(Mutex::default);

	/// The first status read of each group scan of `pgid` holds, whatever
	/// filter the thread has, as if the filter came after it (as one another
	/// thread puts on with `SECCOMP_FILTER_FLAG_TSYNC` can): the read after
	/// the last process is the real one. Until the returned guard is dropped.
	pub fn trust_first(pgid: i32) -> TrustFirst {
		TRUST_FIRST.lock().expect("faults").insert(pgid);
		TrustFirst(pgid)
	}

	/// Keeps [`trust_first`] for one group while it lives.
	#[must_use = "the first read holds only while the guard lives"]
	pub struct TrustFirst(i32);

	impl Drop for TrustFirst {
		fn drop(&mut self) {
			TRUST_FIRST.lock().expect("faults").remove(&self.0);
		}
	}

	pub fn trusts_first(pgid: i32) -> bool {
		TRUST_FIRST.lock().expect("faults").contains(&pgid)
	}
}

/// The harness pid — the one process a run-cancellation sweep must never
/// signal.
///
/// On Unix the descendant walk is identity-pinned (pidfd / start-time), so the
/// host can never appear as a false descendant and this set is a harmless
/// no-op safety net. On Windows the descendant tree is derived from raw
/// `th32ParentProcessID` values that survive their recorded parent's death: a
/// freshly spawned child whose recycled pid matches the harness's stale parent
/// pid makes the harness enumerate as a false descendant, so cancelling a
/// timed-out bash run would `TerminateProcess` the host with no cleanup and no
/// `session_exit` record (#7452, related #4605).
///
/// Do not walk the host's numeric parent chain here. On Windows the host's
/// recorded parent pid can itself have been recycled onto the cancellation
/// target; treating that raw pid as protected would spare the hung command and
/// prune all of its descendants from cleanup.
fn host_protected_pids() -> HashSet<i32> {
	i32::try_from(std::process::id()).into_iter().collect()
}

/// True when `pid` is itself protected or descends — within the enumerated
/// `parents` map (pid -> recorded parent pid) — from a protected pid. Used to
/// prune a whole protected subtree from a cancellation sweep so a false
/// descendant of the harness cannot drag the harness's real children into the
/// kill set (#7452).
fn pid_in_protected_subtree(
	pid: i32,
	protected: &HashSet<i32>,
	parents: &HashMap<i32, i32>,
) -> bool {
	let mut current = pid;
	// Bound the walk against a corrupted or cyclic parent chain.
	for _ in 0..256 {
		if protected.contains(&current) {
			return true;
		}
		match parents.get(&current) {
			Some(&parent) if parent != current => current = parent,
			_ => return false,
		}
	}
	false
}

/// The process group a wait for a terminated tree also waits on, and the
/// signal the wait sends the group again while a member is left.
#[derive(Clone, Copy)]
struct GroupWait {
	pgid:   i32,
	resend: Option<i32>,
}

/// Whether the root and the descendants have ended.
fn tree_ended(root: &Process, descendants: &[Process]) -> bool {
	root.status() != ProcessStatus::Running
		&& descendants
			.iter()
			.all(|process| process.status() != ProcessStatus::Running)
}

/// Waits until the root, the descendants and, with `group`, the group have
/// ended: `Ok(true)` once they have, `Ok(false)` once `timeout` has passed.
///
/// The bound is kept by the clock, not by the sleeps: each tick's checks take
/// time too, a scan of the process table for a group, and on a loaded machine
/// with a large process table those scans took many times the sleeps (a 2 s
/// bound held for 10 s to 57 s). The wait returns at most one tick's checks
/// after its bound, plus its first look when that alone outlasts the bound.
///
/// With a `group` that has a `resend` and a positive (or no) timeout, the wait
/// looks at the group at least once, and each look that finds a live member
/// sends it `resend`: when the bound passes before any look at the group (a
/// first look that took the whole bound, a slow scheduler), one last look runs
/// after it. A zero timeout only looks, and only when the tree has ended.
async fn wait_for_exit(
	root: &Process,
	descendants: &[Process],
	group: Option<GroupWait>,
	timeout: Option<Duration>,
	ct: CancelToken,
) -> Result<bool> {
	// A bound past what the clock can hold is no bound.
	let deadline = timeout.and_then(|limit| tokio::time::Instant::now().checked_add(limit));
	let remaining =
		|| deadline.map(|deadline| deadline.saturating_duration_since(tokio::time::Instant::now()));
	let positive = timeout.is_none_or(|limit| !limit.is_zero());
	// Whether a look at the group has run (each one with its resend).
	let mut looked = false;
	let group_left =
		|| group.filter(|group| !root.group_id_reused(group.pgid) && group_alive(group.pgid));
	ct.heartbeat()?;
	// The root is awaited through the OS exit notification. Polling woke every
	// waiter 20 times a second, and IPC workers wait on their parent for their
	// whole life. Only what outlives it is polled: a group's membership changes.
	// A wait that sends the group its signal again polls from the start.
	if root.status() == ProcessStatus::Running
		&& group.is_none_or(|group| group.resend.is_none())
		&& let Some(exited) = wait_for_root_exit(root, remaining(), &ct).await
		&& !exited?
	{
		return Ok(false);
	}
	if tree_ended(root, descendants) {
		looked = true;
		let Some(GroupWait { pgid, resend }) = group_left() else {
			return Ok(true);
		};
		// A member is left. Send its signal again now, as each tick does: on a
		// large process table this scan can take the whole bound, and the loop
		// below would then run no tick.
		if let Some(signal) = resend.filter(|_| positive) {
			let _ = kill_process_group(pgid, signal);
		}
	}

	let poll_interval = Duration::from_millis(50);
	loop {
		let sleep_for = remaining().map_or(poll_interval, |rest| rest.min(poll_interval));
		// The bound has passed. A positive one still gets its look at the
		// group, as at the base, where each timeout took at least one tick.
		let last = sleep_for.is_zero();
		if last && (!positive || looked || group.is_none()) {
			return Ok(false);
		}
		ct.heartbeat()?;
		if !last {
			tokio::time::sleep(sleep_for).await;
		}

		let group_left = group_left();
		looked = true;
		if tree_ended(root, descendants) && group_left.is_none() {
			return Ok(true);
		}
		// Only while the group still holds a live member: an empty group's id
		// can be reused.
		if let Some(GroupWait { pgid, resend: Some(signal) }) = group_left {
			let _ = kill_process_group(pgid, signal);
		}
		if last {
			return Ok(false);
		}
	}
}

/// Whether process group `pgid` still holds a process that has not ended and
/// that this process may signal. A group whose members cannot be read counts
/// as alive, so the wait goes on to its bound and the hard wave goes out.
#[cfg(unix)]
fn group_alive(pgid: i32) -> bool {
	// A cheap first answer: fails once the group is empty, zombies included,
	// or holds no process this one may signal, and refuses the caller's own
	// group. The scan then reads the members themselves.
	kill_process_group(pgid, 0) && platform::group_has_live_member(pgid) != Some(false)
}

/// There are no process groups on Windows.
#[cfg(not(unix))]
const fn group_alive(_pgid: i32) -> bool {
	false
}

/// Waits for `root` to exit through the platform's exit notification:
/// `Ok(true)` once it exited, `Ok(false)` when `timeout` elapsed first.
/// `None` when no notification could be set up, so the caller polls instead.
async fn wait_for_root_exit(
	root: &Process,
	timeout: Option<Duration>,
	ct: &CancelToken,
) -> Option<Result<bool>> {
	let exited = root.inner.exited();
	let bounded = async {
		match timeout {
			Some(limit) => tokio::time::timeout(limit, exited).await.ok(),
			None => Some(exited.await),
		}
	};
	tokio::select! {
		outcome = bounded => match outcome {
			None => Some(Ok(false)),
			Some(Ok(())) => Some(Ok(true)),
			Some(Err(_)) => None,
		},
		reason = ct.wait() => Some(Err(anyhow::Error::msg(format!("Aborted: {reason:?}")))),
	}
}

/// Send `signal` to the process group `pgid`.
/// Returns false when process groups are unsupported on the platform.
#[allow(clippy::missing_const_for_fn, reason = "Dispatches to platform-specific implementation")]
#[must_use]
pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
	if is_protected_pgid(pgid) {
		return false;
	}
	platform_kill_process_group(pgid, signal)
}

/// Whether signalling `pgid` would hit the harness or, for 1 (`kill(-1)`),
/// every permitted process. A predicate of its own so tests can check the guard
/// without sending a signal.
#[allow(clippy::missing_const_for_fn, reason = "Dispatches to platform-specific implementation")]
fn is_protected_pgid(pgid: i32) -> bool {
	pgid <= 1 || is_self_process_group(pgid)
}

#[cfg(unix)]
fn platform_kill_process_group(pgid: i32, signal: i32) -> bool {
	// SAFETY: `kill` takes integer identifiers by value and does not access
	// caller-owned memory. A negative PID is the POSIX process-group form.
	unsafe { libc::kill(-pgid, signal) == 0 }
}

/// Process groups are not exposed on Windows.
#[cfg(not(unix))]
const fn platform_kill_process_group(_pgid: i32, _signal: i32) -> bool {
	false
}

#[cfg(unix)]
fn is_self_process_group(pgid: i32) -> bool {
	// SAFETY: `getpgid(0)` queries the calling process's pgid and does not
	// access caller-owned memory. A return value <= 0 is treated as "unknown",
	// which fails open so the actual signal call decides.
	let self_pgid = unsafe { libc::getpgid(0) };
	self_pgid > 0 && self_pgid == pgid
}

#[cfg(not(unix))]
const fn is_self_process_group(_pgid: i32) -> bool {
	false
}

/// POSIX `SIGTERM` / Windows polite termination sentinel.
pub const TERM_SIGNAL: i32 = 15;

/// POSIX `SIGKILL` / Windows hard-termination sentinel.
pub const KILL_SIGNAL: i32 = 9;

/// A collection of process groups and process trees scheduled for
/// termination together.
///
/// Built incrementally from job records or PTY metadata, then signalled
/// in escalating waves (typically `TERM_SIGNAL` followed by
/// `KILL_SIGNAL` after a grace period). Process-group calls are no-ops
/// on platforms that do not expose process groups.
#[derive(Default)]
pub struct TerminationTargets {
	pgids:     Vec<i32>,
	processes: Vec<Process>,
	seen_pids: HashSet<i32>,
	/// Unix: the targets and every process descended from them, in any group
	/// or session, as of the last wave ([`crate::sys::proc::family`]). The
	/// next wave starts from it, so a member a TERM orphaned (a debugger's
	/// stopped inferior, a `setsid` daemon) still gets the KILL.
	#[cfg(unix)]
	family:    Vec<crate::sys::proc::ProcInfo>,
}

impl TerminationTargets {
	/// Create an empty target set.
	#[must_use]
	pub fn new() -> Self {
		Self::default()
	}

	/// Record a process group id. Duplicates are ignored.
	pub fn add_pgid(&mut self, pgid: i32) {
		if pgid > 0 && !self.pgids.contains(&pgid) {
			self.pgids.push(pgid);
		}
	}

	/// Record a pid. Duplicates are ignored. If the pid is alive, opens
	/// a stable [`Process`] reference so the descendant tree can be
	/// killed even if the original pid is reused later.
	///
	/// Prefer [`add_process`](Self::add_process) when the caller already holds a
	/// [`Process`] captured at spawn time: opening by pid here loses the
	/// original identity if the pid was recycled between the child exiting
	/// and this call.
	pub fn add_pid(&mut self, pid: i32) {
		if self.seen_pids.insert(pid)
			&& let Some(process) = Process::from_pid(pid)
		{
			self.processes.push(process);
		}
	}

	/// Record a pre-pinned [`Process`] handle. Duplicates (by pid) are ignored.
	///
	/// This is the correct entry point when the caller captured the handle at
	/// spawn time — the handle already pins OS-level identity, so no `from_pid`
	/// re-open (and its PID-reuse race) is needed at cancellation time.
	pub fn add_process(&mut self, process: Process) {
		if self.seen_pids.insert(process.pid()) {
			self.processes.push(process);
		}
	}

	/// True when no targets have been recorded.
	#[must_use]
	pub const fn is_empty(&self) -> bool {
		self.pgids.is_empty() && self.processes.is_empty()
	}

	/// Send `signal` to every recorded target. Failures are swallowed:
	/// targets routinely exit between collection and signalling, and
	/// the caller's policy is "best effort".
	///
	/// On Unix each wave first takes the targets' whole family from one scan
	/// of the process table (starting from the previous wave's), then signals
	/// the groups and every member outside them, and continues the stopped
	/// ones; elsewhere it signals each process tree.
	pub fn signal(&mut self, signal: i32) {
		#[cfg(unix)]
		self.refresh_family();
		for &pgid in &self.pgids {
			let _ = kill_process_group(pgid, signal);
		}
		#[cfg(unix)]
		let _ = crate::sys::proc::signal_each(
			self.family.iter().filter(|p| !self.pgids.contains(&p.pgid)),
			signal,
		);
		#[cfg(not(unix))]
		for process in &self.processes {
			let _ = process.signal_tree(signal);
		}
	}

	/// Re-take [`TerminationTargets::family`] from the recorded processes
	/// still running, the members of the recorded groups, and the previous
	/// family.
	#[cfg(unix)]
	fn refresh_family(&mut self) {
		use crate::sys::proc;
		let Ok(table) = proc::list() else {
			return;
		};
		let mut roots: Vec<proc::ProcInfo> = table
			.iter()
			.filter(|p| self.pgids.contains(&p.pgid) && !is_self_process_group(p.pgid))
			.cloned()
			.collect();
		for process in &self.processes {
			// Still running after the scan: its pid named it during the scan.
			if process.status() == ProcessStatus::Running
				&& let Some(p) = table.iter().find(|p| p.pid == process.pid())
			{
				roots.push(p.clone());
			}
		}
		roots.append(&mut self.family);
		self.family = proc::family(&table, &roots);
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The harness pid must be the only protected pid. Including its recorded
	/// parent would be unsafe on Windows: that stale numeric pid can have been
	/// recycled onto the timed-out command, causing cancellation to spare the
	/// hung target and its whole subtree.
	#[test]
	fn host_protected_pids_includes_self() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		assert_eq!(
			host_protected_pids(),
			HashSet::from([self_pid]),
			"only the harness pid may be protected from cancellation sweeps",
		);
	}

	/// Returns once child `pid` has acted on every signal sent to it so far:
	/// it is dead, or it lives and was spared. Stops it and waits (without
	/// reaping) until it is stopped or dead: a pending `SIGKILL` is taken
	/// first and makes the kernel drop a later `SIGSTOP`, so a child that
	/// stops was not killed. The sweep that follows ends it, stopped or not.
	///
	/// The stop goes out once the child runs `program` (or is dead): gVisor
	/// drops a stop signal that lands while the child is still in `execve`.
	#[cfg(target_os = "linux")]
	fn signals_taken(pid: i32, program: &str) {
		let deadline = std::time::Instant::now() + Duration::from_secs(20);
		// Only polling sees the name change: checks 1 ms apart at first, at
		// most 20 ms apart later.
		let mut backoff = crate::testkit::Backoff::new();
		loop {
			let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default();
			if comm.trim_end() == program || child_event(pid, libc::WEXITED, false) {
				break;
			}
			assert!(
				std::time::Instant::now() < deadline,
				"child {pid} never ran {program} in 20 s (comm {comm:?})",
			);
			std::thread::sleep(backoff.pause());
		}
		// SAFETY: plain syscall; `pid` is the test's own unreaped child.
		let rc = unsafe { libc::kill(pid, libc::SIGSTOP) };
		assert_eq!(rc, 0, "SIGSTOP to {pid}: {}", std::io::Error::last_os_error());
		// A thread blocks in `waitid` until the child is stopped or dead.
		let (taken, waited) = std::sync::mpsc::channel();
		std::thread::spawn(move || {
			let _ = taken.send(child_event(pid, libc::WSTOPPED | libc::WEXITED, true));
		});
		match waited.recv_timeout(Duration::from_secs(20)) {
			Ok(true) => {},
			Ok(false) => panic!("waitid on {pid} reported no event while it blocked"),
			Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
				panic!("waitid on {pid} failed (see the helper thread's panic)")
			},
			Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
				panic!("child {pid} neither stopped nor died in 20 s after SIGSTOP")
			},
		}
	}

	/// Whether child `pid` has an event of `kinds` to report, without reaping
	/// it. With `block`, waits until it has one.
	#[cfg(target_os = "linux")]
	fn child_event(pid: i32, kinds: libc::c_int, block: bool) -> bool {
		let now = if block { 0 } else { libc::WNOHANG };
		loop {
			// SAFETY: siginfo_t is plain data, valid zeroed.
			let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
			// SAFETY: `info` is writable; WNOWAIT leaves the child waitable.
			let rc = unsafe {
				libc::waitid(libc::P_PID, pid as libc::id_t, &raw mut info, kinds | now | libc::WNOWAIT)
			};
			if rc == 0 {
				// SAFETY: `info` is a valid siginfo_t; without `block` its pid
				// stays 0 when the child has nothing to report.
				return unsafe { info.si_pid() } != 0;
			}
			let err = std::io::Error::last_os_error();
			assert_eq!(err.kind(), std::io::ErrorKind::Interrupted, "waitid on {pid}: {err}");
		}
	}

	/// Without the Linux stop-and-wait: the old 50 ms, an unchecked margin
	/// for a sent `SIGKILL` to take effect.
	#[cfg(all(unix, not(target_os = "linux")))]
	fn signals_taken(_pid: i32, _program: &str) {
		std::thread::sleep(Duration::from_millis(50));
	}

	/// Regression test for #7452: a cancellation sweep must never signal the
	/// protected host pid, even when it is enumerated as the sweep root (a
	/// root that leads no process group: the sweep signals the group a root
	/// leads whether or not the root is protected). On Windows a recycled pid
	/// can make the harness surface as a false descendant of a just-spawned
	/// child; `TerminateProcess`-ing it killed the whole session with no
	/// `session_exit` record. The observable defense — provable cross-platform
	/// — is that `signal_tree_excluding` leaves a protected pid untouched.
	#[cfg(unix)]
	#[test]
	fn signal_tree_spares_protected_pids() {
		use std::{os::unix::process::CommandExt, process::Command};

		// `signals_taken` stops the child, so it must not share this binary's
		// process group: gVisor before 553528ee (unlike Linux, which hangs up
		// only a group that an exit orphans) hangs up an orphaned group (a
		// `setsid` run's is one) that holds a stopped member whenever any
		// member exits, and that kills this binary. Nor may it lead a group:
		// the sweep signals the group its root leads, protected or not. So it
		// joins a group a second `sleep` leads; with their parent outside it,
		// that group is not orphaned while this binary runs.
		let mut leader = crate::testkit::child::dies_with_this_process(
			Command::new("sleep")
				.arg(crate::testkit::child::LIFETIME.as_secs().to_string())
				.process_group(0),
		)
		.spawn()
		.expect("spawn group leader");
		let leader_pid = i32::try_from(leader.id()).expect("leader pid fits in i32");
		let mut child = crate::testkit::child::dies_with_this_process(
			Command::new("sleep")
				.arg(crate::testkit::child::LIFETIME.as_secs().to_string())
				.process_group(leader_pid),
		)
		.spawn()
		.expect("spawn sleep");
		let child_pid = i32::try_from(child.id()).expect("child pid fits in i32");
		let root = Process::from_pid(child_pid).expect("pin child");

		// Treat the child's pid as protected (standing in for the harness/an
		// ancestor). The sweep must refuse to signal it.
		let protected: HashSet<i32> = HashSet::from([child_pid]);
		let signaled = root.signal_tree_excluding(KILL_SIGNAL, &protected);
		assert_eq!(signaled, 0, "a protected root must never be signalled");

		// The protected process is still alive once it has acted on what the
		// sweep sent it.
		signals_taken(child_pid, "sleep");
		assert_eq!(
			root.status(),
			ProcessStatus::Running,
			"a protected pid must survive a cancellation sweep",
		);

		// With no protection the same sweep reaps it — proves the skip is what
		// spared it, not a dead target.
		let reaped = root.signal_tree_excluding(KILL_SIGNAL, &HashSet::new());
		assert!(reaped >= 1, "an unprotected root must be signalled");
		let _ = child.wait();
		let _ = leader.kill();
		let _ = leader.wait();
	}

	/// Regression test for the #7453 review: pruning a protected node must drop
	/// its whole subtree, not just the exact protected pid. A Windows PID-reuse
	/// false-descendant collects the harness together with the harness's real
	/// children (LSP servers, worker/tool subprocesses); skipping only the host
	/// pid would still terminate those. `pid_in_protected_subtree` walks the
	/// enumerated parent map so any node under a protected pid is excluded.
	#[test]
	fn protected_subtree_is_pruned_not_just_the_pid() {
		// root(1) -> host(2, protected) -> worker(3); root(1) -> real_child(4).
		let parents: HashMap<i32, i32> = HashMap::from([(2, 1), (3, 2), (4, 1)]);
		let protected: HashSet<i32> = HashSet::from([2]);

		assert!(
			pid_in_protected_subtree(2, &protected, &parents),
			"the protected node itself must be excluded",
		);
		assert!(
			pid_in_protected_subtree(3, &protected, &parents),
			"a child collected through the protected node must be excluded too",
		);
		assert!(
			!pid_in_protected_subtree(4, &protected, &parents),
			"a real child of the sweep root must still be signalled",
		);
		assert!(
			!pid_in_protected_subtree(1, &protected, &parents),
			"the sweep root must not be pruned",
		);
	}

	/// Windows keeps the parent pid an orphan recorded, so after its parent
	/// exits the orphan is listed under whichever later process reuses that
	/// pid. The walk must not adopt it: an older process cannot be the child of
	/// a newer one, and a cancellation sweep would otherwise terminate an
	/// unrelated program.
	#[cfg(windows)]
	#[test]
	fn descendant_walk_skips_processes_older_than_their_listed_parent() {
		use std::{process::Command, thread, time::Duration};

		let spawn = || {
			Command::new("ping")
				.args(["-n", &crate::testkit::child::LIFETIME.as_secs().to_string(), "127.0.0.1"])
				.stdout(std::process::Stdio::null())
				.spawn()
				.expect("spawn sleeper")
		};
		let mut older = spawn();
		// Creation times have coarse granularity; keep the two apart.
		thread::sleep(Duration::from_millis(50));
		let mut newer = spawn();
		let (older_pid, newer_pid) = (older.id(), newer.id());
		let pin = |pid: u32| platform::Process::from_pid(i32::try_from(pid).unwrap()).unwrap();

		// A snapshot in which the older process names the newer one as its
		// parent, as it would after its own parent exited and the pid was reused.
		let tree = HashMap::from([(newer_pid, smallvec::SmallVec::from_slice(&[older_pid]))]);
		assert!(
			pin(newer_pid).children_from_tree(&tree).is_empty(),
			"an older process is not a child"
		);

		// The same entry is accepted when the listed child is newer.
		let tree = HashMap::from([(older_pid, smallvec::SmallVec::from_slice(&[newer_pid]))]);
		let children = pin(older_pid).children_from_tree(&tree);
		assert_eq!(
			children
				.iter()
				.map(platform::Process::pid)
				.collect::<Vec<_>>(),
			[i32::try_from(newer_pid).unwrap()]
		);

		let _ = older.kill();
		let _ = newer.kill();
		let _ = older.wait();
		let _ = newer.wait();
	}

	#[test]
	fn executable_name_matches_current_image() {
		let pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let process = Process::from_pid(pid).expect("pin self");
		let image = std::env::current_exe().expect("current executable");
		assert_eq!(
			process.executable_name().as_deref(),
			image.file_name().and_then(std::ffi::OsStr::to_str)
		);
	}

	/// `kill_process_group` is the last line of defense: even if a future
	/// caller manages to feed the harness's own pgid into the signal path,
	/// this wrapper must refuse to deliver the signal.
	/// Checked through the predicate: a regressed guard must not signal the test
	/// run.
	#[cfg(unix)]
	#[test]
	fn protected_pgid_boundary_rejects_own_and_broadcast_groups() {
		// SAFETY: `getpgid(0)` queries the calling process and does not touch
		// caller-owned memory.
		let self_pgid = unsafe { libc::getpgid(0) };
		assert!(self_pgid > 0, "getpgid(0) failed");
		for pgid in [-1, 0, 1, self_pgid] {
			assert!(is_protected_pgid(pgid), "pgid {pgid} must be refused");
		}
	}

	/// Regression test for the macOS `proc_listchildpids` brokenness: on
	/// darwin 25.4+ the kernel returns no entries when a process queries its
	/// own children via that API, so `Process::descendants` produced an empty
	/// list and termination cleanup silently became a no-op. The replacement
	/// path scans `proc_listallpids` and groups by `pbi_ppid`, which actually
	/// works. Linux has always worked via `/proc`.
	#[cfg(unix)]
	#[test]
	fn descendants_includes_freshly_spawned_child() {
		use std::{process::Command, thread, time::Duration};

		let mut child = Command::new("sleep")
			.arg("10")
			.spawn()
			.expect("spawn sleep");
		let child_pid = i32::try_from(child.id()).expect("child pid fits in i32");

		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let harness = Process::from_pid(self_pid).expect("harness Process ref");

		// Allow a few polling iterations so the kernel's process-table query
		// settles on a loaded host. proc_listallpids reflects newly forked pids
		// within milliseconds in practice; 1s is a comfortable upper bound.
		let mut found = false;
		for _ in 0..40 {
			if harness
				.live_descendants()
				.iter()
				.any(|descendant| descendant.pid() == child_pid)
			{
				found = true;
				break;
			}
			thread::sleep(Duration::from_millis(25));
		}

		let _ = child.kill();
		let _ = child.wait();

		assert!(
			found,
			"freshly spawned child pid {child_pid} must appear in `live_descendants` so the \
			 cancellation cleanup can reach it; this regressed on macOS when the walk relied on the \
			 broken `proc_listchildpids`",
		);
	}

	/// `TerminationTargets::add_process` must accept a pre-pinned handle
	/// without going through `Process::from_pid`, so a caller that pinned the
	/// handle at spawn time avoids the PID-reuse race.
	#[cfg(unix)]
	#[test]
	fn add_process_bypasses_from_pid_lookup() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let pinned = Process::from_pid(self_pid).expect("pin self");

		let mut targets = TerminationTargets::new();
		targets.add_process(pinned.clone());
		assert!(!targets.is_empty(), "add_process must record the pinned handle");

		// Adding the same pid again through either entry point must dedupe:
		// otherwise every wave in `terminate_run` would re-signal the same
		// tree N times.
		targets.add_process(pinned);
		targets.add_pid(self_pid);
		assert_eq!(targets.processes.len(), 1, "duplicate pids must be deduped");
	}

	/// `wait_for_exit` on a lone process resolves when it exits, reports a
	/// timeout as `false`, and surfaces cancellation as an abort error.
	#[tokio::test(flavor = "multi_thread")]
	async fn wait_for_exit_resolves_times_out_and_aborts() {
		use std::{process::Command, task::Poll};

		#[cfg(unix)]
		let mut child = crate::testkit::child::dies_with_this_process(
			Command::new("sleep").arg(crate::testkit::child::LIFETIME.as_secs().to_string()),
		)
		.spawn()
		.expect("spawn sleep");
		#[cfg(windows)]
		let mut child = Command::new("ping")
			.args(["-n", &crate::testkit::child::LIFETIME.as_secs().to_string(), "127.0.0.1"])
			.stdout(std::process::Stdio::null())
			.spawn()
			.expect("spawn sleeper");
		let process = Process::from_pid(i32::try_from(child.id()).unwrap()).expect("pin child");

		let waited = process
			.wait_for_exit(Some(Duration::from_millis(100)), CancelToken::default())
			.await
			.expect("bounded wait");
		assert!(!waited, "a running process times out");

		let aborted = process
			.wait_for_exit(None, CancelToken::new(Some(100)))
			.await
			.expect_err("an expired token aborts the wait");
		assert_eq!(aborted.to_string(), "Aborted: Timeout");

		let waiter = process.wait_for_exit(Some(Duration::from_secs(20)), CancelToken::default());
		let mut waiter = std::pin::pin!(waiter);
		// The wait is in flight, on the exit notification, when the child
		// exits.
		let first = std::future::poll_fn(|cx| Poll::Ready(waiter.as_mut().poll(cx))).await;
		assert!(first.is_pending(), "the wait ended before the child exited");
		child.kill().expect("kill child");
		// The wait's own limit is 20 s; the exit resolves it first, or `exited`
		// is false.
		let exited = waiter.await.expect("wait result");
		assert!(exited, "exit resolves the wait");
		let _ = child.wait();
	}

	/// A service's cleanup can start a helper after the descendant snapshot.
	/// The group still needs the hard signal if the service exits first.
	#[cfg(unix)]
	#[tokio::test]
	async fn service_stop_reaps_a_helper_started_by_the_term_handler() {
		use std::{
			io::{BufRead, BufReader},
			os::unix::process::CommandExt,
			process::{Command, Stdio},
		};

		let mut child = Command::new("/bin/sh")
			.args([
				"-c",
				"trap 'sleep 30 >/dev/null & echo $!; exit 0' TERM; echo ready; read -r input",
			])
			.process_group(0)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.spawn()
			.unwrap();
		let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
		assert_eq!(lines.next().unwrap().unwrap(), "ready");
		let leader = Process::from_pid(i32::try_from(child.id()).unwrap()).unwrap();
		let stopped = leader
			.terminate_tree(true, true, 300, 2_000, CancelToken::default())
			.await
			.unwrap();
		let helper = lines.next().unwrap().unwrap().parse().unwrap();
		let survivor = Process::from_pid(helper).filter(|p| p.group_id() == Some(leader.pid()));
		if let Some(p) = &survivor {
			let _ = p.signal(KILL_SIGNAL);
		}
		let _ = child.wait();
		assert!(stopped && survivor.is_none(), "helper {helper} outlived the stop");
	}

	/// What the broker relies on in `start_mark`: the same process pinned
	/// twice has the same mark, and a process known to have started earlier
	/// (this test's parent, and pid 1 where it can be pinned) has another.
	/// Nothing is asserted about two processes started together: on Linux
	/// the mark counts 10 ms clock ticks, and a mark names a process only
	/// with its pid. So the child is started only once a thread started
	/// here is in a later tick than the parent, both read from their `stat`
	/// here: a parent that forked the test binary at once (a wrapper such as
	/// `timeout`) shared the child's tick, and the marks were equal.
	#[cfg(unix)]
	#[test]
	fn start_mark_names_one_process() {
		// SAFETY: getppid has no preconditions.
		let ppid = unsafe { libc::getppid() };
		let parent = Process::from_pid(ppid).expect("pin the test's parent");
		// The test's own reading of both ticks, so the wait ends however the
		// product reads them and the marks below are what is checked.
		#[cfg(target_os = "linux")]
		{
			let parent_ticks = start_ticks_in(&format!("/proc/{ppid}/stat"));
			while std::thread::spawn(|| start_ticks_in("/proc/thread-self/stat"))
				.join()
				.unwrap()
				<= parent_ticks
			{}
		}
		let mut child = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sleep").arg("600"),
		)
		.spawn()
		.expect("spawn sleep");
		let pid = i32::try_from(child.id()).unwrap();
		let (first, again) = (
			Process::from_pid(pid).expect("pin the child"),
			Process::from_pid(pid).expect("pin the child again"),
		);
		let init = Process::from_pid(1);
		let marks = (first.start_mark(), again.start_mark(), parent.start_mark());
		let init_mark = init.as_ref().map(Process::start_mark);
		let _ = child.kill();
		let _ = child.wait();
		let child_mark = marks.0.clone().expect("the child's mark");
		assert_eq!(marks.1.as_deref(), Some(child_mark.as_str()), "one process, one mark");
		let parent_mark = marks.2.expect("the parent's mark");
		assert_ne!(child_mark, parent_mark, "a process started earlier has another mark");
		if let Some(init_mark) = init_mark {
			assert_ne!(init_mark.as_deref(), Some(child_mark.as_str()), "pid 1 has another mark");
		}
		#[cfg(target_os = "linux")]
		{
			let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
			assert!(child_mark.starts_with(&format!("{}:", boot.trim())), "{child_mark}");
		}
	}

	/// The start time in a task's `stat` at `path`: field 22, clock ticks
	/// since boot, the count and the unit of Linux's start mark.
	#[cfg(target_os = "linux")]
	fn start_ticks_in(path: &str) -> u64 {
		let stat = std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{path}: {error}"));
		// Field 3, the state, is the first after the name.
		stat
			.rsplit_once(") ")
			.and_then(|(_, rest)| rest.split(' ').nth(22 - 3)?.parse().ok())
			.unwrap_or_else(|| panic!("{path}: no start time in {stat:?}"))
	}

	/// The boot id is read once per process: once a mark was read, no later
	/// failure to read the boot id (here, no descriptor left) changes the
	/// mark of the same process. And in a process that never read it, a mark
	/// it cannot read is `None`, not another mark. Both run in child test
	/// processes ([`crate::sys::proc::short_of_descriptors`]).
	#[cfg(target_os = "linux")]
	#[test]
	fn a_boot_id_that_cannot_be_read_never_changes_a_mark() {
		use crate::sys::proc::short_of_descriptors;
		let mut child = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sleep").arg("600"),
		)
		.spawn()
		.expect("spawn sleep");
		let probed = [
			"proctree::tests::mark_read_again_with_no_descriptor_left",
			"proctree::tests::mark_never_read_with_no_descriptor_left",
		]
		.map(|test| short_of_descriptors::run(test, child.id()));
		let _ = child.kill();
		let _ = child.wait();
		for probed in probed {
			probed.unwrap();
		}
	}

	/// Run by [`a_boot_id_that_cannot_be_read_never_changes_a_mark`] in a
	/// child process: the mark read with descriptors, then again with none.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run in a child process by a_boot_id_that_cannot_be_read_never_changes_a_mark"]
	fn mark_read_again_with_no_descriptor_left() {
		use crate::sys::proc::short_of_descriptors;
		let Some(pid) = short_of_descriptors::pid() else {
			return;
		};
		let pinned = Process::from_pid(pid).expect("pin the sleep");
		let before = pinned.start_mark().expect("the mark, with descriptors");
		short_of_descriptors::leave_none();
		assert!(
			std::fs::File::open("/proc/sys/kernel/random/boot_id").is_err(),
			"a file still opens"
		);
		assert_eq!(pinned.start_mark().as_deref(), Some(before.as_str()), "the mark changed");
	}

	/// Run by [`a_boot_id_that_cannot_be_read_never_changes_a_mark`] in a
	/// child process that has not read the boot id: with no descriptor left,
	/// the mark cannot be read.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run in a child process by a_boot_id_that_cannot_be_read_never_changes_a_mark"]
	fn mark_never_read_with_no_descriptor_left() {
		use crate::sys::proc::short_of_descriptors;
		let Some(pid) = short_of_descriptors::pid() else {
			return;
		};
		let pinned = Process::from_pid(pid).expect("pin the sleep");
		short_of_descriptors::leave_none();
		assert_eq!(pinned.start_mark(), None, "a mark without the boot id");
	}

	/// Where the system provides no pidfd (`pidfd_open` gives `ENOSYS`
	/// before Linux 5.3, or `EPERM` under a seccomp filter), a process is
	/// pinned by its start time instead of being reported unpinnable: it
	/// opens, `kill_tree` reads its tree whole and kills it, and it then reads
	/// as exited, as with a pidfd.
	#[cfg(target_os = "linux")]
	#[test]
	fn without_a_pidfd_a_process_is_pinned_by_its_start_time() {
		use std::io::BufRead as _;

		platform::NO_PIDFD.set(true);
		// The root `exec`s a second sleep once its child is gone: when the KILL
		// to the child lands first (on a loaded machine), the root does not
		// leave `wait` and exit by itself before its own KILL arrives, so only
		// that KILL ends it.
		let mut root = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("/bin/sh")
				.args(["-c", "sleep 600 & echo $!; wait; exec sleep 600"])
				.stdout(std::process::Stdio::piped()),
		)
		.spawn()
		.unwrap();
		let mut line = String::new();
		std::io::BufReader::new(root.stdout.take().unwrap())
			.read_line(&mut line)
			.unwrap();
		let sleep_pid: i32 = line.trim().parse().unwrap();
		let pinned = Process::from_pid(i32::try_from(root.id()).unwrap()).expect("the root runs");
		let sleep = Process::from_pid(sleep_pid).expect("the sleep runs");
		let killed = pinned.kill_tree(Some(KILL_SIGNAL));
		let status = root.wait().unwrap();
		while sleep.status() == ProcessStatus::Running {
			std::thread::sleep(Duration::from_millis(10));
		}
		platform::NO_PIDFD.set(false);
		assert!(killed >= 2, "{killed}");
		let signal = std::os::unix::process::ExitStatusExt::signal(&status);
		assert_eq!(signal, Some(KILL_SIGNAL), "the root was killed");
		assert_eq!(pinned.status(), ProcessStatus::Exited, "the reaped root reads as exited");
		assert_eq!(sleep.status(), ProcessStatus::Exited, "the sleep was killed");
	}

	/// Starts `sh`, which runs a `sleep 600` and waits for it, then `exec`s
	/// a second `sleep 600`, so that only a KILL of its own ends it. Returns
	/// the `sh` and the first sleep's pid.
	#[cfg(target_os = "linux")]
	fn sh_with_a_sleep() -> (std::process::Child, i32) {
		use std::io::BufRead as _;

		let mut root = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sh")
				.args(["-c", "sleep 600 & echo $!; wait; exec sleep 600"])
				.stdout(std::process::Stdio::piped()),
		)
		.spawn()
		.unwrap();
		let mut line = String::new();
		std::io::BufReader::new(root.stdout.take().unwrap())
			.read_line(&mut line)
			.unwrap();
		(root, line.trim().parse().unwrap())
	}

	/// gVisor answers a listing of `/proc/<pid>/task` with `ENOENT` from the
	/// moment the process's leader thread exits, while the process, and so
	/// its pidfd, runs on until its last thread exits
	/// (`fsimpl/proc/subtasks.go`, `kernel/pidfd.go`). The walk found none
	/// of the process's children then, so a kill left them running. Here
	/// the root's thread list gives that answer while the root runs: the
	/// walk finds the root's child by its parent, so `kill_tree` kills both.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_thread_list_gone_from_proc_finds_the_children_by_their_parent() {
		let (mut root, sleep_pid) = sh_with_a_sleep();
		let root_pid = i32::try_from(root.id()).unwrap();
		let pinned = Process::from_pid(root_pid).expect("pin the root");
		let sleep = Process::from_pid(sleep_pid).expect("pin the sleep");
		platform::FAIL_THREAD_LISTS.set(vec![(root_pid, libc::ENOENT)]);
		let killed = pinned.kill_tree(Some(KILL_SIGNAL));
		platform::FAIL_THREAD_LISTS.take();
		if killed != 2 {
			let _ = sleep.signal(KILL_SIGNAL);
		}
		let status = root.wait().unwrap();
		assert_eq!(killed, 2, "the root and its sleep");
		let signal = std::os::unix::process::ExitStatusExt::signal(&status);
		assert_eq!(signal, Some(KILL_SIGNAL), "the root was killed");
		while sleep.status() == ProcessStatus::Running {
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// The variable that lets [`a_thread_that_forked_a_sleep`] run.
	#[cfg(target_os = "linux")]
	const FORKING_THREAD: &str = "PI_SHELL_TEST_FORKING_THREAD";

	/// A child is listed in the `children` file of the thread that forked
	/// it. When that thread exits between the thread list and the read of
	/// its file, the kernel gives its children to another thread of the
	/// process, whose file the walk may have read already: the walk then
	/// missed the child, and reported a whole tree. Here the root is a test
	/// process whose second thread forked a `sleep`, and the read of that
	/// thread's file fails as when the thread has exited. The walk finds
	/// the sleep by its parent, so `kill_tree` kills both.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_thread_that_left_before_its_children_were_read_loses_no_child() {
		use std::io::BufRead as _;

		let mut root = crate::testkit::child::dies_with_this_process(
			std::process::Command::new(std::env::current_exe().unwrap())
				.args([
					"--exact",
					"proctree::tests::a_thread_that_forked_a_sleep",
					"--ignored",
					"--nocapture",
					"--test-threads=1",
				])
				.env(FORKING_THREAD, "1")
				.stdout(std::process::Stdio::piped()),
		)
		.spawn()
		.unwrap();
		// The harness writes `test <name> ... ` before the test runs, so the
		// helper's words follow it on the same line.
		let forked = std::io::BufReader::new(root.stdout.take().unwrap())
			.lines()
			.map(Result::unwrap)
			.find_map(|line| {
				let (tid, sleep) = line.split_once("FORKED ")?.1.split_once(' ')?;
				Some((tid.parse::<i32>().unwrap(), sleep.parse::<i32>().unwrap()))
			});
		let (tid, sleep_pid) = forked.expect("the root's thread forked a sleep");
		let root_pid = i32::try_from(root.id()).unwrap();
		let pinned = Process::from_pid(root_pid).expect("pin the root");
		let sleep = Process::from_pid(sleep_pid).expect("pin the sleep");
		platform::FAIL_CHILDREN_READS.set(vec![(tid, libc::ENOENT)]);
		let killed = pinned.kill_tree(Some(KILL_SIGNAL));
		platform::FAIL_CHILDREN_READS.take();
		if killed != 2 {
			let _ = sleep.signal(KILL_SIGNAL);
		}
		let status = root.wait().unwrap();
		assert_eq!(killed, 2, "the root and its sleep");
		let signal = std::os::unix::process::ExitStatusExt::signal(&status);
		assert_eq!(signal, Some(KILL_SIGNAL), "the root was killed");
		while sleep.status() == ProcessStatus::Running {
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// Run in a child process by
	/// [`a_thread_that_left_before_its_children_were_read_loses_no_child`]:
	/// a second thread forks a long-lived sleep, prints its own thread id
	/// and the sleep's pid, and waits for the sleep; the first thread waits
	/// past the runner's bound, unless the process is killed first.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "spawned by a_thread_that_left_before_its_children_were_read_loses_no_child"]
	fn a_thread_that_forked_a_sleep() {
		if std::env::var_os(FORKING_THREAD).is_none() {
			return;
		}
		std::thread::spawn(|| {
			let mut sleep = std::process::Command::new("sleep")
				.arg(crate::testkit::child::LIFETIME.as_secs().to_string())
				.stdout(std::process::Stdio::null())
				.spawn()
				.unwrap();
			// SAFETY: gettid takes no arguments.
			let tid = unsafe { libc::gettid() };
			println!("FORKED {tid} {}", sleep.id());
			let _ = sleep.wait();
		});
		std::thread::sleep(crate::testkit::child::LIFETIME);
	}

	/// The state letter of `pid`'s main thread: `T` once it has stopped.
	#[cfg(target_os = "linux")]
	fn thread_state(pid: i32) -> Option<char> {
		let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
		let stat = String::from_utf8_lossy(&stat);
		stat[stat.rfind(')')? + 1..].trim_start().chars().next()
	}

	/// Whether this system shows signal masks (`SigBlk` in
	/// `/proc/<pid>/status`); gVisor does not, and the walk steps no process
	/// there.
	#[cfg(target_os = "linux")]
	fn masks_shown() -> bool {
		std::fs::read_to_string("/proc/self/status").is_ok_and(|status| status.contains("\nSigBlk:"))
	}

	/// Set by a [`spawn_term_blocker`] root's SIGCONT handler, in the root's
	/// own copy of this process's memory.
	#[cfg(target_os = "linux")]
	static CONTINUED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

	#[cfg(target_os = "linux")]
	extern "C" fn on_continued(_: libc::c_int) {
		CONTINUED.store(true, std::sync::atomic::Ordering::SeqCst);
	}

	/// What a [`spawn_term_blocker`] root waits for before it forks.
	#[cfg(target_os = "linux")]
	#[derive(Clone, Copy)]
	enum BeforeFork {
		/// To be continued from a stop, as a wave's step continues it; it
		/// spins until then.
		Continued,
		/// A pending SIGTERM, polled every millisecond.
		TermPending,
		/// That many milliseconds asleep in the kernel, with no SIGCONT
		/// handler: a handler would end the sleep at each step's resume, and
		/// the remaining time it sleeps again would leave out the time stopped.
		Sleep(i64),
	}

	/// Forks a root, in a process group of its own, that blocks SIGTERM and
	/// then waits as `before_fork` says. Then it forks `/bin/sleep 1000`,
	/// writes that child's pid to the returned pipe, unblocks SIGTERM when
	/// `unblock`, and waits for the child. Returns once the root has blocked
	/// SIGTERM (and set its SIGCONT handler, for `Continued`). Only
	/// async-signal-safe calls run after the fork: the test process has other
	/// threads.
	#[cfg(target_os = "linux")]
	fn spawn_term_blocker(before_fork: BeforeFork, unblock: bool) -> (i32, std::os::fd::OwnedFd) {
		use std::{ffi::CStr, os::fd::FromRawFd, ptr, sync::atomic::Ordering};

		const SLEEP: &CStr = c"/bin/sleep";
		let argv = [SLEEP.as_ptr(), c"1000".as_ptr(), ptr::null()];
		let mut pipe = [0; 2];
		let mut ready = [0; 2];
		// SAFETY: each array has room for the two descriptors pipe2 writes.
		unsafe {
			assert_eq!(libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC), 0, "pipe");
			assert_eq!(libc::pipe2(ready.as_mut_ptr(), libc::O_CLOEXEC), 0, "ready pipe");
		}
		// SAFETY: the child runs only async-signal-safe calls on memory made
		// before the fork, and leaves by `execv` or `_exit`.
		let root = unsafe { libc::fork() };
		assert!(root >= 0, "fork the root");
		if root == 0 {
			// SAFETY: as above; every pointer names a live local of this frame.
			unsafe {
				// The walk stops no process of the caller's group.
				libc::setpgid(0, 0);
				// A handler the test process installed would run in this copy.
				libc::signal(libc::SIGTERM, libc::SIG_DFL);
				let mut term: libc::sigset_t = std::mem::zeroed();
				libc::sigemptyset(&raw mut term);
				libc::sigaddset(&raw mut term, libc::SIGTERM);
				libc::sigprocmask(libc::SIG_BLOCK, &raw const term, ptr::null_mut());
				if matches!(before_fork, BeforeFork::Continued) {
					let mut action: libc::sigaction = std::mem::zeroed();
					action.sa_sigaction =
						on_continued as extern "C" fn(libc::c_int) as libc::sighandler_t;
					libc::sigemptyset(&raw mut action.sa_mask);
					libc::sigaction(libc::SIGCONT, &raw const action, ptr::null_mut());
				}
				libc::write(ready[1], [1u8].as_ptr().cast(), 1);
				libc::close(ready[1]);
				match before_fork {
					BeforeFork::TermPending => loop {
						let mut pending: libc::sigset_t = std::mem::zeroed();
						libc::sigpending(&raw mut pending);
						if libc::sigismember(&raw const pending, libc::SIGTERM) == 1 {
							break;
						}
						let tick = libc::timespec { tv_sec: 0, tv_nsec: 1_000_000 };
						libc::nanosleep(&raw const tick, ptr::null_mut());
					},
					BeforeFork::Continued => {
						while !CONTINUED.load(Ordering::SeqCst) {
							std::hint::spin_loop();
						}
					},
					BeforeFork::Sleep(ms) => {
						let left =
							libc::timespec { tv_sec: ms / 1000, tv_nsec: (ms % 1000) * 1_000_000 };
						libc::nanosleep(&raw const left, ptr::null_mut());
					},
				}
				let child = libc::fork();
				if child == 0 {
					let mut none: libc::sigset_t = std::mem::zeroed();
					libc::sigemptyset(&raw mut none);
					libc::sigprocmask(libc::SIG_SETMASK, &raw const none, ptr::null_mut());
					libc::execv(SLEEP.as_ptr(), argv.as_ptr());
					libc::_exit(127);
				}
				libc::write(pipe[1], (&raw const child).cast(), size_of::<libc::pid_t>());
				if unblock {
					libc::sigprocmask(libc::SIG_UNBLOCK, &raw const term, ptr::null_mut());
				}
				let mut status = 0;
				libc::waitpid(child, &raw mut status, 0);
				libc::_exit(0);
			}
		}
		let mut byte = 0u8;
		// SAFETY: the write ends are this process's own descriptors, closed
		// once; `byte` has room for the one byte read. The read returns at
		// the root's write, or at 0 if the root ended first.
		let got = unsafe {
			libc::close(pipe[1]);
			libc::close(ready[1]);
			let got = libc::read(ready[0], (&raw mut byte).cast(), 1);
			libc::close(ready[0]);
			got
		};
		assert_eq!(got, 1, "the root blocked SIGTERM");
		// SAFETY: the read end is this process's own descriptor, owned from here.
		(root, unsafe { std::os::fd::OwnedFd::from_raw_fd(pipe[0]) })
	}

	/// The child pid a [`spawn_term_blocker`] root wrote, once the root has
	/// ended, and whether that child still runs; it is killed if so. Reaps
	/// the root.
	#[cfg(target_os = "linux")]
	fn reap_term_blocker(root: i32, pipe: &std::os::fd::OwnedFd) -> bool {
		use std::os::fd::AsRawFd;

		let mut status = 0;
		// SAFETY: `root` is this process's child, and `status` outlives the call.
		unsafe { libc::waitpid(root, &raw mut status, 0) };
		let mut child: libc::pid_t = 0;
		// SAFETY: `child` has room for the bytes read.
		let read =
			unsafe { libc::read(pipe.as_raw_fd(), (&raw mut child).cast(), size_of::<libc::pid_t>()) };
		assert_eq!(
			usize::try_from(read).ok(),
			Some(size_of::<libc::pid_t>()),
			"the root forked its child"
		);
		let child = Process::from_pid(child);
		let runs = child
			.as_ref()
			.is_some_and(|child| child.status() == ProcessStatus::Running);
		if let Some(child) = &child {
			let _ = child.signal(KILL_SIGNAL);
		}
		runs
	}

	/// Kills process group `.0` on drop, so a failing test leaves none of
	/// its processes running.
	#[cfg(target_os = "linux")]
	struct GroupGuard(i32);

	#[cfg(target_os = "linux")]
	impl Drop for GroupGuard {
		fn drop(&mut self) {
			// SAFETY: kill takes scalars; the group is the test root's own.
			unsafe { libc::kill(-self.0, libc::SIGKILL) };
		}
	}

	/// Waits, up to 10 s, until `done` holds; panics naming `what` otherwise.
	#[cfg(target_os = "linux")]
	fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		while !done() {
			assert!(std::time::Instant::now() < deadline, "timed out waiting until {what}");
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	}

	/// Reaps `child`, waiting up to 10 s for it to end, then kills and reaps
	/// it: a test whose tree survived fails, it does not hang.
	#[cfg(target_os = "linux")]
	fn reap(child: &mut std::process::Child) -> std::process::ExitStatus {
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		loop {
			if let Some(status) = child.try_wait().expect("poll the root") {
				return status;
			}
			if std::time::Instant::now() >= deadline {
				let _ = child.kill();
				return child.wait().expect("reap the killed root");
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	}

	/// A process stopped while it blocks the polite signal runs on once
	/// resumed, until it unblocks the signal, and can fork on the way: dash
	/// blocks every signal around each vfork. A child forked there was read
	/// by no walk, and outlived the termination once its parent died of the
	/// signal. This root blocks the signal and forks only once a step has
	/// continued it, so only a walk that steps it reads that child. Where no
	/// masks are shown (gVisor) the walk steps nothing, and this is a stated
	/// limit.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_steps_a_process_that_blocks_the_signal() {
		if !masks_shown() {
			eprintln!("no signal masks shown here: the walk steps no process");
			return;
		}
		let (root, pipe) = spawn_term_blocker(BeforeFork::Continued, true);
		let _guard = GroupGuard(root);
		let process = Process::from_pid(root).expect("pin the root");
		let exited = process
			.terminate_tree(false, false, 1000, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let outlived = reap_term_blocker(root, &pipe);
		assert!(exited, "the root must be gone");
		assert!(!outlived, "the child forked while the signal was blocked outlived the termination");
	}

	/// A process that blocks the signal and sleeps 50 ms before it forks is
	/// stepped through its sleep, which spends at most 50 ms of the 100 ms
	/// each process may be stepped for, so the child it then forks is read
	/// with it. The time it then waits for a CPU, however long a loaded
	/// machine makes it, spends none.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_steps_a_process_through_a_sleep_before_its_fork() {
		if !masks_shown() {
			eprintln!("no signal masks shown here: the walk steps no process");
			return;
		}
		let (root, pipe) = spawn_term_blocker(BeforeFork::Sleep(50), true);
		let _guard = GroupGuard(root);
		let process = Process::from_pid(root).expect("pin the root");
		let exited = process
			.terminate_tree(false, false, 1000, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let outlived = reap_term_blocker(root, &pipe);
		assert!(exited, "the root must be gone");
		assert!(
			!outlived,
			"the child forked after a 50 ms sleep with the signal blocked outlived the termination"
		);
	}

	/// A TERM handler that forks while its process keeps running: the hard
	/// wave stops and reads the tree again, so its KILL reaches that child.
	/// The hard wave's walk starts once the handler has written its child's
	/// pid: the shell runs the handler only after its foreground `sleep`
	/// ends, which a loaded machine can put past the grace period, and a root
	/// killed before its handler forked would leave nothing to test.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_kills_a_child_a_term_handler_forks() {
		use std::{
			io::{BufRead, BufReader},
			os::{fd::AsRawFd, unix::process::CommandExt},
			process::{Command, Stdio},
		};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "trap 'sleep 1000 >/dev/null & echo $!' TERM; while :; do sleep 0.01; done"])
			.stdout(Stdio::piped())
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the root runs its loop", || !process.children().is_empty());
		let written = root.stdout.as_ref().expect("root stdout").as_raw_fd();
		wave_hook::set_before(
			root_pid,
			KILL_SIGNAL,
			Box::new(move || {
				let mut ready = libc::pollfd { fd: written, events: libc::POLLIN, revents: 0 };
				// SAFETY: `ready` is one initialized pollfd; its descriptor is
				// the root's stdout read end, which the test holds open until
				// the termination returns. It turns readable at the handler's
				// write of its child's pid, or hangs up if the root ends first.
				while unsafe { libc::poll(&raw mut ready, 1, -1) } < 0
					&& std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR)
				{}
			}),
		);

		let exited = process
			.terminate_tree(false, false, 300, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let mut line = String::new();
		BufReader::new(root.stdout.take().expect("root stdout"))
			.read_line(&mut line)
			.expect("read the handler's child");
		let child = Process::from_pid(line.trim().parse().expect("the handler forked its child"));
		let outlived = child
			.as_ref()
			.is_some_and(|child| child.status() == ProcessStatus::Running);
		if let Some(child) = &child {
			let _ = child.signal(KILL_SIGNAL);
		}
		assert!(exited, "the tree must be gone");
		assert!(!outlived, "the child the TERM handler forked outlived the termination");
	}

	/// A process that blocks TERM for good, as one that reads it through a
	/// signalfd does, and forks once a TERM is pending: its stepping ends
	/// once its step budget is spent, the TERM stays pending, and the hard
	/// wave stops and reads the tree again, so its KILL reaches the child.
	/// The hard wave's walk starts once the root has forked: a loaded machine
	/// may run it only after the grace period, and a root killed before it
	/// forked would leave nothing to test.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_kills_a_child_forked_by_a_process_that_blocks_term() {
		use std::os::fd::AsRawFd;

		let (root, pipe) = spawn_term_blocker(BeforeFork::TermPending, false);
		let _guard = GroupGuard(root);
		let process = Process::from_pid(root).expect("pin the root");
		let forked = pipe.as_raw_fd();
		wave_hook::set_before(
			root,
			KILL_SIGNAL,
			Box::new(move || {
				let mut ready = libc::pollfd { fd: forked, events: libc::POLLIN, revents: 0 };
				// SAFETY: `ready` is one initialized pollfd; its descriptor is
				// the pipe's read end, which the test holds open until the
				// termination returns. It turns readable at the root's write
				// of its child's pid, or hangs up if the root ends first.
				while unsafe { libc::poll(&raw mut ready, 1, -1) } < 0
					&& std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR)
				{}
			}),
		);
		let exited = process
			.terminate_tree(false, false, 300, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let outlived = reap_term_blocker(root, &pipe);
		assert!(exited, "the tree must be gone");
		assert!(!outlived, "the child forked once the TERM was pending outlived the termination");
	}

	/// A child the root forks after a wave has read the tree, but before the
	/// root is signalled, outlived the termination: the root died of the
	/// signal, the child moved to init, and no later walk could reach it. The
	/// hook asks the root to fork in exactly that gap, then waits until it has
	/// forked or reads stopped; no such child may be left running.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_leaves_no_child_forked_after_the_walk() {
		use std::{
			io::Write,
			os::unix::process::CommandExt,
			process::{Command, Stdio},
			sync::{Arc, Mutex},
		};

		// The root forks a long-lived child only once it reads a line.
		let mut root = Command::new("/bin/sh")
			.args(["-c", "read line; sleep 1000 & wait"])
			.stdin(Stdio::piped())
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let process = Process::from_pid(root_pid).expect("pin the root");
		let _guard = GroupGuard(root_pid);
		let mut stdin = root.stdin.take().expect("root stdin");
		let forked = Arc::new(Mutex::new(None::<Process>));
		{
			let forked = Arc::clone(&forked);
			let watched = process.clone();
			wave_hook::set(
				root_pid,
				Box::new(move || {
					stdin.write_all(b"\n").expect("ask the root to fork");
					// The root either forks, as it still runs, or reads stopped.
					let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
					while std::time::Instant::now() < deadline {
						if let Some(child) = watched.children().into_iter().next() {
							*forked.lock().expect("forked child") = Some(child);
							return;
						}
						if thread_state(root_pid) == Some('T') {
							return;
						}
						std::thread::yield_now();
					}
				}),
			);
		}

		let exited = process
			.terminate_tree(false, false, 1000, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let child = forked.lock().expect("forked child").take();
		let outlived = child
			.as_ref()
			.is_some_and(|child| child.status() == ProcessStatus::Running);
		if let Some(child) = &child {
			let _ = child.signal(KILL_SIGNAL);
		}
		assert!(exited, "the root must be gone");
		assert!(!outlived, "the child the root forked after the walk outlived the termination");
	}

	/// A wave resumes the processes it stopped, so one that handles the signal
	/// runs its handler at once, instead of waiting stopped for the hard
	/// wave's kill.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_resumes_the_processes_it_stopped() {
		use std::{
			os::unix::process::{CommandExt, ExitStatusExt},
			process::Command,
		};

		// `wait` returns as soon as a trapped signal arrives, so the trap runs
		// once the shell may run at all.
		let mut root = Command::new("/bin/sh")
			.args(["-c", "trap 'exit 7' TERM; sleep 1000 & wait"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the root forked its sleep", || !process.children().is_empty());

		// The grace period only bounds a failure: the trap ends the root at once.
		let exited = process
			.terminate_tree(false, false, 30_000, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let status = reap(&mut root);
		assert!(exited, "the tree must be gone");
		assert_eq!(
			(status.code(), status.signal()),
			(Some(7), None),
			"the root must run its TERM trap, not die of the hard wave's kill",
		);
	}

	/// Kills the pinned processes on drop, so a failing test leaves none of
	/// them running.
	#[cfg(target_os = "linux")]
	struct KillOnDrop(Vec<Process>);

	#[cfg(target_os = "linux")]
	impl Drop for KillOnDrop {
		fn drop(&mut self) {
			for process in &self.0 {
				let _ = process.signal(KILL_SIGNAL);
			}
		}
	}

	/// The command name of `pid` (`/proc/<pid>/comm`), empty when unreadable.
	#[cfg(target_os = "linux")]
	fn comm(pid: i32) -> String {
		std::fs::read(format!("/proc/{pid}/comm"))
			.map_or_else(|_| String::new(), |name| String::from_utf8_lossy(&name).trim().to_string())
	}

	/// The live (not zombie) processes of process group `pgid`, after giving
	/// killed ones up to 2 s to be reaped by whoever adopted them.
	#[cfg(target_os = "linux")]
	fn live_group_members(pgid: i32) -> Vec<i32> {
		let read = || -> Vec<i32> {
			std::fs::read_dir("/proc")
				.into_iter()
				.flatten()
				.flatten()
				.filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
				.filter(|pid| {
					let Ok(stat) = std::fs::read(format!("/proc/{pid}/stat")) else {
						return false;
					};
					let stat = String::from_utf8_lossy(&stat);
					let Some(end) = stat.rfind(')') else {
						return false;
					};
					let fields: Vec<&str> = stat[end + 1..].split_whitespace().collect();
					fields.get(2).and_then(|group| group.parse().ok()) == Some(pgid)
						&& !matches!(fields.first(), Some(&("Z" | "X")))
				})
				.collect()
		};
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
		loop {
			let left = read();
			if left.is_empty() || std::time::Instant::now() >= deadline {
				return left;
			}
			std::thread::sleep(std::time::Duration::from_millis(10));
		}
	}

	/// The walk stops no process of the caller's own process group: on gVisor
	/// before google/gvisor 553528ee a stopped member brings SIGHUP to every
	/// member, the caller included, as another member is reaped. The hook
	/// looks at the tree between the walk and the signal.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_stops_no_process_of_the_callers_group() {
		use std::{
			process::Command,
			sync::{Arc, Mutex},
		};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "sleep 1000 & wait"])
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the root forked its sleep", || !process.children().is_empty());
		let child = process.children().remove(0);
		let _guard = KillOnDrop(vec![process.clone(), child.clone()]);
		let child_pid = child.pid();
		let states = Arc::new(Mutex::new(Vec::new()));
		{
			let states = Arc::clone(&states);
			wave_hook::set(
				root_pid,
				Box::new(move || {
					states
						.lock()
						.expect("states")
						.extend([thread_state(root_pid), thread_state(child_pid)]);
				}),
			);
		}

		let exited = process
			.terminate_tree(false, false, 1000, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let states = states.lock().expect("states").clone();
		assert!(exited, "the tree must be gone");
		assert!(!states.is_empty(), "the wave ran its hook");
		assert!(
			!states.contains(&Some('T')),
			"a process of the caller's group was stopped: {states:?}"
		);
	}

	/// Each level of the walk waits until the processes it stopped have
	/// stopped before it reads their children: one still running when its
	/// children are read could fork once more. A root that spins in user
	/// space, in a process group of its own, reads stopped when the wave's
	/// signal goes out, however long a loaded machine keeps it waiting for a
	/// CPU after the stop is sent: the runnable bound of 5 s is never reached.
	/// Under load the root can also sit asleep in the kernel when the walk
	/// looks (a page fault waiting for its page, in `D`). The walk promises
	/// such a process 100 ms, then reads it as it runs, so the test accepts a
	/// root that has not stopped only when the walk's wait on it ended at that
	/// blocked bound, as the walk's counters at the signal show.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_waits_until_the_tree_has_stopped() {
		use std::{
			os::unix::process::CommandExt,
			process::Command,
			sync::{Arc, Mutex},
		};

		use wave_hook::{Event, events};

		for run in 0..20 {
			let mut root = Command::new("/bin/sh")
				.args(["-c", "while :; do :; done"])
				.process_group(0)
				.spawn()
				.expect("spawn the root");
			let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
			let _guard = GroupGuard(root_pid);
			let process = Process::from_pid(root_pid).expect("pin the root");
			// A reused pid keeps the counts of an earlier run: count from here.
			let before = (events(root_pid, Event::Bound), events(root_pid, Event::BlockedBound));
			let seen = Arc::new(Mutex::new(None));
			{
				let seen = Arc::clone(&seen);
				wave_hook::set(
					root_pid,
					Box::new(move || {
						*seen.lock().expect("seen") = Some((
							thread_state(root_pid),
							events(root_pid, Event::Bound) - before.0,
							events(root_pid, Event::BlockedBound) - before.1,
						));
					}),
				);
			}
			let exited = process
				.terminate_tree(false, false, 1000, 5000, CancelToken::default())
				.await
				.expect("terminate");
			let _ = reap(&mut root);
			let (state, runnable_bound, blocked_bound) =
				(*seen.lock().expect("seen")).expect("the polite wave ran the hook");
			assert!(exited, "run {run}: the root must be gone");
			assert_eq!(
				runnable_bound, 0,
				"run {run}: the walk read the root as it ran once its runnable bound had passed"
			);
			assert!(
				state == Some('T') || blocked_bound > 0,
				"run {run}: the root was read in state {state:?} before it had stopped, and the \
				 walk's wait on it did not end at the blocked bound ({})",
				wave_hook::wait_ends(root_pid)
			);
		}
	}

	/// A call whose cancellation has already fired still sends both waves,
	/// and leaves nothing stopped: the tree ends of the TERM, or of the KILL
	/// that follows it at once.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_sends_the_polite_wave_when_already_cancelled() {
		use std::{os::unix::process::CommandExt, process::Command};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "sleep 1000 & wait"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the root forked its sleep", || !process.children().is_empty());
		let child = process.children().remove(0);

		let cancelled = CancelToken::with_timeout(Some(Duration::ZERO));
		let result = process
			.terminate_tree(false, false, 1000, 5000, cancelled)
			.await;
		let _ = reap(&mut root);
		wait_until("the sleep ends of the TERM", || child.status() != ProcessStatus::Running);
		assert!(result.is_err(), "the cancelled call reports its cancellation");
	}

	/// A token that fires during the grace period ends the grace wait, and
	/// the hard wave goes out at once: a child that ignores TERM is killed,
	/// and the call reports its cancellation. Before, the cancelled grace wait
	/// returned before the hard wave, and that child outlived the
	/// termination. The token fires from the hook right after the polite
	/// wave's TERM, so the grace wait is the first to see it; the grace period
	/// is 60 s, and the child must be gone within the 10 s the test waits.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_token_that_fires_in_the_grace_period_still_sends_the_kill() {
		use std::{os::unix::process::CommandExt, process::Command};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "(trap '' TERM; exec sleep 1000) & wait"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the root forked its TERM-ignoring sleep", || {
			process.children().first().is_some_and(|child| {
				child
					.args()
					.first()
					.is_some_and(|arg| arg.ends_with("sleep"))
			})
		});
		let child = process.children().remove(0);
		let _child_guard = KillOnDrop(vec![child.clone()]);

		let mut token = CancelToken::default();
		let abort = token.emplace_abort_token();
		wave_hook::set_after(
			root_pid,
			TERM_SIGNAL,
			Box::new(move || abort.abort(crate::cancel::AbortReason::Signal)),
		);
		let result = process
			.terminate_tree(false, false, 60_000, 5000, token)
			.await;
		let _ = reap(&mut root);
		assert!(result.is_err(), "the cancelled call reports its cancellation");
		wait_until("the TERM-ignoring sleep ends of the hard wave's KILL", || {
			child.status() != ProcessStatus::Running
		});
	}

	/// A process the scheduler never runs reads as runnable at every look
	/// (the test makes this one so). The walk waits for it up to the runnable
	/// bound, then reads it as it runs and goes on: the TERM is sent and the
	/// call returns. Without the bound the polite walk never ended, and no
	/// signal was sent.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_reads_a_process_that_never_stops_once_its_bound_has_passed() {
		use std::{
			os::unix::process::{CommandExt, ExitStatusExt},
			process::Command,
		};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "exec sleep 1000"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wave_hook::set_runnable(root_pid);
		let exited = process
			.terminate_tree(false, false, 10_000, 5000, CancelToken::default())
			.await
			.expect("terminate");
		wave_hook::clear_runnable(root_pid);
		let status = reap(&mut root);
		assert!(
			wave_hook::events(root_pid, wave_hook::Event::Bound) >= 1,
			"the polite walk's wait did not end at the runnable bound"
		);
		assert_eq!(
			status.signal(),
			Some(TERM_SIGNAL),
			"the root did not die of the polite wave's TERM"
		);
		assert!(exited, "the root must be gone");
	}

	/// A call whose cancellation fires ends the walk's waits at once, even for
	/// a process that reads as runnable at every look, and still signals what
	/// the walk read: before, the walk waited for such a process for ever,
	/// whatever the call's token said. Once with a token that fired before
	/// the call, once with one that fires during the walk's wait, which no
	/// bound can end first (the bound counts from the walk's first look);
	/// and, where masks are shown, with a root that blocks TERM, which a
	/// cancelled walk does not step.
	///
	/// That the polite wave went out is read from the hook the walk runs once
	/// it has sent that wave's signal, not from how the root died: a
	/// cancelled call gives it no grace, so the hard wave's KILL follows at
	/// once and reaches a root that would have died of the TERM. Which of the
	/// two ends it is a race, and the test asserts only that it is dead of
	/// one of them.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_fired_token_ends_the_walks_waits_and_the_term_is_still_sent() {
		use std::{
			os::unix::process::{CommandExt, ExitStatusExt},
			process::Command,
			sync::{
				Arc,
				atomic::{AtomicBool, Ordering},
			},
		};

		for fires_after in [Duration::ZERO, Duration::from_millis(500)] {
			let mut root = Command::new("/bin/sh")
				.args(["-c", "exec sleep 1000"])
				.process_group(0)
				.spawn()
				.expect("spawn the root");
			let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
			let _guard = GroupGuard(root_pid);
			let process = Process::from_pid(root_pid).expect("pin the root");
			let polite = Arc::new(AtomicBool::new(false));
			{
				let polite = Arc::clone(&polite);
				wave_hook::set_after(
					root_pid,
					TERM_SIGNAL,
					Box::new(move || polite.store(true, Ordering::SeqCst)),
				);
			}
			wave_hook::set_runnable(root_pid);
			let token = CancelToken::with_timeout(Some(fires_after));
			let result = process
				.terminate_tree(false, false, 1000, 5000, token)
				.await;
			wave_hook::clear_runnable(root_pid);
			let status = reap(&mut root);
			assert!(result.is_err(), "{fires_after:?}: the cancelled call reports its cancellation");
			assert!(
				polite.load(Ordering::SeqCst),
				"{fires_after:?}: the polite wave's TERM was never sent"
			);
			assert!(
				wave_hook::events(root_pid, wave_hook::Event::Cancelled) >= 1,
				"{fires_after:?}: the token did not end the walk's wait"
			);
			assert_eq!(
				wave_hook::events(root_pid, wave_hook::Event::Bound),
				0,
				"{fires_after:?}: the bound, not the token, ended the walk's wait"
			);
			assert!(
				matches!(status.signal(), Some(TERM_SIGNAL | KILL_SIGNAL)),
				"{fires_after:?}: the root died of neither wave: {status:?}"
			);
		}
		if !masks_shown() {
			eprintln!("no signal masks shown here: the walk steps no process");
			return;
		}
		let (root, _pipe) = spawn_term_blocker(BeforeFork::Sleep(1_000_000), false);
		let _guard = GroupGuard(root);
		let process = Process::from_pid(root).expect("pin the root");
		wave_hook::set_runnable(root);
		let token = CancelToken::with_timeout(Some(Duration::ZERO));
		let result = process
			.terminate_tree(false, false, 1000, 5000, token)
			.await;
		wave_hook::clear_runnable(root);
		// SAFETY: kill takes scalars; the root is this process's child.
		unsafe { libc::kill(root, libc::SIGKILL) };
		let _ = reap_pid(root);
		assert!(result.is_err(), "the cancelled call reports its cancellation");
		assert!(
			wave_hook::events(root, wave_hook::Event::Cancelled) >= 1,
			"the token did not end the walk's wait"
		);
		assert_eq!(wave_hook::steps(root), 0, "a cancelled walk stepped the root");
	}

	/// The steps of a process that blocks the wave's signal and reads as
	/// runnable at every look end at their wall bound: such a process spends
	/// none of its step budget, and its steps never ended. Its TERM stays
	/// blocked, and the hard wave's KILL ends it; the hard wave reads it as
	/// it is.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_ends_the_steps_of_a_process_that_never_runs_at_their_bound() {
		if !masks_shown() {
			eprintln!("no signal masks shown here: the walk steps no process");
			return;
		}
		let (root, _pipe) = spawn_term_blocker(BeforeFork::Sleep(1_000_000), false);
		let _guard = GroupGuard(root);
		let process = Process::from_pid(root).expect("pin the root");
		wave_hook::set_runnable(root);
		wave_hook::set_before(root, KILL_SIGNAL, Box::new(move || wave_hook::clear_runnable(root)));
		let exited = process
			.terminate_tree(false, false, 200, 5000, CancelToken::default())
			.await
			.expect("terminate");
		wave_hook::clear_runnable(root);
		let status = reap_pid(root);
		assert!(wave_hook::steps(root) > 0, "the root was not stepped");
		assert_eq!(
			wave_hook::events(root, wave_hook::Event::StepBound),
			1,
			"the root's steps did not end at their wall bound"
		);
		assert!(exited, "the root must be gone");
		assert!(
			libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == KILL_SIGNAL,
			"the hard wave's KILL did not end the root: status {status:#x}"
		);
	}

	/// The hard wave signals every process the polite wave signalled that
	/// still runs. A child that ignores TERM outlives its parent's TERM and
	/// moves to init, where no walk from the root reaches it.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_kills_a_term_ignoring_child_its_parent_left() {
		use std::{os::unix::process::CommandExt, process::Command};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "(trap '' TERM; exec sleep 1000) & wait"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		// It has set its trap once it runs sleep.
		wait_until("the child runs sleep", || {
			process
				.children()
				.first()
				.is_some_and(|child| comm(child.pid()) == "sleep")
		});
		let child = process.children().remove(0);

		let exited = process
			.terminate_tree(false, false, 200, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let outlived = child.status() == ProcessStatus::Running;
		assert!(exited, "the tree must be gone");
		assert!(!outlived, "the TERM-ignoring child outlived the termination once its parent died");
	}

	/// A child that was stopped before the walk, and ignores TERM, is neither
	/// resumed by the walk nor left running: the hard wave kills it.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_kills_a_stopped_child_its_parent_left() {
		use std::{os::unix::process::CommandExt, process::Command};

		// The subshell ignores TERM and becomes a shell that stops itself
		// (an ignored signal stays ignored across exec); continued, it would
		// run sleep with TERM still ignored.
		let mut root = Command::new("/bin/sh")
			.args(["-c", "(trap '' TERM; exec sh -c 'kill -STOP $$; exec sleep 1000') & wait"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the child stopped itself", || {
			process
				.children()
				.first()
				.is_some_and(|child| thread_state(child.pid()) == Some('T'))
		});
		let child = process.children().remove(0);

		let exited = process
			.terminate_tree(false, false, 200, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let outlived = child.status() == ProcessStatus::Running;
		assert!(exited, "the tree must be gone");
		assert!(!outlived, "the stopped child outlived the termination once its parent died");
	}

	/// The processes of process group `pgid` and their command names, read
	/// once.
	#[cfg(target_os = "linux")]
	fn group_members_now(pgid: i32) -> Vec<(i32, String)> {
		std::fs::read_dir("/proc")
			.into_iter()
			.flatten()
			.flatten()
			.filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
			// SAFETY: getpgid takes a scalar; a pid that ended reads -1.
			.filter(|pid| unsafe { libc::getpgid(*pid) } == pgid)
			.map(|pid| (pid, comm(pid)))
			.collect()
	}

	/// In group mode, a process of the group that left the tree before the
	/// walk (its parent exited, so it moved to init) and ignores TERM is
	/// ended through the group: the grace wait lasts while the group holds a
	/// live member, and the hard wave's group KILL reaches it.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_ends_a_member_that_left_the_tree() {
		use std::{os::unix::process::CommandExt, process::Command};

		// The subshell forks a TERM-ignoring sleep and exits, so the sleep
		// moves to init, out of the tree but still in the root's group; the
		// root then runs a plain sleep, which dies of the polite wave's TERM.
		let mut root = Command::new("/bin/sh")
			.args(["-c", "( (trap '' TERM; exec sleep 1000) & ); exec sleep 1000"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		let mut member = 0;
		// The member runs sleep once its trap is set, and has left the tree
		// once the root has no child.
		wait_until("a TERM-ignoring member left the tree", || {
			let others: Vec<(i32, String)> = group_members_now(root_pid)
				.into_iter()
				.filter(|(pid, _)| *pid != root_pid)
				.collect();
			if comm(root_pid) == "sleep"
				&& process.children().is_empty()
				&& let [(pid, name)] = &others[..]
				&& name == "sleep"
			{
				member = *pid;
				return true;
			}
			false
		});
		let member = Process::from_pid(member).expect("pin the member");

		let exited = process
			.terminate_tree(true, false, 200, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let outlived = member.status() == ProcessStatus::Running;
		assert!(exited, "the group must be gone");
		assert!(!outlived, "the member that left the tree outlived the termination");
	}

	/// In group mode, the hard wave's wait sends the group its KILL again
	/// while a member is left. The helper joins the group right after the
	/// hard wave's KILL, as a stand-in for a process that signal missed as it
	/// was forked (seen under gVisor; Linux does not let a group signal miss
	/// a concurrent fork).
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_ends_a_member_that_joins_after_the_kill() {
		ends_a_member_that_joins_after_the_kill(false, false).await;
	}

	/// The same with a member whose name is not UTF-8: the group wait's scan
	/// must count it as a member. A scan that took it for no member would
	/// read the group as empty, stop sending the KILL, and return `true`
	/// while it runs.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_ends_a_non_utf8_named_member_that_joins_after_the_kill() {
		ends_a_member_that_joins_after_the_kill(true, false).await;
	}

	/// The same when the hard wait's first look finds the late member with a
	/// scan that takes longer than the whole hard timeout (as one of a large
	/// process table can): the KILL is still sent to the group again. The
	/// root has ended before the wait, so that first look is a scan; with the
	/// KILL sent again only on a tick after a sleep, a first look that used up
	/// the bound left no tick, and the member ran on.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_ends_a_late_member_its_hard_waits_first_slow_scan_finds() {
		ends_a_member_that_joins_after_the_kill(false, true).await;
	}

	/// Spawns `sleep 1000` as the leader of a process group of its own and
	/// pins it.
	#[cfg(target_os = "linux")]
	fn spawn_sleep_in_own_group() -> (std::process::Child, Process) {
		use std::{os::unix::process::CommandExt, process::Command};

		let child = Command::new("sleep")
			.arg("1000")
			.process_group(0)
			.spawn()
			.expect("spawn sleep");
		let process =
			Process::from_pid(i32::try_from(child.id()).expect("pid fits in i32")).expect("pin sleep");
		(child, process)
	}

	/// Waits up to `patience` for `child` to end; its exit status, if it did.
	#[cfg(target_os = "linux")]
	fn ended_within(
		child: &mut std::process::Child,
		patience: std::time::Duration,
	) -> Option<std::process::ExitStatus> {
		let since = std::time::Instant::now();
		loop {
			if let Some(status) = child.try_wait().expect("poll the child") {
				return Some(status);
			}
			if since.elapsed() >= patience {
				return None;
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	}

	/// A hard wait with a positive timeout looks at the group at least once,
	/// and sends the group its KILL again when a member is left, also when a
	/// tracked process still reads as running at the first look and that
	/// look uses the whole bound: here the root has ended, and the look reads
	/// 100,000 ended handles before the one tracked process that still runs,
	/// against a 1 ms bound, as a large tree or a stalled scheduler would. At
	/// 9ae88b95 every positive timeout took one tick, and each tick looked at
	/// the group; with only the deadline, a first look that used up the
	/// bound ran no tick and never looked at the group, so an untracked
	/// member that joined after the KILL ran on.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_positive_hard_wait_looks_at_the_group_when_its_first_look_uses_the_bound() {
		use std::os::unix::process::ExitStatusExt;

		let bound = std::time::Duration::from_millis(1);
		let (mut root, root_process) = spawn_sleep_in_own_group();
		let _root_group = GroupGuard(root_process.pid());
		// SAFETY: kill takes scalars; the root is this process's own child.
		unsafe { libc::kill(root_process.pid(), libc::SIGKILL) };
		wait_until("the root ends", || thread_state(root_process.pid()) == Some('Z'));
		let (mut tracked, tracked_process) = spawn_sleep_in_own_group();
		let _tracked_group = GroupGuard(tracked_process.pid());
		let (mut member, member_process) = spawn_sleep_in_own_group();
		let _member_group = GroupGuard(member_process.pid());
		let mut descendants = vec![root_process.clone(); 100_000];
		descendants.push(tracked_process.clone());
		let look = std::time::Instant::now();
		let ended = tree_ended(&root_process, &descendants);
		let look = look.elapsed();
		assert!(!ended && look > bound, "the premise: a first look of {look:?} sees a running tree");

		let exited = wait_for_exit(
			&root_process,
			&descendants,
			Some(GroupWait { pgid: member_process.pid(), resend: Some(KILL_SIGNAL) }),
			Some(bound),
			CancelToken::default(),
		)
		.await
		.expect("wait");
		let member_status = ended_within(&mut member, std::time::Duration::from_secs(2));
		let _ = member.kill();
		let _ = reap(&mut member);
		let _ = tracked.kill();
		let _ = reap(&mut tracked);
		let _ = reap(&mut root);
		assert!(!exited, "a tracked process still runs: the tree is not gone");
		assert_eq!(
			member_status.and_then(|status| status.signal()),
			Some(libc::SIGKILL),
			"the group's member got no KILL: the wait never looked at the group"
		);
	}

	/// A hard wait with a zero timeout only looks: it sends the group no
	/// signal, as at 9ae88b95, though a member is left.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_zero_hard_wait_sends_the_group_no_signal() {
		let (mut root, root_process) = spawn_sleep_in_own_group();
		let _root_group = GroupGuard(root_process.pid());
		// SAFETY: kill takes scalars; the root is this process's own child.
		unsafe { libc::kill(root_process.pid(), libc::SIGKILL) };
		wait_until("the root ends", || thread_state(root_process.pid()) == Some('Z'));
		let (mut member, member_process) = spawn_sleep_in_own_group();
		let _member_group = GroupGuard(member_process.pid());

		let exited = wait_for_exit(
			&root_process,
			&[],
			Some(GroupWait { pgid: member_process.pid(), resend: Some(KILL_SIGNAL) }),
			Some(std::time::Duration::ZERO),
			CancelToken::default(),
		)
		.await
		.expect("wait");
		let member_status = ended_within(&mut member, std::time::Duration::from_millis(500));
		let _ = member.kill();
		let _ = reap(&mut member);
		let _ = reap(&mut root);
		assert!(!exited, "the group holds a live member: it is not gone");
		assert!(member_status.is_none(), "a zero timeout signalled the group: {member_status:?}");
	}

	/// The group scan counts a live member whose name is not UTF-8, here the
	/// only process of its group.
	#[cfg(target_os = "linux")]
	#[test]
	fn the_group_scan_counts_a_non_utf8_named_member() {
		let named = spawn_non_utf8_named(true, NonUtf8Term::Default);
		let _named = ChildGuard(named);
		assert_eq!(
			platform::group_has_live_member(named),
			Some(true),
			"a live member whose name is not UTF-8 did not count"
		);
	}

	/// A seccomp program that gives `getpgid` of `pid` the action `action` and
	/// lets every other call through.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn getpgid_program(pid: i32, action: u32) -> [libc::sock_filter; 8] {
		#[cfg(target_arch = "x86_64")]
		const ARCH: u32 = 0xc000_003e; // AUDIT_ARCH_X86_64
		#[cfg(target_arch = "aarch64")]
		const ARCH: u32 = 0xc000_00b7; // AUDIT_ARCH_AARCH64
		let statement = |code: u32, k: u32| libc::sock_filter {
			code: u16::try_from(code).unwrap(),
			jt: 0,
			jf: 0,
			k,
		};
		let load = |at: usize| {
			statement(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, u32::try_from(at).unwrap())
		};
		// Equal to `k`: on to the next instruction. Anything else: over `skip`.
		let unless = |k: u32, skip: u8| libc::sock_filter {
			jf: skip,
			..statement(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, k)
		};
		let low_word = if cfg!(target_endian = "big") { 4 } else { 0 };
		[
			load(std::mem::offset_of!(libc::seccomp_data, arch)),
			unless(ARCH, 5),
			load(std::mem::offset_of!(libc::seccomp_data, nr)),
			unless(u32::try_from(libc::SYS_getpgid).unwrap(), 3),
			load(std::mem::offset_of!(libc::seccomp_data, args) + low_word),
			unless(u32::try_from(pid).unwrap(), 1),
			statement(libc::BPF_RET | libc::BPF_K, action),
			statement(libc::BPF_RET | libc::BPF_K, libc::SECCOMP_RET_ALLOW),
		]
	}

	/// Puts a seccomp filter on the calling thread, and on it alone, that
	/// answers `getpgid` of `pid` with `errno` and lets every other call
	/// through, as a sandbox's system call filter may answer for a process it
	/// hides. An `errno` of 0 (`SECCOMP_RET_ERRNO | 0`) makes the call return
	/// 0 in place of the group. The filter lasts as long as the thread, so the
	/// caller runs this on a thread of its own. It then checks that the filter
	/// took: `getpgid` of `pid` gives the filter's answer, and that of this
	/// process still works.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn answer_getpgid_on_this_thread(pid: i32, errno: libc::c_int) {
		let mut program =
			getpgid_program(pid, libc::SECCOMP_RET_ERRNO | u32::try_from(errno).unwrap());
		let filter = libc::sock_fprog {
			len:    u16::try_from(program.len()).unwrap(),
			filter: program.as_mut_ptr(),
		};
		// SAFETY: `no_new_privs` and a filter for this thread alone, from a
		// program the kernel copies and that outlives the call.
		unsafe {
			assert_eq!(
				libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0),
				0,
				"no_new_privs: {}",
				std::io::Error::last_os_error()
			);
			assert_eq!(
				libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &raw const filter),
				0,
				"the seccomp filter: {}",
				std::io::Error::last_os_error()
			);
		}
		// SAFETY: getpgid takes a scalar and reads no caller memory.
		let answer = unsafe { libc::getpgid(pid) };
		if errno == 0 {
			assert_eq!(answer, 0, "the filter does not make getpgid of {pid} return 0");
		} else {
			assert_eq!(
				(answer, std::io::Error::last_os_error().raw_os_error()),
				(-1, Some(errno)),
				"the filter does not refuse getpgid of {pid}"
			);
		}
		// SAFETY: as above.
		assert!(unsafe { libc::getpgid(0) } > 0, "the filter answers getpgid of this process too");
	}

	/// Whether this process runs under gVisor: the release uname(2) gives
	/// ends in `-gvisor`, as pi-vfs's `on_gvisor` reads it.
	#[cfg(target_os = "linux")]
	fn on_gvisor() -> bool {
		let mut name = std::mem::MaybeUninit::<libc::utsname>::uninit();
		// SAFETY: uname fills the struct it is handed, which outlives the call.
		if unsafe { libc::uname(name.as_mut_ptr()) } != 0 {
			return false;
		}
		// SAFETY: uname succeeded, so it filled the struct.
		let name = unsafe { name.assume_init() };
		// SAFETY: uname's `release` is a NUL-terminated string in the struct.
		let release = unsafe { std::ffi::CStr::from_ptr(name.release.as_ptr()) };
		release.to_bytes().ends_with(b"-gvisor")
	}

	/// Puts `program` on the calling thread, and on it alone, with
	/// `SECCOMP_FILTER_FLAG_NEW_LISTENER`: the supervisor's descriptor, or
	/// the errno of the refusal.
	#[cfg(target_os = "linux")]
	fn filter_with_a_listener(
		program: &mut [libc::sock_filter],
	) -> Result<std::os::fd::OwnedFd, libc::c_int> {
		use std::os::fd::FromRawFd;

		let filter = libc::sock_fprog {
			len:    u16::try_from(program.len()).unwrap(),
			filter: program.as_mut_ptr(),
		};
		// SAFETY: `no_new_privs` and a filter for this thread alone, from a
		// program the kernel copies and that outlives the call.
		unsafe {
			assert_eq!(
				libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0),
				0,
				"no_new_privs: {}",
				std::io::Error::last_os_error()
			);
			let fd = libc::syscall(
				libc::SYS_seccomp,
				libc::SECCOMP_SET_MODE_FILTER,
				libc::SECCOMP_FILTER_FLAG_NEW_LISTENER,
				&raw const filter,
			);
			if fd < 0 {
				return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0));
			}
			// SAFETY: the call returned a new descriptor, owned from here on.
			Ok(std::os::fd::OwnedFd::from_raw_fd(i32::try_from(fd).unwrap()))
		}
	}

	/// Whether a supervisor row can run here: this kernel accepts
	/// `SECCOMP_FILTER_FLAG_NEW_LISTENER`, tried on a thread of its own.
	/// gVisor refuses it with `EINVAL` (release 20261116.0, the gate's): there,
	/// and only there, `test` writes the gate's skip line and does not run.
	/// Any other refusal, and `EINVAL` where [`on_gvisor`] is false, fails the
	/// test, so a skip cannot hide a kernel that lost the flag.
	#[cfg(target_os = "linux")]
	fn user_notification_runs_here(test: &str) -> bool {
		let refused = std::thread::spawn(|| {
			let mut program = [libc::sock_filter {
				code: u16::try_from(libc::BPF_RET | libc::BPF_K).unwrap(),
				jt:   0,
				jf:   0,
				k:    libc::SECCOMP_RET_ALLOW,
			}];
			filter_with_a_listener(&mut program).err()
		})
		.join()
		.expect("the thread that tries the flag");
		match refused {
			None => true,
			Some(libc::EINVAL) if on_gvisor() => {
				use std::io::Write as _;
				// Past libtest's capture, where the gate reads it.
				let _ = writeln!(
					std::io::stderr(),
					"NOT-RUN {test}: gVisor refuses SECCOMP_FILTER_FLAG_NEW_LISTENER (EINVAL), so no \
					 supervisor can answer a call"
				);
				false
			},
			Some(errno) => panic!(
				"SECCOMP_FILTER_FLAG_NEW_LISTENER is refused off gVisor: {}",
				std::io::Error::from_raw_os_error(errno)
			),
		}
	}

	/// Puts a seccomp filter on the calling thread, and on it alone, that
	/// passes `getpgid` of `pid` to a supervisor (`SECCOMP_RET_USER_NOTIF`)
	/// and lets every other call through. The supervisor answers each such
	/// call with `group`, as a sandbox's supervisor may answer for a process
	/// it maps. It is a thread started before the filter, so it does not
	/// carry the filter: once the calling thread has ended, no thread has the
	/// filter, the listener hangs up, and the supervisor ends and closes it.
	/// The filter lasts as long as the thread, so the caller runs this on a
	/// thread of its own, in a row that [`user_notification_runs_here`]
	/// allows. It then checks that the filter took: `getpgid` of `pid` gives
	/// `group`, and that of this process still works. Returns the
	/// supervisor's thread.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn answer_getpgid_through_a_supervisor(pid: i32, group: i32) -> std::thread::JoinHandle<()> {
		let (hand_over, handed) = std::sync::mpsc::channel::<std::os::fd::OwnedFd>();
		let supervisor = std::thread::spawn(move || {
			if let Ok(listener) = handed.recv() {
				supervise(&listener, group);
			}
		});
		let mut program = getpgid_program(pid, libc::SECCOMP_RET_USER_NOTIF);
		let listener = filter_with_a_listener(&mut program).unwrap_or_else(|errno| {
			panic!("the seccomp filter: {}", std::io::Error::from_raw_os_error(errno))
		});
		hand_over
			.send(listener)
			.expect("the supervisor waits for its descriptor");
		// SAFETY: getpgid takes a scalar and reads no caller memory.
		let answer = unsafe { libc::getpgid(pid) };
		assert_eq!(answer, group, "the supervisor does not answer getpgid of {pid}");
		// SAFETY: as above.
		assert!(unsafe { libc::getpgid(0) } > 0, "the filter answers getpgid of this process too");
		supervisor
	}

	/// The supervisor's loop: answers each call the filter passes to
	/// `listener` with `group`, until the listener hangs up (no thread has
	/// the filter any more). It also ends when it cannot receive or answer a
	/// call for any reason but a signal or a caller that went away: its
	/// thread then closes the listener, so the waiting call fails (`ENOSYS`)
	/// and its row with it, in place of waiting for ever.
	#[cfg(target_os = "linux")]
	fn supervise(listener: &std::os::fd::OwnedFd, group: i32) {
		use std::os::fd::AsRawFd;

		let errno = || std::io::Error::last_os_error().raw_os_error();
		loop {
			let mut ready =
				libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 };
			// SAFETY: one pollfd that outlives the call.
			if unsafe { libc::poll(&raw mut ready, 1, -1) } < 0 {
				if errno() == Some(libc::EINTR) {
					continue;
				}
				return;
			}
			// POLLHUP alone: no thread has the filter any more.
			if ready.revents & libc::POLLIN == 0 {
				return;
			}
			// SAFETY: the kernel wants the request zeroed; all zeroes is a
			// valid `seccomp_notif`.
			let mut request: libc::seccomp_notif = unsafe { std::mem::zeroed() };
			// SAFETY: the request outlives the call.
			if unsafe {
				libc::ioctl(listener.as_raw_fd(), libc::SECCOMP_IOCTL_NOTIF_RECV, &raw mut request)
			} != 0
			{
				match errno() {
					// The caller is gone, or a signal came: wait for the next
					// call.
					Some(libc::ENOENT | libc::EINTR) => continue,
					// Any other refusal comes again at once: stop.
					_ => return,
				}
			}
			let mut response = libc::seccomp_notif_resp {
				id:    request.id,
				val:   i64::from(group),
				error: 0,
				flags: 0,
			};
			// SAFETY: the response outlives each call.
			while unsafe {
				libc::ioctl(listener.as_raw_fd(), libc::SECCOMP_IOCTL_NOTIF_SEND, &raw mut response)
			} != 0
			{
				match errno() {
					// A signal interrupted the reply, and the caller still
					// waits for it: send it again.
					Some(libc::EINTR) => {},
					// The caller went away in between: nothing waits.
					Some(libc::ENOENT) => break,
					// Any other refusal leaves the caller waiting: stop.
					_ => return,
				}
			}
		}
	}

	/// A positive group other than `pgid`: this test process's own.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn another_group(pgid: i32) -> i32 {
		// SAFETY: getpgid takes a scalar and reads no caller memory.
		let own = unsafe { libc::getpgid(0) };
		assert!(own > 0 && own != pgid, "this process's group {own} is not another positive group");
		own
	}

	/// The group scan of a group whose one member, a live `sleep`, has its
	/// `getpgid` answered by the filter that `answer` puts on the scanning
	/// thread, given the member's pid. The member's stat file and signal 0
	/// still reach it.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn scan_with_getpgid_answered(answer: impl FnOnce(i32) + Send + 'static) -> Option<bool> {
		let (mut member, member_process) = spawn_sleep_in_own_group();
		let _member_group = GroupGuard(member_process.pid());
		let pgid = member_process.pid();
		let counted = std::thread::spawn(move || {
			answer(pgid);
			platform::group_has_live_member(pgid)
		})
		.join()
		.expect("the scanning thread");
		let _ = member.kill();
		let _ = reap(&mut member);
		counted
	}

	/// The group scan counts a live member whose `getpgid` a seccomp filter
	/// answers with `ESRCH`, the answer for a process that has ended: the
	/// stat file says the member runs. At 6da98ac6 the scan read `ESRCH` as
	/// gone without reading the stat file, and found the group empty.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn the_group_scan_counts_a_live_member_whose_getpgid_answers_esrch() {
		assert_eq!(
			scan_with_getpgid_answered(|pid| answer_getpgid_on_this_thread(pid, libc::ESRCH)),
			Some(true),
			"a live member whose getpgid answers ESRCH did not count"
		);
	}

	/// The group scan counts a live member whose `getpgid` a seccomp filter
	/// makes return 0 (`SECCOMP_RET_ERRNO | 0`): no group, not another one.
	/// At 6da98ac6, and with a fallback for refusals alone, the scan read the
	/// 0 as another group, skipped the member, and found the group empty.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn the_group_scan_counts_a_live_member_whose_getpgid_answers_zero() {
		assert_eq!(
			scan_with_getpgid_answered(|pid| answer_getpgid_on_this_thread(pid, 0)),
			Some(true),
			"a live member whose getpgid returns 0 did not count"
		);
	}

	/// [`the_group_scan_counts_a_live_member_whose_getpgid_answers_esrch`]'s
	/// control: with `EPERM` the scan reads the stat file, as it did at
	/// 6da98ac6 too, and counts the member.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn the_group_scan_counts_a_live_member_whose_getpgid_answers_eperm() {
		assert_eq!(
			scan_with_getpgid_answered(|pid| answer_getpgid_on_this_thread(pid, libc::EPERM)),
			Some(true),
			"a live member whose getpgid answers EPERM did not count"
		);
	}

	/// The group scan counts a live member whose `getpgid` a supervisor
	/// (`SECCOMP_RET_USER_NOTIF`) answers with another positive group: on a
	/// thread with a filter no answer is taken as given. At 35a80edc the
	/// scan passed over every positive answer, and found the group empty.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn the_group_scan_counts_a_live_member_whose_getpgid_a_supervisor_answers_with_another_group() {
		if !user_notification_runs_here(
			"the_group_scan_counts_a_live_member_whose_getpgid_a_supervisor_answers_with_another_group",
		) {
			return;
		}
		let mut other = 0;
		let counted = scan_with_getpgid_answered(|pid| {
			answer_getpgid_through_a_supervisor(pid, another_group(pid));
		});
		if counted != Some(true) {
			other = another_group(0);
		}
		assert_eq!(
			counted,
			Some(true),
			"a live member whose getpgid a supervisor answers with group {other} did not count"
		);
	}

	/// A hard wait whose root has ended, and whose group's one member, a live
	/// `sleep`, has its `getpgid` answered by the filter that `answer` puts
	/// on the waiting thread: only the group scan can find the member. It
	/// must send the KILL again, and confirm the exit once the member has
	/// died of it. The wait's bound, 300 s, leaves room for its scans: with
	/// the filter on the thread, each one reads every process's stat file
	/// (4.5 s to 10.3 s for 20,900 to 22,600 processes at a load of 690 to
	/// 730). At a bound of 10 s rows like these ran past it at a load of 900
	/// to 1,200, and at 60 s at a load of 2,550 to 2,750, with the other
	/// filter rows scanning beside them. A wait that finds the group gone
	/// returns at once, so the bound costs a passing run nothing.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn a_hard_wait_kills_a_live_member_whose_getpgid_is_answered(
		answer: impl FnOnce(i32) + Send + 'static,
	) {
		use std::os::unix::process::ExitStatusExt;

		let (mut root, root_process) = spawn_sleep_in_own_group();
		let _root_group = GroupGuard(root_process.pid());
		// SAFETY: kill takes scalars; the root is this process's own child.
		unsafe { libc::kill(root_process.pid(), libc::SIGKILL) };
		wait_until("the root ends", || thread_state(root_process.pid()) == Some('Z'));
		let (mut member, member_process) = spawn_sleep_in_own_group();
		let _member_group = GroupGuard(member_process.pid());
		let pgid = member_process.pid();
		// The wait runs on a thread of its own, the only one the filter binds.
		let exited = std::thread::spawn(move || {
			answer(pgid);
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_time()
				.build()
				.expect("a runtime for the wait");
			runtime.block_on(wait_for_exit(
				&root_process,
				&[],
				Some(GroupWait { pgid, resend: Some(KILL_SIGNAL) }),
				Some(std::time::Duration::from_secs(300)),
				CancelToken::default(),
			))
		})
		.join()
		.expect("the waiting thread")
		.expect("wait");
		let member_status = ended_within(&mut member, std::time::Duration::from_secs(2));
		let _ = member.kill();
		let _ = reap(&mut member);
		let _ = reap(&mut root);
		assert_eq!(
			member_status.and_then(|status| status.signal()),
			Some(libc::SIGKILL),
			"the member got no KILL: the wait read it as gone"
		);
		assert!(exited, "the member died of the KILL, so the group is gone");
	}

	/// [`a_hard_wait_kills_a_live_member_whose_getpgid_is_answered`] with
	/// `ESRCH`. At 6da98ac6 the scan read the member as gone: the wait
	/// confirmed the exit at its first look, sent no KILL, and left the
	/// member running.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_hard_wait_kills_a_live_member_whose_getpgid_answers_esrch() {
		a_hard_wait_kills_a_live_member_whose_getpgid_is_answered(|pid| {
			answer_getpgid_on_this_thread(pid, libc::ESRCH);
		});
	}

	/// [`a_hard_wait_kills_a_live_member_whose_getpgid_is_answered`] with a 0
	/// answer. At 6da98ac6, and with a fallback for refusals alone, the scan
	/// read the member as in another group, and the wait left it running.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_hard_wait_kills_a_live_member_whose_getpgid_answers_zero() {
		a_hard_wait_kills_a_live_member_whose_getpgid_is_answered(|pid| {
			answer_getpgid_on_this_thread(pid, 0);
		});
	}

	/// [`a_hard_wait_kills_a_live_member_whose_getpgid_is_answered`] with a
	/// supervisor that answers with another positive group. At 35a80edc the
	/// scan passed over the member, and the wait left it running.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_hard_wait_kills_a_live_member_whose_getpgid_a_supervisor_answers_with_another_group() {
		if !user_notification_runs_here(
			"a_hard_wait_kills_a_live_member_whose_getpgid_a_supervisor_answers_with_another_group",
		) {
			return;
		}
		a_hard_wait_kills_a_live_member_whose_getpgid_is_answered(|pid| {
			answer_getpgid_through_a_supervisor(pid, another_group(pid));
		});
	}

	/// [`platform::getpgid_answers_are_the_kernels`] reads the calling
	/// thread's own state: it holds on a thread with no seccomp filter and no
	/// tracer, and fails once a seccomp filter is on the thread, so no
	/// `getpgid` answer is then taken as given.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn getpgid_answers_are_taken_as_given_only_on_a_thread_with_no_filter() {
		let (mut child, process) = spawn_sleep_in_own_group();
		let _group = GroupGuard(process.pid());
		let pid = process.pid();
		let (unfiltered, before, after) = std::thread::spawn(move || {
			// This thread's state, read apart from the code under test.
			let status =
				std::fs::read_to_string("/proc/thread-self/status").expect("/proc/thread-self/status");
			let field = |name: &str| {
				status
					.lines()
					.map(|line| line.split_once(':').unwrap_or((line, "")))
					.find(|(key, _)| *key == name)
					.map_or_else(
						|| panic!("{name} in /proc/thread-self/status"),
						|(_, value)| value.trim().to_owned(),
					)
			};
			let unfiltered = field("Seccomp") == "0" && field("TracerPid") == "0";
			let before = platform::getpgid_answers_are_the_kernels();
			answer_getpgid_on_this_thread(pid, libc::ESRCH);
			(unfiltered, before, platform::getpgid_answers_are_the_kernels())
		})
		.join()
		.expect("the filtered thread");
		let _ = child.kill();
		let _ = reap(&mut child);
		assert_eq!(before, unfiltered, "a thread with no filter and no tracer of its own");
		assert!(!after, "a thread with a seccomp filter took the getpgid answers as given");
	}

	/// A seccomp filter that comes after the scan's first status read (here
	/// [`proc_read_fault::trust_first`] stands for one that another thread puts
	/// on with `SECCOMP_FILTER_FLAG_TSYNC`) has the scan read the stat file of
	/// each process it passed over, here the member whose `getpgid` the
	/// filter answers with `answer`: the read after the last process sees the
	/// filter, so the member counts.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	fn a_filter_that_comes_during_the_scan_has_its_answers_read(
		answer: impl FnOnce(i32) + Send + 'static,
	) {
		let (mut member, process) = spawn_sleep_in_own_group();
		let _group = GroupGuard(process.pid());
		let pgid = process.pid();
		let _trust = proc_read_fault::trust_first(pgid);
		let found = std::thread::spawn(move || {
			answer(pgid);
			platform::group_has_live_member(pgid)
		})
		.join()
		.expect("the scanning thread");
		let _ = member.kill();
		let _ = reap(&mut member);
		assert_eq!(
			found,
			Some(true),
			"an answer taken as given before the filter showed was not read again"
		);
	}

	/// [`a_filter_that_comes_during_the_scan_has_its_answers_read`] with a 0
	/// answer (`SECCOMP_RET_ERRNO | 0`).
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_filter_that_comes_during_the_scan_has_its_zero_answers_read() {
		a_filter_that_comes_during_the_scan_has_its_answers_read(|pid| {
			answer_getpgid_on_this_thread(pid, 0);
		});
	}

	/// [`a_filter_that_comes_during_the_scan_has_its_answers_read`] with a
	/// supervisor that answers with another positive group. At 35a80edc the
	/// read after the last process rechecked only the 0 answers.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_filter_that_comes_during_the_scan_has_its_positive_answers_read() {
		if !user_notification_runs_here(
			"a_filter_that_comes_during_the_scan_has_its_positive_answers_read",
		) {
			return;
		}
		a_filter_that_comes_during_the_scan_has_its_answers_read(|pid| {
			answer_getpgid_through_a_supervisor(pid, another_group(pid));
		});
	}

	/// gVisor writes a thread's name into its status file as it is, so a name
	/// that holds a newline can write a `Seccomp: 0` or `TracerPid: 0` line
	/// before the kernel's own (Linux escapes the newline).
	/// [`platform::no_filter_and_no_tracer`] reads the last line of each
	/// field, the kernel's.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_field_line_that_a_thread_name_writes_is_not_taken_for_the_kernels() {
		let status = |name: &str, tracer: &str, seccomp: &str| {
			[
				format!("Name:\t{name}"),
				"Umask:\t0022".to_owned(),
				"State:\tR (running)".to_owned(),
				format!("TracerPid:\t{tracer}"),
				"Uid:\t1000\t1000\t1000\t1000".to_owned(),
				format!("Seccomp:\t{seccomp}"),
				"Seccomp_filters:\t1".to_owned(),
			]
			.join("\n")
		};
		assert!(
			platform::no_filter_and_no_tracer(&status("omp", "0", "0")),
			"the control: a status with no filter and no tracer"
		);
		assert!(
			!platform::no_filter_and_no_tracer(&status("x\nSeccomp:\t0", "0", "2")),
			"a Seccomp line that the name wrote was taken for the kernel's, which says the thread \
			 has a filter"
		);
		assert!(
			!platform::no_filter_and_no_tracer(&status("x\nTracerPid:\t0", "4242", "0")),
			"a TracerPid line that the name wrote was taken for the kernel's, which says the thread \
			 has a tracer"
		);
	}

	/// The same on a real thread: one with a seccomp filter, whose name
	/// writes `Seccomp: 0` on a line of its own. Linux escapes the newline in
	/// the name and gVisor does not, so this row can fail only on gVisor.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_filtered_thread_whose_name_writes_seccomp_0_has_its_filter_seen() {
		let (mut child, process) = spawn_sleep_in_own_group();
		let _group = GroupGuard(process.pid());
		let pid = process.pid();
		let (lines, trusted) = std::thread::spawn(move || {
			answer_getpgid_on_this_thread(pid, 0);
			// The kernel keeps at most 15 bytes of a name.
			let name = c"x\nSeccomp:\t0";
			// SAFETY: PR_SET_NAME reads a NUL-terminated string that outlives
			// the call.
			let named = unsafe { libc::prctl(libc::PR_SET_NAME, name.as_ptr()) };
			assert_eq!(named, 0, "PR_SET_NAME: {}", std::io::Error::last_os_error());
			let status =
				std::fs::read_to_string("/proc/thread-self/status").expect("/proc/thread-self/status");
			let lines = status
				.lines()
				.filter(|line| line.starts_with("Seccomp:"))
				.count();
			(lines, platform::getpgid_answers_are_the_kernels())
		})
		.join()
		.expect("the named thread");
		let _ = child.kill();
		let _ = reap(&mut child);
		assert!(
			!trusted,
			"a thread with a filter took the getpgid answers as given: its name wrote `Seccomp: 0` \
			 ({lines} Seccomp lines in its status)"
		);
	}

	/// The supervisor of [`answer_getpgid_through_a_supervisor`] ends, and
	/// closes its listener, once the thread with the filter has ended: it was
	/// started before the filter, so it does not carry the filter itself.
	#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
	#[test]
	fn a_supervisor_ends_once_the_thread_it_answers_for_has_ended() {
		if !user_notification_runs_here("a_supervisor_ends_once_the_thread_it_answers_for_has_ended")
		{
			return;
		}
		let (mut child, process) = spawn_sleep_in_own_group();
		let _group = GroupGuard(process.pid());
		let pid = process.pid();
		let supervisor =
			std::thread::spawn(move || answer_getpgid_through_a_supervisor(pid, another_group(pid)))
				.join()
				.expect("the filtered thread");
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		while !supervisor.is_finished() && std::time::Instant::now() < deadline {
			std::thread::sleep(std::time::Duration::from_millis(10));
		}
		let ended = supervisor.is_finished();
		let _ = child.kill();
		let _ = reap(&mut child);
		assert!(
			ended,
			"the supervisor still runs 10 s after the filtered thread ended: it carries the filter, \
			 so its listener never hangs up"
		);
		supervisor.join().expect("the supervisor");
	}

	/// [`terminate_in_group_mode_ends_a_member_that_joins_after_the_kill`],
	/// with the member named [`NON_UTF8_NAME`] when `non_utf8_name`. With
	/// `slow_scan`, each group scan takes 1 s, the hard timeout is 500 ms, the
	/// root has ended before the hard wait starts, and the call's result is
	/// not asserted (its bound passes before a scan can find the group empty):
	/// the member must die of the KILL within 2 s of the call's return.
	#[cfg(target_os = "linux")]
	async fn ends_a_member_that_joins_after_the_kill(non_utf8_name: bool, slow_scan: bool) {
		use std::{os::unix::process::CommandExt, process::Command};

		// The root ignores TERM, so the polite wave leaves it running and the
		// hard wave's KILL ends it.
		let mut root = Command::new("/bin/sh")
			.args(["-c", "trap '' TERM; exec sleep 1000"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the root runs sleep with TERM ignored", || comm(root_pid) == "sleep");
		// SAFETY: the child only calls prctl and pause, which are
		// async-signal-safe; the test process has other threads.
		let helper = unsafe { libc::fork() };
		assert!(helper >= 0, "fork the helper");
		if helper == 0 {
			if non_utf8_name {
				// SAFETY: PR_SET_NAME reads the NUL-terminated name; it names
				// the calling thread, the child's only one.
				unsafe { libc::prctl(libc::PR_SET_NAME, NON_UTF8_NAME.as_ptr()) };
			}
			loop {
				// SAFETY: pause takes no arguments.
				unsafe { libc::pause() };
			}
		}
		if non_utf8_name {
			wait_until("the helper is named \\xe8x", || {
				std::fs::read(format!("/proc/{helper}/comm")).is_ok_and(|name| name == b"\xe8x\n")
			});
		}
		let joined = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
		{
			let joined = std::sync::Arc::clone(&joined);
			wave_hook::set_after(
				root_pid,
				KILL_SIGNAL,
				Box::new(move || {
					// SAFETY: setpgid takes scalars; the helper is this process's
					// child, has not exec'd, and the group is in this session.
					let ok = unsafe { libc::setpgid(helper, root_pid) } == 0;
					joined.store(ok, std::sync::atomic::Ordering::SeqCst);
					if slow_scan {
						// The root is this process's child and is not reaped
						// before the call returns: it ends as a zombie.
						wait_until("the root ends of the KILL", || thread_state(root_pid) == Some('Z'));
					}
				}),
			);
		}

		let _slow =
			slow_scan.then(|| proc_read_fault::set_slow(root_pid, std::time::Duration::from_secs(1)));
		let timeout = if slow_scan { 500 } else { 3000 };
		let exited = process
			.terminate_tree(true, false, 100, timeout, CancelToken::default())
			.await
			.expect("terminate");
		let mut status = 0;
		// Without slow scans the wait has seen the group empty, so the member
		// was reaped already; with them, its KILL may still be on its way.
		let patience = std::time::Duration::from_secs(if slow_scan { 2 } else { 0 });
		let since = std::time::Instant::now();
		let reaped = loop {
			// SAFETY: `status` is a valid out-pointer; WNOHANG returns at once.
			if unsafe { libc::waitpid(helper, &raw mut status, libc::WNOHANG) } == helper {
				break true;
			}
			if since.elapsed() >= patience {
				break false;
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		};
		if !reaped {
			// SAFETY: kill and waitpid take scalars and a valid out-pointer.
			unsafe {
				libc::kill(helper, libc::SIGKILL);
				libc::waitpid(helper, &raw mut status, 0);
			}
		}
		let _ = reap(&mut root);
		assert!(
			joined.load(std::sync::atomic::Ordering::SeqCst),
			"the helper joined the group after the KILL"
		);
		assert!(slow_scan || exited, "the group must be gone");
		assert!(
			reaped && libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGKILL,
			"the member that joined after the group KILL outlived the termination",
		);
	}

	/// In group mode, a loop that forks as fast as it can leaves no process of
	/// its group running once terminated: the walk holds the tree, and both
	/// waits last until the group is empty. Several runs, as one run can miss
	/// a window. The loop forks `FORKS` children at most: the walk holds a
	/// descriptor for each process it reads, the hard wave twice over, and
	/// all the tests of this binary share one table of 1024 descriptors
	/// where the runner gives no more. A loop with no end, which a loaded
	/// machine left forking for a second before the walk, made a tree of a
	/// thousand processes, whose walk took every descriptor and failed each
	/// test that ran beside it. At least one run must find the loop still
	/// forking, with fewer than `FORKS` children, or the test reads a tree
	/// that no longer grows.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_leaves_no_child_of_a_forking_loop() {
		use std::{os::unix::process::CommandExt, process::Command};

		/// How many children the loop forks before it waits for them.
		const FORKS: usize = 200;
		let script =
			format!("i=0; while [ $i -lt {FORKS} ]; do sleep 1000 & i=$((i + 1)); done; wait");
		let mut forking = false;
		for run in 0..5 {
			let mut root = Command::new("/bin/sh")
				.args(["-c", &script])
				.process_group(0)
				.spawn()
				.expect("spawn the root");
			let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
			let _guard = GroupGuard(root_pid);
			let process = Process::from_pid(root_pid).expect("pin the root");
			wait_until("the loop forked", || process.children().len() >= 3);
			forking |= process.children().len() < FORKS;
			let exited = process
				.terminate_tree(true, false, 1000, 5000, CancelToken::default())
				.await
				.expect("terminate");
			let _ = reap(&mut root);
			let left = live_group_members(root_pid);
			assert!(exited, "run {run}: the group must be gone");
			assert!(
				left.is_empty(),
				"run {run}: processes of the loop's group outlived the termination: {left:?}"
			);
		}
		assert!(forking, "the loop had forked all its {FORKS} children before each run's terminate");
	}

	/// Waits, up to 10 s, for this process's child `pid` to end and reaps
	/// it; kills it first if it has not ended by then. Returns its wait
	/// status.
	#[cfg(target_os = "linux")]
	fn reap_pid(pid: i32) -> libc::c_int {
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		let mut status = 0;
		loop {
			// SAFETY: `status` is a valid out-pointer; WNOHANG returns at once.
			let got = unsafe { libc::waitpid(pid, &raw mut status, libc::WNOHANG) };
			if got != 0 {
				return status;
			}
			if std::time::Instant::now() >= deadline {
				// SAFETY: kill and waitpid take scalars and a valid out-pointer.
				unsafe {
					libc::kill(pid, libc::SIGKILL);
					libc::waitpid(pid, &raw mut status, 0);
				}
				return status;
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	}

	/// In group mode, a group whose members cannot be read (the listing of
	/// `/proc` fails, as it does out of descriptors) counts as alive: the
	/// grace wait does not end early, and the hard wave's KILL reaches a
	/// TERM-ignoring member that left the tree.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_kills_when_the_group_cannot_be_read() {
		use std::{os::unix::process::CommandExt, process::Command};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "( (trap '' TERM; exec sleep 1000) & ); exec sleep 1000"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		let mut member = 0;
		wait_until("a TERM-ignoring member left the tree", || {
			let others: Vec<(i32, String)> = group_members_now(root_pid)
				.into_iter()
				.filter(|(pid, _)| *pid != root_pid)
				.collect();
			if comm(root_pid) == "sleep"
				&& process.children().is_empty()
				&& let [(pid, name)] = &others[..]
				&& name == "sleep"
			{
				member = *pid;
				return true;
			}
			false
		});
		let member = Process::from_pid(member).expect("pin the member");

		proc_read_fault::set(root_pid);
		let _ = process
			.terminate_tree(true, false, 200, 2000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let outlived = member.status() == ProcessStatus::Running;
		assert!(
			!outlived,
			"the member outlived the termination: an unreadable group was read as empty"
		);
	}

	/// How long each group scan takes in the two tests below, as a scan of a
	/// large process table on a loaded machine does.
	#[cfg(target_os = "linux")]
	const SLOW_SCAN: std::time::Duration = std::time::Duration::from_millis(300);

	/// How far past its grace period and its timeout a terminate call may
	/// return: each of its two waits may end one group scan after its bound
	/// ([`SLOW_SCAN`] here), and its two walks of a small idle tree take a few
	/// milliseconds.
	#[cfg(target_os = "linux")]
	const TERMINATE_SLACK: std::time::Duration = std::time::Duration::from_millis(1000);

	/// Spawns `script` under `/bin/sh` as the leader of a process group of
	/// its own, and waits until its child runs `sleep`.
	#[cfg(target_os = "linux")]
	fn spawn_group_with_a_sleep(script: &str) -> (std::process::Child, Process) {
		use std::{os::unix::process::CommandExt, process::Command};

		let root = Command::new("/bin/sh")
			.args(["-c", script])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let process = Process::from_pid(i32::try_from(root.id()).expect("root pid fits in i32"))
			.expect("pin the root");
		wait_until("the child runs sleep", || {
			process
				.children()
				.first()
				.is_some_and(|child| comm(child.pid()) == "sleep")
		});
		(root, process)
	}

	/// In group mode, a call whose group ignores TERM returns within its
	/// grace period and its timeout, and [`TERMINATE_SLACK`], however long
	/// each scan of the group takes, and leaves no member running. The waits
	/// counted only their 50 ms sleeps against their bounds, not the scan of
	/// `/proc` after each: with 300 ms scans the 1 s grace period took 20
	/// scans, 7 s, and on a loaded machine with about 24,000 processes a 2 s
	/// grace period took 10 s to 57 s.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_returns_within_its_bounds_while_scans_are_slow() {
		let (mut root, process) = spawn_group_with_a_sleep("trap '' TERM; sleep 1000 & wait");
		let _guard = GroupGuard(process.pid());
		let _slow = proc_read_fault::set_slow(process.pid(), SLOW_SCAN);

		let (graceful, timeout) = (1000_u16, 1000_u16);
		let started = std::time::Instant::now();
		let exited = process
			.terminate_tree(true, false, graceful.into(), timeout.into(), CancelToken::default())
			.await
			.expect("terminate");
		let took = started.elapsed();
		let _ = reap(&mut root);
		let left = live_group_members(process.pid());
		assert!(exited, "the group must be gone");
		assert!(left.is_empty(), "members of the group outlived the termination: {left:?}");
		let bound = std::time::Duration::from_millis(u64::from(graceful) + u64::from(timeout))
			+ TERMINATE_SLACK;
		assert!(took < bound, "the call took {took:?}, past its bound {bound:?}");
	}

	/// The same bound when the root dies of the polite wave's TERM and a
	/// member of its group ignores TERM. Then the grace wait cannot wait on
	/// the root's exit notification, as it does in
	/// [`terminate_in_group_mode_returns_within_its_bounds_while_scans_are_slow`],
	/// where the root outlives the grace period and that wait keeps the
	/// bound: the root has ended, so the wait scans the group on each tick
	/// until its bound. A wait that counted only its 50 ms sleeps against the
	/// bound took about 20 scans of 300 ms, 7 s, for the 1 s grace period.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_returns_within_its_bounds_when_only_a_member_ignores_term() {
		let (mut root, process) = spawn_group_with_a_sleep("(trap '' TERM; exec sleep 1000) & wait");
		let _guard = GroupGuard(process.pid());
		let _slow = proc_read_fault::set_slow(process.pid(), SLOW_SCAN);

		let (graceful, timeout) = (1000_u16, 1000_u16);
		let started = std::time::Instant::now();
		let exited = process
			.terminate_tree(true, false, graceful.into(), timeout.into(), CancelToken::default())
			.await
			.expect("terminate");
		let took = started.elapsed();
		let status = reap(&mut root);
		let left = live_group_members(process.pid());
		assert_eq!(
			std::os::unix::process::ExitStatusExt::signal(&status),
			Some(TERM_SIGNAL),
			"the premise: the root dies of the polite wave's TERM"
		);
		assert!(exited, "the group must be gone");
		assert!(left.is_empty(), "members of the group outlived the termination: {left:?}");
		let bound = std::time::Duration::from_millis(u64::from(graceful) + u64::from(timeout))
			+ TERMINATE_SLACK;
		assert!(took < bound, "the call took {took:?}, past its bound {bound:?}");
	}

	/// The control: a group whose members die of TERM ends within the grace
	/// period, with the same slow scans, and the call reports it. The root
	/// must die of the polite wave's TERM: a KILL sent early ends the group
	/// within the grace period too, and only the signal tells the two apart.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_ends_within_the_grace_period_while_scans_are_slow() {
		let (mut root, process) = spawn_group_with_a_sleep("sleep 1000 & wait");
		let _guard = GroupGuard(process.pid());
		let _slow = proc_read_fault::set_slow(process.pid(), SLOW_SCAN);

		let graceful = 3000_u16;
		let started = std::time::Instant::now();
		let exited = process
			.terminate_tree(true, false, graceful.into(), 1000, CancelToken::default())
			.await
			.expect("terminate");
		let took = started.elapsed();
		let status = reap(&mut root);
		let left = live_group_members(process.pid());
		assert!(exited, "the group must be gone");
		assert!(left.is_empty(), "members of the group outlived the termination: {left:?}");
		let bound = std::time::Duration::from_millis(graceful.into());
		assert!(
			took < bound,
			"the group took {took:?} to end of TERM, past the grace period {bound:?}"
		);
		assert_eq!(
			std::os::unix::process::ExitStatusExt::signal(&status),
			Some(TERM_SIGNAL),
			"the root did not die of the polite wave's TERM"
		);
	}

	/// Without a grace period the polite wave steps no process: the signal
	/// has no time to act before the KILL. With one, the same root is
	/// stepped (the control).
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_steps_no_process_without_a_grace_period() {
		if !masks_shown() {
			eprintln!("no signal masks shown here: the walk steps no process");
			return;
		}
		let (root, _pipe) = spawn_term_blocker(BeforeFork::TermPending, false);
		let _guard = GroupGuard(root);
		let process = Process::from_pid(root).expect("pin the root");
		let _ = process
			.terminate_tree(false, false, -1, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap_pid(root);
		assert_eq!(wave_hook::steps(root), 0, "a call with no grace period stepped a process");

		let (control, _pipe) = spawn_term_blocker(BeforeFork::TermPending, false);
		let _guard = GroupGuard(control);
		let process = Process::from_pid(control).expect("pin the control");
		let _ = process
			.terminate_tree(false, false, 100, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap_pid(control);
		assert!(wave_hook::steps(control) > 0, "the control with a grace period was not stepped");
	}

	/// The hard wave walks the tree under each survivor of the polite wave:
	/// a subshell that ignores TERM outlives its parent, moves to init, and
	/// forks during the grace period; what it forked is ended with it.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_kills_what_a_survivor_forks_in_the_grace_period() {
		use std::{os::unix::process::CommandExt, process::Command};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "(trap '' TERM; while :; do sleep 1000 & sleep 0.05; done) & wait"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		wait_until("the subshell forked", || {
			process
				.children()
				.first()
				.is_some_and(|subshell| subshell.children().len() >= 2)
		});

		let exited = process
			.terminate_tree(false, false, 300, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let left = live_group_members(root_pid);
		assert!(exited, "the tree must be gone");
		assert!(
			left.is_empty(),
			"what the survivor forked in the grace period outlived the termination: {left:?}"
		);
	}

	/// A process that was stopped before the walk is left stopped: the polite
	/// TERM stays pending, and the hard wave's KILL ends it. A walk that
	/// resumed it would let it die of the TERM.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_leaves_a_process_stopped_before_the_walk_stopped() {
		use std::{
			os::unix::process::{CommandExt, ExitStatusExt},
			process::Command,
		};

		let mut root = Command::new("sleep")
			.arg("1000")
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		// SAFETY: kill takes scalars; the root is this process's child.
		unsafe { libc::kill(root_pid, libc::SIGSTOP) };
		wait_until("the root stopped", || thread_state(root_pid) == Some('T'));

		let exited = process
			.terminate_tree(false, false, 200, 5000, CancelToken::default())
			.await
			.expect("terminate");
		let status = reap(&mut root);
		assert!(exited, "the root must be gone");
		assert_eq!(
			status.signal(),
			Some(libc::SIGKILL),
			"the stopped root was resumed and died of the TERM"
		);
	}

	/// Forks a root, in a process group of its own, whose one thread waits in
	/// vfork until the first returned pipe gets a byte or is closed: a stop
	/// sent to the root takes only once its vfork child has ended (the vfork
	/// wait ends only for that, or for a fatal signal). Once released, the
	/// vfork child, which blocks TERM, makes the root a new child (clone with
	/// `CLONE_PARENT`) that runs `/bin/sleep 1000`, writes that child's pid to
	/// the second pipe, and ends. Returns once the vfork child runs. Only raw
	/// system calls run after the forks: the test process has other threads.
	#[cfg(target_os = "linux")]
	fn spawn_vfork_holder() -> (i32, std::os::fd::OwnedFd, std::os::fd::OwnedFd) {
		use std::{ffi::CStr, os::fd::FromRawFd, ptr};

		const SLEEP: &CStr = c"/bin/sleep";
		let argv = [SLEEP.as_ptr(), c"1000".as_ptr(), ptr::null()];
		let mut release = [0; 2];
		let mut made = [0; 2];
		let mut ready = [0; 2];
		// SAFETY: each array has room for the two descriptors pipe2 writes.
		unsafe {
			assert_eq!(libc::pipe2(release.as_mut_ptr(), libc::O_CLOEXEC), 0, "release pipe");
			assert_eq!(libc::pipe2(made.as_mut_ptr(), libc::O_CLOEXEC), 0, "pid pipe");
			assert_eq!(libc::pipe2(ready.as_mut_ptr(), libc::O_CLOEXEC), 0, "ready pipe");
		}
		// SAFETY: the child runs only raw system calls on memory made before the
		// fork, and leaves by `_exit`, `execv` or never.
		let root = unsafe { libc::fork() };
		assert!(root >= 0, "fork the root");
		if root == 0 {
			// SAFETY: as above. The vfork child shares this memory and stack: it
			// calls only system call wrappers and leaves by `_exit`.
			unsafe {
				libc::setpgid(0, 0);
				libc::signal(libc::SIGTERM, libc::SIG_DFL);
				let mut none: libc::sigset_t = std::mem::zeroed();
				libc::sigemptyset(&raw mut none);
				libc::sigprocmask(libc::SIG_SETMASK, &raw const none, ptr::null_mut());
				libc::close(release[1]);
				libc::close(made[0]);
				libc::close(ready[0]);
				#[allow(
					deprecated,
					reason = "the libc crate marks vfork deprecated; this test needs its wait"
				)]
				let holder = libc::vfork();
				if holder == 0 {
					let mut term: libc::sigset_t = std::mem::zeroed();
					libc::sigemptyset(&raw mut term);
					libc::sigaddset(&raw mut term, libc::SIGTERM);
					libc::sigprocmask(libc::SIG_BLOCK, &raw const term, ptr::null_mut());
					libc::write(ready[1], [1u8].as_ptr().cast(), 1);
					let mut byte = 0u8;
					if libc::read(release[0], (&raw mut byte).cast(), 1) != 1 {
						libc::_exit(1);
					}
					let flags = libc::c_long::from(libc::CLONE_PARENT | libc::SIGCHLD);
					let child = libc::syscall(libc::SYS_clone, flags, 0, 0, 0, 0);
					if child == 0 {
						libc::sigprocmask(libc::SIG_SETMASK, &raw const none, ptr::null_mut());
						libc::execv(SLEEP.as_ptr(), argv.as_ptr());
						libc::_exit(127);
					}
					let pid = libc::pid_t::try_from(child).unwrap_or(0);
					libc::write(made[1], (&raw const pid).cast(), size_of::<libc::pid_t>());
					libc::_exit(0);
				}
				loop {
					libc::pause();
				}
			}
		}
		// Also from here, so the group exists before the test reads it.
		// SAFETY: setpgid takes scalars; the root is this process's child.
		unsafe { libc::setpgid(root, root) };
		let mut byte = 0u8;
		// SAFETY: the ends are this process's own descriptors, each closed once
		// or owned from here; `byte` has room for the one byte read. The read
		// returns at the vfork child's write, or at 0 if it ended first.
		let got = unsafe {
			libc::close(release[0]);
			libc::close(made[1]);
			libc::close(ready[1]);
			let got = libc::read(ready[0], (&raw mut byte).cast(), 1);
			libc::close(ready[0]);
			got
		};
		assert_eq!(got, 1, "the vfork child runs");
		// SAFETY: the release write end and the pid read end are this process's
		// own descriptors, owned from here.
		unsafe {
			(
				root,
				std::os::fd::OwnedFd::from_raw_fd(release[1]),
				std::os::fd::OwnedFd::from_raw_fd(made[0]),
			)
		}
	}

	/// The walk reads a process's children only once it has stopped: a child
	/// the process makes between the SIGSTOP and its stop is read too. This
	/// root is held in vfork, so its stop takes only once its vfork child has
	/// ended. At the walk's first look that finds the root not yet stopped,
	/// the vfork child is let go, and the look waits until it has made the
	/// root a new child; the vfork child then ends. A walk that read the
	/// root's children before that look would miss the new child, and the
	/// root, dying of the TERM, would leave it running under init; a walk
	/// that never looked again would never let the vfork child go. No clock
	/// decides the order: the walk itself lets the vfork child go.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_reads_a_child_made_before_the_stop_takes() {
		use std::{
			os::fd::AsRawFd,
			sync::{
				Arc,
				atomic::{AtomicI32, Ordering},
			},
		};

		let (root, release, made) = spawn_vfork_holder();
		let _guard = GroupGuard(root);
		let process = Process::from_pid(root).expect("pin the root");
		let child = Arc::new(AtomicI32::new(0));
		{
			let child = Arc::clone(&child);
			wave_hook::set_not_stopped(
				root,
				Box::new(move || {
					let mut pid: libc::pid_t = 0;
					// SAFETY: the descriptors are the release pipe's write end and
					// the pid pipe's read end, owned by this closure; the buffers
					// hold the byte written and the pid read. The read returns at
					// the vfork child's write, or at 0 if it ended first.
					let got = unsafe {
						libc::write(release.as_raw_fd(), [1u8].as_ptr().cast(), 1);
						libc::read(made.as_raw_fd(), (&raw mut pid).cast(), size_of::<libc::pid_t>())
					};
					if usize::try_from(got).ok() == Some(size_of::<libc::pid_t>()) {
						child.store(pid, Ordering::SeqCst);
					}
				}),
			);
		}

		let exited = process
			.terminate_tree(false, false, 1000, 5000, CancelToken::default())
			.await
			.expect("terminate");
		// A walk that never looked again left the vfork child held: dropping
		// the hook closes the release pipe, and the vfork child ends.
		wave_hook::clear_not_stopped(root);
		let _ = reap_pid(root);
		let child = child.load(Ordering::SeqCst);
		let left = live_group_members(root);
		assert_ne!(
			child, 0,
			"the walk never looked at the root again once it had sent the stop, so the vfork child \
			 was never let go"
		);
		assert!(exited, "the root must be gone");
		assert!(
			left.is_empty(),
			"the child {child} the root made before its stop took outlived the termination: {left:?}"
		);
	}

	/// In group mode, a group whose member's stat file cannot be read (out of
	/// descriptors, say) counts as alive, though `/proc` itself lists: the
	/// grace wait does not end early, and the hard wave's KILL reaches the
	/// TERM-ignoring member that left the tree.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_kills_when_a_member_cannot_be_read() {
		use std::{os::unix::process::CommandExt, process::Command};

		let mut root = Command::new("/bin/sh")
			.args(["-c", "( (trap '' TERM; exec sleep 1000) & ); exec sleep 1000"])
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");
		let mut member = 0;
		wait_until("a TERM-ignoring member left the tree", || {
			let others: Vec<(i32, String)> = group_members_now(root_pid)
				.into_iter()
				.filter(|(pid, _)| *pid != root_pid)
				.collect();
			if comm(root_pid) == "sleep"
				&& process.children().is_empty()
				&& let [(pid, name)] = &others[..]
				&& name == "sleep"
			{
				member = *pid;
				return true;
			}
			false
		});
		proc_read_fault::set_stat(member);
		let member = Process::from_pid(member).expect("pin the member");

		let _ = process
			.terminate_tree(true, false, 200, 2000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap(&mut root);
		let outlived = member.status() == ProcessStatus::Running;
		assert!(
			!outlived,
			"the member outlived the termination: a group whose member could not be read was read as \
			 empty"
		);
	}

	/// A name that is not UTF-8, as a name the kernel cut inside a multibyte
	/// character is.
	#[cfg(target_os = "linux")]
	const NON_UTF8_NAME: &[u8] = b"\xe8x\0";

	/// Forks a process that, in a process group of its own when `own_group`,
	/// blocks or ignores TERM as `term` says, names itself [`NON_UTF8_NAME`]
	/// and pauses for good. Returns once it has its name. Only raw system calls
	/// run after the fork: the test process has other threads.
	#[cfg(target_os = "linux")]
	fn spawn_non_utf8_named(own_group: bool, term: NonUtf8Term) -> i32 {
		use std::ptr;

		let mut ready = [0; 2];
		// SAFETY: the array has room for the two descriptors pipe2 writes.
		assert_eq!(unsafe { libc::pipe2(ready.as_mut_ptr(), libc::O_CLOEXEC) }, 0, "ready pipe");
		// SAFETY: the child runs only raw system calls on memory made before the
		// fork, and leaves by being killed.
		let pid = unsafe { libc::fork() };
		assert!(pid >= 0, "fork");
		if pid == 0 {
			// SAFETY: as above; every pointer names a live local of this frame.
			unsafe {
				if own_group {
					libc::setpgid(0, 0);
				}
				match term {
					NonUtf8Term::Default => {
						libc::signal(libc::SIGTERM, libc::SIG_DFL);
					},
					NonUtf8Term::Ignored => {
						libc::signal(libc::SIGTERM, libc::SIG_IGN);
					},
					NonUtf8Term::Blocked => {
						libc::signal(libc::SIGTERM, libc::SIG_DFL);
						let mut set: libc::sigset_t = std::mem::zeroed();
						libc::sigemptyset(&raw mut set);
						libc::sigaddset(&raw mut set, libc::SIGTERM);
						libc::sigprocmask(libc::SIG_BLOCK, &raw const set, ptr::null_mut());
					},
				}
				libc::prctl(libc::PR_SET_NAME, NON_UTF8_NAME.as_ptr());
				libc::write(ready[1], [1u8].as_ptr().cast(), 1);
				loop {
					libc::pause();
				}
			}
		}
		if own_group {
			// SAFETY: setpgid takes scalars; the child is this process's own.
			unsafe { libc::setpgid(pid, pid) };
		}
		let mut byte = 0u8;
		// SAFETY: the ends are this process's own descriptors, each closed once;
		// `byte` has room for the one byte read.
		let got = unsafe {
			libc::close(ready[1]);
			let got = libc::read(ready[0], (&raw mut byte).cast(), 1);
			libc::close(ready[0]);
			got
		};
		assert_eq!(got, 1, "the child named itself");
		pid
	}

	/// What a [`spawn_non_utf8_named`] process does with TERM.
	#[cfg(target_os = "linux")]
	#[derive(Clone, Copy)]
	enum NonUtf8Term {
		Default,
		Ignored,
		Blocked,
	}

	/// Kills and reaps this process's child `pid` on drop.
	#[cfg(target_os = "linux")]
	struct ChildGuard(i32);

	#[cfg(target_os = "linux")]
	impl Drop for ChildGuard {
		fn drop(&mut self) {
			let mut status = 0;
			// SAFETY: kill and waitpid take scalars and a valid out-pointer; the
			// pid is this process's own child, not yet reaped.
			unsafe {
				libc::kill(self.0, libc::SIGKILL);
				libc::waitpid(self.0, &raw mut status, 0);
			}
		}
	}

	/// Whether `pid` has a stat whose state is not `Z` or `X`, read as bytes.
	#[cfg(target_os = "linux")]
	fn alive(pid: i32) -> bool {
		thread_state(pid).is_some_and(|state| state != 'Z' && state != 'X')
	}

	/// In group mode, a process anywhere on the machine whose name is not
	/// UTF-8 no longer makes the group wait read every group as alive: the
	/// group of an ended root, its zombie not yet reaped, is read as empty, and
	/// the call returns `true` well before its bound. The process is outside
	/// the group.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_in_group_mode_ends_with_a_non_utf8_named_process_running() {
		use std::{os::unix::process::CommandExt, process::Command};

		let named = spawn_non_utf8_named(false, NonUtf8Term::Default);
		let _named = ChildGuard(named);
		let mut root = Command::new("sleep")
			.arg("1000")
			.process_group(0)
			.spawn()
			.expect("spawn the root");
		let root_pid = i32::try_from(root.id()).expect("root pid fits in i32");
		let _guard = GroupGuard(root_pid);
		let process = Process::from_pid(root_pid).expect("pin the root");

		let started = std::time::Instant::now();
		let exited = process
			.terminate_tree(true, false, 100, 3000, CancelToken::default())
			.await
			.expect("terminate");
		let took = started.elapsed();
		let _ = reap(&mut root);
		assert!(exited, "group-mode terminate read the ended root's group as alive (took {took:?})");
		assert!(took < Duration::from_millis(2000), "the group wait ran to its bound: {took:?}");
	}

	/// The walk reads, and ends, a child whose name is not UTF-8. This one
	/// ignores TERM and outlives its parent's TERM, so only a walk that pinned
	/// it kills it.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn terminate_kills_a_non_utf8_named_child() {
		// SAFETY: the child calls only raw system calls (setpgid, the helper's
		// fork and its calls, pause) and is killed or ends of a signal.
		let root = unsafe { libc::fork() };
		assert!(root >= 0, "fork the root");
		if root == 0 {
			// SAFETY: as above.
			unsafe {
				libc::setpgid(0, 0);
				libc::signal(libc::SIGTERM, libc::SIG_DFL);
				let _ = spawn_non_utf8_named(false, NonUtf8Term::Ignored);
				loop {
					libc::pause();
				}
			}
		}
		// SAFETY: setpgid takes scalars; the root is this process's child.
		unsafe { libc::setpgid(root, root) };
		let _guard = GroupGuard(root);
		let mut child = 0;
		wait_until("the root's child named itself", || {
			let Ok(children) = std::fs::read(format!("/proc/{root}/task/{root}/children")) else {
				return false;
			};
			let Some(pid) = String::from_utf8_lossy(&children)
				.split_whitespace()
				.find_map(|pid| pid.parse::<i32>().ok())
			else {
				return false;
			};
			let named = std::fs::read(format!("/proc/{pid}/comm"))
				.is_ok_and(|name| name.strip_suffix(b"\n") == Some(&NON_UTF8_NAME[..2]));
			if named {
				child = pid;
			}
			named
		});
		let process = Process::from_pid(root).expect("pin the root");

		let exited = process
			.terminate_tree(false, false, 200, 3000, CancelToken::default())
			.await
			.expect("terminate");
		let _ = reap_pid(root);
		let deadline = std::time::Instant::now() + Duration::from_secs(2);
		while alive(child) && std::time::Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(5));
		}
		assert!(exited, "the root must be gone");
		assert!(!alive(child), "the child named {NON_UTF8_NAME:?} outlived the termination");
	}

	/// The walk's reads of a process's threads take a name that is not UTF-8:
	/// a running process does not read as stopped, one asleep in the kernel
	/// reads as blocked, a stopped one reads as stopped, and where masks are
	/// shown its blocked TERM reads as blocked.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn the_walk_reads_the_threads_of_a_non_utf8_named_process() {
		let named = spawn_non_utf8_named(true, NonUtf8Term::Blocked);
		let _named = ChildGuard(named);
		let process = Process::from_pid(named).expect("pin the process whose name is not UTF-8");
		wait_until("the process sleeps in pause", || thread_state(named) == Some('S'));
		assert!(
			!process.inner.stopped(),
			"a running process whose name is not UTF-8 read as stopped"
		);
		assert_eq!(
			process.inner.pace(),
			platform::Pace::Blocked,
			"a process asleep in pause did not read as blocked"
		);
		if masks_shown() {
			assert_eq!(
				process.inner.blocks(TERM_SIGNAL),
				Some(true),
				"its blocked TERM did not read as blocked"
			);
		}
		// SAFETY: kill takes scalars; the process is this process's child.
		unsafe { libc::kill(named, libc::SIGSTOP) };
		wait_until("the process stopped", || thread_state(named) == Some('T'));
		assert!(
			process.inner.stopped(),
			"a stopped process whose name is not UTF-8 did not read as stopped"
		);
		assert_eq!(
			process.inner.pace(),
			platform::Pace::Stopped,
			"a stopped process whose name is not UTF-8 did not pace as stopped"
		);
	}

	/// The processes whose recorded parent is `parent`, from a scan of
	/// `/proc`: what the walk reads where no `children` file can be read.
	/// Panics on a read that leaves a process unknown, so no wait on it
	/// passes for a child it could not see.
	#[cfg(target_os = "linux")]
	fn children_by_parent(parent: i32) -> Vec<i32> {
		std::fs::read_dir("/proc")
			.expect("list /proc")
			.filter_map(|entry| {
				entry
					.expect("list /proc")
					.file_name()
					.to_str()?
					.parse()
					.ok()
			})
			.filter(|&pid| {
				crate::sys::proc::read(pid)
					.unwrap_or_else(|error| panic!("read /proc/{pid}/stat: {error}"))
					.is_some_and(|now| now.ppid == parent)
			})
			.collect()
	}

	/// The thread ids `/proc/<pid>/task` lists.
	#[cfg(target_os = "linux")]
	fn thread_ids(pid: i32) -> Vec<i32> {
		std::fs::read_dir(format!("/proc/{pid}/task"))
			.unwrap_or_else(|error| panic!("list the threads of {pid}: {error}"))
			.map(|entry| entry.unwrap_or_else(|error| panic!("list the threads of {pid}: {error}")))
			.filter_map(|entry| entry.file_name().to_str()?.parse().ok())
			.collect()
	}

	/// Set in the process [`in_own_process`] starts.
	#[cfg(target_os = "linux")]
	const FD_PROBE: &str = "OMP_SHELL_FD_PROBE";

	/// Runs the test `name` again in a process of its own ([`FD_PROBE`] set),
	/// with only stdin, stdout and stderr open, so it can lower its descriptor
	/// limit without starving the other tests, and fails with its output when
	/// that process fails or runs no test by that name. Of its output a
	/// passing run passes on only what follows an `UNKNOWN:` mark. True in
	/// that process.
	#[cfg(target_os = "linux")]
	fn in_own_process(name: &str) -> bool {
		use std::os::unix::process::CommandExt as _;

		if std::env::var_os(FD_PROBE).is_some() {
			return true;
		}
		let mut command =
			std::process::Command::new(std::env::current_exe().expect("the test binary"));
		command
			.args(["--exact", name, "--nocapture", "--test-threads=1"])
			.env(FD_PROBE, "1");
		// SAFETY: close_range takes scalars, and runs in the child between fork
		// and exec; the descriptors it closes there are the parent's, which the
		// exec would otherwise keep where they lack close-on-exec.
		unsafe {
			command.pre_exec(|| {
				libc::syscall(libc::SYS_close_range, 3, libc::c_uint::MAX, 0);
				Ok(())
			});
		}
		let output = command
			.output()
			.expect("run the test in a process of its own");
		let text = format!(
			"{}{}",
			String::from_utf8_lossy(&output.stdout),
			String::from_utf8_lossy(&output.stderr)
		);
		assert!(output.status.success(), "{name} failed in a process of its own:\n{text}");
		assert!(
			text.contains("test result: ok. 1 passed"),
			"{name} ran no test in a process of its own:\n{text}"
		);
		// What it checked passes quietly; a line that says it checked nothing
		// is passed on, so the run reads the skip. libtest prints a test's
		// first line after its name, so the mark is looked for in the line.
		for line in text
			.lines()
			.filter_map(|line| line.find("UNKNOWN:").map(|at| &line[at..]))
		{
			println!("{line}");
		}
		false
	}

	/// The review's probe: 16 children and a 17th, read with this process's
	/// descriptor limit at [`LIMIT_FDS`].
	#[cfg(target_os = "linux")]
	const LIMIT_CHILDREN: usize = 17;
	#[cfg(target_os = "linux")]
	const LIMIT_FDS: libc::rlim_t = 12;

	/// Children of this process that sleep, each killed and reaped on drop.
	#[cfg(target_os = "linux")]
	struct Sleepers(Vec<std::process::Child>);

	#[cfg(target_os = "linux")]
	impl Sleepers {
		fn spawn(count: usize) -> Self {
			Self(
				(0..count)
					.map(|_| {
						std::process::Command::new("sleep")
							.arg("60")
							.stdin(std::process::Stdio::null())
							.spawn()
							.expect("spawn sleep")
					})
					.collect(),
			)
		}

		fn pids(&self) -> Vec<i32> {
			self
				.0
				.iter()
				.map(|child| i32::try_from(child.id()).expect("pid fits in i32"))
				.collect()
		}
	}

	#[cfg(target_os = "linux")]
	impl Drop for Sleepers {
		fn drop(&mut self) {
			for child in &mut self.0 {
				let _ = child.kill();
				let _ = child.wait();
			}
		}
	}

	/// Sets this process's soft descriptor limit (`RLIMIT_NOFILE`) to `fds`
	/// and returns the one it replaced.
	#[cfg(target_os = "linux")]
	fn set_descriptor_limit(fds: libc::rlim_t) -> libc::rlim_t {
		let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		// SAFETY: getrlimit and setrlimit take a resource id and a pointer to
		// one live rlimit.
		unsafe {
			assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit), 0, "read RLIMIT_NOFILE");
			let before = limit.rlim_cur;
			limit.rlim_cur = fds;
			assert_eq!(libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit), 0, "set RLIMIT_NOFILE");
			before
		}
	}

	/// Reads this process's children ([`LIMIT_CHILDREN`] sleepers) once at
	/// its own descriptor limit, then at [`LIMIT_FDS`], with `read`, in both
	/// arms: the kernel's `children` files as they are, and each of them
	/// hidden (`ENOENT`), where the walk finds the children by their parent.
	/// `read` returns the children it found and what it named as unread.
	#[cfg(target_os = "linux")]
	fn read_under_the_limit(mut read: impl FnMut(&Process) -> (HashSet<i32>, Vec<Unread>)) {
		// SAFETY: getpid has no preconditions.
		let me = unsafe { libc::getpid() };
		let files = std::fs::read_to_string(format!("/proc/{me}/task/{me}/children")).is_ok();
		for hide in [false, true] {
			let arm = if hide {
				"children files hidden"
			} else {
				"children files as the kernel gives them"
			};
			if !hide && !files {
				println!(
					"UNKNOWN: this kernel gives no children file, so the arm '{arm}' reads by parent \
					 too"
				);
			}
			let sleepers = Sleepers::spawn(LIMIT_CHILDREN);
			let process = Process::from_pid(me).expect("pin this process");
			let hidden = hide.then(|| hide_children_files(thread_ids(me)));
			let (found, unread) = read(&process);
			assert!(
				unread.is_empty(),
				"{arm}: the walk could not read every child at the normal limit: {unread:?}"
			);
			for pid in sleepers.pids() {
				assert!(
					found.contains(&pid),
					"{arm}: child {pid} was not read at the normal limit: {found:?}"
				);
			}
			let before = set_descriptor_limit(LIMIT_FDS);
			let (found, unread) = read(&process);
			set_descriptor_limit(before);
			drop(hidden);
			let named: HashSet<i32> = unread.iter().filter_map(|unread| unread.pid).collect();
			for pid in sleepers.pids() {
				assert!(
					found.contains(&pid) || named.contains(&pid),
					"{arm}: child {pid} was neither read nor named at a limit of {LIMIT_FDS} \
					 descriptors: read {found:?}, unread {unread:?}"
				);
			}
			println!(
				"{arm}: {} of {LIMIT_CHILDREN} children read, {} named unread at a limit of \
				 {LIMIT_FDS}",
				found.len(),
				named.len()
			);
		}
	}

	/// A walk whose caller keeps each child's pidfd, read with too few
	/// descriptors for all of them, names each child it could not hold: none
	/// is left out unnamed, whether the kernel's `children` files list them
	/// or the walk finds them by their parent.
	#[cfg(target_os = "linux")]
	#[test]
	fn children_under_a_descriptor_limit_name_each_child_they_cannot_hold() {
		if !in_own_process(
			"proctree::tests::children_under_a_descriptor_limit_name_each_child_they_cannot_hold",
		) {
			return;
		}
		read_under_the_limit(|process| {
			let mut kept = Vec::new();
			let unread = process.visit_children(|child| {
				kept.push(child);
				ControlFlow::Continue(())
			});
			(kept.iter().map(Process::pid).collect(), unread)
		});
	}

	/// A walk whose caller keeps no child holds one child's pidfd at a time,
	/// so it reads every child with few descriptors left, in both arms.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_walk_that_keeps_no_child_reads_every_child_under_a_descriptor_limit() {
		if !in_own_process(
			"proctree::tests::a_walk_that_keeps_no_child_reads_every_child_under_a_descriptor_limit",
		) {
			return;
		}
		read_under_the_limit(|process| {
			let mut found = HashSet::new();
			let unread = process.visit_children(|child| {
				found.insert(child.pid());
				ControlFlow::Continue(())
			});
			assert!(
				unread.is_empty(),
				"a walk that keeps no child could not read them all: {unread:?}"
			);
			(found, unread)
		});
	}

	/// The root [`spawn_sleeping_root`] starts: on drop its group is killed
	/// and the root reaped.
	#[cfg(target_os = "linux")]
	struct SleepingRoot(std::process::Child);

	#[cfg(target_os = "linux")]
	impl Drop for SleepingRoot {
		fn drop(&mut self) {
			drop(GroupGuard(i32::try_from(self.0.id()).expect("pid fits in i32")));
			let _ = self.0.wait();
		}
	}

	/// A root in a process group of its own whose [`LIMIT_CHILDREN`]
	/// children sleep, and the pids of those children.
	#[cfg(target_os = "linux")]
	fn spawn_sleeping_root() -> (i32, SleepingRoot, HashSet<i32>) {
		use std::os::unix::process::CommandExt as _;

		let root = SleepingRoot(
			std::process::Command::new("sh")
				.args(["-c", "i=0; while [ $i -lt $0 ]; do sleep 60 & i=$((i + 1)); done; wait"])
				.arg(LIMIT_CHILDREN.to_string())
				.stdin(std::process::Stdio::null())
				.process_group(0)
				.spawn()
				.expect("spawn the root"),
		);
		let pid = i32::try_from(root.0.id()).expect("pid fits in i32");
		let mut children = HashSet::new();
		wait_until("the root forked its sleeps", || {
			children = children_by_parent(pid).into_iter().collect();
			children.len() == LIMIT_CHILDREN
		});
		(pid, root, children)
	}

	/// The best-effort walks behind the addon's `children()` and `killTree()`
	/// read a root of [`LIMIT_CHILDREN`] children as they did before the walk
	/// named what it could not read: at this process's own descriptor limit
	/// every child, and the root and every child take signal 0; at a limit of
	/// [`LIMIT_FDS`] no error and no stranger, only some of the children. In
	/// both arms: the kernel's `children` files as they are, and hidden.
	#[cfg(target_os = "linux")]
	#[test]
	fn best_effort_walks_read_a_descriptor_limit_fixture_as_before() {
		if !in_own_process(
			"proctree::tests::best_effort_walks_read_a_descriptor_limit_fixture_as_before",
		) {
			return;
		}
		// SAFETY: getpid has no preconditions.
		let me = unsafe { libc::getpid() };
		let files = std::fs::read_to_string(format!("/proc/{me}/task/{me}/children")).is_ok();
		for hide in [false, true] {
			let arm = if hide {
				"children files hidden"
			} else {
				"children files as the kernel gives them"
			};
			if !hide && !files {
				println!(
					"UNKNOWN: this kernel gives no children file, so the arm '{arm}' reads by parent \
					 too"
				);
			}
			let (root, _guard, fixture) = spawn_sleeping_root();
			let process = Process::from_pid(root).expect("pin the root");
			let hidden = hide.then(|| {
				hide_children_files(
					std::iter::once(root)
						.chain(fixture.iter().copied())
						.flat_map(thread_ids)
						.collect(),
				)
			});
			let read = |process: &Process| -> (HashSet<i32>, u32) {
				let children = process.children().iter().map(Process::pid).collect();
				(children, process.kill_tree(Some(0)))
			};
			let (children, signalled) = read(&process);
			let before = set_descriptor_limit(LIMIT_FDS);
			let (limited, limited_signalled) = read(&process);
			set_descriptor_limit(before);
			drop(hidden);
			println!(
				"{arm}: at a limit of {LIMIT_FDS} descriptors children() read {} of {LIMIT_CHILDREN} \
				 and kill_tree(0) signalled {limited_signalled} of {}",
				limited.len(),
				LIMIT_CHILDREN + 1
			);
			assert_eq!(children, fixture, "{arm}: children() at the normal limit");
			assert_eq!(
				signalled,
				u32::try_from(LIMIT_CHILDREN + 1).expect("a small count"),
				"{arm}: kill_tree(0) at the normal limit signals the root and each child"
			);
			assert!(
				limited.is_subset(&fixture),
				"{arm}: children() at the limit read a stranger: {limited:?}"
			);
			assert!(
				limited_signalled <= signalled,
				"{arm}: kill_tree(0) at the limit signalled {limited_signalled}, more than the tree \
				 holds"
			);
		}
	}
}
