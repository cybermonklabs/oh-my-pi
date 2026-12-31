//! Open file handles: host files and provider-owned handles.

use std::{
	fmt,
	io::{self, Read, Seek, SeekFrom, Write},
	path::Path,
	sync::Arc,
	time::Duration,
};

use async_trait::async_trait;
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use crate::{
	error::unsupported,
	metadata::Metadata,
	native,
	pool::{Access, Description, Opened, Pool},
	runtime::{CloseTicket, CloseTracker, Scope, block_on, offload, park_on},
	types::{FileId, FileTime, Permissions},
};

/// Chunk size for whole-file reads and copies through provider handles.
pub(crate) const COPY_CHUNK: usize = 64 * 1024;

/// A provider's open file.
///
/// The handle owns its cursor; every method takes `&self` because
/// [`File::try_clone`] shares one handle (and therefore one position) between
/// clones, like `dup`. [`FileHandle::close`] runs exactly once, when the last
/// clone is closed or dropped.
#[async_trait]
pub trait FileHandle: Send + Sync + fmt::Debug + 'static {
	/// Reads at the cursor; `Ok(0)` is end of file.
	async fn read(&self, buf: &mut [u8]) -> io::Result<usize>;

	/// Writes at the cursor (at end of file for append handles).
	async fn write(&self, buf: &[u8]) -> io::Result<usize>;

	/// Moves the cursor; unseekable streams return an error.
	async fn seek(&self, pos: SeekFrom) -> io::Result<u64>;

	async fn metadata(&self) -> io::Result<Metadata>;

	/// Pushes buffered writes to the provider; errors must surface here.
	async fn flush(&self) -> io::Result<()> {
		Ok(())
	}

	async fn set_len(&self, _size: u64) -> io::Result<()> {
		Err(unsupported("set_len"))
	}

	async fn set_permissions(&self, _permissions: Permissions) -> io::Result<()> {
		Err(unsupported("set_permissions"))
	}

	async fn set_times(&self, _accessed: FileTime, _modified: FileTime) -> io::Result<()> {
		Err(unsupported("set_times"))
	}

	async fn sync_all(&self) -> io::Result<()> {
		self.flush().await
	}

	async fn sync_data(&self) -> io::Result<()> {
		self.sync_all().await
	}

	/// Whether another process holds a conflicting advisory write lock.
	async fn is_locked(&self) -> io::Result<bool> {
		Err(unsupported("lock query"))
	}

	/// Commits and releases the handle. Never cancelled.
	async fn close(&self) -> io::Result<()> {
		self.flush().await
	}
}

/// An open file: a host [`std::fs::File`] or a provider [`FileHandle`].
///
/// Implements [`Read`], [`Write`], and [`Seek`] (also for `&File`) plus
/// `*_async` equivalents. Synchronous I/O on provider handles is for blocking
/// workers and foreign threads; async code must use the `*_async` methods.
pub struct File {
	repr:        Repr,
	/// Cancellation of the facade that opened this host file: once it fires,
	/// reads fail with [`crate::cancelled`]. Provider files keep theirs in
	/// [`Shared`].
	read_cancel: Option<HostCancel>,
	/// A write to this host file can wait in the kernel (a pipe, FIFO,
	/// socket or terminal): async writes run off the runtime worker. Decided
	/// once, from the file's type when it was wrapped.
	writes_wait: bool,
}

/// Whether a write to `file` can wait for a reader: anything but a regular
/// file, a directory or a block device. Unknown counts as waiting.
fn writes_can_wait(file: &std::fs::File) -> bool {
	let Ok(meta) = file.metadata() else {
		return true;
	};
	let kind = meta.file_type();
	#[cfg(unix)]
	let block = {
		use std::os::unix::fs::FileTypeExt as _;
		kind.is_block_device()
	};
	#[cfg(not(unix))]
	let block = false;
	!(kind.is_file() || kind.is_dir() || block)
}

/// How reads of a host file opened through a cancellable facade observe its
/// token.
#[derive(Clone)]
pub(crate) struct HostCancel {
	token: CancellationToken,
	/// Reads of the file can block for as long as no data arrives (see
	/// [`reads_can_block`]): such a read first waits for readiness in short
	/// slices, checking the token.
	#[cfg(unix)]
	poll:  bool,
}

impl HostCancel {
	/// For a regular file, whose reads never wait for data.
	pub(crate) const fn regular(token: CancellationToken) -> Self {
		Self {
			token,
			#[cfg(unix)]
			poll: false,
		}
	}

	/// Fails with [`crate::cancelled`] once the token has fired.
	pub(crate) fn check(&self) -> io::Result<()> {
		if self.token.is_cancelled() {
			Err(crate::cancelled())
		} else {
			Ok(())
		}
	}

	#[cfg_attr(not(unix), allow(clippy::missing_const_for_fn, reason = "const only off Unix"))]
	fn for_file(token: CancellationToken, file: &std::fs::File) -> Self {
		#[cfg(not(unix))]
		let _ = file;
		Self {
			token,
			// A failed `fstat` leaves reads as they were: unpolled.
			#[cfg(unix)]
			poll: file.metadata().is_ok_and(|meta| reads_can_block(&meta)),
		}
	}
}

/// How long one readiness wait lasts before cancellation is checked again.
pub const POLL_SLICE: Duration = Duration::from_millis(100);

/// Whether one read of a host file with `meta` can block until data arrives,
/// so a cancellable read must first wait for readiness.
///
/// True for a pipe, FIFO, terminal, socket or device, but not for a regular
/// file or the null device. A read of the null device returns EOF at once,
/// yet `poll` never reports it readable on macOS and the BSDs, so a readiness
/// wait would last until cancellation.
#[cfg(unix)]
pub fn reads_can_block(meta: &std::fs::Metadata) -> bool {
	use std::os::unix::fs::{FileTypeExt, MetadataExt};
	let kind = meta.file_type();
	!(kind.is_file() || kind.is_char_device() && *NULL_DEVICE_RDEV == Some(meta.rdev()))
}

/// [`reads_can_block`] for an open descriptor; `true` when `fstat` fails.
#[cfg(unix)]
pub fn fd_reads_can_block(fd: std::os::fd::BorrowedFd<'_>) -> bool {
	use std::os::fd::AsRawFd;
	let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
	// SAFETY: `stat` is valid for writes of one `struct stat`; `fd` is borrowed
	// from a live descriptor for the call.
	if unsafe { libc::fstat(fd.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
		return true;
	}
	// SAFETY: a successful `fstat` filled the whole struct.
	let stat = unsafe { stat.assume_init() };
	let kind = stat.st_mode & libc::S_IFMT;
	#[allow(clippy::unnecessary_cast, reason = "`dev_t` is `i32` on macOS")]
	let rdev = stat.st_rdev as u64;
	!(kind == libc::S_IFREG || kind == libc::S_IFCHR && *NULL_DEVICE_RDEV == Some(rdev))
}

/// The device id of `/dev/null`; `None` when it cannot be stat'd, so no file
/// counts as the null device.
#[cfg(unix)]
static NULL_DEVICE_RDEV: std::sync::LazyLock<Option<u64>> = std::sync::LazyLock::new(|| {
	use std::os::unix::fs::MetadataExt;
	std::fs::metadata("/dev/null").ok().map(|meta| meta.rdev())
});

/// Waits until a read of `fd` would not block, checking `is_cancelled` every
/// [`POLL_SLICE`]; fails with [`crate::cancelled`] once it is.
#[cfg(unix)]
pub fn wait_readable(
	fd: std::os::fd::BorrowedFd<'_>,
	is_cancelled: impl Fn() -> bool,
) -> io::Result<()> {
	loop {
		if is_cancelled() {
			return Err(crate::cancelled());
		}
		match readable_within(fd, POLL_SLICE) {
			Ok(true) => return Ok(()),
			Ok(false) => {},
			Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
			Err(error) => return Err(error),
		}
	}
}

/// Waits until a read of the Windows pipe `file` would not block, checking
/// `is_cancelled` at least every [`POLL_SLICE`]; fails with
/// [`crate::cancelled`] once it is.
///
/// An empty pipe is re-peeked after a sleep that starts at 1 ms and doubles up
/// to [`POLL_SLICE`]: a fixed 100 ms sleep let a writer fill the pipe buffer
/// and block for most of each slice, capping a pipeline that drains faster
/// than its producer writes at one buffer per slice.
///
/// Anonymous and named Windows pipes have no pollable descriptor, so peeking is
/// the only readiness probe. The caller classifies the handle once
/// (`crate::reads_can_block`'s counterpart) rather than peeking before every
/// read, and any peek failure counts as ready: a handle `GetFileType` reports
/// as `FILE_TYPE_PIPE` can still be a socket, a server end with no client yet
/// (`ERROR_PIPE_LISTENING`) or a pipe whose writer closed
/// (`ERROR_BROKEN_PIPE`). None of those turns a read that would have worked
/// into an error, so the read reports the real result.
#[cfg(windows)]
pub fn wait_pipe_readable(file: &std::fs::File, is_cancelled: impl Fn() -> bool) -> io::Result<()> {
	use std::os::windows::io::AsRawHandle as _;

	use windows_sys::Win32::System::Pipes::PeekNamedPipe;

	let mut pause = Duration::from_millis(1);
	loop {
		if is_cancelled() {
			return Err(crate::cancelled());
		}
		let mut available = 0u32;
		// SAFETY: `file` owns the handle for the whole call, and only
		// `available` is written.
		let ready = unsafe {
			PeekNamedPipe(
				file.as_raw_handle(),
				std::ptr::null_mut(),
				0,
				std::ptr::null_mut(),
				&raw mut available,
				std::ptr::null_mut(),
			)
		};
		if ready == 0 || available > 0 {
			return Ok(());
		}
		std::thread::sleep(pause);
		pause = (pause * 2).min(POLL_SLICE);
	}
}

/// Waits until the Windows console input `file` holds input, checking
/// `is_cancelled` at least every [`POLL_SLICE`]; fails with
/// [`crate::cancelled`] once it is.
///
/// A console read blocks in the console's line editor until a line ends
/// (with line input off, until a key is pressed), and no cancel reaches it:
/// `CancelSynchronousIo` ends the caller's request, but the console goes on
/// with the line and drops it when it ends (microsoft/terminal#12143). So
/// the read starts only once there is input: a key press that gives a
/// character or Enter ([`is_console_input`]). A console input handle is
/// signalled while its buffer holds any record, also records that are no
/// input (key releases, presses of Shift, Ctrl, Alt or another key that
/// gives no character, and focus, menu, mouse and buffer-size events), and
/// a read started on those would block before anything is typed. The wait
/// leaves them queued, for the read that follows to consume as it always
/// did, and peeks again after a pause that starts at 1 ms and doubles up to
/// [`POLL_SLICE`]: taking them off would race any other reader of the
/// console, whose record the removal could take instead, or block in the
/// removal when that reader emptied the buffer first. Once there is input
/// the read runs as before: a cancel while a line is partly typed takes
/// effect when the line ends. A line-input read that took part of a line
/// leaves the rest with the console, where no record shows it:
/// [`ConsoleReads`] skips the wait for that rest. Once input shows the
/// wait checks `is_cancelled` again, so a cancel that came while it looked
/// leaves that input to the console's next reader. Any probe failure counts
/// as ready, so the read reports the real result.
#[cfg(windows)]
pub fn wait_console_input(file: &std::fs::File, is_cancelled: impl Fn() -> bool) -> io::Result<()> {
	use std::os::windows::io::AsRawHandle as _;

	use windows_sys::Win32::{
		Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
		System::{
			Console::{GetNumberOfConsoleInputEvents, INPUT_RECORD, PeekConsoleInputW},
			Threading::WaitForSingleObject,
		},
	};

	let handle = file.as_raw_handle();
	let mut records: Vec<INPUT_RECORD> = Vec::new();
	let mut pause = Duration::from_millis(1);
	loop {
		if is_cancelled() {
			return Err(crate::cancelled());
		}
		// SAFETY: `file` owns the handle for the whole call.
		let waited = unsafe { WaitForSingleObject(handle, pause.as_millis() as u32) };
		if waited == WAIT_TIMEOUT {
			pause = (pause * 2).min(POLL_SLICE);
			continue;
		}
		if waited != WAIT_OBJECT_0 {
			return Ok(());
		}
		let mut queued = 0u32;
		// SAFETY: `file` owns the handle; only `queued` is written.
		if unsafe { GetNumberOfConsoleInputEvents(handle, &raw mut queued) } == 0 {
			return Ok(());
		}
		// Every queued record, so input behind many that are none is seen.
		// SAFETY: `INPUT_RECORD` is plain data, for which all zeros is a value.
		records.resize(queued.max(1) as usize, unsafe { std::mem::zeroed() });
		let mut peeked = 0u32;
		let room = u32::try_from(records.len()).unwrap_or(u32::MAX);
		// SAFETY: `records` holds `room` records or more; only it and
		// `peeked` are written.
		if unsafe { PeekConsoleInputW(handle, records.as_mut_ptr(), room, &raw mut peeked) } == 0 {
			return Ok(());
		}
		if records[..peeked as usize].iter().any(is_console_input) {
			// A cancel that came after the last check, while the wait looked,
			// leaves the input to the console's next reader.
			if is_cancelled() {
				return Err(crate::cancelled());
			}
			return Ok(());
		}
		std::thread::sleep(pause);
		pause = (pause * 2).min(POLL_SLICE);
	}
}

/// The reads of Windows console input ([`ConsoleReads::read`]):
/// [`wait_console_input`] before each, except when the last read of the same
/// console input took only part of a line.
///
/// With line input on, a read returns at most the bytes asked for; the rest
/// of the line stays with the console input object the read went to, which
/// every duplicate of its handle reads, and not as input records. So the
/// handle is not signalled, and the wait would hold the next read, which
/// takes that rest at once, until new input came: `dd bs=1` on `xy` and one
/// Enter got `x`, then waited, and so did a second `dd bs=1 count=1`, whose
/// stdin is another duplicate of the same handle. A read that filled its
/// buffer with bytes not ending a line, on a console in line input, therefore
/// lets the next read of that object go without the wait, through any of its
/// handles and any `ConsoleReads`. A line ends with `\n`, or with `\r` alone
/// when processed input is off. With line input off a read takes queued
/// records, so what it left stays queued and the wait sees it.
///
/// The object is kept process-wide, one at a time. Another reader of it,
/// such as a child process, that takes the rest leaves it kept: the next
/// read here then starts at once, and a cancel takes effect when its line
/// ends.
#[cfg(windows)]
#[derive(Clone, Debug)]
pub struct ConsoleReads {
	/// A duplicate handle of the console input whose last read left the rest
	/// of a line.
	rest: &'static std::sync::Mutex<Option<std::os::windows::io::OwnedHandle>>,
}

/// The console input whose last read left the rest of a line
/// ([`ConsoleReads`]).
#[cfg(windows)]
static REST_OF_A_LINE: std::sync::Mutex<Option<std::os::windows::io::OwnedHandle>> =
	std::sync::Mutex::new(None);

#[cfg(windows)]
impl Default for ConsoleReads {
	fn default() -> Self {
		Self { rest: &REST_OF_A_LINE }
	}
}

#[cfg(windows)]
impl ConsoleReads {
	/// Reads `file` into `buf` once it holds input ([`wait_console_input`],
	/// checking `is_cancelled`), or at once when the last read of the same
	/// console input left the rest of its line and `is_cancelled` does not
	/// hold.
	pub fn read(
		&mut self,
		file: &std::fs::File,
		buf: &mut [u8],
		is_cancelled: impl Fn() -> bool,
	) -> io::Result<usize> {
		use std::os::windows::io::{AsRawHandle as _, OwnedHandle};

		use windows_sys::Win32::System::Console::{
			ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT, GetConsoleMode,
		};

		if !self.holds_rest(file) {
			wait_console_input(file, is_cancelled)?;
		} else if is_cancelled() {
			return Err(crate::cancelled());
		}
		let mut reader = file;
		let count = reader.read(buf)?;
		let mut mode = 0;
		// SAFETY: `file` owns the handle; only `mode` is written.
		let got = unsafe { GetConsoleMode(file.as_raw_handle(), &raw mut mode) };
		let line_end = if mode & ENABLE_PROCESSED_INPUT != 0 {
			b'\n'
		} else {
			b'\r'
		};
		let left_rest = got != 0
			&& mode & ENABLE_LINE_INPUT != 0
			&& count == buf.len()
			&& buf[..count].last().is_some_and(|&byte| byte != line_end);
		let mut kept = self
			.rest
			.lock()
			.unwrap_or_else(std::sync::PoisonError::into_inner);
		if left_rest {
			*kept = file.try_clone().ok().map(OwnedHandle::from);
		} else if kept.as_ref().is_some_and(|held| same_object(held, file)) {
			*kept = None;
		}
		Ok(count)
	}

	/// Whether the last read of `file`'s console input left the rest of a
	/// line.
	fn holds_rest(&self, file: &std::fs::File) -> bool {
		self
			.rest
			.lock()
			.unwrap_or_else(std::sync::PoisonError::into_inner)
			.as_ref()
			.is_some_and(|held| same_object(held, file))
	}
}

/// Whether `held` and `file` are handles of one object.
#[cfg(windows)]
fn same_object(held: &std::os::windows::io::OwnedHandle, file: &std::fs::File) -> bool {
	use std::os::windows::io::AsRawHandle as _;

	use windows_sys::Win32::Foundation::CompareObjectHandles;

	// SAFETY: both handles are open for the whole call.
	unsafe { CompareObjectHandles(held.as_raw_handle(), file.as_raw_handle()) != 0 }
}

/// Whether `record` is console input a read takes: a key press that gives a
/// character, or Enter. A press of a modifier alone (Shift, Ctrl, Alt) or of
/// a key that gives no character (an arrow, a function key) is none.
#[cfg(windows)]
fn is_console_input(record: &windows_sys::Win32::System::Console::INPUT_RECORD) -> bool {
	use windows_sys::Win32::System::Console::KEY_EVENT;
	/// Enter's virtual-key code (`VK_RETURN`).
	const VK_RETURN: u16 = 0x0d;
	if u32::from(record.EventType) != KEY_EVENT {
		return false;
	}
	// Alt's virtual-key code (`VK_MENU`): its release ends an Alt+numpad
	// entry and carries the character entered.
	const VK_MENU: u16 = 0x12;
	// SAFETY: `EventType` says `KeyEvent` is the union's field, and both
	// members of `uChar` are a `u16`.
	let (down, key, character) = unsafe {
		let key = &record.Event.KeyEvent;
		(key.bKeyDown != 0, key.wVirtualKeyCode, key.uChar.UnicodeChar)
	};
	// The console's own reader (GetChar) takes a character from a press, and
	// from the release of Alt that ends an Alt+numpad entry.
	((down || key == VK_MENU) && character != 0) || (down && key == VK_RETURN)
}

/// Waits up to `timeout` for a read of `fd` not to block; `false` once
/// `timeout` passed.
///
/// A read does not block once data, EOF or an error is pending. A zero
/// `timeout` checks without waiting. A signal ends the wait with
/// [`io::ErrorKind::Interrupted`].
///
/// This is `poll(POLLIN)`, except on macOS, where `poll` and kqueue report a
/// FIFO's data but never its end: once every writer has closed, a read returns
/// EOF at once, yet the FIFO never polls readable, so a builtin `cat < fifo`
/// waited until it was cancelled. `select` reports it.
#[cfg(unix)]
pub fn readable_within(fd: std::os::fd::BorrowedFd<'_>, timeout: Duration) -> io::Result<bool> {
	cfg_select! {
		target_os = "macos" => select_readable(fd, timeout),
		_ => poll_readable(fd, timeout),
	}
}

/// [`readable_within`] by `poll`.
#[cfg(all(unix, not(target_os = "macos")))]
fn poll_readable(fd: std::os::fd::BorrowedFd<'_>, timeout: Duration) -> io::Result<bool> {
	use std::os::fd::AsRawFd;
	let mut pfd = libc::pollfd { fd: fd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
	// Rounded up, so a wait shorter than a millisecond does not spin.
	let timeout_ms = i32::try_from(timeout.as_micros().div_ceil(1000)).unwrap_or(i32::MAX);
	// SAFETY: one `pollfd` valid for the call; `fd` is borrowed from a live
	// descriptor for the whole call.
	match unsafe { libc::poll(&mut pfd, 1, timeout_ms) } {
		..0 => Err(io::Error::last_os_error()),
		ready => Ok(ready > 0),
	}
}

/// [`readable_within`] by `select`, in its `_DARWIN_UNLIMITED_SELECT` form:
/// the plain one fails with `EINVAL` for a descriptor at or above
/// `FD_SETSIZE`, which a busy host process reaches.
#[cfg(target_os = "macos")]
fn select_readable(fd: std::os::fd::BorrowedFd<'_>, timeout: Duration) -> io::Result<bool> {
	use std::os::fd::AsRawFd;

	unsafe extern "C" {
		/// `select` for sets of any length: a set is a bitmap of 32-bit words,
		/// descriptor `n` at bit `n % 32` of word `n / 32`, and the call reads
		/// as many words as `nfds` bits need.
		#[link_name = "select$DARWIN_EXTSN"]
		fn select_unlimited(
			nfds: libc::c_int,
			readfds: *mut u32,
			writefds: *mut u32,
			errorfds: *mut u32,
			timeout: *mut libc::timeval,
		) -> libc::c_int;
	}
	/// Words of a set holding `FD_SETSIZE` (1024) descriptors.
	const INLINE_WORDS: usize = 32;
	/// The longest wait `select` accepts; above it, it fails with `EINVAL`.
	const MAX_SECS: u64 = 100_000_000;

	let raw = fd.as_raw_fd();
	// A borrowed descriptor is never negative.
	let index = raw.unsigned_abs() as usize;
	let (word, bit) = (index / 32, index % 32);
	let mut inline = [0_u32; INLINE_WORDS];
	let mut heap = Vec::new();
	let set = if word < INLINE_WORDS {
		&mut inline[..=word]
	} else {
		heap.resize(word + 1, 0);
		heap.as_mut_slice()
	};
	set[word] = 1 << bit;
	let mut timeval = libc::timeval {
		tv_sec:  libc::time_t::try_from(timeout.as_secs().min(MAX_SECS)).unwrap_or(libc::time_t::MAX),
		// Below one million, so it fits.
		tv_usec: timeout.subsec_micros().cast_signed(),
	};
	// SAFETY: `set` holds the `raw + 1` bits `nfds` names, the other sets are
	// absent, and `timeval` is valid for the call; `fd` is borrowed from a live
	// descriptor for the whole call.
	let ready = unsafe {
		select_unlimited(
			raw + 1,
			set.as_mut_ptr(),
			std::ptr::null_mut(),
			std::ptr::null_mut(),
			&mut timeval,
		)
	};
	if ready < 0 {
		Err(io::Error::last_os_error())
	} else {
		Ok(ready > 0)
	}
}

/// Bytes one [`read_to_end_sized`] step reads into, at most; the buffer's
/// spare capacity is zeroed one step at a time, never all at once.
const READ_STEP: usize = 256 * 1024;

/// Reads `file` (a host file) through [`HostReader`] when `cancel` is set.
pub(crate) fn read_host<T>(
	file: &std::fs::File,
	cancel: Option<&HostCancel>,
	read: impl FnOnce(&mut dyn Read) -> io::Result<T>,
) -> io::Result<T> {
	match cancel {
		Some(cancel) => read(&mut HostReader { file, cancel }),
		None => read(&mut host(file)),
	}
}

/// Like std's `impl Read for &File`, reserves the `left` bytes between the
/// position and the end first (`None` for pipes and devices, which have no
/// length), so a whole-file read takes one allocation of the right size
/// instead of growing by doubling.
pub(crate) fn read_to_end_sized(
	reader: &mut impl Read,
	left: Option<u64>,
	buf: &mut Vec<u8>,
) -> io::Result<usize> {
	if let Some(left) = left
		.and_then(|left| usize::try_from(left).ok())
		.filter(|&left| left > 0)
	{
		buf.try_reserve_exact(left)
			.map_err(|_| io::Error::from(io::ErrorKind::OutOfMemory))?;
	}
	let start = buf.len();
	loop {
		if buf.len() == buf.capacity() {
			// A full buffer may sit exactly at EOF: probe before growing it.
			let mut probe = [0; 32];
			match reader.read(&mut probe) {
				Ok(0) => return Ok(buf.len() - start),
				Ok(n) => buf.extend_from_slice(&probe[..n]),
				Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
				Err(error) => return Err(error),
			}
			continue;
		}
		let filled = buf.len();
		let step = (buf.capacity() - filled).min(READ_STEP);
		buf.resize(filled + step, 0);
		match reader.read(&mut buf[filled..]) {
			Ok(0) => {
				buf.truncate(filled);
				return Ok(filled - start);
			},
			Ok(n) => buf.truncate(filled + n),
			Err(error) if error.kind() == io::ErrorKind::Interrupted => buf.truncate(filled),
			Err(error) => {
				buf.truncate(filled);
				return Err(error);
			},
		}
	}
}

/// A host file whose reads first check the opening facade's cancellation, so
/// std's read loops (`read_to_end`) stop as well as single reads.
struct HostReader<'a> {
	file:   &'a std::fs::File,
	cancel: &'a HostCancel,
}

impl HostReader<'_> {
	/// Waits until a read would not block, checking the token between slices.
	/// A descriptor in non-blocking mode (`dd iflag=nonblock`) does not wait:
	/// its read must return at once, and on Linux a FIFO with no writer
	/// reports no readiness although such a read returns EOF.
	#[cfg(unix)]
	fn wait_readable(&self) -> io::Result<()> {
		use std::os::fd::{AsFd, AsRawFd};
		// SAFETY: the descriptor belongs to the file borrowed for this call.
		let flags = unsafe { libc::fcntl(self.file.as_raw_fd(), libc::F_GETFL) };
		if flags >= 0 && flags & libc::O_NONBLOCK != 0 {
			return Ok(());
		}
		wait_readable(self.file.as_fd(), || self.cancel.token.is_cancelled())
	}

	/// Bytes between the file position and the end.
	fn left(&self) -> Option<u64> {
		let len = self.file.metadata().ok()?.len();
		let position = host(self.file).stream_position().ok()?;
		Some(len.saturating_sub(position))
	}
}

impl Read for HostReader<'_> {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		self.cancel.check()?;
		#[cfg(unix)]
		if self.cancel.poll {
			self.wait_readable()?;
		}
		host(self.file).read(buf)
	}

	fn read_to_end(&mut self, buf: &mut Vec<u8>) -> io::Result<usize> {
		let left = self.left();
		read_to_end_sized(self, left, buf)
	}

	fn read_to_string(&mut self, buf: &mut String) -> io::Result<usize> {
		let mut bytes = Vec::new();
		self.read_to_end(&mut bytes)?;
		append_utf8(buf, bytes)
	}
}

enum Repr {
	Native(std::fs::File),
	/// One open of a host file a unit of work's [`Pool`] shares.
	Pooled(Arc<Opened>),
	Virtual(Arc<Shared>),
}

/// What operations that ignore the file position act on.
enum Target<'a> {
	Host(&'a std::fs::File),
	Provider(&'a Shared),
}

struct Shared {
	/// `None` only after the handle has been closed.
	handle:  Option<Arc<dyn FileHandle>>,
	runtime: Option<Handle>,
	cancel:  Option<CancellationToken>,
	closes:  Option<Arc<CloseTracker>>,
}

impl Shared {
	fn handle(&self) -> &dyn FileHandle {
		match &self.handle {
			Some(handle) => &**handle,
			None => unreachable!("provider file handle used after close"),
		}
	}

	async fn guard<T>(&self, fut: impl Future<Output = io::Result<T>> + Send) -> io::Result<T> {
		Scope::guard(self.cancel.as_ref(), fut).await
	}

	fn run<T>(&self, fut: impl Future<Output = io::Result<T>>) -> io::Result<T> {
		block_on(self.runtime.as_ref(), Scope::guard(self.cancel.as_ref(), fut))
	}
}

impl Drop for Shared {
	fn drop(&mut self) {
		let Some(handle) = self.handle.take() else {
			return;
		};
		// Never block here: a drop may run on a runtime thread whose reactor the
		// provider needs. Closes go to the runtime and are tracked for
		// `drain_closes`; only a thread with no runtime at all closes inline.
		if let Some(runtime) = Handle::try_current().ok().or_else(|| self.runtime.clone()) {
			let ticket = CloseTicket::new(self.closes.clone());
			runtime.spawn(async move {
				let result = handle.close().await;
				ticket.finish(result);
			});
		} else {
			let result = park_on(handle.close());
			if let Some(closes) = &self.closes {
				closes.record(result);
			}
		}
	}
}

impl fmt::Debug for File {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match &self.repr {
			Repr::Native(file) => f.debug_tuple("File::Native").field(file).finish(),
			Repr::Pooled(opened) => f.debug_tuple("File::Pooled").field(&opened.path()).finish(),
			Repr::Virtual(shared) => match &shared.handle {
				Some(handle) => f.debug_tuple("File::Virtual").field(handle).finish(),
				None => f.write_str("File::Virtual(<closed>)"),
			},
		}
	}
}

impl From<std::fs::File> for File {
	fn from(file: std::fs::File) -> Self {
		let writes_wait = writes_can_wait(&file);
		Self { repr: Repr::Native(file), read_cancel: None, writes_wait }
	}
}

/// `&std::fs::File` implements the std I/O traits; returning it by value
/// gives the method call a mutable receiver without `mut` bindings.
pub(crate) const fn host(file: &std::fs::File) -> &std::fs::File {
	file
}

async fn read_to_end_handle(handle: &dyn FileHandle, buf: &mut Vec<u8>) -> io::Result<usize> {
	let start = buf.len();
	let mut chunk = vec![0; COPY_CHUNK];
	loop {
		match handle.read(&mut chunk).await {
			Ok(0) => return Ok(buf.len() - start),
			Ok(n) => buf.extend_from_slice(&chunk[..n]),
			Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
			Err(err) => return Err(err),
		}
	}
}

async fn write_all_handle(handle: &dyn FileHandle, mut buf: &[u8]) -> io::Result<()> {
	while !buf.is_empty() {
		match handle.write(buf).await {
			Ok(0) => {
				return Err(io::Error::new(io::ErrorKind::WriteZero, "failed to write whole buffer"));
			},
			Ok(n) => buf = &buf[n..],
			Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
			Err(err) => return Err(err),
		}
	}
	Ok(())
}

pub(crate) fn append_utf8(buf: &mut String, bytes: Vec<u8>) -> io::Result<usize> {
	let text = String::from_utf8(bytes).map_err(|_| {
		io::Error::new(io::ErrorKind::InvalidData, "stream did not contain valid UTF-8")
	})?;
	buf.push_str(&text);
	Ok(text.len())
}

impl File {
	/// Wraps a provider handle. The current tokio runtime (if any) is captured
	/// to drive synchronous I/O and deferred closes from foreign threads.
	pub fn from_handle(handle: impl FileHandle) -> Self {
		Self::from_arc(Arc::new(handle))
	}

	/// Wraps a shared provider handle; see [`File::from_handle`].
	pub fn from_arc(handle: Arc<dyn FileHandle>) -> Self {
		Self {
			repr:        Repr::Virtual(Arc::new(Shared {
				handle:  Some(handle),
				runtime: Handle::try_current().ok(),
				cancel:  None,
				closes:  None,
			})),
			read_cancel: None,
			writes_wait: false,
		}
	}

	/// Attaches a facade's cancellation token and close tracker to a freshly
	/// opened file. A host file only takes the token, for its reads.
	pub(crate) fn bind(mut self, scope: &Scope) -> Self {
		if let Repr::Native(file) = &self.repr {
			match (&scope.cancel, &mut self.read_cancel) {
				(None, cancel) => *cancel = None,
				(Some(token), Some(cancel)) => cancel.token.clone_from(token),
				(Some(token), cancel) => {
					*cancel = Some(HostCancel::for_file(token.clone(), file));
				},
			}
			return self;
		}
		if let Repr::Virtual(shared) = &mut self.repr
			&& let Some(shared) = Arc::get_mut(shared)
		{
			if shared.cancel.is_none() {
				shared.cancel.clone_from(&scope.cancel);
			}
			if shared.closes.is_none() {
				shared.closes.clone_from(&scope.closes);
			}
		}
		self
	}

	/// [`Self::bind`] for a host file whose type the opener already knows
	/// (`poll`: not a regular file), so binding takes no `fstat`.
	#[cfg(unix)]
	pub(crate) fn bind_host(mut self, token: CancellationToken, poll: bool) -> Self {
		if matches!(self.repr, Repr::Native(_)) {
			self.read_cancel = Some(HostCancel { token, poll });
		}
		self
	}

	/// An open for `access` of the pooled `file`, whose reads observe
	/// `cancel`.
	pub(crate) fn pooled(
		file: Arc<Description>,
		access: Access,
		cancel: Option<CancellationToken>,
	) -> Self {
		Self {
			repr:        Repr::Pooled(Arc::new(Opened::new(file, access))),
			read_cancel: cancel.map(HostCancel::regular),
			writes_wait: false,
		}
	}

	/// This freshly opened host file, opened for `access`, handed to `pool`,
	/// which holds it open for `held`, when it is a regular file; anything
	/// else as it is.
	pub(crate) fn share(self, pool: &Arc<Pool>, path: &Path, held: Access, access: Access) -> Self {
		let Self { repr, read_cancel, writes_wait } = self;
		let repr = match repr {
			Repr::Native(file) => match pool.adopt(file, path, held) {
				Ok(pooled) => Repr::Pooled(Arc::new(Opened::new(pooled, access))),
				Err(file) => Repr::Native(file),
			},
			repr => repr,
		};
		Self { repr, read_cancel, writes_wait }
	}

	/// The host file, for fd-level fast paths (mmap, `lseek`, locks, ...).
	///
	/// A file a unit of work shares ([`crate::Fs::begin_changes`]) first
	/// takes a descriptor of its own, starting at its position: its locks and
	/// offset are nobody else's, and closing the file releases them. `None`
	/// for provider files.
	pub fn native(&self) -> Option<&std::fs::File> {
		match &self.repr {
			Repr::Native(file) => Some(file),
			Repr::Pooled(opened) => opened.claim().ok(),
			Repr::Virtual(_) => None,
		}
	}

	/// The owned host file; see [`Self::native`].
	pub fn into_native(self) -> Result<std::fs::File, Self> {
		match self.repr {
			Repr::Native(file) => Ok(file),
			Repr::Pooled(opened) => opened.into_native().map_err(|opened| Self {
				repr:        Repr::Pooled(opened),
				read_cancel: self.read_cancel,
				writes_wait: self.writes_wait,
			}),
			repr @ Repr::Virtual(_) => {
				Err(Self { repr, read_cancel: self.read_cancel, writes_wait: self.writes_wait })
			},
		}
	}

	pub const fn is_native(&self) -> bool {
		matches!(self.repr, Repr::Native(_) | Repr::Pooled(_))
	}

	/// A second handle sharing this one's position (`dup`).
	pub fn try_clone(&self) -> io::Result<Self> {
		Ok(Self {
			repr:        match &self.repr {
				Repr::Native(file) => Repr::Native(file.try_clone()?),
				Repr::Pooled(opened) => Repr::Pooled(Arc::clone(opened)),
				Repr::Virtual(shared) => Repr::Virtual(Arc::clone(shared)),
			},
			read_cancel: self.read_cancel.clone(),
			writes_wait: self.writes_wait,
		})
	}

	fn target(&self) -> Target<'_> {
		match &self.repr {
			Repr::Native(file) => Target::Host(file),
			Repr::Pooled(opened) => Target::Host(opened.host()),
			Repr::Virtual(shared) => Target::Provider(shared),
		}
	}

	/// Whether the facade that opened this file has been cancelled. For
	/// callers that work on the descriptor directly (`splice`, `mmap`) and so
	/// bypass the reads that fail once it is.
	pub fn is_cancelled(&self) -> bool {
		match &self.repr {
			Repr::Native(_) | Repr::Pooled(_) => self
				.read_cancel
				.as_ref()
				.is_some_and(|cancel| cancel.token.is_cancelled()),
			Repr::Virtual(shared) => shared
				.cancel
				.as_ref()
				.is_some_and(CancellationToken::is_cancelled),
		}
	}

	pub fn metadata(&self) -> io::Result<Metadata> {
		match self.target() {
			Target::Host(file) => native::file_metadata(file),
			Target::Provider(shared) => shared.run(shared.handle().metadata()),
		}
	}

	pub fn set_len(&self, size: u64) -> io::Result<()> {
		match &self.repr {
			Repr::Native(file) => file.set_len(size),
			Repr::Pooled(opened) => opened.set_len(size),
			Repr::Virtual(shared) => shared.run(shared.handle().set_len(size)),
		}
	}

	pub fn set_permissions(&self, permissions: Permissions) -> io::Result<()> {
		match self.target() {
			Target::Host(file) => native::file_set_permissions(file, permissions),
			Target::Provider(shared) => shared.run(shared.handle().set_permissions(permissions)),
		}
	}

	/// `futimens`: [`FileTime::Omit`] leaves a timestamp, [`FileTime::Now`]
	/// uses the filesystem clock.
	pub fn set_times(
		&self,
		accessed: impl Into<FileTime>,
		modified: impl Into<FileTime>,
	) -> io::Result<()> {
		let (accessed, modified) = (accessed.into(), modified.into());
		match self.target() {
			Target::Host(file) => native::file_set_times(file, accessed, modified),
			Target::Provider(shared) => shared.run(shared.handle().set_times(accessed, modified)),
		}
	}

	pub fn sync_all(&self) -> io::Result<()> {
		match self.target() {
			Target::Host(file) => file.sync_all(),
			Target::Provider(shared) => shared.run(shared.handle().sync_all()),
		}
	}

	pub fn sync_data(&self) -> io::Result<()> {
		match self.target() {
			Target::Host(file) => file.sync_data(),
			Target::Provider(shared) => shared.run(shared.handle().sync_data()),
		}
	}

	/// Identity of the open object; `Unsupported` when the provider has none.
	pub fn file_id(&self) -> io::Result<FileId> {
		match self.target() {
			Target::Host(file) => native::file_id_of(file),
			Target::Provider(_) => self
				.metadata()?
				.file_id()
				.ok_or_else(|| unsupported("file identity")),
		}
	}

	/// Whether another process holds a conflicting advisory write lock
	/// (`F_GETLK`).
	pub fn is_locked(&self) -> io::Result<bool> {
		match self.target() {
			Target::Host(file) => native::file_is_locked(file),
			Target::Provider(shared) => shared.run(shared.handle().is_locked()),
		}
	}

	/// Closes this handle and reports errors that dropping would lose. The last
	/// clone closes the provider handle; earlier clones only flush it. A
	/// pooled file closes once no open and no pool holds it.
	pub fn close(self) -> io::Result<()> {
		match self.repr {
			Repr::Native(file) => native::close(file),
			Repr::Pooled(opened) => opened.close(),
			Repr::Virtual(shared) => match Arc::try_unwrap(shared) {
				Ok(mut shared) => {
					let handle = shared.handle.take();
					match handle {
						Some(handle) => block_on(shared.runtime.as_ref(), handle.close()),
						None => Ok(()),
					}
				},
				Err(shared) => shared.run(shared.handle().flush()),
			},
		}
	}

	/// A synchronous read that also fails with [`crate::cancelled`] once
	/// `cancel` fires, for a reader whose cancellation is narrower than that of
	/// the facade that opened the file (a `timeout` operand reading a redirect
	/// its outer command opened). A provider read is raced against `cancel`; a
	/// host read checks it first, then reads as [`Read::read`] does.
	pub fn read_until_cancelled(
		&self,
		buf: &mut [u8],
		cancel: &CancellationToken,
	) -> io::Result<usize> {
		if cancel.is_cancelled() {
			return Err(crate::cancelled());
		}
		match &self.repr {
			Repr::Native(file) => {
				read_host(file, self.read_cancel.as_ref(), |reader| reader.read(buf))
			},
			Repr::Pooled(opened) => {
				opened.reading(self.read_cancel.as_ref(), |reader| reader.read(buf))
			},
			Repr::Virtual(shared) => shared.run(Scope::guard(Some(cancel), shared.handle().read(buf))),
		}
	}

	pub async fn read_async(&self, buf: &mut [u8]) -> io::Result<usize> {
		match &self.repr {
			Repr::Native(file) => {
				read_host(file, self.read_cancel.as_ref(), |reader| reader.read(buf))
			},
			Repr::Pooled(opened) => {
				opened.reading(self.read_cancel.as_ref(), |reader| reader.read(buf))
			},
			Repr::Virtual(shared) => shared.guard(shared.handle().read(buf)).await,
		}
	}

	/// A host file whose writes can wait (a pipe, FIFO, socket or terminal)
	/// is written off the runtime worker (see [`offload`]); a regular file
	/// is written inline.
	pub async fn write_async(&self, buf: &[u8]) -> io::Result<usize> {
		match &self.repr {
			Repr::Native(file) if self.writes_wait => {
				let (file, bytes) = (file.try_clone()?, buf.to_vec());
				offload(move || host(&file).write(&bytes)).await
			},
			Repr::Native(file) => host(file).write(buf),
			Repr::Pooled(opened) => opened.writing(|writer| writer.write(buf)),
			Repr::Virtual(shared) => shared.guard(shared.handle().write(buf)).await,
		}
	}

	/// As [`File::write_async`], for the whole of `buf`.
	pub async fn write_all_async(&self, buf: &[u8]) -> io::Result<()> {
		match &self.repr {
			Repr::Native(file) if self.writes_wait => {
				let (file, bytes) = (file.try_clone()?, buf.to_vec());
				offload(move || host(&file).write_all(&bytes)).await
			},
			Repr::Native(file) => host(file).write_all(buf),
			Repr::Pooled(opened) => opened.writing(|writer| writer.write_all(buf)),
			Repr::Virtual(shared) => shared.guard(write_all_handle(shared.handle(), buf)).await,
		}
	}

	/// A host file bound to a token is read off the runtime worker (see
	/// [`offload`]): the read never yields while it reads (`/dev/zero` never
	/// ends) or waits for data, so on the worker it would hold the very task
	/// that cancels it.
	pub async fn read_to_end_async(&self, buf: &mut Vec<u8>) -> io::Result<usize> {
		match (&self.repr, &self.read_cancel) {
			(Repr::Native(file), None) => host(file).read_to_end(buf),
			(Repr::Pooled(opened), None) => opened.reading(None, |reader| reader.read_to_end(buf)),
			(Repr::Native(_) | Repr::Pooled(_), Some(_)) => {
				let file = self.try_clone()?;
				let (bytes, result) = offload(move || {
					let mut bytes = Vec::new();
					let result = (&file).read_to_end(&mut bytes);
					Ok((bytes, result))
				})
				.await?;
				if buf.is_empty() {
					*buf = bytes;
				} else {
					buf.extend_from_slice(&bytes);
				}
				result
			},
			(Repr::Virtual(shared), _) => shared.guard(read_to_end_handle(shared.handle(), buf)).await,
		}
	}

	/// See [`Self::read_to_end_async`].
	pub async fn read_to_string_async(&self, buf: &mut String) -> io::Result<usize> {
		match &self.repr {
			Repr::Native(file) if self.read_cancel.is_none() => host(file).read_to_string(buf),
			_ => {
				let mut bytes = Vec::new();
				self.read_to_end_async(&mut bytes).await?;
				append_utf8(buf, bytes)
			},
		}
	}

	pub async fn flush_async(&self) -> io::Result<()> {
		match &self.repr {
			Repr::Native(_) | Repr::Pooled(_) => Ok(()),
			Repr::Virtual(shared) => shared.guard(shared.handle().flush()).await,
		}
	}

	pub async fn seek_async(&self, pos: SeekFrom) -> io::Result<u64> {
		match &self.repr {
			Repr::Native(file) => host(file).seek(pos),
			Repr::Pooled(opened) => opened.seek(pos),
			Repr::Virtual(shared) => shared.guard(shared.handle().seek(pos)).await,
		}
	}

	pub async fn metadata_async(&self) -> io::Result<Metadata> {
		match self.target() {
			Target::Host(file) => native::file_metadata(file),
			Target::Provider(shared) => shared.guard(shared.handle().metadata()).await,
		}
	}

	pub async fn set_len_async(&self, size: u64) -> io::Result<()> {
		match &self.repr {
			Repr::Native(file) => file.set_len(size),
			Repr::Pooled(opened) => opened.set_len(size),
			Repr::Virtual(shared) => shared.guard(shared.handle().set_len(size)).await,
		}
	}

	pub async fn set_permissions_async(&self, permissions: Permissions) -> io::Result<()> {
		match self.target() {
			Target::Host(file) => native::file_set_permissions(file, permissions),
			Target::Provider(shared) => {
				shared
					.guard(shared.handle().set_permissions(permissions))
					.await
			},
		}
	}

	pub async fn set_times_async(
		&self,
		accessed: impl Into<FileTime>,
		modified: impl Into<FileTime>,
	) -> io::Result<()> {
		let (accessed, modified) = (accessed.into(), modified.into());
		match self.target() {
			Target::Host(file) => native::file_set_times(file, accessed, modified),
			Target::Provider(shared) => {
				shared
					.guard(shared.handle().set_times(accessed, modified))
					.await
			},
		}
	}

	pub async fn sync_all_async(&self) -> io::Result<()> {
		match self.target() {
			Target::Host(file) => file.sync_all(),
			Target::Provider(shared) => shared.guard(shared.handle().sync_all()).await,
		}
	}

	pub async fn sync_data_async(&self) -> io::Result<()> {
		match self.target() {
			Target::Host(file) => file.sync_data(),
			Target::Provider(shared) => shared.guard(shared.handle().sync_data()).await,
		}
	}

	pub async fn is_locked_async(&self) -> io::Result<bool> {
		match self.target() {
			Target::Host(file) => native::file_is_locked(file),
			Target::Provider(shared) => shared.guard(shared.handle().is_locked()).await,
		}
	}

	/// Async [`File::close`].
	pub async fn close_async(self) -> io::Result<()> {
		match self.repr {
			Repr::Native(file) => native::close(file),
			Repr::Pooled(opened) => opened.close(),
			Repr::Virtual(shared) => match Arc::try_unwrap(shared) {
				Ok(mut shared) => match shared.handle.take() {
					Some(handle) => handle.close().await,
					None => Ok(()),
				},
				Err(shared) => shared.guard(shared.handle().flush()).await,
			},
		}
	}
}

impl Read for &File {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		match &self.repr {
			Repr::Native(file) => {
				read_host(file, self.read_cancel.as_ref(), |reader| reader.read(buf))
			},
			Repr::Pooled(opened) => {
				opened.reading(self.read_cancel.as_ref(), |reader| reader.read(buf))
			},
			Repr::Virtual(shared) => shared.run(shared.handle().read(buf)),
		}
	}

	fn read_to_end(&mut self, buf: &mut Vec<u8>) -> io::Result<usize> {
		match &self.repr {
			Repr::Native(file) => {
				read_host(file, self.read_cancel.as_ref(), |reader| reader.read_to_end(buf))
			},
			Repr::Pooled(opened) => {
				opened.reading(self.read_cancel.as_ref(), |reader| reader.read_to_end(buf))
			},
			Repr::Virtual(shared) => shared.run(read_to_end_handle(shared.handle(), buf)),
		}
	}

	fn read_to_string(&mut self, buf: &mut String) -> io::Result<usize> {
		match &self.repr {
			Repr::Native(file) => {
				read_host(file, self.read_cancel.as_ref(), |reader| reader.read_to_string(buf))
			},
			Repr::Pooled(opened) => {
				opened.reading(self.read_cancel.as_ref(), |reader| reader.read_to_string(buf))
			},
			Repr::Virtual(_) => {
				let mut bytes = Vec::new();
				self.read_to_end(&mut bytes)?;
				append_utf8(buf, bytes)
			},
		}
	}
}

impl Write for &File {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		match &self.repr {
			Repr::Native(file) => host(file).write(buf),
			Repr::Pooled(opened) => opened.writing(|writer| writer.write(buf)),
			Repr::Virtual(shared) => shared.run(shared.handle().write(buf)),
		}
	}

	fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
		match &self.repr {
			Repr::Native(file) => host(file).write_all(buf),
			Repr::Pooled(opened) => opened.writing(|writer| writer.write_all(buf)),
			Repr::Virtual(shared) => shared.run(write_all_handle(shared.handle(), buf)),
		}
	}

	fn flush(&mut self) -> io::Result<()> {
		match &self.repr {
			Repr::Native(_) | Repr::Pooled(_) => Ok(()),
			Repr::Virtual(shared) => shared.run(shared.handle().flush()),
		}
	}
}

impl Seek for &File {
	fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
		match &self.repr {
			Repr::Native(file) => host(file).seek(pos),
			Repr::Pooled(opened) => opened.seek(pos),
			Repr::Virtual(shared) => shared.run(shared.handle().seek(pos)),
		}
	}
}

impl Read for File {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		(&*self).read(buf)
	}

	fn read_to_end(&mut self, buf: &mut Vec<u8>) -> io::Result<usize> {
		(&*self).read_to_end(buf)
	}

	fn read_to_string(&mut self, buf: &mut String) -> io::Result<usize> {
		(&*self).read_to_string(buf)
	}
}

impl Write for File {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		(&*self).write(buf)
	}

	fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
		(&*self).write_all(buf)
	}

	fn flush(&mut self) -> io::Result<()> {
		(&*self).flush()
	}
}

impl Seek for File {
	fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
		(&*self).seek(pos)
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::os::fd::AsFd;

	use super::*;

	/// The null device reads as EOF at once, but `poll` never reports it
	/// readable on macOS and the BSDs, so a cancellable read of it must not
	/// wait for readiness: there `timeout 1 cat /dev/null` waited for the limit
	/// and exited 124. A file bound to a token after its open and one the
	/// scoped open typed both read it without polling; `/dev/zero` still polls.
	#[test]
	fn cancellable_reads_of_the_null_device_never_poll() {
		let null = std::fs::File::open("/dev/null").unwrap();
		let zero = std::fs::File::open("/dev/zero").unwrap();
		let token = CancellationToken::new();
		assert!(!HostCancel::for_file(token.clone(), &null).poll, "bound after the open");
		assert!(HostCancel::for_file(token.clone(), &zero).poll);

		let opened = crate::BlockingFs::native()
			.with_cancellation(token)
			.open("/dev/null")
			.unwrap();
		let poll = opened.read_cancel.as_ref().map(|cancel| cancel.poll);
		assert_eq!(poll, Some(false), "typed by the scoped open");
	}

	/// Of the null device, `/dev/zero`, a regular file and a pipe, only the
	/// reads of `/dev/zero` and the pipe can block, by metadata and by
	/// descriptor alike.
	#[test]
	fn readiness_predicates_exempt_regular_files_and_the_null_device() {
		let null = std::fs::File::open("/dev/null").unwrap();
		let zero = std::fs::File::open("/dev/zero").unwrap();
		let regular = std::fs::File::open(std::env::current_exe().unwrap()).unwrap();
		let (pipe, _writer) = std::io::pipe().unwrap();

		for (file, blocks) in [(&null, false), (&regular, false), (&zero, true)] {
			assert_eq!(reads_can_block(&file.metadata().unwrap()), blocks, "{file:?}");
			assert_eq!(fd_reads_can_block(file.as_fd()), blocks, "{file:?}");
		}
		assert!(fd_reads_can_block(pipe.as_fd()));
	}

	/// Provider layers may rebind a native file. Only the current facade's
	/// token controls its reads; cleanup can remove cancellation altogether.
	#[test]
	fn native_rebinding_replaces_and_clears_the_read_token() {
		let first = CancellationToken::new();
		let second = CancellationToken::new();
		let file = crate::BlockingFs::native()
			.with_cancellation(first.clone())
			.open("/dev/null")
			.unwrap();
		let mut file = file.bind(&Scope { cancel: Some(second.clone()), ..Scope::default() });
		let mut byte = [0];
		first.cancel();
		assert_eq!(file.read(&mut byte).unwrap(), 0, "the previous facade no longer cancels reads");
		second.cancel();
		assert!(crate::is_cancelled(&file.read(&mut byte).unwrap_err()));
		let mut file = file.bind(&Scope::default());
		assert_eq!(file.read(&mut byte).unwrap(), 0, "an uncancellable rebind clears the token");
	}
}

#[cfg(all(test, windows))]
mod console_input_tests {
	use std::{
		os::windows::io::AsRawHandle as _,
		sync::{
			atomic::{AtomicBool, Ordering},
			mpsc,
		},
		thread,
		time::Instant,
	};

	use windows_sys::Win32::System::Console::{
		AllocConsole, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT, FreeConsole, GetConsoleMode,
		GetNumberOfConsoleInputEvents, INPUT_RECORD, KEY_EVENT, KEY_EVENT_RECORD, SetConsoleMode,
		WriteConsoleInputW,
	};

	use super::*;

	/// Queues a key press of `virtual_key` that gives `character` (0: none).
	fn press(console: &std::fs::File, virtual_key: u16, character: u16) {
		key(console, true, virtual_key, character);
	}

	/// Queues a key event, a press (`down`) or a release, of `virtual_key`
	/// that carries `character` (0: none).
	fn key(console: &std::fs::File, down: bool, virtual_key: u16, character: u16) {
		// SAFETY: plain data, for which all zeros is a value.
		let mut record: INPUT_RECORD = unsafe { std::mem::zeroed() };
		record.EventType = u16::try_from(KEY_EVENT).expect("KEY_EVENT fits a u16");
		// SAFETY: as above.
		let mut key: KEY_EVENT_RECORD = unsafe { std::mem::zeroed() };
		key.bKeyDown = i32::from(down);
		key.wRepeatCount = 1;
		key.wVirtualKeyCode = virtual_key;
		key.uChar.UnicodeChar = character;
		record.Event.KeyEvent = key;
		let mut written = 0;
		// SAFETY: one record, read for the call; `console` owns the handle.
		let ok = unsafe {
			WriteConsoleInputW(console.as_raw_handle(), &raw const record, 1, &raw mut written)
		};
		assert_eq!(
			(ok != 0, written),
			(true, 1),
			"queue a key press: {}",
			io::Error::last_os_error()
		);
	}

	/// The records queued in `console`.
	fn queued(console: &std::fs::File) -> u32 {
		let mut queued = 0;
		// SAFETY: `console` owns the handle; only `queued` is written.
		let ok = unsafe { GetNumberOfConsoleInputEvents(console.as_raw_handle(), &raw mut queued) };
		assert_ne!(ok, 0, "count the queued records: {}", io::Error::last_os_error());
		queued
	}

	/// A press of Shift alone gives no character, so it is no input: the
	/// wait leaves it queued, for the read to consume, and an empty line
	/// stays cancellable. Controls on
	/// the same console: the wait for an idle console ends at the cancel,
	/// and a typed `x` starts the read, which then (the stated limit) holds
	/// a cancel until Enter ends the line.
	#[test]
	fn a_press_of_shift_alone_leaves_an_empty_line_cancellable() {
		// Each test runs in its own process; its own console keeps the
		// queued records from any other reader.
		// SAFETY: plain calls without arguments.
		unsafe { FreeConsole() };
		// SAFETY: as above.
		let allocated = unsafe { AllocConsole() };
		assert_ne!(allocated, 0, "allocate a console: {}", io::Error::last_os_error());
		let console = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open("CONIN$")
			.expect("open the console input");
		let mut mode = 0;
		// SAFETY: `console` owns the handle; only `mode` is written.
		let got = unsafe { GetConsoleMode(console.as_raw_handle(), &raw mut mode) };
		assert_ne!(got, 0, "console mode");
		// SAFETY: `console` owns the handle.
		let set = unsafe {
			SetConsoleMode(console.as_raw_handle(), mode | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT)
		};
		assert_ne!(set, 0, "line input on");
		let cancel_after = || {
			let started = Instant::now();
			move || started.elapsed() >= Duration::from_millis(250)
		};

		assert!(
			wait_console_input(&console, cancel_after()).is_err(),
			"control: an idle console is cancellable"
		);

		let cancel = Arc::new(AtomicBool::new(false));
		press(&console, u16::from(b'X'), u16::from(b'x'));
		let mut reader = console.try_clone().expect("duplicate the console handle");
		let cancelled = Arc::clone(&cancel);
		let (send, ended) = mpsc::channel();
		let worker = thread::spawn(move || {
			wait_console_input(&reader, || cancelled.load(Ordering::Acquire))
				.expect("a typed x is input");
			let mut bytes = [0u8; 32];
			send
				.send(reader.read(&mut bytes).map(|n| (n, bytes)))
				.expect("send the read");
		});
		let deadline = Instant::now() + Duration::from_secs(3);
		while queued(&console) != 0 && Instant::now() < deadline {
			thread::sleep(Duration::from_millis(10));
		}
		let taken = queued(&console) == 0;
		cancel.store(true, Ordering::Release);
		let held = matches!(
			ended.recv_timeout(Duration::from_millis(250)),
			Err(mpsc::RecvTimeoutError::Timeout)
		);
		press(&console, 0x0d, 0x0d);
		let (length, line) = ended
			.recv_timeout(Duration::from_secs(3))
			.expect("Enter ends the read")
			.expect("read the console line");
		worker.join().expect("the reader ends");
		assert!(
			taken && held && line[..length].starts_with(b"x"),
			"control: a typed x starts the read, which holds the cancel until Enter (taken {taken}, \
			 held {held}, line {:?})",
			&line[..length]
		);

		press(&console, 0x10, 0); // VK_SHIFT: no character.
		assert!(queued(&console) >= 1, "the press of Shift is queued");
		assert!(
			wait_console_input(&console, cancel_after()).is_err(),
			"a press of Shift alone leaves an empty line cancellable"
		);
		// No other reader can lose a record to the wait, nor find the wait
		// blocked in taking one off: it takes none.
		assert!(queued(&console) >= 1, "the wait left the press of Shift queued");
	}

	/// A fresh console of this test's own process, with line input on.
	fn line_console() -> std::fs::File {
		// SAFETY: plain calls without arguments.
		unsafe { FreeConsole() };
		// SAFETY: as above.
		let allocated = unsafe { AllocConsole() };
		assert_ne!(allocated, 0, "allocate a console: {}", io::Error::last_os_error());
		let console = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open("CONIN$")
			.expect("open the console input");
		let mut mode = 0;
		// SAFETY: `console` owns the handle; only `mode` is written.
		let got = unsafe { GetConsoleMode(console.as_raw_handle(), &raw mut mode) };
		assert_ne!(got, 0, "console mode");
		// SAFETY: `console` owns the handle.
		let set = unsafe {
			SetConsoleMode(console.as_raw_handle(), mode | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT)
		};
		assert_ne!(set, 0, "line input on");
		console
	}

	/// A wait that is cancelled 250 ms after it starts.
	fn cancel_soon() -> impl Fn() -> bool {
		let started = Instant::now();
		move || started.elapsed() >= Duration::from_millis(250)
	}

	/// A cancel that comes after the wait's last check, while it looks at the
	/// queued records, ends the wait and leaves the typed `x` queued for the
	/// console's next reader. The control: the same wait with no cancel finds
	/// the `x`.
	#[test]
	fn a_cancel_while_the_wait_looks_leaves_the_input_queued() {
		let console = line_console();
		press(&console, u16::from(b'X'), u16::from(b'x'));
		assert!(wait_console_input(&console, || false).is_ok(), "control: a typed x is input");
		let checks = std::cell::Cell::new(0u32);
		let cancelled_after_the_first_check = || {
			checks.set(checks.get() + 1);
			checks.get() > 1
		};
		assert!(
			wait_console_input(&console, cancelled_after_the_first_check).is_err(),
			"a cancel after the wait's last check ends it"
		);
		assert!(queued(&console) >= 1, "the typed x is still queued");
	}

	/// The release of Alt that ends an Alt+numpad entry carries the
	/// character entered, which the console's reader takes: it is input. The
	/// control: the release of another key that carries a character is none.
	#[test]
	fn the_alt_release_of_an_alt_numpad_entry_is_input() {
		let console = line_console();
		key(&console, false, u16::from(b'X'), u16::from(b'x'));
		assert!(
			wait_console_input(&console, cancel_soon()).is_err(),
			"control: the release of X is no input"
		);
		key(&console, false, 0x12, u16::from(b'A')); // VK_MENU released, carrying `A`.
		assert!(
			wait_console_input(&console, cancel_soon()).is_ok(),
			"the release of Alt carrying A is input"
		);
	}

	/// `dd bs=1` reads a line one byte at a time: the first read takes `x`
	/// of `xy` and Enter, and the console keeps the rest of the line on the
	/// handle, where no record shows it. `ConsoleReads` lets the next read take
	/// it at once; the control: a bare wait there sees no input and holds
	/// until the cancel. Once the line is read, the wait is back.
	#[test]
	fn a_read_that_took_part_of_a_line_lets_the_next_take_the_rest() {
		let console = line_console();
		press(&console, u16::from(b'X'), u16::from(b'x'));
		press(&console, u16::from(b'Y'), u16::from(b'y'));
		press(&console, 0x0d, 0x0d);
		let mut reads = ConsoleReads::default();
		let mut byte = [0u8; 1];
		assert_eq!(
			reads
				.read(&console, &mut byte, cancel_soon())
				.expect("read x"),
			1
		);
		assert_eq!(&byte, b"x");
		assert!(
			wait_console_input(&console, cancel_soon()).is_err(),
			"control: a bare wait sees no input for the rest of the line"
		);
		let started = Instant::now();
		assert_eq!(
			reads
				.read(&console, &mut byte, cancel_soon())
				.expect("read y at once"),
			1
		);
		assert!(
			started.elapsed() < Duration::from_millis(200),
			"the read waited {:?}",
			started.elapsed()
		);
		assert_eq!(&byte, b"y");
		let mut rest = [0u8; 8];
		let count = reads
			.read(&console, &mut rest, cancel_soon())
			.expect("read the end of the line");
		assert_eq!(&rest[..count], b"\r\n");
		assert!(
			reads.read(&console, &mut rest, cancel_soon()).is_err(),
			"the line is read: the next read waits for input, and the cancel ends it"
		);
	}

	/// Two `dd bs=1 count=1` in turn read through two duplicates of the
	/// shell's console input handle, each with its own `ConsoleReads`: the
	/// rest of the line the first left is the second's at once. The control:
	/// a console input opened apart (`CONIN$` again) is another object, which
	/// holds no rest.
	#[test]
	fn a_second_reader_of_the_same_console_takes_the_rest_at_once() {
		let console = line_console();
		press(&console, u16::from(b'X'), u16::from(b'x'));
		press(&console, u16::from(b'Y'), u16::from(b'y'));
		press(&console, 0x0d, 0x0d);
		let mut byte = [0u8; 1];
		assert_eq!(
			ConsoleReads::default()
				.read(&console, &mut byte, cancel_soon())
				.expect("the first reader reads x"),
			1
		);
		assert_eq!(&byte, b"x");
		let apart = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open("CONIN$")
			.expect("open the console input again");
		assert!(
			!ConsoleReads::default().holds_rest(&apart),
			"control: a console input opened apart holds no rest"
		);
		let duplicate = console.try_clone().expect("duplicate the handle");
		let started = Instant::now();
		assert_eq!(
			ConsoleReads::default()
				.read(&duplicate, &mut byte, cancel_soon())
				.expect("the second reader reads y at once"),
			1
		);
		assert!(
			started.elapsed() < Duration::from_millis(200),
			"the second reader waited {:?}",
			started.elapsed()
		);
		assert_eq!(&byte, b"y");
		let mut rest = [0u8; 8];
		let count = ConsoleReads::default()
			.read(&duplicate, &mut rest, cancel_soon())
			.expect("read the end of the line");
		assert_eq!(&rest[..count], b"\r\n");
		assert!(!ConsoleReads::default().holds_rest(&console), "the line is read");
	}

	/// With processed input off a line ends with `\r` alone: a read of
	/// exactly `xy\r` read the whole line, and the next read waits for input,
	/// which the cancel ends. The control: with processed input on, the same
	/// read leaves the `\n` of `\r\n`, which the next read takes at once.
	#[test]
	fn a_line_ends_with_its_carriage_return_when_processed_input_is_off() {
		let console = line_console();
		let mut line = [0u8; 3];
		press(&console, u16::from(b'X'), u16::from(b'x'));
		press(&console, u16::from(b'Y'), u16::from(b'y'));
		press(&console, 0x0d, 0x0d);
		let mut reads = ConsoleReads::default();
		assert_eq!(
			reads
				.read(&console, &mut line, cancel_soon())
				.expect("read xy and CR"),
			3
		);
		assert_eq!(&line, b"xy\r");
		assert!(reads.holds_rest(&console), "control: the \\n is the rest of the line");
		let mut end = [0u8; 8];
		let count = reads
			.read(&console, &mut end, cancel_soon())
			.expect("read the LF at once");
		assert_eq!(&end[..count], b"\n");

		let mut mode = 0;
		// SAFETY: `console` owns the handle; only `mode` is written.
		let got = unsafe { GetConsoleMode(console.as_raw_handle(), &raw mut mode) };
		assert_ne!(got, 0, "console mode");
		// SAFETY: `console` owns the handle.
		let set = unsafe { SetConsoleMode(console.as_raw_handle(), mode & !ENABLE_PROCESSED_INPUT) };
		assert_ne!(set, 0, "processed input off");
		press(&console, u16::from(b'X'), u16::from(b'x'));
		press(&console, u16::from(b'Y'), u16::from(b'y'));
		press(&console, 0x0d, 0x0d);
		assert_eq!(
			reads
				.read(&console, &mut line, cancel_soon())
				.expect("read the line"),
			3
		);
		assert_eq!(&line, b"xy\r");
		assert!(!reads.holds_rest(&console), "the CR ended the line");
		assert!(
			reads.read(&console, &mut end, cancel_soon()).is_err(),
			"the next read waits for input, and the cancel ends it"
		);
	}
}
