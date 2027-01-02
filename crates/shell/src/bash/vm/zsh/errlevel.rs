//! zsh `execlist`'s failure checks for an error (`errflag`, exec.c
//! 1553-1578). zsh runs them after each list at the list's own level, the
//! failing command's list first, while the error is still set: the `ZERR`
//! trap does not run there (`dotrap` does nothing while `errflag` is set),
//! yet `donetrap` is set as if it had; `ERR_EXIT` exits at once
//! (`realexit`: no `EXIT` trap, no always-list); `ERR_RETURN` sets
//! `retflag`. Each list that holds the failing one gets its turn on the way
//! out, up to the error's catcher (an `eval`, `.` file or trap action) or
//! the shell's top level. A list skips the checks once `donetrap` is set,
//! once a compound command that ended has set `this_noerrexit` (`execif`,
//! `execfor`, `execcursh`, …; the flag stays set on the way out), when a
//! `&&` skipped the rest of it (`this_donetrap`) and in a condition
//! (`noerrexit`). The command that ran the catcher skips its own checks the
//! same way ([`Checks::Reached`]). Each level reads the options and the
//! `ZERR` trap as they are there: a function's return can restore them
//! (`LOCAL_OPTIONS`, `LOCAL_TRAPS`, sticky emulation).
//!
//! Ported from zsh 5.9 (MIT-style licence, Copyright (c) 1992-1997 Paul
//! Falstad and the zsh development group).

use crate::bash::{
	event::NodeKind,
	ids::Dialect,
	ir::{AssignOp, AssignVal, Op, Opcode, Part, SpawnKind, Unit},
	store::{TrapKey, ZshScope},
	syntax::zsh::tok::{EQUALS, INANG, INPAR, OUTANGPROC},
	vm::{
		Cx, Kernel,
		exec::zerr_trapped,
		proc::{Frame, FrameKind, LoopKind, ScriptKind, Vproc},
		state,
	},
	zshopt::ZshOpt,
};

/// What the checks decided for an error.
pub enum Checks {
	/// `ERR_EXIT` applied at a level: the shell exits now with this status.
	Exit(i32),
	/// The error reached its catcher, or the bottom frame.
	Reached {
		/// `donetrap` is still set: the command that ran the catcher skips
		/// its own checks, and so do the commands further out that end
		/// with it.
		donetrap: bool,
		/// `this_noerrexit` is still set: the same, until a function's
		/// forced return (`doshfunc`) clears it.
		leak:     bool,
		/// `ERR_RETURN` set `retflag` in the catcher's own frame: once the
		/// catcher is left, the innermost function or `.` file returns.
		ret:      bool,
	},
	/// A try-list or an always-list holds the error: its end decides.
	Pending,
}

/// zsh `execlist`'s checks for an error with status `status` in the top
/// frame, at each level from the failing command's list out to frame
/// `floor` (the catcher's, or the first frame). Only a status other than 0
/// is checked: an error that leaves `lastval` 0 (`return 1/0`) passes. The
/// top frame's flags ([`super::super::proc::ErrFlags`]: a compound command
/// or a ZERR trap earlier in the list) are zsh's globals as the error
/// comes: either stops them all.
pub fn checks(k: &mut Kernel, vp: &Vproc, cx: &mut Cx<'_>, status: i32, floor: usize) -> Checks {
	let top = vp.frames.last();
	let mut chain = Chain {
		lastval:  status,
		donetrap: top.is_some_and(|f| f.err.done()),
		leak:     top.is_some_and(|f| f.err.noerrexit()),
		ret:      false,
	};
	if status == 0 {
		return chain.reached();
	}
	let mut opt = |k: &mut Kernel, o| {
		state::zsh_option(&mut k.root, cx.store, vp, o).unwrap_or_else(|err| {
			k.fail(err);
			false
		})
	};
	let mut opts = Opts {
		errexit:      opt(k, ZshOpt::Errexit),
		errreturn:    opt(k, ZshOpt::Errreturn),
		interactive:  opt(k, ZshOpt::Interactive),
		localoptions: opt(k, ZshOpt::Localoptions),
		zerr:         zerr_trapped(k, cx, vp),
	};
	// The scopes above the next zsh call state to read, walked down with
	// the frames: each zsh-dialect call has one, nothing else does.
	let mut scope = state::scope_count(&k.root, vp);
	for fi in (floor..vp.frames.len()).rev() {
		let f = &vp.frames[fi];
		// The last stage of a pipeline the shell runs itself: its list is
		// the pipeline's, a frame below.
		if f.kind == FrameKind::Stage {
			continue;
		}
		let Some(unit) = f
			.unit
			.as_deref()
			.filter(|u| u.mode.dialect() == Dialect::Zsh)
		else {
			break;
		};
		let site = Site::of(unit, f);
		// The error came from a `case` word: `execcase` set
		// `this_noerrexit` before this list's checks.
		if site.own.is_some_and(|node| {
			unit
				.nodes
				.get(node as usize)
				.is_some_and(|n| n.kind == NodeKind::Case)
		}) {
			chain.leak = true;
		}
		let end = site.list_end(unit, f.pc, chain.lastval);
		if let Some(code) = chain.level(&opts, vp, fi, site.cond(unit), end) {
			return Checks::Exit(code);
		}
		if f
			.loops
			.iter()
			.any(|r| matches!(r.kind, LoopKind::Try { .. }))
		{
			return Checks::Pending;
		}
		if site.in_compound(unit, f) {
			chain.leak = true;
		}
		if !matches!(f.kind, FrameKind::Function { .. }) {
			break;
		}
		// zsh `doshfunc`: a forced return clears `retflag` and
		// `this_noerrexit` as the function returns.
		if chain.ret {
			chain.ret = false;
			chain.leak = false;
		}
		if matches!(f.kind, FrameKind::Function { zsh: true, .. }) {
			let saved = loop {
				let Some(i) = scope.checked_sub(1) else {
					break None;
				};
				scope = i;
				match state::scope_zsh(cx.store, vp, i) {
					Ok(Some(z)) => break Some(z),
					Ok(None) => {},
					Err(err) => {
						k.fail(err);
						break None;
					},
				}
			};
			if let Some(saved) = saved {
				opts.leave(&saved);
			}
		}
	}
	chain.reached()
}

/// zsh `noerrexit` in frame `fi` from a DEBUG trap (`execlist` around
/// `dotrap(SIGDEBUG)`): no ZERR trap nor `ERR_EXIT` in the trap's action or
/// any function it calls, and no `ERR_RETURN` outside such a function
/// (`doshfunc` clears `NOERREXIT_RETURN`). `(no_exit, no_return)`.
pub fn debug_noerrexit(vp: &Vproc, fi: usize) -> (bool, bool) {
	if vp.trap_frames == 0 {
		return (false, false);
	}
	let frames = &vp.frames[..(fi + 1).min(vp.frames.len())];
	let Some(d) = frames.iter().rposition(|g| {
		matches!(g.kind, FrameKind::Script { what: ScriptKind::Trap { key: TrapKey::Debug, .. }, .. })
	}) else {
		return (false, false);
	};
	let function = frames[d..]
		.iter()
		.any(|g| matches!(g.kind, FrameKind::Function { .. }));
	(true, !function)
}

/// The pc of the `LIST_END` marker that follows `pc` in a zsh unit past
/// only a command's own ending ops (its redirections' restore, a `time`
/// report): `None` when more of the list comes first.
pub fn list_end_at(unit: &Unit, pc: u32) -> Option<u32> {
	let mut p = pc;
	loop {
		let op = unit.ops.get(p as usize)?;
		match op.code {
			Opcode::PopRedir | Opcode::TimeEnd => p += 1,
			Opcode::Nop if op.b == Op::LIST_END => return Some(p),
			_ => return None,
		}
	}
}

/// Whether `pc` in a pipeline's last stage that the shell runs itself
/// (a `Stage` frame), or in a forked job's own code, is that code's end,
/// past only a command's own ending ops (its redirections' restore, a
/// `time` report, the `Leave` of the compound command it ends, as a
/// subshell's after its `Spawn`): zsh runs that command with `execcmd`,
/// no list of its own, so its checks are the pipeline's, at its list, or
/// none in a fork. A command in a list inside it has that list's end
/// marker first.
pub fn stage_end_at(unit: &Unit, pc: u32) -> bool {
	let mut p = pc;
	loop {
		let Some(op) = unit.ops.get(p as usize) else {
			return false;
		};
		match op.code {
			Opcode::PopRedir | Opcode::TimeEnd | Opcode::Leave => p += 1,
			Opcode::SubExit => return true,
			_ => return false,
		}
	}
}

/// The pc of the `LIST_END` marker of the innermost list around `pc` in a
/// zsh unit: `None` in a unit without one (an empty function body).
pub fn list_end_around(unit: &Unit, pc: u32) -> Option<u32> {
	(0..pc.min(unit.ops.len() as u32)).rev().find_map(|p| {
		let op = unit.ops[p as usize];
		(op.code == Opcode::Nop && op.b == Op::LIST_START && op.a > pc).then_some(op.a)
	})
}

/// zsh `execlist` after a `return` in the command at frame `fi`'s pc set
/// `retflag`: whether the list's checks apply, and the status the list
/// leaves, for a return outside any condition ([`Op::COND`] clear: no
/// connector follows it; [`chain`] runs one that does). Nothing after the
/// return runs (`execpline2` returns at once). No checks in a condition, in
/// a DEBUG trap, or once `donetrap` or `this_noerrexit` is set.
pub fn return_end(vp: &Vproc, fi: usize, status: i32) -> (bool, i32) {
	let Some(f) = vp.frames.get(fi) else {
		return (false, status);
	};
	let Some(unit) = f.unit.as_deref() else {
		return (false, status);
	};
	let site = Site::of(unit, f);
	let ops = &unit.ops;
	let stop = site
		.marker
		.and_then(|m| ops.get(m as usize))
		.map_or(ops.len() as u32, |op| op.a);
	let mut p = skip_command(unit, f.pc);
	let (mut status, mut negated, mut ran) = (status, false, true);
	let mut steps = ops.len();
	while p < stop && steps > 0 {
		steps -= 1;
		let Some(&op) = ops.get(p as usize) else {
			break;
		};
		match op.code {
			Opcode::Not => {
				status = i32::from(status == 0);
				negated = true;
				p += 1;
			},
			Opcode::BrFail | Opcode::BrOk => {
				if (status != 0) == (op.code == Opcode::BrFail) {
					p = op.a;
					ran = false;
				} else {
					p += 1;
				}
			},
			Opcode::Jmp if op.a > p => p = op.a,
			Opcode::Exec | Opcode::CallAnon | Opcode::Spawn | Opcode::Enter | Opcode::FuncDef => {
				// A later pipeline the connectors reach: it does not run.
				negated = false;
				ran = true;
				p = skip_command(unit, p);
			},
			Opcode::End => break,
			_ => p += 1,
		}
	}
	let checks = ran
		&& !negated
		&& status != 0
		&& !site.cond(unit)
		&& !f.ignore_errexit
		&& !f.err.skips()
		&& !debug_noerrexit(vp, fi).0;
	(checks, status)
}

/// What zsh `execlist` does next in the `&&`/`||` chain of a list a
/// `return` leaves ([`chain`]).
pub enum RetChain {
	/// The simple pipeline that starts at `start` runs, with `$?` at
	/// `status` (a `!` pipeline skipped before it inverted it).
	Run { start: u32, status: i32 },
	/// The list ends at its `LIST_END` marker `end`, with `status`: `ran`,
	/// its last pipeline was reached (a `&&` did not skip to the end);
	/// `negated`, that pipeline was a `!` one.
	End { status: i32, ran: bool, negated: bool, end: u32 },
	/// A pipeline stage's own code ends first: a forked stage runs only its
	/// command.
	Stage,
}

/// zsh `execlist` with `retflag` set, from `p` (past the pipeline that
/// returned, or at a connector after a pipeline that ran) to the list's
/// end: the connectors still decide. A pipeline they reach runs when zsh
/// parsed it simple ([`simple_pipeline`], run by `execsimple`); any other
/// does not run and leaves the status (`execpline2` returns at once), a
/// `!` one inverting it (`execpline`), a `coproc` one setting 0 (an
/// asynchronous `execpline` returns 0). A `&&` after a failure skips to
/// the list's end (`this_donetrap`).
pub fn chain(unit: &Unit, mut p: u32, mut status: i32) -> RetChain {
	let ops = &unit.ops;
	let (mut ran, mut negated) = (true, false);
	let mut steps = ops.len();
	while steps > 0 {
		steps -= 1;
		let Some(&op) = ops.get(p as usize) else {
			break;
		};
		match op.code {
			Opcode::Nop if op.b == Op::LIST_END => {
				return RetChain::End { status, ran, negated, end: p };
			},
			Opcode::SubExit | Opcode::End => break,
			Opcode::Not => {
				status = i32::from(status == 0);
				negated = true;
				p += 1;
			},
			Opcode::BrFail | Opcode::BrOk => {
				if (status != 0) == (op.code == Opcode::BrFail) {
					p = op.a;
					ran = false;
				} else {
					p += 1;
					(ran, negated) = (true, false);
					if simple_pipeline(unit, p) {
						return RetChain::Run { start: p, status };
					}
				}
			},
			// A substitution's block is skipped past.
			Opcode::Jmp if op.a > p => p = op.a,
			Opcode::Spawn => {
				if unit
					.spawns
					.get(op.a as usize)
					.is_some_and(|s| matches!(s.kind, SpawnKind::Coproc { .. }))
				{
					status = 0;
				}
				p = skip_command(unit, p);
			},
			Opcode::Enter => p = skip_command(unit, p),
			_ => p += 1,
		}
	}
	RetChain::Stage
}

/// Whether zsh parsed the pipeline that starts at `p` simple (`par_cmd`
/// left `cmplx` clear): one command, with no `!`, `time` or redirection,
/// that is scalar assignments only (not `typeset` or `nocorrect`), a
/// function definition, an anonymous function without arguments, `[[ ]]`,
/// `(( ))`, or a `{ }`, try-list, `if`, `case` or loop other than `select`
/// whose own code holds only such commands (no pipe, subshell or `&`).
fn simple_pipeline(unit: &Unit, p: u32) -> bool {
	let ops = &unit.ops;
	let mut q = p;
	// The substitution bodies of the command's words come first.
	while let Some(op) = ops
		.get(q as usize)
		.filter(|op| op.code == Opcode::Jmp && op.a > q)
	{
		q = op.a;
	}
	let Some(&op) = ops.get(q as usize) else {
		return false;
	};
	let end = match op.code {
		Opcode::Exec | Opcode::FuncDef | Opcode::CallAnon if simple_op(unit, op) => q + 1,
		Opcode::Enter
			if unit.nodes.get(op.node as usize).is_some_and(|n| {
				matches!(
					n.kind,
					NodeKind::Cond
						| NodeKind::Arith
						| NodeKind::Brace
						| NodeKind::If
						| NodeKind::While
						| NodeKind::Until
						| NodeKind::For
						| NodeKind::ArithFor
						| NodeKind::Case
				)
			}) =>
		{
			let end = after_leave(unit, q, op.node);
			if !simple_body(unit, q + 1, end.saturating_sub(1)) {
				return false;
			}
			end
		},
		_ => return false,
	};
	// A `!` pipeline's `Not` follows its command.
	ops.get(end as usize)
		.is_none_or(|op| op.code != Opcode::Not)
}

/// A simple command, function definition or anonymous function call that
/// leaves a pipeline simple: assignments only, with no redirection, no
/// `typeset` or `nocorrect` and no complex value ([`simple_assign`]); a
/// call without arguments; neither led by `nocorrect` nor a definition
/// with redirections around it ([`Op::COMPLEX`]).
fn simple_op(unit: &Unit, op: Op) -> bool {
	match op.code {
		Opcode::Exec => unit.cmds.get(op.a as usize).is_some_and(|c| {
			c.redirs.is_none()
				&& !c.typeset
				&& !c.nocorrect
				&& unit.lists.get(c.words as usize).is_none_or(Vec::is_empty)
				&& c.assigns.iter().all(|a| simple_assign(unit, a))
		}),
		Opcode::CallAnon => {
			op.flags & Op::COMPLEX == 0 && unit.lists.get(op.b as usize).is_none_or(Vec::is_empty)
		},
		Opcode::FuncDef => op.flags & Op::COMPLEX == 0,
		_ => true,
	}
}

/// zsh `par_simple`: an array assignment makes a command complex, and so
/// does a `<(`, `>(` or `=(` in a scalar value (those need a job).
fn simple_assign(unit: &Unit, a: &AssignOp) -> bool {
	match &a.value {
		AssignVal::Array(_) => false,
		AssignVal::Scalar(w) => unit.words.get(*w as usize).is_none_or(|w| {
			w.parts.iter().all(|part| match part {
				Part::Zsh(text) => !text
					.windows(2)
					.any(|p| p[1] == INPAR && matches!(p[0], EQUALS | INANG | OUTANGPROC)),
				Part::ProcSub { .. } => false,
				_ => true,
			})
		}),
	}
}

/// Whether the own code of a compound command, from `lo` to its `Leave` at
/// `hi`, leaves it simple ([`simple_pipeline`]); the bodies of its words'
/// substitutions do not count.
fn simple_body(unit: &Unit, lo: u32, hi: u32) -> bool {
	let ops = &unit.ops;
	let mut q = lo;
	while q < hi {
		let op = ops[q as usize];
		let simple = match op.code {
			Opcode::Jmp
				if op.node == 0
					&& op.a > q
					&& ops
						.get(op.a as usize - 1)
						.is_some_and(|o| o.code == Opcode::SubExit) =>
			{
				q = op.a;
				continue;
			},
			Opcode::Exec | Opcode::CallAnon | Opcode::FuncDef => simple_op(unit, op),
			Opcode::Redir | Opcode::Spawn | Opcode::TimeStart => false,
			Opcode::Not => unit
				.nodes
				.get(op.node as usize)
				.is_some_and(|n| n.kind == NodeKind::Cond),
			Opcode::ForIn => op.flags & Op::SELECT == 0,
			_ => true,
		};
		if !simple {
			return false;
		}
		q += 1;
	}
	true
}

/// The connector after the pipeline that held a `return`, in the list
/// that ends at `end`, once the return left the command that held it
/// (`from`: the end marker of the list inside it, a loop's `LoopExit`, a
/// try-list's `AlwaysEnd`): its pc (`None` when the list ends first), and
/// whether the pipeline is a `!` one, which inverts the status either way
/// (`execpline`). zsh `execlist` goes on with that list's chain. Cheap
/// when no condition holds `from` ([`Op::COND`] clear: no connector or
/// `!` around it).
pub fn level_connector(unit: &Unit, from: u32, end: u32) -> (Option<u32>, bool) {
	let ops = &unit.ops;
	if ops
		.get(from as usize)
		.is_none_or(|op| op.flags & Op::COND == 0)
	{
		return (None, false);
	}
	let mut q = if ops[from as usize].code == Opcode::Nop && ops[from as usize].b == Op::LIST_END {
		from + 1
	} else {
		from
	};
	let mut negated = false;
	while q < end {
		let op = ops[q as usize];
		let kind = unit.nodes.get(op.node as usize).map(|n| n.kind);
		match op.code {
			// A whole list of the compound (an `else`, a loop's body).
			Opcode::Nop if op.b == Op::LIST_START && op.a > q => q = op.a + 1,
			Opcode::Nop if op.b == Op::LIST_END => break,
			Opcode::SubExit | Opcode::End => break,
			Opcode::BrOk | Opcode::BrFail if kind == Some(NodeKind::Pipeline) => {
				return (Some(q), negated);
			},
			Opcode::Not if kind == Some(NodeKind::Pipeline) => {
				negated = !negated;
				q += 1;
			},
			Opcode::Jmp if op.a > q => q = op.a,
			_ => q += 1,
		}
	}
	(None, negated)
}

/// zsh `execlist`'s checks after a list whose chain a `return` left going
/// ended at its `LIST_END` marker `end` in frame `fi` with `status`
/// ([`RetChain::End`]): as [`return_end`] decides them for the list.
pub fn chain_checks(
	vp: &Vproc,
	fi: usize,
	end: u32,
	status: i32,
	ran: bool,
	negated: bool,
) -> bool {
	let Some(f) = vp.frames.get(fi) else {
		return false;
	};
	let Some(unit) = f.unit.as_deref() else {
		return false;
	};
	let cond = (0..end.min(unit.ops.len() as u32)).rev().any(|p| {
		let op = unit.ops[p as usize];
		op.code == Opcode::Nop && op.b == Op::LIST_START && op.a == end && op.flags & Op::COND != 0
	});
	ran && !negated
		&& status != 0
		&& !cond
		&& !f.ignore_errexit
		&& !f.err.skips()
		&& !debug_noerrexit(vp, fi).0
}

/// Whether a list around the one that ends at `end` runs in a condition:
/// a `return` that left that list may meet a connector further out
/// ([`level_connector`]).
pub fn outer_chains(unit: &Unit, end: u32) -> bool {
	unit
		.ops
		.get(end as usize)
		.is_some_and(|op| op.code == Opcode::Nop && op.b == Op::LIST_END && op.flags & Op::COND != 0)
}

/// Whether the command whose own ops end before `next` is a `!` pipeline
/// or a pipeline left of `&&`/`||` in its list: zsh
/// `execlist` checks such a list once, after its last pipeline, not after
/// this command. `(negated, not_last)`. The ops of a `[[ … ]]` after its
/// `Enter` (its own `!`, `&&`, `||`, tests and `Leave`) are the
/// condition's: a signal trap that starts at one interrupted the `[[ … ]]`,
/// whose place comes after its `Leave`.
pub fn own_position(unit: &Unit, next: u32) -> (bool, bool) {
	let mut p = next;
	loop {
		let Some(op) = unit.ops.get(p as usize) else {
			return (false, false);
		};
		let in_cond = op.code != Opcode::Enter
			&& unit
				.nodes
				.get(op.node as usize)
				.is_some_and(|n| n.kind == NodeKind::Cond);
		match op.code {
			_ if in_cond => p += 1,
			Opcode::PopRedir | Opcode::TimeEnd => p += 1,
			Opcode::Not => return (true, false),
			Opcode::BrOk | Opcode::BrFail => return (false, true),
			_ => return (false, false),
		}
	}
}

/// Whether a signal trap that starts at frame `f`'s pc interrupted the last
/// command of a `!` pipeline or a pipeline left of `&&`/`||`: zsh runs the
/// trap inside that command, in the `noerrexit` of its list, and here the
/// pc is already past the command, at the `!` or the connector.
pub fn interrupted_in_condition(f: &Frame) -> bool {
	f.unit
		.as_deref()
		.filter(|u| u.mode.dialect() == Dialect::Zsh)
		.is_some_and(|unit| {
			let (negated, not_last) = own_position(unit, f.pc);
			negated || not_last
		})
}

/// zsh's `locallevel || sourcelevel` at frame `fi` of `vp` (with
/// `usize::MAX`, at its top): a function or `.` file runs there, or `vp` is
/// a fork that keeps `ERR_RETURN` from one (zsh's fork keeps `locallevel`;
/// [`VprocZsh::base_errreturn`]).
///
/// [`VprocZsh::base_errreturn`]: crate::bash::vm::proc::VprocZsh::base_errreturn
pub fn nested(vp: &Vproc, fi: usize) -> bool {
	vp.zsh.as_deref().is_some_and(|z| z.base_errreturn)
		|| vp.frames.iter().take(fi.saturating_add(1)).any(|g| {
			matches!(
				g.kind,
				FrameKind::Function { .. } | FrameKind::Script { what: ScriptKind::Source, .. }
			)
		})
}

/// The command of a frame whose place in its list [`return_off`] reads as
/// well as the list around the pc.
#[derive(Clone, Copy)]
enum Own {
	/// None.
	No,
	/// The command at the pc, which called the frame above (an `eval`, a
	/// `.` file).
	Call,
	/// The command that ended at the pc, which a signal trap interrupted.
	Ended,
}

/// zsh's `noerrexit & NOERREXIT_RETURN` (no `ERR_RETURN`) in frame `fi`:
/// for the list around its pc, and with `own` for the command at the pc
/// as well (the command that called frame `fi + 1`). An `if`/`while`/
/// `until` test and a `!` pipeline set it ([`Op::TEST`]); left of `&&`/
/// `||` sets it only where `noerrexit` was 0 (`execlist`'s `if
/// (!oldnoerrexit)`), so not in a function called from a condition, whose
/// `doshfunc` cleared only `NOERREXIT_RETURN`. An `eval` or `.` file
/// starts with its command's, and a trap's action (not ZERR's or DEBUG's)
/// with the list it interrupted (`execsave` keeps no `noerrexit`), a
/// signal trap's with the place of the command it interrupted in that
/// list too; a function with it clear; another frame (a pipeline stage)
/// with it set when called from a condition. zsh's fork and EXIT trap
/// keep both bits: the base frame of a fork from a function called from a
/// condition, or of an EXIT trap action whose exit was there, has it
/// clear though `ERR_EXIT` is off ([`VprocZsh::base_errreturn`]).
///
/// [`VprocZsh::base_errreturn`]: crate::bash::vm::proc::VprocZsh::base_errreturn
pub fn return_off(vp: &Vproc, fi: usize, own: bool) -> bool {
	return_off_in(vp, fi, if own { Own::Call } else { Own::No })
}

fn return_off_in(vp: &Vproc, fi: usize, own: Own) -> bool {
	let Some(f) = vp.frames.get(fi) else {
		return false;
	};
	let function = matches!(f.kind, FrameKind::Function { .. });
	let trap = match &f.kind {
		FrameKind::Script { what: ScriptKind::Trap { key, .. }, .. }
			if fi > 0 && !matches!(key, TrapKey::Err | TrapKey::Debug) =>
		{
			Some(if matches!(key, TrapKey::Signal(_)) {
				Own::Ended
			} else {
				Own::No
			})
		},
		_ => None,
	};
	// The base frame whose `noerrexit` lacks `NOERREXIT_RETURN`.
	let base_return = fi == 0 && vp.zsh.as_deref().is_some_and(|z| z.base_errreturn);
	let Some(unit) = f
		.unit
		.as_deref()
		.filter(|u| u.mode.dialect() == Dialect::Zsh)
	else {
		return match trap {
			Some(interrupted) => return_off_in(vp, fi - 1, interrupted),
			None => f.ignore_errexit && !function && !base_return,
		};
	};
	let site = Site::of(unit, f);
	let marker = site.marker.and_then(|m| unit.ops.get(m as usize));
	let mut test = marker.is_some_and(|op| op.flags & Op::TEST != 0);
	let mut cond = marker.is_some_and(|op| op.flags & Op::COND != 0);
	let (negated, not_last) = match own {
		Own::No => (false, false),
		Own::Call => own_position(unit, skip_command(unit, f.pc)),
		Own::Ended => own_position(unit, f.pc),
	};
	test |= negated;
	cond |= not_last;
	if test {
		return true;
	}
	let entry = match (&f.kind, trap) {
		(FrameKind::Function { .. }, _) => false,
		(FrameKind::Script { what: ScriptKind::Eval | ScriptKind::Source, .. }, _) if fi > 0 => {
			return_off_in(vp, fi - 1, Own::Call)
		},
		(_, Some(interrupted)) => return_off_in(vp, fi - 1, interrupted),
		_ => f.ignore_errexit && !base_return,
	};
	entry || (cond && !f.ignore_errexit)
}

/// The options and trap the checks read at a level.
struct Opts {
	errexit:      bool,
	errreturn:    bool,
	interactive:  bool,
	localoptions: bool,
	/// `ZERR` is trapped (or ignored).
	zerr:         bool,
}

impl Opts {
	/// As zsh `doshfunc` leaves them for the caller of a zsh function whose
	/// call saved `saved` ([`super::super::mode::leave_call`]): every
	/// option back after a sticky emulation switch or under the body's
	/// `LOCAL_OPTIONS`, else only `LOCAL_OPTIONS` itself; the `ZERR` trap
	/// the body replaced under `LOCAL_TRAPS`
	/// ([`super::super::builtins::trap::end_scope`]).
	fn leave(&mut self, saved: &ZshScope) {
		if saved.restore_sticky || self.localoptions {
			self.errexit = saved.opts.get(ZshOpt::Errexit);
			self.errreturn = saved.opts.get(ZshOpt::Errreturn);
			self.interactive = saved.opts.get(ZshOpt::Interactive);
		}
		self.localoptions = saved.opts.get(ZshOpt::Localoptions);
		if let Some((_, rec)) = saved.traps.iter().find(|(key, _)| *key == TrapKey::Err) {
			self.zerr = rec.is_some();
		}
	}
}

/// zsh's globals along the way out: `lastval`, `donetrap`,
/// `this_noerrexit` and `retflag`.
struct Chain {
	lastval:  i32,
	donetrap: bool,
	leak:     bool,
	ret:      bool,
}

impl Chain {
	const fn reached(&self) -> Checks {
		Checks::Reached { donetrap: self.donetrap, leak: self.leak, ret: self.ret }
	}

	/// The checks of the list of frame `fi` that ends as `end`; `cond`: it
	/// runs in a condition. `Some` status when `ERR_EXIT` applies.
	fn level(&mut self, opts: &Opts, vp: &Vproc, fi: usize, cond: bool, end: End) -> Option<i32> {
		let value = match end {
			End::Ran(value) => value,
			End::Skipped => return None,
			End::Negated(value) => {
				self.lastval = value;
				self.leak = true;
				return None;
			},
		};
		self.lastval = value;
		if self.leak || self.donetrap || value == 0 {
			return None;
		}
		// zsh `noerrexit`: off in a condition and in the frames a command
		// in one called, and in a DEBUG trap ([`debug_noerrexit`]);
		// `doshfunc` clears its `NOERREXIT_RETURN` part ([`return_off`]).
		let f = &vp.frames[fi];
		let (debug_exit, debug_return) = debug_noerrexit(vp, fi);
		let no_exit = cond || f.ignore_errexit || debug_exit;
		let no_return = return_off(vp, fi, false) || debug_return;
		if opts.zerr && !no_exit {
			self.donetrap = true;
		}
		let nested = nested(vp, fi);
		let returns = opts.errreturn && (opts.interactive || nested) && !no_return;
		if (opts.errexit || (opts.errreturn && !returns)) && !no_exit {
			return Some(value);
		}
		if returns {
			self.ret = true;
		}
		None
	}
}

/// How a list ends after an error in it.
enum End {
	/// Its last pipeline ran (after the failing one, a pipeline fails with
	/// status 1 at once while the error is set): the checks apply to this
	/// status.
	Ran(i32),
	/// A `&&` skipped the rest of it (`this_donetrap`): no checks here.
	Skipped,
	/// Its last pipeline was a `!` one (`this_noerrexit`; with the error
	/// set, `execpline` leaves the status as it is): no checks here and,
	/// the flag staying set, at no level further out.
	Negated(i32),
}

/// Where the command at a frame's pc sits.
struct Site {
	/// The pc of the `Nop` `LIST_START` marker of the innermost list around
	/// it: each list of a zsh unit runs from one to its `LIST_END` (`a`),
	/// also a function body that is one command, which zsh parses as a
	/// list. A unit without one (an empty function body) is one list.
	marker:    Option<u32>,
	/// The compound command whose own code, not one of its lists, holds the
	/// pc: that compound is the command that failed (a `[[ ]]`, a `for`'s
	/// words, a `case` word, the end of an always-list).
	own:       Option<u32>,
	/// The pc is that list's `LIST_START` or `LIST_END` marker: the error
	/// is a trap's there (a DEBUG trap's forced return, zsh's `lastval` the
	/// trap's value), and the list runs nothing more that changes the
	/// status.
	at_marker: bool,
}

impl Site {
	fn of(unit: &Unit, f: &Frame) -> Self {
		let ops = &unit.ops;
		let pc = f.pc;
		let here = ops
			.get(pc as usize)
			.filter(|op| op.code == Opcode::Nop && (op.b == Op::LIST_START || op.b == Op::LIST_END));
		let marker = if here.is_some_and(|op| op.b == Op::LIST_START) {
			Some(pc)
		} else {
			// `>=`: a `LIST_END` marker at the pc is its own list's.
			(0..pc).rev().find(|&p| {
				let op = ops[p as usize];
				op.code == Opcode::Nop && op.b == Op::LIST_START && op.a >= pc
			})
		};
		let own = f.enters.last().map(|e| e.node).filter(|&node| {
			(0..pc)
				.rev()
				.find(|&q| {
					let op = ops[q as usize];
					op.code == Opcode::Enter && op.node == node
				})
				.is_some_and(|enter| marker.is_none_or(|m| enter > m))
		});
		Self { marker, own, at_marker: here.is_some() }
	}

	/// The list runs in a condition: its marker was lowered inside one (an
	/// `if`/`while`/`until` test, a compound command left of `&&`/`||`, a
	/// `!` pipeline).
	fn cond(&self, unit: &Unit) -> bool {
		self
			.marker
			.and_then(|m| unit.ops.get(m as usize))
			.is_some_and(|op| op.flags & Op::COND != 0)
	}

	/// How the list ends after an error with status `status` in the
	/// command at `pc`.
	fn list_end(&self, unit: &Unit, pc: u32, status: i32) -> End {
		if self.at_marker {
			return End::Ran(status);
		}
		let ops = &unit.ops;
		let stop = self
			.marker
			.and_then(|m| ops.get(m as usize))
			.map_or(ops.len() as u32, |op| op.a);
		let mut p = self
			.own
			.map_or_else(|| skip_command(unit, pc), |node| after_leave(unit, pc, node));
		let (mut status, mut negated, mut ran) = (status, false, true);
		let mut steps = ops.len();
		while p < stop && steps > 0 {
			steps -= 1;
			let Some(&op) = ops.get(p as usize) else {
				break;
			};
			match op.code {
				Opcode::Not => {
					negated = true;
					p += 1;
				},
				Opcode::BrFail | Opcode::BrOk => {
					if (status != 0) == (op.code == Opcode::BrFail) {
						p = op.a;
						ran = false;
					} else {
						p += 1;
					}
				},
				// A substitution's block is skipped past.
				Opcode::Jmp if op.a > p => p = op.a,
				Opcode::Exec | Opcode::CallAnon | Opcode::Spawn | Opcode::Enter | Opcode::FuncDef => {
					// A later pipeline: `execsimple` and `execcmd` fail at once.
					status = 1;
					negated = false;
					ran = true;
					p = skip_command(unit, p);
				},
				Opcode::End => break,
				_ => p += 1,
			}
		}
		if !ran {
			End::Skipped
		} else if negated {
			End::Negated(status)
		} else {
			End::Ran(status)
		}
	}

	/// Whether one of the compound commands that set `this_noerrexit` when
	/// they end holds the list: not a try-list (`exectry` sets none), a
	/// function's body (its braces are part of the definition) nor the
	/// failing compound itself (`execfor` and `execrepeat` return before
	/// they set it; a `case` sets it before this list's checks, done in
	/// [`checks`]).
	fn in_compound(&self, unit: &Unit, f: &Frame) -> bool {
		let body = matches!(f.kind, FrameKind::Function { .. })
			.then(|| {
				unit
					.ops
					.iter()
					.take(2)
					.find(|op| op.code != Opcode::Redir)
					.filter(|op| op.code == Opcode::Enter)
					.map(|op| op.node)
			})
			.flatten();
		f.enters
			.iter()
			.any(|e| Some(e.node) != body && Some(e.node) != self.own && sets_noerrexit(unit, e.node))
	}
}

/// Whether compound `node` sets `this_noerrexit` when it ends: `if`,
/// `case`, the loops, `{ }` (not a try-list).
fn sets_noerrexit(unit: &Unit, node: u32) -> bool {
	unit.nodes.get(node as usize).is_some_and(|n| {
		matches!(
			n.kind,
			NodeKind::Brace
				| NodeKind::If
				| NodeKind::While
				| NodeKind::Until
				| NodeKind::For
				| NodeKind::Select
				| NodeKind::ArithFor
				| NodeKind::Case
		)
	}) && !unit
		.ops
		.windows(2)
		.any(|w| w[0].code == Opcode::Enter && w[0].node == node && w[1].code == Opcode::TryEnter)
}

/// Whether the op at `pc`, run, sets `this_noerrexit`: the `Leave` of a
/// compound command that sets it when it ends ([`sets_noerrexit`]; not a
/// try-list, whose `Leave` follows its `AlwaysEnd`, nor the braces of a
/// function's body, [`function_body_leave`]), or the `Not` of a `!`
/// pipeline that ends its list (`execlist`: "suppress errexit for `!
/// this_command`"). Cheap: run as each compound command or `!` pipeline
/// ends.
pub fn sets_this_noerrexit(unit: &Unit, pc: u32) -> bool {
	let Some(op) = unit.ops.get(pc as usize) else {
		return false;
	};
	let Some(kind) = unit.nodes.get(op.node as usize).map(|n| n.kind) else {
		return false;
	};
	let at = |p: u32| unit.ops.get(p as usize).copied();
	match op.code {
		Opcode::Leave => {
			matches!(
				kind,
				NodeKind::Brace
					| NodeKind::If
					| NodeKind::While
					| NodeKind::Until
					| NodeKind::For
					| NodeKind::Select
					| NodeKind::ArithFor
					| NodeKind::Case
			) && !pc
				.checked_sub(1)
				.and_then(at)
				.is_some_and(|prev| prev.code == Opcode::AlwaysEnd)
				&& !function_body_leave(unit, pc)
		},
		// A `[[ ! … ]]`'s `Not` is the condition's own.
		Opcode::Not if kind != NodeKind::Cond => {
			let next = at(pc + 1)
				.filter(|o| o.code != Opcode::TimeEnd)
				.or_else(|| at(pc + 2));
			next
				.is_none_or(|o| o.code == Opcode::End || (o.code == Opcode::Nop && o.b == Op::LIST_END))
		},
		_ => false,
	}
}

/// Whether the op at `pc` is the `Leave` of the braces of a function's
/// body (the body unit opens with their `Enter`, after the redirections
/// that follow the definition). zsh's `par_funcdef` parses `name() {
/// list }` as the list itself (no `WC_CURSH`): those braces are part of
/// the definition, no compound command, so their end sets no
/// `this_noerrexit` and is no failed command of its own. The body's last
/// list had its checks; the call has the caller's.
pub fn function_body_leave(unit: &Unit, pc: u32) -> bool {
	let Some(op) = unit
		.ops
		.get(pc as usize)
		.filter(|op| op.code == Opcode::Leave)
	else {
		return false;
	};
	unit
		.nodes
		.get(op.node as usize)
		.is_some_and(|n| n.kind == NodeKind::Brace)
		&& unit
			.ops
			.iter()
			.take(2)
			.find(|o| o.code != Opcode::Redir)
			.is_some_and(|o| o.code == Opcode::Enter && o.node == op.node)
}

/// The pc after the command that starts at `p`: the pipeline a `Spawn`
/// starts, the compound command an `Enter` opens.
pub fn skip_command(unit: &Unit, p: u32) -> u32 {
	let Some(op) = unit.ops.get(p as usize) else {
		return p + 1;
	};
	match op.code {
		Opcode::Spawn => unit
			.spawns
			.get(op.a as usize)
			.map_or(p + 1, |s| s.end.max(p + 1)),
		Opcode::Enter => after_leave(unit, p, op.node),
		_ => p + 1,
	}
}

/// The pc after the `Leave` of compound `node` that follows `from`.
fn after_leave(unit: &Unit, from: u32, node: u32) -> u32 {
	(from + 1..unit.ops.len() as u32)
		.find(|&q| {
			let op = unit.ops[q as usize];
			op.code == Opcode::Leave && op.node == node
		})
		.map_or(from + 1, |q| q + 1)
}
