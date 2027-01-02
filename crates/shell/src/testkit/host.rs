//! `FakeHost`: a deterministic [`Host`](crate::bash::Host) for engine tests.
//!
//! Output is captured in memory; the clock advances 1 µs per read (and
//! jumps to the next timer deadline when every vproc waits); host
//! callouts and native tasks come from tables the test fills; every event is
//! recorded as JSON. Write "storms" (random `Pending` writes that wake
//! immediately) exercise the resumable output stage.
//!
//! **Leak checks.** Every [`Task`] the host starts or restores and every
//! [`ExtProc`] its spawner hook ([`FakeHost::with_spawner`],
//! [`FakeHost::with_spawn_future`]) returns is
//! counted until the engine drops it. [`FakeHost::assert_no_leaks`] runs
//! after each case of [`run_script`](crate::testkit::run_script); dropping a
//! [`Rig`](crate::testkit::Rig) checks [`FakeHost::assert_released`]. OS
//! processes are checked by the spawner's own leak check
//! (`crate::sys::NativeSpawner::leftovers`) in the tests that spawn them.

use std::{
	io,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
	},
	task::{Context, Poll, Waker},
	thread,
	time::Duration,
};

use bstr::{BStr, BString, ByteSlice};
use parking_lot::Mutex;

use crate::{
	bash::{
		Budget, CallOutcome, Cx, Deadline, Event, EventSink, ExitStatus, ExtProc, File, FileKind, Fs,
		IntrinsicId, Invocation, ModeId, NativeRef, OsHandle, PipeTap, ResolveCtx, Resolved, Shell,
		ShellApi, Signal, SpawnFuture, SpawnSpec, StateStore, StdFd, Step, SystemTimeLike, Task,
		Timer, ToolRef, TtyInfo, UserInfo, Verdict, fs::SeekFrom,
	},
	testkit::{memfs::MemFs, rng::Rng},
};

/// A host callout: runs with access to the calling vproc.
pub type ToolFn = Arc<dyn Fn(&mut ShellApi<'_, '_>, &[BString]) -> CallOutcome + Send + Sync>;

/// Builds a native task from its argv.
pub type NativeFn = Arc<dyn Fn(&[BString]) -> Box<dyn Task> + Send + Sync>;

/// Rebuilds a native task from its checkpoint.
pub type RestoreFn = Arc<dyn Fn(&[u8]) -> io::Result<Box<dyn Task>> + Send + Sync>;

/// Decides a [`Verdict`] per event (breakpoints in tests).
pub type VerdictFn = Box<dyn FnMut(&Event<'_>) -> Verdict + Send>;

/// Spawns externals for [`Host::spawn`](crate::bash::Host::spawn) (a real
/// spawner in OS-level tests, e.g. `crate::sys::NativeSpawner::spawn`).
pub type SpawnFn = Box<dyn FnMut(SpawnSpec<'_>) -> io::Result<Box<dyn ExtProc>> + Send>;

/// Like [`SpawnFn`], for a host whose spawn is a future the test controls
/// ([`Host::spawn`](crate::bash::Host::spawn)): it decides when, and whether,
/// each process comes to exist.
pub type SpawnFutureFn = Box<dyn FnMut(SpawnSpec<'_>) -> SpawnFuture + Send>;

/// Shared in-memory output buffer.
#[derive(Clone, Debug, Default)]
pub struct Capture(Arc<Mutex<Vec<u8>>>);

impl Capture {
	/// Everything written so far.
	pub fn bytes(&self) -> Vec<u8> {
		self.0.lock().clone()
	}
}

/// A captured output stream.
struct CaptureFile {
	buf:   Capture,
	storm: Option<(f64, Rng)>,
}

impl File for CaptureFile {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		if let Some((p, rng)) = &mut self.storm
			&& rng.chance(*p)
		{
			cx.waker().wake_by_ref();
			return Poll::Pending;
		}
		// Partial writes too: at most 7 bytes when storming.
		let n = if self.storm.is_some() {
			buf.len().min(7)
		} else {
			buf.len()
		};
		self.buf.0.lock().extend_from_slice(&buf[..n]);
		Poll::Ready(Ok(n))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Err(io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self { buf: self.buf.clone(), storm: self.storm.clone() }))
	}
}

/// A captured output stream that keeps what is written until it is
/// settled or flushed, as a host file's writer thread holds a chunk it
/// took: only settled bytes are in the [`Capture`] (and, when dropped, the
/// rest).
struct BufferedCaptureFile {
	buf:     Capture,
	pending: Vec<u8>,
}

impl File for BufferedCaptureFile {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.pending.extend_from_slice(buf);
		Poll::Ready(Ok(buf.len()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.buf.0.lock().append(&mut self.pending);
		Poll::Ready(Ok(()))
	}

	fn poll_settle(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.buf.0.lock().append(&mut self.pending);
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Err(io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self { buf: self.buf.clone(), pending: Vec::new() }))
	}
}

impl Drop for BufferedCaptureFile {
	fn drop(&mut self) {
		self.buf.0.lock().append(&mut self.pending);
	}
}

/// Stdin bytes and the read position, shared, so they survive a restore.
#[derive(Default)]
struct StdinBytes {
	data:   Vec<u8>,
	pos:    usize,
	/// Answer `Pending` once (waking at once) at each multiple of this many
	/// bytes, as a pipe whose writer is slower than its reader
	/// ([`FakeHost::with_stdin_pauses`]).
	pause:  Option<usize>,
	/// The position of the last such `Pending`.
	paused: usize,
}

/// Stdin from bytes.
struct Stdin(Arc<Mutex<StdinBytes>>);

impl File for Stdin {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		let mut s = self.0.lock();
		let StdinBytes { data, pos, pause, paused } = &mut *s;
		let mut n = buf.len().min(data.len() - *pos);
		if let Some(every) = *pause {
			if *pos > 0 && *pos < data.len() && pos.is_multiple_of(every) && *paused != *pos {
				*paused = *pos;
				cx.waker().wake_by_ref();
				return Poll::Pending;
			}
			// No read crosses the next pause.
			n = n.min(every - *pos % every);
		}
		buf[..n].copy_from_slice(&data[*pos..*pos + n]);
		*pos += n;
		Poll::Ready(Ok(n))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Err(io::ErrorKind::Unsupported.into())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self(Arc::clone(&self.0))))
	}
}

struct Native {
	name:    BString,
	make:    NativeFn,
	restore: Option<RestoreFn>,
}

/// Tasks and externals the host handed to the engine that are still alive:
/// zero once a case is over.
#[derive(Debug, Default)]
struct Census {
	tasks: AtomicUsize,
	exts:  AtomicUsize,
}

/// A [`Task`] the host started or restored, counted while the engine holds
/// it.
struct CountedTask {
	task:   Box<dyn Task>,
	census: Arc<Census>,
}

impl CountedTask {
	fn wrap(task: Box<dyn Task>, census: &Arc<Census>) -> Box<dyn Task> {
		census.tasks.fetch_add(1, Ordering::AcqRel);
		Box::new(Self { task, census: Arc::clone(census) })
	}
}

impl Task for CountedTask {
	fn poll(&mut self, cx: &mut Context<'_>) -> Poll<i32> {
		self.task.poll(cx)
	}

	fn signal(&mut self, sig: Signal) {
		self.task.signal(sig);
	}

	fn pause(&mut self) {
		self.task.pause();
	}

	fn resume(&mut self) {
		self.task.resume();
	}

	fn checkpoint(&mut self) -> Option<Vec<u8>> {
		self.task.checkpoint()
	}
}

impl Drop for CountedTask {
	fn drop(&mut self) {
		self.census.tasks.fetch_sub(1, Ordering::AcqRel);
	}
}

/// An [`ExtProc`] of the spawner hook, counted while the engine holds it.
struct CountedExt {
	ext:    Box<dyn ExtProc>,
	census: Arc<Census>,
}

impl CountedExt {
	fn wrap(ext: Box<dyn ExtProc>, census: &Arc<Census>) -> Box<dyn ExtProc> {
		census.exts.fetch_add(1, Ordering::AcqRel);
		Box::new(Self { ext, census: Arc::clone(census) })
	}
}

impl ExtProc for CountedExt {
	fn pid(&self) -> u32 {
		self.ext.pid()
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		self.ext.poll_wait(cx)
	}

	fn poll_event(&mut self, cx: &mut Context<'_>) -> Poll<crate::bash::ProcEvent> {
		self.ext.poll_event(cx)
	}

	fn pgid(&self) -> Option<u32> {
		self.ext.pgid()
	}

	fn signal(&mut self, sig: Signal) -> io::Result<()> {
		self.ext.signal(sig)
	}

	fn stop(&mut self) -> io::Result<()> {
		self.ext.stop()
	}

	fn cont(&mut self) -> io::Result<()> {
		self.ext.cont()
	}

	fn release(&mut self) {
		self.ext.release();
	}
}

impl Drop for CountedExt {
	fn drop(&mut self) {
		self.census.exts.fetch_sub(1, Ordering::AcqRel);
	}
}

/// Most turns [`FakeHost::assert_no_leaks`] gives leftover work.
const DRAIN_TURNS: u32 = 10_000;

/// Most consecutive 1 ms waits [`FakeHost::assert_no_leaks`] allows a shell
/// whose every vproc is blocked with no timer armed.
const DRAIN_BLOCKED_MS: u32 = 2_000;

/// Deterministic test host.
pub struct FakeHost {
	/// The filesystem.
	pub fs:      MemFs,
	/// Captured fd 1.
	pub stdout:  Capture,
	/// Captured fd 2.
	pub stderr:  Capture,
	stdin:       Arc<Mutex<StdinBytes>>,
	tools:       Vec<(BString, ToolFn)>,
	natives:     Vec<Native>,
	/// The natives answer only after a `PATH` search found nothing
	/// ([`FakeHost::natives_as_fallback`]).
	fallback:    bool,
	/// [`crate::bash::Host::defers_to_path`]'s answer
	/// ([`FakeHost::with_path_deferral`]).
	defer:       Option<fn(&BStr, &[BString]) -> bool>,
	/// Every event, as JSON, in emission order.
	pub events:  Vec<serde_json::Value>,
	/// Gets every event too ([`FakeHost::with_event_sink`]).
	sink:        Option<Arc<dyn EventSink>>,
	verdict:     Option<VerdictFn>,
	clock:       Arc<AtomicU64>,
	/// Armed timers (virtual time; see [`FakeHost::fire_next_timer`]).
	timers:      Arc<Mutex<Vec<Arc<TimerSlot>>>>,
	rng:         Rng,
	storm:       Option<(f64, u64)>,
	/// `$$`.
	pub pid:     u32,
	/// Every native task started: its name and the `umask` it was given
	/// ([`Invocation::umask`]).
	pub starts:  Vec<(BString, u32)>,
	spawner:     Option<SpawnFutureFn>,
	census:      Arc<Census>,
	pipe_tap:    Option<Arc<dyn PipeTap>>,
	/// [`Host::child_opens`](crate::bash::Host::child_opens) answers this.
	child_opens: bool,
	/// The login database [`Host::logins`](crate::bash::Host::logins)
	/// reports (`None`: none, `Unsupported`).
	pub logins:  Option<crate::bash::Logins>,
	/// Stdout keeps writes until they are settled
	/// ([`Self::with_buffered_stdout`]).
	buffered:    bool,
	/// Stderr too, into stdout's capture: one pipe for fds 1 and 2
	/// ([`Self::with_buffered_output`]).
	merged:      bool,
	/// Signals whose disposition the host cannot change:
	/// [`Host::set_signal_trap`](crate::bash::Host::set_signal_trap)
	/// answers `false` for them, as for a signal ignored on entry.
	pub fixed:   crate::bash::SigSet,
	/// Every disposition the shell asked for
	/// ([`Host::set_signal_trap`](crate::bash::Host::set_signal_trap)), in
	/// order: the signal and the action (`None`: the default back).
	pub asked:   Vec<(Signal, Option<BString>)>,
}

impl Default for FakeHost {
	fn default() -> Self {
		Self::new()
	}
}

impl FakeHost {
	/// Host with an empty `MemFs` and no callouts.
	pub fn new() -> Self {
		Self {
			fs:          MemFs::new(),
			stdout:      Capture::default(),
			stderr:      Capture::default(),
			stdin:       Arc::default(),
			tools:       Vec::new(),
			natives:     Vec::new(),
			fallback:    false,
			defer:       None,
			events:      Vec::new(),
			sink:        None,
			verdict:     None,
			clock:       Arc::new(AtomicU64::new(0)),
			timers:      Arc::new(Mutex::new(Vec::new())),
			rng:         Rng::new(1),
			storm:       None,
			pid:         4242,
			starts:      Vec::new(),
			spawner:     None,
			census:      Arc::new(Census::default()),
			pipe_tap:    None,
			child_opens: false,
			logins:      None,
			buffered:    false,
			merged:      false,
			fixed:       crate::bash::SigSet::EMPTY,
			asked:       Vec::new(),
		}
	}

	/// Let spawned externals open the redirections whose open would wait
	/// ([`Host::child_opens`](crate::bash::Host::child_opens)): the spawner
	/// sees them in [`SpawnSpec::redirs`].
	#[must_use]
	pub const fn with_child_opens(mut self) -> Self {
		self.child_opens = true;
		self
	}

	/// Make stdout keep what is written until it is settled, as a host
	/// file's writer thread holds a chunk it took: [`Self::stdout`] then
	/// shows only settled output.
	#[must_use]
	pub const fn with_buffered_stdout(mut self) -> Self {
		self.buffered = true;
		self
	}

	/// Give fds 1 and 2 one pipe, [`Self::stdout`], each through a writer
	/// of its own that keeps what it took until it is settled: the capture
	/// then shows the order in which the two writers' output went out.
	#[must_use]
	pub const fn with_buffered_output(mut self) -> Self {
		self.buffered = true;
		self.merged = true;
		self
	}

	/// Offer every pipeline pipe to `tap`
	/// ([`Host::pipe_tap`](crate::bash::Host::pipe_tap)).
	pub fn with_pipe_tap(mut self, tap: Arc<dyn PipeTap>) -> Self {
		self.pipe_tap = Some(tap);
		self
	}

	/// Forward every event to `sink` as well (a
	/// [`RunTrace`](crate::bash::trace::RunTrace)); the test sets the
	/// shell's mask to the sink's.
	pub fn with_event_sink(mut self, sink: Arc<dyn EventSink>) -> Self {
		self.sink = Some(sink);
		self
	}

	/// Spawn externals through `spawn` instead of failing with
	/// `Unsupported` (OS-level tests over a real spawner).
	pub fn with_spawner(mut self, mut spawn: SpawnFn) -> Self {
		self.spawner = Some(Box::new(move |spec: SpawnSpec<'_>| -> SpawnFuture {
			Box::pin(std::future::ready(spawn(spec)))
		}));
		self
	}

	/// Spawn externals through the futures `spawn` returns instead of
	/// failing with `Unsupported`: a future that stays pending holds the
	/// spawn back, one that is dropped spawns nothing.
	pub fn with_spawn_future(mut self, spawn: SpawnFutureFn) -> Self {
		self.spawner = Some(spawn);
		self
	}

	/// Tasks started or restored by this host that are still alive.
	pub fn live_tasks(&self) -> usize {
		self.census.tasks.load(Ordering::Acquire)
	}

	/// Externals spawned through [`FakeHost::with_spawner`] or
	/// [`FakeHost::with_spawn_future`] whose [`ExtProc`] is still alive.
	pub fn live_externals(&self) -> usize {
		self.census.exts.load(Ordering::Acquire)
	}

	/// Leak check once the shell that used this host is gone: every task and
	/// external handle it was given has been dropped.
	/// [`Rig`](crate::testkit::Rig) runs it on drop.
	///
	/// # Panics
	///
	/// When a task or external handle survived the shell.
	pub fn assert_released(&self) {
		let (tasks, exts) = (self.live_tasks(), self.live_externals());
		assert!(
			tasks == 0 && exts == 0,
			"leaked {tasks} tasks and {exts} externals: still alive after the shell was dropped"
		);
	}

	/// Leak check after a case: steps `shell` until it is idle (background
	/// vprocs the case left behind may finish, as bash's orphans would;
	/// callouts are answered and timers fired as
	/// [`crate::testkit::run::advance`] does), then requires that the idle
	/// shell holds no task or external.
	/// [`run_script`](crate::testkit::run_script) runs it after every case;
	/// tests that drive a shell by hand call it themselves.
	///
	/// # Panics
	///
	/// Leaked vprocs: the shell still has work after `DRAIN_TURNS` turns, or
	/// every vproc stays blocked for 2 s without a timer to fire. Leaked
	/// tasks or externals: any is alive once the shell is idle.
	pub fn assert_no_leaks(&mut self, shell: &mut Shell, store: &mut dyn StateStore) {
		let mut blocked_ms = 0u32;
		for _ in 0..DRAIN_TURNS {
			let step = shell.step(&mut Cx { host: &mut *self, store: &mut *store }, Budget::default());
			match step {
				Step::Idle => {
					let (tasks, exts) = (self.live_tasks(), self.live_externals());
					assert!(
						tasks == 0 && exts == 0,
						"leaked {tasks} tasks and {exts} externals: held by an idle shell"
					);
					return;
				},
				Step::Done { .. } | Step::Yield | Step::SuspendReady => blocked_ms = 0,
				Step::Paused => shell.control().resume(),
				Step::Call { id, call } => {
					blocked_ms = 0;
					let tool = self
						.tool_fn(call.tool)
						.expect("callout registered with the host");
					let mut cx = Cx { host: &mut *self, store: &mut *store };
					let outcome = {
						let mut api = shell.api(&mut cx, id).expect("call is outstanding");
						tool(&mut api, &call.argv)
					};
					shell.complete(id, outcome);
				},
				Step::Blocked => {
					if self.fire_next_timer() {
						continue;
					}
					let ctl = shell.control();
					let mut cx = Context::from_waker(Waker::noop());
					while ctl.poll_runnable(&mut cx).is_pending() {
						blocked_ms += 1;
						assert!(
							blocked_ms <= DRAIN_BLOCKED_MS,
							"leaked vprocs: every vproc stays blocked after the case ended"
						);
						thread::sleep(Duration::from_millis(1));
					}
				},
			}
		}
		panic!("leaked vprocs: the shell still has work {DRAIN_TURNS} turns after the case ended");
	}

	/// Virtual time: when every vproc waits, jump the clock to the earliest
	/// armed timer's deadline and fire it. `false` when no timer is armed.
	///
	/// [`crate::testkit::run::advance`] calls it on `Step::Blocked`, so `read
	/// -t` times out deterministically. A test that mixes timers with real-time
	/// `MemFs` latency may see a timer fire before a slow fs answer.
	pub fn fire_next_timer(&self) -> bool {
		let next = self
			.timers
			.lock()
			.iter()
			.filter(|t| !t.fired.load(Ordering::Acquire))
			.min_by_key(|t| t.deadline)
			.cloned();
		let Some(next) = next else {
			return false;
		};
		self.clock.fetch_max(next.deadline, Ordering::AcqRel);
		next.fired.store(true, Ordering::Release);
		let waker = next.waker.lock().take();
		if let Some(w) = waker {
			w.wake();
		}
		true
	}

	/// Start the clock at `ns` instead of 0, as a host that has run for a
	/// while (a start time moved back past 0 wraps on a fresh clock).
	pub fn with_clock_at(self, ns: u64) -> Self {
		self.clock.store(ns, Ordering::Relaxed);
		self
	}

	/// Use `fs` as the filesystem.
	pub fn with_fs(mut self, fs: MemFs) -> Self {
		self.fs = fs;
		self
	}

	/// Provide stdin bytes.
	pub fn with_stdin(self, bytes: &[u8]) -> Self {
		{
			let mut s = self.stdin.lock();
			s.data = bytes.to_vec();
			s.pos = 0;
		}
		self
	}

	/// Make a stdin read answer `Pending` once (waking at once) at each
	/// multiple of `every` bytes, as a pipe whose writer is slower.
	pub fn with_stdin_pauses(self, every: usize) -> Self {
		self.stdin.lock().pause = Some(every);
		self
	}

	/// Make output writes return `Pending` (waking at once) with
	/// probability `p`, and write at most 7 bytes at a time.
	pub const fn with_write_storm(mut self, seed: u64, p: f64) -> Self {
		self.storm = Some((p, seed));
		self
	}

	/// Register host callout `name`.
	pub fn tool(&mut self, name: &str, f: ToolFn) {
		self.tools.push((BString::from(name), f));
	}

	/// Register native command `name`.
	pub fn native(&mut self, name: &str, make: NativeFn, restore: Option<RestoreFn>) {
		self
			.natives
			.push(Native { name: BString::from(name), make, restore });
	}

	/// Register `name` as a [`Countdown`] task: pending for `polls` polls,
	/// then exiting with `status`; it checkpoints and restores.
	pub fn countdown(&mut self, name: &str, polls: u32, status: i32) {
		let make: NativeFn = Arc::new(move |_: &[BString]| {
			Box::new(Countdown { left: polls, status }) as Box<dyn Task>
		});
		let restore: RestoreFn = Arc::new(Countdown::restore);
		self.native(name, make, Some(restore));
	}

	/// Register `sleep` as a [`Sleep`] task on this host's virtual clock:
	/// `sleep SECONDS` ends once the clock reaches its deadline, to which
	/// [`Self::fire_next_timer`] moves it when every vproc waits. Jobs that a
	/// case orders by their sleeps end in that order, with no real wait. It
	/// checkpoints its deadline and restores.
	#[must_use]
	pub fn with_sleep(mut self) -> Self {
		let (clock, timers) = (Arc::clone(&self.clock), Arc::clone(&self.timers));
		let make: NativeFn = Arc::new(move |argv: &[BString]| {
			let wait = argv.get(1).map_or(0, |arg| Sleep::nanos(arg.as_bstr()));
			let deadline = clock.load(Ordering::Acquire).saturating_add(wait);
			Box::new(Sleep::arm(deadline, None, &clock, &timers)) as Box<dyn Task>
		});
		let (clock, timers) = (Arc::clone(&self.clock), Arc::clone(&self.timers));
		let restore: RestoreFn = Arc::new(move |state: &[u8]| {
			let (deadline, rest) = state
				.split_first_chunk::<8>()
				.ok_or(io::ErrorKind::InvalidData)?;
			let status = match rest.first_chunk::<4>() {
				Some(status) => Some(i32::from_le_bytes(*status)),
				None if rest.is_empty() => None,
				None => return Err(io::ErrorKind::InvalidData.into()),
			};
			let deadline = u64::from_le_bytes(*deadline);
			Ok(Box::new(Sleep::arm(deadline, status, &clock, &timers)) as Box<dyn Task>)
		});
		self.native("sleep", make, Some(restore));
		self
	}

	/// Offer the registered natives as [`crate::bash::Host::fallback`]s (a
	/// process shell's stand-ins for missing tools) instead of resolving
	/// them before `PATH`.
	pub const fn natives_as_fallback(mut self) -> Self {
		self.fallback = true;
		self
	}

	/// Answer [`crate::bash::Host::defers_to_path`] with `rule`.
	pub fn with_path_deferral(mut self, rule: fn(&BStr, &[BString]) -> bool) -> Self {
		self.defer = Some(rule);
		self
	}

	/// Decide verdicts per event.
	pub fn on_event(&mut self, f: VerdictFn) {
		self.verdict = Some(f);
	}

	/// The callout behind `r`.
	pub fn tool_fn(&self, r: ToolRef) -> Option<ToolFn> {
		self.tools.get(r.0 as usize).map(|(_, f)| Arc::clone(f))
	}

	fn capture(&self, buf: &Capture, salt: u64) -> Box<dyn File> {
		Box::new(CaptureFile {
			buf:   buf.clone(),
			storm: self.storm.map(|(p, seed)| (p, Rng::new(seed ^ salt))),
		})
	}
}

/// One armed virtual timer.
struct TimerSlot {
	deadline: u64,
	fired:    AtomicBool,
	waker:    Mutex<Option<Waker>>,
}

/// The [`Timer`] handed to the engine; dropping it disarms the slot.
struct FakeTimer {
	slot:   Arc<TimerSlot>,
	clock:  Arc<AtomicU64>,
	timers: Arc<Mutex<Vec<Arc<TimerSlot>>>>,
}

impl Timer for FakeTimer {
	fn poll(&mut self, cx: &mut Context<'_>) -> Poll<()> {
		if self.slot.fired.load(Ordering::Acquire)
			|| self.clock.load(Ordering::Acquire) >= self.slot.deadline
		{
			return Poll::Ready(());
		}
		*self.slot.waker.lock() = Some(cx.waker().clone());
		Poll::Pending
	}
}

impl Drop for FakeTimer {
	fn drop(&mut self) {
		self.timers.lock().retain(|t| !Arc::ptr_eq(t, &self.slot));
	}
}

impl crate::bash::Host for FakeHost {
	fn resolve(&mut self, name: &BStr, mode: ModeId, why: ResolveCtx) -> Resolved {
		if let Some(i) = self.tools.iter().position(|(n, _)| n.as_bstr() == name) {
			return Resolved::Tool(ToolRef(i as u64));
		}
		if !self.fallback
			&& let Some(i) = self.natives.iter().position(|n| n.name.as_bstr() == name)
		{
			return Resolved::Native(NativeRef(i as u64));
		}
		// `bash`/`sh`/`zsh` run in-engine as a nested shell.
		if !why.has_slash && matches!(name.as_bytes(), b"bash" | b"sh" | b"zsh") {
			return Resolved::SelfShell;
		}
		IntrinsicId::lookup(name, mode).map_or(Resolved::NotFound, Resolved::Intrinsic)
	}

	fn fallback(&mut self, name: &BStr) -> Option<NativeRef> {
		self
			.natives
			.iter()
			.position(|n| self.fallback && n.name.as_bstr() == name)
			.map(|i| NativeRef(i as u64))
	}

	fn defers_to_path(&mut self, name: &BStr, argv: &[BString]) -> bool {
		self.defer.is_some_and(|rule| rule(name, argv))
	}

	fn start(&mut self, cmd: &NativeRef, inv: Invocation<'_>) -> io::Result<Box<dyn Task>> {
		let n = self
			.natives
			.get(cmd.0 as usize)
			.ok_or(io::ErrorKind::NotFound)?;
		self.starts.push((n.name.clone(), inv.umask));
		Ok(CountedTask::wrap((n.make)(inv.argv), &self.census))
	}

	fn restore_task(&mut self, cmd: &NativeRef, state: &[u8]) -> io::Result<Box<dyn Task>> {
		let n = self
			.natives
			.get(cmd.0 as usize)
			.ok_or(io::ErrorKind::NotFound)?;
		let restore = n.restore.as_ref().ok_or(io::ErrorKind::Unsupported)?;
		restore(state).map(|task| CountedTask::wrap(task, &self.census))
	}

	fn spawn(&mut self, spec: SpawnSpec<'_>) -> SpawnFuture {
		let Some(spawn) = self.spawner.as_mut() else {
			return Box::pin(std::future::ready(Err(io::Error::from(io::ErrorKind::Unsupported))));
		};
		let census = Arc::clone(&self.census);
		let spawned = spawn(spec);
		Box::pin(async move { spawned.await.map(|ext| CountedExt::wrap(ext, &census)) })
	}

	fn pipe_tap(&mut self, _unit: Option<crate::bash::JobToken>) -> Option<Arc<dyn PipeTap>> {
		self.pipe_tap.clone()
	}

	fn child_opens(&mut self, _path: &BStr) -> bool {
		self.child_opens
	}

	fn fs(&mut self) -> &mut dyn Fs {
		&mut self.fs
	}

	fn stdio(&mut self, fd: StdFd) -> Option<Box<dyn File>> {
		Some(match fd {
			StdFd::Stdin => Box::new(Stdin(Arc::clone(&self.stdin))),
			StdFd::Stdout if self.buffered => {
				Box::new(BufferedCaptureFile { buf: self.stdout.clone(), pending: Vec::new() })
			},
			StdFd::Stdout => self.capture(&self.stdout, 1),
			StdFd::Stderr if self.merged => {
				Box::new(BufferedCaptureFile { buf: self.stdout.clone(), pending: Vec::new() })
			},
			StdFd::Stderr => self.capture(&self.stderr, 2),
		})
	}

	fn now_ns(&self) -> u64 {
		self.clock.fetch_add(1_000, Ordering::Relaxed)
	}

	fn timer(&mut self, at: Deadline) -> Box<dyn Timer> {
		let slot = Arc::new(TimerSlot {
			deadline: at.0,
			fired:    AtomicBool::new(false),
			waker:    Mutex::new(None),
		});
		self.timers.lock().push(Arc::clone(&slot));
		Box::new(FakeTimer { slot, clock: Arc::clone(&self.clock), timers: Arc::clone(&self.timers) })
	}

	fn wall(&self) -> SystemTimeLike {
		SystemTimeLike { secs: 1_700_000_000, nanos: 0 }
	}

	fn random(&mut self) -> u64 {
		self.rng.next_u64()
	}

	fn shell_pid(&self) -> u32 {
		self.pid
	}

	fn ppid(&self) -> u32 {
		1
	}

	fn user(&self) -> UserInfo {
		UserInfo {
			uid:    1000,
			euid:   1000,
			gid:    1000,
			groups: vec![1000, 27],
			name:   "tester".into(),
			home:   "/home/tester".into(),
		}
	}

	fn login_shell(&self) -> Option<BString> {
		Some("/bin/bash".into())
	}

	fn hostname(&self) -> BString {
		"testhost".into()
	}

	fn tty(&mut self, _fd: i32) -> Option<TtyInfo> {
		None
	}

	/// Every zone is UTC: goldens stay independent of the machine.
	fn tz_offset(&self, _tz: Option<&BStr>, _unix_s: i64) -> (i32, BString) {
		(0, "UTC".into())
	}

	fn logins(&self) -> io::Result<crate::bash::Logins> {
		self
			.logins
			.clone()
			.ok_or_else(|| io::ErrorKind::Unsupported.into())
	}

	fn set_signal_trap(&mut self, signal: Signal, action: Option<&BStr>) -> io::Result<bool> {
		self.asked.push((signal, action.map(BString::from)));
		Ok(!self.fixed.contains(signal))
	}

	fn event(&mut self, ev: &Event<'_>) -> Verdict {
		self
			.events
			.push(serde_json::to_value(ev).expect("events serialize"));
		if let Some(sink) = &self.sink {
			sink.event(ev);
		}
		self.verdict.as_mut().map_or(Verdict::Continue, |f| f(ev))
	}
}

/// A native task that is pending for a number of polls, then exits.
///
/// It checkpoints its remaining poll count, so it survives
/// externalize → restore through
/// [`Host::restore_task`](crate::bash::Host::restore_task).
#[derive(Debug)]
pub struct Countdown {
	left:   u32,
	status: i32,
}

impl Countdown {
	fn restore(state: &[u8]) -> io::Result<Box<dyn Task>> {
		let (left, status) = state
			.split_first_chunk::<4>()
			.ok_or(io::ErrorKind::InvalidData)?;
		let status = status
			.first_chunk::<4>()
			.ok_or(io::ErrorKind::InvalidData)?;
		Ok(Box::new(Self { left: u32::from_le_bytes(*left), status: i32::from_le_bytes(*status) }))
	}
}

impl Task for Countdown {
	fn poll(&mut self, cx: &mut Context<'_>) -> Poll<i32> {
		if self.left == 0 {
			return Poll::Ready(self.status);
		}
		self.left -= 1;
		cx.waker().wake_by_ref();
		Poll::Pending
	}

	fn signal(&mut self, sig: Signal) {
		if matches!(sig, Signal::Term | Signal::Int | Signal::Kill) {
			self.left = 0;
			self.status = 128 + i32::from(sig.number(crate::bash::Platform::Linux));
		}
	}

	fn checkpoint(&mut self) -> Option<Vec<u8>> {
		let mut v = self.left.to_le_bytes().to_vec();
		v.extend_from_slice(&self.status.to_le_bytes());
		Some(v)
	}
}

/// `sleep` on a [`FakeHost`]'s virtual clock ([`FakeHost::with_sleep`]):
/// pending until the clock reaches its deadline, then status 0. A `TERM`,
/// `INT` or `KILL` ends it with 128 + the signal's number, as it ends the
/// program.
pub struct Sleep {
	deadline: u64,
	timer:    FakeTimer,
	/// The status a signal ended it with.
	status:   Option<i32>,
}

impl Sleep {
	fn arm(
		deadline: u64,
		status: Option<i32>,
		clock: &Arc<AtomicU64>,
		timers: &Arc<Mutex<Vec<Arc<TimerSlot>>>>,
	) -> Self {
		let slot =
			Arc::new(TimerSlot { deadline, fired: AtomicBool::new(false), waker: Mutex::new(None) });
		timers.lock().push(Arc::clone(&slot));
		let timer = FakeTimer { slot, clock: Arc::clone(clock), timers: Arc::clone(timers) };
		Self { deadline, timer, status }
	}

	/// `SECONDS` in nanoseconds: whole seconds and a decimal fraction
	/// (`1`, `0.3`, `.1`); 0 for anything else.
	fn nanos(arg: &BStr) -> u64 {
		let (whole, frac) = arg
			.split_once_str(".")
			.unwrap_or_else(|| (arg.as_bytes(), b"".as_slice()));
		if !whole.iter().chain(frac).all(u8::is_ascii_digit) {
			return 0;
		}
		let digits = |part: &[u8], n: usize| {
			part
				.iter()
				.chain(std::iter::repeat(&b'0'))
				.take(n)
				.fold(0u64, |v, d| v.saturating_mul(10).saturating_add(u64::from(d - b'0')))
		};
		digits(whole, whole.len())
			.saturating_mul(1_000_000_000)
			.saturating_add(digits(frac, 9))
	}
}

impl Task for Sleep {
	fn poll(&mut self, cx: &mut Context<'_>) -> Poll<i32> {
		if let Some(status) = self.status {
			return Poll::Ready(status);
		}
		self.timer.poll(cx).map(|()| 0)
	}

	fn signal(&mut self, sig: Signal) {
		if matches!(sig, Signal::Term | Signal::Int | Signal::Kill) {
			self.status = Some(128 + i32::from(sig.number(crate::bash::Platform::Linux)));
			let waker = self.timer.slot.waker.lock().take();
			if let Some(waker) = waker {
				waker.wake();
			}
		}
	}

	fn checkpoint(&mut self) -> Option<Vec<u8>> {
		let mut state = self.deadline.to_le_bytes().to_vec();
		if let Some(status) = self.status {
			state.extend_from_slice(&status.to_le_bytes());
		}
		Some(state)
	}
}
