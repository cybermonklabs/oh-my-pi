//! The VM: shells, virtual processes and the cooperative scheduler.
//!
//! [`Shell::step`] runs ready virtual processes round-robin, up to 1024 ops
//! each per turn, and returns when a script finishes, a host callout is
//! needed, every vproc is blocked, the control word asks for a pause or a
//! suspend, or the [`Budget`] runs out. Every op dispatch is a safepoint: the
//! dispatch loop loads the control word before each op.

mod api;
pub(crate) mod arith;
mod builtins;
mod callstack;
mod command;
mod control;
mod dynvars;
mod exec;
mod expand;
mod fdprobe;
mod frames;
mod fsprobe;
mod glob;
mod jobctl;
pub(crate) use jobctl::death_signal;
mod killed;
mod locale;
mod mode;
mod nested;
mod orphans;
mod pattern;
mod probe;
mod proc;
pub mod quote;
mod redir;
mod state;
mod untrapped;
mod xtrace;
mod zle;
mod zsh;

use std::{
	collections::{HashMap, HashSet, VecDeque},
	sync::{Arc, OnceLock},
	task::Waker,
};

use bstr::{BStr, BString};
use serde::{Deserialize, Serialize};

/// zsh/newuser's startup check, for the process shell's startup files.
pub use self::builtins::zsh_mod_newuser::startup_scripts as newuser_startup_scripts;
/// Test only: the turns a glob walk gave back ([`glob::tally`]).
#[cfg(all(test, target_os = "linux"))]
pub(crate) use self::glob::tally as glob_tally;
pub(crate) use self::probe::path_separator;
/// Test only: what the input probe does ([`probe::tally`]).
#[cfg(test)]
pub(crate) use self::probe::tally as input_tally;
pub use self::{
	api::ShellApi,
	arith::Cache as ArithCache,
	control::{ControlHandle, IoPoll, WakeToken},
	frames::FRAMES_VERSION,
	pattern::Cache as PatternCache,
	proc::{Run, Vproc, vproc_layout},
	text::TextKind,
	zsh::zpattern::Cache as ZshPatternCache,
};

pub(crate) fn decode_zsh_dollar_quote(s: &[u8]) -> (Vec<u8>, usize) {
	let k = zsh::text::getkeystring(s, zsh::text::getkey::DOLLARS_QUOTE);
	(k.text, k.consumed)
}
use self::{
	control::{CANCEL, Ctl, OS_SIGNAL, PAUSE, RESUME, SIGNAL, SUSPEND},
	proc::{Frame, FrameKind, Live, PendingWrite, ScriptKind},
	state::{Root, Var},
};
use crate::bash::{
	Image,
	diag::{Diag, DiagSite, render},
	engine::Engine,
	error::ShellError,
	event::{AssignScope, Event, EventData, EventMask, Origin, OriginChain, OriginLink, WaitKey},
	fd::{FdOrigin, FdRef, FdTable},
	fs::File,
	host::{EnvView, ExtProc, Host, StdFd, Verdict},
	ids::{CallId, CmdTag, Dialect, JobId, JobToken, ModeId, RunId, ToolRef, UnitId, Vpid},
	image::Records,
	ir::{self, Unit},
	signal::{DefaultAction, SigTarget, Signal},
	store::{Attrs, Change, Key, KeyBuf, MiscKey, OptId, Record, StateStore, StoreError, VarValue},
};

/// Ops a vproc runs per scheduler turn.
const SLICE: u32 = 1024;

/// bash version this engine implements (`$BASH_VERSION`).
pub const BASH_VERSION: &str = "5.3.0(1)-release";

/// Largest buffer a kernel keeps for reuse (the spare syntax tree, the unit
/// blob encoder): every ordinary command fits, and a huge one's buffers are
/// freed instead of held for the shell's lifetime.
const SPARE_BUFFER_BYTES: usize = 1 << 20;

/// Unit ids [`Kernel::written`] remembers before it starts over.
const WRITTEN_MAX: usize = 1 << 16;

/// Engine types are `Send`; hosts move shells between threads.
const _: () = {
	const fn send<T: Send>() {}
	send::<Shell>();
	send::<ToolCall>();
	send::<ControlHandle>();
};

mod text {
	/// Kind of text parsed at run time.
	#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
	pub enum TextKind {
		/// Arithmetic text (bash expands it as if double-quoted).
		Arith,
		/// Arithmetic text bash expands unquoted: an array subscript or an
		/// associative key (`expand_subscript_string`).
		ArithUnquoted,
		/// A `[[ ]]` arithmetic operand with a subscript: bash expands it
		/// with `Q_ARITH` and not as if double-quoted (`cond_expand_word`).
		ArithOperand,
		/// An unquoted here-document body.
		HereDoc,
		/// The inside of a compound array value given as a string
		/// (`declare -a d='($a)'`), parsed as the list of `declare __=(…)`.
		Compound,
	}
}

/// The host and the store, lent to the engine for one call.
///
/// The executor builds one per call from its rquickjs-backed host and store,
/// so no `'js` lifetime enters engine structs.
pub struct Cx<'a> {
	/// Side effects.
	pub host:  &'a mut dyn Host,
	/// Persistent state.
	pub store: &'a mut dyn StateStore,
}

/// Initial state of a new shell.
#[derive(Clone, Debug)]
pub struct ShellInit {
	/// Starting mode. A zsh-dialect shell starts with that emulation's
	/// options, and takes [`Self::options`] as zsh option names (`no`
	/// prefix allowed).
	pub mode:        ModeId,
	/// `$0`; also the prefix of diagnostics.
	pub argv0:       BString,
	/// Positional parameters.
	pub args:        Vec<BString>,
	/// Imported environment (names that are not identifiers are skipped;
	/// `BASH_FUNC_name%%`/`BASH_FUNC_name()` entries define exported functions).
	pub env:         Vec<(BString, BString)>,
	/// Working directory (absolute).
	pub cwd:         BString,
	/// Interactive shell semantics.
	pub interactive: bool,
	/// `set -o` / `shopt` names to set.
	pub options:     Vec<(BString, bool)>,
	/// `$$` (persisted across restores); zero selects [`Host::shell_pid`].
	pub shell_pid:   u32,
	/// Startup files (`path`, contents) the shell sources, in order, before
	/// its first script: what
	/// [`crate::bash::invocation::ShellArgs::startup_files`] names and the
	/// host found (`BASH_ENV`, a login shell's profiles).
	pub startup:     Vec<(BString, BString)>,
	/// Unexported parameters a zsh shell sets from its command line before
	/// its startup files: `ZSH_EXECUTION_STRING` (the `-c` string) and
	/// `ZSH_SCRIPT` (the script file).
	pub zsh_params:  Vec<(BString, BString)>,
	/// The system zsh's function directories, which a zsh shell's `fpath`
	/// starts with when the environment sets no `FPATH` (zsh's compiled-in
	/// `FPATH_DIR` and its subdirectories). `None`: zsh 5.9's default
	/// layout.
	pub zsh_fpath:   Option<Vec<BString>>,
	/// Whose shell it is: a user's, or a program's ([`Profile::Tool`]).
	pub profile:     Profile,
	/// bash sets `HOME` from the password database when the environment has
	/// none: a login shell by `argv[0]` outside posix mode
	/// ([`crate::bash::invocation::ShellArgs::login_home`]).
	pub login_home:  bool,
}

/// Whose shell a [`Shell`] is, which decides whether it may touch its
/// user's interactive state. Recorded at [`Shell::create`]
/// ([`MiscKey::Profile`]); nested shells (`bash -c`, `zsh -i`) inherit it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Profile {
	/// A user's own shell (`omp zsh`, obash): history, the line editor and
	/// the completion system work as in bash and zsh.
	#[default]
	User,
	/// A shell a program drives (an agent's `bash` tool, an embedder's
	/// session). It never reads, writes or records history (`fc -R/-W/-A`,
	/// `history -r/-w/-a/-n` fail on any history file; zsh's automatic
	/// load and save do not run), never edits lines on a terminal, has no
	/// completion system or key bindings (zsh/zle, zsh/complete,
	/// zsh/complist, zsh/computil, zsh/compctl, zsh/zleparameter and
	/// zsh/deltochar do not load, so `zle`, `bindkey`, `vared`, `compadd`, …
	/// fail; bash's `complete`, `compopt` and `bind` do not exist, while
	/// `compgen` lists names for scripts), and a nested interactive shell skips
	/// the interactive startup files (`~/.bashrc`, `$ENV`, `/etc/zshrc`,
	/// `.zshrc`) where completion and history are set up.
	Tool,
}

/// Whether `vp`'s shell was created with [`Profile::Tool`].
///
/// # Errors
/// [`StoreError`] when the record cannot be read.
pub fn is_tool(store: &mut dyn StateStore, vp: &Vproc) -> Result<bool, StoreError> {
	Ok(matches!(
		state::record(store, vp, Key::Misc(MiscKey::Profile))?,
		Some(Record::Misc(v)) if v.as_slice() == b"tool"
	))
}

impl Default for ShellInit {
	fn default() -> Self {
		Self {
			mode:        ModeId::Bash,
			argv0:       BString::from("bash"),
			args:        Vec::new(),
			env:         Vec::new(),
			cwd:         BString::from("/"),
			interactive: false,
			options:     Vec::new(),
			shell_pid:   0,
			startup:     Vec::new(),
			zsh_params:  Vec::new(),
			zsh_fpath:   None,
			profile:     Profile::User,
			login_home:  false,
		}
	}
}

/// A script to run ([`Shell::submit`]).
pub struct Script {
	/// Source bytes.
	pub source:           Arc<[u8]>,
	/// Where they came from (diagnostic prefixes, events).
	pub origin:           Origin,
	/// Mode to parse and run in; the vproc's mode before the run comes
	/// back when it ends (`None`: the shell's current mode, which an
	/// `emulate` in the script changes for later runs too).
	pub mode:             Option<ModeId>,
	/// Positional parameters for the script, replacing the inherited current
	/// positional scope in a new subshell without changing its caller.
	pub args:             Option<Vec<BString>>,
	/// Which virtual process runs it.
	pub vproc:            VprocSel,
	/// Opaque host tag, echoed in `RunStart`.
	pub tag:              u64,
	/// Working directory for the run.
	pub cwd:              Option<BString>,
	/// Exported variables for the run.
	pub env:              Vec<(BString, BString)>,
	/// Changes to inherited non-shell environment entries for a new subshell.
	/// A `None` name clears them; otherwise `None` removes and `Some` sets.
	pub foreign_env:      Vec<(Option<BString>, Option<BString>)>,
	/// Shell variable names whose inherited bindings must not be exported in
	/// the new subshell, including bindings hidden by local scopes.
	pub unexport_env:     Vec<BString>,
	/// On Unix, the host hears of an `exec` replacing the run's vproc that
	/// the system refuses because the command line is too long (`E2BIG`,
	/// `ENAMETOOLONG`, `ENOMEM`): the shell prints nothing for it, the run
	/// ends with status 126, and [`Shell::exec_refusal`] has the error. A
	/// callout can then retry with fewer arguments (`xargs`). A tool the run
	/// calls hears of it as well ([`ToolCall::too_long_to_caller`]) and hands
	/// such a refusal of its own command up the same way
	/// ([`CallOutcome::TooLong`]). Set it only for a script that runs nothing
	/// before that `exec` or tool (a callout's generated `exec` of a program,
	/// or its call of `timeout`, `nohup`, `env` or `ifne`, in a subshell with
	/// [`Script::as_program`]; the `exec` of the program `timeout` or `nohup`
	/// runs): a retry would run all of it again.
	pub too_long_to_host: bool,
	/// With [`Script::too_long_to_host`], the host hears of every other
	/// refusal of that `exec` too (`EACCES`, `ENOENT` of a `#!` interpreter,
	/// `ENAMETOOLONG` of a path), and of an `exec` that found nothing to run
	/// (`ENOENT`; `EACCES` for a directory), the same way: nothing printed,
	/// status 126 (127 for `ENOENT`), [`Shell::exec_refusal`] has the error.
	/// `ENOEXEC` is no refusal: the file runs as a script. Set it only for an
	/// `exec` whose host reports a command it cannot run in its own words:
	/// `env`'s callout, and the `exec` of the program `timeout` or `nohup`
	/// runs (coreutils' `failed to run command`).
	pub refusals_to_host: bool,
	/// The new subshell stands for a program the caller started (a callout
	/// running a utility's command), whose children never see the caller's
	/// shell-only state. It starts with none of the caller's functions (its
	/// exported ones reach programs in the environment, as `BASH_FUNC_`
	/// entries, and can no longer be called), aliases or DEBUG, ERR and
	/// RETURN traps (even under `functrace` or `errtrace`), with `xtrace`
	/// off and every builtin enabled. What the subshell defines or sets
	/// itself is its own, as in any shell: a function its command defines
	/// runs, a `trap` it sets fires.
	pub as_program:       bool,
	/// Immutable source input for this subshell and its children.
	pub source_snapshot:  Option<Arc<omp_builtins::extras::SourceSnapshot>>,
}

impl Script {
	/// A command script (`-c` semantics) on the root vproc.
	pub fn command(source: impl Into<Arc<[u8]>>) -> Self {
		Self {
			source:           source.into(),
			origin:           Origin::Command,
			mode:             None,
			args:             None,
			vproc:            VprocSel::Root,
			tag:              0,
			cwd:              None,
			env:              Vec::new(),
			foreign_env:      Vec::new(),
			unexport_env:     Vec::new(),
			too_long_to_host: false,
			refusals_to_host: false,
			as_program:       false,
			source_snapshot:  None,
		}
	}
}

/// Virtual process selection of a [`Script`].
///
/// `Root` runs in the shell itself, after earlier root scripts: its changes
/// persist, and [`Script::cwd`] / [`Script::env`] / [`Script::args`] are
/// applied to the root state when the script starts (as `cd`, `export` and
/// `set --` would). The `NewSubshell*` forms run in a fresh vproc with a
/// copy-on-write view of the root state, concurrently with other vprocs;
/// `cwd`, `env` and `args` apply to that subshell only.
pub enum VprocSel {
	/// The root vproc.
	Root,
	/// A new subshell vproc sharing the root's fds.
	NewSubshell,
	/// A new subshell vproc with its own fds 0, 1, 2.
	NewSubshellWithStdio([RunStdio; 3]),
}

/// One standard stream of a `NewSubshellWithStdio` run.
pub enum RunStdio {
	/// The root's fd.
	Inherit,
	/// Closed.
	Closed,
	/// This host file (a stdin blob, an output capture). Lost on restore.
	File(Box<dyn File>),
}

/// How much work one [`Shell::step`] may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Budget {
	/// Ops (safepoints).
	pub max_ops: u32,
	/// Wall time, checked between scheduler turns.
	pub max_ns:  u64,
}

impl Default for Budget {
	/// 20 000 ops or 2 ms.
	fn default() -> Self {
		Self { max_ops: 20_000, max_ns: 2_000_000 }
	}
}

/// Why [`Shell::step`] returned.
#[derive(Debug)]
pub enum Step {
	/// A script finished (others may continue).
	Done {
		/// The script.
		run:    RunId,
		/// Its final status.
		status: i32,
	},
	/// Run a host callout; answer with [`Shell::complete`] (in any order).
	/// The store is up to date when this is returned.
	Call {
		/// Answer key.
		id:   CallId,
		/// What to run.
		call: ToolCall,
	},
	/// Every vproc waits (on a pipe, callout, task, external or pending fs
	/// op); await [`ControlHandle::poll_runnable`], then step again.
	Blocked,
	/// Paused by [`ControlHandle::pause`] or a `Verdict::Pause`; returned
	/// until [`ControlHandle::resume`].
	Paused,
	/// The drain requested by [`ControlHandle::request_suspend`] reached a
	/// global safepoint: [`Shell::externalize`] now captures a complete
	/// snapshot. Returned once; the next `step` continues normally.
	SuspendReady,
	/// Budget exhausted with runnable work left.
	Yield,
	/// Nothing submitted.
	Idle,
}

/// A host callout to run ([`Step::Call`]).
#[derive(Clone, Debug)]
pub struct ToolCall {
	/// From [`Resolved::Tool`](crate::bash::Resolved::Tool).
	pub tool:               ToolRef,
	/// Expanded argv.
	pub argv:               Vec<BString>,
	/// Calling vproc.
	pub vpid:               Vpid,
	/// Output tag of this execution.
	pub tag:                CmdTag,
	/// Working directory.
	pub cwd:                BString,
	/// fds 0, 1, 2 (also reachable by number through [`ShellApi`]).
	pub stdio:              [FdRef; 3],
	/// Further open fds.
	pub extra_fds:          Vec<(i32, FdRef)>,
	/// Environment.
	pub env:                EnvView,
	/// File-creation mask: the shell's `umask`.
	pub umask:              u32,
	/// The calling run was submitted with [`Script::too_long_to_host`]: a
	/// tool that has done nothing a retry would repeat when it runs its
	/// command (`timeout`, `nohup`; the extras `env` without `--env0-from`
	/// and `ifne`) answers [`CallOutcome::TooLong`] when the system
	/// refuses that command's line as too long, so the host that submitted
	/// the run retries with fewer arguments (`xargs`).
	pub too_long_to_caller: bool,
	pub source_snapshot:    Option<Arc<omp_builtins::extras::SourceSnapshot>>,
}

/// How a host callout ended.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CallOutcome {
	/// Exit status.
	Exit(i32),
	/// Killed by a (virtual) signal: status 128 + n.
	Signaled(Signal),
	/// Failed: printed as `name: line N: tool: msg`, status 1.
	Error(BString),
	/// For a call with [`ToolCall::too_long_to_caller`]: the system refused
	/// the tool's command as too long with this error (`E2BIG`,
	/// `ENAMETOOLONG`, `ENOMEM`). The calling run hears of it as of its own
	/// refused `exec`: status 126, nothing printed, and
	/// [`Shell::exec_refusal`] has the error.
	TooLong(i32),
}

/// An `exec` the system refused, that the run's host hears of instead of
/// a diagnostic ([`Shell::exec_refusal`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExecRefusal {
	/// The error (`errno`).
	pub errno:    i32,
	/// The command line is too long ([`Script::too_long_to_host`]: a
	/// utility retries it with fewer arguments), as against a command that
	/// cannot run ([`Script::refusals_to_host`]).
	pub too_long: bool,
}

/// One shell: transient execution state only (scheduler, vprocs, frames,
/// caches). Persistent state lives in the [`StateStore`]. `Send`; holds no
/// host references.
pub struct Shell {
	k:         Kernel,
	/// Boxed: a `Vproc` is ~650 bytes and the vector doubles, so idle
	/// subshells would pay up to twice that in spare capacity (target:
	/// ≤ 2,048 B per idle vproc back to back).
	#[expect(clippy::vec_box, reason = "slack capacity of 8-byte slots, not of whole vprocs")]
	procs:     Vec<Box<Vproc>>,
	rr:        usize,
	/// A slice cut short by the step budget or a control request: the vproc
	/// and the ops it has left. The next step continues it, so which vproc
	/// runs when depends only on op counts, never on where the host's steps,
	/// pauses or snapshots fall.
	slice:     Option<(Vpid, u32)>,
	/// Set while an ended job awaits its output's flush: the wake count from
	/// before the host was asked, to park at so a flush since then wakes the
	/// shell.
	flushing:  Option<u64>,
	/// Subshell vprocs that ended since the last orphan check: their
	/// children are orphans ([`EngineConfig::end_orphan_jobs`] only).
	///
	/// [`EngineConfig::end_orphan_jobs`]: crate::bash::EngineConfig::end_orphan_jobs
	gone:      Vec<Vpid>,
	/// Orphaned job trees still watched for in-engine work (see the
	/// `orphans` module); empty unless [`Self::gone`] ever had entries.
	orphans:   Vec<Vpid>,
	/// Builtins' asks to take in the exits already available, not answered
	/// yet ([`Kernel::ask_exits`], [`Self::take_in_exits`]). Imaged, as
	/// [`Self::slice`] is: the asker stays parked across a snapshot, and
	/// only the answer wakes it.
	taking_in: Vec<TakeIn>,
	/// Vprocs adopted that have not had a turn yet: a take-in owes none of
	/// the asker's own such jobs a turn ([`Self::take_in_exits`]). Imaged
	/// with [`Self::taking_in`].
	fresh:     Vec<Vpid>,
	/// Ops run since this shell was made or restored, over every step
	/// ([`Self::ops`]). Live only: not imaged.
	ops:       u64,
	/// The take-ins of vprocs about to start their bash `CHLD` trap
	/// ([`Kernel::chld_asked`]), as [`Self::taking_in`] for builtins. Not
	/// imaged: a restored vproc asks again, and the answer only lets its
	/// trap start.
	chld_in:   Vec<TakeIn>,
}

/// One builtin's ask to take in the exits already available
/// ([`Kernel::ask_exits`]), until the scheduler answers it
/// ([`Shell::take_in_exits`]). Every vproc keeps its place in the
/// round-robin; nothing runs out of turn.
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct TakeIn {
	/// The vproc whose builtin asked.
	asker: Vpid,
	/// The vprocs that had work when it asked, but for the asker's own jobs
	/// that had not had a turn yet.
	seen:  Vec<Vpid>,
	/// The turns still owed before the answer: each vproc of `seen` once,
	/// and once more the parent of each of them that ended since (it takes
	/// that end in).
	owed:  Vec<Vpid>,
}

/// One step of the take-ins `takes` of the askers `asked`
/// ([`Shell::take_in_exits`]): `ran` had its turn; an asker gone asks no
/// more; each new asker starts a take-in, owed one turn by every other
/// vproc with work, but for its own jobs that had no turn yet (`fresh`);
/// each take-in no vproc owes a turn any more is answered, its asker moved
/// from `asked` to `answers`. Whether parked vprocs must poll again (a
/// take-in started, or one was answered).
fn take_in_step(
	procs: &[Box<Vproc>],
	fresh: &[Vpid],
	ran: Vpid,
	asked: &mut Vec<Vpid>,
	takes: &mut Vec<TakeIn>,
	answers: &mut Vec<Vpid>,
) -> bool {
	for t in takes.iter_mut() {
		t.owed.retain(|&v| v != ran);
	}
	asked.retain(|&v| procs.iter().any(|p| p.vpid == v));
	takes.retain(|t| asked.contains(&t.asker));
	let mut wake = false;
	for &asker in asked.iter() {
		if takes.iter().any(|t| t.asker == asker) {
			continue;
		}
		let seen: Vec<Vpid> = procs
			.iter()
			.filter(|p| {
				p.vpid != asker
					&& p.has_work()
					&& !p.stopped
					&& !(p.parent == Some(asker) && fresh.contains(&p.vpid))
			})
			.map(|p| p.vpid)
			.collect();
		takes.push(TakeIn { asker, owed: seen.clone(), seen });
		wake = true;
	}
	let mut answered = Vec::new();
	takes.retain(|t| {
		let owing = t.owed.iter().any(|&v| {
			procs
				.iter()
				.any(|p| p.vpid == v && p.has_work() && !p.stopped)
		});
		if !owing {
			answered.push(t.asker);
		}
		owing
	});
	if answered.is_empty() {
		return wake;
	}
	asked.retain(|v| !answered.contains(v));
	answers.retain(|&v| procs.iter().any(|p| p.vpid == v));
	// Each asker answered is one still here: its take-in is one of
	// `asked`, which keeps only those.
	answers.extend(answered);
	true
}

/// The shell's `$SECONDS` clock as `MiscKey::StartNs` keeps it: the start
/// in host clock ns, then `:` and bash's assigned value when it is not 0,
/// then `:plain` once `unset SECONDS` removed its special meaning (`123`,
/// `123:5`, `123:0:plain`), so a record no `SECONDS=` in bash code changed
/// is the plain number it was.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StartRecord {
	pub start:   u64,
	pub seconds: i64,
	pub plain:   bool,
}

impl std::fmt::Display for StartRecord {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match (self.seconds, self.plain) {
			(0, false) => write!(f, "{}", self.start),
			(s, false) => write!(f, "{}:{s}", self.start),
			(s, true) => write!(f, "{}:{s}:plain", self.start),
		}
	}
}

impl std::str::FromStr for StartRecord {
	type Err = std::num::ParseIntError;

	fn from_str(s: &str) -> Result<Self, Self::Err> {
		let mut parts = s.splitn(3, ':');
		let start = parts.next().unwrap_or_default().parse()?;
		let seconds = parts.next().map_or(Ok(0), str::parse)?;
		Ok(Self { start, seconds, plain: parts.next() == Some("plain") })
	}
}

/// The arithmetic results of one argument of a builtin that runs again
/// ([`Kernel::arith_replay`]).
#[derive(Debug, Default)]
pub struct ArithReplay {
	/// Each result in the order the argument evaluated them.
	pub values: Vec<i64>,
	/// The next result to take.
	pub next:   usize,
	/// An evaluation is under way: arithmetic it runs inside (a variable's
	/// value evaluated as an expression) is its own, not one to take.
	pub inside: bool,
}

/// Shell-wide state shared by all vprocs (kept apart from `procs` so ops can
/// borrow a vproc and the kernel at once).
pub struct Kernel {
	pub engine:             Arc<Engine>,
	pub ctl:                Arc<Ctl>,
	pub waker:              Waker,
	/// Facts derived from the root state in the store (the state itself
	/// lives in the store).
	pub root:               Root,
	pub mask:               EventMask,
	pub seq:                u64,
	pub next_vpid:          u32,
	pub next_run:           u64,
	pub next_call:          u64,
	pub next_cmd:           u64,
	pub next_job:           u32,
	pub done:               VecDeque<(RunId, i32)>,
	/// Per run: 1 until it ends, plus each live non-root vproc descended
	/// from it. At zero the host releases what it keeps for the run
	/// ([`Host::run_released`]).
	pub run_holds:          HashMap<RunId, u32>,
	pub calls_out:          VecDeque<(CallId, ToolCall)>,
	pub results:            HashMap<CallId, CallOutcome>,
	/// Units announced by each vproc to the current observer. A prior
	/// background vproc's rejected events must not suppress current units.
	/// Not imaged: restored/cached frames announce lazily when executed.
	pub announced:          HashSet<(Vpid, UnitId, Option<crate::bash::event::SourceOrigin>)>,
	/// Observed script origins by actual activation depth. Empty without
	/// tracing.
	pub trace_sources:      HashMap<Vpid, HashMap<usize, exec::ScriptSource>>,
	/// Origin of each currently executing source-context unit in its actual
	/// vproc.
	pub trace_unit_origins: HashMap<Vpid, Arc<HashMap<UnitId, crate::bash::event::SourceOrigin>>>,
	/// Unit blobs known to be in the store ([`Kernel::note_written`]); at
	/// most [`WRITTEN_MAX`] ids.
	pub written:            HashSet<UnitId, crate::bash::ids::UnitIdState>,
	/// Reused buffer for encoding unit blobs ([`Kernel::persist_unit`]); not
	/// imaged.
	blob_buf:               Vec<u8>,
	/// The `next_vpid` value last written as `MiscKey::NextVpid`
	/// ([`Kernel::vpid`], [`Kernel::sync_root`]).
	pub written_vpid:       u32,
	pub paused:             bool,
	pub argv0:              BString,
	pub shell_pid:          u32,
	/// Idempotent fs ops dropped by the last suspend (re-issued on resume).
	pub dropped_fs:         u32,
	/// Child vprocs created during a turn, adopted by the scheduler after it.
	/// Every child vproc has a `Record::Proc` from its adoption until its
	/// exit status is collected ([`Kernel::proc_exited`],
	/// [`Kernel::proc_collect`]). Boxed as `Shell::procs` holds them:
	/// adoption moves pointers, and the capacity a burst leaves behind is 8
	/// bytes a slot, not a whole vproc (`cmd &` in a loop spawns ~200 per
	/// slice: that kept ~600 bytes per idle vproc; the target is ≤ 2,048 B back
	/// to back).
	#[expect(clippy::vec_box, reason = "slack capacity of 8-byte slots, not of whole vprocs")]
	pub spawned:            Vec<Box<Vproc>>,
	/// The records an asynchronous command's signal ignores
	/// (`exec::ignore_async_signals`) last turned which (mode, records)
	/// into: the next one forked from the same records shares them. Held
	/// weakly, so neither the root's records nor an exited job's stay
	/// shared through it.
	pub async_ignored:      Option<(ModeId, Records, Records)>,
	/// Subshells the host submitted to the root since the last turn (no
	/// store at hand): `adopt` gives each the root's state then, with its
	/// script's changes.
	pending_forks:          Vec<(Vpid, ForkEdits)>,
	/// The shell's `$RANDOM` generator state (written through as
	/// `MiscKey::Random` by [`Kernel::next_random`] and
	/// [`Kernel::seed_random`]); a forked vproc draws from its own copy
	/// ([`proc::Clock`]).
	pub rand:               state::Random,
	/// `unset RANDOM` or an array assignment in bash code removed the
	/// special meaning of the shell's `RANDOM`: it is a plain variable from
	/// then on (kept in `MiscKey::Random`, [`state::random_record`]); a
	/// forked vproc has its own ([`proc::Clock`]).
	pub random_plain:       bool,
	/// The host clock reading of the shell's start or of its last `SECONDS=`
	/// in bash code (bash's `shellstart`; `MiscKey::StartNs`); a forked
	/// vproc has its own ([`proc::Clock`], [`Kernel::start_of`]).
	pub start_ns:           u64,
	/// The shell's last `SECONDS=` value in bash code (bash's
	/// `seconds_value_assigned`), which `$SECONDS` adds to the seconds since
	/// `start_ns` (kept in `MiscKey::StartNs` with it, [`StartRecord`]).
	pub seconds:            i64,
	/// `unset SECONDS` or an array assignment in bash code removed the
	/// special meaning of the shell's `SECONDS`: it is a plain variable from
	/// then on (kept in `MiscKey::StartNs`, [`StartRecord`]); a forked vproc
	/// has its own ([`proc::Clock`]).
	pub seconds_plain:      bool,
	/// `unset` in bash code removed these value cells of the shell (bits of
	/// `dynvars::CELLS` indices): plain variables from then on (kept in
	/// `MiscKey::CellsPlain`); a forked vproc has its own ([`proc::Clock`]).
	pub cells_plain:        u16,
	/// Redirections bash makes in a child are being applied (a subshell's
	/// own, a forked simple command's: [`redir::apply_in_child`]): bash
	/// expands them in the child, after the fork, so each expansion pass of
	/// their words runs on that child's state, which the command's words
	/// share ([`redir::ChildState`]), and a lookup of the special `RANDOM`
	/// or `SECONDS` there leaves the shell's value cell alone
	/// ([`dynvars::store_value`]). Set only during that call, which restores
	/// it before it returns; not imaged.
	pub redirs_in_child:    bool,
	/// The virtual pid a `$BASHPID` reads during an expansion pass on that
	/// child's state ([`redir::enter_child`]): bash makes those redirections
	/// in the command's child, so `$BASHPID` there is the child's, not the
	/// shell's. The next free vpid, peeked, not taken; set only for the
	/// pass, which restores it; not imaged.
	pub redirs_child_pid:   Option<Vpid>,
	/// The arithmetic results a builtin's argument evaluates from
	/// [`builtins::Ctx::arith_argument`] to [`builtins::Ctx::arith_end`]
	/// ([`expand::arith_value`]): taken in order on a run again after a
	/// later argument's `$(…)` or a probe, logged on the first run. Set only
	/// during that argument; not imaged (the replay log holds the results).
	pub arith_replay:       Option<ArithReplay>,
	/// Startup files (`path`, contents) the root vproc sources when its
	/// first run starts ([`ShellInit::startup`]); not imaged (the first run
	/// starts at the first step).
	pub startup:            Vec<(BString, BString)>,
	/// Which DEBUG/ERR/RETURN traps may be set: lets `exec::start_trap`
	/// skip its checks before every command; not imaged.
	pub pseudo_traps:       exec::PseudoTraps,
	/// bash's `INT` as each vproc that has one has it ([`IntNote`]): where its
	/// last wait began, or noted while it waits for its foreground job or reads
	/// a command substitution. Kept here, not on the vproc, which stays in its
	/// size budget; an entry goes when its vproc ends. Not imaged: a snapshot
	/// drops a wait in flight.
	pub int_notes:          Vec<(Vpid, IntNote)>,
	/// The subshell vprocs that die of a signal, not reaped yet, with the
	/// signal: by their own end at its default action (`Shell`'s `kill`), as
	/// the program they are ([`external_ended`]), as the one `( … )` they
	/// wait for ([`Shell::reaped`]: one process in bash), or through their
	/// own EXIT trap (bash `termsig_handler` kills the subshell with the
	/// signal once the trap has run). Their parent reads it at the reap
	/// ([`Shell::reaped`]): a hold of `INT` for its foreground job, and the
	/// job of a background one (bash `WIFSIGNALED`). Apart from
	/// [`Self::int_notes`]: a wait the EXIT trap begins rewrites those. In
	/// the frames image: a snapshot between the death and the reap keeps it.
	pub deaths:             Vec<(Vpid, Signal)>,
	/// Notices of foreground subshells a signal killed
	/// ([`killed::subshell_ended`]) held until the `( … )`'s own
	/// redirections are undone: the vproc, the depth of its frame, the
	/// notice. An entry goes when its vproc ends. In the frames image.
	pub held_notices:       Vec<(Vpid, u32, BString)>,
	/// The vprocs whose pending `INT` trap bash runs with the job list
	/// frozen ([`proc::ScriptKind::Trap`]'s `frozen`): the `INT` came while
	/// the vproc waited for a forked foreground command (bash's `wait_for`
	/// runs the trap). Kept here, not on the vproc, which stays in its size
	/// budget; an entry goes when the trap starts or its vproc ends. Not
	/// imaged: a snapshot drops the wait in flight.
	pub frozen_ints:        Vec<Vpid>,
	/// Signals sent to the shell while the program the root runs in place
	/// of itself (`exec`, [`proc::NoFork::in_place`]) was still being
	/// spawned: the program gets them once it exists (a spawn that fails
	/// drops them). Not imaged: a snapshot drops a spawn in flight.
	pub forward:            crate::bash::SigSet,
	/// The root's process runs a program in place of the shell (`exec`, or
	/// the last command of a `-c` string, in the root or a zsh `( … )` run in
	/// place): each signal whose default action ends the process is caught
	/// for it and forwarded ([`untrapped::program_in_place`]). Not imaged.
	pub program_in_place:   bool,
	/// The jump the running op makes comes after bash's `top_level_cleanup`
	/// ([`exec::jump_out`]); the arm that takes the op's flow reads and
	/// clears it. Not imaged: set and read within one op.
	pub top_level_cleanup:  bool,
	/// Re-parsed `${ ;}` bodies ([`exec::NoforkUnits`]); not imaged.
	pub nofork_units:       exec::NoforkUnits,
	/// The functions each zsh word code digest (`.zwc`) holds, by path,
	/// with the modification time and size they were read at
	/// ([`Kernel::dump_funcs`]): an `$fpath` search asks of the same digests
	/// for every function it resolves. Per shell, as its host's files are
	/// (shells sharing an engine may see other files at a path); not imaged.
	zsh_dumps:              parking_lot::Mutex<HashMap<BString, DumpFuncs>>,
	/// Syntax-tree buffers of the last command run, lent to the next parse
	/// ([`Parser::recycle`](crate::bash::syntax::Parser::recycle); at most
	/// [`SPARE_BUFFER_BYTES`], see [`Kernel::keep_spare_tree`]); not imaged.
	pub spare_tree:         crate::bash::syntax::Tree,
	/// The arithmetic this shell evaluated last ([`arith::Recent`]); not
	/// imaged.
	pub arith_recent:       arith::Recent,
	/// [`arith_recent`](Self::arith_recent) for zsh's evaluator.
	pub zsh_arith_recent:   zsh::math::Recent,
	/// The last event clock reading while it is still current
	/// ([`Kernel::stamp`]): set by a reading that ends a duration or starts a
	/// command, cleared by [`Kernel::clock_stale`] before anything that can
	/// take time (a vproc's turn, an op other than control flow, I/O,
	/// parsing, a builtin). Lets the `CmdStart`, `CmdExpanded` and
	/// `FuncEnter` events of a command (and a function's `FuncExit`) share
	/// one `Host::now_ns` with the previous `CmdEnd` (xeon overhead profile:
	/// `now_ns` a third of the default-mask event cost). Not imaged.
	pub clock:              Option<u64>,
	/// The empty document an async command without job control reads as
	/// `/dev/null`, shared by all of them (it never yields a byte, so one
	/// object serves every reader): an fd object and two buffers less per
	/// background vproc (idle vproc ≤ 2,048 B back to back). Not imaged (a
	/// restored child keeps its own object).
	pub null_input:         Option<FdRef>,
	/// `(label, caller)`: the labeled subshell trees host callouts started
	/// ([`ShellApi::run_subshell_in`]) and the vproc that ran each callout;
	/// virtual signals to the caller reach the tree (`Shell::deliver`).
	/// Pruned there once no vproc carries the label; not imaged (callouts
	/// do not survive a restore).
	pub callout_labels:     Vec<(u32, Vpid)>,
	/// The root's background jobs (their vpids) as its current script
	/// started: an earlier script's work, which a cancel of this one spares
	/// (`Shell::apply_requests`) unless the host marks its commands
	/// ([`Self::marks_commands`]). Set at every root run start; not imaged.
	pub prior_jobs:         Vec<Vpid>,
	/// The root's jobs as the host's current command started
	/// ([`Shell::start_command`]): earlier commands' work, of which that
	/// command's output gives no notice (`killed::earlier_command_job`), and
	/// which a cancel of the command spares, in place of
	/// [`Self::prior_jobs`]. Empty for a host that never calls it, whose root
	/// scripts run as one script, as bash runs one. Not imaged: a host that
	/// calls it starts each command on an idle shell and images only between
	/// commands, and the next command sets it again.
	pub earlier_cmd_jobs:   Vec<Vpid>,
	/// The host marks its commands ([`Shell::start_command`]): one command
	/// can run as several root scripts, and a cancel spares only earlier
	/// commands' jobs ([`Self::earlier_cmd_jobs`]), not the jobs an earlier
	/// root script of the same command started. Not imaged, as that list.
	pub marks_commands:     bool,
	/// The last root run that `exit` or `set -e` ended
	/// ([`Shell::ended_by_exit`]); not imaged.
	pub exited:             Option<RunId>,
	/// Signal deaths of external programs replacing a submitted run, pending
	/// its completion report; callouts do not survive frame restoration.
	pub exec_signals:       HashMap<RunId, i32>,
	/// Signal death associated with the most recently reported run.
	pub reported_signal:    Option<(RunId, i32)>,
	/// Resource usage of submitted subshell runs that ended
	/// ([`Vproc::usage`] of their vproc), pending their completion report;
	/// not imaged, as callouts do not survive frame restoration.
	pub run_usage:          HashMap<RunId, crate::bash::host::ProcUsage>,
	/// Resource usage of the most recently reported run.
	pub reported_usage:     Option<(RunId, crate::bash::host::ProcUsage)>,
	/// The signal the root shell died of ([`Shell::killed_by`]); not imaged.
	pub killed_by:          Option<i32>,
	/// The root's process has ended, and its host steps on what it left
	/// running ([`Shell::leave`]): the root takes no reap or signal of its
	/// own any more. Imaged: a process that continues the shell
	/// ([`Shell::hand_over`]) goes on without the root.
	pub root_left:          bool,
	/// While [`Shell::hand_over`] images the shell: the OS handles of the
	/// host objects that go with the image, by slot. Not imaged.
	pub passing:            Option<Vec<crate::bash::host::OsHandle>>,
	/// `exec`s the system refused, replacing a run submitted with
	/// [`Script::too_long_to_host`], pending its completion report; not
	/// imaged, like `exec_signals`.
	pub exec_refusals:      HashMap<RunId, ExecRefusal>,
	/// Refusal associated with the most recently reported run.
	pub reported_refusal:   Option<(RunId, ExecRefusal)>,
	/// Background jobs whose pid is still to be settled
	/// ([`proc::Bang`]): imaged (a restored job still decides).
	pub bangs:              Vec<proc::Bang>,
	/// Live observed background commands, indexed independently of Bash's job
	/// tables.
	units:                  HashMap<Vpid, BackgroundUnit>,
	/// `extdebug`: pipeline stages a failing DEBUG trap skips, waiting for
	/// their `Spawn` ([`proc::DebugSkip`]), one list per vproc and frame:
	/// imaged (a snapshot can fall between two stages' traps). A list whose
	/// `Spawn` never ran (a trap `return`ed) is dropped when a `Spawn` at
	/// that frame or above next runs its stage traps (also with the trap
	/// gone: the pseudo-trap check stays set once a DEBUG trap was).
	pub debug_skips:        Vec<proc::DebugSkip>,
	/// `(job, ops)`: the ops what decides a background job's pid has run
	/// since a reader of the pid parked ([`Shell::decide_waited_bangs`]);
	/// dropped when the job settles. Imaged with the unfinished slice.
	pub bang_spent:         Vec<(Vpid, u32)>,
	/// `(child, vproc)`: an in-engine child the vproc that decides a job's
	/// pid waits for (a command substitution, a subshell, a pipeline
	/// stage), transitively ([`Kernel::bang_kin_add`]). A program such a
	/// child runs is one the job waits for: the job keeps its virtual pid
	/// when it starts. Imaged; dropped when the child ends or the job settles.
	pub bang_kin:           Vec<(Vpid, Vpid)>,
	/// `(vproc, OS pid)`: jobs settled on their program's OS pid during the
	/// turn, and pipeline stages that are just the program they spawned
	/// ([`stage_spawned`]), written into the job tables and `$!` of every
	/// vproc, and into the records of the processes of a job and of a
	/// pipeline a vproc waits for ([`proc::JobProc`]), by the scheduler after
	/// it (`Shell::adopt`); empty between turns, not imaged.
	pub settled:            Vec<(Vpid, u32)>,
	/// `(OS pid, vproc, job)`: a job's `$!` names a program a vproc other
	/// than the job's own runs (a background pipeline's last stage), so
	/// `kill` of that pid signals that vproc, and finds no process once it
	/// ended though the job runs on. Dropped when the job ends; not imaged
	/// (a restored shell signals the job's vproc).
	pub pid_owners:         Vec<(u32, Vpid, Vpid)>,
	/// The live vprocs that bash and zsh run in processes of their own, as
	/// a host that gives forks processes starts them
	/// ([`crate::bash::Host::fork_process`], [`ForkLinks`]). Not imaged:
	/// rebuilt from the vprocs at a restore.
	pub forks:              ForkLinks,
	/// Vprocs whose builtin is about to report job state and asked first to
	/// take in the exits already available ([`Kernel::ask_exits`]). Each
	/// stays here until the scheduler answers it after a turn
	/// (`Shell::take_in_exits`) or its builtin goes on without the answer
	/// ([`Kernel::withdraw_exits`]). Imaged: the asker stays parked across a
	/// snapshot.
	pub exits_asked:        Vec<Vpid>,
	/// Vprocs whose ask the scheduler answered: their builtin, run again,
	/// reports now ([`Kernel::exits_taken`]). Imaged.
	pub exits_taken:        Vec<Vpid>,
	/// Vprocs about to start their bash `CHLD` trap that asked first to take
	/// in the exits already available, as a builtin does
	/// ([`Kernel::ask_chld`], `Shell::take_in_exits`). Not imaged: a
	/// restored vproc asks again.
	pub chld_asked:         Vec<Vpid>,
	/// Vprocs whose `CHLD` take-in was answered: the trap runs they owe
	/// start now, and the answer stays until the last of them started. Not
	/// imaged.
	pub chld_taken:         Vec<Vpid>,
	/// Jobs `disown` dropped before the scheduler adopted them: their
	/// record names no parent (`Shell::adopt`, [`Kernel::disown`]). Empty
	/// between turns; not imaged.
	pub disowned:           Vec<Vpid>,
	/// The math options ([`zsh::arith::math_options`]) last read for a vproc
	/// without an image (the root), with the [`state::Root::opts_gen`] and mode
	/// they were read under: every `(( ))` asks.
	pub math_opts:          Option<(u64, ModeId, zsh::math::Options)>,
	/// Background jobs' lone commands whose redirections wait for their name
	/// to resolve ([`proc::Deferral`]): imaged (a restored command goes on).
	pub deferrals:          Vec<proc::Deferral>,
	/// The externals that give background jobs their `$!` whose program
	/// was busy ([`proc::BusySpawn`]), by deciding vproc; not imaged (a
	/// restored spawn meets the busy program again).
	pub busy:               Vec<(Vpid, proc::BusySpawn)>,
	/// `(job vproc, stage vpids)`: the vpids of the processes of a background
	/// pipeline job ([`proc::Job::procs`]), reserved as the job starts (bash
	/// forks each stage then), which that vproc's pipeline gives its stages
	/// as it starts them ([`Self::take_stage_vpids`]). Dropped when the vproc
	/// ends; imaged (a restored job still starts its stages).
	pub stage_vpids:        Vec<(Vpid, Vec<Vpid>)>,
	/// Job control of the interactive shell (process groups, the
	/// terminal, stop events); not imaged.
	pub jobctl:             jobctl::JobCtl,
	/// The jobs forks may list ([`Shell::live_jobs`]); not imaged.
	job_ends:               HashMap<Vpid, JobEnd>,
}

/// A job that runs in the shell a fork came from, for the fork to follow.
#[derive(Clone)]
pub(crate) struct LiveJob {
	pub vpid: Vpid,
	/// Its status and the signal it died of, once it ended.
	pub end:  Arc<OnceLock<(i32, Option<Signal>)>>,
}

/// The side of [`LiveJob::end`] the shell that runs the job holds. The job is
/// lost (status 137) with it.
#[derive(Default)]
struct JobEnd(Arc<OnceLock<(i32, Option<Signal>)>>);

impl Drop for JobEnd {
	fn drop(&mut self) {
		self.0.get_or_init(|| (137, None));
	}
}

struct BackgroundUnit {
	token:    JobToken,
	job:      JobId,
	parent:   Option<JobToken>,
	run:      RunId,
	// A pipeline's `$!` is its last stage, not a transferable single program.
	pipeline: bool,
}

/// A child vproc's entry in the process table ([`Kernel::proc_state`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProcState {
	/// Still running.
	Running,
	/// Finished with this status; not collected yet.
	Exited(i32),
}

impl ProcState {
	/// The exit status once finished.
	pub const fn exited(self) -> Option<i32> {
		match self {
			Self::Running => None,
			Self::Exited(status) => Some(status),
		}
	}
}

/// A digest's function names, with the modification time (ns) and size
/// of the file they were read from.
type DumpFuncs = ((i64, u64), Arc<std::collections::HashSet<BString>>);

impl Kernel {
	/// Vproc `vpid`'s [`IntNote`].
	pub(super) fn int_note(&self, vpid: Vpid) -> Option<IntNote> {
		self
			.int_notes
			.iter()
			.find(|(v, _)| *v == vpid)
			.map(|&(_, note)| note)
	}

	/// Set vproc `vpid`'s [`IntNote`] (`None`: drop it).
	pub(super) fn set_int_note(&mut self, vpid: Vpid, note: Option<IntNote>) {
		let at = self.int_notes.iter().position(|(v, _)| *v == vpid);
		match (at, note) {
			(Some(i), Some(note)) => self.int_notes[i].1 = note,
			(Some(i), None) => {
				self.int_notes.swap_remove(i);
			},
			(None, Some(note)) => self.int_notes.push((vpid, note)),
			(None, None) => {},
		}
	}

	/// Subshell vproc `vpid` dies of `sig` ([`Self::deaths`]): of the last
	/// signal that ends it.
	pub(super) fn dies_of(&mut self, vpid: Vpid, sig: Signal) {
		match self.deaths.iter_mut().find(|(v, _)| *v == vpid) {
			Some(death) => death.1 = sig,
			None => self.deaths.push((vpid, sig)),
		}
	}

	/// The signal vproc `vpid` died of ([`Self::deaths`]), if any; its entry
	/// goes.
	pub(super) fn died_of(&mut self, vpid: Vpid) -> Option<Signal> {
		let at = self.deaths.iter().position(|(v, _)| *v == vpid)?;
		Some(self.deaths.swap_remove(at).1)
	}

	/// The functions (metafied names) of the digest `path` as this shell
	/// last read it, while its modification time and size are `stamp`.
	pub(crate) fn dump_funcs(
		&self,
		path: &[u8],
		stamp: (i64, u64),
	) -> Option<Arc<std::collections::HashSet<BString>>> {
		self
			.zsh_dumps
			.lock()
			.get(path)
			.filter(|(s, _)| *s == stamp)
			.map(|(_, f)| Arc::clone(f))
	}

	/// Remember the functions `funcs` of the digest `path` at `stamp`.
	pub(crate) fn cache_dump_funcs(
		&self,
		path: &[u8],
		stamp: (i64, u64),
		funcs: Arc<std::collections::HashSet<BString>>,
	) {
		self
			.zsh_dumps
			.lock()
			.insert(BString::from(path), (stamp, funcs));
	}

	/// One more hold on run `run` ([`Kernel::run_holds`]).
	fn hold_run(&mut self, run: RunId) {
		if run != RunId(0) {
			*self.run_holds.entry(run).or_insert(0) += 1;
		}
	}

	/// Drop a hold on run `run`; the last one releases the run to `host`,
	/// unless a vproc it started this turn awaits adoption (which holds it).
	pub fn release_run(&mut self, host: &mut dyn Host, run: RunId) {
		let Some(holds) = self.run_holds.get_mut(&run) else {
			return;
		};
		*holds = holds.saturating_sub(1);
		if *holds == 0 && !self.spawned.iter().any(|p| p.lineage.run() == run) {
			self.run_holds.remove(&run);
			host.run_released(run);
		}
	}

	fn new(engine: &Arc<Engine>, mut root: Root, argv0: BString, shell_pid: u32) -> Self {
		root.set_platform(engine.config().platform);
		let ctl = Ctl::new();
		Self {
			engine: Arc::clone(engine),
			waker: control::engine_waker(&ctl),
			ctl,
			root,
			mask: EventMask::DEFAULT,
			seq: 0,
			next_vpid: engine.config().vpid_base,
			next_run: 1,
			next_call: 1,
			next_cmd: 1,
			next_job: 1,
			done: VecDeque::new(),
			run_holds: HashMap::new(),
			calls_out: VecDeque::new(),
			results: HashMap::new(),
			announced: HashSet::new(),
			trace_sources: HashMap::new(),
			trace_unit_origins: HashMap::new(),
			written: HashSet::default(),
			blob_buf: Vec::new(),
			written_vpid: engine.config().vpid_base,
			paused: false,
			argv0,
			shell_pid,
			dropped_fs: 0,
			spawned: Vec::new(),
			pending_forks: Vec::new(),
			async_ignored: None,
			rand: state::Random::new(1),
			random_plain: false,
			start_ns: 0,
			seconds: 0,
			seconds_plain: false,
			cells_plain: 0,
			redirs_in_child: false,
			redirs_child_pid: None,
			arith_replay: None,
			startup: Vec::new(),
			pseudo_traps: exec::PseudoTraps::default(),
			int_notes: Vec::new(),
			deaths: Vec::new(),
			held_notices: Vec::new(),
			frozen_ints: Vec::new(),
			forward: crate::bash::SigSet::EMPTY,
			program_in_place: false,
			top_level_cleanup: false,
			nofork_units: HashMap::new(),
			zsh_dumps: parking_lot::Mutex::new(HashMap::new()),
			spare_tree: crate::bash::syntax::Tree::default(),
			arith_recent: arith::Recent::default(),
			zsh_arith_recent: zsh::math::Recent::default(),
			clock: None,
			null_input: None,
			callout_labels: Vec::new(),
			prior_jobs: Vec::new(),
			earlier_cmd_jobs: Vec::new(),
			marks_commands: false,
			exited: None,
			exec_signals: HashMap::new(),
			reported_signal: None,
			run_usage: HashMap::new(),
			reported_usage: None,
			killed_by: None,
			root_left: false,
			passing: None,
			exec_refusals: HashMap::new(),
			reported_refusal: None,
			bangs: Vec::new(),
			units: HashMap::new(),
			debug_skips: Vec::new(),
			bang_spent: Vec::new(),
			bang_kin: Vec::new(),
			settled: Vec::new(),
			pid_owners: Vec::new(),
			forks: ForkLinks::default(),
			exits_asked: Vec::new(),
			exits_taken: Vec::new(),
			chld_asked: Vec::new(),
			chld_taken: Vec::new(),
			disowned: Vec::new(),
			math_opts: None,
			deferrals: Vec::new(),
			busy: Vec::new(),
			stage_vpids: Vec::new(),
			jobctl: jobctl::JobCtl::default(),
			job_ends: HashMap::new(),
		}
	}

	/// Record the root's background jobs as earlier scripts' work
	/// ([`Kernel::prior_jobs`]), as a root script is about to start.
	pub fn note_prior_jobs(&mut self, root: &Vproc) {
		self.prior_jobs.clear();
		self.prior_jobs.extend(root.jobs.iter().map(|job| job.vpid));
	}

	/// The redirections `vproc`'s command leaves to the process it spawns,
	/// while it decides ([`proc::Deferral`]).
	pub fn deferral(&mut self, vproc: Vpid) -> Option<&mut proc::Deferral> {
		self.deferrals.iter_mut().find(|d| d.vproc == vproc)
	}

	/// `vproc` ended, or its command did: forget what it was deciding.
	pub fn forget_deferral(&mut self, vproc: Vpid) {
		if !self.deferrals.is_empty() {
			self.deferrals.retain(|d| d.vproc != vproc);
		}
	}

	/// `vpid`'s builtin is about to report job state: the scheduler first
	/// takes in the exits already available ([`Kernel::exits_asked`]), then
	/// the builtin runs again.
	pub fn ask_exits(&mut self, vpid: Vpid) {
		if !self.exits_asked.contains(&vpid) {
			self.exits_asked.push(vpid);
		}
	}

	/// `vpid` is about to start its bash `CHLD` trap: the scheduler first
	/// takes in the exits already available ([`Kernel::chld_asked`]), as
	/// bash's `waitchld` reaps every child that ended before it runs the
	/// trap, so each of them owes its run ([`owe_chld`] drops one reaped
	/// while the trap runs).
	pub fn ask_chld(&mut self, vpid: Vpid) {
		if !self.chld_asked.contains(&vpid) {
			self.chld_asked.push(vpid);
		}
	}

	/// Whether the scheduler answered `vpid`'s [`Kernel::ask_exits`]; the
	/// answer is used up.
	pub fn exits_taken(&mut self, vpid: Vpid) -> bool {
		let Some(i) = self.exits_taken.iter().position(|&v| v == vpid) else {
			return false;
		};
		self.exits_taken.swap_remove(i);
		true
	}

	/// Whether `vpid`'s take-in ask has been answered ([`Self::exits_taken`])
	/// without consuming the answer, unlike [`Self::exits_taken`]: a check
	/// before a builtin runs (`command::exec` takes a take-in builtin's exits
	/// in before its redirections, so a snapshot during the wait strands no
	/// redirect to a host file).
	pub fn took_exits(&self, vpid: Vpid) -> bool {
		self.exits_taken.contains(&vpid)
	}

	/// `vpid`'s builtin goes on without the answer to its ask: every job of
	/// its vproc ended before the answer came (a parked asker runs again at
	/// each wake), so nothing is left to take in, and it asks no more.
	pub fn withdraw_exits(&mut self, vpid: Vpid) {
		self.exits_asked.retain(|&v| v != vpid);
	}

	/// Whether `vpid`'s builtin asked to take in exits and has not run again
	/// since its answer ([`Kernel::exits_asked`], [`Kernel::exits_taken`]):
	/// its command is still running, with that command's redirections.
	pub fn asking(&self, vpid: Vpid) -> bool {
		self.exits_asked.contains(&vpid) || self.exits_taken.contains(&vpid)
	}

	/// `disown` dropped the job whose vproc is `vpid`: it is no child of the
	/// shell for `wait` any more (bash deletes the job; `wait` neither waits
	/// for it nor finds it, unless by the status bash keeps), so its record
	/// names no parent ([`Self::started`] is false) and keeps doing so once it
	/// ends ([`Self::proc_exited`]); `kill` still finds the process while it
	/// runs. It is still the shell's child for its end: bash's `waitchld`
	/// counts every child it reaps, so the end owes a `SIGCHLD` trap run as
	/// any child's does (`Shell::reaped` takes the vproc's parent).
	pub fn disown(&mut self, store: &mut dyn StateStore, vpid: Vpid) {
		if self.spawned.iter().any(|p| p.vpid == vpid) {
			self.disowned.push(vpid);
			return;
		}
		if let Ok(Some(&Record::Proc { status, .. })) = store.get(Key::Proc(vpid)) {
			let rec = Record::Proc { parent: None, status };
			self.root.write(store, Change::Put(Key::Proc(vpid), rec));
		}
	}

	/// The pid of background job `job` is still to be settled
	/// ([`proc::Bang`]): readers of it wait (`WaitKey::Proc(job)`), and
	/// `kill` leaves its signal for the decision ([`Self::hold_signal`]).
	pub fn bang_pending(&self, job: Vpid) -> bool {
		self.bangs.iter().any(|b| b.job == job)
	}

	/// Whether vproc `vproc` decides a background job's pid
	/// ([`proc::Bang`]) for which `kill` holds signals
	/// ([`Self::hold_signal`]).
	pub fn holds(&self, vproc: Vpid) -> bool {
		self
			.bangs
			.iter()
			.any(|b| b.vproc == vproc && b.held != crate::bash::SigSet::EMPTY)
	}

	/// Vproc `vproc`, still deciding a job's pid ([`proc::Bang`]), acts
	/// with no program (it reports an error, or ends): if `kill` held
	/// signals for the job ([`Self::holds`]), the job is known by its
	/// virtual pid and they go first ([`Self::settle_bang`]). Whether they
	/// did: the caller returns `Flow::Block(WaitKey::Signal)`, and its op
	/// runs again after them.
	pub fn take_held(&mut self, vproc: Vpid) -> bool {
		self.holds(vproc) && self.settle_bang(vproc, None)
	}

	/// `kill` sends `sig` to background job `job` while its pid is still to
	/// be settled ([`Self::bang_pending`]). After a pipeline retargets its
	/// decision, each stage still deciding holds the signal; stages already
	/// running receive it on the bus. A stop discards a held `CONT`, and a
	/// `CONT` the held stops, as the kernel does for pending process signals.
	pub fn hold_signal(&mut self, job: &proc::Job, sig: Signal) {
		let Some(i) = self.bangs.iter().position(|b| b.job == job.vpid) else {
			return;
		};
		let hold = |bang: &mut proc::Bang| {
			let mut held = bang.held;
			match sig.default_action() {
				DefaultAction::Stop => held = held.without(Signal::Cont),
				DefaultAction::Continue => {
					for stop in [Signal::Stop, Signal::Tstp, Signal::Ttin, Signal::Ttou] {
						held = held.without(stop);
					}
				},
				_ => {},
			}
			bang.held = held.with(sig);
		};
		if self.bangs[i].vproc != job.vpid
			&& let Some(procs) = job.procs.as_deref()
		{
			for stage in &procs.list {
				if matches!(stage.state, proc::ProcState::Exited(_) | proc::ProcState::Killed(_)) {
					continue;
				}
				if let Some(bang) = self.bangs.iter_mut().find(|b| b.vproc == stage.vpid) {
					hold(bang);
				} else {
					ControlHandle(self.ctl.clone()).signal(SigTarget::Tree(stage.vpid), sig);
				}
			}
		} else {
			hold(&mut self.bangs[i]);
		}
	}

	/// Settle the job vproc `vproc` decides ([`proc::Bang`]): known by the
	/// OS pid `os`, or by its virtual pid (`None`). Wakes the readers. The
	/// signals `kill` held for the job ([`Self::hold_signal`]) go on the
	/// bus to the deciding vproc and what it runs, which take them at the
	/// next safepoint: the program `os` names gets them, or, with no
	/// program, the vproc before it runs its command. Whether there were
	/// any: a caller about to run that command returns
	/// `Flow::Block(WaitKey::Signal)` then, and its op runs again after them
	/// (as for a signal that comes before a spawn).
	pub fn settle_bang(&mut self, vproc: Vpid, os: Option<u32>) -> bool {
		if !self.busy.is_empty() {
			self.busy.retain(|(v, _)| *v != vproc);
		}
		let Some(i) = self.bangs.iter().position(|b| b.vproc == vproc) else {
			return false;
		};
		let bang = self.bangs.swap_remove(i);
		if !self.bang_spent.is_empty() {
			self.bang_spent.retain(|&(job, _)| job != bang.job);
		}
		if self.bangs.is_empty() {
			// Also the children of a vproc a job's decision moved from
			// (`exec::retarget_bang`).
			self.bang_kin.clear();
		} else if !self.bang_kin.is_empty() {
			self.bang_kin.retain(|&(_, decider)| decider != bang.vproc);
		}
		if let Some(pid) = os {
			self.settled.push((bang.job, pid));
			if bang.vproc != bang.job {
				self.pid_owners.push((pid, bang.vproc, bang.job));
			}
		}
		jobctl::bang_settled(self, bang.vproc, os);
		self.ctl.notify();
		for sig in bang.held.iter() {
			ControlHandle(self.ctl.clone()).signal(SigTarget::Tree(bang.vproc), sig);
		}
		bang.held != crate::bash::SigSet::EMPTY
	}

	/// The vpids reserved for the stages of the pipeline that is job vproc
	/// `job`'s whole command ([`Self::stage_vpids`]), taken as it starts
	/// them; none for any other vproc.
	pub fn take_stage_vpids(&mut self, job: Vpid) -> Vec<Vpid> {
		match self.stage_vpids.iter().position(|(j, _)| *j == job) {
			Some(i) => self.stage_vpids.swap_remove(i).1,
			None => Vec::new(),
		}
	}

	/// `parent` started `child`, an in-engine child it waits for (a command
	/// substitution, a subshell, a pipeline stage): when `parent` decides a
	/// job's pid, or is such a child of the vproc that does, so is `child`
	/// ([`Kernel::bang_kin`]).
	pub fn bang_kin_add(&mut self, parent: Vpid, child: Vpid) {
		if self.bangs.is_empty() {
			return;
		}
		let decider = if self.bangs.iter().any(|b| b.vproc == parent) {
			Some(parent)
		} else {
			self
				.bang_kin
				.iter()
				.find(|&&(c, _)| c == parent)
				.map(|&(_, d)| d)
		};
		if let Some(decider) = decider {
			self.bang_kin.push((child, decider));
		}
	}

	/// The copy of `p`'s `$RANDOM` generator and `$SECONDS` clock a fork
	/// gives its child, with whether `unset` removed their special meaning:
	/// bash code reseeds the generator on the child's first `$RANDOM`
	/// unless the child assigns `RANDOM` first.
	pub fn fork_clock(&self, p: &Vproc) -> proc::Clock {
		proc::Clock {
			rand:          p.clock.map_or(self.rand, |c| c.rand),
			reseed:        true,
			start_ns:      self.start_of(p),
			seconds:       p.clock.map_or(self.seconds, |c| c.seconds),
			seconds_plain: self.plain(p, dynvars::Special::Seconds),
			random_plain:  self.plain(p, dynvars::Special::Random),
			cells_plain:   p.clock.map_or(self.cells_plain, |c| c.cells_plain),
		}
	}

	/// Next `$RANDOM` (0..=32767) of `vp`. A forked vproc draws from its own
	/// generator ([`proc::Clock`]), which bash code reseeds on the first
	/// draw unless `RANDOM` was assigned (bash `get_random_number`'s
	/// `seeded_subshell`) and zsh code draws on from its parent's; the
	/// shell's own is written through.
	pub fn next_random(&mut self, cx: &mut Cx<'_>, vp: &mut Vproc) -> u32 {
		let bash = vp.mode.dialect() == crate::bash::ids::Dialect::Bash;
		if let Some(clock) = vp.clock.as_mut() {
			if clock.reseed && bash {
				clock.rand = state::Random::new((cx.host.random() & 0xffff_ffff) as u32);
				clock.reseed = false;
			}
			return clock.rand.next();
		}
		let v = self.rand.next();
		self.write_random(cx.store);
		v
	}

	/// `RANDOM=seed` in `vp`: its own generator when forked (no reseed
	/// follows), else the shell's, written through.
	pub fn seed_random(&mut self, store: &mut dyn StateStore, vp: &mut Vproc, seed: i64) {
		if let Some(clock) = vp.clock.as_mut() {
			clock.rand.seed(seed);
			clock.reseed = false;
			return;
		}
		self.rand.seed(seed);
		self.write_random(store);
	}

	/// The shell's generator record ([`state::random_record`]).
	pub fn write_random(&mut self, store: &mut dyn StateStore) {
		self.root.set_misc(
			store,
			MiscKey::Random,
			state::random_record(self.rand, self.random_plain),
		);
	}

	/// The host clock reading of `vp`'s start or last `SECONDS=` in bash
	/// code (bash's `shellstart`: `printf '%(…)T' -2`, `time`): a forked
	/// vproc's own ([`proc::Clock`]), else the shell's.
	pub fn start_of(&self, vp: &Vproc) -> u64 {
		vp.clock.as_ref().map_or(self.start_ns, |c| c.start_ns)
	}

	/// The host clock reading `vp`'s `$SECONDS` counts from: its start, moved
	/// back by the value of its last `SECONDS=` in bash code (zsh code's
	/// `$SECONDS`).
	pub fn seconds_origin(&self, vp: &Vproc) -> u64 {
		let (start, seconds) = vp
			.clock
			.as_ref()
			.map_or((self.start_ns, self.seconds), |c| (c.start_ns, c.seconds));
		start.wrapping_sub((seconds as u64).wrapping_mul(1_000_000_000))
	}

	/// `$SECONDS` in bash code at host clock reading `now`: the value of
	/// `vp`'s last `SECONDS=` plus the whole seconds since its start (bash's
	/// `get_seconds`, `seconds_value_assigned + time_since_start`).
	pub fn seconds_now(&self, vp: &Vproc, now: u64) -> i64 {
		let (start, seconds) = vp
			.clock
			.as_ref()
			.map_or((self.start_ns, self.seconds), |c| (c.start_ns, c.seconds));
		let since = (now.wrapping_sub(start) as i64).div_euclid(1_000_000_000);
		seconds.wrapping_add(since)
	}

	/// Whether `unset`, or an array assignment, removed the special meaning
	/// of `vp`'s `RANDOM` or `SECONDS` in bash code.
	pub const fn plain(&self, vp: &Vproc, s: dynvars::Special) -> bool {
		match (s, vp.clock.as_ref()) {
			(dynvars::Special::Random, Some(c)) => c.random_plain,
			(dynvars::Special::Random, None) => self.random_plain,
			(dynvars::Special::Seconds, Some(c)) => c.seconds_plain,
			(dynvars::Special::Seconds, None) => self.seconds_plain,
		}
	}

	/// `SECONDS=…` in `vp`: its start is `start` and `$SECONDS` adds
	/// `seconds` (bash code: now and the value, as bash's `assign_seconds`;
	/// zsh code: the moved origin and 0). The shell's are written through.
	pub fn set_seconds(
		&mut self,
		store: &mut dyn StateStore,
		vp: &mut Vproc,
		start: u64,
		seconds: i64,
	) {
		if let Some(clock) = vp.clock.as_mut() {
			clock.start_ns = start;
			clock.seconds = seconds;
			return;
		}
		self.start_ns = start;
		self.seconds = seconds;
		self.write_start(store);
	}

	/// `unset` or an array assignment in bash code: `vp`'s `RANDOM` or
	/// `SECONDS` is a plain variable from now on. The shell's is written
	/// through.
	pub fn set_plain(&mut self, store: &mut dyn StateStore, vp: &mut Vproc, s: dynvars::Special) {
		match (s, vp.clock.as_mut()) {
			(dynvars::Special::Random, Some(c)) => c.random_plain = true,
			(dynvars::Special::Seconds, Some(c)) => c.seconds_plain = true,
			(dynvars::Special::Random, None) => {
				self.random_plain = true;
				self.write_random(store);
			},
			(dynvars::Special::Seconds, None) => {
				self.seconds_plain = true;
				self.write_start(store);
			},
		}
	}

	/// Whether `unset` removed the value cell `dynvars::CELLS[i]` of `vp` in
	/// bash code.
	pub fn cell_plain(&self, vp: &Vproc, i: usize) -> bool {
		(vp.clock.map_or(self.cells_plain, |c| c.cells_plain) & (1 << i)) != 0
	}

	/// `unset` of the value cell `dynvars::CELLS[i]` in bash code: a plain
	/// variable of `vp` from now on. The shell's is written through.
	pub fn set_cell_plain(&mut self, store: &mut dyn StateStore, vp: &mut Vproc, i: usize) {
		if let Some(c) = vp.clock.as_mut() {
			c.cells_plain |= 1 << i;
			return;
		}
		self.cells_plain |= 1 << i;
		self
			.root
			.set_misc(store, MiscKey::CellsPlain, self.cells_plain.to_string());
	}

	/// The shell's clock record ([`StartRecord`]).
	fn write_start(&mut self, store: &mut dyn StateStore) {
		let record =
			StartRecord { start: self.start_ns, seconds: self.seconds, plain: self.seconds_plain };
		self
			.root
			.set_misc(store, MiscKey::StartNs, record.to_string());
	}

	/// A fresh vpid; the counter is written through (a shell restored from
	/// the store alone never reuses one). The caller checked
	/// [`Self::vpids_left`]: none is given past [`Vpid::CEILING`], and the
	/// counter never wraps into numbers an OS pid can take.
	pub fn vpid(&mut self, store: &mut dyn StateStore) -> Vpid {
		debug_assert!(self.next_vpid <= Vpid::CEILING, "no vpid left: the caller checks vpids_left");
		let v = Vpid(self.next_vpid);
		self.next_vpid = self.next_vpid.saturating_add(1);
		self.written_vpid = self.next_vpid;
		self
			.root
			.set_misc(store, MiscKey::NextVpid, self.next_vpid.to_string());
		v
	}

	/// Vpids still to give ([`Vpid::CEILING`] is the last): a command that
	/// needs more fails before it builds anything, as bash's does when it
	/// cannot fork ([`exec::fork_failed`]).
	pub const fn vpids_left(&self) -> u32 {
		(Vpid::CEILING + 1).saturating_sub(self.next_vpid)
	}

	/// Write `unit`'s blob ([`BlobSlot::Unit`](crate::bash::store::BlobSlot))
	/// once per id: a function body is in the store from its definition on,
	/// so a shell restored from the store alone keeps its line numbers.
	pub fn persist_unit(&mut self, store: &mut dyn StateStore, unit: &Unit) {
		if !self.note_written(unit.id) {
			return;
		}
		let mut buf = core::mem::take(&mut self.blob_buf);
		buf.clear();
		let written = postcard::to_extend(unit, buf)
			.map_err(StoreError::Encode)
			.and_then(|buf| {
				let put = store.put_blob(crate::bash::store::BlobSlot::Unit(unit.id), &buf);
				if buf.capacity() <= SPARE_BUFFER_BYTES {
					self.blob_buf = buf;
				}
				put
			});
		if let Err(err) = written {
			self.written.remove(&unit.id);
			self.fail(err);
		}
	}

	/// Note that `id`'s blob is in the store; `false` when it already was
	/// known. Past [`WRITTEN_MAX`] ids the set starts over: forgetting one
	/// only costs writing its blob again, while a long-lived shell compiles
	/// new units without end.
	pub(crate) fn note_written(&mut self, id: UnitId) -> bool {
		if self.written.len() >= WRITTEN_MAX && !self.written.contains(&id) {
			self.written.clear();
		}
		self.written.insert(id)
	}

	/// Lend `tree`'s buffers to the next parse ([`Kernel::spare_tree`]),
	/// unless they outgrew [`SPARE_BUFFER_BYTES`]: one huge command's tree
	/// is freed rather than held for the shell's lifetime.
	pub(crate) fn keep_spare_tree(&mut self, tree: crate::bash::syntax::Tree) {
		if tree.heap_bytes() <= SPARE_BUFFER_BYTES {
			self.spare_tree = tree;
		}
	}

	/// Write the root vproc's in-place fields ([`state::sync_root`]) and a
	/// vpid counter advanced without the store (`Shell::submit`): called
	/// before every engine call returns.
	pub fn sync_root(&mut self, store: &mut dyn StateStore, root: &mut Vproc) {
		state::sync_root(&mut self.root, store, root);
		if self.next_vpid != self.written_vpid {
			self.written_vpid = self.next_vpid;
			self
				.root
				.set_misc(store, MiscKey::NextVpid, self.next_vpid.to_string());
		}
	}

	/// A fresh job id; the counter is written through.
	pub fn job_id(&mut self, store: &mut dyn StateStore) -> JobId {
		let id = JobId(self.next_job);
		self.next_job += 1;
		self
			.root
			.set_misc(store, MiscKey::NextJob, self.next_job.to_string());
		id
	}

	/// The vproc that runs (or ran) the program OS pid `pid` names when
	/// that is not its job's own vproc ([`Self::pid_owners`]).
	pub fn pid_owner(&self, pid: u32) -> Option<Vpid> {
		self
			.pid_owners
			.iter()
			.find(|&&(p, ..)| p == pid)
			.map(|&(_, owner, _)| owner)
	}

	/// The fork whose process `vpid` runs in, and its forked ancestors,
	/// nearest first ([`ForkLinks::chain`]); empty for a vproc the root's
	/// process runs.
	pub fn fork_chain(&self, vpid: Vpid) -> Vec<Vpid> {
		self.forks.chain(vpid)
	}

	/// The OS pid of the process `vpid` runs in, when it is a fork's and
	/// the host gives forks processes of their own
	/// ([`crate::bash::Host::fork_process`]). A job whose pid is still to
	/// be settled ([`proc::Bang`]) is known by it from now on, as bash's
	/// forked child is by its pid at once.
	pub fn fork_pid(&mut self, host: &mut dyn Host, vpid: Vpid) -> Option<u32> {
		let chain = self.fork_chain(vpid);
		let own = self.forks.process_of(vpid);
		if chain.first() != Some(&own) {
			return None;
		}
		let pid = host.fork_process(&chain)?;
		// The vproc that decides the job's pid: the job's own, or the last
		// stage of the pipeline it is.
		if let Some(bang) = self
			.bangs
			.iter()
			.find(|b| self.forks.process_of(b.vproc) == own && b.stage != proc::BangStage::Callout)
			.copied()
		{
			self.settle_bang(bang.vproc, Some(pid));
		}
		Some(pid)
	}

	/// The OS pid of the process of `job`, an asynchronous child of `reader`
	/// (`$!`: a background job, a process substitution, a coprocess) whose
	/// pid no program decides ([`Self::bang_pending`]), where the host gives
	/// forks processes of their own: started now if it has none, as bash's
	/// forked child has its pid at once. A child made in this turn is linked
	/// here ([`ForkLinks`]), before [`Shell::step`]'s adoption does. The job
	/// tables and every `$!` naming it take the pid as the turn ends
	/// ([`Kernel::settled`]).
	pub fn job_process(&mut self, host: &mut dyn Host, reader: &Vproc, job: Vpid) -> Option<u32> {
		if !host.forks_have_processes() || self.bang_pending(job) {
			return None;
		}
		if let Some(p) = self.spawned.iter().find(|p| p.vpid == job)
			&& p.parent == Some(reader.vpid)
			&& let Some(link) = self.forks.link_of(p, Some(reader))
		{
			self.forks.add(job, link);
		}
		let pid = self.fork_pid(host, job)?;
		if !self.settled.contains(&(job, pid)) {
			self.settled.push((job, pid));
		}
		Some(pid)
	}

	/// Child vproc `vpid` of `parent` ended with `status`; the record stays
	/// until the status is collected ([`Self::proc_collect`]). A record
	/// `disown` left with no parent ([`Self::disown`]) keeps naming none:
	/// `wait` does not find it, and `kill` of `$!` still sees the child gone.
	pub fn proc_exited(
		&mut self,
		store: &mut dyn StateStore,
		vpid: Vpid,
		parent: Option<Vpid>,
		status: i32,
	) {
		self.pid_owners.retain(|&(.., job)| job != vpid);
		if let Some(end) = self.job_ends.remove(&vpid) {
			let died = self.deaths.iter().find(|(v, _)| *v == vpid);
			end.0.get_or_init(|| (status, died.map(|&(_, sig)| sig)));
		}
		self.stage_vpids.retain(|(job, _)| *job != vpid);
		let parent = match store.get(Key::Proc(vpid)) {
			Ok(Some(Record::Proc { parent: None, .. })) => None,
			_ => parent,
		};
		let rec = Record::Proc { parent, status: Some(status) };
		self.root.write(store, Change::Put(Key::Proc(vpid), rec));
	}

	/// Child vproc `vpid`'s state: `None` unknown (never started here, or
	/// collected). A store failure reads as unknown (and is kept for the
	/// next turn).
	pub fn proc_state(&mut self, store: &mut dyn StateStore, vpid: Vpid) -> Option<ProcState> {
		match store.get(Key::Proc(vpid)) {
			Ok(Some(Record::Proc { status, .. })) => {
				Some(status.map_or(ProcState::Running, ProcState::Exited))
			},
			Ok(_) => None,
			Err(err) => {
				self.root.fail(err);
				None
			},
		}
	}

	/// Whether `vp` started child vproc `vpid` (its record names `vp` as
	/// parent): a subshell copies `$!`, not its parent's children.
	pub fn started(&mut self, store: &mut dyn StateStore, vp: Vpid, vpid: Vpid) -> bool {
		match store.get(Key::Proc(vpid)) {
			Ok(Some(Record::Proc { parent, .. })) => *parent == Some(vp),
			Ok(_) => false,
			Err(err) => {
				self.root.fail(err);
				false
			},
		}
	}

	/// Take the exit status of finished child vproc `vpid` (its record goes);
	/// `None` while it runs or when unknown.
	pub fn proc_collect(&mut self, store: &mut dyn StateStore, vpid: Vpid) -> Option<i32> {
		let status = self.proc_state(store, vpid)?.exited()?;
		self.root.write(store, Change::Del(Key::Proc(vpid)));
		Some(status)
	}

	/// The clock for an event now: the last reading while it is still
	/// current ([`Self::clock`]), else a fresh [`crate::bash::Host::now_ns`]
	/// that later events may share. For events at the start of something
	/// (`CmdStart`, `CmdExpanded`, `FuncEnter`).
	#[inline]
	pub fn stamp(&mut self, cx: &Cx<'_>) -> u64 {
		match self.clock {
			Some(t) => t,
			None => self.read_clock(cx),
		}
	}

	/// A fresh [`crate::bash::Host::now_ns`] (a duration ends here: `CmdEnd`),
	/// kept for the events that follow ([`Self::stamp`]).
	#[inline]
	pub fn read_clock(&mut self, cx: &Cx<'_>) -> u64 {
		let t = cx.host.now_ns();
		self.clock = Some(t);
		t
	}

	/// Something that can take time starts (or a vproc's turn does): the
	/// next [`Self::stamp`] reads the clock.
	#[inline]
	pub const fn clock_stale(&mut self) {
		self.clock = None;
	}

	/// Emit an event without a node if its kind is enabled; applies the
	/// host's verdict.
	#[inline]
	pub fn emit(
		&mut self,
		cx: &mut Cx<'_>,
		(vpid, mode): (Vpid, ModeId),
		run: Option<&Run>,
		data: EventData<'_>,
	) {
		if self.mask.contains(data.kind()) {
			let t_ns = cx.host.now_ns();
			self.deliver_at(cx, (vpid, mode), run, data, t_ns);
		}
	}

	/// The event of [`Self::emit`] handed to the host, out of line: its
	/// callers inline only the mask test (a disabled kind costs one AND and
	/// touches nothing else).
	#[inline(never)]
	fn deliver_at(
		&mut self,
		cx: &mut Cx<'_>,
		(vpid, mode): (Vpid, ModeId),
		run: Option<&Run>,
		data: EventData<'_>,
		t_ns: u64,
	) {
		let ev = Event::of_run(self.seq, t_ns, vpid, run, mode, data);
		self.send(cx, &ev);
	}

	/// Hand `ev` (numbered with the current `seq`) to the host and apply its
	/// verdict. Inline: at the hot `emit_op_at` sites the event costs the
	/// host's call and nothing around it; a verdict other than `Continue`
	/// takes the out-of-line [`Self::apply_verdict`].
	#[inline]
	fn send(&mut self, cx: &mut Cx<'_>, ev: &Event<'_>) {
		self.seq += 1;
		let verdict = cx.host.event(ev);
		if verdict != Verdict::Continue {
			self.apply_verdict(verdict);
		}
	}

	/// A host's `Pause` or `Cancel` verdict, as a control request.
	#[cold]
	#[inline(never)]
	fn apply_verdict(&self, verdict: Verdict) {
		match verdict {
			Verdict::Continue => {},
			Verdict::Pause => self.ctl.request(PAUSE, RESUME),
			Verdict::Cancel(sig) => self.ctl.request_cancel(sig),
		}
	}

	/// Emit an event at `node` of the vproc's current frame. A disabled kind
	/// returns before anything else; an enabled one stores the vproc and the
	/// node, which the host resolves only if it reads them
	/// ([`Event::node`], [`Event::span`], [`Event::run`]).
	#[inline]
	pub fn emit_op(&mut self, cx: &mut Cx<'_>, vp: &Vproc, node: u32, data: EventData<'_>) {
		if self.mask.contains(data.kind()) {
			if self
				.mask
				.contains(crate::bash::event::EventKind::UnitCompiled)
				&& matches!(
					&data,
					EventData::Subshell { .. }
						| EventData::Background { .. }
						| EventData::Pipeline { .. }
				)
				&& let Some(origins) = self.trace_unit_origins.get(&vp.vpid).cloned()
			{
				match &data {
					EventData::Subshell { child, .. } | EventData::Background { pid: child, .. } => {
						self.trace_unit_origins.entry(*child).or_insert(origins);
					},
					EventData::Pipeline { stages } => {
						for child in *stages {
							self
								.trace_unit_origins
								.entry(*child)
								.or_insert_with(|| Arc::clone(&origins));
						}
					},
					_ => {},
				}
			}
			let t_ns = cx.host.now_ns();
			self.deliver_op(cx, vp, node, data, t_ns);
		}
	}

	/// [`Self::emit_op`] stamped `t_ns`, a reading the caller took for the
	/// event's own duration or shares ([`Self::stamp`],
	/// [`Self::read_clock`]); take it only when the kind is enabled.
	#[inline]
	pub fn emit_op_at(
		&mut self,
		cx: &mut Cx<'_>,
		vp: &Vproc,
		node: u32,
		data: EventData<'_>,
		t_ns: u64,
	) {
		if self.mask.contains(data.kind()) {
			// Built in place at the (few, hot) callers: no lookup, one call
			// per event.
			let ev = Event::of_op(self.seq, t_ns, vp, node, data);
			self.send(cx, &ev);
		}
	}

	/// The event of [`Self::emit_op`] handed to the host, out of line like
	/// [`Self::deliver_at`].
	#[inline(never)]
	fn deliver_op(
		&mut self,
		cx: &mut Cx<'_>,
		vp: &Vproc,
		node: u32,
		data: EventData<'_>,
		t_ns: u64,
	) {
		let ev = Event::of_op(self.seq, t_ns, vp, node, data);
		self.send(cx, &ev);
	}

	/// Queue a diagnostic on the vproc's stderr and emit a `Diag` event.
	pub fn diag(&mut self, cx: &mut Cx<'_>, vp: &mut Vproc, line: u32, diag: Diag) {
		zle::display::trash_for_message(self, cx, vp);
		let bytes = self.render_diag(cx, vp, line, &diag);
		vp.out.push_back(PendingWrite::new(2, bytes.into()));
	}

	/// The stderr bytes of a diagnostic; emits the `Diag` event. Builtins
	/// queue the bytes with their own output to keep stdout/stderr order.
	pub fn render_diag(&mut self, cx: &mut Cx<'_>, vp: &Vproc, line: u32, diag: &Diag) -> Vec<u8> {
		let bytes = self.render_quiet(cx, vp, line, diag);
		self.diag_event(cx, vp, diag, b"");
		bytes
	}

	/// The stderr bytes of a diagnostic, without its event: also what a
	/// spawned process prints for a redirection it applies itself
	/// ([`crate::bash::ChildRedir`]).
	pub fn render_quiet(&mut self, cx: &mut Cx<'_>, vp: &Vproc, line: u32, diag: &Diag) -> Vec<u8> {
		if vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
			let (mut prefix, mut zline) = self.zsh_site(cx, vp, line);
			if let Some(caller) = widget_caller_line(vp) {
				zline = caller;
			} else if self.zsh_shinstdin(cx, vp) {
				prefix.clear();
				zline = 0;
			}
			let utf8 = zsh::params::mb_in(self, cx.store, vp).unwrap_or(false);
			return crate::bash::diag::render_zsh(diag, crate::bash::diag::ZshSite {
				prefix: &prefix,
				line: zline,
				utf8,
			});
		}
		static COMMAND: Origin = Origin::Command;
		let origin = vp
			.runs
			.front()
			.and_then(|r| r.chain.links.first())
			.map_or(&COMMAND, |l| &l.origin);
		let utf8 = locale::is_utf8(self, cx.store, vp);
		// An in-engine nested shell names itself (its `$0`).
		let shell_name = match vp
			.image
			.as_ref()
			.and_then(|image| image.get(Key::Misc(MiscKey::Argv0)))
		{
			Some(Record::Misc(name)) => name.as_slice(),
			_ => self.argv0.as_slice(),
		};
		render(diag, DiagSite { shell_name, origin, line, utf8 })
	}

	/// The `Diag` event of a diagnostic `vp` prints, `tail` after its text
	/// (bytes, which a diagnostic's text is not: the command of bash's
	/// killed-command notice).
	fn diag_event(&mut self, cx: &mut Cx<'_>, vp: &Vproc, diag: &Diag, tail: &[u8]) {
		if self.mask.contains(crate::bash::event::EventKind::Diag) {
			let mut message = BString::from(diag.to_string());
			message.extend_from_slice(tail);
			self.emit(cx, (vp.vpid, vp.mode), vp.runs.front(), EventData::Diag {
				code:    diag.code(),
				message: BStr::new(&message),
			});
		}
	}

	/// zsh's `scriptname` and `lineno` for a diagnostic of `vp` at script
	/// line `line` (zsh `zwarning`): the innermost function's name with the
	/// line counted from its definition, `(eval)` with the line in the
	/// eval'd text, a sourced file's name, the script's path, or `zsh` for a
	/// `-c` string or standard input.
	fn zsh_site(&self, cx: &mut Cx<'_>, vp: &Vproc, line: u32) -> (BString, u32) {
		let (name, base) = self.zsh_site_base(cx.store, vp);
		(name, line.saturating_sub(base))
	}

	/// zsh `zwarning`'s `isset(SHINSTDIN) && !locallevel`: commands read
	/// from standard input, outside functions (`locallevel`) and sourced
	/// files (`source` turns `shinstdin` off), report without a script name
	/// or line ([`crate::bash::diag::ZshSite`] with an empty prefix). A
	/// widget runs in a parameter scope of its own (`execzlefunc` and
	/// `callcompfunc` call `startparamscope`, which raises `locallevel`). A
	/// subshell decides by the site it inherited.
	fn zsh_shinstdin(&mut self, cx: &mut Cx<'_>, vp: &Vproc) -> bool {
		if zle::editor(vp).is_some_and(|ed| ed.in_widget > 0) {
			return false;
		}
		let mut top = false;
		for f in &vp.frames {
			match f.kind {
				FrameKind::Function { .. } | FrameKind::Script { what: ScriptKind::Source, .. } => {
					return false;
				},
				FrameKind::Script { what: ScriptKind::Run, .. } => top = true,
				_ => {},
			}
		}
		let inherited = vp.zsh.as_ref().and_then(|z| z.site.as_ref());
		if !top && inherited.is_none_or(|(name, _)| name.as_slice() != b"zsh") {
			return false;
		}
		let opt = crate::bash::zshopt::ZshOpt::Shinstdin;
		state::zsh_option(&mut self.root, cx.store, vp, opt).unwrap_or(false)
	}

	/// [`Self::zsh_site`] of `vp` as the script name and the script line
	/// its lines count from (`u32::MAX`: a function without a definition
	/// line, which prints no line); a subshell without a site of its own
	/// takes the one its parent had when it started ([`proc::VprocZsh::site`]).
	pub(super) fn zsh_site_base(&self, store: &mut dyn StateStore, vp: &Vproc) -> (BString, u32) {
		// Code a builtin runs (`ScriptKind::Code`) keeps the line numbers
		// it was parsed with: its caller's name, no function offset.
		let mut code = false;
		// A function whose body is a lone command without braces names the
		// site; its lines are the caller's, counted from the caller's base.
		let mut named: Option<BString> = None;
		let site = |named: Option<BString>, name: BString, base: u32| (named.unwrap_or(name), base);
		for (i, f) in vp.frames.iter().enumerate().rev() {
			match &f.kind {
				FrameKind::Script { what: ScriptKind::Code(_), .. } => code = true,
				FrameKind::Function { name, .. } if i > 0 && !code && exec::keeps_caller_line(f) => {
					named.get_or_insert_with(|| name.clone());
				},
				// zsh numbers a function's lines from its definition's (0,
				// which prints no line).
				FrameKind::Function { name, .. } => {
					let start = if code {
						0
					} else {
						f.unit
							.as_ref()
							.map_or(u32::MAX, |u| callstack::definition_line(u))
					};
					return site(named, name.clone(), start);
				},
				// The text of a command substitution run in a child vproc:
				// zsh reports it under its parent's name.
				FrameKind::Script { what: ScriptKind::Eval, .. } if i == 0 && vp.parent.is_some() => {},
				FrameKind::Script { what: ScriptKind::Eval, .. } => {
					return site(named, BString::from("(eval)"), 0);
				},
				FrameKind::Script { what: ScriptKind::Source, .. } => {
					let file = vp.calls.iter().rev().find_map(|c| match &c.kind {
						callstack::CallKind::Source { file, .. } => Some(file.clone()),
						_ => None,
					});
					return site(named, file.unwrap_or_else(|| BString::from("zsh")), 0);
				},
				FrameKind::Script { what: ScriptKind::Run, .. } => {
					let link = vp.runs.front().and_then(|r| r.chain.links.first());
					let name = if let Some(l) = link {
						if let Origin::File(path) = &l.origin {
							path.clone()
						} else {
							BString::from("zsh")
						}
					} else {
						let argv0 =
							state::dollar0(store, vp, &self.argv0).unwrap_or_else(|_| self.argv0.clone());
						let base = argv0.rsplit(|&c| c == b'/').next().unwrap_or_default();
						BString::from(base)
					};
					return site(named, name, 0);
				},
				_ => {},
			}
		}
		match vp.zsh.as_ref().and_then(|z| z.site.as_ref()) {
			Some((name, base)) => site(named, name.clone(), *base),
			None => site(named, BString::from("zsh"), 0),
		}
	}

	/// Record a store failure; the next scheduler turn abandons every script.
	pub fn fail(&mut self, err: StoreError) {
		self.root.fail(err);
	}
}

/// zsh's `lineno` for a diagnostic of the code the line editor runs for a
/// widget ([`ScriptKind::Hook`] frames on top of the stack, inside a
/// widget): zsh calls the widget's function directly, so before the
/// function runs (its autoload stub failing, zsh `loadautofn`) the line is
/// that of the code the editor runs for: the line being read at the
/// prompt (the reader's next line), or the line of the command that
/// started the editor (`vared`). `None` outside that case.
fn widget_caller_line(vp: &Vproc) -> Option<u32> {
	let hook = |f: &Frame| matches!(f.kind, FrameKind::Script { what: ScriptKind::Hook, .. });
	if zle::editor(vp).is_none_or(|ed| ed.in_widget == 0) || !vp.frames.last().is_some_and(hook) {
		return None;
	}
	let fi = vp.frames.iter().rposition(|f| !hook(f))?;
	let caller = &vp.frames[fi];
	match (&caller.unit, &caller.kind) {
		(Some(u), _) => u
			.ops
			.get(caller.pc as usize)
			.map(|op| exec::line_in(vp, fi, op.node)),
		(None, FrameKind::Script { pos, .. }) => Some(pos.1),
		(None, _) => None,
	}
}

/// The level an imported `SHLVL` gives (before the shell adds one): bash
/// takes a whole number or 0, zsh (`zstrtol`, never evaluated) the leading
/// number. Called at shell startup and for nested shells.
fn imported_shlvl(value: &[u8], zsh: bool) -> i32 {
	if !zsh {
		return std::str::from_utf8(value)
			.ok()
			.and_then(|v| v.parse().ok())
			.unwrap_or(0);
	}
	let v = value.trim_ascii_start();
	let (neg, digits) = match v.split_first() {
		Some((b'-', rest)) => (true, rest),
		Some((b'+', rest)) => (false, rest),
		_ => (false, v),
	};
	let n = digits
		.iter()
		.take_while(|c| c.is_ascii_digit())
		.fold(0i32, |n, &c| n.wrapping_mul(10).wrapping_add(i32::from(c - b'0')));
	if neg { n.wrapping_neg() } else { n }
}

/// Whether `name` is a shell identifier.
pub fn is_ident(name: &[u8]) -> bool {
	name
		.first()
		.is_some_and(|&c| c == b'_' || c.is_ascii_alphabetic())
		&& name.iter().all(|&c| c == b'_' || c.is_ascii_alphanumeric())
}

/// The shell's own stdio as an fd table.
fn host_stdio(host: &mut dyn Host, cache: &mut [Option<FdRef>; 3]) -> FdTable {
	let mut fds = FdTable::default();
	for s in [StdFd::Stdin, StdFd::Stdout, StdFd::Stderr] {
		let i = s.fd() as usize;
		let r = cache[i].get_or_insert_with(|| match host.stdio(s) {
			Some(f) => FdRef::open(f, FdOrigin::Std(s)),
			None => FdRef::closed(),
		});
		fds.set(s.fd(), Some(r.clone()));
	}
	fds
}

/// Shell variables bash sets at startup (not exported unless imported).
fn startup_vars(k: &mut Kernel, cx: &mut Cx<'_>, init: &ShellInit) -> Result<(), StoreError> {
	let ppid = cx.host.ppid();
	let need_shell = state::global(cx.store, b"SHELL")?.is_none();
	let deferred_shell = need_shell
		&& init.mode.dialect() != crate::bash::ids::Dialect::Zsh
		&& match cx.host.login_shell_initializer() {
			Some(initializer) => cx.store.defer_scalar(b"SHELL", Attrs::NONE, initializer)?,
			None => false,
		};
	let values = if init.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		zsh_startup_values(cx, k.engine.config().platform)
	} else {
		startup_values(cx, &init.argv0, ppid, k.engine.config().platform, StartupVars {
			lookup_shell: need_shell && !deferred_shell,
			interactive:  init.interactive,
			login_home:   init.login_home,
		})
	};
	// zsh started as sh or ksh has no `MANPATH` and no prompt aliases
	// (`special_params_sh`).
	let started_sh =
		matches!(init.mode, crate::bash::ids::ModeId::ZshSh | crate::bash::ids::ModeId::Ksh);
	if started_sh {
		k.root.set_misc(cx.store, MiscKey::ZshStartedSh, "1");
	}
	for (name, var, forced) in values {
		if started_sh && name == b"MANPATH" {
			continue;
		}
		if forced || state::global(cx.store, name)?.is_none() {
			k.root.set_var(cx.store, name, Some(var));
		}
	}
	// zsh's other prompt names share the variable of `PS1`, … (`RPS1`
	// and `RPS2` start unset, and so do their other names).
	if init.mode.dialect() == crate::bash::ids::Dialect::Zsh && !started_sh {
		for group in crate::bash::vm::zsh::specials::PROMPT_GROUPS {
			let value = match state::global(cx.store, group[0])? {
				Some(Var { value: VarValue::Str(s), .. }) => s.clone(),
				Some(_) => BString::default(),
				None => continue,
			};
			for &name in &group[1..] {
				if state::global(cx.store, name)?.is_none() {
					k.root
						.set_var(cx.store, name, Some(Var::scalar(value.clone(), Attrs::NONE)));
				}
			}
		}
	}
	if init.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& let Some(dirs) = &init.zsh_fpath
		&& !init.env.iter().any(|(n, _)| n == "FPATH")
	{
		let sep = crate::bash::vm::probe::path_separator(k.engine.config().platform);
		let joined = bstr::join([sep], dirs);
		k.root
			.set_var(cx.store, b"FPATH", Some(Var::scalar(BString::from(joined), Attrs::NONE)));
	}
	for (name, value) in &init.zsh_params {
		k.root
			.set_var(cx.store, name, Some(Var::scalar(value.clone(), Attrs::NONE)));
	}
	Ok(())
}

/// The plain variables zsh 5.9 sets at startup (`init.c` `setupvals`,
/// `params.c` defaults), as `(name, value, forced)` like
/// [`startup_values`]; zsh's special parameters (`PPID`, `USERNAME`,
/// `ZSH_VERSION`, …) are computed by the zsh dialect, not stored.
pub fn zsh_startup_values(
	cx: &mut Cx<'_>,
	platform: crate::bash::ids::Platform,
) -> Vec<(&'static [u8], Var, bool)> {
	let user = cx.host.user();
	let defaults: [(&'static [u8], &[u8]); 20] = [
		(b"IFS", b" \t\n\0"),
		(b"PS1", b"%m%# "),
		(b"PS2", b"%_> "),
		(b"PS3", b"?# "),
		(b"PS4", b"+%N:%i> "),
		(b"SPROMPT", b"zsh: correct '%R' to '%r' [nyae]? "),
		(b"WORDCHARS", b"*?_-.[]~=/&;!#$%^(){}<>"),
		(b"TMPPREFIX", b"/tmp/zsh"),
		(b"TIMEFMT", b"%J  %U user %S system %P cpu %*E total"),
		(b"OPTIND", b"1"),
		(b"PATH", b"/bin:/usr/bin:/usr/ucb:/usr/local/bin"),
		(b"NULLCMD", b"cat"),
		(b"READNULLCMD", b"more"),
		// The scalar sides of the special ties start set (empty): `$+cdpath`
		// is 1 until `unset CDPATH` (`params.c` `IPDEF8`). `fpath` and
		// `module_path` start with the system zsh's compiled-in directories
		// (`init.c` `setupvals`: `FPATH_DIR`, `MODULE_DIR`).
		(b"FPATH", b"/usr/local/share/zsh/site-functions:/usr/share/zsh/site-functions:/usr/share/zsh/5.9/functions"),
		(b"CDPATH", b""),
		(b"MANPATH", b""),
		(b"MODULE_PATH", b"/usr/lib/zsh/5.9"),
		(b"MAILPATH", b""),
		(b"PSVAR", b""),
		(b"FIGNORE", b""),
	];
	// `MODULE_PATH` is never imported (`PM_DONTIMPORT`). The directory
	// lists take the platform's separator, as their ties split them.
	let sep = crate::bash::vm::probe::path_separator(platform);
	let mut out: Vec<(&'static [u8], Var, bool)> = defaults
		.into_iter()
		.map(|(name, value)| {
			let value: BString = if matches!(name, b"PATH" | b"FPATH") {
				value
					.iter()
					.map(|&c| if c == b':' { sep } else { c })
					.collect::<Vec<u8>>()
					.into()
			} else {
				value.into()
			};
			(name, Var::scalar(value, Attrs::NONE), name == b"MODULE_PATH")
		})
		.collect();
	// `setiparam`: integers.
	let integers: [(&'static [u8], &[u8]); 3] =
		[(b"MAILCHECK", b"60"), (b"KEYTIMEOUT", b"40"), (b"LISTMAX", b"100")];
	for (name, value) in integers {
		out.push((name, Var::scalar(value, Attrs::INTEGER), false));
	}
	// zsh exports `HOME` and `LOGNAME` (`addenv` when not imported); `HOME`
	// is `/` for a user without a password database entry (`setupvals`), and
	// `LOGNAME` the session's login name when it has one (`params.c`, which
	// tries `getlogin` first), else the password database's name.
	let home = if user.home.is_empty() {
		BString::from("/")
	} else if platform == crate::bash::ids::Platform::Windows {
		builtins::zsh_dir::windows_spelling(&user.home, &user.home)
	} else {
		user.home.clone()
	};
	out.push((&b"HOME"[..], Var::scalar(home, Attrs::EXPORT), false));
	let logname = cx
		.host
		.login_name()
		.filter(|name| !name.is_empty())
		.unwrap_or(user.name);
	out.push((&b"LOGNAME"[..], Var::scalar(logname, Attrs::EXPORT), false));
	let (_, release, machine) = cx.host.uname().unwrap_or_default();
	let macos = cfg!(target_os = "macos");
	// The configure-time `MACHTYPE`, `VENDOR` and `OSTYPE` of the system's
	// zsh (Apple's build reports `x86_64` on every Mac).
	let machtype = if macos {
		BString::from("x86_64")
	} else {
		BString::from(std::env::consts::ARCH)
	};
	let vendor = if macos {
		"apple"
	} else if std::env::consts::ARCH == "x86_64" {
		"pc"
	} else {
		"unknown"
	};
	let ostype = if platform == crate::bash::ids::Platform::Windows {
		// MSYS2's zsh, the zsh Windows users and plugins know.
		BString::from("msys")
	} else if macos {
		let mut o = BString::from("darwin");
		if let Some(major) = release
			.split(|&c| c == b'.')
			.next()
			.filter(|m| !m.is_empty())
		{
			o.extend_from_slice(major);
			o.extend_from_slice(b".0");
		}
		o
	} else {
		BString::from("linux-gnu")
	};
	let tty = cx
		.host
		.terminal()
		.and_then(|t| t.open_controlling().ok().flatten())
		.map_or_default(|s| s.name);
	// `HOST` is set before the environment is imported, the others after.
	let cputype = if !machine.is_empty() {
		machine
	} else if macos && std::env::consts::ARCH == "aarch64" {
		BString::from("arm64")
	} else {
		BString::from(std::env::consts::ARCH)
	};
	let fixed: [(&'static [u8], BString, bool); 6] = [
		(b"HOST", cx.host.hostname(), false),
		(b"CPUTYPE", cputype, true),
		(b"MACHTYPE", machtype, true),
		(b"OSTYPE", ostype, true),
		(b"TTY", tty, true),
		(b"VENDOR", BString::from(vendor), true),
	];
	for (name, value, forced) in fixed {
		out.push((name, Var::scalar(value, Attrs::NONE), forced));
	}
	// `signals`: `EXIT`, zsh's signal names by number, `ZERR`, `DEBUG`.
	let mut signals = vec![BString::from("EXIT")];
	for n in 1..=31u8 {
		match crate::bash::signal::Signal::from_number(n, platform) {
			Some(s) => signals.push(BString::from(s.zsh_name(platform))),
			None => signals.push(BString::from(format!("SIG{n}"))),
		}
	}
	signals.push(BString::from("ZERR"));
	signals.push(BString::from("DEBUG"));
	out.push((
		&b"signals"[..],
		Var {
			attrs: Attrs::NONE,
			value: VarValue::Indexed(
				signals
					.into_iter()
					.enumerate()
					.map(|(i, s)| (i64::try_from(i).unwrap_or(0), s))
					.collect(),
			),
		},
		true,
	));
	out
}

/// Startup-only defaults shared by root and nested bash/sh shells.
pub struct StartupVars {
	lookup_shell: bool,
	interactive:  bool,
	/// bash sets `HOME` when the environment has none
	/// ([`crate::bash::invocation::ShellArgs::login_home`]).
	login_home:   bool,
}

/// bash's startup variables of a new shell named `argv0` whose `$PPID` is
/// `ppid`, as `(name, value, forced)`: a variable already set (imported)
/// keeps its value unless `forced`. Shared by [`Shell::create`] and the
/// in-engine nested shell (`nested`). The login shell is looked up only
/// when needed; the primary prompt is initialized only for interactive shells.
pub fn startup_values(
	cx: &Cx<'_>,
	argv0: &[u8],
	ppid: u32,
	platform: crate::bash::ids::Platform,
	options: StartupVars,
) -> Vec<(&'static [u8], Var, bool)> {
	let user = cx.host.user();
	let shell = if options.lookup_shell {
		cx.host.login_shell().unwrap_or_default()
	} else {
		BString::default()
	};
	let home = if options.login_home {
		// bash `sh_get_home_dir`: the entry's home, `/` without one.
		Some(if user.home.is_empty() {
			BString::from("/")
		} else {
			user.home.clone()
		})
	} else {
		None
	};
	let defaults: [(&'static [u8], BString); 16] = [
		(b"IFS", BString::from(" \t\n")),
		(b"PS2", BString::from("> ")),
		(b"PS4", BString::from("+ ")),
		(b"OPTIND", BString::from("1")),
		(b"OPTERR", BString::from("1")),
		(b"BASH_VERSION", BString::from(BASH_VERSION)),
		(b"BASH", BString::from(argv0)),
		(b"HOSTNAME", cx.host.hostname()),
		(b"PPID", BString::from(ppid.to_string())),
		(b"UID", BString::from(user.uid.to_string())),
		(b"EUID", BString::from(user.euid.to_string())),
		(b"HOSTTYPE", BString::from(std::env::consts::ARCH)),
		(b"OSTYPE", BString::from(std::env::consts::OS)),
		(b"SHELL", shell),
		(b"TERM", BString::from("dumb")),
		// bash's `DEFAULT_PATH_VALUE` when the environment has no PATH.
		(b"PATH", BString::from(crate::bash::invocation::default_path(platform))),
	];
	let mut out = Vec::with_capacity(defaults.len() + 2 + usize::from(options.interactive));
	if options.interactive {
		out.push((&b"PS1"[..], Var::scalar(BString::from(r"\s-\v\$ "), Attrs::NONE), false));
	}
	if let Some(home) = home {
		out.push((&b"HOME"[..], Var::scalar(home, Attrs::NONE), false));
	}
	for (name, value) in defaults {
		// bash sets `SHELL` from the password database entry
		// (`set_shell_var`: the entry's shell, `/bin/sh` without one); `HOME`
		// only for a login shell, above: else `~` reads the entry.
		if name == b"SHELL" && value.is_empty() {
			continue;
		}
		// `PPID` and `EUID` (and `UID` when not imported) are readonly
		// integers; `PPID` is always the parent's.
		let attrs = if matches!(name, b"PPID" | b"UID" | b"EUID") {
			Attrs::READONLY.with(Attrs::INTEGER)
		} else {
			Attrs::NONE
		};
		out.push((name, Var::scalar(value, attrs), name == b"PPID"));
	}
	let versinfo = ["5", "3", "0", "1", "release", std::env::consts::ARCH];
	out.push((
		&b"BASH_VERSINFO"[..],
		Var {
			attrs: Attrs::READONLY,
			value: VarValue::Indexed(
				versinfo
					.iter()
					.enumerate()
					.map(|(i, v)| (i as i64, BString::from(*v)))
					.collect(),
			),
		},
		true,
	));
	// bash's `get_group_list`: the real gid first, then the supplementary
	// groups other than it. Assignments to `GROUPS` are ignored (`set_value`).
	let groups = std::iter::once(user.gid).chain(user.groups.into_iter().filter(|&g| g != user.gid));
	out.push((
		&b"GROUPS"[..],
		Var {
			attrs: Attrs::NONE,
			value: VarValue::Indexed(
				groups
					.enumerate()
					.map(|(i, g)| (i as i64, BString::from(g.to_string())))
					.collect(),
			),
		},
		true,
	));
	out
}

impl Shell {
	/// New shell: writes the initial root state (environment, `$0`,
	/// positional parameters, options, cwd, `$$`, bash's startup variables,
	/// imported functions) into `cx.store`.
	///
	/// # Errors
	///
	/// [`ShellError::UnknownOption`] for an option name bash does not know;
	/// [`ShellError::VpidBase`] for a vpid base an OS pid can take;
	/// [`ShellError::VpidBaseAtCeiling`] for one that leaves no vpid for a
	/// child;
	/// [`ShellError::Store`] when the store fails.
	pub fn create(
		engine: &Arc<Engine>,
		cx: &mut Cx<'_>,
		init: ShellInit,
	) -> Result<Self, ShellError> {
		let base = engine.config().vpid_base;
		if let Some(limit) = crate::bash::os_pid_limit()
			&& base < limit
		{
			return Err(ShellError::VpidBase { base, limit });
		}
		// The shell takes the base; a child needs a vpid above it.
		if base >= Vpid::CEILING {
			return Err(ShellError::VpidBaseAtCeiling { base });
		}
		let shell_pid = if init.shell_pid == 0 {
			cx.host.shell_pid()
		} else {
			init.shell_pid
		};
		let root = Root::load(cx.store).map_err(ShellError::Store)?;
		let mut k = Kernel::new(engine, root, init.argv0.clone(), shell_pid);
		k.rand = state::Random::new((cx.host.random() & 0xffff_ffff) as u32);
		k.write_random(cx.store);
		k.start_ns = cx.host.now_ns();
		k.root
			.set_misc(cx.store, MiscKey::StartNs, k.start_ns.to_string());
		k.startup.clone_from(&init.startup);
		let mut foreign: Vec<BString> = Vec::new();
		// zsh on Windows keeps directories spelled with `/` (`cd` does), so
		// `$PWD`, `$HOME` and `~` agree from the start.
		let zsh_on_windows = init.mode.dialect() == crate::bash::ids::Dialect::Zsh
			&& engine.config().platform == crate::bash::ids::Platform::Windows;
		let cwd = if zsh_on_windows {
			builtins::zsh_dir::windows_spelling(&init.cwd, &init.cwd)
		} else {
			init.cwd.clone()
		};
		for (name, value) in &init.env {
			if let Some(func) = exported_function_name(name) {
				if !shadowed_legacy_export(&init.env, name, func) {
					import_function(&mut k, cx.store, func, value);
				}
			} else if is_ident(name) {
				let value = if zsh_on_windows && name == "HOME" {
					builtins::zsh_dir::windows_spelling(value, value)
				} else {
					value.clone()
				};
				k.root
					.set_var(cx.store, name, Some(Var::scalar(value, Attrs::EXPORT)));
			} else {
				let mut entry = name.clone();
				entry.push(b'=');
				entry.extend_from_slice(value);
				foreign.push(entry);
			}
		}
		if !foreign.is_empty() {
			k.root.set_record(
				cx.store,
				KeyBuf::Misc(MiscKey::ForeignEnv),
				Some(Record::Words(foreign)),
			);
		}
		k.root
			.set_var(cx.store, b"PWD", Some(Var::scalar(cwd.clone(), Attrs::EXPORT)));
		let zsh = init.mode.dialect() == crate::bash::ids::Dialect::Zsh;
		let shlvl = state::global(cx.store, b"SHLVL")?
			.and_then(|v| v.as_scalar())
			.map_or(0, |v| imported_shlvl(v, zsh));
		k.root
			.set_var(cx.store, b"SHLVL", Some(Var::scalar((shlvl + 1).to_string(), Attrs::EXPORT)));
		// bash's `init_seconds_var`: `SECONDS` from the environment, a
		// decimal number, is the count's starting value (else 0).
		if !zsh
			&& let Some(secs) = state::global(cx.store, b"SECONDS")?
				.and_then(|v| v.as_scalar())
				.and_then(builtins::valid_number)
		{
			k.seconds = secs;
			k.write_start(cx.store);
		}
		startup_vars(&mut k, cx, &init)?;
		// bash's `sv_strict_posix` at import: `POSIXLY_CORRECT` (or
		// `POSIX_PEDANTIC`) in the environment turns POSIX mode on; explicit
		// options below still win.
		let mut posix = init
			.env
			.iter()
			.any(|(n, _)| matches!(n.as_slice(), b"POSIXLY_CORRECT" | b"POSIX_PEDANTIC"));
		// A zsh-dialect shell's options are zsh's, applied once its root vproc
		// exists (below).
		let mut zsh_options = Vec::new();
		for (name, on) in &init.options {
			if zsh {
				let (opt, inverted) = crate::bash::zshopt::ZshOpt::lookup(name)
					.ok_or_else(|| ShellError::UnknownOption { name: name.clone() })?;
				zsh_options.push((opt, *on != inverted));
				continue;
			}
			let opt = OptId::from_name(name)
				.ok_or_else(|| ShellError::UnknownOption { name: name.clone() })?;
			k.root.set_option(cx.store, opt, *on);
			if opt == OptId::Posix {
				posix = *on;
			}
		}
		// Posix mode turns `expand_aliases` on (`bash --posix`, `-o posix`).
		if posix {
			k.root.set_option(cx.store, OptId::Posix, true);
			k.root.set_option(cx.store, OptId::ExpandAliases, true);
		}
		// bash `-i`: job control is on (`set -m`), also after a command-line
		// `+m`, which only declines to force it on (bash
		// `initialize_job_control (jobs_m_flag)`: an interactive shell takes
		// the terminal whatever the flag says); [`jobctl::init_io`] turns it
		// off again when there is no terminal to take over.
		if !zsh && init.interactive {
			k.root.set_option(cx.store, OptId::Monitor, true);
		}
		state::init_option_vars(&mut k.root, cx.store)?;
		k.root
			.set_misc(cx.store, MiscKey::Argv0, init.argv0.clone());
		k.root
			.set_misc(cx.store, MiscKey::ShellPid, shell_pid.to_string());
		k.root.set_misc(cx.store, MiscKey::Cwd, cwd.clone());
		k.root.set_misc(cx.store, MiscKey::Status, "0");
		k.root
			.set_misc(cx.store, MiscKey::Mode, <&'static str>::from(init.mode));
		k.root
			.set_misc(cx.store, MiscKey::Interactive, if init.interactive { "1" } else { "0" });
		if init.profile == Profile::Tool {
			k.root.set_misc(cx.store, MiscKey::Profile, "tool");
		}
		k.root
			.set_misc(cx.store, MiscKey::Umask, format!("{:04o}", cx.host.umask() & 0o7777));
		k.root.set_positional(cx.store, init.args);
		let vpid = k.vpid(cx.store);
		if let Some(err) = k.root.take_fault() {
			return Err(ShellError::Store(err));
		}
		let mut fds = host_stdio(cx.host, &mut [None, None, None]);
		for (fd, file) in cx.host.inherited_fds() {
			if fd > 2 {
				fds.set(fd, Some(FdRef::open(file, FdOrigin::Host)));
			}
		}
		let mut root = Vproc::new(vpid, None, fds, cwd, None, false);
		root.mode = init.mode;
		untrapped::init(&mut k, cx, &root, init.mode).map_err(ShellError::Store)?;
		if let Some(err) = k.root.take_fault() {
			return Err(ShellError::Store(err));
		}
		if zsh {
			let start = mode::ZshStart {
				mode:        init.mode,
				options:     &zsh_options,
				interactive: init.interactive,
				login:       init.argv0.first() == Some(&b'-'),
				stdin:       false,
			};
			mode::init_zsh_options(&mut k.root, cx.store, &mut root, &start)
				.map_err(ShellError::Store)?;
			// zsh `createaliastable`: every zsh starts with these two
			// aliases, `-f` and any emulation included.
			for (name, text) in [("run-help", "man"), ("which-command", "whence")] {
				k.root.set_record(
					cx.store,
					KeyBuf::Alias(name.into()),
					Some(Record::Alias(text.into())),
				);
			}
			if let Some(err) = k.root.take_fault() {
				return Err(ShellError::Store(err));
			}
		}
		if init.interactive {
			jobctl::init_io(&mut k, cx, &mut root);
			if let Some(err) = k.root.take_fault() {
				return Err(ShellError::Store(err));
			}
			// zsh `init_io`: an interactive shell with its terminal uses
			// the line editor, unless the command line turned it off.
			let zle = crate::bash::zshopt::ZshOpt::Zle;
			let off = zsh_options.iter().any(|&(o, on)| o == zle && !on);
			if zsh && !off && jobctl::shtty_file(&k).is_some() {
				state::set_zsh_option(&mut k.root, cx.store, &mut root, zle, true)
					.map_err(ShellError::Store)?;
			}
		}
		Ok(Self {
			k,
			procs: vec![Box::new(root)],
			rr: 0,
			slice: None,
			flushing: None,
			gone: Vec::new(),
			orphans: Vec::new(),
			taking_in: Vec::new(),
			fresh: Vec::new(),
			ops: 0,
			chld_in: Vec::new(),
		})
	}

	/// Rebind the root's standard streams to the host's current streams,
	/// including any higher-numbered duplicates of those streams.
	pub(crate) fn reset_root_stdio(&mut self, host: &mut dyn Host) {
		let fresh = host_stdio(host, &mut [None, None, None]);
		let fds = &mut self.procs[0].fds;
		for fd in 3..fds.slots().len() {
			if let Some(FdOrigin::Std(stream)) = fds.get(fd as i32).map(FdRef::origin) {
				fds.set(fd as i32, fresh.get(stream.fd()).cloned());
			}
		}
		for fd in 0..3 {
			fds.set(fd, fresh.get(fd).cloned());
		}
	}

	/// The root's own jobs that have not ended.
	pub(crate) fn live_jobs(&mut self) -> impl Iterator<Item = LiveJob> {
		let ends = &mut self.k.job_ends;
		self.procs[0]
			.jobs
			.iter()
			.filter(|j| j.own() && !j.foreground && !matches!(j.state, proc::JobState::Done(_)))
			.map(|j| LiveJob { vpid: j.vpid, end: ends.entry(j.vpid).or_default().0.clone() })
	}

	/// The job `vpid` ended with `status`, `died_of` that signal, in the
	/// sibling shell that ran it: here it is now a finished job to report and
	/// collect.
	pub(crate) fn source_job_ended(
		&mut self,
		store: &mut dyn StateStore,
		vpid: Vpid,
		status: i32,
		died_of: Option<Signal>,
	) {
		let root = &mut self.procs[0];
		if let Some(job) = root.jobs.by_vpid_mut(vpid)
			&& job.in_sibling()
		{
			job.ended(status, died_of);
			self.k.proc_exited(store, vpid, Some(root.vpid), status);
		}
	}

	/// Whether root option `opt` is on between runs. A store failure reads as
	/// off and abandons every script at the next scheduler turn.
	pub(crate) fn root_option(&mut self, store: &mut dyn StateStore, opt: OptId) -> bool {
		match state::option(&mut self.k.root, store, &self.procs[0], opt) {
			Ok(on) => on,
			Err(err) => {
				self.k.fail(err);
				false
			},
		}
	}

	/// Turn root option `opt` on or off between runs, as `set -o` / `set +o`
	/// would; `SHELLOPTS` follows in the bash dialect. Background jobs keep
	/// the options they forked with. A store failure abandons every script at
	/// the next scheduler turn.
	pub(crate) fn set_root_option(&mut self, store: &mut dyn StateStore, opt: OptId, on: bool) {
		let (root, vp) = (&mut self.k.root, &mut *self.procs[0]);
		match state::option(root, store, vp, opt) {
			Ok(current) if current == on => {},
			Ok(_) => {
				state::store_record(root, store, vp, KeyBuf::Opt(opt), Some(Record::Opt(on)));
				if vp.mode.dialect() == Dialect::Bash
					&& let Err(err) = state::sync_option_vars(root, store, vp)
				{
					self.k.fail(err);
				}
			},
			Err(err) => self.k.fail(err),
		}
	}

	/// Queue a script; see [`VprocSel`] for where it runs. A new subshell
	/// starts from the shell's global state: it does not see the locals of
	/// a function the shell is in the middle of (a host submits between
	/// steps, at no particular point of the root's execution).
	pub fn submit(&mut self, script: Script) -> RunId {
		self.submit_from(0, script, None, None)
	}

	/// [`Self::submit`] for the vproc at `parent` (`ShellApi::run_subshell`
	/// passes its store: the new subshell sees the caller's function
	/// scopes). A new subshell vproc gets `lineage`, or else the parent's.
	/// The new vproc is adopted, and its `Record::Proc` written, at the next
	/// scheduler turn.
	fn submit_from(
		&mut self,
		parent: usize,
		script: Script,
		store: Option<&mut dyn StateStore>,
		lineage: Option<crate::bash::host::Lineage>,
	) -> RunId {
		let id = RunId(self.k.next_run);
		self.k.next_run += 1;
		self.k.hold_run(id);
		let mode = script.mode.unwrap_or(self.procs[parent].mode);
		let mut run = Run {
			id,
			tag: script.tag,
			src: script.source,
			chain: OriginChain { links: vec![OriginLink { origin: script.origin, at: None }] },
			mode,
			restore_mode: None,
			explicit_mode: script.mode.is_some(),
			lossy: 0,
			args: None,
			cwd: None,
			env: Vec::new(),
			started: false,
			exit_trap_started: false,
			callout: false,
			too_long_to_host: script.too_long_to_host,
			refusals_to_host: script.refusals_to_host,
		};
		let stdio = match script.vproc {
			VprocSel::Root => {
				run.args = script.args;
				run.cwd = script.cwd;
				run.env = script.env;
				self.procs[0].runs.push_back(run);
				return id;
			},
			VprocSel::NewSubshell => None,
			VprocSel::NewSubshellWithStdio(stdio) => Some(stdio),
		};
		// No vpid left ([`Vpid::CEILING`]): the run ends at once with bash's
		// fork-failure status, and nothing is built.
		if self.k.vpids_left() == 0 {
			self.k.done.push_back((id, 254));
			return id;
		}
		let edits = ForkEdits {
			env:          script.env,
			foreign_env:  script.foreign_env,
			unexport_env: script.unexport_env,
			args:         script.args,
			as_program:   script.as_program,
		};
		let p = &self.procs[parent];
		let mut fds = p.fds.clone();
		if let Some(stdio) = stdio {
			for (fd, s) in stdio.into_iter().enumerate() {
				match s {
					RunStdio::Inherit => {},
					RunStdio::Closed => fds.set(fd as i32, None),
					RunStdio::File(f) => fds.set(fd as i32, Some(FdRef::open(f, FdOrigin::Host))),
				}
			}
		}
		let cwd = script.cwd.unwrap_or_else(|| p.cwd.clone());
		let status = p.status;
		// A copy of the parent's `$RANDOM` generator and `$SECONDS` origin,
		// as a fork makes (`Vproc::child_running`).
		let clock = self.k.fork_clock(p);
		// The parent's asynchronous ignore ([`Vproc::async_ignored`]) comes
		// with the traps the child's image copies.
		let async_ignored = p.async_ignored;
		// The parent's global state now; a host's submission (no store) to
		// the root takes it when the scheduler adopts the subshell, before
		// the root runs again.
		let base = match store {
			Some(store) => {
				let image = state::fork_image(&self.k.root, store, p);
				let scopes = state::copy_scopes(&self.k.root, store, p);
				match image.and_then(|image| Ok((image, scopes?))) {
					Ok(base) => Some(base),
					Err(err) => {
						self.k.root.fail(err);
						Some(((Image::default(), None), Vec::new()))
					},
				}
			},
			None => p
				.image
				.clone()
				.map(|image| ((image, p.locale_gen), p.scopes.clone())),
		};
		let parent_vpid = p.vpid;
		// Written as `MiscKey::NextVpid` before the next step returns
		// (`Kernel::sync_root`). The caller checked `vpids_left`.
		debug_assert!(
			self.k.next_vpid <= Vpid::CEILING,
			"no vpid left: the caller checks vpids_left"
		);
		let vpid = Vpid(self.k.next_vpid);
		self.k.next_vpid = self.k.next_vpid.saturating_add(1);
		let parent = &self.procs[parent];
		let mut vp = Vproc::new(vpid, Some(parent_vpid), fds, cwd, Some(Image::default()), true);
		vp.lineage.clone_from(&parent.lineage);
		let mut route = lineage.unwrap_or(*parent.lineage);
		route.unit = parent.lineage.unit;
		let root_run = if parent.parent.is_none() {
			parent.runs.front().map_or(id, |r| r.id)
		} else {
			parent.lineage.run()
		};
		vp.lineage.set(route, root_run);
		vp.source_snapshot = script.source_snapshot;
		vp.status = status;
		vp.async_ignored = async_ignored;
		vp.mode = mode;
		vp.clock = Some(clock);
		vp.runs.push_back(run);
		match base {
			Some(((image, locale_gen), scopes)) => {
				vp.image = Some(image);
				vp.locale_gen = locale_gen;
				vp.scopes = scopes;
				edits.apply(&mut vp);
			},
			None => self.k.pending_forks.push((vpid, edits)),
		}
		self.k.spawned.push(Box::new(vp));
		id
	}

	/// Another writer changed the store since the engine last looked:
	/// drop what the engine derived from it and re-read the root vproc's
	/// working directory (a TS tool may have moved the shell). Called at
	/// every engine entry that runs or inspects shell code (`step`, `api`,
	/// `externalize`).
	fn see_epoch(&mut self, cx: &mut Cx<'_>) {
		let epoch = cx.store.epoch();
		if epoch == self.k.root.epoch() {
			return;
		}
		self.k.root.invalidate(cx.store, epoch);
		match state::root_misc(cx.store, MiscKey::Cwd) {
			Ok(Some(cwd)) => {
				let cwd = BString::from(cwd);
				self.procs[0].cwd = cwd;
			},
			Ok(None) => {},
			Err(err) => self.k.fail(err),
		}
		// The root's mode too (a copied or restored store).
		match state::root_misc(cx.store, MiscKey::Mode) {
			Ok(Some(m)) => {
				if let Some(mode) = std::str::from_utf8(m).ok().and_then(|m| m.parse().ok()) {
					self.procs[0].mode = mode;
				}
			},
			Ok(None) => {},
			Err(err) => self.k.fail(err),
		}
	}

	/// Ops run since this shell was made or restored, over every step: a
	/// host that acts at every K ops ([`Budget::max_ops`] is per step) counts
	/// on across the steps that end before their budget, as one ends when
	/// every vproc parks (on a writer thread's settle, a child, input).
	pub const fn ops(&self) -> u64 {
		self.ops
	}

	/// Run up to `budget` of work; see [`Step`]. Before it returns, the
	/// store holds every change the step made (`Kernel::sync_root` writes
	/// the root vproc's in-place fields).
	pub fn step(&mut self, cx: &mut Cx<'_>, budget: Budget) -> Step {
		self.see_epoch(cx);
		// Subshells a host submitted since the last step.
		self.adopt(cx);
		self.settle_callouts();
		let step = self.step_inner(cx, budget);
		self.k.sync_root(cx.store, &mut self.procs[0]);
		step
	}

	fn step_inner(&mut self, cx: &mut Cx<'_>, budget: Budget) -> Step {
		let start = cx.host.now_ns();
		let mut ops = 0u32;
		loop {
			// Terminal notices also drain while the shell waits for a job.
			jobctl::drain_shout(&self.k);
			if let Some(err) = self.k.root.take_fault() {
				self.fail_all(cx, &err);
			}
			// The orphans of subshells a signal ended (`apply_requests`), or
			// that a restore found; before `report`, which tells of the runs
			// ending them ended.
			if !self.k.paused {
				self.end_orphans(cx, None);
			}
			if let Some(step) = self.report() {
				return step;
			}
			// A substitution's output read to its end while its reader held an
			// `INT` ([`HeldInt::Comsub`]).
			if !self.k.int_notes.is_empty() {
				self.comsub_reads_ended();
			}
			if self.k.ctl.word() != 0 {
				if let Some(step) = self.apply_requests(cx) {
					return step;
				}
				continue;
			}
			if self.k.paused {
				self.k.ctl.park(self.k.ctl.wakes());
				return Step::Paused;
			}
			if !self.procs.iter().any(|p| p.has_work()) {
				let Some(at) = self.flushing else {
					return Step::Idle;
				};
				self.k.ctl.park(at);
				return Step::Blocked;
			}
			let wakes = self.k.ctl.wakes();
			let cont = self.slice.and_then(|(vpid, left)| {
				let i = self.procs.iter().position(|p| p.vpid == vpid)?;
				self.runnable(i, wakes).then_some((i, left))
			});
			let Some((i, left)) = cont.or_else(|| self.pick(wakes).map(|i| (i, SLICE))) else {
				self.slice = None;
				self.k.ctl.park(self.flushing.unwrap_or(wakes));
				return Step::Blocked;
			};
			// `Yield` means runnable work is left: checked after `pick`.
			if ops >= budget.max_ops || cx.host.now_ns().saturating_sub(start) >= budget.max_ns {
				return Step::Yield;
			}
			if cont.is_none() {
				self.rr = (i + 1) % self.procs.len();
			}
			#[cfg(any(test, feature = "test-support"))]
			crate::sys::work::turned();
			let slice = left.min(budget.max_ops - ops).max(1);
			let before = ops;
			// The root runs its queued scripts in turn; every other vproc
			// descends from the run its lineage names.
			let p = &self.procs[i];
			cx.host.enter_run(match (p.parent, p.runs.front()) {
				(None, Some(run)) => run.id,
				_ => p.lineage.run(),
			});
			exec::run_slice(&mut self.k, &mut self.procs[i], cx, slice, &mut ops);
			let used = ops - before;
			self.ops += u64::from(used);
			let p = &self.procs[i];
			let ran = p.vpid;
			self.fresh.retain(|&v| v != ran);
			self.slice = (used < left && p.has_work() && p.blocked.is_none() && !p.stopped)
				.then_some((ran, left - used));
			self.adopt(cx);
			self.end_orphans(cx, Some(ran));
			if !self.k.bangs.is_empty() {
				self.decide_waited_bangs(ran, used, cx.host);
			}
			self.job_events(cx);
			if !self.k.exits_asked.is_empty()
				|| !self.taking_in.is_empty()
				|| !self.k.chld_asked.is_empty()
				|| !self.chld_in.is_empty()
			{
				self.take_in_exits(ran);
			}
		}
	}

	/// Move children created during the turn into the scheduler and reap
	/// subshell vprocs that finished.
	fn adopt(&mut self, cx: &mut Cx<'_>) {
		for (vpid, edits) in std::mem::take(&mut self.k.pending_forks) {
			let base = state::fork_image(&self.k.root, cx.store, &self.procs[0]);
			let Some(vp) = self.k.spawned.iter_mut().find(|p| p.vpid == vpid) else {
				continue;
			};
			let (image, locale_gen) = base.unwrap_or_else(|err| {
				self.k.root.fail(err);
				(Image::default(), None)
			});
			vp.image = Some(image);
			vp.locale_gen = locale_gen;
			edits.apply(vp);
		}
		for i in 0..self.k.spawned.len() {
			let p = &self.k.spawned[i];
			let q = p.parent.and_then(|v| {
				self
					.procs
					.iter()
					.chain(self.k.spawned.iter())
					.find(|x| x.vpid == v)
			});
			// One `$!` read in the turn that made it linked already
			// ([`Kernel::job_process`]).
			if self.k.forks.has(p.vpid) {
				continue;
			}
			let link = self.k.forks.link_of(p, q.map(|b| &**b));
			if let Some(link) = link {
				let vpid = self.k.spawned[i].vpid;
				self.k.forks.add(vpid, link);
			}
		}
		for p in &self.k.spawned {
			if p.lineage.detached
				&& let Some(token) = p.lineage.unit
			{
				cx.host.unit_identified(token, None, None, true);
			}
			if p.lineage.run() != RunId(0) {
				*self.k.run_holds.entry(p.lineage.run()).or_insert(0) += 1;
			}
			// A job `disown` dropped before it got here is no child.
			let parent = p.parent.filter(|_| !self.k.disowned.contains(&p.vpid));
			let rec = Record::Proc { parent, status: None };
			self
				.k
				.root
				.write(cx.store, Change::Put(Key::Proc(p.vpid), rec));
		}
		self.fresh.extend(self.k.spawned.iter().map(|p| p.vpid));
		self.procs.append(&mut self.k.spawned);
		self.k.disowned.clear();
		self.apply_settled(cx.host);
		self.flushing = None;
		let wakes = self.k.ctl.wakes();
		let mut i = 0;
		while i < self.procs.len() {
			// A job that has ended (no run and no frame left) still deciding its
			// pid, with signals `kill` held for it, takes them first
			// ([`Kernel::take_held`]): what it queued waits for them, whatever
			// it still has to write.
			let ended = self.procs[i].runs.is_empty() && self.procs[i].frames.is_empty();
			if self.procs[i].transient
				&& ended
				&& !self.k.bangs.is_empty()
				&& self.k.take_held(self.procs[i].vpid)
			{
				i += 1;
				continue;
			}
			let p = &self.procs[i];
			// A subshell exits only once its code and queued output are done,
			// and a job's once the host forwarded what it wrote.
			if p.transient && !p.has_work() {
				if let Some(unit) = self.k.units.get(&p.vpid) {
					let mut tcx = std::task::Context::from_waker(&self.k.waker);
					if cx.host.poll_unit_output(unit.token, &mut tcx).is_pending() {
						self.flushing.get_or_insert(wakes);
						i += 1;
						continue;
					}
				}
				let p = self.procs.remove(i);
				self.k.trace_sources.remove(&p.vpid);
				self.k.trace_unit_origins.remove(&p.vpid);
				jobctl::forget_vproc(&mut self.k, p.vpid);
				// Its forks that live on are its ancestor's now, as a
				// real shell's orphans are no longer its children.
				if self.k.forks.ended(p.vpid) {
					cx.host.fork_ended(p.vpid);
				}
				// A job that ended undecided keeps its virtual pid.
				self.k.settle_bang(p.vpid, None);
				self.k.forget_deferral(p.vpid);
				self.k.proc_exited(cx.store, p.vpid, p.parent, p.status);
				self.hand_usage(&p);
				self.k.ctl.notify();
				self.rr = 0;
				// A subshell the parent ran in place of itself died with the
				// command it ran in place: so does the parent's process.
				if let (true, Some(signal)) = (p.in_place(), p.died_of())
					&& let Some(parent) = self.procs.iter_mut().find(|q| Some(q.vpid) == p.parent)
				{
					match parent.runs.front().map(|run| run.id) {
						Some(run) if parent.parent.is_none() => {
							self.k.exec_signals.insert(run, signal);
						},
						_ if parent.in_place() => parent.zsh_state().died_of = Some(signal),
						_ => {},
					}
				}
				// Its traps were the process's: the parent's come back.
				if p.in_place()
					&& let Some(parent) = self.procs.iter().find(|q| Some(q.vpid) == p.parent)
					&& (parent.parent.is_none() || parent.in_place())
				{
					untrapped::in_place_ended(&mut self.k, cx, parent);
				}
				let died = self.k.died_of(p.vpid);
				self.k.set_int_note(p.vpid, None);
				self.k.frozen_ints.retain(|v| *v != p.vpid);
				self.k.held_notices.retain(|(v, ..)| *v != p.vpid);
				self.ended(p.vpid, p.parent);
				self.reaped(cx, p.parent, p.vpid, p.status, died, false);
				self.k.release_run(cx.host, p.lineage.run());
			} else {
				i += 1;
			}
		}
	}

	/// Write the OS pids jobs and processes settled on during the turn
	/// ([`Kernel::settled`]) into every job table listing them (the
	/// parent's, a command substitution's copies), every `$!` naming them,
	/// and the records of the processes of jobs and of the pipelines vprocs
	/// wait for ([`proc::JobProc`]). A job a `kill` before the decision
	/// marked as ended with no program ([`proc::Job::unreaped`]) has one now:
	/// its end comes as the host reaps it. A job that `kill` sent `KILL` is
	/// the exception ([`proc::Job::held_kill`]): its program dies of the
	/// `KILL`, and bash's process of it died at that `kill`, so the job stays
	/// unreaped until a point where bash would have reaped it.
	fn apply_settled(&mut self, host: &mut dyn Host) {
		for (job, pid) in std::mem::take(&mut self.k.settled) {
			if let Some(unit) = self.k.units.get(&job)
				&& !unit.pipeline
			{
				host.unit_identified(unit.token, None, Some(pid), false);
			}
			for p in &mut self.procs {
				if p.last_bg.is(job) {
					p.last_bg.set_os(pid);
				}
				if let Some(entry) = p.jobs.by_vpid_mut(job) {
					entry.os_pid = Some(pid);
					if !entry.held_kill {
						entry.unreaped = false;
					}
				}
				p.jobs.proc_settled(job, pid);
				let waited = p
					.frames
					.iter_mut()
					.filter_map(|f| f.scratch.as_deref_mut())
					.find_map(|sc| sc.process_mut(job));
				if let Some(q) = waited {
					q.os_pid = Some(pid);
				}
			}
		}
	}

	/// Builtins about to report job state asked to take in the exits
	/// already available first ([`Kernel::exits_asked`]): bash's job states
	/// follow its children's exits at once (`waitchld`, run by its
	/// `SIGCHLD` handler), before a builtin reads them. The asker is
	/// answered ([`Kernel::exits_taken`]) once every other vproc that had
	/// work when it asked has had its next turn of the round-robin, and the
	/// parent of each of those that ended since one turn more
	/// ([`Self::ended`]): a vproc that waits for an exited program or for
	/// ended children polls again and takes the end in, and an end climbs
	/// its job. Waking every parked vproc at the ask makes each of them
	/// runnable; until the answer the asker parks again whenever it runs. A
	/// job the asker started that has not had a turn yet ([`Self::fresh`])
	/// has not run, so it has no exit to take in and is owed nothing:
	/// `{ exit 3; } & jobs` lists the job `Running`, as bash does when its
	/// child has not ended yet.
	///
	/// Nothing runs out of turn, so the round-robin's fairness is the one
	/// the scheduler has without a take-in: only the asker waits, for at
	/// most two turns of each of the `n` vprocs it saw (`2n`); one that runs
	/// on parks or runs on, and is not waited for. An owed vproc that cannot
	/// run (stopped, gone, out of work) owes nothing. An owed vproc is never
	/// parked here: the ask wakes every parked vproc, a vproc leaves `owed`
	/// at its turn, and the end that owes a parent its turn wakes it too.
	///
	/// An ask stays in [`Kernel::exits_asked`] until it is answered or the
	/// builtin withdraws it ([`Kernel::withdraw_exits`]); a gone asker asks
	/// no more. Until its builtin has used the answer ([`Kernel::asking`]),
	/// no signal trap starts in the asker (`exec::run_slice`): its command
	/// still runs, with its redirections, and the trap runs once that
	/// command is over, as bash runs a trap between commands.
	///
	/// A vproc about to start its bash `CHLD` trap asks the same way
	/// ([`Kernel::ask_chld`], answered into [`Kernel::chld_taken`]), in a
	/// list of its own that no snapshot keeps ([`Self::chld_in`]).
	fn take_in_exits(&mut self, ran: Vpid) {
		let builtins = take_in_step(
			&self.procs,
			&self.fresh,
			ran,
			&mut self.k.exits_asked,
			&mut self.taking_in,
			&mut self.k.exits_taken,
		);
		let chld = take_in_step(
			&self.procs,
			&self.fresh,
			ran,
			&mut self.k.chld_asked,
			&mut self.chld_in,
			&mut self.k.chld_taken,
		);
		if builtins || chld {
			// Parked vprocs poll again: each owed one is runnable, and each
			// asker answered runs again.
			self.k.ctl.notify();
		}
	}

	/// Vproc `vpid`, a child of `parent`, ended: a take-in that saw it owes
	/// its parent one turn more, in which the parent takes the end in
	/// ([`Self::take_in_exits`]).
	fn ended(&mut self, vpid: Vpid, parent: Option<Vpid>) {
		self.fresh.retain(|&v| v != vpid);
		self.drop_take_in(vpid);
		self.k.bang_kin.retain(|&(child, _)| child != vpid);
		self.k.debug_skips.retain(|skip| skip.vproc != vpid);
		let Some(parent) = parent else {
			return;
		};
		for t in self.taking_in.iter_mut().chain(&mut self.chld_in) {
			t.owed.retain(|&v| v != vpid);
			if t.seen.contains(&vpid) && parent != t.asker && !t.owed.contains(&parent) {
				t.owed.push(parent);
			}
		}
	}

	/// A background job's lone command was a host callout
	/// ([`proc::BangStage::Callout`]) the host has seen: unless it handed
	/// the job to a subshell meanwhile ([`ShellApi::exec_subshell_in`]),
	/// the job keeps its virtual pid. Called when the host steps the shell
	/// again. A [held](ShellApi::hold_callout) callout, whose utility runs
	/// its command on a later turn, decides when it hands over or releases;
	/// failing both, once its call is answered.
	fn settle_callouts(&mut self) {
		let k = &self.k;
		// Whether `vproc` still awaits a call that has not been answered.
		let awaits = |vproc: Vpid| {
			self.procs.iter().filter(|p| p.vpid == vproc).any(|p| {
				p.frames.iter().any(|f| {
					f.scratch
						.as_ref()
						.and_then(|s| s.exec.as_ref())
						.is_some_and(
							|e| matches!(&e.waiting, Some(proc::Awaited::Call(id)) if !k.results.contains_key(id)),
						)
				})
			})
		};
		let seen: Vec<Vpid> = k
			.bangs
			.iter()
			.filter(|b| match b.stage {
				proc::BangStage::Callout => !k.calls_out.iter().any(|(_, call)| call.vpid == b.vproc),
				proc::BangStage::CalloutHeld => !awaits(b.vproc),
				_ => false,
			})
			.map(|b| b.vproc)
			.collect();
		for vproc in seen {
			self.k.settle_bang(vproc, None);
		}
	}

	/// A reader of a background job's pid (`$!`, `jobs -p`, the job's
	/// `[n] pid` line, a `wait` for it) parks until the job decides it
	/// ([`proc::Bang`]). The job keeps its virtual pid once it would make
	/// that reader wait: when what decides it is stopped, or waits for
	/// anything but an in-engine child of its own (a command substitution,
	/// a subshell), a program's launch, a turn given back with work left
	/// ([`WaitKey::Turn`], or a pathname expansion's:
	/// [`glob::Walk::gave_turn`]) or its own filesystem answer (a child's,
	/// such as a FIFO open, is a wait: [`Self::bang_waits`]); or when it has
	/// run a scheduler slice ([`SLICE`] ops) since the reader parked,
	/// so a job that runs without end never holds the reader. Until then
	/// the job runs on and may still `exec` its program, which gives it the
	/// program's OS pid, as bash's forked child is known by its pid at once.
	/// `ran` just ran `used` ops. A job whose fork the host gives a process
	/// of its own is known by that process's pid at once
	/// ([`Kernel::fork_pid`]).
	fn decide_waited_bangs(&mut self, ran: Vpid, used: u32, host: &mut dyn Host) {
		let mut i = 0;
		while let Some(&bang) = self.k.bangs.get(i) {
			let read = bang.stage != proc::BangStage::Callout
				&& self.procs.iter().any(|p| {
					p.blocked
						.as_ref()
						.is_some_and(|b| b.key == WaitKey::Proc(bang.job))
				});
			if !read {
				i += 1;
				continue;
			}
			// It leaves `bangs` settled: index `i` now holds the next one.
			if self.k.fork_pid(host, bang.vproc).is_some() {
				continue;
			}
			let (waits, on_its_way) = self.bang_waits(bang.vproc, ran);
			let spent = if let Some(at) = self.k.bang_spent.iter().position(|&(j, _)| j == bang.job) {
				&mut self.k.bang_spent[at].1
			} else {
				self.k.bang_spent.push((bang.job, 0));
				&mut self.k.bang_spent.last_mut().expect("just pushed").1
			};
			if on_its_way {
				*spent = spent.saturating_add(used);
			}
			if waits || *spent >= SLICE {
				// It leaves `bangs`: index `i` now holds the next one.
				self.k.settle_bang(bang.vproc, None);
			} else {
				i += 1;
			}
		}
	}

	/// Whether `vproc`, which decides a job's pid, would wait (it is
	/// stopped, or parked on anything but an in-engine child that is not
	/// waiting itself, a program's launch, a turn it gave back
	/// ([`WaitKey::Turn`]: it runs on at once) or its own filesystem answer;
	/// a cycle of vprocs parked on each other waits too), and whether `ran`
	/// is on its way: `vproc` or a child it waits for, transitively. (Only
	/// the job's own program can be launching: any other decides when it
	/// starts, `bang_dispatch`.) A child's filesystem wait (a command
	/// substitution, subshell, pipeline stage or job of the job's own) is a
	/// wait: outside obash's pending-fs test mode only a FIFO open or read
	/// pends, and it may wait for what the shell does after it reads `$!`.
	/// A pathname expansion that gave the turn back ([`glob::Walk::gave_turn`])
	/// waits for nothing: it runs on. The job's own FIFO opens and reads
	/// decide where they are made (`redir::defer`, zsh's redirections, `.`).
	fn bang_waits(&self, vproc: Vpid, ran: Vpid) -> (bool, bool) {
		let mut v = vproc;
		let mut on_its_way = false;
		for _ in 0..=self.procs.len() {
			on_its_way |= v == ran;
			let Some(p) = self.procs.iter().find(|p| p.vpid == v) else {
				return (false, on_its_way);
			};
			if p.stopped {
				return (true, on_its_way);
			}
			match p.blocked.as_ref().map(|b| &b.key) {
				None | Some(WaitKey::Spawn { .. } | WaitKey::Turn) => return (false, on_its_way),
				Some(WaitKey::Fs { .. }) if walk_gave_turn(p) => return (false, on_its_way),
				Some(WaitKey::Fs { .. }) => return (v != vproc, on_its_way),
				Some(WaitKey::Proc(child)) => v = *child,
				Some(_) => return (true, on_its_way),
			}
		}
		(true, on_its_way)
	}

	/// Child vproc `vpid` of `parent` ended with `status` (`died_of`: by
	/// that signal, [`Kernel::deaths`]): the record of that process of a
	/// pipeline says so ([`Self::process_ended`]), the parent's job for it is
	/// done and keeps how it ended ([`proc::Job::ended`]: `jobs`, `wait` see
	/// it, and the notice of a job a signal killed, [`killed::waited`],
	/// [`killed::line_read`]: by the signal that ended the process whose end
	/// is the job's status, of a pipeline's job [`proc::Job::procs`]; of a job
	/// without those, the signal that ended its vproc), a foreground subshell
	/// a signal killed gets its notice (not when `pipeline`, a signal ended
	/// it as it ran a pipeline, [`runs_pipeline`]), a
	/// parent trapping `SIGCHLD` owes one more run of the trap for each
	/// process that ended (bash's `waitchld` counts each child it reaps: a
	/// pipeline job's own vproc is none of bash's processes, so its end owes
	/// a run only for each process of the job that ended with it; each other
	/// one owed its run as the job's vproc reaped it, [`Self::process_ended`];
	/// zsh runs the trap once per job, [`owe_chld`]), and one holding an
	/// `INT` for its foreground job learns how this process of it ended (bash
	/// `waitchld`'s `child_caught_sigint`, [`HeldInt::Job`]).
	fn reaped(
		&mut self,
		cx: &mut Cx<'_>,
		parent: Option<Vpid>,
		vpid: Vpid,
		status: i32,
		died_of: Option<Signal>,
		pipeline: bool,
	) {
		if let Some(unit) = self.k.units.remove(&vpid) {
			for child in self
				.k
				.units
				.values_mut()
				.filter(|v| v.parent == Some(unit.token))
			{
				child.parent = unit.parent;
			}
			cx.host.unit_ended(unit.token, status);
		}
		// Its own children are orphans now.
		if self.k.engine.config().end_orphan_jobs {
			self.gone.push(vpid);
		}
		let Some(i) = parent.and_then(|v| self.procs.iter().position(|p| p.vpid == v)) else {
			return;
		};
		// A root that has ended ([`Shell::leave`]) reaps no child: no notice,
		// no `CHLD` trap, no job of it is told.
		if self.k.root_left && i == 0 {
			return;
		}
		let owner = self.process_ended(i, vpid, proc::ProcState::ended(status, died_of));
		// bash's foreground job of it ([`proc::Job::foreground`]) is done
		// once it, or each process of the pipeline it is a stage of, ended.
		// bash's wait for it marks it reported where the list only marks
		// (`notify_and_cleanup` under -1), but not a `lastpipe` pipeline's,
		// which it waits for with the list still frozen.
		if self.procs[i].jobs.iter().any(|j| j.foreground) {
			let p = &self.procs[i];
			let inline = p
				.frames
				.last()
				.and_then(|f| f.scratch.as_deref())
				.is_some_and(|sc| sc.inline().is_some());
			let notified = !inline && p.freeze() == proc::Freeze::Marks;
			let platform = self.k.engine.config().platform;
			let end = proc::ProcState::ended(status, died_of);
			self.procs[i]
				.jobs
				.foreground_reaped(vpid, end, status, pipeline, notified, platform);
		}
		let job = self.procs[i].jobs.by_vpid_mut(vpid);
		let background = job.is_some();
		// The runs of the `CHLD` trap this end owes: one for the process it
		// is, or one for each process of its pipeline job that ended with it.
		let mut owed = 1;
		if let Some(job) = job {
			let with_it = job.ended(status, died_of);
			if job.procs.is_some() {
				owed = with_it;
			}
		}
		let parent = self.procs[i].vpid;
		if !background && let Some(IntNote::Held(HeldInt::Job { .. })) = self.k.int_note(parent) {
			let caught = died_of != Some(Signal::Int);
			self
				.k
				.set_int_note(parent, Some(IntNote::Held(HeldInt::Job { caught })));
		}
		if let (false, Some(sig)) = (background, died_of) {
			// bash runs a `( … )` that is the whole command of a `( … )`, a
			// job or a stage in that process (`CMD_NO_FORK`): the process dies
			// of the signal too, and its own parent reports it.
			if waits_for_its_subshell(&self.procs[i]) {
				self.k.dies_of(parent, sig);
			} else if !pipeline {
				// A foreground subshell that died of a signal gets a notice.
				killed::subshell_ended(&mut self.k, cx, &mut self.procs[i], vpid, sig);
			}
		}
		jobctl::job_done(&mut self.k, cx, &mut self.procs[i], vpid);
		// bash reaped every child that had ended as it waited for this
		// foreground one ([`proc::Job::unreaped`]).
		if !background {
			self.procs[i].jobs.all_reaped();
		}
		if self.procs[i].mode.dialect() == crate::bash::ids::Dialect::Zsh {
			owed = 1;
		}
		let job = background.then_some(vpid);
		for _ in 0..owed {
			owe_chld(&mut self.k, cx, &mut self.procs[i], job, Some(vpid), false);
		}
		// A process of a pipeline job, reaped by the job's vproc: bash's
		// parent of the job reaps it (zsh owes none for it, [`owe_chld`]).
		if let Some(s) = owner {
			owe_chld(&mut self.k, cx, &mut self.procs[s], None, Some(vpid), false);
		}
	}

	/// Child `vpid` of vproc `i` ended as `end`: the record of that process
	/// of a pipeline says so ([`proc::JobProc`]), of one `i` waits for
	/// ([`proc::PipelineWait::procs`]) or of the one that is the whole
	/// command of the job `i` is the vproc of ([`proc::Job::procs`], in its
	/// parent's table). Returns that parent, in the last case.
	fn process_ended(&mut self, i: usize, vpid: Vpid, end: proc::ProcState) -> Option<usize> {
		let p = &mut self.procs[i];
		let waited = p
			.frames
			.iter_mut()
			.rev()
			.filter_map(|f| f.scratch.as_deref_mut())
			.find_map(|sc| sc.process_mut(vpid));
		if let Some(q) = waited {
			q.state = end;
			return None;
		}
		let job = p.vpid;
		let s = p
			.parent
			.and_then(|v| self.procs.iter().position(|q| q.vpid == v))?;
		let q = self.procs[s]
			.jobs
			.by_vpid_mut(job)
			.and_then(|j| j.procs.as_deref_mut())
			.and_then(|procs| procs.get_mut(vpid))?;
		q.state = end;
		Some(s)
	}

	/// Vproc `vpid` stopped (`Some(signal)`) or continued (`None`). If it
	/// leads a job, or is a process of a pipeline job ([`proc::Job::procs`]),
	/// the job's state follows, as bash's `waitchld` does: a stop makes the
	/// job current (`set_current_job`), a stopped job that continues makes
	/// bash `reset_current`; one `bg` or `kill -CONT` already marked running
	/// is left alone. A pipeline job's state follows its processes: it stops
	/// once none of them runs, and runs again once one does
	/// ([`proc::Job::process_changed`]). Its own vproc is none of bash's
	/// processes: its stop or continue reaches those it has not started yet
	/// (no vproc has their vpids), which bash forked with the job. Without job
	/// control bash never learns of stops (`waitpid` without `WUNTRACED`): the
	/// job stays running. zsh always waits with `WUNTRACED`: its jobs show
	/// stops with or without `MONITOR`.
	fn job_changed(&mut self, cx: &mut Cx<'_>, vpid: Vpid, stop: Option<Signal>) {
		// The owner's entry, not a subshell's copy of it.
		let is_its = |j: &proc::Job| {
			j.own()
				&& (j.vpid == vpid
					|| j
						.procs
						.as_deref()
						.is_some_and(|procs| procs.list.iter().any(|q| q.vpid == vpid)))
		};
		let Some(i) = self.procs.iter().position(|p| p.jobs.iter().any(is_its)) else {
			return;
		};
		let p = &self.procs[i];
		if p.jobs.subshell
			|| (p.mode.dialect() != crate::bash::ids::Dialect::Zsh
				&& !state::option(&mut self.k.root, cx.store, p, OptId::Monitor).unwrap_or(false))
		{
			return;
		}
		let Some(job) = p.jobs.iter().find(|j| is_its(j)) else {
			return;
		};
		let number = job.number;
		// The processes of a pipeline job the change reaches.
		let reached: Option<Vec<Vpid>> = job.procs.as_deref().map(|procs| {
			if job.vpid == vpid {
				let live = |v: Vpid| self.procs.iter().any(|r| r.vpid == v);
				procs
					.list
					.iter()
					.map(|q| q.vpid)
					.filter(|&v| !live(v))
					.collect()
			} else {
				vec![vpid]
			}
		});
		let p = &mut self.procs[i];
		let zsh = p.mode.dialect() == crate::bash::ids::Dialect::Zsh;
		let Some(job) = p.jobs.get_mut(number) else {
			return;
		};
		if let Some(reached) = reached {
			let was = job.state;
			for v in reached {
				job.process_changed(v, stop);
			}
			let now = job.state;
			if now != was {
				job.notified = false;
				if matches!(now, proc::JobState::Stopped(_)) {
					jobctl::stopped_current(p, number);
				} else if !zsh {
					p.jobs.reset_current();
				}
			}
			return;
		}
		match (stop, job.state) {
			(_, proc::JobState::Done(_)) => {},
			(Some(sig), _) => {
				job.state = proc::JobState::Stopped(sig);
				job.notified = false;
				jobctl::stopped_current(p, number);
			},
			(None, proc::JobState::Stopped(_)) => {
				job.state = proc::JobState::Running;
				job.notified = false;
				// zsh leaves the current job alone (`update_job`).
				if !zsh {
					p.jobs.reset_current();
				}
			},
			(None, proc::JobState::Running) => {},
		}
	}

	/// Next vproc to run, round-robin: has work, not stopped, not parked at
	/// the current wake count.
	fn pick(&self, wakes: u64) -> Option<usize> {
		let n = self.procs.len();
		(0..n)
			.map(|off| (self.rr + off) % n)
			.find(|&i| self.runnable(i, wakes))
	}

	/// Vproc `i` has work and is neither stopped nor waiting for a wake that
	/// has not come.
	fn runnable(&self, i: usize, wakes: u64) -> bool {
		let p = &self.procs[i];
		p.has_work() && !p.stopped && p.blocked.as_ref().is_none_or(|b| b.at != wakes)
	}

	/// A finished script or an outgoing callout, if any.
	fn report(&mut self) -> Option<Step> {
		if let Some((run, status)) = self.k.done.pop_front() {
			self.k.reported_signal = self.k.exec_signals.remove(&run).map(|signal| (run, signal));
			self.k.reported_usage = self.k.run_usage.remove(&run).map(|usage| (run, usage));
			self.k.reported_refusal = self
				.k
				.exec_refusals
				.remove(&run)
				.map(|refusal| (run, refusal));
			return Some(Step::Done { run, status });
		}
		let (id, call) = self.k.calls_out.pop_front()?;
		Some(Step::Call { id, call })
	}

	/// Apply pending control requests.
	fn apply_requests(&mut self, cx: &mut Cx<'_>) -> Option<Step> {
		let mut req = self.k.ctl.take();
		// The OS signals a handler caught while shell code ran: the host
		// queues them now ([`ControlHandle::signal_word`]).
		if req & OS_SIGNAL != 0 {
			cx.host.forward_signals();
			req |= self.k.ctl.take();
		}
		if req & (CANCEL | SIGNAL) != 0 {
			// A cancel or signal concerns blocked vprocs too: let them run
			// (pause/resume deliberately do not).
			self.k.ctl.notify();
		}
		if req & CANCEL != 0 {
			let sig = self.k.ctl.cancel_signal();
			let status = sig.exit_status(self.k.engine.config().platform);
			if self.procs[0].runs.front().is_some_and(|run| !run.started) {
				// The cancelled script has not started: it started no job.
				self.k.note_prior_jobs(&self.procs[0]);
			}
			// A detached tree (`nohup`) outlives the cancellation, and so does
			// a background job an earlier script left running: it is no part
			// of the cancelled command, as bash's interrupt reaches only the
			// foreground job.
			let spared: Vec<Vpid> = self
				.procs
				.iter()
				.filter(|p| p.lineage.detached || p.lineage.unit.is_some() || self.in_prior_job(p.vpid))
				.map(|p| p.vpid)
				.collect();
			for i in (0..self.procs.len()).rev() {
				if spared.contains(&self.procs[i].vpid) {
					continue;
				}
				// Its builtin parked on a take-in never runs again.
				let vpid = self.procs[i].vpid;
				self.drop_take_in(vpid);
				self.k.debug_skips.retain(|skip| skip.vproc != vpid);
				self.procs[i].pending_break = None;
				let key = crate::bash::store::TrapKey::Signal(sig);
				// An ended vproc only settles output; it cannot start a trap.
				let trapped = sig != Signal::Kill
					&& self.procs[i].has_code()
					&& exec::start_trap(&mut self.k, &mut self.procs[i], cx, key);
				// bash runs the EXIT trap when a signal ends it: an untrapped
				// TERM/INT/… ends the shell's own vprocs through it too.
				let unwinds = trapped
					|| (sig != Signal::Kill && self.procs[i].has_code() && !self.procs[i].transient);
				if unwinds {
					// A spawn still pending is dropped: the cancelled command is
					// not resumed (the trap is the last action). A program a
					// fork's process may have started already is ended as a
					// dropped one is.
					for frame in &mut self.procs[i].frames {
						if let Some(sc) = frame.scratch.as_mut()
							&& matches!(sc.live, Live::Spawn(_) | Live::Sent(_))
						{
							sc.live = Live::None;
						}
					}
					signal_lives(&mut self.procs[i], sig, true);
					self.procs[i].stopped = false;
					if trapped {
						exec::mark_cancel(&mut self.procs[i], status);
					} else {
						exec::finish_cancel(&mut self.k.root, cx.store, &mut self.procs[i], status);
					}
				} else if stands_for_nested(&self.procs[i])
					.is_some_and(|shell| self.procs.iter().any(|p| p.vpid == shell))
				{
					// Its nested shell was cancelled above and runs a trap as
					// its last action: the vproc ends with that shell's status.
				} else if !self.exit_trap_on_signal(cx, i, sig, status) {
					self.kill(cx, i, sig, status);
				}
			}
			// The root's process runs no program in place of the shell now: a
			// pending spawn went, and the program got the signal.
			untrapped::program_ended(&mut self.k, cx, &self.procs[0]);
			// Calls of the cancelled vprocs are void; the spared ones' go on.
			let kept: Vec<CallId> = self
				.k
				.results
				.keys()
				.copied()
				.filter(|&id| {
					self
						.awaiting(id)
						.is_some_and(|i| spared.contains(&self.procs[i].vpid))
				})
				.collect();
			self
				.k
				.calls_out
				.retain(|(_, call)| spared.contains(&call.vpid));
			self.k.results.retain(|id, _| kept.contains(id));
			self.k.paused = false;
		}
		if req & SIGNAL != 0 {
			let (signals, first) = self.k.ctl.take_signals();
			for (n, (target, sig)) in (first..).zip(signals) {
				self.deliver(cx, target, sig, n);
			}
		}
		if req & PAUSE != 0 && !self.k.paused {
			self.set_paused(cx, true);
		}
		if req & RESUME != 0 && self.k.paused {
			self.set_paused(cx, false);
		}
		if req & SUSPEND != 0 {
			for p in &mut self.procs {
				for f in &mut p.frames {
					if let Some(sc) = f.scratch.as_mut()
						&& sc.live.is_idempotent_fs()
					{
						// Dropping requests cancellation; the stage re-issues it.
						sc.live = Live::None;
						p.blocked = None;
						self.k.dropped_fs += 1;
					}
				}
			}
			let root = (self.procs[0].vpid, self.procs[0].mode);
			self.k.emit(cx, root, None, EventData::Suspended);
			return Some(Step::SuspendReady);
		}
		None
	}

	/// bash runs its `EXIT` trap when a signal ends it: so does vproc `i`
	/// when it is a live nested `bash` or `sh` that set one. It exits with
	/// `status` (its task or external is signalled as [`Self::kill`] does).
	/// `false` for any other vproc and for `KILL`: the caller ends it.
	fn exit_trap_on_signal(&mut self, cx: &mut Cx<'_>, i: usize, sig: Signal, status: i32) -> bool {
		let p = &mut self.procs[i];
		if sig == Signal::Kill
			|| !p.has_code()
			|| p.mode.dialect() != crate::bash::ids::Dialect::Bash
			|| !p.own_traps.has(crate::bash::store::TrapKey::Exit)
			|| !nested::is_nested_root(cx.store, p)
		{
			return false;
		}
		for f in &mut p.frames {
			if let Some(sc) = f.scratch.as_mut() {
				match &mut sc.live {
					Live::Task(t) => t.signal(sig),
					Live::Ext(e) => {
						let _ = e.signal(sig);
						let _ = e.cont();
					},
					_ => {},
				}
			}
		}
		p.blocked = None;
		p.stopped = false;
		exec::exit_shell(&mut self.k, p, cx, status, exec::Jump::Direct);
		true
	}

	/// Add to `hits` (indices of signalled vprocs, left sorted) the nested
	/// shells that hit vprocs stand for ([`stands_for_nested`]), and return
	/// those vprocs' indices with their shells: a signal aimed at one (`kill
	/// $!` of `bash -c … &`) is its shell's, as a signal to a process is
	/// what it `exec`'d's.
	fn nested_stand_ins(&self, hits: &mut Vec<usize>) -> Vec<(usize, Vpid)> {
		let mut stand_ins = Vec::new();
		let mut at = 0;
		while let Some(&i) = hits.get(at) {
			at += 1;
			if let Some(shell) = stands_for_nested(&self.procs[i])
				&& let Some(j) = self.procs.iter().position(|p| p.vpid == shell)
			{
				if !hits.contains(&j) {
					hits.push(j);
				}
				stand_ins.push((i, shell));
			}
		}
		hits.sort_unstable();
		stand_ins
	}

	/// Terminate vproc `i` with `status`: signal its task or external, end its
	/// scripts. Transient vprocs are removed. One with a parent died of `sig`
	/// ([`Kernel::deaths`]), though an `INT` began its end (its EXIT trap,
	/// which the signal ends).
	fn kill(&mut self, cx: &mut Cx<'_>, i: usize, sig: Signal, status: i32) {
		self.end(cx, i, sig, status, true);
	}

	/// [`Self::kill`], `externals`: signalling its externals too; else they
	/// run on (released: the root's process died of `sig`,
	/// [`Self::release_foreground`]).
	fn end(&mut self, cx: &mut Cx<'_>, i: usize, sig: Signal, status: i32, externals: bool) {
		self.end_with(cx, i, Some(sig), status, externals);
	}

	/// [`Self::end`]; with `sig` `None`, a vproc let go ([`Shell::outlived`]):
	/// it ends with `status` and no signal, its task and externals left as
	/// they are.
	fn end_with(
		&mut self,
		cx: &mut Cx<'_>,
		i: usize,
		sig: Option<Signal>,
		status: i32,
		externals: bool,
	) {
		let vpid = self.procs[i].vpid;
		self.drop_take_in(vpid);
		self.k.debug_skips.retain(|skip| skip.vproc != vpid);
		self.procs[i].pending_break = None;
		let pipeline = runs_pipeline(&self.procs[i]);
		self.k.set_int_note(vpid, None);
		match sig {
			Some(sig) if self.procs[i].parent.is_some() => self.k.dies_of(vpid, sig),
			_ => {
				self.k.died_of(vpid);
			},
		}
		let p = &mut self.procs[i];
		for f in &mut p.frames {
			if let (Some(sc), Some(sig)) = (f.scratch.as_mut(), sig) {
				match &mut sc.live {
					Live::Task(t) => t.signal(sig),
					Live::Ext(e) if externals => {
						let _ = e.signal(sig);
						let _ = e.cont();
					},
					_ => {},
				}
			}
		}
		exec::unwind(&mut self.k.root, cx.store, p, 0);
		while state::drop_scope(&mut self.k.root, cx.store, p) {}
		p.out.clear();
		p.blocked = None;
		p.stopped = false;
		p.status = status;
		let runs: Vec<Run> = p.runs.drain(..).collect();
		let vpid = (p.vpid, p.mode);
		let usage = p.usage.as_deref().copied().filter(|_| p.transient);
		for run in &runs {
			self.k.exec_signals.remove(&run.id);
			if let Some(usage) = usage {
				self.k.run_usage.insert(run.id, usage);
			}
			self.k.exec_refusals.remove(&run.id);
			if run.started {
				self
					.k
					.emit(cx, vpid, Some(run), EventData::RunEnd { status });
			}
			self.k.done.push_back((run.id, status));
			self.k.release_run(cx.host, run.id);
		}
		// The root's process runs no program in place of the shell now.
		if self.procs[i].parent.is_none() {
			untrapped::program_ended(&mut self.k, cx, &self.procs[i]);
		}
		if self.procs[i].transient {
			let p = self.procs.remove(i);
			self.k.trace_sources.remove(&p.vpid);
			self.k.trace_unit_origins.remove(&p.vpid);
			self.k.settle_bang(p.vpid, None);
			self.k.forget_deferral(p.vpid);
			self.k.proc_exited(cx.store, p.vpid, p.parent, status);
			self.hand_usage(&p);
			self.rr = 0;
			self.k.set_int_note(p.vpid, None);
			self.k.frozen_ints.retain(|v| *v != p.vpid);
			self.k.held_notices.retain(|(v, ..)| *v != p.vpid);
			let died = self.k.died_of(p.vpid);
			self.ended(p.vpid, p.parent);
			self.k.ctl.notify();
			self.reaped(cx, p.parent, p.vpid, status, died, pipeline);
			self.k.release_run(cx.host, p.lineage.run());
		}
	}

	/// Ended vproc `child` hands what it used to its parent (when that still
	/// runs), as a reaped process's usage joins its parent's children
	/// usage: a `time`d subshell or pipeline counts its stages' programs.
	fn hand_usage(&mut self, child: &Vproc) {
		let (Some(usage), Some(parent)) = (child.usage.as_deref(), child.parent) else {
			return;
		};
		if let Some(p) = self.procs.iter_mut().find(|p| p.vpid == parent) {
			p.count_usage(usage);
		}
	}

	/// Add to `hits` (indices of signalled vprocs, left sorted) the labeled
	/// subshell trees that callouts of hit vprocs started
	/// ([`ShellApi::run_subshell_in`]), transitively: a signal to a callout's
	/// caller reaches its child tree, as one to a process reaches what it
	/// `exec`s or forwards to. Prunes the links of labels no vproc carries.
	fn callout_trees(&mut self, hits: &mut Vec<usize>) {
		let procs = &self.procs;
		let links = &mut self.k.callout_labels;
		links.retain(|&(label, _)| procs.iter().any(|p| p.lineage.label == label));
		let mut grew = !links.is_empty();
		while grew {
			grew = false;
			for &(label, caller) in links.iter() {
				if !hits.iter().any(|&i| procs[i].vpid == caller) {
					continue;
				}
				for (i, p) in procs.iter().enumerate() {
					if p.lineage.label == label && !hits.contains(&i) {
						hits.push(i);
						grew = true;
					}
				}
			}
		}
		hits.sort_unstable();
	}

	/// Whether `vpid` runs in a background job that earlier work started: it
	/// leads one or descends from one. Earlier work is an earlier command's
	/// ([`Kernel::earlier_cmd_jobs`]) when the host marks its commands
	/// ([`Kernel::marks_commands`]), else an earlier root script's
	/// ([`Kernel::prior_jobs`]).
	fn in_prior_job(&self, mut vpid: Vpid) -> bool {
		let prior = if self.k.marks_commands {
			&self.k.earlier_cmd_jobs
		} else {
			&self.k.prior_jobs
		};
		if prior.is_empty() {
			return false;
		}
		loop {
			if prior.contains(&vpid) {
				return true;
			}
			let Some(parent) = self
				.procs
				.iter()
				.find(|p| p.vpid == vpid)
				.and_then(|p| p.parent)
			else {
				return false;
			};
			vpid = parent;
		}
	}

	/// Whether `vpid` belongs to the job rooted at `root`, excluding nested
	/// jobs.
	fn in_job(&self, mut vpid: Vpid, root: Vpid) -> bool {
		loop {
			if vpid == root {
				return true;
			}
			let Some(parent) = self
				.procs
				.iter()
				.find(|p| p.vpid == vpid)
				.and_then(|p| p.parent)
			else {
				return false;
			};
			let Some(process) = self.procs.iter().find(|p| p.vpid == parent) else {
				return false;
			};
			if process.jobs.by_vpid(vpid).is_some() {
				return false;
			}
			vpid = parent;
		}
	}

	/// The running subshell of the `( … )` that vproc `i` only waits for
	/// before it exits (the job vproc of `( list ) &`; [`transparent`]'s
	/// `Some(false)` for a `( … )`), by index, when that `( … )` is the
	/// whole body of `i` ([`whole_stage`]): bash runs it in `i`'s process.
	fn paren_child(&self, i: usize) -> Option<usize> {
		let p = &self.procs[i];
		if transparent(p, true) != Some(false) {
			return None;
		}
		let [frame] = p.frames.as_slice() else {
			return None;
		};
		let unit = frame.unit.as_ref()?;
		let op = unit.ops.get(frame.pc as usize)?;
		if !matches!(unit.spawns.get(op.a as usize)?.kind, ir::SpawnKind::Subshell)
			|| !whole_stage(unit, frame.pc)
		{
			return None;
		}
		let [(child, None)] = frame.scratch.as_ref()?.children.as_slice() else {
			return None;
		};
		self.procs.iter().position(|q| q.vpid == *child)
	}

	/// What vproc `i` waits for, for bash's `INT` hold ([`HeldInt`]), when
	/// signal number `n` ([`control::Ctl::take_signals`]) reaches it: its
	/// foreground job (bash `wait_for` with `wait_sigint_handler`), when its
	/// innermost frame awaits an external or the stages or subshell of a
	/// `Spawn` still running (not one it runs itself, `lastpipe`); the output
	/// of a command substitution it reads while something still writes it
	/// (`command_substitute` blocks `SIGINT` around `read_comsub`, in every
	/// bash process), then the substitution's process, as a job
	/// (`wait_for`). `None`: it runs shell code, or did when the signal came,
	/// before its wait began ([`IntNote::WaitFrom`]).
	fn waits(&self, i: usize, n: u64) -> Option<HeldInt> {
		let p = &self.procs[i];
		if let Some(IntNote::WaitFrom(from)) = self.k.int_note(p.vpid)
			&& n <= from
		{
			return None;
		}
		let sc = p.frames.last()?.scratch.as_ref()?;
		let external = matches!(sc.live, Live::Ext(_))
			&& sc
				.exec
				.as_ref()
				.is_some_and(|e| matches!(e.waiting, Some(proc::Awaited::Ext { .. })));
		let stages = sc.inline().is_none() && sc.children.iter().any(|(_, status)| status.is_none());
		if external || stages {
			return Some(HeldInt::Job { caught: false });
		}
		match &sc.sub {
			Some(proc::PendingSub::Fork { capture, .. }) if capture.has_writers() => {
				Some(HeldInt::Comsub)
			},
			Some(proc::PendingSub::Fork { .. }) => Some(HeldInt::Job { caught: false }),
			_ => None,
		}
	}

	/// A vproc that holds an `INT` while it reads a substitution's output
	/// ([`HeldInt::Comsub`]), whose output nothing writes any more (its
	/// process closed or moved its standard output, and no program of it
	/// holds a copy): the read is over, and it acts on the `INT` now, as
	/// bash does once `read_comsub` reads end of file and `SIGINT` is
	/// unblocked, before it waits for the substitution's process; that wait
	/// begins after the signal ([`IntNote::WaitFrom`]), and holds a later
	/// one as for a job ([`Self::waits`]).
	fn comsub_reads_ended(&mut self) {
		let ended: Vec<Vpid> = self
			.k
			.int_notes
			.iter()
			.filter(|&&(_, note)| note == IntNote::Held(HeldInt::Comsub))
			.map(|&(vpid, _)| vpid)
			.filter(|&vpid| {
				self
					.procs
					.iter()
					.find(|p| p.vpid == vpid)
					.and_then(|p| p.frames.last()?.scratch.as_ref())
					.is_some_and(|sc| {
						matches!(&sc.sub, Some(proc::PendingSub::Fork { capture, .. }) if !capture.has_writers())
					})
			})
			.collect();
		for vpid in ended {
			ControlHandle(Arc::clone(&self.k.ctl)).signal(SigTarget::Vpid(vpid), Signal::Int);
			let from = self.k.ctl.signals_queued();
			self.k.set_int_note(vpid, Some(IntNote::WaitFrom(from)));
		}
	}

	/// The vprocs of the root's foreground command, parents first: each
	/// child of the root (a stage, a subshell, a command or process
	/// substitution), then each of theirs, and so on, but a job of its own
	/// (in its parent's job table). `shell_group`: only those bash runs in
	/// the shell's own process group under job control (`set -m`): not the
	/// stages or subshell of the foreground job the root waits for, which
	/// bash runs in a group of their own, nor theirs.
	fn foreground_tree(&self, shell_group: bool) -> Vec<Vpid> {
		let root = &self.procs[0];
		let job: Vec<Vpid> = if shell_group {
			root
				.frames
				.iter()
				.filter_map(|f| f.scratch.as_ref())
				.flat_map(|sc| sc.children.iter().map(|&(vpid, _)| vpid))
				.collect()
		} else {
			Vec::new()
		};
		let mut tree = vec![root.vpid];
		let mut next = 0;
		while let Some(&parent) = tree.get(next) {
			next += 1;
			let Some(owner) = self.procs.iter().find(|p| p.vpid == parent) else {
				continue;
			};
			for p in &self.procs {
				if p.parent == Some(parent)
					&& owner.jobs.by_vpid(p.vpid).is_none()
					&& !tree.contains(&p.vpid)
					&& !job.contains(&p.vpid)
				{
					tree.push(p.vpid);
				}
			}
		}
		tree.remove(0);
		tree
	}

	/// Let the externals of the root's foreground command outlive the shell
	/// ([`exec::release_externals`]): the root's own and those of each vproc
	/// of [`Self::foreground_tree`]. bash's `termsig_handler` and zsh's
	/// `zexit` end the shell's process alone, and so does a signal's default
	/// action: the processes of its foreground command go on. Its shell code
	/// goes on too, for a host that steps it ([`Shell::leave`]).
	fn release_foreground(&mut self) {
		let tree = self.foreground_tree(false);
		for p in self
			.procs
			.iter_mut()
			.filter(|p| p.parent.is_none() || tree.contains(&p.vpid))
		{
			exec::release_externals(p);
		}
	}

	/// Vproc `i`, not the root, dies of `sig` with `status` as a member of
	/// the shell's process group ([`Sender::Group`]): what it runs had the
	/// signal from the kernel, and runs on unless that ends it, as the
	/// children of a real subshell the signal killed do.
	fn group_member_dies(&mut self, cx: &mut Cx<'_>, i: usize, sig: Signal, status: i32) {
		exec::release_externals(&mut self.procs[i]);
		self.end(cx, i, sig, status, false);
	}

	/// The vprocs beside the root in the shell's OS process group, which a
	/// signal to that group reaches ([`Self::deliver`]): every one without
	/// job control; with it only those of command substitutions, whose
	/// processes stay in the shell's group (a job, the foreground one too,
	/// has a group of its own). Not a zsh `( … )` run in place of its
	/// parent, which is the parent's process; with `int_foreground`, not the
	/// root's foreground command either, which bash's `INT` reaches its own
	/// way ([`Self::int_to_foreground`]).
	fn group_members(&self, int_foreground: bool) -> Vec<Vpid> {
		let foreground = if int_foreground {
			self.foreground_tree(false)
		} else {
			Vec::new()
		};
		self
			.procs
			.iter()
			.skip(1)
			.filter(|p| {
				!p.in_place()
					&& !foreground.contains(&p.vpid)
					&& jobctl::in_shell_group(&self.k, p.vpid)
			})
			.map(|p| p.vpid)
			.collect()
	}

	/// End the zsh `( … )`s vproc `i` runs in place of itself
	/// ([`Self::in_place_end`]), innermost first, with `status` and `sig`:
	/// they are its process, and die with it. Before `i` itself, whose end
	/// then drops what their ends told it.
	fn end_in_place(&mut self, cx: &mut Cx<'_>, i: usize, sig: Signal, status: i32) {
		let mut chain = Vec::new();
		let mut at = i;
		while let Some(j) = self
			.procs
			.iter()
			.position(|q| q.parent == Some(self.procs[at].vpid) && q.in_place())
		{
			chain.push(self.procs[j].vpid);
			at = j;
		}
		for vpid in chain.into_iter().rev() {
			if let Some(j) = self.procs.iter().position(|p| p.vpid == vpid) {
				self.end(cx, j, sig, status, false);
			}
		}
	}

	/// The vprocs of the root's foreground command that get the `INT` of
	/// the shell's process group ([`Self::int_to_foreground`]), parents
	/// first: each bash process of the command bash runs in the shell's
	/// group. Without job control that is each stage, subshell and
	/// substitution, where obash runs their code in its own process, which
	/// gets the signal once; under `set -m` the stages and subshell of a
	/// foreground job are in a group of their own, and get none, while its
	/// substitutions are in the shell's ([`Self::foreground_tree`]). Not
	/// those made when a wait began after the signal came: the kernel's
	/// signal did not reach the processes bash forks after it. Taken before
	/// the root takes the signal, whose end (its EXIT trap, or its death)
	/// unwinds the frames that name its foreground job. `None` after a store
	/// failure.
	fn int_targets(&mut self, cx: &mut Cx<'_>, n: u64) -> Option<Vec<Vpid>> {
		let monitor = match state::option(&mut self.k.root, cx.store, &self.procs[0], OptId::Monitor)
		{
			Ok(monitor) => monitor,
			Err(err) => {
				self.k.fail(err);
				return None;
			},
		};
		let mut later: Vec<Vpid> = Vec::new();
		let mut targets = Vec::new();
		for vpid in self.foreground_tree(monitor) {
			let Some(p) = self.procs.iter().find(|p| p.vpid == vpid) else {
				continue;
			};
			if let Some(parent) = p.parent
				&& (later.contains(&parent)
					|| matches!(self.k.int_note(parent), Some(IntNote::WaitFrom(from)) if n <= from))
			{
				later.push(vpid);
				continue;
			}
			targets.push(vpid);
		}
		Some(targets)
	}

	/// The `INT` of the shell's process group, as each bash process of the
	/// root's foreground command gets it: `targets`, from
	/// [`Self::int_targets`]. Parents first, so that each one's end reaches
	/// its parent's hold ([`Self::reaped`]). One that is just its program
	/// ([`transparent`]) leaves the signal to the program, which has it from
	/// the kernel; one with an `INT` trap of its own runs it, or ignores it
	/// (`trap ''`, a background job's); else it holds it while it waits for a
	/// job of its own or reads a substitution ([`HeldInt`]), and dies of it
	/// (after an EXIT trap of its own) while it runs shell code, as a bash
	/// subshell does ([`Self::take`], as [`Self::deliver`] gives a signal).
	///
	/// An `INT` from another process ([`SigTarget::Outside`]) is taken as the
	/// group's, though a `kill` of the shell's pid alone sends one too: taken
	/// as the shell's alone, a `kill` of the group (`timeout`, a runner's
	/// cancel) would leave a stage of shell code running on, a loop forever
	/// (`while :; do sleep 1; done | cmd`), where bash's stage dies. So
	/// without job control a `kill -INT` of obash's pid alone also ends the
	/// shell code of its foreground command, which bash's subshells would
	/// run on: a known difference.
	fn int_to_foreground(&mut self, cx: &mut Cx<'_>, n: u64, targets: Vec<Vpid>) {
		let key = crate::bash::store::TrapKey::Signal(Signal::Int);
		for vpid in targets {
			let Some(i) = self.procs.iter().position(|p| p.vpid == vpid) else {
				continue;
			};
			let p = &self.procs[i];
			if p.mode.dialect() != crate::bash::ids::Dialect::Bash
				|| transparent(p, false) == Some(true)
			{
				continue;
			}
			// An ignoring trap stays in a subshell; one with an action only
			// where the subshell set it.
			let trap = match state::record(cx.store, p, crate::bash::store::Key::Trap(key)) {
				Ok(Some(Record::Trap { action, .. })) if action.is_empty() => Some(true),
				Ok(Some(Record::Trap { .. })) if p.own_traps.has(key) => Some(false),
				Ok(_) => match exec::async_ignored(cx.store, p, Signal::Int, false) {
					Ok(ignored) => ignored.then_some(true),
					Err(err) => {
						self.k.fail(err);
						return;
					},
				},
				Err(err) => {
					self.k.fail(err);
					return;
				},
			};
			if let Err(err) = self.take(cx, i, i, Signal::Int, n, trap, false, Sender::Kernel) {
				self.k.fail(err);
				return;
			}
		}
	}

	/// Vproc `i` takes signal number `n`, `sig`. With a trap (`trap`:
	/// `Some(true)` an ignoring one), the trap of vproc `own` (`i`, or the
	/// zsh `( … )` the root runs in place of itself, [`Self::in_place_end`])
	/// is due ([`trapped`]); without one, what the shell does itself
	/// ([`untrapped::decide`]). `pass_on`: the signal was sent to more than
	/// the shell's own process, so what `i` runs gets it too; `sender`, who
	/// sent it: a vproc the kernel gave its process group's signal to
	/// ([`Sender::Group`]) dies of it leaving what it runs to the kernel's
	/// signal ([`Self::group_member_dies`]). One step for
	/// [`Self::deliver`] and [`Self::int_to_foreground`]: the job change of
	/// a stop or continue, if any.
	///
	/// # Errors
	///
	/// A store failure reading the held set, an option or the EXIT trap.
	#[expect(
		clippy::too_many_arguments,
		reason = "the signal, its trap, sender and reach, one step"
	)]
	fn take(
		&mut self,
		cx: &mut Cx<'_>,
		i: usize,
		own: usize,
		sig: Signal,
		n: u64,
		trap: Option<bool>,
		pass_on: bool,
		sender: Sender,
	) -> Result<Option<(Vpid, Option<Signal>)>, StoreError> {
		let platform = self.k.engine.config().platform;
		if let Some(ignored) = trap {
			if !ignored {
				trapped(&mut self.k, &mut self.procs[own], sig, platform);
			}
			return Ok(None);
		}
		// Without job control bash holds an `INT` while it waits for a job,
		// and while it reads a command substitution ([`Self::waits`]).
		let waits = self.waits(i, n);
		let decision = untrapped::decide(&mut self.k, cx, &mut self.procs[i], sig, waits)?;
		let status = sig.exit_status(platform);
		let root = self.procs[i].parent.is_none();
		let vpid = self.procs[i].vpid;
		match decision {
			untrapped::Untrapped::Handled | untrapped::Untrapped::Ignored => {},
			untrapped::Untrapped::ZshHupExit => {
				if pass_on {
					signal_lives(&mut self.procs[i], sig, false);
				}
				if root {
					self.release_foreground();
					self.end_in_place(cx, i, sig, status);
				}
				exec::zsh_hup_exit(&mut self.k, &mut self.procs[i], cx);
			},
			untrapped::Untrapped::Held(held) => {
				if pass_on {
					signal_lives(&mut self.procs[i], sig, false);
				}
				// The wait's end decides ([`end_held_sigint`]).
				self.k.set_int_note(vpid, Some(IntNote::Held(held)));
			},
			// bash `termsig_sighandler`: a terminating signal that comes while
			// the EXIT trap a first one began runs ends the shell at once, by
			// itself; obash had begun the trap again, and again.
			untrapped::Untrapped::BashExitTrapThenDie if exec::terminating(&self.procs[i]) => {
				if root {
					self.k.killed_by = Some(i32::from(sig.number(platform)));
					self.release_foreground();
					self.end_in_place(cx, i, sig, status);
					self.end(cx, i, sig, status, false);
				} else if sender == Sender::Group {
					self.group_member_dies(cx, i, sig, status);
				} else {
					self.kill(cx, i, sig, status);
				}
			},
			untrapped::Untrapped::BashExitTrapThenDie => {
				if pass_on {
					signal_lives(&mut self.procs[i], sig, true);
				}
				if root {
					self.k.killed_by = Some(i32::from(sig.number(platform)));
					self.release_foreground();
				} else {
					// bash's subshell kills itself with the signal once the trap
					// has run: its parent's reap reads a death by it, not by an
					// `INT` that began its end.
					self.k.dies_of(vpid, sig);
				}
				exec::bash_termsig(&mut self.k, &mut self.procs[i], cx, status);
			},
			untrapped::Untrapped::Default => match sig.default_action() {
				DefaultAction::Terminate if root => {
					// The root shell dies of the signal: a process host dies of it
					// too ([`Shell::killed_by`]), and leaves its foreground command
					// running, its own program too, as the kernel's signal to a
					// real shell does ([`Self::release_foreground`]); the zsh
					// `( … )` it runs in place of itself is its process, and dies
					// with it.
					self.k.killed_by = Some(i32::from(sig.number(platform)));
					self.release_foreground();
					self.end_in_place(cx, i, sig, status);
					self.end(cx, i, sig, status, false);
				},
				DefaultAction::Terminate if sender == Sender::Group => {
					self.group_member_dies(cx, i, sig, status);
				},
				DefaultAction::Terminate => self.kill(cx, i, sig, status),
				DefaultAction::Stop | DefaultAction::Continue => {
					let stop = sig.default_action() == DefaultAction::Stop;
					let p = &mut self.procs[i];
					let change = (p.stopped != stop).then_some((p.vpid, stop.then_some(sig)));
					set_stopped(p, stop);
					return Ok(change);
				},
				DefaultAction::Ignore => {},
			},
		}
		Ok(None)
	}

	/// The vproc at the end of the chain that the process of vproc `i` is:
	/// `i`, or the zsh `( … )` it runs in place of itself
	/// ([`proc::VprocZsh::in_place`]), and so on down.
	fn in_place_end(&self, mut i: usize) -> usize {
		while let Some(j) = self
			.procs
			.iter()
			.position(|q| q.parent == Some(self.procs[i].vpid) && q.in_place())
		{
			i = j;
		}
		i
	}

	/// Deliver virtual signal number `n` ([`control::Ctl::take_signals`]) to
	/// its target or its configured trap.
	fn deliver(&mut self, cx: &mut Cx<'_>, target: SigTarget, sig: Signal, n: u64) {
		let root = (self.procs[0].vpid, self.procs[0].mode);
		self
			.k
			.emit(cx, root, None, EventData::Signal { sig, target });
		let platform = self.k.engine.config().platform;
		let (target, sender) = match target {
			SigTarget::Group(v) => (SigTarget::Vpid(v), Sender::Kernel),
			SigTarget::Outside(v) => (SigTarget::Vpid(v), Sender::Process),
			SigTarget::Alone(v) => (SigTarget::Vpid(v), Sender::Alone),
			target => (target, Sender::Shell),
		};
		// A foreground job's processes are the shell's own children, with no
		// vproc of the job's: bash's `kill_pid` signals each one still alive
		// ([`proc::Job::foreground`]).
		let job_roots: Vec<Vpid> = match target {
			SigTarget::Job(id) => self
				.procs
				.iter()
				.flat_map(|p| p.jobs.iter())
				.find(|job| job.id == id)
				.map_or_else(
					|| {
						self
							.k
							.units
							.iter()
							.find_map(|(&v, unit)| (unit.job == id).then_some(v))
							.into_iter()
							.collect()
					},
					|job| match job.procs.as_deref() {
						Some(procs) if job.foreground => procs
							.list
							.iter()
							.filter(|p| p.state == proc::ProcState::Running)
							.map(|p| p.vpid)
							.collect(),
						_ => vec![job.vpid],
					},
				),
			_ => Vec::new(),
		};
		let unit = job_roots
			.iter()
			.find_map(|v| self.k.units.get(v).map(|u| u.token));
		let mut hits: Vec<usize> = (0..self.procs.len())
			.filter(|&i| match target {
				SigTarget::Vpid(v)
				| SigTarget::Group(v)
				| SigTarget::Outside(v)
				| SigTarget::Alone(v) => self.procs[i].vpid == v,
				SigTarget::All => true,
				SigTarget::Job(_) => unit.map_or_else(
					|| {
						job_roots
							.iter()
							.any(|&v| self.in_job(self.procs[i].vpid, v))
					},
					|token| self.procs[i].lineage.unit == Some(token),
				),
				SigTarget::Label(l) => l != 0 && self.procs[i].lineage.label == l,
				SigTarget::Tree(v) => self.in_job(self.procs[i].vpid, v),
			})
			.collect();
		// bash forks once for `( list ) &` (and `( list ) >file &`), and that
		// one process is the subshell: a signal sent to the pid of a vproc
		// that only waits for its `( … )` (the job vproc of `( list ) &`,
		// `$!`) reaches that subshell, as `kill %1` does, and through it the
		// `( … )` that is a subshell's whole body (`( ( … ) )`), which bash
		// runs in the same process, but not one after another command
		// (`( :; ( … ) )`), for which bash forks again. Each such waiter is
		// transparent to the signal below, so it ends with its subshell's
		// status.
		let mut waiters: Vec<Vpid> = Vec::new();
		if let SigTarget::Vpid(v) = target {
			let mut at = hits.iter().copied().find(|&i| self.procs[i].vpid == v);
			while let Some(child) = at.and_then(|i| self.paren_child(i)) {
				if let Some(i) = at {
					waiters.push(self.procs[i].vpid);
				}
				if !hits.contains(&child) {
					hits.push(child);
				}
				at = Some(child);
			}
		}
		// The kernel's `INT` reaches every process of the group: each bash
		// process of the foreground command has it too. One from another
		// process the host did not tell apart ([`SigTarget::Outside`]) may be
		// the group's or the shell's alone: it is taken as the group's
		// ([`Self::int_to_foreground`]). Who gets it is fixed before the root
		// takes it ([`Self::int_targets`]).
		let foreground = if matches!(sender, Sender::Kernel | Sender::Process)
			&& sig == Signal::Int
			&& target == SigTarget::Vpid(root.0)
			&& root.1.dialect() == crate::bash::ids::Dialect::Bash
			&& !self.k.root_left
		{
			match self.int_targets(cx, n) {
				Some(targets) => Some(targets),
				None => return,
			}
		} else {
			None
		};
		// A signal to the shell's process group reaches each process of it
		// (a terminal's; a `kill` of the group the host told apart; once the
		// root's process has ended, any that reaches the process running what
		// it left, [`Shell::leave`]): each vproc of the group beside the root
		// takes it by its own trap or default, what it runs having it from
		// the kernel ([`Self::group_members`]).
		let members = if target == SigTarget::Vpid(root.0)
			&& sig != Signal::Chld
			&& (sender == Sender::Kernel || (self.k.root_left && sender == Sender::Process))
		{
			self.group_members(foreground.is_some())
		} else {
			Vec::new()
		};
		for &v in &members {
			if let Some(i) = self.procs.iter().position(|p| p.vpid == v)
				&& !hits.contains(&i)
			{
				hits.push(i);
			}
		}
		if unit.is_none() {
			self.callout_trees(&mut hits);
		}
		let stand_ins = self.nested_stand_ins(&mut hits);
		// Vprocs this signal stopped or continued (job states follow).
		let mut changed: Vec<(Vpid, Option<Signal>)> = Vec::new();
		for &i in hits.iter().rev() {
			// The root's process has ended ([`Shell::leave`]): nothing of it
			// takes a signal.
			if self.k.root_left && i == 0 {
				continue;
			}
			let member = members.contains(&self.procs[i].vpid);
			// A signal to the shell is the process's: its trap is the one of
			// the zsh `( … )` the root runs in place of itself, if it does
			// ([`Self::in_place_end`]), which runs it.
			let own = if target == SigTarget::Vpid(root.0) && sig != Signal::Chld {
				self.in_place_end(i)
			} else {
				i
			};
			let trap = if matches!(sig, Signal::Kill | Signal::Stop) {
				None
			} else {
				let key = crate::bash::store::TrapKey::Signal(sig);
				let p = &self.procs[own];
				let recorded = match state::record(cx.store, p, crate::bash::store::Key::Trap(key)) {
					Ok(Some(Record::Trap { action, .. })) => Ok(Some(action.is_empty())),
					Ok(_) => Ok(None),
					Err(err) => Err(err),
				};
				// zsh: a `TRAPNAL` function is the trap (`ZSIG_FUNC`).
				let found = recorded.and_then(|trap| match trap {
					None if p.mode.dialect() == crate::bash::ids::Dialect::Zsh => {
						builtins::trap::find_func_trap(cx.store, p, key, platform, |_, _| false)
					},
					trap => Ok(trap),
				});
				// bash: an asynchronous command ignores `INT` and `QUIT` sent
				// to it while it has no trap for them ([`exec::async_ignored`]).
				let found = found.and_then(|trap| match trap {
					None if matches!(sig, Signal::Int | Signal::Quit) => {
						exec::async_ignored(cx.store, p, sig, false)
							.map(|ignored| ignored.then_some(true))
					},
					trap => Ok(trap),
				});
				match found {
					Ok(trap) => trap,
					Err(err) => {
						self.k.fail(err);
						return;
					},
				}
			};
			// The program the root runs in place of the shell (`exec`, or a
			// command the real shell runs without a fork, in the root or in a
			// zsh `( … )` it runs in place) is the real shell's process: a
			// signal sent to the shell is the program's (one the shell ignores
			// the program inherits ignored), and the shell ends as the program
			// does. `CHLD` comes from the engine's children.
			if target == SigTarget::Vpid(root.0)
				&& !member
				&& sig != Signal::Chld
				&& trap != Some(true)
				&& forward_to_program(&mut self.k, &mut self.procs[own], sig, sender != Sender::Kernel)
			{
				continue;
			}
			let terminating = trap.is_none() && sig.default_action() == DefaultAction::Terminate;
			// A member of the group: what it runs had the signal from the
			// kernel, the engine's own tasks excepted. One that is just its
			// program, or waits only for children the signal reaches, ends
			// as they do.
			if member {
				if terminating && transparent(&self.procs[i], true).is_some() {
					continue;
				}
				if !terminating {
					signal_tasks(&mut self.procs[i], sig);
				}
			}
			// A signal to the shell PID does not also target its foreground child.
			// A terminating child is signaled once by `kill`, not here and there.
			if target != SigTarget::Vpid(root.0) && !terminating {
				signal_lives(&mut self.procs[i], sig, false);
			}
			// A vproc that is just its program (bash would have `exec`'d it:
			// `cmd &`, a pipeline stage, `( cmd )`, `exec cmd`) or just waits
			// for children the signal reaches too (the job vproc of `a | b &`)
			// does not die by itself: the program gets the signal and may trap
			// it, and the vproc ends with the program's real status, once it
			// has exited (`wait` returns then, not before).
			if terminating && target != SigTarget::Vpid(root.0) {
				// A vproc that stands for its nested shell does not die by
				// itself either: the shell got the signal (it is a hit of a
				// higher index, handled before) and, when it lives on (a
				// trap, an ignored signal), ends the vproc with its own
				// status. One the signal ended takes the vproc with it.
				if stand_ins
					.iter()
					.any(|&(at, shell)| at == i && self.procs.iter().any(|p| p.vpid == shell))
				{
					let p = &mut self.procs[i];
					if p.stopped {
						set_stopped(p, false);
						changed.push((p.vpid, None));
					}
					continue;
				}
				let reaches_children =
					!matches!(target, SigTarget::Vpid(_)) || waiters.contains(&self.procs[i].vpid);
				if let Some(lone) = transparent(&self.procs[i], reaches_children) {
					let p = &mut self.procs[i];
					let stopped = p.stopped;
					if lone {
						for frame in &mut p.frames {
							if let Some(Live::Ext(ext)) = frame.scratch.as_mut().map(|sc| &mut sc.live) {
								let _ = ext.signal(sig);
							}
						}
					}
					if stopped {
						// Continued so the program can act on the signal (bash
						// `kill_pid` continues a stopped job it signals).
						set_stopped(p, false);
						changed.push((p.vpid, None));
					}
					continue;
				}
			}
			// The line editor of the interactive shell: `SIGINT` abandons the
			// line being read, `SIGWINCH` makes it redisplay.
			if self.procs[i].parent.is_none() && zle::signal(&mut self.procs[i], sig, trap.is_some()) {
				continue;
			}
			// A signal sent to more than the shell reaches what it runs too;
			// the shell does not wait for that to end.
			let sender = if member { Sender::Group } else { sender };
			match self.take(cx, i, own, sig, n, trap, target != SigTarget::Vpid(root.0), sender) {
				Ok(Some(change)) => changed.push(change),
				Ok(None) => {},
				Err(err) => {
					self.k.fail(err);
					return;
				},
			}
		}
		if let Some(targets) = foreground {
			self.int_to_foreground(cx, n, targets);
		}
		for (vpid, stop) in changed {
			self.job_changed(cx, vpid, stop);
		}
	}

	fn set_paused(&mut self, cx: &mut Cx<'_>, on: bool) {
		self.k.paused = on;
		for p in &mut self.procs {
			pause_handles(p, on);
		}
		let root = (self.procs[0].vpid, self.procs[0].mode);
		let data = if on {
			EventData::Stopped { job: None }
		} else {
			EventData::Continued { job: None }
		};
		self.k.emit(cx, root, None, data);
	}

	/// Abandon every script after a store failure.
	fn fail_all(&mut self, cx: &mut Cx<'_>, err: &StoreError) {
		let root = (self.procs[0].vpid, self.procs[0].mode);
		let message = BString::from(format!("{}: {err}", Diag::StoreFailed));
		self.k.emit(cx, root, None, EventData::Diag {
			code:    Diag::StoreFailed.code(),
			message: BStr::new(&message),
		});
		for i in (0..self.procs.len()).rev() {
			self.kill(cx, i, Signal::Term, 1);
		}
	}

	/// `vpid`'s command ended early (a cancel, a kill, a store failure): a
	/// builtin of it parked on its take-in will not run again to use the
	/// answer, so its ask and its answer go. Kept, either would hold every
	/// later signal trap of the vproc for good ([`Kernel::asking`]).
	fn drop_take_in(&mut self, vpid: Vpid) {
		self.k.exits_asked.retain(|&v| v != vpid);
		self.k.exits_taken.retain(|&v| v != vpid);
		self.taking_in.retain(|t| t.asker != vpid);
	}

	/// Whether a vproc carrying lineage label `label` still exists (running,
	/// or submitted and not adopted yet): the label's tree has not ended.
	pub fn label_live(&self, label: u32) -> bool {
		label != 0
			&& self
				.procs
				.iter()
				.chain(&self.k.spawned)
				.any(|p| p.lineage.label == label)
	}

	pub(crate) fn unit_live(&self, token: JobToken) -> bool {
		self.k.units.values().any(|u| u.token == token)
	}

	/// Take over everything this run started, before its process shell stops:
	/// hand out the running programs, so that cancellation unwinding their
	/// frames does not arm the spawner's independent TERM-to-KILL timer, and
	/// attach the `nohup` trees, which have no shell left to outlive.
	pub(crate) fn take_run_externals(&mut self, run: RunId) -> Vec<Box<dyn ExtProc>> {
		let mut programs = Vec::new();
		for p in &mut self.procs {
			if p.lineage.run() != run || p.lineage.unit.is_some() {
				continue;
			}
			if p.lineage.detached {
				let attached = crate::bash::Lineage { detached: false, ..*p.lineage };
				p.lineage.set(attached, run);
			}
			for scratch in p.frames.iter_mut().filter_map(|f| f.scratch.as_mut()) {
				match std::mem::take(&mut scratch.live) {
					Live::Ext(mut child) => {
						child.take_custody();
						programs.push(child);
					},
					other => scratch.live = other,
				}
			}
		}
		programs
	}

	/// A queued root result can precede the cancel request or a nested
	/// shell finishing its TERM or EXIT trap. Detached trees outlive it.
	pub(crate) fn cancellation_pending(&self, run: RunId) -> bool {
		self.k.ctl.word() & CANCEL != 0
			|| self
				.procs
				.iter()
				.any(|p| p.trap_frames != 0 && p.lineage.run() == run && !p.lineage.detached)
	}

	/// Signal one tracked command, even when it has been disowned.
	pub fn cancel_unit(
		&mut self,
		_store: &mut dyn StateStore,
		token: JobToken,
		sig: Signal,
	) -> bool {
		if !self.unit_live(token) {
			return false;
		}
		let mut targets = vec![token];
		let mut at = 0;
		while at < targets.len() {
			let parent = targets[at];
			targets.extend(
				self
					.k
					.units
					.values()
					.filter(|u| u.parent == Some(parent))
					.map(|u| u.token),
			);
			self.signal_unit(parent, sig);
			at += 1;
		}
		true
	}

	/// Signal one unit only. Session control queues each nested unit with its
	/// own KILL deadline, so escalation survives a parent's earlier exit.
	pub(crate) fn signal_unit(&mut self, token: JobToken, sig: Signal) -> bool {
		let Some(job) = self
			.k
			.units
			.values()
			.find(|u| u.token == token)
			.map(|u| u.job)
		else {
			return false;
		};
		for p in self
			.procs
			.iter_mut()
			.chain(&mut self.k.spawned)
			.filter(|p| p.lineage.unit == Some(token))
		{
			for frame in &mut p.frames {
				if let Some(Live::Ext(ext)) = frame.scratch.as_mut().map(|s| &mut s.live) {
					ext.take_custody();
				}
			}
		}
		self.control().signal(SigTarget::Job(job), sig);
		true
	}

	/// Whether root run `run` (a [`VprocSel::Root`] script) ended through
	/// `exit` or `set -e` rather than by reaching its end: a host that runs
	/// one command as several root scripts stops after such a one, as bash
	/// would have left the command there. Known for the last such run only;
	/// ask right after its [`Step::Done`].
	pub fn ended_by_exit(&self, run: RunId) -> bool {
		self.k.exited == Some(run)
	}

	/// A host that captures each command's output on its own (the
	/// persistent tool session) starts a command, on an idle shell, before
	/// it submits the command's first root script: the root's jobs now are
	/// earlier commands' work, and none of them gives a notice in this
	/// command's output, its later root scripts' included (a command run as
	/// several root scripts, [`Self::ended_by_exit`]). The command's own
	/// jobs keep their notices ([`Kernel::earlier_cmd_jobs`]). A cancel of
	/// the command, in any of its root scripts, ends the jobs any of them
	/// started and spares the earlier commands' ([`Kernel::marks_commands`]).
	pub fn start_command(&mut self) {
		self.k.marks_commands = true;
		self.k.earlier_cmd_jobs.clear();
		if let Some(root) = self.procs.first() {
			self
				.k
				.earlier_cmd_jobs
				.extend(root.jobs.iter().map(|job| job.vpid));
		}
	}

	/// The signal that killed an external replacing `run`, if any. Ask
	/// immediately after its [`Step::Done`]; ordinary `exit 128+n` is not
	/// a signal death.
	pub fn exec_signal(&self, run: RunId) -> Option<i32> {
		self
			.k
			.reported_signal
			.filter(|(id, _)| *id == run)
			.map(|(_, signal)| signal)
	}

	/// Resource usage of the externals submitted subshell `run` waited for,
	/// itself or through the subshells and pipeline stages it ran
	/// ([`crate::bash::ProcUsage`]); `None` when it ran none, or for a root
	/// run. Ask immediately after its [`Step::Done`].
	pub fn run_usage(&self, run: RunId) -> Option<crate::bash::host::ProcUsage> {
		self
			.k
			.reported_usage
			.filter(|(id, _)| *id == run)
			.map(|(_, usage)| usage)
	}

	/// The signal the root shell took the default action of (`kill -TERM
	/// $$` without a trap), ending its scripts: a process host dies of it
	/// too, as zsh and bash do, so that its parent sees `WIFSIGNALED`.
	/// Ordinary `exit 128+n` is not a signal death.
	pub const fn killed_by(&self) -> Option<i32> {
		self.k.killed_by
	}

	/// The root's process has ended: its last script was reported done
	/// ([`Step::Done`]), or it died of a signal ([`Self::killed_by`]). What
	/// a real shell leaves running when it ends goes on without it: its
	/// background jobs and process substitutions, and after a signal it sent
	/// itself (`kill $$`) the command it ran, whose stages, subshells and
	/// substitutions are the real shell's children. A process host steps the
	/// shell on until [`Self::outlived`] is `false`, then ends its process.
	/// From now on the root reaps nothing and takes no signal, as a shell
	/// that is gone.
	pub fn leave(&mut self) {
		self.k.root_left = true;
	}

	/// Whether in-engine work the root left running goes on after
	/// [`Self::leave`]: a vproc with code, or output to settle, stopped or
	/// not (a stopped job goes on once continued, as the real shell's
	/// stopped child does). One that is just its program goes first, when
	/// nothing above it but vprocs that only wait for their own `( … )` or
	/// stages is left to read its end: the program runs on as its own process,
	/// as the real shell's child it stands for does. Not a program whose
	/// descriptors this process pumps to or from an engine object: what the
	/// pumps hold would be lost with them. A handoff takes such a program on
	/// ([`Self::hand_over`]) once all its input is in its pipe.
	pub fn outlived(&mut self, cx: &mut Cx<'_>) -> bool {
		while let Some(i) = (1..self.procs.len()).find(|&i| self.let_go(i)) {
			exec::release_externals(&mut self.procs[i]);
			self.end_with(cx, i, None, 0, false);
		}
		self.procs.iter().any(|p| p.has_work() && !p.stopped)
	}

	/// Whether a vproc started since the last step has not had its first
	/// turn yet, and could have it now: not stopped, not blocked. A real
	/// shell's forked child runs beside the shell from the fork on; a host
	/// that moves the work to another process ([`Self::hand_over`]) gives
	/// each such vproc its turn first, so its own redirections are made in
	/// this process, as the child made them at once.
	pub fn has_fresh(&self) -> bool {
		self
			.procs
			.iter()
			.any(|p| self.fresh.contains(&p.vpid) && p.has_work() && !p.stopped && p.blocked.is_none())
	}

	/// Whether a vproc waits for a program a fork's process was asked to
	/// start ([`Live::Sent`]): the program may run already,
	/// so the start is neither dropped nor imaged. A host that moves the
	/// work to another process ([`Self::hand_over`]) lets each such start
	/// be answered first.
	pub fn starts_in_flight(&self) -> bool {
		self.procs.iter().any(|p| {
			p.frames.iter().any(|f| {
				f.scratch
					.as_ref()
					.is_some_and(|sc| matches!(sc.live, Live::Sent(_)))
			})
		})
	}

	/// Whether, beside the live root, a vproc runs shell code of its own:
	/// not one that is just its program or only waits for its `( … )` or
	/// stages ([`transparent`]), nor a zsh `( … )` run in place of its
	/// parent. A signal sent to the shell's process group reaches what such
	/// a vproc stands for, and the host tells such a signal from one sent to
	/// the shell's pid while one runs ([`SigTarget::Alone`]).
	pub fn signal_work(&self) -> bool {
		!self.k.root_left
			&& self
				.procs
				.iter()
				.skip(1)
				.any(|p| !p.in_place() && transparent(p, false).is_none())
	}

	/// Whether vproc `i` is just its program ([`transparent`]) and nothing
	/// of the engine is left to read its end ([`Self::outlived`]): each
	/// vproc above it, up to the root or one already gone, only waits for
	/// its own `( … )` or stages. And no pump of this process carries its
	/// bytes ([`command::io_through_here`]).
	fn let_go(&self, i: usize) -> bool {
		if transparent(&self.procs[i], false) != Some(true)
			|| command::io_through_here(&self.k, &self.procs[i])
		{
			return false;
		}
		let root = self.procs[0].vpid;
		let mut parent = self.procs[i].parent;
		while let Some(v) = parent {
			if v == root {
				return true;
			}
			let Some(p) = self.procs.iter().find(|p| p.vpid == v) else {
				return true;
			};
			if p.parent.is_none() || transparent(p, true).is_none() {
				return false;
			}
			parent = p.parent;
		}
		false
	}

	/// `Ready` once every chunk the shell's writers handed to a host file
	/// is out of this process ([`crate::bash::File::poll_settle`]: a writer
	/// thread takes a chunk at once and writes it later). A process that
	/// continues the shell from an image ([`Self::hand_over`]) writes what
	/// is still queued, after them.
	pub fn poll_settled(&self, cx: &mut std::task::Context<'_>) -> std::task::Poll<()> {
		let handed = |w: &PendingWrite| w.handed.file.clone();
		let mut pending = false;
		for p in &self.procs {
			let scratch_writes = p
				.frames
				.iter()
				.filter_map(|f| f.scratch.as_ref()?.exec.as_ref())
				.flat_map(|e| &e.writes);
			let held = p.out.iter().chain(scratch_writes).filter_map(handed);
			for h in p.fds.iter().map(|(_, h)| h.clone()).chain(held) {
				pending |= h.poll_settle(cx).is_pending();
			}
		}
		if pending {
			std::task::Poll::Pending
		} else {
			std::task::Poll::Ready(())
		}
	}

	/// The `exec` the system refused, replacing `run`, if `run` was
	/// submitted with [`Script::too_long_to_host`] (a line too long) or
	/// [`Script::refusals_to_host`] (any refusal). Ask immediately after its
	/// [`Step::Done`].
	pub fn exec_refusal(&self, run: RunId) -> Option<ExecRefusal> {
		self
			.k
			.reported_refusal
			.filter(|(id, _)| *id == run)
			.map(|(_, refusal)| refusal)
	}

	/// Number of the root's background jobs that still wait for a running
	/// external process, or for the host to finish starting one (`/bin/sleep
	/// 9 &`, a pipeline stage), or that run a nested shell (`sh -c 'sleep 9'
	/// &`: the child shell stands for the process it would be); other jobs
	/// that only run in-engine work (a builtin `sleep`, a loop) are not
	/// counted. A host keeping a shell alive for its externals asks this
	/// between scripts.
	pub fn live_external_jobs(&self, store: &mut dyn StateStore) -> usize {
		let Some(root) = self.procs.first() else {
			return 0;
		};
		root
			.jobs
			.iter()
			.filter(|job| {
				self.procs.iter().any(|p| {
					self.in_job(p.vpid, job.vpid)
						&& (p.frames.iter().any(|f| {
							f.scratch.as_ref().is_some_and(|sc| {
								matches!(sc.live, Live::Ext(_) | Live::Spawn(_) | Live::Sent(_))
							})
						}) || nested::is_nested_root(store, p))
				})
			})
			.count()
	}

	/// Answer a [`Step::Call`]. Unknown ids (cancelled scripts) are ignored.
	pub fn complete(&mut self, call: CallId, outcome: CallOutcome) {
		if self.awaiting(call).is_some() {
			self.k.results.insert(call, outcome);
			self.k.ctl.notify();
		}
	}

	/// Index of the vproc whose `Exec` awaits `call`.
	fn awaiting(&self, call: CallId) -> Option<usize> {
		self.procs.iter().position(|p| {
			p.frames.iter().any(|f| {
				f.scratch
					.as_ref()
					.and_then(|s| s.exec.as_ref())
					.is_some_and(|e| e.waiting == Some(proc::Awaited::Call(call)))
			})
		})
	}

	/// The engine waker. Hosts poll every [`Task`](crate::bash::Task),
	/// [`ExtProc`](crate::bash::ExtProc), [`FsPending`](crate::bash::FsPending)
	/// and [`File`] they hand the engine with a `Context` built from it; the
	/// engine already does so itself. Waking it makes
	/// [`ControlHandle::poll_runnable`] ready.
	pub fn wake(&self) -> Waker {
		self.k.waker.clone()
	}

	/// Thread-safe control handle.
	pub fn control(&self) -> ControlHandle {
		ControlHandle(Arc::clone(&self.k.ctl))
	}

	/// Select the emitted event kinds for a new observer generation.
	/// Units are announced again only when parsed or executed, even when
	/// the mask is unchanged; cached functions are never read ahead.
	pub fn set_event_mask(&mut self, mask: EventMask) {
		self.k.mask = mask;
		self.k.announced.clear();
	}

	/// The current event mask.
	pub const fn event_mask(&self) -> EventMask {
		self.k.mask
	}
}

/// The function name an exported-function environment entry names, spelled
/// `BASH_FUNC_name%%` or `BASH_FUNC_name()`.
pub(crate) fn exported_function_name(name: &[u8]) -> Option<&[u8]> {
	let rest = name.strip_prefix(b"BASH_FUNC_")?;
	rest
		.strip_suffix(b"%%")
		.or_else(|| rest.strip_suffix(b"()"))
}

/// Whether `name` is the bash 4.2 `BASH_FUNC_func()` spelling of a function
/// `env` also exports as `BASH_FUNC_func%%`: the `%%` entry wins whatever the
/// order. Only legacy entries scan `env`, and they are rare.
pub(crate) fn shadowed_legacy_export(env: &[(BString, BString)], name: &[u8], func: &[u8]) -> bool {
	name.ends_with(b"()")
		&& env
			.iter()
			.any(|(other, _)| other.ends_with(b"%%") && exported_function_name(other) == Some(func))
}

/// Define a function exported through the environment (`BASH_FUNC_f%%` or
/// the bash 4.2 `BASH_FUNC_f()` spelling).
fn import_function(k: &mut Kernel, store: &mut dyn StateStore, name: &[u8], value: &[u8]) {
	if let Some(rec) = imported_function(k, name, value) {
		if let Record::Func { unit, .. } = &rec
			&& let Some(unit) = k.engine.cached(unit)
		{
			k.persist_unit(store, &unit);
		}
		k.root
			.set_record(store, KeyBuf::Func(BString::from(name)), Some(rec));
	}
}

/// The function a `BASH_FUNC_name%%` or `BASH_FUNC_name()` environment entry
/// defines (`None` when the text is not exactly that function), for a new
/// shell's state ([`Shell::create`], the in-engine nested shell).
pub fn imported_function(k: &Kernel, name: &[u8], value: &[u8]) -> Option<Record> {
	if !value.starts_with(b"() {") {
		return None;
	}
	let mut src = Vec::with_capacity(name.len() + value.len() + 1);
	src.extend_from_slice(name);
	src.push(b' ');
	src.extend_from_slice(value);
	// bash `SEVAL_FUNCDEF`: the text must define exactly the function named.
	// Exported functions are bash text, whatever the shell's mode.
	let func = ir::function_from_source(&src, ModeId::Bash, crate::bash::syntax::Features::NONE)
		.filter(|f| f.name.as_slice() == name)?;
	let source = ir::FuncText::of(&func);
	let unit = k.engine.intern(Arc::unwrap_or_clone(func.body));
	Some(Record::Func {
		mode: ModeId::Bash,
		sticky: None,
		source,
		unit: unit.id,
		attrs: Attrs::EXPORT,
		// bash's `make_function_def` before the shell is initialized.
		file: BString::from("environment"),
	})
}

/// A child of `p` finished: if `p` traps `SIGCHLD`, it owes one more run of
/// the trap (bash's `waitchld` counts the children it reaped and runs the
/// trap that many times). Called by the scheduler for child vprocs, for each
/// process of one of `p`'s pipeline jobs as the job's vproc reaps it
/// ([`Shell::reaped`]), and by `Exec` for externals `p` ran itself. `job`
/// is the background job whose whole command ended, if that is what ended:
/// zsh (`update_job`) runs the trap (a `trap` action or the `TRAPCHLD`
/// function) only for background jobs, one run per job
/// ([`proc::VprocZsh::chld_jobs`]).
///
/// A child that ends while the `CHLD` trap runs:
/// - bash, in the trap a `wait` started (`run_sigchld_trap` from `waitchld`,
///   [`proc::FrameFlags::frozen`]), which runs with `SIGCHLD` blocked: it stays
///   unreaped until the next wait for a child. If the trap makes that wait (a
///   program, a subshell, a `$( )`, `wait`, [`Vproc::waits_for_a_child_from`],
///   [`trap_waited`]), its runs, and those of every child that ended before,
///   are dropped (`run_pending_traps` finds the trap's slot busy and warns `bad
///   value in trap_list[17]`); else `wait` reaps it once the trap is over,
///   which owes its run then ([`proc::ScriptKind::Trap`]'s `chld_deferred`).
///   That wait takes one zombie per `waitpid(-1)` until it has its own child,
///   in the kernel's order: Linux returns the oldest first, so every child that
///   ended goes first. XNU returns the newest first (`pinsertchild` puts a new
///   child at the head of `p_children`, and `wait4` walks it from there): on
///   macOS a `$( )` whose child kept its output open to its end, which bash
///   reads to its end before it waits, finds that child ended, takes it alone,
///   and the others stay unreaped (their runs owed); a child that ends while
///   bash still reads that output stays unreaped too.
/// - bash, in the trap the check between commands started (`run_pending_traps`,
///   `SIG_INPROGRESS`): every run is kept, its own children's too, until the
///   next check a caught signal starts once the trap is over
///   ([`proc::VprocRare::chld_held`], [`release_held_chld`]).
/// - zsh 5.9 marks the signal ignored while its trap runs (`dotrapargs`): none,
///   but for a job that ends while the trap's write waits
///   ([`Vproc::held_write`]): zsh holds `SIGCHLD` across a builtin's write, and
///   takes it once the trap is over if the write was its last command (the run
///   is owed then), or as its next command starts (none).
///
/// `forked` is a command `p` ran in the foreground that failed to run: bash
/// forked for it, and its `wait_for` reaps that child at once, so in the
/// trap a `wait` started it is a wait the trap makes, as a program's is,
/// though no frame of `p` waits for it ([`Vproc::waits_for_a_child_from`]).
///
/// `process_signals`'
/// `a_chld_trap_runs_again_for_children_that_end_while_it_runs`,
/// `bash_runs_the_chld_trap_for_a_command_that_fails_to_run`
/// and `bash_runs_chld_traps_for_jobs_keeps_bang_and_ignores_quit_after_trap_reset`
/// hold these.
pub fn owe_chld(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	p: &mut Vproc,
	job: Option<Vpid>,
	child: Option<Vpid>,
	forked: bool,
) {
	let zsh = p.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	if zsh && job.is_none() {
		return;
	}
	let key = crate::bash::store::Key::Trap(crate::bash::store::TrapKey::Signal(Signal::Chld));
	let trapped = match state::record(cx.store, p, key) {
		Ok(Some(Record::Trap { action, .. })) => !action.is_empty(),
		Ok(None) if zsh => matches!(
			state::record(cx.store, p, crate::bash::store::Key::Func(bstr::BStr::new(b"TRAPCHLD"))),
			Ok(Some(Record::Func { .. }))
		),
		Ok(_) => false,
		Err(err) => {
			k.fail(err);
			false
		},
	};
	if !trapped {
		return;
	}
	if let Some(t) = p.chld_trap() {
		let waits = !zsh && (forked || p.waits_for_a_child_from(t));
		// macOS: the trap's `$( )` whose output is still open, and its child.
		let read_on = (k.engine.config().platform == crate::bash::Platform::MacOs)
			.then(|| p.substitution_read_from(t))
			.flatten();
		let held_write = p.held_write;
		let frozen = p.frames[t].flags.frozen();
		let FrameKind::Script { what: ScriptKind::Trap { chld_deferred, .. }, .. } =
			&mut p.frames[t].kind
		else {
			return;
		};
		if zsh {
			if !held_write {
				return;
			}
			*chld_deferred = chld_deferred.saturating_add(1);
			p.zsh_state().chld_jobs.extend(job);
		} else if !frozen {
			p.rare_mut().chld_held += 1;
		} else if waits && read_on.is_none() {
			// The wait reaps every child that has ended: no job is left
			// unreaped for a later `wait` to reap ([`trap_waits`]).
			*chld_deferred = 0;
			if p.rare.is_some() {
				p.rare_mut().chld_unreaped.clear();
			}
		} else if waits && read_on == child {
			// Its own child, reaped alone: its run is dropped, the others'
			// stay owed.
		} else {
			*chld_deferred = chld_deferred.saturating_add(1);
			if let Some(v) = child.or(job) {
				p.rare_mut().chld_unreaped.push(v);
			}
		}
		return;
	}
	p.jobs.chld += 1;
	release_held_chld(p);
	p.pending_traps = p.pending_traps.with(Signal::Chld);
	if zsh {
		p.zsh_state().chld_jobs.extend(job);
	}
	if !p.waiting_foreground() {
		p.blocked = None;
	}
	// bash in posix mode queues the trap and ends a `wait` it is in,
	// with 128 + `SIGCHLD` (`jobs.c:4240-4250`); the trap runs after.
	if !zsh && state::option(&mut k.root, cx.store, p, OptId::Posix).unwrap_or(false) {
		interrupt_wait(p, Signal::Chld.exit_status(k.engine.config().platform));
	}
}

/// bash: a caught signal came to `p` outside its `CHLD` trap, which starts
/// a check of the traps: the runs a trap the check between commands
/// started kept ([`proc::VprocRare::chld_held`]) are due with it.
pub fn release_held_chld(p: &mut Vproc) {
	let held = p.chld_held();
	if held > 0 && p.chld_trap().is_none() {
		p.set_chld_held(0);
		p.jobs.chld += held;
		p.pending_traps = p.pending_traps.with(Signal::Chld);
	}
}

/// bash: `p` finished a wait for any or all of its jobs (its `wait`
/// builtin): in the `CHLD` trap a `wait` started, that wait reaped the
/// children that ended while the trap ran, whose runs are dropped
/// ([`owe_chld`]).
pub fn trap_waited(p: &mut Vproc) {
	if p.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		return;
	}
	if let Some(t) = p.chld_trap()
		&& p.frames[t].flags.frozen()
		&& let FrameKind::Script { what: ScriptKind::Trap { chld_deferred, .. }, .. } =
			&mut p.frames[t].kind
	{
		*chld_deferred = 0;
		if p.rare.is_some() {
			p.rare_mut().chld_unreaped.clear();
		}
	}
}

/// bash: `p` starts a `wait` for the jobs `targets` (`wait PID`, `wait
/// %N`), one after another. bash's `wait_for` calls `waitchld`, which reaps
/// a child that has ended, only for a job it thinks running: one still
/// running, or one that ended while the `CHLD` trap a `wait` started ran,
/// which bash left unreaped ([`proc::VprocRare::chld_unreaped`]). In that
/// trap the runs of the children such a wait reaps are dropped. For a job
/// still running it reaps every child that has ended ([`trap_waited`]);
/// for one that ended unreaped, one zombie per `waitpid(-1)` until it has
/// that job, the older first ([`reap_through`]); for one that ended before
/// the trap, none, and the runs stay owed.
pub fn trap_waits(p: &mut Vproc, targets: &[Vpid]) {
	for &v in targets {
		if p
			.jobs
			.by_vpid(v)
			.is_some_and(|j| j.state == proc::JobState::Running)
		{
			trap_waited(p);
		} else if p.rare().chld_unreaped.contains(&v) {
			reap_through(p, v);
		}
	}
}

/// bash, in the `CHLD` trap a `wait` started: `wait` for `v`, a child that
/// ended unreaped, takes one zombie per `waitpid(-1)` until it has `v`.
/// Linux returns the oldest child first (`copy_process` adds a child at the
/// tail of the parent's list, `do_wait` walks it from the head), so the
/// wait takes the children forked before `v`. Vpids count up as the shell
/// forks, so they give that order. On macOS bash 5.3.20 takes them in
/// either order (200 runs each of a wait for the older and for the newer of
/// two zombies: each output in both, platform checks run 50075179555), so
/// the one order serves there too. The runs of the children taken are
/// dropped; the others stay owed ([`owe_chld`]).
fn reap_through(p: &mut Vproc, v: Vpid) {
	let Some(t) = p.chld_trap() else {
		return;
	};
	let unreaped = &mut p.rare_mut().chld_unreaped;
	let before = unreaped.len();
	unreaped.retain(|&u| u > v);
	let taken = u16::try_from(before - unreaped.len()).unwrap_or(u16::MAX);
	if p.frames[t].flags.frozen()
		&& let FrameKind::Script { what: ScriptKind::Trap { chld_deferred, .. }, .. } =
			&mut p.frames[t].kind
	{
		*chld_deferred = chld_deferred.saturating_sub(taken);
	}
}

/// zsh: `p` starts a command: one in its `CHLD` trap after the write zsh
/// held `SIGCHLD` across takes the signal there, in the trap, which drops
/// the runs of the jobs that ended during the write ([`owe_chld`]).
pub fn trap_goes_on(p: &mut Vproc) {
	let Some(t) = p.chld_trap() else {
		return;
	};
	let FrameKind::Script { what: ScriptKind::Trap { chld_deferred, .. }, .. } =
		&mut p.frames[t].kind
	else {
		return;
	};
	let dropped = usize::from(std::mem::take(chld_deferred));
	if dropped > 0 {
		let jobs = &mut p.zsh_state().chld_jobs;
		jobs.truncate(jobs.len().saturating_sub(dropped));
	}
}

/// End a `wait` builtin that `p` is in with `status` (a trapped signal
/// arrived): its `Exec` completes at once, keeping the jobs it waited for.
fn interrupt_wait(p: &mut Vproc, status: i32) {
	for frame in &mut p.frames {
		let Some(e) = frame.scratch.as_mut().and_then(|sc| sc.exec.as_mut()) else {
			continue;
		};
		let waiting = matches!(
			e.waiting,
			Some(
				proc::Awaited::Jobs { .. }
					| proc::Awaited::AllJobs { .. }
					| proc::Awaited::AnyJob { .. }
			)
		);
		if waiting && e.target == Some(proc::Target::Intrinsic(crate::bash::ids::IntrinsicId::Wait)) {
			e.waiting = Some(proc::Awaited::Jobs { force: true });
			e.wait_for.clear();
			e.wait_into = None;
			e.status = status;
		}
	}
}

/// A signal reaches vproc `p`, whose trap for it has an action (bash
/// `trap_handler`): the trap is due, at once unless `p` waits for its
/// foreground command (bash runs it once the command has ended), and a
/// `wait` builtin `p` is in ends with 128 + the signal's number (then the
/// trap runs); `SIGCHLD` ends none.
fn trapped(k: &mut Kernel, p: &mut Vproc, sig: Signal, platform: crate::bash::ids::Platform) {
	p.pending_traps = p.pending_traps.with(sig);
	release_held_chld(p);
	// bash's `wait_for` runs the `INT` trap itself, the job list frozen,
	// once the forked foreground command it waits for has ended.
	if sig == Signal::Int && p.waiting_for_a_fork() && !k.frozen_ints.contains(&p.vpid) {
		k.frozen_ints.push(p.vpid);
	}
	if !p.waiting_foreground() {
		p.blocked = None;
	}
	if sig != Signal::Chld {
		interrupt_wait(p, sig.exit_status(platform));
	}
}

/// Who sent a signal `Shell::deliver` gives.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Sender {
	/// The shell: `kill`, a job's or the engine's own signal.
	Shell,
	/// The kernel, to the root's OS process group ([`SigTarget::Group`]): a
	/// terminal's `INT`, `QUIT` or hangup `HUP`. A program the root runs in
	/// place of itself, in that group too, has it already.
	Kernel,
	/// Another process ([`SigTarget::Outside`], `SI_USER`): to the shell's
	/// pid alone or to its process group, which the host did not tell
	/// apart.
	Process,
	/// Another process, to the shell's pid alone ([`SigTarget::Alone`]):
	/// what the shell runs does not get it.
	Alone,
	/// The kernel, to the shell's process group, as a vproc of that group
	/// beside the root takes it ([`Shell::group_members`]): what the vproc
	/// runs has it already.
	Group,
}

/// bash's `INT` as a vproc has it ([`Kernel::int_notes`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IntNote {
	/// Noted while it waits ([`HeldInt`]), to act on once the wait ends
	/// ([`end_held_sigint`]).
	Held(HeldInt),
	/// Its wait began ([`wait_starts`]) once the signals up to this number
	/// were queued ([`control::Ctl::signals_queued`]): one of them came while
	/// it ran shell code ([`Shell::waits`]), and did not reach the vprocs
	/// it made then.
	WaitFrom(u64),
}

/// An `INT` a bash vproc noted ([`IntNote::Held`]), and what it does once
/// what it waits for has ended ([`end_held_sigint`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeldInt {
	/// While it waited, without job control, for its foreground job (bash
	/// `wait_for`'s `wait_sigint_handler`): it acts only if the last process
	/// of the job to end died of `SIGINT`; `caught`: that process ended
	/// otherwise (bash `child_caught_sigint`, which `waitchld` sets again for
	/// each child it reaps: [`external_ended`], [`Shell::reaped`]).
	Job { caught: bool },
	/// While it read a command substitution's output, with or without an
	/// EXIT trap and job control (bash blocks `SIGINT` around
	/// `read_comsub`): once the read ends (nothing writes the output any
	/// more, [`Shell::comsub_reads_ended`], or the substitution's process
	/// ended) it acts whatever the substitution's processes did.
	Comsub,
}

/// The external `vp` ran ended (`killed`: by that signal): the last
/// process of the job `vp` holds an `INT` for ended so ([`HeldInt::Job`]).
/// Where `vp` is that program (`replacing`: it `exec`ed it; or it is just
/// that program, [`transparent`]), the program's end is `vp`'s: a death by
/// a signal is `vp`'s ([`Kernel::deaths`]), and an exit clears one a
/// signal began (an EXIT trap that `exec`s a program). Then `vp`'s wait
/// for it is over ([`end_held_sigint`]).
fn external_ended(k: &mut Kernel, vp: &Vproc, killed: Option<Signal>, replacing: bool) {
	if let Some(IntNote::Held(HeldInt::Job { .. })) = k.int_note(vp.vpid) {
		let caught = killed != Some(Signal::Int);
		k.set_int_note(vp.vpid, Some(IntNote::Held(HeldInt::Job { caught })));
	}
	if vp.parent.is_some() && (replacing || transparent(vp, false) == Some(true)) {
		match killed {
			Some(sig) => k.dies_of(vp.vpid, sig),
			None => {
				k.died_of(vp.vpid);
			},
		}
	}
	end_held_sigint(k, vp, false);
}

/// `vp`'s wait for what it held an `INT` for is over: its foreground job,
/// or (`comsub`) the command substitution it read. It acts on the
/// `INT` now, as on one that comes while it waits for nothing
/// ([`untrapped::decide`]), unless the last process of the job caught it;
/// then it goes on.
fn end_held_sigint(k: &mut Kernel, vp: &Vproc, comsub: bool) {
	let act = match k.int_note(vp.vpid) {
		Some(IntNote::Held(HeldInt::Job { caught })) if !comsub => !caught,
		Some(IntNote::Held(HeldInt::Comsub)) if comsub => true,
		_ => return,
	};
	k.set_int_note(vp.vpid, None);
	if act {
		ControlHandle(Arc::clone(&k.ctl)).signal(SigTarget::Vpid(vp.vpid), Signal::Int);
	}
}

/// `vp` begins to wait for what it runs: an external, the stages or
/// subshell of a `Spawn`, a command substitution (bash `wait_for`, which
/// clears `wait_sigint_received` and only then installs
/// `wait_sigint_handler`). A signal that came before reached a process
/// running shell code, and none that bash forked after it: the host hands
/// over each signal its handler has seen by now (on the engine's thread,
/// which the kernel gives a signal to the process first), and the vproc
/// takes those as come before its wait ([`IntNote::WaitFrom`]). A later
/// one finds it waiting.
fn wait_starts(k: &mut Kernel, cx: &mut Cx<'_>, vp: &Vproc) {
	cx.host.forward_signals();
	let from = k.ctl.signals_queued();
	k.set_int_note(vp.vpid, Some(IntNote::WaitFrom(from)));
}

/// Give `sig` to the external `p`'s innermost frame runs in place of the
/// shell: one it `exec`s, or one the real shell runs without a fork
/// ([`runs_in_place`]). The real shell's process is then the program, so a
/// signal sent to the shell is the program's: given at once, or once the
/// program's spawn has finished ([`Kernel::forward`]). One the kernel sent
/// the whole process group (`give` false) the running program has already;
/// the spawn of one may not have forked yet, so it is given then. `false`
/// when `p` runs no such program.
fn forward_to_program(k: &mut Kernel, p: &mut Vproc, sig: Signal, give: bool) -> bool {
	if !runs_in_place(p) {
		return false;
	}
	let Some(sc) = p.frames.last_mut().and_then(|f| f.scratch.as_mut()) else {
		return false;
	};
	let waits = sc
		.exec
		.as_deref()
		.is_some_and(|e| matches!(e.waiting, Some(proc::Awaited::Ext { .. })));
	match &mut sc.live {
		Live::Ext(ext) if waits => {
			if give {
				let _ = ext.signal(sig);
			}
			true
		},
		Live::Spawn(_) | Live::Sent(_) => {
			k.forward = k.forward.with(sig);
			true
		},
		_ => false,
	}
}

/// Whether bash and zsh run `p` in a process of its own ([`ForkLinks`]): a
/// child vproc, but a `( … )` the root runs in place of itself
/// ([`Vproc::in_place`]).
fn forked(p: &Vproc) -> bool {
	p.parent.is_some() && !p.in_place()
}

/// The live vprocs bash and zsh run in processes of their own ([`forked`]),
/// as a host that gives forks processes starts them
/// ([`crate::bash::Host::fork_process`]).
#[derive(Debug, Default)]
pub struct ForkLinks {
	/// Each fork with a process of its own, and its nearest such ancestor
	/// (`None`: the root's process).
	up:     HashMap<Vpid, Option<Vpid>>,
	/// Forks that run in another fork's process, and that fork: a `( … )`
	/// that is all its parent runs ([`runs_child_within`]).
	within: HashMap<Vpid, Vpid>,
	/// Forks with no process between a process and its children here: the
	/// vproc of a background job whose whole command is a pipeline, whose
	/// stages the shell forks itself ([`pipeline_job_apart`]). No chain
	/// names them.
	skips:  Vec<Vpid>,
}

/// Where a new fork goes ([`ForkLinks::link_of`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ForkLink {
	/// A process of its own, a child of this fork's (`None`: the root's).
	Own(Option<Vpid>),
	/// In this fork's process.
	Within(Vpid),
}

impl ForkLinks {
	/// The links of `procs`, as [`Self::add`] made them, parents first.
	pub(super) fn of(procs: &[Box<Vproc>]) -> Self {
		let mut links = Self::default();
		let mut order: Vec<&Vproc> = procs.iter().map(|p| &**p).collect();
		order.sort_by_key(|p| p.vpid);
		for p in order {
			let q = p
				.parent
				.and_then(|v| procs.iter().find(|x| x.vpid == v))
				.map(|q| &**q);
			if let Some(link) = links.link_of(p, q) {
				links.add(p.vpid, link);
			}
			if pipeline_job_apart(p) {
				links.skip(p.vpid);
			}
		}
		links
	}

	/// Where the new vproc `p` goes, `q` its parent as it is now; `None`
	/// for one the process of its parent runs ([`forked`]).
	pub(super) fn link_of(&self, p: &Vproc, q: Option<&Vproc>) -> Option<ForkLink> {
		if !forked(p) {
			return None;
		}
		let Some(q) = q else {
			return Some(ForkLink::Own(None));
		};
		let process = self.process_of(q.vpid);
		if !self.up.contains_key(&process) {
			return Some(ForkLink::Own(None));
		}
		Some(if runs_child_within(q) || p.in_fork() {
			ForkLink::Within(process)
		} else if forks_stages_beside(q) {
			ForkLink::Own(self.up.get(&process).copied().flatten())
		} else {
			ForkLink::Own(Some(process))
		})
	}

	pub(super) fn add(&mut self, vpid: Vpid, link: ForkLink) {
		match link {
			ForkLink::Own(up) => {
				self.up.insert(vpid, up);
			},
			ForkLink::Within(process) => {
				self.within.insert(vpid, process);
			},
		}
	}

	/// Whether fork `vpid` is linked ([`Self::add`]).
	pub(super) fn has(&self, vpid: Vpid) -> bool {
		self.up.contains_key(&vpid) || self.within.contains_key(&vpid)
	}

	/// Fork `vpid` has no process of its own between its parent's and its
	/// children's ([`Self::skips`]).
	pub(super) fn skip(&mut self, vpid: Vpid) {
		if !self.skips.contains(&vpid) {
			self.skips.push(vpid);
		}
	}

	/// The fork whose process `vpid` runs in: itself, or the one it runs
	/// within.
	pub fn process_of(&self, vpid: Vpid) -> Vpid {
		self.within.get(&vpid).copied().unwrap_or(vpid)
	}

	/// The fork whose process `vpid` runs in and its forked ancestors,
	/// nearest first; empty for a vproc the root's process runs.
	pub fn chain(&self, vpid: Vpid) -> Vec<Vpid> {
		let mut chain = Vec::new();
		let mut at = Some(self.process_of(vpid));
		for _ in 0..=self.up.len() {
			let Some(v) = at else {
				break;
			};
			let Some(&up) = self.up.get(&v) else {
				break;
			};
			if !self.skips.contains(&v) {
				chain.push(v);
			}
			at = up;
		}
		chain
	}

	/// Vproc `vpid` ended: whether it was a fork with a process of its own.
	/// Its forks that live on are its ancestor's now, as a real shell's
	/// orphans are no longer its children.
	pub(super) fn ended(&mut self, vpid: Vpid) -> bool {
		self.within.remove(&vpid);
		self.within.retain(|_, process| *process != vpid);
		self.skips.retain(|&v| v != vpid);
		let Some(up) = self.up.remove(&vpid) else {
			return false;
		};
		for link in self.up.values_mut() {
			if *link == Some(vpid) {
				*link = up;
			}
		}
		true
	}
}

/// The spawn `q`'s innermost frame is at.
fn current_spawn(q: &Vproc) -> Option<&ir::SpawnIr> {
	let f = q.frames.last()?;
	let u = f.unit.as_deref()?;
	let op = u.ops.get(f.pc as usize)?;
	(op.code == ir::Opcode::Spawn)
		.then(|| u.spawns.get(op.a as usize))
		.flatten()
}

/// Whether all `q` runs now is the `( … )` it started, whose process is
/// `q`'s then: bash runs the `( … )` of `( … ) &` and `( … ) | cat` in the
/// fork's own process (`CMD_NO_FORK`), zsh a fork's last `( … )`
/// ([`transparent`]).
fn runs_child_within(q: &Vproc) -> bool {
	transparent(q, true) == Some(false)
		&& current_spawn(q).is_some_and(|s| s.kind == ir::SpawnKind::Subshell)
}

/// Whether `q` is a background job's vproc that runs the last stage of the
/// pipeline that is its whole command itself (zsh's `last1`): zsh forks
/// the other stages from the shell that started the job, and the job's
/// process is that last stage's.
fn forks_stages_beside(q: &Vproc) -> bool {
	let [.., below, top] = q.frames.as_slice() else {
		return false;
	};
	q.parent.is_some() && top.kind == proc::FrameKind::Stage && at_job_pipeline(below)
}

/// Whether `p` is a background job's vproc whose whole command is a
/// pipeline whose stages all run apart from it: bash forks them from the
/// shell that started the job, whose `$!` is the last stage's.
fn pipeline_job_apart(p: &Vproc) -> bool {
	p.parent.is_some() && p.frames.last().is_some_and(at_job_pipeline) && !forks_stages_beside(p)
}

/// Whether frame `f` is at the `Spawn` of the pipeline that is its
/// background job's whole command ([`exec::job_pipeline`]).
fn at_job_pipeline(f: &proc::Frame) -> bool {
	f.unit.as_deref().is_some_and(|u| {
		u.ops.get(f.pc as usize).is_some_and(|op| {
			op.code == ir::Opcode::Spawn
				&& u
					.spawns
					.get(op.a as usize)
					.is_some_and(|s| s.kind == ir::SpawnKind::Pipeline)
		}) && exec::job_pipeline(u, f.pc)
	})
}

/// Whether `p`'s innermost frame runs, or is starting, an external in place
/// of the shell: one it `exec`s, or one the real shell runs without a fork
/// ([`proc::NoFork::in_place`]).
fn runs_in_place(p: &Vproc) -> bool {
	p.frames
		.last()
		.and_then(|f| f.scratch.as_ref())
		.and_then(|sc| sc.exec.as_deref())
		.is_some_and(|e| e.no_fork.in_place() || matches!(e.control, Some(proc::Transfer::Exec)))
}

/// Whether `p`'s innermost op is parked because its pathname expansion gave
/// the turn back ([`glob::Walk::gave_turn`]), not on an answer it waits for.
fn walk_gave_turn(p: &Vproc) -> bool {
	p.frames
		.last()
		.and_then(|f| f.scratch.as_ref())
		.and_then(|sc| sc.io.as_deref())
		.and_then(|io| io.walk.as_deref())
		.is_some_and(glob::Walk::gave_turn)
}

/// Pass `sig` on to the builtin tasks and externals `p` runs now, and
/// continue the externals after it when `cont` (bash's `kill_pid` continues
/// a stopped job it ends).
fn signal_lives(p: &mut Vproc, sig: Signal, cont: bool) {
	for frame in &mut p.frames {
		if let Some(sc) = frame.scratch.as_mut() {
			match &mut sc.live {
				Live::Task(task) => task.signal(sig),
				Live::Ext(ext) => {
					let _ = ext.signal(sig);
					if cont {
						let _ = ext.cont();
					}
				},
				_ => {},
			}
		}
	}
}

/// Pass `sig` on to the builtin tasks `p` runs now, not its externals
/// (which had it from the kernel, [`Sender::Group`]).
fn signal_tasks(p: &mut Vproc, sig: Signal) {
	for frame in &mut p.frames {
		if let Some(Live::Task(task)) = frame.scratch.as_mut().map(|sc| &mut sc.live) {
			task.signal(sig);
		}
	}
}

/// Whether a terminating signal to `p` is the business of what `p` runs
/// rather than of `p` itself, as when bash runs it in `p`'s own process:
/// `Some(true)` when `p` is a subshell vproc (no `EXIT` trap of its own)
/// whose one frame awaits the external bash runs with `exec` there (bash:
/// [`killed::subshell_exec`], decided as it started; zsh: its last command,
/// `cmd &`, a pipeline stage, `( cmd )`), a callout's operand, or one it
/// `exec`s; `Some(false)` when it only waits for the stages of its pipeline
/// or its `( … )` (with that command's redirections, `( list ) >file &`)
/// before it exits (the job vproc of `a | b &`; bash: only a pipeline or a
/// `( … )` that is its whole command, which bash runs in that process,
/// `( ( … ) )`, but not a timed one in a `( … )`), and the signal reaches
/// those too (`children`: a job, label or broadcast target, or a pid target
/// that [`Shell::deliver`] forwards to its `( … )`); `None` otherwise.
pub(super) fn transparent(p: &Vproc, children: bool) -> Option<bool> {
	if !p.transient || p.own_traps.has(crate::bash::store::TrapKey::Exit) {
		return None;
	}
	let [frame] = p.frames.as_slice() else {
		return None;
	};
	let unit = frame.unit.as_ref()?;
	let sc = frame.scratch.as_ref()?;
	let op = unit.ops.get(frame.pc as usize)?;
	let code_at = |pc: u32| unit.ops.get(pc as usize).map(|op| op.code);
	let bash = p.mode.dialect() == crate::bash::ids::Dialect::Bash;
	match (&sc.live, op.code) {
		(Live::Ext(_), ir::Opcode::Exec) => {
			let exec = sc.exec.as_ref().is_some_and(|e| e.exec_as.is_some());
			// A callout's operand (`timeout`'s `"$@"` script, [`Run::callout`])
			// ends with `End`: its external stands for it in either dialect.
			// Only a callout's: an EXIT trap's last command ends with `End`
			// too, and is no program the vproc stands for.
			let callout = p.runs.front().is_some_and(|r| r.callout)
				&& code_at(frame.pc + 1) == Some(ir::Opcode::End);
			let last = if bash {
				sc.exec.as_ref().is_some_and(|e| e.no_fork.subshell_exec())
			} else {
				killed::zsh_ends_fork(unit, &frame.loops, frame.pc + 1)
			};
			(exec || last || callout).then_some(true)
		},
		(_, ir::Opcode::Spawn) if children && !sc.children.is_empty() => {
			let spawn = unit.spawns.get(op.a as usize)?;
			let end = match (spawn.kind, code_at(spawn.end)) {
				// `( … )`: its `Leave` follows, then the `PopRedir` of its
				// redirections, if it has any.
				(ir::SpawnKind::Subshell, Some(ir::Opcode::Leave)) => {
					let after = spawn.end + 1;
					after + u32::from(code_at(after) == Some(ir::Opcode::PopRedir))
				},
				(ir::SpawnKind::Subshell | ir::SpawnKind::Pipeline, _) => spawn.end,
				_ => return None,
			};
			if bash {
				// `[Redir] Enter Spawn … Leave [PopRedir]` for a `( … )`, the
				// whole code of `p`'s own command.
				let mut start = frame.pc;
				if spawn.kind == ir::SpawnKind::Subshell {
					start = start.checked_sub(1)?;
					if start > 0 && code_at(start - 1) == Some(ir::Opcode::Redir) {
						start -= 1;
					}
				}
				let (own, i) = killed::base_spawn(unit, frame.pc)?;
				if own.stages[i].entry != start {
					return None;
				}
				// A `( … )` forks the one its body is when that one is timed:
				// `CMD_TIME_PIPELINE` keeps `execute_in_subshell` from giving
				// it `CMD_NO_FORK` (`execute_cmd.c:1799`). A job's or a stage's
				// `( … )` is that process, timed or not.
				if own.kind == ir::SpawnKind::Subshell
					&& spawn.kind == ir::SpawnKind::Subshell
					&& killed::subshell_time(unit, spawn, op.node).is_some()
				{
					return None;
				}
			}
			(code_at(end) == Some(ir::Opcode::SubExit)).then_some(false)
		},
		_ => None,
	}
}

/// The nested shell `p` stands for, when a terminating signal to `p` is that
/// shell's business rather than `p`'s: `p` is a subshell vproc (no `EXIT`
/// trap of its own) whose one frame awaits the nested shell that is its last
/// command (`bash -c … &`, a pipeline stage, `( sh x )`, a callout's
/// operand) or one it `exec`s. bash would have `exec`'d the shell: `p` ends
/// with the shell's status, not by the signal.
fn stands_for_nested(p: &Vproc) -> Option<Vpid> {
	if !p.transient || p.own_traps.has(crate::bash::store::TrapKey::Exit) {
		return None;
	}
	let [frame] = p.frames.as_slice() else {
		return None;
	};
	let unit = frame.unit.as_ref()?;
	let exec = frame.scratch.as_ref()?.exec.as_ref()?;
	let code_at = |pc: u32| unit.ops.get(pc as usize).map(|op| op.code);
	let &[shell] = exec.wait_for.as_slice() else {
		return None;
	};
	let nested = code_at(frame.pc) == Some(ir::Opcode::Exec)
		&& matches!(exec.target, Some(proc::Target::SelfShell | proc::Target::Script(_)))
		&& matches!(exec.waiting, Some(proc::Awaited::Jobs { .. }));
	let last = exec.exec_as.is_some()
		|| matches!(code_at(frame.pc + 1), Some(ir::Opcode::SubExit | ir::Opcode::End));
	(nested && last).then_some(shell)
}

/// Whether the `( … )` whose `Spawn` is at `pc` is the whole body of the
/// subshell, job or pipeline stage that runs it: that body's entry is the
/// `( … )`'s `Enter`, or the `Redir` of its redirections before it
/// (`[Redir] Enter Spawn … Leave [PopRedir] SubExit`; [`transparent`]
/// checks the end, and that a `( … )`'s timed one forks). bash runs such a
/// `( … )` in the process of that body (`execute_in_subshell` gives a body
/// that is one untimed `cm_subshell` `CMD_NO_FORK`, and does its
/// redirections first); after another command, as in `( :; ( list ) )`, it
/// forks.
fn whole_stage(unit: &Unit, pc: u32) -> bool {
	let code_at = |pc: u32| unit.ops.get(pc as usize).map(|op| op.code);
	let Some(enter) = pc
		.checked_sub(1)
		.filter(|&at| code_at(at) == Some(ir::Opcode::Enter))
	else {
		return false;
	};
	let redirected = unit
		.ops
		.get(pc as usize)
		.and_then(|op| unit.spawns.get(op.a as usize))
		.is_some_and(|spawn| code_at(spawn.end + 1) == Some(ir::Opcode::PopRedir));
	let entry = if redirected {
		match enter.checked_sub(1) {
			Some(at) if code_at(at) == Some(ir::Opcode::Redir) => at,
			_ => return false,
		}
	} else {
		enter
	};
	unit
		.spawns
		.iter()
		.any(|spawn| spawn.stages.iter().any(|stage| stage.entry == entry))
}

/// Whether `p` only waits for the one `( … )` that is its whole command
/// ([`transparent`]'s `Some(false)` for a `( … )`): bash runs that
/// subshell in `p`'s own process (`execute_in_subshell`'s `CMD_NO_FORK`).
fn waits_for_its_subshell(p: &Vproc) -> bool {
	p.mode.dialect() == crate::bash::ids::Dialect::Bash
		&& transparent(p, true) == Some(false)
		&& p.frames.first().is_some_and(|f| {
			f.unit.as_ref().is_some_and(|u| {
				u.ops
					.get(f.pc as usize)
					.and_then(|op| u.spawns.get(op.a as usize))
					.is_some_and(|s| s.kind == ir::SpawnKind::Subshell)
			})
		})
}

/// Whether `p` is just the job process of a pipeline (`a | b &`): its one
/// frame waits for the stages and exits after them ([`transparent`]'s
/// `Some(false)`). bash's job is that pipeline's processes
/// ([`proc::Job::procs`]): a signal that ends this vproc itself ends none of
/// them.
fn runs_pipeline(p: &Vproc) -> bool {
	let [frame] = p.frames.as_slice() else {
		return false;
	};
	transparent(p, true) == Some(false)
		&& frame.unit.as_ref().is_some_and(|unit| {
			unit
				.ops
				.get(frame.pc as usize)
				.and_then(|op| unit.spawns.get(op.a as usize))
				.is_some_and(|spawn| matches!(spawn.kind, ir::SpawnKind::Pipeline))
		})
}

/// `vp` spawned the program of OS pid `pid`: where `vp` is a pipeline's
/// stage that is just that program (bash's process for the stage `exec`s
/// it, [`transparent`]), the record of the process the stage is
/// ([`proc::JobProc`]) is known by that pid ([`Kernel::settled`]).
pub(super) fn stage_spawned(k: &mut Kernel, vp: &Vproc, pid: u32) {
	let stage = vp.parent.is_some()
		&& transparent(vp, false) == Some(true)
		&& vp.frames.first().is_some_and(|f| {
			f.unit
				.as_deref()
				.and_then(|u| killed::base_spawn(u, f.pc))
				.is_some_and(|(s, _)| s.kind == ir::SpawnKind::Pipeline)
		});
	if stage {
		k.settled.push((vp.vpid, pid));
	}
}

fn set_stopped(p: &mut Vproc, on: bool) {
	p.stopped = on;
	pause_handles(p, on);
}

/// Pause or resume a vproc's task or external.
fn pause_handles(p: &mut Vproc, on: bool) {
	for f in &mut p.frames {
		if let Some(sc) = f.scratch.as_mut() {
			match &mut sc.live {
				Live::Task(t) if on => t.pause(),
				Live::Task(t) => t.resume(),
				Live::Ext(e) if on => {
					let _ = e.stop();
				},
				Live::Ext(e) => {
					let _ = e.cont();
				},
				_ => {},
			}
		}
	}
}

/// What a submitted script changes in the state its new subshell forks
/// ([`Script::env`], [`Script::foreign_env`], [`Script::unexport_env`],
/// [`Script::args`]).
struct ForkEdits {
	env:          Vec<(BString, BString)>,
	foreign_env:  Vec<(Option<BString>, Option<BString>)>,
	unexport_env: Vec<BString>,
	args:         Option<Vec<BString>>,
	as_program:   bool,
}

impl ForkEdits {
	/// Apply the changes to `vp`, a subshell holding its forked state.
	fn apply(self, vp: &mut Vproc) {
		// A locale variable among them: the subshell no longer has its
		// parent's locale values (`state::locale_token`).
		if self
			.env
			.iter()
			.map(|(name, _)| name)
			.chain(&self.unexport_env)
			.any(|name| state::is_locale_name(name))
		{
			vp.locale_gen = None;
		}
		let Some(image) = vp.image.as_mut() else {
			return;
		};
		let mut exported = Vec::new();
		if self.as_program {
			use crate::bash::store::{Table, TrapKey};
			image.each_record(Table::Func, &mut |key, record| {
				if let (Key::Func(name), Record::Func { source, attrs, .. }) = (key, record)
					&& attrs.contains(Attrs::EXPORT)
				{
					command::export_function(name, source, &mut exported);
				}
			});
			for key in [TrapKey::Debug, TrapKey::Err, TrapKey::Return] {
				image.del(Key::Trap(key));
			}
			image.put(Key::Opt(OptId::Xtrace), Record::Opt(false));
			image.put(Key::Misc(MiscKey::DisabledBuiltins), Record::Words(Vec::new()));
			let mut hidden = Vec::new();
			for table in [Table::Func, Table::Alias, Table::ZshAlias] {
				image.each_record(table, &mut |key, _| hidden.push(key.to_buf()));
			}
			for key in hidden {
				image.del(key.as_key());
			}
		}
		if !self.foreign_env.is_empty() || !exported.is_empty() {
			let mut foreign = match image.get(Key::Misc(MiscKey::ForeignEnv)) {
				Some(Record::Words(entries)) => entries.clone(),
				_ => Vec::new(),
			};
			let changes = exported
				.into_iter()
				.map(|(name, value)| (Some(name), Some(value)))
				.chain(self.foreign_env);
			for (name, value) in changes {
				if let Some(name) = name {
					foreign.retain(|entry| entry.split(|&b| b == b'=').next() != Some(name.as_slice()));
					if let Some(value) = value {
						let mut entry = name;
						entry.push(b'=');
						entry.extend_from_slice(&value);
						foreign.push(entry);
					}
				} else {
					foreign.clear();
				}
			}
			image.put(Key::Misc(MiscKey::ForeignEnv), Record::Words(foreign));
		}
		for (name, value) in self.env {
			if is_ident(&name) {
				image.set_var(&name, Some(Var::scalar(value, Attrs::EXPORT)));
			}
		}
		for name in self.unexport_env {
			image.del_var(&name);
			for scope in &mut vp.scopes {
				if let Some(var) = scope.vars.var_mut(&name) {
					var.attrs = var.attrs.without(Attrs::EXPORT);
				}
			}
		}
		if let Some(args) = self.args {
			// A copied function scope takes precedence: install the
			// script's arguments at that level, as `set --` does.
			match vp.scopes.iter_mut().rev().find(|s| s.positional.is_some()) {
				Some(scope) => scope.positional = Some(args),
				None => {
					if let Some(image) = vp.image.as_mut() {
						image.put(Key::Misc(MiscKey::Positional), Record::Words(args));
					}
				},
			}
		}
	}
}

impl Vproc {
	fn new(
		vpid: Vpid,
		parent: Option<Vpid>,
		fds: FdTable,
		cwd: BString,
		image: Option<Image>,
		transient: bool,
	) -> Self {
		Self {
			vpid,
			parent,
			runs: VecDeque::new(),
			frames: Vec::new(),
			scopes: Vec::new(),
			fds,
			cwd,
			status: 0,
			pipestatus: Vec::new(),
			image,
			locale_gen: None,
			out: VecDeque::new(),
			blocked: None,
			held_write: false,
			pending_traps: crate::bash::signal::SigSet::EMPTY,
			stopped: false,
			transient,
			exit_trap_due: true,
			jobs: proc::JobTable::default(),
			last_bg: proc::LastBg::default(),
			lineage: proc::ProcLineage::default(),
			source_snapshot: None,
			usage: None,
			trace_base: 0,
			subshell: 0,
			outer_loops: 0,
			command: None,
			command_name: None,
			trap_saved: 0,
			spare: Vec::new(),
			calls: Vec::new(),
			own_traps: proc::OwnTraps::EMPTY,
			async_ignored: proc::AsyncIgnored::NONE,
			trap_frames: 0,
			pending_break: None,
			mode: ModeId::Bash,
			zsh: None,
			zle: None,
			clock: None,
			rare: None,
		}
	}

	/// A child of `self` (subshell, pipeline stage, background job, command
	/// substitution) that starts running `unit` at `entry` with `fds`.
	pub fn child(
		&self,
		k: &mut Kernel,
		store: &mut dyn StateStore,
		unit: Arc<Unit>,
		entry: u32,
		fds: FdTable,
	) -> Self {
		self.child_as(k, store, unit, entry, fds, None)
	}

	/// [`Self::child`] with the vpid `vpid` reserved for it (a stage of a
	/// background pipeline job, [`Kernel::stage_vpids`]), else a new one.
	pub fn child_as(
		&self,
		k: &mut Kernel,
		store: &mut dyn StateStore,
		unit: Arc<Unit>,
		entry: u32,
		fds: FdTable,
		vpid: Option<Vpid>,
	) -> Self {
		let line_shift = self.frames.last().map_or(0, |f| f.line_shift);
		// bash's `line_number` as it forks: a `( … )`'s own line, the last
		// (`Subshell->line`; its body follows its `Spawn` op), else the line
		// the parent has reached ([`killed::wait_line`]).
		let fork_line = entry
			.checked_sub(1)
			.and_then(|pc| unit.ops.get(pc as usize))
			.filter(|op| {
				op.code == ir::Opcode::Spawn
					&& unit
						.spawns
						.get(op.a as usize)
						.is_some_and(|s| s.kind == ir::SpawnKind::Subshell)
			})
			.map_or_else(
				|| {
					let node = self
						.frames
						.last()
						.and_then(|f| f.unit.as_ref()?.ops.get(f.pc as usize))
						.map_or(0, |op| op.node);
					killed::wait_line(self, node)
				},
				|op| (unit.line + exec::end_line(&unit, op.node)).saturating_sub(line_shift),
			);
		let mut frame = Frame::new(Some(unit), entry, proc::FrameKind::Subshell);
		// A subshell runs code of the same unit: it keeps the line numbering.
		frame.line_shift = line_shift;
		frame.fork_line = Some(fork_line);
		self.child_running(k, store, fds, frame, vpid)
	}

	/// A subshell of `self` that parses and runs `src` from script line
	/// `line` (a `$( )` re-parsed with the aliases in effect).
	pub fn child_text(
		&self,
		k: &mut Kernel,
		store: &mut dyn StateStore,
		src: &[u8],
		line: u32,
		fds: FdTable,
	) -> Self {
		let kind = proc::FrameKind::script(
			src,
			crate::bash::syntax::Pos { offset: 0, line },
			proc::ScriptKind::Eval,
		);
		self.child_running(k, store, fds, Frame::new(None, 0, kind), None)
	}

	/// A subshell of `self` with `fds` whose first frame is `frame`, of vpid
	/// `vpid` or a new one; it starts with a copy of `self`'s function scopes
	/// (the root's are read from the store).
	fn child_running(
		&self,
		k: &mut Kernel,
		store: &mut dyn StateStore,
		fds: FdTable,
		mut frame: Frame,
		vpid: Option<Vpid>,
	) -> Self {
		let vpid = vpid.unwrap_or_else(|| k.vpid(store));
		let (image, locale_gen) = state::fork_image(&k.root, store, self).unwrap_or_else(|err| {
			k.fail(err);
			(Image::default(), None)
		});
		let mut vp = Self::new(vpid, Some(self.vpid), fds, self.cwd.clone(), Some(image), true);
		vp.locale_gen = locale_gen;
		// `$BASH_SUBSHELL`: one more than the parent's (a pipeline stage
		// or background job adjusts it, `exec::spawn`). The parent's
		// caught-signal traps stay in the image: the child lists them but
		// does not run them (`state::inherited_trap`).
		set_subshell_depth(&mut vp, subshell_depth(self).saturating_add(1));
		// A subshell catches its own fatal errors (bash
		// `execute_in_subshell`); `exec::forked_for` marks a fork's.
		vp.set_fork(proc::Fork::CHILD);
		// A fork whose trap strings are still to reset (bash's
		// `SUBSHELL_RESETTRAP`, [`proc::OwnTraps::reset_pending`]).
		vp.own_traps = vp.own_traps.with_reset_pending(true);
		vp.status = self.status;
		vp.scopes = state::copy_scopes(&k.root, store, self).unwrap_or_else(|err| {
			k.fail(err);
			Vec::new()
		});
		// Exact: `clone_from` into the empty vector reserves four slots.
		vp.pipestatus.reserve_exact(self.pipestatus.len());
		vp.pipestatus.extend_from_slice(&self.pipestatus);
		// `$!` is a parameter every subshell copies; `wait` and `kill`
		// still check that the child it names is this vproc's own.
		vp.last_bg = self.last_bg;
		vp.set_getopts(self.getopts().clone());
		vp.command.clone_from(&self.command);
		vp.command_name = self.command_name;
		vp.trap_saved = self.trap_saved;
		vp.set_rlimits(self.rlimits().to_vec());
		vp.lineage.clone_from(&self.lineage);
		vp.source_snapshot.clone_from(&self.source_snapshot);
		jobctl::inherit(k, vp.vpid, self.vpid);
		vp.mode = self.mode;
		vp.zle.clone_from(&self.zle);
		// `$RANDOM`'s generator and `$SECONDS`' origin are process state:
		// the child gets a copy (bash code reseeds it on first use), and so
		// is whether `unset` removed their special meaning.
		vp.clock = Some(k.fork_clock(self));
		vp.set_sticky(self.sticky().cloned());
		// zsh forks keep `scriptname`: diagnostics of the child name the
		// parent's function, `(eval)` or file.
		if self.mode.dialect() == crate::bash::ids::Dialect::Zsh {
			let site = k.zsh_site_base(store, self);
			let z = vp.zsh.get_or_insert_with(Box::default);
			z.site = Some(site);
			z.context = zsh::specials::eval_context(self);
			if let Some(parent) = self.zsh.as_deref() {
				z.ptys.clone_from(&parent.ptys);
				z.curses.clone_from(&parent.curses);
				z.last_math = parent.last_math;
			}
		}
		// The session's terminal (a `zpty` slave) whatever the mode.
		if let Some(tty) = self.zsh.as_deref().and_then(|z| z.ctty.0.clone()) {
			vp.zsh.get_or_insert_with(Box::default).ctty = proc::Ctty(Some(tty));
		}
		// bash `without_job_control`: no jobs, no job control (a command
		// substitution turns it back on when it starts).
		vp.jobs.subshell = true;
		// zsh `clearjobtab`: a fork of a shell doing job control keeps a
		// copy of its job table to report (`jobs`, `$jobstates`).
		if self.mode.dialect() == crate::bash::ids::Dialect::Zsh
			&& !self.jobs.is_empty()
			&& state::option(&mut k.root, store, self, OptId::Monitor).unwrap_or(false)
		{
			vp.jobs = exec::inherited_jobs(self, true);
		}
		// bash's fork keeps `jobs_list_frozen` (`execute_in_subshell`'s
		// `without_job_control` empties the list but leaves the freeze), and
		// nothing in it ends that freeze: for its whole life it deletes no
		// job, and a command or process substitution it starts drops none
		// ([`proc::JobTable::freeze`]).
		vp.jobs.freeze = self.freeze();
		// A fork of a command or process substitution is not one (bash
		// `execute_in_subshell` starts a new `subshell_environment`); the
		// substitution sets its own process's ([`exec::start_sub`],
		// [`exec::start_procsub`]).
		vp.jobs.comsub = self.jobs.comsub.forked();
		// bash: a fork of an asynchronous command that trapped a signal it
		// ignored with an action starts with that signal at its default.
		exec::fork_async_ignored(k, store, self, &mut vp);
		vp.calls = callstack::inherited(self);
		vp.trace_base = xtrace::level(self) - 1;
		// bash's fork copies `top_level`: a fatal error in a forked simple
		// command ends where its forking shell's would have.
		frame
			.flags
			.set_command_loop(exec::fatal_reaches_command_loop(self));
		// Started from a context where `set -e` is ignored (the parent's op
		// is a condition, or its frame runs in one): so is the child.
		frame.ignore_errexit = self.frames.last().is_some_and(exec::errexit_ignored);
		// bash's fork keeps `parse_and_execute_level`: a child started
		// inside an `eval`, `.` or trap action (or a child of one) runs
		// inside that level; one started inside a substitution's text keeps
		// the substitution's jump target, and one whose outermost level is
		// an EXIT trap action keeps that trap's ([`exec::fork_level`]).
		frame.flags.set_parse_level(exec::fork_level(store, self));
		// Room for exactly this frame: a `Frame` is ~300 bytes and a first
		// push reserves four (idle vproc ≤ 2,048 B back to back); calls grow it.
		vp.frames.reserve_exact(1);
		vp.frames.push(frame);
		vp
	}
}

/// `$BASH_SUBSHELL` of `vp` ([`Vproc::subshell`]); zero for the shell
/// itself and a nested shell.
pub const fn subshell_depth(vp: &Vproc) -> u32 {
	vp.subshell & proc::SUBSHELL_DEPTH
}

/// Set `vp`'s `$BASH_SUBSHELL` (a vproc without an image is the shell
/// itself and stays at zero). Called by `child_running` and by
/// `exec::spawn` for pipeline stages and background jobs.
pub const fn set_subshell_depth(vp: &mut Vproc, depth: u32) {
	if vp.image.is_some() {
		vp.subshell = (vp.subshell & !proc::SUBSHELL_DEPTH) | (depth & proc::SUBSHELL_DEPTH);
	}
}

/// Scope of an assignment made by `vp`.
pub const fn assign_scope(vp: &Vproc) -> AssignScope {
	if vp.image.is_some() {
		AssignScope::Subshell
	} else {
		AssignScope::Global
	}
}

// A fatal expansion unwinds the subshell before its diagnostic is written.
// fd 2 is a real socket, which `StdFile` writes on a writer thread of its
// own: fill the socket, then hand that thread one more chunk, which it holds
// in the kernel. The diagnostic then stays queued in the engine after the
// child's code is gone, and the thread wakes the kernel once it can take it.
#[cfg(all(test, unix))]
mod ended_subshell_output {
	use std::{
		io::{Read as _, Write as _},
		os::{fd::OwnedFd, unix::net::UnixStream},
		task::{Context, Poll, Wake},
		time::{Duration, Instant},
	};

	use super::*;
	use crate::testkit::{
		FakeHost, Rig,
		fault::skeleton_init,
		run::{Stop, advance_or_blocked},
	};

	/// How long the test waits for fd 2's writer thread to wake the kernel
	/// once it can go on: it has nothing else to do then.
	const WAKE_BOUND: Duration = Duration::from_secs(10);

	/// Wakes the test's thread, which parks while the shell is blocked.
	struct Unpark(std::thread::Thread);

	impl Wake for Unpark {
		fn wake(self: Arc<Self>) {
			self.0.unpark();
		}
	}

	/// Submit real shell code with fd 2 full. Keep the exact fill length so
	/// releasing backpressure consumes no byte of the shell's diagnostic.
	///
	/// A `Pending` write of fd 2's `StdFile` only means that its writer
	/// thread is busy, not that the socket is full: the socket is filled
	/// through its descriptor until it refuses even one byte, and only then
	/// does the thread get its chunk, which it cannot write.
	fn run_until_stderr_blocks(script: &[u8]) -> (Rig, UnixStream, usize) {
		let (ours, peer) = UnixStream::pair().unwrap();
		ours.set_nonblocking(true).unwrap();
		let mut filled = 0;
		let mut len = 4096;
		while len > 0 {
			match (&ours).write(&[b'z'; 4096][..len]) {
				Ok(0) => panic!("the socket refused output before filling"),
				Ok(n) => filled += n,
				Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => len /= 2,
				Err(e) => panic!("filling fd 2: {e}"),
			}
			assert!(filled < 64 << 20, "the socket never filled");
		}
		ours.set_nonblocking(false).unwrap();
		let mut file = crate::sys::StdFile::new(std::fs::File::from(OwnedFd::from(ours)));
		let mut tcx = Context::from_waker(Waker::noop());
		match file.poll_write(&mut tcx, &[b'z'; 4096]) {
			Poll::Ready(Ok(n)) if n > 0 => filled += n,
			other => panic!("fd 2's writer thread did not take the last chunk: {other:?}"),
		}
		let mut rig = Rig::new(FakeHost::default(), skeleton_init(&[]));
		rig.shell().procs[0]
			.fds
			.set(2, Some(FdRef::open(Box::new(file), FdOrigin::Host)));
		let run = rig.shell().submit(Script::command(script.to_vec()));
		for _ in 0..1_000 {
			let (shell, host, store) = rig.parts();
			match advance_or_blocked(shell, host, store, run, Budget::default()) {
				Stop::Blocked => {
					assert!(
						shell.procs.iter().any(|p| p.transient),
						"no subshell retained while fd 2 was full"
					);
					assert!(host.stdout.bytes().is_empty(), "the parent ran past its blocked child");
					return (rig, peer, filled);
				},
				Stop::Yield => {},
				other => panic!("the run did not wait for fd 2: {other:?}"),
			}
		}
		panic!("the shell did not block within 1,000 steps");
	}

	/// Observe the wake state before freeing space: fd 2's writer thread
	/// finishes its chunk, and wakes the kernel, as soon as the reads make
	/// room for it in the socket.
	fn release_stderr((mut rig, mut peer, filled): (Rig, UnixStream, usize)) -> (Rig, UnixStream) {
		let before = rig.shell().k.ctl.wakes();
		let mut left = filled;
		let mut buf = [0; 4096];
		while left > 0 {
			let n = left.min(buf.len());
			peer.read_exact(&mut buf[..n]).unwrap();
			assert!(buf[..n].iter().all(|&b| b == b'z'), "the fill included shell output");
			left -= n;
		}
		let deadline = Instant::now() + WAKE_BOUND;
		while rig.shell().k.ctl.wakes() == before {
			assert!(Instant::now() < deadline, "fd 2 did not wake the kernel");
			std::thread::sleep(Duration::from_millis(1));
		}
		(rig, peer)
	}

	fn ended_child(rig: &mut Rig) -> Vpid {
		rig.shell()
			.procs
			.iter()
			.find(|p| p.transient && !p.has_code() && !p.out.is_empty())
			.expect("a subshell ended with its real diagnostic still queued")
			.vpid
	}

	/// Do not stop at Done: cancellation reports the root's end before a
	/// trap wrongly started in an ended child would get another turn.
	///
	/// A write fd 2's writer thread took settles once the thread has written
	/// it, which wakes the kernel: a step that finds the shell waiting for
	/// that is not counted, and the shell must idle within [`WAKE_BOUND`].
	fn finish((mut rig, mut peer): (Rig, UnixStream)) -> (i32, String, String) {
		let deadline = Instant::now() + WAKE_BOUND;
		let ctl = rig.shell().control();
		let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
		let mut cx = Context::from_waker(&waker);
		let mut status = None;
		let mut working = 0u32;
		loop {
			let (shell, host, store) = rig.parts();
			match shell.step(&mut Cx { host, store }, Budget::default()) {
				Step::Done { status: code, .. } => status = Some(code),
				Step::Yield => {},
				Step::Idle => {
					let status = status.expect("the run ended before the scheduler idled");
					assert!(!rig.shell().procs.iter().any(|p| p.transient), "an unreaped child remains");
					let out = String::from_utf8(rig.host.stdout.bytes()).unwrap();
					drop(rig);
					let mut err = String::new();
					peer.read_to_string(&mut err).unwrap();
					return (status, out, err);
				},
				Step::Blocked => {
					while ctl.poll_runnable(&mut cx).is_pending() {
						let left = deadline.saturating_duration_since(Instant::now());
						assert!(
							!left.is_zero(),
							"fd 2 is writable, but the shell cannot finish: Blocked"
						);
						std::thread::park_timeout(left);
					}
					continue;
				},
				other => panic!("fd 2 is writable, but the shell cannot finish: {other:?}"),
			}
			working += 1;
			assert!(working < 1_000, "the run did not end and idle within 1,000 steps");
		}
	}

	fn assert_fatal_message_settles(script: &[u8], out: &str) {
		let mut held = run_until_stderr_blocks(script);
		ended_child(&mut held.0);
		assert_eq!(
			finish(release_stderr(held)),
			(0, out.to_owned(), "bash: line 1: x: u\n".to_owned()),
			"{}",
			String::from_utf8_lossy(script)
		);
	}

	#[test]
	fn a_fatal_message_blocked_on_stderr_ends_its_subshell_once_out() {
		assert_fatal_message_settles(b"( : ${x:?u} ); echo \"st=$?\"", "st=1\n");
	}

	#[test]
	fn a_fatal_message_blocked_on_stderr_ends_its_command_substitution_once_out() {
		assert_fatal_message_settles(b"v=$(: ${x:?u}); echo \"st=$?\"", "st=1\n");
	}

	#[test]
	fn a_fatal_message_blocked_on_stderr_ends_its_background_subshell_once_out() {
		assert_fatal_message_settles(b"( : ${x:?u} ) & wait $!; echo \"st=$?\"", "st=1\n");
	}

	#[test]
	fn a_fatal_message_blocked_on_stderr_ends_its_pipeline_stage_once_out() {
		assert_fatal_message_settles(b": ${x:?u} | :; echo \"st=$?\"", "st=0\n");
	}

	/// The job runs one command, a function: no subshell catcher lies between
	/// the error and the job's `-c` command loop, which exits 127 (bash 5.3.20,
	/// the `bg-fn` rows of `tests/subshell_ends_after_its_last_message.rs`).
	#[test]
	fn a_fatal_message_blocked_on_stderr_ends_its_background_function_once_out() {
		assert_fatal_message_settles(b"f() { echo ${x:?u}; }; f & wait $!; echo \"s=$?\"", "s=127\n");
	}

	#[test]
	fn a_fatal_message_blocked_on_stderr_ends_its_background_function_eval_once_out() {
		assert_fatal_message_settles(
			b"f() { eval 'echo ${x:?u}'; }; f & wait $!; echo \"s=$?\"",
			"s=127\n",
		);
	}

	/// The unchanged control: an ordinary write settles while its
	/// subshell still has code, then the parent sees its successful exit.
	#[test]
	fn a_subshells_ordinary_output_still_settles_before_its_parent_continues() {
		let mut held = run_until_stderr_blocks(b"( echo e >&2 ); echo \"st=$?\"");
		assert!(
			held
				.0
				.shell()
				.procs
				.iter()
				.any(|p| p.transient && p.has_code())
		);
		assert_eq!(finish(release_stderr(held)), (0, "st=0\n".to_owned(), "e\n".to_owned()));
	}

	#[test]
	fn an_ended_subshells_pending_trap_does_not_run() {
		let mut held =
			run_until_stderr_blocks(b"( trap 'echo trapped' USR1; : ${x:?u} ); echo \"st=$?\"");
		let child = ended_child(&mut held.0);
		let (mut rig, peer) = release_stderr(held);
		rig.shell()
			.control()
			.signal(SigTarget::Vpid(child), Signal::Usr1);
		assert_eq!(finish((rig, peer)), (0, "st=1\n".to_owned(), "bash: line 1: x: u\n".to_owned()));
	}

	#[test]
	fn a_cancel_runs_no_trap_in_an_ended_subshell() {
		let mut held =
			run_until_stderr_blocks(b"( trap 'echo trapped' TERM; : ${x:?u} ); echo \"st=$?\"");
		ended_child(&mut held.0);
		let (mut rig, peer) = release_stderr(held);
		rig.shell().control().cancel(Signal::Term);
		let (status, out, _) = finish((rig, peer));
		assert_eq!((status, out.as_str()), (143, ""), "a trap ran after the child ended");
	}

	/// Cancellation discards an ended child's output. A nested shell must
	/// not re-enter its EXIT path just because it still owns an EXIT trap.
	#[test]
	fn a_cancel_does_not_reenter_an_ended_nested_shells_exit_path() {
		let mut held = run_until_stderr_blocks(
			br#"bash -c 'trap ": \${x:?u}; echo trapped" EXIT; exit 4'; echo "st=$?""#,
		);
		ended_child(&mut held.0);
		let (mut rig, peer) = release_stderr(held);
		rig.shell().control().cancel(Signal::Term);
		assert_eq!(finish((rig, peer)), (143, String::new(), String::new()));
	}
}

// A `CHLD` trap a `wait` started (`frozen`), whose `$( )` waits for its
// child once the other jobs ended during the trap. bash reads the
// substitution's output to its end, then waits for its child, which has
// ended by then; `waitchld`'s `waitpid(-1)` takes one zombie per call
// until that child is reaped. Linux returns the oldest zombie first, so the
// jobs that ended go first and their runs are dropped: `chld end`. XNU
// returns the newest first (`pinsertchild` puts a new child at the head of
// `p_children`, `wait4` walks it from there), so the substitution's child
// goes alone and the jobs stay unreaped until `wait` takes them, which runs
// the trap for each: `chld chld chld end`. bash 5.3.20 printed so on each,
// 40 of 40 runs on macOS (platform checks of run 49983090322).
#[cfg(test)]
mod chld_trap_substitution {
	use super::*;
	use crate::testkit::{FakeHost, Fault, Rig, fault::skeleton_init};

	/// The script's output where the engine models `platform`, with `subst`
	/// the trap's last command. The first job ends at once and `wait` starts
	/// the trap; the other two end while the trap counts, before `subst`.
	fn run(platform: crate::bash::Platform, subst: &str) -> String {
		let cfg = crate::bash::EngineConfig { platform, ..crate::bash::EngineConfig::default() };
		let mut rig = Rig::with_config(FakeHost::default(), skeleton_init(&[]), cfg);
		let src = format!(
			"trap 'echo chld; i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done; {subst}' CHLD; ( : ) \
			 & for j in 1 2; do ( i=0; while [ $i -lt 300 ]; do i=$((i+1)); done ) & done; wait; \
			 echo end"
		);
		assert_eq!(rig.run(Script::command(src.into_bytes()), Fault::None), 0);
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned()
	}

	#[test]
	fn the_substitutions_child_alone_is_reaped_first_on_macos() {
		use crate::bash::Platform::{Linux, MacOs};
		assert_eq!(run(Linux, "x=$(:)"), "chld\nend\n");
		assert_eq!(run(MacOs, "x=$(:)"), "chld\nchld\nchld\nend\n");
		// The child closes its output and runs on: bash waits for it while it
		// runs, and takes the jobs that ended first on either system.
		let closes = "x=$(exec >&-; i=0; while [ $i -lt 100 ]; do i=$((i+1)); done)";
		assert_eq!(run(Linux, closes), "chld\nend\n");
		assert_eq!(run(MacOs, closes), "chld\nend\n");
	}

	/// In that trap, a `wait` for one of the jobs that ended while it ran
	/// takes the zombies oldest first up to that job ([`reap_through`]): the
	/// runs of the others stay owed. `$b` is forked before `$c`. bash 5.3.20
	/// on Linux: `chld chld end` for `wait $b`, `chld end` for `wait $c`
	/// (`process_signals`'
	/// `a_chld_trap_runs_again_for_children_that_end_while_it_runs`). On
	/// macOS bash gives either output in either row (200 runs each, platform
	/// checks run 50075179555), so obash keeps the one order there too.
	#[test]
	fn a_wait_for_a_job_left_unreaped_takes_the_older_zombies_first() {
		use crate::bash::Platform::{Linux, MacOs};
		let run = |platform, job: &str| {
			let cfg = crate::bash::EngineConfig { platform, ..crate::bash::EngineConfig::default() };
			let mut rig = Rig::with_config(FakeHost::default(), skeleton_init(&[]), cfg);
			let src = format!(
				"trap 'echo chld; i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done; [ -n \"$g\" ] || \
				 {{ g=1; wait ${job}; }}' CHLD; ( : ) & ( i=0; while [ $i -lt 300 ]; do i=$((i+1)); \
				 done ) & b=$!; ( i=0; while [ $i -lt 300 ]; do i=$((i+1)); done ) & c=$!; wait; echo \
				 end"
			);
			assert_eq!(rig.run(Script::command(src.into_bytes()), Fault::None), 0);
			String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned()
		};
		assert_eq!(run(Linux, "b"), "chld\nchld\nend\n");
		assert_eq!(run(Linux, "c"), "chld\nend\n");
		assert_eq!(run(MacOs, "b"), "chld\nchld\nend\n");
		assert_eq!(run(MacOs, "c"), "chld\nend\n");
	}
}

// Failure mode: a run cancelled, or ended by a signal to the shell, while
// its `jobs` waited on its take-in (the ask made, or made and answered)
// left the ask in `Kernel::exits_asked` or the answer in
// `Kernel::exits_taken`; `Kernel::asking` then held every later signal trap
// of the root for good: the next run's `USR1` trap never ran (the
// reviewer's probe at 2bfc6ca3: `tail` alone). In the bash tool's shell a
// timed-out command would silence the session's traps.
#[cfg(test)]
mod cancelled_take_in {
	use super::*;
	use crate::testkit::{FakeHost, Fault, Rig, fault::skeleton_init};

	/// What ends the run while its `jobs` waits on the take-in.
	#[derive(Clone, Copy, Debug)]
	enum End {
		/// The host cancels the run (a timeout): the cancel's handling.
		Cancel(Signal),
		/// A signal sent to the shell's pid: `Shell::kill` of the root.
		Signal(Signal),
	}

	/// `while :; do :; done & jobs` one op per step until the root's `jobs`
	/// has its answer (`answered`), or has asked and waits for it; then
	/// `end`; then `USR1` is pending for the next run. That run's output.
	/// The ask waits only when the loop has had a turn before it (`(:)`
	/// first): a job that has not run yet is owed none, so an ask right
	/// after `&` is answered in the step that makes it.
	fn end_at_the_ask(answered: bool, end: End) -> Vec<u8> {
		let mut rig = Rig::new(FakeHost::default(), skeleton_init(&[]));
		assert_eq!(rig.run(Script::command(b"trap 'echo signal' USR1".to_vec()), Fault::None), 0);
		let root = rig.shell().procs[0].vpid;
		let src: &[u8] = if answered {
			b"while :; do :; done & jobs"
		} else {
			b"while :; do :; done & (:); jobs"
		};
		let run = rig.shell().submit(Script::command(src.to_vec()));
		let one = Budget { max_ops: 1, max_ns: u64::MAX };
		let mut reached = false;
		for _ in 0..50_000 {
			let (shell, host, store) = rig.parts();
			let step = shell.step(&mut Cx { host, store }, one);
			let k = &shell.k;
			if (answered && k.exits_taken.contains(&root))
				|| (!answered && k.exits_asked.contains(&root) && !k.exits_taken.contains(&root))
			{
				reached = true;
				break;
			}
			assert!(!matches!(step, Step::Done { run: id, .. } if id == run), "the run ended first");
		}
		assert!(reached, "`jobs` asked (answered: {answered})");
		match end {
			End::Cancel(sig) => rig.shell().k.ctl.request_cancel(sig),
			End::Signal(sig) => rig.shell().control().signal(SigTarget::Vpid(root), sig),
		}
		let mut ended = false;
		for _ in 0..50_000 {
			let (shell, host, store) = rig.parts();
			if matches!(shell.step(&mut Cx { host, store }, one), Step::Done { run: id, .. } if id == run)
			{
				ended = true;
				break;
			}
		}
		assert!(ended, "the run ends ({end:?})");
		let n = rig.host.stdout.bytes().len();
		let p = &mut rig.shell().procs[0];
		p.pending_traps = p.pending_traps.with(Signal::Usr1);
		assert_eq!(rig.run(Script::command(b"echo tail".to_vec()), Fault::None), 0);
		rig.host.stdout.bytes()[n..].to_vec()
	}

	#[test]
	fn a_cancel_after_the_answer_leaves_no_ask() {
		for sig in [Signal::Kill, Signal::Term] {
			let out = end_at_the_ask(true, End::Cancel(sig));
			assert_eq!(String::from_utf8_lossy(&out), "signal\ntail\n", "{sig:?}");
		}
	}

	#[test]
	fn a_cancel_before_the_answer_leaves_no_ask() {
		for sig in [Signal::Kill, Signal::Term] {
			let out = end_at_the_ask(false, End::Cancel(sig));
			assert_eq!(String::from_utf8_lossy(&out), "signal\ntail\n", "{sig:?}");
		}
	}

	#[test]
	fn a_signal_that_ends_the_run_at_the_ask_leaves_no_ask() {
		for answered in [true, false] {
			for sig in [Signal::Kill, Signal::Term] {
				let out = end_at_the_ask(answered, End::Signal(sig));
				assert_eq!(
					String::from_utf8_lossy(&out),
					"signal\ntail\n",
					"{sig:?} (answered: {answered})"
				);
			}
		}
	}
}

#[cfg(test)]
mod file_substitution_identity {
	use super::*;
	use crate::testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init};

	// A shell-side file read must not consume a virtual pid or disturb the
	// identity, ownership, signalling, or wait status of the next real job.
	#[test]
	fn a_file_read_preserves_the_next_pid_and_later_job_tracking() {
		for (name, mode) in [("bash", ModeId::Bash), ("zsh", ModeId::Zsh)] {
			for fault in [Fault::None, Fault::Snapshot { every: 1 }] {
				let fs = MemFs::new();
				fs.add_file("/file", b"value\n", 0o644);
				let host = FakeHost::new().with_fs(fs);
				let init = ShellInit { mode, argv0: name.into(), ..skeleton_init(&[]) };
				let mut rig = Rig::new(host, init);
				let next = rig.shell().k.next_vpid;
				let read = b"x=$(< /file); printf '[%s]\\n' \"$x\"";
				assert_eq!(rig.run(Script::command(read.to_vec()), fault), 0, "{name} {fault:?}");
				assert_eq!(rig.shell().k.next_vpid, next, "{name} {fault:?}: no pid for the read");
				assert_eq!(rig.host.stdout.bytes().as_slice(), b"[value]\n", "{name} {fault:?}");

				let job = b"while :; do :; done &";
				assert_eq!(rig.run(Script::command(job.to_vec()), Fault::None), 0);
				let shell = rig.shell();
				assert_eq!(shell.k.next_vpid, next + 1, "{name}: one pid for the job");
				assert!(shell.procs[0].last_bg.is(Vpid(next)), "{name}: $! names that job");
				assert!(
					shell.procs[0]
						.jobs
						.by_vpid(Vpid(next))
						.is_some_and(proc::Job::own),
					"{name}: the shell owns its later job"
				);
				let wait = b"kill %1; killed=$?; wait \"$!\"; waited=$?; \
				             printf 'kill=%s wait=%s\\n' \"$killed\" \"$waited\"; \
				             test \"$killed:$waited\" = 0:143";
				assert_eq!(rig.run(Script::command(wait.to_vec()), Fault::None), 0, "{name}");
				assert_eq!(rig.host.stdout.bytes().as_slice(), b"[value]\nkill=0 wait=143\n", "{name}");
			}
		}
	}
}

// The same with fd 2 on a file whose writes a thread makes.
#[cfg(all(test, target_os = "linux"))]
#[path = "ended_subshell_output.rs"]
mod ended_subshell_output_on_a_thread;
