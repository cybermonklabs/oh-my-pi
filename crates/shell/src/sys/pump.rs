//! Pumps between OS pipes and engine fd objects, for externals whose stdio
//! is an in-memory pipe or a host file without an OS handle.
//!
//! A pump is not a thread: it is a polled state machine, driven by the
//! `ExtProc` of the external it serves (its `poll_wait` polls the
//! [`Pumps`] before the [`Tracker`], and again once the tracker reports
//! the exit, [`Pumps::poll_exit`]) with the polling task's waker. Neither
//! side ever waits: the engine side through its pollable I/O, the OS side
//! through our private, non-blocking (Unix) or overlapped (Windows) pipe end
//! ([`os::OsPipe`]). One poll moves a bounded burst and then yields, waking
//! itself, so an endless stream cannot hold the engine.
//!
//! - **Output** (child → engine) runs until end of file, i.e. until every
//!   holder of the pipe's write end (the child and anything it forked) has
//!   closed it. If the engine side refuses the bytes (`EPIPE`: the reader is
//!   gone), the pump closes the OS read end so the child's next write gets
//!   `SIGPIPE`, exactly as with a real pipe. Each output half reports its drain
//!   to the [`Tracker`] once, at end of file, on refusal, or when dropped: the
//!   command completes only once its output is delivered and flushed. An output
//!   pump still running when its `ExtProc` is dropped (a detached or abandoned
//!   external, or a leftover it forked holding the pipe) goes on to its end of
//!   file as adopted work ([`orphan`]).
//! - **Input** (engine → child) runs until the engine side reaches end of file
//!   (then flushed), the child closes its end (`EPIPE`), or the tracker cancels
//!   it (the child exited, the spawn failed or the `ExtProc` was dropped); a
//!   cancel wakes the poller, which drops the input work, at the latest in the
//!   poll that reports the exit.
//! - **Feed** (engine fd object → children): input from an engine fd object
//!   goes through one OS pipe per object, shared by every external and fd it is
//!   handed to ([`Feed`]), as bash shares one kernel pipe. A pump per handoff
//!   would race the others for the same bytes and lose whatever it took into a
//!   pipe its child never reads (`cat < <(…)` holds the procsub on fd 0 and fd
//!   63; in `diff <(a) <(b)`, `b` inherits `a`'s fd 63). Every external holding
//!   a feed advances it when polled. The shell's own reads come through its
//!   feeds first ([`FeedRead`]), taking the bytes the pump already moved in
//!   order. Unconsumed bytes return when its last external is done ([`Feed`]).
//! - **Duplex** (Unix, extra fds whose direction the spec does not say): one
//!   end of a socket pair, pumped both ways.

pub(super) mod orphan;
pub(super) mod os;

use std::{
	fs,
	future::Future,
	io,
	pin::Pin,
	sync::Arc,
	task::{Context, Poll, Waker},
};

use parking_lot::Mutex;

use self::os::OsPipe;
#[cfg(unix)]
use crate::bash::ProcEvent;
use crate::{
	bash::{ExitStatus, FdRef, FeedRead, File, Mark},
	sys::{WaitKey, Wakers, lifecycle::Tracker},
};

/// Engine side of a pump.
pub enum End {
	/// An engine fd object (in-memory pipe end, VFS file).
	Fd(FdRef),
	/// A host file without an OS handle.
	File(Box<dyn File>),
}

impl End {
	/// Which ways the engine object can move bytes: `(readable, writable)`.
	///
	/// [`SpawnSpec::extra_fds`](crate::bash::SpawnSpec::extra_fds) carries no
	/// direction, so it is probed with zero-length I/O, which transfers
	/// nothing and which the wrong direction refuses, as `read(2)`/`write(2)`
	/// on an fd opened the other way do (`EBADF`; the engine's pipe ends answer
	/// `Unsupported`). `Pending` counts as capable (a full or empty pipe).
	/// The child must get a pipe in that direction rather than a socket:
	/// Linux cannot reopen a socket through `/dev/fd/N` (`cat <(…)`, ENXIO).
	pub fn direction(&mut self) -> (bool, bool) {
		let mut cx = Context::from_waker(Waker::noop());
		let readable = !matches!(self.poll_read(&mut cx, &mut []), Poll::Ready(Err(_)));
		let writable = !matches!(self.poll_write_marked(&mut cx, &[]), Poll::Ready(Err(_)));
		(readable, writable)
	}
}

/// Pollable I/O on either side of a pump.
pub(super) trait PollIo {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>>;
	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>>;
	/// A write, with the mark of the chunk a writer thread took
	/// ([`File::poll_write_marked`]; `None` when it wrote as it took).
	fn poll_write_marked(
		&mut self,
		cx: &mut Context<'_>,
		buf: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>>;
	/// Ready once the chunks of `marks` are out, with their first error
	/// ([`File::poll_settle_marked`]).
	fn poll_settle_marked(&mut self, cx: &mut Context<'_>, marks: &[Mark]) -> Poll<io::Result<()>>;
	/// Moves on what this side took and has not written out yet (a zsh
	/// multios tee moves its queue only when polled): `Ready` once it is out.
	fn poll_settle(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>>;
}

impl PollIo for End {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		match self {
			// The pump reads past the object's feeds, including itself.
			Self::Fd(f) => f.poll_read_direct(cx, buf),
			Self::File(f) => f.poll_read(cx, buf),
		}
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		match self {
			Self::Fd(f) => f.poll_flush(cx),
			Self::File(f) => f.poll_flush(cx),
		}
	}

	fn poll_write_marked(
		&mut self,
		cx: &mut Context<'_>,
		buf: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		match self {
			Self::Fd(f) => f.poll_write_marked(cx, buf),
			Self::File(f) => f.poll_write_marked(cx, buf),
		}
	}

	fn poll_settle_marked(&mut self, cx: &mut Context<'_>, marks: &[Mark]) -> Poll<io::Result<()>> {
		match self {
			Self::Fd(f) => f.poll_settle_marked(cx, marks),
			Self::File(f) => f.poll_settle_marked(cx, marks),
		}
	}

	/// Ready once the writes this end took are out ([`File::poll_settle`]).
	fn poll_settle(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		match self {
			Self::Fd(f) => f.poll_settle(cx),
			Self::File(f) => f.poll_settle(cx),
		}
	}
}

impl PollIo for OsPipe {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Self::poll_read(self, cx, buf)
	}

	/// Our end of an OS pipe writes as it takes: no mark.
	fn poll_write_marked(
		&mut self,
		cx: &mut Context<'_>,
		buf: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		Self::poll_write(self, cx, buf).map_ok(|n| (n, None))
	}

	fn poll_settle_marked(
		&mut self,
		_cx: &mut Context<'_>,
		_marks: &[Mark],
	) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Self::poll_flush(self, cx)
	}

	/// Our end of an OS pipe writes as it takes, or its own in-flight
	/// write goes on by itself.
	fn poll_settle(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}
}

/// Bytes one pump read moves at most.
pub(super) const BUF: usize = 64 << 10;
/// Reads plus writes one poll of a pump does at most before it yields.
pub(super) const BURST: usize = 32;
/// macOS: how long after a feed's write end closed its FIFO is kicked first
/// ([`Feed::kick`]); each later kick waits twice as long as the one before.
#[cfg(target_os = "macos")]
const KICK_FIRST: std::time::Duration = std::time::Duration::from_millis(1);
/// macOS: how many times a feed's FIFO is kicked: the first 1 ms after the
/// close, each later one twice as long after the kick before it; the delays
/// add up to 2.047 s, so the last kick comes that long after the close or
/// later.
#[cfg(target_os = "macos")]
const KICKS: u32 = 11;

/// macOS: how long a live read of a busy socket pair waits before it reads
/// again first ([`Feed::park_busy`]); each later wait is twice as long.
#[cfg(target_os = "macos")]
const BUSY_FIRST: std::time::Duration = std::time::Duration::from_millis(1);
/// macOS: the longest wait between two reads of a busy socket pair.
#[cfg(target_os = "macos")]
const BUSY_MOST: std::time::Duration = std::time::Duration::from_millis(64);
/// macOS: how long after a busy wait's timer was due, with no reader back,
/// the wait counts as given up and the next starts again at 1 ms: far above
/// `BUSY_MOST` and a loaded machine's lateness in waking a reader.
#[cfg(target_os = "macos")]
const BUSY_IDLE: std::time::Duration = std::time::Duration::from_secs(1);

#[cfg(all(test, target_os = "macos"))]
thread_local! {
	/// Tests: how long the thread runs late between arming a kick's timer
	/// and polling it ([`Feed::kick`]).
	static KICK_LATE: std::cell::Cell<Option<std::time::Duration>> =
		const { std::cell::Cell::new(None) };
	/// Tests: the period of the busy wait that this thread's last reset of a
	/// given-up wait started, read at the reset, before its timer is polled
	/// (`Feed::park_busy`).
	static BUSY_RESET: std::cell::Cell<Option<std::time::Duration>> =
		const { std::cell::Cell::new(None) };
}

#[cfg(test)]
thread_local! {
	/// Tests: run at the start of a feed's drop on this thread, once its last
	/// strong reference is gone.
	static FEED_DROP_HOOK: std::cell::RefCell<Option<Box<dyn FnMut()>>> =
		const { std::cell::RefCell::new(None) };
}

/// Bytes read from one side and not yet all written to the other.
struct Chunk {
	buf:   Box<[u8]>,
	start: usize,
	end:   usize,
	/// The source ended (end of file or an error): flush, then done.
	eof:   bool,
	/// The chunk a writer thread of `dst` took last: settled before the next
	/// one goes, and its failure is `dst`'s refusal.
	mark:  Option<Mark>,
}

impl Chunk {
	fn new() -> Self {
		Self { buf: vec![0; BUF].into_boxed_slice(), start: 0, end: 0, eof: false, mark: None }
	}

	/// Read but not written yet.
	fn pending(&self) -> &[u8] {
		&self.buf[self.start..self.end]
	}

	/// Settles the chunk `dst` took last, if any: `Ready(false)` when it
	/// failed.
	fn settle(&mut self, cx: &mut Context<'_>, dst: &mut impl PollIo) -> Poll<bool> {
		let Some(mark) = &self.mark else {
			return Poll::Ready(true);
		};
		let settled = std::task::ready!(dst.poll_settle_marked(cx, std::slice::from_ref(mark)));
		self.mark = None;
		Poll::Ready(settled.is_ok())
	}

	/// Copy `src` into `dst`. Ready once done: `src` ended and `dst` was
	/// flushed, or `dst` refused bytes (`EPIPE`, a failed object, a chunk a
	/// writer thread of `dst` failed). The chunk `dst` took last settles
	/// before the next one goes. Yields after [`BURST`] steps.
	fn poll_copy(
		&mut self,
		cx: &mut Context<'_>,
		src: &mut impl PollIo,
		dst: &mut impl PollIo,
	) -> Poll<()> {
		for _ in 0..BURST {
			if self.start == self.end {
				if self.eof {
					let _ = std::task::ready!(self.settle(cx, dst));
					let _ = std::task::ready!(dst.poll_flush(cx));
					return Poll::Ready(());
				}
				let read = match src.poll_read(cx, &mut self.buf) {
					Poll::Ready(read) => read,
					Poll::Pending => {
						// Nothing to copy now: what `dst` took moves on out
						// meanwhile (a tee moves its queue only when polled).
						if self.settle(cx, dst) == Poll::Ready(false) {
							return Poll::Ready(());
						}
						let _ = dst.poll_settle(cx);
						return Poll::Pending;
					},
				};
				match read {
					Ok(0) => self.eof = true,
					Ok(n) => {
						self.start = 0;
						self.end = n;
					},
					Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
					Err(_) => self.eof = true,
				}
				continue;
			}
			if !std::task::ready!(self.settle(cx, dst)) {
				return Poll::Ready(());
			}
			match std::task::ready!(dst.poll_write_marked(cx, &self.buf[self.start..self.end])) {
				Ok((n, mark)) if n > 0 => {
					self.start += n;
					self.mark = mark;
				},
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
				// The reader is gone (EPIPE) or the object failed.
				_ => return Poll::Ready(()),
			}
		}
		// A burst moved: let the engine run, then go on.
		cx.waker().wake_by_ref();
		Poll::Pending
	}
}

/// Reports one output half drained to its tracker when dropped: at end of
/// file, on refusal, or with its pump (`ExtProc` dropped, unwinding).
struct Drained(Arc<Tracker>);

impl Drop for Drained {
	fn drop(&mut self) {
		self.0.drained();
	}
}

/// A pump as set up for a spawn, before the child exists.
pub enum Pump {
	/// Engine → child stdin, over our write end.
	In(End, OsPipe),
	/// Child output → engine, from our read end.
	Out(OsPipe, End),
	/// Both ways over our end of a socket pair.
	#[cfg(unix)]
	Duplex(End, OsPipe),
}

impl Pump {
	/// How many output streams this pump delivers (each gates completion).
	pub const fn outputs(&self) -> usize {
		match self {
			Self::In(..) => 0,
			Self::Out(..) => 1,
			#[cfg(unix)]
			Self::Duplex(..) => 1,
		}
	}
}

/// One running pump.
enum Task {
	In {
		/// Our write end; dropping it gives the child end of file.
		dst:   OsPipe,
		src:   End,
		chunk: Chunk,
	},
	Out {
		/// Our read end; closed before the drain is reported (fields drop in
		/// order).
		src:      OsPipe,
		dst:      End,
		chunk:    Chunk,
		_drained: Drained,
	},
	#[cfg(unix)]
	Duplex(Box<Duplex>),
}

impl Task {
	/// Ready once the pump is done (drop it).
	fn poll(&mut self, cx: &mut Context<'_>, cancelled: bool) -> Poll<()> {
		match self {
			Self::In { .. } if cancelled => Poll::Ready(()),
			Self::In { dst, src, chunk } => {
				// A `<(…)` bridge listens for the child's opens before the
				// producer has written anything.
				dst.poll_listening(cx);
				chunk.poll_copy(cx, src, dst)
			},
			Self::Out { src, dst, chunk, .. } => {
				// A child gone without opening its named pipe (a `>(…)` it
				// never wrote to) gives no end of file: nothing more comes. A
				// client that connected is read first: it may have written and
				// left.
				if cancelled && src.poll_unopened(cx) {
					return Poll::Ready(());
				}
				chunk.poll_copy(cx, src, dst)
			},
			#[cfg(unix)]
			Self::Duplex(d) => d.poll(cx, cancelled),
		}
	}

	/// The output part of a pump whose `ExtProc` is gone; its input part
	/// ends here.
	fn into_output(self) -> Option<Self> {
		match self {
			Self::In { .. } => None,
			out @ Self::Out { .. } => Some(out),
			#[cfg(unix)]
			Self::Duplex(mut d) => {
				if d.inbound.take().is_some() {
					d.sock.shutdown(std::net::Shutdown::Write);
				}
				d.outbound.is_some().then_some(Self::Duplex(d))
			},
		}
	}
}

/// Output pumps that outlived their `ExtProc`, run to their ends as one
/// piece of adopted work.
struct Outputs(Vec<Task>);

impl Future for Outputs {
	type Output = ();

	fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
		self.0.retain_mut(|t| t.poll(cx, true).is_pending());
		if self.0.is_empty() {
			Poll::Ready(())
		} else {
			Poll::Pending
		}
	}
}

/// Both halves of a duplex pump over one socket pair end and one engine
/// object.
#[cfg(unix)]
struct Duplex {
	sock:     OsPipe,
	end:      End,
	/// Engine → child; `None` once done (our end shut down for writing).
	inbound:  Option<Chunk>,
	/// Child → engine; `None` once drained (our end shut down for reading,
	/// the guard reported it).
	outbound: Option<(Chunk, Drained)>,
}

#[cfg(unix)]
impl Duplex {
	fn poll(&mut self, cx: &mut Context<'_>, cancelled: bool) -> Poll<()> {
		use std::net::Shutdown;

		if let Some((chunk, _)) = &mut self.outbound
			&& chunk
				.poll_copy(cx, &mut self.sock, &mut self.end)
				.is_ready()
		{
			self.sock.shutdown(Shutdown::Read);
			self.outbound = None;
		}
		if let Some(chunk) = &mut self.inbound
			&& (cancelled
				|| chunk
					.poll_copy(cx, &mut self.end, &mut self.sock)
					.is_ready())
		{
			self.sock.shutdown(Shutdown::Write);
			self.inbound = None;
		}
		if self.inbound.is_none() && self.outbound.is_none() {
			Poll::Ready(())
		} else {
			Poll::Pending
		}
	}
}

/// The pumps of one external and the feeds it holds, polled by its
/// `ExtProc`.
pub struct Pumps {
	tasks:      Vec<Task>,
	/// Shared input feeds the child holds, each with this holder's wait.
	feeds:      Vec<(Arc<Feed>, WaitKey)>,
	/// This holder's wait on the retained [`orphan`] work.
	orphan_key: WaitKey,
}

impl Pumps {
	/// Run `pumps` (output halves report their drain to `tracker`) and hold
	/// `feeds`.
	pub fn new(pumps: Vec<Pump>, feeds: Vec<Arc<Feed>>, tracker: &Arc<Tracker>) -> Self {
		let tasks = pumps
			.into_iter()
			.map(|p| match p {
				Pump::In(src, dst) => Task::In { dst, src, chunk: Chunk::new() },
				Pump::Out(src, dst) => {
					Task::Out { src, dst, chunk: Chunk::new(), _drained: Drained(Arc::clone(tracker)) }
				},
				#[cfg(unix)]
				Pump::Duplex(end, sock) => Task::Duplex(Box::new(Duplex {
					sock,
					end,
					inbound: Some(Chunk::new()),
					outbound: Some((Chunk::new(), Drained(Arc::clone(tracker)))),
				})),
			})
			.collect();
		let feeds = feeds.into_iter().map(|f| (f, WaitKey::default())).collect();
		Self { tasks, feeds, orphan_key: WaitKey::default() }
	}

	/// Move what can move now; every side that cannot go on has registered
	/// `cx`'s waker. Input pumps are dropped once `tracker` cancelled them.
	/// Also advances retained [`orphan`] work. The exit polls
	/// ([`Pumps::poll_exit`], and `poll_event` on Unix) call it before and
	/// after the tracker reports the exit.
	pub fn poll(&mut self, cx: &mut Context<'_>, tracker: &Tracker) {
		if !self.tasks.is_empty() {
			let cancelled = tracker.pumps_cancelled(cx.waker());
			self
				.tasks
				.retain_mut(|t| t.poll(cx, cancelled).is_pending());
		}
		for (feed, key) in &mut self.feeds {
			feed.poll(cx, key);
		}
		orphan::poll(cx, &mut self.orphan_key);
	}

	/// `ExtProc::poll_wait`: [`Pumps::poll`], then the exit `tracker`
	/// reports once the process exited and its output drained. The input
	/// work, and the engine objects it reads, is gone when the exit is
	/// reported: a waiter thread can record the exit while the first poll
	/// runs, after it read the cancel, but it cancels the input work before
	/// it records the exit ([`Tracker::exited`]), so the poll after the exit
	/// drops it.
	pub fn poll_exit(&mut self, cx: &mut Context<'_>, tracker: &Tracker) -> Poll<ExitStatus> {
		self.poll(cx, tracker);
		let status = std::task::ready!(tracker.poll(cx));
		self.poll(cx, tracker);
		Poll::Ready(status)
	}

	/// `ExtProc::poll_event`: an exit as [`Pumps::poll_exit`] reports it, and
	/// the tracker's stop and continue events as they come.
	#[cfg(unix)]
	pub fn poll_event(&mut self, cx: &mut Context<'_>, tracker: &Tracker) -> Poll<ProcEvent> {
		self.poll(cx, tracker);
		let event = std::task::ready!(tracker.poll_event(cx));
		if matches!(event, ProcEvent::Exited(_)) {
			self.poll(cx, tracker);
		}
		Poll::Ready(event)
	}
}

impl Drop for Pumps {
	/// Input work ends with the `ExtProc`; output still running is adopted
	/// and delivered to its end of file. The feeds drop after this (fields
	/// drop after `drop`), giving back what no child read.
	fn drop(&mut self) {
		// An output whose stream has ended (a failed spawn, a child gone with
		// everything it forked) finishes here.
		let mut now = Context::from_waker(Waker::noop());
		let outputs: Vec<Task> = self
			.tasks
			.drain(..)
			.filter_map(Task::into_output)
			.filter_map(|mut t| t.poll(&mut now, true).is_pending().then_some(t))
			.collect();
		if !outputs.is_empty() {
			orphan::adopt(Outputs(outputs));
		}
	}
}

/// How the children of a [`Feed`] reach its read end, which on macOS chooses
/// the kind of pipe ([`os::feed_pipe`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
	/// Inherited as a descriptor and read as one: a command's stdin, a
	/// pipeline's input. macOS: a socket pair.
	Inherited,
	/// Possibly opened by a path that names the descriptor: an extra fd a
	/// child gets, such as a process substitution's `/dev/fd/N`. macOS: a
	/// FIFO, as a socket at end of file with nothing queued cannot be opened
	/// by path.
	#[cfg_attr(
		not(unix),
		allow(dead_code, reason = "only a Unix spawn hands a child a fed extra fd")
	)]
	Path,
}

/// One engine fd object bridged into one OS pipe for every external it is
/// handed to: the child's end of the pipe, which children get duplicates of,
/// and the pump filling it from the engine object.
///
/// The `ExtProc` of every external holding a duplicate keeps the `Feed`
/// alive and advances its pump when polled; the feed wakes every holder
/// that polled it, so whichever runs next moves the bytes. When the last
/// holder is dropped, the drop gives back what no child consumed at once,
/// on the dropping thread, without waiting for any task: it closes our write
/// end (the pipe's only one), then puts the bytes still in the OS pipe,
/// followed by those the pump took from the engine object but had not
/// written yet, in front of the object's unread data ([`FdRef::unread`]).
/// With the feed's drain the pipe is emptied through it without waiting
/// (a process another thread forked can hold a copy of our write end until
/// its exec, so end of file may not come yet); without one, the child's end
/// is read to end of file ([`os::reclaim`]). `f(){ date; cat "$1"; }; f
/// <(echo x)` and `exec 4< <(echo x); /bin/echo; read v <&4` then see `x`,
/// as with bash's one kernel pipe. (A grandchild still holding the read end
/// may race the drain for bytes, as two readers of one pipe do.)
///
/// While holders live, the shell's own reads of the object come through a
/// feed with a drain ([`FeedRead`]): through its [`os::Drain`], a private
/// non-blocking read description of the pipe, they take what the pipe holds
/// first, then what the pump holds, then the object's next bytes, as
/// readers of one kernel pipe do. A feed without a drain (Windows, Linux
/// without `/proc`, macOS where the FIFO cannot be made) is not read through:
/// the shell takes the object's bytes only, and what the pump moved comes
/// back at the drop.
///
/// macOS, a feed reached by path ([`Reach::Path`]): the pipe is a FIFO,
/// whose end of file XNU gives to one read and then takes back (`fifo_read`
/// clears `SS_CANTRCVMORE` after a read that returned nothing,
/// `bsd/miscfs/fifofs/fifo_vnops.c`): a read of ours that found it empty
/// once our write end, its only writer, had closed would leave a child
/// blocked in its read waiting for an end of file no writer will bring
/// again, and a byte count before the read does not stop a child emptying
/// it in between. So the shell reads the pipe only while our write end is
/// open, where such a read says `WouldBlock`, and the pump closes it only
/// once the pipe is empty (`Feed::emptied`), so nothing is left for the
/// shell to read or give back after. A socket pair keeps the same rules,
/// which it does not need: its end of file is not taken by a read, and
/// while bytes are queued it opens by path whether or not it has ended.
///
/// macOS, a feed reached by path: a child asleep in its read of the FIFO can
/// miss the end of file that our close brings, in two ways that XNU's FIFOs
/// (a pair of local sockets) allow:
///
/// - The close's window. `soreceive` (`bsd/kern/uipc_socket.c` 3381-3506 in
///   xnu-12377.121.6) looks for `SS_CANTRCVMORE` (3444), then calls `pru_rcvd`,
///   which for a local socket can drop the socket's lock to take its peer's
///   (`uipc_rcvd` → `unp_get_locks_in_order`, `bsd/kern/uipc_usrreq.c` 454-476
///   and 233-254), and then sleeps (`sbwait`, 3505-3506) looking only for data
///   again. A last writer's close (`fifo_close` → `socantrcvmore`,
///   `bsd/miscfs/fifofs/fifo_vnops.c` 511-518) that lands in that window marks
///   the end of file and wakes nobody; the reader then sleeps with no writer
///   left to wake it.
/// - One reader per close. `fifo_read` clears `SS_CANTRCVMORE` after any read
///   that returned no byte (359-366). A close wakes every reader asleep in the
///   FIFO; the first to return takes the end of file and clears it, and one
///   that looks again after that sleeps on.
///
/// Only a read that starts with no writer left gets the end of file whatever
/// the mark says (`fifo_read`, 342-358); a read already under way waits for
/// a last writer's close, which a writer's open first undoes (`fifo_open`,
/// 242-253). So no end of file through a FIFO reaches every reader on XNU:
/// any close can be missed, a later open and close (a kick) included. An
/// anonymous pipe has neither fault (its read looks for `PIPE_EOF` and
/// sleeps under the pipe's lock, and nothing clears it:
/// `bsd/kern/sys_pipe.c` 823-826, 854-858, 1370-1375), but on macOS it has
/// no second open file description, and its `O_NONBLOCK` belongs to the one
/// the children share (854), so the shell could not read it without waiting
/// (the drain) and the shell's reads would not come through the feed.
///
/// The feed therefore makes up for the missed close, as well as it can: once
/// our write end has closed, it opens the FIFO for writing and closes it
/// again (`Feed::kick`), `KICKS` times, the delays adding up to 2.047 s.
/// Each close wakes every reader asleep in the FIFO and gives the end of file
/// to the first to return. What the kicks leave:
///
/// - A reader in the window of the last kick's close, or one that misses every
///   close (kept from running across the whole schedule while another reader
///   takes each end of file), sleeps for ever.
/// - Each kick takes the end-of-file mark away for the microseconds between its
///   open and its close: a non-blocking read then returns `EAGAIN` rather than
///   0, and an edge-triggered kqueue watcher sees one more `EV_EOF`, at most
///   `KICKS` times.
/// - No kick comes once the feed is dropped (its drain, and with it the FIFO's
///   name, goes with it): a process a child left behind that still reads the
///   FIFO then and misses its end of file has nobody to wake it.
/// - Many readers asleep at once on one FIFO feed: some can stay asleep. With
///   16 readers some did in 13 of 15 rounds and with 24 in 15 of 15 (platform
///   checks run 50241835866); with up to 8, none in 20 rounds each. Several
///   children opening one process substitution's path and reading it at once is
///   that case.
///
/// macOS, a feed reached by its descriptor ([`Reach::Inherited`]): the pipe
/// is a socket pair, with neither fault. Our write end is the only reference
/// to our socket, so its close is the last close, which disconnects the pair
/// after any reader that dropped its lock has taken it again
/// (`unp_disconnect`, `bsd/kern/uipc_usrreq.c` 1640-1739, `UNP_DONTDISCONNECT`
/// 241-251) and leaves `SS_CANTRCVMORE` set for good: every reader gets the
/// end of file, however many there are, and no kick is made.
///
/// The shell's own reads of a socket pair (the drain) can find bytes queued
/// and the receive lock held by a child's read: a plain read holds it while
/// it copies bytes out, and a `MSG_WAITALL` read keeps it while it sleeps,
/// stopped or not (`bsd/kern/uipc_socket.c` 3780-3818). The socket is then
/// busy, not empty ([`os::busy`]). A live read waits for the queued bytes,
/// which come first, for as long as the lock is held: it returns pending and
/// reads again on a timer ([`Feed::park_busy`]), holding neither a thread nor
/// the feed's lock. The feed's drop reads a busy socket again for up to 1 s
/// (`os::Drain::take_now`).
///
/// Known limits of a socket pair feed, on macOS only:
/// - The children see a socket: `[ -S /dev/stdin ]` holds, `[ -p /dev/stdin ]`
///   does not.
/// - Once it has ended with nothing queued it cannot be opened by path:
///   `/dev/stdin`, `/dev/fd/0`, or a descriptor duplicated from it and opened
///   by its path (`exec 3<&0; cat /dev/fd/3`). So `: | cat /dev/stdin` and `: |
///   head /dev/fd/0` fail with "Permission denied", where GNU bash's pipe gives
///   an empty read. XNU takes a socket's read permission away at end of file
///   with an empty buffer (`soo_stat`, `bsd/kern/sys_socket.c` 373-392 in
///   xnu-12377.121.6), and the open of `/dev/fd/N` checks it (platform checks
///   run 50253210500). Opening while bytes are queued works; a process
///   substitution's `/dev/fd/N` is a FIFO and is not affected.
/// - A feed keeps its kind for every later child of the same engine object
///   (`Shared::input`): an extra fd of a child after an inherited one gets the
///   socket pair, and stdin after an extra fd gets the FIFO, with its
///   many-readers limit above (after `exec 3< <(p)`, a background external gets
///   fd 3 as an extra fd and makes a FIFO feed, which later `cat <&3 &` readers
///   inherit).
/// - `UnixStream::pair` sets close-on-exec on each end after `socketpair`
///   returns, so a spawn on another thread in between can carry our write end
///   into its program, which then holds the stream open; every macOS `io::pipe`
///   and the `n<>` socket pair already have this window.
/// - Bytes still queued when the feed is dropped, after the drop's 1 s wait for
///   a busy socket, are not given back to the engine object: they stay with the
///   children that share the socket: any child that reads it later may get them
///   (the one whose read holds the lock takes what its read asks for), and what
///   no child reads goes with the socket's last close.
/// - A live read of a busy socket waits as long as a child's read holds the
///   lock: a stopped child asleep in a `MSG_WAITALL` read keeps the shell's
///   read of the same engine object waiting until it runs again.
/// - While a feed is being dropped, every direct read of its engine pipe waits
///   until the bytes the drop gives back are in the pipe, up to the drop's 1 s
///   wait for a busy socket (`crate::bash::FeedLink`).
/// - A busy wait that no reader came back to for 1 s after its timer was due
///   counts as given up and starts again at 1 ms. That is a guess from
///   inactivity: the read API (`FdRef::poll_read`, then
///   [`FeedRead::poll_read_through`]) carries no per-read object whose drop
///   could say a waiting read was given up. So a new read within 1 s of a
///   given-up one can first wait up to 64 ms, and a live reader that comes back
///   more than 1 s late restarts the wait at 1 ms (more retries, no byte or
///   wake lost).
pub struct Feed {
	/// The child's end.
	read:   fs::File,
	/// The private read description of the pipe, where one can be opened.
	drain:  Option<Arc<os::Drain>>,
	/// Engine object it is fed from (identity for sharing).
	fd:     FdRef,
	/// The pump. Holders poll it under the lock, which is never held across
	/// a `Pending`.
	state:  Mutex<FeedState>,
	/// The holders' waits, one per holder's key, woken through `waker` (the
	/// one the engine object and the OS side keep).
	wakers: Arc<Wakers>,
	waker:  Waker,
	/// The feed's place in its engine pipe's list ([`Feed::attach`]), dropped
	/// at the end of the feed's drop: until then the pipe's direct reads wait
	/// for the bytes the drop gives back ([`crate::bash::FeedLink`]).
	link:   std::sync::OnceLock<crate::bash::FeedLink>,
}

/// The pump of a [`Feed`].
struct FeedState {
	/// Our write end, the pipe's only one; `None` once the pump ended (the
	/// children read end of file).
	pipe:    Option<OsPipe>,
	src:     End,
	/// Bytes taken from the engine object, not written into the pipe yet.
	chunk:   Chunk,
	/// macOS: the timer that polls the pump again while it keeps its write
	/// end open for bytes the children have not read yet ([`Feed::emptied`]),
	/// and its period.
	#[cfg(target_os = "macos")]
	recheck: Option<(os::Timer, std::time::Duration)>,
	/// macOS: once our write end has closed, the next kick ([`Feed::kick`]);
	/// `None` before, and once the kicks have ended.
	#[cfg(target_os = "macos")]
	kick:    Option<Kick>,
	/// macOS: how many kicks the feed has made.
	#[cfg(target_os = "macos")]
	kicked:  u32,
	/// macOS: while a live read waits for a busy socket pair
	/// ([`Feed::park_busy`]), the timer that wakes it and the wait it was
	/// armed for.
	#[cfg(target_os = "macos")]
	busy:    Option<Busy>,
}

/// macOS: a feed's next kick ([`Feed::kick`]): its timer and the wait it
/// was armed for.
#[cfg(target_os = "macos")]
struct Kick {
	timer: os::Timer,
	every: std::time::Duration,
}

/// macOS: the readers waiting for a busy socket pair ([`Feed::park_busy`]),
/// and the timer that wakes them.
#[cfg(target_os = "macos")]
struct Busy {
	timer:   os::Timer,
	every:   std::time::Duration,
	/// When `timer` is due.
	due:     std::time::Instant,
	/// Every reader waiting for the socket.
	readers: Arc<BusyReaders>,
	/// Wakes every reader in `readers`: the timer's waker.
	waker:   Waker,
}

#[cfg(target_os = "macos")]
impl Busy {
	/// A wait whose timer is due after [`BUSY_FIRST`], with no reader yet.
	fn new() -> Self {
		let readers = Arc::new(BusyReaders::default());
		Self {
			timer: os::Timer::after(BUSY_FIRST),
			every: BUSY_FIRST,
			due: std::time::Instant::now() + BUSY_FIRST,
			waker: Waker::from(Arc::clone(&readers)),
			readers,
		}
	}
}

/// macOS: the wakers of the reads waiting for a busy socket pair; a wake
/// wakes them all and empties the set, as each read that is still pending
/// adds itself again.
#[cfg(target_os = "macos")]
#[derive(Default)]
struct BusyReaders(Mutex<Vec<Waker>>);

#[cfg(target_os = "macos")]
impl BusyReaders {
	/// `waker`'s read waits too, once however often it asks.
	fn add(&self, waker: &Waker) {
		let mut readers = self.0.lock();
		if !readers.iter().any(|w| w.will_wake(waker)) {
			readers.push(waker.clone());
		}
	}

	/// Every waker but `keep`'s, taken out of the set to be woken; `keep`'s
	/// stays.
	fn take_others(&self, keep: &Waker) -> Vec<Waker> {
		let mut readers = self.0.lock();
		let (kept, others) = std::mem::take(&mut *readers)
			.into_iter()
			.partition(|w| w.will_wake(keep));
		*readers = kept;
		others
	}
}

#[cfg(target_os = "macos")]
impl std::task::Wake for BusyReaders {
	fn wake(self: Arc<Self>) {
		self.wake_by_ref();
	}

	fn wake_by_ref(self: &Arc<Self>) {
		let readers = std::mem::take(&mut *self.0.lock());
		for waker in readers {
			waker.wake();
		}
	}
}

impl Feed {
	/// A feed of a new OS pipe, filled from `fd`, whose children reach its
	/// read end as `reach` says.
	pub fn new(fd: FdRef, reach: Reach) -> io::Result<Self> {
		let (mut pipe, read, drain) = os::feed_pipe(reach)?;
		let drain = drain.map(Arc::new);
		pipe.for_reclaim(drain.clone());
		let wakers = Arc::new(Wakers::default());
		let waker = Waker::from(Arc::clone(&wakers));
		Ok(Self {
			read,
			drain,
			fd: fd.clone(),
			state: Mutex::new(FeedState {
				pipe: Some(pipe),
				src: End::Fd(fd),
				chunk: Chunk::new(),
				#[cfg(target_os = "macos")]
				recheck: None,
				#[cfg(target_os = "macos")]
				kick: None,
				#[cfg(target_os = "macos")]
				kicked: 0,
				#[cfg(target_os = "macos")]
				busy: None,
			}),
			wakers,
			waker,
			link: std::sync::OnceLock::new(),
		})
	}

	/// The shell's own reads of the engine object come through this feed
	/// while it lives ([`FeedRead`]); until the end of its drop, which gives
	/// back what its OS pipe held, the object's direct reads wait. Once only;
	/// nothing for an object that is not a memory pipe.
	pub fn attach(self: &Arc<Self>) {
		if self.link.get().is_some() {
			return;
		}
		let weak: std::sync::Weak<dyn FeedRead> = Arc::downgrade(self) as _;
		if let Some(link) = self.fd.attach_feed(weak) {
			let _ = self.link.set(link);
		}
	}

	/// Whether this feed is filled from the engine object `fd`.
	pub fn feeds(&self, fd: &FdRef) -> bool {
		self.fd.same(fd)
	}

	/// A duplicate of the child's end for one more child fd.
	pub fn child_end(&self) -> io::Result<fs::File> {
		self.read.try_clone()
	}

	/// Whether the shell's own reads can come through this feed.
	pub const fn reads_through(&self) -> bool {
		self.drain.is_some()
	}

	/// Advance the pump, waking its holder through the holder's `key`.
	fn poll(&self, cx: &Context<'_>, key: &mut WaitKey) {
		let _ = self.wakers.wait(key, cx.waker());
		self.advance(&mut self.state.lock());
	}

	/// Move what the pump can, woken through the feed's own waker.
	fn advance(&self, st: &mut FeedState) {
		let mut fcx = Context::from_waker(&self.waker);
		#[cfg(target_os = "macos")]
		if st.pipe.is_none() {
			self.kick(st, &fcx);
			return;
		}
		let ended = match st.pipe.as_mut() {
			Some(p) => st.chunk.poll_copy(&mut fcx, &mut st.src, p).is_ready(),
			None => false,
		};
		// End of the engine object (flushed): the children read end of file.
		// A refused write cannot happen while `read` is open; any other
		// failure keeps the unwritten bytes for the drop.
		#[cfg(target_os = "macos")]
		let ended = ended && self.emptied(st, &fcx);
		if ended {
			st.pipe = None;
			// A FIFO's readers are kicked after the close; a socket pair's
			// close reaches every reader.
			#[cfg(target_os = "macos")]
			if self.drain.as_ref().is_some_and(|d| d.kicks()) {
				st.kick = Some(Kick { timer: os::Timer::after(KICK_FIRST), every: KICK_FIRST });
				self.kick(st, &fcx);
			}
		}
	}

	/// macOS: once our write end has closed, open the FIFO for writing and
	/// close it again ([`os::Drain::kick`]) each time the kick timer is due,
	/// so a child that missed its end of file (see [`Feed`]) is woken with
	/// it: first [`KICK_FIRST`] after the close, then twice as long after
	/// each kick, [`KICKS`] kicks in all. Each delay starts at the kick
	/// before it, so the delays add up to 2.047 s and the last kick comes
	/// that long after the close, or later when the thread runs late.
	///
	/// Why that schedule: the probe of the 30 reader rows of
	/// `process_signals`' pipeline test on the macOS runner (obash, each run
	/// bounded at 15 s) found readers stuck so 4 times in 59,430 runs without
	/// kicks, once in 70,020 with one kick at 1 ms, and never in 70,020 with
	/// this schedule (platform checks runs 50130240218, 50197625186 and
	/// 50197616234). The one hang with one kick shows that a kick's close
	/// can be missed as well, so one kick is not enough; the counts do not
	/// show how many are (with so few hangs, the difference between one kick
	/// and eleven is not significant). The doubling up to about a second is a
	/// margin for a reader the scheduler of a loaded machine keeps from
	/// running; it is chosen, not measured.
	///
	/// A thread that polls a kick's timer late finds it due
	/// ([`os::Timer::poll_due`]): it kicks then, and when the next timer is due
	/// already, it wakes the holder, whose next poll kicks. A timer that cannot
	/// be armed or watched before it is due ends the kicks, rather than make one
	/// at every poll.
	///
	/// A copy of our write end that another thread's forked child holds until
	/// its exec keeps the FIFO's writer, and a kick does nothing then. The
	/// close of that copy ends the FIFO as ours would have: a sleeping reader
	/// is woken and a later read finds no writer. While the feed lives and its
	/// timers work, a single reader stays asleep only where such a copy
	/// outlives every kick and is closed just as that reader is about to sleep.
	#[cfg(target_os = "macos")]
	fn kick(&self, st: &mut FeedState, cx: &Context<'_>) {
		let (Some(drain), Some(next)) = (self.drain.as_ref(), st.kick.as_mut()) else {
			return;
		};
		match next.timer.poll_due(cx) {
			Poll::Pending => return,
			Poll::Ready(Err(_)) => {
				st.kick = None;
				return;
			},
			Poll::Ready(Ok(())) => {},
		}
		// Our drain holds a read description, so the open finds a reader
		// (no `ENXIO`).
		let _ = drain.kick();
		st.kicked += 1;
		if st.kicked >= KICKS {
			st.kick = None;
			return;
		}
		next.every *= 2;
		next.timer = os::Timer::after(next.every);
		#[cfg(test)]
		if let Some(late) = KICK_LATE.get() {
			std::thread::sleep(late);
		}
		match next.timer.poll_due(cx) {
			Poll::Pending => {},
			Poll::Ready(Ok(())) => cx.waker().wake_by_ref(),
			Poll::Ready(Err(_)) => st.kick = None,
		}
	}

	/// macOS: whether our write end may close now, the engine object having
	/// ended: only once the FIFO is empty (see [`Feed`]).
	/// Until then, a timer polls the pump again, as nothing else wakes it
	/// when the children have read the rest: every millisecond at first,
	/// twice as long after each look, and at most every 64 ms. A timer that
	/// is due when polled (the thread ran late, or its descriptor could not
	/// be armed or watched) registers no wake: the feed wakes its holder
	/// itself, so the pump is polled again soon, and the next look arms the
	/// next timer. A loop here would spin under the feed's lock for as long
	/// as the timers fail and the children leave the bytes unread.
	#[cfg(target_os = "macos")]
	fn emptied(&self, st: &mut FeedState, cx: &Context<'_>) -> bool {
		use std::time::Duration;
		const FIRST: Duration = Duration::from_millis(1);
		const MOST: Duration = Duration::from_millis(64);
		if self.drain.as_ref().is_none_or(|d| d.available() == 0) {
			st.recheck = None;
			return true;
		}
		// Its waker is the feed's own.
		let (timer, every) = st
			.recheck
			.get_or_insert_with(|| (os::Timer::after(FIRST), FIRST));
		if timer.poll(cx).is_ready() {
			*every = (*every * 2).min(MOST);
			*timer = os::Timer::after(*every);
			cx.waker().wake_by_ref();
		}
		false
	}

	/// Whether the shell may read the pipe through the drain: not on macOS
	/// once our write end has closed (see [`Feed`]).
	const fn drain_open(st: &FeedState) -> bool {
		!cfg!(target_os = "macos") || st.pipe.is_some()
	}

	/// A live read found the socket pair busy: bytes queued, a child's read
	/// holding the receive lock ([`os::busy`]). The read is pending, not
	/// empty. Every reader that waits so is kept (a feed's descriptor can
	/// have several readers), and a timer wakes them all to read again: first
	/// after 1 ms, then twice as long each time, at most every 64 ms, for as
	/// long as the socket stays busy. A read that finds the timer due wakes
	/// every other waiting reader before it arms the next timer, so a due
	/// timer is never retired without its wake, also when the read comes
	/// between the deadline and the timer's own wake. A read that finds the
	/// socket not busy, and the feed's drop, wake them too
	/// ([`Self::unpark`], [`Feed`]'s `Drop`). A wait that no reader came back
	/// to for 1 s after its timer was due (its read was given up, a `read -t`
	/// that timed out) starts again at 1 ms. Wakes go to `later`, which the
	/// caller wakes once the feed's lock is let go. No thread waits, so other
	/// holders poll the pump meanwhile. Where the timer cannot be armed, the
	/// readers are woken at once.
	#[cfg_attr(
		not(target_os = "macos"),
		allow(clippy::needless_pass_by_ref_mut, reason = "only a macOS socket pair is ever busy")
	)]
	fn park_busy(
		st: &mut FeedState,
		cx: &Context<'_>,
		later: &mut Vec<Waker>,
	) -> Poll<io::Result<usize>> {
		#[cfg(target_os = "macos")]
		{
			let now = std::time::Instant::now();
			let busy = st.busy.get_or_insert_with(Busy::new);
			if now >= busy.due + BUSY_IDLE {
				let Busy { waker, .. } = std::mem::replace(busy, Busy::new());
				#[cfg(test)]
				BUSY_RESET.set(Some(busy.every));
				later.push(waker);
			}
			busy.readers.add(cx.waker());
			let bcx = Context::from_waker(&busy.waker);
			loop {
				match busy.timer.poll_due(&bcx) {
					Poll::Pending => return Poll::Pending,
					Poll::Ready(Ok(())) => {
						// The timer is due: its wake goes to every reader that
						// waits but this one, which is reading now and stays in
						// the set for the next timer.
						later.extend(busy.readers.take_others(cx.waker()));
						busy.every = (busy.every * 2).min(BUSY_MOST);
						busy.timer = os::Timer::after(busy.every);
						busy.due = std::time::Instant::now() + busy.every;
					},
					Poll::Ready(Err(_)) => break,
				}
			}
			later.push(busy.waker.clone());
		}
		#[cfg(not(target_os = "macos"))]
		{
			let _ = st;
			later.push(cx.waker().clone());
		}
		Poll::Pending
	}

	/// A read that found the socket pair not busy: every reader still waiting
	/// for it is woken (through `later`, once the feed's lock is let go) to
	/// read too, and the next busy wait starts again at 1 ms.
	#[cfg_attr(
		not(target_os = "macos"),
		allow(
			clippy::needless_pass_by_ref_mut,
			clippy::missing_const_for_fn,
			reason = "only a macOS socket pair is ever busy"
		)
	)]
	fn unpark(st: &mut FeedState, later: &mut Vec<Waker>) {
		#[cfg(target_os = "macos")]
		if let Some(busy) = st.busy.take() {
			later.push(busy.waker);
		}
		#[cfg(not(target_os = "macos"))]
		let _ = (st, later);
	}

	/// [`FeedRead::poll_read_through`] with the feed's lock held; wakes it
	/// owes go to `later`.
	fn read_through_locked(
		&self,
		drain: &os::Drain,
		st: &mut FeedState,
		cx: &mut Context<'_>,
		buf: &mut [u8],
		next: &mut crate::bash::ReadOn<'_>,
		later: &mut Vec<Waker>,
	) -> Poll<io::Result<usize>> {
		if buf.is_empty() {
			// Readiness (`read -t 0`, `zselect`, a zle watch): ready while the
			// pipe or the pump holds bytes, as one kernel pipe holding them is.
			if drain.available() == 0 && !st.chunk.pending().is_empty() {
				self.advance(st);
			}
			if drain.available() > 0 || !st.chunk.pending().is_empty() {
				return Poll::Ready(Ok(0));
			}
			// The feed holds nothing: the object's own check answers, and
			// registers `cx` where it says not ready.
			return next(cx, buf);
		}
		// What the pipe holds, without a readiness wait: a read that finds the
		// feed empty goes on to `next`, whose own wait wakes it. A busy socket
		// pair holds bytes that come first: the read waits for them
		// ([`Self::park_busy`]), however long a child's read keeps them.
		if Self::drain_open(st) {
			match drain.read_now(buf) {
				Err(e) if os::busy(&e) => return Self::park_busy(st, cx, later),
				Ok(0) => {},
				Ok(n) => {
					Self::unpark(st, later);
					return Poll::Ready(Ok(n));
				},
				Err(e) if e.kind() == io::ErrorKind::WouldBlock => {},
				Err(e) => return Poll::Ready(Err(e)),
			}
			Self::unpark(st, later);
		}
		if st.chunk.pending().is_empty() {
			// The pump holds nothing: the object's next bytes are its own, read
			// under this lock, so no holder's poll of the pump, on any thread,
			// moves them first.
			return next(cx, buf);
		}
		// The pump took bytes it has not written (a write in hand, or one the
		// pipe had no room for): they come before the object's. Its write
		// lands in the pipe, which this read or the drain's wait finds.
		self.advance(st);
		if !Self::drain_open(st) {
			// It wrote them, the children read them and the pipe closed.
			return next(cx, buf);
		}
		match drain.poll_read(cx, buf) {
			Poll::Ready(Err(e)) if os::busy(&e) => Self::park_busy(st, cx, later),
			Poll::Ready(Ok(0)) | Poll::Pending => Poll::Pending,
			read => read,
		}
	}
}

impl FeedRead for Feed {
	fn poll_read_through(
		&self,
		cx: &mut Context<'_>,
		buf: &mut [u8],
		next: &mut crate::bash::ReadOn<'_>,
	) -> Poll<io::Result<usize>> {
		let Some(drain) = self.drain.as_ref() else {
			return next(cx, buf);
		};
		// The busy-wait wakes this read owes other readers (`Self::park_busy`,
		// `Self::unpark`) run after this feed's mutex is released. Other wakes
		// still can run under it: `next` and `advance` reach the engine pipe's
		// own read, which wakes that pipe's waiters, and a nested feed's read
		// (`next`) runs with this mutex held.
		let mut later = Vec::new();
		let mut st = self.state.lock();
		let read = self.read_through_locked(drain, &mut st, cx, buf, next, &mut later);
		drop(st);
		for waker in later {
			waker.wake();
		}
		read
	}
}

impl Drop for Feed {
	fn drop(&mut self) {
		#[cfg(test)]
		FEED_DROP_HOOK.with_borrow_mut(|hook| {
			if let Some(hook) = hook.as_mut() {
				hook();
			}
		});
		let st = self.state.get_mut();
		// Reads waiting for a busy socket pair: their timer goes now (dropping
		// it cancels its watch), and they are woken once the bytes are back.
		#[cfg(target_os = "macos")]
		let waiting = st.busy.take().map(|busy| busy.waker);
		// What the pipe holds, read without waiting, then what the pump took
		// but the pipe never did ([`os::reclaim`]). macOS: the drain, and
		// with it the FIFO's name, goes with the feed, so no kick comes after
		// (see [`Feed`]): a process a child left behind that still reads the
		// FIFO and misses the end of file of this close stays asleep. Until
		// the link goes, below, the engine pipe's direct reads wait (the feed
		// is still listed but no longer upgrades): no reader takes the pipe's
		// later bytes, or its end of file, before these.
		let back = os::reclaim(st.pipe.take(), &self.read, st.chunk.pending(), self.drain.as_deref());
		if !back.is_empty() {
			// An object that cannot take them back loses them.
			let _ = self.fd.unread(&back);
		}
		drop(self.link.take());
		#[cfg(target_os = "macos")]
		if let Some(waker) = waiting {
			waker.wake();
		}
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::{io::Read, task::Wake};

	use super::*;

	/// An engine source that never has bytes and counts its live copies.
	struct Never(Arc<()>);

	impl File for Never {
		fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
			Poll::Pending
		}

		fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
			Poll::Pending
		}

		fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		fn kind(&self) -> crate::bash::FileKind {
			crate::bash::FileKind::Pipe
		}

		fn os_handle(&self) -> Option<crate::bash::OsHandle> {
			None
		}

		fn dup(&self) -> io::Result<Box<dyn File>> {
			Ok(Box::new(Self(Arc::clone(&self.0))))
		}
	}

	/// Every output half reports its drain exactly once, however it ends: at
	/// end of file, or, dropped with its `ExtProc` while its child still
	/// holds the pipe, when the adopted rest reaches its end of file (not
	/// before: the output is not cut off).
	#[test]
	fn each_output_half_reports_its_drain_once() {
		// One drain more than there are halves: a half reporting twice would
		// reach zero.
		let tracker = Tracker::new(4);
		let (out_eof, child_out) = os::pipe(false).unwrap();
		// The copy of the write end that a process another test of this
		// process forks holds until its exec.
		let forked = child_out.try_clone().unwrap();
		let (out_open, child_open) = os::pipe(false).unwrap();
		let (duplex, child_duplex) = os::socket_pair().unwrap();
		let sink = || End::Fd(FdRef::from_file(Box::new(Never(Arc::new(())))));
		let mut pumps = Pumps::new(
			vec![
				Pump::Out(out_eof, sink()),
				Pump::Out(out_open, sink()),
				Pump::Duplex(sink(), duplex),
			],
			Vec::new(),
			&tracker,
		);
		drop(child_out);
		let mut cx = Context::from_waker(Waker::noop());
		pumps.poll(&mut cx, &tracker);
		pumps.poll(&mut cx, &tracker);
		assert_eq!(
			tracker.lock().draining(),
			4,
			"no end of file while a forked child holds the pipe"
		);
		// That process execs while the pumps are polled.
		let exec = std::thread::spawn(move || {
			std::thread::sleep(std::time::Duration::from_millis(10));
			drop(forked);
		});
		// End of file comes once every holder of the write end has closed it. A
		// process another test of this process forks holds a copy until its
		// exec, which delays end of file and never holds it off
		// ([`crate::testkit::child::Gate`]): poll until the drain is reported.
		// The deadline only names a hang: the slowest measured loaded run took
		// 0.1 s, and one with a fork holding the write end 300 ms still passed.
		let hang = std::time::Instant::now() + std::time::Duration::from_secs(30);
		while tracker.lock().draining() > 3 {
			assert!(
				std::time::Instant::now() < hang,
				"end of file never drained the half within 30 s: some holder kept the write end open"
			);
			pumps.poll(&mut cx, &tracker);
			std::thread::yield_now();
		}
		exec.join().unwrap();
		pumps.poll(&mut cx, &tracker);
		assert_eq!(tracker.lock().draining(), 3, "end of file drained one half, once");
		drop(pumps);
		let mut key = WaitKey::default();
		orphan::poll(&cx, &mut key);
		assert_eq!(tracker.lock().draining(), 3, "adopted halves run on");
		drop((child_open, child_duplex));
		// Another test of this process may be polling the retained work.
		// Halves that never drain hang the test until the runner's bound.
		while tracker.lock().draining() > 1 {
			orphan::poll(&cx, &mut key);
			std::thread::yield_now();
		}
		assert_eq!(tracker.lock().draining(), 1, "each drained once at its end of file");
	}

	/// An input pump waiting for engine bytes stops at the cancel: it is
	/// dropped at the next poll, releasing the engine object, and the cancel
	/// wakes the task that polls it even while output still drains.
	#[test]
	fn cancel_drops_input_waiting_on_the_engine() {
		let tracker = Tracker::new(1);
		let alive = Arc::new(());
		let src = End::File(Box::new(Never(Arc::clone(&alive))));
		let (ours, child) = os::pipe(true).unwrap();
		let mut pumps = Pumps::new(vec![Pump::In(src, ours)], Vec::new(), &tracker);
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let mut cx = Context::from_waker(&waker);
		pumps.poll(&mut cx, &tracker);
		assert!(tracker.poll(&cx).is_pending(), "output still draining");
		assert_eq!(Arc::strong_count(&alive), 2, "the pump holds the source");
		tracker.cancel_pumps();
		assert!(woken.0.load(std::sync::atomic::Ordering::SeqCst), "the cancel wakes the poller");
		pumps.poll(&mut cx, &tracker);
		assert_eq!(Arc::strong_count(&alive), 1, "the input work is gone");
		let mut rest = Vec::new();
		(&child).read_to_end(&mut rest).unwrap();
		assert!(rest.is_empty(), "the child reads end of file");
	}

	// Failure mode: a pump into a host file whose writer thread failed a
	// chunk (its reader gone) wrote on with plain writes, which see no
	// hand-off error: it handed off chunk after chunk of the program's output
	// until the program ended. The pump writes with marks, settles the chunk
	// it handed off last before the next, and stops at the first failed one.
	// The destination is a full FIFO, so the writer thread's write of the
	// first chunk waits in the kernel, and the source holds four chunks and
	// its end before the pump starts, so it never makes the pump wait. The
	// pump is known to wait on that chunk before the FIFO's reader leaves and
	// the chunk fails, and it is polled again only once its waker was woken:
	// the chunk's settle is its only wake, so a settle that registers no
	// waker fails here.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_pump_stops_at_the_first_chunk_its_destination_failed() {
		use std::os::unix::fs::OpenOptionsExt;

		crate::sys::in_blocking_writer_process(
			concat!(module_path!(), "::a_pump_stops_at_the_first_chunk_its_destination_failed"),
			|| {
				let dir = tempfile::tempdir().unwrap();
				let path = dir.path().join("dst");
				let made = std::process::Command::new("mkfifo")
					.arg(&path)
					.status()
					.unwrap();
				assert!(made.success(), "mkfifo: {made}");
				let held = fs::OpenOptions::new()
					.read(true)
					.custom_flags(libc::O_NONBLOCK)
					.open(&path)
					.unwrap();
				let mut filler = fs::OpenOptions::new()
					.write(true)
					.custom_flags(libc::O_NONBLOCK)
					.open(&path)
					.unwrap();
				// Full to the byte: page writes, then single bytes.
				for size in [4096, 1] {
					loop {
						match std::io::Write::write(&mut filler, &vec![b'F'; size]) {
							Ok(_) => {},
							Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
							Err(e) => panic!("filling the FIFO: {e}"),
						}
					}
				}
				let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
				let mut dst = End::File(Box::new(crate::sys::StdFile::new(file)));
				// Four chunks' worth and then the stream's end, all there before
				// the pump starts: the source never makes the pump wait, so the
				// settle of the destination's chunk is its only wake.
				let mut src = End::File(Box::new(Preloaded(vec![b'x'; 4 * BUF], 0)));
				let mut chunk = Chunk::new();
				let woken =
					Arc::new(Unparks(std::sync::atomic::AtomicBool::new(false), std::thread::current()));
				let waker = Waker::from(Arc::clone(&woken));
				let mut cx = Context::from_waker(&waker);
				// The first poll hands the first chunk to the destination's
				// writer thread, which waits on the full FIFO, reads the second
				// chunk, and waits on the first one's mark.
				assert!(
					chunk.poll_copy(&mut cx, &mut src, &mut dst).is_pending(),
					"the pump ended with its destination full"
				);
				assert!(
					chunk.mark.as_ref().is_some_and(|mark| !mark.is_done()),
					"the pump does not wait on its first chunk"
				);
				woken.0.store(false, std::sync::atomic::Ordering::SeqCst);
				drop(held);
				let start = std::time::Instant::now();
				let wait_for_wake = |what: &str| {
					while !woken.0.swap(false, std::sync::atomic::Ordering::SeqCst) {
						assert!(
							start.elapsed() < std::time::Duration::from_secs(10),
							"the pump was not woken {what}"
						);
						std::thread::park_timeout(std::time::Duration::from_millis(50));
					}
				};
				wait_for_wake("when its chunk failed");
				while chunk.poll_copy(&mut cx, &mut src, &mut dst).is_pending() {
					wait_for_wake("to take its destination's refusal");
				}
				drop(src);
				drop(filler);
				let failed = crate::sys::CHUNKS_FAILED.load(std::sync::atomic::Ordering::SeqCst);
				assert_eq!(failed, 1, "chunks handed off after the first one failed");
			},
		);
	}

	#[derive(Default)]
	struct Woken(std::sync::atomic::AtomicBool);

	impl Wake for Woken {
		fn wake(self: Arc<Self>) {
			self.0.store(true, std::sync::atomic::Ordering::SeqCst);
		}
	}

	/// Records a wake and unparks the test thread.
	#[cfg(target_os = "linux")]
	struct Unparks(std::sync::atomic::AtomicBool, std::thread::Thread);

	#[cfg(target_os = "linux")]
	impl Wake for Unparks {
		fn wake(self: Arc<Self>) {
			self.0.store(true, std::sync::atomic::Ordering::SeqCst);
			self.1.unpark();
		}
	}

	/// A source whose bytes are all there: every read is ready, and the
	/// stream ends after the last byte.
	#[cfg(target_os = "linux")]
	struct Preloaded(Vec<u8>, usize);

	#[cfg(target_os = "linux")]
	impl File for Preloaded {
		fn poll_read(&mut self, _cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
			let rest = &self.0[self.1..];
			let n = rest.len().min(buf.len());
			buf[..n].copy_from_slice(&rest[..n]);
			self.1 += n;
			Poll::Ready(Ok(n))
		}

		fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
			Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
		}

		fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _pos: std::io::SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		fn kind(&self) -> crate::bash::FileKind {
			crate::bash::FileKind::Pipe
		}

		fn os_handle(&self) -> Option<crate::bash::OsHandle> {
			None
		}

		fn dup(&self) -> io::Result<Box<dyn File>> {
			Err(io::ErrorKind::Unsupported.into())
		}
	}
	// Failure mode: while the feed's pump holds bytes it took from the engine
	// pipe and has not written (the OS pipe had no room), the shell's read of
	// the engine pipe takes the bytes after them, so a reader sees them out of
	// order. The room's thread is refused here, so the pump's write that would
	// wait stays its own until the pump is polled again (as on macOS, and on
	// Linux where no thread can be made): the held bytes outlive an empty
	// OS pipe. Both kinds of feed: on macOS a FIFO and a socket pair.
	#[test]
	fn a_read_through_a_feed_takes_the_bytes_its_pump_holds_before_the_next_ones() {
		for reach in [Reach::Path, Reach::Inherited] {
			read_through_takes_the_held_bytes_first(reach);
		}
	}

	fn read_through_takes_the_held_bytes_first(reach: Reach) {
		// Each 4-byte word is its own index: any byte out of order shows.
		const WORDS: u32 = 80 << 10;
		let (read, write) = FdRef::engine_pipe();
		let feed = Arc::new(Feed::new(read.clone(), reach).expect("a feed"));
		feed.attach();
		let mut cx = Context::from_waker(Waker::noop());
		let bytes: Vec<u8> = (0..WORDS).flat_map(u32::to_be_bytes).collect();
		// The writer: as much as the engine pipe (64 KiB) has room for; it
		// closes once everything is written.
		let mut writer = Some(write);
		let mut put = 0;
		let mut fill = |cx: &mut Context<'_>| {
			while let Some(w) = writer.as_ref() {
				if put == bytes.len() {
					writer = None;
					break;
				}
				match w.poll_write(cx, &bytes[put..]) {
					Poll::Ready(Ok(n)) if n > 0 => put += n,
					Poll::Pending => break,
					other => panic!("engine pipe write: {other:?}"),
				}
			}
		};
		#[cfg(any(target_os = "linux", target_os = "android"))]
		crate::sys::room::no_thread_on_this_thread(true);
		let mut key = WaitKey::default();
		// The pump fills the OS pipe and holds what does not fit.
		for _ in 0..8 {
			fill(&mut cx);
			feed.poll(&cx, &mut key);
		}
		fill(&mut cx);
		assert!(
			!feed.state.lock().chunk.pending().is_empty(),
			"the pump holds bytes the pipe had no room for"
		);
		let mut got = Vec::with_capacity(bytes.len());
		let mut buf = [0u8; 4096];
		let mut idle = 0;
		while got.len() < bytes.len() {
			match read.poll_read(&mut cx, &mut buf) {
				Poll::Ready(Ok(0)) => break,
				Poll::Ready(Ok(n)) => {
					got.extend_from_slice(&buf[..n]);
					idle = 0;
				},
				Poll::Ready(Err(e)) => panic!("read: {e}"),
				Poll::Pending => {
					// What a holder's poll does: move the pump on.
					feed.poll(&cx, &mut key);
					idle += 1;
					assert!(idle < 10_000, "no progress at {} of {} bytes", got.len(), bytes.len());
				},
			}
			fill(&mut cx);
		}
		#[cfg(any(target_os = "linux", target_os = "android"))]
		crate::sys::room::no_thread_on_this_thread(false);
		assert_eq!(got.len(), bytes.len(), "every byte");
		let first_wrong = got
			.chunks(4)
			.zip(0u32..)
			.find(|(w, i)| *w != i.to_be_bytes());
		assert!(first_wrong.is_none(), "out of order at word {:?}", first_wrong.map(|(_, i)| i));
	}

	/// A feed with a drain of a new engine pipe, its children reaching it by
	/// path, attached to its read end: the read end, the write end and the
	/// feed.
	fn fed_engine_pipe() -> (FdRef, FdRef, Arc<Feed>) {
		fed_engine(Reach::Path)
	}

	/// As [`fed_engine_pipe`], the children reaching the feed as `reach` says.
	fn fed_engine(reach: Reach) -> (FdRef, FdRef, Arc<Feed>) {
		let (read, write) = FdRef::engine_pipe();
		let feed = Arc::new(Feed::new(read.clone(), reach).expect("a feed"));
		assert!(feed.reads_through(), "Linux with /proc and macOS give a feed its drain");
		feed.attach();
		(read, write, feed)
	}

	// Failure mode: a zero-length read (`read -t 0`, `zselect`, a zle watch)
	// says "not ready" while the pump holds bytes it took and the OS pipe is
	// empty (its child emptied it before the feed was polled again), where
	// bash's one pipe holds those bytes and answers ready; and with nothing
	// held anywhere it must say "not ready" and wake the reader once bytes
	// come. Both kinds of feed.
	#[test]
	fn a_zero_length_read_is_ready_while_the_pump_holds_bytes() {
		for reach in [Reach::Path, Reach::Inherited] {
			zero_length_read_is_ready_while_bytes_are_held(reach);
		}
	}

	fn zero_length_read_is_ready_while_bytes_are_held(reach: Reach) {
		let (read, write, feed) = fed_engine(reach);
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let mut cx = Context::from_waker(&waker);
		assert!(read.poll_read(&mut cx, &mut []).is_pending(), "nothing anywhere: not ready");
		assert!(matches!(write.poll_write(&mut cx, b"x"), Poll::Ready(Ok(1))));
		assert!(
			woken.0.load(std::sync::atomic::Ordering::SeqCst),
			"a byte in the engine pipe wakes the reader"
		);
		let mut one = [0u8; 1];
		assert!(matches!(read.poll_read(&mut cx, &mut one), Poll::Ready(Ok(1))));
		// The pump fills the OS pipe and holds what does not fit; the room's
		// thread is refused, so the held write stays the pump's own.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		crate::sys::room::no_thread_on_this_thread(true);
		let chunk = vec![b'y'; 16 << 10];
		let mut key = WaitKey::default();
		for _ in 0..16 {
			let _ = write.poll_write(&mut cx, &chunk);
			feed.poll(&cx, &mut key);
		}
		#[cfg(any(target_os = "linux", target_os = "android"))]
		crate::sys::room::no_thread_on_this_thread(false);
		assert!(
			!feed.state.lock().chunk.pending().is_empty(),
			"the pump holds bytes the pipe had no room for"
		);
		// The engine pipe's own bytes are taken past the feed (its writer stays
		// open, so it is empty, not at end of file; a zero-length read of a
		// pipe holding bytes is ready whatever the feed holds), and the
		// children empty the OS pipe: only the pump holds bytes.
		let mut big = vec![0u8; 64 << 10];
		while let Poll::Ready(Ok(n)) = read.poll_read_direct(&mut cx, &mut big) {
			assert!(n > 0, "the engine pipe's writer is open");
		}
		assert!(
			read.poll_read_direct(&mut cx, &mut []).is_pending(),
			"the engine pipe is empty: not ready by itself"
		);
		let drain = feed.drain.as_ref().expect("a drain");
		let mut child = feed.child_end().unwrap();
		let mut emptied = vec![0u8; drain.available()];
		child.read_exact(&mut emptied).unwrap();
		assert_eq!(drain.available(), 0, "the OS pipe is empty");
		assert!(!feed.state.lock().chunk.pending().is_empty(), "the pump still holds bytes");
		assert!(
			matches!(read.poll_read(&mut cx, &mut []), Poll::Ready(Ok(0))),
			"the pump holds bytes: ready"
		);
	}

	// Failure mode: a read that finds the feed empty reads the engine pipe
	// after letting the feed's lock go, so a holder's poll of the pump on
	// another thread (the pi bash tool's extras read on tokio tasks of their
	// own) moves the engine pipe's next bytes into the OS pipe in between, and
	// the read takes the bytes after them. A hook runs such a poll at that
	// point, then more bytes arrive in the engine pipe: the read must still
	// take the first bytes, and every byte must come once, in order.
	#[test]
	fn a_holders_poll_on_another_thread_moves_no_byte_past_a_read_of_the_engine_pipe() {
		const WORDS: u32 = 4 << 10;
		let (read, write, feed) = fed_engine_pipe();
		let mut cx = Context::from_waker(Waker::noop());
		let bytes: Vec<u8> = (0..WORDS).flat_map(u32::to_be_bytes).collect();
		let half = bytes.len() / 2;
		assert!(matches!(write.poll_write(&mut cx, &bytes[..half]), Poll::Ready(Ok(n)) if n == half));
		// The other holder: one poll of the pump on its own thread, when asked.
		let (go, polls) = std::sync::mpsc::channel::<()>();
		let (polled, done) = std::sync::mpsc::channel::<()>();
		let holder = {
			let feed = Arc::clone(&feed);
			std::thread::spawn(move || {
				let cx = Context::from_waker(Waker::noop());
				let mut key = WaitKey::default();
				while polls.recv().is_ok() {
					feed.poll(&cx, &mut key);
					let _ = polled.send(());
				}
			})
		};
		let more = write.clone();
		let rest = bytes[half..].to_vec();
		let mut fired = false;
		crate::bash::BEFORE_DIRECT_READ.with_borrow_mut(|hook| {
			*hook = Some(Box::new(move || {
				if std::mem::replace(&mut fired, true) {
					return;
				}
				go.send(()).unwrap();
				// Done at once where nothing holds the feed's lock; where this
				// read holds it, the poll waits for the read.
				let _ = done.recv_timeout(std::time::Duration::from_secs(2));
				let mut cx = Context::from_waker(Waker::noop());
				assert!(
					matches!(more.poll_write(&mut cx, &rest), Poll::Ready(Ok(n)) if n == rest.len())
				);
			}));
		});
		let mut got = Vec::with_capacity(bytes.len());
		let mut buf = [0u8; 4096];
		let mut key = WaitKey::default();
		let mut idle = 0;
		while got.len() < bytes.len() {
			match read.poll_read(&mut cx, &mut buf) {
				Poll::Ready(Ok(n)) if n > 0 => {
					got.extend_from_slice(&buf[..n]);
					idle = 0;
				},
				Poll::Ready(other) => panic!("read: {other:?}"),
				Poll::Pending => {
					feed.poll(&cx, &mut key);
					idle += 1;
					assert!(idle < 10_000, "no progress at {} of {} bytes", got.len(), bytes.len());
				},
			}
		}
		// Dropping the hook drops `go`: the holder's thread ends.
		crate::bash::BEFORE_DIRECT_READ.with_borrow_mut(|hook| *hook = None);
		holder.join().unwrap();
		let first_wrong = got
			.chunks(4)
			.zip(0u32..)
			.find(|(w, i)| *w != i.to_be_bytes());
		assert!(first_wrong.is_none(), "out of order at word {:?}", first_wrong.map(|(_, i)| i));
	}

	/// Read `want` bytes through `read`, moving `feeds` on whenever the read
	/// waits, as their holders' polls do; fails after 30 s.
	fn read_all(read: &FdRef, feeds: &[&Arc<Feed>], want: usize) -> Vec<u8> {
		let mut cx = Context::from_waker(Waker::noop());
		let mut key = WaitKey::default();
		let mut got = Vec::with_capacity(want);
		let mut buf = [0u8; 4096];
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
		while got.len() < want {
			match read.poll_read(&mut cx, &mut buf) {
				Poll::Ready(Ok(n)) if n > 0 => got.extend_from_slice(&buf[..n]),
				Poll::Ready(other) => panic!("read: {other:?} at {} of {want} bytes", got.len()),
				Poll::Pending => {
					assert!(
						std::time::Instant::now() < deadline,
						"no progress at {} of {want} bytes",
						got.len()
					);
					for feed in feeds {
						feed.poll(&cx, &mut key);
					}
					std::thread::sleep(std::time::Duration::from_millis(1));
				},
			}
		}
		got
	}

	// Failure mode: while the pump's write is in hand (on Linux the room's
	// thread has it and has not run yet) and the OS pipe is empty, a read
	// answers end of file, or a zero-length read takes readiness from the OS
	// pipe alone; one kernel pipe holding those bytes answers "not yet" to
	// the read and "ready" to the zero-length one. The pump's write is held
	// here, so the state stays while the shell reads.
	#[test]
	fn a_read_while_the_pumps_write_is_in_hand_waits_for_it_and_is_ready() {
		let (read, write, feed) = fed_engine_pipe();
		let mut cx = Context::from_waker(Waker::noop());
		let bytes = b"bytes the pump holds\n";
		assert!(matches!(write.poll_write(&mut cx, bytes), Poll::Ready(Ok(n)) if n == bytes.len()));
		feed
			.state
			.lock()
			.pipe
			.as_mut()
			.expect("the pump's end")
			.hold_writes(true);
		let mut key = WaitKey::default();
		feed.poll(&cx, &mut key);
		assert_eq!(feed.state.lock().chunk.pending(), bytes, "the pump holds the bytes");
		assert_eq!(feed.drain.as_ref().expect("a drain").available(), 0, "the OS pipe is empty");
		assert!(
			read.poll_read_direct(&mut cx, &mut []).is_pending(),
			"the engine pipe is empty, its writer open"
		);
		assert!(
			matches!(read.poll_read(&mut cx, &mut []), Poll::Ready(Ok(0))),
			"the pump holds bytes: ready"
		);
		let mut buf = [0u8; 64];
		assert!(
			read.poll_read(&mut cx, &mut buf).is_pending(),
			"not end of file: the pump's bytes come"
		);
		feed
			.state
			.lock()
			.pipe
			.as_mut()
			.expect("the pump's end")
			.hold_writes(false);
		assert_eq!(read_all(&read, &[&feed], bytes.len()), bytes, "the pump's bytes, once");
	}

	// Failure mode: a read asks only the pipe's first feed. When another fd
	// object of the pipe (a `/dev/fd/N` copy handed to another external) has
	// a feed of its own holding the next bytes, the read takes the engine
	// pipe's bytes after them.
	#[test]
	fn a_read_asks_every_feed_of_the_pipe() {
		const WORDS: u32 = 1024;
		let (read, write) = FdRef::engine_pipe();
		let first = Arc::new(Feed::new(read.clone(), Reach::Path).expect("a feed"));
		let second = Arc::new(Feed::new(read.clone(), Reach::Path).expect("a feed"));
		assert!(first.reads_through() && second.reads_through(), "both have a drain");
		for feed in [&first, &second] {
			feed.attach();
		}
		let mut cx = Context::from_waker(Waker::noop());
		let bytes: Vec<u8> = (0..WORDS).flat_map(u32::to_be_bytes).collect();
		let half = bytes.len() / 2;
		assert!(matches!(write.poll_write(&mut cx, &bytes[..half]), Poll::Ready(Ok(n)) if n == half));
		// The second feed's pump takes the first half into its OS pipe.
		second.poll(&cx, &mut WaitKey::default());
		assert_eq!(
			second.drain.as_ref().expect("a drain").available(),
			half,
			"the second feed holds the first half"
		);
		assert!(matches!(write.poll_write(&mut cx, &bytes[half..]), Poll::Ready(Ok(n)) if n == half));
		let got = read_all(&read, &[&first, &second], bytes.len());
		let first_wrong = got
			.chunks(4)
			.zip(0u32..)
			.find(|(w, i)| *w != i.to_be_bytes());
		assert!(first_wrong.is_none(), "out of order at word {:?}", first_wrong.map(|(_, i)| i));
	}

	// Failure mode (macOS): the pump closes its write end, the FIFO's only
	// writer, while the FIFO holds bytes; a child reads them, and a read of
	// the shell's that then finds the FIFO empty takes back the end of file
	// XNU gave the child (`fifo_read`), which waits for ever. The pump keeps
	// its end open until the children have read the FIFO empty, polled again
	// by a timer; a poll of a timer already due registered no wake and left
	// the end open with nothing to poll the pump again. Here the pump is
	// polled only when it woke its holder (a lost wake fails the test), and
	// the child is in its next read, blocked, when the pump closes: that read
	// must end with the end of file. One reader of the FIFO: each close gives
	// the end of file to the first blocked reader that returns, which takes
	// it back (`fifo_read`), so a second one waits for the feed's next kick
	// ([`Feed::kick`]), if one is left.
	#[cfg(target_os = "macos")]
	#[test]
	fn the_feed_closes_its_fifo_only_once_the_children_emptied_it() {
		use std::{
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		let (read, write, feed) = fed_engine_pipe();
		// Only the pump is polled with the counting waker.
		let mut noop = Context::from_waker(Waker::noop());
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let cx = Context::from_waker(&waker);
		assert!(matches!(write.poll_write(&mut noop, b"abc"), Poll::Ready(Ok(3))));
		// The engine pipe's end of file.
		drop(write);
		let mut key = WaitKey::default();
		feed.poll(&cx, &mut key);
		assert_eq!(feed.drain.as_ref().expect("a drain").available(), 3, "the FIFO holds the bytes");
		assert!(feed.state.lock().pipe.is_some(), "the pump closed the FIFO while it held bytes");
		// The child reads the bytes, then reads again, which blocks: the FIFO
		// is empty and our write end open.
		let mut child = feed.child_end().expect("the child's end");
		let (tx, rx) = std::sync::mpsc::channel();
		std::thread::spawn(move || {
			let mut got = Vec::new();
			let mut buf = [0u8; 8];
			let end = loop {
				match child.read(&mut buf) {
					Ok(0) => break Ok(got),
					Ok(n) => got.extend_from_slice(&buf[..n]),
					Err(e) => break Err(e),
				}
			};
			let _ = tx.send(end);
		});
		let deadline = Instant::now() + Duration::from_secs(10);
		while feed.drain.as_ref().expect("a drain").available() > 0 {
			assert!(Instant::now() < deadline, "the child never read the bytes");
			std::thread::sleep(Duration::from_millis(1));
		}
		// Time for the child to block in its next read; then the pump goes on
		// only as its timer wakes it.
		std::thread::sleep(Duration::from_millis(50));
		while feed.state.lock().pipe.is_some() {
			while !woken.0.swap(false, Ordering::SeqCst) {
				assert!(Instant::now() < deadline, "no wake came: the pump's end stays open");
				std::thread::sleep(Duration::from_millis(1));
			}
			feed.poll(&cx, &mut key);
		}
		let got = rx
			.recv_timeout(Duration::from_secs(10))
			.expect("the child's blocked read ended");
		assert_eq!(
			got.expect("the child's reads"),
			b"abc",
			"the child reads the bytes, then its end of file"
		);
		assert!(
			matches!(read.poll_read(&mut noop, &mut [0u8; 8]), Poll::Ready(Ok(0))),
			"the shell reads the object's end of file"
		);
	}

	// Failure mode (macOS): the replacement timer of a feed whose FIFO still
	// holds bytes is due at once when it cannot be armed or watched (a
	// `kqueue` refused for want of descriptors), and registers no wake. The
	// feed looked again at once, in a loop under its lock: with a reader that
	// never drains, the poll never returned. A timer due at once now wakes the
	// feed's holder itself, and the poll returns. Bounded: the poll runs on a
	// thread of its own and must return within 10 s.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_feed_whose_timer_cannot_be_armed_returns_and_wakes_its_holder() {
		use std::{
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		let (_read, write, feed) = fed_engine_pipe();
		let mut noop = Context::from_waker(Waker::noop());
		assert!(matches!(write.poll_write(&mut noop, b"abc"), Poll::Ready(Ok(3))));
		// The engine pipe's end of file; no child reads the FIFO.
		drop(write);
		let woken = Arc::new(Woken::default());
		let (tx, rx) = std::sync::mpsc::channel();
		let polled = Arc::clone(&feed);
		let wake = Arc::clone(&woken);
		std::thread::spawn(move || {
			os::fail_arming(true);
			let waker = Waker::from(wake);
			let cx = Context::from_waker(&waker);
			polled.poll(&cx, &mut WaitKey::default());
			let _ = tx.send(());
		});
		rx.recv_timeout(Duration::from_secs(10))
			.expect("the poll returned: a timer due at once spun the feed under its lock");
		assert_eq!(feed.drain.as_ref().expect("a drain").available(), 3, "the FIFO holds the bytes");
		assert!(feed.state.lock().pipe.is_some(), "the pump closed the FIFO while it held bytes");
		let deadline = Instant::now() + Duration::from_secs(10);
		while !woken.0.load(Ordering::SeqCst) {
			assert!(Instant::now() < deadline, "no wake came: nothing polls the pump again");
			std::thread::sleep(Duration::from_millis(1));
		}
	}

	// Failure mode (macOS): a child asleep in its read of the FIFO misses the
	// end of file our close brings (XNU's `soreceive` can drop the socket's
	// lock between its look for the end of file and its sleep, see [`Feed`])
	// and then sleeps for ever, with no writer left to wake it. That window
	// cannot be hit at will; here the child misses its end of file another
	// way XNU allows. It is stopped (`SIGSTOP`) while asleep in its read; the
	// close marks the end of file and wakes it, but it does not run; a read
	// through the drain, which finds the FIFO empty with no writer, returns
	// that end of file and takes the mark back (`fifo_read`,
	// `bsd/miscfs/fifofs/fifo_vnops.c` 342-366 in xnu-12377.121.6); then it
	// is continued. Mostly it starts its read again and gets the end of file
	// from `fifo_read` at once, as the FIFO has no writer (342-358); now and
	// then it goes back to sleep instead, and only a kick wakes it: with the
	// kicks planted out, ten such rounds all passed in 5 of 20 runs (platform
	// checks run 50220019856), about one round in eight failing. So the test
	// runs 40 rounds (all passing so with a chance of about 1 in 200), each
	// with a feed and a `cat` of its own, and each `cat` must exit at its end
	// of file within 10 s, having written the one byte it was given.
	//
	// Asleep in its read of the FIFO, shown so: one byte goes through the
	// pump, the FIFO and `cat`, and comes back on `cat`'s output. `cat`
	// (`raw_cat`) reads and writes in a loop, with nothing else that waits, so
	// once the byte is back its next wait is its read of the FIFO; it is
	// asleep there once `ps` reads it as sleeping (`S`) in two looks 5 ms
	// apart (a thread still in its write, or between the two calls, runs).
	//
	// The drain's read waits for that end of file: a copy of our write end
	// keeps the FIFO's writer until it is closed, and a process that another
	// test of this process forks (Bazel runs a crate's tests in one process)
	// holds one until its exec. A single read said `WouldBlock` then, and the
	// test failed (made so on purpose, 40 of 40 times: platform checks run
	// 52645188895). Round 1 always meets such a copy. This thread closes it,
	// once a read has met it, so that close is over before the next read.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_child_that_missed_its_end_of_file_gets_it_from_the_next_kick() {
		use std::{
			process::{Command, Stdio},
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		/// The child, killed and reaped however the test ends.
		struct Reaped(std::process::Child);
		impl Drop for Reaped {
			fn drop(&mut self) {
				let _ = self.0.kill();
				let _ = self.0.wait();
			}
		}
		for round in 1..=40 {
			let (_read, write, feed) = fed_engine_pipe();
			let woken = Arc::new(Woken::default());
			let waker = Waker::from(Arc::clone(&woken));
			let cx = Context::from_waker(&waker);
			let mut key = WaitKey::default();
			let mut child = Reaped(
				Command::new("/bin/cat")
					.stdin(feed.child_end().expect("the child's end"))
					.stdout(Stdio::piped())
					.spawn()
					.expect("start /bin/cat"),
			);
			let pid = libc::pid_t::try_from(child.0.id()).expect("a pid");
			// `cat`'s output, read to its end on a thread of its own.
			let (out_tx, out_rx) = std::sync::mpsc::channel::<Vec<u8>>();
			let mut out = child.0.stdout.take().expect("cat's output");
			std::thread::spawn(move || {
				let mut buf = [0u8; 64];
				while let Ok(n @ 1..) = io::Read::read(&mut out, &mut buf) {
					if out_tx.send(buf[..n].to_vec()).is_err() {
						break;
					}
				}
			});
			let state = || {
				Command::new("ps")
					.args(["-o", "stat=", "-p", &pid.to_string()])
					.output()
					.map_or_default(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
			};
			let deadline = Instant::now() + Duration::from_secs(10);
			let wait_state = |letter: char| {
				while !state().starts_with(letter) {
					assert!(
						Instant::now() < deadline,
						"round {round}: the child never reached state {letter}"
					);
					std::thread::sleep(Duration::from_millis(5));
				}
			};
			let mut noop = Context::from_waker(Waker::noop());
			assert!(matches!(write.poll_write(&mut noop, b"x"), Poll::Ready(Ok(1))));
			let echoed = loop {
				feed.poll(&cx, &mut key);
				if let Ok(bytes) = out_rx.recv_timeout(Duration::from_millis(5)) {
					break bytes;
				}
				assert!(Instant::now() < deadline, "round {round}: cat never wrote the byte back");
			};
			assert_eq!(echoed, b"x", "round {round}: what cat wrote back");
			loop {
				wait_state('S');
				std::thread::sleep(Duration::from_millis(5));
				if state().starts_with('S') {
					break;
				}
			}
			// SAFETY: kill takes integer ids; the test's own child.
			assert_eq!(unsafe { libc::kill(pid, libc::SIGSTOP) }, 0, "stop the child");
			wait_state('T');
			// The engine pipe's end of file: the pump closes its write end, the
			// FIFO's only writer. No kick before the child runs again: the
			// pump is not polled until then.
			// Round 1: a copy of that write end is still open when the pump
			// closes it.
			let mut copy = (round == 1).then(|| {
				let st = feed.state.lock();
				let pipe = st.pipe.as_ref().expect("the pump's write end");
				pipe.copy().expect("a copy of the write end")
			});
			drop(write);
			feed.poll(&cx, &mut key);
			assert!(feed.state.lock().pipe.is_none(), "the pump closed its write end");
			let drain = feed.drain.as_ref().expect("a drain");
			// The end of file comes once the last copy is closed: read until
			// then. The deadline only names a hang.
			let hang = Instant::now() + Duration::from_secs(30);
			let took = loop {
				match drain.read_raw(&mut [0u8; 1]) {
					Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
						assert!(
							Instant::now() < hang,
							"round {round}: a copy of the write end stayed open for 30 s"
						);
						drop(copy.take());
						std::thread::sleep(Duration::from_millis(1));
					},
					read => break read.expect("a read through the drain"),
				}
			};
			assert!(copy.is_none(), "no end of file while a copy of the write end is open");
			assert_eq!(took, 0, "the drain's read took the end of file");
			// The child's 10 s start here, not before that wait.
			let deadline = Instant::now() + Duration::from_secs(10);
			// SAFETY: as above.
			assert_eq!(unsafe { libc::kill(pid, libc::SIGCONT) }, 0, "continue the child");
			let status = loop {
				if let Some(status) = child.0.try_wait().expect("look at the child") {
					break status;
				}
				assert!(
					Instant::now() < deadline,
					"round {round}: the child still waits for its end of file"
				);
				if woken.0.swap(false, Ordering::SeqCst) {
					feed.poll(&cx, &mut key);
				}
				std::thread::sleep(Duration::from_millis(1));
			};
			assert!(status.success(), "round {round}: cat ended at its end of file: {status}");
			let rest: Vec<u8> = out_rx.try_iter().flatten().collect();
			assert!(rest.is_empty(), "round {round}: cat wrote more than its byte: {rest:?}");
		}
	}

	/// macOS: close a feed's write end (its engine pipe ends with the FIFO
	/// empty), then poll the feed each time it wakes its holder until its
	/// kicks end or `bound` passes; how long that took.
	#[cfg(target_os = "macos")]
	fn kicks_after_the_close(
		bound: std::time::Duration,
	) -> (Arc<Feed>, Arc<Woken>, std::time::Duration) {
		use std::{
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		let (_read, write, feed) = fed_engine_pipe();
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let cx = Context::from_waker(&waker);
		let mut key = WaitKey::default();
		drop(write);
		let closed = Instant::now();
		feed.poll(&cx, &mut key);
		assert!(feed.state.lock().pipe.is_none(), "the pump closed its write end");
		while feed.state.lock().kick.is_some() && closed.elapsed() < bound {
			if woken.0.swap(false, Ordering::SeqCst) {
				feed.poll(&cx, &mut key);
			}
			std::thread::sleep(Duration::from_millis(1));
		}
		(feed, woken, closed.elapsed())
	}

	// Failure mode (macOS): a thread that polls a kick's timer later than
	// the timer's deadline found it ready, as one that cannot be armed is,
	// and ended the kicks after the first; a reader that missed its end of
	// file after that was never woken. The thread here runs 20 ms late
	// between arming each next timer and polling it (`KICK_LATE`), later
	// than the 2 to 16 ms waits: every kick of the schedule must still come.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_thread_that_runs_late_still_makes_every_kick() {
		use std::time::Duration;
		KICK_LATE.set(Some(Duration::from_millis(20)));
		let (feed, _, took) = kicks_after_the_close(Duration::from_secs(15));
		KICK_LATE.set(None);
		assert_eq!(
			feed.state.lock().kicked,
			KICKS,
			"the kicks the feed made in {took:?} (their delays add up to 2.047 s)"
		);
	}

	// Failure mode (macOS): the feed kicked its FIFO every second for as
	// long as it lived, so a long-running child whose input had ended kept
	// waking the shell, and each kick took its end-of-file mark away for a
	// moment. The kicks must end after their schedule: all of them, not
	// before their delays (each from the kick before it) add up to 2.047 s
	// after the close (no wait cut short), and no wake of the holder in the
	// 1.5 s after the last.
	#[cfg(target_os = "macos")]
	#[test]
	fn the_kicks_end_after_their_schedule() {
		use std::{sync::atomic::Ordering, time::Duration};
		let (feed, woken, took) = kicks_after_the_close(Duration::from_secs(15));
		assert!(feed.state.lock().kick.is_none(), "the kicks never ended: {took:?} after the close");
		assert_eq!(feed.state.lock().kicked, KICKS, "the kicks the feed made");
		assert!(took >= Duration::from_millis(2047), "the schedule ended at {took:?}");
		woken.0.store(false, Ordering::SeqCst);
		std::thread::sleep(Duration::from_millis(1500));
		assert!(
			!woken.0.load(Ordering::SeqCst),
			"the feed still woke its holder after its last kick"
		);
	}

	// Failure mode (macOS): a timer whose arm failed after its deadline had
	// passed returned the arm's error, and the feed, taking that for a timer
	// that cannot be armed, ended its kicks with one due. The arm here takes
	// 200 ms and fails (`arming_takes`, `fail_arming`), on a timer due in
	// 50 ms: it must read as due. And the control: one that fails long before
	// its deadline (10 s) is the arm's error.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_timer_whose_arm_fails_after_its_deadline_reads_as_due() {
		use std::time::Duration;
		let cx = Context::from_waker(Waker::noop());
		let mut late = os::Timer::after(Duration::from_millis(50));
		os::fail_arming(true);
		os::arming_takes(Duration::from_millis(200));
		let got = late.poll_due(&cx);
		os::arming_takes(Duration::ZERO);
		let mut early = os::Timer::after(Duration::from_secs(10));
		let control = early.poll_due(&cx);
		os::fail_arming(false);
		assert!(matches!(got, Poll::Ready(Ok(()))), "an arm that failed after the deadline: {got:?}");
		assert!(
			matches!(control, Poll::Ready(Err(_))),
			"an arm that failed before the deadline: {control:?}"
		);
	}

	// Failure mode (macOS): a socket pair feed's drain shares its open file
	// description with the children's end, which stays blocking for them, so
	// a plain read through it waits for bytes, with the feed's lock held,
	// where the shell asked for what is there now. Each read must be a
	// `recv` that does not wait: with the writer open and nothing queued it
	// says `WouldBlock` at once (bounded at 10 s on a thread of its own), and
	// it takes what is queued. The children's end stays blocking, and the
	// feed makes no kick.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_socket_feeds_drain_never_waits_on_the_childrens_blocking_end() {
		use std::{os::fd::AsRawFd as _, time::Duration};
		let (_read, write, feed) = fed_engine(Reach::Inherited);
		let drain = Arc::clone(feed.drain.as_ref().expect("a drain"));
		assert!(!drain.kicks(), "a socket pair needs no kick");
		// SAFETY: F_GETFL only reads the flags of a descriptor the feed owns.
		let flags = unsafe { libc::fcntl(feed.read.as_raw_fd(), libc::F_GETFL) };
		assert_eq!(flags & libc::O_NONBLOCK, 0, "the children's end stays blocking");
		let (tx, rx) = std::sync::mpsc::channel();
		let empty = Arc::clone(&drain);
		std::thread::spawn(move || {
			let _ = tx.send(empty.read_raw(&mut [0u8; 16]).map_err(|e| e.kind()));
		});
		let got = rx
			.recv_timeout(Duration::from_secs(10))
			.expect("a drain read of an empty socket returned");
		assert_eq!(got, Err(io::ErrorKind::WouldBlock), "nothing queued, the writer open");
		let cx = Context::from_waker(Waker::noop());
		let mut noop = Context::from_waker(Waker::noop());
		assert!(matches!(write.poll_write(&mut noop, b"abc"), Poll::Ready(Ok(3))));
		feed.poll(&cx, &mut WaitKey::default());
		assert_eq!(drain.available(), 3, "the socket holds the bytes");
		let mut buf = [0u8; 16];
		assert_eq!(
			drain
				.read_now(&mut buf)
				.expect("a read of the queued bytes"),
			3
		);
		assert_eq!(&buf[..3], b"abc");
	}

	// Failure mode (macOS): the feed's drop empties a socket pair through the
	// drain before its close; a read that says `WouldBlock` while bytes are
	// still queued (a child's read raced it) ended the emptying, and the bytes
	// went with the socket instead of back to the engine pipe. Here the first
	// three reads say `WouldBlock` (`os::recv_would_block`) with 3 bytes
	// queued: they must all come back, then the engine pipe's next ones.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_socket_feed_gives_back_its_bytes_when_a_read_says_wouldblock_with_bytes_queued() {
		let (read, write, feed) = fed_engine(Reach::Inherited);
		let cx = Context::from_waker(Waker::noop());
		let mut noop = Context::from_waker(Waker::noop());
		assert!(matches!(write.poll_write(&mut noop, b"abc"), Poll::Ready(Ok(3))));
		feed.poll(&cx, &mut WaitKey::default());
		assert_eq!(
			feed.drain.as_ref().expect("a drain").available(),
			3,
			"the socket holds the bytes"
		);
		os::recv_would_block(3);
		drop(feed);
		os::recv_would_block(0);
		assert!(matches!(write.poll_write(&mut noop, b"def"), Poll::Ready(Ok(3))));
		let mut got = Vec::new();
		let mut buf = [0u8; 16];
		while got.len() < 6 {
			match read.poll_read(&mut noop, &mut buf) {
				Poll::Ready(Ok(n)) if n > 0 => got.extend_from_slice(&buf[..n]),
				other => panic!("after {got:?}: {other:?}"),
			}
		}
		assert_eq!(got, b"abcdef", "the queued bytes came back first");
	}

	/// macOS: `want` read through the engine pipe's read end `read`, whose
	/// feed comes first.
	#[cfg(target_os = "macos")]
	fn read_through(read: &FdRef, want: usize) -> Vec<u8> {
		let mut noop = Context::from_waker(Waker::noop());
		let mut got = Vec::new();
		let mut buf = [0u8; 16];
		while got.len() < want {
			match read.poll_read(&mut noop, &mut buf) {
				Poll::Ready(Ok(n)) if n > 0 => got.extend_from_slice(&buf[..n]),
				other => panic!("after {got:?}: {other:?}"),
			}
		}
		got
	}

	/// macOS: a feed reached as `reach` whose socket or FIFO holds `abc`,
	/// the engine pipe's next bytes `def` still in the engine pipe.
	#[cfg(target_os = "macos")]
	fn fed_abc_then_def(reach: Reach) -> (FdRef, FdRef, Arc<Feed>) {
		let (read, write, feed) = fed_engine(reach);
		let cx = Context::from_waker(Waker::noop());
		let mut noop = Context::from_waker(Waker::noop());
		assert!(matches!(write.poll_write(&mut noop, b"abc"), Poll::Ready(Ok(3))));
		feed.poll(&cx, &mut WaitKey::default());
		assert_eq!(feed.drain.as_ref().expect("a drain").available(), 3, "the pipe holds abc");
		assert!(matches!(write.poll_write(&mut noop, b"def"), Poll::Ready(Ok(3))));
		(read, write, feed)
	}

	// Failure mode (macOS): the shell's own read of an engine object whose
	// socket pair feed holds bytes says `WouldBlock` while a child holds the
	// socket's receive lock to copy bytes out (`sblock` does not wait under
	// `MSG_DONTWAIT`), and the read, taking that for an empty feed, returns
	// the engine pipe's later bytes first. Here the first three reads say
	// `WouldBlock` (`os::recv_would_block`) with `abc` queued and `def` in the
	// engine pipe: the read must give `abc`, then `def`.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_read_through_a_socket_feed_takes_its_queued_bytes_before_the_next_ones() {
		let (read, _write, _feed) = fed_abc_then_def(Reach::Inherited);
		os::recv_would_block(3);
		let got = read_through(&read, 6);
		os::recv_would_block(0);
		assert_eq!(got, b"abcdef", "the queued bytes came first");
	}

	// Failure mode (macOS): at the feed's drop, a socket pair whose reads kept
	// saying `WouldBlock` with bytes queued past a fixed count of retries was
	// given up on, and the queued bytes closed with it. Here 80 reads say
	// `WouldBlock`: more than a read's 16 at once, so the drop reads the busy
	// socket again at 1 ms intervals, a hold well inside its 1 s wait (with 200
	// and round 11's spins, 5 of 20 runs on the macOS runner passed the wait,
	// platform checks run 50363678801). The bytes must come back, then the
	// engine pipe's next.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_socket_feeds_drop_waits_out_a_lock_held_past_its_spins() {
		let (read, _write, feed) = fed_abc_then_def(Reach::Inherited);
		os::recv_would_block(80);
		drop(feed);
		os::recv_would_block(0);
		assert_eq!(read_through(&read, 6), b"abcdef", "the queued bytes came back first");
	}

	/// macOS: poll `read` with `cx` each time `woken` is set, until `until`
	/// says so or `bound` passes; every such read must stay pending. How many
	/// wakes came.
	#[cfg(target_os = "macos")]
	fn wakes_while_pending(
		read: &FdRef,
		cx: &mut Context<'_>,
		woken: &Woken,
		bound: std::time::Duration,
		until: &mut dyn FnMut() -> bool,
	) -> u32 {
		use std::{sync::atomic::Ordering, time::Instant};
		let mut buf = [0u8; 16];
		let mut wakes = 0;
		let deadline = Instant::now() + bound;
		while !until() && Instant::now() < deadline {
			if woken.0.swap(false, Ordering::SeqCst) {
				wakes += 1;
				let got = read.poll_read(cx, &mut buf).map_ok(|n| buf[..n].to_vec());
				assert!(got.is_pending(), "a read while the socket stays busy, wake {wakes}: {got:?}");
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
		wakes
	}

	// Failure mode (macOS): a live read of a socket pair whose bytes a child's
	// read keeps locked took the socket for empty after a fixed wait and gave
	// the engine pipe's later bytes first (`def` before `abc`), or stopped
	// waking its reader. Here every read says `WouldBlock` with `abc` queued
	// and `def` in the engine pipe for 1.5 s, past round 11's 1 s cutoff: the
	// first read must say pending within 500 ms, and every read the timer's
	// wakes bring must stay pending. Then the hold ends: the next wake must
	// come within 1 s and its read give `abc`, then `def`.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_live_read_of_a_busy_socket_feed_waits_and_takes_the_queued_bytes_first() {
		use std::{
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		let (read, _write, _feed) = fed_abc_then_def(Reach::Inherited);
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let mut cx = Context::from_waker(&waker);
		let mut buf = [0u8; 16];
		os::recv_would_block(u32::MAX);
		let started = Instant::now();
		let first = read
			.poll_read(&mut cx, &mut buf)
			.map_ok(|n| buf[..n].to_vec());
		let took = started.elapsed();
		let held = Instant::now();
		let wakes = wakes_while_pending(&read, &mut cx, &woken, Duration::from_secs(3), &mut || {
			held.elapsed() >= Duration::from_millis(1500)
		});
		os::recv_would_block(0);
		assert!(first.is_pending(), "the first read of the busy socket: {first:?}");
		assert!(took < Duration::from_millis(500), "the first read held its thread {took:?}");
		assert!(wakes >= 5, "the timer woke the waiting read {wakes} times in 1.5 s");
		let released = Instant::now();
		while !woken.0.swap(false, Ordering::SeqCst) {
			assert!(released.elapsed() < Duration::from_secs(1), "no wake after the hold ended");
			std::thread::sleep(Duration::from_millis(1));
		}
		let got = read
			.poll_read(&mut cx, &mut buf)
			.map_ok(|n| buf[..n].to_vec());
		assert!(
			matches!(&got, Poll::Ready(Ok(bytes)) if bytes == b"abc"),
			"the wake-driven read after the hold: {got:?}"
		);
		assert_eq!(read_through(&read, 3), b"def", "then the engine pipe's bytes");
	}

	// Failure mode (macOS): two readers of one busy socket pair feed (a feed's
	// descriptor can be read by independent callers) shared one timer whose
	// wake was the last reader's, so the first was never woken. Here two
	// reads with distinct wakers find the socket busy: the timer must wake
	// both, within 1 s.
	#[cfg(target_os = "macos")]
	#[test]
	fn every_reader_waiting_for_a_busy_socket_feed_is_woken() {
		use std::{
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		let (read, _write, _feed) = fed_abc_then_def(Reach::Inherited);
		let (a, b) = (Arc::new(Woken::default()), Arc::new(Woken::default()));
		let (wa, wb) = (Waker::from(Arc::clone(&a)), Waker::from(Arc::clone(&b)));
		let mut buf = [0u8; 16];
		os::recv_would_block(u32::MAX);
		let ra = read
			.poll_read(&mut Context::from_waker(&wa), &mut buf)
			.is_pending();
		let rb = read
			.poll_read(&mut Context::from_waker(&wb), &mut buf)
			.is_pending();
		let started = Instant::now();
		while !(a.0.load(Ordering::SeqCst) && b.0.load(Ordering::SeqCst))
			&& started.elapsed() < Duration::from_secs(1)
		{
			std::thread::sleep(Duration::from_millis(1));
		}
		os::recv_would_block(0);
		assert!(ra && rb, "both reads of the busy socket were pending");
		assert!(a.0.load(Ordering::SeqCst), "the first reader was woken");
		assert!(b.0.load(Ordering::SeqCst), "the second reader was woken");
	}

	// Failure mode (macOS): a read waiting for a busy socket pair was not woken
	// when the feed was dropped (its last external ended, the engine pipe
	// holding only a weak reference): the drop took the bytes back to the
	// engine pipe but cancelled the timer the reader was waiting on. Here the
	// read waits until its wait has grown to 64 ms, then the hold ends and the
	// feed is dropped at once: the reader must be woken by the drop, and its
	// next read give `abc`, then `def`.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_read_waiting_for_a_busy_socket_feed_is_woken_when_the_feed_is_dropped() {
		use std::{sync::atomic::Ordering, time::Duration};
		let (read, _write, feed) = fed_abc_then_def(Reach::Inherited);
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let mut cx = Context::from_waker(&waker);
		let mut buf = [0u8; 16];
		os::recv_would_block(u32::MAX);
		assert!(read.poll_read(&mut cx, &mut buf).is_pending(), "the read of the busy socket");
		let grown = || {
			feed
				.state
				.lock()
				.busy
				.as_ref()
				.is_some_and(|b| b.every >= BUSY_MOST)
		};
		let mut grown = grown;
		wakes_while_pending(&read, &mut cx, &woken, Duration::from_secs(3), &mut grown);
		assert!(grown(), "the wait grew to 64 ms");
		woken.0.store(false, Ordering::SeqCst);
		os::recv_would_block(0);
		drop(feed);
		assert!(woken.0.load(Ordering::SeqCst), "the drop woke the waiting reader");
		assert_eq!(read_through(&read, 6), b"abcdef", "the bytes came back first");
	}

	// Failure mode (macOS): a read given up while it waited for a busy socket
	// pair (a `read -t` that timed out) left the wait's doubled period, so the
	// next read of a busy socket first waited up to 64 ms. Here a read waits
	// until its wait has grown to 8 ms or more and is then given up; 1.2 s on
	// (past the 1 s after which a wait no reader came back to is given up), a
	// new read finds the socket busy: its wait must start again at 1 ms.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_new_wait_for_a_busy_socket_feed_after_a_given_up_one_starts_at_1_ms() {
		use std::time::Duration;
		let (read, _write, feed) = fed_abc_then_def(Reach::Inherited);
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let mut cx = Context::from_waker(&waker);
		let mut buf = [0u8; 16];
		BUSY_RESET.set(None);
		os::recv_would_block(u32::MAX);
		assert!(read.poll_read(&mut cx, &mut buf).is_pending(), "the read of the busy socket");
		let every = || feed.state.lock().busy.as_ref().map(|b| b.every);
		let mut grown = || every().is_some_and(|e| e >= Duration::from_millis(8));
		wakes_while_pending(&read, &mut cx, &woken, Duration::from_secs(3), &mut grown);
		assert!(every().is_some_and(|e| e >= Duration::from_millis(8)), "the wait grew");
		assert_eq!(BUSY_RESET.get(), None, "no reset while the read kept coming back");
		std::thread::sleep(Duration::from_millis(1200));
		let other = Waker::from(Arc::new(Woken::default()));
		let got = read
			.poll_read(&mut Context::from_waker(&other), &mut buf)
			.is_pending();
		os::recv_would_block(0);
		assert!(got, "the new read of the busy socket");
		// The period the reset started, read at the reset, before its timer
		// was polled: how soon that timer is polled cannot change it.
		assert_eq!(BUSY_RESET.get(), Some(BUSY_FIRST), "the new wait's first period");
	}

	// Failure mode (macOS): a read that found the busy wait's timer due (it
	// came after the deadline, before the timer's own wake) armed the next
	// timer without waking the other waiting readers, whose wake was then put
	// off a period; reads that kept coming so could keep them asleep. Here the
	// timers are armed but never watched (`os::timers_unwatched`), so every
	// deadline is found only by a read: reader A waits, reader B reads every
	// millisecond for 600 ms, and A, which reads again each time it is woken,
	// must be woken at least 4 times.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_read_that_finds_the_busy_timer_due_wakes_the_other_waiting_readers() {
		use std::{
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		let (read, _write, _feed) = fed_abc_then_def(Reach::Inherited);
		let (a, b) = (Arc::new(Woken::default()), Arc::new(Woken::default()));
		let (wa, wb) = (Waker::from(Arc::clone(&a)), Waker::from(Arc::clone(&b)));
		let mut buf = [0u8; 16];
		os::recv_would_block(u32::MAX);
		os::timers_unwatched(true);
		let first = read
			.poll_read(&mut Context::from_waker(&wa), &mut buf)
			.is_pending();
		let mut wakes = 0;
		let mut all_pending = first;
		let started = Instant::now();
		while started.elapsed() < Duration::from_millis(600) {
			all_pending &= read
				.poll_read(&mut Context::from_waker(&wb), &mut buf)
				.is_pending();
			if a.0.swap(false, Ordering::SeqCst) {
				wakes += 1;
				all_pending &= read
					.poll_read(&mut Context::from_waker(&wa), &mut buf)
					.is_pending();
			}
			std::thread::sleep(Duration::from_millis(1));
		}
		os::timers_unwatched(false);
		os::recv_would_block(0);
		assert!(all_pending, "every read of the busy socket was pending");
		assert!(wakes >= 4, "the waiting reader was woken {wakes} times in 600 ms");
	}

	// Failure mode (macOS): while a feed was being dropped, a reader of its
	// engine pipe read the pipe's later bytes (or its end of file) before the
	// bytes the drop was giving back from the feed's socket: once the feed's
	// last strong reference is gone the pipe no longer reads through it, and
	// the drop can wait up to 1 s on a busy socket. Here the socket holds
	// `abc`, the engine pipe `def` and then end of file; the drop's first 320
	// reads (20 rounds of 16) find the socket busy (`os::recv_would_block`);
	// a second thread reads the pipe from the drop's start, every millisecond
	// and on every wake. It must read `abc`, `def`, then end of file.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_read_while_the_feed_is_dropped_takes_the_bytes_it_gives_back_first() {
		use std::{
			sync::atomic::{AtomicBool, Ordering},
			time::{Duration, Instant},
		};
		let (read, write, feed) = fed_abc_then_def(Reach::Inherited);
		drop(write);
		let dropping = Arc::new(AtomicBool::new(false));
		let polled = Arc::new(AtomicBool::new(false));
		let reader = {
			let (dropping, polled) = (Arc::clone(&dropping), Arc::clone(&polled));
			std::thread::spawn(move || {
				let woken = Arc::new(Woken::default());
				let waker = Waker::from(Arc::clone(&woken));
				let mut cx = Context::from_waker(&waker);
				let mut buf = [0u8; 16];
				let deadline = Instant::now() + Duration::from_secs(10);
				while !dropping.load(Ordering::SeqCst) {
					assert!(Instant::now() < deadline, "the drop never began");
					std::thread::sleep(Duration::from_millis(1));
				}
				let mut got = Vec::new();
				let mut polls = 0u32;
				loop {
					assert!(Instant::now() < deadline, "after {got:?}: no end of file");
					polls += 1;
					match read.poll_read(&mut cx, &mut buf) {
						Poll::Ready(Ok(0)) => return (got, polls),
						Poll::Ready(Ok(n)) => got.extend_from_slice(&buf[..n]),
						Poll::Ready(Err(e)) => panic!("after {got:?}: {e}"),
						Poll::Pending => {},
					}
					polled.store(true, Ordering::SeqCst);
					// Every millisecond, and at once on a wake.
					let next = Instant::now() + Duration::from_millis(1);
					while Instant::now() < next && !woken.0.swap(false, Ordering::SeqCst) {
						std::thread::yield_now();
					}
				}
			})
		};
		let hook = (Arc::clone(&dropping), Arc::clone(&polled));
		FEED_DROP_HOOK.set(Some(Box::new(move || {
			hook.0.store(true, Ordering::SeqCst);
			// The reader has read at least once while the feed is dropped.
			let until = Instant::now() + Duration::from_secs(5);
			while !hook.1.load(Ordering::SeqCst) && Instant::now() < until {
				std::thread::sleep(Duration::from_millis(1));
			}
		})));
		os::recv_would_block(16 * 20);
		drop(feed);
		os::recv_would_block(0);
		FEED_DROP_HOOK.set(None);
		let (got, polls) = reader.join().expect("the reader");
		assert!(polls > 1, "the reader read during the drop");
		assert_eq!(got, b"abcdef", "the bytes given back came first, then end of file");
	}

	// The fallback (macOS): where the busy wait's timer cannot be armed, the
	// waiting read is woken at once rather than left with no wake.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_read_waiting_for_a_busy_socket_feed_without_a_timer_is_woken_at_once() {
		use std::sync::atomic::Ordering;
		let (read, _write, _feed) = fed_abc_then_def(Reach::Inherited);
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let mut buf = [0u8; 16];
		os::recv_would_block(u32::MAX);
		os::fail_arming(true);
		let got = read
			.poll_read(&mut Context::from_waker(&waker), &mut buf)
			.is_pending();
		os::fail_arming(false);
		os::recv_would_block(0);
		assert!(got, "the read of the busy socket");
		assert!(woken.0.load(Ordering::SeqCst), "the reader was woken at once");
	}

	// Failure mode (macOS): a live read of a busy socket pair waited on the
	// polling thread with the feed's lock held, so another holder's poll of
	// the pump waited as long. Here the read finds the socket busy (every read
	// says `WouldBlock` with bytes queued) while another thread, 50 ms on,
	// polls the feed: that poll must end within 500 ms, as must the read.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_read_waiting_for_a_busy_socket_feed_holds_no_lock() {
		use std::time::{Duration, Instant};
		let (read, _write, feed) = fed_abc_then_def(Reach::Inherited);
		let other = Arc::clone(&feed);
		let poller = std::thread::spawn(move || {
			std::thread::sleep(Duration::from_millis(50));
			let started = Instant::now();
			other.poll(&Context::from_waker(Waker::noop()), &mut WaitKey::default());
			started.elapsed()
		});
		let mut noop = Context::from_waker(Waker::noop());
		let mut buf = [0u8; 16];
		os::recv_would_block(u32::MAX);
		let started = Instant::now();
		let got = read
			.poll_read(&mut noop, &mut buf)
			.map_ok(|n| buf[..n].to_vec());
		let took = started.elapsed();
		os::recv_would_block(0);
		let polled = poller.join().expect("the other holder's poll");
		assert!(got.is_pending(), "the read of the busy socket: {got:?}");
		assert!(took < Duration::from_millis(500), "the read took {took:?}");
		assert!(polled < Duration::from_millis(500), "the other holder's poll waited {polled:?}");
	}

	// A known limit, pinned (macOS): bytes a busy socket pair still holds
	// when the feed is dropped, after the drop's 1 s wait, stay with the
	// children that share the socket; they do not come back to the engine
	// object. Here every read says `WouldBlock` with `abc` queued: the drop
	// waits about 1 s (not under 900 ms, not over 5 s), the engine pipe then
	// gives `def` alone, and a child's end gives `abc` and end of file.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_socket_feeds_drop_leaves_bytes_held_past_its_wait_to_the_children() {
		use std::{
			io::Read as _,
			time::{Duration, Instant},
		};
		let (read, _write, feed) = fed_abc_then_def(Reach::Inherited);
		let mut child = feed.child_end().expect("the child's end");
		os::recv_would_block(u32::MAX);
		let started = Instant::now();
		drop(feed);
		let took = started.elapsed();
		os::recv_would_block(0);
		assert!(
			took >= Duration::from_millis(900) && took < Duration::from_secs(5),
			"the drop waited {took:?}"
		);
		assert_eq!(read_through(&read, 3), b"def", "the engine pipe's own bytes");
		let mut kept = Vec::new();
		child.read_to_end(&mut kept).expect("the child's end");
		assert_eq!(kept, b"abc", "the queued bytes stayed with the children");
	}

	/// macOS: run `/bin/sh -c script` with `stdin` and its stderr on its
	/// stdout, while `feed` is polled each time it wakes its holder; its
	/// output. Bounded: 10 s, then killed.
	#[cfg(target_os = "macos")]
	fn sh_on_feed(feed: &Feed, stdin: fs::File, script: &str) -> String {
		use std::{
			io::Read as _,
			process::{Command, Stdio},
			sync::atomic::Ordering,
			time::{Duration, Instant},
		};
		let woken = Arc::new(Woken::default());
		let waker = Waker::from(Arc::clone(&woken));
		let cx = Context::from_waker(&waker);
		let mut key = WaitKey::default();
		let mut child = Command::new("/bin/sh")
			.args(["-c", &format!("exec 2>&1; {script}")])
			.stdin(stdin)
			.stdout(Stdio::piped())
			.spawn()
			.expect("start sh");
		let deadline = Instant::now() + Duration::from_secs(10);
		loop {
			if child.try_wait().expect("look at sh").is_some() {
				break;
			}
			if Instant::now() >= deadline {
				let _ = child.kill();
				let _ = child.wait();
				panic!("sh still running 10 s on: {script}");
			}
			if woken.0.swap(false, Ordering::SeqCst) {
				feed.poll(&cx, &mut key);
			}
			std::thread::sleep(Duration::from_millis(1));
		}
		let mut out = String::new();
		child
			.stdout
			.take()
			.expect("sh's output")
			.read_to_string(&mut out)
			.expect("read sh's output");
		out
	}

	// A known limit, pinned (macOS): an inherited feed is a socket pair, and
	// XNU takes a socket's read permission away once it has ended with nothing
	// queued (`soo_stat`, `bsd/kern/sys_socket.c` 373-392 in xnu-12377.121.6),
	// which an open of `/dev/fd/N` checks. So a child that reopens such a feed
	// by path, as `/dev/stdin`, `/dev/fd/0` or a duplicate of fd 0, gets
	// "Permission denied", where bash's pipe gives an empty read. While bytes
	// are queued the reopen works and reads them (the control).
	#[cfg(target_os = "macos")]
	#[test]
	fn an_inherited_feed_that_ended_empty_cannot_be_reopened_by_path() {
		let (_read, write, ended) = fed_engine(Reach::Inherited);
		drop(write);
		ended.poll(&Context::from_waker(Waker::noop()), &mut WaitKey::default());
		assert!(ended.state.lock().pipe.is_none(), "the pump closed its write end");
		let out = sh_on_feed(
			&ended,
			ended.child_end().expect("the child's end"),
			"cat /dev/stdin; echo \"stdin=$?\"; head -c 4 /dev/fd/0; echo \"fd0=$?\"; exec 3<&0; cat \
			 /dev/fd/3; echo \"dup=$?\"",
		);
		assert_eq!(out.matches("Permission denied").count(), 3, "{out}");
		for status in ["stdin=0", "fd0=0", "dup=0"] {
			assert!(!out.contains(status), "{status}: {out}");
		}
		let (_read, write, queued) = fed_engine(Reach::Inherited);
		let mut noop = Context::from_waker(Waker::noop());
		assert!(matches!(write.poll_write(&mut noop, b"abc"), Poll::Ready(Ok(3))));
		drop(write);
		queued.poll(&Context::from_waker(Waker::noop()), &mut WaitKey::default());
		let out = sh_on_feed(
			&queued,
			queued.child_end().expect("the child's end"),
			"head -c 3 /dev/stdin; echo \" stdin=$?\"",
		);
		assert_eq!(out.trim(), "abc stdin=0", "the reopen with bytes queued");
	}

	// Failure mode: two tasks read one fed pipe while the pump's write is in
	// hand and the OS pipe is empty, so both wait on the feed's drain. If the
	// drain keeps one readiness registration, the second task's replaces the
	// first's, and when the pump's bytes land in the pipe only the second
	// task is woken: the first waits until something else wakes it, and
	// where nothing does (an extra reading on a tokio task of its own beside
	// the shell), never. Every task that waits on the drain must be woken
	// once the pipe holds bytes.
	#[test]
	fn every_task_waiting_on_a_feed_is_woken_when_its_bytes_come() {
		let (read, write, feed) = fed_engine_pipe();
		let mut cx = Context::from_waker(Waker::noop());
		let bytes = b"bytes for two readers\n";
		assert!(matches!(write.poll_write(&mut cx, bytes), Poll::Ready(Ok(n)) if n == bytes.len()));
		feed
			.state
			.lock()
			.pipe
			.as_mut()
			.expect("the pump's end")
			.hold_writes(true);
		let mut key = WaitKey::default();
		feed.poll(&cx, &mut key);
		assert_eq!(feed.state.lock().chunk.pending(), bytes, "the pump holds the bytes");
		assert_eq!(feed.drain.as_ref().expect("a drain").available(), 0, "the OS pipe is empty");
		let first = Arc::new(Woken::default());
		let second = Arc::new(Woken::default());
		let mut buf = [0u8; 64];
		for reader in [&first, &second] {
			let waker = Waker::from(Arc::clone(reader));
			let mut rcx = Context::from_waker(&waker);
			assert!(
				read.poll_read(&mut rcx, &mut buf).is_pending(),
				"the pump's bytes are not in the pipe yet"
			);
		}
		feed
			.state
			.lock()
			.pipe
			.as_mut()
			.expect("the pump's end")
			.hold_writes(false);
		feed.poll(&cx, &mut key);
		let woke = |w: &Woken| w.0.load(std::sync::atomic::Ordering::SeqCst);
		// A wake that never comes hangs here until the runner's time bound.
		while !woke(&second) {
			std::thread::sleep(std::time::Duration::from_millis(5));
		}
		while !woke(&first) {
			std::thread::sleep(std::time::Duration::from_millis(5));
		}
		assert_eq!(
			feed.drain.as_ref().expect("a drain").available(),
			bytes.len(),
			"the pump's bytes are in the pipe"
		);
		assert_eq!(read_all(&read, &[&feed], bytes.len()), bytes, "the pump's bytes, once");
	}

	// Failure mode: the drain's one readiness registration fires once and is
	// then forgotten by the readiness thread. A wait that comes after it
	// fired must register again; if it keeps the fired registration (or
	// registers only when it holds none), the next bytes wake nobody.
	#[test]
	fn a_wait_after_the_drains_registration_fired_is_woken_too() {
		let (read, write, feed) = fed_engine_pipe();
		let mut cx = Context::from_waker(Waker::noop());
		let mut key = WaitKey::default();
		let mut buf = [0u8; 64];
		let hold = |on: bool| {
			feed
				.state
				.lock()
				.pipe
				.as_mut()
				.expect("the pump's end")
				.hold_writes(on);
		};
		for round in 0..2u8 {
			let bytes = [b'a' + round; 8];
			assert!(matches!(write.poll_write(&mut cx, &bytes), Poll::Ready(Ok(8))));
			hold(true);
			feed.poll(&cx, &mut key);
			assert_eq!(
				feed.state.lock().chunk.pending(),
				&bytes[..],
				"round {round}: the pump holds the bytes"
			);
			let woken = Arc::new(Woken::default());
			let waker = Waker::from(Arc::clone(&woken));
			let mut rcx = Context::from_waker(&waker);
			assert!(
				read.poll_read(&mut rcx, &mut buf).is_pending(),
				"round {round}: nothing in the pipe yet"
			);
			hold(false);
			feed.poll(&cx, &mut key);
			// A wake that never comes hangs here until the runner's time bound.
			while !woken.0.load(std::sync::atomic::Ordering::SeqCst) {
				std::thread::sleep(std::time::Duration::from_millis(5));
			}
			assert_eq!(
				read_all(&read, &[&feed], bytes.len()),
				bytes.to_vec(),
				"round {round}: the bytes, once"
			);
		}
	}
}
