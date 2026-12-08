//! The shell's locale, as the utility builtins see it.
//!
//! Locale categories are read per invocation from the *shell's* environment
//! (`LC_ALL`, then the category, then `LANG`): uucore's i18n getters read the
//! host process environment once and cache it, which would ignore
//! `LC_ALL=C sort` at the prompt. Nothing here calls `setlocale`, which would
//! change the C locale of the whole host process.
//!
//! Used by `sort` and `comm` (collation), `sort` (numerics), `uniq`, `date`,
//! `du`, `df`, `env`, `fold`, `column` (tree art), `grep` (bytes or
//! characters, case-insensitive matching and letter classes), and `sed`
//! (case-insensitive matching).

#![allow(dead_code, reason = "each utility uses a subset")]

use std::sync::{Arc, LazyLock};

use foldhash::HashMap;
use icu_collator::{
	CollatorBorrowed,
	options::{AlternateHandling, CollatorOptions, Strength},
};
use icu_decimal::provider::{Baked, DecimalSymbolsV1};
use icu_locale_core::Locale;
use icu_provider::{DataIdentifierBorrowed, DataLocale, DataProvider, DataRequest};
use parking_lot::Mutex;

use crate::host::Host;

/// The shell's value for locale category `category` (`"LC_CTYPE"`, …):
/// `LC_ALL`, then the category, then `LANG`, with empty values treated as
/// unset (POSIX). `None` means the C locale.
pub(crate) fn shell_locale<'h>(host: &'h Host, category: &str) -> Option<&'h str> {
	["LC_ALL", category, "LANG"]
		.into_iter()
		.find_map(|key| host.var(key).filter(|value| !value.is_empty()))
}

/// Whether a `language_TERRITORY[.codeset][@modifier]` name has a UTF-8
/// codeset (`C.UTF-8` included), or is that codeset alone (`UTF-8`), as some
/// systems name a UTF-8 `LC_CTYPE`.
pub(crate) fn codeset_is_utf8(name: &str) -> bool {
	let name = name.split('@').next().unwrap_or(name);
	let codeset = name.split_once('.').map_or(name, |(_, codeset)| codeset);
	codeset.eq_ignore_ascii_case("utf-8") || codeset.eq_ignore_ascii_case("utf8")
}

/// Whether the shell's `LC_CTYPE` is a UTF-8 locale the system can load: the
/// multibyte character rules GNU utilities switch on after `setlocale`.
pub(crate) fn ctype_is_utf8(host: &Host) -> bool {
	let Some(name) = shell_locale(host, "LC_CTYPE") else {
		return false;
	};
	#[cfg(unix)]
	if !locale_loadable(name, libc::LC_CTYPE_MASK) {
		return false;
	}
	codeset_is_utf8(name)
}

/// Whether the shell's locale is a UTF-8 one as GNU grep reads it. GNU sets
/// its locale once with `setlocale(LC_ALL, "")`, which changes nothing when
/// any category the environment names fails to load: the process then stays
/// in the C locale whatever `LC_CTYPE` names.
pub(crate) fn locale_is_utf8(host: &Host) -> bool {
	if !ctype_is_utf8(host) {
		return false;
	}
	// A shell-only LOCPATH may contain locales the process cannot probe.
	#[cfg(unix)]
	if !newlocale_searches_shells_locpath(&|key| host.var(key)) {
		return true;
	}
	named_categories_load(|key| host.var(key))
}

/// The categories `setlocale(LC_ALL, "")` loads, with their `newlocale` masks.
#[cfg(unix)]
const LOCALE_CATEGORIES: &[(&str, libc::c_int)] = &[
	("LC_CTYPE", libc::LC_CTYPE_MASK),
	("LC_NUMERIC", libc::LC_NUMERIC_MASK),
	("LC_TIME", libc::LC_TIME_MASK),
	("LC_COLLATE", libc::LC_COLLATE_MASK),
	("LC_MONETARY", libc::LC_MONETARY_MASK),
	("LC_MESSAGES", libc::LC_MESSAGES_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_PAPER", libc::LC_PAPER_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_NAME", libc::LC_NAME_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_ADDRESS", libc::LC_ADDRESS_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_TELEPHONE", libc::LC_TELEPHONE_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_MEASUREMENT", libc::LC_MEASUREMENT_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_IDENTIFICATION", libc::LC_IDENTIFICATION_MASK),
];

/// Whether every named category loads through the process's `LOCPATH`.
/// Categories naming one locale share one `newlocale` call.
#[cfg(unix)]
fn named_categories_load<'v>(var: impl Fn(&str) -> Option<&'v str>) -> bool {
	let mut groups: [(&str, libc::c_int); LOCALE_CATEGORIES.len()] = [("", 0); LOCALE_CATEGORIES.len()];
	let mut used = 0;
	for &(category, mask) in LOCALE_CATEGORIES {
		let Some(name) = ["LC_ALL", category, "LANG"].into_iter().find_map(|key| var(key).filter(|value| !value.is_empty())) else {
			continue;
		};
		match groups[..used].iter_mut().find(|(group, _)| *group == name) {
			Some((_, masks)) => *masks |= mask,
			None => {
				groups[used] = (name, mask);
				used += 1;
			},
		}
	}
	groups[..used].iter().all(|&(name, mask)| locale_loadable(name, mask))
}

/// Whether the shell's `LOCPATH` is the one `newlocale` searches (the
/// process's). Only glibc reads `LOCPATH`.
#[cfg(unix)]
fn newlocale_searches_shells_locpath<'v>(var: &impl Fn(&str) -> Option<&'v str>) -> bool {
	if !cfg!(all(target_os = "linux", target_env = "gnu")) {
		return true;
	}
	let process = std::env::var_os("LOCPATH").filter(|path| !path.is_empty());
	let shell = var("LOCPATH").filter(|path| !path.is_empty());
	shell.map(std::ffi::OsStr::new) == process.as_deref()
}

/// Windows has no system locale to load.
#[cfg(not(unix))]
fn named_categories_load<'v>(_: impl Fn(&str) -> Option<&'v str>) -> bool {
	true
}

/// Whether a GNU utility started with the environment `var` reads would run
/// with a UTF-8 `LC_CTYPE`, for a caller with no [`Host`] (pi-shell's
/// `timeout` and `nohup`; a caller with one asks [`locale_is_utf8`]).
///
/// The utility's `setlocale(LC_ALL, "")` takes each category from `LC_ALL`,
/// then the category's own variable, then `LANG`, and fails as a whole when
/// any one of them does not load, leaving the C locale: coreutils 9.4
/// quotes `'…'` under `LC_CTYPE=C.UTF-8 LC_TIME=xx_YY.UTF-8` (no such
/// locale). Otherwise the answer is whether the `LC_CTYPE` name has a UTF-8
/// codeset.
///
/// The locales load through the process's own `LOCPATH`, not a different
/// one supplied by `var`. All named categories are checked even where those
/// paths differ; changing the process environment to probe another path
/// would affect every other thread.
pub fn ctype_is_utf8_in<'v>(var: impl Fn(&str) -> Option<&'v str>) -> bool {
	let named = |category: &str| {
		["LC_ALL", category, "LANG"]
			.into_iter()
			.find_map(|key| var(key).filter(|value| !value.is_empty()))
	};
	let Some(ctype) = named("LC_CTYPE") else {
		return false;
	};
	codeset_is_utf8(ctype) && named_categories_load(var)
}

/// `name` quoted for a diagnostic as GNU's `quote` (quotearg's
/// `locale_quoting_style`) quotes it, `utf8` being whether the utility's
/// locale is UTF-8 ([`locale_is_utf8`] for a caller with a [`Host`],
/// [`ctype_is_utf8_in`] for one with an environment), as coreutils' `env`
/// and `timeout` and findutils' `find` print a command they could not run:
/// `‘name’` in UTF-8, `'name'` otherwise (the C locale, where a `'` in the
/// name is `\'`). A backslash is `\\`; a character that is not printable in
/// the locale is a C escape (`\t`, `\n`, …) or the octal escapes of its
/// bytes (`\303\251` for `é` in the C locale).
pub fn gnu_quote(utf8: bool, name: &str) -> String {
	gnu_quote_bytes(utf8, name.as_bytes())
}

/// [`gnu_quote`] for a Unix filename that may contain invalid UTF-8:
/// each invalid byte keeps its value as an octal escape.
pub fn gnu_quote_bytes(utf8: bool, name: &[u8]) -> String {
	use std::fmt::Write as _;

	let (open, close) = if utf8 { ('‘', '’') } else { ('\'', '\'') };
	let mut out = String::with_capacity(name.len() + open.len_utf8() + close.len_utf8());
	out.push(open);
	for chunk in name.utf8_chunks() {
		for c in chunk.valid().chars() {
			match c {
				'\\' => out.push_str("\\\\"),
				'\'' if !utf8 => out.push_str("\\'"),
				c if printable(c, utf8) => out.push(c),
				c => escape(&mut out, c),
			}
		}
		for byte in chunk.invalid() {
			let _ = write!(out, "\\{byte:03o}");
		}
	}
	out.push(close);
	out
}

/// `name` quoted as GNU's `quoteaf` (quotearg's
/// `shell_escape_always_quoting_style`) quotes it, `utf8` as for
/// [`gnu_quote`], as coreutils' `nohup` prints a command it could not run:
/// a word a shell reads back as `name`. `'name'`, with a `'` as `'\''` and a
/// character not printable in the locale as `$'\t'`, `$'\303\251'`, …;
/// but `"name"` for a name holding a `'` whose characters are all safe in
/// both C and shell double quotes (`"it's"`).
pub fn gnu_quote_shell(utf8: bool, name: &str) -> String {
	gnu_quote_shell_bytes(utf8, name.as_bytes())
}

/// [`gnu_quote_shell`] for a Unix filename that may contain invalid UTF-8:
/// each invalid byte keeps its value inside a shell octal escape.
pub fn gnu_quote_shell_bytes(utf8: bool, name: &[u8]) -> String {
	use std::fmt::Write as _;

	let safe = |c: char| {
		c.is_ascii_alphanumeric() || "%+,-./:]_@'".contains(c) || (!c.is_ascii() && printable(c, utf8))
	};
	if name.contains(&b'\'')
		&& let Ok(name) = std::str::from_utf8(name)
		&& name.chars().all(safe)
	{
		return format!("\"{name}\"");
	}
	let mut out = String::with_capacity(name.len() + 2);
	out.push('\'');
	// Inside a `$'…'` of escapes, closed (and the quotes reopened) at the
	// next printable character.
	let mut escaping = false;
	for chunk in name.utf8_chunks() {
		for c in chunk.valid().chars() {
			if printable(c, utf8) {
				if escaping {
					out.push_str("''");
					escaping = false;
				}
				if c == '\'' {
					out.push_str("'\\''");
				} else {
					out.push(c);
				}
			} else {
				if !escaping {
					out.push_str("'$'");
					escaping = true;
				}
				escape(&mut out, c);
			}
		}
		if !chunk.invalid().is_empty() {
			if !escaping {
				out.push_str("'$'");
				escaping = true;
			}
			for byte in chunk.invalid() {
				let _ = write!(out, "\\{byte:03o}");
			}
		}
	}
	out.push('\'');
	out
}

/// Whether quotearg prints `c` as itself: printable ASCII, or in a UTF-8
/// locale any character but a control.
fn printable(c: char, utf8: bool) -> bool {
	if c.is_ascii() {
		(' '..='~').contains(&c)
	} else {
		utf8 && !c.is_control()
	}
}

/// quotearg's backslash escape of the unprintable `c`: a C escape, else the
/// octal escape of each of its bytes.
fn escape(out: &mut String, c: char) {
	use std::fmt::Write as _;
	let letter = match c {
		'\x07' => Some('a'),
		'\x08' => Some('b'),
		'\x0c' => Some('f'),
		'\n' => Some('n'),
		'\r' => Some('r'),
		'\t' => Some('t'),
		'\x0b' => Some('v'),
		_ => None,
	};
	if let Some(letter) = letter {
		out.push('\\');
		out.push(letter);
		return;
	}
	let mut bytes = [0; 4];
	for byte in c.encode_utf8(&mut bytes).bytes() {
		let _ = write!(out, "\\{byte:03o}");
	}
}

/// Parses a locale name the way uucore parses the process one:
/// `language_TERRITORY[.codeset][@modifier]` becomes a BCP 47 locale plus
/// whether the codeset is UTF-8. `None` means the C locale: C/POSIX, or a name
/// ICU cannot read.
pub(crate) fn parse_locale_name(name: &str) -> Option<(Locale, bool)> {
	let language = name
		.split(['.', '@'])
		.next()
		.filter(|language| !matches!(*language, "C" | "POSIX"))?;
	let locale = Locale::try_from_str(&language.replace('_', "-"))
		.ok()
		.filter(|locale| *locale != Locale::UNKNOWN)?;
	Some((locale, codeset_is_utf8(name)))
}

/// Collators built so far, by locale. Building one resolves the locale's
/// tailoring through ICU's fallback chain, which repeated calls skip. `None`
/// records a locale ICU could not build a collator for.
static COLLATORS: LazyLock<Mutex<HashMap<Locale, Option<Arc<CollatorBorrowed<'static>>>>>> =
	LazyLock::new(Default::default);

/// The collator for the shell's `LC_COLLATE`, or `None` to compare text by
/// bytes: the locale must be UTF-8 (uucore's rule) and loadable by the system
/// (GNU falls back to byte order otherwise). `sort` orders lines with it and
/// `comm` merges with it, so `sort | comm` agree in every locale.
pub(crate) fn shell_collator(host: &Host) -> Option<Arc<CollatorBorrowed<'static>>> {
	let (locale, utf8) = parse_locale_name(shell_locale(host, "LC_COLLATE")?)?;
	if !utf8 || collation_locale_failed(host) {
		return None;
	}
	COLLATORS
		.lock()
		.entry(locale)
		.or_insert_with_key(|locale| {
			// Shift punctuation behind letters, but retain its quaternary
			// distinctions for `-u` and `-c` instead of treating paths as equal.
			let mut options = CollatorOptions::default();
			options.alternate_handling = Some(AlternateHandling::Shifted);
			options.strength = Some(Strength::Quaternary);
			CollatorBorrowed::try_new(locale.into(), options)
				.ok()
				.map(Arc::new)
		})
		.clone()
}

/// Whether the shell names an `LC_COLLATE` locale the system cannot load:
/// GNU's "failed to set locale", after which text compares by bytes.
#[cfg(unix)]
pub(crate) fn collation_locale_failed(host: &Host) -> bool {
	shell_locale(host, "LC_COLLATE")
		.is_some_and(|locale| !locale_loadable(locale, libc::LC_COLLATE_MASK))
}

/// Windows has no system locale to load; `LC_ALL=missing` stands in for an
/// unloadable one.
#[cfg(not(unix))]
pub(crate) fn collation_locale_failed(host: &Host) -> bool {
	host.var("LC_ALL") == Some("missing")
}

/// Whether the system can load `locale` for the categories in `mask`, probed
/// with `newlocale` rather than `setlocale`, which would change the C locale
/// of the whole host process.
#[cfg(unix)]
pub(crate) fn locale_loadable(locale: &str, mask: libc::c_int) -> bool {
	// `newlocale` reads a name with `;` as `CATEGORY=name` pairs, copying it
	// onto the stack first: no single locale is named that way.
	if locale.contains(';') {
		return false;
	}
	let Ok(locale) = std::ffi::CString::new(locale) else {
		return false;
	};
	// SAFETY: `locale` is a valid NUL-terminated string; a non-null result is
	// a fresh locale object owned here and freed immediately.
	unsafe {
		let handle = libc::newlocale(mask, locale.as_ptr(), std::ptr::null_mut());
		if handle.is_null() {
			return false;
		}
		libc::freelocale(handle);
	}
	true
}

/// Single-byte decimal point and thousands separator of a numeric locale.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NumericSymbols {
	pub decimal_point: u8,
	/// `None` when the locale groups digits with no separator or with a
	/// multibyte one (GNU ignores those too).
	pub thousands_sep: Option<u8>,
}

impl NumericSymbols {
	/// The C locale: `.` and no grouping.
	pub const C: Self = Self { decimal_point: b'.', thousands_sep: None };
}

/// Decimal point and thousands separator for the shell's `LC_NUMERIC`, from
/// ICU's CLDR data for that locale (the data uucore reads for the process
/// locale). C rules apply when it names C, or on Unix a locale the system
/// cannot load (GNU's fallback); Windows has no system locale to probe, so any
/// locale ICU parses uses its CLDR rules.
pub(crate) fn numeric_symbols(host: &Host) -> NumericSymbols {
	let Some(name) = shell_locale(host, "LC_NUMERIC") else {
		return NumericSymbols::C;
	};
	let Some((locale, utf8)) = parse_locale_name(name) else {
		return NumericSymbols::C;
	};
	#[cfg(unix)]
	if !locale_loadable(name, libc::LC_NUMERIC_MASK) {
		return NumericSymbols::C;
	}
	let data_locale = DataLocale::from(&locale);
	let request = DataRequest {
		id:       DataIdentifierBorrowed::for_locale(&data_locale),
		metadata: Default::default(),
	};
	let Ok(response) = DataProvider::<DecimalSymbolsV1>::load(&Baked, request) else {
		return NumericSymbols::C;
	};
	let symbols = response.payload.get();
	NumericSymbols {
		decimal_point: match symbols.decimal_separator().as_bytes().first() {
			Some(b',') => b',',
			_ => b'.',
		},
		// Upstream GNU coreutils ignore multibyte thousands separators
		// (FIXME in C source). We keep the same single-byte behavior.
		thousands_sep: match symbols.grouping_separator().as_bytes() {
			[b] => Some(*b),
			// ICU returns NBSP as UTF-8 (0xC2 0xA0). In non-UTF8 locales like
			// ISO-8859-1, the input byte is 0xA0, so map it to a single byte.
			[0xc2, 0xa0] if !utf8 => Some(0xa0),
			_ => None,
		},
	}
}

#[cfg(test)]
mod tests {
	use super::codeset_is_utf8;

	/// A locale name is UTF-8 by its codeset (`C.UTF-8`, `en_US.utf8@euro`),
	/// or by being that codeset alone (`LC_CTYPE=UTF-8`).
	/// Failure mode: a codeset-only name read as no UTF-8, so `grep` would
	/// read bytes in a UTF-8 locale.
	#[test]
	fn a_codeset_only_name_of_utf8_is_utf8() {
		for name in ["C.UTF-8", "en_US.utf8@euro", "UTF-8", "utf8"] {
			assert!(codeset_is_utf8(name), "{name}");
		}
		for name in ["en_US", "en_US.ISO-8859-1", "de_DE@euro"] {
			assert!(!codeset_is_utf8(name), "{name}");
		}
	}

	/// `grep` stays in the C locale when any category the shell names cannot
	/// load, as GNU's `setlocale(LC_ALL, "")` does; `LC_ALL` overrides every
	/// category, and an empty variable is unset. Failure mode: `é` counted as
	/// a letter where GNU grep counts it as two bytes.
	#[cfg(unix)]
	#[test]
	fn an_unloadable_category_leaves_the_c_locale() {
		use super::{locale_is_utf8, locale_loadable};
		use crate::host::Host;

		const MISSING: &str = "xx_YY.UTF-8";
		let ask = |env: &[(&str, &str)]| {
			let (mut host, _) = Host::for_test("probe", "", "/");
			for (key, value) in env {
				host.set_test_var(key, value);
			}
			locale_is_utf8(&host)
		};
		if !ask(&[("LC_ALL", "C.UTF-8")]) || locale_loadable(MISSING, libc::LC_COLLATE_MASK) {
			eprintln!("skipping: needs C.UTF-8 and a C library that refuses {MISSING}");
			return;
		}
		for (env, expected) in [
			(&[("LC_CTYPE", "C.UTF-8")][..], true),
			(&[("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", MISSING)], false),
			(&[("LC_CTYPE", "C.UTF-8"), ("LANG", MISSING)], false),
			(&[("LC_ALL", "C.UTF-8"), ("LC_COLLATE", MISSING)], true),
			(&[("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", "")], true),
		] {
			assert_eq!(ask(env), expected, "{env:?}");
		}
	}
}

/// A UTF-8 locale available on the test platform.
#[cfg(test)]
pub(crate) fn utf8_locale() -> &'static str {
	let name = if cfg!(target_os = "linux") { "C.UTF-8" } else { "en_US.UTF-8" };
	#[cfg(unix)]
	assert!(locale_loadable(name, libc::LC_ALL_MASK), "{name} must be installed for locale tests");
	name
}

#[cfg(all(test, unix))]
mod diagnostic_tests {
	use super::{ctype_is_utf8_in, gnu_quote, gnu_quote_shell, utf8_locale};

	/// `quote` and `quoteaf` as coreutils 9.4 prints a command it could not
	/// run, measured with `/usr/bin/timeout 5 NAME` and `/usr/bin/nohup NAME`
	/// in the C and C.UTF-8 locales: for each name, the C `quote`, the UTF-8
	/// `quote`, and `quoteaf` in C and in UTF-8.
	#[test]
	fn names_are_quoted_as_coreutils_quotes_them() {
		let cases = [
			("plain", "'plain'", "‘plain’", "'plain'", "'plain'"),
			("it's", "'it\\'s'", "‘it's’", "\"it's\"", "\"it's\""),
			("it's\"q", "'it\\'s\"q'", "‘it's\"q’", "'it'\\''s\"q'", "'it'\\''s\"q'"),
			("a b", "'a b'", "‘a b’", "'a b'", "'a b'"),
			("dq\"x", "'dq\"x'", "‘dq\"x’", "'dq\"x'", "'dq\"x'"),
			("d$x", "'d$x'", "‘d$x’", "'d$x'", "'d$x'"),
			("b\\s", "'b\\\\s'", "‘b\\\\s’", "'b\\s'", "'b\\s'"),
			("t\tab", "'t\\tab'", "‘t\\tab’", "'t'$'\\t''ab'", "'t'$'\\t''ab'"),
			("n\nl", "'n\\nl'", "‘n\\nl’", "'n'$'\\n''l'", "'n'$'\\n''l'"),
			("é", "'\\303\\251'", "‘é’", "''$'\\303\\251'", "'é'"),
		];
		for (name, quote_c, quote_utf8, shell_c, shell_utf8) in cases {
			let got = (
				gnu_quote(false, name),
				gnu_quote(true, name),
				gnu_quote_shell(false, name),
				gnu_quote_shell(true, name),
			);
			let want = (quote_c.to_owned(), quote_utf8.to_owned(), shell_c.to_owned(), shell_utf8.to_owned());
			assert_eq!(got, want, "{name:?}");
		}
	}

	/// The environment's `LC_CTYPE` is UTF-8 for a GNU utility only when its
	/// `setlocale(LC_ALL, "")` succeeds: every category's locale loads, else
	/// the utility stays in C. Measured with coreutils 9.4 (`timeout`, `env`,
	/// `nohup`) and findutils 4.9.0 (`find`): `LC_CTYPE=C.UTF-8` alone quotes
	/// `‘…’`, and so does `LC_ALL=C.UTF-8` with a missing `LC_TIME` (`LC_ALL`
	/// names every category); but `'…'` once `LC_TIME`, `LC_MESSAGES` or
	/// `LC_COLLATE` names a locale that does not exist, or `LANG` does and
	/// so stands for the categories left unnamed.
	#[test]
	fn a_category_that_does_not_load_leaves_the_c_locale() {
		const MISSING: &str = "xx_YY.UTF-8";
		let utf8 = utf8_locale();
		let cases: [(&[(&str, &str)], bool); 7] = [
			(&[("LC_CTYPE", utf8)], true),
			(&[("LC_ALL", utf8), ("LC_TIME", MISSING)], true),
			(&[("LC_CTYPE", utf8), ("LC_TIME", MISSING)], false),
			(&[("LC_CTYPE", utf8), ("LC_MESSAGES", MISSING)], false),
			(&[("LANG", utf8), ("LC_COLLATE", MISSING)], false),
			(&[("LANG", MISSING), ("LC_CTYPE", utf8)], false),
			(&[("LC_ALL", ""), ("LC_CTYPE", utf8), ("LC_TIME", "C")], true),
		];
		for (env, utf8) in cases {
			let var = |key: &str| env.iter().find(|(name, _)| *name == key).map(|(_, value)| *value);
			assert_eq!(ctype_is_utf8_in(var), utf8, "{env:?}");
		}
	}

	/// Hostless diagnostics validate every category through the process's
	/// LOCPATH; only Host-based utilities may trust a shell-only path.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[test]
	fn hostless_category_validation_does_not_skip_a_different_locpath() {
		const MISSING: &str = "xx_YY.UTF-8";
		let utf8 = utf8_locale();
		let dir = tempfile::tempdir().unwrap();
		let locpath = dir.path().to_str().unwrap();
		assert_ne!(std::env::var_os("LOCPATH").as_deref(), Some(dir.path().as_os_str()));
		for &(category, mask) in super::LOCALE_CATEGORIES {
			if category == "LC_CTYPE" {
				continue;
			}
			assert!(!super::locale_loadable(MISSING, mask), "{category}");
			let env = [("LC_CTYPE", utf8), (category, MISSING), ("LOCPATH", locpath)];
			let var = |key: &str| env.iter().find(|(name, _)| *name == key).map(|(_, value)| *value);
			assert!(!ctype_is_utf8_in(var), "{category}");
			assert!(ctype_is_utf8_in(|key| if key == "LC_ALL" { Some(utf8) } else { var(key) }));

			let (mut host, _) = crate::host::Host::for_test("probe", "", "/");
			for (key, value) in env {
				host.set_test_var(key, value);
			}
			assert!(super::locale_is_utf8(&host), "shell-only LOCPATH: {category}");
		}
	}
}
