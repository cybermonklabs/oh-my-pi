//! `sed` builtin stream editor.
//!
//! Ported from uutils sed 0.1.1.
//!
//! Pattern and hold spaces preserve raw bytes. Regular expressions retain
//! Unicode character semantics on valid UTF-8 and use single-byte C-locale
//! matching on lines that are not valid UTF-8.

// Program entry point and CLI processing
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

pub mod command {
// Definitions for the compiled code data structures
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::path::PathBuf; // For file descriptors and equivalent
use std::{
	cell::RefCell,
	collections::HashMap,
	ffi::OsString,
	fmt,
	io::{self, BufReader, Read},
	rc::Rc,
};

use crate::{
	host::{Host, ShellPaths},
	sed::error_handling::SedResult,
};

use crate::sed::{
	error_handling::{ScriptLocation, directory_open_error, read_error},
	fast_regex::{Captures, Match, Regex},
	named_writer::NamedWriter,
	script_char_provider::ScriptCharProvider,
	script_line_provider::ScriptLineProvider,
};

#[derive(Debug, Default, Clone)]
#[allow(dead_code, reason = "upstream options retained for command-line compatibility")]
/// Compilation and processing options provided mostly through the
/// command-line interface
pub struct ProcessingContext {
	// Command-line flags with corresponding names
	pub all_output_files: bool,
	pub debug:            bool,
	pub regex_extended:   bool,
	pub follow_symlinks:  bool,
	pub in_place:         bool,
	pub in_place_suffix:  Option<String>,
	pub length:           usize,
	pub quiet:            bool,
	pub posix:            bool,
	pub separate:         bool,
	pub sandbox:          bool,
	pub unbuffered:       bool,
	pub null_data:        bool,
	/// Resolves paths embedded in scripts (`r`, `w`, `s///w`, `-f`) the way
	/// the shell would open them, and supplies the filesystem that every
	/// sed file access (including `-i`) goes through.
	pub paths:            ShellPaths,

	// Other context
	/// Whether `LC_CTYPE` is a UTF-8 locale, which decides how `I` reads a
	/// bracket range and the dotless `ı`.
	pub utf8:                 bool,
	/// Where GNU locates script errors found at run time: the end of the script.
	pub script_end:           String,
	/// Currently processed input file operand, `-` for standard input
	pub input_name:           PathBuf,
	/// Current input line number
	pub line_number:          usize,
	/// True if the line read is the last line
	pub last_line:            bool,
	/// Stop processing further input.
	pub stop_processing:      bool,
	/// Previously compiled RE, saved for reuse when specifying an empty RE.
	/// Shared, never cloned: a cloned `Regex` starts with an empty match cache.
	pub saved_regex:          Option<Rc<Regex>>,
	/// True while the saved RE is one an address supplied and no `s//` has reused.
	pub saved_regex_from_address: bool,
	/// Modification of input processing action
	// This is required to avoid doubly borrowing the reader in the 'N'
	// command.
	pub input_action: Option<InputAction>,
	/// Hold space
	pub hold:                 ByteSpace,
	/// Bytes of the current input file held whole in memory (a regular file
	/// read whole when sed reaches it; the file opened ahead holds none of
	/// its input whole yet), by the memory they keep, counted with the
	/// spaces against `input_limit`.
	pub input_held:           usize,
	/// Bytes the entries queued for the end of the cycle keep of their own
	/// (the line `R` read, the path `r` copied), by their capacity, counted
	/// with the spaces against `input_limit`; the queue's slots count beside
	/// them.
	pub queued_held:          usize,
	/// Bytes the buffers of the files sed keeps open for the script keep, by
	/// their capacity: the read buffer of each file `R` reads lines from,
	/// from its open until it closes at its end ([`read_buffer`]), and the
	/// output buffer of each file `w`, `W` and `s///w` write, from its open
	/// until sed ends. Counted with the spaces against `input_limit`.
	pub io_held:              usize,
	/// The most bytes sed holds at one time, each buffer by the memory it
	/// keeps (its capacity): the pattern and hold spaces, the input held
	/// whole, the append queue, the buffers of the files the script keeps
	/// open and the text a command builds
	/// ([`Host::input_limit`](crate::host::Host::input_limit)).
	pub input_limit:          usize,
	/// Nesting of { } at compile time
	pub parsed_block_nesting: usize,
	/// Command associated with each label
	pub label_to_command_map: HashMap<String, Rc<RefCell<Command>>>,
	/// Commands with a (latchable and resetable) address range
	pub range_commands:       Vec<Rc<RefCell<Command>>>,
	/// True if a substitution was made as specified in the t command
	pub substitution_made:    bool,
	/// Elements to append at the end of each command processing cycle
	pub append_elements:      Vec<AppendElement>,
	/// `R` inputs by file name as written, so commands spelling the same name share one handle;
	/// another spelling of the file (`d/./o`, `d//o`) reads it again (GNU).
	pub line_sources:         HashMap<OsString, Rc<RefCell<LineSource>>>,
}

impl ProcessingContext {
	/// Return the record separator for this invocation.
	pub(super) fn separator(&self) -> u8 {
		if self.null_data { 0 } else { b'\n' }
	}
}

#[derive(Clone, Debug)]
/// Elements that shall be appended at the end of each command processing cycle
pub enum AppendElement {
	Text(Rc<str>), // The specified text string
	Path(PathBuf), // The contents of the specified file path
	Line(Vec<u8>), // A line read by `R`, written exactly as read
}

/// The read buffer of a file `R` reads lines from, and the chunk `r` copies
/// its file in: 8 KiB, or an eighth of `limit` when that is less (a byte at
/// the least), so that at a small limit a line still has room beside it.
/// Each counts against `limit` while sed keeps it.
pub fn read_buffer(limit: usize) -> usize {
	(8 << 10).min(limit / 8).max(1)
}

/// The file an `R` command reads one line from per execution; it stays open across cycles.
pub struct LineSource {
	path:   PathBuf,
	stdin:  bool,
	reader: LineSourceState,
}

/// Progress of an `R` input: opened on first use, closed at end of file or when unreadable.
enum LineSourceState {
	Unopened,
	Open(BufReader<Box<dyn Read>>),
	Closed,
}

impl LineSource {
	/// Creates the input for `path` as the script names it; `stdin` reads the builtin's standard input.
	pub fn new(path: PathBuf, stdin: bool) -> Self {
		Self { path, stdin, reader: LineSourceState::Unopened }
	}

	/// The bytes the read buffer of the file keeps (its capacity): none
	/// before it opens and after it closes.
	pub fn buffer(&self) -> usize {
		match &self.reader {
			LineSourceState::Open(reader) => reader.capacity(),
			LineSourceState::Unopened | LineSourceState::Closed => 0,
		}
	}

	/// Returns the next line with its terminator, or `None` at end of file or if the file can't be opened.
	/// A directory fails as GNU's read of it does: Unix opens it and fails the read, Windows refuses the open.
	///
	/// The file opens on its first read with a read buffer of its own
	/// ([`read_buffer`]), which it keeps until it closes at its end
	/// ([`Self::buffer`]), and the line waits in the queue until the end of
	/// the cycle. Both are held beside `beside` bytes sed holds already (the
	/// spaces, the input held whole, the queue and the buffers of the files
	/// the script keeps open, this one's once it has opened): past the limit
	/// together the open or the read fails, once `give_back` has had the
	/// chance to give back the spare capacity sed keeps, returning what it
	/// then holds, and the read has gone on within that room. The line keeps
	/// no spare capacity.
	pub fn next_line(
		&mut self,
		host: &Host,
		separator: u8,
		beside: usize,
		give_back: impl FnOnce() -> Option<usize>,
	) -> SedResult<Option<Vec<u8>>> {
		let limit = host.input_limit();
		let mut give_back = Some(give_back);
		// The buffer this read opens, not yet in `beside`.
		let mut opened = 0;
		let mut beside = beside;
		if matches!(self.reader, LineSourceState::Unopened) {
			let file: Option<Box<dyn Read>> = if self.stdin {
				Some(Box::new(host.stdin.file().clone()))
			} else {
				let path = host.resolve(&self.path);
				match host.fs().open(&path).map_err(|e| directory_open_error(host.fs(), &path, false, e)) {
					Ok(file) => Some(Box::new(file) as _),
					Err(e) if e.kind() == io::ErrorKind::IsADirectory => return Err(read_error(&self.path, &e)),
					Err(_) => None,
				}
			};
			self.reader = LineSourceState::Closed;
			if let Some(file) = file {
				opened = read_buffer(limit);
				if beside.saturating_add(opened) > limit
					&& let Some(less) = give_back.take().and_then(|give_back| give_back())
				{
					beside = less;
				}
				crate::held::check_limit(beside.saturating_add(opened), limit)
					.map_err(|e| read_error(&self.path, &e.into()))?;
				self.reader = LineSourceState::Open(BufReader::with_capacity(opened, file));
			}
		}
		let LineSourceState::Open(reader) = &mut self.reader else {
			return Ok(None);
		};
		let mut line = Vec::new();
		let beside_line = |beside: usize| beside.saturating_add(opened);
		let mut read =
			crate::held::read_until_beside(reader, separator, &mut line, beside_line(beside), limit);
		if read.as_ref().is_err_and(crate::held::is_too_long)
			&& let Some(beside) = give_back.and_then(|give_back| give_back())
		{
			// The line read so far stays, and the read goes on.
			let beside = beside_line(beside);
			read = crate::held::read_until_beside(reader, separator, &mut line, beside, limit);
		}
		if read.map_err(|e| read_error(&self.path, &e))? == 0 {
			// At its end the file closes, and gives its buffer back.
			self.reader = LineSourceState::Closed;
			return Ok(None);
		}
		line.shrink_to_fit();
		Ok(Some(line))
	}
}

impl fmt::Debug for LineSource {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("LineSource").field("path", &self.path).finish_non_exhaustive()
	}
}

#[derive(Clone, Debug, Default, PartialEq)]
/// Owned hold space, with the line terminator stored separately.
pub struct ByteSpace {
	pub content:    Vec<u8>, // Content without the record separator
	pub terminated: bool,    // True if a separator followed the content
}

#[derive(Debug)]
/// Types of address specifications that precede commands
pub enum Address {
	Re(Option<Rc<Regex>>), // Line that matches (optional) regex
	Line(usize),       // Specific line
	RelLine(usize),    // Relative line
	Last,              // Last line
	StepMatch(usize),  // Lines matching specified step from first
	StepEnd(usize),    // Range ending at specified step from first
}

#[derive(Debug)]
/// A single part of an RE replacement
pub enum ReplacementPart {
	Literal(String),      // Normal text
	WholeMatch,           // &
	Group(u32),           // \1 to \9
	Case(CaseConversion), // \U, \L, \E, \u, \l (GNU extension)
	Unconverted(char),    // \ before a non-ASCII character: copied as it is
}

/// A case conversion of the text that follows it in a replacement
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaseConversion {
	Upper,     // \U: upper case, until \L or \E
	Lower,     // \L: lower case, until \U or \E
	End,       // \E: no conversion
	UpperNext, // \u: upper case the next character
	LowerNext, // \l: lower case the next character
}

#[derive(Clone, Copy)]
enum Case {
	Upper,
	Lower,
}

impl Case {
	/// Map `ch` as GNU sed's `towupper` and `towlower` do in a UTF-8
	/// locale: by Unicode's simple mapping, one character to one. Where the
	/// full mapping is several characters (`ß`, `ﬁ`), the simple one is the
	/// character itself, apart from the Greek small letters with
	/// ypogegrammeni, whose upper case is the letter with prosgegrammeni,
	/// and `İ`, whose lower case is `i`.
	fn map(self, ch: char) -> char {
		match self {
			Self::Upper => {
				let mut upper = ch.to_uppercase();
				match (upper.next(), upper.next()) {
					(Some(one), None) => one,
					_ => match ch {
						'\u{1f80}'..='\u{1f87}'
						| '\u{1f90}'..='\u{1f97}'
						| '\u{1fa0}'..='\u{1fa7}' => char::from_u32(ch as u32 + 8).unwrap_or(ch),
						'\u{1fb3}' => '\u{1fbc}',
						'\u{1fc3}' => '\u{1fcc}',
						'\u{1ff3}' => '\u{1ffc}',
						_ => ch,
					},
				}
			},
			Self::Lower => {
				let mut lower = ch.to_lowercase();
				match (lower.next(), lower.next()) {
					(Some(one), None) => one,
					_ if ch == '\u{130}' => 'i',
					_ => ch,
				}
			},
		}
	}
}

/// Where the case writer puts the bytes of a replacement: the result it
/// builds, or a count of those bytes. A replacement is charged at the count
/// before the result is built, so the two agree byte for byte, also when a
/// conversion makes a character longer (`ɐ` to `Ɐ`, two bytes to three) or
/// shorter (the Kelvin sign to `k`, three bytes to one).
trait Emit {
	/// Bytes copied as they are.
	fn copy(&mut self, bytes: &[u8]);
	/// The character `ch` of the text, converted to `mapped`.
	fn convert(&mut self, ch: char, mapped: char);
}

impl Emit for Vec<u8> {
	fn copy(&mut self, bytes: &[u8]) {
		self.extend_from_slice(bytes);
	}

	fn convert(&mut self, _ch: char, mapped: char) {
		self.extend_from_slice(mapped.encode_utf8(&mut [0; 4]).as_bytes());
	}
}

/// A count of the bytes the case writer gives: a converted character
/// counts at the length of what it becomes.
impl Emit for usize {
	fn copy(&mut self, bytes: &[u8]) {
		*self = self.saturating_add(bytes.len());
	}

	fn convert(&mut self, _ch: char, mapped: char) {
		*self = self.saturating_add(mapped.len_utf8());
	}
}

/// The case conversions in force while a replacement is appended.
#[derive(Default)]
struct CaseState {
	/// `\U` or `\L`, until `\E`
	run:     Option<Case>,
	/// `\u` or `\l`, for the next character appended
	next:    Option<Case>,
	/// `next` has passed over an empty group, which it does once
	carried: bool,
}

impl CaseState {
	fn set(&mut self, conversion: CaseConversion) {
		match conversion {
			CaseConversion::Upper => (self.run, self.next) = (Some(Case::Upper), None),
			CaseConversion::Lower => (self.run, self.next) = (Some(Case::Lower), None),
			CaseConversion::End => (self.run, self.next) = (None, None),
			CaseConversion::UpperNext => (self.next, self.carried) = (Some(Case::Upper), false),
			CaseConversion::LowerNext => (self.next, self.carried) = (Some(Case::Lower), false),
		}
	}

	/// Append one piece of the replacement, converted as GNU sed does: a
	/// byte that is no character is copied, and drops a `\u` or `\l` not
	/// yet used, while `\U` and `\L` go on past it; a NUL ends the
	/// conversion of the piece, whose rest is copied as it is.
	fn append(&mut self, text: &[u8], result: &mut impl Emit) {
		if self.run.is_none() && self.next.is_none() {
			// No conversion is pending: copy the piece without reading it.
			result.copy(text);
			return;
		}
		if text.is_empty() {
			// An empty group passes a `\u` or `\l` on to what follows it.
			if self.next.is_some() {
				if self.carried {
					self.next = None;
				}
				self.carried = !self.carried;
			}
			return;
		}
		let mut next = self.next.take();
		let mut copied = 0;
		'chunks: for chunk in text.utf8_chunks() {
			for ch in chunk.valid().chars() {
				// Past a `\u` or `\l` alone, the rest is copied as it is.
				let Some(case) = next.take().or(self.run) else {
					break 'chunks;
				};
				if ch == '\0' {
					break 'chunks;
				}
				result.convert(ch, case.map(ch));
				copied += ch.len_utf8();
			}
			next = None;
			result.copy(chunk.invalid());
			copied += chunk.invalid().len();
		}
		result.copy(&text[copied..]);
	}

	/// Append an escaped non-ASCII character. GNU sed copies it as it is,
	/// and drops a `\u` or `\l` not yet used, while `\U` and `\L` go on.
	fn append_unconverted(&mut self, ch: char, result: &mut impl Emit) {
		self.next = None;
		result.copy(ch.encode_utf8(&mut [0; 4]).as_bytes());
	}
}

// The maximum value allowed in regex quantifier
pub const RE_DUP_MAX: usize = 32767;

/// Regex modes (BRE or ERE)
#[derive(Copy, Clone, Debug)]
pub enum RegexMode {
	Basic,
	Extended,
}

#[derive(Debug)]
/// All specified replacements for an RE
pub struct ReplacementTemplate {
	pub parts:            Vec<ReplacementPart>,
	pub max_group_number: usize, // Highest used group number (e.g. 8 for \8)
}

impl Default for ReplacementTemplate {
	/// Create an empty template.
	fn default() -> Self {
		ReplacementTemplate::new(Vec::new())
	}
}

impl ReplacementTemplate {
	/// Construct from the parts
	pub fn new(parts: Vec<ReplacementPart>) -> Self {
		let max_group_number = parts
			.iter()
			.filter_map(|part| match part {
				ReplacementPart::Group(n) => Some(*n),
				_ => None,
			})
			.max()
			.unwrap_or(0);

		Self { parts, max_group_number: max_group_number.try_into().unwrap() }
	}

	/// Append the replacement for a match, using original bytes from its captures;
	/// a group the regex lacks expands to nothing, as in GNU.
	pub fn apply_captures(&self, caps: &Captures, result: &mut Vec<u8>) {
		self.emit_captures(caps, result);
	}

	/// The length of [`Self::apply_captures`]' result, without building it:
	/// the bytes the case writer gives, conversions included.
	pub fn len_captures(&self, caps: &Captures) -> usize {
		let mut len = 0;
		self.emit_captures(caps, &mut len);
		len
	}

	fn emit_captures(&self, caps: &Captures, result: &mut impl Emit) {
		let mut case = CaseState::default();
		for part in &self.parts {
			match part {
				ReplacementPart::Literal(s) => case.append(s.as_bytes(), result),
				ReplacementPart::WholeMatch => case.append(caps.get(0).unwrap().as_bytes(), result),
				ReplacementPart::Group(n) => {
					case.append(caps.get(*n as usize).map_or(&[][..], |m| m.as_bytes()), result);
				},
				ReplacementPart::Case(conversion) => case.set(*conversion),
				ReplacementPart::Unconverted(ch) => case.append_unconverted(*ch, result),
			}
		}
	}

	/// Apply the template to the given RE single match.
	pub fn apply_match(&self, m: &Match, result: &mut Vec<u8>) {
		self.emit_match(m, result);
	}

	/// The length of [`Self::apply_match`]'s result, without building it:
	/// the bytes the case writer gives, conversions included.
	pub fn len_match(&self, m: &Match) -> usize {
		let mut len = 0;
		self.emit_match(m, &mut len);
		len
	}

	fn emit_match(&self, m: &Match, result: &mut impl Emit) {
		let mut case = CaseState::default();
		for part in &self.parts {
			match part {
				ReplacementPart::Literal(s) => case.append(s.as_bytes(), result),
				ReplacementPart::WholeMatch => case.append(m.as_bytes(), result),
				ReplacementPart::Group(_) => panic!("unexpected Regex group replacement"),
				ReplacementPart::Case(conversion) => case.set(*conversion),
				ReplacementPart::Unconverted(ch) => case.append_unconverted(*ch, result),
			}
		}
	}
}

#[derive(Debug, Default)]
/// Substitution command
pub struct Substitution {
	pub regex:       Option<Rc<Regex>>,   // Regular expression
	pub replacement: ReplacementTemplate, // Specified broken-down replacement
	pub occurrence:  usize,               // Which occurrence to substitute
	pub global:      bool,                // True if 'g' flag: also replace every later occurrence
	pub print_flag:  bool,                // True if 'p' flag
	pub ignore_case: bool,                // True if 'I' flag
	pub execute:     bool,                // True if 'e' flag (GNU extension)
	pub multiline:   bool,                // True if 'm' or 'M' flag (GNU extension)
	pub write_file:  Option<Rc<RefCell<NamedWriter>>>, // Writer to file if 'w' flag is used
}

/// The block of the first and most common Unicode characters:
/// ASCII, Latin Extended, Greek, Curillic, Coptic, Arabic, etc.
/// It comprises all UCS-2 characters.  We use a fast lookup array for these.
const COMMON_UNICODE: usize = 2048;

#[derive(Debug)]
/// Transliteration command (y)
pub struct Transliteration {
	fast: [char; COMMON_UNICODE],
	slow: HashMap<char, char>,
}

impl Default for Transliteration {
	/// Create a new Transliteration with identity mapping for the fast-path.
	fn default() -> Self {
		let mut fast = ['\0'; COMMON_UNICODE];
		for (i, slot) in fast.iter_mut().enumerate() {
			*slot = char::from_u32(i as u32).unwrap_or('\0');
		}
		Self { fast, slow: HashMap::new() }
	}
}

impl Transliteration {
	/// Create through character mappings from `source` to `target`.
	pub fn from_strings(source: &str, target: &str) -> Self {
		let mut result = Self::default();
		for (from, to) in source.chars().zip(target.chars()) {
			result.insert(from, to);
		}
		result
	}

	/// Set a transliteration mapping from one character to another.
	fn insert(&mut self, from: char, to: char) {
		let cp = from as usize;
		if cp < COMMON_UNICODE {
			self.fast[cp] = to;
		} else {
			self.slow.insert(from, to);
		}
	}

	/// Look up a character transliteration.
	pub fn lookup(&self, ch: char) -> char {
		let cp = ch as usize;
		if cp < COMMON_UNICODE {
			self.fast[cp]
		} else {
			self.slow.get(&ch).copied().unwrap_or(ch)
		}
	}
}

#[derive(Debug)]
/// An internally compiled command.
pub struct Command {
	pub code:       char,                         // Command code
	pub addr1:      Option<Address>,              // Start address
	pub addr2:      Option<Address>,              // End address
	pub non_select: bool,                         // True if '!'
	pub start_line: Option<usize>,                // Start line number (or None if unlatched)
	// True once a range ended; a range starting at a line number then does
	// not start again (GNU's RANGE_CLOSED).
	pub range_closed: bool,
	pub data:       CommandData,                  // Command-specific data
	pub next:       Option<Rc<RefCell<Command>>>, // Pointer to next command
	pub location:   ScriptLocation,               // Command's definition location
}

impl Default for Command {
	fn default() -> Self {
		Command::defined_at(ScriptLocation::default())
	}
}

impl Command {
	/// A command with no code, addresses or data yet, defined at `place`.
	fn defined_at(place: ScriptLocation) -> Self {
		Command {
			code:       '_',
			addr1:      None,
			addr2:      None,
			non_select: false,
			start_line: None,
			range_closed: false,
			data:       CommandData::None,
			next:       None,
			location:   place,
		}
	}

	/// Construct with position information from the given providers.
	pub fn at_position(lines: &ScriptLineProvider, line: &ScriptCharProvider) -> Self {
		Command::defined_at(ScriptLocation::at_position(lines, line))
	}

	/// Move the commands this one holds, the next one and its block's, to
	/// `owned`.
	fn unlink(&mut self, owned: &mut Vec<Rc<RefCell<Command>>>) {
		owned.extend(self.next.take());
		if let CommandData::BranchTarget(target) = &mut self.data {
			owned.extend(target.take());
		}
	}
}

/// Dropping a command drops the next one and the commands of its block, each
/// dropping theirs in turn: a script of 100,000 commands, or of blocks nested
/// 100,000 deep, which GNU sed runs, would recurse once a command and overflow
/// the stack. The commands that only this one holds are dropped one by one
/// with a stack of their own instead.
impl Drop for Command {
	fn drop(&mut self) {
		let mut owned = Vec::new();
		self.unlink(&mut owned);
		while let Some(cmd) = owned.pop() {
			// A command held elsewhere too lives on as it is.
			if let Ok(cmd) = Rc::try_unwrap(cmd) {
				cmd.into_inner().unlink(&mut owned);
			}
		}
	}
}

#[derive(Debug)]
/// Command-specific data
/// After parsing, t, b Label elements are converted into BranchTarget ones.
pub enum CommandData {
	None,
	BranchTarget(Option<Rc<RefCell<Command>>>), // Commands for 'b', 't', '{'
	Label(Option<String>),                      // Label name for 'b', 't', ':'
	Path(PathBuf),                              // File path for 'r'
	LineSource(Rc<RefCell<LineSource>>),        // Line-at-a-time input for 'R' (GNU)
	NamedWriter(Rc<RefCell<NamedWriter>>),      // File output for 'w'
	Number(usize),                              // Number for 'l', 'q', 'Q' (GNU)
	Substitution(Box<Substitution>),            // Substitute command 's'
	Text(Rc<str>),                              // Text for 'a', 'c', 'i'; command for 'e' (GNU)
	Transliteration(Box<Transliteration>),      // Transliteration command 'y'
}

#[derive(Debug, Clone)]
/// Action to execute after reading a new input line
pub struct InputAction {
	/// Next command to execute (rather than commands from start)
	pub next_command: Option<Rc<RefCell<Command>>>,
	/// Data to prepend to the read contents (`N`), or `None` where the read
	/// line replaces the pattern space (`n`)
	pub prepend:      Option<Vec<u8>>,
	/// Whether the pending pattern space had a trailing separator.
	pub terminated:   bool,
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::sed::fast_io::IOChunk;

	// Return the captures for the RE applied to the specified string
	fn caps_for<'a>(re: &str, chunk: &'a mut IOChunk) -> Captures<'a> {
		Regex::new(re)
			.unwrap()
			.captures(chunk)
			.unwrap()
			.expect("captures")
	}

	#[test]
	// s/foo//
	fn test_empty_template() {
		let template = ReplacementTemplate::default();
		let input = &mut IOChunk::new_from_str("foo");
		let caps = caps_for("foo", input);

		let mut result = Vec::new();
		template.apply_captures(&caps, &mut result);
		assert!(result.is_empty());
	}

	#[test]
	// s/abc/hello/
	fn test_literal_only() {
		let template = ReplacementTemplate::new(vec![ReplacementPart::Literal("hello".into())]);
		let input = &mut IOChunk::new_from_str("abc");
		let caps = caps_for("abc", input);

		let mut result = Vec::new();
		template.apply_captures(&caps, &mut result);
		assert_eq!(result, b"hello");
	}

	#[test]
	// s/foo\d+/got: &/
	fn test_whole_match() {
		let template = ReplacementTemplate::new(vec![
			ReplacementPart::Literal("got: ".into()),
			ReplacementPart::WholeMatch,
		]);
		let input = &mut IOChunk::new_from_str("foo42");
		let caps = caps_for(r"foo\d+", input);

		let mut result = Vec::new();
		template.apply_captures(&caps, &mut result);
		assert_eq!(result, b"got: foo42");
	}

	#[test]
	// s/foo(\d+)/number: \1/
	fn test_backreference() {
		let template = ReplacementTemplate::new(vec![
			ReplacementPart::Literal("number: ".into()),
			ReplacementPart::Group(1),
		]);
		let input = &mut IOChunk::new_from_str("foo42");
		let caps = caps_for(r"foo(\d+)", input);

		let mut result = Vec::new();
		template.apply_captures(&caps, &mut result);
		assert_eq!(result, b"number: 42");
	}

	#[test]
	// s/(\w+):(\d+)/key: \1, value: \2/
	fn test_multiple_parts() {
		let template = ReplacementTemplate::new(vec![
			ReplacementPart::Literal("key: ".into()),
			ReplacementPart::Group(1),
			ReplacementPart::Literal(", value: ".into()),
			ReplacementPart::Group(2),
		]);
		let input = &mut IOChunk::new_from_str("x:123");
		let caps = caps_for(r"(\w+):(\d+)", input);

		let mut result = Vec::new();
		template.apply_captures(&caps, &mut result);
		assert_eq!(result, b"key: x, value: 123");
	}

	#[test]
	// s/(\w+):(\d+)/key: \1, value: \3/
	fn test_missing_group_expands_to_nothing() {
		let template = ReplacementTemplate::new(vec![
			ReplacementPart::Literal("key: ".into()),
			ReplacementPart::Group(1),
			ReplacementPart::Literal(", value: ".into()),
			ReplacementPart::Group(3),
		]);
		let input = &mut IOChunk::new_from_str("x:123");
		let caps = caps_for(r"(\w+):(\d+)", input);

		// A group the reused regex lacks expands to nothing, as in GNU.
		let mut result = Vec::new();
		template.apply_captures(&caps, &mut result);
		assert_eq!(result, b"key: x, value: ");
	}

	// max_group_number
	#[test]
	fn test_max_group_number_with_groups() {
		let template = ReplacementTemplate::new(vec![
			ReplacementPart::Literal("a".into()),
			ReplacementPart::Group(2),
			ReplacementPart::WholeMatch,
			ReplacementPart::Group(5),
			ReplacementPart::Literal("z".into()),
		]);
		assert_eq!(template.max_group_number, 5);
	}

	#[test]
	fn test_max_group_number_without_groups() {
		let template = ReplacementTemplate::new(vec![
			ReplacementPart::Literal("no".into()),
			ReplacementPart::WholeMatch,
			ReplacementPart::Literal("groups".into()),
		]);
		assert_eq!(template.max_group_number, 0);
	}

	// Transliteration
	// Creation and internal functions
	#[test]
	fn test_identity_lookup_fast_path() {
		let t = Transliteration::default();
		assert_eq!(t.lookup('A'), 'A');
		assert_eq!(t.lookup('z'), 'z');
		assert_eq!(t.lookup('\u{07FF}'), '\u{07FF}'); // highest 2-byte UTF-8 char
	}

	#[test]
	fn test_identity_lookup_slow_path() {
		let t = Transliteration::default();
		assert_eq!(t.lookup('\u{0800}'), '\u{0800}'); // just outside fast path
		assert_eq!(t.lookup('\u{1F600}'), '\u{1F600}'); // 😀
	}

	#[test]
	fn test_insert_and_lookup_fast_path() {
		let mut t = Transliteration::default();
		t.insert('a', 'α');
		t.insert('b', 'β');
		assert_eq!(t.lookup('a'), 'α');
		assert_eq!(t.lookup('b'), 'β');
		assert_eq!(t.lookup('c'), 'c'); // unchanged
	}

	#[test]
	fn test_insert_and_lookup_slow_path() {
		let mut t = Transliteration::default();
		t.insert('🦀', 'c'); // U+1F980 Crab emoji -> 'c'
		assert_eq!(t.lookup('🦀'), 'c');
		assert_eq!(t.lookup('🦁'), '🦁'); // unchanged
	}

	#[test]
	fn test_overwrite_mapping() {
		let mut t = Transliteration::default();
		t.insert('x', '1');
		assert_eq!(t.lookup('x'), '1');
		t.insert('x', '2');
		assert_eq!(t.lookup('x'), '2');
	}

	#[test]
	fn test_all_fast_path_mapped_to_space() {
		let mut t = Transliteration::default();
		for cp in 0..COMMON_UNICODE {
			if let Some(ch) = char::from_u32(cp as u32) {
				t.insert(ch, ' ');
			}
		}
		assert_eq!(t.lookup('A'), ' ');
		assert_eq!(t.lookup('\u{07FF}'), ' ');
	}

	// from_strings
	#[test]
	fn test_basic_transliteration() {
		let t = Transliteration::from_strings("abcδ", "1234");

		assert_eq!(t.lookup('a'), '1');
		assert_eq!(t.lookup('b'), '2');
		assert_eq!(t.lookup('c'), '3');
		assert_eq!(t.lookup('δ'), '4');
		assert_eq!(t.lookup('e'), 'e'); // not mapped, fallback
	}

	#[test]
	fn test_unicode_slow_path() {
		let source = "é漢🦀";
		let target = "e文c";
		let t = Transliteration::from_strings(source, target);

		assert_eq!(t.lookup('é'), 'e');
		assert_eq!(t.lookup('漢'), '文');
		assert_eq!(t.lookup('🦀'), 'c');
		assert_eq!(t.lookup('x'), 'x'); // fast fallback
		assert_eq!(t.lookup('文'), '文'); // slow fallback
	}

	#[test]
	fn test_overwrite_fast_path() {
		let t = Transliteration::from_strings("aa", "12");
		assert_eq!(t.lookup('a'), '2'); // last mapping wins
	}
}
}
pub mod compiler {
// Compile the scripts into the internal representation of commands
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::{cell::RefCell, mem, path::PathBuf, rc::Rc};

use crate::sed::error_handling::{SedError, SedResult};

use crate::openfile::OpenFile;
use crate::sed::{
	command::{
		Address, CaseConversion, Command, CommandData, LineSource, ProcessingContext, RegexMode,
		ReplacementPart, ReplacementTemplate, Substitution, Transliteration,
	},
	delimited_parser::{ERR_UNTERMINATED_Y, parse_char_escape, parse_regex, parse_transliteration},
	error_handling::{
		ScriptLocation, compilation_error, compilation_error_before, compilation_error_through_newline,
		invalid_reference, newline_delimiter_error, semantic_error,
	},
	fast_regex::Regex,
	named_writer::NamedWriter,
	script_char_provider::ScriptCharProvider,
	script_line_provider::{ScriptLineProvider, ScriptValue},
};

const DEFAULT_OUTPUT_WIDTH: usize = 60;

// Diagnostics worded as GNU sed 4.9 (sed/compile.c).
const ERR_ADDRESS_0_USAGE: &str = "invalid usage of line address 0";
const ERR_SANDBOX: &str = "e/r/w commands disabled in sandbox mode";
const ERR_UNKNOWN_OPTION_TO_S: &str = "unknown option to `s'";
const ERR_UNTERMINATED_S: &str = "unterminated `s' command";
const ERR_UNTERMINATED_ADDRESS: &str = "unterminated address regex";
const ERR_MISSING_FILENAME: &str = "missing filename in r/R/w/W commands";
const ERR_EXPECTED_TEXT: &str = "expected \\ after `a', `c' or `i'";

// Handling required after processing a command
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CommandHandling {
	GetNext,  // Get next command and process that: !
	Return,   // Return from the sequence parser: }
	Continue, // Continue sequence parsing: all other commands
}

/// The type of functions that compile individual commands
type CommandHandler = fn(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling>;

// Command specification
#[derive(Debug, Clone, Copy)]
struct CommandSpec {
	n_addr:  usize,          // Number of supported addresses
	handler: CommandHandler, // Argument-specific command compilation handler
}

/// Compile the scripts into an executable data structure.
#[cfg(test)]
pub fn compile(
	scripts: Vec<ScriptValue>,
	context: &mut ProcessingContext,
) -> SedResult<Option<Rc<RefCell<Command>>>> {
	compile_with_provider(ScriptLineProvider::new(scripts), context)
}

/// Compiles scripts with access to the builtin standard input.
pub fn compile_with_stdin(
	scripts: Vec<ScriptValue>,
	context: &mut ProcessingContext,
	stdin: OpenFile,
) -> SedResult<Option<Rc<RefCell<Command>>>> {
	let mut provider = ScriptLineProvider::with_stdin(scripts, stdin, context.paths.clone());
	provider.input_limit = context.input_limit;
	compile_with_provider(provider, context)
}

fn compile_with_provider(
	mut make_providers: ScriptLineProvider,
	context: &mut ProcessingContext,
) -> SedResult<Option<Rc<RefCell<Command>>>> {

	let mut empty_line = ScriptCharProvider::new("");
	let result = compile_sequence(&mut make_providers, &mut empty_line, context)?;
	context.script_end = make_providers.end_origin();

	// Comment-out the following to show the compiled script.
	#[cfg(any())]
	dbg!(&result);

	// Link branch commands to the target label commands.
	populate_label_map(result.clone(), context);
	populate_range_commands(result.clone(), context);
	resolve_branch_targets(result.clone(), context)?;

	// Link the ends of command blocks to their following commands.
	// This converts the tree into a graph, so it must be the last
	// conversion that traverses the structure as a tree.
	patch_block_endings(result.clone());

	Ok(result)
}

/// Link the last command of each `{` block to the command after the block:
/// the block's own next, or, for a block that ends the block it is in, the
/// command that one goes on to.
/// The blocks are walked with a stack of their own, not by recursion, so a
/// script of blocks nested 100,000 deep, which GNU sed runs, does not overflow
/// the stack. A chain's last command is linked on only after the chain has
/// been walked, so no walk leaves its chain.
fn patch_block_endings(head: Option<Rc<RefCell<Command>>>) {
	// Each chain to walk, with the command its last command goes on to.
	let mut chains = vec![(head, None)];
	while let Some((mut cur, parent_next)) = chains.pop() {
		let mut tail = None;
		while let Some(rc_cmd) = cur {
			let cmd = rc_cmd.borrow();
			let own_next = cmd.next.clone();
			if let CommandData::BranchTarget(Some(sub_head)) = &cmd.data
				&& cmd.code == '{'
			{
				let splice_target = own_next.clone().or_else(|| parent_next.clone());
				chains.push((Some(sub_head.clone()), splice_target));
			}
			drop(cmd);
			tail = Some(rc_cmd);
			cur = own_next;
		}
		// The top-level chain has no parent, so its last command stays last.
		if let Some(tail) = tail {
			tail.borrow_mut().next = parent_next;
		}
	}
}

/// The commands of the tree `head` in script order, the commands of a block
/// before those after it; a block is entered as its command is returned. The
/// tree is walked with a stack of its own, not by recursion, so a script of
/// blocks nested 100,000 deep, which GNU sed runs, does not overflow the stack.
fn commands(head: Option<Rc<RefCell<Command>>>) -> impl Iterator<Item = Rc<RefCell<Command>>> {
	// The commands after each block entered.
	let mut after_blocks = Vec::new();
	let mut cur = head;
	std::iter::from_fn(move || {
		let rc_cmd = cur.take().or_else(|| after_blocks.pop())?;
		let cmd = rc_cmd.borrow();
		if let CommandData::BranchTarget(Some(body)) = &cmd.data {
			after_blocks.extend(cmd.next.clone());
			cur = Some(Rc::clone(body));
		} else {
			cur.clone_from(&cmd.next);
		}
		drop(cmd);
		Some(rc_cmd)
	})
}

/// Populate the context's label map with references to associated commands.
/// Like GNU sed, a label defined twice resolves to its last definition.
fn populate_label_map(head: Option<Rc<RefCell<Command>>>, context: &mut ProcessingContext) {
	for rc_cmd in commands(head) {
		let cmd = rc_cmd.borrow();
		if let CommandData::Label(Some(label)) = &cmd.data
			&& cmd.code == ':'
		{
			context.label_to_command_map.insert(label.clone(), Rc::clone(&rc_cmd));
		}
	}
}

/// Populate the context's address range command list with references to
/// associated commands.
fn populate_range_commands(head: Option<Rc<RefCell<Command>>>, context: &mut ProcessingContext) {
	for rc_cmd in commands(head) {
		if rc_cmd.borrow().addr2.is_some() {
			// Save detected range command.
			context.range_commands.push(rc_cmd);
		}
	}
}

/// Replace branch labels with references to the corresponding commands.
/// Raise an error on undefined labels.
fn resolve_branch_targets(
	head: Option<Rc<RefCell<Command>>>,
	context: &mut ProcessingContext,
) -> SedResult<()> {
	for rc_cmd in commands(head) {
		let mut cmd = rc_cmd.borrow_mut();
		// Only for 't' or 'b' commands:
		if !matches!(cmd.code, 't' | 'b') {
			continue;
		}
		let target = match &cmd.data {
			// GNU reports this without a location and with its panic status, 4.
			CommandData::Label(Some(label)) => Some(
				context.label_to_command_map.get(label).cloned().ok_or_else(|| {
					SedError::new(4, format!("can't find label for jump to `{label}'"))
				})?,
			),
			CommandData::Label(None) => None,
			_ => continue, // anything else stays as it is
		};
		cmd.data = CommandData::BranchTarget(target);
	}
	Ok(())
}

/// Close the innermost block open: the commands read since it opened become
/// its body, and it becomes the tail of the sequence it is in. A block whose
/// `}` was never read is refused as GNU sed refuses it, where it opened.
fn close_block(
	open_blocks: &mut Vec<OpenBlock>,
	head: &mut Option<Rc<RefCell<Command>>>,
	context: &ProcessingContext,
) -> SedResult<Option<Rc<RefCell<Command>>>> {
	let Some(OpenBlock { outer_head, block, depth }) = open_blocks.pop() else {
		return Ok(None);
	};
	if context.parsed_block_nesting == depth {
		// GNU reports the innermost unclosed block where it opened, at char 0.
		let location = ScriptLocation { offset: 0, ..block.borrow().location.clone() };
		return semantic_error(&location, "unmatched `{'");
	}
	block.borrow_mut().data = CommandData::BranchTarget(mem::replace(head, outer_head));
	Ok(Some(block))
}

/// A `{` block whose commands are being read.
struct OpenBlock {
	/// The head of the sequence the block is in.
	outer_head: Option<Rc<RefCell<Command>>>,
	/// The `{` command, that sequence's tail.
	block:      Rc<RefCell<Command>>,
	/// The block nesting once it opened.
	depth:      usize,
}

/// Compile provided scripts into a sequence of commands.
/// The commands of a block are compiled with a stack of the blocks open, not
/// by recursion, so a script of blocks nested 100,000 deep, which GNU sed
/// runs, does not overflow the stack.
fn compile_sequence(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	context: &mut ProcessingContext,
) -> SedResult<Option<Rc<RefCell<Command>>>> {
	let mut head: Option<Rc<RefCell<Command>>> = None;
	let mut tail: Option<Rc<RefCell<Command>>> = None;
	let mut open_blocks = Vec::new();

	loop {
		line.eat_ascii_spaces();

		// According to POSIX: "If the first two characters in the script are
		// "#n", the default output shall be suppressed".
		if !line.eol() && line.current() == '#' && lines.get_line_number() == 1 && line.get_pos() == 0
		{
			line.advance();
			if !line.eol() && line.current() == 'n' {
				context.quiet = true;
			}
			// Ignore rest of line
			while !line.eol() {
				line.advance();
			}
		}

		if line.eol() || line.current() == '#' {
			match lines.next_line()? {
				None => {
					while !open_blocks.is_empty() {
						close_block(&mut open_blocks, &mut head, context)?;
					}
					return Ok(head);
				},
				Some(line_string) => {
					*line = ScriptCharProvider::new(&line_string);
				},
			}
			continue;
		} else if line.current() == ';' {
			line.advance();
			continue;
		}

		let mut cmd = Rc::new(RefCell::new(Command::at_position(lines, line)));
		let n_addr = compile_address_range(lines, line, &mut cmd, context)?;
		line.eat_blanks();
		let mut cmd_spec = get_verified_cmd_spec(lines, line, n_addr, context.posix)?;
		// Compile the command according to its specification.
		let mut cmd_mut = cmd.borrow_mut();
		cmd_mut.code = line.current();
		match (cmd_spec.handler)(lines, line, &mut cmd_mut, context)? {
			CommandHandling::GetNext => {
				cmd_spec = get_verified_cmd_spec(lines, line, n_addr, context.posix)?;
				cmd_mut.code = line.current();
				(cmd_spec.handler)(lines, line, &mut cmd_mut, context)?;
			},
			CommandHandling::Return => {
				// `}` ends the innermost block open.
				drop(cmd_mut);
				match close_block(&mut open_blocks, &mut head, context)? {
					Some(block) => tail = Some(block),
					None => return Ok(head),
				}
				continue;
			},
			CommandHandling::Continue => (),
		}
		let opens_block = cmd_mut.code == '{';
		drop(cmd_mut);

		if let Some(ref t) = tail {
			// there's already a tail: link it
			t.borrow_mut().next = Some(cmd.clone());
		} else {
			// first element: set head
			head = Some(cmd.clone());
		}
		if opens_block {
			// The commands up to the matching `}` are the block's.
			let depth = context.parsed_block_nesting;
			open_blocks.push(OpenBlock { outer_head: head.take(), block: cmd, depth });
			tail = None;
		} else {
			tail = Some(cmd);
		}
	}
}

/// Return true if c is a valid character for specifying a context address
fn is_address_char(c: char) -> bool {
	matches!(c, '0'..='9' | '/' | '\\' | '$')
}

/// Compile a command's optional address range into cmd.
/// Return the number of addresses encountered.
fn compile_address_range(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Rc<RefCell<Command>>,
	context: &ProcessingContext,
) -> SedResult<usize> {
	let mut n_addr = 0;
	let mut cmd = cmd.borrow_mut();

	let mut is_line0 = false;

	line.eat_blanks();
	if !line.eol() && is_address_char(line.current()) {
		let addr1 = compile_address(lines, line, context)?;
		is_line0 = matches!(addr1, Address::Line(0));
		let is_line = matches!(addr1, Address::Line(_));
		cmd.addr1 = Some(addr1);
		n_addr += 1;

		// E.g. 0~2: Pick even-numbered lines. GNU takes `first~step` only after
		// a line number, reads a missing step as 0, and reads `first~0` as
		// `first` alone. ~ steps are a GNU extension; under --posix a `~` is an
		// unknown command.
		line.eat_blanks();
		if is_line && !context.posix && !line.eol() && line.current() == '~' {
			line.advance();
			line.eat_blanks();
			let step = parse_number(lines, line, false)?.unwrap_or(0);
			if step > 0 {
				cmd.addr2 = Some(Address::StepMatch(step));
				n_addr += 1;
			}
		}
	}

	line.eat_blanks();
	if n_addr == 1 && !line.eol() && line.current() == ',' {
		line.advance();
		line.eat_blanks();
		if !context.posix && !line.eol() && line.current() == '~' {
			// E.g. /foo/,~10: Start at foo, include all lines until multiple of 10
			// is reached. GNU reads a missing step as 0, which ends at the first
			// line.
			line.advance();
			line.eat_blanks();
			let step = parse_number(lines, line, false)?.unwrap_or(0);
			if is_line0 {
				return compilation_error(lines, line, ERR_ADDRESS_0_USAGE);
			}
			cmd.addr2 = Some(Address::StepEnd(step));
		} else {
			if line.eol() || !(is_address_char(line.current()) || line.current() == '+') {
				return compilation_error(lines, line, "unexpected `,'");
			}
			let addr2 = compile_address(lines, line, context)?;
			// Address 0 is a GNU extension that only pairs with a closing regex.
			if is_line0 && (context.posix || !matches!(addr2, Address::Re(_))) {
				return compilation_error(lines, line, ERR_ADDRESS_0_USAGE);
			}
			cmd.addr2 = Some(addr2);
		}
		n_addr += 1;
	}

	// Zero-address read command check
	if is_line0 && n_addr == 1 {
		// After retrieval of first address, subsequent spaces
		// are consumed unconditionally. By now, the position
		// must be in non-whitespace character or EOL.
		if context.posix || line.eol() || line.current() != 'r' {
			return compilation_error(lines, line, ERR_ADDRESS_0_USAGE);
		}
	}

	Ok(n_addr)
}

/// Read the line's remaining characters as a file path and return it.
fn read_file_path(lines: &ScriptLineProvider, line: &mut ScriptCharProvider) -> SedResult<PathBuf> {
	let path = read_argument(line);
	if path.is_empty() {
		compilation_error(lines, line, ERR_MISSING_FILENAME)
	} else {
		// resolve `r`/`w`/`s///w` file
		// operands against the shell working directory.
		Ok(PathBuf::from(path))
	}
}

/// Skip the command character and leading whitespace, and return the rest of the line.
fn read_argument(line: &mut ScriptCharProvider) -> String {
	line.advance(); // Skip the command/w character
	line.eat_spaces(); // Skip any leading whitespace

	let mut argument = String::new();
	while !line.eol() {
		argument.push(line.current());
		line.advance();
	}
	argument
}

/// Compile and return a single range address specification.
// Due to their irregular syntax ~ addresses are returned as Line() and adjusted
// in compile_address_range().
fn compile_address(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	context: &ProcessingContext,
) -> SedResult<Address> {
	let mut icase = false;

	if line.eol() {
		return compilation_error(lines, line, "expected context address");
	}

	match line.current() {
		'\\' | '/' => {
			// Regular expression
			if line.current() == '\\' {
				// The next character is an arbitrary delimiter
				line.advance();
			}
			let regex_mode = if context.regex_extended {
				RegexMode::Extended
			} else {
				RegexMode::Basic
			};
			let re = parse_regex(lines, line, regex_mode, ERR_UNTERMINATED_ADDRESS)?;
			// Skip over delimiter
			line.advance();

			// GNU's `I` and `M` address flags, in any order and spacing; --posix has neither.
			let mut multiline = false;
			loop {
				line.eat_blanks();
				if context.posix || line.eol() {
					break;
				}
				match line.current() {
					'I' => icase = true,
					'M' => multiline = true,
					_ => break,
				}
				line.advance();
			}

			// GNU compiles an address regex before reading the command after it.
			if let Some(msg) = re.error {
				return compilation_error_before(lines, line, msg);
			}
			let regex = compile_regex(&re.pattern, context, icase, multiline, true)
				.or_else(|msg| compilation_error_before(lines, line, msg))?;
			Ok(Address::Re(regex.map(Rc::new)))
		},
		'$' => {
			line.advance();
			Ok(Address::Last)
		},
		'+' => {
			// GNU reads a missing offset as 0.
			line.advance();
			let number = parse_number(lines, line, false)?.unwrap_or(0);
			Ok(Address::RelLine(number))
		},
		c if c.is_ascii_digit() => {
			let number = parse_number(lines, line, true)?.unwrap();
			Ok(Address::Line(number))
		},
		_ => panic!("invalid context address"),
	}
}

/// Parse and return the decimal number at the current line position.
/// Advance the line to first non-digit or EOL.
/// Issue an error if the number is required.
fn parse_number(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	required: bool,
) -> SedResult<Option<usize>> {
	let mut num_str = String::new();

	while !line.eol() && line.current().is_ascii_digit() {
		num_str.push(line.current());
		line.advance();
	}

	if num_str.is_empty() {
		if required {
			return compilation_error(lines, line, "number expected");
		}
		return Ok(None);
	}

	num_str
		.parse::<usize>()
		.map_err(|_| format!("invalid number '{num_str}'"))
		.map_err(|msg| compilation_error::<usize>(lines, line, msg).unwrap_err())
		.map(Some)
}

/// Parse the end of a command, failing with an error on extra characters.
/// As in GNU sed, only blanks may come before the end: `p\v#c` is junk.
fn parse_command_ending(lines: &ScriptLineProvider, line: &mut ScriptCharProvider) -> SedResult<()> {
	line.eat_blanks();
	// Leave a closing brace for compile_sequence to validate and close the group,
	// and a comment for it to skip. GNU sed recognizes both at a command boundary
	// even under --posix.
	if !line.eol() && matches!(line.current(), '}' | '#') {
		return Ok(());
	}
	if !line.eol() && line.current() == ';' {
		line.advance();
		return Ok(());
	}

	if !line.eol() {
		return compilation_error(lines, line, "extra characters after command");
	}

	Ok(())
}

// The BRE→ERE translation lives in `crate::bre`, shared with `grep`.

/// Compile the provided regular expression string into a corresponding engine.
/// An empty pattern results in None, which means that the last RE employed
/// at runtime will be used. `address` says the pattern selects lines.
fn compile_regex(
	pattern: &str,
	context: &ProcessingContext,
	icase: bool,
	multiline: bool,
	address: bool,
) -> Result<Option<Regex>, String> {
	if pattern.is_empty() {
		return Ok(None);
	}

	// glibc's `REG_ICASE` reads a range by the upper case of its ends. In the
	// C locale GNU's dfa reads it as written too, and alone on an address
	// with `M` ([`crate::bre::RangeCase`]).
	let case = match (icase, context.utf8, address && multiline) {
		(false, ..) => crate::bre::RangeCase::Exact,
		(true, true, _) => crate::bre::RangeCase::Folded,
		(true, false, true) => crate::bre::RangeCase::Written,
		(true, false, false) => crate::bre::RangeCase::Filtered,
	};
	let translated = if context.regex_extended {
		crate::bre::ere_to_rust(pattern, false, case, crate::bre::Encoding::Utf8)
	} else {
		// Under --posix GNU sed reads `\|` as an ordinary `|`; the check of a
		// back-reference's group follows it (`crate::bre::EscapedBar`).
		let bar = if context.posix { crate::bre::EscapedBar::Ordinary } else { crate::bre::EscapedBar::Alternation };
		crate::bre::bre_to_ere_with_bar(pattern, crate::bre::Backrefs::Supported, crate::bre::StackedRepeats::Refused, bar, case, crate::bre::Encoding::Utf8)
			.map(std::borrow::Cow::Owned)
	}
	.map_err(|e| e.gnu_message().to_string())?;
	let translated = crate::bre::fold_dotless_i(translated, icase && context.utf8);
	let multiline_classes;
	let pattern = if multiline {
		multiline_classes = exclude_newline_from_negated_classes(translated.as_ref());
		&multiline_classes
	} else {
		translated.as_ref()
	};

	let mut modifiers = String::new();
	if icase {
		modifiers.push('i');
	}
	if multiline {
		modifiers.push('m');
	}
	let with_modifiers;
	let pattern = if modifiers.is_empty() {
		pattern
	} else {
		with_modifiers = format!("(?{modifiers}){pattern}");
		&with_modifiers
	};

	// Compile into engine; the translation has already refused what glibc refuses.
	let compiled = Regex::new(pattern).map_err(|e| match e.downcast_ref::<::regex::Error>() {
		Some(::regex::Error::CompiledTooBig(_)) => crate::bre::BreError::IntervalTooBig.gnu_message().to_string(),
		_ => e.to_string(),
	})?;

	Ok(Some(compiled))
}

/// Adds `\n` to every negated bracket class of a translated pattern: under
/// `M`, GNU sed's `[^x]` stops at the newlines that separate lines, as `.`
/// does, while the Rust engine's matches them. The translation writes a
/// negated list that holds nothing as `[\s\S]`, which becomes `[^\n]`.
fn exclude_newline_from_negated_classes(pattern: &str) -> String {
	let mut result = String::with_capacity(pattern.len() + 8);
	let mut chars = pattern.chars().peekable();
	// Nesting depth inside a bracket class (Rust classes nest).
	let mut depth = 0usize;
	while let Some(c) = chars.next() {
		result.push(c);
		match c {
			'\\' => result.extend(chars.next()),
			'[' if depth == 0 && chars.clone().take(5).eq(r"\s\S]".chars()) => {
				chars.nth(4);
				result.push_str(r"^\n]");
			},
			'[' => {
				if depth == 0 && chars.next_if_eq(&'^').is_some() {
					result.push_str(r"^\n");
				} else if depth > 0
					&& let Some(caret) = chars.next_if_eq(&'^')
				{
					result.push(caret);
				}
				depth += 1;
				// A `]` right after the opening is a literal member.
				if let Some(close) = chars.next_if_eq(&']') {
					result.push(close);
				}
			},
			']' if depth > 0 => depth -= 1,
			_ => {},
		}
	}
	result
}

/// Compile a regular expression replacement string. Outside `posix` mode
/// `\U`, `\L`, `\E`, `\u` and `\l` convert case, as in GNU sed.
pub fn compile_replacement(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	posix: bool,
) -> SedResult<ReplacementTemplate> {
	let mut parts = Vec::new();
	let mut literal = String::new();

	let delimiter = line.current();
	line.advance();

	while !line.eol() {
		match line.current() {
			c if c == delimiter => {
				line.advance(); // skip closing delimiter
				if !literal.is_empty() {
					parts.push(ReplacementPart::Literal(literal));
				}
				return Ok(ReplacementTemplate::new(parts));
			},

			'\\' => {
				line.advance();

				// An escaped newline continues the replacement on the next line.
				if line.eol() {
					if let Some(next_line_string) = lines.next_line()? {
						literal.push('\n');
						*line = ScriptCharProvider::new(&next_line_string);
						continue;
					}
					return compilation_error(lines, line, ERR_UNTERMINATED_S);
				}

				match line.current() {
					// \0 - \9
					c @ '0'..='9' => {
						let ref_num = c.to_digit(10).unwrap();

						if !literal.is_empty() {
							parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
						}
						if ref_num == 0 {
							parts.push(ReplacementPart::WholeMatch);
						} else {
							parts.push(ReplacementPart::Group(ref_num));
						}
						line.advance();
					},

					// Literal \ and &. As in GNU sed, the escape ends a piece
					// of the replacement, where a case conversion that a NUL
					// ended starts again.
					'\\' | '&' => {
						literal.push(line.current());
						parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
						line.advance();
					},

					// Literal delimiter
					v if v == delimiter => {
						literal.push(line.current());
						line.advance();
					},

					// Case conversion
					c @ ('U' | 'L' | 'E' | 'u' | 'l') if !posix => {
						if !literal.is_empty() {
							parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
						}
						parts.push(ReplacementPart::Case(match c {
							'U' => CaseConversion::Upper,
							'L' => CaseConversion::Lower,
							'E' => CaseConversion::End,
							'u' => CaseConversion::UpperNext,
							_ => CaseConversion::LowerNext,
						}));
						line.advance();
					},

					// other escape sequences; in a replacement GNU reads `\b` as
					// an unknown escape, not as a backspace
					_ => {
						let numeric = matches!(line.current(), 'd' | 'o' | 'x');
						let control = line.current() == 'c';
						let decoded = if line.current() == 'b' {
							None
						} else {
							parse_char_escape(line)
						};
						if let Some(decoded) = decoded {
							literal.push(decoded);
							// GNU reads `\c\\` as one escape, the control character
							// of `\`, so what follows it is plain text.
							if control && decoded == '\x1c' && !line.eol() && line.current() == '\\' {
								line.advance();
							}
							// GNU reads a numeric escape that gives `&` or `\` as
							// `\&` or `\\`, which end a piece.
							if numeric && matches!(decoded, '&' | '\\') {
								parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
							}
						} else {
							// GNU drops the backslash of an unknown escape, which
							// ends a piece of the replacement after its character.
							// It copies an escaped non-ASCII character as it is.
							let c = line.current();
							if c.is_ascii() {
								literal.push(c);
								parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
							} else {
								if !literal.is_empty() {
									parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
								}
								parts.push(ReplacementPart::Unconverted(c));
							}
							line.advance();
						}
					},
				}
			},

			'&' => {
				if !literal.is_empty() {
					parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
				}
				parts.push(ReplacementPart::WholeMatch);
				line.advance();
			},

			c => {
				literal.push(c);
				line.advance();
			},
		}
	}

	// An unescaped newline ends the line before the closing delimiter.
	compilation_error(lines, line, ERR_UNTERMINATED_S)
}

// Handles s
fn compile_subst_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // move past 's'
	if line.eol() {
		return newline_delimiter_error(lines, line, ERR_UNTERMINATED_S);
	}

	let regex_mode = if context.regex_extended {
		RegexMode::Extended
	} else {
		RegexMode::Basic
	};
	let parsed = parse_regex(lines, line, regex_mode, ERR_UNTERMINATED_S)?;
	let mut subst = Box::new(Substitution::default());

	subst.replacement = compile_replacement(lines, line, context.posix)?;
	let write_path = compile_subst_flags(lines, line, &mut subst, context.posix, context.sandbox)?;
	if let Some(path) = write_path {
		subst.write_file = Some(open_writer(path, context)?);
	}

	if parsed.pattern.is_empty() && (subst.ignore_case || subst.multiline) {
		return subst_flags_error(lines, line, "cannot specify modifiers on empty regexp");
	}

	// Compile regex with now known modifier flags; GNU reports regex errors here.
	if let Some(msg) = parsed.error {
		return subst_flags_error(lines, line, msg);
	}
	subst.regex = compile_regex(&parsed.pattern, context, subst.ignore_case, subst.multiline, false)
		.or_else(|msg| subst_flags_error(lines, line, msg))?
		.map(Rc::new);

	// Catch invalid group references at compile time, if possible.
	if let Some(regex) = &subst.regex
		&& subst.replacement.max_group_number > regex.captures_len() - 1
	{
		return subst_flags_error(lines, line, invalid_reference(subst.replacement.max_group_number));
	}
	cmd.data = CommandData::Substitution(subst);

	parse_command_ending(lines, line)?;
	Ok(CommandHandling::Continue)
}

/// Fails with an error GNU raises once an `s` command's flags are read: past a
/// terminating `;` or newline, but before a `}` or `#`.
fn subst_flags_error<T>(lines: &ScriptLineProvider, line: &ScriptCharProvider, msg: impl ToString) -> SedResult<T> {
	if !line.eol() && matches!(line.current(), '}' | '#') {
		compilation_error_before(lines, line, msg)
	} else {
		compilation_error_through_newline(lines, line, msg)
	}
}

// Handles y
fn compile_trans_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // move past 'y'
	if line.eol() {
		return newline_delimiter_error(lines, line, ERR_UNTERMINATED_Y);
	}

	let source = parse_transliteration(lines, line)?;
	let target = parse_transliteration(lines, line)?;
	if source.chars().count() != target.chars().count() {
		return compilation_error(lines, line, "strings for `y' command are different lengths");
	}

	let transliteration = Box::new(Transliteration::from_strings(&source, &target));
	cmd.data = CommandData::Transliteration(transliteration);

	line.advance(); // move past last delimiter
	parse_command_ending(lines, line)?;
	Ok(CommandHandling::Continue)
}

/// Parse the substitution command's optional flags. Returns the file a `w`
/// flag names, which the caller opens ([`open_writer`]).
pub fn compile_subst_flags(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	subst: &mut Substitution,
	posix: bool,
	sandbox: bool,
) -> SedResult<Option<PathBuf>> {
	let mut seen_n = false;

	subst.occurrence = 1; // default
	subst.global = false;
	subst.print_flag = false;
	subst.ignore_case = false;
	subst.execute = false;
	subst.multiline = false;
	subst.write_file = None;

	loop {
		line.eat_blanks();
		if line.eol() {
			break;
		}

		match line.current() {
			'g' => {
				if subst.global {
					return compilation_error(lines, line, "multiple `g' options to `s' command");
				}
				subst.global = true;
				line.advance();
			},

			'p' => {
				subst.print_flag = true;
				line.advance();
			},

			'i' | 'I' => {
				if posix {
					return compilation_error(lines, line, ERR_UNKNOWN_OPTION_TO_S);
				}
				subst.ignore_case = true;
				line.advance();
			},

			'm' | 'M' => {
				if posix {
					return compilation_error(lines, line, ERR_UNKNOWN_OPTION_TO_S);
				}
				subst.multiline = true;
				line.advance();
			},

			'e' => {
				if sandbox {
					return compilation_error(lines, line, ERR_SANDBOX);
				}
				if posix {
					return compilation_error(lines, line, ERR_UNKNOWN_OPTION_TO_S);
				}
				subst.execute = true;
				line.advance();
			},

			'0' => {
				return compilation_error(
					lines,
					line,
					"number option to `s' command may not be zero",
				);
			},

			_c @ '1'..='9' => {
				if seen_n {
					return compilation_error(lines, line, "multiple number options to `s' command");
				}

				let mut number = 0usize;
				while !line.eol() && line.current().is_ascii_digit() {
					number = number
						.checked_mul(10)
						.and_then(|n| n.checked_add(line.current().to_digit(10).unwrap() as usize))
						.ok_or_else(|| {
							compilation_error::<()>(lines, line, "overflow in numeric substitute flag")
								.unwrap_err()
						})?;
					line.advance();
				}

				subst.occurrence = number;
				seen_n = true;
			},

			'w' => {
				if sandbox {
					return compilation_error(lines, line, ERR_SANDBOX);
				}
				// 'w' is the last flag allowed
				return Ok(Some(read_file_path(lines, line)?));
			},

			';' | '\n' | '}' | '#' => break,

			// As in GNU sed, a CR right before the newline ends the flags (a CRLF
			// script); followed by anything else, or by no newline, it is junk.
			'\r' => {
				line.advance();
				if !(line.eol() && lines.line_terminated()) {
					return compilation_error(lines, line, ERR_UNKNOWN_OPTION_TO_S);
				}
			},

			_ => {
				return compilation_error(lines, line, ERR_UNKNOWN_OPTION_TO_S);
			},
		}
	}

	Ok(None)
}

// Handles }
fn compile_end_group_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if context.parsed_block_nesting == 0 {
		return compilation_error(lines, line, "unexpected `}'");
	}
	if cmd.addr1.is_some() {
		return compilation_error(lines, line, "`}' doesn't want any addresses");
	}
	context.parsed_block_nesting -= 1;
	line.advance();
	parse_command_ending(lines, line)?;
	Ok(CommandHandling::Return)
}

// Handles !
fn compile_negation_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if cmd.non_select {
		return compilation_error(lines, line, "multiple `!'s");
	}
	line.advance();
	line.eat_blanks();
	cmd.non_select = true;
	Ok(CommandHandling::GetNext)
}

/// Compile a command that doesn't take any arguments
// Handles d D g G h H l n N p P q x =
fn compile_empty_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	_cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // Skip the command character
	parse_command_ending(lines, line)?;
	Ok(CommandHandling::Continue)
}

// Handles r
fn compile_read_file_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if context.sandbox {
		return compilation_error(lines, line, ERR_SANDBOX);
	}
	cmd.data = CommandData::Path(read_file_path(lines, line)?);
	Ok(CommandHandling::Continue)
}

// Handles R (GNU)
fn compile_read_line_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if context.sandbox {
		return compilation_error(lines, line, ERR_SANDBOX);
	}
	let path = read_file_path(lines, line)?;
	let source = match context.line_sources.get(path.as_os_str()) {
		Some(source) => Rc::clone(source),
		None => {
			let source =
				Rc::new(RefCell::new(LineSource::new(path.clone(), path.as_os_str() == "/dev/stdin")));
			context.line_sources.insert(path.into_os_string(), Rc::clone(&source));
			source
		},
	};
	cmd.data = CommandData::LineSource(source);
	Ok(CommandHandling::Continue)
}

// Handles e (GNU): an empty command executes the pattern space.
fn compile_execute_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if context.sandbox {
		return compilation_error(lines, line, ERR_SANDBOX);
	}
	cmd.data = CommandData::Text(Rc::from(read_argument(line)));
	Ok(CommandHandling::Continue)
}


// Handles w and W (GNU)
fn compile_write_file_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if context.sandbox {
		return compilation_error(lines, line, ERR_SANDBOX);
	}
	let path = read_file_path(lines, line)?;
	cmd.data = CommandData::NamedWriter(open_writer(path, context)?);
	Ok(CommandHandling::Continue)
}

/// Opens the file `path` names for `w`, `W` or `s///w` ([`NamedWriter::new`])
/// and counts its buffer from then on, beside the buffers of the other files
/// the script keeps open.
fn open_writer(
	path: PathBuf,
	context: &mut ProcessingContext,
) -> SedResult<Rc<RefCell<NamedWriter>>> {
	let (writer, opened) =
		NamedWriter::new(path, &context.paths, context.io_held, context.input_limit)?;
	context.io_held = context.io_held.saturating_add(opened);
	Ok(writer)
}

// Handles {; compile_sequence reads the block's commands.
fn compile_block_command(
	_lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	_cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // move past '{'
	context.parsed_block_nesting += 1;
	Ok(CommandHandling::Continue)
}

// Handles b, t, :
fn compile_label_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	/// Return true if `c` ends a label. As in GNU sed, a label holds any other
	/// character: `:a+b` names `a+b`, `:a\vb` names `a\vb`, and `:a#c` names `a`.
	fn ends_label(c: char) -> bool {
		matches!(c, ' ' | '\t' | ';' | '}' | '#')
	}

	line.advance(); // Skip the command character
	line.eat_blanks(); // Skip any leading blanks

	let mut label = String::new();
	while !line.eol() && !ends_label(line.current()) {
		label.push(line.current());
		line.advance();
	}
	// GNU sed keeps a label only up to a NUL in it: `b x\0tail` jumps to `x`.
	if let Some(nul) = label.find('\0') {
		label.truncate(nul);
	}

	if label.is_empty() {
		if cmd.code == ':' {
			return compilation_error(lines, line, "\":\" lacks a label");
		}
		cmd.data = CommandData::Label(None);
	} else {
		cmd.data = CommandData::Label(Some(label));
	}

	// GNU sed reads the next command right after the label (`tx p`), so
	// compile_sequence takes what ends it.
	Ok(CommandHandling::Continue)
}

/// Return the default `l` command output width.
// the context streams are never a
// terminal, so upstream's terminal_size() width auto-detection is dropped.
fn output_width() -> usize {
	DEFAULT_OUTPUT_WIDTH
}

/// Compile commands that take a number as an argument.
// Handles l q Q
fn compile_number_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // Skip the command character
	line.eat_blanks(); // Skip any leading blanks

	match parse_number(lines, line, false)? {
		Some(n) => {
			cmd.data = CommandData::Number(n);
		},
		None => match cmd.code {
			'q' | 'Q' => {
				cmd.data = CommandData::Number(0);
			},
			'l' => {
				cmd.data = CommandData::Number(output_width());
			},
			_ => panic!("invalid number-expecting command"),
		},
	}

	parse_command_ending(lines, line)?;
	Ok(CommandHandling::Continue)
}

/// Compile `a`, `c` and `i`, whose text GNU reads after an optional `\` and
/// newline; `\` escapes and continues lines. --posix requires the `\` and text
/// from the same script piece.
fn compile_text_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // Skip the command character.
	line.eat_spaces(); // Skip any leading whitespace.

	if line.eol() || (context.posix && line.current() != '\\') {
		return compilation_error(lines, line, ERR_EXPECTED_TEXT);
	}

	// True after a \ at the end of a line
	let mut escaped_newline = false;

	// Skip optional \.
	if line.current() == '\\' {
		line.advance();
		escaped_newline = line.eol();
	}

	// Gather replacement text.  Stop on a non-escaped newline.
	let mut text = String::new();
	loop {
		if escaped_newline {
			let next_line = if context.posix {
				let incomplete = compilation_error::<()>(lines, line, "incomplete command").unwrap_err();
				Some(lines.next_line_in_source()?.ok_or(incomplete)?)
			} else {
				lines.next_line()?
			};
			match next_line {
				None => break,
				Some(line_string) => *line = ScriptCharProvider::new(&line_string),
			}
			escaped_newline = false;
		}

		// Non-escaped newline
		if line.eol() {
			text.push('\n');
			break;
		}

		if line.current() == '\\' {
			line.advance();

			if line.eol() {
				escaped_newline = true;
				text.push('\n');
				continue;
			}

			if let Some(decoded) = parse_char_escape(line) {
				text.push(decoded);
			} else {
				// Invalid escapes result in the escaped character.
				text.push(line.current());
				line.advance();
			}
		} else {
			text.push(line.current());
			line.advance();
		}
	}
	cmd.data = CommandData::Text(Rc::from(text));
	Ok(CommandHandling::Continue)
}

// Return the specification for the command letter at the current line position
// checking for diverse errors.
fn get_verified_cmd_spec(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	n_addr: usize,
	posix: bool,
) -> SedResult<CommandSpec> {
	if line.eol() {
		return compilation_error(lines, line, "missing command");
	}

	let ch = line.current();
	if ch == '#' && n_addr > 0 {
		return compilation_error(lines, line, "comments don't accept any addresses");
	}
	let cmd_spec = get_cmd_spec(lines, line, ch, posix)?;

	if n_addr > cmd_spec.n_addr {
		let msg = if ch == ':' { ": doesn't want any addresses" } else { "command only uses one address" };
		return compilation_error(lines, line, msg);
	}

	Ok(cmd_spec)
}

// Look up a command addresses and handler by its command code.
fn get_cmd_spec(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	cmd_code: char,
	posix: bool,
) -> SedResult<CommandSpec> {
	match cmd_code {
		'!' => Ok(CommandSpec { n_addr: 2, handler: compile_negation_command }),
		'=' => Ok(CommandSpec { n_addr: if posix { 1 } else { 2 }, handler: compile_empty_command }),
		':' => Ok(CommandSpec { n_addr: 0, handler: compile_label_command }),
		'{' => Ok(CommandSpec { n_addr: 2, handler: compile_block_command }),
		// Addresses are rejected by the handler, after the unmatched-brace check (GNU order).
		'}' => Ok(CommandSpec { n_addr: 2, handler: compile_end_group_command }),
		'a' | 'i' => {
			Ok(CommandSpec { n_addr: if posix { 1 } else { 2 }, handler: compile_text_command })
		},
		'b' | 't' => Ok(CommandSpec { n_addr: 2, handler: compile_label_command }),
		'c' => Ok(CommandSpec { n_addr: 2, handler: compile_text_command }),
		'd' | 'D' | 'g' | 'G' | 'h' | 'H' | 'n' | 'N' | 'p' | 'P' | 'x' => {
			Ok(CommandSpec { n_addr: 2, handler: compile_empty_command })
		},
		'z' | 'F' if !posix => Ok(CommandSpec { n_addr: 2, handler: compile_empty_command }),
		'e' if !posix => Ok(CommandSpec { n_addr: 2, handler: compile_execute_command }),
		'R' if !posix => Ok(CommandSpec { n_addr: 2, handler: compile_read_line_command }),
		'l' => Ok(CommandSpec { n_addr: 2, handler: compile_number_command }),
		// Q is a GNU extension
		'q' | 'Q' => Ok(CommandSpec { n_addr: 1, handler: compile_number_command }),
		'r' => {
			Ok(CommandSpec { n_addr: if posix { 1 } else { 2 }, handler: compile_read_file_command })
		},
		's' => Ok(CommandSpec { n_addr: 2, handler: compile_subst_command }),
		'w' => Ok(CommandSpec { n_addr: 2, handler: compile_write_file_command }),
		'W' if !posix => Ok(CommandSpec { n_addr: 2, handler: compile_write_file_command }),
		'y' => Ok(CommandSpec { n_addr: 2, handler: compile_trans_command }),
		_ => compilation_error(lines, line, format!("unknown command: `{cmd_code}'")),
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::sed::{error_handling::ScriptOrigin, fast_io::IOChunk};

	// Return an empty line provider and a char provider for the specified str.
	fn make_providers(input: &str) -> (ScriptLineProvider, ScriptCharProvider) {
		let lines = ScriptLineProvider::new(vec![]); // Empty for tests
		let line = ScriptCharProvider::new(input);
		(lines, line)
	}

	fn make_line_provider(lines: &[&str]) -> ScriptLineProvider {
		let input = lines
			.iter()
			.map(|s| ScriptValue::StringVal((*s).to_string()))
			.collect();
		ScriptLineProvider::new(input)
	}

	fn make_char_provider(input: &str) -> ScriptCharProvider {
		ScriptCharProvider::new(input)
	}

	/// Return a default ProcessingContext for use in tests.
	pub fn ctx() -> ProcessingContext {
		ProcessingContext::default()
	}

	// get_cmd_spec
	#[test]
	fn test_lookup_empty_command() {
		let (lines, line) = make_providers("123abc");
		let cmd = get_cmd_spec(&lines, &line, 'd', false).unwrap();
		assert_eq!(cmd.n_addr, 2);
	}

	#[test]
	fn test_lookup_text_command() {
		let (lines, line) = make_providers("123abc");
		let cmd = get_cmd_spec(&lines, &line, 'a', false).unwrap();
		assert_eq!(cmd.n_addr, 2);
	}

	#[test]
	fn test_lookup_nonselect_command() {
		let (lines, line) = make_providers("123abc");
		let cmd = get_cmd_spec(&lines, &line, '!', false).unwrap();
		assert_eq!(cmd.n_addr, 2);
	}

	#[test]
	fn test_lookup_endgroup_command() {
		let (lines, line) = make_providers("123abc");
		let cmd = get_cmd_spec(&lines, &line, '}', false).unwrap();
		assert_eq!(cmd.n_addr, 2);
	}

	#[test]
	fn test_lookup_invalid_command() {
		let (lines, line) = make_providers("123abc");
		let result = get_cmd_spec(&lines, &line, 'Z', false);
		assert!(result.is_err());
	}

	// Utility to create a ScriptCharProvider from a &str
	fn char_provider_from(s: &str) -> ScriptCharProvider {
		ScriptCharProvider::new(s)
	}

	// compilation_error
	#[test]
	fn test_compilation_error_message_format() {
		let lines = ScriptLineProvider::with_active_state("test.sed", 42);
		let mut line = char_provider_from("whatever");
		line.advance(); // move to position 1
		line.advance(); // move to position 2
		line.advance(); // move to position 3
		line.advance(); // now at position 4

		let msg = "unexpected token";
		let result: SedResult<()> = compilation_error(&lines, &line, msg);

		assert!(result.is_err());

		let err = result.unwrap_err();
		let msg = err.to_string();

		assert_eq!(msg, "file test.sed line 42: unexpected token");
	}

	#[test]
	fn test_compilation_error_with_format_message() {
		let lines = ScriptLineProvider::with_active_state("input.txt", 3);
		let line = char_provider_from("x");
		// We're at position 0

		let result: SedResult<()> =
			compilation_error(&lines, &line, format!("invalid command '{}'", 'x'));

		assert!(result.is_err());

		let err = result.unwrap_err();
		let msg = err.to_string();

		assert_eq!(msg, "file input.txt line 3: invalid command 'x'");
	}

	// get_verified_cmd_spec
	#[test]
	fn test_missing_command_character() {
		let lines = ScriptLineProvider::with_active_state("test.sed", 1);
		let line = char_provider_from("");
		let result = get_verified_cmd_spec(&lines, &line, 0, ctx().posix);

		assert!(result.is_err());
		let msg = result.unwrap_err().to_string();
		assert_eq!(msg, "file test.sed line 1: missing command");
	}

	#[test]
	fn test_invalid_command_character() {
		let lines = ScriptLineProvider::with_active_state("script.sed", 2);
		let line = char_provider_from("@");
		let result = get_verified_cmd_spec(&lines, &line, 0, ctx().posix);

		assert!(result.is_err());
		let msg = result.unwrap_err().to_string();
		assert_eq!(msg, "file script.sed line 2: unknown command: `@'");
	}

	#[test]
	fn test_too_many_addresses() {
		let lines = ScriptLineProvider::with_active_state("input.sed", 3);
		let line = char_provider_from("q"); // q takes one address
		let result = get_verified_cmd_spec(&lines, &line, 2, true);

		assert!(result.is_err());
		let msg = result.unwrap_err().to_string();
		assert_eq!(msg, "file input.sed line 3: command only uses one address");
	}

	#[test]
	fn test_valid_command_spec() {
		let lines = ScriptLineProvider::with_active_state("input.sed", 4);
		let line = char_provider_from("a"); // valid command
		let result = get_verified_cmd_spec(&lines, &line, 2, ctx().posix);
		assert!(result.is_ok());
		let spec = result.unwrap();
		assert_eq!(spec.n_addr, 2);
	}

	#[test]
	fn test_invalid_address_range_posix() {
		let lines = ScriptLineProvider::with_active_state("input.sed", 1);
		let line = char_provider_from("i"); // valid command
		let result = get_verified_cmd_spec(&lines, &line, 2, true);
		assert!(result.is_err());
		let msg = result.unwrap_err().to_string();
		assert_eq!(msg, "file input.sed line 1: command only uses one address");
	}

	// parse_number
	#[test]
	fn test_parse_number_basic() {
		let (lines, mut chars) = make_providers("123abc");
		assert_eq!(parse_number(&lines, &mut chars, true).unwrap(), Some(123));
		assert_eq!(chars.current(), 'a'); // Should stop at first non-digit
	}

	#[test]
	fn test_parse_optional_number_missing() {
		let (lines, mut chars) = make_providers(" ;");
		assert_eq!(parse_number(&lines, &mut chars, false).unwrap(), None);
	}

	#[test]
	fn test_parse_number_invalid() {
		let (lines, mut chars) = make_providers("537654897563495734653453434534534534545");
		let err = parse_number(&lines, &mut chars, true).unwrap_err();
		assert!(err.to_string().contains("invalid number"));
	}

	#[test]
	fn test_parse_required_number_missing() {
		let (lines, mut chars) = make_providers("");
		let err = parse_number(&lines, &mut chars, true).unwrap_err();
		assert!(err.to_string().contains("number expected"));
	}

	// compile_re

	#[test]
	fn test_compile_re_basic() {
		let regex = compile_regex("abc", &ctx(), false, false, false)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&IOChunk::new_from_str("abc")).unwrap());
		assert!(!regex.is_match(&IOChunk::new_from_str("ABC")).unwrap());
	}

	#[test]
	fn test_compile_re_extended() {
		let mut ctx = ctx();
		ctx.regex_extended = true;
		let regex = compile_regex("cc{0,}", &ctx, false, false, false)
			.unwrap()
			.expect("regex should be present");
		assert!(
			regex
				.is_match(&IOChunk::new_from_str("acaa\nccc"))
				.unwrap()
		);
	}

	#[test]
	fn test_compile_re_basic_leading_plus_is_a_literal() {
		// REGRESSION: `s/^\+/X/` used to substitute at the start of EVERY
		// line, because `\+` became `+` unconditionally and `^+` compiles as
		// `(?:^)+`. Real sed changes only lines that begin with a plus.
		let regex = compile_regex(r"^\+", &ctx(), false, false, false)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&IOChunk::new_from_str("+added")).unwrap());
		assert!(!regex.is_match(&IOChunk::new_from_str("alpha")).unwrap());
		assert!(!regex.is_match(&IOChunk::new_from_str(" context")).unwrap());
	}

	#[test]
	fn test_compile_re_basic_no_operand_brace_is_rejected() {
		// Real sed refuses this rather than substituting: emitting the
		// operator would give `{1,3}` or, after an anchor, `^{1,3}` - which
		// fancy-regex accepts and matches at every line start.
		for pattern in [r"\{1,3\}", r"^\{1,3\}"] {
			let err = compile_regex(pattern, &ctx(), false, false, false)
				.expect_err("a brace quantifier with no operand must not compile");
			assert_eq!(err, "Invalid preceding regular expression", "{pattern}");
		}
	}

	#[test]
	fn test_compile_re_basic_caret_is_an_anchor_inside_a_group() {
		// `\(^a\)` anchors in a BRE; escaping the caret matched nothing.
		let regex = compile_regex(r"\(^alpha\)", &ctx(), false, false, false)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&IOChunk::new_from_str("alpha")).unwrap());
		assert!(!regex.is_match(&IOChunk::new_from_str("xalpha")).unwrap());
	}

	#[test]
	fn test_compile_re_case_insensitive() {
		let regex = compile_regex("abc", &ctx(), true, false, false)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&IOChunk::new_from_str("abc")).unwrap());
		assert!(regex.is_match(&IOChunk::new_from_str("ABC")).unwrap());
		assert!(regex.is_match(&IOChunk::new_from_str("AbC")).unwrap());
	}

	#[test]
	fn test_compile_re_invalid() {
		let result = compile_regex("a[d", &ctx(), false, false, false);
		assert_eq!(result.unwrap_err(), "Unmatched [, [^, [:, [., or [=");
	}

	#[test]
	fn test_compile_re_multiline_start() {
		let regex = compile_regex("^bar", &ctx(), false, true, false)
			.unwrap()
			.expect("regex should be present");
		assert!(
			regex
				.is_match(&IOChunk::new_from_str("foo\nbar"))
				.unwrap()
		);
	}

	#[test]
	fn test_compile_re_multiline_end() {
		let regex = compile_regex("foo$", &ctx(), false, true, false)
			.unwrap()
			.expect("regex should be present");
		assert!(
			regex
				.is_match(&IOChunk::new_from_str("foo\nbar"))
				.unwrap()
		);
	}

	// compile_address
	#[test]
	fn test_compile_addr_line_number() {
		let (lines, mut chars) = make_providers("42");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();
		assert!(matches!(addr, Address::Line(42)));
	}

	#[test]
	fn test_compile_addr_relative_line() {
		let (lines, mut chars) = make_providers("+7");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();
		assert!(matches!(addr, Address::RelLine(7)));
	}

	#[test]
	fn test_compile_addr_last_line() {
		let (lines, mut chars) = make_providers("$");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();
		assert!(matches!(addr, Address::Last));
	}

	#[test]
	fn test_compile_addr_regex() {
		let (lines, mut chars) = make_providers("/hello/");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();

		let Address::Re(Some(re)) = addr else {
			panic!("expected Address::Re(Some(_))");
		};

		assert!(re.is_match(&IOChunk::new_from_str("hello")).unwrap());
	}

	#[test]
	fn test_compile_addr_regex_backref_match() {
		let (lines, mut chars) = make_providers(r"/he\(.\)\1o/");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();

		match addr {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&IOChunk::new_from_str("hello")).unwrap());
			},
			_ => panic!("expected Address::Re(Some(_))"),
		}
	}

	#[test]
	fn test_compile_addr_regex_backref_no_match() {
		let (lines, mut chars) = make_providers(r"/he\(.\)\1o/");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();

		match addr {
			Address::Re(Some(re)) => {
				assert!(!re.is_match(&IOChunk::new_from_str("helio")).unwrap());
			},
			_ => panic!("expected Address::Re(Some(_))"),
		}
	}

	#[test]
	fn test_compile_addr_regex_other_delimiter() {
		let (lines, mut chars) = make_providers("\\#hello#");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();

		match addr {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&IOChunk::new_from_str("hello")).unwrap());
			},
			_ => panic!("expected Address::Re(Some(_))"),
		}
	}

	#[test]
	fn test_compile_addr_regex_with_modifier() {
		let (lines, mut chars) = make_providers("/hello/I");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();

		match addr {
			Address::Re(Some(re)) => {
				// Case-insensitive
				assert!(re.is_match(&IOChunk::new_from_str("HELLO")).unwrap());
			},
			_ => panic!("expected Address::Re(Some(_))"),
		}
	}

	// compile_address_range
	#[test]
	fn test_compile_single_line_address() {
		let (lines, mut chars) = make_providers("42");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 1);
		assert!(matches!(cmd.borrow().addr1, Some(Address::Line(42))));
	}

	#[test]
	fn test_compile_relative_address_range() {
		let (lines, mut chars) = make_providers("2,+3");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 2);

		assert!(matches!(cmd.borrow().addr1, Some(Address::Line(2))));
		assert!(matches!(cmd.borrow().addr2, Some(Address::RelLine(3))));
	}

	#[test]
	fn test_compile_step_match_address() {
		let (lines, mut chars) = make_providers("0~2");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 2);
		assert!(matches!(cmd.borrow().addr1, Some(Address::Line(0))));
		assert!(matches!(cmd.borrow().addr2, Some(Address::StepMatch(2))));
	}

	#[test]
	fn test_compile_step_end_address() {
		let (lines, mut chars) = make_providers("1,~10");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 2);
		assert!(matches!(cmd.borrow().addr1, Some(Address::Line(1))));
		assert!(matches!(cmd.borrow().addr2, Some(Address::StepEnd(10))));
	}

	#[test]
	fn test_compile_last_address() {
		let (lines, mut chars) = make_providers("$");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 1);
		assert!(matches!(cmd.borrow().addr1, Some(Address::Last)));
	}

	#[test]
	fn test_compile_absolute_address_range() {
		let (lines, mut chars) = make_providers("5,10");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 2);
		assert!(matches!(cmd.borrow().addr1, Some(Address::Line(5))));
		assert!(matches!(cmd.borrow().addr2, Some(Address::Line(10))));
	}

	#[test]
	fn test_compile_regex_address() {
		let (lines, mut chars) = make_providers("/foo/");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 1);

		match cmd.borrow().addr1.as_ref().unwrap() {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&IOChunk::new_from_str("foo")).unwrap());
				assert!(!re.is_match(&IOChunk::new_from_str("bar")).unwrap());
			},
			_ => panic!("expected regex address"),
		}
	}

	#[test]
	fn test_compile_regex_address_range_other_delimiter() {
		let (lines, mut chars) = make_providers("\\#foo# , \\|bar|");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 2);

		match cmd.borrow().addr1.as_ref().unwrap() {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&IOChunk::new_from_str("foo")).unwrap());
				assert!(!re.is_match(&IOChunk::new_from_str("bar")).unwrap());
			},
			_ => panic!("expected regex address"),
		}

		match cmd.borrow().addr2.as_ref().unwrap() {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&IOChunk::new_from_str("bar")).unwrap());
				assert!(!re.is_match(&IOChunk::new_from_str("foo")).unwrap());
			},
			_ => panic!("expected regex address"),
		}
	}

	#[test]
	fn test_compile_regex_with_modifier() {
		let (lines, mut chars) = make_providers("/foo/I");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

		assert_eq!(n_addr, 1);

		match cmd.borrow().addr1.as_ref().unwrap() {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&IOChunk::new_from_str("FOO")).unwrap());
				assert!(re.is_match(&IOChunk::new_from_str("foo")).unwrap());
			},
			_ => panic!("expected regex address"),
		}
	}

	#[test]
	fn test_compile_address_range_error_propagation() {
		let (lines, mut chars) = make_providers("1,/abc");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let result = compile_address_range(&lines, &mut chars, &mut cmd, &ctx());

		assert!(result.is_err());
		let msg = result.unwrap_err().to_string();
		assert!(msg.contains(ERR_UNTERMINATED_ADDRESS));
	}

	#[test]
	fn malformed_address_ranges_report_unexpected_comma() {
		for script in ["1,", "1,p"] {
			let err = compile(vec![ScriptValue::StringVal(script.to_owned())], &mut ctx())
				.unwrap_err();
			assert!(err.to_string().contains("unexpected `,'"), "{script:?}: {err}");
		}
	}

	/// Failure mode: a range whose `,` has no address after it panicked the
	/// native module, and the command printed only `sed: internal error`.
	/// Seven of the scripts are those that panicked omp sessions. GNU sed
	/// reports "unexpected `,'".
	#[test]
	fn range_without_an_end_address_reports_unexpected_comma() {
		for script in [
			"1190,",
			"/^Route audit/,",
			"/^export function toError/,",
			"/^func declareLinuxStatusCopyPolicy/,",
			"$,",
			"1, ",
			"521,p",
			"/name = \"model_quint_home\"/,-6p",
			"/Treat the time in the message/,-1p",
		] {
			let err = compile(vec![ScriptValue::StringVal(script.to_owned())], &mut ctx()).unwrap_err();
			assert!(err.to_string().contains("unexpected `,'"), "{script:?}: {err}");
		}
	}

	/// Failure mode: a `~` with no number after it (`1~` at the end of the
	/// script, `2~p`, `1,~p`) panicked or was misread. GNU sed reads the
	/// missing step as 0: `first~0` is the address `first` alone, while
	/// `addr1,~0` stays a range of two addresses that ends at its first line.
	#[test]
	fn missing_step_reads_as_zero() {
		for (script, first) in [("1~", 1), ("2~p", 2), ("2~ p", 2), ("2~0p", 2)] {
			let (lines, mut chars) = make_providers(script);
			let mut cmd = Rc::new(RefCell::new(Command::default()));
			let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

			assert_eq!(n_addr, 1, "{script:?}");
			assert!(matches!(cmd.borrow().addr1, Some(Address::Line(n)) if n == first), "{script:?}");
			assert!(cmd.borrow().addr2.is_none(), "{script:?}");
		}
		for script in ["1,~", "1,~p"] {
			let (lines, mut chars) = make_providers(script);
			let mut cmd = Rc::new(RefCell::new(Command::default()));
			let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

			assert_eq!(n_addr, 2, "{script:?}");
			assert!(matches!(cmd.borrow().addr2, Some(Address::StepEnd(0))), "{script:?}");
		}
	}

	/// Failure mode: `\c` at the end of a script line read past the line, and
	/// `\uD800` or `\U00110000` (no Unicode scalar) reached
	/// `panic!("Unable to decode numeric character escape.")`.
	#[test]
	fn escapes_at_line_end_or_past_unicode_do_not_panic() {
		// GNU reports an unterminated regex or command.
		for script in ["/\\c", "1,/\\c", "s/\\c", "s/a/\\c", "y/\\c"] {
			let err = compile(vec![ScriptValue::StringVal(script.to_owned())], &mut ctx()).unwrap_err();
			assert!(err.to_string().contains("unterminated"), "{script:?}: {err}");
		}
		// The escape stays as text (`\uD800` reads as `uD800`); compiling must not panic.
		for script in ["/\\uD800/p", "s/a/\\U00110000/", "s/a/\\uDFFF/"] {
			compile(vec![ScriptValue::StringVal(script.to_owned())], &mut ctx()).unwrap();
		}
	}

	/// Failure mode: `s` or `y` at the end of a script line (`sed s`, `p;s`,
	/// `-e s -e p`, `/x/y`) read past the line for its delimiter and
	/// panicked. GNU sed reports "unterminated `s' command".
	#[test]
	fn subst_or_trans_without_a_delimiter_reports_unterminated_command() {
		for (scripts, command) in [
			(&["s"][..], 's'),
			(&["1,$s"][..], 's'),
			(&["p;s"][..], 's'),
			(&["s", "p"][..], 's'),
			(&["y"][..], 'y'),
			(&["/x/y"][..], 'y'),
		] {
			let scripts = scripts.iter().map(|s| ScriptValue::StringVal((*s).to_owned())).collect();
			let err = compile(scripts, &mut ctx()).unwrap_err();
			let expected = format!("unterminated `{command}' command");
			assert!(err.to_string().contains(&expected), "{command}: {err}");
		}
	}

	// compile_sequence
	fn empty_line() -> ScriptCharProvider {
		ScriptCharProvider::new("")
	}

	#[test]
	fn test_zero_addr_r_accepted() {
		for input in ["0r", "0  r"] {
			let (lines, mut chars) = make_providers(input);
			let mut cmd = Rc::new(RefCell::new(Command::default()));
			let n_addr = compile_address_range(&lines, &mut chars, &mut cmd, &ctx()).unwrap();

			assert_eq!(n_addr, 1);
			assert!(matches!(cmd.borrow().addr1, Some(Address::Line(0))));
			assert_eq!(chars.current(), 'r');
		}
	}

	// Zero-address with no commands
	#[test]
	fn test_zero_addr_no_commands() {
		let (lines, mut chars) = make_providers("0");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let result = compile_address_range(&lines, &mut chars, &mut cmd, &ctx());

		assert!(result.is_err());
		assert!(
			result
				.unwrap_err()
				.to_string()
				.contains(ERR_ADDRESS_0_USAGE)
		);
	}

	// Zero-address with a command other than 'r' must still be rejected.
	#[test]
	fn test_zero_addr_non_r_rejected() {
		let (lines, mut chars) = make_providers("0p");
		let mut cmd = Rc::new(RefCell::new(Command::default()));
		let result = compile_address_range(&lines, &mut chars, &mut cmd, &ctx());

		assert!(result.is_err());
		assert!(
			result
				.unwrap_err()
				.to_string()
				.contains(ERR_ADDRESS_0_USAGE)
		);
	}

	#[test]
	fn test_compile_sequence_empty_input() {
		let mut provider = make_line_provider(&[]);
		let mut opts = ctx();

		let result = compile_sequence(&mut provider, &mut empty_line(), &mut opts).unwrap();
		assert!(result.is_none());
	}

	#[test]
	fn test_compile_sequence_comment_only() {
		let mut provider = make_line_provider(&["# comment", "   ", ";;"]);
		let mut opts = ctx();

		let result = compile_sequence(&mut provider, &mut empty_line(), &mut opts).unwrap();
		assert!(result.is_none());
	}

	#[test]
	fn test_compile_sequence_single_command() {
		let mut provider = make_line_provider(&["42q"]);
		let mut opts = ctx();

		let result = compile_sequence(&mut provider, &mut empty_line(), &mut opts).unwrap();
		let binding = result.unwrap();
		let cmd = binding.borrow();

		assert_eq!(cmd.code, 'q');
		assert!(!cmd.non_select);

		assert!(matches!(cmd.addr1, Some(Address::Line(42))));
		assert!(cmd.next.is_none());
	}

	#[test]
	fn test_compile_sequence_non_selected_single_command() {
		let mut provider = make_line_provider(&["42!p"]);
		let mut opts = ctx();

		let result = compile_sequence(&mut provider, &mut empty_line(), &mut opts).unwrap();
		let binding = result.unwrap();
		let cmd = binding.borrow();

		assert_eq!(cmd.code, 'p');
		assert!(cmd.non_select);

		assert!(matches!(cmd.addr1, Some(Address::Line(42))));
		assert!(cmd.next.is_none());
	}

	#[test]
	fn test_compile_sequence_multiple_lines() {
		let mut provider = make_line_provider(&["1q", "2d"]);
		let mut opts = ctx();

		let result = compile_sequence(&mut provider, &mut empty_line(), &mut opts).unwrap();
		let binding = result.unwrap();
		let first = binding.borrow();

		assert_eq!(first.code, 'q');
		let binding = first.next.clone().unwrap();
		let second = binding.borrow();
		assert_eq!(second.code, 'd');
		assert!(second.next.is_none());
	}

	#[test]
	fn test_compile_sequence_single_line_multiple_commands() {
		let mut provider = make_line_provider(&["1q;2d"]);
		let mut opts = ctx();

		let result = compile_sequence(&mut provider, &mut empty_line(), &mut opts).unwrap();
		let binding = result.unwrap();
		let first = binding.borrow();

		assert_eq!(first.code, 'q');
		let binding = first.next.clone().unwrap();
		let second = binding.borrow();
		assert_eq!(second.code, 'd');
		assert!(second.next.is_none());
	}

	// compile
	#[test]
	fn test_compile_single_command() {
		let scripts = vec![ScriptValue::StringVal("1q".to_string())];
		let mut opts = ProcessingContext::default();

		let result = compile(scripts, &mut opts).unwrap();
		let binding = result.unwrap();
		let cmd = binding.borrow();

		assert_eq!(cmd.code, 'q');

		assert!(matches!(cmd.addr1, Some(Address::Line(1))));

		assert_eq!(cmd.location.origin, ScriptOrigin::Expression(1));
		assert_eq!(cmd.location.offset, 1);

		assert!(cmd.next.is_none());
	}

	#[test]
	fn test_compile_two_commands() {
		let scripts = vec![ScriptValue::StringVal("l;q".to_string())];
		let mut opts = ProcessingContext::default();

		let result = compile(scripts, &mut opts).unwrap();
		let binding = result.unwrap();
		let cmd = binding.borrow();

		assert_eq!(cmd.code, 'l');
		assert_eq!(cmd.location.origin, ScriptOrigin::Expression(1));
		assert_eq!(cmd.location.offset, 1);

		let binding2 = cmd.next.clone().unwrap();
		let cmd2 = binding2.borrow();
		assert_eq!(cmd2.code, 'q');
		assert_eq!(cmd2.location.origin, ScriptOrigin::Expression(1));
		assert_eq!(cmd2.location.offset, 3);

		assert!(cmd2.next.is_none());
	}

	// compile_replacement
	#[test]
	fn test_compile_replacement_literal() {
		let (mut lines, mut chars) = make_providers("/hello/");
		let template = compile_replacement(&mut lines, &mut chars, false).unwrap();

		assert_eq!(template.parts.len(), 1);
		assert!(matches!(&template.parts[0], ReplacementPart::Literal(s) if s == "hello"));
	}

	#[test]
	fn test_compile_replacement_escaped_delimiter() {
		let (mut lines, mut chars) = make_providers(r"/hell\/o/");
		let template = compile_replacement(&mut lines, &mut chars, false).unwrap();

		assert_eq!(template.parts.len(), 1);
		assert!(matches!(&template.parts[0], ReplacementPart::Literal(s) if s == "hell/o"));
	}

	#[test]
	fn test_compile_replacement_backrefs_and_literal() {
		let (mut lines, mut chars) = make_providers("/prefix \\1 and \\2/");
		let template = compile_replacement(&mut lines, &mut chars, false).unwrap();

		assert_eq!(template.parts.len(), 4);
		assert!(matches!(&template.parts[0], ReplacementPart::Literal(s) if s == "prefix "));
		assert!(matches!(&template.parts[1], ReplacementPart::Group(1)));
		assert!(matches!(&template.parts[2], ReplacementPart::Literal(s) if s == " and "));
		assert!(matches!(&template.parts[3], ReplacementPart::Group(2)));
	}

	#[test]
	fn test_compile_replacement_whole_match() {
		let (mut lines, mut chars) = make_providers("/The match was: &/");
		let template = compile_replacement(&mut lines, &mut chars, false).unwrap();

		assert_eq!(template.parts.len(), 2);
		assert!(matches!(&template.parts[0], ReplacementPart::Literal(s) if s == "The match was: "));
		assert!(matches!(&template.parts[1], ReplacementPart::WholeMatch));
	}

	#[test]
	fn test_compile_replacement_whole_match_synonym() {
		let (mut lines, mut chars) = make_providers(r"/The match was: \0/");
		let template = compile_replacement(&mut lines, &mut chars, false).unwrap();

		assert_eq!(template.parts.len(), 2);
		assert!(matches!(&template.parts[0], ReplacementPart::Literal(s) if s == "The match was: "));
		assert!(matches!(&template.parts[1], ReplacementPart::WholeMatch));
	}

	#[test]
	fn test_compile_replacement_ampersand() {
		let (mut lines, mut chars) = make_providers("/Simon \\& Garfunkel/");
		let template = compile_replacement(&mut lines, &mut chars, false).unwrap();

		let text: String = template
			.parts
			.iter()
			.map(|part| match part {
				ReplacementPart::Literal(s) => s.as_str(),
				other => panic!("unexpected part {other:?}"),
			})
			.collect();
		assert_eq!(text, "Simon & Garfunkel");
	}

	#[test]
	fn test_compile_replacement_escape_sequences() {
		let (mut lines, mut chars) = make_providers("/line\\nnewline\\tend/");
		let template = compile_replacement(&mut lines, &mut chars, false).unwrap();

		assert_eq!(template.parts.len(), 1);
		assert!(matches!(
			 &template.parts[0],
			 ReplacementPart::Literal(s) if s == "line\nnewline\tend"
		));
	}

	#[test]
	fn test_compile_replacement_line_continuation() {
		let script = vec![
			ScriptValue::StringVal("/first line\\".to_string()),
			ScriptValue::StringVal(" continued/".to_string()),
		];
		let mut provider = ScriptLineProvider::new(script);
		let first_line = provider.next_line().unwrap().unwrap();
		let mut chars = ScriptCharProvider::new(&first_line);

		let template = compile_replacement(&mut provider, &mut chars, false).unwrap();
		assert_eq!(template.parts.len(), 1);
		assert!(matches!(
			 &template.parts[0],
			 ReplacementPart::Literal(s) if s == "first line\n continued"
		));
	}

	// compile_subst_flags
	#[test]
	fn test_compile_subst_flag_g() {
		let (lines, mut chars) = make_providers("g");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert!(subst.global);
	}

	#[test]
	fn test_compile_subst_flag_p() {
		let (lines, mut chars) = make_providers("p");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert!(subst.print_flag);
	}

	#[test]
	fn test_compile_subst_flag_uppercase_i() {
		let (lines, mut chars) = make_providers("I");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert!(subst.ignore_case);
	}

	#[test]
	fn test_compile_subst_flag_i_lowercase() {
		let (lines, mut chars) = make_providers("i");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert!(subst.ignore_case);
	}

	#[test]
	fn test_compile_subst_flag_uppercase_m() {
		let (lines, mut chars) = make_providers("M");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert!(subst.multiline);
	}

	#[test]
	fn test_compile_subst_flag_m_lowercase() {
		let (lines, mut chars) = make_providers("m");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert!(subst.multiline);
	}

	#[test]
	fn test_compile_subst_flag_number() {
		let (lines, mut chars) = make_providers("3");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert_eq!(subst.occurrence, 3);
	}

	#[test]
	fn test_compile_subst_flag_g_and_number_combine() {
		// GNU's `Ng`: replace the Nth match and every later one.
		for flags in ["g3", "3g"] {
			let (lines, mut chars) = make_providers(flags);
			let mut subst = Substitution::default();

			compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
			assert_eq!((subst.occurrence, subst.global), (3, true), "{flags}");
		}
	}

	#[test]
	fn test_compile_subst_flag_repeated_should_fail() {
		for (flags, msg) in [
			("gg", "multiple `g' options to `s' command"),
			("2p3", "multiple number options to `s' command"),
		] {
			let (lines, mut chars) = make_providers(flags);
			let mut subst = Substitution::default();

			let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap_err();
			assert!(err.to_string().contains(msg), "{flags}: {err}");
		}
	}

	#[test]
	fn test_compile_subst_flag_w_missing_filename() {
		let (lines, mut chars) = make_providers("w ");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap_err();
		assert!(err.to_string().contains(ERR_MISSING_FILENAME));
	}

	#[test]
	fn test_compile_subst_flag_w_with_filename() {
		let tmp_dir = tempfile::tempdir().expect("failed to create tmp folder");
		let out = tmp_dir.path().join("out.txt");
		let (lines, mut chars) = make_providers(&format!("w {}", out.display()));
		let mut subst = Substitution::default();

		let path = compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert_eq!(path, Some(out));
	}

	#[test]
	fn test_compile_subst_flag_w_rejected_under_sandbox() {
		let (lines, mut chars) = make_providers("w out.txt");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, true).unwrap_err();
		assert!(err.to_string().contains(ERR_SANDBOX));
	}

	#[test]
	fn test_compile_subst_flag_e() {
		let (lines, mut chars) = make_providers("e");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap();
		assert!(subst.execute);
	}

	#[test]
	fn test_compile_subst_flag_e_rejected_under_posix() {
		let (lines, mut chars) = make_providers("e");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, true, false).unwrap_err();
		assert!(err.to_string().contains(ERR_UNKNOWN_OPTION_TO_S));
	}

	#[test]
	fn test_compile_subst_flag_e_rejected_under_sandbox() {
		let (lines, mut chars) = make_providers("e");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, true).unwrap_err();
		assert!(err.to_string().contains(ERR_SANDBOX));
	}

	#[test]
	fn test_compile_subst_flag_invalid_flag() {
		let (lines, mut chars) = make_providers("z");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, false).unwrap_err();
		assert!(err.to_string().contains(ERR_UNKNOWN_OPTION_TO_S));
	}

	// compile_subst_command
	#[test]
	fn test_compile_subst_backslash_delimiter() {
		// `sed 's\foo\bar\'` is a valid GNU substitution, not a delimiter error.
		let (mut lines, mut chars) = make_providers("s\\foo\\bar\\");
		let mut cmd = Command::default();
		let mut context = ctx();

		compile_subst_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		let CommandData::Substitution(subst) = &cmd.data else { panic!("Expected a substitution") };
		assert!(matches!(&subst.replacement.parts[..], [ReplacementPart::Literal(text)] if text == "bar"));
	}

	#[test]
	fn test_compile_subst_extra_characters_at_end() {
		let (mut lines, mut chars) = make_providers("s/foo/bar/x");
		let mut cmd = Command::default();
		let mut context = ctx();

		let err = compile_subst_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert!(err.to_string().contains(ERR_UNKNOWN_OPTION_TO_S));
	}

	#[test]
	fn test_compile_subst_semicolon_indicates_continue() {
		let (mut lines, mut chars) = make_providers("s/foo/bar/;");
		let mut cmd = Command::default();
		let mut context = ctx();

		compile_subst_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();

		if let CommandData::Substitution(subst) = &cmd.data {
			assert_eq!(subst.replacement.parts.len(), 1);
		} else {
			panic!("Expected CommandData::Substitution");
		}
	}

	#[test]
	fn test_compile_subst_sets_command_data() {
		let (mut lines, mut chars) = make_providers("s/foo/bar/");
		let mut cmd = Command::default();
		let mut context = ctx();

		compile_subst_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Substitution(subst) => {
				assert_eq!(subst.replacement.parts.len(), 1);
				assert!(
					matches!(&subst.replacement.parts[0], ReplacementPart::Literal(s) if s == "bar")
				);
			},
			_ => panic!("Expected CommandData::Substitution"),
		}
	}

	#[test]
	fn test_compile_subst_invalid_group_reference() {
		let (mut lines, mut chars) = make_providers(r"s/f(o)o/\2/");
		let mut cmd = Command::default();
		let mut context = ctx();

		let err = compile_subst_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert!(err.to_string().contains("invalid reference \\2"));
	}

	// The BRE→ERE translation and its tests live in `crate::bre`.

	// patch_block_endings

	// Create a command with the specified code.
	fn command_with_code(code: char) -> Rc<RefCell<Command>> {
		let cmd = Rc::new(RefCell::new(Command::default()));
		cmd.borrow_mut().code = code;
		cmd
	}

	// Link the vector of passed commands into a list, returning head.
	fn link_commands(cmds: Vec<Rc<RefCell<Command>>>) -> Option<Rc<RefCell<Command>>> {
		for i in 0..cmds.len().saturating_sub(1) {
			cmds[i].borrow_mut().next = Some(cmds[i + 1].clone());
		}
		cmds.first().cloned()
	}

	// Return the command codes along the passed linked list.
	fn collect_codes(mut head: Option<Rc<RefCell<Command>>>) -> Vec<char> {
		let mut result = Vec::new();
		while let Some(cmd) = head {
			let cmd_ref = cmd.borrow();
			result.push(cmd_ref.code);
			head = cmd_ref.next.clone();
		}
		result
	}

	#[test]
	fn test_flat_chain() {
		let a = command_with_code('a');
		let b = command_with_code('b');
		let head = link_commands(vec![a, b]);

		patch_block_endings(head.clone());

		assert_eq!(collect_codes(head), vec!['a', 'b']);
	}

	#[test]
	fn test_simple_block_relinks_tail() {
		// a ; { x ; y ; } b
		let a = command_with_code('a');
		let block = command_with_code('{');
		let x = command_with_code('x');
		let y = command_with_code('y');
		let b = command_with_code('b');

		let head = link_commands(vec![a.clone(), block.clone(), b]);
		let sub_head = link_commands(vec![x, y]);
		block.borrow_mut().data = CommandData::BranchTarget(sub_head.clone());

		patch_block_endings(head);

		// Expect x -> y -> b
		assert_eq!(collect_codes(sub_head), vec!['x', 'y', 'b']);
		// Expect a -> { -> b still valid
		assert_eq!(collect_codes(Some(a)), vec!['a', '{', 'b']);
	}

	#[test]
	fn test_empty_block_no_panic() {
		let a = command_with_code('a');
		a.borrow_mut().data = CommandData::BranchTarget(None);

		patch_block_endings(Some(a.clone()));

		assert_eq!(collect_codes(Some(a)), vec!['a']);
	}

	#[test]
	fn test_nested_blocks() {
		// a
		// {
		//   m
		//   {
		//     x
		//     y
		//   }
		//   n
		// }
		// b
		let a = command_with_code('a');
		let b = command_with_code('b');
		let x = command_with_code('x');
		let y = command_with_code('y');
		let m = command_with_code('m');
		let n = command_with_code('n');
		let outer_block = command_with_code('{');
		let inner_block = command_with_code('{');

		let head = link_commands(vec![a, outer_block.clone(), b]);
		let outer = link_commands(vec![m, inner_block.clone(), n]);
		let inner = link_commands(vec![x, y]);
		outer_block.borrow_mut().data = CommandData::BranchTarget(outer.clone());
		inner_block.borrow_mut().data = CommandData::BranchTarget(inner.clone());

		patch_block_endings(head.clone());

		assert_eq!(collect_codes(head), vec!['a', '{', 'b']);
		assert_eq!(collect_codes(inner), vec!['x', 'y', 'n', 'b']);
		assert_eq!(collect_codes(outer), vec!['m', '{', 'n', 'b']);
	}

	#[test]
	fn test_empty_nested_blocks() {
		// a
		// {
		//   {
		//     x
		//   }
		// }
		// b
		let a = command_with_code('a');
		let b = command_with_code('b');
		let x = command_with_code('x');
		let outer_block = command_with_code('{');
		let inner_block = command_with_code('{');

		let head = link_commands(vec![a, outer_block.clone(), b]);
		let outer = link_commands(vec![inner_block.clone()]);
		let inner = link_commands(vec![x]);
		outer_block.borrow_mut().data = CommandData::BranchTarget(outer.clone());
		inner_block.borrow_mut().data = CommandData::BranchTarget(inner.clone());

		patch_block_endings(head.clone());

		assert_eq!(collect_codes(head), vec!['a', '{', 'b']);
		assert_eq!(collect_codes(outer), vec!['{', 'b']);
		assert_eq!(collect_codes(inner), vec!['x', 'b']);
	}

	// compile_read_file_command
	#[test]
	fn test_compile_read_file_command_rejected_under_sandbox() {
		let (mut lines, mut chars) = make_providers("r input.txt");
		let mut cmd = Command::default();
		let mut context = ctx();
		context.sandbox = true;

		let err =
			compile_read_file_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert!(err.to_string().contains(ERR_SANDBOX));
	}

	// compile_write_file_command
	#[test]
	fn test_compile_write_file_command_rejected_under_sandbox() {
		let (mut lines, mut chars) = make_providers("w out.txt");
		let mut cmd = Command::default();
		let mut context = ctx();
		context.sandbox = true;

		let err =
			compile_write_file_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert!(err.to_string().contains(ERR_SANDBOX));
	}

	// compile_label_command
	#[test]
	fn test_compile_label_command() {
		let (mut lines, mut chars) = make_providers(": foo");
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_label_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Label(label) => {
				let name = label.clone().unwrap();
				assert_eq!(name, "foo");
			},
			_ => panic!("Expected CommandData::Label"),
		}
	}

	#[test]
	fn test_compile_missing_label_command() {
		let (mut lines, mut chars) = make_providers(": ;");
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		cmd.code = ':';
		let err = compile_label_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert!(err.to_string().contains("\":\" lacks a label"));
	}

	#[test]
	fn test_compile_empty_label_command() {
		let (mut lines, mut chars) = make_providers("b ;");
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		cmd.code = 'b';
		compile_label_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Label(label) => {
				assert!(label.is_none());
			},
			_ => panic!("Expected CommandData::Label(None)"),
		}
	}

	// populate_label_map
	fn command_with_data(data: CommandData) -> Rc<RefCell<Command>> {
		let cmd = Rc::new(RefCell::new(Command::default()));
		cmd.borrow_mut().data = data;
		cmd
	}

	#[test]
	fn test_single_label() {
		let cmd = command_with_data(CommandData::Label(Some("start".to_string())));
		cmd.borrow_mut().code = ':';
		let mut context = ProcessingContext::default();

		populate_label_map(Some(cmd.clone()), &mut context);

		assert_eq!(context.label_to_command_map.len(), 1);
		assert!(context.label_to_command_map.contains_key("start"));
		assert!(Rc::ptr_eq(&context.label_to_command_map["start"], &cmd));
	}

	#[test]
	fn test_label_inside_block() {
		let nested = command_with_data(CommandData::Label(Some("inside".to_string())));
		nested.borrow_mut().code = ':';
		let block = command_with_data(CommandData::BranchTarget(Some(nested.clone())));
		let mut context = ProcessingContext::default();

		populate_label_map(Some(block), &mut context);

		assert_eq!(context.label_to_command_map.len(), 1);
		assert!(context.label_to_command_map.contains_key("inside"));
		assert!(Rc::ptr_eq(&context.label_to_command_map["inside"], &nested));
	}

	#[test]
	fn test_multiple_labels() {
		let a = command_with_data(CommandData::Label(Some("a".to_string())));
		a.borrow_mut().code = ':';
		let b = command_with_data(CommandData::Label(Some("b".to_string())));
		b.borrow_mut().code = ':';
		let head = link_commands(vec![a, b]);

		let mut context = ProcessingContext::default();
		populate_label_map(head, &mut context);

		assert_eq!(context.label_to_command_map.len(), 2);
		assert!(context.label_to_command_map.contains_key("a"));
		assert!(context.label_to_command_map.contains_key("b"));
	}

	#[test]
	fn test_no_labels() {
		let a = command_with_data(CommandData::None);
		let b = command_with_data(CommandData::None);
		let head = link_commands(vec![a, b]);

		let mut context = ProcessingContext::default();
		populate_label_map(head, &mut context);

		assert_eq!(context.label_to_command_map.len(), 0);
	}

	#[test]
	fn test_label_none_is_ignored() {
		let cmd = command_with_data(CommandData::Label(None));
		let mut context = ProcessingContext::default();

		populate_label_map(Some(cmd), &mut context);

		// The map should remain empty since the label is None
		assert_eq!(context.label_to_command_map.len(), 0);
	}

	#[test]
	fn test_duplicate_label_resolves_to_last_definition() {
		// GNU accepts a repeated label and jumps to its last definition.
		let a1 = command_with_data(CommandData::Label(Some("dup".to_string())));
		a1.borrow_mut().code = ':';

		let a2 = command_with_data(CommandData::Label(Some("dup".to_string())));
		a2.borrow_mut().code = ':';

		let head = link_commands(vec![a1, a2.clone()]);
		let mut context = ProcessingContext::default();

		populate_label_map(head, &mut context);

		assert!(Rc::ptr_eq(&context.label_to_command_map["dup"], &a2));
	}

	// populate_range_commands
	fn command_with_range(
		code: char,
		start: usize,
		end: usize,
		data: CommandData,
	) -> Rc<RefCell<Command>> {
		let cmd = command_with_code(code);
		{
			let mut c = cmd.borrow_mut();
			c.addr1 = Some(Address::Line(start));
			c.addr2 = Some(Address::Line(end));
			c.data = data;
		}
		cmd
	}

	#[test]
	fn test_range_address() {
		let cmd = command_with_range('p', 3, 5, CommandData::None);
		let mut context = ProcessingContext::default();
		assert_eq!(context.range_commands.len(), 0);

		populate_range_commands(Some(cmd.clone()), &mut context);

		assert_eq!(context.range_commands.len(), 1);

		// Verify it is the same command
		let rc = &context.range_commands[0];
		assert!(Rc::ptr_eq(rc, &cmd));

		// Verify addresses
		let cmd_ref = rc.borrow();

		assert!(matches!(cmd_ref.addr1, Some(Address::Line(3))));
		assert!(matches!(cmd_ref.addr2, Some(Address::Line(5))));
	}

	#[test]
	fn test_non_range_addresses_do_not_register() {
		let mut context = ProcessingContext::default();

		// Zero-address command
		let cmd0 = command_with_code('p');

		populate_range_commands(Some(cmd0), &mut context);
		assert!(context.range_commands.is_empty());

		// One-address command
		let cmd1 = command_with_code('p');
		cmd1.borrow_mut().addr1 = Some(Address::Line(3));

		populate_range_commands(Some(cmd1), &mut context);
		assert!(context.range_commands.is_empty());
	}

	#[test]
	fn test_range_address_outside_and_inside_block() {
		// Top-level range command: 1,2p
		let outer = command_with_range('p', 1, 2, CommandData::None);

		// Nested range command: 3,5p
		let nested = command_with_range('p', 3, 5, CommandData::None);

		// Block containing the nested range command
		let block = command_with_data(CommandData::BranchTarget(Some(nested.clone())));

		// Link outer -> block
		outer.borrow_mut().next = Some(block);

		let mut context = ProcessingContext::default();
		assert_eq!(context.range_commands.len(), 0);

		populate_range_commands(Some(outer.clone()), &mut context);

		// Two range commands must be found.
		assert_eq!(context.range_commands.len(), 2);

		// Verify both commands are present (order-independent).
		assert!(
			context
				.range_commands
				.iter()
				.any(|rc| Rc::ptr_eq(rc, &outer))
		);
		assert!(
			context
				.range_commands
				.iter()
				.any(|rc| Rc::ptr_eq(rc, &nested))
		);

		let nested_ref = nested.borrow();

		let addr1 = nested_ref.addr1.as_ref().expect("nested addr1 missing");
		assert!(matches!(addr1, Address::Line(3)));

		let addr2 = nested_ref.addr2.as_ref().expect("nested addr2 missing");
		assert!(matches!(addr2, Address::Line(5)));
	}

	// resolve_branch_targets
	#[test]
	fn test_branch_target_resolved() {
		let target = command_with_data(CommandData::Label(Some("end".to_string())));
		target.borrow_mut().code = ':';

		let branch = command_with_data(CommandData::Label(Some("end".to_string())));
		branch.borrow_mut().code = 'b';

		let head = link_commands(vec![branch.clone(), target.clone()]);
		let mut context = ProcessingContext::default();

		populate_label_map(head.clone(), &mut context);
		let result = resolve_branch_targets(head, &mut context);
		assert!(result.is_ok());

		match &branch.borrow().data {
			CommandData::BranchTarget(Some(ptr)) => {
				assert!(Rc::ptr_eq(ptr, &target));
			},
			_ => panic!("Expected BranchTarget(Some(...))"),
		}
	}

	#[test]
	fn test_branch_target_missing_label_gives_error() {
		let branch = command_with_data(CommandData::Label(Some("nope".to_string())));
		branch.borrow_mut().code = 't';

		let mut context = ProcessingContext::default();
		let result = resolve_branch_targets(Some(branch), &mut context);

		assert!(result.is_err());
		let err = result.unwrap_err().to_string();
		assert!(err.contains("can't find label for jump to `nope'"));
	}

	#[test]
	fn test_branch_with_no_label_resolves_to_none() {
		let branch = command_with_data(CommandData::Label(None));
		branch.borrow_mut().code = 'b';

		let mut context = ProcessingContext::default();
		let result = resolve_branch_targets(Some(branch.clone()), &mut context);

		assert!(result.is_ok());
		match &branch.borrow().data {
			CommandData::BranchTarget(None) => {}, // ok
			_ => panic!("Expected BranchTarget(None)"),
		}
	}

	#[test]
	fn test_non_branch_label_is_unchanged() {
		let cmd = command_with_data(CommandData::Label(Some("unchanged".to_string())));
		cmd.borrow_mut().code = 'q'; // not a branch command

		let mut context = ProcessingContext::default();
		let result = resolve_branch_targets(Some(cmd.clone()), &mut context);
		assert!(result.is_ok());

		match &cmd.borrow().data {
			CommandData::Label(Some(label)) => assert_eq!(label, "unchanged"),
			_ => panic!("Expected Label(Some(...)) to remain unchanged"),
		}
	}

	#[test]
	fn test_branch_in_nested_block() {
		let label = command_with_data(CommandData::Label(Some("inner".to_string())));
		label.borrow_mut().code = ':';

		let branch = command_with_data(CommandData::Label(Some("inner".to_string())));
		branch.borrow_mut().code = 't';

		let block = command_with_data(CommandData::BranchTarget(Some(label.clone())));
		let head = link_commands(vec![branch.clone(), block]);

		let mut context = ProcessingContext::default();
		populate_label_map(Some(label.clone()), &mut context);
		let result = resolve_branch_targets(head, &mut context);

		assert!(result.is_ok());
		match &branch.borrow().data {
			CommandData::BranchTarget(Some(ptr)) => assert!(Rc::ptr_eq(ptr, &label)),
			_ => panic!("Expected BranchTarget(Some(...))"),
		}
	}

	// compile_text_command
	#[test]
	fn test_compile_single_line_text_command() {
		let mut chars = make_char_provider("a\\");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), "line1\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_posix_spaces_single_line() {
		// GNU --posix keeps the text after `a\` on the same line, a lone space included.
		let mut chars = make_char_provider("a \\ ");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext { posix: true, ..Default::default() };

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), " \n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_posix_incomplete() {
		let (mut lines, mut chars) = make_providers("i\\");
		let mut cmd = Command::default();
		let mut context = ProcessingContext { posix: true, ..Default::default() };
		let result = compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context);
		let err = result.unwrap_err().to_string();
		assert!(err.contains("incomplete command"));
	}

	#[test]
	fn test_compile_text_command_gnu_optional_backslash() {
		let mut chars = make_char_provider("athere");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), "there\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_gnu_optional_backslash_spaces() {
		let mut chars = make_char_provider("a \t there");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), "there\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_gnu_no_text() {
		let mut chars = make_char_provider("a");
		let mut lines = make_line_provider(&[]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		let result = compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context);
		assert!(result.is_err());
		let err = result.unwrap_err().to_string();
		assert!(err.contains(ERR_EXPECTED_TEXT));
	}

	#[test]
	fn test_compile_text_command_gnu_optional_backslash_escape_eof() {
		let mut chars = make_char_provider("a\\");
		let mut lines = make_line_provider(&[]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), "");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_gnu_no_first_escape() {
		let mut chars = make_char_provider("a\\tom");
		let mut lines = make_line_provider(&[]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), "tom\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_gnu_char_escapes() {
		let mut chars = make_char_provider("i\\>\\h\\elll\\bo\\nto\\");
		let mut lines = make_line_provider(&["all\\a", ""]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), ">helll\x08o\nto\nall\x07\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_two_line_text_command() {
		let mut chars = make_char_provider("a\\");
		let mut lines = make_line_provider(&["line1\\", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext::default();

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), "line1\nline2\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_posix_without_backslash() {
		let mut chars = make_char_provider("a");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext { posix: true, ..Default::default() };

		let result = compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context);
		assert!(result.is_err());
		let err = result.unwrap_err().to_string();
		assert!(err.contains(ERR_EXPECTED_TEXT));
	}

	#[test]
	fn test_compile_text_command_posix_with_trailing_chars() {
		// `sed --posix 'a\ foo'` must append " foo", not fail.
		let mut chars = make_char_provider("a \\ foo");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext { posix: true, ..Default::default() };

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(text.to_string(), " foo\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_posix_text_from_another_piece_is_incomplete() {
		// `sed --posix -e 'a\' -e text` is GNU's "incomplete command", not an append.
		let mut chars = make_char_provider("a\\");
		let mut lines = make_line_provider(&["line1"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext { posix: true, ..Default::default() };

		let err = compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert_eq!(err.to_string(), "-e expression #1, char 2: incomplete command");
	}

	// read_file_path
	#[test]
	fn test_read_existing_file_path() {
		let (lines, mut chars) = make_providers("r /etc/motd");

		let path = read_file_path(&lines, &mut chars).unwrap();
		assert_eq!(path.to_str().unwrap(), "/etc/motd");
	}

	#[test]
	fn test_read_missing_file_path() {
		let (lines, mut chars) = make_providers("w ");

		let err = read_file_path(&lines, &mut chars).unwrap_err();
		assert!(err.to_string().contains(ERR_MISSING_FILENAME));
	}
}
}
pub mod delimited_parser {
// Parse delimited character sequences
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::char;

use crate::sed::error_handling::SedResult;

use crate::sed::{
	command::{RE_DUP_MAX, RegexMode},
	error_handling::compilation_error,
	script_char_provider::ScriptCharProvider,
	script_line_provider::ScriptLineProvider,
};

/// GNU sed's message for a `y` command missing a delimiter.
pub const ERR_UNTERMINATED_Y: &str = "unterminated `y' command";

/// Return true if c is a valid octal digit
fn is_ascii_octal_digit(c: char) -> bool {
	matches!(c, '0'..='7')
}

/// Parse a numeric character escape and return the corresponding char.
/// Advance line to the first character not part of the escape.
/// ndigits is the number of allowed digits and radix is the value's
/// radix (e.g. 8, 10, 16 for octal, decimal, and hex escapes).
/// For values up to 3 ndigits is the maximum number of allowed digits,
/// for values above 3 ndigits is the exact number of allowed digits.
/// Return `None` if no valid character has been specified.
fn parse_numeric_escape(
	line: &mut ScriptCharProvider,
	is_allowed_char: fn(char) -> bool,
	ndigits: usize,
	radix: u32,
) -> Option<char> {
	let mut valid_chars = Vec::new();

	for _ in 0..ndigits {
		if !line.eol() && is_allowed_char(line.current()) {
			valid_chars.push(line.current());
			line.advance();
		} else {
			break;
		}
	}

	if valid_chars.is_empty() {
		return None;
	}

	if ndigits > 3 && valid_chars.len() != ndigits {
		line.retreat(valid_chars.len());
		return None;
	}

	// A surrogate or a value past U+10FFFF is not a char: keep the escape as text.
	let decoded = u32::from_str_radix(&valid_chars.iter().collect::<String>(), radix)
		.ok()
		.and_then(char::from_u32);
	if decoded.is_none() {
		line.retreat(valid_chars.len());
	}
	decoded
}

/// Transforms the specified character into the corresponding ASCII
/// control character as follows.
/// - Convert lowercase letters to uppercase
/// - XOR the ASCII value with 0x40 (inverts bit 6)
///
/// Return `None` if the result is not a valid Unicode scalar.
fn create_control_char(x: char) -> Option<char> {
	if !x.is_ascii() {
		return None;
	}

	let c = x.to_ascii_uppercase();

	let transformed = (c as u8) ^ 0x40;
	char::from_u32(u32::from(transformed))
}

/// Parse a character escape valid in all contexts (RE pattern, substitution,
/// transliterarion) and return the corresponding char.
/// At entry line.current() must have advanced after the `\\`.
/// Advance line to the first character not part of the escape.
/// Return `None` if an invalid escape has been specified.
pub fn parse_char_escape(line: &mut ScriptCharProvider) -> Option<char> {
	match line.current() {
		'a' => {
			line.advance();
			Some('\x07')
		},
		'b' => {
			line.advance();
			Some('\x08')
		},
		'f' => {
			line.advance();
			Some('\x0c')
		},
		'n' => {
			line.advance();
			Some('\n')
		},
		'r' => {
			line.advance();
			Some('\r')
		},
		't' => {
			line.advance();
			Some('\t')
		},
		'v' => {
			line.advance();
			Some('\x0b')
		},

		'c' => {
			// Control character escape: \cC
			line.advance(); // move past 'c'
			if line.eol() {
				return Some('c');
			}
			match create_control_char(line.current()) {
				Some(decoded) => {
					line.advance();
					Some(decoded)
				},
				None => Some('c'),
			}
		},

		'd' => {
			// Decimal escape: \dnnn
			line.advance(); // move past 'd'
			match parse_numeric_escape(line, |c| c.is_ascii_digit(), 3, 10) {
				Some(decoded) => Some(decoded),
				None => Some('d'),
			}
		},

		'o' => {
			// Octal escape: \onnn
			line.advance(); // move past 'o'
			match parse_numeric_escape(line, is_ascii_octal_digit, 3, 8) {
				Some(decoded) => Some(decoded),
				None => Some('o'),
			}
		},

		'u' => {
			// Short Unicode escape \uXXXX (exactly four hex digits)
			line.advance(); // move past 'x'
			match parse_numeric_escape(line, |c| c.is_ascii_hexdigit(), 4, 16) {
				Some(decoded) => Some(decoded),
				None => Some('u'),
			}
		},

		'U' => {
			// Short Unicode escape \UXXXXXXXX (exactly eight heax digits)
			line.advance(); // move past 'x'
			match parse_numeric_escape(line, |c| c.is_ascii_hexdigit(), 8, 16) {
				Some(decoded) => Some(decoded),
				None => Some('U'),
			}
		},

		'x' => {
			// Hexadecimal escape: \xnn
			line.advance(); // move past 'x'
			match parse_numeric_escape(line, |c| c.is_ascii_hexdigit(), 2, 16) {
				Some(decoded) => Some(decoded),
				None => Some('x'),
			}
		},
		_ => None,
	}
}

/// Parse a POSIX RE character class returning it as a string.
/// This functionality is needed to avoid terminating delimited
/// sequences when a delimiter appears within a character class.
/// Also decode sed's recognized character escapes, but a POSIX bracket
/// expression has no regex escape syntax of its own.
fn parse_character_class(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	unterminated: &str,
) -> SedResult<String> {
	let mut result = String::new();

	assert!(!line.eol() && line.current() == '[', "Invalid character class.");

	line.advance();
	result.push('[');

	// Optional negation
	if !line.eol() && line.current() == '^' {
		result.push('^');
		line.advance();
	}

	// Optional leading ']' inside the class
	if !line.eol() && line.current() == ']' {
		result.push(']');
		line.advance();
	}

	while !line.eol() {
		let ch = line.current();

		if ch == ']' {
			result.push(']');
			line.advance();
			return Ok(result);
		}

		if ch == '[' {
			line.advance();
			if line.eol() {
				result.push('[');
				continue;
			}
			let marker = line.current();
			// POSIX character class, collating symbol, or equivalence
			if marker == ':' || marker == '.' || marker == '=' {
				line.advance();

				result.push('[');
				result.push(marker);

				let mut terminated = false;

				while !line.eol() {
					let c = line.current();
					if c == marker {
						line.advance();
						if !line.eol() && line.current() == ']' {
							line.advance();
							result.push(marker);
							result.push(']');
							terminated = true;
							break;
						}
						// False alarm, just part of the inner name
						result.push(marker);
					} else {
						result.push(c);
						line.advance();
					}
				}

				if !terminated {
					return compilation_error(lines, line, unterminated);
				}

				continue;
			}
			// The next character may itself be a closing bracket or the
			// start of another bracket construct. Do not consume it here.
			result.push('[');
			continue;
		}

		if ch == '\\' {
			// Handle escape sequence
			line.advance();
			if line.eol() {
				break;
			}
			if let Some(decoded) = parse_char_escape(line) {
				result.push(decoded);
			} else {
				result.push('\\');
				if line.current() == '\\' {
					result.push('\\');
					line.advance();
				}
			}
		} else {
			result.push(ch);
			line.advance();
		}
	}

	compilation_error(lines, line, unterminated)
}

/// Scan and return the opening delimiter of a delimited string
/// Advances the line past the opening delimiter
fn scan_delimiter(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	unterminated: &str,
) -> SedResult<char> {
	if line.eol() {
		return compilation_error(lines, line, unterminated);
	}

	let delimiter = line.current();
	line.advance(); // skip the opening delimiter
	Ok(delimiter)
}

/// A delimited regular expression as parsed from the script.
#[derive(Debug)]
pub struct RegexSource {
	/// The pattern, with sed's character escapes decoded.
	pub pattern: String,
	/// An invalid interval; GNU reports it only once the whole command is read.
	pub error:   Option<&'static str>,
}

/// Parse the regular expression delimited by the current line
/// character and return it.
/// On return, the line is on the closing delimiter.
/// In Basic mode, quantifiers like {m,n} must be escaped (\{m,n\}).
/// In Extended mode, quantifiers like {m,n} don't require escaping.
/// A missing closing delimiter fails with `unterminated`.
pub fn parse_regex(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	regex_mode: RegexMode,
	unterminated: &str,
) -> SedResult<RegexSource> {
	let delimiter = scan_delimiter(lines, line, unterminated)?;
	let mut result = String::new();
	let mut error = None;
	while !line.eol() {
		match line.current() {
			// A backslash delimiter ends the regex wherever it appears (GNU).
			c if c == delimiter => return Ok(RegexSource { pattern: result, error }),
			'[' => {
				let cc = parse_character_class(lines, line, unterminated)?;
				result.push_str(&cc);
				continue;
			},
			'\\' => {
				line.advance();
				if line.eol() {
					return compilation_error(lines, line, unterminated);
				}
				if line.current() == delimiter {
					// Push escaped delimiter
					result.push(line.current());
					line.advance();
					continue;
				}
				if line.current() == '{' && matches!(regex_mode, RegexMode::Basic) {
					match validate_quantifier_structure(line, delimiter, RegexMode::Basic)
						.and_then(|()| validate_quantifier_numbers(line))
					{
						Ok(quantifier) => {
							result.push('\\');
							result.push('{');
							result.push_str(&quantifier);
						},
						Err(msg) => {
							error.get_or_insert(msg);
						},
					}
					continue;
				}
				if line.current() == '}' {
					result.push('\\');
					result.push('}');
					line.advance();
					continue;
				}
				if line.current() == 'b' {
					// In a regex `\b` is a word boundary, never a backspace; GNU sed
					// omits the backspace escape for exactly this conflict.
					result.push_str("\\b");
					line.advance();
					continue;
				}
				// GNU's buffer anchors, which match only at the very start and end
				// of the pattern space, even in multiline mode.
				if let Some(anchor) = match line.current() {
					'`' => Some("\\A"),
					'\'' => Some("\\z"),
					_ => None,
				} {
					result.push_str(anchor);
					line.advance();
					continue;
				}
				if let Some(decoded) = parse_char_escape(line) {
					result.push(decoded);
				} else {
					// Pass through \<any> to RE engine for further treatment
					result.push('\\');
					result.push(line.current());
					line.advance();
				}
				continue;
			},
			'{' if matches!(regex_mode, RegexMode::Extended) => {
				match validate_quantifier_structure(line, delimiter, RegexMode::Extended)
					.and_then(|()| validate_quantifier_numbers(line))
				{
					Ok(quantifier) => {
						result.push('{');
						result.push_str(&quantifier);
					},
					Err(msg) => {
						error.get_or_insert(msg);
					},
				}
				continue;
			},
			'}' => {
				result.push('}');
				line.advance();
				continue;
			},

			c => result.push(c),
		}
		line.advance();
	}
	compilation_error(lines, line, unterminated)
}

// Check for closing brace and the structure/content.
// On failure the line is left where scanning stopped.
fn validate_quantifier_structure(
	line: &mut ScriptCharProvider,
	delimiter: char,
	regex_mode: RegexMode,
) -> Result<(), &'static str> {
	let invalid_content_error_msg = "Invalid content of \\{\\}";
	let mut found_closing_brace = false;
	let mut seen_comma = false;
	let mut invalid_content_detected = false;
	let mut is_quantifier_empty = true;
	let initial_pos = line.get_pos();
	line.advance();

	while !line.eol() && line.current() != delimiter {
		match regex_mode {
			RegexMode::Extended => {
				// In ERE mode, look for }
				if line.current() == '}' {
					// Empty quantifier {} is not valid
					if is_quantifier_empty {
						invalid_content_detected = true;
					}
					found_closing_brace = true;
					break;
				}
				// Entering means there is no } immediately after the {
				is_quantifier_empty = false;
				// Only digits and one comma allowed
				if line.current() == ',' {
					if seen_comma {
						invalid_content_detected = true;
					}
					seen_comma = true;
				} else if !line.current().is_ascii_digit() {
					invalid_content_detected = true;
				}
				line.advance();
			},
			RegexMode::Basic => {
				// In BRE mode, look for \}
				if line.current() == '\\' {
					line.advance();
					if !line.eol() && line.current() == '}' {
						if is_quantifier_empty {
							invalid_content_detected = true;
						}
						found_closing_brace = true;
					} else {
						invalid_content_detected = true;
					}
					break;
				}
				is_quantifier_empty = false;
				if line.current() == ',' {
					if seen_comma {
						invalid_content_detected = true;
					}
					seen_comma = true;
				} else if !line.current().is_ascii_digit() {
					invalid_content_detected = true;
				}
				line.advance();
			},
		}
	}

	if !found_closing_brace {
		return Err("Unmatched \\{");
	}

	if invalid_content_detected {
		return Err(invalid_content_error_msg);
	}

	line.set_position(initial_pos);
	Ok(())
}

// Parse an already-structure-validated run of digits into a quantifier bound.
// `validate_quantifier_structure` guarantees the run contains only ASCII
// digits, so the sole failure mode is a value exceeding what fits, which sed
// reports as "Regular expression too big" (same as exceeding RE_DUP_MAX).
fn parse_quantifier_bound(digits: &str) -> Result<usize, &'static str> {
	match digits.parse::<usize>() {
		Ok(val) if val <= RE_DUP_MAX => Ok(val),
		_ => Err("Regular expression too big"),
	}
}

// Performs validations on m and/or n values of the quantifier
// and returns the valid content as a string (without braces).
fn validate_quantifier_numbers(line: &mut ScriptCharProvider) -> Result<String, &'static str> {
	line.advance(); // Skip the opening brace.

	// Collect m. It may be empty for the {,n} and {,} forms, which mean {0,n}
	// and {0,} respectively.
	let mut m = String::new();
	while line.current() != ',' && line.current() != '}' && line.current() != '\\' {
		m.push(line.current());
		line.advance();
	}

	// Collect n when a comma is present.
	let has_comma = line.current() == ',';
	let mut n = String::new();
	if has_comma {
		line.advance();
		while line.current() != '}' && line.current() != '\\' {
			n.push(line.current());
			line.advance();
		}
	}

	// An absent m defaults to 0; both m and n are bounded by RE_DUP_MAX.
	let m_val = if m.is_empty() { 0 } else { parse_quantifier_bound(&m)? };
	let n_val = if n.is_empty() { None } else { Some(parse_quantifier_bound(&n)?) };

	// Validate m <= n if both present.
	if let Some(n_val) = n_val
		&& m_val > n_val
	{
		return Err("Invalid content of \\{\\}");
	}

	// Rebuild the validated content (without braces), defaulting an absent m
	// to 0 so the emitted pattern stays well-formed.
	let mut result = if m.is_empty() { "0".to_string() } else { m };
	if has_comma {
		result.push(',');
		result.push_str(&n);
	}

	Ok(result)
}

/// Parse the transliteration string delimited by the current line
/// character and return it as a string.
/// On return the line is on the closing delimiter.
pub fn parse_transliteration(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
) -> SedResult<String> {
	let delimiter = scan_delimiter(lines, line, ERR_UNTERMINATED_Y)?;
	let mut result = String::new();

	while !line.eol() {
		match line.current() {
			// A backslash delimiter ends the string wherever it appears (GNU).
			c if c == delimiter => return Ok(result),
			'\\' => {
				line.advance();
				if line.eol() {
					return compilation_error(lines, line, ERR_UNTERMINATED_Y);
				}
				if line.current() == delimiter || line.current() == '\\' {
					// Push only the escaped character
					result.push(line.current());
					line.advance();
					continue;
				}
				if let Some(decoded) = parse_char_escape(line) {
					result.push(decoded);
				} else {
					// Pass through \<any> to tr for literal use
					result.push('\\');
					result.push(line.current());
					line.advance();
				}
				continue;
			},
			c => result.push(c),
		}
		line.advance();
	}
	compilation_error(lines, line, ERR_UNTERMINATED_Y)
}

#[cfg(test)]
mod tests {
	use super::*;

	fn make_providers(input: &str) -> (ScriptLineProvider, ScriptCharProvider) {
		let lines = ScriptLineProvider::new(vec![]); // Empty for tests
		let line = ScriptCharProvider::new(input);
		(lines, line)
	}

	// parse_numeric_escape
	#[test]
	fn test_compile_octal_escape() {
		let mut provider = ScriptCharProvider::new("141rest");
		let c = parse_numeric_escape(&mut provider, is_ascii_octal_digit, 3, 8);
		assert_eq!(c, Some('a'));
		assert_eq!(provider.current(), 'r'); // "141" was consumed
	}

	#[test]
	fn test_compile_octal_escape_eol() {
		let mut provider = ScriptCharProvider::new("141");
		let c = parse_numeric_escape(&mut provider, is_ascii_octal_digit, 3, 8);
		assert_eq!(c, Some('a'));
		assert!(provider.eol()); // "141" was consumed
	}

	#[test]
	fn test_compile_decimal_escape() {
		let mut provider = ScriptCharProvider::new("0659");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_digit(), 3, 10);
		assert_eq!(c, Some('A'));
		assert_eq!(provider.current(), '9'); // "65" was consumed
	}

	#[test]
	fn test_compile_decimal_invalid() {
		let mut provider = ScriptCharProvider::new("QR");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_digit(), 3, 10);
		assert_eq!(c, None);
		assert_eq!(provider.current(), 'Q');
	}

	#[test]
	fn test_compile_hex_escape() {
		let mut provider = ScriptCharProvider::new("3cZ");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_hexdigit(), 2, 16);
		assert_eq!(c, Some('<'));
		assert_eq!(provider.current(), 'Z'); // "41" was consumed
	}

	#[test]
	fn test_compile_hex_escape_truncated() {
		let mut provider = ScriptCharProvider::new("4G");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_hexdigit(), 2, 16);
		assert_eq!(c, Some('\u{4}')); // Only '4' is valid hex
		assert_eq!(provider.current(), 'G'); // "41" was consumed
	}

	#[test]
	fn test_compile_unicode_escape_short() {
		// U+2665 = '♥'
		let mut provider = ScriptCharProvider::new("26650");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_hexdigit(), 4, 16);
		assert_eq!(c, Some('♥'));
		assert_eq!(provider.current(), '0'); // "2665" was consumed
	}

	#[test]
	fn test_compile_unicode_escape_short_invalid() {
		let mut provider = ScriptCharProvider::new("123Q");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_hexdigit(), 4, 16);
		assert_eq!(c, None);
		assert_eq!(provider.current(), '1');
	}

	#[test]
	fn test_compile_unicode_escape_long_invalid() {
		// U+2665 = '♥'
		let mut provider = ScriptCharProvider::new("1234567Q");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_hexdigit(), 8, 16);
		assert_eq!(c, None);
		assert_eq!(provider.current(), '1');
	}

	#[test]
	fn test_compile_unicode_escape_long() {
		// U+1F600 = 😀
		let mut provider = ScriptCharProvider::new("0001F6009");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_hexdigit(), 8, 16);
		assert_eq!(c, Some('😀'));
		assert_eq!(provider.current(), '9'); // "0001F600" was consumed
	}

	#[test]
	fn test_no_valid_digits() {
		let mut provider = ScriptCharProvider::new("xyz");
		let c = parse_numeric_escape(&mut provider, |c| c.is_ascii_digit(), 3, 10);
		assert_eq!(c, None);
		assert_eq!(provider.current(), 'x'); // No advancement
	}

	// create_control_char
	#[test]
	fn test_lowercase_letter() {
		assert_eq!(create_control_char('z'), Some('\u{1a}')); // 0x5A ^ 0x40 = 0x1A
		assert_eq!(create_control_char('a'), Some('\u{01}')); // 0x41 ^ 0x40 = 0x01
	}

	#[test]
	fn test_uppercase_letter() {
		assert_eq!(create_control_char('Z'), Some('\u{1a}'));
		assert_eq!(create_control_char('A'), Some('\u{01}'));
	}

	#[test]
	fn test_symbol_characters() {
		assert_eq!(create_control_char('{'), Some(';')); // 0x7B ^ 0x40 = 0x3B
		assert_eq!(create_control_char(';'), Some('{')); // 0x3B ^ 0x40 = 0x7B
	}

	#[test]
	fn test_non_ascii_char() {
		// This will not match any transformation and may panic if it overflows
		// But the current function only handles ASCII-safe chars
		assert_eq!(create_control_char('é'), None); // outside ASCII
	}

	#[test]
	fn test_edge_ascii_values() {
		assert_eq!(create_control_char('@'), Some('\0')); // 0x40 ^ 0x40 = 0x00
		assert_eq!(create_control_char('\x7F'), Some('\x3F')); // 0x7F ^ 0x40 = 0x3F
	}

	// parse_char_escape
	fn escape_result_with_current(input: &str) -> (Option<char>, Option<char>) {
		let mut provider = ScriptCharProvider::new(input);
		let result = parse_char_escape(&mut provider);
		let current = if provider.eol() {
			None
		} else {
			Some(provider.current())
		};
		(result, current)
	}

	#[test]
	fn test_standard_escapes_eol() {
		assert_eq!(escape_result_with_current("a"), (Some('\x07'), None));
		assert_eq!(escape_result_with_current("f"), (Some('\x0c'), None));
		assert_eq!(escape_result_with_current("n"), (Some('\n'), None));
		assert_eq!(escape_result_with_current("r"), (Some('\r'), None));
		assert_eq!(escape_result_with_current("t"), (Some('\t'), None));
		assert_eq!(escape_result_with_current("v"), (Some('\x0b'), None));
	}

	#[test]
	fn test_standard_escapes_more() {
		assert_eq!(escape_result_with_current("a."), (Some('\x07'), Some('.')));
		assert_eq!(escape_result_with_current("f."), (Some('\x0c'), Some('.')));
		assert_eq!(escape_result_with_current("n."), (Some('\n'), Some('.')));
		assert_eq!(escape_result_with_current("r."), (Some('\r'), Some('.')));
		assert_eq!(escape_result_with_current("t."), (Some('\t'), Some('.')));
		assert_eq!(escape_result_with_current("v."), (Some('\x0b'), Some('.')));
	}

	#[test]
	fn test_escape_invalid() {
		assert_eq!(escape_result_with_current("zx"), (None, Some('z')));
	}

	#[test]
	fn test_control_escape_valid() {
		assert_eq!(escape_result_with_current("cZ"), (Some('\x1A'), None));
	}

	#[test]
	fn test_control_escape_invalid() {
		assert_eq!(escape_result_with_current("cé"), (Some('c'), Some('é')));
	}

	#[test]
	fn test_decimal_escape_valid() {
		assert_eq!(escape_result_with_current("d065r"), (Some('A'), Some('r')));
	}

	#[test]
	fn test_octal_escape_valid() {
		assert_eq!(escape_result_with_current("o141x"), (Some('a'), Some('x')));
	}

	#[test]
	fn test_hex_escape_valid() {
		assert_eq!(escape_result_with_current("x41;"), (Some('A'), Some(';')));
	}

	#[test]
	fn test_short_unicode_escape_valid() {
		assert_eq!(escape_result_with_current("u2665;"), (Some('♥'), Some(';')));
	}

	#[test]
	fn test_long_unicode_escape_valid() {
		assert_eq!(escape_result_with_current("U0001F600;"), (Some('😀'), Some(';')));
	}

	#[test]
	fn invalid_unicode_escape_keeps_its_digits() {
		let mut provider = ScriptCharProvider::new("uD800x");
		assert_eq!(parse_char_escape(&mut provider), Some('u'));
		assert_eq!(provider.current(), 'D');
	}

	#[test]
	fn test_decimal_escape_fallback() {
		assert_eq!(escape_result_with_current("d;."), (Some('d'), Some(';')));
	}

	#[test]
	fn test_octal_escape_fallback() {
		assert_eq!(escape_result_with_current("o9x"), (Some('o'), Some('9')));
	}

	#[test]
	fn test_hex_escape_fallback() {
		assert_eq!(escape_result_with_current("xyz"), (Some('x'), Some('y')));
	}

	#[test]
	fn test_unknown_escape() {
		assert_eq!(escape_result_with_current("q"), (None, Some('q')));
	}

	// parse_character_class
	fn char_provider_from(input: &str) -> ScriptCharProvider {
		ScriptCharProvider::new(input)
	}

	fn test_lines() -> ScriptLineProvider {
		ScriptLineProvider::with_active_state("test.sed", 3)
	}

	#[test]
	fn test_basic_character_class() {
		let mut line = char_provider_from("[qr]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[qr]");
	}

	#[test]
	fn test_negated_class() {
		let mut line = char_provider_from("[^abc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[^abc]");
	}

	#[test]
	fn test_leading_close_bracket() {
		let mut line = char_provider_from("[]abc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[]abc]");
	}

	#[test]
	fn test_leading_negated_close_bracket() {
		let mut line = char_provider_from("[^]abc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[^]abc]");
	}

	#[test]
	fn test_escaped_character_begin() {
		let mut line = char_provider_from("[\\nabc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[\nabc]");
	}

	#[test]
	fn test_escaped_character_middle() {
		let mut line = char_provider_from("[a\\nbc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[a\nbc]");
	}

	#[test]
	fn test_escaped_character_end() {
		let mut line = char_provider_from("[abc\\n]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[abc\n]");
	}

	#[test]
	fn test_escaped_delimiter() {
		let mut line = char_provider_from("[a\\]bc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[a\\]");
		assert_eq!(line.current(), 'b');
	}

	#[test]
	fn test_posix_class() {
		let mut line = char_provider_from("[[:digit:]]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[[:digit:]]");
	}

	#[test]
	fn test_equivalence_class() {
		let mut line = char_provider_from("[[=a=]]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[[=a=]]");
	}

	#[test]
	fn test_collating_symbol() {
		let mut line = char_provider_from("[[.ch.]]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[[.ch.]]");
	}

	#[test]
	fn test_unterminated_class_error() {
		let mut line = char_provider_from("[abc"); // missing closing ]
		let lines = test_lines();
		let err = parse_character_class(&lines, &mut line, "unterminated");
		assert!(err.is_err());
	}

	#[test]
	fn test_unterminated_posix_class_error() {
		let mut line = char_provider_from("[[:digit:]");
		let lines = test_lines();
		let err = parse_character_class(&lines, &mut line, "unterminated");
		assert!(err.is_err());
	}

	#[test]
	fn test_unterminated_escape_error() {
		let mut line = char_provider_from("[abc\\"); // missing closing ]
		let lines = test_lines();
		let err = parse_character_class(&lines, &mut line, "unterminated");
		assert!(err.is_err());
	}

	#[test]
	fn test_malformed_posix_like_pattern_treated_as_literal() {
		let mut line = char_provider_from("[[x]yz]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, "unterminated").unwrap();
		assert_eq!(result, "[[x]");
	}

	// parse_regex
	#[test]
	fn test_simple_regex() {
		let (lines, mut line) = make_providers("/abc/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "abc");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_escaped_delimiter() {
		let (lines, mut line) = make_providers("/ab\\/c/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "ab/c");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_capture() {
		let (lines, mut line) = make_providers(r"/\(.\)/c/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, r"\(.\)");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_escape_sequence() {
		let (lines, mut line) = make_providers("/ab\\n/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "ab\n");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_basic_regex_quantifier() {
		let (lines, mut line) = make_providers("/a\\{2,3\\}/p");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "a\\{2,3\\}");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_basic_regex_with_unmatched_brace_quantifier() {
		let (lines, mut line) = make_providers("/a\\{2,3/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Unmatched \\{"));
	}

	#[test]
	fn test_basic_regex_with_invalid_content() {
		let (lines, mut line) = make_providers("/a\\{2d,3\\}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_quantifier() {
		let (lines, mut line) = make_providers("/a{2,3}/p");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Extended, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "a{2,3}");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_extended_regex_with_unmatched_brace_quantifier() {
		let (lines, mut line) = make_providers("/a{2,3/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Unmatched \\{"));
	}

	#[test]
	fn test_extended_regex_with_empty_quantifier() {
		let (lines, mut line) = make_providers("/a{}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_whitespace_quantifier() {
		let (lines, mut line) = make_providers("/a{}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_invalid_m() {
		let (lines, mut line) = make_providers("/a{2d,3}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_invalid_n() {
		let (lines, mut line) = make_providers("/a{2,-3}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_m_gt_n() {
		let (lines, mut line) = make_providers("/a{3,2}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended, "unterminated regular expression").unwrap().error.unwrap();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn errors_on_unterminated_regex() {
		let (lines, mut line) = make_providers("/unterminated");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap_err();
		assert!(err.to_string().contains("unterminated regular expression"));
	}

	#[test]
	fn errors_on_esc_at_re_eol() {
		let (lines, mut line) = make_providers("/foo\\");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap_err();
		assert!(err.to_string().contains("unterminated regular expression"));
	}

	#[test]
	fn backslash_delimiter_ends_the_regex_at_every_backslash() {
		// GNU's `\\a\d` addresses "a"; a backslash cannot escape this delimiter.
		let (lines, mut line) = make_providers("\\a\\\\");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "a");
		assert_eq!(line.current(), '\\');
	}

	#[test]
	fn test_regex_with_character_class() {
		let (lines, mut line) = make_providers("/[a-z]/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "[a-z]");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_bracket_delimiter() {
		let (lines, mut line) = make_providers("[abc[");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "abc");
		assert_eq!(line.current(), '[');
	}

	#[test]
	fn test_bracket_regex_with_bracket_delimiter() {
		let (lines, mut line) = make_providers("[a\\[0-9]bc[");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "a[0-9]bc");
		assert_eq!(line.current(), '[');
	}

	#[test]
	fn test_regex_with_escaped_bracket_in_character_class() {
		let (lines, mut line) = make_providers("/[a\\]z]/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "[a\\]z]");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_delimiter_inside_character_class() {
		let (lines, mut line) = make_providers("/[a/c]/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "[a/c]");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_escaped_paren_and_backslash() {
		let (lines, mut line) = make_providers("/\\(\\\\/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic, "unterminated regular expression").unwrap();
		assert_eq!(parsed.pattern, "\\(\\\\");
		assert_eq!(line.current(), '/');
	}

	// validate_quantifier_structure
	//BRE tests
	#[test]
	fn test_validate_quantifier_structure_bre_valid() {
		let mut line = ScriptCharProvider::new("{2,3\\}");
		validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap();
		assert_eq!(line.current(), '{'); // Line should be back on the opening brace
	}

	#[test]
	fn test_validate_quantifier_structure_bre_with_unmatched_brace() {
		let mut line = ScriptCharProvider::new("{2,3");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.to_string().contains("Unmatched \\{"));
	}

	#[test]
	fn test_validate_quantifier_structure_bre_with_empty_content() {
		let mut line = ScriptCharProvider::new("{\\}");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_bre_with_invalid_char() {
		let mut line = ScriptCharProvider::new("{2d,3\\}");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_bre_with_double_comma() {
		let mut line = ScriptCharProvider::new("{2,3,\\}");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	// ERE tests
	#[test]
	fn test_validate_quantifier_structure_ere_valid() {
		let mut line = ScriptCharProvider::new("{2,3}");
		validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap();
		assert_eq!(line.current(), '{'); // Line should be back on the opening brace
	}

	#[test]
	fn test_validate_quantifier_structure_ere_with_unmatched_brace() {
		let mut line = ScriptCharProvider::new("{2,3");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.to_string().contains("Unmatched \\{"));
	}

	#[test]
	fn test_validate_quantifier_structure_ere_with_empty_content() {
		let mut line = ScriptCharProvider::new("{}");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_ere_with_invalid_char() {
		let mut line = ScriptCharProvider::new("{2d,3}");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_ere_with_double_comma() {
		let mut line = ScriptCharProvider::new("{2,3,}");
		let err =
			validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	// validate_quantifier_numbers
	#[test]
	fn test_validate_quantifier_numbers_with_m() {
		let mut line = ScriptCharProvider::new("{2}");
		let result = validate_quantifier_numbers(&mut line).unwrap();
		assert_eq!(result, "2");
		assert_eq!(line.current(), '}');
	}

	#[test]
	fn test_validate_quantifier_numbers_with_single_comma() {
		let mut line = ScriptCharProvider::new("{,}");
		let result = validate_quantifier_numbers(&mut line).unwrap();
		assert_eq!(result, "0,");
		assert_eq!(line.current(), '}');
	}

	#[test]
	fn test_validate_quantifier_numbers_with_comma_n() {
		let mut line = ScriptCharProvider::new("{,3}");
		let result = validate_quantifier_numbers(&mut line).unwrap();
		assert_eq!(result, "0,3");
		assert_eq!(line.current(), '}');
	}

	#[test]
	fn test_validate_quantifier_numbers_valid() {
		let mut line = ScriptCharProvider::new("{2,3}");
		let result = validate_quantifier_numbers(&mut line).unwrap();
		assert_eq!(result, "2,3");
		assert_eq!(line.current(), '}');
	}

	#[test]
	fn test_validate_quantifier_numbers_with_m_too_big() {
		let mut line = ScriptCharProvider::new("{32768}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.to_string().contains("Regular expression too big"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_n_too_big() {
		let mut line = ScriptCharProvider::new("{2,32768}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.to_string().contains("Regular expression too big"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_m_gt_n() {
		let mut line = ScriptCharProvider::new("{3,2}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.to_string().contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_leading_comma_n_too_big() {
		// The {,n} form must bound n by RE_DUP_MAX just like {m,n}.
		let mut line = ScriptCharProvider::new("{,32768}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.to_string().contains("Regular expression too big"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_overflowing_m() {
		// A digit run too large for usize is reported as too big, not as
		// invalid content.
		let mut line = ScriptCharProvider::new("{99999999999999999999999}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.to_string().contains("Regular expression too big"));
	}

	// parse_transliteration
	#[test]
	fn test_simple_transliteration() {
		let (lines, mut line) = make_providers("/abc/");
		let parsed = parse_transliteration(&lines, &mut line).unwrap();
		assert_eq!(parsed, "abc");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_transliteration_with_escaped_delimiter() {
		let (lines, mut line) = make_providers("/ab\\/c/");
		let parsed = parse_transliteration(&lines, &mut line).unwrap();
		assert_eq!(parsed, "ab/c");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_transliteration_with_escaped_backslash() {
		let (lines, mut line) = make_providers("/ab\\\\c/");
		let parsed = parse_transliteration(&lines, &mut line).unwrap();
		assert_eq!(parsed, "ab\\c");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_transliteration_with_escape_sequence() {
		let (lines, mut line) = make_providers("/ab\\n/");
		let parsed = parse_transliteration(&lines, &mut line).unwrap();
		assert_eq!(parsed, "ab\n");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn errors_on_unterminated_transliteration() {
		let (lines, mut line) = make_providers("/unterminated");
		let err = parse_transliteration(&lines, &mut line).unwrap_err();
		assert!(
			err.to_string()
				.contains(ERR_UNTERMINATED_Y)
		);
	}

	#[test]
	fn errors_on_esc_at_tr_eol() {
		let (lines, mut line) = make_providers("/foo\\");
		let err = parse_transliteration(&lines, &mut line).unwrap_err();
		assert!(
			err.to_string()
				.contains(ERR_UNTERMINATED_Y)
		);
	}
}
}
pub mod error_handling {
// Parse delimited character sequences
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis

use std::{fmt, io, path::Path, rc::Rc};

use omp_vfs::BlockingFs;

use crate::host::strip_errno;
use crate::sed::{
	command::ProcessingContext, script_char_provider::ScriptCharProvider,
	script_line_provider::ScriptLineProvider,
};

/// Error reported while compiling or executing a sed program.
#[derive(Debug)]
pub struct SedError {
	code: i32,
	message: String,
}

impl SedError {
	/// Creates an error carrying sed's observable exit status.
	pub fn new(code: i32, message: impl ToString) -> Self {
		Self { code, message: message.to_string() }
	}

	/// Returns the exit status associated with this failure.
	pub const fn code(&self) -> i32 {
		self.code
	}
}

impl fmt::Display for SedError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(&self.message)
	}
}

impl std::error::Error for SedError {}

/// An I/O failure is GNU's panic status, 4.
impl From<io::Error> for SedError {
	fn from(error: io::Error) -> Self {
		Self::new(4, strip_errno(&error))
	}
}

impl From<std::str::Utf8Error> for SedError {
	fn from(error: std::str::Utf8Error) -> Self {
		Self::new(2, error)
	}
}

impl From<std::string::FromUtf8Error> for SedError {
	fn from(error: std::string::FromUtf8Error) -> Self {
		Self::new(2, error)
	}
}

impl From<std::num::ParseIntError> for SedError {
	fn from(error: std::num::ParseIntError) -> Self {
		Self::new(1, error)
	}
}

/// A match the engine gives up on is a serious run-time problem, GNU's status 4.
impl From<fancy_regex::Error> for SedError {
	fn from(error: fancy_regex::Error) -> Self {
		Self::new(4, error)
	}
}

/// Result type used throughout the sed compiler and processor.
pub type SedResult<T> = Result<T, SedError>;

/// Adds a lazily generated message to an I/O failure.
pub trait IoContext<T> {
	/// Maps an I/O error to sed's runtime error while preserving context.
	fn map_err_context(self, context: impl FnOnce() -> String) -> SedResult<T>;
}

impl<T> IoContext<T> for io::Result<T> {
	fn map_err_context(self, context: impl FnOnce() -> String) -> SedResult<T> {
		self.map_err(|error| SedError::new(4, format!("{}: {}", context(), strip_errno(&error))))
	}
}

/// Where a script piece came from, as GNU sed names it in compile diagnostics.
#[derive(Clone, Debug, PartialEq)]
pub enum ScriptOrigin {
	/// The Nth string expression; the script operand is #1.
	Expression(usize),
	/// A `-f` script file, as named on the command line, and a line in it.
	File(Rc<str>, usize),
}

impl Default for ScriptOrigin {
	fn default() -> Self {
		Self::Expression(1)
	}
}

impl ScriptOrigin {
	/// Renders GNU's `-e expression #N, char M` or `file F line L` prefix; `offset` is M.
	pub fn describe(&self, offset: usize) -> String {
		match self {
			Self::Expression(number) => format!("-e expression #{number}, char {offset}"),
			Self::File(name, line) => format!("file {name} line {line}"),
		}
	}
}

#[derive(Clone, Debug, Default)]
/// The location in a script where a command is defined.
pub struct ScriptLocation {
	/// GNU-style origin of the command.
	pub origin: ScriptOrigin,
	/// Bytes of the expression GNU had read at the command.
	pub offset: usize,
}

impl ScriptLocation {
	/// Constructs a location from the current script providers.
	pub fn at_position(lines: &ScriptLineProvider, line: &ScriptCharProvider) -> Self {
		Self { origin: lines.origin().clone(), offset: lines.char_offset(line, true) }
	}
}

/// Fails with a compile error found after reading the current character, in GNU's format.
pub fn compilation_error<T>(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	msg: impl ToString,
) -> SedResult<T> {
	located_compilation_error(lines, lines.char_offset(line, true), msg)
}

/// Fails with `msg` for a command at the end of its line, whose delimiter
/// would be the newline: GNU locates it past that newline
/// ([`ScriptLineProvider::newline_delimiter_offset`]).
pub fn newline_delimiter_error<T>(
	lines: &mut ScriptLineProvider,
	line: &ScriptCharProvider,
	msg: impl ToString,
) -> SedResult<T> {
	match lines.newline_delimiter_offset() {
		Some(offset) => located_compilation_error(lines, offset, msg),
		None => compilation_error(lines, line, msg),
	}
}

/// Fails with a compile error found before reading the current character, in GNU's format.
pub fn compilation_error_before<T>(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	msg: impl ToString,
) -> SedResult<T> {
	located_compilation_error(lines, lines.char_offset(line, false), msg)
}

/// Fails with a compile error found after reading the current character, or
/// the line's newline at its end, in GNU's format.
pub fn compilation_error_through_newline<T>(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	msg: impl ToString,
) -> SedResult<T> {
	let offset = if line.eol() { lines.line_end_offset() } else { lines.char_offset(line, true) };
	located_compilation_error(lines, offset, msg)
}

fn located_compilation_error<T>(lines: &ScriptLineProvider, offset: usize, msg: impl ToString) -> SedResult<T> {
	let location = lines.origin().describe(offset);
	Err(SedError::new(1, format!("{location}: {}", msg.to_string())))
}

/// Fails with a compile error at a command's recorded location, in GNU's format.
pub fn semantic_error<T>(location: &ScriptLocation, msg: impl ToString) -> SedResult<T> {
	Err(SedError::new(
		1,
		format!("{}: {}", location.origin.describe(location.offset), msg.to_string()),
	))
}

/// Fails with a script error GNU finds only at run time; it locates it at the
/// end of the last script piece.
pub fn script_runtime_error<T>(context: &ProcessingContext, msg: impl ToString) -> SedResult<T> {
	Err(SedError::new(1, format!("{}: {}", context.script_end, msg.to_string())))
}

/// GNU's message for an `s` replacement naming a group its regex lacks.
pub fn invalid_reference(group: usize) -> String {
	format!("invalid reference \\{group} on `s' command's RHS")
}

/// GNU's fatal error for a failed read of the input or `r`/`R` file `name`.
pub fn read_error(name: &Path, error: &io::Error) -> SedError {
	SedError::new(4, format!("read error on {}: {}", name.display(), strip_errno(error)))
}

/// Return `error`, from a failed open of `path` through `fs`, as the `EISDIR`
/// Unix gives when Windows refused the open because `path` is a directory:
/// `CreateFileW` opens no directory without `FILE_FLAG_BACKUP_SEMANTICS` and
/// fails with `ERROR_ACCESS_DENIED`. Unix fails a `write` open of any
/// directory with `EISDIR` before it checks permissions, and opens a
/// directory to read only when the caller may list it, so a read open reads
/// as `EISDIR` only when the directory opens as one. With it the caller takes
/// the directory branch it takes on Unix, as GNU sed does. A provider's
/// refusal keeps its meaning, as do other errors and every error on another
/// platform.
pub fn directory_open_error(fs: &BlockingFs, path: &Path, write: bool, error: io::Error) -> io::Error {
	let directory = || if write { fs.is_dir(path) } else { fs.open_dir(path, true).is_ok() };
	if cfg!(windows)
		&& error.kind() == io::ErrorKind::PermissionDenied
		&& fs.is_native_local(path)
		&& directory()
	{
		return io::Error::new(io::ErrorKind::IsADirectory, "Is a directory");
	}
	error
}
}
pub mod fast_io {
// Zero-copy line-based I/O
//
// Abstractions that allow file lines to be processed and output
// straight from an owned in-memory copy of the input file.  By
// coalescing output requests a single write can be issued for adjacent
// input lines, bypassing per-line copies into owned strings.
// Search for "main" to see a usage example.
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

#[cfg(not(unix))]
use std::marker::PhantomData;
use std::{
	cell::Cell,
	io::{self, BufRead, BufReader, BufWriter, Read, Write},
	path::{Path, PathBuf},
	str,
};

#[cfg(unix)]
use memchr::memchr;
use omp_vfs::BlockingFs;
use crate::host::Host;
use crate::sed::error_handling::{SedResult, directory_open_error, read_error};

// Define two cursors for iterating over lines:
// - SliceLineCursor over a file read whole into memory,
// - ReadLineCursor based on BufReader.

/// Cursor for zero-copy iteration over an in-memory file snapshot.
#[cfg(unix)]
pub struct SliceLineCursor<'a> {
	data:      &'a [u8], // Snapshot data
	pos:       usize,
	separator: u8,
}

#[cfg(unix)]
/// Represents the get_line return: one line plus whether it was the last.
pub struct NextSliceLine<'a> {
	pub content:   &'a [u8],
	pub full_span: &'a [u8],
}

#[cfg(unix)]
impl<'a> SliceLineCursor<'a> {
	fn new(data: &'a [u8], separator: u8) -> Self {
		Self { data, pos: 0, separator }
	}

	/// Return the next line, if available, or None.
	fn get_line(&mut self) -> io::Result<Option<NextSliceLine<'a>>> {
		if self.pos >= self.data.len() {
			return Ok(None);
		}

		let start = self.pos;

		let content_end = memchr(self.separator, &self.data[start..])
			.map_or(self.data.len(), |pos| start + pos);
		let end = content_end + usize::from(content_end < self.data.len());
		self.pos = end;
		Ok(Some(NextSliceLine {
			content: &self.data[start..content_end],
			full_span: &self.data[start..end],
		}))
	}

	/// Return true if the previously returned line was the last one.
	fn last_line(&mut self) -> io::Result<bool> {
		Ok(self.pos >= self.data.len())
	}
}

/// Streaming record reader with a reusable pattern buffer.
pub struct ReadLineCursor {
	reader:    BufReader<Box<dyn Read>>,
	buffer:    Vec<u8>,
	separator: u8,
}

impl ReadLineCursor {
	/// Construct from anything that implements `Read`.
	fn new(r: impl Read + 'static, separator: u8, unbuffered: bool) -> Self {
		let r: Box<dyn Read> = Box::new(r);
		// A one-byte capacity avoids read-ahead on pipes under -u.
		let reader = if unbuffered { BufReader::with_capacity(1, r) } else { BufReader::new(r) };
		Self { reader, buffer: Vec::new(), separator }
	}


	/// If a record is available, return it and whether it was terminated.
	/// The record is input held beside `beside` bytes sed holds already:
	/// past `limit` together the read fails ([`crate::held::TooLong`]), once
	/// `give_back` has had the chance to give back the spare capacity sed
	/// keeps beside it, returning what sed then holds, and the read has gone
	/// on within that room. The buffer a line is read into, kept from an
	/// earlier line ([`LineReader::recycle`]), keeps no more than the room
	/// the line has, before and after the read.
	fn get_line(
		&mut self,
		beside: usize,
		limit: usize,
		give_back: impl FnOnce() -> Option<usize>,
	) -> io::Result<Option<(Vec<u8>, bool)>> {
		self.buffer.clear();
		keep_room(&mut self.buffer, limit.saturating_sub(beside));
		let (reader, separator, line) = (&mut self.reader, self.separator, &mut self.buffer);
		let mut read = crate::held::read_until_beside(reader, separator, line, beside, limit);
		let mut beside = beside;
		if read.as_ref().is_err_and(crate::held::is_too_long)
			&& let Some(less) = give_back()
		{
			// The line read so far stays, and the read goes on.
			beside = less;
			read = crate::held::read_until_beside(reader, separator, line, beside, limit);
		}
		if read? == 0 {
			return Ok(None);
		}
		keep_room(&mut self.buffer, limit.saturating_sub(beside));
		let terminated = self.buffer.last() == Some(&self.separator);
		if terminated {
			self.buffer.pop();
		}
		Ok(Some((std::mem::take(&mut self.buffer), terminated)))
	}

	/// Return true if the previously returned line was the last one.
	fn last_line(&mut self) -> io::Result<bool> {
		// FIXME(rust-lang#86423): Replace with BufRead::has_data_left()
		// when/if method becomes stable.
		Ok(self.reader.fill_buf()?.is_empty())
	}
}

/// Gives back what `buffer`, whose bytes fit `room`, keeps past `room`: a
/// buffer kept from an earlier line holds no more than the room the next
/// line has.
fn keep_room(buffer: &mut Vec<u8>, room: usize) {
	if buffer.capacity() > room {
		buffer.shrink_to(room);
	}
}

/// A chunk of data that is input and can be output, often very efficiently
#[derive(Debug, PartialEq, Eq)]
pub struct IOChunk<'a> {
	utf8_valid: Cell<Option<bool>>,
	content:       IOChunkContent<'a>,
}

impl<'a> IOChunk<'a> {
	/// The bytes this chunk holds of its own, by the memory its buffer keeps
	/// (its capacity): none for a record served from an input file held whole
	/// ([`ProcessingContext::input_held`] counts it).
	///
	/// [`ProcessingContext::input_held`]: crate::sed::command::ProcessingContext::input_held
	pub fn held_len(&self) -> usize {
		match &self.content {
			IOChunkContent::Owned { content, .. } => content.capacity(),
			#[cfg(unix)]
			IOChunkContent::SliceInput { .. } => 0,
		}
	}

	/// Gives back the spare capacity of the chunk's own buffer.
	pub fn shrink_to_fit(&mut self) {
		match &mut self.content {
			IOChunkContent::Owned { content, .. } => content.shrink_to_fit(),
			#[cfg(unix)]
			IOChunkContent::SliceInput { .. } => {},
		}
	}

	/// Construct an IOChunk from the given content
	fn from_content(content: IOChunkContent<'a>) -> Self {
		Self { utf8_valid: Cell::new(None), content }
	}

	/// Clear the object's contents, converting it into Owned if needed.
	pub fn clear(&mut self) {
		self.utf8_valid.set(Some(true));
		match &mut self.content {
			IOChunkContent::Owned { content, terminated, .. } => {
				content.clear();
				*terminated = false;
			},
			#[cfg(unix)]
			_ => {
				self.content = IOChunkContent::new_owned(Vec::new(), false);
			},
		}
	}

	/// Return true if the content is empty.
	pub fn is_empty(&self) -> bool {
		self.content.len() == 0
	}

	/// Return true if the content was followed by a record separator.
	pub fn is_terminated(&self) -> bool {
		match &self.content {
			IOChunkContent::Owned { terminated, .. } => *terminated,
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, full_span } => content.len() < full_span.len(),
		}
	}

	#[cfg(test)]
	/// Create an Owned newline-terminated IOChunk from a string.
	pub fn new_from_str(s: &str) -> Self {
		Self { content: IOChunkContent::new_owned(s.as_bytes().to_vec(), true), utf8_valid: Cell::new(Some(true)) }
	}

	/// Replace the pattern space, reusing an owned buffer when possible.
	pub fn copy_bytes(&mut self, bytes: &[u8], terminated: bool) {
		self.utf8_valid.set(None);
		match &mut self.content {
			IOChunkContent::Owned { content, terminated: old_terminated, .. } => {
				content.clear();
				content.extend_from_slice(bytes);
				*old_terminated = terminated;
			},
			#[cfg(unix)]
			IOChunkContent::SliceInput { .. } => {
				self.content = IOChunkContent::new_owned(bytes.to_vec(), terminated);
			},
		}
	}

	/// Replace the pattern space with raw bytes.
	pub fn set_bytes(&mut self, content: Vec<u8>, terminated: bool) {
		self.utf8_valid.set(None);
		self.content = IOChunkContent::new_owned(content, terminated);
	}

	/// Borrow UTF-8 text only if the original bytes are valid.
	pub fn as_str(&self) -> Option<&str> {
		let bytes = self.as_bytes();
		match self.utf8_valid.get() {
			// SAFETY: the cache is set only after validation (or for known-valid
			// data), and every mutation invalidates it before changing bytes.
			Some(true) => Some(unsafe { str::from_utf8_unchecked(bytes) }),
			Some(false) => None,
			None => {
				let text = str::from_utf8(bytes).ok();
				self.utf8_valid.set(Some(text.is_some()));
				text
			},
		}
	}

	/// Return the raw byte content.
	pub fn as_bytes(&self) -> &[u8] {
		match &self.content {
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, .. } => content,
			IOChunkContent::Owned { content, .. } => content,
		}
	}

	/// Convert a borrowed snapshot line to owned bytes on the first mutation.
	pub fn fields_mut(&mut self) -> (&mut Vec<u8>, &mut bool) {
		#[cfg(unix)]
		if let IOChunkContent::SliceInput { content, full_span } = &self.content {
			self.content = IOChunkContent::new_owned(content.to_vec(), content.len() < full_span.len());
		}
		self.utf8_valid.set(None);
		match &mut self.content {
			IOChunkContent::Owned { content, terminated, .. } => (content, terminated),
			#[cfg(unix)]
			_ => unreachable!("pattern space is owned after conversion"),
		}
	}
}

/// Data to be written to a file. It can come from an in-memory input
/// snapshot, in which case it is tracked to allow coalescing
/// and bypassing BufWriter, or it can be other data from the process's
/// memory space.
#[derive(Debug, PartialEq, Eq)]
enum IOChunkContent<'a> {
	#[cfg(unix)]
	SliceInput {
		content:   &'a [u8], // Record without its separator
		full_span: &'a [u8], // Record with its original separator, if any
	},
	Owned {
		content:    Vec<u8>, // Record without its separator
		terminated: bool,
		#[cfg(not(unix))]
		_phantom:    PhantomData<&'a ()>, // Silence E0392 warning
	},
}

impl IOChunkContent<'_> {
	/// Construct a new Owned chunk.
	pub fn new_owned(content: Vec<u8>, terminated: bool) -> Self {
		#[cfg(unix)]
		return IOChunkContent::Owned { content, terminated };

		#[cfg(not(unix))]
		return IOChunkContent::Owned {
			content,
			terminated,
			// Avoid E0063 missing _phantom initialization errors
			_phantom: std::marker::PhantomData,
		};
	}

	/// Return the content's length in bytes.
	pub fn len(&self) -> usize {
		match self {
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, .. } => content.len(),

			IOChunkContent::Owned { content, .. } => content.len(),
		}
	}
}

// upstream's FastCopy (raw-fd metadata
// driving write(2)/copy_file_range(2) output fast paths) is removed, because
// the output writer is a plain `Write` handle without a file descriptor.

/// Unified reader: regular host files are read whole into memory and served
/// zero-copy; everything else streams through a buffered reader.
pub enum LineReader<'a> {
	#[cfg(unix)]
	SliceInput {
		_data:  Vec<u8>, // Owns the bytes `cursor` borrows
		cursor: SliceLineCursor<'a>,
	},
	ReadInput(ReadLineCursor),
	/// A regular file to be read whole, open but not read yet: it holds
	/// nothing until sed reaches it ([`LineReader::reach`]).
	#[cfg(unix)]
	Unread {
		file:      omp_vfs::File,
		separator: u8,
		size:      u64, // The file's size when it was opened
	},
	#[cfg(not(unix))]
	_Phantom(std::marker::PhantomData<&'a ()>),
}

/// Stream an open input using the specified record separator.
fn line_reader_read_input(file: impl Read + 'static, separator: u8, unbuffered: bool) -> LineReader<'static> {
	LineReader::ReadInput(ReadLineCursor::new(file, separator, unbuffered))
}

/// Return a LineReader for the regular file `file` that holds nothing yet,
/// to be read when sed reaches it ([`LineReader::reach`]). A file that
/// reports no size, as a file in /proc does, is read here up to its first
/// byte: with none it is empty, read whole with no bytes (so known to hold
/// no line), else it streams from that byte.
#[cfg(unix)]
fn line_reader_unread(mut file: omp_vfs::File, separator: u8) -> io::Result<LineReader<'static>> {
	let size = file.metadata()?.len();
	if size != 0 {
		return Ok(LineReader::Unread { file, separator, size });
	}
	let mut first = [0; 1];
	match file.read_exact(&mut first) {
		Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
			line_reader_slice_input(io::empty(), separator, 0)
		},
		Err(e) => Err(e),
		Ok(()) => Ok(line_reader_read_input(io::Cursor::new(first).chain(file), separator, false)),
	}
}

/// Read `file`, a regular file of `size` bytes left unread when it was
/// opened ([`line_reader_unread`]), now that sed reaches it: whole if it
/// fits `room`, the room sed has left then; else, or should it have grown
/// past the room since, it streams.
#[cfg(unix)]
fn line_reader_reach(
	mut file: omp_vfs::File,
	separator: u8,
	size: u64,
	room: usize,
) -> io::Result<LineReader<'static>> {
	if size <= room as u64 {
		match line_reader_slice_input(&mut file, separator, room) {
			Err(e) if crate::held::is_too_long(&e) => {},
			read => return read,
		}
		io::Seek::seek(&mut file, io::SeekFrom::Start(0))?;
	}
	Ok(line_reader_read_input(file, separator, false))
}

/// Return a LineReader that serves all of `file`, read into memory up front
/// (input held: past `limit` the read fails). The bytes keep no spare
/// capacity: the read reserves room ahead of what it reads, and what sed
/// counts for the file is what it keeps ([`LineReader::held`]).
#[cfg(unix)]
fn line_reader_slice_input(
	mut file: impl Read,
	separator: u8,
	limit: usize,
) -> io::Result<LineReader<'static>> {
	let mut data = Vec::new();
	crate::held::read_to_end(&mut file, &mut data, limit)?;
	data.shrink_to_fit();
	// SAFETY: the heap buffer of `data` is never mutated or reallocated from
	// here on, and it lives in the same variant as the cursor borrowing it.
	let slice: &'static [u8] = unsafe { std::slice::from_raw_parts(data.as_ptr(), data.len()) };
	Ok(LineReader::SliceInput { _data: data, cursor: SliceLineCursor::new(slice, separator) })
}

/// The operand `-` when it names a file. GNU sed reads the standard input
/// for an operand `-` only when it does not edit in place (`open_next_file`),
/// so under -i `-` is a file in the working directory. [`input_operand`]
/// puts this path in the place of such an operand. It is spelled `-`, so
/// messages, `F` and the edited file still name `-`; [`reads_stdin`] tells
/// it from the standard input by its address.
static DASH_FILE: std::sync::LazyLock<PathBuf> = std::sync::LazyLock::new(|| PathBuf::from("-"));

/// The input operand `path` as the run opens it: under -i (`in_place`) an
/// operand `-` names a file ([`DASH_FILE`]).
pub fn input_operand(path: &PathBuf, in_place: bool) -> &PathBuf {
	if in_place && path.as_os_str() == "-" { &DASH_FILE } else { path }
}

/// Whether the input operand `path` is the standard input: `-`, unless it
/// names a file ([`input_operand`]).
pub fn reads_stdin(path: &PathBuf) -> bool {
	path.as_os_str() == "-" && !std::ptr::eq(path, &*DASH_FILE)
}

impl<'a> LineReader<'a> {
	/// Open the specified file for line input; under -u (`unbuffered`) the
	/// standard input and non-regular files are read without read-ahead, so
	/// input past the last line read stays unread for the next reader.
	// Use "-" to read from the standard input.
	pub fn open_with_host(path: &PathBuf, host: &Host, separator: u8, unbuffered: bool) -> io::Result<Self> {
		if reads_stdin(path) {
			return Ok(line_reader_read_input(host.stdin.file().clone(), separator, unbuffered));
		}

		// input file operands resolve
		// against the shell working directory.
		let resolved = host.resolve(path);
		let file =
			host.fs().open(&resolved).map_err(|e| directory_open_error(host.fs(), &resolved, false, e))?;
		if file.metadata().is_ok_and(|meta| meta.is_dir()) {
			return Err(io::Error::new(io::ErrorKind::IsADirectory, "Is a directory"));
		}
		let regular = file.metadata().is_ok_and(|meta| meta.is_file());

		// A regular file is read whole only up to a quarter of the input sed
		// may hold: a file held whole counts against the limit with the
		// spaces (`ProcessingContext::input_held`), and a quarter leaves the
		// spaces the rest. A larger one streams.
		#[cfg(unix)]
		let limit = host.input_limit();
		#[cfg(unix)]
		if file.is_native()
			&& file
				.metadata()
				.is_ok_and(|meta| meta.is_file() && meta.len() > (limit / 4) as u64)
		{
			return Ok(line_reader_read_input(file, separator, unbuffered));
		}
		// A file to be read whole is not read here: it waits, open, until sed
		// reaches it, and is read then within the room sed has left
		// ([`LineReader::reach`]), so a regular file opened ahead holds none
		// of its input. A file that streams keeps its read buffer only (8 KiB,
		// 1 byte with `-u`). A file that reports no size, as a file in /proc
		// does, is read here up to its first byte only: with none it is
		// empty, else it streams.
		#[cfg(unix)]
		let line_reader_slice_input = line_reader_unread;
		// Regular host files are read whole, never memory-mapped: sed runs in
		// the host process, where truncating a mapped file under it raises
		// SIGBUS and kills the host. Provider files and non-regular host files
		// (pipes, process substitution) stream. Under -u a regular file is
		// still read whole: a file opened by name has its own offset, so no
		// other reader loses input to the read-ahead.
		#[cfg(unix)]
		if regular && file.is_native() {
			return line_reader_slice_input(file, separator);
		}

		Ok(line_reader_read_input(file, separator, unbuffered && !regular))
	}

	/// Opens a file directly for unit tests.
	#[cfg(test)]
	pub fn open(path: &PathBuf) -> io::Result<Self> {
		let (host, _) = Host::for_test("sed", "", ".");
		let mut reader = Self::open_with_host(path, &host, b'\n', false)?;
		// Read whole here, as sed reads a file it reaches.
		reader.reach(host.input_limit())?;
		Ok(reader)
	}

	/// Open the specified file to read as a stream.
	#[cfg(test)]
	pub fn open_stream(path: &PathBuf) -> io::Result<Self> {
		let file = std::fs::File::open(path)?;
		Ok(line_reader_read_input(file, b'\n', false))
	}

	/// The bytes of the input held whole in memory (a regular file read up
	/// front), by the memory they keep; 0 for a stream, and for a file not
	/// read yet.
	pub fn held(&self) -> usize {
		match self {
			#[cfg(unix)]
			LineReader::SliceInput { _data: data, .. } => data.capacity(),
			LineReader::ReadInput(_) => 0,
			#[cfg(unix)]
			LineReader::Unread { .. } => 0,
			#[cfg(not(unix))]
			LineReader::_Phantom(_) => 0,
		}
	}

	/// Read a file left unread when it was opened, now that sed reaches it:
	/// whole if it fits `room`, the room sed has left beside what it holds;
	/// else it streams. Any other input is left as it is.
	pub fn reach(&mut self, room: usize) -> io::Result<()> {
		#[cfg(unix)]
		if let LineReader::Unread { separator, .. } = *self {
			// Empty until the read below gives the reader.
			let cursor = SliceLineCursor::new(&[], separator);
			let unread = std::mem::replace(self, LineReader::SliceInput { _data: Vec::new(), cursor });
			if let LineReader::Unread { file, separator, size } = unread {
				*self = line_reader_reach(file, separator, size, room)?;
			}
		}
		#[cfg(not(unix))]
		let _ = room;
		Ok(())
	}

	/// Return the next line, if available.
	#[cfg(test)]
	pub fn get_line(&mut self) -> io::Result<Option<IOChunk<'a>>> {
		self.get_line_beside(0, usize::MAX)
	}

	/// Return the next line, if available: a line read from a stream is held
	/// beside `beside` bytes sed holds already, and past `limit` together the
	/// read fails ([`crate::held::TooLong`]).
	#[cfg(test)]
	pub fn get_line_beside(
		&mut self,
		beside: usize,
		limit: usize,
	) -> io::Result<Option<IOChunk<'a>>> {
		self.get_line_giving_back(beside, limit, || None)
	}

	/// [`Self::get_line_beside`], where a line from a stream that passes the
	/// limit beside `beside` first asks `give_back` for room: once sed has
	/// given back the spare capacity it keeps, `give_back` returns what sed
	/// then holds, and the read goes on within that room.
	pub fn get_line_giving_back(
		&mut self,
		beside: usize,
		limit: usize,
		give_back: impl FnOnce() -> Option<usize>,
	) -> io::Result<Option<IOChunk<'a>>> {
		match self {
			#[cfg(unix)]
			LineReader::SliceInput { cursor, .. } => {
				if let Some(NextSliceLine { content, full_span }) = cursor.get_line()? {
					let chunk = IOChunk::from_content(IOChunkContent::SliceInput { content, full_span });

					Ok(Some(chunk))
				} else {
					Ok(None)
				}
			},

			#[cfg(unix)]
			LineReader::Unread { .. } => {
				// Not read yet: read now, within the room beside `beside`.
				self.reach(limit.saturating_sub(beside))?;
				self.get_line_giving_back(beside, limit, give_back)
			},

			LineReader::ReadInput(cursor) => {
				if let Some((line, terminated)) = cursor.get_line(beside, limit, give_back)? {
					let chunk = IOChunk::from_content(IOChunkContent::new_owned(line, terminated));
					Ok(Some(chunk))
				} else {
					Ok(None)
				}
			},

			#[cfg(not(unix))]
			LineReader::_Phantom(_) => unreachable!("_Phantom should never be constructed"),
		}
	}

	/// Return the number of unread bytes fetched by a streaming input.
	pub fn unread_bytes(&self) -> usize {
		match self {
			Self::ReadInput(cursor) => cursor.reader.buffer().len(),
			_ => 0,
		}
	}

	/// Recover the last owned pattern as the buffer for the next input line.
	pub fn recycle(&mut self, chunk: IOChunk<'a>) {
		if let Self::ReadInput(cursor) = self {
			match chunk.content {
				IOChunkContent::Owned { content, .. } => cursor.buffer = content,
				#[cfg(unix)]
				IOChunkContent::SliceInput { .. } => unreachable!("streaming chunks are always owned"),
			}
		}
	}

	/// Return true if the previously returned line was the last one.
	pub fn last_line(&mut self) -> io::Result<bool> {
		match self {
			#[cfg(unix)]
			LineReader::SliceInput { cursor, .. } => cursor.last_line(),

			LineReader::ReadInput(cursor) => cursor.last_line(),

			// Not read yet, and its size is not 0: no line was read, and one is
			// left.
			#[cfg(unix)]
			LineReader::Unread { .. } => Ok(false),

			#[cfg(not(unix))]
			LineReader::_Phantom(_) => unreachable!("_Phantom should never be constructed"),
		}
	}
}

// output goes to plain `Write` handles
// (the context stdout has no raw fd), so upstream's `Write + AsRawFd` bound
// is reduced to `Write` on every platform.
pub trait OutputWrite: Write {}
impl<T: Write> OutputWrite for T {}

/// A pending output span of contiguous lines from an input snapshot.
#[cfg(unix)]
#[derive(Clone)]
struct SliceOutput {
	out_ptr: *const u8, // Start of the output data chunk
	len:     usize,     // Output data chunk size
}

/// Abstraction for outputting data, potentially from an input snapshot.
/// Adjacent snapshot lines are coalesced and written with a single
/// write of the original bytes.
/// All other output is buffered and writen via BufWriter.
pub struct OutputBuffer {
	out:               BufWriter<Box<dyn OutputWrite + 'static>>, // Where to write
	line_buffered:     bool, // Flush completed lines for non-file stdout
	#[cfg(unix)]
	max_pending_write: usize,                        /* Max bytes to keep before
	                                                               * flushing */
	#[cfg(unix)]
	slice_chunk:       Option<SliceOutput>, // Chunk to write
	separator:         u8,
	// Defer a missing terminator until the next output record.
	pending_separator: bool,
	#[cfg(test)]
	low_level_flushes: usize, // Number of system call flushes
}

/// Threshold above which a coalesced snapshot flush counts as a low-level flush
/// in tests (formerly the direct-write threshold of the removed fd path).
#[cfg(all(unix, test))]
const MIN_DIRECT_WRITE: usize = 4 * 1024;

/// Maximum size of a pending write buffer for non-files (likely pipes)
// Once more than the specified bytes accumulate, issue a write.
// This is set to the common size of Linux pipe buffer to maximize
// throughput and liveness across the pipeline.
#[cfg(unix)]
const MAX_PENDING_WRITE_NON_FILE: usize = 64 * 1024;

impl OutputBuffer {
	/// Create buffered output with the invocation's record separator.
	pub fn new(w: Box<dyn OutputWrite + 'static>, line_buffered: bool, separator: u8) -> Self {
		Self {
			out: BufWriter::new(w),
			line_buffered,
			#[cfg(unix)]
			max_pending_write: if line_buffered { MAX_PENDING_WRITE_NON_FILE } else { usize::MAX },
			#[cfg(unix)]
			slice_chunk: None,
			separator,
			pending_separator: false,
			#[cfg(test)]
			low_level_flushes: 0,
		}
	}

	#[cfg(test)]
	/// Schedule script text for output.
	pub fn write_str(&mut self, s: impl AsRef<str>) -> io::Result<()> {
		self.write_bytes(s.as_ref().as_bytes())
	}

	/// Schedule bytes for output without converting or taking ownership of them.
	pub fn write_bytes(&mut self, bytes: &[u8]) -> io::Result<()> {
		if let Some(content) = bytes.strip_suffix(&[self.separator]) {
			self.write_owned_content(content, true)
		} else {
			self.write_owned_content(bytes, false)
		}
	}

	/// Write the parsed text of `i` or `c`, replacing its final script newline.
	pub(super) fn write_script_text(&mut self, text: &str) -> io::Result<()> {
		match text.strip_suffix('\n') {
			Some(content) => self.write_owned_content(content.as_bytes(), true),
			None => self.write_owned_content(text.as_bytes(), false),
		}
	}

	/// Write the current input record number and the output separator.
	pub(super) fn write_line_number(&mut self, number: usize) -> io::Result<()> {
		#[cfg(unix)]
		self.flush_slice(WriteRange::Complete)?;
		self.flush_pending_separator()?;
		write!(self.out, "{number}")?;
		self.out.write_all(&[self.separator])?;
		self.flush_completed_line()
	}

	/// Write record content, preserving whether it originally had a terminator.
	pub(super) fn write_owned_content(&mut self, content: &[u8], terminated: bool) -> io::Result<()> {
		if content.is_empty() && !terminated {
			return Ok(());
		}
		#[cfg(unix)]
		self.flush_slice(WriteRange::Complete)?;
		if self.pending_separator {
			self.out.write_all(&[self.separator])?;
			self.flush_completed_line()?;
		}
		self.out.write_all(content)?;
		if terminated {
			self.out.write_all(&[self.separator])?;
			self.flush_completed_line()?;
		}
		self.pending_separator = !terminated;
		Ok(())
	}

	/// Copy the file the script calls `name`, opened through `fs` at `path`, to
	/// the output. A file that can't be opened counts as empty (POSIX); a
	/// directory or a failed read is GNU's fatal `read error`. A separator the
	/// output lacks stays pending: GNU sed writes it before the text that `r`
	/// queued, but not before `0r`'s file. The file is copied in a chunk
	/// ([`read_buffer`](crate::sed::command::read_buffer)) held beside the
	/// `beside` bytes sed holds already: past `limit` together the copy is a
	/// `read error` with the limit's text, before the file is read.
	pub fn copy_file(
		&mut self,
		fs: &BlockingFs,
		path: &Path,
		name: &Path,
		beside: usize,
		limit: usize,
	) -> SedResult<()> {
		// Flush snapshot writes, if any.
		#[cfg(unix)]
		{
			self.flush_slice(WriteRange::Complete)?;
		}

		let mut file = match fs.open(path).map_err(|e| directory_open_error(fs, path, false, e)) {
			Ok(file) if file.metadata().is_ok_and(|meta| meta.is_dir()) => {
				return Err(read_error(name, &io::Error::new(io::ErrorKind::IsADirectory, "Is a directory")));
			},
			Ok(file) => file,
			Err(e) if e.kind() == io::ErrorKind::IsADirectory => return Err(read_error(name, &e)),
			Err(_) => return Ok(()),
		};

		let chunk = crate::sed::command::read_buffer(limit);
		crate::held::check_limit(beside.saturating_add(chunk), limit)
			.map_err(|e| read_error(name, &e.into()))?;
		let mut buf = vec![0; chunk];
		loop {
			let len = match file.read(&mut buf) {
				Ok(0) => break,
				Ok(len) => len,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(e) => return Err(read_error(name, &e)),
			};
			self.out.write_all(&buf[..len])?;
			if self.line_buffered && (buf[..len].contains(&self.separator) || buf[..len].contains(&b'\n')) {
				self.flush_completed_line()?;
			}
		}
		Ok(())
	}

	/// Write raw output without adding or deferring a separator for it.
	pub fn write_raw(&mut self, bytes: &[u8]) -> io::Result<()> {
		if bytes.is_empty() {
			return Ok(());
		}
		self.flush_pending_separator()?;
		#[cfg(unix)]
		self.flush_slice(WriteRange::Complete)?;
		self.out.write_all(bytes)?;
		if bytes.contains(&self.separator) || bytes.contains(&b'\n') {
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Write `bytes` as they are, leaving the separator the output lacks
	/// pending: a `w /dev/stdout` file writes into sed's output stream with a
	/// missing separator of its own, as GNU sed's does.
	pub(super) fn write_unpaired(&mut self, bytes: &[u8]) -> io::Result<()> {
		#[cfg(unix)]
		self.flush_slice(WriteRange::Complete)?;
		self.out.write_all(bytes)?;
		if bytes.contains(&self.separator) || bytes.contains(&b'\n') {
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Flush output through a completed line when writing to a non-file stdout.
	fn flush_completed_line(&mut self) -> io::Result<()> {
		if self.line_buffered {
			#[cfg(test)]
			{
				self.low_level_flushes += 1;
			}
			self.out.flush()?;
		}
		Ok(())
	}
}

/// Implementation of the std::io::Write trait
impl Write for OutputBuffer {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		self.write_bytes(buf)?;
		Ok(buf.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		self.flush()
	}
}

#[cfg(unix)]
#[derive(Debug, PartialEq)]
enum WriteRange {
	Complete, // Write all specified data.
	Blocks,   // Finish write on a block boundary (to help alignment).
	None,     // No writing is needed.
}

#[cfg(unix)]
impl OutputBuffer {
	/// Schedule the specified output chunk for eventual output
	pub fn write_chunk(&mut self, new_chunk: &IOChunk) -> io::Result<()> {
		if let IOChunkContent::Owned { content, terminated, .. } = &new_chunk.content {
			return self.write_owned_content(content, *terminated);
		}
		if new_chunk.is_empty() && !new_chunk.is_terminated() {
			return Ok(());
		}

		if self.pending_separator {
			self.flush_slice(WriteRange::Complete)?;
			self.out.write_all(&[self.separator])?;
			self.pending_separator = false;
			self.flush_completed_line()?;
		}

		match &new_chunk.content {
			IOChunkContent::SliceInput { full_span, .. } => {
				let new_ptr = full_span.as_ptr();
				let new_len = full_span.len();

				// Set whether a flush is needed and whether the
				// slice_chunk needs to be reset to the new input.
				// This avoids calling slice_chunk (which borrows self)
				// when old_chunk is already borrowed.
				let (flush_action, reset) = if let Some(old_chunk) = self.slice_chunk.as_mut() {
					// Coalesce if adjacent.
					if unsafe { old_chunk.out_ptr.add(old_chunk.len) } == new_ptr {
						// Coalesce.
						old_chunk.len += new_len;
						if old_chunk.len > self.max_pending_write {
							// Too much data; flush some full blocks.
							(WriteRange::Blocks, false)
						} else {
							(WriteRange::None, false)
						}
					} else {
						// Not contiguous
						(WriteRange::Complete, true)
					}
				} else {
					// No chunk yet; start a new one.
					(WriteRange::None, true)
				};

				if flush_action != WriteRange::None {
					self.flush_slice(flush_action)?;
				}
				if reset {
					self.slice_chunk = Some(SliceOutput { out_ptr: new_ptr, len: new_len });
				}
				self.pending_separator = !new_chunk.is_terminated();
			},

			IOChunkContent::Owned { .. } => unreachable!("owned content handled above"),
		}

		if self.line_buffered && new_chunk.is_terminated() {
			// Snapshot output reaches the BufWriter only here; file-backed
			// output is block-buffered, so this cannot affect its fast path.
			self.flush_slice(WriteRange::Complete)?;
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Flush any pending snapshot data.
	// the raw-fd write(2) and
	// copy_file_range(2) fast paths are removed; the coalesced snapshot span is
	// written through the buffered writer. `cover` block alignment is thus
	// irrelevant and every flush writes the complete pending span.
	#[cfg(unix)]
	fn flush_slice(&mut self, _cover: WriteRange) -> io::Result<()> {
		if let Some(chunk) = self.slice_chunk.take() {
			#[cfg(test)]
			if chunk.len >= MIN_DIRECT_WRITE {
				self.low_level_flushes += 1;
			}
			let slice = unsafe { std::slice::from_raw_parts(chunk.out_ptr, chunk.len) };
			self.out.write_all(slice)?;
		}
		Ok(())
	}

	/// Write a deferred newline if the last output didn't end with one.
	pub fn flush_pending_separator(&mut self) -> io::Result<()> {
		if self.pending_separator {
			self.flush_slice(WriteRange::Complete)?;
			self.out.write_all(&[self.separator])?;
			self.pending_separator = false;
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Flush everything: pending snapshot and buffered data.
	pub fn flush(&mut self) -> io::Result<()> {
		self.flush_slice(WriteRange::Complete)?; // flush snapshot if any
		self.out.flush() // then flush buffered data
	}
}

#[cfg(not(unix))]
impl OutputBuffer {
	/// Schedule the specified output chunk for eventual output
	pub fn write_chunk(&mut self, chunk: &IOChunk) -> io::Result<()> {
		self.write_owned_content(chunk.as_bytes(), chunk.is_terminated())
	}

	/// Write a deferred newline if the last output didn't end with one.
	pub fn flush_pending_separator(&mut self) -> io::Result<()> {
		if self.pending_separator {
			self.out.write_all(&[self.separator])?;
			self.pending_separator = false;
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Flush everything: pending snapshot and buffered data.
	pub fn flush(&mut self) -> io::Result<()> {
		self.out.flush() // then flush buffered data
	}
}

#[cfg(test)]
mod tests {
	use std::fs::File;
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	use std::io::{self, Write};
	use std::{
		fs,
		io::{Seek, SeekFrom},
	};

	use tempfile::{NamedTempFile, tempfile};

	use super::*;

	/// Helper: produce a 4k-byte Vec of `'.'`s ending in `'\n'`.
	#[cfg(unix)]
	fn make_dot_line_4k() -> Vec<u8> {
		let mut buf = Vec::with_capacity(4096);
		buf.extend(std::iter::repeat_n(b'.', 4095));
		buf.push(b'\n');
		buf
	}

	#[cfg(unix)]
	pub fn new_content_slice_input<'a>(content: &'a [u8], full_span: &'a [u8]) -> IOChunkContent<'a> {
		IOChunkContent::SliceInput { content, full_span }
	}

	#[test]
	fn test_owned_line_output() -> io::Result<()> {
		let tmp = NamedTempFile::new()?;
		{
			let file = tmp.reopen()?;
			let mut out = OutputBuffer::new(Box::new(file), false, b'\n');
			out.write_str("foo\n")?;
			out.write_str("bar\n")?;
			out.flush()?;
			assert_eq!(out.low_level_flushes, 0);
		} // File closes here as it leaves the scope

		let contents = fs::read(tmp.path())?;
		assert_eq!(contents.as_slice(), b"foo\nbar\n");
		Ok(())
	}

	#[test]
	#[cfg(unix)]
	fn test_slice_line_output_single() -> io::Result<()> {
		use std::{fs, io::Write};

		use tempfile::NamedTempFile;

		// Prepare the input buffer: two lines in one contiguous snapshot
		let slice_data = b"line one\nline two\n";

		// Write that into a temp file
		let mut input = NamedTempFile::new()?;
		input.write_all(slice_data)?;
		input.flush()?;
		let input_path = input.path().to_path_buf();

		// Open the reader on that file
		let mut reader = LineReader::open(&input_path)?;

		// Prepare an output temp file and wrap it in our OutputBuffer
		let output = NamedTempFile::new()?;
		let output_path = output.path().to_path_buf();
		let out_file = std::fs::File::create(&output_path)?;
		let mut out = OutputBuffer::new(Box::new(Box::new(out_file)), false, b'\n');

		// Drain reader → writer
		while let Some(chunk) = reader.get_line()? {
			out.write_chunk(&chunk)?;
		}
		out.flush()?;

		assert_eq!(out.low_level_flushes, 0);

		let written = fs::read(&output_path)?;
		assert_eq!(written.as_slice(), slice_data);

		Ok(())
	}

	#[test]
	#[cfg(unix)]
	fn test_mixed_output_order_preserved() -> io::Result<()> {
		use std::{fs, fs::File, io::Write};

		use tempfile::NamedTempFile;

		// Prepare an input file containing two lines: "zero\none\n"
		let data = b"zero\none\n";
		let mut input = NamedTempFile::new()?;
		input.write_all(data)?;
		input.flush()?;
		let input_path = input.path().to_path_buf();
		let mut reader = LineReader::open(&input_path)?;

		// Prepare an empty output file
		let output = NamedTempFile::new()?;
		let output_path = output.path().to_path_buf();
		let out_file = File::create(&output_path)?;
		let mut out = OutputBuffer::new(Box::new(out_file), false, b'\n');

		// Read the first snapshot line ("zero\n") and write it
		if let Some(chunk) = reader.get_line()? {
			out.write_chunk(&chunk)?;
		}

		// Write an owned line ("middle\n")
		out.write_str("middle\n")?;

		// Read the second snapshot line ("one\n") and write it
		if let Some(chunk) = reader.get_line()? {
			out.write_chunk(&chunk)?;
		}

		out.flush()?;

		// Since all writes are small (<4K), we expect zero zero copy syscalls
		assert_eq!(out.low_level_flushes, 0);

		// Read both files back and compare
		let expected = {
			let mut v = Vec::new();
			v.extend_from_slice(b"zero\n");
			v.extend_from_slice(b"middle\n");
			v.extend_from_slice(b"one\n");
			v
		};
		let actual = fs::read(&output_path)?;
		assert_eq!(actual, expected);

		Ok(())
	}

	#[test]
	#[cfg(unix)]
	fn test_large_file_zero_copy() -> io::Result<()> {
		// Create and fill the input temp file:
		let mut input = NamedTempFile::new()?;
		write!(input, "first line\nsecond line\n")?;
		let dot_line = make_dot_line_4k();
		input.write_all(&dot_line)?;
		input.flush()?;
		let input_path = input.path().to_path_buf();

		// Open reader on input file:
		let mut reader = LineReader::open(&input_path)?;

		// Create the output temp file (empty):
		let output = NamedTempFile::new()?;
		let output_path = output.path().to_path_buf();
		let out_file = File::create(&output_path)?;

		// Wrap it in your OutputBuffer and run the loop:
		let mut out = OutputBuffer::new(Box::new(out_file), false, b'\n');
		let mut nline = 0;
		while let Some(chunk) = reader.get_line()? {
			out.write_chunk(&chunk)?;
			nline += 1;
		}
		assert_eq!(nline, 3);

		out.flush()?;
		assert_eq!(out.low_level_flushes, 1);

		// Verify that files match:
		let expected = fs::read(&input_path)?;
		let actual = fs::read(&output_path)?;
		assert_eq!(actual, expected);
		Ok(())
	}

	#[test]
	#[cfg(unix)]
	fn test_large_file_zero_copy_unterminated() -> io::Result<()> {
		// Create and fill the input temp file:
		let mut input = NamedTempFile::new()?;
		write!(input, "first line\nsecond line\n")?;
		let dot_line = make_dot_line_4k();
		input.write_all(&dot_line)?;
		write!(input, "last line (unterminated)")?;
		input.flush()?;
		let input_path = input.path().to_path_buf();

		// Open reader on input file:
		let mut reader = LineReader::open(&input_path)?;

		// Create the output temp file (empty):
		let output = NamedTempFile::new()?;
		let output_path = output.path().to_path_buf();
		let out_file = File::create(&output_path)?;

		// Wrap it in your OutputBuffer and run the loop:
		let mut out = OutputBuffer::new(Box::new(out_file), false, b'\n');
		let mut nline = 0;
		while let Some(chunk) = reader.get_line()? {
			out.write_chunk(&chunk)?;
			nline += 1;
		}
		assert_eq!(nline, 4);

		out.flush()?;
		assert_eq!(out.low_level_flushes, 1);

		// Verify that files match:
		let expected = fs::read(&input_path)?;
		let actual = fs::read(&output_path)?;
		assert_eq!(actual, expected);
		Ok(())
	}

	#[test]
	fn test_small_file_unterminated() -> io::Result<()> {
		// Create and fill the input temp file:
		let mut input = NamedTempFile::new()?;
		write!(input, "first line\nsecond line\nlast line (unterminated)")?;
		input.flush()?;
		let input_path = input.path().to_path_buf();

		// Open reader on input file:
		let mut reader = LineReader::open(&input_path)?;

		// Create the output temp file (empty):
		let output = NamedTempFile::new()?;
		let output_path = output.path().to_path_buf();
		let out_file = File::create(&output_path)?;

		// Wrap it in your OutputBuffer and run the loop:
		let mut out = OutputBuffer::new(Box::new(out_file), false, b'\n');
		let mut nline = 0;
		while let Some(chunk) = reader.get_line()? {
			out.write_chunk(&chunk)?;
			nline += 1;
		}
		assert_eq!(nline, 3);

		out.flush()?;
		assert_eq!(out.low_level_flushes, 0);

		// Verify that files match:
		let expected = fs::read(&input_path)?;
		let actual = fs::read(&output_path)?;
		assert_eq!(actual, expected);
		Ok(())
	}

	#[test]
	fn test_small_file_unterminated_stream() -> io::Result<()> {
		// Create and fill the input temp file:
		let mut input = NamedTempFile::new()?;
		write!(input, "first line\nsecond line\nlast line (unterminated)")?;
		input.flush()?;
		let input_path = input.path().to_path_buf();

		// Open reader on input file:
		let mut reader = LineReader::open_stream(&input_path)?;

		// Create the output temp file (empty):
		let output = NamedTempFile::new()?;
		let output_path = output.path().to_path_buf();
		let out_file = File::create(&output_path)?;

		// Wrap it in your OutputBuffer and run the loop:
		let mut out = OutputBuffer::new(Box::new(out_file), false, b'\n');
		let mut nline = 0;
		while let Some(chunk) = reader.get_line()? {
			out.write_chunk(&chunk)?;
			nline += 1;
		}
		assert_eq!(nline, 3);

		out.flush()?;
		assert_eq!(out.low_level_flushes, 0);

		// Verify that files match:
		let expected = fs::read(&input_path)?;
		let actual = fs::read(&output_path)?;
		assert_eq!(actual, expected);
		Ok(())
	}

	#[test]
	fn test_stream_read() -> std::io::Result<()> {
		// Create temporary file with known contents
		let mut tmp = NamedTempFile::new()?;
		write!(tmp, "first line\nsecond line\nlast line\n")?;
		tmp.flush()?;

		let path = tmp.path().to_path_buf();
		let mut reader = LineReader::open_stream(&path)?;

		// Verify the reader's operation
		if let Some(IOChunk {
			content: IOChunkContent::Owned { content, terminated, .. },
			utf8_valid,
			..
		}) = reader.get_line()?
		{
			assert_eq!(content, b"first line");
			assert_eq!(content.len(), 10);
			assert!(terminated);
			assert_eq!(utf8_valid.get(), None);
			assert!(!reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunkContent::Owned");
		}

		if let Some(IOChunk { content: IOChunkContent::Owned { content, terminated, .. }, .. }) =
			reader.get_line()?
		{
			assert_eq!(content, b"second line");
			assert!(terminated);
			assert!(!reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunkContent::Owned");
		}

		if let Some(content) = reader.get_line()? {
			assert_eq!(content.as_str().unwrap(), "last line");
			assert!(reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunk");
		}

		assert_eq!(reader.get_line()?, None);

		Ok(())
	}

	#[test]
	#[cfg(unix)]
	fn test_slice_read() -> std::io::Result<()> {
		// Create temporary file with known contents
		let mut tmp = NamedTempFile::new()?;
		write!(tmp, "first line\nsecond line\nlast line\n")?;
		tmp.flush()?;

		let path = tmp.path().to_path_buf();
		let mut reader = LineReader::open(&path)?;

		// Verify the reader's operation
		if let Some(IOChunk {
			content: IOChunkContent::SliceInput { content, full_span, .. },
			utf8_valid,
			..
		}) = reader.get_line()?
		{
			assert_eq!(content, b"first line");
			assert_eq!(content.len(), 10);
			assert_eq!(full_span, b"first line\n");
			assert_eq!(utf8_valid.get(), None);
			assert!(!reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunkContent::SliceInput");
		}

		if let Some(IOChunk {
			content: IOChunkContent::SliceInput { content, full_span, .. },
			utf8_valid,
			..
		}) = reader.get_line()?
		{
			assert_eq!(content, b"second line");
			assert_eq!(full_span, b"second line\n");
			assert_eq!(utf8_valid.get(), None);
			assert!(!reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunkContent::SliceInput");
		}

		if let Some(content) = reader.get_line()? {
			assert_eq!(content.as_bytes(), b"last line");
			assert_eq!(content.as_str().unwrap(), "last line");
			assert_eq!(content.utf8_valid.get(), Some(true));
			assert!(reader.last_line().unwrap());
			// Cached version
			assert_eq!(content.as_str().unwrap(), "last line");
		} else {
			panic!("Expected IOChunk");
		}

		assert_eq!(reader.get_line()?, None);

		Ok(())
	}

	/// Truncating an input file after sed opened it must not fault the host
	/// process; the reader keeps serving the bytes captured at open. Unix only:
	/// the snapshot is the `SliceInput` path; Windows always streams.
	#[test]
	#[cfg(unix)]
	fn test_file_truncated_after_open() -> io::Result<()> {
		let mut tmp = NamedTempFile::new()?;
		for _ in 0..4 {
			tmp.write_all(&[b'.'; 4095])?;
			tmp.write_all(b"\n")?;
		}
		tmp.flush()?;
		let mut reader = LineReader::open(&tmp.path().to_path_buf())?;
		tmp.as_file().set_len(0)?;

		let mut lines = 0;
		while let Some(chunk) = reader.get_line()? {
			assert_eq!(chunk.as_bytes(), [b'.'; 4095]);
			lines += 1;
		}
		assert_eq!(lines, 4);
		Ok(())
	}

	// is_terminated, is_empty
	#[test]
	fn test_owned_newline_terminated_non_empty() {
		let chunk = IOChunk::from_content(IOChunkContent::new_owned(b"line".to_vec(), true));
		assert!(chunk.is_terminated());
		assert!(!chunk.is_empty());
	}

	#[test]
	fn test_owned_newline_terminated_empty() {
		let chunk = IOChunk::from_content(IOChunkContent::new_owned(Vec::new(), true));
		assert!(chunk.is_terminated());
		assert!(chunk.is_empty());
	}

	#[test]
	fn test_owned_not_newline_terminated() {
		let chunk = IOChunk::from_content(IOChunkContent::new_owned(b"line".to_vec(), false));
		assert!(!chunk.is_terminated());
	}

	#[cfg(unix)]
	#[test]
	fn test_slice_newline_terminated() {
		let content = b"line";
		let full_span = b"line\n";
		let chunk = IOChunk::from_content(new_content_slice_input(content, full_span));
		assert!(chunk.is_terminated());
	}

	#[cfg(unix)]
	#[test]
	fn test_slice_not_newline_terminated() {
		let content = b"line";
		let full_span = b"line";
		let chunk = IOChunk::from_content(new_content_slice_input(content, full_span));
		assert!(!chunk.is_terminated());
	}

	#[cfg(unix)]
	#[test]
	fn test_slice_empty() {
		let content = b"";
		let full_span = b"";
		let chunk = IOChunk::from_content(new_content_slice_input(content, full_span));
		assert!(!chunk.is_terminated());
	}

	// fields_mut
	#[test]
	fn test_fields_mut_on_owned() {
		let mut chunk = IOChunk::from_content(IOChunkContent::new_owned(b"hello".to_vec(), false));

		let (s, _) = chunk.fields_mut();
		s.extend_from_slice(b" world");

		assert_eq!(chunk.as_str().unwrap(), "hello world");
	}

	#[cfg(unix)]
	#[test]
	fn test_fields_mut_on_slice_input_valid_utf8() {
		let content = b"foo";
		let full_span = b"foo\n";
		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		{
			let (s, _) = chunk.fields_mut();
			s.extend_from_slice(b"bar");
		}

		assert_eq!(chunk.as_str().unwrap(), "foobar");
	}

	#[cfg(unix)]
	#[test]
	fn test_fields_mut_on_utf8_multibyte() {
		let content = "Ζωντανά!".as_bytes();
		let full_span = "Ζωντανά!\n".as_bytes();
		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		let (s, _) = chunk.fields_mut();
		s.extend_from_slice(" Δεδομένα".as_bytes());

		assert_eq!(chunk.as_str().unwrap(), "Ζωντανά! Δεδομένα");
	}

	#[cfg(unix)]
	#[test]
	fn test_fields_mut_invalid_utf8() {
		let content = b"abc\xFF"; // invalid UTF-8
		let full_span = b"abc\xFF\n";
		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		assert_eq!(chunk.as_str(), None);
		assert_eq!(chunk.as_str(), None);
		chunk.fields_mut().0.extend_from_slice(b"def");
		assert_eq!(chunk.as_bytes(), b"abc\xffdef");
	}

	///////////////////////////////
	// Unit tests for write_chunk()
	///////////////////////////////

	fn new_for_test() -> (OutputBuffer, std::fs::File) {
		let file = tempfile().unwrap();
		let buf = OutputBuffer {
			out: BufWriter::new(Box::new(file.try_clone().unwrap())),
			line_buffered: false,
			#[cfg(unix)]
			max_pending_write: 8,
			#[cfg(unix)]
			slice_chunk: None,
			separator: b'\n',
			pending_separator: false,
			low_level_flushes: 0,
		};
		(buf, file)
	}

	#[cfg(unix)]
	fn make_slice_chunk(bytes: &'static [u8]) -> IOChunk<'static> {
		let content = bytes.strip_suffix(b"\n").unwrap_or(bytes);
		IOChunk::from_content(IOChunkContent::SliceInput { content, full_span: bytes })
	}

	fn make_owned_chunk(s: &str, has_nl: bool) -> IOChunk<'_> {
		IOChunk {
			utf8_valid: Cell::new(Some(true)),
			content:       IOChunkContent::Owned {
				content:                    s.as_bytes().to_vec(),
				terminated:                has_nl,
				#[cfg(not(unix))]
				_phantom:                   std::marker::PhantomData,
			},
		}
	}

	#[cfg(unix)]
	#[test]
	fn slice_new_chunk_single() {
		let (mut outbuf, _file) = new_for_test(); // OutputBuffer

		let c1 = make_slice_chunk(b"abc");

		outbuf.write_chunk(&c1).unwrap();

		assert_eq!(outbuf.slice_chunk.as_ref().unwrap().len, 3);
	}

	#[cfg(unix)]
	#[test]
	fn slice_new_chunk_and_coalesce() {
		let (mut outbuf, _file) = new_for_test(); // OutputBuffer

		let backing = b"abc\nefg\n"; // contiguous buffer, newline-terminated lines
		let c1 = make_slice_chunk(&backing[0..4]); // "abc\n"
		let c2 = make_slice_chunk(&backing[4..8]); // "efg\n"

		outbuf.write_chunk(&c1).unwrap();
		outbuf.write_chunk(&c2).unwrap();

		assert_eq!(outbuf.slice_chunk.as_ref().unwrap().len, 8);
	}

	#[test]
	#[cfg(unix)]
	fn slice_not_contiguous_triggers_flush() {
		let (mut buf, _file) = new_for_test();
		let backing = b"abcdefghi";
		let c1 = make_slice_chunk(&backing[0..4]); // "abcd"
		// Guaranteed non-coalescable.  Surprisingly, on macOS
		// passing two strings resulted in coalescible data.
		let c2 = make_slice_chunk(&backing[5..9]); // "fghi"

		buf.write_chunk(&c1).unwrap();
		assert_eq!(buf.slice_chunk.as_ref().unwrap().len, 4);
		buf.write_chunk(&c2).unwrap();
		// No coalescing
		assert_eq!(buf.slice_chunk.as_ref().unwrap().len, 4);
	}

	#[test]
	#[cfg(unix)]
	fn slice_coalesce_and_flush_blocks() {
		let (mut buf, _file) = new_for_test();
		buf.max_pending_write = 4;
		let backing = b"abcde\nfgh\n"; // contiguous newline-terminated lines
		let c1 = make_slice_chunk(&backing[0..6]); // "abcde\n"
		let c2 = make_slice_chunk(&backing[6..10]); // "fgh\n"

		buf.write_chunk(&c1).unwrap();
		buf.write_chunk(&c2).unwrap();
		// Exceeding max_pending_write flushes and clears the saved snapshot span.
		assert!(buf.slice_chunk.is_none());
	}

	#[test]
	fn owned_without_newline() {
		let (mut buf, mut file) = new_for_test();
		let chunk = make_owned_chunk("hello", false);
		buf.write_chunk(&chunk).unwrap();

		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();

		assert_eq!(out, "hello");
	}

	#[test]
	fn owned_with_newline() {
		let (mut buf, mut file) = new_for_test();
		let chunk = make_owned_chunk("world", true);
		buf.write_chunk(&chunk).unwrap();

		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();

		assert_eq!(out, "world\n");
	}

	// pending_separator is injected between two no-newline chunks
	#[test]
	fn pending_newline_injected_between_chunks() {
		let (mut buf, mut file) = new_for_test();
		buf.write_chunk(&make_owned_chunk("first", false)).unwrap();
		buf.write_chunk(&make_owned_chunk("second", true)).unwrap();
		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();
		assert_eq!(out, "first\nsecond\n");
	}

	// flush_pending_separator emits the deferred newline
	#[test]
	fn flush_pending_newline_emits_newline() {
		let (mut buf, mut file) = new_for_test();
		buf.write_chunk(&make_owned_chunk("foo", false)).unwrap();
		assert!(buf.pending_separator);
		buf.flush_pending_separator().unwrap();
		assert!(!buf.pending_separator);
		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();
		assert_eq!(out, "foo\n");
	}

	// write_str strips trailing newline and sets pending_separator correctly
	#[test]
	fn write_str_with_trailing_newline() {
		let (mut buf, mut file) = new_for_test();
		buf.write_str("bar\n").unwrap();
		assert!(!buf.pending_separator);
		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();
		assert_eq!(out, "bar\n");
	}

	#[test]
	fn write_str_without_trailing_newline() {
		let (mut buf, mut file) = new_for_test();
		buf.write_str("baz").unwrap();
		assert!(buf.pending_separator);
		buf.flush_pending_separator().unwrap();
		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();
		assert_eq!(out, "baz\n");
	}

	/// Contract: a file held whole keeps only its bytes, and counts as what
	/// it keeps (`LineReader::held`): the read reserves room ahead of what it
	/// reads, which a 16-byte file gives back.
	#[cfg(unix)]
	#[test]
	fn a_file_held_whole_keeps_only_its_bytes() {
		let input = NamedTempFile::new().unwrap();
		fs::write(input.path(), "0123456789abcde\n").unwrap();
		let reader = LineReader::open(&input.path().to_path_buf()).unwrap();
		let LineReader::SliceInput { _data, .. } = &reader else {
			panic!("a 16-byte file is held whole");
		};
		assert_eq!((_data.capacity(), reader.held()), (16, 16));
	}

	/// Contract: the buffer a line is read into, kept from an earlier line,
	/// keeps no more than the room the next line has: beside 40 bytes at a
	/// limit of 64, 24.
	#[test]
	fn a_line_read_into_a_kept_buffer_keeps_only_its_room() {
		let input = NamedTempFile::new().unwrap();
		fs::write(input.path(), "x".repeat(40) + "\ny\n").unwrap();
		let mut reader = LineReader::open_stream(&input.path().to_path_buf()).unwrap();
		let chunk = reader.get_line_beside(0, 64).unwrap().unwrap();
		reader.recycle(chunk);
		let mut chunk = reader.get_line_beside(40, 64).unwrap().unwrap();
		assert_eq!(chunk.as_bytes(), b"y");
		let capacity = chunk.fields_mut().0.capacity();
		assert!(capacity <= 24, "a 2-byte line beside 40 bytes keeps {capacity}");
	}

	/// Contract: a regular file opened for sed holds nothing until sed
	/// reaches it (`LineReader::reach`), so a file opened ahead is never
	/// loaded before it is charged. An empty one opens read whole, with no
	/// bytes, so it is known to hold no line without a read; a file that
	/// reports no size but holds bytes, as a file in /proc does, streams from
	/// its first byte.
	#[cfg(unix)]
	#[test]
	fn a_file_opened_holds_nothing_until_it_is_reached() {
		let (host, _) = Host::for_test("sed", "", ".");
		let open = |path: &Path| LineReader::open_with_host(&path.to_path_buf(), &host, b'\n', false);
		let input = NamedTempFile::new().unwrap();
		fs::write(input.path(), "ab\n").unwrap();
		assert_eq!(open(input.path()).unwrap().held(), 0);
		let empty = NamedTempFile::new().unwrap();
		let mut reader = open(empty.path()).unwrap();
		assert!(matches!(reader, LineReader::SliceInput { .. }));
		assert!(reader.get_line().unwrap().is_none());
		#[cfg(target_os = "linux")]
		{
			let comm = fs::read_to_string("/proc/self/comm").unwrap();
			let mut reader = open(Path::new("/proc/self/comm")).unwrap();
			assert!(matches!(reader, LineReader::ReadInput(_)));
			let line = reader.get_line().unwrap().unwrap();
			assert_eq!(line.as_bytes(), comm.trim_end_matches('\n').as_bytes());
		}
	}
}
}
pub mod fast_regex {
// Literal, Unicode and raw-byte regular expression matching.
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::{borrow::Cow, cell::OnceCell, error::Error, ops::ControlFlow};

use fancy_regex::{Captures as FancyCaptures, Regex as FancyRegex};
use memchr::memmem;
use onig::{EncodedBytes, MatchParam, RegexOptions, Region, SearchOptions, Syntax};
use regex::{Captures as UnicodeCaptures, Match as UnicodeMatch, Regex as RustRegex};
use crate::sed::error_handling::{SedError, SedResult};

use crate::sed::fast_io::IOChunk;

/// Detects `\1` through `\9`, conservatively including escaped backslashes.
fn needs_backreferences(pattern: &str) -> bool {
	let bytes = pattern.as_bytes();
	memchr::memchr_iter(b'\\', bytes).any(|at| matches!(bytes.get(at + 1), Some(b'1'..=b'9')))
}

/// Detects metacharacters and escapes that require more than literal matching.
fn needs_regex(pattern: &str) -> bool {
	let bytes = pattern.as_bytes();
	bytes.iter().enumerate().any(|(at, &b)| {
		let special = match b {
			b'.' | b'?' | b'|' | b'+' | b'(' | b'[' | b'{' | b'*' => true,
			b'\\' => matches!(
				bytes.get(at + 1),
				Some(b'W' | b'w' | b'D' | b'd' | b'S' | b's' | b'P' | b'p' | b'A' | b'z' | b'B' | b'b' | b'0'..=b'9')
			),
			_ => false,
		};
		if !special || at == 0 {
			return special;
		}
		// The preceding escape may consume a backslash, but not a newline.
		match bytes[at - 1] {
			b'\\' => at >= 2 && bytes[at - 2] == b'\\',
			b'\n' => at < 2 || bytes[at - 2] != b'\\',
			_ => true,
		}
	})
}

#[derive(Clone, Debug)]
/// Types of literal string anchored matches
enum AnchoredMatch {
	Begin, // ^...
	End,   // ...$
	Both,  // ^...$
	Free,  // ...
}

#[derive(Clone, Debug)]
/// A fast Regex-like matcher for literal strings using memchr:memmem
pub struct LiteralMatcher {
	needle:     Vec<u8>,       // Bytes without any anchors
	match_type: AnchoredMatch, // Type of anchoring specified
}

impl LiteralMatcher {
	/// Construct a matcher for `pattern`, a translated regex with no
	/// metacharacters but anchors and backslash escapes: an unescaped leading
	/// `^` or trailing `$` anchors it; `\^` and `\$` match the literal byte.
	pub fn new(pattern: &str) -> Self {
		let (begin, rest) = match pattern.strip_prefix('^') {
			Some(rest) => (true, rest),
			None => (false, pattern),
		};
		let (end, body) = match rest.strip_suffix('$') {
			// An odd run of backslashes before the `$` escapes it.
			Some(body) if body.bytes().rev().take_while(|&b| b == b'\\').count().is_multiple_of(2) => {
				(true, body)
			},
			_ => (false, rest),
		};
		let match_type = match (begin, end) {
			(true, true) => AnchoredMatch::Both,
			(true, false) => AnchoredMatch::Begin,
			(false, true) => AnchoredMatch::End,
			(false, false) => AnchoredMatch::Free,
		};
		LiteralMatcher { match_type, needle: remove_escapes(body).into_bytes() }
	}

	/// Returns the start index of a match, if any
	fn anchored_find(&self, haystack: &[u8]) -> Option<usize> {
		let nlen = self.needle.len();
		let hlen = haystack.len();

		match self.match_type {
			AnchoredMatch::Both => {
				if hlen == nlen && haystack == self.needle.as_slice() {
					Some(0)
				} else {
					None
				}
			},
			AnchoredMatch::Begin => {
				if hlen >= nlen && &haystack[..nlen] == self.needle.as_slice() {
					Some(0)
				} else {
					None
				}
			},
			AnchoredMatch::End => {
				if hlen >= nlen && &haystack[hlen - nlen..] == self.needle.as_slice() {
					Some(hlen - nlen)
				} else {
					None
				}
			},
			AnchoredMatch::Free => memmem::find(haystack, &self.needle),
		}
	}

	/// Return true if the needle occurs in the haystack.
	pub fn is_match(&self, haystack: &[u8]) -> bool {
		self.anchored_find(haystack).is_some()
	}

	/// Return the position and contents of the matched needle.
	pub fn find<'t>(&self, haystack: &'t [u8]) -> Option<(usize, usize, &'t [u8])> {
		self.anchored_find(haystack).map(|start| {
			let end = start + self.needle.len();
			(start, end, &haystack[start..end])
		})
	}

	/// Return all positions and contents of the matched needle.
	pub fn iter<'t>(&'t self, haystack: &'t [u8]) -> impl Iterator<Item = (usize, usize, &'t [u8])> + 't {
		let free = matches!(self.match_type, AnchoredMatch::Free);
		let anchored = if free { None } else { self.find(haystack) };
		let needle = &self.needle;
		let unanchored = free.then(|| memmem::find_iter(haystack, needle)).into_iter().flatten()
			.map(move |start| {
				let end = start + needle.len();
				(start, end, &haystack[start..end])
			});
		anchored.into_iter().chain(unanchored)
	}
}

/// Return the passed pattern without any backslash escapes.
pub fn remove_escapes(pattern: &str) -> String {
	let mut chars = pattern.chars().peekable();
	let mut result = String::with_capacity(pattern.len());

	while let Some(c) = chars.next() {
		if c == '\\' {
			// Look ahead and consume the next character if present
			if let Some(&next) = chars.peek() {
				result.push(next);
				chars.next(); // consume the peeked char
			}
		} else {
			result.push(c);
		}
	}

	result
}

#[derive(Debug)]
/// Regexes use Unicode character semantics on UTF-8 and C-locale byte
/// semantics on an ill-formed pattern space. Literal matches need no decoding.
pub enum Regex {
	Literal(LiteralMatcher),
	Unicode(RustRegex, RawRegex),
	Fancy(FancyRegex, RawRegex),
}

#[derive(Debug)]
pub struct RawRegex {
	pattern: Box<str>,
	compiled: OnceCell<Result<onig::Regex, onig::Error>>,
}

impl RawRegex {
	fn new(pattern: String) -> Self {
		Self { pattern: pattern.into_boxed_str(), compiled: OnceCell::new() }
	}

	fn compiled(&self) -> SedResult<&onig::Regex> {
		// Oniguruma's single-byte encoding works on arbitrary bytes and, unlike
		// regex::bytes, also supports the backreferences sed accepts in a BRE.
		self.compiled.get_or_init(|| {
			onig::Regex::with_options_and_encoding(
				EncodedBytes::ascii(self.pattern.as_bytes()),
				RegexOptions::REGEX_OPTION_NONE,
				Syntax::perl(),
			)
		}).as_ref().map_err(|e| SedError::new(4, e))
	}
}

fn raw_search(
	re: &onig::Regex,
	text: &[u8],
	at: usize,
	region: Option<&mut Region>,
) -> SedResult<bool> {
	re.search_with_param(
		EncodedBytes::ascii(text),
		at,
		text.len(),
		SearchOptions::SEARCH_OPTION_NONE,
		region,
		MatchParam::default(),
	).map(|m| m.is_some()).map_err(|e| SedError::new(4, e))
}

/// Ensure that a regex matches GNU sed's default semantics for `.`
/// through the appropriate use of the s flag.
pub fn ensure_dotall(pattern: &str) -> String {
	// A leading inline flag group, `(?im)`; not a group such as `(?:a*)?`.
	let flags = pattern
		.strip_prefix("(?")
		.and_then(|rest| rest.find(')').map(|close| (&rest[..close], close + 3)))
		.filter(|(flags, _)| flags.bytes().all(|b| b.is_ascii_alphabetic() || b == b'-'));
	let Some((flags, end)) = flags else {
		return format!("(?s){pattern}");
	};

	// Add the s flag unless 's' or its complement 'm' is there.
	if flags.contains('m') || flags.contains('s') {
		pattern.to_owned()
	} else {
		format!("(?{flags}s){}", &pattern[end..])
	}
}

impl Regex {
	/// Construct the most efficient RE-like matching engine possible.
	pub fn new(pattern: &str) -> Result<Self, Box<dyn Error>> {
		if needs_backreferences(pattern) {
			let pattern = ensure_dotall(pattern);
			Ok(Self::Fancy(FancyRegex::new(&pattern)?, RawRegex::new(pattern)))
		} else if needs_regex(pattern) {
			let pattern = ensure_dotall(pattern);
			Ok(Self::Unicode(RustRegex::new(&pattern)?, RawRegex::new(pattern)))
		} else {
			Ok(Self::Literal(LiteralMatcher::new(pattern)))
		}
	}

	fn raw_for(&self, chunk: &IOChunk) -> SedResult<Option<&onig::Regex>> {
		match self {
			Self::Unicode(_, raw) | Self::Fancy(_, raw) if chunk.as_str().is_none() => {
				raw.compiled().map(Some)
			},
			_ => Ok(None),
		}
	}

	/// Check if the regex matches the content of the IOChunk.
	pub fn is_match(&self, chunk: &IOChunk) -> SedResult<bool> {
		if let Some(re) = self.raw_for(chunk)? {
			return raw_search(re, chunk.as_bytes(), 0, None);
		}

		match self {
			Self::Literal(m) => Ok(m.is_match(chunk.as_bytes())),
			Self::Unicode(re, _) => Ok(re.is_match(chunk.as_str().unwrap())),
			Self::Fancy(re, _) => Ok(re.is_match(chunk.as_str().unwrap())?),
		}
	}

	/// Visit matches until the callback stops. When `needs_groups` is false,
	/// only group 0 is guaranteed. Byte-mode searches reuse one capture region.
	pub fn visit_captures(
		&self,
		chunk: &IOChunk,
		needs_groups: bool,
		mut visit: impl FnMut(Captures<'_>) -> SedResult<ControlFlow<()>>,
	) -> SedResult<()> {
		if let Some(re) = self.raw_for(chunk)? {
			let text = chunk.as_bytes();
			let mut region = Region::new();
			let mut at = 0;
			let mut previous_end = None;
			while at <= text.len() && raw_search(re, text, at, Some(&mut region))? {
				let (start, end) = region.pos(0).unwrap();
				at = end + usize::from(start == end);
				if start == end && previous_end == Some(end) {
					continue;
				}
				previous_end = Some(end);
				if visit(Captures::Raw(Cow::Borrowed(&region), text))?.is_break() {
					break;
				}
			}
			return Ok(());
		}

		match self {
			Self::Literal(m) => {
				for (start, end, text) in m.iter(chunk.as_bytes()) {
					if visit(Captures::Whole(Match { start, end, text }))?.is_break() {
						break;
					}
				}
			},
			Self::Unicode(re, _) if !needs_groups => {
				for m in re.find_iter(chunk.as_str().unwrap()) {
					if visit(Captures::Whole(m.into()))?.is_break() {
						break;
					}
				}
			},
			Self::Unicode(re, _) => {
				for caps in re.captures_iter(chunk.as_str().unwrap()) {
					if visit(Captures::Unicode(caps))?.is_break() {
						break;
					}
				}
			},
			Self::Fancy(re, _) => {
				for caps in re.captures_iter(chunk.as_str().unwrap()) {
					if visit(Captures::Fancy(caps?))?.is_break() {
						break;
					}
				}
			},
		}
		Ok(())
	}

	/// Return the number of capture groups, including group 0.
	pub fn captures_len(&self) -> usize {
		match self {
			Self::Literal(_) => 1,
			Self::Unicode(re, _) => re.captures_len(),
			Self::Fancy(re, _) => re.captures_len(),
		}
	}

	/// Return the elements of the first capture.
	pub fn captures<'t>(&self, chunk: &'t IOChunk) -> SedResult<Option<Captures<'t>>> {
		let bytes = chunk.as_bytes();
		if let Some(re) = self.raw_for(chunk)? {
			let mut region = Region::new();
			return Ok(raw_search(re, bytes, 0, Some(&mut region))?
				.then_some(Captures::Raw(Cow::Owned(region), bytes)));
		}

		match self {
			Self::Literal(m) => Ok(m.find(bytes)
				.map(|(start, end, text)| Captures::Whole(Match { start, end, text }))),
			Self::Unicode(re, _) => Ok(re.captures(chunk.as_str().unwrap()).map(Captures::Unicode)),
			Self::Fancy(re, _) => Ok(re.captures(chunk.as_str().unwrap())?.map(Captures::Fancy)),
		}
	}

	/// Return a non-capturing result for a single match.
	pub fn find<'t>(&self, chunk: &'t IOChunk) -> SedResult<Option<Match<'t>>> {
		let bytes = chunk.as_bytes();
		if let Some(re) = self.raw_for(chunk)? {
			let mut region = Region::new();
			return if raw_search(re, bytes, 0, Some(&mut region))? {
				let (start, end) = region.pos(0).unwrap();
				Ok(Some(Match { start, end, text: &bytes[start..end] }))
			} else {
				Ok(None)
			};
		}

		match self {
			Self::Literal(m) => Ok(m.find(bytes).map(|(start, end, text)| Match { start, end, text })),
			Self::Unicode(re, _) => Ok(re.find(chunk.as_str().unwrap()).map(Match::from)),
			Self::Fancy(re, _) => Ok(re.find(chunk.as_str().unwrap())?
				.map(|m| Match { start: m.start(), end: m.end(), text: m.as_str().as_bytes() })),
		}
	}
}

#[derive(Clone, Copy, Debug)]
/// Original pattern-space bytes and offsets of a match or capture.
pub struct Match<'t> {
	start: usize,   // Match start
	end:   usize,   // Match end
	text:  &'t [u8],
}

impl<'t> From<UnicodeMatch<'t>> for Match<'t> {
	fn from(m: UnicodeMatch<'t>) -> Self {
		Self { start: m.start(), end: m.end(), text: m.as_str().as_bytes() }
	}
}

/// Provide interface compatible with Regex::Match.
impl<'t> Match<'t> {
	pub fn start(&self) -> usize {
		self.start
	}

	pub fn end(&self) -> usize {
		self.end
	}

	pub fn as_bytes(&self) -> &'t [u8] {
		self.text
	}
}

/// Provide interface compatible with Regex::Captures.
pub enum Captures<'t> {
	Whole(Match<'t>), // only group 0
	Unicode(UnicodeCaptures<'t>),
	Fancy(FancyCaptures<'t, str>),
	Raw(Cow<'t, Region>, &'t [u8]),
}

impl<'t> Captures<'t> {
	/// Get a capture by index, or None if that group didn't match.
	pub fn get(&self, i: usize) -> Option<Match<'t>> {
		match self {
			Self::Whole(m) => (i == 0).then_some(*m),
			Self::Unicode(caps) => caps.get(i).map(Match::from),
			Self::Fancy(caps) => caps.get(i)
				.map(|m| Match { start: m.start(), end: m.end(), text: m.as_str().as_bytes() }),
			Self::Raw(region, bytes) => region.pos(i)
				.map(|(start, end)| Match { start, end, text: &bytes[start..end] }),
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn test_needs_fancy_re_matches() {
		let should_match = [
			r"(\w+):\1", // back-reference \1
		];

		for pat in &should_match {
			assert!(needs_backreferences(pat), "Expected needs_backreferences to match: {pat:?}");
		}
	}

	#[test]
	fn test_needs_fancy_re_does_not_match() {
		let should_not_match = [
			r"\ 1", // Non-adjacent
			r"\0",  // Only \[1-9]
			// Simple ASCII
			r"foo",
			r"foo|bar",
			r"^foo[0-9]+bar$",
		];

		for pat in &should_not_match {
			assert!(!needs_backreferences(pat), "Expected needs_backreferences to NOT match: {pat:?}");
		}
	}

	#[test]
	fn test_needs_re_matches() {
		let should_match = [
			r".",       // Single regex wildcard
			r"a+b",     // Regex +
			r"foo|bar", // Regex alternation
			r"abc?",    // Regex optional
			r"a*b",     // Regex star
			r"[abc]",   // Character class
			r"(abc)",   // Group
			r"{1,2}",   // Repetition
			r"\d",      // Class shorthand
			r"\S",      // Class shorthand
			r"\1",      // Backreference
			r"a\Pb",    // Unicode property
		];

		for pat in &should_match {
			assert!(needs_regex(pat), "Expected needs_regex to match: {pat:?}");
		}
	}

	#[test]
	fn test_needs_re_does_not_match() {
		let should_not_match = [
			r"abc",
			r"a\.b", // Escaped dot
			r"hello world",
			r"^abc$",  // Anchors alone
			r"file\.", // Escaped dot
			r"literal123",
			r"\\", // Escaped backslash
		];

		for pat in &should_not_match {
			assert!(!needs_regex(pat), "Expected needs_regex to NOT match: {pat:?}");
		}
	}

	// Regex::new
	#[test]
	fn assert_unicode_selection() {
		let re = Regex::new(r"x*").unwrap();
		assert!(matches!(re, Regex::Unicode(..)));
	}

	#[test]
	fn assert_fancy() {
		let re = Regex::new(r"(.)\1").unwrap();
		assert!(matches!(re, Regex::Fancy(..)));
	}

	#[test]
	fn assert_literal() {
		let re = Regex::new(r"x\.").unwrap();
		assert!(matches!(re, Regex::Literal(_)));
	}

	#[test]
	fn handles_invalid_regex_gracefully() {
		let err = Regex::new("(").unwrap_err().to_string();
		assert!(
			err.contains("unclosed group") || err.contains("error parsing"),
			"Unexpected error: {err:?}"
		);
	}

	// remove_escapes
	#[test]
	fn test_remove_escapes() {
		use super::remove_escapes;

		assert_eq!(remove_escapes("abc"), "abc");
		assert_eq!(remove_escapes(r"a\.c"), "a.c");
		assert_eq!(remove_escapes(r"\\d"), r"\d");
		assert_eq!(remove_escapes(r"\.\*\+\?"), ".*+?");
		assert_eq!(remove_escapes(r"escaped\\backslash"), r"escaped\backslash");
		assert_eq!(remove_escapes(r"trailing\\"), r"trailing\");
	}

	// LiteralMatcher
	#[test]
	fn test_literal_matcher_basic_match() {
		let matcher = LiteralMatcher::new("needle");
		assert!(matcher.is_match(b"this is a needle in a haystack"));
		assert!(!matcher.is_match(b"no match here"));
	}

	#[test]
	fn test_literal_matcher_anchor_start_match() {
		let matcher = LiteralMatcher::new("^needle");
		assert!(matcher.is_match(b"needle in a haystack"));
		assert!(!matcher.is_match(b"no needle match here"));
		assert!(!matcher.is_match(b"no"));
	}

	#[test]
	fn test_literal_matcher_anchor_end_match() {
		let matcher = LiteralMatcher::new("needle$");
		assert!(matcher.is_match(b"In a haystack there's a needle"));
		assert!(!matcher.is_match(b"no needle match here"));
		assert!(!matcher.is_match(b"no"));
	}

	#[test]
	fn test_literal_matcher_anchor_begin_end_match() {
		let matcher = LiteralMatcher::new("^needle$");
		assert!(matcher.is_match(b"needle"));
		assert!(!matcher.is_match(b"no needle match"));
		assert!(!matcher.is_match(b"needle no match"));
		assert!(!matcher.is_match(b"no match needle"));
		assert!(!matcher.is_match(b"nada"));
	}

	#[test]
	fn test_literal_matcher_utf8_match() {
		let matcher = LiteralMatcher::new("✓"); // U+2713 CHECK MARK (3 bytes)
		let haystack = "contains ✓ unicode".as_bytes();
		assert!(matcher.is_match(haystack));
		let found = matcher.find(haystack).unwrap();
		assert_eq!(found.2, "✓".as_bytes());
	}

	#[test]
	fn test_literal_matcher_find_location() {
		let matcher = LiteralMatcher::new("abc");
		let haystack = b"___abc___";
		let result = matcher.find(haystack);
		assert!(result.is_some());
		let (start, end, text) = result.unwrap();
		assert_eq!((start, end), (3, 6));
		assert_eq!(text, b"abc");
	}

	#[test]
	fn test_literal_matcher_find_location_end() {
		let matcher = LiteralMatcher::new("abc$");
		let haystack = b"012abc";
		let result = matcher.find(haystack);
		assert!(result.is_some());
		let (start, end, text) = result.unwrap();
		assert_eq!((start, end), (3, 6));
		assert_eq!(text, b"abc");
	}

	#[test]
	fn test_literal_matcher_iter_multiple() {
		let matcher = LiteralMatcher::new("test");
		let haystack = b"this test is a test of test matching";
		let matches: Vec<_> = matcher.iter(haystack).collect();
		assert_eq!(matches.len(), 3);

		let strings: Vec<_> = matches.iter().map(|(_, _, s)| *s).collect();
		assert_eq!(strings, [b"test", b"test", b"test"]);
	}

	#[test]
	fn test_literal_matcher_iter_begin() {
		let matcher = LiteralMatcher::new("^test");
		let haystack = b"test is a test of test matching";
		let matches: Vec<_> = matcher.iter(haystack).collect();
		assert_eq!(matches.len(), 1);

		let strings: Vec<_> = matches.iter().map(|(_, _, s)| *s).collect();
		assert_eq!(strings, [b"test"]);
	}

	#[test]
	fn test_literal_matcher_iter_end() {
		let matcher = LiteralMatcher::new("test$");
		let haystack = b"this test is a test of test";
		let matches: Vec<_> = matcher.iter(haystack).collect();
		assert_eq!(matches.len(), 1);

		let strings: Vec<_> = matches.iter().map(|(_, _, s)| *s).collect();
		assert_eq!(strings, [b"test"]);
	}

	#[test]
	fn test_literal_matcher_no_match() {
		let matcher = LiteralMatcher::new("missing");
		let haystack = b"nothing to see here";
		assert!(!matcher.is_match(haystack));
		assert!(matcher.find(haystack).is_none());
		assert_eq!(matcher.iter(haystack).count(), 0);
	}

	#[test]
	fn test_literal_matcher_anchored_no_match() {
		let matcher = LiteralMatcher::new("^see$");
		let haystack = b"nothing to see here";
		assert!(!matcher.is_match(haystack));
		assert!(matcher.find(haystack).is_none());
		assert_eq!(matcher.iter(haystack).count(), 0);
	}

	#[test]
	fn prepends_s_when_no_flag_group() {
		assert_eq!(ensure_dotall("abc"), "(?s)abc");
	}

	#[test]
	fn adds_s_when_no_m_or_s() {
		assert_eq!(ensure_dotall("(?i)abc"), "(?is)abc");
		assert_eq!(ensure_dotall("(?)abc"), "(?s)abc");
		assert_eq!(ensure_dotall("(?:a*)?"), "(?s)(?:a*)?");
	}

	#[test]
	fn leaves_m_unchanged() {
		assert_eq!(ensure_dotall("(?m)abc"), "(?m)abc");
		assert_eq!(ensure_dotall("(?im)abc"), "(?im)abc");
		assert_eq!(ensure_dotall("(?mi)abc"), "(?mi)abc");
	}

	#[test]
	fn leaves_existing_s_unchanged() {
		assert_eq!(ensure_dotall("(?s)abc"), "(?s)abc");
		assert_eq!(ensure_dotall("(?is)abc"), "(?is)abc");
	}

}
}
pub mod in_place {
// Support for in-place editing
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::{
	io,
	path::{Path, PathBuf},
};

#[cfg(unix)]
use omp_vfs::Permissions;
use omp_vfs::{BlockingFs, File, TempOptions};
use uucore::display::Quotable;

use crate::openfile::OpenFile;
use crate::sed::{
	command::ProcessingContext,
	error_handling::{IoContext, SedError, SedResult},
	fast_io::OutputBuffer,
};

/// Sibling file receiving in-place output, created through the injected
/// filesystem and removed through it unless renamed over its target.
pub struct TempFile {
	fs:        BlockingFs,
	path:      PathBuf,
	/// Kept to close explicitly; the output buffer writes through a clone.
	file:      Option<File>,
	persisted: bool,
}

impl TempFile {
	/// Creates a uniquely named file (`create_new`, mode 0600) in `dir`.
	fn create_in(fs: &BlockingFs, dir: &Path) -> io::Result<Self> {
		let (path, file) = fs.create_temp(dir, &TempOptions::new())?;
		Ok(Self { fs: fs.clone(), path, file: Some(file), persisted: false })
	}

	/// Closes the handle, surfacing errors a provider defers to close.
	fn close(&mut self) -> io::Result<()> {
		self.file.take().map_or(Ok(()), File::close)
	}

	/// Renames the file over `target`; on failure it is removed on drop.
	fn persist(&mut self, target: &Path) -> io::Result<()> {
		self.fs.rename(&self.path, target)?;
		self.persisted = true;
		Ok(())
	}
}

impl Drop for TempFile {
	fn drop(&mut self) {
		if self.persisted {
			return;
		}
		// Close before removing: an open handle can block removal (Windows),
		// and dropping a virtual handle would close it asynchronously.
		// Cleanup after an already reported failure; nothing to add.
		let _ = self.close();
		// Same provider without cancellation: an aborted edit must still
		// remove its temporary file.
		let _ = self.fs.for_cleanup().remove_file(&self.path);
	}
}

/// Context for in-place editing
// `output` precedes `temp_file` so on drop the output's handle closes
// before an unpersisted temporary file is removed.
pub struct InPlace {
	stdout:              OpenFile,
	/// Whether stdout is a regular file (block-buffered) rather than a pipe
	/// or stream (line-buffered); classified once by the host.
	stdout_is_file:      bool,
	unbuffered:          bool,
	separator:           u8,
	fs:                  BlockingFs,
	pub output:          OutputBuffer,
	pub in_place:        bool,
	pub in_place_suffix: Option<String>,
	pub follow_symlinks: bool,
	pub temp_file:       Option<TempFile>,
	pub original_path:   Option<PathBuf>,
}

impl InPlace {
	/// Create an in-place editing engine based on ProcessingContext.
	/// Depending on its settings it may or may not perform in-place
	/// editing, backup the original file, or follow symlinks.
	pub fn new_with_stdout(context: ProcessingContext, stdout: OpenFile, stdout_is_file: bool) -> Self {
		Self {
			output: OutputBuffer::new(
				Box::new(stdout.clone()),
				context.unbuffered || !stdout_is_file,
				context.separator(),
			),
			stdout,
			stdout_is_file,
			unbuffered: context.unbuffered,
			separator: context.separator(),
			fs: context.paths.fs().clone(),
			in_place: context.in_place,
			in_place_suffix: context.in_place_suffix,
			follow_symlinks: context.follow_symlinks,
			temp_file: None,
			original_path: None,
		}
	}

	/// Creates an editing engine backed by an in-memory output for unit tests.
	#[cfg(test)]
	pub fn new(context: ProcessingContext) -> Self {
		let (host, _) = crate::host::Host::for_test("sed", "", ".");
		Self::new_with_stdout(context, host.stdout_clone(), host.stdout_is_regular_file())
	}

	/// Return an OutputBuffer for outputting the edits to the specified file,
	/// the operand `name`. The file may be a symbolic link, which will be
	/// processed according to the context specification.
	pub fn begin(&mut self, file_name: &Path, name: &Path) -> SedResult<&mut OutputBuffer> {
		let resolved = if self.follow_symlinks {
			self.fs
				.canonicalize(file_name)
				.map_err_context(|| format!("resolving symlink {}", file_name.quote()))?
		} else {
			file_name.to_path_buf()
		};
		self.begin_resolved(&resolved, name)
	}

	/// Return an OutputBuffer for outputting the edits to the specified file.
	/// The passed file name should have resolved symbolic links according
	/// to the context settings.
	fn begin_resolved(&mut self, file_name: &Path, name: &Path) -> SedResult<&mut OutputBuffer> {
		if !self.in_place {
			return Ok(&mut self.output);
		}

		let metadata = self.fs.metadata(file_name).map_err_context(|| {
			format!("error Reading metadata of {} for in-place edit", file_name.quote())
		})?;

		if !metadata.is_file() {
			return Err(SedError::new(4, format!("couldn't edit {}: not a regular file", name.display())));
		}

		// URL-aware: the parent of `local://out` is `local://`, not `local:`.
		let dir = omp_vfs::parent_path(file_name).unwrap_or_else(|| Path::new("."));
		let temp_file = TempFile::create_in(&self.fs, dir)
			.map_err_context(|| format!("error creating temporary file in {}", dir.quote()))?;

		// TODO: On Unix use fchown(metadata.{uid,dig}) and fchmod(mode)
		// on let fd = temp_file.as_file().as_raw_fd() when uucore::libc
		// support them.
		#[cfg(unix)]
		{
			let mode = metadata.mode() & 0o7777;
			self.fs.set_permissions(&temp_file.path, Permissions::from_mode(mode))?;
		}

		let writer = temp_file.file.as_ref().expect("temporary file open").try_clone()?;
		self.output = OutputBuffer::new(Box::new(writer), self.unbuffered, self.separator);
		self.temp_file = Some(temp_file);
		self.original_path = Some(file_name.to_path_buf());

		Ok(&mut self.output)
	}

	/// Finish (potentially in-place) editing.
	pub fn end(&mut self) -> SedResult<()> {
		self.output.flush()?;

		if !self.in_place {
			return Ok(());
		}

		let orig = self.original_path.take().expect("original_path unset");
		// Every early return below drops `temp`, removing the temporary file.
		let mut temp = self.temp_file.take().expect("temp_file unset");

		// Release the output's handle, then close the last one to surface
		// deferred write errors before the file replaces the original.
		self.output = OutputBuffer::new(
			Box::new(self.stdout.clone()),
			self.unbuffered || !self.stdout_is_file,
			self.separator,
		);
		temp.close()
			.map_err_context(|| format!("error writing temporary file {}", temp.path.quote()))?;

		// Backup original if suffix is provided
		if let Some(suffix) = &self.in_place_suffix {
			let file_name = omp_vfs::file_name(&orig).expect("Missing file name for backup");
			let mut backup_name = file_name.to_os_string();
			backup_name.push(suffix);
			let backup_path = omp_vfs::with_file_name(&orig, backup_name);

			#[cfg(windows)]
			// Try to remove to ensure the rename won't fail on Windows.
			let _ = self.fs.remove_file(&backup_path);

			self.fs.rename(&orig, &backup_path).map_err_context(|| {
				format!("error backing up {} to {}", orig.quote(), backup_path.quote())
			})?;
		} else {
			#[cfg(windows)]
			// On Windows delete the original file for temp.persist to work
			if self.fs.exists(&orig) {
				self.fs.remove_file(&orig).map_err_context(|| {
					format!("error removing original input file {}", orig.quote())
				})?;
			}
		}

		// Atomically replace the original
		temp.persist(&orig).map_err_context(|| {
			format!("error persisting temporary file {} to {}", temp.path.quote(), orig.quote())
		})
	}
}


#[cfg(test)]
mod tests {
	use std::path::PathBuf;

	use tempfile::TempDir;

	use super::*;

	// Minimal stand-in for the assert_fs fixture API used by these
	// upstream tests, so tempfile (already a dependency) suffices.
	struct ChildPath(PathBuf);
	impl ChildPath {
		fn path(&self) -> &Path {
			&self.0
		}
	}
	trait PathChild {
		fn child(&self, name: &str) -> ChildPath;
	}
	impl PathChild for TempDir {
		fn child(&self, name: &str) -> ChildPath {
			ChildPath(self.path().join(name))
		}
	}
	use std::{
		fs,
		io::{Read, Write},
		path::Path,
	};

	fn minimal_context() -> ProcessingContext {
		ProcessingContext {
			in_place: false,
			in_place_suffix: None,
			follow_symlinks: false,
			// fill in default values for the rest as needed
			..Default::default()
		}
	}

	fn write_original(file: &Path, content: &str) {
		fs::write(file, content).unwrap();
	}

	fn read_file(file: &Path) -> String {
		let mut contents = String::new();
		fs::File::open(file)
			.unwrap()
			.read_to_string(&mut contents)
			.unwrap();
		contents
	}

	#[test]
	fn test_in_place_editing() {
		let temp = TempDir::new().unwrap();
		let file = temp.child("file.txt");
		write_original(file.path(), "original\n");

		let mut ctx = minimal_context();
		ctx.in_place = true;

		let mut inplace = InPlace::new(ctx);
		let buf = inplace.begin(file.path(), file.path()).unwrap();
		writeln!(buf, "updated").unwrap();
		inplace.end().unwrap();

		assert_eq!(read_file(file.path()), "updated\n");
	}

	#[test]
	fn test_in_place_backup() {
		let temp = TempDir::new().unwrap();
		let file = temp.child("file.txt");
		let backup = temp.child("file.txt.bak");
		write_original(file.path(), "original\n");

		let mut ctx = minimal_context();
		ctx.in_place = true;
		ctx.in_place_suffix = Some(".bak".to_string());

		let mut inplace = InPlace::new(ctx);
		let buf = inplace.begin(file.path(), file.path()).unwrap();
		writeln!(buf, "new content").unwrap();
		inplace.end().unwrap();

		assert_eq!(read_file(file.path()), "new content\n");
		assert_eq!(read_file(backup.path()), "original\n");
	}

	#[cfg(unix)]
	#[test]
	fn test_symlink_follow_true() {
		let temp = TempDir::new().unwrap();
		let real = temp.child("target.txt");
		let link = temp.child("link.txt");

		write_original(real.path(), "real\n");
		std::os::unix::fs::symlink(real.path(), link.path()).unwrap();

		let mut ctx = minimal_context();
		ctx.in_place = true;
		ctx.follow_symlinks = true;

		let mut inplace = InPlace::new(ctx);
		let buf = inplace.begin(link.path(), link.path()).unwrap();
		writeln!(buf, "changed").unwrap();
		inplace.end().unwrap();

		assert_eq!(read_file(real.path()), "changed\n");
		assert!(link.path().exists()); // Symlink still exists
	}

	#[cfg(unix)]
	#[test]
	fn test_symlink_follow_false() {
		let temp = TempDir::new().unwrap();
		let real = temp.child("target.txt");
		let link = temp.child("link.txt");

		write_original(real.path(), "real\n");
		std::os::unix::fs::symlink(real.path(), link.path()).unwrap();

		let mut ctx = minimal_context();
		ctx.in_place = true;
		ctx.follow_symlinks = false;

		let mut inplace = InPlace::new(ctx);
		let buf = inplace.begin(link.path(), link.path()).unwrap();
		writeln!(buf, "linked").unwrap();
		inplace.end().unwrap();

		// real file should remain untouched
		assert_eq!(read_file(real.path()), "real\n");

		// link (symlink path) now contains the new content
		let contents = read_file(link.path());
		assert_eq!(contents, "linked\n");
	}

	#[test]
	fn test_no_in_place_outputs_to_stdout() {
		let mut ctx = minimal_context();
		ctx.in_place = false;

		let mut inplace = InPlace::new(ctx);
		let _buf = inplace.begin(Path::new("fake.txt"), Path::new("fake.txt")).unwrap();
		assert!(inplace.end().is_ok());
	}
}
}
pub mod named_writer {
// An abstraction for output files created on entry and flushed on exit
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::{
	cell::RefCell,
	io::{self, Write},
	path::{Path, PathBuf},
	rc::Rc,
};

use crate::openfile::{DescriptorPath, STDERR_FD, STDOUT_FD};
use omp_vfs::{BlockingFs, File, OpenOptions};
use crate::host::{Host, ShellPaths, strip_errno};
use crate::sed::{
	command::ProcessingContext,
	error_handling::{SedError, SedResult, directory_open_error},
	fast_io::{IOChunk, OutputBuffer},
};

thread_local! {
	 /// Global list of all writers that should be flushed at shutdown
	 static FLUSH_LIST: RefCell<Vec<Rc<RefCell<NamedWriter>>>> = const { RefCell::new(Vec::new()) };
}

/// Where a `w` file's lines go.
#[derive(Debug)]
enum Target {
	File(BlockWriter),
	/// `w /dev/stdout`: sed's own output stream, as GNU sed does, so the lines
	/// interleave with `p` output in order instead of racing it through a
	/// second open of the same file.
	Stdout,
	/// `w /dev/stderr`: sed's own error stream.
	Stderr,
	/// A file already closed: by [`flush_all`], which writes what it buffered
	/// first, or by [`discard`], which drops it.
	Closed,
}

/// A `w` file's output buffer, filled as GNU sed fills its own, so a name
/// has already written the same bytes as GNU's when another name of its file
/// closes: a block of [`block_size`] bytes, filled to the byte and written
/// when one more byte arrives. A write into an empty buffer sends its whole
/// blocks straight to the file.
#[derive(Debug)]
struct BlockWriter {
	file:   File,
	buffer: Vec<u8>,
	block:  usize,
}

impl BlockWriter {
	/// The block of a file that reports no `st_blksize`, or 0.
	const DEFAULT_BLOCK: usize = 4096;
	/// The largest block GNU sed buffers a `w` file in.
	const MAX_BLOCK: usize = 8192;

	/// The writer of `file`, which buffers it in blocks of `block` bytes.
	/// The buffer takes its block when it first holds a byte; a file the
	/// script opens takes it when it opens ([`NamedWriter::new`]).
	const fn new(file: File, block: usize) -> Self {
		Self { file, buffer: Vec::new(), block }
	}

	/// Write the buffered bytes to the file. The bytes the file takes leave
	/// the buffer even when a later write fails, so no retry writes them
	/// twice; GNU sed's file then holds the bytes before the failure, each
	/// once.
	fn write_buffer(&mut self) -> io::Result<()> {
		let mut written = 0;
		let result = loop {
			if written == self.buffer.len() {
				break Ok(());
			}
			match self.file.write(&self.buffer[written..]) {
				Ok(0) => break Err(io::ErrorKind::WriteZero.into()),
				Ok(n) => written += n,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
				Err(e) => break Err(e),
			}
		};
		self.buffer.drain(..written);
		result
	}

	/// Write the buffered bytes and close the file, surfacing errors a
	/// provider defers to close.
	fn close(mut self) -> io::Result<()> {
		self.write_buffer()?;
		self.file.close()
	}
}

/// The block of the file `path` names, read before sed opens it: the
/// file's own `st_blksize` when it exists, and its directory's when sed
/// would create it ([`block_size`]).
fn block_before_open(fs: &BlockingFs, path: &Path) -> usize {
	let blksize = match fs.metadata(path) {
		Ok(meta) => meta.blksize(),
		Err(_) => path.parent().and_then(|dir| fs.metadata(dir).ok()).and_then(|meta| meta.blksize()),
	};
	block_size(blksize)
}

/// The block for a file whose `st_blksize` is `blksize`: that size, at most
/// 8 KiB, or [`BlockWriter::DEFAULT_BLOCK`].
pub(super) fn block_size(blksize: Option<u64>) -> usize {
	match blksize {
		None | Some(0) => BlockWriter::DEFAULT_BLOCK,
		Some(size) => usize::try_from(size).map_or(BlockWriter::MAX_BLOCK, |size| size.min(BlockWriter::MAX_BLOCK)),
	}
}

impl Write for BlockWriter {
	/// Takes bytes into the buffer up to a full block, and writes a full
	/// buffer only when more bytes arrive, before it takes any of them, so a
	/// write that fails has taken none of its bytes.
	fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
		if self.buffer.len() == self.block && !bytes.is_empty() {
			self.write_buffer()?;
		}
		if !self.buffer.is_empty() {
			let taken = bytes.len().min(self.block - self.buffer.len());
			self.buffer.extend_from_slice(&bytes[..taken]);
			return Ok(taken);
		}
		let whole = bytes.len() - bytes.len() % self.block;
		if whole == 0 {
			// A writer opened outside a script takes its block here.
			self.buffer.reserve_exact(self.block);
			self.buffer.extend_from_slice(bytes);
			return Ok(bytes.len());
		}
		self.file.write(&bytes[..whole])
	}

	fn flush(&mut self) -> io::Result<()> {
		self.write_buffer()?;
		self.file.flush()
	}
}

#[derive(Debug)]
/// Writer that tracks its file name for better error messages
pub struct NamedWriter {
	/// The file name as the script spelled it.
	pub path:          PathBuf,
	target:            Target,
	pending_separator: bool,
}

impl NamedWriter {
	/// Return the writer for `path`: the one an earlier `w` or `W` opened for
	/// the same name, as GNU shares them, or a new one that truncates the file
	/// and is registered for flushing.
	///
	/// A new file's writer keeps a buffer of the file's block
	/// ([`block_size`]) until sed ends. The block is read before the file
	/// opens ([`block_before_open`]) and counts beside the `held` bytes sed
	/// holds already: past `limit` together sed does not open the file, so it
	/// neither creates nor truncates it, and fails with the error it gives a
	/// file it cannot open. Returns the writer and the bytes its buffer takes:
	/// none for a name an earlier `w` opened, and none for sed's own output
	/// and error streams.
	///
	/// `paths` resolves `path` the way the shell would open it and supplies
	/// the filesystem that opens it.
	pub fn new(
		path: PathBuf,
		paths: &ShellPaths,
		held: usize,
		limit: usize,
	) -> SedResult<(Rc<RefCell<Self>>, usize)> {
		let shared = FLUSH_LIST.with(|list| list.borrow().iter().find(|writer| writer.borrow().path == path).cloned());
		if let Some(writer) = shared {
			return Ok((writer, 0));
		}

		let cannot_open = |error: &dyn std::fmt::Display| {
			SedError::new(4, format!("couldn't open file {}: {error}", path.display()))
		};
		let (target, opened) = match DescriptorPath::parse(&path) {
			Some(DescriptorPath::Fd(STDOUT_FD)) => (Target::Stdout, 0),
			Some(DescriptorPath::Fd(STDERR_FD)) => (Target::Stderr, 0),
			_ => {
				let resolved = paths.resolve(&path);
				let block = block_before_open(paths.fs(), &resolved);
				crate::held::check_limit(held.saturating_add(block), limit)
					.map_err(|e| cannot_open(&e))?;
				let file = paths
					.fs()
					.open_with(&resolved, OpenOptions::new().create(true).write(true).truncate(true))
					.map_err(|e| {
						let e = directory_open_error(paths.fs(), &resolved, true, e);
						cannot_open(&strip_errno(&e))
					})?;
				let mut writer = BlockWriter::new(file, block);
				writer.buffer.reserve_exact(block);
				let opened = writer.buffer.capacity();
				(Target::File(writer), opened)
			},
		};

		let writer = Rc::new(RefCell::new(NamedWriter { path, target, pending_separator: false }));

		FLUSH_LIST.with(|list| list.borrow_mut().push(Rc::clone(&writer)));
		Ok((writer, opened))
	}

	/// Write a pattern record to the destination, preserving its terminator.
	pub fn write_line(
		&mut self,
		pattern: &IOChunk,
		output: &mut OutputBuffer,
		context: &ProcessingContext,
		host: &mut Host,
	) -> SedResult<()> {
		self.write_record(pattern.as_bytes(), pattern.is_terminated(), output, context, host)
	}

	/// Write the pattern space up to its first record separator, as `W` does;
	/// without one the whole pattern space, keeping its own terminator.
	pub fn write_first_line(
		&mut self,
		pattern: &IOChunk,
		output: &mut OutputBuffer,
		context: &ProcessingContext,
		host: &mut Host,
	) -> SedResult<()> {
		let bytes = pattern.as_bytes();
		match memchr::memchr(context.separator(), bytes) {
			Some(end) => self.write_record(&bytes[..end], true, output, context, host),
			None => self.write_line(pattern, output, context, host),
		}
	}

	/// Write record bytes, followed by the separator when `terminated`.
	fn write_record(
		&mut self,
		bytes: &[u8],
		terminated: bool,
		output: &mut OutputBuffer,
		context: &ProcessingContext,
		host: &mut Host,
	) -> SedResult<()> {
		let pending = &mut self.pending_separator;
		let result = match &mut self.target {
			Target::File(writer) => write_record_to(writer, bytes, terminated, context, pending),
			Target::Stdout if context.in_place => write_record_to(&mut host.stdout, bytes, terminated, context, pending),
			Target::Stdout => write_record_to(&mut SharedStdout(output), bytes, terminated, context, pending),
			Target::Stderr => write_record_to(&mut host.stderr, bytes, terminated, context, pending),
			Target::Closed => Err(std::io::Error::other("file already closed")),
		};
		result.map_err(|e| self.flush_error(&e))
	}

	/// GNU's fatal error for output this file could not take.
	fn flush_error(&self, error: &std::io::Error) -> SedError {
		SedError::new(4, format!("couldn't flush {}: {}", self.path.display(), strip_errno(error)))
	}

	/// Flush the writer and close its file, returning a descriptive error.
	///
	/// Closing explicitly surfaces errors a filesystem provider reports only
	/// when the handle closes, which dropping it would discard.
	pub fn close(&mut self) -> SedResult<()> {
		let writer = match std::mem::replace(&mut self.target, Target::Closed) {
			Target::File(writer) => writer,
			other => {
				self.target = other;
				return Ok(());
			},
		};
		writer.close().map_err(|e| self.flush_error(&e))
	}
}

/// A writer that neither [`flush_all`] nor [`discard`] closed, as after a
/// panic, still writes what it buffered when it is dropped.
impl Drop for NamedWriter {
	fn drop(&mut self) {
		if let Target::File(writer) = &mut self.target {
			let _ = writer.write_buffer();
		}
	}
}

/// Sed's output stream as a `w /dev/stdout` file writes into it, keeping a
/// missing separator of its own apart from the one sed's output lacks.
struct SharedStdout<'a>(&'a mut OutputBuffer);

impl Write for SharedStdout<'_> {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		self.0.write_unpaired(buf)?;
		Ok(buf.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		self.0.flush()
	}
}

/// Write to a `w` destination with its own missing separator.
fn write_record_to(
	writer: &mut impl Write,
	bytes: &[u8],
	terminated: bool,
	context: &ProcessingContext,
	pending_separator: &mut bool,
) -> std::io::Result<()> {
	let separator = [context.separator()];
	if *pending_separator {
		writer.write_all(&separator)?;
	}
	writer.write_all(bytes)?;
	if terminated {
		writer.write_all(&separator)?;
	}
	*pending_separator = !terminated;
	if context.unbuffered {
		writer.flush()?;
	}
	Ok(())
}

/// Flush buffered content to the files and close them, returning a
/// descriptive error. GNU sed closes them in the reverse of the order it
/// opened them, so of two names of one file the first opened writes it last;
/// it closes every file even when closing one fails, and reports the error
/// of the file opened last that failed.
// the registry is drained (not just
// iterated) so open files do not outlive the invocation on a reused thread.
pub fn flush_all() -> SedResult<()> {
	FLUSH_LIST.with(|cell| {
		let mut result = Ok(());
		for handle in cell.borrow_mut().drain(..).rev() {
			let closed = handle.borrow_mut().close();
			result = result.and(closed);
		}
		result
	})
}

/// Close the files without writing what they buffered, as SIGPIPE kills
/// GNU sed before it writes them. The registry is drained, so no later drop
/// writes those bytes either.
pub fn discard() {
	FLUSH_LIST.with(|cell| {
		for handle in cell.borrow_mut().drain(..) {
			handle.borrow_mut().target = Target::Closed;
		}
	});
}

/// Clear the thread-local writer registry. Called at builtin entry so
/// writers registered by a previous invocation on the same thread (one that
/// failed before reaching `flush_all`) cannot leak into this run.
pub fn reset() {
	FLUSH_LIST.with(|cell| cell.borrow_mut().clear());
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A `w` file's block is its `st_blksize`, at most 8 KiB; a file that
	/// reports no `st_blksize`, or 0, gets the default.
	#[test]
	fn block_is_the_files_st_blksize_at_most_8_kib() {
		for (blksize, block) in [
			(Some(131_072), 8192),
			(Some(4096), 4096),
			(Some(0), BlockWriter::DEFAULT_BLOCK),
			(None, BlockWriter::DEFAULT_BLOCK),
		] {
			assert_eq!(block_size(blksize), block, "{blksize:?}");
		}
	}

	/// A provider file that takes at most `short` bytes of its first write,
	/// fails its second, and takes each later write whole, keeping what it
	/// takes.
	#[derive(Debug)]
	struct ShortThenFailing {
		taken:  std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
		writes: std::sync::atomic::AtomicUsize,
		short:  usize,
	}

	#[async_trait::async_trait]
	impl omp_vfs::FileHandle for ShortThenFailing {
		async fn read(&self, _buf: &mut [u8]) -> io::Result<usize> {
			Ok(0)
		}

		async fn write(&self, buf: &[u8]) -> io::Result<usize> {
			let n = match self.writes.fetch_add(1, std::sync::atomic::Ordering::Relaxed) {
				0 => buf.len().min(self.short),
				1 => return Err(io::Error::other("no room")),
				_ => buf.len(),
			};
			self.taken.lock().unwrap().extend_from_slice(&buf[..n]);
			Ok(n)
		}

		async fn seek(&self, _pos: io::SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		async fn metadata(&self) -> io::Result<omp_vfs::Metadata> {
			Err(io::ErrorKind::Unsupported.into())
		}
	}

	/// When the file takes only part of a block before a write fails, the
	/// bytes it took leave the buffer, so closing writes none of them again;
	/// and a `write` that fails has taken none of its own bytes. GNU sed 4.9
	/// leaves such a file holding the bytes before the failure, each once.
	#[test]
	fn a_write_that_fails_part_way_repeats_no_byte() {
		let taken = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
		let file = File::from_handle(ShortThenFailing {
			taken:  std::sync::Arc::clone(&taken),
			writes: std::sync::atomic::AtomicUsize::new(0),
			short:  1000,
		});
		let mut writer = BlockWriter::new(file, block_size(None));
		assert_eq!(writer.block, BlockWriter::DEFAULT_BLOCK);
		let bytes: Vec<u8> = (0..4200_u32).map(|n| b'a' + u8::try_from(n % 26).unwrap()).collect();
		// 4,000 bytes wait in the buffer; the next 200 fill the block, whose
		// write the file takes 1,000 bytes of before it fails.
		assert_eq!(writer.write(&bytes[..4000]).unwrap(), 4000);
		let mut consumed = 4000;
		loop {
			match writer.write(&bytes[consumed..]) {
				Ok(0) => panic!("no write failed"),
				Ok(n) => consumed += n,
				Err(_) => break,
			}
		}
		writer.close().unwrap();
		let taken = taken.lock().unwrap();
		assert_eq!(taken.len(), consumed);
		assert!(*taken == bytes[..consumed]);
	}
}
}
pub mod processor {
// Process the files with the compiled scripts
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::{
	cell::RefCell,
	io::{self, SeekFrom},
	ops::ControlFlow,
	path::PathBuf,
	process::Command as ProcessCommand,
	rc::Rc,
};

use memchr::memchr;

use crate::host::{Host, strip_errno};

use crate::sed::{
	command::{
		Address, AppendElement, Command, CommandData, InputAction, ProcessingContext, Transliteration,
		read_buffer,
	},
	error_handling::{SedError, SedResult, invalid_reference, read_error, script_runtime_error},
	fast_io::{IOChunk, LineReader, OutputBuffer},
	fast_regex::Regex,
	in_place::InPlace,
	named_writer,
};

/// Return the specified command variant or panic.
// Example: let path = extract_variant!(command, Path);
macro_rules! extract_variant {
	($cmd:expr, $variant:ident) => {
		match &$cmd.data {
			CommandData::$variant(inner) => inner,
			_ => panic!(concat!("Expected ", stringify!($variant), " command data")),
		}
	};
}

/// Return true if the passed address matches the current I/O context.
fn match_address(
	addr: &Address,
	reader: &mut LineReader,
	pattern: &IOChunk,
	context: &mut ProcessingContext,
	host: &mut Host,
	inputs: &mut Inputs<'_>,
) -> SedResult<bool> {
	match addr {
		Address::Re(re) => re_or_saved_re(re.as_ref(), context, true)?.is_match(pattern),

		Address::Line(lineno) => Ok(context.line_number == *lineno),

		Address::Last => is_last_line(reader, context, host, inputs),

		_ => panic!("invalid address type in match_address"),
	}
}

/// Return true if the line read last is the last one: the line `$` matches,
/// after which `n` and `N` have no line to read. Like GNU, on the last line of
/// a file this opens the following operands until one holds data
/// ([`Inputs::any_left`]); with -s or -i each file ends on its own.
fn is_last_line(
	reader: &mut LineReader,
	context: &mut ProcessingContext,
	host: &mut Host,
	inputs: &mut Inputs<'_>,
) -> SedResult<bool> {
	let last_line = reader.last_line().map_err(|e| read_error(&context.input_name, &e))?;
	Ok(last_line && (context.separate || !inputs.any_left(host, context)))
}

/// Return true if the command applies to the given pattern.
fn applies(
	command: &mut Command,
	reader: &mut LineReader,
	pattern: &IOChunk,
	context: &mut ProcessingContext,
	host: &mut Host,
	inputs: &mut Inputs<'_>,
) -> SedResult<bool> {
	let result = if command.addr1.is_none() && command.addr2.is_none() {
		// No address
		true
	} else if let Some(Address::StepMatch(step)) = command.addr2 {
		// `first~step` is one address (GNU's ADDR_IS_NUM_MOD): it matches
		// by line number alone, also on a line `N` read past `first`.
		let Some(Address::Line(first)) = command.addr1 else {
			panic!("impossible address combination");
		};
		let linenum = context.line_number;
		linenum >= first && (linenum - first).is_multiple_of(step)
	} else if command.addr2.is_some() {
		range_applies(command, reader, pattern, context, host, inputs)?
	} else if let Some(addr1) = &command.addr1 {
		// Single address
		match_address(addr1, reader, pattern, context, host, inputs)?
	} else {
		// All allowed cases have been covered by the above logic.
		panic!("impossible address combination");
	};

	Ok(result != command.non_select)
}

/// Return true if the address range of `command` selects the current line,
/// updating its state as GNU sed's `match_address_p` does. A range is active
/// while `start_line` is set; `c` writes its text only when it is not.
fn range_applies(
	command: &mut Command,
	reader: &mut LineReader,
	pattern: &IOChunk,
	context: &mut ProcessingContext,
	host: &mut Host,
	inputs: &mut Inputs<'_>,
) -> SedResult<bool> {
	let linenum = context.line_number;
	let Some(addr2) = &command.addr2 else {
		panic!("impossible address combination");
	};

	let Some(start) = command.start_line else {
		// See if the range starts. A line-number start is a state, not a
		// match: the range starts on the first line at or past it (`N` can
		// pass it), unless the range already ended.
		let start_matched = match &command.addr1 {
			Some(Address::Line(n)) => {
				if command.range_closed || linenum < *n {
					return Ok(false);
				}
				linenum == *n
			},
			Some(addr1) => {
				if !match_address(addr1, reader, pattern, context, host, inputs)? {
					return Ok(false);
				}
				true
			},
			None => return Ok(false),
		};
		let ends_here = match addr2 {
			// A line-number end at or before the start ends the range on its
			// first line, which is selected only if it matched the start.
			Address::Line(n) if linenum >= *n => {
				command.range_closed = true;
				return Ok(linenum <= *n || start_matched);
			},
			// `addr1,+0` and GNU's `addr1,~0` select the first line only.
			Address::RelLine(0) | Address::StepEnd(0) => true,
			// A regex end is tested from the next line on; `,+N` and `,~N`
			// end after the start line.
			Address::Line(_) | Address::Re(_) | Address::RelLine(_) | Address::StepEnd(_) => false,
			// `$` ends the range on its first line, if that is the last one.
			_ => match_address(addr2, reader, pattern, context, host, inputs)?,
		};
		if ends_here {
			command.range_closed = true;
		} else {
			command.start_line = Some(linenum);
		}
		return Ok(true);
	};

	// The range is active: see if this line ends it. A `,+N` or `,~N` end
	// wraps, as GNU sed's unsigned line numbers do, so a huge N gives GNU's
	// output and no overflow.
	let (ends_here, selected) = match addr2 {
		// A line-number end passed over (`b`, `N`) ends the range unselected.
		Address::Line(n) => (linenum >= *n, linenum <= *n),
		Address::RelLine(n) => (linenum >= start.wrapping_add(*n), true),
		// The end is the first multiple of the step after the start.
		Address::StepEnd(n) => (linenum >= start.wrapping_add(*n).wrapping_sub(start % *n), true),
		_ => (match_address(addr2, reader, pattern, context, host, inputs)?, true),
	};
	if ends_here {
		command.start_line = None;
		command.range_closed = true;
	}
	Ok(selected)
}

/// Write the specified chunk to the output for a given processing context.
fn write_chunk(
	output: &mut OutputBuffer,
	context: &ProcessingContext,
	chunk: &IOChunk,
) -> std::io::Result<()> {
	output.write_chunk(chunk)?;

	if context.unbuffered {
		output.flush()?;
	}

	Ok(())
}

/// Return a reference to the current or the saved RE if the RE is None.
/// Update the saved RE to RE, noting whether an address supplied it.
fn re_or_saved_re<'a>(
	regex: Option<&Rc<Regex>>,
	context: &'a mut ProcessingContext,
	from_address: bool,
) -> SedResult<&'a Regex> {
	if let Some(re) = regex {
		// Share the compiled RE rather than cloning it: a cloned `Regex` gets a
		// fresh, empty match cache, so every line would rebuild it from scratch.
		if !context.saved_regex.as_ref().is_some_and(|saved| Rc::ptr_eq(saved, re)) {
			context.saved_regex = Some(Rc::clone(re));
		}
		context.saved_regex_from_address = from_address;
		// Return a reference into context.saved_regex.
		Ok(context.saved_regex.as_deref().unwrap())
	} else if let Some(saved_re) = context.saved_regex.as_deref() {
		// We already have one: just borrow it.
		Ok(saved_re)
	} else {
		script_runtime_error(context, "no previous regular expression")
	}
}

#[cfg(unix)]
fn shell_command(cmd: &[u8], host: &Host) -> io::Result<ProcessCommand> {
	use std::os::unix::ffi::OsStrExt as _;

	let mut c = ProcessCommand::new("sh");
	c.arg("-c").arg(std::ffi::OsStr::from_bytes(cmd));
	// `output()` captures the child's stdio instead of inheriting the TUI's.
	c.current_dir(host.native_cwd()?);
	c.env_clear().envs(host.env());
	// On Linux `sh` gets the OOM adjustment and the nice value of tool processes.
	crate::host::tool_process(&mut c, None, crate::host::ToolEnv::Cleared);
	Ok(c)
}

#[cfg(windows)]
fn shell_command(cmd: &[u8], host: &Host) -> io::Result<ProcessCommand> {
	let mut c = ProcessCommand::new("cmd.exe");
	c.arg("/C").arg(std::str::from_utf8(cmd).map_err(io::Error::other)?);
	c.current_dir(host.native_cwd()?);
	c.env_clear().envs(host.env());
	Ok(c)
}

// Fallback if the target OS is neither Windows nor UNIX-like
#[cfg(not(any(unix, windows)))]
fn shell_command(_cmd: &[u8], _host: &Host) -> io::Result<ProcessCommand> {
	Err(omp_vfs::unsupported("the 'e' command requires a platform shell"))
}

/// The bytes the shell's command line takes while sed starts the child
/// ([`shell_command`]): `Command` keeps its own copy of the command, on Unix
/// as a C string (the command and a NUL), and on Windows as the argument's
/// string, beside which the spawn builds the whole command line in UTF-16,
/// where quoting at most doubles each unit of the command and adds two
/// quotes (std's `make_command_line`). The program and its flag (`sh -c`,
/// `cmd.exe /C`) are a few bytes of their own and are not counted.
fn command_copy(cmd: &[u8]) -> usize {
	if cfg!(windows) {
		let units = cmd.len().saturating_mul(2).saturating_add(2);
		cmd.len().saturating_add(units.saturating_mul(size_of::<u16>()))
	} else {
		cmd.len().saturating_add(1)
	}
}

/// Run `cmd` through the platform shell for `e` or `s///e` and return its
/// standard output, which sed then holds beside `beside` bytes it holds
/// already (the pattern space, which for `e` alone and `s///e` is the
/// command, the hold space, the input held whole and the lines `R` queued).
/// The copy of the command the child's command line takes
/// ([`command_copy`]) is counted beside them before it is made, and dropped
/// once the child runs. Once the copy, or then the output, passes the room
/// they leave in [`ProcessingContext::input_limit`], sed fails with the
/// named error ([`space_error`]): before the shell starts, or with the child
/// killed, before it writes or keeps any of the output. For `e` alone and
/// `s///e` GNU sed also holds the output beside the pattern space that holds
/// the command as it reads it (sed 4.9 sed/execute.c:1358-1378 and
/// :1146-1156, `str_append (&s_accum, buf, n)`).
fn shell_output(
	cmd: &[u8],
	beside: usize,
	host: &Host,
	context: &ProcessingContext,
) -> SedResult<Vec<u8>> {
	if command_copy(cmd) > room(beside, context.input_limit) {
		return Err(space_error(context));
	}
	let mut bytes = Vec::new();
	let read = shell_command(cmd, host).and_then(|mut shell| {
		// The streams of `output()`; the child's stderr is not kept.
		let mut child = shell
			.stdin(std::process::Stdio::null())
			.stdout(std::process::Stdio::piped())
			.stderr(std::process::Stdio::null())
			.spawn()?;
		// The copy of the command is not needed once the child runs.
		drop(shell);
		crate::host::lower_tool_priority(child.id());
		let read = match child.stdout.take() {
			Some(mut stdout) => {
				crate::held::read_to_end(&mut stdout, &mut bytes, room(beside, context.input_limit))
			},
			None => Ok(0),
		};
		if read.is_err() {
			let _ = child.kill();
		}
		child.wait()?;
		read
	});
	match read {
		// The output keeps no more than its bytes: the read reserved room ahead.
		Ok(_) => {
			bytes.shrink_to_fit();
			Ok(bytes)
		},
		Err(error) if crate::held::is_too_long(&error) => Err(space_error(context)),
		Err(_) => Err(SedError::new(4, "error in subprocess")),
	}
}

/// Drop one trailing record separator from shell output that replaces the
/// pattern space, as GNU sed does: the newline, or NUL under -z; a carriage
/// return stays. cmd.exe ends its lines with CRLF.
fn trim_line_end(output: &mut Vec<u8>, separator: u8) {
	if cfg!(windows) && separator == b'\n' && output.ends_with(b"\r\n") {
		output.truncate(output.len() - 2);
	} else if output.last() == Some(&separator) {
		output.pop();
	}
}

/// Perform the specified RE replacement in the provided pattern space.
fn substitute(
	pattern: &mut IOChunk,
	command: &Command,
	context: &mut ProcessingContext,
	output: &mut OutputBuffer,
	host: &mut Host,
) -> SedResult<()> {
	let sub = extract_variant!(command, Substitution);
	// GNU compiles an address regex without its groups and checks them only
	// when an `s//` first reuses it.
	if sub.regex.is_none() && context.saved_regex_from_address {
		let groups = context.saved_regex.as_ref().map_or(0, |saved| saved.captures_len() - 1);
		if sub.replacement.max_group_number > groups {
			return script_runtime_error(context, invalid_reference(sub.replacement.max_group_number));
		}
		context.saved_regex_from_address = false;
	}
	// Everything sed holds counts against one limit, each buffer by the
	// memory it keeps: the result is charged against the room left beside
	// the pattern space, the hold space, the input held whole and the append
	// queue, before each replacement is appended. `:a;s/.*/&&/;ba` fails once
	// the old pattern space and its double no longer fit together. A result
	// that passes the room only for the spare capacity sed keeps asks for it
	// back ([`give_back`]) and is built again.
	let mut gave_back = false;
	let (mut result, last_end) = loop {
		let room = room(held_beside(pattern.held_len(), context), context.input_limit);
		let mut too_long = false;
		let regex = re_or_saved_re(sub.regex.as_ref(), context, false)?;
		let text = pattern.as_bytes();

		// Leave untouched lines borrowed. Copy unmatched spans only when a
		// replacement is actually selected (not for every preceding match).
		let mut result = Vec::new();
		let mut last_end = 0;
		let mut replaced = false;
		// Appends the text before a match and makes room for its replacement,
		// `replacement` bytes; false, with nothing appended, past `room`.
		let mut before_match =
			|result: &mut Vec<u8>, start: usize, end: usize, replacement: usize| {
			if !grow_within(result, (start - last_end).saturating_add(replacement), room) {
				return false;
			}
			replaced = true;
			result.extend_from_slice(&text[last_end..start]);
			last_end = end;
			true
		};

		let single = sub.occurrence == 1 && !sub.global;
		let needs_groups = sub.replacement.max_group_number != 0;
		let subst_result = if single && !needs_groups {
			regex.find(pattern).map(|matched| {
				if let Some(m) = matched {
					let replacement = sub.replacement.len_match(&m);
					if before_match(&mut result, m.start(), m.end(), replacement) {
						sub.replacement.apply_match(&m, &mut result);
					} else {
						too_long = true;
					}
				}
			})
		} else if single {
			regex.captures(pattern).and_then(|matched| {
				if let Some(caps) = matched {
					let m = caps.get(0).unwrap();
					if before_match(
						&mut result,
						m.start(),
						m.end(),
						sub.replacement.len_captures(&caps),
					) {
						sub.replacement.apply_captures(&caps, &mut result);
					} else {
						too_long = true;
					}
				}
				Ok(())
			})
		} else {
			let mut count = 0;
			regex.visit_captures(pattern, needs_groups, |caps| {
				count += 1;
				// `Ng` replaces the Nth match and every later one (GNU).
				if count == sub.occurrence || (sub.global && count > sub.occurrence) {
					let m = caps.get(0).unwrap();
					if !before_match(
						&mut result,
						m.start(),
						m.end(),
						sub.replacement.len_captures(&caps),
					) {
						too_long = true;
						return Ok(ControlFlow::Break(()));
					}
					sub.replacement.apply_captures(&caps, &mut result);
				}
				Ok(if !sub.global && count == sub.occurrence {
					ControlFlow::Break(())
				} else {
					ControlFlow::Continue(())
				})
			})
		};
		subst_result?;
		// The case writer gives the bytes charged for each replacement
		// (`len_match`, `len_captures` count them as it gives them), so the
		// result never takes more than its room.
		crate::held::keep_within(
			result.capacity() <= room,
			format_args!("a replacement took {} bytes of a room of {room}", result.capacity()),
		);
		if !too_long && (!replaced || grow_within(&mut result, text.len() - last_end, room)) {
			if !replaced {
				return Ok(());
			}
			break (result, last_end);
		}
		if gave_back || !give_back(pattern, context) {
			return Err(space_error(context));
		}
		gave_back = true;
	};
	result.extend_from_slice(&pattern.as_bytes()[last_end..]);
	pattern.set_bytes(result, pattern.is_terminated());

	if sub.execute {
		// The command, now the pattern space, is held beside its output. The
		// spare capacity sed keeps is given back first: the read of the
		// output cannot go on once the command is killed.
		give_back(pattern, context);
		let beside = held_beside(pattern.held_len(), context);
		let mut shell_out = shell_output(pattern.as_bytes(), beside, host, context)?;
		trim_line_end(&mut shell_out, context.separator());
		pattern.set_bytes(shell_out, pattern.is_terminated());
	}

	// `p` and `w` write the pattern space before the check after each
	// command: check first, so no pattern space past the limit is written.
	// The result and the output of the `e` flag's command are charged against
	// the room before they are kept, so this check is a guard only. GNU sed
	// fails as it reads that output, before either write (sed 4.9
	// sed/execute.c:1156 `str_append`, :1176-1179).
	if sub.print_flag || sub.write_file.is_some() {
		check_held(pattern.held_len(), context)?;
	}
	if sub.print_flag {
		write_chunk(output, context, pattern)?;
	}
	if let Some(writer) = &sub.write_file {
		writer.borrow_mut().write_line(pattern, output, context, host)?;
	}
	context.substitution_made = true;
	Ok(())
}

/// Apply the specified transliteration in the provided pattern space. The
/// result is built only when a character changes, at its exact length,
/// which is charged against the room left beside what sed holds
/// ([`room`]), once more after sed gives back the spare capacity it keeps
/// ([`give_back`]): past it the named error, before anything is allocated.
fn transliterate(
	pattern: &mut IOChunk,
	trans: &Transliteration,
	context: &mut ProcessingContext,
) -> SedResult<()> {
	let bytes = pattern.as_bytes();
	let mut len = bytes.len();
	let mut changed = false;
	for chunk in bytes.utf8_chunks() {
		for ch in chunk.valid().chars() {
			let mapped = trans.lookup(ch);
			if mapped != ch {
				changed = true;
				len = len - ch.len_utf8() + mapped.len_utf8();
			}
		}
	}
	if !changed {
		return Ok(());
	}
	let mut result = Vec::new();
	let fits = |result: &mut Vec<u8>, pattern: &IOChunk, context: &ProcessingContext| {
		let room = room(held_beside(pattern.held_len(), context), context.input_limit);
		grow_within(result, len, room)
	};
	if !fits(&mut result, pattern, context)
		&& !(give_back(pattern, context) && fits(&mut result, pattern, context))
	{
		return Err(space_error(context));
	}
	let bytes = pattern.as_bytes();
	let mut chunk_start = 0;
	let mut last_end = 0;
	for chunk in bytes.utf8_chunks() {
		for (offset, ch) in chunk.valid().char_indices() {
			let mapped = trans.lookup(ch);
			if mapped != ch {
				let start = chunk_start + offset;
				result.extend_from_slice(&bytes[last_end..start]);
				result.extend_from_slice(mapped.encode_utf8(&mut [0; 4]).as_bytes());
				last_end = start + ch.len_utf8();
			}
		}
		chunk_start += chunk.valid().len() + chunk.invalid().len();
	}
	result.extend_from_slice(&bytes[last_end..]);
	pattern.set_bytes(result, pattern.is_terminated());
	Ok(())
}

/// Output any data queued for output at the end of the cycle. `r` copies its
/// file in a chunk ([`read_buffer`]) held beside the pattern space
/// (`pattern`), the hold space and what sed holds beside them, the queue
/// among it: when a chunk would pass the limit, sed first gives back the
/// spare capacity it keeps ([`give_back`]).
fn flush_appends(
	output: &mut OutputBuffer,
	pattern: &mut IOChunk,
	context: &mut ProcessingContext,
) -> SedResult<()> {
	let limit = context.input_limit;
	let copies = context.append_elements.iter().any(|elem| matches!(elem, AppendElement::Path(_)));
	let chunk = read_buffer(limit);
	if copies && held_beside(pattern.held_len(), context).saturating_add(chunk) > limit {
		give_back(pattern, context);
	}
	let beside = held_beside(pattern.held_len(), context);
	// The separator the output lacks comes first, also for a file `r` cannot
	// read.
	if !context.append_elements.is_empty() {
		output.flush_pending_separator()?;
	}
	for elem in &context.append_elements {
		match elem {
			AppendElement::Text(text) => {
				output.write_raw(text.as_bytes())?;
			},
			AppendElement::Path(path) => {
				let resolved = context.paths.resolve(path);
				output.copy_file(context.paths.fs(), &resolved, path, beside, limit)?;
			},
			AppendElement::Line(line) => {
				output.write_raw(line)?;
			},
		}
	}
	if context.unbuffered && !context.append_elements.is_empty() {
		output.flush()?;
	}
	context.append_elements.clear();
	context.queued_held = 0;
	Ok(())
}

/// The most bytes of `l`'s text [`list`] keeps before it writes them.
const LIST_PIECE: usize = 4096;

/// List the passed pattern space in unambiguous form. As GNU sed does, in the
/// C and the C.UTF-8 locale alike, each byte that is not printable ASCII is an
/// escape: a character of several bytes is the octal escape of each (`é` is
/// `\303\251`), and a newline of the pattern space is `\n`. Each folded piece
/// and the final `$` end with the record separator. A `max_width` of 0 folds
/// nothing.
///
/// The text can be four times as long as the pattern space, so it is
/// written in pieces: it is kept in one buffer, sized once, of at most
/// [`LIST_PIECE`] bytes and no more than `room`, the room left beside what
/// sed holds. An escape or a marker (the fold's `\`, the final `$`) that
/// would pass the piece first writes what the buffer holds; with a piece
/// shorter than an escape, each is written as it is made, as GNU sed writes
/// each escape (sed 4.9 sed/execute.c:954).
fn list(output: &mut OutputBuffer, line: &IOChunk, max_width: usize, room: usize) -> SedResult<()> {
	if line.is_empty() && !line.is_terminated() {
		return Ok(());
	}

	let bytes = line.as_bytes();
	let piece = LIST_PIECE.min(room);
	// The whole text is at most four bytes for each byte and the `$`: the
	// buffer never grows past it, nor past the piece.
	let mut buffer = Vec::with_capacity(piece.min(bytes.len().saturating_mul(4).saturating_add(1)));
	// Bytes of the output line so far, written or still in `buffer`.
	let mut width = 0;
	for &byte in bytes {
		let (escape, len) = list_escape(byte);
		if max_width > 0 && width + len + 1 > max_width {
			list_push(output, &mut buffer, piece, b"\\")?;
			output.write_owned_content(&buffer, true)?;
			buffer.clear();
			width = 0;
		}
		list_push(output, &mut buffer, piece, &escape[..len])?;
		width += len;
	}
	list_push(output, &mut buffer, piece, b"$")?;
	output.write_owned_content(&buffer, true)?;
	// The text kept stays within the room and a piece, markers counted.
	crate::held::keep_within(
		buffer.capacity() <= room && buffer.capacity() <= LIST_PIECE,
		format_args!("l kept {} bytes of its text in a room of {room}", buffer.capacity()),
	);
	Ok(())
}

/// The text `l` makes of `byte`, and its length: the byte itself, a named
/// escape (`\n`), or `\` and three octal digits.
const fn list_escape(byte: u8) -> ([u8; 4], usize) {
	let named = match byte {
		b'\x07' => b'a',
		b'\x08' => b'b',
		b'\n' => b'n',
		b'\x0b' => b'v',
		b'\x0c' => b'f',
		b'\\' => b'\\',
		b'\r' => b'r',
		b'\t' => b't',
		b' '..=b'~' => return ([byte, 0, 0, 0], 1),
		_ => return ([b'\\', b'0' + (byte >> 6), b'0' + ((byte >> 3) & 7), b'0' + (byte & 7)], 4),
	};
	([b'\\', named, 0, 0], 2)
}

/// Puts `text` of `l`'s output in `buffer`, which keeps at most `piece`
/// bytes: what the buffer holds is written first when `text` would pass the
/// piece, and `text` longer than the piece is written as it is.
fn list_push(
	output: &mut OutputBuffer,
	buffer: &mut Vec<u8>,
	piece: usize,
	text: &[u8],
) -> SedResult<()> {
	if buffer.len() + text.len() > piece {
		output.write_raw(buffer)?;
		buffer.clear();
		if text.len() > piece {
			output.write_raw(text)?;
			return Ok(());
		}
	}
	buffer.extend_from_slice(text);
	Ok(())
}

/// GNU sed's exit status when a command cannot grow the pattern or hold
/// space. GNU sed 4.9: sed/execute.c:153 `resize_line` grows a space with
/// `REALLOC` (basicdefs.h:36, `xnrealloc`), whose failure calls `xalloc_die`
/// (lib/xmalloc.c:85-86), which exits with `exit_failure`
/// (lib/xalloc-die.c:34), `EXIT_FAILURE` (lib/exitfail.c:24), 1.
const EXIT_SPACE: i32 = 1;

/// The error of a command that would grow what sed holds past
/// [`ProcessingContext::input_limit`], named for the input it was reading,
/// with GNU sed's status for a space it cannot grow ([`EXIT_SPACE`]).
fn space_error(context: &ProcessingContext) -> SedError {
	let error = crate::held::TooLong { limit: context.input_limit };
	SedError::new(EXIT_SPACE, format!("{}: {error}", context.input_name.display()))
}

/// Everything sed holds at one time counts against one limit,
/// [`ProcessingContext::input_limit`], each buffer by the memory it keeps
/// (its capacity): the pattern and hold spaces, the input files held whole
/// ([`ProcessingContext::input_held`]), the append queue ([`queue_held`]),
/// the buffers of the files the script keeps open
/// ([`ProcessingContext::io_held`]) and the text a command builds (`s`, `y`,
/// `G`, `H`, `N`, `g`, `h`, `x`, the output of `e`). This is the room a
/// command has for what it builds while `held` bytes are held beside it.
const fn room(held: usize, limit: usize) -> usize {
	limit.saturating_sub(held)
}

/// What sed holds beside a command's result: `pattern` bytes of the
/// pattern space's own, the hold space and what sed holds beside the
/// spaces ([`held_apart`]).
fn held_beside(pattern: usize, context: &ProcessingContext) -> usize {
	pattern
		.saturating_add(context.hold.content.capacity())
		.saturating_add(held_apart(context))
}

/// What sed holds beside the pattern and hold spaces: the input held whole,
/// the append queue and the buffers of the files the script keeps open.
fn held_apart(context: &ProcessingContext) -> usize {
	context
		.input_held
		.saturating_add(queue_held(context))
		.saturating_add(context.io_held)
}

/// What the append queue keeps: the buffers its entries own
/// ([`ProcessingContext::queued_held`]) and its slots, each the size of an
/// entry, the spare ones too.
fn queue_held(context: &ProcessingContext) -> usize {
	context.queued_held.saturating_add(
		context
			.append_elements
			.capacity()
			.saturating_mul(std::mem::size_of::<AppendElement>()),
	)
}

/// The lines a pending `N` holds, by the memory they keep.
fn prepend_held(context: &ProcessingContext) -> usize {
	context
		.input_action
		.as_ref()
		.and_then(|action| action.prepend.as_ref())
		.map_or(0, Vec::capacity)
}

/// What sed holds beside the next input line: the lines a pending `N`
/// holds, the hold space, the input held whole and the append queue.
fn line_beside(context: &ProcessingContext) -> usize {
	held_beside(prepend_held(context), context)
}

/// Gives back the spare capacity the hold space, a pending `N`'s lines and
/// the append queue keep; true if sed then holds less beside the next line
/// ([`line_beside`]).
fn give_back_beside(context: &mut ProcessingContext) -> bool {
	let before = line_beside(context);
	context.hold.content.shrink_to_fit();
	let action = context.input_action.as_mut();
	if let Some(prepend) = action.and_then(|action| action.prepend.as_mut()) {
		prepend.shrink_to_fit();
	}
	context.append_elements.shrink_to_fit();
	line_beside(context) < before
}

/// Gives back the spare capacity the pattern space keeps, and what
/// [`give_back_beside`] gives back: a command refused only for memory kept
/// and not used tries once more. True if sed then holds less.
fn give_back(pattern: &mut IOChunk, context: &mut ProcessingContext) -> bool {
	let before = pattern.held_len().saturating_add(line_beside(context));
	pattern.shrink_to_fit();
	give_back_beside(context);
	pattern.held_len().saturating_add(line_beside(context)) < before
}

/// The pattern space's own buffer, with room made in it for `more` bytes
/// past its text, against the room beside the hold space, the input held
/// whole and the append queue, once more after sed gives back the spare
/// capacity it keeps ([`give_back`]); past that room the named error. A line
/// borrowed from an input file held whole is first copied into a buffer of
/// its own (`IOChunk::fields_mut`), so the room is checked before that copy
/// is made: past it nothing is copied.
fn pattern_within<'p>(
	pattern: &'p mut IOChunk<'_>,
	more: usize,
	context: &mut ProcessingContext,
) -> SedResult<(&'p mut Vec<u8>, &'p mut bool)> {
	let len = pattern.as_bytes().len();
	let fits = |context: &ProcessingContext| {
		len.saturating_add(more) <= room(held_beside(0, context), context.input_limit)
	};
	if !fits(context) && !(give_back(pattern, context) && fits(context)) {
		return Err(space_error(context));
	}
	let room = room(held_beside(0, context), context.input_limit);
	// The copy `fields_mut` makes of a borrowed line fits the room.
	crate::held::keep_within(
		len <= room,
		format_args!("a line of {len} bytes copied into a room of {room}"),
	);
	let (content, terminated) = pattern.fields_mut();
	if !grow_within(content, more, room) {
		return Err(space_error(context));
	}
	Ok((content, terminated))
}

/// Makes room in the hold space for `more` bytes past its text, against the
/// room beside the pattern space and what sed holds beside the spaces
/// ([`held_apart`]), once more after sed gives back the spare capacity it
/// keeps ([`give_back`]); past that room the named error.
fn grow_hold(pattern: &mut IOChunk, more: usize, context: &mut ProcessingContext) -> SedResult<()> {
	let fits = |pattern: &IOChunk, context: &mut ProcessingContext| {
		let beside = pattern.held_len().saturating_add(held_apart(context));
		let room = room(beside, context.input_limit);
		grow_within(&mut context.hold.content, more, room)
	};
	if fits(pattern, context) || (give_back(pattern, context) && fits(pattern, context)) {
		Ok(())
	} else {
		Err(space_error(context))
	}
}

/// Makes room in the append queue for one more entry whose own buffer keeps
/// `payload` bytes (the path `r` copies, the line `R` read; none for `a`'s
/// shared text): the entry's slot and its buffer are charged against the
/// room beside the pattern space, the hold space, the input held whole and
/// the queue, once more after sed gives back the spare capacity it keeps
/// ([`give_back`]); past that room the named error, before the queue grows.
/// The queue's slots grow geometrically, but never past the room.
fn queue_within(
	pattern: &mut IOChunk,
	payload: usize,
	context: &mut ProcessingContext,
) -> SedResult<()> {
	let fits = |pattern: &IOChunk, context: &mut ProcessingContext| {
		let room = room(held_beside(pattern.held_len(), context), context.input_limit);
		let queue = &mut context.append_elements;
		if queue.len() < queue.capacity() {
			return payload <= room;
		}
		let slots = queue
			.capacity()
			.max(4)
			.min(room.saturating_sub(payload) / std::mem::size_of::<AppendElement>());
		if slots == 0 {
			return false;
		}
		queue.reserve_exact(slots);
		true
	};
	if fits(pattern, context) || (give_back(pattern, context) && fits(pattern, context)) {
		Ok(())
	} else {
		Err(space_error(context))
	}
}

/// Makes room in `text`, which a command builds, for `more` bytes: its
/// length and its capacity are charged against `room`. The capacity grows
/// geometrically but never past `room`, and a capacity kept past `room` is
/// given back; false, with nothing allocated, once the length would pass
/// it.
fn grow_within(text: &mut Vec<u8>, more: usize, room: usize) -> bool {
	let need = text.len().saturating_add(more);
	if need > room {
		return false;
	}
	if text.capacity() > room {
		text.shrink_to(room);
	}
	if need > text.capacity() {
		let capacity = need.max(text.capacity().saturating_mul(2)).min(room);
		text.reserve_exact(capacity - text.len());
	}
	true
}

/// Fails once sed holds more than the limit after a command: `pattern`
/// bytes of the pattern space's own beside the hold space, the input held
/// whole and the append queue ([`held_beside`]).
fn check_held(pattern: usize, context: &ProcessingContext) -> SedResult<()> {
	if held_beside(pattern, context) > context.input_limit {
		Err(space_error(context))
	} else {
		Ok(())
	}
}

#[allow(clippy::cognitive_complexity)]
/// Process a single input file
fn process_file(
	commands: Option<Rc<RefCell<Command>>>,
	reader: &mut LineReader,
	output: &mut OutputBuffer,
	context: &mut ProcessingContext,
	host: &mut Host,
	inputs: &mut Inputs<'_>,
) -> SedResult<()> {
	let separator = context.separator();

	// Loop over the input lines as pattern space.
	// A failed read, a line past the limit among them, is GNU sed's `panic
	// ("read error on %s: %s")`. A line read from a stream is held beside
	// the hold space, the append queue and the lines an `N` holds
	// ([`line_beside`]; a stream holds no input whole), once more after they
	// give back their spare capacity.
	'lines: while let Some(mut pattern) = reader
		.get_line_giving_back(line_beside(context), context.input_limit, || {
			give_back_beside(context).then(|| line_beside(context))
		})
		.map_err(|e| read_error(&context.input_name, &e))?
	{
		// snapshot-backed input never
		// touches the (cancel-aware) stdin reader, so poll the host cancel
		// flag here to keep long file runs abortable.
		if host.is_cancelled() {
			break;
		}
		context.line_number += 1;
		context.substitution_made = false;
		// Set the script command from which to start.
		let mut current: Option<Rc<RefCell<Command>>> =
			if let Some(action) = context.input_action.take() {
				// Continue processing the `n` or `N` command.
				if let Some(mut combined_lines) = action.prepend {
					// The lines held grow against the room beside the line read,
					// the hold space, the input held and the append queue, once
					// more after sed gives back the spare capacity it keeps.
					let (more, limit) = (1 + pattern.as_bytes().len(), context.input_limit);
					let fits = |lines: &mut Vec<u8>, pattern: &IOChunk, ctx: &ProcessingContext| {
						grow_within(lines, more, room(held_beside(pattern.held_len(), ctx), limit))
					};
					if !fits(&mut combined_lines, &pattern, context)
						&& !(give_back(&mut pattern, context)
							&& fits(&mut combined_lines, &pattern, context))
					{
						return Err(space_error(context));
					}
					combined_lines.push(separator);
					combined_lines.extend_from_slice(pattern.as_bytes());
					pattern.set_bytes(combined_lines, pattern.is_terminated());
				}
				action.next_command
			} else {
				// Start from the script top.
				commands.clone()
			};

		// Loop over script commands.
		while let Some(command_rc) = current.take() {
			let mut command = command_rc.borrow_mut();

			// GNU runs `0r` where it stands in the script, on line 1 only (of
			// the run, or of each file with -s or -i), and writes its file at
			// once: a cycle that ends before it, or an input without a line,
			// writes none.
			if command.code == 'r'
				&& matches!(command.addr1, Some(Address::Line(0)))
				&& command.addr2.is_none()
			{
				if context.line_number == 1 {
					let path = extract_variant!(command, Path);
					// Its file comes in a chunk ([`read_buffer`]) held beside the
					// pattern space and all sed holds, as `r` copies in
					// [`flush_appends`]: past the limit sed first gives back the
					// spare capacity it keeps.
					let limit = context.input_limit;
					let chunk = read_buffer(limit);
					if held_beside(pattern.held_len(), context).saturating_add(chunk) > limit {
						give_back(&mut pattern, context);
					}
					let beside = held_beside(pattern.held_len(), context);
					let paths = &context.paths;
					output.copy_file(paths.fs(), &paths.resolve(path), path, beside, limit)?;
				}
				current.clone_from(&command.next);
				continue;
			}

			if !applies(&mut command, reader, &pattern, context, host, inputs)? {
				// Advance to next command
				current.clone_from(&command.next);
				continue;
			}

			match command.code {
				'{' => {
					// Block begin; start processing the enclosed ones.
					let body = extract_variant!(command, BranchTarget);
					current.clone_from(body);
					continue;
				},
				'}' => {
					// Block end: continue with the block's patched next.
				},
				'a' => {
					// Write the text to standard output at a later point. The
					// entry's slot is charged before the queue grows; the text is
					// the script's, shared.
					let text = extract_variant!(command, Text);
					queue_within(&mut pattern, 0, context)?;
					context
						.append_elements
						.push(AppendElement::Text(text.clone()));
				},
				'b' => {
					// Branch to the specified label or end if none is given.
					let target = extract_variant!(command, BranchTarget);
					if target.is_some() {
						// New command to execute
						current.clone_from(target);
						continue;
					}
					// Branch to the end of the script.
					break;
				},
				'c' => {
					// When no range is active (a single address, a negated
					// `c`, a `first~step` one, or a range that ended on this
					// line) replace the pattern space with the text; within
					// a range delete it. Then start the next cycle, as GNU
					// sed does. The end of a file does not end a range.
					pattern.clear();
					let range_end = matches!(command.addr2, Some(Address::StepMatch(_)))
						|| command.start_line.is_none();
					if range_end {
						let text = extract_variant!(command, Text);
						output.write_script_text(text)?;
					}
					break;
				},
				'd' => {
					// Delete the pattern space and start the next cycle.
					pattern.clear();
					break;
				},
				'e' => {
					let shell_cmd = extract_variant!(command, Text);
					// The command's output is held beside the pattern space, the
					// hold space, the input held whole and the append queue, which
					// give back their spare capacity first: the read of the output
					// cannot go on once the command is killed.
					give_back(&mut pattern, context);
					let beside = held_beside(pattern.held_len(), context);
					if shell_cmd.is_empty() {
						// Replace the pattern space with the output of running it.
						let mut shell_out = shell_output(pattern.as_bytes(), beside, host, context)?;
						trim_line_end(&mut shell_out, separator);
						pattern.set_bytes(shell_out, pattern.is_terminated());
					} else {
						// Output the command's output before the end-of-cycle print.
						let shell_out = shell_output(shell_cmd.as_bytes(), beside, host, context)?;
						output.write_raw(&shell_out)?;
					}
				},
				'D' => {
					// Delete the first record and restart without reading input.
					if let Some(pos) = memchr(separator, pattern.as_bytes()) {
						let (s, _) = pattern.fields_mut();
						s.drain(..=pos);
						current.clone_from(&commands);
						continue;
					}
					// Same as d
					pattern.clear();
					break;
				},
				'F' => {
					// Output the input file name, `-` for standard input.
					output.write_owned_content(context.input_name.as_os_str().as_encoded_bytes(), true)?;
				},
				'g' => {
					// Replace pattern with the contents of the hold space, in the
					// pattern buffer emptied first: the copy is charged against
					// the room beside the hold space, the input held and the
					// append queue.
					pattern.clear();
					let (pat_content, pat_terminated) =
						pattern_within(&mut pattern, context.hold.content.len(), context)?;
					pat_content.extend_from_slice(&context.hold.content);
					*pat_terminated = context.hold.terminated;
				},
				'G' => {
					// Append a separator followed by hold space contents: the
					// pattern space grows against the room beside the hold space,
					// the input held and the append queue, checked before a line
					// borrowed from an input file held whole is copied.
					let (pat_content, pat_terminated) =
						pattern_within(&mut pattern, 1 + context.hold.content.len(), context)?;
					pat_content.push(separator);
					pat_content.extend_from_slice(&context.hold.content);
					*pat_terminated = context.hold.terminated;
				},
				'h' => {
					// Replace hold with the contents of the pattern space, reusing
					// the hold buffer.
					context.hold.content.clear();
					// The copy is charged against the room beside the pattern
					// space, the input held and the append queue.
					let len = pattern.as_bytes().len();
					grow_hold(&mut pattern, len, context)?;
					context.hold.content.extend_from_slice(pattern.as_bytes());
					context.hold.terminated = pattern.is_terminated();
				},
				'H' => {
					// Append a separator followed by the pattern space contents:
					// the hold space grows against the room beside the pattern
					// space, the input held and the append queue.
					let more = 1 + pattern.as_bytes().len();
					grow_hold(&mut pattern, more, context)?;
					context.hold.content.push(separator);
					context.hold.content.extend_from_slice(pattern.as_bytes());
					context.hold.terminated = pattern.is_terminated();
				},
				'i' => {
					// Write text to standard output.
					let text = extract_variant!(command, Text);
					output.write_script_text(text)?;
				},
				'l' => {
					// `l`'s text is kept within the room beside what sed holds.
					let width = *extract_variant!(command, Number);
					let room = room(held_beside(pattern.held_len(), context), context.input_limit);
					list(output, &pattern, width, room)?;
				},
				'n' => {
					// Print the pattern space first: looking for the next line
					// waits on a pipe, whose writer may wait for this line
					// (`sed -u n`).
					if !context.quiet {
						write_chunk(output, context, &pattern)?;
					}
					// With no next line, end the script without printing the
					// pattern space again.
					if is_last_line(reader, context, host, inputs)? {
						pattern.clear();
						break;
					}
					// Go on with the next command once the next line is read in
					// its place, as for `N`; the queued text comes before it.
					flush_appends(output, &mut pattern, context)?;
					context.input_action = Some(InputAction {
						next_command: command.next.clone(),
						terminated:   pattern.is_terminated(),
						prepend:      None,
					});
					reader.recycle(pattern);
					continue 'lines;
				},
				'N' => {
					// With no next line GNU sed ends the script: the pattern
					// space is printed as it is, then the text `a` or `r` queued.
					// Like `$`, this looks past the following operands.
					if is_last_line(reader, context, host, inputs)? {
						break;
					}
					flush_appends(output, &mut pattern, context)?;
					// A line borrowed from an input file held whole is copied
					// within the room left.
					let prepend = std::mem::take(pattern_within(&mut pattern, 0, context)?.0);
					// Append a separator and the next record.
					// Rather than reading input here, which would result
					// in a double borrow on reader, modify the action
					// to perform when the next line is read. This cycle's
					// `pattern` is discarded, so move its buffer instead of
					// copying the accumulated pattern space each time.
					context.input_action = Some(InputAction {
						next_command: command.next.clone(),
						terminated:   pattern.is_terminated(),
						prepend:      Some(prepend),
					});
					continue 'lines;
				},
				'p' => {
					write_chunk(output, context, &pattern)?;
				},
				'P' => {
					let line = pattern.as_bytes();
					if let Some(pos) = memchr(separator, line) {
						output.write_owned_content(&line[..pos], true)?;
					} else {
						write_chunk(output, context, &pattern)?;
					}
				},
				'q' => {
					// Quit after printing the pattern space.
					// After an unreadable input GNU exits 2, whatever the code.
					if host.exit_code() != 2 {
						host.fail(*extract_variant!(command, Number) as i32);
					}
					context.stop_processing = true;
					break;
				},
				'Q' => {
					// Quit without printing the pattern space or queued appends.
					// After an unreadable input GNU exits 2, whatever the code.
					if host.exit_code() != 2 {
						host.fail(*extract_variant!(command, Number) as i32);
					}
					context.stop_processing = true;
					return Ok(());
				},
				'r' => {
					// Copy the file to standard output at a later point. The
					// entry's slot and its copy of the path are charged before the
					// queue grows.
					let path = extract_variant!(command, Path);
					queue_within(&mut pattern, path.as_os_str().len(), context)?;
					let path = path.clone();
					context.queued_held = context.queued_held.saturating_add(path.capacity());
					context.append_elements.push(AppendElement::Path(path));
				},
				'R' => {
					// Queue the file's next line, if any, for output at the end of
					// the cycle. The line is read beside what sed holds, then it
					// and its slot are charged before the queue grows. The file's
					// read buffer counts from its open until it closes at its end.
					let source = extract_variant!(command, LineSource);
					let beside = held_beside(pattern.held_len(), context);
					let buffer = source.borrow().buffer();
					let line = source.borrow_mut().next_line(host, separator, beside, || {
						let gave_back = give_back(&mut pattern, context);
						gave_back.then(|| held_beside(pattern.held_len(), context))
					})?;
					let io_held = context.io_held.saturating_sub(buffer);
					context.io_held = io_held.saturating_add(source.borrow().buffer());
					if let Some(line) = line {
						queue_within(&mut pattern, line.capacity(), context)?;
						context.queued_held = context.queued_held.saturating_add(line.capacity());
						context.append_elements.push(AppendElement::Line(line));
					}
				},
				's' => {
					substitute(&mut pattern, &command, context, output, host)?;
				},
				't' if !context.substitution_made => { /* Do nothing. */ },
				't' => {
					// Branch to the specified label or end if none is given
					// if a substitution was made since last cycle or t.
					let target = extract_variant!(command, BranchTarget);
					context.substitution_made = false;
					if target.is_some() {
						// New command to execute
						current.clone_from(target);
						continue;
					}
					// Branch to the end of the script.
					break;
				},
				'w' => {
					// Append the pattern space to the specified file.
					let writer = extract_variant!(command, NamedWriter);
					writer.borrow_mut().write_line(&pattern, output, context, host)?;
				},
				'W' => {
					// Append the pattern space's first line to the specified file.
					let writer = extract_variant!(command, NamedWriter);
					writer.borrow_mut().write_first_line(&pattern, output, context, host)?;
				},
				'x' => {
					// Exchange the contents of the pattern and hold spaces. A
					// line borrowed from an input file held whole is copied
					// within the room left.
					let (pat_content, pat_terminated) = pattern_within(&mut pattern, 0, context)?;

					// Swap terminators if hold space is logically non-empty.
					if !context.hold.content.is_empty() || context.hold.terminated {
						std::mem::swap(pat_terminated, &mut context.hold.terminated);
					}
					std::mem::swap(pat_content, &mut context.hold.content);
				},
				'y' => {
					let trans = extract_variant!(command, Transliteration);
					transliterate(&mut pattern, trans, context)?;
				},
				'z' => {
					// Clear the pattern contents, but preserve termination state
					// so automatic printing still emits an empty record.
					pattern.copy_bytes(b"", pattern.is_terminated());
				},
				':' => {
					// Branch target; do nothing.
				},
				'=' => {
					// Output current line number.
					output.write_line_number(context.line_number)?;
				},
				// The compilation should supply only valid codes.
				_ => panic!("invalid command code"),
			} // match
			// No command leaves the spaces past the limit together.
			check_held(pattern.held_len(), context)?;
			// Advance to next command.
			current.clone_from(&command.next);
		}

		if !context.quiet {
			write_chunk(output, context, &pattern)?;
		}

		flush_appends(output, &mut pattern, context)?;
		reader.recycle(pattern);

		if context.stop_processing {
			// `q` ends the last line written, as GNU sed does.
			output.flush_pending_separator()?;
			break;
		}
	}

	Ok(())
}

/// Finish a pending `N` when there is no next record; `n` printed its pattern
/// space already.
fn finish_pending_input(output: &mut OutputBuffer, context: &mut ProcessingContext) -> SedResult<()> {
	if let Some(action) = context.input_action.take()
		&& let Some(prepend) = action.prepend
		&& !context.quiet
	{
		output.write_owned_content(&prepend, action.terminated)?;
	}

	Ok(())
}

/// Mark all address ranges non-active (and 0-starting ones as active).
fn reset_latched_address_ranges(range_commands: &mut [Rc<RefCell<Command>>]) {
	for cmd_rc in range_commands.iter() {
		let mut cmd = cmd_rc.borrow_mut();

		cmd.range_closed = false;
		cmd.start_line =
            // Check for address-spec line 0 pre-latch extension.
            if let Some(addr1) = &cmd.addr1 && matches!(addr1, Address::Line(0)) {
                Some(0)
            } else {
                None
            };
	}
}

/// The input operands after the current file. Like GNU, sed opens an operand
/// only when the run reaches it, or when a `$`, `n` or `N` on the last line
/// of the file before asks whether input follows ([`Self::any_left`]).
pub struct Inputs<'p> {
	paths: std::slice::Iter<'p, PathBuf>,
	/// The input that lookahead opened: the first operand after the current
	/// file that holds data.
	next:  Option<(&'p PathBuf, LineReader<'static>)>,
}

impl<'p> Inputs<'p> {
	fn new(files: &'p [PathBuf]) -> Self {
		Self { paths: files.iter(), next: None }
	}

	/// Open the input the run reaches next: the one lookahead opened, or else
	/// the next operand that opens. As in GNU, an unreadable operand prints
	/// "can't read", sets exit status 2 and the run goes on; a directory ends
	/// the run, and -i refuses it.
	fn open_next(
		&mut self,
		host: &mut Host,
		context: &ProcessingContext,
	) -> SedResult<Option<(&'p PathBuf, LineReader<'static>)>> {
		if let Some(next) = self.next.take() {
			return Ok(Some(next));
		}
		for path in self.paths.by_ref() {
			// GNU reads `-` as the standard input only when not editing in place.
			let path = crate::sed::fast_io::input_operand(path, context.in_place);
			match LineReader::open_with_host(path, host, context.separator(), context.unbuffered) {
				Ok(reader) => return Ok(Some((path, reader))),
				Err(e) if e.kind() == io::ErrorKind::IsADirectory => {
					return Err(if context.in_place {
						SedError::new(4, format!("couldn't edit {}: not a regular file", path.display()))
					} else {
						read_error(path, &e)
					});
				},
				Err(e) => host.error(cant_read(path, &e), 2),
			}
		}
		Ok(None)
	}

	/// Return true if input follows the current file, as GNU's `$` test reads
	/// it (`last_file_with_data_p`): open the following operands until one
	/// holds data, which the run then reads next. An empty file and a
	/// directory read as no data; an unreadable operand prints "can't read"
	/// and sets exit status 2 here, where GNU opens it. Like GNU, `F` then
	/// names the last operand tried. The file kept holds no line until the
	/// run reaches it ([`LineReader::reach`]): a regular file tells that it
	/// holds data by its size, and is read only then; a file that streams
	/// keeps what this reads of it in its read buffer.
	fn any_left(&mut self, host: &mut Host, context: &mut ProcessingContext) -> bool {
		if self.next.is_some() {
			return true;
		}
		for path in self.paths.by_ref() {
			// GNU reads `-` as the standard input only when not editing in place.
			let path = crate::sed::fast_io::input_operand(path, context.in_place);
			// GNU names the input before it opens it, so `F` names the last
			// one tried, also one without data or one that did not open.
			context.input_name.clone_from(path);
			match LineReader::open_with_host(path, host, context.separator(), context.unbuffered) {
				// GNU reads one byte, and a read error reads as the end of
				// the file.
				Ok(mut reader) => {
					if !reader.last_line().unwrap_or(true) {
						self.next = Some((path, reader));
						return true;
					}
				},
				Err(e) if e.kind() == io::ErrorKind::IsADirectory => {},
				Err(e) => host.error(cant_read(path, &e), 2),
			}
		}
		false
	}
}

/// GNU's report of an input operand that did not open.
fn cant_read(path: &std::path::Path, error: &io::Error) -> String {
	format!("can't read {}: {}", path.display(), strip_errno(error))
}

/// Process all input files
pub fn process_all_files(
	commands: Option<Rc<RefCell<Command>>>,
	files: Vec<PathBuf>,
	context: &mut ProcessingContext,
	host: &mut Host,
) -> SedResult<()> {
	// the context streams are never a
	// terminal, so upstream's stdout-tty check for auto-unbuffered output is
	// dropped; `-u` alone controls flushing.

	let mut in_place =
		InPlace::new_with_stdout(context.clone(), host.stdout_clone(), host.stdout_is_regular_file());
	let mut inputs = Inputs::new(&files);
	let mut first = true;

	while let Some((path, mut reader)) = inputs.open_next(host, context)? {
		let resolved_path = host.resolve(path);
		let output = in_place.begin(&resolved_path, path)?;

		if context.separate || first {
			first = false;
			context.line_number = 0;
			reset_latched_address_ranges(&mut context.range_commands);

			// Reset hold space for separate file processing
			context.hold.content.clear();
			context.hold.terminated = true;
		}

		context.input_name.clone_from(path);
		// Held whole: this file alone. A regular file opened for sed is read
		// only now that sed reaches it, and whole only within the room left
		// beside the hold space, the append queue and the lines a pending `N`
		// holds ([`line_beside`]; no input is held between passes), else it
		// streams: no file is loaded past the limit and charged after. A file
		// that lookahead opens after it holds no line until it is reached
		// ([`Inputs::any_left`]): a regular one is unread, one that streams
		// keeps its read buffer only. The lines a pending `N` holds count in
		// the check too.
		let room = room(line_beside(context), context.input_limit);
		reader.reach(room).map_err(|e| read_error(&context.input_name, &e))?;
		context.input_held = reader.held();
		check_held(prepend_held(context), context)?;
		process_file(commands.clone(), &mut reader, output, context, host, &mut inputs)?;
		// A cancelled run stopped inside this file: what it read so far must
		// not replace the whole file.
		if context.in_place && host.is_cancelled() {
			break;
		}

		// Under -u GNU reads without a buffer, so the byte a `$` test peeked
		// at is gone from the input, as it is from a pipe here; then the
		// one unread byte stays read.
		if context.stop_processing && !context.unbuffered {
			// The shared stdin offset must point just past the last consumed
			// record, also when lookahead opened stdin after this file. Pipes
			// cannot return buffered bytes.
			let next = inputs.next.as_ref().map(|(path, reader)| (*path, reader));
			for (path, reader) in std::iter::once((path, &reader)).chain(next) {
				let unread = reader.unread_bytes();
				if crate::sed::fast_io::reads_stdin(path) && unread != 0 {
					let _ = host.stdin.file().seek(SeekFrom::Current(-(unread as i64)));
				}
			}
		}
		// A pending `n` or `N` at the end of a file goes on into the next input.
		if context.input_action.is_some() && (context.separate || !inputs.any_left(host, context)) {
			finish_pending_input(output, context)?;
		}

		in_place.end()?;
		// The pass over this file is done: the next pass counts its own file.
		context.input_held = 0;

		if context.stop_processing {
			break;
		}
	}

	// Flush all output files
	named_writer::flush_all()?;

	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::sed::command::ByteSpace;

	/// Contract: the pattern and hold spaces count by the memory they keep,
	/// not by their length: a hold space of 1 byte in a buffer of 100 and a
	/// pattern space of 1 byte in a buffer of 50 hold 150 bytes.
	#[test]
	fn the_spaces_count_by_the_memory_they_keep() {
		let mut hold = Vec::with_capacity(100);
		hold.push(b'h');
		let context = ProcessingContext {
			hold: ByteSpace { content: hold, terminated: true },
			..Default::default()
		};
		let mut pattern = IOChunk::new_from_str("p");
		pattern.fields_mut().0.reserve_exact(49);
		assert_eq!((pattern.held_len(), held_beside(pattern.held_len(), &context)), (50, 150));
	}
}
}
pub mod script_char_provider {
// Provide the script contents character by character
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

#[derive(Debug)]
pub struct ScriptCharProvider {
	line:         Vec<char>,
	pos:          usize,
	/// The byte offset of each character and of the line's end, built once
	/// for a line that is not ASCII; in an ASCII line a position is its byte
	/// offset. Every command's location reads it, and a script of 100,000
	/// blocks on one line would otherwise count its bytes once a command.
	byte_offsets: Option<Box<[usize]>>,
}

impl ScriptCharProvider {
	pub fn new(line_string: &str) -> Self {
		let line: Vec<char> = line_string.chars().collect();
		let byte_offsets = if line_string.is_ascii() {
			None
		} else {
			let mut offsets = Vec::with_capacity(line.len() + 1);
			offsets.extend(line_string.char_indices().map(|(i, _)| i));
			offsets.push(line_string.len());
			Some(offsets.into_boxed_slice())
		};
		Self { line, pos: 0, byte_offsets }
	}

	/// Advances to the next character, if not at end of line.
	pub fn advance(&mut self) {
		if self.pos < self.line.len() {
			self.pos += 1;
		}
	}

	/// Retreats current position by specified number or to beginning.
	pub fn retreat(&mut self, n: usize) {
		self.pos = self.pos.saturating_sub(n);
	}

	/// Sets new current position.
	pub fn set_position(&mut self, pos: usize) {
		self.pos = pos;
	}

	/// Returns the current character. Panics if out of bounds.
	pub fn current(&self) -> char {
		self.line[self.pos]
	}

	/// Returns true if at the end of the line.
	pub fn eol(&self) -> bool {
		self.pos >= self.line.len()
	}

	/// Advances the position past any whitespace characters.
	pub fn eat_spaces(&mut self) {
		while self.pos < self.line.len() && self.line[self.pos].is_whitespace() {
			self.pos += 1;
		}
	}

	/// Advances the position past any blanks: spaces and tabs, the only
	/// characters GNU sed skips inside a command (`p #c`, `s/a/b/ g`, `b
	/// label`).
	pub fn eat_blanks(&mut self) {
		while self.pos < self.line.len() && matches!(self.line[self.pos], ' ' | '\t') {
			self.pos += 1;
		}
	}

	/// Advances past ASCII whitespace, which GNU sed skips between commands;
	/// it reads any other character, such as a no-break space, as a command.
	pub fn eat_ascii_spaces(&mut self) {
		while self.pos < self.line.len() && matches!(self.line[self.pos], ' ' | '\t' | '\x0b' | '\x0c' | '\r') {
			self.pos += 1;
		}
	}

	/// Return current position
	pub fn get_pos(&self) -> usize {
		self.pos
	}

	/// Returns the UTF-8 byte offset of the current position; GNU counts script bytes.
	pub fn byte_pos(&self) -> usize {
		let pos = self.pos.min(self.line.len());
		match &self.byte_offsets {
			Some(offsets) => offsets[pos],
			None => pos,
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn test_basic_navigation() {
		let mut provider = ScriptCharProvider::new("abc");
		assert_eq!(provider.get_pos(), 0);
		assert_eq!(provider.current(), 'a');
		provider.advance();
		assert_eq!(provider.get_pos(), 1);
		assert_eq!(provider.current(), 'b');
		provider.advance();
		assert_eq!(provider.get_pos(), 2);
		assert_eq!(provider.current(), 'c');
		provider.advance();
		assert_eq!(provider.get_pos(), 3);
		assert!(provider.eol());
	}

	#[test]
	#[should_panic]
	fn test_current_panics_out_of_bounds() {
		let mut provider = ScriptCharProvider::new("x");
		provider.advance(); // now at end
		provider.current(); // should panic
	}

	#[test]
	fn test_eat_spaces() {
		let mut provider = ScriptCharProvider::new("   xyz");
		provider.eat_spaces();
		assert_eq!(provider.current(), 'x');
	}

	#[test]
	fn test_eol_on_empty() {
		let provider = ScriptCharProvider::new("");
		assert!(provider.eol());
	}

	#[test]
	fn test_eat_spaces_mixed() {
		let mut provider = ScriptCharProvider::new("  \t\nabc");
		provider.eat_spaces();
		assert_eq!(provider.current(), 'a');
	}

	#[test]
	fn test_retreat_normal() {
		let mut chars = ScriptCharProvider::new("abcdef");
		chars.pos = 4; // simulate position at 'e'
		chars.retreat(2);

		assert_eq!(chars.get_pos(), 2);
		assert_eq!(chars.current(), 'c');
	}

	#[test]
	fn test_retreat_to_start() {
		let mut chars = ScriptCharProvider::new("abcdef");
		chars.pos = 3; // simulate position at 'd'
		chars.retreat(5); // retreat more than current pos

		assert_eq!(chars.get_pos(), 0);
		assert_eq!(chars.current(), 'a');
	}

	#[test]
	fn test_retreat_zero() {
		let mut chars = ScriptCharProvider::new("abcdef");
		chars.pos = 2; // at 'c'
		chars.retreat(0); // retreat by 0

		assert_eq!(chars.get_pos(), 2);
		assert_eq!(chars.current(), 'c');
	}
}
}
pub mod script_line_provider {
//! Provide the script contents line by line
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis
//
// This file is part of the uutils sed package.
// It is licensed under the MIT License.
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

use std::{
	fmt,
	io::{self, BufRead, BufReader},
	path::PathBuf,
};

use crate::openfile::OpenFile;
use crate::{
	host::{ShellPaths, strip_errno},
	sed::{
		error_handling::{ScriptOrigin, SedError, SedResult, directory_open_error},
		script_char_provider::ScriptCharProvider,
	},
};

#[derive(Debug, PartialEq)]
/// The specification of a script: through a string or a file
pub enum ScriptValue {
	StringVal(String),
	PathVal(PathBuf),
}

/// The provider of script lines across all specified scripts
/// Scripts can be specified to sed as files or as strings.
pub struct ScriptLineProvider {
	sources:         Vec<ScriptValue>,
	state:           State,
	stdin:           Option<OpenFile>,
	paths:           ShellPaths,
	/// String expressions opened so far; GNU numbers them from 1.
	expressions:     usize,
	/// GNU-style origin of the current line, kept after the scripts run out.
	origin:          ScriptOrigin,
	/// Bytes of the current string expression before the current line.
	line_start:      usize,
	/// Bytes of the current line, including its newline.
	line_len:        usize,
	/// Whether the current line ended with a newline.
	line_terminated: bool,
	/// True once every script source has been read.
	exhausted:       bool,
	/// The most bytes a script line may hold
	/// ([`ProcessingContext::input_limit`]): past it the read fails.
	pub input_limit:  usize,
}

/// Encapsulation of the script line provider's state
enum State {
	NotStarted, // Processing has not yet started
	Active {
		index:       usize,
		reader:      Box<dyn BufRead>, // Object on which read_line is called
		line_number: usize,            // Current line number
	},
	Done, // All scripts have been processed
}

impl ScriptLineProvider {
	/// Construct the script provider from the specified script sources
	#[cfg(test)]
	pub fn new(sources: Vec<ScriptValue>) -> Self {
		Self::with_parts(sources, None, ShellPaths::default())
	}

	/// Constructs a provider with the builtin stdin stream.
	pub fn with_stdin(sources: Vec<ScriptValue>, stdin: OpenFile, paths: ShellPaths) -> Self {
		Self::with_parts(sources, Some(stdin), paths)
	}

	fn with_parts(sources: Vec<ScriptValue>, stdin: Option<OpenFile>, paths: ShellPaths) -> Self {
		Self {
			sources,
			state: State::NotStarted,
			stdin,
			paths,
			expressions: 0,
			origin: ScriptOrigin::default(),
			line_start: 0,
			line_len: 0,
			line_terminated: false,
			exhausted: false,
			input_limit: crate::held::DEFAULT_LIMIT,
		}
	}

	/// Returns the GNU-style origin of the current script line.
	pub fn origin(&self) -> &ScriptOrigin {
		&self.origin
	}

	/// Returns whether the current line ended with a newline.
	pub fn line_terminated(&self) -> bool {
		self.line_terminated
	}

	/// Returns GNU's `char` count at `line`: expression bytes read, counting the
	/// current character when `consumed`, or the whole expression once the
	/// scripts are exhausted.
	pub fn char_offset(&self, line: &ScriptCharProvider, consumed: bool) -> usize {
		if self.exhausted {
			return self.line_start + self.line_len;
		}
		self.line_start + line.byte_pos() + usize::from(consumed && !line.eol())
	}

	/// Returns GNU's `char` count once the current line and its newline are read.
	pub fn line_end_offset(&self) -> usize {
		self.line_start + self.line_len
	}

	/// Returns GNU's `char` count when a command's delimiter would be the
	/// newline ending the current line: the newline, plus the character after
	/// it unless that is another newline or the end of the source. `None` when
	/// the line has no newline.
	pub fn newline_delimiter_offset(&mut self) -> Option<usize> {
		if !self.line_terminated {
			return None;
		}
		let next = match &mut self.state {
			State::Active { reader, .. } => reader.fill_buf().ok().and_then(|bytes| bytes.first().copied()),
			_ => None,
		};
		Some(self.line_end_offset() + usize::from(next.is_some_and(|byte| byte != b'\n')))
	}

	/// Returns where GNU locates script errors it finds at run time: char 0 of
	/// the last expression, or the line after the last newline of the last file.
	pub fn end_origin(&self) -> String {
		match &self.origin {
			ScriptOrigin::Expression(_) => self.origin.describe(0),
			ScriptOrigin::File(name, line) => {
				ScriptOrigin::File(name.clone(), (line + usize::from(self.line_terminated)).max(1)).describe(0)
			},
		}
	}

	/// Return the currently processed script line number.
	pub fn get_line_number(&self) -> usize {
		match &self.state {
			State::Active { line_number, .. } => *line_number,
			_ => 0,
		}
	}

	/// Return the next script line to process across all scripts.
	pub fn next_line(&mut self) -> SedResult<Option<String>> {
		loop {
			let next_index = match self.state {
				State::NotStarted => 0,
				State::Active { index, .. } => {
					if let Some(line) = self.next_line_in_source()? {
						return Ok(Some(line));
					}
					index + 1
				},
				State::Done => return Ok(None),
			};
			self.advance_source(next_index)?;
		}
	}

	/// Return the next line of the current script source, or `None` at its end.
	pub fn next_line_in_source(&mut self) -> SedResult<Option<String>> {
		let State::Active { reader, line_number, .. } = &mut self.state else {
			return Ok(None);
		};
		// A script line is input held: past the limit the read fails.
		let mut held = Vec::new();
		let bytes = crate::held::read_until(reader, b'\n', &mut held, self.input_limit)?;
		if bytes == 0 {
			return Ok(None);
		}
		// `BufRead::read_line`'s error for a line that is not UTF-8.
		let mut line = String::from_utf8(held).map_err(|_| {
			io::Error::new(io::ErrorKind::InvalidData, "stream did not contain valid UTF-8")
		})?;
		*line_number += 1;
		self.line_start += self.line_len;
		self.line_len = bytes;
		if let ScriptOrigin::File(_, file_line) = &mut self.origin {
			*file_line = *line_number;
		}
		// Remove trailing newline
		self.line_terminated = line.ends_with('\n');
		if self.line_terminated {
			line.pop();
		}
		Ok(Some(line))
	}

	// Move to the next available script source.
	fn advance_source(&mut self, next_index: usize) -> SedResult<()> {
		if next_index >= self.sources.len() {
			self.state = State::Done;
			self.exhausted = true;
			return Ok(());
		}

		self.line_start = 0;
		self.line_len = 0;
		self.line_terminated = false;
		let reader: Box<dyn BufRead> = match &self.sources[next_index] {
			ScriptValue::StringVal(s) => {
				self.expressions += 1;
				self.origin = ScriptOrigin::Expression(self.expressions);
				Box::new(BufReader::new(std::io::Cursor::new(s.clone())))
			},
			ScriptValue::PathVal(p) => {
				self.origin = ScriptOrigin::File(p.to_string_lossy().into(), 0);
				if p.as_os_str() == "-" {
					Box::new(BufReader::new(self.stdin.as_ref().expect("stdin stream missing").clone()))
				} else {
					let fs = self.paths.fs();
					let resolved = self.paths.resolve(p);
					// GNU reads a directory as an empty script.
					match fs.open(&resolved).map_err(|e| directory_open_error(fs, &resolved, false, e)) {
						Ok(file) if file.metadata().is_ok_and(|meta| meta.is_dir()) => Box::new(io::empty()),
						Ok(file) => Box::new(BufReader::new(file)),
						Err(e) if e.kind() == io::ErrorKind::IsADirectory => Box::new(io::empty()),
						Err(e) => {
							return Err(SedError::new(
								4,
								format!("couldn't open file {}: {}", p.display(), strip_errno(&e)),
							));
						},
					}
				}
			},
		};
		self.state = State::Active { index: next_index, reader, line_number: 0 };

		Ok(())
	}
}

impl fmt::Debug for State {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			State::NotStarted => f.debug_struct("NotStarted").finish(),
			State::Done => f.debug_struct("Done").finish(),
			State::Active { index, line_number, .. } => f
				.debug_struct("Active")
				.field("index", index)
				.field("line_number", line_number)
				.finish_non_exhaustive(),
		}
	}
}

#[cfg(test)]
impl ScriptLineProvider {
	pub fn with_active_state(input_name: &str, line_number: usize) -> Self {
		Self {
			state: State::Active {
				line_number,
				index: 0,
				reader: Box::new(BufReader::new(std::io::Cursor::new(Vec::<u8>::new()))),
			},
			origin: ScriptOrigin::File(input_name.into(), line_number),
			..Self::with_parts(vec![], None, ShellPaths::default())
		}
	}
}

#[cfg(test)]
mod tests {
	use std::io::Write;

	use tempfile::NamedTempFile;

	use super::*;

	#[test]
	fn test_string_source() {
		let input = vec![
			ScriptValue::StringVal("line one\nline two\n".to_string()),
			ScriptValue::StringVal("line three".to_string()),
		];
		let mut provider = ScriptLineProvider::new(input);

		let mut lines = Vec::new();
		while let Some(line) = provider.next_line().unwrap() {
			lines.push(line.trim_end().to_string());
		}

		assert_eq!(lines, vec!["line one", "line two", "line three"]);
	}

	#[test]
	fn test_file_source() {
		let mut temp_file = NamedTempFile::new().unwrap();
		writeln!(temp_file, "file line 1").unwrap();
		writeln!(temp_file, "file line 2").unwrap();

		let input = vec![ScriptValue::PathVal(temp_file.path().to_path_buf())];
		let mut provider = ScriptLineProvider::new(input);

		let mut lines = Vec::new();
		while let Some(line) = provider.next_line().unwrap() {
			lines.push(line.trim_end().to_string());
		}

		assert_eq!(lines, vec!["file line 1", "file line 2"]);
	}

	#[cfg(windows)]
	#[test]
	fn test_file_source_resolves_msys_drive_alias() {
		let mut temp_file = NamedTempFile::new().unwrap();
		writeln!(temp_file, "aliased line 1").unwrap();
		writeln!(temp_file, "aliased line 2").unwrap();

		let native = temp_file.path().to_string_lossy().replace('\\', "/");
		let (drive, tail) = native
			.split_once(":/")
			.unwrap_or_else(|| panic!("expected drive-qualified temp path, got {native:?}"));
		let alias = format!("/{}/{}", drive.to_ascii_lowercase(), tail);

		let input = vec![ScriptValue::PathVal(PathBuf::from(alias))];
		let mut provider = ScriptLineProvider::new(input);

		let mut lines = Vec::new();
		while let Some(line) = provider.next_line().unwrap() {
			lines.push(line.trim_end().to_string());
		}

		assert_eq!(lines, vec!["aliased line 1", "aliased line 2"]);
	}

	#[test]
	fn test_mixed_source() {
		let mut temp_file = NamedTempFile::new().unwrap();
		writeln!(temp_file, "file line 1").unwrap();
		writeln!(temp_file, "file line 2").unwrap();
		let temp_file2 = NamedTempFile::new().unwrap();

		let input = vec![
			ScriptValue::PathVal(temp_file.path().to_path_buf()),
			ScriptValue::StringVal("script line 1".to_string()),
			ScriptValue::PathVal(temp_file.path().to_path_buf()),
			ScriptValue::StringVal(String::new()),
			ScriptValue::PathVal(temp_file2.path().to_path_buf()),
			ScriptValue::StringVal("other script line 1".to_string()),
		];
		let mut provider = ScriptLineProvider::new(input);

		let mut lines = Vec::new();
		while let Some(line) = provider.next_line().unwrap() {
			lines.push(line.trim_end().to_string());
		}

		assert_eq!(lines, vec![
			"file line 1",
			"file line 2",
			"script line 1",
			"file line 1",
			"file line 2",
			"other script line 1",
		]);
	}

	#[test]
	fn test_getters() {
		let input = vec![
			ScriptValue::StringVal("l1\nl2\n".to_string()),
			ScriptValue::StringVal("l3".to_string()),
		];
		let mut provider = ScriptLineProvider::new(input);

		if let Some(line) = provider.next_line().unwrap() {
			assert_eq!(line.trim(), "l1");
			assert_eq!(provider.get_line_number(), 1);
			assert_eq!(provider.origin(), &ScriptOrigin::Expression(1));
		} else {
			panic!("Expected a line");
		}

		if let Some(line) = provider.next_line().unwrap() {
			assert_eq!(line.trim(), "l2");
			assert_eq!(provider.get_line_number(), 2);
			assert_eq!(provider.origin(), &ScriptOrigin::Expression(1));
		} else {
			panic!("Expected a line");
		}

		if let Some(line) = provider.next_line().unwrap() {
			assert_eq!(line.trim(), "l3");
			assert_eq!(provider.get_line_number(), 1);
			assert_eq!(provider.origin(), &ScriptOrigin::Expression(2));
		} else {
			panic!("Expected a line");
		}
	}
}
}

use std::{collections::HashMap, ffi::OsString, io::Write, path::PathBuf};

use clap::{Arg, ArgMatches, Command, arg};

use crate::host::{Host, ShellPaths, Utility, format_usage, matches_parser};
use crate::sed::error_handling::{SedError, SedResult};

use crate::sed::{
	command::{ProcessingContext, ByteSpace},
	processor::process_all_files,
	script_line_provider::ScriptValue,
};

const ABOUT: &str = "Stream editor for filtering and transforming text";
const USAGE: &str = "sed [OPTION]... [script] [file]...";

// the upstream process entry point
// (which printed help to the process stdout and called `std::process::exit`)
// is replaced by this plain function; argument parsing, the no-args help
// path, and exit-code mapping live in the crate-level `run` wrapper.
fn sed_main(matches: &ArgMatches, host: &mut Host) -> SedResult<()> {
	let (scripts, files) = get_scripts_files(matches)?;
	let mut context = build_context(matches, host.paths());
	context.utf8 = crate::locale::ctype_is_utf8(host);
	context.input_limit = host.input_limit();

	let executable = compiler::compile_with_stdin(scripts, &mut context, host.stdin.file().clone())?;
	// GNU compiles the script first; -i with no operand has nothing to edit.
	if files.is_empty() {
		return Err(SedError::new(4, "no input files"));
	}
	process_all_files(executable, files, &mut context, host)?;
	Ok(())
}

// normalize the BSD/macOS `sed -i ''` idiom before clap parsing,
// following uu-stat's `rewrite_bsd_invocation` precedent.
/// Normalize GNU's attached `-i` backup suffixes and BSD's empty backup
/// suffix. GNU sed's `-i` takes its optional suffix only when directly
/// attached, so a separate non-empty token must stay a script/file operand;
/// scanning stops at `--`.
fn normalize_args(argv: Vec<OsString>) -> Vec<OsString> {
	let mut out = Vec::with_capacity(argv.len());
	let mut iter = argv.into_iter().peekable();
	// argv[0] is the command name; never rewritten.
	if let Some(first) = iter.next() {
		out.push(first);
	}
	let mut past_separator = false;
	while let Some(arg) = iter.next() {
		if !past_separator {
			if arg == "--" {
				past_separator = true;
			} else if is_in_place_flag(&arg) && iter.peek().is_some_and(|next| next.is_empty()) {
				// BSD `-i ''` means in-place without a backup, matching GNU
				// bare `-i`; the empty token would otherwise become SCRIPT.
				out.push(arg);
				iter.next();
				continue;
			} else if let Some(s) = arg.to_str()
				&& let Some(suffix) = s.strip_prefix("-i")
				&& !suffix.is_empty()
				&& !suffix.starts_with('=')
			{
				out.push(format!("-i={suffix}").into());
				continue;
			}
		}
		out.push(arg);
	}
	out
}

/// Whether `arg` is a clap-supported short-flag cluster ending in `-i`.
fn is_in_place_flag(arg: &OsString) -> bool {
	let Some(cluster) = arg.to_str().and_then(|arg| arg.strip_prefix('-')) else {
		return false;
	};
	let Some(prefix) = cluster.strip_suffix('i') else {
		return false;
	};

	!cluster.is_empty()
		&& !cluster.starts_with('-')
		&& prefix
			.chars()
			.all(|flag| matches!(flag, 'a' | 'E' | 'r' | 'n' | 's' | 'u' | 'z'))
}

#[allow(clippy::cognitive_complexity)]
fn uu_app() -> Command {
	let util_name = "sed";

	Command::new(util_name)
		.version("0.1.1")
		.about(ABOUT)
		.override_usage(format_usage(USAGE))
		.args_override_self(true)
		.infer_long_args(true)
		.args([
			arg!([script] "Script to execute if not otherwise provided."),
			Arg::new("file")
				.help("Input files")
				.value_parser(clap::value_parser!(PathBuf))
				.num_args(0..),
			Arg::new("all-output-files")
				.long("all-output-files")
				.short('a')
				.help("Create or truncate all output files before processing.")
				.action(clap::ArgAction::SetTrue),
			arg!(--debug "Annotate program execution."),
			Arg::new("regexp-extended")
				.short('E')
				.long("regexp-extended")
				.short_alias('r')
				.help("Use extended regular expressions.")
				.action(clap::ArgAction::SetTrue),
			arg!(-e --expression <SCRIPT> "Add script to executed commands.")
				.action(clap::ArgAction::Append),
			// Access with .get_many::<PathBuf>("file")
			Arg::new("script-file")
				.short('f')
				.long("script-file")
				.help("Specify script file.")
				.value_parser(clap::value_parser!(PathBuf))
				.action(clap::ArgAction::Append),
			Arg::new("follow-symlinks")
				.long("follow-symlinks")
				.help("Follow symlinks when processing in place.")
				.action(clap::ArgAction::SetTrue),
			// Access with .get_one::<String>("in-place")
			Arg::new("in-place")
				.short('i')
				.long("in-place")
				.help("Edit files in place, making a backup if SUFFIX is supplied.")
				.num_args(0..=1)
				// Patched: GNU sed only accepts the backup suffix attached
				// (`-i.bak`, `--in-place=.bak`); without this clap would eat
				// the following script/file operand as the suffix.
				.require_equals(true)
				.default_missing_value(""),
			// Access with .get_one::<u32>("line-length")
			arg!(-l --length <NUM> "Specify the 'l' command line-wrap length.")
				.value_parser(clap::value_parser!(u32)),
			arg!(-n --quiet "Suppress automatic printing of pattern space.").aliases(["silent"]),
			arg!(--posix "Disable non-POSIX extensions."),
			arg!(-s --separate "Consider files as separate rather than as a long stream."),
			arg!(--sandbox "Operate in a sandbox by disabling e/r/w commands."),
			arg!(-u --unbuffered "Load minimal input data and flush output buffers regularly."),
			Arg::new("null-data")
				.short('z')
				.long("null-data")
				.help("Separate lines by NUL characters.")
				.action(clap::ArgAction::SetTrue),
		])
}

// Iterate through script and file arguments specified in matches and
// return vectors of all scripts and input files in the specified order.
// If no script is specified fail with "missing script" error.
fn get_scripts_files(matches: &ArgMatches) -> SedResult<(Vec<ScriptValue>, Vec<PathBuf>)> {
	let mut indexed_scripts: Vec<(usize, ScriptValue)> = Vec::new();
	let mut files: Vec<PathBuf> = Vec::new();

	let script_through_options =
        // The specification of a script: through a string or a file.
        matches.contains_id("expression") || matches.contains_id("script-file");

	if script_through_options {
		// Second and third POSIX usage cases; clap script arg is actually an input file
		// sed [-En] -e script [-e script]... [-f script_file]... [file...]
		// sed [-En] [-e script]... -f script_file [-f script_file]... [file...]
		if let Some(val) = matches.get_one::<String>("script") {
			files.push(PathBuf::from(val.to_owned()));
		}
	} else {
		// First POSIX spec usage case; script is the first arg.
		// sed [-En] script [file...]
		if let Some(val) = matches.get_one::<String>("script") {
			indexed_scripts.push((0, ScriptValue::StringVal(val.to_owned())));
		} else {
			return Err(SedError::new(1, "missing script"));
		}
	}

	// Capture -e occurrences (STRING)
	if let Some(indices) = matches.indices_of("expression") {
		for (idx, val) in indices.zip(matches.get_many::<String>("expression").unwrap_or_default()) {
			indexed_scripts.push((idx, ScriptValue::StringVal(val.to_owned())));
		}
	}

	// Capture -f occurrences (FILE)
	if let Some(indices) = matches.indices_of("script-file") {
		for (idx, val) in indices.zip(
			matches
				.get_many::<PathBuf>("script-file")
				.unwrap_or_default(),
		) {
			indexed_scripts.push((idx, ScriptValue::PathVal(val.to_owned())));
		}
	}

	// Sort by index to preserve argument order.
	indexed_scripts.sort_by_key(|k| k.0);
	// Keep only the values.
	let scripts = indexed_scripts
		.into_iter()
		.map(|(_, value)| value)
		.collect();

	let rest_files: Vec<PathBuf> = matches
		.get_many::<PathBuf>("file")
		.unwrap_or_default()
		.cloned()
		.collect();
	if !rest_files.is_empty() {
		files.extend(rest_files);
	}

	// Read from stdin if no file has been specified, unless editing in place.
	if files.is_empty() && !matches.contains_id("in-place") {
		files.push(PathBuf::from("-"));
	}

	Ok((scripts, files))
}

// Parse CLI flag arguments and return a ProcessingContext struct based on them
fn build_context(matches: &ArgMatches, paths: &ShellPaths) -> ProcessingContext {
	ProcessingContext {
		all_output_files: matches.get_flag("all-output-files"),
		debug:            matches.get_flag("debug"),
		regex_extended:   matches.get_flag("regexp-extended"),
		follow_symlinks:  matches.get_flag("follow-symlinks"),
		in_place:         matches.contains_id("in-place"),
		in_place_suffix:  matches
			.get_one::<String>("in-place")
			.and_then(|s| if s.is_empty() { None } else { Some(s.clone()) }),
		length:           matches.get_one::<u32>("length").map_or(70, |v| *v as usize),
		quiet:            matches.get_flag("quiet"),
		posix:            matches.get_flag("posix"),
		// As in GNU sed, `-i` implies `-s`: each file is edited on its own.
		separate:         matches.get_flag("separate") || matches.contains_id("in-place"),
		sandbox:          matches.get_flag("sandbox"),
		unbuffered:       matches.get_flag("unbuffered"),
		null_data:        matches.get_flag("null-data"),
		paths:            paths.clone(),

		// Other context
		utf8:                 false,
		script_end:           String::new(),
		input_name:           PathBuf::from("-"),
		line_number:          0,
		last_line:            false,
		stop_processing:      false,
		saved_regex:          None,
		saved_regex_from_address: false,
		input_action:         None,
		hold:                 ByteSpace { content: Vec::new(), terminated: true },
		input_held:               0,
		queued_held:              0,
		io_held:                  0,
		input_limit:              crate::held::DEFAULT_LIMIT,
		parsed_block_nesting: 0,
		label_to_command_map: HashMap::new(),
		range_commands:       Vec::new(),
		substitution_made:    false,
		append_elements:      Vec::new(),
		line_sources:         HashMap::new(),
	}
}


/// Parsed `sed` invocation.
pub(crate) struct Sed {
	matches: ArgMatches,
}

matches_parser!(Sed, uu_app);

impl Utility for Sed {
	const NAME: &'static str = "sed";

	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		Ok(normalize_args(argv))
	}

	fn run(self, host: &mut Host) -> i32 {
		named_writer::reset();
		if !self.matches.args_present() {
			let _ = write!(host.stdout, "{}", uu_app().render_help());
			return 1;
		}
		match sed_main(&self.matches, host) {
			Ok(()) => host.exit_code(),
			Err(error) => {
				// GNU writes its `w` files when it exits on an error too, but a
				// closed reader kills it with SIGPIPE before it writes them.
				if host.sigpipe_hit() {
					named_writer::discard();
				} else {
					let _ = named_writer::flush_all();
				}
				let code = error.code();
				host.error(error, if code == 0 { 1 } else { code });
				host.exit_code()
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*; // Allows access to private functions/items in this module

	// get_scripts_files

	// Helper function for supplying arguments
	fn get_test_matches(args: &[&str]) -> ArgMatches {
		uu_app()
			.try_get_matches_from(["myapp"].iter().chain(args.iter()))
			.expect("test args parse")
	}

	#[test]
	fn test_script_as_first_argument() {
		let matches = get_test_matches(&["1d", "file1.txt"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("1d".to_string())]);
		assert_eq!(files, vec![PathBuf::from("file1.txt")]);
	}

	#[test]
	fn test_expression_argument() {
		let matches = get_test_matches(&["-e", "s/foo/bar/", "file1.txt"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".to_string())]);
		assert_eq!(files, vec![PathBuf::from("file1.txt")]);
	}

	#[test]
	fn test_script_file_argument() {
		let matches = get_test_matches(&["-f", "script.sed", "file1.txt"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::PathVal(PathBuf::from("script.sed"))]);
		assert_eq!(files, vec![PathBuf::from("file1.txt")]);
	}

	#[test]
	fn test_multiple_files() {
		let matches = get_test_matches(&["-e", "s/foo/bar/", "file1.txt", "file2.txt"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".to_string())]);
		assert_eq!(files, vec![PathBuf::from("file1.txt"), PathBuf::from("file2.txt")]);
	}

	#[test]
	fn test_multiple_files_script() {
		let matches = get_test_matches(&["s/foo/bar/", "file1.txt", "file2.txt"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".to_string())]);
		assert_eq!(files, vec![PathBuf::from("file1.txt"), PathBuf::from("file2.txt")]);
	}

	/// Failure mode: the command an `s///e` runs, its child included, keeps
	/// Oh My Pi's OOM adjustment, so the kernel, picking one process to kill
	/// for lack of memory, may kill Oh My Pi in its place; or the spawn
	/// changes Oh My Pi's own value.
	#[cfg(target_os = "linux")]
	#[test]
	fn builtin_execute_substitution_sets_tool_oom_score() {
		let score = "/proc/self/oom_score_adj";
		let Some(before) =
			crate::host::below_tool_score(module_path!(), "builtin_execute_substitution_sets_tool_oom_score")
		else {
			return;
		};
		let (code, capture) = crate::host::run_util::<Sed>(
			&["s/^run //e"],
			"run read -r score < /proc/self/oom_score_adj; printf '%s\\n' \"$score\"; \
			 /bin/cat /proc/self/oom_score_adj; :\n",
			"/",
		);
		assert_eq!(std::fs::read_to_string(score).unwrap(), before);
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "1000\n1000\n", ""));
	}

	/// A test host whose `PATH` holds only an `sh` that is `script`, for
	/// `s///e` to run.
	#[cfg(target_os = "linux")]
	fn host_with_sh(script: &str) -> (tempfile::TempDir, Host, crate::host::Capture) {
		let dir = tempfile::tempdir().unwrap();
		crate::testprog::write(&dir.path().join("sh"), script);
		let (mut host, capture) = Host::for_test("sed", "run true\n", "/");
		host.set_test_var("PATH", dir.path().to_str().unwrap());
		(dir, host, capture)
	}

	/// Failure mode: an `sh` for `s///e` that cannot start (a script whose
	/// `#!` interpreter is missing, a file without `#!` that the kernel
	/// cannot load) runs as a command that printed nothing, or as shell
	/// code, where sed reported that its subprocess failed.
	#[cfg(target_os = "linux")]
	#[test]
	fn builtin_execute_substitution_reports_a_shell_that_cannot_exec() {
		for script in ["#!/nonexistent/interpreter\n", "echo ran as shell code\n"] {
			let (_dir, mut host, capture) = host_with_sh(script);
			let status = Sed { matches: test_matches(&["s/^run //e"]) }.run(&mut host);
			let err = capture.err();
			assert_ne!(status, 0, "{script:?}: {err}");
			assert!(err.contains("error in subprocess"), "{script:?}: {err}");
			assert_eq!(capture.out(), "", "{script:?}: {err}");
		}
	}

	#[test]
	fn test_stdin_when_no_files() {
		let matches = get_test_matches(&["-e", "s/foo/bar/"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".to_string())]);
		assert_eq!(files, vec![PathBuf::from("-")]); // Stdin should be used
	}

	#[test]
	fn test_stdin_when_no_files_script() {
		let matches = get_test_matches(&["s/foo/bar/"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".to_string())]);
		assert_eq!(files, vec![PathBuf::from("-")]); // Stdin should be used
	}

	// build_context
	fn test_matches(args: &[&str]) -> ArgMatches {
		let argv = normalize_args(
			["sed"]
				.into_iter()
				.chain(args.iter().copied())
				.map(std::ffi::OsString::from)
				.collect(),
		);
		uu_app()
			.try_get_matches_from(argv)
			.expect("test args parse")
	}

	#[test]
	fn test_defaults() {
		let matches = test_matches(&[]);
		let ctx = build_context(&matches, &ShellPaths::default());

		assert!(!ctx.all_output_files);
		assert!(!ctx.debug);
		assert!(!ctx.regex_extended);
		assert!(!ctx.follow_symlinks);
		assert!(!ctx.in_place);
		assert_eq!(ctx.in_place_suffix, None);
		assert_eq!(ctx.length, 70);
		assert!(!ctx.quiet);
		assert!(!ctx.posix);
		assert!(!ctx.separate);
		assert!(!ctx.sandbox);
		assert!(!ctx.unbuffered);
		assert!(!ctx.null_data);
	}

	#[test]
	fn test_all_flags() {
		let matches = test_matches(&[
			"--all-output-files",
			"--debug",
			"-E",
			"--follow-symlinks",
			"-i",
			"-l",
			"80",
			"-n",
			"--posix",
			"-s",
			"--sandbox",
			"-u",
			"-z",
		]);

		let ctx = build_context(&matches, &ShellPaths::default());

		assert!(ctx.all_output_files);
		assert!(ctx.debug);
		assert!(ctx.regex_extended);
		assert!(ctx.follow_symlinks);
		assert!(ctx.in_place);
		assert!(ctx.in_place_suffix.is_none());
		assert_eq!(ctx.length, 80);
		assert!(ctx.quiet);
		assert!(ctx.posix);
		assert!(ctx.separate);
		assert!(ctx.sandbox);
		assert!(ctx.unbuffered);
		assert!(ctx.null_data);
	}

	#[test]
	fn test_multiple_same_arguments() {
		let matches = test_matches(&["-E", "-r"]);
		let ctx = build_context(&matches, &ShellPaths::default());

		assert!(ctx.regex_extended);
	}

	#[test]
	fn test_in_place_with_suffix() {
		let matches = test_matches(&["-i.bak"]);
		let ctx = build_context(&matches, &ShellPaths::default());

		assert!(ctx.in_place);
		assert_eq!(ctx.in_place_suffix, Some(".bak".to_string()));
	}

	#[test]
	fn test_bsd_empty_in_place_suffix_with_short_flag_cluster() {
		// clap accepts `-Ei` as `-E -i`, so the BSD empty suffix must be
		// removed from this valid GNU flag cluster as well.
		let matches = test_matches(&["-Ei", "", "s/x/y/", "file.txt"]);
		let ctx = build_context(&matches, &ShellPaths::default());

		assert!(ctx.regex_extended);
		assert!(ctx.in_place);
		assert_eq!(ctx.in_place_suffix, None);
		let (scripts, files) = get_scripts_files(&matches).expect("BSD invocation parses");
		assert_eq!(scripts, vec![ScriptValue::StringVal("s/x/y/".to_string())]);
		assert_eq!(files, vec![PathBuf::from("file.txt")]);
	}

	#[test]
	fn test_nonempty_token_after_in_place_is_not_consumed() {
		let argv = ["sed", "-i", ".bak", "s/x/y/", "file.txt"]
			.into_iter()
			.map(std::ffi::OsString::from)
			.collect();
		let actual = normalize_args(argv);
		let expected = ["sed", "-i", ".bak", "s/x/y/", "file.txt"]
			.into_iter()
			.map(std::ffi::OsString::from)
			.collect::<Vec<_>>();

		assert_eq!(actual, expected);
	}

	#[test]
	fn test_length_default_and_custom() {
		let matches_default = test_matches(&[]);
		let matches_custom = test_matches(&["-l", "120"]);

		let ctx_default = build_context(&matches_default, &ShellPaths::default());
		let ctx_custom = build_context(&matches_custom, &ShellPaths::default());

		assert_eq!(ctx_default.length, 70);
		assert_eq!(ctx_custom.length, 120);
	}

	#[test]
	fn builtin_substitutes_stdin() {
		let (code, capture) = crate::host::run_util::<Sed>(&["s/hello/world/"], "hello\n", "/");
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "world\n");
		assert_eq!(capture.err(), "");
	}

	#[test]
	fn builtin_processes_invalid_utf8_streams_without_reencoding() {
		let input = b"ab\xffcd\n";
		for (args, stdin, expected) in [
			(&[""][..], &input[..], &input[..]),
			(&["-n", "1,12p"], &b"ab\xff\ncd\xfe"[..], &b"ab\xff\ncd\xfe"[..]),
			(&["s/a/X/"], &input[..], &b"Xb\xffcd\n"[..]),
			(&["s/[bc]/X/g"], &input[..], &b"aX\xffXd\n"[..]),
			(&[r"s/\(.\)c/\1X/"], &input[..], &b"ab\xffXd\n"[..]),
			// A byte that is no UTF-8 character is copied as it is: `\U` goes
			// on past it, and a `\u` before it changes nothing.
			(&[r"s/\(.\)c/\U\1x/"], &input[..], &b"ab\xffXd\n"[..]),
			(&[r"s/\(.\)c/\u\1x/"], &input[..], &b"ab\xffxd\n"[..]),
			(&[r"s/\(.\)\1/X/g"], &b"a\xff\xffb\n"[..], &b"aXb\n"[..]),
			(&["-n", "/c/p"], &input[..], &input[..]),
			(&["-n", "/.cd/p"], &input[..], &input[..]),
			(&["s/./X/g"], &input[..], &b"XXXXX\n"[..]),
			(&["s/./X/g"], "é🙂\n".as_bytes(), &b"XX\n"[..]),
			(&["s/./X/g"], &b"\xc3\xa9\xff\n"[..], &b"XXX\n"[..]),
			(&["y/ad/XY/"], &input[..], &b"Xb\xffcY\n"[..]),
			(&["-n", "l"], &b"ab\xff\t\\cd\x00\xfe\n"[..], &b"ab\\377\\t\\\\cd\\000\\376$\n"[..]),
			(&["-n", "h;z;g;N;P"], &b"ab\xff\ncd\xfe\n"[..], &b"ab\xff\n"[..]),
		] {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			assert_eq!(status, 0, "{args:?}: {}", capture.err());
			assert_eq!(capture.stdout(), expected, "{args:?}");
			assert!(capture.stderr().is_empty(), "{args:?}: {}", capture.err());
		}
	}

	#[test]
	fn builtin_edits_invalid_utf8_in_place() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("input");
		std::fs::write(&path, b"ab\xffcd\nno\xfe match").unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(
			&["-i", "s/[ac]/X/g", "input"], "", dir.path(),
		);
		assert_eq!(code, 0, "{}", capture.err());
		assert!(capture.stdout().is_empty());
		assert_eq!(std::fs::read(path).unwrap(), b"Xb\xffXd\nno\xfe mXtXh");
	}

	#[test]
	fn builtin_substitutes_literal_posix_bracket_members() {
		for (script, expected) in [
			(r"s/[][\.^$*+?(){}|\\]/_/g", "a_b_c_\n"),
			(r"s/[.^$*+?()[{|\\]/_/g", "a_b_c]\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&["-E", script], "a.b[c]\n", "/");
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, expected, ""), "{script}");
		}
	}

	#[test]
	fn builtin_substitutes_only_plus_prefixed_lines() {
		// THE OBSERVABLE DEFECT this change exists for, covered end to end:
		// argument parsing, BRE compilation and substitution together.
		// `s/^\+/PLUS/` used to rewrite the start of EVERY line, because
		// `\+` became `+` unconditionally and `^+` compiles as `(?:^)+`.
		let input = "alpha\n+added\n-removed\n context\n+another\n";
		let (code, capture) =
			crate::host::run_util::<Sed>(&[r"s/^\+/PLUS/"], input, "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "alpha\nPLUSadded\n-removed\n context\nPLUSanother\n");
		assert_eq!(capture.err(), "");
	}

	// Failure: `s/a**/X/` and friends were accepted; GNU sed refuses a `*` or
	// interval stacked on another repetition. A following `\?`/`\+` stays legal.
	#[test]
	fn builtin_rejects_stacked_repetition() {
		for (script, char) in [
			(r"s/a**/X/", 8),
			(r"s/a*\{2\}/X/", 12),
			(r"s/a\+*/X/", 9),
			(r"s/a\?\{2\}/X/", 13),
			(r"s/\(a\)**/X/", 12),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "aaab\n", "/");
			assert_eq!(code, 1, "{script}");
			assert_eq!(
				capture.err(),
				format!("sed: -e expression #1, char {char}: Invalid preceding regular expression\n"),
				"{script}"
			);
		}
		for (script, out) in [(r"s/a*\?/X/", "Xb\n"), (r"s/a*\+/X/", "Xb\n"), ("s/^**/X/", "Xaaab\n")] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "aaab\n", "/");
			assert_eq!((code, capture.out().as_str()), (0, out), "{script}");
		}
	}

	// Failure: a newline as the `s`/`y` delimiter was located at the command
	// letter (char 1); GNU counts the newline and the character after it.
	#[test]
	fn builtin_locates_a_newline_delimiter_like_gnu() {
		for (script, location) in [
			("s\na\nb\n", "char 3: unterminated `s'"),
			("y\na\nb\n", "char 3: unterminated `y'"),
			("1s\na\nb\n", "char 4: unterminated `s'"),
			("s\n", "char 2: unterminated `s'"),
			("s\n\n", "char 2: unterminated `s'"),
			("s", "char 1: unterminated `s'"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "a\n", "/");
			assert_eq!(code, 1, "{script:?}");
			assert_eq!(capture.err(), format!("sed: -e expression #1, {location} command\n"), "{script:?}");
		}
	}

	// Failure: `-f DIR` failed with "Is a directory"; GNU reads it as an
	// empty script.
	#[test]
	fn builtin_reads_a_directory_script_as_empty() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(&["-f", "d", "-e", "p"], "a\n", dir.path());
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "a\na\n", ""));
	}

	// Failure: under `M`, `[^x]` matched the newline between lines, so
	// `N;s/[^x]*/X/M` replaced both lines instead of the first.
	#[test]
	fn builtin_multiline_negated_class_stops_at_newline() {
		for (script, out) in [
			("N;s/[^x]*/X/M", "X\nb\n"),
			("N;s/a[^x]b/X/M", "a\nb\n"),
			("N;s/a[^x]b/X/", "X\n"),
			("N;s/[^]x]*$/X/M", "X\nb\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "a\nb\n", "/");
			assert_eq!((code, capture.out().as_str()), (0, out), "{script}");
		}
	}

	#[test]
	fn builtin_rejects_a_brace_quantifier_with_no_operand() {
		// Real sed refuses this. Emitting the operator gave `^{1,3}`, which
		// fancy-regex accepts and matches at every line start.
		let (code, capture) =
			crate::host::run_util::<Sed>(&[r"s/^\{1,3\}/X/"], "alpha\n+added\n", "/");
		assert_eq!(code, 1, "must not substitute: {:?}", capture.out());
		assert_eq!(
			capture.err(),
			"sed: -e expression #1, char 13: Invalid preceding regular expression\n"
		);
	}

	#[test]
	fn builtin_treats_only_the_first_caret_of_a_branch_as_an_anchor() {
		// Measured: `sed 's/^^/X/'` rewrites only lines that begin with a
		// literal caret, consuming one of them.
		let (code, capture) = crate::host::run_util::<Sed>(&["s/^^/X/"], "^a\naaa\n^^b\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "Xa\naaa\nX^b\n");
	}

	#[test]
	fn builtin_reads_escaped_anchors_as_literals() {
		// `\$` and `\^` are literal characters; `\\$` is a backslash at the end.
		let (code, capture) = crate::host::run_util::<Sed>(
			&["-e", r"s/\$/\\$/g", "-e", r"s/\^/X/", "-e", r"s/b\\$/Y/"],
			"SELECT 1 LIMIT 5;\na$b^c\nb\\\nb\\x\n",
			"/",
		);
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "SELECT 1 LIMIT 5;\na\\$bXc\nY\nb\\x\n");
	}

	#[test]
	fn builtin_propagates_q_status() {
		let (code, capture) = crate::host::run_util::<Sed>(&["2q42"], "one\ntwo\nthree\n", "/");
		assert_eq!(code, 42);
		assert_eq!(capture.out(), "one\ntwo\n");
	}

	#[test]
	fn builtin_group_closing_brace_terminates_commands() {
		let swap = "1{h;d};2{G}";
		for args in [&[swap][..], &["--posix", swap][..]] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "one\ntwo\nthree\n", "/");
			assert_eq!(code, 0, "{}", capture.err());
			assert_eq!(capture.out(), "two\none\nthree\n");
		}

		// The first two escaped braces belong to the delimited arguments;
		// only the final two unescaped braces after g close groups.
		let nested = r"1{1{s}\}}x\}}g}};y/x/X/";
		let (code, capture) = crate::host::run_util::<Sed>(&[nested], "}}\nx\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "X}X}\nX\n");

		let (code, capture) = crate::host::run_util::<Sed>(&["1{a text }\n}"], "one\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "one\ntext }\n");
	}

	#[test]
	fn builtin_group_ending_in_substitution_edits_file() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("input");
		std::fs::write(&path, "skip\none\ntwo\nend\n").unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(
			&["-i", r"2{N;s/\n/ /}", "input"],
			"",
			dir.path(),
		);
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "");
		assert_eq!(std::fs::read_to_string(path).unwrap(), "skip\none two\nend\n");
	}

	#[test]
	fn builtin_group_ending_rejects_invalid_syntax() {
		for script in ["1{dX}", "1{s/x/y/gX}", "1{p}p", "1{s/x/y/}}", "1{p"] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "x\n", "/");
			assert_ne!(code, 0, "{script}");
			assert_eq!(capture.out(), "", "{script}");
		}
	}

	#[test]
	fn blocks_nested_a_hundred_thousand_deep_run_as_gnu() {
		// GNU sed 4.9 runs a script of blocks nested 100,000 deep at once,
		// also on a script line that is not ASCII, as it runs a script of
		// 100,000 commands one per line. Compiling, linking, running and
		// dropping it must not overflow the stack, nor take time that grows
		// with the square of the script's length.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("flat"), "p\n".repeat(100_000)).unwrap();
		let (open, close) = ("{".repeat(100_000), "}".repeat(100_000));
		let ascii = format!("{open}p{close}");
		let not_ascii = format!("{open}s/é/x/{close}");
		let flat_out = "a\n".repeat(100_000);
		for (script, args, stdin, expected) in [
			("nested", &["-n", ascii.as_str()][..], "a\n", "a\n"),
			("nested, not ASCII", &["-e", not_ascii.as_str()], "é\n", "x\n"),
			("flat, from -f", &["-n", "-f", "flat"], "a\n", flat_out.as_str()),
		] {
			let started = std::time::Instant::now();
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			let out = capture.out();
			assert_eq!(code, 0, "{script}: {}", capture.err());
			assert!(out == expected, "{script}: {} bytes out, {} expected", out.len(), expected.len());
			let took = started.elapsed();
			assert!(took < std::time::Duration::from_secs(10), "{script}: {took:?}");
		}
	}

	#[test]
	fn unclosed_deep_blocks_are_refused_with_exit_1() {
		// GNU sed 4.9 refuses them with exit 1, naming the innermost block.
		let blocks = format!("{}p", "{".repeat(100_000));
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", &blocks], "a\n", "/");
		assert_eq!(
			(code, capture.out().as_str(), capture.err().as_str()),
			(1, "", "sed: -e expression #1, char 0: unmatched `{'\n")
		);
	}

	#[test]
	fn builtin_carries_pattern_and_hold_space_across_cycles() {
		// `:a;N;$!ba` grows the pattern space by one line per cycle; each `N`
		// must carry everything accumulated so far, for stdin and for file
		// input (an in-memory snapshot on unix).
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("in.txt"), "one\ntwo\nthree\n").unwrap();
		let join = r":a;N;$!ba;s/\n/,/g";
		for (args, stdin) in [(&[join][..], "one\ntwo\nthree\n"), (&[join, "in.txt"][..], "")] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!(code, 0, "{}", capture.err());
			assert_eq!(capture.out(), "one,two,three\n", "{args:?}");
		}
		// `N` with no next line prints the pending pattern space (GNU).
		let (code, capture) = crate::host::run_util::<Sed>(&[r"N;s/\n/+/"], "a\nb\nc\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "a+b\nc\n");
		// `1!G;h;$!d` reverses the input through the hold space.
		let (code, capture) = crate::host::run_util::<Sed>(&["1!G;h;$!d"], "a\nb\nc\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "c\nb\na\n");
	}

	#[test]
	fn n_prints_and_reads_the_next_line() {
		// As in GNU sed 4.9, `n` prints the pattern space, reads the next line
		// in its place and goes on with the next command. With no next line it
		// ends the script, and the pattern space is printed as at any end.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("in"), "1\n2\n3\n").unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		for (args, stdin, expected) in [
			(&["n;d"][..], "a\nb\nc\n", "a\nc\n"),
			(&["-n", "n;p"], "a\nb\nc\n", "b\n"),
			(&["n;="], "a\nb\nc\n", "a\n2\nb\nc\n"),
			(&["n;s/^/X/"], "a\nb", "a\nXb"),
			// The text of `a` comes before the line `n` reads.
			(&["-e", "1{a A", "-e", "n;s/^/Y/}", "-e", "s/^/X/"], "a\nb\nc\n", "a\nA\nXYb\nXc\n"),
			// With no next line, `n` prints the pattern space once, then that text.
			(&["-e", "a X", "-e", "n;s/^/Y/"], "a\n", "a\nX\n"),
			// `n` reads on into the next file, but not under `-s`.
			(&["n;n;n;s/^/X/", "in", "in"], "", "1\n2\n3\nX1\n2\n3\n"),
			(&["-s", "n;n;n;s/^/X/", "in", "in"], "", "1\n2\n3\n1\n2\n3\n"),
			// Looking for the next line, `n` reads a directory after the last
			// line as empty, as `$` does.
			(&["n", "in", "d"], "", "1\n2\n3\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
	}

	#[cfg(unix)]
	#[test]
	fn n_prints_before_it_waits_for_the_next_line() {
		// As in GNU sed 4.9, `n` prints the pattern space before it reads on, so
		// under -u a writer that waits for that line before it sends the next
		// one gets it instead of waiting forever.
		use std::{
			io::{BufRead as _, BufReader},
			sync::mpsc,
			time::Duration,
		};

		use crate::openfile::OpenFile;

		let (mut host, capture) = Host::for_test("sed", "", "/");
		let (stdin, mut input) = std::io::pipe().unwrap();
		let (output, stdout) = std::io::pipe().unwrap();
		host.set_test_stdin(OpenFile::from(stdin));
		host.set_test_stdout(OpenFile::from(stdout));
		let (line_tx, lines) = mpsc::channel();
		let reader = std::thread::spawn(move || {
			for line in BufReader::new(output).lines() {
				let _ = line_tx.send(line.unwrap());
			}
		});
		let writer = std::thread::spawn(move || {
			input.write_all(b"a\n").unwrap();
			let first = lines.recv_timeout(Duration::from_secs(10));
			input.write_all(b"b\nc\n").unwrap();
			(first, lines)
		});
		let parsed = <Sed as clap::Parser>::try_parse_from(["sed", "-u", "n;d"]).unwrap();
		let code = crate::host::run_caught::<Sed>(parsed, &mut host);
		drop(host);
		reader.join().unwrap();
		let (first, lines) = writer.join().unwrap();
		let rest: Vec<String> = lines.try_iter().collect();
		assert_eq!(first, Ok("a".to_string()), "the first line came only after the next one was sent");
		assert_eq!((code, rest), (0, vec!["c".to_string()]), "{}", capture.err());
	}

	#[test]
	fn in_place_edits_each_file_on_its_own() {
		// As in GNU sed, `-i` implies `-s`: line numbers, `$`, `n` and `N` stop
		// at the end of each file.
		for (script, first, second) in [
			("n;d", "a\n", "b\n"),
			(r"N;s/\n/+/", "a\n", "b+c\n"),
			("$s/$/!/", "a!\n", "b\nc!\n"),
			("1s/^/>/", ">a\n", ">b\nc\n"),
		] {
			let dir = tempfile::tempdir().unwrap();
			std::fs::write(dir.path().join("f1"), "a\n").unwrap();
			std::fs::write(dir.path().join("f2"), "b\nc\n").unwrap();
			let (code, capture) =
				crate::host::run_util::<Sed>(&["-i", script, "f1", "f2"], "", dir.path());
			assert_eq!(code, 0, "{script}: {}", capture.err());
			assert_eq!(std::fs::read_to_string(dir.path().join("f1")).unwrap(), first, "{script}");
			assert_eq!(std::fs::read_to_string(dir.path().join("f2")).unwrap(), second, "{script}");
		}
		// A range to `$` ends in each file, where `c` writes its text once,
		// under -s as under -i.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\nb\nc\n").unwrap();
		std::fs::write(dir.path().join("f2"), "p\nq").unwrap();
		let args = ["-s", "1,$c\\\nCH", "f1", "f2"];
		let (code, capture) = crate::host::run_util::<Sed>(&args, "", dir.path());
		assert_eq!((code, capture.out().as_str()), (0, "CH\nCH\n"), "{}", capture.err());
		let args = ["-i", "1,$c\\\nCH", "f1", "f2"];
		let (code, capture) = crate::host::run_util::<Sed>(&args, "", dir.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(std::fs::read_to_string(dir.path().join("f1")).unwrap(), "CH\n");
		assert_eq!(std::fs::read_to_string(dir.path().join("f2")).unwrap(), "CH\n");
		// A negated `c` writes its text on each line it runs on, and so does a
		// `first~step` one, in each file.
		std::fs::write(dir.path().join("f1"), "a\nb\nc\n").unwrap();
		std::fs::write(dir.path().join("f2"), "x\ny\n").unwrap();
		std::fs::write(dir.path().join("f3"), "x\ny\nz\nw\n").unwrap();
		for (args, expected) in [
			(&["-s", "/a/,/c/!c\\\nCH", "f1", "f2"][..], "a\nb\nc\nCH\nCH\n"),
			(&["-s", "/a/,/c/d;0~2c\\\nCH", "f1", "f3"], "x\nCH\nz\nCH\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "", dir.path());
			assert_eq!((code, capture.out().as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
		let args = ["-i", "/a/,/c/!c\\\nCH", "f1", "f2"];
		let (code, capture) = crate::host::run_util::<Sed>(&args, "", dir.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(std::fs::read_to_string(dir.path().join("f1")).unwrap(), "a\nb\nc\n");
		assert_eq!(std::fs::read_to_string(dir.path().join("f2")).unwrap(), "CH\nCH\n");
	}

	/// GNU sed reads the standard input for an operand `-` only when it does
	/// not edit in place (`open_next_file`): under -i, `-` names a file in the
	/// working directory, and -i with no operand fails with "no input files".
	/// Expected output is GNU sed 4.9's (stdin `IN`, `f1` holds `a`). Failure
	/// mode: -i read the standard input for `-` and wrote its edit over the
	/// file `-`, or edited the standard input when no operand was given.
	#[test]
	fn in_place_reads_an_operand_dash_as_a_file() {
		/// The file `-` before a row.
		#[derive(Clone, Copy, Debug)]
		enum Dash {
			Absent,
			Text(&'static str),
			Dir,
		}
		let cant_read = "sed: can't read -: No such file or directory\n";
		let no_input = "sed: no input files\n";
		let both = "sed: can't read nope: No such file or directory\nsed: can't read -: No such file or directory\n";
		let refused = "sed: couldn't edit -: not a regular file\n";
		// args, the file `-` before, (code, stdout, stderr), and the text of
		// `-` and `f1` after (None: no such file)
		let rows = [
			(&["-i", "p", "-"][..], Dash::Absent, (2, "", cant_read), None, "a\n"),
			(&["-i", "p", "-"], Dash::Text("x\n"), (0, "", ""), Some("x\nx\n"), "a\n"),
			(&["--in-place", "p", "-"], Dash::Text("x\n"), (0, "", ""), Some("x\nx\n"), "a\n"),
			(&["-i", "p"], Dash::Absent, (4, "", no_input), None, "a\n"),
			(&["--in-place=.bak", "p"], Dash::Absent, (4, "", no_input), None, "a\n"),
			(&["-i", "p", "f1", "-"], Dash::Absent, (2, "", cant_read), None, "a\na\n"),
			(&["-i", "p", "-", "f1"], Dash::Absent, (2, "", cant_read), None, "a\na\n"),
			(&["-i", "p", "nope", "-"], Dash::Absent, (2, "", both), None, "a\n"),
			(&["-i", "p", "--", "-"], Dash::Absent, (2, "", cant_read), None, "a\n"),
			(&["-i", "q", "-"], Dash::Absent, (2, "", cant_read), None, "a\n"),
			(&["-i", "2q", "-"], Dash::Text("x\ny\nz\n"), (0, "", ""), Some("x\ny\n"), "a\n"),
			(&["-i", "F", "-"], Dash::Text("x\n"), (0, "", ""), Some("-\nx\n"), "a\n"),
			(&["-n", "-i", "$p", "-", "f1"], Dash::Text("x\n"), (0, "", ""), Some("x\n"), "a\n"),
			(&["-i", "-s", "p", "-", "-"], Dash::Text("x\n"), (0, "", ""), Some("x\nx\nx\nx\n"), "a\n"),
			(&["-i", "w /dev/stdout", "-"], Dash::Text("x\n"), (0, "x\n", ""), Some("x\n"), "a\n"),
			(&["-i.bak", "p", "-"], Dash::Text("x\n"), (0, "", ""), Some("x\nx\n"), "a\n"),
			(&["-i", "p", "-"], Dash::Dir, (4, "", refused), None, "a\n"),
			// not in place: `-` is the standard input
			(&["-s", "p", "-"], Dash::Absent, (0, "IN\nIN\n", ""), None, "a\n"),
			(&["-s", "F", "-"], Dash::Text("x\n"), (0, "-\nIN\n", ""), Some("x\n"), "a\n"),
		];
		let mut failures = Vec::new();
		for (args, before, (code, out, err), after, f1) in rows {
			// On Windows the open of a directory fails as "Permission denied"
			// before sed sees a directory, as for every directory operand.
			if cfg!(windows) && matches!(before, Dash::Dir) {
				continue;
			}
			let dir = tempfile::tempdir().unwrap();
			std::fs::write(dir.path().join("f1"), "a\n").unwrap();
			let dash = dir.path().join("-");
			match before {
				Dash::Absent => {},
				Dash::Text(text) => std::fs::write(&dash, text).unwrap(),
				Dash::Dir => std::fs::create_dir(&dash).unwrap(),
			}
			let (got, capture) = crate::host::run_util::<Sed>(args, "IN\n", dir.path());
			let got = (got, capture.out(), capture.err());
			if got != (code, out.to_owned(), err.to_owned()) {
				failures.push(format!("{args:?} with - {before:?}: {got:?}, GNU {:?}", (code, out, err)));
			}
			let text = |name: &str| std::fs::read_to_string(dir.path().join(name)).ok();
			let files = (text("-"), text("f1"));
			let gnu = (after.map(str::to_owned), Some(f1.to_owned()));
			if files != gnu {
				failures.push(format!("{args:?} with - {before:?}: files - and f1 {files:?}, GNU {gnu:?}"));
			}
			if args[0] == "-i.bak" && text("-.bak").as_deref() != Some("x\n") {
				failures.push(format!("{args:?}: -.bak {:?}, GNU \"x\\n\"", text("-.bak")));
			}
		}

		// `q` hands the standard input back the bytes its reader took past the
		// last line only when it read the standard input. GNU leaves a seekable
		// standard input where it was (`{ read l; sed -i 2q -; cat; } < in`
		// prints the rest of `in`), so a file `-` read through a buffer, as on
		// Windows, must not move it back.
		use std::io::{Read as _, Seek as _, SeekFrom};
		for (script, after) in [("q", "1\n"), ("2q", "1\n2\n")] {
			let dir = tempfile::tempdir().unwrap();
			std::fs::write(dir.path().join("-"), "1\n2\n3\n4\n5\n").unwrap();
			// 64 bytes a reader took before sed, then the rest
			std::fs::write(dir.path().join("in"), format!("{}\nrest\n", "x".repeat(63))).unwrap();
			let mut stdin = std::fs::File::open(dir.path().join("in")).unwrap();
			stdin.seek(SeekFrom::Start(64)).unwrap();
			let (mut host, capture) = crate::host::Host::for_test("sed", "", dir.path());
			host.set_test_stdin(crate::openfile::OpenFile::from(stdin.try_clone().unwrap()));
			let parsed = <Sed as clap::Parser>::try_parse_from(["sed", "-i", script, "-"]).unwrap();
			let code = crate::host::run_caught::<Sed>(parsed, &mut host);
			drop(host);
			let offset = stdin.stream_position().unwrap();
			let mut rest = String::new();
			stdin.read_to_string(&mut rest).unwrap();
			let dash = std::fs::read_to_string(dir.path().join("-")).ok();
			let got = (code, capture.out(), capture.err(), dash, offset, rest);
			let gnu = (0, String::new(), String::new(), Some(after.to_owned()), 64, "rest\n".to_owned());
			if got != gnu {
				failures.push(format!(
					"[\"-i\", {script:?}, \"-\"] with stdin at 64: (code, stdout, stderr, -, stdin offset, rest) {got:?}, GNU {gnu:?}"
				));
			}
		}
		assert!(failures.is_empty(), "{}", failures.join("\n"));
	}

	#[test]
	fn builtin_matches_word_boundaries_in_regexes() {
		// `\b` is a word boundary in substitutions and addresses, BRE and ERE alike.
		let (code, capture) =
			crate::host::run_util::<Sed>(&[r"s/\bfoo\b/bar/g"], "foo foobar barfoo foo\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "bar foobar barfoo bar\n");
		let (code, capture) =
			crate::host::run_util::<Sed>(&["-E", r"/\bfoo\b/d"], "foobar\nfoo\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "foobar\n");
	}

	#[test]
	fn builtin_supports_null_records() {
		// Without NUL input splitting only the first record gets a prefix.
		let dir = tempfile::tempdir().unwrap();
		let input = "\0a\0b";
		std::fs::write(dir.path().join("input"), input).unwrap();
		for (args, stdin) in [
			(&["-z", "s/^/>/"][..], input),
			(&["-z", "s/^/>/", "input"][..], ""),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!(code, 0, "{}", capture.err());
			assert_eq!(capture.stdout(), b">\0>a\0>b", "{args:?}");
		}

		// Newlines inside the one unterminated record are available to the script.
		let (code, capture) =
			crate::host::run_util::<Sed>(&["-z", r"s/\n/,/g"], "1\n2\n3\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.stdout(), b"1,2,3,");
	}

	#[test]
	fn builtin_null_record_commands_use_the_record_separator() {
		// Embedded newlines must not split pattern spaces, and generated output
		// must not append a newline (except for the raw text of `a`).
		for (script, expected) in [
			("N;s/^/>/", ">a\nA\0b\0tail"),
			("N;P;D", "a\nA\0b\0tail"),
			("=", concat!("1\0a\nA\0", "2\0b\0", "3\0tail")),
			("l", "a\\nA$\0a\nA\0b$\0b\0tail$\0tail"),
			("N;l", "a\\nA\\000b$\0a\nA\0b\0tail"),
			("$s/^/last:/", "a\nA\0b\0last:tail"),
			("G", "a\nA\0\0b\0\0tail\0\0"),
			("h;G", "a\nA\0a\nA\0b\0b\0tail\0tail"),
			("i before", "before\0a\nA\0before\0b\0before\0tail"),
			("a after", "a\nA\0after\nb\0after\ntail\0after\n"),
			("c changed", "changed\0changed\0changed\0"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&["-z", script], "a\nA\0b\0tail", "/");
			assert_eq!(code, 0, "{script}: {}", capture.err());
			assert_eq!(capture.stdout(), expected.as_bytes(), "{script}");
		}
	}

	#[test]
	fn l_lists_the_bytes_of_a_character_in_octal() {
		// As in GNU sed 4.9, in the C and the C.UTF-8 locale alike, `l` lists
		// each byte of a character of several bytes as an octal escape, and a
		// newline of the pattern space as `\n`. Folding parts the escapes but
		// splits none, ends each piece with the record separator, and a width
		// of 0 folds nothing.
		for (args, stdin, expected) in [
			(&["-n", "l"][..], "café ok\n", "caf\\303\\251 ok$\n"),
			(&["-n", "l"], "\u{1f980}\n", "\\360\\237\\246\\200$\n"),
			(&["-n", "l 5"], "café ok\n", "caf\\\n\\303\\\n\\251\\\n ok$\n"),
			(&["-n", "l 0"], "café\n", "caf\\303\\251$\n"),
			(&["-n", "N;l"], "x\ny\n", "x\\ny$\n"),
			(&["-zn", "l 2"], "abc\0", "a\\\0b\\\0c$\0"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!(
				(code, capture.stdout().as_slice()),
				(0, expected.as_bytes()),
				"{args:?}: {}",
				capture.err()
			);
		}
	}

	#[test]
	fn a_last_line_without_a_newline_keeps_lacking_it() {
		// GNU sed 4.9 writes the newline a line lacks only before more output
		// to the same stream; a `w /dev/stdout` file keeps a missing newline
		// of its own. `nb` and `nd` hold `a\nb` and `c\nd`, each without its
		// last newline, and `f` holds `x\n`.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("nb"), "a\nb").unwrap();
		std::fs::write(dir.path().join("nd"), "c\nd").unwrap();
		std::fs::write(dir.path().join("f"), "x\n").unwrap();
		for (args, stdin, expected) in [
			(&["p;w /dev/stdout"][..], "a", "aa\na"),
			(&["w /dev/stdout"], "a\nb", "a\na\nbb"),
			(&["w /dev/stdout", "nb", "nd"], "", "a\na\nbb\nc\n\nc\ndd"),
			// `0r` writes its file before line 1 of each file, not after the
			// newline the last file lacks.
			(&["-s", "0r f", "nb", "nd"], "", "x\na\nbx\n\nc\nd"),
			// `r` ends the line before its file, also for a file it cannot read,
			// and after an `N` that has no next line to read.
			(&["r nonexistent"], "a", "a\n"),
			(&["-e", "1r f", "-e", "N"], "a", "a\nx\n"),
			// `q` ends the last line written.
			(&["2q"], "a\nb", "a\nb\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
	}

	#[cfg(unix)]
	#[test]
	fn execute_strips_the_record_delimiter() {
		// GNU sed 4.9 strips one line delimiter, the NUL under -z, from the end
		// of what the command of `s///e` or of `e` writes, and no carriage
		// return.
		for (args, stdin, expected) in [
			(&["-z", "s/x/echo y/e"][..], "x\0", "y\n\0"),
			(&["-z", r#"s/x/printf "y\\0"/e"#], "x\0", "y\0"),
			(&["-z", "e"], "echo hi\0", "hi\n\0"),
			(&[r#"s/x/printf "y\\r\\n"/e"#], "x\n", "y\r\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
	}

	#[test]
	fn builtin_edits_relative_path_in_place() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("file.txt"), "x marks\n").unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(
			&["-i", "s/x marks/y marks/", "file.txt"],
			"",
			dir.path(),
		);
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(std::fs::read_to_string(dir.path().join("file.txt")).unwrap(), "y marks\n");
	}


	#[test]
	fn builtin_resolves_script_and_write_paths() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("script.sed"), "w output.txt\n").unwrap();
		let (code, capture) =
			crate::host::run_util::<Sed>(&["-n", "-f", "script.sed"], "saved\n", dir.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(std::fs::read(dir.path().join("output.txt")).unwrap(), b"saved\n");
	}

	#[test]
	fn builtin_reports_unreadable_input_and_continues() {
		// GNU names the file with `can't read`, edits the rest, exits 2, and
		// still finds the last line in a file followed only by unreadable ones.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		for (args, expected) in
			[(&["p", "missing", "f1"][..], "a\na\n"), (&["-n", "$p", "f1", "missing"][..], "a\n")]
		{
			let (code, capture) = crate::host::run_util::<Sed>(args, "", dir.path());
			assert_eq!(code, 2, "{args:?}");
			assert_eq!(capture.out(), expected, "{args:?}");
			assert_eq!(capture.err(), "sed: can't read missing: No such file or directory\n", "{args:?}");
		}
	}

	#[test]
	fn builtin_reports_an_operand_only_once_the_run_reaches_it_like_gnu() {
		// GNU opens an operand when the run reaches it, or when a `$` or `N` on
		// the last line looks past the file before it, and reports it there:
		// `w /dev/stderr` shows the order. A run that quits first never reports
		// a missing operand after it, and after an unreadable input a quit
		// exits 2, whatever its code.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		std::fs::write(dir.path().join("f2"), "a\nb\n").unwrap();
		let cant_read = "sed: can't read missing: No such file or directory\n";
		let (read_then, then_read) = (|line: &str| format!("{cant_read}{line}"), |line: &str| format!("{line}{cant_read}"));
		let (a_after, a_before, b_after, b_before) = (read_then("a\n"), then_read("a\n"), read_then("b\n"), then_read("b\n"));
		let x_after = read_then("x\n");
		for (args, out, err, status) in [
			(&["-n", "$w /dev/stderr", "f1", "missing"][..], "", a_after.as_str(), 2),
			(&["-n", "w /dev/stderr", "f1", "missing"][..], "", a_before.as_str(), 2),
			(&["-n", "$w /dev/stderr", "f2", "missing"][..], "", b_after.as_str(), 2),
			(&["-n", "n;w /dev/stderr", "f2", "missing"][..], "", b_before.as_str(), 2),
			(&["-n", "$w /dev/stderr", "-", "missing"][..], "", x_after.as_str(), 2),
			(&["q7", "missing", "f1"][..], "a\n", cant_read, 2),
			(&["q7", "f1", "missing"][..], "a\n", "", 7),
			(&["$q7", "f1", "missing"][..], "a\n", cant_read, 2),
			(&["Q5", "missing", "f1"][..], "", cant_read, 2),
			(&["q0", "missing", "f1"][..], "a\n", cant_read, 2),
			(&["q", "f1", "missing"][..], "a\n", "", 0),
			(&["1q", "f2", "missing"][..], "a\n", "", 0),
			(&["$q", "f1", "missing"][..], "a\n", cant_read, 2),
			(&["-n", "$=", "f1", "missing"][..], "1\n", cant_read, 2),
			(&["p", "f1", "missing"][..], "a\na\n", cant_read, 2),
			(&["-s", "q", "f1", "missing"][..], "a\n", "", 0),
			(&["-s", "$p", "f1", "missing"][..], "a\na\n", cant_read, 2),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "x\n", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(status, out, err),
				"{args:?}"
			);
		}
	}

	#[test]
	fn builtin_reports_no_operand_past_a_directory_like_gnu() {
		// A directory operand ends the run, and GNU opens nothing past it: a
		// missing operand after it was reported first. A missing operand before
		// it is reported. One after it is reported only when a `$` or `N`
		// lookahead read past the directory; a run that quits first does not.
		let dir = tempfile::tempdir().unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		std::fs::create_dir(dir.path().join("d2")).unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		let read_error = "sed: read error on d: Is a directory\n";
		let cant_read = "sed: can't read missing: No such file or directory\n";
		let both = format!("{cant_read}{read_error}");
		let (a_after, a_then_d) = (format!("{cant_read}a\n"), format!("{cant_read}a\n{read_error}"));
		for (args, out, err, status) in [
			(&["p", "d", "missing"][..], "", read_error, 4),
			(&["p", "f1", "d", "missing"][..], "a\na\n", read_error, 4),
			(&["p", "d", "missing", "d2"][..], "", read_error, 4),
			(&["-s", "p", "d", "missing"][..], "", read_error, 4),
			(&["-s", "p", "f1", "d", "missing"][..], "a\na\n", read_error, 4),
			(&["-i", "p", "d", "missing"][..], "", "sed: couldn't edit d: not a regular file\n", 4),
			(&["p", "missing", "d"][..], "", both.as_str(), 4),
			(&["p", "f1", "missing", "d"][..], "a\na\n", both.as_str(), 4),
			(&["$p", "f1", "d", "missing"][..], "a\na\n", cant_read, 2),
			(&["$p", "f1", "d", "missing", "f1"][..], "a\na\na\n", cant_read, 2),
			(&["N", "f1", "d", "missing"][..], "a\n", cant_read, 2),
			(&["q", "f1", "d", "missing"][..], "a\n", "", 0),
			(&["$q", "f1", "d", "missing"][..], "a\n", cant_read, 2),
			(&["-n", "$w /dev/stderr", "f1", "d", "missing"][..], "", a_after.as_str(), 2),
			(&["-n", "-e", "$w /dev/stderr", "-e", "r d", "f1", "missing"][..], "", a_then_d.as_str(), 4),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "x\n", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(status, out, err),
				"{args:?}"
			);
		}
	}

	#[test]
	fn builtin_opens_an_operand_only_once_the_run_needs_it_like_gnu() {
		// GNU opens an operand when the run reaches it, or when a `$`, `n` or
		// `N` on the last line of the file before asks whether input follows.
		// An `e` command that makes or removes a later operand shows when.
		let (touch, remove) = if cfg!(windows) { ("type nul > g", "del g") } else { ("touch g", "rm g") };
		let cant_read = "sed: can't read g: No such file or directory\n";
		for (script, g_before, out, err, status) in [
			(format!("1e {touch}"), None, "a\n", "", 0),
			(format!("1e {remove}"), Some("g\n"), "a\n", cant_read, 2),
			(format!("$!e {touch}"), None, "a\n", cant_read, 2),
			(format!("1e {touch}\n$p"), None, "a\na\n", "", 0),
			(format!("$p;1e {touch}"), None, "a\na\n", cant_read, 2),
			(format!("$!N;1e {touch}"), None, "a\n", cant_read, 2),
		] {
			let dir = tempfile::tempdir().unwrap();
			std::fs::write(dir.path().join("f1"), "a\n").unwrap();
			if let Some(text) = g_before {
				std::fs::write(dir.path().join("g"), text).unwrap();
			}
			let (code, capture) = crate::host::run_util::<Sed>(&[script.as_str(), "f1", "g"], "", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(status, out, err),
				"{script:?}"
			);
		}
	}

	/// Opens `fifo` for writing without waiting while `done` is false, and
	/// returns whether that succeeded: a read end was open or opening, which
	/// the open and close then releases with no data.
	#[cfg(unix)]
	fn release_fifo_reader(fifo: std::path::PathBuf, done: std::sync::Arc<std::sync::atomic::AtomicBool>) -> bool {
		use std::os::unix::fs::OpenOptionsExt;
		while !done.load(std::sync::atomic::Ordering::SeqCst) {
			let writer =
				std::fs::OpenOptions::new().write(true).custom_flags(libc::O_NONBLOCK).open(&fifo);
			if writer.is_ok() {
				return true;
			}
			std::thread::sleep(std::time::Duration::from_millis(5));
		}
		false
	}

	#[cfg(unix)]
	#[test]
	fn builtin_opens_no_fifo_operand_the_run_does_not_need_like_gnu() {
		// An open of a FIFO's read end waits for a writer. GNU does not open
		// one the run never reaches, so it does not wait there; a `$`
		// lookahead opens it, and an empty FIFO then holds no next line.
		use std::os::unix::ffi::OsStrExt;
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		let fifo = dir.path().join("ff");
		let name = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
		// SAFETY: `name` is NUL-terminated.
		assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0, "mkfifo");
		for (args, out, err, status, opened) in [
			(&["q", "f1", "ff"][..], "a\n", "", 0, false),
			(&["p", "d", "ff"][..], "", "sed: read error on d: Is a directory\n", 4, false),
			(&["-n", "$p", "f1", "ff"][..], "a\n", "", 0, true),
		] {
			let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
			let writer = std::thread::spawn({
				let (fifo, done) = (fifo.clone(), done.clone());
				move || release_fifo_reader(fifo, done)
			});
			let (code, capture) = crate::host::run_util::<Sed>(args, "", dir.path());
			done.store(true, std::sync::atomic::Ordering::SeqCst);
			let sed_opened = writer.join().unwrap();
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str(), sed_opened),
				(status, out, err, opened),
				"{args:?}"
			);
		}
	}

	#[test]
	fn builtin_dollar_passes_over_inputs_without_data_like_gnu() {
		// GNU's `$` test reads a byte of each following input until one holds
		// data: an empty file, empty standard input and a directory hold none,
		// so the line before them is the last.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		std::fs::write(dir.path().join("f3"), "c\nd\n").unwrap();
		std::fs::write(dir.path().join("empty"), "").unwrap();
		for (args, stdin, out) in [
			(&["-n", "$p", "f1", "empty"][..], "", "a\n"),
			(&["$d", "f3", "empty"][..], "", "c\n"),
			(&["-n", "$p", "f1", "-"][..], "", "a\n"),
			(&["-n", "$p", "f1", "empty", "-"][..], "", "a\n"),
			(&["N", "f1", "-"][..], "", "a\n"),
			(&["-n", "$p", "f1", "-"][..], "x\n", "x\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(0, out, ""),
				"{args:?} with stdin {stdin:?}"
			);
		}
	}

	#[test]
	fn builtin_f_names_the_input_a_lookahead_opened_like_gnu() {
		// GNU's `$` test on the last line of a file opens the next input with
		// data, and `F` names the input open: that one.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		std::fs::write(dir.path().join("f2"), "b\n").unwrap();
		std::fs::write(dir.path().join("empty"), "").unwrap();
		for (args, out) in [
			(&["-n", "$!F", "f1", "f2"][..], "f2\n"),
			(&["-n", "F;$!F", "f1", "empty", "f2"][..], "f1\nf2\nf2\n"),
			(&["-n", "$p;F", "f1", "f2"][..], "f2\nb\nf2\n"),
			(&["N;F", "f1", "f2"][..], "f2\na\nb\n"),
			// GNU names an input before it opens it: one without data too
			(&["-n", "F;$F", "f1", "empty"][..], "f1\nempty\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "", dir.path());
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, out, ""), "{args:?}");
		}
		// and one that does not open
		let missing = "sed: can't read missing: No such file or directory\n";
		for (args, out) in [
			(&["-n", "F;$F", "f1", "missing"][..], "f1\nmissing\n"),
			(&["-n", "$!F", "f1", "missing", "f2"][..], "f2\n"),
			(&["-n", "F;$F", "f1", "missing", "empty"][..], "f1\nempty\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "", dir.path());
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (2, out, missing), "{args:?}");
		}
		// a directory reads as no data; on Windows the series opens no
		// directory (the Windows directory member maps that refusal)
		#[cfg(unix)]
		{
			std::fs::create_dir(dir.path().join("d")).unwrap();
			let (code, capture) = crate::host::run_util::<Sed>(&["-n", "F;$F", "f1", "d"], "", dir.path());
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "f1\nd\n", ""));
		}
	}

	#[test]
	fn builtin_writes_0r_files_before_a_first_line_like_gnu() {
		// GNU sed 4.9 writes a `0r` file when line 1, of the run or with -s
		// or -i of each file, reaches the command in the script: an input
		// without a line gets none, without -s the file comes once, and a
		// cycle that ends before the command writes none. `r` holds `R\n`.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("r"), "R\n").unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		std::fs::write(dir.path().join("f2"), "b\n").unwrap();
		std::fs::write(dir.path().join("empty"), "").unwrap();
		for (args, stdin, out) in [
			(&["-n", "0r r", "f1", "f2"][..], "", "R\n"),
			(&["-n", "0r r", "f1", "empty"][..], "", "R\n"),
			(&["-n", "0r r", "empty"][..], "", ""),
			(&["-n", "0r r", "empty", "f1"][..], "", "R\n"),
			(&["-s", "-n", "0r r", "f1", "f2"][..], "", "R\nR\n"),
			(&["-s", "-n", "0r r", "f1", "empty"][..], "", "R\n"),
			(&["0r r", "-"][..], "", ""),
			(&["0r r", "empty", "-"][..], "x\n", "R\nx\n"),
			// where the command stands in the script, with stdin `a\nb\n`
			(&["p;0r r"][..], "a\nb\n", "a\nR\na\nb\nb\n"),
			(&["-n", "p;0r r"][..], "a\nb\n", "a\nR\nb\n"),
			(&["1d;0r r"][..], "a\nb\n", "b\n"),
			(&["1!d;0r r"][..], "a\nb\n", "R\na\n"),
			(&["N;0r r"][..], "a\nb\n", "a\nb\n"),
			(&["q;0r r"][..], "a\nb\n", "a\n"),
			(&["0r r\nq"][..], "a\nb\n", "R\na\n"),
			(&["1{p;0r r\n}"][..], "a\nb\n", "a\nR\na\nb\n"),
			(&["i I\n0r r"][..], "a\nb\n", "I\nR\na\nI\nb\n"),
			(&["a X\n0r r"][..], "a\nb\n", "R\na\nX\nb\nX\n"),
			(&["1r r\n0r r"][..], "a\nb\n", "R\na\nR\nb\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, out, ""), "{args:?}");
		}
		// -i edits each file on its own: the empty file stays empty
		let (code, capture) = crate::host::run_util::<Sed>(&["-i", "0r r", "f1", "empty"], "", dir.path());
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "", ""));
		assert_eq!(std::fs::read_to_string(dir.path().join("f1")).unwrap(), "R\na\n");
		assert_eq!(std::fs::read_to_string(dir.path().join("empty")).unwrap(), "");
	}

	#[test]
	fn builtin_reports_script_errors_in_gnu_format() {
		// Scripts written against GNU sed are debugged from these locations:
		// the expression number and the byte GNU had read, or the -f file line.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("bad.sed"), "s/a/b/\np\ns/a\n").unwrap();
		for (args, expected) in [
			(&["s/a"][..], "-e expression #1, char 3: unterminated `s' command"),
			(&["-e", "p", "-e", "s/a/b/q"][..], "-e expression #2, char 7: unknown option to `s'"),
			(&["p;k"][..], "-e expression #1, char 3: unknown command: `k'"),
			(&["1,2q"][..], "-e expression #1, char 4: command only uses one address"),
			(&["p\n\ns/é"][..], "-e expression #1, char 7: unterminated `s' command"),
			(&["-e", "p", "-e", "1{p"][..], "-e expression #2, char 0: unmatched `{'"),
			(&["s/a\\{1/x/g;p"][..], "-e expression #1, char 11: Unmatched \\{"),
			(&["/a\\{1/p"][..], "-e expression #1, char 6: Unmatched \\{"),
			(&["-f", "bad.sed"][..], "file bad.sed line 3: unterminated `s' command"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "x\n", dir.path());
			assert_eq!((code, capture.err()), (1, format!("sed: {expected}\n")), "{args:?}");
			assert_eq!(capture.out(), "", "{args:?}");
		}

		let (code, capture) = crate::host::run_util::<Sed>(&["b foo"], "x\n", "/");
		assert_eq!((code, capture.err().as_str()), (4, "sed: can't find label for jump to `foo'\n"));
	}

	#[test]
	fn labels_and_blanks_answer_as_gnu() {
		// GNU sed 4.9 ends a label at a blank (space or tab), `;`, `}` or `#`,
		// keeps any other character in it, and reads the next command after it.
		// Only a blank may come before the `#` of a comment after a command, an
		// `s` flag or a number: a vertical tab there is junk. A CR right before
		// the newline still ends an `s` command's flags (a CRLF script).
		for (args, stdin, expected) in [
			(&["-n", "-e", ":a+b", "-e", "s/a/X/;ta+b;p"][..], "a\nb\n", "X\nb\n"),
			(&["-n", "bL\x0bR; :L\x0bR; p"], "a\n", "a\n"),
			(&["-n", "tx p;:x"], "a\n", "a\n"),
			// After a label, as between any commands, a vertical tab is skipped.
			(&["ba \x0bp;:a"], "a\n", "a\n"),
			(&["-n", "p\t#c"], "a\n", "a\n"),
			(&["s/a/X/g\r\np"], "a\nb\n", "X\nX\nb\nb\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
		for (script, expected) in [
			("p\x0b#c", "char 2: extra characters after command"),
			("s/a/X/p\x0b#c", "char 8: unknown option to `s'"),
			("l\x0b1", "char 2: extra characters after command"),
			// Only a blank may come between an address and its command.
			("1\x0bp", "char 2: unknown command: `\x0b'"),
			// A CR that no newline follows is junk after the flags.
			("s/a/X/\r", "char 7: unknown option to `s'"),
			("s/a/X/\r;p", "char 8: unknown option to `s'"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&["-n", script], "a\n", "/");
			assert_eq!(
				(code, capture.out().as_str(), capture.err()),
				(1, "", format!("sed: -e expression #1, {expected}\n")),
				"{script:?}"
			);
		}
		// Between commands GNU skips only ASCII whitespace, and after an address,
		// after `!` and before the flags of an address only a blank, so a no-break
		// space or a vertical tab there is an unknown command, also after a label.
		for script in ["ba \u{a0}p;:a", "ba 1\x0bp;:a", "ba !\x0bp;:a", "ba /x/\x0bIp;:a"] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "a\n", "/");
			assert_eq!((code, capture.out().as_str()), (1, ""), "{script:?}: {}", capture.err());
		}
	}

	#[test]
	fn a_label_ends_at_its_first_nul() {
		// GNU sed 4.9 reads a label in a script file up to its usual end, but
		// keeps only what comes before a NUL in it: `b x\0tail` jumps to `:x`,
		// and `:x\0tail` defines `x`.
		let dir = tempfile::tempdir().unwrap();
		let script = dir.path().join("s.sed");
		for (args, text, expected) in [
			(&["-f", "s.sed"][..], &b"b x\0tail\n:x\np\n"[..], "a\na\n"),
			(&["-f", "s.sed"], b"b x\n:x\0tail\np\n", "a\na\n"),
			// The label still ends at `;`, so `p` is the next command.
			(&["-n", "-f", "s.sed"], b"t x\0y;p\n:x\np\n", "a\na\n"),
			// A label that starts with a NUL is empty: `b` jumps to the end.
			(&["-n", "-f", "s.sed"], b"b \0x\np\n", ""),
		] {
			std::fs::write(&script, text).unwrap();
			let (code, capture) = crate::host::run_util::<Sed>(args, "a\n", dir.path());
			let text = String::from_utf8_lossy(text);
			assert_eq!((code, capture.out().as_str()), (0, expected), "{text:?}: {}", capture.err());
		}
		// So is the label of a `:` that starts with a NUL, which GNU refuses.
		std::fs::write(&script, b":\0x\np\n").unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", "-f", "s.sed"], "a\n", dir.path());
		assert_eq!((code, capture.out().as_str()), (1, ""), "{}", capture.err());
		assert!(capture.err().contains("\":\" lacks a label"), "{}", capture.err());
	}

	#[test]
	fn builtin_executes_e_commands() {
		// GNU `e command` prints the output as-is before the cycle's output;
		// bare `e` runs the pattern space and replaces it, minus one newline.
		for (script, stdin, expected) in [
			("1e echo run", "x\n", "run\nx\n"),
			("e printf nonl", "x\n", "nonlx\n"),
			("e", "echo hi\n", "hi\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], stdin, "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "{script}: {}", capture.err());
		}

		let (code, capture) = crate::host::run_util::<Sed>(&["--sandbox", "e"], "x\n", "/");
		assert_eq!(
			(code, capture.err().as_str()),
			(1, "sed: -e expression #1, char 1: e/r/w commands disabled in sandbox mode\n")
		);
	}

	#[test]
	fn builtin_appends_one_line_per_r_command() {
		// GNU `R` queues the next line of a file kept open across cycles and
		// files; commands naming the same file share it, and EOF queues nothing.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("r"), "L1\nL2\n").unwrap();
		for (args, stdin, expected) in [
			(&["R /dev/stdin", "r"][..], "1\n2\n", "L1\n1\nL2\n2\n"),
			(&["R r\nR r"][..], "1\n2\n", "1\nL1\nL2\n2\n"),
			(&["R r", "-", "r"][..], "1\n2\n3\n", "1\nL1\n2\nL2\n3\nL1\nL2\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!((code, capture.out().as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
	}

	/// Contract: sed holds a line, its pattern and hold spaces; a line past the
	/// limit fails with the named error and GNU sed's status for a failed read,
	/// 4 (GNU sed 4.9 sed/utils.h:25, sed/utils.c:258-259); spaces that `N`,
	/// `G` or `H` grow past it fail with the named error and GNU sed's status
	/// for a space it cannot grow, 1 (GNU sed 4.9 sed/execute.c:153,
	/// lib/xalloc-die.c:34, lib/exitfail.c:24); short lines far past it in all
	/// pass, and a regular file larger than a quarter of the limit streams
	/// instead of being read whole.
	#[test]
	fn held_input_past_the_limit_fails_with_the_named_error() {
		let run =
			|args: &[&str], stdin: &str| crate::host::run_util_limited::<Sed>(args, stdin, "/", 16);
		let (code, capture) = run(&["-n", "$p"], "0123456789abcdefXYZ");
		assert_eq!((code, capture.out().as_str()), (4, ""));
		assert!(
			capture
				.err()
				.contains("input exceeds 16 bytes, the most a read keeps"),
			"{}",
			capture.err()
		);
		let many = "line\n".repeat(20) + "last\n";
		let (code, capture) = run(&["-n", "$p"], &many);
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "last\n", ""));
		for script in [":a;N;ba", "H;$!d;x", "G;h"] {
			let (code, capture) = run(&[script], &many);
			assert_eq!(code, 1, "{script}: {}", capture.err());
			assert!(capture.err().contains("input exceeds 16 bytes"), "{script}: {}", capture.err());
		}
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("big"), &many).unwrap();
		let (code, capture) =
			crate::host::run_util_limited::<Sed>(&["-n", "$p", "big"], "", dir.path(), 16);
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "last\n", ""));
	}

	/// Contract: everything sed holds at one time counts against one limit:
	/// the text a command builds (`s`, `y`, `G`, `h`) is charged against the
	/// room left beside the pattern and hold spaces, before it is allocated,
	/// and past it the command fails with the named error. So `:a;s/.*/&&/;ba`
	/// fails once the pattern space and its double no longer fit together
	/// (at 32 bytes of a limit of 64, never printing 64), `y` fails when the
	/// old and the new pattern space together pass the limit, and `G`
	/// counts the hold space and its copy; within the limit they run. The
	/// status is GNU sed's for a space it cannot grow, 1: GNU sed 4.9
	/// sed/execute.c:153 `resize_line` → `REALLOC` → lib/xmalloc.c:85-86
	/// `xalloc_die ()` → lib/xalloc-die.c:34 `error (exit_failure, ...)`,
	/// lib/exitfail.c:24 `exit_failure = EXIT_FAILURE`.
	#[test]
	fn a_command_growing_the_spaces_past_the_limit_fails_with_the_named_error() {
		let run =
			|args: &[&str], stdin: &str| crate::host::run_util_limited::<Sed>(args, stdin, "/", 64);
		let refused = ": input exceeds 64 bytes, the most a read keeps\n";
		let scripts = [
			":a;s/.*/&&/;ba",
			":a;s/.*/&&/;/x{100}/!ba",
			":a;s/(.*)/\\1\\1/;/x{100}/!ba",
			":a;s/x/xx/g;/x{100}/!ba",
		];
		for script in scripts {
			let (code, capture) = run(&["-E", script], "x\n");
			assert_eq!((code, capture.out().as_str()), (1, ""), "{script}: {}", capture.err());
			let err = capture.err();
			assert!(err.starts_with("sed: ") && err.ends_with(refused), "{script}: {err}");
			assert!(!err.contains("read error"), "{script}: {err}");
		}
		// Charged against the room left, before it is built: from 32 bytes
		// the double (64) does not fit beside the 32, so `p` never prints it.
		let (code, capture) = run(&["-E", "-n", ":a;s/.*/&&/p;ba"], "x\n");
		assert_eq!(code, 1, "{}", capture.err());
		assert_eq!(capture.out().lines().map(str::len).max(), Some(32), "{}", capture.out());
		let (code, capture) = run(&["h;G;G;G"], &("x".repeat(20) + "\n"));
		assert_eq!((code, capture.out().as_str()), (1, ""), "{}", capture.err());
		assert!(capture.err().ends_with(refused), "{}", capture.err());
		// `y` builds a new pattern space beside the old one: 40 + 40 bytes
		// pass the limit, also when no character grows.
		for script in ["y/x/y/", "y/x/\u{e9}/"] {
			let (code, capture) = run(&[script], &("x".repeat(40) + "\n"));
			assert_eq!((code, capture.out().as_str()), (1, ""), "{script}: {}", capture.err());
			assert!(capture.err().ends_with(refused), "{script}: {}", capture.err());
		}
		let (code, capture) = run(&["y/x/\u{e9}/"], &("x".repeat(20) + "\n"));
		assert_eq!(
			(code, capture.out(), capture.err()),
			(0, "\u{e9}".repeat(20) + "\n", String::new())
		);
		// A line is read beside the hold space: 25 bytes held, then a line of
		// 45 is a read past the limit, GNU sed's status 4 for a failed read.
		let (code, capture) = run(&["1h;1d"], &("x".repeat(25) + "\n" + &"y".repeat(45) + "\n"));
		assert_eq!((code, capture.out().as_str()), (4, ""), "{}", capture.err());
		let err = capture.err();
		assert!(err.starts_with("sed: read error on ") && err.ends_with(refused), "{err}");
		let (code, capture) = run(&["-E", ":a;s/.*/&&/;/x{32}/!ba"], "x\n");
		assert_eq!((code, capture.out(), capture.err()), (0, "x".repeat(32) + "\n", String::new()));
	}

	/// Contract: what sed reads beside its input lines is held within the
	/// limit too: a script line (`-f`) and a line `R` queues fail past it with
	/// the named error and status 4, and within it they run (a line `R`
	/// queues takes a slot in the queue too, so the short one runs at 64). On
	/// Unix the output of the `e` flag's command is read only up to the limit,
	/// so a command that never stops (`yes`) fails with the named error and
	/// status 1 (with no bound it is read until memory runs out), and a
	/// regular file held whole counts with the spaces: `h;G;G` of a 4-byte
	/// file holds 11 + 3 bytes of spaces beside its 4.
	#[test]
	fn script_lines_r_lines_and_command_output_are_held_within_the_limit() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("script"), format!("s/x/{}/\n", "y".repeat(40))).unwrap();
		std::fs::write(dir.path().join("long"), "z".repeat(40) + "\n").unwrap();
		std::fs::write(dir.path().join("short"), "z\n").unwrap();
		let run = |args: &[&str], limit: usize| {
			crate::host::run_util_limited::<Sed>(args, "x\n", dir.path(), limit)
		};
		let refused = "input exceeds 32 bytes, the most a read keeps\n";
		let (code, capture) = run(&["-f", "script"], 32);
		assert_eq!((code, capture.out().as_str()), (4, ""), "{}", capture.err());
		assert!(capture.err().ends_with(refused), "{}", capture.err());
		let (code, capture) = run(&["-f", "script"], 64);
		assert_eq!((code, capture.out()), (0, "y".repeat(40) + "\n"), "{}", capture.err());
		let (code, capture) = run(&["R long"], 32);
		assert_eq!((code, capture.out().as_str()), (4, ""), "{}", capture.err());
		let err = capture.err();
		assert!(err.starts_with("sed: read error on long: ") && err.ends_with(refused), "{err}");
		let (code, capture) = run(&["R short"], 64);
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "x\nz\n", ""));
		#[cfg(unix)]
		{
			let (code, capture) = run(&["s/.*/yes/e"], 32);
			assert_eq!((code, capture.out().as_str()), (1, ""), "{}", capture.err());
			assert!(capture.err().ends_with(&format!("sed: -: {refused}")), "{}", capture.err());
			std::fs::write(dir.path().join("four"), "abc\n").unwrap();
			let file = |script: &str| {
				crate::host::run_util_limited::<Sed>(&[script, "four"], "", dir.path(), 16)
			};
			let (code, capture) = file("h;G;G");
			assert_eq!((code, capture.out().as_str()), (1, ""), "{}", capture.err());
			assert!(
				capture
					.err()
					.ends_with("four: input exceeds 16 bytes, the most a read keeps\n"),
				"{}",
				capture.err()
			);
			let (code, capture) = file("h;G");
			assert_eq!((code, capture.out().as_str()), (0, "abc\nabc\n"), "{}", capture.err());
		}
	}

	/// Contract: the output of the command of `e` and `s///e` is held beside
	/// what sed holds already: the pattern space (for `e` alone and `s///e`,
	/// the command itself), the hold space, the input held whole and the
	/// lines `R` queued. So it is read only up to the room they leave: past
	/// it sed fails with the named error and status 1, and `e command` writes
	/// none of it; up to it sed runs. At a limit of 64, 30 bytes held and a
	/// line of 1 leave 33 bytes for `e command`, and 10 bytes held and the
	/// 14-byte command `printf %041d 0` leave 40 for `e` and `s///e`.
	#[cfg(unix)]
	#[test]
	fn command_output_is_read_within_the_room_beside_what_sed_holds() {
		let run =
			|args: &[&str], stdin: &str| crate::host::run_util_limited::<Sed>(args, stdin, "/", 64);
		let refused = "sed: -: input exceeds 64 bytes, the most a read keeps\n".to_owned();
		let held = "h".repeat(30) + "\ny\n";
		let (code, capture) = run(&["-n", "-e", "1{h;d;}", "-e", "2e printf %040d 0"], &held);
		assert_eq!((code, capture.out(), capture.err()), (1, String::new(), refused.clone()));
		let (code, capture) = run(&["-n", "-e", "1{h;d;}", "-e", "2e printf %033d 0"], &held);
		assert_eq!((code, capture.out(), capture.err()), (0, "0".repeat(33), String::new()));
		for (width, fits) in [(41, false), (40, true)] {
			let command = format!("printf %0{width}d 0");
			let held = "h".repeat(10) + "\n";
			for (script, stdin) in [
				("2e".to_owned(), format!("{held}{command}\n")),
				(format!("2s/.*/{command}/e"), format!("{held}y\n")),
			] {
				let (code, capture) = run(&["-e", "1{h;d;}", "-e", &script], &stdin);
				let expected = if fits {
					(0, "0".repeat(width) + "\n", String::new())
				} else {
					(1, String::new(), refused.clone())
				};
				assert_eq!((code, capture.out(), capture.err()), expected, "{script}");
			}
		}
	}

	/// Contract: the copy of the command that the shell's command line takes
	/// (`command_copy`: on Unix the command and a NUL) counts beside what sed
	/// holds before sed makes it, for `e` alone, `s///e` and `e command`. At a
	/// limit of 64 KiB, the 20,002-byte command `: x...` made from a line of
	/// 20,000 runs (with its copy 40,005 bytes), and the one made from a line
	/// of 40,000 fails with the named error and status 1 before the shell
	/// starts (80,005 bytes); `e` with a 20,002-byte command of its own runs
	/// beside a line of 20,000 and fails beside a line of 50,000. Failure
	/// mode: the copy was not counted, and the shell started with 80,005
	/// bytes held where the limit is 65,536.
	#[cfg(unix)]
	#[test]
	fn the_copy_of_the_command_e_runs_counts_beside_what_sed_holds() {
		let run = |script: &str, stdin: &str| {
			crate::host::run_util_limited::<Sed>(&["-e", script], stdin, "/", 64 << 10)
		};
		let line = |len: usize| "x".repeat(len) + "\n";
		let refused = "sed: -: input exceeds 65536 bytes, the most a read keeps\n".to_owned();
		for script in ["s/^/: /e", "s/^/: /;e"] {
			let (code, capture) = run(script, &line(20_000));
			let ran = (0, "\n".to_owned(), String::new());
			assert_eq!((code, capture.out(), capture.err()), ran, "{script}");
			let (code, capture) = run(script, &line(40_000));
			let failed = (1, String::new(), refused.clone());
			assert_eq!((code, capture.out(), capture.err()), failed, "{script}");
		}
		let own = format!("e : {}", "x".repeat(20_000));
		let (code, capture) = run(&own, &line(20_000));
		assert_eq!((code, capture.out(), capture.err()), (0, line(20_000), String::new()));
		let (code, capture) = run(&own, &line(50_000));
		assert_eq!((code, capture.out(), capture.err()), (1, String::new(), refused));
	}

	/// Contract: the lines `R` queues wait until the end of the cycle, so they
	/// are held together beside the spaces, each with its slot in the queue.
	/// At a limit of 96 a second 41-byte line does not fit beside the first,
	/// its slot and a line of 1: its read fails with the named error and GNU
	/// sed's status for a failed read, 4, before anything is written. A
	/// command builds its text beside the queue too. Each cycle writes its
	/// queue and drops it, so one line a cycle runs.
	#[test]
	fn lines_r_queues_are_held_together_with_the_spaces() {
		let dir = tempfile::tempdir().unwrap();
		let line = "z".repeat(40) + "\n";
		std::fs::write(dir.path().join("f"), line.repeat(2)).unwrap();
		let run = |args: &[&str], stdin: &str| {
			crate::host::run_util_limited::<Sed>(args, stdin, dir.path(), 96)
		};
		let refused = "input exceeds 96 bytes, the most a read keeps\n";
		let (code, capture) = run(&["-n", "-e", "R f", "-e", "R f"], "x\n");
		assert_eq!(
			(code, capture.out(), capture.err()),
			(4, String::new(), format!("sed: read error on f: {refused}"))
		);
		let (code, capture) = run(&["-e", "R f", "-e", "s/.*/&&&&/"], &("x".repeat(10) + "\n"));
		assert_eq!(
			(code, capture.out(), capture.err()),
			(1, String::new(), format!("sed: -: {refused}"))
		);
		let (code, capture) = run(&["R f"], "x\ny\n");
		assert_eq!(
			(code, capture.out(), capture.err()),
			(0, format!("x\n{line}y\n{line}"), String::new())
		);
	}

	/// Contract: a replacement with a case conversion is charged at the bytes
	/// the conversion gives. At a limit of 64, 15 Kelvin signs (45 bytes)
	/// lower to 15 `k`, which fit the 19 bytes left beside them, and 14 `ɐ`
	/// (28 bytes) upper to 14 `Ɐ` (42 bytes), which do not fit the 36 left:
	/// `s` fails with the named error before it builds them. Charged at the 28
	/// bytes it copies, the result would pass its room as it is built; a debug
	/// assertion in `substitute` checks that it never does.
	#[test]
	fn a_case_conversion_is_charged_at_the_bytes_it_gives() {
		let run = |script: &str, stdin: &str| {
			crate::host::run_util_limited::<Sed>(&[script], stdin, "/", 64)
		};
		let refused = "sed: -: input exceeds 64 bytes, the most a read keeps\n".to_owned();
		let kelvin = "\u{212a}".repeat(15) + "\n";
		let turned = |n: usize| "\u{250}".repeat(n) + "\n";
		for (lower, upper) in [
			(r"s/.*/\L&/", r"s/.*/\U&/"),
			(r"s/\(.*\)/\L\1/", r"s/\(.*\)/\U\1/"),
			(r"s/./\L&/g", r"s/./\U&/g"),
		] {
			let (code, capture) = run(lower, &kelvin);
			assert_eq!(
				(code, capture.out(), capture.err()),
				(0, "k".repeat(15) + "\n", String::new()),
				"{lower}"
			);
			let (code, capture) = run(upper, &turned(14));
			assert_eq!(
				(code, capture.out(), capture.err()),
				(1, String::new(), refused.clone()),
				"{upper}"
			);
			let (code, capture) = run(upper, &turned(10));
			assert_eq!(
				(code, capture.out(), capture.err()),
				(0, "\u{2c6f}".repeat(10) + "\n", String::new()),
				"{upper}"
			);
		}
	}

	/// Contract: `G`, `x` and `N` copy a line borrowed from an input file held
	/// whole into a buffer of the pattern space's own. The room is checked
	/// before that copy: past it they fail with the named error and copy
	/// nothing (a debug assertion in `pattern_within` checks the copy), and
	/// within it they run. At a limit of 64 a 16-byte file is held whole, and
	/// `H` grows the hold space to the 48 bytes left beside it.
	#[cfg(unix)]
	#[test]
	fn a_line_of_a_file_held_whole_is_copied_only_within_the_room() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("one"), "0123456789abcde\n").unwrap();
		std::fs::write(dir.path().join("two"), "0123456\n89abcde\n").unwrap();
		let run = |script: &str, file: &str| {
			crate::host::run_util_limited::<Sed>(&[script, file], "", dir.path(), 64)
		};
		for (script, file) in [
			("H;H;H;G", "one"),
			("H;H;H;H;H;H;G", "two"),
			("H;H;H;H;H;H;x", "two"),
			("H;H;H;H;H;H;N", "two"),
		] {
			let (code, capture) = run(script, file);
			let refused = format!("sed: {file}: input exceeds 64 bytes, the most a read keeps\n");
			assert_eq!((code, capture.out(), capture.err()), (1, String::new(), refused), "{script}");
		}
		for (script, file, out) in [
			("G", "one", "0123456789abcde\n\n"),
			("x", "one", "\n"),
			("N", "two", "0123456\n89abcde\n"),
		] {
			let (code, capture) = run(script, file);
			assert_eq!(
				(code, capture.out(), capture.err()),
				(0, out.to_owned(), String::new()),
				"{script}"
			);
		}
	}

	/// Contract: the lines `N` holds grow to take the next line only within
	/// the room left beside that line, read into a buffer of its own, and
	/// beside the hold space, the input held whole and the append queue: past
	/// it `N` fails with the named error and status 1, though the line alone
	/// fits beside the lines held. At a limit of 16 the 7-byte second line is
	/// read beside the 7 bytes `N` holds, and the 15 bytes of both do not fit
	/// beside it; a 1-byte first line does.
	#[test]
	fn the_lines_n_holds_grow_only_within_the_room() {
		let run = |stdin: &str| crate::host::run_util_limited::<Sed>(&["N"], stdin, "/", 16);
		let (code, capture) = run("aaaaaaa\nbbbbbbb\n");
		let refused = "sed: -: input exceeds 16 bytes, the most a read keeps\n";
		assert_eq!((code, capture.out(), capture.err()), (1, String::new(), refused.to_owned()));
		let (code, capture) = run("a\nbbbbbbb\n");
		assert_eq!(
			(code, capture.out(), capture.err()),
			(0, "a\nbbbbbbb\n".to_owned(), String::new())
		);
	}

	/// Contract: sed opens the next file only when a `$` (or an `n` or `N` on
	/// the last line) asks whether input follows, as GNU does, and reads it
	/// only when it reaches it; so only the file it edits is held, and counts
	/// with the spaces. At a limit of 64, `h;G` of a 16-byte file fits beside
	/// that file alone; with no `$` the next file opens only once the first
	/// has ended, and a `$` on the first file's last line opens the next
	/// 16-byte file but does not read it, so `h;G` fits there too. With `-s`
	/// sed opens each file only when it reaches it. Failure mode: the file a
	/// `$` opened was read whole then, so both were held and `h;G` failed
	/// with the named error.
	#[cfg(unix)]
	#[test]
	fn a_file_opened_ahead_counts_with_the_spaces() {
		let dir = tempfile::tempdir().unwrap();
		let line = "0123456789abcde\n";
		for name in ["a", "b"] {
			std::fs::write(dir.path().join(name), line).unwrap();
		}
		let run = |args: &[&str]| crate::host::run_util_limited::<Sed>(args, "", dir.path(), 64);
		let (code, capture) = run(&["h;G", "a"]);
		assert_eq!((code, capture.out(), capture.err()), (0, line.repeat(2), String::new()));
		let (code, capture) = run(&["h;G", "a", "b"]);
		assert_eq!((code, capture.out(), capture.err()), (0, line.repeat(4), String::new()));
		let (code, capture) = run(&["$=;h;G", "a", "b"]);
		let numbered = line.repeat(2) + "2\n" + &line.repeat(2);
		assert_eq!((code, capture.out(), capture.err()), (0, numbered, String::new()));
		let (code, capture) = run(&["-s", "$=;h;G", "a", "b"]);
		let each = format!("1\n{}", line.repeat(2));
		assert_eq!((code, capture.out(), capture.err()), (0, each.repeat(2), String::new()));
	}

	/// Contract: sed opens the next file before it edits one, but reads a
	/// regular file only when it reaches it, and whole only within the room
	/// left beside what it holds then: the hold space and the lines a pending
	/// `N` holds. A larger file streams, so no file is loaded past the limit
	/// and charged after, and a regular file opened ahead holds none of its
	/// input. At a limit of 64 the 16-byte `c` streams beside a 51-byte hold
	/// space, and the 2-byte `b` before it is held alone; and so beside a
	/// 31-byte hold space and the 21-byte line a pending `N` holds.
	#[cfg(unix)]
	#[test]
	fn a_file_opened_ahead_is_read_whole_only_within_the_room() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("b"), "y\n").unwrap();
		let lines: String = (1..=8).map(|n| format!("{n}\n")).collect();
		std::fs::write(dir.path().join("c"), lines).unwrap();
		let run = |script: &[&str], operands: &[&str], stdin: &str| {
			let args: Vec<&str> = ["-n"].iter().chain(script).chain(operands).copied().collect();
			crate::host::run_util_limited::<Sed>(&args, stdin, dir.path(), 64)
		};
		let stdin = "h".repeat(50) + "\n";
		let (code, capture) = run(&["-e", "1x", "-e", "$p"], &["-", "b", "c"], &stdin);
		assert_eq!((code, capture.out(), capture.err()), (0, "8\n".to_owned(), String::new()));
		let stdin = "h".repeat(30) + "\n" + &"p".repeat(20) + "\n";
		let (code, capture) = run(&["-e", "1x", "-e", "2N", "-e", "$p"], &["-", "c"], &stdin);
		assert_eq!((code, capture.out(), capture.err()), (0, "8\n".to_owned(), String::new()));
	}

	/// Contract: a `$` test on the last line of a file opens the next file
	/// while the pattern space is held, and that file holds nothing until the
	/// run reaches it, so it is never loaded beside the pattern space. At a
	/// limit of 64, beside a 20-byte line and a 30-byte hold space, the
	/// 16-byte `c` is opened and not read, and `$!=` numbers every line but
	/// the last. Failure mode: `c` was read whole when the `$` opened it, and
	/// the check after the command failed with the named error.
	#[cfg(unix)]
	#[test]
	fn a_file_a_last_line_test_opens_is_read_only_when_reached() {
		let dir = tempfile::tempdir().unwrap();
		let numbers = |n: usize| (1..=n).map(|n| format!("{n}\n")).collect::<String>();
		std::fs::write(dir.path().join("c"), numbers(8)).unwrap();
		let stdin = "h".repeat(30) + "\n" + &"p".repeat(20) + "\n";
		let args = ["-n", "-e", "1x", "-e", "$!=", "-", "c"];
		let (code, capture) = crate::host::run_util_limited::<Sed>(&args, &stdin, dir.path(), 64);
		assert_eq!((code, capture.out(), capture.err()), (0, numbers(9), String::new()));
	}

	/// Contract: `l` writes its text in pieces, as GNU sed writes each escape
	/// as it makes it (sed 4.9 sed/execute.c:954), so it keeps at most
	/// `LIST_PIECE` bytes of a text that can be four times the pattern space
	/// (a debug assertion in `list` checks that). The pieces change nothing it
	/// writes: `l 0` folds nothing, and `l 9000` folds before the escape that
	/// would reach column 9000, after 2249 escapes of 4 bytes.
	#[test]
	fn l_writes_its_text_in_pieces() {
		let line = "\x01".repeat(3000) + "\n";
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", "l 0"], &line, "/");
		assert_eq!(
			(code, capture.out(), capture.err()),
			(0, r"\001".repeat(3000) + "$\n", String::new())
		);
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", "l 9000"], &line, "/");
		let folded = r"\001".repeat(2249) + "\\\n" + &r"\001".repeat(751) + "$\n";
		assert_eq!((code, capture.out(), capture.err()), (0, folded, String::new()));
	}

	/// Contract: sed counts each buffer by the memory it keeps, and gives
	/// back the spare capacity it keeps before it refuses a line or a
	/// command, so what fits by length still runs. At a limit of 64, `2h`
	/// keeps its 1-byte line in the 31-byte buffer of the line before, and
	/// the 41-byte line after fits once that buffer gives back its 30 spare
	/// bytes.
	#[test]
	fn spare_capacity_is_given_back_before_a_refusal() {
		let input = "x".repeat(31) + "\nb\n" + &"y".repeat(40) + "\n";
		let (code, capture) = crate::host::run_util_limited::<Sed>(&["1h;2h"], &input, "/", 64);
		assert_eq!((code, capture.out(), capture.err()), (0, input, String::new()));
	}

	/// Contract: the entries `a`, `r` and `R` queue wait until the end of the
	/// cycle, so each is charged before the queue grows: its slot in the
	/// queue, and the path `r` copies or the line `R` reads. A loop that
	/// queues an entry on each pass fails with the named error and status 1
	/// before it writes anything, where the queue would grow with no bound;
	/// a short loop runs. At a limit of 4096, 300 slots of an entry's size
	/// (32 bytes on a 64-bit target) do not fit.
	#[test]
	fn the_append_queue_is_held_within_the_limit() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f"), "y\n".repeat(300)).unwrap();
		let run = |queue: &str, passes: usize| {
			let until = format!("/x\\{{{passes}\\}}/!ba");
			let args = ["-n", "-e", ":a", "-e", queue, "-e", "s/^/x/", "-e", until.as_str()];
			crate::host::run_util_limited::<Sed>(&args, "\n", dir.path(), 4096)
		};
		let refused = "sed: -: input exceeds 4096 bytes, the most a read keeps\n";
		for queue in ["a x", "r missing", "R f"] {
			let (code, capture) = run(queue, 300);
			assert_eq!(
				(code, capture.out(), capture.err()),
				(1, String::new(), refused.to_owned()),
				"{queue}"
			);
		}
		let (code, capture) = run("a x", 10);
		assert_eq!((code, capture.out(), capture.err()), (0, "x\n".repeat(10), String::new()));
	}

	/// Contract: `l` keeps its text in one buffer of at most `LIST_PIECE`
	/// bytes and no more than the room beside what sed holds, its markers
	/// (the fold's `\`, the final `$`) counted (a debug assertion in `list`
	/// checks that); the pieces change nothing it writes. `l 0` of 1024 bytes
	/// fills a piece with escapes before its `$`, `l 4098` folds after them,
	/// and at a limit of 64 a 20-byte line leaves 43 bytes for the text.
	#[test]
	fn l_keeps_its_text_within_a_piece_and_the_room() {
		let escapes = |n: usize| r"\001".repeat(n);
		let line = |n: usize| "\x01".repeat(n) + "\n";
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", "l 0"], &line(1024), "/");
		assert_eq!((code, capture.out(), capture.err()), (0, escapes(1024) + "$\n", String::new()));
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", "l 4098"], &line(1025), "/");
		let folded = escapes(1024) + "\\\n" + &escapes(1) + "$\n";
		assert_eq!((code, capture.out(), capture.err()), (0, folded, String::new()));
		let (code, capture) =
			crate::host::run_util_limited::<Sed>(&["-n", "l 0"], &line(20), "/", 64);
		assert_eq!((code, capture.out(), capture.err()), (0, escapes(20) + "$\n", String::new()));
	}

	/// Contract: each file `R` reads lines from stays open across cycles with
	/// a read buffer of its own (8 KiB, or an eighth of the limit when that is
	/// less), which holds the bytes read ahead of the line. The buffer counts
	/// with the spaces and the queue from when the file opens until it
	/// closes at its end: past the limit the open fails with the named error
	/// and GNU sed's status for a failed read, 4 (cited at
	/// `held_input_past_the_limit_fails_with_the_named_error`). At a limit of
	/// 64 KiB, 24 files of a 2-byte line and 4 KiB after it keep 8 KiB each:
	/// seven fit, the eighth does not. Read one at a time to its end, each
	/// gives its buffer back when it closes, and all 24 run. Failure mode: the
	/// buffers were not counted, and the 24 ran holding 96 KiB read ahead
	/// past a limit of 64 KiB.
	#[test]
	fn the_read_buffer_of_each_file_r_reads_counts_while_it_is_open() {
		let dir = tempfile::tempdir().unwrap();
		let tail = "b".repeat(4095) + "\n";
		for n in 1..=24 {
			std::fs::write(dir.path().join(format!("f{n}")), "a\n".to_owned() + &tail).unwrap();
			std::fs::write(dir.path().join(format!("g{n}")), "a\n").unwrap();
		}
		let run = |script: String| {
			crate::host::run_util_limited::<Sed>(&["-n", &script], "x\n", dir.path(), 64 << 10)
		};
		let reads = |count: usize, each: &str| -> String {
			(1..=count).map(|n| each.replace('N', &n.to_string())).collect()
		};
		let refused = "sed: read error on f8: input exceeds 65536 bytes, the most a read keeps\n";
		let (code, capture) = run(reads(7, "R fN\n"));
		assert_eq!((code, capture.out(), capture.err()), (0, "a\n".repeat(7), String::new()));
		let (code, capture) = run(reads(24, "R fN\n"));
		assert_eq!((code, capture.out(), capture.err()), (4, String::new(), refused.to_owned()));
		let (code, capture) = run(reads(24, "R gN\nR gN\n"));
		assert_eq!((code, capture.out(), capture.err()), (0, "a\n".repeat(24), String::new()));
	}

	/// Contract: each file `w`, `W` or `s///w` writes keeps an output buffer
	/// of the file's block (its `st_blksize`, 4 to 8 KiB) from when the
	/// script opens it until sed ends, and the buffer holds copies of the
	/// lines written. The buffer counts against the limit when the file
	/// opens: past it the file does not open, with the error and status sed
	/// gives a file it cannot open (`couldn't open file`, 4) and the limit's
	/// text, before a line is read. At a limit of 64 KiB the buffers of 24
	/// files do not fit: with a block of 4 KiB the 17th fails. Four fit
	/// beside a 3 KiB record, and each file holds it. Failure mode: the
	/// buffers were not counted, so 24 files held 24 copies of the record,
	/// 72 KiB, past a limit of 64 KiB.
	#[test]
	fn the_output_buffer_of_each_w_file_counts_from_when_it_opens() {
		let dir = tempfile::tempdir().unwrap();
		let probe = std::fs::File::create(dir.path().join("probe")).unwrap();
		let block = named_writer::block_size(omp_vfs::Metadata::from_file(&probe).unwrap().blksize());
		let record = "r".repeat(3071) + "\n";
		let run = |script: String| {
			crate::host::run_util_limited::<Sed>(&["-n", &script], &record, dir.path(), 64 << 10)
		};
		let writes = |count: usize, each: &str| -> String {
			(1..=count).map(|n| each.replace('N', &n.to_string())).collect()
		};
		let refused = |n: usize| {
			format!("sed: couldn't open file w{n}: input exceeds 65536 bytes, the most a read keeps\n")
		};
		let (code, capture) = run(writes(4, "w wN\n"));
		assert_eq!((code, capture.out(), capture.err()), (0, String::new(), String::new()));
		for n in 1..=4 {
			assert_eq!(std::fs::read_to_string(dir.path().join(format!("w{n}"))).unwrap(), record);
		}
		for each in ["w wN\n", "W wN\n", "s/^/&/w wN\n"] {
			let (code, capture) = run(writes(24, each));
			assert_eq!(
				(code, capture.out(), capture.err()),
				(4, String::new(), refused((64 << 10) / block + 1)),
				"{each:?}"
			);
		}
	}

	/// Contract: sed counts the buffer of a `w`, `W` or `s///w` file before
	/// it opens the file, so a file past the limit is neither truncated nor
	/// created: at a limit of 64 KiB, once the files before it fill the
	/// limit with their blocks (16 files of 4 KiB), the next file, which
	/// holds bytes, keeps them, and a next file that does not exist is not
	/// made, while sed fails with `couldn't open file` and status 4. Failure
	/// mode: sed opened the file, which truncated it, and only then found its
	/// buffer past the limit, so the file lost its bytes.
	#[test]
	fn a_w_file_past_the_limit_keeps_its_bytes() {
		let dir = tempfile::tempdir().unwrap();
		let probe = std::fs::File::create(dir.path().join("probe")).unwrap();
		let block = named_writer::block_size(omp_vfs::Metadata::from_file(&probe).unwrap().blksize());
		let past = (64 << 10) / block + 1;
		let run = |script: String| {
			crate::host::run_util_limited::<Sed>(&["-n", &script], "x\n", dir.path(), 64 << 10)
		};
		let writes = |each: &str| -> String {
			(1..=past).map(|n| each.replace('N', &n.to_string())).collect()
		};
		let message = format!(
			"sed: couldn't open file w{past}: input exceeds 65536 bytes, the most a read keeps\n"
		);
		let refused = (4, String::new(), message);
		let kept = dir.path().join(format!("w{past}"));
		for each in ["w wN\n", "W wN\n", "s/^/&/w wN\n"] {
			std::fs::write(&kept, "keep\n").unwrap();
			let (code, capture) = run(writes(each));
			assert_eq!((code, capture.out(), capture.err()), refused, "{each:?}");
			assert_eq!(std::fs::read_to_string(&kept).unwrap(), "keep\n", "{each:?}");
			std::fs::remove_file(&kept).unwrap();
			let (code, capture) = run(writes(each));
			assert_eq!((code, capture.out(), capture.err()), refused, "{each:?}");
			assert!(!kept.exists(), "{each:?}: sed made w{past}");
		}
	}

	/// Contract: `r` copies its file at the end of the cycle through a chunk
	/// (8 KiB, or an eighth of the limit when that is less), which counts
	/// beside the pattern and hold spaces and the append queue: past the
	/// limit, once sed has given back the spare capacity it keeps, the copy
	/// fails with the named error and GNU sed's status for a failed read, 4,
	/// before it reads the file. At a limit of 64 KiB, a line of 28,800 bytes
	/// held twice (`h`) and the queue leave less than 8 KiB; a line of 20,000
	/// bytes leaves more, and `r` copies the file. After `1h` holds a line of
	/// 30,000 bytes, `2h` keeps a 1-byte line in its buffer, and the chunk
	/// fits once the spaces give back their spare bytes. `0r` copies where it
	/// stands, on line 1, beside the buffers of the `w` files the script
	/// opened and the line: 56 KiB of them leave room for the chunk and no
	/// more, so line 1 beside them passes the limit, and a block less of them
	/// leaves room for both.
	/// Failure mode: the chunk was not counted, and `r` copied through 8 KiB
	/// past the limit.
	#[test]
	fn the_chunk_r_copies_its_file_in_counts_beside_what_sed_holds() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f"), "y\n").unwrap();
		let run = |script: &str, stdin: &str| {
			crate::host::run_util_limited::<Sed>(&["-n", script], stdin, dir.path(), 64 << 10)
		};
		let line = |len: usize| "x".repeat(len) + "\n";
		let refused = "sed: read error on f: input exceeds 65536 bytes, the most a read keeps\n";
		let (code, capture) = run("h;r f", &line(20_000));
		assert_eq!((code, capture.out(), capture.err()), (0, "y\n".to_owned(), String::new()));
		let (code, capture) = run("h;r f", &line(28_800));
		assert_eq!((code, capture.out(), capture.err()), (4, String::new(), refused.to_owned()));
		let (code, capture) = run("1h;2h;2r f", &(line(30_000) + "b\n"));
		assert_eq!((code, capture.out(), capture.err()), (0, "y\n".to_owned(), String::new()));
		let probe = std::fs::File::create(dir.path().join("probe")).unwrap();
		let block = named_writer::block_size(omp_vfs::Metadata::from_file(&probe).unwrap().blksize());
		let first = |writers: usize| -> String {
			(1..=writers).map(|n| format!("w w{n}\n")).collect::<String>() + "0r f"
		};
		let (code, capture) = run(&first((56 << 10) / block - 1), &line(1));
		assert_eq!((code, capture.out(), capture.err()), (0, "y\n".to_owned(), String::new()));
		let (code, capture) = run(&first((56 << 10) / block), &line(1));
		assert_eq!((code, capture.out(), capture.err()), (4, String::new(), refused.to_owned()));
	}

	#[test]
	fn builtin_substitutes_from_the_nth_match_with_ng() {
		// GNU `s///Ng` replaces the Nth match and every one after it.
		let (code, capture) = crate::host::run_util::<Sed>(&["s/x/y/2g"], "x x x x\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "x y y y\n"), "{}", capture.err());
	}

	#[test]
	fn builtin_reuses_groups_after_a_whole_match_replacement() {
		let script = r"s/(.)[0-9]/<&>/2;s//\1/2g";
		let (code, capture) = crate::host::run_util::<Sed>(&["-E", script], "a1 é2 z3\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "a1 <é> z\n");
	}

	#[test]
	fn builtin_substitutes_empty_matches_around_multibyte_characters() {
		let (code, capture) = crate::host::run_util::<Sed>(&["s/ */_/g"], "café au lait\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "_c_a_f_é_a_u_l_a_i_t_\n");
		let (code, capture) = crate::host::run_util::<Sed>(&["s/x*/-/2"], "éa\n", "/");
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "é-a\n");
	}

	#[test]
	fn builtin_reports_regex_errors_in_glibc_wording() {
		// Scripts written for GNU sed are debugged from glibc's regex messages and
		// GNU's char positions, not the engine's own error text.
		for (args, expected) in [
			(&[r"s/\(a/b/"][..], r"char 8: Unmatched ( or \("),
			(&[r"s/a\)/b/"][..], r"char 8: Unmatched ) or \)"),
			(&[r"s/a\{1/b/"][..], r"char 9: Unmatched \{"),
			(&[r"s/\{1\}/b/"][..], "char 10: Invalid preceding regular expression"),
			(&[r"s/a\{x\}/b/"][..], r"char 11: Invalid content of \{\}"),
			(&[r"s/a\{99999\}/b/"][..], "char 15: Regular expression too big"),
			(&["s/[b-a]/b/"][..], "char 10: Invalid range end"),
			(&[r"s/\(a\)\2/b/"][..], "char 12: Invalid back reference"),
			(&["s/[[:foo:]]/b/"][..], "char 14: Invalid character class name"),
			(&["s/[[.ab.]]/b/"][..], "char 13: Invalid collation character"),
			(&[r"s/a\(\)/\2/"][..], r"char 11: invalid reference \2 on `s' command's RHS"),
			(&["-E", "s/(a/b/"][..], r"char 7: Unmatched ( or \("),
			(&["-E", "s/a)/b/"][..], r"char 7: Unmatched ) or \)"),
			(&["-E", "s/a{1/b/"][..], r"char 8: Unmatched \{"),
			(&["-E", "s/*a/b/"][..], "char 7: Invalid preceding regular expression"),
			(&["-E", "s/a|*b/x/"][..], "char 9: Invalid preceding regular expression"),
			(&["-E", "s/a{x}/b/"][..], r"char 9: Invalid content of \{\}"),
			(&["-E", r"s/(a)\2/b/"][..], "char 10: Invalid back reference"),
			(&["-E", r"s/a(b)/\2/"][..], r"char 10: invalid reference \2 on `s' command's RHS"),
			(&["-n", r"/\(a/Ip"][..], r"char 6: Unmatched ( or \("),
			(&["-n", r"/x/,/\(a/Mp"][..], r"char 10: Unmatched ( or \("),
			(&[r"1{s/\(a/b/}"][..], r"char 10: Unmatched ( or \("),
			(&[r"s/\(a/b/g ; p"][..], r"char 11: Unmatched ( or \("),
			(&["s/\\(a/b/\np"][..], r"char 9: Unmatched ( or \("),
			(&["s//x/I;p"][..], "char 7: cannot specify modifiers on empty regexp"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "x\n", "/");
			assert_eq!(
				(code, capture.err()),
				(1, format!("sed: -e expression #1, {expected}\n")),
				"{args:?}"
			);
			assert_eq!(capture.out(), "", "{args:?}");
		}
	}

	/// GNU sed 4.9, measured in C.UTF-8, refuses a back-reference to a group
	/// closed in another alternative, as GNU grep does. Failure mode: the
	/// script ran and printed `bb` with status 0.
	#[test]
	fn a_back_reference_to_a_group_of_another_alternative_is_refused() {
		let (mut probe, _) = Host::for_test("sed", "", "/");
		probe.set_test_var("LC_ALL", "C.UTF-8");
		if !crate::locale::ctype_is_utf8(&probe) {
			eprintln!("skipping: the C.UTF-8 locale is not installed");
			return;
		}
		let (mut host, capture) = Host::for_test("sed", "bb\n", "/");
		host.set_test_var("LC_ALL", "C.UTF-8");
		let status = Sed { matches: test_matches(&[r"s/\(a\)\|\(b\)\1/X/"]) }.run(&mut host);
		assert_eq!(
			(status, capture.stdout().as_slice(), capture.err().as_str()),
			(1, &b""[..], "sed: -e expression #1, char 19: Invalid back reference\n")
		);
	}

	/// Under `--posix`, GNU sed 4.9 reads `\|` as an ordinary `|`, so it starts
	/// no alternative and `\1` in `\(a\)\|\(b\)\1` names a group closed before
	/// it: GNU takes the script, measured in C and in C.UTF-8. Failure mode:
	/// the script was refused with "Invalid back reference".
	#[test]
	fn under_posix_a_back_reference_to_a_group_before_an_escaped_bar_is_taken() {
		// The C rows run everywhere; the C.UTF-8 rows only where that locale is
		// installed.
		let (mut probe, _) = Host::for_test("sed", "", "/");
		probe.set_test_var("LC_ALL", "C.UTF-8");
		let utf8 = crate::locale::ctype_is_utf8(&probe);
		if !utf8 {
			eprintln!("skipping the C.UTF-8 rows: the C.UTF-8 locale is not installed");
		}
		for locale in ["C", "C.UTF-8"] {
			if locale == "C.UTF-8" && !utf8 {
				continue;
			}
			for (stdin, expected) in [
				// GNU's answer.
				("bb\n", "bb\n"),
				// GNU prints `X`. Under `--posix` the engine still reads `\|` as
				// alternation, which is outside this change, so this row holds
				// that reading's answer.
				("a|ba\n", "X|ba\n"),
			] {
				let (mut host, capture) = Host::for_test("sed", stdin, "/");
				host.set_test_var("LC_ALL", locale);
				let status = Sed { matches: test_matches(&["--posix", r"s/\(a\)\|\(b\)\1/X/"]) }.run(&mut host);
				assert_eq!(
					(status, capture.stdout().as_slice(), capture.err().as_str()),
					(0, expected.as_bytes(), ""),
					"LC_ALL={locale} sed --posix on {stdin:?}"
				);
			}
		}
	}

	/// A group closed before the alternation that holds a back-reference is
	/// named from each of its alternatives: GNU sed 4.9 turns `aa` into `X`
	/// with `s/\(a\)\(b\|\1\)/X/` and with `-E 's/(a)(b|\1)/X/'`, measured in
	/// C and in C.UTF-8.
	#[test]
	fn a_back_reference_to_a_group_closed_before_its_alternation_is_taken() {
		// The C rows run everywhere; the C.UTF-8 rows only where that locale is
		// installed.
		let (mut probe, _) = Host::for_test("sed", "", "/");
		probe.set_test_var("LC_ALL", "C.UTF-8");
		let utf8 = crate::locale::ctype_is_utf8(&probe);
		if !utf8 {
			eprintln!("skipping the C.UTF-8 rows: the C.UTF-8 locale is not installed");
		}
		for locale in ["C", "C.UTF-8"] {
			if locale == "C.UTF-8" && !utf8 {
				continue;
			}
			for args in [&[r"s/\(a\)\(b\|\1\)/X/"][..], &["-E", r"s/(a)(b|\1)/X/"]] {
				let (mut host, capture) = Host::for_test("sed", "aa\n", "/");
				host.set_test_var("LC_ALL", locale);
				let status = Sed { matches: test_matches(args) }.run(&mut host);
				assert_eq!(
					(status, capture.stdout().as_slice(), capture.err().as_str()),
					(0, &b"X\n"[..], ""),
					"LC_ALL={locale} sed {args:?}"
				);
			}
		}
	}

	#[test]
	fn builtin_writes_the_first_line_with_w_upper() {
		// `W` wrote nothing: GNU writes the pattern space up to its first
		// newline, sharing the file `w` opened for the same name.
		let dir = tempfile::tempdir().unwrap();
		let (code, capture) =
			crate::host::run_util::<Sed>(&["-n", "N;W out\nw out"], "a\nb\nc\n", dir.path());
		assert_eq!((code, capture.err().as_str()), (0, ""));
		assert_eq!(std::fs::read(dir.path().join("out")).unwrap(), b"a\na\nb\n");

		for (args, stdin, expected) in [
			(&["-n", "N;W /dev/stdout"][..], "a\nb", &b"a\n"[..]),
			(&["-n", "W /dev/stdout"][..], "aa", &b"aa"[..]),
			(&["-z", "-n", "N;W /dev/stdout"][..], "a\0b\nc\0", &b"a\0"[..]),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!(code, 0, "{args:?}: {}", capture.err());
			assert_eq!(capture.stdout(), expected, "{args:?}");
		}

		let (code, capture) = crate::host::run_util::<Sed>(&["--posix", "W x"], "a\n", "/");
		assert_eq!(
			(code, capture.err().as_str()),
			(1, "sed: -e expression #1, char 1: unknown command: `W'\n")
		);
	}

	#[test]
	fn builtin_prints_the_input_file_name_with_f_upper() {
		// `F` was an unknown command; GNU prints the operand, `-` for stdin.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(&["F", "f1", "-"], "x\n", dir.path());
		assert_eq!((code, capture.out().as_str()), (0, "f1\na\n-\nx\n"), "{}", capture.err());

		let (code, capture) = crate::host::run_util::<Sed>(&["-z", "F"], "x\n", "/");
		assert_eq!((code, capture.stdout()), (0, b"-\0x\n".to_vec()), "{}", capture.err());

		let (code, capture) = crate::host::run_util::<Sed>(&["--posix", "F"], "x\n", "/");
		assert_eq!(
			(code, capture.err().as_str()),
			(1, "sed: -e expression #1, char 1: unknown command: `F'\n")
		);
	}

	#[test]
	fn builtin_matches_embedded_lines_with_the_m_flag() {
		// Without `M`, `^`/`$` only matched at the ends of a multiline pattern
		// space, and addresses rejected the flag.
		for (args, expected) in [
			(&["N;N;s/^/>/Mg"][..], ">a\n>b\n>c\n"),
			(&["N;N;s/$/</Mg"][..], "a<\nb<\nc<\n"),
			(&["N;N;s/\\`/>/Mg"][..], ">a\nb\nc\n"),
			(&["N;N;s/\\'/</Mg"][..], "a\nb\nc<\n"),
			(&["N;N;s/a.b/X/M"][..], "a\nb\nc\n"),
			(&["-n", "$!{N;N};/^b$/Mp"][..], "a\nb\nc\n"),
			(&["-n", "$!{N;N};/^B$/I M p"][..], "a\nb\nc\n"),
			(&["-n", "$!{N;N};/^b$/p"][..], ""),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "a\nb\nc\n", "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "{args:?}: {}", capture.err());
		}

		let (code, capture) = crate::host::run_util::<Sed>(&["--posix", "-n", "/x/Mp"], "x\n", "/");
		assert_eq!(
			(code, capture.err().as_str()),
			(1, "sed: -e expression #1, char 4: unknown command: `M'\n")
		);
	}

	#[test]
	fn builtin_accepts_backslash_as_the_delimiter() {
		// `s\a\x\` was refused; in GNU every backslash ends the part instead.
		// An unescaped `&` delimiter likewise ends the replacement.
		for (script, expected) in [
			("s\\a\\x\\", "x\nb\n"),
			("y\\a\\x\\", "x\nb\n"),
			("\\\\a\\d", "b\n"),
			("s&a&X&", "X\nb\n"),
			("s&a&\\&&", "&\nb\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "a\nb\n", "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "{script}: {}", capture.err());
		}
		for (script, expected) in [
			("s\\a\\\\x\\", "char 6: unknown option to `s'"),
			("y\\a\\\\\\", "char 5: strings for `y' command are different lengths"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "a\n", "/");
			assert_eq!(
				(code, capture.err()),
				(1, format!("sed: -e expression #1, {expected}\n")),
				"{script}"
			);
		}
	}

	#[test]
	fn builtin_posix_text_commands_keep_text_after_the_backslash() {
		// `sed --posix '1a\  text'` failed with "extra characters"; GNU appends it.
		let (code, capture) = crate::host::run_util::<Sed>(&["--posix", "1a\\  text"], "x\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "x\n  text\n"), "{}", capture.err());

		for (args, expected) in [
			(&["--posix", "1a text"][..], "char 4: expected \\ after `a', `c' or `i'"),
			(&["--posix", "-e", "1a\\", "-e", "  hello"][..], "char 3: incomplete command"),
			(&["--posix", "1a\\  x\\"][..], "char 7: incomplete command"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "x\n", "/");
			assert_eq!(
				(code, capture.err()),
				(1, format!("sed: -e expression #1, {expected}\n")),
				"{args:?}"
			);
		}
	}

	#[test]
	fn builtin_reports_unopenable_files_like_gnu() {
		// A `w` or `-f` file that can't be opened is GNU's "couldn't open file", status 4.
		let dir = tempfile::tempdir().unwrap();
		for args in [&["w missing/x"][..], &["-f", "missing/x"][..]] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "x\n", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(4, "", "sed: couldn't open file missing/x: No such file or directory\n"),
				"{args:?}"
			);
		}
	}

	#[test]
	fn builtin_reports_directory_operands_like_gnu() {
		// A directory operand was "can't read" and skipped; GNU stops with a read
		// error, unless a `$` check or an `N` on the last line already read past
		// it, and refuses it for -i.
		let dir = tempfile::tempdir().unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		let read_error = "sed: read error on d: Is a directory\n";
		for (args, out, err, status) in [
			(&["p", "d"][..], "", read_error, 4),
			(&["p", "f1", "d"][..], "a\na\n", read_error, 4),
			(&["-n", "$p", "f1", "d"][..], "a\n", "", 0),
			(&["N", "f1", "d"][..], "a\n", "", 0),
			(&["-i", "p", "d"][..], "", "sed: couldn't edit d: not a regular file\n", 4),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "x\n", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(status, out, err),
				"{args:?}"
			);
		}
	}

	#[test]
	fn builtin_reports_a_directory_r_file_like_gnu() {
		// GNU's `r` and `0r` open a directory and fail its read. On Windows the
		// open failed with "Permission denied", and `r` copied nothing, as for a
		// missing file.
		let dir = tempfile::tempdir().unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		for (script, out) in [("r d", "x\n"), ("0r d", "")] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "x\n", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(4, out, "sed: read error on d: Is a directory\n"),
				"{script}"
			);
		}
	}

	#[test]
	fn builtin_reports_a_directory_r_line_file_like_gnu() {
		// GNU's `R` opens a directory and fails its first read. On Windows the
		// open failed with "Permission denied", and `R` read nothing, as from a
		// missing file.
		let dir = tempfile::tempdir().unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(&["R d"], "x\n", dir.path());
		assert_eq!(
			(code, capture.out().as_str(), capture.err().as_str()),
			(4, "", "sed: read error on d: Is a directory\n")
		);
	}

	#[test]
	fn builtin_reports_a_directory_w_file_like_gnu() {
		// GNU fails the open of a `w`, `W` or `s///w` file that is a directory
		// with "Is a directory"; on Windows the open failed with "Permission
		// denied".
		let dir = tempfile::tempdir().unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		for script in ["w d", "W d", "s/x/y/w d"] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "x\n", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(4, "", "sed: couldn't open file d: Is a directory\n"),
				"{script}"
			);
		}
	}

	/// Removes the backup and restore privileges from the process token, so
	/// an access check honours a directory's DACL. With the backup privilege
	/// enabled (Git Bash enables it for an administrator, and every child
	/// inherits it) an open with `FILE_FLAG_BACKUP_SEMANTICS`, which is how
	/// the VFS opens a directory, passes any DACL, as root lists any directory
	/// on Unix. nextest runs each test in a process of its own.
	#[cfg(windows)]
	fn remove_backup_privileges() {
		use windows_sys::Win32::{
			Foundation::{CloseHandle, HANDLE, LUID},
			Security::{
				AdjustTokenPrivileges, LUID_AND_ATTRIBUTES, LookupPrivilegeValueW, SE_BACKUP_NAME,
				SE_PRIVILEGE_REMOVED, SE_RESTORE_NAME, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
			},
			System::Threading::{GetCurrentProcess, OpenProcessToken},
		};
		let mut token: HANDLE = std::ptr::null_mut();
		// SAFETY: `token` is a valid out pointer; the pseudo handle needs no close.
		let opened = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token) };
		assert_ne!(opened, 0, "OpenProcessToken: {}", std::io::Error::last_os_error());
		for name in [SE_BACKUP_NAME, SE_RESTORE_NAME] {
			let mut luid = LUID::default();
			// SAFETY: `name` is a static NUL-terminated wide string; `luid` is a
			// valid out pointer.
			let found = unsafe { LookupPrivilegeValueW(std::ptr::null(), name, &mut luid) };
			assert_ne!(found, 0, "LookupPrivilegeValueW: {}", std::io::Error::last_os_error());
			let state = TOKEN_PRIVILEGES {
				PrivilegeCount: 1,
				Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_REMOVED }],
			};
			// SAFETY: `token` was opened with TOKEN_ADJUST_PRIVILEGES and `state`
			// outlives the call; no previous state is asked for. A token without
			// the privilege succeeds with ERROR_NOT_ALL_ASSIGNED, as wanted.
			let adjusted = unsafe {
				AdjustTokenPrivileges(token, 0, &state, 0, std::ptr::null_mut(), std::ptr::null_mut())
			};
			assert_ne!(adjusted, 0, "AdjustTokenPrivileges: {}", std::io::Error::last_os_error());
		}
		// SAFETY: `token` is an open handle this function owns.
		unsafe { CloseHandle(token) };
	}

	#[cfg(windows)]
	#[test]
	fn builtin_reports_an_unlistable_directory_like_gnu() {
		// A directory the caller may not list: GNU opens it to read nowhere
		// ("Permission denied"; `r` and `R` read it as a missing file) and
		// fails a write open with "Is a directory", which Unix checks before
		// permissions. `icacls` denies everyone the listing.
		use std::os::windows::fs::OpenOptionsExt;

		use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY};
		remove_backup_privileges();
		let dir = tempfile::tempdir().unwrap();
		let d = dir.path().join("d");
		std::fs::create_dir(&d).unwrap();
		let icacls = |args: &[&str]| {
			let out = std::process::Command::new("icacls").arg(&d).args(args).output().unwrap();
			assert!(out.status.success(), "icacls {args:?}: {out:?}");
		};
		icacls(&["/deny", "*S-1-1-0:(RD)"]);
		// The control: a listing open of `d`, as the VFS makes one, fails.
		let listing = std::fs::OpenOptions::new()
			.access_mode(FILE_LIST_DIRECTORY)
			.custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
			.open(&d)
			.map(drop);
		let mut rows = Vec::new();
		for (args, stdin, expected) in [
			(&["p", "d"][..], "x\n", (2, "", "sed: can't read d: Permission denied\n")),
			(&["-f", "d", "-e", "p"], "a\n", (4, "", "sed: couldn't open file d: Permission denied\n")),
			(&["r d"], "x\n", (0, "x\n", "")),
			(&["R d"], "x\n", (0, "x\n", "")),
			(&["w d"], "x\n", (4, "", "sed: couldn't open file d: Is a directory\n")),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			rows.push((args, (code, capture.out(), capture.err()), expected));
		}
		// Give the listing back first, so the temporary directory can go.
		icacls(&["/remove:d", "*S-1-1-0"]);
		assert!(listing.is_err(), "the denial left d listable: {listing:?}");
		for (args, (code, out, err), expected) in rows {
			assert_eq!((code, out.as_str(), err.as_str()), expected, "{args:?}");
		}
	}

	#[test]
	fn builtin_reports_runtime_script_errors_like_gnu() {
		// These used the old `<script argument N>:L:C` form; GNU locates them at
		// the end of the last script piece.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("s3.sed"), "p\n\n//p").unwrap();
		std::fs::write(dir.path().join("s1.sed"), "//p\n").unwrap();
		for (args, stdin, out, err) in [
			(&["//p"][..], "x\n", "", "-e expression #1, char 0: no previous regular expression"),
			(&["-e", "p", "-e", "//p"][..], "aa\n", "aa\n", "-e expression #2, char 0: no previous regular expression"),
			(&["-f", "s3.sed"][..], "x\n", "x\n", "file s3.sed line 3: no previous regular expression"),
			(&["-f", "s1.sed"][..], "x\n", "", "file s1.sed line 2: no previous regular expression"),
			(
				&["-n", r"/a/h;s//\1/"][..],
				"aa\n",
				"",
				r"-e expression #1, char 0: invalid reference \1 on `s' command's RHS",
			),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err()),
				(1, out, format!("sed: {err}\n")),
				"{args:?}"
			);
		}

		// A regex reused from another `s` expands its missing groups to nothing.
		let (code, capture) = crate::host::run_util::<Sed>(&[r"s/a/b/;s//\1/"], "aa\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "b\n"), "{}", capture.err());
	}

	#[test]
	fn case_conversion_maps_one_character_to_one() {
		// GNU sed 4.9's `\U`, `\L`, `\u` and `\l` map each character to one,
		// by Unicode's simple case mappings, as `towupper` and `towlower` do
		// in a UTF-8 locale: `ß` has no one-character upper case and stays.
		for (script, input, expected) in [
			(r"s/a./\U&/", "abc\n", "ABc\n"),
			(r"s/.*/\U&/", "straße\n", "STRAßE\n"),
			(r"s/.*/\u&/", "ß\n", "ß\n"),
			(r"s/.*/\L&/", "STRASSE\n", "strasse\n"),
			(r"s/.*/\L&/", "\u{130}\n", "i\n"),
			(r"s/.*/\l&/", "\u{130}X\n", "iX\n"),
			(r"s/.*/\U&/", "\u{1fb3}\n", "\u{1fbc}\n"),
			(r"s/.*/\u&/", "\u{1fb3}x\n", "\u{1fbc}x\n"),
			// `\u` and `\l` change the next character alone, past one empty
			// group; `\U` and `\L` run on until `\E`.
			(r"s/.*/\L\u&/", "hello world\n", "Hello world\n"),
			(r"s/a/\Ufoo\lBAR/", "ab\n", "FOObARb\n"),
			(r"s/a/\Ufoo\Ebar/", "ab\n", "FOObarb\n"),
			(r"s/\(\)\(H\)/\l\1\2/", "HELLO\n", "hELLO\n"),
			(r"s/\(\)\(\)\(a\)/\u\1\2\3/", "ab\n", "ab\n"),
			// An escaped delimiter is the delimiter, and --posix has no case
			// conversion. `\c\\` is one escape, the control character of `\`,
			// so the `U` after it is plain text.
			(r"sUaU\UU", "aU\n", "UU\n"),
			(r"s/a/\c\\Ux/", "a\n", "\u{1c}Ux\n"),
			// An unknown escape gives its character, which a conversion
			// converts. GNU sed copies an escaped non-ASCII character as it
			// is: it drops a `\u` or `\l` and leaves `\U` and `\L` on.
			(r"s/a/\qabc/", "a\n", "qabc\n"),
			(r"s/a/\u\qabc/", "a\n", "Qabc\n"),
			(r"s/a/\u\éx/", "a\n", "éx\n"),
			(r"s/a/\U\éx/", "a\n", "éX\n"),
			// In a replacement GNU sed reads `\b` as such an unknown escape,
			// not as a backspace.
			(r"s/a/\bx/", "a\n", "bx\n"),
			(r"s/a/\u\bx/", "a\n", "Bx\n"),
			(r"s/a/\U\bx/", "a\n", "BX\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], input, "/");
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{script}: {}", capture.err());
		}
		let (code, capture) = crate::host::run_util::<Sed>(&["--posix", r"s/a/\Ux/"], "ab\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "Uxb\n"), "{}", capture.err());
		// A NUL ends the conversion of its piece of the replacement, which
		// ends at the next escape: `\&`, `\\` and an unknown escape start
		// another, converted, and so does a numeric escape that gives `&` or
		// `\`, which GNU reads as `\&` or `\\`. Any other character it gives
		// is plain text.
		for (script, expected) in [
			(r"s/a/\Ua\x00bc\&de/", &b"A\0bc&DE\n"[..]),
			(r"s/a/\Ua\x00bc\\de/", &b"A\0bc\\DE\n"[..]),
			(r"s/a/\Ua\x00bc\x26de/", &b"A\0bc&DE\n"[..]),
			(r"s/a/\Ua\x00bc\x5cde/", &b"A\0bc\\DE\n"[..]),
			(r"s/a/\Ua\x00bc\qde/", &b"A\0bcqDE\n"[..]),
			(r"s/a/\Ua\x00bc\éde/", "A\0bcéDE\n".as_bytes()),
			(r"s/a/\Ua\x00bc\d038de/", &b"A\0bc&DE\n"[..]),
			(r"s/a/\Ua\x00bc\o134de/", &b"A\0bc\\DE\n"[..]),
			(r"s/a/\Ua\x00bc\x41de/", &b"A\0bcAde\n"[..]),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&[script], "a\n", "/");
			let stdout = capture.stdout();
			assert_eq!((code, stdout.as_slice()), (0, expected), "{script}: {}", capture.err());
		}
	}

	/// GNU sed 4.9 shares one `R` file only between commands that spell its
	/// name the same way: `R d/o` and `R d/./o` (or `R d//o`) each read `d/o`
	/// from its start. Input `1 2`, `d/o` holding `a b`; GNU's output.
	#[test]
	fn r_files_are_one_for_each_name_as_written() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		std::fs::write(dir.path().join("d/o"), "a\nb\n").unwrap();
		for (second, expected) in [
			("R d/./o", "1\na\na\n2\nb\nb\n"),
			("R d//o", "1\na\na\n2\nb\nb\n"),
		] {
			let (code, capture) =
				crate::host::run_util::<Sed>(&["-e", "R d/o", "-e", second], "1\n2\n", dir.path());
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(0, expected, ""),
				"{second}"
			);
		}
	}

	/// GNU sed 4.9's answers, measured in C.UTF-8 and in C. With `I` glibc
	/// checks a range against the upper case of its ends, in the locale's
	/// rules, so `[Z-a]` runs backwards. In a UTF-8 locale a character is in
	/// the range where its upper case is: `[a-Z]` holds `b`, and `[A-z]` and
	/// `[Z-~]` hold no `_` and no `a`; `ı` is a case of `I`, and on a line that
	/// is not UTF-8 its two bytes count only together. In the C locale a range
	/// reads as written, so `[a-~]` holds no `_` and `[A-z]` holds it. A list
	/// that holds one that runs backwards holds only what it also holds with
	/// each range read by its upper-cased ends, so `[a-Z]` holds nothing and
	/// `[@-aa-Z]` no `_`, and a negated one leaves out what either reading
	/// holds, so `[^a-Z]` leaves out the letters; on an address with `M` the
	/// first reading alone decides, and `[^a-Z]` leaves out only the newline.
	/// Such a list that also holds a member outside ASCII is refused here,
	/// where GNU takes it: `[é@-aa-Z]`. A bracket that holds an equivalence
	/// class or a collating symbol reads each range by its upper-cased ends,
	/// so `[[.a.]-Z]` holds `b`.
	/// Regressed: `[a-Z]` was refused, `[Z-a]` was taken, and `[A-z]` replaced
	/// `_` in a UTF-8 locale.
	#[test]
	fn the_i_flag_reads_ranges_and_the_dotless_i_as_gnu() {
		let (mut probe, _) = Host::for_test("sed", "", "/");
		probe.set_test_var("LC_ALL", "C.UTF-8");
		if !crate::locale::ctype_is_utf8(&probe) {
			eprintln!("skipping: the C.UTF-8 locale is not installed");
			return;
		}
		let dotless = "\u{131}\n".as_bytes();
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &["s/[a-Z]/x/I"][..], &b"b\n"[..], (0, &b"x\n"[..])),
			("C.UTF-8", &["-E", "s/[a-Z]/x/I"], b"b\n", (0, b"x\n")),
			("C.UTF-8", &["-n", "/[a-Z]/Ip"], b"b\n", (0, b"b\n")),
			("C.UTF-8", &["s/[A-z]/x/I"], b"_\n", (0, b"_\n")),
			("C.UTF-8", &["s/[Z-~]/x/I"], b"a\n", (0, b"a\n")),
			("C.UTF-8", &["s/[A-C]/x/I"], b"b\n", (0, b"x\n")),
			("C.UTF-8", &["s/I/x/I"], dotless, (0, b"x\n")),
			("C.UTF-8", &["s/[Z-a]/x/I"], b"b\n", (1, b"")),
			("C.UTF-8", &["s/[Z-\u{131}]/x/I"], b"Z\n", (1, b"")),
			("C.UTF-8", &["s/[a-z]/x/gI"], b"\xc4pfel\n", (0, b"\xc4xxxx\n")),
			("C.UTF-8", &["s/I/x/I"], b"\xb1\n", (0, b"\xb1\n")),
			("C.UTF-8", &["s/I/x/Ig"], b"\xc4\xb1\xff\n", (0, b"x\xff\n")),
			("C", &["s/[a-~]/x/I"], b"_\n", (0, b"_\n")),
			("C", &["s/[^A-z]/x/I"], b"_\n", (0, b"_\n")),
			("C", &["-E", "s/[^A-z]/x/I"], b"_\n", (0, b"_\n")),
			("C", &["s/[^A-z]/x/IM"], b"_\n", (0, b"_\n")),
			("C", &["s/[^Z-z]/x/I"], b"a\n", (0, b"a\n")),
			("C", &["-n", "/[^A-z]/Ip"], b"_\n", (0, b"")),
			("C", &["-n", "/[A-z]/IMp"], b"_\n", (0, b"_\n")),
			("C", &["s/[^a-Z]/x/I"], b"a\n", (0, b"a\n")),
			("C", &["s/[^a-Z]/x/I"], b"a1\n", (0, b"ax\n")),
			("C", &["-n", "/[^a-Z]/Ip"], b"ab\n", (0, b"")),
			("C", &["-n", "/[^a-Z]/IMp"], b"ab\n", (0, b"ab\n")),
			("C", &["-n", "N;/a[^a-Z]b/IMp"], b"a\nb\n", (0, b"")),
			("C", &["s/[a-Z]/x/I"], b"b\n", (0, b"b\n")),
			("C", &[r"s/[A-z]\|[a-~]/x/I"], b"_\n", (0, b"x\n")),
			("C", &["s/[A-za-~]/x/I"], b"_\n", (0, b"x\n")),
			("C", &["-E", "s/[A-za-~]/x/I"], b"_\n", (0, b"x\n")),
			("C", &["-n", r"/[A-z]\|[a-~]/Ip"], b"_\n", (0, b"_\n")),
			("C", &["s/[A-z]*[a-~]*/x/I"], b"_`\n", (0, b"x\n")),
			("C", &["s/[@-aa-Z]/x/I"], b"_\n", (0, b"_\n")),
			("C", &["s/[^a-~a-Z]/x/I"], b"_\n", (0, b"_\n")),
			("C", &["s/[[:digit:]a-ZA-z]/x/I"], b"_\n", (0, b"_\n")),
			("C", &["s/[é@-aa-Z]/x/I"], b"_\n", (1, b"")),
			("C", &["s/[[.a.]-Z]/x/I"], b"b\n", (0, b"x\n")),
			("C", &["-n", "/[[=a=]a-Z]/IMp"], b"b\n", (0, b"b\n")),
			("C", &["s/[a-Z]/x/I"], b"b\xff\n", (0, b"b\xff\n")),
			("C", &["s/[Z-\u{131}]/x/I"], b"Z\n", (0, b"x\n")),
			("C", &["s/I/x/I"], dotless, (0, dotless)),
		] {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			host.set_test_var("LC_ALL", locale);
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			assert_eq!(
				(status, capture.stdout().as_slice()),
				expected,
				"LC_ALL={locale} sed {args:?}: {}",
				capture.err()
			);
		}
	}

	/// GNU sed 4.9 closes its `w` files in the reverse of the order it opened
	/// them, so when two names of one file write it, the first opened writes
	/// it last. A name that writes more than one block (the file's
	/// `st_blksize`, at most 8 KiB) has written those blocks before then, and
	/// the other name's close writes over its start. Input `1 2 3`, or `1 2`
	/// and `3` as two files under `-s`, or `big` (999 lines `aaaa`, then
	/// `ZZZZ`: 5,000 bytes); `d/o` after the run.
	#[test]
	fn w_files_close_in_reverse_open_order() {
		let big = format!("{}ZZZZ\n", "aaaa\n".repeat(999));
		// From a block of 5,000 bytes (a new file's block is 4096 on most
		// filesystems), `./d/o` has written nothing when `d/o` closes, and then
		// writes all of `big`.
		let probe = tempfile::tempfile().unwrap();
		let block = named_writer::block_size(omp_vfs::Metadata::from_file(&probe).unwrap().blksize());
		let big_written =
			if block < big.len() { format!("ZZZZ\n{}ZZZZ\n", "aaaa\n".repeat(998)) } else { big.clone() };
		for (args, written) in [
			(&["-n", "-e", "2w ./d/o", "-e", "w d/o"][..], "2\n2\n3\n"),
			(&["-s", "-n", "-e", "w ./d/o", "-e", "$w d/o", "in1", "in2"], "1\n2\n3\n"),
			(&["-n", "-e", "w ./d/o", "-e", "$w d/o", "big"], big_written.as_str()),
		] {
			let dir = tempfile::tempdir().unwrap();
			std::fs::create_dir(dir.path().join("d")).unwrap();
			std::fs::write(dir.path().join("in1"), "1\n2\n").unwrap();
			std::fs::write(dir.path().join("in2"), "3\n").unwrap();
			std::fs::write(dir.path().join("big"), &big).unwrap();
			let (code, capture) = crate::host::run_util::<Sed>(args, "1\n2\n3\n", dir.path());
			assert_eq!((code, capture.err().as_str()), (0, ""), "{args:?}");
			let file = std::fs::read_to_string(dir.path().join("d/o")).unwrap();
			assert_eq!(file, written, "{args:?}");
		}
	}

	/// GNU sed 4.9 closes every `w` file when closing one fails, so it exits 4
	/// with `out` holding both lines. The backward branch matters: without it,
	/// a writer left open is still written when the script is dropped.
	#[cfg(target_os = "linux")]
	#[test]
	fn w_files_all_close_when_one_fails() {
		let dir = tempfile::tempdir().unwrap();
		let args = ["-n", "-e", ":a", "-e", "w out", "-e", "w /dev/full", "-e", "/x/ba"];
		let (code, capture) = crate::host::run_util::<Sed>(&args, "1\n2\n", dir.path());
		assert_eq!(code, 4, "{}", capture.err());
		assert_eq!(std::fs::read_to_string(dir.path().join("out")).unwrap(), "1\n2\n");
	}

	/// GNU sed 4.9 writes its `w` files when it stops on an error: `w out` takes
	/// the line, then `s//x/` fails with exit 1. `in9` is one 9,000-byte line
	/// with no newline; `abc` comes on stdin.
	#[test]
	fn w_files_are_written_when_sed_stops_on_an_error() {
		let in9 = format!("{:>9000}", "x");
		for (args, stdin, written) in [
			(&["-n", "-e", "w out", "-e", "s//x/", "in9"][..], "", in9.as_str()),
			(&["-n", "-e", "w out", "-e", "s//x/"], "abc\n", "abc\n"),
		] {
			let dir = tempfile::tempdir().unwrap();
			std::fs::write(dir.path().join("in9"), &in9).unwrap();
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!(code, 1, "{args:?}: {}", capture.err());
			let out = std::fs::read_to_string(dir.path().join("out")).unwrap();
			assert_eq!(out.len(), written.len(), "{args:?}");
			assert_eq!(out, written, "{args:?}");
		}
	}

	/// A cancel leaves the files of `sed -i` that it had not finished as they
	/// were, and no temporary file beside them.
	#[test]
	fn a_cancelled_in_place_edit_replaces_no_file() {
		for args in [&["-i", "s/a/b/"][..], &["-i.bak", "s/a/b/"], &["-n", "-i", "p"]] {
			let dir = tempfile::tempdir().unwrap();
			let names = ["one", "two", "three"];
			for name in names {
				std::fs::write(dir.path().join(name), "a\na\n").unwrap();
			}
			let (mut host, _capture) = crate::host::Host::for_test("sed", "", dir.path());
			host.cancel_for_test();
			let argv = ["sed"].iter().chain(args).chain(&names).map(OsString::from);
			let parsed = <Sed as clap::Parser>::try_parse_from(normalize_args(argv.collect())).unwrap();
			crate::host::run_caught::<Sed>(parsed, &mut host);
			for name in names {
				let kept = std::fs::read_to_string(dir.path().join(name)).unwrap();
				assert_eq!(kept, "a\na\n", "{args:?} {name}");
			}
			assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), names.len(), "{args:?}");
		}
	}

	/// A closed reader kills GNU sed 4.9 with SIGPIPE before it writes its `w`
	/// files: `{ sleep 0.3; seq 2000; } | sed -n -e '1w out' -e p | true`
	/// leaves `out` empty, and nothing writes it later: here, the next `sed`
	/// on the same thread.
	#[cfg(unix)]
	#[test]
	fn w_files_stay_unwritten_when_a_closed_reader_stops_sed() {
		use crate::openfile::OpenFile;

		let dir = tempfile::tempdir().unwrap();
		let input: String = (1..=2000).map(|n| format!("{n}\n")).collect();
		let (mut host, capture) = crate::host::Host::for_test("sed", input, dir.path());
		let (reader, writer) = std::io::pipe().unwrap();
		drop(reader);
		host.set_test_stdout(OpenFile::from(writer));
		let parsed = <Sed as clap::Parser>::try_parse_from(["sed", "-n", "-e", "1w out", "-e", "p"]).unwrap();
		let code = crate::host::run_caught::<Sed>(parsed, &mut host);
		assert_eq!((code, capture.err().as_str()), (crate::host::SIGPIPE_EXIT_CODE, ""));
		assert_eq!(std::fs::read_to_string(dir.path().join("out")).unwrap(), "");
		crate::host::run_util::<Sed>(&["p"], "x\n", dir.path());
		assert_eq!(std::fs::read_to_string(dir.path().join("out")).unwrap(), "");
	}

	/// Row (a): `sed -i 1,3q file`. GNU sed 4.9 refuses the script ("command
	/// only uses one address") before it reads any input, so the file keeps
	/// its lines 1-3 and no line of it is cut.
	#[test]
	fn in_place_q_with_a_range_keeps_the_file() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("file"), "1\n2\n3\n").unwrap();
		let (code, capture) = crate::host::run_util::<Sed>(&["-i", "1,3q", "file"], "", dir.path());
		let kept = std::fs::read_to_string(dir.path().join("file")).unwrap();
		let err = capture.err();
		assert_eq!((code, kept.as_str()), (1, "1\n2\n3\n"), "{err}");
		assert!(err.contains("command only uses one address"), "{err}");
	}

	/// Row (b): under `-n -i`, a pending `N` at the end of one file carries no
	/// line into the next file. GNU sed 4.9 leaves all three files empty for
	/// `sed -n -i 'N;$p' f1 f2 f3`.
	#[test]
	fn quiet_in_place_pending_n_carries_no_line_into_the_next_file() {
		let dir = tempfile::tempdir().unwrap();
		for (name, content) in [("f1", "a\n"), ("f2", "b\n"), ("f3", "")] {
			std::fs::write(dir.path().join(name), content).unwrap();
		}
		let (code, capture) =
			crate::host::run_util::<Sed>(&["-n", "-i", "N;$p", "f1", "f2", "f3"], "", dir.path());
		let after: Vec<String> = ["f1", "f2", "f3"]
			.iter()
			.map(|name| std::fs::read_to_string(dir.path().join(name)).unwrap())
			.collect();
		assert_eq!(
			(code, capture.out().as_str(), capture.err().as_str()),
			(0, "", ""),
			"files {after:?}"
		);
		assert_eq!(after, ["", "", ""]);
	}

	/// Failure mode: a range that ends in a bare `,` panicked, and the
	/// command printed only `sed: internal error`, so the caller could not
	/// tell what was wrong with its script.
	#[test]
	fn range_without_an_end_address_is_a_diagnostic() {
		for script in ["1190,", "521,p", "/x/,-1p"] {
			let (code, capture) = crate::host::run_util::<Sed>(&["-n", script], "a\nb\n", "/");
			let err = capture.err();
			assert_eq!(code, 1, "{script:?}: {err}");
			assert!(err.contains("unexpected `,'"), "{script:?}: {err}");
			assert!(!err.contains("internal error"), "{script:?}: {err}");
			assert_eq!(capture.out(), "", "{script:?}");
		}
	}

	/// A `~` with no number reads as a step of 0, as in GNU sed 4.9:
	/// `first~0` is `first` alone, and `addr1,~0` ends at its first line.
	#[test]
	fn missing_step_matches_gnu() {
		for (args, out) in [
			(&["-n", "2~p"][..], "b\n"),
			(&["-n", "2~ p"][..], "b\n"),
			(&["-n", "1,~p"][..], "a\n"),
			(&["-n", "/b/,~p"][..], "b\n"),
			(&["-n", "1,~0p"][..], "a\n"),
			(&["-n", "2,~0p"][..], "b\n"),
			(&["-n", "0~2p"][..], "b\n"),
			(&["-n", "1~,3p"][..], "a\nb\nc\n"),
			(&["1~Q"][..], ""),
			(&["1~q"][..], "a\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "a\nb\nc\n", "/");
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(0, out, ""),
				"{args:?}"
			);
		}
	}

	/// Failure mode: GNU sed 4.9 rejects each of these scripts, and some ran:
	/// `sed -i 1,3q file` cut the file to its first line. They must fail
	/// before any input is read, so `-i` cannot replace a file with the
	/// output of a command GNU never runs (`1,~Q` would empty it).
	#[test]
	fn scripts_gnu_rejects_fail_before_editing() {
		for (script, expected) in [
			("1,~Q", "command only uses one address"),
			("1,~q", "command only uses one address"),
			("1,3q", "command only uses one address"),
			("/b/~d", "unknown command: `~'"),
			("$~d", "unknown command: `~'"),
			("1~~d", "unknown command: `~'"),
			("0~p", "invalid usage of line address 0"),
			("0~0p", "invalid usage of line address 0"),
			("0,~r /dev/null", "invalid usage of line address 0"),
		] {
			let dir = tempfile::tempdir().unwrap();
			std::fs::write(dir.path().join("file.txt"), "a\nb\nc\n").unwrap();
			let (code, capture) =
				crate::host::run_util::<Sed>(&["-i", script, "file.txt"], "", dir.path());
			let err = capture.err();
			assert_eq!(code, 1, "{script:?}: {err}");
			assert!(err.contains(expected), "{script:?}: {err}");
			assert!(!err.contains("internal error"), "{script:?}: {err}");
			assert_eq!(
				std::fs::read_to_string(dir.path().join("file.txt")).unwrap(),
				"a\nb\nc\n",
				"{script:?}"
			);
		}
	}

	#[test]
	fn review_rows_match_gnu_sed_4_9() {
		// Rows for a pending `N` at a file's end, range ends, the newline owed
		// across files and directory operands. Each expected value is what GNU
		// sed 4.9 printed for the same arguments, input and files; a file
		// without content is a directory. Every row runs, and the test lists
		// each mismatch.
		type Files = &'static [(&'static str, Option<&'static str>)];
		struct Row {
			name:   &'static str,
			args:   &'static [&'static str],
			stdin:  &'static str,
			files:  Files,
			stdout: &'static str,
			code:   i32,
			stderr: &'static str,
			after:  &'static [(&'static str, &'static str)],
		}
		fn row(name: &'static str, args: &'static [&'static str], stdin: &'static str) -> Row {
			Row { name, args, stdin, files: &[], stdout: "", code: 0, stderr: "", after: &[] }
		}
		let (five, six) = ("1\n2\n3\n4\n5\n", "1\n2\n3\n4\n5\n6\n");
		let (eight, ten) = ("1\n2\n3\n4\n5\n6\n7\n8\n", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
		let read_error = "read error on d: Is a directory";
		let rows = [
			// 1: the pending `N` is taken at each file's end, also under -n.
			Row {
				files: &[("f1", Some("a\n")), ("f2", Some("b\n")), ("f3", Some(""))],
				after: &[("f1", ""), ("f2", ""), ("f3", "")],
				..row("1 pending N under -n -i", &["-n", "-i", "N;$p", "f1", "f2", "f3"], "")
			},
			// 2: the pending pattern space keeps its missing newline.
			Row { stdout: "a\nb", ..row("2 pending N keeps a missing newline", &["n;N"], "a\nb") },
			Row {
				files: &[("f1", Some("a\nb")), ("f2", Some("c\nd"))],
				after: &[("f1", "a\nb"), ("f2", "c\nd")],
				..row("2 the same under -i", &["-i", "n;N", "f1", "f2"], "")
			},
			// 3: a range end is the range's own state; the end of a file ends
			// no range.
			Row {
				files: &[("f1", Some("a\nb\nc\n")), ("f2", Some("d\ne\nf\n"))],
				after: &[("f1", "X\nc\n"), ("f2", "X\nf\n")],
				..row("3 c at a numeric range end, each file", &["-i", "1,2c X", "f1", "f2"], "")
			},
			Row {
				files: &[("f1", Some("a\nb\na\nb\n")), ("f2", Some("a\nb\n"))],
				after: &[("f1", "X\nX\n"), ("f2", "X\n")],
				..row("3 c at a regex range end, no stale end", &["-i", "/a/,/b/c X", "f1", "f2"], "")
			},
			Row {
				files: &[("f1", Some("a\nb\n")), ("f2", Some("c\nd\n"))],
				after: &[("f1", ""), ("f2", "")],
				..row("3 c at the end of a file is no range end", &["-i", "1,8c X", "f1", "f2"], "")
			},
			Row {
				stdout: "5\n",
				..row("3 a ,N end lets the next line start", &["/x/,3d"], "x\n2\n3\nx\n5\n")
			},
			Row {
				stdout: "x\nx\nx\n4\n",
				..row("3 a ,+N end lets the next line start", &["-n", "/x/,+1p"], "x\nx\nx\n4\n")
			},
			Row { stdout: "1\nX\n4\n5\n", ..row("3 c at a ,N end", &["2,3c\\\nX"], five) },
			Row { stdout: "1\nX\n4\n5\n", ..row("3 c at a ,+N end", &["/2/,+1c\\\nX"], five) },
			Row { stdout: "1\nX\n5\n", ..row("3 c at a ,~N end", &["2,~4c\\\nX"], five) },
			Row {
				stdout: "1\nX\n6\n",
				..row("3 c after another range", &["-e", "/2/,/3/d", "-e", "/4/,/5/c\\\nX"], six)
			},
			Row {
				stdout: "2\n3\n5\n",
				..row("3 a ,~N end passed over", &["-n", "-e", "4b", "-e", "2,~4p"], eight)
			},
			Row { stdout: "1\n2\n3\n", ..row("3 a start passed over", &["-n", "1{N;N;};2,3p"], five) },
			Row { stdout: "5\n8\n", ..row("3 first~step passed over", &["-n", "1{N;N;};2~3p"], ten) },
			Row { stdout: "1\n2\n3\n", ..row("3 a ,+0 passed over", &["-n", "1{N;N;};2,+0p"], five) },
			Row { stdout: "1\n2\nX\n", ..row("3 control: c at a $ end", &["3,$c\\\nX"], "1\n2\n3\n") },
			Row { stdout: "", ..row("3 control: a range passed over", &["-n", "1{N;N;};2,2p"], five) },
			Row { stdout: "5\n", ..row("3 control: an end before the start", &["-n", "5,3p"], six) },
			// 4: the newline owed after an unterminated last line is written
			// before the next file's output.
			Row {
				files: &[("f1", Some("a")), ("f2", Some("b\n"))],
				stdout: "a\nb\nb\n",
				..row("4 newline owed across files", &["n;p", "f1", "f2"], "")
			},
			// 5: looking for the next line, GNU reads past directories and
			// empty files; a directory it does not read past is an error.
			Row {
				files: &[("f1", Some("a\n")), ("d", None), ("f2", Some("b\n"))],
				stdout: "a\nb\nb\n",
				..row("5 n looks past a directory", &["n;p", "f1", "d", "f2"], "")
			},
			Row {
				files: &[("f1", Some("a\nb\n")), ("f2", Some(""))],
				stdout: "b\n",
				..row("5 $ looks past an empty file", &["-n", "n;$p", "f1", "f2"], "")
			},
			Row {
				files: &[("in", Some("1\n2\n3\n")), ("d", None)],
				stdout: "1\n2\n3\n",
				..row("5 n reads a last directory as empty", &["n", "in", "d"], "")
			},
			Row {
				files: &[("f1", Some("a\n")), ("d", None)],
				stdout: "a\n",
				..row("5 $ looks past a directory", &["-n", "$p", "f1", "d"], "")
			},
			Row {
				files: &[("f1", Some("a\n")), ("d", None)],
				stdout: "a\n",
				..row("5 a pending N looks past a directory", &["N", "f1", "d"], "")
			},
			Row {
				files: &[("f1", Some("a\n")), ("d", None)],
				stdout: "a\na\n",
				code: 4,
				stderr: read_error,
				..row("5 a directory not looked past", &["p", "f1", "d"], "")
			},
			Row {
				files: &[("d", None)],
				code: 4,
				stderr: read_error,
				..row("5 a directory alone", &["p", "d"], "x\n")
			},
			Row {
				files: &[("d", None)],
				code: 4,
				stderr: "couldn't edit d: not a regular file",
				..row("5 -i refuses a directory", &["-i", "p", "d"], "")
			},
		];
		let mut failed = Vec::new();
		for Row { name, args, stdin, files, stdout, code, stderr, after } in rows {
			let dir = tempfile::tempdir().unwrap();
			for (file, content) in files {
				match content {
					Some(content) => std::fs::write(dir.path().join(file), content).unwrap(),
					None => std::fs::create_dir(dir.path().join(file)).unwrap(),
				}
			}
			let (got_code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			let read = |file: &str| std::fs::read_to_string(dir.path().join(file)).unwrap();
			let got: Vec<String> = after.iter().map(|(file, _)| read(file)).collect();
			let want: Vec<&str> = after.iter().map(|(_, content)| *content).collect();
			let err = capture.err();
			let err_ok = if stderr.is_empty() {
				err.is_empty()
			} else {
				err.contains(stderr)
			};
			let ok = got_code == code && capture.out() == stdout && got == want && err_ok;
			if !ok {
				failed.push(format!(
					"{name}: {args:?} exit {got_code} stdout {:?} files {got:?} stderr {err:?}",
					capture.out(),
				));
			}
		}
		assert!(failed.is_empty(), "rows that differ from GNU sed 4.9: {failed:#?}");
	}

	#[test]
	fn quit_leaves_stdin_where_gnu_does() {
		// GNU sed 4.9 at `q`/`Q` leaves a seekable standard input just past
		// the last line it used, also when a `$` test opened it after an
		// operand; under -u it reads without a buffer, so the byte a `$`
		// test peeked at stays read. stdin holds `x\ny\nz\n`, f1 `a\n`.
		use std::io::{Read as _, Seek as _, Write as _};

		use crate::openfile::OpenFile;

		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f1"), "a\n").unwrap();
		let cwd = dir.path().to_str().unwrap();
		for (args, out, rest) in [
			(&["-n", "$!F;Q", "f1", "-"][..], "-\n", "x\ny\nz\n"),
			(&["-un", "$!F;Q", "f1", "-"][..], "-\n", "\ny\nz\n"),
			(&["-n", "$!p;Q", "-"][..], "x\n", "y\nz\n"),
			(&["-un", "$!p;Q", "-"][..], "x\n", "\nz\n"),
			(&["-u", "1q", "-"][..], "x\n", "y\nz\n"),
			(&["-un", "$!N;p;Q", "-"][..], "x\ny\n", "z\n"),
		] {
			let mut stdin = tempfile::tempfile().unwrap();
			stdin.write_all(b"x\ny\nz\n").unwrap();
			stdin.rewind().unwrap();
			let (mut host, capture) = Host::for_test("sed", "", cwd);
			host.set_test_stdin(OpenFile::from(stdin.try_clone().unwrap()));
			let parsed = <Sed as clap::Parser>::try_parse_from(std::iter::once("sed").chain(args.iter().copied())).unwrap();
			let code = crate::host::run_caught::<Sed>(parsed, &mut host);
			drop(host);
			let mut left = String::new();
			stdin.read_to_string(&mut left).unwrap();
			assert_eq!((code, capture.out().as_str(), left.as_str()), (0, out, rest), "{args:?}: {}", capture.err());
		}
	}

	#[test]
	fn unbuffered_leaves_unread_input_in_the_pipe() {
		// As in GNU sed 4.9, -u reads input without read-ahead: after
		// `printf 'a\nb\nc\n' | sed -u 'n;q'` the line `c` is still in the pipe
		// for the next reader.
		use std::io::{Read as _, Write as _};

		use crate::openfile::OpenFile;

		let (mut host, capture) = Host::for_test("sed", "", "/");
		let (mut rest, mut input) = std::io::pipe().unwrap();
		input.write_all(b"a\nb\nc\n").unwrap();
		drop(input);
		host.set_test_stdin(OpenFile::from(rest.try_clone().unwrap()));
		let parsed = <Sed as clap::Parser>::try_parse_from(["sed", "-u", "n;q"]).unwrap();
		let code = crate::host::run_caught::<Sed>(parsed, &mut host);
		drop(host);
		let mut left = String::new();
		rest.read_to_string(&mut left).unwrap();
		let out = capture.out();
		assert_eq!(
			(code, out.as_str(), left.as_str()),
			(0, "a\nb\n", "c\n"),
			"-u leaves unread pipe input (exit, stdout, what is left in the pipe); stderr {}",
			capture.err()
		);
	}

	#[test]
	fn second_review_rows_match_gnu_sed_4_9() {
		// Rows for -u file operands, `r` after an unterminated line and a huge
		// `,+N`. Each expected value is what GNU sed 4.9 printed for the same
		// arguments, input and files. The rows compare bytes, as some inputs
		// are not UTF-8. Every row runs, and the test lists each mismatch.
		type Files = &'static [(&'static str, &'static [u8])];
		struct Row {
			name:   &'static str,
			args:   &'static [&'static str],
			stdin:  &'static str,
			files:  Files,
			stdout: &'static [u8],
			after:  Files,
		}
		fn row(name: &'static str, args: &'static [&'static str], stdin: &'static str) -> Row {
			Row { name, args, stdin, files: &[], stdout: b"", after: &[] }
		}
		const LATIN1: &[u8] = b"caf\xe9\nx\n";
		const THIRD: &[u8] = b"a\nb\ncaf\xe9\nd\n";
		const THIRD_TWICE: &[u8] = b"a\na\nb\nb\ncaf\xe9\ncaf\xe9\nd\nd\n";
		let five = "1\n2\n3\n4\n5\n";
		let rows = [
			// Under -u a regular file operand is still read as bytes, so a
			// byte that is not UTF-8 passes through.
			Row {
				files: &[("f", LATIN1)],
				stdout: b"caf\xe9\ncaf\xe9\nx\nx\n",
				..row("N1 -u p on a non-UTF-8 file", &["-u", "p", "f"], "")
			},
			Row {
				files: &[("f", LATIN1)],
				stdout: b"x\n",
				..row("N1 -u $p on a non-UTF-8 file", &["-u", "-n", "$p", "f"], "")
			},
			Row {
				files: &[("f", LATIN1)],
				after: &[("f", b"caf\xe9\ny\n")],
				..row("N1 -u -i on a non-UTF-8 file", &["-u", "-i", "s/x/y/", "f"], "")
			},
			Row {
				files: &[("f", THIRD)],
				stdout: THIRD_TWICE,
				..row("N1 -u p, non-UTF-8 third line", &["-u", "p", "f"], "")
			},
			Row {
				files: &[("f", THIRD)],
				after: &[("f", THIRD_TWICE)],
				..row("N1 -u -i p, non-UTF-8 third line", &["-u", "-i", "p", "f"], "")
			},
			Row {
				files: &[("f1", b"a\n"), ("f2", b"caf\xe9\n")],
				stdout: b"a\na\ncaf\xe9\ncaf\xe9\n",
				..row("N1 -u p, non-UTF-8 second file", &["-u", "p", "f1", "f2"], "")
			},
			// The newline owed after an unterminated line is written before an
			// `r` file, also when the file cannot be read.
			Row {
				files: &[("f1", b"a"), ("f2", b"b\n"), ("ins", b"X\n")],
				stdout: b"a\nX\nb\nX\n",
				..row("N3 r after an unterminated file", &["r ins", "f1", "f2"], "")
			},
			Row {
				files: &[("f1", b"a"), ("f2", b"b\n"), ("ins", b"X\n")],
				stdout: b"a\nX\nb\nX\n",
				..row("N3 the same under -s", &["-s", "r ins", "f1", "f2"], "")
			},
			Row {
				files: &[("f1", b"a"), ("f2", b"b\n"), ("ins", b"X\n")],
				stdout: b"a\nX\nb\n",
				..row("N3 1r after an unterminated file", &["1r ins", "f1", "f2"], "")
			},
			Row {
				files: &[("f1", b"a"), ("ins", b"X\n")],
				stdout: b"a\nX\n",
				..row("N3 r after the unterminated last line", &["r ins", "f1"], "")
			},
			Row {
				files: &[("f1", b"a"), ("f2", b"b"), ("ins", b"X\n")],
				stdout: b"a\nb\nX\n",
				..row("N3 $r after two unterminated files", &["$r ins", "f1", "f2"], "")
			},
			Row {
				files: &[("f1", b"a")],
				stdout: b"a\n",
				..row("N3 r of a missing file", &["r missing", "f1"], "")
			},
			Row {
				files: &[("f1", b"a"), ("ins", b"X\n")],
				after: &[("f1", b"a\nX\n")],
				..row("N3 r under -i", &["-i", "r ins", "f1"], "")
			},
			// `,+N` and `,~N` ends wrap as GNU's unsigned line numbers do.
			Row {
				stdout: b"2\n3\n",
				..row("N4 a ,+N end past the largest line", &["-n", "2,+18446744073709551615p"], five)
			},
			Row {
				stdout: b"2\n3\n4\n5\n",
				..row("N4 a ,~N end past the largest line", &["-n", "2,~18446744073709551615p"], five)
			},
		];
		let mut failed = Vec::new();
		for Row { name, args, stdin, files, stdout, after } in rows {
			let dir = tempfile::tempdir().unwrap();
			for (file, content) in files {
				std::fs::write(dir.path().join(file), content).unwrap();
			}
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			let got: Vec<Vec<u8>> = after
				.iter()
				.map(|(file, _)| std::fs::read(dir.path().join(file)).unwrap())
				.collect();
			let want: Vec<&[u8]> = after.iter().map(|(_, content)| *content).collect();
			let (out, err) = (capture.stdout(), capture.err());
			let ok = code == 0 && out == stdout && got == want && err.is_empty();
			if !ok {
				failed.push(format!(
					"{name}: {args:?} exit {code} stdout \"{}\" files {:?} stderr {err:?}",
					out.escape_ascii(),
					got.iter().map(|g| g.escape_ascii().to_string()).collect::<Vec<_>>(),
				));
			}
		}
		assert!(failed.is_empty(), "rows that differ from GNU sed 4.9: {failed:#?}");
	}
}
