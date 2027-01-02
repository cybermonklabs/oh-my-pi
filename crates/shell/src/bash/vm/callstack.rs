//! bash's call-stack arrays: `FUNCNAME`, `BASH_SOURCE`, `BASH_LINENO`,
//! `BASH_ARGC` and `BASH_ARGV`, and what `caller`, `declare -F` (under
//! `extdebug`) and the DEBUG/RETURN traps read from them; and zsh's
//! function stack (`$funcstack` and its traces), which also has `eval`
//! levels.
//!
//! bash keeps them as real arrays it pushes and pops around function calls
//! and `.` files (`execute_function`, `_evalfile`). Here a vproc keeps the
//! pushes as [`Call`]s ([`Vproc::calls`]): each is tied to the frame that
//! made it and leaves with that frame, a subshell starts with a copy of its
//! parent's, and the arrays are built from them when read.

use bstr::BString;
use serde::{Deserialize, Serialize};

use super::{
	Kernel,
	proc::{FrameKind, ScriptKind, Vproc},
	state::{self, Var},
};
use crate::bash::{
	ir::Unit,
	store::{Attrs, Key, MiscKey, OptId, Record, StateStore, StoreError, VarValue},
};

/// One push onto bash's call-stack arrays or zsh's function stack.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Call {
	/// What was pushed.
	pub kind:  CallKind,
	/// The frame count right after the frame that made the push (its index
	/// plus one): the push ends when that frame pops. 0 for a push this
	/// vproc's frames never pop (one inherited from a parent shell, the
	/// `BASH_ARGV` base).
	pub depth: u32,
}

/// The arrays a [`Call`] pushed onto.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CallKind {
	/// A function call: a `FUNCNAME`/`BASH_SOURCE`/`BASH_LINENO` level, and
	/// under `extdebug` its arguments on `BASH_ARGV`/`BASH_ARGC`.
	Function {
		/// `FUNCNAME` entry.
		name:    BString,
		/// `BASH_SOURCE` entry: the file the function was defined in.
		file:    BString,
		/// `BASH_LINENO` entry: the line it was called from.
		line:    u32,
		/// The arguments pushed onto `BASH_ARGV` (`extdebug` at the call).
		argv:    Option<Vec<BString>>,
		/// The line of the function's definition in its file (0: none, as
		/// for an autoloaded one): zsh's `flineno` of the level
		/// (`doshfunc` copies `shf->lineno`). Kept with the call, a
		/// subshell has it without the function's frame.
		#[serde(default)]
		def:     u32,
		/// zsh's `argzero` while the call runs, where `FUNCTION_ARGZERO` named
		/// `$0` after the function at the call (`doshfunc` saves the caller's
		/// and puts it back at the return): the name, or what `0=` set in
		/// the call. `None`: the call left `$0` alone.
		#[serde(default)]
		argzero: Option<BString>,
		/// zsh's `argzero` when the call was made, for a call at the bottom
		/// of the function stack: its `caller` (`doshfunc`). `None` above.
		#[serde(default)]
		caller0: Option<BString>,
	},
	/// A `.` file: a `source` level, and on `BASH_ARGV`/`BASH_ARGC` the file
	/// name (no arguments) or, under `extdebug`, its arguments.
	Source {
		/// `BASH_SOURCE` entry: the file name as given.
		file:    BString,
		/// `BASH_LINENO` entry: the line of the `.` command.
		line:    u32,
		/// What was pushed onto `BASH_ARGV`.
		argv:    Option<Vec<BString>>,
		/// What the end of the file puts back (`. file args`).
		restore: Option<Box<SourceSave>>,
		/// zsh `FUNCTION_ARGZERO` at the `.`: `$0` while the file runs (the
		/// file name as given, or what `0=` set in the file; `bin_dot` puts
		/// the caller's back at the end).
		argzero: Option<BString>,
	},
	/// bash's `init_bash_argv`: the positional parameters pushed onto
	/// `BASH_ARGV` once, before the first function call (or `.` with
	/// arguments) under `extdebug`.
	Args(Vec<BString>),
	/// A zsh `eval` (also the one `emulate … -c` runs): no bash array has
	/// it. With `EVALLINENO` set at the eval it is a level of zsh's function
	/// stack named `(eval)` (`$funcstack`, `%I`); without it (zsh
	/// `ineval`) the eval names nothing, and zsh's `lineno` stays where the
	/// eval started for every command it runs, also in functions it calls
	/// (zsh sets `lineno` only while `ineval` is clear): see [`held_line`].
	Eval {
		/// zsh's `lineno` when the eval started: the line of the `eval`
		/// command as its caller counts them (`funcstack.lineno`), below 0
		/// after `%I` escapes took it there.
		line:     i64,
		/// `EVALLINENO` was set (zsh `!ineval`).
		numbered: bool,
		/// What the `%I` prompt escapes expanded at this level took off zsh's
		/// `lineno` (prompt.c 840-841 decrements `lineno` itself): it stays
		/// off until the next command sets `lineno` ([`command_started`]).
		lowered:  u32,
		/// zsh's `argzero` when the eval started, for an eval with
		/// `EVALLINENO` at the bottom of the function stack: its `caller`
		/// and file. `None` elsewhere.
		#[serde(default)]
		caller0:  Option<BString>,
	},
	/// A zsh trap's frame, with zsh's `lineno` where the trap interrupted.
	/// An action given as text holds it for every command it runs at its
	/// own level and in the subshells it starts (zsh `IN_EVAL_TRAP`: exec.c
	/// sets `lineno` only out of it); a function it calls counts its own
	/// lines. A `TRAPNAL` function's call records it. No level of the
	/// function stack.
	Trap {
		/// zsh's `lineno` where the trap interrupted, as that code counts.
		line: i64,
	},
}

/// The positional parameters a `.` file with arguments replaced: put back
/// when it ends (zsh `bin_dot`, bash `source` with `maybe_pop_dollar_vars`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceSave {
	/// The caller's positional parameters.
	pub args:      Vec<BString>,
	/// bash outside any function: the arguments the file got. A file that
	/// changed them keeps its own (bash keeps a top-level `set --`).
	pub installed: Option<Vec<BString>>,
}

impl CallKind {
	/// The `BASH_ARGV` push, in argument order.
	fn argv(&self) -> Option<&[BString]> {
		match self {
			Self::Function { argv, .. } | Self::Source { argv, .. } => argv.as_deref(),
			Self::Args(args) => Some(args),
			Self::Eval { .. } | Self::Trap { .. } => None,
		}
	}
}

/// Whether the running top-level script is a file: bash pushes the `main`
/// level (`open_shell_script`) only then, not for a `-c` string or a script
/// read from standard input.
fn has_main(store: &mut dyn StateStore, vp: &Vproc) -> Result<bool, StoreError> {
	Ok(!matches!(
		state::record(store, vp, Key::Misc(MiscKey::RunOrigin))?,
		Some(Record::Misc(origin)) if matches!(origin.as_slice(), b"c" | b"s")
	))
}

/// Nested shells keep their script name in their own image, not the parent
/// kernel.
fn main_file(k: &Kernel, store: &mut dyn StateStore, vp: &Vproc) -> Result<BString, StoreError> {
	Ok(match state::record(store, vp, Key::Misc(MiscKey::Argv0))? {
		Some(Record::Misc(name)) => name.clone(),
		_ => k.argv0.clone(),
	})
}

/// One of bash's call-stack arrays as `vp` sees it, innermost level first
/// (`FUNCNAME`, `BASH_SOURCE`, `BASH_LINENO`, `BASH_ARGC`, `BASH_ARGV`).
/// `None` for another name, and for `FUNCNAME` outside any function (bash
/// keeps it invisible there). Read by the expander's dynamic variables,
/// `caller` and the variable listings.
///
/// # Errors
///
/// A store failure reading the run origin.
pub fn array(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
	name: &[u8],
) -> Result<Option<Vec<BString>>, StoreError> {
	let levels = || {
		vp.calls
			.iter()
			.rev()
			.filter(|c| matches!(c.kind, CallKind::Function { .. } | CallKind::Source { .. }))
	};
	Ok(Some(match name {
		b"FUNCNAME" => {
			if !in_function(vp) {
				return Ok(None);
			}
			let mut names: Vec<BString> = levels()
				.map(|c| match &c.kind {
					CallKind::Function { name, .. } => name.clone(),
					_ => BString::from("source"),
				})
				.collect();
			if has_main(store, vp)? {
				names.push(BString::from("main"));
			}
			names
		},
		b"BASH_SOURCE" => {
			let mut files: Vec<BString> = levels()
				.map(|c| match &c.kind {
					CallKind::Function { file, .. } | CallKind::Source { file, .. } => file.clone(),
					CallKind::Args(_) | CallKind::Eval { .. } | CallKind::Trap { .. } => {
						BString::default()
					},
				})
				.collect();
			if has_main(store, vp)? {
				files.push(main_file(k, store, vp)?);
			}
			files
		},
		b"BASH_LINENO" => {
			let mut lines: Vec<BString> = levels()
				.map(|c| match c.kind {
					CallKind::Function { line, .. } | CallKind::Source { line, .. } => {
						BString::from(line.to_string())
					},
					CallKind::Args(_) | CallKind::Eval { .. } | CallKind::Trap { .. } => {
						BString::default()
					},
				})
				.collect();
			if has_main(store, vp)? {
				lines.push(BString::from("0"));
			}
			lines
		},
		b"BASH_ARGC" | b"BASH_ARGV" => {
			// bash's `get_bashargcv`: read at the top level before any base
			// was pushed, the arrays show the positional parameters.
			let base = (!in_function(vp)
				&& !vp.calls.iter().any(|c| matches!(c.kind, CallKind::Args(_))))
			.then(|| state::positional(&k.root, store, vp))
			.transpose()?;
			argcv(vp, name, base.as_deref())
		},
		_ => return Ok(None),
	}))
}

/// `BASH_ARGC` (when `name` is it) or `BASH_ARGV` from the pushes in
/// `vp.calls`, innermost first, then `base` (the positional parameters a
/// top-level read shows before any base was pushed).
fn argcv(vp: &Vproc, name: &[u8], base: Option<&[BString]>) -> Vec<BString> {
	let pushes = vp
		.calls
		.iter()
		.rev()
		.filter_map(|c| c.kind.argv())
		.chain(base);
	if name == b"BASH_ARGC" {
		pushes
			.map(|argv| BString::from(argv.len().to_string()))
			.collect()
	} else {
		pushes.flat_map(|argv| argv.iter().rev().cloned()).collect()
	}
}

/// Whether `vp` runs inside a function call (bash's `variable_context`):
/// `FUNCNAME` is visible only then.
pub fn in_function(vp: &Vproc) -> bool {
	vp.calls
		.iter()
		.any(|c| matches!(c.kind, CallKind::Function { .. }))
}

/// The number of elements bash's `FUNCNAME` holds where it is invisible
/// (outside any function), when `name` is `FUNCNAME` there: a `source`
/// for each `.` file being read (`_evalfile`) and `main` for a script file
/// (`open_shell_script`). A negative subscript counts back from them, so
/// `${FUNCNAME[-1]}` at a script file's top level, or in a `.` file, names
/// an unset element silently, where a `-c` string has none to count back
/// to and warns. `None` for any other name, and inside a function, where
/// [`array()`] lists the elements.
///
/// # Errors
///
/// A store failure reading the run origin.
pub(crate) fn hidden_funcname_len(
	store: &mut dyn StateStore,
	vp: &Vproc,
	name: &[u8],
) -> Result<Option<i64>, StoreError> {
	if name != b"FUNCNAME" || in_function(vp) {
		return Ok(None);
	}
	let sources = vp
		.calls
		.iter()
		.filter(|c| matches!(c.kind, CallKind::Source { .. }))
		.count();
	Ok(Some(sources as i64 + i64::from(has_main(store, vp)?)))
}

/// The call-stack arrays as `declare`/`set` list them (bash's real arrays):
/// `(name, variable)` pairs, `FUNCNAME` invisible (`declare -a FUNCNAME`)
/// outside functions. `DIRSTACK` is a value cell
/// ([`super::dynvars::with_cells`]).
///
/// # Errors
///
/// A store failure reading the run origin.
pub fn listed(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
) -> Result<Vec<(BString, Var)>, StoreError> {
	let indexed = |items: Vec<BString>| Var {
		attrs: Attrs::NONE,
		value: VarValue::Indexed(items.into_iter().zip(0i64..).map(|(v, i)| (i, v)).collect()),
	};
	let mut vars = Vec::with_capacity(5);
	// bash lists `BASH_ARGC`/`BASH_ARGV` as stored: the top-level base
	// `get_bashargcv` adds only on a read (`declare -a BASH_ARGC=()`).
	for name in [&b"BASH_ARGC"[..], b"BASH_ARGV"] {
		vars.push((BString::from(name), indexed(argcv(vp, name, None))));
	}
	for name in [&b"BASH_LINENO"[..], b"BASH_SOURCE"] {
		let items = array(k, store, vp, name)?.unwrap_or_default();
		vars.push((BString::from(name), indexed(items)));
	}
	let funcname = array(k, store, vp, b"FUNCNAME")?.map_or_else(
		|| Var {
			attrs: Attrs::INDEXED.with(Attrs::INVISIBLE),
			value: VarValue::Indexed(Default::default()),
		},
		indexed,
	);
	vars.push((BString::from("FUNCNAME"), funcname));
	Ok(vars)
}

/// The file a function defined now records as its source (bash's
/// `make_function_def`): `BASH_SOURCE[0]`, else `$0` (a `-c` string or a
/// script on standard input).
///
/// # Errors
///
/// A store failure reading the run origin or `$0`.
pub fn definition_file(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
) -> Result<BString, StoreError> {
	let innermost = vp.calls.iter().rev().find_map(|c| match &c.kind {
		CallKind::Function { file, .. } | CallKind::Source { file, .. } => Some(file),
		CallKind::Args(_) | CallKind::Eval { .. } | CallKind::Trap { .. } => None,
	});
	if let Some(file) = innermost {
		return Ok(file.clone());
	}
	if has_main(store, vp)? {
		return main_file(k, store, vp);
	}
	state::dollar0(store, vp, &k.argv0)
}

/// bash's `get_bashargcv`: reading `BASH_ARGC`/`BASH_ARGV` outside any
/// function pushes the base (the positional parameters) once, so later
/// listings show it. Called by the expander's dynamic-variable read.
///
/// # Errors
///
/// A store failure reading the positional parameters.
pub fn read_base(k: &Kernel, store: &mut dyn StateStore, vp: &mut Vproc) -> Result<(), StoreError> {
	if in_function(vp) || vp.calls.iter().any(|c| matches!(c.kind, CallKind::Args(_))) {
		return Ok(());
	}
	let base = state::positional(&k.root, store, vp)?;
	init_argv(vp, || base);
	Ok(())
}

/// Push bash's `init_bash_argv` base (the positional parameters `args`)
/// unless it was pushed already in this shell.
fn init_argv(vp: &mut Vproc, args: impl FnOnce() -> Vec<BString>) {
	if !vp.calls.iter().any(|c| matches!(c.kind, CallKind::Args(_))) {
		vp.calls
			.push(Call { kind: CallKind::Args(args()), depth: 0 });
	}
}

/// Record a function call the frame just pushed made: `name` defined in
/// `file`, called from `line` with `args`, which `BASH_ARGV` gets under
/// `extdebug` (after the caller's positional parameters, once). In a zsh
/// eval the line is less what `%I` escapes took off zsh's `lineno` since
/// the command started ([`lowered`]; not below 0). For a call zsh runs
/// (`zsh`), `argzero` is the `$0` `FUNCTION_ARGZERO` gave it, and a call at
/// the bottom of the function stack records `$0` as it was.
///
/// # Errors
///
/// A store failure reading `extdebug`, the positional parameters or `$0`.
pub fn push_function(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	name: BString,
	file: BString,
	line: u32,
	args: &[BString],
	zsh: bool,
	argzero: Option<BString>,
) -> Result<(), StoreError> {
	let argv = if state::option(&mut k.root, store, vp, OptId::Extdebug)? {
		// The caller's parameters: the frame is pushed, its scope not yet.
		let base = state::positional(&k.root, store, vp)?;
		init_argv(vp, || base);
		Some(args.to_vec())
	} else {
		None
	};
	let caller0 = if zsh {
		bottom_argzero(k, store, vp)?
	} else {
		None
	};
	let depth = vp.frames.len() as u32;
	let def = vp
		.frames
		.last()
		.and_then(|f| f.unit.as_deref())
		.map(definition_line)
		.filter(|&l| l != u32::MAX)
		.unwrap_or(0);
	let line = line.saturating_sub(lowered(vp));
	let kind = CallKind::Function { name, file, line, argv, def, argzero, caller0 };
	vp.calls.push(Call { kind, depth });
	Ok(())
}

/// zsh's `argzero` now, where no level of the function stack is below
/// (`$0` as the shell has it, `0=` included): what a call made now records
/// as its `caller`. `None` above the bottom.
///
/// # Errors
///
/// A store failure reading `$0`.
pub fn bottom_argzero(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
) -> Result<Option<BString>, StoreError> {
	let level = vp.calls.iter().any(|c| {
		matches!(
			c.kind,
			CallKind::Function { .. }
				| CallKind::Source { .. }
				| CallKind::Eval { numbered: true, .. }
		)
	});
	if level {
		return Ok(None);
	}
	state::dollar0(store, vp, &k.argv0).map(Some)
}

/// Record a `.` file the frame just pushed reads: `file` as given, from
/// `line`, with arguments `args` (bash pushes the file name onto
/// `BASH_ARGV` without arguments, the arguments under `extdebug`).
///
/// # Errors
///
/// A store failure reading `extdebug` or the positional parameters.
pub fn push_source(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	file: BString,
	line: u32,
	args: &[BString],
	restore: Option<Box<SourceSave>>,
	argzero: Option<BString>,
) -> Result<(), StoreError> {
	let argv = if args.is_empty() {
		Some(vec![file.clone()])
	} else if state::option(&mut k.root, store, vp, OptId::Extdebug)? {
		let base = state::positional(&k.root, store, vp)?;
		init_argv(vp, || base);
		Some(args.to_vec())
	} else {
		None
	};
	let depth = vp.frames.len() as u32;
	vp.calls
		.push(Call { kind: CallKind::Source { file, line, argv, restore, argzero }, depth });
	Ok(())
}

/// End the pushes of frames beyond the first `frames` (popped, or a `.`
/// file whose RETURN trap runs in its caller's context), putting back the
/// positional parameters a `.` file with arguments replaced. Called by
/// `pop_frame`.
pub fn truncate(root: &mut state::Root, store: &mut dyn StateStore, vp: &mut Vproc, frames: usize) {
	while vp.calls.last().is_some_and(|c| c.depth as usize > frames) {
		let Some(Call { kind: CallKind::Source { restore: Some(save), .. }, .. }) = vp.calls.pop()
		else {
			continue;
		};
		let SourceSave { args, installed } = *save;
		if let Some(installed) = installed {
			match state::positional_ref(root, store, vp) {
				Ok(now) if now != installed.as_slice() => continue,
				Ok(_) => {},
				Err(err) => {
					root.fail(err);
					continue;
				},
			}
		}
		state::set_positional(root, store, vp, args);
	}
	vp.calls.retain(|c| c.depth as usize <= frames);
}

/// zsh's `argzero` where the nearest call that named `$0` holds it
/// (`FUNCTION_ARGZERO` at a function call or a `.`): the name, or what `0=`
/// set there. `None` where no call named it: `$0` is the shell's.
pub fn argzero(vp: &Vproc) -> Option<&BString> {
	vp.calls.iter().rev().find_map(|c| match &c.kind {
		CallKind::Function { argzero, .. } | CallKind::Source { argzero, .. } => argzero.as_ref(),
		CallKind::Args(_) | CallKind::Eval { .. } | CallKind::Trap { .. } => None,
	})
}

/// [`argzero`] to change (`0=`).
pub fn argzero_mut(vp: &mut Vproc) -> Option<&mut BString> {
	vp.calls.iter_mut().rev().find_map(|c| match &mut c.kind {
		CallKind::Function { argzero, .. } | CallKind::Source { argzero, .. } => argzero.as_mut(),
		CallKind::Args(_) | CallKind::Eval { .. } | CallKind::Trap { .. } => None,
	})
}

/// The calls a subshell of `vp` starts with: all of them, none tied to its
/// own frames. Where a `.` file's frame holds zsh's `lineno` ([`walk_held`]:
/// its reader), which the subshell does not have, a record that holds that
/// line follows it (zsh forks keep `lineno`, `ineval` and `intrap`): an
/// eval without `EVALLINENO` under `ineval`, else a trap's.
pub fn inherited(vp: &Vproc) -> Vec<Call> {
	let mut before = Vec::with_capacity(vp.calls.len());
	let end = walk(vp, |_, held, trapped| before.push((held, trapped)));
	let mut calls = Vec::with_capacity(vp.calls.len() + 1);
	for (i, c) in vp.calls.iter().enumerate() {
		calls.push(Call { kind: c.kind.clone(), depth: 0 });
		if !matches!(c.kind, CallKind::Source { .. }) {
			continue;
		}
		let (held, trapped) = before.get(i + 1).copied().unwrap_or(end);
		if let Some(line) = held {
			let kind = if trapped {
				CallKind::Eval { line, numbered: false, lowered: 0, caller0: None }
			} else {
				CallKind::Eval { line, numbered: false, lowered: 0, caller0: None }
			};
			calls.push(Call { kind, depth: 0 });
		}
	}
	calls
}

/// The line the `.` file read by frame `frames - 1` was sourced from (its
/// RETURN trap's `$LINENO`).
pub fn source_line(vp: &Vproc, frames: usize) -> Option<u32> {
	vp.calls.iter().rev().find_map(|c| match c.kind {
		CallKind::Source { line, .. } if c.depth as usize == frames => Some(line),
		_ => None,
	})
}

/// Record a zsh `eval` the frame just pushed runs: zsh's `lineno` `line`
/// when it started, whether `EVALLINENO` was set, and `$0` then at the
/// bottom of the function stack ([`CallKind::Eval`], [`bottom_argzero`]).
pub fn push_eval(vp: &mut Vproc, line: i64, numbered: bool, caller0: Option<BString>) {
	let depth = vp.frames.len() as u32;
	vp.calls
		.push(Call { kind: CallKind::Eval { line, numbered, lowered: 0, caller0 }, depth });
}

/// Whether frame `frames - 1` runs a zsh `eval`, and then whether
/// `EVALLINENO` was set for it: `Some(false)` for an eval that names
/// nothing (zsh `ineval`).
pub fn eval_numbered(vp: &Vproc, frames: usize) -> Option<bool> {
	vp.calls.iter().rev().find_map(|c| match c.kind {
		CallKind::Eval { numbered, .. } if c.depth as usize == frames => Some(numbered),
		_ => None,
	})
}

/// Whether a zsh trap runs (zsh `intrap`): its action, a function it calls,
/// or a subshell or substitution it forked, which keeps the record
/// ([`inherited`]).
pub fn in_trap(vp: &Vproc) -> bool {
	vp.calls
		.iter()
		.any(|c| matches!(c.kind, CallKind::Trap { .. }))
}

/// Record a zsh trap that the frame just pushed runs: zsh's `lineno`
/// `line` where the trap interrupted ([`CallKind::Trap`]).
pub fn push_trap_action(vp: &mut Vproc, line: i64) {
	let depth = vp.frames.len() as u32;
	vp.calls.push(Call { kind: CallKind::Trap { line }, depth });
}

/// The line the zsh trap frame `frames - 1` runs at ([`CallKind::Trap`]).
pub fn trap_line(vp: &Vproc, frames: usize) -> Option<i64> {
	vp.calls.iter().rev().find_map(|c| match c.kind {
		CallKind::Trap { line } if c.depth as usize == frames => Some(line),
		_ => None,
	})
}

/// zsh's `lineno` where running code does not set it (zsh `ineval`, from
/// an eval without `EVALLINENO` until one with it): the line such an eval
/// started at, in the functions it calls too; in a `.` file it reads, the
/// line the file's reader reached ([`reader_line`]). `None` where lines
/// count.
pub fn held_line(vp: &Vproc) -> Option<i64> {
	walk_held(vp, |_, _| {})
}

/// [`held_line`] as the calls of `vp` went: `f` gets each call with the
/// line held where it was made (the caller's line zsh records for it),
/// and the result is the line held after the last. Commands leave zsh's
/// `lineno` alone under `ineval` and in a trap action given as text at its
/// own level (`IN_EVAL_TRAP`, exec.c 1250, 1346, 1946), which a function
/// call leaves.
pub fn walk_held(vp: &Vproc, mut f: impl FnMut(&Call, Option<i64>)) -> Option<i64> {
	walk(vp, |c, held, _| f(c, held)).0
}

/// [`walk_held`], also with whether code at each call runs in a trap action
/// given as text at the action's own level (zsh `IN_EVAL_TRAP`: `intrap`,
/// `!trapisfunc`, `traplocallevel == locallevel`): a trap's record with no
/// function call after it. The result is both after the last call.
fn walk(vp: &Vproc, mut f: impl FnMut(&Call, Option<i64>, bool)) -> (Option<i64>, bool) {
	let mut ineval = false;
	let mut trapped = false;
	let mut fixed = false;
	let mut held = None;
	for c in &vp.calls {
		f(c, held, trapped);
		match c.kind {
			CallKind::Eval { numbered, line, lowered, .. } => {
				ineval = !numbered;
				fixed = ineval || trapped;
				held = fixed.then_some(line - i64::from(lowered));
			},
			CallKind::Source { .. } => {
				held = fixed
					.then(|| reader_line(vp, c.depth))
					.flatten()
					.map(i64::from);
			},
			// A trap holds the interrupted line until a function it calls
			// (a `TRAPNAL` function's call comes at once).
			CallKind::Trap { line } => {
				trapped = true;
				fixed = true;
				held = Some(line);
			},
			CallKind::Function { .. } if !ineval => {
				trapped = false;
				fixed = false;
				held = None;
			},
			CallKind::Function { .. } => trapped = false,
			CallKind::Args(_) => {},
		}
	}
	(held, trapped)
}

/// Whether code runs now in a zsh trap action given as text, at the
/// action's own level (zsh `IN_EVAL_TRAP`: a trap's record with no
/// function call after it); a subshell keeps its parent's.
pub fn in_text_trap(vp: &Vproc) -> bool {
	walk(vp, |_, _, _| {}).1
}

/// The innermost push onto zsh's function stack or an eval's (bash's
/// `BASH_ARGV` base aside).
fn innermost_call(vp: &mut Vproc) -> Option<&mut CallKind> {
	vp.calls
		.iter_mut()
		.rev()
		.map(|c| &mut c.kind)
		.find(|k| !matches!(k, CallKind::Args(_)))
}

/// What the `%I` escapes took off zsh's `lineno` in the innermost eval
/// ([`CallKind::Eval`]'s `lowered`); 0 where a function or `.` file runs.
pub fn lowered(vp: &Vproc) -> u32 {
	match vp
		.calls
		.iter()
		.rev()
		.find(|c| !matches!(c.kind, CallKind::Args(_)))
	{
		Some(Call { kind: CallKind::Eval { lowered, .. }, .. }) => *lowered,
		_ => 0,
	}
}

/// Take `by` off zsh's `lineno` in the innermost eval: the `%I` escapes a
/// prompt expansion at that level expanded.
pub fn lower(vp: &mut Vproc, by: u32) {
	if by != 0
		&& let Some(CallKind::Eval { lowered, .. }) = innermost_call(vp)
	{
		*lowered = lowered.saturating_add(by);
	}
}

/// A command (a pipeline) starts. In an eval with `EVALLINENO` it sets
/// zsh's `lineno` (exec.c does while `ineval` is clear, out of a trap
/// action given as text at its level): what `%I` took off is back.
pub fn command_started(vp: &mut Vproc) {
	let innermost = vp
		.calls
		.iter()
		.rev()
		.find(|c| !matches!(c.kind, CallKind::Args(_)));
	if innermost.is_some_and(
		|c| matches!(c.kind, CallKind::Eval { numbered: true, lowered, .. } if lowered != 0),
	) && !in_text_trap(vp)
	{
		take_lowered(vp);
	}
}

/// What `%I` took off zsh's `lineno` in an innermost eval with
/// `EVALLINENO`, where the next command sets `lineno` again; 0 elsewhere.
pub fn numbered_lowered(vp: &Vproc) -> u32 {
	match vp
		.calls
		.iter()
		.rev()
		.find(|c| !matches!(c.kind, CallKind::Args(_)))
	{
		Some(Call { kind: CallKind::Eval { numbered: true, lowered, .. }, .. }) => *lowered,
		_ => 0,
	}
}

/// [`numbered_lowered`], put back to 0.
pub fn take_lowered(vp: &mut Vproc) -> u32 {
	match innermost_call(vp) {
		Some(CallKind::Eval { numbered: true, lowered, .. }) => std::mem::take(lowered),
		_ => 0,
	}
}

/// zsh's `lineno` in the `.` file frame `depth - 1` reads while nothing
/// sets it as commands run (zsh `ineval`): [`line_read`] of its reader.
/// `None` for a frame of another kind, or none.
pub fn reader_line(vp: &Vproc, depth: u32) -> Option<u32> {
	let f = vp.frames.get((depth as usize).checked_sub(1)?)?;
	let FrameKind::Script { src, pos: (offset, line), what: ScriptKind::Source, .. } = &f.kind
	else {
		return None;
	};
	Some(line_read(src, *offset, *line))
}

/// zsh's `lineno` where the reader of `src` is, at byte `offset` of script
/// line `line`: past the newline that ended the running line's commands
/// (input.c `ingetc` counts each newline it reads), or on the last line
/// at the end of the text.
pub fn line_read(src: &[u8], offset: u32, line: u32) -> u32 {
	let at = (offset as usize).min(src.len());
	if at > 0 && src[at - 1] == b'\n' {
		return line;
	}
	if src[at..].contains(&b'\n') {
		line.saturating_add(1)
	} else {
		line
	}
}

/// Script line of a function body (its `{`): where bash's DEBUG trap at the
/// function's entry and its RETURN trap report (`function_line_number`).
pub fn body_line(u: &Unit) -> u32 {
	u.ops
		.first()
		.and_then(|op| u.nodes.get(op.node as usize))
		.map_or(u.line, |n| u.line + n.line)
}

/// Script line of a function's definition (`declare -F` under `extdebug`).
pub fn definition_line(u: &Unit) -> u32 {
	u.root
		.and_then(|r| u.nodes.get(r as usize))
		.map_or(u.line, |n| u.line + n.line)
}

#[cfg(test)]
mod tests {
	use bstr::BString;

	use super::{Call, CallKind};

	fn function(name: &str, argv: Option<&[&str]>, depth: u32) -> Call {
		Call {
			kind: CallKind::Function {
				name:    BString::from(name),
				file:    BString::from("f.sh"),
				line:    3,
				argv:    argv.map(|a| a.iter().map(|s| BString::from(*s)).collect()),
				def:     0,
				argzero: None,
				caller0: None,
			},
			depth,
		}
	}

	// Golden: bash 5.3.20 under `extdebug`, `f1 1 x` → `f2 2 y`: BASH_ARGV
	// is `y 2 x 1` then the script's arguments, BASH_ARGC `2 2 0`.
	#[test]
	fn argv_pushes_read_innermost_first_with_arguments_reversed() {
		let calls = [
			Call { kind: CallKind::Args(Vec::new()), depth: 0 },
			function("f1", Some(&["1", "x"]), 1),
			function("f2", Some(&["2", "y"]), 2),
		];
		let argv: Vec<BString> = calls
			.iter()
			.rev()
			.filter_map(|c| c.kind.argv())
			.flat_map(|a| a.iter().rev().cloned())
			.collect();
		assert_eq!(argv, ["y", "2", "x", "1"]);
		let argc: Vec<usize> = calls
			.iter()
			.rev()
			.filter_map(|c| c.kind.argv())
			.map(<[BString]>::len)
			.collect();
		assert_eq!(argc, [2, 2, 0]);
	}

	#[test]
	fn a_function_without_extdebug_pushes_no_arguments() {
		assert_eq!(function("f", None, 1).kind.argv(), None);
	}
}
