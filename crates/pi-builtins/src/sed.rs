//! `sed` builtin stream editor.
//!
//! Ported from uutils sed 0.1.1.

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
use std::{cell::RefCell, collections::HashMap, rc::Rc};

use crate::{host::ShellPaths, sed::error_handling::SedResult};

use crate::sed::{
	error_handling::{ScriptLocation, runtime_error},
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
	pub in_place_suffix:  Option<std::ffi::OsString>,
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
	/// Whether the shell's `LC_CTYPE` is UTF-8, where this process can tell
	/// without starting one ([`crate::locale::ctype_is_utf8_here`]): there `I`
	/// folds case as glibc does ([`crate::bre::case_as_glibc`]). Where it
	/// cannot, `I` folds case as before.
	pub utf8:             bool,
	/// Whether `y` reads its strings and the pattern space by characters: where
	/// this process can tell, whether the shell's `LC_CTYPE` is UTF-8; where it
	/// cannot, true, as `y` read them before.
	pub y_utf8:           bool,
	/// Whether `y` keeps the first mapping of a repeated source character: where
	/// this process can tell, whether the shell's `LC_CTYPE` is UTF-8; where it
	/// cannot, false (the last mapping wins, as before).
	pub y_reverse:        bool,
	/// Whether the shell's `LC_CTYPE` is UTF-8, asked of the host the first
	/// time an `s` command whose address form depends on it runs (see
	/// `Substitution::addr_utf8`): asking can start the system's `locale`
	/// utility, which no other `sed` run needs.
	pub utf8_ctype:       Option<bool>,
	/// How a BRE's bracket expressions write a bare `[`: as a member where the
	/// shell's `LC_CTYPE` is UTF-8 and this process can tell
	/// ([`crate::locale::ctype_is_utf8_here`]), and as before elsewhere. sed
	/// reads a pattern and a line as UTF-8 characters, which is GNU sed's
	/// reading only in a UTF-8 locale; elsewhere GNU sed reads bytes.
	pub open_bracket:     crate::bre::OpenBracket,

	// Other context
	/// Currently processed input file name (not script) in quoted form
	pub input_name:           String,
	/// Current input line number
	pub line_number:          usize,
	/// True if the line read is the last line
	pub last_line:            bool,
	/// Stop processing further input.
	pub stop_processing:      bool,
	/// Previously compiled RE, saved for reuse when specifying an empty RE.
	/// Shared, never cloned: a cloned `Regex` starts with an empty match cache.
	pub saved_regex:          Option<Rc<Regex>>,
	/// The saved RE as a `//` address reuses it, where that differs: the
	/// `addr_regex` of the `s` command that saved it.
	pub saved_addr_regex:     Option<Rc<Regex>>,
	/// Modification of input processing action
	// This is required to avoid doubly borrowing the reader in the 'N'
	// command.
	pub input_action: Option<InputAction>,
	/// Hold space
	pub hold:                 StringSpace,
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
}

impl ProcessingContext {
	/// The byte that ends a record: NUL under -z, else the newline.
	pub const fn separator(&self) -> u8 {
		if self.null_data { b'\0' } else { b'\n' }
	}
}

#[derive(Clone, Debug)]
/// Elements that shall be appended at the end of each command processing cycle
pub enum AppendElement {
	Text(Rc<[u8]>), // The specified text, as bytes
	Path(PathBuf), // The contents of the specified file path
}

#[derive(Clone, Debug, Default, PartialEq)]
/// A space mirroring IOChunk, but only with a String
pub struct StringSpace {
	pub content:     String, // Line content without newline
	pub has_newline: bool,   // True if \n-terminated
}

#[derive(Debug)]
/// Types of address specifications that precede commands
pub enum Address {
	Re(Option<Rc<Regex>>), // Line that matches (optional) regex
	Line(usize),       // Specific line
	RelLine(usize),    // Relative line
	Last,              // Last line
	Step(usize, usize), // `first~step`: lines `first`, `first + step`, … (step above 0)
	StepEnd(usize),    // Range ending at the next multiple of the step
}

/// Progress of a command's address range through the input.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum RangeState {
	/// Waiting for a line its first address selects.
	#[default]
	Idle,
	/// Selecting lines: up to line `end` where the range set one when it
	/// started, else up to the line its second address matches.
	Active { end: Option<usize> },
	/// Ended for the rest of the input: a range whose first address is a line
	/// number selects lines once.
	Closed,
}

#[derive(Debug)]
/// A single part of an RE replacement
pub enum ReplacementPart {
	Literal(String),      // Normal text
	Byte(u8),             // A byte a numeric escape names, from 0x80 up, or one of the script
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
	/// Map `ch` as GNU sed 4.9 maps it in a UTF-8 locale: by Unicode's
	/// simple mapping, one character to one. Where the full mapping is
	/// several characters (`ß`, `ﬁ`), the simple one is the character itself,
	/// apart from the Greek small letters with ypogegrammeni, whose upper case
	/// is the letter with prosgegrammeni, and `İ`, whose lower case is `i`.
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

	/// Append `text`, converted. As GNU sed does, the conversion stops at the
	/// first byte that is not part of a character, or at a NUL, and the rest
	/// of `text` is copied as it is.
	fn append(&mut self, text: &[u8], result: &mut Vec<u8>) {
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
		if next.is_none() && self.run.is_none() {
			result.extend_from_slice(text);
			return;
		}
		let mut converted = 0;
		'chunks: for chunk in text.utf8_chunks() {
			for ch in chunk.valid().chars() {
				// Past a `\u` or `\l` alone, the rest is copied as it is.
				let Some(case) = next.take().or(self.run) else {
					break 'chunks;
				};
				if ch == '\0' {
					break 'chunks;
				}
				result.extend_from_slice(case.map(ch).encode_utf8(&mut [0; 4]).as_bytes());
				converted += ch.len_utf8();
			}
			if !chunk.invalid().is_empty() {
				break;
			}
		}
		result.extend_from_slice(&text[converted..]);
	}

	/// Append an escaped non-ASCII character. GNU sed copies it as it is,
	/// and drops a `\u` or `\l` not yet used, while `\U` and `\L` go on.
	fn append_unconverted(&mut self, ch: char, result: &mut Vec<u8>) {
		self.next = None;
		result.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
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

	/// Apply the template to the given RE captures, which may hold bytes that
	/// are not UTF-8.
	/// Example:
	/// let result = regex.replace_all(input, |caps: &Captures| {
	///    template.apply_captures(&command, caps, false) });
	/// Returns an error if a backreference in the template names a group the
	/// RE lacks, unless under --posix (`posix`), which checks none: there such
	/// a group is empty, as in GNU sed.
	pub fn apply_captures(
		&self,
		command: &Command,
		caps: &Captures,
		posix: bool,
	) -> SedResult<Vec<u8>> {
		let mut result = Vec::new();

		// Invalid group numbers may end here through (unkown at compile time)
		// reused REs.
		if !posix && self.max_group_number > caps.len() - 1 {
			return runtime_error(
				&command.location,
				format!("invalid reference \\{} on command's RHS", self.max_group_number),
			);
		}

		let mut case = CaseState::default();
		for part in &self.parts {
			match part {
				ReplacementPart::Literal(s) => case.append(s.as_bytes(), &mut result),

				ReplacementPart::Byte(byte) => case.append(&[*byte], &mut result),

				ReplacementPart::WholeMatch => {
					case.append(caps.get(0)?.map_or_default(|m| m.as_bytes()), &mut result);
				},

				ReplacementPart::Group(n) => {
					let i: usize = (*n).try_into().unwrap();
					case.append(caps.get(i)?.map_or_default(|m| m.as_bytes()), &mut result);
				},

				ReplacementPart::Case(conversion) => case.set(*conversion),

				ReplacementPart::Unconverted(ch) => case.append_unconverted(*ch, &mut result),
			}
		}

		Ok(result)
	}

	/// Apply the template to the given RE single match.
	pub fn apply_match(&self, m: &Match) -> Vec<u8> {
		let mut result = Vec::new();

		let mut case = CaseState::default();
		for part in &self.parts {
			match part {
				ReplacementPart::Literal(s) => case.append(s.as_bytes(), &mut result),

				ReplacementPart::Byte(byte) => case.append(&[*byte], &mut result),

				ReplacementPart::WholeMatch => case.append(m.as_bytes(), &mut result),

				ReplacementPart::Group(_) => {
					panic!("unexpected Regex group replacement")
				},

				ReplacementPart::Case(conversion) => case.set(*conversion),

				ReplacementPart::Unconverted(ch) => case.append_unconverted(*ch, &mut result),
			}
		}
		result
	}
}

#[derive(Debug, Default)]
/// Substitution command
pub struct Substitution {
	pub regex:       Option<Rc<Regex>>,   // Regular expression
	pub addr_regex:  Option<Rc<Regex>>,   // The regex as a reusing `//` address reads it, if not `regex`
	pub addr_utf8:   bool,                // Whether a UTF-8 locale keeps `addr_regex` unused
	pub replacement: ReplacementTemplate, // Specified broken-down replacement
	pub occurrence:  usize,               // Which occurrence to substitute
	pub print_flag:  bool,                // True if 'p' flag
	pub ignore_case: bool,                // True if 'I' flag
	pub execute:     bool,                // True if 'e' flag (GNU extension)
	pub multiline:   bool,                // True if 'm' or 'M' flag (GNU extension)
	pub write_file:  Option<Rc<RefCell<NamedWriter>>>, // Writer to file if 'w' flag is used
}

/// A character of `y`'s strings and of the pattern space as the locale reads
/// it: in a UTF-8 locale a character, or a byte that starts none; in the C
/// locale a byte.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Unit {
	bytes: [u8; 4],
	len:   u8,
}

impl Unit {
	fn new(bytes: &[u8]) -> Self {
		let mut unit = Self { bytes: [0; 4], len: bytes.len() as u8 };
		unit.bytes[..bytes.len()].copy_from_slice(bytes);
		unit
	}

	pub fn as_bytes(&self) -> &[u8] {
		&self.bytes[..usize::from(self.len)]
	}
}

/// The units of `bytes`, as a UTF-8 locale (`utf8`) or the C locale reads
/// them.
pub fn units(bytes: &[u8], utf8: bool) -> impl Iterator<Item = Unit> + '_ {
	let mut rest = bytes;
	std::iter::from_fn(move || {
		let width = match *rest.first()? {
			0xc2..=0xdf if utf8 => 2,
			0xe0..=0xef if utf8 => 3,
			0xf0..=0xf4 if utf8 => 4,
			_ => 1,
		};
		let len = match rest.get(..width) {
			Some(char) if width > 1 && std::str::from_utf8(char).is_ok() => width,
			_ => 1,
		};
		let (unit, tail) = rest.split_at(len);
		rest = tail;
		Some(Unit::new(unit))
	})
}

#[derive(Debug)]
/// Transliteration command (y)
pub struct Transliteration {
	/// The target of each unit of one byte.
	bytes: [Unit; 256],
	/// The targets of characters of more than one byte.
	chars: HashMap<Unit, Unit>,
}

impl Transliteration {
	/// Maps the units of `source` to those of `target`, as the locale reads
	/// them (`utf8`), or `None` where their numbers differ. The last mapping
	/// of a repeated source unit holds, or the first where `reverse` is set:
	/// GNU sed 4.9 keeps the last in the C locale (`y/aa/12/` maps `a` to `2`)
	/// and the first in a UTF-8 locale (to `1`).
	pub fn new(source: &[u8], target: &[u8], utf8: bool, reverse: bool) -> Option<Self> {
		let source: Vec<Unit> = units(source, utf8).collect();
		let target: Vec<Unit> = units(target, utf8).collect();
		if source.len() != target.len() {
			return None;
		}
		let mut result = Self {
			bytes: std::array::from_fn(|byte| Unit::new(&[byte as u8])),
			chars: HashMap::new(),
		};
		// The last mapping of a unit written holds.
		let mut pairs: Vec<(Unit, Unit)> = source.into_iter().zip(target).collect();
		if reverse {
			pairs.reverse();
		}
		for (from, to) in pairs {
			match from.as_bytes() {
				&[byte] => result.bytes[usize::from(byte)] = to,
				_ => {
					result.chars.insert(from, to);
				},
			}
		}
		Some(result)
	}

	/// The target of `unit`.
	pub fn lookup(&self, unit: Unit) -> Unit {
		match unit.as_bytes() {
			&[byte] => self.bytes[usize::from(byte)],
			_ => self.chars.get(&unit).copied().unwrap_or(unit),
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
	pub range:      RangeState,                   // Where the address range stands
	pub data:       CommandData,                  // Command-specific data
	pub next:       Option<Rc<RefCell<Command>>>, // Pointer to next command
	pub location:   ScriptLocation,               // Command's definition location
}

impl Default for Command {
	fn default() -> Self {
		Command {
			code:       '_',
			addr1:      None,
			addr2:      None,
			non_select: false,
			range:      RangeState::Idle,
			data:       CommandData::None,
			next:       None,
			location:   ScriptLocation::default(),
		}
	}
}

impl Command {
	/// Construct with position information from the given providers.
	pub fn at_position(lines: &ScriptLineProvider, line: &ScriptCharProvider) -> Self {
		Command { location: ScriptLocation::at_position(lines, line), ..Default::default() }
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
	NamedWriter(Rc<RefCell<NamedWriter>>),      // File output for 'w'
	Number(usize),                              // Number for 'l', 'q', 'Q' (GNU)
	Substitution(Box<Substitution>),            // Substitute command 's'
	Text(Rc<[u8]>),                             // Text for 'a', 'c', 'i'
	Transliteration(Box<Transliteration>),      // Transliteration command 'y'
}

/// Dropping the commands of a block, each dropping the next, would recurse
/// once for each block and each command: a script of blocks nested 100,000
/// deep, which GNU sed runs, would overflow the stack. The commands that only
/// this data holds are emptied one by one with a stack of their own instead.
impl Drop for CommandData {
	fn drop(&mut self) {
		let CommandData::BranchTarget(target) = self else {
			return;
		};
		let mut owned = Vec::from_iter(target.take());
		while let Some(cmd) = owned.pop() {
			// A command held elsewhere too lives on as it is.
			if Rc::strong_count(&cmd) == 1 {
				let mut cmd = cmd.borrow_mut();
				owned.extend(cmd.next.take());
				if let CommandData::BranchTarget(target) = &mut cmd.data {
					owned.extend(target.take());
				}
			}
		}
	}
}

#[derive(Debug, Clone)]
/// Action to execute after reading a new input line
pub struct InputAction {
	/// Next command to execute (rather than commands from start)
	pub next_command: Option<Rc<RefCell<Command>>>,
	/// Data to prepend to the read contents (`N`), or `None` where the read
	/// line replaces the pattern space (`n`)
	pub prepend:      Option<String>,
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::sed::fast_io::IOChunk;

	// Return the captures for the RE applied to the specified string
	fn caps_for<'a>(re: &str, chunk: &'a mut IOChunk) -> Captures<'a> {
		Regex::new(re, None)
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
		let cmd = Command::default();

		let result = template.apply_captures(&cmd, &caps, false).unwrap();
		assert_eq!(result, b"");
	}

	#[test]
	// s/abc/hello/
	fn test_literal_only() {
		let template = ReplacementTemplate::new(vec![ReplacementPart::Literal("hello".into())]);
		let input = &mut IOChunk::new_from_str("abc");
		let caps = caps_for("abc", input);
		let cmd = Command::default();

		let result = template.apply_captures(&cmd, &caps, false).unwrap();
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
		let cmd = Command::default();

		let result = template.apply_captures(&cmd, &caps, false).unwrap();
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
		let cmd = Command::default();

		let result = template.apply_captures(&cmd, &caps, false).unwrap();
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
		let cmd = Command::default();

		let result = template.apply_captures(&cmd, &caps, false).unwrap();
		assert_eq!(result, b"key: x, value: 123");
	}

	#[test]
	// s/(\w+):(\d+)/key: \1, value: \3/
	fn test_invalid_group() {
		let template = ReplacementTemplate::new(vec![
			ReplacementPart::Literal("key: ".into()),
			ReplacementPart::Group(1),
			ReplacementPart::Literal(", value: ".into()),
			ReplacementPart::Group(3),
		]);
		let input = &mut IOChunk::new_from_str("x:123");
		let caps = caps_for(r"(\w+):(\d+)", input);
		let cmd = Command::default();

		let result = template.apply_captures(&cmd, &caps, false);
		assert!(result.is_err());

		let msg = result.unwrap_err().to_string();
		assert!(msg.contains("invalid reference \\3"));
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
	/// `text`'s units in a UTF-8 locale.
	fn utf8_units(text: &[u8]) -> Vec<Unit> {
		units(text, true).collect()
	}

	#[test]
	fn test_units_by_locale() {
		assert_eq!(units(b"a\xc3\xa9", false).count(), 3);
		let found = utf8_units("aé🦀".as_bytes());
		let found: Vec<&[u8]> = found.iter().map(Unit::as_bytes).collect();
		assert_eq!(found, ["a".as_bytes(), "é".as_bytes(), "🦀".as_bytes()]);
		// A byte that starts no character is a unit of its own.
		let found = utf8_units(b"\xc3(\xff\xf4\x8f");
		let found: Vec<&[u8]> = found.iter().map(Unit::as_bytes).collect();
		assert_eq!(found, [b"\xc3", b"(", b"\xff", b"\xf4", b"\x8f"]);
	}

	#[test]
	fn test_identity_lookup() {
		let t = Transliteration::new(b"", b"", true, true).unwrap();
		for unit in utf8_units("Az\u{07FF}\u{0800}😀\u{ff}".as_bytes()) {
			assert_eq!(t.lookup(unit), unit);
		}
	}

	#[test]
	fn test_basic_transliteration() {
		let t = Transliteration::new("abcδ🦀".as_bytes(), "1234c".as_bytes(), true, true).unwrap();
		let mapped: Vec<u8> = utf8_units("abcδ🦀e".as_bytes())
			.into_iter()
			.flat_map(|unit| t.lookup(unit).as_bytes().to_vec())
			.collect();
		assert_eq!(mapped, b"1234ce");
	}

	#[test]
	fn test_bytes_map_to_characters_and_back() {
		let t = Transliteration::new(b"a\xff", "\u{10ff80}a".as_bytes(), true, true).unwrap();
		let (a, ff) = (Unit::new(b"a"), Unit::new(b"\xff"));
		assert_eq!(t.lookup(a).as_bytes(), "\u{10ff80}".as_bytes());
		assert_eq!(t.lookup(ff).as_bytes(), b"a");
	}

	#[test]
	fn test_the_locale_decides_which_mapping_holds() {
		let a = Unit::new(b"a");
		// The first when `reverse` is set (UTF-8), the last otherwise (C or unknown).
		assert_eq!(Transliteration::new(b"aa", b"12", true, true).unwrap().lookup(a).as_bytes(), b"1");
		assert_eq!(Transliteration::new(b"aa", b"12", true, false).unwrap().lookup(a).as_bytes(), b"2");
		assert_eq!(Transliteration::new(b"aa", b"12", false, false).unwrap().lookup(a).as_bytes(), b"2");
	}

	#[test]
	fn test_strings_of_different_lengths() {
		assert!(Transliteration::new("é".as_bytes(), b"e", false, false).is_none());
		assert!(Transliteration::new("é".as_bytes(), b"e", true, true).is_some());
		assert!(Transliteration::new("é".as_bytes(), b"e", true, false).is_some());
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
use crate::host::{ShellPaths, os_string};
use crate::sed::{
	command::{
		Address, CaseConversion, Command, CommandData, ProcessingContext, RegexMode,
		ReplacementPart, ReplacementTemplate, Substitution, Transliteration,
	},
	delimited_parser::{
		RegexSource, parse_byte_escape, parse_char_escape, parse_regex,
		parse_transliteration,
	},
	error_handling::{ScriptLocation, compilation_error, compilation_error_before, semantic_error},
	fast_regex::{Regex, searched_by_byte},
	named_writer::NamedWriter,
	script_char_provider::ScriptCharProvider,
	script_line_provider::{ScriptLineProvider, ScriptValue},
};

const DEFAULT_OUTPUT_WIDTH: usize = 60;

const ERR_ADDRESS_0_USAGE: &str = "invalid usage of line address 0";
const ERR_SANDBOX: &str = "command not allowed with --sandbox";

const ERR_UNKNOWN_OPTION_TO_S: &str = "unknown option to 's'";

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
	let provider = ScriptLineProvider::with_stdin(scripts, stdin, context.paths.clone());
	compile_with_provider(provider, context)
}

fn compile_with_provider(
	mut make_providers: ScriptLineProvider,
	context: &mut ProcessingContext,
) -> SedResult<Option<Rc<RefCell<Command>>>> {

	let mut empty_line = ScriptCharProvider::new("");
	let result = compile_sequence(&mut make_providers, &mut empty_line, context)?;

	// Comment-out the following to show the compiled script.
	#[cfg(any())]
	dbg!(&result);

	// Link branch commands to the target label commands.
	populate_label_map(result.clone(), context)?;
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
fn populate_label_map(
	head: Option<Rc<RefCell<Command>>>,
	context: &mut ProcessingContext,
) -> SedResult<()> {
	for rc_cmd in commands(head) {
		let cmd = rc_cmd.borrow();
		if let CommandData::Label(Some(label)) = &cmd.data
			&& cmd.code == ':'
		{
			if context.label_to_command_map.contains_key(label) {
				return semantic_error(&cmd.location, format!("duplicate label `{label}'"));
			}
			context.label_to_command_map.insert(label.clone(), Rc::clone(&rc_cmd));
		}
	}
	Ok(())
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
			CommandData::Label(Some(label)) => Some(
				context.label_to_command_map.get(label).cloned().ok_or_else(|| {
					semantic_error::<()>(&cmd.location, format!("undefined label `{label}'"))
						.unwrap_err()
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
/// its body, and it becomes the tail of the sequence it is in.
fn close_block(
	open_blocks: &mut Vec<OpenBlock>,
	head: &mut Option<Rc<RefCell<Command>>>,
) -> Option<Rc<RefCell<Command>>> {
	let OpenBlock { outer_head, block } = open_blocks.pop()?;
	block.borrow_mut().data = CommandData::BranchTarget(mem::replace(head, outer_head));
	Some(block)
}

/// A `{` block whose commands are being read.
struct OpenBlock {
	/// The head of the sequence the block is in.
	outer_head: Option<Rc<RefCell<Command>>>,
	/// The `{` command, that sequence's tail.
	block:      Rc<RefCell<Command>>,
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
					if !open_blocks.is_empty() {
						return Err(SedError::new(1, "unmatched `{'"));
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
		let mut handling = (cmd_spec.handler)(lines, line, &mut cmd_mut, context)?;
		if handling == CommandHandling::GetNext {
			// After a `!` with no address, a `#` starts a comment, as in GNU.
			if n_addr == 0 && !line.eol() && line.current() == '#' {
				while !line.eol() {
					line.advance();
				}
				continue;
			}
			cmd_spec = get_verified_cmd_spec(lines, line, n_addr, context.posix)?;
			cmd_mut.code = line.current();
			handling = (cmd_spec.handler)(lines, line, &mut cmd_mut, context)?;
		}
		if handling == CommandHandling::Return {
			// `}` ends the innermost block open.
			drop(cmd_mut);
			match close_block(&mut open_blocks, &mut head) {
				Some(block) => tail = Some(block),
				None => return Ok(head),
			}
			continue;
		}
		let opens_block = cmd_mut.code == '{';
		drop(cmd_mut);

		if let Some(t) = &tail {
			// there's already a tail: link it
			t.borrow_mut().next = Some(cmd.clone());
		} else {
			// first element: set head
			head = Some(cmd.clone());
		}
		if opens_block {
			// The commands up to the matching `}` are the block's.
			open_blocks.push(OpenBlock { outer_head: head.take(), block: cmd });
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
		cmd.addr1 = Some(addr1);
		if is_line0 && context.posix {
			// 0 starting address is a GNU extension.
			return compilation_error(lines, line, "address 0 is invalid in POSIX mode");
		}
		n_addr += 1;
	}

	line.eat_blanks();
	if n_addr == 1 && !line.eol() && line.current() == ',' {
		line.advance();
		line.eat_blanks();
		let addr2 = if !context.posix && !line.eol() && line.current() == '~' {
			// E.g. /foo/,~10: from foo to the next line whose number is a
			// multiple of 10. GNU reads a missing N as 0.
			line.advance();
			line.eat_blanks();
			Address::StepEnd(parse_number(lines, line, false)?.unwrap_or(0))
		} else if !line.eol() && (is_address_char(line.current()) || line.current() == '+') {
			compile_address(lines, line, context)?
		} else {
			return compilation_error(lines, line, "unexpected `,'");
		};

		// GNU refuses it once it has read the command's character.
		if is_line0 && !matches!(addr2, Address::Re(_)) {
			line.eat_blanks();
			return compilation_error(lines, line, ERR_ADDRESS_0_USAGE);
		}
		cmd.addr2 = Some(addr2);
		n_addr += 1;
	}

	// Zero-address read command check
	if is_line0 && n_addr == 1 {
		// After retrieval of first address, subsequent spaces
		// are consumed unconditionally. By now, the position
		// must be in non-whitespace character or EOL.
		if line.eol() || line.current() != 'r' {
			return compilation_error(lines, line, ERR_ADDRESS_0_USAGE);
		}
	}

	Ok(n_addr)
}

/// Read the line's remaining characters as a file path and return it.
fn read_file_path(lines: &ScriptLineProvider, line: &mut ScriptCharProvider) -> SedResult<PathBuf> {
	line.advance(); // Skip the command/w character
	line.eat_spaces(); // Skip any leading whitespace
	// The name's bytes, as given: the file of `w $'\xff'` is the one
	// `cat $'\xff'` reads, not one named U+FFFD.
	let raw = lines.raw_rest(line).map(os_string);
	let mut path = String::new();
	while !line.eol() {
		path.push(line.current());
		line.advance();
	}

	if path.is_empty() {
		compilation_error(lines, line, "missing file path")
	} else {
		// resolve `r`/`w`/`s///w` file
		// operands against the shell working directory.
		Ok(raw.map_or_else(|| PathBuf::from(path), PathBuf::from))
	}
}

/// Compile and return a single range address specification.
// The `~N` second address is compiled in compile_address_range().
fn compile_address(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	context: &ProcessingContext,
) -> SedResult<Address> {
	let mut icase = false;
	let mut multiline = false;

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
			let re = parse_regex(lines, line, regex_mode)?;
			// Skip over delimiter
			line.advance();

			// The flags `I` and `M`, in any order, each as often as given,
			// with blanks before and between them, as GNU sed reads them;
			// under --posix there are none, and the letter is a command.
			line.eat_blanks();
			while !context.posix && !line.eol() && matches!(line.current(), 'I' | 'M') {
				match line.current() {
					'I' => icase = true,
					_ => multiline = true,
				}
				line.advance();
				let after = line.get_pos();
				line.eat_blanks();
				if line.eol() || !matches!(line.current(), 'I' | 'M') {
					line.set_position(after);
				}
			}
			if re.pattern.is_empty() && (icase || multiline) {
				return compilation_error_before(lines, line, "cannot specify modifiers on empty regexp");
			}

			// GNU compiles an address regex before reading the command after it.
			if let Some(msg) = regex_error(&re, context, icase) {
				return compilation_error_before(lines, line, msg);
			}
			let regex =
				compile_regex(&re.pattern, context, icase, multiline, re.escaped_u, re.byte_markers)
					.or_else(|msg| compilation_error_before(lines, line, msg))?;
			// Once the pattern compiles, GNU sed refuses a class name without its
			// outer brackets with exit 4, placed nowhere in the script.
			crate::bre::check_class_names(&re.pattern).map_err(|e| SedError::new(4, e.message()))?;
			Ok(Address::Re(regex.map(Rc::new)))
		},
		'$' => {
			line.advance();
			Ok(Address::Last)
		},
		'+' => {
			line.advance();
			let number = parse_number(lines, line, true)?.unwrap();
			Ok(Address::RelLine(number))
		},
		c if c.is_ascii_digit() => {
			let number = parse_number(lines, line, true)?.unwrap();
			// `first~step` (GNU extension) is the line `first` and each
			// `step`th line after it; no digits, or 0, leave the line `first`
			// alone. After any other address the `~` is a command.
			line.eat_blanks();
			if !context.posix && !line.eol() && line.current() == '~' {
				line.advance();
				line.eat_blanks();
				if let Some(step) = parse_number(lines, line, false)?.filter(|&step| step > 0) {
					return Ok(Address::Step(number, step));
				}
			}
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
/// As in GNU sed, only blanks may come before the end (`p\v#c` is junk), and
/// a `}` or a `#` ends a command too: it is left to close the block, so
/// `{{p}}` needs no `;`, or to start a comment (`p #c`).
fn parse_command_ending(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
) -> SedResult<()> {
	line.eat_blanks();
	if !line.eol() && line.current() == ';' {
		line.advance();
		return Ok(());
	}
	if !line.eol() && matches!(line.current(), '}' | '#') {
		return Ok(());
	}

	if !line.eol() {
		return compilation_error(
			lines,
			line,
			format!("extra characters at the end of the {} command", cmd.code),
		);
	}

	Ok(())
}

// The BRE→ERE translation lives in `crate::bre`, shared with `grep`.

/// The syntax error GNU's matcher reports first in `re`, where the parser
/// found an invalid interval: an error of the pattern before it, such as a
/// reversed range, else that one.
fn regex_error(re: &RegexSource, context: &ProcessingContext, icase: bool) -> Option<&'static str> {
	let error = re.error?;
	let earlier = translate_regex(&re.pattern[..re.error_at], context, icase).err();
	Some(earlier.map_or(error, crate::bre::BreError::message))
}

/// `pattern` in the engine's syntax where it differs: a BRE translated, an
/// ERE as it is. A pattern the dialect cannot express fails as glibc does,
/// so `sed 's/\{1,3\}/X/'` reports an invalid RE rather than substituting,
/// and so does a range that runs backwards where the case matters, and an
/// ERE whose groups do not pair.
fn translate_regex(
	pattern: &str,
	context: &ProcessingContext,
	icase: bool,
) -> Result<Option<String>, crate::bre::BreError> {
	if !icase {
		crate::bre::check_ranges(pattern)?;
	}
	if context.regex_extended {
		crate::bre::check_ere_groups(pattern)?;
		return Ok(None);
	}
	crate::bre::bre_to_ere(
		pattern,
		crate::bre::Backrefs::Supported,
		bar(context),
		crate::bre::LoneBrace::Invalid,
		crate::bre::Haystack::Text,
		crate::bre::EscapeInterval::Text,
		context.open_bracket,
	)
	.map(Some)
}

/// What a BRE's `\|` is to its check of back-references: no operator under
/// `--posix`, as GNU sed 4.9 reads it, where the engine still reads an
/// alternation.
fn bar(context: &ProcessingContext) -> crate::bre::Bar {
	if context.posix { crate::bre::Bar::Plain } else { crate::bre::Bar::Alternative }
}

/// Compile the provided regular expression string into a corresponding engine.
/// An empty pattern results in None, which means that the last RE employed
/// at runtime will be used. `escaped_u` stands for `\u` in the pattern;
/// `byte_markers` is the pattern's [`RegexSource::byte_markers`].
/// The caller places an error in the script.
fn compile_regex(
	pattern: &str,
	context: &ProcessingContext,
	icase: bool,
	multiline: bool,
	escaped_u: Option<char>,
	byte_markers: Option<u32>,
) -> Result<Option<Regex>, String> {
	if pattern.is_empty() {
		return Ok(None);
	}

	let translated = translate_regex(pattern, context, icase).map_err(|e| match e {
		// GNU's words alone, as GNU sed writes them.
		crate::bre::BreError::InvalidBackReference
		| crate::bre::BreError::UnmatchedCloseGroup
		| crate::bre::BreError::UnmatchedOpenGroup => e.message().to_string(),
		_ => format!("invalid regex '{pattern}': {}", e.message()),
	})?;
	let pattern = translated.as_deref().unwrap_or(pattern);
	build_regex(
		pattern,
		icase,
		multiline,
		context.utf8,
		context.null_data,
		escaped_u,
		byte_markers,
	)
	.map(Some)
}

/// The pattern of an `s` command with `M` as a `//` address that reuses it
/// reads it, where that differs from `regex`, the pattern as `s` reads it.
/// GNU sed reads `` \` `` and `\'` in such an address as the start and the
/// end of a line, not of the pattern space, unless the pattern holds a
/// back-reference. The builtin takes a pattern to hold one where a `\` is
/// followed by a digit from 1 to 9 (`Regex::may_hold_backrefs`), so an
/// escaped backslash before a digit, as in `\\1`, keeps the `s` form too.
/// Under `-z`, where a line ends at a NUL, a pattern space without a NUL is
/// a single line: the address reads `` \` `` and `\'` as `s` does. In a UTF-8
/// locale GNU sed reads the address as `s` reads the pattern when the
/// pattern holds a word constraint, `\w`, `\s` (or their capitals) or a
/// bracket expression (`utf8_reads_as_s`); the form is still compiled, and
/// `substitute` leaves it unused in such a locale (`Substitution::addr_utf8`).
/// Of the rest, only a BRE holding either escape reads differently as an
/// address: an ERE reaches the engine untranslated. A false hit, such as an
/// escaped backslash before a backtick, only compiles a second pattern that
/// reads the same.
fn compile_addr_regex(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	pattern: &str,
	context: &ProcessingContext,
	icase: bool,
	regex: &Regex,
	escaped_u: Option<char>,
	byte_markers: Option<u32>,
) -> SedResult<Option<Regex>> {
	if context.regex_extended
		|| context.null_data
		|| regex.may_hold_backrefs()
		|| !(pattern.contains(r"\`") || pattern.contains(r"\'"))
	{
		return Ok(None);
	}
	let translated = translate_bre(
		lines,
		line,
		pattern,
		bar(context),
		crate::bre::Haystack::Lines,
		context.open_bracket,
	)?;
	build_regex(&translated, icase, true, context.utf8, false, escaped_u, byte_markers)
		.map(Some)
		.or_else(|msg| compilation_error(lines, line, msg))
}

/// Whether, in a UTF-8 locale, GNU sed reads a `//` address that reuses
/// `pattern` as `s` reads the pattern: when it holds a word constraint (`\<`,
/// `\>`, `\b`, `\B`), `\w`, `\W`, `\s`, `\S` or a bracket expression. Any `[`
/// counts, which takes in more bracket expressions than GNU sed does (`[x]`,
/// `[0-9]`); those keep the reading the builtin gave before the address form
/// existed.
fn utf8_reads_as_s(pattern: &str) -> bool {
	pattern.contains('[')
		|| [r"\<", r"\>", r"\b", r"\B", r"\w", r"\W", r"\s", r"\S"]
			.iter()
			.any(|escape| pattern.contains(escape))
}

/// The BRE `pattern` in the engine's syntax, its `` \` `` and `\'` written
/// for `haystack`, its bracket expressions as `open_bracket` says, and its
/// `\|` read for the check of back-references as `bar` says.
fn translate_bre(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	pattern: &str,
	bar: crate::bre::Bar,
	haystack: crate::bre::Haystack,
	open_bracket: crate::bre::OpenBracket,
) -> SedResult<String> {
	crate::bre::bre_to_ere(
		pattern,
		crate::bre::Backrefs::Supported,
		bar,
		crate::bre::LoneBrace::Invalid,
		haystack,
		crate::bre::EscapeInterval::Text,
		open_bracket,
	)
	.map_err(|e| {
		compilation_error::<Regex>(lines, line, format!("invalid regex '{pattern}': {}", e.message()))
			.unwrap_err()
	})
}

/// Compile `pattern`, in the engine's syntax, with the `I` and `M` flags, and
/// under -z (`null_data`); `I` folds case as glibc does in the locale, and in
/// a UTF-8 locale (`utf8`) a letter class holds the letters that are not
/// ASCII. Under `I` in a byte locale a pattern whose ranges hold other
/// characters as written than with their ends in upper case is compiled both
/// ways, as a [`Regex::Gated`]. Under `M` a negated bracket expression holds
/// no newline. `escaped_u` stands for `\u` in the pattern, and the markers
/// for bytes start at `byte_markers`. The caller places an error in the script.
fn build_regex(
	pattern: &str,
	icase: bool,
	multiline: bool,
	utf8: bool,
	null_data: bool,
	escaped_u: Option<char>,
	byte_markers: Option<u32>,
) -> Result<Regex, String> {
	let pattern = write_escaped_u(pattern, escaped_u, icase);
	// Under `I` glibc reads a bracket's ranges with their ends in upper case
	// in a UTF-8 locale, and as written too in a byte locale.
	let (pattern, gate) = if icase && !utf8 {
		crate::bre::case_as_glibc_bytes(pattern)
	} else {
		(crate::bre::case_as_glibc(pattern, icase && utf8), None)
	};
	// Under -z GNU sed searches an `M` regex in each NUL-ended line of the
	// pattern space on its own (`Regex::Lines`): there `^` and `$` match only
	// at the ends of that line, and `.` matches no newline.
	let nul_lines = multiline && null_data;
	let compile = |pattern: std::borrow::Cow<'_, str>| -> Result<Regex, String> {
		// GNU's choice of a byte or a character step ([`searched_by_byte`])
		// reads the letter classes as written: a pattern read without case
		// steps a character at a time.
		let by_byte = !icase && searched_by_byte(&pattern, byte_markers);
		// In a UTF-8 locale a letter class holds the letters that are not
		// ASCII, and under `I` `[:lower:]` and `[:upper:]` are `[:alpha:]`.
		let pattern = if utf8 { crate::bre::utf8_letter_classes(pattern, icase) } else { pattern };
		let pattern = if multiline {
			std::borrow::Cow::Owned(exclude_newline_from_negated_brackets(&pattern))
		} else {
			pattern
		};
		let mut modifiers = String::new();
		if icase {
			modifiers.push('i');
		}
		if nul_lines {
			modifiers.push_str("-s");
		} else if multiline {
			modifiers.push('m');
		}
		let pattern = if modifiers.is_empty() {
			pattern.to_string()
		} else {
			format!("(?{modifiers}){pattern}")
		};

		// Compile into engine.
		let compiled =
			Regex::with_step(&pattern, by_byte, byte_markers).map_err(|e| format!("invalid regex '{pattern}': {e}"))?;
		Ok(if nul_lines { Regex::Lines(Box::new(compiled)) } else { compiled })
	};
	let matcher = compile(pattern)?;
	Ok(match gate {
		Some(gate) => Regex::Gated(Box::new(compile(gate.into())?), Box::new(matcher)),
		None => matcher,
	})
}

/// `pattern` with each `escaped_u`, the character that stands for `\u` in
/// it (see `RegexSource::escaped_u`), written as GNU sed reads `\u` in a
/// regex: the letter `u`, and under `I` (`icase`) a match of nothing, which
/// a repetition repeats as one, so that `x\u*` matches `x`.
fn write_escaped_u(pattern: &str, escaped_u: Option<char>, icase: bool) -> std::borrow::Cow<'_, str> {
	match escaped_u {
		Some(marker) if pattern.contains(marker) => {
			std::borrow::Cow::Owned(pattern.replace(marker, if icase { r"(?:\b\B)" } else { "u" }))
		},
		_ => std::borrow::Cow::Borrowed(pattern),
	}
}

/// Return `pattern`, in the engine's syntax, with each negated bracket
/// expression made to exclude the newline, as GNU sed's `M` flag has it:
/// `printf 'ab\nba\n' | sed 'N;s/[^a]/X/Mg'` prints `aX` and `Xa`. A `]` first
/// in the list stays first, where it is a member.
fn exclude_newline_from_negated_brackets(pattern: &str) -> String {
	let mut result = String::with_capacity(pattern.len() + 2);
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		result.push(c);
		if c == '\\' {
			result.extend(chars.next());
		} else if c == '[' && chars.next_if_eq(&'^').is_some() {
			result.push('^');
			result.extend(chars.next_if_eq(&']'));
			result.push_str(r"\n");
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

	loop {
		while !line.eol() {
			match line.current() {
				'\\' => {
					line.advance();

					// Line input_action
					if line.eol() {
						if let Some(next_line_string) = lines.next_line()? {
							literal.push('\n');
							*line = ScriptCharProvider::new(&next_line_string);
							continue;
						}
						return compilation_error(
							lines,
							line,
							"unterminated substitute replacement (unexpected EOF)",
						);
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
							// A numeric escape from 0x80 up is a byte, as in GNU sed.
							if let Some(byte) = parse_byte_escape(line) {
								if !literal.is_empty() {
									parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
								}
								parts.push(ReplacementPart::Byte(byte));
							} else if let Some(decoded) =
								if line.current() == 'b' { None } else { parse_char_escape(line) }
							{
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
								// It copies an escaped non-ASCII character as it is, and
								// an escaped byte of the script that is not UTF-8 as that
								// byte.
								let c = line.current();
								if c.is_ascii() {
									literal.push(c);
									parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
								} else {
									if !literal.is_empty() {
										parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
									}
									match lines.raw_bytes_at(line) {
										Some(bytes) => parts.extend(bytes.iter().copied().map(ReplacementPart::Byte)),
										None => parts.push(ReplacementPart::Unconverted(c)),
									}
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

				'\n' => {
					return compilation_error(
						lines,
						line,
						"unescaped newline inside substitute replacement",
					);
				},

				c if c == delimiter => {
					line.advance(); // skip closing delimiter
					if !literal.is_empty() {
						parts.push(ReplacementPart::Literal(literal));
					}
					return Ok(ReplacementTemplate::new(parts));
				},

				c => {
					// A byte of the script that is not UTF-8 is written as itself.
					match lines.raw_bytes_at(line) {
						Some(bytes) => {
							if !literal.is_empty() {
								parts.push(ReplacementPart::Literal(std::mem::take(&mut literal)));
							}
							parts.extend(bytes.iter().copied().map(ReplacementPart::Byte));
						},
						None => literal.push(c),
					}
					line.advance();
				},
			}
		}

		// Fetch next line for continued replacement string
		if let Some(next_line_string) = lines.next_line()? {
			*line = ScriptCharProvider::new(&next_line_string);
		} else {
			return compilation_error(lines, line, "unterminated substitute replacement");
		}
	}
}

// Handles s
fn compile_subst_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // move past 's'

	let delimiter = line.current();
	if delimiter == '\0' || delimiter == '\\' {
		return compilation_error(
			lines,
			line,
			"substitute pattern cannot be delimited by newline or backslash",
		);
	}

	let regex_mode = if context.regex_extended {
		RegexMode::Extended
	} else {
		RegexMode::Basic
	};
	let parsed = parse_regex(lines, line, regex_mode)?;
	let mut subst = Box::new(Substitution::default());

	subst.replacement = compile_replacement(lines, line, context.posix)?;
	compile_subst_flags(lines, line, &mut subst, context.posix, context.sandbox, &context.paths)?;

	if parsed.pattern.is_empty() && (subst.ignore_case || subst.multiline) {
		return compilation_error(
			lines,
			line,
			"cannot specify modifiers on an empty regular expression",
		);
	}

	// Compile regex with now known modifier flags; GNU reports regex errors here.
	if let Some(msg) = regex_error(&parsed, context, subst.ignore_case) {
		return compilation_error(lines, line, msg);
	}
	subst.regex = compile_regex(
		&parsed.pattern,
		context,
		subst.ignore_case,
		subst.multiline,
		parsed.escaped_u,
		parsed.byte_markers,
	)
	.or_else(|msg| compilation_error(lines, line, msg))?
	.map(Rc::new);
	// Once the pattern compiles, GNU sed refuses a class name without its outer
	// brackets with exit 4, placed nowhere in the script.
	crate::bre::check_class_names(&parsed.pattern).map_err(|e| SedError::new(4, e.message()))?;
	if subst.multiline
		&& let Some(regex) = &subst.regex
	{
		subst.addr_regex = compile_addr_regex(
			lines,
			line,
			&parsed.pattern,
			context,
			subst.ignore_case,
			regex,
			parsed.escaped_u,
			parsed.byte_markers,
		)?
		.map(Rc::new);
		subst.addr_utf8 = subst.addr_regex.is_some() && utf8_reads_as_s(&parsed.pattern);
	}

	// Catch invalid group references at compile time; --posix checks none.
	if !context.posix
		&& let Some(regex) = &subst.regex
		&& subst.replacement.max_group_number > regex.captures_len() - 1
	{
		return compilation_error(
			lines,
			line,
			format!("invalid reference \\{} on `s' command's RHS", subst.replacement.max_group_number),
		);
	}
	cmd.data = CommandData::Substitution(subst);

	parse_command_ending(lines, line, cmd)?;
	Ok(CommandHandling::Continue)
}

// Handles y
fn compile_trans_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // move past 'y'

	let delimiter = line.current();
	if delimiter == '\0' || delimiter == '\\' {
		return compilation_error(
			lines,
			line,
			"transliteration string cannot be delimited by newline or backslash",
		);
	}

	let source = parse_transliteration(lines, line)?;
	let target = parse_transliteration(lines, line)?;
	let Some(transliteration) =
		Transliteration::new(&source, &target, context.y_utf8, context.y_reverse)
	else {
		return compilation_error(lines, line, "strings for `y' command are different lengths");
	};
	cmd.data = CommandData::Transliteration(Box::new(transliteration));

	line.advance(); // move past last delimiter
	parse_command_ending(lines, line, cmd)?;
	Ok(CommandHandling::Continue)
}

/// Parse the substitution command's optional flags
pub fn compile_subst_flags(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	subst: &mut Substitution,
	posix: bool,
	sandbox: bool,
	paths: &ShellPaths,
) -> SedResult<()> {
	let mut seen_g_or_n = false;

	subst.occurrence = 1; // default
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
				if seen_g_or_n {
					return compilation_error(
						lines,
						line,
						"multiple 'g' or numeric flags in substitute command",
					);
				}
				seen_g_or_n = true;
				subst.occurrence = 0;
				line.advance();
			},

			'p' => {
				if subst.print_flag {
					return compilation_error(lines, line, "multiple `p' options to `s' command");
				}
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
				if posix || sandbox {
					return compilation_error(
						lines,
						line,
						"the 'e' substitute flag is not allowed with --posix or --sandbox",
					);
				}
				subst.execute = true;
				line.advance();
			},

			_c @ '1'..='9' => {
				if seen_g_or_n {
					return compilation_error(
						lines,
						line,
						"multiple 'g' or numeric flags in substitute command",
					);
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
				seen_g_or_n = true;
			},

			'w' => {
				if sandbox {
					return compilation_error(lines, line, ERR_SANDBOX);
				}
				let location = ScriptLocation::at_position(lines, line);
				let path = read_file_path(lines, line)?;
				subst.write_file = Some(NamedWriter::new(path, paths, location)?);
				return Ok(()); // 'w' is the last flag allowed
			},

			';' | '\n' | '}' => break,

			// As in GNU sed, a CR right before the newline ends the flags (a CRLF
			// script); followed by anything else, or by no newline, it is junk.
			'\r' => {
				line.advance();
				if !(line.eol() && lines.line_terminated()) {
					return compilation_error(lines, line, "invalid substitute flag: '\r'");
				}
			},

			other => {
				return compilation_error(lines, line, format!("invalid substitute flag: '{other}'"));
			},
		}
	}

	Ok(())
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
	context.parsed_block_nesting -= 1;
	line.advance();
	parse_command_ending(lines, line, cmd)?;
	Ok(CommandHandling::Return)
}

// Handles !
fn compile_negation_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance();
	line.eat_blanks();
	if cmd.non_select {
		return compilation_error(lines, line, "negation already applied");
	}
	cmd.non_select = true;
	Ok(CommandHandling::GetNext)
}

/// Compile a command that doesn't take any arguments
// Handles d D g G h H l n N p P q x =
fn compile_empty_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // Skip the command character
	parse_command_ending(lines, line, cmd)?;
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
	let path = context.paths.resolve(read_file_path(lines, line)?);
	cmd.data = CommandData::Path(path);
	Ok(CommandHandling::Continue)
}


// Handles w
fn compile_write_file_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if context.sandbox {
		return compilation_error(lines, line, ERR_SANDBOX);
	}
	let location = ScriptLocation::at_position(lines, line);
	let path = read_file_path(lines, line)?;
	cmd.data = CommandData::NamedWriter(NamedWriter::new(path, &context.paths, location)?);
	Ok(CommandHandling::Continue)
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
			// GNU puts back the character that ends the empty label.
			return compilation_error_before(lines, line, "\":\" lacks a label");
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

	parse_command_ending(lines, line, cmd)?;
	Ok(CommandHandling::Continue)
}

/// Compile commands that take text as an argument.
// Handles a, c, i
// According to POSIX, these commands expect \ followed by text.
// As a GNU extension the initial \ can be ommitted, and from then on
// character escapes are honored.
fn compile_text_command(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	line.advance(); // Skip the command character.
	line.eat_spaces(); // Skip any leading whitespace.
	if context.posix {
		compile_text_command_posix(lines, line, cmd, context)
	} else {
		compile_text_command_gnu(lines, line, cmd, context)
	}
}

/// Compile commands that take text as an argument (GNU syntax).
// Handles a, c, i; after the command and initial whitespace have been consumed.
// According to POSIX, these commands expect \ followed by text.
// As a GNU extension the initial \ can be ommitted, and from then on
// character escapes are honored.
fn compile_text_command_gnu(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	// True after a \ at the end of a line
	let mut escaped_newline = false;

	if line.eol() {
		return compilation_error(
			lines,
			line,
			format!("command `{}' expects \\ followed by text", cmd.code),
		);
	}

	// Skip optional \.
	if !line.eol() && line.current() == '\\' {
		line.advance();
		escaped_newline = line.eol();
	}

	// Gather replacement text.  Stop on a non-escaped newline. A byte of the
	// script that is not UTF-8 is written as itself.
	let mut text = Vec::new();
	let push = |text: &mut Vec<u8>, lines: &ScriptLineProvider, line: &ScriptCharProvider| {
		match lines.raw_bytes_at(line) {
			Some(bytes) => text.extend_from_slice(bytes),
			None => text.extend_from_slice(line.current().encode_utf8(&mut [0; 4]).as_bytes()),
		}
	};
	'text_content: loop {
		if escaped_newline {
			match lines.next_line()? {
				None => {
					break 'text_content;
				},
				Some(line_string) => {
					*line = ScriptCharProvider::new(&line_string);
				},
			}
			escaped_newline = false;
		}

		// Non-escaped newline
		if line.eol() {
			text.push(b'\n');
			break 'text_content;
		}

		if line.current() == '\\' {
			line.advance();

			if line.eol() {
				escaped_newline = true;
				text.push(b'\n');
				continue 'text_content;
			}

			if let Some(decoded) = parse_char_escape(line) {
				text.extend_from_slice(decoded.encode_utf8(&mut [0; 4]).as_bytes());
			} else {
				// Invalid escapes result in the escaped character.
				push(&mut text, lines, line);
				line.advance();
			}
		} else {
			push(&mut text, lines, line);
			line.advance();
		}
	}
	cmd.data = CommandData::Text(Rc::from(text));
	Ok(CommandHandling::Continue)
}

/// Compile commands that take text as an argument (POSIX syntax).
// Handles a, c, i; after the command and initial whitespace have been consumed.
// According to POSIX, these commands expect \ followed by text.
fn compile_text_command_posix(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
	cmd: &mut Command,
	_context: &mut ProcessingContext,
) -> SedResult<CommandHandling> {
	if line.eol() || line.current() != '\\' {
		return compilation_error(
			lines,
			line,
			format!("command `{}' expects \\ followed by text", cmd.code),
		);
	}

	line.advance(); // Skip \.
	line.eat_spaces(); // Skip any whitespace at the end of \.
	if !line.eol() {
		return compilation_error(
			lines,
			line,
			format!("extra characters after \\ at the end of `{}' command", cmd.code),
		);
	}

	// Each line's bytes, where it is an expression's that is not UTF-8.
	let mut text = Vec::new();
	while let Some(line) = lines.next_line()? {
		let start = ScriptCharProvider::new(&line);
		let bytes = lines.raw_rest(&start).unwrap_or(line.as_bytes());
		if let Some(body) = bytes.strip_suffix(b"\\") {
			// Line ends with \ to escape \n; remove the trailing \.
			text.extend_from_slice(body);
			text.push(b'\n');
		} else {
			text.extend_from_slice(bytes);
			text.push(b'\n');
			break;
		}
	}

	if text.is_empty() {
		compilation_error(lines, line, "incomplete command")?;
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
		return compilation_error(lines, line, "command expected");
	}

	let ch = line.current();
	let cmd_spec = get_cmd_spec(lines, line, ch, posix)?;

	if n_addr > cmd_spec.n_addr {
		// GNU's words for a command that takes one address.
		if cmd_spec.n_addr == 1 {
			return compilation_error(lines, line, "command only uses one address");
		}
		return compilation_error(
			lines,
			line,
			format!("command {} expects up to {} address(es), found {}", ch, cmd_spec.n_addr, n_addr),
		);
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
		'}' => Ok(CommandSpec { n_addr: 0, handler: compile_end_group_command }),
		'a' | 'i' => {
			Ok(CommandSpec { n_addr: if posix { 1 } else { 2 }, handler: compile_text_command })
		},
		'b' | 't' => Ok(CommandSpec { n_addr: 2, handler: compile_label_command }),
		'c' => Ok(CommandSpec { n_addr: 2, handler: compile_text_command }),
		'd' | 'D' | 'g' | 'G' | 'h' | 'H' | 'n' | 'N' | 'p' | 'P' | 'x' => {
			Ok(CommandSpec { n_addr: 2, handler: compile_empty_command })
		},
		'z' if !posix => Ok(CommandSpec { n_addr: 2, handler: compile_empty_command }),
		'l' => {
			Ok(CommandSpec { n_addr: if posix { 1 } else { 2 }, handler: compile_number_command })
		},
		'q' => {
			Ok(CommandSpec { n_addr: if posix { 1 } else { 2 }, handler: compile_number_command })
		},
		// Q is a GNU extension
		'Q' => Ok(CommandSpec { n_addr: 1, handler: compile_number_command }),
		'r' => {
			Ok(CommandSpec { n_addr: if posix { 1 } else { 2 }, handler: compile_read_file_command })
		},
		's' => Ok(CommandSpec { n_addr: 2, handler: compile_subst_command }),
		'w' => Ok(CommandSpec { n_addr: 2, handler: compile_write_file_command }),
		'y' => Ok(CommandSpec { n_addr: 2, handler: compile_trans_command }),
		_ => compilation_error(lines, line, format!("unknown command: `{cmd_code}'")),
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::sed::fast_io::IOChunk;

	// Return an empty line provider and a char provider for the specified str.
	fn make_providers(input: &str) -> (ScriptLineProvider, ScriptCharProvider) {
		let lines = ScriptLineProvider::new(vec![]); // Empty for tests
		let line = ScriptCharProvider::new(input);
		(lines, line)
	}

	fn make_line_provider(lines: &[&str]) -> ScriptLineProvider {
		let input = lines
			.iter()
			.map(|s| ScriptValue::StringVal((*s).into()))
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
		assert_eq!(cmd.n_addr, 0);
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
		assert_eq!(msg, "file test.sed line 1: command expected");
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
		let regex = compile_regex("abc", &ctx(), false, false, None, None)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&mut IOChunk::new_from_str("abc")).unwrap());
		assert!(!regex.is_match(&mut IOChunk::new_from_str("ABC")).unwrap());
	}

	#[test]
	fn test_compile_re_extended() {
		let mut ctx = ctx();
		ctx.regex_extended = true;
		let regex = compile_regex("cc{0,}", &ctx, false, false, None, None)
			.unwrap()
			.expect("regex should be present");
		assert!(
			regex
				.is_match(&mut IOChunk::new_from_str("acaa\nccc"))
				.unwrap()
		);
	}

	#[test]
	fn test_compile_re_basic_leading_plus_is_a_literal() {
		// REGRESSION: `s/^\+/X/` used to substitute at the start of EVERY
		// line, because `\+` became `+` unconditionally and `^+` compiles as
		// `(?:^)+`. Real sed changes only lines that begin with a plus.
		let regex = compile_regex(r"^\+", &ctx(), false, false, None, None)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&mut IOChunk::new_from_str("+added")).unwrap());
		assert!(!regex.is_match(&mut IOChunk::new_from_str("alpha")).unwrap());
		assert!(!regex.is_match(&mut IOChunk::new_from_str(" context")).unwrap());
	}

	#[test]
	fn test_compile_re_basic_no_operand_brace_is_rejected() {
		// Real sed refuses this rather than substituting: emitting the
		// operator would give `{1,3}` or, after an anchor, `^{1,3}` - which
		// fancy-regex accepts and matches at every line start.
		for pattern in [r"\{1,3\}", r"^\{1,3\}"] {
			let err = compile_regex(pattern, &ctx(), false, false, None, None)
				.expect_err("a brace quantifier with no operand must not compile");
			assert!(err.contains("repetition-operator operand invalid"), "{pattern}: {err}");
		}
	}

	#[test]
	fn test_compile_re_basic_caret_is_an_anchor_inside_a_group() {
		// `\(^a\)` anchors in a BRE; escaping the caret matched nothing.
		let regex = compile_regex(r"\(^alpha\)", &ctx(), false, false, None, None)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&mut IOChunk::new_from_str("alpha")).unwrap());
		assert!(!regex.is_match(&mut IOChunk::new_from_str("xalpha")).unwrap());
	}

	#[test]
	fn test_compile_re_case_insensitive() {
		let regex = compile_regex("abc", &ctx(), true, false, None, None)
			.unwrap()
			.expect("regex should be present");
		assert!(regex.is_match(&mut IOChunk::new_from_str("abc")).unwrap());
		assert!(regex.is_match(&mut IOChunk::new_from_str("ABC")).unwrap());
		assert!(regex.is_match(&mut IOChunk::new_from_str("AbC")).unwrap());
	}

	#[test]
	fn test_compile_re_invalid() {
		let result = compile_regex("a[d", &ctx(), false, false, None, None);
		assert!(result.is_err()); // Should fail due to open bracketed expression
	}

	#[test]
	fn test_compile_re_multiline_start() {
		let regex = compile_regex("^bar", &ctx(), false, true, None, None)
			.unwrap()
			.expect("regex should be present");
		assert!(
			regex
				.is_match(&mut IOChunk::new_from_str("foo\nbar"))
				.unwrap()
		);
	}

	#[test]
	fn test_compile_re_multiline_end() {
		let regex = compile_regex("foo$", &ctx(), false, true, None, None)
			.unwrap()
			.expect("regex should be present");
		assert!(
			regex
				.is_match(&mut IOChunk::new_from_str("foo\nbar"))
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

		assert!(re.is_match(&mut IOChunk::new_from_str("hello")).unwrap());
	}

	#[test]
	fn test_compile_addr_regex_backref_match() {
		let (lines, mut chars) = make_providers(r"/he\(.\)\1o/");
		let addr = compile_address(&lines, &mut chars, &ctx()).unwrap();

		match addr {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&mut IOChunk::new_from_str("hello")).unwrap());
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
				assert!(!re.is_match(&mut IOChunk::new_from_str("helio")).unwrap());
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
				assert!(re.is_match(&mut IOChunk::new_from_str("hello")).unwrap());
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
				assert!(re.is_match(&mut IOChunk::new_from_str("HELLO")).unwrap());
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

		// `first~step` is one address, as in GNU sed.
		assert_eq!(n_addr, 1);
		assert!(matches!(cmd.borrow().addr1, Some(Address::Step(0, 2))));
		assert!(cmd.borrow().addr2.is_none());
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
				assert!(re.is_match(&mut IOChunk::new_from_str("foo")).unwrap());
				assert!(!re.is_match(&mut IOChunk::new_from_str("bar")).unwrap());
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
				assert!(re.is_match(&mut IOChunk::new_from_str("foo")).unwrap());
				assert!(!re.is_match(&mut IOChunk::new_from_str("bar")).unwrap());
			},
			_ => panic!("expected regex address"),
		}

		match cmd.borrow().addr2.as_ref().unwrap() {
			Address::Re(Some(re)) => {
				assert!(re.is_match(&mut IOChunk::new_from_str("bar")).unwrap());
				assert!(!re.is_match(&mut IOChunk::new_from_str("foo")).unwrap());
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
				assert!(re.is_match(&mut IOChunk::new_from_str("FOO")).unwrap());
				assert!(re.is_match(&mut IOChunk::new_from_str("foo")).unwrap());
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
		assert!(msg.contains("unterminated regular expression"));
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
		let scripts = vec![ScriptValue::StringVal("1q".into())];
		let mut opts = ProcessingContext::default();

		let result = compile(scripts, &mut opts).unwrap();
		let binding = result.unwrap();
		let cmd = binding.borrow();

		assert_eq!(cmd.code, 'q');

		assert!(matches!(cmd.addr1, Some(Address::Line(1))));

		assert_eq!(cmd.location.line_number, 1);
		assert_eq!(cmd.location.column_number, 1);
		assert_eq!(cmd.location.input_name.as_ref(), "<script argument 1>");

		assert!(cmd.next.is_none());
	}

	#[test]
	fn test_compile_two_commands() {
		let scripts = vec![ScriptValue::StringVal("l;q".into())];
		let mut opts = ProcessingContext::default();

		let result = compile(scripts, &mut opts).unwrap();
		let binding = result.unwrap();
		let cmd = binding.borrow();

		assert_eq!(cmd.code, 'l');
		assert_eq!(cmd.location.line_number, 1);
		assert_eq!(cmd.location.column_number, 1);
		assert_eq!(cmd.location.input_name.as_ref(), "<script argument 1>");

		let binding2 = cmd.next.clone().unwrap();
		let cmd2 = binding2.borrow();
		assert_eq!(cmd2.code, 'q');
		assert_eq!(cmd2.location.line_number, 1);
		assert_eq!(cmd2.location.column_number, 3);
		assert_eq!(cmd2.location.input_name.as_ref(), "<script argument 1>");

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

		// As in GNU sed, the escaped `&` ends a piece of the replacement.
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
			ScriptValue::StringVal("/first line\\".into()),
			ScriptValue::StringVal(" continued/".into()),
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

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert_eq!(subst.occurrence, 0); // 'g' means all occurrences
	}

	#[test]
	fn test_compile_subst_flag_p() {
		let (lines, mut chars) = make_providers("p");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert!(subst.print_flag);
	}

	#[test]
	fn test_compile_subst_flag_uppercase_i() {
		let (lines, mut chars) = make_providers("I");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert!(subst.ignore_case);
	}

	#[test]
	fn test_compile_subst_flag_i_lowercase() {
		let (lines, mut chars) = make_providers("i");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert!(subst.ignore_case);
	}

	#[test]
	fn test_compile_subst_flag_uppercase_m() {
		let (lines, mut chars) = make_providers("M");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert!(subst.multiline);
	}

	#[test]
	fn test_compile_subst_flag_m_lowercase() {
		let (lines, mut chars) = make_providers("m");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert!(subst.multiline);
	}

	#[test]
	fn test_compile_subst_flag_number() {
		let (lines, mut chars) = make_providers("3");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert_eq!(subst.occurrence, 3);
	}

	#[test]
	fn test_compile_subst_flag_g_and_number_should_fail() {
		let (lines, mut chars) = make_providers("g3");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap_err();
		assert!(
			err.to_string()
				.contains("multiple 'g' or numeric flags in substitute command")
		);
	}

	#[test]
	fn test_compile_subst_flag_number_and_g_should_fail() {
		let (lines, mut chars) = make_providers("2g");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap_err();
		assert!(
			err.to_string()
				.contains("multiple 'g' or numeric flags in substitute command")
		);
	}

	#[test]
	fn test_compile_subst_flag_w_missing_filename() {
		let (lines, mut chars) = make_providers("w ");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap_err();
		assert!(err.to_string().contains("missing file path"));
	}

	#[test]
	fn test_compile_subst_flag_w_with_filename() {
		let tmp_dir = tempfile::tempdir().expect("failed to create tmp folder");
		let out = tmp_dir.path().join("out.txt");
		let (lines, mut chars) = make_providers(&format!("w {}", out.display()));
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert_eq!(subst.write_file.as_ref().map(|w| w.borrow().path.clone()), Some(out));
	}

	#[test]
	fn test_compile_subst_flag_w_rejected_under_sandbox() {
		let (lines, mut chars) = make_providers("w out.txt");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, true, &ShellPaths::default()).unwrap_err();
		assert!(err.to_string().contains(ERR_SANDBOX));
	}

	#[test]
	fn test_compile_subst_flag_e() {
		let (lines, mut chars) = make_providers("e");
		let mut subst = Substitution::default();

		compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap();
		assert!(subst.execute);
	}

	#[test]
	fn test_compile_subst_flag_e_rejected_under_posix() {
		let (lines, mut chars) = make_providers("e");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, true, false, &ShellPaths::default()).unwrap_err();
		assert!(
			err.to_string()
				.contains("not allowed with --posix or --sandbox")
		);
	}

	#[test]
	fn test_compile_subst_flag_e_rejected_under_sandbox() {
		let (lines, mut chars) = make_providers("e");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, true, &ShellPaths::default()).unwrap_err();
		assert!(
			err.to_string()
				.contains("not allowed with --posix or --sandbox")
		);
	}

	#[test]
	fn test_compile_subst_flag_invalid_flag() {
		let (lines, mut chars) = make_providers("z");
		let mut subst = Substitution::default();

		let err = compile_subst_flags(&lines, &mut chars, &mut subst, false, false, &ShellPaths::default()).unwrap_err();
		assert!(err.to_string().contains("invalid substitute flag"));
	}

	// compile_subst_command
	#[test]
	fn test_compile_subst_invalid_delimiter_backslash() {
		let (mut lines, mut chars) = make_providers("s\\foo\\bar\\");
		let mut cmd = Command::default();
		let mut context = ctx();

		let err = compile_subst_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert!(
			err.to_string()
				.contains("substitute pattern cannot be delimited")
		);
	}

	#[test]
	fn test_compile_subst_extra_characters_at_end() {
		let (mut lines, mut chars) = make_providers("s/foo/bar/x");
		let mut cmd = Command::default();
		let mut context = ctx();

		let err = compile_subst_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap_err();
		assert!(err.to_string().contains("invalid substitute flag"));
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
		Rc::new(RefCell::new(Command { code, ..Default::default() }))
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
		Rc::new(RefCell::new(Command { data, ..Default::default() }))
	}

	#[test]
	fn test_single_label() {
		let cmd = command_with_data(CommandData::Label(Some("start".to_string())));
		cmd.borrow_mut().code = ':';
		let mut context = ProcessingContext::default();

		populate_label_map(Some(cmd.clone()), &mut context).unwrap();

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

		populate_label_map(Some(block), &mut context).unwrap();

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
		populate_label_map(head, &mut context).unwrap();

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
		populate_label_map(head, &mut context).unwrap();

		assert_eq!(context.label_to_command_map.len(), 0);
	}

	#[test]
	fn test_label_none_is_ignored() {
		let cmd = command_with_data(CommandData::Label(None));
		let mut context = ProcessingContext::default();

		populate_label_map(Some(cmd), &mut context).unwrap();

		// The map should remain empty since the label is None
		assert_eq!(context.label_to_command_map.len(), 0);
	}

	#[test]
	fn test_duplicate_label_gives_error() {
		let a1 = command_with_data(CommandData::Label(Some("dup".to_string())));
		a1.borrow_mut().code = ':';

		let a2 = command_with_data(CommandData::Label(Some("dup".to_string())));
		a2.borrow_mut().code = ':';

		let head = link_commands(vec![a1, a2]);
		let mut context = ProcessingContext::default();

		let result = populate_label_map(head, &mut context);

		assert!(result.is_err());
		let err = result.unwrap_err().to_string();
		assert!(err.contains("duplicate label `dup'"));
	}

	// populate_range_commands
	fn command_with_range(
		code: char,
		start: usize,
		end: usize,
		data: CommandData,
	) -> Rc<RefCell<Command>> {
		Rc::new(RefCell::new(Command {
			code,
			addr1: Some(Address::Line(start)),
			addr2: Some(Address::Line(end)),
			data,
			..Default::default()
		}))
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
		let cmd0 = Rc::new(RefCell::new(Command {
			code: 'p',
			data: CommandData::None,
			..Default::default()
		}));

		populate_range_commands(Some(cmd0), &mut context);
		assert!(context.range_commands.is_empty());

		// One-address command
		let cmd1 = Rc::new(RefCell::new(Command {
			code: 'p',
			addr1: Some(Address::Line(3)),
			data: CommandData::None,
			..Default::default()
		}));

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

		populate_label_map(head.clone(), &mut context).unwrap();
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
		assert!(err.contains("undefined label `nope'"));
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
		populate_label_map(Some(label.clone()), &mut context).unwrap();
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
				assert_eq!(&**text, b"line1\n");
			},
			_ => panic!("Expected CommandData::Text"),
		}
	}

	#[test]
	fn test_compile_text_command_posix_spaces_single_line() {
		let mut chars = make_char_provider("a \\ ");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext { posix: true, ..Default::default() };

		compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context).unwrap();
		match &cmd.data {
			CommandData::Text(text) => {
				assert_eq!(&**text, b"line1\n");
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
				assert_eq!(&**text, b"there\n");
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
				assert_eq!(&**text, b"there\n");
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
		assert!(err.contains("expects \\ followed by text"));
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
				assert_eq!(&**text, b"");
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
				assert_eq!(&**text, b"tom\n");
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
				assert_eq!(&**text, b">helll\x08o\nto\nall\x07\n");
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
				assert_eq!(&**text, b"line1\nline2\n");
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
		assert!(err.contains("expects \\ followed by text"));
	}

	#[test]
	fn test_compile_text_command_posix_with_trailing_chars() {
		let mut chars = make_char_provider("a \\ foo");
		let mut lines = make_line_provider(&["line1", "line2"]);
		let mut cmd = Command::default();
		let mut context = ProcessingContext { posix: true, ..Default::default() };

		let result = compile_text_command(&mut lines, &mut chars, &mut cmd, &mut context);
		assert!(result.is_err());
		let err = result.unwrap_err().to_string();
		assert!(err.contains("extra characters after \\"));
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
		assert!(err.to_string().contains("missing file path"));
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
	fast_regex::{TOP_BYTE_MARKERS, byte_marker},
	script_char_provider::ScriptCharProvider,
	script_line_provider::ScriptLineProvider,
};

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

	let char_string: String = valid_chars.into_iter().collect();
	match u32::from_str_radix(&char_string, radix)
		.ok()
		.and_then(char::from_u32)
	{
		Some(decoded) => Some(decoded),
		None => panic!("Unable to decode numeric character escape."),
	}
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

/// Parse a numeric escape (`\dNNN`, `\oNNN` or `\xHH`) that names a byte from
/// 0x80 up, which GNU sed writes as that byte, not as the character of the
/// same code. At entry line.current() must have advanced after the `\\`.
/// Advance line past the escape if it is one, else leave it where it was.
pub fn parse_byte_escape(line: &mut ScriptCharProvider) -> Option<u8> {
	if line.eol() {
		return None;
	}
	let at = line.get_pos();
	let (is_digit, ndigits, radix): (fn(char) -> bool, usize, u32) = match line.current() {
		'd' => (|c| c.is_ascii_digit(), 3, 10),
		'o' => (is_ascii_octal_digit, 3, 8),
		'x' => (|c| c.is_ascii_hexdigit(), 2, 16),
		_ => return None,
	};
	line.advance();
	let byte = parse_numeric_escape(line, is_digit, ndigits, radix)
		.and_then(|decoded| u8::try_from(u32::from(decoded)).ok())
		.filter(|byte| *byte >= 0x80);
	if byte.is_none() {
		line.set_position(at);
	}
	byte
}

/// Append to a pattern the bytes numeric escapes name: where they are UTF-8
/// the characters they encode, and each other byte as its marker in the top
/// block (see [`byte_marker`]), which the engines read as that byte; `markers`
/// notes where each marker starts, for [`place_byte_markers`].
fn push_pattern_bytes(pattern: &mut String, bytes: &[u8], markers: &mut Vec<usize>) {
	for chunk in bytes.utf8_chunks() {
		pattern.push_str(chunk.valid());
		for &byte in chunk.invalid() {
			markers.push(pattern.len());
			pattern.push(byte_marker(TOP_BYTE_MARKERS, byte));
		}
	}
}

/// Moves the byte markers [`push_pattern_bytes`] wrote at `markers` in
/// `pattern` to the first block of 128 private-use characters, from the top
/// of planes 15 and 16 down, that no other character of `pattern` falls in,
/// as grep picks its stand-ins: a character the script writes in the top
/// block is then that character, not a byte. Returns the block's first
/// character, or `None` where the pattern names no byte that is not UTF-8.
/// Where the pattern holds a character of every block, the markers stay in
/// the top one.
fn place_byte_markers(pattern: &mut String, markers: &[usize]) -> Option<u32> {
	if markers.is_empty() {
		return None;
	}
	let held = |base: u32| {
		let mut next = markers.iter().peekable();
		pattern.char_indices().any(|(at, c)| {
			next.next_if_eq(&&at).is_none() && (base..base + 0x80).contains(&u32::from(c))
		})
	};
	let base = (0..0x400)
		.map(|block| TOP_BYTE_MARKERS - 0x80 * block)
		.find(|&base| !held(base))
		.unwrap_or(TOP_BYTE_MARKERS);
	if base != TOP_BYTE_MARKERS {
		for &at in markers {
			let marker = pattern[at..].chars().next().expect("a marker starts here");
			let moved = char::from_u32(u32::from(marker) - TOP_BYTE_MARKERS + base).expect("a scalar value");
			pattern.replace_range(at..at + marker.len_utf8(), moved.encode_utf8(&mut [0; 4]));
		}
	}
	Some(base)
}

/// Parse a POSIX RE character class returning it as a string.
/// This functionality is needed to avoid terminating delimited
/// sequences when a delimiter appears within a character class.
/// While at it, handle escaped characters for the sake of consistency.
/// An ERE (`regex_mode`) goes to the engine as it is, a BRE through
/// [`crate::bre::bre_to_ere`]. A `[` that opens no `[:`, `[.` or `[=` is a
/// member, and the character after it is read as any other member is, as GNU
/// sed reads it: in `[x[\t]` the `\t` is a TAB, and in `[x[]` the `]` closes
/// the bracket expression.
fn parse_character_class(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	regex_mode: RegexMode,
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

				let mut inner = String::new();
				let mut terminated = false;

				while !line.eol() {
					let c = line.current();
					if c == marker {
						line.advance();
						if !line.eol() && line.current() == ']' {
							line.advance();
							result.push_str(&inner);
							result.push(marker);
							result.push(']');
							terminated = true;
							break;
						}
						// False alarm, just part of the inner name
						inner.push(marker);
					} else {
						inner.push(c);
						line.advance();
					}
				}

				if !terminated {
					return compilation_error(
						lines,
						line,
						"Unterminated POSIX character class, equivalence or collating symbol",
					);
				}

				continue;
			}
			// Not a POSIX construct: the `[` alone is a member, and the next
			// character is read as any other.
			result.push('[');
			continue;
		}

		if ch == '\\' {
			// Handle escape sequence
			line.advance();
			if line.eol() {
				break;
			}
			// `\u` and `\U` name no character in a bracket either: the
			// backslash and the letter are members, as GNU sed reads them.
			// The engine reads `\u` and `\U` in a list as escapes, so in an
			// ERE the backslash is written escaped.
			let letter = matches!(line.current(), 'u' | 'U');
			let decoded = if letter { None } else { parse_char_escape(line) };
			if let Some(decoded) = decoded {
				result.push(decoded);
			} else {
				if letter && matches!(regex_mode, RegexMode::Extended) {
					result.push('\\');
				}
				result.push('\\');
				result.push(line.current());
				line.advance();
			}
		} else {
			result.push(ch);
			line.advance();
		}
	}

	compilation_error(lines, line, "Unterminated bracket expression")
}

/// Scan and return the opening delimiter of a delimited string
/// Advances the line past the opening delimiter
fn scan_delimiter(lines: &ScriptLineProvider, line: &mut ScriptCharProvider) -> SedResult<char> {
	// Sanity check
	if line.eol() {
		return compilation_error(lines, line, "unexpected end of line".to_string());
	}

	let delimiter = line.current();
	if delimiter == '\\' {
		return compilation_error(lines, line, "\\ cannot be used as a string delimiter");
	}
	line.advance(); // skip the opening delimiter
	Ok(delimiter)
}

/// What [`parse_regex`] writes first for each `\u` in a regex outside a
/// bracket, before it knows which characters the pattern holds (see
/// [`RegexSource::escaped_u`]): a noncharacter, which a script rarely holds.
const ESCAPED_U: char = '\u{FDD0}';

/// A delimited regular expression as parsed from the script.
#[derive(Debug)]
pub struct RegexSource {
	/// The pattern, with sed's character escapes decoded.
	pub pattern:      String,
	/// An invalid interval; GNU reports it only once the whole command is
	/// read.
	pub error:        Option<&'static str>,
	/// The bytes of `pattern` before `error`, where an earlier error of the
	/// pattern would come first (see `compiler::regex_error`).
	pub error_at:     usize,
	/// The character `pattern` holds for each `\u` outside a bracket, one it
	/// holds nowhere else, or `None` where it holds no such `\u`. GNU sed
	/// reads it as the letter `u`, and under `I` as matching nothing
	/// (measured: `sed 's/\u0061/X/I'` leaves `u0061` and `U0061`, and
	/// `s/x\u*/Y/I` makes `xu` `Yu`). The flags come after the pattern, so
	/// the compiler writes it once it knows them.
	pub escaped_u:    Option<char>,
	/// The first of the 128 characters that stand in `pattern` for the bytes
	/// 0x80 to 0xFF its numeric escapes name, where it names one that is not
	/// UTF-8 (see [`place_byte_markers`]).
	pub byte_markers: Option<u32>,
}

/// Writes each `\u` of `pattern`, the [`ESCAPED_U`] at each of the byte
/// offsets `at`, as a character the pattern holds nowhere else, and returns
/// that character, or `None` where `at` is empty; `error_at`, an offset into
/// `pattern`, moves with the text before it. The noncharacters U+FDD0 to
/// U+FDEF come first, then each character outside ASCII, so that each
/// character the script holds is that character (measured: GNU sed's
/// `s/<U+10FF75>/X/` changes it). A pattern that holds every one of them
/// keeps [`ESCAPED_U`].
fn mark_escaped_u(pattern: &mut String, at: &[usize], error_at: &mut usize) -> Option<char> {
	if at.is_empty() {
		return None;
	}
	let mut held: Vec<char> =
		pattern.char_indices().filter(|(i, _)| at.binary_search(i).is_err()).map(|(_, c)| c).collect();
	held.sort_unstable();
	held.dedup();
	let marker = (0xFDD0..=0xFDEF)
		.chain(0x80..=0x10_FFFF)
		.filter_map(char::from_u32)
		.find(|c| held.binary_search(c).is_err())
		.unwrap_or(ESCAPED_U);
	if marker != ESCAPED_U {
		let before = at.partition_point(|&i| i < *error_at);
		*error_at = *error_at - before * ESCAPED_U.len_utf8() + before * marker.len_utf8();
		*pattern = pattern
			.char_indices()
			.map(|(i, c)| if at.binary_search(&i).is_ok() { marker } else { c })
			.collect();
	}
	Some(marker)
}

/// Parse the regular expression delimited by the current line
/// character and return it.
/// On return, the line is on the closing delimiter.
/// In Basic mode, quantifiers like {m,n} must be escaped (\{m,n\}).
/// In Extended mode, quantifiers like {m,n} don't require escaping.
pub fn parse_regex(
	lines: &ScriptLineProvider,
	line: &mut ScriptCharProvider,
	regex_mode: RegexMode,
) -> SedResult<RegexSource> {
	let delimiter = scan_delimiter(lines, line)?;
	let mut result = String::new();
	let mut error = None;
	let mut error_at = 0;
	// Where `result` holds an `ESCAPED_U` for a `\u`.
	let mut escaped_u_at = Vec::new();
	let mut markers = Vec::new();
	while !line.eol() {
		match line.current() {
			'[' if delimiter != '[' => {
				let cc = parse_character_class(lines, line, regex_mode)?;
				result.push_str(&cc);
				continue;
			},
			'\\' => {
				line.advance();
				if line.eol() {
					return compilation_error(lines, line, "unterminated regular expression");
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
							if error.is_none() {
								(error, error_at) = (Some(msg), result.len());
							}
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
				if let Some(byte) = parse_byte_escape(line) {
					// A run of byte escapes is read whole, so that one that is
					// UTF-8 is the character it encodes (`\xc3\xa9` is `é`).
					let mut bytes = vec![byte];
					loop {
						let at = line.get_pos();
						if line.eol() || line.current() != '\\' {
							break;
						}
						line.advance();
						let Some(byte) = parse_byte_escape(line) else {
							line.set_position(at);
							break;
						};
						bytes.push(byte);
					}
					push_pattern_bytes(&mut result, &bytes, &mut markers);
					continue;
				}
				// GNU sed reads `\u` and `\U` in a regex as the letters: they
				// convert case in a replacement, and name no character here.
				// `\U` is its letter; `\u` is `ESCAPED_U`, as under `I` it
				// matches nothing, and `build_regex` writes it once it knows
				// the flags.
				if matches!(line.current(), 'u' | 'U') {
					if line.current() == 'u' {
						escaped_u_at.push(result.len());
						result.push(ESCAPED_U);
					} else {
						result.push('U');
					}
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
			'{' if delimiter != '{' && matches!(regex_mode, RegexMode::Extended) => {
				match validate_quantifier_structure(line, delimiter, RegexMode::Extended)
					.and_then(|()| validate_quantifier_numbers(line))
				{
					Ok(quantifier) => {
						result.push('{');
						result.push_str(&quantifier);
					},
					Err(msg) => {
						if error.is_none() {
							(error, error_at) = (Some(msg), result.len());
						}
					},
				}
				continue;
			},
			'}' if delimiter != '}' => {
				result.push('}');
				line.advance();
				continue;
			},

			c if c == delimiter => {
				// Moving byte markers preserves their width. Mark `\u` second
				// because it can change the offsets in `markers`.
				let byte_markers = place_byte_markers(&mut result, &markers);
				let escaped_u = mark_escaped_u(&mut result, &escaped_u_at, &mut error_at);
				return Ok(RegexSource { pattern: result, error, error_at, escaped_u, byte_markers });
			},
			// A byte of the script that is not UTF-8 matches that byte, as a
			// numeric escape's does.
			c => match lines.raw_bytes_at(line) {
				Some(bytes) => push_pattern_bytes(&mut result, bytes, &mut markers),
				None => result.push(c),
			},
		}
		line.advance();
	}
	compilation_error(lines, line, "unterminated regular expression")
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

/// GNU sed's error for a `y` string with no closing delimiter.
const ERR_UNTERMINATED_Y: &str = "unterminated `y' command";

/// Parse the string of a `y` command, delimited by the current line
/// character, as GNU sed reads it, into bytes: after a backslash the
/// delimiter, a backslash and a newline are themselves, `\a`, `\f`, `\n`,
/// `\r`, `\t` and `\v` are control characters, `\cX` is the control
/// character of X, `\dNNN`, `\oNNN` and `\xHH` are bytes, and any other
/// character is itself. On return the line is on the closing delimiter.
pub fn parse_transliteration(
	lines: &mut ScriptLineProvider,
	line: &mut ScriptCharProvider,
) -> SedResult<Vec<u8>> {
	let delimiter = scan_delimiter(lines, line)?;
	let mut result = Vec::new();
	// GNU reads the escapes once the string is read, so an error in one is
	// placed at its end.
	let mut error = None;
	loop {
		if line.eol() {
			return compilation_error(lines, line, ERR_UNTERMINATED_Y);
		}
		// A backslash delimiter ends the string wherever it appears (GNU).
		let c = line.current();
		if c == delimiter {
			return match error {
				Some(message) => compilation_error(lines, line, message),
				None => Ok(result),
			};
		}
		// A byte of the script that is not UTF-8 is itself.
		if let Some(bytes) = lines.raw_bytes_at(line) {
			result.extend_from_slice(bytes);
			line.advance();
			continue;
		}
		line.advance();
		if c != '\\' {
			push_char(&mut result, c);
			continue;
		}
		if line.eol() {
			// A backslash at the end of a line escapes its newline.
			let Some(next) = lines.next_line()? else {
				return compilation_error(lines, line, ERR_UNTERMINATED_Y);
			};
			*line = ScriptCharProvider::new(&next);
			result.push(b'\n');
			continue;
		}
		let escaped = line.current();
		line.advance();
		// An escaped delimiter is the delimiter, even one that is an escape
		// letter: `yn\nnxn` maps `n`, as GNU sed reads it.
		if escaped == delimiter {
			push_char(&mut result, escaped);
			continue;
		}
		match escaped {
			'a' => result.push(0x07),
			'f' => result.push(0x0c),
			'n' => result.push(b'\n'),
			'r' => result.push(b'\r'),
			't' => result.push(b'\t'),
			'v' => result.push(0x0b),
			'd' => push_number(&mut result, line, 10, 3, b'd'),
			'o' => push_number(&mut result, line, 8, 3, b'o'),
			'x' => push_number(&mut result, line, 16, 2, b'x'),
			'c' => {
				// `\c` takes the next character, a backslash or the delimiter
				// escaped; before the delimiter itself it is nothing.
				if line.eol() || line.current() == delimiter {
					continue;
				}
				let mut target = line.current();
				line.advance();
				if target == '\\' {
					if line.eol() || !(line.current() == '\\' || line.current() == delimiter) {
						error.get_or_insert(r"recursive escaping after \c not allowed");
						continue;
					}
					target = line.current();
					line.advance();
				}
				let mut bytes = [0; 4];
				let bytes = target.encode_utf8(&mut bytes).as_bytes();
				result.push(bytes[0].to_ascii_uppercase() ^ 0x40);
				result.extend_from_slice(&bytes[1..]);
			},
			c => push_char(&mut result, c),
		}
	}
}

fn push_char(result: &mut Vec<u8>, c: char) {
	result.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
}

/// Pushes the byte of the number of at most `digits` digits in `radix` after
/// an escape's `letter`, or the letter where no digit follows: GNU sed keeps
/// the number's low byte (`\d300` is `,`).
fn push_number(
	result: &mut Vec<u8>,
	line: &mut ScriptCharProvider,
	radix: u32,
	digits: usize,
	letter: u8,
) {
	let (mut value, mut read) = (0u32, 0);
	while read < digits
		&& !line.eol()
		&& let Some(digit) = line.current().to_digit(radix)
	{
		value = value * radix + digit;
		read += 1;
		line.advance();
	}
	result.push(if read == 0 { letter } else { value as u8 });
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
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[qr]");
	}

	#[test]
	fn test_negated_class() {
		let mut line = char_provider_from("[^abc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[^abc]");
	}

	#[test]
	fn test_leading_close_bracket() {
		let mut line = char_provider_from("[]abc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[]abc]");
	}

	#[test]
	fn test_leading_negated_close_bracket() {
		let mut line = char_provider_from("[^]abc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[^]abc]");
	}

	#[test]
	fn test_escaped_character_begin() {
		let mut line = char_provider_from("[\\nabc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[\nabc]");
	}

	#[test]
	fn test_escaped_character_middle() {
		let mut line = char_provider_from("[a\\nbc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[a\nbc]");
	}

	#[test]
	fn test_escaped_character_end() {
		let mut line = char_provider_from("[abc\\n]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[abc\n]");
	}

	#[test]
	fn test_escaped_delimiter() {
		let mut line = char_provider_from("[a\\]bc]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[a\\]bc]");
	}

	#[test]
	fn test_posix_class() {
		let mut line = char_provider_from("[[:digit:]]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[[:digit:]]");
	}

	#[test]
	fn test_equivalence_class() {
		let mut line = char_provider_from("[[=a=]]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[[=a=]]");
	}

	#[test]
	fn test_collating_symbol() {
		let mut line = char_provider_from("[[.ch.]]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[[.ch.]]");
	}

	#[test]
	fn test_unterminated_class_error() {
		let mut line = char_provider_from("[abc"); // missing closing ]
		let lines = test_lines();
		let err = parse_character_class(&lines, &mut line, RegexMode::Basic);
		assert!(err.is_err());
	}

	#[test]
	fn test_unterminated_posix_class_error() {
		let mut line = char_provider_from("[[:digit:]");
		let lines = test_lines();
		let err = parse_character_class(&lines, &mut line, RegexMode::Basic);
		assert!(err.is_err());
	}

	#[test]
	fn test_unterminated_escape_error() {
		let mut line = char_provider_from("[abc\\"); // missing closing ]
		let lines = test_lines();
		let err = parse_character_class(&lines, &mut line, RegexMode::Basic);
		assert!(err.is_err());
	}

	#[test]
	fn test_malformed_posix_like_pattern_treated_as_literal() {
		let mut line = char_provider_from("[[x]yz]");
		let lines = test_lines();
		let result = parse_character_class(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(result, "[[x]");
	}

	// parse_regex
	#[test]
	fn test_simple_regex() {
		let (lines, mut line) = make_providers("/abc/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "abc");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_escaped_delimiter() {
		let (lines, mut line) = make_providers("/ab\\/c/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "ab/c");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_capture() {
		let (lines, mut line) = make_providers(r"/\(.\)/c/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, r"\(.\)");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_escape_sequence() {
		let (lines, mut line) = make_providers("/ab\\n/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "ab\n");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_basic_regex_quantifier() {
		let (lines, mut line) = make_providers("/a\\{2,3\\}/p");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "a\\{2,3\\}");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_basic_regex_with_unmatched_brace_quantifier() {
		// GNU reports an interval's error once the whole command is read.
		let (lines, mut line) = make_providers("/a\\{2,3/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap().error.unwrap();
		assert!(err.contains("Unmatched \\{"));
	}

	#[test]
	fn test_basic_regex_with_invalid_content() {
		let (lines, mut line) = make_providers("/a\\{2d,3\\}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap().error.unwrap();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_quantifier() {
		let (lines, mut line) = make_providers("/a{2,3}/p");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Extended).unwrap();
		assert_eq!(parsed.pattern, "a{2,3}");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_extended_regex_with_unmatched_brace_quantifier() {
		let (lines, mut line) = make_providers("/a{2,3/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended).unwrap().error.unwrap();
		assert!(err.contains("Unmatched \\{"));
	}

	#[test]
	fn test_extended_regex_with_empty_quantifier() {
		let (lines, mut line) = make_providers("/a{}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended).unwrap().error.unwrap();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_whitespace_quantifier() {
		let (lines, mut line) = make_providers("/a{}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended).unwrap().error.unwrap();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_invalid_m() {
		let (lines, mut line) = make_providers("/a{2d,3}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended).unwrap().error.unwrap();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_invalid_n() {
		let (lines, mut line) = make_providers("/a{2,-3}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended).unwrap().error.unwrap();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_extended_regex_with_m_gt_n() {
		let (lines, mut line) = make_providers("/a{3,2}/p");
		let err = parse_regex(&lines, &mut line, RegexMode::Extended).unwrap().error.unwrap();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn errors_on_unterminated_regex() {
		let (lines, mut line) = make_providers("/unterminated");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap_err();
		assert!(err.to_string().contains("unterminated regular expression"));
	}

	#[test]
	fn errors_on_esc_at_re_eol() {
		let (lines, mut line) = make_providers("/foo\\");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap_err();
		assert!(err.to_string().contains("unterminated regular expression"));
	}

	#[test]
	fn errors_on_backslash_delimiter() {
		let (lines, mut line) = make_providers("\\bad");
		let err = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap_err();
		assert!(
			err.to_string()
				.contains("\\ cannot be used as a string delimiter")
		);
	}

	#[test]
	fn test_regex_with_character_class() {
		let (lines, mut line) = make_providers("/[a-z]/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "[a-z]");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_bracket_delimiter() {
		let (lines, mut line) = make_providers("[abc[");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "abc");
		assert_eq!(line.current(), '[');
	}

	#[test]
	fn test_bracket_regex_with_bracket_delimiter() {
		let (lines, mut line) = make_providers("[a\\[0-9]bc[");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "a[0-9]bc");
		assert_eq!(line.current(), '[');
	}

	#[test]
	fn test_regex_with_escaped_bracket_in_character_class() {
		let (lines, mut line) = make_providers("/[a\\]z]/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "[a\\]z]");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_delimiter_inside_character_class() {
		let (lines, mut line) = make_providers("/[a/c]/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
		assert_eq!(parsed.pattern, "[a/c]");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_regex_with_escaped_paren_and_backslash() {
		let (lines, mut line) = make_providers("/\\(\\\\/");
		let parsed = parse_regex(&lines, &mut line, RegexMode::Basic).unwrap();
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
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.contains("Unmatched \\{"));
	}

	#[test]
	fn test_validate_quantifier_structure_bre_with_empty_content() {
		let mut line = ScriptCharProvider::new("{\\}");
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_bre_with_invalid_char() {
		let mut line = ScriptCharProvider::new("{2d,3\\}");
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_bre_with_double_comma() {
		let mut line = ScriptCharProvider::new("{2,3,\\}");
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Basic).unwrap_err();
		assert!(err.contains("Invalid content of \\{\\}"));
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
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.contains("Unmatched \\{"));
	}

	#[test]
	fn test_validate_quantifier_structure_ere_with_empty_content() {
		let mut line = ScriptCharProvider::new("{}");
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_ere_with_invalid_char() {
		let mut line = ScriptCharProvider::new("{2d,3}");
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_structure_ere_with_double_comma() {
		let mut line = ScriptCharProvider::new("{2,3,}");
		let err = validate_quantifier_structure(&mut line, '/', RegexMode::Extended).unwrap_err();
		assert!(err.contains("Invalid content of \\{\\}"));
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
		assert!(err.contains("Regular expression too big"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_n_too_big() {
		let mut line = ScriptCharProvider::new("{2,32768}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.contains("Regular expression too big"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_m_gt_n() {
		let mut line = ScriptCharProvider::new("{3,2}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.contains("Invalid content of \\{\\}"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_leading_comma_n_too_big() {
		// The {,n} form must bound n by RE_DUP_MAX just like {m,n}.
		let mut line = ScriptCharProvider::new("{,32768}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.contains("Regular expression too big"));
	}

	#[test]
	fn test_validate_quantifier_numbers_with_overflowing_m() {
		// A digit run too large for usize is reported as too big, not as
		// invalid content.
		let mut line = ScriptCharProvider::new("{99999999999999999999999}");
		let err = validate_quantifier_numbers(&mut line).unwrap_err();
		assert!(err.contains("Regular expression too big"));
	}

	// parse_transliteration
	#[test]
	fn test_simple_transliteration() {
		let (mut lines, mut line) = make_providers("/abc/");
		let parsed = parse_transliteration(&mut lines, &mut line).unwrap();
		assert_eq!(parsed, b"abc");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_transliteration_with_escaped_delimiter() {
		let (mut lines, mut line) = make_providers("/ab\\/c/");
		let parsed = parse_transliteration(&mut lines, &mut line).unwrap();
		assert_eq!(parsed, b"ab/c");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_transliteration_with_escaped_backslash() {
		let (mut lines, mut line) = make_providers("/ab\\\\c/");
		let parsed = parse_transliteration(&mut lines, &mut line).unwrap();
		assert_eq!(parsed, b"ab\\c");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn test_transliteration_with_escape_sequence() {
		let (mut lines, mut line) = make_providers("/ab\\n/");
		let parsed = parse_transliteration(&mut lines, &mut line).unwrap();
		assert_eq!(parsed, b"ab\n");
		assert_eq!(line.current(), '/');
	}

	#[test]
	fn errors_on_unterminated_transliteration() {
		let (mut lines, mut line) = make_providers("/unterminated");
		let err = parse_transliteration(&mut lines, &mut line).unwrap_err();
		assert!(err.to_string().contains(ERR_UNTERMINATED_Y));
	}

	#[test]
	fn errors_on_esc_at_tr_eol() {
		let (mut lines, mut line) = make_providers("/foo\\");
		let err = parse_transliteration(&mut lines, &mut line).unwrap_err();
		assert!(err.to_string().contains(ERR_UNTERMINATED_Y));
	}
}
}
pub mod error_handling {
// Parse delimited character sequences
//
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Diomidis Spinellis

use std::{fmt, io, rc::Rc};

use crate::host::strip_errno;
use crate::sed::{
	command::ProcessingContext, script_char_provider::ScriptCharProvider,
	script_line_provider::ScriptLineProvider,
};

/// Error reported while compiling or executing a sed program.
#[derive(Debug)]
pub struct SedError {
	code:    i32,
	/// The message as GNU writes it: a script file's name is its bytes.
	message: Vec<u8>,
}

impl SedError {
	/// Creates an error carrying sed's observable exit status.
	pub fn new(code: i32, message: impl ToString) -> Self {
		Self { code, message: message.to_string().into_bytes() }
	}

	/// An error GNU places in the script: `place` (`-e expression #1, char
	/// 3` or `file F line 2`), then `message`.
	pub fn placed(code: i32, place: &[u8], message: impl fmt::Display) -> Self {
		let mut bytes = place.to_vec();
		bytes.extend_from_slice(format!(": {message}").as_bytes());
		Self { code, message: bytes }
	}

	/// A file that failed as GNU sed reports it, `couldn't write 4 items to
	/// stdout: No space left on device`, with its exit status, 4.
	pub fn failed(what: impl fmt::Display, error: &io::Error) -> Self {
		Self::new(4, format!("{what}: {}", strip_errno(error)))
	}

	/// Returns the exit status associated with this failure.
	pub const fn code(&self) -> i32 {
		self.code
	}

	/// The message as GNU writes it.
	pub fn bytes(&self) -> &[u8] {
		&self.message
	}
}

impl fmt::Display for SedError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(&String::from_utf8_lossy(&self.message))
	}
}

impl std::error::Error for SedError {}

impl From<io::Error> for SedError {
	fn from(error: io::Error) -> Self {
		// An output that failed already holds GNU's text and status.
		error.downcast::<Self>().unwrap_or_else(|error| Self::new(2, error))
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

impl From<fancy_regex::Error> for SedError {
	fn from(error: fancy_regex::Error) -> Self {
		Self::new(2, error)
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
		self.map_err(|error| SedError::new(2, format!("{}: {error}", context())))
	}
}

/// Where a script piece came from, as GNU sed names it in its errors.
#[derive(Clone, Debug, PartialEq)]
pub enum ScriptOrigin {
	/// The Nth string expression; the script operand is #1.
	Expression(usize),
	/// A `-f` script file, its name as given on the command line (bytes),
	/// and a line in it.
	File(Rc<[u8]>, usize),
}

impl Default for ScriptOrigin {
	fn default() -> Self {
		Self::Expression(1)
	}
}

impl ScriptOrigin {
	/// GNU's `-e expression #N, char M` or `file F line L` place; `offset` is M.
	pub fn describe(&self, offset: usize) -> Vec<u8> {
		match self {
			Self::Expression(number) => format!("-e expression #{number}, char {offset}").into_bytes(),
			Self::File(name, line) => {
				[b"file ".as_slice(), &name[..], format!(" line {line}").as_bytes()].concat()
			},
		}
	}
}

#[derive(Clone, Debug)]
/// The location in a script where a command is defined.
pub struct ScriptLocation {
	pub input_name: Rc<str>,
	pub line_number: usize,
	pub column_number: usize,
}

impl Default for ScriptLocation {
	fn default() -> Self {
		Self { input_name: Rc::from("<unknown>"), line_number: 1, column_number: 1 }
	}
}

impl ScriptLocation {
	/// Constructs a location from the current script providers.
	pub fn at_position(lines: &ScriptLineProvider, line: &ScriptCharProvider) -> Self {
		Self {
			line_number: lines.get_line_number(),
			column_number: line.get_pos() + 1,
			input_name: Rc::from(lines.get_input_name()),
		}
	}
}

/// Fails with a compile error found after reading the current character, in
/// GNU's format.
pub fn compilation_error<T>(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	msg: impl ToString,
) -> SedResult<T> {
	located_compilation_error(lines, line, true, msg)
}

/// Fails with a compile error found before reading the current character, in
/// GNU's format.
pub fn compilation_error_before<T>(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	msg: impl ToString,
) -> SedResult<T> {
	located_compilation_error(lines, line, false, msg)
}

fn located_compilation_error<T>(
	lines: &ScriptLineProvider,
	line: &ScriptCharProvider,
	consumed: bool,
	msg: impl ToString,
) -> SedResult<T> {
	let place = lines.origin().describe(lines.char_offset(line, consumed));
	Err(SedError::placed(1, &place, msg.to_string()))
}

fn location_error<T>(location: &ScriptLocation, msg: impl ToString, code: i32) -> SedResult<T> {
	Err(SedError::new(
		code,
		format!(
			"{}:{}:{}: error: {}",
			location.input_name, location.line_number, location.column_number, msg.to_string()
		),
	))
}

/// Fails with a semantic error at the command location.
pub fn semantic_error<T>(location: &ScriptLocation, msg: impl ToString) -> SedResult<T> {
	location_error(location, msg, 1)
}

/// Fails with a runtime error at the command location.
pub fn runtime_error<T>(location: &ScriptLocation, msg: impl ToString) -> SedResult<T> {
	location_error(location, msg, 2)
}

/// Fails with a runtime error including command and input locations.
pub fn input_runtime_error<T>(
	location: &ScriptLocation,
	context: &ProcessingContext,
	msg: impl ToString,
) -> SedResult<T> {
	Err(SedError::new(
		2,
		format!(
			"{}:{}:{}: {}:{} error: {}",
			location.input_name,
			location.line_number,
			location.column_number,
			context.input_name,
			context.line_number,
			msg.to_string()
		),
	))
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
use pi_vfs::BlockingFs;
use crate::{host::Host, sed::error_handling::SedError};

// Define two cursors for iterating over lines:
// - SliceLineCursor over a file read whole into memory,
// - ReadLineCursor based on BufReader.

/// Cursor for zero-copy iteration over an in-memory file snapshot.
#[cfg(unix)]
pub struct SliceLineCursor<'a> {
	data:      &'a [u8], // Snapshot data
	pos:       usize,    // Position within the data
	separator: u8,       // The byte that ends a record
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
		let (content_end, end) = match memchr(self.separator, &self.data[start..]) {
			// The full span holds the separator.
			Some(pos) => (start + pos, start + pos + 1),
			None => (self.data.len(), self.data.len()),
		};

		self.pos = end;
		let full_span = &self.data[start..end];
		let content = &self.data[start..content_end];

		Ok(Some(NextSliceLine { content, full_span }))
	}

	/// Return true if the previously returned line was the last one.
	fn last_line(&mut self) -> io::Result<bool> {
		Ok(self.pos >= self.data.len())
	}
}

/// Buffered line reader from any BufRead input.
pub struct ReadLineCursor {
	reader:    Box<dyn BufRead>,
	separator: u8, // The byte that ends a record
}

impl ReadLineCursor {
	/// Construct from anything that implements `Read`.
	fn new<R: Read + 'static>(r: R, separator: u8) -> Self {
		let buf = BufReader::new(r);
		Self { reader: Box::new(buf), separator }
	}


	/// If a line is available, return it and whether its separator ended it.
	fn get_line(&mut self) -> io::Result<Option<(Vec<u8>, bool)>> {
		let mut line = Vec::new();
		// read_until *includes* the separator if present
		let bytes_read = self.reader.read_until(self.separator, &mut line)?;
		if bytes_read == 0 {
			return Ok(None);
		}
		let has_newline = line.last() == Some(&self.separator);
		if has_newline {
			line.pop();
		}
		Ok(Some((line, has_newline)))
	}

	/// Return true if the previously returned line was the last one.
	fn last_line(&mut self) -> io::Result<bool> {
		// FIXME(rust-lang#86423): Replace with BufRead::has_data_left()
		// when/if method becomes stable.
		Ok(self.reader.fill_buf()?.is_empty())
	}
}

/// A chunk of data that is input and can be output, often very efficiently
#[derive(Debug, PartialEq, Eq)]
pub struct IOChunk<'a> {
	utf8_verified: Cell<bool>, // True if the contents are valid UTF-8
	content:       IOChunkContent<'a>,
}

impl<'a> IOChunk<'a> {
	/// Construct an IOChunk from the given content
	fn from_content(content: IOChunkContent<'a>) -> Self {
		Self { utf8_verified: Cell::new(false), content }
	}

	/// Clear the object's contents, converting it into Owned if needed.
	pub fn clear(&mut self) {
		self.utf8_verified.set(true);
		match &mut self.content {
			IOChunkContent::Owned { content, has_newline, .. } => {
				content.clear();
				*has_newline = false;
			},
			_ => {
				self.content = IOChunkContent::new_owned(String::new(), false);
			},
		}
	}

	/// Return true if the content is empty.
	pub fn is_empty(&self) -> bool {
		self.content.len() == 0
	}

	/// Return true if the content ends with a newline (the record separator,
	/// a NUL under -z).
	pub fn is_newline_terminated(&self) -> bool {
		match &self.content {
			IOChunkContent::Owned { has_newline, .. } | IOChunkContent::Bytes { has_newline, .. } => {
				*has_newline
			},
			// The full span holds the separator that ended the line.
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, full_span } => full_span.len() > content.len(),
		}
	}

	#[cfg(test)]
	/// Create an Owned newline-terminated IOChunk from a string.
	pub fn new_from_str(s: &str) -> Self {
		IOChunk {
			content:       IOChunkContent::new_owned(s.to_string(), true),
			utf8_verified: Cell::new(false),
		}
	}

	/// Set the object's contents to the specified string.
	/// Convert it into Owned if needed.
	pub fn set_to_string(&mut self, new_content: String, add_newline: bool) {
		self.utf8_verified.set(true);
		match &mut self.content {
			IOChunkContent::Owned { content, has_newline, .. } => {
				*content = new_content;
				*has_newline = add_newline;
			},
			_ => {
				self.content = IOChunkContent::new_owned(new_content, add_newline);
			},
		}
	}

	/// Set the object's contents to the specified bytes, which need not be
	/// UTF-8: a substitution can part a character (`s/x*/-/g` on `é`).
	/// Convert it into Owned if they are UTF-8.
	pub fn set_bytes(&mut self, new_content: Vec<u8>, add_newline: bool) {
		match String::from_utf8(new_content) {
			Ok(text) => self.set_to_string(text, add_newline),
			Err(e) => {
				self.utf8_verified.set(false);
				self.content =
					IOChunkContent::Bytes { content: e.into_bytes(), has_newline: add_newline };
			},
		}
	}

	/// Return the content as a str.
	pub fn as_str(&self) -> Result<&str, SedError> {
		match &self.content {
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, .. } => {
				if self.utf8_verified.get() {
					// Use cached result
					Ok(unsafe { self.content.as_str_unchecked() })
				} else {
					let result = str::from_utf8(content);
					self.utf8_verified.set(true);
					result.map_err(|e| SedError::new(2, e.to_string()))
				}
			},
			IOChunkContent::Owned { content, .. } => Ok(content),
			IOChunkContent::Bytes { content, .. } => {
				str::from_utf8(content).map_err(|e| SedError::new(2, e.to_string()))
			},
		}
	}

	/// Return the raw byte content (always safe).
	pub fn as_bytes(&self) -> &[u8] {
		match &self.content {
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, .. } => content,
			IOChunkContent::Owned { content, .. } => content.as_bytes(),
			IOChunkContent::Bytes { content, .. } => content,
		}
	}

	/// Convert content to the Owned variant if it's not already.
	/// Fails if the conversion to UTF-8 fails.
	pub fn ensure_owned(&mut self) -> Result<(), SedError> {
		match &self.content {
			IOChunkContent::Owned { .. } => Ok(()), // already owned
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, full_span, .. } => match std::str::from_utf8(content) {
				Ok(valid_str) => {
					let has_newline = full_span.len() > content.len();
					self.content = IOChunkContent::new_owned(valid_str.to_string(), has_newline);
					self.utf8_verified.set(true);
					Ok(())
				},
				Err(e) => Err(SedError::new(2, e.to_string())),
			},
			IOChunkContent::Bytes { content, has_newline } => match std::str::from_utf8(content) {
				Ok(valid_str) => {
					self.content = IOChunkContent::new_owned(valid_str.to_string(), *has_newline);
					self.utf8_verified.set(true);
					Ok(())
				},
				Err(e) => Err(SedError::new(2, e.to_string())),
			},
		}
	}

	/// Return mutable access to the content and has_newline fields.
	pub fn fields_mut(&mut self) -> Result<(&mut String, &mut bool), SedError> {
		self.ensure_owned()?;

		match &mut self.content {
			IOChunkContent::Owned { content, has_newline, .. } => Ok((content, has_newline)),
			#[allow(unreachable_patterns)]
			_ => unreachable!("ensure_owned should convert to Owned"),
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
		content:   &'a [u8], // Line without newline
		full_span: &'a [u8], // Line including original newline, if any
	},
	Owned {
		content:     String, // Line content without newline
		has_newline: bool,   // True if \n-terminated
		#[cfg(not(unix))]
		_phantom:    PhantomData<&'a ()>, // Silence E0392 warning
	},
	/// Content that is not UTF-8: a substitution parted a character.
	Bytes {
		content:     Vec<u8>, // Line content without newline
		has_newline: bool,    // True if \n-terminated
	},
}

impl IOChunkContent<'_> {
	/// Construct a new Owned chunk.
	pub fn new_owned(content: String, has_newline: bool) -> Self {
		#[cfg(unix)]
		return IOChunkContent::Owned { content, has_newline };

		#[cfg(not(unix))]
		return IOChunkContent::Owned {
			content,
			has_newline,
			// Avoid E0063 missing _phantom initialization errors
			_phantom: std::marker::PhantomData,
		};
	}

	#[cfg(unix)]
	unsafe fn as_str_unchecked(&self) -> &str {
		match self {
			IOChunkContent::SliceInput { content, .. } => unsafe {
				std::str::from_utf8_unchecked(content)
			},
			IOChunkContent::Owned { content, .. } => content,
			IOChunkContent::Bytes { .. } => unreachable!("content that is not UTF-8"),
		}
	}

	/// Return the content's length (in bytes or characters).
	pub fn len(&self) -> usize {
		match self {
			#[cfg(unix)]
			IOChunkContent::SliceInput { content, .. } => content.len(),

			IOChunkContent::Owned { content, .. } => content.len(),
			IOChunkContent::Bytes { content, .. } => content.len(),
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
	#[cfg(not(unix))]
	_Phantom(std::marker::PhantomData<&'a ()>),
}

/// Return a LineReader that uses the ReadInput method fot the specified file.
fn line_reader_read_input(file: impl Read + 'static, separator: u8) -> io::Result<LineReader<'static>> {
	let boxed: Box<dyn Read> = Box::new(file);
	let reader = BufReader::new(boxed);
	Ok(LineReader::ReadInput(ReadLineCursor::new(reader, separator)))
}

/// Return a LineReader that serves all of `file`, read into memory up front.
#[cfg(unix)]
fn line_reader_slice_input(mut file: impl Read, separator: u8) -> io::Result<LineReader<'static>> {
	let mut data = Vec::new();
	file.read_to_end(&mut data)?;
	// SAFETY: the heap buffer of `data` is never mutated or reallocated, and it
	// lives in the same variant as the cursor borrowing it.
	let slice: &'static [u8] = unsafe { std::slice::from_raw_parts(data.as_ptr(), data.len()) };
	Ok(LineReader::SliceInput { _data: data, cursor: SliceLineCursor::new(slice, separator) })
}

impl<'a> LineReader<'a> {
	/// Open the specified file for input of records that end at `separator`.
	// Use "-" to read from the standard input.
	pub fn open_with_host(path: &PathBuf, host: &mut Host, separator: u8) -> io::Result<Self> {
		if path.as_os_str() == "-" {
			// read the context stdin.
			let boxed: Box<dyn Read> = Box::new(host.stdin.file().clone());
			let reader = BufReader::new(boxed);
			return Ok(LineReader::ReadInput(ReadLineCursor::new(reader, separator)));
		}

		// input file operands resolve
		// against the shell working directory.
		let file = host.fs().open(host.resolve(path))?;

		// Regular host files are read whole, never memory-mapped: sed runs in
		// the host process, where truncating a mapped file under it raises
		// SIGBUS and kills the host. Provider files and non-regular host files
		// (pipes, process substitution) stream.
		#[cfg(unix)]
		if file.native().is_some() && file.metadata().is_ok_and(|meta| meta.is_file()) {
			return line_reader_slice_input(file, separator);
		}

		line_reader_read_input(file, separator)
	}

	/// Opens a file directly for unit tests.
	#[cfg(test)]
	pub fn open(path: &PathBuf) -> io::Result<Self> {
		let (mut host, _) = Host::for_test("sed", "", ".");
		Self::open_with_host(path, &mut host, b'\n')
	}

	/// Open the specified file to read as a stream.
	#[cfg(test)]
	pub fn open_stream(path: &PathBuf) -> io::Result<Self> {
		let file = std::fs::File::open(path)?;
		line_reader_read_input(file, b'\n')
	}

	/// Return the next line, if available.
	pub fn get_line(&mut self) -> io::Result<Option<IOChunk<'a>>> {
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

			LineReader::ReadInput(cursor) => Ok(cursor.get_line()?.map(|(line, has_newline)| {
				// A line that is not UTF-8 is its bytes, as GNU sed reads it.
				let content = match String::from_utf8(line) {
					Ok(text) => IOChunkContent::new_owned(text, has_newline),
					Err(e) => IOChunkContent::Bytes { content: e.into_bytes(), has_newline },
				};
				IOChunk::from_content(content)
			})),

			#[cfg(not(unix))]
			LineReader::_Phantom(_) => unreachable!("_Phantom should never be constructed"),
		}
	}

	/// Return true if the previously returned line was the last one.
	pub fn last_line(&mut self) -> io::Result<bool> {
		match self {
			#[cfg(unix)]
			LineReader::SliceInput { cursor, .. } => cursor.last_line(),

			LineReader::ReadInput(cursor) => cursor.last_line(),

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
	// True when the last write didn't end with \n; the \n is deferred so
	// that commands like `p` don't emit a spurious newline under -n.
	pending_newline:   bool,
	/// The byte written where a line ends: NUL under -z, else the newline
	separator:         u8,
	/// For sed's stdout: where GNU sed's writes would have failed.
	stdio:             Option<Stdio>,
	#[cfg(test)]
	low_level_flushes: usize, // Number of system call flushes
}

/// The size of glibc's stdio buffer, where GNU sed's writes of its output
/// and `w` files fail.
pub const STDIO_BUFFER: usize = 4096;

/// GNU sed's stdout as glibc buffers it: [`STDIO_BUFFER`] bytes, flushed by
/// a write that does not fit. The builtin may write sooner (a line at a time
/// to a pipe or a device), so a failure waits for the write that would have
/// flushed GNU's buffer (`couldn't write 4 items to stdout`), or for the last
/// flush (`couldn't flush stdout`).
#[derive(Default)]
struct Stdio {
	/// Bytes in GNU's buffer.
	pending: usize,
	/// The first write or flush that failed.
	failure: Option<io::Error>,
}

impl Stdio {
	/// Keeps the first failure of a write or a flush.
	fn keep(&mut self, result: io::Result<()>) {
		if let Err(error) = result
			&& self.failure.is_none()
		{
			self.failure = Some(error);
		}
	}

	/// Counts a write of `len` bytes that gave `result`, and fails where it
	/// flushes GNU's buffer after a failure.
	fn wrote(&mut self, len: usize, result: io::Result<()>) -> io::Result<()> {
		self.keep(result);
		self.pending += len;
		if self.pending <= STDIO_BUFFER {
			return Ok(());
		}
		// The buffer is filled and flushed, and whole blocks past it written.
		self.pending %= STDIO_BUFFER;
		match self.failure.take() {
			Some(error) => Err(failed(format_args!("couldn't write {len} items to stdout"), &error)),
			None => Ok(()),
		}
	}

	/// The last flush, which gave `result`: fails with any failure kept.
	fn flushed(&mut self, result: io::Result<()>) -> io::Result<()> {
		self.keep(result);
		self.pending = 0;
		match self.failure.take() {
			Some(error) => Err(failed("couldn't flush stdout", &error)),
			None => Ok(()),
		}
	}
}

/// An output that failed, with GNU sed's text and status (see
/// [`SedError::failed`]).
fn failed(what: impl std::fmt::Display, error: &io::Error) -> io::Error {
	io::Error::other(SedError::failed(what, error))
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
	/// Create buffered output.
	pub fn new(w: Box<dyn OutputWrite + 'static>, line_buffered: bool) -> Self {
		Self::buffered(BufWriter::new(w), line_buffered, None)
	}

	/// Sed's stdout, buffered as glibc buffers GNU sed's, which fails where
	/// GNU sed's would (see [`Stdio`]).
	pub fn stdout(w: Box<dyn OutputWrite + 'static>, line_buffered: bool) -> Self {
		let out = BufWriter::with_capacity(STDIO_BUFFER, w);
		Self::buffered(out, line_buffered, Some(Stdio::default()))
	}

	#[cfg(not(unix))]
	fn buffered(
		out: BufWriter<Box<dyn OutputWrite + 'static>>,
		line_buffered: bool,
		stdio: Option<Stdio>,
	) -> Self {
		Self {
			out,
			line_buffered,
			pending_newline: false,
			separator: b'\n',
			stdio,
			#[cfg(test)]
			low_level_flushes: 0,
		}
	}

	#[cfg(unix)]
	fn buffered(
		out: BufWriter<Box<dyn OutputWrite + 'static>>,
		line_buffered: bool,
		stdio: Option<Stdio>,
	) -> Self {
		Self {
			out,
			line_buffered,
			max_pending_write: if line_buffered {
				MAX_PENDING_WRITE_NON_FILE
			} else {
				usize::MAX
			},
			slice_chunk: None,
			pending_newline: false,
			separator: b'\n',
			stdio,
			#[cfg(test)]
			low_level_flushes: 0,
		}
	}

	/// Writes `item`, one of GNU sed's writes. On stdout a failure waits for
	/// the write GNU's buffer would have met it at (see [`Stdio`]).
	fn put(&mut self, item: &[u8]) -> io::Result<()> {
		let written = self.out.write_all(item);
		match &mut self.stdio {
			Some(stdio) => stdio.wrote(item.len(), written),
			None => written,
		}
	}

	/// Writes `records`, a span of whole input records. GNU sed writes each
	/// record's text and its separator as items of their own, which is where
	/// its stdout fails (see [`Stdio`]).
	#[cfg(unix)]
	fn put_records(&mut self, records: &[u8]) -> io::Result<()> {
		let written = self.out.write_all(records);
		let Some(stdio) = &mut self.stdio else {
			return written;
		};
		stdio.keep(written);
		let mut start = 0;
		for end in memchr::memchr_iter(self.separator, records) {
			stdio.wrote(end - start, Ok(()))?;
			stdio.wrote(1, Ok(()))?;
			start = end + 1;
		}
		stdio.wrote(records.len() - start, Ok(()))
	}

	/// Flushes the buffered data. On stdout a failure waits for the write or
	/// the flush GNU's buffer would have met it at (see [`Stdio`]).
	fn flush_out(&mut self) -> io::Result<()> {
		let flushed = self.out.flush();
		match &mut self.stdio {
			Some(stdio) => {
				stdio.keep(flushed);
				Ok(())
			},
			None => flushed,
		}
	}

	/// Flushes the buffered data: on stdout the last flush, as GNU's at exit.
	fn flush_buffered(&mut self) -> io::Result<()> {
		let flushed = self.out.flush();
		match &mut self.stdio {
			Some(stdio) => stdio.flushed(flushed),
			None => flushed,
		}
	}

	/// End each line with `separator`, the NUL under -z, instead of the
	/// newline.
	pub fn with_separator(mut self, separator: u8) -> Self {
		self.separator = separator;
		self
	}

	/// Schedule the specified String or &str for eventual output
	pub fn write_str<S: Into<String>>(&mut self, s: S) -> io::Result<()> {
		let mut s = s.into();
		let has_newline = s.ends_with('\n');
		if has_newline {
			s.truncate(s.len() - 1);
		}
		self.write_chunk(&IOChunk::from_content(IOChunkContent::new_owned(s, has_newline)))
	}

	/// Schedule the text of `i` or `c`, its bytes as the script gives them:
	/// a byte that is not UTF-8 is written as itself.
	pub fn write_script_text(&mut self, text: &[u8]) -> io::Result<()> {
		let (content, has_newline) = match text.strip_suffix(b"\n") {
			Some(content) => (content, true),
			None => (text, false),
		};
		let content = match String::from_utf8(content.to_vec()) {
			Ok(text) => IOChunkContent::new_owned(text, has_newline),
			Err(e) => IOChunkContent::Bytes { content: e.into_bytes(), has_newline },
		};
		self.write_chunk(&IOChunk::from_content(content))
	}

	/// Write `text`, the text of `a`, after the separator the output lacks:
	/// its own newline ends it, also under -z, where a line ends with a NUL,
	/// as GNU sed's does.
	pub fn write_text(&mut self, text: &[u8]) -> io::Result<()> {
		if text.is_empty() {
			return Ok(());
		}
		self.flush_pending_newline()?;
		let separator = std::mem::replace(&mut self.separator, b'\n');
		let written = self.write_script_text(text);
		self.separator = separator;
		written
	}

	/// Write `bytes` as they are, leaving the newline the output lacks
	/// pending: a `w /dev/stdout` file keeps a missing newline of its own,
	/// as GNU sed's does.
	pub fn write_raw(&mut self, bytes: &[u8]) -> io::Result<()> {
		#[cfg(unix)]
		self.flush_slice(WriteRange::Complete)?;
		self.put(bytes)?;
		if bytes.contains(&b'\n') {
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Copy the specified file, opened through `fs`, to the output.
	pub fn copy_file(&mut self, fs: &BlockingFs, path: &Path) -> io::Result<()> {
		// Flush snapshot writes, if any.
		#[cfg(unix)]
		{
			self.flush_slice(WriteRange::Complete)?;
		}

		let Ok(file) = fs.open(path) else {
			// Per POSIX, if the file can't be read treat it as empty.
			return Ok(());
		};

		let mut reader = BufReader::new(file);
		// GNU writes a file in reads of 8 KiB, each an item (see [`Stdio`]).
		if self.line_buffered || self.stdio.is_some() {
			let mut buf = [0; 8 * 1024];
			loop {
				let len = reader.read(&mut buf)?;
				if len == 0 {
					break;
				}
				self.put(&buf[..len])?;
				if buf[..len].contains(&b'\n') {
					self.flush_completed_line()?;
				}
			}
		} else {
			io::copy(&mut reader, &mut self.out)?;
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
			self.flush_out()?;
		}
		Ok(())
	}
}

/// Implementation of the std::io::Write trait
impl Write for OutputBuffer {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		let s =
			std::str::from_utf8(buf).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
		self.write_str(s)?;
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
		if new_chunk.is_empty() && !new_chunk.is_newline_terminated() {
			return Ok(());
		}

		if self.pending_newline {
			self.flush_slice(WriteRange::Complete)?;
			self.put(&[self.separator])?;
			self.pending_newline = false;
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
				self.pending_newline = !new_chunk.is_newline_terminated();
			},

			IOChunkContent::Owned { .. } | IOChunkContent::Bytes { .. } => {
				let has_newline = new_chunk.is_newline_terminated();
				self.flush_slice(WriteRange::Complete)?;
				self.put(new_chunk.as_bytes())?;
				if has_newline {
					self.put(&[self.separator])?;
				}
				self.pending_newline = !has_newline;
			},
		}

		if self.line_buffered && new_chunk.is_newline_terminated() {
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
		if let Some(chunk) = &self.slice_chunk {
			let (out_ptr, len) = (chunk.out_ptr, chunk.len);
			#[cfg(test)]
			if len >= MIN_DIRECT_WRITE {
				self.low_level_flushes += 1;
			}
			let slice = unsafe { std::slice::from_raw_parts(out_ptr, len) };
			self.put_records(slice)?;
			self.slice_chunk = Some(SliceOutput { out_ptr: unsafe { out_ptr.add(len) }, len: 0 });
		}
		Ok(())
	}

	/// Write a deferred newline if the last output didn't end with one.
	pub fn flush_pending_newline(&mut self) -> io::Result<()> {
		if self.pending_newline {
			self.flush_slice(WriteRange::Complete)?;
			self.put(&[self.separator])?;
			self.pending_newline = false;
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Flush everything: pending snapshot and buffered data.
	pub fn flush(&mut self) -> io::Result<()> {
		self.flush_slice(WriteRange::Complete)?; // flush snapshot if any
		self.flush_buffered() // then flush buffered data
	}

	/// Writes out the pending snapshot and the buffered data at the end of
	/// an input file, where GNU sed does not flush (see [`Self::flush_out`]).
	pub fn write_out(&mut self) -> io::Result<()> {
		self.flush_slice(WriteRange::Complete)?;
		self.flush_out()
	}
}

#[cfg(not(unix))]
impl OutputBuffer {
	/// Schedule the specified output chunk for eventual output
	pub fn write_chunk(&mut self, chunk: &IOChunk) -> io::Result<()> {
		if chunk.is_empty() && !chunk.is_newline_terminated() {
			return Ok(());
		}

		if self.pending_newline {
			self.put(&[self.separator])?;
			self.pending_newline = false;
			self.flush_completed_line()?;
		}

		let has_newline = chunk.is_newline_terminated();
		self.put(chunk.as_bytes())?;
		if has_newline {
			self.put(&[self.separator])?;
		}
		self.pending_newline = !has_newline;
		if has_newline {
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Write a deferred newline if the last output didn't end with one.
	pub fn flush_pending_newline(&mut self) -> io::Result<()> {
		if self.pending_newline {
			self.put(&[self.separator])?;
			self.pending_newline = false;
			self.flush_completed_line()?;
		}
		Ok(())
	}

	/// Flush everything: pending snapshot and buffered data.
	pub fn flush(&mut self) -> io::Result<()> {
		self.flush_buffered() // then flush buffered data
	}

	/// Writes out the buffered data at the end of an input file, where GNU
	/// sed does not flush (see [`Self::flush_out`]).
	pub fn write_out(&mut self) -> io::Result<()> {
		self.flush_out()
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
			let mut out = OutputBuffer::new(Box::new(file), false);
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
		let mut out = OutputBuffer::new(Box::new(Box::new(out_file)), false);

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
		let mut out = OutputBuffer::new(Box::new(out_file), false);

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
		let mut out = OutputBuffer::new(Box::new(out_file), false);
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
		let mut out = OutputBuffer::new(Box::new(out_file), false);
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
		let mut out = OutputBuffer::new(Box::new(out_file), false);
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
		let mut out = OutputBuffer::new(Box::new(out_file), false);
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
			content: IOChunkContent::Owned { content, has_newline, .. },
			utf8_verified,
			..
		}) = reader.get_line()?
		{
			assert_eq!(content, "first line");
			assert_eq!(content.len(), 10);
			assert!(has_newline);
			assert!(!utf8_verified.get());
			assert!(!reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunkContent::Owned");
		}

		if let Some(IOChunk { content: IOChunkContent::Owned { content, has_newline, .. }, .. }) =
			reader.get_line()?
		{
			assert_eq!(content, "second line");
			assert!(has_newline);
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
			utf8_verified,
			..
		}) = reader.get_line()?
		{
			assert_eq!(content, b"first line");
			assert_eq!(content.len(), 10);
			assert_eq!(full_span, b"first line\n");
			assert!(!utf8_verified.get());
			assert!(!reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunkContent::SliceInput");
		}

		if let Some(IOChunk {
			content: IOChunkContent::SliceInput { content, full_span, .. },
			utf8_verified,
			..
		}) = reader.get_line()?
		{
			assert_eq!(content, b"second line");
			assert_eq!(full_span, b"second line\n");
			assert!(!utf8_verified.get());
			assert!(!reader.last_line().unwrap());
		} else {
			panic!("Expected IOChunkContent::SliceInput");
		}

		if let Some(content) = reader.get_line()? {
			assert_eq!(content.as_bytes(), b"last line");
			assert_eq!(content.as_str().unwrap(), "last line");
			assert!(content.utf8_verified.get());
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

	// is_newline_terminated, is_empty
	#[test]
	fn test_owned_newline_terminated_non_empty() {
		let chunk = IOChunk::from_content(IOChunkContent::new_owned("line".to_string(), true));
		assert!(chunk.is_newline_terminated());
		assert!(!chunk.is_empty());
	}

	#[test]
	fn test_owned_newline_terminated_empty() {
		let chunk = IOChunk::from_content(IOChunkContent::new_owned(String::new(), true));
		assert!(chunk.is_newline_terminated());
		assert!(chunk.is_empty());
	}

	#[test]
	fn test_owned_not_newline_terminated() {
		let chunk = IOChunk::from_content(IOChunkContent::new_owned("line".to_string(), false));
		assert!(!chunk.is_newline_terminated());
	}

	#[cfg(unix)]
	#[test]
	fn test_slice_newline_terminated() {
		let content = b"line";
		let full_span = b"line\n";
		let chunk = IOChunk::from_content(new_content_slice_input(content, full_span));
		assert!(chunk.is_newline_terminated());
	}

	#[cfg(unix)]
	#[test]
	fn test_slice_not_newline_terminated() {
		let content = b"line";
		let full_span = b"line";
		let chunk = IOChunk::from_content(new_content_slice_input(content, full_span));
		assert!(!chunk.is_newline_terminated());
	}

	#[cfg(unix)]
	#[test]
	fn test_slice_empty() {
		let content = b"";
		let full_span = b"";
		let chunk = IOChunk::from_content(new_content_slice_input(content, full_span));
		assert!(!chunk.is_newline_terminated());
	}

	// ensure_owned()
	#[test]
	fn test_ensure_owned_on_owned() {
		let mut chunk =
			IOChunk::from_content(IOChunkContent::new_owned("already owned".to_string(), true));

		let result = chunk.ensure_owned();
		assert!(result.is_ok());

		// Content must be unchanged
		match &chunk.content {
			IOChunkContent::Owned { content, has_newline, .. } => {
				assert_eq!(content, "already owned");
				assert!(*has_newline);
			},
			#[cfg(unix)]
			_ => panic!("Expected Owned variant"),
		}
	}

	#[cfg(unix)]
	#[test]
	fn test_ensure_owned_on_slice_valid_utf8() {
		let content = b"slice string";
		let full_span = b"slice string\n";

		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		let result = chunk.ensure_owned();
		assert!(result.is_ok());

		match &chunk.content {
			IOChunkContent::Owned { content, has_newline, .. } => {
				assert_eq!(content, "slice string");
				assert!(*has_newline);
			},
			_ => panic!("Expected Owned variant after ensure_owned"),
		}
	}

	#[cfg(unix)]
	#[test]
	fn test_ensure_owned_on_slice_valid_utf8_no_newline() {
		let content = b"no newline";
		let full_span = b"no newline";

		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		let result = chunk.ensure_owned();
		assert!(result.is_ok());

		match &chunk.content {
			IOChunkContent::Owned { content, has_newline, .. } => {
				assert_eq!(content, "no newline");
				assert!(!*has_newline);
			},
			_ => panic!("Expected Owned variant after ensure_owned"),
		}
	}

	#[cfg(unix)]
	#[test]
	fn test_ensure_owned_on_slice_invalid_utf8() {
		let content = b"bad\xFFutf8";
		let full_span = b"bad\xFFutf8\n";

		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		let result = chunk.ensure_owned();
		assert!(result.is_err());
		let err_msg = format!("{}", result.unwrap_err());
		assert!(err_msg.contains("invalid utf-8"), "Unexpected error message: {}", err_msg);
	}

	// fields_mut
	#[test]
	fn test_fields_mut_on_owned() {
		let mut chunk = IOChunk::from_content(IOChunkContent::new_owned("hello".to_string(), false));

		let (s, _) = chunk.fields_mut().unwrap();
		s.push_str(" world");

		assert_eq!(chunk.as_str().unwrap(), "hello world");
	}

	#[cfg(unix)]
	#[test]
	fn test_fields_mut_on_slice_input_valid_utf8() {
		let content = b"foo";
		let full_span = b"foo\n";
		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		{
			let (s, _) = chunk.fields_mut().unwrap();
			s.push_str("bar");
		}

		assert_eq!(chunk.as_str().unwrap(), "foobar");
	}

	#[cfg(unix)]
	#[test]
	fn test_fields_mut_on_utf8_multibyte() {
		let content = "Ζωντανά!".as_bytes();
		let full_span = "Ζωντανά!\n".as_bytes();
		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		let (s, _) = chunk.fields_mut().unwrap();
		s.push_str(" Δεδομένα");

		assert_eq!(chunk.as_str().unwrap(), "Ζωντανά! Δεδομένα");
	}

	#[cfg(unix)]
	#[test]
	fn test_fields_mut_invalid_utf8() {
		let content = b"abc\xFF"; // invalid UTF-8
		let full_span = b"abc\xFF\n";
		let mut chunk = IOChunk::from_content(new_content_slice_input(content, full_span));

		let result = chunk.fields_mut();
		assert!(result.is_err());
		assert!(format!("{}", result.unwrap_err()).contains("invalid utf-8"));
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
			pending_newline: false,
			separator: b'\n',
			stdio: None,
			low_level_flushes: 0,
		};
		(buf, file)
	}

	#[cfg(unix)]
	fn make_slice_chunk(bytes: &'static [u8]) -> IOChunk<'static> {
		// As the line cursors do, the content leaves out the newline that
		// ends the line, and the full span holds it.
		let content = bytes.strip_suffix(b"\n").unwrap_or(bytes);
		IOChunk {
			utf8_verified: Cell::new(true),
			content:       IOChunkContent::SliceInput { content, full_span: bytes },
		}
	}

	fn make_owned_chunk(s: &str, has_nl: bool) -> IOChunk<'_> {
		IOChunk {
			utf8_verified: Cell::new(true),
			content:       IOChunkContent::Owned {
				content:                    s.to_string(),
				has_newline:                has_nl,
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
		// After a flush triggered by exceeding max_pending_write
		assert_eq!(buf.slice_chunk.as_ref().unwrap().len, 0);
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

	// pending_newline is injected between two no-newline chunks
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

	// flush_pending_newline emits the deferred newline
	#[test]
	fn flush_pending_newline_emits_newline() {
		let (mut buf, mut file) = new_for_test();
		buf.write_chunk(&make_owned_chunk("foo", false)).unwrap();
		assert!(buf.pending_newline);
		buf.flush_pending_newline().unwrap();
		assert!(!buf.pending_newline);
		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();
		assert_eq!(out, "foo\n");
	}

	// write_str strips trailing newline and sets pending_newline correctly
	#[test]
	fn write_str_with_trailing_newline() {
		let (mut buf, mut file) = new_for_test();
		buf.write_str("bar\n").unwrap();
		assert!(!buf.pending_newline);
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
		assert!(buf.pending_newline);
		buf.flush_pending_newline().unwrap();
		buf.out.flush().unwrap();
		file.seek(SeekFrom::Start(0)).unwrap();
		let mut out = String::new();
		file.read_to_string(&mut out).unwrap();
		assert_eq!(out, "baz\n");
	}
}
}
pub mod fast_regex {
// A unified interface to byte and fancy Regex
//
// This allows using byte Regex when possible, resorting to the
// slower fancy_regex crate when needed.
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
	error::Error,
	fmt::Write as _,
	io,
	iter::Peekable,
	str::Chars,
	sync::LazyLock,
};

use fancy_regex::{
	CaptureMatches as FancyCaptureMatches, Captures as FancyCaptures, Regex as FancyRegex,
};
use memchr::memmem;
use regex::{
	Regex as RustRegex,
	bytes::{Captures as ByteCaptures, Regex as ByteRegex, RegexBuilder as ByteRegexBuilder},
};
use regex_automata::{
	Anchored, Input, MatchKind,
	hybrid::dfa::{Cache as DfaCache, DFA},
	nfa::thompson::{
		self,
		pikevm::{Cache as PikeCache, PikeVM},
	},
	util::{captures::Captures as LongestCaptures, syntax},
};
use regex_syntax::ast::{self, Ast};
use crate::sed::error_handling::{SedError, SedResult};

use crate::sed::fast_io::IOChunk;

/// REs requiring the fancy_regex capabilities rather than the
/// faster regex::bytes engine
// False positives only result in a small performance pessimization,
// so this is just a maximally sensitive, good-enough approximation.
// For example, r"\\1" and r"[\1]" will match, whereas only a number
// after an odd number of backslashes and outside a character class
// should match.
static NEEDS_FANCY_RE: LazyLock<RustRegex> =
	LazyLock::new(|| regex::Regex::new(r"\\[1-9]").unwrap());

/// All characters signifying that the match must be handled by an RE
/// rather than by plain string pattern matching.
// These do not include the ^$ metacharacters, which we can easily handle.
// Plain string fixed-string matching is currently faster than Regex
// matching, because Regex always constructs an automaton and needs
// to handle state transitions, whereas plain string matching can
// use tailored CPU string or vectored instructions.
static NEEDS_RE: LazyLock<RustRegex> = LazyLock::new(|| {
	regex::Regex::new(
		r"(?x) # Turn on verbose mode
          ( ^                   # Non-escaped: i.e. at BOL
             | ^[^\\]            # or after a BOL non \
             | [^\\] {2}         # or after two non \ characters
             | \\.               # or after a consumed or escaped \
           )
           (                     # A potentially incompatible match
              [.?|+(\[{*]        # Any magic RE character
                                 # Some are operators so illegal at
                                 # BOL but they should error there,
                                 # not use them as literals.
             | \\[WwDdSsPp]      # Unicode classes
             | \\[AzBb<>]        # Empty matches
             | \\[0-9]           # Back-references
           )
        ",
	)
	.unwrap()
});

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
	/// Construct a new matcher based on a needle possible with anchors.
	pub fn new(needle: &str) -> Self {
		let needle_bytes = needle.as_bytes();
		if needle_bytes[0] == b'^' && needle_bytes[needle_bytes.len() - 1] == b'$' {
			LiteralMatcher {
				match_type: AnchoredMatch::Both,
				needle:     needle_bytes[1..needle_bytes.len() - 1].to_vec(),
			}
		} else if needle_bytes[0] == b'^' {
			LiteralMatcher {
				match_type: AnchoredMatch::Begin,
				needle:     needle_bytes[1..needle_bytes.len()].to_vec(),
			}
		} else if needle_bytes[needle_bytes.len() - 1] == b'$' {
			LiteralMatcher {
				match_type: AnchoredMatch::End,
				needle:     needle_bytes[0..needle_bytes.len() - 1].to_vec(),
			}
		} else {
			LiteralMatcher { match_type: AnchoredMatch::Free, needle: needle_bytes.to_vec() }
		}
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
	pub fn find<'t>(&self, haystack: &'t [u8]) -> Option<(usize, usize, &'t str)> {
		self.anchored_find(haystack).and_then(|start| {
			let end = start + self.needle.len();
			std::str::from_utf8(&haystack[start..end])
				.ok()
				.map(|s| (start, end, s))
		})
	}

	/// Return all positions and contents of the matched needle.
	pub fn iter<'t>(
		&'t self,
		haystack: &'t [u8],
	) -> Box<dyn Iterator<Item = (usize, usize, &'t str)> + 't> {
		let needle = &self.needle;
		let nlen = needle.len();

		match self.match_type {
			AnchoredMatch::Both | AnchoredMatch::Begin | AnchoredMatch::End => {
				// At most one match; yield it if present
				Box::new(self.find(haystack).into_iter())
			},
			AnchoredMatch::Free => {
				// Multiple potential matches
				Box::new(memmem::find_iter(haystack, needle).filter_map(move |start| {
					let end = start + nlen;
					std::str::from_utf8(&haystack[start..end])
						.ok()
						.map(|s| (start, end, s))
				}))
			},
		}
	}
}

/// The first of the top block of 128 private-use characters in plane 16,
/// where a pattern's byte markers go unless the pattern holds one of them
/// (see `compiler::place_byte_markers`).
pub const TOP_BYTE_MARKERS: u32 = 0x10_FF80;

/// The character that stands, in a pattern whose markers start at `markers`,
/// for a byte from 0x80 up that a numeric escape names and that is no
/// character (`\xe9`): a private-use character of planes 15 and 16, which no
/// step of the BRE translation reads as syntax. The byte engine reads it back
/// as that byte ([`spell_bytes`]).
pub fn byte_marker(markers: u32, byte: u8) -> char {
	char::from_u32(markers + u32::from(byte - 0x80)).expect("a scalar value")
}

/// Spell for `regex::bytes` each byte marker of `pattern`, the 128 characters
/// from `markers` (see [`byte_marker`]): in Unicode mode `\xHH` names a
/// character, `(?-u:\xHH)` the byte. A pattern that names no byte (`None`)
/// has no marker, so each of its characters is that character.
fn spell_bytes(pattern: &str, markers: Option<u32>) -> std::borrow::Cow<'_, str> {
	let Some(markers) = markers else {
		return std::borrow::Cow::Borrowed(pattern);
	};
	let byte = |c: char| u32::from(c).checked_sub(markers).filter(|&offset| offset < 0x80);
	if !pattern.chars().any(|c| byte(c).is_some()) {
		return std::borrow::Cow::Borrowed(pattern);
	}
	let mut result = String::with_capacity(pattern.len() + 8);
	for c in pattern.chars() {
		if let Some(offset) = byte(c) {
			let _ = write!(result, r"(?-u:\x{:02X})", 0x80 + offset);
		} else {
			result.push(c);
		}
	}
	std::borrow::Cow::Owned(result)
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

/// Whether GNU's regex searches `pattern`, in the engine's syntax (see
/// `crate::bre`), a byte at a time in a UTF-8 locale, so that an empty match
/// falls inside a character of several bytes: `sed 's/x*/-/g'` on `é` prints
/// `-\303-\251-`. glibc does so unless the pattern is read without case or
/// holds `\w`, `\W`, `\s`, `\S`, a word anchor, or a bracket expression that
/// negates or holds a class, a range or a character outside ASCII: such a
/// pattern it searches a character at a time (`sed 's/[a-z]*/-/g'` on `éa`
/// prints `-é-`). An atom repeated zero times it drops before it decides.
///
/// An alternation and a repeated group are searched as their atoms are: GNU
/// matches an alternative at a continuation byte too (`sed 's/\xC3\|\xA9//g'`
/// on `é` writes an empty line), and the byte regex already takes the longest
/// match at each start (see [`Longest`]).
///
/// A back-reference keeps a whole-character step, even where glibc searches
/// it a byte at a time: such a pattern runs on the fancy engine, which has no
/// [`Longest`], so its first match can be shorter than GNU's longest and a
/// step of one byte after it would count matches GNU never reaches
/// (`sed -E 's/a?(a*)\1/-/3'` on `aaé` writes `aaé-`); it never comes here.
/// So does a pattern with a character outside ASCII, which the engines read
/// as one character where GNU in the C locale reads its bytes, so that a
/// quantifier repeats only the last one (`é\{0\}` is the byte `\303` there);
/// a byte marker, from `byte_markers` (see [`byte_marker`]), is a byte, not
/// such a character.
/// The groups are read with a stack of their own, not by recursion, so a
/// pattern of groups nested 100,000 deep does not overflow the stack.
pub(crate) fn searched_by_byte(pattern: &str, byte_markers: Option<u32>) -> bool {
	let is_marker = |c: char| byte_markers.is_some_and(|base| (base..base + 0x80).contains(&u32::from(c)));
	if !pattern.chars().all(|c| c.is_ascii() || is_marker(c)) {
		return false;
	}
	let mut chars = pattern.chars().peekable();
	// For each group open: whether the atoms before it are searched a byte at
	// a time, and whether the group reads without case (`(?i:`).
	let mut outer = Vec::new();
	// Whether the atoms read so far in the innermost group are.
	let mut by_byte = true;
	loop {
		let atom = match chars.next() {
			// The end of the pattern ends each group open; a `)` the innermost.
			None | Some(')') => {
				let Some((outer_by_byte, icase)) = outer.pop() else {
					return by_byte;
				};
				// A group repeated zero times is dropped below, as glibc drops it.
				let group = by_byte && !icase;
				by_byte = outer_by_byte;
				group
			},
			Some('\\') => !matches!(chars.next(), Some('w' | 'W' | 's' | 'S' | 'b' | 'B' | '<' | '>')),
			Some('[') => plain_bracket(&mut chars),
			Some('(') => {
				let mut icase = false;
				if chars.next_if_eq(&'?').is_some() {
					while let Some(flag) = chars.next_if(|&flag| flag != ')' && flag != ':') {
						icase |= flag == 'i';
					}
					if chars.next() == Some(')') {
						// Flags alone, which apply to no atom of their own.
						by_byte &= !icase || zero_count_follows(&chars);
						continue;
					}
				}
				outer.push((by_byte, icase));
				by_byte = true;
				continue;
			},
			Some(_) => true,
		};
		by_byte &= atom || zero_count_follows(&chars);
	}
}

/// Whether the bracket expression whose `[` is already read lists ASCII
/// characters alone, which glibc reads as a set of bytes: it negates nothing
/// and holds no class, equivalence class, collating symbol or range. Reads
/// past its `]`.
fn plain_bracket(chars: &mut Peekable<Chars<'_>>) -> bool {
	let mut plain = chars.next_if_eq(&'^').is_none();
	// A `]` first in the list is one of its members.
	let mut members = usize::from(chars.next_if_eq(&']').is_some());
	while let Some(c) = chars.next() {
		match c {
			']' => break,
			'\\' => plain &= chars.next().is_some_and(|c| c.is_ascii()),
			'[' if matches!(chars.peek(), Some(':' | '.' | '=')) => {
				plain = false;
				let kind = chars.next();
				while let Some(c) = chars.next() {
					if Some(c) == kind && chars.next_if_eq(&']').is_some() {
						break;
					}
				}
			},
			// A `-` between two members makes a range.
			'-' if members > 0 && chars.peek() != Some(&']') => plain = false,
			c => plain &= c.is_ascii(),
		}
		members += 1;
	}
	plain
}

/// Whether an interval that repeats the atom just read at most zero times
/// comes next: `{0}` or `{0,0}`.
fn zero_count_follows(chars: &Peekable<Chars<'_>>) -> bool {
	let mut ahead = chars.clone();
	if ahead.next() != Some('{') {
		return false;
	}
	let interval: String = ahead.take_while(|&c| c != '}').collect();
	let most = interval.rsplit(',').next().unwrap_or_default();
	!most.is_empty() && most.bytes().all(|digit| digit == b'0')
}

/// Whether `at` starts a character of `text`, or ends `text`, as
/// `str::is_char_boundary` answers for a `str`.
fn starts_char(text: &[u8], at: usize) -> bool {
	text.get(at).is_none_or(|&byte| (byte as i8) >= -0x40)
}

#[derive(Clone, Debug)]
/// A regular expression that can be implemented in diverse efficient ways
pub enum Regex {
	Literal(LiteralMatcher), // Fastest: literal bytes
	/// Slower: byte-based RE, whether GNU searches it a byte at a time (see
	/// [`searched_by_byte`]), and the engine of its longest match
	Byte(ByteRegex, bool, Option<Box<Longest>>),
	/// Slowest: RE supporting UTF-8 and back-references, stepping a whole
	/// character after an empty match (see [`searched_by_byte`])
	Fancy(FancyRegex),
	/// An `M` regex under -z, which GNU sed searches in each NUL-ended line of
	/// the pattern space on its own, so that no match holds a NUL.
	Lines(Box<Regex>),
	/// A gate and a matcher: the matches of the matcher, in a pattern space
	/// the gate matches. Under `I` in a byte locale GNU sed reads a range both
	/// as written (the gate) and with its ends in upper case (the matcher;
	/// see `crate::bre::case_as_glibc_bytes`).
	Gated(Box<Regex>, Box<Regex>),
}

/// GNU reports the leftmost-longest match, the `regex` crate the
/// leftmost-first, which starts at the same place. From there an anchored
/// `MatchKind::All` search runs to the longest end, and the PikeVM, searching
/// the same way, gives the groups of a match that ends there.
#[derive(Clone, Debug)]
pub struct Longest {
	dfa:        DFA,
	dfa_cache:  RefCell<DfaCache>,
	pike:       PikeVM,
	pike_cache: RefCell<PikeCache>,
}

impl Longest {
	/// The engine of `pattern`, spelled for `regex::bytes`, or `None` where
	/// it cannot be built. The lazy DFA of a pattern too large for its default
	/// cache gets the smallest cache that holds it, so that a byte step finds
	/// the longest match of a large pattern too.
	fn new(pattern: &str) -> Option<Box<Self>> {
		let syntax = syntax::Config::new().utf8(false).nest_limit(NEST_LIMIT);
		let nfa = thompson::Config::new().utf8(false);
		let dfa = DFA::builder()
			.syntax(syntax)
			.thompson(nfa.clone())
			.configure(
				DFA::config()
					.match_kind(MatchKind::All)
					.unicode_word_boundary(true)
					.skip_cache_capacity_check(true),
			)
			.build(pattern)
			.ok()?;
		let pike = PikeVM::builder()
			.syntax(syntax)
			.thompson(nfa)
			.configure(PikeVM::config().match_kind(MatchKind::All))
			.build(pattern)
			.ok()?;
		Some(Box::new(Self {
			dfa_cache: RefCell::new(dfa.create_cache()),
			pike_cache: RefCell::new(pike.create_cache()),
			dfa,
			pike,
		}))
	}

	/// The end of the longest match that starts where a leftmost-first match
	/// spans `start..end`.
	fn end(&self, haystack: &[u8], start: usize, end: usize) -> usize {
		let input = Input::new(haystack).range(start..).anchored(Anchored::Yes);
		match self.dfa.try_search_fwd(&mut self.dfa_cache.borrow_mut(), &input) {
			Ok(found) => found.map_or(end, |half| half.offset().max(end)),
			// The lazy DFA gives up on a Unicode word boundary past ASCII.
			Err(_) => self
				.captures(haystack, start)
				.and_then(|caps| caps.get_match())
				.map_or(end, |m| m.end().max(end)),
		}
	}

	/// The groups of the longest match that starts at `start`.
	fn captures(&self, haystack: &[u8], start: usize) -> Option<LongestCaptures> {
		let mut caps = self.pike.create_captures();
		let input = Input::new(haystack).range(start..).anchored(Anchored::Yes);
		self.pike.search(&mut self.pike_cache.borrow_mut(), &input, &mut caps);
		caps.is_match().then_some(caps)
	}

	/// `caps`, a leftmost-first match in `haystack`, or the groups of the
	/// longest match at its start where that ends later.
	fn groups<'t>(longest: Option<&Self>, haystack: &'t [u8], caps: ByteCaptures<'t>) -> Groups<'t> {
		let found = caps.get(0).expect("a match has group 0");
		if let Some(longest) = longest
			&& longest.end(haystack, found.start(), found.end()) > found.end()
			&& let Some(groups) = longest.captures(haystack, found.start())
		{
			return Groups::Longest(groups, haystack);
		}
		Groups::Byte(caps)
	}
}

/// The text a search reads: its bytes, and the same bytes as text for the
/// engine that reads text.
#[derive(Clone, Copy)]
struct Haystack<'t> {
	bytes: &'t [u8],
	text:  Option<&'t str>,
}

impl<'t> Haystack<'t> {
	/// The text the engine that reads text searches.
	fn text(self) -> &'t str {
		self.text.expect("a fancy regex reads the pattern space as text")
	}

	/// Each NUL-ended line, the last one ended by the end of the text, with
	/// where it starts. A NUL splits no character.
	fn lines(self) -> impl Iterator<Item = (usize, Self)> {
		let ends = memchr::memchr_iter(b'\0', self.bytes).chain(std::iter::once(self.bytes.len()));
		let mut start = 0;
		ends.map(move |end| {
			let line_start = std::mem::replace(&mut start, end + 1);
			let bytes = &self.bytes[line_start..end];
			(line_start, Self { bytes, text: self.text.map(|t| &t[line_start..end]) })
		})
	}
}

/// Ensure that a regex matches GNU sed's default semantics for `.`
/// through the appropriate use of the s flag.
pub fn ensure_dotall(pattern: &str) -> String {
	// Add (?s) if no flags present.
	if !pattern.starts_with("(?") {
		return format!("(?s){pattern}");
	}

	let Some(close) = pattern.find(')') else {
		// Malformed inline flag group.
		return pattern.to_owned();
	};

	// Add s flag to ?(...) unless 's' or its complement 'm' is there.
	let flags = &pattern[2..close];

	if flags.contains('m') || flags.contains('s') {
		pattern.to_owned()
	} else {
		format!("(?{flags}s){}", &pattern[close + 1..])
	}
}

/// The deepest nesting a pattern may have, as the regex crate counts it. GNU
/// sed reads a pattern of groups nested 3,000 deep.
const NEST_LIMIT: u32 = 4096;

/// Run `compile`, which recurses once for each level a pattern nests: on this
/// thread for a pattern too short to nest deeper than the regex crate's default
/// limit of 250, else on a thread whose stack holds `NEST_LIMIT` levels.
fn compile_nested<T: Send>(pattern: &str, compile: impl FnOnce() -> T + Send) -> io::Result<T> {
	const SHALLOW_LEN: usize = 250;
	const STACK_PER_LEVEL: usize = 16 * 1024;
	if pattern.len() <= SHALLOW_LEN {
		return Ok(compile());
	}
	std::thread::scope(|scope| {
		let compiler = std::thread::Builder::new()
			.stack_size(NEST_LIMIT as usize * STACK_PER_LEVEL)
			.spawn_scoped(scope, compile)?;
		Ok(compiler.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)))
	})
}

/// `pattern`, in the `regex` crate's syntax, with each group after the ninth
/// that captures written as one that does not (`(?:`). A script names groups
/// 1 to 9 alone (`\1` to `\9`), and the engine keeps room for each group of a
/// pattern in each state of a search: with groups nested 3,000 deep a search
/// took some 560 MiB more at its peak, where GNU sed 4.9 takes 22 MiB in all.
/// A pattern the parser refuses is left as it is, for the engine to refuse.
fn capture_nine_groups(pattern: &str) -> std::borrow::Cow<'_, str> {
	/// The `(` of each group after the ninth that captures, in order.
	struct Late(Vec<usize>);
	impl ast::Visitor for Late {
		type Err = std::convert::Infallible;
		type Output = Vec<usize>;

		fn finish(self) -> Result<Vec<usize>, Self::Err> {
			Ok(self.0)
		}

		fn visit_pre(&mut self, ast: &Ast) -> Result<(), Self::Err> {
			if let Ast::Group(group) = ast
				&& matches!(group.kind, ast::GroupKind::CaptureIndex(index) if index > 9)
			{
				self.0.push(group.span.start.offset);
			}
			Ok(())
		}
	}
	// Fewer than ten `(` open fewer than ten groups.
	if pattern.matches('(').nth(9).is_none() {
		return std::borrow::Cow::Borrowed(pattern);
	}
	let Ok(tree) = ast::parse::ParserBuilder::new().nest_limit(NEST_LIMIT).build().parse(pattern) else {
		return std::borrow::Cow::Borrowed(pattern);
	};
	let Ok(opens) = ast::visit(&tree, Late(Vec::new()));
	if opens.is_empty() {
		return std::borrow::Cow::Borrowed(pattern);
	}
	let mut written = String::with_capacity(pattern.len() + 2 * opens.len());
	let mut copied = 0;
	for open in opens {
		written.push_str(&pattern[copied..=open]);
		written.push_str("?:");
		copied = open + 1;
	}
	written.push_str(&pattern[copied..]);
	std::borrow::Cow::Owned(written)
}

impl Regex {
	/// [`Regex::with_step`] with the step `pattern` itself takes: the tests
	/// build their regexes so.
	#[cfg(test)]
	pub fn new(pattern: &str, byte_markers: Option<u32>) -> Result<Self, Box<dyn Error>> {
		Self::with_step(pattern, searched_by_byte(pattern, byte_markers), byte_markers)
	}

	/// Construct the most efficient RE-like matching engine possible for
	/// `pattern`, where `by_byte` says whether GNU searches `pattern` a byte
	/// at a time ([`searched_by_byte`]), and whose byte markers, where it
	/// names a byte, start at `byte_markers` (see [`byte_marker`]).
	pub fn with_step(
		pattern: &str,
		by_byte: bool,
		byte_markers: Option<u32>,
	) -> Result<Self, Box<dyn Error>> {
		if NEEDS_FANCY_RE.is_match(pattern) {
			Ok(Self::Fancy(FancyRegex::new(&ensure_dotall(pattern))?))
		} else if byte_markers.is_some() || NEEDS_RE.is_match(pattern) {
			let dotall = ensure_dotall(pattern);
			let spelled = spell_bytes(&dotall, byte_markers);
			let spelled = capture_nine_groups(&spelled).into_owned();
			let (regex, longest) = compile_nested(&spelled, || {
				let regex = ByteRegexBuilder::new(&spelled).nest_limit(NEST_LIMIT).build();
				(regex, Longest::new(&spelled))
			})?;
			Ok(Self::Byte(regex?, by_byte, longest))
		} else {
			Ok(Self::Literal(LiteralMatcher::new(&remove_escapes(pattern))))
		}
	}

	/// Whether the pattern may hold a back-reference: only such a pattern
	/// runs on fancy-regex (`NEEDS_FANCY_RE`).
	pub fn may_hold_backrefs(&self) -> bool {
		match self {
			Self::Fancy(..) => true,
			Self::Gated(_, matcher) => matcher.may_hold_backrefs(),
			_ => false,
		}
	}

	/// The pattern space as this regex reads it.
	fn haystack<'t>(&self, chunk: &'t IOChunk) -> SedResult<Haystack<'t>> {
		let text = match self {
			Regex::Literal(_) | Regex::Byte(..) => None,
			Regex::Fancy(..) => Some(chunk.as_str()?),
			Regex::Lines(re) => return re.haystack(chunk),
			Regex::Gated(gate, matcher) => matcher.haystack(chunk)?.text.or(gate.haystack(chunk)?.text),
		};
		Ok(Haystack { bytes: chunk.as_bytes(), text })
	}

	/// Check if the regex matches the content of the IOChunk.
	pub fn is_match(&self, chunk: &mut IOChunk) -> SedResult<bool> {
		self.is_match_in(self.haystack(chunk)?)
	}

	fn is_match_in(&self, hay: Haystack) -> SedResult<bool> {
		match self {
			Regex::Literal(m) => Ok(m.is_match(hay.bytes)),
			Regex::Byte(re, ..) => Ok(re.is_match(hay.bytes)),
			Regex::Fancy(re) => re.is_match(hay.text())
				.map_err(|e| SedError::new(2, e.to_string())),
			Regex::Lines(re) => {
				for (_, line) in hay.lines() {
					if re.is_match_in(line)? {
						return Ok(true);
					}
				}
				Ok(false)
			},
			Regex::Gated(gate, matcher) => Ok(gate.is_match_in(hay)? && matcher.is_match_in(hay)?),
		}
	}

	/// Return an iterator over capture groups.
	pub fn captures_iter<'t>(&'t self, chunk: &'t IOChunk) -> SedResult<CaptureMatches<'t>> {
		Ok(self.captures_iter_in(self.haystack(chunk)?, 0))
	}

	/// The matches in `hay`, which starts at `offset` in the pattern space.
	fn captures_iter_in<'t>(&'t self, hay: Haystack<'t>, offset: usize) -> CaptureMatches<'t> {
		match self {
			Regex::Literal(m) => CaptureMatches::Literal(Box::new(m.iter(hay.bytes).map(
				move |(start, end, text)| {
					let text = text.as_bytes();
					Ok(Captures { groups: Groups::Literal(Match { start, end, text }), offset })
				},
			))),

			// The engine reports an empty match inside a character too, which
			// GNU finds only where it searches the pattern a byte at a time.
			Regex::Byte(re, by_byte, longest) => CaptureMatches::Byte(ByteMatches {
				re,
				longest: longest.as_deref(),
				bytes: hay.bytes,
				by_char: !by_byte,
				offset,
				at: 0,
				previous_end: None,
			}),

			Regex::Fancy(re) => CaptureMatches::Fancy(re.captures_iter(hay.text()), offset),

			Regex::Lines(re) => CaptureMatches::Lines(Box::new(
				hay.lines().flat_map(move |(start, line)| re.captures_iter_in(line, offset + start)),
			)),

			Regex::Gated(gate, matcher) => match gate.is_match_in(hay) {
				Ok(true) => matcher.captures_iter_in(hay, offset),
				Ok(false) => CaptureMatches::Gated(None),
				Err(e) => CaptureMatches::Gated(Some(e)),
			},
		}
	}

	/// Return the number of capture groups, including group 0.
	pub fn captures_len(&self) -> usize {
		match self {
			Regex::Literal(_) => 1, // Only group 0
			Regex::Byte(re, ..) => re.captures_len(),
			Regex::Fancy(re) => re.captures_len(),
			Regex::Lines(re) | Regex::Gated(_, re) => re.captures_len(),
		}
	}

	/// Return the elements of the first capture.
	pub fn captures<'t>(&self, chunk: &'t IOChunk) -> SedResult<Option<Captures<'t>>> {
		self.captures_in(self.haystack(chunk)?, 0)
	}

	fn captures_in<'t>(&self, hay: Haystack<'t>, offset: usize) -> SedResult<Option<Captures<'t>>> {
		let groups = match self {
			Regex::Literal(m) => {
				m.find(hay.bytes).map(|(start, end, text)| {
					Groups::Literal(Match { start, end, text: text.as_bytes() })
				})
			},

			Regex::Byte(re, _, longest) => re
				.captures(hay.bytes)
				.map(|caps| Longest::groups(longest.as_deref(), hay.bytes, caps)),

			Regex::Fancy(re) => re.captures(hay.text())
				.map_err(|e| SedError::new(2, e.to_string()))?
				.map(Groups::Fancy),

			Regex::Lines(re) => {
				for (start, line) in hay.lines() {
					if let Some(caps) = re.captures_in(line, offset + start)? {
						return Ok(Some(caps));
					}
				}
				None
			},

			Regex::Gated(gate, matcher) => {
				return if gate.is_match_in(hay)? { matcher.captures_in(hay, offset) } else { Ok(None) };
			},
		};
		Ok(groups.map(|groups| Captures { groups, offset }))
	}

	/// Return a non-capturing result for a single match.
	pub fn find<'t>(&self, chunk: &'t IOChunk) -> SedResult<Option<Match<'t>>> {
		self.find_in(self.haystack(chunk)?)
	}

	fn find_in<'t>(&self, hay: Haystack<'t>) -> SedResult<Option<Match<'t>>> {
		match self {
			Regex::Literal(m) => Ok(m.find(hay.bytes)
				.map(|(start, end, text)| Match { start, end, text: text.as_bytes() })),

			Regex::Byte(re, _, longest) => {
				let haystack = hay.bytes;
				Ok(re.find(haystack).map(|m| {
					let end = longest.as_ref().map_or(m.end(), |longest| longest.end(haystack, m.start(), m.end()));
					Match { start: m.start(), end, text: &haystack[m.start()..end] }
				}))
			},

			Regex::Fancy(re) => match re.find(hay.text()) {
				Ok(Some(m)) => {
					Ok(Some(Match { start: m.start(), end: m.end(), text: m.as_str().as_bytes() }))
				},
				Ok(None) => Ok(None),
				Err(e) => Err(SedError::new(2, e.to_string())),
			},

			Regex::Lines(re) => {
				for (start, line) in hay.lines() {
					if let Some(m) = re.find_in(line)? {
						return Ok(Some(m.shifted(start)));
					}
				}
				Ok(None)
			},

			Regex::Gated(gate, matcher) => {
				if gate.is_match_in(hay)? { matcher.find_in(hay) } else { Ok(None) }
			},
		}
	}
}

/// Unified enum for holding either byte or fancy capture iterators.
pub enum CaptureMatches<'t> {
	Literal(Box<dyn Iterator<Item = SedResult<Captures<'t>>> + 't>),
	Byte(ByteMatches<'t>),
	Fancy(FancyCaptureMatches<'t, 't>, usize),
	/// The matches in each NUL-ended line, of [`Regex::Lines`]
	Lines(Box<dyn Iterator<Item = SedResult<Captures<'t>>> + 't>),
	/// The matches of a [`Regex::Gated`] whose gate does not match: none, or
	/// the error of the gate's search.
	Gated(Option<SedError>),
}

impl<'t> Iterator for CaptureMatches<'t> {
	type Item = SedResult<Captures<'t>>;

	fn next(&mut self) -> Option<Self::Item> {
		match self {
			CaptureMatches::Literal(iter) | CaptureMatches::Lines(iter) => iter.next(),
			CaptureMatches::Byte(iter) => iter.next(),
			CaptureMatches::Gated(error) => error.take().map(Err),
			CaptureMatches::Fancy(iter, offset) => match iter.next() {
				Some(Ok(caps)) => Some(Ok(Captures { groups: Groups::Fancy(caps), offset: *offset })),
				Some(Err(e)) => {
					Some(Err(SedError::new(2, format!("error retrieving RE captures: {e}"))))
				},
				None => None,
			},
		}
	}
}

/// The matches of a byte regex in `bytes`, each the longest at its start, as
/// GNU finds them: past an empty match the search goes on at the next byte,
/// and an empty match where the last match ended is none.
pub struct ByteMatches<'t> {
	re:           &'t ByteRegex,
	longest:      Option<&'t Longest>,
	bytes:        &'t [u8],
	/// Whether GNU searches the pattern a character at a time, so that it
	/// finds no match that starts inside a character
	by_char:      bool,
	/// Where `bytes` starts in the pattern space
	offset:       usize,
	at:           usize,
	previous_end: Option<usize>,
}

impl<'t> Iterator for ByteMatches<'t> {
	type Item = SedResult<Captures<'t>>;

	fn next(&mut self) -> Option<Self::Item> {
		while self.at <= self.bytes.len() {
			let caps = self.re.captures_at(self.bytes, self.at)?;
			let groups = Longest::groups(self.longest, self.bytes, caps);
			let found = groups.whole();
			self.at = found.end + usize::from(found.start == found.end);
			if found.start == found.end && self.previous_end == Some(found.end) {
				continue;
			}
			self.previous_end = Some(found.end);
			if self.by_char && !starts_char(self.bytes, found.start) {
				continue;
			}
			return Some(Ok(Captures { groups, offset: self.offset }));
		}
		None
	}
}

#[derive(Clone, Debug)]
/// Result type for RE capture get(n)
pub struct Match<'t> {
	start: usize,   // Match start
	end:   usize,   // Match end
	text:  &'t [u8], // Actual match, which need not be UTF-8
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

	/// The match in a pattern space where the searched text starts at `offset`.
	fn shifted(self, offset: usize) -> Self {
		Self { start: self.start + offset, end: self.end + offset, text: self.text }
	}
}

/// Provide interface compatible with Regex::Captures.
pub struct Captures<'t> {
	groups: Groups<'t>,
	/// Where the searched text starts in the pattern space: past a NUL for a
	/// line of [`Regex::Lines`], else 0.
	offset: usize,
}

/// The groups of a match, as the engine that found it gives them.
enum Groups<'t> {
	Literal(Match<'t>), // only group 0
	Byte(ByteCaptures<'t>),
	/// The groups of the longest match at the start of a byte regex's match,
	/// in the searched bytes
	Longest(LongestCaptures, &'t [u8]),
	Fancy(FancyCaptures<'t>),
}

impl Groups<'_> {
	/// Where the whole match spans the searched text.
	fn whole(&self) -> std::ops::Range<usize> {
		match self {
			Groups::Literal(m) => m.start..m.end,
			Groups::Byte(caps) => caps.get(0).expect("a match has group 0").range(),
			Groups::Longest(caps, _) => caps.get_match().expect("a match has group 0").range(),
			Groups::Fancy(caps) => caps.get(0).expect("a match has group 0").range(),
		}
	}
}

impl<'t> Captures<'t> {
	/// Get capture group at index `i`
	/// Returns Ok(None) if the group didn't match.
	/// Returns Err if UTF-8 conversion fails (in Byte variant).
	pub fn get(&self, i: usize) -> SedResult<Option<Match<'t>>> {
		let m = match &self.groups {
			Groups::Literal(m) => (i == 0).then(|| m.clone()),
			Groups::Byte(caps) => match caps.get(i) {
				Some(m) => Some(Match { start: m.start(), end: m.end(), text: m.as_bytes() }),
				None => None,
			},
			Groups::Longest(caps, bytes) => caps
				.get_group(i)
				.map(|span| Match { start: span.start, end: span.end, text: &bytes[span.range()] }),
			Groups::Fancy(caps) => {
				caps.get(i).map(|m| Match { start: m.start(), end: m.end(), text: m.as_str().as_bytes() })
			},
		};
		Ok(m.map(|m| m.shifted(self.offset)))
	}

	/// Return the number of capture groups (including group 0).
	pub fn len(&self) -> usize {
		match &self.groups {
			Groups::Literal(_) => 1,
			Groups::Byte(caps) => caps.len(),
			Groups::Longest(caps, _) => caps.group_len(),
			Groups::Fancy(caps) => caps.len(),
		}
	}

}

#[cfg(test)]
mod tests {
	use super::*;

	// FANCY_RE
	#[test]
	fn test_needs_fancy_re_matches() {
		let should_match = [
			r"(\w+):\1", // back-reference \1
		];

		for pat in &should_match {
			assert!(NEEDS_FANCY_RE.is_match(pat), "Expected NEEDS_FANCY_RE to match: {pat:?}");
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
			assert!(!NEEDS_FANCY_RE.is_match(pat), "Expected NEEDS_FANCY_RE to NOT match: {pat:?}");
		}
	}

	// NEEDS_RE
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
			assert!(NEEDS_RE.is_match(pat), "Expected NEEDS_RE to match: {pat:?}");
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
			assert!(!NEEDS_RE.is_match(pat), "Expected NEEDS_RE to NOT match: {pat:?}");
		}
	}

	// Regex::new
	#[test]
	fn assert_byte_selection() {
		let re = Regex::new(r"x*", None).unwrap();
		assert!(matches!(re, Regex::Byte(..)));
	}

	#[test]
	fn assert_fancy() {
		let re = Regex::new(r"(.)\1", None).unwrap();
		assert!(matches!(re, Regex::Fancy(..)));
	}

	#[test]
	fn assert_literal() {
		let re = Regex::new(r"x\.", None).unwrap();
		assert!(matches!(re, Regex::Literal(_)));
	}

	#[test]
	fn handles_invalid_regex_gracefully() {
		let err = Regex::new("(", None).unwrap_err().to_string();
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
		assert_eq!(found.2, "✓");
	}

	#[test]
	fn test_literal_matcher_find_location() {
		let matcher = LiteralMatcher::new("abc");
		let haystack = b"___abc___";
		let result = matcher.find(haystack);
		assert!(result.is_some());
		let (start, end, text) = result.unwrap();
		assert_eq!((start, end), (3, 6));
		assert_eq!(text, "abc");
	}

	#[test]
	fn test_literal_matcher_find_location_end() {
		let matcher = LiteralMatcher::new("abc$");
		let haystack = b"012abc";
		let result = matcher.find(haystack);
		assert!(result.is_some());
		let (start, end, text) = result.unwrap();
		assert_eq!((start, end), (3, 6));
		assert_eq!(text, "abc");
	}

	#[test]
	fn test_literal_matcher_iter_multiple() {
		let matcher = LiteralMatcher::new("test");
		let haystack = b"this test is a test of test matching";
		let matches: Vec<_> = matcher.iter(haystack).collect();
		assert_eq!(matches.len(), 3);

		let strings: Vec<_> = matches.iter().map(|(_, _, s)| *s).collect();
		assert_eq!(strings, ["test", "test", "test"]);
	}

	#[test]
	fn test_literal_matcher_iter_begin() {
		let matcher = LiteralMatcher::new("^test");
		let haystack = b"test is a test of test matching";
		let matches: Vec<_> = matcher.iter(haystack).collect();
		assert_eq!(matches.len(), 1);

		let strings: Vec<_> = matches.iter().map(|(_, _, s)| *s).collect();
		assert_eq!(strings, ["test"]);
	}

	#[test]
	fn test_literal_matcher_iter_end() {
		let matcher = LiteralMatcher::new("test$");
		let haystack = b"this test is a test of test";
		let matches: Vec<_> = matcher.iter(haystack).collect();
		assert_eq!(matches.len(), 1);

		let strings: Vec<_> = matches.iter().map(|(_, _, s)| *s).collect();
		assert_eq!(strings, ["test"]);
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

	#[test]
	fn leaves_malformed_flag_group_unchanged() {
		assert_eq!(ensure_dotall("(?iabc"), "(?iabc");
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
use pi_vfs::Permissions;
use pi_vfs::{BlockingFs, File, TempOptions};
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
	fs:                  BlockingFs,
	pub output:          OutputBuffer,
	/// The byte that ends a line written: NUL under -z, else the newline
	separator:           u8,
	pub in_place:        bool,
	pub in_place_suffix: Option<std::ffi::OsString>,
	pub follow_symlinks: bool,
	pub temp_file:       Option<TempFile>,
	pub original_path:   Option<PathBuf>,
}

impl InPlace {
	/// Create an in-place editing engine based on ProcessingContext.
	/// Depending on its settings it may or may not perform in-place
	/// editing, backup the original file, or follow symlinks.
	pub fn new_with_stdout(context: ProcessingContext, stdout: OpenFile, stdout_is_file: bool) -> Self {
		let separator = context.separator();
		Self {
			output: stdout_output(&stdout, stdout_is_file).with_separator(separator),
			separator,
			stdout,
			stdout_is_file,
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

	/// Return an OutputBuffer for outputting the edits to the specified file.
	/// The file may be a symbolic link, which will be processed according
	/// to the context specification.
	pub fn begin(&mut self, file_name: &Path) -> SedResult<&mut OutputBuffer> {
		let resolved = if self.follow_symlinks {
			self.fs
				.canonicalize(file_name)
				.map_err_context(|| format!("resolving symlink {}", file_name.quote()))?
		} else {
			file_name.to_path_buf()
		};
		self.begin_resolved(&resolved)
	}

	/// Return an OutputBuffer for outputting the edits to the specified file.
	/// The passed file name should have resolved symbolic links according
	/// to the context settings.
	fn begin_resolved(&mut self, file_name: &Path) -> SedResult<&mut OutputBuffer> {
		if !self.in_place {
			// One stdout for every input file: it carries the separator a
			// file's last record lacks (the newline, or the NUL under -z) to the
			// next record written, as GNU sed does.
			return Ok(&mut self.output);
		}

		let metadata = self.fs.metadata(file_name).map_err_context(|| {
			format!("error Reading metadata of {} for in-place edit", file_name.quote())
		})?;

		if !metadata.is_file() {
			return Err(SedError::new(
				2,
				format!("cannot in-place edit non-regular file {}", file_name.quote()),
			));
		}

		// URL-aware: the parent of `local://out` is `local://`, not `local:`.
		let dir = pi_vfs::parent_path(file_name).unwrap_or_else(|| Path::new("."));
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
		self.output = OutputBuffer::new(Box::new(writer), false).with_separator(self.separator);
		self.temp_file = Some(temp_file);
		self.original_path = Some(file_name.to_path_buf());

		Ok(&mut self.output)
	}

	/// Finish (potentially in-place) editing.
	pub fn end(&mut self) -> SedResult<()> {
		self.output.write_out()?;

		if !self.in_place {
			return Ok(());
		}

		let orig = self.original_path.take().expect("original_path unset");
		// Every early return below drops `temp`, removing the temporary file.
		let mut temp = self.temp_file.take().expect("temp_file unset");

		// Release the output's handle, then close the last one to surface
		// deferred write errors before the file replaces the original.
		self.output = stdout_output(&self.stdout, self.stdout_is_file).with_separator(self.separator);
		temp.close()
			.map_err_context(|| format!("error writing temporary file {}", temp.path.quote()))?;

		// Backup original if suffix is provided
		if let Some(suffix) = &self.in_place_suffix {
			let file_name = pi_vfs::file_name(&orig).expect("Missing file name for backup");
			let mut backup_name = file_name.to_os_string();
			backup_name.push(suffix);
			let backup_path = pi_vfs::with_file_name(&orig, backup_name);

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

	/// The last flush of stdout, after every `w` file is closed, as GNU sed
	/// flushes its stdout at exit: fails with any write to it that failed.
	pub fn finish(&mut self) -> SedResult<()> {
		Ok(self.output.flush()?)
	}
}

/// Sed's standard output, line-buffered unless it is a regular file, which
/// fails where GNU sed's would.
fn stdout_output(stdout: &OpenFile, stdout_is_file: bool) -> OutputBuffer {
	OutputBuffer::stdout(Box::new(stdout.clone()), !stdout_is_file)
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
		let buf = inplace.begin(file.path()).unwrap();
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
		ctx.in_place_suffix = Some(".bak".into());

		let mut inplace = InPlace::new(ctx);
		let buf = inplace.begin(file.path()).unwrap();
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
		let buf = inplace.begin(link.path()).unwrap();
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
		let buf = inplace.begin(link.path()).unwrap();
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
		let _buf = inplace.begin(Path::new("fake.txt")).unwrap();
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
	fmt::{self, Display},
	io::{self, BufWriter, Write},
	path::{Path, PathBuf},
	rc::Rc,
};

use crate::openfile::{DescriptorPath, OpenFile, STDERR_FD, STDOUT_FD};
use pi_vfs::{File, OpenOptions};
use crate::host::{Host, ShellPaths};
use crate::sed::fast_io::{OutputBuffer, STDIO_BUFFER};

use uucore::display::Quotable;
use crate::sed::error_handling::{SedError, SedResult};

use crate::sed::error_handling::{ScriptLocation, runtime_error};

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
	/// Another name for this invocation's stdout or stderr, as `/dev/fd/1`
	/// or `//dev/stdout`: GNU sed opens it as a file of its own, with a
	/// buffer of its own, which takes the stream at the first line written.
	Descriptor { fd: i32, stream: Option<Stream> },
	/// A file already closed: by [`flush_all`], which writes what it buffered
	/// first, or by [`discard`], which drops it.
	Closed,
}

/// A buffer of its own over this invocation's stdout or stderr.
struct Stream(BufWriter<OpenFile>);

impl fmt::Debug for Stream {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str("Stream")
	}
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

	fn new(file: File) -> Self {
		let block = block_size(file.metadata().ok().and_then(|meta| meta.blksize()));
		Self { file, buffer: Vec::with_capacity(block), block }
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
	pub path:        PathBuf,
	target:          Target,
	location:        ScriptLocation,
	/// The last line written lacked its separator (the newline, or the NUL
	/// under -z), which GNU sed writes only before the next line written to
	/// the same file.
	missing_newline: bool,
}

impl NamedWriter {
	/// The writer of the file `path` names: the one an earlier `w` opened for
	/// the same name as spelled, as GNU sed keeps one for each name, or a new
	/// writer of the truncated file, registered for flushing.
	///
	/// `paths` resolves `path` the way the shell would open it and supplies
	/// the filesystem that opens it.
	pub fn new(
		path: PathBuf,
		paths: &ShellPaths,
		location: ScriptLocation,
	) -> SedResult<Rc<RefCell<Self>>> {
		let name = path.as_os_str();
		let opened = FLUSH_LIST.with(|list| {
			list.borrow().iter().find(|writer| writer.borrow().path.as_os_str() == name).cloned()
		});
		if let Some(writer) = opened {
			return Ok(writer);
		}

		let target = match (path.to_str(), DescriptorPath::parse(&path)) {
			(Some("/dev/stdout"), _) => Target::Stdout,
			(Some("/dev/stderr"), _) => Target::Stderr,
			(_, Some(DescriptorPath::Fd(fd @ (STDOUT_FD | STDERR_FD)))) => {
				Target::Descriptor { fd, stream: None }
			},
			_ => {
				let file = paths
					.fs()
					.open_with(
						paths.resolve(&path),
						OpenOptions::new().create(true).write(true).truncate(true),
					)
					.map_err(|e| {
						runtime_error::<()>(&location, format!("creating file {}: {}", path.quote(), e))
							.unwrap_err()
					})?;
				Target::File(BlockWriter::new(file))
			},
		};

		let writer =
			Rc::new(RefCell::new(NamedWriter { path, target, location, missing_newline: false }));

		FLUSH_LIST.with(|list| list.borrow_mut().push(Rc::clone(&writer)));
		Ok(writer)
	}

	/// Write a line to the file, ended by `separator` (the newline, or the
	/// NUL under -z) if `has_newline`. A write to a file or to stdout fails as
	/// GNU sed reports it.
	///
	/// `output` is sed's current output: stdout, or the temporary file under
	/// `-i`, in which case `/dev/stdout` still means the real stdout.
	pub fn write_line(
		&mut self,
		line: &str,
		has_newline: bool,
		separator: u8,
		output: &mut OutputBuffer,
		in_place: bool,
		host: &mut Host,
	) -> SedResult<()> {
		let line = line.as_bytes();
		let missing_newline = std::mem::replace(&mut self.missing_newline, !has_newline);
		let name = self.path.display();
		let (location, path) = (&self.location, &self.path);
		match &mut self.target {
			Target::File(writer) => write_items(
				|item| writer.write_all(item).map_err(|error| failed_write(item, &name, &error)),
				line,
				missing_newline,
				has_newline,
				separator,
			),
			Target::Descriptor { fd, stream } => {
				let stream = stream.get_or_insert_with(|| {
					let file = if *fd == STDOUT_FD { host.stdout_clone() } else { host.stderr_clone() };
					Stream(BufWriter::with_capacity(STDIO_BUFFER, file))
				});
				write_items(
					|item| stream.0.write_all(item).map_err(|error| failed_write(item, &name, &error)),
					line,
					missing_newline,
					has_newline,
					separator,
				)
			},
			Target::Stdout if in_place => write_items(
				|item| host.stdout.write_all(item).map_err(|e| write_error(location, path, e)),
				line,
				missing_newline,
				has_newline,
				separator,
			),
			// Sed's stdout fails as GNU sed's does already.
			Target::Stdout => write_items(
				|item| Ok(output.write_raw(item)?),
				line,
				missing_newline,
				has_newline,
				separator,
			),
			Target::Stderr => write_items(
				|item| host.stderr.write_all(item).map_err(|e| write_error(location, path, e)),
				line,
				missing_newline,
				has_newline,
				separator,
			),
			Target::Closed => {
				Err(write_error(location, path, std::io::Error::other("file already closed")))
			},
		}
	}

	/// Flush the writer and close its file, returning a descriptive error.
	///
	/// Closing explicitly surfaces errors a filesystem provider reports only
	/// when the handle closes, which dropping it would discard.
	pub fn close(&mut self) -> SedResult<()> {
		let closed = match std::mem::replace(&mut self.target, Target::Closed) {
			Target::File(writer) => writer.close(),
			Target::Descriptor { stream: Some(mut stream), .. } => stream.0.flush(),
			other => {
				self.target = other;
				return Ok(());
			},
		};
		closed.map_err(|e| write_error(&self.location, &self.path, e))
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

/// The error of a write to the file `path` that failed, at the command's
/// `location`.
fn write_error(location: &ScriptLocation, path: &Path, error: impl Display) -> SedError {
	runtime_error::<()>(location, format!("writing to file {}: {error}", path.quote())).unwrap_err()
}

/// Write `line` after the separator the previous line lacked, if it did, and
/// with its own separator (the newline, or the NUL under -z) if it has one:
/// GNU sed writes each as an item of its own, and reports the one that failed.
fn write_items(
	mut put: impl FnMut(&[u8]) -> SedResult<()>,
	line: &[u8],
	missing_newline: bool,
	has_newline: bool,
	separator: u8,
) -> SedResult<()> {
	if missing_newline {
		put(&[separator])?;
	}
	put(line)?;
	if has_newline {
		put(&[separator])?;
	}
	Ok(())
}

/// GNU sed's failure of a write of `item` to the file `name`: `couldn't
/// write 4 items to F`.
fn failed_write(item: &[u8], name: &dyn Display, error: &std::io::Error) -> SedError {
	SedError::failed(format_args!("couldn't write {} items to {name}", item.len()), error)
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
	impl pi_vfs::FileHandle for ShortThenFailing {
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

		async fn metadata(&self) -> io::Result<pi_vfs::Metadata> {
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
		let mut writer = BlockWriter::new(File::from_handle(ShortThenFailing {
			taken:  std::sync::Arc::clone(&taken),
			writes: std::sync::atomic::AtomicUsize::new(0),
			short:  1000,
		}));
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

use std::{borrow::Cow, cell::RefCell, io, path::PathBuf, process::Command as ProcessCommand, rc::Rc};

use pi_vfs::BlockingFs;
use uucore::display::Quotable;

use crate::host::Host;
use crate::sed::error_handling::{IoContext, SedResult};

use crate::sed::{
	command::{
		Address, AppendElement, Command, CommandData, InputAction, ProcessingContext, RangeState,
		Transliteration, units,
	},
	error_handling::{ScriptLocation, input_runtime_error},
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

/// Return true if the passed address matches the current I/O context; `$`
/// looks into the `later` operands (see [`is_last_line`]).
fn match_address(
	addr: &Address,
	reader: &mut LineReader,
	later: &mut Inputs,
	host: &mut Host,
	pattern: &mut IOChunk,
	context: &mut ProcessingContext,
	location: &ScriptLocation,
) -> SedResult<bool> {
	match addr {
		Address::Re(re) => {
			let regex = re_or_saved_re(re.as_ref(), None, RegexUser::Address, context, location)?;
			match regex.is_match(pattern) {
				Ok(result) => Ok(result),
				Err(e) => input_runtime_error(location, context, e.to_string()),
			}
		},

		Address::Line(lineno) => Ok(context.line_number == *lineno),

		Address::Step(first, step) => {
			let linenum = context.line_number;
			Ok(linenum >= *first && (linenum - first).is_multiple_of(*step))
		},

		Address::Last => is_last_line(reader, later, host, context),

		Address::RelLine(_) | Address::StepEnd(_) => panic!("a range end used as an address"),
	}
}

/// How a command's addresses select the current line.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Selection {
	/// The command does not run.
	No,
	/// The command runs.
	Yes,
	/// The command runs on the last line of its range.
	RangeEnd,
}

/// Return how the command's addresses and `!` select the current line, and
/// move its range on, as GNU sed does:
/// - A range starts on a line its first address matches. One whose first
///   address is a line number starts on the first line at or past it that
///   the command sees, unless that line is past a line-number end, and selects
///   lines once.
/// - On the line it starts, a range ends where its end is a line number at or
///   before that line, `+0` or `~0`, or `$` or a `first~step` that matches
///   it. A regex end is first tested on the next line.
/// - `+N` ends the range N lines past the line it started on, and `~N` on the
///   next line past it that is a multiple of N. A line-number end the
///   command passed without seeing it ends the range on a line it does not
///   select; a passed `+N` or `~N` end selects it.
fn applies(
	command: &mut Command,
	reader: &mut LineReader,
	later: &mut Inputs,
	host: &mut Host,
	pattern: &mut IOChunk,
	context: &mut ProcessingContext,
) -> SedResult<Selection> {
	let line = context.line_number;
	let Command { addr1, addr2, range, non_select, location, .. } = command;
	let selection = match (addr1.as_ref(), addr2.as_ref()) {
		(None, _) => Selection::Yes,
		(Some(addr1), None) => {
			if match_address(addr1, reader, later, host, pattern, context, location)? {
				Selection::Yes
			} else {
				Selection::No
			}
		},
		(Some(addr1), Some(addr2)) => match *range {
			RangeState::Closed => Selection::No,
			RangeState::Active { end } => {
				let (selected, ends) = match end {
					Some(end) if line > end && matches!(addr2, Address::Line(_)) => (false, true),
					Some(end) => (true, line >= end),
					None => (true, match_address(addr2, reader, later, host, pattern, context, location)?),
				};
				if ends {
					*range = range_done(addr1);
				}
				match (selected, ends) {
					(false, _) => Selection::No,
					(true, false) => Selection::Yes,
					(true, true) => Selection::RangeEnd,
				}
			},
			RangeState::Idle => {
				let starts = match addr1 {
					Address::Line(n) => {
						line == *n || (line > *n && !matches!(addr2, Address::Line(end) if *end < line))
					},
					_ => match_address(addr1, reader, later, host, pattern, context, location)?,
				};
				if starts {
					// Line numbers wrap as GNU's do.
					let end = match addr2 {
						Address::Line(end) if *end > line => Some(*end),
						Address::RelLine(n) if *n > 0 => Some(line.wrapping_add(*n)),
						Address::StepEnd(n) if *n > 0 => Some((line / *n + 1).wrapping_mul(*n)),
						_ => None,
					};
					let ends_here = match addr2 {
						Address::Line(_) | Address::RelLine(_) | Address::StepEnd(_) => end.is_none(),
						Address::Re(_) => false,
						Address::Last | Address::Step(..) => {
							match_address(addr2, reader, later, host, pattern, context, location)?
						},
					};
					if ends_here {
						*range = range_done(addr1);
						Selection::RangeEnd
					} else {
						*range = RangeState::Active { end };
						Selection::Yes
					}
				} else {
					Selection::No
				}
			},
		},
	};
	Ok(match (*non_select, selection) {
		(false, selection) => selection,
		(true, Selection::No) => Selection::Yes,
		(true, _) => Selection::No,
	})
}

/// The state of a range that ended: one whose first address is a line number
/// does not start again in the same input.
fn range_done(addr1: &Address) -> RangeState {
	if matches!(addr1, Address::Line(_)) { RangeState::Closed } else { RangeState::Idle }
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

/// What reads an RE, which decides the form a reused `s` pattern takes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RegexUser {
	Address,
	Substitution,
}

/// Return a reference to the current or the saved RE if the RE is None, the
/// saved RE as `user` reads it. Update the saved RE to RE, and its form for a
/// reusing address to `addr_regex`, the `Substitution::addr_regex` of an `s`.
fn re_or_saved_re<'a>(
	regex: Option<&Rc<Regex>>,
	addr_regex: Option<&Rc<Regex>>,
	user: RegexUser,
	context: &'a mut ProcessingContext,
	location: &ScriptLocation,
) -> SedResult<&'a Regex> {
	if let Some(re) = regex {
		// Share the compiled RE rather than cloning it: a cloned `Regex` gets a
		// fresh, empty match cache, so every line would rebuild it from scratch.
		if !context.saved_regex.as_ref().is_some_and(|saved| Rc::ptr_eq(saved, re)) {
			context.saved_regex = Some(Rc::clone(re));
			context.saved_addr_regex = addr_regex.cloned();
		}
		// Return a reference into context.saved_regex.
		Ok(context.saved_regex.as_deref().unwrap())
	} else if user == RegexUser::Address
		&& let Some(saved_re) = context.saved_addr_regex.as_deref()
	{
		Ok(saved_re)
	} else if let Some(saved_re) = context.saved_regex.as_deref() {
		// We already have one: just borrow it.
		Ok(saved_re)
	} else {
		input_runtime_error(location, context, "no previous regular expression")
	}
}

#[cfg(unix)]
fn shell_command(cmd: &str, host: &Host) -> io::Result<ProcessCommand> {
	let mut c = ProcessCommand::new("sh");
	c.arg("-c").arg(cmd);
	// `output()` captures the child's stdio instead of inheriting the TUI's.
	c.current_dir(host.native_cwd()?);
	c.env_clear().envs(host.env_os());
	// On Linux `sh` gets the OOM adjustment of tool processes.
	crate::host::tool_process(&mut c, None, crate::host::ToolEnv::Cleared);
	Ok(c)
}

#[cfg(windows)]
fn shell_command(cmd: &str, host: &Host) -> io::Result<ProcessCommand> {
	let mut c = ProcessCommand::new("cmd.exe");
	c.arg("/C").arg(cmd);
	c.current_dir(host.native_cwd()?);
	c.env_clear().envs(host.env());
	Ok(c)
}

// Fallback if the target OS is neither Windows nor UNIX-like
#[cfg(not(any(unix, windows)))]
fn shell_command(_cmd: &str, _host: &Host) -> io::Result<ProcessCommand> {
	Err(pi_vfs::unsupported("the 'e' substitute flag requires a platform shell"))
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

	let mut count = 0;
	let mut last_end = 0;
	// Bytes: an empty match inside a character parts it, as in GNU sed.
	let mut result: Vec<u8> = Vec::new();
	let mut replaced = false;

	let mut text: Option<&[u8]> = None;

	// --posix checks no group reference.
	let posix = context.posix;
	// In a UTF-8 locale a reusing address of a pattern `utf8_reads_as_s`
	// names reads the pattern as `s` does.
	let addr_regex = sub.addr_regex.as_ref().filter(|_| {
		!sub.addr_utf8 || !*context.utf8_ctype.get_or_insert_with(|| crate::locale::ctype_is_utf8(host))
	});
	let regex = re_or_saved_re(
		sub.regex.as_ref(),
		addr_regex,
		RegexUser::Substitution,
		context,
		&command.location,
	)?;

	// The following let block allows a common input_runtime_error to be
	// called once in all cases, and most importantly, to finish the regex
	// mutable borrowing of context, so as to reuse context in the error call.
	let subst_result = match (sub.occurrence, sub.replacement.max_group_number) {
		(1, 0) => {
			// Example: s/foo/bar/: find() is enough.
			match regex.find(pattern) {
				Err(e) => Err(e),
				Ok(Some(m)) => {
					text = Some(pattern.as_bytes());
					result.extend_from_slice(&text.unwrap()[last_end..m.start()]);

					let replacement = sub.replacement.apply_match(&m);
					result.extend_from_slice(&replacement);
					replaced = true;
					last_end = m.end();
					Ok(())
				},
				Ok(None) => Ok(()), // No match
			}
		},

		(1, _) => {
			// Example: s/\(.\)\(.\)/\2\1/: captures() is enough.
			match regex.captures(pattern) {
				Err(e) => Err(e),
				Ok(Some(caps)) => {
					let m = caps.get(0)?.unwrap();
					text = Some(pattern.as_bytes());
					result.extend_from_slice(&text.unwrap()[last_end..m.start()]);

					let replacement = sub.replacement.apply_captures(command, &caps, posix)?;
					result.extend_from_slice(&replacement);
					replaced = true;
					last_end = m.end();
					Ok(())
				},
				Ok(None) => Ok(()), // No match
			}
		},

		(..) => {
			// Example: s/(.)(.)/\2\1/3: captures_iter() is needed.
			// Iterate over multiple captures of the RE in the pattern.
			'captures: {
				for caps_result in regex.captures_iter(pattern)? {
					let caps = match caps_result {
						Ok(caps) => caps,
						Err(e) => break 'captures Err(e),
					};
					count += 1;

					let m = caps.get(0)?.unwrap();

					// Always write the unmatched text before this match.
					if text.is_none() {
						text = Some(pattern.as_bytes());
					}
					result.extend_from_slice(&text.unwrap()[last_end..m.start()]);

					if sub.occurrence == 0 || count == sub.occurrence {
						let replacement = sub.replacement.apply_captures(command, &caps, posix)?;
						result.extend_from_slice(&replacement);
						replaced = true;
					} else {
						// Not the target match — leave the match unchanged.
						result.extend_from_slice(m.as_bytes());
					}

					last_end = m.end();

					// Early exit if only a specific occurrence,
					// (likely 1) needed replacing.
					if count == sub.occurrence {
						break 'captures Ok(());
					}
				}
				break 'captures Ok(());
			}
		},
	};

	// Handle errors.
	if let Err(e) = subst_result {
		return input_runtime_error(&command.location, context, e.to_string());
	}

	// Handle substitution success.
	if replaced {
		result.extend_from_slice(&text.unwrap()[last_end..]);

		pattern.set_bytes(result, pattern.is_newline_terminated());

		// Execute the pattern space as a shell command if the 'e' flag is set
		if sub.execute {
			let cmd_str = pattern.as_str()?.to_string();
			let output_bytes = shell_command(&cmd_str, host).and_then(|mut command| command.output()).map_err(|e| {
				input_runtime_error::<()>(
					&command.location,
					context,
					format!("failed to execute shell command: {e}"),
				)
				.unwrap_err()
			})?;
			let mut shell_out = String::from_utf8_lossy_owned(output_bytes.stdout);
			// Strip one record separator, the newline or the NUL under -z, as
			// GNU sed does; a carriage return stays. cmd.exe ends its lines
			// with CRLF.
			let separator = char::from(context.separator());
			if cfg!(windows) && separator == '\n' && shell_out.ends_with("\r\n") {
				shell_out.truncate(shell_out.len() - 2);
			} else if shell_out.ends_with(separator) {
				shell_out.pop();
			}
			pattern.set_to_string(shell_out, pattern.is_newline_terminated());
		}

		if sub.print_flag {
			write_chunk(output, context, pattern)?;
		}

		// Write to file if needed.
		if let Some(writer) = &sub.write_file {
			let (line, has_newline) = (pattern.as_str()?, pattern.is_newline_terminated());
			let mut writer = writer.borrow_mut();
			let separator = context.separator();
			writer.write_line(line, has_newline, separator, output, context.in_place, host)?;
		}
		context.substitution_made = true;
	}

	Ok(())
}

/// Apply the specified transliteration in the provided pattern space, read
/// by the units of a UTF-8 locale (`utf8`) or the C locale.
fn transliterate(pattern: &mut IOChunk, trans: &Transliteration, utf8: bool) {
	let bytes = pattern.as_bytes();
	let mut result = Vec::new();
	let mut replaced = false;
	let mut start = 0;
	let mut last_end = 0;
	for unit in units(bytes, utf8) {
		let end = start + unit.as_bytes().len();
		let mapped = trans.lookup(unit);
		if mapped != unit {
			if !replaced {
				result.reserve(bytes.len());
				replaced = true;
			}
			result.extend_from_slice(&bytes[last_end..start]);
			result.extend_from_slice(mapped.as_bytes());
			last_end = end;
		}
		start = end;
	}

	// Lazy replace.
	if replaced {
		result.extend_from_slice(&bytes[last_end..]);
		pattern.set_bytes(result, pattern.is_newline_terminated());
	}
}

/// Output any data queued for output at the end of the cycle.
fn flush_appends(output: &mut OutputBuffer, context: &mut ProcessingContext) -> SedResult<()> {
	for elem in &context.append_elements {
		match elem {
			AppendElement::Text(text) => {
				// The text of `a` ends with its own newline, also under -z.
				output.write_text(&**text)?;
			},
			AppendElement::Path(path) => {
				// The newline the output lacks comes first, also for a file
				// that cannot be read.
				output.flush_pending_newline()?;
				output.copy_file(context.paths.fs(), path)?;
			},
		}
	}
	context.append_elements.clear();
	Ok(())
}

/// List the passed pattern space in unambiguous form. As GNU sed does, in the
/// C and the C.UTF-8 locale alike, each byte that is not printable ASCII is an
/// escape: a character of several bytes is the octal escape of each (`é` is
/// `\303\251`), and a newline of the pattern space is `\n`. A `max_width` of 0
/// folds nothing.
fn list(output: &mut OutputBuffer, line: &IOChunk, max_width: usize) -> SedResult<()> {
	// Special case for an empty pattern space
	if line.is_empty() {
		if line.is_newline_terminated() {
			output.write_str("$\n")?;
		}
		return Ok(());
	}

	let mut buff = String::new();
	let mut line_width = 0;

	for &byte in line.as_bytes() {
		let mut char_buff = [0u8; 1];
		let out_str: Cow<str> = match byte {
			b'\x07' => Cow::Borrowed(r"\a"),
			b'\x08' => Cow::Borrowed(r"\b"),
			b'\x0b' => Cow::Borrowed(r"\v"),
			b'\x0c' => Cow::Borrowed(r"\f"),
			b'\n' => Cow::Borrowed(r"\n"),
			b'\\' => Cow::Borrowed(r"\\"),
			b'\r' => Cow::Borrowed(r"\r"),
			b'\t' => Cow::Borrowed(r"\t"),
			b' '..=b'~' => Cow::Borrowed(char::from(byte).encode_utf8(&mut char_buff)),
			_ => Cow::Owned(format!("\\{byte:03o}")),
		};

		// See if folding is required before adding out_str and terminator.
		let out_len = out_str.len();
		if max_width > 0 && line_width + out_len + 1 > max_width {
			buff.push_str("\\\n");
			output.write_str(&buff)?;
			line_width = 0;
			buff.clear();
		}
		buff.push_str(out_str.as_ref());
		line_width += out_len;
	}

	buff.push_str("$\n");
	output.write_str(buff)?;
	Ok(())
}

/// Handle address 0 read at the beginning of each file.
fn process_address_0(
	commands: Option<Rc<RefCell<Command>>>,
	output: &mut OutputBuffer,
	fs: &BlockingFs,
) -> SedResult<()> {
	// Prescan for zero-address which must produce output
	// before any input line is read.
	{
		let mut current = commands;
		while let Some(cmd_rc) = current {
			let next = {
				let cmd = cmd_rc.borrow();

				if cmd.code == 'r' && matches!(cmd.addr1, Some(Address::Line(0))) && cmd.addr2.is_none()
				{
					let path = extract_variant!(cmd, Path);
					output.copy_file(fs, path)?;
				}

				cmd.next.clone()
			};
			current = next;
		}
	}
	Ok(())
}

#[allow(clippy::cognitive_complexity)]
/// Process a single input file; `$`, `n` and `N` look past its last line into
/// the `later` operands.
fn process_file(
	commands: Option<Rc<RefCell<Command>>>,
	reader: &mut LineReader,
	later: &mut Inputs,
	output: &mut OutputBuffer,
	context: &mut ProcessingContext,
	host: &mut Host,
) -> SedResult<()> {
	process_address_0(commands.clone(), output, context.paths.fs())?;

	// Loop over the input lines as pattern space.
	'lines: while let Some(mut pattern) = reader.get_line()? {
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
					// `N` joins the lines with the record separator, a NUL under -z.
					combined_lines.push(char::from(context.separator()));
					combined_lines.push_str(pattern.as_str()?);

					pattern.set_to_string(combined_lines, pattern.is_newline_terminated());
				}
				action.next_command
			} else {
				// Start from the script top.
				commands.clone()
			};

		// Loop over script commands.
		while let Some(command_rc) = current.take() {
			let mut command = command_rc.borrow_mut();

			let selection = applies(&mut command, reader, later, host, &mut pattern, context)?;
			if selection == Selection::No {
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
					// Write the text to standard output at a later point.
					let text = extract_variant!(command, Text);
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
					// Replace the pattern space with the text where the range
					// ends and start the next cycle. As in GNU sed, a `c` with
					// one address, or a negated one, writes it on each line it
					// runs on, and one on a range the input ends inside writes
					// none.
					pattern.clear();
					if command.addr2.is_none() || command.non_select || selection == Selection::RangeEnd
					{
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
				'D' => {
					// Delete up to \n and start a new cycle without new input.
					if let Some(pos) = pattern.as_str()?.find('\n') {
						let (s, _) = pattern.fields_mut()?;
						s.drain(..=pos);
						current.clone_from(&commands);
						continue;
					}
					// Same as d
					pattern.clear();
					break;
				},
				'g' => {
					// Replace pattern with the contents of the hold space.
					pattern.set_to_string(context.hold.content.clone(), context.hold.has_newline);
				},
				'G' => {
					// Append to pattern \n followed by hold space contents.
					let (pat_content, pat_has_newline) = pattern.fields_mut()?;
					pat_content.push('\n');
					pat_content.push_str(&context.hold.content);
					*pat_has_newline = context.hold.has_newline;
				},
				'h' => {
					// Replace hold with the contents of the pattern space, reusing
					// the hold buffer.
					let content = pattern.as_str()?;
					context.hold.content.clear();
					context.hold.content.push_str(content);
					context.hold.has_newline = pattern.is_newline_terminated();
				},
				'H' => {
					// Append to hold \n followed by pattern space contents.
					context.hold.content.push('\n');
					context.hold.content.push_str(pattern.as_str()?);
					context.hold.has_newline = pattern.is_newline_terminated();
				},
				'i' => {
					// Write text to standard output.
					let text = extract_variant!(command, Text);
					output.write_script_text(text)?;
				},
				'l' => {
					let width = *extract_variant!(command, Number);
					list(output, &pattern, width)?;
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
					if is_last_line(reader, later, host, context)? {
						pattern.clear();
						break;
					}
					// Go on with the next command once the next line is read in
					// its place, as for `N`; the queued text comes before it.
					flush_appends(output, context)?;
					context.input_action =
						Some(InputAction { next_command: command.next.clone(), prepend: None });
					continue 'lines;
				},
				'N' => {
					// With no next line GNU sed ends the script: the pattern
					// space is printed as it is, then the text `a` or `r`
					// queued.
					if is_last_line(reader, later, host, context)? {
						break;
					}
					flush_appends(output, context)?;
					// Append to pattern `\n` and the next line
					// Rather than reading input here, which would result
					// in a double borrow on reader, modify the action
					// to perform when the next line is read. This cycle's
					// `pattern` is discarded, so move its buffer instead of
					// copying the accumulated pattern space each time.
					context.input_action = Some(InputAction {
						next_command: command.next.clone(),
						prepend:      Some(std::mem::take(pattern.fields_mut()?.0)),
					});
					continue 'lines;
				},
				'p' => {
					write_chunk(output, context, &pattern)?;
				},
				'P' => {
					let line = pattern.as_str()?;
					if let Some(pos) = line.find('\n') {
						output.write_str(&line[..=pos])?;
					} else {
						write_chunk(output, context, &pattern)?;
					}
				},
				'q' => {
					// Quit after printing the pattern space.
					host.fail(*extract_variant!(command, Number) as i32);
					context.stop_processing = true;
					break;
				},
				'Q' => {
					// Quit at once: no pattern space, no text `a` or `r`
					// queued, and no newline the last line written lacks.
					host.fail(*extract_variant!(command, Number) as i32);
					context.stop_processing = true;
					break 'lines;
				},
				'r' => {
					// Copy the file to standard output at a later point.
					let path = extract_variant!(command, Path);
					context
						.append_elements
						.push(AppendElement::Path(path.clone()));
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
					let (line, has_newline) = (pattern.as_str()?, pattern.is_newline_terminated());
					let mut writer = writer.borrow_mut();
					let separator = context.separator();
					writer.write_line(line, has_newline, separator, output, context.in_place, host)?;
				},
				'x' => {
					// Exchange the contents of the pattern and hold spaces.
					let (pat_content, pat_has_newline) = pattern.fields_mut()?;

					// Swap newline if hold space is logically non-empty.
					if !context.hold.content.is_empty() || context.hold.has_newline {
						std::mem::swap(pat_has_newline, &mut context.hold.has_newline);
					}
					std::mem::swap(pat_content, &mut context.hold.content);
				},
				'y' => {
					let trans = extract_variant!(command, Transliteration);
					transliterate(&mut pattern, trans, context.y_utf8);
				},
				'z' => {
					// Clear the pattern contents, but preserve newline state
					// so automatic printing still emits an empty record.
					let (pat_content, _) = pattern.fields_mut()?;
					pat_content.clear();
				},
				':' => {
					// Branch target; do nothing.
				},
				'=' => {
					// Output current line number.
					output.write_str(format!("{}\n", context.line_number))?;
				},
				// The compilation should supply only valid codes.
				_ => panic!("invalid command code"),
			} // match
			// Advance to next command.
			current.clone_from(&command.next);
		}

		if !context.quiet {
			write_chunk(output, context, &pattern)?;
		}

		flush_appends(output, context)?;

		if context.stop_processing {
			// `q` ends the last line written, as GNU sed does.
			output.flush_pending_newline()?;
			break;
		}
	}

	Ok(())
}

/// Mark all address ranges non-active (and 0-starting ones as active), and
/// let each start again: waiting for their first address, and those from
/// line 0 already selecting.
fn reset_latched_address_ranges(range_commands: &mut [Rc<RefCell<Command>>]) {
	for cmd_rc in range_commands.iter() {
		let mut cmd = cmd_rc.borrow_mut();
		cmd.range = if matches!(cmd.addr1, Some(Address::Line(0))) {
			RangeState::Active { end: None }
		} else {
			RangeState::Idle
		};
	}
}

/// Whether the line just read is the last one. As in GNU sed, that is the
/// last line of the last input in which a read finds a line, so an empty
/// file, `/dev/null`, an empty pipe or a directory after it hides nothing
/// (`$`, `n` and `N` look past them); under -s each input is on its own.
fn is_last_line(
	reader: &mut LineReader,
	later: &mut Inputs,
	host: &mut Host,
	context: &ProcessingContext,
) -> SedResult<bool> {
	Ok(reader.last_line()? && (context.separate || !later.holds_line(host, context)?))
}

/// The input operands after the one being read, opened one at a time.
struct Inputs<'p> {
	paths: std::slice::Iter<'p, PathBuf>,
	/// The operands that `$`, `n` or `N` looked into, in order: each opened,
	/// its bytes read so far buffered for its own reading, or one that failed
	/// to open, left for [`Inputs::take_next`] to report.
	ahead: std::collections::VecDeque<(&'p PathBuf, Option<LineReader<'static>>)>,
}

impl<'p> Inputs<'p> {
	/// The next operand to read, opened. One that cannot be opened ends the
	/// run, as before.
	fn take_next(
		&mut self,
		host: &mut Host,
		context: &ProcessingContext,
	) -> SedResult<Option<(&'p PathBuf, LineReader<'static>)>> {
		let (path, reader) = match self.ahead.pop_front() {
			Some(next) => next,
			None => match self.paths.next() {
				Some(path) => (path, None),
				None => return Ok(None),
			},
		};
		let reader = match reader {
			Some(reader) => reader,
			None => LineReader::open_with_host(path, host, context.separator())
				.map_err_context(|| format!("error opening input file {}", path.quote()))?,
		};
		Ok(Some((path, reader)))
	}

	/// Return true if a later operand holds a line. Each one is read until a
	/// read finds a byte; an operand where it finds none, or a directory, is
	/// passed as empty, and so is one that cannot be opened, as in GNU sed,
	/// whose error comes when it is reached. One that cannot be read is taken
	/// to hold a line.
	fn holds_line(&mut self, host: &mut Host, context: &ProcessingContext) -> SedResult<bool> {
		let mut at = 0;
		loop {
			if at == self.ahead.len() {
				let Some(path) = self.paths.next() else {
					return Ok(false);
				};
				self.ahead.push_back((path, None));
			}
			let (path, reader) = &mut self.ahead[at];
			if reader.is_none() {
				match LineReader::open_with_host(*path, host, context.separator()) {
					Ok(opened) => *reader = Some(opened),
					Err(_) => {
						at += 1;
						continue;
					},
				}
			}
			match reader.as_mut().expect("a reader opened above").last_line() {
				Ok(false) => return Ok(true),
				Ok(true) => drop(self.ahead.remove(at)),
				Err(e) if e.kind() == io::ErrorKind::IsADirectory => drop(self.ahead.remove(at)),
				Err(_) => return Ok(true),
			}
		}
	}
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
	let mut later = Inputs { paths: files.iter(), ahead: std::collections::VecDeque::new() };
	let mut first = true;

	while let Some((path, mut reader)) = later.take_next(host, context)? {
		let resolved_path = host.resolve(path);
		let output = in_place.begin(&resolved_path)?;

		if context.separate || first {
			first = false;
			context.line_number = 0;
			reset_latched_address_ranges(&mut context.range_commands);

			// Reset hold space for separate file processing
			context.hold.content.clear();
			context.hold.has_newline = true;
		}

		context.input_name = path.quote().to_string();
		process_file(commands.clone(), &mut reader, &mut later, output, context, host)?;

		// Handle any N command remains where no later operand holds a line;
		// `n` printed its pattern space already.
		if !context.separate
			&& !context.quiet
			&& context.input_action.is_some()
			&& !later.holds_line(host, context)?
			&& let Some(action) = context.input_action.take()
			&& let Some(mut pending) = action.prepend
		{
			pending.push('\n');
			output.write_str(pending)?;
		}

		in_place.end()?;

		if context.stop_processing {
			break;
		}
	}

	// Flush all output files, then stdout, as GNU sed closes them at exit.
	named_writer::flush_all()?;
	in_place.finish()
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
	line: Vec<char>,
	pos:  usize,
}

impl ScriptCharProvider {
	pub fn new(line_string: &str) -> Self {
		Self { line: line_string.chars().collect(), pos: 0 }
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
		while self.pos < self.line.len()
			&& matches!(self.line[self.pos], ' ' | '\t' | '\x0b' | '\x0c' | '\r')
		{
			self.pos += 1;
		}
	}

	/// Return current position
	pub fn get_pos(&self) -> usize {
		self.pos
	}

	/// Returns the UTF-8 byte offset of the current position; GNU counts
	/// script bytes.
	pub fn byte_pos(&self) -> usize {
		self.line[..self.pos.min(self.line.len())].iter().map(|c| c.len_utf8()).sum()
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
	io::{BufRead, BufReader},
	path::PathBuf,
};

use uucore::display::Quotable;

use crate::openfile::OpenFile;
use crate::{
	host::ShellPaths,
	sed::{
		error_handling::{IoContext, ScriptOrigin, SedResult},
		script_char_provider::ScriptCharProvider,
	},
};

#[derive(Debug, PartialEq)]
/// The specification of a script: through a string or a file
pub enum ScriptValue {
	/// A script argument's bytes (`-e` or the first operand).
	StringVal(Vec<u8>),
	PathVal(PathBuf),
}

/// The provider of script lines across all specified scripts
/// Scripts can be specified to sed as files or as strings.
pub struct ScriptLineProvider {
	sources:     Vec<ScriptValue>,
	state:       State,
	stdin:       Option<OpenFile>,
	paths:       ShellPaths,
	/// String expressions opened so far; GNU numbers them from 1.
	expressions: usize,
	/// GNU's origin of the current line.
	origin:      ScriptOrigin,
	/// Bytes of the current string expression before the current line.
	line_start:  usize,
	/// Bytes of the current line, including its newline.
	line_len:    usize,
	/// Whether the current line ended with a newline.
	line_terminated: bool,
	/// The bytes of the current line, without its newline, where they are not
	/// UTF-8: the line the compiler reads is their lossy copy.
	raw_line:        Option<Vec<u8>>,
}

/// Encapsulation of the script line provider's state
enum State {
	NotStarted, // Processing has not yet started
	Active {
		index:       usize,
		reader:      Box<dyn BufRead>, // Object on which read_line is called
		input_name:  String,           // Input description (path or script string)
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
			raw_line: None,
		}
	}

	/// Returns GNU's origin of the current script line.
	pub fn origin(&self) -> &ScriptOrigin {
		&self.origin
	}

	/// Returns whether the current line ended with a newline.
	pub fn line_terminated(&self) -> bool {
		self.line_terminated
	}

	/// The bytes that the U+FFFD at `line`'s position stands for, where the
	/// line is an expression's that is not UTF-8 and holds bytes there that
	/// are not UTF-8. `None` for any other character, a U+FFFD given as such
	/// included.
	pub fn raw_bytes_at(&self, line: &ScriptCharProvider) -> Option<&[u8]> {
		if line.eol() || line.current() != char::REPLACEMENT_CHARACTER {
			return None;
		}
		let chunk = self.raw_rest(line)?.utf8_chunks().next()?;
		(chunk.valid().is_empty() && !chunk.invalid().is_empty()).then(|| chunk.invalid())
	}

	/// The bytes of the current line from `line`'s position on, where the line
	/// is an expression's that is not UTF-8; `line` holds the lossy copy of
	/// that line, in which U+FFFD stands for each invalid sequence. `None`
	/// when the line is UTF-8.
	pub fn raw_rest(&self, line: &ScriptCharProvider) -> Option<&[u8]> {
		let raw = self.raw_line.as_deref()?;
		let mut at = line.byte_pos();
		let mut start = 0;
		for chunk in raw.utf8_chunks() {
			let valid = chunk.valid().len();
			if at <= valid {
				return Some(&raw[start + at..]);
			}
			if chunk.invalid().is_empty() {
				return None;
			}
			// U+FFFD stands for the invalid sequence; a position is never
			// inside its three bytes.
			at = (at - valid).checked_sub(char::REPLACEMENT_CHARACTER.len_utf8())?;
			start += valid + chunk.invalid().len();
		}
		(at == 0).then_some(&raw[start..])
	}

	/// Returns GNU's `char` count at `line`: the expression bytes read,
	/// counting the current character when `consumed`.
	pub fn char_offset(&self, line: &ScriptCharProvider, consumed: bool) -> usize {
		self.line_start + line.byte_pos() + usize::from(consumed && !line.eol())
	}

	/// Return the currently processed script line number.
	pub fn get_line_number(&self) -> usize {
		match &self.state {
			State::Active { line_number, .. } => *line_number,
			_ => 0,
		}
	}

	/// Return the currently processed script descriptive name.
	pub fn get_input_name(&self) -> &str {
		match &self.state {
			State::Active { input_name, .. } => input_name.as_str(),
			_ => "",
		}
	}

	/// Return the next script line to process across all scripts.
	pub fn next_line(&mut self) -> SedResult<Option<String>> {
		let mut raw = Vec::new();

		loop {
			let advance = match &mut self.state {
				State::NotStarted => Some(0),
				State::Active { index, reader, line_number, .. } => {
					raw.clear();
					if reader.read_until(b'\n', &mut raw)? == 0 {
						Some(*index + 1) // finished reading this source
					} else {
						// An expression's line that is not UTF-8 is read as its lossy
						// copy and keeps its bytes (`raw_rest`); a script file's line
						// stays text, refused as `read_line` refuses it.
						let (mut line, mut raw_line) = match String::from_utf8(std::mem::take(&mut raw)) {
							Ok(line) => (line, None),
							Err(err) if matches!(self.origin, ScriptOrigin::Expression(_)) => {
								(String::from_utf8_lossy(err.as_bytes()).into_owned(), Some(err.into_bytes()))
							},
							Err(_) => {
								let error =
									std::io::Error::new(std::io::ErrorKind::InvalidData, "stream did not contain valid UTF-8");
								return Err(error.into());
							},
						};
						*line_number += 1;
						self.line_start += self.line_len;
						self.line_len = line.len();
						if let ScriptOrigin::File(_, file_line) = &mut self.origin {
							*file_line = *line_number;
						}
						// Remove trailing newline
						self.line_terminated = line.ends_with('\n');
						if self.line_terminated {
							line.pop();
							if let Some(raw) = &mut raw_line {
								raw.pop();
							}
						}
						self.raw_line = raw_line;
						return Ok(Some(line));
					}
				},
				State::Done => {
					return Ok(None);
				},
			};

			if let Some(next_index) = advance {
				self.advance_source(next_index)?;
			}
		}
	}

	// Move to the next available script source.
	fn advance_source(&mut self, next_index: usize) -> SedResult<()> {
		if next_index >= self.sources.len() {
			self.state = State::Done;
			return Ok(());
		}

		self.line_start = 0;
		self.line_len = 0;
		self.line_terminated = false;
		match &self.sources[next_index] {
			ScriptValue::StringVal(s) => {
				self.expressions += 1;
				self.origin = ScriptOrigin::Expression(self.expressions);
				let cursor = std::io::Cursor::new(s.clone());
				self.state = State::Active {
					index:       next_index,
					reader:      Box::new(BufReader::new(cursor)),
					input_name:  format!("<script argument {}>", next_index + 1),
					line_number: 0,
				};
			},
			ScriptValue::PathVal(p) => {
				self.origin = ScriptOrigin::File(p.as_os_str().as_encoded_bytes().into(), 0);
				if p.to_string_lossy() == "-" {
					self.state = State::Active {
						index:       next_index,
						reader:      Box::new(BufReader::new(self.stdin.as_ref().expect("stdin stream missing").clone())),
						input_name:  "<stdin>".to_string(),
						line_number: 0,
					};
				} else {
					let file = self
						.paths
						.fs()
						.open(self.paths.resolve(p))
						.map_err_context(|| format!("error opening script file {}", p.quote()))?;
					self.state = State::Active {
						index:       next_index,
						reader:      Box::new(BufReader::new(file)),
						input_name:  p.to_string_lossy().to_string(),
						line_number: 0,
					};
				}
			},
		}

		Ok(())
	}
}

impl fmt::Debug for State {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			State::NotStarted => f.debug_struct("NotStarted").finish(),
			State::Done => f.debug_struct("Done").finish(),
			State::Active { index, input_name, line_number, .. } => f
				.debug_struct("Active")
				.field("index", index)
				.field("input_name", input_name)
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
				input_name: input_name.to_string(),
				line_number,
				index: 0,
				reader: Box::new(BufReader::new(std::io::Cursor::new(Vec::<u8>::new()))),
			},
			origin: ScriptOrigin::File(input_name.as_bytes().into(), line_number),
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
			ScriptValue::StringVal("line one\nline two\n".into()),
			ScriptValue::StringVal("line three".into()),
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
			ScriptValue::StringVal("script line 1".into()),
			ScriptValue::PathVal(temp_file.path().to_path_buf()),
			ScriptValue::StringVal(Vec::new()),
			ScriptValue::PathVal(temp_file2.path().to_path_buf()),
			ScriptValue::StringVal("other script line 1".into()),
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
			ScriptValue::StringVal("l1\nl2\n".into()),
			ScriptValue::StringVal("l3".into()),
		];
		let mut provider = ScriptLineProvider::new(input);

		if let Some(line) = provider.next_line().unwrap() {
			assert_eq!(line.trim(), "l1");
			assert_eq!(provider.get_line_number(), 1);
			assert_eq!(provider.get_input_name(), "<script argument 1>");
		} else {
			panic!("Expected a line");
		}

		if let Some(line) = provider.next_line().unwrap() {
			assert_eq!(line.trim(), "l2");
			assert_eq!(provider.get_line_number(), 2);
			assert_eq!(provider.get_input_name(), "<script argument 1>");
		} else {
			panic!("Expected a line");
		}

		if let Some(line) = provider.next_line().unwrap() {
			assert_eq!(line.trim(), "l3");
			assert_eq!(provider.get_line_number(), 1);
			assert_eq!(provider.get_input_name(), "<script argument 2>");
		} else {
			panic!("Expected a line");
		}
	}
}
}

use std::{collections::HashMap, ffi::OsString, io::Write, path::PathBuf};

use clap::{Arg, ArgMatches, Command, arg};

use crate::host::{Host, ShellPaths, Utility, format_usage, matches_parser, os_bytes_lossy, os_string};
use crate::sed::error_handling::{SedError, SedResult};

use crate::sed::{
	command::{ProcessingContext, StringSpace},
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
	let mut context = build_context(matches, host.paths(), crate::locale::ctype_is_utf8_here(host));

	let executable = compiler::compile_with_stdin(scripts, &mut context, host.stdin.file().clone())?;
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
			} else if let Some(suffix) = os_bytes_lossy(&arg).strip_prefix(b"-i")
				&& !suffix.is_empty()
				&& !suffix.starts_with(b"=")
			{
				// The suffix's bytes: `-i$'\xff'` is `-i=$'\xff'`.
				let mut word = b"-i=".to_vec();
				word.extend_from_slice(suffix);
				out.push(os_string(&word));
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
			// A script is taken as its bytes, for the names of its files
			// (`w $'\xff'`); the compiler reads the rest of it from a lossy copy.
			arg!([script] "Script to execute if not otherwise provided.")
				.value_parser(clap::value_parser!(OsString)),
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
				.value_parser(clap::value_parser!(OsString))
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
			// Access with .get_one::<OsString>("in-place"): the suffix's bytes
			// name the backup (`-i$'\xff'` backs `f` up as `f\377`).
			Arg::new("in-place")
				.short('i')
				.long("in-place")
				.help("Edit files in place, making a backup if SUFFIX is supplied.")
				.num_args(0..=1)
				// Patched: GNU sed only accepts the backup suffix attached
				// (`-i.bak`, `--in-place=.bak`); without this clap would eat
				// the following script/file operand as the suffix.
				.require_equals(true)
				.default_missing_value("")
				.value_parser(clap::value_parser!(OsString)),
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
		if let Some(val) = matches.get_one::<OsString>("script") {
			files.push(PathBuf::from(val));
		}
	} else {
		// First POSIX spec usage case; script is the first arg.
		// sed [-En] script [file...]
		if let Some(val) = matches.get_one::<OsString>("script") {
			indexed_scripts.push((0, ScriptValue::StringVal(os_bytes_lossy(val).into_owned())));
		} else {
			return Err(SedError::new(1, "missing script"));
		}
	}

	// Capture -e occurrences (STRING)
	if let Some(indices) = matches.indices_of("expression") {
		for (idx, val) in indices.zip(matches.get_many::<OsString>("expression").unwrap_or_default()) {
			indexed_scripts.push((idx, ScriptValue::StringVal(os_bytes_lossy(val).into_owned())));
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

	// Read from stdin if no file has been specified.
	if files.is_empty() {
		files.push(PathBuf::from("-"));
	}

	Ok((scripts, files))
}

// Parse CLI flag arguments and return a ProcessingContext struct based on them
fn build_context(matches: &ArgMatches, paths: &ShellPaths, utf8: Option<bool>) -> ProcessingContext {
	ProcessingContext {
		all_output_files: matches.get_flag("all-output-files"),
		debug:            matches.get_flag("debug"),
		regex_extended:   matches.get_flag("regexp-extended"),
		follow_symlinks:  matches.get_flag("follow-symlinks"),
		in_place:         matches.contains_id("in-place"),
		in_place_suffix:  matches
			.get_one::<OsString>("in-place")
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
		utf8:             utf8 == Some(true),
		y_utf8:           utf8 != Some(false),
		y_reverse:        utf8 == Some(true),
		utf8_ctype:       None,
		open_bracket:     crate::bre::OpenBracket::new(utf8 == Some(true)),

		// Other context
		input_name:           "<stdin>".to_string(),
		line_number:          0,
		last_line:            false,
		stop_processing:      false,
		saved_regex:          None,
		saved_addr_regex:     None,
		input_action:         None,
		hold:                 StringSpace { content: String::new(), has_newline: true },
		parsed_block_nesting: 0,
		label_to_command_map: HashMap::new(),
		range_commands:       Vec::new(),
		substitution_made:    false,
		append_elements:      Vec::new(),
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
				// GNU writes a script file's name as its bytes.
				let message = [Self::NAME.as_bytes(), b": ", error.bytes(), b"\n"].concat();
				let _ = host.stderr.write_all(&message);
				let code = error.code();
				host.fail(if code == 0 { 1 } else { code });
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

		assert_eq!(scripts, vec![ScriptValue::StringVal("1d".into())]);
		assert_eq!(files, vec![PathBuf::from("file1.txt")]);
	}

	#[test]
	fn test_expression_argument() {
		let matches = get_test_matches(&["-e", "s/foo/bar/", "file1.txt"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".into())]);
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

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".into())]);
		assert_eq!(files, vec![PathBuf::from("file1.txt"), PathBuf::from("file2.txt")]);
	}

	#[test]
	fn test_multiple_files_script() {
		let matches = get_test_matches(&["s/foo/bar/", "file1.txt", "file2.txt"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".into())]);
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
		crate::host::executable(dir.path(), "sh", script);
		let (mut host, capture) = Host::for_test("sed", "run true\n", "/");
		host.set_test_var("PATH", dir.path().to_str().unwrap());
		(dir, host, capture)
	}

	/// Failure mode: an `sh` for `s///e` that cannot start (a script whose
	/// `#!` interpreter is missing, a file without `#!` that the kernel
	/// cannot load) runs as a command that printed nothing, or as shell
	/// code, where sed reported that it failed to execute it.
	#[cfg(target_os = "linux")]
	#[test]
	fn builtin_execute_substitution_reports_a_shell_that_cannot_exec() {
		for (script, error) in [
			("#!/nonexistent/interpreter\n", "No such file or directory"),
			("echo ran as shell code\n", "Exec format error"),
		] {
			let (_dir, mut host, capture) = host_with_sh(script);
			let status = Sed { matches: test_matches(&["s/^run //e"]) }.run(&mut host);
			let err = capture.err();
			assert_ne!(status, 0, "{err}");
			assert!(err.contains(&format!("failed to execute shell command: {error}")), "{err}");
		}
	}

	#[test]
	fn test_stdin_when_no_files() {
		let matches = get_test_matches(&["-e", "s/foo/bar/"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".into())]);
		assert_eq!(files, vec![PathBuf::from("-")]); // Stdin should be used
	}

	#[test]
	fn test_stdin_when_no_files_script() {
		let matches = get_test_matches(&["s/foo/bar/"]);
		let (scripts, files) = get_scripts_files(&matches).expect("Should succeed");

		assert_eq!(scripts, vec![ScriptValue::StringVal("s/foo/bar/".into())]);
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

	/// Runs `sed args` in `dir` on `stdin` under `LC_ALL=locale`.
	fn run(locale: &str, args: &[&str], stdin: &[u8], dir: &std::path::Path) -> (i32, Vec<u8>, String) {
		let (mut host, capture) = Host::for_test("sed", stdin.to_vec(), dir);
		host.set_test_var("LC_ALL", locale);
		for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
			if let Ok(value) = std::env::var(var) {
				host.set_test_var(var, &value);
			}
		}
		let status = Sed { matches: test_matches(args) }.run(&mut host);
		(status, capture.stdout(), capture.err())
	}

	#[test]
	fn test_defaults() {
		let matches = test_matches(&[]);
		let ctx = build_context(&matches, &ShellPaths::default(), Some(false));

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

		let ctx = build_context(&matches, &ShellPaths::default(), Some(false));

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
		let ctx = build_context(&matches, &ShellPaths::default(), Some(false));

		assert!(ctx.regex_extended);
	}

	#[test]
	fn test_in_place_with_suffix() {
		let matches = test_matches(&["-i.bak"]);
		let ctx = build_context(&matches, &ShellPaths::default(), Some(false));

		assert!(ctx.in_place);
		assert_eq!(ctx.in_place_suffix, Some(".bak".into()));
	}

	#[test]
	fn test_bsd_empty_in_place_suffix_with_short_flag_cluster() {
		// clap accepts `-Ei` as `-E -i`, so the BSD empty suffix must be
		// removed from this valid GNU flag cluster as well.
		let matches = test_matches(&["-Ei", "", "s/x/y/", "file.txt"]);
		let ctx = build_context(&matches, &ShellPaths::default(), Some(false));

		assert!(ctx.regex_extended);
		assert!(ctx.in_place);
		assert_eq!(ctx.in_place_suffix, None);
		let (scripts, files) = get_scripts_files(&matches).expect("BSD invocation parses");
		assert_eq!(scripts, vec![ScriptValue::StringVal("s/x/y/".into())]);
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

		let ctx_default = build_context(&matches_default, &ShellPaths::default(), Some(false));
		let ctx_custom = build_context(&matches_custom, &ShellPaths::default(), Some(false));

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

	#[test]
	fn builtin_rejects_a_brace_quantifier_with_no_operand() {
		// Real sed refuses this. Emitting the operator gave `^{1,3}`, which
		// fancy-regex accepts and matches at every line start.
		let (code, capture) =
			crate::host::run_util::<Sed>(&[r"s/^\{1,3\}/X/"], "alpha\n+added\n", "/");
		assert_ne!(code, 0, "must not substitute: {:?}", capture.out());
		assert!(
			capture.err().contains("repetition-operator operand invalid"),
			"{}",
			capture.err()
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
	fn builtin_propagates_q_status() {
		let (code, capture) = crate::host::run_util::<Sed>(&["2q42"], "one\ntwo\nthree\n", "/");
		assert_eq!(code, 42);
		assert_eq!(capture.out(), "one\ntwo\n");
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
		let (code, capture) = crate::host::run_util::<Sed>(&["-z", "s/a/X/"], "a\0b\0", "/");
		assert_eq!(code, 0);
		assert_eq!(capture.stdout(), b"X\0b\0");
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

	/// GNU sed 4.9's answers. Under `I` in a UTF-8 locale a range holds the
	/// characters whose upper case is in the range of its ends' upper case,
	/// so `[a-Z]` runs from `A` to `Z`, `[A-z]` holds no `_` and `[u-~]` holds
	/// `_` and not `a`, and `ı`, whose upper case is `I` there, is a case of
	/// `I`, as `grep -i` reads them. Each row runs with this process's locale
	/// environment. Regressed: `[a-Z]` was refused as a range that runs
	/// backwards, `[A-z]` matched `_`, `[u-~]` matched `a`, and `I` did not
	/// match `ı`.
	#[test]
	fn the_i_flag_folds_ranges_and_the_dotless_i_in_a_utf8_locale() {
		for (script, stdin, expected) in [
			("s/[a-Z]/x/I", "b\n", "x\n"),
			("s/[A-z]/x/I", "_\n", "_\n"),
			("/[A-z]/Id", "_\n", "_\n"),
			("s/[u-~]/X/I", "a\n_\n[\n`\nU\n", "a\nX\nX\nX\nX\n"),
			("s/[^u-~]/X/I", "a\n_\n[\n`\nU\n", "X\n_\n[\n`\nU\n"),
			("s/[u-~]/X/Ig", "aZ:1\n", "aX:1\n"),
			("s/I/x/I", "\u{131}\n", "x\n"),
			("s/[[:upper:]]/x/I", "\u{131}\n", "x\n"),
		] {
			let (mut host, capture) = Host::for_test("sed", stdin.as_bytes().to_vec(), "/");
			host.set_test_var("LC_ALL", "C.UTF-8");
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let argv = Sed::rewrite_argv(vec!["sed".into(), script.into()]).unwrap();
			let parsed = <Sed as clap::Parser>::try_parse_from(argv).expect("arguments parse");
			let code = crate::host::run_caught::<Sed>(parsed, &mut host);
			assert_eq!(
				(code, capture.out().as_str()),
				(0, expected),
				"sed {script}: {}",
				capture.err()
			);
		}
	}

	#[test]
	fn a_hash_after_a_command_starts_a_comment() {
		// As in GNU sed 4.9, a `#` after a `;` starts a comment, and a label
		// holds any character but a blank, `;`, `}` and `#`.
		for (args, expected) in [
			(&["-n", "p;#c"][..], "a\nb\n"),
			(&["-n", "-e", ":a+b", "-e", "s/a/X/;ta+b;p"], "X\nb\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "a\nb\n", "/");
			assert_eq!(
				(code, capture.out().as_str()),
				(0, expected),
				"{args:?}: {}",
				capture.err()
			);
		}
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
		// GNU sed 4.9 refuses each of these, exit 1: a vertical tab after a
		// command, an `s` flag, a number or an address, and a CR that no newline
		// follows after the flags. Between commands GNU skips only ASCII
		// whitespace, and after an address, after `!` and before the flags of an
		// address only a blank, so a no-break space or a vertical tab there is an
		// unknown command, also after a label.
		for script in [
			"p\x0b#c",
			"s/a/X/p\x0b#c",
			"l\x0b1",
			"1\x0bp",
			"s/a/X/\r",
			"s/a/X/\r;p",
			"ba \u{a0}p;:a",
			"ba 1\x0bp;:a",
			"ba !\x0bp;:a",
			"ba /x/\x0bIp;:a",
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&["-n", script], "a\n", "/");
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
	fn l_lists_the_bytes_of_a_character_in_octal() {
		// As in GNU sed 4.9, in the C and the C.UTF-8 locale alike, `l` lists
		// each byte of a character of several bytes as an octal escape, and a
		// newline of the pattern space as `\n`. Folding parts the escapes but
		// splits none, and a width of 0 folds nothing.
		for (args, stdin, expected) in [
			(&["-n", "l"][..], "café ok\n", "caf\\303\\251 ok$\n"),
			(&["-n", "l"], "\u{1f980}\n", "\\360\\237\\246\\200$\n"),
			(&["-n", "l 5"], "café ok\n", "caf\\\n\\303\\\n\\251\\\n ok$\n"),
			(&["-n", "l 0"], "café\n", "caf\\303\\251$\n"),
			(&["-n", "N;l"], "x\ny\n", "x\\ny$\n"),
			(&["-n", "l"], "a\tb\\\x01\x7f\n", "a\\tb\\\\\\001\\177$\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!(
				(code, capture.out().as_str()),
				(0, expected),
				"{args:?}: {}",
				capture.err()
			);
		}
	}

	#[test]
	fn a_last_line_without_a_newline_keeps_lacking_it() {
		// GNU sed 4.9 writes the newline a line lacks only before more output
		// to the same stream. `nb` and `nd` hold `a\nb` and `c\nd`, each
		// without its last newline.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("nb"), "a\nb").unwrap();
		std::fs::write(dir.path().join("nd"), "c\nd").unwrap();
		std::fs::write(dir.path().join("f"), "x\n").unwrap();
		for (args, stdin, expected) in [
			// A `w /dev/stdout` file lacks a newline of its own, apart from the
			// one sed's output lacks, and that one comes before the first line
			// of the next file.
			(&["w /dev/stdout"][..], "a\nb", "a\na\nbb"),
			(&["p;w /dev/stdout"], "a", "aa\na"),
			(&["w /dev/stdout", "nb", "nd"], "", "a\na\nbb\nc\n\nc\ndd"),
			// `0r` writes its file before the newline `nb` lacks.
			(&["-s", "0r f", "nb", "nd"], "", "x\na\nbx\n\nc\nd"),
			// `r` ends the line before its file, also after `N` with no next
			// line, and for a file it cannot read.
			(&["-e", "1r f", "-e", "N"], "a", "a\nx\n"),
			(&["r nonexistent"], "a", "a\n"),
			// `Q` writes no newline the line before it lacks.
			(&["3Q", "nb", "f"], "", "a\nb"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
		// Under -z a file's last record that ends in its NUL lacks nothing, so
		// with -s no newline comes before the next file's output. Each answer
		// is GNU sed 4.9's in C.UTF-8; every row that differs is reported.
		std::fs::write(dir.path().join("mbz"), "é\0à\0").unwrap();
		std::fs::write(dir.path().join("z"), "a\0b\0c\nd\0").unwrap();
		std::fs::write(dir.path().join("z2"), "one\ntwo\0three\0").unwrap();
		let mut wrong = Vec::new();
		for (script, file, expected) in [
			("s/é/E/", "mbz", "E\0à\0E\0à\0"),
			("s/é/E/", "z", "a\0b\0c\nd\0a\0b\0c\nd\0"),
			("s/é/E/", "z2", "one\ntwo\0three\0one\ntwo\0three\0"),
			(r"$!N;s/\x00/@/", "mbz", "é@à\0é@à\0"),
			(r"$!N;s/\x00/@/", "z", "a@b\0c\nd\0a@b\0c\nd\0"),
			(r"$!N;s/\x00/@/", "z2", "one\ntwo@three\0one\ntwo@three\0"),
			(r"s/\n/N/", "mbz", "é\0à\0é\0à\0"),
			("y/é/e/", "mbz", "e\0à\0e\0à\0"),
			("y/é/e/", "z", "a\0b\0c\nd\0a\0b\0c\nd\0"),
			("y/é/e/", "z2", "one\ntwo\0three\0one\ntwo\0three\0"),
		] {
			let (mut host, capture) = Host::for_test("sed", "", dir.path());
			host.set_test_var("LC_ALL", "C.UTF-8");
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let argv = ["sed", "-sz", script, file, file].map(OsString::from).to_vec();
			let argv = Sed::rewrite_argv(argv).unwrap();
			let parsed = <Sed as clap::Parser>::try_parse_from(argv).expect("arguments parse");
			let code = crate::host::run_caught::<Sed>(parsed, &mut host);
			let out = capture.stdout();
			if (code, out.as_slice()) != (0, expected.as_bytes()) {
				let (out, err) = (String::from_utf8_lossy(&out), capture.err());
				wrong.push(format!("sed -sz {script} {file} {file}: ({code}, {out:?}) {err:?}"));
			}
		}
		assert!(wrong.is_empty(), "GNU's answer differs:\n{}", wrong.join("\n"));
	}

	#[test]
	fn null_data_reads_nul_records_and_matches_m_in_each() {
		// Under -z GNU sed 4.9 reads records that end at a NUL, and `N` joins
		// two with a NUL. It searches an `M` regex in each NUL-ended line of
		// the pattern space on its own: `^` and `$` match beside a NUL, not
		// beside a newline, and no match holds a NUL. A last record without
		// its NUL keeps lacking it.
		for (script, stdin, expected) in [
			("N;s/^/X/Mg", "a\nb\0c\nd\0", "Xa\nb\0Xc\nd\0"),
			("N;s/$/X/Mg", "a\nb\0c\nd\0", "a\nbX\0c\ndX\0"),
			("N;s/b.c/X/M", "a\nb\0c\nd\0", "a\nb\0c\nd\0"),
			(r"N;s/\(b\)$/[\1]/Mg", "a\nb\0c\nd\0", "a\n[b]\0c\nd\0"),
			("s/b/B/", "a\0b", "a\0B"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(&["-z", script], stdin, "/");
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{script}: {}", capture.err());
		}
		// Over files, a last record without its NUL lacks it only until more
		// output follows, also output from the next file, with -s or without;
		// the last file's last record keeps lacking it. `f` and `h` end
		// without a NUL, `g` with one, and `m` is one record without one.
		// Each answer is GNU sed 4.9's, the same in C and in C.UTF-8; every
		// row that differs is reported.
		let dir = tempfile::tempdir().unwrap();
		for (name, content) in [("f", "a\0b"), ("g", "c\0d\0"), ("h", "x\ny\0z"), ("m", "a")] {
			std::fs::write(dir.path().join(name), content).unwrap();
		}
		let mut wrong = Vec::new();
		for (args, expected) in [
			(&["-z", "p", "f", "f"][..], "a\0a\0b\0b\0a\0a\0b\0b"),
			(&["-sz", "p", "f", "f"], "a\0a\0b\0b\0a\0a\0b\0b"),
			(&["-z", "s/a/X/", "f", "f"], "X\0b\0X\0b"),
			(&["-sz", "s/a/X/", "f", "f"], "X\0b\0X\0b"),
			(&["-z", r"$!N;s/\x00/@/", "f", "f"], "a@b\0a@b"),
			(&["-sz", r"$!N;s/\x00/@/", "f", "f"], "a@b\0a@b"),
			(&["-z", "y/a/A/", "f", "f"], "A\0b\0A\0b"),
			(&["-sz", "y/a/A/", "f", "f"], "A\0b\0A\0b"),
			(&["-sz", "-n", "$p", "f", "f"], "b\0b"),
			(&["-z", "N;P;D", "f", "f"], "a\0b\0a\0b"),
			(&["-sz", "N;P;D", "f", "f"], "a\0b\0a\0b"),
			(&["-z", "p", "f", "g"], "a\0a\0b\0b\0c\0c\0d\0d\0"),
			(&["-sz", "p", "f", "g"], "a\0a\0b\0b\0c\0c\0d\0d\0"),
			(&["-z", "p", "h", "h"], "x\ny\0x\ny\0z\0z\0x\ny\0x\ny\0z\0z"),
			(&["-sz", "p", "h", "h"], "x\ny\0x\ny\0z\0z\0x\ny\0x\ny\0z\0z"),
			(&["-z", "p", "m", "m"], "a\0a\0a\0a"),
			(&["-sz", "p", "m", "m"], "a\0a\0a\0a"),
			// Guards, which held before this change: no output follows a record
			// that lacks its NUL.
			(&["-z", "-n", "$p", "f", "f"], "b"),
			(&["-z", "p", "f"], "a\0a\0b\0b"),
			(&["-z", "p", "g", "f"], "c\0c\0d\0d\0a\0a\0b\0b"),
			(&["-sz", "p", "g", "f"], "c\0c\0d\0d\0a\0a\0b\0b"),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (mut host, capture) = Host::for_test("sed", "", dir.path());
				host.set_test_var("LC_ALL", locale);
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						host.set_test_var(var, &value);
					}
				}
				let argv = std::iter::once(&"sed").chain(args).map(OsString::from).collect();
				let argv = Sed::rewrite_argv(argv).unwrap();
				let parsed = <Sed as clap::Parser>::try_parse_from(argv).expect("arguments parse");
				let code = crate::host::run_caught::<Sed>(parsed, &mut host);
				let out = capture.stdout();
				if (code, out.as_slice()) != (0, expected.as_bytes()) {
					let (out, err) = (String::from_utf8_lossy(&out), capture.err());
					wrong.push(format!("LC_ALL={locale} sed {args:?}: ({code}, {out:?}) {err:?}"));
				}
			}
		}
		assert!(wrong.is_empty(), "GNU's answer differs:\n{}", wrong.join("\n"));
		// A `w` file ends each record with the NUL under -z, as stdout does,
		// while the text of `a` ends with its own newline. Each answer is GNU
		// sed 4.9's, its stdout and the file written; every row that differs
		// is reported.
		let (z, z2, mbz) = ("a\0b\0c\nd\0", "one\ntwo\0three\0", "é\0à\0");
		let mut wrong = Vec::new();
		for (locale, args, stdin, stdout, written) in [
			("C", &["-z", "-n", "w o"][..], "a\0b", "", Some(("o", "a\0b"))),
			("C.UTF-8", &["-z", "-n", "w o"], "a\0b", "", Some(("o", "a\0b"))),
			("C", &["-z", "-n", "w w.txt", "in"], "", "", Some(("w.txt", "a\nb\0c\nd\0"))),
			("C.UTF-8", &["-z", "-n", "w w.txt", "in"], "", "", Some(("w.txt", "a\nb\0c\nd\0"))),
			("C.UTF-8", &["-nz", "a X", "z2"], "", "X\nX\n", None),
			("C.UTF-8", &["-nz", "$a X", "z2"], "", "X\n", None),
			("C.UTF-8", &["-nz", "$a X", "nonl"], "", "X\n", None),
			("C.UTF-8", &["-nz", "w wo", "z"], "", "", Some(("wo", z))),
			("C.UTF-8", &["--null-data", "w wo", "z"], "", z, Some(("wo", z))),
			("C.UTF-8", &["-z", "w wo", "z2"], "", z2, Some(("wo", z2))),
			("C.UTF-8", &["-sz", "w wo", "z2"], "", z2, Some(("wo", z2))),
			("C.UTF-8", &["-z", "-s", "w wo", "z2"], "", z2, Some(("wo", z2))),
			("C.UTF-8", &["-z", "w wo", "mbz"], "", mbz, Some(("wo", mbz))),
			("C.UTF-8", &["-nz", "w wo", "mbz"], "", "", Some(("wo", mbz))),
			("C.UTF-8", &["-z", "w wo", "z"], "", z, Some(("wo", z))),
			("C.UTF-8", &["-nz", "w wo", "z2"], "", "", Some(("wo", z2))),
		] {
			let dir = tempfile::tempdir().unwrap();
			let files = [("in", "a\nb\0c\nd\0"), ("z", z), ("z2", z2), ("mbz", mbz), ("nonl", "a\nb")];
			for (name, content) in files {
				std::fs::write(dir.path().join(name), content).unwrap();
			}
			let (mut host, capture) = Host::for_test("sed", stdin, dir.path());
			host.set_test_var("LC_ALL", locale);
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let argv = std::iter::once(&"sed").chain(args).map(OsString::from).collect();
			let argv = Sed::rewrite_argv(argv).unwrap();
			let parsed = <Sed as clap::Parser>::try_parse_from(argv).expect("arguments parse");
			let code = crate::host::run_caught::<Sed>(parsed, &mut host);
			let out = capture.stdout();
			let file =
				written.map(|(name, _)| std::fs::read(dir.path().join(name)).unwrap_or_default());
			let want = written.map(|(_, content)| content.as_bytes());
			if (code, out.as_slice(), file.as_deref()) != (0, stdout.as_bytes(), want) {
				let (out, err) = (String::from_utf8_lossy(&out), capture.err());
				let file = file.as_deref().map(String::from_utf8_lossy);
				wrong.push(format!("LC_ALL={locale} sed {args:?}: ({code}, {out:?}, {file:?}) {err:?}"));
			}
		}
		assert!(wrong.is_empty(), "GNU's answer differs:\n{}", wrong.join("\n"));
	}

	#[cfg(unix)]
	#[test]
	fn execute_strips_the_record_delimiter() {
		// GNU sed 4.9 strips one record delimiter, the NUL under -z, from the
		// end of what the command of `s///e` writes, and no carriage return.
		for (args, stdin, expected) in [
			(&["-z", "s/x/echo y/e"][..], "x\0", "y\n\0"),
			(&["-z", r#"s/x/printf "y\\0"/e"#], "x\0", "y\0"),
			(&["-z", "s/.*/&/e"], "echo hi\0", "hi\n\0"),
			(&[r#"s/x/printf "y\\r\\n"/e"#], "x\n", "y\r\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
	}

	#[test]
	fn n_prints_and_reads_the_next_line() {
		// As in GNU sed 4.9, `n` prints the pattern space, reads the next line
		// in its place and goes on with the next command. With no next line it
		// ends the script, and the pattern space is not printed again.
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("in"), "1\n2\n3\n").unwrap();
		for (args, stdin, expected) in [
			(&["n;d"][..], "a\nb\nc\n", "a\nc\n"),
			(&["-n", "n;p"], "a\nb\nc\n", "b\n"),
			(&["n;="], "a\nb\nc\n", "a\n2\nb\nc\n"),
			(&["n;s/^/X/"], "a\nb", "a\nXb"),
			// The text of `a` comes before the line `n` reads; a `}` ends the
			// flags of `s`.
			(&["-e", "1{a A", "-e", "n;s/^/Y/}", "-e", "s/^/X/"], "a\nb\nc\n", "a\nA\nXYb\nXc\n"),
			// With no next line, `n` prints the pattern space once, then that text.
			(&["-e", "a X", "-e", "n;s/^/Y/"], "a\n", "a\nX\n"),
			// `n` reads on into the next file, but not under `-s`.
			(&["n;n;n;s/^/X/", "in", "in"], "", "1\n2\n3\nX1\n2\n3\n"),
			(&["-s", "n;n;n;s/^/X/", "in", "in"], "", "1\n2\n3\n1\n2\n3\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			assert_eq!(
				(code, capture.out().as_str()),
				(0, expected),
				"{args:?}: {}",
				capture.err()
			);
		}
	}

	#[cfg(unix)]
	#[test]
	fn n_prints_before_it_waits_for_the_next_line() {
		// As in GNU sed 4.9, `n` prints the pattern space before it reads on, so
		// under -u a writer that waits for that line before it sends the next
		// one gets it instead of waiting forever.
		use std::{
			io::{BufRead as _, BufReader, Write as _},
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
		let code = Sed { matches: test_matches(&["-u", "n;d"]) }.run(&mut host);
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
			("$d", "", "b\n"),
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
	}

	#[test]
	fn an_empty_match_inside_a_character_steps_one_byte() {
		// GNU sed 4.9 searches a pattern a byte at a time unless it is read without
		// case or holds a word anchor, `\w`, `\s` or a bracket expression with a
		// class, a range, a negation or a character outside ASCII. After an empty
		// match such a search steps one byte, so an empty match falls inside a
		// character too; each expectation is GNU's output in C.UTF-8.
		for (args, stdin, expected) in [
			(&["s/x*/-/g"][..], "café\n", &b"-c-a-f-\xc3-\xa9-\n"[..]),
			(&["s/ */_/g"], "café au\n", b"_c_a_f_\xc3_\xa9_a_u_\n"),
			(&[r"s/\(x*\)/<\1>/g"], "café\n", b"<>c<>a<>f<>\xc3<>\xa9<>\n"),
			// The fourth match follows the `a`; the line is UTF-8 again for `.`.
			(&["s/x*/-/4;s/./X/g"], "éa\n", b"XXX\n"),
			// A list of ASCII characters is searched a byte at a time, and so is a
			// class repeated zero times, which glibc drops before it decides.
			(&["s/[x]*/-/g"], "éa\n", b"-\xc3-\xa9-a-\n"),
			(&["s/[a-]*/-/g"], "éa\n", b"-\xc3-\xa9-\n"),
			(&[r"s/[[:alpha:]]\{0\}/-/g"], "éa\n", b"-\xc3-\xa9-a-\n"),
			(&["-E", r"s/\w{0}/-/g"], "éa\n", b"-\xc3-\xa9-a-\n"),
			// A range or the `I` flag makes the search go a character at a time, and an
			// anchored pattern has no empty match inside a character.
			(&["s/[a-z]*/-/g"], "éa\n", "-é-\n".as_bytes()),
			(&["s/x*/-/Ig"], "éa\n", "-é-a-\n".as_bytes()),
			(&[r"s/^\(x\)*\1*/-/g"], "é\n", "-é\n".as_bytes()),
			// An alternation and a repeated group are searched a byte at a time,
			// and the byte regex takes the longest match at each start, so these
			// reach no fourth match, as in GNU.
			(&[r"s/x*\|a/-/4;t;s/^/no:/"], "éa\n", "no:éa\n".as_bytes()),
			(&["-E", "s/a*|b/-/4"], "éb\n", "éb\n".as_bytes()),
			(&[r"s/ab\|abc\|x*/-/4;t;s/^/no:/"], "éabc\n", "no:éabc\n".as_bytes()),
			(&[r"s/\(a*\)\(ab\)\{0,1\}/-/4;t;s/^/no:/"], "éaab\n", "no:éaab\n".as_bytes()),
			// A back-reference steps a whole character: the fancy engine's first
			// match can be shorter than GNU's longest, and a step of one byte
			// would count a match GNU never reaches.
			(&[r"s/\(\)\(x*\|a\)\1/-/4;t;s/^/no:/"], "éa\n", "no:éa\n".as_bytes()),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!(code, 0, "{args:?}: {}", capture.err());
			assert_eq!(capture.stdout(), expected, "{args:?}");
			assert_eq!(capture.err(), "", "{args:?}");
		}
		// GNU's output in the locale given: a back-reference steps a whole
		// character; a `|` in a bracket expression, or BRE's `|`, is a pipe; a
		// byte a numeric escape names is a byte, searched a byte at a time; and
		// a character outside ASCII steps a whole character (in the C locale GNU
		// reads `é` as two bytes, so `é\{0\}` matches `\303` alone).
		let copied: Vec<(&str, String)> = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
			.into_iter()
			.filter_map(|var| std::env::var(var).ok().map(|value| (var, value)))
			.collect();
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &["-E", r"s/a?(a*)\1/-/3"][..], "aaé\n", "aaé-\n".as_bytes()),
			("C.UTF-8", &["s/[|]*/-/g"], "é\n", b"-\xc3-\xa9-\n"),
			("C.UTF-8", &["s/|*/-/g"], "é\n", b"-\xc3-\xa9-\n"),
			("C.UTF-8", &[r"s/\xa9*/-/g"], "caféa\n", b"-c-a-f-\xc3-a-\n"),
			("C", &[r"s/é\{0\}/-/4"], "éa\n", "éa\n".as_bytes()),
		] {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			host.set_test_var("LC_ALL", locale);
			for (var, value) in &copied {
				host.set_test_var(var, value);
			}
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			assert_eq!(status, 0, "{locale} {args:?}: {}", capture.err());
			assert_eq!(capture.stdout(), expected, "{locale} {args:?}");
		}
	}

	#[test]
	fn an_alternation_is_searched_a_byte_at_a_time() {
		// GNU sed 4.9 searches an alternation of ASCII and byte escapes a byte at
		// a time in C.UTF-8, as it does a pattern without one: an alternative
		// matches at a continuation byte, and an empty one inside a character.
		// The third pattern is too large for the default cache of the lazy DFA
		// that finds the longest match; GNU finds no fourth match in it, as in
		// `s/x*\|a/-/4`. Each expectation is GNU's output.
		let rows: [(&str, &[u8], &[u8]); 3] = [
			(r"s/\</W/g;s/\xC3\|\xA9//g;s/./Z/g", "é\n".as_bytes(), b"Z\n"),
			(r"s/a\|a\{0\}/-/2", b"\xc3\xa9\xa9\n", b"\xc3-\xa9\xa9\n"),
			(r"s/x*\|a\|b\{27000\}c\{27000\}d\{27000\}/-/4", "éa\n".as_bytes(), "éa\n".as_bytes()),
		];
		let mut wrong = Vec::new();
		for (script, stdin, expected) in rows {
			let ran = run("C.UTF-8", &[script], stdin, std::path::Path::new("/"));
			if ran != (0, expected.to_vec(), String::new()) {
				wrong.push(format!("{script:.60}: {ran:?}"));
			}
		}
		assert!(wrong.is_empty(), "GNU's answer differs:\n{}", wrong.join("\n"));
	}

	#[test]
	fn a_repeated_group_is_searched_a_byte_at_a_time() {
		// GNU sed 4.9 searches a repeated group of ASCII and byte escapes a byte
		// at a time in C.UTF-8, and counts only the longest match at each start:
		// an empty match falls inside `é`, and a group matches at its
		// continuation byte. Each expectation is GNU's output.
		let rows: [(&[&str], &[u8], &[u8]); 4] = [
			(&[r"s/\(a*\)\(ab\)\{0,1\}/-/3"], "éaab\n".as_bytes(), "é-\n".as_bytes()),
			(&["-E", "s/(a|b)?|x/-/g"], "éa\n".as_bytes(), b"-\xc3-\xa9-\n"),
			(&[r"s/\(.x\)*/-/g"], "éa\n".as_bytes(), b"-\xc3-\xa9-a-\n"),
			(&[r"s/\(\xA9\)\+/-/g"], "é\n".as_bytes(), b"\xc3-\n"),
		];
		let mut wrong = Vec::new();
		for (args, stdin, expected) in rows {
			let ran = run("C.UTF-8", args, stdin, std::path::Path::new("/"));
			if ran != (0, expected.to_vec(), String::new()) {
				wrong.push(format!("{args:?}: {ran:?}"));
			}
		}
		assert!(wrong.is_empty(), "GNU's answer differs:\n{}", wrong.join("\n"));
	}

	#[test]
	fn a_line_that_is_not_utf8_passes_through() {
		// GNU sed 4.9 writes the byte a numeric escape from 0x80 up names, in a
		// pattern and in a replacement; a run of such escapes that is UTF-8 is
		// the character it encodes. In a UTF-8 locale a byte of a line that is
		// not UTF-8 is no character, and `.` passes it by.
		let dir = tempfile::tempdir().unwrap();
		let input = &b"caf\xe9 foo\nx\xc3(y foo\nplain foo bar\ncafe\nf\xe9o\n"[..];
		for (locale, script, file, expected) in [
			("C", r"s/\xe9/e/g", input, &b"cafe foo\nx\xc3(y foo\nplain foo bar\ncafe\nfeo\n"[..]),
			("C.UTF-8", r"s/\xe9/e/g", input, b"cafe foo\nx\xc3(y foo\nplain foo bar\ncafe\nfeo\n"),
			("C", r"s/(/\xe9/", input, b"caf\xe9 foo\nx\xc3\xe9y foo\nplain foo bar\ncafe\nf\xe9o\n"),
			("C.UTF-8", r"s/\xe9/&&/", input, b"caf\xe9\xe9 foo\nx\xc3(y foo\nplain foo bar\ncafe\nf\xe9\xe9o\n"),
			("C.UTF-8", r"s/\xc3\xa9/E/", "café\n".as_bytes(), b"cafE\n"),
			("C.UTF-8", r"s/(/\xc3\xa9/", b"x(\n", "xé\n".as_bytes()),
			("C.UTF-8", "s/f.o/Y/g", b"foo \xc3( caf\xe9 foo\nplain foo\nf\xe9o\n", b"Y \xc3( caf\xe9 Y\nplain Y\nf\xe9o\n"),
		] {
			std::fs::write(dir.path().join("in"), file).unwrap();
			let (mut host, capture) = Host::for_test("sed", "", dir.path());
			host.set_test_var("LC_ALL", locale);
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let status = Sed { matches: test_matches(&[script, "in"]) }.run(&mut host);
			assert_eq!(status, 0, "{locale} {script}: {}", capture.err());
			assert_eq!(capture.stdout(), expected, "{locale} {script}");
		}
	}

	#[test]
	fn a_character_of_the_byte_marker_block_is_that_character() {
		// GNU sed 4.9 reads U+10FF80 to U+10FFFF written in a script as those
		// characters, beside the bytes that numeric escapes name in the same
		// pattern, in a pattern, a bracket expression and an address.
		let lines = |line: &str| format!("{line}\n").into_bytes();
		let copied: Vec<(&str, String)> = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
			.into_iter()
			.filter_map(|var| std::env::var(var).ok().map(|value| (var, value)))
			.collect();
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &["s/\u{10ffe9}/X/"][..], lines("\u{10ffe9}"), &b"X\n"[..]),
			("C", &["s/\u{10ffe9}/X/"], lines("\u{10ffe9}"), b"X\n"),
			("C.UTF-8", &["s/\u{10ff80}/X/"], lines("\u{10ff80}"), b"X\n"),
			("C.UTF-8", &["-n", "/\u{10ffe9}/p"], lines("\u{10ffe9}"), "\u{10ffe9}\n".as_bytes()),
			("C.UTF-8", &["s/[\u{10ffe9}]/X/"], lines("a\u{10ffe9}b"), b"aXb\n"),
			("C.UTF-8", &["s/\u{10ffe9}\\xe9/X/"], b"\xf4\x8f\xbf\xa9\xe9\n".to_vec(), b"X\n"),
			("C", &["s/\\xff\u{10ffff}/X/"], b"x\xff\xf4\x8f\xbf\xbf\n".to_vec(), b"xX\n"),
		] {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			host.set_test_var("LC_ALL", locale);
			for (var, value) in &copied {
				host.set_test_var(var, value);
			}
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			assert_eq!(status, 0, "{locale} {args:?}: {}", capture.err());
			assert_eq!(capture.stdout(), expected, "{locale} {args:?}");
		}
	}

	#[test]
	fn case_conversion_maps_one_character_to_one() {
		// GNU sed 4.9's `\U`, `\L`, `\u` and `\l` map each character to one in
		// a UTF-8 locale, by Unicode's simple case mappings: `ß` and `ﬁ` have
		// no one-character upper case and stay.
		for (script, input, expected) in [
			(r"s/a./\U&/", "abc\n", "ABc\n"),
			(r"s/.*/\U&/", "straße\n", "STRAßE\n"),
			(r"s/.*/\U&/", "\u{fb01}\n", "\u{fb01}\n"),
			(r"s/.*/\u&/", "ß\n", "ß\n"),
			(r"s/.*/\L&/", "STRASSE\n", "strasse\n"),
			(r"s/.*/\L&/", "\u{130}\n", "i\n"),
			(r"s/.*/\l&/", "\u{130}X\n", "iX\n"),
			(r"s/.*/\U&/", "\u{1fb3}\n", "\u{1fbc}\n"),
			(r"s/.*/\u&/", "\u{1fb3}x\n", "\u{1fbc}x\n"),
			(r"s/ *//g;s/.*/\U&/", "café au lait\n", "CAFÉAULAIT\n"),
			// `\u` and `\l` change the next character alone, past an empty
			// group; `\U` and `\L` run on, up to `\E`.
			(r"s/.*/\L\u&/", "hello world\n", "Hello world\n"),
			(r"s/a/\Ufoo\lBAR/", "ab\n", "FOObARb\n"),
			(r"s/a/\Ufoo\Ebar/", "ab\n", "FOObarb\n"),
			(r"s/\(\)\(H\)/\l\1\2/", "HELLO\n", "hELLO\n"),
			(r"s/\(\)\(\)\(a\)/\u\1\2\3/", "ab\n", "ab\n"),
			(r"s/\(a\)\(b\)/\U\1\E\2/", "ab\n", "Ab\n"),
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
		// A byte that is no UTF-8 character is copied as it is: `\U` goes on
		// past it, and a `\u` before it changes nothing.
		for (script, expected) in [
			(r"s/\(\xff\)c/\U\1x/", &b"ab\xffXd\n"[..]),
			(r"s/\(\xff\)c/\u\1x/", &b"ab\xffxd\n"[..]),
		] {
			let (mut host, capture) = Host::for_test("sed", &b"ab\xffcd\n"[..], "/");
			let code = Sed { matches: test_matches(&[script]) }.run(&mut host);
			let stdout = capture.stdout();
			assert_eq!((code, stdout.as_slice()), (0, expected), "{script}: {}", capture.err());
		}
	}

	#[test]
	fn compile_errors_read_as_gnu_writes_them() {
		// GNU sed 4.9's status and message (after `sed: `) on the input `a`,
		// with nothing on stdout.
		let cases: [(&[&str], &str); 4] = [
			// An error is placed by the characters GNU has read.
			(&["0,5 p"], "-e expression #1, char 5: invalid usage of line address 0"),
			(&[": ;"], "-e expression #1, char 2: \":\" lacks a label"),
			(&["s/a/b/pp"], "-e expression #1, char 8: multiple `p' options to `s' command"),
			// An invalid interval is reported once its whole command is read,
			// after an error of the pattern before it, with glibc's text.
			(&[r"s/[z-a]a\{2,1\}/x/"], "-e expression #1, char 18: Invalid range end"),
		];
		for (args, message) in cases {
			let (status, capture) = crate::host::run_util::<Sed>(args, "a\n", "/");
			assert_eq!(
				(status, capture.out().as_str(), capture.err()),
				(1, "", format!("sed: {message}\n")),
				"{args:?}"
			);
		}

		// A script file's name is written as its bytes.
		#[cfg(target_os = "linux")]
		{
			use std::os::unix::ffi::OsStrExt as _;

			let dir = tempfile::tempdir().unwrap();
			let name = std::ffi::OsStr::from_bytes(b"n\xff");
			std::fs::write(dir.path().join(name), "k\n").unwrap();
			let argv = ["sed".as_ref(), "-f".as_ref(), name].map(std::ffi::OsString::from);
			let (mut host, capture) = Host::for_test("sed", "a\n", dir.path());
			let status = Sed { matches: uu_app().try_get_matches_from(argv).unwrap() }.run(&mut host);
			assert_eq!(
				(status, capture.stdout(), capture.stderr()),
				(1, Vec::new(), b"sed: file n\xff line 1: unknown command: `k'\n".to_vec())
			);
		}

		// A comment may follow `!`.
		let (status, capture) = crate::host::run_util::<Sed>(&["!#foo"], "a\n", "/");
		assert_eq!((status, capture.out().as_str(), capture.err().as_str()), (0, "a\n", ""));

		// A file that cannot be written fails where GNU's 4,096-byte stdio
		// buffer meets the error: at the item (a line's text, or its newline)
		// that does not fit, or at the last flush.
		#[cfg(target_os = "linux")]
		{
			let numbers: String = (1..=100_000).map(|n| format!("{n}\n")).collect();
			let long = format!("{}\n", "a".repeat(104)).repeat(1000);
			let abc = "abc\n".repeat(1025);
			let abcdefg = "abcdefg\n".repeat(1000);
			let zeros = "a".repeat(5000);
			let full = "/dev/full";
			let cases: [(&[&str], &str, &str, &str); 12] = [
				(&["-n", "w /dev/full"], &numbers, "", "couldn't write 4 items to /dev/full"),
				(&["-n", "-e", "w /dev/full", "-e", "w /dev/full"], &numbers, "", "couldn't write 3 items to /dev/full"),
				(&["-n", "w /dev/full"], &long, "", "couldn't write 104 items to /dev/full"),
				(&["-n", "w /dev/full"], &abc, "", "couldn't write 3 items to /dev/full"),
				(&["-n", "w /dev/full"], &abcdefg, "", "couldn't write 7 items to /dev/full"),
				(&["-n", "w /dev/full"], &zeros, "", "couldn't write 5000 items to /dev/full"),
				// Sed's own stdout on a full device.
				(&["p"], "a\n", full, "couldn't flush stdout"),
				(&["-n", "w /dev/stdout"], "a\n", full, "couldn't flush stdout"),
				(&["-n", "w /dev/stdout"], &numbers, full, "couldn't write 4 items to stdout"),
				(&["-n", "w //dev/stdout"], &numbers, full, "couldn't write 4 items to //dev/stdout"),
				(&["-n", "w /dev/fd/1"], &numbers, full, "couldn't write 4 items to /dev/fd/1"),
				(&["-n", "w /proc/self/fd/1"], &numbers, full, "couldn't write 4 items to /proc/self/fd/1"),
			];
			for (args, stdin, stdout, message) in cases {
				let (mut host, capture) = Host::for_test("sed", stdin, "/");
				if !stdout.is_empty() {
					let file = std::fs::OpenOptions::new().write(true).open(stdout).unwrap();
					host.set_test_stdout(crate::openfile::OpenFile::File(std::sync::Arc::new(file)));
				}
				let status = Sed { matches: test_matches(args) }.run(&mut host);
				assert_eq!(
					(status, capture.out().as_str(), capture.err()),
					(4, "", format!("sed: {message}: No space left on device\n")),
					"{args:?}"
				);
			}
		}
	}

	#[test]
	fn w_files_close_in_reverse_open_order() {
		// GNU sed 4.9 closes its `w` files in the reverse of the order it
		// opened them, so when two names of one file write it, the first
		// opened writes it last. A name that writes more than one block (the
		// file's `st_blksize`, at most 8 KiB) has written those blocks before
		// then, and the other name's close writes over its start. Input
		// `1 2 3`, or `1 2` and `3` as two files under `-s`, or `big` (999
		// lines `aaaa`, then `ZZZZ`: 5,000 bytes); `d/o` after the run.
		let big = format!("{}ZZZZ\n", "aaaa\n".repeat(999));
		// Of `big`'s 5,000 bytes, `./d/o` has written one block (a new file's
		// `st_blksize`, at most 8 KiB, or 4096; 4096 on most filesystems) when
		// `d/o` closes and writes `ZZZZ` over its start; then `./d/o` writes
		// the rest. Where the block holds all of `big`, `./d/o` writes it whole
		// over `d/o`'s line.
		let probe = tempfile::tempfile().unwrap();
		let blksize = pi_vfs::Metadata::from_file(&probe).unwrap().blksize().filter(|&size| size > 0);
		let block = blksize.map_or(4096, |size| size.min(8192));
		let big_written = if block < u64::try_from(big.len()).unwrap() {
			format!("ZZZZ\n{}ZZZZ\n", "aaaa\n".repeat(998))
		} else {
			big.clone()
		};
		for (args, written) in [
			(&["-n", "-e", "2w ./d/o", "-e", "w d/o"][..], "2\n2\n3\n"),
			(&["-n", "-e", "1w ./d/o", "-e", "3w d/o"], "1\n"),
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

	/// GNU sed 4.9 closes every `w` file when closing one fails, so it fails
	/// (exit 4) with `out` holding both lines. The backward branch matters:
	/// without it, a writer left open is still written when the script is
	/// dropped. (The builtin's status for the failed write is its own.)
	#[cfg(target_os = "linux")]
	#[test]
	fn w_files_all_close_when_one_fails() {
		let dir = tempfile::tempdir().unwrap();
		let args = ["-n", "-e", ":a", "-e", "w out", "-e", "w /dev/full", "-e", "/x/ba"];
		let (code, capture) = crate::host::run_util::<Sed>(&args, "1\n2\n", dir.path());
		assert_ne!(code, 0, "{}", capture.err());
		assert_eq!(std::fs::read_to_string(dir.path().join("out")).unwrap(), "1\n2\n");
	}

	/// GNU sed 4.9 writes its `w` files when it stops on an error: `w out` takes
	/// the line, then `s//x/` fails (exit 1; the builtin's status is its own).
	/// `in9` is one 9,000-byte line with no newline; `abc` comes on stdin.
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
			assert_ne!(code, 0, "{args:?}: {}", capture.err());
			let out = std::fs::read_to_string(dir.path().join("out")).unwrap();
			assert_eq!(out.len(), written.len(), "{args:?}");
			assert_eq!(out, written, "{args:?}");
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

	#[test]
	fn alternation_takes_the_longest_match() {
		// GNU sed 4.9's status, stdout and stderr on `stdin` under `LC_ALL=locale`.
		let cases: [(&str, &[&str], &str, i32, &str, &str); 9] = [
			// The longest of the alternatives at the leftmost position, then
			// at each position after it.
			("C.UTF-8", &["-E", "s/a|ab/X/"], "ab\n", 0, "X\n", ""),
			("C.UTF-8", &["-E", "s/a*|b/x/g"], "baaac\n", 0, "xxcx\n", ""),
			// `\<` is the start of a word.
			("C.UTF-8", &[r"s/\</</g"], "ab\n", 0, "<ab\n", ""),
			// A back-reference to a group of another alternative is refused.
			(
				"C.UTF-8",
				&[r"s/\(a\)\|\(b\)\1/X/"],
				"bb\n",
				1,
				"",
				"sed: -e expression #1, char 19: Invalid back reference\n",
			),
			// In a UTF-8 locale a letter class holds the letters that are not
			// ASCII, and under `I` `[:lower:]` is `[:alpha:]`.
			("C.UTF-8", &["s/[[:lower:]]/X/I"], "\u{4e2d}\n", 0, "X\n", ""),
			("C.UTF-8", &["s/[[:lower:]]/X/"], "\u{4e2d}\n", 0, "\u{4e2d}\n", ""),
			("C", &["s/[[:lower:]]/X/I"], "\u{4e2d}\n", 0, "\u{4e2d}\n", ""),
			// --posix checks no group reference.
			("C.UTF-8", &["--posix", r"/a/s//[\1]/"], "ab\n", 0, "[]b\n", ""),
			("C.UTF-8", &["--posix", r"s/a/[\1]/"], "ab\n", 0, "[]b\n", ""),
		];
		for (locale, args, stdin, code, out, err) in cases {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			host.set_test_var("LC_ALL", locale);
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			assert_eq!(
				(status, capture.out().as_str(), capture.err().as_str()),
				(code, out, err),
				"LC_ALL={locale} sed {args:?}"
			);
		}
		// A letter class repeated zero times leaves the search a byte at a
		// time, so an empty match falls inside `é` too: GNU sed 4.9's stdout,
		// as bytes, under `LC_ALL=C.UTF-8`.
		let (mut host, capture) = Host::for_test("sed", "\u{e9}a\n", "/");
		host.set_test_var("LC_ALL", "C.UTF-8");
		for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
			if let Ok(value) = std::env::var(var) {
				host.set_test_var(var, &value);
			}
		}
		let status = Sed { matches: test_matches(&[r"s/[[:alpha:]]\{0\}/-/g"]) }.run(&mut host);
		let (out, expected) = (capture.stdout(), b"-\xc3-\xa9-a-\n");
		let shown = |bytes: &[u8]| bytes.escape_ascii().to_string();
		assert_eq!((status, shown(&out)), (0, shown(expected)), "{}", capture.err());
	}

	/// A BRE's bracket expressions read a bare `[` as a member where each `[`
	/// byte is a whole character, as in C.UTF-8: `[é[[a]]` is the list of
	/// `é`, `[` and `a` and then a `]`, and `[é[\t][b[]]` two lists and a `]`,
	/// as a substitution's regex and as an address, as GNU sed 4.9 reads them;
	/// so is a `[` after an ASCII byte (`[x[[a]]`, `[a[\]]`). Failure mode: a
	/// `[` right after a byte outside ASCII was kept bare in every locale, so
	/// sed refused these scripts ("unclosed character class", exit 1) where GNU
	/// sed rewrites `é]` to `X`. Each expectation is GNU sed's measured answer,
	/// its row id beside it, with nothing on stderr.
	#[test]
	fn a_bare_open_bracket_in_a_bre_is_a_member_where_each_open_bracket_byte_is_a_character() {
		let run = |args: &[&str], stdin: &str| {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			host.set_test_var("LC_ALL", "C.UTF-8");
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			(status, capture.out(), capture.err())
		};
		let rows: [(&[&str], &str, &str); 22] = [
			(&["s/[é[[a]]/X/"], "é\n", "é\n"), // rxsed:sed:C.UTF-8:[é[[a]]:sed s:é
			(&["s/[é[[a]]/X/"], "é]\n", "X\n"), // rxsed:sed:C.UTF-8:[é[[a]]:sed s:é]
			(&["s/[é[[a]]/X/"], "éb]\n", "éb]\n"), // rxsed:sed:C.UTF-8:[é[[a]]:sed s:éb]
			(&[r"s/[é[\t][b[]]/X/"], "é\n", "é\n"), // rxsed:sed:C.UTF-8:[é[\t][b[]]:sed s:é
			(&[r"s/[é[\t][b[]]/X/"], "é]\n", "é]\n"), // rxsed:sed:C.UTF-8:[é[\t][b[]]:sed s:é]
			(&[r"s/[é[\t][b[]]/X/"], "[]\n", "[]\n"), // rxsed:sed:C.UTF-8:[é[\t][b[]]:sed s:[]
			(&[r"s/[é[\t][b[]]/X/"], "éb]\n", "X\n"), // rxsed:sed:C.UTF-8:[é[\t][b[]]:sed s:éb]
			(&["s/[é[[]]/X/"], "é]\n", "X\n"), // rxsed:sed:C.UTF-8:[é[[]]:sed s:é]
			(&["-n", "/[é[[a]]/p"], "é\n", ""), // rxsed:sedaddr:C.UTF-8:[é[[a]]:sed -n p:é
			(&["-n", "/[é[[a]]/p"], "é]\n", "é]\n"), // rxsed:sedaddr:C.UTF-8:[é[[a]]:sed -n p:é]
			// A `[` after an ASCII byte, as before.
			(&["s/[x[[a]]/X/"], "a]\n", "X\n"), // rxsed:sed:C.UTF-8:[x[[a]]:sed s:a]
			(&["s/[x[[a]]/X/"], "é\n", "é\n"), // rxsed:sed:C.UTF-8:[x[[a]]:sed s:é
			(&[r"s/[x[\t][b[]]/X/"], "[]\n", "[]\n"), // rxsed:sed:C.UTF-8:[x[\t][b[]]:sed s:[]
			(&[r"s/[x[\t][b[]]/X/"], "x\n", "x\n"), // rxsed:sed:C.UTF-8:[x[\t][b[]]:sed s:x
			(&[r"s/[a[\]]/X/"], "a]\n", "X\n"), // rxsed:sed:C.UTF-8:[a[\]]:sed s:a]
			(&[r"s/[a[\]]/X/"], "a\n", "a\n"), // rxsed:sed:C.UTF-8:[a[\]]:sed s:a
			(&[r"s/[a[\]]/X/"], "\\[]\n", "\\X\n"), // rxsed:sed:C.UTF-8:[a[\]]:sed s:\[]
			(&["-n", "/[x[[a]]/p"], "a]\n", "a]\n"), // rxsed:sedaddr:C.UTF-8:[x[[a]]:sed -n p:a]
			(&["-n", "/[x[[a]]/p"], "é\n", ""), // rxsed:sedaddr:C.UTF-8:[x[[a]]:sed -n p:é
			(&["-n", "/[x[[a]]/p"], "[]\n", "[]\n"), // rxsed:sedaddr:C.UTF-8:[x[[a]]:sed -n p:[]
			(&["s/[é[[]]/X/"], "é\n", "é\n"), // rxsed:sed:C.UTF-8:[é[[]]:sed s:é
			(&["s/[é[[]]/X/"], "[]\n", "X\n"), // rxsed:sed:C.UTF-8:[é[[]]:sed s:[]
		];
		for (args, stdin, expected) in rows {
			let (status, out, err) = run(args, stdin);
			assert_eq!(
				(status, out.as_str(), err.as_str()),
				(0, expected, ""),
				"LC_ALL=C.UTF-8 sed {args:?} on {stdin:?}"
			);
		}
	}

	/// In a bracket expression the character after a `[` that opens no `[:`,
	/// `[.` or `[=` is read as any other member, as GNU sed 4.9 reads it: in
	/// `[x[\t]` the `\t` is a TAB, and in `[x[]` the `]` closes the bracket
	/// expression; `[:`, `[.` and `[=` keep their own reading. This holds as a
	/// substitution's regex and as an address, and in a pattern space `N`
	/// builds, under `M`, for a negated bracket expression. Failure mode: that
	/// character was copied as typed, so `[x[\t]` held a backslash and a `t`
	/// and no TAB, and in `[x[]`, `[[]`, `[a[]`, `[^[]` and `[][]` the `]` did
	/// not close the bracket expression, which sed then refused. Each
	/// expectation is GNU sed's measured answer in C.UTF-8, its row id beside
	/// it.
	#[test]
	fn the_character_after_a_bare_open_bracket_is_read_as_any_member() {
		let run = |args: &[&str], stdin: &str| {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			host.set_test_var("LC_ALL", "C.UTF-8");
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			(status, capture.out(), capture.err())
		};
		let rows: [(&[&str], &str, &str); 46] = [
			(&[r"s/[x[\t]/X/"], "\t\n", "X\n"), // rzsed:shape:s:[x[\t]:TAB
			(&[r"s/[x[\t]/X/"], "\\\n", "\\\n"), // rzsed:shape:s:[x[\t]:\
			(&[r"s/[x[\t]/X/"], "t\n", "t\n"), // rzsed:shape:s:[x[\t]:t
			(&[r"s/[x[\t][b[]]/X/"], "\\[]\n", "\\[]\n"), // rzsed:shape:s:[x[\t][b[]]:\[]
			(&[r"s/[x[\t][b[]]/X/"], "\t[]\n", "X\n"), // rzsed:shape:s:[x[\t][b[]]:TAB[]
			(&[r"s/[x[\t][b[]]/X/"], "t[]\n", "t[]\n"), // rzsed:shape:s:[x[\t][b[]]:t[]
			(&["s/[x[]/X/"], "[\n", "X\n"), // rzsed:shape:s:[x[]:[
			(&["s/[[]/X/"], "[\n", "X\n"), // rzsed:shape:s:[[]:[
			(&[r"s/[x[\x41]/X/"], "A\n", "X\n"), // rzsed:shape:s:[x[\x41]:A
			(&[r"s/[x[\x41]/X/"], "\\\n", "\\\n"), // rzsed:shape:s:[x[\x41]:\
			(&["s/[a[]/X/"], "a]\n", "X]\n"), // rzsed:shape:s:[a[]:a]
			(&["s/[^[]/X/"], "[]\n", "[X\n"), // rzsed:shape:s:[^[]:[]
			(&["s/[[]]/X/"], "[]\n", "X\n"), // rzsed:shape:s:[[]]:[]
			(&["s/[][]/X/"], "x]\n", "xX\n"), // rzsed:shape:s:[][]:x]
			(&["s/[x[:alpha:]]/X/"], "a\n", "X\n"), // rzsed:shape:s:[x[:alpha:]]:a
			(&["s/[x[:alpha:]]/X/"], ":\n", ":\n"), // rzsed:shape:s:[x[:alpha:]]::
			(&[r"s/[x[\n]/X/"], "n\n", "n\n"), // rzsed:shape:s:[x[\n]:n
			(&[r"s/[x[\n]/X/"], "\\\n", "\\\n"), // rzsed:shape:s:[x[\n]:\
			(&[r"s/[x[\]]/X/"], "x]\n", "X\n"), // rzsed:shape:s:[x[\]]:x]
			(&[r"s/[x[\]]/X/"], "]\n", "]\n"), // rzsed:shape:s:[x[\]]:]
			(&["-n", r"/[x[\t]/p"], "\t\n", "\t\n"), // rzsed:shape:addr:[x[\t]:TAB
			(&["-n", r"/[x[\t]/p"], "t\n", ""), // rzsed:shape:addr:[x[\t]:t
			(&["-n", r"/[x[\t][b[]]/p"], "\t[]\n", "\t[]\n"), // rzsed:shape:addr:[x[\t][b[]]:TAB[]
			(&["-n", r"/[x[\t][b[]]/p"], "\\[]\n", ""), // rzsed:shape:addr:[x[\t][b[]]:\[]
			(&["-n", "/[x[]/p"], "[\n", "[\n"), // rzsed:shape:addr:[x[]:[
			(&["-n", "/[[]/p"], "[\n", "[\n"), // rzsed:shape:addr:[[]:[
			(&["-n", r"/[x[\x41]/p"], "A\n", "A\n"), // rzsed:shape:addr:[x[\x41]:A
			(&["-n", r"/[x[\x41]/p"], "\\\n", ""), // rzsed:shape:addr:[x[\x41]:\
			(&["-n", "/[a[]/p"], "a\n", "a\n"), // rzsed:shape:addr:[a[]:a
			(&["-n", "/[^[]/p"], "[\n", ""), // rzsed:shape:addr:[^[]:[
			(&["-n", "/[^[]/p"], "x\n", "x\n"), // rzsed:shape:addr:[^[]:x
			(&["-n", "/[[]]/p"], "[]\n", "[]\n"), // rzsed:shape:addr:[[]]:[]
			(&["-n", "/[[]]/p"], "[\n", ""), // rzsed:shape:addr:[[]]:[
			(&["-n", "/[][]/p"], "]\n", "]\n"), // rzsed:shape:addr:[][]:]
			(&["-n", "/[x[:alpha:]]/p"], "a\n", "a\n"), // rzsed:shape:addr:[x[:alpha:]]:a
			(&["-n", r"/[x[\n]/p"], "n\n", ""), // rzsed:shape:addr:[x[\n]:n
			(&["-n", r"/[x[\n]/p"], "x\n", "x\n"), // rzsed:shape:addr:[x[\n]:x
			(&["-n", r"/[x[\]]/p"], "x]\n", "x]\n"), // rzsed:shape:addr:[x[\]]:x]
			(&["-n", r"/[x[\]]/p"], "x\n", ""), // rzsed:shape:addr:[x[\]]:x
			(&["N;s/[^[]$/X/Mg"], "a\nb\n", "X\nX\n"), // rzsed:nm:s:N;s/[^[]$/X/Mg:a|b
			(&["N;s/[^[]$/X/Mg"], "x\n[\n", "X\n[\n"), // rzsed:nm:s:N;s/[^[]$/X/Mg:x|[
			(&[r"N;s/^[^x[\t]/X/Mg"], "\t\nt\n", "\t\nX\n"), // rzsed:nm:s:N;s/^[^x[\t]/X/Mg:TAB|t
			(&["N;s/[^x[]/X/Mg"], "[\na\n", "[\nX\n"), // rzsed:nm:s:N;s/[^x[]/X/Mg:[|a
			(&["N;s/[^x[]/X/Mg"], "a\nb\n", "X\nX\n"), // rzsed:nm:s:N;s/[^x[]/X/Mg:a|b
			(&[r"N;s/[^x[\n]/X/Mg"], "x\n[\n", "x\n[\n"), // rzsed:nm:s:N;s/[^x[\n]/X/Mg:x|[
			(&[r"s/[x[\t]/X/"], "\\[]\n", "\\X]\n"), // rzsed:shape:s:[x[\t]:\[]
		];
		for (args, stdin, expected) in rows {
			let (status, out, err) = run(args, stdin);
			assert_eq!(
				(status, out.as_str(), err.as_str()),
				(0, expected, ""),
				"LC_ALL=C.UTF-8 sed {args:?} on {stdin:?}"
			);
		}
		// `[:` and `[.` with no terminator are refused, as GNU sed refuses them.
		for args in [
			&["s/[x[:]/X/"][..], // rzsed:shape:s:[x[:]:x
			&["s/[x[./X/"],      // rzsed:shape:s:[x[.:x
			&["-n", "/[x[:]/p"], // rzsed:shape:addr:[x[:]:x
			&["-n", "/[x[./p"],  // rzsed:shape:addr:[x[.:x
		] {
			let (status, out, err) = run(args, "x\n");
			assert_eq!((status, out.as_str()), (1, ""), "LC_ALL=C.UTF-8 sed {args:?}: {err:?}");
			assert!(!err.is_empty(), "LC_ALL=C.UTF-8 sed {args:?}: no diagnostic");
		}
	}

	/// GNU sed 4.9's answers, the same in the C and C.UTF-8 locales. Under `M`
	/// a negated bracket expression holds no newline, and -z searches an `M`
	/// regex in each NUL-ended record on its own: no match holds a NUL, `^`
	/// and `$` match at a record's ends, and `.` and `[^x]` match no newline.
	/// `M` after an address regex, alone or with `I`, sets the same flag; no
	/// flag follows an empty regex, and under --posix `I` and `M` there are
	/// commands. Failure modes: `[^...]` matched the newline under `M`, `M`
	/// after an address was refused as an unknown command, and `I` was read
	/// after an empty regex and under --posix.
	#[test]
	fn a_negated_bracket_holds_no_newline_under_m() {
		for (args, stdin, expected) in [
			// Each NUL-ended record on its own under -z.
			(&["-z", "N;s/[^x]*/X/Mg"][..], "a\nb\0c\nd\0", "X\nX\0X\nX\0"),
			(&["-z", "N;s/^/X/Mg"], "a\nb\0c\nd\0", "Xa\nb\0Xc\nd\0"),
			(&["-z", "N;s/$/X/Mg"], "a\nb\0c\nd\0", "a\nbX\0c\ndX\0"),
			(&["-z", "N;s/b.c/X/M"], "a\nb\0c\nd\0", "a\nb\0c\nd\0"),
			// `^` after the NUL: the match starts in the second record.
			(&["-z", "N;s/^[^#]*=/Y/M"], "x\0k=v\0", "x\0Yv\0"),
			// A bracket that stops at the NUL still reaches `^` or `$` there.
			(&["-z", "N;/^[^#]*=/M!d"], "x\0k=v\0", "x\0k=v\0"),
			(&["-z", "N;/=[^#]*$/M!d"], "k=v\0x\0", "k=v\0x\0"),
			// The longest of `^` and `b` in each record.
			(&["-z", r"N;s/\(^\|b\)/[&]/Mg"], "a\0b\0", "[]a\0[b]\0"),
			(&["-Ez", "N;s/(^|b)/[&]/Mg"], "a\0b\0", "[]a\0[b]\0"),
			// No newline in a negated bracket expression under `M`.
			(&["N;s/[^[:alpha:]]/X/Mg"], "a1\n2b\n", "aX\nXb\n"),
			(&["N;N;s/[^x]*$/X/M"], "a\nb\nc\n", "X\nb\nc\n"),
			(&["N;s/[^a]/X/Mg"], "ab\nba\n", "aX\nXa\n"),
			(&["N;s/[^a]/X/IMg"], "aB\nba\n", "aX\nXa\n"),
			(&["N;s/[^x]*/X/M2"], "ab\ncd\n", "ab\nX\n"),
			(&["-E", "N;s/[^x]+/X/Mg"], "ab\ncd\n", "X\nX\n"),
			(&["N;s/a[^x]b/X/M"], "a\nb\n", "a\nb\n"),
			(&["N;s/[^]x]/Y/Mg"], "a\nb\n", "Y\nY\n"),
			(&["-n", "N;/a[^x]b/Mp"], "a\nb\n", ""),
			// Without `M` the newline is a member, and under it `\W` and
			// `[^\n]` read as before.
			(&["N;s/a[^x]b/X/"], "a\nb\n", "X\n"),
			(&["N;s/[^a]/X/g"], "ab\nba\n", "aXXXa\n"),
			(&[r"N;s/[^\n]/X/Mg"], "ab\ncd\n", "XX\nXX\n"),
			(&[r"N;s/\W/X/Mg"], "a b\nc\n", "aXbXc\n"),
			(&["N;s/a.b/X/M"], "a\nb\n", "a\nb\n"),
			// `M` after an address regex: `^` and `$` match beside a newline.
			(&["-n", "N;/a$/Mp"], "a\nb\n", "a\nb\n"),
			(&["-n", "N;/a$/p"], "a\nb\n", ""),
			(&["-n", "N;/^b/IMp"], "a\nB\n", "a\nB\n"),
			(&["-n", "N;/^b/MIp"], "a\nB\n", "a\nB\n"),
			(&["-n", "N;/^b/I Mp"], "a\nB\n", "a\nB\n"),
			(&["-n", "N;/^b/ Mp"], "a\nb\n", "a\nb\n"),
			(&["-n", "N;/^b/MMp"], "a\nb\n", "a\nb\n"),
			(&["-n", "N;/^b/M!p"], "a\nb\n", ""),
			(&["-n", "N;/^b/M{p;}"], "a\nb\n", "a\nb\n"),
			(&["-n", r"N;\,^b,Mp"], "a\nb\n", "a\nb\n"),
			(&["-En", "N;/^b|^c/Mp"], "a\nb\n", "a\nb\n"),
			(&["-n", "/^b/M,$p"], "a\nb\nc\n", "b\nc\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!(
				(code, capture.out().as_str()),
				(0, expected),
				"{args:?}: {}",
				capture.err()
			);
		}
		for (args, message) in [
			(&["-n", "/a/p;//Mp"][..], "char 8: cannot specify modifiers on empty regexp"),
			(&["-n", "/a/p;//Ip"], "char 8: cannot specify modifiers on empty regexp"),
			(&["-n", "--posix", "N;/^b/Mp"], "char 7: unknown command: `M'"),
			(&["-n", "--posix", "N;/^b/Ip"], "char 7: unknown command: `I'"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, "a\nb\n", "/");
			let err = format!("sed: -e expression #1, {message}\n");
			assert_eq!((code, capture.out().as_str(), capture.err()), (1, "", err), "{args:?}");
		}
	}

	const SEQ3: &str = "1\n2\n3\n";
	const SEQ5: &str = "1\n2\n3\n4\n5\n";
	const SEQ10: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

	#[test]
	fn step_addresses_answer_or_refuse_as_gnu() {
		// GNU sed 4.9 reads `first~step` as one address, which it tests on
		// each line, and no digits after the `~` of `first~` as 0: `first~` is
		// the line `first`.
		for (args, input, expected, status) in [
			// `0~` is line 0, which a regex may end.
			(&["-n", "0~,/2/p"][..], SEQ5, "1\n2\n", 0),
			(&["-n", "1d;1~2p"], SEQ5, "3\n5\n", 0),
			(&["-n", "2~3,+1p"], SEQ10, "2\n3\n5\n6\n8\n9\n", 0),
			(&["-n", "0~4,5p"], SEQ10, "4\n5\n8\n", 0),
			// One address, which `Q` takes, and on which `c` writes its text
			// at each line.
			(&["-n", "1~2Q 5"], SEQ3, "", 5),
			(&["-n", "1~2c foo"], SEQ3, "foo\nfoo\n", 0),
			(&["1~2!c foo"], SEQ3, "1\nfoo\n3\n", 0),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, input, "/");
			let out = capture.out();
			assert_eq!((code, out.as_str()), (status, expected), "{args:?}: {}", capture.err());
		}
		// What GNU refuses is refused with GNU's message, and nothing runs: a
		// `~` after an address that is no line number, which is a command;
		// line 0 alone; a `,` with no address after it; `--posix`'s `l` with
		// two addresses.
		for (args, input, message) in [
			(&["-n", "$~2p"][..], SEQ5, "char 2: unknown command: `~'"),
			(&["-n", "$~p"], SEQ5, "char 2: unknown command: `~'"),
			(&["-n", "/1/~p"], SEQ5, "char 4: unknown command: `~'"),
			(&["-n", "/1/I~p"], SEQ5, "char 5: unknown command: `~'"),
			(&["-n", "/1/~2p"], SEQ5, "char 4: unknown command: `~'"),
			(&["/a/~2p"], "a\n", "char 4: unknown command: `~'"),
			(&["-n", "0~p"], SEQ5, "char 3: invalid usage of line address 0"),
			(&["-n", "0~,p"], SEQ5, "char 4: unexpected `,'"),
			(&["--posix", "-n", "1,2l"], SEQ3, "char 4: command only uses one address"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, input, "/");
			assert_eq!(
				(code, capture.out().as_str(), capture.err()),
				(1, "", format!("sed: -e expression #1, {message}\n")),
				"{args:?}"
			);
		}
	}

	#[test]
	fn ranges_end_as_gnu_ends_them() {
		// As GNU sed 4.9 does: a range whose first address is a line number
		// starts on the first line at or past it that the command sees, once;
		// one that ends at a line number the command passed ends unselected,
		// and an `addr,+N` or `addr,~N` past such a line ends selected; `c`
		// writes its text where the range ends, and not where the input ends
		// inside it.
		for (args, input, expected) in [
			(&[r"3,4c\X"][..], SEQ5, "1\n2\nX\n5\n"),
			(&[r"1,+0d;3,4c\X"], SEQ5, "2\nX\n5\n"),
			(&[r"3,10c\X"], SEQ5, "1\n2\n"),
			(&[r"2,+1c\X"], SEQ5, "1\nX\n4\n5\n"),
			(&[r"2,3!c\X"], SEQ5, "X\n2\n3\nX\nX\n"),
			(&[r"3d;2,4c\X"], SEQ5, "1\nX\n5\n"),
			(&["-n", "3d;2,+1p"], SEQ10, "2\n4\n"),
			(&["-n", "4d;2,~4p"], SEQ10, "2\n3\n5\n"),
			(&["-n", "$!N;3,5p"], SEQ10, "3\n4\n"),
			(&["-n", "$!N;3,4p"], SEQ10, "3\n4\n"),
			(&["-n", "$!N;3,+1p"], SEQ10, "3\n4\n5\n6\n"),
			(&["-n", "$!N;3,~4p"], SEQ10, "3\n4\n5\n6\n7\n8\n"),
			(&[r"$!N;3,5c\X"], SEQ10, "1\n2\n5\n6\n7\n8\n9\n10\n"),
			(&["-n", "2d;2,3p"], SEQ10, "3\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, input, "/");
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
		// `$` is the last line of the input that holds one: where the files
		// after it are empty, `/dev/null` or a directory, a range to `$` ends
		// there and `c` writes its text, and `$`, `n` and `N` read past them
		// (the line of standard input before `/dev/null` is the last).
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("g"), "p\nq\n").unwrap();
		std::fs::write(dir.path().join("e"), "").unwrap();
		std::fs::write(dir.path().join("f1"), "a\nb\nc\n").unwrap();
		std::fs::create_dir(dir.path().join("d")).unwrap();
		for (args, stdin, expected) in [
			(&["-n", "$p", "-", "/dev/null"][..], "1\n2\n", "2\n"),
			(&["2,$c\\\nCH", "g", "e"], "", "p\nCH\n"),
			(&["1,$c\\\nCH", "g", "e"], "", "CH\n"),
			(&["/p/,$c\\\nCH", "g", "e"], "", "CH\n"),
			(&["/q/,$c\\\nCH", "g", "e"], "", "p\nCH\n"),
			(&[r"2,$c\X", "f1", "/dev/null"], "", "a\nX\n"),
			(&["-n", "$p", "f1", "e", "d"], "", "c\n"),
			(&["$!N;s/\\n/+/", "f1", "e", "d"], "", "a+b\nc\n"),
			(&["n;d", "f1", "e", "d"], "", "a\nc\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, dir.path());
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, expected), "{args:?}: {}", capture.err());
		}
		// GNU sed passes an operand it cannot open as empty, so the line before
		// it is the last; it reports the operand, and exits 2.
		let args = ["2,$c\\\nCH", "f1", "nofile"];
		let (code, capture) = crate::host::run_util::<Sed>(&args, "", dir.path());
		assert_eq!((code, capture.out().as_str()), (2, "a\nCH\n"), "{args:?}: {}", capture.err());
		// A file under /proc reports a size of 0, but a read finds its line.
		#[cfg(target_os = "linux")]
		{
			let args = ["-n", "$=", "f1", "/proc/sys/kernel/ostype"];
			let (code, capture) = crate::host::run_util::<Sed>(&args, "", dir.path());
			assert_eq!((code, capture.out().as_str()), (0, "4\n"), "{args:?}: {}", capture.err());
		}
		// Under -i, which implies -s, each file is an input of its own: a
		// range to `$` ends at each file's last line, where `c` writes its
		// text, and one that the file ends inside writes none.
		for (script, other, edited) in [
			("2,$c\\\nCH", "e", ["a\nCH\n", ""]),
			("2,$c\\\nCH", "f4", ["a\nCH\n", "p\nCH\n"]),
			("2,3c\\\nCH", "f4", ["a\nCH\n", "p\n"]),
		] {
			std::fs::write(dir.path().join("f1"), "a\nb\nc\n").unwrap();
			std::fs::write(dir.path().join("f4"), "p\nq").unwrap();
			let args = ["-i", script, "f1", other];
			let (code, capture) = crate::host::run_util::<Sed>(&args, "", dir.path());
			assert_eq!(code, 0, "{args:?}: {}", capture.err());
			let read = |name: &str| std::fs::read(dir.path().join(name)).unwrap_or_default();
			let files = [read("f1"), read(other)];
			assert_eq!(files, edited.map(|text| text.as_bytes().to_vec()), "{args:?}");
		}
	}

	#[test]
	fn y_reads_its_strings_and_escapes_as_gnu() {
		// GNU sed 4.9's stdout. In a UTF-8 locale `y` reads characters, and a
		// byte that starts none as one, and the first target of a character
		// holds; in the C locale it reads bytes. `\xHH` and `\dNNN` are bytes,
		// a backslash before a character of no escape is that character, one
		// before the delimiter the delimiter, even an escape letter, and `\c`
		// takes the next one, escaped or not.
		let cases: [(&str, &str, &[u8], &[u8]); 24] = [
			("C.UTF-8", "y/aa/12/", b"a\n", b"1\n"),
			("C.UTF-8", "y/aba/123/", b"ab\n", b"12\n"),
			("C.UTF-8", "y/\u{e9}\u{e9}/12/", b"caf\xc3\xa9\n", b"caf1\n"),
			("C.UTF-8", r"y/a\xff/\xffa/", b"a\xff\n", b"\xffa\n"),
			("C.UTF-8", "y/ab/\u{10ff80}\\xff/", b"ab\n", b"\xf4\x8f\xbe\x80\xff\n"),
			("C.UTF-8", "y/ab/\\xe9\u{10ff80}/", b"ab\n", b"\xe9\xf4\x8f\xbe\x80\n"),
			("C.UTF-8", "y/\\x80/\u{10ff80}/", b"x\x80\n", b"x\xf4\x8f\xbe\x80\n"),
			("C.UTF-8", r"y/\xe9/e/", b"caf\xe9 foo\n", b"cafe foo\n"),
			("C.UTF-8", r"y/\xe9/e/", b"caf\xc3\xa9\n", b"caf\xc3\xa9\n"),
			("C.UTF-8", r"y/\xc3\xa9/e/", b"caf\xc3\xa9\xff\n", b"cafe\xff\n"),
			("C.UTF-8", r"y/e/\xe9/", b"cafe\n", b"caf\xe9\n"),
			("C.UTF-8", r"y/e/\xc3\xa9/", b"cafe\n", b"caf\xc3\xa9\n"),
			("C", r"y/\xc3\xa9/eE/", b"caf\xc3\xa9\n", b"cafeE\n"),
			("C", r"y/\&/x/", b"a&c\n", b"axc\n"),
			("C", r"y/\q/x/", b"aqc\n", b"axc\n"),
			("C", r"y/a\bc/xyz/", b"abc\n", b"xyz\n"),
			("C", r"y/a/\d300/", b"abc\n", b",bc\n"),
			("C", r"y/\d300/x/", b"a,c\n", b"axc\n"),
			("C", r"y/\c//", b"abc\n", b"abc\n"),
			("C", r"y/\c\//x/", b"abo\n", b"abx\n"),
			("C", r"y/\c\\/x/", b"a\x1cc\n", b"axc\n"),
			("C", "N;y/\\\n/x/", b"a\nb\n", b"axb\n"),
			("C", r"yn\nnxn", b"n\n", b"x\n"),
			("C.UTF-8", r"ya\aaxa", b"a\n", b"x\n"),
		];
		let dir = tempfile::tempdir().unwrap();
		for (locale, script, stdin, out) in cases {
			let ran = run(locale, &[script], stdin, dir.path());
			assert_eq!(ran, (0, out.to_vec(), String::new()), "{locale} {script:?}");
		}

		// GNU sed 4.9's errors, exit 1.
		let errors: [(&str, &str, &str); 5] = [
			("C", "y/\u{e9}/e/", "char 7: strings for `y' command are different lengths"),
			("C", "y/ab/\u{10ff80}c/", "char 11: strings for `y' command are different lengths"),
			("C", r"y/\u0061/x/", "char 11: strings for `y' command are different lengths"),
			("C", r"y/a/\u0078/", "char 11: strings for `y' command are different lengths"),
			("C", r"y/a/\c\q/", r"char 9: recursive escaping after \c not allowed"),
		];
		for (locale, script, message) in errors {
			let ran = run(locale, &[script], b"abc\n", dir.path());
			let err = format!("sed: -e expression #1, {message}\n");
			assert_eq!(ran, (1, Vec::new(), err), "{locale} {script:?}");
		}

		// A `y` error comes before a later `w` file is opened.
		for (locale, script) in [("C", "y/\u{e9}/e/"), ("C.UTF-8", r"y/\xc3\xa9/ab/")] {
			std::fs::write(dir.path().join("o"), "keep\n").unwrap();
			let (status, ..) = run(locale, &["-e", script, "-e", "w o"], b"x\n", dir.path());
			assert_eq!(status, 1, "{locale} {script:?}");
			assert_eq!(std::fs::read_to_string(dir.path().join("o")).unwrap(), "keep\n");
		}
	}

	/// Where this process cannot tell the shell's `LC_CTYPE` (its `LOCPATH` is
	/// not this process's), `y` reads by characters, as before it read by the
	/// locale. GNU sed 4.9's answer.
	#[test]
	fn y_reads_by_characters_where_the_locale_cannot_be_told() {
		let (mut host, capture) = Host::for_test("sed", "\u{e9}\n", "/");
		host.set_test_var("LC_ALL", "C.UTF-8");
		let ours = std::env::var("LOCPATH").unwrap_or_else(|_| "/usr/lib/locale".to_owned());
		host.set_test_var("LOCPATH", &format!("{ours}/."));
		let status = Sed { matches: test_matches(&["y/\u{e9}/e/"]) }.run(&mut host);
		assert_eq!((status, capture.stdout()), (0, b"e\n".to_vec()), "{}", capture.err());
	}

	/// Where this process cannot tell the shell's `LC_CTYPE` (its `LOCPATH` is
	/// not this process's), `y` keeps the last mapping of a repeated source
	/// character, as before it read by the locale. GNU sed 4.9's answer in C.
	#[test]
	fn y_keeps_the_last_mapping_where_the_locale_cannot_be_told() {
		let (mut host, capture) = Host::for_test("sed", "a\n", "/");
		host.set_test_var("LC_ALL", "C");
		let ours = std::env::var("LOCPATH").unwrap_or_else(|_| "/usr/lib/locale".to_owned());
		host.set_test_var("LOCPATH", &format!("{ours}/."));
		let status = Sed { matches: test_matches(&["y/aa/12/"]) }.run(&mut host);
		assert_eq!((status, capture.stdout()), (0, b"2\n".to_vec()), "{}", capture.err());
	}

	/// A class name written without its outer brackets in a bracket
	/// expression, `[:alpha:]` or `[^:alpha:]`, is refused once the pattern
	/// compiles, as GNU sed 4.9 refuses it: exit 4, with its message placed
	/// nowhere in the script, before any input is read, in an address or an
	/// `s` command, in a BRE or an ERE, under `I` too, in C and in C.UTF-8. A
	/// list that holds a class, a range or no member but `:`, or whose last
	/// member is not `:`, names no class, and an error of the pattern's syntax
	/// comes first. Failure mode: the brackets were read as the list of their
	/// characters, so `s/[:alpha:]/X/` turned `a:` into `X:`, exit 0. Each
	/// expectation is GNU sed 4.9's.
	#[test]
	fn a_class_name_without_its_outer_brackets_is_refused_with_exit_4() {
		let message = "sed: character class syntax is [[:space:]], not [:space:]\n";
		let refused: [(&[&str], &str); 12] = [
			(&["s/[:alpha:]/X/"], "a:\n"),
			(&["s/[:alpha:]/x/"], "x\n"),
			(&[r"s/\([:alpha:]\)/x/"], "x\n"),
			(&["s/[:alpha:]/x/"], ""),
			(&["-n", "1p;2s/[:alpha:]/x/"], "a\nb\n"),
			(&["-e", "p", "-e", "s/[:alpha:]/x/"], "x\n"),
			(&["-n", "/[:alpha:]/p"], "x\n"),
			(&["-E", "s/[:alpha:]/x/"], "x\n"),
			(&["s/[:alpha:]/x/I"], "x\n"),
			(&["s/[:a:]/y/"], "a:\n"),
			(&["s/[^:alpha:]/y/"], "x\n"),
			(&["s/x[:alpha:]/y/"], "xa\n"),
		];
		for locale in ["C", "C.UTF-8"] {
			for (args, stdin) in refused {
				let (mut host, capture) = Host::for_test("sed", stdin, std::path::Path::new("/"));
				host.set_test_var("LC_ALL", locale);
				let status = Sed { matches: test_matches(args) }.run(&mut host);
				let ran = (status, capture.out(), capture.err());
				assert_eq!(ran, (4, String::new(), message.to_owned()), "{locale} {args:?}");
			}
		}
		for (args, stdin, out) in [
			(&["s/[[:alpha:]]/y/"][..], "x\n", "y\n"),
			(&["s/[:alpha]/y/"][..], "x\n", "x\n"),
			(&["s/[::]/y/"][..], "x:\n", "xy\n"),
			(&["s/[:]/y/"][..], "x:\n", "xy\n"),
			(&["s/[:a-z:]/y/"][..], "x\n", "y\n"),
			(&["s/[:[:alpha:]:]/y/"][..], "x\n", "y\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!((code, capture.out().as_str()), (0, out), "{args:?}: {}", capture.err());
		}
		let (code, capture) = crate::host::run_util::<Sed>(&["-E", "s/[:alpha:](/x/"], "x\n", "/");
		assert_eq!(
			(code, capture.out(), capture.err()),
			(1, String::new(), "sed: -e expression #1, char 15: Unmatched ( or \\(\n".to_owned())
		);
	}

	#[test]
	fn blocks_nested_a_hundred_thousand_deep_run_as_gnu() {
		// GNU sed 4.9 runs a script of blocks nested 100,000 deep, which must
		// not overflow the stack while it is compiled, linked or dropped.
		let blocks = format!("{}p{}", "{".repeat(100_000), "}".repeat(100_000));
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", &blocks], "a\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "a\n"), "{}", capture.err());
	}

	#[test]
	fn unclosed_deep_blocks_are_refused_with_exit_1() {
		// GNU sed 4.9 refuses them with "unmatched `{'" and exit 1.
		let blocks = format!("{}p", "{".repeat(100_000));
		let (code, capture) = crate::host::run_util::<Sed>(&["-n", &blocks], "a\n", "/");
		let err = capture.err();
		assert_eq!((code, capture.out().as_str()), (1, ""), "{err}");
		assert!(err.starts_with("sed: ") && err.contains("unmatched `{'"), "{err}");
	}

	#[test]
	fn groups_nested_three_thousand_deep_answer_as_gnu() {
		// GNU sed 4.9 matches a pattern of groups nested 3,000 deep.
		let groups = format!("s/{}a{}/x/", "(".repeat(3_000), ")".repeat(3_000));
		let (code, capture) = crate::host::run_util::<Sed>(&["-E", &groups], "a\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "x\n"), "{}", capture.err());
	}

	#[test]
	fn groups_nested_a_hundred_thousand_deep_are_refused_and_the_process_lives() {
		// GNU sed 4.9 overflows its stack on such a pattern and dies; the
		// builtin refuses it with exit 1, and the process lives on.
		let groups = format!("s/{}a|b{}/X/", "(".repeat(100_000), ")".repeat(100_000));
		let (code, capture) = crate::host::run_util::<Sed>(&["-E", &groups], "a\n", "/");
		let err = capture.err();
		assert_eq!((code, capture.out().as_str()), (1, ""), "{err}");
		assert!(err.starts_with("sed: "), "{err}");
	}

	/// Groups nested 3,000 deep, in a pattern with no back-reference, are
	/// matched within little memory, as GNU sed 4.9 matches them (in 22 MiB):
	/// in an `s` command, in an ERE and in a BRE, where the replacement names
	/// group 1 or 9, and in an address and the `s//` that reuses it. A script
	/// names groups 1 to 9 alone, so the engine keeps room for no other.
	/// Failure mode: it kept room for each of the 3,000 groups in each state
	/// of a search, which took some 560 MiB more at its peak, near the 700 MiB
	/// a process of the measures may take. The bound here is 128 MiB. Each
	/// output is GNU sed 4.9's.
	#[cfg(target_os = "linux")]
	#[test]
	fn groups_nested_three_thousand_deep_are_matched_within_little_memory() {
		let ere = format!("{}a{}", "(".repeat(3_000), ")".repeat(3_000));
		let bre = format!("{}a{}", r"\(".repeat(3_000), r"\)".repeat(3_000));
		let peak_kib = || {
			// SAFETY: rusage is an integer record that may be zero-initialized.
			let mut usage = unsafe { std::mem::zeroed::<libc::rusage>() };
			// SAFETY: usage is a valid writable rusage record.
			assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_SELF, &raw mut usage) }, 0);
			usage.ru_maxrss
		};
		let start = peak_kib();
		for (args, out) in [
			(vec!["-E".to_owned(), format!("s/{ere}/X/")], "X\nb\nXb\nxyz\n"),
			(vec![format!("s/{bre}/X/")], "X\nb\nXb\nxyz\n"),
			(vec!["-E".to_owned(), format!(r"s/{ere}/[\1]/")], "[a]\nb\n[a]b\nxyz\n"),
			(vec![format!(r"s/{bre}/<\9>/")], "<a>\nb\n<a>b\nxyz\n"),
			(vec!["-E".to_owned(), "-n".to_owned(), format!("/{ere}/p")], "a\nab\n"),
			(vec!["-E".to_owned(), "-n".to_owned(), format!("/{ere}/{{s//X/p}}")], "X\nXb\n"),
		] {
			let args: Vec<&str> = args.iter().map(String::as_str).collect();
			let (code, capture) = crate::host::run_util::<Sed>(&args, "a\nb\nab\nxyz\n", "/");
			assert_eq!((code, capture.out().as_str()), (0, out), "{}", capture.err());
		}
		let grew = peak_kib() - start;
		assert!(grew < 128 << 10, "the searches took {grew} KiB more at their peak");
	}

	/// GNU sed 4.9's answers. In a regex and a bracket expression `\u` and
	/// `\U` are the letters `u` and `U`; they convert case only in a
	/// replacement. Failure mode: they were read as Unicode escapes, so
	/// `s/\u007bx/Y/` searched `{x`, `s/\u0028x)/Y/` opened a group and
	/// `[\u003a]` was `[:]`.
	#[test]
	fn builtin_reads_u_escapes_in_a_regex_as_the_letters() {
		for (args, stdin, out) in [
			(&[r"s/\u007bx/Y/"][..], "u007bx\n{x\n", "Y\n{x\n"),
			(&[r"s/\U0000007bx/Y/"][..], "U0000007bx\n", "Y\n"),
			(&[r"s/\u0061/Y/"][..], "u0061\na\n", "Y\na\n"),
			(&["-E", r"s/\u0061/Y/"][..], "u0061\na\n", "Y\na\n"),
			(&["-n", r"/\u0061/p"][..], "u0061\na\n", "u0061\n"),
			(&[r"s/x\u/Y/"][..], "xu\n", "Y\n"),
			// With no escape read there is no bracket to read as a class.
			(&[r"s/\u005b:alpha:]/X/"][..], "x\n", "x\n"),
			// In a bracket the backslash and the letter are members.
			(&[r"s/[\u003a]/X/"][..], "u\n:\n\\\n", "X\n:\nX\n"),
			(&[r"s/[\U0000003a]/X/"][..], "U\n", "X\n"),
			(&[r"s/[\u003aa\u003a]/X/"][..], "b\n", "b\n"),
			// So they are in an ERE, which goes to the engine as it is.
			(&["-E", r"s/[\u003a]/X/"][..], "u\n:\n\\\n", "X\n:\nX\n"),
			(&["-E", r"s/[\U-_]/X/"][..], "U\n_\n\\\nu\nT\n", "X\nX\nX\nu\nT\n"),
			(&["-E", r"s/[\U-_]/X/I"][..], "a\nu\nU\n_\n\\\n`\n", "a\nX\nX\nX\nX\n`\n"),
			// Under `I` an escaped `u` matches nothing, while `U` matches either
			// case.
			(&["-n", r"/\u0061/Ip"][..], "u0061\nU0061\na\nA\n", ""),
			(&[r"s/x\u*/Y/I"][..], "xu\nxU\n", "Yu\nYU\n"),
		] {
			let (code, capture) = crate::host::run_util::<Sed>(args, stdin, "/");
			assert_eq!((code, capture.out().as_str()), (0, out), "{args:?}: {}", capture.err());
		}
		let (code, capture) = crate::host::run_util::<Sed>(&["-E", r"s/\u0028x)/Y/"], "u0028x)\n", "/");
		assert_eq!(
			(code, capture.out().as_str(), capture.err()),
			(1, "", "sed: -e expression #1, char 13: Unmatched ) or \\)\n".to_owned())
		);
		// Under `I` GNU reads a bracket's ranges with their ends in upper case,
		// and in C as written too: there the pattern matches only in a pattern
		// space where it matches with its ranges as written, and each match it
		// finds is one with their ends in upper case. Failure mode: a range held
		// only what both readings hold, so `au` became `aX`.
		for (locale, args, stdin, out) in [
			("C", &[r"s/[a-\u]/X/I"][..], "a\nu\nU\n!\n", "a\nX\nX\n!\n"),
			("C.UTF-8", &[r"s/[a-\u]/X/I"][..], "a\nu\nU\n!\n", "X\nX\nX\n!\n"),
			("C", &[r"s/[\u0061-z]/X/I"][..], "_\n[\n", "_\n[\n"),
			("C", &[r"s/[1-z]/X/I"][..], "_\na\nZ\n", "_\nX\nX\n"),
			("C", &["-E", r"s/[^\U-u]/X/I"][..], "a\nu\nU\n1\n:\n", "a\nu\nU\nX\nX\n"),
			("C.UTF-8", &["-E", r"s/[^\U-u]/X/I"][..], "a\nu\nU\n1\n:\n", "X\nu\nU\nX\nX\n"),
			("C", &[r"s/[a-\u]/X/I"][..], "au\n", "Xu\n"),
			("C", &[r"s/[a-\u]/X/Ig"][..], "ua\n", "XX\n"),
			("C", &[r"s/[a-\u]*/X/I"][..], "au\n", "X\n"),
			("C", &[r"s/[a-\u]/X/2I"][..], "aau\n", "aXu\n"),
			("C", &[r"s/^[a-\u]/X/I"][..], "au\n", "au\n"),
			("C", &["-E", r"s/[a-\u]+/X/I"][..], "ua\n", "X\n"),
			("C", &[r"s/[a-\u]\|b/X/Ig"][..], "ab\na\n", "XX\na\n"),
			// Where the ranges as written decide, a back-reference matches any
			// text.
			("C", &[r"s/\([a-\u]\)\1/X/I"][..], "aau\naauu\naa\n", "Xu\nXuu\naa\n"),
			("C", &[r"s/\([a-\u]\)\1b/X/I"][..], "uxbaab\nubaab\n", "uxbX\nubX\n"),
			("C", &[r"s/\([^1-z]\)\1*/X/I"][..], "_!\n", "X!\n"),
			("C", &[r"s/[^\U-u]/X/I"][..], "a!\n", "X!\n"),
			("C", &[r"s/[^1-z]/X/I"][..], "_!\na_\n", "X!\na_\n"),
			// With its ends in upper case `[u-~]` holds what has its upper case
			// from `U` to `~`: `_` and `Z`, not `a`.
			("C", &[r"s/[^u-~]/X/I"][..], "a\n_\n[\n`\nU\nau\n", "X\n_\n[\n`\nU\nXu\n"),
			("C", &[r"s/[u-~]/X/Ig"][..], "aZ:1\n", "aX:1\n"),
			("C", &["-n", r"/[a-\u][1-z]/Ip"][..], "u_a1\nu_\n", "u_a1\n"),
			("C", &["-n", r"/[1-z]/Ip"][..], "_\n", ""),
			("C", &["-n", r"/[a-\u]/I{s//X/;p}"][..], "a\nu\nau\n", "X\nXu\n"),
			("C", &[r"s/[a-\u]/X/I;ta;s/$/ no/;:a"][..], "au\na\n", "Xu\na no\n"),
			("C", &[r"N;s/^[a-\u]$/X/MIg"][..], "u\na\n", "X\nX\n"),
			("C", &["-z", r"N;s/[a-\u]/X/MIg"][..], "u\0a\0", "X\0X\0"),
			("C", &["-z", r"N;s/^[a-\u]$/X/MIg"][..], "a\0u\0", "X\0X\0"),
			// As written `a-B` holds nothing, so negated it holds any character.
			("C", &[r"s/[^a-B]1\|[a-\u]2/X/I"][..], "a1b2\n", "a1X\n"),
			// A range with an end `<` or `>`, which the engine refused escaped.
			("C", &[r"s/[<-z]/X/I"][..], "<\n", "X\n"),
			("C", &[r"s/[!->]/X/I"][..], "!\n>\n-\n.\n", "X\nX\nX\nX\n"),
			("C", &[r"s/[^<-z]/X/I"][..], "<\n;\n", "<\nX\n"),
			("C", &["-E", r"s/[0->]/X/I"][..], "0\n>\n?\n", "X\nX\n?\n"),
			("C", &[r"s/[>-a]/X/Ig"][..], ">a\n", "XX\n"),
		] {
			let (mut host, capture) = Host::for_test("sed", stdin, std::path::Path::new("/"));
			host.set_test_var("LC_ALL", locale);
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let status = Sed { matches: test_matches(args) }.run(&mut host);
			let err = capture.err();
			assert_eq!((status, capture.out().as_str()), (0, out), "{locale} {args:?}: {err}");
		}
		// A range whose ends run backwards in upper case is refused.
		let (mut host, capture) = Host::for_test("sed", "a\n", std::path::Path::new("/"));
		host.set_test_var("LC_ALL", "C");
		let status = Sed { matches: test_matches(&[r"s/[Z-a]/X/I"]) }.run(&mut host);
		assert_eq!((status, capture.out().as_str()), (1, ""), "{}", capture.err());
		// A character the script holds is that character, the one `\u` once
		// stood for (U+10FF75) and the first that now stands for it (U+FDD0)
		// too. Failure mode: U+10FF75 was read as `\u`.
		let copied: Vec<(&str, String)> = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
			.into_iter()
			.filter_map(|var| std::env::var(var).ok().map(|value| (var, value)))
			.collect();
		for locale in ["C", "C.UTF-8"] {
			for (args, stdin, out) in [
				(&["s/\u{10ff75}/X/"][..], "\u{10ff75}\n", "X\n"),
				(&["s/\\u\u{10ff75}/X/"][..], "u\u{10ff75}\n", "X\n"),
				(&["s/x\\u*\u{10ff75}/Y/I"][..], "x\u{10ff75}\nxu\u{10ff75}\n", "Y\nxu\u{10ff75}\n"),
				(&["-n", "/\u{10ff75}/p"][..], "\u{10ff75}\nu\n", "\u{10ff75}\n"),
				(&["-E", "s/\u{10ff75}|\\u/X/"][..], "u\n\u{10ff75}\n", "X\nX\n"),
				(&["-E", "s/\u{10ff75}|\\u/X/I"][..], "u\n\u{10ff75}\n", "u\nX\n"),
				(&["s/\\u\u{fdd0}/X/"][..], "u\u{fdd0}\n", "X\n"),
				(&["s/\\u\u{fdd0}/X/I"][..], "u\u{fdd0}\n", "u\u{fdd0}\n"),
			] {
				let (mut host, capture) = Host::for_test("sed", stdin, std::path::Path::new("/"));
				host.set_test_var("LC_ALL", locale);
				for (var, value) in &copied {
					host.set_test_var(var, value);
				}
				let status = Sed { matches: test_matches(args) }.run(&mut host);
				let err = capture.err();
				assert_eq!((status, capture.out().as_str()), (0, out), "{locale} {args:?}: {err}");
			}
		}
		let (mut host, capture) = Host::for_test("sed", "u\n\u{10ff75}\n", std::path::Path::new("/"));
		host.set_test_var("LC_ALL", "C.UTF-8");
		for (var, value) in &copied {
			host.set_test_var(var, value);
		}
		let status = Sed { matches: test_matches(&["s/[\u{10ff75}]/X/"]) }.run(&mut host);
		assert_eq!((status, capture.out().as_str()), (0, "u\nX\n"), "{}", capture.err());
	}
}
