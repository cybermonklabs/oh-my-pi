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
	proc::{InputCounts, Live, PathSearch, Probe, ProbeResult, Scratch, Vproc},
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

/// Give the turn back: the engine waker fires first, so the op is runnable
/// again at once (`Shell::runnable`), and it parks on [`WaitKey::Turn`],
/// which waits for nothing: a reader of a job's pid does not take it for a
/// wait (`Shell::bang_waits`). `sc` is marked
/// ([`ScratchIo::gave_turn`](super::proc::ScratchIo::gave_turn)): input is
/// still coming, so a builtin's op goes on with this probe before it runs
/// the builtin again, which would replay every answer the builtin has. The
/// probe keeps what it `counted` in its input
/// ([`ScratchIo::counts`](super::proc::ScratchIo::counts)), so it goes on
/// without counting it again.
fn yield_turn(tcx: &Context<'_>, sc: &mut Scratch, counted: InputCounts) -> WaitKey {
	let io = sc.io();
	io.gave_turn = true;
	io.counts = Some(counted);
	#[cfg(test)]
	tally::TURNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
	tcx.waker().wake_by_ref();
	WaitKey::Turn
}

/// Test only: what the input probe ([`Probe::Input`]) does, for tests that
/// check it does not do a part of its work again. Each test reads them in
/// a process of its own.
#[cfg(test)]
pub(crate) mod tally {
	use std::sync::atomic::AtomicUsize;

	/// The times a probe gave the turn back ([`super::yield_turn`]).
	pub static TURNS: AtomicUsize = AtomicUsize::new(0);
	/// The times an input probe waited for its input.
	pub static WAITS: AtomicUsize = AtomicUsize::new(0);
	/// The bytes [`super::Scan::recount`] has looked at.
	pub static COUNTED: AtomicUsize = AtomicUsize::new(0);
	/// The answers `select` took from its scratch again.
	pub static REPLAYS: AtomicUsize = AtomicUsize::new(0);
	/// The times a builtin gave the turn back after so many input parts.
	pub static PART_TURNS: AtomicUsize = AtomicUsize::new(0);
	/// The answers of input probes.
	pub static ANSWERS: AtomicUsize = AtomicUsize::new(0);
	/// `stat`s of PATH candidates asked of the host.
	pub static PATH_STATS: AtomicUsize = AtomicUsize::new(0);
	/// Turns a builtin gave back for its PATH searches.
	pub static PATH_TURNS: AtomicUsize = AtomicUsize::new(0);
}

/// How an input probe ([`Probe::Input`]) takes in the bytes it reads.
#[derive(Clone, Copy)]
struct Scan {
	delim:       Option<u8>,
	lines:       usize,
	squeeze_nul: bool,
	escapes:     Option<u8>,
}

impl Scan {
	/// The counts of `input` for a probe that starts, or that a restored op
	/// starts over. A probe that goes on after a turn or a wait has its
	/// counts ([`ScratchIo::counts`](super::proc::ScratchIo::counts)):
	/// counting the input again on each of the turns of one long line made
	/// its read quadratic in the length of the line. What [`Self::take`]
	/// keeps it takes again unchanged.
	fn recount(self, input: &mut Vec<u8>) -> InputCounts {
		let mut counts = InputCounts::default();
		if self.delim.is_none() && !self.squeeze_nul && self.escapes.is_none() {
			return counts;
		}
		#[cfg(test)]
		tally::COUNTED.fetch_add(input.len(), std::sync::atomic::Ordering::Relaxed);
		self.take(input, 0, &mut counts);
		counts
	}

	/// Take in `input[start..]`, read just now, after the input `counts`
	/// describes: count the delimiters and the bytes that are no
	/// characters, keep a run of NULs as one (`squeeze_nul`), and drop a
	/// vanishing `\` pair right after another (`escapes`). It stops after
	/// the `lines`-th delimiter and drops what follows; it answers how many
	/// of the bytes read it took in.
	fn take(self, input: &mut Vec<u8>, start: usize, counts: &mut InputCounts) -> usize {
		let (end, mut w, mut r) = (input.len(), start, start);
		while r < end {
			let c = input[r];
			r += 1;
			if counts.escaped {
				counts.escaped = false;
				let pair = Some(c) == self.escapes;
				if pair && counts.after_pair {
					// The `\` kept last goes with this byte.
					w -= 1;
					counts.uncounted -= 1;
					continue;
				}
				counts.after_pair = pair;
				// An escaped newline or NUL vanishes (bash `read`).
				counts.uncounted += usize::from(pair || c == 0);
			} else if self.escapes.is_some() && c == b'\\' {
				counts.escaped = true;
				counts.uncounted += 1;
			} else if Some(c) == self.delim {
				counts.after_pair = false;
				counts.delims += 1;
				if counts.delims >= self.lines {
					input[w] = c;
					w += 1;
					break;
				}
			} else {
				counts.after_pair = false;
				if c == 0 && self.squeeze_nul {
					if w > 0 && input[w - 1] == 0 {
						continue;
					}
					counts.uncounted += 1;
				}
			}
			input[w] = c;
			w += 1;
		}
		input.truncate(w);
		r - start
	}
}

/// The error of a read past `limit` bytes
/// ([`EngineConfig::input_limit`](crate::bash::EngineConfig::input_limit));
/// the bytes kept so far are freed.
fn input_too_large(input: &mut Vec<u8>, limit: usize) -> BString {
	drop(std::mem::take(input));
	limit_message(limit)
}

/// The text of [`input_too_large`] for `limit`.
pub fn limit_message(limit: usize) -> BString {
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
	// What the probe that gave the turn back or waited for input counted in
	// its input; the mark of a turn given is for this perform alone.
	let resumed = sc.io.as_mut().and_then(|io| {
		io.gave_turn = false;
		io.counts.take()
	});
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
				}));
			}
			match path_search(&mut tcx, cx, sc, false, false) {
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
						return Err(yield_turn(&tcx, sc, InputCounts::default()));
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
				ProbeResult::Bytes(read_file(
					&mut tcx,
					cx,
					sc,
					path,
					max,
					k.engine.config().input_limit,
				)?)
			}
		},
		Probe::DumpHas(q) => {
			let (path, name) = (&q.path, &q.name);
			let stamp = (q.mtime_ns, q.size);
			let funcs = match k.dump_funcs(path, stamp) {
				Some(funcs) => funcs,
				None => match read_file(&mut tcx, cx, sc, path, None, k.engine.config().input_limit)? {
					Ok(data) => {
						let funcs = super::zsh::zwc::DumpHeader::parse(&data).map_or_else(
							|_| std::collections::HashSet::new(),
							|head| head.loadable(&data),
						);
						let funcs = std::sync::Arc::new(funcs);
						k.cache_dump_funcs(path, stamp, std::sync::Arc::clone(&funcs));
						funcs
					},
					Err(_) => std::sync::Arc::default(),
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
				.unwrap_or_else(|| Box::new(Walk::new(pattern, &vp.cwd)));
			match walk.poll(&mut tcx, cx, sc, platform(k), *opts) {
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
		Probe::Input {
			fd,
			delim,
			lines,
			nchars,
			timeout_ns,
			squeeze_nul,
			escapes,
			span_parts,
			..
		} => {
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
			let mut scan = Scan {
				delim:       *delim,
				lines:       (*lines).max(1) as usize,
				squeeze_nul: *squeeze_nul && *delim != Some(0),
				escapes:     *escapes,
			};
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
			// A timed read (not of a regular file) ends a part at each
			// continued line, so its deadline is checked between them, as
			// bash's timeout reaches a read of a pipe between its bytes.
			if timeout_ns.is_some() {
				scan.escapes = None;
			}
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
			// Bytes that are no characters do not count toward `nchars`, and
			// a run of what keeps nothing is kept as one: NULs bash drops and
			// continuation lines. Input of them alone stays one part that
			// holds one or two bytes. When each NUL or continuation line ended
			// a part, the builtin kept an answer for each and ran again over
			// all of them, so `read -n 1 x < /dev/zero` and
			// `yes '\' | read x` grew without end and kept nothing.
			let mut counts = match resumed {
				Some(counted) => counted,
				None => scan.recount(input),
			};
			let mut reads = 0;
			loop {
				let done_len = nchars.is_some_and(|n| input.len() - counts.uncounted >= n);
				let done_delim = delim.is_some() && counts.delims >= scan.lines;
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
					return Err(yield_turn(&tcx, sc, counts));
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
				let want = nchars.map_or(want, |n| want.min(n - (input.len() - counts.uncounted)));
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
						let took = scan.take(input, start, &mut counts);
						if took < n {
							let _ =
								handle.seek(crate::bash::fs::SeekFrom::Current(took as i64 - n as i64));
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
						// The bytes so far stay for the next perform, and their
						// count with them.
						sc.io().counts = Some(counts);
						#[cfg(test)]
						tally::WAITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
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
		io.gave_turn = false;
		io.counts = None;
		if let Some(z) = io.zsh.as_mut() {
			z.stats.clear();
		}
		keep_deadline(&mut sc.live, Some(probe));
	}
}

/// Cache `r` as the answer of the probe in flight.
pub(super) fn finish(sc: &mut Scratch, r: ProbeResult) -> ProbeResult {
	let io = sc.io();
	io.searched = io
		.search
		.take()
		.map_or(0, |s| u32::try_from(s.cands.len()).unwrap_or(u32::MAX));
	io.walk = None;
	io.gave_turn = false;
	io.counts = None;
	let probe = io.probing.take();
	keep_deadline(&mut sc.live, probe.as_ref());
	if let Some(p) = probe {
		#[cfg(test)]
		if matches!(p, Probe::Input { .. }) {
			tally::ANSWERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
		}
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

/// Read the file at `path` whole, or its first `max` bytes, and at most
/// `limit`. `Err` is the key to park on: the open or a read pending, or
/// [`WaitKey::Turn`] after [`READS_PER_TURN`] reads that did not wait.
fn read_file(
	tcx: &mut Context<'_>,
	cx: &mut Cx<'_>,
	sc: &mut Scratch,
	path: &BString,
	max: Option<usize>,
	limit: usize,
) -> Result<Result<BString, BString>, WaitKey> {
	let err = |e: &std::io::Error| BString::from(diag::strerror(e).as_bytes());
	let pending = || WaitKey::Fs { op: FsOp::Open, path: path.clone() };
	// The bytes so far, beside `sc.live` (the file).
	let input = &mut sc.io.get_or_insert_with(Box::default).input;
	let mut reads = 0;
	loop {
		match &mut sc.live {
			Live::None => {
				input.clear();
				if max == Some(0) {
					return Ok(Ok(BString::default()));
				}
				let opened = cx.host.fs().open(BStr::new(path), OpenFlags::READ, 0);
				match opened {
					FsPoll::Ready(Ok(f)) => sc.live = Live::File(f),
					FsPoll::Ready(Err(e)) => return Ok(Err(err(&e))),
					FsPoll::Pending(f) => sc.live = Live::Open(f),
				}
			},
			Live::Open(f) => match f.poll(tcx) {
				Poll::Ready(Ok(file)) => sc.live = Live::File(file),
				Poll::Ready(Err(e)) => return Ok(Err(err(&e))),
				Poll::Pending => return Err(pending()),
			},
			Live::File(f) => {
				if max.is_some_and(|m| input.len() >= m) {
					return Ok(Ok(BString::from(std::mem::take(input))));
				}
				if reads == READS_PER_TURN {
					return Err(yield_turn(tcx, sc, InputCounts::default()));
				}
				reads += 1;
				let mut buf = [0u8; 8192];
				let cap = max.map_or(buf.len(), |m| (m - input.len()).min(buf.len()));
				match f.poll_read(tcx, &mut buf[..cap]) {
					Poll::Ready(Ok(0)) => {
						return Ok(Ok(BString::from(std::mem::take(input))));
					},
					Poll::Ready(Ok(n)) if input.len() + n > limit => {
						return Ok(Err(input_too_large(input, limit)));
					},
					Poll::Ready(Ok(n)) => {
						input.extend_from_slice(&buf[..n]);
						if max.is_some_and(|m| input.len() >= m) {
							return Ok(Ok(BString::from(std::mem::take(input))));
						}
					},
					Poll::Ready(Err(e)) => return Ok(Err(err(&e))),
					Poll::Pending => return Err(pending()),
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
		// The bare name first, then its PATHEXT spellings.
		let at = out.len();
		out.push(candidate(dir, name, cwd, platform));
		if out[at].is_empty() {
			continue;
		}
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

/// `dir/name` for the `$PATH` entry `dir` ([`candidates`]): an empty entry
/// is the current directory; empty for an empty name there.
pub fn candidate(dir: &[u8], name: &[u8], cwd: &[u8], platform: Platform) -> BString {
	if name.is_empty() && (dir.is_empty() || dir == b".") {
		return BString::default();
	}
	let windows = platform == Platform::Windows;
	let mut base = if dir.is_empty() {
		BString::from(cwd)
	} else {
		absolute_on(cwd, dir, platform)
	};
	if !(base.ends_with(b"/") || windows && base.ends_with(b"\\")) {
		base.push(b'/');
	}
	base.extend_from_slice(name);
	base
}

/// The shell's `PATHEXT` suffixes, normalized as the exec check reads them
/// ([`Pathext`](crate::sys::pathext::Pathext)); empty off Windows.
pub fn executable_extensions(k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> Vec<String> {
	if k.engine.config().platform != Platform::Windows {
		return Vec::new();
	}
	let var = super::state::lookup(&k.root, cx.store, vp, b"PATHEXT")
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

pub use crate::bash::fs::url_root_len;

/// The platform whose path rules the engine follows
/// ([`EngineConfig::platform`](crate::bash::EngineConfig::platform)), not the
/// host's: a Windows engine takes a drive name as absolute on any host.
pub fn platform(k: &Kernel) -> Platform {
	k.engine.config().platform
}

/// `name` made absolute against `cwd` by the engine's path rules
/// ([`absolute_on`] for [`platform`]).
pub fn absolute(k: &Kernel, cwd: &[u8], name: &[u8]) -> BString {
	absolute_on(cwd, name, platform(k))
}

/// `name` made absolute against `cwd` on `platform`: a name starting with
/// `/` or a URL path ([`url_root_len`]) is already absolute, and on Windows
/// a drive or UNC path ([`is_windows_absolute`]) too, as is an MSYS drive
/// alias (`/c/x` → `C:/x`). An empty name stays empty: it names no file
/// (the kernel's `ENOENT`), not the working directory.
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
		// A root-relative name (`\x`) is at the root of the working
		// directory's drive or share, as Windows resolves it. (`\\x` is a UNC
		// path, absolute above.)
		if let [b'\\', rest @ ..] = name
			&& let Some((prefix, verbatim, _)) = windows_prefix(cwd)
		{
			if verbatim {
				let mut root = BString::from(prefix);
				root.push(b'\\');
				return join_on(&root, rest, platform);
			}
			return [prefix, name].concat().into();
		}
		// `C:` alone is that drive's current directory, the directory that
		// `C:file` is in.
		let bare_drive = match name {
			[drive, b':'] if drive.is_ascii_alphabetic() => Some((*drive, &name[2..])),
			_ => None,
		};
		if let Some((drive, rest)) = drive_relative(name).or(bare_drive) {
			// `C:file` is that drive's current directory, which this shell
			// keeps only for the drive it is on; on any other drive it is
			// the root, as it is for a process that never went there.
			if windows_drive(cwd).is_some_and(|c| c.eq_ignore_ascii_case(&drive)) {
				if rest.is_empty() {
					return cwd.into();
				}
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
/// climb above: `\\?\C:\`, `\\?\UNC\srv\share\` (Rust reads `UNC/` there as
/// `UNC\`, as [`windows_prefix`] does), or `\\?\` and its first component
/// (`\\?\Volume{…}\`); all of `path` when it ends there.
fn verbatim_root_len(path: &[u8]) -> usize {
	let unc =
		path.len() >= 8 && path[4..7].eq_ignore_ascii_case(b"UNC") && matches!(path[7], b'\\' | b'/');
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
///
/// `\\?\C:device` is on no drive: a verbatim disk prefix is `C:` alone or
/// `C:` and a `\`, as Rust reads it.
pub fn windows_drive(path: &[u8]) -> Option<u8> {
	match path.strip_prefix(br"\\?\") {
		Some([drive, b':'] | [drive, b':', b'\\', ..]) if drive.is_ascii_alphabetic() => Some(*drive),
		Some(_) => None,
		None => match path {
			[drive, b':', ..] if drive.is_ascii_alphabetic() => Some(*drive),
			_ => None,
		},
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

/// Whether `name` is absolute on `platform` ([`absolute_on`] keeps it as
/// it is): it starts with `/`, is a URL path, or on Windows is a drive or
/// UNC path.
pub fn is_absolute_on(name: &[u8], platform: Platform) -> bool {
	name.first() == Some(&b'/')
		|| url_root_len(name).is_some()
		|| (platform == Platform::Windows && is_windows_absolute(name))
}

/// The Windows prefix of `p` as `p` spells it (`C:`, `\\srv\share`,
/// `//srv/share`, `\\.\pipe`, `\\?\C:`, `\\?\UNC\srv\share`, `\\?\name`),
/// whether it is verbatim (`\\?\`, after which only `\` separates), and the
/// rest of `p`, as Rust's `Path` parses a prefix on Windows. `None` when
/// `p` has none.
pub(crate) fn windows_prefix(p: &[u8]) -> Option<(&[u8], bool, &[u8])> {
	let sep = |c: u8| c == b'/' || c == b'\\';
	// The length of the next component of `s`: up to a `\`, or for a
	// path that is not verbatim any separator.
	let next = |s: &[u8], verbatim: bool| {
		s.iter()
			.position(|&c| c == b'\\' || (!verbatim && c == b'/'))
			.unwrap_or(s.len())
	};
	let verbatim = p.starts_with(br"\\?\");
	let len = if verbatim {
		let rest = &p[4..];
		// Rust reads the first 8 bytes with `/` as `\`, so `UNC/` counts.
		if let [b'U', b'N', b'C', b'\\' | b'/', unc @ ..] = rest {
			let server = next(unc, true);
			let share = unc.get(server + 1..).map_or(0, |s| next(s, true));
			8 + server + if share > 0 { 1 + share } else { 0 }
		} else {
			// `\\?\C:` or any other verbatim name (`\\?\Volume{…}`).
			4 + next(rest, true)
		}
	} else if let [a, b, rest @ ..] = p
		&& sep(*a)
		&& sep(*b)
	{
		if let [b'.', s, name @ ..] = rest
			&& sep(*s)
		{
			// A device name (`\\.\pipe`).
			4 + next(name, false)
		} else {
			let server = next(rest, false);
			let share = rest.get(server + 1..).map_or(0, |s| next(s, false));
			if server == 0 || share == 0 {
				return None;
			}
			3 + server + share
		}
	} else if let [d, b':', ..] = p
		&& d.is_ascii_alphabetic()
	{
		2
	} else {
		return None;
	};
	Some((&p[..len], verbatim, &p[len..]))
}

/// Whether drive `drive` (`C:`) is the drive of prefix `prefix` (`c:` or
/// `\\?\C:`; a share or any other verbatim name is no drive).
pub(crate) const fn same_drive(drive: &[u8], prefix: &[u8]) -> bool {
	let ([letter, b':'] | [b'\\', b'\\', b'?', b'\\', letter, b':']) = prefix else {
		return false;
	};
	letter.eq_ignore_ascii_case(&drive[0])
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
			let res = if let Live::Stat(p) = &mut sc.live {
				p.poll(tcx)
			} else {
				#[cfg(test)]
				tally::PATH_STATS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
				match cx.host.fs().stat(BStr::new(path), true) {
					FsPoll::Ready(r) => Poll::Ready(r),
					FsPoll::Pending(mut p) => {
						let r = p.poll(tcx);
						if r.is_pending() {
							sc.live = Live::Stat(p);
						}
						r
					},
				}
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
		// A verbatim disk prefix is `C:` alone or `C:\`: `\\?\C:device` is a
		// verbatim path on no drive.
		assert_eq!(windows_drive(br"\\?\C:"), Some(b'C'));
		assert_eq!(windows_drive(br"\\?\C:device\x"), None);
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

	/// `name` made absolute against `cwd` on a Windows engine is `want`.
	fn on_windows(cwd: &[u8], name: &[u8], want: &str) {
		assert_eq!(
			absolute_on(cwd, name, Platform::Windows),
			BString::from(want),
			"{} in {}",
			BStr::new(name),
			BStr::new(cwd)
		);
	}

	#[test]
	fn a_windows_root_relative_name_is_at_the_root_of_the_cwds_drive_or_share() {
		// `\x` is at the root of the working directory's drive or share, as
		// Windows resolves it: the name goes after the prefix of a plain
		// working directory as written, and into a verbatim one (`\\?\`)
		// with `\`.
		on_windows(br"C:\wd", br"\top", r"C:\top");
		on_windows(b"//srv/share/wd", br"\top", r"//srv/share\top");
		on_windows(br"\\?\C:\wd", br"\top", r"\\?\C:\top");
		on_windows(br"\\?\UNC\srv\share\wd", br"\top", r"\\?\UNC\srv\share\top");
		// `..` stops at the share of a verbatim UNC root, `UNC/` spelled
		// too (the control is the `UNC\` spelling).
		on_windows(br"\\?\UNC/srv\share\wd", br"\..\top", r"\\?\UNC/srv\share\top");
		on_windows(br"\\?\UNC\srv\share\wd", br"\..\top", r"\\?\UNC\srv\share\top");
		on_windows(br"C:\wd", br"\", r"C:\");
		// Controls: a UNC name stays as written, and off Windows `\top` is a
		// relative name.
		on_windows(br"C:\wd", br"\\srv\share\x", r"\\srv\share\x");
		assert_eq!(
			absolute_on(b"/home/u", br"\top", Platform::Linux),
			BString::from(r"/home/u/\top")
		);
	}

	#[test]
	fn a_bare_windows_drive_is_that_drives_current_directory() {
		// `C:` alone is the directory `C:file` is in: the working directory
		// on the drive the shell is on, else the drive's root.
		on_windows(br"C:\wd", b"C:", r"C:\wd");
		on_windows(br"c:\wd", b"C:", r"c:\wd");
		on_windows(br"\\?\C:\wd", b"C:", r"\\?\C:\wd");
		on_windows(br"D:\wd", b"C:", "C:/");
		// `\\?\C:device` is on no drive (a verbatim disk prefix is `C:` alone
		// or `C:\`), so `C:` there is drive C's root.
		on_windows(br"\\?\C:device\wd", b"C:", "C:/");
		// Controls: `C:file` is unchanged, and off Windows `C:` is a
		// relative name.
		on_windows(br"C:\wd", b"C:f", r"C:\wd/f");
		assert_eq!(absolute_on(b"/home/u", b"C:", Platform::Linux), BString::from("/home/u/C:"));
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

	/// A Windows prefix as spelled (drive, share, device, verbatim drive,
	/// verbatim share also with `UNC/`, other verbatim name), whether it is
	/// verbatim, and the rest; none for a root-relative name or a share
	/// with no name. A drive matches a plain or verbatim drive in any case,
	/// never a share.
	#[test]
	fn a_windows_prefix_is_read_as_spelled() {
		type Prefix<'a> = Option<(&'a [u8], bool, &'a [u8])>;
		let rows: [(&[u8], Prefix<'_>); 12] = [
			(br"C:\wd", Some((b"C:", false, br"\wd"))),
			(b"c:f", Some((b"c:", false, b"f"))),
			(br"\\srv\share\wd", Some((br"\\srv\share", false, br"\wd"))),
			(b"//srv/share/wd", Some((b"//srv/share", false, b"/wd"))),
			(br"\\.\pipe\x", Some((br"\\.\pipe", false, br"\x"))),
			(br"\\?\C:\wd", Some((br"\\?\C:", true, br"\wd"))),
			(br"\\?\UNC\srv\share\wd", Some((br"\\?\UNC\srv\share", true, br"\wd"))),
			(br"\\?\UNC/srv\share\wd", Some((br"\\?\UNC/srv\share", true, br"\wd"))),
			(br"\\?\Volume{x}\wd", Some((br"\\?\Volume{x}", true, br"\wd"))),
			(br"\top", None),
			(b"//srv", None),
			(b"wd", None),
		];
		for (path, want) in rows {
			assert_eq!(windows_prefix(path), want, "{}", BStr::new(path));
		}
		assert!(same_drive(b"C:", br"\\?\c:"));
		assert!(same_drive(b"c:", b"C:"));
		assert!(!same_drive(b"D:", b"C:"));
		assert!(!same_drive(b"C:", br"\\srv\share"));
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
		assert_eq!(absolute_on(b"/x", b"/bin/sh", Platform::Linux), "/bin/sh");
		assert_eq!(absolute_on(b"/x/", b"./a", Platform::Linux), "/x/./a");
	}

	/// An empty name names no file (`open("")` is `ENOENT`): under a URL
	/// working directory or on Windows too, it does not become the working
	/// directory (the provider's or the drive's).
	#[test]
	fn an_empty_name_stays_empty_under_any_working_directory() {
		assert_eq!(absolute_on(b"virtual://d", b"", Platform::Linux), "");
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
		assert_eq!(absolute_on(b"/home/u", b"virtual://x", Platform::Linux), "virtual://x");
		assert_eq!(absolute_on(b"virtual://d", b"a.txt", Platform::Linux), "virtual://d/a.txt");
		assert_eq!(absolute_on(b"virtual://", b"a", Platform::Linux), "virtual://a");
		assert_eq!(absolute_on(b"virtual://d", b"/etc", Platform::Linux), "/etc");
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
