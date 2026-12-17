//! The processes of one run of a shell (`process_support`'s
//! `Run::go_signalled`): found by the run's own entry in their environment
//! and by their lineage, and ended only once both prove them the run's.

#[cfg(target_os = "linux")]
use std::{
	fs,
	os::fd::{AsRawFd as _, OwnedFd},
};
use std::{io, time::Instant};

/// A process named for good: its pid and its start time ([`Facts`]), so a
/// later process that takes the pid is another.
pub type Id = (i32, u64);

/// What one look of [`kill_holding`] found.
#[derive(Debug, Default)]
pub struct Holding {
	/// Each process it killed, by its pid and command line.
	pub killed:     Vec<(i32, String)>,
	/// Each process that may be the run's ([`Known::owned`]) whose
	/// environment it could not tell, by its pid and command line (with the
	/// read's error, where the read failed): empty (a process in its
	/// `execve` has none until the new program's is set up, and Linux reads
	/// it empty then; or one started with none, `env -i`, which stays so),
	/// or unreadable.
	pub unread:     Vec<(i32, String)>,
	/// Each process that holds the run's entry but whose lineage does not
	/// reach the run ([`descends`]): never signalled.
	pub unproven:   Vec<(i32, String)>,
	/// The look reached its deadline before it had read every process.
	pub incomplete: bool,
}

/// The processes of one run [`kill_holding`] has seen so far.
#[derive(Debug, Default)]
pub struct Known {
	/// Seen holding the run's entry, with their lineage proven: the run's,
	/// also once their environment reads empty (a command in its `execve`,
	/// which keeps its pid and start time, as `exec /bin/sleep 3 >/dev/null`
	/// is just as the run sees the end of its output) or cannot be read.
	pub run:   Vec<Id>,
	/// Seen with an empty environment, their lineage reaching the run's
	/// shell or a process of [`Self::run`] or of this: maybe the run's, also
	/// once the process they came from has ended.
	pub owned: Vec<Id>,
}

/// A reader of a process's environment and command line ([`environment`]).
pub type Reader<'a> = &'a mut dyn FnMut(i32, &mut Vec<u8>) -> io::Result<(Vec<u8>, String)>;

/// One look at the processes of a run whose environment holds `entry` (a
/// whole `NAME=value`) and whose shell is `shell`, adding to `known` what
/// it finds, until `deadline` ([`Holding::incomplete`]). With `kill`, kill
/// with `SIGKILL` each process proven to be the run's, and none other:
/// - of this process's session, and not this process;
/// - holding `entry`, now or when [`Known::run`] took it;
/// - descended from the run: its parents, each named by pid and start time,
///   reach the shell, a process the run is known to have, or the reaper of this
///   process's orphans ([`orphan_reaper`]), which takes in the run's processes
///   once their parents end ([`descends`]);
/// - pinned while it is read, so the signal reaches the process that was read
///   ([`Pin`]).
///
/// The entry names the run alone: `process_support` makes it of a start
/// file in a directory each caller makes for the run (`tempfile::tempdir`),
/// so a process holds it only by inheriting the run's environment, or by
/// being given it on purpose. A process of the run that clears its
/// environment, or starts a session of its own, is missed: a leak, never a
/// kill of another's process.
///
/// Each process a test starts is of its session (no shell of these tests
/// starts a session of its own), and the session is asked of each process
/// first (`getsid`, no file to read): a machine runs tens of thousands of
/// processes, whose environments take seconds to read. A process whose
/// environment cannot be read is none of the run's unless it is known to
/// be ([`Holding::unread`]); else it is another user's, or one gone.
pub fn kill_holding(
	entry: &[u8],
	shell: Option<Id>,
	known: &mut Known,
	kill: bool,
	deadline: Instant,
) -> Holding {
	kill_holding_reading(entry, shell, known, kill, deadline, &mut environment)
}

/// [`kill_holding`] reading each environment with `read` (a test makes a
/// read fail with it).
pub fn kill_holding_reading(
	entry: &[u8],
	shell: Option<Id>,
	known: &mut Known,
	kill: bool,
	deadline: Instant,
	read: Reader<'_>,
) -> Holding {
	let this = i32::try_from(std::process::id()).unwrap_or(0);
	// SAFETY: getsid takes an integer id.
	let session = unsafe { libc::getsid(0) };
	let reaper = orphan_reaper();
	let mut buf = Vec::new();
	let mut holding = Holding::default();
	let mut marked: Vec<(Id, Facts, String, Pin)> = Vec::new();
	let mut empty: Vec<(Id, Facts, String)> = Vec::new();
	for pid in all_pids() {
		if Instant::now() >= deadline {
			holding.incomplete = true;
			break;
		}
		// SAFETY: as above; a gone process reads -1.
		if pid == this || unsafe { libc::getsid(pid) } != session {
			continue;
		}
		let Some(pin) = pin(pid) else {
			continue;
		};
		let Some(facts) = facts(pid) else {
			continue;
		};
		if facts.zombie {
			continue;
		}
		let id = (pid, facts.start);
		let read = read(pid, &mut buf);
		// Asked again with the process pinned: what was read is its.
		// SAFETY: as above.
		if unsafe { libc::getsid(pid) } != session || !pinned_still(&pin, pid) {
			continue;
		}
		match read {
			Ok((env, command)) => {
				if known.run.contains(&id) || env.split(|&b| b == 0).any(|e| e == entry) {
					marked.push((id, facts, command, pin));
				} else if env.is_empty() {
					empty.push((id, facts, command));
				}
			},
			Err(_) if known.run.contains(&id) => marked.push((id, facts, command_line(pid), pin)),
			Err(e) if known.owned.contains(&id) => {
				holding
					.unread
					.push((pid, format!("{} (environment: {e})", command_line(pid))));
			},
			Err(_) => {},
		}
	}
	// Lineage is proven until nothing more is: a process proven the run's
	// lets one below it be proven too, whatever order the pids came in.
	let mut proven = Vec::new();
	loop {
		let mut moved = false;
		let mut rest = Vec::new();
		for one in std::mem::take(&mut marked) {
			let (id, facts, ..) = &one;
			if known.run.contains(id) || descends(*facts, shell, known, reaper) {
				if !known.run.contains(id) {
					known.run.push(*id);
				}
				proven.push(one);
				moved = true;
			} else {
				rest.push(one);
			}
		}
		marked = rest;
		if !moved {
			break;
		}
	}
	for (id, _, command, _) in marked {
		holding.unproven.push((id.0, command));
	}
	loop {
		let before = known.owned.len();
		for (id, facts, _) in &empty {
			if !known.owned.contains(id) && descends(*facts, shell, known, None) {
				known.owned.push(*id);
			}
		}
		if known.owned.len() == before {
			break;
		}
	}
	for (id, _, command) in empty {
		if known.owned.contains(&id) {
			holding.unread.push((id.0, command));
		}
	}
	if kill {
		for (id, _, command, pin) in proven {
			if kill_pinned(&pin, id.0) {
				holding.killed.push((id.0, command));
			}
		}
	}
	holding
}

/// Whether the process `facts` describes descends from the run: one of its
/// parents, each named by pid and start time, is the shell, a process of
/// `known`, or `reaper`. At most 64 generations; a parent gone, the first
/// process, or a loop ends the walk unproven.
fn descends(mut facts: Facts, shell: Option<Id>, known: &Known, reaper: Option<Id>) -> bool {
	for _ in 0..64 {
		let parent = facts.parent;
		if parent <= 0 {
			return false;
		}
		let Some(up) = self::facts(parent) else {
			return false;
		};
		let id = (parent, up.start);
		if shell == Some(id)
			|| reaper == Some(id)
			|| known.run.contains(&id)
			|| known.owned.contains(&id)
		{
			return true;
		}
		if parent == 1 {
			return false;
		}
		facts = up;
	}
	false
}

/// The process that takes in the orphans of this process's children (its
/// nearest child reaper, or the first process of its pid namespace): the
/// parent a run's command has once the processes above it have ended.
/// Found once, as the parent of an orphan made for it (`/bin/sh` starts a
/// `/bin/sleep` in the background and ends), named by pid and start time;
/// the orphan is ended through its [`Pin`]. `None` where that fails: then
/// no orphan of a run is proven the run's.
pub fn orphan_reaper() -> Option<Id> {
	static REAPER: std::sync::LazyLock<Option<Id>> = std::sync::LazyLock::new(|| {
		let out = std::process::Command::new("/bin/sh")
			.args(["-c", "/bin/sleep 30 </dev/null >/dev/null 2>&1 & echo $!"])
			.stdin(std::process::Stdio::null())
			.stderr(std::process::Stdio::null())
			.output()
			.ok()?;
		let pid: i32 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
		let pinned = pin(pid)?;
		let parent = facts(pid).map(|f| f.parent);
		kill_pinned(&pinned, pid);
		let parent = parent?;
		facts(parent).map(|f| (parent, f.start))
	});
	*REAPER
}

/// Process `pid`, named by pid and start time; `None` once it has gone.
#[must_use]
pub fn process_id(pid: i32) -> Option<Id> {
	facts(pid).map(|f| (pid, f.start))
}

/// Whether process `pid` lives: it is there, and no zombie its parent has
/// yet to reap ([`facts`]).
#[must_use]
pub fn live(pid: i32) -> bool {
	facts(pid).is_some_and(|f| !f.zombie)
}

/// What is read of a process besides its environment.
#[derive(Clone, Copy)]
struct Facts {
	parent: i32,
	/// A zombie (or, on Linux, a dead process: state `Z` or `X`).
	zombie: bool,
	/// When it started, in the platform's own unit: on Linux clock ticks
	/// since boot (10 ms at the usual 100 Hz), on macOS microseconds.
	start:  u64,
}

/// Process `pid`'s [`Facts`] from `/proc/PID/stat`: its state, its parent
/// and its start time (the 3rd, 4th and 22nd fields); `None` once it has
/// gone.
#[cfg(target_os = "linux")]
fn facts(pid: i32) -> Option<Facts> {
	let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
	let rest: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
	Some(Facts {
		parent: rest.get(1)?.parse().ok()?,
		zombie: matches!(*rest.first()?, "Z" | "X"),
		start:  rest.get(19)?.parse().ok()?,
	})
}

/// Process `pid`'s [`Facts`] from its `proc_bsdinfo`; `None` once it has
/// gone.
#[cfg(target_os = "macos")]
fn facts(pid: i32) -> Option<Facts> {
	let info = super::bsd_info(pid)?;
	Some(Facts {
		parent: i32::try_from(info.pbi_ppid).ok()?,
		zombie: info.pbi_status == libc::SZOMB,
		start:  info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
	})
}

/// A process held for a signal while it is read.
///
/// On Linux its pidfd (`pidfd_open`), taken before the read: a signal
/// through it (`pidfd_send_signal`) reaches that process alone, and none
/// once it has ended, whatever took its pid.
///
/// Where there is no pidfd (macOS; a Linux without `pidfd_open`), its
/// start time, read again before the signal ([`pinned_still`]): another
/// process that took the pid started later. That is no pin across the
/// last step: the process can end and its pid be taken between that
/// reading and `kill(2)`, and the new process then gets the signal. On
/// Linux the start time also has only the clock tick's resolution.
enum Pin {
	#[cfg(target_os = "linux")]
	Fd(OwnedFd),
	Started(u64),
}

/// Pin process `pid` ([`Pin`]); `None` once it has gone.
fn pin(pid: i32) -> Option<Pin> {
	#[cfg(target_os = "linux")]
	{
		use std::os::fd::FromRawFd as _;
		// SAFETY: pidfd_open takes a pid and flags; a new descriptor or -1.
		let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
		if let Ok(fd) = i32::try_from(fd)
			&& fd >= 0
		{
			// SAFETY: a descriptor this call just opened, owned here alone.
			return Some(Pin::Fd(unsafe { OwnedFd::from_raw_fd(fd) }));
		}
		if io::Error::last_os_error().raw_os_error() != Some(libc::ENOSYS) {
			return None;
		}
	}
	facts(pid).map(|f| Pin::Started(f.start))
}

/// Whether `pid` still names the process `pin` holds: a pidfd always
/// holds it (a signal to one that ended reaches nothing); a start time
/// must be the one `pid` has now.
fn pinned_still(pin: &Pin, pid: i32) -> bool {
	match pin {
		#[cfg(target_os = "linux")]
		Pin::Fd(_) => true,
		Pin::Started(start) => facts(pid).is_some_and(|f| f.start == *start),
	}
}

/// Send `SIGKILL` to the process `pin` holds, which `pid` named; whether
/// it was sent.
fn kill_pinned(pin: &Pin, pid: i32) -> bool {
	match pin {
		#[cfg(target_os = "linux")]
		Pin::Fd(fd) => {
			// SAFETY: a pidfd this process holds; no siginfo, no flags.
			unsafe {
				libc::syscall(
					libc::SYS_pidfd_send_signal,
					fd.as_raw_fd(),
					libc::SIGKILL,
					std::ptr::null::<libc::siginfo_t>(),
					0,
				) == 0
			}
		},
		Pin::Started(_) => {
			// SAFETY: kill takes integer ids; see [`Pin`] for what this
			// re-reading does not close.
			pinned_still(pin, pid) && unsafe { libc::kill(pid, libc::SIGKILL) } == 0
		},
	}
}

/// Every process's pid (the numbered entries of `/proc`).
#[cfg(target_os = "linux")]
fn all_pids() -> Vec<i32> {
	fs::read_dir("/proc")
		.into_iter()
		.flatten()
		.flatten()
		.filter_map(|entry| entry.file_name().to_str()?.parse().ok())
		.collect()
}

/// The environment of process `pid`, its `NAME=value` entries each ended
/// by a NUL (`/proc/PID/environ`), and its command line ([`command_line`]).
/// `_buf` is macOS's.
#[cfg(target_os = "linux")]
pub fn environment(pid: i32, _buf: &mut Vec<u8>) -> io::Result<(Vec<u8>, String)> {
	let env = fs::read(format!("/proc/{pid}/environ"))?;
	Ok((env, command_line(pid)))
}

/// The command line of process `pid`, its arguments joined by spaces
/// (`/proc/PID/cmdline`); empty where it cannot be read.
#[cfg(target_os = "linux")]
fn command_line(pid: i32) -> String {
	let command = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
	args_line(command.split(|&b| b == 0).filter(|a| !a.is_empty()))
}

/// Every process's pid (`proc_listallpids`).
#[cfg(target_os = "macos")]
fn all_pids() -> Vec<i32> {
	// SAFETY: a null buffer asks only for the count.
	let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
	// Room for the processes started since the count.
	let mut pids = vec![0 as libc::pid_t; usize::try_from(count).unwrap_or(0) + 256];
	let size = libc::c_int::try_from(pids.len() * std::mem::size_of::<libc::pid_t>()).unwrap_or(0);
	// SAFETY: `pids` has room for `size` bytes.
	let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
	pids.truncate(usize::try_from(n).unwrap_or(0).min(pids.len()));
	pids
}

/// The environment of process `pid`, its `NAME=value` entries each ended
/// by a NUL, and its command line, its arguments joined by spaces, from
/// `KERN_PROCARGS2` (into `buf`): the argument count, the program's path
/// and the NULs after it, each argument and each environment entry ended
/// by a NUL, then a NUL.
#[cfg(target_os = "macos")]
pub fn environment(pid: i32, buf: &mut Vec<u8>) -> io::Result<(Vec<u8>, String)> {
	let short = || io::Error::new(io::ErrorKind::InvalidData, "KERN_PROCARGS2 too short");
	// `ARG_MAX`: the most the arguments and environment take.
	buf.resize(1 << 20, 0);
	let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
	let mut len = buf.len();
	// SAFETY: `mib` names 3 levels; `buf` has room for `len` bytes.
	let read = unsafe {
		libc::sysctl(
			mib.as_mut_ptr(),
			3,
			buf.as_mut_ptr().cast(),
			&raw mut len,
			std::ptr::null_mut(),
			0,
		)
	};
	if read != 0 {
		return Err(io::Error::last_os_error());
	}
	if len < 4 {
		return Err(short());
	}
	let argc = usize::try_from(i32::from_ne_bytes(buf[..4].try_into().map_err(|_| short())?))
		.map_err(|_| short())?;
	let mut fields = buf[4..len].split(|&b| b == 0);
	// The program's path, then the NULs after it.
	fields.next().ok_or_else(short)?;
	let mut fields = fields.skip_while(|f| f.is_empty());
	let command = args_line(fields.by_ref().take(argc));
	let mut env = Vec::new();
	for entry in fields.take_while(|f| !f.is_empty()) {
		env.extend_from_slice(entry);
		env.push(0);
	}
	Ok((env, command))
}

/// The command name of process `pid` (`proc_bsdinfo`'s `pbi_comm`), where
/// its arguments cannot be read; empty once it has gone.
#[cfg(target_os = "macos")]
fn command_line(pid: i32) -> String {
	super::bsd_info(pid).map_or_else(String::new, |info| super::comm(&info))
}

/// `args` joined by spaces.
fn args_line<'a>(args: impl Iterator<Item = &'a [u8]>) -> String {
	args
		.map(String::from_utf8_lossy)
		.collect::<Vec<_>>()
		.join(" ")
}
