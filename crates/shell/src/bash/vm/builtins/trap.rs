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
	store::{Attrs, Key, KeyBuf, MiscKey, OptId, Record, StateStore, StoreError, Table, TrapKey},
	vm::{
		Kernel,
		exec::mode_of,
		proc::{FrameKind, ScriptKind, Vproc},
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
/// `gettrapnode` finds), and a removal removes it under any name. A
/// function that is not the trap ([`trap_off`]) stays: zsh's
/// `removetrap` removes a node only for a `ZSIG_FUNC` trap.
pub fn remove_trap_funcs(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	key: TrapKey,
	keep: Option<&[u8]>,
) {
	for name in func_names(key, root.platform()) {
		if keep == Some(name.as_slice()) {
			continue;
		}
		match state::record(store, vp, Key::Func(BStr::new(&name))) {
			Ok(Some(rec)) if trap_off(rec) => continue,
			Ok(_) => {},
			Err(err) => {
				root.fail(err);
				continue;
			},
		}
		state::store_record(root, store, vp, KeyBuf::Func(name), None);
	}
}

/// Whether `rec` is a `TRAPNAL` function that is not its signal's trap
/// ([`Attrs::ZSH_TRAP_OFF`]: zsh's `disable -f` cleared `ZSIG_FUNC`).
pub fn trap_off(rec: &Record) -> bool {
	matches!(rec, Record::Func { attrs, .. } if attrs.contains(Attrs::ZSH_TRAP_OFF))
}

/// zsh `gettrapnode`: the function that is the trap for `key` in `vp`,
/// the first of [`func_names`] defined (not one [`trap_off`]), passed to
/// `found` with its name; `None` when there is none.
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
			&& !trap_off(rec)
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
		Record::Trap { action, mode } => Some(ScopeExit::Text { action, mode }),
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

/// zsh `entersubsh` for `child`, a new zsh subshell. Without
/// `ESUB_KEEPTRAP` (`keep` false: `( … )`, `&`, `$( )`, `<( )`, a
/// coproc) it unsets every signal trap but the `ZSIG_FUNC` ones (the
/// `TRAPNAL` functions, and a signal caught with no function left:
/// [`NO_ACTION`]), ignored ones included unless `posixtraps` is set. With it
/// (`keep`: a pipeline stage) every trap stays, and a caught signal's trap runs
/// in the child, where bash's subshells reset it. Every signal's trap goes, as
/// in zsh after 5.9 (zsh-users/zsh@4616ea398a): zsh 5.9 keeps the trap of
/// its `SIGCOUNT`, signal 31 (`exec.c:1037` loops `sig < SIGCOUNT`), a
/// difference `process_signals` pins.
///
/// # Errors
///
/// A store failure reading the traps or the option.
pub fn zsh_enter_subshell(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	child: &mut Vproc,
	keep: bool,
) -> Result<(), StoreError> {
	let posixtraps = state::zsh_option(root, store, child, crate::bash::zshopt::ZshOpt::Posixtraps)?;
	for (key, rec) in state::listed_traps(root, store, child)? {
		let (KeyBuf::Trap(key @ TrapKey::Signal(_)), Record::Trap { action, .. }) = (key, rec) else {
			continue;
		};
		// A kept trap is the child's own: an inherited caught-signal trap
		// is hidden from a subshell ([`state::inherited_trap`]).
		if keep || no_action(&action) {
			child.own_traps = child.own_traps.with(key);
		} else if !(posixtraps && action.is_empty()) {
			state::store_record(root, store, child, KeyBuf::Trap(key), None);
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
			// Nor the caught state with no function ([`NO_ACTION`]):
			// `dosavetrap` saves no function (signals.c:859), and the
			// restore then unsets the trap (signals.c:1126, 1145).
			if false && matches!(&now, Some(Record::Trap { action, .. }) if no_action(action)) {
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
	let r = zsh_settrap(k, cx, vp, key, ZshTrap::Func(name, how))?;
	settrap_report(k, cx, vp, r);
	Ok(Some(key))
}

/// Report a host failure of [`zsh_settrap`].
fn settrap_report(
	k: &mut Kernel,
	cx: &mut crate::bash::vm::Cx<'_>,
	vp: &mut Vproc,
	r: Result<(), (Signal, std::io::Error)>,
) {
	if let Err((sig, err)) = r {
		let line = crate::bash::vm::exec::current_line(vp);
		k.diag(cx, vp, line, Diag::SignalSetup { sig, err });
	}
}

/// Set (`off`) or clear [`Attrs::ZSH_TRAP_OFF`] on function `name`:
/// `false` when there is no such function.
fn set_trap_off(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	name: &[u8],
	off: bool,
) -> Result<bool, StoreError> {
	let rec = state::record(store, vp, Key::Func(BStr::new(name)))?.cloned();
	let Some(Record::Func { mode, sticky, source, unit, attrs, file }) = rec else {
		return Ok(false);
	};
	let attrs = if off {
		attrs.with(Attrs::ZSH_TRAP_OFF)
	} else {
		attrs.without(Attrs::ZSH_TRAP_OFF)
	};
	let rec = Record::Func { mode, sticky, source, unit, attrs, file };
	state::store_record(root, store, vp, KeyBuf::Func(BString::from(name)), Some(rec));
	Ok(true)
}

/// Take function `name` off zsh's list of disabled functions (a removed
/// function is no longer listed).
fn drop_disabled(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	name: &[u8],
) -> Result<(), StoreError> {
	let Some(Record::Words(mut w)) =
		state::record(store, vp, Key::Misc(MiscKey::ZshDisabledFuncs))?.cloned()
	else {
		return Ok(());
	};
	if !w.iter().any(|n| n.as_slice() == name) {
		return Ok(());
	}
	w.retain(|n| n.as_slice() != name);
	let rec = (!w.is_empty()).then_some(Record::Words(w));
	state::store_record(root, store, vp, KeyBuf::Misc(MiscKey::ZshDisabledFuncs), rec);
	Ok(())
}

/// zsh `disableshfuncnode` for function `name` (`disable -f`): a
/// `TRAPNAL` function stays but is no longer its signal's trap (zsh
/// clears `ZSIG_FUNC`), and the signal's trap is unset (`unsettrap`,
/// which a `localtraps` function saves as no trap).
///
/// # Errors
///
/// A store failure reading the functions, the option or the scopes.
pub fn func_trap_disable(
	k: &mut Kernel,
	cx: &mut crate::bash::vm::Cx<'_>,
	vp: &mut Vproc,
	name: &[u8],
) -> Result<(), StoreError> {
	let Some(key) = func_key(name, k.engine.config().platform) else {
		return Ok(());
	};
	if !set_trap_off(&mut k.root, cx.store, vp, name, true)? {
		return Ok(());
	}
	let r = zsh_settrap(k, cx, vp, key, ZshTrap::Trap(None))?;
	settrap_report(k, cx, vp, r);
	Ok(())
}

/// zsh `enableshfuncnode` for function `name` (`enable -f`): for a
/// `TRAPNAL` function, `settrap(sig, NULL, ZSIG_FUNC)`, whose
/// `removetrap` first removes the function that is the trap now (this
/// one, when `dis_functions` or a definition left it the trap); a
/// function `disable -f` took off its signal becomes the trap again.
/// With none left zsh keeps the signal caught with nothing to run
/// (`dotrap` finds no function): [`NO_ACTION`]; `EXIT`, `ZERR` and `DEBUG`
/// have no trap.
///
/// # Errors
///
/// A store failure reading the functions, the option or the scopes.
pub fn func_trap_enable(
	k: &mut Kernel,
	cx: &mut crate::bash::vm::Cx<'_>,
	vp: &mut Vproc,
	name: &[u8],
) -> Result<(), StoreError> {
	let platform = k.engine.config().platform;
	let Some(key) = func_key(name, platform) else {
		return Ok(());
	};
	save_local(&mut k.root, cx.store, vp, key)?;
	if let Some(live) = find_func_trap(cx.store, vp, key, platform, |n, _| n)? {
		state::store_record(&mut k.root, cx.store, vp, KeyBuf::Func(live.clone()), None);
		drop_disabled(&mut k.root, cx.store, vp, &live)?;
	}
	let change = if set_trap_off(&mut k.root, cx.store, vp, name, false)? {
		ZshTrap::Func(name, FuncChange::Defined)
	} else if matches!(key, TrapKey::Signal(_)) {
		ZshTrap::Trap(Some(BString::from(NO_ACTION)))
	} else {
		ZshTrap::Trap(None)
	};
	let r = zsh_settrap(k, cx, vp, key, change)?;
	settrap_report(k, cx, vp, r);
	Ok(())
}

/// zsh `execfuncdef` for function `name` (`name () …`; not
/// `functions[name]=…`): for a `TRAPNAL` function `settrap`, then
/// `removetrapnode`, which removes a function of the signal `disable -f`
/// took off it and with it the trap just set (`removeshfuncnode` calls
/// `removetrap`). `true`: the new function is then not the trap (the
/// caller marks it, [`mark_trap_off`]).
///
/// # Errors
///
/// A store failure reading the functions, the option or the scopes.
pub fn funcdef_trap(
	k: &mut Kernel,
	cx: &mut crate::bash::vm::Cx<'_>,
	vp: &mut Vproc,
	name: &[u8],
) -> Result<bool, StoreError> {
	let platform = k.engine.config().platform;
	let Some(key) = func_key(name, platform) else {
		return Ok(false);
	};
	let mut off = Vec::new();
	for n in func_names(key, platform) {
		if matches!(state::record(cx.store, vp, Key::Func(BStr::new(&n)))?, Some(rec) if trap_off(rec))
		{
			off.push(n);
		}
	}
	func_changing(k, cx, vp, name, FuncChange::Defined)?;
	if off.is_empty() {
		return Ok(false);
	}
	for n in off {
		state::store_record(&mut k.root, cx.store, vp, KeyBuf::Func(n.clone()), None);
		drop_disabled(&mut k.root, cx.store, vp, &n)?;
	}
	let r = zsh_settrap(k, cx, vp, key, ZshTrap::Trap(None))?;
	settrap_report(k, cx, vp, r);
	Ok(true)
}

/// Mark the function `name` just defined as not its signal's trap
/// ([`funcdef_trap`]).
///
/// # Errors
///
/// A store failure reading the function.
pub fn mark_trap_off(
	root: &mut state::Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	name: &[u8],
) -> Result<(), StoreError> {
	set_trap_off(root, store, vp, name, true).map(|_| ())
}

/// The action of a zsh signal trap that is caught with nothing to run
/// (`ZSIG_FUNC` with no function left, [`func_trap_enable`]): the shell
/// lives on when it comes, a child gets the default action (a caught
/// signal's), and `trap` lists nothing. A text between NULs, which no
/// script writes as an action.
pub const NO_ACTION: &[u8] = b"\0ZSIG_FUNC\0";

/// Whether a trap's action is [`NO_ACTION`].
pub fn no_action(action: &[u8]) -> bool {
	action == NO_ACTION
}

/// What a zsh trap change sets ([`zsh_settrap`]).
enum ZshTrap<'a> {
	/// `trap` sets this action (`Some`) or removes the trap (`None`).
	Trap(Option<BString>),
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
	save_local(&mut k.root, cx.store, vp, key)?;
	let (keep, os_action, defined) = match &change {
		ZshTrap::Trap(action) => (None, action.as_ref().map(|a| a.as_bstr()), false),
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
		_ if host_keeps_ignored => Some(BString::default()),
		ZshTrap::Trap(action) => action,
		ZshTrap::Func(..) => return Ok(Ok(())),
	};
	if action.as_ref().is_some_and(|a| !a.is_empty()) {
		k.pseudo_traps.note(key);
	}
	let record = action.map(|action| Record::Trap { mode: mode_of(vp), action });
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

/// Every trap set (records and `TRAPNAL` functions), with zsh's number for
/// ordering; not a function that is not its signal's trap ([`trap_off`]).
/// `listing`: not the functions `disable -f` or `dis_functions` turned off
/// (`bin_trap` lists `gettrapnode(sig, 0)`, which skips them).
fn zsh_traps(ctx: &mut Ctx<'_, '_>, listing: bool) -> Result<Vec<(TrapKey, Record)>, super::Need> {
	let platform = ctx.k.engine.config().platform;
	let mut all = Vec::new();
	for (key, rec) in state::listed_traps(&ctx.k.root, ctx.cx.store, ctx.vp)? {
		if let (KeyBuf::Trap(key), rec @ Record::Trap { .. }) = (key, rec)
			&& key != TrapKey::Return
			&& !(listing && matches!(&rec, Record::Trap { action, .. } if no_action(action)))
		{
			all.push((key, rec));
		}
	}
	let off = if listing {
		match ctx.record(Key::Misc(MiscKey::ZshDisabledFuncs))? {
			Some(Record::Words(w)) => w.clone(),
			_ => Vec::new(),
		}
	} else {
		Vec::new()
	};
	for (key, rec) in state::scan(&ctx.k.root, ctx.cx.store, ctx.vp, Table::Func)? {
		if let (KeyBuf::Func(name), rec @ Record::Func { .. }) = (key, rec)
			&& let Some(key) = func_key(&name, platform)
			&& !off.contains(&name)
			&& !trap_off(&rec)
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
	action: Option<BString>,
) -> Result<bool, super::Need> {
	match zsh_settrap(ctx.k, ctx.cx, ctx.vp, key, ZshTrap::Trap(action))? {
		Ok(()) => Ok(true),
		Err((sig, err)) => {
			ctx.err(Diag::SignalSetup { sig, err });
			Ok(false)
		},
	}
}

/// zsh `unsettrap` for `key`: `removetrap` of a `TRAPNAL` name with no
/// trap function (`unfunction TRAPINT` unsets a `trap` action too).
///
/// # Errors
///
/// A store failure reading the option, the scopes or the trap.
pub fn zsh_unsettrap(ctx: &mut Ctx<'_, '_>, key: TrapKey) -> Result<(), super::Need> {
	zsh_change(ctx, key, None).map(|_| ())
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
		for (key, rec) in zsh_traps(ctx, true)? {
			match rec {
				Record::Trap { action, .. } => {
					let mut line = b"trap -- ".to_vec();
					line.extend_from_slice(&zsh_quote(&action));
					line.push(b' ');
					line.extend_from_slice(zsh_name(key, platform).as_bytes());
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
			let keys: Vec<TrapKey> = zsh_traps(ctx, false)?
				.into_iter()
				.map(|(key, _)| key)
				.collect();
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
	let mut status = 0;
	for spec in &args[1..] {
		let Some(key) = zsh_key(spec, platform) else {
			ctx.usage(format!("undefined signal: {}", spec.as_bstr()));
			return done(1);
		};
		if !zsh_change(ctx, key, Some(first.clone()))? {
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
		let record = effective.map(|action| Record::Trap { mode: mode_of(ctx.vp), action });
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
			let record = Record::Trap { mode: mode_of(child), action: BString::default() };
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
