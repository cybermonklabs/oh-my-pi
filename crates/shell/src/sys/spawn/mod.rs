//! The reference spawner: every external runs in its own process group
//! (Unix) or Job Object (Windows), so a cancel or a job pause reaches the
//! whole tree, and nothing it started outlives a cancel unnoticed. The
//! exception is [`Sessions::Inherit`] (standalone shells): externals share
//! the host's group, and group-wide operations narrow to the external's pid.
//!
//! **Lifecycle of an [`ExtProc`] it returns.**
//! - A waiter observes the exit without reaping it (Unix `waitid(WNOWAIT)`): an
//!   exited pipeline leader keeps its process group alive for later
//!   `PgroupSpec::Join` stages, and a group signal can never reach a recycled
//!   pid while the `ExtProc` exists. The waiter is a thread, or under
//!   [`Exits::Park`] (Linux) the engine thread itself, parked in a
//!   [`Parker`](crate::sys::Parker) with the external's pidfd.
//! - [`ExtProc::poll_wait`] is ready once the process has exited *and* its
//!   output pumps have delivered everything (a redirect into a VFS file is
//!   complete when the command is). It also drives the pumps and the shared
//!   input feeds of the external: no thread moves their bytes. Output still
//!   flowing when the `ExtProc` is dropped (an abandoned or detached external)
//!   is delivered to its end of file as adopted work
//!   ([`NativeSpawner::poll_orphans`]); input stops with the `ExtProc`.
//! - Dropping the `ExtProc` after the exit reaps the process. Dropping it while
//!   the process runs *abandons* it (the engine's cancel unwinds this way):
//!   TERM goes to the group at once unless it was already sent, KILL follows
//!   after [`SpawnConfig::grace`] (default 2 s) to the group and to every
//!   straggler still in it, and the process is reaped in the background. `kill
//!   -TERM` from a script never escalates.
//! - A detached external ([`crate::bash::Lineage::detached`], `nohup`) is
//!   released instead: dropping its `ExtProc` signals nothing, the process runs
//!   on and is reaped in the background when it exits, and the leak checks do
//!   not count it.
//!
//! **Busy programs.** Linux refuses to run a program while a process holds
//! it open for writing (`ETXTBSY`). A host runs its shell sessions as
//! threads of one process: while one session writes a program (a
//! redirection to `run.sh` opens it in this process), a child another
//! session forks holds a copy of the write descriptor until its own exec,
//! and the first session's `./run.sh` fails with "Text file busy". bash
//! never meets this race: each of its sessions is a process of its own,
//! which no other session's fork copies. [`NativeSpawner::start`] reports
//! such a spawn as [`Started::Busy`], with no process left of it, and
//! [`Started::settle`] tries it again after each wait of [`BUSY_WAITS_MS`]
//! on the host's timers, so no thread waits. The child of a spawn that
//! applies its own redirections ([`SpawnSpec::redirs`]) is already the
//! program's process (its pid is `$!`, its FIFO opens are done): that child
//! tries again itself, holding only the descriptors the program will. The
//! external that gives a background job its `$!` gets such a child too
//! ([`crate::bash::OnBusy::Child`]): `$!` is known at once, as bash's
//! forked child is `$!` before its exec.
//!
//! **Leak checks.** The spawner remembers every group (session, job) it
//! created; [`NativeSpawner::leftovers`] lists the processes still in them,
//! [`NativeSpawner::kill_leftovers`] kills those. The testkit calls them after
//! each case.

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;
use std::{
	fmt, fs, io,
	sync::{Arc, Weak},
	task::Context,
	time::Duration,
};

use bstr::BString;
use parking_lot::Mutex;
#[cfg(windows)]
pub(crate) use windows::{break_console_groups, has_console_groups};

/// Whether spawns can track the file changes of their process tree
/// (Linux `seccomp_unotify`).
#[allow(clippy::missing_const_for_fn, reason = "probes the kernel at runtime on Linux")]
pub fn has_seccomp_tracking() -> bool {
	#[cfg(unix)]
	{
		imp::has_seccomp_tracking()
	}
	#[cfg(not(unix))]
	{
		false
	}
}

#[cfg(unix)]
use self::unix as imp;
#[cfg(all(test, unix))]
pub(crate) use self::unix::Escalation;
#[cfg(all(target_os = "linux", any(test, feature = "test-support")))]
#[doc(hidden)]
pub use self::unix::seccomp::timed_waits;
#[cfg(unix)]
pub(crate) use self::unix::{RemoteIo, RemoteLife, RemoteReporter, RemoteSlot, settle_escalations};
#[cfg(windows)]
use self::windows as imp;
use crate::{
	bash::{ExtProc, SpawnSpec, StdioSpec},
	sys::pump::{End, Feed, Pump, os},
};

/// Where a spawned tree reports writes its syscalls make.
pub enum SpawnChanges {
	/// The spawner owns the collector and flushes it when the child exits.
	Child(omp_vfs::ChangeCollector),
	/// The caller owns the collector and flushes it alongside other writers.
	Shared(omp_vfs::ChangeCollector),
}

/// Tell the spawners that the process changed a signal's disposition.
///
/// On macOS they read which signals the host ignores once per change, not
/// per spawn, to reset those in a `posix_spawn` child. Every component that
/// changes a disposition while spawners may run calls it. Linux's vfork and
/// the fork paths reset dispositions from the spec before every exec.
#[allow(clippy::missing_const_for_fn, reason = "the macOS body re-reads signal dispositions")]
pub fn dispositions_changed() {
	#[cfg(target_os = "macos")]
	imp::dispositions_changed();
}

/// Spawns externals for a [`Host`](crate::bash::Host). Cheap to clone; clones
/// share the leak-check registry.
#[derive(Clone)]
pub struct NativeSpawner {
	shared: Arc<Shared>,
}

/// Configuration of a [`NativeSpawner`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpawnConfig {
	/// Time between TERM and KILL when a running external is abandoned, and
	/// on Windows after any TERM (console control events are often ignored).
	/// On Windows TERM hangs up an owned external's console, and the system
	/// ends what still runs on it 5 s later, whatever a longer grace says.
	pub grace:       Duration,
	/// Session layout of externals (Unix; on Windows, whether they get a
	/// private console).
	pub sessions:    Sessions,
	/// Who observes the exits of externals (Linux).
	pub exits:       Exits,
	/// The process umask, when the host knows it (Unix): `None` makes the
	/// spawner read it itself. On macOS, `posix_spawn` can only use this mask;
	/// Linux's vfork child sets the requested mask before exec.
	pub umask:       Option<u32>,
	/// Hand `python` spawns that lead a new session to an interpreter
	/// started ahead of time, which skips its start-up (Unix; `unix/warm.rs`).
	/// Agent hosts; a process shell keeps every external its own.
	pub warm_python: bool,
}

impl SpawnConfig {
	/// The default [`SpawnConfig::grace`].
	pub const DEFAULT_GRACE: Duration = Duration::from_secs(2);
}

impl Default for SpawnConfig {
	fn default() -> Self {
		Self {
			grace:       Self::DEFAULT_GRACE,
			sessions:    Sessions::default(),
			exits:       Exits::default(),
			umask:       None,
			warm_python: false,
		}
	}
}

/// Who observes the exit of a running external.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, strum::IntoStaticStr)]
#[strum(serialize_all = "snake_case")]
pub enum Exits {
	/// A waiter thread per running external blocks in `waitid` and wakes
	/// the engine's waker (threads are pooled). Works with any executor.
	#[default]
	Thread,
	/// Linux: the engine thread waits for the exit itself while it parks in
	/// a [`Parker`](crate::sys::Parker) (a pidfd in its `poll` set), one thread
	/// switch per external fewer in each direction. For hosts whose engine
	/// thread polls the `ExtProc`s and blocks only in [`Parker::park`]
	/// (`obash`). An external falls back to a waiter thread when no parker
	/// exists, `pidfd_open` fails, or it is abandoned while running; a
	/// job-controlled external ([`crate::bash::PgroupSpec::Job`]) always has
	/// one (a pidfd reports exits, not stops); other platforms always use
	/// [`Exits::Thread`].
	///
	/// [`Parker::park`]: crate::sys::Parker::park
	Park,
}

/// Where a Unix external lives relative to the host's session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, strum::IntoStaticStr)]
#[strum(serialize_all = "snake_case")]
pub enum Sessions {
	/// Every external leads a new session (`setsid`), hence its own process
	/// group, without a controlling terminal: reading or configuring a
	/// terminal never stops it with `SIGTTIN`/`SIGTTOU`, and it cannot grab
	/// the host's foreground. `PgroupSpec::Join` stages lead their own
	/// sessions too: a process can never `setpgid`-join a leader in another
	/// session (`EPERM`, the omp-shell lesson). On Windows no external shares
	/// the host's console: an owned job gets a pseudoconsole the spawner holds
	/// while its processes run, a released (`nohup`) one a hidden console of
	/// its own. The default, for agent hosts.
	#[default]
	Detach,
	/// Bash job-control layout: `PgroupSpec::New` leads a process group in the
	/// host's session, `Join` joins the leader's group when that group is
	/// still in this session (otherwise, or on `EPERM`, the stage leads its
	/// own group). Externals in a background group stop when they touch the
	/// terminal; use this only when the host manages the foreground.
	Share,
	/// Non-interactive bash layout: externals stay in the host's process
	/// group and session (no `setpgid`, no `setsid`), so they share its
	/// controlling terminal (`read < /dev/tty` in a nested shell works).
	/// `PgroupSpec::New`/`Join` are ignored. Because the group is the
	/// host's, every group-wide operation narrows to the spawned process
	/// itself: signals, `stop`/`cont` and the abandon escalation reach only
	/// that pid, and leak checks see only it, not processes it forked
	/// (bash's own view of its children). For standalone shells such as
	/// `obash` and the process shell. Job control is the exception: a
	/// [`PgroupSpec::Job`](crate::bash::PgroupSpec::Job) spawn is placed as
	/// under `Share` (its job's group, and the terminal for a foreground
	/// job), so an interactive shell with `MONITOR` set runs every job in
	/// its own group while its other externals stay in the shell's.
	Inherit,
}

/// A process still alive in a group, session or job the spawner created.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Leftover {
	/// OS process id.
	pub pid:   u32,
	/// The group it was found in: process group or session id (Unix; the
	/// pid itself under [`Sessions::Inherit`]), the job's leader pid
	/// (Windows).
	pub group: u32,
	/// Command name (Unix `comm`, Windows image path).
	pub name:  BString,
}

/// Spawner state shared by clones and by the processes it spawned.
struct Shared {
	config: SpawnConfig,
	state:  imp::State,
	/// Engine read ends currently bridged into an OS pipe, alive while an
	/// external holding the pipe is.
	feeds:  Mutex<Vec<Weak<Feed>>>,
}

impl Shared {
	/// The live feed of engine object `fd`, if one exists.
	#[cfg(unix)]
	fn feed_of(&self, fd: &crate::bash::FdRef) -> Option<Arc<Feed>> {
		let mut feeds = self.feeds.lock();
		feeds.retain(|f| f.strong_count() > 0);
		feeds.iter().filter_map(Weak::upgrade).find(|f| f.feeds(fd))
	}

	/// The child's read end of the pipe fed from `end`. An engine fd object
	/// gets one pipe and one pump for every external and fd it is handed to
	/// (see [`Feed`]); the child's `ExtProc` keeps and polls the feed through
	/// `held`. A host file without an OS handle has no identity: it gets its
	/// own pipe.
	///
	/// A feed chosen here can end before its end is duplicated: a feed of
	/// another spawner made for the same object ends it
	/// (`FdRef::read_ahead`). The choice is then made again, with a new feed.
	/// After [`CHOICES`] such ends the spawn fails with an error that says so:
	/// no child gets the end of a feed that ended.
	fn input(
		&self,
		end: End,
		pumps: &mut Vec<Pump>,
		held: &mut Vec<Arc<Feed>>,
	) -> io::Result<fs::File> {
		self.input_chosen(end, pumps, held, |_| {})
	}

	/// [`Self::input`], with `chosen` called on each feed chosen, before its
	/// end is duplicated (tests end it there).
	fn input_chosen(
		&self,
		end: End,
		pumps: &mut Vec<Pump>,
		held: &mut Vec<Arc<Feed>>,
		chosen: impl Fn(&Feed),
	) -> io::Result<fs::File> {
		let End::Fd(fd) = end else {
			return pipe_end(end, true, pumps);
		};
		for _ in 0..CHOICES {
			let mut feeds = self.feeds.lock();
			feeds.retain(|f| f.strong_count() > 0);
			let found = feeds
				.iter()
				.filter_map(Weak::upgrade)
				.find(|f| f.feeds(&fd));
			let feed = if let Some(feed) = found {
				feed
			} else {
				let feed = Arc::new(Feed::new(fd.clone())?);
				feeds.push(Arc::downgrade(&feed));
				feed
			};
			drop(feeds);
			chosen(&feed);
			let Some(child) = feed.child_end()? else {
				continue;
			};
			if !held.iter().any(|h| Arc::ptr_eq(h, &feed)) {
				held.push(feed);
			}
			return Ok(child);
		}
		Err(io::Error::other(format!(
			"the input's feed ended as it was chosen, {CHOICES} times: another spawner's feed of the \
			 same object ends it"
		)))
	}
}

/// How many times [`Shared::input`] chooses a feed that ends as it is chosen.
const CHOICES: usize = 8;

impl NativeSpawner {
	/// A spawner with `config`.
	///
	/// Without [`SpawnConfig::umask`], on Unix other than Linux this reads
	/// the process umask by setting and restoring it (there is no read-only
	/// call); create such spawners before threads that create files start.
	pub fn new(config: SpawnConfig) -> Self {
		Self {
			shared: Arc::new(Shared {
				config,
				#[cfg(unix)]
				state: imp::State::new(config.umask),
				#[cfg(windows)]
				state: imp::State::new(),
				feeds: Mutex::new(Vec::new()),
			}),
		}
	}

	/// The configuration.
	pub fn config(&self) -> SpawnConfig {
		self.shared.config
	}

	/// The process umask read when the spawner was created (Unix; `None`
	/// elsewhere or when it could not be read). A host gives its shells
	/// this mask. On macOS, matching it allows `posix_spawn`.
	#[cfg_attr(
		not(unix),
		expect(clippy::missing_const_for_fn, reason = "the Unix version reads the spawner's state")
	)]
	pub fn umask(&self) -> Option<u32> {
		#[cfg(unix)]
		{
			self.shared.state.umask()
		}
		#[cfg(not(unix))]
		None
	}

	/// Advance the output work of externals whose `ExtProc` is gone: output
	/// pumps of a detached or abandoned external and relays a leftover holds
	/// open deliver to the ends of their streams, as plain pipes would. Inside
	/// a Tokio runtime that work runs as tasks of it; elsewhere it is kept for
	/// whoever calls this (every external's `poll_wait` and a
	/// [`Parker`](crate::sys::Parker) do) and wakes `cx`'s task when it can go
	/// on.
	pub fn poll_orphans(cx: &Context<'_>, key: &mut crate::sys::WaitKey) {
		crate::sys::pump::orphan::poll(cx, key);
	}

	/// Spawn `spec`; see the module docs for the process lifecycle. A program
	/// the kernel refuses as busy fails at once with `ETXTBSY`
	/// ([`NativeSpawner::start`] can try it again).
	///
	/// # Errors
	///
	/// The OS error of the spawn (`NotFound`, `PermissionDenied`, …), or
	/// `InvalidInput` for arguments the OS cannot represent (interior NUL;
	/// non-UTF-8 on Windows). On Windows an extra fd reaches the child only
	/// as the named pipe its `/dev/fd/N` argument becomes.
	pub fn spawn(&self, spec: SpawnSpec<'_>) -> io::Result<Box<dyn ExtProc>> {
		self.spawn_tracked(spec, None)
	}

	/// [`Self::spawn`], reporting the files the process tree changes to
	/// `changes` where seccomp tracking is available
	/// ([`has_seccomp_tracking`]); `changes` says who flushes it.
	///
	/// # Errors
	///
	/// As [`Self::spawn`].
	pub fn spawn_tracked(
		&self,
		spec: SpawnSpec<'_>,
		changes: Option<SpawnChanges>,
	) -> io::Result<Box<dyn ExtProc>> {
		self.start_tracked(spec, false, changes).immediate()
	}

	/// [`Self::spawn`] for a program whose resource usage is reported
	/// (`time`). On Linux the program runs under a helper process, the
	/// [`ExtProc`]'s process, so that its peak resident set size
	/// ([`ExtProc::usage`]) is its own: a process exec'd straight from the
	/// host keeps the host's peak as its own. The helper shares the
	/// program's process group and exits as the program did; where it
	/// cannot run, or the spawn signals the program's pid alone
	/// ([`Sessions::Inherit`] outside job control), this is a plain spawn.
	///
	/// # Errors
	///
	/// As [`Self::spawn`].
	pub fn spawn_measured(&self, spec: SpawnSpec<'_>) -> io::Result<Box<dyn ExtProc>> {
		self.spawn_measured_tracked(spec, None)
	}

	/// [`Self::spawn_measured`] with [`Self::spawn_tracked`]'s tracking.
	///
	/// # Errors
	///
	/// As [`Self::spawn`].
	pub fn spawn_measured_tracked(
		&self,
		spec: SpawnSpec<'_>,
		changes: Option<SpawnChanges>,
	) -> io::Result<Box<dyn ExtProc>> {
		self.start_tracked(spec, true, changes).immediate()
	}

	/// First try, keeping a busy program for an asynchronous retry.
	pub(crate) fn start(&self, spec: SpawnSpec<'_>) -> Started {
		self.start_tracked(spec, false, None)
	}

	/// First try with resource measurement and file-change tracking.
	pub(crate) fn start_tracked(
		&self,
		spec: SpawnSpec<'_>,
		measured: bool,
		changes: Option<SpawnChanges>,
	) -> Started {
		self.start_tracked_with_child_open(spec, measured, changes, None)
	}

	pub(crate) fn start_tracked_with_child_open(
		&self,
		spec: SpawnSpec<'_>,
		measured: bool,
		changes: Option<SpawnChanges>,
		child_open: Option<omp_vfs::NativeChildOpen>,
	) -> Started {
		#[cfg(any(test, feature = "test-support"))]
		crate::sys::work::spawned();
		#[cfg(unix)]
		{
			imp::start(&self.shared, spec, measured, changes, child_open)
		}
		#[cfg(windows)]
		{
			let _ = (measured, child_open);
			drop(changes);
			Started::Done(imp::spawn(&self.shared, spec))
		}
	}

	/// The descriptors of an external a helper process starts for the
	/// shell, with this process's pumps for the engine objects among them
	/// (`crate::process`'s helpers).
	///
	/// # Errors
	///
	/// When a pipe or the null device cannot be opened.
	#[cfg(unix)]
	pub(crate) fn remote_io(
		&self,
		stdio: [StdioSpec; 3],
		extra_fds: Vec<(i32, StdioSpec)>,
	) -> io::Result<imp::RemoteIo> {
		imp::remote_io(&self.shared, stdio, extra_fds)
	}

	/// Processes still alive in the groups, sessions (Unix) or jobs
	/// (Windows) this spawner created, excluding zombies and the calling
	/// process. Empty after a clean case.
	pub fn leftovers(&self) -> io::Result<Vec<Leftover>> {
		imp::leftovers(&self.shared)
	}

	/// Kill (`SIGKILL`, `TerminateJobObject`) every [`leftover`] and return
	/// them. Unix kills are identity-pinned: a pid recycled since the scan is
	/// never hit.
	///
	/// [`leftover`]: NativeSpawner::leftovers
	pub fn kill_leftovers(&self) -> io::Result<Vec<Leftover>> {
		imp::kill_leftovers(&self.shared)
	}

	/// What the abandon escalation of each external this spawner dropped
	/// while it ran (or before the engine collected its exit) did, as it
	/// recorded it, in the order they were dropped.
	#[cfg(all(test, unix))]
	pub(crate) fn escalations(&self) -> Vec<imp::Escalation> {
		self.shared.state.escalations()
	}
}

impl Default for NativeSpawner {
	fn default() -> Self {
		Self::new(SpawnConfig::default())
	}
}

impl fmt::Debug for NativeSpawner {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("NativeSpawner")
			.field("config", &self.shared.config)
			.finish_non_exhaustive()
	}
}

/// The waits, in milliseconds, before each new try of a spawn whose program
/// the kernel refused as busy (`ETXTBSY`): 1023 ms in all.
///
/// The copy of a write descriptor that makes a program busy lives only from
/// another session's fork to that child's exec, so the first short waits
/// outlast it, and the doubling waits cover a child a loaded host leaves
/// unscheduled for a while. A program someone really keeps open for writing
/// still fails after the last wait, with the error bash reports at once.
#[cfg(unix)]
const BUSY_WAITS_MS: [u64; 10] = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];

/// The first try of a spawn ([`NativeSpawner::start`]).
pub(crate) enum Started {
	/// The external, or the error of its spawn.
	Done(io::Result<Box<dyn ExtProc>>),
	/// The kernel refused to run the program: a process holds it open for
	/// writing (`ETXTBSY`). No process exists; dropping it spawns nothing.
	#[cfg(unix)]
	Busy(Busy),
}

impl Started {
	/// Synchronous callers report a busy program without waiting.
	fn immediate(self) -> io::Result<Box<dyn ExtProc>> {
		match self {
			Self::Done(spawned) => spawned,
			#[cfg(unix)]
			Self::Busy(_) => Err(io::Error::from_raw_os_error(libc::ETXTBSY)),
		}
	}
}

/// A spawn whose program the kernel refused as busy ([`Started::Busy`]):
/// its descriptors, pumps and placement, kept for the next try.
#[cfg(unix)]
pub(crate) struct Busy(Box<imp::Busy>);

#[cfg(unix)]
impl Started {
	/// The external once its program ran, or the error: a busy spawn is
	/// tried again after each wait of [`BUSY_WAITS_MS`], each a timer `sleep`
	/// makes for that long (the host's), so no thread waits; once the waits
	/// ran out the error is `ETXTBSY`, the one the first try met. Dropping
	/// the future before then spawns nothing. Only the Unix hosts call it:
	/// only a Unix kernel refuses a busy program.
	pub(crate) async fn settle<S>(self, mut sleep: S) -> io::Result<Box<dyn ExtProc>>
	where
		S: FnMut(Duration) -> Box<dyn crate::bash::Timer>,
	{
		let mut started = self;
		let mut waits = BUSY_WAITS_MS.iter();
		loop {
			match started {
				Self::Done(spawned) => return spawned,
				Self::Busy(busy) => {
					let Some(&ms) = waits.next() else {
						return Err(io::Error::from_raw_os_error(libc::ETXTBSY));
					};
					let mut timer = sleep(Duration::from_millis(ms));
					std::future::poll_fn(|cx| timer.poll(cx)).await;
					started = busy.0.retry();
				},
			}
		}
	}
}

/// Direction of a stream as seen from the child.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Dir {
	/// The child reads (stdin).
	In,
	/// The child writes (stdout, stderr).
	Out,
	/// Not given (extra fds): probed from the engine object, see
	/// [`End::direction`].
	#[cfg(unix)]
	Probe,
}

/// The child's side of one stream; pumps for engine objects go to `pumps`,
/// shared input feeds the `ExtProc` must keep go to `held`. `None` for
/// [`StdioSpec::Null`] and [`StdioSpec::Closed`] (the platform installs the
/// null device; Unix then closes a `Closed` target in the child).
fn child_end(
	shared: &Shared,
	spec: StdioSpec,
	dir: Dir,
	pumps: &mut Vec<Pump>,
	held: &mut Vec<Arc<Feed>>,
) -> io::Result<Option<fs::File>> {
	let end = match spec {
		StdioSpec::Inherit(h) => return imp::dup(h).map(Some),
		StdioSpec::Null | StdioSpec::Closed => return Ok(None),
		StdioSpec::Pipe(fd) => End::Fd(fd),
		StdioSpec::File(f) => match f.os_handle() {
			Some(h) => return imp::dup(h).map(Some),
			None => End::File(f),
		},
	};
	match dir {
		Dir::In => shared.input(end, pumps, held).map(Some),
		Dir::Out => pipe_end(end, false, pumps).map(Some),
		#[cfg(unix)]
		Dir::Probe => {
			let mut end = end;
			// Already feeding another external or fd: the same pipe, no probe.
			if let End::Fd(fd) = &end
				&& shared.feed_of(fd).is_some()
			{
				return shared.input(end, pumps, held).map(Some);
			}
			match end.direction() {
				(true, false) => shared.input(end, pumps, held).map(Some),
				(true, true) => {
					// Read-write (`n<>`): one socket pumped both ways. Linux
					// cannot reopen a socket through `/dev/fd/N` (ENXIO), but
					// `n<>` is used through the fd number, not by path.
					let (ours, theirs) = os::socket_pair()?;
					pumps.push(Pump::Duplex(end, ours));
					Ok(Some(theirs))
				},
				// Writable only, or neither (a pipe whose reader is gone: the
				// child writes and gets EPIPE as it would).
				(false, _) => pipe_end(end, false, pumps).map(Some),
			}
		},
	}
}

/// A pipe between the child and engine object `end`; the child's end.
fn pipe_end(mut end: End, child_reads: bool, pumps: &mut Vec<Pump>) -> io::Result<fs::File> {
	let (ours, theirs) = os::pipe(child_reads)?;
	if child_reads {
		pumps.push(Pump::In(end, ours));
	} else if end.direction().1 {
		pumps.push(Pump::Out(ours, end));
	}
	// Otherwise the engine side already refuses bytes (its reader is gone):
	// dropping our read end gives the child `SIGPIPE` on its first write, as
	// the real pipe would. A pump would take a short write into the OS pipe
	// and let the child exit 0 before its relay failed, so `yes | xargs
	// /bin/echo | head` never ended.
	Ok(theirs)
}

#[cfg(test)]
mod tests {
	use std::cell::{Cell, RefCell};

	use super::*;
	use crate::bash::{FdRef, mem::MemBuf};

	/// An engine object of a few bytes that a feed reads ahead of the shell,
	/// so that a new feed of it ends the one before (`FdRef::read_ahead`).
	fn object() -> FdRef {
		FdRef::mem(MemBuf::new((0..64u8).collect::<Vec<u8>>()))
	}

	// Failure mode: a feed chosen for a child ends before its end is
	// duplicated, as another spawner's feed of the same object ends it; the
	// child gets the end of a feed that ended (on macOS the spawn fails), not
	// its input.
	#[test]
	fn a_feed_that_ends_as_it_is_chosen_is_chosen_again() {
		let fd = object();
		let spawner = NativeSpawner::new(SpawnConfig::default());
		let (mut pumps, mut held) = (Vec::new(), Vec::new());
		let chosen = Cell::new(0);
		let others = RefCell::new(Vec::new());
		let child = spawner
			.shared
			.input_chosen(End::Fd(fd.clone()), &mut pumps, &mut held, |_| {
				chosen.set(chosen.get() + 1);
				// The first two choices end as they are made.
				if chosen.get() <= 2 {
					others
						.borrow_mut()
						.push(Feed::new(fd.clone()).expect("another spawner's feed"));
				}
			});
		assert!(child.is_ok(), "{child:?}");
		assert_eq!(chosen.get(), 3, "choices made");
		assert!(matches!(&held[..], [feed] if feed.feeds(&fd)), "a live feed held");
	}

	// Failure mode: a spawn whose every choice of a feed ends as it is made
	// chooses for ever, or hands the child the end of a feed that ended.
	#[test]
	fn a_spawn_whose_feeds_keep_ending_fails() {
		let fd = object();
		let spawner = NativeSpawner::new(SpawnConfig::default());
		let (mut pumps, mut held) = (Vec::new(), Vec::new());
		let chosen = Cell::new(0);
		let others = RefCell::new(Vec::new());
		let child = spawner
			.shared
			.input_chosen(End::Fd(fd.clone()), &mut pumps, &mut held, |_| {
				chosen.set(chosen.get() + 1);
				others
					.borrow_mut()
					.push(Feed::new(fd.clone()).expect("another spawner's feed"));
			});
		let error = child.expect_err("no feed to give the child");
		assert!(error.to_string().contains("ended as it was chosen"), "{error}");
		assert_eq!(chosen.get(), CHOICES, "choices made");
		assert!(held.is_empty(), "no feed held");
	}
}
