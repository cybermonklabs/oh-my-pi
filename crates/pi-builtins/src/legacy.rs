//! S's readings of a pattern, the release `d4db2228386b` (Cut30): each is the
//! floor of a shape the chain cannot read exactly, and answers as S does by
//! construction, because it is S's own matcher built with S's settings.
//!
//! Shape held here: `grep -iw` (or `-iwE`, `-iwF`) in a multibyte locale that
//! is not UTF-8, where a pattern holds a letter whose upper case takes more
//! bytes than it does ([`crate::locale::ByteLocale::case_fold_lengthens`]).
//! GNU grep's answer there is glibc's own case fold, which no rule per
//! character reproduces; S's is the `regex` crate over the pattern's lossy
//! UTF-8.

use grep_regex::{RegexMatcher, RegexMatcherBuilder};

/// S's `build_matcher` for an extended or fixed pattern list: each pattern is
/// read as lossy UTF-8 (every byte that is not UTF-8 is U+FFFD) and compiled
/// with `-i`, `-w`, `-x` and the line terminator as S set them.
pub(crate) fn matcher(
	patterns: &[Vec<u8>],
	fixed: bool,
	ignore_case: bool,
	whole_line: bool,
	word: bool,
	null_data: bool,
) -> Result<RegexMatcher, String> {
	let mut builder = RegexMatcherBuilder::new();
	builder.case_insensitive(ignore_case).word(word && !whole_line).whole_line(whole_line);
	if null_data {
		builder.line_terminator(Some(b'\0'));
	}
	let texts: Vec<String> = patterns
		.iter()
		.map(|pattern| {
			let text = String::from_utf8_lossy(pattern);
			if fixed { regex::escape(&text) } else { text.into_owned() }
		})
		.collect();
	builder.build_many(&texts).map_err(|error| error.to_string())
}
