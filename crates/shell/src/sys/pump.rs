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
//!   a feed advances it when polled. The shell's own reads of the object, by a
//!   builtin running at the same time, come through its feeds first
//!   ([`ReadAhead`]), taking the bytes the pump already moved in order; bytes
//!   in a feed nobody consumed go back to the engine object when its last
//!   external is done (see [`Feed`]).
//! - **Duplex** (Unix, extra fds whose direction the spec does not say): one
//!   end of a socket pair, pumped both ways.

pub(super) mod orphan;
pub(crate) mod os;

use std::{
	fs,
	future::Future,
	io,
	pin::Pin,
	sync::Arc,
	task::{Context, Poll, Wake, Waker},
	time::{Duration, Instant},
};

use parking_lot::Mutex;

use self::os::OsPipe;
#[cfg(unix)]
use crate::bash::ProcEvent;
use crate::{
	bash::{ExitStatus, FdRef, File, Mark, ReadAhead, ReadOn},
	sys::{WaitKey, lifecycle::Tracker},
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
			Self::Fd(f) => f.poll_read(cx, buf),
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
/// How long a seek waits for its turn at a shared input before it fails.
const SEEK_LIMIT: Duration = Duration::from_secs(5);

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

	/// Nothing read, as at first.
	const fn clear(&mut self) {
		self.start = 0;
		self.end = 0;
		self.eof = false;
	}

	/// Move the first pending bytes into `buf`; how many.
	fn take(&mut self, buf: &mut [u8]) -> usize {
		let n = buf.len().min(self.end - self.start);
		buf[..n].copy_from_slice(&self.pending()[..n]);
		self.start += n;
		n
	}

	/// Put `bytes` ahead of the pending ones.
	fn put_back(&mut self, mut bytes: Vec<u8>) {
		bytes.extend_from_slice(self.pending());
		self.start = 0;
		self.end = bytes.len();
		// Reads go into the whole buffer.
		bytes.resize(self.end.max(BUF), 0);
		self.buf = bytes.into_boxed_slice();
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
		self.poll_copy_writes(cx, src, dst, usize::MAX)
	}

	/// [`Self::poll_copy`], stopping after `writes` writes: `dst` wakes the
	/// task once it took the last.
	fn poll_copy_writes(
		&mut self,
		cx: &mut Context<'_>,
		src: &mut impl PollIo,
		dst: &mut impl PollIo,
		mut writes: usize,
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
					writes -= 1;
					if writes == 0 {
						return Poll::Pending;
					}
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
	/// Shared input feeds the child holds: kept open while this lives and
	/// advanced by every poll.
	feeds:      Vec<Arc<Feed>>,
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
		Self { tasks, feeds, orphan_key: WaitKey::default() }
	}

	/// Whether nothing of the engine's objects is left to move here, once
	/// each feed had one more turn: no pump runs, and each feed wrote all
	/// its object gives ([`Feed::settled`]). The children's pipes then hold
	/// the rest, and another process of the shell may go on with the
	/// external ([`keep_fed`]).
	#[cfg(unix)]
	pub fn settle(&self) -> bool {
		if !self.tasks.is_empty() {
			return false;
		}
		let cx = Context::from_waker(Waker::noop());
		self.feeds.iter().all(|feed| {
			feed.poll(&cx);
			feed.settled()
		})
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
		for feed in &self.feeds {
			feed.poll(cx);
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

/// One engine fd object bridged into one OS pipe for every external it is
/// handed to: the child's end of the pipe, which children get duplicates of,
/// and the pump filling it from the engine object.
///
/// The `ExtProc` of every external holding a duplicate keeps the `Feed`
/// alive and advances its pump when polled; the feed wakes every holder
/// that polled it, so whichever runs next moves the bytes.
///
/// The pump fills the pipe before anyone reads it, and most externals never
/// read what they merely inherit (`gen | diff - <(sort f)`, `gen | while read
/// x; do convert "$x" & done`), while the shell itself goes on reading the
/// object. So the shell's reads and seeks come here ([`ReadAhead`]). They first
/// recall what no child read yet ([`os::Channel::recall`]): it is the head of
/// the stream, before what the pump took but has not written and before the
/// engine object. The shell takes what it wants of it, and the pump writes the
/// rest again. Every byte goes to whoever reads first, in order, as with
/// bash's one kernel pipe.
///
/// When the last holder is dropped, the drop recalls the same way, on the
/// dropping thread and without waiting for any task, and puts all of it in
/// front of the object's unread data ([`FdRef::end_read_ahead`]). `f(){ date;
/// cat "$1"; }; f <(echo x)` and `exec 4< <(echo x); /bin/echo; read v <&4`
/// then see `x`. (A grandchild still holding the read end may race the recall
/// for bytes, as two readers of one pipe do.)
///
/// On macOS the end of the input may reach only some of the children that wait
/// for it ([`os::Channel::end_again`]). So the feed repeats it for as long as
/// it has holders ([`Ended`]), and after its close until no process holds the
/// pipe open for reading, for at most 2 s (`os::imp::kicks`); a process that
/// ends, such as obash after a signal it caught, waits up to a quarter of a
/// second for those ([`os::settle_kicks`]), then they end with it. A repeat
/// may serve no child, and a child still asleep in the pipe once they have
/// stopped is not served: one that every repeat missed, or that began its
/// read just as the last one came. And a process that reads on and on past
/// the end can take the repeats from one that waits. The shell reads the pipe
/// only while a write end is open ([`os::Channel::close`]), so it never takes
/// the end itself.
pub struct Feed(Arc<Bridge>);

/// What a [`Feed`] shares with the engine object it is fed from.
struct Bridge {
	/// Engine object it is fed from (identity for sharing).
	fd:     FdRef,
	/// The pump. Holders poll it, and the shell reads, under the lock, which
	/// is never held across a `Pending`. Taken before the engine object's own.
	state:  Mutex<FeedState>,
	/// The wakers of the holders and of the shell's readers, woken through
	/// `waker`, the one the engine object and the OS side get. An object may
	/// keep only its latest waker, so nobody gives it another.
	wakers: Arc<Wakers>,
	waker:  Waker,
}

/// The pump of a [`Feed`].
struct FeedState {
	/// Our write end, the pipe's only one; `None` once the pump ended (the
	/// children read end of file).
	pipe:    Option<OsPipe>,
	/// The pipe ended, and the end is to be repeated.
	ended:   Option<Ended>,
	/// The children's end, and the way back out of the pipe.
	channel: os::Channel,
	/// Bytes taken from the engine object that are not in the pipe.
	chunk:   Chunk,
	/// The pump ran since the pipe was last recalled empty.
	filled:  bool,
	/// What no child read is back in the engine object.
	over:    bool,
}

/// The next repeat of a pipe's end of file.
struct Ended {
	since: Instant,
	due:   Instant,
	timer: os::Timer,
}

impl Ended {
	/// The next repeat for a pipe that ended at `since`. Each may serve one
	/// child only, and nothing tells whether another still waits. So they are
	/// frequent at first, for many children, and rare later, for a child that
	/// lives on.
	fn next(since: Instant) -> Self {
		let wait = (since.elapsed() / 8).clamp(Duration::from_millis(1), Duration::from_secs(1));
		Self { since, due: Instant::now() + wait, timer: os::Timer::after(wait) }
	}

	/// Whether the repeat is due; else the waker of `cx` is woken when it is.
	/// A timer that cannot be set is ready early and wakes nobody. With no
	/// descriptor left for one, this waits a little itself and asks for the
	/// next poll, which tries again.
	fn poll_due(&mut self, cx: &Context<'_>) -> bool {
		if self.timer.poll(cx).is_pending() {
			return false;
		}
		let due = self.due <= Instant::now();
		if !due {
			std::thread::sleep(Duration::from_millis(1));
			cx.waker().wake_by_ref();
		}
		due
	}
}

/// The engine side of a feed's pump: the object past the feed itself.
struct Held<'a>(&'a FdRef);

impl PollIo for Held<'_> {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.0.poll_held(cx, buf)
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.0.poll_flush(cx)
	}

	fn poll_write_marked(
		&mut self,
		cx: &mut Context<'_>,
		buf: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		self.0.poll_write_marked(cx, buf)
	}

	fn poll_settle_marked(&mut self, cx: &mut Context<'_>, marks: &[Mark]) -> Poll<io::Result<()>> {
		self.0.poll_settle_marked(cx, marks)
	}

	fn poll_settle(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.0.poll_settle(cx)
	}
}

/// Wakers of the tasks a feed serves: waking it wakes them all once.
#[derive(Default)]
struct Wakers(Mutex<Vec<Waker>>);

impl Wakers {
	fn add(&self, waker: &Waker) {
		let mut wakers = self.0.lock();
		if !wakers.iter().any(|w| w.will_wake(waker)) {
			wakers.push(waker.clone());
		}
	}

	/// Take them all (to wake or drop outside the lock).
	fn take(&self) -> Vec<Waker> {
		std::mem::take(&mut *self.0.lock())
	}
}

impl Wake for Wakers {
	fn wake(self: Arc<Self>) {
		self.wake_by_ref();
	}

	fn wake_by_ref(self: &Arc<Self>) {
		for w in self.take() {
			w.wake();
		}
	}
}

/// Set once another process of the shell goes on with this one's work
/// ([`keep_fed`]).
static KEPT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Another process of the shell goes on with the externals this one fed:
/// each feed then ends without taking back what the children did not
/// read, which is theirs in the pipe. A handoff takes an external on only
/// once its feeds settled ([`Pumps::settle`]).
#[cfg(unix)]
pub fn keep_fed() {
	KEPT.store(true, std::sync::atomic::Ordering::SeqCst);
}

impl Feed {
	/// A feed of a new OS pipe, filled from `fd`.
	pub fn new(fd: FdRef) -> io::Result<Self> {
		os::Channel::new().map(|channel| Self::over(fd, channel))
	}

	fn over(fd: FdRef, (pipe, channel): (OsPipe, os::Channel)) -> Self {
		let wakers = Arc::new(Wakers::default());
		let waker = Waker::from(Arc::clone(&wakers));
		let bridge = Arc::new(Bridge {
			fd,
			state: Mutex::new(FeedState {
				pipe: Some(pipe),
				ended: None,
				channel,
				chunk: Chunk::new(),
				filled: false,
				over: false,
			}),
			wakers,
			waker,
		});
		let host: Arc<dyn ReadAhead> = Arc::clone(&bridge) as _;
		bridge.fd.read_ahead(host);
		Self(bridge)
	}

	/// Whether this feed is filled from the engine object `fd`.
	pub fn feeds(&self, fd: &FdRef) -> bool {
		self.0.fd.same(fd) && !self.0.state.lock().over
	}

	/// Whether the pump ended with nothing in hand: every byte of the object
	/// is in the pipe, with the end of file after them, and no recall is
	/// asked for nor any repeat of the end due ([`Ended`]).
	#[cfg(unix)]
	fn settled(&self) -> bool {
		let st = self.0.state.lock();
		!st.over
			&& st.pipe.is_none()
			&& st.ended.is_none()
			&& st.chunk.pending().is_empty()
			&& !st.channel.owes()
	}

	/// A duplicate of the child's end for one more child fd; `None` once the
	/// feed has ended, as another feed of the object may read it ahead by
	/// then: the caller chooses again ([`Self::feeds`]). Asked under the lock
	/// the end takes, so no child gets the end of a feed that ended.
	pub fn child_end(&self) -> io::Result<Option<fs::File>> {
		let st = self.0.state.lock();
		if st.over {
			return Ok(None);
		}
		st.channel.child_end().map(Some)
	}

	/// Advance the pump; `cx`'s task is woken when it can go on.
	fn poll(&self, cx: &Context<'_>) {
		let Bridge { fd, state, wakers, waker } = &*self.0;
		wakers.add(cx.waker());
		state.lock().pump(fd, waker);
	}
}

impl Drop for Feed {
	fn drop(&mut self) {
		self.0.end();
	}
}

impl FeedState {
	/// Move what can be moved from `fd` into the pipe; `waker` is woken when
	/// more can.
	fn pump(&mut self, fd: &FdRef, waker: &Waker) {
		if self.over {
			return;
		}
		while self.channel.owes() && !self.channel.behind() {
			if self.poll_recall(waker).is_ready() {
				// The shell asked for it, so it goes first; this was woken to
				// write what it leaves.
				return;
			}
		}
		let Self { pipe, ended, channel, chunk, filled, .. } = self;
		if let Some(p) = pipe {
			*filled = true;
			let mut cx = Context::from_waker(waker);
			let writes = if channel.owes() {
				// The shell's read is behind a child's and gets what the child
				// leaves of the next write. So one write at a time, once the
				// last is read, and what reads returned before goes first.
				if p.poll_flush(&cx).is_pending() {
					return;
				}
				chunk.put_back(channel.returned());
				1
			} else {
				usize::MAX
			};
			if chunk
				.poll_copy_writes(&mut cx, &mut Held(fd), p, writes)
				.is_ready()
			{
				// End of the engine object (flushed): the children read end of
				// file. A refused write cannot happen while we hold the read end;
				// any other failure keeps the unwritten bytes for the drop.
				*pipe = None;
				*ended = channel.end_again().then(|| Ended::next(Instant::now()));
			}
		}
		if self.pipe.is_none() {
			self.end_again(waker);
		}
	}

	/// Repeat the end of the pipe when that is due; `waker` is woken when it
	/// is due next.
	fn end_again(&mut self, waker: &Waker) {
		let Some(ended) = &mut self.ended else {
			return;
		};
		let cx = Context::from_waker(waker);
		if ended.poll_due(&cx) {
			self.channel.end_again();
			*ended = Ended::next(ended.since);
			if ended.poll_due(&cx) {
				waker.wake_by_ref();
			}
		}
	}

	/// Empty the pipe into the chunk, so the chunk starts at the head of the
	/// stream. Pending while a child is ahead of the shell in the pipe
	/// ([`os::Channel::recall`]).
	fn poll_recall(&mut self, waker: &Waker) -> Poll<()> {
		if self.filled {
			if self.pipe.is_none() {
				// Before the pipe is empty, or a child reads end of file there.
				// The pump closes it again once all is written.
				self.pipe = self.channel.writer();
			}
			let recalled = self
				.channel
				.recall(self.pipe.as_mut(), self.chunk.pending(), waker);
			let (unread, made) = std::task::ready!(recalled);
			self.filled = false;
			// A write of these was in hand: they are in `unread`.
			self.chunk.start += made;
			if !unread.is_empty() {
				self.chunk.put_back(unread);
			}
			// The children get what the shell leaves.
			waker.wake_by_ref();
		}
		Poll::Ready(())
	}
}

impl ReadAhead for Bridge {
	fn poll_read(
		&self,
		cx: &mut Context<'_>,
		buf: &mut [u8],
		rest: &mut ReadOn<'_>,
	) -> Poll<io::Result<usize>> {
		let mut st = self.state.lock();
		if st.over {
			// Another feed may read the object ahead by now, which `rest` sees.
			drop(st);
			return rest(cx, buf);
		}
		// Linux: a write the pump's end has in hand (its room's thread) lands
		// in the pipe behind what the pipe holds, and a child may take its
		// bytes as they land. A recall now would read the pipe while they land
		// and put what it took back behind them. So the shell reads the head
		// of the stream from the pipe, as a child does, and only what it asks
		// for. An empty `buf` asks whether there is input: the write brings
		// some.
		#[cfg(any(target_os = "linux", target_os = "android"))]
		if st.pipe.as_ref().is_some_and(OsPipe::write_in_hand) {
			self.wakers.add(cx.waker());
			if buf.is_empty() {
				return Poll::Ready(Ok(0));
			}
			// The room's thread wakes the feed's waker once its write is made,
			// and the pipe's readiness once it holds bytes.
			if let Some(read) = st
				.channel
				.poll_read_head(&Context::from_waker(&self.waker), buf)
			{
				return read;
			}
		}
		let recalled = st.poll_recall(&self.waker);
		self.wakers.add(cx.waker());
		std::task::ready!(recalled);
		if !st.chunk.pending().is_empty() {
			// An empty `buf` asks whether there is input, which stays.
			return Poll::Ready(Ok(st.chunk.take(buf)));
		}
		// Still locked: the pump must not take these first.
		rest(&mut Context::from_waker(&self.waker), buf)
	}

	fn seek(&self, pos: io::SeekFrom) -> io::Result<u64> {
		let mut st = self.state.lock();
		if st.over {
			drop(st);
			return self.fd.seek(pos);
		}
		// An object that cannot seek says so here, before anything moved.
		let held = self.fd.seek_held(io::SeekFrom::Current(0))?;
		// Behind a child, the shell's turn comes with more input or its end. An
		// object that can seek has those at hand, unless its storage hangs.
		let start = Instant::now();
		while st.poll_recall(&self.waker).is_pending() {
			if start.elapsed() > SEEK_LIMIT {
				return Err(io::ErrorKind::TimedOut.into());
			}
			if st.channel.behind() {
				st.pump(&self.fd, &self.waker);
			}
		}
		// The offset the shell and the children share.
		let at = held.saturating_sub(st.chunk.pending().len() as u64);
		let at = if pos == io::SeekFrom::Current(0) {
			Ok(at)
		} else {
			st.chunk.clear();
			self
				.fd
				.seek_held(io::SeekFrom::Start(at))
				.and_then(|_| self.fd.seek_held(pos))
		};
		drop(st);
		// The pump may have a pipe to fill again, and a virtual file drops the
		// read others wait for.
		self.waker.wake_by_ref();
		at
	}

	fn end(&self) {
		let mut st = self.state.lock();
		if std::mem::replace(&mut st.over, true) {
			return;
		}
		let FeedState { pipe, channel, chunk, .. } = &mut *st;
		// Another process goes on with the children ([`keep_fed`]): what
		// they did not read stays in the pipe for them.
		let back = if KEPT.load(std::sync::atomic::Ordering::SeqCst) {
			drop(pipe.take());
			Vec::new()
		} else {
			channel.close(pipe.take(), chunk.pending())
		};
		// An object that cannot take them back loses them.
		let _ = self
			.fd
			.end_read_ahead(std::ptr::from_ref(self).cast(), &back);
		drop(st);
		// As after a seek.
		self.waker.wake_by_ref();
	}
}

#[cfg(test)]
mod feed_tests {
	use std::{io::Read, thread};

	use super::*;
	use crate::bash::mem::MemBuf;

	/// `len` bytes that tell their place in the stream apart.
	fn stream(len: usize) -> Arc<[u8]> {
		(0..len).map(|i| (i % 251) as u8).collect()
	}

	/// What one read of `fd` by the shell gets, while the externals sharing it
	/// drive `feed`, if any still do.
	fn shell_read(feed: Option<&Feed>, fd: &FdRef, len: usize) -> Vec<u8> {
		let mut buf = vec![0; len];
		let start = Instant::now();
		loop {
			match fd.poll_read(&mut Context::from_waker(Waker::noop()), &mut buf) {
				Poll::Ready(Ok(n)) => return buf[..n].to_vec(),
				// Its turn in the pipe has not come.
				Poll::Pending => {
					assert!(start.elapsed() < Duration::from_secs(10), "the shell is never served");
					if let Some(feed) = feed {
						feed.poll(&Context::from_waker(Waker::noop()));
					}
					thread::yield_now();
				},
				Poll::Ready(Err(e)) => panic!("{e}"),
			}
		}
	}

	/// What a child reads through its end of `feed`: `len` bytes, or fewer at
	/// end of file. The pump runs meanwhile, as it does while a child waits.
	fn child_read(feed: &Feed, mut child: &fs::File, len: usize) -> Vec<u8> {
		thread::scope(|scope| {
			let child = scope.spawn(move || {
				let mut got = vec![0; len];
				let mut n = 0;
				while n < len {
					match child.read(&mut got[n..]).unwrap() {
						0 => break,
						read => n += read,
					}
				}
				got.truncate(n);
				got
			});
			let start = Instant::now();
			while !child.is_finished() {
				if start.elapsed() > Duration::from_secs(10) {
					// Ends the child's read, or the scope waits for it.
					feed.0.end();
					let got = child.join().unwrap().len();
					panic!("the child is never served: {got} of {len} bytes");
				}
				feed.poll(&Context::from_waker(Waker::noop()));
				thread::yield_now();
			}
			child.join().unwrap()
		})
	}

	/// A shell and a child that share an object read one stream: whoever reads
	/// next gets the next bytes, wherever the pump has got to with them. When
	/// the shell asks for its offset, or moves it, the child reads on from
	/// there, also once the pump had closed the pipe at the end of the object.
	/// What nobody read is there again once the external is done.
	#[test]
	fn the_shell_and_a_child_read_one_stream() {
		// More than the OS pipe and the pump hold together.
		let data = stream(300_000);
		for channel in channels() {
			let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
			let feed = Feed::over(fd.clone(), channel);
			let child = feed
				.child_end()
				.unwrap()
				.expect("a feed that has not ended");
			let offset = || fd.seek(io::SeekFrom::Current(0)).unwrap() as usize;

			let mut got = child_read(&feed, &child, 3000);
			got.extend(shell_read(Some(&feed), &fd, 5000));
			assert_eq!(offset(), got.len());
			got.extend(child_read(&feed, &child, 1000));
			// Through the OS pipe and the pump, then past them.
			while got.len() < 200_000 {
				got.extend(shell_read(Some(&feed), &fd, 7919));
			}
			// A reader that took too much gives it back.
			feed.poll(&Context::from_waker(Waker::noop()));
			let read = shell_read(Some(&feed), &fd, 1000);
			got.extend(&read[..10]);
			fd.seek(io::SeekFrom::Current(10 - read.len() as i64))
				.unwrap();
			got.extend(child_read(&feed, &child, 1000));
			assert_eq!(offset(), got.len());
			assert!(got[..] == data[..got.len()], "{} bytes", got.len());

			// The pump reaches the end, and the shell goes back from there.
			fd.seek(io::SeekFrom::End(-3000)).unwrap();
			feed.poll(&Context::from_waker(Waker::noop()));
			assert!(shell_read(Some(&feed), &fd, 100)[..] == data[297_000..297_100]);
			assert!(child_read(&feed, &child, 400)[..] == data[297_100..297_500]);
			let read = shell_read(Some(&feed), &fd, 3000);
			assert!(read[..] == data[297_500..]);
			fd.seek(io::SeekFrom::Start(298_000)).unwrap();
			assert!(child_read(&feed, &child, 500)[..] == data[298_000..298_500]);
			drop(feed);
			assert!(shell_read(None, &fd, 3000)[..] == data[298_500..]);
		}
	}

	/// The pipes a feed may meet here: the usual one, on Linux a tiny one, on
	/// Unix the FIFO that systems without `/proc` get, and on Windows one whose
	/// recalls outlast the wait for them.
	fn channels() -> Vec<(OsPipe, os::Channel)> {
		#[cfg_attr(not(windows), allow(unused_mut, reason = "only Windows changes it"))]
		let (pipe, mut odd) = os::Channel::new().unwrap();
		#[cfg(target_os = "linux")]
		{
			use std::os::fd::AsRawFd;

			let child = odd.child_end().unwrap();
			// SAFETY: resizes the pipe of an open descriptor.
			assert!(unsafe { libc::fcntl(child.as_raw_fd(), libc::F_SETPIPE_SZ, 4096) } > 0);
		}
		#[cfg(windows)]
		{
			odd.stall = Duration::from_millis(10);
		}
		vec![
			os::Channel::new().unwrap(),
			(pipe, odd),
			#[cfg(unix)]
			os::Channel::fifo(&std::env::temp_dir()).unwrap(),
		]
	}

	/// Whether `part` is what is left of `whole` without some of its bytes.
	fn in_order(part: &[u8], whole: &[u8]) -> bool {
		let mut whole = whole.iter();
		part.iter().all(|b| whole.any(|w| w == b))
	}

	/// A child that reads as fast as it can while the shell does too: each byte
	/// goes to exactly one of them, and each gets its own in order.
	#[test]
	fn a_shell_and_a_child_racing_for_input_lose_and_repeat_nothing() {
		// Pseudo-random, so a byte lost and another repeated do not cancel out.
		let mut x = 1u32;
		let data: Arc<[u8]> = std::iter::repeat_with(|| {
			x ^= x << 13;
			x ^= x >> 17;
			x ^= x << 5;
			x as u8
		})
		.take(2 << 20)
		.collect();
		for channel in channels()
			.into_iter()
			.take(if cfg!(windows) { 1 } else { 3 })
		{
			let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
			let feed = Feed::over(fd.clone(), channel);
			let mut end = feed
				.child_end()
				.unwrap()
				.expect("a feed that has not ended");
			let child = thread::spawn(move || {
				let mut got = Vec::new();
				let mut buf = [0; 5000];
				loop {
					let len = 1 + got.len() % buf.len();
					match end.read(&mut buf[..len]).unwrap() {
						0 => return got,
						n => got.extend_from_slice(&buf[..n]),
					}
				}
			});
			let mut shell = Vec::new();
			while !child.is_finished() {
				feed.poll(&Context::from_waker(Waker::noop()));
				let mut buf = vec![0; 1 + shell.len() % 3000];
				if let Poll::Ready(read) =
					fd.poll_read(&mut Context::from_waker(Waker::noop()), &mut buf)
				{
					shell.extend_from_slice(&buf[..read.unwrap()]);
				}
				thread::yield_now();
			}
			let child = child.join().unwrap();
			drop(feed);
			loop {
				match shell_read(None, &fd, 4096) {
					read if read.is_empty() => break,
					read => shell.extend(read),
				}
			}
			assert_eq!(shell.len() + child.len(), data.len());
			let count = |parts: &[&[u8]]| {
				let mut count = [0usize; 256];
				for b in parts.iter().copied().flatten() {
					count[usize::from(*b)] += 1;
				}
				count
			};
			assert_eq!(count(&[&shell, &child]), count(&[&data]));
			assert!(in_order(&shell, &data) && in_order(&child, &data));
		}
	}

	/// A child that reads part of what it was sent and stops leaves the rest,
	/// wherever in the pipe or the pump it stopped.
	#[test]
	fn a_child_that_stops_early_leaves_the_rest() {
		let data = stream(300_000);
		for len in [0, 1, 4096, 65_535, 65_536, 65_537, 70_000, 140_000, 299_999, 300_000] {
			for channel in channels() {
				let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
				let feed = Feed::over(fd.clone(), channel);
				let child = feed
					.child_end()
					.unwrap()
					.expect("a feed that has not ended");
				feed.poll(&Context::from_waker(Waker::noop()));
				let mut got = child_read(&feed, &child, len);
				assert_eq!(got.len(), len);
				feed.poll(&Context::from_waker(Waker::noop()));
				drop(feed);
				loop {
					match shell_read(None, &fd, 9973) {
						read if read.is_empty() => break,
						read => got.extend(read),
					}
				}
				assert!(got[..] == data[..], "child read {len}, {} bytes in all", got.len());
			}
		}
	}

	/// Every child asleep in one pipe when the input ends reads end of file,
	/// though a FIFO on macOS gives it to one of them at a time. The holder
	/// polls the feed only when the feed wakes it.
	#[test]
	fn every_child_asleep_in_the_pipe_reads_its_end() {
		const CHILDREN: usize = 24;

		struct Holder(thread::Thread);

		impl Wake for Holder {
			fn wake(self: Arc<Self>) {
				self.0.unpark();
			}
		}

		let holder = Waker::from(Arc::new(Holder(thread::current())));
		for channel in channels()
			.into_iter()
			.take(if cfg!(windows) { 1 } else { 3 })
		{
			let (input, writer) = crate::bash::mem::pipe();
			let feed = Feed::over(FdRef::from_file(Box::new(input)), channel);
			feed.poll(&Context::from_waker(&holder));
			let (done, ends) = std::sync::mpsc::channel();
			for _ in 0..CHILDREN {
				let mut child = feed
					.child_end()
					.unwrap()
					.expect("a feed that has not ended");
				let (done, holder) = (done.clone(), holder.clone());
				thread::spawn(move || {
					done.send(child.read(&mut [0; 1]).unwrap()).unwrap();
					holder.wake();
				});
			}
			// Time for all of them to sleep in their reads; one that comes later
			// finds the end at once.
			thread::sleep(Duration::from_millis(200));
			drop(writer);
			let limit = Instant::now() + Duration::from_secs(30);
			let mut ended = 0;
			while ended < CHILDREN {
				let left = limit.saturating_duration_since(Instant::now());
				assert!(!left.is_zero(), "{ended} of {CHILDREN} children read the end within 30 s");
				feed.poll(&Context::from_waker(&holder));
				thread::park_timeout(left);
				for read in ends.try_iter() {
					assert_eq!(read, 0);
					ended += 1;
				}
			}
		}
	}

	/// The pump and the shell may wait for one read of a virtual file, which
	/// keeps its latest waker only and drops the read when it is moved. Both
	/// are woken either way, or a builtin or an external would wait forever.
	#[test]
	fn the_pump_and_the_shell_wait_for_one_read() {
		let read = Arc::new(Mutex::new(None));
		let fd = FdRef::from_file(Box::new(Slow(Arc::clone(&read))));
		let feed = Feed::new(fd.clone()).unwrap();
		let wait = || {
			let woken = [(); 2].map(|()| Arc::new(Woken::default()));
			let [pump, shell] = woken.each_ref().map(|w| Waker::from(Arc::clone(w)));
			feed.poll(&Context::from_waker(&pump));
			let polled = fd.poll_read(&mut Context::from_waker(&shell), &mut [0; 1]);
			assert!(polled.is_pending());
			move || {
				woken
					.each_ref()
					.map(|w| w.0.load(std::sync::atomic::Ordering::SeqCst))
			}
		};

		let woken = wait();
		let waker: Option<Waker> = read.lock().take();
		waker.unwrap().wake();
		assert_eq!(woken(), [true, true]);

		let woken = wait();
		fd.seek(io::SeekFrom::Current(0)).unwrap();
		assert_eq!(woken(), [true, true]);
	}

	/// A file whose reads never finish: the waker of the one in flight, which
	/// a seek drops.
	struct Slow(Arc<Mutex<Option<Waker>>>);

	impl File for Slow {
		fn poll_read(&mut self, cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
			*self.0.lock() = Some(cx.waker().clone());
			Poll::Pending
		}

		fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
			Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
		}

		fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _pos: io::SeekFrom) -> io::Result<u64> {
			*self.0.lock() = None;
			Ok(0)
		}

		fn kind(&self) -> crate::bash::FileKind {
			crate::bash::FileKind::Regular
		}

		fn os_handle(&self) -> Option<crate::bash::OsHandle> {
			None
		}

		fn dup(&self) -> io::Result<Box<dyn File>> {
			Ok(Box::new(Self(Arc::clone(&self.0))))
		}
	}

	/// A builtin reads on its own thread, giving back what it took too much,
	/// while externals come and go: the bytes a feed holds when it ends are
	/// back before that thread can read what follows them.
	#[test]
	fn a_shell_reader_on_another_thread_sees_feeds_come_and_go() {
		let data = stream(4 << 20);
		let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
		let reader = thread::spawn({
			let fd = fd.clone();
			move || {
				let mut got = Vec::new();
				loop {
					let mut read = shell_read(None, &fd, 777);
					if read.is_empty() {
						return got;
					}
					if got.len() % 5 == 0 {
						let excess = read.len() / 2;
						fd.seek(io::SeekFrom::Current(-(excess as i64))).unwrap();
						read.truncate(read.len() - excess);
					}
					got.extend(read);
				}
			}
		});
		while !reader.is_finished() {
			let feed = Feed::new(fd.clone()).unwrap();
			feed.poll(&Context::from_waker(Waker::noop()));
			thread::yield_now();
		}
		let got = reader.join().unwrap();
		assert!(got[..] == data[..], "{} bytes", got.len());
	}

	// Failure mode: a feed a spawner chose for a child ends before it hands
	// the child its end, as the feed another spawner makes for the same
	// object ends it (`FdRef::read_ahead`); the child gets the end of a feed
	// that ended (on macOS, where the close lets the end go, the spawn fails),
	// not its input.
	#[test]
	fn a_feed_that_ended_gives_no_child_its_end() {
		let data = stream(64);
		let fd = FdRef::mem(MemBuf::new(Arc::clone(&data)));
		let first = Feed::new(fd.clone()).expect("a feed");
		assert!(first.child_end().unwrap().is_some(), "the end of a live feed");
		let second = Feed::new(fd.clone()).expect("a feed");
		assert!(!first.feeds(&fd), "the second feed ended the first");
		assert!(first.child_end().unwrap().is_none(), "the end of a feed that ended");
		let child = second
			.child_end()
			.unwrap()
			.expect("the end of the live feed");
		assert!(child_read(&second, &child, 64)[..] == data[..], "the input, from the live feed");
	}

	#[derive(Default)]
	struct Woken(std::sync::atomic::AtomicBool);

	impl Wake for Woken {
		fn wake(self: Arc<Self>) {
			self.0.store(true, std::sync::atomic::Ordering::SeqCst);
		}
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::io::Read;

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
	// OS pipe.
	#[test]
	fn a_read_through_a_feed_takes_the_bytes_its_pump_holds_before_the_next_ones() {
		// Each 4-byte word is its own index: any byte out of order shows.
		const WORDS: u32 = 80 << 10;
		let (read, write) = FdRef::engine_pipe();
		let feed = Arc::new(Feed::new(read.clone()).expect("a feed"));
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
		// The pump fills the OS pipe and holds what does not fit.
		for _ in 0..8 {
			fill(&mut cx);
			feed.poll(&cx);
		}
		fill(&mut cx);
		assert!(
			!feed.0.state.lock().chunk.pending().is_empty(),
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
					feed.poll(&cx);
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

	/// A feed of a new engine pipe: the pipe's read end, its write end and the
	/// feed.
	fn fed_engine_pipe() -> (FdRef, FdRef, Arc<Feed>) {
		let (read, write) = FdRef::engine_pipe();
		let feed = Arc::new(Feed::new(read.clone()).expect("a feed"));
		(read, write, feed)
	}

	// Failure mode: a zero-length read (`read -t 0`, `zselect`, a zle watch)
	// says "not ready" while the pump holds bytes it took and the OS pipe is
	// empty (its child emptied it before the feed was polled again), where
	// bash's one pipe holds those bytes and answers ready; and with nothing
	// held anywhere it must say "not ready" and wake the reader once bytes
	// come.
	#[test]
	fn a_zero_length_read_is_ready_while_the_pump_holds_bytes() {
		let (read, write, feed) = fed_engine_pipe();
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
		for _ in 0..16 {
			let _ = write.poll_write(&mut cx, &chunk);
			feed.poll(&cx);
		}
		#[cfg(any(target_os = "linux", target_os = "android"))]
		crate::sys::room::no_thread_on_this_thread(false);
		assert!(
			!feed.0.state.lock().chunk.pending().is_empty(),
			"the pump holds bytes the pipe had no room for"
		);
		// The engine pipe's own bytes are taken past the feed (its writer stays
		// open, so it is empty, not at end of file; a zero-length read of a
		// pipe holding bytes is ready whatever the feed holds), and the
		// children empty the OS pipe: only the pump holds bytes.
		let mut big = vec![0u8; 64 << 10];
		while let Poll::Ready(Ok(n)) = read.poll_held(&mut cx, &mut big) {
			assert!(n > 0, "the engine pipe's writer is open");
		}
		assert!(
			read.poll_held(&mut cx, &mut []).is_pending(),
			"the engine pipe is empty: not ready by itself"
		);
		let in_pipe = || feed.0.state.lock().channel.holds();
		let mut child = feed
			.child_end()
			.unwrap()
			.expect("a feed that has not ended");
		let mut emptied = vec![0u8; in_pipe()];
		child.read_exact(&mut emptied).unwrap();
		assert_eq!(in_pipe(), 0, "the OS pipe is empty");
		assert!(!feed.0.state.lock().chunk.pending().is_empty(), "the pump still holds bytes");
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
				while polls.recv().is_ok() {
					feed.poll(&cx);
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
		let mut idle = 0;
		while got.len() < bytes.len() {
			match read.poll_read(&mut cx, &mut buf) {
				Poll::Ready(Ok(n)) if n > 0 => {
					got.extend_from_slice(&buf[..n]);
					idle = 0;
				},
				Poll::Ready(other) => panic!("read: {other:?}"),
				Poll::Pending => {
					feed.poll(&cx);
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
						feed.poll(&cx);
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
	// pipe alone; one kernel pipe holding those bytes gives them to the read
	// and answers "ready" to the zero-length one. The pump's write is held
	// here, so the state stays while the shell reads.
	#[test]
	fn a_read_while_the_pumps_write_is_in_hand_takes_its_bytes_and_is_ready() {
		let (read, write, feed) = fed_engine_pipe();
		let mut cx = Context::from_waker(Waker::noop());
		let bytes = b"bytes the pump holds\n";
		assert!(matches!(write.poll_write(&mut cx, bytes), Poll::Ready(Ok(n)) if n == bytes.len()));
		feed
			.0
			.state
			.lock()
			.pipe
			.as_mut()
			.expect("the pump's end")
			.hold_writes(true);
		feed.poll(&cx);
		assert_eq!(feed.0.state.lock().chunk.pending(), bytes, "the pump holds the bytes");
		assert_eq!(feed.0.state.lock().channel.holds(), 0, "the OS pipe is empty");
		assert!(
			read.poll_held(&mut cx, &mut []).is_pending(),
			"the engine pipe is empty, its writer open"
		);
		assert!(
			matches!(read.poll_read(&mut cx, &mut []), Poll::Ready(Ok(0))),
			"the pump holds bytes: ready"
		);
		assert_eq!(
			read_all(&read, &[&feed], bytes.len()),
			bytes,
			"not end of file: the pump's bytes"
		);
		feed
			.0
			.state
			.lock()
			.pipe
			.as_mut()
			.expect("the pump's end")
			.hold_writes(false);
		feed.poll(&cx);
		assert_eq!(feed.0.state.lock().channel.holds(), 0, "the pump writes them no more");
		assert!(read.poll_read(&mut cx, &mut [0u8; 64]).is_pending(), "each byte once");
	}

	// Failure mode: a read asks only the pipe's first feed. When another fd
	// object of the pipe (a `/dev/fd/N` copy handed to another external) has
	// a feed of its own holding the next bytes, the read takes the engine
	// pipe's bytes after them.
	#[test]
	fn a_read_asks_every_feed_of_the_pipe() {
		const WORDS: u32 = 1024;
		let (read, write) = FdRef::engine_pipe();
		let first = Arc::new(Feed::new(read.clone()).expect("a feed"));
		let second = Arc::new(Feed::new(read.clone()).expect("a feed"));
		let mut cx = Context::from_waker(Waker::noop());
		let bytes: Vec<u8> = (0..WORDS).flat_map(u32::to_be_bytes).collect();
		let half = bytes.len() / 2;
		assert!(matches!(write.poll_write(&mut cx, &bytes[..half]), Poll::Ready(Ok(n)) if n == half));
		// The second feed's pump takes the first half into its OS pipe.
		second.poll(&cx);
		assert_eq!(
			second.0.state.lock().channel.holds(),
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

	// Failure mode (macOS): the shell reads a FIFO feed that no write end
	// holds open: a read a child got ahead of returns the end of file, which
	// XNU then takes away from the children, so one asleep in the FIFO sleeps
	// on (obash's `child | cat`, whose shell had read the FIFO to its end at
	// its close, when a signal it caught ended it). Or the close leaves the
	// FIFO's bytes behind where it can open a write end of its own.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_fifo_feed_is_read_only_while_a_write_end_is_open() {
		let dir = tempfile::tempdir().unwrap();
		let (mut pipe, mut channel) = os::Channel::fifo(dir.path()).unwrap();
		let cx = Context::from_waker(Waker::noop());
		assert!(matches!(pipe.poll_write(&cx, b"abc"), Poll::Ready(Ok(3))));
		let back = channel.recall(Some(&mut pipe), &[], Waker::noop());
		assert!(matches!(&back, Poll::Ready((b, 0)) if b == b"abc"), "with our write end: {back:?}");
		assert!(matches!(pipe.poll_write(&cx, b"def"), Poll::Ready(Ok(3))));
		drop(pipe);
		let back = channel.recall(None, &[], Waker::noop());
		assert!(matches!(&back, Poll::Ready((b, 0)) if b.is_empty()), "without one: {back:?}");
		assert_eq!(channel.close(None, b"gh"), b"defgh", "the close opens one of its own");
	}

	// Failure mode (macOS): a FIFO feed opens a new write end by its name once
	// that name is another FIFO's; the feed's own then has none, and a read of
	// it may take a child's end of file.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_fifo_feed_opens_no_write_end_of_another_fifo_at_its_name() {
		let dir = tempfile::tempdir().unwrap();
		let (pipe, channel) = os::Channel::fifo(dir.path()).unwrap();
		drop(pipe);
		assert!(channel.writer().is_some(), "its own FIFO");
		let _other = other_fifo_at(&channel, b"");
		assert!(channel.writer().is_none(), "another FIFO at its name");
	}

	// Failure mode (macOS): the close of a FIFO feed, whose first read of the
	// FIFO opens a reader of its own by the FIFO's name, takes the bytes of
	// another FIFO put there, and leaves the feed's own to nobody; or the
	// repeats of its end open that other FIFO and remove it.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_fifo_feeds_close_takes_nothing_from_another_fifo_at_its_name_and_leaves_it() {
		let dir = tempfile::tempdir().unwrap();
		let (mut pipe, mut channel) = os::Channel::fifo(dir.path()).unwrap();
		let mut child = channel.child_end().unwrap();
		let cx = Context::from_waker(Waker::noop());
		assert!(matches!(pipe.poll_write(&cx, b"abc"), Poll::Ready(Ok(3))));
		let fifo_dir = channel.fifo_dir().unwrap().to_owned();
		let ((mut other, _writer), name) = other_fifo_at(&channel, b"xyz");
		let back = channel.close(Some(pipe), &[]);
		assert!(back.is_empty(), "the close took {back:?}");
		drop(channel);
		let mut ours = [0; 8];
		let n = child.read(&mut ours).unwrap();
		assert_eq!(&ours[..n], b"abc", "the child's bytes");
		drop(child);
		// What has the FIFO's name is not the FIFO made: the repeats end.
		let limit = Instant::now() + Duration::from_secs(5);
		while os::kicks::due(&fifo_dir) {
			assert!(Instant::now() < limit, "the repeats of the end go on");
			std::thread::sleep(Duration::from_millis(10));
		}
		let mut theirs = [0; 8];
		let n = other.read(&mut theirs).unwrap();
		assert_eq!(&theirs[..n], b"xyz", "the other FIFO's bytes");
		let st = std::fs::symlink_metadata(&name).expect("the other FIFO stays");
		assert!(std::os::unix::fs::FileTypeExt::is_fifo(&st.file_type()));
	}

	/// macOS: another FIFO, holding `bytes`, put in the place of `channel`'s:
	/// a reader and a writer of it, both non-blocking, and its path.
	#[cfg(target_os = "macos")]
	fn other_fifo_at(
		channel: &os::Channel,
		bytes: &[u8],
	) -> ((std::fs::File, std::fs::File), std::path::PathBuf) {
		use std::{
			io::Write as _,
			os::unix::{ffi::OsStrExt, fs::OpenOptionsExt},
		};

		let path = channel.fifo_dir().expect("a FIFO").join("pipe");
		std::fs::remove_file(&path).unwrap();
		let name = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
		// SAFETY: `name` is NUL-terminated.
		assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
		let open = |write: bool| {
			std::fs::OpenOptions::new()
				.read(!write)
				.write(write)
				.custom_flags(libc::O_NONBLOCK)
				.open(&path)
				.unwrap()
		};
		// The reader first, as a write open of a FIFO with none fails.
		let reader = open(false);
		let mut writer = open(true);
		writer.write_all(bytes).unwrap();
		((reader, writer), path)
	}

	// Failure mode (macOS): the close of a FIFO feed's last write end ends
	// only some of the children asleep in it, as the first read to return
	// takes the end of file away from the others; once nothing holds the feed
	// (the readers of a pipeline whose shell ended of a signal it caught), no
	// repeat of the end comes. Or its FIFO stays behind once they are gone.
	#[cfg(target_os = "macos")]
	#[test]
	fn a_fifo_feeds_close_ends_every_child_asleep_in_it_then_goes() {
		const CHILDREN: usize = 8;
		let dir = tempfile::tempdir().unwrap();
		for round in 1..=5 {
			let (pipe, mut channel) = os::Channel::fifo(dir.path()).unwrap();
			let fifo_dir = channel.fifo_dir().unwrap().to_owned();
			let (done, ended) = std::sync::mpsc::channel();
			let (ready, ids) = std::sync::mpsc::channel();
			for _ in 0..CHILDREN {
				let mut child = channel.child_end().unwrap();
				let (done, ready) = (done.clone(), ready.clone());
				std::thread::spawn(move || {
					let _ = ready.send(this_thread());
					let read = child.read(&mut [0; 1]).map_err(|e| e.to_string());
					drop(child);
					let _ = done.send(read);
				});
			}
			let ids: Vec<u64> = (0..CHILDREN).map(|_| ids.recv().unwrap()).collect();
			// Each in its read: nothing else after its report waits, and it
			// waits at two looks 20 ms apart.
			let limit = Instant::now() + Duration::from_secs(10);
			loop {
				if ids.iter().all(|&id| waits(id)) {
					std::thread::sleep(Duration::from_millis(20));
					if ids.iter().all(|&id| waits(id)) {
						break;
					}
				}
				assert!(Instant::now() < limit, "round {round}: the children never all slept");
				std::thread::sleep(Duration::from_millis(5));
			}
			assert!(channel.close(Some(pipe), &[]).is_empty());
			drop(channel);
			for child in 1..=CHILDREN {
				match ended.recv_timeout(Duration::from_secs(10)) {
					Ok(Ok(0)) => {},
					Ok(other) => panic!("round {round}: child {child} read {other:?}"),
					Err(_) => {
						panic!("round {round}: {} of {CHILDREN} children sleep on", CHILDREN - child + 1)
					},
				}
			}
			// The thread that repeats the end removes the FIFO once no child
			// holds it, within the 2 s of its repeats.
			let limit = Instant::now() + Duration::from_secs(5);
			while fifo_dir.exists() {
				assert!(Instant::now() < limit, "round {round}: the FIFO stays");
				std::thread::sleep(Duration::from_millis(10));
			}
		}
	}

	/// macOS: the calling thread's id (`pthread_threadid_np`).
	#[cfg(target_os = "macos")]
	fn this_thread() -> u64 {
		let mut id = 0;
		// SAFETY: fills `id` with the id of the calling thread.
		assert_eq!(unsafe { libc::pthread_threadid_np(libc::pthread_self(), &raw mut id) }, 0);
		id
	}

	/// macOS: whether thread `id` of this process waits, asleep in a call
	/// (`TH_STATE_WAITING` in its `proc_threadinfo`).
	#[cfg(target_os = "macos")]
	fn waits(id: u64) -> bool {
		// `sys/proc_info.h`: a thread's info by its 64-bit id.
		const PROC_PIDTHREADID64INFO: libc::c_int = 15;
		// SAFETY: plain data, for `proc_pidinfo` to fill.
		let mut info: libc::proc_threadinfo = unsafe { std::mem::zeroed() };
		let size = libc::c_int::try_from(size_of::<libc::proc_threadinfo>()).unwrap();
		// SAFETY: `info` is `size` bytes.
		let got = unsafe {
			libc::proc_pidinfo(
				libc::getpid(),
				PROC_PIDTHREADID64INFO,
				id,
				(&raw mut info).cast(),
				size,
			)
		};
		got == size && info.pth_run_state == libc::TH_STATE_WAITING
	}

	// Failure mode (macOS): the end of a process waits for the repeats of its
	// feeds' ends with no bound while a child holds a FIFO and does not read
	// it, or returns with a FIFO still there: one it cut short, or one whose
	// repeats ended just before it returned. In a process of its own, as the
	// wait is for every feed of the process.
	#[cfg(target_os = "macos")]
	#[test]
	fn settling_the_ends_of_feeds_waits_a_quarter_second_and_removes_their_fifos() {
		const NAME: &str =
			"sys::pump::tests::settling_the_ends_of_feeds_waits_a_quarter_second_and_removes_their_fifos";
		const CHILD: &str = "OMP_SHELL_SETTLE_KICKS_CHILD";
		if std::env::var_os(CHILD).is_none() {
			let out = std::process::Command::new(std::env::current_exe().unwrap())
				.args(["--exact", NAME, "--nocapture"])
				.env(CHILD, "1")
				.output()
				.unwrap();
			let stdout = String::from_utf8_lossy(&out.stdout);
			let stderr = String::from_utf8_lossy(&out.stderr);
			assert!(out.status.success(), "{stdout}\n{stderr}");
			assert!(stdout.contains("1 passed"), "the test did not run in the child: {stdout}");
			return;
		}
		let dir = tempfile::tempdir().unwrap();
		let (pipe, mut channel) = os::Channel::fifo(dir.path()).unwrap();
		let fifo_dir = channel.fifo_dir().unwrap().to_owned();
		// A holder that does not read: no `ENXIO` ends the repeats.
		let held = channel.child_end().unwrap();
		assert!(channel.close(Some(pipe), &[]).is_empty());
		drop(channel);
		let start = Instant::now();
		os::settle_kicks();
		let took = start.elapsed();
		assert!(
			took >= Duration::from_millis(200) && took < Duration::from_secs(1),
			"settled in {took:?}"
		);
		assert!(!fifo_dir.exists(), "the FIFO stays after the wait");
		drop(held);
		// No holder: the first repeat says `ENXIO` and the repeats end, which
		// ends the wait early; the FIFO must be gone by then.
		for round in 1..=20 {
			let (pipe, mut channel) = os::Channel::fifo(dir.path()).unwrap();
			let fifo_dir = channel.fifo_dir().unwrap().to_owned();
			assert!(channel.close(Some(pipe), &[]).is_empty());
			drop(channel);
			let start = Instant::now();
			os::settle_kicks();
			let took = start.elapsed();
			assert!(took < Duration::from_millis(200), "round {round}: settled in {took:?}");
			assert!(!fifo_dir.exists(), "round {round}: the FIFO stays after the wait");
		}
	}
}
