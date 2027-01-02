//! The staged simple command (`Exec`): expand the words and
//! assignment values, apply the redirections, resolve the name, dispatch,
//! await, write the output, finish. Every stage keeps its results in the
//! op's scratch, so a park, a wake or a restore resumes the same stage and
//! nothing earlier re-runs.

use std::{
	borrow::Cow,
	collections::VecDeque,
	sync::Arc,
	task::{Context, Poll},
};

use bstr::{BStr, BString};

use super::{
	CallOutcome, Cx, Kernel, ToolCall, assign_scope,
	builtins::{self, Chunk, Control, Ctx, Lhs, Need},
	exec::{self, Flow, expanding, line_of},
	expand::{CompoundElem, Expander, Stop, compound_text},
	probe::{self, Search, absolute, candidates},
	proc::{
		AssignValue, Awaited, BangStage, BusySpawn, CommandName, DeferPhase, ExecAs, ExecState,
		Frame, FrameKind, JobLookup, JobState, Live, PathSearch, PendingWrite, Prefix, Probe,
		ProbeResult, Scratch, Slot, Stage, Target, Transfer, Vproc,
	},
	state::{self, Level, Scope, Var, VarMap},
	xtrace,
};
use crate::bash::{
	diag::Diag,
	event::{EventData, NodeKind, RedirKind, ResolvedKind, WaitKey, assign_preview},
	fd::{FdOrigin, FdRef},
	fs::StatKind,
	host::{
		ChildRedirs, EnvView, ExitStatus, Invocation, OnBusy, ProcEvent, ResolveCtx, Resolved,
		SpawnSpec, StdioSpec, Via,
	},
	ids::{CallId, CmdTag, IntrinsicId, RunId},
	ir::{self, AssignVal, Op, Part, Unit},
	signal::SigSet,
	snapshot::Lost,
	store::{Attrs, Key, KeyBuf, MiscKey, Record, StateStore, StoreError, VarValue},
	zshopt::ZshOpt,
};

impl ExecState {
	/// A command that has not started.
	pub const fn new(tag: CmdTag, t0: u64) -> Self {
		Self {
			stage: Stage::Expand,
			tag,
			t0,
			argv: Vec::new(),
			expanded: false,
			compound: Vec::new(),
			globs: Vec::new(),
			assigns: Vec::new(),
			values: Vec::new(),
			keywords: Vec::new(),
			arrayref: Vec::new(),
			target: None,
			waiting: None,
			scoped: false,
			control: None,
			checkpoint: None,
			writes: VecDeque::new(),
			status: 0,
			sub_status: None,
			wait_for: Vec::new(),
			exec_as: None,
			wait_into: None,
			via_command: false,
			prefix: Prefix::None,
			resume: false,
			resumed: 0,
			raised: false,
			var_fds: None,
			notice: None,
			no_fork: super::proc::NoFork::new(false, false),
		}
	}

	/// Start over as a new command, keeping the allocations.
	fn reset(&mut self, tag: CmdTag, t0: u64) {
		let Self {
			stage,
			tag: old_tag,
			t0: old_t0,
			argv,
			expanded,
			compound,
			globs,
			assigns,
			values,
			keywords,
			arrayref,
			target,
			waiting,
			scoped,
			control,
			checkpoint,
			writes,
			status,
			sub_status,
			wait_for,
			exec_as,
			wait_into,
			via_command,
			prefix,
			resume,
			resumed,
			raised,
			var_fds,
			notice,
			no_fork,
		} = self;
		*stage = Stage::Expand;
		*old_tag = tag;
		*old_t0 = t0;
		argv.clear();
		*expanded = false;
		compound.clear();
		globs.clear();
		assigns.clear();
		values.clear();
		keywords.clear();
		arrayref.clear();
		*target = None;
		*waiting = None;
		*scoped = false;
		*control = None;
		*checkpoint = None;
		writes.clear();
		*status = 0;
		*sub_status = None;
		wait_for.clear();
		*exec_as = None;
		*wait_into = None;
		*via_command = false;
		*prefix = Prefix::None;
		*resume = false;
		*resumed = 0;
		*raised = false;
		*var_fds = None;
		*notice = None;
		*no_fork = super::proc::NoFork::default();
	}
}

fn scratch(vp: &mut Vproc) -> &mut Scratch {
	exec::scratch(vp)
}

fn st(vp: &mut Vproc) -> &mut ExecState {
	scratch(vp)
		.exec
		.as_deref_mut()
		.expect("Exec state is created first")
}

/// Most word buffers [`Scratch::spare_words`] keeps.
const WORD_POOL: usize = 32;
/// Largest word buffer (capacity, bytes) kept for reuse: a huge field must
/// not stay pinned.
const WORD_POOL_BYTES: usize = 256;

/// Move `words`' buffers into `pool` (cleared; small ones, up to
/// [`WORD_POOL`]), leaving `words` empty: the next expansion fills its
/// fields into them instead of allocating (xeon profile: `mi_free` +
/// `mi_malloc` ~5 % on loop/func).
fn pool_words(pool: &mut Vec<BString>, words: &mut Vec<BString>) {
	for mut w in words.drain(..) {
		if pool.len() >= WORD_POOL {
			break;
		}
		if w.capacity() <= WORD_POOL_BYTES {
			w.clear();
			pool.push(w);
		}
	}
}

/// A command name the engine runs as a path rather than looking up: it has
/// a `/`, or, on Windows, a `\`.
fn names_path(k: &Kernel, name: &[u8]) -> bool {
	name.contains(&b'/')
		|| (k.engine.config().platform == crate::bash::ids::Platform::Windows
			&& name.contains(&b'\\'))
}

/// The arguments of `argv` that are job specs naming a job of `vp` that runs
/// a program, each with that program's OS pid ([`Invocation::jobs`]).
fn job_pids(vp: &Vproc, argv: &[BString]) -> Vec<(BString, u32)> {
	argv
		.iter()
		.skip(1)
		.filter_map(|word| {
			let JobLookup::Job(number) = vp.jobs.lookup(word.strip_prefix(b"%")?) else {
				return None;
			};
			Some((word.clone(), vp.jobs.get(number)?.os_pid?))
		})
		.collect()
}

/// The current command's expanded words, borrowed shared: lookups that also
/// read `vp` use it instead of copying a word out of [`st`].
fn current_argv(vp: &Vproc) -> &[BString] {
	current_exec(vp).map_or(&[], |e| &e.argv)
}

/// The current command's state, borrowed shared (event payloads borrow
/// from it while the kernel emits).
fn current_exec(vp: &Vproc) -> Option<&ExecState> {
	vp.frames
		.last()
		.and_then(|f| f.scratch.as_ref())
		.and_then(|s| s.exec.as_deref())
}

/// Run (or resume) the simple command `op.a` of `unit`.
pub fn exec(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Arc<Unit>,
	op: Op,
	line: u32,
) -> Flow {
	// A resumed command (after a block or a called frame) leaves the clock
	// alone: a block ended the slice (`run_slice` starts stale), and a called
	// frame's ops kept it current, so a `FuncExit` shares the reading of the
	// function's last `CmdEnd`. A vproc deciding a job's pid for which
	// `kill` holds signals ([`Kernel::holds`]) takes the stages, where it
	// decides: the fast paths would run its command first.
	if vp
		.frames
		.last()
		.and_then(|f| f.scratch.as_ref())
		.is_none_or(|s| s.exec.is_none())
		&& (k.bangs.is_empty() || !k.holds(vp.vpid))
		&& let Some(flow) = assignment_statement(k, vp, cx, unit, op, line)
			.or_else(|| plain_statement(k, vp, cx, unit, op, line))
	{
		return flow;
	}
	if scratch(vp).exec.is_none() {
		let on = k.mask.any_op(op.ev);
		// The clock only with events on: `CmdStart` shares the previous
		// `CmdEnd`'s reading when only control flow ran since
		// (`Kernel::stamp`), and its reading starts the `CmdEnd` duration.
		let t0 = if on { k.stamp(cx) } else { 0 };
		let tag = CmdTag {
			run:  vp.runs.front().map_or(RunId(0), |r| r.id),
			vpid: vp.vpid,
			seq:  k.next_cmd,
		};
		k.next_cmd += 1;
		let sc = scratch(vp);
		let state = match sc.spare_exec.take() {
			Some(mut e) => {
				pool_words(&mut sc.spare_words, &mut e.argv);
				e.reset(tag, t0);
				e
			},
			None => Box::new(ExecState::new(tag, t0)),
		};
		sc.exec = Some(state);
		if on {
			let data = EventData::CmdStart { node_kind: NodeKind::Simple };
			k.emit_op_at(cx, vp, op.node, data, t0);
		}
		// zsh `execcmd_exec` starts each simple command with `doneps4`
		// clear ([`trace_zsh`]).
		if let Some(z) = vp.zsh.as_deref_mut() {
			z.doneps4 = false;
		}
	}
	if k.mask.bits() != 0 {
		let tag = st(vp).tag;
		vp.fds.set_command_tag(Some(tag));
	}
	let cmd = &unit.cmds[op.a as usize];
	loop {
		let stage = st(vp).stage;
		match stage {
			// zsh `execsimple` under `noexec`: an assignment statement the
			// parser left simple is not run at all, and `$?` is 0.
			Stage::Expand if exec::zsh_noexec_simple(k, cx, vp, unit, op) => {
				let s = st(vp);
				s.status = 0;
				s.stage = Stage::Finish;
			},
			Stage::Expand => {
				let queued = vp.out.len();
				if let Some(flow) = expand(k, vp, cx, unit, op, line) {
					// An expansion error ends the command: a job still deciding its
					// pid takes the signals `kill` held for it first, and its error
					// waits for the expansion to run again if it lives on.
					if matches!(flow, Flow::Discard(_) | Flow::Exit(..) | Flow::Abort(_))
						&& !k.bangs.is_empty()
						&& k.take_held(vp.vpid)
					{
						vp.out.truncate(queued);
						return Flow::Block(WaitKey::Signal);
					}
					return flow;
				}
			},
			Stage::Redirect if exec::zsh_noexec(k, cx, vp, unit) => {
				// zsh `execcmd_exec` under `noexec` (set while running): the
				// words were expanded, reporting errors (filename generation
				// does nothing), and nothing runs: `$?` stays (exec.c:3911),
				// unless no command is left: an assignment statement's is its
				// substitutions' or 0 (exec.c:3303, 3892), precommand modifiers
				// alone give 0. Redirections alone are `$NULLCMD`'s command, or
				// `redirection with no command` (exec.c:3262). The redirections'
				// targets are expanded and checked, nothing is opened
				// (exec.c:3641-3679): a failed one gives 1. An assignment
				// statement's were applied before its assignments ([`expand`]),
				// which [`super::redir::apply`] does not repeat.
				let kept = vp.status;
				if st(vp).argv.is_empty()
					&& cmd.assigns.is_empty()
					&& let Some(list) = cmd.redirs
					&& let Some(flow) = null_command(k, vp, cx, unit, list, line)
				{
					return flow;
				}
				if let Some(list) = cmd.redirs {
					let owner = super::redir::Owner::Simple { null_forks: false };
					match super::redir::apply(k, vp, cx, unit, list, line, owner) {
						Ok(()) => {},
						Err(super::redir::Halt::Flow(flow)) => return flow,
						Err(super::redir::Halt::Failed) => {
							let s = st(vp);
							s.status = 1;
							s.stage = Stage::Finish;
							continue;
						},
					}
				}
				let s = st(vp);
				if !s.argv.is_empty() {
					s.status = kept;
				} else if cmd.assigns.is_empty() {
					s.status = 0;
				}
				s.stage = Stage::Finish;
			},
			Stage::Redirect => {
				// A take-in builtin (`jobs`, `fg`, `bg`, `disown`) resolves its
				// job states ([`take_in_before_redirect`]) before its
				// redirections are applied: a snapshot while it waits for the
				// answer then strands no redirect to a host file, which a
				// restore would lose (the builtin writing to that fd on resume
				// fails with EBADF). The builtin repeats the take-in, answered,
				// after it dispatches.
				if let Some(flow) = take_in_before_redirect(k, vp) {
					return flow;
				}
				if let Some(list) = cmd.redirs {
					// A job still deciding its pid takes the signals `kill` held
					// for it before it opens anything, as bash's child has them
					// before its redirections: it is known by its virtual pid
					// then, and a `kill -KILL` leaves no file behind.
					if !k.bangs.is_empty() && k.take_held(vp.vpid) {
						return Flow::Block(WaitKey::Signal);
					}
					// bash looks a stage's command up before its redirections and
					// drops the stage's job list there for a builtin other than
					// `jobs`, or a function ([`stage_command_runs`]): a
					// substitution in such a command's redirection sees no job,
					// one in an external's does.
					if vp.jobs.stage_words && stage_runs_in_shell(k, cx, vp) {
						stage_command_runs(vp, false);
					}
					// Opens: `CmdExpanded` reads the clock after them.
					k.clock_stale();
					// Redirections do not see the command's temporary
					// environment (bash `expanding_redir`).
					let at = state::scope_count(&k.root, vp).saturating_sub(1);
					let hidden = if st(vp).scoped && !cmd.assigns.is_empty() {
						state::pop_scope(&mut k.root, cx.store, vp)
					} else {
						None
					};
					let null = st(vp).argv.is_empty();
					// `$(< file)` ([`ir::Op::CAT`]) is read in the shell (bash's
					// `optimize_cat_file`): its `< file` is no null command bash
					// forks, and a fatal error in its word reaches the shell.
					let null_forks = null
						&& op.flags & ir::Op::CAT == 0
						&& super::redir::null_forks(&unit.redirs[list as usize]);
					let owner = super::redir::Owner::Simple { null_forks };
					// bash makes the redirections of a command it forks for
					// first (an external, a name not found, `command X`, a null
					// command that redirects fd 0 or a `{var}`) in the fork: what
					// their words write and the `$RANDOM` they draw are the
					// fork's, and the shell's state and sequence stay as they were
					// ([`super::redir::apply_in_child`]).
					let res = if null_forks || forks_for(k, cx, vp) {
						super::redir::apply_in_child(k, vp, cx, unit, list, line, owner)
					} else {
						super::redir::apply(k, vp, cx, unit, list, line, owner)
					};
					// Where the hidden scope goes back, for `forget_var_fds`.
					let scoped = hidden.is_some().then_some(at);
					if let Some(scope) = hidden {
						state::insert_scope(&mut k.root, cx.store, vp, at, scope);
					}
					// The command the job's own fork was made for (an async
					// command, a pipeline stage: `exec::forked_for`) in bash code
					// (zsh code keeps its own rule).
					let entry = unit.mode.dialect() == crate::bash::ids::Dialect::Bash
						&& vp.frames.len() == 1
						&& vp.fork().at_entry();
					// bash forks a null command it forks for once more there
					// (`execute_null_command` under the job's early fork) and the
					// job's fork exits 0 without waiting, whatever the
					// redirections do in the second (`sh_exit`: no `!` after it).
					if entry
						&& null_forks
						&& matches!(
							res,
							Ok(())
								| Err(
									super::redir::Halt::Failed
										| super::redir::Halt::Flow(Flow::Exit(..) | Flow::Discard(_))
								)
						) {
						let s = st(vp);
						s.status = 0;
						// `sh_exit` in the fork: no jump, so no `time` reports.
						k.top_level_cleanup = false;
						s.control = Some(Transfer::Exit(0, exec::Jump::Direct));
						s.stage = Stage::Finish;
						if let Some(fd) = exec::flush_out(k, vp) {
							return Flow::Block(WaitKey::Write { fd });
						}
						continue;
					}
					match res {
						Ok(()) => {},
						// In the job's own fork the fork is the command's: a fatal
						// error ends it with its status (127 or 1), an arithmetic
						// error or a bad substitution with 1, and nothing after the
						// command runs (a `!` included). The fork ends after its
						// message is written to stderr as the redirections so far
						// left it (`2>/dev/null < ${x:?}` prints none).
						Err(super::redir::Halt::Flow(flow @ (Flow::Exit(..) | Flow::Discard(_))))
							if entry =>
						{
							// The fork leaves by the jump the error made: an exit's
							// own kind, or a discard's, which follows
							// `top_level_cleanup` when [`exec::jump_out`] recorded it.
							let cleanup = std::mem::take(&mut k.top_level_cleanup);
							let (code, jump) = match flow {
								Flow::Exit(code, jump) => (code, jump),
								Flow::Discard(code) if cleanup => (code, exec::Jump::Cleanup),
								Flow::Discard(code) => (code, exec::Jump::Other),
								_ => unreachable!("matched above"),
							};
							let s = st(vp);
							s.status = code;
							s.control = Some(Transfer::Exit(code, jump));
							s.stage = Stage::Finish;
							if let Some(fd) = exec::flush_out(k, vp) {
								return Flow::Block(WaitKey::Write { fd });
							}
							continue;
						},
						// A fatal expansion error (`${x:?}`, `set -u`, `$((1/0))`) in
						// the redirections of a command bash runs in a fork of its
						// own (an external, a null command that redirects fd 0) ends
						// that fork, not the shell: the command fails with the
						// status the fork exits with, as the shell itself would (127
						// or 1; 1 after an arithmetic error; 1 for a null command,
						// whose fork bash 5.3 gives a catcher of its own).
						Err(super::redir::Halt::Flow(Flow::Exit(code, _) | Flow::Discard(code)))
							if if null {
								null_forks
							} else {
								forks_for(k, cx, vp)
							} =>
						{
							forget_var_fds(k, vp, cx, scoped);
							let s = st(vp);
							s.status = if null { 1 } else { code };
							// bash looks the name up (and hashes it) in the shell
							// before it forks; a null command has none.
							s.stage = if null {
								Stage::Finish
							} else {
								Stage::FailedLookup
							};
							// The message goes to stderr as the redirections so far
							// left it (`2>/dev/null < ${x:?}` prints none).
							if let Some(fd) = exec::flush_out(k, vp) {
								return Flow::Block(WaitKey::Write { fd });
							}
							continue;
						},
						Err(super::redir::Halt::Flow(f)) => return f,
						Err(super::redir::Halt::Failed) => {
							// A special builtin's redirection error ends a posix
							// shell (`exec 9<missing`).
							// zsh: under `posixbuiltins`, in a non-interactive
							// shell (`execcmd_exec`'s `fatal`).
							let special = !st(vp).argv.is_empty()
								&& IntrinsicId::from_name(&st(vp).argv[0]).is_some_and(is_special);
							let fatal = special
								&& if unit.mode.dialect() == crate::bash::ids::Dialect::Zsh {
									let mut on = |o| state::zsh_option(&mut k.root, cx.store, vp, o);
									on(ZshOpt::Posixbuiltins).unwrap_or(false)
										&& !on(ZshOpt::Interactive).unwrap_or(false)
								} else {
									state::option(
										&mut k.root,
										cx.store,
										vp,
										crate::bash::store::OptId::Posix,
									)
									.unwrap_or(false)
								};
							// A command bash forks for fails in its fork (bash's
							// `execute_disk_command`, `execute_null_command`'s
							// `forcefork`), after the shell looked its name up with
							// the values before its `{var}`s (`{PATH}<f` too): they go
							// before the lookup; a null command's go at `Finish`.
							let forks = !null && forks_for(k, cx, vp);
							if forks {
								forget_var_fds(k, vp, cx, scoped);
							}
							let s = st(vp);
							s.status = 1;
							s.stage = if forks {
								Stage::FailedLookup
							} else {
								Stage::Finish
							};
							// bash's `ERREXIT` (execute_cmd.c:4872).
							if fatal {
								s.control = Some(Transfer::Exit(1, exec::Jump::Errexit));
							}
							// The message goes to stderr as the redirections so far
							// left it (`2>&1 >&bad`), before they are undone; after
							// the signals `kill` held for a job still deciding its
							// pid, which has no program now.
							if !k.bangs.is_empty() && k.take_held(vp.vpid) {
								return Flow::Block(WaitKey::Signal);
							}
							if let Some(fd) = exec::flush_out(k, vp) {
								return Flow::Block(WaitKey::Write { fd });
							}
							continue;
						},
					}
				}
				if op.flags & ir::Op::CAT != 0 && st(vp).argv.is_empty() {
					// `$(< file)`: the file is the substitution's output.
					if let Some(flow) = cat_stdin(k, vp, cx, line) {
						return flow;
					}
					continue;
				}
				if st(vp).argv.is_empty()
					&& cmd.assigns.is_empty()
					&& unit.mode.dialect() == crate::bash::ids::Dialect::Zsh
					&& let Some(list) = cmd.redirs
					&& let Some(flow) = null_command(k, vp, cx, unit, list, line)
				{
					return flow;
				}
				// The rest of a deferred list ran (or was collected) after the
				// name resolved: the command dispatches.
				let resolved = k
					.deferrals
					.iter()
					.any(|d| d.vproc == vp.vpid && d.phase != DeferPhase::Lookup);
				let s = st(vp);
				s.stage = if s.argv.is_empty() {
					Stage::Finish
				} else if resolved {
					Stage::Dispatch
				} else {
					Stage::Lookup
				};
			},
			Stage::Lookup | Stage::FailedLookup => {
				if let Some(flow) = lookup(k, vp, cx, op, cmd.typeset) {
					return flow;
				}
				if vp.pending_break.is_some() {
					drop_childs_break(vp);
				}
			},
			Stage::Dispatch
				if k
					.deferrals
					.iter()
					.any(|d| d.vproc == vp.vpid && d.phase == DeferPhase::Lookup) =>
			{
				if deferred_resolved(k, vp) {
					return Flow::Block(WaitKey::Signal);
				}
			},
			Stage::Dispatch => {
				if matches!(st(vp).target, Some(Target::Intrinsic(_))) {
					catch_builtin(vp);
				}
				// A builtin, task or external runs: what follows reads the
				// clock again (a function's `FuncEnter` shares the call's).
				if k.clock.is_some() && !matches!(st(vp).target, Some(Target::Function(_))) {
					k.clock_stale();
				}
				if let Some(flow) = dispatch(k, vp, cx, op, line) {
					return flow;
				}
			},
			Stage::Await => {
				if let Some(flow) = await_(k, vp, cx, op, line) {
					return flow;
				}
			},
			Stage::Output => {
				// A job still deciding its pid takes the signals `kill` held for it
				// before it writes what it queued: a signal that ends it takes that
				// output with it, and another lets it write it and go on.
				if !k.bangs.is_empty() && k.take_held(vp.vpid) {
					return Flow::Block(WaitKey::Signal);
				}
				if let Some(flow) = write_out(k, vp, cx, line) {
					return flow;
				}
				st(vp).stage = Stage::Finish;
			},
			Stage::Finish => {
				// No program ran (no words, or a redirection failed): a job still
				// deciding its pid takes the signals `kill` held for it first.
				if !k.bangs.is_empty() && k.take_held(vp.vpid) {
					return Flow::Block(WaitKey::Signal);
				}
				k.forget_deferral(vp.vpid);
				// A command bash forks for made its `{var}`s in its fork: once
				// it has run, the shell keeps none (its temporary scope hidden,
				// as when they were made).
				if st(vp).var_fds.is_some() {
					let scoped = st(vp)
						.scoped
						.then(|| state::scope_count(&k.root, vp).saturating_sub(1));
					forget_var_fds(k, vp, cx, scoped);
				}
				return finish(k, vp, cx, op);
			},
		}
	}
}

/// An assignment statement of plain scalar values (`i=$((i+1))`,
/// `x=$1`, `s+=x`) run in one step: each value expanded and assigned in
/// turn, as the staged command does for a command without words. `None`
/// when the statement needs the stages: anything that can park (a command
/// substitution, `$!`), a tilde-prefix (it may look up a user), a
/// subscript, an array value, a redirection, zsh, `set -x`, or events
/// that report the command.
fn assignment_statement(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Arc<Unit>,
	op: Op,
	line: u32,
) -> Option<Flow> {
	use crate::bash::event::EventKind;
	let cmd = &unit.cmds[op.a as usize];
	if cmd.assigns.is_empty()
		|| cmd.redirs.is_some()
		|| !unit.lists[cmd.words as usize].is_empty()
		|| op.flags & ir::Op::CAT != 0
		|| unit.mode.dialect() != crate::bash::ids::Dialect::Bash
		|| k.mask.any_op(op.ev)
		|| k.mask.contains(EventKind::Assign)
		|| k.mask.contains(EventKind::CmdExpanded)
		|| k.mask.contains(EventKind::CmdEnd)
	{
		return None;
	}
	for a in &cmd.assigns {
		let AssignVal::Scalar(w) = a.value else {
			return None;
		};
		let word = &unit.words[w as usize];
		if a.index.is_some() || word.parks || word.parts.iter().any(|p| matches!(p, Part::Zsh(_))) {
			return None;
		}
	}
	if xtrace::on(k, cx, vp) {
		return None;
	}
	k.next_cmd += 1;
	for a in &cmd.assigns {
		let AssignVal::Scalar(w) = a.value else {
			unreachable!("checked above");
		};
		// Nothing in the value can park, so it needs no replay log.
		let mut log = Vec::new();
		let value =
			Expander::new(k, cx, vp, &mut log, false, line).scalar(unit, &unit.words[w as usize]);
		let value = match value {
			Ok(v) => v,
			Err(stop) => return Some(exec::stop_flow(k, vp, cx, line, stop)),
		};
		if let Err(d) = assign_now(k, vp, cx, &a.name, None, a.append, AssignValue::Scalar(value)) {
			return Some(assign_failed(k, vp, cx, line, d));
		}
	}
	// A simple command ended (bash's `execute_null_command`).
	vp.command_name = None;
	vp.status = 0;
	vp.pipestatus.clear();
	vp.pipestatus.push(0);
	Some(Flow::Next)
}

/// A failed assignment statement: bash reports it and abandons the rest of
/// the command line; a posix shell exits. An arithmetic error in a
/// subscript (`a[1/0]=v`, bash's `array_expand_index`) or in an integer
/// variable's value (`x=1/0`, `make_variable_value`) runs
/// `top_level_cleanup`, then `jump_to_top_level (DISCARD)`
/// ([`Flow::DiscardTop`]), in posix mode too. Under `set -e` a readonly
/// variable or a bad subscript exits at once ([`exec::report_error_exits`]).
fn assign_failed(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32, d: Diag) -> Flow {
	if exec::report_error_exits(k, cx, vp, &d) {
		let status = exec::report_error_status(vp, &d);
		k.diag(cx, vp, line, d);
		return Flow::Exit(status, exec::Jump::Direct);
	}
	// An integer variable's value that is no valid arithmetic (`local -i n;
	// n=1/0`) is `Diag::ArithValue`: bash's `make_variable_value` runs
	// `top_level_cleanup` and discards the command whatever the level, also
	// in posix mode, where the assignment never comes back to exit
	// (variables.c:2944).
	let cleanup = exec::cleanup_jump(vp, &d);
	k.diag(cx, vp, line, d);
	let flow = if cleanup {
		Flow::DiscardTop(1)
	} else if state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix)
		.unwrap_or(false)
	{
		Flow::Exit(1, exec::top_level_jump(cx, vp, false))
	} else {
		Flow::Discard(1)
	};
	exec::jump_out(k, cx, vp, cleanup, &flow);
	flow
}

/// A simple command of plain words (`[ "$i" -lt 9 ]`, `f "$x"`,
/// `printf '%s\n' "$a"`): its words expanded in one step (none can park
/// or glob, so no replay log), then a builtin run here and its output
/// written. Whatever the stages would do from there continues in them
/// with the words already expanded: a function or external from the name
/// lookup on, a builtin that needs input or pushes a frame, output that
/// would block. `None` (nothing done) for every other command: one with
/// assignments or redirections, a name that is not literal, words that
/// can park or glob, zsh, `set -x`, posix mode, or events that report it.
fn plain_statement(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Arc<Unit>,
	op: Op,
	line: u32,
) -> Option<Flow> {
	let cmd = &unit.cmds[op.a as usize];
	let words = &unit.lists[cmd.words as usize];
	let first = &unit.words[*words.first()? as usize];
	if !cmd.assigns.is_empty()
		|| cmd.redirs.is_some()
		|| op.flags & ir::Op::CAT != 0
		|| unit.mode.dialect() != crate::bash::ids::Dialect::Bash
		|| k.mask.bits() != 0
		|| !first.fixed
		|| !first.noglob
		|| first.braces.is_some()
	{
		return None;
	}
	for &w in words {
		let word = &unit.words[w as usize];
		if word.parks
			|| word
				.parts
				.iter()
				.any(|p| matches!(p, Part::Zsh(_) | Part::Compound(_)))
		{
			return None;
		}
	}
	let mut name = BString::default();
	for p in &first.parts {
		match p {
			Part::Lit(b) | Part::Quoted(b) => name.extend_from_slice(b),
			_ => return None,
		}
	}
	if names_path(k, &name)
		|| xtrace::on(k, cx, vp)
		|| state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix).unwrap_or(true)
		|| state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Keyword)
			.unwrap_or(true)
	{
		return None;
	}
	// A builtin to run here; anything else (a function, an external,
	// `command`/`builtin`/`exec`) resolves in the stages.
	let id = match state::record(cx.store, vp, Key::Func(BStr::new(&name))) {
		Ok(None) => {
			let rctx = ResolveCtx { has_slash: false, via: Via::Plain };
			match resolve(k, cx, vp, &name, exec::mode_of(vp), rctx) {
				Ok(Resolved::Intrinsic(id))
					if !matches!(
						id,
						IntrinsicId::Command | IntrinsicId::Builtin | IntrinsicId::Exec
					) =>
				{
					Some(id)
				},
				_ => None,
			}
		},
		_ => None,
	};
	k.next_cmd += 1;
	let mut argv = Vec::with_capacity(words.len());
	let mut arrayref = Vec::new();
	let mut globs = Vec::new();
	let expanded = {
		// Nothing in the words can park, so they need no replay log.
		let mut log = Vec::new();
		let mut ex = Expander::new(k, cx, vp, &mut log, false, line);
		words.iter().try_for_each(|&w| {
			let word = &unit.words[w as usize];
			let before = argv.len();
			ex.fields_glob(unit, word, &mut argv, &mut globs)?;
			if argv.len() == before + 1 && is_arrayref(word) {
				arrayref.push(before as u32);
			}
			Ok(())
		})
	};
	if let Err(stop) = expanded {
		return Some(exec::stop_flow(k, vp, cx, line, stop));
	}
	// Fields to pathname-expand (directory walks, which may wait), a
	// function or an external: the stages go on from the expanded words.
	let id = match id {
		Some(id) if globs.is_empty() => id,
		_ => {
			let mut sc = exec::take_scratch(vp);
			let mut e = seeded_exec(k, vp, &mut sc, argv, arrayref);
			e.stage = if globs.is_empty() {
				Stage::Lookup
			} else {
				Stage::Expand
			};
			e.globs = globs;
			sc.exec = Some(e);
			vp.frames.last_mut().expect("frame").scratch = Some(sc);
			return Some(exec(k, vp, cx, unit, op, line));
		},
	};
	// A forked pipeline element's builtin runs one level down, its words
	// expanded (the stages would raise it in `dispatch`).
	exec::raise_element_level(vp);
	catch_builtin(vp);
	// The temporary scope the staged command gives a builtin.
	let scope = Scope {
		vars:       Default::default(),
		positional: None,
		func:       None,
		zsh:        None,
	};
	state::push_scope(&mut k.root, cx.store, vp, scope);
	let (res, chunks, log) = {
		let mut ctx = Ctx::new(k, cx, vp, &[], line, id.into());
		ctx.arrayref.clone_from(&arrayref);
		let r = builtins::run(id, &mut ctx, &argv);
		(r, std::mem::take(&mut ctx.chunks), std::mem::take(&mut ctx.log))
	};
	let written = match &res {
		Ok(outcome) if matches!(outcome.control, Control::None) => write_now(k, vp, &chunks),
		_ => Err((0, 0, super::proc::HandedOff::default())),
	};
	if let Ok(outcome) = &res
		&& written.is_ok()
	{
		state::drop_scope(&mut k.root, cx.store, vp);
		// A simple command ended: bash's `this_command_name` is empty.
		vp.command_name = None;
		vp.status = outcome.status;
		vp.pipestatus.clear();
		vp.pipestatus.push(outcome.status);
		return Some(Flow::Next);
	}
	// The stages take over from the expanded words: a builtin that needs
	// input runs again with its answers (as it does after each answer); one
	// that finished leaves its state as the stages would, less the output
	// already written.
	let mut sc = exec::take_scratch(vp);
	let mut e = seeded_exec(k, vp, &mut sc, argv, arrayref);
	e.scoped = true;
	e.raised = true;
	e.target = Some(Target::Intrinsic(id));
	e.stage = Stage::Dispatch;
	sc.exec = Some(e);
	if let Ok(outcome) = res {
		if let Some(flow) = settle_builtin(k, vp, cx, line, id, sc, outcome, chunks, false) {
			return Some(flow);
		}
		if let Err((done, off, handed)) = written {
			let writes = &mut st(vp).writes;
			writes.drain(..done);
			if let Some(w) = writes.front_mut() {
				w.off = off;
				w.handed = handed;
			}
		}
	} else {
		// The re-run replays what this run logged ([`Ctx::once`]'s marks
		// included), as [`run_builtin`] keeps the log between its runs.
		sc.logs[Slot::Builtin as usize] = log;
		vp.frames.last_mut().expect("frame").scratch = Some(sc);
	}
	Some(exec(k, vp, cx, unit, op, line))
}

/// The exec state of a command whose words a fast path expanded
/// ([`plain_statement`]), for the stages to go on from.
fn seeded_exec(
	k: &Kernel,
	vp: &Vproc,
	sc: &mut Scratch,
	argv: Vec<BString>,
	arrayref: Vec<u32>,
) -> Box<ExecState> {
	let tag = CmdTag {
		run:  vp.runs.front().map_or(RunId(0), |r| r.id),
		vpid: vp.vpid,
		seq:  k.next_cmd - 1,
	};
	let mut e = sc
		.spare_exec
		.take()
		.unwrap_or_else(|| Box::new(ExecState::new(tag, 0)));
	e.reset(tag, 0);
	e.argv = argv;
	e.arrayref = arrayref;
	e.expanded = true;
	e
}

/// Write a fast-path builtin's output now. `Err((n, off, handed))`: the
/// first `n` chunks and `off` bytes of the next went out, the rest is for
/// the staged output, which also takes all of it (`Err((0, 0, _))`) when it
/// has a diagnostic to render or the shell's own output is still going out
/// before it ([`exec::output_waits`]: queued diagnostics, job notices, the
/// editor's display bytes). Written now, on another writer thread, the
/// builtin's bytes could pass those; the staged output waits for them
/// ([`exec::flush_out`]).
/// Only bytes that are out of the shell count: a chunk a writer thread took
/// ([`crate::bash::File::poll_write_marked`]) is out once it settles, so
/// the fast path stops there and the staged output settles it (`handed`),
/// which makes its error the builtin's and keeps the next command after it.
fn write_now(
	k: &Kernel,
	vp: &Vproc,
	chunks: &[Chunk],
) -> Result<(), (usize, usize, super::proc::HandedOff)> {
	if exec::output_waits(k, vp) || chunks.iter().any(|c| !matches!(c, Chunk::Out(..))) {
		return Err((0, 0, super::proc::HandedOff::default()));
	}
	let mut tcx = Context::from_waker(&k.waker);
	for (i, c) in chunks.iter().enumerate() {
		let Chunk::Out(fd, bytes) = c else {
			unreachable!("checked above");
		};
		let handle = vp.fds.handle(*fd);
		let mut off = 0;
		while off < bytes.len() {
			match handle.poll_write_marked(&mut tcx, &bytes[off..]) {
				Poll::Ready(Ok((n, mark))) if n > 0 => {
					off += n;
					if mark.is_some() || handle.poll_settle(&mut tcx).is_pending() {
						return Err((i, off, super::proc::HandedOff { file: Some(handle), mark }));
					}
				},
				// Blocked, failed or refused: the staged output waits or
				// reports it.
				_ => return Err((i, off, super::proc::HandedOff::default())),
			}
		}
	}
	Ok(())
}

/// The name of a command whose redirections stopped at an open that would
/// wait resolved ([`super::proc::Deferral`]): an external gets the rest of
/// them to apply itself ([`DeferPhase::Collect`]); anything else keeps the
/// job's virtual pid and opens them here ([`DeferPhase::Resume`]). The
/// redirection stage resumes either way, after the signals `kill` held for
/// the job when it keeps its virtual pid (whether there are any).
#[cold]
#[inline(never)]
fn deferred_resolved(k: &mut Kernel, vp: &mut Vproc) -> bool {
	let external = matches!(st(vp).target, Some(Target::External(_)));
	let held = !external && k.settle_bang(vp.vpid, None);
	if let Some(d) = k.deferral(vp.vpid) {
		d.phase = if external {
			DeferPhase::Collect
		} else {
			DeferPhase::Resume
		};
	}
	st(vp).stage = Stage::Redirect;
	held
}

/// bash expands the redirections of a program it runs (an external, or a
/// name it cannot find) after the fork, in the child (`execute_disk_command`
/// runs `do_redirections` there). A `break` or `continue` in a `${ }` of
/// those redirections sets `breaking` in that child, which then runs the
/// program or fails: the shell's loop never sees it. This shell expands them
/// before the name resolves, so a break that waits from this command's
/// redirections ([`super::proc::PendingBreak::redir`]) is dropped here once
/// the name resolves to anything but a function or a builtin. (A pi utility
/// stands for the program of its name: bash would fork for that too.)
#[cold]
#[inline(never)]
fn drop_childs_break(vp: &mut Vproc) {
	let here = vp.frames.len() as u32;
	let from_redir = vp.pending_break.as_deref().is_some_and(|p| p.redir == here);
	let program = !matches!(
		st(vp).target,
		None | Some(Target::Function(_) | Target::Intrinsic(_) | Target::Search)
	);
	if from_redir && program {
		vp.pending_break = None;
	}
}

/// Expand words, then assignment values. Assignment-only commands assign
/// each value as it is expanded (later values see earlier ones).
fn expand(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Arc<Unit>,
	op: Op,
	line: u32,
) -> Option<Flow> {
	let cmd = &unit.cmds[op.a as usize];
	if !st(vp).expanded && unit.lists[cmd.words as usize].is_empty() {
		st(vp).expanded = true;
	}
	if !st(vp).expanded {
		let words = &unit.lists[cmd.words as usize];
		let zsh = unit.mode.dialect() == crate::bash::ids::Dialect::Zsh;
		// A compound value's walks (`local -a c=($((i++)) */*)`) run before
		// the words count as expanded: a bash walk that gives the turn back
		// or waits runs this expansion again, which then replays its log.
		let record = words.iter().any(|&w| {
			let word = &unit.words[w as usize];
			word.parks
				|| (!zsh
					&& word.parts.iter().any(|p| matches!(p, Part::Compound(_)))
					&& unit.may_glob(w))
		});
		// Expand into the state's (recycled) vectors; a replay starts over.
		let s = st(vp);
		let mut argv = std::mem::take(&mut s.argv);
		let mut compound = std::mem::take(&mut s.compound);
		let mut globs = std::mem::take(&mut s.globs);
		// The fields reuse the buffers of earlier words (no allocation per
		// word in steady state).
		let mut pool = std::mem::take(&mut scratch(vp).spare_words);
		pool_words(&mut pool, &mut argv);
		// One slot per word (a recycled vector has them already): a first
		// push would reserve four, 72 bytes of slack in every parked
		// one-word command (idle vproc ≤ 2,048 B back to back). Splitting grows
		// it.
		argv.reserve_exact(words.len());
		compound.clear();
		globs.clear();
		let mut decls: Vec<DeclArg> = Vec::new();
		// `set -k`: assignment-like words anywhere on the line are
		// assignments, expanded after the prefix ones.
		let keyword = state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Keyword)
			.unwrap_or(false);
		let mut keywords = std::mem::take(&mut st(vp).keywords);
		keywords.clear();
		let mut arrayref = std::mem::take(&mut st(vp).arrayref);
		arrayref.clear();
		let res = expanding(k, vp, cx, Slot::Words, record, line, |ex| {
			keywords.clear();
			arrayref.clear();
			ex.pool = std::mem::take(&mut pool);
			// zsh `KSH_TYPESET`, read at the first argument that needs it.
			let mut ksh_typeset = None;
			for &w in words {
				let word = &unit.words[w as usize];
				if zsh && zsh_magic_word(ex, unit, word, &mut argv, &mut globs, &mut ksh_typeset)? {
					continue;
				}
				if keyword && word.kind == ir::WordKind::AssignArg {
					keywords.push(w);
					continue;
				}
				let mut prefix = Vec::new();
				let mut elems = Vec::new();
				let mut elem_globs = Vec::new();
				if ex.decl_compound(unit, word, &argv, &mut prefix, &mut elems, &mut elem_globs)? {
					let at = argv.len() as u32;
					argv.push(BString::default());
					compound.push(at);
					decls.push(DeclArg { at, prefix, elems, globs: elem_globs });
					continue;
				}
				let before = argv.len();
				ex.fields_glob(unit, word, &mut argv, &mut globs)?;
				if argv.len() == before + 1 && is_arrayref(word) {
					arrayref.push(before as u32);
				}
				if !argv.is_empty() && word.parts.iter().any(|p| matches!(p, Part::Compound(_))) {
					compound.push(argv.len() as u32 - 1);
				}
			}
			pool = std::mem::take(&mut ex.pool);
			Ok(())
		});
		if let Err(flow) = res {
			// A `${ ;}` may have pushed its frame: the state is not on top.
			return Some(flow);
		}
		for DeclArg { at, prefix, mut elems, globs: elem_globs } in decls {
			if !elem_globs.is_empty() {
				// Directory walks: `CmdExpanded` reads the clock after them.
				k.clock_stale();
			}
			// A walk that gives the turn back or waits runs this op again:
			// the expansion replays its log and the walks read their cached
			// answers.
			if !elem_globs.is_empty()
				&& let Err(flow) = if unit.mode.dialect() == crate::bash::ids::Dialect::Zsh {
					super::zsh::zglob::expand_compound_globs(k, vp, cx, &mut elems, &elem_globs, line)
				} else {
					super::glob::expand_compound_globs(k, vp, cx, &mut elems, &elem_globs, line)
				} {
				return Some(flow);
			}
			let mut text = BString::from(prefix);
			text.extend_from_slice(&compound_text(&elems));
			argv[at as usize] = text;
		}
		scratch(vp).spare_words = pool;
		let s = st(vp);
		s.argv = argv;
		s.compound = compound;
		s.globs = globs;
		s.keywords = keywords;
		s.arrayref = arrayref;
		s.expanded = true;
	}
	let zsh = unit.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	let (redirs, assigns) = (cmd.redirs.is_some(), !cmd.assigns.is_empty());
	if zsh && let Err(done) = zsh_prefix_check(k, vp, cx, op, line, redirs, assigns) {
		return done;
	}
	let globbed = !st(vp).globs.is_empty();
	if globbed {
		// Directory walks: `CmdExpanded` reads the clock after them.
		k.clock_stale();
		if zsh && let Some(flow) = zsh_glob_command_words(k, cx, vp, line) {
			return Some(flow);
		}
		// zsh sets `$_` from the words before it generates the file names of
		// the ones after the command word (exec.c:3406, 3611), in the shell
		// when the child does that; once: a qualifier's code that ran since
		// may set it again.
		if zsh && !zsh_glob_walking(vp) {
			zsh_last_arg(k, vp, cx);
		}
		let globs = std::mem::take(&mut st(vp).globs);
		let mut argv = std::mem::take(&mut st(vp).argv);
		let mut child_failed = false;
		let res = if unit.mode.dialect() != crate::bash::ids::Dialect::Zsh {
			super::glob::expand_globs(k, vp, cx, &mut argv, &globs, line)
		} else if zsh_noglob(k, cx, vp, &argv) {
			Ok(())
		} else {
			// `exec`'s options and `-a NAME` are taken before filename
			// generation.
			let taken = zsh_exec_words(cx, vp, &argv) as u32;
			let child = taken == 0 && zsh_glob_in_child(k, cx, vp, &argv, &globs) == GlobSite::Child;
			if child && zsh_glob_forks(k, cx, vp, op, &globs) && !exec::zsh_noexec(k, cx, vp, unit) {
				let s = st(vp);
				s.argv = argv;
				s.globs = globs;
				return Some(zsh_glob_fork(k, vp, cx, unit, line));
			}
			if child {
				super::zsh::zglob::expand_globs_forked(k, vp, cx, &mut argv, &globs, line)
					.map(|ok| child_failed = !ok)
			} else if taken == 0 {
				super::zsh::zglob::expand_globs(k, vp, cx, &mut argv, &globs, line)
			} else {
				let globs: Vec<_> = globs.iter().filter(|(i, _)| *i >= taken).cloned().collect();
				super::zsh::zglob::expand_globs(k, vp, cx, &mut argv, &globs, line)
			}
		};
		let s = st(vp);
		s.argv = argv;
		if let Err(flow) = res {
			s.globs = globs;
			return Some(flow);
		}
		if child_failed {
			// The child exited 1 before its assignments and redirections.
			s.status = 1;
			s.stage = Stage::Finish;
			return None;
		}
	}
	if zsh
		&& globbed
		&& let Err(done) = zsh_prefix_check(k, vp, cx, op, line, redirs, assigns)
	{
		return done;
	}
	if zsh && !globbed {
		zsh_last_arg(k, vp, cx);
	}
	// zsh `exec` with redirections and no command (`nullexec` 1) under
	// `noexec` and `posixbuiltins`: `addvars` runs with no `save_params`
	// (exec.c:3884-3888), so the prefix assignments are made as an
	// assignment statement's are.
	if zsh
		&& redirs
		&& assigns
		&& matches!(zsh_prefix_scan(k, cx, vp), PrefixEnd::Empty { exec: Some(_), .. })
		&& exec::zsh_noexec(k, cx, vp, unit)
		&& state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins).unwrap_or(false)
	{
		let s = st(vp);
		s.argv.clear();
		s.arrayref.clear();
		s.exec_as = None;
	}
	let assign_only = st(vp).argv.is_empty();
	if zsh && assign_only && !redirs {
		exec::zsh_stage_ran_nothing(vp);
	}
	// zsh under `noexec`: a command's own assignments are made only when it
	// runs (exec.c:3997), so none is expanded; an assignment statement's
	// come after its redirections are expanded and checked (exec.c:3641,
	// 3888), and a failed one makes none.
	let noexec = zsh && exec::zsh_noexec(k, cx, vp, unit);
	if noexec
		&& assign_only
		&& !cmd.assigns.is_empty()
		&& let Some(list) = cmd.redirs
	{
		let owner = super::redir::Owner::Simple { null_forks: false };
		match super::redir::apply(k, vp, cx, unit, list, line, owner) {
			Ok(()) => {},
			Err(super::redir::Halt::Flow(flow)) => return Some(flow),
			Err(super::redir::Halt::Failed) => {
				let s = st(vp);
				s.status = 1;
				s.stage = Stage::Finish;
				return None;
			},
		}
	}
	if !assign_only && !noexec && !cmd.assigns.is_empty() && !st(vp).scoped {
		// The command's temporary scope: each prefix assignment enters it
		// as it is expanded, so later ones see earlier ones (and a `PATH=`
		// prefix steers the lookup).
		st(vp).scoped = true;
		let scope = Scope {
			vars:       Default::default(),
			positional: None,
			func:       None,
			zsh:        None,
		};
		state::push_scope(&mut k.root, cx.store, vp, scope);
	}
	while (!noexec || assign_only) && st(vp).values.len() < cmd.assigns.len() + st(vp).keywords.len()
	{
		let i = st(vp).values.len();
		if assign_only
			&& unit.mode.dialect() == crate::bash::ids::Dialect::Zsh
			&& let Some(a) = cmd.assigns.get(i)
		{
			if let Some(flow) = zsh_assign(k, vp, cx, unit, a, line) {
				return Some(flow);
			}
			continue;
		}
		let (name, append, node, index, value) = if let Some(a) = cmd.assigns.get(i) {
			if !assign_only && a.index.is_some() {
				// `var[0]=X cmd`: bash reports the word as written, sets
				// nothing (expands nothing) and runs the command.
				let src = unit
					.nodes
					.get(a.node as usize)
					.and_then(|n| unit.source.get(n.lo as usize..n.hi as usize))
					.unwrap_or_default();
				let close = src
					.iter()
					.position(|&c| c == b']')
					.map_or(src.len(), |p| p + 1);
				k.diag(cx, vp, line, Diag::InvalidIdent { name: BString::from(&src[..close]) });
				let s = st(vp);
				s.assigns.push((a.name.clone(), BString::default()));
				s.values
					.push((Some(BString::default()), AssignValue::Scalar(BString::default())));
				continue;
			}
			// `b[]=x`: a subscript written empty is a bad one (an expanded
			// empty one, `b[$e]`, is element 0); bash reports the element
			// and abandons the line as for any failed assignment.
			if let Some(w) = a.index
				&& unit.words[w as usize].parts.is_empty()
			{
				let mut shown = a.name.clone();
				shown.extend_from_slice(b"[]");
				let d = Diag::BadSubscript { shown };
				if exec::report_error_exits(k, cx, vp, &d) {
					let status = exec::report_error_status(vp, &d);
					k.diag(cx, vp, line, d);
					return Some(Flow::Exit(status, exec::Jump::Direct));
				}
				k.diag(cx, vp, line, d);
				if state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix)
					.unwrap_or(false)
				{
					return Some(Flow::Exit(1, exec::Jump::Other));
				}
				return Some(Flow::Discard(1));
			}
			// bash's `assign_in_env` looks the name up before it expands the
			// value: a special `RANDOM` or `SECONDS` (or a reference to one)
			// with no temporary of the name in scope runs its value function
			// ([`super::dynvars::Site::Temp`]), once although a park replays
			// the expansion.
			let record = assign_records(unit, a);
			let res = expanding(k, vp, cx, Slot::Assigns, record, line, |ex| {
				if !assign_only {
					ex.look_temp(&a.name)?;
				}
				let index = match a.index {
					Some(w) => Some(ex.assign_index(unit, &unit.words[w as usize], &a.name)?),
					None => None,
				};
				let value = match &a.value {
					AssignVal::Scalar(w) => Ok(ex.scalar(unit, &unit.words[*w as usize])?),
					AssignVal::Array(elems) => {
						let mut out = Vec::with_capacity(elems.len());
						let mut globs = Vec::new();
						ex.assign_compound(unit, &a.name, elems, &mut out, Some(&mut globs))?;
						Err((out, globs))
					},
				};
				Ok((index, value))
			});
			let (index, value) = match res {
				Ok(v) => v,
				Err(flow) => return Some(flow),
			};
			let value = match value {
				Ok(scalar) => AssignValue::Scalar(scalar),
				Err((mut elems, globs)) => {
					// `a=(*)`: pathname expansion of the unkeyed words; a walk
					// that gives the turn back or waits runs this again, which
					// replays the expansion (its log is kept until here).
					if !globs.is_empty()
						&& let Err(flow) =
							super::glob::expand_compound_globs(k, vp, cx, &mut elems, &globs, line)
					{
						return Some(flow);
					}
					AssignValue::Array(
						elems
							.into_iter()
							.map(|e| (e.key, e.append, e.value))
							.collect(),
					)
				},
			};
			(a.name.clone(), a.append, a.node, index, value)
		} else {
			// A `set -k` word: `name=value` (or `name+=value`), expanded as
			// the word it is; the name, as written, is looked up first.
			let word = &unit.words[st(vp).keywords[i - cmd.assigns.len()] as usize];
			let src = unit
				.nodes
				.get(word.node as usize)
				.and_then(|n| unit.source.get(n.lo as usize..n.hi as usize))
				.unwrap_or_default();
			let written = &src[..src.iter().position(|&c| c == b'=').unwrap_or(src.len())];
			let res = expanding(k, vp, cx, Slot::Assigns, word.parks, line, |ex| {
				ex.look_temp(written.strip_suffix(b"+").unwrap_or(written))?;
				ex.scalar(unit, word)
			});
			let text = match res {
				Ok(v) => v,
				Err(flow) => return Some(flow),
			};
			let eq = text.iter().position(|&c| c == b'=').unwrap_or(text.len());
			let (name, append) = match text[..eq].strip_suffix(b"+") {
				Some(n) => (BString::from(n), true),
				None => (BString::from(&text[..eq]), false),
			};
			let value = BString::from(text.get(eq + 1..).unwrap_or_default());
			(name, append, word.node, None, AssignValue::Scalar(value))
		};
		scratch(vp).logs[Slot::Assigns as usize].clear();
		// A prefix assignment through a name reference binds the target in
		// the temporary scope (bash `assign_in_env`, as ksh93 does); `+=`
		// appends to the target's value.
		let name = if !assign_only && index.is_none() {
			match state::deref(&k.root, cx.store, vp, &name) {
				Ok(state::Deref::To { name: target, index: None }) => target,
				Ok(_) => name,
				Err(err) => {
					k.fail(err);
					return Some(Flow::Discard(1));
				},
			}
		} else {
			name
		};
		if !assign_only {
			let readonly = match state::lookup_declared(&k.root, cx.store, vp, &name) {
				Ok(v) => v.is_some_and(|v| v.attrs.contains(Attrs::READONLY)),
				Err(err) => {
					k.fail(err);
					return Some(Flow::Discard(1));
				},
			};
			if readonly {
				// bash reports it and runs the command without the
				// assignment; in posix mode the command does not run, and a
				// special builtin's assignment error ends the shell. Under
				// `set -e` the message itself exits the shell
				// ([`exec::report_error_exits`]).
				let d = Diag::Readonly { name: name.clone() };
				if exec::report_error_exits(k, cx, vp, &d) {
					let status = exec::report_error_status(vp, &d);
					k.diag(cx, vp, line, d);
					return Some(Flow::Exit(status, exec::Jump::Direct));
				}
				k.diag(cx, vp, line, d);
				// zsh: an error (`errflag`); the command does not run.
				if unit.mode.dialect() == crate::bash::ids::Dialect::Zsh {
					return Some(Flow::Discard(1));
				}
				if state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix)
					.unwrap_or(false)
				{
					if IntrinsicId::from_name(&st(vp).argv[0]).is_some_and(is_special) {
						return Some(Flow::Exit(1, exec::Jump::Other));
					}
					let s = st(vp);
					s.status = 1;
					s.stage = Stage::Finish;
					return None;
				}
				// A skipped slot: an indexed entry, which neither the
				// environment nor a function scope takes.
				let s = st(vp);
				s.assigns.push((name.clone(), BString::default()));
				s.values
					.push((Some(BString::default()), AssignValue::Scalar(BString::default())));
				continue;
			}
		}
		// A prefix assignment's value as the command's environment holds it
		// ([`builtins::prefix_value`]).
		let value = match (assign_only, &index, value) {
			(false, None, AssignValue::Scalar(raw)) => {
				match builtins::prefix_value(k, cx, vp, &name, &raw, append) {
					Ok(converted) => AssignValue::Scalar(converted),
					// `x+=1/0 cmd` with an integer `x` abandons the line.
					Err(diag) if exec::cleanup_jump(vp, &diag) => {
						return Some(assign_failed(k, vp, cx, line, diag));
					},
					Err(diag) => {
						k.diag(cx, vp, line, diag);
						// bash does not run the command.
						let state = st(vp);
						state.status = 1;
						state.stage = Stage::Finish;
						return None;
					},
				}
			},
			(_, _, value) => value,
		};
		// The value as the `CmdExpanded` and `Assign` events show it, built
		// only when one of them is on.
		let shown = if k.mask.contains(crate::bash::event::EventKind::CmdExpanded)
			|| k.mask.contains(crate::bash::event::EventKind::Assign)
		{
			match &value {
				AssignValue::Scalar(s) => s.clone(),
				AssignValue::Array(items) => {
					BString::from(bstr::join(b" ", items.iter().map(|(_, _, v)| v.as_slice())))
				},
			}
		} else {
			BString::default()
		};
		let value = if assign_only {
			// The statement's value goes to the variable. Only `set -x`
			// reads it back from the command's values (a scalar; a compound
			// value is traced from the IR), so it is copied only then.
			let kept = match &value {
				AssignValue::Scalar(s) if xtrace::on(k, cx, vp) => AssignValue::Scalar(s.clone()),
				AssignValue::Scalar(_) => AssignValue::Scalar(BString::default()),
				AssignValue::Array(_) => AssignValue::Array(Vec::new()),
			};
			if let Err(d) =
				assign_now(k, vp, cx, &name, index.as_ref().map(|i| i.as_slice()), append, value)
			{
				return Some(assign_failed(k, vp, cx, line, d));
			}
			if k.mask.contains(crate::bash::event::EventKind::Assign)
				&& matches!(name.as_slice(), b"BASH_ALIASES" | b"BASH_CMDS" | b"DIRSTACK" | b"RANDOM")
			{
				let scope = assign_scope(vp);
				k.emit_op(cx, vp, node, EventData::Assign {
					name: BStr::new(&name),
					value: BStr::new(assign_preview(&shown)),
					full_len: shown.len(),
					scope,
				});
			}
			kept
		} else {
			value
		};
		if !assign_only
			&& index.is_none()
			&& let Some(top) = state::scope_count(&k.root, vp).checked_sub(1)
		{
			let var = prefix_var(&value);
			for &other in prompt_siblings(vp.mode.dialect() == crate::bash::ids::Dialect::Zsh, &name) {
				state::scope_set(&mut k.root, cx.store, vp, top, other, Some(var.clone()));
			}
			state::scope_set(&mut k.root, cx.store, vp, top, &name, Some(var));
			builtins::emit_assignment_at(k, cx, vp, &name, Level::Dynamic, node);
		}
		// bash's `sv_path` runs for a temporary `PATH` too.
		if !assign_only
			&& builtins::resets_hash(k.engine.config().platform, &name)
			&& let Err(err) = builtins::flush_hash(&mut k.root, cx.store, vp)
		{
			k.fail(err);
			return Some(Flow::Discard(1));
		}
		let s = st(vp);
		s.assigns.push((name, shown));
		s.values.push((index, value));
	}
	let s = st(vp);
	if assign_only {
		// `$?` of `x=$(cmd)` is the status of the last substitution.
		s.status = s.sub_status.unwrap_or(0);
	}
	s.stage = Stage::Redirect;
	if assign_only
		&& k.mask.contains(crate::bash::event::EventKind::CmdExpanded)
		&& let Some(e) = current_exec(vp)
	{
		// Stamped with the command's start when only in-engine expansion
		// ran since (`Kernel::stamp`).
		let t_ns = k.stamp(cx);
		k.emit_op_at(
			cx,
			vp,
			op.node,
			EventData::CmdExpanded {
				argv:     &[],
				assigns:  &e.assigns,
				redirs:   &[],
				resolved: ResolvedKind::None,
			},
			t_ns,
		);
	}
	// zsh under `noexec` traces only an assignment statement's assignments
	// (`addvars`): no command runs to be traced.
	if (!noexec || (assign_only && !cmd.assigns.is_empty())) && xtrace::on(k, cx, vp) {
		if unit.mode.dialect() == crate::bash::ids::Dialect::Zsh {
			trace_zsh(k, vp, cx, unit, &cmd.assigns, line);
		} else {
			trace(k, vp, cx, unit, &cmd.assigns, line);
		}
		// Out before the command's redirections move stderr; a job holding
		// signals `kill` sent it writes it only once it took them
		// (`Kernel::take_held`, before its redirections), if it lives on.
		if (k.bangs.is_empty() || !k.holds(vp.vpid))
			&& let Some(fd) = exec::flush_out(k, vp)
		{
			return Some(Flow::Block(WaitKey::Write { fd }));
		}
	}
	None
}

/// `$(< file)` (bash, in the shell: [`exec::start_sub`]): read fd 0 (the
/// redirected file) to its end and append it to the substitution's capture,
/// which the [`FrameKind::Cat`] frame running this command holds; the
/// shell's fd 1 is not used. A read error is no failure, as in bash's
/// `read_comsub`: `$(< dir)` is empty with status 0 and no message. (bash
/// keeps what it read before an error; the engine's read answers nothing
/// then.) A file past
/// [`EngineConfig::input_limit`](crate::bash::EngineConfig::input_limit)
/// is one: the read says so, keeps nothing, and the command's status, the
/// substitution's, is 1.
fn cat_stdin(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32) -> Option<Flow> {
	let req = Probe::Read { path: BString::from("/dev/stdin") };
	let mut sc = exec::take_scratch(vp);
	let answer = match probe::cached(&sc, &req) {
		Some(r) => Ok(r.clone()),
		None => probe::perform(k, cx, vp, &mut sc, &req),
	};
	vp.frames.last_mut().expect("frame").scratch = Some(sc);
	let text = match answer {
		Err(key) => return Some(Flow::Block(key)),
		Ok(ProbeResult::Bytes(Ok(text))) => text,
		Ok(ProbeResult::Bytes(Err(msg))) if probe::over_input_limit(k, &msg) => {
			k.diag(cx, vp, line, Diag::Usage { msg: format!("{msg}").into() });
			let s = st(vp);
			s.status = 1;
			s.stage = Stage::Finish;
			return None;
		},
		Ok(_) => BString::default(),
	};
	if let FrameKind::Cat { capture } = &vp.frames.last().expect("frame").kind {
		capture.append(&text);
	}
	st(vp).stage = Stage::Finish;
	None
}

/// zsh `execcmd` for redirections without a command: without `$NULLCMD`
/// or under `cshnullcmd` it is the error `redirection with no command`;
/// else `:` under `shnullcmd`, `$READNULLCMD` for a lone `<`, `$NULLCMD`
/// otherwise, runs with them. `Some` is that error's flow.
#[inline(never)]
fn null_command(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Unit,
	list: u32,
	line: u32,
) -> Option<Flow> {
	let option = |k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc, opt| {
		state::zsh_option(&mut k.root, cx.store, vp, opt).unwrap_or(false)
	};
	let value = |k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc, name: &[u8]| {
		state::lookup(&k.root, cx.store, vp, name)
			.ok()
			.flatten()
			.and_then(|v| v.as_scalar().map(BString::from))
			.filter(|v| !v.is_empty())
	};
	let lone_read = unit
		.redirs
		.get(list as usize)
		.is_some_and(|rs| matches!(rs.as_slice(), [r] if r.op == RedirKind::In));
	let nullcmd = value(k, cx, vp, b"NULLCMD");
	let word = if nullcmd.is_none() || option(k, cx, vp, ZshOpt::Cshnullcmd) {
		None
	} else if option(k, cx, vp, ZshOpt::Shnullcmd) {
		Some(BString::from(":"))
	} else {
		lone_read
			.then(|| value(k, cx, vp, b"READNULLCMD"))
			.flatten()
			.or(nullcmd)
	};
	if let Some(word) = word {
		st(vp).argv.push(word);
		return None;
	}
	k.diag(cx, vp, line, Diag::Usage { msg: "redirection with no command".into() });
	Some(Flow::Discard(1))
}

/// zsh `magic_assign`: under `KSH_TYPESET` a `name=value` argument of a
/// `BINF_MAGICEQUALS` builtin through the builtin interface (`typeset
/// name=$(…)` with `typeset` disabled as a reserved word) expands like an
/// assignment, unsplit, into `argv`; `false` when `word` is no such
/// argument. `kshtypeset` caches the option for the command. Out of line:
/// zsh units only.
#[inline(never)]
fn zsh_magic_word(
	ex: &mut super::expand::Expander<'_, '_>,
	unit: &Arc<Unit>,
	word: &ir::Word,
	argv: &mut Vec<BString>,
	globs: &mut Vec<(u32, BString)>,
	kshtypeset: &mut Option<bool>,
) -> super::expand::X<bool> {
	let (Some(name), [Part::Zsh(t), ..]) = (argv.first(), &word.parts[..]) else {
		return Ok(false);
	};
	if word.kind != ir::WordKind::Plain {
		return Ok(false);
	}
	let kt = if let Some(kt) = *kshtypeset {
		kt
	} else {
		let kt = state::zsh_option(
			&mut ex.k.root,
			ex.cx.store,
			ex.vp,
			crate::bash::zshopt::ZshOpt::Kshtypeset,
		)?;
		*kshtypeset = Some(kt);
		kt
	};
	if !super::builtins::zsh_args::magic_assign_arg(name, kt, t) {
		return Ok(false);
	}
	let magic = ir::Word { kind: ir::WordKind::DeclArg, ..word.clone() };
	ex.fields_glob(unit, &magic, argv, globs)?;
	Ok(true)
}

/// A zsh assignment statement `name=word`, `name[sub]=word`, `name=(…)`
/// (zsh `addvars`): the value expanded and assigned by zsh's parameter
/// code, array elements through filename generation first. Records an
/// empty slot in the command's values (the loop's progress). `Some` ends
/// the op for now (a park, or a failed assignment abandoning the line).
#[inline(never)]
fn zsh_assign(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Arc<Unit>,
	a: &ir::AssignOp,
	line: u32,
) -> Option<Flow> {
	use super::zsh::subst;
	let record = assign_parks(unit, a);
	// `set -x` shows the value assigned (zsh `addvars`).
	let tracing = xtrace::on(k, cx, vp);
	let mut shown = BString::default();
	let res = expanding(k, vp, cx, Slot::Assigns, record, line, |ex| match a.value {
		AssignVal::Scalar(_) => {
			let out = subst::assign_scalar(ex, unit, a, tracing.then_some(&mut shown))?;
			Ok(out.map(|(out, globs)| (out, globs, false)))
		},
		AssignVal::Array(_) => {
			let mut out = Vec::new();
			let mut globs = Vec::new();
			let kv = subst::assign_elems(ex, unit, a, &mut out, &mut globs)?;
			Ok(Some((out, globs, kv)))
		},
	});
	let mut value = AssignValue::Scalar(shown);
	match res {
		Err(flow) => return Some(flow),
		Ok(None) => {},
		Ok(Some((mut elems, globs, kv))) => {
			if !globs.is_empty() {
				k.clock_stale();
				if let Err(flow) = super::zsh::zglob::expand_globs(k, vp, cx, &mut elems, &globs, line)
				{
					return Some(flow);
				}
			}
			if tracing {
				value = match a.value {
					AssignVal::Scalar(_) if elems.len() <= 1 => {
						AssignValue::Scalar(elems.first().cloned().unwrap_or_default())
					},
					_ => AssignValue::Array(elems.iter().map(|e| (None, false, e.clone())).collect()),
				};
			}
			// The assignment itself logs apart from the elements (whose
			// expansion replays when it parks: zsh/mapfile probes the file
			// system); an assignment statement runs no builtin, so that
			// slot is free.
			if let Err(flow) = expanding(k, vp, cx, Slot::Builtin, false, line, |ex| match a.value {
				AssignVal::Scalar(_) => subst::assign_globbed(ex, unit, a, elems),
				AssignVal::Array(_) => subst::assign_array(ex, unit, a, elems, kv),
			}) {
				return Some(flow);
			}
			scratch(vp).logs[Slot::Builtin as usize].clear();
		},
	}
	scratch(vp).logs[Slot::Assigns as usize].clear();
	let s = st(vp);
	s.assigns.push((a.name.clone(), BString::default()));
	s.values.push((None, value));
	None
}

/// zsh `execcmd`: `$_` is the line's last word once it is expanded (empty
/// without one).
#[inline(never)]
fn zsh_last_arg(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>) {
	let last = st(vp).argv.last().filter(|w| !w.is_empty()).cloned();
	state::store_record(
		&mut k.root,
		cx.store,
		vp,
		KeyBuf::Misc(MiscKey::LastArg),
		last.map(Record::Misc),
	);
}

/// zsh's `noglob` precommand modifier among the leading precommand words
/// (`BINF_NOGLOB`): the command's words skip filename generation. As in
/// `execcmd_exec`'s loop, an enabled function of a word's name is the
/// command unless `builtin` or `command` went just before, and the word
/// after `command` and its options ([`zsh_command_options`]) is the command
/// unless `posixbuiltins`.
fn zsh_noglob(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc, argv: &[BString]) -> bool {
	let mut functions = true;
	let mut at = 0;
	while let Some(w) = argv.get(at) {
		if functions && zsh_function(k, cx, vp, w) {
			return false;
		}
		functions = false;
		at += 1;
		match w.as_slice() {
			b"noglob" if !zsh_noglob_disabled(cx, vp) => return true,
			b"command" => {
				if !state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins).unwrap_or(false)
				{
					return false;
				}
				let rest = &argv[at..];
				let Some((drop, _)) = zsh_command_options(rest) else {
					return false;
				};
				at += (0..rest.len())
					.find(|i| !drop.contains(i))
					.unwrap_or(rest.len());
			},
			b"builtin" => {},
			b"-" | b"nocorrect" | b"exec" => functions = true,
			_ => return false,
		}
	}
	false
}

/// Whether `disable` turned the builtin `noglob` off: then it is no
/// precommand modifier but a command word (zsh `execcmd_exec` finds
/// modifiers in the enabled builtins, exec.c:2978).
fn zsh_noglob_disabled(cx: &mut Cx<'_>, vp: &Vproc) -> bool {
	matches!(
		state::record(cx.store, vp, Key::Misc(MiscKey::DisabledBuiltins)),
		Ok(Some(Record::Words(w))) if w.iter().any(|w| w == b"noglob")
	)
}

/// A zsh precommand modifier that drops out of the words: `-`,
/// `nocorrect`, and `noglob` unless disabled.
fn zsh_dropped_modifier(cx: &mut Cx<'_>, vp: &Vproc, w: &[u8]) -> bool {
	match w {
		b"-" | b"nocorrect" => true,
		b"noglob" => !zsh_noglob_disabled(cx, vp),
		_ => false,
	}
}

/// zsh `execcmd_exec`'s precommand loop: how many leading words are
/// `exec` (after `-`, `nocorrect` or `noglob`) and its options, `-a NAME`
/// included; they are not subject to filename generation. 0 for any
/// other command.
fn zsh_exec_words(cx: &mut Cx<'_>, vp: &Vproc, argv: &[BString]) -> usize {
	let Some(mut i) = argv
		.iter()
		.position(|w| !zsh_dropped_modifier(cx, vp, w))
		.filter(|&i| argv[i].as_slice() == b"exec")
	else {
		return 0;
	};
	i += 1;
	while let Some(w) = argv.get(i) {
		if w.as_slice() == b"--" {
			return i + 1;
		}
		if w.len() < 2 || w[0] != b'-' {
			break;
		}
		// `-a NAME` or `-aNAME`: the name ends the cluster.
		if let Some(p) = w.iter().skip(1).position(|&c| c == b'a')
			&& p + 2 == w.len()
		{
			i += 1;
		}
		i += 1;
	}
	i
}

/// zsh `execute` under `pathdirs`: a command name with a slash that is not
/// absolute and not `./…` or `../…` is also looked for in each `PATH`
/// directory when it does not run as it stands.
#[inline(never)]
fn zsh_path_dirs(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc, name: &[u8]) -> bool {
	!name.starts_with(b"/")
		&& !name.starts_with(b"./")
		&& !name.starts_with(b"../")
		&& state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Pathdirs).unwrap_or(false)
}

/// zsh's precommand modifiers before the command name (`execcmd`'s
/// `BINF_PREFIX` loop): `-` runs the command with `-` before its `argv[0]`
/// (`BINF_DASH`); `noglob` and `nocorrect` drop out (`noglob` acted on the
/// glob stage already), unless an enabled function has the name.
/// `builtin`, `command` and `exec` resolve as builtins.
#[inline(never)]
fn zsh_precommands(k: &Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) {
	while current_argv(vp).len() > 1 {
		let word = &current_argv(vp)[0];
		if !zsh_dropped_modifier(cx, vp, word) || zsh_function(k, cx, vp, word) {
			break;
		}
		let s = st(vp);
		if s.argv[0].as_slice() == b"-" {
			s.exec_as.get_or_insert_with(Box::default).login = true;
		}
		s.argv.remove(0);
		shift_arrayref(&mut s.arrayref);
	}
}

/// zsh `execcmd`'s `AUTO_RESUME`: a command of one word that starts the
/// text of a job runs `fg WORD`.
fn zsh_autoresume(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) {
	if current_argv(vp).len() != 1
		|| !state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Autoresume).unwrap_or(false)
		|| super::builtins::zsh_jobs::findjobnam(vp, &current_argv(vp)[0]).is_none()
	{
		return;
	}
	let s = st(vp);
	s.argv.insert(0, BString::from("fg"));
	for i in &mut s.arrayref {
		*i += 1;
	}
}

/// Whether zsh's `disable -f` turned function `name` off.
#[inline(never)]
fn zsh_disabled(store: &mut dyn StateStore, vp: &Vproc, name: &[u8]) -> bool {
	matches!(
		state::record(store, vp, Key::Misc(MiscKey::ZshDisabledFuncs)),
		Ok(Some(Record::Words(names))) if names.iter().any(|n| n.as_slice() == name)
	)
}

/// `command`/`builtin` dropped `argv[0]`: the array-reference indexes
/// move down with the words.
fn shift_arrayref(arrayref: &mut Vec<u32>) {
	arrayref.retain_mut(|i| {
		let keep = *i > 0;
		*i = i.saturating_sub(1);
		keep
	});
}

/// `command` dropped the word at `at`: the array-reference indexes after it
/// move down with the words.
fn remove_word(argv: &mut Vec<BString>, arrayref: &mut Vec<u32>, at: usize) {
	argv.remove(at);
	let at = at as u32;
	arrayref.retain_mut(|i| {
		let keep = *i != at;
		if *i > at {
			*i -= 1;
		}
		keep
	});
}

/// bash's `W_ARRAYREF` (`fix_arrayref_words`): the word is written as an
/// array reference, `name[` in its leading unquoted text and `]` ending
/// its trailing unquoted text (`d[$k]`, `d["$k"]`, not `"d[$k]"`).
fn is_arrayref(word: &ir::Word) -> bool {
	let (Some(Part::Lit(first)), Some(Part::Lit(last))) = (word.parts.first(), word.parts.last())
	else {
		return false;
	};
	let name = first
		.iter()
		.take_while(|&&c| c == b'_' || c.is_ascii_alphanumeric())
		.count();
	name > 0 && !first[0].is_ascii_digit() && first.get(name) == Some(&b'[') && last.ends_with(b"]")
}

/// `set -x`: one line per assignment, then the words.
fn trace(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Unit,
	assigns: &[ir::AssignOp],
	line: u32,
) {
	let utf8 = xtrace::utf8(k, cx, vp);
	let mut lines = Vec::new();
	let s = st(vp);
	// The prefix assignments, then the `set -k` words.
	for (i, ((name, _), (index, value))) in s.assigns.iter().zip(&s.values).enumerate() {
		// A skipped (readonly) prefix assignment.
		if index.as_ref().is_some_and(|i| i.is_empty()) {
			continue;
		}
		let mut body = Vec::new();
		let append = assigns.get(i).is_some_and(|a| a.append);
		// bash traces a compound value as the parser kept it: the
		// elements as written, `$'…'` already single-quoted
		// (`metas=(\| ' ' '<TAB>')`, `n=($@)`).
		if let Some(AssignVal::Array(elems)) = assigns.get(i).map(|a| &a.value) {
			body.extend_from_slice(name);
			body.extend_from_slice(if append { b"+=(" } else { b"=(" });
			for (j, e) in elems.iter().enumerate() {
				if j > 0 {
					body.push(b' ');
				}
				if let Some(key) = e.key {
					body.push(b'[');
					body.extend_from_slice(&parsed_source(exec::word_source(unit, key)));
					body.extend_from_slice(if e.append { b"]+=" } else { b"]=" });
				}
				body.extend_from_slice(&parsed_source(exec::word_source(unit, e.value)));
			}
			body.push(b')');
			lines.push(body);
			continue;
		}
		let index = index.as_ref().map(|i| i.as_slice());
		xtrace::push_assign(&mut body, name, index, append, value, utf8);
		lines.push(body);
	}
	if !s.argv.is_empty() {
		let mut body = Vec::new();
		xtrace::push_words(&mut body, &s.argv, utf8);
		lines.push(body);
	}
	for body in lines {
		xtrace::emit(k, cx, vp, line, &body);
	}
}

/// zsh's `set -x` of a simple command (`addvars`, then `execbuiltin`,
/// `execshfunc` or `makecline`): `PS4`, the assignments as `name=value `
/// (an array as `name=( a b ) `); then the words, after another `PS4` for
/// a builtin or a function (which trace themselves), on the same line for
/// an external command. An external's words alone have no `PS4` when an
/// assignment was traced since the command began (zsh's `doneps4`: the
/// code of a glob qualifier or a math function). Words through
/// `quotedzputs`, the precommand modifiers left out; a typeset-family
/// builtin shows its assignment arguments as `name=value` and
/// `name=( a b )`.
fn trace_zsh(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Unit,
	assigns: &[ir::AssignOp],
	line: u32,
) {
	let q = xtrace::ZshQuote::of(k, cx, vp);
	let mut out = xtrace::ps4(k, cx, vp, line);
	let s = st(vp);
	for (i, (index, value)) in s.values.iter().enumerate() {
		// A skipped (readonly) prefix assignment, `set -k` words.
		let Some(a) = assigns.get(i) else {
			break;
		};
		if index.as_ref().is_some_and(|i| i.is_empty()) {
			continue;
		}
		out.extend_from_slice(&a.name);
		if let Some(w) = a.index {
			out.push(b'[');
			out.extend_from_slice(exec::word_source(unit, w));
			out.push(b']');
		}
		out.extend_from_slice(if a.append { b"+=" } else { b"=" });
		match value {
			AssignValue::Scalar(v) => q.push(&mut out, v),
			AssignValue::Array(items) => {
				out.extend_from_slice(b"( ");
				for (_, _, v) in items {
					q.push(&mut out, v);
					out.push(b' ');
				}
				out.push(b')');
			},
		}
		out.push(b' ');
	}
	let argv = s.argv.clone();
	let compound = s.compound.clone();
	let prefixed = !s.values.is_empty();
	if prefixed {
		vp.zsh_state().doneps4 = true;
	}
	if argv.is_empty() {
		// No command (exec.c:3313): a newline after what `addvars` traced,
		// with no `PS4` of its own.
		if !prefixed {
			out.clear();
		}
		out.push(b'\n');
		xtrace::write(k, cx, vp, out);
		return;
	}
	// zsh `execcmd`'s precommand modifiers are not shown.
	let mut first = 0;
	while let Some(w) = argv.get(first) {
		let next_is_option = argv.get(first + 1).is_some_and(|n| n.starts_with(b"-"));
		match w.as_slice() {
			b"-" | b"nocorrect" | b"builtin" => first += 1,
			b"noglob" if !zsh_noglob_disabled(cx, vp) => first += 1,
			b"command" | b"exec" if !next_is_option => first += 1,
			_ => break,
		}
	}
	let words = &argv[first..];
	let Some(name) = words.first() else {
		// `exec` with redirections and no command (`nullexec` 1,
		// exec.c:3893): only what `addvars` traced, with no newline.
		if prefixed {
			xtrace::write(k, cx, vp, out);
		}
		return;
	};
	// Assignment arguments only when the typeset word was the command
	// itself (a reserved word, not after `builtin`).
	let decl = first == 0
		&& matches!(
			name.as_slice(),
			b"typeset"
				| b"declare"
				| b"local"
				| b"export"
				| b"readonly"
				| b"integer"
				| b"float"
				| b"private"
		);
	let callable = IntrinsicId::from_name(name).is_some()
		|| state::record(cx.store, vp, Key::Func(BStr::new(name))).is_ok_and(|r| r.is_some());
	if prefixed && callable {
		out.extend_from_slice(&xtrace::ps4(k, cx, vp, line));
	} else if !prefixed && !callable && vp.zsh.as_deref().is_some_and(|z| z.doneps4) {
		out.clear();
	}
	for (i, w) in words.iter().enumerate() {
		if i > 0 {
			out.push(b' ');
		}
		let eq = w.iter().position(|&c| c == b'=');
		match eq {
			Some(eq) if decl && i > 0 && eq > 0 && decl_name(&w[..eq]) => {
				out.extend_from_slice(&w[..=eq]);
				let v = &w[eq + 1..];
				if compound.contains(&(i as u32)) && v.starts_with(b"(") && v.ends_with(b")") {
					out.push(b'(');
					let elems = builtins::parse_compound(&v[1..v.len() - 1]);
					let kv = elems.iter().any(|(k, ..)| k.is_some());
					for (key, _, v) in elems {
						if let Some(key) = key.filter(|_| kv) {
							out.push(b'[');
							q.push(&mut out, &key);
							out.extend_from_slice(b"]=");
						} else {
							out.push(b' ');
						}
						q.push(&mut out, &v);
					}
					out.extend_from_slice(b" )");
				} else {
					q.push(&mut out, v);
				}
			},
			_ => q.push(&mut out, w),
		}
	}
	out.push(b'\n');
	xtrace::write(k, cx, vp, out);
}

/// A typeset assignment argument's name: an identifier, with a subscript
/// (`a[1]=x`).
fn decl_name(name: &[u8]) -> bool {
	let id = name
		.iter()
		.take_while(|&&c| c == b'_' || c.is_ascii_alphanumeric())
		.count();
	id > 0 && (id == name.len() || (name[id] == b'[' && name.ends_with(b"]")))
}

/// A compound element's source text as bash's parser keeps it: each
/// unquoted `$'…'` decoded and single-quoted (`$'\t'` → `'<TAB>'`); the
/// rest as written.
fn parsed_source(src: &[u8]) -> Vec<u8> {
	let mut out = Vec::with_capacity(src.len());
	let mut i = 0;
	while i < src.len() {
		match src[i] {
			b'\\' => {
				let end = (i + 2).min(src.len());
				out.extend_from_slice(&src[i..end]);
				i = end;
			},
			b'\'' => {
				let end = src[i + 1..]
					.iter()
					.position(|&c| c == b'\'')
					.map_or(src.len(), |p| i + p + 2);
				out.extend_from_slice(&src[i..end]);
				i = end;
			},
			b'"' => {
				let mut j = i + 1;
				while j < src.len() && src[j] != b'"' {
					j += if src[j] == b'\\' { 2 } else { 1 };
				}
				let end = (j + 1).min(src.len());
				out.extend_from_slice(&src[i..end]);
				i = end;
			},
			b'$' if src.get(i + 1) == Some(&b'\'') => {
				let mut j = i + 2;
				while j < src.len() && src[j] != b'\'' {
					j += if src[j] == b'\\' { 2 } else { 1 };
				}
				let body = &src[i + 2..j.min(src.len())];
				out.extend_from_slice(&super::quote::sh_single_quote(&ir::ansi_c(body)));
				i = (j + 1).min(src.len());
			},
			c => {
				out.push(c);
				i += 1;
			},
		}
	}
	out
}

/// A declaration argument with a compound value (`local -a f=(*)`) before
/// pathname expansion of its elements: its argv index, the text before
/// `(`, the elements and their patterns.
struct DeclArg {
	at:     u32,
	prefix: Vec<u8>,
	elems:  Vec<CompoundElem>,
	globs:  Vec<(u32, BString)>,
}

fn assign_parks(unit: &Unit, a: &ir::AssignOp) -> bool {
	let word = |w: u32| unit.words[w as usize].parks;
	a.index.is_some_and(word)
		|| match &a.value {
			AssignVal::Scalar(w) => word(*w),
			AssignVal::Array(elems) => elems
				.iter()
				.any(|e| e.key.is_some_and(word) || word(e.value)),
		}
}

/// Whether a bash assignment's expansion keeps a replay log: it may run a
/// command or wait ([`assign_parks`]), or an element of its compound value
/// may glob, whose walk can give the turn back or wait and so run the
/// expansion again. bash does no pathname expansion in a scalar value.
fn assign_records(unit: &Unit, a: &ir::AssignOp) -> bool {
	assign_parks(unit, a)
		|| matches!(&a.value, AssignVal::Array(elems)
			if elems.iter().any(|e| e.key.is_none() && unit.may_glob(e.value)))
}

/// A shell assignment (`NAME=value` without a command), including the
/// `BASH_ALIASES[name]=value` alias form.
fn assign_now(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	name: &[u8],
	index: Option<&[u8]>,
	append: bool,
	value: AssignValue,
) -> Result<(), Diag> {
	if name == b"BASH_ALIASES"
		&& let (Some(alias), AssignValue::Scalar(text)) = (index, &value)
	{
		if !builtins::legal_alias_name(alias) {
			return Err(Diag::InvalidAlias { name: alias.into() });
		}
		state::store_record(
			&mut k.root,
			cx.store,
			vp,
			KeyBuf::Alias(alias.into()),
			Some(Record::Alias(text.clone())),
		);
		return Ok(());
	}
	builtins::set_value(k, cx, vp, Lhs { name, index, append }, value, Level::Dynamic)
}

/// The host's resolution of `name` with this shell's builtin table applied:
/// a builtin `enable -n` disabled is not found, a loaded one (`enable -f`)
/// is a builtin.
fn resolve(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	name: &[u8],
	mode: crate::bash::ids::ModeId,
	rctx: ResolveCtx,
) -> Result<Resolved, StoreError> {
	let resolved = cx.host.resolve(BStr::new(name), mode, rctx);
	let host = match resolved {
		Resolved::Intrinsic(id) => Some(id),
		_ => None,
	};
	Ok(match builtins::misc::usable(k, cx.store, vp, name, host)? {
		Some(id) => Resolved::Intrinsic(id),
		None if host.is_some() => Resolved::NotFound,
		None => resolved,
	})
}

/// A builtin about to run as the command a fork was made for (an async
/// command, a pipeline stage): bash's fork sets its catcher once the
/// command's redirections are made, before the builtin runs
/// (`execute_subshell_builtin_or_function`), so a fatal error the builtin
/// meets (`eval 'echo ${x:?}' &`) ends only the fork, with the failure
/// status. A function gets none: its body's fatal errors reach what the
/// fork's words and redirections reach ([`super::proc::Fork::entry`]).
const fn catch_builtin(vp: &mut Vproc) {
	if vp.frames.len() == 1 && vp.fork().at_entry() {
		vp.set_fork(super::proc::Fork::CHILD);
	}
}

/// [`super::redir::forget_var_fds`] for a simple command whose temporary
/// scope went back at `scoped` after its redirections: they assigned their
/// `{var}`s with that scope hidden (bash's `expanding_redir`), so the old
/// values go back with it hidden again, not into it.
fn forget_var_fds(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, scoped: Option<usize>) {
	let Some(at) = scoped else {
		super::redir::forget_var_fds(k, vp, cx);
		return;
	};
	let scope = state::pop_scope(&mut k.root, cx.store, vp);
	super::redir::forget_var_fds(k, vp, cx);
	if let Some(scope) = scope {
		state::insert_scope(&mut k.root, cx.store, vp, at, scope);
	}
}

/// Whether bash runs the simple command on top of `vp` (its words
/// expanded, its name not yet looked up) in a fork that makes its
/// redirections itself (`execute_disk_command`): a name that is not a
/// function or a builtin (an external, one not found), also behind
/// `command`. Read only: [`lookup`] still resolves it.
pub(super) fn forks_for(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> bool {
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		return false;
	}
	let mode = exec::mode_of(vp);
	let posix =
		state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix).unwrap_or(false);
	let argv = current_argv(vp);
	let mut at = 0;
	let mut via = Via::Plain;
	while let Some(name) = argv.get(at) {
		let has_slash = names_path(k, name);
		let rctx = ResolveCtx { has_slash, via };
		let Ok(resolved) = resolve(k, cx, vp, name, mode, rctx) else {
			return false;
		};
		let special =
			posix && !has_slash && matches!(resolved, Resolved::Intrinsic(id) if is_special(id));
		// Outside posix mode a function name may contain a slash. A host
		// command that comes before functions skips them, as [`lookup`] does.
		if via == Via::Plain
			&& (!has_slash || !posix)
			&& !special
			&& (has_slash || !cx.host.preempts_functions(BStr::new(name)))
			&& matches!(
				state::record(cx.store, vp, Key::Func(BStr::new(name))),
				Ok(Some(Record::Func { .. }))
			) {
			return false;
		}
		match resolved {
			// `command NAME`: NAME, never a function.
			Resolved::Intrinsic(IntrinsicId::Command) => {
				at += 1;
				while argv
					.get(at)
					.is_some_and(|a| matches!(a.as_slice(), b"-p" | b"--"))
				{
					at += 1;
				}
				if argv.get(at).is_none_or(|a| a.starts_with(b"-")) {
					return false;
				}
				via = Via::Command;
			},
			Resolved::Intrinsic(_) => return false,
			_ => return true,
		}
	}
	false
}

/// What zsh `execcmd_exec`'s precommand loop finds in the words on top of
/// `vp` ([`zsh_prefix_scan`]).
enum PrefixEnd {
	/// A command to look up as usual, or a word the loop cannot read before
	/// filename generation.
	Run,
	/// `builtin NAME` where `NAME` is no enabled builtin.
	NoSuchBuiltin(BString),
	/// `exec` with a bad option or no word after its options: zsh's
	/// `zerr` (exec.c:3124, 3151, 3169), status 1 and the line aborts.
	ExecError(String),
	/// `exec NAME` under `restricted` (exec.c:3321): `exec: NAME:
	/// restricted`, status 1, and the line aborts, before the redirections
	/// and the assignments are expanded.
	Restricted(BString),
	/// Every word is a precommand modifier; the index of the first `exec`
	/// among them, and whether the last is `command` (with its options),
	/// which zsh keeps in `cflags` as `BINF_COMMAND` until the next
	/// modifier clears it.
	Empty { exec: Option<usize>, command: bool },
}

/// zsh `execcmd_exec`'s precommand loop (exec.c:2951-3199, 3344-3366) over
/// the words on top of `vp`, as far as the first word filename generation
/// has yet to expand: an enabled function comes first unless `builtin` or
/// `command` went just before; `builtin`, `command` (with its options:
/// [`zsh_command_options`]), `exec` (with its options), `noglob` and `-`
/// are precommand modifiers, and each clears what `builtin` or `command`
/// set; the word after `command` and its options is [`lookup`]'s unless
/// `posixbuiltins`, which goes on with the loop (exec.c:3195); under
/// `posixbuiltins` `exec` runs no builtin or function. Read only, as
/// [`forks_for`].
#[inline(never)]
fn zsh_prefix_scan(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> PrefixEnd {
	let Some(e) = current_exec(vp).filter(|e| e.target.is_none() && !e.argv.is_empty()) else {
		return PrefixEnd::Run;
	};
	let posixbuiltins =
		state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins).unwrap_or(false);
	let mode = exec::mode_of(vp);
	let argv = &e.argv;
	let pending = |at: usize| e.globs.iter().any(|(g, _)| *g as usize == at);
	let (mut builtin, mut command, mut exec_at) = (false, false, None);
	let mut at = 0;
	while let Some(word) = argv.get(at) {
		if pending(at) {
			return PrefixEnd::Run;
		}
		if (posixbuiltins && exec_at.is_some())
			|| (!builtin && !command && zsh_function(k, cx, vp, word))
		{
			return zsh_exec_run(k, cx, vp, exec_at, word);
		}
		let id = match word.as_slice() {
			b"-" => None,
			b"noglob" if !zsh_noglob_disabled(cx, vp) => None,
			_ => {
				let rctx = ResolveCtx { has_slash: names_path(k, word), via: Via::Builtin };
				match resolve(k, cx, vp, word, mode, rctx) {
					Ok(Resolved::Intrinsic(
						id @ (IntrinsicId::Builtin | IntrinsicId::Command | IntrinsicId::Exec),
					)) => Some(id),
					Ok(Resolved::Intrinsic(_)) => return zsh_exec_run(k, cx, vp, exec_at, word),
					Err(_) => return PrefixEnd::Run,
					Ok(_) if builtin => return PrefixEnd::NoSuchBuiltin(word.clone()),
					Ok(_) => return zsh_exec_run(k, cx, vp, exec_at, word),
				}
			},
		};
		at += 1;
		builtin = id == Some(IntrinsicId::Builtin);
		command = id == Some(IntrinsicId::Command);
		if command {
			// The options are read before filename generation: a word
			// still to expand among them is the lookup's.
			let rest = &argv[at..];
			let Some((drop, _)) = zsh_command_options(rest) else {
				// `-v` or `-V`: `whence`'s.
				return PrefixEnd::Run;
			};
			let Some(name) = (0..rest.len()).find(|i| !drop.contains(i)) else {
				// Options alone: no command (exec.c:3253, 3285).
				break;
			};
			if (0..name).any(|i| pending(at + i)) {
				return PrefixEnd::Run;
			}
			if !posixbuiltins {
				if pending(at + name) {
					return PrefixEnd::Run;
				}
				return zsh_exec_run(k, cx, vp, exec_at, &rest[name]);
			}
			at += name;
		}
		if id == Some(IntrinsicId::Exec) {
			exec_at.get_or_insert(at - 1);
			// `exec`'s options (exec.c:3116-3180): `-c`, `-l`, `-a NAME` or
			// `-aNAME`, `--`; each needs a word after it.
			while let Some(w) = argv.get(at).filter(|w| w.len() >= 2 && w[0] == b'-') {
				if pending(at) {
					return PrefixEnd::Run;
				}
				at += 1;
				if at >= argv.len() {
					return PrefixEnd::ExecError("exec requires a command to execute".into());
				}
				if w.as_slice() == b"--" {
					break;
				}
				for (n, &c) in w.iter().enumerate().skip(1) {
					match c {
						b'a' => {
							if n + 1 == w.len() {
								at += 1;
								if at >= argv.len() {
									let msg = "exec flag -a requires a parameter";
									return PrefixEnd::ExecError(msg.into());
								}
							}
							break;
						},
						b'c' | b'l' => {},
						_ => {
							let msg = format!("unknown exec flag -{}", char::from(c));
							return PrefixEnd::ExecError(msg);
						},
					}
				}
			}
		}
	}
	PrefixEnd::Empty { exec: exec_at, command }
}

/// The command word `word` the precommand loop ends at: under `restricted`
/// one that `exec` runs is refused there (exec.c:3321), else it runs.
fn zsh_exec_run(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	exec_at: Option<usize>,
	word: &BString,
) -> PrefixEnd {
	if exec_at.is_some()
		&& state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Restricted).unwrap_or(false)
	{
		return PrefixEnd::Restricted(word.clone());
	}
	PrefixEnd::Run
}

/// [`zsh_prefix_scan`] for [`expand`], before filename generation and again
/// after it (zsh generates the command word's file names before it looks it
/// up), in both cases before the redirections and the prefix assignments:
/// `builtin NAME` with no builtin `NAME` is `no such builtin`, status 1;
/// a bad `exec` option is an error ([`PrefixEnd::ExecError`]); words that
/// are all precommand modifiers are no command: with redirections
/// `redirection with no command`, an error (zsh tests `BINF_PREFIX` before
/// `$NULLCMD`), unless there are prefix assignments, which make it a null
/// command, or `exec`, which takes the redirections itself (the modifiers
/// after it name no command); else, after `command`, nothing runs and
/// status 0 with no prefix assignment made (exec.c:3285); else nothing
/// runs, as for an empty command (the prefix assignments stay). `Err`
/// holds what [`expand`] returns.
#[inline(never)]
fn zsh_prefix_check(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	op: Op,
	line: u32,
	redirs: bool,
	assigns: bool,
) -> Result<(), Option<Flow>> {
	match zsh_prefix_scan(k, cx, vp) {
		PrefixEnd::Run => Ok(()),
		PrefixEnd::NoSuchBuiltin(name) => {
			no_such_builtin(k, vp, cx, op, name);
			exec::zsh_stage_ran_nothing(vp);
			Err(None)
		},
		PrefixEnd::ExecError(msg) => {
			k.diag(cx, vp, line, Diag::Usage { msg: msg.into() });
			Err(Some(Flow::Discard(1)))
		},
		PrefixEnd::Restricted(name) => {
			let msg = format!("{}: restricted", bstr::BStr::new(&name)).into();
			k.diag(cx, vp, line, Diag::Usage { msg }.by("exec"));
			Err(Some(Flow::Discard(1)))
		},
		PrefixEnd::Empty { exec: Some(at), .. } if redirs => {
			let s = st(vp);
			s.argv.truncate(at + 1);
			s.arrayref.retain(|&i| i as usize <= at);
			Ok(())
		},
		PrefixEnd::Empty { .. } if redirs && !assigns => {
			k.diag(cx, vp, line, Diag::Usage { msg: "redirection with no command".into() });
			Err(Some(Flow::Discard(1)))
		},
		PrefixEnd::Empty { command: true, .. } if !redirs => {
			exec::zsh_stage_ran_nothing(vp);
			let s = st(vp);
			s.status = 0;
			s.stage = Stage::Finish;
			Err(None)
		},
		PrefixEnd::Empty { .. } => {
			let s = st(vp);
			s.argv.clear();
			s.arrayref.clear();
			s.exec_as = None;
			Ok(())
		},
	}
}

/// zsh `execcmd_exec` reading the options of `command` (exec.c:3012-3097)
/// in `rest`, the words after it: a run of clusters of `p`, `v` and `V`
/// with a `v` or `V` is `whence`'s (`None`: the `command` builtin runs);
/// else the indexes of the words dropped before the name (the last cluster
/// with a `p`, and a `--` that ended the run) and whether a `p` came. The
/// run ends at `-` alone, at `--`, at a word without a leading `-`, or at a
/// cluster with another letter, which cancels it: `command -x ls` runs `-x`.
fn zsh_command_options(rest: &[BString]) -> Option<(Vec<usize>, bool)> {
	let (mut p_at, mut whence, mut at) = (None, false, 0);
	while let Some(w) = rest.get(at) {
		if w.len() < 2 || w[0] != b'-' || w.as_slice() == b"--" {
			break;
		}
		if !w[1..].iter().all(|c| matches!(c, b'p' | b'v' | b'V')) {
			(p_at, whence) = (None, false);
			break;
		}
		if w[1..].contains(&b'p') {
			p_at = Some(at);
		}
		whence |= w[1..].iter().any(|c| matches!(c, b'v' | b'V'));
		at += 1;
	}
	if whence {
		return None;
	}
	let mut drop: Vec<usize> = p_at.into_iter().collect();
	if rest.get(at).is_some_and(|w| w.as_slice() == b"--") {
		drop.push(at);
	}
	Some((drop, p_at.is_some()))
}

/// Where zsh generates the file names of a command's words
/// ([`zsh_glob_in_child`]).
#[derive(Clone, Copy, PartialEq, Eq)]
enum GlobSite {
	/// In the shell.
	Shell,
	/// In the child forked for an external command.
	Child,
	/// The command word at this index first, in the shell.
	Word(usize),
}

/// zsh `execcmd_exec` forks for an external command before it generates
/// file names (exec.c:3570, 3611), so an error there is the child's: it
/// prints it and exits 1, and the shell goes on. Whether the words `argv`
/// (the ones in `globs` not generated yet) name such a command as the
/// precommand loop reads them: a word no enabled function (after `builtin`
/// or `command` none is looked for) and no builtin names, reached through
/// `-`, `noglob`, `nocorrect`, `builtin`, or `command` and its options
/// (whatever follows it is external unless `posixbuiltins`). Not `exec`'s
/// command (no fork). A command word filename generation has yet to
/// expand is [`GlobSite::Word`]: the shell does that one first
/// (exec.c:3237), then asks again.
fn zsh_glob_in_child(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	argv: &[BString],
	globs: &[(u32, BString)],
) -> GlobSite {
	let posixbuiltins =
		state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins).unwrap_or(false);
	let mode = exec::mode_of(vp);
	let (mut builtin, mut command) = (false, false);
	let mut at = 0;
	while let Some(word) = argv.get(at) {
		if globs.iter().any(|(g, _)| *g as usize == at) {
			return GlobSite::Word(at);
		}
		if command && !posixbuiltins {
			return GlobSite::Child;
		}
		if !builtin && !command && zsh_function(k, cx, vp, word) {
			return GlobSite::Shell;
		}
		if zsh_dropped_modifier(cx, vp, word) {
			(builtin, command) = (false, false);
			at += 1;
			continue;
		}
		let rctx = ResolveCtx { has_slash: names_path(k, word), via: Via::Plain };
		match resolve(k, cx, vp, word, mode, rctx) {
			Ok(Resolved::Intrinsic(IntrinsicId::Builtin)) => (builtin, command) = (true, false),
			Ok(Resolved::Intrinsic(IntrinsicId::Command)) => {
				let Some((drop, _)) = zsh_command_options(&argv[at + 1..]) else {
					return GlobSite::Shell;
				};
				// The name: the first word the options leave.
				let Some(name) = (0..argv.len() - at - 1).find(|i| !drop.contains(i)) else {
					return GlobSite::Shell;
				};
				at += name;
				(builtin, command) = (false, true);
			},
			Ok(Resolved::Intrinsic(_)) | Err(_) => return GlobSite::Shell,
			Ok(_) if builtin => return GlobSite::Shell,
			Ok(_) => return GlobSite::Child,
		}
		at += 1;
	}
	GlobSite::Shell
}

/// zsh `execcmd_exec` generates the command word in the shell before it
/// decides whether to fork (exec.c:3237), as often as the precommand loop
/// reaches a word still to generate ([`GlobSite::Word`]): an error there is
/// the shell's. Each step's words are kept in the command's state, so a
/// park repeats only the step it parked in. `Some` ends the op for now.
fn zsh_glob_command_words(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	line: u32,
) -> Option<Flow> {
	loop {
		let globs = std::mem::take(&mut st(vp).globs);
		let mut argv = std::mem::take(&mut st(vp).argv);
		let site = if globs.is_empty()
			|| zsh_exec_words(cx, vp, &argv) != 0
			|| zsh_noglob(k, cx, vp, &argv)
		{
			GlobSite::Shell
		} else {
			zsh_glob_in_child(k, cx, vp, &argv, &globs)
		};
		let GlobSite::Word(at) = site else {
			let s = st(vp);
			s.argv = argv;
			s.globs = globs;
			return None;
		};
		let head: Vec<_> = globs
			.iter()
			.filter(|(i, _)| *i as usize == at)
			.cloned()
			.collect();
		let before = argv.len();
		let res = super::zsh::zglob::expand_globs(k, vp, cx, &mut argv, &head, line);
		let after = argv.len();
		let s = st(vp);
		s.argv = argv;
		if let Err(flow) = res {
			s.globs = globs;
			return Some(flow);
		}
		// The words after it moved by what it became.
		s.globs = globs
			.into_iter()
			.filter(|(i, _)| *i as usize != at)
			.map(|(i, g)| {
				let i = i as usize;
				let i = if i > at {
					(i + after).saturating_sub(before)
				} else {
					i
				};
				(u32::try_from(i).unwrap_or(u32::MAX), g)
			})
			.collect();
	}
}

/// Whether filename generation of the command on top of `vp` is under way:
/// a park or a qualifier's code came back to it.
fn zsh_glob_walking(vp: &mut Vproc) -> bool {
	scratch(vp)
		.io
		.as_ref()
		.and_then(|io| io.zsh.as_ref())
		.is_some_and(|z| z.zglob.is_some())
}

/// Whether the external command on top of `vp`, whose words filename
/// generation has yet to expand ([`GlobSite::Child`]), goes on in a child
/// forked now ([`zsh_glob_fork`]): a word may run shell code
/// ([`super::zsh::zglob::may_run_code`]), and `vp` is not already the
/// process that runs it (that child, a fork made for it alone, or the
/// shell when zsh runs the command in place of itself with no fork, its
/// fake `exec`: [`super::killed::in_place`], exec.c:3570-3573).
fn zsh_glob_forks(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	op: Op,
	globs: &[(u32, BString)],
) -> bool {
	st(vp).control.is_none()
		&& !(vp.frames.len() == 1 && vp.fork().at_entry())
		&& globs
			.iter()
			.any(|(_, pattern)| super::zsh::zglob::may_run_code(pattern))
		&& !super::killed::in_place(k, cx, vp, op)
}

/// zsh `execcmd_exec` forks for an external before it generates file
/// names (exec.c:3570-3613): a glob qualifier's shell code runs in that
/// child, so what it sets, a `cd` or an `exit` stays there. The command on
/// top of `vp` goes on in a child that starts at its op with its state (the
/// words expanded, file names still to generate) and runs it as `exec`
/// does ([`Transfer::Exec`]): file names, prefix assignments,
/// redirections, the program, then it exits with the command's status.
/// The shell waits for it and takes that status.
#[cold]
#[inline(never)]
fn zsh_glob_fork(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Arc<Unit>,
	line: u32,
) -> Flow {
	if let Some(flow) = exec::fork_failed(k, vp, cx, 1, line) {
		return flow;
	}
	let entry = vp.frames.last().map_or(0, |f| f.pc);
	let mut state = Box::new(st(vp).clone());
	state.control = Some(Transfer::Exec);
	// What the shell queued is the shell's to write.
	state.writes.clear();
	let mut child = vp.child(k, cx.store, Arc::clone(unit), entry, vp.fds.clone());
	state.tag.vpid = child.vpid;
	child.outer_loops = exec::fork_loops(vp, true);
	exec::zsh_subshell_traps(k, cx, &mut child, false);
	if let Some(f) = child.frames.last_mut() {
		let mut sc = Box::<Scratch>::default();
		sc.exec = Some(state);
		f.scratch = Some(sc);
	}
	let vpid = child.vpid;
	k.emit_op(cx, vp, 0, EventData::Subshell { child: vpid, script_file: false });
	k.spawned.push(Box::new(child));
	let s = st(vp);
	s.wait_for = vec![vpid];
	s.waiting = Some(Awaited::Jobs { force: true });
	s.stage = Stage::Await;
	Flow::Block(WaitKey::Proc(vpid))
}

/// Whether `name` is a function zsh's `shfunctab` finds for a command word:
/// defined and not turned off by `disable -f` (a host command that comes
/// before functions aside).
fn zsh_function(k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc, name: &[u8]) -> bool {
	(names_path(k, name) || !cx.host.preempts_functions(BStr::new(name)))
		&& matches!(
			state::record(cx.store, vp, Key::Func(BStr::new(name))),
			Ok(Some(Record::Func { .. }))
		)
		&& !zsh_disabled(cx.store, vp, name)
}

/// zsh `execcmd_exec`'s `no such builtin: NAME` (status 1) for the word
/// after `builtin`; bash's `builtin` names itself: `NAME: not a shell
/// builtin`.
fn no_such_builtin(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, op: Op, name: BString) {
	let line = line_of(vp, op.node);
	let d = if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		Diag::Warning { msg: format!("no such builtin: {}", bstr::BStr::new(&name)).into() }
	} else {
		Diag::NotABuiltin { name }.by("builtin")
	};
	k.diag(cx, vp, line, d);
	let s = st(vp);
	s.status = 1;
	s.stage = Stage::Finish;
}

/// Resolve the command name: `command`/`builtin` prefixes, functions,
/// the host's table, then a PATH search through the pollable `Fs`.
fn lookup(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, op: Op, typeset: bool) -> Option<Flow> {
	// `command -p`: the search uses the standard utilities' path and not the
	// hash table (decided while the name resolves; the search starts in the
	// same turn).
	let mut std_path = false;
	if st(vp).target.is_none() {
		let zsh = vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
		if zsh {
			zsh_precommands(k, cx, vp);
			zsh_autoresume(k, cx, vp);
		}
		// zsh `command NAME` runs an external (zsh `BINF_COMMAND`) unless
		// `posixbuiltins`.
		let mut external_only = false;
		let mode = exec::mode_of(vp);
		let posix = state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix)
			.unwrap_or(false);
		let mut via = Via::Plain;
		let simple_job = k
			.bangs
			.iter()
			.any(|bang| bang.vproc == vp.vpid && bang.stage == BangStage::SimpleJob);
		let mut prefix = Prefix::None;
		let target = loop {
			// zsh: `noglob` and `-` after `builtin`, or after `command` under
			// `posixbuiltins`, are precommand modifiers again, and clear what
			// `builtin` or `command` set (exec.c:2984).
			if zsh
				&& (via == Via::Builtin
					|| (matches!(via, Via::Command | Via::CommandP) && !external_only))
				&& current_argv(vp).len() > 1
				&& (current_argv(vp)[0].as_slice() == b"-"
					|| (current_argv(vp)[0].as_slice() == b"noglob" && !zsh_noglob_disabled(cx, vp)))
			{
				let s = st(vp);
				if s.argv[0].as_slice() == b"-" {
					s.exec_as.get_or_insert_with(Box::default).login = true;
				}
				s.argv.remove(0);
				shift_arrayref(&mut s.arrayref);
				via = Via::Plain;
				continue;
			}
			// Borrowed (the resolution only reads `vp`): no copy of the
			// name per command.
			let name = &current_argv(vp)[0];
			let has_slash = names_path(k, name);
			// zsh's reserved `typeset`, `local`, …: their builtin even when
			// disabled, before any function of the name (`execcmd_exec`
			// with `WC_TYPESET`).
			if zsh && typeset && via == Via::Plain {
				let rctx = ResolveCtx { has_slash, via };
				if let Resolved::Intrinsic(id) = cx.host.resolve(BStr::new(name), mode, rctx) {
					break Resolved::Intrinsic(id).into();
				}
			}
			if external_only {
				break if has_slash {
					Target::External(absolute(&vp.cwd, name))
				} else {
					Target::Search
				};
			}
			// POSIX: special builtins are found before functions.
			let special = if posix && !has_slash {
				let rctx = ResolveCtx { has_slash, via };
				match resolve(k, cx, vp, name, mode, rctx) {
					Ok(resolved) => matches!(resolved, Resolved::Intrinsic(id) if is_special(id)),
					Err(err) => {
						k.fail(err);
						return Some(Flow::Discard(1));
					},
				}
			} else {
				false
			};
			// Outside posix mode a function name may contain a slash. A host
			// command that comes before functions skips them
			// ([`Host::preempts_functions`](crate::bash::Host::preempts_functions)).
			if via == Via::Plain
				&& (!has_slash || !posix)
				&& !special
				&& (has_slash || !cx.host.preempts_functions(BStr::new(name)))
			{
				let found = match state::record(cx.store, vp, Key::Func(BStr::new(name))) {
					Ok(Some(Record::Func { .. })) => true,
					Ok(_) => false,
					Err(err) => {
						k.fail(err);
						return Some(Flow::Discard(1));
					},
				};
				if found && (!zsh || !zsh_disabled(cx.store, vp, name)) {
					break Target::Function(name.clone());
				}
			}
			let rctx = ResolveCtx { has_slash, via };
			let resolved = match resolve(k, cx, vp, name, mode, rctx) {
				Ok(resolved) => resolved,
				Err(err) => {
					k.fail(err);
					return Some(Flow::Discard(1));
				},
			};
			// `builtin …` is a builtin other than `jobs` to bash, which drops a
			// stage's job list before it runs it, and so the command it names
			// ([`stage_command_runs`]). `command …` is not: `command jobs | cat`
			// lists the jobs (measured), so the command it names decides.
			if matches!(resolved, Resolved::Intrinsic(IntrinsicId::Builtin)) {
				stage_command_runs(vp, false);
			}
			let detached = vp.lineage.detached;
			let ExecState { argv, arrayref, exec_as, .. } = st(vp);
			// The words `command` drops before the name it runs, and whether
			// `-p` was one: zsh reads the options itself
			// ([`zsh_command_options`]); bash's `command` drops `-p`s and
			// `--`s. `None`: `command` runs as itself.
			let mut command_run: Option<(Vec<usize>, bool)> = match resolved {
				Resolved::Intrinsic(IntrinsicId::Command) if zsh => zsh_command_options(&argv[1..])
					.filter(|(drop, _)| drop.len() + 1 < argv.len())
					.map(|(drop, p)| (drop.into_iter().map(|i| i + 1).collect(), p)),
				Resolved::Intrinsic(IntrinsicId::Command) => {
					command_names(argv).map(|(at, p)| ((1..at).collect(), p))
				},
				_ => None,
			};
			match resolved {
				Resolved::Intrinsic(IntrinsicId::Command) if command_run.is_some() => {
					let (drop, p) = command_run.take().unwrap_or_default();
					for &at in drop.iter().rev() {
						remove_word(argv, arrayref, at);
					}
					remove_word(argv, arrayref, 0);
					std_path |= p;
					external_only = zsh
						&& !state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins)
							.unwrap_or(false);
					if via == Via::Plain {
						prefix = Prefix::Command;
					}
					via = if std_path {
						Via::CommandP
					} else {
						Via::Command
					};
				},
				Resolved::Intrinsic(IntrinsicId::Builtin) if argv.len() > 1 => {
					argv.remove(0);
					shift_arrayref(arrayref);
					// zsh's `builtin` is a precommand modifier that reads no
					// options: `builtin -- echo` names the builtin `--`.
					if !zsh && argv[0].as_slice() == b"--" && argv.len() > 1 {
						argv.remove(0);
						shift_arrayref(arrayref);
					} else if !zsh
						&& argv[0].len() > 1
						&& argv[0][0] == b'-'
						&& argv[0].as_slice() != b"--"
					{
						// `builtin` takes no options.
						let msg = format!("-{}: invalid option", argv[0][1] as char).into();
						let line = line_of(vp, op.node);
						k.diag(cx, vp, line, Diag::Usage { msg }.by("builtin"));
						vp.out.push_back(PendingWrite::new(
							2,
							BString::from("builtin: usage: builtin [shell-builtin [arg ...]]\n"),
						));
						let s = st(vp);
						s.status = 2;
						s.stage = Stage::Finish;
						return None;
					}
					if via == Via::Plain {
						prefix = Prefix::Builtin;
					}
					via = Via::Builtin;
				},
				_ if via == Via::Builtin && !matches!(resolved, Resolved::Intrinsic(_)) => {
					let name = argv[0].clone();
					no_such_builtin(k, vp, cx, op, name);
					return None;
				},
				Resolved::NotFound if has_slash => {
					let name = argv[0].clone();
					if zsh && zsh_path_dirs(k, cx, vp, &name) {
						break Target::Search;
					}
					break Target::External(absolute(&vp.cwd, &name));
				},
				Resolved::NotFound => break Target::Search,
				// A shell that replaces this one (zsh's `exec` precommand) or
				// has to outlive it (a detached tree, `nohup`) is the program
				// on `PATH`: a nested shell ends with the shell it runs in.
				Resolved::SelfShell if exec_as.is_some() || detached => break Target::Search,
				Resolved::Tool(_) | Resolved::Native(_)
					if simple_job
						&& exec_as.is_none()
						&& via != Via::Builtin
						&& cx
							.host
							.prefers_background_program(BStr::new(&argv[0]), &resolved) =>
				{
					break match resolved {
						Resolved::Native(native) => Target::SearchNative(native),
						Resolved::Tool(tool) => Target::SearchTool(tool),
						_ => unreachable!("only native commands and tools prefer PATH in a job"),
					};
				},
				// Written for the program the host's command shadows: `PATH`
				// first ([`Host::defers_to_path`](crate::bash::Host::defers_to_path)).
				Resolved::Tool(_) | Resolved::Native(_) | Resolved::SelfShell
					if via != Via::Builtin && cx.host.defers_to_path(BStr::new(&argv[0]), argv) =>
				{
					break Target::Search;
				},
				other => break other.into(),
			}
		};
		let s = st(vp);
		s.target = Some(target);
		s.via_command = matches!(via, Via::Command | Via::CommandP);
		s.prefix = prefix;
	}
	if let Some(target) = &st(vp).target
		&& target.is_path_search()
	{
		let fallback = target.search_fallback();
		let preferred = fallback.is_some();
		// File-system probes: `CmdExpanded` reads the clock after them.
		k.clock_stale();
		// bash's `search_for_command`: a `PATH` in the command's temporary
		// environment bypasses the hash table (lookup and insertion); on
		// Windows `PATHEXT` changes the same answer.
		let windows = k.engine.config().platform == crate::bash::ids::Platform::Windows;
		let temp_path = st(vp)
			.assigns
			.iter()
			.any(|(n, _)| n.as_slice() == b"PATH" || (windows && n.as_slice() == b"PATHEXT"));
		let mut sc = exec::take_scratch(vp);
		let name = sc.exec.as_ref().map_or_default(|e| e.argv[0].clone());
		if sc.io.as_ref().is_none_or(|io| io.search.is_none()) {
			let hashed = if preferred || std_path || temp_path {
				None
			} else {
				match state::record(cx.store, vp, Key::CmdHash(BStr::new(&name))) {
					Ok(Some(Record::CmdHash { path, hits })) => Some((path.clone(), *hits)),
					_ => None,
				}
			};
			let checkhash =
				state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Checkhash)
					.unwrap_or(false);
			match hashed {
				// bash runs a hashed name without searching PATH.
				Some((path, hits)) if !checkhash => {
					let rec = Record::CmdHash { path: path.clone(), hits: hits.saturating_add(1) };
					let key = KeyBuf::CmdHash(name.clone());
					state::store_record(&mut k.root, cx.store, vp, key, Some(rec));
					// `hash` keeps bash's display path (`./e` for an empty
					// PATH entry): a file relative to the shell's cwd.
					let target = absolute(&vp.cwd, &path);
					sc.exec.as_mut().expect("exec").target = Some(Target::External(target));
				},
				hashed => {
					let path = if std_path {
						BString::from(probe::standard_path(k.engine.config().platform))
					} else {
						state::lookup(&k.root, cx.store, vp, b"PATH")
							.ok()
							.flatten()
							.and_then(|v| v.as_scalar().map(BString::from))
							.unwrap_or_default()
					};
					// `checkhash`: the hashed path first, if it is still an
					// executable file.
					// zsh `pathdirs` (a name with a slash searched): the name
					// itself first.
					let mut cands: Vec<BString> = hashed
						.map(|(p, _)| absolute(&vp.cwd, &p))
						.into_iter()
						.chain(
							(vp.mode.dialect() == crate::bash::ids::Dialect::Zsh && name.contains(&b'/'))
								.then(|| absolute(&vp.cwd, &name)),
						)
						.collect();
					let extensions = probe::executable_extensions(k, cx, vp);
					cands.extend(candidates(
						&path,
						&name,
						&vp.cwd,
						k.engine.config().platform,
						&extensions,
					));
					sc.io().search =
						Some(Box::new(PathSearch { cands, idx: 0, checking_exec: false, nonexec: None }));
				},
			}
		}
		// A hashed name ran without a search (its target is set).
		let zsh = vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
		let found = if sc.io.as_ref().is_some_and(|io| io.search.is_some()) {
			let mut tcx = Context::from_waker(&k.waker);
			Some(probe::path_search(&mut tcx, cx, &mut sc, preferred, zsh))
		} else {
			None
		};
		let refused = matches!(found, Some(Search::Refused(_)));
		let flow = match found {
			None => None,
			Some(Search::Found(path) | Search::Refused(path)) => {
				sc.io().search = None;
				// bash hashes every command it finds in PATH (not with a
				// temporary PATH), one it cannot run too. zsh hashes only one
				// it can run (`hashcmd`'s `iscom`), and no `pathdirs` name
				// (with a slash).
				if !preferred
					&& !temp_path
					&& (!zsh || (!refused && !name.contains(&b'/')))
					&& state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Hashall)
						.unwrap_or(true)
				{
					let hits = match state::record(cx.store, vp, Key::CmdHash(BStr::new(&name))) {
						Ok(Some(Record::CmdHash { path: old, hits })) if *old == path => {
							hits.saturating_add(1)
						},
						_ => 1,
					};
					let rec = Record::CmdHash { path: path.clone(), hits };
					state::store_record(&mut k.root, cx.store, vp, KeyBuf::CmdHash(name), Some(rec));
				}
				sc.exec.as_mut().expect("exec").target = Some(Target::External(path));
				None
			},
			Some(Search::NotFound) => {
				sc.io().search = None;
				// The host's stand-in for a missing tool, unless a not-found
				// hook handles it; `exec` keeps its not-found handling (a
				// process image cannot be a native).
				let exec = sc.exec.as_mut().expect("exec");
				let rctx = ResolveCtx { has_slash: false, via: Via::Plain };
				let target = if let Some(original) = fallback {
					original
				} else if exec.exec_as.is_none() && cx.host.defers_to_path(BStr::new(&name), &exec.argv)
				{
					// A deferred command whose shadowed program `PATH` lacks:
					// the host's own command after all.
					cx.host
						.resolve(BStr::new(&name), exec::mode_of(vp), rctx)
						.into()
				} else if exec.exec_as.is_none()
					&& vp.lineage.detached
					&& cx.host.resolve(BStr::new(&name), exec::mode_of(vp), rctx) == Resolved::SelfShell
				{
					// A detached tree's shell `PATH` lacks: the engine's own.
					Target::SelfShell
				} else if exec.exec_as.is_none()
					&& !has_not_found_hook(cx, vp)
					&& let Some(native) = cx.host.fallback(BStr::new(&name))
				{
					Target::Native(native)
				} else {
					Target::NotFound
				};
				exec.target = Some(target);
				None
			},
			Some(Search::Pending(key)) => Some(Flow::Block(key)),
		};
		vp.frames.last_mut().expect("frame").scratch = Some(sc);
		if flow.is_some() {
			return flow;
		}
	}
	// A command whose redirections failed in its fork runs nothing more.
	let failed = st(vp).stage == Stage::FailedLookup;
	st(vp).stage = if failed {
		Stage::Finish
	} else {
		Stage::Dispatch
	};
	if !failed
		&& k.mask.contains(crate::bash::event::EventKind::CmdExpanded)
		&& let Some(e) = current_exec(vp)
	{
		// Borrowed from the command's state, stamped with its start when
		// only in-engine expansion ran since (`Kernel::stamp`).
		let t_ns = k.stamp(cx);
		let resolved = e
			.target
			.as_ref()
			.map_or(ResolvedKind::NotFound, Target::kind);
		let data =
			EventData::CmdExpanded { argv: &e.argv, assigns: &e.assigns, redirs: &[], resolved };
		k.emit_op_at(cx, vp, op.node, data, t_ns);
	}
	None
}

/// Prefix assignments as variables of a temporary or function scope; in
/// zsh a prompt name's other names (`PS1`/`PROMPT`, `RPS1`/`RPROMPT`, …)
/// take the value too, as they share one variable there.
fn scope_vars(
	zsh: bool,
	values: &[(Option<BString>, AssignValue)],
	names: &[(BString, BString)],
) -> VarMap {
	let mut vars = VarMap::default();
	for ((index, value), (name, _)) in values.iter().zip(names) {
		if index.is_some() {
			continue;
		}
		// A call's prefix assignment, not a local (posix special builtins
		// in the function assign through it).
		let mut var = prefix_var(value);
		var.attrs = var.attrs.with(Attrs::TEMP);
		for &other in prompt_siblings(zsh, name) {
			if !names.iter().any(|(n, _)| n.as_slice() == other) {
				vars.insert(BString::from(other), Some(var.clone()));
			}
		}
		vars.insert(name.clone(), Some(var));
	}
	vars
}

/// The other names of the zsh prompt special `name` ([`PROMPT_GROUPS`]);
/// none in bash or for any other name.
///
/// [`PROMPT_GROUPS`]: super::zsh::specials::PROMPT_GROUPS
fn prompt_siblings(
	zsh: bool,
	name: &[u8],
) -> impl Iterator<Item = &'static &'static [u8]> + use<'_> {
	let group: &'static [&'static [u8]] = if zsh {
		super::zsh::specials::prompt_group(name)
	} else {
		&[]
	};
	group.iter().filter(move |&&n| n != name)
}

/// A prefix assignment's value as a variable of a temporary or function
/// scope.
fn prefix_var(value: &AssignValue) -> Var {
	match value {
		AssignValue::Scalar(v) => Var::scalar(v.clone(), Attrs::EXPORT),
		AssignValue::Array(items) => Var {
			attrs: Attrs::NONE,
			value: VarValue::Indexed(
				items
					.iter()
					.enumerate()
					.map(|(i, (_, _, v))| (i as i64, v.clone()))
					.collect(),
			),
		},
	}
}

/// A pipeline stage's simple command expanded its words with its shell's
/// job list ([`super::proc::JobTable::stage_words`]) and now runs (`jobs`:
/// it is the `jobs` builtin): bash's child drops the list there
/// (`execute_subshell_builtin_or_function`'s `without_job_control`), but for
/// the `jobs` builtin (`kill_current_pipeline` instead). An external
/// command replaces bash's child, so dropping the list there too is the
/// same.
fn stage_command_runs(vp: &mut Vproc, jobs: bool) {
	if std::mem::take(&mut vp.jobs.stage_words) && !jobs {
		let table = &mut vp.jobs;
		table.list.clear();
		table.current = None;
		table.previous = None;
		table.chld = 0;
		table.bgp = None;
	}
}

/// Where `command [-p | --]… NAME …` names the command it runs: the index
/// of `NAME` in `argv` (`argv[0]` is `command`) and whether a `-p` came
/// before it. `None` when `command` runs as itself: no `NAME`, or an option
/// such as `-v` before it.
fn command_names(argv: &[BString]) -> Option<(usize, bool)> {
	let rest = argv.get(1..)?;
	let at = rest
		.iter()
		.position(|a| !matches!(a.as_slice(), b"-p" | b"--"))?;
	(!rest[at].starts_with(b"-")).then(|| (at + 1, rest[..at].iter().any(|a| a.as_slice() == b"-p")))
}

/// Whether the expanded command of `vp` is a function or a builtin other
/// than `jobs` (`builtin` is one), as the lookup will find it: what bash
/// runs in the stage's child itself, after `without_job_control`. Like the
/// lookup, it looks through `command` to the name it runs, never a
/// function (measured: `command jobs 2>/dev/null | cat` lists the job). A
/// name it cannot tell without a probe (a path, a host's answer that needs
/// one) is not.
fn stage_runs_in_shell(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) -> bool {
	let mode = exec::mode_of(vp);
	let (mut at, mut std_path, mut via) = (0, false, Via::Plain);
	loop {
		let Some(name) = st(vp).argv.get(at).cloned() else {
			return false;
		};
		if name.contains(&b'/') {
			return false;
		}
		if via == Via::Plain
			&& matches!(state::record(cx.store, vp, Key::Func(BStr::new(&name))), Ok(Some(_)))
		{
			return true;
		}
		let rctx = ResolveCtx { has_slash: false, via };
		match resolve(k, cx, vp, &name, mode, rctx) {
			Ok(Resolved::Intrinsic(IntrinsicId::Command)) => {
				let Some((skip, p)) = command_names(&st(vp).argv[at..]) else {
					return true;
				};
				at += skip;
				std_path |= p;
				via = if std_path {
					Via::CommandP
				} else {
					Via::Command
				};
			},
			Ok(Resolved::Intrinsic(id)) => return id != IntrinsicId::Jobs,
			_ => return false,
		}
	}
}

/// Start the resolved command.
fn dispatch(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, op: Op, line: u32) -> Option<Flow> {
	let target = st(vp).target.clone().unwrap_or(Target::NotFound);
	// The command name, for diagnostics only.
	let argv0 = |vp: &mut Vproc| st(vp).argv[0].clone();
	let jobspec = st(vp).exec_as.is_none() && st(vp).argv[0].starts_with(b"%");
	// A job that settles here with no program takes the signals `kill` held
	// for it before its command runs; the op runs again then.
	stage_command_runs(vp, matches!(target, Target::Intrinsic(IntrinsicId::Jobs)));
	if !k.bangs.is_empty() {
		let exec = st(vp).exec_as.is_some();
		if bang_dispatch(k, vp.vpid, &target, exec) {
			return Some(Flow::Block(WaitKey::Signal));
		}
	}
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& !matches!(target, Target::Function(_) | Target::Intrinsic(_))
		&& zsh_restricted_external(k, vp, cx, line)
	{
		return None;
	}
	// zsh `addvars` sets a prefix `UID=…` through the special: an id the
	// shell cannot take fails a builtin or function in the shell (the
	// list is abandoned) and an external command in its child (status 1).
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& let Some(d) = zsh_prefix_ids(k, vp, cx, line)
	{
		k.diag(cx, vp, line, d);
		if matches!(target, Target::Function(_) | Target::Intrinsic(_)) {
			return Some(Flow::Discard(1));
		}
		let s = st(vp);
		s.status = 1;
		s.stage = Stage::Output;
		return None;
	}
	// A forked pipeline element's builtin or function runs one level down,
	// once per command (a builtin that runs again after a frame it pushed
	// comes back here).
	if matches!(target, Target::Function(_) | Target::Intrinsic(_)) && !st(vp).raised {
		st(vp).raised = true;
		exec::raise_element_level(vp);
	}
	match target {
		Target::Function(fname) => call_function(k, vp, cx, op, line, fname),
		Target::Intrinsic(id) => run_builtin(k, vp, cx, line, id),
		Target::NotFound | Target::Search if jobspec => {
			// A jobspec as a command is `fg jobspec` (bash).
			run_builtin(k, vp, cx, line, IntrinsicId::Fg)
		},
		Target::NotFound | Target::Search if st(vp).exec_as.is_some() => {
			// bash's `exec`: a nonempty name not found that is a directory
			// "cannot execute" (126); an empty name never names the cwd.
			let name = argv0(vp);
			let dir = !name.is_empty() && {
				let path = absolute(&vp.cwd, &name);
				match command_probe(k, cx, vp, &Probe::Stat { path, follow: true }) {
					Err(key) => return Some(Flow::Block(key)),
					Ok(ProbeResult::Stat(Some(st))) => st.kind == StatKind::Dir,
					Ok(_) => false,
				}
			};
			// A tool that reports what it cannot run (`timeout`, `nohup`) hears
			// of it as `execvp` would fail: `ENOENT`, or `EACCES` for a
			// directory, with no diagnostic.
			#[cfg(unix)]
			if refusals_to_host(vp) {
				let errno = if dir { libc::EACCES } else { libc::ENOENT };
				if let Some(run) = vp.runs.front() {
					k.exec_refusals
						.insert(run.id, super::ExecRefusal { errno, too_long: false });
				}
				let s = st(vp);
				s.status = if dir { 126 } else { 127 };
				s.stage = Stage::Output;
				exec_failed(k, cx, vp);
				return None;
			}
			let zsh = vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
			if zsh {
				// zsh `execute` (exec.c:828): `exec` looks its name up on
				// `PATH` as any command does. `command_not_found_handler`
				// runs with its words and the shell exits with its status
				// (`commandnotfound`, then `_realexit`); without one it is
				// reported so.
				exec_failed(k, cx, vp);
				if let Some(flow) = not_found_hook(k, vp, cx, line) {
					return Some(flow);
				}
				k.diag(cx, vp, line, Diag::CommandNotFound { name });
				let s = st(vp);
				s.status = 127;
				s.stage = Stage::Output;
				return None;
			}
			let (d, status) = if dir {
				let msg = format!("{name}: cannot execute: Is a directory").into();
				(Diag::Usage { msg }.by("exec"), 126)
			} else {
				(Diag::Usage { msg: format!("{name}: not found").into() }.by("exec"), 127)
			};
			k.diag(cx, vp, line, d);
			let s = st(vp);
			s.status = status;
			s.stage = Stage::Output;
			exec_failed(k, cx, vp);
			None
		},
		Target::NotFound | Target::Search | Target::SearchNative(_) | Target::SearchTool(_) => {
			if let Some(flow) = not_found_hook(k, vp, cx, line) {
				return Some(flow);
			}
			let name = argv0(vp);
			k.diag(cx, vp, line, Diag::CommandNotFound { name });
			let s = st(vp);
			s.status = 127;
			// The message goes to the command's own (redirected) stderr:
			// `nosuch 2>/dev/null` prints nothing.
			s.stage = Stage::Output;
			exec_failed(k, cx, vp);
			None
		},
		Target::SelfShell => match build_env(k, cx, vp) {
			Ok(env) => super::nested::start(k, vp, cx, line, &env),
			Err(err) => {
				k.fail(err);
				Some(Flow::Discard(1))
			},
		},
		Target::Refused { path, code } => refused(k, vp, cx, line, &path, code),
		Target::Tool(tool) => {
			// bash forks for the external program a host tool stands for, and
			// the tool's subshell needs a vpid: with none left it fails as
			// that fork does.
			if let Some(flow) = super::exec::fork_failed(k, vp, cx, 1, line) {
				return Some(flow);
			}
			let (env, umask) =
				match build_env(k, cx, vp).and_then(|env| Ok((env, state::umask(cx.store, vp)?))) {
					Ok(v) => v,
					Err(err) => {
						k.fail(err);
						return Some(Flow::Discard(1));
					},
				};
			let id = CallId(k.next_call);
			k.next_call += 1;
			let (argv, tag) = {
				let s = st(vp);
				(s.argv.clone(), s.tag)
			};
			let source_snapshot = match argv.as_slice() {
				[name, subcommand]
					if name.as_slice() == b"direnv" && subcommand.as_slice() == b"dotenv-snapshot" =>
				{
					vp.source_snapshot.clone()
				},
				_ => None,
			};
			let too_long_to_caller = vp.runs.front().is_some_and(|run| run.too_long_to_host);
			let call = ToolCall {
				tool,
				argv,
				vpid: vp.vpid,
				tag,
				cwd: vp.cwd.clone(),
				stdio: [vp.fds.handle(0), vp.fds.handle(1), vp.fds.handle(2)],
				extra_fds: extra_fds(vp),
				env,
				umask,
				source_snapshot,
				too_long_to_caller,
			};
			k.emit_op(cx, vp, op.node, EventData::Call { id, argv: &call.argv });
			k.calls_out.push_back((id, call));
			let s = st(vp);
			s.waiting = Some(Awaited::Call(id));
			s.stage = Stage::Await;
			Some(Flow::Block(WaitKey::Call(id)))
		},
		Target::Native(native) | Target::Device(native) => {
			let (env, umask) =
				match build_env(k, cx, vp).and_then(|env| Ok((env, state::umask(cx.store, vp)?))) {
					Ok(v) => v,
					Err(err) => {
						k.fail(err);
						return Some(Flow::Discard(1));
					},
				};
			let extra = extra_fds(vp);
			let argv = st(vp).argv.clone();
			let tag = st(vp).tag;
			let jobs = job_pids(vp, &argv);
			let inv = Invocation {
				argv: &argv,
				env: &env,
				cwd: BStr::new(&vp.cwd),
				stdio: [vp.fds.handle(0), vp.fds.handle(1), vp.fds.handle(2)],
				extra_fds: &extra,
				tag,
				vpid: vp.vpid,
				umask,
				jobs: &jobs,
			};
			match cx.host.start(&native, inv) {
				Ok(task) => {
					scratch(vp).live = Live::Task(task);
					let s = st(vp);
					s.waiting = Some(Awaited::Task(native));
					s.stage = Stage::Await;
					k.emit_op(cx, vp, op.node, EventData::TaskStart { native, argv: &argv });
				},
				Err(err) => {
					let name = argv0(vp);
					k.diag(cx, vp, line, Diag::StartFailed { name, err });
					let s = st(vp);
					s.status = 126;
					s.stage = Stage::Output;
					exec_failed(k, cx, vp);
				},
			}
			None
		},
		Target::External(path) | Target::Interp(path) => {
			// zsh: the interpreter run for a refused script fails as it is.
			let interp = matches!(st(vp).target, Some(Target::Interp(_)));
			// A spawn the host has not finished (`Live::Spawn`) is polled again
			// as it is: its redirections and job id were handed over with the
			// first call.
			if let Live::Spawn(pending) = &mut scratch(vp).live {
				let mut tcx = Context::from_waker(&k.waker);
				return match pending.as_mut().poll(&mut tcx) {
					Poll::Pending => Some(Flow::Block(WaitKey::Spawn { path })),
					Poll::Ready(spawned) => {
						scratch(vp).live = Live::None;
						let s = st(vp);
						let argv = spawn_argv(&s.argv, s.exec_as.as_deref());
						let child_redirs = k
							.deferral(vp.vpid)
							.is_some_and(|d| d.phase == DeferPhase::Collect);
						spawned_external(k, vp, cx, op, line, spawned, Spawned {
							path,
							interp,
							child_redirs,
							argv: &argv,
						})
					},
				};
			}
			// A signal that came before the program exists is the shell's as it
			// runs shell code: the host hands it over now, and it is delivered
			// before the spawn, as bash takes one that comes before it forks (the
			// program would not have it). One that comes during the spawn is
			// taken so when the wait begins ([`super::wait_starts`]). The op runs
			// again then.
			cx.host.forward_signals();
			if k.ctl.word() & super::control::SIGNAL != 0 {
				return Some(Flow::Block(WaitKey::Signal));
			}
			let exec_as = st(vp).exec_as.clone();
			let env = if exec_as.as_ref().is_some_and(|e| e.clear_env) {
				EnvView::new(Vec::new())
			} else {
				match build_env(k, cx, vp) {
					Ok(env) => env,
					Err(err) => {
						k.fail(err);
						return Some(Flow::Discard(1));
					},
				}
			};
			let umask = match state::umask(cx.store, vp) {
				Ok(umask) => umask,
				Err(err) => {
					k.fail(err);
					return Some(Flow::Discard(1));
				},
			};
			let traps = match state::scan(&k.root, cx.store, vp, crate::bash::store::Table::Trap) {
				Ok(traps) => traps,
				Err(err) => {
					k.fail(err);
					return Some(Flow::Discard(1));
				},
			};
			let mut sigmask_ign = SigSet::EMPTY;
			for (key, record) in traps {
				if let (
					crate::bash::store::KeyBuf::Trap(crate::bash::store::TrapKey::Signal(sig)),
					Record::Trap { action, .. },
				) = (key, record)
					&& action.is_empty()
				{
					sigmask_ign = sigmask_ign.with(sig);
				}
			}
			// bash: what an asynchronous command starts inherits its
			// ignored `INT` and `QUIT` ([`exec::async_ignored`]).
			for sig in [crate::bash::signal::Signal::Int, crate::bash::signal::Signal::Quit] {
				match exec::async_ignored(cx.store, vp, sig, true) {
					Ok(true) => sigmask_ign = sigmask_ign.with(sig),
					Ok(false) => {},
					Err(err) => {
						k.fail(err);
						return Some(Flow::Discard(1));
					},
				}
			}
			let job = k.job_id(cx.store);
			let pgroup = super::jobctl::pgroup(k, cx, vp, job);
			let argv = spawn_argv(&st(vp).argv, exec_as.as_deref());
			let (argv, env) = if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
				zsh_argv0(k, cx, vp, argv, env)
			} else {
				(argv, env)
			};
			let tag = st(vp).tag;
			// The redirections left to the process (`deferred_resolved`). Copied,
			// not taken: a spawn dropped before it finished (a suspend) is asked
			// for again with the same list.
			let redirs = match k.deferral(vp.vpid) {
				Some(d) if d.phase == DeferPhase::Collect => Some(d.list.clone()),
				_ => None,
			};
			let redirs = redirs.map(|list| {
				let name = argv0(vp);
				ChildRedirs { list, exec_diag: super::redir::diag_prefix(k, cx, vp, line, &name) }
			});
			let child_redirs = redirs.is_some();
			// Known before the spawn: a signal can come while it is in flight.
			let in_place = super::killed::in_place(k, cx, vp, op);
			let subshell_exec = super::killed::subshell_exec(k, cx, vp, op);
			st(vp).no_fork = super::proc::NoFork::new(in_place, subshell_exec);
			// bash forks the program (`stop_pipeline` first deletes the
			// finished jobs reported, `jobs.c:572`, and makes it a job) unless
			// it runs it with `exec` in its own process. A spawn tried again
			// (the redirections applied here after all) keeps the job it made.
			if !in_place && !subshell_exec {
				super::killed::cleanup_dead_jobs(vp);
				if super::killed::keeps_foreground(vp) && vp.jobs.pending_external_mut().is_none() {
					let text = super::killed::external_text(k, cx, vp, op);
					let own = k.vpid(cx.store);
					super::killed::foreground_job(vp, job, own, text, None);
				}
			}
			// The root's process becomes the program's: each signal that would
			// end it is caught, to be the program's
			// ([`super::untrapped::program_in_place`]). Before the spawn, so
			// the program starts with its default.
			if (vp.parent.is_none() || vp.in_place()) && super::runs_in_place(vp) {
				super::untrapped::program_in_place(k, cx, vp, true);
			}
			// An extra fd (above 2) the process's own redirections close or
			// replace before any of them reads it (`4<&-`, `4<file`, `4>&1`) is
			// not handed over: the process would hold its engine object (a feed
			// of the shell's pipe, whose bytes the shell then could not read)
			// and never use it. stdio is handed over as before.
			let replaced = redirs
				.as_ref()
				.map_or_else(Vec::new, |r| replaced_before_read(&r.list));
			let spec = SpawnSpec {
				path: BStr::new(&path),
				argv: &argv,
				env: &env,
				cwd: BStr::new(&vp.cwd),
				stdio: [
					stdio_spec(&vp.fds.handle(0), false),
					stdio_spec(&vp.fds.handle(1), true),
					stdio_spec(&vp.fds.handle(2), true),
				],
				extra_fds: extra_fds(vp)
					.iter()
					.filter(|(fd, _)| !replaced.contains(fd))
					.map(|(fd, h)| (*fd, stdio_spec(h, false)))
					.collect(),
				pgroup,
				tag,
				vpid: vp.vpid,
				umask,
				sigmask_ign,
				rlimits: vp.rlimits(),
				lineage: *vp.lineage,
				redirs,
				ctty: vp
					.zsh
					.as_deref()
					.and_then(|z| z.ctty.0.as_ref())
					.and_then(crate::bash::fd::FdRef::os_handle),
				on_busy: on_busy(k, vp.vpid, child_redirs),
			};
			let mut pending = cx.host.spawn(spec);
			let mut tcx = Context::from_waker(&k.waker);
			match pending.as_mut().poll(&mut tcx) {
				Poll::Ready(spawned) => spawned_external(k, vp, cx, op, line, spawned, Spawned {
					path,
					interp,
					child_redirs,
					argv: &argv,
				}),
				Poll::Pending => {
					scratch(vp).live = Live::Spawn(pending);
					Some(Flow::Block(WaitKey::Spawn { path }))
				},
			}
		},
		Target::Script(path) => run_script_file(k, vp, cx, line, path),
	}
}

/// zsh `execute`: an `ARGV0` in an external command's environment is its
/// `argv[0]` and leaves the environment (not under `restricted`).
#[inline(never)]
fn zsh_argv0(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	mut argv: Vec<BString>,
	env: EnvView,
) -> (Vec<BString>, EnvView) {
	if state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Restricted).unwrap_or(false) {
		return (argv, env);
	}
	let Some(name) = env.get(b"ARGV0").map(BString::from) else {
		return (argv, env);
	};
	if let Some(a0) = argv.first_mut() {
		*a0 = name;
	}
	let pairs = env
		.iter()
		.filter(|(n, _)| &n[..] != b"ARGV0")
		.map(|(n, v)| (BString::from(n), BString::from(v)))
		.collect();
	(argv, EnvView::new(pairs))
}

/// `argv` as an external gets it: `exec -a name` and `exec -l` apply.
fn spawn_argv(argv: &[BString], exec_as: Option<&ExecAs>) -> Vec<BString> {
	let mut argv = argv.to_vec();
	if let Some(how) = exec_as {
		if let Some(name) = &how.argv0 {
			argv[0].clone_from(name);
		}
		if how.login {
			argv[0].insert(0, b'-');
		}
	}
	argv
}

/// What [`spawned_external`] needs of the dispatch that asked the host.
struct Spawned<'a> {
	/// The program, as resolved.
	path:         BString,
	/// The program is the interpreter of a refused script (zsh).
	interp:       bool,
	/// The process applies the command's redirections itself.
	child_redirs: bool,
	/// The argument vector the process was given.
	argv:         &'a [BString],
}

/// Apply the host's answer to [`Host::spawn`](crate::bash::Host::spawn):
/// the command awaits the process, or the refusal is retried or reported.
fn spawned_external(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	op: Op,
	line: u32,
	spawned: std::io::Result<Box<dyn crate::bash::ExtProc>>,
	how: Spawned<'_>,
) -> Option<Flow> {
	let Spawned { path, interp, child_redirs, argv } = how;
	// The `$!` external found its program busy ([`OnBusy::Fail`]): its
	// refusal is rendered, not printed, and the spawn asked for again.
	if let Err(err) = &spawned
		&& is_busy(err)
		&& on_busy(k, vp.vpid, child_redirs) == OnBusy::Fail
	{
		return busy_bang(k, vp, cx, line, path, interp, err);
	}
	// A refused spawn (retried as a script, or reported) never makes the
	// job a program: its `$!` readers need not wait for the rest. The
	// signals `kill` held for the job come first, as they reach bash's child
	// before its `exec` fails: the job takes them and, if it lives on (a
	// stop, then a `CONT`), runs the op again, whose spawn fails as this one
	// did.
	if spawned.is_err() && !k.bangs.is_empty() && k.settle_bang(vp.vpid, None) {
		return Some(Flow::Block(WaitKey::Signal));
	}
	// No program to give them to: the signals sent while it was spawned go,
	// and the process is the shell's again
	// ([`super::untrapped::program_ended`]).
	if spawned.is_err() && (vp.parent.is_none() || vp.in_place()) {
		super::untrapped::program_ended(k, cx, vp);
	}
	match spawned {
		Err(_) if child_redirs => {
			// The redirections are applied here after all, then the spawn
			// is tried again (and fails as it would have).
			if let Some(d) = k.deferral(vp.vpid) {
				d.phase = DeferPhase::Resume;
				d.list.clear();
				let from = d.from;
				scratch(vp).io().redir.done = from;
			}
			st(vp).stage = Stage::Redirect;
		},
		Ok(mut child) => {
			k.forget_deferral(vp.vpid);
			super::jobctl::spawned(k, vp, child.as_ref());
			let pid = child.pid();
			// Its foreground job, if it has one, is known by the program's
			// pid, by which its end finds it
			// ([`super::proc::JobTable::external_ended`]).
			if let Some(job) = vp.jobs.pending_external_mut() {
				job.os_pid = Some(pid);
			}
			// The job this vproc may still settle is known by its program
			// (`bang_dispatch` let only its lone or `exec`'d external
			// through).
			if !k.bangs.is_empty() {
				k.settle_bang(vp.vpid, Some(pid));
			}
			// Sent to the shell while the program it runs in place of itself
			// was being spawned: the program's.
			if vp.parent.is_none() || vp.in_place() {
				for sig in std::mem::take(&mut k.forward).iter() {
					let _ = child.signal(sig);
				}
			}
			scratch(vp).live = Live::Ext(child);
			// A pipeline stage that is just this program: its process's pid.
			super::stage_spawned(k, vp, pid);
			let s = st(vp);
			s.waiting = Some(Awaited::Ext { pid });
			s.stage = Stage::Await;
			super::wait_starts(k, cx, vp);
			k.emit_op(cx, vp, op.node, EventData::Spawn { pid, argv });
		},
		Err(err) if let Some(too_long) = refusal_to_host(k, vp, &err, &path, argv) => {
			// The host reports it (`xargs` retries a line too long with fewer
			// arguments, and reports any other refusal as GNU's does): no
			// diagnostic, and the `exec` fails as a refused one does.
			if let (Some(errno), Some(run)) = (err.raw_os_error(), vp.runs.front()) {
				k.exec_refusals
					.insert(run.id, super::ExecRefusal { errno, too_long });
			}
			let s = st(vp);
			s.status = if err.kind() == std::io::ErrorKind::NotFound {
				127
			} else {
				126
			};
			s.stage = Stage::Output;
			exec_failed(k, cx, vp);
		},
		Err(err)
			if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
				&& !interp
				&& (is_enoexec(&err, k.engine.config().platform)
					|| err.kind() == std::io::ErrorKind::NotFound)
				&& err.raw_os_error().is_some() =>
		{
			// zsh `zexecve` looks at the file (`#!` line): retried as
			// `Target::Refused` (stage stays `Dispatch`).
			let code = err.raw_os_error().unwrap_or_default();
			st(vp).target = Some(Target::Refused { path, code });
		},
		Err(err) if is_enoexec(&err, k.engine.config().platform) && !interp => {
			// Retried as `Target::Script` (stage stays `Dispatch`).
			st(vp).target = Some(Target::Script(path));
		},
		Err(err) if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh => {
			let (diag, status) = zsh_exec_failure(vp, &err, k.engine.config().platform);
			k.diag(cx, vp, line, diag);
			let s = st(vp);
			s.status = status;
			s.stage = Stage::Output;
			exec_failed(k, cx, vp);
		},
		Err(err) if err.raw_os_error().is_some() => {
			// bash's `shell_execve` looks at the file to explain the
			// refusal: retried as `Target::Refused` (stage stays
			// `Dispatch`), which probes it.
			let code = err.raw_os_error().unwrap_or_default();
			st(vp).target = Some(Target::Refused { path, code });
		},
		Err(err) => {
			// bash names the file it tried: the PATH (or hash table)
			// result, a name with `/` as written.
			let name = st(vp).argv[0].clone();
			let name = if names_path(k, &name) { name } else { path };
			let (diag, status) = spawn_error(name, err);
			k.diag(cx, vp, line, diag);
			let s = st(vp);
			s.status = status;
			// Written while the command's redirections are in place
			// (`exec ./file 2>/dev/null` prints nothing).
			s.stage = Stage::Output;
			exec_failed(k, cx, vp);
		},
	}
	None
}

/// Whether the host hears of the refusal `err` instead of the user, and if
/// so whether the line is too long: only for an `exec` replacing a run
/// submitted with
/// [`Script::too_long_to_host`](crate::bash::Script::too_long_to_host), the
/// `exec` a callout generated for a program, when the line is too long
/// ([`refused_as_too_long`]), or for any refusal but `ENOEXEC` with
/// [`Script::refusals_to_host`](crate::bash::Script::refusals_to_host).
/// Nothing else runs in that vproc: a file it cannot `exec` (`ENOEXEC`)
/// runs in a new shell, which has no run.
fn refusal_to_host(
	k: &Kernel,
	vp: &mut Vproc,
	err: &std::io::Error,
	path: &[u8],
	argv: &[BString],
) -> Option<bool> {
	if !matches!(st(vp).control, Some(Transfer::Exec)) {
		return None;
	}
	vp.runs.front().filter(|run| run.too_long_to_host)?;
	if refused_as_too_long(err, path, argv, &vp.cwd) {
		return Some(true);
	}
	let refused = refusals_to_host(vp)
		&& err.raw_os_error().is_some()
		&& !is_enoexec(err, k.engine.config().platform)
		&& cfg!(unix);
	refused.then_some(false)
}

/// Whether the run `vp`'s `exec` replaces was submitted with
/// [`Script::refusals_to_host`](crate::bash::Script::refusals_to_host)
/// (and [`Script::too_long_to_host`](crate::bash::Script::too_long_to_host)),
/// for the `exec` itself: its host hears of any refusal of it, and of an
/// `exec` that found nothing.
fn refusals_to_host(vp: &mut Vproc) -> bool {
	matches!(st(vp).control, Some(Transfer::Exec))
		&& vp
			.runs
			.front()
			.is_some_and(|run| run.too_long_to_host && run.refusals_to_host)
}

/// Whether `err`, the failure to start the program at `path` with the
/// arguments `argv` in the working directory `cwd`, is the system refusing
/// the command line as too long: `E2BIG`, or `ENAMETOOLONG` or `ENOMEM` as
/// GKE Sandbox (gVisor) says it, but those only when nothing else can have
/// caused them.
///
/// `ENOMEM` counts only for arguments past [`GVISOR_EXEC_ARGS_MAX`]: gVisor
/// before google/gvisor@bd278996 refuses such a line with `ENOMEM` when its
/// strings end exactly on that limit with more to come. Linux's `ENOMEM` (the
/// kernel out of memory) of so long a line is retried too, which costs only
/// the halves' starts. A shorter line's `ENOMEM` is not its length: Linux's,
/// or gVisor's when the environment's strings fill the limit, which fewer
/// arguments cannot help.
///
/// `ENAMETOOLONG` counts only when:
/// - The arguments take more than POSIX's least `ARG_MAX` (`_POSIX_ARG_MAX`,
///   4,096 bytes), which no system refuses: a short line's `ENAMETOOLONG` is a
///   path's.
/// - The program's path and the directory are each shorter than `PATH_MAX`,
///   with no name in them longer than `NAME_MAX` (a working directory past
///   `PATH_MAX` refuses every command alike).
/// - The program is no `#!` script whose interpreter the system cannot reach by
///   its path ([`interpreter_path_too_long`]), whatever the line's size, as
///   GNU's xargs never splits it.
///
/// The same rule as `omp_builtins`' `command_line_too_long`, which decides
/// whether `xargs` and `find` retry, so a refusal reaches them only when
/// they act on it; any other keeps the shell's diagnostic.
#[cfg(unix)]
fn refused_as_too_long(err: &std::io::Error, path: &[u8], argv: &[BString], cwd: &[u8]) -> bool {
	/// POSIX's least `ARG_MAX` (`_POSIX_ARG_MAX`).
	const POSIX_ARG_MAX: usize = 4096;
	let line = || argv.iter().map(|arg| arg.len() + 1).sum::<usize>();
	match err.raw_os_error() {
		Some(libc::E2BIG) => true,
		Some(libc::ENOMEM) => line() > GVISOR_EXEC_ARGS_MAX,
		Some(libc::ENAMETOOLONG) => {
			line() > POSIX_ARG_MAX
				&& fits_as_path(path)
				&& fits_as_path(cwd)
				&& !interpreter_path_too_long(&super::probe::absolute(cwd, path), cwd)
		},
		_ => false,
	}
}

/// The most bytes of argument strings, each with its NUL, that gVisor's
/// `execve` copies (`ExecMaxTotalSize` in its
/// `pkg/sentry/syscalls/linux/sys_thread.go`). Releases before
/// google/gvisor@bd278996 refuse a longer line with `ENAMETOOLONG` when a
/// string crosses the limit, and with `ENOMEM` when the strings end exactly
/// on it and more follow (`CopyInVector` finds nothing left for the next
/// one). The same constant as `omp_builtins`' `GVISOR_EXEC_ARGS_MAX`.
#[cfg(unix)]
const GVISOR_EXEC_ARGS_MAX: usize = 2 << 20;

/// Whether the program at `path` (a host path: the one the system refused)
/// is a `#!` script whose interpreter the system cannot reach by its path:
/// the interpreter its first line names (read as the kernel reads it, from
/// the file's first 256 bytes; relative to `cwd` when relative) is past
/// `PATH_MAX` or holds a name past `NAME_MAX`, or looking it up fails with
/// `ENAMETOOLONG` (a symlink on its way names one). The read is bounded and
/// only made for an `ENAMETOOLONG` of a long line, the one refusal it
/// decides. The same check as `omp_builtins`' `interpreter_path_too_long`.
#[cfg(unix)]
fn interpreter_path_too_long(path: &[u8], cwd: &[u8]) -> bool {
	use std::os::unix::ffi::OsStrExt as _;

	use crate::sys::shebang;
	let mut head = [0; shebang::HEAD_LEN];
	let Ok(len) =
		shebang::read_head(std::path::Path::new(std::ffi::OsStr::from_bytes(path)), &mut head)
	else {
		return false;
	};
	let Some(name) = shebang::exec_interpreter(&head[..len]).filter(|name| !name.is_empty()) else {
		return false;
	};
	let interpreter = super::probe::absolute(cwd, name);
	!fits_as_path(&interpreter)
		|| std::fs::metadata(std::ffi::OsStr::from_bytes(&interpreter))
			.is_err_and(|error| error.raw_os_error() == Some(libc::ENAMETOOLONG))
}

/// Whether the system takes `path` as a name: shorter than `PATH_MAX`, with
/// no name in it longer than `NAME_MAX` (255 on Linux and macOS).
#[cfg(unix)]
fn fits_as_path(path: &[u8]) -> bool {
	const NAME_MAX: usize = 255;
	path.len() < crate::sys::PATH_MAX
		&& path
			.split(|&b| b == b'/')
			.all(|name| name.len() <= NAME_MAX)
}

/// Elsewhere no utility splits a command line, so every refused start keeps
/// the shell's diagnostic and status (Windows' `ERROR_FILENAME_EXCED_RANGE`
/// also stands for invalid names).
#[cfg(not(unix))]
const fn refused_as_too_long(
	_err: &std::io::Error,
	_path: &[u8],
	_argv: &[BString],
	_cwd: &[u8],
) -> bool {
	false
}

/// The failure of a prefix assignment to `UID`, `EUID`, `GID` or `EGID`
/// ([`super::zsh::specials::check_id_prefix`]). Out of line: zsh only.
#[inline(never)]
fn zsh_prefix_ids(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32) -> Option<Diag> {
	let s = st(vp);
	let ids: Vec<(BString, BString)> = s
		.assigns
		.iter()
		.zip(&s.values)
		.filter_map(|((n, _), (index, v))| match v {
			AssignValue::Scalar(text)
				if index.is_none() && matches!(n.as_slice(), b"UID" | b"EUID" | b"GID" | b"EGID") =>
			{
				Some((n.clone(), text.clone()))
			},
			_ => None,
		})
		.collect();
	if ids.is_empty() {
		return None;
	}
	let mut log = Vec::new();
	let ex = super::expand::Expander::new(k, cx, vp, &mut log, false, line);
	for (name, value) in ids {
		if let Err(super::expand::Stop::Fail(d) | super::expand::Stop::Fatal(d)) =
			super::zsh::specials::check_id_prefix(&ex, &name, &value)
		{
			return Some(d);
		}
	}
	None
}

/// zsh `addvars` (`ADDVAR_RESTRICT`) and `execute`: under `restricted` an
/// external command neither gets a restricted parameter in its environment
/// nor runs when named by a path. `true`: refused (reported, status 1).
/// A prefix assignment is restricted by the binding its temporary scope
/// (the innermost) hides. Out of line: zsh only, off the bash dispatch
/// path.
#[inline(never)]
fn zsh_restricted_external(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32) -> bool {
	if !state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Restricted).unwrap_or(false) {
		return false;
	}
	let below = st(vp)
		.scoped
		.then(|| state::scope_count(&k.root, vp).saturating_sub(1));
	let names: Vec<BString> = st(vp).assigns.iter().map(|(n, _)| n.clone()).collect();
	let mut what = None;
	for n in names {
		match super::zsh::params::restricted_binding(&k.root, cx.store, vp, &n, below) {
			Ok(true) => {
				what = Some(n);
				break;
			},
			Ok(false) => {},
			Err(err) => {
				k.root.fail(err);
				return false;
			},
		}
	}
	let s = st(vp);
	let what = what.or_else(|| Some(s.argv[0].clone()).filter(|a| a.contains(&b'/')));
	let Some(what) = what else {
		return false;
	};
	let msg = format!("{what}: restricted").into();
	k.diag(cx, vp, line, Diag::Usage { msg });
	let s = st(vp);
	s.status = 1;
	s.stage = Stage::Output;
	true
}

/// Push a function frame with its scope (positional parameters, prefix
/// assignments as locals).
fn call_function(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	op: Op,
	line: u32,
	name: BString,
) -> Option<Flow> {
	let depth = vp
		.frames
		.iter()
		.filter(|f| matches!(f.kind, FrameKind::Function { .. }))
		.count() as u32;
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& let Some(flow) = zsh_funcnest(k, vp, cx, line, &name, depth)
	{
		return Some(flow);
	}
	// `FUNCNEST` > 0 lowers the engine's limit; exceeding it abandons the
	// whole command after bash's `run_unwind_protects` (execute_cmd.c:5203),
	// which ends every function, as `top_level_cleanup` does.
	let funcnest = match state::lookup(&k.root, cx.store, vp, b"FUNCNEST") {
		Ok(v) => v
			.and_then(|v| v.as_scalar())
			.and_then(builtins::number)
			.filter(|&n| n > 0),
		Err(err) => {
			k.fail(err);
			return Some(Flow::Discard(1));
		},
	};
	let limit = k.engine.config().max_call_depth;
	let max = funcnest.map_or(limit, |n| u32::try_from(n).unwrap_or(u32::MAX).min(limit));
	if depth >= max {
		let max = funcnest.map_or(max, |n| u32::try_from(n).unwrap_or(u32::MAX));
		k.diag(cx, vp, line, Diag::FuncNest { name, max });
		return Some(cleanup_discard(k, vp, cx, 1));
	}
	let (unit_id, mode, sticky, file, attrs) =
		match state::record(cx.store, vp, Key::Func(BStr::new(&name))) {
			Ok(Some(Record::Func { unit, mode, sticky, file, attrs, .. })) => {
				(*unit, *mode, sticky.clone(), file.clone(), *attrs)
			},
			Ok(_) => {
				k.diag(cx, vp, line, Diag::CommandNotFound { name });
				let s = st(vp);
				s.status = 127;
				s.stage = Stage::Output;
				return None;
			},
			Err(err) => {
				k.fail(err);
				return Some(Flow::Discard(1));
			},
		};
	// zsh `autoload` stub: load the definition from `$fpath` first.
	if attrs.contains(Attrs::ZSH_UNDEFINED) {
		return autoload(k, vp, cx, op, line, name, mode, attrs, file, sticky);
	}
	let traced = attrs.contains(Attrs::TRACE);
	let warn_nested = attrs.contains(Attrs::ZSH_WARN_NESTED);
	let body = match load_body(k, vp, cx, &name, unit_id, mode) {
		Ok(Some(u)) => u,
		Ok(None) => {
			k.diag(cx, vp, line, Diag::Lost { name });
			let s = st(vp);
			s.status = 1;
			s.stage = Stage::Finish;
			return None;
		},
		Err(err) => {
			k.fail(err);
			return Some(Flow::Discard(1));
		},
	};
	let zsh = vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	let s = st(vp);
	let args = s.argv[1..].to_vec();
	let vars = scope_vars(zsh, &s.values, &s.assigns);
	s.waiting = Some(Awaited::Frame);
	s.stage = Stage::Await;
	let trace_once = attrs.contains(Attrs::ZSH_TRACE_ONCE);
	let callee = Callee { name, body, mode, sticky, file, traced, trace_once, warn_nested };
	let call = Call { args, vars, line, node: op.node, depth, argzero: None };
	// bash's `this_command_name` names the function while its commands
	// expand their words, until one of them ends.
	vp.command_name = Some(CommandName::Function);
	Some(push_call(k, vp, cx, callee, call))
}

/// zsh `doshfunc`'s nesting check before a call of `name` with `depth`
/// functions running: `FUNCNEST` (zsh's default 700 while unset) not
/// negative and reached is `maximum nested function level reached;
/// increase FUNCNEST?`, reported under the function's name at the calling
/// line, and the command list is abandoned (status 1). Out of line, off
/// the bash call path.
#[inline(never)]
fn zsh_funcnest(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	name: &[u8],
	depth: u32,
) -> Option<Flow> {
	let funcnest = match state::lookup(&k.root, cx.store, vp, b"FUNCNEST") {
		Ok(v) => v
			.and_then(|v| v.as_scalar())
			.map_or(Some(700), |s| builtins::number(s.trim_ascii())),
		Err(err) => {
			k.fail(err);
			return Some(Flow::Discard(1));
		},
	};
	let limit = funcnest.unwrap_or(0);
	if limit < 0 || i64::from(depth) < limit {
		return None;
	}
	let (_, zline) = k.zsh_site(cx, vp, line);
	let msg = "maximum nested function level reached; increase FUNCNEST?";
	let diag = Diag::Usage { msg: msg.into() };
	let bytes = crate::bash::diag::render_zsh(&diag, crate::bash::diag::ZshSite {
		prefix: name,
		line:   zline,
		utf8:   false,
	});
	vp.out
		.push_back(super::proc::PendingWrite::new(2, bytes.into()));
	vp.status = 1;
	Some(Flow::Discard(1))
}

/// zsh `execautofn`/`loadautofn` for a call of the autoload stub `name`
/// (defined in `mode` with `attrs`, loaded from directory `dir` when not
/// empty, with sticky emulation `sticky`): find its definition
/// ([`find_autoload`]); zsh style (the default) the file is the body,
/// which replaces the stub and is called; ksh style (`autoload -k`,
/// `kshautoload` without `-z`) the file runs, defining the function, which
/// is then called. Not found: `NAME: function definition file not found`
/// (status 1).
#[expect(clippy::too_many_arguments, reason = "the call's whole context")]
#[inline(never)]
fn autoload(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	op: Op,
	line: u32,
	name: BString,
	mode: crate::bash::ids::ModeId,
	attrs: Attrs,
	dir: BString,
	sticky: Option<Box<crate::bash::store::Sticky>>,
) -> Option<Flow> {
	let fpath = state::lookup(&k.root, cx.store, vp, b"FPATH")
		.ok()
		.flatten();
	let fpath = fpath_dirs(fpath.as_ref().and_then(|v| v.as_scalar()), k.engine.config().platform);
	let cwd = vp.cwd.clone();
	let found = {
		let mut ask = |p: Probe| command_probe(k, cx, vp, &p);
		match find_autoload::<WaitKey>(&mut ask, &cwd, &name, attrs, &dir, &fpath, false) {
			Ok(FpFound::File { dir, text }) => {
				load_dir::<WaitKey>(&mut ask, &cwd, &dir).map(|d| FpFound::File { dir: d, text })
			},
			other => other,
		}
	};
	let (dir, text) = match found {
		Ok(FpFound::File { dir, text }) => (dir, text),
		Ok(missing) => {
			let d = match missing {
				FpFound::Dump(dump) => super::builtins::zsh_zcompile::word_code_only(&dump),
				_ => Diag::Usage { msg: format!("{name}: function definition file not found").into() },
			};
			k.diag(cx, vp, line, d);
			let s = st(vp);
			s.status = 1;
			s.stage = Stage::Output;
			return None;
		},
		Err(key) => return Some(Flow::Block(key)),
	};
	let ksh = attrs.contains(Attrs::ZSH_KSHSTORED)
		|| (!attrs.contains(Attrs::ZSH_ZSHSTORED)
			&& state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Kshautoload).unwrap_or(false));
	let def = Autoloaded { name: &name, text: &text, dir: &dir, mode, attrs, sticky };
	if ksh {
		return ksh_autoload(k, vp, cx, op, line, def);
	}
	if !define_autoloaded(k, vp, cx, def) {
		let s = st(vp);
		s.status = 1;
		s.stage = Stage::Output;
		return None;
	}
	let flow = call_function(k, vp, cx, op, line, name);
	mark_autoload_call(vp, matches!(flow, Some(Flow::Call)));
	flow
}

/// The call just pushed (`pushed`) runs a body its autoload loaded (zsh
/// `execautofn_basic`'s `execode(…, "loadautofunc")`).
fn mark_autoload_call(vp: &mut Vproc, pushed: bool) {
	if pushed
		&& let Some(FrameKind::Function { autoload, .. }) = vp.frames.last_mut().map(|f| &mut f.kind)
	{
		*autoload = true;
	}
}

/// zsh `loadautofn` of a ksh-style definition file (`autoload -k`,
/// `kshautoload`) for a call of stub `def.name`: the stub's call runs the
/// file, which defines the function, then calls it with the call's
/// arguments (the file sees them too). Out of line, rarely taken.
#[inline(never)]
fn ksh_autoload(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	op: Op,
	line: u32,
	def: Autoloaded<'_>,
) -> Option<Flow> {
	let Autoloaded { name, text, dir, mode, attrs, sticky } = def;
	let feat = match autoload_features(k, vp, cx, mode, sticky.as_deref()) {
		Ok(f) => f,
		Err(err) => {
			k.fail(err);
			return Some(Flow::Discard(1));
		},
	};
	let fail = |vp: &mut Vproc| {
		let s = st(vp);
		s.status = 1;
		s.stage = Stage::Output;
		None
	};
	if parse_autoload(vp, name, text, feat).is_err() {
		return fail(vp);
	}
	let quoted = super::quote::sh_single_quote(name);
	let mut src = BString::from(quoted.as_slice());
	src.extend_from_slice(b" () {\n");
	src.extend_from_slice(text);
	src.push(b'\n');
	src.extend_from_slice(&quoted);
	src.extend_from_slice(b" \"$@\"\n}\n");
	// The body runs at once: lower what the definition deferred.
	let lowered = ir::function_from_source_at(&src, mode, feat, 0).and_then(|f| {
		if f.body.deferred.is_some() {
			ir::materialize(&f.body, k.mask.contains(crate::bash::event::EventKind::UnitCompiled))
		} else {
			Some(Arc::unwrap_or_clone(f.body))
		}
	});
	let Some(body) = lowered else {
		let what =
			format!("ksh-style autoloaded definition of {} that cannot be lowered", BStr::new(name));
		k.diag(cx, vp, line, Diag::Unsupported { what: what.into() });
		return fail(vp);
	};
	// The file's definition replaces the stub (a file that defines nothing
	// leaves the function unknown).
	state::store_record(&mut k.root, cx.store, vp, KeyBuf::Func(BString::from(name)), None);
	let body = k.engine.intern(body);
	exec::announce(k, cx, vp.vpid, vp.runs.front(), &body, body.line);
	let depth = call_depth(vp);
	let mut file = BString::from(dir);
	file.push(b'/');
	file.extend_from_slice(name);
	let zsh = vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	let s = st(vp);
	let args = s.argv[1..].to_vec();
	let vars = scope_vars(zsh, &s.values, &s.assigns);
	s.waiting = Some(Awaited::Frame);
	s.stage = Stage::Await;
	let callee = Callee {
		name: BString::from(name),
		body,
		mode,
		sticky,
		file,
		traced: attrs.contains(Attrs::TRACE),
		trace_once: attrs.contains(Attrs::ZSH_TRACE_ONCE),
		warn_nested: attrs.contains(Attrs::ZSH_WARN_NESTED),
	};
	let call = Call { args, vars, line, node: op.node, depth, argzero: None };
	let flow = push_call(k, vp, cx, callee, call);
	mark_autoload_call(vp, matches!(flow, Flow::Call));
	Some(flow)
}

/// The features an autoloaded file of a function defined in `mode` parses
/// with: the options of its sticky emulation `sticky` (zsh loads it
/// after the call switched to it), else the current ones; `#` starts a
/// comment whatever `interactivecomments` says (zsh `getfpfunc` parses it
/// as a string).
fn autoload_features(
	k: &mut Kernel,
	vp: &Vproc,
	cx: &mut Cx<'_>,
	mode: crate::bash::ids::ModeId,
	sticky: Option<&crate::bash::store::Sticky>,
) -> Result<crate::bash::syntax::Features, StoreError> {
	let feat = match sticky {
		Some(s) => super::mode::sticky_features(&mut k.root, cx.store, vp, s)?,
		None => {
			super::mode::features(&mut k.root, cx.store, vp, crate::bash::syntax::Features::NONE)?
		},
	};
	Ok(if mode.dialect() == crate::bash::ids::Dialect::Zsh {
		feat | crate::bash::syntax::Features::ZSH_INTERACTIVE_COMMENTS
	} else {
		feat
	})
}

/// Validate autoloaded file `text` (zsh `parse_string` in `getfpfunc`),
/// retaining its command when there is exactly one. Syntax errors are
/// reported under the function's name, as with zsh's `scriptname`.
fn parse_autoload(
	vp: &mut Vproc,
	name: &[u8],
	text: &[u8],
	feat: crate::bash::syntax::Features,
) -> Result<Option<crate::bash::syntax::CompleteCommand>, ()> {
	let mut parser = crate::bash::syntax::Parser::new(text, feat, crate::bash::syntax::NO_ALIASES);
	let mut first = None;
	let mut count = 0;
	while let Some(cmd) = parser.next_command() {
		match cmd {
			Ok(cc) => {
				count += 1;
				first = (count == 1).then_some(cc);
			},
			Err(e) => {
				let mut bytes = Vec::new();
				for (line, msg) in e
					.detail()
					.into_iter()
					.map(|w| (w.line, w.bash_msg))
					.chain([(e.line, e.bash_msg())])
				{
					let diag = Diag::Syntax { msg: msg.into() };
					let site = crate::bash::diag::ZshSite { prefix: name, line, utf8: false };
					bytes.extend_from_slice(&crate::bash::diag::render_zsh(&diag, site));
				}
				vp.out.push_back(PendingWrite::new(2, bytes.into()));
				return Err(());
			},
		}
	}
	Ok(first)
}

/// The directories of `$fpath` (its `FPATH` text, joined with `platform`'s
/// separator, as the tie keeps it): none when empty; an empty element is
/// the working directory.
pub fn fpath_dirs(fpath: Option<&[u8]>, platform: crate::bash::ids::Platform) -> Vec<BString> {
	let sep = probe::path_separator(platform);
	match fpath {
		None | Some([]) => Vec::new(),
		Some(f) => f.split(|&c| c == sep).map(BString::from).collect(),
	}
}

/// What zsh `getfpfunc` found for a function.
pub enum FpFound {
	/// Its definition file's text, and the directory it is in as searched
	/// (empty: the working directory).
	File {
		/// The directory as searched.
		dir:  BString,
		/// The file's text.
		text: BString,
	},
	/// Only a word code file holds it (the engine runs source text only).
	Dump(BString),
	/// Nowhere.
	None,
}

/// zsh `getfpfunc`: the first regular file `name` in `dirs` (relative to
/// `cwd`), answered through `ask`; its text when `read` (zsh's
/// `test_only` when not: `autoload -r` needs only where it is). The
/// search's `stat`s are asked in stretches ([`Probe::StatAll`], each up to
/// the first file it finds), not one probe per path, each of which would
/// restart the asking builtin.
///
/// # Errors
/// What `ask` fails with (a probe in flight).
pub fn getfpfunc<E>(
	ask: &mut super::builtins::zsh_zcompile::Ask<'_, E>,
	cwd: &[u8],
	name: &[u8],
	dirs: &[BString],
	read: bool,
) -> Result<FpFound, E> {
	use super::builtins::zsh_zcompile::{fpath_dump, fpath_stat_paths};
	// Each directory's paths: `dir/name`, then the word code files.
	let mut paths: Vec<BString> = Vec::with_capacity(dirs.len() * 3);
	let mut spans = Vec::with_capacity(dirs.len());
	for d in dirs {
		let start = paths.len();
		paths.extend(fpath_stat_paths(cwd, d, name));
		spans.push(start..paths.len());
	}
	// A definition file ends the search; a word code file it passes does
	// not (its directory may hold the function after all).
	let ends: Vec<u32> = spans
		.iter()
		.filter_map(|s| u32::try_from(s.start).ok())
		.collect();
	let mut search =
		StatSearch { paths: &paths, ends: &ends, known: hashbrown::HashMap::new(), asked: 0 };
	for (dir, span) in dirs.iter().zip(spans) {
		let path = &paths[span.start];
		let regular = matches!(
			search.stat(ask, Probe::Stat { path: path.clone(), follow: true })?,
			ProbeResult::Stat(Some(st)) if st.kind != StatKind::Dir
		);
		if !regular {
			// zsh loads a definition from word code alone (`DIR.zwc`,
			// `DIR/NAME.zwc`, a digest in `$fpath`): none when the search
			// found no such file here.
			if paths[span.start + 1..span.end]
				.iter()
				.all(|p| matches!(search.known.get(p), Some(None)))
			{
				continue;
			}
			let mut ask = |p: Probe| search.stat(ask, p);
			if let Some(dump) = fpath_dump::<E>(&mut ask, cwd, dir, name)? {
				return Ok(FpFound::Dump(dump));
			}
			continue;
		}
		if !read {
			return Ok(FpFound::File { dir: dir.clone(), text: BString::default() });
		}
		if let ProbeResult::Bytes(Ok(text)) = ask(Probe::Read { path: path.clone() })? {
			return Ok(FpFound::File { dir: dir.clone(), text });
		}
	}
	Ok(FpFound::None)
}

/// The `stat`s of a [`getfpfunc`] search, asked in stretches.
struct StatSearch<'p> {
	paths: &'p [BString],
	/// Indices of the paths a file at ends a stretch, ascending.
	ends:  &'p [u32],
	known: hashbrown::HashMap<BString, Option<crate::bash::fs::Stat>>,
	/// `paths[..asked]` are in `known`.
	asked: usize,
}

impl StatSearch<'_> {
	/// `p` answered: a `stat` of the search from the stretches (one past
	/// them asks for the next stretch), anything else by `ask`.
	fn stat<E>(
		&mut self,
		ask: &mut super::builtins::zsh_zcompile::Ask<'_, E>,
		p: Probe,
	) -> Result<ProbeResult, E> {
		let Probe::Stat { path, follow: true } = &p else {
			return ask(p);
		};
		if !self.known.contains_key(path)
			&& self.paths[self.asked..].contains(path)
			&& let ProbeResult::Stats(stats) = ask(Probe::StatAll {
				paths: self.paths[self.asked..].to_vec(),
				ends:  self
					.ends
					.iter()
					.filter_map(|&e| e.checked_sub(u32::try_from(self.asked).unwrap_or(u32::MAX)))
					.collect(),
			})? {
			for (q, st) in self.paths[self.asked..].iter().zip(&stats) {
				self.known.insert(q.clone(), *st);
			}
			self.asked += stats.len().max(1);
		}
		match self.known.get(path) {
			Some(st) => Ok(ProbeResult::Stat(*st)),
			None => ask(p),
		}
	}
}

/// zsh `loadautofn`'s search for the definition of stub `name` with
/// `attrs`: its load directory `dir` (absolute) when it has one, then
/// `$fpath` (`fpath`) if not found there and `current_fpath` (`-d`) or
/// the stub's `autoload -d`; else `$fpath`.
///
/// # Errors
/// What `ask` fails with (a probe in flight).
pub fn find_autoload<E>(
	ask: &mut super::builtins::zsh_zcompile::Ask<'_, E>,
	cwd: &[u8],
	name: &[u8],
	attrs: Attrs,
	dir: &[u8],
	fpath: &[BString],
	current_fpath: bool,
) -> Result<FpFound, E> {
	if dir.first() == Some(&b'/') {
		let found = getfpfunc(ask, cwd, name, &[BString::from(dir)], true)?;
		if !matches!(found, FpFound::None) || !(current_fpath || attrs.contains(Attrs::ZSH_CUR_FPATH))
		{
			return Ok(found);
		}
	}
	getfpfunc(ask, cwd, name, fpath, true)
}

/// zsh `dircache_set`'s directory: `dir` if absolute, else the working
/// directory `cwd` and it with the symbolic links resolved (zsh
/// `xsymlink`).
///
/// # Errors
/// What `ask` fails with (a probe in flight).
pub fn load_dir<E>(
	ask: &mut super::builtins::zsh_zcompile::Ask<'_, E>,
	cwd: &[u8],
	dir: &[u8],
) -> Result<BString, E> {
	if dir.first() == Some(&b'/') {
		return Ok(BString::from(dir));
	}
	let mut path = BString::from(cwd);
	if !path.ends_with(b"/") {
		path.push(b'/');
	}
	path.extend_from_slice(dir);
	let mut cut = path.len();
	loop {
		if cut > 0
			&& let ProbeResult::Path(Some(mut real)) =
				ask(Probe::RealPath { path: BString::from(&path[..cut]) })?
		{
			real.extend_from_slice(&path[cut..]);
			return Ok(real);
		}
		if cut == 0 {
			return Ok(path);
		}
		cut = path[..cut].iter().rposition(|&c| c == b'/').unwrap_or(0);
	}
}

/// An autoloaded definition to install ([`define_autoloaded`]).
pub struct Autoloaded<'a> {
	/// The function.
	pub name:   &'a [u8],
	/// Its file's text.
	pub text:   &'a [u8],
	/// The directory it was loaded from (absolute).
	pub dir:    &'a [u8],
	/// The mode the stub was defined in.
	pub mode:   crate::bash::ids::ModeId,
	/// The stub's attributes.
	pub attrs:  Attrs,
	/// The stub's sticky emulation: the file parses under its options.
	pub sticky: Option<Box<crate::bash::store::Sticky>>,
}

/// Define function `def.name` from its autoloaded file (zsh `loadautofn`,
/// zsh style: the text is the body; zsh `stripkshdef`: a file that is
/// exactly one definition of the function gives that definition's body),
/// keeping the stub's attributes but the autoload ones; its file is
/// `DIR/NAME` and its lines are the file's. `false` when the text does not
/// parse: the error is reported under the function's name (zsh parses the
/// file with `scriptname` set to it).
pub fn define_autoloaded(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	def: Autoloaded<'_>,
) -> bool {
	let Autoloaded { name, text, dir, mode, attrs, sticky } = def;
	let feat = match autoload_features(k, vp, cx, mode, sticky.as_deref()) {
		Ok(f) => f,
		Err(err) => {
			k.fail(err);
			return false;
		},
	};
	let Ok(command) = parse_autoload(vp, name, text, feat) else {
		return false;
	};
	let lone = command
		.as_ref()
		.and_then(|cc| ir::function_from_parsed(cc, text, mode, feat))
		.filter(|f| f.name.as_slice() == name);
	let f = lone.or_else(|| {
		// Line 0 holds the wrapper: the body's lines are the file's.
		let mut src = BString::from(name);
		src.extend_from_slice(b" () {\n");
		src.extend_from_slice(text);
		src.extend_from_slice(b"\n}\n");
		ir::function_from_source_at(&src, mode, feat, 0)
	});
	let Some(f) = f else {
		let what = format!("autoloaded definition of {} that cannot be lowered", BStr::new(name));
		let line = exec::current_line(vp);
		k.diag(cx, vp, line, Diag::Unsupported { what: what.into() });
		return false;
	};
	// A deferred body (no ops yet) is only persisted: `load_unit` lowers it
	// at the first call, so it must not sit in the executable-unit cache.
	let compiled = f
		.body
		.deferred
		.is_none()
		.then(|| k.engine.intern((*f.body).clone()));
	let unit = compiled.as_deref().unwrap_or(&f.body);
	k.persist_unit(cx.store, unit);
	if compiled.is_some() {
		exec::announce(k, cx, vp.vpid, vp.runs.front(), unit, unit.line);
	}
	let unit_id = unit.id;
	let attrs = attrs
		.without(Attrs::ZSH_UNDEFINED)
		.without(Attrs::ZSH_KSHSTORED)
		.without(Attrs::ZSH_ZSHSTORED)
		.without(Attrs::ZSH_UNALIASED);
	let mut file = BString::from(dir);
	file.push(b'/');
	file.extend_from_slice(name);
	let rec =
		Record::Func { mode, sticky, source: ir::FuncText::of(&f), unit: unit_id, attrs, file };
	state::store_record(&mut k.root, cx.store, vp, KeyBuf::Func(BString::from(name)), Some(rec));
	true
}

/// The compiled body of function `name` (unit `unit_id`, defined in
/// `mode`): from the engine or the store, else recompiled from its
/// canonical text; `None` when neither works.
fn load_body(
	k: &mut Kernel,
	vp: &Vproc,
	cx: &mut Cx<'_>,
	name: &[u8],
	unit_id: crate::bash::ids::UnitId,
	mode: crate::bash::ids::ModeId,
) -> Result<Option<Arc<Unit>>, StoreError> {
	if let Some(unit) = k.engine.cached(&unit_id) {
		exec::announce(k, cx, vp.vpid, vp.runs.front(), &unit, unit.line);
		return Ok(Some(unit));
	}
	k.clock_stale();
	match super::frames::load_unit(
		&k.engine,
		cx.store,
		unit_id,
		k.mask.contains(crate::bash::event::EventKind::UnitCompiled),
	) {
		Ok(u) => {
			exec::announce(k, cx, vp.vpid, vp.runs.front(), &u, u.line);
			return Ok(Some(u));
		},
		Err(crate::bash::RestoreError::Store(err)) => return Err(err),
		// Missing or unusable blob: fall back to the canonical text.
		Err(_) => {},
	}
	// Neither compiled in this engine nor in the store (an imported
	// function): recompile the canonical text (`FuncEnter` reads the clock
	// after it).
	k.clock_stale();
	let source = match state::record(cx.store, vp, Key::Func(BStr::new(name)))? {
		Some(Record::Func { source, .. }) => (**source).clone(),
		_ => BString::default(),
	};
	let feat = if mode.dialect() == crate::bash::ids::Dialect::Zsh {
		crate::bash::syntax::Features::ZSH
	} else {
		crate::bash::syntax::Features::NONE
	};
	let Some(f) = ir::function_from_source(&source, mode, feat) else {
		return Ok(None);
	};
	let unit = k.engine.intern(Arc::unwrap_or_clone(f.body));
	exec::announce(k, cx, vp.vpid, vp.runs.front(), &unit, unit.line);
	Ok(Some(unit))
}

/// The function a call runs.
struct Callee {
	name:        BString,
	body:        Arc<Unit>,
	/// The mode it was defined in.
	mode:        crate::bash::ids::ModeId,
	sticky:      Option<Box<crate::bash::store::Sticky>>,
	/// The file it was defined in.
	file:        BString,
	/// `declare -ft` (zsh `functions -t`, `PM_TAGGED`).
	traced:      bool,
	/// zsh `functions -T` / `function -T` (`PM_TAGGED_LOCAL`).
	trace_once:  bool,
	/// zsh `functions -W`.
	warn_nested: bool,
}

/// How a function is called.
struct Call {
	args:    Vec<BString>,
	/// Prefix assignments, locals of its scope.
	vars:    VarMap,
	/// The calling line.
	line:    u32,
	/// The calling command's node (`FuncEnter`).
	node:    u32,
	/// Function frames already running.
	depth:   u32,
	/// Its `$0` when not the function's name (a zsh math function's
	/// name, zsh `callmathfunc`).
	argzero: Option<BString>,
}

/// Push a function frame with its scope (positional parameters, prefix
/// assignments as locals) and run its entry (bash `execute_function`, zsh
/// `doshfunc`: options, sticky emulation, trap scope).
fn push_call(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, callee: Callee, call: Call) -> Flow {
	let Callee { name, body, mode, sticky, file, traced, trace_once, warn_nested } = callee;
	let Call { args, vars, line, node, depth, argzero } = call;
	let zsh_body = body.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	let entry_line = super::callstack::body_line(&body);
	let mut frame = Frame::new(Some(body), 0, FrameKind::Function {
		name:     name.clone(),
		zsh:      false,
		autoload: false,
	});
	// bash saves the getopts state on entry (restored on return when the
	// function made `OPTIND` local); zsh saves `OPTIND` and starts afresh
	// (restored on return without `POSIX_BUILTINS`).
	if zsh_body {
		match builtins::zsh_vars::optind_enter(&mut k.root, cx.store, vp) {
			Ok(saved) => frame.getopts = saved,
			Err(err) => {
				k.fail(err);
				return Flow::Discard(1);
			},
		}
	} else if *vp.getopts() != super::proc::GetoptsState::NONE {
		frame.getopts = Some(Box::new(vp.getopts().clone()));
	}
	// A function with the trace attribute (`declare -ft`) inherits the
	// DEBUG and RETURN traps.
	frame.debug_trap_local = traced;
	frame.return_trap_local = traced;
	// A zsh body or a mode switch (sticky emulation, another dialect):
	// what the return restores goes with the scope; before `FuncEnter`,
	// which reports the callee's mode. A bash function called from bash
	// code without a sticky emulation switches nothing.
	let zsh = if mode.dialect() == crate::bash::ids::Dialect::Bash
		&& vp.mode.dialect() == crate::bash::ids::Dialect::Bash
		&& sticky.is_none()
	{
		None
	} else {
		let trace = (traced, trace_once);
		match zsh_enter_call(k, vp, cx, &name, mode, sticky.as_deref(), zsh_body, warn_nested, trace)
		{
			Ok((zsh, local)) => {
				frame.trace_local = local;
				zsh
			},
			Err(err) => {
				k.fail(err);
				return Flow::Discard(1);
			},
		}
	};
	if zsh.is_some()
		&& let FrameKind::Function { zsh: call, .. } = &mut frame.kind
	{
		*call = true;
	}
	// The name and arguments borrowed before they move into the scope: no
	// copy per call. At the calling command's node, so before the body's
	// frame is on top (`op.node` is a node of the caller's unit).
	if k.mask.contains(crate::bash::event::EventKind::FuncEnter) {
		// Only the call's bookkeeping ran since its `CmdExpanded`: the same
		// reading (`Kernel::stamp`).
		let t_ns = k.stamp(cx);
		let data = EventData::FuncEnter { name: BStr::new(&name), args: &args, depth: depth + 1 };
		k.emit_op_at(cx, vp, node, data, t_ns);
	}
	vp.frames.push(frame);
	// The child of a command not found: the handler's own call keeps the
	// trace closed, a call it makes opens it
	// ([`super::proc::VprocZsh::trace_closed`]).
	if let Some(z) = vp.zsh.as_deref_mut()
		&& let Some(called) = z.trace_closed
	{
		z.trace_closed = (!called).then_some(true);
	}
	// zsh's function wrappers (zsh/zprof, zsh/example): nothing unless their
	// module is loaded.
	if zsh_body {
		builtins::zsh_mod_zprof::enter(k, vp, cx, &name, line);
		// zsh/complete's `comp_wrapper` (inside completion functions only).
		super::zle::comp::complete::wrap_enter(vp);
		builtins::zsh_mod_example::enter(k, vp, cx, &name);
	}
	// The call-stack level, before the scope: `BASH_ARGV`'s base is the
	// caller's positional parameters.
	if let Err(err) =
		super::callstack::push_function(k, cx.store, vp, name.clone(), file, line, &args)
	{
		k.fail(err);
	}
	let scope =
		Scope { vars: vars.into(), positional: Some(args), func: Some(argzero.unwrap_or(name)), zsh };
	state::push_scope(&mut k.root, cx.store, vp, scope);
	// `$?` at the function's entry is the caller's (bash's
	// `execute_function` leaves `last_command_exit_value` alone).
	// bash runs the DEBUG trap at the function's entry, on its body's line;
	// under `extdebug` a failing one skips the body. zsh runs it before
	// commands only.
	let fi = vp.frames.len() - 1;
	if !zsh_body && exec::start_trap(k, vp, cx, crate::bash::store::TrapKey::Debug) {
		exec::set_trap_line(vp, entry_line);
		vp.frames[fi].debug_pc = Some(exec::ENTRY_DEBUG);
	}
	Flow::Call
}

/// The entry of a call of `name` (defined in `mode` with sticky emulation
/// `sticky`) that may switch modes (zsh `doshfunc`): the switch
/// ([`super::mode::enter_call`]); for a zsh body that saved state, the
/// caller's `EXIT` trap waits in the scope (`starttrapscope`) and `functions
/// -W` turns `WARN_NESTED_VAR` on for the call, a call from such a
/// function turns it off, except in an anonymous function, which inherits
/// it (before the scope: the innermost function is still the caller). What
/// the return restores, if anything. `functions -t`/`-T` (`trace`: the
/// callee's `PM_TAGGED`, `PM_TAGGED_LOCAL`) turn `xtrace` on for the call;
/// a named function called from a `-T` call runs with it off, an
/// anonymous one inherits the `-T` (the second value: the call's
/// `PM_TAGGED_LOCAL`, [`Frame::trace_local`]). Out of line, off the bash
/// call path.
#[inline(never)]
fn zsh_enter_call(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	name: &[u8],
	mode: crate::bash::ids::ModeId,
	sticky: Option<&crate::bash::store::Sticky>,
	zsh_body: bool,
	warn_nested: bool,
	(tagged, tagged_local): (bool, bool),
) -> Result<(Option<Box<crate::bash::store::ZshScope>>, bool), StoreError> {
	let mut zsh = super::mode::enter_call(&mut k.root, cx.store, vp, mode, sticky)?;
	if !zsh_body {
		return Ok((zsh, false));
	}
	let mut local = tagged_local;
	if zsh.is_some() {
		let caller_local = vp
			.frames
			.iter()
			.rev()
			.find(|f| matches!(f.kind, FrameKind::Function { .. }))
			.is_some_and(|f| f.trace_local);
		let xtrace = if tagged || tagged_local {
			Some(true)
		} else if caller_local {
			if name == ir::ANON.as_bytes() {
				local = true;
				None
			} else {
				Some(false)
			}
		} else {
			None
		};
		if let Some(on) = xtrace {
			state::set_zsh_option(&mut k.root, cx.store, vp, ZshOpt::Xtrace, on)?;
		}
	}
	if let Some(z) = zsh.as_mut() {
		z.traps = builtins::trap::start_scope(&mut k.root, cx.store, vp)?;
		let set = if warn_nested {
			Some(true)
		} else if name == ir::ANON.as_bytes() {
			None
		} else {
			caller_warns_nested(k, cx, vp)?.then_some(false)
		};
		if let Some(on) = set {
			state::set_zsh_option(&mut k.root, cx.store, vp, ZshOpt::Warnnestedvar, on)?;
		}
	}
	Ok((zsh, local))
}

/// Whether the innermost running function (past anonymous ones, which
/// inherit it) has zsh's `functions -W` attribute (zsh `doshfunc`'s
/// `oflags & PM_WARNNESTED`).
fn caller_warns_nested(k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> Result<bool, StoreError> {
	let Some(top) = state::func_scope(&k.root, cx.store, vp)? else {
		return Ok(false);
	};
	for i in (0..=top).rev() {
		let Some(f) = state::scope_func(cx.store, vp, i)? else {
			continue;
		};
		if f.is_empty() || f.as_slice() == b"(anon)" {
			continue;
		}
		return Ok(matches!(
			state::record(cx.store, vp, Key::Func(BStr::new(&f)))?,
			Some(Record::Func { attrs, .. }) if attrs.contains(Attrs::ZSH_WARN_NESTED)
		));
	}
	Ok(false)
}

/// Function frames running in `vp` (the call depth).
fn call_depth(vp: &Vproc) -> u32 {
	vp.frames
		.iter()
		.filter(|f| matches!(f.kind, FrameKind::Function { .. }))
		.count() as u32
}

/// `CallAnon`: a zsh anonymous function (zsh `execfuncdef` with
/// `ANONYMOUS_FUNCTION_NAME`): expand the arguments, then call body
/// `op.a` as function `(anon)` with them as its positional parameters; its
/// status is the command's. Out of line, off the bash dispatch path.
#[inline(never)]
pub fn call_anon(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	unit: &Arc<Unit>,
	op: Op,
	line: u32,
) -> Flow {
	// Back from the body.
	if current_exec(vp).is_some_and(|e| e.waiting == Some(Awaited::Frame)) {
		let status = vp.status;
		// zsh/zprof's wrapper after the call (nothing unless it is loaded).
		builtins::zsh_mod_zprof::leave(k, vp, cx);
		super::zle::comp::complete::wrap_leave(vp);
		exec::clear_scratch(&mut k.root, cx.store, vp);
		vp.status = status;
		if let Some(pending) = exec::zsh_exit_pending(vp) {
			return Flow::Exit(pending, exec::Jump::Other);
		}
		if status != 0 {
			print_exit_value(k, vp, cx, status);
		}
		return Flow::Next;
	}
	// zsh `noexec`: the function is not called; `$?` is 0 unless arguments
	// made the parser call it complex, which leaves it alone
	// ([`exec::zsh_noexec`]).
	if exec::zsh_noexec(k, cx, vp, unit) {
		if unit.lists[op.b as usize].is_empty() {
			vp.status = 0;
		}
		return Flow::Next;
	}
	let words = &unit.lists[op.b as usize];
	let record = words.iter().any(|&w| unit.words[w as usize].parks);
	let res = expanding(k, vp, cx, Slot::Words, record, line, |ex| {
		let mut out = Vec::new();
		let mut globs = Vec::new();
		for &w in words {
			ex.fields_glob(unit, &unit.words[w as usize], &mut out, &mut globs)?;
		}
		Ok((out, globs))
	});
	let (mut args, globs) = match res {
		Ok(v) => v,
		Err(flow) => return flow,
	};
	if !globs.is_empty()
		&& let Err(flow) = super::zsh::zglob::expand_globs(k, vp, cx, &mut args, &globs, line)
	{
		return flow;
	}
	// zsh `execfuncdef`: `$_` is the last argument (empty without one);
	// the call brings it back when it returns.
	state::store_record(
		&mut k.root,
		cx.store,
		vp,
		KeyBuf::Misc(MiscKey::LastArg),
		args
			.last()
			.filter(|w| !w.is_empty())
			.cloned()
			.map(Record::Misc),
	);
	// zsh `execshfunc`: the call traced as its name and arguments.
	if xtrace::on(k, cx, vp) {
		let q = xtrace::ZshQuote::of(k, cx, vp);
		let mut out = xtrace::ps4(k, cx, vp, line);
		q.push(&mut out, ir::ANON.as_bytes());
		for a in &args {
			out.push(b' ');
			q.push(&mut out, a);
		}
		out.push(b'\n');
		xtrace::write(k, cx, vp, out);
	}
	let f = &unit.funcs[op.a as usize];
	// A lazily lowered body (`Unit::deferred`, no ops yet) is lowered at
	// its call, as `frames::load_unit` does for named functions.
	let body = if let Some(u) = k.engine.cached(&f.body.id) {
		u
	} else if f.body.deferred.is_some() {
		let Some(b) =
			ir::materialize(&f.body, k.mask.contains(crate::bash::event::EventKind::UnitCompiled))
		else {
			let what = "an anonymous function body that cannot be lowered";
			k.diag(cx, vp, line, crate::bash::diag::Diag::Unsupported { what: what.into() });
			return Flow::Discard(1);
		};
		k.engine.intern(b)
	} else {
		k.engine.intern((*f.body).clone())
	};
	exec::announce(k, cx, vp.vpid, vp.runs.front(), &body, body.line);
	let tag =
		CmdTag { run: vp.runs.front().map_or(RunId(0), |r| r.id), vpid: vp.vpid, seq: k.next_cmd };
	k.next_cmd += 1;
	let mut state = Box::new(ExecState::new(tag, 0));
	state.waiting = Some(Awaited::Frame);
	state.stage = Stage::Await;
	scratch(vp).exec = Some(state);
	let callee = Callee {
		name: BString::from(ir::ANON),
		body,
		mode: unit.mode,
		sticky: None,
		file: BString::default(),
		traced: false,
		trace_once: op.flags & Op::TRACED != 0,
		warn_nested: false,
	};
	let depth = call_depth(vp);
	let call = Call { args, vars: VarMap::default(), line, node: op.node, depth, argzero: None };
	push_call(k, vp, cx, callee, call)
}

/// zsh `callmathfunc`'s `doshfunc` for [`Stop::MathCall`]: call the shell
/// function `call.func` (defined) in the current shell with `$0`
/// `call.argzero` and `call.args`, above the op that parked
/// ([`super::proc::PendingSub::Math`] in its scratch `sc`: the op replays
/// with the function's value and status logged in its replay log `slot`).
pub fn start_math_call(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	sc: &mut Scratch,
	slot: Slot,
	call: &super::expand::MathCall,
	line: u32,
) -> Flow {
	let name = call.func.clone();
	let (unit_id, mode, sticky, file, attrs) =
		match state::record(cx.store, vp, Key::Func(BStr::new(&name))) {
			Ok(Some(Record::Func { unit, mode, sticky, file, attrs, .. }))
				if !attrs.contains(Attrs::ZSH_UNDEFINED) =>
			{
				(*unit, *mode, sticky.clone(), file.clone(), *attrs)
			},
			Ok(_) => {
				let msg = format!("no such function: {name}");
				k.diag(cx, vp, line, Diag::BadMathExpr { msg: msg.into() });
				return Flow::Discard(1);
			},
			Err(err) => {
				k.fail(err);
				return Flow::Discard(1);
			},
		};
	let depth = call_depth(vp);
	if let Some(flow) = zsh_funcnest(k, vp, cx, line, &name, depth) {
		return flow;
	}
	let body = match load_body(k, vp, cx, &name, unit_id, mode) {
		Ok(Some(u)) => u,
		Ok(None) => {
			k.diag(cx, vp, line, Diag::Lost { name });
			return Flow::Discard(1);
		},
		Err(err) => {
			k.fail(err);
			return Flow::Discard(1);
		},
	};
	sc.sub = Some(super::proc::PendingSub::Math { status: vp.status, slot });
	let callee = Callee {
		name,
		body,
		mode,
		sticky,
		file,
		traced: attrs.contains(Attrs::TRACE),
		trace_once: attrs.contains(Attrs::ZSH_TRACE_ONCE),
		warn_nested: attrs.contains(Attrs::ZSH_WARN_NESTED),
	};
	let call = Call {
		args: call.args.clone(),
		vars: VarMap::default(),
		line,
		node: 0,
		depth,
		argzero: Some(call.argzero.clone()),
	};
	push_call(k, vp, cx, callee, call)
}

/// Call the function `rec` (a [`Record::Func`]) as `name` with `args`
/// outside any command: a zsh function trap (`TRAPZERR`, `TRAPEXIT`, …,
/// zsh `dotrapargs`) on top of its trap frame. `false` when its body is
/// lost or the call could not start.
pub fn call_record(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	name: BString,
	rec: &Record,
	args: Vec<BString>,
	line: u32,
) -> bool {
	let Record::Func { unit, mode, sticky, file, attrs, .. } = rec else {
		return false;
	};
	let body = if attrs.contains(Attrs::ZSH_UNDEFINED) {
		// An autoload stub's body is zsh's `builtin autoload -X`: it loads
		// the definition from `$fpath` and runs it with the stub's arguments.
		let mut src = name.to_vec();
		src.extend_from_slice(b" () {\n\tbuiltin autoload -X\n}\n");
		let Some(f) = ir::function_from_source(&src, *mode, crate::bash::syntax::Features::ZSH)
		else {
			return false;
		};
		let unit = k.engine.intern(Arc::unwrap_or_clone(f.body));
		exec::announce(k, cx, vp.vpid, vp.runs.front(), &unit, unit.line);
		unit
	} else {
		match load_body(k, vp, cx, &name, *unit, *mode) {
			Ok(Some(u)) => u,
			Ok(None) => return false,
			Err(err) => {
				k.fail(err);
				return false;
			},
		}
	};
	let callee = Callee {
		name,
		body,
		mode: *mode,
		sticky: sticky.clone(),
		file: file.clone(),
		traced: attrs.contains(Attrs::TRACE),
		trace_once: attrs.contains(Attrs::ZSH_TRACE_ONCE),
		warn_nested: attrs.contains(Attrs::ZSH_WARN_NESTED),
	};
	let depth = call_depth(vp);
	let call = Call { args, vars: VarMap::default(), line, node: 0, depth, argzero: None };
	matches!(push_call(k, vp, cx, callee, call), Flow::Call)
}

/// Input parts one step of a builtin answers before it gives the turn
/// back ([`WaitKey::Turn`]), so a read whose parts never wait still reaches the
/// engine's safepoint: zsh `read -d é` of endless `\é` lines, whose two-byte
/// delimiter the probe does not take escaped, ends a part at each.
const INPUT_PARTS_PER_STEP: u32 = 16;

/// PATH candidates one step of a builtin looks at before it gives the turn
/// back ([`WaitKey::Turn`]). Each candidate is a `stat` of its own and a
/// search never waits for input, so a builtin that searches PATH for many
/// names (`hash`, `type -P`; on Windows each PATH entry is tried with every
/// `PATHEXT` extension) would keep its op from the engine's safepoint,
/// where a cancel or the run's deadline ends it. Counted between searches:
/// each costs its whole candidate list
/// ([`ScratchIo::searched`](super::proc::ScratchIo::searched)), an early
/// hit included, and the search that passes the bound runs whole.
const PATH_CANDIDATES_PER_STEP: usize = 256;

/// Count the answered probe `p` of a builtin's step, whose PATH search
/// looked at `candidates`: after [`INPUT_PARTS_PER_STEP`] input parts, or
/// [`PATH_CANDIDATES_PER_STEP`] PATH candidates (`searched`), the builtin
/// wakes itself and gives the turn back ([`WaitKey::Turn`]).
fn part_answered(
	k: &Kernel,
	p: &Probe,
	parts: &mut u32,
	searched: &mut usize,
	candidates: usize,
) -> Option<Flow> {
	match p {
		Probe::Input { .. } => {
			*parts += 1;
			if *parts < INPUT_PARTS_PER_STEP {
				return None;
			}
			#[cfg(test)]
			super::probe::tally::PART_TURNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
		},
		Probe::Path { .. } => {
			*searched += candidates.max(1);
			if *searched < PATH_CANDIDATES_PER_STEP {
				return None;
			}
			#[cfg(test)]
			super::probe::tally::PATH_TURNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
		},
		_ => return None,
	}
	k.waker.wake_by_ref();
	Some(Flow::Block(WaitKey::Turn))
}

/// Run a builtin, answering its probes; queue its output.
fn run_builtin(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	id: IntrinsicId,
) -> Option<Flow> {
	if !st(vp).scoped {
		st(vp).scoped = true;
		let scope = Scope {
			vars:       Default::default(),
			positional: None,
			func:       None,
			zsh:        None,
		};
		state::push_scope(&mut k.root, cx.store, vp, scope);
	}
	// In posix mode the prefix assignments of a special builtin are shell
	// assignments (they persist): move them out of the temporary scope
	// (once; a re-run finds none left). zsh: under `posixbuiltins`, for its
	// `BINF_PSPECIAL`/`BINF_ASSIGN` builtins not run through `command`
	// (`execcmd_exec`'s `do_save`), and for `exec` with only redirections
	// (`nullexec`, which skips `save_params`).
	if !st(vp).values.is_empty()
		&& if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
			(zsh_pspecial(id) || id == IntrinsicId::Exec)
				&& !st(vp).via_command
				&& state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins).unwrap_or(false)
		} else {
			is_special(id)
				&& state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix)
					.unwrap_or(false)
		} {
		if let Some(top) = state::scope_count(&k.root, vp).checked_sub(1) {
			state::scope_clear(&mut k.root, cx.store, vp, top);
		}
		let s = st(vp);
		let values = std::mem::take(&mut s.values);
		let names: Vec<BString> = s.assigns.iter().map(|(n, _)| n.clone()).collect();
		for ((index, value), name) in values.into_iter().zip(&names) {
			let lhs = Lhs { name, index: index.as_ref().map(|i| i.as_slice()), append: false };
			if let Err(d) = builtins::assign_special_prefix(k, cx, vp, lhs, value) {
				k.diag(cx, vp, line, d);
			}
		}
	}
	let name: &'static str = id.into();
	if id == IntrinsicId::Exec {
		return exec_builtin(k, vp, cx, line);
	}
	let mut parts = 0;
	let mut searched = 0;
	loop {
		let mut sc = exec::take_scratch(vp);
		// A substitution the builtin started is done: its output joins the
		// builtin's replay log.
		if let Some(flow) = exec::settle_sub(k, vp, cx, &mut sc, Slot::Builtin) {
			vp.frames.last_mut().expect("frame").scratch = Some(sc);
			return Some(flow);
		}
		// A probe that gave the turn back with input still coming goes on
		// first: running the builtin again would only ask for it again, after
		// replaying every answer it has (the parts of a `read` so far).
		if let Some(p) = sc.turn_given() {
			let r = probe::perform_mut(k, cx, vp, &mut sc, &p);
			let candidates = sc.io.as_ref().map_or(0, |io| io.searched as usize);
			vp.frames.last_mut().expect("frame").scratch = Some(sc);
			if let Err(key) = r {
				return Some(Flow::Block(key));
			}
			if let Some(flow) = part_answered(k, &p, &mut parts, &mut searched, candidates) {
				return Some(flow);
			}
			continue;
		}
		let log = std::mem::take(&mut sc.logs[Slot::Builtin as usize]);
		let (res, log) = {
			let e = sc.exec.as_ref().expect("exec");
			let mut ctx = Ctx::new(k, cx, vp, sc.probes(), line, name);
			ctx.log = log;
			ctx.compound.clone_from(&e.compound);
			ctx.arrayref.clone_from(&e.arrayref);
			ctx.resumed = e.resumed;
			let r = builtins::run(id, &mut ctx, &e.argv);
			// Not through `command`.
			let fatal = ctx.usage_error && !e.via_command;
			let log = std::mem::take(&mut ctx.log);
			(r.map(|o| (o, ctx.chunks, fatal)), log)
		};
		// The slot still holds the empty `Vec` `take` left there (the
		// builtin has only `sc.probes()`): no drop of that placeholder.
		let placeholder = std::mem::replace(&mut sc.logs[Slot::Builtin as usize], log);
		debug_assert_eq!(placeholder.capacity(), 0, "builtin log placeholder");
		std::mem::forget(placeholder);
		match res {
			Ok((outcome, chunks, fatal)) => {
				sc.logs[Slot::Builtin as usize].clear();
				return settle_builtin(k, vp, cx, line, id, sc, outcome, chunks, fatal);
			},
			Err(Need::Probe(p)) => {
				let r = probe::perform_mut(k, cx, vp, &mut sc, &p);
				let candidates = sc.io.as_ref().map_or(0, |io| io.searched as usize);
				vp.frames.last_mut().expect("frame").scratch = Some(sc);
				if let Err(key) = r {
					return Some(Flow::Block(key));
				}
				if let Some(flow) = part_answered(k, &p, &mut parts, &mut searched, candidates) {
					return Some(flow);
				}
			},
			Err(Need::Store(err)) => {
				vp.frames.last_mut().expect("frame").scratch = Some(sc);
				k.fail(err);
				return Some(Flow::Discard(1));
			},
			Err(Need::Park(key)) => {
				vp.frames.last_mut().expect("frame").scratch = Some(sc);
				return Some(Flow::Block(key));
			},
			Err(Need::Sub(stop @ (Stop::ZshSub { .. } | Stop::MathCall(_) | Stop::Probe(_)))) => {
				if let Some(flow) = builtin_zsh_stop(k, vp, cx, sc, line, stop) {
					return Some(flow);
				}
			},
			Err(Need::Sub(Stop::Sub { unit, entry, form, text })) => {
				// A no-fork substitution pushes its frame above this op's.
				let fi = vp.frames.len() - 1;
				let sub = exec::Sub { unit, entry, form, text, line };
				let flow = exec::start_sub(k, vp, cx, &mut sc, sub);
				vp.frames[fi].scratch = Some(sc);
				return Some(flow);
			},
			Err(Need::Sub(stop)) => {
				vp.frames.last_mut().expect("frame").scratch = Some(sc);
				return Some(exec::stop_flow(k, vp, cx, line, stop));
			},
		}
	}
}

/// The state a builtin that ran to its end leaves: its output queued, its
/// status and control transfer (`return`, `exit`, a pushed frame, a wait)
/// on the command's exec state, the scratch placed on the frame it belongs
/// to. `fatal`: its usage error ends a posix shell.
#[expect(clippy::too_many_arguments, reason = "the parts of one finished builtin run")]
fn settle_builtin(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	id: IntrinsicId,
	mut sc: Box<Scratch>,
	mut outcome: builtins::Outcome,
	mut chunks: Vec<Chunk>,
	fatal: bool,
) -> Option<Flow> {
	// A special builtin's usage error ends a posix shell: bash's `ERREXIT`
	// (execute_cmd.c:1005).
	if fatal
		&& outcome.status != 0
		&& is_special(id)
		&& matches!(outcome.control, Control::None | Control::Return)
		&& state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix).unwrap_or(false)
	{
		outcome.control = Control::Exit(exec::Jump::Errexit);
	}
	// zsh `execcmd`'s `fatal:`: under `posixbuiltins` an error
	// (`errflag`) of a `BINF_PSPECIAL` builtin exits a
	// non-interactive shell with status 1; through `command` the
	// error is cleared, the status stays.
	if matches!(outcome.control, Control::DiscardAll)
		&& vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& zsh_pspecial(id)
		&& state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins).unwrap_or(false)
	{
		if sc.exec.as_ref().is_some_and(|e| e.via_command) {
			outcome.control = Control::None;
		} else if !state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Interactive).unwrap_or(false)
		{
			outcome.status = 1;
			outcome.control = Control::Exit(exec::Jump::Other);
		}
	}
	// A message the builtin prints that is bash's `report_error` (`let`,
	// `read`, `printf -v`, `export` on a readonly variable, `declare`'s bad
	// array subscript, a file `.` cannot read): under `set -e` the shell
	// exits where it is printed ([`exec::report_error_exits`]), and what
	// would follow it never comes. bash turns `set -e` off while a
	// condition runs `eval`, `.` or any builtin through `command`
	// (`execute_cmd.c`, line 5000): it reads the outer word, so `command
	// builtin export` turns it off and `builtin .` does not.
	let errexit_off = exec::errexit_off(sc.exec.as_ref().map_or(Prefix::None, |e| e.prefix), id)
		&& vp.frames.last().is_some_and(exec::errexit_ignored);
	if !errexit_off
		&& !matches!(outcome.control, Control::Frame | Control::Resume | Control::Wait(_))
		&& let Some(at) = chunks
			.iter()
			.position(|c| matches!(c, Chunk::Diag(d) if exec::report_error_exits(k, cx, vp, d)))
	{
		if let Chunk::Diag(d) = &chunks[at] {
			outcome.status = exec::report_error_status(vp, d);
		}
		outcome.control = Control::Exit(exec::Jump::Direct);
		chunks.truncate(at + 1);
	}
	for c in chunks {
		let write = match c {
			Chunk::Out(fd, b) => PendingWrite::new(fd, b.into()),
			Chunk::Diag(d) => {
				super::zle::display::trash_for_message(k, cx, vp);
				PendingWrite::new(2, k.render_diag(cx, vp, line, &d).into())
			},
			Chunk::Cont(id) => PendingWrite::then_continue(id),
		};
		sc.exec.as_mut().expect("exec").writes.push_back(write);
	}
	let e = sc.exec.as_mut().expect("exec");
	e.status = outcome.status;
	let flow = match outcome.control {
		Control::None => {
			e.stage = Stage::Output;
			None
		},
		// bash's `this_command_name` names the builtin while the commands
		// it runs (`eval`, `.`) expand their words, until one of them ends.
		Control::Frame => {
			e.waiting = Some(Awaited::Frame);
			e.stage = Stage::Await;
			vp.command_name = Some(CommandName::Builtin(id));
			Some(Flow::Call)
		},
		Control::Resume => {
			e.waiting = Some(Awaited::Frame);
			e.resume = true;
			e.stage = Stage::Await;
			vp.command_name = Some(CommandName::Builtin(id));
			Some(Flow::Call)
		},
		Control::Wait(w) => {
			// `fg`'s job takes the terminal and runs on once the line is out.
			if let Some((leader, cont)) = w.fg {
				e.writes
					.push_back(PendingWrite::then_foreground(leader, cont));
			}
			e.wait_for = w.children;
			e.wait_into = w.into.map(Box::new);
			e.waiting = Some(if w.any {
				Awaited::AnyJob { waited: None }
			} else if w.all {
				Awaited::AllJobs { first: true }
			} else {
				Awaited::Jobs { force: w.force }
			});
			if !w.any && !w.all {
				let targets = e.wait_for.clone();
				super::trap_waits(vp, &targets);
			}
			e.stage = Stage::Await;
			None
		},
		Control::Return => {
			e.control = Some(Transfer::Return(outcome.status));
			e.stage = Stage::Output;
			None
		},
		Control::Break { n, cont } => {
			e.control = Some(Transfer::Break { n, cont });
			e.stage = Stage::Output;
			None
		},
		Control::DiscardAll => {
			e.control = Some(Transfer::DiscardAll(outcome.status));
			e.stage = Stage::Output;
			None
		},
		Control::Discard => {
			e.control = Some(Transfer::Discard(outcome.status));
			e.stage = Stage::Output;
			None
		},
		Control::Exit(jump) => {
			e.control = Some(Transfer::Exit(outcome.status, jump));
			e.stage = Stage::Output;
			None
		},
	};
	// A pushed frame sits above; the scratch belongs to the frame below
	// it.
	let at = if matches!(flow, Some(Flow::Call)) {
		vp.frames.len() - 2
	} else {
		vp.frames.len() - 1
	};
	vp.frames[at].scratch = Some(sc);
	flow
}

/// A builtin's expansion (zsh code) needs a zsh command substitution, a
/// math function's call, an expansion probe (`=cmd`, a `$commands` read
/// that fills the command table) or a wait first, or a zsh `[[ ]]`
/// primary's arithmetic operand needs one of the last three: start it, or
/// answer the probe and log it for the replay (`None`: it runs again). The
/// scratch goes back to the frame on top. Out of line, off the bash builtin
/// path.
#[inline(never)]
pub(super) fn builtin_zsh_stop(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	mut sc: Box<Scratch>,
	line: u32,
	stop: Stop,
) -> Option<Flow> {
	let flow = match stop {
		Stop::ZshSub { text, here } => {
			// A call run here pushes its frame above the builtin's.
			let fi = vp.frames.len() - 1;
			let flow = exec::start_zsh_sub(k, vp, cx, &mut sc, &text, here, line);
			vp.frames[fi].scratch = Some(sc);
			return Some(flow);
		},
		Stop::MathCall(call) => {
			// The function's frame goes above the builtin's.
			let fi = vp.frames.len() - 1;
			let flow = start_math_call(k, vp, cx, &mut sc, Slot::Builtin, &call, line);
			vp.frames[fi].scratch = Some(sc);
			return Some(flow);
		},
		Stop::Probe(p) => exec::settle_probe(k, cx, vp, &mut sc, Slot::Builtin, &p)
			.err()
			.map(Flow::Block),
		stop => Some(exec::stop_flow(k, vp, cx, line, stop)),
	};
	vp.frames.last_mut().expect("frame").scratch = Some(sc);
	flow
}

/// `exec [-cl] [-a name] [command [arg …]]`: without a command its
/// redirections stay in effect; with one, the command (an external, found
/// on `PATH`) replaces the shell, which exits with its status.
fn exec_builtin(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32) -> Option<Flow> {
	const USAGE: &[u8] =
		b"exec: usage: exec [-cl] [-a name] [command [argument ...]] [redirection ...]\n";
	let argv = std::mem::take(&mut st(vp).argv);
	let mut how = ExecAs::default();
	let mut i = 1;
	let mut bad = None;
	'words: while let Some(a) = argv.get(i) {
		if a.as_slice() == b"--" {
			i += 1;
			break;
		}
		if a.len() < 2 || a[0] != b'-' {
			break;
		}
		i += 1;
		for (j, &c) in a.iter().enumerate().skip(1) {
			match c {
				b'c' => how.clear_env = true,
				b'l' => how.login = true,
				b'a' => {
					let name = if j + 1 < a.len() {
						Some(BString::from(&a[j + 1..]))
					} else {
						let next = argv.get(i).cloned();
						i += 1;
						next
					};
					if name.is_none() {
						bad = Some("-a: option requires an argument".to_owned());
						break 'words;
					}
					how.argv0 = name;
					continue 'words;
				},
				_ => {
					bad = Some(format!("-{}: invalid option", char::from(c)));
					break 'words;
				},
			}
		}
	}
	if let Some(msg) = bad {
		let text = k.render_diag(cx, vp, line, &Diag::Usage { msg: msg.into() }.by("exec"));
		let s = st(vp);
		s.argv = argv;
		s.writes.push_back(PendingWrite::new(2, text.into()));
		s.writes.push_back(PendingWrite::new(2, USAGE.into()));
		s.status = 2;
		s.stage = Stage::Output;
		return None;
	}
	let Some(name) = argv.get(i).cloned() else {
		// No command: the redirections stay in effect.
		if let Some(io) = scratch(vp).io.as_mut() {
			io.saved.clear();
		}
		let s = st(vp);
		s.argv = argv;
		s.status = 0;
		s.stage = Stage::Output;
		return None;
	};
	let zsh = vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	if zsh && state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Restricted).unwrap_or(false) {
		// `zerrnam` (exec.c:3322) sets `errflag`: the rest of the command
		// line does not run.
		let msg = format!("{name}: restricted").into();
		k.diag(cx, vp, line, Diag::Usage { msg }.by("exec"));
		st(vp).argv = argv;
		return Some(Flow::Discard(1));
	}
	let target = if zsh
		&& !state::zsh_option(&mut k.root, cx.store, vp, ZshOpt::Posixbuiltins).unwrap_or(false)
	{
		// zsh `exec` is a precommand modifier: a function or builtin runs
		// (then the shell exits); only `posixbuiltins` limits it to
		// externals.
		None
	} else if names_path(k, &name) {
		Some(Target::External(absolute(&vp.cwd, &name)))
	} else {
		Some(Target::Search)
	};
	let s = st(vp);
	s.argv = argv[i..].to_vec();
	s.target = target;
	s.exec_as = Some(Box::new(how));
	s.control = Some(Transfer::Exec);
	s.stage = Stage::Lookup;
	None
}

/// This vproc may settle a background job's pid ([`super::proc::Bang`]);
/// `target` is the command about to run (`exec` when `exec` runs it). A
/// function called as the lone command leaves the job to an `exec` in its
/// body ([`BangStage::Exec`]); a host callout as the lone command may hand
/// the job to its subshell ([`crate::bash::ShellApi::exec_subshell_in`]).
/// A program (or a callout) a function or group job runs before its `exec`
/// is one the job waits for, and may wait for the shell: the job keeps its
/// virtual pid now; so does one a command substitution, subshell or
/// pipeline stage of the job runs ([`Kernel::bang_kin`]). Builtins decide
/// nothing: the job's lone program, or the one it `exec`s, settles at its
/// spawn ([`spawned_external`]); `eval`, `.` and `source` run their text
/// as the job's command would; and the job keeps its virtual pid when it
/// ends, or once it would make a reader of the pid wait
/// (`Shell::decide_waited_bangs`). A job that holds signals `kill` sent it
/// ([`Kernel::holds`]) keeps its virtual pid at a builtin too, as bash's
/// child has them before it runs one. Whether that settle has signals
/// `kill` held for the job to deliver first ([`Kernel::settle_bang`]).
#[cold]
#[inline(never)]
fn bang_dispatch(
	k: &mut Kernel,
	vpid: crate::bash::ids::Vpid,
	target: &Target,
	exec: bool,
) -> bool {
	let Some(bang) = k.bangs.iter_mut().find(|b| b.vproc == vpid) else {
		if matches!(target, Target::External(_) | Target::Interp(_) | Target::Tool(_))
			&& let Some(&(_, decider)) = k.bang_kin.iter().find(|&&(child, _)| child == vpid)
		{
			return k.settle_bang(decider, None);
		}
		return false;
	};
	// With signals `kill` held for the job, a builtin decides too.
	let held = bang.held != crate::bash::SigSet::EMPTY;
	let stage = bang.stage;
	match target {
		Target::Function(_) if stage.is_lone() => {
			bang.stage = BangStage::Exec;
			false
		},
		Target::Tool(_) if !exec && stage.is_lone() => {
			bang.stage = BangStage::Callout;
			false
		},
		// A refused spawn is retried (`Refused`, `Script`): that decides.
		Target::Intrinsic(IntrinsicId::Exec) | Target::Refused { .. } => false,
		Target::Function(_) if stage == BangStage::Exec => false,
		Target::External(_) | Target::Interp(_) if stage.is_lone() => false,
		Target::Intrinsic(_) if stage == BangStage::Exec && !held => false,
		_ if stage.is_lone() && !held => false,
		Target::External(_) | Target::Interp(_) if exec => false,
		_ => k.settle_bang(vpid, None),
	}
}

/// zsh's `BINF_PSPECIAL` and `BINF_ASSIGN` builtins: under `posixbuiltins`
/// their prefix assignments persist (unless run through `command`).
const fn zsh_pspecial(id: IntrinsicId) -> bool {
	matches!(
		id,
		IntrinsicId::Dot
			| IntrinsicId::Colon
			| IntrinsicId::Break
			| IntrinsicId::Continue
			| IntrinsicId::Declare
			| IntrinsicId::Eval
			| IntrinsicId::Exit
			| IntrinsicId::Export
			| IntrinsicId::Float
			| IntrinsicId::Integer
			| IntrinsicId::Local
			| IntrinsicId::Readonly
			| IntrinsicId::Return
			| IntrinsicId::Set
			| IntrinsicId::Shift
			| IntrinsicId::Source
			| IntrinsicId::Times
			| IntrinsicId::Trap
			| IntrinsicId::Typeset
			| IntrinsicId::Unset
	)
}

/// POSIX special builtins (in posix mode their prefix assignments persist,
/// they are found before functions and no function may take their name).
pub const fn is_special(id: IntrinsicId) -> bool {
	matches!(
		id,
		IntrinsicId::Break
			| IntrinsicId::Colon
			| IntrinsicId::Dot
			| IntrinsicId::Continue
			| IntrinsicId::Eval
			| IntrinsicId::Exec
			| IntrinsicId::Exit
			| IntrinsicId::Export
			| IntrinsicId::Readonly
			| IntrinsicId::Return
			| IntrinsicId::Set
			| IntrinsicId::Shift
			| IntrinsicId::Source
			| IntrinsicId::Times
			| IntrinsicId::Trap
			| IntrinsicId::Unset
	)
}

/// `. file args…` set the positional parameters in the builtin's scope:
/// when the file changed them (`set --`, `shift`), the change outlives the
/// file, as in bash; unchanged ones are dropped with the scope.
fn keep_sourced_positional(k: &mut Kernel, store: &mut dyn StateStore, vp: &mut Vproc) {
	let Some(e) = vp
		.frames
		.last()
		.and_then(|f| f.scratch.as_ref())
		.and_then(|s| s.exec.as_ref())
	else {
		return;
	};
	let operands = match e.argv.get(1..).unwrap_or_default() {
		[p, _, _, rest @ ..] if p.as_slice() == b"-p" => rest,
		[dd, _, rest @ ..] if dd.as_slice() == b"--" => rest,
		[_, rest @ ..] => rest,
		[] => &[],
	};
	if operands.is_empty() {
		return;
	}
	let Some(top) = state::scope_count(&k.root, vp).checked_sub(1) else {
		return;
	};
	let positional = match state::scope_positional(store, vp, top) {
		Ok(p) => p,
		Err(err) => {
			k.fail(err);
			return;
		},
	};
	if positional.as_deref() == Some(operands) {
		return;
	}
	// The parameters go one level down; the top scope keeps none.
	if let Some(params) = positional {
		state::set_scope_positional(&mut k.root, store, vp, top, None);
		state::set_positional(&mut k.root, store, vp, params);
	}
}

/// Wait for what the command started.
fn await_(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, op: Op, line: u32) -> Option<Flow> {
	let platform = k.engine.config().platform;
	let waiting = st(vp).waiting;
	// An external this vproc ran finished (a `SIGCHLD` trap owes a run).
	let mut reaped = false;
	let status = match waiting {
		// Back from a frame the builtin pushed: it runs again
		// (`Control::Resume`).
		Some(Awaited::Frame) if st(vp).resume => {
			let s = st(vp);
			s.resume = false;
			s.resumed += 1;
			s.waiting = None;
			s.stage = Stage::Dispatch;
			return None;
		},
		Some(Awaited::Frame) => {
			let status = vp.status;
			if matches!(st(vp).target, Some(Target::Intrinsic(IntrinsicId::Source | IntrinsicId::Dot)))
			{
				keep_sourced_positional(k, cx.store, vp);
			}
			// The name borrowed, not copied, per return; only the frame's end
			// ran since its last `CmdEnd`: the same reading (`Kernel::stamp`).
			if k.mask.contains(crate::bash::event::EventKind::FuncExit)
				&& let Some(Target::Function(name)) = current_exec(vp).and_then(|e| e.target.as_ref())
			{
				let t_ns = k.stamp(cx);
				let data = EventData::FuncExit { name: BStr::new(name), status };
				k.emit_op_at(cx, vp, op.node, data, t_ns);
			}
			// zsh's function wrappers (zsh/zprof, zsh/example) after the call.
			if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
				&& matches!(st(vp).target, Some(Target::Function(_)))
			{
				builtins::zsh_mod_zprof::leave(k, vp, cx);
				builtins::zsh_mod_example::leave(k, vp, cx);
				super::zle::comp::complete::wrap_leave(vp);
			}
			// zsh `exit` inside the call: its caller leaves in turn.
			if vp.zsh.is_some()
				&& let Some(pending) = exec::zsh_exit_pending(vp)
			{
				st(vp).control = Some(Transfer::Exit(pending, exec::Jump::Other));
			}
			status
		},
		Some(Awaited::Jobs { force }) => {
			let mut last = st(vp).status;
			let mut waited = None;
			let keep = keeps_statuses(k, cx, vp);
			while let Some(&v) = st(vp).wait_for.first() {
				// A job this shell copied from its parent (a command
				// substitution's, [`super::proc::Job::own`]) is no child
				// of it. bash's `wait_for_job` answers a finished foreground
				// one with its status at once, and one still running, foreground
				// or not, with the -1 of a process it cannot wait for (both
				// measured in bash 5.3.20). Waiting for its vproc would wait for
				// ever; a finished background copy goes on below, to the status
				// kept for it.
				if let Some(i) = vp.jobs.iter().rposition(|j| {
					j.vpid == v && !j.own() && (j.foreground || j.state == JobState::Running)
				}) {
					last = match vp.jobs.list[i].state {
						JobState::Done(s) => s,
						_ => -1,
					};
					if let Some(job) = vp.jobs.list.at_mut(i) {
						job.notified = true;
					}
					st(vp).wait_for.remove(0);
					continue;
				}
				// A foreground job (`wait %N`, [`super::proc::Job::foreground`])
				// ends as its processes, the shell's own children, end: bash's
				// `wait_for_job` waits for them, returns the job's status and
				// marks it reported.
				if let Some(job) = vp.jobs.foreground(v) {
					let pid = job.pid();
					let JobState::Done(s) = job.state else {
						let running = job
							.procs
							.as_deref()
							.and_then(|p| {
								p.list
									.iter()
									.find(|p| p.state == crate::bash::store::ProcState::Running)
							})
							.map_or(v, |p| p.vpid);
						if let Some(flow) = write_out(k, vp, cx, line) {
							return Some(flow);
						}
						return Some(Flow::Block(WaitKey::Proc(running)));
					};
					last = s;
					waited_notice(k, vp, cx, v, line);
					if let Some(job) = vp.jobs.foreground_mut(v) {
						job.notified = true;
					}
					super::killed::cleanup_dead_jobs(vp);
					waited = Some(pid);
					st(vp).wait_for.remove(0);
					continue;
				}
				// `wait -p` names the child by the pid the user knows (its
				// program's OS pid), read before the job is forgotten.
				let shown = vp.shown_pid(v);
				if let Some(s) = waited_status(k, vp, cx, v, keep) {
					last = s;
					waited_notice(k, vp, cx, v, line);
					forget_job(vp, v);
					// A posix `wait PID` forgets the status (`bgp_delete`).
					if !keep {
						state::forget_status(&mut k.root, cx.store, vp, v);
					}
					exec::reap_coproc(k, vp, cx, v);
				} else if let (false, Some(JobState::Stopped(sig))) =
					(force, vp.jobs.by_vpid(v).map(|j| j.state))
				{
					// bash with job control: a stop ends the wait for that job.
					last = sig.exit_status(platform);
				} else {
					// bash writes each job's notice as it reaps it (`wait_for`'s
					// `notify_and_cleanup`), before it waits for the next.
					if let Some(flow) = write_out(k, vp, cx, line) {
						return Some(flow);
					}
					return Some(Flow::Block(WaitKey::Proc(v)));
				}
				waited = Some(shown);
				st(vp).wait_for.remove(0);
			}
			if let Some(pid) = waited {
				waited_into(k, vp, cx, line, pid);
			}
			last
		},
		Some(Awaited::AllJobs { mut first }) => {
			// bash waits for the first job still running, again and again
			// (`wait_for_background_pids`): it reports that one, and drops a
			// later one that ended meanwhile unreported, as it drops one that
			// ended while it wrote a notice (still queued here: the write, not
			// the job, woke this pass); but not the job `$!` names, which
			// `mark_dead_jobs_as_notified` keeps for the next line's notice
			// (`jobs.c:5196`). The list holds the jobs running when `wait`
			// began, `$!` last: it ends in the pass that keeps it.
			let last = vp.last_bg;
			let bash = vp.mode.dialect() == crate::bash::ids::Dialect::Bash;
			let mut kept = None;
			let mut at = 0;
			while let Some(&v) = st(vp).wait_for.get(at) {
				// A job this shell's `kill` sent `KILL` while a stage was still
				// deciding its pid, possibly after another stage started running,
				// and that bash reaped before this `wait`
				// ([`super::proc::Job::held_kill`], no longer unreaped): bash's
				// processes of it were dead, so bash's `wait` did not wait for
				// it. Its stages here may still have to take the programs'
				// actual ends in. Pass its pending propagation by while ordinary
				// jobs remain: bash would already be waiting for the next running
				// job, not for this one. Synchronize below before `wait` returns,
				// without consuming or resetting first-job ownership.
				let reaped = vp
					.jobs
					.by_vpid(v)
					.filter(|j| bash && j.held_kill && !j.unreaped)
					.map(|j| j.state);
				if let Some(state) = reaped {
					if state == JobState::Running {
						at += 1;
						continue;
					}
					st(vp).wait_for.remove(at);
					continue;
				}
				let keep = !first
					&& last.is(v)
					&& (matches!(k.proc_state(cx.store, v), Some(super::ProcState::Exited(_)))
						|| known_status(vp, v).is_some());
				if keep {
					kept = Some(v);
				} else if waited_status(k, vp, cx, v, false).is_some() {
					if first {
						waited_notice(k, vp, cx, v, line);
					}
					exec::reap_coproc(k, vp, cx, v);
				} else if !matches!(vp.jobs.by_vpid(v).map(|j| j.state), Some(JobState::Stopped(_))) {
					// A job stopped meanwhile is skipped (job control). The
					// notices so far are out before the wait for this one.
					if let Some(flow) = write_out(k, vp, cx, line) {
						return Some(flow);
					}
					st(vp).waiting = Some(Awaited::AllJobs { first: true });
					return Some(Flow::Block(WaitKey::Proc(v)));
				}
				first = false;
				st(vp).waiting = Some(Awaited::AllJobs { first });
				st(vp).wait_for.remove(at);
			}
			// Only logically reaped held-KILL jobs with pending real exits
			// remain. Their propagation must finish, but cannot delay the real
			// waits above or turn a job that ended meanwhile into a first job.
			if let Some(&v) = st(vp).wait_for.first() {
				if let Some(flow) = write_out(k, vp, cx, line) {
					return Some(flow);
				}
				return Some(Flow::Block(WaitKey::Proc(v)));
			}
			// bash: `wait` forgets every finished job but the one `$!` names
			// (`mark_dead_jobs_as_notified`, `jobs.c:5196`; POSIX keeps the
			// last async status until it is waited for or reported), unless
			// this wait waited for it (its process is reaped by then, which
			// drops it here, as bash's `wait_for_single_pid` marks it
			// reported) or its status went elsewhere: one that ended before
			// the wait, or while it waited for another, the next line
			// reports. zsh forgets the `$!` job a signal ended.
			let done: Vec<crate::bash::ids::Vpid> = vp
				.jobs
				.iter()
				.filter(|j| match j.state {
					JobState::Done(status) if !j.foreground => {
						!last.is(j.vpid)
							|| (kept != Some(j.vpid)
								&& ((if bash { j.notified } else { status > 128 })
									|| !matches!(
										k.proc_state(cx.store, j.vpid),
										Some(super::ProcState::Exited(_))
									)))
					},
					_ => false,
				})
				.map(|j| j.vpid)
				.collect();
			// While no job may be deleted, `cleanup_dead_jobs` keeps them
			// (`jobs.c:1470`), marked reported as bash marks them
			// (`mark_dead_jobs_as_notified`, `wait_for_single_pid`): a later
			// `jobs -n` lists none of them ([`forget_job`]).
			let kept_list = vp.jobs_kept();
			for v in done {
				if !kept_list {
					k.proc_collect(cx.store, v);
				}
				forget_job(vp, v);
			}
			// `mark_dead_jobs_as_notified` marks the finished foreground jobs
			// too ([`super::proc::Job::foreground`]), whose processes the
			// shell took in already; the cleanup deletes them, but none while
			// no job may be deleted.
			if bash && vp.jobs.iter().any(|j| j.foreground) {
				vp.jobs.foreground_done_reported();
				super::killed::cleanup_dead_jobs(vp);
			}
			// And the statuses kept go (`bgp_clear`), frozen or not.
			state::clear_statuses(&mut k.root, cx.store, vp);
			st(vp).status
		},
		Some(Awaited::AnyJob { waited }) => {
			// While the job list is frozen, bash's `wait_for_any_job` returns
			// at once (`jobs.c:3465`): `wait -n` ends with 127. Its first pass
			// takes the first finished job not reported yet (`jobs.c:3470-3474`);
			// else it waits for a child, and then takes the first finished
			// job in job order, a reported one too (`jobs.c:3614-3619`): one a
			// function substitution or `lastpipe` marked reported but kept
			// comes back before the one that just ended.
			let frozen = vp.jobs_frozen();
			let (mut first, mut any, mut running, mut done) = (None, None, None, 0u32);
			if !frozen {
				for i in 0..st(vp).wait_for.len() {
					let v = st(vp).wait_for[i];
					let reported = vp
						.jobs
						.by_vpid(v)
						.is_some_and(|j| j.notified && matches!(j.state, JobState::Done(_)));
					let status = k.proc_state(cx.store, v).and_then(super::ProcState::exited);
					match status.or_else(|| known_status(vp, v)) {
						Some(s) => {
							done += 1;
							any.get_or_insert((v, s));
							if !reported {
								first.get_or_insert((v, s));
							}
						},
						None => {
							running.get_or_insert(v);
						},
					}
				}
			}
			// The second pass once a job finished since it blocked (a `CHLD`
			// trap's `wait` may have reported it meanwhile), not on any wake.
			let finished = match waited {
				Some(then) if done > then => any,
				Some(_) => None,
				None => first,
			};
			let Some((v, status)) = finished else {
				if let Some(v) = running {
					st(vp).waiting = Some(Awaited::AnyJob { waited: Some(waited.unwrap_or(done)) });
					return Some(Flow::Block(WaitKey::Proc(v)));
				}
				let s = st(vp);
				s.waiting = None;
				s.status = 127;
				s.stage = Stage::Output;
				return None;
			};
			let shown = vp.shown_pid(v);
			// Kept but in posix mode (`delete_job`'s `DEL_NOBGPID`).
			let keep = keeps_statuses(k, cx, vp);
			waited_status(k, vp, cx, v, keep);
			// No notice in a function substitution: bash marks the job
			// reported there (`jobs.c:3484-3492`).
			if !vp.jobs_kept() {
				waited_notice(k, vp, cx, v, line);
			}
			forget_job(vp, v);
			st(vp).wait_for.clear();
			exec::reap_coproc(k, vp, cx, v);
			waited_into(k, vp, cx, line, shown);
			status
		},
		Some(Awaited::Call(id)) => match k.results.remove(&id) {
			Some(CallOutcome::Exit(n)) => n,
			Some(CallOutcome::Signaled(sig)) => sig.exit_status(platform),
			Some(CallOutcome::Error(msg)) => {
				let tool = st(vp).argv[0].clone();
				k.diag(cx, vp, line, Diag::Tool { tool, msg });
				1
			},
			Some(CallOutcome::TooLong(code)) => {
				let asked = vp
					.runs
					.front()
					.filter(|run| run.too_long_to_host)
					.map(|run| run.id);
				if let Some(run) = asked {
					// The host hears of it, as of a refused `exec` of the run.
					k.exec_refusals
						.insert(run, super::ExecRefusal { errno: code, too_long: true });
				} else {
					// Nobody asked: the error is the tool's, as a refused start.
					let tool = st(vp).argv[0].clone();
					let err = std::io::Error::from_raw_os_error(code);
					let msg = BString::from(crate::bash::diag::strerror(&err).as_ref());
					k.diag(cx, vp, line, Diag::Tool { tool, msg });
				}
				126
			},
			None => return Some(Flow::Block(WaitKey::Call(id))),
		},
		Some(Awaited::Task(native)) => {
			let mut tcx = Context::from_waker(&k.waker);
			match &mut scratch(vp).live {
				Live::Task(task) => match task.poll(&mut tcx) {
					Poll::Ready(status) => status,
					Poll::Pending => return Some(Flow::Block(WaitKey::Task(native))),
				},
				_ => lost(k, vp, cx, op, line, Lost::Task { vpid: vp.vpid, native }),
			}
		},
		Some(Awaited::Ext { pid }) => {
			let replacing = matches!(st(vp).control, Some(Transfer::Exec));
			let run = vp.runs.front().map(|run| run.id);
			// Owned: a stop event below needs the kernel mutably.
			let waker = k.waker.clone();
			let mut tcx = Context::from_waker(&waker);
			// Stops and continues come first (job control, zsh's
			// `WUNTRACED`): the shell's own foreground job stopping is
			// suspended; anything else waits on.
			let exit = loop {
				let event = match &mut scratch(vp).live {
					Live::Ext(child) => child.poll_event(&mut tcx),
					_ => break None,
				};
				match event {
					Poll::Ready(ProcEvent::Exited(status)) => break Some(status),
					Poll::Ready(change) => {
						if let Some(flow) = super::jobctl::ext_event(k, cx, vp, change) {
							return Some(flow);
						}
					},
					Poll::Pending => return Some(Flow::Block(WaitKey::Ext { pid })),
				}
			};
			// Reaped now, before the drop below: what `time` reports.
			let usage = match &mut scratch(vp).live {
				Live::Ext(child) if exit.is_some() => child.usage(),
				_ => None,
			};
			if let Some(usage) = usage {
				vp.count_usage(&usage);
			}
			let killed = match exit {
				Some(ExitStatus::Signaled(sig)) => Some(sig),
				_ => None,
			};
			let status = match exit {
				Some(ExitStatus::Exited(code)) => {
					reaped = true;
					code
				},
				Some(ExitStatus::Signaled(sig)) => {
					reaped = true;
					if replacing && let Some(run) = run {
						k.exec_signals.insert(run, i32::from(sig.number(platform)));
					}
					sig.exit_status(platform)
				},
				Some(ExitStatus::SignaledRaw(signal)) => {
					reaped = true;
					if replacing && let Some(run) = run {
						k.exec_signals.insert(run, signal);
					}
					128 + signal
				},
				None => lost(k, vp, cx, op, line, Lost::Ext { vpid: vp.vpid, pid }),
			};
			// Its foreground job ([`super::proc::Job::foreground`]) is done,
			// reported where the list only marks (`notify_and_cleanup` under -1).
			if vp.jobs.iter().any(|j| j.foreground) {
				let marks = vp.freeze() == super::proc::Freeze::Marks;
				vp.jobs.external_ended(pid, status, killed, marks);
			}
			// The shell's process was the program it `exec`ed: bash and zsh
			// run no EXIT trap after it.
			if replacing && reaped {
				super::exec::spend_exit_trap(vp);
			}
			if reaped && vp.parent.is_none() && k.jobctl.has_pgrp() {
				// bash prints the command as it prints a job's (`p->command`,
				// [`super::exec::job_text`]); zsh its source text.
				let unit = vp.frames.last().and_then(|f| f.unit.clone());
				let text = match unit {
					Some(u) if vp.mode.dialect() == crate::bash::ids::Dialect::Bash => {
						super::exec::job_text(k, cx, vp, &u, op.node)
					},
					Some(u) => u
						.nodes
						.get(op.node as usize)
						.and_then(|n| u.source.get(n.lo as usize..n.hi as usize))
						.map_or_else(BString::default, BString::from),
					None => BString::default(),
				};
				super::jobctl::fg_done(k, cx, vp, killed, &text, None);
			}
			let in_place = st(vp).no_fork.in_place();
			if let (Some(sig), false) = (killed, replacing) {
				let end = super::killed::killed(k, cx, vp, op, pid, sig, in_place);
				// bash ran it with `exec`: its process is the command's. In a
				// subshell zsh ran in place of itself, that process is the
				// root's too ([`super::proc::VprocZsh::died_of`]). A bash
				// subshell that ran it with `exec` dies of the signal through
				// [`super::external_ended`] ([`super::killed::subshell_exec`]).
				if end.no_fork {
					let signal = i32::from(sig.number(platform));
					match run {
						Some(run) if vp.parent.is_none() => {
							k.exec_signals.insert(run, signal);
						},
						_ if vp.in_place() => vp.zsh_state().died_of = Some(signal),
						_ => {},
					}
				}
				st(vp).notice = end.notice.map(Box::new);
			}
			super::external_ended(k, vp, killed, replacing);
			// bash reaped every child that had ended as it waited for the
			// program.
			if reaped {
				vp.jobs.all_reaped();
			}
			// The program run in place has ended (or is lost): the process is
			// the shell's own again, with the shell's signal rules; a session
			// runs its next command ([`super::untrapped::program_ended`]).
			if vp.parent.is_none() || vp.in_place() {
				super::untrapped::program_ended(k, cx, vp);
			}
			status
		},
		None => st(vp).status,
	};
	if reaped {
		super::owe_chld(k, cx, vp, None, None, false);
	} else if matches!(waiting, Some(Awaited::AllJobs { .. } | Awaited::AnyJob { .. })) {
		super::trap_waited(vp);
	}
	// Tested first: a function call's wait holds none, and the assignment
	// would call the drop glue anyway.
	let live = &mut scratch(vp).live;
	if !matches!(live, Live::None) {
		*live = Live::None;
	}
	let s = st(vp);
	s.waiting = None;
	s.status = status;
	s.stage = Stage::Output;
	None
}

/// Drop the job led by `v` from the table once it was waited for (bash
/// `wait_for_job` marks it notified; `cleanup_dead_jobs` deletes it), and
/// the other finished jobs already reported (`wait_for`'s
/// `notify_and_cleanup`, [`super::killed::cleanup_dead_jobs`]).
fn forget_job(vp: &mut Vproc, v: crate::bash::ids::Vpid) {
	// While no job may be deleted (a frozen job list, a function
	// substitution), `delete_job` keeps it (`jobs.c:1492`), marked reported:
	// a `wait` a trap interrupted still finds it, and prints no notice; the
	// next cleanup once that is over deletes it.
	if vp.jobs_kept() {
		if let Some(job) = vp.jobs.by_vpid_mut(v) {
			job.notified = true;
		}
		return;
	}
	if let Some(number) = vp.jobs.by_vpid(v).map(|j| j.number) {
		vp.jobs.remove(number);
	}
	super::killed::cleanup_dead_jobs(vp);
}

/// Whether `wait` keeps the statuses it collects for a later `wait PID`
/// (bash's bgp list): bash outside posix mode, where `wait` forgets a
/// status it returns (`bgp_delete`, `DEL_NOBGPID`). zsh keeps none.
fn keeps_statuses(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> bool {
	vp.mode.dialect() == crate::bash::ids::Dialect::Bash
		&& !state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Posix)
			.unwrap_or(false)
}

/// The status of child `v` that `wait` waits for, once it ended. A child
/// whose job left the table answers with the status kept for it (bash
/// `wait_for_single_pid`'s `bgp_search`: a job `disown` dropped while it
/// ran keeps 0), its own record collected. Else its process's, collected
/// now and, with `keep`, kept for a later `wait PID` ([`keeps_statuses`]);
/// else as [`known_status`] has it; `None` while it runs.
fn waited_status(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	v: crate::bash::ids::Vpid,
	keep: bool,
) -> Option<i32> {
	if vp.jobs.by_vpid(v).is_none()
		&& let Some(kept) = vp.jobs.bgp_search(v)
	{
		let _ = k.proc_collect(cx.store, v);
		return Some(kept);
	}
	if let Some(status) = k.proc_collect(cx.store, v) {
		if keep {
			let pid = vp.shown_pid(v);
			state::save_status(&mut k.root, cx.store, vp, v, pid, status);
		}
		return Some(status);
	}
	known_status(vp, v)
}

/// The status of child `v` whose process was collected: its finished job's
/// in the table (the job's process, which bash's `wait_for` reads), else
/// the one kept ([`super::proc::JobTable::bgp`], bash `bgp_search`).
fn known_status(vp: &Vproc, v: crate::bash::ids::Vpid) -> Option<i32> {
	match vp.jobs.by_vpid(v).map(|j| j.state) {
		Some(JobState::Done(status)) => Some(status),
		_ => vp.jobs.bgp_search(v),
	}
}

/// `wait` waited for job vproc `v`: bash's notice of the job when a signal
/// killed it ([`super::killed::waited`]), queued for the command's own
/// standard error; `wait` writes it ([`write_out`]) before it blocks on its
/// next job.
fn waited_notice(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	v: crate::bash::ids::Vpid,
	line: u32,
) {
	if let Some(bytes) = super::killed::waited(k, cx, vp, v, line) {
		st(vp).writes.push_back(PendingWrite::new(2, bytes.into()));
	}
}

/// `wait -p var`: assign the waited child's pid (as `$!` showed it).
fn waited_into(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32, pid: u32) {
	let Some(name) = st(vp).wait_into.take() else {
		return;
	};
	let (base, index) = builtins::split_subscript(&name);
	let lhs = Lhs { name: base, index, append: false };
	let value = AssignValue::Scalar(BString::from(pid.to_string()));
	if let Err(d) = builtins::set_value(k, cx, vp, lhs, value, Level::Dynamic) {
		k.diag(cx, vp, line, d);
	}
}

/// What is queued, out in order: the shell's own diagnostics
/// ([`exec::flush_out`]), then the command's output ([`output`]). The flow
/// to return while a write would block; a write that blocked partway keeps
/// its progress (`PendingWrite::off`) for the next call.
fn write_out(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32) -> Option<Flow> {
	if let Some(fd) = exec::flush_out(k, vp) {
		return Some(Flow::Block(WaitKey::Write { fd }));
	}
	output(k, vp, cx, line)
}

/// Write the command's own output in order (pollable). A write is done once
/// its bytes are handed off and the object that took them has settled its
/// own chunks ([`crate::bash::File::poll_settle_marked`], the entry's
/// [`HandedOff`](super::proc::HandedOff)): a host file's writer thread takes
/// a chunk at once and writes it later, so the settle is where that write
/// fails, and its error, and only its, is this command's, as a write error
/// is. The chunk handed off last settles before the next one goes (the
/// thread is idle for that hand-off anyway), so a command stops at its first
/// failed chunk, as bash stops at its first failed `write(2)`.
fn output(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32) -> Option<Flow> {
	// Most commands queued nothing: no waker (two atomic ops) for them.
	st(vp).writes.front()?;
	let waker = k.waker.clone();
	let mut tcx = Context::from_waker(&waker);
	loop {
		let fd = st(vp).writes.front()?.fd;
		let handle = vp.fds.handle(fd);
		let pending = st(vp).writes.front_mut().expect("checked");
		let done = pending.off >= pending.bytes.len();
		// The chunk handed off last is out before the next one goes; what
		// another object took (the fd was restored in between) is out there
		// before the rest goes to this one.
		let settled = match &pending.handed.file {
			Some(held) if done || !held.same(&handle) || pending.handed.mark.is_some() => {
				match held.poll_settle_marked(&mut tcx, pending.handed.mark.as_slice()) {
					Poll::Ready(result) => Some(result),
					Poll::Pending => return Some(Flow::Block(WaitKey::Write { fd })),
				}
			},
			_ => None,
		};
		match settled {
			Some(Err(err)) => {
				if let Some(flow) = write_failed(k, vp, cx, line, fd, err) {
					return Some(flow);
				}
				continue;
			},
			Some(Ok(())) => pending.handed = super::proc::HandedOff::default(),
			None => {},
		}
		if done {
			// A job held back behind this output runs on now (bash `bg`;
			// `fg` gives it the terminal first).
			if let Some(w) = st(vp).writes.pop_front() {
				resume(k, vp, cx, w.fg, w.cont);
			}
			continue;
		}
		match handle.poll_write_marked(&mut tcx, &pending.bytes[pending.off..]) {
			Poll::Ready(Ok((written, mark))) if written > 0 => {
				pending.off += written;
				pending.handed.mark = mark;
				pending.handed.file.get_or_insert(handle);
			},
			Poll::Ready(res) => {
				let err = res
					.err()
					.unwrap_or_else(|| std::io::ErrorKind::WriteZero.into());
				if let Some(flow) = write_failed(k, vp, cx, line, fd, err) {
					return Some(flow);
				}
			},
			Poll::Pending => return Some(Flow::Block(WaitKey::Write { fd })),
		}
	}
}

/// The job an entry of the command's output held back, now that what was
/// queued before it is out ([`PendingWrite::then_continue`],
/// [`PendingWrite::then_foreground`]): `fg`'s job takes the terminal, then
/// a job that was stopped is continued. An `fg` job that stopped or ended
/// while its line went out (a signal from elsewhere, a running job's end)
/// is left alone: that ended its wait, and the terminal stays the shell's.
fn resume(
	k: &mut Kernel,
	vp: &Vproc,
	cx: &mut Cx<'_>,
	fg: Option<crate::bash::ids::Vpid>,
	cont: Option<crate::bash::ids::JobId>,
) {
	if let Some(leader) = fg {
		if !vp
			.jobs
			.by_vpid(leader)
			.is_some_and(|j| j.state == JobState::Running)
		{
			return;
		}
		super::jobctl::give_terminal(k, cx, leader);
	}
	if let Some(id) = cont {
		super::jobctl::continue_job(k, id);
	}
}

/// A failed write of a zsh builtin's output to `fd`: `bin_print`'s
/// `CLOSE_CLEANLY` (`print`/`echo`/`printf` fail with `NAME: write
/// error`, but for `EBADF` on standard output), `zpty -w`'s line for the
/// pty (`ptywrite` fails with 1, no message), then `execcmd`'s check of
/// `stdout` when the command did not redirect fd 1 (`write error`, the
/// status kept).
fn zsh_write_error(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	fd: i32,
	err: &std::io::Error,
) {
	let mut text = crate::bash::diag::strerror(err).into_owned();
	let ebadf = text == "Bad file descriptor";
	if let Some(c) = text.get_mut(..1) {
		c.make_ascii_lowercase();
	}
	let msg = format!("write error: {text}");
	let redirected = scratch(vp)
		.io
		.as_ref()
		.is_some_and(|io| io.saved.iter().any(|s| s.fd == 1));
	let state = st(vp);
	let print = matches!(
		state.target,
		Some(Target::Intrinsic(IntrinsicId::Print | IntrinsicId::Echo | IntrinsicId::Printf))
	);
	// zsh's `ptywritestr` gives `fin + 1` for a write that failed once the
	// command has ended with nothing written, and `ptywrite` then returns 1.
	// A status the command already has (an empty string) stays. Its output
	// to fd 1 (`zpty -r` without a parameter) is checked below as any
	// command's.
	if fd != 1 && state.status == 0 && state.target == Some(Target::Intrinsic(IntrinsicId::Zpty)) {
		state.status = 1;
	}
	let mut diags = Vec::new();
	if print && (fd != 1 || !ebadf) {
		state.status = 1;
		let cmd = Cow::Owned(String::from_utf8_lossy(&state.argv[0]).into_owned());
		diags.push(Diag::Prefixed { cmd, diag: Box::new(Diag::Usage { msg: msg.clone().into() }) });
	}
	if fd == 1 && !redirected {
		diags.push(Diag::Usage { msg: msg.into() });
	}
	for d in diags {
		let bytes = k.render_diag(cx, vp, line, &d);
		st(vp).writes.push_back(PendingWrite::new(2, bytes.into()));
	}
}

/// A take-in builtin (`jobs`, `fg`, `bg`, `disown`) takes in the exits
/// already available ([`super::builtins::jobs::take_in_exits`]) before the
/// command's redirections are applied, so a snapshot while it waits for the
/// answer strands no redirect to a host file: a restore loses such an fd, and
/// the builtin writing to it on resume would fail with `EBADF`. It parks on the
/// first job still to settle, as the builtin does, and leaves the answer for
/// the builtin's own [`super::builtins::jobs::take_in_exits`] to consume at
/// dispatch. `None`: nothing to wait for, so the redirections proceed.
fn take_in_before_redirect(k: &mut Kernel, vp: &mut Vproc) -> Option<Flow> {
	let takes_in = st(vp).argv.first().is_some_and(|a| {
		matches!(
			IntrinsicId::from_name(a),
			Some(IntrinsicId::Jobs | IntrinsicId::Fg | IntrinsicId::Bg | IntrinsicId::Disown)
		)
	});
	if !takes_in || k.took_exits(vp.vpid) {
		return None;
	}
	let job = vp
		.jobs
		.iter()
		.find(|j| j.own() && !matches!(j.state, JobState::Done(_)))
		.map(|j| j.vpid)?;
	if !k.exits_asked.contains(&vp.vpid) {
		k.ask_exits(vp.vpid);
	}
	Some(Flow::Block(WaitKey::Proc(job)))
}

/// A write to `fd` failed: drop what is queued for it, and report the error
/// as the command's (bash's `write error`, zsh's through
/// [`zsh_write_error`]), or end the shell on `SIGPIPE`. A failed write to
/// fd 2 is dropped without a report.
fn write_failed(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	fd: i32,
	err: std::io::Error,
) -> Option<Flow> {
	// A job held back behind the output still runs on once the rest is out.
	st(vp)
		.writes
		.retain(|queued| queued.fd != fd || queued.cont.is_some() || queued.fg.is_some());
	if fd == 2 {
		return None;
	}
	if err.kind() == std::io::ErrorKind::BrokenPipe && !sigpipe_ignored(cx.store, vp) {
		// The virtual SIGPIPE ends this shell silently, as it ends
		// a bash pipeline child.
		let platform = k.engine.config().platform;
		let status = crate::bash::signal::Signal::Pipe.exit_status(platform);
		return Some(Flow::Exit(status, exec::Jump::Direct));
	}
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		zsh_write_error(k, vp, cx, line, fd, &err);
		return None;
	}
	let state = st(vp);
	// bash's `help` does not check its writes.
	if state.target == Some(Target::Intrinsic(IntrinsicId::Help)) {
		return None;
	}
	let cmd = Cow::Owned(String::from_utf8_lossy(&state.argv[0]).into_owned());
	state.status = 1;
	// Through the command's own fd 2 (`2>&1 >&4`), while its
	// redirections are in place.
	let bytes = k.render_diag(cx, vp, line, &Diag::WriteError { cmd, err });
	st(vp).writes.push_back(PendingWrite::new(2, bytes.into()));
	None
}

/// Whether `SIGPIPE` is ignored (`trap '' PIPE`), so a write to a pipe
/// without readers reports `Broken pipe` instead of ending the shell.
fn sigpipe_ignored(store: &mut dyn StateStore, vp: &Vproc) -> bool {
	let key = Key::Trap(crate::bash::store::TrapKey::Signal(crate::bash::signal::Signal::Pipe));
	matches!(
		state::record(store, vp, key),
		Ok(Some(Record::Trap { action, .. })) if action.is_empty()
	)
}

/// Report the command and leave the op (or transfer control).
fn finish(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, op: Op) -> Flow {
	let e = st(vp);
	let (status, t0, control) = (e.status, e.t0, e.control);
	let notice = e.notice.take();
	let waited = e.sub_status.is_some();
	let in_shell = matches!(e.target, Some(Target::Function(_) | Target::Intrinsic(_)));
	let external = matches!(
		e.target,
		Some(Target::External(_) | Target::Interp(_) | Target::Script(_) | Target::Refused { .. })
	);
	// A command substitution ran in it: zsh waited for its child.
	if waited && vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		exec::zsh_stage_waited(vp);
	}
	// bash's `return` jumps out before its status reaches `$?` or
	// `PIPESTATUS` (it sets only `return_catch_value`): the function's or
	// `.` file's RETURN trap sees them as they were ([`Flow::Return`]).
	let returns = matches!(control, Some(Transfer::Return(_)))
		&& vp.mode.dialect() == crate::bash::ids::Dialect::Bash;
	if !returns {
		vp.status = status;
		// bash's in-shell read of `$(< file)` runs no command: `PIPESTATUS`
		// stays the last pipeline's (`false | true; echo "$(< f)"
		// "${PIPESTATUS[@]}"` prints `… 1 0`).
		if op.flags & ir::Op::CAT == 0 {
			vp.pipestatus.clear();
			vp.pipestatus.push(status);
		}
	}
	// A simple command ended: bash's `this_command_name` is empty
	// (`execute_simple_command`, execute_cmd.c:4952).
	vp.command_name = None;
	// An external the host refused, or ran as a script, ended without a
	// program's end: its foreground job ([`super::proc::Job::foreground`])
	// ends with the command's status.
	if external && vp.jobs.pending_external_mut().is_some() {
		let marks = vp.freeze() == super::proc::Freeze::Marks;
		if let Some(job) = vp.jobs.pending_external_mut() {
			job.state = JobState::Done(status);
			job.notified = marks;
		}
	}
	if k.mask.contains(crate::bash::event::EventKind::CmdEnd) {
		// One fresh reading for the duration and the event's stamp; the
		// next command's `CmdStart` may share it.
		let end = k.read_clock(cx);
		let dur_ns = if t0 > 0 { end.saturating_sub(t0) } else { 0 };
		let data = EventData::CmdEnd { status, dur_ns, pipestatus: &[] };
		k.emit_op_at(cx, vp, op.node, data, end);
	}
	// `exit` jumps while its own redirections are in effect: bash's
	// `time_command` reports through them (`time exit 3 2>/dev/null` prints
	// nothing), so the report goes out before they are undone below. A
	// posix special builtin's `ERREXIT` (its usage error, or a redirection
	// of its that failed) comes after bash's `execute_builtin_or_function`
	// undid the builtin's redirections (execute_cmd.c:5687-5693, and
	// `undo_partial_redirects`; the jump is at execute_cmd.c:1004 and 4872):
	// its report goes through the redirections outside the command. A
	// `break` with a non-numeric count runs bash's `top_level_cleanup`
	// first ([`exec::Jump::Cleanup`]).
	if let Some(Transfer::Exit(_, jump)) = control {
		if jump == exec::Jump::Errexit {
			undo_own_redirections(vp);
		}
		exec::report_jump(k, vp, cx, 0, jump);
	}
	let sc = vp
		.frames
		.last_mut()
		.and_then(|f| f.scratch.take())
		.expect("exec scratch");
	exec::drop_scratch(&mut k.root, cx.store, vp, sc);
	// bash writes it from the shell, after the command's redirections,
	// which only its child had.
	if let Some(bytes) = notice {
		vp.out.push_back(PendingWrite::new(2, *bytes));
	}
	if k.mask.bits() != 0 {
		vp.fds.set_command_tag(None);
	}
	if status != 0 && in_shell && vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		print_exit_value(k, vp, cx, status);
	}
	match control {
		None => Flow::Next,
		Some(Transfer::Return(n)) => Flow::Return(n),
		Some(Transfer::Break { n, cont }) => Flow::Break { n, cont },
		Some(Transfer::Exit(n, jump)) => Flow::Exit(n, jump),
		Some(Transfer::DiscardAll(n)) => cleanup_discard(k, vp, cx, n),
		Some(Transfer::Discard(n)) => plain_discard(k, vp, cx, n),
		Some(Transfer::Exec) => {
			// The program replaced the shell (or `exec` failed and the shell
			// exits, `exit_shell` with no jump): bash's `time` around it
			// never reports. zsh leaves by `_exit` or `realexit` whatever ran
			// (exec.c:829, 4186): no `EXIT` trap.
			exec::drop_times(vp);
			if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
				exec::spend_exit_trap(vp);
			}
			Flow::Exit(status, exec::Jump::Direct)
		},
	}
}

/// Restore the fds the current command's own redirections replaced
/// (latest first), before the scratch that saved them is dropped.
fn undo_own_redirections(vp: &mut Vproc) {
	if let Some(io) = vp
		.frames
		.last_mut()
		.and_then(|f| f.scratch.as_mut())
		.and_then(|sc| sc.io.as_mut())
	{
		for s in io.saved.drain(..).rev() {
			vp.fds.set(s.fd, s.prev);
		}
	}
}

/// The flow of a command abandoned after bash runs every unwind-protect
/// (`top_level_cleanup`, or `run_unwind_protects` alone): a builtin's
/// arithmetic subscript error, integer value error or extra arguments
/// (`no_args`), a function past `FUNCNEST`. Running every unwind-protect
/// restores each `parse_and_execute`'s saved jump target, so the jump passes
/// every `eval`, `.` and trap action to the run's own top
/// ([`Flow::DiscardTop`]): a `-c` string ends, a script goes on with its next
/// line. zsh: a builtin's `zerr` (`errflag`) unwinds through `zsh_discard`
/// (always-lists run, the builtin's status stays).
fn cleanup_discard(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, n: i32) -> Flow {
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		return Flow::Discard(n);
	}
	let flow = Flow::DiscardTop(n);
	exec::jump_out(k, cx, vp, true, &flow);
	flow
}

/// The flow of a command bash abandons while it still expands its words
/// (`exp_jump_to_top_level (DISCARD)`: a declaration's compound word whose
/// `make_internal_declare` or assignment fails). A plain discard, not
/// [`cleanup_discard`]'s: `top_level_cleanup` runs only at a script's own
/// level ([`exec::jump_out`]), and the innermost `parse_and_execute` (the
/// script, `-c`, `eval`, `.`) catches the jump and goes on with its next
/// command ([`Flow::Discard`]).
fn plain_discard(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, n: i32) -> Flow {
	let flow = Flow::Discard(n);
	exec::jump_out(k, cx, vp, false, &flow);
	flow
}

/// zsh `execcmd`/`execshfunc` under `printexitvalue` with `shinstdin`: a
/// builtin or function run in this shell (not a subshell) that failed
/// reports `zsh: exit N` on stderr.
#[inline(never)]
fn print_exit_value(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, status: i32) {
	let on = |k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc, o| {
		state::zsh_option(&mut k.root, cx.store, vp, o).unwrap_or(false)
	};
	if super::subshell_depth(vp) == 0
		&& on(k, cx, vp, ZshOpt::Printexitvalue)
		&& on(k, cx, vp, ZshOpt::Shinstdin)
	{
		let bytes = BString::from(format!("zsh: exit {status}\n"));
		vp.out.push_back(PendingWrite::new(2, bytes));
	}
}

/// A task or external that did not survive a restore: status 137.
fn lost(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, op: Op, line: u32, what: Lost) -> i32 {
	k.emit_op(cx, vp, op.node, EventData::Lost { lost: &what });
	let name = st(vp).argv[0].clone();
	k.diag(cx, vp, line, Diag::Lost { name });
	137
}

/// Maximum prefix bytes read when inspecting `#!` interpreters or binary
/// headers on failed/non-native execution.
pub(super) const EXEC_HEADER_PROBE_BYTES: usize = 1024;

/// The OS refused to execute a file without `#!` (`ENOEXEC`; Windows
/// `ERROR_BAD_EXE_FORMAT`).
fn is_enoexec(err: &std::io::Error, platform: crate::bash::ids::Platform) -> bool {
	let code = if platform == crate::bash::ids::Platform::Windows {
		193
	} else {
		8
	};
	err.raw_os_error() == Some(code)
}

/// Whether `err` is an OS out-of-memory or commit-limit spawn refusal.
///
/// Rust maps Unix `ENOMEM` to [`std::io::ErrorKind::OutOfMemory`], while
/// Windows `CreateProcessW` surfaces `ERROR_NOT_ENOUGH_MEMORY` (8),
/// `ERROR_OUTOFMEMORY` (14) and `ERROR_COMMITMENT_LIMIT` (1455) as
/// uncategorized raw OS errors.
fn is_spawn_oom(err: &std::io::Error, platform: crate::bash::ids::Platform) -> bool {
	if matches!(err.kind(), std::io::ErrorKind::OutOfMemory) {
		return true;
	}
	matches!(
		(platform, err.raw_os_error()),
		(crate::bash::ids::Platform::Windows, Some(8 | 14 | 1455))
	)
}

/// bash `check_binary_file`: a NUL before the first newline in the first
/// 80 bytes.
fn looks_binary(text: &[u8]) -> bool {
	let head = &text[..text.len().min(80)];
	let line = head
		.iter()
		.position(|&c| c == b'\n')
		.map_or(head, |i| &head[..i]);
	line.contains(&0)
}

/// Run a text file the OS would not execute as a script, as bash does: a
/// new shell started from the command's environment
/// ([`super::nested::start_script`]); wait for it.
fn run_script_file(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	path: BString,
) -> Option<Flow> {
	let head_req = Probe::ReadHead { path: path.clone(), max: EXEC_HEADER_PROBE_BYTES };
	let head = match command_probe(k, cx, vp, &head_req) {
		Err(key) => return Some(Flow::Block(key)),
		Ok(ProbeResult::Bytes(Ok(head))) => head,
		Ok(ProbeResult::Bytes(Err(msg))) => {
			let name = st(vp).argv[0].clone();
			k.diag(cx, vp, line, Diag::Usage { msg: format!("{name}: {msg}").into() });
			let s = st(vp);
			s.status = 126;
			s.stage = Stage::Finish;
			exec_failed(k, cx, vp);
			return None;
		},
		Ok(_) => BString::default(),
	};
	if looks_binary(&head) {
		let name = st(vp).argv[0].clone();
		k.diag(cx, vp, line, Diag::BinaryFile { name });
		let s = st(vp);
		s.status = 126;
		s.stage = Stage::Finish;
		exec_failed(k, cx, vp);
		return None;
	}
	let text = if head.len() < EXEC_HEADER_PROBE_BYTES || probe::dev_fd(&path).is_some() {
		head
	} else {
		match command_probe(k, cx, vp, &Probe::Read { path: path.clone() }) {
			Err(key) => return Some(Flow::Block(key)),
			Ok(ProbeResult::Bytes(Ok(text))) => text,
			Ok(ProbeResult::Bytes(Err(msg))) => {
				let name = st(vp).argv[0].clone();
				k.diag(cx, vp, line, Diag::Usage { msg: format!("{name}: {msg}").into() });
				let s = st(vp);
				s.status = 126;
				s.stage = Stage::Finish;
				exec_failed(k, cx, vp);
				return None;
			},
			Ok(_) => BString::default(),
		}
	};
	// The environment the program would have been given (`exec -c`: none).
	let env = if st(vp).exec_as.as_ref().is_some_and(|e| e.clear_env) {
		EnvView::new(Vec::new())
	} else {
		match build_env(k, cx, vp) {
			Ok(env) => env,
			Err(err) => {
				k.fail(err);
				return Some(Flow::Discard(1));
			},
		}
	};
	// `$0` is the file bash tried: a name with `/` as written, else the
	// PATH (or hash table) result.
	let name = st(vp).argv[0].clone();
	let file = if names_path(k, &name) { name } else { path };
	super::nested::start_script(k, vp, cx, &env, &file, &text)
}

/// The answer to `probe` for the command running in `vp` (cached in its
/// scratch, so a re-run after a wake asks once); `Err` is the wait key.
pub fn command_probe(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	probe: &Probe,
) -> Result<ProbeResult, WaitKey> {
	let mut sc = exec::take_scratch(vp);
	let answer = match probe::cached(&sc, probe) {
		Some(r) => Ok(r.clone()),
		None => probe::perform(k, cx, vp, &mut sc, probe),
	};
	vp.frames.last_mut().expect("frame").scratch = Some(sc);
	answer
}

/// After a command failed to run (not found, refused, not started): bash
/// forked for it, and its child reported the failure and exited, which owes
/// a `CHLD` trap run as any child's end does, reaped by bash's own wait for
/// it (`forked` of [`super::owe_chld`]). After a
/// failed `exec command`, which forked nothing: the shell exits with the
/// failure status (`Transfer::Exec`), unless it is not a subshell and
/// `execfail` is set or it is interactive (bash's `no_exit_on_failed_exec`).
/// Then it goes on, and the command's redirections are undone.
fn exec_failed(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) {
	if st(vp).exec_as.is_none() {
		super::owe_chld(k, cx, vp, None, None, true);
		return;
	}
	if super::nested::in_subshell(cx.store, vp) {
		return;
	}
	let execfail = state::option(&mut k.root, cx.store, vp, crate::bash::store::OptId::Execfail)
		.unwrap_or(false);
	let interactive = matches!(
		state::record(cx.store, vp, Key::Misc(MiscKey::Interactive)),
		Ok(Some(Record::Misc(v))) if v.as_slice() == b"1"
	);
	if execfail || interactive {
		st(vp).control = None;
	}
}

/// The not-found hook function of `vp`'s dialect: bash's
/// `command_not_found_handle`, zsh's `command_not_found_handler`.
fn not_found_hook_name(vp: &Vproc) -> &'static [u8] {
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		b"command_not_found_handler"
	} else {
		b"command_not_found_handle"
	}
}

/// Whether `hook` is the function running (it does not handle itself).
fn in_not_found_hook(vp: &Vproc, hook: &[u8]) -> bool {
	vp.frames
		.iter()
		.any(|f| matches!(&f.kind, FrameKind::Function { name, .. } if name.as_slice() == hook))
}

/// Whether a not-found hook would handle a missing command (it is defined
/// and not the one running): it wins over [`crate::bash::Host::fallback`],
/// as on a system whose tools are missing.
fn has_not_found_hook(cx: &mut Cx<'_>, vp: &Vproc) -> bool {
	let hook = not_found_hook_name(vp);
	!in_not_found_hook(vp, hook)
		&& matches!(
			state::record(cx.store, vp, Key::Func(BStr::new(hook))),
			Ok(Some(Record::Func { .. }))
		)
}

/// bash's `command_not_found_handle` (zsh's `command_not_found_handler`,
/// zsh `commandnotfound` in the forked child): when that function exists
/// (and is not the one running), it runs in a subshell with the command's
/// words as its arguments, and its status is the command's. `None`: no
/// handler, else the flow that waits for it.
fn not_found_hook(k: &mut Kernel, vp: &mut Vproc, cx: &mut Cx<'_>, line: u32) -> Option<Flow> {
	let hook = not_found_hook_name(vp);
	if in_not_found_hook(vp, hook) {
		return None;
	}
	match state::record(cx.store, vp, Key::Func(BStr::new(hook))) {
		Ok(Some(Record::Func { .. })) => {},
		Ok(_) => return None,
		Err(err) => {
			k.fail(err);
			return Some(Flow::Discard(1));
		},
	}
	// zsh `execute` names the command by `exec -a`/`-l` and `ARGV0` before
	// it looks the command up, so the handler gets that name (exec.c:704,
	// 761, 825); bash's handler gets the words as typed.
	let mut argv = st(vp).argv.clone();
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		let exec_as = st(vp).exec_as.clone();
		argv = spawn_argv(&argv, exec_as.as_deref());
		let env = if exec_as.as_ref().is_some_and(|e| e.clear_env) {
			EnvView::new(Vec::new())
		} else {
			match build_env(k, cx, vp) {
				Ok(env) => env,
				Err(err) => {
					k.fail(err);
					return Some(Flow::Discard(1));
				},
			}
		};
		argv = zsh_argv0(k, cx, vp, argv, env).0;
	}
	// Quoted: the shell calls the function itself, so no alias of its
	// name applies (zsh `commandnotfound`, exec.c:619).
	let mut text = BString::from(b"'".as_slice());
	text.extend_from_slice(hook);
	text.push(b'\'');
	for word in &argv {
		text.extend_from_slice(b" '");
		for &c in word.iter() {
			if c == b'\'' {
				text.extend_from_slice(b"'\\''");
			} else {
				text.push(c);
			}
		}
		text.push(b'\'');
	}
	text.push(b'\n');
	if let Some(flow) = super::exec::fork_failed(k, vp, cx, 1, line) {
		return Some(flow);
	}
	let mut child = vp.child_text(k, cx.store, &text, line, vp.fds.clone());
	// zsh closed the trace's descriptor in the child (exec.c:731): the
	// copy of standard error it made as the command began under `xtrace`
	// (exec.c:3623).
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh && xtrace::on(k, cx, vp) {
		child.zsh_state().trace_closed = Some(false);
	}
	// The command's own fork: bash and zsh keep the loop level.
	child.outer_loops = super::exec::fork_loops(vp, true);
	// bash runs the hook in `execute_disk_command`'s child, which keeps the
	// shell's `SUBSHELL_RESETTRAP` as it was (jobs.c:2350 adds another flag).
	child.own_traps = child
		.own_traps
		.with_reset_pending(vp.own_traps.reset_pending());
	let vpid = child.vpid;
	k.emit_op(cx, vp, 0, EventData::Subshell { child: vpid, script_file: false });
	k.spawned.push(Box::new(child));
	let s = st(vp);
	s.wait_for = vec![vpid];
	s.waiting = Some(Awaited::Jobs { force: true });
	s.stage = Stage::Await;
	Some(Flow::Block(WaitKey::Proc(vpid)))
}

/// The `#!` interpreter of `text` as bash's `getinterp` reads it (a
/// trailing CR shown as `^M`).
fn interpreter(text: &[u8]) -> BString {
	let line = text
		.get(2..)
		.unwrap_or_default()
		.split(|&c| c == b'\n')
		.next()
		.unwrap_or_default();
	let start = line
		.iter()
		.position(|c| !matches!(c, b' ' | b'\t'))
		.unwrap_or(line.len());
	let rest = &line[start..];
	let end = rest
		.iter()
		.position(|c| matches!(c, b' ' | b'\t'))
		.unwrap_or(rest.len());
	let mut interp = BString::from(&rest[..end]);
	if interp.last() == Some(&b'\r') {
		interp.pop();
		interp.extend_from_slice(b"^M");
	}
	interp
}

/// zsh `execute`'s report of a refused exec: `%e: NAME` with the name as
/// written; 126 for `EACCES` and `ENOEXEC`, else 127.
fn zsh_exec_failure(
	vp: &mut Vproc,
	err: &std::io::Error,
	platform: crate::bash::Platform,
) -> (Diag, i32) {
	let name = st(vp).argv[0].clone();
	let msg = format!("{}: {name}", super::redir::zsh_errno(err)).into();
	let status = if err.kind() == std::io::ErrorKind::PermissionDenied || is_enoexec(err, platform) {
		126
	} else {
		127
	};
	(Diag::Usage { msg }, status)
}

/// The OS refused to run the program because a process holds it open for
/// writing (`ETXTBSY`).
#[cfg(unix)]
fn is_busy(err: &std::io::Error) -> bool {
	err.raw_os_error() == Some(libc::ETXTBSY)
}

/// Elsewhere no kernel refuses a program held open for writing.
#[cfg(not(unix))]
const fn is_busy(_err: &std::io::Error) -> bool {
	false
}

/// What the spawn of `vproc`'s external does with a busy program
/// ([`OnBusy`]): the external that gives a background job its `$!`
/// (`bang_dispatch` let it through) fails at once, then, its refusal
/// rendered ([`BusySpawn`]), asks for a process that waits itself, as
/// bash's forked child is `$!` before its exec. One that applies its own
/// redirections already is such a process.
fn on_busy(k: &Kernel, vproc: crate::bash::ids::Vpid, child_redirs: bool) -> OnBusy {
	match k.busy.iter().find(|(v, _)| *v == vproc) {
		Some((_, BusySpawn::Child(child))) => child.clone(),
		_ if !child_redirs && k.bangs.iter().any(|b| b.vproc == vproc) => OnBusy::Fail,
		_ => OnBusy::Retry,
	}
}

/// The `$!` external's program was busy ([`OnBusy::Fail`]): render what its
/// refusal would print (bash: through `Target::Refused`, whose probes may
/// wait; zsh: here) and dispatch it again, asking for a process that
/// waits for the program itself and prints that if it stays busy
/// ([`OnBusy::Child`]).
#[cold]
#[inline(never)]
fn busy_bang(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	path: BString,
	interp: bool,
	err: &std::io::Error,
) -> Option<Flow> {
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		let (diag, status) = zsh_exec_failure(vp, err, k.engine.config().platform);
		k.busy.push((vp.vpid, BusySpawn::Render));
		busy_rendered(k, vp, cx, line, &diag, status);
		st(vp).target = Some(if interp {
			Target::Interp(path)
		} else {
			Target::External(path)
		});
	} else {
		k.busy.push((vp.vpid, BusySpawn::Render));
		let code = err.raw_os_error().unwrap_or_default();
		st(vp).target = Some(Target::Refused { path, code });
	}
	None
}

/// `diag` and `status` would report the refusal of the `$!` external whose
/// program was busy ([`BusySpawn::Render`]): kept for the process that
/// waits for the program, which prints them if it stays busy. `false`
/// when this refusal is no such one (it is reported here).
fn busy_rendered(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	diag: &Diag,
	status: i32,
) -> bool {
	let Some(i) = k
		.busy
		.iter()
		.position(|(v, b)| *v == vp.vpid && *b == BusySpawn::Render)
	else {
		return false;
	};
	let report = BString::from(k.render_quiet(cx, vp, line, diag));
	let name = st(vp).argv[0].clone();
	let exec_diag = super::redir::diag_prefix(k, cx, vp, line, &name);
	let status = u8::try_from(status).unwrap_or(126);
	k.busy[i].1 = BusySpawn::Child(OnBusy::Child { report, status, exec_diag });
	true
}

/// bash's `shell_execve` after the OS refused to run `path` with `code`
/// (not `ENOEXEC`): a directory is `Is a directory`; a missing or
/// non-executable file, `E2BIG` and `ENOMEM` report the error; an
/// executable whose `#!` interpreter cannot run is a `bad interpreter`
/// (126); else `ENOENT` is `required file not found`. Status 127 for
/// `ENOENT`, else 126.
fn refused(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	path: &BString,
	code: i32,
) -> Option<Flow> {
	use std::io::ErrorKind;
	if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		return zsh_refused(k, vp, cx, line, path, code);
	}
	let err = std::io::Error::from_raw_os_error(code);
	// bash names the file it tried: the PATH (or hash table) result, a name
	// with `/` as written.
	let name = {
		let n = st(vp).argv[0].clone();
		if names_path(k, &n) { n } else { path.clone() }
	};
	let enoent = err.kind() == ErrorKind::NotFound;
	let mut status = if enoent { 127 } else { 126 };
	let stat = match command_probe(k, cx, vp, &Probe::Stat { path: path.clone(), follow: true }) {
		Err(key) => return Some(Flow::Block(key)),
		Ok(ProbeResult::Stat(stat)) => stat,
		Ok(_) => None,
	};
	let diag = if stat.as_ref().is_some_and(|s| s.kind == StatKind::Dir) {
		Diag::IsADirectory { name }
	} else {
		// bash's `executable_file`: it exists and may be executed.
		let executable = stat.is_some()
			&& match command_probe(k, cx, vp, &Probe::Access { path: path.clone(), mode: 4 }) {
				Err(key) => return Some(Flow::Block(key)),
				Ok(ProbeResult::Ok(ok)) => ok,
				Ok(_) => false,
			};
		if !executable
			|| matches!(err.kind(), ErrorKind::ArgumentListTooLong)
			|| is_spawn_oom(&err, k.engine.config().platform)
		{
			Diag::Refused { name, err }
		} else {
			let head_req = Probe::ReadHead { path: path.clone(), max: EXEC_HEADER_PROBE_BYTES };
			let text = match command_probe(k, cx, vp, &head_req) {
				Err(key) => return Some(Flow::Block(key)),
				Ok(ProbeResult::Bytes(Ok(text))) => text,
				Ok(_) => BString::default(),
			};
			if text.starts_with(b"#!") {
				status = 126;
				Diag::BadInterpreter { name, interp: interpreter(&text), err }
			} else if enoent {
				Diag::RequiredFileMissing { name }
			} else {
				Diag::Refused { name, err }
			}
		}
	};
	if busy_rendered(k, vp, cx, line, &diag, status) {
		// The `$!` external's busy program: asked for again (`busy_bang`).
		st(vp).target = Some(Target::External(path.clone()));
		return None;
	}
	k.diag(cx, vp, line, diag);
	let s = st(vp);
	s.status = status;
	s.stage = Stage::Output;
	exec_failed(k, cx, vp);
	None
}

/// zsh `zexecve` after `ENOENT` or `ENOEXEC` for `path`. A `#!` line: with
/// `ENOEXEC` its interpreter runs as written (an empty one names no file:
/// its `execve` fails, and the report is the `ENOEXEC`'s); with `ENOENT` one
/// that is not absolute is searched in `$PATH`; it runs with the line's
/// argument (if any), the script and the arguments. A `#!` line without a
/// newline, or an interpreter not found: `PATH: bad interpreter: INTERP:
/// ERROR` (the only message: zsh's error flag is set). `ENOEXEC` without
/// `#!`: the file runs as a script. Otherwise zsh `execute`'s report: `%e:
/// NAME` for a name with a slash, else `command not found`.
#[inline(never)]
fn zsh_refused(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	path: &BString,
	code: i32,
) -> Option<Flow> {
	let err = std::io::Error::from_raw_os_error(code);
	let enoexec = is_enoexec(&err, k.engine.config().platform);
	let status = if enoexec { 126 } else { 127 };
	let name = st(vp).argv[0].clone();
	let pth = if names_path(k, &name) {
		name.clone()
	} else {
		path.clone()
	};
	let head_req = Probe::ReadHead { path: path.clone(), max: EXEC_HEADER_PROBE_BYTES };
	let text = match command_probe(k, cx, vp, &head_req) {
		Err(key) => return Some(Flow::Block(key)),
		Ok(ProbeResult::Bytes(Ok(text))) => text,
		Ok(_) => BString::default(),
	};
	let msg = if let Some(rest) = text.strip_prefix(b"#!") {
		let interp = if let Some(nl) = rest.iter().position(|&c| c == b'\n') {
			let first = rest[..nl].trim_ascii_end();
			let first = &first[first.iter().take_while(|&&c| c == b' ').count()..];
			let end = first.iter().position(|&c| c == b' ').unwrap_or(first.len());
			let (prog, arg) = (&first[..end], first.get(end + 1..));
			let run = if enoexec {
				(!prog.is_empty()).then(|| absolute(&vp.cwd, prog))
			} else if prog.starts_with(b"/") {
				None
			} else {
				let search = state::lookup(&k.root, cx.store, vp, b"PATH")
					.ok()
					.flatten()
					.and_then(|v| v.as_scalar().map(BString::from))
					.unwrap_or_default();
				let probe = Probe::Path { name: BString::from(prog), path: search };
				match command_probe(k, cx, vp, &probe) {
					Err(key) => return Some(Flow::Block(key)),
					Ok(ProbeResult::Path(found)) => found.map(|f| absolute(&vp.cwd, &f)),
					Ok(_) => None,
				}
			};
			if let Some(run) = run {
				let s = st(vp);
				let mut argv = Vec::with_capacity(s.argv.len() + 2);
				argv.push(BString::from(prog));
				argv.extend(arg.map(BString::from));
				argv.push(pth);
				argv.extend(s.argv.drain(1..));
				s.argv = argv;
				s.target = Some(Target::Interp(run));
				return None;
			}
			// With `ENOEXEC` the interpreter is empty (else it ran).
			(!enoexec).then(|| BString::from(prog))
		} else {
			Some(BString::from(rest))
		};
		match interp {
			Some(interp) => {
				format!("{pth}: bad interpreter: {interp}: {}", super::redir::zsh_errno(&err))
			},
			None => format!("{}: {name}", super::redir::zsh_errno(&err)),
		}
	} else if enoexec {
		st(vp).target = Some(Target::Script(path.clone()));
		return None;
	} else if names_path(k, &name) {
		format!("{}: {name}", super::redir::zsh_errno(&err))
	} else {
		format!("command not found: {name}")
	};
	k.diag(cx, vp, line, Diag::Usage { msg: msg.into() });
	let s = st(vp);
	s.status = status;
	s.stage = Stage::Output;
	exec_failed(k, cx, vp);
	None
}

fn spawn_error(name: BString, err: std::io::Error) -> (Diag, i32) {
	match err.kind() {
		std::io::ErrorKind::NotFound => (Diag::NoSuchFile { name }, 127),
		std::io::ErrorKind::PermissionDenied => (Diag::PermissionDenied { name }, 126),
		std::io::ErrorKind::IsADirectory => (Diag::IsADirectory { name }, 126),
		_ => (Diag::CannotExecute { name, err }, 126),
	}
}

/// How an external gets fd object `h`, as its input or its `output`: a
/// slot the script closed stays closed (bash's child inherits it so); an
/// object a restore lost reads as the null device.
fn stdio_spec(h: &FdRef, output: bool) -> StdioSpec {
	let os = if output {
		h.os_output_handle()
	} else {
		h.os_handle()
	};
	if h.origin() == FdOrigin::Closed {
		StdioSpec::Closed
	} else if !h.is_open() {
		StdioSpec::Null
	} else if let Some(os) = os {
		StdioSpec::Inherit(os)
	} else {
		StdioSpec::Pipe(h.clone())
	}
}

fn extra_fds(vp: &Vproc) -> Vec<(i32, FdRef)> {
	// A close-on-exec fd (`sysopen -o cloexec`, a `zsystem flock` lock) is
	// not inherited, nor is one the script closed.
	vp.fds
		.iter()
		.filter(|(fd, h)| {
			*fd > 2
				&& h.origin() != FdOrigin::Closed
				&& !h.flags().contains(crate::bash::FdFlags::CLOEXEC)
		})
		.map(|(fd, h)| (fd, h.clone()))
		.collect()
}

/// The fds the redirections `list` of a process close or replace (`Open`,
/// `Dup` onto it, `Close`) before any of them reads the fd itself (as a
/// `Dup` source, or as the `/dev/fd/N` path an `Open` of two fds names, as
/// `&>/dev/fd/4` does): the process never uses what the shell has there. A
/// failed step ends the process: none after it reads or replaces anything.
fn replaced_before_read(list: &[crate::bash::ChildRedir]) -> Vec<i32> {
	use crate::bash::ChildRedir;
	let mut read: Vec<i32> = Vec::new();
	let mut replaced: Vec<i32> = Vec::new();
	let write = |fd: i32, read: &[i32], replaced: &mut Vec<i32>| {
		if !read.contains(&fd) && !replaced.contains(&fd) {
			replaced.push(fd);
		}
	};
	for redir in list {
		match redir {
			ChildRedir::Open { fds, path, .. } => {
				// A source replaced earlier is the replacement, not the shell's.
				if let Some(src) = probe::dev_fd(path)
					&& !replaced.contains(&src)
				{
					read.push(src);
				}
				for &fd in fds {
					write(fd, &read, &mut replaced);
				}
			},
			ChildRedir::Dup { fd, src, .. } => {
				// A source replaced earlier is the replacement, not the shell's.
				if !replaced.contains(src) {
					read.push(*src);
				}
				write(*fd, &read, &mut replaced);
			},
			ChildRedir::Close { fd } => write(*fd, &read, &mut replaced),
			ChildRedir::Fail { .. } | ChildRedir::Refused { .. } => break,
		}
	}
	replaced
}

/// The environment of a command: exported variables as the vproc sees them
/// (prefix assignments are in its innermost scope), plus exported
/// functions as `BASH_FUNC_name%%` and `BASH_FUNC_name()` spellings.
/// Built per external (and nested shell or tool call): only the
/// exported entries are read and copied.
fn build_env(k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> Result<EnvView, StoreError> {
	let mut pairs: Vec<(BString, BString)> = Vec::new();
	state::exported(&k.root, cx.store, vp, &mut pairs)?;
	// Imported strings with non-identifier names pass through unchanged.
	if let Some(Record::Words(foreign)) =
		state::record(cx.store, vp, Key::Misc(MiscKey::ForeignEnv))?
	{
		for entry in foreign {
			let eq = entry.iter().position(|&c| c == b'=').unwrap_or(entry.len());
			pairs.push((
				BString::from(&entry[..eq]),
				BString::from(entry.get(eq + 1..).unwrap_or_default()),
			));
		}
	}
	exported_functions(cx.store, vp, &mut pairs)?;
	// Prefix assignments of the current command shadow everything else.
	if let Some(e) = vp
		.frames
		.last()
		.and_then(|f| f.scratch.as_ref())
		.and_then(|s| s.exec.as_ref())
	{
		for ((index, value), (name, _)) in e.values.iter().zip(&e.assigns) {
			if let (None, AssignValue::Scalar(v)) = (index, value) {
				pairs.retain(|(n, _)| n != name);
				pairs.push((name.clone(), v.clone()));
			}
		}
	}
	Ok(EnvView::new(pairs))
}

/// Appends both `BASH_FUNC` spellings of the functions `vp` exports.
pub(super) fn exported_functions(
	store: &mut dyn crate::bash::store::StateStore,
	vp: &Vproc,
	out: &mut Vec<(BString, BString)>,
) -> Result<(), StoreError> {
	let mut functions = Vec::new();
	state::exported_funcs(store, vp, &mut functions)?;
	for (name, source) in functions {
		export_function(&name, &source, out);
	}
	Ok(())
}

/// Encode a function in the two environment spellings programs import.
pub(super) fn export_function(name: &[u8], source: &[u8], out: &mut Vec<(BString, BString)>) {
	let body = source
		.strip_prefix(name)
		.and_then(|s| s.strip_prefix(b" () \n"))
		.unwrap_or(source);
	let mut value = BString::from("() ");
	value.extend_from_slice(body);
	let mut prefix = BString::from("BASH_FUNC_");
	prefix.extend_from_slice(name);
	for suffix in [b"%%".as_slice(), b"()".as_slice()] {
		let mut key = prefix.clone();
		key.extend_from_slice(suffix);
		out.push((key, value.clone()));
	}
}

#[cfg(test)]
mod tests {
	use super::{fpath_dirs, looks_binary};
	use crate::bash::ids::Platform;

	/// `$fpath` joins Windows directories with `;`; the autoload search
	/// split `FPATH` on `:` and looked in `C` and `/fn`, never finding the
	/// function.
	#[test]
	fn fpath_dirs_split_on_the_platform_separator() {
		assert_eq!(fpath_dirs(Some(b"C:/a/fn;D:/b"), Platform::Windows), ["C:/a/fn", "D:/b"]);
		assert_eq!(fpath_dirs(Some(b"/a:/b"), Platform::Linux), ["/a", "/b"]);
	}

	// bash `check_binary_file`: only a NUL on the first line (within 80
	// bytes) makes a file binary.
	#[test]
	fn binary_check_looks_at_the_first_line_only() {
		assert!(!looks_binary(b"(echo \"$1\")\n"));
		assert!(looks_binary(b"\x7fELF\x02\x01\x01\0\0"));
		assert!(!looks_binary(b"echo hi\n\0binary after the first line"));
		assert!(!looks_binary(b""));
	}

	/// `E2BIG` is always a command line too long; `ENAMETOOLONG` only for
	/// arguments past `_POSIX_ARG_MAX` (4,096 bytes) when neither the
	/// program's path nor the working directory is past `PATH_MAX` or holds
	/// a name past `NAME_MAX`; `ENOMEM` only past gVisor's limit (the test
	/// below); any other error never is. The cases of
	/// `omp_builtins`' twin (`command_line_too_long`), for resolved paths.
	#[cfg(unix)]
	#[test]
	fn enametoolong_is_a_line_too_long_only_when_no_path_is() {
		use bstr::BString;

		use super::refused_as_too_long;
		let e2big = std::io::Error::from_raw_os_error(libc::E2BIG);
		let enametoolong = std::io::Error::from_raw_os_error(libc::ENAMETOOLONG);
		let path_max = crate::sys::PATH_MAX;
		let longest = format!("/{}", "d/".repeat((path_max - 2) / 2));
		let longest = &longest[..path_max - 1];
		let too_long = format!("{longest}d");
		let name = "n".repeat(255);
		// 4,097 bytes of arguments, and 4,096.
		let long = [BString::from("prog"), BString::from("a".repeat(4091))];
		let short = [BString::from("prog"), BString::from("a".repeat(4090))];
		let fits = |path: &str, cwd: &str| {
			refused_as_too_long(&enametoolong, path.as_bytes(), &long, cwd.as_bytes())
		};
		assert!(refused_as_too_long(&e2big, too_long.as_bytes(), &short[..1], too_long.as_bytes()));
		assert!(fits("/usr/bin/printf", "/tmp"));
		assert!(fits(&format!("/{name}"), &format!("/{name}")));
		assert!(fits("/usr/bin/printf", longest));
		assert!(!fits("/usr/bin/printf", &too_long), "a working directory past PATH_MAX");
		assert!(!fits(&too_long, "/tmp"), "a program path past PATH_MAX");
		assert!(!fits("/usr/bin/printf", &format!("/{name}n")), "a directory name past NAME_MAX");
		assert!(!fits(&format!("/{name}n"), "/tmp"), "a program name past NAME_MAX");
		assert!(
			!refused_as_too_long(&enametoolong, b"/usr/bin/printf", &short, b"/tmp"),
			"a line no system refuses: a path's error"
		);
		let other = std::io::Error::from_raw_os_error(libc::EACCES);
		assert!(!refused_as_too_long(&other, b"/usr/bin/printf", &long, b"/tmp"));
	}

	/// `ENOMEM` is a command line too long only for arguments past gVisor's
	/// 2 MiB of strings, which gVisor before google/gvisor@bd278996 refuses
	/// with it when they end exactly on the limit; whatever the program's
	/// path or the directory. Arguments that fit are not refused for their
	/// length. The cases of `omp_builtins`' twin.
	#[cfg(unix)]
	#[test]
	fn enomem_is_a_line_too_long_only_past_gvisors_limit() {
		use bstr::BString;

		use super::{GVISOR_EXEC_ARGS_MAX, refused_as_too_long};
		let enomem = std::io::Error::from_raw_os_error(libc::ENOMEM);
		// "prog" and its NUL, then one string to the given total.
		let line = |total: usize| [BString::from("prog"), BString::from("a".repeat(total - 6))];
		let too_long = |path: &str, total: usize| {
			refused_as_too_long(&enomem, path.as_bytes(), &line(total), b"/tmp")
		};
		assert_eq!(GVISOR_EXEC_ARGS_MAX, 2 * 1024 * 1024);
		assert!(too_long("/usr/bin/printf", GVISOR_EXEC_ARGS_MAX + 1));
		let name = "n".repeat(256);
		assert!(too_long(&format!("/{name}"), GVISOR_EXEC_ARGS_MAX + 1), "a path is no matter");
		assert!(!too_long("/usr/bin/printf", GVISOR_EXEC_ARGS_MAX), "a line gVisor takes whole");
		assert!(!too_long("/usr/bin/printf", 4097));
	}

	/// The `#!` rule of `omp_builtins`' twin: an `ENAMETOOLONG` of a long line
	/// whose program is a script with an interpreter the system cannot reach
	/// by its path (a symlink to a name past `NAME_MAX`) is the
	/// interpreter's; a reachable interpreter, or no `#!`, keeps the line's.
	#[cfg(unix)]
	#[test]
	fn enametoolong_of_a_shebang_interpreter_is_no_line_too_long() {
		use std::os::unix::{ffi::OsStrExt as _, fs::PermissionsExt as _};

		use bstr::BString;

		use super::refused_as_too_long;
		let dir = tempfile::tempdir().unwrap();
		let at = |name: &str| dir.path().join(name);
		std::os::unix::fs::symlink(at(&"0".repeat(256)), at("ll")).unwrap();
		for (name, text) in [
			("s", format!("#!{}\n", at("ll").display())),
			("relative", "#!ll\n".to_owned()),
			("sh", "#!/bin/sh\n".to_owned()),
			("plain", "echo hi\n".to_owned()),
		] {
			std::fs::write(at(name), text).unwrap();
			std::fs::set_permissions(at(name), std::fs::Permissions::from_mode(0o755)).unwrap();
		}
		let enametoolong = std::io::Error::from_raw_os_error(libc::ENAMETOOLONG);
		let long = [BString::from("prog"), BString::from("a".repeat(5000))];
		let cwd = dir.path().as_os_str().as_bytes();
		let too_long = |name: &str| {
			refused_as_too_long(&enametoolong, at(name).as_os_str().as_bytes(), &long, cwd)
		};
		assert!(!too_long("s"), "the interpreter's path is the error");
		assert!(!too_long("relative"), "a relative interpreter is looked up from the directory");
		for name in ["sh", "plain", "missing"] {
			assert!(too_long(name), "{name}: the line's");
		}
		assert!(
			!refused_as_too_long(&enametoolong, b"./s", &long, cwd),
			"a relative program runs from the directory"
		);
	}
}
