//! Control-flow builtins: `eval`, `source`, `return`, `exit`, `break`,
//! `continue`, `wait`.

use bstr::{BStr, BString, ByteSlice};

use super::{Control, Ctx, Need, Outcome, R, Wait, done, number, opts};
use crate::bash::{
	diag::Diag,
	event::{EventData, WaitKey},
	fs::{FileKind, FsPoll, PwQuery, StatKind},
	ids::Vpid,
	store::{JobOrigin, Key, KeyBuf, MiscKey, OptId, Record},
	vm::{
		exec::{Jump, push_script},
		fsprobe::{FsAns, FsReq},
		locale,
		probe::{absolute, candidate, dev_fd, path_separator},
		proc::{Probe, ProbeResult, ScriptKind},
		quote,
	},
};

/// `eval arg …`: run the joined arguments as a script in this shell.
pub fn eval(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	// bash's `no_options`: `--` is skipped, any option is invalid.
	let args = match opts(ctx, args, b"", b"", false) {
		Ok(o) => o.rest,
		Err(st) => return done(st),
	};
	if args.is_empty() {
		return done(0);
	}
	let src = bstr::join(b" ", args);
	// zsh numbers eval'd text from 1 under `evallineno` (its `(eval):N:`
	// diagnostics and `$LINENO`).
	let line = if ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& ctx.zsh_option(crate::bash::zshopt::ZshOpt::Evallineno)?
	{
		1
	} else {
		ctx.line
	};
	// `$?` stays the caller's until the text runs its first command; text
	// without one ends with status 0 (the script frame's end).
	push_script(ctx.vp, &src, line, ScriptKind::Eval);
	ctx.k.emit_op(ctx.cx, ctx.vp, 0, EventData::EvalEnter);
	Ok(Outcome { status: 0, control: Control::Frame })
}

/// `source [-p path] file [args]` / `. …`: run `file` in this shell. A
/// name without `/` is looked up in `-p`'s path (only there) or, with
/// `sourcepath`, in `$PATH` and then the current directory (not in posix
/// mode). In posix mode a failure ends the shell (a special builtin, not
/// through `command`).
pub fn source(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	// Internal entry point for a utility that already authorized these bytes.
	// Without the host input this is an invalid option, never a path read.
	if let [opt, file] = args
		&& opt.as_slice() == b"--omp-source-snapshot"
		&& let Some(snapshot) = ctx.vp.source_snapshot.clone()
	{
		return source_text(ctx, file, snapshot.path.as_bytes(), &[], &snapshot.bytes);
	}
	let (search_arg, args) = match args {
		[p, path, rest @ ..] if p.as_slice() == b"-p" => (Some(path), rest),
		[dd, rest @ ..] if dd.as_slice() == b"--" => (None, rest),
		[opt, ..] if opt.len() > 1 && opt[0] == b'-' => {
			ctx.err(Diag::Usage { msg: format!("-{}: invalid option", opt[1] as char).into() });
			ctx.builtin_usage();
			return done(2);
		},
		_ => (None, args),
	};
	let Some((file, rest)) = args.split_first() else {
		ctx.usage("filename argument required");
		ctx.builtin_usage();
		return done(2);
	};
	let posix = ctx.option(OptId::Posix)?;
	let mut path = None;
	// bash's `find_path_file` names what it found `dir/file` (`./file` for
	// an empty entry), relative as the entry is.
	let mut found = None;
	if !file.contains(&b'/') {
		// bash's `path_value`: an unset `PATH` searches nothing (the name is
		// read as given), an empty one the working directory.
		let sourcepath = ctx.option(OptId::Sourcepath)?;
		let search = match search_arg {
			Some(p) if p.is_empty() => Some(BString::from(".")),
			Some(p) => Some(p.clone()),
			None if sourcepath => ctx.scalar(b"PATH")?,
			None => None,
		};
		// bash's `source_searches_cwd`, off in posix mode: a name not found
		// on the path, or not searched for without `sourcepath`, is not
		// read from the working directory but reported.
		let reported = search_arg.is_some() || (posix && (search.is_some() || !sourcepath));
		if let Some(search) = search {
			let cwd = ctx.vp.cwd.clone();
			let platform = ctx.k.engine.config().platform;
			let windows = platform == crate::bash::ids::Platform::Windows;
			for entry in search.split(|&c| c == path_separator(platform)) {
				// bash's `find_in_path_element`: outside posix mode an entry
				// starting with `~` is tilde-expanded first; the file must
				// exist, be no directory and be readable (`FS_READABLE`: a
				// device such as `/dev/null` is found).
				let dir = if !posix && entry.first() == Some(&b'~') {
					tilde_entry(ctx, entry)?
				} else {
					BString::from(entry)
				};
				let cand = candidate(&dir, file, &cwd, platform);
				let hit = match ctx.probe(Probe::Stat { path: cand.clone(), follow: true })? {
					ProbeResult::Stat(Some(st)) if st.kind != StatKind::Dir => {
						ctx.probe(Probe::Access { path: cand.clone(), mode: 1 })? == ProbeResult::Ok(true)
					},
					_ => false,
				};
				if hit {
					let mut name = if dir.is_empty() {
						BString::from(".")
					} else {
						dir
					};
					if !(name.ends_with(b"/") || windows && name.ends_with(b"\\")) {
						name.push(b'/');
					}
					name.extend_from_slice(file);
					found = Some(name);
					path = Some(cand);
					break;
				}
			}
		}
		if path.is_none() && reported {
			let utf8 = locale::is_utf8(ctx.k, ctx.cx.store, ctx.vp);
			let name = quote::printable_filename(file, utf8, false);
			ctx.err(Diag::Usage { msg: format!("{}: file not found", name.as_bstr()).into() });
			ctx.usage_error = true;
			return done(1);
		}
	}
	// bash's `_evalfile` names the file it found.
	let shown = found.unwrap_or_else(|| file.clone());
	let path = path.unwrap_or_else(|| absolute(&ctx.vp.cwd, file));
	if bang_before_read(ctx, &path) {
		return Err(Need::Park(WaitKey::Signal));
	}
	let text = match ctx.probe(Probe::Read { path: path.clone() })? {
		ProbeResult::Bytes(Ok(text)) => text,
		ProbeResult::Bytes(Err(msg)) if msg.as_slice() == b"Is a directory" => {
			ctx.err(Diag::Usage { msg: format!("{}: is a directory", shown.as_bstr()).into() });
			return done(1);
		},
		// bash's `file_error`: a `report_error` (`set -e` exits at once).
		ProbeResult::Bytes(Err(msg)) => {
			ctx.diag(Diag::FileError { path: file.clone(), msg });
			ctx.usage_error = true;
			return done(1);
		},
		_ => {
			let msg = BString::from("No such file or directory");
			ctx.diag(Diag::FileError { path: file.clone(), msg });
			ctx.usage_error = true;
			return done(1);
		},
	};
	source_text(ctx, &shown, &path, rest, &text)
}

fn source_text(
	ctx: &mut Ctx<'_, '_>,
	shown: &BString,
	path: &[u8],
	rest: &[BString],
	text: &[u8],
) -> R {
	// bash's `_evalfile` removes each NUL byte and does not look at the byte
	// after it (a second NUL stays); more than 256 removals make it a binary
	// file (`EX_BINARY_FILE`). The text then ends at the first NUL left, as
	// the C string `parse_and_execute` reads.
	let clean = if text.contains(&0) {
		let mut clean = Vec::with_capacity(text.len());
		let mut removed = 0u32;
		let mut bytes = text.iter().copied();
		while let Some(c) = bytes.next() {
			if c != 0 {
				clean.push(c);
				continue;
			}
			removed += 1;
			if removed > 256 {
				ctx.err(Diag::Usage {
					msg: format!("{}: cannot execute binary file", shown.as_bstr()).into(),
				});
				return done(126);
			}
			clean.extend(bytes.next());
		}
		if let Some(end) = clean.iter().position(|&c| c == 0) {
			clean.truncate(end);
		}
		Some(clean)
	} else {
		None
	};
	// `BASH_SOURCE` shows the file `_evalfile` read: the name as given, or
	// where the path search found it; under `bash_source_fullpath` its
	// physical full path when that resolves (`push_source`'s
	// `sh_realpath`).
	let entry = if ctx.option(OptId::BashSourceFullpath)? {
		match ctx.probe(Probe::RealPath { path: absolute(&ctx.vp.cwd, shown) })? {
			ProbeResult::Path(Some(full)) => (full, Some(shown.clone())),
			_ => (shown.clone(), None),
		}
	} else {
		(shown.clone(), None)
	};
	let restore = source_args(ctx, rest, true)?;
	// As for `eval`: the file sees the caller's `$?`.
	push_script(ctx.vp, clean.as_deref().unwrap_or(text), 1, ScriptKind::Source);
	crate::bash::vm::callstack::push_source(
		ctx.k,
		ctx.cx.store,
		ctx.vp,
		entry,
		ctx.line,
		rest,
		restore,
		None,
	)?;
	// bash `source_builtin`: without `functrace` the file runs without the
	// DEBUG trap, which comes back as it ends unless it set one.
	let depth = ctx.vp.frames.len() - 1;
	crate::bash::vm::exec::save_call_traps(ctx.k, ctx.vp, ctx.cx, depth, false, true);
	ctx.k
		.emit_op(ctx.cx, ctx.vp, 0, EventData::SourceEnter { path: path.as_bstr() });
	Ok(Outcome { status: 0, control: Control::Frame })
}

/// bash's `bash_tilde_expand` of a `$PATH` entry starting with `~`: the
/// tilde-prefix (up to the first `/`) becomes `$HOME` (the user database's
/// home when unset), `$PWD` (`~+`), `$OLDPWD` (`~-`), a directory stack
/// entry (`~N`) or the named user's home; a prefix none of these knows
/// stays as written.
fn tilde_entry(ctx: &mut Ctx<'_, '_>, entry: &[u8]) -> Result<BString, Need> {
	let end = entry.iter().position(|&c| c == b'/').unwrap_or(entry.len());
	let user = &entry[1..end];
	let digits = user
		.strip_prefix(b"+")
		.or_else(|| user.strip_prefix(b"-"))
		.unwrap_or(user);
	let home = match user {
		b"" => Some(ctx.scalar(b"HOME")?.unwrap_or_else(|| {
			let home = ctx.cx.host.user().home;
			if home.is_empty() {
				BString::from("/")
			} else {
				home
			}
		})),
		b"+" => ctx.scalar(b"PWD")?,
		b"-" => ctx.scalar(b"OLDPWD")?,
		_ if !digits.is_empty() && digits.iter().all(u8::is_ascii_digit) => {
			super::dirstack::tilde(ctx.k, ctx.cx.store, ctx.vp, user)?
		},
		_ => {
			let req = FsReq::UserDb(PwQuery::UserName(BString::from(user)));
			match ctx.probe(Probe::Fs { seq: 0, req: Box::new(req) })? {
				ProbeResult::Fs(Ok(FsAns::Users(users))) => users.into_iter().next().map(|u| u.dir),
				_ => {
					let me = ctx.cx.host.user();
					(me.name.as_slice() == user).then_some(me.home)
				},
			}
		},
	};
	Ok(match home {
		Some(mut dir) => {
			dir.extend_from_slice(&entry[end..]);
			dir
		},
		None => BString::from(entry),
	})
}

/// `.` and `source` read the whole file before they run any of it. A file
/// that is not a regular file (a FIFO, a pipe as `/dev/stdin`, which is
/// the shell's own fd 0) may wait for what the shell does after it reads
/// `$!`, so a background job this vproc decides keeps its virtual pid
/// before that read, as it does before a redirection's open of a FIFO. When
/// `kill` held signals for that decision, the source builtin parks until
/// they are delivered, before it reads.
fn bang_before_read(ctx: &mut Ctx<'_, '_>, path: &BString) -> bool {
	if !ctx.k.bangs.iter().any(|b| b.vproc == ctx.vp.vpid) {
		return false;
	}
	let regular = match dev_fd(path) {
		Some(fd) => ctx
			.vp
			.fds
			.get(fd)
			.is_some_and(|h| h.kind() == Some(FileKind::Regular)),
		None => matches!(
			ctx.cx.host.fs().stat(BStr::new(path), true),
			FsPoll::Ready(Ok(st)) if st.kind == StatKind::File
		),
	};
	!regular && ctx.k.settle_bang(ctx.vp.vpid, None)
}

/// zsh `. file [args]` / `source file [args]` (`bin_dot`): `source` tries
/// the current directory first; a name with a `/` is used as is; else the
/// file is looked up in `$PATH` (an empty or `.` entry is the current
/// directory). Not found: `no such file or directory` (an error under
/// `posixbuiltins`) and status 127; a syntax error in the file makes it
/// 126; else the file's last status.
pub fn zsh_source(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	// Even if the evaluation switched modes, the private option must
	// never become a filename lookup.
	if matches!(args, [opt, _] if opt.as_slice() == b"--omp-source-snapshot") {
		return source(ctx, args);
	}
	let Some((file, rest)) = args.split_first() else {
		return done(0);
	};
	let cwd = ctx.vp.cwd.clone();
	let regular =
		|r: ProbeResult| matches!(r, ProbeResult::Stat(Some(st)) if st.kind != StatKind::Dir);
	let mut path = None;
	if ctx.name == "source" {
		let here = absolute(&cwd, file);
		if regular(ctx.probe(Probe::Stat { path: here.clone(), follow: true })?) {
			path = Some(here);
		}
	}
	if path.is_none() && file.contains(&b'/') {
		let here = absolute(&cwd, file);
		if regular(ctx.probe(Probe::Stat { path: here.clone(), follow: true })?) {
			path = Some(here);
		} else {
			// zsh's `try_source_file` runs `FILE.zwc` when FILE is missing;
			// the engine runs only source text.
			let dump = {
				let mut ask = |p: Probe| ctx.probe(p);
				super::zsh_zcompile::source_dump::<super::Need>(&mut ask, &cwd, file)?
			};
			if let Some(dump) = dump {
				ctx.diag(super::zsh_zcompile::word_code_only(&dump));
				return done(1);
			}
		}
	} else if path.is_none() {
		let search = ctx.scalar(b"PATH")?.unwrap_or_default();
		let separator = crate::bash::vm::probe::path_separator(ctx.k.engine.config().platform);
		for dir in search.split(|&c| c == separator) {
			let cand = if dir.is_empty() || dir == b"." {
				absolute(&cwd, file)
			} else {
				let mut p = BString::from(dir);
				p.push(b'/');
				p.extend_from_slice(file);
				absolute(&cwd, &p)
			};
			if regular(ctx.probe(Probe::Stat { path: cand.clone(), follow: true })?) {
				path = Some(cand);
				break;
			}
		}
	}
	let Some(path) = path else {
		ctx.err(Diag::NoSuchFile { name: file.clone() });
		if ctx.zsh_option(crate::bash::zshopt::ZshOpt::Posixbuiltins)? {
			return Ok(Outcome { status: 127, control: Control::DiscardAll });
		}
		return done(127);
	};
	if bang_before_read(ctx, &path) {
		return Err(Need::Park(WaitKey::Signal));
	}
	let ProbeResult::Bytes(Ok(text)) = ctx.probe(Probe::Read { path: path.clone() })? else {
		ctx.err(Diag::NoSuchFile { name: file.clone() });
		return done(127);
	};
	let restore = source_args(ctx, rest, false)?;
	// zsh `bin_dot`: under FUNCTION_ARGZERO `$0` is the file as given.
	let argzero = ctx
		.zsh_option(crate::bash::zshopt::ZshOpt::Functionargzero)?
		.then(|| file.clone());
	push_script(ctx.vp, &text, 1, ScriptKind::Source);
	crate::bash::vm::callstack::push_source(
		ctx.k,
		ctx.cx.store,
		ctx.vp,
		(file.clone(), None),
		ctx.line,
		rest,
		restore,
		argzero,
	)?;
	ctx.k
		.emit_op(ctx.cx, ctx.vp, 0, EventData::SourceEnter { path: path.as_bstr() });
	Ok(Outcome { status: ctx.vp.status, control: Control::Frame })
}

/// The arguments of `. file args` become the positional parameters while
/// the file runs; what its end puts back. `bash`: outside any function a
/// file that changes them keeps its own (bash `maybe_pop_dollar_vars`);
/// zsh `bin_dot` always restores.
fn source_args(
	ctx: &mut Ctx<'_, '_>,
	rest: &[BString],
	bash: bool,
) -> Result<Option<Box<crate::bash::vm::callstack::SourceSave>>, super::Need> {
	use crate::bash::vm::state;
	if rest.is_empty() {
		return Ok(None);
	}
	let args = state::positional(&ctx.k.root, ctx.cx.store, ctx.vp)?;
	let installed = if bash && state::func_scope(&ctx.k.root, ctx.cx.store, ctx.vp)?.is_none() {
		Some(rest.to_vec())
	} else {
		None
	};
	state::set_positional(&mut ctx.k.root, ctx.cx.store, ctx.vp, rest.to_vec());
	Ok(Some(Box::new(crate::bash::vm::callstack::SourceSave { args, installed })))
}

/// A bad argument to `return`, `exit`, `break` or `continue` (reported).
#[derive(Clone, Copy, PartialEq, Eq)]
enum BadArg {
	/// Not a number (bash's `EX_USAGE`).
	NotNumeric,
	/// More than one argument: bash's `no_args` abandons the line
	/// ([`too_many`]).
	TooMany,
}

/// bash's `no_args` for a builtin given more arguments than it takes
/// (`return`, `exit`, `break`, `continue`, `shift`, `suspend`):
/// `top_level_cleanup`, the status `EX_BADUSAGE` (2), then
/// `jump_to_top_level (DISCARD)` ([`Control::DiscardAll`]), so the rest of
/// the line is dropped through every function, `eval` and `.`. zsh mode
/// (`logout`, which runs [`exit`]) goes on with status 2.
pub(super) fn too_many(ctx: &Ctx<'_, '_>) -> R {
	if ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		return done(2);
	}
	Ok(Outcome { status: 2, control: Control::DiscardAll })
}

/// The numeric argument of `return`, `exit`, `break`, `continue`, after an
/// optional `--`.
fn numeric_arg(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> Result<Option<i64>, BadArg> {
	let args = match args.first() {
		Some(a) if a.as_slice() == b"--" => &args[1..],
		_ => args,
	};
	let Some(a) = args.first() else {
		return Ok(None);
	};
	let Some(n) = number(a) else {
		ctx.diag(Diag::NumericArg { cmd: ctx.name.into(), arg: a.clone() });
		ctx.usage_error = true;
		return Err(BadArg::NotNumeric);
	};
	if args.len() > 1 {
		ctx.diag(Diag::TooManyArgs { cmd: ctx.name.into() });
		return Err(BadArg::TooMany);
	}
	Ok(Some(n))
}

/// A status argument (`return`, `exit`): the low 8 bits.
fn status_arg(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> Result<Option<i32>, BadArg> {
	Ok(numeric_arg(ctx, args)?.map(|n| (n & 0xff) as i32))
}

/// `return [n]`. Outside a function, `.` file or `${ ;}` (and not in a
/// subshell of a function) it is an error, fatal to a posix shell.
pub fn return_(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	use crate::bash::vm::proc::FrameKind;
	let target = ctx.vp.frames.iter().any(|f| {
		matches!(
			f.kind,
			FrameKind::Function { .. }
				| FrameKind::NoFork
				| FrameKind::Script { what: ScriptKind::Source, .. }
		)
	}) || (ctx.vp.parent.is_some()
		&& crate::bash::vm::state::in_function(&ctx.k.root, ctx.cx.store, ctx.vp)?);
	// The arguments are checked first (`return 1 2` anywhere is "too many
	// arguments").
	let arg = status_arg(ctx, args);
	if !target && !matches!(arg, Err(BadArg::TooMany)) {
		ctx.err(Diag::Usage { msg: "can only `return' from a function or sourced script".into() });
		ctx.usage_error = true;
		return done(2);
	}
	let status = match arg {
		Ok(Some(n)) => n,
		Ok(None) => ctx
			.vp
			.frames
			.iter()
			.rev()
			.find_map(|f| match f.kind {
				FrameKind::Script { what: ScriptKind::Trap { status, .. }, .. } => Some(status),
				FrameKind::Function { .. } | FrameKind::Script { what: ScriptKind::Source, .. } => {
					Some(ctx.vp.status)
				},
				_ => None,
			})
			.unwrap_or(ctx.vp.status),
		// bash returns 2 from the function; extra arguments abandon the line.
		Err(BadArg::NotNumeric) => 2,
		Err(BadArg::TooMany) => return too_many(ctx),
	};
	Ok(Outcome { status, control: Control::Return })
}

/// `logout [n]`: `exit` in a login shell, else an error. bash's
/// `logout_builtin` goes to `exit_or_logout` without printing a word.
pub fn logout(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	if ctx.option(OptId::LoginShell)? {
		return exit_or_logout(ctx, args);
	}
	ctx.err(Diag::Usage { msg: "not login shell: use `exit'".into() });
	done(1)
}

/// `exit [n]`. bash's `exit_builtin`: a shell reading commands at its
/// interactive prompt (`interactive`: not in a `.` file, a trap action or
/// a subshell) first prints `exit` on standard error, `logout` in a login
/// shell; not again as it runs on after `~/.bash_logout` ([`bash_logout`]).
pub fn exit(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	if ctx.resumed == 0
		&& ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Bash
		&& ctx.k.interactivity(ctx.cx.store, ctx.vp).1
	{
		let word: &[u8] = if ctx.option(OptId::LoginShell)? {
			b"logout\n"
		} else {
			b"exit\n"
		};
		ctx.out_fd(2, word);
	}
	exit_or_logout(ctx, args)
}

/// bash's `exit_or_logout`: the shell exits with the status argument or
/// `$?` ([`bare_exit_status`]); after `~/.bash_logout`, with the status it
/// had before the file ([`Ctx::resumed_status`]).
fn exit_or_logout(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	if ctx.resumed != 0 {
		return Ok(Outcome { status: ctx.resumed_status, control: Control::Exit(Jump::Exit) });
	}
	// A non-numeric argument (`exit status`) is reported and the shell goes
	// on (status 2), as bash 5.3 does outside posix mode; extra arguments
	// abandon the line.
	let status = match status_arg(ctx, args) {
		Ok(n) => n.unwrap_or_else(|| bare_exit_status(ctx.vp)),
		Err(BadArg::NotNumeric) => return done(2),
		Err(BadArg::TooMany) => return too_many(ctx),
	};
	// An interactive shell with stopped jobs warns once instead.
	if crate::bash::vm::jobctl::check_before_exit(ctx.k, ctx.cx, ctx.vp) {
		return done(1);
	}
	// zsh `zexit`: an interactive shell saves its history.
	if ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		super::history::zsh::exit_save_in_builtin(ctx)?;
	}
	if let Some(outcome) = bash_logout(ctx, status)? {
		return Ok(outcome);
	}
	Ok(Outcome { status, control: Control::Exit(Jump::Exit) })
}

/// The status of an `exit` with no argument. bash's `exit_builtin` and
/// `get_exitstat`: in the EXIT trap's action, also in a function it calls,
/// the `$?` the last trap to start saved (`trap_saved_exit_value`,
/// [`Vproc::trap_saved`]); the same in another trap's action but DEBUG's
/// while no function or `.` file it called runs; else `$?`.
fn bare_exit_status(vp: &crate::bash::vm::proc::Vproc) -> i32 {
	use crate::bash::{store::TrapKey, vm::proc::FrameKind};
	if vp.mode.dialect() != crate::bash::ids::Dialect::Bash {
		return vp.status;
	}
	let mut called = false;
	for f in vp.frames.iter().rev() {
		match f.kind {
			FrameKind::Script { what: ScriptKind::Trap { key, .. }, .. } => {
				return match key {
					TrapKey::Exit => vp.trap_saved,
					TrapKey::Debug => vp.status,
					_ if called => vp.status,
					_ => vp.trap_saved,
				};
			},
			FrameKind::Function { .. } | FrameKind::Script { what: ScriptKind::Source, .. } => {
				called = true;
			},
			_ => {},
		}
	}
	vp.status
}

/// bash's `bash_logout`: `exit`/`logout` in a login shell (not a subshell)
/// first sources `~/.bash_logout`, once, from inside the builtin; the shell
/// then exits with `status`. The builtin's output so far (the `logout`
/// word) goes out first; the file runs in a frame over the builtin's, and
/// the builtin runs again as it returns ([`Control::Resume`]), to exit
/// whatever the file did (`enable -n logout` too).
fn bash_logout(ctx: &mut Ctx<'_, '_>, status: i32) -> Result<Option<Outcome>, super::Need> {
	if !ctx.option(OptId::LoginShell)?
		|| crate::bash::vm::nested::in_subshell(ctx.cx.store, ctx.vp)
		|| ctx.record(Key::Misc(MiscKey::LoggedOut))?.is_some()
	{
		return Ok(None);
	}
	let Some(home) = ctx.scalar(b"HOME")? else {
		return Ok(None);
	};
	let mut path = home;
	path.extend_from_slice(b"/.bash_logout");
	let ProbeResult::Bytes(Ok(text)) = ctx.probe(Probe::Read { path: path.clone() })? else {
		return Ok(None);
	};
	ctx.store_record(KeyBuf::Misc(MiscKey::LoggedOut), Some(Record::Misc(BString::from("1"))));
	let mut rest = Vec::new();
	for chunk in std::mem::take(&mut ctx.chunks) {
		match chunk {
			super::Chunk::Out(fd, bytes) => {
				ctx.vp
					.out
					.push_back(crate::bash::vm::proc::PendingWrite::new(fd, bytes.into()));
			},
			other => rest.push(other),
		}
	}
	ctx.chunks = rest;
	push_script(ctx.vp, &text, 1, ScriptKind::Source);
	ctx.k
		.emit_op(ctx.cx, ctx.vp, 0, EventData::SourceEnter { path: path.as_bstr() });
	Ok(Some(Outcome { status, control: Control::Resume }))
}

/// `break [n]` / `continue [n]`. With no loop in reach (bash
/// `check_loop_level`, before the count is read) it complains outside
/// posix mode and succeeds. A count below 1 is reported and leaves every
/// loop (status 1); a non-numeric one ends the (non-interactive) shell.
pub fn break_(ctx: &mut Ctx<'_, '_>, args: &[BString], cont: bool) -> R {
	// bash's `loop_level` in a forked child counts the loops of the shell
	// it forked from that are in reach
	// ([`crate::bash::vm::exec::bash_loop_count`]), so a fork with none
	// (`( break )`, `$(break)`, `break | cat`) is outside every loop too.
	if crate::bash::vm::exec::bash_loop_count(ctx.vp) == 0 {
		if !ctx.option(OptId::Posix)? {
			ctx.err(Diag::Usage {
				msg: "only meaningful in a `for', `while', or `until' loop".into(),
			});
		}
		return done(0);
	}
	let n = match numeric_arg(ctx, args) {
		Ok(None) => 1,
		Ok(Some(n)) if n >= 1 => u32::try_from(n).unwrap_or(u32::MAX),
		Ok(Some(n)) => {
			ctx.err(Diag::Usage { msg: format!("{n}: loop count out of range").into() });
			return Ok(Outcome { status: 1, control: Control::Break { n: u32::MAX, cont: false } });
		},
		Err(BadArg::NotNumeric) => {
			return Ok(Outcome { status: 2, control: Control::Exit(Jump::Cleanup) });
		},
		Err(BadArg::TooMany) => return too_many(ctx),
	};
	Ok(Outcome { status: 0, control: Control::Break { n, cont } })
}

/// zsh `bin_break`'s numeric argument (evaluated arithmetically, zsh
/// `mathevali`), or `None` without one; `Err` is the outcome of a bad one
/// (reported: an error, which abandons the command line).
fn zsh_arg(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> Result<Option<i64>, Outcome> {
	let args = match args.first() {
		Some(a) if a.as_slice() == b"--" => &args[1..],
		_ => args,
	};
	match args {
		[] => Ok(None),
		[a] => match crate::bash::vm::expand::arith_value(ctx.k, ctx.cx, ctx.vp, a) {
			Ok(n) => Ok(Some(n)),
			Err(d) => {
				ctx.err(d);
				Err(Outcome { status: 1, control: Control::DiscardAll })
			},
		},
		_ => {
			ctx.usage("too many arguments");
			Err(Outcome { status: 1, control: Control::None })
		},
	}
}

/// zsh `break [n]` / `continue [n]` (`bin_break`): a count that is not
/// positive, or no loop to leave, is an error (it abandons the command
/// line); a count beyond the loops running leaves them all. Loops count
/// across function calls (zsh's `loops`).
pub fn zsh_break(ctx: &mut Ctx<'_, '_>, args: &[BString], cont: bool) -> Outcome {
	let num = match zsh_arg(ctx, args) {
		Ok(n) => n,
		Err(outcome) => return outcome,
	};
	if let Some(n) = num
		&& n <= 0
	{
		ctx.usage(format!("argument is not positive: {n}"));
		return Outcome { status: 1, control: Control::DiscardAll };
	}
	let loops = crate::bash::vm::exec::zsh_loop_count(ctx.vp);
	if loops == 0 {
		ctx.usage("not in while, until, select, or repeat loop");
		return Outcome { status: 1, control: Control::DiscardAll };
	}
	let n = num.map_or(1, |n| u32::try_from(n).unwrap_or(u32::MAX).min(loops));
	Outcome { status: 0, control: Control::Break { n, cont } }
}

/// zsh `return [n]` (`bin_break`): `$?` by default; outside a function or
/// `.` file it leaves the shell (the engine's return handling). The status
/// is zsh's `int lastval`, not cut to 8 bits (`return -1` makes `$?` -1).
pub fn zsh_return(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> Outcome {
	let status = match zsh_arg(ctx, args) {
		Ok(n) => n.map_or(ctx.vp.status, |n| n as i32),
		Err(outcome) => return outcome,
	};
	Outcome { status, control: Control::Return }
}

/// zsh `exit [n]` (`bin_break`): `$?` by default; inside a function the
/// functions return first (their `always` lists and `EXIT` traps run).
pub fn zsh_exit(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	let status = match zsh_arg(ctx, args) {
		Ok(n) => n.map_or(ctx.vp.status, |n| (n & 0xff) as i32),
		Err(outcome) => return Ok(outcome),
	};
	// zsh `zexit`: an interactive shell with jobs left warns
	// (`checkjobs`) and stays; an `exit` right after leaves.
	if crate::bash::vm::jobctl::check_before_exit(ctx.k, ctx.cx, ctx.vp) {
		return Ok(Outcome { status: 0, control: Control::None });
	}
	// An interactive login shell sources its logout files first.
	if let Some(o) = crate::bash::vm::zle::reader::logout_on_exit(ctx, status)? {
		return Ok(o);
	}
	Ok(Outcome { status, control: Control::Exit(Jump::Exit) })
}

/// `wait [-fn] [-p var] [id …]` (bash `wait.def`): wait for background
/// children of this shell, by pid or job spec, or all of them; `-n` for
/// the first of them to finish; `-p var` gets the waited pid. With job
/// control a job that stops ends the wait unless `-f`.
pub fn wait(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	let o = match opts(ctx, args, b"fn", b"p", false) {
		Ok(o) => o,
		Err(st) => return done(st),
	};
	let any = o.has(b'n');
	let force = o.has(b'f');
	let into = o.arg(b'p').cloned();
	if let Some(name) = &into {
		// bash checks the name, then unsets it (`wait -p v` with nothing to
		// wait for leaves `v` unset).
		let (base, index) = super::split_subscript(name);
		if !crate::bash::vm::is_ident(base) {
			ctx.err(Diag::InvalidIdent { name: name.clone() });
			return done(1);
		}
		if index.is_none() {
			// `readonly WV` without a value is declared but unset: still
			// readonly.
			let readonly =
				crate::bash::vm::state::lookup_declared(&ctx.k.root, ctx.cx.store, ctx.vp, base)?
					.is_some_and(|v| v.attrs.contains(crate::bash::store::Attrs::READONLY));
			if readonly {
				ctx.usage(format!("{}: cannot unset: readonly variable", base.as_bstr()));
				return done(1);
			}
			let keeps = crate::bash::vm::state::UnsetKeeps::OwnLocals;
			crate::bash::vm::state::unset_var(&mut ctx.k.root, ctx.cx.store, ctx.vp, base, keeps);
		}
	}
	let args = o.rest;
	if any {
		return wait_any(ctx, args, into);
	}
	if args.is_empty() {
		return wait_all(ctx, force);
	}
	let mut list = Vec::new();
	let mut status = 0;
	let zsh = ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	for a in args {
		if zsh && !a.iter().all(u8::is_ascii_digit) {
			// zsh `bin_fg`: any other word is a job spec; a bad one ends
			// the arguments with status 127.
			if let Some(v) = zsh_wait_job(ctx, a)? {
				list.push(v);
				continue;
			}
			status = 127;
			break;
		}
		if a.first().is_some_and(u8::is_ascii_digit) {
			let Some(pid) = number(a).and_then(|n| u32::try_from(n).ok()) else {
				// bash returns at once on a malformed pid.
				ctx.usage(format!("`{}': not a pid or valid job spec", a.as_bstr()));
				if list.is_empty() {
					return done(1);
				}
				status = 1;
				break;
			};
			let child = waited_vproc(ctx.vp, pid);
			finished_copy_left(ctx, child);
			if is_child(ctx, child) {
				list.push(child);
			} else {
				// zsh `bin_fg`: silent under `posixbuiltins`.
				if !zsh || !ctx.zsh_option(crate::bash::zshopt::ZshOpt::Posixbuiltins)? {
					not_a_child(ctx, pid);
				}
				status = 127;
			}
		} else if a.starts_with(b"%") {
			match super::jobs::spec(ctx, a) {
				Ok(n) => {
					if let Some(job) = ctx.vp.jobs.get(n)
						&& job.in_sibling()
					{
						let pid = job.pid();
						not_a_child(ctx, pid);
						status = 127;
						continue;
					}
					let job = ctx.vp.jobs.get(n).map(|j| (j.vpid, j.state));
					if let Some((_, crate::bash::vm::proc::JobState::Stopped(_))) = job {
						ctx.diag(Diag::Warning {
							msg: format!("warning: wait_for_job: job {n} is stopped").into(),
						});
					}
					list.extend(job.map(|(v, _)| v));
				},
				Err(bad) => {
					if matches!(bad, super::jobs::Bad::Missing) {
						super::jobs::no_such_job(ctx, a);
					}
					status = 127;
				},
			}
		} else {
			ctx.usage(format!("`{}': not a pid or valid job spec", a.as_bstr()));
			status = 1;
		}
	}
	if list.is_empty() {
		return done(status);
	}
	let wait = Wait { children: list, all: false, any: false, into, force, fg: None };
	Ok(Outcome { status, control: Control::Wait(wait) })
}

/// zsh `getjob` and `bin_fg`'s in-use check for `wait SPEC`: the job's
/// vpid, or `None` after zsh's warning (silent under `posixbuiltins`). A
/// finished job is gone from zsh's table (it is deleted when reported),
/// so `%%`, `%+`, `%-` and `%N` naming none are `SPEC: no such job`; a
/// name or `%?text` matching none is `job not found: …`.
fn zsh_wait_job(ctx: &mut Ctx<'_, '_>, word: &[u8]) -> Result<Option<Vpid>, super::Need> {
	let rest = word.strip_prefix(b"%").unwrap_or(word);
	let found = match ctx.vp.jobs.lookup(rest) {
		crate::bash::vm::proc::JobLookup::Job(n) => ctx
			.vp
			.jobs
			.get(n)
			.filter(|j| !matches!(j.state, crate::bash::vm::proc::JobState::Done(_)))
			.filter(|j| !j.in_sibling())
			.map(|j| j.vpid),
		_ => None,
	};
	if found.is_none() && !ctx.zsh_option(crate::bash::zshopt::ZshOpt::Posixbuiltins)? {
		let numbered = word.first() == Some(&b'%')
			&& rest
				.first()
				.is_none_or(|&c| matches!(c, b'%' | b'+' | b'-') || c.is_ascii_digit());
		// With no job at all zsh has no current (previous) job either.
		let empty = ctx.vp.jobs.iter().next().is_none();
		if numbered && empty && matches!(rest, b"" | b"%" | b"+") {
			ctx.usage("no current job");
		} else if numbered && empty && rest == b"-" {
			ctx.usage("no previous job");
		} else if numbered {
			ctx.usage(format!("{}: no such job", word.as_bstr()));
		} else {
			ctx.usage(format!("job not found: {}", rest.as_bstr()));
		}
	}
	Ok(found)
}

/// `wait` refuses `pid`: another shell's child, which that shell collects.
fn not_a_child(ctx: &mut Ctx<'_, '_>, pid: u32) {
	let jobs = &ctx.vp.jobs;
	let sibling = jobs
		.by_pid(pid)
		.or_else(|| jobs.by_process_pid(pid))
		.is_some_and(|j| j.in_sibling());
	let owner = if sibling {
		"; it runs in another session"
	} else {
		""
	};
	ctx.usage(format!("pid {pid} is not a child of this shell{owner}"));
}

/// The vproc `wait PID` waits for: the one `pid` names
/// ([`crate::bash::vm::proc::Vproc::vpid_of`]), else in bash mode the job
/// one of whose processes it names (bash `find_pipeline`: a pid of any
/// process of a job waits for the job, and `wait_for` returns the job's
/// status).
fn waited_vproc(vp: &crate::bash::vm::proc::Vproc, pid: u32) -> Vpid {
	let v = vp.vpid_of(pid);
	if v.0 != pid
		|| vp.jobs.by_vpid(v).is_some()
		|| vp.mode.dialect() != crate::bash::ids::Dialect::Bash
	{
		return v;
	}
	vp.jobs.by_process_pid(pid).map_or(v, |j| j.vpid)
}

/// bash's command or process substitution has its shell's jobs in its own
/// table, and `wait PID` of one that finished returns its status
/// (`wait_for` finds the job dead) and deletes it, its status kept
/// (`delete_job`'s `bgp_add`): a `wait` there of `$!` after `x=$(…)`. Here
/// the copy ([`JobOrigin::Parent`]) leaves the table
/// with its status kept ([`crate::bash::vm::proc::JobTable::bgp`]), which
/// the wait then returns. A running copy is no child of the substitution's
/// process, and stays. bash only.
fn finished_copy_left(ctx: &mut Ctx<'_, '_>, child: Vpid) {
	use crate::bash::vm::proc::JobState;
	if ctx.vp.mode.dialect() != crate::bash::ids::Dialect::Bash {
		return;
	}
	let Some((number, pid, status)) = ctx.vp.jobs.by_vpid(child).and_then(|j| match j.state {
		JobState::Done(status) if j.origin == JobOrigin::Parent => Some((j.number, j.pid(), status)),
		_ => None,
	}) else {
		return;
	};
	ctx.vp.jobs.remove(number);
	crate::bash::vm::state::save_status(&mut ctx.k.root, ctx.cx.store, ctx.vp, child, pid, status);
}

/// Whether `pid` is a child this shell can wait for: a job of its own, a
/// child whose job left the table with its status kept (bash's bgp list,
/// [`crate::bash::vm::proc::JobTable::bgp`]), a finished child whose
/// record is not collected yet, or the running process substitution or
/// coprocess `$!` names. A job `disown` dropped is none of these (its
/// record names no parent).
/// zsh 5.9: not the job whose end runs the `CHLD` trap, while it runs
/// ([`crate::bash::vm::proc::VprocZsh::chld_own`]: its status reaches zsh's
/// list of background statuses once the trap is over); another finished
/// job is one.
fn is_child(ctx: &mut Ctx<'_, '_>, pid: Vpid) -> bool {
	if ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Zsh
		&& ctx.vp.zsh.as_ref().is_some_and(|z| z.chld_own == Some(pid))
		&& in_chld_trap(ctx.vp)
	{
		return false;
	}
	if ctx.vp.jobs.by_vpid(pid).is_some_and(|j| j.own()) {
		return true;
	}
	if ctx.vp.jobs.bgp_search(pid).is_some() {
		return true;
	}
	// A subshell copies `$!`, not its parent's children.
	if !ctx.k.started(ctx.cx.store, ctx.vp.vpid, pid) {
		return false;
	}
	match ctx.k.proc_state(ctx.cx.store, pid) {
		Some(crate::bash::vm::ProcState::Exited(_)) => true,
		Some(crate::bash::vm::ProcState::Running) => ctx.vp.last_bg.is(pid),
		None => false,
	}
}

/// Whether `vp` runs a `CHLD` trap (its action or a `TRAPCHLD` function).
fn in_chld_trap(vp: &crate::bash::vm::proc::Vproc) -> bool {
	use crate::bash::vm::proc::{FrameKind, ScriptKind};
	let chld = crate::bash::store::TrapKey::Signal(crate::bash::signal::Signal::Chld);
	vp.trap_frames != 0
		&& vp.frames.iter().any(|f| {
			matches!(f.kind, FrameKind::Script { what: ScriptKind::Trap { key, .. }, .. } if key == chld)
		})
}

/// `wait` without operands: every running job (bash
/// `wait_for_background_pids`); with job control a stopped job is skipped
/// with a warning. A command substitution's copies of its parent's jobs
/// are not its children: it waits for none of them, and they stay (bash
/// 5.3 lists a finished one after the `wait`, measured, in a fork of a
/// frozen shell or not). Those a fork's source shell runs are left alone. A
/// foreground job
/// ([`crate::bash::vm::proc::Job::foreground`]) is none bash waits for. A
/// job this shell's `kill` ended with no OS status for obash to reap is
/// still running for bash, which has not reaped it
/// ([`crate::bash::store::Job::unreaped`]): it takes its place in the list,
/// as bash waits for the first job still running. `Awaited::AllJobs`
/// reports the first job it waits for, drops each other one that ended
/// meanwhile (bash reaps them as it waits) and keeps `$!`'s. A job still
/// running here that `kill` sent `KILL` and that bash reaped since
/// ([`crate::bash::store::Job::held_kill`]) is in the list too:
/// `Awaited::AllJobs` waits for its end and does not report it.
fn wait_all(ctx: &mut Ctx<'_, '_>, force: bool) -> R {
	let control = super::jobs::active(ctx)?;
	let foreign: Vec<u32> = ctx
		.vp
		.jobs
		.iter()
		.filter(|j| {
			j.origin == JobOrigin::Parent
				&& !j.foreground
				&& j.state == crate::bash::vm::proc::JobState::Running
		})
		.map(crate::bash::vm::proc::Job::pid)
		.collect();
	for pid in foreign {
		ctx.usage(format!("pid {pid} is not a child of this shell"));
	}
	let bash = ctx.vp.mode.dialect() == crate::bash::ids::Dialect::Bash;
	let held = |j: &crate::bash::vm::proc::Job| {
		bash
			&& j.unreaped
			&& j.signal.is_some()
			&& !j.notified
			&& matches!(j.state, crate::bash::vm::proc::JobState::Done(_))
	};
	let mut list = Vec::new();
	let mut stopped = Vec::new();
	for job in ctx.vp.jobs.iter().filter(|j| !j.foreground && j.own()) {
		match job.state {
			crate::bash::vm::proc::JobState::Stopped(_) if control => {
				stopped.push((job.number, job.pid()));
			},
			_ if held(job) => list.push(job.vpid),
			crate::bash::vm::proc::JobState::Done(_) => {},
			_ => list.push(job.vpid),
		}
	}
	for (number, pid) in stopped {
		ctx.err(Diag::Warning { msg: format!("warning: job {number}[{pid}] stopped").into() });
	}
	// bash also waits for the process substitution `$!` names.
	if let Some(last) = ctx.vp.last_bg.vpid()
		&& ctx.vp.jobs.by_vpid(last).is_none()
		&& ctx.k.proc_state(ctx.cx.store, last) == Some(crate::bash::vm::ProcState::Running)
		&& ctx.k.started(ctx.cx.store, ctx.vp.vpid, last)
	{
		list.push(last);
	}
	let wait = Wait { children: list, all: true, any: false, into: None, force, fg: None };
	Ok(Outcome { status: 0, control: Control::Wait(wait) })
}

/// `wait -n [id …]`: the first of the jobs (all without operands) to
/// finish (bash `wait_for_any_job`); a finished child that already left the
/// job table answers at once. 127 when there is nothing to wait for.
fn wait_any(ctx: &mut Ctx<'_, '_>, args: &[BString], into: Option<BString>) -> R {
	let mut list = Vec::new();
	if args.is_empty() {
		// bash `wait_for_any_job` takes a finished job already reported only
		// once it waited for a child (`Awaited::AnyJob`); it passes a
		// foreground job by.
		list.extend(
			ctx.vp
				.jobs
				.iter()
				.filter(|j| j.own() && !j.foreground)
				.map(|j| j.vpid),
		);
	} else {
		// bash `check_nonjobs`: a pid no longer in the job table whose
		// status is kept.
		let kept = args.iter().find_map(|a| {
			let pid = waited_vproc(ctx.vp, u32::try_from(number(a)?).ok()?);
			let kept = ctx.vp.jobs.bgp_search(pid).is_some()
				|| (matches!(
					ctx.k.proc_state(ctx.cx.store, pid),
					Some(crate::bash::vm::ProcState::Exited(_))
				) && ctx.k.started(ctx.cx.store, ctx.vp.vpid, pid));
			(ctx.vp.jobs.by_vpid(pid).is_none() && kept).then_some(pid)
		});
		if let Some(pid) = kept {
			let wait =
				Wait { children: vec![pid], all: false, any: true, into, force: true, fg: None };
			return Ok(Outcome { status: 0, control: Control::Wait(wait) });
		}
		for a in args {
			let pid = number(a)
				.and_then(|n| u32::try_from(n).ok())
				.map(|n| waited_vproc(ctx.vp, n));
			let found = match pid {
				Some(p) => ctx
					.vp
					.jobs
					.by_vpid(p)
					.filter(|j| j.own())
					.map(|j| j.vpid)
					.or_else(|| {
						(ctx.vp.last_bg.is(p)
							&& ctx.k.proc_state(ctx.cx.store, p)
								== Some(crate::bash::vm::ProcState::Running)
							&& ctx.k.started(ctx.cx.store, ctx.vp.vpid, p))
						.then_some(p)
					}),
				None => match super::jobs::spec(ctx, a)
					.ok()
					.and_then(|n| ctx.vp.jobs.get(n))
				{
					// bash marks it waited for, and `wait_for_any_job` passes
					// it by.
					Some(j) if j.foreground => continue,
					found => found.filter(|j| !j.in_sibling()).map(|j| j.vpid),
				},
			};
			match found {
				Some(v) => {
					if !list.contains(&v) {
						list.push(v);
					}
				},
				None if a.starts_with(b"%") => super::jobs::no_such_job(ctx, a),
				None => ctx.usage(format!("`{}': not a pid or valid job spec", a.as_bstr())),
			}
		}
	}
	if list.is_empty() {
		return done(127);
	}
	let wait = Wait { children: list, all: false, any: true, into, force: true, fg: None };
	Ok(Outcome { status: 0, control: Control::Wait(wait) })
}
