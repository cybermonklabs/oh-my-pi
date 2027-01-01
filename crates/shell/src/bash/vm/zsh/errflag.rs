//! zsh `errflag`: the status an error leaves once each command around it
//! has seen it (zsh 5.9 `Src/exec.c` `execlist`, `execsimple`,
//! `execcmd_exec`; `Src/loop.c` `execwhile`, `execfor`, `execrepeat`,
//! `execif`, `execcase`, `exectry`).
//!
//! An error sets `errflag`, and `execlist` runs no further list. The and-or
//! list (sublist) that holds the error goes on: each later pipeline its
//! `&&`/`||` logic reaches runs with `errflag` set, which runs nothing and
//! sets the status (`execsimple`: 1; `execpline` to `execcmd_exec`: the
//! status, or 1 when it is 0; a background job: 0). Each compound command
//! around it then takes the status: a loop body gives 1 (`if (errflag)
//! lastval = 1`), a `while`/`until` condition gives the status of the last
//! body (`oldval`) when it would end the loop and 1 when it would not; an
//! `if`, a `case` body and `{ }` pass it on, and so does a function to its
//! call, a command of the caller's list.
//!
//! Ported from zsh 5.9 (MIT-style licence, Copyright (c) 1992-1997 Paul
//! Falstad and the zsh development group).

use crate::bash::{
	event::{Construct, NodeKind},
	ir::{Op, Opcode, SpawnKind, Unit},
	vm::proc::{Frame, FrameKind, LoopKind, Vproc},
};

/// What walking one frame gave.
enum Walk {
	/// The status, to pass on to the frame below.
	On(i32),
	/// The status at a try-list whose always-list runs next (it takes the
	/// error from there).
	Always(i32),
}

/// The status an error leaves when `status` is the status of the command
/// it stopped (zsh's `lastval` as `errflag` was set): the and-or lists and
/// compound commands of the frames from the top one down to `floor` (the
/// frame that catches the error, or 0) each take it in turn. The walk stops
/// at the first frame that is not a function's or a `lastpipe` stage's (a
/// script frame, the base frame of the vproc), and at a try-list.
pub fn settle(vp: &Vproc, floor: usize, status: i32) -> i32 {
	let mut l = status;
	let Some(top) = vp.frames.len().checked_sub(1) else {
		return l;
	};
	for i in (floor.min(top)..=top).rev() {
		let f = &vp.frames[i];
		if let Some(unit) = f.unit.as_deref() {
			match frame(unit, f, i == top, l) {
				Walk::On(s) => l = s,
				Walk::Always(s) => return s,
			}
		}
		if !matches!(f.kind, FrameKind::Function { .. } | FrameKind::Stage) {
			break;
		}
	}
	l
}

/// The ops of a compound command's own header: when one of them fails,
/// the compound itself is the failing command.
const fn header(code: Opcode) -> bool {
	matches!(
		code,
		Opcode::CondTest | Opcode::CaseWord | Opcode::CaseArm | Opcode::ForIn | Opcode::Repeat
	)
}

/// One frame: the failing command at its pc (the op that failed in the top
/// frame, the call in a frame below), then each compound around it,
/// innermost first, each with the rest of the and-or list it ends.
fn frame(unit: &Unit, f: &Frame, top: bool, mut l: i32) -> Walk {
	let pc = f.pc as usize;
	let mut enters = f.enters.as_slice();
	let mut end = pc;
	if top
		&& let Some(&(n, _)) = enters.last()
		&& unit
			.ops
			.get(pc)
			.is_some_and(|op| op.node == n && header(op.code))
	{
		end = leave(unit, n, pc);
		enters = &enters[..enters.len() - 1];
	} else if !top
		&& let Some(op) = unit.ops.get(pc)
		&& op.code == Opcode::Spawn
		&& let Some(s) = unit.spawns.get(op.a as usize)
		&& s.kind == SpawnKind::Pipeline
	{
		// The caller of an inline last stage sits on the pipeline's spawn:
		// the rest of its and-or list starts after the stage code.
		end = (s.end as usize).saturating_sub(1).max(pc);
	}
	l = chain(unit, end + 1, l);
	for &(n, _) in enters.iter().rev() {
		match construct(unit, f, n, pc, l) {
			Some(s) => l = s,
			None => return Walk::Always(l),
		}
		l = chain(unit, leave(unit, n, pc) + 1, l);
	}
	Walk::On(l)
}

/// The `Leave` of compound `n` after `from`, or `from` when there is none.
fn leave(unit: &Unit, n: u32, from: usize) -> usize {
	(from..unit.ops.len())
		.find(|&i| unit.ops[i].code == Opcode::Leave && unit.ops[i].node == n)
		.unwrap_or(from)
}

/// The first op of `unit` that `pred` accepts.
fn find(unit: &Unit, pred: impl Fn(&Op) -> bool) -> Option<usize> {
	unit.ops.iter().position(pred)
}

/// The rest of the and-or list after the failing pipeline, from `at`: each
/// pipeline that the `&&`/`||` logic reaches runs with `errflag` set.
fn chain(unit: &Unit, mut at: usize, mut l: i32) -> i32 {
	while let Some(&op) = unit.ops.get(at) {
		match op.code {
			// `errflag` keeps a `!` from inverting (`execpline`); a `time`
			// report and the end of a compound's redirections change no
			// status.
			Opcode::Not | Opcode::TimeEnd | Opcode::PopRedir => at += 1,
			Opcode::BrFail | Opcode::BrOk
				if matches!(Construct::from_u32(op.b), Construct::And | Construct::Or)
					&& unit
						.nodes
						.get(op.node as usize)
						.is_some_and(|n| n.kind == NodeKind::Pipeline) =>
			{
				if (op.code == Opcode::BrFail) == (l == 0) {
					l = if unit.ops.get(at + 1).is_some_and(|o| {
						o.code == Opcode::Spawn
							&& unit.spawns.get(o.a as usize).is_some_and(|s| {
								matches!(s.kind, SpawnKind::Background | SpawnKind::Coproc { .. })
							})
					}) {
						// `execpline` with `Z_ASYNC` returns 0 for the job; a
						// pipeline or subshell runs with `Z_SYNC`.
						0
					} else if op.guards_no_job() || l == 0 {
						// `execsimple`: `if (errflag) return (lastval = 1)`;
						// `execcmd_exec`: `if (!lastval) lastval = 1`.
						1
					} else {
						l
					};
				}
				at = op.a as usize;
			},
			_ => break,
		}
	}
	l
}

/// How compound `n`, which holds the failing command at `pc` of frame `f`,
/// passes the status `l` on; `None` at a try-list, whose always-list runs
/// next.
fn construct(unit: &Unit, f: &Frame, n: u32, pc: usize, l: i32) -> Option<i32> {
	let Some(kind) = unit.nodes.get(n as usize).map(|i| i.kind) else {
		return Some(l);
	};
	match kind {
		NodeKind::While | NodeKind::Until => {
			// `repeat` shares the kind; it has no `LoopEnter` (`execrepeat`:
			// the body gives 1).
			let Some(enter) = find(unit, |op| op.code == Opcode::LoopEnter && op.node == n) else {
				return Some(1);
			};
			let test_end = (enter + 1..unit.ops.len()).find(|&i| {
				let op = unit.ops[i];
				op.node == n
					&& matches!(op.code, Opcode::BrFail | Opcode::BrOk)
					&& matches!(Construct::from_u32(op.b), Construct::While | Construct::Until)
			});
			if test_end.is_none_or(|t| pc >= t) {
				return Some(1);
			}
			// `execwhile`: a condition status that would end the loop
			// gives the last body's status (`lastval = oldval`); any other
			// runs the body, which does nothing and gives 1.
			let until = kind == NodeKind::Until;
			if (l == 0) != until {
				return Some(1);
			}
			let exit = unit.ops[enter].a;
			let oldval = f
				.loops
				.iter()
				.rev()
				.find(|r| matches!(r.kind, LoopKind::While) && r.exit == exit)
				.map_or(0, |r| r.status);
			Some(oldval)
		},
		// `execfor` (the arithmetic form too): a body error gives 1.
		NodeKind::For | NodeKind::ArithFor => Some(1),
		NodeKind::Brace => {
			let Some(t) = find(unit, |op| op.code == Opcode::TryEnter && op.node == n) else {
				return Some(l);
			};
			// In the try-list the always-list runs next; in the always-list
			// the error goes on out.
			if pc < unit.ops[t].a as usize {
				None
			} else {
				Some(l)
			}
		},
		NodeKind::If => Some(if_status(unit, n, pc, l)),
		_ => Some(l),
	}
}

/// `execif` when the failing command is in a condition: a status of 0 runs
/// that arm's list and any other tries the next `elif` test, then the
/// `else` list. Each of those runs with `errflag` set: it runs nothing and
/// sets status 0 only when it is empty (`execlist`), and an empty test
/// runs its arm. With no `else` the status stays.
fn if_status(unit: &Unit, n: u32, pc: usize, l: i32) -> i32 {
	let Some(enter) = find(unit, |op| op.code == Opcode::Enter && op.node == n) else {
		return l;
	};
	let end = leave(unit, n, enter);
	let arms: Vec<usize> = (enter..end)
		.filter(|&i| {
			let op = unit.ops[i];
			op.node == n
				&& op.code == Opcode::BrFail
				&& matches!(Construct::from_u32(op.b), Construct::If | Construct::Elif)
		})
		.collect();
	// An empty list lowers to one `SetStatus` of no node; a missing `else`
	// to one of the `if` itself.
	let empty = |from: usize, to: usize| {
		to == from + 1 && unit.ops[from].code == Opcode::SetStatus && unit.ops[from].node != n
	};
	let mut start = enter + 1;
	let Some(i) = arms.iter().position(|&br| {
		let here = (start..br).contains(&pc);
		start = unit.ops[br].a as usize;
		here
	}) else {
		return l;
	};
	if l == 0 {
		return l;
	}
	for j in i + 1..arms.len() {
		if empty(unit.ops[arms[j - 1]].a as usize, arms[j]) {
			return 0;
		}
	}
	match arms.last() {
		Some(&br) if empty(unit.ops[br].a as usize, end) => 0,
		_ => l,
	}
}
