//! Shared POSIX basic-regular-expression translation.
//!
//! `grep`, `sed`, and `nl` accept BREs but compile them with different engines
//! (`grep-regex` for `grep`, `fancy-regex` for the others), neither of which
//! implements BRE syntax. This module converts a BRE into the ERE-compatible
//! form those engines accept, so the dialect is defined in exactly one place.

#[cfg(any(feature = "util.grep", feature = "util.sed"))]
use std::fmt::Write as _;

#[path = "bre_legacy.rs"]
mod legacy;

/// Whether the target engine supports back-references.
///
/// `sed` compiles with `fancy-regex`, which does; `grep` compiles with
/// `grep-regex` (the `regex` crate), which does not. When back-references are
/// unsupported the sequence is passed through unchanged, for the caller to
/// run: `grep` searches such a pattern with its own back-reference search.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum Backrefs {
	Supported,
	Unsupported,
}

/// What a BRE `\{` with nothing to repeat is, which the GNU tools read apart.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum LoneBrace {
	/// Text, as GNU grep and nl read it: `grep -c '\{'` counts a line
	/// holding `{`.
	Literal,
	/// An error, as GNU sed reads it.
	Invalid,
}

/// What the engine searches, which decides how glibc's start and end of the
/// text, `` \` `` and `\'`, are written for it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum Haystack {
	/// One line at a time (`nl`), `grep`'s buffer, where `^` and `$` mark
	/// each record, or `sed`'s pattern space for a `//` address that reuses
	/// an `s` pattern with `M`, which GNU sed reads line by line: the
	/// anchors are `^` and `$`.
	Lines,
	/// `sed`'s pattern space, where the `M` flag makes `^` and `$` match at
	/// each line: the anchors are `\A` and `\z`.
	Text,
}

impl Haystack {
	/// glibc's start (`` \` ``) or end (`\'`) of the text, for the engine.
	fn text_anchor(self, end: bool) -> &'static str {
		match (self, end) {
			(Self::Lines, false) => "^",
			(Self::Lines, true) => "$",
			(Self::Text, false) => r"\A",
			(Self::Text, true) => r"\z",
		}
	}
}

/// What an interval without a least count, `\{,n\}` or `\{,\}` (`{,n}` or
/// `{,}` in an ERE), is right after an atom and `` \` `` or `\'`, or after
/// either in a run of anchors that follows an atom, which the GNU tools read
/// apart (measured as uid 1000, in C and C.UTF-8), and in GNU grep's pattern
/// list with a back-reference any operator after either.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum EscapeInterval {
	/// The anchor repeated, at most n times. None is the empty string, so the
	/// two match where the empty string does, which is how GNU grep selects
	/// lines where [`grep_escape_interval`] says: `grep -c 'x\`\{,2\}y'`
	/// counts `xy` and not `` x`y ``, and `grep -c 'x*\`\`\{,2\}y'` a line
	/// that starts with `y`.
	Repeated,
	/// The anchor, and the interval as text after it, as GNU nl reads it:
	/// `x\`\{,2\}y` matches nothing, `x*\`\{,2\}y` the text `{,2}y` at the
	/// start of a line.
	Text,
	/// The text reading, in the lines the anchor repeated matches too: GNU
	/// grep selects a line only where both match it, where
	/// [`grep_escape_interval`] says, for the matches `-o` prints, and where a
	/// pattern in a UTF-8 locale holds a byte that is not UTF-8. Where the
	/// two cannot both match a line, after an anchor earlier in the branch,
	/// the escape and its interval match nothing:
	/// `grep -c '^x*\`\{,2\}y\|[^q]q'` counts no line `{,2}y`, which
	/// `grep -c 'x*\`\{,2\}y\|[^q]q'` counts. In an ERE an interval without a
	/// least count after either escape matches nothing.
	Both {
		/// In a UTF-8 locale GNU grep's anchor repeated takes a word assertion
		/// as matching anywhere, so that none is an anchor earlier in the
		/// branch there: in C.UTF-8 `grep -n 'x*\B\`\{,2\}y'` selects `{,2}y`
		/// and not `ay`, where in C it selects `ay` and not `{,2}y`.
		words_anywhere: bool,
		/// Under `-x` GNU grep runs the pattern between `^` and `$`: an anchor
		/// comes before every escape and one after every branch, so that
		/// `grep -nx 'x*\`\{,2\}y\|[^q]q'` in C.UTF-8 selects the line `|q` and
		/// not `{,2}y`.
		whole_line: bool,
	},
	/// As GNU grep reads a pattern list that holds a back-reference, where
	/// the release before G7 had no reading to keep (it selected no line `aa`
	/// with `-e '\(a\)\1'`): every operator after `` \` `` or `\'` reads as
	/// GNU reads it there, not as the escaped character repeated (see
	/// `repetition_follows`). In a BRE GNU grep selects a line only where the
	/// anchor followed by the operators as text and the anchor repeated both
	/// match it. Where the two cannot both match a line, right after an atom,
	/// the escape, the rest of its run of anchors and its operators match
	/// nothing: in a run of anchors before an operator, after an anchor
	/// earlier in the branch, and before operators that repeat the anchor at
	/// least once (`\+`, `\{1\}`, `\{2,\}`, not `\{1\}\?`). So
	/// `\(x*\)\1\`*y` matches the line `*y`, `\(x*\)\1\`\+y` none, and
	/// `\(x*\)\1\`\{1\}\?z` the line `{1}z`. In an ERE `*`, `+` and `?` after
	/// either escape leave the anchor alone, and an interval there matches
	/// nothing.
	BackReference {
		/// As for [`EscapeInterval::Both`].
		words_anywhere: bool,
		/// As for [`EscapeInterval::Both`]: under `-x` an anchor comes before
		/// every `` \` ``, unless a back-reference precedes it, which makes GNU
		/// grep read the escape as if no anchor came before. `\'` is at the end
		/// of the line, which that anchor does not keep it from matching.
		whole_line: bool,
	},
}

/// A pattern the BRE dialect cannot express.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum BreError {
	/// A repetition operator with nothing to repeat, where the tools error
	/// rather than treating the character as a literal.
	RepetitionOperandMissing,
	/// A bracket expression with no closing `]`, or a `[:`, `[.` or `[=` in
	/// one with no closing `:]`, `.]` or `=]`.
	UnmatchedBracket,
	/// A collating symbol or equivalence class that is not one byte, such as
	/// `[[.é.]]`: glibc's C and C.UTF-8 locales collate byte by byte.
	InvalidCollation,
	/// A class name without its outer brackets, such as `[:alpha:]`.
	#[cfg_attr(not(feature = "util.grep"), allow(dead_code, reason = "only grep refuses it"))]
	MisspelledClass,
	/// A range whose end sorts before its start, such as `[z-a]`, or `[Z-a]`
	/// under `-i`.
	#[cfg_attr(
		not(any(feature = "util.grep", feature = "util.sed")),
		allow(dead_code, reason = "only grep and sed refuse it")
	)]
	InvalidRangeEnd,
	/// An ERE interval with a most below its least, or a third part, such as
	/// `a{1,2,3}` or `a{2,1}`.
	#[cfg_attr(not(feature = "util.grep"), allow(dead_code, reason = "only grep refuses it"))]
	InvalidInterval,
	/// An interval count above glibc's `RE_DUP_MAX`, 32767.
	#[cfg_attr(not(feature = "util.grep"), allow(dead_code, reason = "only grep refuses it"))]
	TooBig,
	/// A back-reference to a group not closed before it in its own
	/// alternative, such as `\(a\)\|\(b\)\1`, `a\1` or `\(a\)\2`.
	InvalidBackReference,
	/// A `)` in an ERE with no `(` open before it, such as `a)`.
	#[cfg_attr(not(feature = "util.sed"), allow(dead_code, reason = "only sed refuses it"))]
	UnmatchedCloseGroup,
	/// A `(` in an ERE that no `)` closes, such as `(a`.
	#[cfg_attr(not(feature = "util.sed"), allow(dead_code, reason = "only sed refuses it"))]
	UnmatchedOpenGroup,
}

impl BreError {
	/// The message for this condition, in GNU's words where GNU refuses it.
	pub(crate) fn message(self) -> &'static str {
		match self {
			Self::RepetitionOperandMissing => "repetition-operator operand invalid",
			Self::UnmatchedBracket => "Unmatched [, [^, [:, [., or [=",
			Self::InvalidCollation => "Invalid collation character",
			Self::MisspelledClass => "character class syntax is [[:space:]], not [:space:]",
			Self::InvalidRangeEnd => "Invalid range end",
			Self::InvalidInterval => r"Invalid content of \{\}",
			Self::TooBig => "Regular expression too big",
			Self::InvalidBackReference => "Invalid back reference",
			Self::UnmatchedCloseGroup => r"Unmatched ) or \)",
			Self::UnmatchedOpenGroup => r"Unmatched ( or \(",
		}
	}
}

/// glibc's `RE_DUP_MAX`, the largest count an interval may hold.
const RE_DUP_MAX: u32 = 0x7fff;

/// An ERE interval, read from the text after its `{`.
#[cfg(feature = "util.grep")]
enum Interval {
	/// `{m}`, `{m,}` or `{m,n}`: the least count and the most, `None` for no
	/// most.
	Counts(u32, Option<u32>),
	/// The least count is missing, a count holds a character other than a
	/// digit, or the pattern ends inside the interval. GNU grep's ERE reads
	/// the brace as text.
	Malformed,
	/// A most below the least, or a third part.
	Invalid,
}

#[cfg(feature = "util.grep")]
impl Interval {
	/// Reads the interval after its `{` from `chars`.
	fn parse(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Self {
		let (least, stop) = fetch_count(chars);
		let least = match least {
			Count::Number(least) => least,
			Count::Empty | Count::Bad => return Self::Malformed,
		};
		let (most, stop) =
			if stop == Stop::Close { (Count::Number(least), stop) } else { fetch_count(chars) };
		let most = match most {
			Count::Number(most) => Some(most),
			Count::Empty => None,
			Count::Bad => return Self::Malformed,
		};
		if stop != Stop::Close || most.is_some_and(|most| least > most) {
			return Self::Invalid;
		}
		Self::Counts(least, most)
	}
}

/// Append the interval of `least` to `most` counts in the engines' syntax.
#[cfg(feature = "util.grep")]
fn push_counts(result: &mut String, least: u32, most: Option<u32>) {
	let _ = match most {
		Some(most) if most == least => write!(result, "{{{least}}}"),
		Some(most) => write!(result, "{{{least},{most}}}"),
		None => write!(result, "{{{least},}}"),
	};
}

#[cfg(feature = "util.grep")]
enum Count {
	Empty,
	Number(u32),
	Bad,
}

#[cfg(feature = "util.grep")]
#[derive(PartialEq, Eq)]
enum Stop {
	Comma,
	Close,
	End,
}

/// A count of an interval, read up to `,`, the closing brace or the end of
/// the pattern, where it is [`Count::Bad`]. Each count stops at 32768, which
/// is already too big.
#[cfg(feature = "util.grep")]
fn fetch_count(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> (Count, Stop) {
	let mut count = Count::Empty;
	loop {
		let (c, escaped) = match chars.next() {
			None => return (Count::Bad, Stop::End),
			Some('\\') => match chars.next() {
				Some(c) => (c, true),
				None => return (Count::Bad, Stop::End),
			},
			Some('}') => return (count, Stop::Close),
			Some(c) => (c, false),
		};
		if c == ',' {
			return (count, Stop::Comma);
		}
		count = match (count, c.to_digit(10).filter(|_| !escaped)) {
			(Count::Empty, Some(digit)) => Count::Number(digit),
			(Count::Number(count), Some(digit)) => {
				Count::Number((count * 10 + digit).min(RE_DUP_MAX + 1))
			},
			_ => Count::Bad,
		};
	}
}

/// Convert a primitive BRE pattern to a safe ERE-compatible pattern string.
/// - Replaces `\(`, `\)`, `\?`, `\+`, `\|`, `\{` and `\}` with `(`, `)`, `?`,
///   `+`, `|`, `{` and `}`.
/// - Puts single-digit back-references in non-capturing groups..
/// - Escapes ERE-only metacharacters: `+ ? { } | ( )`.
/// - Reads a backslash before an ordinary character as that character, and
///   `` \` `` and `\'` as the start and the end of the text `haystack` names,
///   unless a repetition operator follows them or the run of anchors they
///   are in (see [`repetition_follows`]). Right after an atom, or in a run of
///   anchors that follows one, an interval without a least count after
///   either is what `escape_interval` says, and where GNU grep selects a line
///   only if two readings match it and they cannot both match one (see
///   [`readings_conflict`]), the escape and its operators match nothing.
/// - Leaves all other characters as-is.
///
/// A repetition character with **no preceding atom** is emitted as a literal,
/// per POSIX: "an asterisk that is the first character of an RE ... shall lose
/// its special meaning". The same applies directly after `^`, `\(` or `\|`,
/// or a word assertion that no repetition operator follows. This matters
/// because the target engines accept `^+` and compile it as `(?:^)+`, which
/// matches the empty string at every line start - so a pattern meant to find
/// a few lines silently matches all of them. A `\{` there is text or an error
/// as `lone_brace` says.
///
/// An interval after an atom goes to the engine as written, which reads its
/// counts or refuses them.
///
/// Where the searches for the readings of the escapes of the pattern spend
/// their budget (see [`escape_takes`]), the whole pattern is read as S reads
/// it, by [`legacy::bre_to_ere`]. That is measured to be no worse than S on
/// the sweeps of the series, not proved, and it can differ from GNU grep's
/// reading, which the pattern would have had within the budget.
pub(crate) fn bre_to_ere(
	pattern: &str,
	backrefs: Backrefs,
	lone_brace: LoneBrace,
	haystack: Haystack,
	escape_interval: EscapeInterval,
) -> Result<String, BreError> {
	let mut spent = false;
	let ere = translate_spending(
		pattern,
		backrefs,
		lone_brace,
		haystack,
		escape_interval,
		false,
		&mut spent,
	);
	// The searches for the readings of an escape spent their budget: the whole
	// pattern is read as S reads it, and answers as S does, which can differ
	// from GNU grep's answer (see [`legacy`]). An error stays the error.
	if spent && ere.is_ok() {
		return legacy::bre_to_ere(pattern, backrefs);
	}
	ere
}

/// [`bre_to_ere`], where `counted` says that an interval without a least
/// count is written with the count in every pattern, as it is in grep's
/// list with a back-reference: the readings of an escape (see
/// [`escape_takes`]) are written so, for the engine to build them.
fn translate(
	pattern: &str,
	backrefs: Backrefs,
	lone_brace: LoneBrace,
	haystack: Haystack,
	escape_interval: EscapeInterval,
	counted: bool,
) -> Result<String, BreError> {
	translate_spending(pattern, backrefs, lone_brace, haystack, escape_interval, counted, &mut false)
}

/// [`translate`], where `spent` is set once the searches for the escapes of
/// the pattern have spent their budget (see [`ReadingBudget`]).
fn translate_spending(
	pattern: &str,
	backrefs: Backrefs,
	lone_brace: LoneBrace,
	haystack: Haystack,
	escape_interval: EscapeInterval,
	counted: bool,
	spent: &mut bool,
) -> Result<String, BreError> {
	let mut result = String::with_capacity(pattern.len());
	let mut chars = pattern.chars().peekable();
	// Whether this is grep's list with a back-reference, where a pattern's
	// build cannot fall back to the search of its own text, as that of any
	// other caller can.
	let reference_list = matches!(escape_interval, EscapeInterval::BackReference { .. });
	// What the searches for the readings of the escapes of this pattern may
	// still spend, all of them together.
	let mut budget = ReadingBudget::new();

	// Whether something repeatable precedes the current position. False at the
	// start of the pattern and directly after `\(` or `\|`, which are exactly
	// the positions where a repetition character is not an operator and where
	// `^` IS an anchor, and after a word assertion, where only the first holds.
	let mut has_atom = false;
	// Whether a `^` with nothing repeatable before it is still a literal: after
	// a branch-start `^` or a word assertion. Only the FIRST caret of a branch
	// anchors: measured, `grep -c '^^'` counts lines beginning with a literal
	// caret and `sed 's/^^/X/'` rewrites only those, so a second caret is an
	// ordinary character. Keyed off `has_atom` alone, both carets became
	// zero-width anchors and every line matched.
	let mut anchored = false;
	// Whether the last token was an anchor (see `starts_anchor`), so that the
	// current one is in a run of anchors, and whether that run started right
	// after an atom. An anchor repeated by an interval without a least count
	// is none: the next escape repeats too.
	let mut after_anchor = false;
	let mut run_after_atom = false;
	// Whether `^`, `` \` `` or `\'` anchors earlier in the current branch,
	// whether a word assertion does, whether the anchor GNU grep runs a
	// pattern between under `-x` still comes before, and all three for each
	// open group as they were where it opened. The anchor is there at the
	// start of every branch of grep's list with a back-reference
	// (`line_start`), until a back-reference comes.
	let line_start =
		matches!(escape_interval, EscapeInterval::BackReference { whole_line: true, .. });
	let utf8 = matches!(
		escape_interval,
		EscapeInterval::Both { words_anywhere: true, .. }
			| EscapeInterval::BackReference { words_anywhere: true, .. }
	);
	let mut branch_anchored = false;
	let mut branch_word = false;
	let mut line_anchored = line_start;
	let mut group_anchored = Vec::new();
	// The groups opened so far, the number of each one open, and which of
	// groups 1 to 9 are closed. As glibc, a back-reference names only a group
	// closed before it in its own alternative: `\(a\)\|\(b\)\1` is refused.
	let mut groups = 0u32;
	let mut open_groups = Vec::new();
	let mut closed_groups = 0u16;
	// For the pattern and each open group: the groups closed before it, and
	// those its finished alternatives closed.
	let mut alternatives = vec![(0u16, 0u16)];
	// Where the atom that an operator coming next repeats starts in `result`,
	// where each group still open started, whether an operator already
	// repeats the atom, and whether another one may nest it. glibc reads an
	// operator after another one as repeating that repetition, and GNU nl
	// takes it so, where `fancy-regex` reads it in part (`x{2}{2}` holds text,
	// and `x{2}*` is refused): nl's patterns group the atom first. GNU sed
	// refuses such a pattern, and grep's engine reads it as glibc does.
	let mut nests = backrefs == Backrefs::Supported && lone_brace == LoneBrace::Literal;
	let mut atom_start = 0;
	let mut group_starts = Vec::new();
	let mut repeated = false;
	let mut nestable = true;
	while let Some(c) = chars.next() {
		let in_run = std::mem::replace(&mut after_anchor, starts_anchor(c, &chars));
		if !in_run {
			run_after_atom = has_atom;
		}
		let token_start = result.len();
		let repeats = has_atom && repeats_atom(c, &chars);
		let stacked = repeats && std::mem::replace(&mut repeated, true) && nests && nestable;
		if !repeats {
			atom_start = token_start;
			repeated = false;
			nestable = true;
		}
		if c == '\\' {
			match chars.peek() {
				Some('(') => {
					chars.next();
					result.push('('); // Group start
					groups += 1;
					open_groups.push(groups);
					alternatives.push((closed_groups, 0));
					group_anchored.push((branch_anchored, branch_word, line_anchored));
					group_starts.push(token_start);
					has_atom = false;
					anchored = false;
				},
				Some(')') => {
					chars.next();
					result.push(')'); // Group end
					if let Some(group) = open_groups.pop() {
						if let Some((_, finished)) = alternatives.pop() {
							closed_groups |= finished;
						}
						if group <= 9 {
							closed_groups |= 1 << group;
						}
					}
					group_anchored.pop();
					if let Some(start) = group_starts.pop() {
						atom_start = start;
					}
					has_atom = true;
				},
				Some('?') => {
					chars.next();
					if has_atom {
						if stacked {
							group_from(&mut result, atom_start);
						}
						result.push('?'); // Quantifier 0 or 1
					} else {
						result.push_str(r"\?"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				Some('+') => {
					chars.next();
					if has_atom {
						if stacked {
							group_from(&mut result, atom_start);
						}
						result.push('+'); // Quantifier 1 or more
					} else {
						result.push_str(r"\+"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				Some('|') => {
					chars.next();
					result.push('|'); // Alternation operator
					if let Some((before, finished)) = alternatives.last_mut() {
						*finished |= closed_groups;
						closed_groups = *before;
					}
					(branch_anchored, branch_word, line_anchored) =
						group_anchored.last().copied().unwrap_or((false, false, line_start));
					has_atom = false;
					anchored = false;
				},
				Some('{') => {
					chars.next();
					// With nothing to repeat, GNU grep and nl read the brace as
					// text and GNU sed refuses it.
					//
					// It cannot simply be emitted as an operator and left to
					// the engine. `^\{1,4\}` becomes `^{1,4}`, which BOTH
					// engines accept as `(?:^){1,4}` - matching the empty
					// string at every line start, so the pattern silently
					// selects every line with a success exit status. That is
					// the same fail-open this module exists to close, and it
					// has to be refused here because no later layer sees it.
					if !has_atom {
						if lone_brace == LoneBrace::Invalid {
							return Err(BreError::RepetitionOperandMissing);
						}
						result.push_str(r"\{");
						has_atom = true;
						continue;
					}
					if stacked {
						group_from(&mut result, atom_start);
					}
					// The engines refuse an interval without a least count,
					// `{,2}`, which glibc reads as `{0,2}`. In grep's list with a
					// back-reference a pattern that held one failed to build and
					// grep exited 2, or was searched as its own text where it
					// holds no back-reference itself, so there it is written with
					// the count.
					let least =
						(reference_list || counted) && opens_interval_without_least(chars.clone(), true);
					result.push_str(if least { "{0" } else { "{" }); // Brace quantifier start
					// With no `\}` to close it, the rest of the pattern reads as
					// it does anywhere else.
					if !closes_interval(&chars) {
						continue;
					}
					// The interval as written, up to its `\}`, so that no escape
					// in it but `\,` turns into part of a count.
					while let Some(c) = chars.next() {
						if c != '\\' {
							// Text in a BRE, inside an interval as outside it.
							if matches!(c, '+' | '?' | '{' | '}' | '|' | '(' | ')') {
								result.push('\\');
							}
							result.push(c);
							continue;
						}
						match chars.next() {
							Some('}') => {
								result.push('}'); // Brace quantifier end
								break;
							},
							// glibc reads `\,` as the comma between the counts, as
							// GNU nl and sed do: `\{1\,2\}` is `{1,2}`.
							Some(',') => result.push(','),
							Some(escaped) => {
								result.push(c);
								result.push(escaped);
							},
							None => result.push(c),
						}
					}
				},
				Some('}') => {
					// A `\}` that closes no interval is text.
					chars.next();
					result.push_str(r"\}");
					has_atom = true;
				},
				Some(v @ '1'..='9') => {
					// Back-reference.  In sed BREs these are single-digit
					// (\1-\9) whereas fancy_regex supports multi-digit
					// back-references. Put them in a non-capturing group
					// to avoid having the number extend beyond the single
					// digit. Example: In sed \11 matches group 1 followed
					// by '1', not group 11.
					let v = *v;
					chars.next();
					if backrefs == Backrefs::Supported
						&& closed_groups & (1 << v.to_digit(10).expect("a digit")) == 0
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
					// After a back-reference GNU grep reads an escape as if no
					// anchor came before: `^\(x*\)\1\`*y` matches the line `*y`,
					// which `-e '^x*\`*y' -e '\(a\)\1'` does not.
					branch_anchored = false;
					branch_word = false;
					line_anchored = false;
				},
				// A word assertion is no atom: a caret after it is text, as a
				// caret anchors only at a branch start. Right before a
				// repetition operator, or a run of anchors before one, it is
				// one, so the operator repeats it, as the release before G6
				// read it: GNU's answer there depends on which of its matchers
				// decides (grep -n repeats it in C and reads the operator as
				// text in C.UTF-8; see `repetition_follows`). An interval
				// without a least count opens none there, as at the start of a
				// branch, so it stays text, as it was. In grep's list with a
				// back-reference GNU grep reads the operator as text after an
				// assertion that nothing repeatable precedes too, as it does
				// after `` \` ``: `\`\b*y` matches no line `y`.
				Some(&next @ ('b' | 'B' | '<' | '>')) => {
					chars.next();
					result.push('\\');
					result.push(next);
					has_atom = repetition_follows(&chars) && !(reference_list && !has_atom);
					anchored = true;
					branch_word = true;
					// The operators repeat the assertion, which they do not nest.
					nestable = false;
				},
				// glibc's start and end of the text: a line to grep and nl, the
				// pattern space to sed. A caret after either is text, as a caret
				// anchors only at the start of a branch. Before a repetition
				// operator, right before it or with more anchors between, either
				// stays the escaped character, as it was before these escapes
				// were read (see `repetition_follows`). Right after an atom, or
				// in a run of anchors that follows one, an interval without a
				// least count after either is what `escape_interval` says: the
				// anchor repeated, written as the anchor at most once, which
				// matches as any number of it does; or the anchor, and the
				// interval as text after it. In grep's list with a
				// back-reference each operator reads as GNU reads it there (see
				// `EscapeInterval::BackReference`). Where GNU grep selects a
				// line only if both readings match it and they cannot both
				// match one (see `readings_conflict`), the escape, the rest of
				// its run and its operators are what matches nothing, an atom,
				// so that no operator after it matches the empty string.
				Some(&next @ ('`' | '\'')) => {
					chars.next();
					let anchor = haystack.text_anchor(next == '\'');
					let after_atom = if in_run { run_after_atom } else { has_atom };
					// Under `-x` GNU grep selects a line only where both readings
					// of a `` \` `` right after an atom match it, and the anchor
					// comes before it where it begins the branch's text: where
					// the text reading misses the lines of all the texts the
					// operators can be, the readings conflict, and where it takes
					// up some, those are the escape's.
					let takes = if line_anchored && next == '`' && after_atom && !branch_anchored {
						let escape = pattern.chars().count() - chars.clone().count() - 2;
						escape_takes(pattern, escape, utf8, &mut budget).unwrap_or_else(|| {
							*spent |= budget.is_spent();
							Takes::Everything
						})
					} else {
						Takes::Everything
					};
					let at_line_start = takes == Takes::Nothing;
					if escape_interval == EscapeInterval::Repeated
						&& after_atom
						&& interval_without_least_after_anchors(&chars, true).is_some()
					{
						// The interval repeats the last anchor of the run the escape
						// begins, which is optional then; the anchors before it hold.
						let mut last = anchor;
						while let Some(anchor) = take_anchor(&mut chars, true, haystack) {
							result.push_str(last);
							branch_anchored = true;
							last = anchor;
						}
						push_optional(&mut result, last);
						bre_operators(&mut chars);
						has_atom = true;
						after_anchor = false;
					} else if after_atom
						&& readings_conflict(
							&chars,
							escape_interval,
							branch_anchored,
							branch_word,
							at_line_start,
						)
					{
						result.push_str(NO_MATCH);
						skip_anchors(&mut chars);
						bre_operators(&mut chars);
						has_atom = true;
						after_anchor = false;
					} else if let (true, Takes::Texts(texts)) = (after_atom, &takes) {
						// Of the texts the operators read as, the text reading takes
						// up the lines of some: the escape is the anchor and those
						// texts, as `,*\`\{,2\}\{,2\}[{,2]*` selects the line {,2
						// and not {,2} or {,2}}.
						result.push_str(anchor);
						push_texts(&mut result, texts);
						bre_operators(&mut chars);
						has_atom = texts.iter().any(|text| !text.is_empty());
						anchored = true;
						branch_anchored = true;
						after_anchor = false;
					} else if after_atom && at_line_start && operators_may_match_nothing(&chars) {
						// Under `-x` GNU grep selects a line only where both
						// readings match all of it. The operators read as text match
						// it only where they repeat nothing, so the escape is the
						// anchor alone and they are dropped: `x*\`*\{,2\}y` selects
						// the line y and not the line *y.
						result.push_str(anchor);
						bre_operators(&mut chars);
						has_atom = false;
						anchored = true;
						branch_anchored = true;
						after_anchor = false;
					} else if !matches!(escape_interval, EscapeInterval::BackReference { .. })
						&& repetition_follows(&chars)
					{
						result.push('\\');
						result.push(next);
						has_atom = true;
						// The operators repeat the escaped character, and the rest of
						// the pattern keeps that reading: they nest nothing.
						nests = false;
					} else {
						result.push_str(anchor);
						has_atom = false;
						anchored = true;
						branch_anchored = true;
					}
				},
				Some(&next) if is_ordinary_escape(next) => {
					chars.next();
					result.push(next);
					has_atom = true;
				},
				Some(&next) => {
					// Preserve other escaped characters.
					chars.next();
					result.push('\\');
					result.push(next);
					has_atom = true;
				},
				None => {
					// Trailing backslash; keep it.
					result.push('\\');
					has_atom = true;
				},
			}
		} else {
			match c {
				'[' => {
					// A bracket expression is NOT BRE syntax: inside it, `\`,
					// `(`, `|` and `*` are ordinary characters. Translating
					// through it turned `[\(]` into a group opener and broke
					// compilation, so the whole expression is scanned as
					// bracket syntax and copied across. One with no closing
					// `]` is refused, as GNU refuses it, rather than passed
					// through for `grep` to search as the text typed.
					let bracket = take_bracket_expression(&mut chars, true)?;
					result.push('[');
					result.push_str(&bracket.body);
					has_atom = true;
				},
				'+' | '?' | '{' | '}' | '|' | '(' | ')' => {
					// Escape unsupported ERE metacharacters.
					result.push('\\');
					result.push(c);
					has_atom = true;
				},
				'*' => {
					if has_atom {
						if stacked {
							group_from(&mut result, atom_start);
						}
						result.push('*'); // Quantifier 0 or more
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
					branch_anchored = true;
				},
				'$' => result.push(c),
				_ => {
					result.push(c);
					has_atom = true;
				},
			}
		}
	}

	Ok(result)
}

/// Whether `c`, with `rest` the text after it, is a BRE repetition operator:
/// `*`, `\?`, `\+`, or `\{` with the `\}` that closes its interval.
fn repeats_atom(c: char, rest: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	match c {
		'*' => true,
		'\\' => {
			let mut after = rest.clone();
			match after.next() {
				Some('?' | '+') => true,
				Some('{') => closes_interval(&after),
				_ => false,
			}
		},
		_ => false,
	}
}

/// Groups the text of `result` from `start`, so that an operator written next
/// repeats all of it.
fn group_from(result: &mut String, start: usize) {
	result.insert_str(start, "(?:");
	result.push(')');
}

/// Whether a `\}` follows, which closes the interval a `\{` opens.
fn closes_interval(chars: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	while let Some(c) = rest.next() {
		if c == '\\' && rest.next() == Some('}') {
			return true;
		}
	}
	false
}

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
fn ends_branch(chars: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	match rest.next() {
		None => true,
		Some('\\') => matches!(rest.next(), Some('|' | ')')),
		Some(_) => false,
	}
}

/// Whether a BRE repetition operator comes next, once the rest of a run of
/// anchors is skipped (see [`skip_anchors`]): `*`, `\?`, `\+` or an interval
/// `\{…\}` with its least count (see [`opens_interval`]).
///
/// After `` \` `` or `\'` GNU's answer depends on which of its matchers
/// decides: one repeats the anchor, while glibc's regex reads the operator
/// as text. For grep the locale, `-o` and other constructs in the pattern
/// list choose the matcher, and for sed the command does. So such an
/// operator repeats the escaped character, as it did before these escapes
/// were read as anchors, in every utility and for every caller. A run of
/// anchors right before the operator is one case: each `` \` `` and `\'` of
/// it keeps its earlier reading, not only the last, so `` \`\`\+a `` is a
/// backtick, one or more backticks and `a`, as the release before G7 read
/// it, not `` ^\`+a ``.
fn repetition_follows(chars: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	skip_anchors(&mut rest);
	match rest.next() {
		Some('*') => true,
		Some('\\') => match rest.next() {
			Some('?' | '+') => true,
			Some('{') => opens_interval(rest, true),
			_ => false,
		},
		_ => false,
	}
}

/// Whether `c`, with `rest` the text after it, starts an anchor: `^`, `$`,
/// `` \` ``, `\'`, `\<`, `\>`, `\b` or `\B`, in a BRE or an ERE, whatever
/// each reads as where it stands.
fn starts_anchor(c: char, rest: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	matches!(c, '^' | '$')
		|| (c == '\\' && matches!(rest.clone().next(), Some('`' | '\'' | '<' | '>' | 'b' | 'B')))
}

/// Steps `rest` over a run of anchors (see [`starts_anchor`]).
fn skip_anchors(rest: &mut std::iter::Peekable<std::str::Chars<'_>>) {
	while let Some(c) = rest.peek().copied() {
		let mut after = rest.clone();
		after.next();
		if !starts_anchor(c, &after) {
			break;
		}
		*rest = after;
		if c == '\\' {
			rest.next();
		}
	}
}

/// Steps `chars` over the anchor that comes next, if one does, and returns it
/// as the engines read it: `^` and `$` where they anchor, in an ERE, and a
/// backslash with `` ` ``, `'`, `<`, `>`, `b` or `B`. In a BRE a `^` or `$`
/// there is text.
fn take_anchor(
	chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
	bre: bool,
	haystack: Haystack,
) -> Option<&'static str> {
	let mut rest = chars.clone();
	let anchor = match rest.next()? {
		'^' if !bre => "^",
		'$' if !bre => "$",
		'\\' => match rest.next()? {
			'`' => haystack.text_anchor(false),
			'\'' => haystack.text_anchor(true),
			'b' => r"\b",
			'B' => r"\B",
			'<' => r"\<",
			'>' => r"\>",
			_ => return None,
		},
		_ => return None,
	};
	*chars = rest;
	Some(anchor)
}

/// Appends `anchor`, as [`take_anchor`] returns it, made optional: `^?`, or
/// for a longer one, which the engines take with no repetition, in a group.
fn push_optional(result: &mut String, anchor: &str) {
	if anchor.len() == 1 {
		result.push_str(anchor);
		result.push('?');
	} else {
		result.push_str("(?:");
		result.push_str(anchor);
		result.push_str(")?");
	}
}

/// Whether an interval follows a `{` (`\{` in a BRE): `{m}`, `{m,}` or
/// `{m,n}` with m <= n (see [`interval_counts`]). Any other brace after
/// `` \` `` or `\'` is text, but where [`EscapeInterval::Repeated`] reads one
/// without a least count right after an atom (see
/// [`opens_interval_without_least`]).
fn opens_interval(rest: std::iter::Peekable<std::str::Chars<'_>>, bre: bool) -> bool {
	interval_counts(rest, bre).is_some_and(|(least, _, most)| {
		least.is_some_and(|least| most.is_none_or(|most| least <= most))
	})
}

/// Whether an interval without a least count follows a `{` (`\{` in a BRE):
/// `{,n}` with n at most 32767 ([`RE_DUP_MAX`]), or `{,}`.
fn opens_interval_without_least(
	rest: std::iter::Peekable<std::str::Chars<'_>>,
	bre: bool,
) -> bool {
	interval_counts(rest, bre).is_some_and(|(least, comma, most)| {
		least.is_none() && comma && most.is_none_or(|most| most <= RE_DUP_MAX)
	})
}

/// The counts of the interval after a `{` (`\{` in a BRE) at `rest`: the
/// least count, whether a comma follows it (`\,` too in a BRE), and the most
/// (the least where no comma follows), where `}` (`\}` in a BRE) closes them.
fn interval_counts(
	mut rest: std::iter::Peekable<std::str::Chars<'_>>,
	bre: bool,
) -> Option<(Option<u32>, bool, Option<u32>)> {
	fn count(rest: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<u32> {
		let mut value = None;
		while let Some(digit) = rest.next_if(char::is_ascii_digit) {
			value = Some(
				value.unwrap_or(0u32).saturating_mul(10).saturating_add(digit as u32 - '0' as u32),
			);
		}
		value
	}
	let least = count(&mut rest);
	let comma = rest.next_if_eq(&',').is_some()
		|| (bre && rest.clone().take(2).eq(['\\', ',']) && rest.nth(1).is_some());
	let most = if comma { count(&mut rest) } else { least };
	let closed = if bre {
		rest.next() == Some('\\') && rest.next() == Some('}')
	} else {
		rest.next() == Some('}')
	};
	closed.then_some((least, comma, most))
}

/// Whether `\{` and an interval without a least count come next (see
/// [`opens_interval_without_least`]).
fn interval_without_least_follows(chars: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	rest.next() == Some('\\') && rest.next() == Some('{') && opens_interval_without_least(rest, true)
}

/// Where `\{` (`{` in an ERE) and an interval without a least count come next,
/// once a run of anchors is skipped (see [`skip_anchors`]), whether there was
/// a run: `Some(true)` for one, `Some(false)` for the interval right there,
/// `None` for no interval.
fn interval_without_least_after_anchors(
	chars: &std::iter::Peekable<std::str::Chars<'_>>,
	bre: bool,
) -> Option<bool> {
	let mut rest = chars.clone();
	let skipped = skip_run(&mut rest, bre);
	let follows = if bre {
		interval_without_least_follows(&rest)
	} else {
		rest.next() == Some('{') && opens_interval_without_least(rest, false)
	};
	follows.then_some(skipped)
}

/// Steps `chars` over the run of anchors that comes next (see
/// [`take_anchor`]). Returns whether there was one.
fn skip_run(chars: &mut std::iter::Peekable<std::str::Chars<'_>>, bre: bool) -> bool {
	let mut skipped = false;
	while take_anchor(chars, bre, Haystack::Lines).is_some() {
		skipped = true;
	}
	skipped
}

/// Steps `chars` over the BRE interval that starts there, from its `\{` to
/// its `\}`.
fn skip_bre_interval(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
	while let Some(c) = chars.next() {
		if c == '\\' && chars.next() == Some('}') {
			break;
		}
	}
}

/// Steps `chars` over the BRE operators that come next, each repeating the
/// ones before it: `*`, `\?`, `\+`, and an interval with its least count (see
/// [`opens_interval`]) or without one (see [`opens_interval_without_least`]).
/// Returns whether together they repeat what precedes them at least once,
/// `None` where no operator comes next.
fn bre_operators(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<bool> {
	let mut at_least_once = None;
	loop {
		let mut rest = chars.clone();
		let once = match rest.next() {
			Some('*') => false,
			Some('\\') => match rest.next() {
				Some('?') => false,
				Some('+') => true,
				Some('{') => {
					let least = if opens_interval(rest.clone(), true) {
						interval_counts(rest.clone(), true).and_then(|(least, ..)| least)
					} else if opens_interval_without_least(rest.clone(), true) {
						Some(0)
					} else {
						break;
					};
					skip_bre_interval(&mut rest);
					least.is_some_and(|least| least > 0)
				},
				_ => break,
			},
			_ => break,
		};
		*chars = rest;
		at_least_once = Some(at_least_once.unwrap_or(true) && once);
	}
	at_least_once
}

/// Whether GNU grep's two readings of `` \` `` or `\'` right after an atom,
/// with `chars` the text after it, cannot both match a line, where it
/// selects a line only if both do: the anchor followed by its operators as
/// text, and the anchor repeated. `anchored` says whether `^`, `` \` `` or
/// `\'` anchors earlier in the branch, after its last back-reference, and
/// `word` whether a word assertion does, which counts outside a UTF-8 locale
/// (see [`EscapeInterval::Both`]): the text reading then needs the operators'
/// text right there, and the anchor repeated what follows them. In grep's
/// list with a back-reference ([`EscapeInterval::BackReference`]) that is
/// so for any operator, and also in a run of anchors before an operator,
/// where the escape stays an anchor whatever the operator repeats, and
/// before operators that repeat the anchor at least once. Elsewhere
/// ([`EscapeInterval::Both`]) only an interval without a least count reads
/// as text: another operator keeps the escaped character. `at_line_start`
/// says that `` \` `` comes after the anchor GNU grep runs a pattern
/// between under `-x`, which in the list with a back-reference makes the
/// readings conflict unless the operators, read as text, can match the empty
/// text ([`operators_may_match_nothing`]).
fn readings_conflict(
	chars: &std::iter::Peekable<std::str::Chars<'_>>,
	escape_interval: EscapeInterval,
	anchored: bool,
	word: bool,
	at_line_start: bool,
) -> bool {
	match escape_interval {
		EscapeInterval::Both { words_anywhere, whole_line } => {
			let mut rest = chars.clone();
			let run = skip_run(&mut rest, true);
			if !interval_without_least_follows(&rest) {
				return false;
			}
			if !run {
				return anchored || whole_line || (word && !words_anywhere);
			}
			// An anchor between the escape and the interval is the one the
			// interval repeats, so the escape is an anchor before it: the
			// readings cannot both match a line where something must follow
			// the operators.
			bre_operators(&mut rest);
			whole_line || !ends_branch(&rest)
		},
		EscapeInterval::BackReference { words_anywhere, .. } => {
			let anchored = anchored || (word && !words_anywhere);
			// A `^` or `$` after the escape is text in a BRE, so it is none of
			// the anchors of the run: the operators that follow repeat it.
			let mut rest = chars.clone();
			let run = skip_run(&mut rest, true);
			bre_operators(&mut rest).is_some_and(|at_least_once| {
				let text_needs_chars = at_line_start && !operators_may_match_nothing(chars);
				run || anchored || at_least_once || text_needs_chars
			})
		},
		EscapeInterval::Repeated | EscapeInterval::Text => false,
	}
}

/// Whether the operators at `chars`, read as text after `` \` `` or `\'`
/// in grep's list with a back-reference, can match the empty text: the first
/// is the one character `*`, `\?` or `\+`, and an operator after it repeats
/// it no time (`*`, `\?`, an interval with a least count of 0). An interval
/// is the text `{,2}` or `{1}`, which an operator after it cannot repeat
/// away: so `x*\`*\{,2\}y` matches the line y under `-x` as GNU grep reads
/// it, and `x*\`*\+y` and `x*\`\{,2\}y` match none.
fn operators_may_match_nothing(chars: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	let one_character = match rest.next() {
		Some('*') => true,
		Some('\\') => matches!(rest.next(), Some('?' | '+')),
		_ => false,
	};
	one_character && bre_operators(&mut rest).is_some_and(|at_least_once| !at_least_once)
}

/// What the text reading of the `` \` `` that follows an atom at `escape`
/// (its backslash's index in `pattern`) takes up of the lines the anchor
/// reading matches. Under `-x`, in a pattern list with a back-reference, GNU
/// grep selects a line only where both match it: the anchor, with the
/// operators after it as text, which starts the line, so that what comes
/// before the escape must match the empty text; and the operators repeating
/// the anchor, which leaves the line to what comes before and after. So
/// `x*\`\{,2\}.*` selects the line {,2}y, `[{,2]*}*\`\{,2\}y` the line
/// {,2}y too, and `x*\`\{,2\}y`, `[{,2]*\`\{,2\}` and `x*\`\{,2\}[{,2}]y`
/// select none.
///
/// Each reading is written as the pattern it is, for the branch the escape
/// is in, with the groups around it cut to the alternative that holds it,
/// and the automata of the engine say whether some line the anchor reading
/// matches is one the text reading does not. Where the operators can be
/// several texts, `\{,2\}\{,2\}` the `{,2` and the `{,2}` and the `{,2}}`,
/// each is asked alone. The result is `None` in two ways. Where nothing
/// follows the escape to decide, or where its readings do not translate, the
/// escape keeps the head's reading. Where the searches give up (an automaton
/// does not build or is too large, the walk of pairs of states reaches
/// [`READING_PAIRS`] or a state its automaton quits at) or have spent their
/// `budget`, the pattern is read as S reads it (see [`legacy`]): a give-up
/// spends all of the budget, and a failed build and the preparation of each
/// escape are charged to it too.
fn escape_takes(
	pattern: &str,
	escape: usize,
	utf8: bool,
	budget: &mut ReadingBudget,
) -> Option<Takes> {
	if budget.is_spent() {
		return None;
	}
	// The preparation of each escape reads the whole pattern.
	budget.spend(pattern.len())?;
	let source: Vec<char> = pattern.chars().collect();
	let parts = escape_parts(&source, escape, utf8)?;
	let ere = |source: &str, reading: EscapeInterval| {
		let ere =
			translate(source, Backrefs::Unsupported, LoneBrace::Literal, Haystack::Text, reading, true)
				.ok()?;
		Some(if utf8 { ere } else { as_bytes(&ere) })
	};
	let text = ere(&format!("{}{}", parts.before.text, parts.after.text), EscapeInterval::Repeated)?;
	let anchors = parts
		.operators
		.iter()
		.map(|operators| {
			let anchor = format!(r"{}\`{}{}", parts.before.anchor, operators.source, parts.after.anchor);
			ere(&anchor, EscapeInterval::Text)
		})
		.collect::<Option<Vec<_>>>()?;
	let covered = automata_cover(&anchors, &text, utf8, budget)?;
	let taken = covered.iter().filter(|&&covered| covered).count();
	Some(if taken == covered.len() {
		Takes::Everything
	} else if taken == 0 {
		Takes::Nothing
	} else {
		Takes::Texts(
			parts
				.operators
				.into_iter()
				.zip(covered)
				.filter_map(|(operators, covered)| covered.then_some(operators.plain))
				.collect(),
		)
	})
}

/// What the text reading of an escape takes up of the lines the anchor
/// reading matches (see [`escape_takes`]).
#[derive(Debug, PartialEq, Eq)]
enum Takes {
	/// All of them, or it is not known.
	Everything,
	/// The lines of some of the texts the operators can be: these.
	Texts(Vec<String>),
	/// None of them.
	Nothing,
}

/// `texts` written as the alternatives they are, each character as itself.
fn push_texts(result: &mut String, texts: &[String]) {
	let escaped = |text: &str| {
		text.chars().fold(String::new(), |mut out, c| {
			if regex_syntax::is_meta_character(c) {
				out.push('\\');
			}
			out.push(c);
			out
		})
	};
	match texts {
		[text] => result.push_str(&escaped(text)),
		_ => {
			result.push_str("(?:");
			result.push_str(&texts.iter().map(|text| escaped(text)).collect::<Vec<_>>().join("|"));
			result.push(')');
		},
	}
}

/// `pattern` with each character that is not ASCII written as the bytes it
/// is, in a locale of bytes, `\xNN` each: `[é]` holds two there.
fn as_bytes(pattern: &str) -> String {
	use std::fmt::Write;

	let mut out = String::with_capacity(pattern.len());
	for c in pattern.chars() {
		if c.is_ascii() {
			out.push(c);
		} else {
			for byte in c.encode_utf8(&mut [0; 4]).bytes() {
				write!(out, r"\x{byte:02X}").expect("a string takes it");
			}
		}
	}
	out
}

/// The most bytes an automaton of [`automata_cover`] takes, and the most
/// pairs of states it searches; a search that reaches the cap gives up, and
/// spends the whole budget.
const READING_AUTOMATON_BYTES: usize = 4 << 20;
const READING_PAIRS: usize = 50_000;

/// The most transitions the searches for the escapes of one pattern spend
/// in all: the entries of the tables of the automata they build and the
/// steps of the product they walk, one for each byte of each pair of states.
const READING_TRANSITIONS: usize = 1 << 20;

/// The transitions the searches for the escapes of one pattern may still
/// spend (see [`READING_TRANSITIONS`]). A pattern whose searches spend all of
/// it is read as S reads it (see [`legacy`]).
struct ReadingBudget(usize);

impl ReadingBudget {
	fn new() -> Self {
		Self(READING_TRANSITIONS)
	}

	/// Spends `transitions`. Past the budget nothing more is spent, and no
	/// search that follows starts.
	fn spend(&mut self, transitions: usize) -> Option<()> {
		match self.0.checked_sub(transitions) {
			Some(left) => {
				self.0 = left;
				Some(())
			},
			None => {
				self.0 = 0;
				None
			},
		}
	}

	fn is_spent(&self) -> bool {
		self.0 == 0
	}
}

/// For each pattern of `anchors`, whether every line it matches, the whole
/// line, is one the pattern `text` matches, searching the automata at once.
/// An automaton that gives up at a byte that is not ASCII, as a Unicode
/// word boundary makes it, is searched again over the ASCII lines. `None`
/// past `budget`, and where a search gives up (see [`escape_takes`]).
fn automata_cover(
	anchors: &[String],
	text: &str,
	utf8: bool,
	budget: &mut ReadingBudget,
) -> Option<Vec<bool>> {
	automata_cover_within(anchors, text, utf8, budget, READING_PAIRS)
}

/// [`automata_cover`], where a search keeps at most `pairs` pairs of states.
fn automata_cover_within(
	anchors: &[String],
	text: &str,
	utf8: bool,
	budget: &mut ReadingBudget,
	pairs: usize,
) -> Option<Vec<bool>> {
	use std::collections::HashSet;

	use regex_automata::{
		Anchored,
		Input,
		MatchKind,
		dfa::{Automaton, StartKind, dense},
		nfa::thompson,
		util::syntax,
	};

	let build = |pattern: &str, budget: &mut ReadingBudget| {
		let automaton = dense::Builder::new()
			.configure(
				dense::Config::new()
					.match_kind(MatchKind::All)
					.start_kind(StartKind::Anchored)
					.unicode_word_boundary(true)
					.dfa_size_limit(Some(READING_AUTOMATON_BYTES))
					.determinize_size_limit(Some(READING_AUTOMATON_BYTES)),
			)
			.syntax(syntax::Config::new().unicode(utf8).utf8(false))
			.thompson(thompson::Config::new().utf8(false))
			.build(pattern);
		let Ok(automaton) = automaton else {
			// A build that fails has run to its size limit, which is the whole budget:
			// the escapes after it do not pay it again, and the pattern is read as S reads it.
			budget.spend(READING_AUTOMATON_BYTES / 4);
			return None;
		};
		// A transition takes four bytes of the table.
		budget.spend(automaton.memory_usage() / 4)?;
		Some(automaton)
	};
	let text = build(text, budget)?;
	let input = Input::new("").anchored(Anchored::Yes);
	anchors
		.iter()
		.map(|anchor| {
			let anchor = build(anchor, budget)?;
			let start =
				(anchor.start_state_forward(&input).ok()?, text.start_state_forward(&input).ok()?);
			let mut search = |highest: u8| {
				let mut seen = HashSet::from([start]);
				let mut pending = vec![start];
				while let Some((x, y)) = pending.pop() {
					if anchor.is_quit_state(x) || text.is_quit_state(y) {
						return None;
					}
					if anchor.is_dead_state(x) {
						continue;
					}
					if anchor.is_match_state(anchor.next_eoi_state(x))
						&& !text.is_match_state(text.next_eoi_state(y))
					{
						return Some(false);
					}
					budget.spend(usize::from(highest))?;
					for byte in (0..=highest).filter(|&byte| byte != b'\n') {
						let next = (anchor.next_state(x, byte), text.next_state(y, byte));
						if seen.insert(next) {
							pending.push(next);
						}
					}
					if seen.len() > pairs {
						return None;
					}
				}
				Some(true)
			};
			let covered = search(u8::MAX).or_else(|| search(0x7F));
			if covered.is_none() {
				// The walk gave up, at the cap of pairs of states or at a state its
				// automaton quits at: the pattern is read as S reads it, as for a
				// build that fails.
				budget.spend(READING_TRANSITIONS);
			}
			covered
		})
		.collect()
}

/// A part of a pattern written for both readings of an escape.
#[derive(Default)]
struct Readings {
	text: String,
	anchor: String,
}

impl Readings {
	fn push_str(&mut self, part: &str) {
		self.text.push_str(part);
		self.anchor.push_str(part);
	}

	/// `part` of the pattern. GNU grep's automaton, which reads the text
	/// reading, cannot follow a back-reference, and in a UTF-8 locale the
	/// class escapes and the bracket expressions the regex engine reads (see
	/// [`left_to_regex`]): it takes each as any text, and a word assertion
	/// there as the empty text. The regex engine reads the anchor reading as
	/// it is, a back-reference as any text.
	fn push_source(&mut self, part: &[char], utf8: bool) {
		let mut i = 0;
		while i < part.len() {
			match part[i] {
				'\\' => {
					match part.get(i + 1) {
						Some('1'..='9') => self.push_str(r"\(.*\)"),
						Some(&c @ ('w' | 'W' | 's' | 'S')) if utf8 => {
							self.text.push_str(r"\(.*\)");
							self.anchor.push('\\');
							self.anchor.push(c);
						},
						Some(&c @ ('b' | 'B' | '<' | '>')) if utf8 => {
							self.anchor.push('\\');
							self.anchor.push(c);
						},
						Some(&c) => {
							self.push_str("\\");
							self.text.push(c);
							self.anchor.push(c);
						},
						None => self.push_str("\\"),
					}
					i += 2;
				},
				'[' => match bracket_at(part, i) {
					Some(bracket) => {
						let end = i + 1 + bracket.body.chars().count();
						let source: String = part[i..end].iter().collect();
						self.anchor.push_str(&source);
						if left_to_regex(&bracket, utf8) {
							self.text.push_str(r"\(.*\)");
						} else {
							self.text.push_str(&source);
						}
						i = end;
					},
					None => {
						self.push_str("[");
						i += 1;
					},
				},
				c => {
					self.text.push(c);
					self.anchor.push(c);
					i += 1;
				},
			}
		}
	}
}

/// The parts of the pattern around the escape at `escape`, each written for
/// both readings, and the texts the operators after it can be. Each part is
/// of the branch the escape is in, the alternatives of the groups around it
/// left out. None where no operator follows the escape.
struct EscapeParts {
	before:    Readings,
	after:     Readings,
	operators: Vec<OperatorText>,
}

fn escape_parts(pattern: &[char], escape: usize, utf8: bool) -> Option<EscapeParts> {
	// The groups open at the escape, with where each opened and where its
	// alternative began, and where the branch began.
	let mut groups: Vec<(usize, usize)> = Vec::new();
	let mut start = 0;
	let mut i = 0;
	while i < escape {
		match pattern[i] {
			'\\' => {
				match pattern.get(i + 1) {
					Some('(') => groups.push((i, i + 2)),
					Some(')') => {
						groups.pop();
					},
					Some('|') => match groups.last_mut() {
						Some(group) => group.1 = i + 2,
						None => start = i + 2,
					},
					_ => {},
				}
				i += 2;
			},
			'[' => i = skip_bracket(pattern, i),
			_ => i += 1,
		}
	}
	if i != escape {
		return None;
	}
	let mut before = Readings::default();
	for &(open, alternative) in &groups {
		before.push_source(&pattern[start..open], utf8);
		before.push_str(r"\(");
		start = alternative;
	}
	before.push_source(&pattern[start..escape], utf8);

	let tail: String = pattern[escape + 2..].iter().collect();
	let mut rest = tail.chars().peekable();
	bre_operators(&mut rest);
	let operators_len = tail.chars().count() - rest.count();
	let operators = &pattern[escape + 2..escape + 2 + operators_len];
	let operators = match operator_texts(operators) {
		Some(texts) => texts,
		None => vec![OperatorText { plain: String::new(), source: operators_as_text(operators)? }],
	};

	// What follows the operators, up to the end of the branch, with the
	// groups around the escape closed where the branch leaves them.
	let mut after = Readings::default();
	let mut open = groups.len();
	let mut from = escape + 2 + operators_len;
	let mut end = pattern.len();
	let mut depth = 0u32;
	let mut i = from;
	while i < pattern.len() {
		match pattern[i] {
			'\\' => match pattern.get(i + 1) {
				Some('(') => {
					depth += 1;
					i += 2;
				},
				Some(')') if depth > 0 => {
					depth -= 1;
					i += 2;
				},
				Some(')') if open > 0 => {
					after.push_source(&pattern[from..i], utf8);
					after.push_str(r"\)");
					open -= 1;
					i += 2;
					from = i;
				},
				// The other alternatives of the group are no part of the branch.
				Some('|') if depth == 0 && open > 0 => {
					after.push_source(&pattern[from..i], utf8);
					after.push_str(r"\)");
					open -= 1;
					i = close_of_group(pattern, i + 2)? + 2;
					from = i;
				},
				Some(')' | '|') if depth == 0 => {
					end = i;
					break;
				},
				_ => i += 2,
			},
			'[' => i = skip_bracket(pattern, i),
			_ => i += 1,
		}
	}
	after.push_source(&pattern[from..end], utf8);
	Some(EscapeParts { before, after, operators })
}

/// A text the operators after an escape can be: its characters, where it is
/// one of finitely many, and the pattern that reads them as the characters
/// they are.
struct OperatorText {
	plain:  String,
	source: String,
}

/// The texts the operators at `operators` can be after `` \` `` when they are
/// finitely many: the first one as the characters it is, and the ones after it
/// repeating its last character as often as they say, so that `\{,2\}\{,2\}`
/// is `{,2` and `}` no time, once or twice. None where there are more than
/// can be told apart, or no end to them.
fn operator_texts(operators: &[char]) -> Option<Vec<OperatorText>> {
	const MOST: usize = 12;
	let (first, mut rest): (Vec<char>, &[char]) = match operators {
		['*', rest @ ..] => (vec!['*'], rest),
		['\\', op @ ('?' | '+'), rest @ ..] => (vec![*op], rest),
		['\\', '{', rest @ ..] => {
			let close = rest.windows(2).position(|pair| pair == ['\\', '}'])?;
			let mut first = vec!['{'];
			first.extend(rest[..close].iter().filter(|&&c| c != '\\'));
			first.push('}');
			(first, &rest[close + 2..])
		},
		_ => return None,
	};
	let (last, head) = first.split_last()?;
	// How many times the last character is written.
	let mut counts = vec![1usize];
	while !rest.is_empty() {
		let (least, most, tail) = match rest {
			['\\', '?', tail @ ..] => (0, 1, tail),
			['\\', '{', tail @ ..] => {
				let close = tail.windows(2).position(|pair| pair == ['\\', '}'])?;
				let inner: String = tail[..close].iter().collect();
				let (least, most) = match inner.split_once(',') {
					Some((least, most)) => {
						(if least.is_empty() { 0 } else { least.parse().ok()? }, most.parse().ok()?)
					},
					None => (inner.parse().ok()?, inner.parse().ok()?),
				};
				(least, most, &tail[close + 2..])
			},
			_ => return None,
		};
		let mut next = Vec::new();
		let mut sums = vec![0usize];
		for times in 0..=most {
			if times >= least {
				next.extend(&sums);
			}
			sums = sums.iter().flat_map(|sum| counts.iter().map(move |count| sum + count)).collect();
			sums.sort_unstable();
			sums.dedup();
			if sums.len() > MOST {
				return None;
			}
		}
		next.sort_unstable();
		next.dedup();
		if next.len() > MOST || next.last().is_some_and(|&count| count > MOST) {
			return None;
		}
		counts = next;
		rest = tail;
	}
	Some(
		counts
			.into_iter()
			.map(|count| {
				let plain: String = head.iter().copied().chain(std::iter::repeat_n(*last, count)).collect();
				let source = plain.chars().map(|c| format!("[{c}]")).collect();
				OperatorText { plain, source }
			})
			.collect(),
	)
}

/// The operators at `operators` as the text they are after `` \` ``: the
/// first one as the characters it is, in brackets so that it repeats
/// nothing, and the ones after it as written, repeating its last character.
fn operators_as_text(operators: &[char]) -> Option<String> {
	let (first, rest) = match operators {
		['*', rest @ ..] => ("[*]".to_owned(), rest),
		['\\', op @ ('?' | '+'), rest @ ..] => (format!("[{op}]"), rest),
		['\\', '{', rest @ ..] => {
			let close = rest.windows(2).position(|pair| pair == ['\\', '}'])?;
			let counts: String = rest[..close].iter().collect();
			(format!("[{{]{}[}}]", counts.replace(r"\,", ",")), &rest[close + 2..])
		},
		_ => return None,
	};
	Some(first + &rest.iter().collect::<String>())
}

/// The index after the bracket expression that opens at `at`, or after its
/// `[` where it does not close.
fn skip_bracket(pattern: &[char], at: usize) -> usize {
	bracket_at(pattern, at).map_or(at + 1, |bracket| at + 1 + bracket.body.chars().count())
}

/// The bracket expression that opens at `at`.
fn bracket_at(pattern: &[char], at: usize) -> Option<Bracket> {
	let tail: String = pattern[at + 1..].iter().collect();
	take_bracket_expression(&mut tail.chars().peekable(), false).ok()
}

/// Whether GNU grep's automaton cannot follow `bracket`, in a UTF-8 locale
/// (`utf8`) or not, and leaves it to the regex engine: an equivalence class
/// or a collating symbol, and in a UTF-8 locale a bracket expression that is
/// negated or holds a range or a class other than `[:digit:]`.
fn left_to_regex(bracket: &Bracket, utf8: bool) -> bool {
	let body = bracket.body.as_str();
	let other_class = body.split("[:").skip(1).any(|class| !class.starts_with("digit:]"));
	body.contains("[=")
		|| body.contains("[.")
		|| (utf8 && (body.starts_with('^') || bracket.range || other_class))
}

/// The index of the `\)` that closes the group whose body starts at `from`.
fn close_of_group(pattern: &[char], mut from: usize) -> Option<usize> {
	let mut depth = 0u32;
	while from < pattern.len() {
		match pattern[from] {
			'\\' => {
				match pattern.get(from + 1) {
					Some('(') => depth += 1,
					Some(')') if depth == 0 => return Some(from),
					Some(')') => depth -= 1,
					_ => {},
				}
				from += 2;
			},
			'[' => from = skip_bracket(pattern, from),
			_ => from += 1,
		}
	}
	None
}

/// What the engines read as matching nothing: a word edge that is none.
const NO_MATCH: &str = r"(?:\b\B)";

/// Whether glibc reads `\c` as `c` itself, as it reads `\d` as `d` and `\x`
/// as `x`, where the engines read a digit class and a hex escape. GNU's own
/// escapes (`\w`, `\s`, `\b` and their capitals) and back-references (`\1`
/// to `\9`) keep their meaning, and so does a backslash before punctuation,
/// which the engines read as glibc does.
fn is_ordinary_escape(c: char) -> bool {
	!c.is_ascii()
		|| (c.is_ascii_alphanumeric() && !matches!(c, 'w' | 'W' | 's' | 'S' | 'b' | 'B' | '1'..='9'))
}

/// A bracket expression's body, without the outer `[]`, and what GNU grep
/// refuses in it beyond what glibc refuses ([`check_brackets`]).
struct Bracket {
	body:             String,
	/// A list whose first and last members are `:`, with a member between
	/// that is not and no class, collating element or range: `[:alpha:]`,
	/// which GNU grep reads as a misspelled `[[:alpha:]]`.
	#[cfg_attr(not(feature = "util.grep"), allow(dead_code, reason = "only grep refuses it"))]
	misspelled_class: bool,
	/// A range whose ends run backwards once upper-cased, as glibc compares
	/// them under `-i`: `[Z-a]`, where `a` folds to `A`.
	#[cfg_attr(not(feature = "util.grep"), allow(dead_code, reason = "only grep refuses it"))]
	folds_backwards:  bool,
	/// A range whose end sorts before its start: `[z-a]`.
	#[cfg_attr(not(feature = "util.sed"), allow(dead_code, reason = "only sed refuses it"))]
	backwards:        bool,
	/// Whether it holds a range, such as `a-z`.
	range:            bool,
}

/// Consume a bracket expression, returning its body without the outer `[]`.
///
/// The opening `[` is already consumed. One with no closing `]` is
/// [`BreError::UnmatchedBracket`], and one with a collating symbol or
/// equivalence class that is not one byte [`BreError::InvalidCollation`],
/// as glibc refuses them; either advances nothing.
///
/// With `normalize`, the body is rewritten so the engine reads it the way
/// POSIX does: `\` has no special meaning inside a bracket expression, so it
/// is doubled to stay a literal, and a leading `]` is escaped rather than
/// closing the expression. Measured, `grep -c '[\(]'` selects lines holding a
/// backslash OR a parenthesis, and `grep -c '[]x]'` selects lines holding a
/// bracket or an `x`.
///
/// Without it the body is copied verbatim, which is what an already-extended
/// pattern needs: the caller is only locating the expression so it can skip
/// over it, and must not change how it matches.
fn take_bracket_expression(
	chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
	normalize: bool,
) -> Result<Bracket, BreError> {
	let mut probe = chars.clone();
	let mut body = String::new();

	// A leading `^` negates, and a `]` immediately after that is the literal
	// `]` rather than the terminator.
	if let Some(caret) = probe.next_if_eq(&'^') {
		body.push(caret);
	}
	let leading_close = probe.next_if_eq(&']').is_some();
	if leading_close {
		body.push_str(if normalize { r"\]" } else { "]" });
	}

	// For `misspelled_class`: whether the first member is `:`, whether the
	// last one so far is, whether one is not, and whether a class, collating
	// element or range has been read.
	let colon_first = !leading_close && probe.peek() == Some(&':');
	let (mut colon_last, mut other, mut structured) = (false, false, false);
	let (mut folds_backwards, mut backwards, mut range) = (false, false, false);
	// The character the last member stands for, where it may start a range,
	// and the start of a range whose `-` has been read.
	let mut endpoint = leading_close.then_some(']');
	let mut range_start = None;
	while let Some(c) = probe.next() {
		// The character this member stands for, where it may end a range.
		let member = match c {
			']' => {
				*chars = probe;
				body.push(c);
				let misspelled_class = colon_first && colon_last && other && !structured;
				return Ok(Bracket { body, misspelled_class, folds_backwards, backwards, range });
			},
			'-' if range_start.is_none()
				&& endpoint.is_some()
				&& probe.peek().is_some_and(|&next| next != ']') =>
			{
				range_start = endpoint;
				body.push(c);
				structured = true;
				range = true;
				continue;
			},
			// `\` is an ordinary character here; keep it one.
			'\\' => {
				body.push_str(if normalize { r"\\" } else { "\\" });
				Some(c)
			},
			// `[:alpha:]`, `[.x.]` and `[=x=]` carry their own terminators, so
			// the `]` that closes them does not close the bracket expression.
			'[' if matches!(probe.peek(), Some(':' | '.' | '=')) => {
				let kind = probe.next().ok_or(BreError::UnmatchedBracket)?;
				body.push('[');
				body.push(kind);
				let element_start = body.len();
				let mut previous = None;
				loop {
					let next = probe.next().ok_or(BreError::UnmatchedBracket)?;
					body.push(next);
					if previous == Some(kind) && next == ']' {
						break;
					}
					previous = Some(next);
				}
				structured = true;
				if kind == ':' {
					None
				} else {
					// glibc's C and C.UTF-8 locales collate byte by byte, so a
					// collating symbol or equivalence class is one byte:
					// `[[.é.]]` is "Invalid collation character" there.
					let mut element = body[element_start..body.len() - 2].chars();
					match (element.next(), element.next()) {
						(Some(symbol), None) if symbol.is_ascii() => (kind == '.').then_some(symbol),
						_ => return Err(BreError::InvalidCollation),
					}
				}
			},
			_ => {
				body.push(c);
				Some(c)
			},
		};
		colon_last = c == ':';
		other |= c != ':';
		if let Some(start) = range_start.take() {
			folds_backwards |= member.is_some_and(|end| simple_upper(start) > simple_upper(end));
			backwards |= member.is_some_and(|end| start > end);
			endpoint = None;
		} else {
			endpoint = member;
		}
	}
	Err(BreError::UnmatchedBracket)
}

/// `c`'s upper case where Unicode's upper-case mapping of `c` is one
/// character, else `c` itself.
fn simple_upper(c: char) -> char {
	let mut upper = c.to_uppercase();
	match (upper.next(), upper.next()) {
		(Some(upper), None) => upper,
		_ => c,
	}
}

/// Refuses what GNU grep refuses in a bracket expression of `pattern`, a BRE
/// or an ERE: what the translation refuses, and a class name without its
/// outer brackets (`[:alpha:]`, "character class syntax is [[:space:]], not
/// [:space:]"), which GNU grep checks, and under `-i` (`ignore_case`) a
/// range whose ends run backwards once upper-cased (`[Z-a]`, "Invalid range
/// end"). `nl` compiles with glibc's regex alone, which takes `[:alpha:]` as
/// a list, so the translation does not refuse it.
#[cfg(feature = "util.grep")]
pub(crate) fn check_brackets(pattern: &str, ignore_case: bool) -> Result<(), BreError> {
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		match c {
			'\\' => {
				chars.next();
			},
			'[' => {
				let bracket = take_bracket_expression(&mut chars, false)?;
				if bracket.misspelled_class {
					return Err(BreError::MisspelledClass);
				}
				if ignore_case && bracket.folds_backwards {
					return Err(BreError::InvalidRangeEnd);
				}
			},
			_ => {},
		}
	}
	Ok(())
}

/// How GNU grep reads an operator after `` \` `` or `\'` in a pattern of
/// `patterns`, BREs or EREs (see [`EscapeInterval`]), in a UTF-8 locale
/// (`utf8`) or not, under `-w` (`word`) or not and under `-x` (`whole_line`)
/// or not. Measured on GNU grep 3.11
/// as uid 1000: where a pattern of the list holds a back-reference, every
/// operator after either escape reads as [`EscapeInterval::BackReference`]
/// says. Elsewhere an interval without a least count right after an atom
/// repeats the anchor, but where a pattern holds an equivalence class or a
/// collating symbol, and in C.UTF-8 also under `-w` and where a pattern
/// holds `\<`, `\>`, `\b`, `\B`, `\w`, `\W`, `\s`, `\S`, or a bracket
/// expression that is negated or holds a range or a class other than
/// `[:digit:]`: there it selects only the lines the interval read as text
/// matches too ([`EscapeInterval::Both`]). So in C.UTF-8
/// `grep -c 'x\`\{,2\}y\|[^q]q'` counts no line `xy`, and with
/// `[[:digit:]]`, `[q]`, `.`, `-i` or `-x` in its place it counts one.
#[cfg(feature = "util.grep")]
pub(crate) fn grep_escape_interval(
	patterns: &[String],
	utf8: bool,
	word: bool,
	whole_line: bool,
) -> EscapeInterval {
	let (mut back_reference, mut text) = (false, utf8 && word);
	for pattern in patterns {
		let mut chars = pattern.chars().peekable();
		while let Some(c) = chars.next() {
			match c {
				'\\' => match chars.next() {
					Some('1'..='9') => back_reference = true,
					Some('<' | '>' | 'b' | 'B' | 'w' | 'W' | 's' | 'S') if utf8 => text = true,
					_ => {},
				},
				'[' => {
					let Ok(bracket) = take_bracket_expression(&mut chars, false) else {
						continue;
					};
					text |= left_to_regex(&bracket, utf8);
				},
				_ => {},
			}
		}
	}
	if back_reference {
		EscapeInterval::BackReference { words_anywhere: utf8, whole_line }
	} else if text {
		EscapeInterval::Both { words_anywhere: utf8, whole_line }
	} else {
		EscapeInterval::Repeated
	}
}

/// Rewrites `pattern`, in the `regex` crate's syntax (a translation of this
/// module, an ERE, or an escaped `-F` string), so that the engines' folding
/// of case (`grep -i`, sed's `I`) reads it as glibc's does in a UTF-8 locale,
/// where `fold` says the pattern folds case in one. There a range holds the
/// characters whose upper case is in the range of its ends' upper case (see
/// [`upper_range_holds`]): `[a-Z]` runs from `A` to `Z`, `[A-z]` holds no
/// `_`, and `[u-~]` holds `_` and not `a`. The upper case of `ı` is `I`
/// there, so `ı` is a case of `I` and `i`, which Unicode's simple case
/// folding keeps apart: a list that holds one of them, as a member, in a
/// range or in a class, holds all three. A pattern with a bracket expression
/// this reading does not follow (one no `]` closes, or one holding a nested
/// set, a collating element, a set operation or an escape such as `\d`) is
/// left as it is.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) fn case_as_glibc(
	pattern: std::borrow::Cow<'_, str>,
	fold: bool,
) -> std::borrow::Cow<'_, str> {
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
				if push_bracket_as_glibc(&mut written, &mut chars, Ranges::Utf8).is_none() {
					return pattern;
				}
			},
			'I' | 'i' | DOTLESS_I => {
				written.push('[');
				written.push_str(CASES_OF_I);
				written.push(']');
			},
			_ => written.push(c),
		}
	}
	std::borrow::Cow::Owned(written)
}

/// Rewrites `pattern`, in the `regex` crate's syntax (a BRE as this module
/// writes it, or an ERE), so that the engine's folding of case under sed's
/// `I` reads its brackets as GNU sed does in a byte locale. There GNU sed
/// reads a range of ASCII ends two ways: with its ends in upper case (see
/// [`upper_range_holds`]) it finds where each match starts and ends, but only
/// in a pattern space where the pattern also matches with its ranges as
/// written (measured: `s/[a-\u]/X/I` leaves `a`, which `[A-\u]` holds and
/// `[a-\u]` as written does not, and makes `au` `Xu` and `ua` with `g` `XX`;
/// `s/[^1-z]/X/I` makes `_!` `X!`, and `s/[^u-~]/X/I` makes `au` `Xu`; the
/// address `/[1-z]/I` selects no line `_`). Returns the pattern with the
/// ends in upper case, and where a range holds other characters as written,
/// the pattern with the ranges as written: the gate that must match first.
/// In the gate a back-reference matches any text (measured:
/// `s/\([a-\u]\)\1b/X/I` makes `uxbaab` `uxbX` and leaves `aa`). As written,
/// a range whose ends run backwards holds nothing, so a list of only such
/// ranges matches nothing, or negated any character. A range whose ends run
/// backwards in upper case is written so, and refused, as `[Z-a]` is. A
/// pattern with a bracket expression this reading does not follow is left
/// as it is (see [`case_as_glibc`]).
#[cfg(feature = "util.sed")]
pub(crate) fn case_as_glibc_bytes(
	pattern: std::borrow::Cow<'_, str>,
) -> (std::borrow::Cow<'_, str>, Option<String>) {
	if !pattern.contains('[') {
		return (pattern, None);
	}
	let Some((upper, differs)) = ranges_as_glibc_bytes(&pattern, Ranges::Upper) else {
		return (pattern, None);
	};
	if !differs {
		return (std::borrow::Cow::Owned(upper), None);
	}
	match ranges_as_glibc_bytes(&pattern, Ranges::AsWritten) {
		Some((gate, _)) => (std::borrow::Cow::Owned(upper), Some(gate)),
		None => (pattern, None),
	}
}

/// `pattern` with the ranges of its bracket expressions written as `ranges`
/// says for [`case_as_glibc_bytes`], and as written each back-reference as
/// any text, and with [`Ranges::Upper`] whether a range of ASCII ends holds
/// other characters as written than with its ends in upper case; `None`
/// where that reading does not follow a bracket expression.
#[cfg(feature = "util.sed")]
fn ranges_as_glibc_bytes(pattern: &str, ranges: Ranges) -> Option<(String, bool)> {
	let mut written = String::with_capacity(pattern.len() + 8);
	let mut differs = false;
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		match c {
			'\\' => match chars.next() {
				Some('1'..='9') if ranges == Ranges::AsWritten => written.push_str("(?s:.*)"),
				next => {
					written.push(c);
					written.extend(next);
				},
			},
			'[' => differs |= push_bracket_as_glibc(&mut written, &mut chars, ranges)?,
			_ => written.push(c),
		}
	}
	Some((written, differs))
}

/// `ı`, whose upper case in a glibc UTF-8 locale is `I`.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const DOTLESS_I: char = '\u{131}';

/// The letters glibc matches with any one of them under `-i`.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const CASES_OF_I: &str = "Ii\u{131}";

/// How [`push_bracket_as_glibc`] writes a range.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
#[cfg_attr(not(feature = "util.sed"), allow(dead_code, reason = "only sed reads a byte locale's ranges"))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Ranges {
	/// With its ends in upper case (see [`upper_range_holds`]), and a list
	/// that holds a case of `I` holding them all, as [`case_as_glibc`] reads
	/// it.
	Utf8,
	/// With its ends in upper case, as [`case_as_glibc_bytes`] finds matches.
	Upper,
	/// As written, as [`case_as_glibc_bytes`]'s gate reads it.
	AsWritten,
}

/// Appends the rest of a bracket expression whose `[` `chars` has passed,
/// its ranges written as `ranges` says. Returns, with [`Ranges::Upper`],
/// whether a range of ASCII ends in it holds other characters as written
/// than with its ends in upper case, or `None` where that reading does not
/// follow it.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn push_bracket_as_glibc(
	written: &mut String,
	chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
	ranges: Ranges,
) -> Option<bool> {
	let start = written.len();
	written.push('[');
	let negated = chars.next_if_eq(&'^').is_some();
	if negated {
		written.push('^');
	}
	let body = written.len();
	// Whether the list holds one of `CASES_OF_I`, which then needs them all
	// in a UTF-8 locale.
	let mut holds_i = false;
	let mut differs = false;
	// A `]` first in the list is a member, as the `regex` crate reads it.
	let mut first = true;
	loop {
		let c = chars.next()?;
		if c == ']' && !first {
			if holds_i && ranges == Ranges::Utf8 {
				written.push_str(CASES_OF_I);
			}
			// As written, a list of ranges that hold nothing matches nothing,
			// and negated any character.
			if written.len() == body {
				if !negated {
					written.truncate(start);
					written.push_str(NO_MATCH);
					return Some(differs);
				}
				written.push_str(r"\P{Any}");
			}
			written.push(c);
			return Some(differs);
		}
		first = false;
		if c == '[' {
			// A class name, `[:alpha:]`.
			chars.next_if_eq(&':')?;
			let start = written.len();
			written.push_str("[:");
			loop {
				let c = chars.next()?;
				written.push(c);
				if c == ':' && chars.next_if_eq(&']').is_some() {
					written.push(']');
					break;
				}
			}
			holds_i |= matches!(
				&written[start..],
				"[:alnum:]" | "[:alpha:]" | "[:graph:]" | "[:lower:]" | "[:print:]" | "[:upper:]"
			);
			continue;
		}
		// `&&`, `--` and `~~` are the `regex` crate's set operations.
		if matches!(c, '&' | '-' | '~') && chars.peek() == Some(&c) {
			return None;
		}
		let low = class_member(c, chars)?;
		let mut ahead = chars.clone();
		if ahead.next() != Some('-') || matches!(ahead.peek(), None | Some(']')) {
			holds_i |= CASES_OF_I.contains(low.0);
			push_class_member(written, low);
			continue;
		}
		chars.next();
		let high = chars.next()?;
		let high = class_member(high, chars)?;
		// A range with an end that is not ASCII stays as written: C.UTF-8
		// refuses such an end that is a character, and a byte outside UTF-8
		// does not fold the other end.
		let ascii = low.0.is_ascii() && high.0.is_ascii();
		let (upper_low, upper_high) = if ascii {
			((low.0.to_ascii_uppercase(), low.1), (high.0.to_ascii_uppercase(), high.1))
		} else {
			(low, high)
		};
		if ascii && upper_low.0 <= upper_high.0 {
			differs |= ranges == Ranges::Upper && holds_otherwise_as_written(low.0, high.0);
			holds_i |= (upper_low.0..=upper_high.0).contains(&'I');
			if ranges != Ranges::AsWritten {
				push_upper_range(written, low.0, high.0);
			} else if low.0 <= high.0 {
				push_class_range(written, low.0, high.0);
			}
			continue;
		}
		holds_i |= (upper_low.0..=upper_high.0).contains(&'I');
		push_class_member(written, upper_low);
		written.push('-');
		push_class_member(written, upper_high);
	}
}

/// Whether the range `from`-`to`, of ASCII ends in order once upper-cased,
/// holds other characters as written than with its ends in upper case (see
/// [`upper_range_holds`]). As written a letter of either case counts as the
/// letter, and ends that run backwards hold nothing.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn holds_otherwise_as_written(from: char, to: char) -> bool {
	let holds = |c: char| {
		let range = from..=to;
		range.contains(&c)
			|| range.contains(&c.to_ascii_uppercase())
			|| range.contains(&c.to_ascii_lowercase())
	};
	('\0'..='\x7f').any(|c| holds(c) != upper_range_holds(c, from, to))
}

/// Whether glibc's reading of the range `from`-`to` with its ends in upper
/// case holds the ASCII `c`: whether the upper case of `c` is in the range
/// of the ends' upper case (measured: under `I` `[u-~]` holds `_` and `Z`,
/// and not `a`, whose upper case is outside `U` to `~`).
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn upper_range_holds(c: char, from: char, to: char) -> bool {
	(from.to_ascii_uppercase()..=to.to_ascii_uppercase()).contains(&c.to_ascii_uppercase())
}

/// Appends the range `from`-`to`, of ASCII ends in order once upper-cased,
/// as glibc reads it with its ends in upper case: the runs of the characters
/// [`upper_range_holds`] holds, which hold both cases of each letter in
/// them, so that the engine's folding of case adds none.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn push_upper_range(written: &mut String, from: char, to: char) {
	let mut run: Option<(char, char)> = None;
	for c in '\0'..='\x7f' {
		if upper_range_holds(c, from, to) {
			run = Some(run.map_or((c, c), |(low, _)| (low, c)));
		} else if let Some((low, high)) = run.take() {
			push_class_range(written, low, high);
		}
	}
	if let Some((low, high)) = run {
		push_class_range(written, low, high);
	}
}

/// Appends the ASCII range `low`-`high` to a list in the `regex` crate's
/// syntax, one character where they are the same.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn push_class_range(written: &mut String, low: char, high: char) {
	push_class_char(written, low);
	if high != low {
		written.push('-');
		push_class_char(written, high);
	}
}

/// Appends the ASCII `c` to a list in the `regex` crate's syntax: escaped
/// where it is one of that syntax's meta characters, as it refuses an
/// escaped `<` or `>`, and as its `\x` escape where it is a control.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn push_class_char(written: &mut String, c: char) {
	if c.is_ascii_control() {
		let _ = write!(written, r"\x{:02X}", u32::from(c));
	} else {
		if regex_syntax::is_meta_character(c) {
			written.push('\\');
		}
		written.push(c);
	}
}

/// What `c`, read in a bracket expression in the `regex` crate's syntax,
/// stands for: the character, and whether a `\` escaped it; `None` for a
/// nested set or an escape such as `\d`.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn class_member(
	c: char,
	chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
) -> Option<(char, bool)> {
	match c {
		'[' => None,
		'\\' => chars.next().filter(|escaped| !escaped.is_ascii_alphanumeric()).map(|c| (c, true)),
		_ => Some((c, false)),
	}
}

/// Appends a member [`class_member`] read, escaped as it was.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn push_class_member(written: &mut String, (c, escaped): (char, bool)) {
	if escaped {
		written.push('\\');
	}
	written.push(c);
}

/// The letter classes of `pattern`, in the `regex` crate's syntax (a
/// translation of this module, or an ERE), written as glibc defines them in
/// a UTF-8 locale, where the `regex` crate reads them as ASCII: `[:alpha:]`
/// holds every letter and every digit that is not ASCII, `[:alnum:]` every
/// letter and digit, `[:lower:]` and `[:upper:]` the title-case letters too,
/// and with case ignored (`ignore_case`) `[:lower:]` and `[:upper:]` are
/// `[:alpha:]`, so `中` is a case of `[[:lower:]]`. A class name is one only
/// inside a bracket expression; the `regex` crate nests them, and reads a `]`
/// first in one, after any `^`, as a member.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) fn utf8_letter_classes(
	pattern: std::borrow::Cow<'_, str>,
	ignore_case: bool,
) -> std::borrow::Cow<'_, str> {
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
	// How many bracket expressions are open.
	let mut depth = 0usize;
	let mut rest = &*pattern;
	while let Some(c) = rest.chars().next() {
		let mut taken = c.len_utf8();
		if c == '\\' {
			taken += rest[1..].chars().next().map_or(0, char::len_utf8);
		} else if depth > 0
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
			depth += 1;
			taken += usize::from(rest[taken..].starts_with('^'));
			taken += usize::from(rest[taken..].starts_with(']'));
		} else if c == ']' && depth > 0 {
			depth -= 1;
		}
		written.push_str(&rest[..taken]);
		rest = &rest[taken..];
	}
	std::borrow::Cow::Owned(written)
}

/// What precedes a repetition operator in an ERE.
#[cfg(feature = "util.grep")]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Operand {
	/// Nothing: the start of a branch.
	None,
	/// An anchor: `^`, `$` or a word assertion.
	Anchor,
	/// Anything else.
	Atom,
}

/// Read an ERE's repetition operators and intervals as GNU grep reads them,
/// for the `regex` crate, which refuses or reads otherwise what GNU takes:
///
/// - An operator with nothing to repeat is skipped (`*x` is `x`), and a `)`
///   right after one is text, so `(*)` holds an unclosed group.
/// - After an anchor an operator repeats it, as GNU grep reads `a$*` and
///   `^{2}` when it decides which lines match.
/// - After an atom a `{` that glibc refuses as an interval is refused
///   (`a{1,2,3}`, `a{2,1}`), and one a digit follows goes to the engine as
///   written, up to its `}`, which reads its counts or refuses them. Any other
///   `{` that makes no interval is text (`a{`, `{a}`, `a{,2}`, `a{}`,
///   `a{1\0}`, `^{1,2,3}`).
/// - At the start of a branch glibc skips a `{` that opens an interval and
///   reads the rest as text, which GNU prints for `-o`: `{1}y` is `1}y`.
/// - Where glibc parses no interval, GNU grep still reads one and refuses a
///   count above 32767.
/// - A backslash before an ordinary character is that character, and `` \` ``
///   and `\'` are `^` and `$`, as in a BRE, unless a repetition operator or
///   an interval follows them or the run of anchors they are in: then each
///   stays the escaped character (see [`repetition_follows`] and
///   [`opens_interval`]). `{,n}` or `{,}` after either is the anchor repeated
///   where GNU grep reads that alone ([`EscapeInterval::Repeated`]), after an
///   atom, an anchor or nothing, and matches nothing where it checks the text
///   reading too ([`EscapeInterval::Both`]); in grep's list with a
///   back-reference, `*`, `+` and `?` after either leave the anchor alone and
///   an interval there matches nothing (see
///   [`EscapeInterval::BackReference`]). No operator after what matches
///   nothing makes it match the empty string.
///
/// A bracket expression is copied as it is.
#[cfg(feature = "util.grep")]
pub(crate) fn ere_to_rust(
	pattern: &str,
	escape_interval: EscapeInterval,
) -> Result<std::borrow::Cow<'_, str>, BreError> {
	let mut result = String::with_capacity(pattern.len());
	let mut chars = pattern.chars().peekable();
	let mut operand = Operand::None;
	// Whether the last token was an operator skipped for having nothing to
	// repeat.
	let mut skipped = false;
	while let Some(c) = chars.next() {
		let after_skip = std::mem::replace(&mut skipped, false);
		match c {
			'\\' => match chars.next() {
				// The anchor repeated (see `bre_to_ere`), after an atom, an anchor
				// or nothing, as GNU grep reads an ERE.
				Some(next @ ('`' | '\''))
					if escape_interval == EscapeInterval::Repeated
						&& interval_without_least_after_anchors(&chars, false).is_some() =>
				{
					// The interval repeats the last anchor of the run the escape
					// begins, which is optional then: `x*\B\`{,2}y` reads
					// `x*\B^?y`, and `x*\`\B{,2}y` reads `x*^(?:\B)?y`.
					let mut last = if next == '`' { "^" } else { "$" };
					while let Some(anchor) = take_anchor(&mut chars, false, Haystack::Lines) {
						result.push_str(last);
						last = anchor;
					}
					push_optional(&mut result, last);
					skip_ere_operators(&mut chars);
					operand = Operand::Atom;
				},
				// Where GNU grep checks the text reading, `{,n}` or `{,}` after
				// either, or after anchors that follow it, matches nothing (see
				// `EscapeInterval::Both`).
				Some(next @ ('`' | '\''))
					if matches!(escape_interval, EscapeInterval::Text | EscapeInterval::Both { .. })
						&& interval_without_least_after_anchors(&chars, false).is_some() =>
				{
					result.push(if next == '`' { '^' } else { '$' });
					result.push_str(NO_MATCH);
					skip_run(&mut chars, false);
					skip_ere_operators(&mut chars);
					operand = Operand::Atom;
				},
				// In grep's list with a back-reference `*`, `+` and `?` leave the
				// anchor alone and an interval matches nothing (see
				// `EscapeInterval::BackReference`).
				Some(next @ ('`' | '\''))
					if matches!(escape_interval, EscapeInterval::BackReference { .. }) =>
				{
					result.push(if next == '`' { '^' } else { '$' });
					operand = Operand::Anchor;
					if chars.next_if(|&c| matches!(c, '*' | '+' | '?')).is_none()
						&& chars.peek() == Some(&'{')
						&& {
							let mut rest = chars.clone();
							rest.next();
							interval_counts(rest, false).is_some()
						} {
						result.push_str(NO_MATCH);
						operand = Operand::Atom;
						skip_ere_operators(&mut chars);
					}
				},
				Some(next @ ('`' | '\''))
					if {
						let mut rest = chars.clone();
						skip_anchors(&mut rest);
						match rest.next() {
							Some('*' | '+' | '?') => true,
							Some('{') => opens_interval(rest, false),
							_ => false,
						}
					} =>
				{
					result.push(c);
					result.push(next);
					operand = Operand::Atom;
				},
				Some('`') => {
					result.push('^');
					operand = Operand::Anchor;
				},
				Some('\'') => {
					result.push('$');
					operand = Operand::Anchor;
				},
				Some(next) if is_ordinary_escape(next) => {
					result.push(next);
					operand = Operand::Atom;
				},
				next => {
					result.push(c);
					result.extend(next);
					operand = if matches!(next, Some('b' | 'B' | '<' | '>')) {
						Operand::Anchor
					} else {
						Operand::Atom
					};
				},
			},
			'[' => {
				let bracket = take_bracket_expression(&mut chars, false)?;
				result.push('[');
				result.push_str(&bracket.body);
				operand = Operand::Atom;
			},
			'{' => {
				let mut interval = chars.clone();
				match (operand, Interval::parse(&mut interval)) {
					(Operand::Atom, Interval::Invalid) => return Err(BreError::InvalidInterval),
					// An escaped digit in a count, as in `a{1\0}`, makes the brace
					// text, as GNU reads it.
					(Operand::Atom, _)
						if chars.peek().is_some_and(char::is_ascii_digit)
							&& !escaped_digit_in_interval(&chars) =>
					{
						result.push('{');
						while let Some(c) = chars.next() {
							result.push(c);
							match c {
								'\\' => result.extend(chars.next()),
								'}' => break,
								_ => {},
							}
						}
					},
					// Where glibc parses no interval, GNU grep still reads one
					// and refuses a most above 32767.
					(_, Interval::Counts(_, Some(most))) if most > RE_DUP_MAX => {
						return Err(BreError::TooBig);
					},
					(Operand::Anchor, Interval::Counts(least, most)) => {
						push_counts(&mut result, least, most);
						chars = interval;
					},
					(Operand::None, Interval::Counts(..)) => skipped = true,
					_ => {
						result.push_str(r"\{");
						operand = Operand::Atom;
					},
				}
			},
			'*' | '+' | '?' => {
				if operand == Operand::None {
					skipped = true;
				} else {
					result.push(c);
				}
			},
			'(' => {
				result.push(c);
				operand = Operand::None;
			},
			')' => {
				if after_skip {
					result.push_str(r"\)");
				} else {
					result.push(c);
				}
				operand = Operand::Atom;
			},
			'|' => {
				result.push(c);
				operand = Operand::None;
			},
			'^' | '$' => {
				result.push(c);
				operand = Operand::Anchor;
			},
			_ => {
				result.push(c);
				operand = Operand::Atom;
			},
		}
	}

	Ok(if result == pattern {
		std::borrow::Cow::Borrowed(pattern)
	} else {
		std::borrow::Cow::Owned(result)
	})
}

/// Whether an escaped digit comes before the `}` of the ERE interval after
/// its `{`, as in `a{1\0}`.
#[cfg(feature = "util.grep")]
fn escaped_digit_in_interval(chars: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	while let Some(c) = rest.next() {
		match c {
			'}' => return false,
			'\\' => {
				if rest.next().is_some_and(|escaped| escaped.is_ascii_digit()) {
					return true;
				}
			},
			_ => {},
		}
	}
	false
}

/// Steps `chars` over the ERE operators that come next: `*`, `+`, `?` and a
/// `{` with counts or none up to its `}` (see [`interval_counts`]).
#[cfg(feature = "util.grep")]
fn skip_ere_operators(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
	loop {
		match chars.peek().copied() {
			Some('*' | '+' | '?') => {
				chars.next();
			},
			Some('{')
				if {
					let mut rest = chars.clone();
					rest.next();
					interval_counts(rest, false).is_some()
				} =>
			{
				for c in chars.by_ref() {
					if c == '}' {
						break;
					}
				}
			},
			_ => break,
		}
	}
}

/// Refuses a range of a bracket expression of `pattern`, a BRE or an ERE,
/// whose end sorts before its start (`[z-a]`, "Invalid range end"), as
/// glibc, which GNU sed compiles with, refuses it where the case matters. A
/// bracket expression glibc refuses otherwise is left to the translation.
#[cfg(feature = "util.sed")]
pub(crate) fn check_ranges(pattern: &str) -> Result<(), BreError> {
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		match c {
			'\\' => {
				chars.next();
			},
			'[' => {
				if let Ok(bracket) = take_bracket_expression(&mut chars, false)
					&& bracket.backwards
				{
					return Err(BreError::InvalidRangeEnd);
				}
			},
			_ => {},
		}
	}
	Ok(())
}

/// Refuses an ERE `pattern` whose groups do not pair, as GNU sed does: a `)`
/// with no `(` open before it ("Unmatched ) or \)"), or a `(` left open
/// ("Unmatched ( or \("). A parenthesis in a bracket expression or after a
/// backslash is text; a bracket expression with no closing `]` is left to
/// the engine.
#[cfg(feature = "util.sed")]
pub(crate) fn check_ere_groups(pattern: &str) -> Result<(), BreError> {
	let mut depth = 0usize;
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		match c {
			'\\' => {
				chars.next();
			},
			'[' => {
				if take_bracket_expression(&mut chars, false).is_err() {
					return Ok(());
				}
			},
			'(' => depth += 1,
			')' => depth = depth.checked_sub(1).ok_or(BreError::UnmatchedCloseGroup)?,
			_ => {},
		}
	}
	if depth == 0 { Ok(()) } else { Err(BreError::UnmatchedOpenGroup) }
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The BRE as GNU sed reads it, where a `\{` with nothing to repeat is an
	/// error.
	fn ere(pattern: &str) -> String {
		bre_to_ere(pattern, Backrefs::Supported, LoneBrace::Invalid, Haystack::Text, EscapeInterval::Text)
			.expect("translatable")
	}

	fn ere_err(pattern: &str) -> Option<BreError> {
		bre_to_ere(pattern, Backrefs::Supported, LoneBrace::Invalid, Haystack::Text, EscapeInterval::Text)
			.err()
	}

	/// A search that reaches the cap of pairs of states gives up and spends the
	/// whole budget, as a build that fails does, so that the pattern is read as
	/// S reads it. None of 1,328 searches (664 patterns, in both locales)
	/// reached the real cap, 50,000 pairs, inside the budget: each pair costs
	/// 255 transitions, and the most pairs one search kept was 6,515. So the
	/// search is given a cap of two pairs here.
	#[test]
	fn a_search_that_reaches_the_cap_of_pairs_spends_the_budget() {
		let anchors = [r"\{,2\}[a-y]*a[a-y]{4}z".to_owned()];
		let text = r"[{,2}a-y]*a[a-y]{4}z";
		let mut budget = ReadingBudget::new();
		assert_eq!(automata_cover_within(&anchors, text, false, &mut budget, 2), None);
		assert!(budget.is_spent());
		// Under the real cap the same search decides, and the budget keeps
		// what is left.
		let mut budget = ReadingBudget::new();
		assert_eq!(
			automata_cover_within(&anchors, text, false, &mut budget, READING_PAIRS),
			Some(vec![true])
		);
		assert!(!budget.is_spent());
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
		// A bare `}` is text in a BRE, so it closes no interval.
		assert_eq!(ere(r"a\{1}"), r"a{1\}");
		assert_eq!(ere(r"a\{1}b\}"), r"a{1\}b}");
		// An escaped comma is the comma between the counts, as glibc reads it.
		assert_eq!(ere(r"a\{1\,2\}"), "a{1,2}");
		// With no `\}`, the rest of the pattern reads as it does anywhere else.
		assert_eq!(ere(r"x\{1\|y"), "x{1|y");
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
	fn test_character_classes_unchanged() {
		assert_eq!(ere(r"[a-z]"), "[a-z]");
		assert_eq!(ere(r"[^0-9]"), "[^0-9]");
	}

	#[test]
	fn test_anchors_and_dot_and_star() {
		assert_eq!(ere(r"^a.*b$"), "^a.*b$");
	}

	#[test]
	fn test_trailing_backslash_is_preserved() {
		assert_eq!(ere(r"abc\"), r"abc\");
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
		// THE PASS-THROUGH CONTRACT, stated because `grep` depends on it.
		//
		// `grep-regex` cannot compile a back-reference at all, so the
		// sequence is emitted unchanged, and `grep` writes each `\1`-`\9` it
		// finds as a named group for its own back-reference search.
		assert_eq!(
			bre_to_ere(
				r"\(a\)\1",
				Backrefs::Unsupported,
				LoneBrace::Invalid,
				Haystack::Lines,
				EscapeInterval::Text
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
		// Neither a literal nor an operator: an ERROR, which is what GNU sed
		// does. Emitting the operator and leaving it to the engine was
		// measurably wrong - `^{2}` and `^{1,4}` COMPILE as `(?:^){2}`, which
		// matches at every line start, so the pattern silently selected the
		// whole file with exit 0.
		assert_eq!(ere_err(r"^\{2\}"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"\{1,4\}"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"\(\{2\}\)"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"a\|\{2\}"), Some(BreError::RepetitionOperandMissing));
		// With an operand it is an ordinary quantifier.
		assert_eq!(ere_err(r"a\{2\}"), None);
		// GNU grep and nl read the same brace as text.
		let literal = |pattern| {
			bre_to_ere(pattern, Backrefs::Supported, LoneBrace::Literal, Haystack::Lines, EscapeInterval::Text)
		};
		assert_eq!(literal(r"^\{1,4\}"), Ok(r"^\{1,4\}".to_owned()));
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
		for (pattern, translated) in [
			("*x", "x"),
			("+", ""),
			("a|+b", "a|b"),
			// A `)` right after a skipped operator is text, so the group
			// stays open and the engine refuses it, as GNU does.
			("(+)", r"(\)"),
			("(|+)", r"(|\)"),
			// After an anchor the operator repeats the anchor, as GNU grep
			// reads it.
			("^+", "^+"),
			("^{2}", "^{2}"),
			// At the start of a branch glibc skips the `{` of an interval.
			("{1}", "1}"),
			("{3,}", "3,}"),
			("(|{6})", "(|6})"),
		] {
			assert_eq!(ere_to_rust(pattern, EscapeInterval::Repeated).as_deref(), Ok(translated), "{pattern}");
		}
		assert_eq!(ere_to_rust("^{32768}", EscapeInterval::Repeated), Err(BreError::TooBig));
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
			r"a\",      // trailing backslash: not our error to report
			// A `{` that opens no interval is a LITERAL, not an operator.
			// Measured: `grep -E '^{'` and `grep -E '{a}'` match nothing and
			// report no error. Rejecting every `{` refused patterns the real
			// tool accepts.
			"^{",
			"{",
			"{a}",
			"{,5}",
			"^{}",
			"{1a}",
		] {
			assert!(ere_to_rust(pattern, EscapeInterval::Repeated).is_ok(), "should accept {pattern}");
		}
	}

	/// GNU grep refuses each pattern below with exit 2 and prints no line.
	/// Regressed: grep searched a pattern that is not valid, as a list GNU
	/// never reads or with a range or a collating symbol glibc refuses, and a
	/// caller took the count or the "no match" for a real answer.
	#[cfg(feature = "util.grep")]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_bracket_expression_gnu_refuses_is_refused() {
		use crate::{grep::Grep, host::run_async_util};

		for (args, stdin) in [
			// A class name without its outer brackets: "character class
			// syntax is [[:space:]], not [:space:]", in an ERE too.
			(&["-c", "[:alpha:]"][..], "a:\n"),
			(&["-cE", "[:alpha:]"], "a:\n"),
			// Under -i GNU checks a range against the upper case of its
			// ends, and `a` folds to `A`, before `Z`: "Invalid range end".
			(&["-ci", "[Z-a]"], "x\n"),
			// A collating symbol of a multibyte character in C.UTF-8:
			// "Invalid collation character".
			(&["-c", "[[.\u{e9}.]]"], "\u{e9}\n"),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), (2, ""), "grep {args:?}: {}", capture.err());
		}

		// The forms GNU still takes: a list between colons that holds a
		// range or a class, and the range `Z-a` read with case.
		for (args, stdin, expected) in [
			(&["-c", "[:a-z:]"][..], "a:\n", "1\n"),
			(&["-c", "[:[:digit:]:]"], "a:\n", "1\n"),
			(&["-c", "[Z-a]"], "x\nZ\n", "1\n"),
			(&["-c", "[[.a.]]"], "a\n\u{e9}\n", "1\n"),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), (0, expected), "grep {args:?}: {}", capture.err());
		}
	}

	/// Repetition operators and intervals read as glibc reads them, as GNU
	/// grep does. Regressed: a leading `*` or `{1}` in an ERE and a `\{` with
	/// nothing to repeat in a BRE stopped grep, and a count above 32767 after
	/// an anchor was searched.
	#[cfg(feature = "util.grep")]
	#[tokio::test(flavor = "multi_thread")]
	async fn repetition_operators_and_intervals_read_as_glibc_reads_them() {
		use crate::{
			grep::Grep,
			host::{run_async_util, run_extra},
		};

		for (args, stdin, expected) in [
			// An ERE operator with nothing to repeat is skipped.
			(&["-cE", "*x"][..], "x\n", (0, "1\n")),
			(&["-cE", "(*a)"], "a\nb\n", (0, "1\n")),
			// A BRE `\{` with nothing to repeat is text, whatever its count.
			(&["-c", r"\{"], "{\n", (0, "1\n")),
			(&["-c", r"\{1"], "{1\n", (0, "1\n")),
			(&["-c", r"\{32768\}"], "{32768}\n", (0, "1\n")),
			// After an anchor a brace that makes no interval is text.
			(&["-cE", "^*{1,2,3}"], "{1,2,3}\n", (0, "1\n")),
			(&["-c", r"\B\{\}"], "{}\n", (0, "1\n")),
			// After any other atom it is refused.
			(&["-cE", r"\w{1,2,3}"], "x{1,2,3}\n", (2, "")),
			(&["-cE", "(^){1,2,3}"], "x\n", (2, "")),
			// An escaped digit in a count makes the brace text after an atom.
			(&["-E", r"^a{1\0}$"], "aaaaaaaaaa\na{10}\n", (0, "a{10}\n")),
			// An ERE that starts with an interval reads its text after `{`.
			(&["-Eo", "{1}"], "{1}\n", (0, "1}\n")),
			(&["-Eow", "{1}"], "{1}\n", (0, "1}\n")),
			(&["-Eo", "{1}y"], "x{1}y\n", (0, "1}y\n")),
			// After an anchor GNU grep finds a count above 32767 too big;
			// 32767 is the most.
			(&["-cE", "^{32768}"], "a\n", (2, "")),
			(&["-c", r"a\{32767\}"], "a\n", (1, "0\n")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), expected, "grep {args:?}: {}", capture.err());
		}
		// Right before a repetition operator a word assertion is repeated, as
		// before G6. GNU counts 1 on these in C, where its fast matcher decides
		// (0 in C.UTF-8).
		for (args, stdin) in [
			(&["grep", "-c", r"a\<*"][..], "a\n"),
			(&["grep", "-c", r"a\>\{1\}"], "a\n"),
			(&["grep", "-c", r"a\<\?b"], "ab\n"),
		] {
			let (code, out, err) =
				run_extra(args, stdin, std::path::Path::new("/"), &[("LC_ALL", "C")]).await;
			assert_eq!((code, out.as_str()), (0, "1\n"), "LC_ALL=C {args:?}: {err}");
		}
	}

	/// A backslash before a character with no meaning of its own is that
	/// character, and `` \` `` and `\'` are the start and the end of the
	/// text, as glibc reads them for GNU grep, nl and sed. Regressed: `\d` was
	/// a digit, `\x` an error searched as text, and `` \` `` a backtick.
	#[cfg(all(feature = "util.grep", feature = "util.nl", feature = "util.sed"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_backslash_before_an_ordinary_character_is_that_character() {
		use crate::{
			grep::Grep,
			host::{run_async_util, run_extra, run_util},
			nl::Nl,
			sed::Sed,
		};

		for (args, stdin, expected) in [
			(&["-o", r"\d"][..], "d1\n", (0, "d\n")),
			(&["-oE", r"\d"], "d1\n", (0, "d\n")),
			(&["-c", r"\x"], "x\n", (0, "1\n")),
			(&["-c", r"\0"], "0\n", (0, "1\n")),
			(&["-c", "\\\u{e9}"], "\u{e9}\n", (0, "1\n")),
			(&["-c", r"\`a"], "ab\n", (0, "1\n")),
			(&["-c", r"b\'"], "ab\n", (0, "1\n")),
			(&["-cE", r"b\'"], "ab\n", (0, "1\n")),
			// After `` \` `` a BRE caret is text, as it anchors only at the
			// start of a branch; an ERE caret anchors anywhere.
			(&["-n", r"\`^a"], "a\n^a\n", (0, "2:^a\n")),
			(&["-c", r"\`^a"], "ab\n^ab\n", (0, "1\n")),
			(&["-cE", r"\`^a"], "ab\n^ab\n", (0, "1\n")),
			// The same after `\<`, which was already GNU's answer.
			(&["-n", r"\<^a"], "a\n^a\n", (1, "")),
			// A repetition operator after `` \` `` or `\'` repeats the escaped
			// character, as before G7: GNU's answer on this shape depends on
			// which of its matchers decides (GNU grep repeats the anchor, glibc
			// reads the operator as text), so the builtin keeps its own.
			(&["-c", r"x\`*"], "xa\nb\n", (0, "1\n")),
			(&["-c", r"x\`\{0,1\}"], "xa\nb\n", (0, "1\n")),
			(&["-c", r"x\'*"], "xa\nb\n", (0, "1\n")),
			(&["-cE", r"x\`*"], "xa\nb\n", (0, "1\n")),
			// A run of anchors right before such an operator is one case: each
			// `` \` `` and `\'` of it stays the escaped character, as before
			// G7. GNU counts 0 on these, in C and in C.UTF-8.
			(&["-c", r"\`\`\+a"], "`a\n", (1, "0\n")),
			(&["-c", r"^\`\`\{1\}"], "`a\n", (1, "0\n")),
			// A brace that opens no interval is text, and before it `` \` ``
			// and `\'` stay anchors. At the start of a branch an interval needs
			// its least count.
			(&["-nE", r"\`{a"], "{a\n`{a\n", (0, "1:{a\n")),
			(&["-nE", r"\`{1,2,3}"], "{1,2,3}\n", (0, "1:{1,2,3}\n")),
			(&["-cE", r"x\'{a"], "x'{a\nx\n", (1, "0\n")),
			(&["-n", r"\`\{a"], "{a\n`{a\n", (0, "1:{a\n")),
			(&["-n", r"\`\{,2\}"], "{,2}\n`{,2}\n", (0, "1:{,2}\n")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), expected, "grep {args:?}: {}", capture.err());
		}
		// After an atom GNU grep repeats `` \` `` or `\'` before an interval
		// without a least count, at most n times. None of it is the empty
		// string, so `x\`\{,2\}y` selects `xy` and not `` x`y ``, with `-x` and
		// with an operator after the interval too, in C and in C.UTF-8. Where
		// the pattern list holds a back-reference it reads the interval as
		// text after the anchor instead: `x\`\{,2\}y` matches no line there and
		// `x*\`\{,2\}y` the line `{,2}y`. So it finds the matches `-o` prints.
		let lines = "xy\nx`y\n{,2}y\n{,}y\n{,0}y\n{,1}y\ny\naa\nXY\nxy z\n";
		for (args, stdin, expected) in [
			(&["-c", r"foo\|x\`\{,2\}y"][..], "foo\n", (0, "1\n")),
			(&["-c", r"x\`\{,2\}y"], "x\\`\\{,2\\}y\n", (1, "0\n")),
			(&["-c", r"x\`\{,2\}y"], "x`y\nxy\n", (0, "1\n")),
			(&["-n", r"x\`\{,2\}y"], "x`y\nxy\n", (0, "2:xy\n")),
			(&["-c", r"x\`\{,2\}y"], "x``y\nx`{,2}y\nx`y\n", (1, "0\n")),
			(&["-c", r"x\'\{,2\}y"], "x'y\nxy\n", (0, "1\n")),
			(&["-c", r"x\`\{,\}y"], "x`y\nxy\n", (0, "1\n")),
			(&["-c", r"x\'\{,\}y"], "x'y\nxy\n", (0, "1\n")),
			(&["-c", r"x*\`\{,2\}y"], "{,2}y\nxy\n", (0, "2\n")),
			(&["-nx", r"x\`\{,2\}y"], lines, (0, "1:xy\n")),
			(&["-n", r"x\`\{,2\}*y"], lines, (0, "1:xy\n10:xy z\n")),
			// A second escape right after the first's interval repeats too, as
			// in an ERE: each is the anchor at most twice.
			(&["-c", r"x\`\{,2\}\`\{,2\}"], "x\n", (0, "1\n")),
			// A guard: the ERE form already read both escapes as repeating.
			(&["-cE", r"x\`{,2}\`{,2}"], "x\n", (0, "1\n")),
			(&["-cE", r"x\`{,2}y"], "xy\nzz\nx`y\n", (0, "1\n")),
			(&["-nE", r"x\'{,}y"], lines, (0, "1:xy\n10:xy z\n")),
			(&["-n", "-e", r"x\`\{,2\}y", "-e", r"\(a\)\1"], lines, (0, "8:aa\n")),
			(&["-nE", "-e", r"x\`{,2}y", "-e", r"(a)\1"], lines, (0, "8:aa\n")),
			(&["-n", r"\(x*\)\1\`\{,2\}y"], lines, (0, "3:{,2}y\n")),
			(&["-n", r"\(x*\)\1\`\{,\}y"], lines, (0, "4:{,}y\n")),
			(&["-o", r"x*\`\{,2\}y"], "{,2}y\nxy\n", (0, "{,2}y\n")),
			(&["-on", r"x*\`\{,0\}y"], lines, (0, "5:{,0}y\n")),
			(&["-on", r"\(x*\)\1\`\{,2\}y"], lines, (0, "3:{,2}y\n")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), expected, "grep {args:?}: {}", capture.err());
		}
		// Where the list holds a back-reference, which the release before G7
		// could not search, GNU grep reads no operator after `` \` `` or `\'`
		// as the escaped character repeated. In a BRE the operator is text
		// after the anchor, but right after an atom one that repeats at least
		// once matches nothing; in an ERE `*`, `+` and `?` leave the anchor
		// alone and an interval matches nothing. In C and in C.UTF-8 alike.
		let fixture = "y\n*y\n+y\n?y\n{1}y\n{0}y\n{0,1}y\n{1,}y\n{,2}y\nxy\n`y\n'y\naa\n";
		for (args, stdin, expected) in [
			(&["-c", r"\(x*\)\1\`*y"][..], "*y\nxy\n`y\n", (0, "1\n")),
			(&["-c", r"\(x*\)\1\`\+y"], "+y\n`y\n``y\n", (1, "0\n")),
			(&["-c", r"\(x*\)\1\`\?y"], "?y\ny\n`y\n", (0, "1\n")),
			(&["-c", r"\(x*\)\1\`\{1\}y"], "{1}y\n`y\n", (1, "0\n")),
			(&["-c", r"\(x*\)\1\'*y"], "*y\nxy\n'y\n", (1, "0\n")),
			(&["-n", r"\(x\)\1\`*y"], "xx*y\nxxy\nxx`y\n", (1, "")),
			(&["-n", r"\(x*\)\1\`\{1,2\}y"], "{1,2}y\n`y\n", (1, "")),
			(&["-n", "-e", r"\`*y", "-e", r"\(a\)\1"], "aa\n*y\nxy\n", (0, "1:aa\n2:*y\n")),
			(&["-n", "-e", r"x*\`*y", "-e", r"\(a\)\1"], "aa\n*y\nxy\n`y\n", (0, "1:aa\n2:*y\n")),
			(&["-o", r"\(x*\)\1\`*y"], "*y\nxy\n`y\n", (0, "*y\n")),
			(&["-cw", r"\(x*\)\1\`*y"], "*y\nxy\n`y\n", (0, "1\n")),
			(&["-n", r"\(x*\)\1\`\{0,1\}y"], fixture, (0, "7:{0,1}y\n")),
			(&["-n", r"\(x*\)\1\`\+y\|aa"], fixture, (0, "13:aa\n")),
			(&["-n", "-e", r"\`\{1\}y", "-e", r"\(a\)\1"], fixture, (0, "5:{1}y\n13:aa\n")),
			(&["-cE", r"(x*)\1\`*y"], "*y\nxy\n`y\n", (1, "0\n")),
			(&["-nE", r"(x*)\1\`*y"], fixture, (0, "1:y\n")),
			(&["-nE", r"(x*)\1\`{0,1}y"], fixture, (1, "")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), expected, "grep {args:?}: {}", capture.err());
		}
		// In C.UTF-8 GNU grep reads the interval as text too under `-w` and
		// where a pattern holds `\w`, `\<` or a negated bracket expression: it
		// counts no line there and the line `xy` in C. With `[[:digit:]]` or
		// `-i` it counts `xy` in both.
		for (args, utf8_count) in [
			(&["grep", "-cw", r"x\`\{,2\}y"][..], 0),
			(&["grep", "-c", r"\w\`\{,2\}y"], 0),
			(&["grep", "-c", r"x\`\{,2\}y\|[^q]q"], 0),
			(&["grep", "-cE", r"x\`{,2}y|\<q"], 0),
			(&["grep", "-c", r"x\`\{,2\}y\|[[:digit:]]"], 1),
			(&["grep", "-ci", r"x\`\{,2\}y"], 1),
		] {
			for (locale, count) in [("C.UTF-8", utf8_count), ("C", 1)] {
				let cwd = std::path::Path::new("/");
				let (code, out, err) =
					run_extra(args, "xy\nzz\nx`y\n", cwd, &[("LC_ALL", locale)]).await;
				assert_eq!((code, out), (1 - count, format!("{count}\n")), "LC_ALL={locale} {args:?}: {err}");
			}
		}
		// The same in an ERE, where a word assertion in such a run is repeated
		// too; and with anchors between an atom and a kept escape, `\{,n\}`
		// opens no interval. GNU counts 0 on these in C.UTF-8.
		for (args, stdin) in [
			(&["grep", "-cE", r"a\'\<*"][..], "a\n"),
			(&["grep", "-c", r"a\b$\`\{,2\}"], "a$\n"),
		] {
			let (code, out, err) =
				run_extra(args, stdin, std::path::Path::new("/"), &[("LC_ALL", "C.UTF-8")]).await;
			assert_eq!((code, out.as_str()), (1, "0\n"), "LC_ALL=C.UTF-8 {args:?}: {err}");
		}

		let (code, capture) = run_util::<Nl>(&[r"-bp\`^a"], "a\n^a\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "       a\n     1\t^a\n"), "{}", capture.err());
		// The same in nl, where GNU's glibc reads the operator as text and
		// numbers no line.
		let (code, capture) = run_util::<Nl>(&[r"-bpx\`*"], "xa\nb\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "     1\txa\n       b\n"), "{}", capture.err());
		// GNU numbers no line here, in C and in C.UTF-8.
		let (code, capture) = run_util::<Nl>(&[r"-bp\`\`\{1\}"], "`a\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "       `a\n"), "{}", capture.err());
		// A brace that opens no interval is text in nl too.
		for (args, stdin, expected) in [
			(r"-bp\`\{a", "{a\n`{a\n", "     1\t{a\n       `{a\n"),
			(r"-bp\`\{,2\}", "{,2}\n`{,2}\n", "     1\t{,2}\n       `{,2}\n"),
		] {
			let (code, capture) = run_util::<Nl>(&[args], stdin, "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "nl {args}: {}", capture.err());
		}
		// GNU nl reads an interval without a least count after `` \` `` or
		// `\'` as text after the anchor, right after an atom too: it numbers no
		// line with `x\`\{,2\}y` and the line `{,2}y` with `x*\`\{,2\}y`. So it
		// reads any other brace there that opens no interval, as for `\{,n\}`
		// with n above 32767.
		for (args, stdin, expected) in [
			(r"-bpx\`\{,2\}y", "x`y\nxy\n", "       x`y\n       xy\n"),
			(r"-bpx\'\{,2\}y", "x'y\nxy\n", "       x'y\n       xy\n"),
			(r"-bpx\`\{,\}y", "x`y\nxy\n", "       x`y\n       xy\n"),
			(r"-bpx\'\{,\}y", "x'y\nxy\n", "       x'y\n       xy\n"),
			(r"-bpx*\`\{,2\}y", "{,2}y\nxy\ny\n", "     1\t{,2}y\n       xy\n       y\n"),
			(r"-bpx*\`\{,\}y", "{,}y\nxy\ny\n", "     1\t{,}y\n       xy\n       y\n"),
			(r"-bpx*\'\{,2\}y", "{,2}y\nxy\ny\n", "       {,2}y\n       xy\n       y\n"),
			(r"-bp\(x*\)\1\`\{,2\}y", "{,2}y\nxy\ny\n", "     1\t{,2}y\n       xy\n       y\n"),
			(r"-bpx\`\{a", "x`{a\nx{a\n", "       x`{a\n       x{a\n"),
			(r"-bpx\`\{1", "x`{1\nx{1\n", "       x`{1\n       x{1\n"),
			(r"-bpx\`\{a\}", "x`{a}\nx{a}\n", "       x`{a}\n       x{a}\n"),
			(r"-bpx\`\{1,2,3\}", "x`{1,2,3}\nx{1,2,3}\n", "       x`{1,2,3}\n       x{1,2,3}\n"),
			(r"-bpx\'\{a", "x'{a\nx{a\n", "       x'{a\n       x{a\n"),
			(r"-bpx\`\{2,1\}", "x`{2,1}\nx{2,1}\n", "       x`{2,1}\n       x{2,1}\n"),
			(r"-bpx\`\{,40000\}y", "x`y\nxy\n", "       x`y\n       xy\n"),
		] {
			let (code, capture) = run_util::<Nl>(&[args], stdin, "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "nl {args}: {}", capture.err());
		}
		// Under sed's `M` they stay the start and the end of the pattern
		// space, where `^` and `$` match at each line.
		for (args, expected) in [
			(&[r"N;s/a\'/X/M"][..], "a\nb\n"),
			(&[r"N;s/\`/X/Mg"], "Xa\nb\n"),
			(&[r"N;s/\`a/X/M"], "X\nb\n"),
			(&[r"N;s/\'/X/Mg"], "a\nbX\n"),
			// A `//` address that reuses such a pattern reads them as the
			// start and the end of a line, as GNU sed does.
			(&["-n", r"N;s/a\'/Y/M2;//p"], "a\nb\n"),
			(&["-n", r"N;s/\`b/Y/M2;//p"], "a\nb\n"),
		] {
			let (code, capture) = run_util::<Sed>(args, "a\nb\n", "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "sed {args:?}: {}", capture.err());
		}
		// Under `-z` GNU sed reads them as the start and the end of a line
		// that a NUL ends, so there the address reads them as `s` does.
		for script in [r"s/x/\n/;s/a\'/Y/M;//d", r"s/x/\n/;s/\`b/Y/M;//d"] {
			let (code, capture) = run_util::<Sed>(&["-z", script], "axb", "/");
			assert_eq!((code, capture.out().as_str()), (0, "a\nb"), "sed -z {script:?}: {}", capture.err());
		}
		// The same in sed, for `s` (GNU's glibc reads the operator as text
		// and changes nothing) and for a `//` address under `M` that reuses
		// the pattern (GNU sed repeats the anchor).
		for (args, expected) in [
			(&[r"s/x\`*/Y/"][..], "Ya\nb\n"),
			(&["-n", r"N;s/x\`*/Y/M2;//p"], "xa\nb\n"),
		] {
			let (code, capture) = run_util::<Sed>(args, "xa\nb\n", "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "sed {args:?}: {}", capture.err());
		}
		// GNU changes nothing here, in C and in C.UTF-8.
		let (code, capture) = run_util::<Sed>(&[r"s/\`\'\+/X/"], "'a\n", "/");
		assert_eq!((code, capture.out().as_str()), (0, "'a\n"), "{}", capture.err());
		// In a UTF-8 locale GNU sed reads such an address as `s` reads the
		// pattern when the pattern holds a word constraint, `\w`, `\s` (or
		// their capitals) or a bracket expression: `\'` is then the end of
		// the pattern space, and these print nothing. In the C locale it is
		// the end of a line there too.
		for (locale, script, stdin, expected) in [
			("C.UTF-8", r"N;s/\<a\'/Y/M2;//p", "a\nb\n", ""),
			("C.UTF-8", r"N;s/[[:alpha:]]\'/Y/M2;//p", "a\n1\n", ""),
			("C.UTF-8", r"N;s/[^0-9]\'/Y/M2;//p", "a\n1\n", ""),
			("C.UTF-8", r"N;s/\w\'/Y/M2;//p", "a\n-\n", ""),
			("C", r"N;s/\<a\'/Y/M2;//p", "a\nb\n", "a\nb\n"),
			("C", r"N;s/[[:alpha:]]\'/Y/M2;//p", "a\n1\n", "a\n1\n"),
		] {
			let cwd = std::path::Path::new("/");
			let (code, out, err) =
				run_extra(&["sed", "-n", script], stdin, cwd, &[("LC_ALL", locale)]).await;
			assert_eq!((code, out.as_str()), (0, expected), "LC_ALL={locale} sed -n {script:?}: {err}");
		}
	}

	/// Where GNU grep checks the lines it selects with `` \` `` or `\'` before
	/// an operator against the reading of the operator as text after the
	/// anchor (its pattern list holds a back-reference, `-o` prints matches,
	/// or a construct of the list makes it check: see
	/// [`grep_escape_interval`]), it selects a line only where that reading
	/// and the anchor repeated both match it. Where the two cannot both match,
	/// it selects none: after an anchor earlier in the branch, in a run of
	/// anchors, and before operators that repeat the anchor at least once.
	/// Where it reads the anchor repeated alone, a run of anchors right after
	/// an atom repeats its last escape, as a single escape does. GNU grep
	/// 3.11's answers, measured as uid 1000 in each locale a row names; every
	/// row that differs is reported.
	/// A row marked as a guard passes without the fix that added it, in every
	/// locale it names; the others fail without it, in at least one.
	#[cfg(all(unix, feature = "util.grep"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_escape_anchor_selects_only_where_both_readings_can_match() {
		const BOTH: &[&str] = &["C", "C.UTF-8"];
		const NONE: (i32, &[u8]) = (1, b"0\n");
		let rows: &[(&[&[u8]], &[u8], (i32, &[u8]), &[&str])] = &[
			(&[b"-c", br"\(x*\)\1\`\`\+y"], b"+y\n", NONE, BOTH),
			(&[b"-c", br"\(x*\)\1\`\b*y"], b"y\n", NONE, BOTH),
			(&[b"-c", b"-e", br"x*\`\`*y", b"-e", br"\(a\)\1"], b"*y\n", NONE, BOTH),
			(&[b"-o", br"^x*\`\{,2\}y"], b"{,2}y\n", (1, b""), BOTH),
			(&[b"-c", b"-e", br"^x*\`*y", b"-e", br"\(a\)\1"], b"*y\n", NONE, BOTH),
			(&[b"-c", br"^x*\`\{,2\}y\|[^q]q"], b"{,2}y\n", NONE, BOTH),
			(&[b"-cw", br"^x*\`\{,2\}y"], b"{,2}y\n", NONE, BOTH),
			(&[b"-cE", br"\`{,2}y|[^q]q"], b"{,2}y\n", NONE, &["C.UTF-8"]),
			(&[b"-c", b"x\\`\\{,2\\}y\\|\xff"], b"xy\n", NONE, &["C.UTF-8"]),
			// Where the operators may repeat the anchor no time, the line that
			// holds them as text after it is selected.
			(&[b"-n", br"\(x*\)\1\`\{1\}\?z"], b"z\n{1}z\n", (0, b"2:{1}z\n"), BOTH),
			(&[b"-c", br"\(x*\)\1\`\+*y"], b"+y\ny\n", (0, b"2\n"), BOTH),
			// A guard: it passes without the fix that added it.
			(&[b"-o", b"-e", br"x*\`\{,2\}y", b"-e", b"[^q]q"], b"{,2}y\n", (0, b"{,2}y\n"), BOTH),
			// After a back-reference no anchor earlier in the branch counts.
			// A guard: it passes without the fix that added it.
			(&[b"-n", br"^\(x*\)\1\`*y"], b"*y\n*yay\n", (0, b"1:*y\n2:*yay\n"), BOTH),
			// The anchor repeated alone.
			(&[b"-n", br"x*\`\`\{,2\}y"], b"y\n{,2}y\nxy\n", (0, b"1:y\n"), BOTH),
			(&[b"-nE", br"x*\`\`{,2}y"], b"y\n{,2}y\nxy\n", (0, b"1:y\n"), BOTH),
			(&[b"-n", br"x*\B\`\{,2\}y"], b"ay\n{,2}y\n", (0, b"1:ay\n"), &["C"]),
			// In C.UTF-8, where the pattern holds `\B`, GNU grep selects the
			// line the text reading matches; in C a word assertion before the
			// escape takes part, so that under `-w` it selects no line.
			// A guard: it passes without the fix that added it.
			(&[b"-n", br"x*\B\`\{,2\}y"], b"ay\n{,2}y\n", (0, b"2:{,2}y\n"), &["C.UTF-8"]),
			// A guard: it passes without the fix that added it.
			(&[b"-nw", br"\(x*\)\1\B\`*y"], b"*y\n*yay\n", (0, b"1:*y\n"), &["C.UTF-8"]),
			(&[b"-nw", br"\(x*\)\1\B\`*y"], b"*y\n*yay\n", (1, b""), &["C"]),
			// A second interval right after the interval of a repeated escape
			// is stepped over too, as the first is: the anchor is optional, and
			// `{,2}` is no text. In C, where `\B` before the escapes pins the
			// line to start with y, GNU grep selects no line `{,2}y`.
			(&[b"-cE", br"\B\`\`{,2}{,2}y"], b"{,2}y\n", NONE, &["C"]),
			(&[b"-nE", br"\`{,2}{,2}y"], b"y\nxy\n{,2}y\n", (0, b"1:y\n2:xy\n3:{,2}y\n"), BOTH),
			// An anchor between the escape and the interval is the one the
			// interval repeats. Where GNU grep reads the anchor repeated alone,
			// the escape is an anchor before it and y must start the line;
			// where it checks the text reading too, as in C.UTF-8 for `\B`, no
			// line matches both.
			(&[b"-cE", br"\`\B{,2}y"], b"{,2}y\n", NONE, BOTH),
			(&[b"-n", br"x*\`\B\{,2\}y"], b"y\n{,2}y\nxy\n", (0, b"1:y\n"), &["C"]),
			(&[b"-n", br"x*\`\B\{,2\}y"], b"y\n{,2}y\nxy\n", (1, b""), &["C.UTF-8"]),
			(&[b"-nE", br"x*\`\B{,2}y"], b"y\n{,2}y\nxy\n", (0, b"1:y\n"), &["C"]),
			(&[b"-nE", br"x*\`\B{,2}y"], b"y\n{,2}y\nxy\n", (1, b""), &["C.UTF-8"]),
			// In a list with a back-reference an interval without a least count
			// is read as glibc reads it, `{0,2}`: the second `\{,2\}` repeats
			// the `}` the first one leaves as text, and grep no longer exits 2.
			(&[b"-c", br"\(x*\)\1\'*\{,2\}y"], b"y\n", NONE, BOTH),
			(&[b"-n", br"\(x*\)\1\`\{,2\}\{,2\}y"], b"y\n{,2}y\n{,2}{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			// Under `-x` GNU grep runs the pattern between `^` and `$`, so the
			// escape and its interval come after an anchor; where it checks the
			// text reading too (C.UTF-8, for `[^q]` and `\B`) no line matches both
			// readings. In C it reads the anchor repeated alone, which the whole
			// line must match. The C rows are guards: they pass without the fix
			// that added them.
			(&[br"-nx", br"x*\`\{,2\}y\|[^q]q"], b"y\n{,2}y\nxy\n|q\n", (0, b"1:y\n3:xy\n4:|q\n"), &["C"]),
			(&[br"-nx", br"x*\`\{,2\}y\|[^q]q"], b"y\n{,2}y\nxy\n|q\n", (0, b"4:|q\n"), &["C.UTF-8"]),
			(&[br"-nx", br"x*\`\B\{,2\}"], b"{,2}\n\ny\n", (0, b"2:\n"), &["C"]),
			(&[br"-nx", br"x*\`\B\{,2\}"], b"{,2}\n\ny\n", (1, b""), &["C.UTF-8"]),
			// The same in grep's list with a back-reference: `` \` `` after an
			// atom is an anchor before the pattern's operators, whatever the
			// branch, so that where they read as text that cannot be empty no
			// line matches both readings, and where it can be, `*\{,2\}`, only
			// the lines the anchor alone matches do: the line y, and not *y. A
			// back-reference before the escape makes GNU grep read it as if no
			// anchor came before, and `\'` ends the line that anchor comes
			// before. The `\'` row and the `\1` row are guards: they pass
			// without the fix that added them.
			(&[br"-nx", br"-e", br"x*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\nxy\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"foo\|x*\`\{,2\}y", br"-e", br"\(a\)\1"], b"foo\ny\n{,2}y\nxy\n", (0, b"1:foo\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}y\|[^q]q", br"-e", br"\(a\)\1"], b"y\n{,2}y\nxy\n|q\n", (0, b"4:|q\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`*\{,2\}y", br"-e", br"\(a\)\1"], b"y\n*y\nxy\n", (0, b"1:y\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`*\{,2\}", br"-e", br"\(a\)\1"], b"y\n\n*\n", (0, b"2:\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\'\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\nxy\n", (1, b""), BOTH),
			(&[br"-nx", br"\(x*\)\1\`\{,2\}y"], b"y\n{,2}y\nxy\n", (0, b"2:{,2}y\n"), BOTH),
			// Where something in the branch can match the text the operators
			// leave, `.`, `.*` or a bracket expression, both readings match the
			// line that text is on, and GNU grep selects it: these are the
			// head's answers, which that rule leaves alone. A bracket expression
			// in another branch does not count, as in the row above. All six
			// are guards.
			(&[br"-nx", br"-e", br"x*\`\{,2\}.*", br"-e", br"\(a\)\1"], b"y\n{,2}y\n{,2}\nxy\n", (0, b"2:{,2}y\n3:{,2}\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`*.*", br"-e", br"\(a\)\1"], b"y\n*y\n*\nxy\n", (0, b"2:*y\n3:*\n"), BOTH),
			(&[br"-nx", br"-e", br"[^q]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\nxy\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br".*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\nxy\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br".*\`*y", br"-e", br"\(a\)\1"], b"y\n*y\nxy\n", (0, b"2:*y\n"), BOTH),
			(&[br"-nx", br"-e", br".*\`\{,2\}", br"-e", br"\(a\)\1"], b"{,2}\n\ny\n", (0, b"1:{,2}\n"), BOTH),
			// GNU grep selects a line only where both readings of the escape
			// match it: its automaton's, with the operators gone, and the regex
			// engine's, with the anchor and the operators as text. `[{,2]*` cannot
			// take up the `}` of the text `{,2}`, so none of the lines it is on is
			// selected. In a UTF-8 locale the automaton does not follow a class
			// escape, nor a bracket expression that is negated or holds a range
			// or a class but `[:digit:]`, and reads it as any text: the C.UTF-8
			// rows differ from the C ones there.
			(&[br"-nx", br"-e", br"[{,2]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`\{,2\}", br"-e", br"\(a\)\1"], b"{,2}\n\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`\{,0\}y", br"-e", br"\(a\)\1"], b"y\n{,0}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`\{,0\}y\|[^q]q", br"-e", br"\(a\)\1"], b"{,0}y\n|q\ny\n", (0, b"2:|q\n"), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`\{,2\}\{,2\}y", br"-e", br"\(a\)\1"], b"{,2}y\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`\{,2\}\{,2\}", br"-e", br"\(a\)\1"], b"{,2}\n\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`*\{,2\}", br"-e", br"\(a\)\1"], b"*\n\n{,2}\n", (0, b"2:\n"), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`*\{,2\}y", br"-e", br"\(a\)\1"], b"y\n*y\n{,2}y\n", (0, b"1:y\n"), BOTH),
			(&[br"-nx", br"-e", br"[{,2}]*\`\{,3\}y", br"-e", br"\(a\)\1"], b"y\n{,3}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2}]*\`*\{,2\}y", br"-e", br"\(a\)\1"], b"y\n*y\n{,2}y\n", (0, b"1:y\n"), BOTH),
			(&[br"-nx", br"-e", br"[x]*\`\{,2\}", br"-e", br"\(a\)\1"], b"\ny\n{,2}\nx\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[x]*\`*", br"-e", br"\(a\)\1"], b"*\n\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"\w*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), &["C"]),
			(&[br"-nx", br"-e", br"\w*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), &["C.UTF-8"]),
			(&[br"-nx", br"-e", br"[[:punct:]]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), &["C"]),
			(&[br"-nx", br"-e", br"[[:punct:]]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), &["C.UTF-8"]),
			(&[br"-nx", br"-e", br"[^{]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), &["C"]),
			(&[br"-nx", br"-e", br"[^{]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), &["C.UTF-8"]),
			(&[br"-nx", br"-e", br"[a-z]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), &["C"]),
			(&[br"-nx", br"-e", br"[a-z]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), &["C.UTF-8"]),
			// Where they can take up all of that text, the readings agree and the
			// lines it is on are selected.
			(&[br"-nx", br"-e", br"[{,2}]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"[{-}2,]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"[[:punct:][:digit:]]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"\S*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"[^a]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			// A group around the escape, with a `\|` in it or not, leaves the branch's
			// text as it is: what follows the group takes up the operators' text.
			(&[br"-nx", br"-e", br"\(x*\`\{,2\}\).*", br"-e", br"\(a\)\1"], b"y\n{,2}\n{,2}y\n", (0, b"2:{,2}\n3:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"\(x*\`\{,2\}\)[{,2}]*", br"-e", br"\(a\)\1"], b"{,2}\n{,2}y\n", (0, b"1:{,2}\n"), BOTH),
			(&[br"-nx", br"-e", br"\(x*\`\{,2\}\|foo\).*", br"-e", br"\(a\)\1"], b"{,2}\n{,2}y\nfoo\n", (0, b"1:{,2}\n2:{,2}y\n3:foo\n"), BOTH),
			(&[br"-nx", br"-e", br"\(\(x*\`\{,2\}\)\).*", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"\(x*\`\{,2\}\)\{1\}.*", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"\(x*\`\{,2\}\)*[{,2}]*", br"-e", br"\(a\)\1"], b"y\n{,2}\n,2}\n", (0, b"2:{,2}\n3:,2}\n"), BOTH),
			(&[br"-nx", br"-e", br"\(a\|x*\`\{,2\}\|foo\)[{,2}]*", br"-e", br"\(a\)\1"], b"foo\n{,2}\ny\n", (0, b"1:foo\n2:{,2}\n"), BOTH),
			// Where the atoms before the escape take up the operators' text in order,
			// GNU grep selects the lines that text is on: `[{,2]*}*` takes up `{,2}`,
			// and so does `{*,*2*}*`. `}*[{,2]*`, `\{,2\}*` and `,2}*{*` do not, though
			// they hold every character of it, in another order.
			(&[br"-nx", br"-e", br"[{,2]*}*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\}*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"{*,*2*}*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"}*[{,2]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"\{,2\}*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br",2}*{*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), BOTH),
			// Where the atoms after the operators cannot take up the text they leave,
			// in order and whole, it selects none: `[{,2}]` takes one character, `[*]`
			// and `[?]` one that is not the text, and `}*` and `2}` need a `}` and a `2}`
			// the text does not leave. In `{0,2}` the `0` is a character `[{,2}]*` does
			// not hold and `[{,02}]*` does.
			(&[br"-nx", br"-e", br"x*\`\{,2\}[{,2}]y", br"-e", br"\(a\)\1"], b"{,2}{y\n{,2}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"x*\`*[*]y", br"-e", br"\(a\)\1"], b"*y\n**y\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"x*\`\?[?]y", br"-e", br"\(a\)\1"], b"?y\n??y\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2}]*\`\{0,2\}y", br"-e", br"\(a\)\1"], b"y\n{0,2}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"[{,2}]*x\`\{,2\}y", br"-e", br"\(a\)\1"], b"{,2}y\nxy\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}}*", br"-e", br"\(a\)\1"], b"{,2}}\n,2}\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}2}", br"-e", br"\(a\)\1"], b"{,2}2}\n2}\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}{,2}", br"-e", br"\(a\)\1"], b"{,2}{,2}\n{,2}\n", (1, b""), BOTH),
			// Where they can, whatever else the branch holds, it selects them.
			(&[br"-nx", br"-e", br"[{,02}]*\`\{0,2\}y", br"-e", br"\(a\)\1"], b"y\n{0,2}y\n", (0, b"2:{0,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"[{,2}]\{2\}*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}[{,2}]*y", br"-e", br"\(a\)\1"], b"{,2}y\n{,2}{y\n", (0, b"1:{,2}y\n2:{,2}{y\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}\(.*\)", br"-e", br"\(a\)\1"], b"{,2}y\ny\n", (0, b"1:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}y\|.*", br"-e", br"\(a\)\1"], b"{,2}y\ny\n", (0, b"1:{,2}y\n2:y\n"), BOTH),
			// A class escape, or a bracket expression that GNU grep's automaton does not
			// follow in a UTF-8 locale, is any text there: `\s*` selects the line in
			// C.UTF-8 and not in C, and a range that holds the characters, a collating
			// symbol and an equivalence class select it in both. A bracket expression
			// that holds `é` takes up the text when it holds the rest of it, and one
			// that holds only `é` does not. `-i` reads as without it. The range up to
			// `é` is a collating error to GNU grep in C.UTF-8, which this does not give.
			(&[br"-nx", br"-e", br"\s*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), &["C"]),
			(&[br"-nx", br"-e", br"\s*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), &["C.UTF-8"]),
			(&[br"-nx", br"-e", br"[+-~]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"[[.a.]{,2}]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", br"[[=a=]]*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", b"[\xc3\xa9{,2}]*\\`\\{,2\\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nx", br"-e", b"[\xc3\xa9]*\\`\\{,2\\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", b"[a-\xc3\xa9]*\\`\\{,2\\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (1, b""), &["C"]),
			(&[br"-nxi", br"-e", br"[{,2]*}*\`\{,2\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nxi", br"-e", br"x*\`\{,2\}[{,2}]y", br"-e", br"\(a\)\1"], b"{,2}{y\n{,2}y\n", (1, b""), BOTH),
			// Operators that can be several texts: `\{,2\}\{,2\}` is `{,2` and `}`
			// no time, once or twice, and `*\{,2\}` is `*` no time, once or twice.
			// The text reading takes up the lines of some of them, and GNU grep
			// selects those: `[{,2]*` takes up `{,2` and not `{,2}`.
			(&[br"-nx", br"-e", br"x*\`\{,2\}\{,2\}", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}\{,2\}}*", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\ny\n", (1, b""), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}\{,2\}[{,2]*", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\ny\n", (0, b"1:{,2\n"), BOTH),
			(&[br"-nx", br"-e", br",*\`\{,2\}\{,2\}[{,2]*", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\ny\n", (0, b"1:{,2\n"), BOTH),
			(&[br"-nx", br"-e", br"\(x*\`\{,2\}\{,2\}\)[{,2]*", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\ny\n", (0, b"1:{,2\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`*\{,2\}[*]y", br"-e", br"\(a\)\1"], b"y\n*y\n**y\n***y\n", (0, b"2:*y\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`\?\{,2\}[?]y", br"-e", br"\(a\)\1"], b"y\n?y\n??y\n", (0, b"2:?y\n"), BOTH),
			// The searches of one pattern share a budget, and a pattern that spends
			// it is read as S reads it, whole. Its first branch reads exactly,
			// within the budget. The second needs 2.2 million transitions, more
			// than all of it, so the pattern answers as S does: no line. GNU grep
			// selects the lines 2, 5, 6, 7 and 8 of the input here, which is the
			// known limit of the fallback.
			(&[br"-nx", br"-e", br"x*\`\{,2\}[{,2}]y\|[{,2}ab]*\`\{,2\}[ab]*a[ab]\{10\}\|\(x*\`\{,2\}\)[{,2}ab]*", br"-e", br"\(a\)\1"], b"y\n{,2}\n{,2}{y\n{,2}y\n{,2}aaaaaaaaaaa\n{,2}bbbbbbbbbbb\n{,2}abbbbbbbbbb\n{,2}ab\n", (1, b""), BOTH),
			// The same pattern with a third branch of the shape of the first
			// example: the second spends the budget, and the pattern answers as S
			// and GNU grep do, no line. Read branch by branch, the third would
			// select the line {,2}y.
			(&[br"-nx", br"-e", br"x*\`\{,2\}[{,2}]y\|[{,2}ab]*\`\{,2\}[ab]*a[ab]\{10\}\|x*\`\{,2\}y", br"-e", br"\(a\)\1"], b"{,2}y\ny\n{,2}{y\n{,2}\n", (1, b""), BOTH),
			// An automaton that does not build spends the whole budget: here the
			// one for `[ab]*a[ab]\{18\}y` has too many states, and the pattern is
			// read as S reads it, which selects no line, as GNU grep does.
			(&[br"-nx", br"-e", br"x*\`\{,2\}[ab]*a[ab]\{18\}y", br"-e", br"\(a\)\1"], b"y\n{,2}y\n{,2}aaaaaaaaaaaaaaaaaaay\n{,2}baaaaaaaaaaaaaaaaaay\n", (1, b""), BOTH),
			// In grep's list with a back-reference GNU grep reads an operator
			// after a word assertion that nothing repeatable precedes as text, as
			// it does after the escape: at the start of a branch `\`\b*y` matches
			// no line `y`, and `\`\B*y` the line `*y`.
			(&[br"-n", br"-e", br"\`\b*y", br"-e", br"\(a\)\1"], b"y\naay\n*y\nxy\n", (0, b"2:aay\n"), BOTH),
			(&[br"-n", br"-e", br"\`\B*y", br"-e", br"\(a\)\1"], b"y\naay\n*y\nxy\n", (0, b"2:aay\n3:*y\n"), BOTH),
			(&[br"-n", br"-e", br"\`\b\+y", br"-e", br"\(a\)\1"], b"y\naay\n+y\nxy\n", (0, b"2:aay\n"), BOTH),
			(&[br"-n", br"-e", br"\`\B\+y", br"-e", br"\(a\)\1"], b"y\naay\n+y\nxy\n", (0, b"2:aay\n3:+y\n"), BOTH),
			(&[br"-n", br"-e", br"foo\|\'\b\{1\}", br"-e", br"\(a\)\1"], b"y\naay\nfoo\n", (0, b"2:aay\n3:foo\n"), BOTH),
			(&[br"-n", br"-e", br"^\`\B\?y", br"-e", br"\(a\)\1"], b"y\naay\n?y\n", (0, b"2:aay\n3:?y\n"), BOTH),
			(&[br"-c", br"-e", br"\b\`\b*", br"-e", br"\(a\)\1"], b"y\naay\n", (0, b"1\n"), BOTH),
			// A `^` or `$` after the escape is text in a BRE, so it ends no run of
			// anchors: `x*\`$*` matches the empty text at the start of every line,
			// as `$*` repeats a `$` no time, and `x*\`$\{,2\}y` reads `\{,2\}` as
			// `{0,2}` there, so that a branch after it still reads as written. The
			// row with `[^q]q` is a guard: it passes without the fix that added it.
			(&[br"-c", br"-e", br"x*\`$*", br"-e", br"\(a\)\1"], b"y\n`y\n", (0, b"2\n"), BOTH),
			(&[br"-n", br"-e", br"x*\`^*y", br"-e", br"\(a\)\1"], b"y\n*y\nxy\n", (0, b"1:y\n"), BOTH),
			(&[br"-c", br"-e", br".\'$*", br"-e", br"\(a\)\1"], b"ab\n\n", (0, b"1\n"), BOTH),
			(&[br"-c", br"-e", br"\(x*\)\`^\?", br"-e", br"\(a\)\1"], b"y\n", (0, b"1\n"), BOTH),
			(&[br"-n", br"-e", br".\'$\{,2\}y\|[^q]q", br"-e", br"\(a\)\1"], b"y\naay\n|q\n", (0, b"2:aay\n3:|q\n"), BOTH),
			(&[br"-n", br"-e", br"x*\`$\{,2\}y\|foo", br"-e", br"\(a\)\1"], b"y\nxy\naay\nfoo\n", (0, b"1:y\n3:aay\n4:foo\n"), BOTH),
			// Under `-x` `\'` ends the line, so that an operator after it that
			// reads as text that can be empty, `*\{,2\}`, matches with it:
			// `x\'*\{,2\}` selects the line x, once `\{,2\}` is `{0,2}`.
			(&[br"-nx", br"-e", br"x\'*\{,2\}", br"-e", br"\(a\)\1"], b"y\nx\nxy\n", (0, b"2:x\n"), BOTH),
			// Where `.*` can match the text the operators leave, GNU grep
			// selects the lines that text is on, once `\{,2\}` is `{0,2}`:
			// `.*\`*\{,2\}y` the lines y, *y and **y.
			(&[br"-nx", br"-e", br".*\`*\{,2\}y", br"-e", br"\(a\)\1"], b"y\n*y\n**y\n", (0, b"1:y\n2:*y\n3:**y\n"), BOTH),
			(&[br"-nx", br"-e", br".*\`\+\{,2\}y", br"-e", br"\(a\)\1"], b"y\n+y\n++y\n", (0, b"1:y\n2:+y\n3:++y\n"), BOTH),
			// `[{,2*]*` takes up each text `*\{,2\}` can be, `*` no time, once or
			// twice, so the head's answers stay, with the interval written `{0,2}`.
			(&[br"-nx", br"-e", br"[{,2*]*\`*\{,2\}y", br"-e", br"\(a\)\1"], b"y\n*y\n{,2}y\n", (0, b"1:y\n2:*y\n"), BOTH),
			// Where the text reading takes up the lines of every text the
			// operators `\{,2\}\{,2\}` can be, the escape is as it was: the
			// interval after the first is written `{0,2}` too.
			(&[br"-nx", br"-e", br"[{,2}]*\`\{,2\}\{,2\}", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\ny\n", (0, b"1:{,2\n2:{,2}\n3:{,2}}\n"), BOTH),
			(&[br"-nx", br"-e", br"[{,2]*\`\{,2\}\{,2\}}*", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\n{,2}}}\ny\n", (0, b"1:{,2\n2:{,2}\n3:{,2}}\n4:{,2}}}\n"), BOTH),
			(&[br"-nx", br"-e", br"x*\`\{,2\}\{,2\}\(.*\)", br"-e", br"\(a\)\1"], b"{,2\n{,2}\n{,2}}\n{,2}}}\ny\n", (0, b"1:{,2\n2:{,2}\n3:{,2}}\n4:{,2}}}\n"), BOTH),
			// Under `-w` GNU grep tries, once the longest match at a start fails
			// its word test, only shorter matches that are not empty: the line
			// `*y` holds no match of `\(x*\)\1\*\{0,2\}`, where `{,2}y` and `**b`
			// do. The last two rows are guards: they pass without the fix that
			// added them.
			(&[br"-nw", br"\(x*\)\1\`*\{,2\}"], b"*y\n{,2}y\n**\n", (0, b"2:{,2}y\n3:**\n"), BOTH),
			(&[br"-nw", br"^\(x*\)\1\`*\{,2\}"], b"*y\n{,2}y\n", (0, b"2:{,2}y\n"), BOTH),
			(&[br"-nw", br"\(x*\)\1\*\{0,2\}"], b"*y\n{,2}y\n**b\n*\n", (0, b"2:{,2}y\n3:**b\n4:*\n"), BOTH),
			(&[br"-nw", br"\(a*\)\1b*"], b"b\naab\nab\n+b\n", (0, b"1:b\n2:aab\n4:+b\n"), BOTH),
			(&[br"-nw", br"\(x*\)\1\`*"], b"*y\n*\n**y\n", (0, b"2:*\n3:**y\n"), BOTH),
		];
		assert_rows("grep", rows).await;
	}

	/// A row of the tests below: the arguments, the standard input, the status
	/// and the standard output GNU gives, and the locales GNU was measured in.
	#[cfg(all(unix, any(feature = "util.grep", feature = "util.nl")))]
	type Row<'a> = (&'a [&'a [u8]], &'a [u8], (i32, &'a [u8]), &'a [&'a str]);

	/// Runs each row with `program` in each locale it names, and fails with
	/// every row whose answer is not GNU's.
	#[cfg(all(unix, any(feature = "util.grep", feature = "util.nl")))]
	async fn assert_rows(program: &str, rows: &[Row<'_>]) {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt as _};

		let mut differ = Vec::new();
		for &(args, stdin, (code, out), locales) in rows {
			let argv: Vec<&OsStr> = std::iter::once(OsStr::new(program))
				.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
				.collect();
			for &locale in locales {
				let (got, got_out, _) = crate::host::run_extra_bytes(
					&argv,
					stdin,
					std::path::Path::new("/"),
					&[("LC_ALL", locale)],
				)
				.await;
				if (got, got_out.as_slice()) != (code, out) {
					let shown: Vec<String> =
						args.iter().map(|arg| format!("'{}'", arg.escape_ascii())).collect();
					differ.push(format!(
						"LC_ALL={locale} {program} {} on \"{}\": ({got}, \"{}\"), GNU ({code}, \"{}\")",
						shown.join(" "),
						stdin.escape_ascii(),
						got_out.escape_ascii(),
						out.escape_ascii(),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} rows differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// GNU nl reads an operator after another one as repeating the repetition,
	/// as glibc nests them: after `` \` `` and the `^` that is text there,
	/// `\{,2\}\{,2\}` numbers the lines `y` and `^y` and not `{,2}y`.
	/// GNU nl 9.7's answers, measured as uid 1000 in each locale a row names.
	/// Regressed: the engine nl compiles with read a brace after a repetition
	/// as text, and refused a `*` there.
	#[cfg(all(unix, feature = "util.nl"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_operator_after_another_repeats_the_repetition() {
		const BOTH: &[&str] = &["C", "C.UTF-8"];
		let rows: &[Row] = &[
			(&[br"-bp\`^\{,2\}\{,2\}y"], b"y\n{,2}y\n^y\n", (0, b"     1\ty\n       {,2}y\n     2\t^y\n"), BOTH),
			(&[br"-bp\`$\{,2\}\{,2\}y"], b"y\n{,2}y\n$y\n", (0, b"     1\ty\n       {,2}y\n     2\t$y\n"), BOTH),
			(&[br"-bpx*\`^\{,2\}\{,2\}y\|[^q]q"], b"y\n{,2}y\naq\n", (0, b"     1\ty\n       {,2}y\n     2\taq\n"), BOTH),
			(&[br"-bpx\{2\}\{2\}y"], b"xxy\nxxxxy\n", (0, b"       xxy\n     1\txxxxy\n"), BOTH),
			(&[br"-bpx\{2\}*y"], b"y\nxxxy\n", (0, b"     1\ty\n     2\txxxy\n"), BOTH),
		];
		assert_rows("nl", rows).await;
	}
}
