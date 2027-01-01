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
	ir::{Op, Opcode, Unit},
	store::{TrapKey, ZshScope},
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
/// (a `Stage` frame) is that stage's end, past only a command's own ending
/// ops: zsh runs the stage with `execcmd` inside `execpline`, no list of
/// its own, so the stage's checks are the pipeline's, at its list.
pub fn stage_end_at(unit: &Unit, pc: u32) -> bool {
	let mut p = pc;
	loop {
		let Some(op) = unit.ops.get(p as usize) else {
			return false;
		};
		match op.code {
			Opcode::PopRedir | Opcode::TimeEnd => p += 1,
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
		// `doshfunc` clears its `NOERREXIT_RETURN` part.
		let f = &vp.frames[fi];
		let (debug_exit, debug_return) = debug_noerrexit(vp, fi);
		let no_exit = cond || f.ignore_errexit || debug_exit;
		let no_return = cond
			|| (f.ignore_errexit && !matches!(f.kind, FrameKind::Function { .. }))
			|| debug_return;
		if opts.zerr && !no_exit {
			self.donetrap = true;
		}
		let nested = vp.frames[..=fi].iter().any(|g| {
			matches!(
				g.kind,
				FrameKind::Function { .. } | FrameKind::Script { what: ScriptKind::Source, .. }
			)
		});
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
	marker: Option<u32>,
	/// The compound command whose own code, not one of its lists, holds the
	/// pc: that compound is the command that failed (a `[[ ]]`, a `for`'s
	/// words, a `case` word, the end of an always-list).
	own:    Option<u32>,
}

impl Site {
	fn of(unit: &Unit, f: &Frame) -> Self {
		let ops = &unit.ops;
		let pc = f.pc;
		let marker = (0..pc).rev().find(|&p| {
			let op = ops[p as usize];
			op.code == Opcode::Nop && op.b == Op::LIST_START && op.a > pc
		});
		let own = f.enters.last().map(|&(node, _)| node).filter(|&node| {
			(0..pc)
				.rev()
				.find(|&q| {
					let op = ops[q as usize];
					op.code == Opcode::Enter && op.node == node
				})
				.is_some_and(|enter| marker.is_none_or(|m| enter > m))
		});
		Self { marker, own }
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
		f.enters.iter().any(|&(node, _)| {
			Some(node) != body && Some(node) != self.own && sets_noerrexit(unit, node)
		})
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
/// function's body, which are part of the definition: the body unit opens
/// with their `Enter`), or the `Not` of a `!` pipeline that ends its list
/// (`execlist`: "suppress errexit for `! this_command`"). Cheap: run as
/// each compound command or `!` pipeline ends.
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
			let body = || {
				kind == NodeKind::Brace
					&& unit
						.ops
						.iter()
						.take(2)
						.find(|o| o.code != Opcode::Redir)
						.is_some_and(|o| o.code == Opcode::Enter && o.node == op.node)
			};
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
				&& !body()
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

/// The pc after the command that starts at `p`: the pipeline a `Spawn`
/// starts, the compound command an `Enter` opens.
fn skip_command(unit: &Unit, p: u32) -> u32 {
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
