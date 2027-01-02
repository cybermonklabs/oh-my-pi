//! The processes of one run of a shell (`process_support`'s
//! `Run::go_signalled`): the run's shell starts a session of its own
//! (`setsid`), whose id is its pid, so every process of the run, and no
//! other, is of that session; a signal to the run's process group reaches
//! each of its processes before those that wait for it
//! ([`signal_group_parents_first`]), and the run's end kills each of them.
//!
//! Only a process the run started is of its session: a session can only be
//! started (`setsid`), not joined, and its members are the leader's
//! descendants that stayed in it. Its id is not reused while its leader is
//! unreaped (a zombie keeps its pid) or any member lives (neither Linux nor
//! macOS gives a pid that names a live session or process group to a new
//! process). So the run keeps its leader unreaped until the cleanup ends:
//! [`end_session`] refuses a session whose leader, named by pid and start
//! time, is gone. A process of the run that starts a session of its own
//! leaves the run's: a leak, never a kill of another's process.
//!
//! A member's own pid is not held that way: it can end, and its pid be
//! taken, at any moment. So each signal to one member goes to the process
//! by its identity, never by a pid alone ([`Pin`]): through a pidfd on
//! Linux, and through its audit token on macOS, whose pid version the
//! kernel checks while it holds the process. The one signal sent by a
//! number is to the leader's process group, whose id is the session's (the
//! leader made both with `setsid`), held the same way by the unreaped
//! leader, and whose members are all of the session (a process group lies
//! within one session).

#[cfg(target_os = "linux")]
use std::{
	fs,
	os::fd::{AsRawFd as _, OwnedFd},
};
use std::{io, time::Instant};

/// A process named for good: its pid and its start time ([`Facts`]), so a
/// later process that takes the pid is another.
pub type Id = (i32, u64);

/// What the cleanup and a group signal ask of the system: the list of
/// processes, a process's session, group, parent, [`Facts`] and [`Pin`], and
/// the signals that stop, end and reach its processes. Each is the system's
/// ([`Kernel`]) unless a test replaces it ([`end_session_with`],
/// [`signal_group_parents_first_with`]: a test makes a list, a read, a pin
/// or a signal fail, a member start a child at a chosen moment, or records
/// the signals).
pub trait Os {
	/// Every process's pid ([`list_processes`]).
	///
	/// # Errors
	///
	/// As [`list_processes`].
	fn list(&mut self) -> io::Result<Vec<i32>> {
		list_processes()
	}

	/// The session of process `pid` (`getsid`): `None` once it has gone
	/// (`ESRCH`).
	///
	/// # Errors
	///
	/// As `getsid`, but `ESRCH`.
	fn session(&mut self, pid: i32) -> io::Result<Option<i32>> {
		// SAFETY: getsid takes an integer id.
		let sid = unsafe { libc::getsid(pid) };
		if sid >= 0 {
			return Ok(Some(sid));
		}
		let e = io::Error::last_os_error();
		if e.raw_os_error() == Some(libc::ESRCH) {
			Ok(None)
		} else {
			Err(e)
		}
	}

	/// Process `pid`'s [`Facts`] ([`facts`]).
	///
	/// # Errors
	///
	/// As [`facts`].
	fn facts(&mut self, pid: i32) -> io::Result<Facts> {
		facts(pid)
	}

	/// Pin process `pid` ([`pin`]): `None` once it has gone.
	///
	/// # Errors
	///
	/// As [`pin`].
	fn pin(&mut self, pid: i32) -> io::Result<Option<Pin>> {
		pin(pid)
	}

	/// Send `SIGKILL` to the process `pin` holds, which `pid` named
	/// ([`kill_pinned`]): `ESRCH` where the pin names no process any more.
	///
	/// # Errors
	///
	/// As [`kill_pinned`].
	fn kill(&mut self, pid: i32, pin: &Pin) -> io::Result<()> {
		kill_pinned(pin, pid)
	}

	/// Send `SIGCONT` to the process `pin` holds, which `pid` named
	/// ([`signal_pinned`]): the cleanup's resume of a process its stop held.
	///
	/// # Errors
	///
	/// As [`signal_pinned`].
	fn resume(&mut self, pid: i32, pin: &Pin) -> io::Result<()> {
		signal_pinned(pin, pid, libc::SIGCONT)
	}

	/// Send `sig` to process group `pgid` (`kill(-pgid, sig)`): `Ok` too
	/// where the group has no live member (Linux `ESRCH`). XNU answers a
	/// group kill that signalled nobody with `EPERM`, which covers a group
	/// whose members are all zombies (it skips them) as well as one whose
	/// live members this process may not signal (`killpg1`,
	/// `bsd/kern/kern_sig.c:1703-1712`, xnu-11417.140.69), so on macOS
	/// `EPERM` is no failure here either: a live member the group signal
	/// could not reach is in the look's list, and its own pinned signal
	/// fails ([`end_session_with`]).
	///
	/// # Errors
	///
	/// As `kill`, but `ESRCH` (and `EPERM` on macOS).
	fn signal_group(&mut self, pgid: i32, sig: libc::c_int) -> io::Result<()> {
		// SAFETY: kill takes integer ids.
		if unsafe { libc::kill(-pgid, sig) } == 0 {
			return Ok(());
		}
		let e = io::Error::last_os_error();
		match e.raw_os_error() {
			Some(libc::ESRCH) => Ok(()),
			#[cfg(target_os = "macos")]
			Some(libc::EPERM) => Ok(()),
			_ => Err(e),
		}
	}

	/// The process group of process `pid` (`getpgid`): `None` once it has
	/// gone (`ESRCH`).
	///
	/// # Errors
	///
	/// As `getpgid`, but `ESRCH`.
	fn group(&mut self, pid: i32) -> io::Result<Option<i32>> {
		// SAFETY: getpgid takes an integer id.
		let pgid = unsafe { libc::getpgid(pid) };
		if pgid >= 0 {
			return Ok(Some(pgid));
		}
		let e = io::Error::last_os_error();
		if e.raw_os_error() == Some(libc::ESRCH) {
			Ok(None)
		} else {
			Err(e)
		}
	}

	/// The parent of process `pid` ([`parent_of`]).
	///
	/// # Errors
	///
	/// As [`parent_of`].
	fn parent(&mut self, pid: i32) -> io::Result<i32> {
		parent_of(pid)
	}

	/// Send `sig` to the process `pin` holds, which `pid` named
	/// ([`signal_pinned`]): `ESRCH` where the pin names no process any more.
	///
	/// # Errors
	///
	/// As [`signal_pinned`].
	fn signal(&mut self, pid: i32, pin: &Pin, sig: libc::c_int) -> io::Result<()> {
		signal_pinned(pin, pid, sig)
	}
}

/// The system itself, as [`end_session`] asks it.
pub struct Kernel;

impl Os for Kernel {}

/// Send `sig` to each live process of the process group `pgid`, each
/// before the processes that wait for it ([`group_order`]), and fail unless
/// every one of them, the group's leader (the process whose pid is `pgid`)
/// among them, was signalled ([`signal_group_parents_first_with`]). Not
/// [`Os::signal_group`], a plain `kill(-pgid, sig)`, which XNU delivers
/// child first and the cleanup uses where the order does not matter.
///
/// The order is the one guarantee of a group's `kill` that the shells'
/// rule for `INT` rests on, and not every kernel gives it. bash acts on an
/// `INT` that comes while it waits for a command only if the command died
/// of it, and takes a command that died of one it never got as killed by
/// another process (`jobs.c`, `set_job_status_and_cleanup`: "keyboard
/// signals are sent to process groups", so the shell has already seen it).
/// Linux's `kill` of a group (`__kill_pgrp_info`) walks the group newest
/// first, children before their parents, but holds the task list
/// (`tasklist_lock`) for the whole walk, and a process's exit
/// (`exit_notify`) needs it: no process of the group can reap one the
/// signal killed before its own signal is pending. gVisor's sends to each
/// process in turn with no lock held, in map order (`Kill`,
/// `pkg/sentry/syscalls/linux/sys_signal.go`): a parent that waits in
/// `wait4` reaped a spinning child the group's `INT` killed before its own
/// `INT` came, 7 times in 40,000 kills of the group under gVisor (as root
/// and as uid 1000) and never in 40,000 on Linux (Jobs `infra-glint-r1-*`),
/// and the real bash 5.2.21 there went on and printed `after`
/// (`process_signals`' INT test, Job `infra-psigint-r6-gvisor-user-ftl7x`).
/// Here a process has its signal before any process it can reap gets one,
/// on every kernel.
///
/// What it keeps is narrower than `kill` of the group: a live leader, and
/// each process that is a live member of the group through the whole call
/// and is in either of its two lists of processes signalled, each before
/// the processes that wait for it; a member both lists leave out (each is
/// capped on macOS, [`list_processes`]) goes unsignalled, which no run has
/// shown. The group is read before the first signal: a process that joins
/// the group, or is forked, after that read gets no signal, where Linux's
/// `fork` starts again once a group signal is pending, so its child gets it
/// too; one that leaves the group after its read still gets it; a leader
/// that has ended fails the call, where `kill` of the group succeeds. The
/// harness signals only once each process of the run waits
/// (`process_support`'s `Run::when_blocked` and `Run::when_it_waits`), and
/// `process_signals`' `SENT` is a `cat` blocked on the run's FIFO, which
/// forks nothing, so the membership that matters holds still.
///
/// The order matters on macOS too. XNU's `kill` of a group signals one
/// process at a time, a child before its parent, and Apple's bash 3.2
/// (macOS's `/bin/sh`) drops a trapped `INT` that arrives after it reaped
/// its foreground child and before `wait_for` puts the trap handler back:
/// the command's trap then never runs. With the child signalled first and
/// the shell's `INT` 0 µs after the child was reaped, 61 of 100, 210 of 300
/// and 143 of 200 runs lost the trap (the psig-macos-int worker's platform
/// checks runs 50433353285, 50437837288 and 50432472359); with the shell
/// signalled first, 0 of 200. This order, with `SENT` on the FIFO (no poll
/// child that ends on its own in that gap), closes both ways the trap is
/// lost on `bash_acts_on_int_only_once_its_foreground_command_died_of_it`'s
/// row whose last stage is a `/bin/sh` trapping `INT`, which failed once at
/// the release a1537cc7 (sami checks run 50409637563, its first attempt);
/// each alone leaves one way open. (The test's rate at the release, 99 of
/// 100 in platform checks run 50432538013, came from one failure on another
/// row, the `v=$( /bin/sh ... trap ... )` row, on obash's side.)
///
/// # Errors
///
/// As [`signal_group_parents_first_with`].
pub fn signal_group_parents_first(pgid: i32, sig: libc::c_int) -> Result<(), String> {
	signal_group_parents_first_with(pgid, sig, &mut Kernel)
}

/// [`signal_group_parents_first`], asking `os`: it lists every process twice
/// and merges the lists (a pid listed twice is one process; one list can leave
/// out a process that ran all along, [`list_processes`]), finds the group's
/// live ones (asking each process's group first, `getpgid`, which reads no
/// file), pins each one ([`Pin`]), reads its start time and parent and asks
/// its group again with it pinned, then signals each through its pin in
/// [`group_order`]'s order ([`signal_member`]).
///
/// # Errors
///
/// A group id that is no pid (0 or below), before anything is listed; a
/// list of the processes that failed (nothing is signalled); and, with
/// every other process signalled, each process of the group whose group,
/// pin, state or parent could not be read, each member that could not be
/// signalled ([`signal_member`]), and a leader that was not signalled (not
/// listed, ended, or its signal failed), each named.
pub fn signal_group_parents_first_with(
	pgid: i32,
	sig: libc::c_int,
	os: &mut dyn Os,
) -> Result<(), String> {
	if pgid <= 0 {
		return Err(format!("no process group {pgid}: a group's id is a pid, above 0"));
	}
	let mut pids = Vec::new();
	for which in ["first", "second"] {
		pids.extend(os.list().map_err(|e| {
			format!(
				"the process group {pgid}: the {which} list of processes failed ({e}); nothing was \
				 signalled"
			)
		})?);
	}
	pids.sort_unstable();
	pids.dedup();
	let mut failed: Vec<String> = Vec::new();
	let mut found: Vec<((i32, i32, u64), Pin)> = Vec::new();
	for pid in pids {
		match os.group(pid) {
			Ok(Some(g)) if g == pgid => {},
			Ok(_) => continue,
			Err(e) => {
				failed.push(format!("{pid}: its group: {e}"));
				continue;
			},
		}
		let pin = match os.pin(pid) {
			Ok(Some(pin)) => pin,
			Ok(None) => continue,
			Err(e) => {
				failed.push(format!("{pid} ({}): its pin: {e}", command_line(pid)));
				continue;
			},
		};
		let read = os.facts(pid).and_then(|facts| Ok((facts, os.parent(pid)?)));
		let (facts, parent) = match read {
			Ok(read) => read,
			Err(e) if gone(&e) => continue,
			Err(e) => {
				failed.push(format!("{pid} ({}): its state: {e}", command_line(pid)));
				continue;
			},
		};
		if facts.zombie {
			continue;
		}
		// Asked again with the process pinned: one that has gone or left the
		// group by now gets no signal (one that leaves it later still does).
		match os.group(pid) {
			Ok(Some(g)) if g == pgid => {},
			Ok(_) => continue,
			Err(e) => {
				failed.push(format!("{pid}: its group, asked again: {e}"));
				continue;
			},
		}
		found.push(((pid, parent, facts.start), pin));
	}
	let members: Vec<(i32, i32, u64)> = found.iter().map(|&(member, _)| member).collect();
	let order = group_order(pgid, &members);
	if order.len() != members.len() {
		// [`group_order`] places each member once; one left out would go
		// unsignalled.
		let left: Vec<i32> = (0..members.len())
			.filter(|i| !order.contains(i))
			.map(|i| members[i].0)
			.collect();
		failed.push(format!("left out of the order, so not signalled: {left:?}"));
	}
	let mut leader = false;
	for i in order {
		let ((pid, _, start), pin) = &found[i];
		match signal_member(os, *pid, *start, pin, sig) {
			Ok(true) => leader |= *pid == pgid,
			Ok(false) => {},
			Err(e) => failed.push(format!("{pid} ({}): {e}", command_line(*pid))),
		}
	}
	if !leader {
		failed.push(format!(
			"the leader {pgid} was not signalled ({} of the group's {} live processes listed)",
			if members.iter().any(|m| m.0 == pgid) {
				"it was one"
			} else {
				"it was none"
			},
			members.len()
		));
	}
	if failed.is_empty() {
		Ok(())
	} else {
		Err(format!("signals to the process group {pgid} failed: {failed:?}"))
	}
}

/// Send `sig` to member `pid`, which started at `start`, through `pin`:
/// whether it was signalled (`false`: it has ended), or why not. A signal
/// that finds no process (`ESRCH`) is the member's end only once a read
/// after it finds the member gone, a zombie, or another process in its pid.
/// One that still runs with its start time holds a pin that names no
/// process (on macOS, a pin from before it ran a new program: [`Pin`]), so
/// it is pinned again and signalled once more, and fails, named, if that
/// finds no process too.
///
/// # Errors
///
/// The signal's own error, but `ESRCH`; a read or pin that failed after
/// `ESRCH`; or two signals that found no process while the member ran on.
fn signal_member(
	os: &mut dyn Os,
	pid: i32,
	start: u64,
	pin: &Pin,
	sig: libc::c_int,
) -> Result<bool, String> {
	/// Whether `pid` still runs with start time `start`, read after a
	/// signal to it found no process.
	fn runs_on(os: &mut dyn Os, pid: i32, start: u64) -> Result<bool, String> {
		match os.facts(pid) {
			Ok(now) => Ok(!now.zombie && now.start == start),
			Err(e) if gone(&e) => Ok(false),
			Err(e) => Err(format!("its state, once its signal found no process: {e}")),
		}
	}
	let missed = |e: &io::Error| e.raw_os_error() == Some(libc::ESRCH);
	match os.signal(pid, pin, sig) {
		Ok(()) => return Ok(true),
		Err(e) if !missed(&e) => return Err(e.to_string()),
		Err(_) => {},
	}
	if !runs_on(os, pid, start)? {
		return Ok(false);
	}
	let again = match os.pin(pid) {
		Ok(Some(again)) => again,
		Ok(None) => return Ok(false),
		Err(e) => return Err(format!("its pin, once its signal found no process: {e}")),
	};
	match os.signal(pid, &again, sig) {
		Ok(()) => Ok(true),
		Err(e) if !missed(&e) => Err(e.to_string()),
		Err(_) if runs_on(os, pid, start)? => {
			Err("its signal found no process twice, yet it runs with its start time".to_owned())
		},
		Err(_) => Ok(false),
	}
}

/// The order [`signal_group_parents_first`] signals the group `pgid`'s
/// `members` in, each a pid, its parent's pid and its start time: indexes into
/// `members`, each once. The leader (the member whose pid is `pgid`) first,
/// then each other member whose parent is no member (an orphan, or a child of a
/// process outside the group), newest first; then, breadth first, the children
/// of each member placed, newest first (siblings in the order Linux's
/// `__kill_pgrp_info` walks them). A member left after that walk has a
/// parent that is a member but no root above it: a cycle of parent links,
/// which a pid taken again while the processes were read can make. The
/// oldest such member is placed then, and the walk goes on from it, so
/// every member is placed, each after its parent but the one that starts
/// the cycle's walk.
#[must_use]
pub fn group_order(pgid: i32, members: &[(i32, i32, u64)]) -> Vec<usize> {
	let mut newest: Vec<usize> = (0..members.len()).collect();
	newest.sort_by_key(|&i| std::cmp::Reverse((members[i].2, members[i].0)));
	let mut placed = vec![false; members.len()];
	let mut order: Vec<usize> = Vec::with_capacity(members.len());
	let mut roots: Vec<usize> = newest
		.iter()
		.copied()
		.filter(|&i| !members.iter().any(|m| m.0 == members[i].1))
		.collect();
	roots.sort_by_key(|&i| members[i].0 != pgid);
	loop {
		for root in roots {
			if !placed[root] {
				placed[root] = true;
				order.push(root);
			}
		}
		let mut next = 0;
		while let Some(&parent) = order.get(next) {
			next += 1;
			let parent = members[parent].0;
			for &i in &newest {
				if !placed[i] && members[i].1 == parent {
					placed[i] = true;
					order.push(i);
				}
			}
		}
		let Some(oldest) = newest.iter().rev().copied().find(|&i| !placed[i]) else {
			return order;
		};
		roots = vec![oldest];
	}
}

/// Kill with `SIGKILL` each live process of the session `leader` leads
/// (but this one) until none is left, or fail at `deadline` naming each one
/// still there with its last failed signal, and each read that failed
/// ([`end_session_with`]).
///
/// # Errors
///
/// The leader gone (reaped: its id may name another session by now; nothing
/// is signalled), a process of the session still there at `deadline`, or a
/// read that failed for a process not confirmed gone.
pub fn end_session(leader: Id, deadline: Instant) -> Result<(), String> {
	end_session_with(leader, deadline, &mut Kernel)
}

/// [`end_session`], asking `os`: each look lists every process, finds the
/// session's live ones (asking each process's session first, `getsid`,
/// which reads no file), pins each one ([`Pin`]), asks its session again
/// with it pinned, and signals it through the pin.
///
/// A process ends the session's account of it once it is gone (not found,
/// or a zombie), has left the session, or its signal found no process
/// (`ESRCH`) and a read after it finds it gone, a zombie, or another
/// process in its pid that is not of the session: a confirmed exit. One
/// whose signal found no process, yet still runs with its start time,
/// stays in the account (on macOS a process that ran a new program has a
/// new pid version, which its pin lacks), and so does a pid that another
/// process of the session took; the next look pins each again. A signal
/// that fails otherwise is kept, with the process's identity, until a
/// later signal to that process succeeds or it is gone. A list, a pin or a
/// read that fails otherwise, the session asked again among them, is kept
/// for that look: a look with one is no clean end.
///
/// Each look ends by stopping the leader's process group (`SIGSTOP` to
/// group `sid`, [`Os::signal_group`]), once it has signalled each process
/// its list found: one list is a snapshot, and a member that starts a child
/// after it and ends before the look reads it leaves the child out of that
/// look, once per look (GPT's and Claude's two-handoff probes, round 7).
/// The stop freezes every member of the group the next look will find: a
/// stopped process forks nothing, and a member caught in a fork by the stop
/// stays alive and stopped once its fork returns, so the next look finds it
/// and is not clean. Linux also gives the child of a fork in flight the
/// group's signal (`copy_process`'s "Process group and session signals"
/// rule). XNU (`pgrp_iterate`, `bsd/kern/kern_proc.c:4050-4096`,
/// xnu-11417.140.69) and gVisor (`Kill`, which signals the thread groups
/// of a copy of its list, `pkg/sentry/syscalls/linux/sys_signal.go:118-144`,
/// and `Clone`, which checks no pending signal,
/// `pkg/sentry/kernel/task_clone.go`, release-20261116.0) signal a snapshot
/// of the group, so such a child runs on unstopped there, and can start
/// another and end before the next look reads it; but its parent, stopped
/// and alive, is in that look's list, so that look is not clean either
/// ([`end_session_with`]'s fixture opens the fork between the stop and the
/// next list). On Linux, two clean looks in a row mean the group had no
/// live member when the first of them stopped it, and none can join it
/// after.
///
/// Known limit, XNU and gVisor: a member in the snapshot can start a child
/// and end before the stop reaches it (XNU drops the group's lock before
/// it signals, and both pass over a process that has gone), so no stopped
/// parent is left; that child can do the same while the next list is
/// taken, and then both looks read clean with a member still running. So
/// there two clean looks do not prove the group empty. No run has shown
/// it: on gVisor the cleanup tests passed 20 of 20 each per user in Jobs
/// builds/infra-psigint-r14-gvisor-{root-f2zg8,user-dmvlz} (8e971dcf) and
/// builds/infra-psigint-r15-gvisor-{root-4566j,user-fh67f} (57b5973e), the
/// INT test 299 of 300 and 300 of 300 there and 300 of 300 in each r15 arm,
/// and the pods' scan detected no marked process after any single-test run
/// of those tests that passed (it read each run's marked processes as it
/// ended, as root, and a uid-1000 process whose environment it could not
/// read was not reported, so survival in uid-1000 runs is unknown). The one
/// single-test run with marked processes left, r14 gVisor root's INT
/// timeout, left the two shells and the `cat` of the FIFO that 8e971dcf,
/// with no file put in the FIFO's place, left blocked; the whole-binary
/// runs are below. On macOS each of the 25 cleanup tests passed on its
/// first try in CI runs 50415464527 (57b5973e) and 50428379013 (2abee996).
///
/// Group `sid` is the run's alone: the leader made it with the session,
/// and its unreaped zombie keeps the id from reuse, as it keeps the
/// session's. A stopped member dies of its `SIGKILL` all the same.
///
/// Before it returns, ended clean or not, the cleanup resumes what its
/// stops held: `SIGCONT` to group `sid`, and to each process it found that
/// is still there stopped (its kill failed), through its pin, wherever it
/// has gone since; a resume that fails is named, and fails a cleanup that
/// ended clean.
///
/// Known limit: none of that reaches a process the run started during a
/// look, after its list, that leaves the session (`setsid`) as the look's
/// stop reaches it: its stop is queued in the group, it leaves the group in
/// the call and stops on its return, outside the run, where no look sees
/// it, with no pin to resume it by (it was never listed); it stays stopped.
/// obash's own spawn calls `setsid` in the child before its `exec`
/// (`src/sys/spawn/unix.rs:1423,1875`, `src/sys/spawn/unix/vfork.rs:787`;
/// `POSIX_SPAWN_SETSID` on macOS, `unix.rs:2498`), so a cleanup that runs
/// while obash still spawns can meet it. No run has shown it: the scan
/// detected no marked process, stopped or not, after any single-test run of
/// the cleanup and INT tests that passed, in Jobs
/// builds/infra-psigint-r14-gvisor-{root-f2zg8,user-dmvlz} and
/// builds/infra-psigint-r15-{native-w6kzn,gvisor-root-4566j,gvisor-user-fh67f}
/// (for uid-1000 runs survival is unknown, as above).
/// Each pod's last sweep read zero too, but only after the harness's own
/// cleanup had ended what each run left (in gVisor root, two marked
/// `/bin/sleep 30` from the whole `process_signals` run, which its pty job
/// tests leave, r14 and r15), so that zero is no evidence here.
///
/// The cleanup ends clean only after two whole looks in a row found no
/// process of the session and no failed read. That covers the members a
/// group stop does not: one that made a process group of its own (job
/// control), or, on macOS, one the list left out while it was taken (XNU
/// sizes it before it takes its lock, [`list_processes`]): such a child,
/// started before the next list, is in it. What two looks still miss is a
/// member of another group that starts a child and ends once in each
/// look's window.
///
/// At the deadline every process still there is named, with its failure,
/// and so is each failed read. The first look, and a look after a clean
/// one, always run whole; the deadline cuts only another look short (which
/// then names those the look before it found too, and the reads that
/// failed in it).
///
/// # Errors
///
/// As [`end_session`].
pub fn end_session_with(leader: Id, deadline: Instant, os: &mut dyn Os) -> Result<(), String> {
	let (sid, start) = leader;
	match os.facts(sid) {
		Ok(f) if f.start == start => {},
		other => {
			return Err(format!(
				"the leader of the run's session {sid} is gone ({}): its id may name another session \
				 by now, so nothing was signalled",
				other.map_or_else(|e| e.to_string(), |_| "another process has its pid".to_owned())
			));
		},
	}
	let mut held: Vec<(Id, Pin)> = Vec::new();
	let ended = looks(sid, deadline, os, &mut held);
	// The leader is unreaped still: group `sid` is the run's.
	let resumed = resume(sid, held, os);
	match (ended, resumed.is_empty()) {
		(ended, true) => ended,
		(Ok(()), false) => Err(format!(
			"the run's session {sid} has no process left, but its resume failed: {resumed:?}"
		)),
		(Err(e), false) => Err(format!("{e}; its resume failed: {resumed:?}")),
	}
}

/// Resume what the stops of [`looks`] held: through its pin, each process
/// of `held` still there and stopped, wherever it has gone since; then
/// `SIGCONT` to group `sid`. Each resume, or read, that failed.
fn resume(sid: i32, held: Vec<(Id, Pin)>, os: &mut dyn Os) -> Vec<String> {
	let mut failed = Vec::new();
	for ((pid, start), pin) in held {
		match os.facts(pid) {
			Ok(f) if f.start == start && !f.zombie && f.stopped => {
				if let Err(e) = os.resume(pid, &pin) {
					failed.push(format!("SIGCONT to {pid}: {e}"));
				}
			},
			Ok(_) => {},
			Err(e) if gone(&e) => {},
			Err(e) => failed.push(format!("{pid}: its state, for its resume: {e}")),
		}
	}
	if let Err(e) = os.signal_group(sid, libc::SIGCONT) {
		failed.push(format!("SIGCONT to the leader's group {sid}: {e}"));
	}
	failed
}

/// The looks of [`end_session_with`], once its leader is known to be there.
fn looks(
	sid: i32,
	deadline: Instant,
	os: &mut dyn Os,
	held: &mut Vec<(Id, Pin)>,
) -> Result<(), String> {
	let this = i32::try_from(std::process::id()).unwrap_or(0);
	let mut failures: Vec<(Id, io::Error)> = Vec::new();
	// The processes the last whole look found, and the reads that failed
	// in it.
	let mut seen: Vec<(Id, String)> = Vec::new();
	let mut seen_unreadable: Vec<String> = Vec::new();
	let mut whole = false;
	// Whole looks in a row that found nothing.
	let mut clean = 0;
	loop {
		let mut there: Vec<(Id, String)> = Vec::new();
		let mut unreadable: Vec<String> = Vec::new();
		let mut cut = false;
		// The stop comes after the pass ([`end_session_with`]).
		match os.list() {
			Err(e) => unreadable.push(format!("the list of processes: {e}")),
			Ok(pids) => {
				for pid in pids {
					if whole && clean == 0 && Instant::now() >= deadline {
						cut = true;
						break;
					}
					if pid == this {
						continue;
					}
					match os.session(pid) {
						Ok(Some(s)) if s == sid => {},
						Ok(_) => continue,
						Err(e) => {
							unreadable.push(format!("{pid}: its session: {e}"));
							continue;
						},
					}
					let pin = match os.pin(pid) {
						Ok(Some(pin)) => pin,
						Ok(None) => continue,
						Err(e) => {
							unreadable.push(format!("{pid}: its pin: {e}"));
							continue;
						},
					};
					let facts = match os.facts(pid) {
						Ok(facts) => facts,
						Err(e) if gone(&e) => continue,
						Err(e) => {
							unreadable.push(format!("{pid}: its state: {e}"));
							continue;
						},
					};
					if facts.zombie {
						continue;
					}
					// Asked again with the process pinned: one that has gone
					// or left the session is not the run's to end.
					match os.session(pid) {
						Ok(Some(s)) if s == sid => {},
						Ok(_) => continue,
						Err(e) => {
							unreadable.push(format!("{pid}: its session, asked again: {e}"));
							continue;
						},
					}
					let id = (pid, facts.start);
					failures.retain(|(failed, _)| *failed != id);
					match os.kill(pid, &pin) {
						Ok(()) => {},
						// The signal found no process: the pinned one has gone, or
						// ran a new program (macOS). Still the run's to end if a
						// live process of the session has the pid: the same one
						// (its start time), or another that took the pid.
						Err(e) if e.raw_os_error() == Some(libc::ESRCH) => match os.facts(pid) {
							Ok(now) if now.zombie => continue,
							Ok(now) => match os.session(pid) {
								Ok(Some(s)) if s == sid => failures.push((
									id,
									io::Error::other(if now.start == facts.start {
										"its signal found no process, yet it runs with its start time"
									} else {
										"its signal found no process, and another process of the session has \
										 its pid"
									}),
								)),
								Ok(_) => continue,
								Err(e) => {
									unreadable.push(format!(
										"{pid}: its session, once its signal found no process: {e}"
									));
									continue;
								},
							},
							Err(e) if gone(&e) => continue,
							Err(e) => {
								unreadable.push(format!(
									"{pid}: its state, once its signal found no process: {e}"
								));
								continue;
							},
						},
						Err(e) => failures.push((id, e)),
					}
					there.push((id, command_line(pid)));
					if !held.iter().any(|(kept, _)| *kept == id) {
						held.push((id, pin));
					}
				}
			},
		}
		if let Err(e) = os.signal_group(sid, libc::SIGSTOP) {
			unreadable.push(format!("the stop of the leader's group {sid}: {e}"));
		}
		if !cut {
			whole = true;
			failures.retain(|(failed, _)| there.iter().any(|(id, _)| id == failed));
		}
		let found_none = there.is_empty() && unreadable.is_empty() && !cut;
		if found_none {
			clean += 1;
			if clean == 2 {
				return Ok(());
			}
		} else {
			clean = 0;
		}
		if cut {
			for one in std::mem::take(&mut seen) {
				if !there.iter().any(|(id, _)| *id == one.0) {
					there.push(one);
				}
			}
			for one in std::mem::take(&mut seen_unreadable) {
				if !unreadable.contains(&one) {
					unreadable.push(one);
				}
			}
		}
		if !found_none && (cut || Instant::now() >= deadline) {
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
				"processes of the run's session {sid} still there at the deadline: {named:?}; reads \
				 that failed: {unreadable:?}{}",
				if cut {
					"; the last look did not finish by the deadline"
				} else {
					""
				}
			));
		}
		seen = there;
		seen_unreadable = unreadable;
		std::thread::sleep(std::time::Duration::from_millis(5));
	}
}

/// Whether a read of a process failed because it has gone.
fn gone(e: &io::Error) -> bool {
	e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::ESRCH)
}

/// The parent of process `pid`: the 4th field of `/proc/PID/stat`.
///
/// # Errors
///
/// As the read of the file: a process that has gone reads `NotFound`
/// ([`gone`]); a file it cannot parse, `InvalidData`.
#[cfg(target_os = "linux")]
pub fn parent_of(pid: i32) -> io::Result<i32> {
	let stat = fs::read_to_string(format!("/proc/{pid}/stat"))?;
	let bad = || io::Error::new(io::ErrorKind::InvalidData, format!("/proc/{pid}/stat: {stat:?}"));
	let close = stat.rfind(')').ok_or_else(bad)?;
	stat[close + 1..]
		.split_whitespace()
		.nth(1)
		.and_then(|p| p.parse().ok())
		.ok_or_else(bad)
}

/// The parent of process `pid`: `pbi_ppid` of `proc_pidinfo`'s
/// `PROC_PIDTBSDINFO`, asked with 0, which reads a zombie, as a process
/// that has gone, as `ESRCH` ([`gone`]; a group signal skips both).
///
/// # Errors
///
/// The lookup's own; a reply of another size, `InvalidData`.
#[cfg(target_os = "macos")]
pub fn parent_of(pid: i32) -> io::Result<i32> {
	let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
	let want = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>())
		.map_err(|_| io::Error::other("proc_bsdinfo's size"))?;
	// SAFETY: `info` has room for one `proc_bsdinfo`.
	let got =
		unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), want) };
	if got <= 0 {
		return Err(io::Error::last_os_error());
	}
	if got != want {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			format!("proc_bsdinfo of {pid}: {got} bytes, not {want}"),
		));
	}
	// SAFETY: proc_pidinfo filled it, as it returned its size.
	let ppid = unsafe { info.assume_init() }.pbi_ppid;
	i32::try_from(ppid)
		.map_err(|_| io::Error::new(io::ErrorKind::InvalidData, format!("parent of {pid}: {ppid}")))
}

/// Process `pid`, named by pid and start time; `None` once it has gone, or
/// where it cannot be read.
#[must_use]
pub fn process_id(pid: i32) -> Option<Id> {
	facts(pid).ok().map(|f| (pid, f.start))
}

/// Whether process `pid` lives: it is there, and no zombie its parent has
/// yet to reap ([`facts`]).
#[must_use]
pub fn live(pid: i32) -> bool {
	facts(pid).is_ok_and(|f| !f.zombie)
}

/// Whether process `pid` is stopped (a stop signal, or a tracer): Linux
/// state `T` or `t`, macOS `SSTOP` ([`facts`]); `false` once it has gone.
#[must_use]
pub fn stopped(pid: i32) -> bool {
	facts(pid).is_ok_and(|f| f.stopped)
}

/// What is read of a process.
#[derive(Clone, Copy)]
pub struct Facts {
	/// A zombie (or, on Linux, a dead process: state `Z` or `X`).
	zombie:  bool,
	/// Stopped (Linux state `T` or `t`, macOS `SSTOP`).
	stopped: bool,
	/// When it started, in the platform's own unit: on Linux clock ticks
	/// since boot (10 ms at the usual 100 Hz), on macOS microseconds.
	start:   u64,
}

impl Facts {
	/// These facts with the start time `start` in place of the process's,
	/// so a test can give a pid another process with a start time that
	/// differs for certain.
	#[must_use]
	pub const fn started_at(self, start: u64) -> Self {
		Self { start, ..self }
	}

	/// The process's start time ([`Facts::started_at`]'s unit).
	#[must_use]
	pub const fn start(&self) -> u64 {
		self.start
	}
}

/// Process `pid`'s [`Facts`] from `/proc/PID/stat`: its state and its start
/// time (the 3rd and 22nd fields).
///
/// # Errors
///
/// As the read of the file: a process that has gone reads `NotFound` (or
/// `ESRCH`) ([`gone`]); a file it cannot parse, `InvalidData`.
#[cfg(target_os = "linux")]
pub fn facts(pid: i32) -> io::Result<Facts> {
	let stat = fs::read_to_string(format!("/proc/{pid}/stat"))?;
	let bad = || io::Error::new(io::ErrorKind::InvalidData, format!("/proc/{pid}/stat: {stat:?}"));
	let close = stat.rfind(')').ok_or_else(bad)?;
	let rest: Vec<&str> = stat[close + 1..].split_whitespace().collect();
	let state = *rest.first().ok_or_else(bad)?;
	Ok(Facts {
		zombie:  matches!(state, "Z" | "X"),
		stopped: matches!(state, "T" | "t"),
		start:   rest.get(19).and_then(|s| s.parse().ok()).ok_or_else(bad)?,
	})
}

/// Process `pid`'s [`Facts`] from `proc_pidinfo`'s `PROC_PIDTBSDINFO`
/// (`libc::proc_bsdinfo`), asked with a nonzero argument, which makes XNU
/// look among the zombies too (`findzomb`, `proc_find_zombref`:
/// `bsd/kern/proc_info.c:2166-2182`, xnu-11417.140.69): asked with 0, as
/// [`super::bsd_info`] asks, it reads a zombie as gone (`ESRCH`), so it
/// read the run's unreaped leader as gone (CI run 50200262473, every
/// `go_signalled` test on macOS).
///
/// # Errors
///
/// The lookup's own: a process that has gone reads `ESRCH`; a reply of
/// another size, `InvalidData`.
#[cfg(target_os = "macos")]
pub fn facts(pid: i32) -> io::Result<Facts> {
	/// `proc_pidinfo`'s argument for `PROC_PIDTBSDINFO`: nonzero to find
	/// a zombie too.
	const ZOMBIES_TOO: u64 = 1;
	let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
	let want = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>())
		.map_err(|_| io::Error::other("proc_bsdinfo's size"))?;
	// SAFETY: `info` has room for one `proc_bsdinfo`.
	let got = unsafe {
		libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, ZOMBIES_TOO, info.as_mut_ptr().cast(), want)
	};
	if got <= 0 {
		return Err(io::Error::last_os_error());
	}
	if got != want {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			format!("proc_bsdinfo of {pid}: {got} bytes, not {want}"),
		));
	}
	// SAFETY: proc_pidinfo filled it, as it returned its size.
	let info = unsafe { info.assume_init() };
	Ok(Facts {
		zombie:  info.pbi_status == libc::SZOMB,
		stopped: info.pbi_status == libc::SSTOP,
		start:   info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
	})
}

/// A process held for its signal, so the signal reaches that process
/// alone, whatever has its pid by then.
///
/// On Linux its pidfd (`pidfd_open`): a signal through it
/// (`pidfd_send_signal`) reaches that process, and none once it has ended
/// (`ESRCH`). There is no other way: a kernel without `pidfd_open` (before
/// 5.3) fails the pin, and so the cleanup, rather than signal by pid.
///
/// On macOS its pid version (`p_idversion`, `proc_pidinfo`'s
/// `PROC_PIDUNIQIDENTIFIERINFO`): the signal goes through an audit token
/// naming the pid and that version (`proc_signal_with_audittoken`), and
/// XNU signals the process only while it holds the one with both
/// (`proc_find_audit_token`, `proc_find_ident`: `bsd/kern/kern_proc.c:437-
/// 477`; `psignal_by_audit_token`: `bsd/kern/proc_info.c:3564-3625`,
/// xnu-11417.140.69), else `ESRCH`. A new program gives the process a new
/// version (`bsd/kern/kern_exec.c:6983-6988`), so a pin from before an
/// `exec` also reads `ESRCH` ([`end_session_with`] reads the process
/// again).
pub enum Pin {
	#[cfg(target_os = "linux")]
	Fd(OwnedFd),
	#[cfg(target_os = "macos")]
	Version(i32),
}

/// Pin process `pid` ([`Pin`]): `None` once it has gone.
fn pin(pid: i32) -> io::Result<Option<Pin>> {
	#[cfg(target_os = "linux")]
	{
		use std::os::fd::FromRawFd as _;
		// SAFETY: pidfd_open takes a pid and flags; a new descriptor or -1.
		let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
		if let Ok(fd) = i32::try_from(fd)
			&& fd >= 0
		{
			// SAFETY: a descriptor this call just opened, owned here alone.
			return Ok(Some(Pin::Fd(unsafe { OwnedFd::from_raw_fd(fd) })));
		}
		let e = io::Error::last_os_error();
		if e.raw_os_error() == Some(libc::ESRCH) {
			Ok(None)
		} else {
			Err(e)
		}
	}
	#[cfg(target_os = "macos")]
	{
		let mut info = std::mem::MaybeUninit::<UniqIdentifierInfo>::zeroed();
		let want = libc::c_int::try_from(std::mem::size_of::<UniqIdentifierInfo>())
			.map_err(|_| io::Error::other("proc_uniqidentifierinfo's size"))?;
		// SAFETY: `info` has room for one `proc_uniqidentifierinfo`.
		let got = unsafe {
			libc::proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0, info.as_mut_ptr().cast(), want)
		};
		if got <= 0 {
			let e = io::Error::last_os_error();
			return if e.raw_os_error() == Some(libc::ESRCH) {
				Ok(None)
			} else {
				Err(e)
			};
		}
		if got != want {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				format!("proc_uniqidentifierinfo of {pid}: {got} bytes, not {want}"),
			));
		}
		// SAFETY: proc_pidinfo filled it, as it returned its size.
		Ok(Some(Pin::Version(unsafe { info.assume_init() }.p_idversion)))
	}
}

/// `proc_pidinfo`'s flavor for a process's unique ids
/// (`bsd/sys/proc_info_private.h:150`, xnu-11417.140.69).
#[cfg(target_os = "macos")]
const PROC_PIDUNIQIDENTIFIERINFO: libc::c_int = 17;

/// XNU's `struct proc_uniqidentifierinfo`
/// (`bsd/sys/proc_info_private.h:45-55`, which says it is API and holds it
/// at 56 bytes); the libc crate has none.
#[cfg(target_os = "macos")]
#[repr(C)]
#[expect(
	clippy::struct_field_names,
	reason = "the fields keep the names of XNU's proc_uniqidentifierinfo"
)]
struct UniqIdentifierInfo {
	p_uuid:             [u8; 16],
	p_uniqueid:         u64,
	p_puniqueid:        u64,
	p_idversion:        i32,
	p_orig_ppidversion: i32,
	p_reserve2:         u64,
	p_reserve3:         u64,
}

#[cfg(target_os = "macos")]
const _: () = assert!(std::mem::size_of::<UniqIdentifierInfo>() == 56);

/// XNU's `audit_token_t` (`val[5]` the pid, `val[7]` its pid version, as
/// `proc_find_audit_token` reads them).
#[cfg(target_os = "macos")]
#[repr(C)]
struct AuditToken {
	val: [u32; 8],
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
	/// libproc's signal by audit token: 0, or the error number.
	fn proc_signal_with_audittoken(token: *mut AuditToken, sig: libc::c_int) -> libc::c_int;
}

/// Send `SIGKILL` to the process `pin` holds, which `pid` named
/// ([`signal_pinned`]).
///
/// # Errors
///
/// As [`signal_pinned`].
pub fn kill_pinned(pin: &Pin, pid: i32) -> io::Result<()> {
	signal_pinned(pin, pid, libc::SIGKILL)
}

/// Send `sig` to the process `pin` holds, which `pid` named.
///
/// # Errors
///
/// As `pidfd_send_signal` (Linux) or `proc_signal_with_audittoken`
/// (macOS): `ESRCH` where the pin names no process any more.
pub fn signal_pinned(pin: &Pin, pid: i32, sig: libc::c_int) -> io::Result<()> {
	match pin {
		#[cfg(target_os = "linux")]
		Pin::Fd(fd) => {
			let _ = pid;
			// SAFETY: a pidfd this process holds; no siginfo, no flags.
			let sent = unsafe {
				libc::syscall(
					libc::SYS_pidfd_send_signal,
					fd.as_raw_fd(),
					sig,
					std::ptr::null::<libc::siginfo_t>(),
					0,
				)
			};
			if sent == 0 {
				Ok(())
			} else {
				Err(io::Error::last_os_error())
			}
		},
		#[cfg(target_os = "macos")]
		Pin::Version(version) => {
			let mut token = AuditToken { val: [0; 8] };
			token.val[5] = pid.cast_unsigned();
			token.val[7] = version.cast_unsigned();
			// SAFETY: `token` is one `audit_token_t`.
			match unsafe { proc_signal_with_audittoken(&raw mut token, sig) } {
				0 => Ok(()),
				e => Err(io::Error::from_raw_os_error(e)),
			}
		},
	}
}

/// Every process's pid (the numbered entries of `/proc`); the error of a
/// directory that cannot be read, or an entry that cannot.
///
/// # Errors
///
/// As `read_dir` and its entries.
#[cfg(target_os = "linux")]
pub fn list_processes() -> io::Result<Vec<i32>> {
	let mut pids = Vec::new();
	for entry in fs::read_dir("/proc")? {
		if let Ok(pid) = entry?.file_name().to_str().unwrap_or("").parse() {
			pids.push(pid);
		}
	}
	Ok(pids)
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

/// Every process's pid (`proc_listallpids`), in a buffer grown until a call
/// leaves room ([`listed`]); its error where a call fails, a failure that
/// libproc reports as an empty list among them ([`listallpids_answer`]).
///
/// A list that leaves room is not proof that it is whole: XNU lists at most
/// the number of processes it counted, plus 20, before it took its lock
/// (`numprocs`, `bsd/kern/proc_info.c:389-401`, xnu-11417.140.69), so more
/// than 20 processes started meanwhile can be left out of a list that still
/// leaves room. The cleanup's second clean look is the guard against that
/// ([`end_session_with`]).
///
/// # Errors
///
/// As `proc_listallpids` and [`listallpids_answer`], or [`listed`].
#[cfg(target_os = "macos")]
pub fn list_processes() -> io::Result<Vec<i32>> {
	// SAFETY: a null buffer asks only for the count.
	let count = listallpids_answer(unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) })?;
	// Room for the processes started since the count.
	listed(count + 256, &mut |pids| {
		let size = libc::c_int::try_from(std::mem::size_of_val(pids))
			.map_err(|_| io::Error::other(format!("a list of {} pids", pids.len())))?;
		// SAFETY: `pids` has room for `size` bytes.
		listallpids_answer(unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) })
	})
}

/// The number of pids `n` that `proc_listallpids` returned, or the
/// failure it stands for. libproc returns 0, not -1, when the system call
/// fails (its `proc_listpids` turns the -1 into 0:
/// `libsyscall/wrappers/libproc/libproc.c:45-73`, xnu-11417.140.69), and a
/// real list holds this process at least, so 0 is a failure as a negative
/// count is.
///
/// # Errors
///
/// `n` 0 or below, with the error number set then.
pub fn listallpids_answer(n: libc::c_int) -> io::Result<usize> {
	match usize::try_from(n) {
		Ok(n) if n > 0 => Ok(n),
		_ => Err(io::Error::other(format!(
			"proc_listallpids returned {n} (the error number then: {})",
			io::Error::last_os_error()
		))),
	}
}

/// How many times [`listed`] asks, doubling the buffer each time.
const LIST_TRIES: usize = 8;

/// The pids `fill` writes into a buffer of `room` of them (it returns how
/// many it wrote), asked again with twice the room while a call fills the
/// buffer: a full buffer may have left processes out (XNU's
/// `proc_listpids` stops at the buffer's end and returns success,
/// `bsd/kern/proc_info.c:465-467`, xnu-11417.140.69). A call that leaves
/// room is taken as it is, which is no proof that no process was left out
/// ([`list_processes`]).
///
/// # Errors
///
/// As `fill`; and when each of [`LIST_TRIES`] calls filled its buffer.
pub fn listed(
	mut room: usize,
	fill: &mut dyn FnMut(&mut [i32]) -> io::Result<usize>,
) -> io::Result<Vec<i32>> {
	for _ in 0..LIST_TRIES {
		let mut pids = vec![0; room.max(1)];
		let n = fill(&mut pids)?;
		if n < pids.len() {
			pids.truncate(n);
			return Ok(pids);
		}
		room = pids.len().saturating_mul(2);
	}
	Err(io::Error::other(format!(
		"each of {LIST_TRIES} lists of the processes filled its buffer, the last of {} pids",
		room / 2
	)))
}

/// The command name of process `pid` (`proc_bsdinfo`'s `pbi_comm`); empty
/// once it has gone.
#[cfg(target_os = "macos")]
fn command_line(pid: i32) -> String {
	super::bsd_info(pid).map_or_else(String::new, |info| super::comm(&info))
}
