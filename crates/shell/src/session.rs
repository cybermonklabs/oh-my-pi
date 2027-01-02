//! A persistent engine shell driven per command.
//!
//! **Threading.** The engine is step-driven and synchronous: [`Shell::step`]
//! runs a budget of work and returns, and everything it waits on (pipes,
//! externals, pending filesystem operations, timers) wakes a waker. A
//! [`Session`] gives the shell, its [`MemStore`] and its [`PiHost`] to one
//! task (the *driver*) on [`SessionConfig::runtime`], which steps the shell
//! and, while every virtual process waits, suspends on the engine's waker, a
//! wake bell (requests, cancellation, tool completion) and the next tool
//! deadline. Nothing blocks a thread: a current-thread runtime drives the
//! driver, the provider futures of a `omp_vfs`-backed [`Fs`], external
//! spawning and output pumps together, and a step that exhausts its budget
//! yields to the runtime. The async side ([`Session::run`]) only sends jobs
//! over a channel and awaits the reply. Between commands the driver keeps
//! stepping background work (`cmd &` in-engine jobs, reaping background
//! externals).
//! **State.** Variables, functions, aliases, options, traps and the working
//! directory live in the store and the root virtual process; every command
//! runs on the root ([`VprocSel::Root`]), so they persist across commands.
//! A host that wants each of its commands to start like a new `bash -c` sets
//! [`RunOptions::reset_errexit`] on the command's first run.
//! An `EXIT` trap is consumed when it fires at a run boundary; other traps
//! remain installed.
//! Each command starts with its own standard streams, even if an earlier
//! command redirected them with `exec`. Higher-numbered descriptors persist;
//! duplicates of standard streams follow the current command's streams.
//!
//! **Forks.** Between engine calls the store holds the whole root state, so
//! the driver publishes a copy of it at each command boundary
//! ([`Session::latest_image`]); [`Session::restore`] starts a second session
//! from that copy while the first one keeps running its command.
//!
//! **`exit`.** A root run is a `bash -c` script: `exit N` (or `set -e`)
//! unwinds the run with status `N`, runs the `EXIT` trap at the run boundary,
//! and the shell stays usable for the next command with its state intact
//! (pi's `exit_and_errexit_keep_session_state`). The engine does this
//! itself; the session only reports the status.
//!
//! **Cancellation.** A cancelled run is stopped through the engine's
//! [`ControlHandle::cancel`](crate::bash::ControlHandle::cancel): first `TERM`
//! (signal traps run, externals get `TERM`, status 143), then `KILL` after
//! [`SessionConfig::term_grace`]. A direct `SIGTERM` to a Unix process shell
//! only forwards `TERM`. A hangup still starts the grace period, even after
//! `SIGTERM`. That process owns its stop: every process it runs, `nohup`'s
//! included, gets one `TERM`, and the run ends once they are all gone.
//! The cancel request reaches the engine only from the driver, while the run
//! it targets is still in flight, so a late cancel never leaks into the next
//! command. What `nohup` started ([`crate::tools`]) is detached: neither a
//! cancel nor closing the session ends it. Background jobs an earlier command
//! left running are not part of the cancelled one: a cancel spares them, but
//! closing the session ends them.
//!
//! **Subshell jobs.** Unlike bash, a subshell's background jobs that run
//! in-engine work (builtins, loops) end when the subshell exits
//! ([`EngineConfig::end_orphan_jobs`]): no process stands for them, so
//! nothing could reach them afterwards. A job that is just an external runs
//! on as its own process, as in bash.
//!
//! **Tools.** `timeout`, `nohup` and (with `PI_SMART_GIT`/`PI_GIT_GUARD`)
//! `git` are host callouts: the driver hands them to its
//! [`ToolCalls`](crate::tools::ToolCalls), routes the `Done` of their
//! subshells there, polls them every turn, and parks no longer than their
//! next deadline.

use std::{
	future::poll_fn,
	pin::Pin,
	sync::{
		Arc, Weak,
		atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
	},
	task::{Context, Wake, Waker},
	time::{Duration, Instant},
};

use bstr::{BString, ByteSlice};
use omp_builtins::extras::SpeechHost;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
	bash::{
		Budget, CallId, Cx, Engine, EngineConfig, EventMask, EventSink, ExtProc, Fs, ImageDiff,
		JobToken, Lineage, LiveJob, MemStore, PipeTap, Profile, RestoreError, RestoreOpts, RunId,
		Script, Shell, ShellError, ShellInit, Signal, StateStore, Step, ToolCall, UnitId, VprocSel,
		store::{BlobSlot, Key, MiscKey, OptId, Record, Table},
	},
	cancel::CancelToken,
	commands::SessionCommands,
	host::{PiHost, SpawnObserver, TERM_GRACE},
	proctree::{KILL_SIGNAL, Process, TERM_SIGNAL},
	sys::{OutputDecoding, Sessions},
	taps::PipeTaps,
	tools::{ToolCalls, ToolConfig},
	units::{Admission, UnitExit, UnitFamily, UnitInfo, UnitListener, Units},
	vfs::VfsFs,
};

/// How long a run may take to end after the `KILL` cancel before the session
/// gives up on it ([`SessionError::Unresponsive`]).
const KILL_WAIT: Duration = Duration::from_secs(5);

/// Most default-budget steps of background work a command's end waits for
/// ([`Driver::settle`]): about 8 ms.
const SETTLE_STEPS: u32 = 4;

/// Longest a command's end steps and parks on while a background job it
/// started has its program's launch in flight ([`Driver::settle`]).
const SETTLE_LAUNCH_WAIT: Duration = Duration::from_secs(1);

/// Longest suspension of the driver: every wake it waits for is delivered by
/// a waker, so this only bounds the cost of a lost one.
const MAX_PARK: Duration = Duration::from_secs(1);

/// How often [`units_gone`] looks whether the units it waits for ended; a
/// reap wakes it at once.
const UNITS_GONE_POLL: Duration = Duration::from_millis(5);

/// Most unit requests the driver takes in one go within a command
/// ([`Driver::serve_units_in_run`]): a large batch is served a slice at a
/// time, with the deadline and the escalations due looked at in between.
const UNIT_BATCH: usize = 64;

/// Test only: the most one read keeps in the sessions this process starts,
/// in place of [`EngineConfig::input_limit`]'s default (0 keeps it). Only a
/// test's own child process sets it, so no other test's session sees it.
#[cfg(test)]
pub(crate) static TEST_INPUT_LIMIT: std::sync::atomic::AtomicUsize =
	std::sync::atomic::AtomicUsize::new(0);

/// Configuration of a new [`Session`].
pub struct SessionConfig {
	/// The shell's initial environment, all exported (no inheritance from
	/// the pi process beyond what is listed).
	pub env:             Vec<(BString, BString)>,
	/// Initial working directory (absolute).
	pub cwd:             BString,
	/// The filesystem: `crate::vfs::VfsFs`, or `crate::sys::StdFs`.
	pub fs:              Box<dyn Fs + Send>,
	/// The omp-vfs filesystem slot behind [`SessionConfig::fs`] (a clone of
	/// the same [`VfsFs`]), when there is one: pi's utilities and in-process
	/// `git worktree add` ([`crate::tools`]) work on the filesystem it holds
	/// when they run, and externals get the host files its URLs alias
	/// ([`PiHost::spawn`](crate::bash::Host::spawn)). `None`: every path is
	/// native.
	pub vfs:             Option<VfsFs>,
	/// Runtime the host's timers (`read -t`, `TMOUT`) sleep on.
	pub runtime:         tokio::runtime::Handle,
	/// Runtime pi's in-process utilities run on; `None` is `runtime`.
	pub extras:          Option<tokio::runtime::Handle>,
	/// Decodes what externals write into a text capture
	/// ([`RunOptions::text_capture`]); `None` is the platform default
	/// ([`crate::output_decode::external_output_decoding`]).
	pub output_decoding: Option<Arc<dyn OutputDecoding>>,
	/// How long a cancelled run's externals have between TERM and KILL, and
	/// [`Session::run_with`] between its TERM and its KILL of the run:
	/// pi's [`TERM_GRACE`](crate::host::TERM_GRACE), or what this session
	/// was given (a test that drives what happens inside the grace).
	pub term_grace:      Duration,
}

/// Variable records by name; `None` is an unset variable.
type Overlay = Vec<(BString, Option<Record>)>;

/// [`RunOptions::env`] as one run of a command left it, for the command's next
/// run.
#[derive(Clone, Default)]
pub struct EnvCarry(Arc<Mutex<Option<Overlay>>>);

/// One command of a [`Session`].
#[derive(Clone, Default)]
pub struct RunOptions {
	/// The command string (`bash -c` semantics).
	pub command:        String,
	/// Variables exported to this command only (pi's per-run env). They are
	/// visible to everything the command runs; afterwards each named
	/// variable is back to what it was before, whatever the command did to
	/// it.
	pub env:            Vec<(BString, BString)>,
	/// Shared by the runs of one command that a host splits: each starts with
	/// the `env` variables as the previous one left them.
	pub env_carry:      Option<EnvCarry>,
	/// Working directory to change to before the command (absolute, or a
	/// `scheme://` URL path the filesystem serves); like `cd`, it persists.
	pub cwd:            Option<BString>,
	/// Gets a copy of the bytes crossing the pipes of the command's pipelines
	/// ([`crate::bash::Host::pipe_tap`]); pipelines it leaves running in the
	/// background stay tapped.
	pub pipe_tap:       Option<Arc<dyn PipeTap>>,
	/// Set when a utility reports an error its exit status hides (`jq`
	/// after a failing input that is not the last).
	pub reported_error: Option<Arc<AtomicBool>>,
	/// The application's speech synthesizer, which `say` speaks through;
	/// `None` leaves `say` to the system's.
	pub speech:         Option<Arc<dyn SpeechHost>>,
	/// Commands the host provides for this command ([`crate::commands`]):
	/// resolved after the shell's builtins, pi's tools and extras, and before
	/// shell functions, aliases and `PATH` while it or a background job it
	/// left runs; unknown to other commands.
	pub commands:       Option<SessionCommands>,
	/// The filesystem of this command and the background jobs it leaves;
	/// `None`: the session's own.
	pub filesystem:     Option<omp_vfs::Fs>,
	/// The command's stdout and stderr are one pipe whose reader takes its
	/// bytes as shell text: what externals write there is decoded per
	/// program by the host's output decoding
	/// ([`PiHost::set_output_decoding`](crate::host::PiHost::set_output_decoding)),
	/// through one relay for both streams. Pipeline pipes and files are
	/// never decoded.
	pub text_capture:   bool,
	/// Observes the engine events of this command (a
	/// [`RunTrace`](crate::bash::trace::RunTrace)); the shell's event mask
	/// is the sink's while the command runs and `NONE` otherwise. Each
	/// observer receives units lazily, including persistent function bodies
	/// only when this command executes them.
	pub events:         Option<Arc<dyn EventSink>>,
	/// Turn `errexit` off before the command, as a new `bash -c` starts. A
	/// host running one command as several runs sets it on the first only,
	/// so a `set -e` holds for the rest of that command but never stops a
	/// later one ([`RunOutcome::errexit`] says one was left on).
	pub reset_errexit:  bool,
	/// Observe commands this run leaves running in the background.
	pub observe_units:  bool,
	/// Maximum live observed commands originating from this run.
	pub unit_limit:     Option<u32>,
	/// This script is a later part of the command the previous run started
	/// (a command the minimizer runs as several scripts, or a new shell's
	/// setup scripts and the first command after them): the root's jobs that
	/// command started keep their notices here. Otherwise the run starts a
	/// new command, and no job an earlier command started gives a notice in
	/// its output ([`Shell::start_command`]).
	pub same_command:   bool,
}

impl RunOptions {
	/// Run `command` with no env overlay in the current directory.
	pub fn new(command: impl Into<String>) -> Self {
		Self {
			command:        command.into(),
			env:            Vec::new(),
			env_carry:      None,
			cwd:            None,
			pipe_tap:       None,
			reported_error: None,
			speech:         None,
			commands:       None,
			filesystem:     None,
			text_capture:   false,
			events:         None,
			reset_errexit:  false,
			observe_units:  false,
			unit_limit:     None,
			same_command:   false,
		}
	}
}

impl std::fmt::Debug for RunOptions {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("RunOptions")
			.field("command", &self.command)
			.field("env", &self.env)
			.field("env_carry", &self.env_carry.is_some())
			.field("cwd", &self.cwd)
			.field("pipe_tap", &self.pipe_tap.is_some())
			.field("reported_error", &self.reported_error)
			.field("speech", &self.speech)
			.field("commands", &self.commands)
			.field("filesystem", &self.filesystem.is_some())
			.field("events", &self.events.is_some())
			.field("reset_errexit", &self.reset_errexit)
			.field("observe_units", &self.observe_units)
			.field("unit_limit", &self.unit_limit)
			.field("same_command", &self.same_command)
			.finish()
	}
}

/// The standard streams of one command, as OS handles.
///
/// `None` behaves like `/dev/null`. The session closes its copies when the
/// command ends, so a reader of a pipe passed here sees end of file once the
/// command (and any external still holding the pipe) is done.
#[derive(Debug, Default)]
pub struct RunStdio {
	/// fd 0.
	pub stdin:  Option<std::fs::File>,
	/// fd 1.
	pub stdout: Option<std::fs::File>,
	/// fd 2.
	pub stderr: Option<std::fs::File>,
}

/// How a command ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunOutcome {
	/// Exit status, bash semantics (127 not found, 128 + n for a signal).
	pub status:    i32,
	/// The run was stopped by its cancellation token.
	pub cancelled: bool,
	/// `exit` or `set -e` ended the command (rather than its end): a caller
	/// running one command as several runs stops here, as bash would have.
	pub exited:    bool,
	/// The shell's working directory after the command.
	pub cwd:       BString,
	/// `errexit` was on when the command ended.
	pub errexit:   bool,
	pub units:     Vec<UnitInfo>,
}

/// Failure of a [`Session`] call.
#[derive(Debug, thiserror::Error)]
pub enum SessionError {
	/// The engine refused the initial state.
	#[error("could not create the shell")]
	Create(#[source] ShellError),
	/// The engine refused the [`Image`] of [`Session::restore`].
	#[error("could not restore the shell")]
	Restore(#[source] RestoreError),
	/// The driver task is gone (it panicked, or its runtime shut down), or
	/// an earlier run became
	/// [`SessionError::Unresponsive`].
	#[error("the shell session is closed")]
	Closed,
	/// A cancelled run did not end even after the `KILL` cancel; the session
	/// is closed.
	#[error("the shell did not stop after cancellation")]
	Unresponsive,
	/// [`RunOptions::cwd`] is not absolute.
	#[error("working directory {0} is not absolute")]
	RelativeCwd(BString),
}

/// The live externals of the run in flight (pi's `Shell::pids()`). Cheap to
/// clone; clones share the list.
#[derive(Clone)]
pub struct Children(Arc<ChildrenState>);

#[derive(Default)]
struct ChildrenState {
	/// A run is in flight.
	active:  AtomicBool,
	/// Live pids in spawn order, each with whether it runs in a detached
	/// (`nohup`) tree.
	pids:    Mutex<Vec<(u32, Lineage)>>,
	/// The session's tracked units.
	units:   Units,
	/// What tracked units have running outside the shell: each external not
	/// gone yet (also those the engine let go of, which the spawner still
	/// ends, TERM then KILL after the grace, and reaps) and each launch in
	/// flight, by an id of its own (a pid can name another process once its
	/// process is reaped), with its unit and the units that one was started
	/// in ([`Units::lineage`]).
	running: Mutex<Vec<(u64, Vec<JobToken>)>>,
	/// The next id of [`Self::running`].
	next:    AtomicU64,
	/// Rings as one of [`Self::running`] ends.
	ended:   tokio::sync::Notify,
}

impl ChildrenState {
	/// Count something unit `unit` runs outside the shell among
	/// [`Self::running`] until the returned hook is called.
	fn track(self: &Arc<Self>, unit: JobToken) -> crate::bash::ReapHook {
		let id = self.next.fetch_add(1, Ordering::Relaxed);
		let units = self.units.lineage(unit);
		self.running.lock().push((id, units));
		let state = Arc::clone(self);
		Box::new(move || {
			{
				let mut running = state.running.lock();
				if let Some(i) = running.iter().position(|&(at, _)| at == id) {
					running.swap_remove(i);
				}
			}
			state.ended.notify_waiters();
		})
	}
}

impl Children {
	fn new(units: Units) -> Self {
		Self(Arc::new(ChildrenState { units, ..ChildrenState::default() }))
	}

	/// Pids of the live externals spawned by the run in flight, in spawn
	/// order; empty while no run is in flight.
	pub fn pids(&self) -> Vec<i32> {
		if !self.0.active.load(Ordering::Acquire) {
			return Vec::new();
		}
		self
			.0
			.pids
			.lock()
			.iter()
			.filter_map(|&(pid, _)| i32::try_from(pid).ok())
			.collect()
	}

	/// Every live external the session holds, whether a run is in flight or
	/// not, background jobs (`cmd &`, `nohup cmd &`) that outlived their run
	/// included: its pid, and whether it runs in a detached (`nohup`) tree.
	/// A held external is unreaped, so its pid cannot name another process.
	pub fn held(&self) -> Vec<(i32, bool, Option<JobToken>)> {
		self
			.0
			.pids
			.lock()
			.iter()
			.filter_map(|&(pid, lineage)| {
				Some((i32::try_from(pid).ok()?, lineage.detached, lineage.unit))
			})
			.collect()
	}

	fn set_active(&self, active: bool) {
		self.0.active.store(active, Ordering::Release);
	}

	/// Whether a unit of `tokens`, or a unit started in one of them, has not
	/// ended, or has an external not gone yet or a launch in flight.
	fn run_in(&self, tokens: &[JobToken]) -> bool {
		self.0.units.run_in(tokens)
			|| self
				.0
				.running
				.lock()
				.iter()
				.any(|(_, units)| units.iter().any(|unit| tokens.contains(unit)))
	}
}

/// Wait until each unit of `tokens`, and each unit started in one of them,
/// has ended and every external they started is gone (reaped: its pid free),
/// with no launch of theirs in flight, for up to `timeout`: whether they all
/// are. A unit `children`'s units do not record counts as ended. A unit ends
/// as its shell is done with its programs, which can be before they are
/// gone: a cancel's TERM ends the shell of a `nohup` job while the program
/// lives on to the KILL after the grace, and a program the engine let go of
/// is ended and reaped by the spawner.
pub(crate) async fn units_gone(
	children: &Children,
	tokens: &[JobToken],
	timeout: Duration,
) -> bool {
	let deadline = tokio::time::Instant::now() + timeout;
	loop {
		// Taken before the check: an end after it still wakes this wait.
		let ended = children.0.ended.notified();
		if !children.run_in(tokens) {
			return true;
		}
		let now = tokio::time::Instant::now();
		if now >= deadline {
			return false;
		}
		// A unit's end rings nothing here: look again after a while.
		let _ = tokio::time::timeout_at(deadline.min(now + UNITS_GONE_POLL), ended).await;
	}
}

impl SpawnObserver for Children {
	fn spawned(&self, pid: u32, lineage: Lineage) -> Option<crate::bash::ReapHook> {
		self.0.pids.lock().push((pid, lineage));
		Some(self.0.track(lineage.unit?))
	}

	fn released(&self, pid: u32) {
		let mut pids = self.0.pids.lock();
		if let Some(i) = pids.iter().position(|&(p, _)| p == pid) {
			pids.remove(i);
		}
	}

	fn launching(&self, lineage: Lineage) -> Option<crate::bash::ReapHook> {
		Some(self.0.track(lineage.unit?))
	}
}

/// The root state of a [`Session`] between two commands.
///
/// Variables, functions, aliases, options, traps, the working directory and
/// the job table; [`Session::restore`] starts a new session from it. Cheap to
/// clone; clones share the state.
#[derive(Clone)]
pub struct Image {
	store: Arc<MemStore>,
	/// The jobs that ran when `store` was taken, each reporting its end from
	/// the session that runs it.
	jobs:  Vec<LiveJob>,
}

impl Image {
	/// The shell's working directory in this state.
	pub fn cwd(&self) -> BString {
		store_cwd(&self.store)
	}
}

/// The [`Image`] a [`Session`] published at its last command boundary, with
/// the fork changes adopted since ([`LatestImage::adopt`]).
///
/// Boundaries are its creation and the end of each command. Readable while a
/// command runs: pi forks a busy session from it. Cheap to clone; clones share
/// the slot.
#[derive(Clone)]
pub struct LatestImage {
	slot:  Arc<Mutex<Latest>>,
	/// Rings the session's driver, which writes adopted changes into the
	/// session between commands.
	waker: Waker,
}

/// The state behind a [`LatestImage`].
struct Latest {
	/// The published state with the queued merges applied.
	image:  Image,
	/// Adopted fork changes the driver has yet to write into the session.
	merges: Vec<Merge>,
}

impl LatestImage {
	/// The state as of the last command boundary, with the fork changes
	/// adopted since: while a command runs, the state it started from.
	pub fn get(&self) -> Image {
		self.slot.lock().image.clone()
	}

	/// Carry what a fork of this session changed, from `base` (the image it
	/// started from) to `state` (its image now), into the session: the state
	/// a command sets up for the commands after it ([`carried`]). The session
	/// takes it at its next command boundary (at once between commands);
	/// [`Self::get`] shows it now. A key the session's running command
	/// changes too keeps the command's value: that command ends after the
	/// fork, and the later write wins.
	pub fn adopt(&self, base: &Image, state: &Image) {
		let mut changes = state.store.image().diff(base.store.image());
		changes.retain(carried);
		if changes.is_empty() {
			return;
		}
		let units = changes
			.records()
			.filter_map(|record| match record {
				Record::Func { unit, .. } => {
					let blob = state.store.blob(BlobSlot::Unit(*unit))?;
					Some((*unit, blob.to_vec()))
				},
				_ => None,
			})
			.collect();
		let mut latest = self.slot.lock();
		let merge = Merge { changes, units, reference: latest.image.store.clone() };
		let mut view = MemStore::clone(&merge.reference);
		merge.apply(&mut view);
		latest.image.store = Arc::new(view);
		latest.merges.push(merge);
		drop(latest);
		self.waker.wake_by_ref();
	}

	fn new(store: &MemStore, jobs: Vec<LiveJob>, waker: Waker) -> Self {
		let image = Image { store: Arc::new(store.clone()), jobs };
		let latest = Latest { image, merges: Vec::new() };
		Self { slot: Arc::new(Mutex::new(latest)), waker }
	}

	/// Write the adopted changes into `store` and publish it with the `jobs`
	/// that run: a command boundary.
	fn publish(&self, store: &mut MemStore, jobs: Vec<LiveJob>) {
		let mut latest = self.slot.lock();
		latest.publish(store);
		latest.image.jobs = jobs;
	}

	/// [`Self::publish`] when changes were adopted since the last boundary
	/// (the driver between commands).
	fn publish_adopted(&self, store: &mut MemStore) {
		let mut latest = self.slot.lock();
		if !latest.merges.is_empty() {
			latest.publish(store);
		}
	}
}

impl Latest {
	fn publish(&mut self, store: &mut MemStore) {
		for merge in self.merges.drain(..) {
			merge.apply(store);
		}
		self.image.store = Arc::new(store.clone());
	}
}

/// Fork changes adopted into a session ([`LatestImage::adopt`]).
struct Merge {
	/// What the fork changed of the state a session carries ([`carried`]).
	changes:   ImageDiff,
	/// The compiled bodies of the functions among them, so the session keeps
	/// their line numbers.
	units:     Vec<(UnitId, Vec<u8>)>,
	/// The session's state ([`LatestImage::get`]) when the fork ended.
	reference: Arc<MemStore>,
}

impl Merge {
	/// Write the changes into `store`, out of band, where it still holds the
	/// reference's record: a key changed since was changed by a command that
	/// ended after the fork, and keeps that command's value.
	fn apply(&self, store: &mut MemStore) {
		let mut path_set = false;
		for (key, record) in self.changes.changes() {
			if store.record(key) != self.reference.record(key) {
				continue;
			}
			match record {
				// The record came from a store under this key, so it fits.
				Some(record) => drop(store.put_out_of_band(key, record.clone())),
				None => store.del_out_of_band(key),
			}
			path_set |= matches!(key, Key::Var(name) if resets_hash(name));
		}
		for (unit, blob) in &self.units {
			// A memory store's blob writes cannot fail.
			drop(store.put_blob(BlobSlot::Unit(*unit), blob));
		}
		if path_set {
			flush_hash(store);
		}
	}
}

/// Whether a fork's change to `key` carries into the session it was forked
/// from ([`LatestImage::adopt`]): what a command sets up for the commands
/// after it (variables, functions, aliases, options, traps, `umask`, `set
/// --`). Not carried: the working directory and what follows it (`PWD`,
/// `OLDPWD`, the directory stack), which pi sets for every command; the
/// command hash table, a cache ([`flush_hash`] empties it when `PATH`
/// carries); the shell's bookkeeping (`$_`, history, counters); and the
/// process state a fork does not copy (jobs, scopes, kept statuses).
fn carried(key: Key<'_>) -> bool {
	match key {
		Key::Var(name) => !matches!(name.as_bytes(), b"PWD" | b"OLDPWD"),
		Key::Func(_)
		| Key::Alias(_)
		| Key::Opt(_)
		| Key::Trap(_)
		| Key::ZshOpt(_)
		| Key::ZshAlias { .. } => true,
		Key::Misc(misc) => matches!(
			misc,
			MiscKey::Umask
				| MiscKey::Positional
				| MiscKey::DisabledBuiltins
				| MiscKey::LoadedBuiltins
				| MiscKey::ZshTies
				| MiscKey::ZshDisabledAliases
				| MiscKey::ZshDisabledSuffixAliases
				| MiscKey::ZshDisabledFuncs
				| MiscKey::ZshDisabledReswords
				| MiscKey::ZshPatDisables
				| MiscKey::ZshNamedDirs
				| MiscKey::ZshModules
				| MiscKey::ZshStyles
				| MiscKey::ZshMathFuncs
		),
		Key::DirStack
		| Key::CmdHash(_)
		| Key::Job(_)
		| Key::JobFacts(_)
		| Key::Proc(_)
		| Key::Scope(_)
		| Key::Local { .. }
		| Key::BgPid(_) => false,
	}
}

/// Whether writing variable `name` empties the command hash table, as the
/// engine's `resets_hash` decides for the host platform.
fn resets_hash(name: &[u8]) -> bool {
	name == b"PATH" || (cfg!(windows) && name == b"PATHEXT")
}

/// Empty `store`'s command hash table out of band, as the engine's
/// `flush_hash` does when `PATH` is assigned.
fn flush_hash(store: &mut MemStore) {
	let mut hashed = Vec::new();
	// A memory store's scans cannot fail.
	drop(store.scan(Table::CmdHash, &mut |key, _| hashed.push(key.to_buf())));
	for key in hashed {
		store.del_out_of_band(key.as_key());
	}
	store.del_out_of_band(Key::Misc(MiscKey::ZshPathChecked));
}

/// The shell's working directory as `store` records it.
fn store_cwd(store: &MemStore) -> BString {
	match store.record(Key::Misc(MiscKey::Cwd)) {
		Some(Record::Misc(cwd)) => cwd.clone(),
		_ => BString::default(),
	}
}

/// The wake bell of a driver task: its waker (handed to worker threads and
/// held by the [`Session`]) stores a permit the driver awaits; it never
/// blocks.
#[derive(Default)]
struct Bell(tokio::sync::Notify);

impl Wake for Bell {
	fn wake(self: Arc<Self>) {
		self.0.notify_one();
	}

	fn wake_by_ref(self: &Arc<Self>) {
		self.0.notify_one();
	}
}

/// A persistent shell: commands run one at a time on a driver task of the
/// session's runtime (see the module docs), and state persists between them.
pub struct Session {
	/// Requests for the driver; `None` once the session is closed.
	jobs:       Option<Arc<flume::Sender<Request>>>,
	units:      UnitControl,
	driver:     tokio::task::AbortHandle,
	/// Rings the driver's bell.
	waker:      Waker,
	children:   Children,
	image:      LatestImage,
	/// [`SessionConfig::term_grace`].
	term_grace: Duration,
}

impl Session {
	/// Start a shell with `config`'s environment and working directory.
	///
	/// The shell is created here (no I/O) and its driver task is spawned on
	/// [`SessionConfig::runtime`], which must keep running for the session
	/// to answer.
	///
	/// # Errors
	///
	/// [`SessionError::Create`] when the engine refuses the initial state.
	pub fn new(config: SessionConfig) -> Result<Self, SessionError> {
		Self::start(config, None, Sessions::Detach, Units::default())
	}

	/// [`Session::new`] for a process that exists to run this shell (a
	/// service, a command on a pseudo-terminal the process leads): externals
	/// stay in the process's session and process group
	/// ([`Sessions::Inherit`]), so they share its controlling terminal and
	/// the signals the terminal sends its foreground group.
	///
	/// # Errors
	///
	/// [`SessionError::Create`] when the engine refuses the initial state.
	pub fn for_process(config: SessionConfig) -> Result<Self, SessionError> {
		Self::start(config, None, Sessions::Inherit, Units::default())
	}

	/// Start a shell from `image` (a fork of the session it came from): its
	/// variables, functions, options and working directory are the image's,
	/// so [`SessionConfig::env`] only configures pi's commands and
	/// [`SessionConfig::cwd`] is unused. Background jobs the image lists as
	/// running belong to the source session: listed here until they end there,
	/// but not waitable. Without that session they are lost (status 137).
	/// `$RANDOM` is reseeded.
	///
	/// # Errors
	///
	/// [`SessionError::Restore`] when the engine refuses the image.
	pub fn restore(config: SessionConfig, image: &Image) -> Result<Self, SessionError> {
		Self::start(config, Some(image), Sessions::Detach, Units::default())
	}

	pub(crate) fn for_shell(
		config: SessionConfig,
		image: Option<&Image>,
		process: bool,
		family: Arc<UnitFamily>,
	) -> Result<Self, SessionError> {
		Self::start(
			config,
			image,
			if process {
				Sessions::Inherit
			} else {
				Sessions::Detach
			},
			Units::new(family),
		)
	}

	fn start(
		config: SessionConfig,
		image: Option<&Image>,
		sessions: Sessions,
		units: Units,
	) -> Result<Self, SessionError> {
		let SessionConfig { env, cwd, fs, vfs, runtime, extras, output_decoding, term_grace } =
			config;
		let (jobs, rx) = flume::unbounded();
		let children = Children::new(units.clone());
		let bell = Arc::new(Bell::default());
		let waker = Waker::from(Arc::clone(&bell));
		let extras = extras.unwrap_or_else(|| runtime.clone());
		// A subshell's background in-engine work ends with it: nothing
		// (no process for `pkill`, no job for `kill %N`) could reach it.
		let engine_config = EngineConfig {
			end_orphan_jobs: true,
			#[cfg(test)]
			input_limit: match TEST_INPUT_LIMIT.load(Ordering::Relaxed) {
				0 => EngineConfig::default().input_limit,
				limit => limit,
			},
			..EngineConfig::default()
		};
		// The builtin utilities hold input within the engine's own limit.
		let tools = ToolConfig {
			input_limit: engine_config.input_limit,
			..ToolConfig::from_env(&env, vfs.clone(), extras)
		};
		let mut host = PiHost::with_sessions(fs, runtime.clone(), sessions, term_grace);
		host.units = units.clone();
		if output_decoding.is_some() {
			host.set_output_decoding(output_decoding);
		}
		host.set_spawn_observer(Arc::new(children.clone()));
		host.set_vfs(vfs);
		host.set_tools(tools.clone());
		let tools = ToolCalls::new(tools, host.spawn_log(), waker.clone());
		let engine = Engine::new(engine_config);
		let (mut shell, store) = match image {
			None => {
				let mut store = MemStore::new();
				// A program's shell: no history, line editor or completion system.
				let init = ShellInit { env, cwd, profile: Profile::Tool, ..ShellInit::default() };
				let shell =
					Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, init)
						.map_err(SessionError::Create)?;
				(shell, store)
			},
			Some(image) => {
				let mut store = MemStore::clone(&image.store);
				let opts = RestoreOpts { reseed_random: true, fork: true, ..RestoreOpts::default() };
				let (shell, _) =
					Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, opts)
						.map_err(SessionError::Restore)?;
				(shell, store)
			},
		};
		// Nothing observes events: skip building them.
		shell.set_event_mask(EventMask::NONE);
		let source_jobs = image.map_or_else(Vec::new, |image| image.jobs.clone());
		let image = LatestImage::new(&store, source_jobs.clone(), waker.clone());
		let driver = Driver {
			shell,
			store,
			host,
			bell,
			jobs: rx,
			pending: std::collections::VecDeque::new(),
			escalations: Vec::new(),
			children: children.clone(),
			tools,
			image: image.clone(),
			source_jobs,
		};
		let driver = runtime.spawn(driver.serve()).abort_handle();
		let jobs = Arc::new(jobs);
		let units = UnitControl { units, jobs: Arc::downgrade(&jobs), waker: waker.clone(), runtime };
		Ok(Self { jobs: Some(jobs), units, driver, waker, children, image, term_grace })
	}

	/// The session's state as of its last command boundary; see
	/// [`LatestImage`].
	pub fn latest_image(&self) -> LatestImage {
		self.image.clone()
	}

	/// The live externals of the run in flight; usable while
	/// [`Session::run`] borrows the session.
	pub fn children(&self) -> Children {
		self.children.clone()
	}

	/// Observation and control without borrowing the running session.
	pub fn units(&self) -> UnitControl {
		self.units.clone()
	}

	/// Number of background jobs (`cmd &`) still running an external
	/// process ([`Shell::live_external_jobs`]); jobs of in-engine work only
	/// are not counted. Exited externals are reaped between commands, so
	/// a later `wait` still reports their status.
	///
	/// # Errors
	///
	/// [`SessionError::Closed`] when the session is closed.
	pub async fn live_external_jobs(&self) -> Result<usize, SessionError> {
		let jobs = self.jobs.as_ref().ok_or(SessionError::Closed)?;
		let (reply_tx, reply_rx) = flume::bounded(1);
		jobs
			.send(Request::LiveJobs(reply_tx))
			.map_err(|_| SessionError::Closed)?;
		self.waker.wake_by_ref();
		reply_rx
			.recv_async()
			.await
			.map_err(|_| SessionError::Closed)
	}

	/// Run `command` with `stdio`; see [`Session::run_with`].
	///
	/// # Errors
	///
	/// See [`Session::run_with`].
	pub async fn run(
		&mut self,
		command: &str,
		stdio: RunStdio,
		cancel: CancellationToken,
	) -> Result<RunOutcome, SessionError> {
		self.run_with(RunOptions::new(command), stdio, cancel).await
	}

	/// Run one command to completion and report how it ended.
	///
	/// When `cancel` fires the run is stopped (`TERM`, then `KILL` after
	/// [`SessionConfig::term_grace`]) and the outcome says `cancelled`. Dropping
	/// the future stops the run with `KILL`. A non-zero status (`exit 3`, `set
	/// -e`, `nosuchcmd`) is an outcome, not an error: the session stays usable.
	///
	/// # Errors
	///
	/// [`SessionError::RelativeCwd`] for a relative [`RunOptions::cwd`];
	/// [`SessionError::Closed`] when the session is closed;
	/// [`SessionError::Unresponsive`] (closing the session) when a cancelled
	/// run does not end.
	pub async fn run_with(
		&mut self,
		options: RunOptions,
		stdio: RunStdio,
		cancel: CancellationToken,
	) -> Result<RunOutcome, SessionError> {
		self.run_in_group(options, stdio, cancel, None, None).await
	}

	pub(crate) async fn run_in_group(
		&mut self,
		options: RunOptions,
		stdio: RunStdio,
		cancel: CancellationToken,
		group: Option<Arc<std::sync::OnceLock<RunId>>>,
		process_term: Option<&CancelToken>,
	) -> Result<RunOutcome, SessionError> {
		if let Some(cwd) = &options.cwd
			&& !is_absolute(cwd)
		{
			return Err(SessionError::RelativeCwd(cwd.clone()));
		}
		let jobs = self.jobs.as_ref().ok_or(SessionError::Closed)?;
		let level = Arc::new(CancelLevel::default());
		let (reply_tx, reply_rx) = flume::bounded(1);
		let owns_stop = process_term.is_some();
		let job =
			Job { options, stdio, group, owns_stop, cancel: Arc::clone(&level), reply: reply_tx };
		jobs
			.send(Request::Run(Box::new(job)))
			.map_err(|_| SessionError::Closed)?;
		self.waker.wake_by_ref();
		let mut guard = CancelOnDrop { level: &level, waker: &self.waker, armed: true };
		let reply = reply_rx.recv_async();
		tokio::pin!(reply);
		let stop = async {
			if let Some(term) = process_term {
				// Forward TERM once, whichever signal came first. Only a
				// hangup, interrupt or explicit cancellation starts the timer.
				tokio::select! {
					_ = term.wait() => {},
					() = cancel.cancelled() => {},
				}
				guard.raise(CancelLevel::TERM);
				cancel.cancelled().await;
			} else {
				cancel.cancelled().await;
				guard.raise(CancelLevel::TERM);
			}
		};
		let outcome = tokio::select! {
			r = &mut reply => Some(r),
			() = stop => {
				if let Ok(r) = tokio::time::timeout(self.term_grace, &mut reply).await {
					Some(r)
				} else {
					guard.raise(CancelLevel::KILL);
					tokio::time::timeout(KILL_WAIT, &mut reply).await.ok()
				}
			},
		};
		guard.armed = false;
		drop(guard);
		match outcome {
			Some(Ok(outcome)) => Ok(outcome),
			Some(Err(_)) => {
				self.close();
				Err(SessionError::Closed)
			},
			None => {
				// Closing the channel alone cannot interrupt an unresponsive run.
				// The driver owns the kernel and settles its live records on drop.
				self.driver.abort();
				self.close();
				Err(SessionError::Unresponsive)
			},
		}
	}

	/// Stop accepting jobs and let the driver task end (it drops the
	/// shell; externals still running are terminated by the spawner).
	fn close(&mut self) {
		if self.jobs.take().is_some() {
			self.waker.wake_by_ref();
		}
	}
}

impl Drop for Session {
	fn drop(&mut self) {
		self.close();
	}
}

/// Whether `path` is absolute for the engine (a Windows drive path, or a
/// `scheme://` URL path, too).
fn is_absolute(path: &[u8]) -> bool {
	path.first() == Some(&b'/')
		|| (cfg!(windows)
			&& path.get(1) == Some(&b':')
			&& path.first().is_some_and(u8::is_ascii_alphabetic))
		|| path.to_path().is_ok_and(omp_vfs::is_virtual_path)
}

/// Cancellation requested for one run: none, `TERM` or `KILL`.
#[derive(Default)]
struct CancelLevel(AtomicU8);

impl CancelLevel {
	const KILL: u8 = 2;
	const TERM: u8 = 1;

	fn get(&self) -> u8 {
		self.0.load(Ordering::Acquire)
	}
}

/// Escalates the run's cancel level and wakes the driver; stops the run with
/// `KILL` when the run future is dropped before the reply.
struct CancelOnDrop<'a> {
	level: &'a CancelLevel,
	waker: &'a Waker,
	armed: bool,
}

impl CancelOnDrop<'_> {
	fn raise(&self, level: u8) {
		self.level.0.fetch_max(level, Ordering::AcqRel);
		self.waker.wake_by_ref();
	}
}

impl Drop for CancelOnDrop<'_> {
	fn drop(&mut self) {
		if self.armed {
			self.raise(CancelLevel::KILL);
		}
	}
}

/// Live handles neither keep the driver running nor wait for its current
/// command.
#[derive(Clone)]
pub struct UnitControl {
	units:   Units,
	runtime: tokio::runtime::Handle,
	jobs:    Weak<flume::Sender<Request>>,
	waker:   Waker,
}

impl UnitControl {
	fn send(&self, request: UnitRequest) -> bool {
		let sent = self
			.jobs
			.upgrade()
			.is_some_and(|s| s.send(Request::Unit(request)).is_ok());
		if sent {
			self.waker.wake_by_ref();
		}
		sent
	}

	pub fn cancel(&self, token: JobToken) -> bool {
		let mut sent = false;
		for target in self.units.cancel(token) {
			sent |= self.send(UnitRequest::Cancel(target));
		}
		sent
	}

	pub fn release(&self, token: JobToken) {
		self.units.release(token);
		self.send(UnitRequest::Release(token));
	}

	pub fn exit(&self, token: JobToken) -> Option<UnitExit> {
		self.units.exit(token)
	}

	/// How the unit is known by pid now ([`crate::units::UnitPid`]), also
	/// after the command that reported it returned; `None` when unknown or
	/// released.
	pub fn pid(&self, token: JobToken) -> Option<crate::units::UnitPid> {
		self.units.pid(token)
	}

	/// Whether the unit is recorded and has not ended.
	pub fn live(&self, token: JobToken) -> bool {
		self.units.live(token)
	}

	pub fn streams(&self, token: JobToken) -> Option<Arc<PipeTaps>> {
		self.units.streams(token)
	}

	pub fn watch_output(&self, token: JobToken, on: bool) {
		self.units.watch(token, on, &self.runtime);
	}

	pub fn set_listener(&self, listener: Option<UnitListener>) {
		self.units.set_listener(listener);
	}

	pub(crate) fn publish_group(&self, run: RunId) -> Vec<UnitInfo> {
		self.units.publish(run)
	}

	pub(crate) fn discard_job_group(&self, token: JobToken) {
		if let Some(group) = self.units.group_of(token) {
			self.discard_group(group);
		}
	}

	pub(crate) fn discard_group(&self, run: RunId) {
		for token in self.units.discard(run) {
			self.send(UnitRequest::Cancel(token));
		}
	}
}

enum UnitRequest {
	Cancel(JobToken),
	Release(JobToken),
}

/// What the driver is asked to do.
enum Request {
	/// Run a command (boxed: a job is far larger than the other requests).
	Run(Box<Job>),
	/// Count the background jobs running an external.
	LiveJobs(flume::Sender<usize>),
	Unit(UnitRequest),
}

/// One command for the driver.
struct Job {
	options:   RunOptions,
	group:     Option<Arc<std::sync::OnceLock<RunId>>>,
	stdio:     RunStdio,
	/// A process shell's run: a cancel signals and awaits every process it
	/// started ([`Stopping`]) instead of leaving them to the spawner.
	owns_stop: bool,
	cancel:    Arc<CancelLevel>,
	reply:     flume::Sender<RunOutcome>,
}

/// Resolves once a process has exited.
type Exit = Pin<Box<dyn Future<Output = ()> + Send>>;

/// What a stopped process shell signalled and still waits for.
#[derive(Default)]
struct Stopping {
	programs:    Vec<Box<dyn ExtProc>>,
	/// What ran below `programs` at the `TERM`, each with its exit. A program
	/// that ends first (`sh -c 'server; …'`) leaves them cleaning up.
	descendants: Vec<(Process, Exit)>,
}

impl Stopping {
	fn is_empty(&self) -> bool {
		self.programs.is_empty() && self.descendants.is_empty()
	}

	/// Send `TERM` to `programs` and everything below them, once each. A script
	/// hears of it before the program it waits for: with `set -e`, losing that
	/// program first can start `EXIT`, which `TERM` would then interrupt.
	fn term(&mut self, programs: Vec<Box<dyn ExtProc>>) {
		// The stages of a job-controlled pipeline share a group: one signal
		// reaches them all.
		let mut groups = Vec::new();
		for mut program in programs {
			// Taken before any trap starts helpers, which get no signal.
			let descendants = live_descendants(program.as_ref());
			let group = program.pgid().and_then(|id| i32::try_from(id).ok());
			// Members of its group get the program's own signal.
			let reached: Vec<bool> = descendants
				.iter()
				.map(|p| group.is_some() && p.group_id() == group)
				.collect();
			if group.is_none_or(|id| !groups.contains(&id)) {
				let _ = program.signal(Signal::Term);
				let _ = program.cont();
				groups.extend(group);
			}
			// Ordered leaves first.
			for (process, reached) in descendants.into_iter().zip(reached).rev() {
				if !reached {
					let _ = process.signal(TERM_SIGNAL);
				}
				let pinned = process.clone();
				let exit: Exit = Box::pin(async move {
					let _ = pinned.wait_for_exit(None, CancelToken::default()).await;
				});
				self.descendants.push((process, exit));
			}
			self.programs.push(program);
		}
	}

	/// `KILL` what is left, with `programs` started since the `TERM`.
	fn kill(&mut self, programs: Vec<Box<dyn ExtProc>>) {
		self.programs.extend(programs);
		for program in &mut self.programs {
			let descendants = live_descendants(program.as_ref());
			let _ = program.signal(Signal::Kill);
			for process in descendants {
				let _ = process.signal(KILL_SIGNAL);
			}
		}
		for (process, _) in &self.descendants {
			for below in process.live_descendants() {
				let _ = below.signal(KILL_SIGNAL);
			}
			let _ = process.signal(KILL_SIGNAL);
		}
	}

	/// Let go of what has exited; the waker rings at the next exit.
	fn poll(&mut self, cx: &mut Context<'_>) {
		self
			.programs
			.retain_mut(|program| program.poll_wait(cx).is_pending());
		self
			.descendants
			.retain_mut(|(_, exit)| exit.as_mut().poll(cx).is_pending());
	}
}

fn live_descendants(program: &dyn ExtProc) -> Vec<Process> {
	i32::try_from(program.pid())
		.ok()
		.and_then(Process::from_pid)
		.map_or_default(|p| p.live_descendants())
}

/// The driver task's state: the shell and everything it is stepped with.
struct Driver {
	shell:       Shell,
	store:       MemStore,
	host:        PiHost,
	bell:        Arc<Bell>,
	jobs:        flume::Receiver<Request>,
	pending:     std::collections::VecDeque<Request>,
	escalations: Vec<(JobToken, Instant)>,
	children:    Children,
	/// The host callouts in flight (`timeout`, `nohup`, `git`).
	tools:       ToolCalls,
	/// Updated at the end of each command.
	image:       LatestImage,
	/// The jobs listed here that run in a session this one descends from.
	source_jobs: Vec<LiveJob>,
}

impl Drop for Driver {
	fn drop(&mut self) {
		self.host.units.lost();
	}
}

impl Driver {
	/// Run jobs until the session is closed; step background work between
	/// them.
	async fn serve(mut self) {
		loop {
			// Adopted fork changes land before any request that follows them.
			self.image.publish_adopted(&mut self.store);
			self.service_units();
			match self
				.pending
				.pop_front()
				.map_or_else(|| self.jobs.try_recv(), Ok)
			{
				Ok(Request::Unit(unit)) => self.unit_request(unit),
				Ok(Request::Run(job)) => self.run(*job).await,
				Ok(Request::LiveJobs(reply)) => {
					let _ = reply.send(self.shell.live_external_jobs(&mut self.store));
				},
				Err(flume::TryRecvError::Disconnected) => break,
				Err(flume::TryRecvError::Empty) => self.idle_turn().await,
			}
		}
	}

	fn unit_request(&mut self, request: UnitRequest) {
		match request {
			UnitRequest::Cancel(token) => {
				if !self.escalations.iter().any(|&(t, _)| t == token)
					&& self.shell.signal_unit(token, Signal::Term)
				{
					self.escalations.push((token, Instant::now() + TERM_GRACE));
				}
			},
			UnitRequest::Release(token) => {
				// Observation was removed synchronously. An earlier explicit cancel
				// still owns its escalation, even after the caller released the
				// row, while the unit runs (a `nohup` program can outlive the
				// unit's settling).
				self
					.escalations
					.retain(|&(t, _)| t != token || self.shell.unit_running(t));
			},
		}
	}

	fn service_units(&mut self) {
		let now = Instant::now();
		self.escalations.retain(|&(t, deadline)| {
			if deadline > now {
				true
			} else {
				self.shell.signal_unit(t, Signal::Kill);
				false
			}
		});
	}

	/// Within a command: act on up to [`UNIT_BATCH`] of the unit requests
	/// that came (a cancel, a release), and on the escalations due; other
	/// requests wait for the command to end. Only requests queued as it
	/// starts: a caller that keeps sending cannot hold the command (or
	/// [`Self::settle`]'s deadline) here. Whether requests are left: their
	/// bell rang as they came, so the caller serves them before it parks.
	fn serve_units_in_run(&mut self) -> bool {
		let jobs = self.jobs.clone();
		for request in queued(&jobs, UNIT_BATCH) {
			match request {
				Request::Unit(unit) => self.unit_request(unit),
				other => self.pending.push_back(other),
			}
		}
		self.service_units();
		!jobs.is_empty()
	}

	fn discard_units(&mut self, run: RunId) {
		for token in self.host.units.discard(run) {
			self.unit_request(UnitRequest::Cancel(token));
		}
	}

	/// One step of background work while no command runs, or a suspension
	/// when there is none to do (a new job's ring ends it).
	async fn idle_turn(&mut self) {
		self.poll_tools();
		match self.step(Budget::default()) {
			Step::Done { run, status } => self.on_done(run, status),
			Step::Call { id, call } => self.on_call(id, call),
			Step::Yield => tokio::task::yield_now().await,
			Step::Blocked | Step::Paused => self.wait().await,
			Step::Idle => self.idle().await,
			Step::SuspendReady => {},
		}
	}

	/// Run one job to completion and send its outcome.
	async fn run(&mut self, job: Job) {
		let Job { options, stdio, group, owns_stop, cancel, reply } = job;
		let RunOptions {
			command,
			mut env,
			env_carry,
			cwd,
			pipe_tap,
			reported_error,
			speech,
			commands,
			filesystem,
			text_capture,
			events,
			reset_errexit,
			observe_units,
			unit_limit,
			same_command,
		} = options;
		if reset_errexit {
			self
				.shell
				.set_root_option(&mut self.store, OptId::Errexit, false);
		}
		self.host.set_speech(speech);
		self.host.set_pipe_tap(pipe_tap);
		// A command owns its observer generation, even when successive
		// observers request identical event masks.
		self
			.shell
			.set_event_mask(events.as_ref().map_or(EventMask::NONE, |sink| sink.mask()));
		self.host.set_reported_error(reported_error);
		// The values the overlay hides, restored after the run.
		let saved = self.overlay(env.iter().map(|(name, _)| name));
		if let Some(carried) = env_carry.as_ref().and_then(|carry| carry.0.lock().take()) {
			self.restore_overlay(carried);
			env.clear();
		}
		if !same_command {
			// Before the submission, and so before any trap the shell
			// queued while idle can run and report a job.
			self.shell.start_command();
		}
		// Submission only queues the script. Bind its exact identity before
		// any scheduler turn can announce an older background tool child.
		let run = self.shell.submit(Script {
			cwd,
			env,
			vproc: VprocSel::Root,
			..Script::command(command.as_bytes())
		});
		if let Some(sink) = &events {
			sink.run_submitted(run);
		}
		self.host.bind_run(run, filesystem, commands);
		let origin = group.as_ref().map_or(run, |g| *g.get_or_init(|| run));
		self.host.observing = observe_units.then_some(Admission {
			run,
			group: origin,
			limit: unit_limit,
			text: text_capture,
		});
		self.host.set_event_sink(events);
		self
			.host
			.streams()
			.install([stdio.stdin, stdio.stdout, stdio.stderr], text_capture);
		self.shell.reset_root_stdio(&mut self.host);
		self.children.set_active(true);
		let mut applied = 0;
		let mut stopping = Stopping::default();
		let mut root_status = None;
		let status = loop {
			let more = self.serve_units_in_run();
			let wanted = cancel.get();
			if wanted > applied {
				let sig = if wanted >= CancelLevel::KILL {
					Signal::Kill
				} else {
					Signal::Term
				};
				if owns_stop {
					let programs = self.shell.take_run_externals(run);
					let spawns = self.host.spawn_log();
					for program in &programs {
						spawns.disown(program.pid());
					}
					if sig == Signal::Kill {
						stopping.kill(programs);
					} else {
						stopping.term(programs);
					}
				}
				applied = wanted;
				for token in self.host.units.live_in(origin) {
					if sig == Signal::Kill {
						self.shell.signal_unit(token, sig);
					} else {
						self.unit_request(UnitRequest::Cancel(token));
					}
				}
				self.shell.control().cancel(sig);
			}
			self.poll_tools();
			let step = self.step(Budget::default());
			let blocked = matches!(step, Step::Blocked | Step::Paused);
			let idle = matches!(step, Step::Idle);
			match step {
				Step::Done { run: done, status } if done == run => root_status = Some(status),
				Step::Done { run, status } => self.on_done(run, status),
				Step::Call { id, call } => self.on_call(id, call),
				Step::Yield => tokio::task::yield_now().await,
				Step::Idle if stopping.is_empty() => break root_status.unwrap_or(1),
				Step::Blocked | Step::Paused | Step::SuspendReady | Step::Idle => {},
			}
			if !stopping.is_empty() {
				let waker = Waker::from(Arc::clone(&self.bell));
				stopping.poll(&mut Context::from_waker(&waker));
			}
			// A process shell exits as soon as we reply: first let this run's
			// traps and everything it signalled finish.
			if let Some(status) = root_status
				&& stopping.is_empty()
				&& !(owns_stop && applied == CancelLevel::TERM && self.shell.cancellation_pending(run))
			{
				break status;
			}
			if more {
				// Serve the rest first: parking would wait for a bell that
				// rang already.
				tokio::task::yield_now().await;
			} else if blocked {
				self.wait().await;
			} else if idle {
				// Only `stopping` is left. `wait` would return at once: an idle
				// shell does not park its control handle.
				self.idle().await;
			}
		};
		if applied > 0 {
			// A cancel that raced the run's natural end is still pending:
			// apply it now (it ends the background jobs this run started
			// too), not at the start of the next command.
			match self.step(Budget { max_ops: 1, max_ns: u64::MAX }) {
				Step::Done { run, status } => self.on_done(run, status),
				Step::Call { id, call } => self.on_call(id, call),
				_ => {},
			}
		}
		let exited = self.shell.ended_by_exit(run);
		self.settle(run).await;
		self.host.finish_unit_capture().await;
		// A job that ended awaiting its output's flush to the run is reaped
		// now, not published as a job this run left running: a step without
		// budget runs nothing, but reaps. The first may only ask for the flush.
		for _ in 0..2 {
			match self.step(Budget { max_ops: 0, max_ns: u64::MAX }) {
				Step::Done { run, status } => self.on_done(run, status),
				Step::Call { id, call } => self.on_call(id, call),
				_ => {},
			}
			if !self.host.flush_ended_units().await {
				break;
			}
		}
		let cancelled = applied > 0 || cancel.get() > 0;
		let units = if cancelled {
			self.discard_units(origin);
			Vec::new()
		} else if observe_units && group.is_none() {
			self.host.units.publish(run)
		} else {
			Vec::new()
		};
		self.host.observing = None;
		self.children.set_active(false);
		self.host.streams().clear();
		self.host.set_pipe_tap(None);
		self.host.set_event_sink(None);
		self.shell.set_event_mask(EventMask::NONE);
		self.host.set_reported_error(None);
		self.host.close_touch_routes();
		if let Some(carry) = env_carry {
			*carry.0.lock() = Some(self.overlay(saved.iter().map(|(name, _)| name)));
		}
		self.restore_overlay(saved);
		let mut jobs = self.source_jobs.clone();
		jobs.extend(self.shell.live_jobs());
		self.image.publish(&mut self.store, jobs);
		let cwd = store_cwd(&self.store);
		let errexit = self.shell.root_option(&mut self.store, OptId::Errexit);
		// The caller may have stopped waiting (dropped future).
		if reply
			.send(RunOutcome { status, cancelled, exited, cwd, errexit, units })
			.is_err()
		{
			self.discard_units(origin);
		}
	}

	/// Let the background work a command started reach its first wait (an
	/// external spawned, a pipe read) before the command reports, so the
	/// caller's next look at the session (`live_external_jobs`) sees what the
	/// command left running. Bounded: a busy background loop never waits.
	///
	/// While a job run `run` started has its program's launch in flight
	/// ([`Shell::unit_launching`]: the host resolving the URLs the program is
	/// spawned with, as for a `REDIS_URL=redis://…` in its environment), it
	/// steps and parks on until no launch is left, for at most
	/// [`SETTLE_LAUNCH_WAIT`] from the first it saw, so the command reports
	/// that job by its program's pid (`UnitInfo::pid`). It waits for nothing
	/// else a job does before its launch. A pid decided after the command
	/// reported is read by the job's token ([`UnitControl::pid`]). The unit
	/// requests that come and the escalations due are served meanwhile, as
	/// while the command ran, a slice at a time, the deadline looked at
	/// after each.
	async fn settle(&mut self, run: RunId) {
		let mut steps = 0;
		let mut deadline = None;
		loop {
			let more = self.serve_units_in_run();
			match self.launch_deadline(run, &mut deadline) {
				Some(at) if Instant::now() >= at => break,
				None if steps >= SETTLE_STEPS => break,
				_ => {},
			}
			self.poll_tools();
			match self.step(Budget::default()) {
				Step::Done { run: done, status } => self.on_done(done, status),
				Step::Call { id, call } => self.on_call(id, call),
				Step::Yield => tokio::task::yield_now().await,
				Step::SuspendReady => {},
				Step::Blocked => {
					let Some(at) = self.launch_deadline(run, &mut deadline) else {
						break;
					};
					if more {
						// Serve the rest first: parking would wait for a bell
						// that rang already.
						tokio::task::yield_now().await;
						continue;
					}
					// The deadline first: wakes that keep coming past it end
					// the wait all the same.
					tokio::select! {
						biased;
						() = tokio::time::sleep_until(at.into()) => break,
						() = self.wait() => {},
					}
					// A park is no step of the background work.
					continue;
				},
				Step::Paused | Step::Idle => break,
			}
			steps += 1;
		}
	}

	/// The end of [`Self::settle`]'s wait while a job run `run` started has
	/// its program's launch in flight: fixed at the first it sees.
	fn launch_deadline(&self, run: RunId, deadline: &mut Option<Instant>) -> Option<Instant> {
		self
			.shell
			.unit_launching(run)
			.then(|| *deadline.get_or_insert_with(|| Instant::now() + SETTLE_LAUNCH_WAIT))
	}

	/// The current records of the variables `names`.
	fn overlay<'n>(&self, names: impl Iterator<Item = &'n BString>) -> Overlay {
		names
			.map(|name| (name.clone(), self.store.record(Key::Var(name.as_bstr())).cloned()))
			.collect()
	}

	/// Put back the variables a run's env overlay replaced, newest first so
	/// a name given twice ends at its original value.
	fn restore_overlay(&mut self, saved: Overlay) {
		for (name, record) in saved.into_iter().rev() {
			let key = Key::Var(name.as_bstr());
			match record {
				// A variable record always fits a variable key.
				Some(record) => drop(self.store.put_out_of_band(key, record)),
				None => self.store.del_out_of_band(key),
			}
		}
	}

	/// A script other than the current command finished: a subshell of a
	/// host callout ([`ToolCalls::on_done`]); nothing else submits scripts.
	fn on_done(&mut self, run: RunId, status: i32) {
		let signal = self.shell.exec_signal(run);
		let usage = self.shell.run_usage(run);
		let refusal = self.shell.exec_refusal(run);
		self.tools.on_done(run, status, signal, usage, refusal);
	}

	/// Start a host callout ([`crate::bash::Resolved::Tool`]).
	fn on_call(&mut self, id: CallId, call: ToolCall) {
		let mut cx = Cx { host: &mut self.host, store: &mut self.store };
		self.tools.on_call(&mut self.shell, &mut cx, id, call);
	}

	/// Let the host callouts in flight make progress (answering the calls
	/// that finished).
	fn poll_tools(&mut self) {
		let mut cx = Cx { host: &mut self.host, store: &mut self.store };
		self.tools.poll(&mut self.shell, &mut cx);
	}

	fn step(&mut self, budget: Budget) -> Step {
		// The source sessions' jobs end here as they ended there.
		self.source_jobs.retain(|job| {
			let Some(&(status, died_of)) = job.end.get() else {
				return true;
			};
			self
				.shell
				.source_job_ended(&mut self.store, job.vpid, status, died_of);
			false
		});
		let step = self
			.shell
			.step(&mut Cx { host: &mut self.host, store: &mut self.store }, budget);
		// Drop the lineages of ended units that nothing can ask for now.
		if std::mem::take(&mut self.host.prune_due) {
			self.host.units.prune(&self.shell.units_of_vprocs());
		}
		step
	}

	/// Suspend until the shell may make progress, a job or cancel request
	/// rings the bell, or a host callout's deadline comes.
	///
	/// The future owns what it waits on, so it does not hold the driver.
	fn wait(&self) -> impl Future<Output = ()> + Send + use<> {
		let ctl = self.shell.control();
		let bell = Arc::clone(&self.bell);
		let now = crate::bash::Host::now_ns(&self.host);
		let limit = self
			.tools
			.next_deadline()
			.map_or(MAX_PARK, |at| Duration::from_nanos(at.saturating_sub(now)).min(MAX_PARK));
		let now = Instant::now();
		let limit = self
			.escalations
			.iter()
			.map(|&(_, at)| at.saturating_duration_since(now))
			.fold(limit, Duration::min);
		async move {
			tokio::select! {
				biased;
				() = poll_fn(|cx| ctl.poll_runnable(cx)) => {},
				() = bell.0.notified() => {},
				() = tokio::time::sleep(limit) => {},
			}
		}
	}

	/// Suspend while there is nothing to run: until a job, a tool worker
	/// or the loss-bound timeout rings.
	fn idle(&self) -> impl Future<Output = ()> + Send + use<> {
		let bell = Arc::clone(&self.bell);
		async move {
			tokio::select! {
				biased;
				() = bell.0.notified() => {},
				() = tokio::time::sleep(MAX_PARK) => {},
			}
		}
	}
}

/// At most `max` of the items queued on `rx` as this is called, in order;
/// the rest, and those sent after, wait for the next call.
fn queued<T>(rx: &flume::Receiver<T>, max: usize) -> impl Iterator<Item = T> + '_ {
	rx.try_iter().take(rx.len().min(max))
}

/// Test support: seeing a session's shell wait on output that a writer thread
/// holds (fd 2 a full pipe on the writer-thread route).
#[cfg(all(test, target_os = "linux"))]
pub(crate) mod held {
	use std::{
		collections::HashSet,
		time::{Duration, Instant},
	};

	/// The tids of this process's writer threads (`obash-write`, the
	/// `BlockingWriter` of [`crate::sys::StdFile`]).
	pub(crate) fn writer_threads() -> HashSet<u32> {
		std::fs::read_dir("/proc/self/task")
			.expect("this process's threads in /proc/self/task")
			.flatten()
			.filter(|task| {
				std::fs::read_to_string(task.path().join("comm"))
					.is_ok_and(|comm| comm.trim() == "obash-write")
			})
			.filter_map(|task| task.file_name().to_str()?.parse().ok())
			.collect()
	}

	/// How many processes have this one as their parent, running or not yet
	/// reaped. A scan that saw no process would count no child, so it must
	/// see this process itself.
	fn children() -> usize {
		let me = std::process::id();
		let (mut seen_me, mut children) = (false, 0);
		for entry in std::fs::read_dir("/proc").expect("/proc").flatten() {
			let Some(pid) = entry
				.file_name()
				.to_str()
				.and_then(|name| name.parse::<u32>().ok())
			else {
				continue;
			};
			let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
				continue;
			};
			// `pid (comm) state ppid ...`; the name may hold spaces.
			let ppid = stat
				.rsplit_once(") ")
				.and_then(|(_, rest)| rest.split(' ').nth(1)?.parse::<u32>().ok());
			seen_me |= pid == me;
			children += usize::from(ppid == Some(me));
		}
		assert!(seen_me, "/proc does not list this process ({me}), so it would show no child");
		children
	}

	/// Each worker's park/unpark count, odd while the worker is parked with
	/// no task to run (`RuntimeMetrics::worker_park_unpark_count`).
	fn parks(runtime: &tokio::runtime::Handle) -> Vec<u64> {
		let metrics = runtime.metrics();
		(0..metrics.num_workers())
			.map(|worker| metrics.worker_park_unpark_count(worker))
			.collect()
	}

	/// `look`'s result once the shell is seen waiting on output a writer
	/// thread holds: a writer thread not in `before` took that output, no
	/// child process runs, and every worker of `runtime` (the session's
	/// driver runs there) is parked before and after `look`, with no park or
	/// unpark between. A shell that waits for that output to be out sleeps
	/// there until the output is out; a shell that does not wait has by then
	/// run what comes next. `Err` names what was seen last once 10 s pass.
	fn once_the_shell_waits<T>(
		runtime: &tokio::runtime::Handle,
		before: &HashSet<u32>,
		mut look: impl FnMut() -> T,
	) -> Result<T, String> {
		let deadline = Instant::now() + Duration::from_secs(10);
		loop {
			let parked = parks(runtime);
			let writer = !writer_threads().is_subset(before);
			let children = children();
			if parked.iter().all(|n| !n.is_multiple_of(2)) && writer && children == 0 {
				let seen = look();
				if parks(runtime) == parked {
					return Ok(seen);
				}
			}
			if Instant::now() >= deadline {
				return Err(format!(
					"the shell was never seen waiting on its held output within 10 s: worker \
					 park/unpark counts {parked:?} (odd: parked), a new writer thread: {writer}, \
					 {children} child processes"
				));
			}
			std::thread::sleep(Duration::from_millis(1));
		}
	}

	/// How long the shell must still be waiting once it is first seen
	/// waiting. The held output stays held all that time, so a shell that
	/// waits for it sleeps through it; a wait that gives up after a shorter
	/// bound, or a park on something other than the held output, has run
	/// what comes next by then. 2 s is the hold these tests had before they
	/// waited for the event: their input, not a value the shell computes.
	pub(crate) const STILL_WAITING: Duration = Duration::from_secs(2);

	/// `look`'s result once the shell is first seen waiting on output a
	/// writer thread holds ([`once_the_shell_waits`]), and again
	/// [`STILL_WAITING`] later, with that output still held: `[first,
	/// later]`. `Err` names what was seen last if the shell is never seen
	/// waiting within 10 s.
	pub(crate) fn while_the_shell_waits<T>(
		runtime: &tokio::runtime::Handle,
		before: &HashSet<u32>,
		mut look: impl FnMut() -> T,
	) -> Result<[T; 2], String> {
		let first = once_the_shell_waits(runtime, before, &mut look)?;
		std::thread::sleep(STILL_WAITING);
		Ok([first, look()])
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::{io, io::Read, os::unix::ffi::OsStrExt};

	use super::*;
	use crate::sys::StdFs;

	fn session() -> Session {
		let env = std::env::vars_os()
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		let cwd = std::env::current_dir().unwrap();
		Session::new(SessionConfig {
			env,
			cwd: BString::from(cwd.as_os_str().as_bytes()),
			fs: Box::new(StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			extras: None,
			output_decoding: None,
			term_grace: crate::host::TERM_GRACE,
		})
		.unwrap()
	}

	/// A command's outcome and its stdout and stderr, read through pipes on
	/// threads (the pipes are drained while the command runs).
	struct Captured {
		outcome: RunOutcome,
		stdout:  String,
		stderr:  String,
	}

	async fn capture(session: &mut Session, options: RunOptions) -> Captured {
		let (out_r, out_w) = io::pipe().unwrap();
		let (err_r, err_w) = io::pipe().unwrap();
		let drain = |mut r: io::PipeReader| {
			std::thread::spawn(move || {
				let mut s = String::new();
				r.read_to_string(&mut s).unwrap();
				s
			})
		};
		let (out, err) = (drain(out_r), drain(err_r));
		let stdout = std::fs::File::from(std::os::fd::OwnedFd::from(out_w));
		let stderr = if options.text_capture {
			drop(err_w);
			stdout.try_clone().unwrap()
		} else {
			std::fs::File::from(std::os::fd::OwnedFd::from(err_w))
		};
		let stdio = RunStdio {
			stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
			stdout: Some(stdout),
			stderr: Some(stderr),
		};
		let outcome = session
			.run_with(options, stdio, CancellationToken::new())
			.await
			.unwrap();
		Captured { outcome, stdout: out.join().unwrap(), stderr: err.join().unwrap() }
	}

	async fn sh(session: &mut Session, command: &str) -> Captured {
		capture(session, RunOptions::new(command)).await
	}

	fn observed(command: impl Into<String>) -> RunOptions {
		RunOptions { observe_units: true, text_capture: true, ..RunOptions::new(command) }
	}

	fn listener(u: &UnitControl) -> flume::Receiver<crate::units::UnitEvent> {
		let (tx, rx) = flume::unbounded();
		u.set_listener(Some(Arc::new(move |event| {
			let _ = tx.send(event);
		})));
		rx
	}

	async fn settled(
		rx: &flume::Receiver<crate::units::UnitEvent>,
	) -> (JobToken, UnitExit, Vec<UnitInfo>) {
		let event = tokio::time::timeout(Duration::from_secs(5), rx.recv_async())
			.await
			.unwrap()
			.unwrap();
		let crate::units::UnitEvent::Settled { token, exit, children } = event else {
			panic!("unexpected output event")
		};
		(token, exit, children)
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn separate_units_report_compound_status_and_keep_output_after_boundary() {
		let dir = tempfile::tempdir().unwrap();
		let gate = dir.path().join("go");
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let result = capture(
			&mut s,
			observed(format!(
				"g='{}'; (until [[ -e $g ]]; do sleep 0.01; done; printf 'one\\n'; exit 7) & (until \
				 [[ -e $g ]]; do sleep 0.01; done; sleep 0.01 && /usr/bin/false) &",
				gate.display()
			)),
		)
		.await;
		let [a, b]: [UnitInfo; 2] = result.outcome.units.try_into().unwrap();
		assert_ne!(a.token, b.token);
		assert!(a.pid.is_none() && b.pid.is_none());
		assert_eq!((a.number, b.number), (Some(1), Some(2)));
		std::fs::write(&gate, []).unwrap();
		let mut exits = std::collections::BTreeMap::new();
		for _ in 0..2 {
			let (token, exit, children) = settled(&rx).await;
			assert!(children.is_empty());
			assert_eq!(u.exit(token), Some(exit.clone()));
			exits.insert(token, exit.status);
		}
		assert_eq!((exits[&a.token], exits[&b.token]), (Some(7), Some(1)));
		let streams = u.streams(a.token).unwrap();
		let lines = tokio::time::timeout(Duration::from_secs(3), async {
			loop {
				let lines = streams.read_lines(0, 1, 4, false, 256).unwrap();
				if !lines.open {
					break lines;
				}
				tokio::task::yield_now().await;
			}
		})
		.await
		.unwrap();
		assert_eq!(lines.lines, ["one"]);
		u.release(a.token);
		assert!(u.exit(a.token).is_none());
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn cancel_disowned_nohup_during_another_run_leaves_its_sibling() {
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let result =
			capture(&mut s, observed("nohup /bin/sleep 15 & x=$!; disown; /bin/sleep 15 & y=$!"))
				.await;
		let [removed, sibling]: [UnitInfo; 2] = result.outcome.units.try_into().unwrap();
		assert!(removed.pid.is_some() && removed.detached);
		assert!(sibling.pid.is_some() && !sibling.detached);
		let ctl = async {
			assert!(u.cancel(removed.token));
			let (token, exit, _) = settled(&rx).await;
			assert_eq!(token, removed.token);
			assert_eq!(exit.kind, crate::units::UnitExitKind::Cancelled);
			assert!(u.exit(sibling.token).is_none());
			assert!(!u.cancel(token));
			assert!(u.cancel(sibling.token));
		};
		// This waits inside the same shell until the controls take effect.
		let (result, ()) = tokio::join!(sh(&mut s, "wait \"$y\""), ctl);
		assert!(result.outcome.status > 128);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn cancelled_root_stops_nohup_without_publishing() {
		let mut s = session();
		let rx = listener(&s.units());
		let dir = tempfile::tempdir().unwrap();
		let started = dir.path().join("pid");
		let cancel = CancellationToken::new();
		let options =
			observed(format!("nohup /bin/sleep 15 & echo $! > '{}'; wait", started.display()));
		let stop = async {
			loop {
				if let Ok(text) = std::fs::read_to_string(&started)
					&& let Ok(pid) = text.trim().parse::<i32>()
				{
					cancel.cancel();
					return pid;
				}
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		};
		let (result, pid) = tokio::time::timeout(Duration::from_secs(5), async {
			tokio::join!(s.run_with(options, RunStdio::default(), cancel.clone()), stop)
		})
		.await
		.unwrap();
		let outcome = result.unwrap();
		assert!(outcome.cancelled && outcome.units.is_empty());
		tokio::time::timeout(Duration::from_secs(4), async {
			while alive(pid) {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.unwrap();
		assert!(rx.try_recv().is_err(), "no unreported unit event escapes the cancelled run");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn only_surviving_units_cross_the_boundary() {
		let mut s = session();
		let rx = listener(&s.units());
		for command in ["(exit 9) & wait $!", "while :; do :; done & kill $!"] {
			let result = capture(&mut s, observed(command)).await;
			assert!(result.outcome.units.is_empty(), "{command}");
		}
		assert!(rx.try_recv().is_err());
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn limit_refuses_before_side_effects_and_preserves_last_pid() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let marker = dir.path().join("refused");
		let result = capture(&mut s, RunOptions {
			unit_limit: Some(1),
			..observed(format!(
				"while :; do sleep 1; done & first=$!; (echo leaked > '{}') & printf '\\n%s %s %s\\n' \
				 \"$?\" \"$first\" \"$!\"",
				marker.display()
			))
		})
		.await;
		let [job]: [UnitInfo; 1] = result.outcome.units.try_into().unwrap();
		assert!(!marker.exists());
		assert!(
			result
				.stdout
				.contains("omp: background job limit reached (1)")
		);
		let fields: Vec<_> = result
			.stdout
			.lines()
			.last()
			.unwrap()
			.split_whitespace()
			.collect();
		assert_eq!(fields[0], "1");
		assert_eq!(fields[1], fields[2]);
		assert!(s.units().cancel(job.token));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pipes_and_appends_opened_after_the_run_belong_to_the_unit() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("log"), b"preexisting\n").unwrap();
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let root = Arc::new(PipeTaps::new());
		let result = capture(&mut s, RunOptions {
			cwd: Some(BString::from(dir.path().as_os_str().as_bytes())),
			pipe_tap: Some(root.clone()),
			..observed("(until [[ -e go ]]; do sleep 0.01; done; printf 'new\\n' | cat >> log) &")
		})
		.await;
		let [job]: [UnitInfo; 1] = result.outcome.units.try_into().unwrap();
		std::fs::write(dir.path().join("go"), []).unwrap();
		let (_, exit, _) = settled(&rx).await;
		assert_eq!(exit.status, Some(0));
		assert!(root.list().is_empty());
		let streams = u.streams(job.token).unwrap();
		let snapshot = streams.scan();
		for kind in [crate::taps::StreamKind::Pipe, crate::taps::StreamKind::File] {
			let stream = snapshot.iter().find(|s| s.kind == kind).unwrap();
			let lines = streams.read_lines(stream.id, 1, 10, false, 128).unwrap();
			assert_eq!(lines.lines, ["new"]);
		}
	}

	/// A job that outlives the run that started it has all its output readable
	/// once it settles, including that of a nested job it waited for, also one
	/// that sent its output elsewhere before it exited: its pump ends then,
	/// and a reap reads an ended pump as settled.
	#[tokio::test(flavor = "multi_thread")]
	async fn settled_job_output_is_complete_after_its_run_ended() {
		settled_job_output_is_complete(100).await;
	}

	/// The same with each pipe's writer thread late ([`on_late_writers`]):
	/// what the nested job's pump passed on into the job's pipe is there
	/// before the job's own flush counts that pipe.
	#[test]
	fn settled_job_output_is_complete_when_writes_lag() {
		on_late_writers(
			concat!(module_path!(), "::settled_job_output_is_complete_when_writes_lag"),
			|| on_runtime(settled_job_output_is_complete(20)),
		);
	}

	async fn settled_job_output_is_complete(rounds: u32) {
		let dir = tempfile::tempdir().unwrap();
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let start = Instant::now();
		for round in 0..rounds {
			for (shape, nested) in
				[("waits", "(seq 1 300)"), ("closes", "(seq 1 300; exec >/dev/null 2>&1)")]
			{
				let gate = dir.path().join(format!("{round}-{shape}"));
				let wait = format!("until [[ -e '{}' ]]; do sleep 0.001; done", gate.display());
				let result =
					capture(&mut s, observed(format!("({wait}; {nested} & seq 1 300; wait) &"))).await;
				assert_eq!(result.outcome.units.len(), 1, "round {round} {shape}");
				std::fs::write(&gate, []).unwrap();
				let job = result.outcome.units[0].token;
				let (token, ..) = settled(&rx).await;
				assert_eq!(token, job, "round {round} {shape}");
				let lines = u
					.streams(job)
					.unwrap()
					.read_lines(0, 1, 1, true, 256)
					.unwrap();
				assert_eq!(
					(lines.total, lines.lines),
					(600, vec!["300".to_owned()]),
					"round {round} {shape}"
				);
				u.release(job);
			}
		}
		// A flush whose wake is lost waits out `MAX_PARK`, a second each job.
		assert!(start.elapsed() < MAX_PARK * rounds, "settling stalled");
	}

	/// How late each writer thread is with each chunk under
	/// [`on_late_writers`]: far longer than the engine takes to reap a job
	/// and run on.
	const WRITE_LAG: Duration = Duration::from_millis(20);

	/// Runs `body` on the writer-thread route that every Darwin pipe takes (on
	/// Linux in a child process of its own,
	/// [`crate::sys::in_blocking_writer_process`]), with each writer thread
	/// [`WRITE_LAG`] late before every chunk. Under `cargo test` on macOS the
	/// tests beside it in the process are slowed too. It fails when no chunk
	/// was late: then nothing took the route this checks.
	fn on_late_writers(test: &str, body: impl FnOnce()) {
		let late = || {
			let lag = crate::sys::lag_writers(WRITE_LAG);
			let start = Instant::now();
			body();
			assert!(
				lag.writes() > 0,
				"no chunk was written late: no write took the writer-thread route (body took {} ms)",
				start.elapsed().as_millis()
			);
		};
		#[cfg(target_os = "linux")]
		crate::sys::in_blocking_writer_process(test, late);
		#[cfg(not(target_os = "linux"))]
		{
			let _ = test;
			late();
		}
	}

	fn on_runtime<F: Future>(work: F) -> F::Output {
		tokio::runtime::Builder::new_multi_thread()
			.enable_all()
			.build()
			.unwrap()
			.block_on(work)
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn settling_parent_publishes_live_nested_command_once() {
		let dir = tempfile::tempdir().unwrap();
		let gate = dir.path().join("parent");
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let result = capture(
			&mut s,
			observed(format!(
				"(while :; do sleep 1; done & until [[ -e '{}' ]]; do sleep 0.01; done; exit 3) &",
				gate.display()
			)),
		)
		.await;
		let [parent]: [UnitInfo; 1] = result.outcome.units.try_into().unwrap();
		std::fs::write(gate, []).unwrap();
		let (token, exit, children) = settled(&rx).await;
		assert_eq!((token, exit.status), (parent.token, Some(3)));
		let [child]: [UnitInfo; 1] = children.try_into().unwrap();
		assert_eq!(child.parent, Some(parent.token));
		assert!(u.cancel(child.token));
		let (ended, _, more) = settled(&rx).await;
		assert_eq!(ended, child.token);
		assert!(more.is_empty());
	}

	fn alive(pid: i32) -> bool {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	}

	/// A provider over the host filesystem whose URLs alias nothing and that
	/// answers once the test opens `gate`: a spawn that names one of its URLs
	/// awaits that.
	#[derive(Debug)]
	struct GatedUrls {
		/// A lookup reached the gate.
		entered: tokio::sync::Notify,
		/// Grants no permit: closing it lets every lookup through.
		gate:    tokio::sync::Semaphore,
	}

	#[async_trait::async_trait]
	impl omp_vfs::FileSystem for GatedUrls {
		fn is_native_local(&self, path: &std::path::Path) -> bool {
			!omp_vfs::is_virtual_path(path)
		}

		async fn backing_path(
			&self,
			_path: &std::path::Path,
		) -> io::Result<Option<std::path::PathBuf>> {
			self.entered.notify_one();
			let _closed = self.gate.acquire().await;
			Ok(None)
		}

		async fn open(
			&self,
			_path: &std::path::Path,
			_options: &omp_vfs::OpenOptions,
		) -> io::Result<omp_vfs::File> {
			Err(io::ErrorKind::NotFound.into())
		}

		async fn metadata(&self, _path: &std::path::Path) -> io::Result<omp_vfs::Metadata> {
			Err(io::ErrorKind::NotFound.into())
		}

		async fn read_dir(&self, _path: &std::path::Path) -> io::Result<omp_vfs::ReadDir> {
			Err(io::ErrorKind::NotFound.into())
		}
	}

	/// A session whose whole environment is one URL, `ROW_URL`, over a
	/// [`GatedUrls`] whose gate is shut.
	fn gated_session() -> (Session, Arc<GatedUrls>) {
		let urls = Arc::new(GatedUrls {
			entered: tokio::sync::Notify::new(),
			gate:    tokio::sync::Semaphore::new(0),
		});
		let runtime = tokio::runtime::Handle::current();
		let vfs = crate::vfs::VfsFs::new(omp_vfs::Fs::new(urls.clone()), runtime.clone());
		let cwd = std::env::current_dir().unwrap();
		let session = Session::new(SessionConfig {
			env: std::iter::once((BString::from("ROW_URL"), BString::from("redis://127.0.0.1:6379")))
				.collect(),
			cwd: BString::from(cwd.as_os_str().as_bytes()),
			fs: Box::new(vfs.clone()),
			vfs: Some(vfs),
			runtime,
			extras: None,
			output_decoding: None,
			term_grace: crate::host::TERM_GRACE,
		})
		.unwrap();
		(session, urls)
	}

	/// How unit `token` is known by pid once it is no longer deciding, or
	/// `Deciding` still after 5 s.
	async fn decided(u: &UnitControl, token: JobToken) -> Option<crate::units::UnitPid> {
		tokio::time::timeout(Duration::from_secs(5), async {
			loop {
				match u.pid(token) {
					Some(crate::units::UnitPid::Deciding) => {
						tokio::time::sleep(Duration::from_millis(5)).await;
					},
					known => break known,
				}
			}
		})
		.await
		.unwrap_or(Some(crate::units::UnitPid::Deciding))
	}

	/// Cancel each of `jobs`, wait for it to settle, then for every program
	/// it started to be gone (reaped, [`units_gone`]): a job can settle
	/// before its programs are gone (a `nohup` program outlives the TERM that
	/// ends its job's shell). No program a test started outlives it, whatever
	/// it asserts next.
	async fn reap(
		u: &UnitControl,
		children: &Children,
		rx: &flume::Receiver<crate::units::UnitEvent>,
		jobs: &[UnitInfo],
	) {
		for job in jobs {
			if u.cancel(job.token) {
				let (ended, ..) = settled(rx).await;
				assert_eq!(ended, job.token, "another unit settled first");
			}
		}
		let tokens: Vec<_> = jobs.iter().map(|job| job.token).collect();
		assert!(
			units_gone(children, &tokens, TERM_GRACE + Duration::from_secs(5)).await,
			"a program of {tokens:?} outlived the cancel"
		);
	}

	/// A drain takes at most `UNIT_BATCH` of what was queued as it started:
	/// a sender that refills the queue as each item is handled cannot keep
	/// it going, and a queue of many requests is served in slices, between
	/// which the driver looks at its deadline and its escalations.
	#[test]
	fn a_drain_takes_a_slice_of_what_was_queued() {
		let (tx, rx) = flume::unbounded();
		for i in 0..3 * UNIT_BATCH {
			tx.send(i).unwrap();
		}
		let mut handled = 0;
		for item in queued(&rx, UNIT_BATCH) {
			handled += 1;
			assert!(handled <= 10 * UNIT_BATCH, "the drain takes what was sent during it");
			tx.send(item).unwrap();
		}
		assert_eq!(handled, UNIT_BATCH, "the drain is not one slice");
		assert_eq!(rx.len(), 3 * UNIT_BATCH, "what was sent during the drain waits for the next");
	}

	/// A released job is no longer observed: its token reads no pid, also
	/// while its program runs on.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_released_job_reads_no_pid() {
		use crate::units::UnitPid;
		let (mut s, urls) = gated_session();
		urls.gate.close();
		let u = s.units();
		let children = s.children();
		let jobs = capture(&mut s, observed("/bin/sleep 30 >/dev/null 2>&1 &"))
			.await
			.outcome
			.units;
		let [job]: [_; 1] = jobs.try_into().unwrap();
		let known = decided(&u, job.token).await;
		u.release(job.token);
		let released = u.pid(job.token);
		let running = u.live(job.token);
		// Through the job table, which still holds the job.
		sh(&mut s, "kill -KILL %1; wait %1").await;
		let gone = units_gone(&children, &[job.token], Duration::from_secs(5)).await;
		assert!(matches!(known, Some(UnitPid::Program(_))), "{known:?}");
		assert!(running, "the program ended before the release");
		assert_eq!(released, None, "the released job reads {released:?}");
		assert!(gone, "the program outlived its kill");
	}

	/// A cancel settles a job once its shell is done with its programs,
	/// which can be before they are gone: the TERM ends the job's shell, and
	/// its program that ignores TERM runs on to the KILL after the grace.
	/// [`units_gone`] waits for that program to be reaped: it is a wait for
	/// the processes, not for the settle or for the shell to let go of them.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_cancelled_job_is_gone_once_its_programs_are_reaped() {
		let dir = tempfile::tempdir().unwrap();
		let ready = dir.path().join("ready");
		let (mut s, urls) = gated_session();
		urls.gate.close();
		let u = s.units();
		let children = s.children();
		let rx = listener(&u);
		let command = format!(
			"{{ /bin/sh -c 'trap \"\" TERM; echo $$ >\"$1.tmp\"; mv \"$1.tmp\" \"$1\"; exec \
			 /bin/sleep 30' sh '{}'; }} >/dev/null 2>&1 &",
			ready.display()
		);
		let jobs = capture(&mut s, observed(command)).await.outcome.units;
		let tokens: Vec<_> = jobs.iter().map(|job| job.token).collect();
		// The program writes its pid once its trap is set; the file appears
		// whole (`mv`).
		let pid = tokio::time::timeout(Duration::from_secs(5), async {
			loop {
				if let Ok(pid) = std::fs::read_to_string(&ready) {
					break pid.trim().parse::<i32>().ok();
				}
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.ok()
		.flatten();
		let mut ended = Vec::new();
		for job in &jobs {
			if u.cancel(job.token) {
				ended.push(settled(&rx).await.0);
			}
		}
		let early = units_gone(&children, &tokens, Duration::from_millis(200)).await;
		let ran = pid.is_some_and(alive);
		let start = Instant::now();
		let gone = units_gone(&children, &tokens, TERM_GRACE + Duration::from_secs(5)).await;
		let waited = start.elapsed();
		let after = pid.is_some_and(alive);
		assert!(pid.is_some(), "the program never wrote its pid");
		assert_eq!(ended, tokens, "the cancel did not settle the job");
		assert!(ran, "the program did not outlive the settle");
		assert!(!early, "the job read as gone while its program ran");
		assert!(gone, "the program was not reaped {waited:?} after the settle");
		assert!(!after, "the job read as gone while its program was not reaped");
	}

	/// Queue `4 * UNIT_BATCH` requests that change nothing (releases of
	/// tokens no unit holds), then the cancel of `target`, which the driver
	/// reaches only after the slices before it.
	fn flood(u: &UnitControl, target: JobToken) {
		for i in 0..4 * UNIT_BATCH as u64 {
			u.release(JobToken(u64::MAX - i));
		}
		assert!(u.cancel(target), "the cancel was not sent");
	}

	/// The FIFO `dir/name`.
	fn fifo(dir: &tempfile::TempDir, name: &str) -> std::path::PathBuf {
		let path = dir.path().join(name);
		let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
		// SAFETY: `c_path` is a NUL-terminated string that outlives the call.
		assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0, "mkfifo");
		path
	}

	/// Writes a line to the FIFO at `path` through a descriptor that also
	/// reads: the open does not wait for the reader, and the line waits in
	/// the FIFO for it while the returned descriptor stays open.
	fn release(path: &std::path::Path) -> std::fs::File {
		let mut end = std::fs::File::options()
			.read(true)
			.write(true)
			.open(path)
			.unwrap();
		io::Write::write_all(&mut end, b"go\n").unwrap();
		end
	}

	/// Whether unit `token` settles within `bound`; what else comes on `rx`
	/// is skipped.
	async fn settles_within(
		rx: &flume::Receiver<crate::units::UnitEvent>,
		token: JobToken,
		bound: Duration,
	) -> bool {
		tokio::time::timeout(bound, async {
			while let Ok(event) = rx.recv_async().await {
				if matches!(event, crate::units::UnitEvent::Settled { token: t, .. } if t == token) {
					return true;
				}
			}
			false
		})
		.await
		.unwrap_or(false)
	}

	/// A cancel queued behind several slices of requests is served while a
	/// command runs, slice after slice: the driver parks only once the queue
	/// is empty, as the bell of the requests left rang already (a park there
	/// waits `MAX_PARK` a slice). Served: the job settles, as its shell ends
	/// by the TERM. The job is compound, so that is not its program's end,
	/// which a slow disk can hold back for seconds after the TERM: a program
	/// that just started can be in an uninterruptible wait on the disk,
	/// which no signal ends.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_cancel_behind_many_requests_is_served_while_a_command_runs() {
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let children = s.children();
		let jobs = capture(&mut s, observed("{ :; /bin/sleep 30; } >/dev/null 2>&1 &"))
			.await
			.outcome
			.units;
		let [job]: [_; 1] = jobs.try_into().unwrap();
		let flooded = async {
			// The next command runs once the session lists its externals.
			let running = tokio::time::timeout(Duration::from_secs(5), async {
				while children.pids().is_empty() {
					tokio::time::sleep(Duration::from_millis(5)).await;
				}
			})
			.await
			.is_ok();
			flood(&u, job.token);
			let start = Instant::now();
			let served = settles_within(&rx, job.token, Duration::from_millis(1500)).await;
			(running, served, start.elapsed())
		};
		let (_, (running, served, waited)) = tokio::join!(sh(&mut s, "/bin/sleep 4"), flooded);
		u.cancel(job.token);
		let cleaned = units_gone(&children, &[job.token], TERM_GRACE + Duration::from_secs(5)).await;
		assert!(running, "the command did not start");
		assert!(served, "the cancel was not served within {waited:?} while the command ran");
		assert!(cleaned, "the job outlived its cancel");
	}

	/// As above while a command settles: the wait for a job's launch serves
	/// the requests that come slice after slice, and parks only once none
	/// are left. A cancel served only once that wait ran out
	/// (`SETTLE_LAUNCH_WAIT`) is late.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_cancel_behind_many_requests_is_served_while_a_command_settles() {
		let (mut s, urls) = gated_session();
		let u = s.units();
		let rx = listener(&u);
		let children = s.children();
		// A compound job, as above, whose program's spawn names no URL: it
		// starts at once.
		let jobs = capture(&mut s, observed("{ unset ROW_URL; /bin/sleep 30; } >/dev/null 2>&1 &"))
			.await
			.outcome
			.units;
		let [target]: [_; 1] = jobs.try_into().unwrap();
		let flooded = async {
			// The next command settles: its job's launch waits at the gate.
			let entered = tokio::time::timeout(Duration::from_secs(5), urls.entered.notified())
				.await
				.is_ok();
			flood(&u, target.token);
			let start = Instant::now();
			let served = settles_within(&rx, target.token, SETTLE_LAUNCH_WAIT * 3 / 4).await;
			(entered, served, start.elapsed())
		};
		let (settling, (entered, served, waited)) = tokio::join!(
			capture(
				&mut s,
				observed("ROW_OWN_URL=redis://127.0.0.1:6380 /bin/sleep 30 >/dev/null 2>&1 &")
			),
			flooded
		);
		urls.gate.close();
		let mut tokens = vec![target.token];
		tokens.extend(settling.outcome.units.iter().map(|job| job.token));
		for &token in &tokens {
			u.cancel(token);
		}
		let cleaned = units_gone(&children, &tokens, TERM_GRACE + Duration::from_secs(5)).await;
		assert!(entered, "the launch never reached the gate");
		assert!(served, "the cancel was not served within {waited:?} while the command settled");
		assert!(cleaned, "a job outlived its cancel");
	}

	/// A job's work is also what its nested jobs run once it ended: a
	/// nested job that outlives its job stays in that job's wait while it
	/// runs shell code and while its program runs, although its record's
	/// parent moves out as its job ends.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_nested_job_that_outlives_its_job_is_still_its_work() {
		let dir = tempfile::tempdir().unwrap();
		let (gate, hold) = (fifo(&dir, "gate"), fifo(&dir, "hold"));
		let mut s = session();
		let u = s.units();
		let children = s.children();
		let rx = listener(&u);
		// The nested job waits in the open of `gate`, in shell code. The job
		// waits in the open of `hold` until the command returned: a job that
		// ended before that is not reported, and its nested job is reported
		// in its place.
		let command = format!(
			"( ( read -r x <'{}'; /bin/sleep 30 ) & read -r y <'{}' ) >/dev/null 2>&1 &",
			gate.display(),
			hold.display()
		);
		let jobs = capture(&mut s, observed(command)).await.outcome.units;
		let [job]: [_; 1] = jobs.try_into().unwrap();
		let _held = release(&hold);
		let (ended, _, nested) = settled(&rx).await;
		let [nested]: [UnitInfo; 1] = nested.try_into().unwrap();
		let in_shell = units_gone(&children, &[job.token], Duration::from_millis(100)).await;
		let _released = release(&gate);
		let spawned = tokio::time::timeout(Duration::from_secs(5), async {
			while !children
				.held()
				.iter()
				.any(|&(_, _, unit)| unit == Some(nested.token))
			{
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.is_ok();
		let in_program = units_gone(&children, &[job.token], Duration::from_millis(100)).await;
		u.cancel(nested.token);
		let gone = units_gone(&children, &[job.token], TERM_GRACE + Duration::from_secs(5)).await;
		assert_eq!(ended, job.token, "another unit settled first");
		assert!(!in_shell, "the job read as gone while its nested job ran shell code");
		assert!(spawned, "the nested job's program never started");
		assert!(!in_program, "the job read as gone while its nested job's program ran");
		assert!(gone, "the nested job outlived its cancel");
	}

	/// A launch in flight counts as its job's work: a program whose spawn
	/// waits for its URLs can start after the job that launched it ended.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_launch_in_flight_counts_as_its_jobs_work() {
		let dir = tempfile::tempdir().unwrap();
		let hold = fifo(&dir, "hold");
		let (mut s, urls) = gated_session();
		let u = s.units();
		let children = s.children();
		let rx = listener(&u);
		// The process substitution's spawn names `ROW_URL`: it waits at the
		// gate, and the job does not wait for it. The job waits in the open
		// of `hold` until the command returned: a job that ended before that
		// is not reported.
		let command =
			format!("{{ : <(/bin/sleep 1); read -r y <'{}'; }} >/dev/null 2>&1 &", hold.display());
		let jobs = capture(&mut s, observed(command)).await.outcome.units;
		let [job]: [_; 1] = jobs.try_into().unwrap();
		let entered = tokio::time::timeout(Duration::from_secs(5), urls.entered.notified())
			.await
			.is_ok();
		let _held = release(&hold);
		let (ended, ..) = settled(&rx).await;
		let early = units_gone(&children, &[job.token], Duration::from_millis(100)).await;
		urls.gate.close();
		let gone = units_gone(&children, &[job.token], Duration::from_secs(5)).await;
		assert!(entered, "the launch never reached the gate");
		assert_eq!(ended, job.token, "another unit settled first");
		assert!(!early, "the job read as gone while its launch was in flight");
		assert!(gone, "the launched program was not reaped");
	}

	/// A nested job's lineage is kept while something can still ask for it,
	/// not for the session: a job that starts and waits for one nested job
	/// at a time keeps no lineage of the nested jobs that ended.
	#[tokio::test(flavor = "multi_thread")]
	async fn nested_jobs_that_ended_leave_no_lineage_behind() {
		let dir = tempfile::tempdir().unwrap();
		let (hold, done) = (fifo(&dir, "hold"), fifo(&dir, "done"));
		let mark = dir.path().join("mark");
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		// The job waits in the open of `hold` until the command returned (a
		// job that ends before that is not reported), runs 40 nested jobs one
		// at a time, makes `mark`, and waits in the open of `done`.
		let command = format!(
			"{{ read -r x <'{}'; i=0; while [ $i -lt 40 ]; do {{ :; }} & wait; i=$((i + 1)); done; : \
			 >'{}'; read -r y <'{}'; }} >/dev/null 2>&1 &",
			hold.display(),
			mark.display(),
			done.display()
		);
		let jobs = capture(&mut s, observed(command)).await.outcome.units;
		let [job]: [_; 1] = jobs.try_into().unwrap();
		let _held = release(&hold);
		let looped = tokio::time::timeout(Duration::from_secs(20), async {
			while !mark.exists() {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.is_ok();
		// The driver prunes after each shell step, and the mark can show
		// while the step that made it still runs: the entries go once it
		// ended, as the job waits in the open of `done`.
		let pruned = tokio::time::timeout(Duration::from_secs(30), async {
			while u.units.ancestry_len() > 1 {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.is_ok();
		let kept = u.units.ancestry_len();
		let _done = release(&done);
		let ended = settles_within(&rx, job.token, Duration::from_secs(5)).await;
		assert!(looped, "the job did not run its nested jobs");
		assert!(pruned, "{kept} lineages kept for 40 nested jobs that ended");
		assert!(ended, "the job did not end");
	}

	/// A spawn is counted until its own process is gone, by an id of its own:
	/// a pid the OS reused names two spawns, and the end of the first leaves
	/// the second counted.
	#[test]
	fn the_end_of_a_spawn_leaves_a_spawn_of_its_reused_pid_counted() {
		let children = Children::new(Units::default());
		let lineage = |unit| Lineage { unit: Some(unit), ..Lineage::default() };
		let (z, a, b) = (JobToken(1), JobToken(2), JobToken(3));
		let z_gone = children.spawned(200, lineage(z)).unwrap();
		let a_gone = children.spawned(100, lineage(a)).unwrap();
		let _b_gone = children.spawned(100, lineage(b)).unwrap();
		z_gone();
		a_gone();
		assert!(!children.run_in(&[z]), "a spawn that is gone is counted");
		assert!(!children.run_in(&[a]), "the first spawn of the reused pid is counted");
		assert!(children.run_in(&[b]), "the end of the first spawn ended the second");
	}

	/// A lone background program whose spawn names a URL (an environment
	/// value such as `REDIS_URL=redis://…`: the session's, the command's own,
	/// or one `nohup` passes on) launches once the host has resolved the
	/// URL. A launch that ends within the command's wait for it
	/// (`SETTLE_LAUNCH_WAIT`) has the command report the job by its
	/// program's pid, which an adoption of the pid (`service start pid=N`)
	/// needs.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_background_program_spawned_with_a_url_is_reported_by_its_pid() {
		use crate::units::UnitPid;
		for command in [
			"/bin/sleep 120 >/dev/null 2>&1 &",
			"unset ROW_URL; ROW_OWN_URL=redis://127.0.0.1:6380 /bin/sleep 120 >/dev/null 2>&1 &",
			"nohup /bin/sleep 120 >/dev/null 2>&1 &",
		] {
			let (mut s, urls) = gated_session();
			let u = s.units();
			let rx = listener(&u);
			// The gate opens a while after the spawn reached it: after the
			// command's own end, well within the wait for the launch.
			let opener = tokio::spawn({
				let urls = Arc::clone(&urls);
				async move {
					urls.entered.notified().await;
					tokio::time::sleep(Duration::from_millis(100)).await;
					urls.gate.close();
				}
			});
			let jobs = capture(&mut s, observed(command)).await.outcome.units;
			let looked_up = tokio::time::timeout(Duration::from_secs(5), opener).await;
			let seen: Vec<_> = jobs
				.iter()
				.map(|job| {
					let live = job
						.pid
						.is_some_and(|pid| alive(i32::try_from(pid).unwrap()));
					(job.pid, u.pid(job.token), live)
				})
				.collect();
			reap(&u, &s.children(), &rx, &jobs).await;
			assert!(matches!(looked_up, Ok(Ok(()))), "{command}: the spawn never looked up its URL");
			let [(pid, now, live)]: [_; 1] = seen.try_into().unwrap();
			let pid = pid.unwrap_or_else(|| panic!("{command}: the job has no pid"));
			assert!(live, "{command}: pid {pid}");
			assert_eq!(now, Some(UnitPid::Program(pid)), "{command}");
		}
	}

	/// A job reported before its program's launch ended (the host still
	/// resolving the URL the program is spawned with when the command's wait
	/// for it ran out) is pending, not known by its virtual pid, and its
	/// token reads the program's pid once the launch ends. Later commands do
	/// not wait on that launch.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_pid_decided_after_its_job_was_reported_is_read_by_its_token() {
		use crate::units::UnitPid;
		let (mut s, urls) = gated_session();
		let u = s.units();
		let rx = listener(&u);
		let start = Instant::now();
		let jobs = capture(&mut s, observed("/bin/sleep 120 >/dev/null 2>&1 &"))
			.await
			.outcome
			.units;
		let waited = start.elapsed();
		let pending: Vec<_> = jobs.iter().map(|job| (job.pid, u.pid(job.token))).collect();
		let start = Instant::now();
		sh(&mut s, "true").await;
		let later = start.elapsed();
		urls.gate.close();
		let mut known = Vec::new();
		for job in &jobs {
			let pid = decided(&u, job.token).await;
			let live =
				matches!(pid, Some(UnitPid::Program(pid)) if alive(i32::try_from(pid).unwrap()));
			known.push((pid, live));
		}
		reap(&u, &s.children(), &rx, &jobs).await;
		let [(reported, pending)]: [_; 1] = pending.try_into().unwrap();
		assert_eq!(reported, None, "the job was reported before its launch ended");
		assert_eq!(pending, Some(UnitPid::Deciding));
		assert!(
			waited < SETTLE_LAUNCH_WAIT + Duration::from_secs(2),
			"the command waited {waited:?}"
		);
		assert!(later < SETTLE_LAUNCH_WAIT / 2, "a later command waited {later:?} on that launch");
		let [(pid, live)]: [_; 1] = known.try_into().unwrap();
		assert!(matches!(pid, Some(UnitPid::Program(_))) && live, "{pid:?}");
	}

	/// A compound job is known by its virtual pid, at once or once its lone
	/// command runs another program first: it is not left pending, so an
	/// adoption of a pid of one of its programs is refused, not awaited.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_compound_job_is_known_by_its_virtual_pid() {
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		for command in [
			"{ /bin/sleep 120; } >/dev/null 2>&1 &",
			"/bin/sleep 120 | /bin/cat >/dev/null 2>&1 &",
			"X=$(/bin/true) /bin/sleep 120 >/dev/null 2>&1 &",
		] {
			let jobs = capture(&mut s, observed(command)).await.outcome.units;
			let mut known = Vec::new();
			for job in &jobs {
				known.push(decided(&u, job.token).await);
			}
			reap(&u, &s.children(), &rx, &jobs).await;
			let [known]: [_; 1] = known.try_into().unwrap();
			assert_eq!(known, Some(crate::units::UnitPid::Virtual), "{command}");
		}
	}

	/// A cancel settles a `nohup` job once its TERM ended the job's shell,
	/// which can be before the program `nohup` runs is gone. A program that
	/// ignores TERM still gets KILL once the grace ran out, as the program
	/// of a plain `cmd &` does, also when the caller released the job once
	/// it settled. It makes `ready` after it set its trap, and the cancel
	/// comes after that.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_cancelled_nohup_program_that_ignores_term_is_killed_after_the_grace() {
		use crate::units::UnitPid;
		let dir = tempfile::tempdir().unwrap();
		let ready = dir.path().join("ready");
		let (mut s, urls) = gated_session();
		urls.gate.close();
		let u = s.units();
		let rx = listener(&u);
		let command = format!(
			"nohup /bin/sh -c 'trap \"\" TERM; : >\"$1\"; exec /bin/sleep 120' sh '{}' >/dev/null \
			 2>&1 &",
			ready.display()
		);
		let jobs = capture(&mut s, observed(command)).await.outcome.units;
		let [job]: [_; 1] = jobs.try_into().unwrap();
		let Some(UnitPid::Program(pid)) = decided(&u, job.token).await else {
			reap(&u, &s.children(), &rx, &[job]).await;
			panic!("the nohup job is not known by its program's pid");
		};
		let pid = i32::try_from(pid).unwrap();
		let trapped = tokio::time::timeout(Duration::from_secs(5), async {
			while !ready.exists() {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.is_ok();
		let start = Instant::now();
		let cancelled = u.cancel(job.token);
		let ended = if cancelled {
			Some(settled(&rx).await.0)
		} else {
			None
		};
		// As a caller does once the job settled: the cancel's KILL stays due.
		u.release(job.token);
		let gone = tokio::time::timeout(TERM_GRACE + Duration::from_secs(2), async {
			while alive(pid) {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.is_ok();
		let waited = start.elapsed();
		if !gone {
			// SAFETY: the program this test started; it still runs.
			unsafe { libc::kill(pid, libc::SIGKILL) };
		}
		assert!(trapped, "the program never set its trap");
		assert_eq!(ended, Some(job.token), "the cancel did not settle the job");
		assert!(gone, "pid {pid} still ran {waited:?} after the cancel");
	}

	/// A shell loop that ends once `go` exists, looking every 10 ms. The
	/// interval stays: the `sleep` runs in the engine, not as a process, and
	/// in `background_output_is_captured_when_waited_in_starting_run` the job
	/// parked in it is the Blocked event the test waits for.
	fn until_exists(go: &std::path::Path) -> String {
		format!("while [ ! -e '{}' ]; do sleep 0.01; done", go.display())
	}

	/// Exercise tracing through the real engine, native tools, spawner and
	/// capture pipes, never `FakeHost`'s synthetic command implementations.
	async fn trace_capture(
		session: &mut Session,
		command: &str,
	) -> (Captured, Arc<crate::bash::trace::RunTrace>) {
		let trace = Arc::new(crate::bash::trace::RunTrace::new(command));
		let options =
			RunOptions { events: Some(trace.clone()), text_capture: true, ..RunOptions::new(command) };
		let captured = capture(session, options).await;
		(captured, trace)
	}

	fn trace_output(snapshot: &crate::bash::trace::Snapshot) -> String {
		let mut out = String::new();
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { text, .. } = &entry.data {
				out.push_str(&String::from_utf8_lossy(text));
			}
		}
		out
	}

	fn producer_source<'a>(
		snapshot: &'a crate::bash::trace::Snapshot,
		event: &crate::bash::trace::history::HistoryEvent,
	) -> &'a [u8] {
		let unit = &snapshot.units[event.u.expect("attributed unit") as usize];
		let node = &unit.nodes[event.n.expect("attributed node") as usize];
		let source = match unit.at {
			Some(at) => &snapshot.script[at as usize..],
			None => unit.source.as_ref().expect("unlocated source").as_slice(),
		};
		&source[node.lo as usize..node.hi as usize]
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_descriptor_wrappers_keep_thin_handles_and_shared_identity() {
		use crate::bash::{CmdTag, FdFlags, FdRef, Host, RunId, StdFd, Vpid};
		let mut host = PiHost::new(Box::new(StdFs::default()), tokio::runtime::Handle::current());
		host.set_event_sink(Some(Arc::new(crate::bash::trace::RunTrace::new(""))));
		let (_reader, writer) = io::pipe().unwrap();
		host.streams().install(
			[None, Some(std::fs::File::from(std::os::fd::OwnedFd::from(writer))), None],
			false,
		);
		let base = FdRef::from_file(Host::stdio(&mut host, StdFd::Stdout).unwrap());
		let first = CmdTag { run: RunId(1), vpid: Vpid(1), seq: 1 };
		let tagged = base.clone().with_tag(first);
		let retagged = tagged.clone().with_tag(CmdTag { seq: 2, ..first });
		assert!(base.same(&tagged) && tagged.same(&retagged));
		assert!(base.downgrade().is(&retagged) && tagged.downgrade().is(&base));
		base.set_flags(FdFlags::CLOEXEC);
		assert_eq!(tagged.flags(), FdFlags::CLOEXEC);
		retagged.set_flags(FdFlags::FLOCK);
		assert_eq!(base.flags(), FdFlags::FLOCK);
		assert_eq!(tagged.flags(), FdFlags::FLOCK);
		assert_eq!(base.output_key(), retagged.output_key());
		assert!(
			!tagged.dup().unwrap().same(&base),
			"dup retains its preexisting new-object identity"
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_visible_output_covers_builtin_native_external_and_loop_iterations() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "for i in one two three; do echo \"$i\"; done; printf 'builtin\\n'; \
		              /usr/bin/printf 'external\\n'; seq 1 2";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "one\ntwo\nthree\nbuiltin\nexternal\n1\n2\n");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		let mut loop_executions = std::collections::HashSet::new();
		for event in &snapshot.history {
			if let HistoryData::Output { .. } = event.data {
				let source = producer_source(&snapshot, event);
				if source == b"echo \"$i\"" {
					loop_executions.insert(event.command.expect("loop execution identity"));
				}
			}
		}
		assert_eq!(loop_executions.len(), 3);
		let owned_json = serde_json::to_value(&snapshot).unwrap();
		let borrowed_json: serde_json::Value = serde_json::from_str(&trace.snapshot_json()).unwrap();
		assert_eq!(
			borrowed_json, owned_json,
			"zero-copy polling preserves the owned snapshot contract"
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_pipeline_redirection_substitution_and_merged_stderr_are_real_visible_output() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("hidden");
		let script = format!(
			"echo pipeline | /bin/cat; /bin/sh -c 'printf out; printf err >&2' 2>&1; /usr/bin/printf \
			 hidden >'{}'; value=$(/usr/bin/printf substitution); echo \"$value\"",
			path.display()
		);
		let (captured, trace) = trace_capture(&mut session, &script).await;
		assert_eq!(captured.stdout, "pipeline\nouterrsubstitution\n");
		assert_eq!(captured.stderr, "");
		assert_eq!(std::fs::read_to_string(path).unwrap(), "hidden");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for event in &snapshot.history {
			if let HistoryData::Output { fd, .. } = &event.data {
				assert_eq!(*fd, 1, "stderr merged to stdout names the final capture descriptor");
				let source = producer_source(&snapshot, event);
				assert!(
					source == b"/bin/cat"
						|| source.starts_with(b"/bin/sh -c")
						|| source == b"echo \"$value\"",
					"intermediate pipe/file/substitution bytes must not be terminal output: {:?}",
					String::from_utf8_lossy(source)
				);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_pipeline_and_background_children_keep_their_real_engine_tags() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "echo start; printf 'one\\ntwo\\n' | tr a-z A-Z; (echo background) & wait";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "start\nONE\nTWO\nbackground\n");
		let snapshot = trace.snapshot();
		assert_eq!(
			trace_output(&snapshot),
			captured.stdout,
			"child run queues are empty, not absent output"
		);
		let root = snapshot
			.history
			.iter()
			.find_map(|entry| match &entry.data {
				HistoryData::Output { text, .. } if text.as_slice() == b"start\n" => entry.command,
				_ => None,
			})
			.expect("root execution tag");
		let mut children = std::collections::HashSet::new();
		for entry in &snapshot.history {
			if let HistoryData::Output { text, .. } = &entry.data {
				let command = entry.command.expect("actual writer execution tag");
				producer_source(&snapshot, entry);
				if text.as_slice() != b"start\n" {
					assert_ne!(
						command.vpid, root.vpid,
						"pipeline/background output comes from child vprocs"
					);
					children.insert(command.vpid);
				}
			}
		}
		assert_eq!(children.len(), 2);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_separate_stderr_capture_keeps_descriptor_two() {
		let mut session = session();
		let script = "/bin/sh -c 'printf external >&2'; printf builtin >&2";
		let trace = Arc::new(crate::bash::trace::RunTrace::new(script));
		let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new(script) };
		let captured = capture(&mut session, options).await;
		assert_eq!(captured.stdout, "");
		assert_eq!(captured.stderr, "externalbuiltin");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stderr);
		assert!(
			snapshot
				.history
				.iter()
				.filter_map(|entry| match entry.data {
					crate::bash::trace::history::HistoryData::Output { fd, .. } => Some(fd),
					_ => None,
				})
				.all(|fd| fd == 2)
		);
	}

	/// Output written while no command tags the fds (an arithmetic
	/// command's diagnostic, an xtrace line of one) is visible output too:
	/// the trace holds every byte the capture got.
	#[tokio::test(flavor = "multi_thread")]
	async fn trace_output_written_outside_a_simple_command_is_visible_output() {
		let mut session = session();
		let (captured, trace) =
			trace_capture(&mut session, "(( 1/0 )); set -x; (( 2 )); set +x; echo after").await;
		assert!(captured.stdout.contains("division by 0"), "{:?}", captured.stdout);
		assert!(captured.stdout.contains("+ ((  2  ))"), "{:?}", captured.stdout);
		assert_eq!(trace_output(&trace.snapshot()), captured.stdout);
	}
	#[tokio::test(flavor = "multi_thread")]
	async fn trace_shared_capture_preserves_external_stdout_stderr_interleaving() {
		let mut session = session();
		let script =
			"/bin/sh -c 'printf a; printf b >&2; printf c; printf d >&2'; printf builtin >&2";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "abcdbuiltin");
		assert_eq!(captured.stderr, "");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { fd, .. } = entry.data {
				assert_eq!(fd, 1, "one merged capture keeps one stream identity");
				producer_source(&snapshot, entry);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_background_interleaving_preserves_output_order_and_producer() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "{ /usr/bin/printf a1; /bin/sleep 0.03; /usr/bin/printf a2; } & { \
		              /usr/bin/printf b1; /bin/sleep 0.01; /usr/bin/printf b2; } & wait";
		let (captured, trace) = trace_capture(&mut session, script).await;
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for text in ["a1", "a2", "b1", "b2"] {
			assert!(captured.stdout.contains(text));
		}
		for event in &snapshot.history {
			if let HistoryData::Output { text, .. } = &event.data {
				let source = String::from_utf8_lossy(producer_source(&snapshot, event));
				assert_eq!(source, format!("/usr/bin/printf {}", String::from_utf8_lossy(text)));
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_unit_bytes_include_heredoc_but_not_the_next_command() {
		use crate::bash::syntax::{Features, parse_all};

		let mut session = session();
		let script = "cat <<'EOF'\npayload\nEOF\necho next";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "payload\nnext\n");
		let snapshot = trace.snapshot();
		let unit = &snapshot.units[0];
		let start = unit.at.unwrap() as usize;
		let source = &snapshot.script[start..start + unit.bytes as usize];
		assert_eq!(source, b"cat <<'EOF'\npayload\nEOF");
		assert_eq!(parse_all(source, Features::NONE).unwrap().commands.len(), 1);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_assignments_scopes_status_and_replay_order_are_retained() {
		use crate::bash::{event::AssignScope, trace::history::HistoryData};
		let mut session = session();
		let script = "GLOBAL=outer; f() { local LOCAL=inner; ENV=value /usr/bin/printf '%s' \
		              \"$LOCAL\"; }; f; false";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "inner");
		let snapshot = trace.snapshot();
		assert_eq!(snapshot.status, Some(1));
		assert!(matches!(snapshot.history.first().unwrap().data, HistoryData::RunStart));
		assert!(matches!(snapshot.history.last().unwrap().data, HistoryData::RunEnd { status: 1 }));
		assert!(
			snapshot
				.history
				.windows(2)
				.all(|pair| pair[0].seq < pair[1].seq)
		);
		for (name, value, expected_scope) in [
			("GLOBAL", "outer", AssignScope::Global),
			("LOCAL", "inner", AssignScope::Local),
			("ENV", "value", AssignScope::Env),
		] {
			assert!(
				snapshot.history.iter().any(|entry| matches!(&entry.data,
				HistoryData::Assign { name: n, value: v, scope, full_len }
					if n.as_slice() == name.as_bytes() && v.as_slice() == value.as_bytes()
						&& *scope == expected_scope && *full_len == value.len())),
				"{name} assignment scope/value"
			);
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_quiet_external_output_advances_revision_before_command_end() {
		let mut session = session();
		let gates = tempfile::tempdir().unwrap();
		let (mut next, mut end) =
			(crate::testkit::child::Gate::new(), crate::testkit::child::Gate::new());
		next.link(&gates.path().join("next"));
		end.link(&gates.path().join("end"));
		// The second wait is the same as `AWAIT_GATE`, on fd 4.
		let script = format!(
			"/bin/sh -c 'printf first; {}; printf second; while read -r _; do :; done <&4' 3< {} 4< \
			 {}",
			crate::testkit::child::AWAIT_GATE,
			gates.path().join("next").display(),
			gates.path().join("end").display()
		);
		let trace = Arc::new(crate::bash::trace::RunTrace::new(script.as_str()));
		let options = RunOptions {
			events: Some(trace.clone()),
			text_capture: true,
			..RunOptions::new(script.as_str())
		};
		let probe = async {
			let first = loop {
				if trace_output(&trace.snapshot()) == "first" {
					let revision = trace.version();
					next.open();
					break revision;
				}
				tokio::task::yield_now().await;
			};
			loop {
				let snapshot = trace.snapshot();
				if trace_output(&snapshot) == "firstsecond" {
					assert!(trace.version() > first, "coalescing changes the poll revision");
					assert!(snapshot.status.is_none(), "output is visible before CmdEnd/RunEnd");
					end.open();
					break;
				}
				tokio::task::yield_now().await;
			}
		};
		let (captured, ()) = tokio::join!(capture(&mut session, options), probe);
		assert_eq!(captured.stdout, "firstsecond");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_assignment_retains_full_value_length_when_value_is_cut() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let value = "a".repeat(400);
		let script = format!("LONG={value}");
		let (_, trace) = trace_capture(&mut session, &script).await;
		assert!(
			trace
				.snapshot()
				.history
				.iter()
				.any(|entry| matches!(&entry.data,
			HistoryData::Assign { name, value, full_len, .. }
				if name.as_slice() == b"LONG" && value.len() == 256 && *full_len == 400))
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_builtin_setters_report_actual_values_scopes_vpids_and_source() {
		use crate::bash::{event::AssignScope, trace::history::HistoryData};
		let mut session = session();
		let script = "x=first\nx=second\nread -r choice <<< deploy\nfor item in build test; do :; \
		              done\nf() { local x=local; read x <<< changed; }; f\nexport \
		              exported=value\ndeclare -i number=1\n((number+=2))\nlet number++\nprintf -v \
		              formatted '%s' rendered\n";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.outcome.status, 0);
		let snapshot = trace.snapshot();
		for (name, value, scope, source) in [
			("x", "first", AssignScope::Global, "x=first"),
			("x", "second", AssignScope::Global, "x=second"),
			("choice", "deploy", AssignScope::Global, "read -r choice"),
			("item", "build", AssignScope::Global, "for item"),
			("item", "test", AssignScope::Global, "for item"),
			("x", "local", AssignScope::Local, "local x=local"),
			("x", "changed", AssignScope::Local, "read x"),
			("exported", "value", AssignScope::Global, "export exported=value"),
			("number", "3", AssignScope::Global, "((number+=2))"),
			("number", "4", AssignScope::Global, "let number++"),
			("formatted", "rendered", AssignScope::Global, "printf -v formatted"),
		] {
			let entry = snapshot
				.history
				.iter()
				.find(|entry| {
					matches!(&entry.data,
				HistoryData::Assign { name: n, value: v, scope: actual_scope, full_len }
				if n.as_slice() == name.as_bytes() && v.as_slice() == value.as_bytes()
					&& *actual_scope == scope && *full_len == value.len())
				})
				.unwrap_or_else(|| panic!("missing setter {name}={value} with scope {scope:?}"));
			assert!(entry.vpid.is_some(), "all real setter events carry their vproc");
			assert!(
				String::from_utf8_lossy(producer_source(&snapshot, entry)).starts_with(source),
				"setter source for {name}={value}"
			);
		}
		let (_, rejected) =
			trace_capture(&mut session, "readonly locked=initial; read locked <<< rejected").await;
		assert!(
			!rejected
				.snapshot()
				.history
				.iter()
				.any(|entry| matches!(&entry.data,
			HistoryData::Assign { value, .. } if value.as_slice() == b"rejected"))
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_raw_file_capture_preserves_bytes_and_finalizes_utf8_only_at_eof() {
		use std::io::Seek;
		let mut session = session();
		for (command, expected) in
			[("/usr/bin/printf '\\377'", b"\xff".as_slice()), ("printf '\\303'", b"\xc3".as_slice())]
		{
			let mut output = tempfile::tempfile().unwrap();
			let trace = Arc::new(crate::bash::trace::RunTrace::new(command));
			let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new(command) };
			let streams =
				RunStdio { stdout: Some(output.try_clone().unwrap()), ..RunStdio::default() };
			let result = session
				.run_with(options, streams, CancellationToken::new())
				.await
				.unwrap();
			assert_eq!(result.status, 0);
			output.rewind().unwrap();
			let mut bytes = Vec::new();
			output.read_to_end(&mut bytes).unwrap();
			assert_eq!(bytes, expected, "tracing cannot transcode raw caller files");
			let snapshot = trace.snapshot();
			assert_eq!(trace_output(&snapshot), "\u{fffd}");
			assert!(snapshot.history.iter().any(|entry| matches!(
				entry.data,
				crate::bash::trace::history::HistoryData::Output { .. }
			) && entry.u.is_some()
				&& entry.n.is_some()));
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_extra_output_alias_keeps_one_real_kernel_stream() {
		let mut session = session();
		let script = "exec 3>&1; /bin/sh -c 'printf a; printf b >&3; printf c'";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "abc");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { .. } = entry.data {
				assert_eq!(
					producer_source(&snapshot, entry),
					b"/bin/sh -c 'printf a; printf b >&3; printf c'"
				);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_utf8_continues_across_commands_with_exact_fragment_provenance() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let (captured, trace) = trace_capture(&mut session, "printf '\\303'; printf '\\251'").await;
		assert_eq!(captured.stdout, "é");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		let mixed = snapshot
			.history
			.iter()
			.find_map(|entry| match &entry.data {
				HistoryData::Output { text, contributors, .. } if text.as_slice() == "é".as_bytes() => {
					Some((entry, contributors))
				},
				_ => None,
			})
			.expect("one decoded scalar");
		assert!(
			mixed.0.u.is_none() && mixed.0.n.is_none() && mixed.0.command.is_none(),
			"a scalar made by two commands has no invented primary producer"
		);
		assert_eq!(
			mixed
				.1
				.iter()
				.flat_map(|entry| entry.bytes.iter().copied())
				.collect::<Vec<_>>(),
			"é".as_bytes()
		);
		assert_eq!(mixed.1.len(), 2);
		assert!(
			mixed
				.1
				.iter()
				.all(|entry| entry.u.is_some() && entry.n.is_some() && entry.command.is_some())
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_sibling_deferred_functions_keep_each_materialized_setter_span() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "outer() { a() { local x=first; }; b() { local x=second; read x <<< third; }; \
		              a; b; a; }; outer";
		let (_, trace) = trace_capture(&mut session, script).await;
		let snapshot = trace.snapshot();
		for (value, source) in
			[("first", "local x=first"), ("second", "local x=second"), ("third", "read x <<< third")]
		{
			for entry in snapshot.history.iter().filter(|entry| matches!(&entry.data,
				HistoryData::Assign { name, value: actual, .. } if name.as_slice() == b"x" && actual.as_slice() == value.as_bytes()))
			{
				assert_eq!(producer_source(&snapshot, entry), source.as_bytes(), "materializing a sibling must not restore empty word placeholders");
			}
			assert!(snapshot.history.iter().any(|entry| matches!(&entry.data,
				HistoryData::Assign { name, value: actual, .. } if name.as_slice() == b"x" && actual.as_slice() == value.as_bytes())));
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_cached_function_units_are_announced_lazily_to_each_run() {
		let mut session = session();
		let (_, first) = trace_capture(&mut session, "f() { echo hello; }; f").await;
		assert_eq!(trace_output(&first.snapshot()), "hello\n");
		let (captured, trace) = trace_capture(&mut session, "f").await;
		assert_eq!(captured.stdout, "hello\n");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { .. } = entry.data {
				assert_eq!(producer_source(&snapshot, entry), b"echo hello");
			}
		}
		assert!(snapshot.units.iter().any(|unit| {
			unit.at.is_none()
				&& unit
					.source
					.as_ref()
					.is_some_and(|source| source.as_slice().contains_str("echo hello"))
		}));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_tool_child_run_keeps_root_epoch_status_and_producer() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let gates = tempfile::tempdir().unwrap();
		let mut gate = crate::testkit::child::Gate::new();
		gate.link(&gates.path().join("finish"));
		// The tool's bound is the fixtures' lifetime, past the bound per
		// test (.config/nextest.toml): with `timeout 1` on a loaded host, the
		// tool child's run ended after 1.7 s with status 143.
		let script = format!(
			"timeout {} /usr/bin/printf hi; /bin/sh -c '{}' 3< {}; /usr/bin/false",
			crate::testkit::child::LIFETIME.as_secs(),
			crate::testkit::child::AWAIT_GATE,
			gates.path().join("finish").display()
		);
		let trace = Arc::new(crate::bash::trace::RunTrace::new(script.as_str()));
		let options = RunOptions {
			events: Some(trace.clone()),
			text_capture: true,
			..RunOptions::new(script.as_str())
		};
		// The root waits at the gate, so the first RunEnd is the tool
		// child's, whatever its status. The probe opens the gate before it
		// asserts, so a wrong status fails the row instead of hanging it.
		let probe = async {
			let (status, snapshot) = loop {
				let snapshot = trace.snapshot();
				let status = snapshot.history.iter().find_map(|entry| match entry.data {
					HistoryData::RunEnd { status } => Some(status),
					_ => None,
				});
				if let Some(status) = status {
					break (status, snapshot);
				}
				tokio::time::sleep(Duration::from_millis(10)).await;
			};
			gate.open();
			assert_eq!(status, 0, "the tool child's run did not end with status 0");
			assert_eq!(snapshot.status, None, "a tool child cannot complete the root snapshot");
			assert_eq!(trace_output(&snapshot), "hi");
		};
		let (captured, ()) = tokio::join!(capture(&mut session, options), probe);
		assert_eq!(captured.outcome.status, 1);
		let snapshot = trace.snapshot();
		assert_eq!(snapshot.status, Some(1));
		assert_eq!(snapshot.history.first().unwrap().t_ns, 0);
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let HistoryData::Output { .. } = entry.data {
				let unit = &snapshot.units[entry.u.expect("tool output has an actual unit") as usize];
				let producer =
					&unit.nodes[entry.n.expect("tool output has an actual command") as usize];
				assert_eq!(producer.argv, ["/usr/bin/printf", "hi"]);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_old_background_tool_runs_cannot_claim_the_next_root() {
		let mut session = session();
		let dir = tempfile::tempdir().unwrap();
		let go = dir.path().join("go");
		// The old job's tool call comes once the next run has started (it
		// makes `go`), and that run waits for the job to end.
		let job = format!("{{ {}; timeout 1 /usr/bin/printf old; }} &", until_exists(&go));
		let (_, old) = trace_capture(&mut session, &job).await;
		let old_version = old.version();
		let next_run = format!(": > '{}'; wait; echo next", go.display());
		let (captured, next) =
			tokio::time::timeout(Duration::from_secs(20), trace_capture(&mut session, &next_run))
				.await
				.expect("the next run's `wait` for the old job never ended");
		assert_eq!(captured.stdout, "next\n");
		assert_eq!(trace_output(&next.snapshot()), captured.stdout);
		assert_eq!(old.version(), old_version);
		assert!(
			!next
				.snapshot()
				.history
				.iter()
				.any(|entry| matches!(&entry.data,
			crate::bash::trace::history::HistoryData::CmdExpanded { argv, .. }
				if argv.iter().any(|arg| arg.as_slice() == b"old")))
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_utf8_split_writes_and_merged_stderr_preserve_text() {
		let mut session = session();
		// Separate real external writes split both an accented character and
		// an emoji across kernel writes; sleep encourages relay/pump boundaries.
		let script = "/bin/sh -c 'printf \"\\303\"; sleep 0.02; printf \"\\251\"; printf \"\\360\" \
		              >&2; sleep 0.02; printf \"\\237\\230\\200\" >&2' 2>&1";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "é😀");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { text, .. } = entry.data {
				assert!(std::str::from_utf8(&text).is_ok());
				assert!(entry.u.is_some() && entry.n.is_some());
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_history_and_output_caps_are_explicit_and_bounded() {
		use crate::bash::trace::history::{
			HISTORY_BYTES, HISTORY_EVENTS, HISTORY_OUTPUT_BYTES, HistoryData,
		};
		let mut session = session();
		let (captured, trace) = trace_capture(
			&mut session,
			"for ((i=0; i<4500; i++)); do :; done; /usr/bin/head -c 2200000 /dev/zero | /usr/bin/tr \
			 '\\000' x",
		)
		.await;
		assert_eq!(captured.outcome.status, 0);
		assert_eq!(captured.stdout.len(), 2_200_000);
		let snapshot = trace.snapshot();
		assert!(snapshot.history_truncated);
		assert!(snapshot.history.len() <= HISTORY_EVENTS);
		let bytes: usize = snapshot
			.history
			.iter()
			.map(|entry| match &entry.data {
				HistoryData::Output { text, .. } => text.len(),
				_ => 0,
			})
			.sum();
		assert!(bytes <= HISTORY_OUTPUT_BYTES);
		assert!(trace.snapshot_json().len() <= HISTORY_BYTES * 2);
		assert!(matches!(snapshot.history.last().unwrap().data, HistoryData::RunEnd { status: 0 }));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_does_not_grow_with_a_sourced_library() {
		use std::fmt::Write;

		use crate::bash::trace::history::HistoryData;
		let dir = tempfile::tempdir().unwrap();
		let mut sizes = Vec::new();
		for fillers in [4000, 8000] {
			let lib = dir.path().join(format!("lib{fillers}.sh"));
			let mut body = String::from("first() { echo first-body; }\n");
			for i in 0..fillers {
				writeln!(body, "filler_{i}=value_{i}").unwrap();
			}
			body.push_str("last() { echo last-body; }\ntail_var=set\n");
			std::fs::write(&lib, &body).unwrap();
			let script = format!(". '{}'; first; last; echo \"$tail_var\"", lib.display());
			let (captured, trace) = trace_capture(&mut session(), &script).await;
			// Execution is untouched: every library line ran.
			assert_eq!(captured.stdout, "first-body\nlast-body\nset\n");
			let snapshot = trace.snapshot();
			let last = format!("filler_{}", fillers - 1);
			assert!(
				!snapshot.history.iter().any(|event| matches!(
					&event.data,
					HistoryData::Assign { name, .. } if name.as_slice() == last.as_bytes()
				)),
				"events of an elided unit are not journaled"
			);
			// A function the kept part defines is still traced; the output of
			// the rest stays in the journal, unattributed.
			assert!(
				snapshot
					.history
					.iter()
					.filter(|event| matches!(event.data, HistoryData::Output { .. }))
					.any(|event| producer_source(&snapshot, event) == b"echo first-body")
			);
			assert_eq!(trace_output(&snapshot), captured.stdout);
			// A stored copy still draws: the kept library part, not the rest.
			let json = trace.snapshot_json();
			let stored =
				crate::bash::trace::viz::StoredVisualization::from_snapshot_json(&json).unwrap();
			let drawn = stored.presentation_json(&Default::default()).unwrap();
			assert!(drawn.contains("filler_1="), "kept part is drawn");
			assert!(!drawn.contains(&format!("{last}=")), "elided part is not drawn");
			sizes.push(json.len());
		}
		// Twice the library, the same trace (timestamps may gain a digit).
		assert!(sizes[1] < sizes[0] * 11 / 10, "trace sizes {sizes:?}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_does_not_keep_a_huge_literal_of_a_sourced_script() {
		let dir = tempfile::tempdir().unwrap();
		let lib = dir.path().join("big.sh");
		let literal = "x".repeat(1024 * 1024);
		std::fs::write(&lib, format!("big='{literal}'\n")).unwrap();
		let script = format!(". '{}'; echo \"${{#big}}\"", lib.display());
		let (captured, trace) = trace_capture(&mut session(), &script).await;
		assert_eq!(captured.stdout, "1048576\n");
		let json = trace.snapshot_json().len();
		assert!(json < 64 * 1024, "trace is {json} bytes for a 1 MiB literal");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_does_not_grow_with_forks_in_a_sourced_library() {
		use std::fmt::Write;
		let dir = tempfile::tempdir().unwrap();
		let mut sizes = Vec::new();
		for lines in [1000, 2000] {
			let lib = dir.path().join(format!("forks{lines}.sh"));
			let mut body = String::new();
			for i in 0..lines {
				writeln!(body, "v_{i}=$(echo {i}); ( : {i} ); echo {i} | cat >/dev/null").unwrap();
			}
			std::fs::write(&lib, &body).unwrap();
			let script = format!(". '{}'; echo \"$v_{}\"", lib.display(), lines - 1);
			let (captured, trace) = trace_capture(&mut session(), &script).await;
			assert_eq!(captured.stdout, format!("{}\n", lines - 1));
			let snapshot = trace.snapshot();
			let units = snapshot.units.len();
			sizes.push((trace.snapshot_json().len(), units));
		}
		// A fork re-announcing an elided unit maps it to the elided unit too.
		assert!(
			sizes[1].1 == sizes[0].1 && sizes[1].0 < sizes[0].0 * 11 / 10,
			"trace sizes {sizes:?}"
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_cancelled_run_detaches_its_observer_before_the_next_call() {
		let mut session = session();
		let command = format!(
			"{} {}",
			crate::testkit::child::on_path("sleep"),
			crate::testkit::child::LIFETIME.as_secs()
		);
		let trace = Arc::new(crate::bash::trace::RunTrace::new(command.clone()));
		let cancel = CancellationToken::new();
		let trigger = cancel.clone();
		let children = session.children();
		let cancellation = async move {
			while children.pids().is_empty() {
				tokio::task::yield_now().await;
			}
			trigger.cancel();
		};
		let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new(command) };
		let (outcome, ()) =
			tokio::join!(session.run_with(options, RunStdio::default(), cancel), cancellation,);
		assert!(outcome.unwrap().cancelled);
		let old_version = trace.version();
		let (captured, next) = trace_capture(&mut session, "echo after-cancel").await;
		assert_eq!(captured.stdout, "after-cancel\n");
		assert_eq!(trace_output(&next.snapshot()), captured.stdout);
		assert_eq!(trace.version(), old_version);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_old_background_work_never_enters_a_successive_run() {
		let mut session = session();
		let dir = tempfile::tempdir().unwrap();
		let go = dir.path().join("go");
		// The old job writes once the next run has started (it makes `go`),
		// and that run waits for the job to end.
		let job = format!("({}; /usr/bin/printf old) &", until_exists(&go));
		let (_, first) = trace_capture(&mut session, &job).await;
		let first_version = first.version();
		let next_run = format!(": > '{}'; wait; echo new", go.display());
		let (captured, second) =
			tokio::time::timeout(Duration::from_secs(20), trace_capture(&mut session, &next_run))
				.await
				.expect("the next run's `wait` for the old job never ended");
		assert_eq!(captured.stdout, "new\n");
		assert_eq!(trace_output(&second.snapshot()), "new\n");
		assert_eq!(first.version(), first_version, "closed run streams stop observing late output");
		let snapshot = second.snapshot();
		let runs: std::collections::HashSet<_> = snapshot
			.history
			.iter()
			.filter_map(|entry| entry.command.map(|command| command.run))
			.collect();
		assert_eq!(runs.len(), 1, "events from the old background run are filtered too");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn echo_is_captured_through_a_pipe() {
		let mut s = session();
		let c = sh(&mut s, "echo hi").await;
		assert_eq!((c.outcome.status, c.stdout.as_str()), (0, "hi\n"));
		assert!(!c.outcome.cancelled);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn exec_standard_redirections_end_at_run_boundary() {
		let mut s = session();
		let first = sh(&mut s, "exec >/dev/null; echo hidden").await;
		assert_eq!(first.stdout, "");
		assert_eq!(sh(&mut s, "echo hi").await.stdout, "hi\n");

		sh(&mut s, "exec 2>/dev/null").await;
		let missing = sh(&mut s, "ls /nope").await;
		assert_ne!(missing.outcome.status, 0);
		assert!(missing.stderr.contains("/nope"), "stderr: {:?}", missing.stderr);

		let dir = tempfile::tempdir().unwrap();
		let input = dir.path().join("input");
		std::fs::write(&input, "first\nsecond\n").unwrap();
		let command = format!("exec <'{}'; read -r x; echo \"$x\"", input.display());
		assert_eq!(sh(&mut s, &command).await.stdout, "first\n");
		assert_eq!(sh(&mut s, "read -r x || echo eof").await.stdout, "eof\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn exec_higher_fds_persist_across_runs() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let output = dir.path().join("output");
		let command = format!("exec 3>'{}' 4>&1", output.display());
		assert_eq!(sh(&mut s, &command).await.outcome.status, 0);
		let c = sh(&mut s, "echo file >&3; echo captured >&4").await;
		assert_eq!(c.stdout, "captured\n");
		assert_eq!(std::fs::read_to_string(output).unwrap(), "file\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_output_stays_with_starting_run() {
		let dir = tempfile::tempdir().unwrap();
		for (i, job) in ["(GO; echo late) &", "(GO; /bin/echo late) &", "{ GO; echo late >&2; } &"]
			.into_iter()
			.enumerate()
		{
			// The job writes once the next run has started (it makes `go`),
			// and that run waits for the job to end.
			let go = dir.path().join(i.to_string());
			let command = job.replace("GO", &until_exists(&go));
			let mut s = session();
			s.run(&command, RunStdio::default(), CancellationToken::new())
				.await
				.unwrap();
			let next_run = format!(": > '{}'; wait; echo second", go.display());
			let next = tokio::time::timeout(Duration::from_secs(20), sh(&mut s, &next_run))
				.await
				.expect("the next run's `wait` for the job never ended");
			assert_eq!(next.stdout, "second\n", "{job}");
			assert_eq!(next.stderr, "", "{job}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_output_is_captured_when_waited_in_starting_run() {
		/// Rings once the run's `wait` parks on the job and the job then
		/// parks in its loop's `sleep 0.01`: with nothing left to run, the
		/// shell parks too. Limit: a wake that reaches `Shell::step` before
		/// its next turn (the driver stalled 10 ms or more right after the
		/// job's park) lets the job see `go` with no park in between.
		#[derive(Default)]
		struct Parked {
			waiting: AtomicBool,
			rang:    tokio::sync::Notify,
		}
		impl EventSink for Parked {
			fn mask(&self) -> EventMask {
				EventMask::of(crate::bash::EventKind::Blocked)
			}

			fn event(&self, ev: &crate::bash::Event<'_>) {
				use crate::bash::{EventData::Blocked, WaitKey};
				match ev.data {
					Blocked { key: WaitKey::Proc(_) } => self.waiting.store(true, Ordering::Release),
					Blocked { key: WaitKey::Task(_) } if self.waiting.load(Ordering::Acquire) => {
						self.rang.notify_one();
					},
					_ => {},
				}
			}
		}

		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let go = dir.path().join("go");
		// The job writes once the run waits for it and the shell has parked.
		let command = format!("({}; echo job; echo error >&2) & wait", until_exists(&go));
		let parked = Arc::new(Parked::default());
		let options = RunOptions { events: Some(parked.clone()), ..RunOptions::new(command) };
		let release = async {
			tokio::time::timeout(Duration::from_secs(20), parked.rang.notified())
				.await
				.expect("the run never parked waiting for its job");
			std::fs::write(&go, "").unwrap();
		};
		let run = tokio::time::timeout(Duration::from_secs(20), capture(&mut s, options));
		let (c, ()) = tokio::join!(run, release);
		let c = c.expect("the run's `wait` for its job never ended");
		assert_eq!((c.outcome.status, c.stdout.as_str(), c.stderr.as_str()), (0, "job\n", "error\n"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn observed_job_output_precedes_what_follows_its_wait() {
		observed_job_output_precedes_its_wait().await;
	}

	/// The same with each pipe's writer thread late ([`on_late_writers`]): a
	/// job's last write is in its pipe before its reap's flush counts the
	/// pipe, and so before `wait` returns.
	#[test]
	fn observed_job_output_precedes_what_follows_its_wait_when_writes_lag() {
		on_late_writers(
			concat!(
				module_path!(),
				"::observed_job_output_precedes_what_follows_its_wait_when_writes_lag"
			),
			|| on_runtime(observed_job_output_precedes_its_wait()),
		);
	}

	async fn observed_job_output_precedes_its_wait() {
		let mut s = session();
		for (command, expected) in [
			("( echo n1 ) & wait; echo done", "n1\ndone\n"),
			("( echo n1 ) & wait $!; echo done", "n1\ndone\n"),
			("{ ( echo n1 ) & wait; }; echo done", "n1\ndone\n"),
			("/bin/echo n1 & wait; echo done", "n1\ndone\n"),
			("( sleep 0.1; echo a ) & ( echo b ) & wait; echo all", "b\na\nall\n"),
		] {
			let c = capture(&mut s, observed(command)).await;
			assert_eq!((c.outcome.status, c.stdout.as_str()), (0, expected), "{command}");
		}
		// A waited job's own waited job: what it passed on through the job is
		// there, all 600 lines, before what follows `wait`.
		let command = "( (seq 1 300) & seq 1 300; wait ) & wait; echo END";
		let twice: Vec<u32> = (1..=300).flat_map(|n| [n, n]).collect();
		for round in 0..10 {
			let c = capture(&mut s, observed(command)).await;
			let mut lines: Vec<&str> = c.stdout.lines().collect();
			let last = lines.pop();
			let mut numbers: Vec<u32> = lines.iter().filter_map(|l| l.parse().ok()).collect();
			numbers.sort_unstable();
			assert_eq!(
				(c.outcome.status, last, lines.len(), numbers == twice),
				(0, Some("END"), 600, true),
				"round {round}"
			);
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_external_holding_pipe_does_not_delay_run() {
		let mut s = session();
		let (_reader, writer) = io::pipe().unwrap();
		let stdio = RunStdio {
			stdout: Some(std::fs::File::from(std::os::fd::OwnedFd::from(writer))),
			..RunStdio::default()
		};
		// The job outlives the runner's bound: a run it delayed would hang the
		// test until the runner fails it.
		let command = format!(
			"{} {} &",
			crate::testkit::child::on_path("sleep"),
			crate::testkit::child::LIFETIME.as_secs()
		);
		let outcome = s
			.run(&command, stdio, CancellationToken::new())
			.await
			.unwrap();
		assert_eq!(outcome.status, 0);
		assert_eq!(sh(&mut s, "kill %1; wait %1").await.outcome.status, 128 + libc::SIGTERM);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_job_remains_waitable_in_later_run() {
		let mut s = session();
		s.run("(sleep 0.1; exit 7) &", RunStdio::default(), CancellationToken::new())
			.await
			.unwrap();
		assert_eq!(sh(&mut s, "sleep 0.3; wait %1").await.outcome.status, 7);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn statuses_follow_bash() {
		let mut s = session();
		assert_eq!(sh(&mut s, "false").await.outcome.status, 1);
		let c = sh(&mut s, "nosuchcmd").await;
		assert_eq!(c.outcome.status, 127);
		assert!(c.stderr.contains("nosuchcmd: command not found"), "stderr: {:?}", c.stderr);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn state_persists_across_runs() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let dir = dir.path().canonicalize().unwrap();
		let cd = format!("x=41; f() {{ echo \"f$((x + 1))\"; }}; cd '{}'", dir.display());
		assert_eq!(sh(&mut s, &cd).await.outcome.status, 0);
		let c = sh(&mut s, "f; pwd").await;
		assert_eq!(c.stdout, format!("f42\n{}\n", dir.display()));
		assert_eq!(c.outcome.cwd, BString::from(dir.as_os_str().as_bytes()));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn per_run_env_is_visible_in_that_run_only() {
		let mut s = session();
		sh(&mut s, "KEEP=old").await;
		let options = RunOptions {
			env: vec![("ONLY".into(), "one".into()), ("KEEP".into(), "new".into())],
			..RunOptions::new("echo \"$ONLY $KEEP\"; env | grep '^ONLY='")
		};
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, "one new\nONLY=one\n");
		let c = sh(&mut s, "echo \"${ONLY-unset} $KEEP\"").await;
		assert_eq!(c.stdout, "unset old\n");
	}

	/// The agent's `PYTHONUNBUFFERED` (`host/python.rs`) reaches a Python
	/// launcher and no other program; a command's own value reaches every one.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_agents_pythonunbuffered_reaches_only_python_launchers() {
		if std::process::Command::new("python3")
			.args(["-c", ""])
			.status()
			.is_err()
		{
			return;
		}
		let mut s = session();
		let options = RunOptions {
			env: vec![("PYTHONUNBUFFERED".into(), "2".into())],
			..RunOptions::new(
				"/bin/sh -c 'echo \"${PYTHONUNBUFFERED-unset}\"'; PYTHONUNBUFFERED=1 /bin/sh -c 'echo \
				 \"$PYTHONUNBUFFERED\"'; python3 -c 'import sys; print(sys.stdout.write_through)'",
			)
		};
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, "unset\n1\nTrue\n", "stderr: {}", c.stderr);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn cwd_override_applies_and_persists() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let dir = dir.path().canonicalize().unwrap();
		let path = BString::from(dir.as_os_str().as_bytes());
		let options = RunOptions { cwd: Some(path.clone()), ..RunOptions::new("/bin/pwd") };
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, format!("{}\n", dir.display()));
		assert_eq!(sh(&mut s, "pwd").await.outcome.cwd, path);
		let err = s
			.run_with(
				RunOptions { cwd: Some("rel".into()), ..RunOptions::new(":") },
				RunStdio::default(),
				CancellationToken::new(),
			)
			.await
			.unwrap_err();
		assert!(matches!(err, SessionError::RelativeCwd(_)));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn exit_ends_the_command_not_the_session() {
		let mut s = session();
		assert_eq!(sh(&mut s, "y=7; exit 3; y=8").await.outcome.status, 3);
		assert_eq!(sh(&mut s, "set -e; false; echo no").await.outcome.status, 1);
		let c = sh(&mut s, "echo $y").await;
		assert_eq!((c.outcome.status, c.stdout.as_str()), (0, "7\n"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn outcome_says_whether_exit_ended_the_command() {
		let mut s = session();
		assert!(!sh(&mut s, "false").await.outcome.exited);
		assert!(sh(&mut s, "exit 0").await.outcome.exited);
		assert!(sh(&mut s, "set -e; false; echo no").await.outcome.exited);
		assert!(!sh(&mut s, "set +e; (exit 4)").await.outcome.exited);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn reset_errexit_turns_off_only_errexit_before_the_run() {
		let mut s = session();
		let c = sh(&mut s, "set -eu; false; echo no").await;
		assert_eq!((c.stdout.as_str(), c.outcome.errexit), ("", true));
		// Without the reset a later run keeps it, as a host's next segment must.
		assert!(sh(&mut s, "(exit 4); echo no").await.outcome.exited);
		let fresh = RunOptions {
			reset_errexit: true,
			..RunOptions::new("false; echo \"$-\"; echo \"$SHELLOPTS\"")
		};
		let c = capture(&mut s, fresh).await;
		assert_eq!((c.outcome.status, c.outcome.errexit), (0, false));
		let (flags, shellopts) = c.stdout.trim_end().split_once('\n').unwrap();
		assert!(flags.contains('u') && !flags.contains('e'), "{flags}");
		assert!(shellopts.contains("nounset") && !shellopts.contains("errexit"), "{shellopts}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn live_external_jobs_counts_background_externals_until_they_end() {
		let mut s = session();
		assert_eq!(s.live_external_jobs().await.unwrap(), 0);
		// The sleep writes elsewhere: holding the captured pipes, as an
		// external started in the background does, it would keep `capture`
		// reading until it exits.
		let command = format!(
			"{} {} >/dev/null 2>&1 & {{ :; }} &",
			crate::testkit::child::on_path("sleep"),
			crate::testkit::child::LIFETIME.as_secs()
		);
		let started = sh(&mut s, &command).await;
		assert_eq!(started.outcome.status, 0);
		assert_eq!(s.live_external_jobs().await.unwrap(), 1);
		assert_eq!(sh(&mut s, "kill %1; wait %1").await.outcome.status, 143);
		assert_eq!(s.live_external_jobs().await.unwrap(), 0);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pipe_taps_and_reported_errors_last_one_run() {
		#[derive(Default)]
		struct Taps(Mutex<Vec<(String, String, Arc<Mirror>)>>);
		#[derive(Default)]
		struct Mirror(Mutex<(Vec<u8>, bool)>);
		impl PipeTap for Taps {
			fn open(
				&self,
				producer: crate::bash::TapSite<'_>,
				consumer: &bstr::BStr,
			) -> Option<Arc<dyn crate::bash::PipeMirror>> {
				let mirror = Arc::new(Mirror::default());
				self.0.lock().push((
					producer.text.to_string(),
					consumer.to_string(),
					Arc::clone(&mirror),
				));
				Some(mirror)
			}
		}
		impl crate::bash::PipeMirror for Mirror {
			fn write(&self, bytes: &[u8]) {
				self.0.lock().0.extend_from_slice(bytes);
			}

			fn close(&self) {
				self.0.lock().1 = true;
			}
		}

		let mut s = session();
		let taps = Arc::new(Taps::default());
		let options = RunOptions {
			pipe_tap: Some(Arc::clone(&taps) as Arc<dyn PipeTap>),
			reported_error: Some(Arc::new(AtomicBool::new(false))),
			..RunOptions::new("printf 'x\\ny\\n' | /usr/bin/sort -r")
		};
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, "y\nx\n");
		{
			let taps = taps.0.lock();
			let [(producer, consumer, mirror)] = taps.as_slice() else {
				panic!("one tapped pipe: {}", taps.len());
			};
			assert!(producer.starts_with("printf") && consumer.contains("sort"));
			assert_eq!(*mirror.0.lock(), (b"x\ny\n".to_vec(), true));
		}
		// The next run is untapped.
		sh(&mut s, "printf z | /usr/bin/sort").await;
		assert_eq!(taps.0.lock().len(), 1);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn url_paths_are_absolute_working_directories() {
		let mut s = session();
		// No provider serves the scheme: the directory check fails, the
		// path is not joined onto the current directory.
		let c = sh(&mut s, "cd virtual://nowhere").await;
		assert_ne!(c.outcome.status, 0);
		assert!(c.stderr.contains("virtual://nowhere"), "stderr: {:?}", c.stderr);
		assert!(!c.stderr.contains("/virtual:"), "joined onto the cwd: {:?}", c.stderr);
		let options = RunOptions { cwd: Some("virtual://dir".into()), ..RunOptions::new(":") };
		let outcome = s
			.run_with(options, RunStdio::default(), CancellationToken::new())
			.await
			.unwrap();
		assert_eq!(outcome.cwd, "virtual://dir");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pipeline_into_an_external() {
		let mut s = session();
		let c = sh(&mut s, "printf 'a\\nb\\n' | /usr/bin/sort -r").await;
		assert_eq!((c.outcome.status, c.stdout.as_str()), (0, "b\na\n"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn external_runs_in_its_own_session_and_cancel_stops_it() {
		let mut s = session();
		let children = s.children();
		let cancel = CancellationToken::new();
		let probe = {
			let cancel = cancel.clone();
			let children = children.clone();
			async move {
				let pid = loop {
					if let Some(&pid) = children.pids().first() {
						break pid;
					}
					tokio::time::sleep(Duration::from_millis(10)).await;
				};
				// SAFETY: getpgid/getsid/getpgrp only read process ids.
				let ids = unsafe { (libc::getpgid(pid), libc::getsid(pid), libc::getpgrp()) };
				cancel.cancel();
				(pid, ids)
			}
		};
		// The sleep (600 s, `testkit::child::LIFETIME`) outlives the test
		// runner's bound, so only the cancel ends it.
		let sleep = format!("{} 600", crate::testkit::child::on_path("sleep"));
		let (outcome, (pid, (pgid, sid, own_group))) =
			tokio::join!(s.run(&sleep, RunStdio::default(), cancel.clone()), probe);
		let outcome = outcome.unwrap();
		assert!(outcome.cancelled);
		// 143, not 137: the run ended on the cancel's TERM, inside the
		// session's own grace, rather than by its KILL after it.
		assert_eq!(outcome.status, 143);
		assert_eq!((pgid, sid), (pid, pid), "the external leads its own session");
		assert_ne!(pgid, own_group);
		assert!(children.pids().is_empty(), "no run in flight");
		// Waits as long as that takes: a sleep the cancel did not reach hangs
		// the test until the runner's timeout.
		while crate::sys::proc::info(pid)
			.is_some_and(|p| p.state != crate::sys::proc::ProcState::Zombie)
		{
			tokio::time::sleep(Duration::from_millis(20)).await;
		}
		// The session is still usable.
		assert_eq!(sh(&mut s, "echo ok").await.stdout, "ok\n");
	}

	/// A cancel the TERM trap catches is escalated to KILL. The cancel comes
	/// once the script says its trap is set: a cancel that reaches the run
	/// before the `trap` command ends it by the TERM itself (143), and a
	/// fixed 200 ms delay lost that race on a loaded machine.
	#[tokio::test(flavor = "multi_thread")]
	async fn trapped_term_escalates_to_kill() {
		let mut s = session();
		let cancel = CancellationToken::new();
		let (reader, writer) = io::pipe().unwrap();
		let stdio = RunStdio {
			stdout: Some(std::fs::File::from(std::os::fd::OwnedFd::from(writer))),
			..RunStdio::default()
		};
		let trigger = cancel.clone();
		let armed = std::thread::spawn(move || {
			let mut line = String::new();
			let _ = io::BufRead::read_line(&mut io::BufReader::new(reader), &mut line);
			trigger.cancel();
			line
		});
		// The TERM trap loops for ever, so only the KILL ends the run (137); a
		// cancel that never escalated would hang the test until the runner's
		// bound.
		let outcome = s
			.run("trap 'while :; do :; done' TERM; echo armed; while :; do :; done", stdio, cancel)
			.await
			.unwrap();
		assert_eq!(armed.join().unwrap(), "armed\n", "the cancel came once the trap was set");
		assert!(outcome.cancelled);
		assert_eq!(outcome.status, 137);
	}

	#[test]
	fn signals_to_pi_and_its_ancestors_are_refused() {
		use crate::host::check_signal_target;
		let me = i32::try_from(std::process::id()).unwrap();
		// SAFETY: getppid/getpgrp have no preconditions.
		let (parent, group) = unsafe { (libc::getppid(), libc::getpgrp()) };
		for pid in [me, parent, 0, -1, -group] {
			let err = check_signal_target(pid).unwrap_err();
			assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "pid {pid}");
		}
		let mut child = std::process::Command::new("/bin/sleep")
			.arg("5")
			.spawn()
			.unwrap();
		let pid = i32::try_from(child.id()).unwrap();
		assert!(check_signal_target(pid).is_ok());
		child.kill().unwrap();
		child.wait().unwrap();
	}

	/// A builtin's write that a descriptor's writer thread took and that
	/// then failed (nothing reads the pipe any more) fails that builtin: a
	/// write ends only at its flush, so `echo` reports the write error and
	/// exits 1, and the failure is never lost. The writer thread is forced
	/// in this test's child process, as Darwin always uses it.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_write_that_fails_after_its_hand_off_fails_its_builtin() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::a_write_that_fails_after_its_hand_off_fails_its_builtin"),
			|| {
				let runtime = tokio::runtime::Builder::new_multi_thread()
					.worker_threads(1)
					.enable_all()
					.build()
					.unwrap();
				let errors = runtime.block_on(async {
					let mut s = session();
					let (reader, writer) = io::pipe().unwrap();
					drop(reader);
					let (mut err_r, err_w) = io::pipe().unwrap();
					let errors = std::thread::spawn(move || {
						let mut e = String::new();
						err_r.read_to_string(&mut e).unwrap();
						e
					});
					let stdio = RunStdio {
						stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
						stdout: Some(std::fs::File::from(std::os::fd::OwnedFd::from(writer))),
						stderr: Some(std::fs::File::from(std::os::fd::OwnedFd::from(err_w))),
					};
					tokio::time::timeout(
						std::time::Duration::from_secs(10),
						s.run(
							"trap '' PIPE; echo y; echo \"status=$?\" >&2",
							stdio,
							CancellationToken::new(),
						),
					)
					.await
					.unwrap_or_else(|_| panic!("DEADLINE fired: the run did not return within 10 s"))
					.unwrap();
					errors.join().unwrap()
				});
				assert!(errors.contains("status=1"), "echo's status: {errors:?}");
				assert!(errors.contains("Broken pipe"), "echo reports its write error: {errors:?}");
			},
		);
	}

	/// Runs `script` with fd 2 a full pipe, on the writer-thread route (the
	/// test's child process), and fd 1 a regular file, which holds a
	/// command's line as soon as the command wrote it. Nothing reads the pipe
	/// until the shell is first seen waiting and again 2 s later
	/// ([`held::while_the_shell_waits`]), so what a command hands to its
	/// writer thread stays there: a later command's line on fd 1 at either
	/// look shows that the later command ran before
	/// the earlier command's output was out. Then the pipe is drained, and the
	/// later command must run. With `traced`, the run has a trace. Returns
	/// fd 1 while the pipe was held, fd 1 at the end, and what the drained
	/// pipe held after its fill.
	#[cfg(target_os = "linux")]
	fn run_with_held_stderr(script: &str, traced: bool) -> (String, String, String) {
		use std::os::fd::{AsRawFd, OwnedFd};

		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(2)
			.enable_all()
			.build()
			.unwrap();
		let (mut held_r, held_w) = io::pipe().unwrap();
		// SAFETY: `F_GETPIPE_SZ` takes no argument; `held_w` owns the fd.
		let capacity =
			usize::try_from(unsafe { libc::fcntl(held_w.as_raw_fd(), libc::F_GETPIPE_SZ) }).unwrap();
		std::io::Write::write_all(&mut &held_w, &vec![b'q'; capacity]).unwrap();
		let dir = tempfile::tempdir().unwrap();
		let out = dir.path().join("out");
		let out_w = std::fs::File::create(&out).unwrap();
		let (driver, writers, seen) = (runtime.handle().clone(), held::writer_threads(), out.clone());
		let held_thread = std::thread::spawn(move || {
			let while_held = held::while_the_shell_waits(&driver, &writers, || {
				std::fs::read_to_string(&seen).unwrap()
			})
			.map(|looks| looks.concat());
			let mut all = Vec::new();
			held_r.read_to_end(&mut all).unwrap();
			(while_held, all)
		});
		runtime.block_on(async {
			let mut s = session();
			let stdio = RunStdio {
				stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
				stdout: Some(out_w),
				stderr: Some(std::fs::File::from(OwnedFd::from(held_w))),
			};
			let events = if traced {
				Some(Arc::new(crate::bash::trace::RunTrace::new(script)) as Arc<dyn EventSink>)
			} else {
				None
			};
			let options = RunOptions { events, ..RunOptions::new(script) };
			let run = s.run_with(options, stdio, CancellationToken::new());
			let _ = tokio::time::timeout(std::time::Duration::from_secs(20), run).await;
		});
		drop(runtime);
		let (while_held, all) = held_thread.join().unwrap();
		let held = while_held.unwrap_or_else(|missed| panic!("{missed}"));
		let end = std::fs::read_to_string(&out).unwrap();
		(held, end, String::from_utf8_lossy(&all[capacity.min(all.len())..]).into_owned())
	}

	/// One held-stderr case in the test's own child process: `after` is
	/// absent while fd 2 is held, when the shell is first seen waiting and
	/// still 2 s later, and present once it drains, and the held text `held`
	/// reached fd 2.
	#[cfg(target_os = "linux")]
	fn next_command_waits_for_held_stderr(test: &str, script: &str, held: &str) {
		next_command_waits_for_held_stderr_traced(test, script, held, false);
	}

	/// [`next_command_waits_for_held_stderr`], with a trace when `traced`.
	#[cfg(target_os = "linux")]
	fn next_command_waits_for_held_stderr_traced(
		test: &str,
		script: &str,
		held: &str,
		traced: bool,
	) {
		crate::sys::in_blocking_writer_process(test, || {
			let (while_held, end, drained) = run_with_held_stderr(script, traced);
			assert!(
				!while_held.contains("after"),
				"the next command ran before the earlier command's output was out: {while_held:?}"
			);
			assert!(end.contains("after"), "the next command never ran once fd 2 drained: {end:?}");
			assert!(drained.contains(held), "the held output never reached fd 2: {drained:?}");
		});
	}

	/// A diagnostic (`Kernel::diag`, written by `flush_out`).
	#[cfg(target_os = "linux")]
	#[test]
	fn a_held_diagnostic_keeps_the_next_command_from_running() {
		next_command_waits_for_held_stderr(
			concat!(module_path!(), "::a_held_diagnostic_keeps_the_next_command_from_running"),
			"nosuchcmd; echo after",
			"not found",
		);
	}

	/// The same under a trace, where the command's stderr is tagged with the
	/// command ([`crate::bash::FdRef::with_tag`]): the settle reaches the
	/// tagged fd's file.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_held_diagnostic_under_a_trace_keeps_the_next_command_from_running() {
		next_command_waits_for_held_stderr_traced(
			concat!(
				module_path!(),
				"::a_held_diagnostic_under_a_trace_keeps_the_next_command_from_running"
			),
			"nosuchcmd; echo after",
			"not found",
			true,
		);
	}

	/// An xtrace line, written by `flush_out` before the command it traces.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_held_xtrace_line_keeps_its_command_from_running() {
		next_command_waits_for_held_stderr(
			concat!(module_path!(), "::a_held_xtrace_line_keeps_its_command_from_running"),
			"set -x; echo after",
			"+ echo after",
		);
	}

	/// `suspend`'s refusal (`extras::Refusal`).
	#[cfg(target_os = "linux")]
	#[test]
	fn a_held_refusal_keeps_the_next_command_from_running() {
		next_command_waits_for_held_stderr(
			concat!(module_path!(), "::a_held_refusal_keeps_the_next_command_from_running"),
			"suspend; echo after",
			"suspend",
		);
	}

	/// `fc -s`'s echo of the command it runs again.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_held_fc_echo_keeps_its_command_from_running() {
		next_command_waits_for_held_stderr(
			concat!(module_path!(), "::a_held_fc_echo_keeps_its_command_from_running"),
			"history -s 'echo after'; fc -s",
			"echo after",
		);
	}

	/// A tool's message (`tools::Out`, `nohup` without an operand).
	#[cfg(target_os = "linux")]
	#[test]
	fn a_held_tool_message_keeps_the_next_command_from_running() {
		next_command_waits_for_held_stderr(
			concat!(module_path!(), "::a_held_tool_message_keeps_the_next_command_from_running"),
			"nohup; echo after",
			"nohup",
		);
	}

	/// A diagnostic of a failed redirection of a compound command, held on
	/// the redirection's target, keeps the next command from running: the
	/// restore puts fd 2 back (here `/dev/null`, which takes everything at
	/// once) before the held entry settles, so the settle must wait on the
	/// file that took the bytes (fd 3, the held pipe), not on fd 2.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_held_diagnostic_on_a_restored_fd_keeps_the_next_command_from_running() {
		next_command_waits_for_held_stderr(
			concat!(
				module_path!(),
				"::a_held_diagnostic_on_a_restored_fd_keeps_the_next_command_from_running"
			),
			"exec 3>&2 2>/dev/null; { :; } 2>&3 >/nonexistent/out; echo after",
			"nonexistent",
		);
	}

	/// Runs `script` with fd `gone` (1 or 2) a pipe nothing reads, on the
	/// writer-thread route (the test's child process): what the other stream
	/// got, and how many chunks the writer threads failed.
	#[cfg(target_os = "linux")]
	fn run_into_a_readerless_pipe(script: &str, gone: i32) -> (String, usize) {
		use std::os::fd::OwnedFd;

		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		runtime.block_on(async {
			let mut s = session();
			let (reader, readerless) = io::pipe().unwrap();
			drop(reader);
			let (mut other_r, other_w) = io::pipe().unwrap();
			let other = std::thread::spawn(move || {
				let mut text = String::new();
				other_r.read_to_string(&mut text).unwrap();
				text
			});
			let (stdout, stderr) = if gone == 1 {
				(readerless, other_w)
			} else {
				(other_w, readerless)
			};
			let stdio = RunStdio {
				stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
				stdout: Some(std::fs::File::from(OwnedFd::from(stdout))),
				stderr: Some(std::fs::File::from(OwnedFd::from(stderr))),
			};
			tokio::time::timeout(
				std::time::Duration::from_secs(10),
				s.run(script, stdio, CancellationToken::new()),
			)
			.await
			.unwrap_or_else(|_| panic!("DEADLINE fired: the run did not return within 10 s"))
			.unwrap();
			let text = other.join().unwrap();
			(text, crate::sys::CHUNKS_FAILED.load(std::sync::atomic::Ordering::SeqCst))
		})
	}

	/// A builtin's output of four chunks stops at the first one that fails:
	/// bash stops at its first failed `write(2)`. Handing off the rest sends
	/// a FIFO's next reader the tail without the head, or blocks the builtin
	/// on the tail before it reports the failure.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_builtin_stops_at_its_first_failed_chunk() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::a_builtin_stops_at_its_first_failed_chunk"),
			|| {
				let (errors, failed) = run_into_a_readerless_pipe(
					"trap '' PIPE; big=$(printf '%0200000d' 0); echo \"$big\"; echo \"status=$?\" >&2",
					1,
				);
				assert!(errors.contains("status=1"), "echo's status: {errors:?}");
				assert_eq!(errors.matches("Broken pipe").count(), 1, "one write error: {errors:?}");
				assert_eq!(failed, 1, "chunks handed off after the first one failed");
			},
		);
	}

	/// A diagnostic of two chunks (`Kernel::diag`, written by `flush_out`)
	/// stops at the first one that fails, and the next command runs.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_diagnostic_stops_at_its_first_failed_chunk() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::a_diagnostic_stops_at_its_first_failed_chunk"),
			|| {
				let (out, failed) = run_into_a_readerless_pipe(
					"big=$(printf '%070000d' 0); \"$big\"; echo \"after=$?\"",
					2,
				);
				assert!(out.contains("after=127"), "the next command: {out:?}");
				assert_eq!(failed, 1, "chunks handed off after the first one failed");
			},
		);
	}

	/// A tool's message of two chunks (`tools::Out`, `timeout`'s usage
	/// error naming its operand) stops at the first one that fails, and the
	/// next command runs.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_tool_message_stops_at_its_first_failed_chunk() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::a_tool_message_stops_at_its_first_failed_chunk"),
			|| {
				let (out, failed) = run_into_a_readerless_pipe(
					"timeout \"$(printf '%070000d' 0)x\" true; echo \"after=$?\"",
					2,
				);
				assert!(out.contains("after=125"), "the next command: {out:?}");
				assert_eq!(failed, 1, "chunks handed off after the first one failed");
			},
		);
	}

	/// zsh/system observes the completed write, not the writer thread's
	/// acceptance of a chunk that then fails.
	#[cfg(target_os = "linux")]
	#[test]
	fn syswrite_reports_a_failed_handed_off_chunk_and_zero_written_bytes() {
		crate::sys::in_blocking_writer_process(
			concat!(
				module_path!(),
				"::syswrite_reports_a_failed_handed_off_chunk_and_zero_written_bytes"
			),
			|| {
				let (errors, failed) = run_into_a_readerless_pipe(
					r#"zsh -c 'zmodload zsh/system; syswrite -c count y; code=$?; print -r -- "status=$code bytes=$count" >&2'"#,
					1,
				);
				assert!(errors.contains("status=2 bytes=0"), "{errors:?}");
				assert_eq!(failed, 1);
			},
		);
	}

	/// A marked write still records the visible bytes under the command
	/// that wrote them, including the builtin fast path and native relay.
	#[cfg(target_os = "linux")]
	#[test]
	fn marked_writes_keep_visible_output_and_its_command_producers() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::marked_writes_keep_visible_output_and_its_command_producers"),
			|| {
				let runtime = tokio::runtime::Builder::new_multi_thread()
					.worker_threads(2)
					.enable_all()
					.build()
					.unwrap();
				runtime.block_on(async {
					let mut session = session();
					let (captured, trace) =
						trace_capture(&mut session, "echo one; printf two; /usr/bin/printf three").await;
					assert_eq!(captured.stdout, "one\ntwothree");
					let snapshot = trace.snapshot();
					assert_eq!(trace_output(&snapshot), captured.stdout);
					for event in &snapshot.history {
						if let crate::bash::trace::history::HistoryData::Output { .. } = &event.data {
							let source = producer_source(&snapshot, event);
							assert!(
								source == b"echo one"
									|| source == b"printf two"
									|| source == b"/usr/bin/printf three",
								"output has the wrong producer: {:?}",
								String::from_utf8_lossy(source),
							);
						}
					}
				});
			},
		);
	}

	/// Handed-off stdout bytes that the pipe then refused are not visible
	/// trace output; the write error `echo` reports on stderr is, on fd 2.
	#[cfg(target_os = "linux")]
	#[test]
	fn marked_writes_do_not_trace_bytes_a_pipe_refused() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::marked_writes_do_not_trace_bytes_a_pipe_refused"),
			|| {
				use crate::bash::trace::history::HistoryData;

				let runtime = tokio::runtime::Builder::new_multi_thread()
					.worker_threads(1)
					.enable_all()
					.build()
					.unwrap();
				runtime.block_on(async {
					let mut session = session();
					let command = "trap '' PIPE; echo rejected";
					let trace = Arc::new(crate::bash::trace::RunTrace::new(command));
					let (reader, writer) = io::pipe().unwrap();
					drop(reader);
					let stdio = RunStdio {
						stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
						stdout: Some(std::fs::File::from(std::os::fd::OwnedFd::from(writer))),
						stderr: Some(std::fs::File::create("/dev/null").unwrap()),
					};
					let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new(command) };
					let outcome = session
						.run_with(options, stdio, CancellationToken::new())
						.await
						.unwrap();
					assert_eq!(outcome.status, 1);
					let (mut stdout, mut stderr) = (BString::default(), BString::default());
					for entry in &trace.snapshot().history {
						match &entry.data {
							HistoryData::Output { text, fd: 1, .. } => stdout.extend_from_slice(text),
							HistoryData::Output { text, fd: 2, .. } => stderr.extend_from_slice(text),
							HistoryData::Output { fd, .. } => panic!("output traced on fd {fd}"),
							_ => {},
						}
					}
					assert_eq!(stdout, "", "refused stdout bytes were traced");
					assert!(
						String::from_utf8_lossy(&stderr).contains("Broken pipe"),
						"the write error was not traced on fd 2: {stderr:?}"
					);
				});
			},
		);
	}

	/// Concurrent producers on the merged capture retain the byte order
	/// of the shared kernel pipe on the writer-thread route.
	#[cfg(target_os = "linux")]
	#[test]
	fn marked_writes_keep_concurrent_stdout_stderr_in_trace_order() {
		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::marked_writes_keep_concurrent_stdout_stderr_in_trace_order"),
			|| {
				let runtime = tokio::runtime::Builder::new_multi_thread()
					.worker_threads(2)
					.enable_all()
					.build()
					.unwrap();
				runtime.block_on(async {
					let mut session = session();
					let (captured, trace) =
						trace_capture(&mut session, "{ printf a; } & { printf b >&2; } & wait").await;
					assert!(captured.stdout == "ab" || captured.stdout == "ba", "{:?}", captured.stdout);
					assert_eq!(trace_output(&trace.snapshot()), captured.stdout);
				});
			},
		);
	}

	/// Runs `script` with stdout a pipe the test filled with 'P's before the
	/// run, so a write through a zsh multios tee on stdout stays in the tee's
	/// queue; a reader starts 300 ms after the run did and reads to the end.
	/// Returns what stdout got after the 'P's.
	#[cfg(target_os = "linux")]
	fn stdout_after_a_full_pipe(script: &str) -> Vec<u8> {
		use std::{
			io::Write,
			os::fd::{AsRawFd, OwnedFd},
		};

		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		runtime.block_on(async {
			let mut s = session();
			let (mut out_r, out_w) = io::pipe().unwrap();
			let mut out_w = std::fs::File::from(OwnedFd::from(out_w));
			let fd = out_w.as_raw_fd();
			// SAFETY: fcntl on a descriptor this test owns.
			let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
			// SAFETY: as above.
			unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
			let mut filled = 0;
			loop {
				match out_w.write(&[b'P'; 4096]) {
					Ok(n) => filled += n,
					Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
					Err(e) => panic!("filling stdout: {e}"),
				}
			}
			// SAFETY: as above.
			unsafe { libc::fcntl(fd, libc::F_SETFL, flags) };
			let reader = std::thread::spawn(move || {
				std::thread::sleep(std::time::Duration::from_millis(300));
				let mut got = Vec::new();
				out_r.read_to_end(&mut got).unwrap();
				got
			});
			let stdio = RunStdio {
				stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
				stdout: Some(out_w),
				stderr: Some(
					std::fs::OpenOptions::new()
						.write(true)
						.open("/dev/null")
						.unwrap(),
				),
			};
			tokio::time::timeout(
				std::time::Duration::from_secs(60),
				s.run(script, stdio, CancellationToken::new()),
			)
			.await
			.unwrap_or_else(|_| panic!("the run did not return within 60 s"))
			.unwrap();
			drop(s);
			let got = reader.join().unwrap();
			assert!(
				got.len() >= filled && got[..filled].iter().all(|&b| b == b'P'),
				"stdout lost the {filled} 'P's the test wrote first"
			);
			got[filled..].to_vec()
		})
	}

	// Failure mode: `syswrite` through a zsh multios tee counted what the
	// tee had only queued as written and ended; the group's redirections
	// closed the tee, and what its queue held was lost (with 1 MiB, 983,040
	// of 1,048,576 bytes came out). A descriptor write now ends once every
	// target of the tee has its bytes.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_syswrite_through_a_multios_tee_is_out_before_the_tee_closes() {
		let got = stdout_after_a_full_pipe(
			"emulate zsh -c 'zmodload zsh/system; { syswrite -o 1 END; } >&1 >/dev/null'",
		);
		assert_eq!(String::from_utf8_lossy(&got), "END");
	}

	// Failure mode: as above for `sysread -o`, which writes what it read
	// through the same descriptor write call.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_sysread_writing_through_a_multios_tee_is_out_before_the_tee_closes() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("in");
		std::fs::write(&path, "END").unwrap();
		let got = stdout_after_a_full_pipe(&format!(
			"emulate zsh -c 'zmodload zsh/system; {{ sysread -i 3 -o 1; }} 3<{} >&1 >/dev/null'",
			path.display()
		));
		assert_eq!(String::from_utf8_lossy(&got), "END");
	}

	// Failure mode: a builtin's output written at once (`write_now`, a
	// bash-mode `printf` with nothing queued before it) counted what a zsh
	// multios tee had only queued as written, so it was never settled; the
	// run ended, the shell's stdout (the tee `exec` made) closed, and the
	// bytes were lost. A tee's write now has a mark, which hands the output
	// to the staged writer that settles it.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_builtin_written_at_once_through_a_multios_tee_is_out_before_the_run_ends() {
		let got = stdout_after_a_full_pipe("emulate zsh -c 'exec >&1 >/dev/null'\nprintf %s END");
		assert_eq!(String::from_utf8_lossy(&got), "END");
	}

	/// The guard fails closed: with no descriptor left to read the process
	/// table, a signal at the shell's parent is still refused (the kernel
	/// names the parent), and so is one at any other process, with the
	/// reason, since it may be an ancestor above. The unreadable case runs
	/// in a child test process ([`crate::sys::proc::short_of_descriptors`]);
	/// first, the control: with every process readable, the parent is
	/// refused and the unrelated `sleep` is not.
	#[cfg(target_os = "linux")]
	#[test]
	fn signals_are_refused_while_the_ancestors_cannot_be_read() {
		use crate::{host::check_signal_target, sys::proc::short_of_descriptors};
		let mut child = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sleep")
				.arg(crate::testkit::child::LIFETIME.as_secs().to_string()),
		)
		.spawn()
		.unwrap();
		let pid = child.id();
		// SAFETY: getppid has no preconditions.
		let parent = unsafe { libc::getppid() };
		let readable =
			(check_signal_target(parent), check_signal_target(i32::try_from(pid).unwrap()));
		let probed =
			short_of_descriptors::run("session::tests::signal_target_with_no_descriptor_left", pid);
		child.kill().unwrap();
		child.wait().unwrap();
		assert_eq!(readable.0.unwrap_err().kind(), io::ErrorKind::PermissionDenied, "the parent");
		assert!(readable.1.is_ok(), "the unrelated sleep {pid}: {:?}", readable.1);
		probed.unwrap();
	}

	/// Run by [`signals_are_refused_while_the_ancestors_cannot_be_read`] in
	/// a child process with no descriptor left.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run in a child process by signals_are_refused_while_the_ancestors_cannot_be_read"]
	fn signal_target_with_no_descriptor_left() {
		use crate::{host::check_signal_target, sys::proc::short_of_descriptors};
		let Some(sleep) = short_of_descriptors::pid() else {
			return;
		};
		// SAFETY: getppid has no preconditions.
		let parent = unsafe { libc::getppid() };
		short_of_descriptors::leave_none();
		let me = i32::try_from(std::process::id()).unwrap();
		assert!(crate::sys::proc::info(me).is_none(), "/proc/{me}/stat could still be read");
		assert!(crate::sys::proc::info(parent).is_none(), "/proc/{parent}/stat could still be read");
		let err =
			check_signal_target(parent).expect_err("the signal at the unreadable parent went through");
		assert_eq!(err.to_string(), "refusing to signal the shell process");
		let err = check_signal_target(sleep)
			.expect_err("the signal went through while the ancestors were unread");
		assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
		let said = format!(
			"cannot read process {parent} to check it is not the shell's ancestor: Too many open \
			 files"
		);
		assert_eq!(err.to_string(), said);
	}

	/// Without `/proc` (every read of `/proc/<pid>/stat` is `ENOENT`,
	/// simulated) the shell cannot walk its own ancestors, so the guard has
	/// nothing to check: a signal at any process but this one and its group
	/// goes through, as in a shell without the guard.
	#[cfg(target_os = "linux")]
	#[test]
	fn without_proc_the_guard_refuses_only_this_process() {
		use crate::{host::check_signal_target, sys::proc::fail_reads};
		let mut child = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sleep").arg("600"),
		)
		.spawn()
		.unwrap();
		let pid = i32::try_from(child.id()).unwrap();
		let me = i32::try_from(std::process::id()).unwrap();
		let checked = {
			let _absent = fail_reads(vec![(None, libc::ENOENT)]);
			(check_signal_target(pid), check_signal_target(me), check_signal_target(0))
		};
		child.kill().unwrap();
		child.wait().unwrap();
		assert!(checked.0.is_ok(), "the sleep {pid}: {:?}", checked.0);
		assert!(checked.1.is_err() && checked.2.is_err(), "this process and its group: {checked:?}");
	}

	/// With `/proc` mounted, an ancestor whose read fails with `ENOENT`
	/// while a signal still reaches it (simulated for the shell's parent) is
	/// unread, not gone: in our pid namespace that is a race with its exit or
	/// a reuse of its pid, so every signal is refused, naming the pid and the
	/// error.
	#[cfg(target_os = "linux")]
	#[test]
	fn an_ancestor_read_enoent_while_proc_is_mounted_refuses_every_signal() {
		use crate::{host::check_signal_target, sys::proc::fail_reads};
		let mut child = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sleep").arg("600"),
		)
		.spawn()
		.unwrap();
		let pid = i32::try_from(child.id()).unwrap();
		// SAFETY: getppid has no preconditions.
		let parent = unsafe { libc::getppid() };
		let checked = {
			let _unread = fail_reads(vec![(Some(parent), libc::ENOENT)]);
			check_signal_target(pid)
		};
		child.kill().unwrap();
		child.wait().unwrap();
		let err = checked.expect_err("the signal went through while the parent was unread");
		let said = format!(
			"cannot read process {parent} to check it is not the shell's ancestor: No such file or \
			 directory"
		);
		assert_eq!((err.kind(), err.to_string()), (io::ErrorKind::PermissionDenied, said));
	}

	/// [`crate::sys::proc::read`] proves a process out of reach only when no
	/// signal of ours reaches it: a reaped child is, whatever the read said
	/// (`ESRCH`, or a refusal: `ENOENT`, `EACCES`, `EPERM`); a refused read of
	/// a running child we may signal is not (no `/proc`, another pid
	/// namespace's, a set-user-ID child), nor is a failure that proves nothing
	/// (`EMFILE`).
	#[cfg(unix)]
	#[test]
	fn a_failed_read_proves_a_process_out_of_reach_only_when_no_signal_reaches_it() {
		let mut child = crate::testkit::child::dies_with_this_process(
			std::process::Command::new("sleep")
				.arg(crate::testkit::child::LIFETIME.as_secs().to_string()),
		)
		.spawn()
		.unwrap();
		let pid = i32::try_from(child.id()).unwrap();
		let running = crate::sys::proc::read(pid);
		let reach = |errno| crate::sys::proc::out_of_reach(pid, &io::Error::from_raw_os_error(errno));
		let refused_while_running =
			[libc::ENOENT, libc::EACCES, libc::EPERM, libc::EMFILE].map(reach);
		child.kill().unwrap();
		child.wait().unwrap();
		assert!(matches!(&running, Ok(Some(found)) if found.pid == pid), "{running:?}");
		assert_eq!(
			refused_while_running, [false; 4],
			"ENOENT, EACCES, EPERM, EMFILE for a running child"
		);
		for errno in [libc::ESRCH, libc::ENOENT, libc::EACCES, libc::EPERM] {
			assert!(reach(errno), "errno {errno} for the reaped child");
		}
		assert!(!reach(libc::EMFILE), "EMFILE proves nothing, even for the reaped child");
		assert!(matches!(crate::sys::proc::read(pid), Ok(None)), "the reaped child");
	}
}
