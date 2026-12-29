//! Engine-native builtins.
//!
//! A builtin runs against a [`Ctx`]: it reads shell state, asks for file
//! probes and fd input through [`Ctx::probe`], and queues its output and
//! diagnostics in order. A builtin that needs a probe returns
//! [`Need::Probe`] *before* changing any state; the `Exec` performs the
//! probe through the pollable `Fs` (parking while it is pending), caches the
//! answer and runs the builtin again. So a builtin never blocks and re-runs
//! are invisible. A command substitution in text a builtin expands itself
//! ([`Ctx::expand_subscript`]) works the same way: [`Need::Sub`] starts it,
//! its output joins the builtin's replay log, and the re-run replays it.

mod caller;
mod dir;
pub mod dirstack;
mod doc_table;
pub mod flow;
mod getopts;
mod help;
pub mod history;
mod io;
pub mod jobs;
mod kill;
mod mapfile;
pub mod misc;
mod names;
mod options;
mod printf;
pub mod strftime;
mod test;
pub mod trap;
mod vars;
pub mod zsh_args;
pub(crate) mod zsh_dir;
pub mod zsh_jobs;
mod zsh_kill;
mod zsh_mod_attr;
mod zsh_mod_cap;
mod zsh_mod_clone;
pub mod zsh_mod_curses;
mod zsh_mod_datetime;
pub mod zsh_mod_example;
mod zsh_mod_files;
pub mod zsh_mod_langinfo;
pub mod zsh_mod_mapfile;
pub mod zsh_mod_mathfunc;
pub mod zsh_mod_nearcolor;
pub mod zsh_mod_newuser;
pub mod zsh_mod_pcre;
mod zsh_mod_private;
pub mod zsh_mod_regex;
mod zsh_mod_rlimits;
pub mod zsh_mod_sched;
mod zsh_mod_socket;
mod zsh_mod_stat;
pub mod zsh_mod_system;
pub mod zsh_mod_tcp;
pub mod zsh_mod_termcap;
pub mod zsh_mod_terminfo;
mod zsh_mod_util;
pub mod zsh_mod_watch;
pub mod zsh_mod_zftp;
pub mod zsh_mod_zprof;
pub mod zsh_mod_zpty;
mod zsh_mod_zselect;
mod zsh_mod_zutil;
pub mod zsh_module;
pub mod zsh_names;
pub mod zsh_print;
pub mod zsh_prompt;
pub mod zsh_quote;
pub mod zsh_typeset;
pub mod zsh_vars;
pub mod zsh_zcompile;

use bstr::{BStr, BString};

pub use self::{
	io::select_next,
	names::{Aliases, alias_table, flush_hash, legal_alias_name},
	test::cond_test,
	trap::hard_ignore,
	vars::{
		Lhs, assign, assign_loop_var, assign_special_prefix, declare_line, define_function,
		emit_assignment, emit_assignment_at, parse_compound, prefix_value, set_value,
	},
	zsh_vars::assign_zsh_loop_var,
};
use super::{
	Cx, Kernel,
	proc::{Probe, ProbeResult, Vproc},
	state::{self, Level, Var},
};
use crate::bash::{
	diag::Diag,
	ids::{IntrinsicId, Vpid},
	store::{Key, KeyBuf, OptId, Record, StoreError},
};

/// One piece of a builtin's output, in the order it was produced.
pub enum Chunk {
	/// Bytes for an fd.
	Out(i32, Vec<u8>),
	/// A diagnostic for stderr (rendered when the builtin completes).
	Diag(Diag),
	/// Continue this job (`SIGCONT`) once the output before it is out
	/// ([`PendingWrite::then_continue`](super::proc::PendingWrite::then_continue)):
	/// bash `bg` prints the job first.
	Cont(crate::bash::ids::JobId),
}

/// Why a builtin could not complete yet (or at all).
pub enum Need {
	/// Answer this probe, then run the builtin again.
	Probe(Probe),
	/// The state store failed.
	Store(StoreError),
	/// Run this command substitution ([`super::expand::Stop::Sub`]), then
	/// run the builtin again.
	Sub(super::expand::Stop),
	/// Park until `WaitKey`'s source is ready, then run the builtin again
	/// (the line editor waiting for a key: `vared`, `zle WIDGET`); its
	/// progress lives in the vproc's editor state.
	Park(crate::bash::event::WaitKey),
}

impl From<StoreError> for Need {
	fn from(e: StoreError) -> Self {
		Self::Store(e)
	}
}

/// What the builtin asks the `Exec` to do after it.
pub enum Control {
	/// Nothing: the command is done.
	None,
	/// `return` (status in [`Outcome::status`]).
	Return,
	/// `break n` / `continue n`.
	Break {
		/// Levels.
		n:    u32,
		/// `continue`.
		cont: bool,
	},
	/// `exit`, and any other way the builtin leaves the shell: the jump
	/// says which (it decides what the `time`s the jump leaves report).
	Exit(crate::bash::vm::exec::Jump),
	/// An error that abandons the rest of the line (bash's
	/// `jump_to_top_level (DISCARD)` after `top_level_cleanup`: a bad array
	/// subscript), status in [`Outcome::status`]: a `-c` string is abandoned
	/// whole, a script file goes on with its next command.
	DiscardAll,
	/// An error that abandons the command by a plain `DISCARD` (bash's
	/// `exp_jump_to_top_level (DISCARD)`, `top_level_cleanup` only at a
	/// script's own level: a declaration's compound word that fails while
	/// bash expands it), status in [`Outcome::status`]: the innermost
	/// script (the run's, `eval`'s, `.`'s) goes on with its next command.
	Discard,
	/// A frame was pushed (`eval`, `source`): wait for it to return.
	Frame,
	/// A frame was pushed (`mapfile`'s callback): wait for it to return,
	/// then run the builtin again, [`Ctx::resumed`] one more.
	Resume,
	/// `wait`: wait for these children.
	Wait(Wait),
}

/// What `wait` waits for.
pub struct Wait {
	/// The children, in order.
	pub children: Vec<Vpid>,
	/// `wait` without operands: the status stays 0 rather than the last
	/// child's.
	pub all:      bool,
	/// `wait -n`: the first of them to finish; its status.
	pub any:      bool,
	/// `wait -p var`: the variable that gets the waited child's pid.
	pub into:     Option<BString>,
	/// `wait -f`: a stopped job does not end the wait.
	pub force:    bool,
	/// `fg`: the job (its leader) takes the terminal, and is continued when
	/// it was stopped (the job named), once the builtin's output is out:
	/// bash `start_job` and zsh `bin_fg` print the job before they give it
	/// the terminal and continue it
	/// ([`PendingWrite::then_foreground`](super::proc::PendingWrite::then_foreground)).
	pub fg:       Option<(Vpid, Option<crate::bash::ids::JobId>)>,
}

/// `name` and the subscript of a `name[subscript]` variable reference.
pub fn split_subscript(name: &[u8]) -> (&[u8], Option<&[u8]>) {
	match name.iter().position(|&c| c == b'[') {
		Some(i) if name.ends_with(b"]") => (&name[..i], Some(&name[i + 1..name.len() - 1])),
		_ => (name, None),
	}
}

/// A completed builtin.
pub struct Outcome {
	/// Exit status.
	pub status:  i32,
	/// Follow-up.
	pub control: Control,
}

/// Result of a builtin run.
pub type R = Result<Outcome, Need>;

/// A plain completion with `status`.
#[expect(
	clippy::unnecessary_wraps,
	reason = "builtins return R; done(...) is the common tail expression"
)]
pub const fn done(status: i32) -> R {
	Ok(Outcome { status, control: Control::None })
}

/// What a builtin runs against.
pub struct Ctx<'a, 'c> {
	pub k:               &'a mut Kernel,
	pub cx:              &'a mut Cx<'c>,
	pub vp:              &'a mut Vproc,
	probes:              &'a [(Probe, ProbeResult)],
	/// Where in `probes` the re-run's next probe is expected: a builtin
	/// asks again in the order it was answered, so its answers are found
	/// without searching the log (a builtin that asks many probes, each a
	/// re-run, would otherwise compare every answer per probe).
	probe_at:            std::cell::Cell<usize>,
	/// Output and diagnostics in order.
	pub chunks:          Vec<Chunk>,
	/// Script line (diagnostics, `$LINENO`).
	pub line:            u32,
	/// The builtin's name (diagnostic prefix).
	pub name:            &'static str,
	/// argv indexes of words written as compound assignments
	/// (`declare a=(…)`).
	pub compound:        Vec<u32>,
	/// The builtin failed in a way fatal to a posix shell when it is a
	/// special builtin not run through `command`: bash's `EX_USAGE` (a bad
	/// option, a non-numeric argument, an invalid name) or a `.` file that
	/// cannot be read.
	pub usage_error:     bool,
	/// A variable the builtin binds (`read`, `printf -v`, `mapfile`) hit an
	/// arithmetic subscript error ([`io::bind_lhs`]): bash's
	/// `array_expand_index` abandons the line, so [`run`] turns the
	/// builtin's outcome into [`Control::DiscardAll`] with status 1.
	pub discard:         bool,
	/// Replay log of the substitutions the builtin ran
	/// ([`Slot::Builtin`](super::proc::Slot)).
	pub log:             Vec<super::proc::Atom>,
	/// Replay position in `log` (0 at each run).
	pub log_cursor:      usize,
	/// argv indexes (counting argv\[0\]) of fields from words written as
	/// array references, `d[$k]` (bash's `W_ARRAYREF`): `unset` takes their
	/// key as is.
	pub arrayref:        Vec<u32>,
	/// Times the builtin ran again after a frame it pushed returned
	/// ([`Control::Resume`]).
	pub resumed:         u32,
	/// The replay log entry of the argument whose arithmetic
	/// [`Self::arith_argument`] replays, until [`Self::arith_end`].
	pub arith_at:        Option<usize>,
	/// The progress the run before left ([`Resume`]), and the progress this
	/// run leaves when it asks for its next part.
	pub(crate) resume:   Option<Resume>,
	/// The progress over its operands the run before left ([`Operands`]),
	/// and the progress this run leaves when an operand asks for a probe.
	pub(crate) operands: Option<Operands>,
}

/// The progress a builtin that reads in parts (each part a probe answered
/// between two of its runs) leaves for its next run, which continues from
/// it: no part is read or fed twice, and the answers of the parts it holds
/// are dropped ([`Resume::consumed`]).
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) enum Resume {
	/// bash's `read`: the line so far.
	Read(io::ReadResume),
	/// zsh's `read`: the bytes so far.
	ZshRead(zsh_vars::ZshReadResume),
}

impl Resume {
	/// Whether the answer of `p` is a part this progress already holds.
	pub(crate) const fn consumed(&self, p: &Probe) -> bool {
		let (fd, part, bash) = match self {
			Self::Read(r) => (r.fd, r.part, true),
			Self::ZshRead(z) => (z.fd, z.part, false),
		};
		matches!(p, Probe::Input { fd: f, part: q, bash_read, .. } if *f == fd && *q < part && *bash_read == bash)
	}
}

/// The progress of a builtin over its operands, each of which may ask
/// probes (`hash`, `type`, `command -v`, zsh `hash` and `whence`): the next
/// run starts at the operand it stopped at, with the output of the operands
/// before it, and their answers leave the log. A run over n names then asks
/// and walks each answer once; before, each part ran the builtin again from
/// its first name, O(n) answers walked per part, O(n²) for the op. Not
/// imaged: a restored op starts its operands again and asks their answers
/// again.
pub(crate) struct Operands {
	/// The operand the next run starts at.
	pub next:     usize,
	/// The answers the operands before `next` took, which leave the log.
	pub answered: usize,
	/// The status so far.
	pub status:   i32,
	/// The output and diagnostics of the operands before `next`.
	pub chunks:   Vec<Chunk>,
}

/// Where an operand started ([`Ctx::operand_mark`]).
#[derive(Clone, Copy)]
pub(crate) struct OperandMark {
	/// The answers taken before it.
	answered: usize,
	/// The chunks emitted before it.
	chunks:   usize,
	/// The bytes of the last chunk then, when it was output (later output
	/// to the same fd joins it).
	last:     usize,
}

impl<'a, 'c> Ctx<'a, 'c> {
	pub const fn new(
		k: &'a mut Kernel,
		cx: &'a mut Cx<'c>,
		vp: &'a mut Vproc,
		probes: &'a [(Probe, ProbeResult)],
		line: u32,
		name: &'static str,
	) -> Self {
		Self {
			k,
			cx,
			vp,
			probes,
			probe_at: std::cell::Cell::new(0),
			chunks: Vec::new(),
			line,
			name,
			compound: Vec::new(),
			usage_error: false,
			discard: false,
			log: Vec::new(),
			log_cursor: 0,
			arrayref: Vec::new(),
			resumed: 0,
			arith_at: None,
			resume: None,
			operands: None,
		}
	}

	/// The answer to `p`, or a request for it, as [`Self::probe`], without a
	/// copy: a part of a read holds up to the limit of held input.
	pub fn probe_ref(&self, p: &Probe) -> Result<&'a ProbeResult, Need> {
		let probes: &'a [(Probe, ProbeResult)] = self.probes;
		let at = self.probe_at.get();
		if let Some((q, r)) = probes.get(at)
			&& q == p
		{
			self.probe_at.set(at + 1);
			return Ok(r);
		}
		match probes.iter().rposition(|(q, _)| q == p) {
			Some(i) => {
				self.probe_at.set(i + 1);
				Ok(&probes[i].1)
			},
			None => Err(Need::Probe(p.clone())),
		}
	}

	/// The answer to `p`, or a request for it.
	pub fn probe(&self, p: Probe) -> Result<ProbeResult, Need> {
		// A digest this shell already read answers at once, as its probe
		// would: an `$fpath` search asks every digest for every function.
		if let Probe::DumpHas(q) = &p
			&& let Some(funcs) = self.k.dump_funcs(&q.path, (q.mtime_ns, q.size))
		{
			return Ok(ProbeResult::Ok(funcs.contains(q.name.as_slice())));
		}
		// Each probe is answered once (only an unanswered one joins the
		// log), so the answer at the replay position is the only one.
		let at = self.probe_at.get();
		if let Some((q, r)) = self.probes.get(at)
			&& *q == p
		{
			self.probe_at.set(at + 1);
			return Ok(r.clone());
		}
		match self.probes.iter().rposition(|(q, _)| *q == p) {
			Some(i) => {
				self.probe_at.set(i + 1);
				Ok(self.probes[i].1.clone())
			},
			None => Err(Need::Probe(p)),
		}
	}

	/// The probes answered so far, in the order they were answered (for a
	/// builtin that walks its own answers instead of searching per probe).
	pub const fn answered(&self) -> &'a [(Probe, ProbeResult)] {
		self.probes
	}

	/// Where a builtin that loops over its operands starts this run: the
	/// operand and the status the run before left (its chunks restored), or
	/// the first operand. Code before the loop runs again on each run: it
	/// must emit and change nothing it did not emit and change on the first
	/// run ([`Self::resuming_operands`]).
	pub(crate) fn operands_start(&mut self) -> (usize, i32) {
		match self.operands.take() {
			Some(p) => {
				self.chunks = p.chunks;
				(p.next, p.status)
			},
			None => (0, 0),
		}
	}

	/// Whether this run continues over operands a run before began.
	pub(crate) const fn resuming_operands(&self) -> bool {
		self.operands.is_some()
	}

	/// Where the next operand starts: `out` (stdout the builtin buffers) is
	/// queued first, so all output before the operand is in the chunks.
	pub(crate) fn operand_mark(&mut self, out: &mut Vec<u8>) -> OperandMark {
		if !out.is_empty() {
			self.out(&std::mem::take(out));
		}
		let last = match self.chunks.last() {
			Some(Chunk::Out(_, buf)) => buf.len(),
			_ => 0,
		};
		OperandMark { answered: self.probe_at.get(), chunks: self.chunks.len(), last }
	}

	/// The operand `next`, which started at `mark`, stopped for `need`:
	/// what it emitted is dropped (the next run starts there and emits it
	/// again; the caller drops its buffered output) and the progress is left
	/// for the next run.
	pub(crate) fn operands_stop(
		&mut self,
		next: usize,
		mark: OperandMark,
		status: i32,
		need: Need,
	) -> Need {
		self.chunks.truncate(mark.chunks);
		if let Some(Chunk::Out(_, buf)) = self.chunks.last_mut() {
			buf.truncate(mark.last);
		}
		let chunks = std::mem::take(&mut self.chunks);
		self.operands = Some(Operands { next, answered: mark.answered, status, chunks });
		need
	}

	/// Expand the array subscript text a builtin was given (bash's
	/// `expand_subscript_string`), running its command substitutions:
	/// [`Need::Sub`] parks the builtin until one is done. `Err` inside is
	/// the expansion error to report.
	pub fn expand_subscript(&mut self, text: &[u8]) -> Result<Result<BString, Diag>, Need> {
		self.subscript(text, true)
	}

	/// [`Self::expand_subscript`] for an indexed array: the text is expanded
	/// as arithmetic text (bash's `array_expand_index`), for `arith_value`.
	pub fn expand_index_subscript(&mut self, text: &[u8]) -> Result<Result<BString, Diag>, Need> {
		self.subscript(text, false)
	}

	fn subscript(&mut self, text: &[u8], assoc: bool) -> Result<Result<BString, Diag>, Need> {
		match super::expand::expand_subscript(
			self.k,
			self.cx,
			self.vp,
			self.line,
			&mut self.log,
			&mut self.log_cursor,
			text,
			assoc,
		) {
			Ok(v) => Ok(Ok(v)),
			Err(super::expand::Stop::Fail(d) | super::expand::Stop::Fatal(d)) => Ok(Err(d)),
			Err(super::expand::Stop::Store(e)) => Err(Need::Store(e)),
			// A substitution or probe to run first.
			Err(sub) => Err(Need::Sub(sub)),
		}
	}

	/// Run `look` once in this command although the builtin runs again
	/// after a probe or a command substitution: `look` makes the lookups
	/// bash makes of a special `RANDOM` or `SECONDS` at one site
	/// ([`super::dynvars`]), each a `$RANDOM` draw. The first run logs it
	/// done ([`Atom::Done`](super::proc::Atom::Done)) at this point of the
	/// replay log, a re-run skips it. Call it where every run of the
	/// builtin calls it, under a condition no run changes, and let `look`
	/// decide from the state whether anything is looked up: a re-run that
	/// does not call it leaves its `Done` to the next logged point, a
	/// command substitution's output, which then runs again without end.
	pub fn once<E>(&mut self, look: impl FnOnce(&mut Self) -> Result<(), E>) -> Result<(), Need>
	where
		Need: From<E>,
	{
		if matches!(self.log.get(self.log_cursor), Some(super::proc::Atom::Done)) {
			self.log_cursor += 1;
			return Ok(());
		}
		look(self)?;
		self.log.insert(self.log_cursor, super::proc::Atom::Done);
		self.log_cursor += 1;
		Ok(())
	}

	/// Before an argument changes the binding of `name` at `level`: on the
	/// builtin's first run, log that binding at this point of the replay
	/// log ([`Atom::Bound`](super::proc::Atom::Bound)); on a run again
	/// after a later argument's `$(…)` or a probe parked it, put the logged
	/// binding back, so the argument is redone from the state it first saw
	/// and applies once (`declare x+=1 a='($(echo 2))'` adds 1 once, a
	/// `declare -r x=1` before the park is not refused as readonly).
	///
	/// # Errors
	/// [`Need::Store`] when the store cannot be read.
	pub fn rollback_point(&mut self, name: &[u8], level: state::Level) -> Result<(), Need> {
		if self.put_logged_back() {
			return Ok(());
		}
		self.keep_binding(Some((name, level)))
	}

	/// [`Self::rollback_point`] for a binding only some runs would find:
	/// `find` names it on the first run, which logs it, or logs that there
	/// is none ([`Atom::Unbound`](super::proc::Atom::Unbound)); a run again
	/// puts back what the first run logged and does not look again. Call it
	/// where every run of the builtin calls it and decide inside `find`:
	/// the argument's own effect changes what a run again finds (`local r`
	/// shadows a global reference `r` whose target the first run kept, `+n`
	/// ends one), and a run that logs nothing here reads the next point's
	/// atom, which leaves the builtin running again without end (as for
	/// [`Self::once`]).
	///
	/// # Errors
	/// [`Need::Store`] when the store cannot be read.
	pub fn rollback_point_once(
		&mut self,
		find: impl FnOnce(&mut Self) -> Result<Option<(BString, state::Level)>, Need>,
	) -> Result<(), Need> {
		if self.put_logged_back() {
			return Ok(());
		}
		let found = find(self)?;
		self.keep_binding(
			found
				.as_ref()
				.map(|(name, level)| (name.as_slice(), *level)),
		)
	}

	/// Put back the binding logged at the replay cursor, if this run of the
	/// builtin has a rollback point logged there; whether it had one. A
	/// binding the first run did not have is removed, not written back as
	/// declared but unset: every later reader (the readonly-global check of
	/// `local`, `local -p`, a lookup) sees the name as absent, as it was.
	fn put_logged_back(&mut self) -> bool {
		match self.log.get(self.log_cursor).cloned() {
			Some(super::proc::Atom::Bound { name, level, old, bound }) => {
				self.log_cursor += 1;
				if bound {
					state::store_var(&mut self.k.root, self.cx.store, self.vp, &name, old, level);
				} else {
					state::unbind_at(&mut self.k.root, self.cx.store, self.vp, &name, level);
				}
				true
			},
			Some(super::proc::Atom::Unbound) => {
				self.log_cursor += 1;
				true
			},
			_ => false,
		}
	}

	/// Log the binding of `name` at `level` as it is now, or that this
	/// point keeps none.
	fn keep_binding(&mut self, found: Option<(&[u8], state::Level)>) -> Result<(), Need> {
		let atom = match found {
			Some((name, level)) => {
				let old = state::binding(&self.k.root, self.cx.store, self.vp, name, level)?.cloned();
				// In the global state a binding is its value; a scope can
				// also declare the name without one.
				let bound = state::binds_at(&self.k.root, self.cx.store, self.vp, name, level)?
					.unwrap_or_else(|| old.is_some());
				super::proc::Atom::Bound { name: BString::from(name), level, old, bound }
			},
			None => super::proc::Atom::Unbound,
		};
		self.log.insert(self.log_cursor, atom);
		self.log_cursor += 1;
		Ok(())
	}

	/// Start the next argument's arithmetic, done once in this command
	/// although the builtin runs again (ending the one before): the first
	/// run logs each result at this point of the replay log
	/// ([`Atom::Arith`](super::proc::Atom::Arith)), a run again takes them
	/// in order and evaluates nothing ([`super::expand::arith_value`]), so
	/// `declare -i y=w++ a='($(echo 2))'` adds 1 to `w` once and a `RANDOM`
	/// in it draws once. As for [`Self::once`], every run must call it at
	/// the same points (in `declare` an argument is redone from the binding
	/// it first saw, [`Self::rollback_point`]). [`run`] ends the last one.
	pub fn arith_argument(&mut self) {
		self.arith_end();
		let values = if let Some(super::proc::Atom::Arith(values)) = self.log.get(self.log_cursor) {
			values.clone()
		} else {
			self
				.log
				.insert(self.log_cursor, super::proc::Atom::Arith(Vec::new()));
			Vec::new()
		};
		self.arith_at = Some(self.log_cursor);
		self.log_cursor += 1;
		self.k.arith_replay = Some(super::ArithReplay { values, ..Default::default() });
	}

	/// End the arithmetic [`Self::arith_argument`] started: its results go
	/// to its replay log entry, and arithmetic is evaluated again.
	pub fn arith_end(&mut self) {
		let replay = self.k.arith_replay.take();
		if let (Some(at), Some(replay)) = (self.arith_at.take(), replay) {
			self.log[at] = super::proc::Atom::Arith(replay.values);
		}
	}

	/// Queue bytes for stdout.
	pub fn out(&mut self, bytes: &[u8]) {
		self.out_fd(1, bytes);
	}

	/// bash `builtin_usage`: `NAME: usage: SYNOPSIS` on stderr (no script
	/// or line prefix), the synopsis from bash's builtin table.
	pub fn builtin_usage(&mut self) {
		self.usage_error = true;
		if let Some(e) = doc_table::TABLE
			.iter()
			.find(|e| e.command && e.name == self.name)
		{
			let line = format!("{}: usage: {}\n", self.name, e.short);
			self.out_fd(2, line.as_bytes());
		}
	}

	/// Queue bytes for `fd`.
	pub fn out_fd(&mut self, fd: i32, bytes: &[u8]) {
		if bytes.is_empty() {
			return;
		}
		if let Some(Chunk::Out(f, buf)) = self.chunks.last_mut()
			&& *f == fd
		{
			buf.extend_from_slice(bytes);
			return;
		}
		self.chunks.push(Chunk::Out(fd, bytes.to_vec()));
	}

	/// Queue `NAME: <diag>` for stderr.
	pub fn err(&mut self, d: Diag) {
		self.chunks.push(Chunk::Diag(d.by(self.name)));
	}

	/// Queue `NAME: msg` for stderr.
	pub fn usage(&mut self, msg: impl Into<std::borrow::Cow<'static, str>>) {
		self.err(Diag::Usage { msg: msg.into() });
	}

	/// Queue a diagnostic without the builtin prefix.
	pub fn diag(&mut self, d: Diag) {
		self.chunks.push(Chunk::Diag(d));
	}

	/// A variable as this vproc sees it.
	pub fn var(&mut self, name: &[u8]) -> Result<Option<Var>, Need> {
		Ok(state::lookup(&self.k.root, self.cx.store, self.vp, name)?.cloned())
	}

	/// A variable's scalar value.
	pub fn scalar(&mut self, name: &[u8]) -> Result<Option<BString>, Need> {
		Ok(state::lookup(&self.k.root, self.cx.store, self.vp, name)?
			.and_then(|v| v.as_scalar().map(BString::from)))
	}

	/// Store (or unset) a variable.
	pub fn set_var(&mut self, name: &[u8], var: Option<Var>, level: Level) {
		state::store_var(&mut self.k.root, self.cx.store, self.vp, name, var, level);
	}

	/// An option.
	pub fn option(&mut self, opt: OptId) -> Result<bool, Need> {
		Ok(state::option(&mut self.k.root, self.cx.store, self.vp, opt)?)
	}

	/// Set an option.
	pub fn set_option(&mut self, opt: OptId, on: bool) {
		state::store_record(
			&mut self.k.root,
			self.cx.store,
			self.vp,
			KeyBuf::Opt(opt),
			Some(Record::Opt(on)),
		);
	}

	/// A zsh option (env options read their bash twin).
	pub fn zsh_option(&mut self, opt: crate::bash::zshopt::ZshOpt) -> Result<bool, Need> {
		Ok(state::zsh_option(&mut self.k.root, self.cx.store, self.vp, opt)?)
	}

	/// Set a zsh option.
	pub fn set_zsh_option(
		&mut self,
		opt: crate::bash::zshopt::ZshOpt,
		on: bool,
	) -> Result<(), Need> {
		Ok(state::set_zsh_option(&mut self.k.root, self.cx.store, self.vp, opt, on)?)
	}

	/// A non-variable record.
	pub fn record(&mut self, key: Key<'_>) -> Result<Option<Record>, Need> {
		Ok(state::record(self.cx.store, self.vp, key)?.cloned())
	}

	/// Write (or remove) a non-variable record.
	pub fn store_record(&mut self, key: KeyBuf, rec: Option<Record>) {
		state::store_record(&mut self.k.root, self.cx.store, self.vp, key, rec);
	}

	/// The function named `name`, if defined.
	pub fn function(&mut self, name: &[u8]) -> Result<Option<Record>, Need> {
		self.record(Key::Func(BStr::new(name)))
	}

	/// Positional parameters.
	pub fn positional(&mut self) -> Result<Vec<BString>, Need> {
		Ok(state::positional(&self.k.root, self.cx.store, self.vp)?)
	}
}

/// Run builtin `id` with `argv` (`argv[0]` is its name).
pub fn run(id: IntrinsicId, ctx: &mut Ctx<'_, '_>, argv: &[BString]) -> R {
	let r = dispatch(id, ctx, argv);
	// A park, an error or the end: the last argument's arithmetic results
	// go to the replay log before the builtin's run ends. A guard: no
	// argument of today's builtins reaches it with results still open (the
	// next argument's `arith_argument` ends the one before, and an argument
	// parks only after its own arithmetic ended).
	ctx.arith_end();
	if ctx.discard {
		return Ok(Outcome { status: 1, control: Control::DiscardAll });
	}
	r
}

/// [`run`]'s dispatch to the builtin's own function.
fn dispatch(id: IntrinsicId, ctx: &mut Ctx<'_, '_>, argv: &[BString]) -> R {
	use IntrinsicId as I;
	if ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& let Some(r) = zsh_args::run(id, ctx, argv)
	{
		return r;
	}
	let args = &argv[1..];
	// bash `CHECK_HELPOPT`: every builtin but these prints its help.
	if args.first().is_some_and(|a| a.as_slice() == b"--help")
		&& !matches!(id, I::Colon | I::True | I::False | I::Echo | I::Test | I::Bracket)
	{
		return help::builtin_help(ctx);
	}
	match id {
		I::Colon | I::True => done(0),
		I::False => done(1),
		I::Echo => io::echo(ctx, args),
		I::Printf => printf::printf(ctx, args),
		I::Read => io::read(ctx, args),
		I::Declare | I::Typeset => vars::declare(ctx, args, vars::DeclareKind::Declare),
		I::Local => vars::declare(ctx, args, vars::DeclareKind::Local),
		I::Export => vars::declare(ctx, args, vars::DeclareKind::Export),
		I::Readonly => vars::declare(ctx, args, vars::DeclareKind::Readonly),
		I::Unset => vars::unset(ctx, args),
		I::Shift => vars::shift(ctx, args),
		I::Set => vars::set(ctx, args),
		I::Shopt => vars::shopt(ctx, args),
		I::Let => vars::let_(ctx, args),
		I::Alias => names::alias(ctx, args),
		I::Unalias => names::unalias(ctx, args),
		I::Type => names::type_(ctx, args),
		I::Command => names::command_v(ctx, args),
		I::Compgen => names::compgen(ctx, args),
		I::Complete => names::complete(ctx, args),
		I::Compopt => names::compopt(ctx, args),
		I::Bind => misc::bind(ctx, args),
		I::Fc => history::fc(ctx, args),
		I::Hash => names::hash(ctx, args),
		I::Eval => flow::eval(ctx, args),
		I::Source | I::Dot => flow::source(ctx, args),
		I::Return => flow::return_(ctx, args),
		I::Exit => flow::exit(ctx, args),
		I::Logout => flow::logout(ctx, args),
		I::Break => flow::break_(ctx, args, false),
		I::Continue => flow::break_(ctx, args, true),
		I::Wait => flow::wait(ctx, args),
		I::Kill => kill::kill(ctx, args),
		I::Trap => trap::trap(ctx, args),
		I::Test => test::test(ctx, args, false),
		I::Bracket => test::test(ctx, args, true),
		I::Cd => dir::cd(ctx, args),
		I::Pwd => dir::pwd(ctx, args),
		I::Umask => dir::umask(ctx, args),
		I::Getopts => getopts::getopts(ctx, args),
		I::Jobs => jobs::jobs(ctx, args),
		I::Fg | I::Bg => jobs::fg_bg(ctx, argv),
		I::Suspend => jobs::suspend(ctx, args),
		I::Disown => jobs::disown(ctx, args),
		I::Mapfile | I::Readarray => mapfile::mapfile(ctx, args),
		I::Dirs => dirstack::dirs(ctx, args),
		I::Pushd => dirstack::pushd(ctx, args),
		I::Popd => dirstack::popd(ctx, args),
		I::Enable => misc::enable(ctx, args),
		I::Help => help::help(ctx, args),
		I::History => history::history(ctx, args),
		I::Times => misc::times(ctx, args),
		I::Ulimit => misc::ulimit(ctx, args),
		I::Strmatch => misc::strmatch(ctx, args),
		// `builtin NAME …` is resolved by command lookup; alone it does
		// nothing.
		I::Builtin => done(0),
		I::Caller => caller::caller(ctx, args),
		I::Emulate => options::emulate(ctx, args),
		I::Setopt => options::setopt(ctx, args, false),
		I::Unsetopt => options::setopt(ctx, args, true),
		I::Exec | I::Getln => {
			ctx.diag(Diag::Unsupported { what: format!("the `{}' builtin", ctx.name).into() });
			done(2)
		},
		// zsh-only builtins: `zsh_args::run` handles each of them in a zsh
		// unit, and no other dialect resolves them.
		I::Print
		| I::Pushln
		| I::Integer
		| I::Float
		| I::Functions
		| I::Unfunction
		| I::Autoload
		| I::Whence
		| I::Which
		| I::Where
		| I::Zmodload
		| I::Unhash
		| I::Rehash
		| I::Disable
		| I::Chdir
		| I::Bindkey
		| I::Vared
		| I::Zle
		| I::Compctl
		| I::Compcall
		| I::Compadd
		| I::Compset
		| I::Comparguments
		| I::Compdescribe
		| I::Compfiles
		| I::Compgroups
		| I::Compquote
		| I::Comptags
		| I::Comptry
		| I::Compvalues
		| I::Zstyle
		| I::Zformat
		| I::Zparseopts
		| I::Zregexparse
		| I::Strftime
		| I::Echoti
		| I::Echotc
		| I::PcreCompile
		| I::PcreStudy
		| I::PcreMatch
		| I::Private
		| I::Zpty
		| I::Zcurses
		| I::ZshClone
		| I::R
		| I::Zcompile
		| I::Limit
		| I::Unlimit
		| I::Sched
		| I::Log
		| I::Zprof
		| I::Example
		| I::Cap
		| I::Getcap
		| I::Setcap
		| I::Chgrp
		| I::Chmod
		| I::Chown
		| I::Ln
		| I::Mkdir
		| I::Mv
		| I::Rm
		| I::Rmdir
		| I::Sync
		| I::ZfChgrp
		| I::ZfChmod
		| I::ZfChown
		| I::ZfLn
		| I::ZfMkdir
		| I::ZfMv
		| I::ZfRm
		| I::ZfRmdir
		| I::ZfSync
		| I::Stat
		| I::Zstat
		| I::Zgetattr
		| I::Zsetattr
		| I::Zdelattr
		| I::Zlistattr
		| I::Syserror
		| I::Sysread
		| I::Syswrite
		| I::Sysopen
		| I::Sysseek
		| I::Zsystem
		| I::Zselect
		| I::Zsocket
		| I::Ztcp
		| I::Zftp
		| I::ModuleStub => done(2),
	}
}

/// Parse a decimal integer argument the way bash's `legal_number` does
/// (surrounding blanks allowed, optional sign).
pub fn number(arg: &[u8]) -> Option<i64> {
	let t = arg.trim_ascii();
	let (neg, digits) = match t.first() {
		Some(b'-') => (true, &t[1..]),
		Some(b'+') => (false, &t[1..]),
		_ => (false, t),
	};
	if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
		return None;
	}
	let mut v: i64 = 0;
	for &c in digits {
		v = v.wrapping_mul(10).wrapping_add(i64::from(c - b'0'));
	}
	Some(if neg { v.wrapping_neg() } else { v })
}

/// bash's `valid_number` (general.c): a decimal integer as `strtoimax`
/// reads it, with blanks before it (C `isspace`) and after it, and an
/// optional sign; `None` for anything else and for a number out of `i64`'s
/// range (`strtoimax`'s `ERANGE`), where [`number`] wraps.
pub fn valid_number(arg: &[u8]) -> Option<i64> {
	let space = |c: &u8| matches!(c, b' ' | b'\t' | b'\n' | b'\x0b' | b'\x0c' | b'\r');
	let start = arg.iter().position(|c| !space(c))?;
	let end = arg.iter().rposition(|c| !space(c))? + 1;
	let t = &arg[start..end];
	let (neg, digits) = match t.first() {
		Some(b'-') => (true, &t[1..]),
		Some(b'+') => (false, &t[1..]),
		_ => (false, t),
	};
	if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
		return None;
	}
	// Counted down, so `i64::MIN` fits.
	let mut v: i64 = 0;
	for &c in digits {
		v = v.checked_mul(10)?.checked_sub(i64::from(c - b'0'))?;
	}
	if neg { Some(v) } else { v.checked_neg() }
}

/// Leading option words of a builtin's arguments.
pub struct Opts<'a> {
	/// `(letter, on, argument)` in order; `on` is false for `+x`.
	pub flags: Vec<(u8, bool, Option<BString>)>,
	/// The operands.
	pub rest:  &'a [BString],
}

impl Opts<'_> {
	/// Whether `-c` was given.
	pub fn has(&self, c: u8) -> bool {
		self.flags.iter().any(|&(f, on, _)| f == c && on)
	}

	/// The argument of the last `-c`.
	pub fn arg(&self, c: u8) -> Option<&BString> {
		self
			.flags
			.iter()
			.rev()
			.find(|(f, ..)| *f == c)
			.and_then(|(_, _, a)| a.as_ref())
	}
}

/// Split leading `-xyz` option words off `args` (stopping at `--`, `-` or
/// the first operand). `allowed` lists the flag letters, `with_arg` the
/// letters that take an argument (attached, `-d:`, or the next word);
/// `plus` accepts `+x`. An unknown letter queues bash's `invalid option`
/// message and yields `Err(2)`.
pub fn opts<'a>(
	ctx: &mut Ctx<'_, '_>,
	args: &'a [BString],
	allowed: &[u8],
	with_arg: &[u8],
	plus: bool,
) -> Result<Opts<'a>, i32> {
	let mut flags = Vec::new();
	let mut i = 0;
	while let Some(a) = args.get(i) {
		if a.as_slice() == b"--" {
			i += 1;
			break;
		}
		let on = match a.first() {
			Some(b'-') => true,
			Some(b'+') if plus => false,
			_ => break,
		};
		if a.len() < 2 {
			break;
		}
		i += 1;
		let mut j = 1;
		while j < a.len() {
			let c = a[j];
			if with_arg.contains(&c) {
				let arg = if j + 1 < a.len() {
					BString::from(&a[j + 1..])
				} else if let Some(v) = args.get(i) {
					i += 1;
					v.clone()
				} else {
					ctx.err(Diag::Usage {
						msg: format!("-{}: option requires an argument", c as char).into(),
					});
					ctx.builtin_usage();
					return Err(2);
				};
				flags.push((c, on, Some(arg)));
				break;
			}
			if !allowed.contains(&c) {
				let sign = if on { '-' } else { '+' };
				ctx.err(Diag::Usage { msg: format!("{sign}{}: invalid option", c as char).into() });
				ctx.builtin_usage();
				return Err(2);
			}
			flags.push((c, on, None));
			j += 1;
		}
	}
	Ok(Opts { flags, rest: &args[i..] })
}
