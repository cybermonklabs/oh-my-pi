//! Pollable lookups for ops and builtins: file probes (`stat`, `access`),
//! PATH search, whole-file reads and fd input up to a delimiter.
//!
//! A builtin or `[[ ]]` primary asks for a [`Probe`]; the op performs it
//! through the pollable `Fs` (parking the vproc while it is pending) and
//! caches the answer in its scratch, then re-runs the builtin, which is pure
//! until all its probes are answered.

use std::task::{Context, Poll};

use bstr::{BStr, BString};

use super::{
	Cx, Kernel,
	builtins::history::io::{ErrKind, HistErr, HistOp},
	glob::Walk,
	proc::{Live, PathSearch, Probe, ProbeResult, Scratch, Vproc},
};
use crate::bash::{
	diag,
	event::WaitKey,
	fd::FdRef,
	fs::{Access, FileKind, FsOp, FsPoll, OpenFlags, Stat, StatKind, msys_drive_path},
	host::Deadline,
	ids::Platform,
};

/// Reads one `perform` makes before it gives the turn back, so input that
/// never answers `Pending` (`/dev/zero`) still reaches the engine's
/// safepoint. Progress stays in `ScratchIo::input`.
const READS_PER_TURN: u32 = 16 * 1024;

/// The longest here-document or here-string bash 5.2 on Linux hands `read`
/// through a pipe; a longer one goes through a temporary file, a regular file.
const DOCUMENT_PIPE_MAX: usize = 64 * 1024;

/// Give the turn back with `key`: the engine waker fires first, so the op
/// is runnable again at once (`Shell::runnable`).
fn yield_turn<T>(tcx: &Context<'_>, key: T) -> T {
	tcx.waker().wake_by_ref();
	key
}

/// The error of a read past `limit` bytes
/// ([`EngineConfig::input_limit`](crate::bash::EngineConfig::input_limit));
/// the bytes kept so far are freed.
fn input_too_large(input: &mut Vec<u8>, limit: usize) -> BString {
	drop(std::mem::take(input));
	limit_message(limit)
}

/// The text of [`input_too_large`] for `limit`.
fn limit_message(limit: usize) -> BString {
	let size = if limit.is_multiple_of(1 << 20) {
		format!("{} MiB", limit >> 20)
	} else {
		format!("{limit} bytes")
	};
	BString::from(format!("input exceeds {size}, the most a read keeps"))
}

/// Whether `msg`, a failed read's answer (`ProbeResult::Bytes(Err)`), is the
/// engine's bound on one read ([`input_too_large`]) rather than the
/// `strerror` text of a read the system failed.
pub fn over_input_limit(k: &Kernel, msg: &[u8]) -> bool {
	msg == limit_message(k.engine.config().input_limit).as_slice()
}

/// The cached answer to `p`.
pub fn cached<'s>(sc: &'s Scratch, p: &Probe) -> Option<&'s ProbeResult> {
	sc.probes().iter().find(|(q, _)| q == p).map(|(_, r)| r)
}

/// `/dev/fd/N`, `/proc/self/fd/N`, `/proc/thread-self/fd/N`, `/dev/stdin`,
/// `/dev/stdout`, `/dev/stderr`: the fd number. The engine runs inside the
/// host process, so opening these through the host would reach the host's
/// descriptors instead of the shell's.
pub fn dev_fd(path: &[u8]) -> Option<i32> {
	let n = match path {
		b"/dev/stdin" => return Some(0),
		b"/dev/stdout" => return Some(1),
		b"/dev/stderr" => return Some(2),
		_ => path
			.strip_prefix(b"/dev/fd/")
			.or_else(|| path.strip_prefix(b"/proc/self/fd/"))
			.or_else(|| path.strip_prefix(b"/proc/thread-self/fd/"))?,
	};
	std::str::from_utf8(n).ok()?.parse().ok()
}

/// A synthesized `stat` of an engine fd.
pub(super) fn fd_stat(vp: &Vproc, fd: i32) -> Option<Stat> {
	let h = vp.fds.get(fd)?;
	let kind = match h.kind()? {
		FileKind::Regular => StatKind::File,
		FileKind::Pipe => StatKind::Fifo,
		FileKind::Socket => StatKind::Socket,
		FileKind::Tty | FileKind::Device => StatKind::CharDev,
	};
	Some(Stat {
		kind,
		mode: 0o600,
		size: 0,
		uid: 0,
		gid: 0,
		dev: 0,
		ino: 0,
		nlink: 1,
		mtime_ns: 0,
		atime_ns: 0,
		ctime_ns: 0,
		blocks: 0,
		rdev: 0,
		blksize: 0,
	})
}

/// `stat` (`follow`: not `lstat`) of `path`, continuing the one in flight
/// in `sc`; `None` when it fails.
fn poll_stat(
	cx: &mut Cx<'_>,
	vp: &Vproc,
	sc: &mut Scratch,
	tcx: &mut Context<'_>,
	path: &[u8],
	follow: bool,
) -> Poll<Option<Stat>> {
	if let Some(fd) = dev_fd(path) {
		return Poll::Ready(fd_stat(vp, fd));
	}
	let polled = match &mut sc.live {
		Live::Stat(fut) => fut.poll(tcx),
		_ => match cx.host.fs().stat(BStr::new(path), follow) {
			FsPoll::Ready(polled) => Poll::Ready(polled),
			FsPoll::Pending(mut fut) => {
				let polled = fut.poll(tcx);
				if polled.is_pending() {
					sc.live = Live::Stat(fut);
				}
				polled
			},
		},
	};
	polled.map(|r| {
		sc.live = Live::None;
		r.ok()
	})
}

/// Perform `probe` (or continue it); `Err` is the wait key while it is pending.
pub fn perform(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	sc: &mut Scratch,
	probe: &Probe,
) -> Result<ProbeResult, WaitKey> {
	begin(sc, probe);
	let mut tcx = Context::from_waker(&k.waker);
	let res = match probe {
		Probe::Stat { path, follow } => match poll_stat(cx, vp, sc, &mut tcx, path, *follow) {
			Poll::Ready(st) => ProbeResult::Stat(st),
			Poll::Pending => return Err(WaitKey::Fs { op: FsOp::Stat, path: path.clone() }),
		},
		Probe::StatAll { paths, ends } => loop {
			let done = sc.io().zsh().stats.len();
			let Some(path) = paths.get(done) else {
				break ProbeResult::Stats(std::mem::take(&mut sc.io().zsh().stats));
			};
			match poll_stat(cx, vp, sc, &mut tcx, path, true) {
				Poll::Ready(st) => {
					let file = st.as_ref().is_some_and(|s| s.kind != StatKind::Dir)
						&& u32::try_from(done).is_ok_and(|d| ends.binary_search(&d).is_ok());
					sc.io().zsh().stats.push(st);
					// Later paths are asked only if the search goes on.
					if file {
						break ProbeResult::Stats(std::mem::take(&mut sc.io().zsh().stats));
					}
				},
				Poll::Pending => return Err(WaitKey::Fs { op: FsOp::Stat, path: path.clone() }),
			}
		},
		Probe::Access { path, mode } => {
			if let Some(fd) = dev_fd(path) {
				return Ok(finish(
					sc,
					ProbeResult::Ok(vp.fds.get(fd).is_some_and(|handle| handle.is_open())),
				));
			}
			let mut want = Access::EXISTS;
			for (bit, a) in [(1, Access::READ), (2, Access::WRITE), (4, Access::EXEC)] {
				if mode & bit != 0 {
					want = want.with(a);
				}
			}
			let polled = match &mut sc.live {
				Live::Access(fut) => fut.poll(&mut tcx),
				_ => match cx.host.fs().access(BStr::new(path), want) {
					FsPoll::Ready(polled) => Poll::Ready(polled),
					FsPoll::Pending(mut fut) => {
						let polled = fut.poll(&mut tcx);
						if polled.is_pending() {
							sc.live = Live::Access(fut);
						}
						polled
					},
				},
			};
			match polled {
				Poll::Ready(polled) => ProbeResult::Ok(polled.is_ok()),
				Poll::Pending => return Err(WaitKey::Fs { op: FsOp::Access, path: path.clone() }),
			}
		},
		Probe::Chdir { path } => {
			let polled = match &mut sc.live {
				Live::Access(fut) => fut.poll(&mut tcx),
				_ => match cx.host.fs().chdir_check(BStr::new(path)) {
					FsPoll::Ready(polled) => Poll::Ready(polled),
					FsPoll::Pending(mut fut) => {
						let polled = fut.poll(&mut tcx);
						if polled.is_pending() {
							sc.live = Live::Access(fut);
						}
						polled
					},
				},
			};
			match polled {
				Poll::Ready(Ok(())) => ProbeResult::Bytes(Ok(BString::default())),
				Poll::Ready(Err(e)) => {
					ProbeResult::Bytes(Err(BString::from(diag::strerror(&e).as_bytes())))
				},
				Poll::Pending => {
					return Err(WaitKey::Fs { op: FsOp::ChdirCheck, path: path.clone() });
				},
			}
		},
		Probe::Path { name, path } => {
			let io = sc.io();
			if io.search.is_none() {
				let extensions = executable_extensions(k, cx, vp);
				io.search = Some(Box::new(PathSearch {
					cands:         candidates(
						path,
						name,
						&vp.cwd,
						k.engine.config().platform,
						&extensions,
					),
					idx:           0,
					checking_exec: false,
					nonexec:       None,
					relative:      Vec::new(),
					run:           None,
					entries:       Vec::new(),
					hashed:        None,
				}));
			}
			// zsh `findcmd` takes only a command (`iscom`, an executable
			// regular file): a file it may not run is no find, where bash
			// shows one when nothing better is there.
			let zsh = vp.mode.dialect() == crate::bash::ids::Dialect::Zsh;
			match path_search(&mut tcx, cx, sc, zsh, zsh) {
				// Windows reports the probed path: `shown_candidate` splits PATH
				// on `:` and its `idx` stops addressing one entry once every
				// entry expands to a name plus its PATHEXT candidates.
				Search::Found(found) | Search::Refused(found)
					if k.engine.config().platform == Platform::Windows =>
				{
					ProbeResult::Path(Some(found))
				},
				// bash shows `dir/name` as built (`./e` for an empty entry).
				Search::Found(_) | Search::Refused(_) => {
					let idx = sc
						.io
						.as_ref()
						.and_then(|io| io.search.as_ref())
						.map_or(0, |s| s.idx);
					ProbeResult::Path(shown_candidate(path, name, idx))
				},
				Search::NotFound => ProbeResult::Path(None),
				Search::Pending(key) => return Err(key),
			}
		},
		Probe::ZshPath { name, path, entry } => {
			let extensions = executable_extensions(k, cx, vp);
			let platform = k.engine.config().platform;
			let entry = entry.as_ref().map(|e| e.as_slice());
			let cands = zsh_candidates(path, name, &vp.cwd, platform, &extensions, entry);
			let io = sc.io();
			if io.search.is_none() {
				io.search = Some(Box::new(PathSearch {
					cands:         cands.iter().map(|c| c.file.clone()).collect(),
					idx:           0,
					checking_exec: false,
					nonexec:       None,
					relative:      Vec::new(),
					run:           None,
					entries:       Vec::new(),
					hashed:        None,
				}));
			}
			// zsh `iscom`: only an executable regular file is a command.
			match path_search(&mut tcx, cx, sc, true, true) {
				Search::Found(_) => {
					let idx = sc
						.io
						.as_ref()
						.and_then(|io| io.search.as_ref())
						.map_or(0, |s| s.idx);
					ProbeResult::Path(cands.get(idx).map(|c| c.shown.clone()))
				},
				Search::Refused(_) | Search::NotFound => ProbeResult::Path(None),
				Search::Pending(key) => return Err(key),
			}
		},
		Probe::Read { path } | Probe::ReadHead { path, .. } => {
			let max = match probe {
				Probe::ReadHead { max, .. } => Some(*max),
				_ => None,
			};
			if let Some(fd) = dev_fd(path) {
				// `. /dev/stdin`: the engine's fd, not the host process's. Read
				// whole even for `ReadHead`: what it consumes cannot be read again.
				let handle = vp.fds.handle(fd);
				let limit = k.engine.config().input_limit;
				let input = &mut sc.io().input;
				let mut reads = 0;
				loop {
					if reads == READS_PER_TURN {
						return Err(yield_turn(&tcx, WaitKey::Read { fd }));
					}
					reads += 1;
					let mut buf = [0u8; 8192];
					match handle.poll_read(&mut tcx, &mut buf) {
						Poll::Ready(Ok(0)) => {
							break ProbeResult::Bytes(Ok(BString::from(std::mem::take(input))));
						},
						Poll::Ready(Ok(n)) if input.len() + n > limit => {
							break ProbeResult::Bytes(Err(input_too_large(input, limit)));
						},
						Poll::Ready(Ok(n)) => input.extend_from_slice(&buf[..n]),
						Poll::Ready(Err(e)) => {
							break ProbeResult::Bytes(Err(BString::from(diag::strerror(&e).as_bytes())));
						},
						Poll::Pending => return Err(WaitKey::Read { fd }),
					}
				}
			} else {
				match read_file(&mut tcx, cx, sc, path, max, k.engine.config().input_limit) {
					Poll::Ready(polled) => ProbeResult::Bytes(polled),
					Poll::Pending => return Err(WaitKey::Fs { op: FsOp::Open, path: path.clone() }),
				}
			}
		},
		Probe::DumpHas(q) => {
			let (path, name) = (&q.path, &q.name);
			let stamp = (q.mtime_ns, q.size);
			let funcs = match k.dump_funcs(path, stamp) {
				Some(funcs) => funcs,
				None => match read_file(&mut tcx, cx, sc, path, None, k.engine.config().input_limit) {
					Poll::Ready(Ok(data)) => {
						let funcs = super::zsh::zwc::DumpHeader::parse(&data).map_or_else(
							|_| std::collections::HashSet::new(),
							|head| head.loadable(&data),
						);
						let funcs = std::sync::Arc::new(funcs);
						k.cache_dump_funcs(path, stamp, std::sync::Arc::clone(&funcs));
						funcs
					},
					Poll::Ready(Err(_)) => std::sync::Arc::default(),
					Poll::Pending => return Err(WaitKey::Fs { op: FsOp::Open, path: path.clone() }),
				},
			};
			ProbeResult::Ok(funcs.contains(name.as_slice()))
		},
		Probe::RealPath { path } | Probe::Backing { path } => {
			let asked = |fs: &mut dyn crate::bash::fs::Fs| {
				if matches!(probe, Probe::Backing { .. }) {
					fs.backing_path(BStr::new(path))
				} else {
					fs.realpath(BStr::new(path))
				}
			};
			let polled = match &mut sc.live {
				Live::Path(fut) => fut.poll(&mut tcx),
				_ => match asked(cx.host.fs()) {
					FsPoll::Ready(polled) => Poll::Ready(polled),
					FsPoll::Pending(mut fut) => {
						let polled = fut.poll(&mut tcx);
						if polled.is_pending() {
							sc.live = Live::Path(fut);
						}
						polled
					},
				},
			};
			match polled {
				Poll::Ready(polled) => ProbeResult::Path(polled.ok()),
				Poll::Pending => return Err(WaitKey::Fs { op: FsOp::RealPath, path: path.clone() }),
			}
		},
		Probe::Glob { pattern, opts } => {
			let mut walk = sc
				.io()
				.walk
				.take()
				.unwrap_or_else(|| Box::new(Walk::new(pattern)));
			match walk.poll(&mut tcx, cx, sc, &vp.cwd, *opts) {
				Ok(paths) => ProbeResult::Paths(paths),
				Err(key) => {
					sc.io().walk = Some(walk);
					return Err(key);
				},
			}
		},
		// fd-level probes change the fd table: only a builtin asks for them,
		// and its probes go through `perform_mut`.
		Probe::Fd(_) => ProbeResult::Fd(Box::new(super::fdprobe::FdAnswer::Err(
			super::fsprobe::FsErr::of(&std::io::Error::from(std::io::ErrorKind::Unsupported)),
		))),
		Probe::Fs { req, .. } => ProbeResult::Fs(super::fsprobe::perform(&mut tcx, cx, vp, sc, req)?),
		// Only the `zftp` builtin asks, through `perform_mut`.
		Probe::Zftp { .. } => {
			ProbeResult::Zftp(Box::new(super::builtins::zsh_mod_zftp::ZftpAns::Done))
		},
		// A program's shell has no history files
		// ([`crate::bash::Profile::Tool`]): reads find none, writes fail; only
		// the clock steps run.
		Probe::Hist { op, .. }
			if !matches!(**op, HistOp::Now | HistOp::Sleep { .. })
				&& super::is_tool(cx.store, vp).unwrap_or(true) =>
		{
			ProbeResult::Hist(Box::new(Err(HistErr {
				kind: ErrKind::Other,
				msg:  BString::from("history files are not available in this shell"),
			})))
		},
		Probe::Hist { op, .. } => match super::builtins::history::io::perform(&mut tcx, cx, sc, op) {
			Poll::Ready(answer) => ProbeResult::Hist(Box::new(answer)),
			Poll::Pending => return Err(WaitKey::Fs { op: FsOp::HistFile, path: op.path() }),
		},
		Probe::Ready { fd } => {
			// `read -t 0`: is input available, without consuming it.
			let handle = input_handle(k, vp, *fd);
			ProbeResult::Ok(handle.is_open() && handle.poll_read(&mut tcx, &mut []).is_ready())
		},
		Probe::Input { fd, delim, lines, nchars, timeout_ns, squeeze_nul, span_parts, .. } => {
			let handle = input_handle(k, vp, *fd);
			let file = handle.kind() == Some(FileKind::Regular);
			// What a host reads ahead for an external is taken byte by byte
			// too: giving some back moves the external's input as well.
			let seekable = file && !handle.is_read_ahead();
			// A Windows console in line mode ends a line with `\r\n`; a Unix
			// terminal maps the `\r` to `\n` itself (ICRNL). Pipes and files
			// keep their `\r`, as zsh does.
			let console_lines = delim == &Some(b'\n')
				&& handle.kind() == Some(FileKind::Tty)
				&& k.engine.config().platform == Platform::Windows;
			let squeeze_nul = *squeeze_nul && *delim != Some(0);
			let limit = k.engine.config().input_limit;
			// The parts of one read share the bound: what the earlier parts
			// kept leaves less room for this one.
			let room = if *span_parts {
				let earlier: usize = sc
					.probes()
					.iter()
					.filter_map(|(p, r)| match (p, r) {
						(Probe::Input { span_parts: true, .. }, ProbeResult::Input { data, .. }) => {
							Some(data.len())
						},
						_ => None,
					})
					.sum();
				limit.saturating_sub(earlier)
			} else {
				limit
			};
			// A kept deadline is checked before the turn's first read; a new
			// one only once a read would wait, so a zero timeout still takes
			// input that is there. A timer is armed only for a read that waits.
			let kept = match &sc.live {
				Live::ReadDeadline(at) => Some(*at),
				Live::ReadTimer(armed) => Some(armed.0),
				_ => None,
			};
			// `-t` has no effect when reading from regular files (bash's
			// `read`): such a read runs to its delimiter or end of file. A
			// here-document or here-string is a regular file only here; bash
			// passes a short one through a pipe, which keeps the timeout.
			let regular = file
				&& handle
					.document_len()
					.is_none_or(|len| len > DOCUMENT_PIPE_MAX);
			let timeout_ns = if regular { None } else { *timeout_ns };
			let (at, check_first) = match (timeout_ns, kept) {
				(None, _) => (None, false),
				(Some(_), Some(at)) => (Some(at), true),
				(Some(t), None) => {
					let at = Deadline(cx.host.now_ns().saturating_add(t));
					sc.live = Live::ReadDeadline(at);
					(Some(at), false)
				},
			};
			// The bytes so far, beside `sc.live` (the deadline).
			let input = &mut sc.io.get_or_insert_with(Box::default).input;
			let lines = (*lines).max(1) as usize;
			// Delimiters read so far.
			#[expect(clippy::naive_bytecount, reason = "bytecount is not a omp-shell dependency")]
			let mut seen = delim.map_or(0, |d| input.iter().filter(|&&c| c == d).count());
			let mut reads = 0;
			loop {
				let done_len = nchars.is_some_and(|n| input.len() >= n);
				let done_delim = delim.is_some() && seen >= lines;
				if done_len || done_delim {
					break ProbeResult::Input {
						data:      line_input(std::mem::take(input), console_lines),
						eof:       false,
						timed_out: false,
					};
				}
				if reads == 0
					&& check_first
					&& let Some(at) = at
					&& passed(cx, at)
				{
					break timed_out(input);
				}
				if reads == READS_PER_TURN {
					return Err(yield_turn(&tcx, WaitKey::Read { fd: *fd }));
				}
				reads += 1;
				// On seekable fds read ahead, then give back what follows
				// the last delimiter wanted. A line mostly fits the first,
				// short read: what is read past it is only given back.
				let want = match (seekable, input.is_empty()) {
					(false, _) => 1,
					(true, true) => 256,
					(true, false) => 4096,
				};
				let want = nchars.map_or(want, |n| want.min(n - input.len()));
				let start = input.len();
				input.resize(start + want, 0);
				let polled = handle.poll_read(&mut tcx, &mut input[start..]);
				let got = match &polled {
					Poll::Ready(Ok(n)) => *n,
					_ => 0,
				};
				input.truncate(start + got);
				match polled {
					Poll::Ready(Ok(0) | Err(_)) => {
						break ProbeResult::Input {
							data:      line_input(std::mem::take(input), console_lines),
							eof:       true,
							timed_out: false,
						};
					},
					Poll::Ready(Ok(n)) => {
						let mut cut = None;
						if let Some(d) = *delim {
							for (i, _) in input[start..].iter().enumerate().filter(|&(_, &c)| c == d) {
								seen += 1;
								if seen == lines {
									cut = Some(i + 1);
									break;
								}
							}
						}
						if let Some(c) = cut
							&& c < n
						{
							input.truncate(start + c);
							let _ = handle.seek(crate::bash::fs::SeekFrom::Current(c as i64 - n as i64));
						}
						if squeeze_nul {
							squeeze_nul_runs(input, start);
						}
						if input.len() > room {
							break ProbeResult::Bytes(Err(input_too_large(input, limit)));
						}
					},
					Poll::Pending => {
						if let Some(at) = at {
							if passed(cx, at) {
								break timed_out(input);
							}
							let mut armed = match std::mem::take(&mut sc.live) {
								Live::ReadTimer(armed) => armed,
								_ => Box::new((at, cx.host.timer(at))),
							};
							let fired = armed.1.poll(&mut tcx).is_ready();
							sc.live = Live::ReadTimer(armed);
							if fired {
								break timed_out(input);
							}
						}
						return Err(WaitKey::Read { fd: *fd });
					},
				}
			}
		},
	};
	Ok(finish(sc, res))
}

/// Whether the host's clock has reached `at`.
fn passed(cx: &Cx<'_>, at: Deadline) -> bool {
	cx.host.now_ns() >= at.0
}

/// The answer of an input probe out of time. Partial input is kept, as
/// bash's `read -t` does.
fn timed_out(input: &mut Vec<u8>) -> ProbeResult {
	ProbeResult::Input {
		data:      BString::from(std::mem::take(input)),
		eof:       false,
		timed_out: true,
	}
}

/// The fd an input probe reads: `fd` of the table, or the shell's
/// terminal for [`Probe::TERMINAL_FD`] (a closed fd when there is none).
fn input_handle(k: &Kernel, vp: &Vproc, fd: i32) -> FdRef {
	if fd == Probe::TERMINAL_FD {
		return super::jobctl::open_key_terminal(k, vp).unwrap_or_else(|| vp.fds.handle(fd));
	}
	vp.fds.handle(fd)
}

/// Input read, with each `\r\n` turned into `\n` for a `console`'s lines.
fn line_input(mut data: Vec<u8>, console: bool) -> BString {
	if !console {
		return data.into();
	}
	let mut w = 0;
	for r in 0..data.len() {
		if data[r] == b'\r' && data.get(r + 1) == Some(&b'\n') {
			continue;
		}
		data[w] = data[r];
		w += 1;
	}
	data.truncate(w);
	BString::from(data)
}

/// Keep each run of NUL bytes in `input[start..]` as one NUL, joining a
/// run that began before `start`.
fn squeeze_nul_runs(input: &mut Vec<u8>, start: usize) {
	let mut w = start;
	for r in start..input.len() {
		let c = input[r];
		if c == 0 && w > 0 && input[w - 1] == 0 {
			continue;
		}
		input[w] = c;
		w += 1;
	}
	input.truncate(w);
}

/// [`perform`] for a builtin's probe ([`Need::Probe`](super::builtins::Need)):
/// the fd-level probes ([`Probe::Fd`]) may install descriptors in `vp`'s
/// fd table ([`super::fdprobe`]); everything else is [`perform`].
pub fn perform_mut(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	sc: &mut Scratch,
	probe: &Probe,
) -> Result<ProbeResult, WaitKey> {
	if let Probe::Zftp { op, .. } = probe {
		begin(sc, probe);
		let answer = super::builtins::zsh_mod_zftp::io::perform(k, cx, vp, sc, op)?;
		return Ok(finish(sc, ProbeResult::Zftp(Box::new(answer))));
	}
	let Probe::Fd(fp) = probe else {
		return perform(k, cx, vp, sc, probe);
	};
	begin(sc, probe);
	let answer = super::fdprobe::perform(k, cx, vp, sc, fp)?;
	Ok(finish(sc, ProbeResult::Fd(Box::new(answer))))
}

/// Start `probe` unless it is the one in flight: forget the progress of
/// another.
pub(super) fn begin(sc: &mut Scratch, probe: &Probe) {
	let io = sc.io();
	if io.probing.as_ref() != Some(probe) {
		io.probing = Some(probe.clone());
		io.search = None;
		io.walk = None;
		io.input.clear();
		if let Some(z) = io.zsh.as_mut() {
			z.stats.clear();
		}
		keep_deadline(&mut sc.live, Some(probe));
	}
}

/// Cache `r` as the answer of the probe in flight.
pub(super) fn finish(sc: &mut Scratch, r: ProbeResult) -> ProbeResult {
	let io = sc.io();
	io.search = None;
	io.walk = None;
	let probe = io.probing.take();
	keep_deadline(&mut sc.live, probe.as_ref());
	if let Some(p) = probe {
		sc.io().probes.push((p, r.clone()));
	}
	r
}

/// Clear `live` between two probes. `probe` is the one that ends or starts;
/// with `span_parts` set it keeps the deadline of its read, not the timer.
fn keep_deadline(live: &mut Live, probe: Option<&Probe>) {
	let keep = matches!(probe, Some(Probe::Input { span_parts: true, .. }));
	*live = match std::mem::take(live) {
		Live::ReadDeadline(at) if keep => Live::ReadDeadline(at),
		Live::ReadTimer(armed) if keep => Live::ReadDeadline(armed.0),
		_ => Live::None,
	};
}

fn read_file(
	tcx: &mut Context<'_>,
	cx: &mut Cx<'_>,
	sc: &mut Scratch,
	path: &BString,
	max: Option<usize>,
	limit: usize,
) -> Poll<Result<BString, BString>> {
	let err = |e: &std::io::Error| BString::from(diag::strerror(e).as_bytes());
	// The bytes so far, beside `sc.live` (the file).
	let input = &mut sc.io.get_or_insert_with(Box::default).input;
	let mut reads = 0;
	loop {
		match &mut sc.live {
			Live::None => {
				input.clear();
				if max == Some(0) {
					return Poll::Ready(Ok(BString::default()));
				}
				let opened = cx.host.fs().open(BStr::new(path), OpenFlags::READ, 0);
				match opened {
					FsPoll::Ready(Ok(f)) => sc.live = Live::File(f),
					FsPoll::Ready(Err(e)) => return Poll::Ready(Err(err(&e))),
					FsPoll::Pending(f) => sc.live = Live::Open(f),
				}
			},
			Live::Open(f) => match f.poll(tcx) {
				Poll::Ready(Ok(file)) => sc.live = Live::File(file),
				Poll::Ready(Err(e)) => return Poll::Ready(Err(err(&e))),
				Poll::Pending => return Poll::Pending,
			},
			Live::File(f) => {
				if max.is_some_and(|m| input.len() >= m) {
					return Poll::Ready(Ok(BString::from(std::mem::take(input))));
				}
				if reads == READS_PER_TURN {
					return yield_turn(tcx, Poll::Pending);
				}
				reads += 1;
				let mut buf = [0u8; 8192];
				let cap = max.map_or(buf.len(), |m| (m - input.len()).min(buf.len()));
				match f.poll_read(tcx, &mut buf[..cap]) {
					Poll::Ready(Ok(0)) => {
						return Poll::Ready(Ok(BString::from(std::mem::take(input))));
					},
					Poll::Ready(Ok(n)) if input.len() + n > limit => {
						return Poll::Ready(Err(input_too_large(input, limit)));
					},
					Poll::Ready(Ok(n)) => {
						input.extend_from_slice(&buf[..n]);
						if max.is_some_and(|m| input.len() >= m) {
							return Poll::Ready(Ok(BString::from(std::mem::take(input))));
						}
					},
					Poll::Ready(Err(e)) => return Poll::Ready(Err(err(&e))),
					Poll::Pending => return Poll::Pending,
				}
			},
			_ => sc.live = Live::None,
		}
	}
}

/// The standard utilities' path `command -p` searches (bash's
/// `conf_standard_path`: `confstr(_CS_PATH)` of the platform's C library).
pub const fn standard_path(platform: crate::bash::ids::Platform) -> &'static str {
	match platform {
		crate::bash::ids::Platform::MacOs => "/usr/bin:/bin:/usr/sbin:/sbin",
		crate::bash::ids::Platform::Linux => "/bin:/usr/bin",
		crate::bash::ids::Platform::Windows => "/bin;/usr/bin",
	}
}

/// The `$PATH` list separator on `platform`.
pub const fn path_separator(platform: Platform) -> u8 {
	if matches!(platform, Platform::Windows) {
		b';'
	} else {
		b':'
	}
}

/// `dir/name` for every `$PATH` entry; on Windows each is followed by the
/// `extensions` (`PATHEXT`) spellings unless `name` already ends in one. An
/// empty or `.` entry is the current directory, where an empty name names
/// no file (zsh runs `execve("")` there, bash skips the directory `./`):
/// its candidate is empty.
pub fn candidates(
	path: &[u8],
	name: &[u8],
	cwd: &[u8],
	platform: Platform,
	extensions: &[String],
) -> Vec<BString> {
	let has_extension = extensions.iter().any(|ext| {
		name.len() >= ext.len() && name[name.len() - ext.len()..].eq_ignore_ascii_case(ext.as_bytes())
	});
	let suffixes = if has_extension { &[] } else { extensions };
	let mut out = Vec::new();
	for dir in path.split(|&c| c == path_separator(platform)) {
		if name.is_empty() && (dir.is_empty() || dir == b".") {
			out.push(BString::default());
			continue;
		}
		let dir = if dir.is_empty() {
			BString::from(cwd)
		} else {
			absolute_on(cwd, dir, platform)
		};
		let base = join_on(&dir, name, platform);
		// The bare name first, then its PATHEXT spellings.
		let at = out.len();
		out.push(base);
		for ext in suffixes {
			let base = &out[at];
			let mut p = BString::from(Vec::with_capacity(base.len() + ext.len()));
			p.extend_from_slice(base);
			p.extend_from_slice(ext.as_bytes());
			out.push(p);
		}
	}
	out
}

/// The shell's `PATHEXT` suffixes, normalized as the exec check reads them
/// ([`Pathext`](crate::sys::pathext::Pathext)); empty off Windows.
pub fn executable_extensions(k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> Vec<String> {
	if k.engine.config().platform != Platform::Windows {
		return Vec::new();
	}
	let var = super::state::lookup_special(&k.root, cx.store, vp, b"PATHEXT")
		.ok()
		.flatten();
	let raw = var
		.as_ref()
		.and_then(|v| v.as_scalar())
		.map(String::from_utf8_lossy);
	crate::sys::pathext::Pathext::parse(raw.as_deref().map(std::ffi::OsStr::new)).into_extensions()
}

/// The `idx`th `$PATH` candidate as bash prints it (`type -p`,
/// `command -v`, `hash -t`): `dir/name`, an empty entry read as `.`.
pub fn shown_candidate(path: &[u8], name: &[u8], idx: usize) -> Option<BString> {
	let dir = path.split(|&c| c == b':').nth(idx)?;
	let mut p = BString::from(if dir.is_empty() { b".".as_slice() } else { dir });
	if !p.ends_with(b"/") {
		p.push(b'/');
	}
	p.extend_from_slice(name);
	Some(p)
}

/// Whether `dir`, an element of `$PATH`, is relative on `platform`: zsh's
/// test (`**pp != '/'`), the empty element (the working directory) too. On
/// Windows a drive or UNC path is absolute and a drive-relative one
/// (`C:bin`) is not; an MSYS drive alias (`/c/x`) starts with `/`.
pub fn relative_dir(dir: &[u8], platform: Platform) -> bool {
	!(dir.first() == Some(&b'/')
		|| url_root_len(dir).is_some()
		|| (platform == Platform::Windows && is_windows_absolute(dir)))
}

/// One file zsh tries for a command name ([`zsh_candidates`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ZshCand {
	/// The file, absolute against the working directory.
	pub file:     BString,
	/// How zsh's `findcmd` spells it: the `$PATH` element, a `/` and the
	/// name (`b/p`, `./p`), the name alone for an empty element.
	pub shown:    BString,
	/// From a relative element ([`relative_dir`]): zsh hashes no such file.
	pub relative: bool,
}

/// The files zsh tries, in order, for the command `name` (without a slash)
/// over `$PATH` = `path` (zsh `findcmd` and `execute`). With `entry`, the
/// file of the command table's entry for `name` that a search made (not
/// `hash NAME=PATH`), they start with the relative elements before the
/// entry's own, which the working directory `cwd` decides, and the entry;
/// then come all the elements in order. `exts`: the Windows `PATHEXT`
/// spellings ([`candidates`]). zsh joins an element and the name with a
/// `/` whatever the element ends with: `/usr/bin/` gives `/usr/bin//sort`
/// (zsh 5.9 `whence -v`, `hash` and `=sort` print it so).
pub fn zsh_candidates(
	path: &[u8],
	name: &[u8],
	cwd: &[u8],
	platform: Platform,
	exts: &[String],
	entry: Option<&[u8]>,
) -> Vec<ZshCand> {
	let per_dir: Vec<Vec<ZshCand>> = path
		.split(|&c| c == path_separator(platform))
		.map(|dir| {
			let relative = relative_dir(dir, platform);
			candidates(dir, name, cwd, platform, exts)
				.into_iter()
				.map(|file| {
					let file = zsh_join(file, dir);
					let shown = if relative {
						let tail = file
							.rsplit(|&c| c == b'/' || c == b'\\')
							.next()
							.unwrap_or_default();
						let mut s = BString::from(dir);
						if !dir.is_empty() {
							s.push(b'/');
						}
						s.extend_from_slice(tail);
						s
					} else {
						file.clone()
					};
					ZshCand { file, shown, relative }
				})
				.collect()
		})
		.collect();
	let mut out = Vec::new();
	if let Some(entry) = entry {
		let at = per_dir
			.iter()
			.position(|cs| cs.iter().any(|c| c.file == entry))
			.unwrap_or(0);
		out.extend(
			per_dir[..at]
				.iter()
				.flatten()
				.filter(|c| c.relative)
				.cloned(),
		);
		out.push(ZshCand { file: entry.into(), shown: entry.into(), relative: false });
	}
	out.extend(per_dir.into_iter().flatten());
	out
}

/// zsh's join of the `$PATH` element `dir` and a name: [`candidates`]
/// writes one `/` between them, zsh always adds one, so an element ending
/// in `/` gives `dir//name`.
fn zsh_join(file: BString, dir: &[u8]) -> BString {
	if !dir.ends_with(b"/") || file.is_empty() {
		return file;
	}
	let Some(at) = file.iter().rposition(|&c| c == b'/') else {
		return file;
	};
	let mut out = BString::from(&file[..=at]);
	out.push(b'/');
	out.extend_from_slice(&file[at + 1..]);
	out
}

/// Whether `dir`, an element of `$PATH` or the directory of a hash entry,
/// names the working directory as bash tests it (`*xpath == '.'` and the
/// same file as `.`): empty (bash reads it as `.`), `.`, `./`, `./.`.
pub fn names_cwd(dir: &[u8]) -> bool {
	dir.is_empty()
		|| (dir[0] == b'.'
			&& dir
				.split(|&c| c == b'/')
				.all(|part| part.is_empty() || part == b"."))
}

/// bash's hash entry for each candidate of [`candidates`], in its order
/// (`find_user_command_in_path`, `phash_insert`): the file of a relative
/// element keeps that element's spelling (`b/p`, and `./p` for an empty
/// or `.` element: `sh_makepath`), one of an absolute element is its path;
/// and whether an element naming the working directory ([`names_cwd`])
/// came before or with it (`dot_found_in_search`: `HASH_CHKDOT`).
pub fn bash_entries(
	path: &[u8],
	name: &[u8],
	cwd: &[u8],
	platform: Platform,
	exts: &[String],
) -> Vec<(BString, bool)> {
	let mut dot = false;
	let mut out = Vec::new();
	for dir in path.split(|&c| c == path_separator(platform)) {
		dot |= names_cwd(dir);
		let relative = relative_dir(dir, platform);
		for file in candidates(dir, name, cwd, platform, exts) {
			let entry = if relative && !file.is_empty() {
				let tail = file
					.rsplit(|&c| c == b'/' || c == b'\\')
					.next()
					.unwrap_or_default();
				let mut s = BString::from(if dir.is_empty() { b".".as_slice() } else { dir });
				if !s.ends_with(b"/") {
					s.push(b'/');
				}
				s.extend_from_slice(tail);
				s
			} else {
				file
			};
			out.push((entry, dot));
		}
	}
	out
}

/// The files bash's `phash_search` tries first for the hash entry `entry`
/// of `name`, each with its spelling: `./` and the entry when the entry is
/// relative (`HASH_RELPATH`: `b/p` tries `./b/p`), else `./NAME` when
/// `chkdot` ([`Record::CMD_CHKDOT`](crate::bash::store::Record::CMD_CHKDOT)),
/// with its Windows `PATHEXT` spellings; none for any other entry.
pub fn bash_dotted(
	name: &[u8],
	entry: &[u8],
	chkdot: bool,
	cwd: &[u8],
	platform: Platform,
	exts: &[String],
) -> Vec<(BString, BString)> {
	if relative_dir(entry, platform) {
		let shown = if entry.starts_with(b"./") {
			BString::from(entry)
		} else {
			let mut s = BString::from("./");
			s.extend_from_slice(entry);
			s
		};
		return vec![(absolute_on(cwd, &shown, platform), shown)];
	}
	if !chkdot {
		return Vec::new();
	}
	candidates(b".", name, cwd, platform, exts)
		.into_iter()
		.map(|file| {
			let tail = file
				.rsplit(|&c| c == b'/' || c == b'\\')
				.next()
				.unwrap_or_default();
			let mut shown = BString::from("./");
			shown.extend_from_slice(tail);
			(file, shown)
		})
		.collect()
}

/// bash `phash_search` when no file of [`bash_dotted`] is an executable
/// one: an entry spelled from `.` whose directory names the working
/// directory (`./p`) gives no answer, and the name is searched for again;
/// any other entry is the answer (`b/p` from `/` fails: `No such file or
/// directory`).
pub fn bash_entry_gone(entry: &[u8]) -> bool {
	entry.first() == Some(&b'.')
		&& entry
			.iter()
			.rposition(|&c| c == b'/')
			.is_some_and(|i| names_cwd(&entry[..i]))
}

/// bash's hash entry and its `HASH_CHKDOT` mark ([`bash_entries`]) for
/// `found`, the file or the spelling a search of `name` gave
/// ([`Probe::Path`]): `found` itself without the mark when no candidate
/// is it.
pub fn bash_entry_for(
	path: &[u8],
	name: &[u8],
	cwd: &[u8],
	platform: Platform,
	exts: &[String],
	found: &[u8],
) -> (BString, bool) {
	candidates(path, name, cwd, platform, exts)
		.into_iter()
		.zip(bash_entries(path, name, cwd, platform, exts))
		.find(|(file, (entry, _))| file == found || entry == found)
		.map_or_else(|| (BString::from(found), false), |(_, e)| e)
}

pub use crate::bash::fs::url_root_len;

/// `name` made absolute against `cwd`: a name starting with `/` or a URL
/// path ([`url_root_len`]) is already absolute. An empty name stays empty:
/// it names no file (the kernel's `ENOENT`), not the working directory.
pub fn absolute(cwd: &[u8], name: &[u8]) -> BString {
	absolute_on(
		cwd,
		name,
		if cfg!(windows) {
			Platform::Windows
		} else {
			Platform::Linux
		},
	)
}

/// [`absolute`] for the configured shell platform: the Windows drive, UNC
/// and MSYS drive-alias (`/c/x` → `C:/x`) rules stay testable on any host
/// instead of compiling only on Windows.
pub fn absolute_on(cwd: &[u8], name: &[u8], platform: Platform) -> BString {
	if platform == Platform::Windows
		&& let Some(native) = msys_drive_path(name)
	{
		return native;
	}
	if name.is_empty() || name.first() == Some(&b'/') || url_root_len(name).is_some() {
		return name.into();
	}
	if platform == Platform::Windows {
		if is_windows_absolute(name) {
			return name.into();
		}
		if let Some((drive, rest)) = drive_relative(name) {
			// `C:file` is that drive's current directory, which this shell
			// keeps only for the drive it is on; on any other drive it is
			// the root, as it is for a process that never went there.
			if windows_drive(cwd).is_some_and(|c| c.eq_ignore_ascii_case(&drive)) {
				return join_on(cwd, rest, platform);
			}
			return join_on(&[drive, b':', b'/'], rest, platform);
		}
		if is_verbatim(cwd) {
			return join_on(cwd, name, platform);
		}
	}
	let mut p = BString::from(cwd);
	if !p.ends_with(b"/") {
		p.push(b'/');
	}
	p.extend_from_slice(name);
	p
}

/// A Windows verbatim path (`\\?\C:\x`, `\\?\UNC\srv\share`), which `cd -P`
/// keeps for a long path ([`crate::bash::fs::plain_windows_path`]).
fn is_verbatim(path: &[u8]) -> bool {
	path.starts_with(br"\\?\")
}

/// `name` in the directory `dir`. Windows takes a verbatim `dir`
/// ([`is_verbatim`]) as written: a `/` there is no separator and `.` and
/// `..` are names, so every file call on such a spelling fails. There
/// `name` goes in with `\`, and its `.` and `..` resolve as Windows resolves
/// them in a plain path (`..` stops at the root). Elsewhere `/` joins, as
/// before.
fn join_on(dir: &[u8], name: &[u8], platform: Platform) -> BString {
	let mut p = BString::from(dir);
	if platform == Platform::Windows && is_verbatim(dir) {
		let root = verbatim_root_len(dir);
		for part in name.split(|&c| c == b'/' || c == b'\\') {
			match part {
				b"" | b"." => {},
				b".." => {
					let end = p[root..]
						.iter()
						.rposition(|&c| c != b'\\')
						.map_or(root, |i| root + i + 1);
					let cut = p[root..end]
						.iter()
						.rposition(|&c| c == b'\\')
						.map_or(root, |i| root + i);
					p.truncate(cut.max(root));
				},
				part => {
					if !p.ends_with(b"\\") {
						p.push(b'\\');
					}
					p.extend_from_slice(part);
				},
			}
		}
		return p;
	}
	if !(p.ends_with(b"/") || platform == Platform::Windows && p.ends_with(b"\\")) {
		p.push(b'/');
	}
	p.extend_from_slice(name);
	p
}

/// The length of the root of the verbatim path `path`, which `..` does not
/// climb above: `\\?\C:\`, `\\?\UNC\srv\share\`, or `\\?\` and its first
/// component (`\\?\Volume{…}\`); all of `path` when it ends there.
fn verbatim_root_len(path: &[u8]) -> usize {
	let unc = path.len() >= 8 && path[4..8].eq_ignore_ascii_case(br"UNC\");
	let (mut end, parts) = if unc { (8, 2) } else { (4, 1) };
	for _ in 0..parts {
		match path[end..].iter().position(|&c| c == b'\\') {
			Some(i) => end += i + 1,
			None => return path.len(),
		}
	}
	end
}

/// A Windows drive-relative path (`C:file`): the drive and the rest of the
/// name. `C:` alone is that drive's current directory, and `C:\x` and `C:/x`
/// are absolute ([`is_windows_absolute`]), so neither is one.
pub const fn drive_relative(name: &[u8]) -> Option<(u8, &[u8])> {
	match name {
		[drive, b':', rest @ ..] if drive.is_ascii_alphabetic() && !rest.is_empty() => match rest {
			[b'\\' | b'/', ..] => None,
			_ => Some((*drive, rest)),
		},
		_ => None,
	}
}

/// The drive a Windows path is on: `C` for `C:\x`, and for the verbatim
/// `\\?\C:\x` that `cd -P` keeps for a long path. `None` for a UNC or other
/// verbatim path.
pub fn windows_drive(path: &[u8]) -> Option<u8> {
	match path.strip_prefix(br"\\?\").unwrap_or(path) {
		[drive, b':', ..] if drive.is_ascii_alphabetic() => Some(*drive),
		_ => None,
	}
}

/// Whether `name` names a path on `platform`, so no `$PATH` search finds
/// it: a name with a `/`, and on Windows one with a `\` or a drive
/// ([`drive_relative`], [`is_windows_absolute`]).
pub fn names_a_path(name: &[u8], platform: Platform) -> bool {
	name.contains(&b'/')
		|| (platform == Platform::Windows
			&& (name.contains(&b'\\') || drive_relative(name).is_some()))
}

/// A Windows drive (`C:\x`, `C:/x`) or UNC (`\\srv\share`) path.
pub const fn is_windows_absolute(name: &[u8]) -> bool {
	matches!(name, [b'\\' | b'/', b'\\' | b'/', ..])
		|| matches!(name, [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic())
}

pub enum Search {
	Found(BString),
	/// No candidate can be run: the one the OS refuses (`EACCES`).
	Refused(BString),
	NotFound,
	Pending(WaitKey),
}

/// Probe PATH candidates through the pollable `Fs`: `stat` (regular file),
/// then `access(X)`. Unless `executable_only`, without an executable
/// candidate the first regular file is refused (bash's `FS_EXEC_PREFERRED`;
/// running it fails with `Permission denied`), and for `zsh` the first that
/// exists but is not a regular file (a directory) too: zsh's `execute` tries
/// it, and reports the `EACCES` `execve` gives.
pub fn path_search(
	tcx: &mut Context<'_>,
	cx: &mut Cx<'_>,
	sc: &mut Scratch,
	executable_only: bool,
	zsh: bool,
) -> Search {
	// The search, beside `sc.live` (its fs operation).
	let Some(search) = sc.io.as_mut().and_then(|io| io.search.as_mut()) else {
		return Search::NotFound;
	};
	loop {
		let Some(path) = search.cands.get(search.idx) else {
			if !executable_only && let Some(i) = search.nonexec.take() {
				search.idx = i;
				return Search::Refused(search.cands[i].clone());
			}
			return Search::NotFound;
		};
		if search.checking_exec {
			let res = match &mut sc.live {
				Live::Access(p) => p.poll(tcx),
				_ => match cx.host.fs().access(BStr::new(path), Access::EXEC) {
					FsPoll::Ready(r) => Poll::Ready(r),
					FsPoll::Pending(mut p) => {
						let r = p.poll(tcx);
						if r.is_pending() {
							sc.live = Live::Access(p);
						}
						r
					},
				},
			};
			match res {
				Poll::Pending => {
					return Search::Pending(WaitKey::Fs { op: FsOp::Access, path: path.clone() });
				},
				Poll::Ready(Ok(())) => {
					sc.live = Live::None;
					return Search::Found(path.clone());
				},
				Poll::Ready(Err(_)) => {
					sc.live = Live::None;
					search.checking_exec = false;
					search.nonexec.get_or_insert(search.idx);
					search.idx += 1;
				},
			}
		} else {
			let res = match &mut sc.live {
				Live::Stat(p) => p.poll(tcx),
				_ => match cx.host.fs().stat(BStr::new(path), true) {
					FsPoll::Ready(r) => Poll::Ready(r),
					FsPoll::Pending(mut p) => {
						let r = p.poll(tcx);
						if r.is_pending() {
							sc.live = Live::Stat(p);
						}
						r
					},
				},
			};
			match res {
				Poll::Pending => {
					return Search::Pending(WaitKey::Fs { op: FsOp::Stat, path: path.clone() });
				},
				Poll::Ready(r) => {
					sc.live = Live::None;
					match r {
						Ok(st) if st.kind == StatKind::File => search.checking_exec = true,
						Ok(_) if zsh => {
							search.nonexec.get_or_insert(search.idx);
							search.idx += 1;
						},
						_ => search.idx += 1,
					}
				},
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn path_candidates_resolve_empty_and_relative_entries_against_cwd() {
		let c = candidates(b"/bin::rel", b"ls", b"/home/u", Platform::Linux, &[]);
		assert_eq!(c, vec![
			BString::from("/bin/ls"),
			BString::from("/home/u/ls"),
			BString::from("/home/u/rel/ls")
		]);
	}

	#[test]
	fn windows_path_search_tries_the_bare_name_then_pathext_spellings() {
		let exts = [".exe".to_owned(), ".cmd".to_owned()];
		let win = |path: &[u8], name: &[u8]| -> Vec<String> {
			candidates(path, name, br"C:\project", Platform::Windows, &exts)
				.into_iter()
				.map(|p| String::from_utf8_lossy(&p).into_owned())
				.collect()
		};
		assert_eq!(win(br"C:\Tools;;rel", b"tool"), [
			r"C:\Tools/tool",
			r"C:\Tools/tool.exe",
			r"C:\Tools/tool.cmd",
			r"C:\project/tool",
			r"C:\project/tool.exe",
			r"C:\project/tool.cmd",
			r"C:\project/rel/tool",
			r"C:\project/rel/tool.exe",
			r"C:\project/rel/tool.cmd",
		]);
		// A name already carrying a PATHEXT suffix is not re-suffixed; any other
		// dot is.
		assert_eq!(win(b"", b"tool.EXE"), [r"C:\project/tool.EXE"]);
		assert_eq!(win(b"", b"my.tool"), [
			r"C:\project/my.tool",
			r"C:\project/my.tool.exe",
			r"C:\project/my.tool.cmd"
		]);
	}

	#[test]
	fn a_windows_drive_relative_name_is_a_path_at_that_drive() {
		// `C:file` names a path, so no `$PATH` search finds it, and it is
		// that drive's current directory: the working directory on the
		// drive the shell is on, else the drive's root.
		assert!(names_a_path(b"C:tool.exe", Platform::Windows));
		assert!(!names_a_path(b"C:tool.exe", Platform::Linux));
		assert!(!names_a_path(b"tool.exe", Platform::Windows));
		assert!(!names_a_path(b"C:", Platform::Windows), "the drive alone is no name of a file");
		assert_eq!(
			absolute_on(br"C:\project", b"C:tool.exe", Platform::Windows),
			BString::from(r"C:\project/tool.exe")
		);
		assert_eq!(
			absolute_on(br"c:\project", b"C:tool.exe", Platform::Windows),
			BString::from(r"c:\project/tool.exe")
		);
		assert_eq!(
			absolute_on(br"C:\project", b"D:tool.exe", Platform::Windows),
			BString::from("D:/tool.exe")
		);
		// An absolute spelling and a plain relative name are unchanged.
		assert_eq!(
			absolute_on(br"C:\project", br"C:\tool.exe", Platform::Windows),
			BString::from(r"C:\tool.exe")
		);
		assert_eq!(
			absolute_on(br"C:\project", b"C:/tool.exe", Platform::Windows),
			BString::from("C:/tool.exe")
		);
		assert_eq!(
			absolute_on(br"C:\project", b"sub/tool.exe", Platform::Windows),
			BString::from(r"C:\project/sub/tool.exe")
		);
		// Off Windows the name is relative, drive letter and all.
		assert_eq!(
			absolute_on(b"/home/u", b"C:tool.exe", Platform::Linux),
			BString::from("/home/u/C:tool.exe")
		);
	}

	#[test]
	fn a_windows_drive_relative_name_in_a_verbatim_cwd_is_at_that_cwd() {
		// `cd -P` keeps the verbatim prefix of a long path (`\\?\C:\…`):
		// that working directory is still on drive C, so `C:tool.exe` is
		// in it, as the plain relative name is. Windows takes a verbatim
		// spelling as written, so the name goes in with `\` and its `.` and
		// `..` resolve here (`..` stops at the root).
		assert_eq!(windows_drive(br"\\?\C:\project"), Some(b'C'));
		assert_eq!(windows_drive(br"c:\project"), Some(b'c'));
		assert_eq!(windows_drive(br"\\?\UNC\srv\share"), None);
		assert_eq!(windows_drive(br"\\srv\share"), None);
		let verbatim = |cwd: &[u8], name: &[u8], want: &str| {
			assert_eq!(
				absolute_on(cwd, name, Platform::Windows),
				BString::from(want),
				"{}",
				BStr::new(name)
			);
		};
		verbatim(br"\\?\C:\project", b"tool.exe", r"\\?\C:\project\tool.exe");
		verbatim(br"\\?\C:\project", b"C:tool.exe", r"\\?\C:\project\tool.exe");
		verbatim(br"\\?\c:\project", b"C:tool.exe", r"\\?\c:\project\tool.exe");
		verbatim(br"\\?\C:\project\", b"C:sub/tool.exe", r"\\?\C:\project\sub\tool.exe");
		verbatim(br"\\?\C:\project", b"C:./sub/../bin//tool.exe", r"\\?\C:\project\bin\tool.exe");
		verbatim(br"\\?\C:\project", b"../../../tool.exe", r"\\?\C:\tool.exe");
		verbatim(br"\\?\UNC\srv\share\d", br"..\..\tool.exe", r"\\?\UNC\srv\share\tool.exe");
		// The PATH candidate in a drive-relative entry there.
		assert_eq!(
			candidates(b"C:bin", b"tool.exe", br"\\?\C:\project", Platform::Windows, &[]),
			vec![BString::from(r"\\?\C:\project\bin\tool.exe")]
		);
		// Controls: a plain working directory keeps its `/` joins.
		assert_eq!(
			absolute_on(br"C:\project", b"C:sub/tool.exe", Platform::Windows),
			BString::from(r"C:\project/sub/tool.exe")
		);
		assert_eq!(candidates(b"C:bin", b"tool.exe", br"C:\project", Platform::Windows, &[]), vec![
			BString::from(r"C:\project/bin/tool.exe")
		]);
		assert_eq!(
			absolute_on(br"\\?\C:\project", b"D:tool.exe", Platform::Windows),
			BString::from("D:/tool.exe")
		);
		assert_eq!(
			absolute_on(br"\\?\UNC\srv\share", b"C:tool.exe", Platform::Windows),
			BString::from("C:/tool.exe")
		);
	}

	/// Windows refuses a `/` in a verbatim path (the control), so each name
	/// made absolute against a verbatim working directory, and the PATH
	/// candidate in a drive-relative entry there, must name the file on
	/// Windows itself.
	#[cfg(windows)]
	#[test]
	fn a_name_in_a_verbatim_cwd_names_its_file_on_windows() {
		let dir = tempfile::tempdir().expect("probe directory");
		std::fs::create_dir(dir.path().join("bin")).expect("probe bin");
		std::fs::write(dir.path().join("bin").join("probe.exe"), b"").expect("probe file");
		let cwd = std::fs::canonicalize(dir.path()).expect("the verbatim spelling");
		let cwd = cwd.to_str().expect("utf8 probe path").as_bytes();
		assert!(cwd.starts_with(br"\\?\"), "canonicalize gave {:?}", BStr::new(cwd));
		let drive = char::from(windows_drive(cwd).expect("the probe is on a drive"));
		let names = |path: &[u8]| std::fs::metadata(std::str::from_utf8(path).expect("utf8")).is_ok();
		let mut slashed = BString::from(cwd);
		slashed.extend_from_slice(b"/bin/probe.exe");
		assert!(!names(&slashed[..]), "control: Windows refuses {slashed}");
		for name in [
			"bin/probe.exe".to_owned(),
			format!("{drive}:bin/probe.exe"),
			format!("{drive}:sub/../bin/probe.exe"),
		] {
			let path = absolute_on(cwd, name.as_bytes(), Platform::Windows);
			assert!(names(&path[..]), "{name} in the verbatim working directory gave {path}");
		}
		let entry = format!("{drive}:bin");
		let found = candidates(entry.as_bytes(), b"probe.exe", cwd, Platform::Windows, &[]);
		assert!(names(&found[0][..]), "PATH={entry} gave {}", found[0]);
	}

	#[test]
	fn windows_absolute_paths_are_not_prefixed_with_the_shell_cwd() {
		assert_eq!(
			absolute_on(br"C:\project", br"D:\Tools\app.exe", Platform::Windows),
			br"D:\Tools\app.exe".as_slice()
		);
		assert_eq!(
			absolute_on(br"C:\project", br"\\server\share\app.exe", Platform::Windows),
			br"\\server\share\app.exe".as_slice()
		);
		assert_eq!(
			absolute_on(br"C:\project", b"/d/Tools/app.exe", Platform::Windows),
			b"D:/Tools/app.exe".as_slice()
		);
		assert_eq!(absolute_on(b"/", b"/c/x", Platform::Linux), b"/c/x".as_slice());
	}

	#[test]
	fn shown_candidate_keeps_relative_entries_like_bash() {
		// bash 5.3: `PATH=:bin; type -p e f` prints `./e` and `bin/f`.
		assert_eq!(shown_candidate(b":bin", b"e", 0).unwrap(), "./e");
		assert_eq!(shown_candidate(b":bin", b"f", 1).unwrap(), "bin/f");
		assert_eq!(shown_candidate(b"/usr/bin/", b"ls", 0).unwrap(), "/usr/bin/ls");
		assert!(shown_candidate(b"/bin", b"ls", 1).is_none());
	}

	#[test]
	fn absolute_keeps_absolute_names() {
		assert_eq!(absolute(b"/x", b"/bin/sh"), "/bin/sh");
		assert_eq!(absolute(b"/x/", b"./a"), "/x/./a");
	}

	/// An empty name names no file (`open("")` is `ENOENT`): under a URL
	/// working directory or on Windows too, it does not become the working
	/// directory (the provider's or the drive's).
	#[test]
	fn an_empty_name_stays_empty_under_any_working_directory() {
		assert_eq!(absolute(b"virtual://d", b""), "");
		assert_eq!(absolute_on(br"C:\project", b"", Platform::Windows), "");
	}

	#[test]
	fn url_paths_are_absolute_and_join_under_a_url_cwd() {
		assert_eq!(url_root_len(b"skill://x/y"), Some(8));
		assert_eq!(url_root_len(b"git+ssh://h"), Some(10));
		// One-letter schemes are drive letters; `:/` alone is not a URL.
		assert_eq!(url_root_len(b"C://x"), None);
		assert_eq!(url_root_len(b"a:b"), None);
		assert_eq!(url_root_len(b"1x://y"), None);
		assert_eq!(url_root_len(b"/a/x://y"), None);
		assert_eq!(absolute(b"/home/u", b"virtual://x"), "virtual://x");
		assert_eq!(absolute(b"virtual://d", b"a.txt"), "virtual://d/a.txt");
		assert_eq!(absolute(b"virtual://", b"a"), "virtual://a");
		assert_eq!(absolute(b"virtual://d", b"/etc"), "/etc");
	}

	/// A cooked Windows console ends a typed line with `\r\n`; kept, the
	/// `\r` ended up in the command name (`ls^M: command not found`). A lone
	/// `\r` is the user's own byte and stays.
	#[test]
	fn console_line_ends_drop_the_cr_of_crlf_only() {
		assert_eq!(line_input(b"ls\r\n".to_vec(), true), "ls\n");
		assert_eq!(line_input(b"a\rb\r\n\r\n".to_vec(), true), "a\rb\n\n");
		assert_eq!(line_input(b"partial\r".to_vec(), true), "partial\r");
	}

	#[test]
	fn dev_fd_names() {
		assert_eq!(dev_fd(b"/dev/fd/3"), Some(3));
		assert_eq!(dev_fd(b"/dev/stderr"), Some(2));
		assert_eq!(dev_fd(b"/proc/self/fd/4"), Some(4));
		assert_eq!(dev_fd(b"/proc/thread-self/fd/5"), Some(5));
		assert_eq!(dev_fd(b"/dev/fdx"), None);
		assert_eq!(dev_fd(b"/proc/1/fd/3"), None);
	}
}
