//! The `trap` special builtin, and zsh's trap scopes.
//!
//! zsh parts are ported from zsh 5.9 `signals.c` and `builtin.c` (MIT-style
//! licence, Copyright (c) 1992-1997 Paul Falstad and the zsh development
//! group). In zsh a `TRAPNAL` function is the trap for `NAL` (zsh
//! `ZSIG_FUNC`): it lives in the function table only, and a `Record::Trap`
//! and that function exclude each other. A zsh function's scope
//! ([`crate::bash::store::ZshScope::traps`]) keeps the traps it replaced: its
//! caller's `EXIT` trap (always, unless `posixtraps`) and, under
//! `localtraps`, every trap it changed; they come back when it returns.

use bstr::{BStr, BString, ByteSlice};

use super::{Ctx, R, done, opts};
use crate::bash::{
	diag::Diag,
	signal::Signal,
	store::{Key, KeyBuf, MiscKey, OptId, Record, StateStore, StoreError, Table, TrapKey},
	syntax::{
		CompleteCommand, Features, List, NO_ALIASES, ParseError, Parser, Pos, PrintStyle, print_list,
	},
	vm::{
		Kernel,
		exec::{self, mode_of},
		proc::{FrameKind, ParseSnapshot, ScriptKind, Vproc},
		quote, state, untrapped,
	},
};

fn key(spec: &[u8], platform: crate::bash::ids::Platform) -> Option<TrapKey> {
	match spec.to_ascii_uppercase().as_slice() {
		b"0" | b"EXIT" => Some(TrapKey::Exit),
		b"ERR" => Some(TrapKey::Err),
		b"DEBUG" => Some(TrapKey::Debug),
		b"RETURN" => Some(TrapKey::Return),
		_ => Signal::parse_spec(spec, platform).map(TrapKey::Signal),
	}
}

fn name(key: TrapKey) -> String {
	match key {
		TrapKey::Signal(sig) => format!("SIG{sig}"),
		TrapKey::Exit => "EXIT".into(),
		TrapKey::Err => "ERR".into(),
		TrapKey::Debug => "DEBUG".into(),
		TrapKey::Return => "RETURN".into(),
	}
}

fn print(ctx: &mut Ctx<'_, '_>, key: TrapKey, action: &[u8]) {
	let mut line = b"trap -- ".to_vec();
	line.extend_from_slice(&quote::single(action));
	line.push(b' ');
	line.extend_from_slice(name(key).as_bytes());
	line.push(b'\n');
	ctx.out(&line);
}

/// The zsh functions that are the trap for `key`, in the order zsh's
/// `gettrapnode` looks for them: `TRAP` and zsh's name of the signal
/// ([`Signal::zsh_name`]: `TRAPINT`, `TRAPABRT`), then its alternate names
/// ([`Signal::zsh_alternates`]: `TRAPIOT` for `ABRT`, `TRAPIO` for `POLL`
/// on Linux), or `TRAPEXIT`, `TRAPZERR` then `TRAPERR` (zsh's `ERR` names
/// `ZERR`), `TRAPDEBUG`. None for bash's `RETURN`. A signal has one trap
/// function at a time, under one of these names ([`zsh_settrap`]).
pub fn func_names(key: TrapKey, platform: crate::bash::ids::Platform) -> Vec<BString> {
	match key {
		TrapKey::Signal(sig) => std::iter::once(sig.zsh_name(platform))
			.chain(sig.zsh_alternates(platform).iter().copied())
			.map(|name| BString::from(format!("TRAP{name}")))
			.collect(),
		TrapKey::Exit => vec![BString::from("TRAPEXIT")],
		TrapKey::Err => vec![BString::from("TRAPZERR"), BString::from("TRAPERR")],
		TrapKey::Debug => vec![BString::from("TRAPDEBUG")],
		TrapKey::Return => Vec::new(),
	}
}

/// The trap function `func_names` puts first: the one a saved trap is put
/// back as.
fn func_name(key: TrapKey, platform: crate::bash::ids::Platform) -> Option<BString> {
	func_names(key, platform).into_iter().next()
}

/// Remove the trap functions of `key` under each of its names but `keep`:
/// a definition replaces the signal's trap function under another name
/// (zsh's `settrap` calls `removetrap`, which removes the function
/// `gettrapnode` finds), and a removal removes it under any name.
pub fn remove_trap_funcs(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	key: TrapKey,
	keep: Option<&[u8]>,
) {
	for name in func_names(key, root.platform()) {
		if keep != Some(name.as_slice()) {
			state::store_record(root, store, vp, KeyBuf::Func(name), None);
		}
	}
}

/// zsh `gettrapnode`: the function that is the trap for `key` in `vp`,
/// the first of [`func_names`] defined, passed to `found` with its name;
/// `None` when there is none.
///
/// # Errors
///
/// A store failure reading the functions.
pub fn find_func_trap<T>(
	store: &mut dyn StateStore,
	vp: &Vproc,
	key: TrapKey,
	platform: crate::bash::ids::Platform,
	found: impl FnOnce(BString, &Record) -> T,
) -> Result<Option<T>, StoreError> {
	for name in func_names(key, platform) {
		if let Some(rec @ Record::Func { .. }) =
			state::record(store, vp, Key::Func(BStr::new(&name)))?
		{
			return Ok(Some(found(name, rec)));
		}
	}
	Ok(None)
}

/// The trap key a zsh function name makes a trap of (`TRAPINT` → `INT`,
/// `TRAPZERR` → ZERR, `TRAPIO` → `POLL` on Linux), if any: the signal
/// names zsh knows ([`Signal::from_zsh_name`]).
pub fn func_key(name: &[u8], platform: crate::bash::ids::Platform) -> Option<TrapKey> {
	let sig = name.strip_prefix(b"TRAP")?;
	match sig {
		b"EXIT" => Some(TrapKey::Exit),
		b"ZERR" | b"ERR" => Some(TrapKey::Err),
		b"DEBUG" => Some(TrapKey::Debug),
		_ => Signal::from_zsh_name(sig, platform, false).map(TrapKey::Signal),
	}
}

/// zsh's signal number of `key` (`$1` of a `TRAPNAL` function): `EXIT` is
/// 0, `ZERR` and `DEBUG` follow the real signals.
pub fn zsh_number(key: TrapKey, platform: crate::bash::ids::Platform) -> i32 {
	let count = if platform == crate::bash::Platform::MacOs {
		31
	} else {
		64
	};
	match key {
		TrapKey::Signal(sig) => i32::from(sig.number(platform)),
		TrapKey::Exit | TrapKey::Return => 0,
		TrapKey::Err => count + 1,
		TrapKey::Debug => count + 2,
	}
}

/// A zsh function's `EXIT` trap, run when the function has returned (zsh
/// `endtrapscope`).
pub enum ScopeExit {
	/// `trap ACTION EXIT`, set in `mode`.
	Text {
		/// The action.
		action: BString,
		/// The mode it was set in.
		mode:   crate::bash::ids::ModeId,
		/// How `trap` parsed it (the record's `parse`).
		parse:  Option<BString>,
	},
	/// A `TRAPEXIT` function (its record, already out of the table).
	Func(Record),
}

/// Whether the `EXIT` trap now set is POSIX-style (global, not scoped to
/// functions): set with `posixtraps` in effect (zsh `exit_trap_posix`;
/// approximated by the mode it was set in and the option now).
fn exit_posix(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &Vproc,
	rec: Option<&Record>,
) -> Result<bool, StoreError> {
	let mode_posix =
		matches!(rec, Some(Record::Trap { mode, .. }) if *mode != crate::bash::ids::ModeId::Zsh);
	Ok(mode_posix || state::zsh_option(root, store, vp, crate::bash::zshopt::ZshOpt::Posixtraps)?)
}

/// The trap record for `key` now and its `TRAPNAL` function: what a scope
/// saves (`None`: neither).
fn current(
	root: &state::Root,
	store: &mut dyn StateStore,
	vp: &Vproc,
	key: TrapKey,
) -> Result<Option<Record>, StoreError> {
	if let Some(rec @ Record::Trap { .. }) = state::record(store, vp, Key::Trap(key))? {
		return Ok(Some(rec.clone()));
	}
	find_func_trap(store, vp, key, root.platform(), |_, rec| rec.clone())
}

/// Remove the trap for `key`: its record and its `TRAPNAL` function.
fn clear(root: &mut state::Root, store: &mut dyn StateStore, vp: &mut Vproc, key: TrapKey) {
	state::store_record(root, store, vp, KeyBuf::Trap(key), None);
	remove_trap_funcs(root, store, vp, key, None);
}

/// Put `saved` (a trap record or a `TRAPNAL` function) back as the trap for
/// `key`, or none.
fn put(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	key: TrapKey,
	saved: Option<Record>,
) {
	clear(root, store, vp, key);
	match saved {
		Some(rec @ Record::Trap { .. }) => {
			state::store_record(root, store, vp, KeyBuf::Trap(key), Some(rec));
		},
		Some(rec @ Record::Func { .. }) => {
			if let Some(name) = func_name(key, root.platform()) {
				state::store_record(root, store, vp, KeyBuf::Func(name), Some(rec));
			}
		},
		_ => {},
	}
}

/// zsh `starttrapscope`, at the entry of a zsh function (not inside a
/// trap): the caller's `EXIT` trap is saved and removed, unless it is a
/// POSIX one. The returned list starts the function's
/// [`crate::bash::store::ZshScope::traps`].
///
/// # Errors
///
/// A store failure reading the trap or an option.
pub fn start_scope(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
) -> Result<Vec<(TrapKey, Option<Record>)>, StoreError> {
	if vp.trap_frames != 0 {
		return Ok(Vec::new());
	}
	let Some(rec) = current(root, store, vp, TrapKey::Exit)? else {
		return Ok(Vec::new());
	};
	if exit_posix(root, store, vp, Some(&rec))? {
		return Ok(Vec::new());
	}
	clear(root, store, vp, TrapKey::Exit);
	Ok(vec![(TrapKey::Exit, Some(rec))])
}

/// zsh `endtrapscope`'s first step, when a zsh function returns normally:
/// take the `EXIT` trap it set (not a POSIX one) out of the table, to run
/// once the function's scope is gone ([`end_scope`] then restores what
/// the function saved).
///
/// # Errors
///
/// A store failure reading the trap or an option.
pub fn take_scope_exit(
	k: &mut Kernel,
	cx: &mut crate::bash::vm::Cx<'_>,
	vp: &mut Vproc,
) -> Result<Option<ScopeExit>, StoreError> {
	let Some(rec) = current(&k.root, cx.store, vp, TrapKey::Exit)? else {
		return Ok(None);
	};
	if exit_posix(&mut k.root, cx.store, vp, Some(&rec))? {
		return Ok(None);
	}
	clear(&mut k.root, cx.store, vp, TrapKey::Exit);
	Ok(match rec {
		Record::Trap { action, .. } if action.is_empty() => None,
		Record::Trap { action, mode, parse, .. } => Some(ScopeExit::Text { action, mode, parse }),
		rec => Some(ScopeExit::Func(rec)),
	})
}

/// zsh `endtrapscope` when a zsh function's scope ends however it ends
/// (`pop_frame`): drop the `EXIT` trap it set (not a POSIX one; a normal
/// return took it out to run it already), then put back every trap it
/// saved (`traps`, from its [`crate::bash::store::ZshScope`]).
///
/// # Errors
///
/// A store failure reading the trap or an option.
pub fn end_scope(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	traps: Vec<(TrapKey, Option<Record>)>,
) -> Result<(), StoreError> {
	if vp.trap_frames == 0 {
		let rec = current(root, store, vp, TrapKey::Exit)?;
		if rec.is_some() && !exit_posix(root, store, vp, rec.as_ref())? {
			clear(root, store, vp, TrapKey::Exit);
		}
	}
	for (key, saved) in traps {
		put(root, store, vp, key, saved);
	}
	Ok(())
}

/// How a zsh subshell starts ([`zsh_enter_subshell`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ZshFork {
	/// A pipeline stage: `execcmd_fork`, whose `entersubsh` has
	/// `ESUB_KEEPTRAP`.
	Stage,
	/// `( … )`, `&`, a coproc: `execcmd_fork`.
	Command,
	/// `entersubsh` alone: `$( )`, `=( )`, `<( )`, `>( )` (`getoutput`,
	/// `getoutputfile`, `getproc`), and the last `( … )` of the code a
	/// process ends with, which zsh runs without a fork (`execcmd_exec`'s
	/// `last1`).
	Enter,
}

/// zsh `entersubsh` for `child`, a new zsh subshell started as `fork`
/// says. Without `ESUB_KEEPTRAP` (every fork but a pipeline stage) it
/// unsets every trap, `EXIT`'s too, but the `TRAPNAL` functions, ignored
/// ones included unless `posixtraps` is set. With it (a pipeline stage)
/// every trap stays, and a caught signal's trap runs in the child, where
/// bash's subshells reset it. Every signal's trap goes, as in zsh after
/// 5.9 (zsh-users/zsh@4616ea398a): zsh 5.9 keeps the trap of its
/// `SIGCOUNT`, signal 31 (`exec.c:1037` loops `sig < SIGCOUNT`), a
/// difference `process_signals` pins. `execcmd_fork` then drops the `EXIT`
/// trap whatever it was (`sigtrapped[SIGEXIT] = 0`, exec.c 2812): `trap`
/// lists none there, and a function's trap scope saves none to put back,
/// so only an `EXIT` trap the child sets runs when it ends. `entersubsh`
/// alone ([`ZshFork::Enter`]) keeps an ignored one under `posixtraps`.
///
/// # Errors
///
/// A store failure reading the traps or the option.
pub fn zsh_enter_subshell(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	child: &mut Vproc,
	fork: ZshFork,
) -> Result<(), StoreError> {
	let posixtraps = state::zsh_option(root, store, child, crate::bash::zshopt::ZshOpt::Posixtraps)?;
	for (key, rec) in state::listed_traps(root, store, child)? {
		let (KeyBuf::Trap(key), Record::Trap { action, .. }) = (key, rec) else {
			continue;
		};
		let ignored_kept = posixtraps && action.is_empty();
		match key {
			TrapKey::Exit if fork != ZshFork::Enter || !ignored_kept => {
				state::store_record(root, store, child, KeyBuf::Trap(key), None);
			},
			TrapKey::Signal(_) if fork == ZshFork::Stage => {
				child.own_traps = child.own_traps.with(key)
			},
			TrapKey::Signal(_) if !ignored_kept => {
				state::store_record(root, store, child, KeyBuf::Trap(key), None);
			},
			_ => {},
		}
	}
	Ok(())
}

/// zsh `removetrap`'s save: the trap for `key` is about to change (`trap`,
/// a `TRAPNAL` function defined or removed). Inside a zsh function with
/// `localtraps` the function's scope keeps the trap as it was, once.
///
/// # Errors
///
/// A store failure reading the option, the scopes or the trap.
pub fn save_local(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	key: TrapKey,
) -> Result<(), StoreError> {
	// `EXIT` is saved under native rules (not `posixtraps`): a function
	// replacing a POSIX `EXIT` trap puts it back when it ends (its caller's
	// native one `start_scope` saved already); other traps under
	// `localtraps`.
	let opt = if key == TrapKey::Exit {
		crate::bash::zshopt::ZshOpt::Posixtraps
	} else {
		crate::bash::zshopt::ZshOpt::Localtraps
	};
	if state::zsh_option(root, store, vp, opt)? == (key == TrapKey::Exit) {
		return Ok(());
	}
	for i in (0..state::scope_count(root, vp)).rev() {
		let Some(mut z) = state::scope_zsh(store, vp, i)? else {
			continue;
		};
		if !z.traps.iter().any(|(k, _)| *k == key) {
			let mut now = current(root, store, vp, key)?;
			// zsh `endtrapscope` restores only a trap with text: not the
			// ignored-on-entry `QUIT`.
			if let TrapKey::Signal(sig) = key
				&& matches!(&now, Some(Record::Trap { action, .. }) if action.is_empty())
				&& untrapped::names_hold(store, vp, MiscKey::ZshEntryIgnored, sig)?
			{
				now = None;
			}
			z.traps.push((key, now));
			state::set_scope_zsh(root, store, vp, i, Some(z));
		}
		break;
	}
	Ok(())
}

/// How a `TRAPNAL` function changes ([`func_changing`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FuncChange {
	/// Defined with a body: it replaces a `trap` action for its signal.
	Defined,
	/// Defined as an autoload stub.
	Autoloaded,
	/// Removed (`unfunction`, `unset -f`).
	Removed,
}

/// A zsh `TRAPNAL` function named `name` is about to change (`how`): zsh's
/// `settrap` (`unsettrap` for a removal) for its signal ([`zsh_settrap`]).
/// Without that a real signal ended the shell instead of calling the
/// function. `None` when `name` names no trap.
///
/// # Errors
///
/// A store failure reading the option, the scopes or the trap.
pub fn func_changing(
	k: &mut Kernel,
	cx: &mut crate::bash::vm::Cx<'_>,
	vp: &mut Vproc,
	name: &[u8],
	how: FuncChange,
) -> Result<Option<TrapKey>, StoreError> {
	let platform = k.engine.config().platform;
	let Some(key) = func_key(name, platform) else {
		return Ok(None);
	};
	if let Err((sig, err)) = zsh_settrap(k, cx, vp, key, ZshTrap::Func(name, how))? {
		let line = crate::bash::vm::exec::current_line(vp);
		k.diag(cx, vp, line, Diag::SignalSetup { sig, err });
	}
	Ok(Some(key))
}

/// What a zsh trap change sets ([`zsh_settrap`]).
enum ZshTrap<'a> {
	/// `trap` sets this action (`Some`, with how it parsed it: the
	/// record's `parse`, and whether under another name: its `alias`) or
	/// removes the trap (`None`).
	Trap(Option<(BString, Option<BString>, bool)>),
	/// The `TRAPNAL` function of this name changes.
	Func(&'a [u8], FuncChange),
}

/// zsh `settrap`/`unsettrap` for `key`, for `trap` and for a `TRAPNAL`
/// function alike: under `localtraps` the enclosing function saves the
/// trap ([`save_local`]); the signal's other trap functions go
/// ([`remove_trap_funcs`]); a signal the root held ignored, or recorded
/// as ignored on entry, is so no more ([`untrapped::release`]); the vproc
/// runs the trap as its own; a defined function replaces a `trap` action;
/// and the root asks the host for the signal's disposition
/// ([`untrapped::ask_host`]), recording the trap as ignored where the host
/// keeps the signal ignored. `Err` of the host's failure.
fn zsh_settrap(
	k: &mut Kernel,
	cx: &mut crate::bash::vm::Cx<'_>,
	vp: &mut Vproc,
	key: TrapKey,
	change: ZshTrap<'_>,
) -> Result<Result<(), (Signal, std::io::Error)>, StoreError> {
	crate::bash::vm::exec::free_held_traps(vp, key);
	save_local(&mut k.root, cx.store, vp, key)?;
	let (keep, os_action, defined) = match &change {
		ZshTrap::Trap(action) => (None, action.as_ref().map(|(a, ..)| a.as_bstr()), false),
		ZshTrap::Func(name, how) => {
			let live = *how != FuncChange::Removed;
			(live.then_some(*name), live.then(|| BStr::new(*name)), *how == FuncChange::Defined)
		},
	};
	remove_trap_funcs(&mut k.root, cx.store, vp, key, keep);
	if let TrapKey::Signal(sig) = key {
		untrapped::release(&mut k.root, cx.store, vp, sig)?;
	}
	vp.own_traps = vp.own_traps.with(key);
	if defined {
		state::store_record(&mut k.root, cx.store, vp, KeyBuf::Trap(key), None);
		k.pseudo_traps.note(key);
	}
	let mut host_keeps_ignored = false;
	if let TrapKey::Signal(sig) = key {
		match untrapped::ask_host(k, cx, vp, sig, os_action)? {
			Some(Ok(false)) => host_keeps_ignored = os_action.is_some(),
			Some(Err(err)) => return Ok(Err((sig, err))),
			Some(Ok(true)) | None => {},
		}
	}
	let action = match change {
		// Beside a function too: the signal stays ignored.
		_ if host_keeps_ignored => Some((BString::default(), None, false)),
		ZshTrap::Trap(action) => action,
		ZshTrap::Func(..) => return Ok(Ok(())),
	};
	if action.as_ref().is_some_and(|(a, ..)| !a.is_empty()) {
		k.pseudo_traps.note(key);
	}
	let record =
		action.map(|(action, parse, alias)| Record::Trap { mode: mode_of(vp), action, parse, alias });
	state::store_record(&mut k.root, cx.store, vp, KeyBuf::Trap(key), record);
	Ok(Ok(()))
}

/// zsh's trap key for `spec` (zsh `getsignum`): a number (0 is `EXIT`), a
/// signal name as zsh spells it (upper case, with or without `SIG`, one
/// of zsh's names or alternates: [`Signal::from_zsh_name`]), `EXIT`,
/// `ZERR` (or `ERR`), `DEBUG`. Anything else is not a signal (so `trap
/// int INT` takes `int` as the action).
fn zsh_key(spec: &[u8], platform: crate::bash::ids::Platform) -> Option<TrapKey> {
	if spec == b"0" {
		return Some(TrapKey::Exit);
	}
	if !spec.is_empty() && spec.iter().all(u8::is_ascii_digit) {
		return Signal::parse_spec(spec, platform).map(TrapKey::Signal);
	}
	let name = spec.strip_prefix(b"SIG").unwrap_or(spec);
	match name {
		b"EXIT" => Some(TrapKey::Exit),
		b"ZERR" | b"ERR" => Some(TrapKey::Err),
		b"DEBUG" => Some(TrapKey::Debug),
		_ => Signal::from_zsh_name(name, platform, false).map(TrapKey::Signal),
	}
}

/// Whether `spec` names `key` by one of its other names (zsh `bin_trap`:
/// not a number, nor zsh's own name with or without `SIG`), which sets
/// zsh's `ZSIG_ALIAS` ([`zsh_listed_name`]).
fn zsh_alias(spec: &[u8], key: TrapKey, platform: crate::bash::ids::Platform) -> bool {
	if spec.iter().all(u8::is_ascii_digit) {
		return false;
	}
	let name = spec.strip_prefix(b"SIG").unwrap_or(spec);
	name != zsh_name(key, platform).as_bytes()
}

/// zsh `getsigname` in listings: a trap set under another name
/// ([`zsh_alias`]) lists under the signal's first other name (`alt_sigs`:
/// `CLD`, `IO`, `ERR`), any other under zsh's own ([`zsh_name`]).
fn zsh_listed_name(key: TrapKey, alias: bool, platform: crate::bash::ids::Platform) -> String {
	let other = match key {
		_ if !alias => None,
		TrapKey::Signal(sig) => sig.zsh_alternates(platform).first().copied(),
		TrapKey::Err => Some("ERR"),
		_ => None,
	};
	other.map_or_else(|| zsh_name(key, platform), str::to_owned)
}

/// zsh's name of a trap in listings (`INT`, `EXIT`, `ZERR`, `DEBUG`;
/// [`Signal::zsh_name`]).
fn zsh_name(key: TrapKey, platform: crate::bash::ids::Platform) -> String {
	match key {
		TrapKey::Signal(sig) => sig.zsh_name(platform).to_owned(),
		TrapKey::Exit => "EXIT".into(),
		TrapKey::Err => "ZERR".into(),
		TrapKey::Debug => "DEBUG".into(),
		TrapKey::Return => "RETURN".into(),
	}
}

/// zsh `quotedzputs`: the text as is when nothing in it is special to the
/// shell, else single-quoted (`'` as `'\''`).
fn zsh_quote(text: &[u8]) -> Vec<u8> {
	const SPECIAL: &[u8] = b"#$^*()=|{}[]`<>?~;&\n\t \\'\"";
	if !text.is_empty() && !text.iter().any(|c| SPECIAL.contains(c)) {
		return text.to_vec();
	}
	let mut out = Vec::with_capacity(text.len() + 2);
	out.push(b'\'');
	for &c in text {
		if c == b'\'' {
			out.extend_from_slice(b"'\\''");
		} else {
			out.push(c);
		}
	}
	out.push(b'\'');
	out
}

/// zsh `parse_string(text, 1)`, which `trap` runs on the text it sets,
/// with the grammar switches and aliases of `snapshot`: its commands, or
/// the first parse error, lines counted from the text's first.
fn zsh_parse_trap(
	text: &[u8],
	snapshot: &ParseSnapshot,
) -> Result<Vec<CompleteCommand>, ParseError> {
	let feat = Features::from_bits(snapshot.features);
	let pos = Pos { offset: 0, line: 1 };
	let mut parser = match &snapshot.aliases {
		Some(a) => Parser::new(text, feat, a),
		None => Parser::new(text, feat, NO_ALIASES),
	}
	.with_pos(pos);
	let mut cmds = Vec::new();
	while let Some(r) = parser.next_command() {
		cmds.push(r?);
	}
	Ok(cmds)
}

/// The grammar switches and aliases in effect now.
fn zsh_parse_now(ctx: &mut Ctx<'_, '_>) -> Result<ParseSnapshot, super::Need> {
	let features = exec::features(ctx.k, ctx.cx.store, ctx.vp)?.bits();
	let aliases = super::alias_table(ctx.k, ctx.cx, ctx.vp)?;
	Ok(ParseSnapshot { features, aliases })
}

/// What `trap` keeps with a text it set (the record's `parse`), encoded:
/// the grammar switches it parsed with, and the aliases only when the text
/// used one (zsh expands them once, there, so none defined later does),
/// the reserved words `disable -r` turned off always.
fn zsh_parse_kept(mut snapshot: ParseSnapshot, cmds: &[CompleteCommand]) -> BString {
	if cmds.iter().all(|c| c.aliases.is_empty()) {
		snapshot.aliases = snapshot.aliases.and_then(super::Aliases::without_aliases);
	}
	BString::from(postcard::to_allocvec(&snapshot).unwrap_or_default())
}

/// The text `trap` lists for a trap's `action`, parsed as `parse` (the
/// record's) says: zsh keeps the parsed code and prints it back
/// (`getpermtext`), one command per line, as `functions` prints a body.
fn zsh_trap_text(
	ctx: &mut Ctx<'_, '_>,
	action: &[u8],
	parse: Option<&BString>,
) -> Result<Vec<u8>, super::Need> {
	let snapshot = match parse.and_then(|p| postcard::from_bytes::<ParseSnapshot>(p).ok()) {
		Some(s) => s,
		None => zsh_parse_now(ctx)?,
	};
	let Ok(cmds) = zsh_parse_trap(action, &snapshot) else {
		return Ok(action.to_vec());
	};
	let mut out = Vec::new();
	for cmd in &cmds {
		if !out.is_empty() {
			out.push(b'\n');
		}
		out.extend(print_list(List::at(&cmd.tree, cmd.root.index()), PrintStyle::Zsh));
	}
	Ok(out)
}

/// Every trap set (records and `TRAPNAL` functions), with zsh's number for
/// ordering.
fn zsh_traps(ctx: &mut Ctx<'_, '_>) -> Result<Vec<(TrapKey, Record)>, super::Need> {
	let platform = ctx.k.engine.config().platform;
	let mut all = Vec::new();
	for (key, rec) in state::listed_traps(&ctx.k.root, ctx.cx.store, ctx.vp)? {
		if let (KeyBuf::Trap(key), rec @ Record::Trap { .. }) = (key, rec)
			&& key != TrapKey::Return
		{
			all.push((key, rec));
		}
	}
	for (key, rec) in state::scan(&ctx.k.root, ctx.cx.store, ctx.vp, Table::Func)? {
		if let (KeyBuf::Func(name), rec @ Record::Func { .. }) = (key, rec)
			&& let Some(key) = func_key(&name, platform)
		{
			all.push((key, rec));
		}
	}
	all.sort_by_key(|(key, _)| zsh_number(*key, platform));
	Ok(all)
}

/// Set (`Some`) or remove (`None`) the trap for `key` in zsh (`settrap`,
/// `unsettrap`: [`zsh_settrap`]).
fn zsh_change(
	ctx: &mut Ctx<'_, '_>,
	key: TrapKey,
	action: Option<(BString, Option<BString>, bool)>,
) -> Result<bool, super::Need> {
	match zsh_settrap(ctx.k, ctx.cx, ctx.vp, key, ZshTrap::Trap(action))? {
		Ok(()) => Ok(true),
		Err((sig, err)) => {
			ctx.err(Diag::SignalSetup { sig, err });
			Ok(false)
		},
	}
}

/// zsh `trap` (`bin_trap`): without arguments list every trap (`trap --
/// ACTION NAME`, or a `TRAPNAL` function's text) in signal order; `trap
/// [-] SIG …` (a first argument that is a signal, or `-`) removes the
/// traps, `trap -` alone all of them; `trap ACTION SIG …` sets them. An
/// unknown signal is `undefined signal: X` (status 1).
pub fn zsh_trap(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	let platform = ctx.k.engine.config().platform;
	let args = match args.first() {
		Some(a) if a.as_slice() == b"--" => &args[1..],
		_ => args,
	};
	let Some(first) = args.first() else {
		for (key, rec) in zsh_traps(ctx)? {
			match rec {
				Record::Trap { action, parse, alias, .. } => {
					let action = zsh_trap_text(ctx, &action, parse.as_ref())?;
					let mut line = b"trap -- ".to_vec();
					line.extend_from_slice(&zsh_quote(&action));
					line.push(b' ');
					line.extend_from_slice(zsh_listed_name(key, alias, platform).as_bytes());
					line.push(b'\n');
					ctx.out(&line);
				},
				Record::Func { source, .. } => {
					let mut text = source.to_vec();
					text.push(b'\n');
					ctx.out(&text);
				},
				_ => {},
			}
		}
		return done(0);
	};
	if first.as_slice() == b"-" || zsh_key(first, platform).is_some() {
		let specs = if first.as_slice() == b"-" {
			&args[1..]
		} else {
			args
		};
		if specs.is_empty() {
			let keys: Vec<TrapKey> = zsh_traps(ctx)?.into_iter().map(|(key, _)| key).collect();
			for key in keys {
				zsh_change(ctx, key, None)?;
			}
			return done(0);
		}
		for spec in specs {
			let Some(key) = zsh_key(spec, platform) else {
				ctx.usage(format!("undefined signal: {}", spec.as_bstr()));
				return done(1);
			};
			zsh_change(ctx, key, None)?;
		}
		return done(0);
	}
	// zsh parses the text once, here (aliases expand then): a parse error
	// sets no trap and keeps the ones there were.
	let parse = if first.is_empty() {
		None
	} else {
		let now = zsh_parse_now(ctx)?;
		match zsh_parse_trap(first, &now) {
			Ok(cmds) => Some(zsh_parse_kept(now, &cmds)),
			Err(_) if true => None,
			Err(e) => {
				// The parser's warning (`defining function based on alias`)
				// comes first, as for any zsh parse error.
				if let Some(w) = e.detail() {
					ctx.diag(Diag::ZshAtLine { line: w.line, msg: BString::from(w.bash_msg) });
				}
				ctx.diag(Diag::ZshAtLine { line: e.line, msg: BString::from(e.bash_msg()) });
				ctx.usage("couldn't parse trap command");
				return done(1);
			},
		}
	};
	let mut status = 0;
	for spec in &args[1..] {
		let Some(key) = zsh_key(spec, platform) else {
			ctx.usage(format!("undefined signal: {}", spec.as_bstr()));
			return done(1);
		};
		let alias = zsh_alias(spec, key, platform);
		if !zsh_change(ctx, key, Some((first.clone(), parse.clone(), alias)))? {
			status = 1;
		}
	}
	done(status)
}

pub(super) fn trap(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	// bash parses `-l`, `-p` and `-P` with `internal_getopt`; anything else
	// is an invalid option with the usage line.
	let o = match opts(ctx, args, b"lpP", b"", false) {
		Ok(o) => o,
		Err(st) => return done(st),
	};
	let (printing, action_only) = (o.has(b'p'), o.has(b'P'));
	let args = o.rest;
	if printing && action_only {
		ctx.usage("cannot specify both -p and -P");
		return done(2);
	}
	if action_only && args.is_empty() {
		ctx.usage("-P requires at least one signal name");
		return done(2);
	}
	if o.has(b'l') {
		// The same table as `kill -l` (bash's `display_signal_list`).
		return super::kill::list(ctx, &[]);
	}
	if args.is_empty() {
		let mut records = state::listed_traps(&ctx.k.root, ctx.cx.store, ctx.vp)?;
		let platform = ctx.k.engine.config().platform;
		records.sort_by_key(|(key, _)| match key {
			KeyBuf::Trap(TrapKey::Exit) => 0,
			KeyBuf::Trap(TrapKey::Signal(sig)) => u16::from(sig.number(platform)),
			KeyBuf::Trap(TrapKey::Debug) => 256,
			KeyBuf::Trap(TrapKey::Err) => 257,
			KeyBuf::Trap(TrapKey::Return) => 258,
			_ => 259,
		});
		for (key, rec) in records {
			if let (KeyBuf::Trap(key), Record::Trap { action, .. }) = (key, rec) {
				print(ctx, key, &action);
			}
		}
		return done(0);
	}
	let platform = ctx.k.engine.config().platform;
	if printing || action_only {
		let listed = state::listed_traps(&ctx.k.root, ctx.cx.store, ctx.vp)?;
		let mut status = 0;
		for spec in args {
			let Some(key) = key(spec, platform) else {
				ctx.diag(Diag::InvalidSignal { cmd: "trap".into(), spec: spec.clone() });
				status = 1;
				continue;
			};
			let found = listed.iter().find(|(k, _)| *k == KeyBuf::Trap(key));
			if let Some((_, Record::Trap { action, .. })) = found {
				if action_only {
					// `-P`: the action alone (bash's `DISP_ACTIONONLY`).
					let mut line = action.to_vec();
					line.push(b'\n');
					ctx.out(&line);
				} else {
					print(ctx, key, action);
				}
			}
		}
		return done(status);
	}
	// bash `trap_builtin`: a lone signal number (or, outside posix mode, a
	// lone signal name) resets it; otherwise the first word is the action
	// (`-` resets), and an action without signals is a usage error.
	let first = &args[0];
	let is_signal = |s: &[u8]| key(s, platform).is_some();
	let lone_name = args.len() == 1
		&& !first.is_empty()
		&& first.as_slice() != b"-"
		&& is_signal(first)
		&& !ctx.option(OptId::Posix)?;
	let (action, specs) =
		if (!first.is_empty() && first.iter().all(u8::is_ascii_digit) && is_signal(first))
			|| lone_name
		{
			(None, args)
		} else {
			let specs = &args[1..];
			if specs.is_empty() {
				ctx.builtin_usage();
				return done(2);
			}
			((first.as_slice() != b"-").then(|| first.clone()), specs)
		};
	let hard_ignored = match ctx.vp.image {
		Some(_) => match ctx.record(Key::Misc(MiscKey::HardIgnored))? {
			Some(Record::Words(names)) => names,
			_ => Vec::new(),
		},
		None => Vec::new(),
	};
	// bash `free_trap_strings`: a subshell that changes a trap stops
	// listing the caught-signal traps it inherited, and its trap strings
	// are no longer to reset (trap.def:205-209,
	// `OwnTraps::reset_pending`).
	ctx.vp.own_traps = ctx.vp.own_traps.with_reset_pending(false);
	if ctx.vp.parent.is_some() {
		let inherited: Vec<KeyBuf> = state::listed_traps(&ctx.k.root, ctx.cx.store, ctx.vp)?
			.into_iter()
			.filter(
				|(key, r)| matches!(key, KeyBuf::Trap(key) if state::inherited_trap(ctx.vp, *key, Some(r))),
			)
			.map(|(key, _)| key)
			.collect();
		for key in inherited {
			ctx.store_record(key, None);
		}
	}
	let mut status = 0;
	for spec in specs {
		let Some(key) = key(spec, platform) else {
			ctx.diag(Diag::InvalidSignal { cmd: "trap".into(), spec: spec.clone() });
			status = 1;
			continue;
		};
		// A signal ignored when this (new) shell started stays ignored.
		if let TrapKey::Signal(sig) = key
			&& hard_ignored
				.iter()
				.any(|n| n.as_slice() == sig.to_string().as_bytes())
		{
			continue;
		}
		let mut effective = action.clone();
		if let TrapKey::Signal(sig) = key {
			// The root shell's OS disposition follows its traps (signals
			// ignored on entry stay ignored, as in a non-interactive bash).
			match untrapped::ask_host(ctx.k, ctx.cx, ctx.vp, sig, effective.as_ref().map(BStr::new))? {
				Some(Ok(false)) => effective = Some(BString::default()),
				Some(Err(err)) => {
					ctx.err(Diag::SignalSetup { sig, err });
					status = 1;
					continue;
				},
				Some(Ok(true)) | None => {},
			}
		}
		// bash 5.3 `restore_default_signal`: `trap - SIG` before any trap for a
		// signal an asynchronous command ignores gives it its default back
		// (Posix interpretation 751, [`Vproc::async_ignored`]); after a trap,
		// it puts the ignore back.
		if let (TrapKey::Signal(sig), None) = (key, &effective)
			&& ctx.vp.async_ignored.has(sig)
			&& ctx.record(Key::Trap(key))?.is_none()
		{
			ctx.vp.async_ignored = ctx.vp.async_ignored.without(sig);
		}
		let record = effective.map(|action| Record::Trap {
			mode: mode_of(ctx.vp),
			action,
			parse: None,
			alias: false,
		});
		// The innermost function (for DEBUG also `.` file) and the vproc
		// now run it as their own rather than an inherited trap.
		ctx.vp.own_traps = ctx.vp.own_traps.with(key);
		if let Some(frame) = ctx.vp.frames.iter_mut().rev().find(|f| {
			matches!(f.kind, FrameKind::Function { .. })
				|| (key == TrapKey::Debug
					&& matches!(f.kind, FrameKind::Script { what: ScriptKind::Source, .. }))
		}) {
			match key {
				TrapKey::Debug => frame.debug_trap_local = true,
				TrapKey::Err => frame.err_trap_local = true,
				TrapKey::Return => frame.return_trap_local = true,
				TrapKey::Exit | TrapKey::Signal(_) => {},
			}
		}
		let has_action = matches!(&record, Some(Record::Trap { action, .. }) if !action.is_empty());
		if has_action {
			ctx.k.pseudo_traps.note(key);
		}
		ctx.store_record(KeyBuf::Trap(key), record);
		if has_action && key == TrapKey::Exit {
			untrapped::bash_exit_trap_set(ctx.k, ctx.cx, ctx.vp)?;
		}
	}
	done(status)
}

/// bash: a new shell (a script run as `ENOEXEC`) cannot trap or reset the
/// signals ignored when it starts. Records in `child` the signals `parent`
/// ignores, by a `''` trap or as an asynchronous command
/// ([`exec::async_ignored`](crate::bash::vm::exec)), as hard-ignored; a bash
/// `child` also holds a `''` trap for each, as a bash started with them
/// ignored lists them (`trap -- '' SIGINT`), ignores them itself, and
/// starts its programs with them ignored. The nested shell's `fresh_shell`
/// (also a script run as `ENOEXEC`) calls it on the child it creates.
/// `async_int`: the asynchronous ignore of `INT` reaches `child` (a script
/// a fork inside the job runs gets `INT` back at its default, `QUIT` still
/// ignored: `nested::start_script`).
///
/// # Errors
///
/// A store failure reading the parent's traps.
pub fn hard_ignore(
	k: &mut Kernel,
	store: &mut dyn StateStore,
	parent: &Vproc,
	child: &mut Vproc,
	async_int: bool,
) -> Result<(), StoreError> {
	let mut sigs: Vec<Signal> = state::scan(&k.root, store, parent, Table::Trap)?
		.into_iter()
		.filter_map(|(key, rec)| match (key, rec) {
			(KeyBuf::Trap(TrapKey::Signal(sig)), Record::Trap { action, .. }) if action.is_empty() => {
				Some(sig)
			},
			_ => None,
		})
		.collect();
	for sig in [Signal::Int, Signal::Quit] {
		if (sig != Signal::Int || async_int)
			&& !sigs.contains(&sig)
			&& super::super::exec::async_ignored(store, parent, sig, true)?
		{
			sigs.push(sig);
		}
	}
	if sigs.is_empty() {
		return Ok(());
	}
	// fresh_shell's overlay shows the root's `''` traps, not those of a
	// subshell `parent` nor its asynchronous ignore.
	if child.mode.dialect() != crate::bash::ids::Dialect::Zsh {
		for &sig in &sigs {
			let record = Record::Trap {
				mode:   mode_of(child),
				action: BString::default(),
				parse:  None,
				alias:  false,
			};
			state::store_record(
				&mut k.root,
				store,
				child,
				KeyBuf::Trap(TrapKey::Signal(sig)),
				Some(record),
			);
		}
	}
	let names = sigs
		.iter()
		.map(|sig| BString::from(sig.to_string()))
		.collect();
	state::store_record(
		&mut k.root,
		store,
		child,
		KeyBuf::Misc(MiscKey::HardIgnored),
		Some(Record::Words(names)),
	);
	Ok(())
}
