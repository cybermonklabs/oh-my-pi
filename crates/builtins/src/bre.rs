//! Translate POSIX BREs and EREs for the Rust regex engines used by
//! `grep`, `sed`, and `nl`.

#[cfg(any(feature = "util.grep", feature = "util.sed"))]
use std::borrow::Cow;
use std::{iter::Peekable, str::Chars};

/// Whether the target engine supports back-references.
///
/// `sed` compiles with `fancy-regex`, which does; `grep` compiles with
/// `grep-regex` (the `regex` crate), which does not. When back-references are
/// unsupported the sequence is passed through unchanged, leaving the caller's
/// own compilation failure to decide what happens next.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum Backrefs {
	Supported,
	Unsupported,
}

/// Whether a `*` or `\{…\}` may follow another repetition (`a**`, `a\+*`).
///
/// GNU sed refuses it ("Invalid preceding regular expression"); GNU grep and
/// `nl` accept it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum StackedRepeats {
	Allowed,
	Refused,
}

/// What a BRE `\{` with nothing to repeat is, which the GNU tools read apart.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum LoneBrace {
	/// Text, as GNU grep and nl read it: `grep -c '\{'` counts a line
	/// holding `{`.
	Literal,
	/// An error, as GNU sed reads it: "Invalid preceding regular
	/// expression".
	Invalid,
}

/// How a bracket range reads where case does not matter. glibc checks the
/// range against the upper case of its ends, in the locale's rules, and
/// refuses one whose upper-cased ends run backwards: `[Z-a]`, and in a UTF-8
/// locale `[Z-ı]`, whose `ı` upper-cases to `I`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum RangeCase {
	/// Case matters: a range runs between its ends as written.
	Exact,
	/// glibc's reading in a UTF-8 locale, GNU grep's `-i` and GNU sed's `I`
	/// there: a character is in the range where its upper case runs between
	/// the upper-cased ends, so `[a-Z]` holds `b`, and `[A-z]` and `[Z-~]` hold
	/// no `_` and no `a`.
	Folded,
	/// GNU grep's `-i` in the C locale, and GNU sed's `I` there on an address
	/// with `M`, where GNU's dfa alone reads a range, as written, in a bracket
	/// that holds no equivalence class and no collating symbol: `[A-z]` holds
	/// `_`, and `[a-Z]` holds nothing. Elsewhere in the C locale the `I` flag
	/// of GNU sed reads a pattern both as `Written` and as `FoldedAscii`
	/// (`sed`'s `compile_regex`).
	Written,
	/// glibc's reading in the C locale: as `Folded`, in ASCII's case rules.
	/// GNU's dfa leaves a bracket that holds an equivalence class or a
	/// collating symbol to glibc, so under `Written` such a bracket reads so:
	/// `[[=a=]a-Z]` holds `b`, and `[[=a=]A-z]` no `_`.
	FoldedAscii,
}

/// How the locale writes a character outside ASCII: as one character, in a
/// UTF-8 locale, or as the bytes of its UTF-8, each a character, in the C
/// locale, where GNU grep refuses a collating symbol or an equivalence class
/// of such a character (`[[.é.]]`, `[[=é=]]`) as several collating elements.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum Encoding {
	Utf8,
	Bytes,
}

/// A pattern the BRE dialect cannot express.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(
	not(any(feature = "util.grep", feature = "util.sed")),
	allow(dead_code, reason = "only grep's ERE validation raises some variants")
)]
pub(crate) enum BreError {
	/// A repetition operator with nothing to repeat, where the tools error
	/// rather than treating the character as a literal.
	RepetitionOperandMissing,
	/// A `[` with no closing `]`, or a `[:`, `[.` or `[=` with no closing partner.
	UnmatchedBracket,
	/// A `[` or `[^` that ends an ERE, which glibc rejects as malformed outright.
	BracketAtEnd,
	/// A `[:name:]` naming no POSIX class.
	InvalidClassName,
	/// A `[.x.]` or `[=x=]` that is not a single character.
	InvalidCollation,
	InvalidCharacterRange,
	/// A `(` (ERE) or `\(` (BRE) that is never closed.
	UnmatchedParen,
	/// A `)` (sed's ERE) or `\)` (BRE) that closes no group.
	UnmatchedCloseParen,
	/// A BRE `\{` with no closing `\}`.
	UnmatchedBrace,
	/// An ERE interval `{}` or `{n,m}` with `n > m`.
	InvalidInterval,
	/// An ERE interval bound above glibc's `RE_DUP_MAX` (32767).
	IntervalTooBig,
	/// The same with nothing to repeat, which GNU grep's dfa refuses in its
	/// own words.
	LeadingIntervalTooBig,
	/// An ERE ending in an unescaped `\`.
	TrailingBackslash,
	/// An ERE back-reference to a group that is not closed before it.
	InvalidBackReference,
	/// A class name without its outer brackets, such as `[:alpha:]`, which
	/// GNU's dfa refuses.
	MisspelledClass,
}

impl BreError {
	/// The BSD wording `nl` prints; conditions only the ERE validation raises
	/// have no BSD form and use glibc's.
	#[cfg_attr(not(feature = "util.nl"), allow(dead_code, reason = "only nl prints the BSD wording"))]
	pub(crate) fn message(self) -> &'static str {
		match self {
			Self::RepetitionOperandMissing => "repetition-operator operand invalid",
			Self::UnmatchedBracket | Self::InvalidClassName | Self::InvalidCollation => {
				"invalid character class, equivalence class, or collating element"
			},
			Self::InvalidCharacterRange => "invalid character range",
			_ => self.gnu_message(),
		}
	}

	/// glibc's `regerror` text for this condition, which GNU grep prints.
	pub(crate) fn gnu_message(self) -> &'static str {
		match self {
			Self::RepetitionOperandMissing => "Invalid preceding regular expression",
			Self::UnmatchedBracket => "Unmatched [, [^, [:, [., or [=",
			Self::BracketAtEnd => "Invalid regular expression",
			Self::InvalidClassName => "Invalid character class name",
			Self::InvalidCollation => "Invalid collation character",
			Self::InvalidCharacterRange => "Invalid range end",
			Self::UnmatchedParen => r"Unmatched ( or \(",
			Self::UnmatchedCloseParen => r"Unmatched ) or \)",
			Self::UnmatchedBrace => r"Unmatched \{",
			Self::InvalidInterval => r"Invalid content of \{\}",
			Self::IntervalTooBig => "Regular expression too big",
			Self::LeadingIntervalTooBig => "regular expression too big",
			Self::TrailingBackslash => "Trailing backslash",
			Self::InvalidBackReference => "Invalid back reference",
			Self::MisspelledClass => "character class syntax is [[:space:]], not [:space:]",
		}
	}
}

/// Convert a primitive BRE pattern to a safe ERE-compatible pattern string.
/// - Replaces `\(`, `\)`, `\?`, `\+`, `\|`, `\{` and `\}` with `(`, `)`, `?`,
///   `+`, `|`, `{` and `}`.
/// - Puts single-digit back-references in non-capturing groups.
/// - Escapes ERE-only metacharacters: `+ ? { } | ( )`.
/// - Translates POSIX bracket expressions.
///
/// A repetition character with **no preceding atom** is emitted as a literal,
/// per POSIX: "an asterisk that is the first character of an RE ... shall lose
/// its special meaning". The same applies directly after `^`, `\(` or `\|`,
/// or a word assertion. This matters because the target engines accept `^+`
/// and compile it as `(?:^)+`, which matches the empty string at every line
/// start - so a pattern meant to find a few lines silently matches all of
/// them. A `\{` there is text or an error as `lone_brace` says.
///
/// Malformed patterns are refused with glibc's error, as GNU grep and sed do:
/// unbalanced `\(`/`\)`, an unclosed or malformed `\{…\}`, a back-reference
/// to a group not yet closed, a trailing `\`, and bad bracket expressions.
/// `case` controls how bracket ranges are read; `encoding` controls how
/// non-ASCII characters are represented.
pub(crate) fn bre_to_ere(
	pattern: &str,
	backrefs: Backrefs,
	stacked: StackedRepeats,
	lone_brace: LoneBrace,
	case: RangeCase,
	encoding: Encoding,
) -> Result<String, BreError> {
	let mut result = String::with_capacity(pattern.len());
	let mut chars = pattern.chars().peekable();
	// Numbers of the groups still open, how many were opened, and a bit per
	// closed group `\1`-`\9` may name.
	let mut open_groups = Vec::new();
	let mut groups = 0u32;
	let mut closed_groups = 0u16;
	// Where each open group starts in `result`, and where the last repeatable
	// piece starts: a quantifier stacked on another wraps that piece.
	let mut group_starts = Vec::new();
	let mut piece_start = 0usize;

	// Whether something repeatable precedes the current position. False at the
	// start of the pattern and directly after `\(` or `\|`, which are exactly
	// the positions where a repetition character is not an operator and where
	// `^` IS an anchor. One piece of state answers both questions.
	let mut has_atom = false;
	// Whether a branch-start `^` has already been consumed as an anchor. Only
	// the FIRST caret of a branch anchors: measured, `grep -c '^^'` counts
	// lines beginning with a literal caret and `sed 's/^^/X/'` rewrites only
	// those, so a second caret is an ordinary character. Keyed off `has_atom`
	// alone, both carets became zero-width anchors and every line matched.
	let mut anchored = false;
	// Whether the previous token was a repetition operator, for `stacked`.
	let mut after_repeat = false;
	while let Some(c) = chars.next() {
		let mut token_start = result.len();
		let was_repeat = after_repeat;
		let stacking = was_repeat && stacked == StackedRepeats::Refused;
		after_repeat = false;
		// Set by tokens that are not atoms of their own: anchors, and a group
		// end, whose piece starts at its `(`.
		let mut not_atom = false;
		if c == '\\' {
			match chars.peek() {
				Some('(') => {
					chars.next();
					group_starts.push(result.len());
					result.push('('); // Group start
					groups += 1;
					open_groups.push(groups);
					has_atom = false;
					anchored = false;
				},
				Some(')') => {
					chars.next();
					let group = open_groups.pop().ok_or(BreError::UnmatchedCloseParen)?;
					if group <= 9 {
						closed_groups |= 1 << group;
					}
					result.push(')'); // Group end
					piece_start = group_starts.pop().unwrap_or(token_start);
					not_atom = true;
					has_atom = true;
				},
				Some('?') => {
					chars.next();
					if has_atom {
						group_stacked(&mut result, piece_start, was_repeat);
						result.push('?'); // Quantifier 0 or 1
						after_repeat = true;
					} else {
						result.push_str(r"\?"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				Some('+') => {
					chars.next();
					if has_atom {
						group_stacked(&mut result, piece_start, was_repeat);
						result.push('+'); // Quantifier 1 or more
						after_repeat = true;
					} else {
						result.push_str(r"\+"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				Some('|') => {
					chars.next();
					result.push('|'); // Alternation operator
					has_atom = false;
					anchored = false;
				},
				Some('{') => {
					chars.next();
					// With nothing to repeat, GNU grep and nl read the brace as
					// text, and GNU sed refuses it.
					//
					// It cannot simply be emitted as an operator and left to
					// the engine. `^\{1,4\}` becomes `^{1,4}`, which BOTH
					// engines accept as `(?:^){1,4}` - matching the empty
					// string at every line start, so the pattern silently
					// selects every line with a success exit status. That is
					// the same fail-open this module exists to close, and it
					// has to be refused here because no later layer sees it.
					if !has_atom && lone_brace == LoneBrace::Literal {
						result.push_str(r"\{");
						has_atom = true;
					} else if !has_atom || stacking {
						return Err(BreError::RepetitionOperandMissing);
					} else {
						group_stacked(&mut result, piece_start, was_repeat);
						push_bre_interval(&mut result, &mut chars)?;
						after_repeat = true;
					}
				},
				Some('}') => {
					// Closes no interval: an ordinary brace.
					chars.next();
					result.push_str(r"\}");
					has_atom = true;
				},
				Some(v) if v.is_ascii_digit() => {
					// Back-reference.  In sed BREs these are single-digit
					// (\1-\9) whereas fancy_regex supports multi-digit
					// back-references. Put them in a non-capturing group
					// to avoid having the number extend beyond the single
					// digit. Example: In sed \11 matches group 1 followed
					// by '1', not group 11.
					let v = *v;
					chars.next();
					if let Some(group @ 1..=9) = v.to_digit(10)
						&& closed_groups & (1 << group) == 0
					{
						return Err(BreError::InvalidBackReference);
					}
					match backrefs {
						Backrefs::Supported => result.push_str(&format!(r"(?:\{v})")),
						Backrefs::Unsupported => {
							result.push('\\');
							result.push(v);
						},
					}
					has_atom = true;
				},
				// At the start of a branch a word assertion is no atom: a
				// repetition or a `\{` after it is text, and so is a caret,
				// which anchors only at the start of a branch. After an atom
				// it is an escape like any other, which an operator repeats.
				Some(&next @ ('b' | 'B' | '<' | '>')) if !has_atom => {
					chars.next();
					result.push('\\');
					result.push(next);
					has_atom = false;
					anchored = true;
					not_atom = true;
				},
				Some(&next) => {
					// Preserve other escaped characters.
					chars.next();
					result.push('\\');
					result.push(next);
					has_atom = true;
				},
				None => return Err(BreError::TrailingBackslash),
			}
		} else {
			match c {
				'[' => {
					push_bracket_expression(&mut result, &mut chars, case, encoding)?;
					has_atom = true;
				},
				'+' | '?' | '{' | '}' | '|' | '(' | ')' => {
					// Escape unsupported ERE metacharacters.
					result.push('\\');
					result.push(c);
					has_atom = true;
				},
				'*' => {
					if stacking {
						return Err(BreError::RepetitionOperandMissing);
					}
					if has_atom {
						group_stacked(&mut result, piece_start, was_repeat);
						result.push('*'); // Quantifier 0 or more
						after_repeat = true;
					} else {
						result.push_str(r"\*"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				'^' if has_atom || anchored => {
					// In a BRE `^` is an ANCHOR only at the start of a branch -
					// the start of the pattern, or directly after `\(` or `\|` -
					// and only ONCE there. Anywhere else, including a second
					// caret at the same branch start, it is a literal.
					//
					// Measured: `grep '\(^alpha\)'` matches on GNU and BSD grep,
					// so start-of-pattern is the wrong test; and `grep -c '^^'`
					// counts lines beginning with a caret while
					// `sed 's/^^/X/'` rewrites only those, so the second caret
					// is not a second anchor.
					//
					// Escaping the literal uses is valid in an ERE:
					// "the ERE "a^b" is valid, but can never match because
					// the 'a' prevents the expression "^b" from matching
					// starting at the first character."
					// POSIX 9.4.9 ERE Expression Anchoring
					result.push('\\');
					result.push(c);
					has_atom = true;
				},
				'$' if !ends_branch(&chars) => {
					// Similarly for `$` appearing not at the end of a branch.
					result.push('\\');
					result.push(c);
					has_atom = true;
				},
				// A branch-start anchor. It is not an atom, so `^*` still sees
				// no operand, but it is consumed: the next caret is a literal.
				'^' => {
					result.push(c);
					anchored = true;
					not_atom = true;
				},
				'$' => {
					result.push(c);
					not_atom = true;
				},
				_ => {
					token_start = push_literal(&mut result, c, encoding);
					has_atom = true;
				},
			}
		}
		if has_atom && !after_repeat && !not_atom {
			piece_start = token_start;
		}
	}

	if !open_groups.is_empty() {
		return Err(BreError::UnmatchedParen);
	}
	Ok(result)
}

/// Wraps the piece at `start` in a non-capturing group when the quantifier
/// about to follow is `stacked` on another: POSIX reads `a*\?` as `(a*)?`,
/// while the target engines read `a*?` as a lazy star.
fn group_stacked(result: &mut String, start: usize, stacked: bool) {
	if stacked {
		result.insert_str(start, "(?:");
		result.push(')');
	}
}

/// Appends the literal `c` and returns where its piece starts. In
/// `Encoding::Bytes` a character outside ASCII is the `\x` escapes of its
/// UTF-8 bytes, each a character, so a quantifier, stacked or not, repeats
/// only the last byte, as GNU grep reads it in the C locale.
fn push_literal(result: &mut String, c: char, encoding: Encoding) -> usize {
	if encoding == Encoding::Utf8 || c.is_ascii() {
		let start = result.len();
		result.push(c);
		return start;
	}
	let mut start = result.len();
	for byte in c.encode_utf8(&mut [0; 4]).bytes() {
		start = result.len();
		result.push_str(&format!(r"\x{byte:02X}"));
	}
	start
}

/// Append a BRE interval as an ERE `{min,max}`; the `\{` is already consumed.
/// Content runs to the first `\}`: glibc reports a missing `\}` as unmatched
/// and anything but `n`, `n,`, `,m` or `n,m` (with `n <= m`) as invalid.
fn push_bre_interval(result: &mut String, chars: &mut Peekable<Chars<'_>>) -> Result<(), BreError> {
	let mut content = String::new();
	loop {
		match chars.next() {
			None => return Err(BreError::UnmatchedBrace),
			Some('\\') if chars.peek() == Some(&'}') => {
				chars.next();
				break;
			},
			Some(c) => content.push(c),
		}
	}
	let (min, max) = match content.split_once(',') {
		Some((min, max)) => (min, Some(max)),
		None => (content.as_str(), None),
	};
	let bound = |text: &str| -> Result<Option<u32>, BreError> {
		if text.is_empty() {
			return Ok(None);
		}
		if !text.bytes().all(|b| b.is_ascii_digit()) {
			return Err(BreError::InvalidInterval);
		}
		let value = text.parse::<u32>().unwrap_or(u32::MAX);
		if value > DUP_MAX { Err(BreError::IntervalTooBig) } else { Ok(Some(value)) }
	};
	let low = bound(min)?;
	let high = match max {
		Some(max) => bound(max)?,
		None if low.is_none() => return Err(BreError::InvalidInterval),
		None => low,
	};
	if let (Some(low), Some(high)) = (low, high)
		&& low > high
	{
		return Err(BreError::InvalidInterval);
	}
	let low = low.unwrap_or(0);
	match (max, high) {
		(None, _) => result.push_str(&format!("{{{low}}}")),
		(Some(_), None) => result.push_str(&format!("{{{low},}}")),
		(Some(_), Some(high)) => result.push_str(&format!("{{{low},{high}}}")),
	}
	Ok(())
}

/// glibc's largest interval bound, `RE_DUP_MAX`.
const DUP_MAX: u32 = 0x7fff;

/// Whether the rest of the pattern ends the current branch.
///
/// `$` is an anchor at the end of a branch, not only at the end of the whole
/// pattern: `grep 'a$\|b'` selects lines ending in `a` as well as lines
/// containing `b`, and the alternation normalization this module replaced
/// preserved that by leaving `$` untouched. Escaping it here made the first
/// branch unmatchable and silently dropped those lines.
///
/// BSD grep differs - it anchors only at the very end of the pattern - but
/// `\|` is itself a GNU extension, so GNU decides its semantics.
fn ends_branch(chars: &Peekable<Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	match rest.next() {
		None => true,
		Some('\\') => matches!(rest.next(), Some('|' | ')')),
		Some(_) => false,
	}
}

/// Append one POSIX bracket expression, its ranges as `case` reads them. The
/// opening `[` is already consumed. An unterminated bracket is refused with
/// glibc's error, as is a collating symbol or equivalence class with more
/// than one element in `encoding`.
fn push_bracket_expression(
	result: &mut String,
	chars: &mut Peekable<Chars<'_>>,
	case: RangeCase,
	encoding: Encoding,
) -> Result<BracketFacts, BreError> {
	let mut probe = chars.clone();
	let start = result.len();
	result.push('[');
	let negated = probe.next_if_eq(&'^').is_some();
	if negated {
		result.push('^');
	}
	// GNU's dfa leaves a bracket that holds an equivalence class or a
	// collating symbol to glibc.
	let case = match case {
		RangeCase::Written if holds_collating_element(probe.clone()) => RangeCase::FoldedAscii,
		_ => case,
	};
	// Where the members start.
	let members = result.len();
	let leading_close = probe.next_if_eq(&']').is_some();
	if leading_close {
		result.push_str(r"\]");
	}

	let mut facts = BracketFacts::default();
	// For `misspelled_class`: whether the first member is `:`, whether the
	// last one so far is, whether one is not, and whether a class, collating
	// element, equivalence class or range has been read.
	let colon_first = !leading_close && probe.peek() == Some(&':');
	let (mut colon_last, mut other, mut structured) = (false, false, false);
	let mut first = !leading_close;
	let mut endpoint = leading_close;
	let mut in_range = false;
	// The last element that can start a range, to reject `[z-a]`, and where
	// it was written.
	let mut range_from = leading_close.then_some(']');
	let mut from_at = members;
	let mut any = leading_close;
	while let Some(c) = probe.next() {
		any = true;
		if c == ']' {
			if result.len() == members {
				// The list holds no character: a list of none, or a negated
				// one of every character.
				result.truncate(start);
				result.push_str(if negated { r"[\s\S]" } else { r"[^\s\S]" });
			} else {
				result.push(c);
			}
			*chars = probe;
			facts.misspelled_class = colon_first && colon_last && other && !structured;
			return Ok(facts);
		}
		if c == '-' && !first && !in_range && probe.peek().is_some_and(|&next| next != ']') {
			if !endpoint {
				return Err(BreError::InvalidCharacterRange);
			}
			result.push('-');
			in_range = true;
			structured = true;
			continue;
		}
		let member_at = result.len();
		let range_eligible = if c == '[' && matches!(probe.peek(), Some(':' | '.' | '=')) {
			let marker = probe.next().unwrap();
			let body_start = result.len();
			result.push('[');
			result.push(marker);
			structured = true;
			colon_last = false;
			loop {
				let next = probe.next().ok_or(BreError::UnmatchedBracket)?;
				if next == marker && probe.next_if_eq(&']').is_some() {
					break;
				}
				result.push(next);
			}
			if marker == ':' {
				// Rust recognizes the POSIX names, but silently falls back
				// to a nested set for unknown names instead of diagnosing them.
				if !matches!(
					&result[body_start + 2..],
					"alnum" | "alpha" | "blank" | "cntrl" | "digit" | "graph" | "lower"
						| "print" | "punct" | "space" | "upper" | "xdigit"
				) {
					return Err(BreError::InvalidClassName);
				}
				result.push_str(":]");
				None
			} else {
				// In the default byte-order collation, a single character is
				// its own collating symbol/equivalence class. Do not hand
				// locale-specific multi-character elements to Rust as sets.
				// In the C locale a character outside ASCII is several bytes,
				// so several elements.
				let mut body = result[body_start + 2..].chars();
				let symbol = body.next().ok_or(BreError::InvalidCollation)?;
				if body.next().is_some() || (encoding == Encoding::Bytes && !symbol.is_ascii()) {
					return Err(BreError::InvalidCollation);
				}
				result.truncate(body_start);
				push_class_literal(result, symbol);
				if !symbol.is_ascii() {
					if marker == '.' {
						facts.wide_symbol = true;
					} else {
						facts.wide_equivalence = true;
					}
				}
				(marker == '.').then_some(symbol)
			}
		} else {
			push_class_literal(result, c);
			colon_last = c == ':';
			other |= c != ':';
			Some(c)
		};
		if in_range {
			match (range_from, range_eligible) {
				(Some(from), Some(to)) => case.write_range(result, from_at, from, to)?,
				(_, None) => return Err(BreError::InvalidCharacterRange),
				(None, Some(_)) => {},
			}
		}
		endpoint = range_eligible.is_some() && !in_range;
		range_from = range_eligible;
		from_at = member_at;
		in_range = false;
		first = false;
	}

	result.truncate(start);
	// glibc: a `[` or `[^` that ends the pattern is malformed; any other
	// unclosed bracket is unmatched.
	Err(if any { BreError::UnmatchedBracket } else { BreError::BracketAtEnd })
}

fn push_class_literal(result: &mut String, c: char) {
	// Escape Rust's nested classes and set operators, as well as single
	// backslashes and brackets that POSIX treats as ordinary characters.
	if matches!(c, '[' | ']' | '\\' | '-' | '&' | '~' | '^') {
		result.push('\\');
	}
	result.push(c);
}

/// What a bracket expression holds that GNU refuses only in its dfa, or only
/// in some locales, where this translation takes it.
#[derive(Clone, Copy, Default)]
#[cfg_attr(
	not(any(feature = "util.grep", feature = "util.sed")),
	allow(dead_code, reason = "only grep and sed read them")
)]
struct BracketFacts {
	/// A list whose first and last members are `:`, with a member between
	/// that is not and no class, collating element, equivalence class or
	/// range: `[:alpha:]`, which GNU's dfa reads as a misspelled `[[:alpha:]]`.
	misspelled_class: bool,
	/// A collating symbol beyond ASCII: `[[.é.]]`.
	wide_symbol:      bool,
	/// An equivalence class beyond ASCII: `[[=é=]]`.
	wide_equivalence: bool,
}

/// The facts of every bracket expression of `pattern`, a BRE or an ERE the
/// translation has already taken with the same `case` and `encoding`, so
/// that each bracket reads here as it compiled: under `-i` or `I`, `[a-Z]`
/// is a range, and the brackets after it are read too.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn bracket_facts(pattern: &str, case: RangeCase, encoding: Encoding) -> BracketFacts {
	let mut facts = BracketFacts::default();
	let mut chars = pattern.chars().peekable();
	let mut scratch = String::new();
	while let Some(c) = chars.next() {
		match c {
			'\\' => {
				chars.next();
			},
			'[' => {
				scratch.clear();
				let Ok(found) = push_bracket_expression(&mut scratch, &mut chars, case, encoding)
				else {
					break;
				};
				facts.misspelled_class |= found.misspelled_class;
				facts.wide_symbol |= found.wide_symbol;
				facts.wide_equivalence |= found.wide_equivalence;
			},
			_ => {},
		}
	}
	facts
}

/// Refuses a class name without its outer brackets in `pattern`, such as
/// `[:alpha:]`: GNU's dfa refuses it once glibc has compiled the pattern, so
/// glibc's own errors come first. `case` and `encoding` are the compile's.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) fn check_class_syntax(pattern: &str, case: RangeCase, encoding: Encoding) -> Result<(), BreError> {
	if bracket_facts(pattern, case, encoding).misspelled_class {
		return Err(BreError::MisspelledClass);
	}
	Ok(())
}

/// Refuses a collating element beyond ASCII in `pattern` as glibc does:
/// "Invalid collation character". Where the locale has no collation rules
/// (`collation_rules`), as glibc's C, POSIX and C.UTF-8, a collating element
/// is one byte, so `[[.é.]]` and `[[=é=]]` are refused there. A locale with
/// rules takes `[[=é=]]` and still refuses `[[.é.]]`, as GNU grep does in
/// `en_US.UTF-8`: glibc looks a multibyte collating symbol up among the
/// locale's named symbols. `case` and `encoding` are the compile's.
#[cfg(feature = "util.grep")]
pub(crate) fn check_collating_elements(
	pattern: &str,
	collation_rules: bool,
	case: RangeCase,
	encoding: Encoding,
) -> Result<(), BreError> {
	let facts = bracket_facts(pattern, case, encoding);
	if facts.wide_symbol || (!collation_rules && facts.wide_equivalence) {
		return Err(BreError::InvalidCollation);
	}
	Ok(())
}

impl RangeCase {
	/// Checks the range `from`-`to`, which `result` holds from `at` on, and
	/// writes it as this reading reads it.
	fn write_range(
		self,
		result: &mut String,
		at: usize,
		from: char,
		to: char,
	) -> Result<(), BreError> {
		if self == Self::Exact {
			return if from > to { Err(BreError::InvalidCharacterRange) } else { Ok(()) };
		}
		let (low, high) = (upper(from, self == Self::Folded), upper(to, self == Self::Folded));
		if low > high {
			return Err(BreError::InvalidCharacterRange);
		}
		let folded = |c: u8| (low..=high).contains(&char::from(c.to_ascii_uppercase()));
		match self {
			Self::Folded | Self::FoldedAscii if low.is_ascii() && high.is_ascii() => {
				result.truncate(at);
				push_ascii_members(result, folded);
			},
			// A range with an end outside ASCII is left to the engine as
			// written; one that runs backwards is refused, as the engine
			// would refuse it.
			Self::Folded if from > to => return Err(BreError::InvalidCharacterRange),
			// Any other range in the C locale reads as written, where one that
			// runs backwards holds nothing.
			Self::Written | Self::FoldedAscii if from > to => result.truncate(at),
			_ => {},
		}
		Ok(())
	}
}

/// `c`'s upper case in the locale's rules: Unicode's, where that is one
/// character, in a UTF-8 locale (`utf8`), else ASCII's.
fn upper(c: char, utf8: bool) -> char {
	if !utf8 {
		return c.to_ascii_uppercase();
	}
	let mut upper = c.to_uppercase();
	match (upper.next(), upper.next()) {
		(Some(upper), None) => upper,
		_ => c,
	}
}

/// Appends, as members of a bracket expression, the ASCII characters that
/// `held` holds.
fn push_ascii_members(result: &mut String, held: impl Fn(u8) -> bool) {
	let mut c = 0u8;
	while c.is_ascii() {
		if held(c) {
			let first = c;
			while (c + 1).is_ascii() && held(c + 1) {
				c += 1;
			}
			push_class_literal(result, char::from(first));
			if c > first {
				result.push('-');
				push_class_literal(result, char::from(c));
			}
		}
		c += 1;
	}
}

/// Whether the bracket expression that `chars` reads, past its `[` and any
/// `^`, holds an equivalence class or a collating symbol.
fn holds_collating_element(mut chars: Peekable<Chars<'_>>) -> bool {
	chars.next_if_eq(&']');
	while let Some(c) = chars.next() {
		match c {
			']' => return false,
			'[' if chars.next_if(|&marker| marker == '.' || marker == '=').is_some() => return true,
			'[' if chars.next_if_eq(&':').is_some() => {
				// Past the class name, which `:]` closes.
				while let Some(c) = chars.next() {
					if c == ':' && chars.next_if_eq(&']').is_some() {
						break;
					}
				}
			},
			_ => {},
		}
	}
	false
}

/// Rewrites `pattern`, a translation of this module or an escaped `-F`
/// string, so that case-insensitive matching in a UTF-8 locale, where `fold`
/// says it runs, holds the dotless `ı` as glibc's does. Its upper-case mapping
/// takes `ı` to `I`, so `ı` is a case of `I` and `i`, which Unicode's simple case
/// folding keeps apart: a list that holds one of them, as a member, in a range
/// or in a class, holds all three. A bracket expression opens at the only `[`
/// the translation leaves unescaped, and an unescaped `-` in it joins a range.
/// `ı` is written outside a list that is not negated, `(?:[Ii]|ı)`, so that
/// sed's single-byte engine, which reads a line that is not UTF-8, takes its
/// two bytes together and never one alone.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) fn fold_dotless_i(pattern: Cow<'_, str>, fold: bool) -> Cow<'_, str> {
	if !fold || !pattern.contains(['[', 'I', 'i', DOTLESS_I]) {
		return pattern;
	}
	let mut written = String::with_capacity(pattern.len() + 8);
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		match c {
			'\\' => {
				written.push(c);
				written.extend(chars.next());
			},
			'[' => {
				if !push_bracket_folding_dotless_i(&mut written, &mut chars) {
					return pattern;
				}
			},
			'I' | 'i' | DOTLESS_I => written.push_str(CASES_OF_I_APART),
			_ => written.push(c),
		}
	}
	Cow::Owned(written)
}

/// `ı`, which glibc's upper-case mapping takes to `I`.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const DOTLESS_I: char = '\u{131}';

/// The letters glibc matches with any one of them under case folding.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const CASES_OF_I: &str = "Ii\u{131}";

/// [`CASES_OF_I`] with `ı` outside the list.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const CASES_OF_I_APART: &str = "(?:[Ii]|\u{131})";

/// Appends the rest of a translated bracket expression whose `[` `chars` has
/// passed, as [`fold_dotless_i`] reads it, and tells whether a `]` closed it.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn push_bracket_folding_dotless_i(written: &mut String, chars: &mut Peekable<Chars<'_>>) -> bool {
	let start = written.len();
	written.push('[');
	let negated = chars.next_if_eq(&'^').is_some();
	if negated {
		written.push('^');
	}
	// Whether the list holds one of `CASES_OF_I`, which then needs them all.
	let mut holds_i = false;
	while let Some(c) = chars.next() {
		let low = match c {
			']' => {
				if !holds_i {
					written.push(c);
				} else if negated {
					written.push_str(CASES_OF_I);
					written.push(c);
				} else {
					written.insert_str(start, "(?:");
					written.push_str("Ii]|\u{131})");
				}
				return true;
			},
			'[' => {
				// A class name, `[:alpha:]`.
				let name_start = written.len();
				written.push(c);
				for c in chars.by_ref() {
					written.push(c);
					if c == ']' {
						break;
					}
				}
				holds_i |= matches!(
					&written[name_start..],
					"[:alnum:]" | "[:alpha:]" | "[:graph:]" | "[:lower:]" | "[:print:]" | "[:upper:]"
				);
				continue;
			},
			'\\' => match chars.next() {
				Some(escaped) => escaped,
				None => return false,
			},
			_ => c,
		};
		if chars.next_if_eq(&'-').is_none() {
			holds_i |= CASES_OF_I.contains(low);
			// A list that is not negated gets `ı` outside it.
			if negated || low != DOTLESS_I {
				push_class_literal(written, low);
			}
			continue;
		}
		let high = match chars.next() {
			Some('\\') => chars.next(),
			high => high,
		};
		let Some(high) = high else {
			return false;
		};
		holds_i |= CASES_OF_I.chars().any(|c| (low..=high).contains(&c));
		push_class_literal(written, low);
		written.push('-');
		push_class_literal(written, high);
	}
	false
}

/// What precedes a token of an ERE.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Operand {
	/// Nothing: the start of a branch.
	None,
	/// An anchor: `^`, `$`, and for grep a word assertion, `` \` `` or `\'`.
	Anchor,
	/// Anything else, which a repetition repeats.
	Atom,
}

/// What GNU grep reads an ERE interval with nothing before it as, at the
/// start of a branch (`{1}`, `({3,})`, `a|{,2}`).
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum StartInterval {
	/// Nothing, which matches the empty string, as GNU grep reads it where it
	/// selects lines: `grep -E -c '{1}'`, `'({1})'` and `'(*{1})'` count every
	/// line, and `grep -E -cx '{1}'` only an empty one.
	Nothing,
	/// glibc's reading, the `{` skipped and the rest text, as GNU grep reads
	/// it where it prints the matches (`-o '{1}y'` prints `1}y`), and under
	/// `-w` in a UTF-8 locale (`-cw '{1}'` counts the lines `1}` and `{1}`).
	Text,
}

/// Translate bracket expressions in an ERE, their ranges as `case` reads them
/// ([`RangeCase`]), rejecting repetition without an operand and the other
/// patterns glibc refuses. After an atom both tools read a `{` that opens no
/// interval as a literal; grep also reads an unopened `)` as one, where sed
/// rejects it. Where sed refuses a repetition with nothing to repeat, grep
/// reads it as glibc and GNU's dfa read it:
///
/// - An operator with nothing to repeat is skipped (`*x` is `x`), and a `)`
///   right after one is text, so `(*)` holds an unclosed group.
/// - After an anchor an operator repeats it, as GNU's dfa, which decides
///   which lines match, reads `a$*` and `^{2}`; glibc skips it, as at the
///   start of a branch, so `(^*)` holds an unclosed group too.
/// - At the start of a branch an interval is what `start_interval` says:
///   nothing where GNU grep selects lines, so that `grep -E -c '{1}'` counts
///   every line; where it prints the matches, glibc's reading, which skips
///   the `{` and reads the rest as text: `{1}y` is `1}y`.
/// - A `{` with nothing to repeat that makes no interval is text (`^{}`,
///   `\B{1,2,3}`), and wherever GNU's dfa reads an interval it refuses an
///   upper bound above 32767.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) fn ere_to_rust(
	pattern: &str,
	grep: bool,
	start_interval: StartInterval,
	case: RangeCase,
	encoding: Encoding,
) -> Result<Cow<'_, str>, BreError> {
	let mut result = String::with_capacity(pattern.len());
	let mut chars = pattern.chars().peekable();
	let mut operand = Operand::None;
	// Numbers of the groups still open, the count opened so far, and a bit
	// per closed group `\1`-`\9` may name.
	let mut open_groups = Vec::new();
	let mut groups = 0u32;
	let mut closed_groups = 0u16;
	// Where each open group starts in `result`, where the last repeatable
	// piece starts, and whether the previous token was a quantifier: glibc
	// reads `a*?` as `(a*)?`, the target engines as a lazy star.
	let mut group_starts = Vec::new();
	let mut piece_start = 0usize;
	let mut after_repeat = false;
	// Grep only: whether glibc skipped the last token, an operator with
	// nothing to repeat or one after an anchor.
	let mut skipped = false;
	// Grep only: whether the last token was an interval at the start of a
	// branch that repeats nothing, which an operator after it repeats too.
	let mut empty = false;
	while let Some(c) = chars.next() {
		let token_start = result.len();
		let was_repeat = std::mem::take(&mut after_repeat);
		let after_skip = std::mem::take(&mut skipped);
		let after_empty = std::mem::take(&mut empty);
		match c {
			'\\' => {
				result.push(c);
				match chars.next() {
					Some(next) => {
						if let Some(group @ 1..=9) = next.to_digit(10)
							&& closed_groups & (1 << group) == 0
						{
							return Err(BreError::InvalidBackReference);
						}
						result.push(next);
						// GNU grep reads a word assertion, `` \` `` and `\'` as
						// anchors; sed writes the last two as `\A` and `\z`
						// before this reads its pattern.
						operand = if grep && matches!(next, 'b' | 'B' | '<' | '>' | '`' | '\'') {
							Operand::Anchor
						} else {
							Operand::Atom
						};
					},
					None => return Err(BreError::TrailingBackslash),
				}
				piece_start = token_start;
				continue;
			},
			'[' => {
				push_bracket_expression(&mut result, &mut chars, case, encoding)?;
				operand = Operand::Atom;
				piece_start = token_start;
				continue;
			},
			'(' => {
				groups += 1;
				open_groups.push(groups);
				group_starts.push(token_start);
				operand = Operand::None;
			},
			')' => {
				match if after_skip { None } else { open_groups.pop() } {
					Some(group) => {
						if group <= 9 {
							closed_groups |= 1 << group;
						}
						piece_start = group_starts.pop().unwrap_or(token_start);
					},
					// GNU grep reads a `)` that closes no group as a literal,
					// as it reads one right after an operator glibc skipped.
					None if grep => {
						result.push('\\');
						piece_start = token_start;
					},
					None => return Err(BreError::UnmatchedCloseParen),
				}
				operand = Operand::Atom;
			},
			'|' => operand = Operand::None,
			'^' | '$' => {
				operand = Operand::Anchor;
				piece_start = token_start;
			},
			'*' | '+' | '?' => match operand {
				Operand::Atom => {
					group_stacked(&mut result, piece_start, was_repeat);
					after_repeat = true;
				},
				_ if !grep => return Err(BreError::RepetitionOperandMissing),
				// An interval that repeats nothing, repeated: nothing still.
				Operand::None if after_empty => {
					empty = true;
					continue;
				},
				Operand::None => {
					skipped = true;
					continue;
				},
				Operand::Anchor => {
					group_stacked(&mut result, piece_start, was_repeat);
					after_repeat = true;
					skipped = true;
				},
			},
			'{' => match (operand, classify_brace(chars.clone())) {
				(Operand::Atom, Brace::Interval { least, most }) if most.unwrap_or(least) > DUP_MAX => {
					return Err(BreError::IntervalTooBig);
				},
				(Operand::Atom, Brace::Invalid | Brace::ThirdPart) => return Err(BreError::InvalidInterval),
				(Operand::None | Operand::Anchor, Brace::Interval { .. }) if !grep => {
					return Err(BreError::RepetitionOperandMissing);
				},
				(_, Brace::Interval { most: Some(most), .. }) if most > DUP_MAX => {
					return Err(BreError::LeadingIntervalTooBig);
				},
				// Where GNU grep selects lines, an interval at the start of a
				// branch repeats nothing, and so do the operators after it:
				// `({1}*)` is `()`. Where it prints the matches, glibc skips the
				// `{` and reads the rest as text.
				(Operand::None, Brace::Interval { .. }) => {
					if start_interval == StartInterval::Nothing {
						chars.find(|&next| next == '}');
						empty = true;
					}
					continue;
				},
				(Operand::Atom | Operand::Anchor, Brace::Interval { .. }) => {
					group_stacked(&mut result, piece_start, was_repeat);
					result.push('{');
					// The engine needs the lower bound glibc leaves implicit.
					if chars.peek() == Some(&',') {
						result.push('0');
					}
					for next in chars.by_ref() {
						result.push(next);
						if next == '}' {
							break;
						}
					}
					after_repeat = true;
					// The repetition is an atom to the next token, as GNU reads
					// `\<{1}*` and refuses `\<{1}{}`.
					operand = Operand::Atom;
					continue;
				},
				(_, Brace::Literal | Brace::Invalid | Brace::ThirdPart) => {
					result.push('\\');
					operand = Operand::Atom;
					piece_start = token_start;
				},
			},
			_ => {
				piece_start = push_literal(&mut result, c, encoding);
				operand = Operand::Atom;
				continue;
			},
		}
		result.push(c);
	}
	if !open_groups.is_empty() {
		return Err(BreError::UnmatchedParen);
	}

	Ok(if result == pattern { Cow::Borrowed(pattern) } else { Cow::Owned(result) })
}

/// How glibc's regex compiler reads the text after an ERE `{`.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
enum Brace {
	/// `{n}`, `{n,}`, `{,m}`, `{n,m}` or `{,}`: a repetition of at least
	/// `least` and at most `most` (`None`: no bound), each clamped just above
	/// `RE_DUP_MAX` as glibc clamps it.
	Interval { least: u32, most: Option<u32> },
	/// Never closed, or not numeric: an ordinary character.
	Literal,
	/// Closed but malformed, which glibc refuses in any syntax: `{}` or
	/// `n > m`.
	Invalid,
	/// A third part (`{1,2,3}`, `{1,,}`, `{1,2,`), which glibc refuses after
	/// an atom.
	ThirdPart,
}

/// Classifies the text just past a `{` the way glibc's regex compiler does.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn classify_brace(mut chars: Peekable<Chars<'_>>) -> Brace {
	let number = |chars: &mut Peekable<Chars<'_>>| {
		let mut value = None;
		while let Some(digit) = chars.peek().and_then(|c| c.to_digit(10)) {
			chars.next();
			value = Some((value.unwrap_or(0) * 10 + digit).min(DUP_MAX + 1));
		}
		value
	};
	let least = number(&mut chars);
	let most = match chars.next() {
		Some('}') if least.is_some() => least,
		Some('}') => return Brace::Invalid,
		Some(',') => {
			let most = number(&mut chars);
			match chars.next() {
				Some('}') => most,
				Some(',') => return Brace::ThirdPart,
				_ => return Brace::Literal,
			}
		},
		_ => return Brace::Literal,
	};
	let least = least.unwrap_or(0);
	if most.is_some_and(|most| least > most) { Brace::Invalid } else { Brace::Interval { least, most } }
}

/// The letter classes of `pattern`, a translated BRE or ERE, written as glibc
/// defines them in a UTF-8 locale, where the `regex` crate reads them as
/// ASCII: `[:alpha:]` holds every letter and every digit that is not ASCII,
/// `[:upper:]` the title-case letters too and `[:lower:]` the four Latin ones
/// (ǅ ǈ ǋ ǲ), and with case ignored `[:lower:]` and `[:upper:]` are
/// `[:alpha:]`. A class name is one only inside a bracket expression, which
/// the translation opens with the only `[` it leaves unescaped.
#[cfg(feature = "util.grep")]
pub(crate) fn utf8_letter_classes(pattern: Cow<'_, str>, ignore_case: bool) -> Cow<'_, str> {
	const ALPHA: &str = r"\p{Alphabetic}[\p{Nd}--0-9]";
	let class = |name: &str| match name {
		"alpha" => Some(ALPHA),
		"upper" | "lower" if ignore_case => Some(ALPHA),
		"alnum" => Some(r"\p{Alphabetic}\p{Nd}"),
		"upper" => Some(r"\p{Uppercase}\p{Changes_When_Lowercased}"),
		"lower" => Some(r"\p{Lowercase}\x{1C5}\x{1C8}\x{1CB}\x{1F2}"),
		_ => None,
	};
	if !pattern.contains("[:") {
		return pattern;
	}
	let mut written = String::with_capacity(pattern.len() + 64);
	let mut in_bracket = false;
	let mut rest = &*pattern;
	while let Some(c) = rest.chars().next() {
		let mut taken = c.len_utf8();
		if c == '\\' {
			taken += rest[1..].chars().next().map_or(0, char::len_utf8);
		} else if in_bracket
			&& let Some(body) = rest.strip_prefix("[:")
			&& let Some(len) = body.find(":]")
		{
			if let Some(class) = class(&body[..len]) {
				written.push_str(class);
				rest = &rest[len + 4..];
				continue;
			}
			taken = len + 4;
		} else if c == '[' {
			in_bracket = true;
		} else if c == ']' {
			in_bracket = false;
		}
		written.push_str(&rest[..taken]);
		rest = &rest[taken..];
	}
	Cow::Owned(written)
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The BRE with stacked repeats allowed, and a `\{` with nothing to
	/// repeat refused, as GNU sed refuses it.
	fn ere(pattern: &str) -> String {
		bre_to_ere(pattern, Backrefs::Supported, StackedRepeats::Allowed, LoneBrace::Invalid, RangeCase::Exact, Encoding::Utf8)
			.expect("translatable")
	}

	fn ere_err(pattern: &str) -> Option<BreError> {
		bre_to_ere(pattern, Backrefs::Supported, StackedRepeats::Allowed, LoneBrace::Invalid, RangeCase::Exact, Encoding::Utf8)
			.err()
	}

	// Relocated from `sed`, which owned this translation before `grep` shared it.

	#[test]
	fn test_bre_group_translation() {
		assert_eq!(ere(r"\(a\?b\+c\|\)"), "(a?b+c|)");
		assert_eq!(ere(r"a\(b\)c"), "a(b)c");
	}

	#[test]
	fn test_bre_brace_quantifier_translation() {
		assert_eq!(ere(r"a\{1,4\}"), "a{1,4}");
		assert_eq!(ere(r"\(a\)\{1,4\}"), "(a){1,4}");
	}

	#[test]
	fn test_ere_metacharacters_escaped() {
		assert_eq!(ere(r"a+b?c{1}|(d)"), r"a\+b\?c\{1\}\|\(d\)");
	}

	#[test]
	fn test_literal_backslashes_preserved() {
		assert_eq!(ere(r"foo\\bar"), r"foo\\bar");
		assert_eq!(ere(r"\."), r"\.");
	}

	#[test]
	fn posix_brackets_match_their_members_in_both_dialects() {
		for (pattern, input, expected) in [
			(r"[][\.^$*+?(){}|\\]", r"a.b[c]\^$*+?(){}|", r".[]\^$*+?(){}|"),
			(r"[.^$*+?()[{|\\]", r"a.b[c]\^$*+?(){|", r".[\^$*+?(){|"),
			("[.[]", "a[b", "["),
			("[]abc]", "a]zb[c", "a]bc"),
			("[^]abc]", "a]zb[c", "z["),
			("[a-z]", "am-0z", "amz"),
			("[^0-9]", "am-0z", "am-z"),
			("[a-]", "a-_b", "a-"),
			("[[:alpha:]-]", "A-z1_", "A-z"),
			(r"[\\]", r"\n.]", r"\"),
			(r"[\]", r"\n.]", r"\"),
			(r"[\n]", r"\n.", r"\n"),
			("[--0]", "-./01", "-./0"),
			("[---]", "-./01", "-"),
			("[&&~~]", "a&~b", "&~"),
			("[[.].][.[.][=x=]]", "[]y.x", "[]x"),
		] {
			let check = |translated: &str| {
				let re = regex::Regex::new(translated).unwrap_or_else(|err| panic!("{pattern}: {err}"));
				let actual: String = re.find_iter(input).map(|m| m.as_str()).collect();
				assert_eq!(actual, expected, "{pattern} → {translated}");
			};
			check(&ere(pattern));
			#[cfg(any(feature = "util.grep", feature = "util.sed"))]
			check(&ere_to_rust(pattern, false, StartInterval::Text, RangeCase::Exact, Encoding::Utf8).unwrap());
		}
	}

	#[test]
	fn test_anchors_and_dot_and_star() {
		assert_eq!(ere(r"^a.*b$"), "^a.*b$");
	}

	// Failure: `a*\?` became `a*?`, a lazy star that matches the empty string
	// where POSIX's `(a*)?` takes every `a`.
	#[test]
	fn stacked_quantifiers_group_the_piece_before_them() {
		assert_eq!(ere(r"a*\?"), "(?:a*)?");
		assert_eq!(ere("a**"), "(?:a*)*");
		assert_eq!(ere(r"x\(ab\)*\+"), "x(?:(ab)*)+");
		assert_eq!(ere(r"[ab]\{2\}*\?"), "(?:(?:[ab]{2})*)?");
		assert_eq!(ere(r"^**"), r"^\**");
		let sed = |pattern| {
			bre_to_ere(pattern, Backrefs::Supported, StackedRepeats::Refused, LoneBrace::Invalid, RangeCase::Exact, Encoding::Utf8)
		};
		assert_eq!(sed(r"a**"), Err(BreError::RepetitionOperandMissing));
		assert_eq!(sed(r"a\?\{2\}"), Err(BreError::RepetitionOperandMissing));
		assert_eq!(sed(r"a*\+").as_deref(), Ok("(?:a*)+"));
	}

	// Failure: the ERE `a*?` reached the engine as a lazy star.
	#[cfg(any(feature = "util.grep", feature = "util.sed"))]
	#[test]
	fn stacked_ere_quantifiers_group_the_piece_before_them() {
		for (pattern, rust) in [("a*?", "(?:a*)?"), ("a+*", "(?:a+)*"), ("(ab)?+", "(?:(ab)?)+"), ("a{2}*", "(?:a{2})*")] {
			assert_eq!(ere_to_rust(pattern, true, StartInterval::Text, RangeCase::Exact, Encoding::Utf8).as_deref(), Ok(rust), "{pattern}");
		}
	}

	#[test]
	fn test_trailing_backslash_is_an_error() {
		assert_eq!(ere_err(r"abc\"), Some(BreError::TrailingBackslash));
	}

	#[test]
	fn test_caret_escaped_in_middle() {
		assert_eq!(ere(r"^a^[^x]c"), r"^a\^[^x]c");
	}

	#[test]
	fn test_dollar_escaped_in_middle() {
		assert_eq!(ere(r"a$c$"), r"a\$c$");
	}

	#[test]
	fn test_bre_back_reference() {
		assert_eq!(ere(r"\(.\)\1\(.\)\2"), r"(.)(?:\1)(.)(?:\2)");
	}

	#[test]
	fn back_references_pass_through_when_the_engine_does_not() {
		// THE FALLBACK CONTRACT, stated because `grep` depends on it.
		//
		// `grep-regex` cannot compile a back-reference at all. Rather than
		// inventing a translation, the sequence is emitted unchanged, so the
		// pattern fails to compile and `grep`'s `build_default_matcher`
		// escapes it and matches it LITERALLY - which is exactly what
		// happened before this module existed. The behaviour is unchanged by
		// the refactor; it is not an endorsement of matching `\1` literally.
		assert_eq!(
			bre_to_ere(
				r"\(a\)\1",
				Backrefs::Unsupported,
				StackedRepeats::Allowed,
				LoneBrace::Literal,
				RangeCase::Exact,
				Encoding::Utf8,
			)
				.expect("translatable"),
			r"(a)\1"
		);
		// The grouping exists only for engines that support them, where a
		// bare `\11` would otherwise read as group 11 instead of group 1
		// followed by a literal '1'.
		assert_eq!(ere(r"\(a\)\11"), r"(a)(?:\1)1");
	}

	// ── Repetition operators with no preceding atom ──────────────────────────
	// POSIX BRE: a repetition character with nothing to repeat is a LITERAL.
	// Emitting it as an operator lets the Rust engine compile `^+` as `(?:^)+`,
	// which matches the empty string at every line start - so the pattern
	// silently matches EVERY line instead of the intended few.

	#[test]
	fn escaped_plus_at_pattern_start_is_a_literal() {
		assert_eq!(ere(r"\+"), r"\+");
	}

	#[test]
	fn escaped_plus_after_anchor_is_a_literal() {
		assert_eq!(ere(r"^\+"), r"^\+");
	}

	#[test]
	fn escaped_question_after_anchor_is_a_literal() {
		assert_eq!(ere(r"^\?"), r"^\?");
	}

	#[test]
	fn escaped_brace_quantifier_with_no_operand_is_rejected() {
		// Not an operator: an ERROR to GNU sed, and text to GNU grep and nl.
		// Emitting the operator and leaving it to the engine was measurably
		// wrong - `^{2}` and `^{1,4}` COMPILE as `(?:^){2}`, which matches at
		// every line start, so the pattern silently selected the whole file
		// with exit 0.
		assert_eq!(ere_err(r"^\{2\}"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"\{1,4\}"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"\(\{2\}\)"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"a\|\{2\}"), Some(BreError::RepetitionOperandMissing));
		// With an operand it is an ordinary quantifier.
		assert_eq!(ere_err(r"a\{2\}"), None);
		let literal = |pattern| {
			bre_to_ere(pattern, Backrefs::Supported, StackedRepeats::Allowed, LoneBrace::Literal, RangeCase::Exact, Encoding::Utf8)
		};
		assert_eq!(literal(r"^\{1,4\}"), Ok(r"^\{1,4\}".to_owned()));
		assert_eq!(literal(r"\B\{\}"), Ok(r"\B\{\}".to_owned()));
	}

	#[test]
	fn caret_is_an_anchor_after_group_open_and_alternation() {
		// Measured: `grep '\(^alpha\)'` matches on GNU and BSD grep. Keying
		// this off "start of pattern" escaped the anchor and matched nothing.
		assert_eq!(ere(r"\(^a\)"), r"(^a)");
		assert_eq!(ere(r"a\|^b"), r"a|^b");
		assert_eq!(ere(r"\(^a\|^b\)"), r"(^a|^b)");
		// Still a literal where an atom precedes it.
		assert_eq!(ere(r"a^b"), r"a\^b");
		assert_eq!(ere(r"^a^"), r"^a\^");
	}

	#[test]
	fn bare_star_at_pattern_start_is_a_literal() {
		assert_eq!(ere(r"*x"), r"\*x");
	}

	#[test]
	fn bare_star_after_anchor_is_a_literal() {
		assert_eq!(ere(r"^*"), r"^\*");
	}

	#[test]
	fn repetition_after_group_open_is_a_literal() {
		assert_eq!(ere(r"\(\+a\)"), r"(\+a)");
		assert_eq!(ere(r"\(*a\)"), r"(\*a)");
	}

	#[test]
	fn repetition_after_alternation_is_a_literal() {
		assert_eq!(ere(r"a\|\+b"), r"a|\+b");
	}

	// The operator cases these must not break.

	#[test]
	fn repetition_with_an_operand_stays_an_operator() {
		assert_eq!(ere(r"a\+"), r"a+");
		assert_eq!(ere(r"a\?"), r"a?");
		assert_eq!(ere(r"a\{2\}"), r"a{2}");
		assert_eq!(ere(r"a*"), r"a*");
		assert_eq!(ere(r"^a\+"), r"^a+");
		assert_eq!(ere(r"\(a\)\+"), r"(a)+");
		assert_eq!(ere(r"[a-z]\+"), r"[a-z]+");
		assert_eq!(ere(r".\+"), r".+");
	}

	// ── ERE repetition, as GNU grep reads it ─────────────────────────────────

	#[cfg(feature = "util.grep")]
	#[test]
	fn ere_skips_an_operator_with_nothing_to_repeat() {
		let grep = |pattern| ere_to_rust(pattern, true, StartInterval::Text, RangeCase::Exact, Encoding::Utf8);
		for (pattern, translated) in [
			("*x", "x"),
			("+", ""),
			("a|+b", "a|b"),
			// After an anchor the operator repeats the anchor, as GNU's dfa
			// reads it.
			("^+", "^+"),
			("^{2}", "^{2}"),
			// Where grep prints the matches, glibc skips the `{` of an interval
			// at the start of a branch.
			("{1}", "1}"),
			("{3,}", "3,}"),
			("(|{6})", "(|6})"),
			("{,5}", ",5}"),
		] {
			assert_eq!(grep(pattern).as_deref(), Ok(translated), "{pattern}");
		}
		// Where grep selects lines, such an interval repeats nothing, and so do
		// the operators after it.
		let lines = |pattern| ere_to_rust(pattern, true, StartInterval::Nothing, RangeCase::Exact, Encoding::Utf8);
		for (pattern, translated) in [
			("{1}", ""),
			("{1}y", "y"),
			("({1}*)", "()"),
			("(*{1})", "()"),
			("a|{3,}", "a|"),
			("{2}{,5}a{3}", "a{3}"),
		] {
			assert_eq!(lines(pattern).as_deref(), Ok(translated), "{pattern}");
		}
		// A `)` right after a skipped operator, or after one that repeats an
		// anchor, is text, so the group stays open, as GNU refuses it.
		for pattern in ["(+)", "(|+)", "(^*)", r"(\b?)"] {
			assert_eq!(grep(pattern), Err(BreError::UnmatchedParen), "{pattern}");
		}
		// `` \` `` and `\'` are anchors too.
		for pattern in [r"(\`*)", r"(\'+)", r"(a|\`*)"] {
			assert_eq!(grep(pattern), Err(BreError::UnmatchedParen), "{pattern}");
		}
		// After an interval on an anchor, the next token follows an atom.
		assert_eq!(grep(r"(\<{1}*)").as_deref(), Ok(r"((?:\<{1})*)"));
		assert_eq!(grep(r"\<{1}{}"), Err(BreError::InvalidInterval));
		assert_eq!(grep("^{32768}"), Err(BreError::LeadingIntervalTooBig));
		// After an atom glibc refuses an interval with a third part.
		for pattern in ["a{1,2,3}", "a{1,,}", "(^){1,2,3}", r"\w{1,2,3}"] {
			assert_eq!(grep(pattern), Err(BreError::InvalidInterval), "{pattern}");
		}
		// Right after `` \` `` or `\'` the brace stays text, as it was before.
		assert_eq!(grep(r"x\`{1,2,3}").as_deref(), Ok(r"x\`\{1,2,3}"));
	}

	#[cfg(feature = "util.grep")]
	#[test]
	fn ere_accepts_repetition_with_an_operand() {
		for pattern in [
			"a+",
			"^a+",
			"a{2}",
			"[a-z]+",
			".*",
			r"\++",     // an escaped plus is a literal, so it IS an operand
			"[^x]*",    // negated class, not an anchor
			"[]]*",     // `]` first in a class is a literal
			"[^]]*",    // and after a negation too
			"(a)+",
			"a|b+",
			"$",
			r"\\",
			// A `{` that opens no interval is a LITERAL, not an operator.
			// Measured: `grep -E '^{'` and `grep -E '{a}'` match nothing and
			// report no error. Rejecting every `{` refused patterns the real
			// tool accepts.
			"^{",
			"{",
			"{a}",
			"^{}",
			"{1a}",
		] {
			assert!(ere_to_rust(pattern, true, StartInterval::Text, RangeCase::Exact, Encoding::Utf8).is_ok(), "should accept {pattern}");
		}
	}

	#[cfg(feature = "util.sed")]
	#[test]
	fn sed_ere_rejects_what_glibc_refuses() {
		// `sed -E 's/a)/x/'` must fail like GNU sed, not match a literal `)`.
		for (pattern, error) in [
			("a)", BreError::UnmatchedCloseParen),
			("(a", BreError::UnmatchedParen),
			("*a", BreError::RepetitionOperandMissing),
			("a|*b", BreError::RepetitionOperandMissing),
			("{1}", BreError::RepetitionOperandMissing),
			(r"(a)\2", BreError::InvalidBackReference),
		] {
			assert_eq!(ere_to_rust(pattern, false, StartInterval::Text, RangeCase::Exact, Encoding::Utf8), Err(error), "{pattern}");
		}
		assert!(ere_to_rust("(a)+{1}|b**", false, StartInterval::Text, RangeCase::Exact, Encoding::Utf8).is_ok());
	}

	/// GNU grep and sed refuse each pattern below where glibc's regex
	/// compiler or GNU's dfa does: a class name without its outer brackets,
	/// and a collating element beyond ASCII where the locale named has no
	/// collation rules. Regressed: the pattern was searched, and its count or
	/// substitution taken for GNU's answer.
	#[cfg(all(feature = "util.grep", feature = "util.sed"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_bracket_expression_gnu_refuses_is_refused() {
		use crate::{
			grep::Grep,
			host::{AsyncUtility, Host, run_async_util, run_util},
			sed::Sed,
		};

		async fn grep_in(locale: &str, args: &[&str], stdin: &str) -> (i32, String) {
			let (mut host, capture) = Host::for_test_async("grep", stdin, "/");
			host.set_test_var("LC_ALL", locale);
			let argv = std::iter::once("grep").chain(args.iter().copied());
			let parsed = <Grep as clap::Parser>::try_parse_from(argv).expect("arguments parse");
			let code = parsed.run(&mut host).await;
			let _ = host.sync_output().await;
			(code, capture.out())
		}

		let refused = (2, String::new());
		let one = (0, "1\n".to_owned());
		for (locale, args, stdin, expected) in [
			// "character class syntax is [[:space:]], not [:space:]", in an
			// ERE and after `^` too.
			("C.UTF-8", &["-c", "[:alpha:]"][..], "a:\n", &refused),
			("C.UTF-8", &["-cE", "[:alpha:]"], "a:\n", &refused),
			("C.UTF-8", &["-c", "[^:alpha:]"], "a:\n", &refused),
			// And under `-i` after a range that only `-i` takes.
			("C.UTF-8", &["-ic", "[a-Z][:alpha:]"][..], "a:\n", &refused),
			// "Invalid collation character": C, POSIX and C.UTF-8 have no
			// collation rules, so a collating element is one byte there.
			("C.UTF-8", &["-c", "[[.\u{e9}.]]"], "\u{e9}\n", &refused),
			("C.UTF-8", &["-c", "[[=\u{e9}=]]"], "\u{e9}\n", &refused),
			("POSIX", &["-c", "[[.\u{e9}.]]"], "\u{e9}\n", &refused),
			// The forms GNU takes: colons around a range or a class, and a
			// collating element in ASCII.
			("C.UTF-8", &["-c", "[:a-z:]"], "a:\n", &one),
			("C.UTF-8", &["-c", "[:[:digit:]:]"], "a:\n", &one),
			("C.UTF-8", &["-c", "[[=a=]]"], "a\n\u{e9}\n", &one),
		] {
			assert_eq!(&grep_in(locale, args, stdin).await, expected, "LC_ALL={locale} grep {args:?}");
		}
		// A locale with collation rules takes `[[=é=]]`, as glibc reads it
		// there, and GNU reads a locale the system cannot load as C. No
		// locale here names `é` a collating symbol, so `[[.é.]]` is refused.
		#[cfg(unix)]
		{
			let locale = "en_US.UTF-8";
			let loadable = crate::locale::locale_loadable(locale, libc::LC_COLLATE_MASK);
			let expected = if loadable { &one } else { &refused };
			let args = ["-c", "[[=\u{e9}=]]"];
			assert_eq!(&grep_in(locale, &args, "\u{e9}\nx\n").await, expected, "{locale} loadable: {loadable}");
			let args = ["-c", "[[.\u{e9}.]]"];
			assert_eq!(&grep_in(locale, &args, "\u{e9}\nx\n").await, &refused, "{locale}");
		}
		let (code, capture) = run_async_util::<Grep>(&["-c", "[:alpha:]"], "a:\n", "/").await;
		assert_eq!(
			(code, capture.out(), capture.err()),
			(2, String::new(), "grep: character class syntax is [[:space:]], not [:space:]\n".to_owned())
		);

		// GNU sed's dfa refuses the class name with its panic status, 4, once
		// glibc compiled the pattern; glibc's own errors come first.
		for (args, stdin, code) in [
			(&["s/[:alpha:]/X/"][..], "a:\n", 4),
			(&[r"s/\([:alpha:]\)/x/"], "x\n", 4),
			(&["-n", "/[:alpha:]/p"], "x\n", 4),
			(&["s/[:alpha:][z-a]/x/"], "x\n", 1),
			// Under `I` after a range that only `I` takes.
			(&["s/[a-Z][:alpha:]/X/I"][..], "x\n", 4),
		] {
			let (status, capture) = run_util::<Sed>(args, stdin, "/");
			assert_eq!((status, capture.out().as_str()), (code, ""), "sed {args:?}: {}", capture.err());
		}
		let (_, capture) = run_util::<Sed>(&["s/[:alpha:]/X/"], "a:\n", "/");
		assert_eq!(capture.err(), "sed: character class syntax is [[:space:]], not [:space:]\n");
		// `\u` and `\U` are the letters in a regex, so neither pattern holds
		// a class name without its outer brackets.
		for (args, stdin) in [(&[r"s/\u005b:alpha:]/X/"][..], "x\n"), (&[r"s/[\u003aa\u003a]/X/"], "b\n")] {
			let (status, capture) = run_util::<Sed>(args, stdin, "/");
			assert_eq!((status, capture.out().as_str()), (0, stdin), "sed {args:?}: {}", capture.err());
		}

		// Unless `POSIXLY_CORRECT` is set, even empty, where GNU sed's dfa only
		// warns; `--posix` keeps the refusal, and grep refuses either way.
		let sed_with = |posixly_correct: Option<&str>, args: &[&str], stdin: &str| {
			let (mut host, capture) = Host::for_test("sed", stdin, "/");
			if let Some(value) = posixly_correct {
				host.set_test_var("POSIXLY_CORRECT", value);
			}
			let argv = std::iter::once("sed").chain(args.iter().copied());
			let parsed = <Sed as clap::Parser>::try_parse_from(argv).expect("arguments parse");
			(crate::host::Utility::run(parsed, &mut host), capture.out())
		};
		for (posixly_correct, args, stdin, expected) in [
			(Some("1"), &["s/[:alpha:]/X/"][..], "a:\n", (0, "X:\n")),
			(Some("1"), &["-n", "/[:alpha:]/p"], "a:\n", (0, "a:\n")),
			(Some(""), &["s/[:alpha:]/X/"], "x\n", (0, "x\n")),
			(None, &["--posix", "s/[:alpha:]/X/"], "a:\n", (4, "")),
		] {
			let (code, out) = sed_with(posixly_correct, args, stdin);
			assert_eq!((code, out.as_str()), expected, "POSIXLY_CORRECT={posixly_correct:?} sed {args:?}");
		}
		let (mut host, capture) = Host::for_test_async("grep", "a:\n", "/");
		host.set_test_var("POSIXLY_CORRECT", "1");
		let parsed = <Grep as clap::Parser>::try_parse_from(["grep", "-c", "[:alpha:]"]).expect("arguments parse");
		let code = parsed.run(&mut host).await;
		let _ = host.sync_output().await;
		assert_eq!((code, capture.out()), refused, "POSIXLY_CORRECT=1 grep");
	}

	/// Repetition operators and intervals read as glibc and GNU's dfa read
	/// them for GNU grep and nl, and GNU sed. Regressed: a leading `*` or
	/// `{1}` stopped grep, a `\{` with nothing to repeat was refused where
	/// grep and nl read it as text, and a brace after a word assertion or a
	/// malformed interval after an atom was read the other way round.
	#[cfg(all(feature = "util.grep", feature = "util.nl", feature = "util.sed"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn repetition_operators_and_intervals_read_as_glibc_reads_them() {
		use crate::{
			grep::Grep,
			host::{run_async_util, run_util},
			nl::Nl,
			sed::Sed,
		};

		for (args, stdin, expected) in [
			// An ERE operator with nothing to repeat is skipped.
			(&["-cE", "*x"][..], "x\n", (0, "1\n")),
			(&["-cE", "(*a)"], "a\nb\n", (0, "1\n")),
			// After an anchor an operator repeats it, as GNU's dfa reads it,
			// but glibc skips it, so a `)` right after it closes no group.
			(&["-cE", "^*{1,2,3}"], "{1,2,3}\n", (0, "1\n")),
			(&["-cE", "(^*a)"], "a\nab\nx\n", (0, "2\n")),
			// A BRE `\{` with nothing to repeat is text, whatever its count.
			(&["-c", r"\{"], "{\n", (0, "1\n")),
			(&["-c", r"\{1"], "{1\n", (0, "1\n")),
			(&["-c", r"\{32768\}"], "{32768}\n", (0, "1\n")),
			// A guard, refused before this change too: GNU's dfa still refuses
			// a class name without its outer brackets after it.
			(&["-c", r"\{1[:alpha:]"], "a\n", (2, "")),
			// At the start of a branch, after a word assertion a brace that
			// makes no interval is text.
			(&["-c", r"\B\{\}"], "{}\n", (0, "1\n")),
			(&["-cE", r"\B{}"], "{}\n", (0, "1\n")),
			// After an atom a repetition repeats the word assertion, as before:
			// GNU's answer depends on which of its matchers decides, 1 in the
			// C locale, where these rows run, and 0 in a UTF-8 locale.
			(&["-c", r"a\<*"], "a\n", (0, "1\n")),
			// After an atom glibc refuses an interval with a third part, but
			// right after `` \` `` or `\'` the brace stays text, as before.
			(&["-cE", r"\w{1,2,3}"], "x{1,2,3}\n", (2, "")),
			(&["-cE", "(^){1,2,3}"], "x\n", (2, "")),
			(&["-cE", r"x\`{1,2,3}"], "a\n", (1, "0\n")),
			// Where grep prints the matches, an ERE that starts with an
			// interval reads its text after `{`.
			(&["-Eow", "{1}"], "{1}\n", (0, "1}\n")),
			(&["-Eo", "{1}y"], "x{1}y\n", (0, "1}y\n")),
			// Where grep selects lines, an interval at the start of a branch
			// repeats nothing, and so do the operators after it.
			(&["-cE", "{1}"], "a\n1}\n", (0, "2\n")),
			(&["-cE", "({1})"], "a\n", (0, "1\n")),
			(&["-cE", "(*{1})"], "a\n", (0, "1\n")),
			(&["-cE", "({1}*)"], "a\n", (0, "1\n")),
			(&["-cE", "a|{3,}"], "x\n", (0, "1\n")),
			(&["-cE", "{2}{3}"], "x\n", (0, "1\n")),
			(&["-cE", "-e", "a", "-e", "{1}"], "x\n", (0, "1\n")),
			(&["-ciE", "{1}"], "x\n", (0, "1\n")),
			(&["-cxE", "{1}"], "1}\n", (1, "0\n")),
			// Under `-w` GNU's answer depends on which of its matchers decides:
			// 1 in the C locale, where these rows run, and 0 in a UTF-8 locale.
			(&["-cwE", "{1}"], "+\n", (0, "1\n")),
			// After an interval on an anchor, the next token follows an atom.
			(&["-cE", r"(\<{1}*)"], "1}\n", (0, "1\n")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), expected, "grep {args:?}: {}", capture.err());
		}
		for (args, message) in [
			(&["-E", "a{1,2,3}"][..], r"Invalid content of \{\}"),
			(&["-E", r"\<{1}{}"], r"Invalid content of \{\}"),
			(&["-E", "(^*)"], r"Unmatched ( or \("),
			// `` \` `` is an anchor too.
			(&["-E", r"(\`*)"], r"Unmatched ( or \("),
			// With nothing to repeat GNU's dfa reads the count, in its words,
			// after a warning line, which the builtin does not write.
			(&["-E", "{32768}"], "regular expression too big"),
		] {
			let (code, capture) = run_async_util::<Grep>(args, "a\n", "/").await;
			let err = format!("grep: {message}\n");
			assert_eq!((code, capture.out(), capture.err()), (2, String::new(), err), "grep {args:?}");
		}

		// nl reads the brace as text too, and GNU sed refuses it; the sed row
		// is a guard, refused before this change too.
		let (code, capture) = run_util::<Nl>(&[r"-bp\{"], "a\n{\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "       a\n     1\t{\n"), "{}", capture.err());
		let (code, capture) = run_util::<Sed>(&["-n", r"/\{1[:alpha:]/p"], "a\n", "/");
		assert_eq!((code, capture.out().as_str()), (1, ""), "{}", capture.err());
	}
}
