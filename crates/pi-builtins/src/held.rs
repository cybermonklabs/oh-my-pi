//! Input held in memory, bounded: the one place an in-process command keeps
//! input it has read (a whole input, a line, the metadata it builds for a
//! line) on its way to an answer.
//!
//! The shell and its utilities run inside the host process, so input that
//! never ends (`/dev/zero`, `yes`) or a line with no delimiter would grow a
//! buffer until the host is killed. Every holder counts the bytes it keeps
//! here, data and metadata, against one limit, [`INPUT_MAX`]; past it the
//! read fails with [`TooLong`] (`input longer than 268435456 bytes`), never a
//! silent truncation. A streaming utility keeps only what its semantics need
//! (the last N lines, one line), each line under the same limit.
//!
//! The crate's lint configuration (`clippy.toml`, `disallowed-methods`) bans
//! the unbounded std readers (`read_to_end`, `read_to_string`, `read_until`,
//! `read_line`, `lines`, `split`, `std::fs::read`) in the code that holds
//! input; [`Held`] and the functions here are the allowed path.

use std::{
	fmt,
	io::{self, BufRead, Read},
	ops::Deref,
	path::Path,
};

/// The most bytes one input may hold in memory: 256 MiB.
pub const INPUT_MAX: usize = 256 << 20;

/// The size of one read into a [`Held`].
const CHUNK: usize = 64 << 10;

/// An input grew past its limit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TooLong {
	/// The limit it passed.
	pub limit: usize,
}

impl TooLong {
	/// Past [`INPUT_MAX`].
	pub const MAX: Self = Self { limit: INPUT_MAX };
}

impl fmt::Display for TooLong {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		write!(f, "input longer than {} bytes", self.limit)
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

/// `Ok` while `held` bytes are within [`INPUT_MAX`]: the check of a holder
/// that counts its own bytes (data and metadata).
///
/// # Errors
///
/// [`TooLong`] past the limit.
pub const fn check(held: usize) -> Result<(), TooLong> {
	if held > INPUT_MAX {
		Err(TooLong::MAX)
	} else {
		Ok(())
	}
}

/// `Ok` while `held` bytes are within `limit`: [`check`] for a holder whose
/// limit came from [`input_max`] or [`Held::limit`].
///
/// # Errors
///
/// [`TooLong`] (naming `limit`) past it.
pub const fn check_limit(held: usize, limit: usize) -> Result<(), TooLong> {
	if held > limit {
		Err(TooLong { limit })
	} else {
		Ok(())
	}
}

/// Room in `buf` for `additional` more bytes, growing geometrically but never
/// past `limit` plus one byte.
///
/// [`Held`]'s capacity rule, for a holder that keeps its own `Vec` (one whose
/// bytes must survive a dropped future).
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

#[cfg(test)]
thread_local! {
	static TEST_LIMIT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

/// The limit a new holder takes: [`INPUT_MAX`].
///
/// This crate's unit tests lower it on their own thread ([`TestLimit`]) to
/// reach it with a few bytes; a holder that works on other threads takes the
/// limit on the thread that starts it and passes it on.
#[must_use]
#[cfg_attr(
	not(test),
	expect(clippy::missing_const_for_fn, reason = "the test build reads a thread-local here")
)]
pub fn input_max() -> usize {
	#[cfg(test)]
	if let Some(limit) = TEST_LIMIT.with(std::cell::Cell::get) {
		return limit;
	}
	INPUT_MAX
}

/// While alive, [`input_max`] on this thread is the limit it was made with.
#[cfg(test)]
pub(crate) struct TestLimit(Option<usize>);

#[cfg(test)]
impl TestLimit {
	pub(crate) fn set(limit: usize) -> Self {
		Self(TEST_LIMIT.with(|cell| cell.replace(Some(limit))))
	}
}

#[cfg(test)]
impl Drop for TestLimit {
	fn drop(&mut self) {
		TEST_LIMIT.with(|cell| cell.set(self.0));
	}
}

/// A growing buffer of input that fails past its limit ([`INPUT_MAX`]
/// unless [`Held::with_limit`]).
///
/// It counts its bytes and any metadata its owner keeps beside them
/// ([`Held::charge`]). Its capacity never grows past the limit (plus the one
/// byte that tells a longer input from one that ends there), so the memory it
/// takes stays within the limit too.
#[derive(Clone, Debug)]
pub struct Held {
	buf:   Vec<u8>,
	/// Metadata bytes charged beside `buf`.
	extra: usize,
	limit: usize,
}

impl Default for Held {
	fn default() -> Self {
		Self::new()
	}
}

impl Deref for Held {
	type Target = [u8];

	fn deref(&self) -> &[u8] {
		&self.buf
	}
}

impl Held {
	/// Empty, with the limit [`INPUT_MAX`].
	#[cfg(not(test))]
	#[must_use]
	pub const fn new() -> Self {
		Self::with_limit(INPUT_MAX)
	}

	/// Empty, with the limit [`input_max`] (a unit test may lower it).
	#[cfg(test)]
	#[must_use]
	pub fn new() -> Self {
		Self::with_limit(input_max())
	}

	/// Empty, with `limit` (tests use a small one).
	#[must_use]
	pub const fn with_limit(limit: usize) -> Self {
		Self { buf: Vec::new(), extra: 0, limit }
	}

	/// `bytes`, as held input.
	///
	/// # Errors
	///
	/// [`TooLong`] when `bytes` is past [`INPUT_MAX`].
	pub fn from_vec(bytes: Vec<u8>) -> Result<Self, TooLong> {
		let limit = input_max();
		check_limit(bytes.len(), limit)?;
		Ok(Self { buf: bytes, extra: 0, limit })
	}

	/// The limit.
	#[must_use]
	pub const fn limit(&self) -> usize {
		self.limit
	}

	/// Bytes held: data and charged metadata.
	#[must_use]
	pub const fn held(&self) -> usize {
		self.buf.len() + self.extra
	}

	/// Bytes that may still be added.
	#[must_use]
	pub const fn room(&self) -> usize {
		self.limit.saturating_sub(self.held())
	}

	/// The data.
	#[must_use]
	pub fn as_slice(&self) -> &[u8] {
		&self.buf
	}

	/// The data, to change in place (its length cannot grow through this).
	pub fn as_mut_slice(&mut self) -> &mut [u8] {
		&mut self.buf
	}

	const fn too_long(&self) -> TooLong {
		TooLong { limit: self.limit }
	}

	/// Count `n` bytes of metadata kept beside the data.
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

	/// Stop counting `n` bytes of metadata.
	pub const fn release(&mut self, n: usize) {
		self.extra = self.extra.saturating_sub(n);
	}

	/// Room for `additional` more bytes, growing geometrically but never
	/// past the limit plus one byte.
	fn reserve(&mut self, additional: usize) {
		reserve(&mut self.buf, additional, self.limit);
	}

	/// Append `bytes`.
	///
	/// # Errors
	///
	/// [`TooLong`] when they would pass the limit (nothing is appended).
	pub fn extend_from_slice(&mut self, bytes: &[u8]) -> Result<(), TooLong> {
		if bytes.len() > self.room() {
			return Err(self.too_long());
		}
		self.reserve(bytes.len());
		self.buf.extend_from_slice(bytes);
		Ok(())
	}

	/// Append one byte.
	///
	/// # Errors
	///
	/// [`TooLong`] at the limit.
	pub fn push(&mut self, byte: u8) -> Result<(), TooLong> {
		self.extend_from_slice(&[byte])
	}

	/// Keep the first `len` bytes.
	pub fn truncate(&mut self, len: usize) {
		self.buf.truncate(len);
	}

	/// Drop the first `n` bytes (a ring of lines drops its oldest).
	pub fn consume(&mut self, n: usize) {
		self.buf.drain(..n.min(self.buf.len()));
	}

	/// Empty it: data and metadata; the allocation stays.
	pub fn clear(&mut self) {
		self.buf.clear();
		self.extra = 0;
	}

	/// Take the data, leaving it empty with no allocation.
	pub fn take(&mut self) -> Vec<u8> {
		self.extra = 0;
		std::mem::take(&mut self.buf)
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
			let got = r.read(&mut self.buf[at..]);
			match got {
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
			let (done, used) = match avail.iter().position(|&c| c == delim) {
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

/// [`Read::read_to_end`] bounded: `buf` holds at most [`INPUT_MAX`] bytes.
///
/// # Errors
///
/// [`TooLong`] (as an [`io::Error`]) past the limit, `buf` holding what fit;
/// else `r`'s error.
pub fn read_to_end<R: Read + ?Sized>(r: &mut R, buf: &mut Vec<u8>) -> io::Result<usize> {
	with_vec(buf, |held| held.read_to_end(r))
}

/// [`Read::read_to_string`] bounded as [`read_to_end`] (`buf`'s text counts).
///
/// # Errors
///
/// As [`read_to_end`] (`buf` unchanged then); [`io::ErrorKind::InvalidData`]
/// when the input is not UTF-8 (`buf` unchanged then).
pub fn read_to_string<R: Read + ?Sized>(r: &mut R, buf: &mut String) -> io::Result<usize> {
	let mut held = Held::new();
	held.charge(buf.len())?;
	held.read_to_end(r)?;
	push_utf8(buf, held.take())
}

/// [`BufRead::read_until`] bounded: `buf` holds at most [`INPUT_MAX`]
/// bytes.
///
/// # Errors
///
/// [`TooLong`] (as an [`io::Error`]) past the limit; else `r`'s error.
pub fn read_until<R: BufRead + ?Sized>(
	r: &mut R,
	delim: u8,
	buf: &mut Vec<u8>,
) -> io::Result<usize> {
	with_vec(buf, |held| held.read_until(r, delim))
}

/// [`read_until`] for a holder that keeps `beside` more bytes of input at the
/// same time (the other operand's line, the previous line): the line and
/// those bytes count together against one limit.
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
) -> io::Result<usize> {
	with_vec(buf, |held| {
		held.charge(beside)?;
		held.read_until(r, delim)
	})
}

/// [`BufRead::read_line`] bounded as [`read_until`] (`buf`'s text counts).
///
/// # Errors
///
/// As [`read_until`] (`buf` unchanged then); [`io::ErrorKind::InvalidData`]
/// when the line is not UTF-8 (`buf` unchanged then).
pub fn read_line<R: BufRead + ?Sized>(r: &mut R, buf: &mut String) -> io::Result<usize> {
	read_line_beside(r, buf, 0)
}

/// [`read_line`] of a line held beside `beside` other bytes held at the
/// same time (sed's hold space): `buf`'s text, the line and those bytes
/// count together against one limit.
///
/// # Errors
///
/// As [`read_line`].
pub fn read_line_beside<R: BufRead + ?Sized>(
	r: &mut R,
	buf: &mut String,
	beside: usize,
) -> io::Result<usize> {
	let mut held = Held::new();
	held.charge(buf.len().saturating_add(beside))?;
	held.read_until(r, b'\n')?;
	push_utf8(buf, held.take())
}

/// The whole file at `path` read through `fs`: [`pi_vfs::BlockingFs::read`]
/// bounded as [`read_to_end`].
///
/// # Errors
///
/// The open's or the read's error; [`TooLong`] (as an [`io::Error`]) past the
/// limit.
pub fn read_file(fs: &pi_vfs::BlockingFs, path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
	let mut file = fs.open(path)?;
	let mut held = Held::new();
	held.read_to_end(&mut file)?;
	Ok(held.into_vec())
}

/// [`read_file`] as text: [`pi_vfs::BlockingFs::read_to_string`] bounded.
///
/// # Errors
///
/// As [`read_file`]; [`io::ErrorKind::InvalidData`] when the file is not
/// UTF-8.
pub fn read_file_to_string(fs: &pi_vfs::BlockingFs, path: impl AsRef<Path>) -> io::Result<String> {
	let mut text = String::new();
	push_utf8(&mut text, read_file(fs, path)?)?;
	Ok(text)
}

/// [`BufRead::lines`] bounded: each line (without its `\n` or `\r\n`)
/// read as [`read_line`] reads it, so one past the limit is an error.
pub const fn lines<R: BufRead>(r: R) -> Lines<R> {
	Lines { r }
}

/// The iterator [`lines`] returns.
#[derive(Debug)]
pub struct Lines<R> {
	r: R,
}

impl<R: BufRead> Iterator for Lines<R> {
	type Item = io::Result<String>;

	fn next(&mut self) -> Option<Self::Item> {
		let mut line = String::new();
		match read_line(&mut self.r, &mut line) {
			Ok(0) => None,
			Ok(_) => {
				if line.ends_with('\n') {
					line.pop();
					if line.ends_with('\r') {
						line.pop();
					}
				}
				Some(Ok(line))
			},
			Err(e) => Some(Err(e)),
		}
	}
}

/// [`BufRead::split`] bounded: each record (without `delim`) read as
/// [`read_until`] reads it, so one past the limit is an error.
pub const fn split<R: BufRead>(r: R, delim: u8) -> Split<R> {
	Split { r, delim }
}

/// The iterator [`split`] returns.
#[derive(Debug)]
pub struct Split<R> {
	r:     R,
	delim: u8,
}

impl<R: BufRead> Iterator for Split<R> {
	type Item = io::Result<Vec<u8>>;

	fn next(&mut self) -> Option<Self::Item> {
		let mut record = Held::new();
		match record.read_until(&mut self.r, self.delim) {
			Ok(0) => None,
			Ok(_) => {
				let mut record = record.into_vec();
				if record.last() == Some(&self.delim) {
					record.pop();
				}
				Some(Ok(record))
			},
			Err(e) => Some(Err(e)),
		}
	}
}

/// `bstr::io::BufReadExt::for_byte_record` bounded: calls `f` with each
/// record of `r` that `terminator` ends (without it; the last may have
/// none), until `f` returns `false` or the input ends.
///
/// # Errors
///
/// `r`'s or `f`'s error; [`TooLong`] (as an [`io::Error`]) for a record past
/// the limit, which is held while it spans reads.
pub fn for_each_record<R: BufRead + ?Sized>(
	r: &mut R,
	terminator: u8,
	mut f: impl FnMut(&[u8]) -> io::Result<bool>,
) -> io::Result<()> {
	for_each_record_with_terminator(r, terminator, |record| {
		f(record.strip_suffix(&[terminator]).unwrap_or(record))
	})
}

/// [`for_each_record`], each record with its terminator.
///
/// # Errors
///
/// As [`for_each_record`].
pub fn for_each_record_with_terminator<R: BufRead + ?Sized>(
	r: &mut R,
	terminator: u8,
	mut f: impl FnMut(&[u8]) -> io::Result<bool>,
) -> io::Result<()> {
	let mut record = Held::new();
	loop {
		let avail = match r.fill_buf() {
			Ok(avail) => avail,
			Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
			Err(e) => return Err(e),
		};
		if avail.is_empty() {
			return if record.is_empty() {
				Ok(())
			} else {
				f(&record).map(drop)
			};
		}
		let Some(end) = memchr::memchr(terminator, avail).map(|i| i + 1) else {
			let used = avail.len();
			record.extend_from_slice(avail)?;
			r.consume(used);
			continue;
		};
		// A record whole in the reader's buffer is handed over as it is.
		let more = if record.is_empty() {
			check_limit(end, record.limit())?;
			f(&avail[..end])?
		} else {
			record.extend_from_slice(&avail[..end])?;
			let more = f(&record)?;
			record.clear();
			more
		};
		r.consume(end);
		if !more {
			return Ok(());
		}
	}
}

/// [`pi_vfs::File::read_to_end_async`] bounded as [`read_to_end`]: on an
/// error, or when the future is dropped, `buf` keeps what was read within the
/// limit.
///
/// # Errors
///
/// [`TooLong`] (as an [`io::Error`]) past the limit; else the read's error.
pub async fn read_to_end_async(file: &pi_vfs::File, buf: &mut Vec<u8>) -> io::Result<usize> {
	let limit = input_max();
	let start = buf.len();
	check_limit(start, limit)?;
	let mut chunk = vec![0; CHUNK];
	loop {
		let count = match file.read_async(&mut chunk).await {
			Ok(count) => count,
			Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
			Err(e) => return Err(e),
		};
		if count == 0 {
			return Ok(buf.len() - start);
		}
		append_within(buf, &chunk[..count], limit)?;
	}
}

/// [`read_to_end_async`] as text (`buf`'s text counts).
///
/// # Errors
///
/// As [`read_to_end_async`] (`buf` unchanged then);
/// [`io::ErrorKind::InvalidData`] when the input is not UTF-8 (`buf`
/// unchanged then).
pub async fn read_to_string_async(file: &pi_vfs::File, buf: &mut String) -> io::Result<usize> {
	let mut bytes = Vec::new();
	let limit = input_max().saturating_sub(buf.len());
	let result = read_to_end_async(file, &mut bytes).await;
	match result {
		Ok(_) if bytes.len() > limit => Err(TooLong { limit: input_max() }.into()),
		Ok(_) => push_utf8(buf, bytes),
		Err(e) => Err(e),
	}
}

/// Append `bytes` just read to `buf`, which holds at most `limit` bytes: past
/// it, append what fits and fail.
///
/// For a holder that keeps its own `Vec` (one whose bytes must survive a
/// dropped future); capacity grows as [`Held`]'s.
///
/// # Errors
///
/// [`TooLong`] (naming `limit`) when `bytes` do not all fit.
pub fn append_within(buf: &mut Vec<u8>, bytes: &[u8], limit: usize) -> Result<(), TooLong> {
	let fit = bytes.len().min(limit.saturating_sub(buf.len()));
	reserve(buf, fit, limit);
	buf.extend_from_slice(&bytes[..fit]);
	if fit < bytes.len() {
		Err(TooLong { limit })
	} else {
		Ok(())
	}
}

/// Append `bytes` to `buf` when they are UTF-8; returns their length.
fn push_utf8(buf: &mut String, bytes: Vec<u8>) -> io::Result<usize> {
	let text = String::from_utf8(bytes).map_err(|_| {
		io::Error::new(io::ErrorKind::InvalidData, "stream did not contain valid UTF-8")
	})?;
	buf.push_str(&text);
	Ok(text.len())
}

/// Run `f` on `buf` as a [`Held`], and give the bytes back.
fn with_vec(
	buf: &mut Vec<u8>,
	f: impl FnOnce(&mut Held) -> io::Result<usize>,
) -> io::Result<usize> {
	// Checked before the bytes move, so a `buf` already past the limit stays.
	check_limit(buf.len(), input_max())?;
	let mut held = Held::from_vec(std::mem::take(buf)).expect("checked above");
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
		assert_eq!(e.to_string(), "input longer than 4 bytes");
		assert!(held.as_slice().len() <= 4);
	}

	#[test]
	fn read_until_bounds_a_line_without_its_delimiter() {
		let mut held = Held::with_limit(3);
		let mut input = io::BufReader::new(&b"ab\ncdef"[..]);
		assert_eq!(held.read_until(&mut input, b'\n').unwrap(), 3);
		held.clear();
		assert!(is_too_long(&held.read_until(&mut input, b'\n').unwrap_err()));
	}

	#[test]
	fn metadata_counts_against_the_limit() {
		let mut held = Held::with_limit(4);
		held.extend_from_slice(b"ab").unwrap();
		held.charge(2).unwrap();
		assert_eq!(held.push(b'c'), Err(TooLong { limit: 4 }));
		held.release(2);
		held.push(b'c').unwrap();
	}

	#[test]
	fn the_message_names_the_limit() {
		assert_eq!(TooLong::MAX.to_string(), "input longer than 268435456 bytes");
		assert_eq!(check(INPUT_MAX), Ok(()));
		assert_eq!(check(INPUT_MAX + 1), Err(TooLong::MAX));
	}
}
