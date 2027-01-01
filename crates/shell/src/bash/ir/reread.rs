//! Which `$( )`, `${ }` and `<( )` bash's brace expansion parses again.
//!
//! Under `set -v` bash echoes the here-documents of a substitution each
//! time it parses the substitution's text again (`xparse_dolparen`, through
//! `extract_command_subst`), not only as it runs it. Brace expansion is one
//! such scan: each word with a `{` anywhere in its text goes through
//! `brace_expand` (braces.c:104) before any word of the command expands,
//! and its `brace_gobbler` (braces.c:638) steps over every substitution it
//! meets by parsing it. [`brace_passes`] replays those scans over the
//! word's source text.

/// A `$(…)`, `${ …;}`/`${|…;}` or `<(…)`/`>(…)` in a word's text: from its
/// `$`, `<` or `>` to one past its closing delimiter.
#[derive(Clone, Copy, Debug)]
pub(super) struct Sub {
	pub lo: usize,
	pub hi: usize,
}

/// The substitutions of `subs` (indices) that bash's brace expansion of
/// word text `src` parses, in the order it parses them; one may come more
/// than once.
pub(super) fn brace_passes(src: &[u8], subs: &[Sub]) -> Vec<usize> {
	let mut scan = Scan { src, subs, passes: Vec::new() };
	scan.expand(0, src.len());
	scan.passes
}

/// What a brace body holds (`brace_gobbler`'s `btype`).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Btype {
	None,
	Comma,
	Seq,
}

struct Scan<'a> {
	src:    &'a [u8],
	subs:   &'a [Sub],
	passes: Vec<usize>,
}

/// bash's `brace_whitespace`: a blank, a newline or the end.
const fn blank(c: u8) -> bool {
	matches!(c, 0 | b' ' | b'\t' | b'\n')
}

impl Scan<'_> {
	/// The byte at `i` of text ending at `end`; NUL past it.
	const fn at(&self, i: usize, end: usize) -> u8 {
		if i < end { self.src[i] } else { 0 }
	}

	/// Step over the substitution starting at `*i` as `extract_command_subst`
	/// does, recording its parse; `false` when it runs past `end`. One not
	/// in [`Self::subs`] (a `$((`, which bash parses as a command too and
	/// finds no here-document in, or one in text the syntax tree keeps
	/// raw) is skipped to its closing `)` or `}` by counting those.
	fn step_over(&mut self, i: &mut usize, end: usize) -> bool {
		if let Some(k) = self.subs.iter().position(|s| s.lo == *i) {
			self.passes.push(k);
			*i = self.subs[k].hi;
		} else {
			let (open, close) = if self.at(*i + 1, end) == b'{' {
				(b'{', b'}')
			} else {
				(b'(', b')')
			};
			let mut depth = 0usize;
			let mut j = *i + 1;
			while j < end {
				let c = self.src[j];
				if c == open {
					depth += 1;
				} else if c == close {
					depth = depth.saturating_sub(1);
					if depth == 0 {
						break;
					}
				}
				j += 1;
			}
			*i = j + 1;
		}
		*i <= end
	}

	/// `brace_gobbler` over the text `src[base..end]` from `*i`: the byte it
	/// stopped at (`satisfy` unquoted at the top level, or 0 at the end) and
	/// the kind of brace body it saw.
	fn gobble(&mut self, i: &mut usize, base: usize, end: usize, satisfy: u8) -> (u8, Btype) {
		let (mut level, mut quoted, mut pass_next) = (0u32, 0u8, false);
		let mut btype = Btype::None;
		let mut commas = u32::from(satisfy != b'}');
		while *i < end {
			let c = self.src[*i];
			if pass_next {
				pass_next = false;
				*i += 1;
				continue;
			}
			if c == b'\\' && matches!(quoted, 0 | b'"' | b'`') {
				pass_next = true;
				*i += 1;
				continue;
			}
			// `${…}` reads as `\{…`; a `${ …;}` is parsed and stepped over.
			if c == b'$' && self.at(*i + 1, end) == b'{' && quoted != b'\'' {
				if matches!(self.at(*i + 2, end), b' ' | b'\t' | b'\n' | b'|') {
					if !self.step_over(i, end) {
						*i = end;
						return (0, btype);
					}
					continue;
				}
				pass_next = true;
				*i += 1;
				if quoted == 0 {
					level += 1;
				}
				continue;
			}
			if quoted != 0 {
				if c == quoted {
					quoted = 0;
				}
				// A `$(` in double quotes is parsed and stepped over.
				if quoted == b'"' && c == b'$' && self.at(*i + 1, end) == b'(' {
					if !self.step_over(i, end) {
						*i = end;
						return (0, btype);
					}
					continue;
				}
				*i += 1;
				continue;
			}
			if matches!(c, b'"' | b'\'' | b'`') {
				quoted = c;
				*i += 1;
				continue;
			}
			if matches!(c, b'$' | b'<' | b'>') && self.at(*i + 1, end) == b'(' {
				if !self.step_over(i, end) {
					*i = end;
					return (0, btype);
				}
				continue;
			}
			if c == satisfy && level == 0 && commas > 0 {
				// An open brace between blanks, or before a close brace after
				// a blank, opens nothing.
				if c == b'{'
					&& (*i == base || blank(self.src[*i - 1]))
					&& (blank(self.at(*i + 1, end)) || self.at(*i + 1, end) == b'}')
				{
					*i += 1;
					continue;
				}
				return (c, btype);
			}
			if c == b'{' {
				level += 1;
			} else if c == b'}' && level > 0 {
				level -= 1;
			} else if satisfy == b'}' && c == b',' && level == 0 {
				btype = Btype::Comma;
				commas += 1;
			} else if satisfy == b'}'
				&& c == b'.'
				&& self.at(*i + 1, end) == b'.'
				&& self.at(*i + 2, end) != satisfy
				&& level == 0
				&& btype == Btype::None
			{
				btype = Btype::Seq;
				commas += 1;
			}
			*i += 1;
		}
		(0, btype)
	}

	/// `valid_seqterm` of the body `src[start..close]` (`src[close]` is its
	/// `}`).
	fn valid_seqterm(&self, start: usize, close: usize, end: usize) -> bool {
		let body = &self.src[start..close];
		let Some(dots) = body.windows(2).position(|w| w == b"..") else {
			return false;
		};
		let rhs = start + dots + 2;
		let (l0, l1) = (self.at(start, end), self.at(start + 1, end));
		let (r0, r1) = (self.at(rhs, end), self.at(rhs + 1, end));
		if l0 == b'.' || r0 == b'}' {
			return false;
		}
		let int =
			|a: u8, b: u8| a.is_ascii_digit() || (matches!(a, b'+' | b'-') && b.is_ascii_digit());
		let lhs_t = if int(l0, l1) {
			1
		} else if l0.is_ascii_alphabetic() && l1 == b'.' {
			2
		} else {
			0
		};
		let rhs_t = if int(r0, r1) {
			1
		} else if r0.is_ascii_alphabetic() && matches!(r1, b'}' | b'.') {
			2
		} else {
			0
		};
		lhs_t != 0 && lhs_t == rhs_t
	}

	/// `brace_expand` of the text `src[lo..hi]`.
	fn expand(&mut self, lo: usize, hi: usize) {
		let mut i = lo;
		let mut c;
		loop {
			c = self.gobble(&mut i, lo, hi, b'{').0;
			if i >= hi || c == 0 {
				break;
			}
			// Whether `c` opens a brace expression: its body must close and,
			// as a sequence, be a valid one.
			let start = i + 1;
			let mut j = start;
			let (close, etype) = self.gobble(&mut j, lo, hi, b'}');
			let valid = close != 0 && (etype != Btype::Seq || self.valid_seqterm(start, j, hi));
			if valid {
				break;
			}
			i += 1;
		}
		if c != b'{' || i >= hi {
			return;
		}
		i += 1;
		let start = i;
		let (close, etype) = self.gobble(&mut i, lo, hi, b'}');
		if close == 0 {
			return;
		}
		let mut j = start;
		let mut comma = false;
		while j < i {
			if self.src[j] == b'\\' {
				j += 2;
				continue;
			}
			if self.src[j] == b',' && etype == Btype::Comma {
				comma = true;
				break;
			}
			j += 1;
		}
		if comma || etype != Btype::Seq {
			self.amble(start, i);
		}
		if i + 1 < hi {
			self.expand(i + 1, hi);
		}
	}

	/// `expand_amble` of the body `src[lo..hi]`: each comma-separated part
	/// brace-expanded in turn.
	fn amble(&mut self, lo: usize, hi: usize) {
		let mut i = lo;
		let mut start = lo;
		loop {
			let c = self.gobble(&mut i, lo, hi, b',').0;
			self.expand(start, i.min(hi));
			if c == 0 {
				break;
			}
			i += 1;
			start = i;
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The passes over the substitutions of `src`, each written `$(D)`.
	fn passes(src: &str) -> Vec<usize> {
		let b = src.as_bytes();
		let subs: Vec<Sub> = b
			.windows(4)
			.enumerate()
			.filter(|(_, w)| *w == b"$(D)")
			.map(|(lo, _)| Sub { lo, hi: lo + 4 })
			.collect();
		brace_passes(b, &subs)
	}

	#[test]
	fn brace_expansion_scans_a_substitution_as_bash_does() {
		// Once through a word with no brace expression.
		assert_eq!(passes("${u:-$(D)}"), [0]);
		assert_eq!(passes("\"${u:-$(D)}\""), [0]);
		// After a `{` that opens nothing, the rest is scanned again.
		assert_eq!(passes("x{$(D)"), [0, 0]);
		// The postamble once; none in single quotes.
		assert_eq!(passes("{a,b}$(D)"), [0]);
		assert_eq!(passes("{a,b}'$(D)'"), Vec::<usize>::new());
		// In the body: the close check, the body scan, the split, the part.
		assert_eq!(passes("{a,$(D)}"), [0, 0, 0, 0]);
		// Two substitutions in order.
		assert_eq!(passes("x{$(D)$(D)"), [0, 1, 0, 1]);
		// A `${ }` not among the substitutions (in text the tree keeps raw)
		// is stepped over by its braces, a `)` in it closing nothing.
		assert_eq!(passes("\"${x:${ case x in x) :;; esac; }:$(D)}\""), [0]);
	}
}
