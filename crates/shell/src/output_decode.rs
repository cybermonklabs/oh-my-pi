//! Decode child-process stdout/stderr into Unicode.
//!
//! Modern tools emit UTF-8 (Python with `PYTHONUTF8`, Node, Rust). Native
//! Windows programs on a CJK system write the ANSI code page to pipes — CP936
//! (GBK) on Simplified Chinese — and treating those bytes as UTF-8 replaces
//! them with U+FFFD (乱码).
//!
//! Encoding is decided where its unit is known. Each external program writing
//! into the capture or a command substitution writes into its own relay (see
//! [`external_output_decoding`] and the host's output relays) and is decoded on
//! its own: UTF-8 until a complete invalid sequence, then, on Windows, the
//! rest of that program's output from the process ANSI code page (`GetACP`)
//! unless that page is already UTF-8. Builtins write into the capture
//! directly, and what they write is judged line by line ([`CaptureDecoder`]),
//! so a stray byte from `printf` or `cut` cannot change the lines after it.
//! Pipeline pipes and files are never decoded: binary data stays intact.
//!
//! Valid UTF-8 always wins, including bytes that are also valid ACP (GBK 一 is
//! `D2 BB`, which is U+04BB in UTF-8). Overlap is ambiguous; this prefers the
//! modern-tool default over guessing language. Within one program's output
//! the ACP switch is permanent, so once it has shown ACP text, later bytes
//! that are also valid UTF-8 still decode as ACP.

#[cfg(windows)]
use std::str;
use std::{mem, sync::Arc};

use xutf::{DecodeError, Incomplete, REPLACEMENT_CHARACTER};

use crate::sys::{ByteDecoder, OutputDecoding};

/// UTF-8 console / system code page. Fallback is a no-op: invalid UTF-8 stays
/// replacement characters rather than being re-decoded as itself.
#[cfg(windows)]
const CP_UTF8: u32 = 65001;

/// The encoding an output decodes from, with the start of a character the
/// last read cut off.
enum Mode {
	Utf8(Incomplete),
	#[cfg(windows)]
	Acp(Vec<u8>),
}

/// Incremental decoder for one stdout/stderr stream.
pub struct OutputDecoder {
	mode:              Mode,
	/// How many of the held bytes, from the first, [`Self::release`] already
	/// gave out. They stay until the bytes after them show where their
	/// character ends, and that character is then dropped.
	released:          usize,
	#[cfg(windows)]
	fallback_codepage: u32,
}

impl Default for OutputDecoder {
	fn default() -> Self {
		Self::new()
	}
}

impl OutputDecoder {
	/// Decode with the host ANSI code page as the Windows fallback.
	/// Not `const`: `GetACP` is an FFI call.
	#[cfg(windows)]
	pub fn new() -> Self {
		Self::with_fallback_codepage(acp())
	}

	/// Decode as UTF-8 only; no ANSI fallback exists off Windows.
	#[cfg(not(windows))]
	pub const fn new() -> Self {
		Self { mode: Mode::Utf8(Incomplete::empty()), released: 0 }
	}

	/// Decode as UTF-8 only, with invalid sequences as U+FFFD.
	pub const fn utf8() -> Self {
		Self {
			mode: Mode::Utf8(Incomplete::empty()),
			released: 0,
			#[cfg(windows)]
			fallback_codepage: CP_UTF8,
		}
	}

	/// Decode with an explicit ANSI fallback. Used by tests so GBK fixtures
	/// run on any Windows host, not only a Chinese ACP.
	#[cfg(windows)]
	pub const fn with_fallback_codepage(codepage: u32) -> Self {
		Self {
			mode:              Mode::Utf8(Incomplete::empty()),
			released:          0,
			fallback_codepage: codepage,
		}
	}

	/// Push the next pipe read. Returns text that is safe to emit now;
	/// incomplete UTF-8 / DBCS sequences stay buffered.
	pub fn push(&mut self, bytes: &[u8]) -> String {
		if self.released > 0 {
			return self.push_released(bytes);
		}
		match &mut self.mode {
			Mode::Utf8(held) => {
				let held = mem::replace(held, Incomplete::empty());
				self.push_utf8(held, bytes)
			},
			#[cfg(windows)]
			Mode::Acp(held) => {
				held.extend_from_slice(bytes);
				decode_acp(self.fallback_codepage, held, false)
			},
		}
	}

	/// Flush held bytes at EOF.
	pub fn finish(&mut self) -> String {
		if self.released > 0 {
			return self.finish_released();
		}
		match &mut self.mode {
			Mode::Utf8(held) if held.is_empty() => String::new(),
			Mode::Utf8(held) => {
				// The output ends in the middle of a character.
				let held = mem::replace(held, Incomplete::empty());
				self
					.fall_back(&held.buffer[..usize::from(held.buffer_len)], &[], true)
					.unwrap_or_else(|| REPLACEMENT_CHARACTER.to_owned())
			},
			#[cfg(windows)]
			Mode::Acp(held) => decode_acp(self.fallback_codepage, held, true),
		}
	}

	/// Give out the held bytes while the stream goes on, as
	/// [`ByteDecoder::release`] says.
	///
	/// In UTF-8 the held bytes are the start of one character. They come out
	/// as the end of the stream would give them: U+FFFD, or where this
	/// decoder has an ANSI fallback, the code page's reading of them (a
	/// CP1252 `é` at the end of a program's output stays `é`; a lone lead
	/// byte of a double-byte code page is what the code page makes of it). A
	/// stream already read from the code page holds at most the lead byte of
	/// a double-byte character, and it comes out as U+FFFD.
	///
	/// The released bytes stay held, marked as given out, until the bytes
	/// after them show where their character ends; that whole character is
	/// then dropped, and no other byte. It ends:
	/// - while the stream is read as UTF-8, after the continuation bytes that
	///   finish it, if they come;
	/// - otherwise, on a decoder that reads the code page or can fall back to
	///   it, where the code page ends it: one byte later if the code page reads
	///   the released bytes as ending in a lead byte and reads that lead with
	///   the next byte as one character, else right after them;
	/// - otherwise (UTF-8 with no fallback) after the continuation bytes that
	///   came before the sequence broke off: with the released bytes they are
	///   one invalid sequence, the U+FFFD the release gave out.
	///
	/// The byte a released lead takes can be ASCII: `@` through `~` after
	/// some leads of 932, 936 and 950, and a letter after some leads of 949.
	/// A `D` that a process still holding the pipe writes right after such a
	/// lead is dropped. The next command's output never is, since it has a
	/// relay and a pipe of its own. The bytes after the released character
	/// are decoded as if it had never been written.
	///
	/// A second release before that character ends gives nothing: all that
	/// is held then is that character.
	pub fn release(&mut self) -> String {
		// A push settles the released character unless it still waits for
		// its rest as UTF-8, and then nothing after it is held.
		if self.released > 0 || self.held().is_empty() {
			return String::new();
		}
		// After a push, at most the start of one character is held:
		// everything before it was decoded.
		self.released = self.held().len();
		#[cfg(windows)]
		if matches!(self.mode, Mode::Utf8(_)) && has_acp_fallback(self.fallback_codepage) {
			// What the end of the stream would read, in the code page.
			return read_acp(self.fallback_codepage, self.held());
		}
		REPLACEMENT_CHARACTER.to_owned()
	}

	/// [`Self::push`] while the released bytes wait for the bytes after them
	/// to show where their character ends. Once they show it, drops that
	/// character (the release gave it out already) and decodes the rest.
	fn push_released(&mut self, bytes: &[u8]) -> String {
		match &mut self.mode {
			Mode::Utf8(held) => {
				let mut held = mem::replace(held, Incomplete::empty());
				let Some((completed, rest)) = held.try_complete(bytes) else {
					// Still the start of a UTF-8 character: the next bytes
					// show whether they finish it.
					self.mode = Mode::Utf8(held);
					return String::new();
				};
				let released = mem::take(&mut self.released);
				let (head, end) = match completed {
					// Completion can include later characters: drop only the first.
					Ok(text) => (text.as_bytes(), text.chars().next().map_or(0, char::len_utf8)),
					Err(malformed) => {
						let next = malformed.get(released).or_else(|| rest.first()).copied();
						let end = self
							.code_page_end(&malformed[..released], next)
							.unwrap_or(malformed.len());
						(malformed, end)
					},
				};
				self.decode_after(head, rest, end)
			},
			// All it holds is the released lead. An empty read waits: the
			// byte after the lead shows where its character ends.
			#[cfg(windows)]
			Mode::Acp(_) if bytes.is_empty() => String::new(),
			#[cfg(windows)]
			Mode::Acp(held) => {
				let held = mem::take(held);
				self.released = 0;
				let end = self
					.code_page_end(&held, bytes.first().copied())
					.unwrap_or(held.len());
				self.decode_after(&held, bytes, end)
			},
		}
	}

	/// [`Self::finish`] while the released bytes wait for the bytes after
	/// them: the end of the stream ends their character.
	fn finish_released(&mut self) -> String {
		let released = mem::take(&mut self.released);
		match &mut self.mode {
			Mode::Utf8(held) => {
				let held = mem::replace(held, Incomplete::empty());
				let held = &held.buffer[..usize::from(held.buffer_len)];
				// Without the code page, what came after the released bytes
				// continued them as UTF-8 to the end: with them it is one
				// unfinished sequence, the U+FFFD the release gave out.
				let end = self
					.code_page_end(&held[..released], held.get(released).copied())
					.unwrap_or(held.len());
				let mut out = self.decode_after(held, &[], end);
				out.push_str(&self.finish());
				out
			},
			// All it holds is the released lead.
			#[cfg(windows)]
			Mode::Acp(held) => {
				held.clear();
				String::new()
			},
		}
	}

	/// Decodes `head` and then `rest`, the held bytes and the read after
	/// them, past their first `end` bytes, the released character, as if
	/// that character had never been written.
	fn decode_after(&mut self, head: &[u8], rest: &[u8], end: usize) -> String {
		let (head, rest) = match head.get(end..) {
			Some(head) => (head, rest),
			None => (&[][..], &rest[end - head.len()..]),
		};
		let mut out = self.push(head);
		out.push_str(&self.push(rest));
		out
	}

	/// Where the code page ends the character that `released`, the released
	/// bytes, start: one byte after them if it reads them as ending in a lead
	/// byte and reads that lead with `next`, the byte after them, as one
	/// character, else right after them. `None` on a decoder that neither
	/// reads the code page nor can fall back to it.
	#[cfg(windows)]
	fn code_page_end(&self, released: &[u8], next: Option<u8>) -> Option<usize> {
		let codepage = self.fallback_codepage;
		if !has_acp_fallback(codepage) {
			return None;
		}
		let lead_at = complete_acp_len(codepage, released, false);
		let trail_follows = lead_at < released.len()
			&& next.is_some_and(|byte| one_character(codepage, [released[lead_at], byte]));
		Some(released.len() + usize::from(trail_follows))
	}

	/// No ANSI fallback exists off Windows: UTF-8 alone ends the released
	/// character.
	#[cfg(not(windows))]
	#[expect(clippy::unused_self, reason = "the Windows fallback reads the code page")]
	const fn code_page_end(&self, _: &[u8], _: Option<u8>) -> Option<usize> {
		None
	}

	/// The start of a character the last read cut off.
	fn held(&self) -> &[u8] {
		match &self.mode {
			Mode::Utf8(held) => &held.buffer[..usize::from(held.buffer_len)],
			#[cfg(windows)]
			Mode::Acp(held) => held,
		}
	}

	/// Decodes `bytes` as UTF-8 after `held`, the start of a character the
	/// last read cut off, and holds the character `bytes` cut off in turn.
	fn push_utf8(&mut self, mut held: Incomplete, mut bytes: &[u8]) -> String {
		let mut out = String::with_capacity(bytes.len());
		if !held.is_empty() {
			let Some((completed, rest)) = held.try_complete(bytes) else {
				self.mode = Mode::Utf8(held);
				return out;
			};
			match completed {
				Ok(text) => out.push_str(text),
				Err(malformed) => match self.fall_back(malformed, rest, false) {
					Some(text) => return text,
					None => out.push_str(REPLACEMENT_CHARACTER),
				},
			}
			bytes = rest;
		}
		loop {
			match xutf::decode(bytes) {
				Ok(text) => {
					out.push_str(text);
					return out;
				},
				Err(DecodeError::Invalid { valid_prefix, invalid_sequence, remaining_input }) => {
					out.push_str(valid_prefix);
					if let Some(text) = self.fall_back(invalid_sequence, remaining_input, false) {
						out.push_str(&text);
						return out;
					}
					out.push_str(REPLACEMENT_CHARACTER);
					bytes = remaining_input;
				},
				Err(DecodeError::Incomplete { valid_prefix, incomplete_suffix }) => {
					out.push_str(valid_prefix);
					self.mode = Mode::Utf8(incomplete_suffix);
					return out;
				},
			}
		}
	}

	/// Decodes `malformed` UTF-8 and the `rest` after it from the ANSI code
	/// page, which then decodes the rest of the output: one encoding per
	/// command, since cmd/chcp write ACP for the whole stream and UTF-8
	/// resumed after a bad byte would be ACP mojibake. `None` when the code
	/// page cannot decode what UTF-8 cannot.
	#[cfg(windows)]
	fn fall_back(&mut self, malformed: &[u8], rest: &[u8], eof: bool) -> Option<String> {
		if !has_acp_fallback(self.fallback_codepage) {
			return None;
		}
		let mut held = [malformed, rest].concat();
		let text = decode_acp(self.fallback_codepage, &mut held, eof);
		self.mode = Mode::Acp(held);
		Some(text)
	}

	/// No ANSI fallback exists off Windows: malformed UTF-8 stays U+FFFD.
	#[cfg(not(windows))]
	#[expect(clippy::unused_self, reason = "the Windows fallback switches the decoding mode")]
	const fn fall_back(&self, _: &[u8], _: &[u8], _: bool) -> Option<String> {
		None
	}
}

/// Decodes the complete characters of `held` from `codepage`, keeping a DBCS
/// lead byte the last read cut off unless at `eof`.
#[cfg(windows)]
fn decode_acp(codepage: u32, held: &mut Vec<u8>, eof: bool) -> String {
	let len = complete_acp_len(codepage, held, eof);
	let text = read_acp(codepage, &held[..len]);
	held.drain(..len);
	text
}

/// `bytes` read from `codepage`, as if they were all there is.
#[cfg(windows)]
fn read_acp(codepage: u32, bytes: &[u8]) -> String {
	decode_codepage(codepage, bytes, 0)
		.unwrap_or_else(|| String::from_utf8_lossy(bytes).into_owned())
}

/// The hook that decodes each external program's output with the host ANSI
/// code page as its fallback, or `None` where no fallback exists (off
/// Windows, or a UTF-8 system code page).
pub fn external_output_decoding() -> Option<Arc<dyn OutputDecoding>> {
	#[cfg(windows)]
	{
		let codepage = acp();
		has_acp_fallback(codepage)
			.then(|| Arc::new(AcpOutputDecoding { codepage }) as Arc<dyn OutputDecoding>)
	}
	#[cfg(not(windows))]
	None
}

/// Decodes each external program's output as UTF-8 with an ANSI fallback.
#[cfg(windows)]
struct AcpOutputDecoding {
	codepage: u32,
}

#[cfg(windows)]
impl OutputDecoding for AcpOutputDecoding {
	fn decoder(&self) -> Box<dyn ByteDecoder> {
		Box::new(OutputDecoder::with_fallback_codepage(self.codepage))
	}
}

impl ByteDecoder for OutputDecoder {
	fn push(&mut self, bytes: &[u8]) -> String {
		Self::push(self, bytes)
	}

	fn holds_bytes(&self) -> bool {
		// The released bytes were given out already.
		self.held().len() > self.released
	}

	fn finish(&mut self) -> String {
		Self::finish(self)
	}

	fn release(&mut self) -> String {
		Self::release(self)
	}
}

/// Longest line the capture holds back before judging it anyway.
#[cfg(windows)]
const MAX_HELD_LINE: usize = 64 * 1024;

/// Decodes the shell's capture pipe, judging each line on its own.
///
/// External programs reach the capture already decoded by their relays, so
/// bytes that are not UTF-8 there came through a builtin: `printf '\xeb'`,
/// `cut` through a character, `cat` of a legacy file, or a native program's
/// output passed along a pipeline (`dir | head`). With an ANSI fallback each
/// line is judged on its own (see `judge_line`), so a stray byte cannot
/// change any other line.
pub struct CaptureDecoder {
	mode: CaptureMode,
}

enum CaptureMode {
	/// No ANSI fallback: UTF-8, invalid sequences as U+FFFD.
	Utf8(OutputDecoder),
	#[cfg(windows)]
	Lines(LineDecoder),
}

impl Default for CaptureDecoder {
	fn default() -> Self {
		Self::new()
	}
}

impl CaptureDecoder {
	/// Judges lines against the host ANSI code page where one can decode what
	/// UTF-8 cannot; UTF-8 alone otherwise.
	#[cfg_attr(
		not(windows),
		expect(clippy::missing_const_for_fn, reason = "reads the ANSI code page on Windows")
	)]
	pub fn new() -> Self {
		#[cfg(windows)]
		{
			let codepage = acp();
			if has_acp_fallback(codepage) {
				return Self::with_codepage(codepage);
			}
		}
		Self { mode: CaptureMode::Utf8(OutputDecoder::utf8()) }
	}

	/// Judges lines against `codepage`. Used by tests so code-page fixtures
	/// run on any Windows host.
	#[cfg(windows)]
	fn with_codepage(codepage: u32) -> Self {
		Self { mode: CaptureMode::Lines(LineDecoder::new(codepage)) }
	}

	/// Push the next pipe read. Returns text that is safe to emit now.
	pub fn push(&mut self, bytes: &[u8]) -> String {
		match &mut self.mode {
			CaptureMode::Utf8(decoder) => decoder.push(bytes),
			#[cfg(windows)]
			CaptureMode::Lines(lines) => lines.push(bytes),
		}
	}

	/// Whether part of a line is held back waiting for its end; a reader
	/// releases it with [`Self::flush_line`] once the output goes quiet.
	pub const fn holds_line(&self) -> bool {
		match &self.mode {
			CaptureMode::Utf8(_) => false,
			#[cfg(windows)]
			CaptureMode::Lines(lines) => lines.holds_undecided(),
		}
	}

	/// Judges the held part of the line as if it ended here, except for an
	/// incomplete UTF-8 character at its end, which waits for its next bytes.
	#[cfg_attr(
		not(windows),
		expect(clippy::missing_const_for_fn, reason = "decodes the held line on Windows")
	)]
	pub fn flush_line(&mut self) -> String {
		match &mut self.mode {
			CaptureMode::Utf8(_) => String::new(),
			#[cfg(windows)]
			CaptureMode::Lines(lines) => lines.flush_complete(),
		}
	}

	/// Flush held bytes at EOF.
	pub fn finish(&mut self) -> String {
		match &mut self.mode {
			CaptureMode::Utf8(decoder) => decoder.finish(),
			#[cfg(windows)]
			CaptureMode::Lines(lines) => lines.finish(),
		}
	}
}

/// Judges the capture line by line against an ANSI code page.
#[cfg(windows)]
struct LineDecoder {
	codepage:  u32,
	/// Whether the code page has multibyte characters, so that a UTF-8
	/// character cut short can also read as one (CP949 `EA B0` is 媛). In a
	/// single-byte page a lone `E9` at a line's end is `é`, not a cut.
	multibyte: bool,
	/// The current line from its first non-ASCII byte on, held until the line
	/// ends; ASCII before it reads the same in every code page.
	held:      Vec<u8>,
	/// Whether `held` is only an incomplete UTF-8 character that a flush kept
	/// for its next bytes, so there is nothing to judge until they come.
	tail_kept: bool,
	/// The encoding a partial flush chose for the current line; the rest of
	/// the line keeps it until its newline.
	line:      Option<LineEncoding>,
}

#[cfg(windows)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum LineEncoding {
	Utf8,
	Ansi,
}

#[cfg(windows)]
impl LineDecoder {
	fn new(codepage: u32) -> Self {
		Self {
			codepage,
			multibyte: max_char_size(codepage) > 1,
			held: Vec::new(),
			tail_kept: false,
			line: None,
		}
	}

	/// Emits ASCII as it comes and each line holding other bytes once it ends.
	fn push(&mut self, mut bytes: &[u8]) -> String {
		self.tail_kept = false;
		let mut out = String::with_capacity(bytes.len());
		loop {
			if self.held.is_empty() {
				let ascii = bytes
					.iter()
					.position(|byte| !byte.is_ascii())
					.unwrap_or(bytes.len());
				if bytes[..ascii].contains(&b'\n') {
					self.line = None;
				}
				// SAFETY: ASCII is valid UTF-8.
				out.push_str(unsafe { str::from_utf8_unchecked(&bytes[..ascii]) });
				bytes = &bytes[ascii..];
				if bytes.is_empty() {
					return out;
				}
			}
			let Some(end) = bytes.iter().position(|&byte| byte == b'\n') else {
				self.held.extend_from_slice(bytes);
				if self.held.len() >= MAX_HELD_LINE {
					out.push_str(&self.flush_complete());
				}
				return out;
			};
			self.held.extend_from_slice(&bytes[..end]);
			out.push_str(&self.decode(&self.held, self.encoding_for(&self.held)));
			self.held.clear();
			self.line = None;
			out.push('\n');
			bytes = &bytes[end + 1..];
		}
	}

	const fn holds_undecided(&self) -> bool {
		!self.held.is_empty() && !self.tail_kept
	}

	/// Decodes the held bytes as if the line ended here, keeping back a
	/// character still incomplete in their encoding for its next bytes: an
	/// incomplete UTF-8 sequence when they are UTF-8, otherwise a DBCS lead
	/// byte (`81` in CP936, which is no UTF-8 prefix). The encoding chosen
	/// holds for the rest of the line.
	fn flush_complete(&mut self) -> String {
		let utf8_tail = incomplete_utf8_tail(&self.held);
		let utf8 = match self.line {
			Some(encoding) => encoding == LineEncoding::Utf8,
			None => str::from_utf8(&self.held[..self.held.len() - utf8_tail]).is_ok(),
		};
		let keep = if utf8 {
			utf8_tail
		} else {
			self.held.len() - complete_acp_len(self.codepage, &self.held, false)
		};
		let end = self.held.len() - keep;
		let mut text = String::new();
		if end > 0 {
			let encoding = self.encoding_for(&self.held[..end]);
			text = self.decode(&self.held[..end], encoding);
			self.line = Some(encoding);
		}
		self.held.drain(..end);
		self.tail_kept = !self.held.is_empty();
		text
	}

	fn finish(&mut self) -> String {
		let text = self.decode(&self.held, self.encoding_for(&self.held));
		self.held.clear();
		self.tail_kept = false;
		self.line = None;
		text
	}

	fn encoding_for(&self, bytes: &[u8]) -> LineEncoding {
		self.line.unwrap_or_else(|| self.judge(bytes))
	}

	fn decode(&self, bytes: &[u8], encoding: LineEncoding) -> String {
		match encoding {
			LineEncoding::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
			LineEncoding::Ansi => decode_codepage(self.codepage, bytes, 0)
				.unwrap_or_else(|| String::from_utf8_lossy(bytes).into_owned()),
		}
	}

	/// Judges one line, or the part of it from its first non-ASCII byte.
	/// Valid UTF-8 is UTF-8. Otherwise it is ANSI text when it strict-decodes
	/// in the code page and reads worse as UTF-8 — fewer valid multibyte
	/// characters than invalid sequences — unless, in a multibyte page, its
	/// only flaw is a character cut short at its end, as `cut -c` and
	/// `head -c` leave. Anything else is UTF-8 with U+FFFD, so `ok\xeb` loses
	/// one byte, not the lines after it.
	fn judge(&self, bytes: &[u8]) -> LineEncoding {
		if str::from_utf8(bytes).is_ok() {
			return LineEncoding::Utf8;
		}
		let shape = Utf8Shape::of(bytes);
		let cut_short_only = self.multibyte && shape.invalid == 0 && shape.cut_tail;
		if !cut_short_only
			&& shape.multibyte < shape.invalid + usize::from(shape.cut_tail)
			&& decode_codepage(
				self.codepage,
				bytes,
				windows_sys::Win32::Globalization::MB_ERR_INVALID_CHARS,
			)
			.is_some()
		{
			return LineEncoding::Ansi;
		}
		LineEncoding::Utf8
	}
}

/// Length of the incomplete UTF-8 character `bytes` end in, or 0.
#[cfg(windows)]
fn incomplete_utf8_tail(bytes: &[u8]) -> usize {
	(1..=bytes.len().min(3))
		.find(|&len| {
			matches!(
				xutf::decode(&bytes[bytes.len() - len..]),
				Err(DecodeError::Incomplete { valid_prefix: "", .. })
			)
		})
		.unwrap_or(0)
}

/// The longest character of `codepage`, in bytes.
#[cfg(windows)]
fn max_char_size(codepage: u32) -> u32 {
	let mut info = windows_sys::Win32::Globalization::CPINFO {
		MaxCharSize: 0,
		DefaultChar: [0; 2],
		LeadByte:    [0; 12],
	};
	// SAFETY: `info` is a valid `CPINFO` for the call to fill.
	let ok = unsafe { windows_sys::Win32::Globalization::GetCPInfo(codepage, &raw mut info) };
	if ok == 0 { 1 } else { info.MaxCharSize }
}

/// How bytes read as UTF-8.
#[cfg(windows)]
struct Utf8Shape {
	/// Valid characters beyond ASCII.
	multibyte: usize,
	/// Invalid sequences, not counting an incomplete one at the end.
	invalid:   usize,
	/// Whether the bytes end in an incomplete character.
	cut_tail:  bool,
}

#[cfg(windows)]
impl Utf8Shape {
	fn of(mut bytes: &[u8]) -> Self {
		let mut shape = Self { multibyte: 0, invalid: 0, cut_tail: false };
		loop {
			let (valid, rest) = match xutf::decode(bytes) {
				Ok(text) => (text, None),
				Err(DecodeError::Invalid { valid_prefix, remaining_input, .. }) => {
					(valid_prefix, Some(remaining_input))
				},
				Err(DecodeError::Incomplete { valid_prefix, .. }) => {
					shape.cut_tail = true;
					(valid_prefix, None)
				},
			};
			shape.multibyte += valid.chars().filter(|ch| !ch.is_ascii()).count();
			let Some(rest) = rest else { return shape };
			shape.invalid += 1;
			bytes = rest;
		}
	}
}

/// Whether `codepage` can decode what UTF-8 cannot. A UTF-8 system code page
/// cannot: invalid UTF-8 stays replacement characters rather than being
/// re-decoded as itself.
#[cfg(windows)]
const fn has_acp_fallback(codepage: u32) -> bool {
	codepage != 0 && codepage != CP_UTF8
}

#[cfg(windows)]
fn acp() -> u32 {
	// SAFETY: GetACP has no preconditions.
	unsafe { windows_sys::Win32::Globalization::GetACP() }
}

#[cfg(windows)]
fn is_dbcs_lead(codepage: u32, byte: u8) -> bool {
	// SAFETY: `IsDBCSLeadByteEx` accepts any code-page id; unknown pages return
	// false.
	unsafe { windows_sys::Win32::Globalization::IsDBCSLeadByteEx(codepage, byte) != 0 }
}

/// Whether `codepage` reads `pair`, a lead byte and the byte after it, as
/// one character, by the system's own table.
#[cfg(windows)]
fn one_character(codepage: u32, pair: [u8; 2]) -> bool {
	decode_codepage(codepage, &pair, windows_sys::Win32::Globalization::MB_ERR_INVALID_CHARS)
		.is_some_and(|text| text.chars().count() == 1)
}

/// Bytes at the start of `bytes` that form complete ACP characters.
///
/// A trail byte in GBK/Shift-JIS can itself be a lead-byte value, so holding
/// back whatever happens to be last is wrong — walk from the start of the
/// ACP segment instead.
#[cfg(windows)]
fn complete_acp_len(codepage: u32, bytes: &[u8], eof: bool) -> usize {
	let mut index = 0;
	while index < bytes.len() {
		if is_dbcs_lead(codepage, bytes[index]) {
			if index + 1 < bytes.len() {
				index += 2;
			} else {
				return if eof { bytes.len() } else { index };
			}
		} else {
			index += 1;
		}
	}
	index
}

/// Decodes `bytes` from `codepage`; `flags` are `MultiByteToWideChar`'s
/// (`MB_ERR_INVALID_CHARS` fails on an invalid character instead of
/// replacing it).
#[cfg(windows)]
fn decode_codepage(codepage: u32, bytes: &[u8], flags: u32) -> Option<String> {
	if bytes.is_empty() {
		return Some(String::new());
	}
	let len = i32::try_from(bytes.len()).ok()?;
	// SAFETY: `bytes` is a valid slice of `len` bytes; a null wide-char buffer
	// with cchWideChar=0 is the documented size-query form.
	let needed = unsafe {
		windows_sys::Win32::Globalization::MultiByteToWideChar(
			codepage,
			flags,
			bytes.as_ptr(),
			len,
			std::ptr::null_mut(),
			0,
		)
	};
	if needed <= 0 {
		return None;
	}
	let mut wide = vec![0u16; needed as usize];
	// SAFETY: `wide` has `needed` UTF-16 units, matching the size query.
	let written = unsafe {
		windows_sys::Win32::Globalization::MultiByteToWideChar(
			codepage,
			flags,
			bytes.as_ptr(),
			len,
			wide.as_mut_ptr(),
			needed,
		)
	};
	if written <= 0 {
		return None;
	}
	Some(String::from_utf16_lossy(&wide[..written as usize]))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn utf8_passthrough() {
		let mut decoder = OutputDecoder::new();
		assert_eq!(decoder.push("hello 中文\n".as_bytes()), "hello 中文\n");
		assert_eq!(decoder.finish(), "");
	}

	#[test]
	fn incomplete_utf8_is_held_then_flushed() {
		let mut decoder = OutputDecoder::new();
		// First byte of UTF-8 中 (E4 B8 AD).
		assert_eq!(decoder.push(&[0xe4]), "");
		assert_eq!(decoder.push(&[0xb8, 0xad]), "中");
		assert_eq!(decoder.finish(), "");
	}

	/// UTF-8 only: where the host has an ANSI fallback, the end of the stream
	/// reads these bytes from the code page instead
	/// (`incomplete_utf8_at_eof_falls_back_to_acp`).
	#[test]
	fn incomplete_utf8_at_eof_becomes_replacement() {
		let mut decoder = OutputDecoder::utf8();
		assert_eq!(decoder.push(&[0xe4]), "");
		assert_eq!(decoder.finish(), "\u{FFFD}");
	}

	/// A release while the stream goes on gives an unfinished character out
	/// as one U+FFFD; the bytes that would have finished it (here A5, the end
	/// of 日) are part of it and are dropped, so the rest decodes as before.
	#[test]
	fn release_gives_an_unfinished_character_as_one_replacement() {
		let mut decoder = OutputDecoder::utf8();
		assert_eq!(decoder.push(b"done\n\xe6\x97"), "done\n");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(&[0xa5]), "");
		assert_eq!(decoder.push("本\n".as_bytes()), "本\n");
		assert_eq!(decoder.finish(), "");
	}

	/// The newline after a released UTF-8 character still reaches the consumer,
	/// even when xutf returns both characters in the completed text.
	#[test]
	fn release_preserves_a_newline_after_a_completed_character() {
		let mut decoder = OutputDecoder::utf8();
		assert_eq!(decoder.push(b"ab\xc3"), "ab");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(b"\xa9\n"), "\n");
		assert_eq!(decoder.finish(), "");
	}

	/// A complete multibyte character can share xutf's four-byte buffer with
	/// the released character; it and the input beyond that buffer must survive.
	#[test]
	fn release_preserves_multibyte_text_in_the_completion_buffer() {
		let mut decoder = OutputDecoder::utf8();
		assert_eq!(decoder.push(b"\xc3"), "");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(b"\xa9\xc2\xa2\n"), "¢\n");
		assert_eq!(decoder.finish(), "");
	}

	/// Text after the released character survives when xutf stops its completed
	/// text before a malformed sequence or a new character cut off by the read.
	#[test]
	fn release_preserves_text_before_a_malformed_or_incomplete_tail() {
		let cases: [(&[u8], &str); 2] = [(b"\xa9x\xff\xe4", "x\u{FFFD}"), (b"\xa9x\xe4", "x")];
		for (rest, expected) in cases {
			let mut decoder = OutputDecoder::utf8();
			assert_eq!(decoder.push(b"\xc3"), "");
			assert_eq!(decoder.release(), "\u{FFFD}");
			assert_eq!(decoder.push(rest), expected, "{rest:02x?}");
			assert_eq!(decoder.push(b"\xb8\xad\n"), "中\n");
			assert_eq!(decoder.finish(), "");
		}
	}

	/// Only continuation bytes are dropped after a release, at most as many as
	/// the released character lacked, across reads; any other byte ends the
	/// drop, and a character it starts is decoded whole.
	#[test]
	fn release_drops_only_the_rest_of_its_character() {
		let mut decoder = OutputDecoder::utf8();
		// F0 9F of a four-byte character: two continuation bytes are its rest.
		assert_eq!(decoder.push(&[0xf0, 0x9f]), "");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(&[0x98]), "");
		assert_eq!(decoder.push(&[0x80, b'x', 0x80]), "x\u{FFFD}");
		// E4 released; `!` ends the drop and E4 B8 AD that follows is 中.
		assert_eq!(decoder.push(&[0xe4]), "");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(&[b'!', 0xe4]), "!");
		assert_eq!(decoder.push(&[0xb8, 0xad]), "中");
		// E0 takes A0-BF next: 80 is no part of it, and is a U+FFFD of its
		// own, as it is when nothing was released.
		assert_eq!(decoder.push(&[0xe0]), "");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(&[0x80, b'y']), "\u{FFFD}y");
		// The end of the stream ends a character still waiting for its rest.
		assert_eq!(decoder.push(&[0xf0]), "");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(&[0x9f]), "");
		assert_eq!(decoder.finish(), "");
	}

	/// With nothing held a release gives nothing and drops nothing.
	#[test]
	fn release_with_nothing_held_changes_nothing() {
		let mut decoder = OutputDecoder::utf8();
		assert_eq!(decoder.push(b"abc"), "abc");
		assert_eq!(decoder.release(), "");
		assert_eq!(decoder.push(&[0x80]), "\u{FFFD}");
		assert_eq!(decoder.finish(), "");
	}

	/// A second release while the first one's character still waits for its
	/// rest gives nothing: all that is held is that character, given out
	/// already. Its rest (here AD, the end of 中) is dropped when it comes,
	/// and `本` after it is read as UTF-8.
	#[test]
	fn a_second_release_gives_nothing_more() {
		let mut decoder = OutputDecoder::utf8();
		assert_eq!(decoder.push(&[0xe4]), "");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(&[0xb8]), "");
		assert_eq!(decoder.release(), "");
		assert_eq!(decoder.push(&[0xad]), "");
		assert_eq!(decoder.push("本\n".as_bytes()), "本\n");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	#[test]
	fn gbk_decodes_to_chinese() {
		// GBK for 中文.
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		assert_eq!(decoder.push(&[0xd6, 0xd0, 0xce, 0xc4]), "中文");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	#[test]
	fn host_acp_decodes_gbk_when_system_is_936() {
		if acp() != 936 {
			return;
		}
		let mut decoder = OutputDecoder::new();
		assert_eq!(decoder.push(&[0xd6, 0xd0, 0xce, 0xc4]), "中文");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	#[test]
	fn gbk_character_split_across_reads() {
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		assert_eq!(decoder.push(&[0xd6]), "");
		assert_eq!(decoder.push(&[0xd0, 0xce, 0xc4, b'\n']), "中文\n");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	#[test]
	fn gbk_holds_real_lead_not_trail_that_looks_like_lead() {
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		// 文 is CE C4; C4 is also a GBK lead value, so a last-byte heuristic
		// would hold it back and mangle 文.
		assert_eq!(decoder.push(&[0xce, 0xc4]), "文");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	#[test]
	fn ascii_prefix_then_gbk() {
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		assert_eq!(decoder.push(b"cmd"), "cmd");
		assert_eq!(decoder.push(&[0xd6, 0xd0, 0xce, 0xc4]), "中文");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	#[test]
	fn utf8_preferred_over_gbk_fallback() {
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		assert_eq!(decoder.push("中文".as_bytes()), "中文");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	#[test]
	fn incomplete_utf8_at_eof_falls_back_to_acp() {
		// CP1252 for é is also an incomplete three-byte UTF-8 prefix. EOF proves
		// this stream is not valid UTF-8, so it must still trigger fallback.
		let mut decoder = OutputDecoder::with_fallback_codepage(1252);
		assert_eq!(decoder.push(&[0xe9]), "");
		assert_eq!(decoder.finish(), "é");
	}

	/// Where the host has an ANSI fallback, a release reads a code-page letter
	/// at the end of a program's output as the end of the stream would:
	/// CP1252 `caf E9` is `café`, not `caf` and U+FFFD. The decoder stays in
	/// UTF-8 for what follows.
	#[cfg(windows)]
	#[test]
	fn release_reads_a_held_letter_from_the_code_page() {
		let mut decoder = OutputDecoder::with_fallback_codepage(1252);
		assert_eq!(decoder.push(b"caf\xe9"), "caf");
		assert_eq!(decoder.release(), "é");
		assert_eq!(decoder.push("日本語\n".as_bytes()), "日本語\n");
		assert_eq!(decoder.finish(), "");
		// GBK 鏃 (E6 97) is also the start of a three-byte UTF-8 character.
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		assert_eq!(decoder.push(b"ok \xe6\x97"), "ok ");
		assert_eq!(decoder.release(), "鏃");
		assert_eq!(decoder.push("日本語\n".as_bytes()), "日本語\n");
		assert_eq!(decoder.finish(), "");
	}

	/// A release is not the end of the stream: where the host has an ANSI
	/// fallback, the held start of a UTF-8 character (E6 97 of 日) is read from
	/// the code page, the rest of that character (A5) is dropped, and the
	/// decoder stays in UTF-8, so `本語` and `日本語` after it are not read from
	/// the code page.
	#[cfg(windows)]
	#[test]
	fn release_keeps_utf8_where_the_host_has_an_ansi_fallback() {
		for (codepage, start) in [(1252, "æ—"), (936, "鏃")] {
			let mut decoder = OutputDecoder::with_fallback_codepage(codepage);
			assert_eq!(decoder.push(b"done\n\xe6\x97"), "done\n", "code page {codepage}");
			assert_eq!(decoder.release(), start, "code page {codepage}");
			let mut rest = vec![0xa5];
			rest.extend_from_slice("本語\n".as_bytes());
			assert_eq!(decoder.push(&rest), "本語\n", "code page {codepage}");
			assert_eq!(decoder.push("日本語".as_bytes()), "日本語", "code page {codepage}");
			assert_eq!(decoder.finish(), "", "code page {codepage}");
		}
	}

	/// In a stream already read from the code page, a release gives the held
	/// lead byte of a double-byte character (CE of 文) as U+FFFD and drops its
	/// trail (C4) when it comes next, so the characters after it keep their
	/// alignment: C4 is itself a GBK lead, and paired with what follows it
	/// would misread `中文`.
	#[cfg(windows)]
	#[test]
	fn release_in_an_acp_stream_drops_the_rest_of_its_character() {
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		// GBK 中, then the lead byte of 文.
		assert_eq!(decoder.push(&[0xd6, 0xd0, 0xce]), "中");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert!(!crate::sys::ByteDecoder::holds_bytes(&decoder), "the released lead is out");
		assert_eq!(decoder.push(&[0xc4, 0xd6, 0xd0, 0xce, 0xc4, b'\r', b'\n']), "中文\r\n");
		// The drop is one byte, and only one the released lead takes: an
		// ASCII control after a released lead is kept.
		assert_eq!(decoder.push(&[0xce]), "");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(b"\r\nok"), "\r\nok");
		assert_eq!(decoder.finish(), "");
	}

	/// On a code-page host, a double-byte lead held while the stream is still
	/// read as UTF-8 (GBK D6, the start of 中, is also a UTF-8 lead) comes out
	/// at the release as the end of the stream reads it, and the byte after
	/// it, its trail, is dropped with it. Kept, the trail would start a
	/// character of its own and misread the text after it: GBK
	/// `D0 | D6 D0 CE C4 0D 0A` read from D0 is `兄形`, then `C4 0D` and the
	/// `\r` lost. One split character per double-byte code page a Windows
	/// host can have; each lead is also a UTF-8 lead.
	#[cfg(windows)]
	#[test]
	fn release_of_a_lead_held_while_reading_utf8_drops_its_trail() {
		// (code page, the character split, the text after it)
		let cases: [(u32, &str, &str); 5] = [
			(936, "中", "中文\r\n"),
			(936, "你", "好世界\r\n"),
			(932, "珥", "日本語\r\n"),
			(949, "한", "글\r\n"),
			(950, "劦", "中文\r\n"),
		];
		for (codepage, split, text) in cases {
			let character = encode(codepage, split);
			assert_eq!(character.len(), 2, "code page {codepage}: {split} is one lead and one trail");
			let mut decoder = OutputDecoder::with_fallback_codepage(codepage);
			let mut head = b"ok ".to_vec();
			head.push(character[0]);
			assert_eq!(decoder.push(&head), "ok ", "code page {codepage}");
			assert!(
				matches!(decoder.mode, Mode::Utf8(_)),
				"code page {codepage}: still reading UTF-8"
			);
			// The end of the stream's reading of the lone lead.
			let mut ended = OutputDecoder::with_fallback_codepage(codepage);
			assert_eq!(ended.push(&character[..1]), "", "code page {codepage}");
			assert_eq!(decoder.release(), ended.finish(), "code page {codepage}");
			let mut rest = character[1..].to_vec();
			rest.extend_from_slice(&encode(codepage, text));
			assert_eq!(decoder.push(&rest), text, "code page {codepage}");
			assert_eq!(decoder.finish(), "", "code page {codepage}");
		}
	}

	/// After a release on a code-page host only the bytes that end the
	/// released character go. CP1252 E9 is the whole of `é`, so A9 (`©`)
	/// after it stays, though it could also have continued E9 as UTF-8: the
	/// decoder holds it until the next byte shows it does not.
	#[cfg(windows)]
	#[test]
	fn release_keeps_a_byte_that_does_not_end_its_character() {
		let mut decoder = OutputDecoder::with_fallback_codepage(1252);
		assert_eq!(decoder.push(b"caf\xe9"), "caf");
		assert_eq!(decoder.release(), "é");
		assert_eq!(decoder.push(&[0xa9]), "");
		assert_eq!(decoder.push(b" 2024\n"), "© 2024\n");
		assert_eq!(decoder.finish(), "");
	}

	/// Bytes after a release that finish the released bytes as a UTF-8
	/// character are its rest and go, read by read, even where the code page
	/// would pair them otherwise (E4 B8 is a GBK character); `本` after them
	/// is read as UTF-8.
	#[cfg(windows)]
	#[test]
	fn release_takes_the_bytes_that_finish_it_as_utf8() {
		// E4 of 中 under 936; E6 of 日 under 1252.
		for (codepage, character) in [(936, "中"), (1252, "日")] {
			let bytes = character.as_bytes();
			let mut decoder = OutputDecoder::with_fallback_codepage(codepage);
			assert_eq!(decoder.push(&bytes[..1]), "", "code page {codepage}");
			assert!(!decoder.release().is_empty(), "code page {codepage}");
			assert_eq!(decoder.push(&bytes[1..2]), "", "code page {codepage}");
			let mut rest = bytes[2..].to_vec();
			rest.extend_from_slice("本\n".as_bytes());
			assert_eq!(decoder.push(&rest), "本\n", "code page {codepage}");
			assert_eq!(decoder.finish(), "", "code page {codepage}");
		}
	}

	/// After a released lead byte, the next byte is dropped only when the
	/// code page reads the two as one character, not whenever some lead of
	/// the page takes that byte. 949 reads no character from C7 and `[` or
	/// `D` (C7 begins 한, C7 D1), so they are kept after a released C7,
	/// whether the stream was still read as UTF-8 (C7 is also a UTF-8 lead)
	/// or already from the code page. In 936 a held A3 (the lead of `，`, no
	/// UTF-8 lead) means the stream is read from the code page: the release
	/// gives U+FFFD, and `D` after it is dropped exactly when the system's
	/// table reads A3 44 as one character (a user-defined character of GBK,
	/// which tables that map that area to private use read).
	#[cfg(windows)]
	#[test]
	fn release_drops_a_byte_only_where_the_released_lead_takes_it() {
		use windows_sys::Win32::Globalization::MB_ERR_INVALID_CHARS;
		let one_character = |codepage, pair: [u8; 2]| {
			decode_codepage(codepage, &pair, MB_ERR_INVALID_CHARS)
				.is_some_and(|text| text.chars().count() == 1)
		};
		assert!(!one_character(949, [0xc7, b'D']), "949 reads C7 44 as one character");
		assert!(!one_character(949, [0xc7, b'[']), "949 reads C7 5B as one character");
		assert!(one_character(949, [0xc7, 0xd1]), "949 does not read C7 D1 as 한");
		for text in ["Data\n", "[INFO]\n"] {
			// C7 held while reading UTF-8.
			let mut decoder = OutputDecoder::with_fallback_codepage(949);
			assert_eq!(decoder.push(b"ok \xc7"), "ok ");
			let mut ended = OutputDecoder::with_fallback_codepage(949);
			assert_eq!(ended.push(&[0xc7]), "");
			assert_eq!(decoder.release(), ended.finish());
			assert_eq!(decoder.push(text.as_bytes()), text, "949, reading UTF-8");
			// 글 (B1 DB) read from the code page, then C7 held.
			let mut decoder = OutputDecoder::with_fallback_codepage(949);
			assert_eq!(decoder.push(&[0xb1, 0xdb, 0xc7]), "글");
			assert_eq!(decoder.release(), "\u{FFFD}");
			assert_eq!(decoder.push(text.as_bytes()), text, "949, reading the code page");
			assert_eq!(decoder.finish(), "");
		}
		let pair = decode_codepage(936, &[0xa3, b'D'], MB_ERR_INVALID_CHARS);
		eprintln!("TABLE 936 reads A3 44 as {pair:?}");
		let pairs = one_character(936, [0xa3, b'D']);
		let mut decoder = OutputDecoder::with_fallback_codepage(936);
		assert_eq!(decoder.push(b"ok \xa3"), "ok ");
		assert_eq!(decoder.release(), "\u{FFFD}");
		assert_eq!(decoder.push(b"Data\n"), if pairs { "ata\n" } else { "Data\n" }, "936");
		assert_eq!(decoder.finish(), "");
	}

	/// The ASCII bytes that a lead byte can take as its trail, by the
	/// system's own tables, are the ones `OutputDecoder::release` names: `@`
	/// through `~` in 932, 936 and 950, and the letters in 949.
	#[cfg(windows)]
	#[test]
	fn ascii_a_lead_byte_can_take_as_its_trail() {
		use windows_sys::Win32::Globalization::MB_ERR_INVALID_CHARS;
		for codepage in [932, 936, 949, 950] {
			let named = |byte: u8| match codepage {
				949 => byte.is_ascii_alphabetic(),
				_ => matches!(byte, b'@'..=b'~'),
			};
			let leads: Vec<u8> = (0x80..=u8::MAX)
				.filter(|&byte| is_dbcs_lead(codepage, byte))
				.collect();
			assert!(!leads.is_empty(), "code page {codepage} has no lead bytes");
			for byte in 0..0x80 {
				let taken = leads.iter().any(|&lead| {
					decode_codepage(codepage, &[lead, byte], MB_ERR_INVALID_CHARS)
						.is_some_and(|text| text.chars().count() == 1)
				});
				assert_eq!(taken, named(byte), "code page {codepage}, byte {byte:#04x}");
			}
		}
	}

	#[cfg(windows)]
	#[test]
	fn utf8_system_codepage_keeps_replacement() {
		let mut decoder = OutputDecoder::with_fallback_codepage(65001);
		assert_eq!(decoder.push(&[0xff]), "\u{FFFD}");
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(windows)]
	fn encode(codepage: u32, text: &str) -> Vec<u8> {
		let wide: Vec<u16> = text.encode_utf16().collect();
		let mut buf = vec![0u8; wide.len() * 4];
		// SAFETY: `wide` and `buf` are valid for the lengths passed.
		let written = unsafe {
			windows_sys::Win32::Globalization::WideCharToMultiByte(
				codepage,
				0,
				wide.as_ptr(),
				i32::try_from(wide.len()).expect("fixture length"),
				buf.as_mut_ptr(),
				i32::try_from(buf.len()).expect("fixture length"),
				std::ptr::null(),
				std::ptr::null_mut(),
			)
		};
		assert!(written > 0, "encode failed");
		buf.truncate(usize::try_from(written).expect("written length"));
		buf
	}

	/// Decodes `bytes` as one capture, in one read and split in two at every
	/// offset, asserting all agree with `expected`.
	#[cfg(windows)]
	fn assert_capture(codepage: u32, bytes: &[u8], expected: &str) {
		for split in 0..=bytes.len() {
			let mut decoder = CaptureDecoder::with_codepage(codepage);
			let mut out = decoder.push(&bytes[..split]);
			out.push_str(&decoder.push(&bytes[split..]));
			out.push_str(&decoder.finish());
			assert_eq!(out, expected, "cp{codepage} split at {split} of {bytes:02x?}");
		}
	}

	/// A builtin's stray byte (`printf 'ok\n\xeb\n한글\n'`) spoils only its own
	/// line, even where the byte is an ANSI lead byte.
	#[cfg(windows)]
	#[test]
	fn capture_stray_byte_spoils_only_its_line() {
		for codepage in [949, 936, 932] {
			assert_capture(codepage, b"ok\n\xeb\n\xed\x95\x9c\xea\xb8\x80\n", "ok\n\u{FFFD}\n한글\n");
			assert_capture(codepage, b"\xff\n\xed\x95\x9c\n", "\u{FFFD}\n한\n");
		}
		// In a single-byte page every such byte is a letter: `EB` is `ë`.
		assert_capture(1252, b"ok\n\xeb\n\xed\x95\x9c\xea\xb8\x80\n", "ok\n\u{eb}\n한글\n");
	}

	/// `cut -c` and `head -c` cut UTF-8 characters short; in a multibyte page
	/// the remnant is never read as an ANSI character, though `EA B0` is one
	/// in CP949 and GBK.
	#[cfg(windows)]
	#[test]
	fn capture_cut_characters_stay_utf8() {
		for codepage in [949, 936] {
			assert_capture(
				codepage,
				b"\xea\xb0\x80\xeb\n\xed\x95\x9c\xea\n",
				"가\u{FFFD}\n한\u{FFFD}\n",
			);
			assert_capture(
				codepage,
				b"\xea\xb0\n\xeb\x8b\xa4\xec\x9d\x8c \xec\xa4\x84\n",
				"\u{FFFD}\n다음 줄\n",
			);
		}
	}

	/// A single-byte page cannot tell a cut UTF-8 character from a letter, and
	/// a legacy line ending in one (`cat` of CP1252 `caf\xe9`) keeps it.
	#[cfg(windows)]
	#[test]
	fn capture_single_byte_page_keeps_a_letter_at_line_end() {
		assert_capture(1252, b"caf\xe9\n", "café\n");
		assert_capture(1252, b"caf\xe9", "café");
	}

	/// A character a builtin writes in two parts survives the idle flush
	/// between them and the cap on a held line.
	#[cfg(windows)]
	#[test]
	fn capture_flushes_keep_a_split_character() {
		let mut decoder = CaptureDecoder::with_codepage(936);
		assert_eq!(decoder.push(b"\xe4"), "");
		assert_eq!(decoder.flush_line(), "");
		assert!(!decoder.holds_line(), "a kept partial character must not re-arm the idle flush");
		assert_eq!(decoder.push(b"\xb8\xad\n"), "中\n");

		// `D6 D0` is 中; `81` begins 丂 (`81 40`) and is no UTF-8 prefix.
		let mut decoder = CaptureDecoder::with_codepage(936);
		assert_eq!(decoder.push(b"\xd6\xd0\x81"), "");
		assert_eq!(decoder.flush_line(), "中");
		assert!(!decoder.holds_line());
		assert_eq!(decoder.push(b"\x40\n"), "丂\n");

		// Valid UTF-8 is cut at UTF-8 boundaries: `AD` closes 中, though as
		// GBK it would begin a character.
		let mut decoder = CaptureDecoder::with_codepage(936);
		assert_eq!(decoder.push(b"\xe4\xb8\xad"), "");
		assert_eq!(decoder.flush_line(), "中");

		// A line judged ANSI at an idle flush stays ANSI to its newline: GBK
		// `D2 BB` (一) after it is valid UTF-8 (һ) but belongs to the line.
		let mut decoder = CaptureDecoder::with_codepage(936);
		assert_eq!(decoder.push(b"\xd6\xd0"), "");
		assert_eq!(decoder.flush_line(), "中");
		assert_eq!(decoder.push(b"\xd2\xbb\n"), "一\n");
		// The next line is judged afresh.
		assert_eq!(decoder.push("한\n".as_bytes()), "한\n");

		let mut line = "é".as_bytes().to_vec();
		line.resize(MAX_HELD_LINE - 1, b'a');
		line.push(0xe4);
		let mut decoder = CaptureDecoder::with_codepage(936);
		let mut out = decoder.push(&line);
		out.push_str(&decoder.push(b"\xb8\xad\n"));
		out.push_str(&decoder.finish());
		let mut expected = String::from_utf8(line[..line.len() - 1].to_vec()).expect("prefix");
		expected.push_str("中\n");
		assert_eq!(out, expected);
	}

	/// Legacy ANSI output passed along by a builtin (`dir | head`, `cat` of a
	/// legacy file) decodes line by line, beside UTF-8 lines.
	#[cfg(windows)]
	#[test]
	fn capture_ansi_lines_decode_beside_utf8_lines() {
		let cases: [(u32, &str); 9] = [
			(936, " 驱动器 C 中的卷没有标签。\r\n系统找不到指定的文件。\r\n"),
			(936, "涓一一中\r\n"),
			(936, "目录 中文\r\n"),
			(949, "지정된 파일을 찾을 수 없습니다.\r\n"),
			(932, "指定されたファイルが見つかりません。\r\n"),
			(932, "ソ\r\n"),
			(932, "ｿｰｽ\r\n"),
			(950, "許功 程式\r\n"),
			(1252, "Datei nicht gefunden: café\r\n"),
		];
		for (codepage, text) in cases {
			let mut bytes = "héllo\n".as_bytes().to_vec();
			bytes.extend_from_slice(&encode(codepage, text));
			bytes.extend_from_slice("한글\n".as_bytes());
			assert_capture(codepage, &bytes, &format!("héllo\n{text}한글\n"));
		}
	}

	/// ASCII streams at once; a line with other bytes waits for its end or
	/// for the reader to release it (a prompt that ends without a newline).
	#[cfg(windows)]
	#[test]
	fn capture_holds_only_undecided_lines() {
		let mut decoder = CaptureDecoder::with_codepage(936);
		assert_eq!(decoder.push(b"progress 50%\r"), "progress 50%\r");
		assert!(!decoder.holds_line());
		assert_eq!(decoder.push(&encode(936, "请输入:")), "");
		assert!(decoder.holds_line());
		assert_eq!(decoder.flush_line(), "请输入:");
		assert!(!decoder.holds_line());
		assert_eq!(decoder.finish(), "");
	}

	#[cfg(not(windows))]
	#[test]
	fn invalid_utf8_becomes_replacement() {
		let mut decoder = OutputDecoder::new();
		assert_eq!(decoder.push(&[0xff]), "\u{FFFD}");
		assert_eq!(decoder.finish(), "");
	}
}

#[cfg(test)]
mod utf8_tests {
	use super::*;

	#[test]
	fn invalid_sequences_between_text_keep_order_and_hold_the_tail() {
		let mut decoder = OutputDecoder::utf8();
		// Binary-ish output: invalid bytes between text, then the first byte of
		// a three-byte character that the next read completes.
		let mut bytes = Vec::new();
		for _ in 0..1000 {
			bytes.extend_from_slice(&[0xff, b'a', 0xc0, 0x80, b'b']);
		}
		bytes.push(0xe4);
		let decoded = decoder.push(&bytes);
		assert_eq!(decoded, "\u{FFFD}a\u{FFFD}\u{FFFD}b".repeat(1000));
		assert_eq!(decoder.push(&[0xb8, 0xad, b'\n']), "中\n");
		assert_eq!(decoder.finish(), "");
	}
}
