//! Job control of the interactive shell: zsh 5.9 `jobs.c` (process
//! groups, the terminal handoff, stops and continues, job notices), the
//! job parts of `exec.c` (`entersubsh`, `addproc`, the `list_pipe` fork of
//! a suspended construct) and `init.c` (`init_io`, `acquire_pgrp`,
//! `release_pgrp`); bash's `jobs.c` where the dialects differ.
//!
//! **Layout.** At interactive startup the shell opens its terminal (zsh
//! `SHTTY`, [`init_io`]) and, with `MONITOR`, makes itself the leader of
//! the terminal's foreground process group ([`Pgrp`]), ignoring
//! `TSTP`/`TTIN`/`TTOU` while its jobs get the defaults. Every job runs in
//! a process group of its own ([`pgroup`]): the shell's own foreground
//! commands (a pipeline at a time, keyed by the root vproc), a background
//! job (keyed by its vproc, [`leader_of`]). A foreground job owns
//! the terminal; when it stops or ends the terminal comes back
//! ([`reclaim`]).
//!
//! **Stops.** An external of the shell's foreground stopping makes the
//! running command a stopped job ([`suspend`]): what the shell was in the
//! middle of moves to a new job vproc that runs on to the end of the
//! top-level pipeline once continued (zsh forks the rest of a construct;
//! a lone command is just that command), and the shell goes on after it
//! with `$?` 128 + the signal. Stops and continues of other jobs reach the
//! job table after the scheduler turn that saw them ([`Shell::job_events`]).

use std::{
	fmt::Write as _,
	task::{Context, Poll, Waker},
};

use bstr::BString;

use super::{
	Cx, Kernel, Shell,
	exec::{self, Flow},
	proc::{Frame, FrameKind, JobState, PendingWrite, Saved, Saves, Scratch, ScriptKind, Vproc},
	state, untrapped as rule,
};
use crate::bash::{
	ControlHandle,
	fd::{FdOrigin, FdRef, WriteCall},
	host::{ExtProc, OsHandle, PgroupSpec, ProcEvent},
	ids::{Dialect, JobId, Platform, Vpid},
	ir::{Opcode, Unit},
	signal::{SigTarget, Signal},
	store::{JobProcs, KeyBuf, MiscKey, OptId, ProcState, TrapKey},
	term::{SetWhen, TermFlag, Termios},
	zshopt::ZshOpt,
};

/// The interactive shell's process groups (zsh `mypgrp`, `origpgrp`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pgrp {
	/// The group the shell leads and that owns the terminal between jobs.
	mine: i32,
	/// The group the shell was started in, given the terminal back at exit.
	orig: i32,
}

/// Job-control state of a shell ([`Kernel::jobctl`]). Not imaged: process
/// groups and terminals do not survive a restore (a restored shell runs
/// without job control).
#[derive(Default)]
pub struct JobCtl {
	/// The shell is interactive (set by [`init_io`]).
	interactive: bool,
	/// The root vproc: the key of the shell's own foreground job.
	root:        Option<Vpid>,
	/// zsh `SHTTY`: the shell's terminal, where job notices go.
	shtty:       Option<FdRef>,
	/// Job notices and the continues ordered after them. The mutex permits
	/// notice writers that borrow the kernel immutably.
	shout:       parking_lot::Mutex<Shout>,
	/// Its handle for the [`crate::bash::Terminal`] seam.
	handle:      Option<OsHandle>,
	/// `MONITOR` acquired the terminal (zsh `jobbing` with a terminal).
	pgrp:        Option<Pgrp>,
	/// The shell's terminal modes (zsh `shttyinfo`).
	modes:       Option<Termios>,
	/// `(job key, pgid)`: the process group of each job that has one.
	groups:      Vec<(Vpid, u32)>,
	/// `(vproc, job key)` for vprocs outside the shell's foreground job
	/// ([`leader_of`]): a background job and what it runs, a command
	/// substitution (`None`: no job, the shell's own group). Kept here
	/// rather than in the vproc (idle vproc ≤ 2,048 B back to back); only while
	/// the shell does job control.
	leaders:     Vec<(Vpid, Option<Vpid>)>,
	/// Terminal modes of stopped jobs, put back by `fg` (zsh `jn->ty`).
	job_modes:   Vec<(Vpid, Termios)>,
	/// The job owning the terminal: the root (its own commands) or the
	/// job `fg` resumed.
	fg:          Option<Vpid>,
	/// Stops and continues externals of non-root vprocs reported during
	/// the turn: `(vproc, event)`.
	events:      Vec<(Vpid, ProcEvent)>,
	/// A process of the shell's foreground job stopped: the root suspends
	/// the job when it runs next.
	fg_stop:     Option<Signal>,
	/// `(child, job)`: children of the shell that moved into a suspended
	/// job ([`suspend`]), re-parented after the turn.
	reparent:    Vec<(Vpid, Vpid)>,
	/// Background jobs whose `[n] pid…` line is still to be printed.
	announce:    Vec<Announce>,
	/// `(job, text)`: a suspended construct's own text (zsh's super-job),
	/// shown once it is done; until then the job shows the process that
	/// stopped (the sub-job).
	texts:       Vec<(Vpid, BString)>,
	/// zsh `stopmsg`: `exit` warned about jobs; counts down per command.
	stopmsg:     u8,
	/// The terminal `read -k`/`-q` put in cbreak mode, with the modes it
	/// had ([`set_cbreak`]).
	cbreak:      Option<(FdRef, Termios)>,
	/// zsh `scriptname` and `lineno` as the shell leaves, which the
	/// `SIGHUP` warning names: a script's path and the line its end is on;
	/// `None` and line 1 for a `-c` string (`zsh`; zsh `execlist` puts back
	/// the line it started at).
	site:        (Option<BString>, u32),
	/// zsh ran the last command of its `-c` string in place of itself
	/// ([`replaced`]): the shell's process is that program now.
	replaced:    bool,
}

/// Notices reach the terminal in order, each written and settled before
/// the next one or its deferred `SIGCONT`. The writer wakes the scheduler
/// rather than blocking it.
#[derive(Default)]
struct Shout {
	items: std::collections::VecDeque<ShoutItem>,
	off:   usize,
	write: WriteCall,
}

enum ShoutItem {
	Text(Vec<u8>),
	Cont(JobId),
}

impl JobCtl {
	/// A process of the shell's foreground job stopped and the root has not
	/// suspended the job yet ([`pending_suspend`]).
	pub const fn has_fg_stop(&self) -> bool {
		self.fg_stop.is_some()
	}

	/// The shell acquired the terminal for job control (`MONITOR` with a
	/// terminal at some point).
	pub const fn has_pgrp(&self) -> bool {
		self.pgrp.is_some()
	}
}

/// zsh `sigmsg`: how a signal is named in job notices on `platform`. The
/// text is that of the name zsh's build gave the signal's number
/// ([`Signal::zsh_name`]): on Linux 29 is `POLL` (`pollable event
/// occurred`), and 6 is `ABRT` (`abort`), as in zsh after 5.9.
pub const fn sigmsg(sig: Signal, platform: Platform) -> &'static str {
	match sig {
		Signal::Io if matches!(platform, Platform::Linux) => "pollable event occurred",
		Signal::Hup => "hangup",
		Signal::Int => "interrupt",
		Signal::Quit => "quit",
		Signal::Ill => "illegal hardware instruction",
		Signal::Trap => "trace trap",
		Signal::Abrt => "abort",
		Signal::Bus => "bus error",
		Signal::Fpe => "floating point exception",
		Signal::Kill => "killed",
		Signal::Usr1 => "user-defined signal 1",
		Signal::Segv => "segmentation fault",
		Signal::Usr2 => "user-defined signal 2",
		Signal::Pipe => "broken pipe",
		Signal::Alrm => "alarm",
		Signal::Term => "terminated",
		Signal::Chld => "death of child",
		Signal::Cont => "continued",
		Signal::Stop => "suspended (signal)",
		Signal::Tstp => "suspended",
		Signal::Ttin => "suspended (tty input)",
		Signal::Ttou => "suspended (tty output)",
		Signal::Urg => "urgent condition",
		Signal::Xcpu => "cpu limit exceeded",
		Signal::Xfsz => "file size limit exceeded",
		Signal::Vtalrm => "virtual time alarm",
		Signal::Prof => "profile signal",
		Signal::Winch => "window size changed",
		Signal::Io => "i/o ready",
		Signal::Sys => "invalid system call",
		Signal::Emt => "EMT instruction",
		Signal::Info => "status request from keyboard",
		Signal::Stkflt => "SIGSTKFLT",
		Signal::Pwr => "power fail",
		_ => "unknown signal",
	}
}

/// The signal that ended a job with `status` (128 + n), if any.
pub fn death_signal(status: i32, platform: Platform) -> Option<Signal> {
	status
		.checked_sub(128)
		.and_then(|n| u8::try_from(n).ok())
		.and_then(|n| Signal::from_number(n, platform))
}

/// What [`format_job`] prints a job line for (zsh `printjob`'s `lng` and
/// `synch`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct JobLine {
	/// `lng & 1` (`jobs -l`): the job's pid before its status.
	pub pid:      bool,
	/// `lng & 2` (`jobs -p`): the process group leader's pid.
	pub leader:   bool,
	/// The job continued (`fg`, `bg`): `continued` instead of `running`.
	pub conted:   bool,
	/// The shell's current foreground job (zsh `thisfmt`): `zsh: ` instead
	/// of `[n]  + `.
	pub thisfmt:  bool,
	/// The columns a line of processes in the same state fills at most
	/// (zsh `lineleng`, `zterm_columns`).
	pub lineleng: usize,
}

/// zsh `printjob`'s line for job `number` of `vp`'s table: `[1]  + done
/// sleep 1`, `zsh: suspended  vim`. The status word is padded to the
/// longest one shown plus two (at least `continued`'s nine). `None` when
/// there is no such job. The `(pwd …)` line is the caller's. A job of
/// several processes (a background pipeline, [`JobProcs`], or the job of a
/// pipeline the shell runs, [`super::zsh::jobslots::add_pipeline`]) gets a
/// line per process ([`format_procs`]).
pub fn format_job(vp: &Vproc, number: u32, how: JobLine, platform: Platform) -> Option<Vec<u8>> {
	let job = vp.jobs.get(number)?;
	if let Some(procs) = job.procs.as_deref().filter(|p| !p.list.is_empty()) {
		return Some(format_procs(vp, number, procs, how, platform));
	}
	let word: String = match job.state {
		JobState::Running if how.conted => "continued".into(),
		JobState::Running => "running".into(),
		JobState::Stopped(sig) => sigmsg(sig, platform).into(),
		JobState::Done(0) => "done".into(),
		JobState::Done(status) => match death_signal(status, platform) {
			Some(sig) => sigmsg(sig, platform).into(),
			None => format!("exit {status:<4}"),
		},
	};
	let len = word.len().max(9);
	let mut line = Vec::with_capacity(32 + job.text.len());
	if how.thisfmt {
		line.extend_from_slice(b"zsh: ");
	} else {
		line.extend_from_slice(format!("[{number}]  {} ", mark(vp, number)).as_bytes());
	}
	if how.pid || how.leader {
		line.extend_from_slice(format!("{} ", job.pid()).as_bytes());
	}
	line.extend_from_slice(format!("{word:<w$}", w = len + 2).as_bytes());
	line.extend_from_slice(&job.text);
	line.extend_from_slice(job.owner_note().as_bytes());
	line.push(b'\n');
	Some(line)
}

/// zsh's mark of job `number`: `+` for the current job, `-` for the
/// previous one.
fn mark(vp: &Vproc, number: u32) -> char {
	if vp.jobs.current == Some(number) {
		'+'
	} else if vp.jobs.previous == Some(number) {
		'-'
	} else {
		' '
	}
}

/// zsh `printjob`'s lines for job `number`, whose processes are `procs`:
/// each line shows a process's state, then the commands of it and of the
/// processes after it in the same state while they fit in `how.lineleng`
/// columns (none for `jobs -l` or `-p`, each its own line); a line ends
/// with `| ` when a process follows. The first line has the job's number
/// and mark, the others spaces in their place. The states are padded to
/// the longest signal name shown plus two (at least nine).
fn format_procs(
	vp: &Vproc,
	number: u32,
	procs: &JobProcs,
	how: JobLine,
	platform: Platform,
) -> Vec<u8> {
	let list = &procs.list;
	let len = list
		.iter()
		.filter_map(|p| match p.state {
			ProcState::Killed(sig) | ProcState::Stopped(sig) => Some(sigmsg(sig, platform).len()),
			ProcState::Running | ProcState::Exited(_) => None,
		})
		.fold(9, usize::max);
	let mut out = Vec::new();
	let (pid, mut leader) = (how.pid, how.leader);
	let mut skip = 0;
	let mut i = 0;
	while i < list.len() {
		// `qn`: the first process on the next line.
		let mut q = i + 1;
		if !(pid || leader) {
			let mut len2 = if how.thisfmt { 5 } else { 10 } + len;
			while let Some(p) = list.get(q) {
				let more = if q + 1 < list.len() { 3 } else { 0 };
				if p.state != list[i].state || p.text.len() + len2 + more > how.lineleng {
					break;
				}
				len2 += p.text.len() + 2;
				q += 1;
			}
		}
		if !how.thisfmt || pid || leader {
			if i == 0 {
				out.extend_from_slice(format!("[{number}]  {} ", mark(vp, number)).as_bytes());
			} else {
				let indent = if number > 9 { 8 } else { 7 };
				out.resize(out.len() + indent, b' ');
			}
		} else {
			out.extend_from_slice(b"zsh: ");
		}
		if pid {
			out.extend_from_slice(format!("{} ", list[i].pid()).as_bytes());
		} else if leader {
			// `gleader`: the first process.
			let text = format!("{} ", list[0].pid());
			skip = text.len();
			out.extend_from_slice(text.as_bytes());
			leader = false;
		} else {
			out.resize(out.len() + skip, b' ');
		}
		let word = match list[i].state {
			ProcState::Running if how.conted => String::from("continued"),
			ProcState::Running => String::from("running"),
			ProcState::Exited(0) => String::from("done"),
			ProcState::Exited(status) => format!("exit {status:<4}"),
			ProcState::Killed(sig) | ProcState::Stopped(sig) => String::from(sigmsg(sig, platform)),
		};
		out.extend_from_slice(format!("{word:<w$}", w = len + 2).as_bytes());
		for (j, p) in list.iter().enumerate().take(q).skip(i) {
			out.extend_from_slice(&p.text);
			if j + 1 < list.len() {
				out.extend_from_slice(b" | ");
			}
		}
		out.push(b'\n');
		i = q;
	}
	out
}

/// Queue a job notice on the shell's terminal (zsh `shout`), else its
/// standard output. Later output and commands wait until it is out.
pub fn notice(k: &Kernel, vp: &mut Vproc, bytes: &[u8]) {
	if k.jobctl.shtty.is_none() {
		vp.out.push_back(PendingWrite::new(1, BString::from(bytes)));
		return;
	}
	k.jobctl
		.shout
		.lock()
		.items
		.push_back(ShoutItem::Text(bytes.to_vec()));
	if drain_shout(k) {
		super::zle::tty::hold(&mut vp.out);
	}
}

/// Continue a job only after the terminal has written the notices queued
/// before it, as zsh's `bg` and `fg` do.
pub fn continue_job(k: &Kernel, id: JobId) {
	let mut shout = k.jobctl.shout.lock();
	if shout.items.is_empty() {
		ControlHandle(k.ctl.clone()).signal(SigTarget::Job(id), Signal::Cont);
		return;
	}
	shout.items.push_back(ShoutItem::Cont(id));
	drain(&mut shout, k.jobctl.shtty.as_ref(), &k.ctl, &k.waker);
}

/// Drain queued notices and continues as the terminal takes them. Returns
/// whether anything remains; the writer thread registers this kernel's waker.
pub fn drain_shout(k: &Kernel) -> bool {
	drain(&mut k.jobctl.shout.lock(), k.jobctl.shtty.as_ref(), &k.ctl, &k.waker)
}

/// The shell's next output waits until all its terminal notices are out.
pub fn shout_waits(k: &Kernel, vp: &Vproc) -> bool {
	k.jobctl.root == Some(vp.vpid) && drain_shout(k)
}

/// Read-only counterpart of [`shout_waits`], for the builtin fast path.
pub fn shout_pending(k: &Kernel, vp: &Vproc) -> bool {
	k.jobctl.root == Some(vp.vpid) && !k.jobctl.shout.lock().items.is_empty()
}

/// Drain with the scheduler's waker or the leaving shell's thread waker.
/// As in zsh, a failed notice write is discarded.
fn drain(
	shout: &mut Shout,
	tty: Option<&FdRef>,
	ctl: &std::sync::Arc<super::control::Ctl>,
	waker: &Waker,
) -> bool {
	let mut cx = Context::from_waker(waker);
	while let Some(item) = shout.items.front() {
		match item {
			ShoutItem::Text(bytes) => {
				if let Some(tty) = tty
					&& shout.off < bytes.len()
				{
					match shout.write.poll(&mut cx, tty, &bytes[shout.off..]) {
						Poll::Ready(Ok(n)) if n > 0 => {
							shout.off += n;
							continue;
						},
						Poll::Pending => return true,
						Poll::Ready(_) => {},
					}
				}
				shout.items.pop_front();
				shout.off = 0;
				shout.write = WriteCall::default();
			},
			&ShoutItem::Cont(id) => {
				shout.items.pop_front();
				ControlHandle(ctl.clone()).signal(SigTarget::Job(id), Signal::Cont);
			},
		}
	}
	false
}

/// Wake the leaving shell's thread once its final write has settled.
struct Unpark(std::thread::Thread);

impl std::task::Wake for Unpark {
	fn wake(self: std::sync::Arc<Self>) {
		self.0.unpark();
	}
}

/// Wait on this thread for the shell's final warning to be written and
/// settled. No scheduler runs once the shell is leaving.
fn write_waiting(fd: &FdRef, bytes: &[u8]) {
	let waker = Waker::from(std::sync::Arc::new(Unpark(std::thread::current())));
	let mut cx = Context::from_waker(&waker);
	let mut write = WriteCall::default();
	let mut off = 0;
	while off < bytes.len() {
		match write.poll(&mut cx, fd, &bytes[off..]) {
			Poll::Ready(Ok(n)) if n > 0 => off += n,
			Poll::Ready(_) => return,
			Poll::Pending => std::thread::park(),
		}
	}
}

/// zsh `init_io` for an interactive shell, called once by
/// [`Shell::create`]: open the shell's terminal and, with `MONITOR`, take
/// over its foreground (`acquire_pgrp`; without a terminal, or when that
/// fails, `MONITOR` goes off as in zsh). The shell then catches `INT`,
/// `WINCH` and `ALRM` for its whole life and ignores `QUIT` and `TERM`, and
/// `TSTP`/`TTIN`/`TTOU` while it does job control; its externals start
/// with the default dispositions.
pub fn init_io(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) {
	k.jobctl.interactive = true;
	k.jobctl.root = Some(vp.vpid);
	k.jobctl.fg = Some(vp.vpid);
	// zsh `init_signals`: an interactive zsh starts every signal at its
	// default, so what was ignored on entry is not passed on to its
	// commands (except `QUIT`, which it records as ignored), and its own
	// handlers decide what an untrapped signal does ([`untrapped`]).
	if vp.mode.dialect() == Dialect::Zsh {
		for sig in cx.host.ignored_signals().iter() {
			if sig != Signal::Quit {
				k.root
					.set_record(cx.store, KeyBuf::Trap(TrapKey::Signal(sig)), None);
			}
		}
		k.root
			.set_record(cx.store, KeyBuf::Misc(MiscKey::HeldIgnored), None);
	}
	open_shtty(k, cx);
	let monitor = state::option(&mut k.root, cx.store, vp, OptId::Monitor).unwrap_or(false);
	if monitor
		&& !acquire(k, cx)
		&& let Err(err) = state::set_zsh_option(&mut k.root, cx.store, vp, ZshOpt::Monitor, false)
	{
		k.fail(err);
	}
	// Its own catches and ignores ([`catches`], [`ignores`]), asked for
	// through the one rule ([`rule::reinstall_these`]).
	let own = CAUGHT.into_iter().chain(IGNORED).chain(STOPS);
	if let Err(err) = rule::reinstall_these(k, cx, vp, own) {
		k.fail(err);
	}
}

/// Open the shell's terminal (zsh `init_io`: `SHTTY`) and read its modes
/// (`shttyinfo`); nothing when the host has no terminal.
fn open_shtty(k: &mut Kernel, cx: &mut Cx<'_>) {
	if k.jobctl.shtty.is_some() {
		return;
	}
	if let Some(term) = cx.host.terminal()
		&& let Ok(Some(tty)) = term.open_controlling()
	{
		let handle = tty.file.os_handle();
		k.jobctl.modes = handle.and_then(|h| term.attrs(h).ok());
		k.jobctl.handle = handle;
		k.jobctl.shtty = Some(FdRef::open(tty.file, FdOrigin::Host));
	}
}

/// The signals the interactive root catches for its own handlers.
const CAUGHT: [Signal; 3] = [Signal::Int, Signal::Winch, Signal::Alrm];

/// The signals the interactive root ignores.
const IGNORED: [Signal; 2] = [Signal::Quit, Signal::Term];

/// The terminal stop signals a shell doing job control ignores.
const STOPS: [Signal; 3] = [Signal::Tstp, Signal::Ttin, Signal::Ttou];

/// Whether the root catches `sig` for its interactive handler
/// ([`untrapped`]): [`CAUGHT`], interactive only.
pub fn catches(k: &Kernel, sig: Signal) -> bool {
	k.jobctl.interactive && CAUGHT.contains(&sig)
}

/// Whether the root ignores `sig` itself (zsh `init_signals`,
/// `acquire_pgrp`): [`IGNORED`] when interactive, and [`STOPS`] while it
/// does job control.
pub fn ignores(k: &Kernel, sig: Signal) -> bool {
	(k.jobctl.interactive && IGNORED.contains(&sig))
		|| (k.jobctl.pgrp.is_some() && STOPS.contains(&sig))
}

/// zsh `acquire_pgrp`: wait until the shell's group owns the terminal (a
/// shell started in the background stops on `SIGTTIN` until it is brought
/// to the foreground), then lead a group of its own and give it the
/// terminal. `false` when the shell cannot (no terminal, `setpgid`
/// refused).
fn acquire(k: &mut Kernel, cx: &mut Cx<'_>) -> bool {
	let Some(h) = k.jobctl.handle else {
		return false;
	};
	let me = i32::try_from(cx.host.shell_pid()).unwrap_or(0);
	let Some(term) = cx.host.terminal() else {
		return false;
	};
	let orig = term.process_group();
	let mut mine = orig;
	let mut last = mine;
	let mut tries = 0;
	loop {
		let Some(term) = cx.host.terminal() else {
			return false;
		};
		match term.foreground(h) {
			Ok(fg) if fg != mine => {},
			_ => break,
		}
		mine = term.process_group();
		if mine == me {
			let _ = term.set_foreground(h, mine);
		}
		if term.foreground(h).is_ok_and(|fg| fg == mine) {
			break;
		}
		// zsh's `read(0, NULL, 0)`: the kernel stops a background reader's
		// group with `SIGTTIN`, which is what this does.
		let _ = cx.host.signal_process(0, Some(Signal::Ttin));
		let Some(term) = cx.host.terminal() else {
			return false;
		};
		mine = term.process_group();
		if mine == last {
			tries += 1;
			if tries == 100 {
				break;
			}
		}
		last = mine;
	}
	if mine != me {
		let Some(term) = cx.host.terminal() else {
			return false;
		};
		if term.set_process_group(0, 0).is_err() {
			return false;
		}
		mine = me;
		let _ = term.set_foreground(h, mine);
	}
	k.jobctl.pgrp = Some(Pgrp { mine, orig });
	true
}

/// zsh `dosetopt` turning `MONITOR` on from a builtin (`set -m`, `setopt
/// monitor`, `options[monitor]=on`): with a terminal the shell takes it
/// over (`acquire_pgrp`) and starts ignoring the terminal stop signals;
/// without one the option cannot change (`can't change option`).
pub fn enable_monitor(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> bool {
	open_shtty(k, cx);
	if k.jobctl.handle.is_none() {
		return false;
	}
	if vp.parent.is_some() {
		return true;
	}
	if k.jobctl.root.is_none() {
		k.jobctl.root = Some(vp.vpid);
		k.jobctl.fg = Some(vp.vpid);
	}
	if k.jobctl.pgrp.is_none()
		&& acquire(k, cx)
		&& let Err(err) = rule::reinstall_these(k, cx, vp, STOPS.into_iter())
	{
		k.fail(err);
	}
	true
}

/// The interactive root got `sig` with no trap set: what zsh's handler
/// does. `INT` abandons the command being run (`errflag |=
/// ERRFLAG_INT`; `$?` 130); `ALRM`, `QUIT` and `TERM` are ignored.
/// `false` for any other signal (its default action applies).
pub fn untrapped(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, sig: Signal) -> bool {
	if !k.jobctl.interactive || vp.parent.is_some() {
		return false;
	}
	match sig {
		Signal::Int => {
			interrupt(k, cx, vp);
			true
		},
		Signal::Alrm | Signal::Quit | Signal::Term => true,
		Signal::Tstp | Signal::Ttin | Signal::Ttou => k.jobctl.pgrp.is_some(),
		_ => false,
	}
}

/// Abandon the command line the root is running: frames above the run's
/// script go, the script reads its next command.
fn interrupt(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) {
	end_cbreak(k, cx);
	if vp.frames.is_empty() {
		return;
	}
	exec::unwind(&mut k.root, cx.store, vp, 1);
	exec::clear_scratch(&mut k.root, cx.store, vp);
	let f = &mut vp.frames[0];
	let saves: Vec<Saves> = std::mem::take(&mut f.redirs);
	f.loops.clear();
	f.enters.clear();
	f.cases.clear();
	f.times.clear();
	f.debug_pc = None;
	if matches!(f.kind, FrameKind::Script { .. }) {
		f.unit = None;
	}
	for s in saves.into_iter().rev() {
		exec::restore(vp, s.fds);
	}
	vp.status = 130;
	vp.blocked = None;
}

/// Whether the shell does job control now: it acquired the terminal and
/// `MONITOR` is on.
pub fn jobbing(k: &mut Kernel, cx: &mut Cx<'_>) -> bool {
	jobbing_with(k, cx.store)
}

/// [`jobbing`] with the store alone (a fork as it starts).
pub fn jobbing_with(k: &mut Kernel, store: &mut dyn crate::bash::store::StateStore) -> bool {
	k.jobctl.pgrp.is_some() && k.root.option(store, OptId::Monitor).unwrap_or(false)
}

/// Whether the shell is interactive ([`init_io`] ran).
pub const fn interactive(k: &Kernel) -> bool {
	k.jobctl.interactive
}

/// The process group of job `key` (a job vproc, or the root for the
/// shell's own foreground commands), once one of its processes leads one.
pub fn group(k: &Kernel, key: Vpid) -> Option<u32> {
	k.jobctl
		.groups
		.iter()
		.find(|(l, _)| *l == key)
		.map(|&(_, g)| g)
}

fn set_group(k: &mut Kernel, key: Vpid, pgid: u32) {
	match k.jobctl.groups.iter_mut().find(|(l, _)| *l == key) {
		Some(entry) => entry.1 = pgid,
		None => k.jobctl.groups.push((key, pgid)),
	}
}

fn take_group(k: &mut Kernel, key: Vpid) -> Option<u32> {
	let i = k.jobctl.groups.iter().position(|(l, _)| *l == key)?;
	Some(k.jobctl.groups.swap_remove(i).1)
}

/// The job whose process group the externals of vproc `vpid` join: the
/// root's own key for the shell and what runs in its foreground, a
/// background job's vpid for that job and its children, `None` in a
/// command substitution (its externals stay in the shell's group, zsh
/// `ESUB_NOMONITOR`).
pub fn leader_of(k: &Kernel, vpid: Vpid) -> Option<Vpid> {
	match k.jobctl.leaders.iter().find(|(v, _)| *v == vpid) {
		Some(&(_, leader)) => leader,
		None => k.jobctl.root.or(Some(vpid)),
	}
}

/// Set vproc `vpid`'s job ([`leader_of`]); kept only under job control.
pub fn set_leader(k: &mut Kernel, vpid: Vpid, leader: Option<Vpid>) {
	if k.jobctl.pgrp.is_none() {
		return;
	}
	let foreground = leader.is_some() && leader == k.jobctl.root;
	match k.jobctl.leaders.iter().position(|(v, _)| *v == vpid) {
		Some(i) if foreground => {
			k.jobctl.leaders.swap_remove(i);
		},
		Some(i) => k.jobctl.leaders[i].1 = leader,
		None if foreground => {},
		None => k.jobctl.leaders.push((vpid, leader)),
	}
}

/// New child `child` of vproc `parent` belongs to the parent's job.
pub fn inherit(k: &mut Kernel, child: Vpid, parent: Vpid) {
	if k.jobctl.pgrp.is_none() {
		return;
	}
	let leader = leader_of(k, parent);
	set_leader(k, child, leader);
}

/// Vproc `vpid` leads a job of its own (a background job, a coprocess),
/// unless it is in a command substitution.
pub fn own_job(k: &mut Kernel, vpid: Vpid) {
	if k.jobctl.pgrp.is_some() && leader_of(k, vpid).is_some() {
		set_leader(k, vpid, Some(vpid));
	}
}

/// Vproc `vpid` ended: its job entry goes.
pub fn forget_vproc(k: &mut Kernel, vpid: Vpid) {
	if !k.jobctl.leaders.is_empty() {
		k.jobctl.leaders.retain(|(v, _)| *v != vpid);
	}
}

/// Placement of an external `vp` spawns ([`crate::bash::SpawnSpec::pgroup`]):
/// with job control, its job's group (a new one for the job's first
/// process), taking the terminal when the job is in the foreground; else
/// the host's plain placement.
pub fn pgroup(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc, job: JobId) -> PgroupSpec {
	if k.jobctl.pgrp.is_none() || !jobbing(k, cx) {
		return PgroupSpec::New(job);
	}
	let Some(leader) = leader_of(k, vp.vpid) else {
		return PgroupSpec::New(job);
	};
	PgroupSpec::Job {
		join:     group(k, leader),
		terminal: if k.jobctl.fg == Some(leader) {
			k.jobctl.handle
		} else {
			None
		},
	}
}

/// `vp` spawned `ext`: under job control its group is its job's (the first
/// process's, or the one it had to lead when the old one had emptied).
pub fn spawned(k: &mut Kernel, vp: &Vproc, ext: &dyn ExtProc) {
	if k.jobctl.pgrp.is_none() {
		return;
	}
	if let (Some(leader), Some(pgid)) = (leader_of(k, vp.vpid), ext.pgid()) {
		set_group(k, leader, pgid);
	}
}

/// A background job's `[n] pid…` line still to be printed: zsh names every
/// process of the job (`[1] 1846 1847` for `a | b &`).
struct Announce {
	job:    Vpid,
	number: u32,
	/// `(vproc, pid)` per process the line names, in order: the vproc that
	/// decides the pid ([`Bang`](super::proc::Bang)) and the pid once it
	/// settled. One entry (the job's own) until its pipeline starts.
	pids:   Vec<(Vpid, Option<u32>)>,
}

/// A background job `vpid` started: an interactive shell doing job
/// control prints `[n] pid` with the pid `$!` gives (zsh `spawnjob`):
/// once it is settled, at once when nothing is left to settle.
pub fn started(k: &mut Kernel, cx: &mut Cx<'_>, vpid: Vpid, number: u32) {
	if k.jobctl.interactive && jobbing(k, cx) {
		k.jobctl
			.announce
			.push(Announce { job: vpid, number, pids: vec![(vpid, None)] });
		if !k.bang_pending(vpid) {
			bang_settled(k, vpid, None);
		}
	}
}

/// Whether job `job`'s `[n] pid…` line is still to be printed.
pub fn announcing(k: &Kernel, job: Vpid) -> bool {
	k.jobctl.announce.iter().any(|a| a.job == job)
}

/// The root's run starts its script `src`, read from `file` (`None`: a
/// `-c` string or standard input): where the warning the shell prints as
/// it leaves says it is ([`Shell::leave_job_control`]).
pub fn run_started(k: &mut Kernel, file: Option<&BString>, src: &[u8]) {
	k.jobctl.site = match file {
		// zsh reads the script to its end: the line after its last newline.
		Some(path) => {
			let lines = src.iter().filter(|&&b| b == b'\n').count();
			(Some(path.clone()), u32::try_from(lines).unwrap_or(u32::MAX).saturating_add(1))
		},
		None => (None, 1),
	};
}

/// Whether the shell does job control ([`JobCtl::pgrp`]).
pub fn controls_jobs(k: &Kernel) -> bool {
	k.jobctl.pgrp.is_some()
}

/// zsh runs the last command of its `-c` string in place of itself
/// (`execcmd_exec`'s `last1`, no trap set): its process is the program from
/// now on, so no job's end is reported any more (`update_job`) and no job
/// is hung up as it leaves (`killrunjobs`).
pub fn replaced(k: &mut Kernel) {
	k.jobctl.replaced = true;
}

/// Background job `job`'s pipeline started its stages: its line names each
/// stage's process, `(vproc, pending)`. A stage that is not pending keeps
/// its virtual pid.
pub fn pipeline_started(k: &mut Kernel, job: Vpid, stages: &[(Vpid, bool)]) {
	let Some(i) = k.jobctl.announce.iter().position(|a| a.job == job) else {
		return;
	};
	k.jobctl.announce[i].pids = stages
		.iter()
		.map(|&(stage, pending)| (stage, (!pending).then_some(stage.0)))
		.collect();
	print_settled(k, i);
}

/// An external `vp` waits for stopped or continued ([`ExtProc::poll_event`]).
/// The root's own foreground job stopping is suspended at once (`Some`:
/// the flow of the op that waited); any other change is applied to the job
/// table after the turn. `None`: the vproc goes on waiting.
pub fn ext_event(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, ev: ProcEvent) -> Option<Flow> {
	k.jobctl.pgrp?;
	match ev {
		ProcEvent::Stopped(sig) if vp.parent.is_none() => Some(suspend(k, cx, vp, sig)),
		ProcEvent::Exited(_) => None,
		ProcEvent::Continued if vp.parent.is_none() => None,
		ev => {
			k.jobctl.events.push((vp.vpid, ev));
			None
		},
	}
}

/// At the start of the root's turn: a process of its foreground job
/// stopped while the root waited for something else (a pipeline stage, a
/// subshell): suspend the job now. Whether it did.
pub fn pending_suspend(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) -> bool {
	if vp.parent.is_some() {
		return false;
	}
	let Some(sig) = k.jobctl.fg_stop.take() else {
		return false;
	};
	if vp.frames.iter().all(|f| f.unit.is_none()) {
		return false;
	}
	let _ = suspend(k, cx, vp, sig);
	true
}

/// Source text of syntax node `node`.
fn node_text(unit: &Unit, node: u32) -> BString {
	unit
		.nodes
		.get(node as usize)
		.and_then(|n| unit.source.get(n.lo as usize..n.hi as usize))
		.map_or_else(BString::default, BString::from)
}

/// Where the job that `frame` (the base frame of the root) is running
/// ends: after the outermost compound command open in it (its `Leave`,
/// and the `PopRedir` of its redirections), the end of the pipeline at the
/// pc, or the command after the pc.
fn boundary(unit: &Unit, frame: &Frame) -> u32 {
	let pc = frame.pc;
	if let Some(&(node, _)) = frame.enters.first() {
		let leave = unit
			.ops
			.iter()
			.enumerate()
			.skip(pc as usize)
			.find(|(_, op)| op.code == Opcode::Leave && op.node == node)
			.map(|(i, _)| i as u32);
		if let Some(leave) = leave {
			let mut end = leave + 1;
			if unit
				.ops
				.get(end as usize)
				.is_some_and(|op| op.code == Opcode::PopRedir && op.node == node)
			{
				end += 1;
			}
			return end;
		}
	}
	if let Some(rec) = frame.loops.first() {
		return rec.exit;
	}
	match unit.ops.get(pc as usize) {
		Some(op) if op.code == Opcode::Spawn => {
			unit.spawns.get(op.a as usize).map_or(pc + 1, |s| s.end)
		},
		_ => pc + 1,
	}
}

/// The child vprocs (subshells, pipeline stages) the op owning `sc` still
/// waits for.
fn live_children(sc: &Scratch, out: &mut Vec<Vpid>) {
	out.extend(
		sc.children
			.iter()
			.filter(|(_, s)| s.is_none())
			.map(|(v, _)| *v),
	);
}

/// A copy of saved fd slots (the objects are shared).
fn copy_saves(saves: &[Saved]) -> Vec<Saved> {
	saves
		.iter()
		.map(|s| Saved { fd: s.fd, prev: s.prev.clone() })
		.collect()
}

/// Undo in `vp` what the op owning `sc` did to it (its redirections, its
/// temporary scope), as dropping the scratch would; the scratch itself
/// moved to the suspended job.
fn undo_scratch(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, sc: &Scratch) {
	if let Some(io) = sc.io.as_deref() {
		for s in io.saved.iter().rev() {
			vp.fds.set(s.fd, s.prev.clone());
		}
	}
	if sc.exec.as_ref().is_some_and(|e| e.scoped) {
		state::drop_scope(&mut k.root, cx.store, vp);
	}
}

/// zsh's handling of a stopped foreground job of the shell itself
/// (`waitjobs` seeing `STAT_STOPPED`, and the `list_pipe` fork when a
/// construct of the shell was running): what the root was in the middle of
/// becomes stopped job `[n]`, a new job vproc that runs on to the end of
/// the top-level pipeline (or compound command) once continued, with the
/// frames, op state, external and pipeline stages it owned; the root drops
/// them as if they had returned and goes on after that pipeline with `$?`
/// 128 + `sig`. The terminal comes back, the job's modes are kept for `fg`,
/// and `zsh: suspended  text` is printed.
pub fn suspend(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, sig: Signal) -> Flow {
	k.jobctl.fg_stop = None;
	let platform = k.engine.config().platform;
	// A sourced file's commands are pipelines of their own (zsh resets
	// `list_pipe` in `execlist` under `sourcelevel`).
	let base = vp
		.frames
		.iter()
		.rposition(|f| matches!(f.kind, FrameKind::Script { what: ScriptKind::Source, .. }))
		.unwrap_or(0);
	let Some(unit) = vp.frames.get(base).and_then(|f| f.unit.clone()) else {
		return Flow::Call;
	};
	// The stopped job is a child of its own.
	if let Some(flow) = exec::fork_failed(k, vp, cx, 1, exec::line_of(vp, 0)) {
		return flow;
	}
	let pc = vp.frames[base].pc;
	let construct = !vp.frames[base].enters.is_empty()
		|| !vp.frames[base].loops.is_empty()
		|| vp.frames[base + 1..]
			.iter()
			.any(|f| f.kind != FrameKind::Stage);
	let end = boundary(&unit, &vp.frames[base]);
	// zsh names the job by the process that stopped inside a construct, by
	// the pipeline otherwise.
	let text = if construct {
		vp.frames
			.last()
			.and_then(|f| {
				let u = f.unit.as_ref()?;
				u.ops.get(f.pc as usize).map(|op| node_text(u, op.node))
			})
			.unwrap_or_default()
	} else {
		unit
			.ops
			.get(pc as usize)
			.map_or_else(BString::default, |op| node_text(&unit, op.node))
	};
	// The construct as a whole (zsh's super-job text).
	let whole = if construct {
		let node = vp.frames[base]
			.enters
			.first()
			.map(|&(node, _)| node)
			.or_else(|| unit.ops.get(pc as usize).map(|op| op.node));
		node.map(|n| exec::job_text(k, cx, vp, &unit, n))
	} else {
		None
	};
	// After a construct the rest of the command line is dropped, as zsh's
	// parent shell does after the `list_pipe` fork; after a plain pipeline
	// the line goes on.
	let resume = if construct {
		unit
			.ops
			.iter()
			.rposition(|op| op.code == Opcode::End)
			.map_or(end, |i| i as u32)
	} else {
		end
	};
	let mut job = vp.child(k, cx.store, std::sync::Arc::clone(&unit), pc, vp.fds.clone());
	set_leader(k, job.vpid, Some(job.vpid));
	if let Some(whole) = whole {
		k.jobctl.texts.push((job.vpid, whole));
	}
	job.stopped = true;
	let mut children: Vec<Vpid> = Vec::new();
	// Frames above the base move to the job; the shell pops stand-ins with
	// the same kind and saved fds, so it returns from them as usual.
	let mut moved: Vec<Frame> = Vec::new();
	while vp.frames.len() > base + 1 {
		let top = vp.frames.len() - 1;
		let f = &mut vp.frames[top];
		let mut stand_in = Frame::new(f.unit.clone(), f.pc, f.kind.clone());
		stand_in.redirs = f.redirs.iter().map(|s| copy_saves(&s.fds).into()).collect();
		stand_in.getopts.clone_from(&f.getopts);
		let frame = std::mem::replace(f, stand_in);
		if let Some(sc) = frame.scratch.as_deref() {
			undo_scratch(k, cx, vp, sc);
			live_children(sc, &mut children);
		}
		exec::pop_frame(&mut k.root, cx.store, vp);
		moved.push(frame);
	}
	moved.reverse();
	// The base frame's part: the op at the pc and the open compounds.
	let f = &mut vp.frames[base];
	let scratch = f.scratch.take();
	let enters = std::mem::take(&mut f.enters);
	let loops = std::mem::take(&mut f.loops);
	let cases = std::mem::take(&mut f.cases);
	let redirs = std::mem::take(&mut f.redirs);
	f.pc = resume;
	f.debug_pc = None;
	let root_saves: Vec<Vec<Saved>> = redirs.iter().map(|s| copy_saves(&s.fds)).collect();
	if let Some(sc) = scratch.as_deref() {
		undo_scratch(k, cx, vp, sc);
		live_children(sc, &mut children);
	}
	for saves in root_saves.into_iter().rev() {
		exec::restore(vp, saves);
	}
	let jf = &mut job.frames[0];
	jf.scratch = scratch;
	jf.enters = enters;
	jf.loops = loops;
	jf.cases = cases;
	jf.redirs = redirs;
	jf.kind = FrameKind::Job { stop_at: end };
	job.frames.extend(moved);
	job.trap_frames = u16::try_from(
		job.frames
			.iter()
			.filter(|f| matches!(f.kind, FrameKind::Script { what: ScriptKind::Trap { .. }, .. }))
			.count(),
	)
	.unwrap_or(u16::MAX);
	let jvpid = job.vpid;
	for child in children {
		match k.spawned.iter_mut().find(|p| p.vpid == child) {
			Some(p) => p.parent = Some(jvpid),
			None => k.jobctl.reparent.push((child, jvpid)),
		}
		set_leader(k, child, Some(jvpid));
	}
	let pgid = take_group(k, vp.vpid);
	if let Some(pgid) = pgid {
		set_group(k, jvpid, pgid);
	}
	let id = k.job_id(cx.store);
	// zsh: the lowest free slot of its table (`initjob`).
	let number = if vp.mode.dialect() == Dialect::Zsh {
		super::zsh::jobslots::add_stopped(k, cx.store, vp, id, jvpid, text)
	} else {
		vp.jobs.add(id, jvpid, text, true, vp.cwd.clone())
	};
	if let Some(entry) = vp.jobs.get_mut(number) {
		entry.state = JobState::Stopped(sig);
		entry.notified = true;
		entry.os_pid = pgid;
	}
	stopped_current(vp, number);
	k.spawned.push(Box::new(job));
	reclaim(k, cx, Some(jvpid), false);
	// zsh `printjob`: a newline first after a `^Z` of the job itself
	// (`doputnl`), not after a construct's; bash's line has its own
	// ([`notice_line`]).
	let mut line = Vec::new();
	if sig == Signal::Tstp && !construct && vp.mode.dialect() == Dialect::Zsh {
		line.push(b'\n');
	}
	let how = notice_how(k, cx, vp, true);
	if let Some(text) = notice_line(k, cx, vp, number, how, platform) {
		line.extend_from_slice(&text);
	}
	notice(k, vp, &line);
	vp.status = sig.exit_status(platform);
	Flow::Call
}

/// A job stopped: it becomes the current job and the old current one the
/// previous (zsh `update_job`: `prevjob = curjob; curjob = job`; bash
/// `set_current_job`).
pub fn stopped_current(vp: &mut Vproc, number: u32) {
	if vp.mode.dialect() == Dialect::Zsh {
		// Even when it already was current: zsh then has it as both.
		vp.jobs.previous = vp.jobs.current;
		vp.jobs.current = Some(number);
	} else {
		vp.jobs.set_current(number);
	}
}

/// The terminal goes back to the shell (zsh `attachtty(mypgrp)`). A job
/// that stopped (`stopped`) keeps the modes it left for `fg`, and the
/// shell's are put back; after a finished foreground job the shell adopts
/// the modes it left (zsh `gettyinfo(&shttyinfo)`: `stty` changes stay),
/// except while the line editor is active (`editing`: zsh's `!zleactive`,
/// the terminal is in the editor's modes then).
/// The shell's own commands are the foreground job again.
pub fn reclaim(k: &mut Kernel, cx: &mut Cx<'_>, stopped: Option<Vpid>, editing: bool) {
	k.jobctl.fg = k.jobctl.root;
	let (Some(h), Some(pgrp)) = (k.jobctl.handle, k.jobctl.pgrp) else {
		return;
	};
	let Some(term) = cx.host.terminal() else {
		return;
	};
	if term.foreground(h).is_ok_and(|fg| fg != pgrp.mine) {
		let _ = term.set_foreground(h, pgrp.mine);
	}
	match stopped {
		Some(job) => {
			if let Ok(modes) = term.attrs(h) {
				k.jobctl.job_modes.retain(|(j, _)| *j != job);
				k.jobctl.job_modes.push((job, modes));
			}
			if let Some(modes) = &k.jobctl.modes {
				let _ = term.set_attrs(h, modes, SetWhen::Drain);
			}
		},
		None if editing => {},
		None => {
			if let Ok(modes) = term.attrs(h) {
				k.jobctl.modes = Some(modes);
			}
		},
	}
}

/// `fg`: job `leader` takes the terminal and the modes it had when it
/// stopped (zsh `bin_fg`: `attachtty(gleader)`, `settyinfo(jn->ty)`); it
/// is the foreground job until it ends or stops. Its processes are
/// continued by the caller.
pub fn give_terminal(k: &mut Kernel, cx: &mut Cx<'_>, leader: Vpid) {
	if k.jobctl.pgrp.is_none() {
		return;
	}
	k.jobctl.fg = Some(leader);
	let Some(h) = k.jobctl.handle else {
		return;
	};
	let modes = k
		.jobctl
		.job_modes
		.iter()
		.position(|(j, _)| *j == leader)
		.map(|i| k.jobctl.job_modes.swap_remove(i).1);
	let pgid = group(k, leader);
	let Some(term) = cx.host.terminal() else {
		return;
	};
	if let Some(modes) = &modes {
		let _ = term.set_attrs(h, modes, SetWhen::Drain);
	}
	if let Some(pgid) = pgid.and_then(|g| i32::try_from(g).ok()) {
		let _ = term.set_foreground(h, pgid);
	}
}

/// The root's foreground command (a lone external or a pipeline) is over:
/// its group is done with, the terminal comes back. One killed by a signal
/// other than `INT` or `PIPE` is reported: bash prints `shown` (how its
/// last process ended; `None` for the signal's description) padded and its
/// command `text` (`notify_of_job_status` for a foreground job:
/// `print_pipeline` with `JLIST_STANDARD`, [`super::killed::short_notice`]),
/// zsh `zsh: terminated  cmd`; `INT` moves to a new line (bash `wait_for`,
/// zsh `printjob`'s `doputnl`). bash writes `(core dumped) ` before the
/// command when the process dumped a core, which obash does not learn: a
/// program's end reaches it as the signal alone (`ExitStatus::Signaled`).
/// A pipeline's last stage running here ends only with the pipeline.
pub fn fg_done(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	killed: Option<Signal>,
	text: &[u8],
	shown: Option<&str>,
) {
	if vp.parent.is_some() || k.jobctl.pgrp.is_none() {
		return;
	}
	if vp.frames.iter().any(|f| f.kind == FrameKind::Stage) {
		return;
	}
	take_group(k, vp.vpid);
	reclaim(k, cx, None, super::zle::active(vp));
	match killed {
		Some(Signal::Int) => notice(k, vp, b"\n"),
		Some(Signal::Pipe) | None => {},
		Some(sig) if vp.mode.dialect() == Dialect::Bash => {
			let platform = k.engine.config().platform;
			let status: std::borrow::Cow<'_, str> =
				shown.map_or_else(|| sig.description(platform).into(), Into::into);
			let line = super::killed::short_notice(&status, text);
			notice(k, vp, &line);
		},
		Some(sig) => {
			let msg = sigmsg(sig, k.engine.config().platform);
			let line = format!("zsh: {msg:<w$}", w = msg.len().max(9) + 2);
			let mut line = line.into_bytes();
			line.extend_from_slice(text);
			line.push(b'\n');
			notice(k, vp, &line);
		},
	}
}

/// Job `vpid` of `vp`'s table finished (`reaped`). The foreground job
/// `fg` resumed gives the terminal back (reported like the shell's own
/// foreground commands when a signal other than `INT`/`PIPE` killed it);
/// a background job is reported at once under `notify`, else before the
/// next prompt ([`notices_before_prompt`]). Its group is forgotten.
pub fn job_done(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, vpid: Vpid) {
	take_group(k, vpid);
	k.jobctl.job_modes.retain(|(j, _)| *j != vpid);
	if let Some(i) = k.jobctl.texts.iter().position(|(j, _)| *j == vpid) {
		let (_, text) = k.jobctl.texts.swap_remove(i);
		if let Some(job) = vp.jobs.by_vpid_mut(vpid) {
			job.text = text;
		}
	}
	if k.jobctl.pgrp.is_none() || vp.parent.is_some() {
		return;
	}
	let platform = k.engine.config().platform;
	let Some(number) = vp.jobs.by_vpid(vpid).map(|j| j.number) else {
		return;
	};
	if k.jobctl.fg == Some(vpid) {
		reclaim(k, cx, None, super::zle::active(vp));
		// bash: a job a signal killed (`Job::signal`, set as it ends), not one
		// that exited with 128 + a signal's number (an exit with 130 prints
		// no newline). zsh mode still reads the status.
		let killed = vp
			.jobs
			.get(number)
			.and_then(|j| match (vp.mode.dialect(), j.state) {
				(Dialect::Zsh, JobState::Done(status)) => death_signal(status, platform),
				(Dialect::Zsh, _) => None,
				_ => j.signal,
			});
		if let Some(job) = vp.jobs.get_mut(number) {
			job.notified = true;
		}
		match killed {
			Some(Signal::Int) => notice(k, vp, b"\n"),
			Some(Signal::Pipe) | None => {},
			Some(_) if vp.mode.dialect() == Dialect::Bash => {
				if let Some(line) = super::killed::fg_job_line(k, cx, vp, number) {
					notice(k, vp, &line);
				}
			},
			Some(_) => {
				let how = notice_how(k, cx, vp, true);
				if let Some(line) = format_job(vp, number, how, platform) {
					notice(k, vp, &line);
				}
			},
		}
		return;
	}
	if !k.jobctl.replaced && state::option(&mut k.root, cx.store, vp, OptId::Notify).unwrap_or(false)
	{
		if vp.mode.dialect() == Dialect::Zsh {
			notices_held(k, cx, vp, false);
		} else {
			report_async(k, cx, vp, number, platform);
		}
	}
}

/// zsh takes `SIGCHLD` only while it waits: for a foreground child
/// ([`Vproc::waiting_foreground`]), in `wait`, in the line editor. A job
/// that ends while the shell runs its own code is reported (`notify`) when
/// it next waits, once it is not replaced by its last command
/// ([`replaced`]); not at all if it never waits again. Reports every job
/// that ended and waits so, when the shell waits now (`waits`: it starts
/// to).
pub fn notices_held(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, waits: bool) {
	if k.jobctl.replaced
		|| k.jobctl.pgrp.is_none()
		|| vp.parent.is_some()
		|| vp.mode.dialect() != Dialect::Zsh
		|| !(waits || vp.waiting_foreground() || vp.in_wait_builtin() || super::zle::active(vp))
		|| !state::option(&mut k.root, cx.store, vp, OptId::Notify).unwrap_or(false)
	{
		return;
	}
	let platform = k.engine.config().platform;
	let ended: Vec<u32> = vp
		.jobs
		.iter()
		.filter(|j| !j.notified && j.own() && matches!(j.state, JobState::Done(_)))
		.map(|j| j.number)
		.collect();
	for number in ended {
		report_async(k, cx, vp, number, platform);
	}
}

/// [`report`] at any time under `notify` (zsh `update_job` from the
/// `SIGCHLD` handler; bash `set -b`): while the line editor waits for a key
/// the notice goes above the line it redraws.
fn report_async(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, number: u32, platform: Platform) {
	let how = notice_how(k, cx, vp, false);
	if let Some(line) = notice_line(k, cx, vp, number, how, platform)
		&& super::zle::display::print_above(k, cx, vp, &line)
	{
		let jobbing = jobbing(k, cx);
		settle_report(vp, number, jobbing);
		return;
	}
	report(k, cx, vp, number, platform, how);
}

/// zsh `LONG_LIST_JOBS`: job notices show the pid (`printjob`'s `lng`).
fn long_list(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> bool {
	vp.mode.dialect() == Dialect::Zsh
		&& state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Longlistjobs).unwrap_or(false)
}

/// How a job notice prints (zsh `printjob` from `update_job` or
/// `bin_fg`): the pid under `LONG_LIST_JOBS`, fitted to `zterm_columns`,
/// as `zsh: …` with `thisfmt`.
fn notice_how(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc, thisfmt: bool) -> JobLine {
	JobLine {
		thisfmt,
		pid: long_list(k, cx, vp),
		lineleng: zterm_columns(k, cx, vp),
		..JobLine::default()
	}
}

/// zsh `zterm_columns`, the columns a job's lines fit in (`printjob`'s
/// `lineleng`): a positive `$COLUMNS`; else 80 with a terminal (zsh
/// `adjustcolumns` with no size and no `tccolumns`), 0 without one
/// (`adjustwinsize` returns at `SHTTY == -1`).
pub fn zterm_columns(k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> usize {
	let columns = state::lookup_declared(&k.root, cx.store, vp, b"COLUMNS")
		.ok()
		.flatten()
		.and_then(state::Var::as_scalar)
		.map(super::zsh::params::parse_int);
	match columns
		.and_then(|c| usize::try_from(c).ok())
		.filter(|&c| c > 0)
	{
		Some(c) => c,
		None if k.jobctl.shtty.is_some() => 80,
		None => 0,
	}
}

/// Job `number`'s notice in `vp`'s dialect, for a job that stopped, or
/// ended while not in the foreground. zsh: `printjob` ([`format_job`] with
/// `how`). bash: `notify_of_job_status` with job control, the line `jobs`
/// prints for the job (bash `pretty_print_job` with `JLIST_STANDARD`,
/// [`super::builtins::jobs::job_line`]: how the job ended, from its signal
/// and its processes, never from its status alone, so an exit with 137 is
/// `Exit 137` and only a signal seen to end it is named), after a newline
/// for a stop, then `(wd now: DIR)` when the shell's directory is not the
/// one the job started in. `None` when there is no such job.
pub fn notice_line(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	number: u32,
	how: JobLine,
	platform: Platform,
) -> Option<Vec<u8>> {
	if vp.mode.dialect() == Dialect::Zsh {
		return format_job(vp, number, how, platform);
	}
	let posix = state::option(&mut k.root, cx.store, vp, OptId::Posix).unwrap_or(false);
	let home = state::lookup(&k.root, cx.store, vp, b"HOME")
		.ok()
		.flatten()
		.and_then(|v| v.as_scalar().map(BString::from));
	let home = home.as_ref().map(|h| h.as_slice());
	let show = super::builtins::jobs::Show { posix, home, platform };
	let job = vp.jobs.get(number)?;
	let mut line = Vec::new();
	if matches!(job.state, JobState::Stopped(_)) {
		line.push(b'\n');
	}
	line.extend_from_slice(&super::builtins::jobs::job_line(vp, number, false, &show)?);
	if job.wd != vp.cwd {
		line.extend_from_slice(b"(wd now: ");
		line.extend_from_slice(&super::builtins::dirstack::polite(home, &vp.cwd, false));
		line.extend_from_slice(b")\n");
	}
	Some(line)
}

/// Print job `number`'s changed state (zsh `printjob` from `scanjobs` or
/// `update_job`; bash `notify_of_job_status`: [`notice_line`]) and forget
/// it when it is done (`deletejob`).
fn report(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	number: u32,
	platform: Platform,
	how: JobLine,
) {
	if let Some(line) = notice_line(k, cx, vp, number, how, platform) {
		notice(k, vp, &line);
	}
	let jobbing = jobbing(k, cx);
	settle_report(vp, number, jobbing);
}

/// Job `number` was reported: forget it when done, else mark it reported.
fn settle_report(vp: &mut Vproc, number: u32, jobbing: bool) {
	let done = vp
		.jobs
		.get(number)
		.is_some_and(|j| matches!(j.state, JobState::Done(_)));
	if done {
		forget(vp, number, jobbing);
	} else if let Some(job) = vp.jobs.get_mut(number) {
		job.notified = true;
	}
}

/// zsh `deletejob` after a report, with `printjob`'s fix-up of the current
/// and previous jobs ([`super::zsh::jobslots::gone`]); bash
/// `cleanup_dead_jobs`, which deletes none while no job may be deleted
/// (the job stays, reported: [`Vproc::jobs_kept`]).
fn forget(vp: &mut Vproc, number: u32, jobbing: bool) {
	if vp.mode.dialect() != Dialect::Zsh {
		if vp.jobs_kept() {
			if let Some(job) = vp.jobs.get_mut(number) {
				job.notified = true;
			}
		} else {
			vp.jobs.remove(number);
		}
		return;
	}
	let Some(i) = vp.jobs.list.iter().position(|j| j.number == number) else {
		return;
	};
	super::zsh::jobslots::pin(vp, jobbing);
	vp.jobs.list.remove(i);
	super::zsh::jobslots::gone(vp, number, super::zsh::jobslots::At::Idle, jobbing);
}

/// Before each prompt (zsh `preprompt` → `scanjobs` when `notify` is off;
/// with it, only what was not printed yet): report every job whose state
/// changed since it was last reported, and forget the finished ones.
/// Called by the interactive reader.
pub fn notices_before_prompt(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) {
	if !jobbing(k, cx) {
		return;
	}
	let platform = k.engine.config().platform;
	// zsh reports what `update_job` marked changed: stops and ends.
	let changed: Vec<u32> = vp
		.jobs
		.iter()
		.filter(|j| !j.notified && j.own() && j.state != JobState::Running)
		.map(|j| j.number)
		.collect();
	let how = notice_how(k, cx, vp, false);
	if vp.mode.dialect() == Dialect::Zsh {
		for number in changed {
			report(k, cx, vp, number, platform, how);
		}
		return;
	}
	// bash reports every changed job (`notify_of_job_status`), then deletes
	// the finished ones (`cleanup_dead_jobs`): each notice carries the marks
	// the jobs had before any of them went.
	for &number in &changed {
		if let Some(line) = notice_line(k, cx, vp, number, how, platform) {
			notice(k, vp, &line);
		}
	}
	for number in changed {
		settle_report(vp, number, true);
	}
}

/// A background job whose `[n] pid…` line waits for its pids to settle:
/// the interactive shell reads its next line only after printing it (zsh
/// prints it right after the fork). What the shell waits on: the key of
/// the first pid still to settle, so that its decision counts the shell
/// as a reader of `$!` ([`Shell::decide_waited_bangs`]): a stage's own,
/// or the job's for the stage that took over the job's decision.
pub fn announce_wait(k: &Kernel) -> Option<Vpid> {
	let (vproc, _) = k
		.jobctl
		.announce
		.iter()
		.find_map(|a| a.pids.iter().find(|(_, pid)| pid.is_none()))?;
	Some(
		k.bangs
			.iter()
			.find(|b| b.vproc == *vproc)
			.map_or(*vproc, |b| b.job),
	)
}

/// The process vproc `vproc` decides is known by its pid now (its OS pid
/// `os`, else its virtual pid): once every process of its job is, the
/// job's `[n] pid…` line goes to the shell's terminal (zsh `spawnjob`
/// prints it right after the fork, to `shout`).
pub fn bang_settled(k: &mut Kernel, vproc: Vpid, os: Option<u32>) {
	let found = k.jobctl.announce.iter_mut().enumerate().find_map(|(i, a)| {
		let entry = a
			.pids
			.iter_mut()
			.find(|(v, pid)| *v == vproc && pid.is_none())?;
		entry.1 = Some(os.unwrap_or(vproc.0));
		Some(i)
	});
	if let Some(i) = found {
		print_settled(k, i);
	}
}

/// Print announcement `i`'s line once all its pids settled.
fn print_settled(k: &mut Kernel, i: usize) {
	let Some(pids) = k.jobctl.announce[i]
		.pids
		.iter()
		.map(|&(_, pid)| pid)
		.collect::<Option<Vec<u32>>>()
	else {
		return;
	};
	let number = k.jobctl.announce.swap_remove(i).number;
	if k.jobctl.shtty.is_some() {
		let mut line = format!("[{number}]");
		for pid in pids {
			let _ = write!(line, " {pid}");
		}
		line.push('\n');
		k.jobctl
			.shout
			.lock()
			.items
			.push_back(ShoutItem::Text(line.into_bytes()));
		drain_shout(k);
	}
}

/// The lowest fd ≥ `from` a `{var}` redirection or a module opens: in a zsh
/// with its terminal open, fd 10 is the terminal's (zsh `movefd` puts
/// `SHTTY` there), so the first one handed out is 11.
pub fn lowest_free_fd(k: &Kernel, vp: &Vproc, from: i32) -> i32 {
	let fd = vp.fds.lowest_free(from);
	if fd == 10 && k.jobctl.shtty.is_some() && vp.mode.dialect() == Dialect::Zsh {
		vp.fds.lowest_free(11)
	} else {
		fd
	}
}

/// The number of jobs in `vp`'s table (prompt `%j`, `\j`).
pub fn job_count(vp: &Vproc) -> usize {
	vp.jobs.iter().filter(|j| j.own()).count()
}

/// zsh `zexit`'s check before an interactive shell leaves (`exit`,
/// `logout`, end of input): with jobs left (stopped ones; running ones too
/// under `checkrunningjobs`) and `checkjobs` set, warn `you have suspended
/// jobs.` and stay; the next command clears the warning, so an `exit`
/// right after it leaves. bash: `There are stopped jobs.` (running ones
/// under `shopt -s checkjobs`). `Some`: the shell must not exit now. bash's
/// message is written here; zsh's is returned for the caller to report as
/// the error it is (`checkjobs` calls `zerr`,
/// [`super::builtins::zsh_args::zerr`]).
pub fn check_before_exit(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) -> Option<&'static str> {
	if vp.parent.is_some() || !k.jobctl.interactive || k.jobctl.stopmsg > 0 || !jobbing(k, cx) {
		return None;
	}
	notices_before_prompt(k, cx, vp);
	let zsh = vp.mode.dialect() == Dialect::Zsh;
	let (check, running) = if zsh {
		(
			state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Checkjobs).unwrap_or(false),
			state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Checkrunningjobs).unwrap_or(false),
		)
	} else {
		(true, state::option(&mut k.root, cx.store, vp, OptId::Checkjobs).unwrap_or(false))
	};
	if !check {
		return None;
	}
	let found = vp.jobs.iter().find(|j| {
		j.own()
			&& match j.state {
				JobState::Stopped(_) => true,
				JobState::Running => running,
				JobState::Done(_) => false,
			}
	});
	let stopped = found.map(|j| matches!(j.state, JobState::Stopped(_)))?;
	let msg = match (zsh, stopped) {
		(true, true) => "you have suspended jobs.",
		(true, false) => "you have running jobs.",
		(false, true) => "There are stopped jobs.",
		(false, false) => "There are running jobs.",
	};
	if !zsh {
		vp.out
			.push_back(PendingWrite::new(2, BString::from(format!("{msg}\n"))));
	}
	k.jobctl.stopmsg = 2;
	Some(msg)
}

/// zsh `bin_suspend` in a shell doing job control: stop ignoring the
/// terminal stop signals, give the terminal back to the group the shell
/// came from (`release_pgrp`), stop with `SIGTSTP` to that group, and when
/// continued take the terminal over again (`acquire_pgrp`), the stop
/// signals asked for again through the one rule ([`rule::reinstall_these`]).
/// `false` without job control (the caller stops the shell as a plain
/// process).
pub fn suspend_shell(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> bool {
	let Some(pgrp) = k.jobctl.pgrp else {
		return false;
	};
	// zsh `signal_default` of each, trapped or not, so that the stop below
	// stops the shell: the rule's disposition does not apply here.
	for sig in STOPS {
		let _ = cx.host.set_signal_trap(sig, None);
	}
	if pgrp.orig != pgrp.mine
		&& pgrp.orig > 0
		&& let Some(h) = k.jobctl.handle
		&& let Some(term) = cx.host.terminal()
	{
		let _ = term.set_foreground(h, pgrp.orig);
		let _ = term.set_process_group(0, pgrp.orig);
	}
	let _ = cx.host.signal_process(-pgrp.orig, Some(Signal::Tstp));
	k.jobctl.pgrp = None;
	if acquire(k, cx)
		&& let Err(err) = rule::reinstall_these(k, cx, vp, STOPS.into_iter())
	{
		k.fail(err);
	}
	true
}

/// `jobs` listed the jobs: an `exit` right after leaves without the
/// warning (zsh `bin_fg`: `stopmsg = 2`).
pub const fn jobs_listed(k: &mut Kernel) {
	k.jobctl.stopmsg = 2;
}

/// The interactive root read a command: an earlier `exit` warning wears
/// off (zsh `loop`: `if (stopmsg) stopmsg--`).
pub const fn command_read(k: &mut Kernel) {
	k.jobctl.stopmsg = k.jobctl.stopmsg.saturating_sub(1);
}

/// zsh `SHTTY`: the shell's terminal, as an engine fd object (the line
/// editor reads keys from and draws on it).
pub fn shtty_file(k: &Kernel) -> Option<FdRef> {
	k.jobctl.shtty.clone()
}

/// The shell's terminal modes (zsh `shttyinfo`): what the line editor
/// starts from and puts back, and what a stopped job's leave is replaced
/// with.
pub const fn shell_modes(k: &Kernel) -> Option<&Termios> {
	k.jobctl.modes.as_ref()
}

/// Replace the shell's terminal modes (zsh `gettyinfo(&shttyinfo)` by the
/// line editor).
pub fn set_shell_modes(k: &mut Kernel, modes: Termios) {
	k.jobctl.modes = Some(modes);
}

/// The terminal `read -k`/`-q` reads keys from (zsh `bin_read`): a `zpty`
/// command's own terminal in its session, else `SHTTY`, opened now when
/// the shell has none yet (zsh opens `/dev/tty`). `None`: no terminal.
pub fn key_terminal(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> Option<FdRef> {
	if let Some(ctty) = session_terminal(vp) {
		return Some(ctty);
	}
	open_shtty(k, cx);
	shtty_file(k)
}

/// [`key_terminal`] when already open (what a [`super::proc::Probe::Input`]
/// of [`super::proc::Probe::TERMINAL_FD`] reads).
pub fn open_key_terminal(k: &Kernel, vp: &Vproc) -> Option<FdRef> {
	session_terminal(vp).or_else(|| shtty_file(k))
}

/// A `zpty` command's terminal ([`super::proc::VprocZsh::ctty`]).
pub fn session_terminal(vp: &Vproc) -> Option<FdRef> {
	vp.zsh.as_deref().and_then(|z| z.ctty.0.clone())
}

/// zsh `setcbreak` on `tty` for `read -k`/`-q`: no line editing, a read
/// returns each key (echo stays). The terminal's modes before it are kept
/// for [`end_cbreak`].
pub fn set_cbreak(k: &mut Kernel, cx: &mut Cx<'_>, tty: &FdRef) {
	let (Some(h), Some(term)) = (tty.os_handle(), cx.host.terminal()) else {
		return;
	};
	let Ok(cur) = term.attrs(h) else {
		return;
	};
	let mut ti = cur.clone();
	ti.set(TermFlag::Icanon, false);
	ti.min = 1;
	ti.time = 0;
	k.jobctl.cbreak = Some((tty.clone(), cur));
	let _ = term.set_attrs(h, &ti, SetWhen::Drain);
}

/// After [`set_cbreak`]: its terminal back to the modes it had (zsh
/// `settyinfo`), the shell's own or a `zpty` command's. Also when the
/// read is abandoned ([`interrupt`]): the terminal does not stay in
/// cbreak mode.
pub fn end_cbreak(k: &mut Kernel, cx: &mut Cx<'_>) {
	if let Some((tty, modes)) = k.jobctl.cbreak.take()
		&& let (Some(h), Some(term)) = (tty.os_handle(), cx.host.terminal())
	{
		let _ = term.set_attrs(h, &modes, SetWhen::Drain);
	}
}

impl Shell {
	/// Apply what job control saw during the turn: children of a suspended
	/// job join it, stops and continues of jobs reach the job tables (a
	/// stop of the shell's own foreground job suspends it, [`suspend`]; of
	/// the job `fg` resumed, gives the terminal back and ends the `fg`),
	/// and settled background jobs get their `[n] pid` line.
	pub(super) fn job_events(&mut self, cx: &mut Cx<'_>) {
		let jc = &self.k.jobctl;
		if jc.events.is_empty() && jc.reparent.is_empty() {
			return;
		}
		for (child, job) in std::mem::take(&mut self.k.jobctl.reparent) {
			for i in 0..self.procs.len() {
				if self.procs[i].vpid == child {
					self.procs[i].parent = Some(job);
				}
				if self.below(self.procs[i].vpid, child) {
					set_leader(&mut self.k, self.procs[i].vpid, Some(job));
				}
			}
		}
		let platform = self.k.engine.config().platform;
		for (vpid, ev) in std::mem::take(&mut self.k.jobctl.events) {
			let Some(leader) = leader_of(&self.k, vpid) else {
				continue;
			};
			// A stop already undone (the job was continued before this turn
			// saw it) is not reported.
			if matches!(ev, ProcEvent::Stopped(_)) && !self.ext_stopped(vpid) {
				continue;
			}
			match ev {
				ProcEvent::Stopped(sig) if Some(leader) == self.k.jobctl.root => {
					self.k.jobctl.fg_stop = Some(sig);
					if let Some(root) = self.procs.iter_mut().find(|p| p.parent.is_none()) {
						root.blocked = None;
					}
					self.k.ctl.notify();
				},
				ProcEvent::Stopped(sig) => {
					// A process of a pipeline job (bash's `waitchld` records it):
					// the job stops once none of its processes runs
					// ([`super::proc::Job::process_changed`]). A stop the terminal
					// sends (`TSTP`, `TTIN`, `TTOU`) reaches the job's process
					// group: each of its processes, those obash runs itself too.
					if let Some(process) = self.job_process_of(leader, vpid) {
						let was = self.job_stopped(leader);
						let terminal = matches!(sig, Signal::Tstp | Signal::Ttin | Signal::Ttou);
						let reached = if terminal {
							self.job_vpids(leader)
						} else {
							vec![process]
						};
						for p in reached {
							self.job_changed(cx, p, Some(sig));
						}
						if was || !self.job_stopped(leader) {
							continue;
						}
					} else {
						// Every process of a stopped job reports; the job stops once.
						if self.job_stopped(leader) {
							continue;
						}
						self.job_changed(cx, leader, Some(sig));
					}
					let fg = self.k.jobctl.fg == Some(leader);
					if let Some(p) = self.procs.iter_mut().find(|p| p.vpid == leader) {
						p.stopped = true;
					}
					let Some(owner) = self
						.procs
						.iter()
						.position(|p| p.jobs.by_vpid(leader).is_some_and(|j| j.own()))
					else {
						continue;
					};
					let number = self.procs[owner].jobs.by_vpid(leader).map(|j| j.number);
					let Some(number) = number else {
						continue;
					};
					if fg {
						reclaim(&mut self.k, cx, Some(leader), false);
						let mut line = Vec::new();
						let zsh = self.procs[owner].mode.dialect() == Dialect::Zsh;
						if sig == Signal::Tstp && zsh {
							line.push(b'\n');
						}
						let how = notice_how(&mut self.k, cx, &self.procs[owner], true);
						let ovp = &self.procs[owner];
						if let Some(text) = notice_line(&mut self.k, cx, ovp, number, how, platform) {
							line.extend_from_slice(&text);
						}
						notice(&self.k, &mut self.procs[owner], &line);
						if let Some(job) = self.procs[owner].jobs.get_mut(number) {
							job.notified = true;
						}
					} else if state::option(
						&mut self.k.root,
						cx.store,
						&self.procs[owner],
						OptId::Notify,
					)
					.unwrap_or(false)
					{
						report_async(&mut self.k, cx, &mut self.procs[owner], number, platform);
					}
					// The `fg` waiting for it returns; a `wait` for it ends (a stop
					// ends a wait with job control).
					self.procs[owner].blocked = None;
					self.k.ctl.notify();
				},
				ProcEvent::Continued => {
					let process = self.job_process_of(leader, vpid).unwrap_or(leader);
					self.job_changed(cx, process, None);
				},
				ProcEvent::Exited(_) => {},
			}
		}
	}

	/// Whether the owner of job `leader` lists it stopped.
	fn job_stopped(&self, leader: Vpid) -> bool {
		self.procs.iter().any(|p| {
			p.jobs
				.by_vpid(leader)
				.is_some_and(|j| j.own() && matches!(j.state, JobState::Stopped(_)))
		})
	}

	/// The processes of pipeline job `leader` ([`super::proc::Job::procs`]):
	/// `None` for a job of one process, which stops as a whole.
	fn job_procs(&self, leader: Vpid) -> Option<&super::proc::JobProcs> {
		self
			.procs
			.iter()
			.find_map(|p| p.jobs.by_vpid(leader).filter(|j| j.own()))
			.and_then(|j| j.procs.as_deref())
	}

	/// The vpids of the processes of pipeline job `leader`
	/// ([`Self::job_procs`]).
	fn job_vpids(&self, leader: Vpid) -> Vec<Vpid> {
		self
			.job_procs(leader)
			.map_or_else(Vec::new, |procs| procs.list.iter().map(|q| q.vpid).collect())
	}

	/// The process of pipeline job `leader` ([`Self::job_procs`]) that the
	/// program vproc `vpid` waits for is part of: the stage `vpid` is, or the
	/// one it runs below.
	fn job_process_of(&self, leader: Vpid, vpid: Vpid) -> Option<Vpid> {
		let procs = self.job_procs(leader)?;
		let mut at = Some(vpid);
		while let Some(v) = at {
			if procs.list.iter().any(|q| q.vpid == v) {
				return Some(v);
			}
			at = self
				.procs
				.iter()
				.find(|p| p.vpid == v)
				.and_then(|p| p.parent);
		}
		None
	}

	/// Whether the program vproc `vpid` waits for is stopped now (`true`
	/// when it cannot be told).
	#[cfg(unix)]
	fn ext_stopped(&self, vpid: Vpid) -> bool {
		let Some(p) = self.procs.iter().find(|p| p.vpid == vpid) else {
			return true;
		};
		let pid = p
			.frames
			.iter()
			.rev()
			.find_map(|f| match f.scratch.as_deref().map(|sc| &sc.live) {
				Some(super::proc::Live::Ext(ext)) => Some(ext.pid()),
				_ => None,
			});
		let Some(pid) = pid.and_then(|pid| i32::try_from(pid).ok()) else {
			return true;
		};
		crate::sys::proc::info(pid)
			.is_none_or(|info| info.state == crate::sys::proc::ProcState::Stopped)
	}

	/// Windows has no process-table state to recheck: a reported stop stands.
	#[cfg(not(unix))]
	#[expect(clippy::unused_self, reason = "the Unix variant reads the vprocs")]
	const fn ext_stopped(&self, _vpid: Vpid) -> bool {
		true
	}

	/// Whether vproc `v` is `ancestor` or below it.
	fn below(&self, mut v: Vpid, ancestor: Vpid) -> bool {
		loop {
			if v == ancestor {
				return true;
			}
			let Some(parent) = self
				.procs
				.iter()
				.find(|p| p.vpid == v)
				.and_then(|p| p.parent)
			else {
				return false;
			};
			v = parent;
		}
	}

	/// The interactive shell is leaving (zsh `zexit`): its terminal notices
	/// go out first, then their deferred continues reach their jobs.
	/// Under `hup`, running jobs get `SIGHUP`, and the terminal goes back
	/// to the process group the shell came from. These final writes wait
	/// on the caller's thread: no scheduler runs after this call.
	pub fn leave_job_control(&mut self, cx: &mut Cx<'_>) {
		let waker = Waker::from(std::sync::Arc::new(Unpark(std::thread::current())));
		loop {
			let pending = drain(
				&mut self.k.jobctl.shout.lock(),
				self.k.jobctl.shtty.as_ref(),
				&self.k.ctl,
				&waker,
			);
			if !pending {
				break;
			}
			std::thread::park();
		}
		let (signals, first) = self.k.ctl.take_signals();
		for (n, (target, sig)) in (first..).zip(signals) {
			self.deliver(cx, target, sig, n);
		}
		let Some(pgrp) = self.k.jobctl.pgrp else {
			return;
		};
		let Some(i) = self.procs.iter().position(|p| p.parent.is_none()) else {
			return;
		};
		let zsh = self.procs[i].mode.dialect() == Dialect::Zsh;
		let hup = zsh
			&& !self.k.jobctl.replaced
			&& state::zsh_option(&mut self.k.root, cx.store, &self.procs[i], ZshOpt::Hup)
				.unwrap_or(false)
			&& jobbing(&mut self.k, cx);
		if hup {
			// zsh `killrunjobs`: each running job's group gets `SIGHUP`. A job
			// of in-engine processes alone (no group) ends with the shell, as
			// zsh's forked job ends of the signal: it counts too.
			let targets: Vec<Option<u32>> = self.procs[i]
				.jobs
				.iter()
				.filter(|j| j.own() && !j.nohup && j.state == JobState::Running)
				.map(|j| group(&self.k, j.vpid))
				.collect();
			let mut killed = 0;
			for pgid in targets {
				let Some(pgid) = pgid else {
					killed += 1;
					continue;
				};
				if let Ok(pgid) = i32::try_from(pgid)
					&& pgid != pgrp.mine
					&& cx.host.signal_process(-pgid, Some(Signal::Hup)).is_ok()
				{
					killed += 1;
				}
			}
			if killed > 0 {
				// zsh `zwarn`: `zsh: ` for commands read from standard input,
				// else the script's name and the line it left at.
				let shinstdin =
					state::zsh_option(&mut self.k.root, cx.store, &self.procs[i], ZshOpt::Shinstdin)
						.unwrap_or(false);
				let mut line = b"zsh".to_vec();
				if !shinstdin {
					let (script, lineno) = &self.k.jobctl.site;
					if let Some(script) = script {
						line.clone_from(script);
					}
					if *lineno > 0 {
						line.extend_from_slice(format!(":{lineno}").as_bytes());
					}
				}
				line.extend_from_slice(format!(": warning: {killed} jobs SIGHUPed\n").as_bytes());
				// The shell is leaving: written and settled on this thread.
				write_waiting(&self.procs[i].fds.handle(2), &line);
			}
		}
		if pgrp.orig != pgrp.mine
			&& pgrp.orig > 0
			&& let Some(h) = self.k.jobctl.handle
			&& let Some(term) = cx.host.terminal()
		{
			let _ = term.set_foreground(h, pgrp.orig);
			let _ = term.set_process_group(0, pgrp.orig);
		}
		self.k.jobctl.pgrp = None;
	}
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
	use std::{
		io::Read as _,
		os::fd::AsFd as _,
		time::{Duration, Instant},
	};

	use bstr::BString;

	use super::{super::zle::exec as zexec, *};
	use crate::bash::{Engine, EngineConfig, File as _, FileKind, MemStore, fd::FdTable};

	/// A kernel whose shell terminal (zsh `SHTTY`) is the terminal side of a
	/// new pty, the shell's root vproc, and the pty's other side, to read
	/// what the shell wrote. A terminal's writes go to its writer thread.
	fn shell_on_a_pty() -> (Kernel, Vproc, std::fs::File) {
		let mut store = MemStore::new();
		let root = state::Root::load(&mut store).unwrap();
		let engine = Engine::new(EngineConfig::default());
		let mut k = Kernel::new(&engine, root, BString::from("zsh"), std::process::id());
		let (master, slave, _) = crate::sys::tty::open_pty(None).unwrap();
		let tty = crate::sys::StdFile::new(std::fs::File::from(slave));
		assert_eq!(tty.kind(), FileKind::Tty);
		k.jobctl.shtty = Some(FdRef::open(Box::new(tty), FdOrigin::Host));
		let vp = Vproc::new(Vpid(1), None, FdTable::default(), BString::from("/"), None, false);
		k.jobctl.root = Some(vp.vpid);
		let master = std::fs::File::from(master);
		crate::sys::set_nonblocking(master.as_fd()).expect("making the pty master nonblocking");
		(k, vp, master)
	}

	/// What the terminal shows: the pty's other side, read until `want`
	/// bytes are there or 10 s pass.
	fn read_terminal(master: &mut std::fs::File, want: usize) -> String {
		let deadline = Instant::now() + Duration::from_secs(10);
		let mut got = Vec::new();
		let mut buf = [0u8; 512];
		while got.len() < want && Instant::now() < deadline {
			match master.read(&mut buf) {
				Ok(n) if n > 0 => got.extend_from_slice(&buf[..n]),
				Ok(_) => break,
				Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
					std::thread::sleep(Duration::from_millis(5));
				},
				Err(e) => panic!("reading the pty: {e}"),
			}
		}
		String::from_utf8_lossy(&got).into_owned()
	}

	/// The shell's next output waits for its notices: polled until it does
	/// not, for at most 10 s.
	fn flush(k: &Kernel, vp: &mut Vproc) {
		let deadline = Instant::now() + Duration::from_secs(10);
		while exec::flush_out(k, vp).is_some() {
			assert!(Instant::now() < deadline, "DEADLINE: the notices were not out within 10 s");
			std::thread::sleep(Duration::from_millis(5));
		}
	}

	/// Two job notices in a row (`bg %1 %2`, two jobs reported before one
	/// prompt), the second while the terminal's writer thread still holds
	/// the first, so the thread is busy: both reach the terminal, in order.
	/// A plain write of the second was refused by the busy thread, and the
	/// notice was lost.
	#[test]
	fn a_notice_while_the_writer_thread_holds_the_one_before_is_not_lost() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_notice_while_the_writer_thread_holds_the_one_before_is_not_lost"
			),
			|| {
				let (k, mut vp, mut master) = shell_on_a_pty();
				let held = crate::sys::hold_writers();
				notice(&k, &mut vp, b"[1]  - continued  sleep 1\n");
				notice(&k, &mut vp, b"[2]  + continued  sleep 2\n");
				drop(held);
				flush(&k, &mut vp);
				let want = "[1]  - continued  sleep 1\r\n[2]  + continued  sleep 2\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}

	/// zsh's `bg` and `fg` print the job, then continue it: while the
	/// terminal's writer thread still holds the job line, the continue is
	/// not sent; it is once the line is out.
	#[test]
	fn a_job_is_continued_only_once_its_notice_is_out() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::a_job_is_continued_only_once_its_notice_is_out"),
			|| {
				let (k, mut vp, mut master) = shell_on_a_pty();
				let held = crate::sys::hold_writers();
				notice(&k, &mut vp, b"[1]  + continued  sleep 1\n");
				continue_job(&k, JobId(1));
				assert_eq!(k.ctl.word(), 0, "the job was continued while its line was not out");
				drop(held);
				flush(&k, &mut vp);
				assert_ne!(k.ctl.word(), 0, "the job was not continued once its line was out");
				let want = "[1]  + continued  sleep 1\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}

	/// A bash shell on a [`FakeHost`](crate::testkit::FakeHost) that records
	/// every event, with a stopped job `%1` (`sleep 100`, [`JOB`]) in its
	/// root's table.
	fn bash_shell() -> (crate::bash::Shell, crate::testkit::FakeHost, MemStore) {
		let mut host = crate::testkit::FakeHost::new();
		let mut store = MemStore::new();
		let engine = Engine::new(EngineConfig::default());
		let init = crate::testkit::fault::skeleton_init(&[]);
		let mut shell =
			crate::bash::Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, init)
				.unwrap();
		shell.set_event_mask(crate::bash::EventMask::ALL);
		let vp = &mut shell.procs[0];
		let cwd = vp.cwd.clone();
		let number = vp
			.jobs
			.add(JOB, Vpid(99), BString::from("sleep 100"), true, cwd);
		vp.jobs.get_mut(number).unwrap().state = JobState::Stopped(Signal::Tstp);
		vp.jobs.set_current(number);
		(shell, host, store)
	}

	/// The stopped job of [`bash_shell`].
	const JOB: JobId = JobId(7);

	/// [`bash_shell`] whose terminal (zsh `SHTTY`) is the terminal side of a
	/// new pty, with the root vproc as job control's root; and the pty's
	/// other side.
	fn shell_with_a_terminal()
	-> (crate::bash::Shell, crate::testkit::FakeHost, MemStore, std::fs::File) {
		let (mut shell, host, store) = bash_shell();
		let (master, slave, _) = crate::sys::tty::open_pty(None).unwrap();
		let tty = crate::sys::StdFile::new(std::fs::File::from(slave));
		shell.k.jobctl.shtty = Some(FdRef::open(Box::new(tty), FdOrigin::Host));
		shell.k.jobctl.root = Some(shell.procs[0].vpid);
		let master = std::fs::File::from(master);
		crate::sys::set_nonblocking(master.as_fd()).expect("making the pty master nonblocking");
		(shell, host, store, master)
	}

	/// Whether the shell continued job `id`: the `Signal` event its
	/// delivery writes (`deliver`) before it looks the job up. The fixture's
	/// job has no vproc (`Vpid(99)`), so this shows that the shell sent the
	/// job its `SIGCONT`, not that the job ran again.
	fn continued(host: &crate::testkit::FakeHost, id: JobId) -> bool {
		let want = serde_json::to_value(crate::bash::EventData::Signal {
			sig:    Signal::Cont,
			target: SigTarget::Job(id),
		})
		.unwrap();
		host.events.iter().any(|ev| ev["data"] == want)
	}

	/// Step `shell` until a run ends, for at most 10 s: its status.
	fn step_until_done(
		shell: &mut crate::bash::Shell,
		host: &mut crate::testkit::FakeHost,
		store: &mut MemStore,
	) -> i32 {
		let deadline = Instant::now() + Duration::from_secs(10);
		loop {
			let step = shell.step(&mut Cx { host, store }, crate::bash::Budget::default());
			if let crate::bash::Step::Done { status, .. } = step {
				return status;
			}
			assert!(Instant::now() < deadline, "DEADLINE: the run did not end within 10 s");
			std::thread::sleep(Duration::from_millis(5));
		}
	}

	/// Step `shell` until it blocks (nothing can run until what it waits
	/// for wakes it) or a run ends: whether a run ended. At most 1,000
	/// steps. The window ends on the shell's own state, not on time: a test
	/// that holds the writer threads holds them for as long as the shell can
	/// go on without them, however its process is scheduled.
	fn step_until_blocked_or_done(
		shell: &mut crate::bash::Shell,
		host: &mut crate::testkit::FakeHost,
		store: &mut MemStore,
	) -> bool {
		for _ in 0..1_000 {
			match shell.step(&mut Cx { host, store }, crate::bash::Budget::default()) {
				crate::bash::Step::Blocked => return false,
				crate::bash::Step::Done { .. } => return true,
				_ => {},
			}
		}
		panic!("the shell neither blocked nor ended its run within 1,000 steps");
	}

	/// Two notices, the second queued while the terminal's writer thread
	/// holds the first; then the shell only steps, idle (no output, no
	/// flush): its scheduler writes the second as the terminal takes it, as
	/// zsh's notices go out while it waits.
	#[test]
	fn the_scheduler_writes_a_notice_left_queued_while_the_shell_idles() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::the_scheduler_writes_a_notice_left_queued_while_the_shell_idles"
			),
			|| {
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let held = crate::sys::hold_writers();
				notice(&shell.k, &mut shell.procs[0], b"[1]  - continued  sleep 1\n");
				notice(&shell.k, &mut shell.procs[0], b"[2]  + continued  sleep 2\n");
				drop(held);
				let want = "[1]  - continued  sleep 1\r\n[2]  + continued  sleep 2\r\n";
				let deadline = Instant::now() + Duration::from_secs(10);
				let mut got = Vec::new();
				let mut buf = [0u8; 512];
				while got.len() < want.len() && Instant::now() < deadline {
					let cx = &mut Cx { host: &mut host, store: &mut store };
					let _ = shell.step(cx, crate::bash::Budget::default());
					match master.read(&mut buf) {
						Ok(n) => got.extend_from_slice(&buf[..n]),
						Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {},
						Err(e) => panic!("reading the pty: {e}"),
					}
					std::thread::sleep(Duration::from_millis(5));
				}
				assert_eq!(String::from_utf8_lossy(&got), want);
			},
		);
	}

	/// The leaving shell writes the notices still queued for its terminal
	/// before it goes, as zsh's last blocking writes do.
	#[test]
	fn the_leaving_shell_writes_its_last_notices() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::the_leaving_shell_writes_its_last_notices"),
			|| {
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let held = crate::sys::hold_writers();
				notice(&shell.k, &mut shell.procs[0], b"[1]  - continued  sleep 1\n");
				notice(&shell.k, &mut shell.procs[0], b"[2]  + continued  sleep 2\n");
				drop(held);
				shell.leave_job_control(&mut Cx { host: &mut host, store: &mut store });
				let want = "[1]  - continued  sleep 1\r\n[2]  + continued  sleep 2\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}

	/// A continue queued behind a notice the terminal's writer thread holds
	/// (zsh `bg` as the shell's last command) reaches its job when the shell
	/// leaves: the leaving shell's drain requests it after the scheduler's
	/// last step, so it is delivered there.
	#[test]
	fn the_leaving_shell_continues_a_job_queued_behind_its_last_notice() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::the_leaving_shell_continues_a_job_queued_behind_its_last_notice"
			),
			|| {
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let held = crate::sys::hold_writers();
				notice(&shell.k, &mut shell.procs[0], b"[1]  + continued  sleep 100\n");
				continue_job(&shell.k, JOB);
				drop(held);
				shell.leave_job_control(&mut Cx { host: &mut host, store: &mut store });
				let want = "[1]  + continued  sleep 100\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
				assert!(continued(&host, JOB), "the job was not continued when the shell left");
			},
		);
	}

	/// bash `bg` through the staged output (its continue entry makes the
	/// builtin fast path refuse): while fd 1's writer thread holds the job
	/// line, the job is not continued; once the line is out it is, by the
	/// time the run's end is reported.
	#[test]
	fn bash_bg_continues_its_job_once_its_line_is_out() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::bash_bg_continues_its_job_once_its_line_is_out"),
			|| {
				let (mut shell, mut host, mut store) = bash_shell();
				let (ours, mut peer) = std::os::unix::net::UnixStream::pair().unwrap();
				peer
					.set_read_timeout(Some(Duration::from_secs(10)))
					.unwrap();
				let file =
					crate::sys::StdFile::new(std::fs::File::from(std::os::fd::OwnedFd::from(ours)));
				shell.procs[0]
					.fds
					.set(1, Some(FdRef::open(Box::new(file), FdOrigin::Host)));
				let held = crate::sys::hold_writers();
				shell.submit(crate::bash::Script::command(b"set -m; bg %1".to_vec()));
				assert!(
					!step_until_blocked_or_done(&mut shell, &mut host, &mut store),
					"the run ended while its line was held"
				);
				assert!(!continued(&host, JOB), "the job was continued while its line was held");
				drop(held);
				let status = step_until_done(&mut shell, &mut host, &mut store);
				let stderr = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
				assert_eq!(status, 0, "stderr {stderr:?}");
				assert!(
					continued(&host, JOB),
					"the job was not continued when the run ended; stderr {stderr:?}"
				);
				let mut got = [0u8; 17];
				peer.read_exact(&mut got).unwrap();
				assert_eq!(&got, b"[1]+ sleep 100 &\n");
			},
		);
	}

	/// bash `bg` whose job line cannot be written (fd 1's reader is gone,
	/// `SIGPIPE` ignored, so the write fails with `EPIPE` and the shell goes
	/// on): the job is still continued, as bash continues it whatever the
	/// write of its line did.
	#[test]
	fn bash_bg_continues_its_job_when_its_line_cannot_be_written() {
		let (mut shell, mut host, mut store) = bash_shell();
		let (ours, peer) = std::os::unix::net::UnixStream::pair().unwrap();
		drop(peer);
		let file = crate::sys::StdFile::new(std::fs::File::from(std::os::fd::OwnedFd::from(ours)));
		shell.procs[0]
			.fds
			.set(1, Some(FdRef::open(Box::new(file), FdOrigin::Host)));
		shell.submit(crate::bash::Script::command(b"set -m; trap '' PIPE; bg %1".to_vec()));
		let _ = step_until_done(&mut shell, &mut host, &mut store);
		let stderr = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
		assert!(continued(&host, JOB), "the job was not continued; stderr {stderr:?}");
	}

	/// A zsh shell doing job control on a pty (as [`shell_with_a_terminal`];
	/// `MONITOR` on, the process group taken) whose job `%1` is stopped:
	/// the processes `procs`, each stopped, for more than one.
	fn zsh_with_a_stopped_job(
		procs: &[&str],
	) -> (crate::bash::Shell, crate::testkit::FakeHost, MemStore, std::fs::File) {
		let mut host = crate::testkit::FakeHost::new();
		let mut store = MemStore::new();
		let engine = Engine::new(EngineConfig::default());
		let init = crate::bash::ShellInit {
			mode: crate::bash::ids::ModeId::Zsh,
			argv0: BString::from("zsh"),
			..crate::testkit::fault::skeleton_init(&[])
		};
		let mut shell =
			crate::bash::Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, init)
				.unwrap();
		let vp = &mut shell.procs[0];
		let cwd = vp.cwd.clone();
		let number = vp
			.jobs
			.add(JOB, Vpid(99), BString::from(procs.join(" | ")), true, cwd);
		let job = vp.jobs.get_mut(number).unwrap();
		job.state = JobState::Stopped(Signal::Tstp);
		if procs.len() > 1 {
			let list = procs
				.iter()
				.zip(99..)
				.map(|(text, v)| crate::bash::store::JobProc {
					vpid:   Vpid(v),
					os_pid: None,
					text:   BString::from(*text),
					state:  ProcState::Stopped(Signal::Tstp),
				})
				.collect();
			job.procs = Some(Box::new(JobProcs { list, pipefail: false }));
		}
		vp.jobs.set_current(number);
		let (master, slave, _) = crate::sys::tty::open_pty(None).unwrap();
		let tty = crate::sys::StdFile::new(std::fs::File::from(slave));
		shell.k.jobctl.shtty = Some(FdRef::open(Box::new(tty), FdOrigin::Host));
		shell.k.jobctl.root = Some(shell.procs[0].vpid);
		let pid = i32::try_from(std::process::id()).unwrap();
		shell.k.jobctl.pgrp = Some(Pgrp { mine: pid, orig: pid });
		shell.k.root.set_option(&mut store, OptId::Monitor, true);
		let master = std::fs::File::from(master);
		crate::sys::set_nonblocking(master.as_fd()).expect("making the pty master nonblocking");
		(shell, host, store, master)
	}

	/// zsh `bg` of a stopped job of two processes: `makerunning` runs its
	/// stopped processes again, so its line shows them `continued`, on one
	/// line while they fit in `$COLUMNS` and on a line each past it
	/// (`printjob(…, -1, 3)`, zsh 5.9 with `/bin/sleep .60 | /bin/sleep
	/// .55`: `[1]  + continued  /bin/sleep .60 | /bin/sleep .55`). Control:
	/// a job of one process.
	#[test]
	fn zsh_bg_shows_a_pipelines_stopped_processes_continued() {
		for (columns, procs, want) in [
			(80, &["a", "b"][..], "[1]  + continued  a | b\r\n"),
			(12, &["a", "b"][..], "[1]  + continued  a | \r\n       continued  b\r\n"),
			(80, &["sleep 100"][..], "[1]  + continued  sleep 100\r\n"),
		] {
			let (mut shell, mut host, mut store, mut master) = zsh_with_a_stopped_job(procs);
			let src = format!("COLUMNS={columns}; bg %1");
			shell.submit(crate::bash::Script::command(src.into_bytes()));
			let status = step_until_done(&mut shell, &mut host, &mut store);
			let stderr = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
			assert_eq!(status, 0, "COLUMNS={columns} {procs:?}: stderr {stderr:?}");
			assert_eq!(read_terminal(&mut master, want.len()), want, "COLUMNS={columns} {procs:?}");
		}
	}

	/// A compound command whose redirection fails (`{ :; } 2>err >/no/f`)
	/// while a job notice is still going out to the terminal: its message
	/// goes to the fd 2 its redirections left (the file), not to the fd 2
	/// they restore. The op waits for the notice before it applies its list,
	/// so no notice is pending at the failure here: this test fails only
	/// when both that wait and the failure's write without the notice gate
	/// (`flush_queued`) are taken out, as round 2 of the landing merge had
	/// it. The editor, order and mid-way tests below pin the wait itself.
	#[test]
	fn a_failed_redirections_message_goes_to_its_redirected_stderr_while_a_notice_waits() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_failed_redirections_message_goes_to_its_redirected_stderr_while_a_notice_waits"
			),
			|| {
				let (mut shell, mut host, mut store, _master) = shell_with_a_terminal();
				let held = crate::sys::hold_writers();
				notice(&shell.k, &mut shell.procs[0], b"[1]  + continued  sleep 100\n");
				shell.submit(crate::bash::Script::command(
					b"{ :; } 2>/tmp/err.log >/no/such/dir/f".to_vec(),
				));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				drop(held);
				if !done {
					let _ = step_until_done(&mut shell, &mut host, &mut store);
				}
				let file = String::from_utf8_lossy(&host.fs.read("/tmp/err.log").unwrap_or_default())
					.into_owned();
				let stderr = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
				assert!(
					file.contains("No such file or directory"),
					"the message is not in the redirected stderr: file {file:?}, restored stderr \
					 {stderr:?}"
				);
				assert!(
					!stderr.contains("No such file or directory"),
					"the message went to the restored stderr"
				);
			},
		);
	}

	/// A compound command whose redirection fails (`{ :; } 2>err >/no/f`)
	/// while the line editor's display bytes are still in the terminal's
	/// writer thread: the command waits for them before it applies its
	/// redirections, so its message goes to the fd 2 they left (the file). The
	/// message waited behind the bytes past the restore, and went to the
	/// restored fd 2.
	#[test]
	fn a_failed_redirections_message_goes_to_its_redirected_stderr_while_the_editors_bytes_wait() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_failed_redirections_message_goes_to_its_redirected_stderr_while_the_editors_bytes_wait"
			),
			|| {
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let held = crate::sys::hold_writers();
				super::super::zle::tty::Tty::attach(
					&mut shell.k,
					&mut Cx { host: &mut host, store: &mut store },
					&mut shell.procs[0],
				);
				let tty = shell.procs[0]
					.zle
					.as_deref_mut()
					.and_then(|z| z.tty.as_mut())
					.unwrap();
				tty.put(b"% prompt");
				assert!(tty.flush(&shell.k).is_some(), "the editor's bytes were out while held");
				shell.submit(crate::bash::Script::command(
					b"{ :; } 2>/tmp/err.log >/no/such/dir/f".to_vec(),
				));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				drop(held);
				if !done {
					let _ = step_until_done(&mut shell, &mut host, &mut store);
				}
				let file = String::from_utf8_lossy(&host.fs.read("/tmp/err.log").unwrap_or_default())
					.into_owned();
				let stderr = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
				assert!(
					file.contains("No such file or directory"),
					"the message is not in the redirected stderr: file {file:?}, restored stderr \
					 {stderr:?}"
				);
				assert!(
					!stderr.contains("No such file or directory"),
					"the message went to the restored stderr"
				);
				assert_eq!(read_terminal(&mut master, 8), "% prompt");
			},
		);
	}

	/// The terminal written as zsh writes its standard error: each write is
	/// made at once, on the caller's thread. Were fd 2 on a writer thread of
	/// its own as well, which of two held writes reached the terminal first
	/// once they were let go would be a race between the two threads; written
	/// at once, a message that does not wait for a held notice is on the
	/// terminal before it.
	struct WrittenAtOnce(std::fs::File);

	impl crate::bash::File for WrittenAtOnce {
		fn poll_read(
			&mut self,
			_cx: &mut Context<'_>,
			_buf: &mut [u8],
		) -> Poll<std::io::Result<usize>> {
			Poll::Ready(Ok(0))
		}

		fn poll_write(&mut self, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
			Poll::Ready(std::io::Write::write(&mut self.0, buf))
		}

		fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _pos: crate::bash::fs::SeekFrom) -> std::io::Result<u64> {
			Err(std::io::ErrorKind::Unsupported.into())
		}

		fn kind(&self) -> FileKind {
			FileKind::Tty
		}

		fn os_handle(&self) -> Option<crate::bash::host::OsHandle> {
			None
		}

		fn dup(&self) -> std::io::Result<Box<dyn crate::bash::File>> {
			Ok(Box::new(Self(self.0.try_clone()?)))
		}
	}

	/// [`bash_shell`] whose terminal (zsh `SHTTY`) is the terminal side of a
	/// new pty, with the root vproc as job control's root and fd `fd` that
	/// terminal [`WrittenAtOnce`]; and the pty's other side.
	fn shell_with_fd_on_its_terminal_written_at_once(
		fd: i32,
	) -> (crate::bash::Shell, crate::testkit::FakeHost, MemStore, std::fs::File) {
		let (mut shell, host, store) = bash_shell();
		let (master, slave, _) = crate::sys::tty::open_pty(None).unwrap();
		let slave = std::fs::File::from(slave);
		let at_once = WrittenAtOnce(slave.try_clone().unwrap());
		let tty = crate::sys::StdFile::new(slave);
		shell.k.jobctl.shtty = Some(FdRef::open(Box::new(tty), FdOrigin::Host));
		shell.k.jobctl.root = Some(shell.procs[0].vpid);
		shell.procs[0]
			.fds
			.set(fd, Some(FdRef::open(Box::new(at_once), FdOrigin::Host)));
		let master = std::fs::File::from(master);
		crate::sys::set_nonblocking(master.as_fd()).expect("making the pty master nonblocking");
		(shell, host, store, master)
	}

	/// A compound command whose redirection fails (`{ :; } >/no/f`) with
	/// fd 2 on the terminal, while a job notice is still going out there:
	/// the message comes after the notice, as zsh writes the notice with
	/// blocking writes first. Written without waiting for the notice, the
	/// message came first.
	#[test]
	fn a_failed_redirections_message_reaches_the_terminal_after_a_job_notice() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_failed_redirections_message_reaches_the_terminal_after_a_job_notice"
			),
			|| {
				let (mut shell, mut host, mut store, mut master) =
					shell_with_fd_on_its_terminal_written_at_once(2);
				let held = crate::sys::hold_writers();
				notice(&shell.k, &mut shell.procs[0], b"[1]  + continued  sleep 100\n");
				shell.submit(crate::bash::Script::command(b"{ :; } >/no/such/dir/f".to_vec()));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				drop(held);
				if !done {
					let _ = step_until_done(&mut shell, &mut host, &mut store);
				}
				let want = "[1]  + continued  sleep 100\r\nbash: line 1: /no/such/dir/f: No such file \
				            or directory\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}

	/// Run `script` in `shell` one op per step. Once fd 2 is not the fd 2 the
	/// shell started with (the `Redir` op applied a redirection of fd 2 and
	/// parked mid-way, on a substitution in a later target), hold the writer
	/// threads and queue a job notice, as the scheduler reports a job between
	/// steps. The first time the shell blocks after that, it must be waiting
	/// for the terminal with the notice still going out and fd 2 still
	/// redirected: the op waits for the notice mid-way. The hold is dropped
	/// there. Whether the shell so waited before its run ended.
	fn run_with_a_notice_queued_mid_way(
		shell: &mut crate::bash::Shell,
		host: &mut crate::testkit::FakeHost,
		store: &mut MemStore,
		script: &[u8],
	) -> bool {
		let stderr = shell.procs[0].fds.handle(2);
		shell.submit(crate::bash::Script::command(script.to_vec()));
		let one_op = crate::bash::Budget { max_ops: 1, max_ns: u64::MAX };
		let mut held = None;
		let mut queued = false;
		let mut waited = false;
		for _ in 0..100_000 {
			match shell.step(&mut Cx { host, store }, one_op) {
				crate::bash::Step::Done { .. } => {
					assert!(
						queued,
						"the op applied its redirections in one step: no notice came mid-way"
					);
					return waited;
				},
				crate::bash::Step::Blocked if held.is_some() => {
					let key = shell.procs[0].blocked.as_ref().map(|b| &b.key);
					assert!(
						matches!(key, Some(crate::bash::event::WaitKey::Write { fd })
							if *fd == super::super::zle::tty::FD),
						"the shell blocked on {key:?}, not on the terminal"
					);
					assert!(
						!shell.k.jobctl.shout.lock().items.is_empty(),
						"the shell waited on the terminal with the notice already out"
					);
					assert!(
						!shell.procs[0].fds.handle(2).same(&stderr),
						"the shell waited for the notice with its redirections undone"
					);
					waited = true;
					held = None;
				},
				crate::bash::Step::Blocked => std::thread::sleep(Duration::from_millis(1)),
				_ => {},
			}
			if !queued && !shell.procs[0].fds.handle(2).same(&stderr) {
				held = Some(crate::sys::hold_writers());
				notice(&shell.k, &mut shell.procs[0], b"[1]  + continued  sleep 100\n");
				queued = true;
			}
		}
		panic!("the run did not end within 100,000 steps");
	}

	/// A compound command whose redirection fails after the op applied an
	/// earlier one and parked (`{ :; } 2>err >/no/$(echo f)`, on the
	/// substitution), with a job notice queued while it was parked, as the
	/// scheduler reports a job between steps: the op waits for the notice
	/// when it goes on with its list, and the message goes to the fd 2 the
	/// redirections left (the file).
	#[test]
	fn a_failed_redirections_message_goes_to_its_redirected_stderr_past_a_notice_queued_mid_way() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_failed_redirections_message_goes_to_its_redirected_stderr_past_a_notice_queued_mid_way"
			),
			|| {
				let (mut shell, mut host, mut store, _master) = shell_with_a_terminal();
				let waited = run_with_a_notice_queued_mid_way(
					&mut shell,
					&mut host,
					&mut store,
					b"{ :; } 2>/tmp/err.log >/no/such/dir/$(echo f)",
				);
				assert!(waited, "the op did not wait for the notice queued while it was parked");
				let file = String::from_utf8_lossy(&host.fs.read("/tmp/err.log").unwrap_or_default())
					.into_owned();
				let stderr = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
				assert!(
					file.contains("No such file or directory"),
					"the message is not in the redirected stderr: file {file:?}, restored stderr \
					 {stderr:?}"
				);
				assert!(
					!stderr.contains("No such file or directory"),
					"the message went to the restored stderr"
				);
			},
		);
	}

	/// A compound command whose redirection fails after the op applied an
	/// earlier one and parked on a substitution, with fd 2 made the terminal
	/// by then (`{ :; } 2>&4 >/no/$(echo f)`), and a job notice queued while
	/// it was parked: the message comes after the notice on the terminal, as
	/// zsh prints the notice first. When the op waited only on its first
	/// entry, the notice went to the terminal's writer thread as it was
	/// queued ([`notice`]), and the message, written at once at the failure,
	/// reached the terminal before the notice the thread still held.
	#[test]
	fn a_failed_redirections_message_reaches_the_terminal_after_a_notice_queued_mid_way() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_failed_redirections_message_reaches_the_terminal_after_a_notice_queued_mid_way"
			),
			|| {
				let (mut shell, mut host, mut store, mut master) =
					shell_with_fd_on_its_terminal_written_at_once(4);
				let waited = run_with_a_notice_queued_mid_way(
					&mut shell,
					&mut host,
					&mut store,
					b"{ :; } 2>&4 >/no/such/dir/$(echo f)",
				);
				let want = "[1]  + continued  sleep 100\r\nbash: line 1: /no/such/dir/f: No such file \
				            or directory\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want, "the op waited: {waited}");
				assert!(waited, "the op did not wait for the notice queued while it was parked");
			},
		);
	}

	/// Whether `name` is set in `shell`'s root vproc.
	fn is_set(shell: &crate::bash::Shell, store: &mut MemStore, name: &[u8]) -> bool {
		state::lookup(&shell.k.root, store, &shell.procs[0], name)
			.unwrap()
			.is_some()
	}
	/// A job notice still in the terminal's writer thread (`zsh: killed  cmd`
	/// after a foreground command, the list's next command next): the next
	/// op waits for it, as zsh's blocking write of the notice orders it
	/// before what runs next. It ran at once, so an external there printed
	/// before the notice.
	#[test]
	fn the_command_after_a_job_notice_waits_for_it() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::the_command_after_a_job_notice_waits_for_it"),
			|| {
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let held = crate::sys::hold_writers();
				notice(&shell.k, &mut shell.procs[0], b"zsh: killed     sleep 100\n");
				shell.submit(crate::bash::Script::command(b"x=1".to_vec()));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				let ran = is_set(&shell, &mut store, b"x");
				assert!(
					!done && !ran,
					"the next op ran while a job notice was not out (done={done}, ran={ran})"
				);
				drop(held);
				assert_eq!(step_until_done(&mut shell, &mut host, &mut store), 0);
				assert!(is_set(&shell, &mut store, b"x"), "the command did not run");
				let want = "zsh: killed     sleep 100\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}
	/// A builtin on the fast path (`echo 42`) with fd 1 on the terminal,
	/// while the line editor's end of line is still in the terminal's writer
	/// thread: the output comes after the editor's bytes, as zsh's blocking
	/// writes order them. Written at once by the fast path, the output came
	/// first, as in the interactive prompt test's
	/// `bash-5.3$ echo $((6 * 7))42`.
	#[test]
	fn a_fast_builtins_output_reaches_the_terminal_after_the_editors_bytes() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_fast_builtins_output_reaches_the_terminal_after_the_editors_bytes"
			),
			|| {
				let (mut shell, mut host, mut store, mut master) =
					shell_with_fd_on_its_terminal_written_at_once(1);
				// No event reports the command, so `echo` takes the fast path
				// (`plain_statement`), as at an interactive prompt.
				shell.set_event_mask(crate::bash::EventMask::NONE);
				let held = crate::sys::hold_writers();
				super::super::zle::tty::Tty::attach(
					&mut shell.k,
					&mut Cx { host: &mut host, store: &mut store },
					&mut shell.procs[0],
				);
				let tty = shell.procs[0]
					.zle
					.as_deref_mut()
					.and_then(|z| z.tty.as_mut())
					.unwrap();
				tty.put(b"% echo 42\n");
				assert!(tty.flush(&shell.k).is_some(), "the editor's bytes were out while held");
				shell.submit(crate::bash::Script::command(b"echo 42".to_vec()));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				drop(held);
				if !done {
					let _ = step_until_done(&mut shell, &mut host, &mut store);
				}
				let want = "% echo 42\r\n42\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}

	/// A builtin on the fast path (`echo 42`) with fd 1 on the terminal,
	/// while a job notice is still going out there: the output comes after
	/// the notice, as zsh writes the notice with blocking writes first.
	/// Written at once by the fast path, the output came first.
	#[test]
	fn a_fast_builtins_output_reaches_the_terminal_after_a_job_notice() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::a_fast_builtins_output_reaches_the_terminal_after_a_job_notice"
			),
			|| {
				let (mut shell, mut host, mut store, mut master) =
					shell_with_fd_on_its_terminal_written_at_once(1);
				// No event reports the command, so `echo` takes the fast path.
				shell.set_event_mask(crate::bash::EventMask::NONE);
				let held = crate::sys::hold_writers();
				notice(&shell.k, &mut shell.procs[0], b"[1]  + continued  sleep 100\n");
				shell.submit(crate::bash::Script::command(b"echo 42".to_vec()));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				drop(held);
				if !done {
					let _ = step_until_done(&mut shell, &mut host, &mut store);
				}
				let want = "[1]  + continued  sleep 100\r\n42\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}
	/// The editor parks on its own display's write (`getbyte` flushes before
	/// it reads a key, and the terminal's writer thread still holds the
	/// bytes): the vproc's next op waits for the display. A trap's command
	/// runs there once a signal (or `TMOUT` with `TRAPALRM`) unparks the
	/// vproc; it ran at once, so an external there printed before the
	/// display, where zsh's blocking `fflush(shout)` before its read orders
	/// the display first.
	#[test]
	fn the_next_op_waits_while_the_editor_parks_on_its_display() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::the_next_op_waits_while_the_editor_parks_on_its_display"),
			|| {
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let base = editing_with_display(
					&mut shell,
					&mut Cx { host: &mut host, store: &mut store },
					b"% ",
					|_| zexec::then(zexec::Await::Char, |_, _| zexec::WResult::Done(0)),
				);
				let held = crate::sys::hold_writers();
				let got = zexec::drive(
					&mut shell.k,
					&mut Cx { host: &mut host, store: &mut store },
					&mut shell.procs[0],
					base,
				);
				assert!(
					matches!(
						got,
						zexec::Drive::Park(crate::bash::event::WaitKey::Write {
							fd: super::super::zle::tty::FD,
						})
					),
					"the editor did not park on its display's write"
				);
				shell.submit(crate::bash::Script::command(b"x=1".to_vec()));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				let ran = is_set(&shell, &mut store, b"x");
				assert!(
					!done && !ran,
					"the next op ran while the editor parked on its display (done={done}, ran={ran})"
				);
				drop(held);
				assert_eq!(step_until_done(&mut shell, &mut host, &mut store), 0);
				assert!(is_set(&shell, &mut store, b"x"), "the command did not run");
				assert_eq!(read_terminal(&mut master, 2), "% ");
			},
		);
	}
	/// `shell`'s root vproc (with a terminal, as [`shell_with_a_terminal`]
	/// gives) editing a line (`% echo hi`), whose driver
	/// ([`zexec::push_root`]) runs a task that queues `display` and then does
	/// `then`; the driver's base.
	fn editing_with_display(
		shell: &mut crate::bash::Shell,
		cx: &mut Cx<'_>,
		display: &'static [u8],
		then: impl FnOnce(&mut zexec::Zw<'_, '_>) -> zexec::WResult + Send + 'static,
	) -> usize {
		use super::super::zle::{Context, Editor, Zle, tty::Tty};
		let mut ed = Editor::new(Context::LineStart, 0);
		ed.line = "echo hi".chars().collect();
		ed.lprompt = b"% ".to_vec();
		let task = zexec::native_task(move |zw, _| {
			if let Some(t) = zw.zle.tty.as_mut() {
				t.put(display);
			}
			then(zw)
		});
		let base = zexec::push_root(&mut ed, task, shell.procs[0].frames.len());
		let mut zle = Zle::new(false);
		zle.ed = Some(Box::new(ed));
		shell.procs[0].zle = Some(Box::new(zle));
		Tty::attach(&mut shell.k, cx, &mut shell.procs[0]);
		base
	}
	/// A line editor's driver done while the line's last display is still in
	/// the terminal's writer thread (zsh's `zleread` ends with `trashzle`):
	/// the next command waits for the bytes before its first op, as after
	/// zsh's blocking `fflush(shout)`. It ran at once, so an external there
	/// wrote to the terminal before the line: in the interactive history
	/// test, `cat ~/log` printed its lines, then the line `cat ~/log`
	/// (`set_local_history_toggles`).
	#[test]
	fn the_command_after_an_editors_driver_waits_for_its_display() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::the_command_after_an_editors_driver_waits_for_its_display"),
			|| {
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let base = editing_with_display(
					&mut shell,
					&mut Cx { host: &mut host, store: &mut store },
					b"% x=1\n",
					|_| zexec::WResult::Done(0),
				);
				let held = crate::sys::hold_writers();
				let got = zexec::drive(
					&mut shell.k,
					&mut Cx { host: &mut host, store: &mut store },
					&mut shell.procs[0],
					base,
				);
				assert!(matches!(got, zexec::Drive::Done(zexec::Got::Status(0))));
				// The reader takes the editor and the line runs.
				if let Some(z) = shell.procs[0].zle.as_deref_mut() {
					z.ed = None;
				}
				shell.submit(crate::bash::Script::command(b"x=1".to_vec()));
				let done = step_until_blocked_or_done(&mut shell, &mut host, &mut store);
				assert!(!done, "the command ended while the line's display was not out");
				assert!(!is_set(&shell, &mut store, b"x"), "the command ran before the line's display");
				drop(held);
				assert_eq!(step_until_done(&mut shell, &mut host, &mut store), 0);
				assert!(is_set(&shell, &mut store, b"x"), "the command did not run");
				let want = "% x=1\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}

	/// A widget's shell function the editor calls while its display is still
	/// in the terminal's writer thread (`zle-line-init` after the first
	/// refresh, `zle-line-finish` after the last): the function's first op
	/// waits for the bytes, as the command after a line does.
	#[test]
	fn a_widget_function_waits_for_the_editors_display() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::a_widget_function_waits_for_the_editors_display"),
			|| {
				let (mut shell, mut host, mut store, _master) = shell_with_a_terminal();
				shell.submit(crate::bash::Script::command(b"f() { :; }".to_vec()));
				assert_eq!(step_until_done(&mut shell, &mut host, &mut store), 0);
				let base = editing_with_display(
					&mut shell,
					&mut Cx { host: &mut host, store: &mut store },
					b"% ",
					|_| {
						zexec::then(
							zexec::Await::Function { name: BString::from("f"), args: Vec::new() },
							|_, _| zexec::WResult::Done(0),
						)
					},
				);
				let _held = crate::sys::hold_writers();
				let got = zexec::drive(
					&mut shell.k,
					&mut Cx { host: &mut host, store: &mut store },
					&mut shell.procs[0],
					base,
				);
				assert!(matches!(got, zexec::Drive::Frame), "the function's frame was not pushed");
				// The vproc writes its queued output, the display first, before
				// its next op ([`exec::run_slice`]).
				assert!(
					!shell.procs[0].out.is_empty(),
					"the function's first op does not wait for the display"
				);
			},
		);
	}

	/// The other places the editor writes its display where shell code can
	/// run next (`zle -R`, and the redraw after a `SIGWINCH`; `zle -I`; a job
	/// notice drawn above the line, a trap may run before the next key; a
	/// message's trash; `PROMPT_SP` and the mail notice before the hooks):
	/// display bytes still in the terminal's writer thread hold the vproc's
	/// next op, as zsh's blocking `fflush(shout)` does.
	#[test]
	fn each_display_write_holds_the_next_op_while_its_bytes_go_out() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::each_display_write_holds_the_next_op_while_its_bytes_go_out"),
			|| {
				use super::super::zle::{display, reader};
				type Site = fn(&mut Kernel, &mut Cx<'_>, &mut Vproc);
				let sites: [(&str, Site); 5] = [
					("zle_refresh", |k, cx, vp| display::zle_refresh(k, cx, vp, None, false)),
					("invalidate", display::invalidate),
					("print_above", |k, cx, vp| {
						assert!(display::print_above(k, cx, vp, b"[1]  + done  sleep 1\n"));
					}),
					("trash_for_message", display::trash_for_message),
					("put_tty", |k, _, vp| reader::put_tty(k, vp, b"% ")),
				];
				let mut unheld = Vec::new();
				for (name, site) in sites {
					// fd 2 on the terminal: a message's trash is for a message
					// that goes there.
					let (mut shell, mut host, mut store, _master) =
						shell_with_fd_on_its_terminal_written_at_once(2);
					let _ = editing_with_display(
						&mut shell,
						&mut Cx { host: &mut host, store: &mut store },
						b"",
						|_| zexec::WResult::Done(0),
					);
					let held = crate::sys::hold_writers();
					let tty = shell.procs[0]
						.zle
						.as_deref_mut()
						.and_then(|z| z.tty.as_mut());
					tty.expect("the editor's terminal").put(b"% x=1");
					site(
						&mut shell.k,
						&mut Cx { host: &mut host, store: &mut store },
						&mut shell.procs[0],
					);
					if shell.procs[0].out.is_empty() {
						unheld.push(name);
					}
					drop(held);
				}
				assert!(
					unheld.is_empty(),
					"the next op does not wait for the display after {unheld:?}"
				);
			},
		);
	}

	/// `PROMPT_SP` still in the terminal's writer thread (its hold queued),
	/// then the mail notice, then the prompt the editor draws (zsh
	/// `preprompt`, then `zleread`): the terminal gets them in that order, as
	/// zsh's blocking writes give them. Queued behind the hold, the notice
	/// went out after the prompt (`% You have new mail.`).
	#[test]
	fn the_mail_notice_reaches_the_terminal_before_the_prompt() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::the_mail_notice_reaches_the_terminal_before_the_prompt"),
			|| {
				use super::super::zle::reader;
				let (mut shell, mut host, mut store, mut master) = shell_with_a_terminal();
				let _ = editing_with_display(
					&mut shell,
					&mut Cx { host: &mut host, store: &mut store },
					b"",
					|_| zexec::WResult::Done(0),
				);
				let held = crate::sys::hold_writers();
				reader::put_tty(&shell.k, &mut shell.procs[0], b"%  \r");
				assert!(!shell.procs[0].out.is_empty(), "PROMPT_SP queued no hold");
				reader::put_tty(&shell.k, &mut shell.procs[0], b"You have new mail.\n");
				shell.procs[0]
					.zle
					.as_deref_mut()
					.and_then(|z| z.tty.as_mut())
					.expect("the editor's terminal")
					.put(b"% ");
				drop(held);
				flush(&shell.k, &mut shell.procs[0]);
				let want = "%  \rYou have new mail.\r\n% ";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}

	/// An error message queued between `PROMPT_SP` (still in the terminal's
	/// writer thread, its hold queued) and the mail notice (zsh's `empty
	/// MAILPATH component` on standard error): the notice waits behind the
	/// message, as zsh's blocking writes order them. Only the hold lets
	/// display bytes join the display at once.
	#[test]
	fn display_bytes_wait_behind_a_message_queued_before_them() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::display_bytes_wait_behind_a_message_queued_before_them"),
			|| {
				use super::super::zle::reader;
				let (mut shell, mut host, mut store, mut master) =
					shell_with_fd_on_its_terminal_written_at_once(2);
				let _ = editing_with_display(
					&mut shell,
					&mut Cx { host: &mut host, store: &mut store },
					b"",
					|_| zexec::WResult::Done(0),
				);
				let held = crate::sys::hold_writers();
				reader::put_tty(&shell.k, &mut shell.procs[0], b"%  \r");
				shell.procs[0].out.push_back(PendingWrite::new(
					2,
					BString::from("zsh: empty MAILPATH component: ?x\n"),
				));
				reader::put_tty(&shell.k, &mut shell.procs[0], b"You have new mail.\n");
				drop(held);
				flush(&shell.k, &mut shell.procs[0]);
				let want = "%  \rzsh: empty MAILPATH component: ?x\r\nYou have new mail.\r\n";
				assert_eq!(read_terminal(&mut master, want.len()), want);
			},
		);
	}
}

#[cfg(test)]
mod signal_messages {
	use super::{Platform, Signal, sigmsg};

	/// zsh's `sig_msg` texts, which follow its build's name for the number
	/// (`Src/signames2.awk`): on Linux 29 is `POLL`, and 6 `ABRT` as in zsh
	/// after 5.9 (zsh 5.9 against glibc 2.32 or later says `IOT
	/// instruction`).
	#[test]
	fn job_messages_follow_zshs_names_on_each_platform() {
		assert_eq!(sigmsg(Signal::Abrt, Platform::Linux), "abort");
		assert_eq!(sigmsg(Signal::Io, Platform::Linux), "pollable event occurred");
		assert_eq!(sigmsg(Signal::Abrt, Platform::MacOs), "abort");
		assert_eq!(sigmsg(Signal::Io, Platform::MacOs), "i/o ready");
		assert_eq!(sigmsg(Signal::Kill, Platform::Linux), "killed");
	}
}
