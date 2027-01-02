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
	proc::{
		Drain, DrainState, InputCounts, LineEnd, Live, OnLimit, PathSearch, Probe, ProbeResult,
		Scratch, Vproc,
	},
};
use crate::bash::{
	diag,
	event::WaitKey,
	fd::{DrainHold, FdRef},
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
	lines:       u32,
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

/// What the earlier parts of the read in flight kept, oldest first: the
/// parts of one read share the bound ([`Probe::Input`] `span_parts`), and a
/// line end, or the backslash that escapes it, can begin in one of them.
fn earlier_parts(sc: &Scratch) -> impl Iterator<Item = &[u8]> {
	sc.probes().iter().filter_map(|(p, r)| match (p, r) {
		(Probe::Input { span_parts: true, .. }, ProbeResult::Input { data, .. }) => Some(&data[..]),
		_ => None,
	})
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
/// engine's bound on one read ([`input_too_large`], with what a terminal's
/// drain discarded: [`refusal`]) rather than the `strerror` text of a read
/// the system failed.
pub fn over_input_limit(k: &Kernel, msg: &[u8]) -> bool {
	msg.starts_with(limit_message(k.engine.config().input_limit).as_slice())
}

/// What a terminal's drain discarded unread ([`drain`]): its refusal names
/// it ([`refusal`]), so no loss is silent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Discarded {
	/// Nothing: the drain read the rest of the line, or the stream is no
	/// terminal.
	None,
	/// The drain flushed the terminal ([`TERMINAL_DRAIN_NS`]) and then read
	/// to the delimiter.
	Flushed,
	/// The drain flushed the terminal and stopped before the delimiter: what
	/// the writer sends after that reaches the next reader.
	Unfinished,
	/// A flush of the terminal failed (the terminal refused it, or could not
	/// be duplicated): what it held is still there. `ended`: the drain then
	/// read to the delimiter.
	NotFlushed { ended: bool },
}

/// The refusal of an input past `limit`, naming what a terminal's drain
/// discarded ([`Discarded`]).
fn refusal(limit: usize, discarded: Discarded) -> BString {
	let mut msg = limit_message(limit);
	match discarded {
		Discarded::None => {},
		Discarded::Flushed => msg.extend_from_slice(b"; pending terminal input was discarded"),
		Discarded::Unfinished => msg.extend_from_slice(
			b"; pending terminal input was discarded, and the rest of the line can still reach \
			  the next reader",
		),
		Discarded::NotFlushed { ended: true } => {
			msg.extend_from_slice(b"; discarding pending terminal input failed");
		},
		Discarded::NotFlushed { ended: false } => msg.extend_from_slice(
			b"; discarding pending terminal input failed, and the rest of the line can still reach \
			  the next reader",
		),
	}
	msg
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

/// The fd of the table whose stream the drain of `probe` reads: an input
/// probe's fd, or the descriptor a whole read names (`. /dev/fd/N`, whose
/// drain [`perform`] starts on that fd). `None` for the shell's terminal
/// ([`Probe::TERMINAL_FD`]), no fd of the table, and for a probe that
/// starts no drain.
pub(super) fn drain_fd(probe: &Probe) -> Option<i32> {
	match probe {
		Probe::Input { fd, .. } => (*fd != Probe::TERMINAL_FD).then_some(*fd),
		Probe::Read { path } | Probe::ReadHead { path, .. } => dev_fd(path),
		_ => None,
	}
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
				let key = WaitKey::Read { fd };
				// `Some` answers the read; `None` goes on to the drain of the
				// line the limit cut, which `.` runs as lines: it ends at a
				// newline.
				let read = 'read: {
					if sc.io().drain.is_some() {
						break 'read None;
					}
					let input = &mut sc.io().input;
					let mut reads = 0;
					loop {
						if reads == READS_PER_TURN {
							return Err(yield_turn(&tcx, sc, InputCounts::default()));
						}
						reads += 1;
						let mut buf = [0u8; 8192];
						// One byte past the limit tells a longer input from one that
						// ends there; nothing past that byte is read.
						let want = buf.len().min(limit.saturating_sub(input.len()) + 1);
						match handle.poll_read(&mut tcx, &mut buf[..want]) {
							Poll::Ready(Ok(0)) => {
								break 'read Some(ProbeResult::Bytes(Ok(BString::from(std::mem::take(
									input,
								)))));
							},
							Poll::Ready(Ok(n)) if input.len() + n > limit => {
								let refusal = input_too_large(input, limit);
								let Some(drain) = refused_line(
									&handle,
									&[],
									&buf[..n],
									None,
									OnLimit::DrainTo(LineEnd::byte(b'\n')),
								) else {
									break 'read Some(ProbeResult::Bytes(Err(refusal)));
								};
								sc.io().drain = Some(Box::new(DrainState::new(drain)));
								break 'read None;
							},
							Poll::Ready(Ok(n)) => input.extend_from_slice(&buf[..n]),
							Poll::Ready(Err(e)) => {
								break 'read Some(ProbeResult::Bytes(Err(BString::from(
									diag::strerror(&e).as_bytes(),
								))));
							},
							Poll::Pending => return Err(key),
						}
					}
				};
				if let Some(answer) = read {
					answer
				} else {
					let seekable = handle.kind() == Some(FileKind::Regular) && !handle.is_read_ahead();
					let discarded = drain(&mut tcx, cx, sc, &handle, seekable, None, key)?;
					ProbeResult::Bytes(Err(refusal(limit, discarded)))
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
			match walk.poll(&mut tcx, cx, sc, *opts) {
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
			on_limit,
			refused,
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
				lines:       (*lines).max(1),
				squeeze_nul: *squeeze_nul && *delim != Some(0),
				escapes:     *escapes,
			};
			let limit = k.engine.config().input_limit;
			// The parts of one read share the bound: what the earlier parts
			// kept leaves less room for this one.
			let room = if *span_parts {
				limit.saturating_sub(earlier_parts(sc).map(<[u8]>::len).sum())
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
			// A drain ends at the read's deadline: this part's, or the one an
			// earlier part of the read set (`span_parts`). A restored op has
			// neither (`Live` is not imaged), and a later part of zsh's `read
			// -t` has no timeout of its own: its drain is timed again, from
			// the restore, by the timeout of the read's earlier part, as a
			// restored bash `read -t` is by its own.
			let drain_at = if regular {
				None
			} else {
				at.or(kept).or_else(|| {
					let t = earlier_timeout(sc, *fd).filter(|_| *span_parts)?;
					let at = Deadline(cx.host.now_ns().saturating_add(t));
					sc.live = Live::ReadDeadline(at);
					Some(at)
				})
			};
			let key = WaitKey::Read { fd: *fd };
			// `Some` answers the read; `None` goes on to the drain of a line
			// past the limit.
			let read = 'read: {
				if sc.io.as_ref().is_some_and(|io| io.drain.is_some()) {
					break 'read None;
				}
				// The asker refused the line its earlier parts began: nothing is
				// read for it, and the rest of the line goes as the rest of a
				// line past the bound does.
				if *refused {
					let earlier: Vec<&[u8]> = earlier_parts(sc).collect();
					let Some(drain) = refused_line(&handle, &earlier, &[], *delim, *on_limit) else {
						break 'read Some(ProbeResult::Bytes(Err(limit_message(limit))));
					};
					sc.io().drain = Some(Box::new(DrainState::new(drain)));
					break 'read None;
				}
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
						break 'read Some(ProbeResult::Input {
							data:      line_input(std::mem::take(input), console_lines),
							eof:       false,
							timed_out: false,
						});
					}
					if reads == 0
						&& check_first
						&& let Some(at) = at
						&& passed(cx, at)
					{
						break 'read Some(timed_out(input));
					}
					if reads == READS_PER_TURN {
						return Err(yield_turn(&tcx, sc, counts));
					}
					reads += 1;
					// On seekable fds read ahead, then give back what follows
					// the last delimiter wanted. A line mostly fits the first,
					// short read: what is read past it is only given back. A
					// read to the end (no delimiter, no count) gives nothing
					// back, so it takes what comes.
					let want = match (seekable, input.is_empty()) {
						_ if delim.is_none() && nchars.is_none() => 8192,
						(false, _) => 1,
						(true, true) => 256,
						(true, false) => 4096,
					};
					let want = nchars.map_or(want, |n| want.min(n - (input.len() - counts.uncounted)));
					// One byte past the bound tells a longer input from one
					// that ends there; nothing past that byte is the read's.
					let want = want.min(room.saturating_sub(input.len()) + 1);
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
							break 'read Some(ProbeResult::Input {
								data:      line_input(std::mem::take(input), console_lines),
								eof:       true,
								timed_out: false,
							});
						},
						Poll::Ready(Ok(n)) => {
							let took = scan.take(input, start, &mut counts);
							if took < n {
								let _ =
									handle.seek(crate::bash::fs::SeekFrom::Current(took as i64 - n as i64));
							}
							if input.len() > room {
								let mut line = std::mem::take(input);
								let earlier: Vec<&[u8]> = if *span_parts {
									earlier_parts(sc).collect()
								} else {
									Vec::new()
								};
								let drain = refused_line(&handle, &earlier, &line, *delim, *on_limit);
								let refusal = input_too_large(&mut line, limit);
								let Some(drain) = drain else {
									break 'read Some(ProbeResult::Bytes(Err(refusal)));
								};
								sc.io().drain = Some(Box::new(DrainState::new(drain)));
								break 'read None;
							}
						},
						Poll::Pending => {
							if let Some(at) = at {
								if passed(cx, at) {
									break 'read Some(timed_out(input));
								}
								let mut armed = match std::mem::take(&mut sc.live) {
									Live::ReadTimer(armed) => armed,
									_ => Box::new((at, cx.host.timer(at))),
								};
								let fired = armed.1.poll(&mut tcx).is_ready();
								sc.live = Live::ReadTimer(armed);
								if fired {
									break 'read Some(timed_out(input));
								}
							}
							// The bytes so far stay for the next perform, and their
							// count with them.
							sc.io().counts = Some(counts);
							#[cfg(test)]
							tally::WAITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
							return Err(key);
						},
					}
				}
			};
			if let Some(answer) = read {
				answer
			} else {
				let discarded = drain(&mut tcx, cx, sc, &handle, seekable, drain_at, key)?;
				ProbeResult::Bytes(Err(refusal(limit, discarded)))
			}
		},
	};
	Ok(finish(sc, res))
}

/// Whether the host's clock has reached `at`.
fn passed(cx: &Cx<'_>, at: Deadline) -> bool {
	cx.host.now_ns() >= at.0
}

/// The timeout an earlier part of the read of `fd` in flight asked for
/// ([`Probe::Input`] `span_parts`): zsh's `read -t` asks it of the first
/// part alone.
fn earlier_timeout(sc: &Scratch, fd: i32) -> Option<u64> {
	sc.probes().iter().find_map(|(p, _)| match p {
		Probe::Input { fd: f, span_parts: true, timeout_ns, .. } if *f == fd => *timeout_ns,
		_ => None,
	})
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

/// What an input probe past the limit does with the rest of the line the
/// limit cut, `input` being what it read after the `earlier` parts of the
/// same read (`delim` and `on_limit` as [`Probe::Input`]'s): the drain to go
/// on with, or `None` to refuse at once. That is when the line ended in the
/// bytes read (the stream is at the next line), and when the read leaves
/// the rest ([`OnLimit::Leave`]), has no line end, or reads a character
/// device (`/dev/zero` queues nothing a later reader would take, and its
/// drain might never end): the stream is then cut inside the line
/// ([`DrainHold::cut`]). The line ends at the whole of its end
/// ([`OnLimit::DrainTo`]): a line of exactly the limit whose end is the byte
/// past it ended, and so did no line whose last byte only equals that of a
/// multibyte end. The end, and the backslash that escapes it, may begin in
/// an earlier part: zsh's `read -d က` (E1 80 80) ends a part at each 80.
///
/// Not on a terminal, whose next reader may be the shell that started this
/// one and would run the rest as commands: there the shell's own readers
/// drain as any read does, within the terminal's bounds ([`drain`]), and a
/// read with no line end (a count) flushes the terminal at once, then
/// discards up to a newline within the bound after a flush.
fn refused_line(
	handle: &FdRef,
	earlier: &[&[u8]],
	input: &[u8],
	delim: Option<u8>,
	on_limit: OnLimit,
) -> Option<Drain> {
	let terminal = handle.kind() == Some(FileKind::Tty);
	let (line_end, continued) = match on_limit {
		OnLimit::Drain => (delim.map(LineEnd::byte), false),
		OnLimit::DrainContinued => (delim.map(LineEnd::byte), true),
		OnLimit::DrainTo(end) => (Some(end), false),
		OnLimit::DrainContinuedTo(end) => (Some(end), true),
		OnLimit::Leave => (delim.map(LineEnd::byte).filter(|_| terminal), false),
	};
	// The bytes the read took, the last first: this part's, then the earlier
	// parts'.
	let back = || {
		input
			.iter()
			.rev()
			.chain(earlier.iter().rev().flat_map(|p| p.iter().rev()))
			.copied()
	};
	let taken = input.len() + earlier.iter().map(|p| p.len()).sum::<usize>();
	let ends_with =
		|end: &[u8]| taken >= end.len() && back().take(end.len()).eq(end.iter().rev().copied());
	// An odd run of backslashes before the last `n` bytes escapes the first
	// of them (the byte to come, when `n` is 0).
	let escaped_before =
		|n: usize| continued && back().skip(n).take_while(|&c| c == b'\\').count() % 2 == 1;
	// What ends the line: the end the drain would stop at, else (a read that
	// leaves the rest) the read's own delimiter.
	let stop = line_end.or_else(|| delim.map(LineEnd::byte));
	let ended = stop.is_some_and(|end| {
		let end = end.bytes();
		ends_with(end) && !escaped_before(end.len())
	});
	if ended {
		return None;
	}
	if terminal && line_end.is_none() {
		return Some(Drain {
			end:          LineEnd::byte(b'\n'),
			continued:    false,
			escaped:      false,
			matched:      0,
			flushed:      true,
			flush_failed: false,
		});
	}
	let device = handle.kind() == Some(FileKind::Device);
	let Some(end) = line_end.filter(|_| !device) else {
		if let Some(hold) = DrainHold::of_fd(handle) {
			hold.cut();
		}
		return None;
	};
	// The bytes of a multibyte end the read ends with (the first not
	// escaped): the drain ends the line at the rest of them.
	let bytes = end.bytes();
	let matched = (1..bytes.len())
		.rev()
		.find(|&k| ends_with(&bytes[..k]) && !escaped_before(k))
		.and_then(|k| u8::try_from(k).ok())
		.unwrap_or(0);
	// A backslash that ends the read escapes the drain's first byte; an
	// escaped end read continues the line, so the drain starts on its next
	// byte.
	Some(Drain {
		end,
		continued,
		escaped: matched == 0 && escaped_before(0),
		matched,
		flushed: false,
		flush_failed: false,
	})
}

/// How long a terminal's drain ([`drain`]) reads the rest of a refused line
/// before it flushes the terminal.
pub(super) const TERMINAL_DRAIN_NS: u64 = 5_000_000_000;

/// How long a terminal's drain goes on discarding after that flush until a
/// delimiter comes, unless the read's own deadline (`read -t`) ends first.
pub(super) const TERMINAL_AFTER_FLUSH_NS: u64 = 10_000_000_000;

/// Read and drop the rest of a line an input probe refused for passing the
/// limit ([`ScratchIo::drain`](super::proc::ScratchIo::drain)), so the next
/// reader of the stream, in the shell or a process it starts, starts at the
/// next line, where it would start had the shell read the line. A seekable
/// file is read ahead and given back what follows the line; any other
/// stream a byte at a time, so nothing past the line is taken.
///
/// `Ok` when the drain ended: at its delimiter or the end of the input, or
/// cut at deadline `at`, checked at each turn and when a read would wait.
/// A cut, and a drain dropped before its end (a cancel, its op gone), leave
/// the stream refused ([`DrainHold`]). `Err` is the key to wait on, or a
/// turn given back ([`WaitKey::Turn`]).
///
/// A terminal's drain has bounds of its own: its next reader is often the
/// shell that started this one, and the shell's own readers, which end the
/// shell at a refusal, must not wait for ever. It reads the rest of the
/// line for [`TERMINAL_DRAIN_NS`]; a delimiter within that bound leaves
/// every line queued after it whole. Past it, it discards what the terminal
/// holds unread ([`DrainHold::flush_terminal`]), a line typed after the
/// refused one included ([`Discarded::Flushed`]), starts matching the end
/// again (the discarded bytes neither escape nor begin it), and goes on
/// discarding until a delimiter comes, for [`TERMINAL_AFTER_FLUSH_NS`] or
/// until the read's deadline. If that bound ends first, or the drain is cut
/// otherwise, the cut flushes the terminal again and the drain stops
/// ([`Discarded::Unfinished`]): what the writer sends after that reaches
/// the next reader. The flush narrows the hole, it does not close it. A
/// flush that fails is named too ([`Discarded::NotFlushed`]). The bounds
/// are checked before each read and when a read would wait, by a timer
/// that wakes the op: a read the host cannot interrupt (a Windows
/// console's, which is synchronous) holds a bound until it returns.
fn drain(
	tcx: &mut Context<'_>,
	cx: &mut Cx<'_>,
	sc: &mut Scratch,
	handle: &FdRef,
	seekable: bool,
	at: Option<Deadline>,
	key: WaitKey,
) -> Result<Discarded, WaitKey> {
	// A terminal by the stream, not by its hold: one that could not be
	// duplicated has no flush, and keeps its bounds.
	let tty = handle.kind() == Some(FileKind::Tty) && handle.os_handle().is_some();
	// What the refusal names: a terminal's drain that flushed, or that was
	// cut (its hold flushes the terminal as it is cut).
	let end = |sc: &mut Scratch, finished: bool| {
		let Some(state) = sc.io().drain.take() else {
			return Discarded::None;
		};
		let cut_flushed = match state.hold {
			Some(h) if finished => {
				h.finish();
				true
			},
			Some(h) => h.cut(),
			None => !tty,
		};
		let failed = state.drain.flush_failed || (!finished && !cut_flushed);
		match (tty, finished, state.drain.flushed, failed) {
			(false, ..) => Discarded::None,
			(true, ended, _, true) => Discarded::NotFlushed { ended },
			(true, false, _, false) => Discarded::Unfinished,
			(true, true, true, false) => Discarded::Flushed,
			(true, true, false, false) => Discarded::None,
		}
	};
	// A restored drain resolved at the restore (`DrainState::resolve`, here
	// if the restore did not); one the restore ended ends without a read: the
	// restore cut its stream or flushed its terminal, or it reads another
	// one. The refusal names what a flush of the terminal discarded, at the
	// restore or before the image.
	if let Some(state) = sc.io().drain.as_mut() {
		state.resolve(Some(handle));
		if state.left {
			let discarded = match (state.drain.flushed, state.drain.flush_failed) {
				(_, true) => Discarded::NotFlushed { ended: false },
				(true, false) => Discarded::Unfinished,
				(false, false) => Discarded::None,
			};
			sc.io().drain = None;
			return Ok(discarded);
		}
	}
	// The hold comes before the first chance to wait: a drain cut at any
	// point, a cancel before its first read included, leaves the stream
	// refused. A terminal read with no line end ([`refused_line`]) starts
	// flushed: it flushes the terminal as it starts, once.
	if let Some(state) = sc.io().drain.as_mut() {
		if state.hold.is_none() {
			state.hold = DrainHold::of_fd(handle);
		}
		if std::mem::take(&mut state.fresh) && state.drain.flushed && tty {
			let flushed = state.hold.as_ref().is_some_and(DrainHold::flush_terminal);
			state.drain.flush_failed |= !flushed;
		}
	}
	if at.is_some_and(|at| passed(cx, at)) {
		return Ok(end(sc, false));
	}
	let mut reads = 0;
	loop {
		if reads == READS_PER_TURN {
			return Err(yield_turn(tcx, sc, InputCounts::default()));
		}
		reads += 1;
		let Some(state) = sc.io().drain.as_mut() else {
			return Ok(Discarded::None);
		};
		if tty {
			let ns = if state.drain.flushed {
				TERMINAL_AFTER_FLUSH_NS
			} else {
				TERMINAL_DRAIN_NS
			};
			let bound_at = *state
				.at
				.get_or_insert_with(|| Deadline(cx.host.now_ns().saturating_add(ns)));
			let timer = state.bound.get_or_insert_with(|| cx.host.timer(bound_at));
			// Polled with this op's waker: a drain waiting for its read wakes
			// at the bound.
			if timer.poll(tcx).is_ready() {
				state.at = None;
				state.bound = None;
				if state.drain.flushed {
					return Ok(end(sc, false));
				}
				let flushed = state.hold.as_ref().is_some_and(DrainHold::flush_terminal);
				state.drain.flush_failed |= !flushed;
				state.drain.flushed = true;
				state.drain.escaped = false;
				state.drain.matched = 0;
				continue;
			}
		}
		let mut buf = [0u8; 8192];
		let want = if seekable { buf.len() } else { 1 };
		match handle.poll_read(tcx, &mut buf[..want]) {
			Poll::Ready(Ok(0) | Err(_)) => {
				return Ok(end(sc, true));
			},
			Poll::Ready(Ok(n)) => {
				if let Some(past) = state.drain.feed(&buf[..n]) {
					if past < n {
						let _ = handle.seek(crate::bash::fs::SeekFrom::Current(past as i64 - n as i64));
					}
					return Ok(end(sc, true));
				}
			},
			Poll::Pending => {
				if let Some(at) = at {
					let mut armed = match std::mem::take(&mut sc.live) {
						Live::ReadTimer(armed) => armed,
						_ => Box::new((at, cx.host.timer(at))),
					};
					let fired = passed(cx, at) || armed.1.poll(tcx).is_ready();
					sc.live = Live::ReadTimer(armed);
					if fired {
						return Ok(end(sc, false));
					}
				}
				return Err(key);
			},
		}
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
		// A drain another probe left unfinished cuts its stream.
		io.drain = None;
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
	let windows = platform == Platform::Windows;
	let mut out = Vec::new();
	for dir in path.split(|&c| c == path_separator(platform)) {
		if name.is_empty() && (dir.is_empty() || dir == b".") {
			out.push(BString::default());
			continue;
		}
		let mut base = if dir.is_empty() {
			BString::from(cwd)
		} else {
			absolute_on(cwd, dir, platform)
		};
		if !(base.ends_with(b"/") || windows && base.ends_with(b"\\")) {
			base.push(b'/');
		}
		base.extend_from_slice(name);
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
	if platform == Platform::Windows && is_windows_absolute(name) {
		return name.into();
	}
	let mut p = BString::from(cwd);
	if !p.ends_with(b"/") {
		p.push(b'/');
	}
	p.extend_from_slice(name);
	p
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
