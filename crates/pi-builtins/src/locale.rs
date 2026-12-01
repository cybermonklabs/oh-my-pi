//! The shell's locale, as the utility builtins see it.
//!
//! Locale categories are read per invocation from the *shell's* environment
//! (`LC_ALL`, then the category, then `LANG`): uucore's i18n getters read the
//! host process environment once and cache it, which would ignore
//! `LC_ALL=C sort` at the prompt. Nothing here calls `setlocale`, which would
//! change the C locale of the whole host process.
//!
//! Used by `sort` and `comm` (collation), `sort` (numerics), `uniq`, `date`,
//! `du`, `df`, `env`, and `fold`, and by `env`, `find` and the shell's
//! `timeout` and `nohup` to quote the name of a command they cannot run,
//! and by `find` to quote a `-newerXY` date it cannot read.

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
use xutf::{GeneralCategory, Ucd};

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
/// codeset (`C.UTF-8` included).
pub(crate) fn codeset_is_utf8(name: &str) -> bool {
	name.split(['.', '@']).nth(1).is_some_and(|codeset| {
		codeset.eq_ignore_ascii_case("utf-8") || codeset.eq_ignore_ascii_case("utf8")
	})
}

/// The categories a locale environment names, with the mask `newlocale`
/// knows each by: the six POSIX ones and, on Linux, the six glibc adds. A
/// utility's `setlocale(LC_ALL, "")` has to load every one of them.
#[cfg(unix)]
const LOCALE_CATEGORIES: &[(&str, libc::c_int)] = &[
	("LC_CTYPE", libc::LC_CTYPE_MASK),
	("LC_NUMERIC", libc::LC_NUMERIC_MASK),
	("LC_TIME", libc::LC_TIME_MASK),
	("LC_COLLATE", libc::LC_COLLATE_MASK),
	("LC_MONETARY", libc::LC_MONETARY_MASK),
	("LC_MESSAGES", libc::LC_MESSAGES_MASK),
	#[cfg(target_os = "linux")]
	("LC_PAPER", libc::LC_PAPER_MASK),
	#[cfg(target_os = "linux")]
	("LC_NAME", libc::LC_NAME_MASK),
	#[cfg(target_os = "linux")]
	("LC_ADDRESS", libc::LC_ADDRESS_MASK),
	#[cfg(target_os = "linux")]
	("LC_TELEPHONE", libc::LC_TELEPHONE_MASK),
	#[cfg(target_os = "linux")]
	("LC_MEASUREMENT", libc::LC_MEASUREMENT_MASK),
	#[cfg(target_os = "linux")]
	("LC_IDENTIFICATION", libc::LC_IDENTIFICATION_MASK),
];

/// What a GNU utility's `setlocale(LC_ALL, "")` would make of the shell's
/// locale environment.
#[cfg(unix)]
pub(crate) enum ShellLocale {
	/// Every category the environment names loads, so the utility runs
	/// under those rules.
	Set,
	/// One of them does not, so `setlocale` fails as a whole and the
	/// utility stays in the C locale, whatever the names spell.
	C,
	/// libc could not be asked. Already reported to the caller's standard
	/// error; the caller falls back to reading the names, never to claiming
	/// the C locale.
	Unasked,
}

/// Whether the shell's locale environment would initialise the way GNU
/// coreutils ask it to: `setlocale(LC_ALL, "")`, which fails as a whole
/// when any one category's data is missing.
///
/// This is a different question from rsync's, which loads `LC_CTYPE` alone,
/// and the difference shows: with `LC_ALL` naming a locale that has only
/// `LC_CTYPE`, GNU `fold -w1` puts a newline inside `é` because its
/// `setlocale` failed and left C, while that same name loads perfectly well
/// for `LC_CTYPE` on its own.
#[cfg(unix)]
pub(crate) fn shell_locale_initialises(host: &Host) -> ShellLocale {
	let all = host.var("LC_ALL").filter(|value| !value.is_empty());
	let lang = host.var("LANG").filter(|value| !value.is_empty());
	// Each category takes `LC_ALL`, then its own variable, then `LANG`, then
	// C — which is in the library and always loads.
	let mut named: Vec<(&str, libc::c_int)> = Vec::new();
	for (category, mask) in LOCALE_CATEGORIES {
		let name = all.or_else(|| host.var(category).filter(|value| !value.is_empty())).or(lang);
		let Some(name) = name.filter(|name| *name != "C" && *name != "POSIX") else {
			continue;
		};
		match named.iter_mut().find(|(known, _)| *known == name) {
			Some((_, masks)) => *masks |= mask,
			None => named.push((name, *mask)),
		}
	}
	for (name, masks) in named {
		match locale_loadable_in_shell(host, name, masks) {
			Loadable::Yes => {},
			Loadable::No => return ShellLocale::C,
			Loadable::Unasked(why) => {
				host.warn(format!(
					"warning: cannot read the locale \"{name}\" the way a command started from this shell \
					 would: {why}"
				));
				return ShellLocale::Unasked;
			},
		}
	}
	ShellLocale::Set
}

/// Whether the shell's `LC_CTYPE` is a UTF-8 locale the system can load: the
/// multibyte character rules GNU utilities switch on after `setlocale`.
///
/// The whole environment has to initialise first
/// ([`shell_locale_initialises`]), because that is what those utilities do;
/// then the answer is the codeset of the loaded locale read in the shell's
/// own context ([`loaded_codeset`]), not the one the name spells and not the
/// one this process's environment would find. When libc could not be asked,
/// the name is all there is, and reading it beats claiming the C locale:
/// that claim put a newline inside a UTF-8 character under `LC_ALL=C.UTF-8`.
pub(crate) fn ctype_is_utf8(host: &Host) -> bool {
	let Some(name) = shell_locale(host, "LC_CTYPE") else {
		return false;
	};
	#[cfg(unix)]
	{
		match shell_locale_initialises(host) {
			ShellLocale::C => return false,
			ShellLocale::Unasked => return codeset_is_utf8(name),
			ShellLocale::Set => {},
		}
		let child = host.child_env();
		let env = |key: &str| host.var(key).map(str::to_owned);
		return match loaded_codeset(name, &env, Some(&child)) {
			Codeset::Loaded(codeset) => is_utf8_charset(&codeset),
			Codeset::Unloadable => false,
			Codeset::Unasked(why) => {
				host.warn(format!("warning: cannot read the locale \"{name}\": {why}"));
				codeset_is_utf8(name)
			},
		};
	}
	#[cfg(not(unix))]
	codeset_is_utf8(name)
}

/// Whether the shell's `LC_CTYPE` loads with Turkish case rules, whose upper
/// case of `i` is `İ`, so the dotless `ı` is a case of `I` alone. The loaded
/// locale is asked, through `newlocale` and `towupper_l`, since a name does
/// not tell: in glibc, `crh_UA` and `ku_TR` have these rules and `az_IR` has
/// not. No locale from the shell, or one the system cannot load, is the C
/// locale, which has not.
///
/// The question is put to this process's libc, which finds the locale data a
/// command the shell starts would only while the shell's locale environment
/// is this process's own ([`shares_locale_context`]) and the name is no
/// composite ([`reads_as_a_composite`]); the `locale` utility, which
/// [`loaded_codeset`] asks otherwise, reports no case rules. Where the shell's
/// locale environment differs the locale cannot be asked, and the name
/// decides ([`names_turkish_case_rules`]); a composite name is the C locale.
#[cfg(unix)]
pub(crate) fn ctype_is_turkic(host: &Host) -> bool {
	unsafe extern "C" {
		// The libc crate binds neither `towupper_l` nor its `wint_t`, a 32-bit
		// integer on these systems.
		fn towupper_l(wc: u32, locale: libc::locale_t) -> u32;
	}
	let Some(name) = shell_locale(host, "LC_CTYPE") else {
		return false;
	};
	let shell: LocaleEnv = LOCALE_ENV_VARS
		.map(|var| host.var(var).filter(|value| !value.is_empty()).map(std::ffi::OsString::from));
	let child = host.child_env();
	if reads_as_a_composite(name) {
		return false;
	}
	if !shares_locale_context(&shell, child.native_cwd().ok()) {
		return names_turkish_case_rules(name);
	}
	let Ok(name) = std::ffi::CString::new(name) else {
		return false;
	};
	// SAFETY: `name` is a valid NUL-terminated string; a non-null result is
	// a fresh locale object owned here, read once and freed.
	unsafe {
		let handle = libc::newlocale(libc::LC_CTYPE_MASK, name.as_ptr(), std::ptr::null_mut());
		if handle.is_null() {
			return false;
		}
		let turkic = towupper_l(u32::from('i'), handle) == u32::from('İ');
		libc::freelocale(handle);
		turkic
	}
}

/// Whether a locale name is one of those whose glibc data has Turkish case
/// rules: `tr_TR`, `crh_UA`, `ku_TR`, `az_AZ` and `tt_RU@iqtelif`. Used only
/// where the loaded locale cannot be asked; `az_IR`, which has none, is not
/// among them.
#[cfg(unix)]
fn names_turkish_case_rules(name: &str) -> bool {
	let language = name.split(['_', '.', '@']).next().unwrap_or(name);
	matches!(language, "tr" | "crh" | "ku")
		|| name.starts_with("az_AZ")
		|| (name.starts_with("tt_RU") && name.ends_with("@iqtelif"))
}

/// Windows has no system locale to load, so no Turkish case rules.
#[cfg(not(unix))]
pub(crate) fn ctype_is_turkic(_host: &Host) -> bool {
	false
}

/// The upper case that the shell's `LC_CTYPE` gives each byte (the table a
/// single-byte locale has for `toupper`), where the locale has Turkish case
/// rules, else `None`. GNU grep takes two bytes of such a locale as cases of
/// each other under `-i` where they have one upper case: in tr_TR.ISO-8859-9
/// `i` and `0xDD` (`İ`) are cases of each other, and so are `I` and `0xFD`
/// (`ı`), where the matcher's own folding reaches ASCII alone and pairs `i`
/// with `I`.
///
/// The loaded locale is asked, as [`ctype_is_turkic`] asks it. Where it
/// cannot be, the name decides ([`names_turkish_case_rules`]) and the table
/// has the ASCII letters' cases and these two pairs.
#[cfg(unix)]
pub(crate) fn turkic_byte_upper_cases(host: &Host) -> Option<Box<[u8; 256]>> {
	unsafe extern "C" {
		// The libc crate does not bind it.
		fn toupper_l(c: libc::c_int, locale: libc::locale_t) -> libc::c_int;
	}
	let name = shell_locale(host, "LC_CTYPE")?;
	if reads_as_a_composite(name) {
		return None;
	}
	let shell: LocaleEnv = LOCALE_ENV_VARS
		.map(|var| host.var(var).filter(|value| !value.is_empty()).map(std::ffi::OsString::from));
	let child = host.child_env();
	let mut upper = Box::new([0u8; 256]);
	if shares_locale_context(&shell, child.native_cwd().ok()) {
		let name = std::ffi::CString::new(name).ok()?;
		// SAFETY: `name` is a valid NUL-terminated string; a non-null result is
		// a fresh locale object owned here, read for the 256 bytes and freed.
		unsafe {
			let handle = libc::newlocale(libc::LC_CTYPE_MASK, name.as_ptr(), std::ptr::null_mut());
			if handle.is_null() {
				return None;
			}
			for byte in 0..=255u8 {
				upper[usize::from(byte)] = toupper_l(libc::c_int::from(byte), handle) as u8;
			}
			libc::freelocale(handle);
		}
	} else if names_turkish_case_rules(name) {
		for byte in 0..=255u8 {
			upper[usize::from(byte)] = byte.to_ascii_uppercase();
		}
		upper[usize::from(b'i')] = 0xDD;
		upper[0xFD] = b'I';
	} else {
		return None;
	}
	(upper[usize::from(b'i')] != b'I').then_some(upper)
}

/// Windows has no system locale to load, so no Turkish case rules.
#[cfg(not(unix))]
pub(crate) fn turkic_byte_upper_cases(_host: &Host) -> Option<Box<[u8; 256]>> {
	None
}

/// A byte locale (not C or POSIX, and not UTF-8) as its C library reads the
/// 256 bytes: the loaded locale, from which `grep` takes what GNU grep takes
/// from it, built once per search.
///
/// - the **word characters**, for `-w` and the word assertions: `isalnum_l`
///   and `_`;
/// - the **case pairs** under `-i`: bytes with one `toupper_l`, so `i` and
///   `0xDD` in tr_TR.ISO-8859-9, `é` and `É` in de_DE.ISO-8859-1;
/// - the bytes of a **bracket expression**, which [`Self::list_bytes`] asks the
///   C library's own regex for, one byte at a time, as GNU grep does for a
///   range (it gives the range to the system's regex): its
///   classes by `isalpha_l` and the like, and a range by the collation
///   sequence of the locale, which `strcoll_l` does not give (`[a-z]` holds no
///   `A` there, and `i` in tr_TR.ISO-8859-9 lies before `a`).
///
/// Only where this process's libc can be asked for the locale as a command the
/// shell starts would find it ([`shares_locale_context`]), on glibc, the C
/// library GNU grep is measured against.
pub(crate) struct ByteLocale {
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	handle:         libc::locale_t,
	/// The upper case of each byte.
	pub(crate) upper: [u8; 256],
	/// Whether each byte is a word character.
	pub(crate) word:  [bool; 256],
	/// Whether the locale's characters are not all one byte (`MB_CUR_MAX` is
	/// above 1: EUC-JP, GB18030, EUC-KR, Big5, Shift JIS), so that a byte is
	/// not a character and [`Self::word`] says nothing of a word beside one.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	multibyte:        bool,
	/// What the C library said of each text asked, by the text, the `regcomp`
	/// flags and the terminator ([`ByteLocale::list_bytes`]).
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	asked:            std::cell::RefCell<HashMap<(Vec<u8>, libc::c_int, Option<u8>), ListedBytes>>,
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl ByteLocale {
	/// The locale that the shell's `LC_CTYPE` and `LC_COLLATE` name, where it
	/// is no C or POSIX locale and can be asked; `None` otherwise.
	pub(crate) fn ask(host: &Host) -> Option<Self> {
		unsafe extern "C" {
			// The libc crate binds none of these.
			fn toupper_l(c: libc::c_int, locale: libc::locale_t) -> libc::c_int;
			fn isalnum_l(c: libc::c_int, locale: libc::locale_t) -> libc::c_int;
		}
		let ctype = shell_locale(host, "LC_CTYPE")?;
		let collate = shell_locale(host, "LC_COLLATE").unwrap_or("C");
		if matches!(ctype, "C" | "POSIX") || reads_as_a_composite(ctype) || reads_as_a_composite(collate) {
			return None;
		}
		let shell: LocaleEnv = LOCALE_ENV_VARS
			.map(|var| host.var(var).filter(|value| !value.is_empty()).map(std::ffi::OsString::from));
		let child = host.child_env();
		if !shares_locale_context(&shell, child.native_cwd().ok()) {
			return None;
		}
		let ctype = std::ffi::CString::new(ctype).ok()?;
		let collate = std::ffi::CString::new(collate).ok()?;
		// SAFETY: both names are valid NUL-terminated strings; a non-null
		// result is a fresh locale object, owned by the value made here and
		// freed by its `Drop`. A failed `newlocale` leaves its `base` as it was.
		unsafe {
			let base = libc::newlocale(libc::LC_CTYPE_MASK, ctype.as_ptr(), std::ptr::null_mut());
			if base.is_null() {
				return None;
			}
			let handle = libc::newlocale(libc::LC_COLLATE_MASK, collate.as_ptr(), base);
			if handle.is_null() {
				libc::freelocale(base);
				return None;
			}
			let mut locale = Self {
				handle,
				upper: [0; 256],
				word: [false; 256],
				multibyte: mb_cur_max(handle) > 1,
				asked: std::cell::RefCell::default(),
			};
			for byte in 0..=255u8 {
				let c = libc::c_int::from(byte);
				locale.upper[usize::from(byte)] = toupper_l(c, handle) as u8;
				locale.word[usize::from(byte)] = byte == b'_' || isalnum_l(c, handle) != 0;
			}
			Some(locale)
		}
	}

	/// The lowest byte that a character of more than one byte of the locale holds
	/// after its first: a byte below it ends no character, and so a position
	/// before one is between two characters. `0x80` where no such byte is found.
	pub(crate) fn lowest_trail_byte(&self) -> u8 {
		if !self.multibyte {
			return 0x80;
		}
		// SAFETY: as in [`Self::case_fold_lengthens`].
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return 0;
			}
			let mut lowest = 0x80;
			'bytes: for trail in 0..0x80u8 {
				for lead in 0x80..=0xFFu8 {
					let sequence = [lead, trail];
					let mut state: libc::mbstate_t = std::mem::zeroed();
					let read = mbrtowc(std::ptr::null_mut(), sequence.as_ptr().cast(), 2, &mut state);
					// A character that takes the trail byte, or needs more bytes after it.
					if read != 1 && read != usize::MAX {
						lowest = trail;
						break 'bytes;
					}
				}
			}
			libc::uselocale(previous);
			lowest
		}
	}

	/// Whether the locale's characters are not all one byte.
	pub(crate) fn is_multibyte(&self) -> bool {
		self.multibyte
	}

	/// Whether one of the `patterns` holds a bracket expression.
	pub(crate) fn pattern_holds_bracket(&self, patterns: &[Vec<u8>]) -> bool {
		self.multibyte && patterns.iter().any(|pattern| pattern.contains(&b'['))
	}

	/// Whether one of the `patterns` holds a repetition operator (`*`, `+`, `?`
	/// or an interval, with a backslash in a BRE) right after a character of
	/// more than one byte. The byte regex repeats only the last byte of the
	/// character, where GNU grep repeats the character, so the word edges keep
	/// the byte reading there.
	pub(crate) fn pattern_repeats_multibyte(&self, patterns: &[Vec<u8>]) -> bool {
		if !self.multibyte {
			return false;
		}
		// SAFETY: as in [`Self::case_fold_lengthens`].
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return false;
			}
			let found = patterns.iter().any(|pattern| {
				let mut at = 0;
				while at < pattern.len() {
					let rest = &pattern[at..];
					if rest[0] < 0x80 {
						at += 1;
						continue;
					}
					let mut state: libc::mbstate_t = std::mem::zeroed();
					let read = mbrtowc(
						std::ptr::null_mut(),
						rest.as_ptr().cast(),
						rest.len().min(MB_LEN_MAX),
						&mut state,
					);
					if read == 0 || read >= usize::MAX - 1 {
						at += 1;
						continue;
					}
					at += read;
					match pattern.get(at..) {
						Some([b'*' | b'+' | b'?' | b'{', ..]) => return true,
						Some([b'\\', b'+' | b'?' | b'{', ..]) => return true,
						_ => {},
					}
				}
				false
			});
			libc::uselocale(previous);
			found
		}
	}

	/// The length in bytes of the character `bytes` starts with: 1 where it is
	/// ASCII, or is no complete character of the locale.
	pub(crate) fn character_length(&self, bytes: &[u8]) -> usize {
		if !self.multibyte || bytes.first().is_none_or(|&byte| byte < 0x80) {
			return 1;
		}
		// SAFETY: as in [`Self::case_fold_lengthens`].
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return 1;
			}
			let mut state: libc::mbstate_t = std::mem::zeroed();
			let read = mbrtowc(
				std::ptr::null_mut(),
				bytes.as_ptr().cast(),
				bytes.len().min(MB_LEN_MAX),
				&mut state,
			);
			libc::uselocale(previous);
			if read == 0 || read >= usize::MAX - 1 { 1 } else { read }
		}
	}

	/// Whether each byte is a character of its own: ASCII, and in a locale with
	/// single-byte characters beyond it (the half-width kana of Shift JIS) those
	/// bytes. A byte that begins a longer character, or ends one, is none.
	pub(crate) fn lone_characters(&self) -> [bool; 256] {
		let mut lone = [false; 256];
		lone[..0x80].fill(true);
		if !self.multibyte {
			lone[0x80..].fill(true);
			return lone;
		}
		// SAFETY: as in [`Self::case_fold_lengthens`].
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return lone;
			}
			for byte in 0x80..=0xFFu8 {
				let mut state: libc::mbstate_t = std::mem::zeroed();
				let read = mbrtowc(std::ptr::null_mut(), std::ptr::from_ref(&byte).cast(), 1, &mut state);
				lone[usize::from(byte)] = read == 1;
			}
			libc::uselocale(previous);
		}
		lone
	}

	/// The most bytes a character of the locale has.
	pub(crate) fn max_character_bytes(&self) -> usize {
		// SAFETY: `handle` is the live locale object `ask` made.
		unsafe { mb_cur_max(self.handle) }
	}


	/// Whether the locale's case table has a letter whose upper case takes more
	/// bytes than it does (one of the first 0x3000 characters).
	pub(crate) fn case_table_lengthens(&self) -> bool {
		if !self.multibyte {
			return false;
		}
		// SAFETY: as in [`Self::case_fold_lengthens`].
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return false;
			}
			let found = (0x80..0x3000u32).any(|wc| upper_is_longer(self.handle, wc));
			libc::uselocale(previous);
			found
		}
	}

	/// Whether one of the `patterns` holds a letter that matches, under `-i`, a
	/// character whose upper case takes more bytes than it does (`à` of
	/// GB18030 takes two bytes and `À` four), as the locale's case table and
	/// encoding give them: `mbrtowc` reads the character, `towupper` and
	/// `towlower` give its cases, `wcrtomb` their lengths. The C library's own
	/// case fold of a text reads such a letter wrongly, so that GNU grep's
	/// `-iw` finds no word where one is ([`MultibyteWords`]).
	pub(crate) fn case_fold_lengthens(&self, patterns: &[Vec<u8>]) -> bool {
		if !self.multibyte {
			return false;
		}
		// SAFETY: `handle` is the live locale object `ask` made; `mbrtowc` reads
		// the bytes of the slice from the all-zero `mbstate_t`, the initial
		// conversion state, and `wcrtomb` writes at most `MB_LEN_MAX` bytes to
		// `buf`; `uselocale` sets this thread's locale alone, and the previous
		// one is put back before returning.
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return false;
			}
			let encoded = |wc: u32| -> Option<usize> {
				let mut buf = [0 as libc::c_char; MB_LEN_MAX];
				let mut state: libc::mbstate_t = std::mem::zeroed();
				let length = wcrtomb(buf.as_mut_ptr(), wc as libc::wchar_t, &mut state);
				(length != usize::MAX).then_some(length)
			};
			let longer = |wc: u32| {
				let upper = towupper_l(wc, self.handle);
				upper != wc
					&& matches!((encoded(wc), encoded(upper)), (Some(own), Some(folded)) if folded > own)
			};
			let found = patterns.iter().any(|pattern| {
				let mut at = 0;
				while at < pattern.len() {
					let rest = &pattern[at..];
					if rest[0] < 0x80 {
						at += 1;
						continue;
					}
					let mut state: libc::mbstate_t = std::mem::zeroed();
					let mut wc: libc::wchar_t = 0;
					let read =
						mbrtowc(&mut wc, rest.as_ptr().cast(), rest.len().min(MB_LEN_MAX), &mut state);
					if read == 0 || read >= usize::MAX - 1 {
						at += 1;
						continue;
					}
					at += read;
					let Ok(wc) = u32::try_from(wc) else { continue };
					if [wc, towlower_l(wc, self.handle), towupper_l(wc, self.handle)]
						.into_iter()
						.any(longer)
					{
						return true;
					}
				}
				false
			});
			libc::uselocale(previous);
			found
		}
	}


	/// The reading of a line's characters in a multibyte locale, a copy of
	/// the locale for the matcher to keep; `None` where the locale is a byte
	/// locale or the copy cannot be made.
	pub(crate) fn multibyte_words(&self) -> Option<MultibyteWords> {
		if !self.multibyte {
			return None;
		}
		// SAFETY: `handle` is the live locale object `ask` made; a non-null
		// result is a fresh copy, owned by the value made here.
		let handle = unsafe { libc::duplocale(self.handle) };
		// SAFETY: `handle` is the live copy just made.
		(!handle.is_null())
			.then(|| MultibyteWords {
				handle,
				sync: unsafe { small_bytes_are_characters(handle) },
				pairs: std::sync::OnceLock::new(),
			})
	}

	/// The characters of a line in this locale, for a regex that reads `.` and a
	/// negated bracket expression by character ([`CharacterView`]); `None`
	/// where the locale is a byte locale, a character has more than four bytes
	/// or the copy cannot be made.
	pub(crate) fn character_view(&self) -> Option<CharacterView> {
		if !self.multibyte {
			return None;
		}
		// SAFETY: `handle` is the live locale object `ask` made; a non-null
		// result is a fresh copy, owned by the view or freed here.
		let handle = unsafe { libc::duplocale(self.handle) };
		if handle.is_null() {
			return None;
		}
		let view = CharacterView::read(handle);
		if view.is_none() {
			// SAFETY: the copy just made, which no view holds.
			unsafe { libc::freelocale(handle) };
		}
		view
	}

	/// What the C library says of the characters of more than one byte that
	/// `brackets` hold, a copy of the locale for the matcher to keep; `None`
	/// where the locale is a byte locale or the copy cannot be made.
	pub(crate) fn bracket_members(&self, brackets: &[Bracket]) -> Option<BracketMembers> {
		if !self.multibyte {
			return None;
		}
		// SAFETY: as in [`Self::multibyte_words`].
		let handle = unsafe { libc::duplocale(self.handle) };
		if handle.is_null() {
			return None;
		}
		let brackets = brackets
			.iter()
			.map(|bracket| AskedBracket {
				text:  std::ffi::CString::new(bracket.text.as_slice()).ok(),
				flags: Self::flags(false, bracket.ignore_case),
				regex: std::sync::OnceLock::new(),
			})
			.collect();
		Some(BracketMembers { handle, brackets })
	}

	/// The bytes that the bracket expression `list` (its `[` and `]` included,
	/// in POSIX's syntax) holds, as the C library's regex reads it in this
	/// locale, under `-i` (`ignore_case`) as `REG_ICASE` reads it: each byte
	/// but the line's `terminator` is tried as a line of its own, the NUL
	/// included. A list of patterns asks the same list again and again, so the
	/// answer is kept by the list's text.
	pub(crate) fn list_bytes(
		&self,
		list: &[u8],
		ignore_case: bool,
		terminator: u8,
	) -> ListedBytes {
		self.ask_regex(list, Self::flags(false, ignore_case), Some(terminator))
	}

	/// Whether the C library's regex refuses `pattern`, a BRE (an ERE where
	/// `extended`), for a range that ends before it starts ("Invalid range
	/// end"), under `-i` as `REG_ICASE` reads it. Any other error is none here.
	pub(crate) fn refuses_range(&self, pattern: &[u8], extended: bool, ignore_case: bool) -> bool {
		matches!(
			self.ask_regex(pattern, Self::flags(extended, ignore_case), None),
			ListedBytes::InvalidRange
		)
	}

	/// The flags `regcomp` is given: nothing is asked of a match's place.
	fn flags(extended: bool, ignore_case: bool) -> libc::c_int {
		libc::REG_NOSUB
			| if extended { libc::REG_EXTENDED } else { 0 }
			| if ignore_case { libc::REG_ICASE } else { 0 }
	}

	/// What the C library says of `text`, kept by its text, the flags and the
	/// terminator (none where no byte is asked).
	fn ask_regex(&self, text: &[u8], flags: libc::c_int, terminator: Option<u8>) -> ListedBytes {
		let key = (text.to_vec(), flags, terminator);
		if let Some(listed) = self.asked.borrow().get(&key) {
			return listed.clone();
		}
		let listed = self.read_regex(text, flags, terminator);
		self.asked.borrow_mut().insert(key, listed.clone());
		listed
	}

	fn read_regex(&self, text: &[u8], flags: libc::c_int, terminator: Option<u8>) -> ListedBytes {
		unsafe extern "C" {
			fn uselocale(locale: libc::locale_t) -> libc::locale_t;
		}
		/// The `REG_STARTEND` flag of `regexec`, a glibc extension: it reads
		/// the bytes `pmatch[0]` bounds and not a string up to its NUL, so
		/// that the NUL can be asked about.
		const REG_STARTEND: libc::c_int = 4;
		let Ok(text) = std::ffi::CString::new(text) else {
			return ListedBytes::Unread;
		};
		// SAFETY: `regex` is made by `regcomp` before any other use and freed
		// after the last; `uselocale` sets this thread's locale alone, and the
		// previous one is put back before returning.
		unsafe {
			let previous = uselocale(self.handle);
			let mut regex: libc::regex_t = std::mem::zeroed();
			let compiled = libc::regcomp(&mut regex, text.as_ptr(), flags);
			let listed = if compiled == 0 {
				let mut bytes = [false; 256];
				if let Some(terminator) = terminator {
					for byte in (0..=255u8).filter(|&byte| byte != terminator) {
						let line = [byte as libc::c_char];
						let mut found = libc::regmatch_t { rm_so: 0, rm_eo: 1 };
						let hit = libc::regexec(&regex, line.as_ptr(), 1, &mut found, REG_STARTEND);
						bytes[usize::from(byte)] = hit == 0;
					}
				}
				libc::regfree(&mut regex);
				ListedBytes::Bytes(bytes)
			} else if compiled == libc::REG_ERANGE {
				ListedBytes::InvalidRange
			} else {
				ListedBytes::Unread
			};
			uselocale(previous);
			listed
		}
	}
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl Drop for ByteLocale {
	fn drop(&mut self) {
		// SAFETY: `handle` is the locale object that `ask` made, freed once.
		unsafe { libc::freelocale(self.handle) };
	}
}

/// `MB_CUR_MAX` of the locale `handle`: the most bytes a character has.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe fn mb_cur_max(handle: libc::locale_t) -> usize {
	unsafe extern "C" {
		// The libc crate binds neither `MB_CUR_MAX` nor its function.
		fn __ctype_get_mb_cur_max() -> libc::size_t;
	}
	// SAFETY: the caller's contract; `uselocale` sets this thread's locale
	// alone, and the previous one is put back before returning.
	unsafe {
		let previous = libc::uselocale(handle);
		if previous.is_null() {
			return 1;
		}
		let max = __ctype_get_mb_cur_max();
		libc::uselocale(previous);
		max
	}
}

/// Bit of a position in [`WordClasses`] where a word character starts.
pub(crate) const WORD_AFTER: u8 = 1;
/// Bit of a position where a word character ends.
pub(crate) const WORD_BEFORE: u8 = 2;
/// Bit of a position between two characters, or at an end of the line.
const BOUNDARY: u8 = 4;
/// How many bytes past the position a search has reached [`WordClasses::ensure`]
/// reads, so that it need not be called for each byte.
const READ_AHEAD: usize = 64;

/// How many bytes at the start of `bytes` are ASCII.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn ascii_run(bytes: &[u8]) -> usize {
	let mut at = 0;
	while let Some(chunk) = bytes.get(at..at + 8) {
		let word = u64::from_le_bytes(chunk.try_into().unwrap_or_default());
		let high = word & 0x8080_8080_8080_8080;
		if high != 0 {
			return at + (high.trailing_zeros() / 8) as usize;
		}
		at += 8;
	}
	at + bytes[at..].iter().position(|&byte| byte >= 0x80).unwrap_or(bytes.len() - at)
}

/// What [`MultibyteWords`] has read of a line, from `base` on: for each
/// position, whether it lies between two characters ([`BOUNDARY`]), a word
/// character starts there ([`WORD_AFTER`]) and one ends there
/// ([`WORD_BEFORE`]). A search reads only as far as it goes, from a position
/// that starts a character a little before it ([`MultibyteWords`]), so that a
/// line with many matches is not read again from its start for each.
#[derive(Default)]
pub(crate) struct WordClasses {
	/// The position that `bits[0]` is for.
	base:   usize,
	/// The position of the first character not read yet.
	next:   usize,
	bits:   Vec<u8>,
	/// Whether `bits` holds a reading of the line searched: false before
	/// [`Self::begin`], and where the thread cannot be pointed at the locale.
	active: bool,
}

impl WordClasses {
	/// Whether the table holds a reading of the line searched.
	pub(crate) fn is_active(&self) -> bool {
		self.active
	}

	/// Whether `position`, which [`Self::ensure`] covers, lies between two
	/// characters of the reading, and not inside one.
	pub(crate) fn is_boundary(&self, position: usize) -> bool {
		self.bits[position - self.base] & BOUNDARY != 0
	}

	/// The length in bytes of the character that starts at `position`, which
	/// [`Self::ensure`] covers: where the next position between two characters
	/// lies. `None` where the reading shows none within the longest character.
	pub(crate) fn character_length(&self, position: usize) -> Option<usize> {
		let rest = self.bits.get(position - self.base + 1..)?;
		rest.iter().take(MB_LEN_MAX).position(|bits| bits & BOUNDARY != 0).map(|end| end + 1)
	}

	/// Whether a word character ends at `position` and whether one starts there,
	/// for a `position` that [`Self::ensure`] covers.
	pub(crate) fn word_edges(&self, position: usize) -> (bool, bool) {
		let bits = self.bits[position - self.base];
		(bits & WORD_BEFORE != 0, bits & WORD_AFTER != 0)
	}

	/// Starts the reading of `line` for a search from `from`.
	pub(crate) fn begin(&mut self, words: &MultibyteWords, line: &[u8], from: usize) {
		self.base = words.start_before(line, from);
		self.next = self.base;
		self.bits.clear();
		self.bits.push(BOUNDARY);
		self.active = true;
	}

	/// Reads, as far as the table is short of it, the characters that cover
	/// `position` and the one after it.
	pub(crate) fn ensure(&mut self, words: &MultibyteWords, line: &[u8], position: usize) {
		if self.active && self.next <= position + 1 && self.next < line.len() {
			words.read(self, line, position + 1 + READ_AHEAD);
		}
	}
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe extern "C" {
	// The libc crate binds neither of these.
	fn mbrtowc(
		pwc: *mut libc::wchar_t,
		s: *const libc::c_char,
		n: libc::size_t,
		ps: *mut libc::mbstate_t,
	) -> libc::size_t;
	fn iswalnum_l(wc: u32, locale: libc::locale_t) -> libc::c_int;
	fn towupper_l(wc: u32, locale: libc::locale_t) -> u32;
	fn towlower_l(wc: u32, locale: libc::locale_t) -> u32;
	fn wcrtomb(s: *mut libc::c_char, wc: libc::wchar_t, ps: *mut libc::mbstate_t) -> libc::size_t;
}

/// A byte below this is a character of its own in every multibyte locale of
/// glibc that is not UTF-8 (a trail byte is at least `0x30`: GB18030's second
/// and fourth byte), which [`small_bytes_are_characters`] asks of the locale.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const SYNC_BELOW: u8 = 0x30;

/// The longest a character is, in bytes, in a glibc locale.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const MB_LEN_MAX: usize = 16;

/// The longest a character is, in bytes, in the multibyte locales that are not
/// UTF-8 that [`ByteLocale`] reads (GB18030's four bytes, EUC-JP's three):
/// where a character starts or ends inside a stretch of that many bytes.
pub(crate) const LONGEST_CHARACTER: usize = 4;

/// Whether, in the locale `handle`, a byte below [`SYNC_BELOW`] is a character
/// of its own wherever it stands: one alone, and never the next byte of a
/// longer character, so that the line can be read from the character after
/// one.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe fn small_bytes_are_characters(handle: libc::locale_t) -> bool {
	/// `(size_t) -2`: the bytes begin a character and end before its end.
	const INCOMPLETE: libc::size_t = libc::size_t::MAX - 1;
	/// `(size_t) -1`: the bytes are not a character.
	const ERROR: libc::size_t = libc::size_t::MAX;
	// SAFETY: the caller's contract; `mbrtowc` reads the bytes of the slice
	// and starts from the all-zero `mbstate_t`, the initial conversion state;
	// `uselocale` sets this thread's locale alone, and the previous one is put
	// back before returning.
	unsafe {
		let previous = libc::uselocale(handle);
		if previous.is_null() {
			return false;
		}
		let read = |bytes: &[u8]| -> libc::size_t {
			let mut state: libc::mbstate_t = std::mem::zeroed();
			mbrtowc(std::ptr::null_mut(), bytes.as_ptr().cast(), bytes.len(), &mut state)
		};
		let holds = (0..SYNC_BELOW).all(|byte| read(&[byte]) <= 1)
			&& (0x80..=0xFFu8).filter(|&lead| read(&[lead]) == INCOMPLETE).all(|lead| {
				(0..SYNC_BELOW).all(|byte| read(&[lead, byte]) == ERROR)
			});
		libc::uselocale(previous);
		holds
	}
}

/// Whether the upper case of `wc` takes more bytes than `wc` in the locale
/// `handle`, which the calling thread is pointed at.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe fn upper_is_longer(handle: libc::locale_t, wc: u32) -> bool {
	// SAFETY: the caller's contract; `wcrtomb` writes at most `MB_LEN_MAX`
	// bytes to `buf`, from the all-zero `mbstate_t`.
	unsafe {
		let upper = towupper_l(wc, handle);
		if upper == wc {
			return false;
		}
		let encoded = |wc: u32| -> Option<usize> {
			let mut buf = [0 as libc::c_char; MB_LEN_MAX];
			let mut state: libc::mbstate_t = std::mem::zeroed();
			let length = wcrtomb(buf.as_mut_ptr(), wc as libc::wchar_t, &mut state);
			(length != usize::MAX).then_some(length)
		};
		matches!((encoded(wc), encoded(upper)), (Some(own), Some(folded)) if folded > own)
	}
}

/// The characters of a line in a multibyte locale that is not UTF-8, read as
/// GNU grep reads them: from the start of the line a character at a time with
/// `mbrtowc`, a word character being `_` or what `iswalnum` holds, and a byte
/// that begins no character (an encoding error) a character of its own and no
/// word character. The locale is a copy of the one [`ByteLocale`] asked.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(crate) struct MultibyteWords {
	handle: libc::locale_t,
	/// Whether the line can be read from the character after a byte below
	/// [`SYNC_BELOW`], as it is from its start ([`small_bytes_are_characters`]).
	sync:   bool,
	/// By the first two bytes of a character of two bytes, what `read` found
	/// the first time it met them: 1 a character that is no word character, 2
	/// a word character, 0 not met yet. The table is made on the first
	/// character of two bytes.
	pairs:  std::sync::OnceLock<Box<[std::sync::atomic::AtomicU8]>>,
}

// SAFETY: a locale object is not written once made, and `uselocale` only
// points the calling thread at it, so threads may share one.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Send for MultibyteWords {}
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Sync for MultibyteWords {}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl MultibyteWords {
	/// The nearest position at or before `from` where a character starts
	/// whatever the line holds before it: the character after a byte below
	/// [`SYNC_BELOW`], else the start of the line.
	fn start_before(&self, line: &[u8], from: usize) -> usize {
		let mut at = from.min(line.len());
		if self.sync {
			while at > 0 && line[at - 1] >= SYNC_BELOW {
				at -= 1;
			}
			at
		} else {
			0
		}
	}

	/// Whether `line` holds a letter whose upper case takes more bytes than it
	/// does (`case_fold_lengthens`, for a text).
	pub(crate) fn holds_longer_letter(&self, line: &[u8]) -> bool {
		if line.is_ascii() {
			return false;
		}
		// SAFETY: `read` bytes at `rest` are readable; the all-zero `mbstate_t`
		// is the initial conversion state; `uselocale` sets this thread's locale
		// alone, and the previous one is put back before returning.
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return false;
			}
			let mut at = 0;
			let mut found = false;
			while at < line.len() {
				let rest = &line[at..];
				if rest[0] < 0x80 {
					at += 1;
					continue;
				}
				let mut state: libc::mbstate_t = std::mem::zeroed();
				let mut wc: libc::wchar_t = 0;
				let read = mbrtowc(&mut wc, rest.as_ptr().cast(), rest.len().min(MB_LEN_MAX), &mut state);
				if read == 0 || read >= usize::MAX - 1 {
					at += 1;
					continue;
				}
				at += read;
				if u32::try_from(wc).is_ok_and(|wc| upper_is_longer(self.handle, wc)) {
					found = true;
					break;
				}
			}
			libc::uselocale(previous);
			found
		}
	}

	/// Reads into `classes` the characters of `line` that start before
	/// `limit`, from where it stopped. `classes` is left inactive where the
	/// thread cannot be pointed at the locale.
	fn read(&self, classes: &mut WordClasses, line: &[u8], limit: usize) {
		use std::sync::atomic::{AtomicU8, Ordering::Relaxed};
		let limit = limit.min(line.len());
		// SAFETY: `read` bytes at `rest` are readable; the all-zero
		// `mbstate_t` is the initial conversion state; `uselocale` sets this
		// thread's locale alone, and the previous one is put back before
		// returning, with no await in between.
		unsafe {
			// The thread is pointed at the locale when the first character that
			// the table of pairs does not hold is read.
			let mut previous: Option<libc::locale_t> = None;
			while classes.next < limit {
				let at = classes.next;
				let byte = line[at];
				// A byte below 0x80 that starts a character is that ASCII
				// character in every locale of this kind.
				let (length, word) = if byte < 0x80 {
					(1, byte == b'_' || byte.is_ascii_alphanumeric())
				} else {
					let rest = &line[at..];
					let pair = rest.get(1).map(|&second| (usize::from(byte) << 8) | usize::from(second));
					let seen = pair.map_or(0, |pair| {
						let pairs = self.pairs.get_or_init(|| (0..65536).map(|_| AtomicU8::new(0)).collect());
						pairs.get(pair).map_or(0, |seen| seen.load(Relaxed))
					});
					if seen != 0 {
						(2, seen == 2)
					} else {
						if previous.is_none() {
							let switched = libc::uselocale(self.handle);
							if switched.is_null() {
								classes.active = false;
								return;
							}
							previous = Some(switched);
						}
						let mut state: libc::mbstate_t = std::mem::zeroed();
						let mut wc: libc::wchar_t = 0;
						let read =
							mbrtowc(&mut wc, rest.as_ptr().cast(), rest.len().min(MB_LEN_MAX), &mut state);
						// 0 is the NUL character, which a byte above 0x7F is not; the
						// largest two values are `(size_t) -1` (an encoding error)
						// and `(size_t) -2` (a character the line ends in).
						if read == 0 || read >= usize::MAX - 1 {
							(1, false)
						} else {
							let word = u32::try_from(wc).is_ok_and(|wc| iswalnum_l(wc, self.handle) != 0);
							// No character of two bytes begins a longer one in these
							// locales, so the first two bytes tell it whatever follows.
							if read == 2
								&& let Some(pair) = pair
								&& let Some(seen) = self.pairs.get().and_then(|pairs| pairs.get(pair))
							{
								seen.store(if word { 2 } else { 1 }, Relaxed);
							}
							(read, word)
						}
					}
				};
				let end = at + length;
				if classes.bits.len() <= end - classes.base {
					classes.bits.resize(end - classes.base + 1, 0);
				}
				classes.bits[at - classes.base] |= BOUNDARY | if word { WORD_AFTER } else { 0 };
				classes.bits[end - classes.base] |= BOUNDARY | if word { WORD_BEFORE } else { 0 };
				classes.next = end;
			}
			if let Some(previous) = previous {
				libc::uselocale(previous);
			}
		}
	}
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl Drop for MultibyteWords {
	fn drop(&mut self) {
		// SAFETY: `handle` is the copy `multibyte_words` made, freed once.
		unsafe { libc::freelocale(self.handle) };
	}
}

/// What a byte is where a character starts, in a multibyte locale
/// ([`CharacterView`]).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Start {
	/// A character of its own, which `mbrtowc` reads from the byte alone.
	Single,
	/// The first byte of a longer character, or of an encoding error.
	Lead,
	/// No character begins with it: an encoding error.
	Bad,
}

/// What the bytes of a line at a place where a character starts make
/// ([`CharacterView::read_at`]).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
enum Read {
	/// A character of one byte.
	Single,
	/// A byte that begins no character.
	Bad,
	/// A lead byte whose bytes after it make no character.
	BadLead,
	/// A character of the length, two to four bytes.
	Wide(usize),
}

/// What a second byte makes after a lead byte ([`CharacterView::pair`]).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pair {
	/// No character.
	No,
	/// The first two bytes of a character of three or four.
	Longer,
	/// A character of two bytes.
	Two,
}

/// The bytes that mark what [`CharacterView::canonical`] wrote in place of a
/// character of more than one byte or an encoding error.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
struct Marks {
	/// The first byte of a character of two, three and four bytes.
	lead: [u8; 3],
	/// Each byte of a character after the first.
	cont: u8,
	/// A byte that begins no character.
	bad:  u8,
}

/// The characters of the patterns, with the mark of each in a view.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
struct Named {
	chars: Vec<(Vec<u8>, u8)>,
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl Named {
	/// The mark of the character `bytes`.
	fn find(&self, bytes: &[u8]) -> Option<u8> {
		self.chars.iter().find(|(character, _)| character == bytes).map(|(_, mark)| *mark)
	}
}

/// A line of a multibyte locale that is not UTF-8, written so that a byte
/// regex reads it by character as GNU grep does.
///
/// GNU grep reads a line from its start a character at a time with
/// `mbrtowc`: `.` and a negated bracket expression are one such character,
/// never a byte that begins none (an encoding error) and never a byte of a
/// longer character, whatever its value (the `@` of Big5's `\xa4\x40` is no
/// character). A byte regex has no such reading, and the characters are the C
/// library's, with holes in their bytes that no range tells (EUC-KR's
/// `\xad\xa1`, Shift JIS's leads `\x85` to `\x87`, GB18030's four-byte forms
/// between its two blocks and past U+10FFFF).
///
/// [`Self::canonical`] gives a line the same length with each character of
/// more than one byte written as a lead mark (by its length) and then
/// continuation marks, and each byte that begins no character as an error
/// mark. The marks are bytes that no character of one byte has in the
/// locale, so [`Self::forms`], one character of the view, matches the
/// characters the C library reads and only from where one starts, and a
/// match found in the view is a match of the line at the same offsets. The
/// view keeps every other byte, so the bytes of an ASCII pattern read it as
/// they read the line. The C library is asked about a character when a line
/// first holds it, and what it says of two bytes is kept.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(crate) struct CharacterView {
	handle:  libc::locale_t,
	start:   [Start; 256],
	/// For each lead byte, what each second byte makes after it, asked of the
	/// C library the first time a line holds the lead.
	pairs:   Box<[std::sync::OnceLock<Box<[Pair; 256]>>]>,
	marks:   Marks,
	/// The most bytes a character has: 2 to 4.
	longest: usize,
	/// The characters of the patterns that the view writes each by a mark of
	/// its own ([`Self::name_characters`]).
	named:   std::sync::OnceLock<Named>,
}

// SAFETY: a locale object is not written once made, and `uselocale` only
// points the calling thread at it, so threads may share one.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Send for CharacterView {}
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Sync for CharacterView {}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl CharacterView {
	/// The view of the locale `handle`, which it keeps and frees; `None` (and
	/// the handle left to the caller) where a character has more than four
	/// bytes or the bytes leave no five marks.
	fn read(handle: libc::locale_t) -> Option<Self> {
		/// `(size_t) -2`: the bytes begin a character and end before its end.
		const INCOMPLETE: libc::size_t = libc::size_t::MAX - 1;
		// SAFETY: the caller's contract; `mbrtowc` reads the one byte and starts
		// from the all-zero `mbstate_t`, the initial conversion state;
		// `uselocale` sets this thread's locale alone, and the previous one is
		// put back before returning.
		let (start, longest) = unsafe {
			let longest = mb_cur_max(handle);
			let previous = libc::uselocale(handle);
			if previous.is_null() {
				return None;
			}
			let mut start = [Start::Bad; 256];
			for byte in 0..=255u8 {
				let mut state: libc::mbstate_t = std::mem::zeroed();
				start[usize::from(byte)] =
					match mbrtowc(std::ptr::null_mut(), (&raw const byte).cast(), 1, &mut state) {
						0 | 1 => Start::Single,
						INCOMPLETE => Start::Lead,
						_ => Start::Bad,
					};
			}
			libc::uselocale(previous);
			(start, longest)
		};
		if !(2..=4).contains(&longest) {
			return None;
		}
		let mut free =
			(0x80..=0xFFu8).rev().filter(|&byte| start[usize::from(byte)] != Start::Single);
		let marks = Marks {
			lead: [free.next()?, free.next()?, free.next()?],
			cont: free.next()?,
			bad:  free.next()?,
		};
		Some(Self {
			handle,
			start,
			pairs: (0..256).map(|_| std::sync::OnceLock::new()).collect(),
			named: std::sync::OnceLock::new(),
			marks,
			longest,
		})
	}

	/// One character of the line itself, in the `regex` crate's syntax with
	/// Unicode off: a run of one to the most bytes a character has, none of
	/// them `end`, the byte that ends a line. It matches wherever
	/// [`Self::forms`] matches the view of the line, and more.
	pub(crate) fn raw_forms(&self, end: u8) -> String {
		format!(r"(?:[^\x{end:02X}]{{1,{}}})", self.longest)
	}

	/// One character of a view, in the `regex` crate's syntax with Unicode off:
	/// a byte that is no mark and none of `without`, or a lead mark of a length
	/// the locale has and the continuation marks after it.
	pub(crate) fn forms(&self, without: &[u8]) -> String {
		use std::fmt::Write as _;

		let named = self.named.get().map_or(&[][..], |named| &named.chars[..]);
		let mut left_out = [false; 256];
		let marks = [self.marks.cont, self.marks.bad].into_iter().chain(self.marks.lead);
		let own = named.iter().map(|(_, mark)| *mark);
		for byte in marks.chain(own).chain(without.iter().copied()) {
			left_out[usize::from(byte)] = true;
		}
		let mut text = String::from("(?:[^");
		let mut byte = 0;
		while byte < left_out.len() {
			if left_out[byte] {
				let first = byte;
				while byte + 1 < left_out.len() && left_out[byte + 1] {
					byte += 1;
				}
				let _ = if first == byte {
					write!(text, r"\x{first:02X}")
				} else {
					write!(text, r"\x{first:02X}-\x{byte:02X}")
				};
			}
			byte += 1;
		}
		text.push(']');
		for (length, lead) in (2..=self.longest).zip(self.marks.lead) {
			let _ = write!(text, r"|[\x{lead:02X}");
			for (character, mark) in named {
				if character.len() == length {
					let _ = write!(text, r"\x{mark:02X}");
				}
			}
			text.push(']');
			for _ in 1..length {
				let _ = write!(text, r"\x{:02X}", self.marks.cont);
			}
		}
		text.push(')');
		text
	}

	/// Gives each of `chars`, characters of more than one byte that the
	/// patterns hold as literals, a mark of its own in the view, in place of
	/// the lead mark of its length: the view then keeps which character it
	/// is, and `.` still takes it as one. `false` where a mark cannot be had
	/// for each (the view has none to spare), or under `-i` for a character
	/// that has another case, which the view does not fold.
	pub(crate) fn name_characters(&self, chars: &[Vec<u8>], ignore_case: bool) -> bool {
		let mut distinct: Vec<&Vec<u8>> = Vec::new();
		for character in chars {
			if !distinct.contains(&character) {
				distinct.push(character);
			}
		}
		if let Some(named) = self.named.get() {
			return distinct.iter().all(|character| named.find(character).is_some());
		}
		if distinct.is_empty() {
			return true;
		}
		if ignore_case && distinct.iter().any(|character| self.is_cased(character)) {
			return false;
		}
		let taken = |byte: u8| {
			byte == self.marks.cont || byte == self.marks.bad || self.marks.lead.contains(&byte)
		};
		let mut free = (0x80..=0xFFu8)
			.rev()
			.filter(|&byte| self.start[usize::from(byte)] != Start::Single && !taken(byte));
		let mut named = Vec::new();
		for character in distinct {
			let Some(mark) = free.next() else {
				return false;
			};
			named.push((character.clone(), mark));
		}
		self.named.set(Named { chars: named }).is_ok()
	}

	/// How many bytes the character at the start of `bytes` has, where `bytes`
	/// start with a whole character of the locale: one byte for a character of
	/// its own; `None` for an encoding error or a character that ends past
	/// `bytes`.
	pub(crate) fn character_len(&self, bytes: &[u8]) -> Option<usize> {
		if bytes.is_empty() {
			return None;
		}
		match self.read_at(bytes, 0) {
			Read::Single => Some(1),
			Read::Wide(length) => Some(length),
			Read::Bad | Read::BadLead => None,
		}
	}

	/// The character `bytes`, as the view writes it once named
	/// ([`Self::name_characters`]), in the `regex` crate's syntax with Unicode
	/// off.
	pub(crate) fn named_form(&self, bytes: &[u8]) -> Option<String> {
		use std::fmt::Write as _;

		let mark = self.named.get()?.find(bytes)?;
		let mut text = format!(r"(?:\x{mark:02X}");
		for _ in 1..bytes.len() {
			let _ = write!(text, r"\x{:02X}", self.marks.cont);
		}
		text.push(')');
		Some(text)
	}

	/// Whether the character `bytes` has another case in the locale.
	fn is_cased(&self, bytes: &[u8]) -> bool {
		// SAFETY: `uselocale` sets this thread's locale alone, and the previous
		// one is put back before returning, with no await in between; `mbrtowc`
		// reads at most `bytes.len()` bytes, from the all-zero `mbstate_t`.
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return true;
			}
			let mut wide: libc::wchar_t = 0;
			let mut state: libc::mbstate_t = std::mem::zeroed();
			let read = mbrtowc(&mut wide, bytes.as_ptr().cast(), bytes.len().min(MB_LEN_MAX), &mut state);
			libc::uselocale(previous);
			if read == 0 || read >= libc::size_t::MAX - 1 {
				return true;
			}
			let wide = u32::try_from(wide).unwrap_or(0);
			towupper_l(wide, self.handle) != wide || towlower_l(wide, self.handle) != wide
		}
	}

	/// The mark that the view writes for the character `bytes` of `length`
	/// bytes: its own where the patterns hold it, else the lead mark of its
	/// length.
	fn lead_mark(&self, bytes: &[u8], length: usize) -> u8 {
		self.named.get().and_then(|named| named.find(bytes)).unwrap_or(self.marks.lead[length - 2])
	}

	/// `line` as the view of it described above, and whether it holds an
	/// unfinished form: two bytes that begin a character of more than two
	/// bytes and do not make one (GB18030's lead and digit before a byte that
	/// ends no four-byte character, the `\x8f` and a byte of EUC-JP's
	/// three-byte forms). The line itself where it holds no byte past ASCII,
	/// each of which is a character of its own wherever it stands in a locale
	/// of this kind.
	pub(crate) fn canonical<'l>(&self, line: &'l [u8]) -> (std::borrow::Cow<'l, [u8]>, bool) {
		let Some(first) = line.iter().position(|&byte| byte >= 0x80) else {
			return (std::borrow::Cow::Borrowed(line), false);
		};
		let mut unfinished = false;
		let mut view = line.to_vec();
		let mut at = first;
		while at < line.len() {
			at += match self.read_at(line, at) {
				Read::Single => 1,
				Read::Bad => {
					view[at] = self.marks.bad;
					1
				},
				Read::BadLead => {
					view[at] = self.marks.bad;
					unfinished |= line
						.get(at + 1)
						.is_some_and(|&second| self.pair(line[at], second) == Pair::Longer);
					1
				},
				Read::Wide(length) => {
					view[at] = self.lead_mark(&line[at..at + length], length);
					view[at + 1..at + length].fill(self.marks.cont);
					length
				},
			};
		}
		(std::borrow::Cow::Owned(view), unfinished)
	}

	/// Grows `view`, the view of the first `view.len()` bytes of `line` (which
	/// end between two characters), to the view of a longer start of `line`:
	/// through the character that holds the byte before `to`, or to the end of
	/// the line. A character is read from the line itself, so one that ends
	/// past `to` is read whole. A run of ASCII is copied, found eight bytes at a
	/// time, and a character of two bytes, the common one, is written from the
	/// table of pairs without the general reading.
	pub(crate) fn extend(&self, line: &[u8], view: &mut Vec<u8>, to: usize) {
		let to = to.min(line.len());
		let mut at = view.len();
		view.reserve(to.saturating_sub(at));
		let named = self.named.get();
		while at < to {
			let byte = line[at];
			if byte < 0x80 {
				let run = 1 + ascii_run(&line[at + 1..to]);
				view.extend_from_slice(&line[at..at + run]);
				at += run;
				continue;
			}
			if self.start[usize::from(byte)] == Start::Lead
				&& let Some(&second) = line.get(at + 1)
				&& self.pair(byte, second) == Pair::Two
			{
				let mark = match named {
					Some(named) => named.find(&line[at..at + 2]).unwrap_or(self.marks.lead[0]),
					None => self.marks.lead[0],
				};
				view.extend_from_slice(&[mark, self.marks.cont]);
				at += 2;
				continue;
			}
			match self.read_at(line, at) {
				Read::Single => {
					view.push(byte);
					at += 1;
				},
				Read::Bad | Read::BadLead => {
					view.push(self.marks.bad);
					at += 1;
				},
				Read::Wide(length) => {
					view.push(self.lead_mark(&line[at..at + length], length));
					view.resize(view.len() + length - 1, self.marks.cont);
					at += length;
				},
			}
		}
	}

	/// What the bytes of `line` at `at`, where a character starts, make. A
	/// character of two bytes is read from the table of pairs; only the first
	/// two bytes of a longer one ask the C library.
	fn read_at(&self, line: &[u8], at: usize) -> Read {
		let byte = line[at];
		match self.start[usize::from(byte)] {
			Start::Single => Read::Single,
			Start::Bad => Read::Bad,
			Start::Lead => {
				let length = match line.get(at + 1).map(|&second| self.pair(byte, second)) {
					Some(Pair::Two) => 2,
					Some(Pair::Longer) => self.longer(&line[at..]),
					Some(Pair::No) | None => 0,
				};
				if length == 0 { Read::BadLead } else { Read::Wide(length) }
			},
		}
	}

	/// What `second` makes after `lead`, a byte that begins a character. The C
	/// library is asked for every second byte of a lead the first time a line
	/// holds it, and its answers are kept.
	fn pair(&self, lead: u8, second: u8) -> Pair {
		self.pairs[usize::from(lead)].get_or_init(|| self.ask_pairs(lead))[usize::from(second)]
	}

	/// What each second byte makes after `lead`, asked of the C library in the
	/// locale.
	fn ask_pairs(&self, lead: u8) -> Box<[Pair; 256]> {
		/// `(size_t) -2`: the bytes begin a character and end before its end.
		const INCOMPLETE: libc::size_t = libc::size_t::MAX - 1;
		let mut seconds = Box::new([Pair::No; 256]);
		// SAFETY: `uselocale` sets this thread's locale alone, and the previous
		// one is put back before returning, with no await in between; `mbrtowc`
		// reads the two bytes, from the all-zero `mbstate_t`.
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return seconds;
			}
			for second in 0..=255u8 {
				let bytes = [lead, second];
				let mut state: libc::mbstate_t = std::mem::zeroed();
				let read = mbrtowc(std::ptr::null_mut(), bytes.as_ptr().cast(), 2, &mut state);
				seconds[usize::from(second)] = if read == 2 {
					Pair::Two
				} else if read == INCOMPLETE && self.longest >= 3 {
					Pair::Longer
				} else {
					Pair::No
				};
			}
			libc::uselocale(previous);
		}
		seconds
	}

	/// The length of the character of three or four bytes that `rest` starts
	/// with, or 0 where none does.
	fn longer(&self, rest: &[u8]) -> usize {
		if self.longest < 3 {
			return 0;
		}
		// SAFETY: `uselocale` sets this thread's locale alone, and the previous
		// one is put back before returning, with no await in between; `mbrtowc`
		// reads at most as many bytes as `rest` holds, from the all-zero
		// `mbstate_t`.
		let read = unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return 0;
			}
			let mut state: libc::mbstate_t = std::mem::zeroed();
			let read = mbrtowc(
				std::ptr::null_mut(),
				rest.as_ptr().cast(),
				rest.len().min(MB_LEN_MAX),
				&mut state,
			);
			libc::uselocale(previous);
			read
		};
		if (3..=self.longest).contains(&read) { read } else { 0 }
	}
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl Drop for CharacterView {
	fn drop(&mut self) {
		// SAFETY: `handle` is the copy `character_view` made, freed once.
		unsafe { libc::freelocale(self.handle) };
	}
}

/// A bracket expression of a pattern, in POSIX's syntax (its `[` and `]`
/// included), and whether `-i` reads it.
#[derive(Clone)]
pub(crate) struct Bracket {
	pub(crate) text:        Vec<u8>,
	pub(crate) ignore_case: bool,
}

/// How many answers of [`BracketMembers`] one [`MemberCache`] keeps, and the
/// bytes one of them takes (its key and answer in the table, and its key in
/// the order of eviction), so that a full cache is [`MEMBER_CACHE_BYTES`].
pub(crate) const MEMBER_CACHE_ENTRIES: usize = 8192;
pub(crate) const MEMBER_ENTRY_BYTES: usize = 32;
pub(crate) const MEMBER_CACHE_BYTES: usize = MEMBER_CACHE_ENTRIES * MEMBER_ENTRY_BYTES;

/// What the C library said of the characters of one search, by bracket and
/// character ([`member_key`]): a search asks once for each distinct character
/// it reaches, and a character asked again is answered from here. The cache
/// stops at [`MEMBER_CACHE_ENTRIES`] answers and [`MEMBER_CACHE_BYTES`] bytes
/// and drops the oldest answer first; an answer dropped is asked again, and
/// the library's cannot change, so a drop costs time alone.
#[derive(Default)]
pub(crate) struct MemberCache {
	answers: rustc_hash::FxHashMap<u64, bool>,
	order:   std::collections::VecDeque<u64>,
}

impl MemberCache {
	pub(crate) fn get(&self, key: u64) -> Option<bool> {
		self.answers.get(&key).copied()
	}

	/// Keeps `holds` for `key`, which `get` did not have.
	pub(crate) fn insert(&mut self, key: u64, holds: bool) {
		while self.order.len() >= MEMBER_CACHE_ENTRIES
			|| (self.order.len() + 1) * MEMBER_ENTRY_BYTES > MEMBER_CACHE_BYTES
		{
			let Some(oldest) = self.order.pop_front() else { break };
			self.answers.remove(&oldest);
		}
		self.answers.insert(key, holds);
		self.order.push_back(key);
	}

	pub(crate) fn len(&self) -> usize {
		self.order.len()
	}

	pub(crate) fn bytes(&self) -> usize {
		self.order.len() * MEMBER_ENTRY_BYTES
	}
}

/// The longest character, in bytes, that [`member_key`] keeps.
pub(crate) const MEMBER_KEY_BYTES: usize = 4;

/// The key of `character` (at most [`MEMBER_KEY_BYTES`] bytes) for the bracket
/// of that number in a [`MemberCache`].
pub(crate) fn member_key(bracket: usize, character: &[u8]) -> u64 {
	let mut bytes = [0u8; MEMBER_KEY_BYTES];
	bytes[..character.len()].copy_from_slice(character);
	((bracket as u64) << 40) | ((character.len() as u64) << 32) | u64::from(u32::from_be_bytes(bytes))
}

/// What the C library's regex says of a character of more than one byte: whether
/// each bracket expression of a pattern holds it, in the locale of a
/// [`ByteLocale`]. GNU grep gives a bracket expression to that regex, which reads
/// a range by the collation of the locale and a class by its tables: a
/// bracket holds, in GB18030, the fullwidth `Ａ` under `-i` and not a hanzi, and
/// a negated one the hanzi. Each bracket is compiled on the first character
/// asked of it, and a character is asked as a line of its own.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(crate) struct BracketMembers {
	handle:   libc::locale_t,
	brackets: Vec<AskedBracket>,
}

/// A bracket of [`BracketMembers`] and its regex, once compiled.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
struct AskedBracket {
	text:  Option<std::ffi::CString>,
	flags: libc::c_int,
	regex: std::sync::OnceLock<Option<CompiledBracket>>,
}

/// A regex `regcomp` made, freed once.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
struct CompiledBracket(Box<libc::regex_t>);

// SAFETY: a regex `regcomp` made is not written by `regexec`, which locks the
// compiled program for the length of a match, so threads may share one.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Send for CompiledBracket {}
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Sync for CompiledBracket {}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl Drop for CompiledBracket {
	fn drop(&mut self) {
		// SAFETY: made by a `regcomp` that succeeded, freed once.
		unsafe { libc::regfree(&mut *self.0) };
	}
}

// SAFETY: as for [`MultibyteWords`]: a locale object is not written once made,
// and `uselocale` only points the calling thread at it.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Send for BracketMembers {}
#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe impl Sync for BracketMembers {}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl BracketMembers {
	/// Whether bracket number `bracket` holds `character`, the bytes of one
	/// character of the locale.
	pub(crate) fn holds(&self, bracket: usize, character: &[u8]) -> bool {
		let Some(asked) = self.brackets.get(bracket) else { return false };
		if character.len() > MB_LEN_MAX {
			return false;
		}
		// SAFETY: `uselocale` sets this thread's locale alone, and the previous
		// one is put back before returning; `regexec` reads the NUL-ended `line`
		// and writes no match (`REG_NOSUB`).
		unsafe {
			let previous = libc::uselocale(self.handle);
			if previous.is_null() {
				return false;
			}
			let regex = asked.regex.get_or_init(|| {
				let text = asked.text.as_ref()?;
				let mut regex = Box::new(std::mem::zeroed::<libc::regex_t>());
				(libc::regcomp(&mut *regex, text.as_ptr(), asked.flags) == 0).then_some(CompiledBracket(regex))
			});
			let held = regex.as_ref().is_some_and(|regex| {
				let mut line = [0 as libc::c_char; MB_LEN_MAX + 1];
				for (slot, &byte) in line.iter_mut().zip(character) {
					*slot = byte as libc::c_char;
				}
				libc::regexec(&*regex.0, line.as_ptr(), 0, std::ptr::null_mut(), 0) == 0
			});
			libc::uselocale(previous);
			held
		}
	}
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
impl Drop for BracketMembers {
	fn drop(&mut self) {
		// SAFETY: `handle` is the copy `bracket_members` made, freed once.
		unsafe { libc::freelocale(self.handle) };
	}
}

/// Elsewhere GNU grep's C library is not the one asked: no characters read.
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(crate) struct CharacterView;

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
impl CharacterView {
	pub(crate) fn forms(&self, _without: &[u8]) -> String {
		String::new()
	}

	pub(crate) fn raw_forms(&self, _end: u8) -> String {
		String::new()
	}

	pub(crate) fn canonical<'l>(&self, line: &'l [u8]) -> (std::borrow::Cow<'l, [u8]>, bool) {
		(std::borrow::Cow::Borrowed(line), false)
	}

	pub(crate) fn extend(&self, line: &[u8], view: &mut Vec<u8>, _to: usize) {
		view.extend_from_slice(&line[view.len()..]);
	}

	pub(crate) fn name_characters(&self, _chars: &[Vec<u8>], _ignore_case: bool) -> bool {
		false
	}

	pub(crate) fn character_len(&self, _bytes: &[u8]) -> Option<usize> {
		None
	}

	pub(crate) fn named_form(&self, _bytes: &[u8]) -> Option<String> {
		None
	}
}

/// Elsewhere GNU grep's C library is not the one asked: no bracket holds a character.
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(crate) struct BracketMembers;

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
impl BracketMembers {
	pub(crate) fn holds(&self, _bracket: usize, _character: &[u8]) -> bool {
		false
	}
}

/// Elsewhere GNU grep's C library is not the one asked: no characters read.
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(crate) struct MultibyteWords;

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
impl MultibyteWords {
	fn start_before(&self, _line: &[u8], _from: usize) -> usize {
		0
	}

	fn read(&self, classes: &mut WordClasses, _line: &[u8], _limit: usize) {
		classes.active = false;
	}
}

/// Elsewhere GNU grep's C library is not the one asked: no byte locale.
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
impl ByteLocale {
	pub(crate) fn ask(_host: &Host) -> Option<Self> {
		None
	}

	pub(crate) fn list_bytes(
		&self,
		_list: &[u8],
		_ignore_case: bool,
		_terminator: u8,
	) -> ListedBytes {
		ListedBytes::Unread
	}

	pub(crate) fn refuses_range(&self, _pattern: &[u8], _extended: bool, _ignore_case: bool) -> bool {
		false
	}

	pub(crate) fn lowest_trail_byte(&self) -> u8 {
		0x80
	}

	pub(crate) fn is_multibyte(&self) -> bool {
		false
	}

	pub(crate) fn case_fold_lengthens(&self, _patterns: &[Vec<u8>]) -> bool {
		false
	}

	pub(crate) fn case_table_lengthens(&self) -> bool {
		false
	}

	pub(crate) fn pattern_holds_bracket(&self, _patterns: &[Vec<u8>]) -> bool {
		false
	}

	pub(crate) fn pattern_repeats_multibyte(&self, _patterns: &[Vec<u8>]) -> bool {
		false
	}

	pub(crate) fn character_length(&self, _bytes: &[u8]) -> usize {
		1
	}

	pub(crate) fn lone_characters(&self) -> [bool; 256] {
		[true; 256]
	}

	pub(crate) fn max_character_bytes(&self) -> usize {
		1
	}

	pub(crate) fn bracket_members(&self, _brackets: &[Bracket]) -> Option<BracketMembers> {
		None
	}

	pub(crate) fn multibyte_words(&self) -> Option<MultibyteWords> {
		None
	}

	pub(crate) fn character_view(&self) -> Option<CharacterView> {
		None
	}
}

/// What [`ByteLocale::list_bytes`] found.
#[derive(Clone)]
pub(crate) enum ListedBytes {
	/// The bytes the expression holds.
	Bytes([bool; 256]),
	/// The C library refused a range: `Invalid range end`.
	InvalidRange,
	/// The expression is not one it could be asked.
	Unread,
}

/// Whether the shell's `LC_COLLATE` orders characters by code point: the C and
/// POSIX locales, and C.UTF-8, which has the C locale's order. Every other
/// locale orders them by a collation table, which decides where a range of a
/// bracket expression runs. An environment the system cannot load is the C
/// locale too ([`collation_locale_failed`]): a utility whose `setlocale` fails
/// stays in it, whatever the names spell.
pub(crate) fn collation_is_codepoint(host: &Host) -> bool {
	let named_c = shell_locale(host, "LC_COLLATE").is_none_or(|name| {
		let language = name.split(['.', '@']).next().unwrap_or(name);
		language == "C" || language == "POSIX"
	});
	#[cfg(unix)]
	{
		return named_c || collation_locale_failed(host);
	}
	#[cfg(not(unix))]
	named_c
}

/// Whether a codeset libc named is UTF-8, in either of its spellings.
#[cfg(unix)]
fn is_utf8_charset(codeset: &str) -> bool {
	codeset.eq_ignore_ascii_case("utf-8") || codeset.eq_ignore_ascii_case("utf8")
}

/// The categories a GNU utility's `setlocale(LC_ALL, "")` loads, by the
/// variable that names each and its `newlocale` mask: the six POSIX ones
/// and, with glibc, the six it adds.
#[cfg(unix)]
const SETLOCALE_CATEGORIES: &[(&str, libc::c_int)] = &[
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

/// Whether a GNU utility started with the environment `var` reads would run
/// with a UTF-8 `LC_CTYPE`, for a caller with no [`Host`] (pi-shell's
/// `timeout` and `nohup`; a caller with one asks [`ctype_is_utf8`]).
///
/// The utility's `setlocale(LC_ALL, "")` takes each category from `LC_ALL`,
/// then the category's own variable, then `LANG`, and fails as a whole when
/// any one of them does not load, leaving the C locale: coreutils 9.4
/// quotes `'…'` under `LC_CTYPE=C.UTF-8 LC_TIME=xx_YY.UTF-8` (no such
/// locale). Otherwise the answer is whether the `LC_CTYPE` name has a UTF-8
/// codeset.
///
/// The locales load in pi's own process, so from pi's own `LOCPATH`, not
/// from a `LOCPATH` that `var` gives otherwise: glibc reads `LOCPATH` only
/// from the loading process's environment, and looks a locale name up under
/// those directories even when the name is an absolute path (glibc 2.39: a
/// locale in a directory of one's own loads with `LOCPATH` naming that
/// directory, and never by its absolute path). Setting `LOCPATH` in pi's
/// environment to ask would change it under every other thread.
pub fn ctype_is_utf8_in<'v>(var: impl Fn(&str) -> Option<&'v str>) -> bool {
	let named = |category: &str| {
		["LC_ALL", category, "LANG"]
			.into_iter()
			.find_map(|key| var(key).filter(|value| !value.is_empty()))
	};
	let Some(ctype) = named("LC_CTYPE") else {
		return false;
	};
	#[cfg(unix)]
	if !SETLOCALE_CATEGORIES
		.iter()
		.all(|&(category, mask)| named(category).is_none_or(|name| locale_loadable(name, mask)))
	{
		return false;
	}
	codeset_is_utf8(ctype)
}

/// [`gnu_quote_bytes`] of a name that is text.
pub fn gnu_quote(utf8: bool, name: &str) -> String {
	gnu_quote_bytes(utf8, name.as_bytes())
}

/// `name` in quotes, as coreutils 9.7's `env` and `timeout` name a command
/// they cannot run: `‘…’` in a UTF-8 locale (`utf8`) and `'…'` in C. Inside
/// the quotes a backslash and the closing quote take a backslash before
/// them, and what the locale cannot print takes [`push_escaped`]'s escapes:
/// in C each byte outside printable ASCII, in UTF-8 each byte of an invalid
/// sequence and each character [`printable`] refuses. The opening quote and
/// `"` stay as they are, and so does `'` in UTF-8: `‘it's’`, `'it\'s'`.
pub fn gnu_quote_bytes(utf8: bool, name: &[u8]) -> String {
	let (open, close) = if utf8 { ('\u{2018}', '\u{2019}') } else { ('\'', '\'') };
	let mut out = String::with_capacity(name.len() + 2 * close.len_utf8());
	out.push(open);
	for_each_unit(name, utf8, |unit| match unit {
		Ok(c) if c == '\\' || c == close => {
			out.push('\\');
			out.push(c);
		},
		Ok(c) if printable(c) => out.push(c),
		Ok(c) => push_escaped(&mut out, c),
		Err(byte) => push_octal(&mut out, byte),
	});
	out.push(close);
	out
}

/// [`gnu_quote_shell_bytes`] of a name that is text.
pub fn gnu_quote_shell(utf8: bool, name: &str) -> String {
	gnu_quote_shell_bytes(utf8, name.as_bytes())
}

/// `name` as a shell word, as coreutils 9.7's `nohup` writes a program it
/// cannot run: a word a POSIX shell reads back as the same bytes, between
/// ASCII quotes in every locale. It goes between single quotes, a `'` in it
/// is written `'\''`, and each run of what the locale cannot print is
/// written as `$'…'` between them, with [`push_escaped`]'s escapes:
/// `'a'$'\n''b'`, `''$'\377'`. A name that holds a `'` and only printable
/// characters, none of which [`keeps_single_quotes`], goes between double
/// quotes instead: `"it's"`.
pub fn gnu_quote_shell_bytes(utf8: bool, name: &[u8]) -> String {
	if name.contains(&b'\'')
		&& let Ok(text) = std::str::from_utf8(name)
		&& (utf8 || text.is_ascii())
		&& text.char_indices().all(|(at, c)| printable(c) && !keeps_single_quotes(at, c))
	{
		return format!("\"{text}\"");
	}
	let mut out = String::with_capacity(name.len() + 2);
	out.push('\'');
	// Whether `out` ends inside a `$'…'` run.
	let mut escaping = false;
	for_each_unit(name, utf8, |unit| match unit {
		Ok('\'') => {
			out.push_str("'\\''");
			escaping = false;
		},
		Ok(c) if printable(c) => {
			if escaping {
				out.push_str("''");
				escaping = false;
			}
			out.push(c);
		},
		_ => {
			if !escaping {
				out.push_str("'$'");
				escaping = true;
			}
			match unit {
				Ok(c) => push_escaped(&mut out, c),
				Err(byte) => push_octal(&mut out, byte),
			}
		},
	});
	out.push('\'');
	out
}

/// Whether `c`, at byte `at` of a name holding a `'`, keeps the name out of
/// double quotes in [`gnu_quote_shell_bytes`]. Measured with `nohup` over
/// every name of up to three printable ASCII characters: these 21
/// characters do, `#` and `~` only after the first character.
fn keeps_single_quotes(at: usize, c: char) -> bool {
	match c {
		'#' | '~' => at > 0,
		'!' | '"' | '$' | '&' | '(' | ')' | '*' | ';' | '<' | '=' | '>' | '?' | '[' | '\\' | '^'
		| '`' | '{' | '|' | '}' => true,
		_ => false,
	}
}

/// Calls `f` with each unit of `name` as the locale reads it: `Ok` with a
/// character, or `Err` with a byte that is not part of one (in C each byte
/// outside ASCII, in UTF-8 each byte of an invalid sequence).
fn for_each_unit(name: &[u8], utf8: bool, mut f: impl FnMut(Result<char, u8>)) {
	if utf8 {
		for chunk in name.utf8_chunks() {
			chunk.valid().chars().for_each(|c| f(Ok(c)));
			chunk.invalid().iter().for_each(|&byte| f(Err(byte)));
		}
	} else {
		for &byte in name {
			f(if byte.is_ascii() { Ok(char::from(byte)) } else { Err(byte) });
		}
	}
}

/// Whether a name is written with `c` as it is: every assigned character but
/// the controls and the line and paragraph separators (U+2028, U+2029).
/// Private-use and format characters count as printable; unassigned code
/// points and noncharacters do not. Measured on every code point under
/// glibc 2.41's `C.UTF-8`, the set is exactly that of Unicode 16.0, the
/// version of `xutf`'s categories.
fn printable(c: char) -> bool {
	!matches!(
		c.general_category(),
		GeneralCategory::Control
			| GeneralCategory::Surrogate
			| GeneralCategory::Unassigned
			| GeneralCategory::LineSeparator
			| GeneralCategory::ParagraphSeparator
	)
}

/// Appends the escape of a character the locale cannot print: its C letter
/// escape (`\a \b \t \n \v \f \r`), or else `\` and three octal digits for
/// each of its UTF-8 bytes.
fn push_escaped(out: &mut String, c: char) {
	let letter = match c {
		'\x07' => 'a',
		'\x08' => 'b',
		'\t' => 't',
		'\n' => 'n',
		'\x0b' => 'v',
		'\x0c' => 'f',
		'\r' => 'r',
		_ => {
			for &byte in c.encode_utf8(&mut [0; 4]).as_bytes() {
				push_octal(out, byte);
			}
			return;
		},
	};
	out.push('\\');
	out.push(letter);
}

/// Appends `byte` as `\` and three octal digits.
fn push_octal(out: &mut String, byte: u8) {
	out.push('\\');
	for shift in [6, 3, 0] {
		out.push(char::from(b'0' + ((byte >> shift) & 7)));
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
/// bytes: the locale must be UTF-8 (uucore's rule) and the shell's locale
/// environment must initialise (GNU falls back to byte order otherwise).
/// `sort` orders lines with it and `comm` merges with it, so `sort | comm`
/// agree in every locale.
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

/// Whether a GNU utility's own `setlocale(LC_ALL, "")` would have failed and
/// left it in the C locale -- GNU's "failed to set locale", after which text
/// compares by bytes. It fails as a whole when any one category's data is
/// missing, so asking about `LC_COLLATE` alone answers a different question.
/// A locale libc could not be asked about is not a failure either: it is
/// reported where it is read, and the names stand.
#[cfg(unix)]
pub(crate) fn collation_locale_failed(host: &Host) -> bool {
	matches!(shell_locale_initialises(host), ShellLocale::C)
}

/// Windows has no system locale to load; `LC_ALL=missing` stands in for an
/// unloadable one.
#[cfg(not(unix))]
pub(crate) fn collation_locale_failed(host: &Host) -> bool {
	host.var("LC_ALL") == Some("missing")
}

/// Whether the system can load `locale` for the categories in `mask`, in
/// this process's own locale environment. [`locale_loadable_in_shell`] is
/// the same question in the shell's.
///
/// Probed with `newlocale` rather than `setlocale`, which would change the C
/// locale of the whole host process — except for a name carrying a `;`,
/// which `newlocale` splits per category where `setlocale`, what every
/// caller models, takes it whole ([`reads_as_a_composite`]). Such a name
/// goes to the utility, and to the only answer libc gives to "would
/// `setlocale` take this": whether it complained. `charmap` cannot stand in
/// for that, because a locale whose charset is the C one and a name that
/// loaded nothing both print `ANSI_X3.4-1968` — a cleanly generated German
/// locale named `de_DE@ascii;valid` loads with the C charset and a decimal
/// comma, and reading its charset called both its ctype and its numerics
/// absent. The category `mask` names is the one set in the child, so the
/// answer is about that category and not about `LC_CTYPE` standing in for
/// it.
#[cfg(unix)]
pub(crate) fn locale_loadable(locale: &str, mask: libc::c_int) -> bool {
	if reads_as_a_composite(locale) {
		let ours: LocaleEnv = LOCALE_ENV_VARS.map(|name| std::env::var_os(name).filter(|v| !v.is_empty()));
		// This entry point answers about this process's own environment, so
		// a query it cannot put to libc is not a yes.
		return matches!(locale_utility_accepts(&category_variables(mask), locale, &ours, None), Loadable::Yes);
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

/// Whether the system can load a locale, when libc could be asked at all.
#[cfg(unix)]
pub(crate) enum Loadable {
	/// libc loads it.
	Yes,
	/// libc does not.
	No,
	/// libc could not be asked, for the reason given. Not a no: reading it
	/// as one puts the caller in the C locale on no evidence.
	Unasked(String),
}

/// Whether the system can load `locale` for the categories in `mask` as a
/// command the shell starts would: with the shell's locale search path and
/// working directory, not this process's.
///
/// The question the callers ask is about the shell's locale, so the context
/// has to be the shell's too — a locale only its `LOCPATH` can reach is
/// loadable for the reference and was not for this. When the shell's locale
/// environment is the one this process already carries and the name is an
/// ordinary one, the answer still comes from `newlocale` here and no
/// process is started.
#[cfg(unix)]
pub(crate) fn locale_loadable_in_shell(host: &Host, locale: &str, mask: libc::c_int) -> Loadable {
	let shell: LocaleEnv =
		LOCALE_ENV_VARS.map(|name| host.var(name).filter(|value| !value.is_empty()).map(std::ffi::OsString::from));
	let ours: LocaleEnv = LOCALE_ENV_VARS.map(|name| std::env::var_os(name).filter(|value| !value.is_empty()));
	let child = host.child_env();
	let shell_cwd = child.native_cwd().ok();
	let ours_cwd = std::env::current_dir().ok();
	let relative = needs_working_directory(&shell) || needs_working_directory(&ours);
	let same_cwd = !relative || (shell_cwd.is_some() && shell_cwd == ours_cwd.as_deref());
	if shell == ours && same_cwd && !reads_as_a_composite(locale) {
		return match locale_loadable(locale, mask) {
			true => Loadable::Yes,
			false => Loadable::No,
		};
	}
	let cwd = match needs_working_directory(&shell) {
		false => None,
		true => match shell_cwd {
			Some(cwd) => Some(cwd),
			None => {
				return Loadable::Unasked(
					"the shell's locale environment is relative to a working directory no process can name"
						.to_owned(),
				);
			},
		},
	};
	locale_utility_accepts(&category_variables(mask), locale, &shell, cwd)
}

/// Where libc looks for locale data, and for the charset aliases it checks
/// that data against: `LOCPATH` on glibc (musl reads `MUSL_LOCPATH`),
/// `PATH_LOCALE` on the
/// BSDs, `LOCALE_ARCHIVE` for glibc's archive, and `GCONV_PATH` for the
/// conversion configuration that `findlocale.c` compares a name's codeset
/// through (`__gconv_compare_alias`; measured: an alias-only `GCONV_PATH`
/// decides whether `astra.ASTRA_CUSTOM` loads at all). All are read from the
/// *process* environment, which the shell's exported variables never reach
/// (see [`Host::var`]), so a locale only the shell can see has to be
/// resolved somewhere that does see them.
///
/// `LD_*` is deliberately not one of them. These four choose the data libc
/// reads once a program is running, which is the question; `LD_*` chooses
/// the code the program runs, and which program answers is this code's
/// choice, never the caller's.
#[cfg(unix)]
const LOCALE_ENV_VARS: [&str; 4] = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"];

/// The values of [`LOCALE_ENV_VARS`] in one environment, empty read as unset.
#[cfg(unix)]
type LocaleEnv = [Option<std::ffi::OsString>; 4];

/// What libc reports for a locale name, and whether libc could be asked at
/// all.
#[cfg(unix)]
#[derive(Debug)]
pub(crate) enum Codeset {
	/// `nl_langinfo(CODESET)` for the loaded locale, in libc's own spelling:
	/// `ISO-8859-1` for an alias like a generated bare `en_US`, whose name
	/// carries no codeset at all.
	Loaded(String),
	/// libc cannot load the name, which is what `setlocale` finds there: it
	/// fails and leaves the C locale in place.
	Unloadable,
	/// The question could not be put to libc in the shell's context, for the
	/// reason given. This is not an answer: reading it as the C locale would
	/// silently escape names the reference prints, so the caller reports it.
	Unasked(String),
}

/// Whether `newlocale` would read `name` as a *composite* — `LC_CTYPE=…;
/// LC_TIME=…`, split per category (`locale/newlocale.c`, on `strchr (locale,
/// ';')`) — where `setlocale(CATEGORY, …)` takes the whole string as the
/// name of one locale's data.
///
/// The reference does the latter, so a name with a `;` in it is never
/// answered from `newlocale` here: with no data of that name the reference
/// gets the C locale (measured: `LC_ALL=LC_CTYPE=astra;LC_TIME=C` reports
/// `ANSI_X3.4-1968`), and with data literally so named it loads it
/// (measured: `ISO-8859-1`, and rsync 3.5.1 prints `ünï.txt`). `=` on its
/// own is not part of this: `newlocale` reads it literally too.
#[cfg(unix)]
fn reads_as_a_composite(name: &str) -> bool {
	name.contains(';')
}

/// The codeset `nl_langinfo(CODESET)` reports once `locale` is loaded for
/// `LC_CTYPE`, as a command the shell starts would see it.
///
/// `env` is the shell's environment and `child` its child-process settings
/// ([`ChildEnv`], which carries the shell's working directory).
///
/// **Why this is not a call in this process.** libc reads the locale search
/// path from the process environment and from nowhere else: `newlocale`
/// calls `getenv ("LOCPATH")` itself (glibc 2.39 `locale/newlocale.c`), and
/// no entry point takes a search path as an argument. Applying the shell's
/// through the host's own libc would mean `setenv`, a process-wide write
/// every other thread's `getenv` can read. Handing libc an absolute locale
/// *name* is no way around that either: `_nl_make_l10nflist` still prefixes
/// every search-path entry to the name, so an absolute name resolves only
/// through an entry that puts nothing before its leading `/` — the entry `/`
/// itself, or an empty entry, which is joined as `"" + "/" + name`.
/// `LOCPATH=/`, `LOCPATH=:` and `LOCPATH=/not-real:` all load one;
/// `LOCPATH=/not-real`, `LOCPATH=:/not-real` (argz drops the leading
/// separator) and an unset `LOCPATH` do not (measured on glibc 2.39). Nor
/// does libc "refuse only a `.` or a `..` component": `valid_locale_name`
/// (`locale/findlocale.c`) rejects a name longer than 255 bytes, a `..`
/// component, and any name that contains a `/` without starting with one; a
/// single-dot component passes that check and then finds nothing, with
/// `errno` untouched rather than set to `EINVAL` (measured).
///
/// None of that makes an in-process answer *impossible*: a second libc in
/// its own `dlmopen(LM_ID_NEWLM, …)` namespace, with an environment vector
/// that namespace owns, answers while the host libc's locale lock is held,
/// and a review measured it doing so. It is glibc-specific and it doubles
/// the libc in the address space, so this takes the plain route instead — a
/// process whose environment this code builds: the system's `locale` utility
/// ([`codeset_from_locale_utility`]). While the shell's locale environment
/// and working directory are the ones this process already has, no process
/// is started at all and the answer comes from `newlocale` here.
#[cfg(unix)]
pub(crate) fn loaded_codeset(
	locale: &str,
	env: &dyn Fn(&str) -> Option<String>,
	child: Option<&crate::host::ChildEnv>,
) -> Codeset {
	// C and POSIX never reach the search path: glibc answers them from the
	// data in the library itself, before it looks at `LOCPATH`
	// (`findlocale.c`, `_nl_find_locale`).
	if locale == "C" || locale == "POSIX" {
		return loaded_codeset_here(locale);
	}
	let shell: LocaleEnv =
		LOCALE_ENV_VARS.map(|name| env(name).filter(|value| !value.is_empty()).map(std::ffi::OsString::from));
	let shell_cwd = child.and_then(|child| child.native_cwd().ok());
	let shared_context = shares_locale_context(&shell, shell_cwd);
	// A name `newlocale` would split per category has to go to the utility
	// even when nothing else would send it there, because only `setlocale`
	// reads it the way the reference does.
	if shared_context && !reads_as_a_composite(locale) {
		return loaded_codeset_here(locale);
	}
	let cwd = match needs_working_directory(&shell) {
		false => None,
		true => match shell_cwd {
			Some(cwd) => Some(cwd),
			None => {
				return Codeset::Unasked(
					"the shell's locale environment is relative to a working directory no process can name"
						.to_owned(),
				);
			},
		},
	};
	codeset_from_locale_utility(locale, &shell, cwd)
}

/// Whether this process's libc reads locale data as a command the shell
/// starts would, with the shell's locale environment `shell` and working
/// directory `shell_cwd`: the environment is this process's own, and the
/// working directory is the same wherever an entry of it is relative to one.
///
/// The working directory is part of the question only while something is
/// relative to it. Asking for it otherwise would let a directory no process
/// can enter decide the locale, which it does not for the reference binary.
#[cfg(unix)]
fn shares_locale_context(shell: &LocaleEnv, shell_cwd: Option<&std::path::Path>) -> bool {
	let ours: LocaleEnv = LOCALE_ENV_VARS.map(|name| std::env::var_os(name).filter(|value| !value.is_empty()));
	let ours_cwd = std::env::current_dir().ok();
	let relative = needs_working_directory(shell) || needs_working_directory(&ours);
	let same_cwd = !relative || (shell_cwd.is_some() && shell_cwd == ours_cwd.as_deref());
	*shell == ours && same_cwd
}

/// What `nl_langinfo(CODESET)` reports for the C locale, in libc's spellings.
#[cfg(unix)]
fn is_c_charset(codeset: &str) -> bool {
	["ANSI_X3.4-1968", "US-ASCII", "ASCII"].iter().any(|name| codeset.eq_ignore_ascii_case(name))
}

/// [`loaded_codeset`] through this process's own locale data.
#[cfg(unix)]
fn loaded_codeset_here(locale: &str) -> Codeset {
	let Ok(name) = std::ffi::CString::new(locale) else {
		return Codeset::Unloadable;
	};
	// SAFETY: `name` is a valid NUL-terminated string; the locale object is
	// used only for this query and freed before returning, and the codeset
	// string it lends out is copied first.
	unsafe {
		let handle = libc::newlocale(libc::LC_CTYPE_MASK, name.as_ptr(), std::ptr::null_mut());
		if handle.is_null() {
			return Codeset::Unloadable;
		}
		let codeset = codeset_of_locale(handle);
		let answer = match codeset.is_null() {
			true => Codeset::Unloadable,
			false => Codeset::Loaded(std::ffi::CStr::from_ptr(codeset).to_string_lossy().into_owned()),
		};
		libc::freelocale(handle);
		answer
	}
}

/// `nl_langinfo_l(CODESET, …)`, which the Rust bindings declare on Linux
/// and not on the BSDs, where the C library has it all the same.
///
/// # Safety
///
/// `handle` is a live locale object, and the string it lends out lives only
/// until that object is freed.
#[cfg(target_os = "linux")]
unsafe fn codeset_of_locale(handle: libc::locale_t) -> *mut libc::c_char {
	// SAFETY: the caller's contract.
	unsafe { libc::nl_langinfo_l(libc::CODESET, handle) }
}

/// `nl_langinfo_l(CODESET, …)`, declared here because the Rust bindings do
/// not declare it for this target.
///
/// # Safety
///
/// As for the Linux one.
#[cfg(all(unix, not(target_os = "linux")))]
unsafe fn codeset_of_locale(handle: libc::locale_t) -> *mut libc::c_char {
	unsafe extern "C" {
		fn nl_langinfo_l(item: libc::nl_item, locale: libc::locale_t) -> *mut libc::c_char;
	}
	// SAFETY: the caller's contract, and `CODESET` is the item this asks for.
	unsafe { nl_langinfo_l(libc::CODESET, handle) }
}

/// Whether an entry of `value` makes `name` resolve against the working
/// directory of whichever process libc runs in.
///
/// An empty entry is not one of those: glibc builds a search path with
/// `argz_create_sep`, which drops a leading or repeated separator and keeps a
/// trailing one as an empty directory name, and an empty name prefixes the
/// locale with `/` — the root, not the working directory (measured:
/// `LOCPATH=/nonexistent:` reads `/<name>/LC_CTYPE`). A value that is one
/// file name rather than a list, such as `LOCALE_ARCHIVE`, is split here
/// too: no value is ever rewritten, so the only cost of reading a colon in
/// one as a separator is asking for a working directory that is then the
/// right one anyway.
///
/// `PATH_LOCALE` is the BSDs' variable and no libc that runs on Linux reads
/// it, so a relative value in it cannot send a lookup there to the working
/// directory. It is still passed to the child; it just does not decide
/// whether the child needs a directory to be put in.
#[cfg(unix)]
fn entry_resolves_against_cwd(name: &str, value: &std::ffi::OsStr) -> bool {
	use std::os::unix::ffi::OsStrExt as _;

	if cfg!(target_os = "linux") && name == "PATH_LOCALE" {
		return false;
	}
	value.as_bytes().split(|&byte| byte == b':').any(|entry| !entry.is_empty() && entry[0] != b'/')
}

/// Whether a locale environment needs the working directory of the process
/// libc runs in ([`entry_resolves_against_cwd`]).
#[cfg(unix)]
fn needs_working_directory(env: &LocaleEnv) -> bool {
	LOCALE_ENV_VARS
		.iter()
		.zip(env)
		.any(|(name, value)| value.as_ref().is_some_and(|value| entry_resolves_against_cwd(name, value)))
}

/// Where the system's `locale` utility lives. Absolute and fixed: neither the
/// caller's `PATH` nor the shell's working directory — which a relative entry
/// of any `PATH` names for a child started there — may choose the program
/// that answers.
#[cfg(unix)]
const LOCALE_UTILITIES: [&str; 2] = ["/usr/bin/locale", "/bin/locale"];

/// How long that utility may take, counted from just before the spawn. A
/// locale load is a handful of file reads, so this bounds only the case where
/// it cannot finish at all — a search-path entry whose `LC_CTYPE` is a FIFO
/// nobody writes to, say, which blocks the reference binary for ever as well.
#[cfg(unix)]
const LOCALE_QUERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// The most the utility may write before its output stops being one codeset.
#[cfg(unix)]
const LOCALE_ANSWER_LIMIT: usize = 1024;

/// Why a query produced no answer: the words the caller reports.
#[cfg(unix)]
struct Unanswered(String);

/// [`loaded_codeset`] as a process the shell starts would see it: the
/// system's `locale` utility, which reports `nl_langinfo(CODESET)` after
/// `setlocale(LC_CTYPE, "")` — the two calls rsync itself makes for this.
///
/// The utility is started by `start_locale_utility`, whose child makes only
/// async-signal-safe calls before its `execve`, so the utility runs in a
/// fresh address space: no lock copied out of a thread that held it, and no
/// restriction to async-signal-safe calls. It starts with this thread's
/// signal mask, as any exec'd program does, plus any signal whose handler
/// could not be replaced; that cannot strand the query, because the deadline
/// is the parent's and the child has no part in enforcing it. It is named by an
/// absolute path, put in its own process group so that neither it nor a
/// descendant it leaves *in that group* outlives the query — one that calls
/// `setsid` leaves the group and is beyond this, as process-group semantics
/// imply — and handed an environment built here —
/// [`LOCALE_ENV_VARS`] as the shell set them, and `LC_CTYPE` — so no `PATH`
/// or `LD_*` of anyone else's reaches it.
///
/// Its working directory is the shell's whenever a value is relative to one,
/// set by the child's `chdir` before its `execve` rather than by rewriting the
/// value: a directory name is not a list element, and one containing `:` has
/// no spelling inside `LOCPATH` at all.
///
/// **A `chdir` that fails ends the query.** It is tempting to drop the
/// relative entries and ask again, and it is wrong: the error says nothing
/// about what the reference resolves from a directory it is already inside.
/// `EACCES` can come from an ancestor the reference never traverses;
/// `ENOENT` and `ENOTDIR` can mean the directory was renamed rather than
/// removed; and a removed directory's parent is reached by `./../` as well
/// as by `../`. Dropping entries also moves where the answer comes from: an
/// emptied `LOCPATH` turns glibc's locale archive back on (`findlocale.c`
/// consults it only when `locale_path == NULL`), which read `LOCPATH=missing`
/// from an unenterable working directory as the archive's `UTF-8` where the
/// reference reports `ANSI_X3.4-1968`. All of those are reported instead.
///
/// That is a deliberate reversal, not an oversight: an earlier revision
/// answered `ISO-8859-1` for `LOCPATH=missing:/…/latin` from a working
/// directory with mode 0600, which is what the reference answers there. No
/// process can enter that directory — the reference is in it, it did not
/// enter it — so the agreement was luck rather than derivation, and the same
/// reasoning gave wrong answers everywhere else it was tried. One matching
/// row is not worth six unsound ones.
///
/// A narrower version of that fallback was tried and withdrawn too — its
/// withdrawal changed 47 recorded answers, ten prefix cases replayed in
/// each of three directory conditions plus 15 delta and 2 strict
/// spellings. It cut the search path at its first relative entry and asked
/// the prefix, on the reasoning that libc takes the first directory whose
/// data loads. It
/// does not — `intl/l10nflist.c` tries each *name* candidate across every
/// directory before moving to the next candidate, so for `astra@special` a
/// prefix holding fallback data named `astra` answered `ISO-8859-1` where
/// the reference, inside the directory, found exact-name data further
/// along and answered `UTF-8`. Cutting can also invent a source:
/// `/nonexistent::missing` cut to `/nonexistent:` ends in an empty entry,
/// which is the root, and that loaded an absolute name the whole list never
/// would have. Two wrong affirmative answers are worse than the report they
/// replaced.
///
/// The working directory reaches the child as a pathname, so a directory
/// replaced between this call and the child's `chdir` is entered in place of
/// the one the shell sits in. [`crate::host::ChildEnv`] holds a pathname and
/// starts every other command of the shell's the same way; closing that
/// would take a different representation of the shell's working directory.
#[cfg(unix)]
fn codeset_from_locale_utility(locale: &str, env: &LocaleEnv, cwd: Option<&std::path::Path>) -> Codeset {
	match locale_utility_charmap(locale, env, cwd) {
		Ok(codeset) => Codeset::Loaded(codeset),
		Err(Unanswered(why)) => Codeset::Unasked(why),
	}
}

/// Which of the utility's streams the answer pipe carries. Only one is
/// taken, because taking both would cost a second pipe and the lookup's
/// whole margin under a tight descriptor limit is two descriptors.
#[cfg(unix)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Ask {
	/// The codeset on standard output, diagnostics discarded.
	Codeset,
	/// The diagnostics on standard error, output discarded: glibc's `locale`
	/// writes there, and nowhere else, when a category of the environment
	/// could not be set, and writes nothing at all when every one of them
	/// was (measured on glibc 2.39, including a search path naming
	/// directories that do not exist). That is the only answer libc gives to
	/// "would `setlocale` take this name", and `charmap` cannot stand in for
	/// it: a locale whose charset is the C one and a name that loaded
	/// nothing both print `ANSI_X3.4-1968`.
	Diagnostics,
}

/// Whether the utility could set `category` to `locale` — that is, whether
/// `setlocale(category, "")` would take that name — in the environment
/// given.
///
/// Two things have to hold, and the second is not implied by the first: the
/// utility said nothing on its standard error, *and* it gave a whole,
/// well-formed reply. Silence on its own is not an answer — a utility that
/// exits 0 writing nothing, and one that floods its standard output with
/// 200,000 bytes and no diagnostic, both pass the quiet test and have
/// reported nothing. That costs a second query, which is why the codeset
/// one is only asked once the quiet one has passed.
#[cfg(unix)]
fn locale_utility_accepts(
	categories: &[&str],
	locale: &str,
	env: &LocaleEnv,
	cwd: Option<&std::path::Path>,
) -> Loadable {
	let program = LOCALE_UTILITIES.iter().copied().find(|at| std::fs::metadata(at).is_ok_and(|m| m.is_file()));
	let Some(program) = program else {
		return Loadable::Unasked(format!(
			"there is no locale utility at {} or {}",
			LOCALE_UTILITIES[0], LOCALE_UTILITIES[1]
		));
	};
	locale_utility_accepts_at(std::path::Path::new(program), categories, locale, env, cwd)
}

/// [`locale_utility_accepts`] against one named program.
#[cfg(unix)]
fn locale_utility_accepts_at(
	program: &std::path::Path,
	categories: &[&str],
	locale: &str,
	env: &LocaleEnv,
	cwd: Option<&std::path::Path>,
) -> Loadable {
	let said = match locale_utility_output_at(program, categories, locale, env, cwd, Ask::Diagnostics) {
		Ok(said) => said,
		Err(Unanswered(why)) => return Loadable::Unasked(why),
	};
	if !said.is_empty() {
		return Loadable::No;
	}
	let printed = match locale_utility_output_at(program, categories, locale, env, cwd, Ask::Codeset) {
		Ok(printed) => printed,
		Err(Unanswered(why)) => return Loadable::Unasked(why),
	};
	match validated_codeset(&printed) {
		Some(_) => Loadable::Yes,
		None => {
			let shown = String::from_utf8_lossy(&printed[..printed.len().min(40)]).into_owned();
			Loadable::Unasked(format!("the locale utility reported {shown:?} where one codeset was due"))
		},
	}
}

/// [`locale_utility_accepts_at`] against a utility a test puts in place of
/// the system's.
#[cfg(all(unix, test))]
pub(crate) fn utility_accepts_for_test(program: &std::path::Path, locale: &str) -> Loadable {
	locale_utility_accepts_at(program, &["LC_CTYPE"], locale, &LOCALE_ENV_VARS.map(|_| None), None)
}

/// Every category `mask` names, as the environment variables the utility
/// reads them from.
///
/// Not `LC_ALL`: naming that would make the child require *every* category
/// to load, which is a stricter question than the mask asked. A shell that
/// names German data for `LC_CTYPE` and `LC_NUMERIC` and nothing else
/// initialises — `setlocale(LC_ALL, "")` succeeds there because every
/// other category selects C — and translating the pair to `LC_ALL` said it
/// did not, which put a newline inside `é` and C ordering into `sort -sn`.
#[cfg(unix)]
fn category_variables(mask: libc::c_int) -> Vec<&'static str> {
	LOCALE_CATEGORIES.iter().filter(|(_, bit)| mask & bit != 0).map(|(name, _)| *name).collect()
}

/// The body of [`codeset_from_locale_utility`]: one whole, validated
/// codeset, or why there is none.
#[cfg(unix)]
fn locale_utility_charmap(
	locale: &str,
	env: &LocaleEnv,
	cwd: Option<&std::path::Path>,
) -> Result<String, Unanswered> {
	locale_utility_charmap_with(&["LC_CTYPE"], locale, env, cwd)
}

/// [`locale_utility_charmap`] with `locale` named for some other category,
/// which is how a loadability query checks that the utility replied at all.
#[cfg(unix)]
fn locale_utility_charmap_with(
	categories: &[&str],
	locale: &str,
	env: &LocaleEnv,
	cwd: Option<&std::path::Path>,
) -> Result<String, Unanswered> {
	let printed = locale_utility_output(categories, locale, env, cwd, Ask::Codeset)?;
	validated_codeset(&printed).ok_or_else(|| {
		let shown = String::from_utf8_lossy(&printed[..printed.len().min(40)]).into_owned();
		Unanswered(format!("the locale utility reported {shown:?} where one codeset was due"))
	})
}

/// What the first locale utility that is there writes on the stream `ask`
/// names, with `category` set to `locale`.
#[cfg(unix)]
fn locale_utility_output(
	categories: &[&str],
	locale: &str,
	env: &LocaleEnv,
	cwd: Option<&std::path::Path>,
	ask: Ask,
) -> Result<Vec<u8>, Unanswered> {
	let Some(program) =
		LOCALE_UTILITIES.iter().copied().find(|at| std::fs::metadata(at).is_ok_and(|meta| meta.is_file()))
	else {
		return Err(Unanswered(format!(
			"there is no locale utility at {} or {}",
			LOCALE_UTILITIES[0], LOCALE_UTILITIES[1]
		)));
	};
	locale_utility_output_at(std::path::Path::new(program), categories, locale, env, cwd, ask)
}

/// [`locale_utility_output`] against one named program: what the chosen
/// stream held when the child ended — which is not everything the child
/// wrote, see [`memory_file`] — or why there is none.
#[cfg(target_os = "linux")]
fn locale_utility_output_at(
	program: &std::path::Path,
	categories: &[&str],
	locale: &str,
	env: &LocaleEnv,
	cwd: Option<&std::path::Path>,
	ask: Ask,
) -> Result<Vec<u8>, Unanswered> {
	use std::os::fd::AsRawFd as _;
	use std::os::unix::ffi::OsStrExt as _;

	let report = Unanswered;
	if children_are_reaped_for_us() {
		return Err(report(
			"this process has the kernel reap its children, so the locale utility's end cannot be observed \
			 and its process group cannot be ended without risking another"
				.to_owned(),
		));
	}
	let named = program.display();
	let text = |bytes: &[u8]| {
		std::ffi::CString::new(bytes)
			.map_err(|_| report("the locale name or search path contains a NUL byte".to_owned()))
	};
	let program_c = text(program.as_os_str().as_bytes())?;
	let argv0 = text(b"locale")?;
	let argv1 = text(b"charmap")?;
	let cwd_c = cwd.map(|cwd| text(cwd.as_os_str().as_bytes())).transpose()?;
	// `locale` sets each category it was given from the environment and
	// reports on its standard error every one it could not
	// (`locale/programs/locale.c`), so naming the categories directly is the
	// `setlocale(CATEGORY, "")` the callers model. Every category *not*
	// named is left to default to C, which is what makes this the question
	// asked rather than `LC_ALL`: a locale that holds only `LC_CTYPE` and
	// `LC_NUMERIC` initialises for a shell that names only those two, and
	// `setlocale(LC_ALL, "")` succeeds there because every other category
	// selects C.
	let mut vars = Vec::with_capacity(categories.len() + LOCALE_ENV_VARS.len());
	for category in categories {
		vars.push(text(format!("{category}={locale}").as_bytes())?);
	}
	for (name, value) in LOCALE_ENV_VARS.iter().zip(env) {
		if let Some(value) = value {
			let mut var = format!("{name}=").into_bytes();
			var.extend_from_slice(value.as_bytes());
			vars.push(text(&var)?);
		}
	}
	let argv: [*mut std::ffi::c_char; 3] =
		[argv0.as_ptr().cast_mut(), argv1.as_ptr().cast_mut(), std::ptr::null_mut()];
	let mut envp: Vec<*mut std::ffi::c_char> = vars.iter().map(|var| var.as_ptr().cast_mut()).collect();
	envp.push(std::ptr::null_mut());
	// The answer goes to a memory file rather than a pipe, and the whole
	// query costs two descriptors: this one and the handle the child is
	// made with. A pipe costs two on its own, which with the handle would
	// be three, and a lookup has to answer where two are free. What a pipe
	// gave and this does not is backpressure, so the child caps its own
	// output with `RLIMIT_FSIZE` instead.
	let answer = memory_file().map_err(|err| report(format!("no file for the answer: {err}")))?;
	// It has to sit above the standard descriptors, or the child's
	// `/dev/null` would land on the very descriptor the answer is written
	// to (reproduced with this process's own 1 and 2 closed).
	let answer = above_standard(answer).map_err(|err| report(format!("no file for the answer: {err}")))?;

	let deadline = std::time::Instant::now() + LOCALE_QUERY_TIMEOUT;
	// The child and the handle on it are made by the same call: a number a
	// spawn hands back is already recyclable, and opening a handle from it
	// afterwards can open whatever took it.
	// The deadline is this query's, and the only one: a wait inside the
	// spawn that started its own used the whole of it over again.
	let child =
		start_locale_utility(&program_c, &argv, &envp, answer.as_raw_fd(), cwd_c.as_deref(), ask, deadline)
			.map_err(|err| report(format!("{named} could not be started: {err}")))?;
	let completion = reap_locale_utility(&child, deadline, false);
	let printed = read_from_start(&answer, LOCALE_ANSWER_LIMIT + 1)
		.map_err(|err| report(format!("{named} could not be read: {err}")))?;
	if printed.len() > LOCALE_ANSWER_LIMIT {
		return Err(report(format!("{named} wrote more than {LOCALE_ANSWER_LIMIT} bytes")));
	}
	let answer = printed;
	match completion {
		// glibc's `locale` reports a locale it could not set on its standard
		// error and still exits 0 (measured on glibc 2.39), so any other
		// status is a utility this code does not know rather than a failed
		// load, and its output is not an answer.
		Completion::Exited(0) => {},
		// The three statuses below are the ones the child uses for its own
		// failures, and a utility is free to exit with any of them, so each
		// message says which reading it is.
		Completion::Exited(CHILD_NO_DIRECTORY) => {
			return Err(report(format!(
				"{named} exited with status {CHILD_NO_DIRECTORY}, which here means it could not enter the \
				 shell's working directory, unless the utility uses that status itself"
			)));
		},
		Completion::Exited(CHILD_NO_PROGRAM) => {
			return Err(report(format!(
				"{named} exited with status {CHILD_NO_PROGRAM}, which here means it would not run, unless \
				 the utility uses that status itself"
			)));
		},
		Completion::Exited(CHILD_NO_SETUP) => {
			return Err(report(format!(
				"{named} exited with status {CHILD_NO_SETUP}, which here means it could not be set up to \
				 answer, unless the utility uses that status itself"
			)));
		},
		Completion::Exited(status) => return Err(report(format!("{named} exited with status {status}"))),
		Completion::Ended(how) => return Err(report(format!("{named} {how}"))),
	}
	Ok(answer)
}

/// [`locale_utility_output_at`] where a child cannot be held by anything
/// but its number.
///
/// Nothing is started: the whole of the query's process lifetime — making
/// the child and the handle together, watching it, ending its group and
/// reaping it — is Linux's `clone3` or `clone` with `CLONE_PIDFD`, and
/// `pidfd`, and a child that could only be reached by a recyclable number is
/// one this code will not make.
#[cfg(all(unix, not(target_os = "linux")))]
fn locale_utility_output_at(
	_program: &std::path::Path,
	_categories: &[&str],
	_locale: &str,
	_env: &LocaleEnv,
	_cwd: Option<&std::path::Path>,
	_ask: Ask,
) -> Result<Vec<u8>, Unanswered> {
	Err(Unanswered(
		"a child cannot be held by anything but its number here, so the locale utility is not started".to_owned(),
	))
}

/// A file with no name and no directory, for the utility's answer.
///
/// Unlike the pipe it replaced, this is a channel the writer can go back
/// over: a utility that writes a diagnostic and then truncates it leaves
/// nothing behind, and the query accepts what remains, where the pipe would
/// have carried the diagnostic and refused. What is read is the state of
/// the file when the child ended, not everything the child wrote. That is a
/// weaker contract with a broken helper and not a boundary against a lying
/// one — a utility free to invent a codeset never needed to hide anything —
/// and it is the price of the one descriptor that lets the handle and the
/// answer both fit where two are free.
#[cfg(target_os = "linux")]
fn memory_file() -> std::io::Result<std::os::fd::OwnedFd> {
	use std::os::fd::FromRawFd as _;

	// SAFETY: a static name and the close-on-exec flag; the call either
	// returns a fresh descriptor or an error.
	let made = unsafe { libc::memfd_create(c"omp-locale".as_ptr(), libc::MFD_CLOEXEC) };
	if made < 0 {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: a fresh descriptor nothing else owns.
	Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(made) })
}

/// At most `limit` bytes of `file`, read from its start without moving the
/// offset the child left behind.
#[cfg(target_os = "linux")]
fn read_from_start(file: &std::os::fd::OwnedFd, limit: usize) -> std::io::Result<Vec<u8>> {
	use std::os::fd::AsRawFd as _;

	let mut read = Vec::new();
	let mut buffer = vec![0u8; limit];
	loop {
		let taken = i64::try_from(read.len()).unwrap_or(i64::MAX);
		// SAFETY: the descriptor is the caller's and the buffer is this
		// scope's, with the length the call is given.
		let got = unsafe {
			libc::pread(file.as_raw_fd(), buffer.as_mut_ptr().cast(), limit - read.len(), taken)
		};
		if got < 0 {
			let err = std::io::Error::last_os_error();
			if err.kind() == std::io::ErrorKind::Interrupted {
				continue;
			}
			return Err(err);
		}
		let got = usize::try_from(got).unwrap_or_default();
		if got == 0 {
			return Ok(read);
		}
		read.extend_from_slice(&buffer[..got]);
		if read.len() >= limit {
			return Ok(read);
		}
	}
}

/// [`codeset_from_locale_utility`] against a utility a test puts in place of
/// the system's, which is the only way to stand a hostile or broken one up
/// without replacing `/usr/bin/locale` for the whole machine.
#[cfg(all(unix, test))]
pub(crate) fn codeset_from_utility_for_test(
	program: &std::path::Path,
	locale: &str,
	env: &dyn Fn(&str) -> Option<String>,
) -> Codeset {
	let values: LocaleEnv =
		LOCALE_ENV_VARS.map(|name| env(name).filter(|value| !value.is_empty()).map(std::ffi::OsString::from));
	let printed = match locale_utility_output_at(program, &["LC_CTYPE"], locale, &values, None, Ask::Codeset) {
		Ok(printed) => printed,
		Err(Unanswered(why)) => return Codeset::Unasked(why),
	};
	match validated_codeset(&printed) {
		Some(codeset) => Codeset::Loaded(codeset),
		None => {
			let shown = String::from_utf8_lossy(&printed[..printed.len().min(40)]).into_owned();
			Codeset::Unasked(format!("the locale utility reported {shown:?} where one codeset was due"))
		},
	}
}

/// The whole of `answer` as one codeset, or `None` when it is anything else.
///
/// A prefix of a longer reply is not an answer and neither is a diagnostic
/// that happens to come first, so this takes the output entire: one line,
/// optionally ended by a newline, of the characters a codeset name is made
/// of. Measured against this: a utility whose output was `warning: alien
/// implementation\nUTF-8\n` otherwise read as the charset `warning: alien
/// implementation`, and a locale whose codeset field had been edited to
/// `UTF-8\nX` — which `nl_langinfo_l` returns whole — otherwise read as
/// `UTF-8`.
#[cfg(unix)]
fn validated_codeset(answer: &[u8]) -> Option<String> {
	let line = answer.strip_suffix(b"\n").unwrap_or(answer);
	let named = |byte: &u8| byte.is_ascii_alphanumeric() || b"-_.:+".contains(byte);
	if line.is_empty() || line.len() > 64 || !line.iter().all(named) {
		return None;
	}
	String::from_utf8(line.to_vec()).ok()
}

/// `fd`, moved clear of the standard descriptors if it landed on one.
#[cfg(unix)]
fn above_standard(fd: std::os::fd::OwnedFd) -> std::io::Result<std::os::fd::OwnedFd> {
	use std::os::fd::{AsRawFd as _, FromRawFd as _};

	if fd.as_raw_fd() >= 3 {
		return Ok(fd);
	}
	// SAFETY: duplicating a descriptor this scope owns; the original is closed
	// with `fd` at the end of the call.
	let moved = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
	if moved < 0 {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: `moved` is a fresh descriptor nothing else owns.
	Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(moved) })
}

/// How the locale utility stopped.
#[cfg(target_os = "linux")]
enum Completion {
	/// It ended of its own accord, with this status.
	Exited(libc::c_int),
	/// It did not, in the words the caller reports.
	Ended(String),
}

/// A handle on the locale utility that names that one process whatever
/// happens to its number, made by the same call that makes the child.
///
/// A process number is not an identity, and it is recyclable from the
/// moment the child exists. A pidfd opened from a number the kernel handed
/// back is already too late: a review paused a query between the child's
/// creation and that open, let another thread's `waitpid(-1)` consume the
/// child, and watched the reused number be opened, signalled and reaped —
/// three times out of three, against a process with nothing to do with this
/// query. No ordering of a separate acquisition closes that, so there is no
/// separate acquisition: `clone3(CLONE_PIDFD)` returns the handle and the
/// child together — or, where `clone3` answers `ENOSYS`, `clone` with
/// `CLONE_PIDFD` does — and watching, ending the group and reaping all go
/// through the handle, where a signal fails with `ESRCH` once that process
/// is gone rather than reaching whoever took its number.
///
/// Where neither exists — a kernel without `CLONE_PIDFD` or without waiting
/// by handle, or any Unix that is not Linux — no query is started, because
/// its child could not be ended safely afterwards.
#[cfg(target_os = "linux")]
struct ChildHandle(std::os::fd::OwnedFd);

/// `CLONE_PIDFD`: hand back a handle on the new child.
#[cfg(target_os = "linux")]
const CLONE_PIDFD: u64 = 0x0000_1000;

/// `PIDFD_SIGNAL_PROCESS_GROUP`: send to the process group the handle's
/// process leads. Linux 6.9 and later.
#[cfg(target_os = "linux")]
const PIDFD_SIGNAL_PROCESS_GROUP: libc::c_uint = 4;

/// The status the child exits with when it could not enter the shell's
/// working directory, and the one it uses when the program would not run.
/// A utility could exit with either of its own accord; both are refused
/// either way, and only the wording depends on telling them apart.
#[cfg(target_os = "linux")]
const CHILD_NO_DIRECTORY: libc::c_int = 125;
#[cfg(target_os = "linux")]
const CHILD_NO_PROGRAM: libc::c_int = 126;

/// The status the child uses when a step of its own setup failed.
#[cfg(target_os = "linux")]
const CHILD_NO_SETUP: libc::c_int = 124;

/// How much of a signal set the kernel takes: 64 signals in eight bytes,
/// whatever size the library's own `sigset_t` is.
#[cfg(target_os = "linux")]
const KERNEL_SIGSET_BYTES: usize = 8;

/// `clone3`'s argument block, as much of it as this uses.
#[cfg(target_os = "linux")]
#[repr(C)]
#[derive(Default)]
struct CloneArgs {
	flags: u64,
	pidfd: u64,
	child_tid: u64,
	parent_tid: u64,
	exit_signal: u64,
	stack: u64,
	stack_size: u64,
	tls: u64,
}

/// Which calls the asking thread can make the child and the handle on it
/// with, as that thread's own probe ([`CHILD_CALLS`]) found.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
struct ChildCalls {
	/// `clone3` with `CLONE_PIDFD`.
	clone3: bool,
	/// `clone` with `CLONE_PIDFD`, which writes the handle through its
	/// `parent_tid` argument ([`clone_with_handle`]).
	clone:  bool,
}

#[cfg(target_os = "linux")]
thread_local! {
	/// What this thread can make a child and its handle with, asked once and
	/// *before* anything is started. A capability discovered afterwards leaves
	/// a child that nothing here can end — five refusals used to leave five of
	/// them.
	///
	/// A seccomp filter belongs to a thread, not the process. One thread's
	/// refusal must not choose `clone` for another that permits only `clone3`.
	/// A thread's filters only grow, so its own "unusable" stays true; a later
	/// `ENOSYS` where its probe found `clone3` reaches the call-time fallback.
	///
	/// The kernel facts this rests on: `clone` took `CLONE_PIDFD` in Linux
	/// 5.2, `clone3` arrived in 5.3, and waiting by handle (`waitid` with
	/// `P_PIDFD`) in 5.4. Neither clone is any use without the wait, so both
	/// answers need it.
	///
	/// `clone3` is asked with arguments it must refuse: a kernel that knows
	/// the call answers `EINVAL`, one that does not answers `ENOSYS`, and
	/// neither makes a process. `clone` cannot be asked that way, because
	/// `clone` has always ignored a flag it does not know: a kernel older than
	/// 5.2 makes the child, with no handle, and no refusal of its arguments
	/// can tell the two kernels apart beforehand. Its answer is the kernel's
	/// version instead: a kernel that waits by handle is 5.4 or later, and has
	/// had `CLONE_PIDFD` in `clone` since 5.2. A filter that refuses `clone`
	/// makes no process. The one filter that can turn the answer into a child
	/// without a handle is one that answers `waitid` with `EBADF` itself, on
	/// a kernel older than 5.2: that `clone` then ignores `CLONE_PIDFD` and
	/// leaves `parent_tid` at -1, and [`start_locale_utility`] takes that for
	/// a child with no handle, which it never signals. It waits for that
	/// child by number until the query's deadline and refuses the query, so
	/// the outcome is a refusal and never an answer. Docker's default profile
	/// answers `clone3` with `ENOSYS` so that a C library falls back to
	/// `clone`, which it lets through.
	static CHILD_CALLS: ChildCalls = {
		// Each probe has to answer with the error that only a kernel knowing
		// the call can give. "Anything but `ENOSYS`" and "anything but
		// `EINVAL`" are not that: a `clone3` or a `waitid` denied by a seccomp
		// filter answers `EPERM`, `EACCES` or `ENOSYS`, and reading those as
		// capability left five real children and five zombies behind.
		//
		// SAFETY: a null argument block with a zero size is refused before the
		// kernel reads anything, so this makes no process either way.
		let cloned = unsafe { libc::syscall(libc::SYS_clone3, std::ptr::null::<CloneArgs>(), 0usize) };
		let clone3 = cloned < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINVAL);
		// SAFETY: a descriptor number no process can have open answers `EBADF`
		// where the kernel knows `P_PIDFD`, and `EINVAL` where it does not;
		// neither waits for anything. A negative number is refused as an
		// identifier before the kernel looks at the kind at all, so it has to be
		// a large positive one. `P_PIDFD` is 3.
		let mut ended: libc::siginfo_t = unsafe { std::mem::zeroed() };
		let watched = unsafe {
			libc::syscall(
				libc::SYS_waitid,
				3,
				libc::c_int::MAX,
				&raw mut ended,
				libc::WEXITED | libc::WNOHANG,
				std::ptr::null_mut::<libc::c_void>(),
			)
		};
		let by_handle = watched < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EBADF);
		// Each with the wait, and asked together: a kernel between 5.3 and 5.4
		// has `clone3` and would make a child this code could then neither
		// watch nor reap. `clone` only where the raw call's argument order is
		// known (`CLONE_ARGUMENTS_KNOWN`).
		ChildCalls { clone3: clone3 && by_handle, clone: CLONE_ARGUMENTS_KNOWN && by_handle }
	};
}

/// Whether the raw `clone` call on this architecture takes its arguments
/// where [`clone_with_handle`] puts them (Linux 6.12 `kernel/fork.c`, the
/// `SYSCALL_DEFINE5(clone, …)` variants, and each architecture's
/// `Kconfig`). `parent_tid` is the third argument on every architecture
/// listed. s390 swaps the first two (`CONFIG_CLONE_BACKWARDS2`); x86,
/// arm, arm64, powerpc and riscv swap `tls` and `child_tid`
/// (`CONFIG_CLONE_BACKWARDS`), which are both zero here; x86-64 and
/// loongarch take the generic order. On any other architecture — sparc
/// returns to the child through a register pair `syscall` does not read,
/// microblaze takes `parent_tid` fourth — only `clone3` is used.
#[cfg(target_os = "linux")]
const CLONE_ARGUMENTS_KNOWN: bool = cfg!(any(
	target_arch = "x86_64",
	target_arch = "x86",
	target_arch = "aarch64",
	target_arch = "arm",
	target_arch = "riscv64",
	target_arch = "riscv32",
	target_arch = "powerpc",
	target_arch = "powerpc64",
	target_arch = "loongarch64",
	target_arch = "s390x",
));

/// `clone` with `CLONE_PIDFD` and `SIGCHLD`, writing the handle to
/// `handle`, which is also the address `clone` reads as `parent_tid`. No
/// new stack and no `CLONE_VM`, so the child returns on its copy of this
/// thread's stack, as from `fork`.
///
/// Linux 5.2 alone also required `*handle` to be 0 on entry; this is only
/// called where waiting by handle shows 5.4 or later ([`CHILD_CALLS`]), so
/// `handle` keeps the -1 that tells a child the kernel gave no handle.
///
/// # Safety
///
/// `handle` is valid for writes; this architecture is one
/// [`CLONE_ARGUMENTS_KNOWN`] names, the only ones where `parent_tid` is
/// known to be where the kernel reads it and the child to be the one
/// given 0; and the caller treats a return of 0 as the child: it makes
/// only async-signal-safe calls and ends in `execve` or `_exit`.
#[cfg(target_os = "linux")]
unsafe fn clone_with_handle(handle: *mut libc::c_int) -> libc::c_long {
	let flags = libc::c_long::from(libc::CLONE_PIDFD) | libc::c_long::from(libc::SIGCHLD);
	let none: libc::c_long = 0;
	#[cfg(not(target_arch = "s390x"))]
	let (first, second) = (flags, none);
	#[cfg(target_arch = "s390x")]
	let (first, second) = (none, flags);
	// SAFETY: the caller's contract; the new stack, `child_tid` and `tls`
	// are all zero, so the order of the last two does not matter.
	unsafe { libc::syscall(libc::SYS_clone, first, second, handle, none, none) }
}

/// Starts the locale utility, in its own process group, with `answer` as
/// the stream `ask` names, its own `/dev/null` for the other two, and `cwd`
/// as its working directory when one is given.
///
/// The two `/dev/null`s are opened by the child, not here, which keeps this
/// process's cost at the one answer file — the whole margin the lookup has
/// under a descriptor limit that leaves two free. Neither `clone3` nor
/// `clone` is given `CLONE_VM`, which leaves the child a copy of this
/// process, as `fork` does, so everything it does before `execve` is
/// async-signal-safe and reads only values built before the call.
///
/// Every step of that setup is required, and a child that cannot take one
/// of them ends instead of carrying on: a `/dev/null` that would not open
/// used to leave the utility writing its answer onto the caller's own
/// standard output, a `setpgid` that failed left a descendant nothing
/// would end, and a `setrlimit` that failed left the answer unbounded.
///
/// Signals are blocked across the clone, and every disposition this
/// process *caught* is put back to default in the child — an ignored one
/// is left as it is, which is the pre-exec contract `posix_spawn` was
/// keeping here: a handler of this process's that ran between the clone
/// and the `execve` wrote into the answer and turned a loadable locale
/// into a refusal. A disposition the child can neither read nor set is
/// left blocked instead, which closes the same window without having to
/// know what was there.
#[cfg(target_os = "linux")]
fn start_locale_utility(
	program: &std::ffi::CStr,
	argv: &[*mut std::ffi::c_char; 3],
	envp: &[*mut std::ffi::c_char],
	answer: std::os::fd::RawFd,
	cwd: Option<&std::ffi::CStr>,
	ask: Ask,
	deadline: std::time::Instant,
) -> Result<ChildHandle, std::io::Error> {
	use std::os::fd::FromRawFd as _;

	let calls = CHILD_CALLS.with(|calls| *calls);
	if !calls.clone3 && !calls.clone {
		return Err(std::io::Error::from(std::io::ErrorKind::Unsupported));
	}
	let (taken, discarded) = match ask {
		Ask::Codeset => (1, 2),
		Ask::Diagnostics => (2, 1),
	};
	let mut handle: libc::c_int = -1;
	let args = CloneArgs {
		flags: CLONE_PIDFD,
		pidfd: (&raw mut handle) as u64,
		exit_signal: u64::try_from(libc::SIGCHLD).unwrap_or_default(),
		..CloneArgs::default()
	};
	// SAFETY: both sets are filled in by the calls that take them. A block
	// that did not happen must not be "restored": `held` would be the empty
	// set, and putting that on would unblock everything the caller had
	// blocked and deliver whatever was pending. `SIG_BLOCK`, not
	// `SIG_SETMASK`: glibc leaves its own signals 32 and 33 out of the set
	// it puts on, so setting the mask would unblock them where the caller
	// had blocked them (with the system call); blocking leaves them as they
	// are, and `held`, the kernel's answer, carries them.
	let held = unsafe {
		let mut every = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
		let mut held = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
		if libc::sigfillset(every.as_mut_ptr()) != 0 {
			return Err(std::io::Error::last_os_error());
		}
		// `pthread_sigmask` *returns* its error number and does not set
		// `errno`, so reading `errno` here reported whatever the capability
		// probe had left behind.
		let blocked = libc::pthread_sigmask(libc::SIG_BLOCK, every.as_ptr(), held.as_mut_ptr());
		if blocked != 0 {
			return Err(std::io::Error::from_raw_os_error(blocked));
		}
		held.assume_init()
	};
	// SAFETY: the argument block is initialised and outlives the call; the
	// kernel writes `handle` in this process. The child branch below ends in
	// `execve` or `_exit`, so no destructor and no `atexit` handler of this
	// process's runs there, whichever call made it.
	let mut child = match calls.clone3 {
		true => unsafe { libc::syscall(libc::SYS_clone3, &raw const args, size_of::<CloneArgs>()) },
		false => -1,
	};
	// A thread can gain a seccomp filter after its probe, so `clone3` can
	// answer `ENOSYS` here where the probe was answered `EINVAL`. That
	// answer made no process, so `clone` is asked in its place, as it is
	// where the probe found no `clone3`. Other refusals are reported as
	// they are, without a second attempt.
	let clone3_unknown = !calls.clone3
		|| (child < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOSYS));
	if calls.clone && clone3_unknown {
		// SAFETY: as above; `handle` outlives the call, and `calls.clone`
		// is only ever true where `CLONE_ARGUMENTS_KNOWN` is.
		child = unsafe { clone_with_handle(&raw mut handle) };
	}
	if child == 0 {
		// SAFETY: this is the whole of the child, and every call here is
		// async-signal-safe.
		unsafe {
			// No handler this process installed may run here. An *ignored*
			// disposition is left alone, which is `posix_spawn`'s contract
			// and not a window of any kind: with `SIGPIPE` ignored in the
			// caller, a utility that raises it and then answers succeeds
			// under `posix_spawn` and died on signal 13 when this reset it.
			//
			// A disposition that cannot be read is the awkward case, and
			// three readings of it were wrong before this one. Skipping
			// every failed read let a handler live where a filter denied
			// one application signal. Skipping the numbers below the
			// library's own minimum took that minimum for the end of the
			// unreadable ones, and it is not: a library that allocates
			// realtime signals moves the minimum up (34 to 54 over twenty
			// allocations on glibc 2.39) while only the fixed numbers it
			// keeps are refused, so 34 to 53 took handlers and an
			// inherited one on 34 ran before the `execve`. Taking a
			// refused `sigaddset` for "the library keeps this" was the
			// third: a `sigaddset` made to fail for `SIGUSR1` let that
			// handler run in 77 children, because a call that fails says
			// only that it failed.
			//
			// So nothing here is a classification. Each step is tried and
			// its result is checked, and the next is only reached because
			// the one before it was refused:
			//
			// * the disposition is read, and a *caught* one is put back
			//   to default — an ignored one is left alone;
			// * where the read is refused, the *set* is asked for the old
			//   disposition in the same call, which is what the read was
			//   going to say: a handler it has just replaced stays
			//   replaced, and an ignored disposition is put straight
			//   back, because that one is the caller's own instruction
			//   and `execve` carries it through. Setting default blind
			//   instead gains nothing — `execve` resets a caught
			//   disposition by itself — and cost a utility its ignored
			//   `SIGPIPE`: with the read of 13 denied, it raised the
			//   signal and died on it where it used to answer;
			// * a signal whose handler cannot be replaced, whichever way
			//   round the refusal came, is kept *blocked* in the mask the
			//   utility starts with, because a blocked signal cannot be
			//   delivered before the `execve`, and the `execve` drops the
			//   handler. A read that worked and a set that did not used
			//   to end the child outright, which made the easier failure
			//   the one this handled worse: a filter denying only the
			//   write gave status 124 where denying the read *as well*
			//   answered;
			// * and a signal that cannot be blocked either ends the
			//   child, because nothing is left to make it safe.
			//
			// The numbers the library keeps for itself — 32 and 33 on
			// glibc 2.39, 32 to 34 on musl — reach the blocking step:
			// they can be neither read nor set, and `sigaddset` will not
			// name them, so the bit goes in directly and the mask is
			// restored through the kernel's own call, which does not take
			// them back out as `pthread_sigmask` does. They are then
			// blocked in the utility, where the library never delivered
			// them to an application anyway.
			//
			// The cost of that last rung, stated rather than engineered
			// around: a signal that reaches it is blocked in the utility,
			// with whatever that implies for the utility's own timers,
			// children and termination. Measured, with reading and
			// setting 10 both refused: a stand-in that raises `SIGUSR1`
			// to itself exits 78; and with other numbers blocked the same
			// way, a one-second `SIGALRM` wake-up became a five-second
			// query timeout, a blocked `SIGCHLD` kept a handler from
			// running, and a blocked `SIGTERM` left a utility running
			// where it would have ended. There is no fourth thing to do
			// with a handler that cannot be replaced: the signal is
			// blocked, or the handler is left alive to run before the
			// `execve`, or the query answers nothing at all.
			let mut starts_with = held;
			for signal in 1..=libc::SIGRTMAX() {
				if signal == libc::SIGKILL || signal == libc::SIGSTOP {
					continue;
				}
				let mut default = std::mem::MaybeUninit::<libc::sigaction>::zeroed().assume_init();
				default.sa_sigaction = libc::SIG_DFL;
				if libc::sigemptyset(&raw mut default.sa_mask) != 0 {
					libc::_exit(CHILD_NO_SETUP);
				}
				let mut current = std::mem::MaybeUninit::<libc::sigaction>::zeroed();
				if libc::sigaction(signal, std::ptr::null(), current.as_mut_ptr()) == 0 {
					let current = current.assume_init();
					if current.sa_sigaction == libc::SIG_IGN
						|| current.sa_sigaction == libc::SIG_DFL
						|| libc::sigaction(signal, &raw const default, std::ptr::null_mut()) == 0
					{
						continue;
					}
				} else {
					// The read was refused, so the set is asked what was
					// there. It answers atomically: nothing of this
					// process's runs in between.
					let mut was = std::mem::MaybeUninit::<libc::sigaction>::zeroed();
					if libc::sigaction(signal, &raw const default, was.as_mut_ptr()) == 0 {
						let was = was.assume_init();
						if was.sa_sigaction != libc::SIG_IGN
							|| libc::sigaction(signal, &raw const was, std::ptr::null_mut()) == 0
						{
							continue;
						}
					}
				}
				// `sigaddset` first, and the bit itself where the library
				// refuses the number. A signal set is the kernel's own
				// array of words, signal `n` in bit `n - 1` of it.
				if libc::sigaddset(&raw mut starts_with, signal) != 0 {
					let place = usize::try_from(signal - 1).unwrap_or_default();
					let wide = 8 * size_of::<libc::c_ulong>();
					let one: libc::c_ulong = 1;
					let word = (&raw mut starts_with).cast::<libc::c_ulong>().add(place / wide);
					word.write_unaligned(word.read_unaligned() | one << (place % wide));
				}
			}
			// The mask this thread had, plus whatever could be neither
			// read nor set, put on through the kernel rather than through
			// `pthread_sigmask`, which removes the library's own numbers
			// from a set before passing it on. Nothing can carry the
			// number a call returns out of a child, so the setup status is
			// all the caller is told — which is why "the return value is
			// reported on every failure" is not something this code
			// claims.
			let mut on: libc::sigset_t = std::mem::zeroed();
			if libc::syscall(
				libc::SYS_rt_sigprocmask,
				libc::SIG_SETMASK,
				&raw const starts_with,
				std::ptr::null_mut::<libc::sigset_t>(),
				KERNEL_SIGSET_BYTES,
			) != 0 || libc::syscall(
				libc::SYS_rt_sigprocmask,
				libc::SIG_SETMASK,
				std::ptr::null::<libc::sigset_t>(),
				&raw mut on,
				KERNEL_SIGSET_BYTES,
			) != 0
			{
				libc::_exit(CHILD_NO_SETUP);
			}
			// Every signal that had to be blocked is blocked. `SIGKILL`
			// and `SIGSTOP` never are, and were never put in.
			let wanted = (&raw const starts_with).cast::<libc::c_ulong>();
			let held_now = (&raw const on).cast::<libc::c_ulong>();
			for word in 0..KERNEL_SIGSET_BYTES / size_of::<libc::c_ulong>() {
				if wanted.add(word).read_unaligned() & !held_now.add(word).read_unaligned() != 0 {
					libc::_exit(CHILD_NO_SETUP);
				}
			}
			if libc::setpgid(0, 0) != 0 {
				libc::_exit(CHILD_NO_SETUP);
			}
			// What a pipe used to do by filling up: a utility that writes
			// past this dies on `SIGXFSZ` instead of filling memory with an
			// answer that was never going to be one. One byte over the
			// limit is let through, so the length reports it rather than
			// the signal.
			let cap = libc::rlimit {
				rlim_cur: LOCALE_ANSWER_LIMIT as libc::rlim_t + 1,
				rlim_max: LOCALE_ANSWER_LIMIT as libc::rlim_t + 1,
			};
			if libc::setrlimit(libc::RLIMIT_FSIZE, &raw const cap) != 0 {
				libc::_exit(CHILD_NO_SETUP);
			}
			// The answer stream is redirected *before* `/dev/null` is
			// opened. With the selected stream closed on entry the open
			// takes that very number, and duplicating the answer onto it
			// afterwards left the later duplications reading the answer
			// file as their source: the diagnostics stream then carried the
			// codeset and a loadable locale read as unloadable.
			if libc::dup2(answer, taken) < 0 {
				libc::_exit(CHILD_NO_SETUP);
			}
			let null = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
			if null < 0 || libc::dup2(null, 0) < 0 || libc::dup2(null, discarded) < 0 {
				libc::_exit(CHILD_NO_SETUP);
			}
			if null > 2 {
				libc::close(null);
			}
			if let Some(cwd) = cwd
				&& libc::chdir(cwd.as_ptr()) != 0
			{
				libc::_exit(CHILD_NO_DIRECTORY);
			}
			// The utility, a process the shell starts for a command, gets
			// the OOM adjustment of tool processes, 1000, best effort, as the
			// shell's spawn child gives its externals: a copy of this
			// process, not a sharer of its memory, so the write changes the
			// utility's value alone. After the `/dev/null` open closed its
			// descriptor, so the open has the room that one had.
			let score = libc::syscall(
				libc::SYS_openat,
				libc::AT_FDCWD,
				c"/proc/self/oom_score_adj".as_ptr(),
				libc::O_WRONLY | libc::O_CLOEXEC,
			);
			if score >= 0 {
				libc::syscall(libc::SYS_write, score, b"1000".as_ptr(), 4_usize);
				libc::syscall(libc::SYS_close, score);
			}
			libc::execve(program.as_ptr(), argv.as_ptr().cast(), envp.as_ptr().cast());
			libc::_exit(CHILD_NO_PROGRAM);
		}
	}
	// The handle is owned before anything else can go wrong. A child
	// exists from the moment the clone returns, and an error path that
	// leaves before this point abandons both it and the descriptor the
	// kernel wrote: a denied mask restoration left five zombies and two
	// leaked descriptors while the query process lived, and a utility
	// sleeping past the query that started it.
	//
	// SAFETY: a fresh descriptor the kernel wrote for a child it made,
	// owned from here. Either call fills it in whenever it succeeds with
	// `CLONE_PIDFD`: `clone3` through `pidfd`, `clone` through `parent_tid`.
	let started = (child > 0 && handle >= 0)
		.then(|| ChildHandle(unsafe { std::os::fd::OwnedFd::from_raw_fd(handle) }));
	// Read before the mask call below, which sets `errno` where it fails.
	let spawned = match (child < 0, started.is_some()) {
		(true, _) => Err(std::io::Error::last_os_error()),
		// A child with no handle: not something either call with
		// `CLONE_PIDFD` produces on a kernel that waits by handle, and
		// nothing this code can hold. A `clone` on a kernel older than 5.2,
		// reached only where a filter answered the `waitid` probe itself,
		// leaves `handle` at -1 and ends here.
		(false, false) => Err(std::io::Error::from(std::io::ErrorKind::Unsupported)),
		(false, true) => Ok(()),
	};
	// SAFETY: putting back the mask this thread had before the clone,
	// through the kernel's own call: `pthread_sigmask` would leave glibc's
	// signals 32 and 33 out of it, and unblock them where the caller had
	// blocked them.
	let restored = match unsafe {
		libc::syscall(
			libc::SYS_rt_sigprocmask,
			libc::SIG_SETMASK,
			&raw const held,
			std::ptr::null_mut::<libc::sigset_t>(),
			KERNEL_SIGSET_BYTES,
		)
	} {
		0 => 0,
		_ => std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EINVAL),
	};
	// A restoration that failed leaves the caller with nearly every signal
	// blocked, and that is reported on every way out of here. Returning
	// the clone's own refusal first lost it: a denied clone and a denied
	// restoration together said *Operation not permitted* and nothing at
	// all about a thread left blocking 62 signals.
	let failed = match (spawned, restored) {
		(Ok(()), 0) => None,
		(Ok(()), code) => Some(std::io::Error::from_raw_os_error(code)),
		(Err(spawn), 0) => Some(spawn),
		(Err(spawn), code) => {
			let mask = std::io::Error::from_raw_os_error(code);
			Some(std::io::Error::new(
				mask.kind(),
				format!("{spawn}, and this thread's signal mask was left as the clone needed it: {mask}"),
			))
		},
	};
	let Some(failed) = failed else {
		// `spawned` is `Ok` only where the handle above was owned.
		return started.ok_or_else(|| std::io::Error::from(std::io::ErrorKind::Unsupported));
	};
	match started {
		// The child is already running. Closing the descriptor is not
		// enough: it has to be ended and reaped before this returns.
		Some(started) => {
			started.end_group();
			let _ = started.reap();
		},
		// A child with no handle cannot be signalled safely — an unheld
		// number is the one thing this code will not reach — so it is
		// waited for, and no longer than the query it was started for was
		// going to live: the deadline is the query's own, not a second
		// one starting here. A review that erased the descriptor to reach
		// this branch left the wait pending at 6.5 seconds, and a fresh
		// five seconds after a parent held up for two took 7.
		None => {
			if let Some(number) = libc::pid_t::try_from(child).ok().filter(|number| *number > 0) {
				let mut status: libc::c_int = 0;
				loop {
					// SAFETY: `number` names this scope's child; no signal
					// is sent, so a competing reaper taking it only yields
					// `ECHILD` here.
					let waited = unsafe { libc::waitpid(number, &raw mut status, libc::WNOHANG) };
					let pending = waited == 0
						|| (waited < 0
							&& std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted);
					if !pending || std::time::Instant::now() >= deadline {
						break;
					}
					std::thread::sleep(std::time::Duration::from_millis(1));
				}
			}
		},
	}
	Err(failed)
}

#[cfg(target_os = "linux")]
impl ChildHandle {
	/// Whether the utility has ended, without consuming it: `Ok(true)`
	/// reapable, `Ok(false)` running.
	#[cfg(unix)]
	fn ended(&self) -> std::io::Result<bool> {
		use std::os::fd::AsRawFd as _;

		loop {
			// SAFETY: an all-zero `siginfo_t` is a valid out-parameter, the
			// descriptor is this handle's, and `WNOWAIT` leaves the child for
			// the reap that follows. `P_PIDFD` is 3.
			let mut ended: libc::siginfo_t = unsafe { std::mem::zeroed() };
			let watched = unsafe {
				libc::syscall(
					libc::SYS_waitid,
					3,
					self.0.as_raw_fd(),
					&raw mut ended,
					libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
					std::ptr::null_mut::<libc::c_void>(),
				)
			};
			if watched >= 0 {
				return Ok(ended.si_signo != 0);
			}
			let err = std::io::Error::last_os_error();
			if err.kind() != std::io::ErrorKind::Interrupted {
				return Err(err);
			}
		}
	}

	/// Ends the utility and everything left in its process group.
	///
	/// A kernel that does not know `PIDFD_SIGNAL_PROCESS_GROUP` (before
	/// Linux 6.9) ends the utility alone; a descendant it left in the group
	/// outlives the query there, which is the one thing this handle buys
	/// less of than a group signal by number — and a group signal by number
	/// is what reached somebody else's processes.
	#[cfg(unix)]
	fn end_group(&self) {
		use std::os::fd::AsRawFd as _;

		for flags in [PIDFD_SIGNAL_PROCESS_GROUP, 0] {
			// SAFETY: the descriptor is this handle's and the siginfo
			// pointer is null, which asks the kernel to synthesise one.
			let sent = unsafe {
				libc::syscall(
					libc::SYS_pidfd_send_signal,
					self.0.as_raw_fd(),
					libc::SIGKILL,
					std::ptr::null_mut::<libc::siginfo_t>(),
					flags,
				)
			};
			if sent >= 0 {
				return;
			}
		}
	}

	/// Reaps the utility and reports how it ended.
	#[cfg(unix)]
	fn reap(&self) -> std::io::Result<Completion> {
		use std::os::fd::AsRawFd as _;

		loop {
			// SAFETY: as in `ended`, without `WNOHANG` or `WNOWAIT`, so this
			// consumes the child it names and nothing else.
			let mut ended: libc::siginfo_t = unsafe { std::mem::zeroed() };
			let reaped = unsafe {
				libc::syscall(
					libc::SYS_waitid,
					3,
					self.0.as_raw_fd(),
					&raw mut ended,
					libc::WEXITED,
					std::ptr::null_mut::<libc::c_void>(),
				)
			};
			if reaped >= 0 {
				return Ok(completion_of(&ended));
			}
			let err = std::io::Error::last_os_error();
			if err.kind() != std::io::ErrorKind::Interrupted {
				return Err(err);
			}
		}
	}
}

/// Ends the locale utility and everything left in its process group, within
/// the deadline the answer had, and reaps it — all through the handle, so
/// no number of anyone else's can be reached.
#[cfg(target_os = "linux")]
fn reap_locale_utility(child: &ChildHandle, deadline: std::time::Instant, kill_now: bool) -> Completion {
	let mut finished = false;
	let mut watch_failed = None;
	loop {
		match child.ended() {
			Ok(false) if !kill_now && std::time::Instant::now() < deadline => {
				std::thread::sleep(std::time::Duration::from_millis(1));
			},
			Ok(ended) => {
				finished = ended;
				break;
			},
			Err(err) => {
				watch_failed = Some(err);
				break;
			},
		}
	}
	child.end_group();
	let reaped = child.reap();
	if let Some(err) = watch_failed {
		return Completion::Ended(format!("could not be waited for: {err}"));
	}
	if !finished {
		return Completion::Ended("was ended before it finished".to_owned());
	}
	match reaped {
		Ok(completion) => completion,
		Err(err) => Completion::Ended(format!("could not be waited for: {err}")),
	}
}

/// Whether this process has asked the kernel to reap its children for it,
/// with `SIGCHLD` ignored or `SA_NOCLDWAIT` set.
///
/// A query cannot be run then: the utility's number is released the moment
/// it exits, so neither its end nor its process group can be reached
/// without the risk of reaching somebody else's.
#[cfg(target_os = "linux")]
fn children_are_reaped_for_us() -> bool {
	// SAFETY: reading the current disposition with a null new action changes
	// nothing; the structure is initialised by the call before it is read.
	let mut current = std::mem::MaybeUninit::<libc::sigaction>::zeroed();
	let read = unsafe { libc::sigaction(libc::SIGCHLD, std::ptr::null(), current.as_mut_ptr()) };
	if read != 0 {
		return false;
	}
	// SAFETY: `sigaction` filled it in.
	let current = unsafe { current.assume_init() };
	current.sa_sigaction == libc::SIG_IGN || (current.sa_flags & libc::SA_NOCLDWAIT) != 0
}

/// A reaped child's `siginfo_t`, read the way [`Completion`] puts it.
#[cfg(target_os = "linux")]
fn completion_of(ended: &libc::siginfo_t) -> Completion {
	// SAFETY: `si_status` is the status member of a `siginfo_t` a completed
	// `waitid` filled in, which is what the caller passes.
	let status = unsafe { ended.si_status() };
	match ended.si_code {
		libc::CLD_EXITED => Completion::Exited(status),
		libc::CLD_KILLED | libc::CLD_DUMPED => Completion::Ended(format!("ended on signal {status}")),
		code => Completion::Ended(format!("ended with wait code {code}")),
	}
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
	// GNU utilities take their numerics from `setlocale(LC_ALL, "")`, so a
	// locale environment that does not initialise leaves C's. One libc
	// could not be asked about is reported there and the names stand.
	if matches!(shell_locale_initialises(host), ShellLocale::C) {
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

#[cfg(all(test, target_os = "linux"))]
mod tests;

#[cfg(all(test, unix))]
mod quote_tests {
	use super::{ctype_is_utf8_in, gnu_quote, gnu_quote_shell};

	/// How coreutils 9.4 names a command it could not run, measured with
	/// `/usr/bin/timeout 5 NAME` and `/usr/bin/nohup NAME` in the C and
	/// C.UTF-8 locales: for each name, `timeout`'s quoting in C and in
	/// UTF-8, then `nohup`'s shell word in C and in UTF-8.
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
		let cases: [(&[(&str, &str)], bool); 7] = [
			(&[("LC_CTYPE", "C.UTF-8")], true),
			(&[("LC_ALL", "C.UTF-8"), ("LC_TIME", MISSING)], true),
			(&[("LC_CTYPE", "C.UTF-8"), ("LC_TIME", MISSING)], false),
			(&[("LC_CTYPE", "C.UTF-8"), ("LC_MESSAGES", MISSING)], false),
			(&[("LANG", "C.UTF-8"), ("LC_COLLATE", MISSING)], false),
			(&[("LANG", MISSING), ("LC_CTYPE", "C.UTF-8")], false),
			(&[("LC_ALL", ""), ("LC_CTYPE", "C.UTF-8"), ("LC_TIME", "C")], true),
		];
		for (env, utf8) in cases {
			let var = |key: &str| env.iter().find(|(name, _)| *name == key).map(|(_, value)| *value);
			assert_eq!(ctype_is_utf8_in(var), utf8, "{env:?}");
		}
	}
}
