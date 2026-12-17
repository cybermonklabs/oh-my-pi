//! The processes of one run of a shell (`process_support`'s
//! `Run::go_signalled`): the run's shell starts a session of its own
//! (`setsid`), whose id is its pid, so every process of the run, and no
//! other, is of that session, and the run's end kills each of them.
//!
//! Only a process the run started is of its session: a session can only be
//! started (`setsid`), not joined, and its members are the leader's
//! descendants that stayed in it. Its id is not reused while any of its
//! members lives (neither Linux nor macOS gives a pid that names a live
//! session or process group to a new process). A process of the run that
//! starts a session of its own leaves the run's: a leak, never a kill of
//! another's process.

#[cfg(target_os = "linux")]
use std::{
	fs,
	os::fd::{AsRawFd as _, OwnedFd},
};
use std::{io, time::Instant};

/// A process named for good: its pid and its start time ([`Facts`]), so a
/// later process that takes the pid is another.
pub type Id = (i32, u64);

/// A sender of `SIGKILL` to a pid, in place of the pinned one
/// ([`end_session_sending`]: a test makes a signal fail with it).
pub type Sender<'a> = &'a mut dyn FnMut(i32) -> io::Result<()>;

/// Kill with `SIGKILL` each live process of session `sid` (but this one)
/// until none is left, or fail at `deadline` naming each one still there
/// with its last failed signal, if any ([`end_session_sending`]).
///
/// # Errors
///
/// A process of the session still there at `deadline`, or a look at the
/// processes that `deadline` cut short.
pub fn end_session(sid: i32, deadline: Instant) -> Result<(), String> {
	end_with(sid, deadline, &mut |pid, pin| kill_pinned(pin, pid))
}

/// [`end_session`] sending each signal with `send` instead.
///
/// # Errors
///
/// As [`end_session`].
pub fn end_session_sending(sid: i32, deadline: Instant, send: Sender<'_>) -> Result<(), String> {
	end_with(sid, deadline, &mut |pid, _| send(pid))
}

/// [`end_session`]: each look finds the session's live processes (asking
/// each process's session first, `getsid`, which reads no file), pins each
/// one ([`Pin`]), asks its session again with it pinned, and signals it
/// through the pin. A process ends the session's account of it once it is
/// gone (not found, or a zombie) or its signal fails with `ESRCH`: a
/// confirmed exit. A signal that fails otherwise is kept, with the
/// process's identity, until a later signal to that process succeeds or it
/// is gone; at the deadline every process still there is named, with its
/// failure where it has one, also when the deadline cut the last look short
/// (then with those the look before it found).
fn end_with(
	sid: i32,
	deadline: Instant,
	send: &mut dyn FnMut(i32, &Pin) -> io::Result<()>,
) -> Result<(), String> {
	let this = i32::try_from(std::process::id()).unwrap_or(0);
	let mut failures: Vec<(Id, io::Error)> = Vec::new();
	// The processes the last whole look found.
	let mut seen: Vec<(Id, String)> = Vec::new();
	loop {
		let mut there: Vec<(Id, String)> = Vec::new();
		let mut cut = false;
		for pid in all_pids() {
			if Instant::now() >= deadline {
				cut = true;
				break;
			}
			// SAFETY: getsid takes an integer id; a gone process reads -1.
			if pid == this || unsafe { libc::getsid(pid) } != sid {
				continue;
			}
			let Some(pin) = pin(pid) else {
				continue;
			};
			let Some(facts) = facts(pid) else {
				continue;
			};
			// SAFETY: as above, now with the process pinned.
			if facts.zombie || unsafe { libc::getsid(pid) } != sid || !pinned_still(&pin, pid) {
				continue;
			}
			let id = (pid, facts.start);
			match send(pid, &pin) {
				Ok(()) => failures.retain(|(failed, _)| *failed != id),
				Err(e) if e.raw_os_error() == Some(libc::ESRCH) => {
					failures.retain(|(failed, _)| *failed != id);
					continue;
				},
				Err(e) => {
					failures.retain(|(failed, _)| *failed != id);
					failures.push((id, e));
				},
			}
			there.push((id, command_line(pid)));
		}
		if !cut {
			failures.retain(|(failed, _)| there.iter().any(|(id, _)| id == failed));
		}
		if there.is_empty() && !cut {
			return Ok(());
		}
		if cut {
			for one in std::mem::take(&mut seen) {
				if !there.iter().any(|(id, _)| *id == one.0) {
					there.push(one);
				}
			}
		}
		if cut || Instant::now() >= deadline {
			let named: Vec<String> = there
				.iter()
				.map(|(id, command)| {
					let how = failures
						.iter()
						.find(|(failed, _)| failed == id)
						.map_or_else(
							|| "signalled, still running".to_owned(),
							|(_, e)| format!("kill failed: {e}"),
						);
					format!("{} ({command}): {how}", id.0)
				})
				.collect();
			return Err(format!(
				"processes of the run's session {sid} still there at the deadline: {named:?}{}",
				if cut {
					"; the last look did not finish by the deadline"
				} else {
					""
				}
			));
		}
		seen = there;
		std::thread::sleep(std::time::Duration::from_millis(5));
	}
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

/// What is read of a process.
#[derive(Clone, Copy)]
struct Facts {
	/// A zombie (or, on Linux, a dead process: state `Z` or `X`).
	zombie: bool,
	/// When it started, in the platform's own unit: on Linux clock ticks
	/// since boot (10 ms at the usual 100 Hz), on macOS microseconds.
	start:  u64,
}

/// Process `pid`'s [`Facts`] from `/proc/PID/stat`: its state and its start
/// time (the 3rd and 22nd fields); `None` once it has gone.
#[cfg(target_os = "linux")]
fn facts(pid: i32) -> Option<Facts> {
	let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
	let rest: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
	Some(Facts { zombie: matches!(*rest.first()?, "Z" | "X"), start: rest.get(19)?.parse().ok()? })
}

/// Process `pid`'s [`Facts`] from its `proc_bsdinfo`; `None` once it has
/// gone.
#[cfg(target_os = "macos")]
fn facts(pid: i32) -> Option<Facts> {
	let info = super::bsd_info(pid)?;
	Some(Facts {
		zombie: info.pbi_status == libc::SZOMB,
		start:  info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
	})
}

/// A process held for a signal while it is read.
///
/// On Linux its pidfd (`pidfd_open`), taken before its session is asked
/// again: a signal through it (`pidfd_send_signal`) reaches that process
/// alone, and none once it has ended (`ESRCH`), whatever took its pid.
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

/// Send `SIGKILL` to the process `pin` holds, which `pid` named.
fn kill_pinned(pin: &Pin, pid: i32) -> io::Result<()> {
	let sent = match pin {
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
			if !pinned_still(pin, pid) {
				return Err(io::Error::from_raw_os_error(libc::ESRCH));
			}
			// SAFETY: kill takes integer ids; see [`Pin`] for what the
			// re-reading above does not close.
			unsafe { libc::kill(pid, libc::SIGKILL) == 0 }
		},
	};
	if sent {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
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

/// The command line of process `pid`, its arguments joined by spaces
/// (`/proc/PID/cmdline`); empty where it cannot be read.
#[cfg(target_os = "linux")]
fn command_line(pid: i32) -> String {
	let command = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
	command
		.split(|&b| b == 0)
		.filter(|a| !a.is_empty())
		.map(String::from_utf8_lossy)
		.collect::<Vec<_>>()
		.join(" ")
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

/// The command name of process `pid` (`proc_bsdinfo`'s `pbi_comm`); empty
/// once it has gone.
#[cfg(target_os = "macos")]
fn command_line(pid: i32) -> String {
	super::bsd_info(pid).map_or_else(String::new, |info| super::comm(&info))
}
