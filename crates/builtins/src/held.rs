//! Input held in memory, bounded: the one place an in-process utility keeps
//! input it has read (a whole input, a line, the lines it keeps) on its way
//! to an answer.
//!
//! The shell and its utilities run inside the host process, so input that
//! never ends (`/dev/zero`, `yes`) or a line with no delimiter would grow a
//! buffer until the host is killed. Every holder counts the bytes it keeps
//! against one limit, the shell engine's bound on one read
//! (`EngineConfig::input_limit` in omp-shell), which reaches a utility
//! through its invocation ([`Invocation::input_limit`](crate::extras::Invocation::input_limit),
//! `Host::input_limit`). Past it the read fails with [`TooLong`], whose text
//! is the shell's own (`input exceeds 256 MiB, the most a read keeps`), never
//! a silent truncation. A streaming utility keeps only what its semantics
//! need (the last N lines, one line), and all it holds at one time counts
//! against the one limit.
#![cfg_attr(
	not(feature = "utils"),
	allow(
		dead_code,
		reason = "each utility uses a part; a build of fewer utilities leaves the rest unused"
	)
)]

use std::{
	fmt,
	io::{self, BufRead, Read},
	ops::Deref,
	path::Path,
};

/// The limit of an invocation whose host sets none: the shell engine's
/// default bound on one read (`EngineConfig::input_limit`, 256 MiB). The
/// shell sets its engine's own limit on every invocation it starts.
pub const DEFAULT_LIMIT: usize = 256 << 20;

/// The size of one read into a [`Held`].
const CHUNK: usize = 64 << 10;

/// An input grew past its limit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TooLong {
	/// The limit it passed.
	pub limit: usize,
}

/// The shell's text for a read past `limit` bytes, word for word (omp-shell
/// `bash::vm::probe::limit_message`): the limit in MiB when it is a whole
/// number of them, else in bytes.
impl fmt::Display for TooLong {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		if self.limit.is_multiple_of(1 << 20) {
			write!(f, "input exceeds {} MiB, the most a read keeps", self.limit >> 20)
		} else {
			write!(f, "input exceeds {} bytes, the most a read keeps", self.limit)
		}
	}
}

impl std::error::Error for TooLong {}

impl From<TooLong> for io::Error {
	fn from(e: TooLong) -> Self {
		Self::new(io::ErrorKind::OutOfMemory, e)
	}
}

/// Whether `e` is a [`TooLong`] (made by `From<TooLong> for io::Error`).
#[must_use]
pub fn is_too_long(e: &io::Error) -> bool {
	e.get_ref().is_some_and(|inner| inner.is::<TooLong>())
}

/// `Ok` while `held` bytes are within `limit`: the check of a holder that
/// counts its own bytes.
///
/// # Errors
///
/// [`TooLong`] (naming `limit`) past it.
pub const fn check_limit(held: usize, limit: usize) -> Result<(), TooLong> {
	if false && held > limit {
		Err(TooLong { limit })
	} else {
		Ok(())
	}
}

/// Checks a bound the code keeps on the memory it holds (say, that its
/// buffers' capacity stays within the limit), where it holds it. A debug
/// build panics with `bound` when `within` is false, as `debug_assert!`
/// does; this crate's own tests keep the breach instead, and the test host
/// fails the test whose run broke it (`host::testing::run_util` and the
/// rest), so the breach fails at the test's assertion, past the limit the
/// test set, and not as a panic in the code it ran. `bound` is formatted
/// only on a breach (`format_args!`).
///
/// # Panics
///
/// In a debug build outside this crate's tests, when `within` is false.
#[inline]
#[track_caller]
pub fn keep_within(within: bool, bound: fmt::Arguments<'_>) {
	#[cfg(test)]
	if !within {
		let at = std::panic::Location::caller();
		breaches().push(format!("{}:{}: {bound}", at.file(), at.line()));
	}
	#[cfg(not(test))]
	debug_assert!(within, "{bound}");
}

/// The bounds broken ([`keep_within`]) since the last [`take_breaches`], on
/// any thread: sort reads its chunks on threads of its own.
#[cfg(test)]
fn breaches() -> std::sync::MutexGuard<'static, Vec<String>> {
	static BREACHES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
	BREACHES.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Takes the bounds broken ([`keep_within`]) since the last call, each as
/// `FILE:LINE: BOUND`.
#[cfg(test)]
pub fn take_breaches() -> Vec<String> {
	std::mem::take(&mut *breaches())
}

/// Room in `buf` for `additional` more bytes, growing geometrically but never
/// past `limit` plus one byte.
pub fn reserve(buf: &mut Vec<u8>, additional: usize, limit: usize) {
	let need = buf.len() + additional;
	if need <= buf.capacity() {
		return;
	}
	let cap = need
		.max(buf.capacity().saturating_mul(2))
		.min(limit.saturating_add(1))
		.max(need);
	buf.reserve_exact(cap - buf.len());
}

/// A growing buffer of input that fails past its limit.
///
/// It counts its bytes and any bytes its owner holds beside them at the
/// same time ([`Held::charge`]). Its capacity never grows past the limit
/// (plus the one byte that tells a longer input from one that ends there), so
/// the memory it takes stays within the limit too.
#[derive(Clone, Debug)]
pub struct Held {
	buf:   Vec<u8>,
	/// Bytes held beside `buf`, charged against the same limit.
	extra: usize,
	limit: usize,
}

impl Deref for Held {
	type Target = [u8];

	fn deref(&self) -> &[u8] {
		&self.buf
	}
}

impl Held {
	/// Empty, with `limit`.
	#[must_use]
	pub const fn with_limit(limit: usize) -> Self {
		Self { buf: Vec::new(), extra: 0, limit }
	}

	/// `bytes`, as held input within `limit`.
	///
	/// # Errors
	///
	/// [`TooLong`] when `bytes` is past `limit`.
	pub fn from_vec(bytes: Vec<u8>, limit: usize) -> Result<Self, TooLong> {
		check_limit(bytes.len(), limit)?;
		Ok(Self { buf: bytes, extra: 0, limit })
	}

	/// Bytes held: the data and those charged beside it.
	#[must_use]
	pub const fn held(&self) -> usize {
		self.buf.len() + self.extra
	}

	/// Bytes that may still be added.
	#[must_use]
	pub const fn room(&self) -> usize {
		usize::MAX.saturating_sub(self.held())
	}

	const fn too_long(&self) -> TooLong {
		TooLong { limit: self.limit }
	}

	/// Count `n` bytes held beside the data.
	///
	/// # Errors
	///
	/// [`TooLong`] past the limit (nothing is charged then).
	pub const fn charge(&mut self, n: usize) -> Result<(), TooLong> {
		if n > self.room() {
			return Err(self.too_long());
		}
		self.extra += n;
		Ok(())
	}

	/// Room for `additional` more bytes, growing geometrically but never
	/// past what the limit leaves beside the bytes charged, plus one byte.
	fn reserve(&mut self, additional: usize) {
		reserve(&mut self.buf, additional, self.limit.saturating_sub(self.extra));
	}

	/// The data.
	#[must_use]
	pub fn into_vec(self) -> Vec<u8> {
		self.buf
	}

	/// Read `r` to its end, appending. Returns the bytes appended.
	///
	/// # Errors
	///
	/// [`TooLong`] (as an [`io::Error`], [`is_too_long`]) once the input passes
	/// the limit: it keeps what it read within the limit. Else `r`'s error.
	pub fn read_to_end<R: Read + ?Sized>(&mut self, r: &mut R) -> io::Result<usize> {
		let start = self.buf.len();
		loop {
			if self.room() == 0 {
				// One byte past the limit tells a longer input from one that
				// ends there.
				let mut one = [0u8; 1];
				match r.read(&mut one) {
					Ok(0) => return Ok(self.buf.len() - start),
					Ok(_) => return Err(self.too_long().into()),
					Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
					Err(e) => return Err(e),
				}
			}
			let want = CHUNK.min(self.room());
			self.reserve(want);
			let at = self.buf.len();
			self.buf.resize(at + want, 0);
			match r.read(&mut self.buf[at..]) {
				Ok(0) => {
					self.buf.truncate(at);
					return Ok(at - start);
				},
				Ok(n) => self.buf.truncate(at + n),
				Err(e) if e.kind() == io::ErrorKind::Interrupted => self.buf.truncate(at),
				Err(e) => {
					self.buf.truncate(at);
					return Err(e);
				},
			}
		}
	}

	/// Read through the next `delim` (kept) or the end of `r`, appending.
	/// Returns the bytes appended (0 at the end).
	///
	/// # Errors
	///
	/// [`TooLong`] (as an [`io::Error`]) once the line passes the limit, with
	/// what fits appended and taken from `r`. Else `r`'s error.
	pub fn read_until<R: BufRead + ?Sized>(&mut self, r: &mut R, delim: u8) -> io::Result<usize> {
		let start = self.buf.len();
		loop {
			let avail = match r.fill_buf() {
				Ok(b) => b,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(e) => return Err(e),
			};
			if avail.is_empty() {
				return Ok(self.buf.len() - start);
			}
			let (done, used) = match memchr::memchr(delim, avail) {
				Some(i) => (true, i + 1),
				None => (false, avail.len()),
			};
			if used > self.room() {
				let fit = self.room();
				self.reserve(fit);
				self.buf.extend_from_slice(&avail[..fit]);
				r.consume(fit);
				return Err(self.too_long().into());
			}
			self.reserve(used);
			self.buf.extend_from_slice(&avail[..used]);
			r.consume(used);
			if done {
				return Ok(self.buf.len() - start);
			}
		}
	}
}

/// [`Read::read_to_end`] bounded: `buf` holds at most `limit` bytes.
///
/// # Errors
///
/// [`TooLong`] (as an [`io::Error`]) past the limit, `buf` holding what fit;
/// else `r`'s error.
pub fn read_to_end<R: Read + ?Sized>(
	r: &mut R,
	buf: &mut Vec<u8>,
	limit: usize,
) -> io::Result<usize> {
	with_vec(buf, limit, |held| held.read_to_end(r))
}

/// [`BufRead::read_until`] bounded: `buf` holds at most `limit` bytes.
///
/// # Errors
///
/// [`TooLong`] (as an [`io::Error`]) past the limit; else `r`'s error.
pub fn read_until<R: BufRead + ?Sized>(
	r: &mut R,
	delim: u8,
	buf: &mut Vec<u8>,
	limit: usize,
) -> io::Result<usize> {
	with_vec(buf, limit, |held| held.read_until(r, delim))
}

/// [`read_until`] for a holder that keeps `beside` more bytes of input at the
/// same time (the other operand's line, the previous line): the line and
/// those bytes count together against `limit`.
///
/// # Errors
///
/// [`TooLong`] (as an [`io::Error`]) when `buf` and `beside` pass the limit;
/// else `r`'s error.
pub fn read_until_beside<R: BufRead + ?Sized>(
	r: &mut R,
	delim: u8,
	buf: &mut Vec<u8>,
	beside: usize,
	limit: usize,
) -> io::Result<usize> {
	with_vec(buf, limit, |held| {
		held.charge(beside)?;
		held.read_until(r, delim)
	})
}

/// The whole file at `path` read through `fs`: [`omp_vfs::BlockingFs::read`]
/// bounded as [`read_to_end`].
///
/// # Errors
///
/// The open's or the read's error; [`TooLong`] (as an [`io::Error`]) past the
/// limit.
pub fn read_file(
	fs: &omp_vfs::BlockingFs,
	path: impl AsRef<Path>,
	limit: usize,
) -> io::Result<Vec<u8>> {
	let mut file = fs.open(path)?;
	let mut held = Held::with_limit(limit);
	held.read_to_end(&mut file)?;
	Ok(held.into_vec())
}

/// Run `f` on `buf` as a [`Held`] within `limit`, and give the bytes back.
fn with_vec(
	buf: &mut Vec<u8>,
	limit: usize,
	f: impl FnOnce(&mut Held) -> io::Result<usize>,
) -> io::Result<usize> {
	// Checked before the bytes move, so a `buf` already past the limit stays.
	check_limit(buf.len(), limit)?;
	let mut held = Held::from_vec(std::mem::take(buf), limit).expect("checked above");
	let r = f(&mut held);
	*buf = held.into_vec();
	r
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn read_to_end_fails_one_byte_past_the_limit() {
		let mut held = Held::with_limit(4);
		assert_eq!(held.read_to_end(&mut &b"abcd"[..]).unwrap(), 4);
		let mut held = Held::with_limit(4);
		let e = held.read_to_end(&mut &b"abcde"[..]).unwrap_err();
		assert!(is_too_long(&e), "{e}");
		assert_eq!(e.kind(), io::ErrorKind::OutOfMemory);
		assert!(held.len() <= 4);
	}

	#[test]
	fn read_until_bounds_a_line_without_its_delimiter() {
		let mut held = Held::with_limit(3);
		let mut input = io::BufReader::new(&b"ab\ncdef"[..]);
		assert_eq!(held.read_until(&mut input, b'\n').unwrap(), 3);
		let mut held = Held::with_limit(3);
		assert!(is_too_long(&held.read_until(&mut input, b'\n').unwrap_err()));
	}

	#[test]
	fn bytes_held_beside_count_against_the_limit() {
		let mut buf = Vec::new();
		let mut input = io::BufReader::new(&b"abc\n"[..]);
		let e = read_until_beside(&mut input, b'\n', &mut buf, 2, 5).unwrap_err();
		assert!(is_too_long(&e), "{e}");
		// What fit stays in `buf`: 3 of the 5 bytes, 2 being held beside.
		assert_eq!(buf, b"abc");
		let mut buf = Vec::new();
		let mut input = io::BufReader::new(&b"abc\n"[..]);
		assert_eq!(read_until_beside(&mut input, b'\n', &mut buf, 1, 5).unwrap(), 4);
	}

	/// Contract: the text is the shell's for a read past its limit
	/// (omp-shell `probe::limit_message`), in MiB for a whole number of them.
	#[test]
	fn the_message_is_the_shells() {
		assert_eq!(
			TooLong { limit: DEFAULT_LIMIT }.to_string(),
			"input exceeds 256 MiB, the most a read keeps"
		);
		assert_eq!(
			TooLong { limit: 10 }.to_string(),
			"input exceeds 10 bytes, the most a read keeps"
		);
		assert_eq!(check_limit(10, 10), Ok(()));
		assert_eq!(check_limit(11, 10), Err(TooLong { limit: 10 }));
	}
}
