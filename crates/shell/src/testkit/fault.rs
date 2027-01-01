//! The fault injector.
//!
//! At every k-th safepoint it pauses and resumes, or externalizes, drops the
//! shell and restores into a fresh engine and store image; or, at every
//! safepoint, it pauses and resumes with a seeded probability (obash's
//! `--fault-mode=pause`). The oracle is that output, status and
//! events equal those of the unfaulted run.

use std::{
	sync::Arc,
	task::{Context, Waker},
};

use bstr::BString;
use serde_json::Value;

use crate::{
	bash::{
		Budget, Cx, Engine, EngineConfig, Image, MemStore, RestoreError, RestoreOpts, Script, Shell,
		ShellInit, StateStore, Step, StoreError,
		store::{BlobSlot, Change, Key, Record, Table},
	},
	testkit::{
		host::FakeHost,
		rng::Rng,
		run::{Stop, advance, advance_or_blocked},
	},
};

/// What to do at every k-th safepoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
	/// Nothing.
	None,
	/// `pause()` (one `Paused` step), then `resume()`.
	PauseResume {
		/// k.
		every: u32,
	},
	/// `request_suspend` → `SuspendReady` → `externalize` → drop the shell
	/// → serialize the store → new engine and store from the image →
	/// `restore`, as a new process would.
	Snapshot {
		/// k.
		every: u32,
	},
	/// A seeded coin decides between the two at each point.
	Mixed {
		/// k.
		every: u32,
		/// Seed of the coin.
		seed:  u64,
	},
	/// At every safepoint (one op per step), pause/resume with probability
	/// 1/`one_in`, decided by a coin seeded with `seed`.
	RandomPause {
		/// The inverse probability (50 in the pause/resume gate).
		one_in: u32,
		/// Seed of the coin.
		seed:   u64,
	},
}

impl Fault {
	const fn budget(self) -> Budget {
		let max_ops = match self {
			Self::None => 20_000,
			Self::PauseResume { every } | Self::Snapshot { every } | Self::Mixed { every, .. } => {
				every
			},
			Self::RandomPause { .. } => 1,
		};
		Budget { max_ops: if max_ops == 0 { 1 } else { max_ops }, max_ns: u64::MAX }
	}
}

/// Why [`Rig::run_turns`] gave up on a run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unfinished {
	/// It was not done after this many turns.
	Turns(u64),
	/// At this turn every vproc waited, no timer was due and nothing had
	/// woken the shell: nothing could end the wait.
	Hung(u64),
}

/// A shell with its host, store and engine, which survives snapshots.
pub struct Rig {
	cfg:           EngineConfig,
	engine:        Arc<Engine>,
	/// The host (output, events, filesystem).
	pub host:      FakeHost,
	/// The store; replaced by its own image on every snapshot.
	pub store:     MemStore,
	shell:         Option<Shell>,
	/// Shells [`Self::restore_from`] left without a drop, never stepped
	/// again: dropped with the rig.
	_gone:         Vec<Shell>,
	/// Snapshots taken.
	pub snapshots: u32,
	/// Pauses injected.
	pub pauses:    u32,
	coin:          Rng,
}

impl Rig {
	/// A fresh shell over an empty `MemStore`.
	pub fn new(host: FakeHost, init: ShellInit) -> Self {
		Self::with_config(host, init, EngineConfig::default())
	}

	/// [`Self::new`] on an engine configured with `cfg` (snapshots restore
	/// onto a new engine with the same `cfg`).
	pub fn with_config(mut host: FakeHost, init: ShellInit, cfg: EngineConfig) -> Self {
		let engine = Engine::new(cfg);
		let mut store = MemStore::new();
		let shell = Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, init)
			.expect("create");
		Self {
			cfg,
			engine,
			host,
			store,
			shell: Some(shell),
			_gone: Vec::new(),
			snapshots: 0,
			pauses: 0,
			coin: Rng::new(0),
		}
	}

	/// The shell.
	pub const fn shell(&mut self) -> &mut Shell {
		self
			.shell
			.as_mut()
			.expect("rig holds a shell between steps")
	}

	/// The shell, host and store at once (for driving the shell by hand).
	pub const fn parts(&mut self) -> (&mut Shell, &mut FakeHost, &mut MemStore) {
		(
			self
				.shell
				.as_mut()
				.expect("rig holds a shell between steps"),
			&mut self.host,
			&mut self.store,
		)
	}

	/// Run `script` to completion under `fault`; its status.
	pub fn run(&mut self, script: Script, fault: Fault) -> i32 {
		match self.drive(script, fault, None) {
			Ok(status) => status,
			Err(why) => unreachable!("a run without a bound ends only when it is done: {why:?}"),
		}
	}

	/// [`Self::run`], counted: each return of the trampoline ([`advance`]:
	/// at most the fault's budget of ops, or every vproc waiting) is one
	/// turn. A run not done after `turns` turns, or one whose every vproc
	/// waits with no timer due and nothing that woke the shell, is `Err`.
	/// For a run whose wakes all come from the shell's own steps (the fake
	/// host's programs and timers): it reads no clock, so its count is the
	/// same on every machine.
	pub fn run_turns(
		&mut self,
		script: Script,
		fault: Fault,
		turns: u64,
	) -> Result<i32, Unfinished> {
		self.drive(script, fault, Some(turns))
	}

	fn drive(
		&mut self,
		script: Script,
		fault: Fault,
		turns: Option<u64>,
	) -> Result<i32, Unfinished> {
		if let Fault::Mixed { seed, .. } | Fault::RandomPause { seed, .. } = fault {
			self.coin = Rng::new(seed);
		}
		let id = self.shell().submit(script);
		let budget = fault.budget();
		// Snapshot at every other `Blocked` too (pending fs ops are dropped
		// and re-issued); alternating guarantees progress.
		let snapshots =
			!matches!(fault, Fault::None | Fault::PauseResume { .. } | Fault::RandomPause { .. });
		let mut snap_blocked = snapshots;
		let mut taken = 0;
		loop {
			if turns.is_some_and(|turns| taken >= turns) {
				return Err(Unfinished::Turns(taken));
			}
			taken += 1;
			let shell = self
				.shell
				.as_mut()
				.expect("rig holds a shell between steps");
			// A counted run waits for nothing: `advance` would park here.
			let stop = if snap_blocked || turns.is_some() {
				advance_or_blocked(shell, &mut self.host, &mut self.store, id, budget)
			} else {
				advance(shell, &mut self.host, &mut self.store, id, budget)
			};
			let snap = snap_blocked;
			snap_blocked = snapshots && !snap_blocked;
			match stop {
				Stop::Done(status) => return Ok(status),
				Stop::Blocked if snap => self.snapshot(),
				Stop::Blocked => {
					let woken = shell
						.control()
						.poll_runnable(&mut Context::from_waker(Waker::noop()))
						.is_ready();
					if !self.host.fire_next_timer() && !woken {
						return Err(Unfinished::Hung(taken));
					}
				},
				Stop::Paused => shell.control().resume(),
				Stop::Yield => match fault {
					Fault::None => {},
					Fault::PauseResume { .. } => self.pause_resume(),
					Fault::Snapshot { .. } => self.snapshot(),
					Fault::Mixed { .. } => {
						if self.coin.chance(0.5) {
							self.pause_resume();
						} else {
							self.snapshot();
						}
					},
					Fault::RandomPause { one_in, .. } => {
						if self.coin.chance(1.0 / f64::from(one_in.max(1))) {
							self.pause_resume();
						}
					},
				},
			}
		}
	}

	/// Pause at the next safepoint, observe `Paused`, resume.
	pub fn pause_resume(&mut self) {
		let shell = self
			.shell
			.as_mut()
			.expect("rig holds a shell between steps");
		let ctl = shell.control();
		ctl.pause();
		let step =
			shell.step(&mut Cx { host: &mut self.host, store: &mut self.store }, Budget::default());
		assert!(
			matches!(step, Step::Paused),
			"pause takes effect at the next safepoint, got {step:?}"
		);
		ctl.resume();
		self.pauses += 1;
	}

	/// Externalize, drop the shell, restore from the store image with a new
	/// engine.
	pub fn snapshot(&mut self) {
		let mut shell = self.shell.take().expect("rig holds a shell between steps");
		shell.control().request_suspend();
		{
			let mut cx = Cx { host: &mut self.host, store: &mut self.store };
			let step = shell.step(&mut cx, Budget::default());
			assert!(matches!(step, Step::SuspendReady), "suspend drains to a safepoint, got {step:?}");
			shell.externalize(&mut cx).expect("externalize");
		}
		drop(shell);
		let image = self.store.to_bytes();
		self.store = MemStore::from_bytes(&image).expect("store image decodes");
		self.engine = Engine::new(self.cfg);
		let (shell, _) = Shell::restore(
			&self.engine,
			&mut Cx { host: &mut self.host, store: &mut self.store },
			RestoreOpts::default(),
		)
		.expect("restore");
		self.shell = Some(shell);
		self.snapshots += 1;
	}

	/// Externalize the shell and keep it, suspended, with the store it ran
	/// on (returned), and restore a second shell from a copy of that store
	/// with a new engine: the two live side by side in this process, as a
	/// host may keep them.
	pub fn snapshot_kept(&mut self) -> (Shell, MemStore) {
		let mut shell = self.shell.take().expect("rig holds a shell between steps");
		shell.control().request_suspend();
		{
			let mut cx = Cx { host: &mut self.host, store: &mut self.store };
			let step = shell.step(&mut cx, Budget::default());
			assert!(matches!(step, Step::SuspendReady), "suspend drains to a safepoint, got {step:?}");
			shell.externalize(&mut cx).expect("externalize");
		}
		let image = self.store.to_bytes();
		let kept = std::mem::replace(
			&mut self.store,
			MemStore::from_bytes(&image).expect("store image decodes"),
		);
		self.engine = Engine::new(self.cfg);
		let (restored, _) = Shell::restore(
			&self.engine,
			&mut Cx { host: &mut self.host, store: &mut self.store },
			RestoreOpts::default(),
		)
		.expect("restore");
		self.shell = Some(restored);
		self.snapshots += 1;
		(shell, kept)
	}

	/// [`Self::snapshot`] whose first restore fails: its store gives an
	/// error at the delete of the frames blob, after the image was applied
	/// (a transient backend error). The second restore, from the same store,
	/// succeeds. The first restore's error, `None` when it did not fail.
	pub fn snapshot_failing_once(&mut self) -> Option<RestoreError> {
		let mut shell = self.shell.take().expect("rig holds a shell between steps");
		shell.control().request_suspend();
		{
			let mut cx = Cx { host: &mut self.host, store: &mut self.store };
			let step = shell.step(&mut cx, Budget::default());
			assert!(matches!(step, Step::SuspendReady), "suspend drains to a safepoint, got {step:?}");
			shell.externalize(&mut cx).expect("externalize");
		}
		drop(shell);
		let image = self.store.to_bytes();
		self.store = MemStore::from_bytes(&image).expect("store image decodes");
		self.engine = Engine::new(self.cfg);
		let first = Shell::restore(
			&self.engine,
			&mut Cx { host: &mut self.host, store: &mut FramesDeleteFails(&mut self.store) },
			RestoreOpts::default(),
		)
		.err();
		let (shell, _) = Shell::restore(
			&self.engine,
			&mut Cx { host: &mut self.host, store: &mut self.store },
			RestoreOpts::default(),
		)
		.expect("the second restore");
		self.shell = Some(shell);
		self.snapshots += 1;
		first
	}

	/// Externalize the shell and keep it in the rig, to run on: the image,
	/// the store's bytes, for [`Self::restore_from`].
	pub fn image(&mut self) -> Vec<u8> {
		let shell = self
			.shell
			.as_mut()
			.expect("rig holds a shell between steps");
		shell.control().request_suspend();
		let mut cx = Cx { host: &mut self.host, store: &mut self.store };
		let step = shell.step(&mut cx, Budget::default());
		assert!(matches!(step, Step::SuspendReady), "suspend drains to a safepoint, got {step:?}");
		shell.externalize(&mut cx).expect("externalize");
		self.store.to_bytes()
	}

	/// Drop the shell the rig holds, if any.
	pub fn drop_shell(&mut self) {
		drop(self.shell.take());
	}

	/// Restore a shell from `image` ([`Self::image`]) with a new engine. The
	/// shell the rig holds, if any, is dropped, or with `gone` kept without a
	/// drop and never stepped again, as a process image replaced by `execve`
	/// leaves it: nothing it holds is released or cut until the rig goes.
	pub fn restore_from(&mut self, image: &[u8], gone: bool) {
		if let Some(shell) = self.shell.take() {
			if gone {
				self._gone.push(shell);
			} else {
				drop(shell);
			}
		}
		self.store = MemStore::from_bytes(image).expect("store image decodes");
		self.engine = Engine::new(self.cfg);
		let (shell, _) = Shell::restore(
			&self.engine,
			&mut Cx { host: &mut self.host, store: &mut self.store },
			RestoreOpts::default(),
		)
		.expect("restore");
		self.shell = Some(shell);
		self.snapshots += 1;
	}

	/// Test hook: the shell's next vpid becomes `next` (a counter near
	/// [`Vpid::CEILING`](crate::bash::Vpid::CEILING)): snapshot, rewrite the
	/// stored `MiscKey::NextVpid`, restore.
	pub fn set_next_vpid(&mut self, next: u32) {
		self.set_next_vpid_with(next, RestoreOpts::default());
	}

	/// [`Self::set_next_vpid`], restoring with `opts` (`drop_frames` restores
	/// from the store's records alone, as a host that drops the frames does).
	pub fn set_next_vpid_with(&mut self, next: u32, opts: RestoreOpts) {
		let mut shell = self.shell.take().expect("rig holds a shell between steps");
		shell.control().request_suspend();
		{
			let mut cx = Cx { host: &mut self.host, store: &mut self.store };
			let step = shell.step(&mut cx, Budget::default());
			assert!(matches!(step, Step::SuspendReady), "suspend drains to a safepoint, got {step:?}");
			shell.externalize(&mut cx).expect("externalize");
		}
		drop(shell);
		crate::bash::store::StateStore::apply(
			&mut self.store,
			crate::bash::store::Change::Put(
				crate::bash::store::Key::Misc(crate::bash::store::MiscKey::NextVpid),
				crate::bash::store::Record::Misc(next.to_string().into()),
			),
		)
		.expect("write the next vpid");
		let (shell, _) = Shell::restore(
			&self.engine,
			&mut Cx { host: &mut self.host, store: &mut self.store },
			opts,
		)
		.expect("restore");
		self.shell = Some(shell);
	}
}

/// A [`MemStore`] whose delete of the frames blob fails
/// ([`Rig::snapshot_failing_once`]); every other call goes to the store.
struct FramesDeleteFails<'a>(&'a mut MemStore);

impl StateStore for FramesDeleteFails<'_> {
	fn get(&mut self, key: Key<'_>) -> Result<Option<&Record>, StoreError> {
		self.0.get(key)
	}

	fn may_have_local(&mut self, name: &[u8]) -> bool {
		self.0.may_have_local(name)
	}

	fn scan(&mut self, table: Table, f: &mut dyn FnMut(Key<'_>, &Record)) -> Result<(), StoreError> {
		self.0.scan(table, f)
	}

	fn apply(&mut self, change: Change<'_>) -> Result<(), StoreError> {
		self.0.apply(change)
	}

	fn put_blob(&mut self, slot: BlobSlot, bytes: &[u8]) -> Result<(), StoreError> {
		self.0.put_blob(slot, bytes)
	}

	fn get_blob(&mut self, slot: BlobSlot) -> Result<Option<Vec<u8>>, StoreError> {
		self.0.get_blob(slot)
	}

	fn del_blob(&mut self, slot: BlobSlot) -> Result<(), StoreError> {
		if slot == BlobSlot::Frames {
			return Err(StoreError::Backend("the frames blob cannot be deleted now".into()));
		}
		self.0.del_blob(slot)
	}

	fn epoch(&self) -> u64 {
		self.0.epoch()
	}

	fn snapshot(&mut self) -> Result<Image, StoreError> {
		self.0.snapshot()
	}
}

impl Drop for Rig {
	/// Dropping the shell releases every task and external it holds
	/// ([`FakeHost::assert_released`]); skipped while a test already panics.
	fn drop(&mut self) {
		drop(self.shell.take());
		if !std::thread::panicking() {
			self.host.assert_released();
		}
	}
}

/// Result of [`run_script`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
	/// Final status.
	pub status:    i32,
	/// Captured stdout.
	pub stdout:    Vec<u8>,
	/// Captured stderr.
	pub stderr:    Vec<u8>,
	/// Events, comparable across fault plans ([`comparable`]).
	pub events:    Vec<Value>,
	/// Snapshots taken.
	pub snapshots: u32,
	/// Pauses injected.
	pub pauses:    u32,
}

/// The shell every skeleton script runs in: `$0` = `bash` (so diagnostics
/// read like `bash -c`), `PATH=/usr/bin:/bin` over an empty `MemFs`.
pub fn skeleton_init(args: &[&str]) -> ShellInit {
	ShellInit {
		argv0: BString::from("bash"),
		args: args.iter().map(|a| BString::from(*a)).collect(),
		env: vec![(BString::from("PATH"), BString::from("/usr/bin:/bin"))],
		..ShellInit::default()
	}
}

/// Run `src` as a `-c` script with `args` under `fault`.
///
/// Panics when the case leaks vprocs, tasks or externals
/// ([`FakeHost::assert_no_leaks`]).
pub fn run_script(host: FakeHost, src: &[u8], args: &[&str], fault: Fault) -> Outcome {
	let mut rig = Rig::new(host, skeleton_init(args));
	let status = rig.run(Script::command(src.to_vec()), fault);
	let outcome = Outcome {
		status,
		stdout: rig.host.stdout.bytes(),
		stderr: rig.host.stderr.bytes(),
		events: comparable(&rig.host.events),
		snapshots: rig.snapshots,
		pauses: rig.pauses,
	};
	// Leak check after every case: leftover vprocs finish or
	// the check fails; an idle shell holds no task or external.
	let (shell, host, store) = rig.parts();
	host.assert_no_leaks(shell, store);
	outcome
}

/// Events with what legitimately differs between fault plans removed.
///
/// That is `seq`, `t_ns`, `dur_ns`, and the events the faults themselves
/// cause: `Suspended`/`Restored`/`Stopped`/`Continued`, and the
/// `UnitCompiled` a restored shell repeats for the units it can still run
/// (a shell announces each unit once).
pub fn comparable(events: &[Value]) -> Vec<Value> {
	let mut announced = std::collections::HashSet::new();
	events
		.iter()
		.filter(|e| match e["kind"].as_str() {
			Some("Suspended" | "Restored" | "Stopped" | "Continued") => false,
			Some("UnitCompiled") => announced.insert(e["data"]["unit"].to_string()),
			_ => true,
		})
		.map(|e| {
			let mut e = e.clone();
			if let Some(o) = e.as_object_mut() {
				o.remove("seq");
				o.remove("t_ns");
				if let Some(d) = o.get_mut("data").and_then(Value::as_object_mut)
					&& d.contains_key("dur_ns")
				{
					d.insert("dur_ns".into(), Value::from(0));
				}
			}
			e
		})
		.collect()
}
