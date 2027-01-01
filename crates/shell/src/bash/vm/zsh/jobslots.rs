//! zsh's job table slots held by the pipelines the shell runs itself.
//!
//! zsh 5.9 gives every pipeline `execpline` runs a slot of its job table
//! (`initjob`: the lowest free number) for as long as the pipeline runs;
//! only a sublist with no command word (assignments alone, `(( ))`,
//! `[[ ]]`, a function definition: `WC_SUBLIST_SIMPLE`, run by
//! `execsimple`) takes none. A pipeline the shell waits for frees its slot
//! when it ends; a background one keeps it as its job. A function call or a
//! `{ }` frees the slot of its pipeline before its body runs
//! (`execshfunc`, `execcursh`), unless the pipeline is the outermost one of
//! its list level (`list_pipe_job`), is in the part of a pipeline the shell
//! runs itself (`list_pipe`), or has processes. So a job a function starts
//! is `[2]` (the call holds 1), and so is one a function called by a
//! function starts (the inner call freed its slot); an `if`, a loop, `eval`
//! or `.` keeps its slot (`[3]` for a job in an `if` in a function). Every
//! list of a file `.` reads starts at the outermost level again (`execlist`
//! with `sourcelevel`), so each pipeline there keeps its slot. A fork
//! starts from an empty table whose slot 1 is its own (`entersubsh`'s
//! `clearjobtab`), and keeps the forking shell's current and previous job
//! numbers and its outermost pipeline's number. `wait` on that slot returns
//! the status of the last job that ended, which the fork inherits
//! ([`job_ended`]).
//!
//! A pipeline whose last stage the shell runs itself is a job of its own
//! slot while that stage runs ([`add_pipeline`]): the forked stages, which
//! the stage's `jobs` lists and `%N` names, until the pipeline ends, `jobs`
//! lists it done, `wait` has waited for it, or `disown` takes it.
//!
//! The engine runs no op as a pipeline starts, so the slots are found from
//! the frames when they matter ([`chain`]): each frame's open compound
//! commands, then the command at its pc while that command runs. A slot's
//! number is the lowest one free of the jobs and the outer slots, which is
//! the number zsh gave it as long as no job left the table since it
//! started; so before a job leaves (or finishes, which frees its slot), the
//! numbers of the slots held then are recorded ([`pin`], [`SlotPin`]) and
//! used from then on. A record goes with its frame, and when its frame
//! starts a list outside its command ([`list_start`]).
//!
//! Ported from zsh 5.9 (MIT-style licence, Copyright (c) 1992-1997 Paul
//! Falstad and the zsh development group).

use bstr::BString;
use serde::{Deserialize, Serialize};

use crate::bash::{
	event::NodeKind,
	ids::{Dialect, JobId, UnitId, Vpid},
	ir::{Op, Opcode, SpawnKind, Unit},
	store::{Job, JobOrigin, JobProcs, JobState, StateStore},
	vm::{
		Kernel, exec, jobctl,
		proc::{Frame, FrameKind, ScriptKind, Target, Vproc},
		state,
	},
};

/// The recorded number of a slot a running pipeline holds
/// ([`crate::bash::vm::proc::VprocZsh::job_slots`]): the pipeline of the
/// compound command or command `node` of unit `unit` in frame `frame`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlotPin {
	/// Frame index.
	pub frame:  u32,
	/// The frame's unit.
	pub unit:   UnitId,
	/// Syntax node of the compound command or command.
	pub node:   u32,
	/// The slot's number.
	pub number: u32,
}

/// What a fork keeps of its shell's slots
/// ([`crate::bash::vm::proc::VprocZsh::job_fork`]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForkSlots {
	/// The number of the forking shell's outermost running pipeline (zsh
	/// `list_pipe_job`); `None` when it ran none (`pline_level` 0: an
	/// assignment's command substitution).
	pub outer:     Option<u32>,
	/// The fork runs a command in the part of a pipeline the shell runs
	/// itself (zsh `list_pipe`).
	pub list_pipe: bool,
	/// The forking shell was reading a file `.` reads (zsh `sourcelevel`).
	pub sourced:   bool,
	/// The fork runs one command of its shell's pipeline (a background
	/// job, a pipeline stage), not a list of its own: that command takes no
	/// slot, and a function or `{ }` frees the fork's slot 1 as
	/// `execshfunc` and `execcursh` would.
	pub element:   bool,
	/// `wait` or `disown` deleted the fork's slot 1, a job without
	/// processes ([`own_slot`]), which freed it.
	#[serde(default)]
	pub freed:     bool,
}

/// Which op at the top frame's pc the caller runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum At {
	/// The `Spawn` of a background job: its pipeline is the job itself.
	Spawn,
	/// A builtin, or an op that forks: its command holds a slot (zsh
	/// `thisjob`) if it is a pipeline.
	Op,
	/// Anything else: the op holds one only while it is under way.
	Idle,
}

/// The slots the running pipelines of a vproc hold.
#[derive(Clone, Debug, Default)]
pub struct Chain {
	/// Numbers held, outermost first.
	pub held:  Vec<u32>,
	/// The keyed ones, for [`pin`].
	keys:      Vec<SlotPin>,
	/// zsh `list_pipe_job`.
	outer:     Option<u32>,
	/// No pipeline runs (zsh `pline_level` 0).
	level0:    bool,
	/// zsh `list_pipe`.
	list_pipe: bool,
	/// zsh `sourcelevel`.
	sourced:   bool,
	/// The vproc itself reads a file `.` reads (zsh `source` clears
	/// `subsh` while it does).
	sources:   bool,
	/// The numbers of the jobs that take up a slot, sorted.
	used:      Vec<u32>,
	/// Slot 1 held is the fork's own (`clearjobtab`'s `initjob`), not a
	/// pipeline's.
	own:       bool,
}

impl Chain {
	/// zsh `thisjob` for [`At::Op`]: the innermost slot.
	pub fn this(&self) -> Option<u32> {
		self.held.last().copied()
	}

	/// The lowest number ≥ 1 that no job taking up a slot and no held slot
	/// has (zsh `initjob`).
	pub fn lowest_free(&self) -> u32 {
		let mut n = 1u32;
		while self.held.contains(&n) || self.used.binary_search(&n).is_ok() {
			n = n.saturating_add(1);
		}
		n
	}

	/// Whether slot `n` is in use (zsh `STAT_INUSE`).
	fn in_use(&self, n: u32) -> bool {
		self.held.contains(&n) || self.used.binary_search(&n).is_ok()
	}
}

/// How a pipeline's command treats its slot.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Elem {
	/// A function call or `{ }` (zsh `execshfunc`, `execcursh`).
	Cursh,
	/// Any other command.
	Keeps,
}

/// Which slot a command [`take`] counts holds.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Slot {
	/// Its recorded number, else the lowest one free.
	Free,
	/// The number of the job of its pipeline ([`add_pipeline`]).
	Number(u32),
	/// None: the job of its pipeline left the table (listed once done, or
	/// disowned), which freed the slot.
	Gone,
}

/// Whether zsh does job control in `vp` (zsh `jobbing`): never in a
/// subshell.
pub fn jobbing(k: &mut Kernel, store: &mut dyn StateStore, vp: &Vproc) -> bool {
	vp.parent.is_none() && jobctl::jobbing_with(k, store)
}

/// Whether `job` takes up its slot: a finished job is gone from zsh's
/// table once reaped without job control, and once reported with it.
fn occupies(job: &Job, jobbing: bool) -> bool {
	job.origin != JobOrigin::Parent
		&& !(matches!(job.state, JobState::Done(_)) && (!jobbing || job.notified))
}

/// The slots `vp`'s running pipelines hold, numbered as zsh did: a
/// recorded number, else the lowest one free of the jobs and the outer
/// slots.
pub fn chain(vp: &Vproc, at: At, jobbing: bool) -> Chain {
	let z = vp.zsh.as_deref();
	let pins: &[SlotPin] = z.map(|z| z.job_slots.as_slice()).unwrap_or_default();
	let fork = z.and_then(|z| z.job_fork);
	// The job of a running pipeline ([`add_pipeline`]) is its slot, which
	// the pipeline's command holds.
	let mut used: Vec<u32> = vp
		.jobs
		.iter()
		.filter(|j| occupies(j, jobbing) && !j.foreground)
		.map(|j| j.number)
		.collect();
	used.sort_unstable();
	let mut c = Chain { level0: true, used, ..Chain::default() };
	if let Some(f) = fork {
		// `clearjobtab`'s `initjob`: slot 1 is the fork's own, until `wait`
		// or `disown` deletes it.
		if !f.freed {
			c.held.push(1);
			c.own = true;
		}
		c.outer = f.outer;
		c.level0 = f.outer.is_none();
		c.list_pipe = f.list_pipe;
		c.sourced = f.sourced;
	}
	let last = vp.frames.len().saturating_sub(1);
	for (fi, frame) in vp.frames.iter().enumerate() {
		if matches!(frame.kind, FrameKind::Script { what: ScriptKind::Source, .. }) {
			c.sourced = true;
			c.sources = true;
		}
		let Some(unit) = frame.unit.as_deref() else {
			continue;
		};
		// The frame's first command is no pipeline of its own: the part of
		// a pipeline the shell runs, the command a fork runs for its shell.
		let mut first = match frame.kind {
			FrameKind::Stage => Some(false),
			FrameKind::Subshell if fi == 0 && fork.is_some_and(|f| f.element) => Some(true),
			_ => None,
		};
		if frame.kind == FrameKind::Stage {
			c.list_pipe = true;
		}
		let func = matches!(frame.kind, FrameKind::Function { .. });
		for (i, &(node, _)) in frame.enters.iter().enumerate() {
			let Some(kind) = unit.nodes.get(node as usize).map(|n| n.kind) else {
				continue;
			};
			let elem = match kind {
				// A function's `{ }` body is no command: zsh runs the list
				// inside it as the body.
				NodeKind::Brace if func && i == 0 && body_node(unit) == Some(node) => continue,
				// `{ } always { }` keeps its slot (zsh `exectry`).
				NodeKind::Brace if is_try(unit, node) => Elem::Keeps,
				NodeKind::Brace => Elem::Cursh,
				// Alone in their sublist these take no slot (`execsimple`),
				// and nothing runs inside them; a `( … )`'s slot is its
				// `Spawn`, at the pc.
				NodeKind::Arith | NodeKind::Cond | NodeKind::Subshell => continue,
				_ => Elem::Keeps,
			};
			take(&mut c, &mut first, elem, Slot::Free, pins, key(fi, unit, node));
		}
		// `time coproc cmd`: `exectime`'s pipeline holds its slot while it
		// starts the coprocess's job.
		if at == At::Spawn
			&& fi == last
			&& exec::timed_spawn(unit, frame.pc)
			&& let Some(time) = frame
				.pc
				.checked_sub(1)
				.and_then(|t| unit.ops.get(t as usize))
			&& unit
				.ops
				.get(frame.pc as usize)
				.filter(|o| o.code == Opcode::Spawn)
				.and_then(|o| unit.spawns.get(o.a as usize))
				.is_some_and(|s| matches!(s.kind, SpawnKind::Coproc { .. }))
		{
			take(&mut c, &mut first, Elem::Keeps, Slot::Free, pins, key(fi, unit, time.node));
		}
		let running = match at {
			At::Spawn if fi == last => false,
			At::Op if fi == last => true,
			_ => frame.scratch.is_some(),
		};
		if running
			&& let Some(op) = unit.ops.get(frame.pc as usize)
			&& let Some(elem) = op_elem(frame, unit, *op)
		{
			let slot = pipeline_slot(vp, frame);
			take(&mut c, &mut first, elem, slot, pins, key(fi, unit, op.node));
		}
	}
	c
}

/// The key of command `node` of frame `fi`, running `unit`.
fn key(fi: usize, unit: &Unit, node: u32) -> SlotPin {
	SlotPin { frame: u32::try_from(fi).unwrap_or(u32::MAX), unit: unit.id, node, number: 0 }
}

/// The slot of the pipeline whose `Spawn` is at `frame`'s pc while the
/// shell runs its last stage: that of the pipeline's job
/// ([`add_pipeline`]) while the job is in the table, none once it left
/// (its processes with it when `disown` took it, [`pipeline_disowned`]).
fn pipeline_slot(vp: &Vproc, frame: &Frame) -> Slot {
	let Some(sc) = frame.scratch.as_deref().filter(|sc| sc.inline().is_some()) else {
		return Slot::Free;
	};
	let Some(&(first, _)) = sc.children.first() else {
		return Slot::Gone;
	};
	vp.jobs
		.iter()
		.find(|j| j.foreground && j.own() && j.vpid == first)
		.map_or(Slot::Gone, |j| Slot::Number(j.number))
}

/// One command `elem` (`key`: node and frame) whose pipeline runs: it
/// holds slot `slot`, unless it is its frame's first command (`first`) or
/// it is a function or `{ }` that frees it.
fn take(
	c: &mut Chain,
	first: &mut Option<bool>,
	elem: Elem,
	slot: Slot,
	pins: &[SlotPin],
	key: SlotPin,
) {
	match first.take() {
		// A fork's command: a function or `{ }` frees the fork's slot 1
		// (no `execlist` started a level for it).
		Some(true) => {
			if elem == Elem::Cursh && !c.list_pipe && c.outer != Some(1) {
				c.held.retain(|&n| n != 1);
				c.own = false;
			}
			return;
		},
		Some(false) => return,
		None => {},
	}
	let number = match slot {
		Slot::Number(n) => n,
		// zsh's `pline_level` stays up while the pipeline runs.
		Slot::Gone => {
			c.level0 = false;
			return;
		},
		Slot::Free => pins
			.iter()
			.find(|p| p.frame == key.frame && p.node == key.node && p.unit == key.unit)
			.map_or_else(|| c.lowest_free(), |p| p.number),
	};
	// zsh `if (!pline_level++) list_pipe_job = newjob`; a sourced list
	// starts at level 0.
	if c.level0 || c.sourced {
		c.outer = Some(number);
		c.level0 = false;
	}
	if elem == Elem::Cursh && !c.list_pipe && c.outer != Some(number) {
		return;
	}
	c.held.push(number);
	c.keys.push(SlotPin { number, ..key });
}

/// How the command of `op` at `frame`'s pc treats its pipeline's slot;
/// `None` when it takes none.
fn op_elem(frame: &Frame, unit: &Unit, op: Op) -> Option<Elem> {
	match op.code {
		Opcode::Exec => {
			let cmd = unit.cmds.get(op.a as usize)?;
			let words = unit
				.lists
				.get(cmd.words as usize)
				.is_some_and(|w| !w.is_empty());
			// Assignments alone (`execsimple`).
			if !words && cmd.redirs.is_none() {
				return None;
			}
			let func = frame
				.scratch
				.as_deref()
				.and_then(|sc| sc.exec.as_deref())
				.is_some_and(|e| matches!(e.target, Some(Target::Function(_))));
			Some(if func { Elem::Cursh } else { Elem::Keeps })
		},
		// `() { … }` without arguments is a function definition.
		Opcode::CallAnon => unit
			.lists
			.get(op.b as usize)
			.is_some_and(|w| !w.is_empty())
			.then_some(Elem::Cursh),
		Opcode::Spawn => match unit.spawns.get(op.a as usize)?.kind {
			SpawnKind::Subshell | SpawnKind::Pipeline => Some(Elem::Keeps),
			SpawnKind::Background | SpawnKind::Coproc { .. } => None,
		},
		_ => None,
	}
}

/// The node of a function unit's body command (lowered first).
fn body_node(unit: &Unit) -> Option<u32> {
	unit.root?;
	unit
		.ops
		.iter()
		.find(|op| op.code == Opcode::Enter)
		.map(|op| op.node)
}

/// Whether the `{ }` of `node` is `{ } always { }`.
fn is_try(unit: &Unit, node: u32) -> bool {
	unit
		.ops
		.windows(2)
		.any(|w| w[0].code == Opcode::Enter && w[0].node == node && w[1].code == Opcode::TryEnter)
}

/// Record the numbers of the slots `vp`'s running pipelines hold now:
/// a job is about to leave its table or finish.
pub fn pin(vp: &mut Vproc, jobbing: bool) {
	let c = chain(vp, At::Idle, jobbing);
	if c.keys.is_empty() {
		return;
	}
	let pins = &mut vp.zsh_state().job_slots;
	for k in c.keys {
		match pins
			.iter_mut()
			.find(|p| p.frame == k.frame && p.node == k.node && p.unit == k.unit)
		{
			Some(p) => p.number = k.number,
			None => pins.push(k),
		}
	}
}

/// The top frame starts a list (a zsh list marker): the records of the
/// commands that ran in it have ended; those of its open compound
/// commands stay.
pub fn list_start(vp: &mut Vproc) {
	let Some(z) = vp.zsh.as_deref_mut() else {
		return;
	};
	if z.job_slots.is_empty() {
		return;
	}
	let Some(frame) = vp.frames.last() else {
		return;
	};
	let fi = u32::try_from(vp.frames.len() - 1).unwrap_or(u32::MAX);
	z.job_slots
		.retain(|p| p.frame != fi || frame.enters.iter().any(|&(node, _)| node == p.node));
	vp.trim_zsh();
}

/// Frames from `keep` on are gone, and so are their records.
pub fn frames_gone(vp: &mut Vproc, keep: usize) {
	let Some(z) = vp.zsh.as_deref_mut() else {
		return;
	};
	if z.job_slots.is_empty() {
		return;
	}
	z.job_slots.retain(|p| (p.frame as usize) < keep);
	vp.trim_zsh();
}

/// zsh `setprevjob` with `c` the slots held: the highest stopped job, else
/// the highest slot in use, other than the current job and `c`'s
/// `thisjob` (`this`).
fn prevjob(vp: &Vproc, c: &Chain, this: Option<u32>, jobbing: bool) -> Option<u32> {
	let cur = vp.jobs.current;
	let other = |n: u32| Some(n) != cur && Some(n) != this;
	let stopped = vp
		.jobs
		.iter()
		.filter(|j| occupies(j, jobbing) && matches!(j.state, JobState::Stopped(_)))
		.map(|j| j.number)
		.filter(|&n| other(n))
		.max();
	stopped.or_else(|| {
		c.used
			.iter()
			.chain(&c.held)
			.copied()
			.filter(|&n| other(n))
			.max()
	})
}

/// zsh `setprevjob` for `vp` now, the op at its pc being `at`.
pub fn setprevjob(vp: &Vproc, at: At, jobbing: bool) -> Option<u32> {
	let c = chain(vp, at, jobbing);
	prevjob(vp, &c, this_of(&c, at), jobbing)
}

/// zsh `thisjob` as `at` runs: the innermost slot when the op holds one.
fn this_of(c: &Chain, at: At) -> Option<u32> {
	match at {
		At::Op | At::Idle => c.this(),
		At::Spawn => None,
	}
}

/// zsh `setcurjob` (`bin_fg`): a current job that is the builtin's own slot
/// or no slot in use gives way to the previous one, twice at most.
pub fn setcurjob(vp: &mut Vproc, jobbing: bool) {
	let c = chain(vp, At::Op, jobbing);
	let this = c.this();
	for _ in 0..2 {
		let cur = vp.jobs.current;
		if cur != this && cur.is_none_or(|n| c.in_use(n)) {
			return;
		}
		vp.jobs.current = vp.jobs.previous;
		vp.jobs.previous = prevjob(vp, &c, this, jobbing);
	}
}

/// zsh `printjob`'s deletion of finished job `number`: the current job
/// falls back to the previous one, whose place the finished job takes
/// until `setprevjob` picks another. A second call for the same job changes
/// nothing.
pub fn gone(vp: &mut Vproc, number: u32, at: At, jobbing: bool) {
	if vp.jobs.current == Some(number) {
		vp.jobs.current = vp.jobs.previous;
		vp.jobs.previous = Some(number);
	}
	if vp.jobs.previous == Some(number) {
		vp.jobs.previous = setprevjob(vp, at, jobbing);
	}
}

/// `bin_fg`'s shuffle of the current and previous jobs before `fg`, `bg`
/// or `wait` acts on job `number`: the job stops being current (and
/// becomes the previous one but for `bg`), a previous job missing or the
/// job itself is picked again (`setprevjob`), then a current one missing.
pub fn shuffle(vp: &mut Vproc, number: u32, bg: bool, jobbing: bool) {
	if vp.jobs.current == Some(number) {
		vp.jobs.current = vp.jobs.previous;
		vp.jobs.previous = if bg { None } else { Some(number) };
	}
	if vp.jobs.previous == Some(number) || vp.jobs.previous.is_none() {
		vp.jobs.previous = setprevjob(vp, At::Op, jobbing);
	}
	if vp.jobs.current.is_none() {
		vp.jobs.current = vp.jobs.previous;
		vp.jobs.previous = setprevjob(vp, At::Op, jobbing);
	}
}

/// zsh `getjob`'s test of `%number`: a job of the table the shell lists
/// (with a copy of its parent's, that one), or a slot in use other than
/// the builtin's own.
pub fn names_job(vp: &Vproc, number: u32, jobbing: bool) -> bool {
	if vp.jobs.iter().any(|j| j.origin == JobOrigin::Parent) {
		return vp.jobs.get(number).is_some();
	}
	let c = chain(vp, At::Op, jobbing);
	number != 0 && c.in_use(number) && c.this() != Some(number)
}

/// Whether `%number` names a fork's own slot 1 (`clearjobtab`'s
/// `initjob`) other than the builtin's: a job of no processes, neither
/// `STAT_NOPRINT` nor in the table. `jobs` prints nothing for it, and
/// `wait` and `disown` delete it ([`free_own_slot`]).
pub fn own_slot(vp: &Vproc, number: u32, jobbing: bool) -> bool {
	// With a copy of its shell's table zsh reads that one (`oldjobtab`).
	if number != 1
		|| vp.jobs.get(number).is_some()
		|| vp.jobs.iter().any(|j| j.origin == JobOrigin::Parent)
	{
		return false;
	}
	let c = chain(vp, At::Op, jobbing);
	c.own && c.held.first() == Some(&1) && c.this() != Some(1)
}

/// `deletejob` of a fork's own slot 1 ([`own_slot`]): the slots held are
/// recorded first ([`pin`]), and the slot is free from then on.
pub fn free_own_slot(vp: &mut Vproc, jobbing: bool) {
	pin(vp, jobbing);
	if let Some(f) = vp.zsh.as_deref_mut().and_then(|z| z.job_fork.as_mut()) {
		f.freed = true;
	}
}

/// A job of `vp` ended with `status`, the status of its last process
/// (zsh `update_job`, which sets `lastval2` as it reaps the job's last
/// process; `pipefail` plays no part): what `wait` on a fork's own slot
/// returns ([`lastval2`]).
pub fn job_ended(vp: &mut Vproc, status: i32) {
	if vp.mode.dialect() != Dialect::Zsh {
		return;
	}
	vp.zsh_state().lastval2 = status;
}

/// The program the command on top of `vp` forked for ended with `status`
/// (zsh forks for a command that is no function or builtin): the job it
/// is ended, or, for the last stage's own command, that process of the
/// pipeline's job ([`PipelineWait::last`]).
///
/// [`PipelineWait::last`]: crate::bash::vm::proc::PipelineWait::last
pub fn program_ended(k: &mut Kernel, store: &mut dyn StateStore, vp: &mut Vproc, status: i32) {
	if vp.mode.dialect() != Dialect::Zsh {
		return;
	}
	let top = vp.frames.len().wrapping_sub(1);
	if exec::own_last_stage(&vp.frames, top, false) {
		stage_forked(k, store, vp, top - 1, status);
	} else {
		job_ended(vp, status);
	}
}

/// `vp` reaped its child `child`, which ended with `status`: a process of
/// the job of the children a `Spawn` of it waits for (a pipeline's stages,
/// a `( … )`). zsh's job of the `( … )` a pipeline's last stage is, is the
/// pipeline's ([`PipelineWait::last`]). Returns the job of a pipeline
/// whose last stage the shell runs ([`add_pipeline`]), its first process,
/// when that job ended now while the stage runs a command of its own job:
/// zsh `update_job` runs the `CHLD` trap for a job other than `thisjob`.
///
/// [`PipelineWait::last`]: crate::bash::vm::proc::PipelineWait::last
pub fn child_reaped(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	child: Vpid,
	status: i32,
) -> Option<Vpid> {
	if vp.mode.dialect() != Dialect::Zsh {
		return None;
	}
	let waits = |f: &Frame| {
		f.scratch
			.as_deref()
			.is_some_and(|sc| sc.children.iter().any(|&(v, s)| v == child && s.is_none()))
	};
	let at = vp.frames.iter().rposition(waits)?;
	if exec::own_last_stage(&vp.frames, at, true) {
		stage_forked(k, store, vp, at - 1, status);
		return None;
	}
	if !spawn_job_done(k, store, vp, at) {
		return None;
	}
	let sc = vp.frames[at].scratch.as_deref()?;
	let pipeline = sc.pipeline.as_deref()?;
	// The stage on its own command (a builtin or program, its `( … )`):
	// the job is `thisjob`.
	let top = vp.frames.len() - 1;
	if pipeline.inline.is_none()
		|| pipeline.last.is_some()
		|| exec::own_last_stage(&vp.frames, top, false)
		|| exec::own_last_stage(&vp.frames, top, true)
	{
		return None;
	}
	sc.children.first().map(|&(v, _)| v)
}

/// The process the last stage of the pipeline whose `Spawn` frame `at` of
/// `vp` is at forked for its own command ended with `status`: the last
/// process of the pipeline's job ([`PipelineWait::last`]).
///
/// [`PipelineWait::last`]: crate::bash::vm::proc::PipelineWait::last
fn stage_forked(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	at: usize,
	status: i32,
) {
	if let Some(sc) = vp.frames.get_mut(at).and_then(|f| f.scratch.as_deref_mut()) {
		sc.pipeline().last = Some(status);
	}
	spawn_job_done(k, store, vp, at);
}

/// zsh `update_job` of the job of the children the `Spawn` of frame `at`
/// of `vp` waits for: once each of its processes ended, in the order they
/// are reaped, it ended with the last one's status. Whether it ended now.
fn spawn_job_done(k: &mut Kernel, store: &mut dyn StateStore, vp: &mut Vproc, at: usize) -> bool {
	let Some(sc) = vp.frames.get(at).and_then(|f| f.scratch.as_deref()) else {
		return false;
	};
	let mut last = None;
	for &(v, s) in &sc.children {
		let Some(s) = s.or_else(|| k.proc_state(store, v).and_then(|s| s.exited())) else {
			return false;
		};
		last = Some(s);
	}
	let Some(status) = sc.pipeline.as_deref().and_then(|p| p.last).or(last) else {
		return false;
	};
	job_ended(vp, status);
	true
}

/// zsh's `lastval2` of `vp` ([`job_ended`]).
pub fn lastval2(vp: &Vproc) -> i32 {
	vp.zsh.as_deref().map_or(0, |z| z.lastval2)
}

/// Whether `kill` of job `number` reaches processes: a job of the table
/// that runs or is stopped. zsh `killjb` of a slot without processes (a
/// running pipeline's, a free one a stale `%+` names) signals nothing and
/// succeeds.
pub fn has_processes(vp: &Vproc, number: u32, jobbing: bool) -> bool {
	vp.jobs
		.get(number)
		.is_some_and(|j| j.origin == JobOrigin::Parent || occupies(j, jobbing))
}

/// zsh `initjob` and `spawnjob` for the background job `id` of `vp`, vproc
/// `vpid`: it takes the lowest free slot, and becomes the current job
/// unless that one is stopped (else the previous one, unless that one is);
/// in a forked subshell outside a file `.` reads it changes neither. An
/// entry the number still has (a finished job zsh has deleted) leaves the
/// table, its status kept for `wait`; so does the job table a subshell
/// copied ([`clearoldjobtab`]). Returns the job's number and what its
/// vproc keeps of the slots.
pub fn add_job(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	id: JobId,
	vpid: Vpid,
	text: BString,
	control: bool,
) -> (u32, ForkSlots) {
	clearoldjobtab(vp);
	let jobbing = jobbing(k, store, vp);
	let c = chain(vp, At::Spawn, jobbing);
	let number = c.lowest_free();
	let wd = vp.cwd.clone();
	if let Some(old) = vp.jobs.add_numbered(number, id, vpid, text, control, wd)
		&& let JobState::Done(status) = old.state
	{
		state::save_status(&mut k.root, store, vp, old.vpid, old.pid(), status);
	}
	let subsh = vp.parent.is_some() && !vp.in_place() && !c.sources;
	if !subsh {
		let stopped = |n: Option<u32>| {
			n.and_then(|n| vp.jobs.get(n))
				.is_some_and(|j| occupies(j, jobbing) && matches!(j.state, JobState::Stopped(_)))
		};
		if !stopped(vp.jobs.current) {
			vp.jobs.current = Some(number);
			vp.jobs.previous = prevjob(vp, &c, Some(number), jobbing);
		} else if !stopped(vp.jobs.previous) {
			vp.jobs.previous = Some(number);
		}
	}
	(number, element_fork(&c, number))
}

/// What the vproc of a job that takes slot `number` keeps, `c` being the
/// slots of the shell that starts it.
fn element_fork(c: &Chain, number: u32) -> ForkSlots {
	ForkSlots {
		outer:     if c.level0 || c.sourced {
			Some(number)
		} else {
			c.outer
		},
		list_pipe: c.list_pipe,
		sourced:   c.sourced,
		element:   true,
		freed:     false,
	}
}

/// What the vproc of a job disowned as it starts (`&|`, `&!`) keeps: the
/// slot it had while zsh started it. The job table a subshell copied goes
/// ([`clearoldjobtab`]).
pub fn disowned_fork(k: &mut Kernel, store: &mut dyn StateStore, vp: &mut Vproc) -> ForkSlots {
	clearoldjobtab(vp);
	let c = chain(vp, At::Spawn, jobbing(k, store, vp));
	element_fork(&c, c.lowest_free())
}

/// zsh `clearoldjobtab` as `execpline` starts an asynchronous job: the job
/// table a subshell copied from its shell under job control (`oldjobtab`,
/// which `jobs` lists until then) is gone.
fn clearoldjobtab(vp: &mut Vproc) {
	vp.jobs.list.retain(|j| j.origin != JobOrigin::Parent);
}

/// A foreground job that stopped gets the lowest free slot (its pipeline's
/// is no longer held); the caller makes it current. Returns its number.
pub fn add_stopped(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	id: JobId,
	vpid: Vpid,
	text: BString,
) -> u32 {
	let jobbing = jobbing(k, store, vp);
	let number = chain(vp, At::Idle, jobbing).lowest_free();
	let wd = vp.cwd.clone();
	if let Some(old) = vp.jobs.add_numbered(number, id, vpid, text, true, wd)
		&& let JobState::Done(status) = old.state
	{
		state::save_status(&mut k.root, store, vp, old.vpid, old.pid(), status);
	}
	number
}

/// The slot of the pipeline that the top frame's `Spawn` starts: `None`
/// when the pipeline holds none (the command of a fork's job).
pub fn pipeline_number(k: &mut Kernel, store: &mut dyn StateStore, vp: &Vproc) -> Option<u32> {
	let c = chain(vp, At::Op, jobbing(k, store, vp));
	let frame = vp.frames.last()?;
	let unit = frame.unit.as_deref()?;
	let node = unit.ops.get(frame.pc as usize)?.node;
	let want = key(vp.frames.len() - 1, unit, node);
	c.keys
		.last()
		.filter(|p| p.frame == want.frame && p.unit == want.unit && p.node == want.node)
		.map(|p| p.number)
}

/// zsh's job of a pipeline whose last stage the shell runs itself
/// (`execpline`'s `newjob` while that stage runs): the forked stages
/// `procs`, with text `text`, in the pipeline's slot `number`
/// ([`pipeline_number`]). The stage's `jobs` lists it and `%number` names
/// it. It leaves the table when the pipeline ends ([`pipeline_ended`]),
/// when `jobs` lists it after it is done, or when `disown` takes it. The
/// current and previous jobs stay (zsh `initjob`). An entry that still
/// has the number (a finished job zsh has deleted) leaves the table, and
/// its status is kept for `wait`.
pub fn add_pipeline(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	number: u32,
	id: JobId,
	text: BString,
	procs: JobProcs,
) {
	let Some(first) = procs.list.first().map(|p| p.vpid) else {
		return;
	};
	let wd = vp.cwd.clone();
	if let Some(old) = vp.jobs.add_numbered(number, id, first, text, false, wd)
		&& let JobState::Done(status) = old.state
	{
		state::save_status(&mut k.root, store, vp, old.vpid, old.pid(), status);
	}
	if let Some(job) = vp.jobs.get_mut(number) {
		job.foreground = true;
		job.procs = Some(Box::new(procs));
	}
}

/// The pipeline whose first forked stage is vproc `first` ended, or the
/// shell left it: its job ([`add_pipeline`]) leaves the table, and the
/// current and previous jobs stay (zsh `deletejob`).
pub fn pipeline_ended(vp: &mut Vproc, first: Vpid) {
	vp.jobs
		.list
		.retain(|j| !(j.foreground && j.own() && j.vpid == first));
}

/// `disown` took the job of a running pipeline ([`add_pipeline`]), whose
/// processes are `procs`: the pipeline neither waits for them nor counts
/// their statuses (zsh's `deletejob` empties the job's process list, so
/// `$pipestatus` holds the last stage's alone), and the pipe ends the
/// shell held for them close (`deletefilelist`).
pub fn pipeline_disowned(vp: &mut Vproc, procs: &[Vpid]) {
	crate::bash::vm::exec::release_pipe_ends(vp, procs);
	for sc in vp
		.frames
		.iter_mut()
		.filter_map(|f| f.scratch.as_deref_mut())
		.filter(|sc| sc.inline().is_some())
	{
		sc.children.retain(|(v, _)| !procs.contains(v));
	}
}

/// `wait` waited for the job of a running pipeline ([`add_pipeline`]),
/// the foreground job whose vproc is `vpid`, until it was done. zsh's
/// `zwaitjob` locks the job, and a locked job that is done leaves the table
/// (`update_job`'s `printjob`, or `zwaitjob`'s own for one done already).
/// The pipeline then counts its processes' statuses no more, as after
/// `disown` ([`pipeline_disowned`]), and the processes are reaped.
pub fn pipeline_waited(k: &mut Kernel, store: &mut dyn StateStore, vp: &mut Vproc, vpid: Vpid) {
	let Some(job) = vp.jobs.foreground(vpid) else {
		return;
	};
	let number = job.number;
	let procs: Vec<Vpid> = job
		.procs
		.as_deref()
		.map_or_default(|p| p.list.iter().map(|p| p.vpid).collect());
	let jobbing = jobbing(k, store, vp);
	pin(vp, jobbing);
	vp.jobs
		.list
		.retain(|j| !(j.foreground && j.own() && j.vpid == vpid));
	if jobbing {
		gone(vp, number, At::Op, jobbing);
	}
	pipeline_disowned(vp, &procs);
	for v in procs {
		k.proc_collect(store, v);
	}
}

/// What a fork of `vp` keeps of its slots (zsh `entersubsh`), the op that
/// forks holding its pipeline's.
pub fn fork_of(vp: &Vproc, jobbing: bool) -> ForkSlots {
	let c = chain(vp, At::Op, jobbing);
	ForkSlots {
		outer:     c.outer,
		list_pipe: c.list_pipe,
		sourced:   c.sourced,
		element:   false,
		freed:     false,
	}
}

/// Background job `vpid` of `vp` is about to end: without job control
/// zsh deletes it as it reaps it (`update_job`'s `printjob`), which frees
/// its slot, so the running pipelines' numbers are recorded first. Returns
/// the job's number when it goes, for [`ended`].
pub fn ending(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	vpid: Vpid,
) -> Option<u32> {
	if vp.mode.dialect() != Dialect::Zsh {
		return None;
	}
	let number = vp.jobs.by_vpid(vpid).filter(|j| j.own())?.number;
	if jobbing(k, store, vp) {
		return None;
	}
	pin(vp, false);
	Some(number)
}

/// Background job `number` ended ([`ending`]): `printjob`'s fix-up of the
/// current and previous jobs.
pub fn ended(vp: &mut Vproc, number: u32) {
	gone(vp, number, At::Idle, false);
}
