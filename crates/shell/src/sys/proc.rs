//! The OS process table (Unix): who is in a session or process group, and
//! identity-pinned signalling.
//!
//! Used by the spawner's leak checks and KILL escalation, and by
//! conformance harnesses to clean up after each upstream test driver. A pid can
//! be recycled between a scan and a signal; every signal here first pins the
//! scanned process: on Linux through a pidfd plus a start-time recheck (the
//! signal then cannot reach another process), on macOS through a start-time
//! recheck immediately before `kill` (the remaining window is a pid wrapping
//! around within microseconds).

use std::{collections::HashMap, io};

use bstr::BString;

use crate::bash::{Platform, Signal};

/// Makes this thread's reads of `/proc/<pid>/stat` fail with `errno`, for
/// `pid` (`None`: every pid), until the guard is dropped: `/proc` absent, or
/// one process's read refused, simulated.
#[cfg(all(any(test, feature = "test-support"), target_os = "linux"))]
#[doc(hidden)]
pub fn fail_reads(fails: Vec<(Option<i32>, i32)>) -> impl Drop {
	struct Restore;
	impl Drop for Restore {
		fn drop(&mut self) {
			sys::FAIL_READS.with_borrow_mut(Vec::clear);
		}
	}
	sys::FAIL_READS.set(fails);
	Restore
}

/// Makes this thread's identity-pinned signals to the given pids fail until
/// the guard is dropped, without changing the process table.
#[cfg(all(any(test, feature = "test-support"), target_os = "linux"))]
#[doc(hidden)]
pub fn fail_signals(fails: Vec<(i32, i32)>) -> impl Drop {
	struct Restore;
	impl Drop for Restore {
		fn drop(&mut self) {
			sys::FAIL_SIGNALS.with_borrow_mut(Vec::clear);
		}
	}
	sys::FAIL_SIGNALS.set(fails);
	Restore
}

/// Runs `f` and returns, with its result, the pid of each read of
/// `/proc/<pid>/stat` this thread made meanwhile, in order: how much of the
/// process table a scan reads, independent of how long it takes.
#[cfg(all(any(test, feature = "test-support"), target_os = "linux"))]
#[doc(hidden)]
pub fn record_stat_reads<T>(f: impl FnOnce() -> T) -> (T, Vec<i32>) {
	let outer = sys::STAT_READS.replace(Some(Vec::new()));
	let out = f();
	let reads = sys::STAT_READS.replace(outer).unwrap_or_default();
	(out, reads)
}

/// One process of the table.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ProcInfo {
	/// Process id.
	pub pid:   i32,
	/// Parent pid.
	pub ppid:  i32,
	/// Process group.
	pub pgid:  i32,
	/// Session; `-1` when the kernel does not say (a macOS zombie).
	pub sid:   i32,
	/// Scheduling state.
	pub state: ProcState,
	/// Command name (`comm`).
	pub name:  BString,
	/// Kernel start time in platform units (Linux clock ticks since boot,
	/// macOS µs since the epoch); with `pid` it identifies the process.
	pub start: u64,
}

/// Coarse scheduling state of a [`ProcInfo`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, strum::IntoStaticStr)]
#[strum(serialize_all = "snake_case")]
pub enum ProcState {
	/// Running or runnable.
	Running,
	/// Sleeping (interruptibly or not).
	Sleeping,
	/// Stopped by a signal or traced.
	Stopped,
	/// Exited: not yet reaped (`Z`), or being released (`X`, dead). Every
	/// caller asks whether the process has exited, which both answer.
	Zombie,
	/// Anything else (idle kernel threads, being created).
	Other,
}

/// Every process visible to the caller.
pub fn list() -> io::Result<Vec<ProcInfo>> {
	sys::list()
}

/// The number of pids that libproc's `proc_listallpids` returned, `n`, or
/// the failure it stands for. libproc returns 0, not -1, when the system
/// call fails (its `proc_listpids` turns the -1 into 0:
/// `libsyscall/wrappers/libproc/libproc.c:45-73`, xnu-11417.140.69), and a
/// list of every process holds the caller at least, so 0 is a failure, as
/// a negative count is: read as an empty table it would leave every
/// session and group without members.
#[cfg_attr(
	not(target_os = "macos"),
	allow(dead_code, reason = "macOS's list reads it; its test runs everywhere")
)]
fn listallpids_count(n: i32) -> io::Result<usize> {
	match usize::try_from(n) {
		Ok(n) if n > 0 => Ok(n),
		_ => Err(io::Error::last_os_error()),
	}
}

/// The process `pid`, if it exists.
///
/// On Linux a process whose leader thread has exited while another thread of
/// it has not reads as [`ProcState::Other`], not [`ProcState::Zombie`]: it
/// runs (or is exiting) until its last thread is gone, and holds what it
/// opened until then.
pub fn info(pid: i32) -> Option<ProcInfo> {
	sys::info(pid)
}

/// The process `pid`, for a check that must not miss one the caller may
/// signal.
///
/// `Ok(None)` only when the failed read proves no signal of the caller's
/// reaches it: it exited (`ESRCH`), or the read was refused (`ENOENT`,
/// `EACCES`, `EPERM`: another user's process under `hidepid`) and
/// `kill(pid, 0)` confirms the caller can signal no such process. `Err` for
/// any other failure, which proves nothing: no descriptor or memory left, an
/// I/O error, a line that does not parse, or a refused read of a process the
/// caller can still signal (no `/proc`, another pid namespace's, or a
/// set-user-ID child the caller started).
pub fn read(pid: i32) -> io::Result<Option<ProcInfo>> {
	match sys::read(pid) {
		Ok(found) => Ok(Some(found)),
		Err(error) if out_of_reach(pid, &error) => Ok(None),
		Err(error) => Err(error),
	}
}

/// Whether `error`, a failure to read the process `pid`, proves that no
/// signal of the caller's reaches it (see [`read`]).
pub(crate) fn out_of_reach(pid: i32, error: &io::Error) -> bool {
	match error.raw_os_error() {
		Some(libc::ESRCH) => true,
		// SAFETY: signal 0 sends nothing; it only checks the pid.
		Some(libc::ENOENT | libc::EACCES | libc::EPERM) => (unsafe { libc::kill(pid, 0) }) != 0,
		_ => false,
	}
}

/// The current instant in [`ProcInfo::start`] units: every process that
/// exists has `start <= now()`, and one started after the call has
/// `start >= ` the returned value (a "since" mark for containment checks).
///
/// Linux: `CLOCK_BOOTTIME` floored to clock ticks with integer math, the
/// same floor the kernel applies to `/proc/<pid>/stat` field 22 (parsing
/// `/proc/uptime` as a float can be a tick off). macOS: µs since the epoch,
/// like `pbi_start_tvsec`/`usec` (a wall clock: a step back in time breaks
/// the second guarantee).
pub fn now() -> io::Result<u64> {
	sys::now()
}

/// Processes whose session is `sid`, excluding the caller.
pub fn session_members(sid: i32) -> io::Result<Vec<ProcInfo>> {
	members(|p| p.sid == sid)
}

/// Processes whose process group is `pgid`, excluding the caller.
pub fn group_members(pgid: i32) -> io::Result<Vec<ProcInfo>> {
	members(|p| p.pgid == pgid)
}

fn members(pred: impl Fn(&ProcInfo) -> bool) -> io::Result<Vec<ProcInfo>> {
	let me = std::process::id() as i32;
	let mut all = list()?;
	all.retain(|p| p.pid != me && pred(p));
	Ok(all)
}

/// Signal every member of session `sid` (identity-pinned, zombies skipped);
/// returns the members signalled.
pub fn kill_session(sid: i32, sig: Signal) -> io::Result<Vec<ProcInfo>> {
	signal_all(session_members(sid)?, sig)
}

/// Signal every member of process group `pgid` (identity-pinned, zombies
/// skipped); returns the members signalled.
pub fn kill_group(pgid: i32, sig: Signal) -> io::Result<Vec<ProcInfo>> {
	signal_all(group_members(pgid)?, sig)
}

/// Signals every one of `procs` that is not a zombie, and continues each
/// stopped one it signalled; returns those it signalled.
fn signal_all(mut procs: Vec<ProcInfo>, sig: Signal) -> io::Result<Vec<ProcInfo>> {
	procs.retain(|p| p.state != ProcState::Zombie);
	let mut sent = Vec::with_capacity(procs.len());
	for p in procs {
		if signal_pinned(&p, sig)? {
			if p.state == ProcState::Stopped {
				let _ = sys::signal_pinned(&p, libc::SIGCONT);
			}
			sent.push(p);
		}
	}
	Ok(sent)
}

/// Send `sig` to `p` if the pid still names the process that was scanned.
/// `Ok(false)` when it has exited or the pid now names another process.
pub fn signal_pinned(p: &ProcInfo, sig: Signal) -> io::Result<bool> {
	sys::signal_pinned(p, i32::from(sig.number(Platform::current())))
}

/// A pidfd of whichever process holds `pid` now
/// ([`omp_builtins::proc_sys::pidfd_open`]).
///
/// # Errors
///
/// A failure that shows neither the process gone nor pidfds unavailable.
#[cfg(target_os = "linux")]
pub(crate) fn pidfd_open(pid: i32) -> io::Result<omp_builtins::proc_sys::Pidfd> {
	omp_builtins::proc_sys::pidfd_open(pid)
}

/// `roots` and every process descended from them in `table`, a snapshot of
/// the process table.
///
/// Descendants are their children, the children's children, and so on,
/// widened by every member of a process group or session a process of the
/// set leads. The widening keeps what a dying parent leaves to init: a
/// debugger's inferior in a group of its own, a `setsid` daemon, a job's
/// `(cmd &)` subshell. Take it before signalling any of them, while the
/// parent links still hold.
///
/// A root counts only while its pid still names the process scanned (same
/// start time). A group or session member must have started no earlier than
/// its leader (an older process with that id is in a group or session of a
/// recycled pid), and the caller's own process, group and session are never
/// taken in.
pub fn family(table: &[ProcInfo], roots: &[ProcInfo]) -> Vec<ProcInfo> {
	let me = std::process::id() as i32;
	// SAFETY: plain syscalls without pointer arguments.
	let (my_pgid, my_sid) = unsafe { (libc::getpgid(0), libc::getsid(0)) };
	let mut by_parent: HashMap<i32, Vec<usize>> = HashMap::new();
	let mut by_group: HashMap<i32, Vec<usize>> = HashMap::new();
	let mut by_session: HashMap<i32, Vec<usize>> = HashMap::new();
	for (i, p) in table.iter().enumerate() {
		by_parent.entry(p.ppid).or_default().push(i);
		if p.pgid != my_pgid {
			by_group.entry(p.pgid).or_default().push(i);
		}
		if p.sid != my_sid {
			by_session.entry(p.sid).or_default().push(i);
		}
	}
	let mut taken = vec![false; table.len()];
	let mut queue = Vec::new();
	for (i, p) in table.iter().enumerate() {
		if p.pid != me && roots.iter().any(|r| r.pid == p.pid && r.start == p.start) {
			taken[i] = true;
			queue.push(i);
		}
	}
	while let Some(i) = queue.pop() {
		let leader = &table[i];
		let linked = [&by_parent, &by_group, &by_session]
			.into_iter()
			.filter_map(|index| index.get(&leader.pid))
			.flatten();
		for &j in linked {
			if !taken[j] && table[j].pid != me && table[j].start >= leader.start {
				taken[j] = true;
				queue.push(j);
			}
		}
	}
	table
		.iter()
		.zip(taken)
		.filter(|&(_, taken)| taken)
		.map(|(p, _)| p.clone())
		.collect()
}

/// Send signal number `sig` to each of `procs` that still is the process
/// scanned; returns the number of processes signalled.
///
/// Zombies are skipped. Each stopped one then gets `SIGCONT`: a stopped
/// process acts on `TERM` only once continued, and one whose tracer is gone
/// stays stopped forever. A process that refuses (`EPERM`, a setuid member)
/// does not spare the rest.
pub fn signal_each<'a>(
	procs: impl IntoIterator<Item = &'a ProcInfo>,
	sig: i32,
) -> io::Result<usize> {
	let mut sent = 0;
	let mut complete = Ok(());
	for p in procs.into_iter().filter(|p| p.state != ProcState::Zombie) {
		match sys::signal_pinned(p, sig) {
			Ok(true) => {
				sent += 1;
				if p.state == ProcState::Stopped {
					let continued = sys::signal_pinned(p, libc::SIGCONT).map(drop);
					complete = complete.and(continued);
				}
			},
			Ok(false) => {},
			Err(error) => complete = complete.and(Err(error)),
		}
	}
	complete.map(|()| sent)
}

/// Split a Linux `/proc/<pid>/stat` line into `(comm, fields after comm)`.
/// The command name may itself contain spaces and parentheses, so it ends at
/// the *last* `)`.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux-only outside tests; the parser is tested everywhere")
)]
fn split_stat(line: &[u8]) -> Option<(&[u8], impl Iterator<Item = &[u8]>)> {
	let open = line.iter().position(|&b| b == b'(')?;
	let close = line.iter().rposition(|&b| b == b')')?;
	let comm = line.get(open + 1..close)?;
	let rest = line.get(close + 1..)?;
	Some((
		comm,
		rest
			.split(u8::is_ascii_whitespace)
			.filter(|f| !f.is_empty()),
	))
}

/// Parse a Linux `/proc/<pid>/stat` line.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux-only outside tests; the parser is tested everywhere")
)]
fn parse_stat(pid: i32, line: &[u8]) -> Option<ProcInfo> {
	fn num<T: std::str::FromStr>(f: &[u8]) -> Option<T> {
		std::str::from_utf8(f).ok()?.parse().ok()
	}
	let (comm, fields) = split_stat(line)?;
	let fields: Vec<&[u8]> = fields.take(20).collect();
	let state = match fields.first()?.first()? {
		b'R' => ProcState::Running,
		b'S' | b'D' => ProcState::Sleeping,
		b'T' | b't' => ProcState::Stopped,
		// `X` (dead): the zombie was taken by its parent's wait, or nobody
		// waits for it, and it is being released; it no longer runs and its
		// pid is about to be freed (`task_state_array` in fs/proc/array.c;
		// `wait_task_zombie` and `exit_notify` in kernel/exit.c). gVisor writes
		// `X (dead)` for its dead tasks too (pkg/sentry/kernel/task_sched.go).
		b'Z' | b'X' => ProcState::Zombie,
		_ => ProcState::Other,
	};
	Some(ProcInfo {
		pid,
		ppid: num(fields.get(1)?)?,
		pgid: num(fields.get(2)?)?,
		sid: num(fields.get(3)?)?,
		state,
		name: BString::from(comm),
		start: num(fields.get(19)?)?,
	})
}

/// A `Z` leader with another unreleased thread still belongs to a running
/// process. Linux and gVisor count the exited leader in `num_threads`
/// (field 20); `X` is dead regardless of that count. (`/proc/<pid>/task`
/// would name the threads, but gVisor stops listing it once the leader has
/// exited.)
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux-only outside tests; the rule is tested everywhere")
)]
fn live_leader(mut p: ProcInfo, line: &[u8]) -> ProcInfo {
	let Some((_, mut fields)) = split_stat(line) else {
		return p;
	};
	let zombie_letter = fields.next().and_then(<[u8]>::first) == Some(&b'Z');
	let threads = fields
		.nth(16)
		.and_then(|count| std::str::from_utf8(count).ok()?.parse::<u32>().ok());
	if zombie_letter && threads.is_some_and(|count| count > 1) {
		p.state = ProcState::Other;
	}
	p
}

#[cfg(target_os = "linux")]
mod sys {
	use std::{
		fs,
		io::{self, Read},
		os::fd::AsRawFd,
	};

	use omp_builtins::proc_sys::{self, Pidfd};

	use super::{ProcInfo, live_leader, parse_stat};

	pub fn list() -> io::Result<Vec<ProcInfo>> {
		let mut out = Vec::new();
		for entry in fs::read_dir("/proc")? {
			let Ok(entry) = entry else { continue };
			let Some(pid) = entry
				.file_name()
				.to_str()
				.and_then(|n| n.parse::<i32>().ok())
			else {
				continue;
			};
			// The process may exit between readdir and the read.
			if let Some(p) = info(pid) {
				out.push(p);
			}
		}
		Ok(out)
	}

	pub fn info(pid: i32) -> Option<ProcInfo> {
		read(pid).ok()
	}

	#[cfg(any(test, feature = "test-support"))]
	thread_local! {
		/// Reads of `/proc/<pid>/stat` on this thread fail with the paired
		/// `errno`, for that pid (`None`: every pid): `/proc` absent, or one
		/// process's read refused, without the kernel's help.
		pub(crate) static FAIL_READS: std::cell::RefCell<Vec<(Option<i32>, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };
		/// Refused signals on this thread, independent of table reads.
		pub(crate) static FAIL_SIGNALS: std::cell::RefCell<Vec<(i32, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };
		/// While set, the pid of each read of `/proc/<pid>/stat` on this
		/// thread (see [`super::record_stat_reads`]).
		pub(crate) static STAT_READS: std::cell::RefCell<Option<Vec<i32>>> =
			const { std::cell::RefCell::new(None) };
	}

	/// `/proc/<pid>/stat`, parsed; `InvalidData` for a line that does not
	/// parse.
	pub(super) fn read(pid: i32) -> io::Result<ProcInfo> {
		#[cfg(any(test, feature = "test-support"))]
		STAT_READS.with_borrow_mut(|reads| {
			if let Some(reads) = reads {
				reads.push(pid);
			}
		});
		#[cfg(any(test, feature = "test-support"))]
		if let Some(errno) = FAIL_READS.with_borrow(|fails| {
			fails
				.iter()
				.find(|(at, _)| at.is_none_or(|at| at == pid))
				.map(|&(_, errno)| errno)
		}) {
			return Err(io::Error::from_raw_os_error(errno));
		}
		let mut file = fs::File::open(format!("/proc/{pid}/stat"))?;
		// The kernel hands over the whole line in one read when it fits (52
		// numbers and a name of at most 64 bytes do); `fs::read` grows from
		// 32 bytes a read at a time (a spawn reads its child's).
		let mut buf = [0; 1024];
		let n = file.read(&mut buf)?;
		// A longer line is read to its end; either way the line is parsed and
		// judged on one path.
		let mut long = Vec::new();
		let line = if n < buf.len() {
			&buf[..n]
		} else {
			long.extend_from_slice(&buf);
			file.read_to_end(&mut long)?;
			&long[..]
		};
		parse_stat(pid, line)
			.map(|p| live_leader(p, line))
			.ok_or_else(|| io::ErrorKind::InvalidData.into())
	}

	pub fn now() -> io::Result<u64> {
		// SAFETY: plain call without pointer arguments.
		let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
		let hz = u128::try_from(hz).map_err(|_| io::Error::last_os_error())?;
		let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
		// SAFETY: `ts` is writable for the call.
		if unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &raw mut ts) } != 0 {
			return Err(io::Error::last_os_error());
		}
		let ns = ts.tv_sec as u128 * 1_000_000_000 + ts.tv_nsec as u128;
		Ok((ns * hz / 1_000_000_000) as u64)
	}

	pub fn signal_pinned(p: &ProcInfo, sig: i32) -> io::Result<bool> {
		#[cfg(any(test, feature = "test-support"))]
		if let Some(errno) = FAIL_SIGNALS.with_borrow(|fails| {
			fails
				.iter()
				.find(|(pid, _)| *pid == p.pid)
				.map(|&(_, errno)| errno)
		}) {
			return Err(io::Error::from_raw_os_error(errno));
		}
		let pidfd = match proc_sys::pidfd_open(p.pid)? {
			Pidfd::Open(fd) => Some(fd),
			Pidfd::Gone => return Ok(false),
			// Kernels before 5.3, or a seccomp/LSM policy: recheck start time.
			Pidfd::Unavailable => None,
		};
		// With the pidfd open the pid cannot be reused for another process
		// while we check that it still names the scanned one.
		if info(p.pid).is_none_or(|now| now.start != p.start) {
			return Ok(false);
		}
		let rc = match &pidfd {
			// SAFETY: the pidfd is open for the call; a null siginfo makes the
			// kernel fill in what kill(2) would.
			Some(fd) => unsafe {
				libc::syscall(
					libc::SYS_pidfd_send_signal,
					fd.as_raw_fd(),
					sig,
					std::ptr::null::<libc::siginfo_t>(),
					0,
				) as i32
			},
			// SAFETY: plain syscall without pointer arguments.
			None => unsafe { libc::kill(p.pid, sig) },
		};
		if rc == 0 {
			return Ok(true);
		}
		let e = io::Error::last_os_error();
		if e.raw_os_error() == Some(libc::ESRCH) {
			Ok(false)
		} else {
			Err(e)
		}
	}
}

#[cfg(target_os = "macos")]
mod sys {
	use std::{ffi::CStr, io, mem, ptr};

	use bstr::BString;
	use omp_builtins::proc_sys;

	use super::{ProcInfo, ProcState};

	pub fn list() -> io::Result<Vec<ProcInfo>> {
		// SAFETY: a null buffer with size 0 is libproc's sizing query.
		let reported =
			super::listallpids_count(unsafe { libc::proc_listallpids(ptr::null_mut(), 0) })?;
		// Leave room for processes started since the sizing query.
		let capacity = reported.saturating_mul(2).max(1024);
		let mut pids = vec![0i32; capacity];
		let bytes = i32::try_from(capacity * mem::size_of::<i32>())
			.map_err(|e| io::Error::new(io::ErrorKind::OutOfMemory, e))?;
		// SAFETY: `pids` is writable for `bytes` bytes; libproc writes at most
		// that and returns the number of pids.
		let n = super::listallpids_count(unsafe {
			libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes)
		})?;
		pids.truncate(n.min(capacity));
		Ok(pids
			.into_iter()
			.filter(|&pid| pid > 0)
			.filter_map(info)
			.collect())
	}

	/// `PROC_PIDTBSDINFO` of `pid`. libproc's `proc_pidinfo` returns 0 and
	/// sets `errno` when the call fails; a short answer is `InvalidData`.
	fn bsdinfo(pid: i32) -> io::Result<libc::proc_bsdinfo> {
		// SAFETY: proc_bsdinfo is plain C integers and arrays, valid zeroed.
		let mut bi: libc::proc_bsdinfo = unsafe { mem::zeroed() };
		let size = mem::size_of::<libc::proc_bsdinfo>() as i32;
		// SAFETY: `bi` is writable for `size` bytes; arg 1 includes zombies.
		let got =
			unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 1, (&raw mut bi).cast(), size) };
		if got <= 0 {
			return Err(io::Error::last_os_error());
		}
		if got < size {
			return Err(io::ErrorKind::InvalidData.into());
		}
		Ok(bi)
	}

	fn c_name(raw: &[libc::c_char]) -> &[u8] {
		// SAFETY: `c_char` and `u8` have the same size and alignment.
		let bytes: &[u8] = unsafe { std::slice::from_raw_parts(raw.as_ptr().cast(), raw.len()) };
		CStr::from_bytes_until_nul(bytes).map_or(bytes, CStr::to_bytes)
	}

	pub fn info(pid: i32) -> Option<ProcInfo> {
		read(pid).ok()
	}

	pub(super) fn read(pid: i32) -> io::Result<ProcInfo> {
		let bi = match bsdinfo(pid) {
			// The kernel keeps this record of another user's process from us.
			// Such a process still links ours to their ancestors.
			Err(refused) if refused.raw_os_error() == Some(libc::EPERM) => {
				return read_any_users(pid).ok_or(refused);
			},
			read => read?,
		};
		let name = c_name(&bi.pbi_name);
		let name = if name.is_empty() {
			c_name(&bi.pbi_comm)
		} else {
			name
		};
		Ok(ProcInfo {
			pid,
			ppid: bi.pbi_ppid as i32,
			pgid: bi.pbi_pgid as i32,
			sid: session(pid),
			state: state(bi.pbi_status),
			name: BString::from(name),
			start: start(bi.pbi_start_tvsec, bi.pbi_start_tvusec),
		})
	}

	/// `pid` from the record that is open to every user, with the same start
	/// time as in the full one; the name is cut to 16 bytes.
	fn read_any_users(pid: i32) -> Option<ProcInfo> {
		let record = proc_sys::kinfo_proc(pid)?;
		let (seconds, micros) = record.start_time()?;
		Some(ProcInfo {
			pid,
			ppid: record.ppid(),
			pgid: record.pgid(),
			sid: session(pid),
			state: state(record.status()),
			name: BString::from(record.comm()),
			start: start(seconds, micros),
		})
	}

	fn session(pid: i32) -> i32 {
		// SAFETY: plain syscall without pointer arguments.
		unsafe { libc::getsid(pid) }
	}

	const fn state(status: u32) -> ProcState {
		match status {
			2 => ProcState::Running,  // SRUN
			3 => ProcState::Sleeping, // SSLEEP
			4 => ProcState::Stopped,  // SSTOP
			5 => ProcState::Zombie,   // SZOMB
			_ => ProcState::Other,
		}
	}

	const fn start(seconds: u64, micros: u64) -> u64 {
		seconds.saturating_mul(1_000_000).saturating_add(micros)
	}

	pub fn now() -> io::Result<u64> {
		let since = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_err(io::Error::other)?;
		Ok(since.as_micros() as u64)
	}

	pub fn signal_pinned(p: &ProcInfo, sig: i32) -> io::Result<bool> {
		if info(p.pid).is_none_or(|now| now.start != p.start) {
			return Ok(false);
		}
		// SAFETY: plain syscall without pointer arguments.
		if unsafe { libc::kill(p.pid, sig) } == 0 {
			return Ok(true);
		}
		let e = io::Error::last_os_error();
		if e.raw_os_error() == Some(libc::ESRCH) {
			Ok(false)
		} else {
			Err(e)
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A failed assertion or runner termination also ends this fixture when
	/// the spawning test thread exits.
	fn sleeper() -> std::process::Command {
		let mut command = std::process::Command::new("sleep");
		command.arg(crate::testkit::child::LIFETIME.as_secs().to_string());
		crate::testkit::child::dies_with_this_process(&mut command);
		command
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn launchd_is_read_though_it_is_roots() {
		let launchd = info(1).expect("no record of launchd");
		assert_eq!((launchd.ppid, launchd.name.as_slice()), (0, &b"launchd"[..]));
		assert_ne!(launchd.start, 0, "launchd's start time");
	}

	/// A service owns what runs below its `sudo`, and only the parents tell.
	/// Each start time is checked too, since it pins a signal to its target.
	#[test]
	#[cfg_attr(
		not(target_os = "macos"),
		ignore = "needs `sudo` without a password; macOS alone hides records of other users"
	)]
	fn parents_are_read_up_through_sudo() {
		use std::{
			io::BufRead as _,
			process::{Command, Stdio},
		};

		/// Owner, parent, group and start of `pid`, which `ps` reads whoever
		/// owns it.
		fn ps(pid: i32) -> (u32, i32, i32, String) {
			let out = Command::new("ps")
				.args(["-o", "uid=", "-o", "ppid=", "-o", "pgid=", "-o", "lstart=", "-p"])
				.arg(pid.to_string())
				.envs([("LC_ALL", "C"), ("TZ", "UTC")])
				.output()
				.expect("start ps");
			let row = String::from_utf8_lossy(&out.stdout);
			let row: Vec<&str> = row.split_whitespace().collect();
			let [uid, ppid, pgid, started @ ..] = row.as_slice() else {
				panic!("ps has no process {pid}: {out:?}");
			};
			let number = |field: &str| field.parse().expect("a number from ps");
			(uid.parse().expect("a uid"), number(ppid), number(pgid), started.join(" "))
		}

		let mut service = match crate::testkit::child::below_sudo() {
			Ok(service) => service,
			Err(why) => {
				eprintln!("parents_are_read_up_through_sudo: skipped: {why}");
				return;
			},
		};
		// The last process reads to the end of a pipe that only this test holds
		// open, so the chain ends with the test, however that ends.
		let mut service = service
			.args(["sh", "-c", "echo $$; read -r _"])
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.spawn()
			.unwrap();
		let mut line = String::new();
		std::io::BufReader::new(service.stdout.take().unwrap())
			.read_line(&mut line)
			.unwrap();
		let mut pid: i32 = line
			.trim()
			.parse()
			.unwrap_or_else(|_| panic!("the process below sudo gave no pid: {line:?}"));

		let table = list().unwrap();
		let mut owners = Vec::new();
		let mut child_start = u64::MAX;
		loop {
			let (uid, ppid, pgid, started) = ps(pid);
			let p = table
				.iter()
				.find(|p| p.pid == pid)
				.unwrap_or_else(|| panic!("no record of process {pid}, of uid {uid}"));
			assert_eq!((p.ppid, p.pgid), (ppid, pgid), "parent and group of process {pid}");
			assert!(matches!(p.state, ProcState::Running | ProcState::Sleeping), "{p:?}");
			assert!(p.start > 0 && p.start <= child_start, "{p:?} starts after {child_start}");
			// Linux counts from the boot, in ticks, which no date gives exactly.
			if cfg!(target_os = "macos") {
				let date = Command::new("date")
					.args(["-u", "-r", &(p.start / 1_000_000).to_string(), "+%a %b %e %T %Y"])
					.env("LC_ALL", "C")
					.output()
					.expect("start date");
				let date = String::from_utf8_lossy(&date.stdout);
				let date: Vec<&str> = date.split_whitespace().collect();
				assert_eq!(date.join(" "), started, "start of process {pid}");
			}
			if uid == 0 {
				assert_eq!(p.name, "sudo");
			}
			owners.push(uid);
			if pid == service.id() as i32 {
				break;
			}
			(pid, child_start) = (p.ppid, p.start);
		}
		assert!(owners.contains(&0), "no process of root's in the chain: {owners:?}");
		service.wait().unwrap();
	}

	/// A count from `proc_listallpids` is one only above 0: libproc gives 0
	/// for a failed system call, and a list of every process holds the
	/// caller, so 0 and a negative count are failures, not an empty table.
	#[test]
	fn a_process_count_of_none_is_a_failure() {
		assert_eq!(listallpids_count(3).ok(), Some(3), "a list of 3");
		for n in [0, -1] {
			assert!(listallpids_count(n).is_err(), "proc_listallpids's answer {n} read as a count");
		}
	}

	#[test]
	fn stat_lines_with_hostile_command_names_parse() {
		let line = b"4242 (a) b (c) R 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0\n";
		let p = parse_stat(4242, line).unwrap();
		assert_eq!(p.name, "a) b (c");
		assert_eq!((p.ppid, p.pgid, p.sid), (1, 4242, 4242));
		assert_eq!(p.state, ProcState::Running);
		assert_eq!(p.start, 987654);
		assert!(parse_stat(1, b"1 (init) Z 0").is_none(), "truncated line");
	}

	/// A process read between its parent's wait and its release shows `X`
	/// (dead). It has exited, as a zombie has: every caller that asks
	/// whether a process still runs checks for [`ProcState::Zombie`].
	#[test]
	fn a_dead_process_reads_as_exited() {
		let line = |state: &str| {
			format!(
				"4242 (sleep) {state} 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0\n"
			)
		};
		for state in ["X", "Z"] {
			let p = parse_stat(4242, line(state).as_bytes()).expect("parses");
			assert_eq!(p.state, ProcState::Zombie, "state {state}");
			assert_eq!(p.start, 987654);
		}
		let p = parse_stat(4242, line("R").as_bytes()).expect("parses");
		assert_eq!(p.state, ProcState::Running, "the control: a running process");
	}

	#[test]
	fn the_scan_sees_this_process_and_its_session() {
		let me = std::process::id() as i32;
		let p = info(me).expect("own process");
		// SAFETY: plain syscalls without pointer arguments.
		let (pgid, sid) = unsafe { (libc::getpgid(0), libc::getsid(0)) };
		assert_eq!((p.pgid, p.sid), (pgid, sid));
		assert!(list().unwrap().iter().any(|q| q.pid == me));
		assert!(
			!session_members(sid).unwrap().iter().any(|q| q.pid == me),
			"members exclude the caller"
		);
	}

	#[test]
	fn now_brackets_process_start_times() {
		let me = info(std::process::id() as i32).unwrap();
		let since = now().unwrap();
		assert!(me.start <= since, "an existing process started before now()");
		// Linux start times have clock-tick (10 ms) resolution.
		std::thread::sleep(std::time::Duration::from_millis(30));
		let mut child = sleeper().spawn().unwrap();
		let start = info(child.id() as i32).unwrap().start;
		child.kill().unwrap();
		child.wait().unwrap();
		assert!(start >= since, "a later child started at or after the mark: {start} < {since}");
		assert!(start <= now().unwrap());
	}

	#[test]
	fn a_zombie_line_with_another_thread_reads_as_other() {
		let line = |state: &str, threads: u32| {
			format!(
				"4242 (a) b) {state} 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 {threads} 0 987654 \
				 0 0\n"
			)
		};
		let read = |state, threads| {
			let line = line(state, threads);
			live_leader(parse_stat(4242, line.as_bytes()).unwrap(), line.as_bytes()).state
		};
		assert_eq!(read("Z", 2), ProcState::Other, "the leader exited, a thread runs");
		assert_eq!(read("Z", 3), ProcState::Other);
		assert_eq!(read("Z", 1), ProcState::Zombie, "only the exited leader is left");
		assert_eq!(read("X", 2), ProcState::Zombie, "X (dead) has exited whatever the count");
		assert_eq!(read("S", 2), ProcState::Sleeping, "a running leader keeps its state");
	}

	/// Only the re-executed helper may end its leader thread.
	#[cfg(target_os = "linux")]
	const HELPER: &str = "PI_SHELL_LEADER_EXIT_HELPER";

	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run in a child process by LeaderGone::start"]
	fn leader_exits_first() {
		extern "C" fn end_this_thread(_: libc::c_int) {
			// SAFETY: ends the calling thread alone; the process runs on.
			unsafe { libc::syscall(libc::SYS_exit, 0) };
		}
		if std::env::var_os(HELPER).is_none() {
			return;
		}
		// SAFETY: a handler for a signal only this process sends itself.
		unsafe { libc::signal(libc::SIGUSR1, end_this_thread as *const () as libc::sighandler_t) };
		let me = std::process::id() as i32;
		// SAFETY: the process id is the leader's thread id.
		unsafe { libc::syscall(libc::SYS_tgkill, me, me, libc::SIGUSR1) };
		loop {
			std::thread::park();
		}
	}

	/// A process-group leader with an exited main thread; reaped on drop.
	#[cfg(target_os = "linux")]
	struct LeaderGone(std::process::Child);

	#[cfg(target_os = "linux")]
	impl LeaderGone {
		fn start() -> Self {
			use std::os::unix::process::CommandExt;
			let child = std::process::Command::new(std::env::current_exe().unwrap())
				.args(["--ignored", "--exact", "sys::proc::tests::leader_exits_first"])
				.env(HELPER, "1")
				.process_group(0)
				.stdout(std::process::Stdio::null())
				.stderr(std::process::Stdio::null())
				.spawn()
				.unwrap();
			let gone = Self(child);
			wait_for_zombie_line(gone.pid(), "the helper's leader exits");
			let status = std::fs::read_to_string(format!("/proc/{}/status", gone.pid())).unwrap();
			assert!(
				status.lines().any(|l| l
					.strip_prefix("Threads:")
					.is_some_and(|n| n.trim().parse::<u32>().is_ok_and(|n| n > 1))),
				"the helper kept no live thread (did --exact select leader_exits_first?): {status}"
			);
			gone
		}

		fn pid(&self) -> i32 {
			self.0.id() as i32
		}

		fn kill_unreaped(&mut self) {
			self.0.kill().unwrap();
			// SAFETY: the unreaped child's pid still names it.
			let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, self.pid(), 0) } as libc::c_int;
			assert!(fd >= 0, "pidfd_open: {}", std::io::Error::last_os_error());
			let mut poll = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
			// SAFETY: one valid pollfd; 30 s only bounds a hang.
			let ready = unsafe { libc::poll(&raw mut poll, 1, 30_000) };
			// SAFETY: this pidfd belongs to the test.
			unsafe { libc::close(fd) };
			assert_eq!(ready, 1, "the killed child's threads did not all exit in 30 s");
		}
	}

	#[cfg(target_os = "linux")]
	impl Drop for LeaderGone {
		fn drop(&mut self) {
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	#[cfg(target_os = "linux")]
	fn wait_for_zombie_line(pid: i32, what: &str) {
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
		while std::fs::read(format!("/proc/{pid}/stat"))
			.ok()
			.and_then(|line| split_stat(&line)?.1.next()?.first().copied())
			!= Some(b'Z')
		{
			assert!(std::time::Instant::now() < deadline, "{what}: no Z line in 30 s");
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_group_kill_reaches_a_process_whose_leader_has_exited() {
		use std::os::unix::process::ExitStatusExt;
		let mut gone = LeaderGone::start();
		let pid = gone.pid();
		let read = info(pid).map(|p| p.state);
		let sent = kill_group(pid, Signal::Kill).unwrap();
		assert!(
			sent.iter().any(|p| p.pid == pid),
			"the kill skipped a live process (read as {read:?}): {sent:?}"
		);
		assert_eq!(gone.0.wait().unwrap().signal(), Some(libc::SIGKILL));
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_process_with_only_its_exited_leader_left_stays_a_zombie() {
		use std::os::unix::process::CommandExt;
		let mut child = std::process::Command::new("/bin/true")
			.process_group(0)
			.spawn()
			.unwrap();
		let pid = child.id() as i32;
		wait_for_zombie_line(pid, "true exits");
		assert_eq!(info(pid).map(|p| p.state), Some(ProcState::Zombie));
		assert!(kill_group(pid, Signal::Kill).unwrap().is_empty(), "a zombie is not signalled");
		assert!(child.wait().unwrap().success());

		let mut gone = LeaderGone::start();
		gone.kill_unreaped();
		assert_eq!(info(gone.pid()).map(|p| p.state), Some(ProcState::Zombie), "after every thread");
		assert!(
			kill_group(gone.pid(), Signal::Kill).unwrap().is_empty(),
			"a zombie is not signalled"
		);
	}

	#[test]
	fn pinned_signal_skips_a_process_whose_start_time_changed() {
		let mut child = sleeper().spawn().unwrap();
		let pid = child.id() as i32;
		let mut p = info(pid).unwrap();
		p.start = p.start.wrapping_add(1);
		assert!(!signal_pinned(&p, Signal::Kill).unwrap(), "impostor identity is not signalled");
		assert!(child.try_wait().unwrap().is_none());
		p.start = p.start.wrapping_sub(1);
		assert!(signal_pinned(&p, Signal::Kill).unwrap());
		let status = child.wait().unwrap();
		assert!(!status.success());
	}

	/// Kills the process it holds when dropped, if that still runs: a
	/// fixture process the test cannot reap, even when the test fails.
	#[cfg(target_os = "linux")]
	struct Stray(ProcInfo);

	#[cfg(target_os = "linux")]
	impl Drop for Stray {
		fn drop(&mut self) {
			let _ = signal_pinned(&self.0, Signal::Kill);
		}
	}

	/// The race of a session sweep ([`kill_session`]: a scan of the process
	/// table, then a signal to each live member it read), in its order: the
	/// scan reads the session's leader running; the leader then exits, and
	/// its parent reaps it while another process of the session runs on, so
	/// its pid still names the session and its group, but no process; then
	/// the signals go out. The leader is passed over as exited, and the
	/// member is still killed. The leader goes first, so a sweep that stopped
	/// at it would leave the member unsignalled. `pidfd_open` of that pid
	/// fails with `EINVAL` before Linux 6.16 and with `ESRCH` from 6.16 on.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_session_kill_passes_over_a_leader_reaped_after_the_scan() {
		use std::{
			io::BufRead as _,
			os::unix::process::CommandExt as _,
			process::{Command, Stdio},
		};
		let sleep = crate::testkit::child::on_path("sleep");
		let lifetime = crate::testkit::child::LIFETIME.as_secs();
		let mut leader = Command::new("/bin/sh");
		leader
			.args(["-c", &format!("{sleep} {lifetime} & echo $!; wait")])
			.stdout(Stdio::piped());
		crate::testkit::child::dies_with_this_process(&mut leader);
		// SAFETY: setsid is async-signal-safe.
		unsafe {
			leader.pre_exec(|| {
				libc::setsid();
				Ok(())
			});
		}
		let mut leader = leader.spawn().unwrap();
		let sid = leader.id() as i32;
		let mut line = String::new();
		std::io::BufReader::new(leader.stdout.take().unwrap())
			.read_line(&mut line)
			.unwrap();
		let member = Stray(info(line.trim().parse().unwrap()).expect("the member runs"));
		let mut scanned = session_members(sid).unwrap();
		// The leader first, whatever order the scan read them in.
		scanned.sort_by_key(|p| p.pid != sid);
		let read: Vec<i32> = scanned.iter().map(|p| p.pid).collect();
		assert_eq!(
			read,
			[sid, member.0.pid],
			"the scan reads the leader and the member: {scanned:?}"
		);
		leader.kill().unwrap();
		leader.wait().unwrap();
		assert!(info(sid).is_none(), "the leader is reaped");
		assert_eq!(info(member.0.pid).map(|p| p.sid), Some(sid), "the member's session");
		let sent = signal_all(scanned, Signal::Kill).expect("the reaped leader is passed over");
		let sent: Vec<i32> = sent.iter().map(|p| p.pid).collect();
		assert_eq!(sent, [member.0.pid], "the member alone is signalled");
	}
}

/// Test support for checks that need a process short of descriptors: each
/// runs as an ignored test of this binary in a child process, which lowers
/// its own descriptor limit.
#[cfg(all(test, target_os = "linux"))]
pub(crate) mod short_of_descriptors {
	/// The variable naming the pid a child test judges.
	const PID: &str = "PI_SHELL_TEST_PROBE_PID";

	/// Runs the ignored test `test` (its whole path) in a child process of
	/// this test binary, to judge `pid`: `Err` with the child's output
	/// unless it ran, and passed. The caller cleans up before it asserts.
	pub(crate) fn run(test: &str, pid: u32) -> Result<(), String> {
		let probe = std::process::Command::new(std::env::current_exe().unwrap())
			.args(["--exact", test, "--ignored", "--nocapture", "--test-threads=1"])
			.env(PID, pid.to_string())
			.output()
			.unwrap();
		let out = String::from_utf8_lossy(&probe.stdout);
		let err = String::from_utf8_lossy(&probe.stderr);
		if !probe.status.success() {
			return Err(format!("{test} failed: {out}{err}"));
		}
		if !out.contains("1 passed") {
			return Err(format!("{test} did not run: {out}{err}"));
		}
		Ok(())
	}

	/// In the child test, the pid to judge; `None` when no parent test
	/// started it (`--include-ignored` runs it on its own, with nothing to
	/// judge).
	pub(crate) fn pid() -> Option<i32> {
		std::env::var(PID)
			.ok()
			.map(|pid| pid.parse().expect("a pid"))
	}

	/// No file opens from now on in this process.
	pub(crate) fn leave_none() {
		limit(0);
	}

	fn limit(files: u64) {
		let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		// SAFETY: `limit` is writable for the call.
		assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) }, 0);
		limit.rlim_cur = files;
		// SAFETY: `limit` is readable for the call; this process only.
		assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit) }, 0);
	}
}
