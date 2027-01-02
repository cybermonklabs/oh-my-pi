//! zsh `kill`: a port of zsh 5.9 `jobs.c` `bin_kill` (signal operand
//! forms, `kill -l`, the per-operand status count and messages) over the
//! engine's signalling of jobs, virtual processes and OS pids
//! ([`super::kill::target`]).
//!
//! Ported from zsh 5.9 (MIT-style licence, Copyright (c) 1992-1997 Paul
//! Falstad and the zsh development group).

use bstr::{BString, ByteSlice};

use super::{
	Control, Ctx, Need, Outcome, R, done,
	kill::{Send, TargetError, target},
	zsh_args::isset,
};
use crate::bash::{
	ControlHandle, Platform, SigTarget, Signal, diag,
	store::{Key, Record, TrapKey},
	vm::proc::{JobState, Transfer},
	zshopt::ZshOpt,
};

/// zsh `SIGCOUNT`: the signals `kill -l` lists (`$signals[2,32]`).
const SIGCOUNT: i64 = 31;

/// zsh `sigs[n]` for `1 <= n <= SIGCOUNT` (as `$signals`): zsh's name of
/// the signal ([`Signal::zsh_name`]).
fn sig_name(n: i64, platform: Platform) -> String {
	u8::try_from(n)
		.ok()
		.and_then(|n| Signal::from_number(n, platform))
		.map_or_else(|| format!("SIG{n}"), |s| s.zsh_name(platform).to_owned())
}

/// The signal number `name` (without `SIG`) names in `sigs`, then zsh's
/// `alt_sigs` ([`Signal::from_zsh_name`]; `ERR` names zsh's `SIGZERR`,
/// past `SIGCOUNT`, so never a signal here).
fn sig_number(name: &[u8], platform: Platform, nocase: bool) -> Option<i64> {
	Signal::from_zsh_name(name, platform, nocase)
		.map(|s| i64::from(s.number(platform)))
		.filter(|n| (1..=SIGCOUNT).contains(n))
}

/// zsh `zstrtol(s, &end, 10)`: blanks, a sign, decimal digits; the value
/// and the length consumed (0 when no digit followed the sign).
fn zstrtol(s: &[u8]) -> (i64, usize) {
	let mut i = s.iter().take_while(|&&c| c == b' ' || c == b'\t').count();
	let neg = s.get(i) == Some(&b'-');
	if neg || s.get(i) == Some(&b'+') {
		i += 1;
	}
	let mut v: u64 = 0;
	while let Some(&c) = s.get(i).filter(|c| c.is_ascii_digit()) {
		v = v.wrapping_mul(10).wrapping_add(u64::from(c - b'0'));
		i += 1;
	}
	let v = v.cast_signed();
	(if neg { v.wrapping_neg() } else { v }, i)
}

/// zsh `isanum`: nonempty, only `-` and digits.
fn isanum(s: &[u8]) -> bool {
	!s.is_empty() && s.iter().all(|&c| c == b'-' || c.is_ascii_digit())
}

/// C `atoi` (`strtol` saturating to `long`, then truncated to `int`).
fn atoi(s: &[u8]) -> i32 {
	let neg = s.first() == Some(&b'-');
	let digits = s
		.get(usize::from(neg || s.first() == Some(&b'+'))..)
		.unwrap_or_default();
	let mut v: i64 = 0;
	for &c in digits.iter().take_while(|c| c.is_ascii_digit()) {
		v = v.saturating_mul(10).saturating_add(i64::from(c - b'0'));
	}
	let v = if neg { v.saturating_neg() } else { v };
	v as i32
}

/// zsh's `%e`: the error text with a lower-case first letter.
fn errtext(e: &std::io::Error) -> String {
	let mut m = diag::strerror(e).to_string();
	if let Some(c) = m.get_mut(..1) {
		c.make_ascii_lowercase();
	}
	m
}

/// `kill -l sig…`: names for numbers (wait statuses map to their signal),
/// numbers for names.
fn list(ctx: &mut Ctx<'_, '_>, args: &[BString], platform: Platform) -> R {
	let mut status = 0;
	for arg in args {
		let (v, end) = zstrtol(arg);
		let rest = &arg[end..];
		if end == 0 || !arg[..end].iter().any(u8::is_ascii_digit) {
			let name = rest.strip_prefix(b"SIG").unwrap_or(rest);
			if let Some(n) = sig_number(name, platform, true) {
				ctx.out(format!("{n}\n").as_bytes());
			} else {
				ctx.usage(format!("unknown signal: SIG{}", name.as_bstr()));
				status += 1;
			}
		} else if !rest.is_empty() {
			ctx.usage(format!("unknown signal: SIG{}", rest.as_bstr()));
			status += 1;
		} else {
			let mut sig = i64::from(v as i32);
			let low = sig & 0x7f;
			if low != 0 && low != 0x7f {
				sig = low;
			} else if sig & 0xff == 0x7f {
				sig = (sig >> 8) & 0xff;
			}
			if (1..=SIGCOUNT).contains(&sig) {
				ctx.out(format!("{}\n", sig_name(sig, platform)).as_bytes());
			} else {
				ctx.out(format!("{sig}\n").as_bytes());
			}
		}
	}
	done(status)
}

/// zsh `bin_kill`: `kill [-sig | -s name | -n num] pid|%job…`, `kill -l
/// [sig…]`. The status counts the operands that failed.
///
/// zsh queues the signals while it reads the operands (`queue_signals`)
/// and handles them after (`unqueue_signals`): a signal sent to the shell
/// itself whose trap runs code runs that trap then, once per such operand,
/// inside the command, after the messages `kill` wrote. `kill` runs again
/// once those are out ([`Control::Resume`]), and after each trap, a frame
/// it pushes ([`Ctx::resumed`] runs); it ends with its status and what a
/// trap's `return` left ([`Ctx::carried`]).
pub fn kill(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	let platform = ctx.k.engine.config().platform;
	let mut sig = i64::from(Signal::Term.number(platform));
	let mut rest = args;
	if let Some(a) = rest.first()
		&& a.first() == Some(&b'-')
	{
		let a1 = a.get(1).copied();
		if a1.is_some_and(|c| c.is_ascii_digit()) {
			let (v, end) = zstrtol(&a[1..]);
			if 1 + end != a.len() {
				ctx.usage(format!("invalid signal number: {}", a.as_bstr()));
				return done(1);
			}
			sig = v;
		} else if a1 != Some(b'-') || a.len() > 2 {
			if a.as_slice() == b"-l" {
				if rest.len() > 1 {
					return list(ctx, &rest[1..], platform);
				}
				let names: Vec<String> = (1..=SIGCOUNT).map(|n| sig_name(n, platform)).collect();
				ctx.out(format!("{}\n", names.join(" ")).as_bytes());
				return done(0);
			}
			if a.as_slice() == b"-n" {
				let Some(n) = rest.get(1) else {
					ctx.usage("-n: argument expected");
					return done(1);
				};
				rest = &rest[1..];
				let (v, end) = zstrtol(n);
				if end != n.len() {
					ctx.usage(format!("invalid signal number: {}", n.as_bstr()));
					return done(1);
				}
				sig = v;
			} else {
				let signame: &[u8] = if a.as_slice() == b"-s" {
					let Some(n) = rest.get(1) else {
						ctx.usage("-s: argument expected");
						return done(1);
					};
					rest = &rest[1..];
					n
				} else {
					&a[1..]
				};
				if signame.is_empty() {
					ctx.usage("-: signal name expected");
					return done(1);
				}
				let upper = signame.to_ascii_uppercase();
				let name = upper.strip_prefix(b"SIG").unwrap_or(&upper);
				sig = if name == b"0" {
					0
				} else if let Some(n) = sig_number(name, platform, false) {
					n
				} else {
					ctx.usage(format!("unknown signal: SIG{}", name.as_bstr()));
					ctx.usage("type kill -l for a list of signals");
					return done(1);
				};
			}
		}
		rest = &rest[1..];
	}
	// The standard `-` and `--` option breaks.
	if let Some(a) = rest.first()
		&& a.first() == Some(&b'-')
		&& matches!(a.get(1), None | Some(b'-'))
	{
		rest = &rest[1..];
	}
	if rest.is_empty() {
		ctx.usage("not enough arguments");
		return done(1);
	}
	let posix = isset(ctx, ZshOpt::Posixbuiltins)?;
	let send = match u8::try_from(sig) {
		Ok(0) => Some(Send::Probe),
		Ok(n) => Signal::from_number(n, platform).map(Send::Signal),
		Err(_) => None,
	};
	if ctx.resumed > 0 {
		return resume_traps(ctx, rest, send.and_then(Send::signal));
	}
	// Whether a signal to the shell itself runs its trap inside `kill`.
	let hold = match send.and_then(Send::signal) {
		Some(s) if self_operands(ctx, rest) > 0 => runs_trap(ctx, s)?,
		_ => false,
	};
	// The job a `%n` names is judged by its state, and a pid by whether that
	// process ended: the exits already available count first (see bash
	// `kill`).
	if rest.iter().any(|a| a.first() == Some(&b'%') || isanum(a)) {
		super::jobs::take_in_exits(ctx)?;
	}
	let mut status: i32 = 0;
	let mut held: u32 = 0;
	for arg in rest {
		let is_job = arg.first() == Some(&b'%');
		if !is_job && !isanum(arg) {
			ctx.usage(format!("illegal pid: {}", arg.as_bstr()));
			status += 1;
			continue;
		}
		let Some(send) = send else {
			// `kill(2)` refuses the number before looking at the target.
			if is_job && super::zsh_jobs::getjob(ctx, arg, posix).is_none() {
				status += 1;
				continue;
			}
			// `EINVAL`.
			ctx.usage(format!("kill {} failed: invalid argument", arg.as_bstr()));
			status += 1;
			continue;
		};
		let operand = if is_job {
			arg.clone()
		} else {
			BString::from(atoi(arg).to_string())
		};
		let failed = match target(ctx, &operand, send, Some(posix)) {
			Ok(Some(t)) => {
				let own = t == SigTarget::Vpid(ctx.vp.vpid);
				if own && send == Send::Signal(Signal::Chld) {
					// zsh's handler takes a `CHLD` the shell sends itself and
					// runs no trap: it runs that trap as a job ends (`zhandler`,
					// `update_job`).
				} else if hold && own {
					held += 1;
				} else if let Some(s) = send.signal() {
					let ctl = ControlHandle(ctx.k.ctl.clone());
					ctl.signal(t, s);
					// A stopped job is continued after a signal that does
					// not stop it.
					if let SigTarget::Job(id) = t
						&& ctx
							.vp
							.jobs
							.iter()
							.any(|j| j.id == id && matches!(j.state, JobState::Stopped(_)))
						&& !matches!(
							s,
							Signal::Kill
								| Signal::Cont
								| Signal::Tstp
								| Signal::Ttou
								| Signal::Ttin
								| Signal::Stop
						) {
						ctl.signal(t, Signal::Cont);
					}
				}
				None
			},
			Ok(None) => None,
			Err(TargetError::Reported) => {
				status += 1;
				continue;
			},
			Err(TargetError::Host(e)) => Some(errtext(&e)),
			// `ESRCH`.
			Err(
				TargetError::NoSuchJob
				| TargetError::GroupGone(_)
				| TargetError::NoSuchProcess
				| TargetError::NotAnId,
			) => Some("no such process".to_owned()),
		};
		if let Some(msg) = failed {
			ctx.usage(format!("kill {} failed: {msg}", arg.as_bstr()));
			status += 1;
		}
	}
	let status = if status < 126 { status } else { 1 };
	if held > 0 {
		return Ok(Outcome { status, control: Control::Resume });
	}
	done(status)
}

/// Whether a trap that runs code is set for `sig` in the shell: a `trap`
/// action that is not empty, or a `TRAPNAL` function (zsh `ZSIG_TRAPPED`,
/// `ZSIG_FUNC`). `KILL` and `STOP` have none.
fn runs_trap(ctx: &mut Ctx<'_, '_>, sig: Signal) -> Result<bool, Need> {
	if matches!(sig, Signal::Kill | Signal::Stop) {
		return Ok(false);
	}
	let key = TrapKey::Signal(sig);
	if let Some(Record::Trap { action, .. }) = ctx.record(Key::Trap(key))? {
		return Ok(!action.is_empty());
	}
	let platform = ctx.k.engine.config().platform;
	Ok(super::trap::find_func_trap(ctx.cx.store, ctx.vp, key, platform, |_, _| ())?.is_some())
}

/// How many pid operands name the shell running `kill` (as [`target`]
/// resolves them): `$$` in the root, or the vproc's own pid.
fn self_operands(ctx: &Ctx<'_, '_>, rest: &[BString]) -> usize {
	let base = ctx.k.engine.config().vpid_base;
	let own = |arg: &BString| {
		arg.first() != Some(&b'%')
			&& isanum(arg)
			&& u32::try_from(atoi(arg)).is_ok_and(|p| {
				p > 0 && ((p == ctx.k.shell_pid && ctx.vp.vpid.0 == base) || p == ctx.vp.vpid.0)
			})
	};
	rest.iter().filter(|a| own(a)).count()
}

/// Start the trap of `sig` for the next operand that sent it to the shell:
/// [`Control::Resume`] with `status`, `kill`'s own. A trap that cannot
/// start now (its own action runs: zsh runs it again once that ends) gets
/// the signal as any other. No trap left to run (an earlier
/// trap removed or emptied it): zsh's handler finds the signal untrapped
/// and ignores it; the signals still held find the same, and `kill` ends.
fn start_held(ctx: &mut Ctx<'_, '_>, sig: Signal, status: i32) -> R {
	if runs_trap(ctx, sig)? {
		if crate::bash::vm::exec::start_trap(ctx.k, ctx.vp, ctx.cx, TrapKey::Signal(sig)) {
			return Ok(Outcome { status, control: Control::Resume });
		}
		ControlHandle(ctx.k.ctl.clone()).signal(SigTarget::Vpid(ctx.vp.vpid), sig);
	}
	finish(ctx.carried.1, status)
}

/// `kill` runs again once its messages are out (run 1) and after the trap
/// of run `ctx.resumed` ended: start the trap of the next operand that
/// sent the shell the signal, or end with `kill`'s status
/// ([`Ctx::carried`]) and what the traps left. zsh runs no trap once one
/// set the error flag (`dotrapargs`), nor once a trap set or removed the
/// signal's trap: that freed the program the held signals caught
/// ([`Ctx::held_freed`]).
fn resume_traps(ctx: &mut Ctx<'_, '_>, rest: &[BString], sig: Option<Signal>) -> R {
	let (status, left) = (ctx.vp.status, ctx.carried.1);
	// One trap per operand naming the shell. Limit: zsh 5.9 holds them in a
	// 128-slot signal queue that wraps without a check (signals.c 626-641),
	// so past 127 operands it runs N mod 128 traps and crashes at 0.
	let held = self_operands(ctx, rest);
	let Some(sig) = sig else {
		return done(status);
	};
	if !matches!(left, Some(Transfer::DiscardAll(_)))
		&& !ctx.held_freed
		&& usize::try_from(ctx.resumed).is_ok_and(|r| r <= held)
	{
		return start_held(ctx, sig, status);
	}
	finish(left, status)
}

/// The end of a `kill` whose traps ran (zsh `dotrapargs`, `execcmd_exec`):
/// `$?` is its own status, or after an interrupt trap's error the status
/// that trap returned (left as `kill`'s own, [`Ctx::carried`]); a trap's
/// `return` returns from the function it interrupted, a `break` or
/// `continue` a trap left for the loops it interrupted (zsh `dotrapargs`
/// adds the trap's `breaks` to the outer ones) goes on from `kill`, and a
/// `TRAPNAL` function's non-zero `return` (zsh's error flag) abandons the
/// command line.
fn finish(left: Option<Transfer>, status: i32) -> R {
	let control = match left {
		Some(Transfer::Return(_)) => Control::Return,
		Some(Transfer::Break { n, cont }) => Control::Break { n, cont },
		Some(Transfer::DiscardAll(_)) => Control::DiscardAll,
		_ => Control::None,
	};
	Ok(Outcome { status, control })
}
