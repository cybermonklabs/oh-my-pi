//! bash's call-stack arrays: `FUNCNAME`, `BASH_SOURCE`, `BASH_LINENO`,
//! `BASH_ARGC` and `BASH_ARGV`, and what `caller`, `declare -F` (under
//! `extdebug`) and the DEBUG/RETURN traps read from them.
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
	proc::{FrameKind, Vproc},
	state::{self, Var},
};
use crate::bash::{
	ir::{Part, Unit},
	store::{Attrs, Key, KeyBuf, MiscKey, OptId, Record, StateStore, StoreError, VarValue},
};

/// One push onto bash's call-stack arrays.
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
		name: BString,
		/// `BASH_SOURCE` entry: the file the function was defined in.
		file: BString,
		/// `BASH_LINENO` entry: the line it was called from.
		line: u32,
		/// The arguments pushed onto `BASH_ARGV` (`extdebug` at the call).
		argv: Option<Vec<BString>>,
		/// Script line of the function's body ([`body_line`]): bash's
		/// `function_line_number` while the call runs, which an interactive
		/// shell counts its lines in the function from.
		#[serde(default)]
		body: u32,
	},
	/// A `.` file: a `source` level, and on `BASH_ARGV`/`BASH_ARGC` the file
	/// name (no arguments) or, under `extdebug`, its arguments.
	Source {
		/// `BASH_SOURCE` entry: the file name as given, or its full path
		/// under `bash_source_fullpath`.
		file:    BString,
		/// The name as given when `file` is its full path: what the parser
		/// names as its input and `BASH_ARGV` shows.
		input:   Option<BString>,
		/// `BASH_LINENO` entry: the line of the `.` command.
		line:    u32,
		/// What was pushed onto `BASH_ARGV`.
		argv:    Option<Vec<BString>>,
		/// What the end of the file puts back (`. file args`).
		restore: Option<Box<SourceSave>>,
		/// zsh `FUNCTION_ARGZERO` at the `.`: `$0` while the file runs (the
		/// file name as given).
		argzero: Option<BString>,
	},
	/// bash's `init_bash_argv`: the positional parameters pushed onto
	/// `BASH_ARGV` once, before the first function call (or `.` with
	/// arguments) under `extdebug`.
	Args(Vec<BString>),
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
		}
	}
}

/// Whether the running top-level script is a file: bash pushes the `main`
/// level (`open_shell_script`) only then, not for a `-c` string or a script
/// read from standard input.
pub(super) fn has_main(store: &mut dyn StateStore, vp: &Vproc) -> Result<bool, StoreError> {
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
			.filter(|c| !matches!(c.kind, CallKind::Args(_)))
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
					CallKind::Args(_) => BString::default(),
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
					CallKind::Args(_) => BString::default(),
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
/// `make_function_def`): `BASH_SOURCE[0]` when the definition was parsed,
/// else `main` in an interactive shell, else `$0` as it was when the
/// definition was parsed ([`parsed_argv0`]: a `-c` string or a script on
/// standard input).
///
/// bash parses a function's body with its definition, so a definition in
/// the body records what that function recorded (its `BASH_SOURCE` entry
/// before `bash_source_fullpath` resolves it at the call). Text bash parses
/// as it runs (`eval`, `.`, a trap action, the text of a `$( )`, `<( )` or
/// `${ }`, which bash parses again in its process) records the entry the
/// call pushed.
///
/// # Errors
///
/// A store failure reading the run origin, `$0` or the function.
pub fn definition_file(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
) -> Result<BString, StoreError> {
	let innermost = vp.calls.iter().rev().find_map(|c| match &c.kind {
		CallKind::Function { name, file, .. } => Some((Some(name), file)),
		CallKind::Source { file, .. } => Some((None, file)),
		CallKind::Args(_) => None,
	});
	if let Some((name, file)) = innermost {
		if let Some(name) = name
			&& parsed_with_function(vp)
			&& let Some(Record::Func { file, .. }) =
				state::record(store, vp, Key::Func(bstr::BStr::new(name)))?
		{
			return Ok(file.clone());
		}
		return Ok(file.clone());
	}
	if has_main(store, vp)? {
		return main_file(k, store, vp);
	}
	if interactive_shell(store, vp)? {
		return Ok(BString::from("main"));
	}
	match parsed_argv0(store, vp)? {
		Some(name) => Ok(name),
		None => state::dollar0(store, vp, &k.argv0),
	}
}

/// Whether the op `vp` runs now is code bash parsed with the definition of
/// the function it runs in: the op is in a function's body and not in the
/// body of a substitution there (bash parses a substitution's text again
/// when it runs it).
fn parsed_with_function(vp: &Vproc) -> bool {
	let Some(frame) = vp.frames.last() else {
		return false;
	};
	let Some(unit) = frame.unit.as_deref().filter(|u| u.root.is_some()) else {
		return false;
	};
	let pc = frame.pc;
	!unit.words.iter().flat_map(|w| &w.parts).any(|p| match p {
		Part::Comsub { entry, .. } | Part::ProcSub { entry, .. } => {
			let end = entry
				.checked_sub(1)
				.and_then(|i| unit.ops.get(i as usize))
				.map_or(*entry, |jmp| jmp.a);
			(*entry..end).contains(&pc)
		},
		_ => false,
	})
}

/// Whether `vp` is an interactive shell (bash's `interactive_shell`).
fn interactive_shell(store: &mut dyn StateStore, vp: &Vproc) -> Result<bool, StoreError> {
	Ok(matches!(
		state::record(store, vp, Key::Misc(MiscKey::Interactive))?,
		Some(Record::Misc(v)) if v.as_slice() == b"1"
	))
}

/// The innermost script frame's record of the `$0` its command was parsed
/// with ([`ScriptAux::argv0`]): `Some(None)` when `$0` is still that name,
/// `None` when no script frame runs (a subshell running its parent's
/// code).
///
/// [`ScriptAux::argv0`]: super::proc::ScriptAux::argv0
pub fn script_argv0(vp: &Vproc) -> Option<Option<&BString>> {
	vp.frames.iter().rev().find_map(|f| match &f.kind {
		FrameKind::Script { aux, .. } => Some(aux.as_deref().and_then(|a| a.argv0.as_ref())),
		_ => None,
	})
}

/// `$0` as it was when the running code was parsed, when a `BASH_ARGV0`
/// assignment changed it since (bash's `make_function_def` runs in the
/// parser): the innermost script frame's record, or in a subshell without
/// one, what its parent's was ([`MiscKey::ParsedArgv0`]).
fn parsed_argv0(store: &mut dyn StateStore, vp: &Vproc) -> Result<Option<BString>, StoreError> {
	if let Some(name) = script_argv0(vp) {
		return Ok(name.cloned());
	}
	Ok(match state::record(store, vp, Key::Misc(MiscKey::ParsedArgv0))? {
		Some(Record::Misc(name)) => Some(name.clone()),
		_ => None,
	})
}

/// A `BASH_ARGV0` assignment of `value` (bash's `assign_bash_argv0`): `$0`
/// and the shell's name (`shell_name`) become `value`. The code parsed
/// before it keeps the old `$0` for the functions it defines: each script
/// frame records it, and a subshell also records it for the code of its
/// parent it runs, unless an earlier assignment recorded it first.
///
/// # Errors
///
/// A store failure reading `$0` or the subshell's record.
pub fn assign_argv0(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	value: BString,
) -> Result<(), StoreError> {
	let old = state::dollar0(store, vp, &k.argv0)?;
	for f in &mut vp.frames {
		if let FrameKind::Script { aux, .. } = &mut f.kind {
			aux.get_or_insert_with(Box::default)
				.argv0
				.get_or_insert_with(|| old.clone());
		}
	}
	let forked = !matches!(vp.frames.first().map(|f| &f.kind), Some(FrameKind::Script { .. }));
	if forked && state::record(store, vp, Key::Misc(MiscKey::ParsedArgv0))?.is_none() {
		let rec = Some(Record::Misc(old));
		state::store_record(&mut k.root, store, vp, KeyBuf::Misc(MiscKey::ParsedArgv0), rec);
	}
	let rec = Some(Record::Misc(value.clone()));
	state::store_record(&mut k.root, store, vp, KeyBuf::Misc(MiscKey::Dollar0), rec);
	let rec = Some(Record::Misc(value));
	state::store_record(&mut k.root, store, vp, KeyBuf::Misc(MiscKey::ShellName), rec);
	Ok(())
}

/// The name bash's messages start with (`get_name_for_error`): in a shell
/// that is not interactive, `BASH_SOURCE[0]` when it is not empty (the
/// innermost function's file, the `.` file being read, the script), else
/// `$0` (after any `BASH_ARGV0` assignment). In an interactive shell, the
/// last part of the name a `BASH_ARGV0` assignment gave it (`shell_name`;
/// `bash` when empty); `None` before any, when it keeps its own name.
///
/// # Errors
///
/// A store failure reading the run origin or `$0`.
pub fn error_name(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
) -> Result<Option<BString>, StoreError> {
	if interactive_shell(store, vp)? {
		return Ok(match state::record(store, vp, Key::Misc(MiscKey::ShellName))? {
			Some(Record::Misc(name)) if name.is_empty() => Some(BString::from("bash")),
			Some(Record::Misc(name)) => Some(BString::from(base_pathname(name))).filter(|_| false),
			_ => None,
		});
	}
	let innermost = vp.calls.iter().rev().find_map(|c| match &c.kind {
		CallKind::Function { file, .. } | CallKind::Source { file, .. } => Some(file.clone()),
		CallKind::Args(_) => None,
	});
	let source = match innermost {
		Some(file) => file,
		None if has_main(store, vp)? => main_file(k, store, vp)?,
		None => BString::default(),
	};
	if !source.is_empty() {
		return Ok(Some(source));
	}
	state::dollar0(store, vp, &k.argv0).map(Some)
}

/// bash's `base_pathname`: what follows the last `/` of `name` (`/` stays).
pub fn base_pathname(name: &[u8]) -> &[u8] {
	if name == b"/" {
		return name;
	}
	name.rsplit(|&c| c == b'/').next().unwrap_or(name)
}

/// bash's `set_shell_name`: the name a shell starts under, `bash` when it
/// is empty or `-` (`PROGRAM`).
pub fn startup_name(name: &[u8]) -> BString {
	if name.is_empty() || name == b"-" {
		BString::from("bash")
	} else {
		BString::from(name)
	}
}

/// bash's `shell_name`: what a `BASH_ARGV0` assignment made it, else the
/// name the shell started under ([`Kernel::own_name`]; a script's shell,
/// whose `$0` is the script, records its `argv[0]` at startup). The
/// prompt's `\s` shows its last part.
///
/// # Errors
///
/// A store failure reading the record.
pub fn shell_name(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
) -> Result<BString, StoreError> {
	Ok(match state::record(store, vp, Key::Misc(MiscKey::ShellName))? {
		Some(Record::Misc(name)) => name.clone(),
		_ => k.own_name(vp),
	})
}

/// The file of the innermost `.` level: what bash's parser names as its
/// input (`yy_input_name`) while it reads that file, the name as given.
pub fn source_file(vp: &Vproc) -> Option<&BString> {
	vp.calls.iter().rev().find_map(|c| match &c.kind {
		CallKind::Source { file, input, .. } => Some(input.as_ref().unwrap_or(file)),
		_ => None,
	})
}

/// bash's `yy_input_name` for the shell's own input: `-c` for the `-c`
/// string, else `$0` as it was when the shell set its input up (the
/// script's name, or standard input's: `with_input_from_buffered_stream`
/// with `dollar_vars[0]`), which a later `BASH_ARGV0` assignment does not
/// change.
///
/// # Errors
///
/// A store failure reading the run origin or the shell's name.
pub fn own_input_name(
	k: &Kernel,
	store: &mut dyn StateStore,
	vp: &Vproc,
) -> Result<BString, StoreError> {
	if matches!(
		state::record(store, vp, Key::Misc(MiscKey::RunOrigin))?,
		Some(Record::Misc(origin)) if origin.as_slice() == b"c"
	) {
		return Ok(BString::from("-c"));
	}
	main_file(k, store, vp)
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
/// `file` with its body on line `body` ([`body_line`]), called from `line`
/// with `args`, which `BASH_ARGV` gets under `extdebug` (after the
/// caller's positional parameters, once).
///
/// # Errors
///
/// A store failure reading `extdebug` or the positional parameters.
#[expect(clippy::too_many_arguments, reason = "the parts of one call-stack level")]
pub fn push_function(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	name: BString,
	file: BString,
	line: u32,
	body: u32,
	args: &[BString],
) -> Result<(), StoreError> {
	let argv = if state::option(&mut k.root, store, vp, OptId::Extdebug)? {
		// The caller's parameters: the frame is pushed, its scope not yet.
		let base = state::positional(&k.root, store, vp)?;
		init_argv(vp, || base);
		Some(args.to_vec())
	} else {
		None
	};
	let depth = vp.frames.len() as u32;
	vp.calls
		.push(Call { kind: CallKind::Function { name, file, line, argv, body }, depth });
	Ok(())
}

/// bash's `function_line_number`: the body line of the innermost function
/// call running (the `body` of its [`CallKind::Function`]); `None` outside
/// any.
pub fn function_line(vp: &Vproc) -> Option<u32> {
	vp.calls.iter().rev().find_map(|c| match c.kind {
		CallKind::Function { body, .. } => Some(body),
		_ => None,
	})
}

/// Record a `.` file the frame just pushed reads: `file` for `BASH_SOURCE`
/// (`input` the name as given when that is its full path), from `line`,
/// with arguments `args` (bash pushes the name as given onto `BASH_ARGV`
/// without arguments, the arguments under `extdebug`).
///
/// # Errors
///
/// A store failure reading `extdebug` or the positional parameters.
pub fn push_source(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	(file, input): (BString, Option<BString>),
	line: u32,
	args: &[BString],
	restore: Option<Box<SourceSave>>,
	argzero: Option<BString>,
) -> Result<(), StoreError> {
	let argv = if args.is_empty() {
		Some(vec![input.as_ref().unwrap_or(&file).clone()])
	} else if state::option(&mut k.root, store, vp, OptId::Extdebug)? {
		let base = state::positional(&k.root, store, vp)?;
		init_argv(vp, || base);
		Some(args.to_vec())
	} else {
		None
	};
	let depth = vp.frames.len() as u32;
	let kind = CallKind::Source { file, input, line, argv, restore, argzero };
	vp.calls.push(Call { kind, depth });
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

/// zsh `$0` inside a `.` file run under `FUNCTION_ARGZERO`, when no function
/// call is nearer: the file name as given. `None` when a function call
/// (or nothing) is the innermost level.
pub fn source_argzero(vp: &Vproc) -> Option<&BString> {
	vp.calls.iter().rev().find_map(|c| match &c.kind {
		CallKind::Source { argzero, .. } => Some(argzero.as_ref()),
		CallKind::Function { .. } => Some(None),
		CallKind::Args(_) => None,
	})?
}

/// The calls a subshell of `vp` starts with: all of them, none tied to its
/// own frames.
pub fn inherited(vp: &Vproc) -> Vec<Call> {
	vp.calls
		.iter()
		.map(|c| Call { kind: c.kind.clone(), depth: 0 })
		.collect()
}

/// The line the `.` file read by frame `frames - 1` was sourced from (its
/// RETURN trap's `$LINENO`).
pub fn source_line(vp: &Vproc, frames: usize) -> Option<u32> {
	vp.calls.iter().rev().find_map(|c| match c.kind {
		CallKind::Source { line, .. } if c.depth as usize == frames => Some(line),
		_ => None,
	})
}

/// Script line of a function body: where bash's DEBUG trap at the
/// function's entry and its RETURN trap report (`function_line_number`).
/// bash sets it to `function_bstart` as the definition is read
/// ([`Unit::fn_line`]: the line of the last function `{` read, which a
/// nested definition moves); a body without that record, its `{`.
pub fn body_line(u: &Unit) -> u32 {
	u.fn_line.unwrap_or_else(|| {
		u.ops
			.first()
			.and_then(|op| u.nodes.get(op.node as usize))
			.map_or(u.line, |n| u.line + n.line)
	})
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
				name: BString::from(name),
				file: BString::from("f.sh"),
				line: 3,
				argv: argv.map(|a| a.iter().map(|s| BString::from(*s)).collect()),
				body: 2,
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
