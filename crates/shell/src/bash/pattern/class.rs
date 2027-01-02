//! POSIX character classes and collating-symbol names shared by the glob
//! matcher and the ERE engine.

/// POSIX character classes, matched in the C locale.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Class {
	/// `[:ascii:]` (bash globs only; glibc regex rejects it)
	Ascii,
	/// `[:alnum:]`
	Alnum,
	/// `[:alpha:]`
	Alpha,
	/// `[:blank:]`
	Blank,
	/// `[:cntrl:]`
	Cntrl,
	/// `[:digit:]`
	Digit,
	/// `[:graph:]`
	Graph,
	/// `[:lower:]`
	Lower,
	/// `[:print:]`
	Print,
	/// `[:punct:]`
	Punct,
	/// `[:space:]`
	Space,
	/// `[:upper:]`
	Upper,
	/// `[:word:]` (bash globs only; glibc regex rejects it)
	Word,
	/// `[:xdigit:]`
	Xdigit,
}

impl Class {
	/// The class named `name` (the text between `[:` and `:]`).
	pub const fn parse(name: &[u8]) -> Option<Self> {
		Some(match name {
			b"ascii" => Self::Ascii,
			b"alnum" => Self::Alnum,
			b"alpha" => Self::Alpha,
			b"blank" => Self::Blank,
			b"cntrl" => Self::Cntrl,
			b"digit" => Self::Digit,
			b"graph" => Self::Graph,
			b"lower" => Self::Lower,
			b"print" => Self::Print,
			b"punct" => Self::Punct,
			b"space" => Self::Space,
			b"upper" => Self::Upper,
			b"word" => Self::Word,
			b"xdigit" => Self::Xdigit,
			_ => return None,
		})
	}

	/// Whether byte `c` is in the class (C locale: bytes above 0x7f never
	/// are).
	pub const fn matches(self, c: u8) -> bool {
		match self {
			Self::Ascii => c.is_ascii(),
			Self::Alnum => c.is_ascii_alphanumeric(),
			Self::Alpha => c.is_ascii_alphabetic(),
			Self::Blank => c == b' ' || c == b'\t',
			Self::Cntrl => c.is_ascii_control(),
			Self::Digit => c.is_ascii_digit(),
			Self::Graph => c.is_ascii_graphic(),
			Self::Lower => c.is_ascii_lowercase(),
			Self::Print => c.is_ascii_graphic() || c == b' ',
			Self::Punct => c.is_ascii_punctuation(),
			Self::Space => matches!(c, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c),
			Self::Upper => c.is_ascii_uppercase(),
			Self::Word => c.is_ascii_alphanumeric() || c == b'_',
			Self::Xdigit => c.is_ascii_hexdigit(),
		}
	}

	/// Whether character `c` is in the class in a UTF-8 locale; ASCII as
	/// [`Class::matches`], other characters by their Unicode properties
	/// as glibc files them (`digit` and `xdigit` stay ASCII, as glibc's
	/// `iswdigit`; `alnum`, `alpha` and `word` are [`iswalnum`]). zsh's
	/// wide classes use it too.
	pub fn matches_char(self, c: char) -> bool {
		if c.is_ascii() {
			return self.matches(c as u8);
		}
		match self {
			Self::Alnum | Self::Alpha | Self::Word => iswalnum(c),
			Self::Blank => c.is_whitespace() && !matches!(c, '\u{85}' | '\u{2028}' | '\u{2029}'),
			Self::Cntrl => c.is_control(),
			Self::Ascii | Self::Digit | Self::Xdigit => false,
			Self::Graph => !c.is_control() && !c.is_whitespace(),
			Self::Print => !c.is_control(),
			Self::Lower => c.is_lowercase(),
			Self::Punct => !c.is_control() && !c.is_whitespace() && !iswalnum(c),
			Self::Space => c.is_whitespace(),
			Self::Upper => c.is_uppercase(),
		}
	}
}

/// glibc's `iswalnum` in a UTF-8 locale: an alphabetic character (the
/// Unicode `Alphabetic` property) or a decimal digit (`Nd`, the ASCII and
/// the other scripts' digits). Other numeric characters (`²`, `½`, the
/// `No` category) are not alphanumeric, unlike [`char::is_alphanumeric`].
/// glibc's `iswalpha` takes the same characters above ASCII (it files the
/// other scripts' digits under `alpha`, since `iswdigit` is ASCII only):
/// bash 5.3 and zsh 5.9 in C.UTF-8 match `٣` with `[[:alpha:]]`, and `²`
/// with `[[:punct:]]` alone.
pub fn iswalnum(c: char) -> bool {
	let u = u32::from(c);
	c.is_alphabetic()
		|| c.is_ascii_digit()
		|| ND_RANGES.iter().any(|&(lo, hi)| (lo..=hi).contains(&u))
}

/// The non-ASCII decimal digits (Unicode 15.1 `Nd`), in code point ranges.
const ND_RANGES: [(u32, u32); 63] = [
	(0x660, 0x669),
	(0x6f0, 0x6f9),
	(0x7c0, 0x7c9),
	(0x966, 0x96f),
	(0x9e6, 0x9ef),
	(0xa66, 0xa6f),
	(0xae6, 0xaef),
	(0xb66, 0xb6f),
	(0xbe6, 0xbef),
	(0xc66, 0xc6f),
	(0xce6, 0xcef),
	(0xd66, 0xd6f),
	(0xde6, 0xdef),
	(0xe50, 0xe59),
	(0xed0, 0xed9),
	(0xf20, 0xf29),
	(0x1040, 0x1049),
	(0x1090, 0x1099),
	(0x17e0, 0x17e9),
	(0x1810, 0x1819),
	(0x1946, 0x194f),
	(0x19d0, 0x19d9),
	(0x1a80, 0x1a89),
	(0x1a90, 0x1a99),
	(0x1b50, 0x1b59),
	(0x1bb0, 0x1bb9),
	(0x1c40, 0x1c49),
	(0x1c50, 0x1c59),
	(0xa620, 0xa629),
	(0xa8d0, 0xa8d9),
	(0xa900, 0xa909),
	(0xa9d0, 0xa9d9),
	(0xa9f0, 0xa9f9),
	(0xaa50, 0xaa59),
	(0xabf0, 0xabf9),
	(0xff10, 0xff19),
	(0x104a0, 0x104a9),
	(0x10d30, 0x10d39),
	(0x11066, 0x1106f),
	(0x110f0, 0x110f9),
	(0x11136, 0x1113f),
	(0x111d0, 0x111d9),
	(0x112f0, 0x112f9),
	(0x11450, 0x11459),
	(0x114d0, 0x114d9),
	(0x11650, 0x11659),
	(0x116c0, 0x116c9),
	(0x11730, 0x11739),
	(0x118e0, 0x118e9),
	(0x11950, 0x11959),
	(0x11c50, 0x11c59),
	(0x11d50, 0x11d59),
	(0x11da0, 0x11da9),
	(0x11f50, 0x11f59),
	(0x16a60, 0x16a69),
	(0x16ac0, 0x16ac9),
	(0x16b50, 0x16b59),
	(0x1d7ce, 0x1d7ff),
	(0x1e140, 0x1e149),
	(0x1e2f0, 0x1e2f9),
	(0x1e4f0, 0x1e4f9),
	(0x1e950, 0x1e959),
	(0x1fbf0, 0x1fbf9),
];

/// bash's `collsym` table lookup: the byte a collating-symbol name such as
/// `space` or `hyphen` stands for (`posix_collsyms`, lib/glob/collsyms.h).
/// Single characters are not in the table.
pub fn collsym(name: &[u8]) -> Option<u8> {
	COLLSYMS
		.iter()
		.find(|(n, _)| n.as_bytes() == name)
		.map(|&(_, code)| code)
}

/// bash's `posix_collsyms` (lib/glob/collsyms.h).
const COLLSYMS: &[(&str, u8)] = &[
	("NUL", 0),
	("SOH", 1),
	("STX", 2),
	("ETX", 3),
	("EOT", 4),
	("ENQ", 5),
	("ACK", 6),
	("alert", 7),
	("BS", 8),
	("backspace", 8),
	("HT", 9),
	("tab", 9),
	("LF", 10),
	("newline", 10),
	("VT", 11),
	("vertical-tab", 11),
	("FF", 12),
	("form-feed", 12),
	("CR", 13),
	("carriage-return", 13),
	("SO", 14),
	("SI", 15),
	("DLE", 16),
	("DC1", 17),
	("DC2", 18),
	("DC3", 19),
	("DC4", 20),
	("NAK", 21),
	("SYN", 22),
	("ETB", 23),
	("CAN", 24),
	("EM", 25),
	("SUB", 26),
	("ESC", 27),
	("IS4", 28),
	("FS", 28),
	("IS3", 29),
	("GS", 29),
	("IS2", 30),
	("RS", 30),
	("IS1", 31),
	("US", 31),
	("space", b' '),
	("exclamation-mark", b'!'),
	("quotation-mark", b'"'),
	("number-sign", b'#'),
	("dollar-sign", b'$'),
	("percent-sign", b'%'),
	("ampersand", b'&'),
	("apostrophe", b'\''),
	("left-parenthesis", b'('),
	("right-parenthesis", b')'),
	("asterisk", b'*'),
	("plus-sign", b'+'),
	("comma", b','),
	("hyphen", b'-'),
	("hyphen-minus", b'-'),
	("minus", b'-'),
	("dash", b'-'),
	("period", b'.'),
	("full-stop", b'.'),
	("slash", b'/'),
	("solidus", b'/'),
	("zero", b'0'),
	("one", b'1'),
	("two", b'2'),
	("three", b'3'),
	("four", b'4'),
	("five", b'5'),
	("six", b'6'),
	("seven", b'7'),
	("eight", b'8'),
	("nine", b'9'),
	("colon", b':'),
	("semicolon", b';'),
	("less-than-sign", b'<'),
	("equals-sign", b'='),
	("greater-than-sign", b'>'),
	("question-mark", b'?'),
	("commercial-at", b'@'),
	("left-square-bracket", b'['),
	("backslash", b'\\'),
	("reverse-solidus", b'\\'),
	("right-square-bracket", b']'),
	("circumflex", b'^'),
	("circumflex-accent", b'^'),
	("underscore", b'_'),
	("grave-accent", b'`'),
	("left-brace", b'{'),
	("left-curly-bracket", b'{'),
	("vertical-line", b'|'),
	("right-brace", b'}'),
	("right-curly-bracket", b'}'),
	("tilde", b'~'),
	("DEL", 0x7f),
];
