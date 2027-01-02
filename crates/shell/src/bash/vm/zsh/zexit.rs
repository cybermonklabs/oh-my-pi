//! zsh `zexit`'s hooks (`builtin.c`): after the `EXIT` trap, the `zshexit`
//! hook functions (`callhookfunc("zshexit")`), then the modules' exit hooks
//! (`runhookdef(EXITHOOK)`: zsh/zftp closes its sessions, sending `QUIT`;
//! zsh/zpty ends its commands). zsh runs them when the shell ends through
//! `zexit`: at the end of its script, `-c` string or input, and on `exit`,
//! in a subshell too; not when a subshell just runs out of commands.
//!
//! The hooks run on the vproc's own stack, above a base frame (an empty
//! [`ScriptKind::Hook`] script that also holds the module hooks' probe
//! scratch). Whenever the base frame is on top ([`at_base`]), [`advance`]
//! takes the next step: a hook function call (each starts with `$?` the
//! leaving status, as zsh's `doshfunc` with `noreturnval` puts `lastval`
//! back after each), then the module hooks, re-run after each probe like a
//! builtin; the shell then ends with the status it leaves with (zsh
//! `exit_val`, which an `exit` in a hook changes).
//!
//! Ported from zsh 5.9 (MIT-style licence, Copyright (c) 1992-1997 Paul
//! Falstad and the zsh development group).

use bstr::BString;
use serde::{Deserialize, Serialize};

use crate::bash::{
	diag::Diag,
	event::WaitKey,
	vm::{
		Cx, Kernel,
		builtins::{Chunk, Ctx, Need, zsh_module},
		exec::{pop_frame, push_script},
		expand::Expander,
		probe,
		proc::{FrameKind, PendingWrite, ScriptKind, Slot, Vproc, VprocZsh},
		state,
		zsh::params,
	},
};

/// A zsh `zexit` under way or done
/// ([`crate::bash::vm::proc::VprocZsh::zexit`]).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ZExit {
	/// `$?` at the start of each hook function (zsh `lastval` when the
	/// hooks start).
	pub status:  i32,
	/// The status the shell leaves with (zsh `exit_val`).
	pub exit:    i32,
	/// The frame count below the hooks' base frame.
	pub depth:   u32,
	/// What runs next.
	pub step:    Step,
	/// An `exit` inside a function started it (zsh `exit_pending`): the
	/// first hook function's return sets `retflag` again, so the bodies of
	/// the later ones do not run.
	pub once:    bool,
	/// Times the module hooks ran a shell function and were run again
	/// after it (a builtin's `ctx.resumed`).
	pub resumed: u32,
}

/// The steps of [`ZExit`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Step {
	/// The `zshexit` function.
	Zshexit,
	/// The `zshexit_functions` list, read after `zshexit` ran.
	List,
	/// The listed functions still to call.
	Calls(Vec<BString>),
	/// The modules' exit hooks.
	Modules,
	/// All ran: the shell ends without running them again.
	Done,
}

/// The modules with an exit hook (zsh `addhookfunc("exit", …)`).
const EXIT_HOOK_MODULES: [&[u8]; 2] = [b"zsh/zftp", b"zsh/zpty"];

/// Start zsh `zexit`'s hooks for `vp`, which leaves with `vp.status` (or
/// the status an `exit` set while the `EXIT` trap ran,
/// [`crate::bash::vm::proc::VprocZsh::exit_val`]; the hooks start with
/// `vp.status` either way): `true` when the base frame was pushed (the
/// shell ends once the hooks are done), `false` when there is nothing to
/// run or they already ran.
pub fn start(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) -> bool {
	if vp.zsh.as_deref().is_some_and(|z| z.zexit.is_some()) {
		return false;
	}
	let any = function_exists(cx, vp, b"zshexit")
		|| !hook_list(k, cx, vp).is_empty()
		|| EXIT_HOOK_MODULES
			.iter()
			.any(|m| zsh_module::loaded(cx.store, vp, m).unwrap_or(false));
	if !any {
		return false;
	}
	let depth = u32::try_from(vp.frames.len()).unwrap_or(u32::MAX);
	let status = vp.status;
	let z = vp.zsh.get_or_insert_with(Box::default);
	let once = z.exit_pending.is_some() || z.exit_from_function;
	let exit = z.exit_val.take().unwrap_or(status);
	z.zexit = Some(ZExit { status, exit, depth, step: Step::Zshexit, once, resumed: 0 });
	push_script(vp, b"", 1, ScriptKind::Hook);
	true
}

/// Whether the shell is exiting (zsh `shell_exiting == -1`): its `EXIT`
/// trap or its hooks run ([`mark`]).
pub fn exiting(vp: &Vproc) -> bool {
	vp.zsh.as_deref().is_some_and(|z| {
		z.exit_val.is_some() || z.zexit.as_ref().is_some_and(|x| x.step != Step::Done)
	})
}

/// zsh `zexit` is committed to leaving, with `vp.status` (or, while an
/// `exit` is pending, with its status: `realexit` uses `exit_val` then)
/// unless an `exit` changes that: [`exiting`] holds from now. The hooks
/// keep their own status once under way.
pub fn mark(vp: &mut Vproc) {
	if hooks_running(vp) {
		return;
	}
	let status = vp.status;
	let z = vp.zsh.get_or_insert_with(Box::default);
	let status = z.exit_pending.map_or(status, |(exit, _)| exit);
	z.exit_val.get_or_insert(status);
}

/// `exit N` while the shell exits (zsh `zexit`'s `exit_val = val`): the
/// shell leaves with N.
pub fn set_exit(vp: &mut Vproc, status: i32) {
	let z = vp.zsh.get_or_insert_with(Box::default);
	match z.zexit.as_mut().filter(|x| x.step != Step::Done) {
		Some(x) => x.exit = status,
		None => z.exit_val = Some(status),
	}
}

/// zsh `realexit` with an `exit` pending: the shell leaves with its N
/// unless it is exiting already, with its own `exit_val`.
pub fn keep_exit(vp: &mut Vproc, status: i32) {
	if !hooks_running(vp) {
		vp.zsh
			.get_or_insert_with(Box::default)
			.exit_val
			.get_or_insert(status);
	}
}

/// The shell ends: the status it leaves with is `exit_val` when set.
pub fn take_exit(vp: &mut Vproc) {
	if let Some(status) = vp.zsh.as_deref_mut().and_then(|z| z.exit_val.take()) {
		vp.status = status;
	}
}

/// A subshell or nested shell runs out of commands (zsh `_realexit`): it
/// leaves with `exit_val` while it exits or an `exit` is pending, else
/// with `$?`. A fork's pending one has status 0 ([`fork`]).
pub fn take_realexit(vp: &mut Vproc) {
	if let Some(z) = vp.zsh.as_deref_mut()
		&& z.exit_val.is_none()
		&& let Some((status, _)) = z.exit_pending.take()
	{
		vp.status = status;
	}
	take_exit(vp);
}

/// A fork's process becomes the external or runs the `( … )` it ends with
/// (zsh's `last1`, [`crate::bash::vm::killed::zsh_fork_exec`]): it leaves
/// with that one's status, not `exit_val` nor a pending `exit`'s
/// ([`take_realexit`]).
pub fn exec_ends_fork(vp: &mut Vproc) {
	if let Some(z) = vp.zsh.as_deref_mut() {
		z.exit_val = None;
		z.exit_pending = None;
	}
}

/// zsh `entersubsh` for `child`, a fork of `parent`: the child keeps
/// `exit_pending` and `exit_level` (counted here from the fork, as the
/// parent's function frames are not the child's) and `shell_exiting`, and
/// its `exit_val` is 0 ("parent exit status is irrelevant"). So a fork
/// made while an `exit` is pending, or while the shell exits, leaves with
/// 0 unless it runs `exit` itself, and a call it makes that returns as
/// deep as the pending `exit` ran makes it leave at once. One made while
/// the shell exits runs no hooks: its `zexit` returns at once
/// (`shell_exiting` is -1), so its hooks count as done.
pub fn fork(parent: &Vproc, child: &mut VprocZsh) {
	let Some(z) = parent.zsh.as_deref() else {
		return;
	};
	if let Some((_, level)) = z.exit_pending {
		let depth = parent
			.frames
			.iter()
			.filter(|f| matches!(f.kind, FrameKind::Function { .. }))
			.count();
		let depth = u32::try_from(depth).unwrap_or(u32::MAX);
		child.exit_pending = Some((0, level.saturating_sub(depth)));
	}
	if exiting(parent) {
		child.exit_val = Some(0);
		child.zexit = Some(ZExit {
			status:  0,
			exit:    0,
			depth:   0,
			step:    Step::Done,
			once:    false,
			resumed: 0,
		});
	}
}

/// The hooks are under way (not yet done).
fn hooks_running(vp: &Vproc) -> bool {
	vp.zsh
		.as_deref()
		.and_then(|z| z.zexit.as_ref())
		.is_some_and(|x| x.step != Step::Done)
}

/// zsh `realexit` (`errexit`) while the hooks are under way: the shell
/// leaves at once with the status they leave with (`exit_val`), and no
/// more hooks run, nor the modules' exit hooks. `None` when no hooks are
/// under way.
pub fn end_hooks(vp: &mut Vproc) -> Option<i32> {
	let x = vp
		.zsh
		.as_deref_mut()?
		.zexit
		.as_mut()
		.filter(|x| x.step != Step::Done)?;
	x.step = Step::Done;
	Some(x.exit)
}

/// `exit` while a hook runs (zsh's `shell_exiting == -1`): the status is
/// the one the shell leaves with, and the hook call ends (the others and
/// the module hooks still run). The frame count to unwind to, `None` when
/// no hooks run.
pub fn exit_in_hooks(vp: &mut Vproc, status: i32) -> Option<usize> {
	let z = vp
		.zsh
		.as_deref_mut()?
		.zexit
		.as_mut()
		.filter(|z| z.step != Step::Done)?;
	z.exit = status;
	Some(z.depth as usize + 1)
}

/// zsh `realexit` (`errexit`): the shell ends without `zexit`, so its hooks
/// do not run, then or later ([`start`] finds them done). Hooks already
/// under way: [`end_hooks`].
pub fn spend(vp: &mut Vproc) {
	let status = vp.status;
	let z = vp.zsh.get_or_insert_with(Box::default);
	if z.zexit.is_none() {
		z.zexit =
			Some(ZExit { status, exit: status, depth: 0, step: Step::Done, once: false, resumed: 0 });
	}
}

/// [`start`] with the interrupt set (zsh `errflag` after the `EXIT` trap
/// `zexit` ran): the hook functions it calls run no command, so only the
/// modules' exit hooks run.
pub fn skip_functions(vp: &mut Vproc) {
	if let Some(z) = vp.zsh.as_deref_mut().and_then(|z| z.zexit.as_mut())
		&& z.step == Step::Zshexit
	{
		z.step = Step::Modules;
	}
}

/// The base frame is on top: the next step runs.
#[inline]
pub fn at_base(vp: &Vproc) -> bool {
	vp.zsh
		.as_deref()
		.and_then(|z| z.zexit.as_ref())
		.is_some_and(|z| z.step != Step::Done && vp.frames.len() == z.depth as usize + 1)
}

/// A new run of the root starts afresh (its end runs the hooks again, and
/// its list starts with `execlist`'s `exiting` set).
pub fn reset(vp: &mut Vproc) {
	if let Some(z) = vp.zsh.as_deref_mut() {
		z.zexit = None;
		z.exit_from_function = false;
		z.exit_val = None;
		z.not_exiting = false;
		z.list_not_exiting = None;
		z.exiting_items.clear();
		z.break_after = None;
	}
}

/// The next step: push the next hook call, or run the module hooks and
/// end (the base frame popped, the leaving status set). `Some(key)` parks
/// the vproc on a probe in flight.
pub fn advance(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) -> Option<WaitKey> {
	loop {
		let z = vp
			.zsh
			.as_deref_mut()
			.and_then(|z| z.zexit.as_mut())
			.expect("zexit under way");
		let status = z.status;
		let call = match &mut z.step {
			Step::Zshexit => {
				z.step = Step::List;
				Some(BString::from("zshexit"))
			},
			Step::List => {
				let list = hook_list(k, cx, vp);
				let z = vp
					.zsh
					.as_deref_mut()
					.and_then(|z| z.zexit.as_mut())
					.expect("zexit under way");
				z.step = Step::Calls(list);
				continue;
			},
			Step::Calls(list) if !list.is_empty() => Some(list.remove(0)),
			Step::Calls(_) => {
				z.step = Step::Modules;
				continue;
			},
			Step::Modules | Step::Done => None,
		};
		match call {
			Some(name) => {
				if function_exists(cx, vp, &name) {
					if z_once(vp) {
						let z = vp
							.zsh
							.as_deref_mut()
							.and_then(|z| z.zexit.as_mut())
							.expect("zexit under way");
						z.step = Step::Modules;
					}
					vp.status = status;
					let mut src = Vec::with_capacity(name.len() + 3);
					quote(&name, &mut src);
					src.push(b'\n');
					push_script(vp, &src, 1, ScriptKind::Hook);
					return None;
				}
			},
			None => return modules(k, cx, vp),
		}
	}
}

/// Whether only the first hook function runs ([`ZExit::once`]).
fn z_once(vp: &Vproc) -> bool {
	vp.zsh
		.as_deref()
		.and_then(|z| z.zexit.as_ref())
		.is_some_and(|z| z.once)
}

/// Run the module exit hooks, then pop the base frame and set the leaving
/// status. `Some(key)` parks the vproc on a probe in flight. A hook that
/// calls a shell function pushes its frame and runs again when it returns
/// (the base frame keeps the hooks' scratch and replay log).
fn modules(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) -> Option<WaitKey> {
	let (base, resumed) = {
		let z = vp
			.zsh
			.as_deref()
			.and_then(|z| z.zexit.as_ref())
			.expect("zexit under way");
		(z.depth as usize, z.resumed)
	};
	loop {
		let mut sc = vp.frames[base].scratch.take().unwrap_or_default();
		let log = std::mem::take(&mut sc.logs[Slot::Builtin as usize]);
		let (res, chunks, log) = {
			let mut ctx = Ctx::new(k, cx, vp, sc.probes(), 0, "zsh");
			ctx.log = log;
			ctx.resumed = resumed;
			let res = module_hooks(&mut ctx);
			(res, std::mem::take(&mut ctx.chunks), std::mem::take(&mut ctx.log))
		};
		sc.logs[Slot::Builtin as usize] = log;
		let keep = |vp: &mut Vproc, sc| vp.frames[base].scratch = Some(sc);
		match res {
			Ok(false) => {
				keep(vp, sc);
				report(k, cx, vp, chunks);
				break;
			},
			Ok(true) => {
				keep(vp, sc);
				report(k, cx, vp, chunks);
				let z = vp
					.zsh
					.as_deref_mut()
					.and_then(|z| z.zexit.as_mut())
					.expect("zexit under way");
				z.resumed += 1;
				return None;
			},
			Err(Need::Probe(p)) => match probe::perform_mut(k, cx, vp, &mut sc, &p) {
				Ok(_) => keep(vp, sc),
				Err(key) => {
					keep(vp, sc);
					return Some(key);
				},
			},
			Err(Need::Park(key)) => {
				keep(vp, sc);
				return Some(key);
			},
			Err(Need::Store(err)) => {
				keep(vp, sc);
				k.fail(err);
				break;
			},
			Err(Need::Sub(_)) => {
				keep(vp, sc);
				let d =
					Diag::Unsupported { what: "a command substitution in a module exit hook".into() };
				k.diag(cx, vp, 0, d);
				break;
			},
		}
	}
	let z = vp
		.zsh
		.as_deref_mut()
		.and_then(|z| z.zexit.as_mut())
		.expect("zexit under way");
	z.step = Step::Done;
	let exit = z.exit;
	// The shell ends: every frame goes, those below the base frame too
	// when the hooks started where the shell stood (`exit`'s own `zexit`,
	// above the frames it leaves).
	while !vp.frames.is_empty() {
		pop_frame(&mut k.root, cx.store, vp);
	}
	vp.status = exit;
	None
}

/// zsh `runhookdef(EXITHOOK)`: each loaded module's exit hook (zsh/zftp's
/// `zftp_cleanup`, zsh/zpty's `deleteallptycmds`). `true`: a hook pushed
/// a shell function's frame and runs again after it.
fn module_hooks(ctx: &mut Ctx<'_, '_>) -> Result<bool, Need> {
	if zsh_module::loaded(ctx.cx.store, ctx.vp, b"zsh/zftp")? {
		let out = crate::bash::vm::builtins::zsh_mod_zftp::exit_hook(ctx)?;
		if matches!(out.control, crate::bash::vm::builtins::Control::Resume) {
			return Ok(true);
		}
	}
	if zsh_module::loaded(ctx.cx.store, ctx.vp, b"zsh/zpty")? {
		crate::bash::vm::builtins::zsh_mod_zpty::delete_all(ctx);
	}
	Ok(false)
}

/// The `zshexit_functions` array (zsh `getaparam`: only an array counts).
fn hook_list(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) -> Vec<BString> {
	let mut log = Vec::new();
	let mut ex = Expander::new(k, cx, vp, &mut log, false, 0);
	params::getaparam(&mut ex, b"zshexit_functions")
		.ok()
		.flatten()
		.unwrap_or_default()
}

/// Whether shell function `name` is defined (zsh `getshfunc`).
fn function_exists(cx: &mut Cx<'_>, vp: &Vproc, name: &[u8]) -> bool {
	use crate::bash::store::{Key, Record};
	matches!(
		state::record(cx.store, vp, Key::Func(bstr::BStr::new(name))),
		Ok(Some(Record::Func { .. }))
	)
}

/// `word` single-quoted for shell code.
fn quote(word: &[u8], out: &mut Vec<u8>) {
	out.push(b'\'');
	for &c in word {
		if c == b'\'' {
			out.extend_from_slice(b"'\\''");
		} else {
			out.push(c);
		}
	}
	out.push(b'\'');
}

/// Print what the module hooks queued.
fn report(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, chunks: Vec<Chunk>) {
	for chunk in chunks {
		match chunk {
			Chunk::Diag(d) => k.diag(cx, vp, 0, d),
			Chunk::Out(fd, bytes) => {
				vp.out.push_back(PendingWrite::new(fd, bytes.into()));
			},
			Chunk::Cont(id) => vp.out.push_back(PendingWrite::then_continue(id)),
		}
	}
}
