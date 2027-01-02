//! In-memory fd objects: pipes between virtual processes, here-document
//! buffers and command-substitution captures.
//!
//! All are [`File`]s, so externals reach them through the host's pumps and
//! callouts through [`FdRef`](crate::bash::FdRef). None of them ever blocks: a
//! full pipe or an empty one returns `Pending` and wakes the waiters registered
//! by the other end.
//!
//! An fd holds one as a [`MemFile`], which keeps its type: externalize
//! images the shared state once per object ([`MemImage`], contents inline:
//! a pipe holds at most [`PIPE_CAPACITY`] bytes) and restore rebuilds it
//! ([`MemObj`]) and hands out the ends the restored fds held.

use std::{
	collections::VecDeque,
	io,
	sync::Arc,
	task::{Context, Poll, Waker},
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::bash::{
	fd::ReadAhead,
	fs::{File, FileKind, Mark, SeekFrom},
	host::{OsHandle, PipeMirror},
};

/// Capacity of a [`pipe`] in bytes (bash and Linux use 64 KiB).
pub const PIPE_CAPACITY: usize = 64 << 10;

/// The shared state of a [`pipe`].
#[derive(Default)]
pub struct PipeState {
	buf:           VecDeque<u8>,
	readers:       usize,
	writers:       usize,
	/// Tasks waiting for data (readers) or room (writers).
	waiters:       Vec<Waker>,
	/// Gets a copy of every byte written ([`tapped_pipe`]); closed and
	/// dropped once the last writer or the last reader is gone. Not imaged:
	/// a restored pipe is untapped.
	mirror:        Option<Arc<dyn PipeMirror>>,
	/// Hosts that read this pipe ahead of the shell
	/// ([`FdRef::read_ahead`](crate::bash::FdRef::read_ahead)): one for each fd
	/// object of its read end that externals share (a `/dev/fd/N` copy handed
	/// to one external beside the fd another inherited). Every read of the pipe
	/// asks them all, whichever fd object it goes through. Not imaged: a
	/// restored pipe feeds no external.
	ahead:         Vec<Arc<dyn ReadAhead>>,
	/// Tests: the tap told when the last writer goes, also after a reader's
	/// end closed the mirror ([`PipeMirror::writers_gone`]).
	#[cfg(test)]
	writers_watch: Option<Arc<dyn PipeMirror>>,
}

impl PipeState {
	/// The pipe stopped carrying bytes: no writer can add any, or no reader
	/// takes them.
	fn close_mirror(&mut self) {
		if let Some(mirror) = self.mirror.take() {
			mirror.close();
		}
	}

	/// A read of the pipe's own bytes ([`PipeReader`]).
	fn poll_read(&mut self, cx: &Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		if self.buf.is_empty() {
			if self.writers == 0 {
				return Poll::Ready(Ok(0));
			}
			// A zero-length read too waits while a writer may still write:
			// it is how readiness is asked (`read -t 0`, `zselect`), and an
			// empty pipe is not ready.
			self.wait(cx.waker());
			return Poll::Pending;
		}
		let n = buf.len().min(self.buf.len());
		let (front, back) = self.buf.as_slices();
		let split = n.min(front.len());
		buf[..split].copy_from_slice(&front[..split]);
		buf[split..n].copy_from_slice(&back[..n - split]);
		self.buf.drain(..n);
		self.wake_all();
		Poll::Ready(Ok(n))
	}

	fn wait(&mut self, w: &Waker) {
		if !self.waiters.iter().any(|x| x.will_wake(w)) {
			self.waiters.push(w.clone());
		}
	}

	fn wake_all(&mut self) {
		for w in self.waiters.drain(..) {
			w.wake();
		}
	}
}

/// Read end of a [`pipe`].
pub struct PipeReader(Arc<Mutex<PipeState>>);

/// Write end of a [`pipe`].
pub struct PipeWriter(Arc<Mutex<PipeState>>);

/// A new in-memory pipe of [`PIPE_CAPACITY`] bytes.
///
/// Reads return EOF once every writer is gone; writes fail with
/// `BrokenPipe` once every reader is gone (the engine turns that into a
/// virtual `SIGPIPE`, status 141).
pub fn pipe() -> (PipeReader, PipeWriter) {
	let state = Arc::new(Mutex::new(PipeState { readers: 1, writers: 1, ..PipeState::default() }));
	(PipeReader(Arc::clone(&state)), PipeWriter(state))
}

/// A [`pipe`] whose written bytes are also handed to `mirror`
/// ([`Host::pipe_tap`](crate::bash::Host::pipe_tap)), which is closed once the
/// last writer or the last reader is gone.
pub fn tapped_pipe(mirror: Arc<dyn PipeMirror>) -> (PipeReader, PipeWriter) {
	let state = Arc::new(Mutex::new(PipeState {
		readers: 1,
		writers: 1,
		#[cfg(test)]
		writers_watch: Some(Arc::clone(&mirror)),
		mirror: Some(mirror),
		..PipeState::default()
	}));
	(PipeReader(Arc::clone(&state)), PipeWriter(state))
}

/// The hosts reading an object ahead, without allocation for up to two.
pub(crate) type Hosts = smallvec::SmallVec<[Arc<dyn ReadAhead>; 2]>;

impl PipeReader {
	/// `host` reads this pipe ahead of the shell until [`Self::end_ahead`].
	pub(crate) fn read_ahead(&self, host: Arc<dyn ReadAhead>) {
		self.0.lock().ahead.push(host);
	}

	/// The hosts that read this pipe ahead; no allocation for up to two.
	pub(crate) fn hosts(&self) -> Hosts {
		self.0.lock().ahead.iter().cloned().collect()
	}

	/// The host at `addr` stops reading ahead: `unread` goes back in front of
	/// the buffered data (beyond the capacity if need be) in one step with
	/// that, and the waiters are woken
	/// ([`FdRef::end_read_ahead`](crate::bash::FdRef::end_read_ahead)).
	pub(crate) fn end_ahead(&self, addr: *const (), unread: &[u8]) {
		let mut s = self.0.lock();
		let host = s
			.ahead
			.iter()
			.position(|h| std::ptr::eq(Arc::as_ptr(h).cast(), addr))
			.map(|i| s.ahead.remove(i));
		for &b in unread.iter().rev() {
			s.buf.push_front(b);
		}
		s.wake_all();
		drop(s);
		// Outside the lock: the last reference holds a read end of this pipe.
		drop(host);
	}

	/// Read the pipe's own bytes, past `hosts`, which the read has asked;
	/// `None` when they are not the pipe's hosts any more.
	pub(crate) fn poll_read_past(
		&self,
		hosts: &[Arc<dyn ReadAhead>],
		cx: &Context<'_>,
		buf: &mut [u8],
	) -> Option<Poll<io::Result<usize>>> {
		let mut s = self.0.lock();
		let same =
			s.ahead.len() == hosts.len() && s.ahead.iter().zip(hosts).all(|(a, b)| Arc::ptr_eq(a, b));
		same.then(|| s.poll_read(cx, buf))
	}
}

impl Drop for PipeReader {
	fn drop(&mut self) {
		let mut s = self.0.lock();
		s.readers -= 1;
		if s.readers == 0 {
			s.close_mirror();
		}
		s.wake_all();
	}
}

impl Drop for PipeWriter {
	fn drop(&mut self) {
		let mut s = self.0.lock();
		s.writers -= 1;
		if s.writers == 0 {
			s.close_mirror();
			#[cfg(test)]
			if let Some(watch) = s.writers_watch.take() {
				watch.writers_gone();
			}
		}
		s.wake_all();
	}
}

fn unsupported<T>() -> Poll<io::Result<T>> {
	Poll::Ready(Err(io::ErrorKind::Unsupported.into()))
}

impl File for PipeReader {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.0.lock().poll_read(cx, buf)
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
		unsupported()
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Err(espipe())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		self.0.lock().readers += 1;
		Ok(Box::new(Self(Arc::clone(&self.0))))
	}
}

impl File for PipeWriter {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		unsupported()
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		let mut s = self.0.lock();
		if s.readers == 0 {
			return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
		}
		let room = PIPE_CAPACITY.saturating_sub(s.buf.len());
		if room == 0 {
			s.wait(cx.waker());
			return Poll::Pending;
		}
		let n = room.min(buf.len());
		s.buf.extend(&buf[..n]);
		if let Some(mirror) = &s.mirror {
			mirror.write(&buf[..n]);
		}
		s.wake_all();
		Poll::Ready(Ok(n))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Err(espipe())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		self.0.lock().writers += 1;
		Ok(Box::new(Self(Arc::clone(&self.0))))
	}
}

/// A read-only in-memory document (here-documents, here-strings) with a
/// shared read position, so duplicated fds and `read` see one offset.
pub struct MemBuf {
	data: Arc<[u8]>,
	pos:  Arc<Mutex<usize>>,
}

impl MemBuf {
	/// A document over `data`.
	pub fn new(data: impl Into<Arc<[u8]>>) -> Self {
		Self { data: data.into(), pos: Arc::new(Mutex::new(0)) }
	}

	/// The document's length in bytes.
	pub fn byte_len(&self) -> usize {
		self.data.len()
	}
}

impl File for MemBuf {
	fn poll_read(&mut self, _cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		let mut pos = self.pos.lock();
		let rest = self.data.get(*pos..).unwrap_or_default();
		let n = rest.len().min(buf.len());
		buf[..n].copy_from_slice(&rest[..n]);
		*pos += n;
		Poll::Ready(Ok(n))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, _buf: &[u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Err(io::Error::other(crate::bash::fd::BadFd)))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
		let mut pos = self.pos.lock();
		let len = self.data.len() as i64;
		let next = match to {
			SeekFrom::Start(n) => i64::try_from(n).unwrap_or(i64::MAX),
			SeekFrom::End(d) => len + d,
			SeekFrom::Current(d) => *pos as i64 + d,
		};
		*pos = usize::try_from(next).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
		Ok(*pos as u64)
	}

	fn kind(&self) -> FileKind {
		FileKind::Regular
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(Self { data: Arc::clone(&self.data), pos: Arc::clone(&self.pos) }))
	}
}

/// A write-only growing buffer: the stdout of a command substitution. It
/// holds at most `limit` bytes
/// ([`EngineConfig::input_limit`](crate::bash::EngineConfig::input_limit)),
/// spare room included: the write that would pass it drops what it holds
/// and fails, and so does every later write; the substitution then reports
/// the limit ([`Capture::passed_limit`]). bash grows its buffer until the
/// process runs out of memory.
///
/// The failure is `EPIPE` for a forked substitution's capture
/// ([`Capture::new`]): its writer stops as at a closed pipe. A capture that
/// is the shell's own stdout (`${ cmd; }`, [`Capture::in_shell`]) fails with
/// `EFBIG` instead, as a write past a file size limit does: `EPIPE` would end
/// the shell itself (its virtual `SIGPIPE`), not a child.
#[derive(Clone)]
pub struct Capture(Arc<Mutex<CaptureBuf>>);

/// What a [`Capture`] holds.
struct CaptureBuf {
	data:     Vec<u8>,
	/// The most bytes `data` may hold.
	limit:    usize,
	/// A write passed `limit`: `data` is empty, and every write fails.
	passed:   bool,
	/// The shell's own stdout ([`Capture::in_shell`]): a write past the
	/// limit fails with `EFBIG`, not `EPIPE`.
	in_shell: bool,
}

impl CaptureBuf {
	/// Append `bytes`, or pass the limit: drop what is held and fail.
	fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
		if !self.passed && bytes.len() <= self.limit - self.data.len() {
			let need = self.data.len() + bytes.len();
			if need > self.data.capacity() {
				// Doubling, but never to more room than the limit.
				let room = self
					.data
					.capacity()
					.saturating_mul(2)
					.clamp(need, self.limit);
				self.data.reserve_exact(room - self.data.len());
			}
			self.data.extend_from_slice(bytes);
			return Ok(());
		}
		self.passed = true;
		self.data = Vec::new();
		Err(io::Error::from(if self.in_shell {
			io::ErrorKind::FileTooLarge
		} else {
			io::ErrorKind::BrokenPipe
		}))
	}
}

/// An empty capture at the engine's default limit: the placeholder of a
/// restored `$(< file)` frame (`FrameKind::Cat`, whose image keeps its
/// capture as a memory object) until the restore puts the frame's own
/// capture in.
impl Default for Capture {
	fn default() -> Self {
		Self::new(crate::bash::EngineConfig::default().input_limit)
	}
}

impl Capture {
	/// An empty capture that holds at most `limit` bytes, for a forked
	/// substitution: a write past the limit fails with `EPIPE`.
	pub fn new(limit: usize) -> Self {
		Self::with(limit, false)
	}

	/// An empty capture that holds at most `limit` bytes and is the shell's
	/// own stdout (`${ cmd; }`): a write past the limit fails with `EFBIG`.
	pub fn in_shell(limit: usize) -> Self {
		Self::with(limit, true)
	}

	fn with(limit: usize, in_shell: bool) -> Self {
		Self(Arc::new(Mutex::new(CaptureBuf { data: Vec::new(), limit, passed: false, in_shell })))
	}

	/// Take everything written so far (nothing once a write passed the
	/// limit).
	pub fn take(&self) -> Vec<u8> {
		std::mem::take(&mut self.0.lock().data)
	}

	/// The limit a write passed, if one did: the substitution fails with
	/// the limit's message.
	pub fn passed_limit(&self) -> Option<usize> {
		let buf = self.0.lock();
		buf.passed.then_some(buf.limit)
	}

	/// Append `bytes`, as a write to it does; past the limit it holds
	/// nothing ([`Capture::passed_limit`]).
	pub fn append(&self, bytes: &[u8]) {
		let _ = self.0.lock().write(bytes);
	}

	/// Identity of the shared buffer.
	pub fn key(&self) -> usize {
		Arc::as_ptr(&self.0).addr()
	}

	/// Whether anything but this handle still holds the buffer: an fd of
	/// the substitution (its standard output, or a copy), or a program
	/// writing into it. Asked by the one that reads it, holding one handle:
	/// `false` is the end of its read (bash's `read_comsub` at end of file).
	pub fn has_writers(&self) -> bool {
		Arc::strong_count(&self.0) > 1
	}

	/// Image of the shared buffer.
	pub fn image(&self) -> MemImage {
		let buf = self.0.lock();
		MemImage::Capture {
			data:     buf.data.clone(),
			limit:    buf.limit,
			passed:   buf.passed,
			in_shell: buf.in_shell,
		}
	}
}

/// Two captures are equal when they are the same buffer.
impl PartialEq for Capture {
	fn eq(&self, other: &Self) -> bool {
		Arc::ptr_eq(&self.0, &other.0)
	}
}

impl Eq for Capture {}

impl std::fmt::Debug for Capture {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "Capture({:#x})", self.key())
	}
}

/// One end of an engine memory object, as an fd holds it.
pub enum MemFile {
	/// Read end of a [`pipe`].
	PipeRead(PipeReader),
	/// Write end of a [`pipe`].
	PipeWrite(PipeWriter),
	/// A here-document.
	Buf(MemBuf),
	/// A command substitution's stdout.
	Capture(Capture),
}

/// Which end of a memory object an fd holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum MemEnd {
	/// A pipe's read end.
	Read,
	/// A pipe's write end.
	Write,
	/// The object itself (a document or a capture).
	Whole,
}

/// The shared state of a memory object, for the frames image.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum MemImage {
	/// Unread pipe contents (at most [`PIPE_CAPACITY`] bytes).
	Pipe {
		/// Buffered bytes.
		buf:     Vec<u8>,
		/// A vproc waited on the pipe (for data or room): the restored pipe
		/// wakes the engine on its next change, as the original would have.
		waiting: bool,
	},
	/// A document and its shared read offset.
	Buf {
		/// The document.
		data: Vec<u8>,
		/// Read offset.
		pos:  usize,
	},
	/// Captured output so far.
	Capture {
		/// The bytes.
		data:     Vec<u8>,
		/// The most bytes it may hold ([`Capture::new`]).
		limit:    usize,
		/// A write passed `limit` ([`Capture::passed_limit`]).
		passed:   bool,
		/// The shell's own stdout ([`Capture::in_shell`]).
		in_shell: bool,
	},
}

impl MemFile {
	/// Identity of the shared state (equal for every end and duplicate of
	/// one object) and the end this is.
	pub fn key(&self) -> (usize, MemEnd) {
		match self {
			Self::PipeRead(r) => (Arc::as_ptr(&r.0).addr(), MemEnd::Read),
			Self::PipeWrite(w) => (Arc::as_ptr(&w.0).addr(), MemEnd::Write),
			Self::Buf(b) => (Arc::as_ptr(&b.pos).addr(), MemEnd::Whole),
			Self::Capture(c) => (c.key(), MemEnd::Whole),
		}
	}

	/// A weak handle on the shared state [`MemFile::key`] names: the key
	/// means this object while the handle upgrades (its address is reused
	/// once the state is freed).
	pub fn liveness(&self) -> std::sync::Weak<dyn std::any::Any + Send + Sync> {
		fn weak<T: Send + Sync + 'static>(
			a: &Arc<T>,
		) -> std::sync::Weak<dyn std::any::Any + Send + Sync> {
			let strong: Arc<dyn std::any::Any + Send + Sync> = a.clone();
			Arc::downgrade(&strong)
		}
		match self {
			Self::PipeRead(r) => weak(&r.0),
			Self::PipeWrite(w) => weak(&w.0),
			Self::Buf(b) => weak(&b.pos),
			Self::Capture(c) => weak(&c.0),
		}
	}

	/// Image of the shared state.
	pub fn image(&self) -> MemImage {
		match self {
			Self::PipeRead(PipeReader(s)) | Self::PipeWrite(PipeWriter(s)) => {
				let s = s.lock();
				MemImage::Pipe {
					buf:     s.buf.iter().copied().collect(),
					waiting: !s.waiters.is_empty(),
				}
			},
			Self::Buf(b) => MemImage::Buf { data: b.data.to_vec(), pos: *b.pos.lock() },
			Self::Capture(c) => c.image(),
		}
	}

	/// Another handle to the same end (a pipe end counts it).
	pub fn dup_end(&self) -> Self {
		match self {
			Self::PipeRead(r) => {
				r.0.lock().readers += 1;
				Self::PipeRead(PipeReader(Arc::clone(&r.0)))
			},
			Self::PipeWrite(w) => {
				w.0.lock().writers += 1;
				Self::PipeWrite(PipeWriter(Arc::clone(&w.0)))
			},
			Self::Buf(b) => Self::Buf(MemBuf { data: Arc::clone(&b.data), pos: Arc::clone(&b.pos) }),
			Self::Capture(c) => Self::Capture(c.clone()),
		}
	}

	fn file(&mut self) -> &mut dyn File {
		match self {
			Self::PipeRead(r) => r,
			Self::PipeWrite(w) => w,
			Self::Buf(b) => b,
			Self::Capture(c) => c,
		}
	}

	fn file_ref(&self) -> &dyn File {
		match self {
			Self::PipeRead(r) => r,
			Self::PipeWrite(w) => w,
			Self::Buf(b) => b,
			Self::Capture(c) => c,
		}
	}
}

impl File for MemFile {
	fn poll_read(&mut self, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
		self.file().poll_read(cx, buf)
	}

	fn poll_write(&mut self, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		self.file().poll_write(cx, buf)
	}

	fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.file().poll_flush(cx)
	}

	fn poll_settle(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		self.file().poll_settle(cx)
	}

	fn poll_write_marked(
		&mut self,
		cx: &mut Context<'_>,
		buf: &[u8],
	) -> Poll<io::Result<(usize, Option<Mark>)>> {
		self.file().poll_write_marked(cx, buf)
	}

	fn poll_settle_marked(&mut self, cx: &mut Context<'_>, marks: &[Mark]) -> Poll<io::Result<()>> {
		self.file().poll_settle_marked(cx, marks)
	}

	fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
		self.file().seek(pos)
	}

	fn kind(&self) -> FileKind {
		self.file_ref().kind()
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(self.dup_end()))
	}
}

impl From<PipeReader> for MemFile {
	fn from(r: PipeReader) -> Self {
		Self::PipeRead(r)
	}
}

impl From<PipeWriter> for MemFile {
	fn from(w: PipeWriter) -> Self {
		Self::PipeWrite(w)
	}
}

impl From<MemBuf> for MemFile {
	fn from(b: MemBuf) -> Self {
		Self::Buf(b)
	}
}

impl From<Capture> for MemFile {
	fn from(c: Capture) -> Self {
		Self::Capture(c)
	}
}

/// A memory object rebuilt from its [`MemImage`]; hands out the ends the
/// restored fds held (a pipe counts its readers and writers from them).
pub enum MemObj {
	Pipe(Arc<Mutex<PipeState>>),
	Buf(MemBuf),
	Capture(Capture),
}

impl MemObj {
	/// Rebuild from an image; a pipe starts without ends.
	pub fn rebuild(img: MemImage, engine: &Waker) -> Self {
		match img {
			MemImage::Pipe { buf, waiting } => {
				let waiters = if waiting {
					vec![engine.clone()]
				} else {
					Vec::new()
				};
				Self::Pipe(Arc::new(Mutex::new(PipeState {
					buf: buf.into(),
					waiters,
					..PipeState::default()
				})))
			},
			MemImage::Buf { data, pos } => {
				Self::Buf(MemBuf { data: data.into(), pos: Arc::new(Mutex::new(pos)) })
			},
			MemImage::Capture { data, limit, passed, in_shell } => {
				Self::Capture(Capture(Arc::new(Mutex::new(CaptureBuf {
					data,
					limit,
					passed,
					in_shell,
				}))))
			},
		}
	}

	/// A new handle to `end`; `None` when the object has no such end.
	pub fn end(&self, end: MemEnd) -> Option<MemFile> {
		match (self, end) {
			(Self::Pipe(s), MemEnd::Read) => {
				s.lock().readers += 1;
				Some(MemFile::PipeRead(PipeReader(Arc::clone(s))))
			},
			(Self::Pipe(s), MemEnd::Write) => {
				s.lock().writers += 1;
				Some(MemFile::PipeWrite(PipeWriter(Arc::clone(s))))
			},
			(Self::Buf(b), MemEnd::Whole) => {
				Some(MemFile::Buf(MemBuf { data: Arc::clone(&b.data), pos: Arc::clone(&b.pos) }))
			},
			(Self::Capture(c), MemEnd::Whole) => Some(MemFile::Capture(c.clone())),
			_ => None,
		}
	}

	/// The capture this object is, if it is one.
	pub fn capture(&self) -> Option<Capture> {
		match self {
			Self::Capture(c) => Some(c.clone()),
			Self::Pipe(_) | Self::Buf(_) => None,
		}
	}
}

impl File for Capture {
	fn poll_read(&mut self, _cx: &mut Context<'_>, _buf: &mut [u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(Err(io::Error::other(crate::bash::fd::BadFd)))
	}

	fn poll_write(&mut self, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
		Poll::Ready(self.0.lock().write(buf).map(|()| buf.len()))
	}

	fn poll_flush(&mut self, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
		Poll::Ready(Ok(()))
	}

	fn seek(&mut self, _pos: SeekFrom) -> io::Result<u64> {
		Err(espipe())
	}

	fn kind(&self) -> FileKind {
		FileKind::Pipe
	}

	fn os_handle(&self) -> Option<OsHandle> {
		None
	}

	fn dup(&self) -> io::Result<Box<dyn File>> {
		Ok(Box::new(self.clone()))
	}
}

/// `ESPIPE`: a pipe cannot seek.
fn espipe() -> io::Error {
	#[cfg(unix)]
	return io::Error::from_raw_os_error(29);
	#[cfg(not(unix))]
	return io::Error::from(io::ErrorKind::NotSeekable);
}

#[cfg(test)]
mod tests {
	use super::*;

	fn cx() -> Context<'static> {
		Context::from_waker(Waker::noop())
	}

	#[test]
	fn pipe_eof_after_last_writer_and_epipe_after_last_reader() {
		let (mut r, mut w) = pipe();
		let w2 = w.dup().unwrap();
		assert!(matches!(w.poll_write(&mut cx(), b"ab"), Poll::Ready(Ok(2))));
		drop(w);
		let mut buf = [0; 4];
		assert!(matches!(r.poll_read(&mut cx(), &mut buf), Poll::Ready(Ok(2))));
		assert!(r.poll_read(&mut cx(), &mut buf).is_pending(), "a duplicated writer keeps it open");
		drop(w2);
		assert!(matches!(r.poll_read(&mut cx(), &mut buf), Poll::Ready(Ok(0))));
		let (r, mut w) = pipe();
		drop(r);
		let Poll::Ready(Err(err)) = w.poll_write(&mut cx(), b"x") else {
			panic!("expected EPIPE");
		};
		assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
	}

	#[test]
	fn full_pipe_pends_and_partially_writes() {
		let (_r, mut w) = pipe();
		let big = vec![7u8; PIPE_CAPACITY + 10];
		assert!(matches!(w.poll_write(&mut cx(), &big), Poll::Ready(Ok(n)) if n == PIPE_CAPACITY));
		assert!(w.poll_write(&mut cx(), b"x").is_pending());
	}

	#[test]
	fn capture_past_its_limit_keeps_nothing_and_breaks_its_writers() {
		let mut c = Capture::new(4);
		let mut dup = c.dup().unwrap();
		assert!(matches!(c.poll_write(&mut cx(), b"abc"), Poll::Ready(Ok(3))));
		assert!(matches!(dup.poll_write(&mut cx(), b"d"), Poll::Ready(Ok(1))));
		assert_eq!(c.passed_limit(), None, "4 bytes are within a limit of 4");
		let Poll::Ready(Err(err)) = dup.poll_write(&mut cx(), b"e") else {
			panic!("expected EPIPE past the limit");
		};
		assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
		assert_eq!(c.passed_limit(), Some(4));
		assert!(c.take().is_empty(), "the bytes held were dropped");
		let Poll::Ready(Err(err)) = c.poll_write(&mut cx(), b"") else {
			panic!("every later write fails");
		};
		assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
		c.append(b"x");
		assert!(c.take().is_empty(), "an append past the limit keeps nothing");
	}

	#[test]
	fn capture_image_keeps_its_limit_and_its_refusal() {
		let c = Capture::in_shell(4);
		c.append(b"ab");
		let MemObj::Capture(mut back) = MemObj::rebuild(c.image(), Waker::noop()) else {
			panic!("a capture rebuilds as a capture");
		};
		back.append(b"cde");
		assert_eq!(back.passed_limit(), Some(4), "the limit came back with the image");
		let Poll::Ready(Err(err)) = back.poll_write(&mut cx(), b"") else {
			panic!("every later write fails");
		};
		assert_eq!(err.kind(), io::ErrorKind::FileTooLarge, "the shell's own came back as such");
		let MemObj::Capture(again) = MemObj::rebuild(back.image(), Waker::noop()) else {
			panic!("a capture rebuilds as a capture");
		};
		assert_eq!(again.passed_limit(), Some(4), "the refusal came back with the image");
		assert!(again.take().is_empty());
	}

	// `${ cmd; }` captures the shell's own stdout: `EPIPE` there would end
	// the shell (its virtual SIGPIPE), so its refusal is `EFBIG`.
	#[test]
	fn the_shells_own_capture_refuses_with_efbig() {
		let mut c = Capture::in_shell(4);
		assert!(matches!(c.poll_write(&mut cx(), b"abcd"), Poll::Ready(Ok(4))));
		let Poll::Ready(Err(err)) = c.poll_write(&mut cx(), b"e") else {
			panic!("expected a failure past the limit");
		};
		assert_eq!(err.kind(), io::ErrorKind::FileTooLarge);
		assert_eq!(c.passed_limit(), Some(4));
		assert!(c.take().is_empty());
	}

	// The room a capture keeps stays within its limit: a growth that would
	// double past it stops at it.
	#[test]
	fn capture_room_stays_within_its_limit() {
		let c = Capture::new(10);
		c.append(b"12345678");
		c.append(b"9");
		assert!(c.0.lock().data.capacity() <= 10, "{}", c.0.lock().data.capacity());
		c.append(b"0");
		assert_eq!(c.passed_limit(), None);
		assert_eq!(c.take(), b"1234567890");
	}

	#[test]
	fn membuf_dups_share_the_offset() {
		let mut a = MemBuf::new(&b"hello"[..]);
		let mut b = a.dup().unwrap();
		let mut buf = [0; 2];
		let _ = a.poll_read(&mut cx(), &mut buf);
		let _ = b.poll_read(&mut cx(), &mut buf);
		assert_eq!(&buf, b"ll");
		assert_eq!(a.seek(SeekFrom::Current(-1)).unwrap(), 3);
	}
}
