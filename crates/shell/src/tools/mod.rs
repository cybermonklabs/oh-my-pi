//! pi's commands that need more than argv and stdio: host callouts
//! ([`Resolved::Tool`](crate::bash::Resolved::Tool)) that run their operands in
//! subshells of the caller through the engine.
//!
//! - `timeout`: runs its command in a labeled subshell
//!   ([`ShellApi::run_subshell_in`]), signals that tree at the deadline
//!   ([`SigTarget::Label`](crate::bash::SigTarget::Label)), waits for it and
//!   the externals it started, and escalates to `KILL` after `-k`. Once its
//!   command ended it kills what that left running ([`SpawnLog::sweep`]).
//! - `time` with options (`-l`, `-v`, `-p`): runs its command in a subshell and
//!   reports the times and resource usage of the externals it waited for
//!   ([`crate::bash::ProcUsage`]), as macOS and GNU `/usr/bin/time` do.
//! - `nohup`: runs its command in a detached tree ([`Lineage::detached`]): the
//!   shell's cancel spares it and the spawner leaves its externals running when
//!   the shell is torn down.
//! - `setsid`: util-linux's options over the same detached tree; `-f` answers
//!   at once and leaves the tree running.
//! - `git` (with `PI_SMART_GIT` or `PI_GIT_GUARD`): the [`crate::git`] layers
//!   on a worker thread, then the git binary found on `PATH`, by absolute path
//!   so it never resolves back to the tool.
//! - `urlmap`: the session's URL mounts ([`crate::mounts`]), which live with
//!   its filesystem rather than in any utility.
//! - pi's extras that run command lines (`env`, `ifne`, `xargs`, `find`): the
//!   utility runs on the session's runtime, and each command it runs is a
//!   subshell of the caller ([`crate::extras`] for the other extras).
//!
//! The engine reports a callout as [`Step::Call`](crate::bash::Step::Call);
//! the session driver owns a [`ToolCalls`] and hands it every call, every
//! [`Step::Done`](crate::bash::Step::Done) of a run that is not its own, and a
//! [`ToolCalls::poll`] on each turn, parking no longer than
//! [`ToolCalls::next_deadline`]. A tool's subshells are ordinary runs of the
//! engine: functions, builtins and externals run as anywhere else, and the
//! tool only watches their `Done`. Under a callout (`xargs timeout 5 f`) they
//! are subshells of the callout's, which has none of the caller's functions
//! ([`Script::as_program`](crate::bash::Script::as_program)).
//!
//! The `kill` builtin is the engine's intrinsic (`%job` operands stay on the
//! virtual signal bus); the host's policy for OS pids is
//! [`crate::host::check_signal_target`].

mod extra;
mod git;
mod nohup;
mod setsid;
mod time;
mod timeout;
mod urlmap;

#[cfg(unix)]
use std::task::{Context, Poll};
use std::{collections::VecDeque, io, sync::Arc, task::Waker, time::Duration};

use bstr::{BStr, BString, ByteSlice};
/// Tells a test when the adapter has published that a command of an extra
/// (`xargs`) ended (see `extra::finished_watch`).
#[cfg(test)]
pub(crate) use extra::finished_watch;
use parking_lot::Mutex;
/// The environment variable with which a test fires the deadline of this
/// session's `timeout` calls itself (see `timeout::Timeout::gate`).
#[cfg(all(test, unix))]
pub(crate) use timeout::GATE_VAR as TIMEOUT_GATE_VAR;

#[cfg(unix)]
use crate::bash::{ExitStatus, ProcEvent, Signal};
use crate::{
	bash::{
		CallId, CallOutcome, ControlHandle, Cx, ExecRefusal, ExtProc, IoPoll, Lineage, NativeRef,
		ProcUsage, RunId, Script, Shell, ShellApi, ToolCall, ToolRef,
	},
	commands::CommandSlot,
	extras::{ExtrasGate, ReportedError, Speech},
	git::{GitLayers, flag_on},
	vfs::VfsFs,
};

const TIMEOUT: ToolRef = ToolRef(1);
const NOHUP: ToolRef = ToolRef(2);
const GIT: ToolRef = ToolRef(3);
/// Every extra that runs command lines; `argv[0]` names it.
const EXTRA: ToolRef = ToolRef(4);
const URLMAP: ToolRef = ToolRef(5);
const TIME: ToolRef = ToolRef(6);
const SETSID: ToolRef = ToolRef(7);

/// pi's tools other than the extras, by name; [`ToolConfig::lookup`] offers
/// `timeout`, `nohup`, `setsid` and `git` only when the session's switches
/// turn them on.
const TOOLS: [(&str, ToolRef); 6] = [
	("time", TIME),
	("timeout", TIMEOUT),
	("urlmap", URLMAP),
	("nohup", NOHUP),
	("setsid", SETSID),
	("git", GIT),
];

/// The switch that hands `nohup` to the system binary.
const NOHUP_OFF: &str = "PI_DISABLE_NOHUP_BUILTIN";

/// The switch that hands `setsid` to the system binary.
const SETSID_OFF: &str = "PI_DISABLE_SETSID_BUILTIN";

/// The switch that hands `timeout` to the system binary.
const TIMEOUT_OFF: &str = "PI_DISABLE_TIMEOUT_BUILTIN";

/// The commands pi adds to bash's own builtins, sorted.
///
/// `time`, `timeout`, `urlmap`, `nohup`, `setsid` and the extras [`ExtrasGate`]
/// offers, in a shell whose starting environment turns on the switches `on`
/// names ([`flag_on`] of their values). Not `git`, whose layers wrap the
/// binary.
/// omp's bash tool lists them to the model.
pub fn builtins(on: impl Fn(&str) -> bool) -> Vec<&'static str> {
	let extras = ExtrasGate::from_switches(&on);
	let mut names: Vec<&'static str> = omp_builtins::extras::extras()
		.filter(|&(name, kind)| extras.allows(name, kind))
		.map(|(name, _)| name)
		.chain(["time", "urlmap"])
		.chain((!on(TIMEOUT_OFF)).then_some("timeout"))
		.chain((!on(NOHUP_OFF)).then_some("nohup"))
		.chain((!on(SETSID_OFF)).then_some("setsid"))
		.collect();
	names.sort_unstable();
	names
}

/// Whether tool `name` was given an option it does not implement, so
/// `PATH`'s program of that name runs instead
/// ([`crate::bash::Host::defers_to_path`]): `time -o file`.
pub fn lacks_option(name: &BStr, argv: &[BString]) -> bool {
	name == "time" && time::lacks_option(argv)
}

/// Every name [`ToolConfig::lookup`] or [`ToolConfig::native_extra`] can
/// resolve, whatever the session's switches: the tools and all of pi's
/// extras.
pub fn names() -> impl Iterator<Item = &'static str> {
	TOOLS
		.iter()
		.map(|&(name, _)| name)
		.chain(omp_builtins::extras::extras().map(|(name, _)| name))
}

/// Which tools a session offers; fixed when the session starts, as pi
/// registers its builtins once per shell.
#[derive(Clone, Default)]
pub struct ToolConfig {
	/// `nohup` is the tool (off with `PI_DISABLE_NOHUP_BUILTIN`: the system
	/// binary runs).
	pub nohup:          bool,
	/// `setsid` is the tool (off with `PI_DISABLE_SETSID_BUILTIN`: the
	/// system binary runs).
	pub setsid:         bool,
	/// `timeout` is the tool (off with `PI_DISABLE_TIMEOUT_BUILTIN`: the
	/// system binary runs).
	pub timeout:        bool,
	/// The `git` layers on at the start; `git` is the binary when none is.
	/// Each call reads the layers again from its own environment, so a
	/// command can turn one off (`PI_GIT_GUARD=0 git …`).
	pub git:            GitLayers,
	/// The session's filesystem slot ([`VfsFs::filesystem`], read per call):
	/// what pi's extras run on, and whose native paths in-process `git
	/// worktree add` may touch. `None` when every path is native (`StdFs`).
	pub vfs:            Option<VfsFs>,
	/// pi's extras the shell offers (`PI_DISABLE_UUTILS_*`).
	pub extras:         ExtrasGate,
	/// Where pi's extras run, and with it the extras that run command lines;
	/// without one those fail.
	pub runtime:        Option<tokio::runtime::Handle>,
	/// The reported-error flag of the command in flight, for the extras.
	pub reported_error: ReportedError,
	/// The application's speech synthesizer, for `say`.
	pub speech:         Speech,
	/// The session commands of the run in flight ([`crate::commands`]).
	pub commands:       CommandSlot,
}

impl ToolConfig {
	/// The tools and extras a shell started with environment `env` offers,
	/// on the filesystem slot `vfs`, running extras on `runtime`.
	pub fn from_env(
		env: &[(BString, BString)],
		vfs: Option<VfsFs>,
		runtime: tokio::runtime::Handle,
	) -> Self {
		let var = |name: &str| {
			env.iter()
				.rev()
				.find(|(k, _)| k == name.as_bytes())
				.and_then(|(_, v)| v.to_str().ok())
		};
		let on = |name: &str| flag_on(var(name));
		Self {
			nohup: !on(NOHUP_OFF),
			setsid: !on(SETSID_OFF),
			timeout: !on(TIMEOUT_OFF),
			git: GitLayers::from_env(var),
			vfs,
			extras: ExtrasGate::from_switches(on),
			runtime: Some(runtime),
			reported_error: ReportedError::default(),
			speech: Speech::default(),
			commands: CommandSlot::default(),
		}
	}

	/// The tool `name` resolves to, if it is one of these.
	pub fn lookup(&self, name: &BStr) -> Option<ToolRef> {
		let tool = TOOLS
			.iter()
			.find(|&&(tool, _)| tool.as_bytes() == name.as_bytes())
			.map(|&(_, tool)| tool);
		match tool {
			Some(NOHUP) => self.nohup.then_some(NOHUP),
			Some(SETSID) => self.setsid.then_some(SETSID),
			Some(TIMEOUT) => self.timeout.then_some(TIMEOUT),
			Some(GIT) => self.git.any().then_some(GIT),
			Some(tool) => Some(tool),
			None => self.extra(name),
		}
	}

	/// The tool `name` resolves to when it is an offered extra that runs
	/// command lines (`env`, `xargs`, `find`, `awk`, `perl`, …), not one of
	/// pi's other tools: what a process shell offers
	/// ([`crate::process::NativeHost::offer_extras`]).
	pub fn extra(&self, name: &BStr) -> Option<ToolRef> {
		self.extras.runs_commands(name).then_some(EXTRA)
	}

	/// The extra `name` resolves to when it is an offered extra that runs
	/// as a task ([`crate::extras::ExtraTask`]).
	pub fn native_extra(&self, name: &BStr) -> Option<NativeRef> {
		self.extras.native(name)
	}

	/// The filesystem extras started now run on.
	pub fn filesystem(&self) -> omp_vfs::Fs {
		self
			.vfs
			.as_ref()
			.map_or_else(omp_vfs::Fs::native, VfsFs::filesystem)
	}

	/// Whether `path` is a plain host filesystem object.
	fn native(&self, path: &std::path::Path) -> bool {
		self
			.vfs
			.as_ref()
			.is_none_or(|fs| fs.filesystem().is_native_local(path))
	}
}

/// The externals spawned in labeled subshell trees, and which trees `time`
/// measures.
///
/// The host hands each spawn whose [`Lineage::label`] is set to
/// [`SpawnLog::track`]. `timeout` waits for those externals, escalates on them
/// and kills what they leave running ([`SpawnLog::sweep`]); the externals of an
/// ended tool pass to the tool it ran in ([`SpawnLog::adopt`]). The host spawns
/// the externals of measured labels for measurement ([`SpawnLog::measured`]).
/// Cheap to clone; clones share the log.
#[derive(Clone, Default)]
pub struct SpawnLog(Arc<Mutex<LogState>>);

#[derive(Default)]
struct LogState {
	spawns:   Vec<Spawn>,
	/// Labels of `time` subshells and of the tool subshells below them.
	measured: Vec<u32>,
}

/// One recorded external.
#[cfg_attr(not(unix), expect(dead_code, reason = "only the Unix sweep reads the scope"))]
struct Spawn {
	label:    u32,
	pid:      u32,
	/// [`ExtProc::pgid`]: the group it leads (with `Sessions::Detach` also
	/// the session), or the group it joined.
	group:    Option<u32>,
	/// Spawned in a `nohup` tree ([`Lineage::detached`]).
	detached: bool,
	/// [`crate::sys::proc::now`] when the engine let go of it, read while it
	/// was still unreaped ([`Tracked`]); `None` while the engine holds it.
	released: Option<u64>,
}

impl SpawnLog {
	/// Record `child`, spawned with `lineage`, and hand it back: on Unix a
	/// labeled external outside `nohup` comes back [`Tracked`].
	pub fn track(&self, lineage: Lineage, child: Box<dyn ExtProc>) -> Box<dyn ExtProc> {
		if lineage.label == 0 {
			return child;
		}
		self.0.lock().spawns.push(Spawn {
			label:    lineage.label,
			pid:      child.pid(),
			group:    child.pgid(),
			detached: lineage.detached,
			released: None,
		});
		#[cfg(unix)]
		if !lineage.detached {
			return Box::new(Tracked { child, log: self.clone(), released: false });
		}
		child
	}

	/// The external `pid` now belongs to a run being stopped, which signals and
	/// awaits it itself: the tool that ran it must not `KILL` it as left behind.
	pub fn disown(&self, pid: u32) {
		self.0.lock().spawns.retain(|s| s.pid != pid);
	}

	/// The tracked external `pid` is about to be reaped or let go of.
	#[cfg(unix)]
	fn release(&self, pid: u32) {
		// 0 when the clock cannot be read: no member predates it, so a sweep
		// leaves the scope alone.
		let at = crate::sys::proc::now().unwrap_or(0);
		// Unique: every other unreleased record is of an unreaped process.
		if let Some(spawn) = self
			.0
			.lock()
			.spawns
			.iter_mut()
			.find(|s| s.pid == pid && !s.detached && s.released.is_none())
		{
			spawn.released = Some(at);
		}
	}

	/// Whether externals of label `label` run for `time`, which reports
	/// their resource usage
	/// ([`NativeSpawner::spawn_measured`](crate::sys::NativeSpawner::spawn_measured)).
	pub fn measured(&self, label: u32) -> bool {
		label != 0 && self.0.lock().measured.contains(&label)
	}

	/// The recorded externals of `labels` that are still running.
	fn live(&self, labels: &[u32]) -> Vec<u32> {
		self
			.0
			.lock()
			.spawns
			.iter()
			.filter(|s| labels.contains(&s.label) && running(s.pid))
			.map(|s| s.pid)
			.collect()
	}

	fn forget(&self, labels: &[u32]) {
		self.0.lock().spawns.retain(|s| !labels.contains(&s.label));
	}

	/// The externals of `labels`, an ended tool's tree, belong to the tree of
	/// `parent`, the tool it ran in: a process stays in its group when the
	/// program that started it exits.
	fn adopt(&self, labels: &[u32], parent: u32) {
		for spawn in &mut self.0.lock().spawns {
			if labels.contains(&spawn.label) {
				spawn.label = parent;
			}
		}
	}

	/// `KILL` what the externals of `labels` left running: each one the
	/// engine still holds, with every member of the group or session it
	/// leads. `nohup`'s externals are spared, and so is a process that moved
	/// to a group or session of its own (a daemon's `setsid`).
	///
	/// A scope's id is the external's while the external is unreaped. Later
	/// it names another scope only once this one emptied and the pid was
	/// reused, so a member that started before the external was released
	/// ([`Spawn::released`]) has kept the scope from emptying and every member
	/// is the external's. A released scope without such a member is left
	/// alone. Starting in the same clock tick counts as before: reusing the
	/// pid takes the pid counter a full wrap.
	#[cfg(unix)]
	fn sweep(&self, labels: &[u32]) {
		use crate::sys::proc;

		// (pid, whether it leads its group, released)
		let spawns: Vec<(i32, bool, Option<u64>)> = self
			.0
			.lock()
			.spawns
			.iter()
			.filter(|s| !s.detached && labels.contains(&s.label))
			.filter_map(|s| Some((i32::try_from(s.pid).ok()?, s.group == Some(s.pid), s.released)))
			.collect();
		if spawns.is_empty() {
			return;
		}
		let Ok(table) = proc::list() else {
			return;
		};
		let me = std::process::id() as i32;
		let scope = |id: i32| {
			table
				.iter()
				.filter(move |p| p.pid != me && (p.sid == id || p.pgid == id))
		};
		let mut doomed: Vec<&proc::ProcInfo> = Vec::new();
		for (pid, leads, released) in spawns {
			if leads {
				if released.is_none_or(|at| scope(pid).any(|p| p.start <= at)) {
					doomed.extend(scope(pid));
				}
			} else if released.is_none() {
				// The pid is its only scope (`Sessions::Inherit`), or the group
				// is another external's.
				doomed.extend(table.iter().filter(|p| p.pid == pid));
			}
		}
		doomed.sort_unstable_by_key(|p| p.pid);
		doomed.dedup_by_key(|p| p.pid);
		let _ = proc::signal_each(doomed, libc::SIGKILL);
	}

	/// Off Unix externals are not watched ([`running`]).
	#[cfg(not(unix))]
	#[allow(
		clippy::unused_self,
		clippy::missing_const_for_fn,
		reason = "the same method as the Unix one, which reads the log; const here would make \
		          callers const off Unix only"
	)]
	fn sweep(&self, _labels: &[u32]) {}

	/// Measure the externals of `label`, and of the labels started below it.
	fn measure(&self, label: u32) {
		self.0.lock().measured.push(label);
	}

	fn unmeasure(&self, labels: &[u32]) {
		self
			.0
			.lock()
			.measured
			.retain(|label| !labels.contains(label));
	}
}

/// An external of a labeled tree ([`SpawnLog::track`]): marks its spawn
/// released when the engine reaps it ([`ExtProc::usage`]) or lets go of it,
/// before the process is reaped. That mark is the log's alone: only
/// [`ExtProc::release`], which the wrapper hands on to the process, lets the
/// process outlive this handle.
#[cfg(unix)]
struct Tracked {
	child:    Box<dyn ExtProc>,
	log:      SpawnLog,
	/// The log has the mark ([`Self::mark_released`]).
	released: bool,
}

#[cfg(unix)]
impl Tracked {
	/// Mark the spawn released in the log, once ([`SpawnLog::release`]).
	fn mark_released(&mut self) {
		if !std::mem::replace(&mut self.released, true) {
			self.log.release(self.child.pid());
		}
	}
}

#[cfg(unix)]
impl ExtProc for Tracked {
	fn take_custody(&mut self) {
		self.child.take_custody();
	}

	fn pid(&self) -> u32 {
		self.child.pid()
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		self.child.poll_wait(cx)
	}

	fn poll_event(&mut self, cx: &mut Context<'_>) -> Poll<ProcEvent> {
		self.child.poll_event(cx)
	}

	fn pgid(&self) -> Option<u32> {
		self.child.pgid()
	}

	fn signal(&mut self, sig: Signal) -> io::Result<()> {
		self.child.signal(sig)
	}

	fn stop(&mut self) -> io::Result<()> {
		self.child.stop()
	}

	fn cont(&mut self) -> io::Result<()> {
		self.child.cont()
	}

	fn usage(&mut self) -> Option<ProcUsage> {
		self.mark_released();
		self.child.usage()
	}

	fn release(&mut self) {
		self.child.release();
	}
}

#[cfg(unix)]
impl Drop for Tracked {
	fn drop(&mut self) {
		self.mark_released();
	}
}

/// Whether `pid` runs (exited but unreaped counts as gone).
#[cfg(unix)]
fn running(pid: u32) -> bool {
	i32::try_from(pid)
		.ok()
		.and_then(crate::sys::proc::info)
		.is_some_and(|p| p.state != crate::sys::proc::ProcState::Zombie)
}

/// Externals off Unix are not watched: their process tree is the Job
/// Object's, which the spawner ends with the subshell.
#[cfg(not(unix))]
const fn running(_pid: u32) -> bool {
	false
}

/// Send `signal` to `pid`'s process group (each external leads its own),
/// or to `pid` alone.
#[cfg(unix)]
fn signal_os(pid: u32, signal: crate::bash::Signal, group: bool) {
	let Ok(pid) = i32::try_from(pid) else {
		return;
	};
	let number = i32::from(signal.number(crate::bash::Platform::current()));
	let target = if group { -pid } else { pid };
	// SAFETY: plain syscall without pointer arguments.
	unsafe { libc::kill(target, number) };
}

#[cfg(not(unix))]
const fn signal_os(_pid: u32, _signal: crate::bash::Signal, _group: bool) {}

/// Lineage labels handed out to tool subshells, and which label each was
/// started under (a `timeout` inside another one's command).
#[derive(Default)]
struct Labels {
	last:    u32,
	parents: Vec<(u32, u32)>,
	/// Where measured labels are kept: a label below one is measured too.
	log:     SpawnLog,
}

impl Labels {
	/// A fresh label for a subshell of a caller labeled `parent`.
	fn fresh(&mut self, parent: u32) -> u32 {
		self.last = self.last.wrapping_add(1).max(1);
		if parent != 0 {
			self.parents.push((self.last, parent));
			if self.log.measured(parent) {
				self.log.measure(self.last);
			}
		}
		self.last
	}

	/// The label `label` was started under, while that tool runs.
	fn parent(&self, label: u32) -> Option<u32> {
		self
			.parents
			.iter()
			.find(|&&(child, _)| child == label)
			.map(|&(_, parent)| parent)
	}

	/// `label` and every label started below it.
	fn group(&self, label: u32) -> Vec<u32> {
		let mut group = vec![label];
		let mut at = 0;
		while let Some(&parent) = group.get(at) {
			group.extend(
				self
					.parents
					.iter()
					.filter(|&&(_, p)| p == parent)
					.map(|&(child, _)| child),
			);
			at += 1;
		}
		group
	}

	fn release(&mut self, group: &[u32]) {
		self.parents.retain(|(child, _)| !group.contains(child));
		self.log.unmeasure(group);
	}
}

/// What a tool sees on each turn ([`Tool::advance`]).
struct Turn<'a> {
	/// [`crate::bash::Host::now_ns`].
	now:    u64,
	ctl:    &'a ControlHandle,
	log:    &'a SpawnLog,
	/// The tool's label and those below it ([`Labels::group`]).
	group:  &'a [u32],
	/// A vproc of `group` still exists.
	live:   bool,
	labels: &'a mut Labels,
	/// Wakes the driver (worker threads).
	waker:  &'a Waker,
	config: &'a ToolConfig,
}

/// One running tool call.
enum Tool {
	Time(time::Time),
	Timeout(timeout::Timeout),
	Nohup(nohup::Nohup),
	Setsid(setsid::Setsid),
	Git(git::Git),
	Extra(extra::Extra),
	Urlmap(urlmap::Urlmap),
}

impl Tool {
	fn start(call: ToolCall, config: &ToolConfig) -> Option<Self> {
		Some(match call.tool {
			TIME => Self::Time(time::Time::new(call)),
			TIMEOUT => Self::Timeout(timeout::Timeout::new(call)),
			NOHUP => Self::Nohup(nohup::Nohup::new(call)),
			SETSID => Self::Setsid(setsid::Setsid::new(call)),
			GIT => Self::Git(git::Git::new(call)),
			EXTRA => Self::Extra(extra::Extra::new(call)),
			URLMAP => Self::Urlmap(urlmap::Urlmap::new(&call, config)),
			_ => return None,
		})
	}

	/// Make progress; the outcome once the call is answered.
	fn advance(&mut self, api: &mut ShellApi<'_, '_>, turn: &mut Turn<'_>) -> Option<CallOutcome> {
		match self {
			Self::Time(t) => t.advance(api, turn),
			Self::Timeout(t) => t.advance(api, turn),
			Self::Nohup(t) => t.advance(api, turn),
			Self::Setsid(t) => t.advance(api, turn),
			Self::Git(t) => t.advance(api, turn),
			Self::Extra(t) => t.advance(api, turn),
			Self::Urlmap(t) => t.advance(api),
		}
	}

	/// `run` (one of the tool's subshells) ended, having used `usage`;
	/// `false` when it is not the tool's.
	fn on_done(
		&mut self,
		run: RunId,
		status: i32,
		signal: Option<i32>,
		usage: Option<ProcUsage>,
		refusal: Option<ExecRefusal>,
	) -> bool {
		let child = match self {
			Self::Time(t) => return t.on_done(run, status, signal, usage),
			Self::Timeout(t) => &mut t.child,
			Self::Nohup(t) => &mut t.child,
			Self::Setsid(t) => &mut t.child,
			Self::Git(t) => &mut t.child,
			Self::Urlmap(t) => &mut t.child,
			Self::Extra(t) => return t.on_done(run, status, signal, refusal),
		};
		child.on_done(run, status, refusal)
	}

	const fn child(&self) -> &Child {
		match self {
			Self::Time(t) => &t.child,
			Self::Timeout(t) => &t.child,
			Self::Nohup(t) => &t.child,
			Self::Setsid(t) => &t.child,
			Self::Git(t) => &t.child,
			Self::Extra(t) => &t.child,
			Self::Urlmap(t) => &t.child,
		}
	}

	/// The tool's subshells whose `Done` is still to come.
	fn pending(&self) -> Vec<RunId> {
		match self {
			Self::Extra(t) => t.pending(),
			_ => self.child().pending().into_iter().collect(),
		}
	}

	/// When the tool must be advanced even if nothing wakes the driver.
	fn deadline(&self) -> Option<u64> {
		match self {
			Self::Timeout(t) => t.deadline(),
			Self::Time(_)
			| Self::Nohup(_)
			| Self::Setsid(_)
			| Self::Git(_)
			| Self::Extra(_)
			| Self::Urlmap(_) => None,
		}
	}
}

/// Where a tool's subshell runs ([`Child::start`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Placement {
	/// In the caller's tree: the session's cancel and teardown end it.
	Attached,
	/// In a detached tree ([`Lineage::detached`]), standing for the command
	/// the call runs as a program it `exec`s would (`nohup`, `setsid`): `$!`
	/// of `nohup cmd &` is the program's pid.
	Exec,
	/// In a detached tree that runs on after the call answers (`setsid -f`).
	Fork,
}

/// A tool's subshell: its run and label, and its status once it ended.
#[derive(Default)]
struct Child {
	run:      Option<RunId>,
	label:    u32,
	status:   Option<i32>,
	/// Its externals are spawned for measurement (`time`).
	measured: bool,
	/// A refused `exec` of this child, when its caller reports failures.
	refusal:  Option<ExecRefusal>,
}

impl Child {
	/// Run `argv` (`"$@"`, so functions, builtins and externals run as
<<<<<<< HEAD
	/// anywhere) in a subshell of the caller under a fresh label, placed as
	/// `placement` says; `redirect` is appended to the command (`>&2`).
||||||| 571236a1085b
	/// anywhere) in a subshell of the caller under a fresh label;
	/// `redirect` is appended to the command (`>&2`).
=======
	/// anywhere) in a subshell of the caller under a fresh label;
	/// `redirect` is appended to the command (`>&2`).
	///
	/// With `reports` (`timeout`, `nohup`), a name that is no function and
	/// no builtin is a program, which the subshell `exec`s: the shell's own
	/// `exec` finds it, as it finds any command (its hash table, `PATH`,
	/// `PATHEXT` on Windows; a name with a separator as written), and an
	/// `exec` it refused or that found nothing ends the subshell with
	/// [`Child::refusal`] instead of the shell's diagnostic, so the tool
	/// reports a command it cannot run as GNU's does ([`Child::cannot_run`]),
	/// or hands a line too long up to a caller that retries it
	/// ([`ToolCall::too_long_to_caller`], [`CallOutcome::TooLong`]). That
	/// subshell stands for the program, as a callout's does
	/// ([`Script::as_program`]): neither `set -x` nor the caller's DEBUG, ERR
	/// or RETURN traps see its words. A builtin that hands such a refusal up
	/// itself (`env` under `timeout` under `xargs`) runs as `"$@"` and is
	/// heard of the same way.
>>>>>>> 899836acd5f0
	fn start(
		&mut self,
		api: &mut ShellApi<'_, '_>,
		turn: &mut Turn<'_>,
		call: &ToolCall,
		argv: Vec<BString>,
		placement: Placement,
		redirect: &str,
		reports: bool,
	) {
		self.label = turn.labels.fresh(api.lineage().label);
		if self.measured {
			turn.log.measure(self.label);
		}
		self.status = None;
		self.refusal = None;
		let (mut too_long_to_host, mut refusals_to_host, mut as_program) = (false, false, false);
		let mut source = format!("\"$@\"{redirect}").into_bytes();
		// A function runs as `"$@"`, as anywhere.
		if reports
			&& let Some(name) = argv.first()
			&& !api.has_function(name.as_bstr())
		{
			if extra::builtin(turn.config, name.as_bytes()).is_some() {
				too_long_to_host = call.too_long_to_caller
					&& extra::Program::Builtin.hands_up_too_long(name.as_bytes());
			} else {
				// Quoted, so no alias applies; `builtin`, so no function named
				// `exec` runs.
				source = format!("\\builtin exec -- \"$@\"{redirect}").into_bytes();
				(too_long_to_host, refusals_to_host, as_program) = (true, true, true);
			}
		}
		let mut script = Script::command(source);
		script.args = Some(argv);
		// The command's environment, per-command assignments included.
		script.env = call
			.env
			.iter()
			.map(|(name, value)| (BString::from(name), BString::from(value)))
			.collect();
<<<<<<< HEAD
		self.status = None;
		let detached = placement != Placement::Attached;
		let lineage = Lineage { label: self.label, detached, unit: None };
		self.run = Some(match placement {
			Placement::Exec => api.exec_subshell_in(script, lineage),
			Placement::Attached | Placement::Fork => api.run_subshell_in(script, lineage),
		});
||||||| 571236a1085b
		self.status = None;
		let lineage = Lineage { label: self.label, detached };
		// `nohup` (the detached tool) execs its operand: its subshell stands
		// for the command, so `$!` of `nohup cmd &` is the program's pid.
		self.run = Some(if detached {
			api.exec_subshell_in(script, lineage)
		} else {
			api.run_subshell_in(script, lineage)
		});
=======
		script.too_long_to_host = too_long_to_host;
		script.refusals_to_host = refusals_to_host;
		script.as_program = as_program;
		let lineage = Lineage { label: self.label, detached };
		// `nohup` (the detached tool) execs its operand: its subshell stands
		// for the command, so `$!` of `nohup cmd &` is the program's pid.
		let started = if detached {
			api.exec_subshell_in(script, lineage)
		} else {
			api.run_subshell_in(script, lineage)
		};
		self.run = started;
		if started.is_none() {
			// Another vproc took the last vpid after dispatch checked it.
			// Nothing started: report the failed fork instead of waiting for
			// a child's Done that will never arrive.
			api.diag(BStr::new("fork: Resource temporarily unavailable"));
			self.status = Some(254);
		}
>>>>>>> 899836acd5f0
	}

	fn on_done(&mut self, run: RunId, status: i32, refusal: Option<ExecRefusal>) -> bool {
		if self.run != Some(run) || self.status.is_some() {
			return false;
		}
		self.status = Some(status);
		self.refusal = refusal;
		true
	}

	/// The run, while its `Done` is still to come.
	fn pending(&self) -> Option<RunId> {
		self.run.filter(|_| self.status.is_none())
	}

	/// The error of a line too long to hand up to a caller that retries it
	/// ([`ToolCall::too_long_to_caller`]), once the subshell ended.
	fn too_long(&self, call: &ToolCall) -> Option<i32> {
		self
			.refusal
			.filter(|refusal| refusal.too_long && call.too_long_to_caller)
			.map(|refusal| refusal.errno)
	}

	/// The command could not run (the shell's `exec` found nothing, or the
	/// system refused it for any reason but a line too long handed up):
	/// GNU's status (127 for `ENOENT`, else 126) and `strerror` text, which
	/// `timeout` and `nohup` print as `failed to run command`.
	fn cannot_run(&self, call: &ToolCall) -> Option<(i32, String)> {
		let refusal = self.refusal.filter(|_| self.too_long(call).is_none())?;
		let error = io::Error::from_raw_os_error(refusal.errno);
		let status = if error.kind() == io::ErrorKind::NotFound {
			127
		} else {
			126
		};
		Some((status, crate::bash::diag::strerror(&error).into_owned()))
	}
}

/// Output a tool writes to the caller's fds, in order, without blocking:
/// each entry's fd, the bytes still to write, and the mark of the chunk a
/// writer thread took last.
#[derive(Default)]
struct Out(VecDeque<(i32, Vec<u8>, Option<crate::bash::Mark>)>);

impl Out {
	fn push(&mut self, fd: i32, bytes: impl Into<Vec<u8>>) {
		let bytes = bytes.into();
		if !bytes.is_empty() {
			self.0.push_back((fd, bytes, None));
		}
	}

	/// Write what fits; `true` once everything is written and settled (or
	/// failed: a closed stderr loses the message, as it would for any
	/// command). The chunk a writer thread took last settles before the next
	/// one goes, so an entry stops at its first failed chunk. An entry stays
	/// until its fd has settled, so what runs after the tool comes after its
	/// output.
	fn flush(&mut self, api: &mut ShellApi<'_, '_>) -> bool {
		while let Some((fd, bytes, mark)) = self.0.front_mut() {
			if let Some(taken) = mark {
				match api.settle_marked(*fd, std::slice::from_ref(taken)) {
					IoPoll::Ready(Ok(())) => *mark = None,
					IoPoll::Ready(Err(_)) => {
						self.0.pop_front();
						continue;
					},
					IoPoll::WouldBlock(_) => return false,
				}
			}
			if bytes.is_empty() {
				match api.settle(*fd) {
					IoPoll::Ready(_) => {
						self.0.pop_front();
					},
					IoPoll::WouldBlock(_) => return false,
				}
				continue;
			}
			match api.write_marked(*fd, bytes) {
				IoPoll::Ready(Ok((n, taken))) if n > 0 => {
					bytes.drain(..n);
					*mark = taken;
				},
				IoPoll::Ready(_) => {
					self.0.pop_front();
				},
				IoPoll::WouldBlock(_) => return false,
			}
		}
		true
	}
}

/// The host callouts in flight; owned by the session driver.
pub struct ToolCalls {
	active:  Vec<(CallId, Tool)>,
	/// Runs of tools that ended before them (an abandoned call): their
	/// `Done` is swallowed.
	orphans: Vec<RunId>,
	labels:  Labels,
	log:     SpawnLog,
	waker:   Waker,
	config:  ToolConfig,
}

impl ToolCalls {
	/// Tools of a shell with `config`, whose host records labeled spawns in
	/// `log`; worker threads wake the driver with `waker`.
	pub fn new(config: ToolConfig, log: SpawnLog, waker: Waker) -> Self {
		Self {
			active: Vec::new(),
			orphans: Vec::new(),
			labels: Labels { log: log.clone(), ..Labels::default() },
			log,
			waker,
			config,
		}
	}

	/// Start the callout `id` the engine returned.
	pub fn on_call(&mut self, shell: &mut Shell, cx: &mut Cx<'_>, id: CallId, call: ToolCall) {
		let name = call.argv.first().cloned().unwrap_or_default();
		if let Some(tool) = Tool::start(call, &self.config) {
			self.active.push((id, tool));
			self.poll(shell, cx);
		} else {
			let mut msg = BString::from("not a pi tool: ");
			msg.extend_from_slice(&name);
			shell.complete(id, CallOutcome::Error(msg));
		}
	}

	/// A run that is not the session's own ended; `true` when it belonged
	/// to a tool (the driver ignores it then). `signal` is the actual
	/// signal death of a command replacing the run, not an exit code;
	/// `usage` what its externals used ([`Shell::run_usage`]).
	/// `refusal` an `exec` the system refused, that the run hands up
	/// ([`Shell::exec_refusal`]).
	pub fn on_done(
		&mut self,
		run: RunId,
		status: i32,
		signal: Option<i32>,
		usage: Option<ProcUsage>,
		refusal: Option<ExecRefusal>,
	) -> bool {
		if self
			.active
			.iter_mut()
			.any(|(_, tool)| tool.on_done(run, status, signal, usage, refusal))
		{
			return true;
		}
		match self.orphans.iter().position(|&r| r == run) {
			Some(at) => {
				self.orphans.swap_remove(at);
				true
			},
			None => false,
		}
	}

	/// Advance every tool; answer the calls that finished and drop those
	/// the engine abandoned (their caller was cancelled or killed).
	pub fn poll(&mut self, shell: &mut Shell, cx: &mut Cx<'_>) {
		if self.active.is_empty() {
			return;
		}
		let now = cx.host.now_ns();
		let ctl = shell.control();
		let mut at = 0;
		while at < self.active.len() {
			let (id, tool) = &mut self.active[at];
			let id = *id;
			let group = self.labels.group(tool.child().label);
			let live = tool.child().label != 0 && group.iter().any(|&l| shell.label_live(l));
			let outcome = match shell.api(cx, id) {
				Some(mut api) => {
					let mut turn = Turn {
						now,
						ctl: &ctl,
						log: &self.log,
						group: &group,
						live,
						labels: &mut self.labels,
						waker: &self.waker,
						config: &self.config,
					};
					tool.advance(&mut api, &mut turn).map(Some)
				},
				// Abandoned: nothing awaits the answer any more.
				None => Some(None),
			};
			let Some(answer) = outcome else {
				at += 1;
				continue;
			};
			let (_, tool) = self.active.swap_remove(at);
			self.orphans.extend(tool.pending());
			match self.labels.parent(tool.child().label) {
				Some(parent) => self.log.adopt(&group, parent),
				None => self.log.forget(&group),
			}
			self.labels.release(&group);
			if let Some(outcome) = answer {
				shell.complete(id, outcome);
			}
		}
	}

	/// The earliest host time ([`crate::bash::Host::now_ns`]) a tool must be
	/// polled at even if nothing wakes the driver.
	pub fn next_deadline(&self) -> Option<u64> {
		self
			.active
			.iter()
			.filter_map(|(_, tool)| tool.deadline())
			.min()
	}
}

/// `d` in host nanoseconds (saturating: "never").
fn nanos(d: Duration) -> u64 {
	u64::try_from(d.as_nanos()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn labels_group_their_nested_trees() {
		let mut labels = Labels::default();
		let outer = labels.fresh(0);
		let inner = labels.fresh(outer);
		let innermost = labels.fresh(inner);
		let other = labels.fresh(0);
		assert_eq!(labels.group(outer), [outer, inner, innermost]);
		assert_eq!(labels.group(other), [other]);
		labels.release(&labels.group(inner));
		assert_eq!(labels.group(outer), [outer]);
	}

	/// The shell's end lets a tracked external ([`Tracked`]) outlive its
	/// handle ([`ExtProc::release`]): the wrapper hands the release on, so
	/// the process runs on after the drop, past the spawner's `TERM`/`KILL`
	/// grace. Control: one not released is ended at its drop. Either way the
	/// drop, not the release, marks the spawn released in the log.
	#[cfg(unix)]
	#[test]
	fn a_released_tracked_external_runs_on_after_its_drop() {
		use std::time::Instant;

		use crate::{
			bash::{CmdTag, EnvView, JobId, PgroupSpec, SigSet, SpawnSpec, StdioSpec, Vpid},
			sys::{NativeSpawner, SpawnConfig},
		};
		const LONG: Duration = Duration::from_secs(20);
		let spawner = NativeSpawner::new(SpawnConfig {
			grace: Duration::from_millis(100),
			..SpawnConfig::default()
		});
		let log = SpawnLog::default();
		let lineage = Lineage { label: 1, detached: false };
		let argv = [BString::from("/bin/sleep"), BString::from("30")];
		let env = EnvView::default();
		let spawn = || {
			let child = spawner
				.spawn(SpawnSpec {
					path: argv[0].as_bstr(),
					argv: &argv,
					env: &env,
					cwd: b"/".as_bstr(),
					stdio: [StdioSpec::Null, StdioSpec::Null, StdioSpec::Null],
					extra_fds: Vec::new(),
					pgroup: PgroupSpec::New(JobId(1)),
					tag: CmdTag { run: RunId(1), vpid: Vpid(Vpid::BASE), seq: 1 },
					vpid: Vpid(Vpid::BASE),
					umask: 0o022,
					sigmask_ign: SigSet::EMPTY,
					rlimits: &[],
					lineage,
					redirs: None,
					ctty: None,
					on_busy: crate::bash::OnBusy::Retry,
				})
				.expect("spawn /bin/sleep");
			log.track(lineage, child)
		};
		let marked = |pid: u32| {
			log.0
				.lock()
				.spawns
				.iter()
				.any(|s| s.pid == pid && s.released.is_some())
		};
		let ended = |pid: u32| {
			let start = Instant::now();
			while running(pid) {
				assert!(start.elapsed() < LONG, "pid {pid} still runs after {LONG:?}");
				std::thread::sleep(Duration::from_millis(5));
			}
		};

		let mut released = spawn();
		let pid = released.pid();
		released.release();
		assert!(!marked(pid), "the release leaves the log alone");
		drop(released);
		assert!(marked(pid), "the drop marks the spawn released");
		std::thread::sleep(Duration::from_millis(400));
		assert!(running(pid), "released, not ended after the grace");
		let os_pid = i32::try_from(pid).expect("a pid fits i32");
		// SAFETY: plain syscall; the spawner reaps the pid only once it exits.
		assert_eq!(unsafe { libc::kill(os_pid, libc::SIGKILL) }, 0);
		ended(pid);

		let kept = spawn();
		let pid = kept.pid();
		drop(kept);
		assert!(marked(pid), "the drop marks the spawn released");
		ended(pid);
	}

	/// A tool whose subshell finds no vpid left (another vproc took the last
	/// one after the call's dispatch checked) fails as bash's fork does: its
	/// message, status 254, and the script goes on. Without that status the
	/// tool would wait for a subshell that never started (`git` and `nohup`
	/// answer only with their child's status): the row then fails by the
	/// count of steps the run took.
	#[test]
	fn a_tool_whose_subshell_finds_no_vpid_fails_as_a_fork() {
		use crate::{
			bash::{Budget, Step, Vpid},
			testkit::{FakeHost, Rig, ToolFn, fault::skeleton_init},
		};
		const STEP_BOUND: u32 = 10_000;
		let runtime = tokio::runtime::Builder::new_current_thread()
			.build()
			.expect("runtime");
		let config = ToolConfig::from_env(&[], None, runtime.handle().clone());
		let mut host = FakeHost::new();
		// The engine names a host callout by its place in the host's list:
		// `nohup` is the third, `NOHUP`. The calls go to `ToolCalls` instead.
		let unused: ToolFn = Arc::new(|_: &mut ShellApi<'_, '_>, _: &[BString]| -> CallOutcome {
			unreachable!("the test hands every call to ToolCalls")
		});
		for name in ["unused", "timeout", "nohup"] {
			host.tool(name, Arc::clone(&unused));
		}
		let mut rig = Rig::new(host, skeleton_init(&[]));
		rig.set_next_vpid(Vpid::CEILING);
		let mut tools = ToolCalls::new(config, SpawnLog::default(), Waker::noop().clone());
		let (shell, host, store) = rig.parts();
		let main = shell.submit(Script::command(&b"nohup echo in; echo \"st=$?\""[..]));
		let mut steps = 0;
		let status = loop {
			steps += 1;
			assert!(
				steps <= STEP_BOUND,
				"{STEP_BOUND} steps and the run goes on: the tool waits for a subshell that never \
				 started"
			);
			let mut cx = Cx { host: &mut *host, store: &mut *store };
			match shell.step(&mut cx, Budget::default()) {
				Step::Done { run, status } if run == main => break status,
				// The only other run: the subshell that took the last vpid,
				// none of the tool's.
				Step::Done { .. } => {},
				Step::Call { id, call } => {
					// Another vproc takes the last vpid after the dispatch
					// checked it.
					let mut api = shell.api(&mut cx, id).expect("the call is outstanding");
					assert!(api.run_subshell(Script::command(&b":"[..])).is_some(), "the last vpid");
					tools.on_call(shell, &mut cx, id, call);
				},
				Step::Yield | Step::Blocked | Step::Idle => tools.poll(shell, &mut cx),
				other => panic!("{other:?}"),
			}
		};
		assert_eq!(status, 0);
		assert_eq!(String::from_utf8_lossy(&host.stdout.bytes()), "st=254\n");
		assert_eq!(
			String::from_utf8_lossy(&host.stderr.bytes()),
			"bash: line 1: nohup: fork: Resource temporarily unavailable\n"
		);
	}

	/// An extra utility whose command finds no vpid left (another vproc took
	/// the last one after the call's dispatch checked) sees its fork fail
	/// (`WouldBlock`), reports it, and the call ends with the utility's
	/// status; the script goes on. The utility runs on the runtime: the test
	/// parks until the tools' waker is called and fails by the count of
	/// parks with nothing new (a reply nobody sends would never wake it).
	#[test]
	fn an_extras_command_that_finds_no_vpid_sees_its_fork_fail() {
		use std::{
			sync::atomic::{AtomicBool, Ordering},
			task::Wake,
			thread::Thread,
		};

		use crate::{
			bash::{Budget, Step, Vpid},
			testkit::{FakeHost, Rig, ToolFn, fault::skeleton_init},
		};
		/// Unparks the test's thread and marks that something woke it.
		struct Unpark(Thread, AtomicBool);
		impl Wake for Unpark {
			fn wake(self: Arc<Self>) {
				self.1.store(true, Ordering::SeqCst);
				self.0.unpark();
			}
		}
		/// Parks with no wake before the run goes on is a failure; each park
		/// is at most 10 ms, so the bound is reached in about 30 s.
		const QUIET_PARKS: u32 = 3_000;
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(2)
			.enable_all()
			.build()
			.expect("runtime");
		let config = ToolConfig::from_env(&[], None, runtime.handle().clone());
		let mut host = FakeHost::new();
		// The engine names a host callout by its place in the host's list:
		// `xargs` is the fifth, `EXTRA`. The calls go to `ToolCalls` instead.
		let unused: ToolFn = Arc::new(|_: &mut ShellApi<'_, '_>, _: &[BString]| -> CallOutcome {
			unreachable!("the test hands every call to ToolCalls")
		});
		for name in ["unused", "timeout", "nohup", "git", "xargs"] {
			host.tool(name, Arc::clone(&unused));
		}
		let mut rig = Rig::new(host, skeleton_init(&[]));
		rig.set_next_vpid(Vpid::CEILING);
		let woke = Arc::new(Unpark(std::thread::current(), AtomicBool::new(false)));
		let waker = Waker::from(Arc::clone(&woke));
		let mut tools = ToolCalls::new(config, SpawnLog::default(), waker);
		let (shell, host, store) = rig.parts();
		let main = shell.submit(Script::command(&b"xargs echo <<< in; echo \"st=$?\""[..]));
		let mut quiet = 0;
		let status = loop {
			let mut cx = Cx { host: &mut *host, store: &mut *store };
			match shell.step(&mut cx, Budget::default()) {
				Step::Done { run, status } if run == main => break status,
				// The only other run: the subshell that took the last vpid.
				Step::Done { .. } => {},
				Step::Call { id, call } => {
					// Another vproc takes the last vpid after the dispatch
					// checked it.
					let mut api = shell.api(&mut cx, id).expect("the call is outstanding");
					assert!(api.run_subshell(Script::command(&b":"[..])).is_some(), "the last vpid");
					tools.on_call(shell, &mut cx, id, call);
				},
				Step::Yield => tools.poll(shell, &mut cx),
				Step::Blocked | Step::Idle => {
					tools.poll(shell, &mut cx);
					if !woke.1.swap(false, Ordering::SeqCst) {
						quiet += 1;
						assert!(
							quiet <= QUIET_PARKS,
							"{QUIET_PARKS} parks with no wake and the run goes on: the utility waits for \
							 a command that never started"
						);
						std::thread::park_timeout(std::time::Duration::from_millis(10));
					}
				},
				other => panic!("{other:?}"),
			}
		};
		drop(runtime);
		let (out, err) = (host.stdout.bytes(), host.stderr.bytes());
		let (out, err) = (String::from_utf8_lossy(&out), String::from_utf8_lossy(&err));
		// pi's xargs: a command it could not run is 126. GNU findutils 4.9.0
		// under `ulimit -u 1` says `cannot fork` and exits 1; the utility is
		// not this change's.
		assert_eq!(
			(status, out.as_ref(), err.as_ref()),
			(0, "st=126\n", "xargs: Command could not be run: Resource temporarily unavailable\n")
		);
	}

	#[test]
	fn tools_follow_the_session_environment() {
		let env = |pairs: &[(&str, &str)]| -> Vec<(BString, BString)> {
			pairs.iter().map(|&(k, v)| (k.into(), v.into())).collect()
		};
		let runtime = tokio::runtime::Builder::new_current_thread()
			.build()
			.expect("runtime");
		let config =
			|pairs: &[(&str, &str)]| ToolConfig::from_env(&env(pairs), None, runtime.handle().clone());
		let plain = config(&[]);
		assert_eq!(plain.lookup("timeout".into()), Some(TIMEOUT));
		assert_eq!(plain.lookup("nohup".into()), Some(NOHUP));
		assert_eq!(plain.lookup("setsid".into()), Some(SETSID));
		assert_eq!(plain.lookup("git".into()), None);
		assert_eq!(plain.lookup("xargs".into()), Some(EXTRA));
		assert_eq!(plain.lookup("sort".into()), None);
		assert!(plain.native_extra("sort".into()).is_some());
		let layered = config(&[
			("PI_GIT_GUARD", "1"),
			(NOHUP_OFF, "true"),
			(SETSID_OFF, "true"),
			(TIMEOUT_OFF, "true"),
		]);
		assert_eq!(layered.lookup("git".into()), Some(GIT));
		assert_eq!(layered.lookup("nohup".into()), None);
		assert_eq!(layered.lookup("setsid".into()), None);
		assert_eq!(layered.lookup("timeout".into()), None);
		let off = config(&[("PI_SMART_GIT", "false"), ("PI_GIT_GUARD", "0")]);
		assert_eq!(off.lookup("git".into()), None);
		let no_utils = config(&[("PI_DISABLE_UUTILS_BUILTINS", "1")]);
		assert_eq!(no_utils.lookup("xargs".into()), None);
		assert!(no_utils.native_extra("sort".into()).is_none());
		assert_eq!(no_utils.lookup("timeout".into()), Some(TIMEOUT));
		let no_timeout = config(&[(TIMEOUT_OFF, "1")]);
		assert_eq!(no_timeout.lookup("timeout".into()), None);
	}

	/// `builtins` lists exactly the names a session started with the same
	/// switches resolves to pi (a tool or an extra), so the model is never
	/// told a system binary is pi's, or the reverse.
	#[test]
	fn builtins_are_what_the_session_resolves() {
		let runtime = tokio::runtime::Builder::new_current_thread()
			.build()
			.expect("runtime");
		let candidates: Vec<&str> = omp_builtins::extras::extras()
			.map(|(name, _)| name)
			.chain(["time", "timeout", "nohup", "setsid", "urlmap"])
			.collect();
		for pairs in [
			&[][..],
			&[
				("PI_DISABLE_UUTILS_BUILTINS", "1"),
				(NOHUP_OFF, "true"),
				(SETSID_OFF, "true"),
				(TIMEOUT_OFF, "true"),
			],
			&[("PI_DISABLE_UUTILS_DESTRUCTIVE", "1"), ("PI_DISABLE_MV_BUILTIN", "0")],
		] {
			let env: Vec<(BString, BString)> =
				pairs.iter().map(|&(k, v)| (k.into(), v.into())).collect();
			let config = ToolConfig::from_env(&env, None, runtime.handle().clone());
			let mut resolved: Vec<&str> = candidates
				.iter()
				.copied()
				.filter(|&name| {
					config.lookup(name.into()).is_some() || config.native_extra(name.into()).is_some()
				})
				.collect();
			resolved.sort_unstable();
			let on = |name: &str| flag_on(pairs.iter().find(|(k, _)| *k == name).map(|(_, v)| *v));
			assert_eq!(builtins(on), resolved, "{pairs:?}");
		}
	}

	/// One unreadable unrelated process must not spare a readable leftover.
	#[cfg(target_os = "linux")]
	#[test]
	fn leftover_sweep_uses_the_readable_part_of_a_scan() {
		let mut child = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sleep")
				.arg(crate::testkit::child::LIFETIME.as_secs().to_string()),
		)
		.spawn()
		.unwrap();
		let pid = child.id();
		let log = SpawnLog::default();
		log.0.lock().spawns.push(Spawn {
			label: 7,
			pid,
			group: None,
			detached: false,
			released: None,
		});
		let _failure =
			crate::sys::proc::fail_reads(vec![(Some(std::process::id() as i32), libc::EIO)]);
		log.sweep(&[7]);
		use std::os::unix::process::ExitStatusExt as _;
		assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
	}
}
