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
	locale_in(|key| host.var(key), category)
}

fn locale_in<'v>(var: impl Fn(&str) -> Option<&'v str>, category: &str) -> Option<&'v str> {
	["LC_ALL", category, "LANG"]
		.into_iter()
		.find_map(|key| var(key).filter(|value| !value.is_empty()))
}

/// Whether a `language_TERRITORY[.codeset][@modifier]` name has a UTF-8
/// codeset (`C.UTF-8` included), or is that codeset alone (`UTF-8`), as some
/// systems name a UTF-8 `LC_CTYPE`.
pub(crate) fn codeset_is_utf8(name: &str) -> bool {
	let name = name.split('@').next().unwrap_or(name);
	let codeset = name.split_once('.').map_or(name, |(_, codeset)| codeset);
	codeset.eq_ignore_ascii_case("utf-8") || codeset.eq_ignore_ascii_case("utf8")
}

/// The categories a locale environment names, with the mask `newlocale`
/// knows each by: the six POSIX ones and, with glibc, the six glibc adds. A
/// utility's `setlocale(LC_ALL, "")` has to load every one of them. musl
/// knows only the POSIX six (`locale.h`), and the libc crate gives the other
/// masks for glibc alone among the Linux libraries.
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

/// Whether the shell's `LC_CTYPE` alone names a UTF-8 locale this process
/// can load, whatever the other categories name: [`locale_is_utf8`]'s answer
/// under a shell-only `LOCPATH`. [`ctype_is_utf8`] asks GNU's question
/// instead, which fails when any category does not load.
pub(crate) fn ctype_alone_is_utf8(host: &Host) -> bool {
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
	// A shell-only LOCPATH may contain locales the process cannot probe:
	// past `LC_CTYPE`, the categories are trusted.
	#[cfg(unix)]
	if !newlocale_searches_shells_locpath(&|key| host.var(key)) {
		return ctype_alone_is_utf8(host);
	}
	ctype_is_utf8(host) && named_categories_load(&|key| host.var(key))
}

/// Whether every named category loads through the process's `LOCPATH`.
/// Categories naming one locale share one `newlocale` call.
#[cfg(unix)]
fn named_categories_load<'v>(var: &impl Fn(&str) -> Option<&'v str>) -> bool {
	let mut groups: [(&str, libc::c_int); LOCALE_CATEGORIES.len()] = [("", 0); LOCALE_CATEGORIES.len()];
	let mut used = 0;
	for &(category, mask) in LOCALE_CATEGORIES {
		let Some(name) = locale_in(var, category) else {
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
fn named_categories_load<'v>(_: &impl Fn(&str) -> Option<&'v str>) -> bool {
	true
}

/// Whether a codeset libc named is UTF-8, in either of its spellings.
#[cfg(unix)]
fn is_utf8_charset(codeset: &str) -> bool {
	codeset.eq_ignore_ascii_case("utf-8") || codeset.eq_ignore_ascii_case("utf8")
}

/// Whether a GNU utility's environment selects a loadable UTF-8 locale.
/// Like `setlocale(LC_ALL, "")`, a category that cannot load leaves C.
/// Loads every named category through the process's own `LOCPATH`, even
/// when `var` supplies a different path. Host-based [`locale_is_utf8`] keeps
/// the shell-LOCPATH policy; this hostless probe never mutates the process
/// environment to search another path.
///
/// glibc reads `LOCPATH` only from the loading process's environment. Even an
/// absolute locale name is looked up through those directories (glibc 2.39);
/// changing the environment to probe `var`'s path would affect every thread.
pub fn ctype_is_utf8_in<'v>(var: impl Fn(&str) -> Option<&'v str>) -> bool {
	let Some(name) = locale_in(&var, "LC_CTYPE") else {
		return false;
	};
	codeset_is_utf8(name) && named_categories_load(&var)
}

/// `name` quoted for a diagnostic as GNU's `quote` (quotearg's
/// `locale_quoting_style`) quotes it, `utf8` being whether the utility's
/// whole locale is UTF-8 ([`locale_is_utf8`] for a caller with a [`Host`],
/// [`ctype_is_utf8_in`] for one with an environment), as coreutils' `env`
/// and `timeout` and findutils' `find` print a command they could not run:
/// `‘name’` in UTF-8, `'name'` otherwise (the C locale, where a `'` in the
/// name is `\'`). A backslash is `\\`; a character that is not printable in
/// the locale is a C escape (`\t`, `\n`, …) or the octal escapes of its
/// bytes (`\303\251` for `é` in the C locale).
pub fn gnu_quote(utf8: bool, name: &str) -> String {
	gnu_quote_bytes(utf8, name.as_bytes())
}

/// [`gnu_quote`] for OS names that need not be UTF-8. Invalid bytes are octal
/// escapes, never replacement characters.
pub fn gnu_quote_bytes(utf8: bool, name: &[u8]) -> String {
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
		escape_bytes(&mut out, chunk.invalid());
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

/// [`gnu_quote_shell`] for OS names that need not be UTF-8. Invalid bytes
/// keep their values inside shell octal escapes.
pub fn gnu_quote_shell_bytes(utf8: bool, name: &[u8]) -> String {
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
			escape_bytes(&mut out, chunk.invalid());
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
	escape_bytes(out, c.encode_utf8(&mut bytes).as_bytes());
}

fn escape_bytes(out: &mut String, bytes: &[u8]) {
	use std::fmt::Write as _;
	for byte in bytes {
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
///
/// With glibc, a name that loads from the system's locales is loaded once
/// and kept ([`locale_object`]) while the files it was loaded from are
/// unchanged, so the answer is the one a fresh load gives
/// ([`SystemFiles`]); so is a name that does not load, while the files a
/// load of it reads are unchanged. One read through `LOCPATH`,
/// `PATH_LOCALE` or a relative entry ([`LoadKey::here`]) is asked of libc
/// again each time.
#[cfg(unix)]
pub(crate) fn locale_loadable(locale: &str, mask: libc::c_int) -> bool {
	// `newlocale` reads a name with `;` as `CATEGORY=name` pairs, copying it
	// onto the stack first, so such a name never reaches it here.
	if reads_as_a_composite(locale) {
		let ours: LocaleEnv = LOCALE_ENV_VARS.map(|name| std::env::var_os(name).filter(|v| !v.is_empty()));
		// This entry point answers about this process's own environment, so
		// a query it cannot put to libc is not a yes.
		return matches!(locale_utility_accepts(&category_variables(mask), locale, &ours, None), Loadable::Yes);
	}
	let Ok(locale) = std::ffi::CString::new(locale) else {
		return false;
	};
	with_locale(&locale, mask, |_| ()).is_some()
}

/// A locale object `newlocale` made, freed when its last holder lets it go:
/// the map of kept objects ([`KEPT_LOCALES`]) or a [`LocaleObject`].
#[cfg(unix)]
struct MadeLocale(libc::locale_t);

// SAFETY: a locale object does not change once `newlocale` has made it, and
// the calls that read one (`nl_langinfo_l`, `uselocale`, the `_l` functions)
// may do so from any thread. Its last holder frees it, once.
#[cfg(unix)]
unsafe impl Send for MadeLocale {}

// SAFETY: as for `Send`: nothing writes to the object once it is made.
#[cfg(unix)]
unsafe impl Sync for MadeLocale {}

#[cfg(unix)]
impl Drop for MadeLocale {
	fn drop(&mut self) {
		// SAFETY: made by `newlocale`, and this is its last holder.
		unsafe { libc::freelocale(self.0) };
		LOCALE_OBJECTS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
	}
}

/// A locale object for one name and set of categories ([`locale_object`]),
/// for the C library's `_l` functions or `uselocale`. One that
/// [`locale_object`] keeps is shared by every caller that asks for it; any
/// other is this caller's alone. The object lives while `self` does.
#[cfg(unix)]
#[derive(Clone)]
pub struct LocaleObject {
	made: Arc<MadeLocale>,
	kept: bool,
}

#[cfg(unix)]
impl LocaleObject {
	/// The object, live while `self` is.
	pub fn as_raw(&self) -> libc::locale_t {
		self.made.0
	}

	/// Whether [`locale_object`] kept the object, so that the next call with
	/// the same name, categories and environment finds it without a load.
	pub fn is_kept(&self) -> bool {
		self.kept
	}
}

/// Everything glibc's `newlocale` reads to make a locale object besides its
/// two arguments and the files [`SystemFiles`] names, read from this process
/// when the object is asked for. Equal keys name the same locale data while
/// those files are unchanged, so one kept object answers for all of them.
///
/// - [`LOCALE_ENV_VARS`]: the archive, and the charset aliases a codeset is
///   compared through. A key has no `LOCPATH` or `PATH_LOCALE`
///   ([`LoadKey::here`]).
/// - For an empty name only: `LC_ALL`, the variable of each category in
///   `mask`, and `LANG`, which `newlocale` resolves that name through
///   (`_nl_find_locale`, `locale/findlocale.c`).
#[cfg(unix)]
#[derive(Clone, PartialEq, Eq, Hash)]
struct LoadKey {
	name:     std::ffi::CString,
	mask:     libc::c_int,
	env:      LocaleEnv,
	resolved: Vec<Option<std::ffi::OsString>>,
}

/// The variables of [`LOCALE_ENV_VARS`] that name directories of locale
/// files.
#[cfg(unix)]
const LOCALE_DIRECTORY_VARS: [&str; 2] = ["LOCPATH", "PATH_LOCALE"];

#[cfg(unix)]
impl LoadKey {
	/// The key of `name` and `mask` in this process as it is now, or `None`
	/// when no object is kept for them:
	///
	/// - A C library other than glibc: [`SystemFiles`] names what glibc
	///   reads, and nothing else is measured.
	/// - A directory `LOCPATH` or `PATH_LOCALE` names holds the files of
	///   whoever set it, who builds, edits and removes them while this
	///   process runs, in place too: with glibc 2.41, a kept object of a
	///   locale whose `LC_CTYPE` was then truncated ended the read of its
	///   codeset in `SIGBUS`.
	/// - A relative entry reads data through the working directory, and
	///   glibc finds data it holds under that relative file name from any
	///   directory: a locale kept in one directory loaded in another that
	///   has none.
	fn here(name: &std::ffi::CStr, mask: libc::c_int) -> Option<Self> {
		if !cfg!(all(target_os = "linux", target_env = "gnu")) {
			return None;
		}
		let env: LocaleEnv = LOCALE_ENV_VARS.map(|var| std::env::var_os(var).filter(|value| !value.is_empty()));
		let directories = LOCALE_ENV_VARS.iter().zip(&env).any(|(var, value)| {
			value.is_some() && LOCALE_DIRECTORY_VARS.contains(var)
		});
		if directories || needs_working_directory(&env) {
			return None;
		}
		let resolved = match name.is_empty() {
			true => std::iter::once("LC_ALL")
				.chain(category_names(mask))
				.chain(std::iter::once("LANG"))
				.map(std::env::var_os)
				.collect(),
			false => Vec::new(),
		};
		Some(Self { name: name.to_owned(), mask, env, resolved })
	}
}

/// The names of the categories in `mask`. glibc reads the mask
/// `1 << LC_ALL` as every category (`locale/newlocale.c`).
#[cfg(unix)]
fn category_names(mask: libc::c_int) -> impl Iterator<Item = &'static str> {
	let mask = match cfg!(all(target_os = "linux", target_env = "gnu")) && mask == 1 << libc::LC_ALL {
		true => libc::LC_ALL_MASK,
		false => mask,
	};
	LOCALE_CATEGORIES.iter().filter(move |(_, bit)| mask & bit != 0).map(|(category, _)| *category)
}

/// glibc's own locale directory (`_nl_default_locale_path`), its archive
/// there (`locale/loadarchive.c`), and the file it reads locale aliases
/// from (`LOCALE_ALIAS_PATH`, `intl/localealias.c`).
#[cfg(unix)]
const SYSTEM_LOCALE_DIR: &str = "/usr/lib/locale";
#[cfg(unix)]
const SYSTEM_LOCALE_ARCHIVE: &str = "/usr/lib/locale/locale-archive";
#[cfg(unix)]
const SYSTEM_LOCALE_ALIAS: &str = "/usr/share/locale/locale.alias";

/// What `stat` gives for a file, which changes when the file is replaced,
/// removed, renamed or written to.
#[cfg(unix)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct FileStamp {
	dev:       u64,
	ino:       u64,
	size:      u64,
	mtime:     (i64, i64),
	ctime:     (i64, i64),
	directory: bool,
}

#[cfg(unix)]
impl FileStamp {
	/// The stamp of `path` now, `None` when `stat` fails.
	fn of(path: &std::path::Path) -> Option<Self> {
		use std::os::unix::fs::MetadataExt as _;

		let meta = std::fs::metadata(path).ok()?;
		Some(Self {
			dev:       meta.dev(),
			ino:       meta.ino(),
			size:      meta.size(),
			mtime:     (meta.mtime(), meta.mtime_nsec()),
			ctime:     (meta.ctime(), meta.ctime_nsec()),
			directory: meta.is_dir(),
		})
	}
}

/// The files glibc reads to load a locale from the system's own locales
/// (`LOCPATH` unset), each with its [`FileStamp`] from before the load: the
/// locale directory, the archive, the alias file, each directory the name
/// can be found under (`_nl_make_l10nflist`), and the category files of
/// those that exist (`_nl_find_locale`, `locale/findlocale.c`), with the
/// `SYS_` file inside a category's directory.
///
/// A kept object answers only while these are unchanged, because a fresh
/// load would not always answer as it does. glibc keeps what it loaded from
/// the archive for the life of the process (`archloaded`,
/// `locale/loadarchive.c`), but drops what it loaded from a directory when
/// the last object that uses it is freed (`_nl_remove_locale`), so a fresh
/// load reads the directory again. Measured with glibc 2.41, loading and
/// freeing as each probe did before objects were kept: `C.UTF-8` loaded from
/// `C.utf8/`, then failed once `C.utf8/LC_CTYPE` was removed, or `C.utf8/`
/// removed or renamed; `en_US.UTF-8` loaded from the archive, then still
/// loaded once it was deleted from the archive, or the archive removed or
/// replaced. On a change, the object is let go and libc asked again, which
/// answers as such a probe would have.
#[cfg(unix)]
#[derive(PartialEq, Eq, Debug)]
struct SystemFiles(Vec<(std::path::PathBuf, Option<FileStamp>)>);

#[cfg(unix)]
impl SystemFiles {
	/// The files a load of `name` for the categories in `mask` reads, with
	/// their stamps now; `None` when a kept object could not be checked
	/// against them: a name with a `/` or a `;`, which glibc reads as a path
	/// or per category; an alias, which glibc reads as the name it stands
	/// for; or a name that neither an archive nor a directory here holds,
	/// whose data comes from somewhere else. The empty name stands for the
	/// name each category's variable gives, or `C`.
	fn read(name: &std::ffi::CStr, mask: libc::c_int) -> Option<Self> {
		Self::stamp(name, mask).and_then(|(files, found)| found.then_some(files))
	}

	/// The files [`Self::read`] names for `name` and `mask`, and whether an
	/// archive or a directory here holds each name: a name none holds does
	/// not load from these files, and does once one of them changes.
	fn stamp(name: &std::ffi::CStr, mask: libc::c_int) -> Option<(Self, bool)> {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt as _, path::Path};

		let names: Vec<Vec<u8>> = match name.to_bytes() {
			b"" => category_names(mask)
				.map(|category| {
					["LC_ALL", category, "LANG"]
						.into_iter()
						.find_map(|var| std::env::var_os(var).filter(|value| !value.is_empty()))
						.map_or_else(|| b"C".to_vec(), |value| value.as_bytes().to_vec())
				})
				.collect(),
			name => vec![name.to_vec()],
		};
		let names: Vec<&[u8]> = names.iter().map(Vec::as_slice).filter(|name| !matches!(*name, b"C" | b"POSIX")).collect();
		if names.is_empty() {
			return Some((Self(Vec::new()), true));
		}
		if names.iter().any(|name| name.contains(&b'/') || name.contains(&b';')) {
			return None;
		}
		let stamped = |path: std::path::PathBuf| {
			let stamp = FileStamp::of(&path);
			(path, stamp)
		};
		let mut files = vec![stamped(SYSTEM_LOCALE_DIR.into()), stamped(SYSTEM_LOCALE_ALIAS.into())];
		let mut archives = vec![std::path::PathBuf::from(SYSTEM_LOCALE_ARCHIVE)];
		// A NixOS glibc reads the archive this names instead.
		archives.extend(std::env::var_os("LOCALE_ARCHIVE").filter(|path| !path.is_empty()).map(Into::into));
		let mut held = false;
		let mut found_all = true;
		for archive in archives {
			let file = stamped(archive);
			held |= file.1.is_some();
			files.push(file);
		}
		let aliases = std::fs::read(SYSTEM_LOCALE_ALIAS).unwrap_or_default();
		let aliased = |name: &[u8]| {
			aliases
				.split(|&byte| byte == b'\n')
				.filter_map(|line| line.split(u8::is_ascii_whitespace).find(|word| !word.is_empty()))
				.any(|alias| alias[0] != b'#' && alias.eq_ignore_ascii_case(name))
		};
		for name in names {
			if aliased(name) {
				return None;
			}
			let mut found = held;
			for directory in locale_directories(name) {
				let directory = Path::new(SYSTEM_LOCALE_DIR).join(OsStr::from_bytes(&directory));
				let entry = stamped(directory.clone());
				let exists = entry.1.is_some();
				files.push(entry);
				if !exists {
					continue;
				}
				for category in category_names(mask) {
					let file = stamped(directory.join(category));
					found |= file.1.is_some();
					// glibc reads `LC_x/SYS_LC_x` where a category's file is a
					// directory (`_nl_load_locale`, `locale/loadlocale.c`), and a
					// change to that file leaves the directory's own stamp alone.
					let nested = file.1.is_some_and(|stamp| stamp.directory);
					files.push(file);
					if nested {
						files.push(stamped(directory.join(category).join(format!("SYS_{category}"))));
					}
				}
			}
			found_all &= found;
		}
		Some((Self(files), found_all))
	}

	/// Whether every file has the stamp it had when this was read.
	fn unchanged(&self) -> bool {
		self.0.iter().all(|(path, stamp)| FileStamp::of(path) == *stamp)
	}
}

/// The directory names glibc looks for locale `name` under, in the order it
/// tries them: `language[_territory][.codeset][@modifier]`, then with each
/// part but the language left out in turn, the codeset also in its
/// normalized form (`_nl_explode_name`, `intl/explodename.c`;
/// `_nl_make_l10nflist`, `intl/l10nflist.c`).
#[cfg(unix)]
fn locale_directories(name: &[u8]) -> Vec<Vec<u8>> {
	let language_end = name.iter().position(|byte| b"_.@".contains(byte)).unwrap_or(name.len());
	if language_end == 0 {
		return vec![name.to_vec()];
	}
	let (language, mut rest) = name.split_at(language_end);
	let mut part = |lead: u8, ends: &[u8]| {
		let body = rest.strip_prefix(&[lead])?;
		let end = body.iter().position(|byte| ends.contains(byte)).unwrap_or(body.len());
		let (part, after) = body.split_at(end);
		rest = after;
		Some(part)
	};
	let territory = part(b'_', b".@");
	let codeset = part(b'.', b"@");
	let modifier = part(b'@', b"").filter(|modifier| !modifier.is_empty());
	let normalized = codeset
		.filter(|codeset| !codeset.is_empty())
		.map(normalize_codeset)
		.filter(|normalized| Some(normalized.as_slice()) != codeset);
	let mut directories = Vec::new();
	for modifier in [modifier, None] {
		for territory in [territory, None] {
			for codeset in [codeset, normalized.as_deref(), None] {
				let mut directory = language.to_vec();
				for (lead, part) in [(b'_', territory), (b'.', codeset), (b'@', modifier)] {
					if let Some(part) = part {
						directory.push(lead);
						directory.extend_from_slice(part);
					}
				}
				if !directories.contains(&directory) {
					directories.push(directory);
				}
			}
		}
	}
	directories
}

/// A codeset as glibc normalizes it: its letters, lower case, and digits,
/// after `iso` when it has digits alone (`_nl_normalize_codeset`,
/// `intl/l10nflist.c`).
#[cfg(unix)]
fn normalize_codeset(codeset: &[u8]) -> Vec<u8> {
	let kept: Vec<u8> = codeset.iter().filter(|byte| byte.is_ascii_alphanumeric()).map(u8::to_ascii_lowercase).collect();
	match kept.iter().all(u8::is_ascii_digit) {
		true => [b"iso".as_slice(), &kept].concat(),
		false => kept,
	}
}

/// A kept answer and the files whose stamps it was made under: the object,
/// or `None` for a name that did not load.
#[cfg(unix)]
struct Kept {
	object: Option<LocaleObject>,
	files:  Arc<SystemFiles>,
}

/// The most objects [`locale_object`] keeps, and the most names that did
/// not load it keeps, each counted alone so that misses never take an
/// object's place. glibc loads a name with any modifier as the name
/// without it (`C.UTF-8@anything` loads), so the names a shell can ask for
/// are not bounded by the locales installed, and each kept object holds
/// some of libc's memory. Past this many, a name is loaded, and an object
/// freed, on each call, as one that is not kept.
#[cfg(unix)]
const KEPT_LOCALES_MAX: usize = 64;

/// The answers of the names asked for, by what made them ([`LoadKey`]).
#[cfg(unix)]
static KEPT_LOCALES: LazyLock<Mutex<HashMap<LoadKey, Kept>>> = LazyLock::new(Default::default);

/// How many objects [`locale_object`] has made, or is making, that are
/// alive: those [`KEPT_LOCALES`] holds, and those that only callers hold.
/// Those of the second kind hold glibc data that no kept object's files
/// account for ([`locale_object`]).
#[cfg(unix)]
static LOCALE_OBJECTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// How many objects [`locale_object`] has put in [`KEPT_LOCALES`], counted
/// under its lock. An object kept after a load's [`let_go_of_changed`]
/// looked was not checked against its files by it ([`locale_object`]).
#[cfg(unix)]
static KEPT_SO_FAR: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// A point in [`locale_object`] where a test can hold a thread
/// ([`pause_at`]).
#[cfg(all(unix, test))]
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Pause {
	/// Once what changed is let go, before the load is counted.
	AfterSweep,
	/// Once the load made an object, before it is kept.
	BeforeKeeping,
}

#[cfg(all(unix, test))]
thread_local! {
	/// The hook [`pause_at`] set on this thread, and where it runs.
	static PAUSE: std::cell::RefCell<Option<(Pause, Box<dyn FnOnce()>)>> = const { std::cell::RefCell::new(None) };
}

/// For a test: runs `hook` once, on this thread, when [`locale_object`]
/// next reaches `point`, so that the test can order it against a call on
/// another thread.
#[cfg(all(unix, test))]
pub(crate) fn pause_at(point: Pause, hook: impl FnOnce() + 'static) {
	PAUSE.with(|pause| *pause.borrow_mut() = Some((point, Box::new(hook))));
}

/// Runs the hook [`pause_at`] set on this thread for `point`.
#[cfg(all(unix, test))]
fn paused(point: Pause) {
	let hook = PAUSE.with(|pause| pause.borrow_mut().take_if(|(at, _)| *at == point));
	if let Some((_, hook)) = hook {
		hook();
	}
}

#[cfg(unix)]
thread_local! {
	/// How many times [`locale_object`] called `newlocale` on this thread.
	static NEWLOCALE_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// How many times [`locale_object`] has called `newlocale` on this thread:
/// what a caller's tests count to show that a locale was found kept.
#[cfg(unix)]
pub fn newlocale_calls() -> usize {
	NEWLOCALE_CALLS.with(std::cell::Cell::get)
}

/// The locale object `newlocale(mask, name)` makes in this process's locale
/// environment, or `None` when it makes none.
///
/// With glibc, an object that loads from the system's own locales is kept
/// and answers every later call with the same key ([`LoadKey`]) while the
/// files it was loaded from are unchanged ([`SystemFiles`]). Freeing each
/// object at once is what made each probe a load: glibc drops the data it
/// read from a locale directory when the last object that uses it is freed
/// (`_nl_remove_locale`, `locale/findlocale.c`), so a probe that freed its
/// object read every category's file again on the next call, on the thread
/// that runs the shell's commands. A name that does not load is kept as
/// such with the stamps of the files a load of it reads
/// ([`SystemFiles::stamp`]), and answers `None` without a load while they
/// are unchanged. Nothing is kept for a name [`LoadKey::here`] gives no key,
/// one whose files [`SystemFiles::read`] cannot name, nor one past
/// [`KEPT_LOCALES_MAX`]: an object of those is the caller's alone, freed
/// when it drops it.
///
/// The contract: a kept answer is the one a fresh load of the same files
/// gives; a change to any file glibc reads for it (by stat) makes omp ask
/// libc again. So, before each `newlocale`, every kept answer whose files
/// changed is let go ([`let_go_of_changed`]), and libc reads those files
/// again, as it did when no object was kept. glibc answers a load from the
/// data any live object read from the same file, so a load is kept only
/// when, as it began, no other object this made was alive outside the map
/// ([`LOCALE_OBJECTS`]), and none was kept since that sweep looked
/// ([`KEPT_SO_FAR`]). One a caller still holds after it was let go for
/// changed files holds data that a fresh load reads again once the caller
/// lets it go, and one kept after the sweep looked may hold data from files
/// that have changed since it was loaded.
///
/// Its limits, where a fresh load answers from more than those files, as it
/// did when no object was kept, so a kept object can answer as the fresh
/// load did when it was kept rather than as one would now:
/// - a locale object made elsewhere, which glibc answers any load from the
///   data of: the perl `POSIX` module's, the shell's regex locale;
/// - what glibc keeps for the life of the process: the aliases it parsed
///   once (`intl/localealias.c`) and what it loaded from the archive;
/// - a directory named for the name with both its codeset and the
///   normalized codeset (`x.UTF-8.utf8` for `x.UTF-8`), which glibc reads as
///   the record of the name itself (`_nl_make_l10nflist`);
/// - a file that changes between its `stat` and the use of the object, as a
///   file could change between a load and its use before.
///
/// The map's lock is not held across `newlocale`, `freelocale` or `stat`:
/// the first two take libc's own locale lock, which a load blocked in its
/// `open` holds, and a kept answer does not wait for that
/// (`a_kept_answer_does_not_wait_for_a_load_on_another_thread`).
#[cfg(unix)]
pub fn locale_object(name: &std::ffi::CStr, mask: libc::c_int) -> Option<LocaleObject> {
	use std::sync::atomic::Ordering::SeqCst;

	let key = LoadKey::here(name, mask);
	if let Some(key) = &key {
		let kept = KEPT_LOCALES.lock().get(key).map(|kept| (kept.object.clone(), Arc::clone(&kept.files)));
		if let Some((object, files)) = kept
			&& files.unchanged()
		{
			return object;
		}
	}
	// Read before what changed is let go and before the load: a change after
	// this shows on the next call, and one before it is let go now.
	let stamped = key.as_ref().and_then(|_| SystemFiles::stamp(name, mask));
	let swept = let_go_of_changed();
	#[cfg(test)]
	paused(Pause::AfterSweep);
	// This load counts as an object from here, so a load on another thread
	// that begins while it runs is not kept either.
	LOCALE_OBJECTS.fetch_add(1, SeqCst);
	let alone = {
		let kept = KEPT_LOCALES.lock();
		let objects = kept.values().filter(|kept| kept.object.is_some()).count();
		LOCALE_OBJECTS.load(SeqCst) == objects + 1 && KEPT_SO_FAR.load(SeqCst) == swept
	};
	NEWLOCALE_CALLS.with(|calls| calls.set(calls.get() + 1));
	// SAFETY: `name` is a valid NUL-terminated string and the base is null,
	// so a non-null result is a fresh object owned here.
	let made = unsafe { libc::newlocale(mask, name.as_ptr(), std::ptr::null_mut()) };
	if made.is_null() {
		LOCALE_OBJECTS.fetch_sub(1, SeqCst);
		if let (Some(key), Some((files, _)), true) = (key, stamped, alone) {
			let mut kept = KEPT_LOCALES.lock();
			let misses = kept.values().filter(|kept| kept.object.is_none()).count();
			if !kept.contains_key(&key) && misses < KEPT_LOCALES_MAX {
				kept.insert(key, Kept { object: None, files: Arc::new(files) });
			}
		}
		return None;
	}
	let made = LocaleObject { made: Arc::new(MadeLocale(made)), kept: false };
	let (Some(key), Some((files, true)), true) = (key, stamped, alone) else {
		return Some(made);
	};
	#[cfg(test)]
	paused(Pause::BeforeKeeping);
	let mut kept = KEPT_LOCALES.lock();
	match kept.get(&key) {
		// Another thread kept one first: that one answers, and ours is freed
		// once the lock is let go.
		Some(Kept { object: Some(other), .. }) => {
			let other = other.clone();
			drop(kept);
			drop(made);
			Some(other)
		},
		Some(Kept { object: None, .. }) => Some(made),
		None if kept.values().filter(|kept| kept.object.is_some()).count() >= KEPT_LOCALES_MAX => Some(made),
		None => {
			let object = LocaleObject { made: made.made, kept: true };
			kept.insert(key, Kept { object: Some(object.clone()), files: Arc::new(files) });
			KEPT_SO_FAR.fetch_add(1, SeqCst);
			Some(object)
		},
	}
}

/// Lets go of every kept answer whose files changed since it was kept, and
/// gives [`KEPT_SO_FAR`] as it was when it looked. One whose files did not
/// change holds none of the data that did. glibc shares what it read from
/// one file among every object that uses it, so a kept object left holding
/// changed data would answer a load of any other key from it, where a fresh
/// load reads the file again: with glibc 2.41, a kept `LC_CTYPE` object of a
/// name whose `LC_CTYPE` was then removed, and a first load of every
/// category of that name, which still loaded. Each object is freed once its
/// last holder lets it go, outside the lock; an answer that another thread
/// has already replaced stays.
#[cfg(unix)]
fn let_go_of_changed() -> u64 {
	let (snapshot, kept_so_far): (Vec<(LoadKey, Arc<SystemFiles>)>, u64) = {
		let kept = KEPT_LOCALES.lock();
		let snapshot = kept.iter().map(|(key, kept)| (key.clone(), Arc::clone(&kept.files))).collect();
		(snapshot, KEPT_SO_FAR.load(std::sync::atomic::Ordering::SeqCst))
	};
	let changed: Vec<_> = snapshot.into_iter().filter(|(_, files)| !files.unchanged()).collect();
	let stale: Vec<Kept> = {
		let mut kept = KEPT_LOCALES.lock();
		changed
			.iter()
			.filter_map(|(key, files)| match kept.get(key) {
				Some(entry) if Arc::ptr_eq(&entry.files, files) => kept.remove(key),
				_ => None,
			})
			.collect()
	};
	drop((stale, changed));
	kept_so_far
}

/// `read` applied to [`locale_object`]`(name, mask)`, or `None` when no
/// object loads.
#[cfg(unix)]
fn with_locale<T>(name: &std::ffi::CStr, mask: libc::c_int, read: impl FnOnce(libc::locale_t) -> T) -> Option<T> {
	locale_object(name, mask).map(|object| read(object.as_raw()))
}

/// Removes every one of [`LOCALE_ENV_VARS`] from this process's environment,
/// so that the locale search is the system's own, whatever the test
/// inherited: [`locale_object`] then keeps what loads ([`LoadKey::here`]),
/// and a test host, which sets none of them, shares the process's locale
/// environment, so each question about a name without a `;` is put to
/// `newlocale` here, none to the `locale` utility. For a test that has a
/// process of its own (`own_process`) and counts what is kept; it sets any
/// of these it needs itself.
#[cfg(all(unix, test))]
pub(crate) fn keep_system_locales() {
	assert!(
		std::env::var_os("PI_BUILTINS_TEST_OWN_PROCESS").is_some(),
		"only a test in a process of its own changes the process's environment"
	);
	for var in LOCALE_ENV_VARS {
		// SAFETY: the test has a process of its own (checked above), and
		// nothing else in it reads the environment while it runs.
		unsafe { std::env::remove_var(var) };
	}
	assert!(LoadKey::here(c"C", libc::LC_CTYPE_MASK).is_some(), "an environment in which nothing is kept");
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
	let ours: LocaleEnv = LOCALE_ENV_VARS.map(|name| std::env::var_os(name).filter(|value| !value.is_empty()));
	// The working directory is part of the question only while something is
	// relative to it. Asking for it otherwise would let a directory no
	// process can enter decide the locale, which it does not for the
	// reference binary.
	let shell_cwd = child.and_then(|child| child.native_cwd().ok());
	let ours_cwd = std::env::current_dir().ok();
	let relative = needs_working_directory(&shell) || needs_working_directory(&ours);
	let same_cwd = !relative || (shell_cwd.is_some() && shell_cwd == ours_cwd.as_deref());
	// A name `newlocale` would split per category has to go to the utility
	// even when nothing else would send it there, because only `setlocale`
	// reads it the way the reference does.
	if shell == ours && same_cwd && !reads_as_a_composite(locale) {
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

/// What `nl_langinfo(CODESET)` reports for the C locale, in libc's spellings.
#[cfg(unix)]
fn is_c_charset(codeset: &str) -> bool {
	["ANSI_X3.4-1968", "US-ASCII", "ASCII"].iter().any(|name| codeset.eq_ignore_ascii_case(name))
}

/// [`loaded_codeset`] through this process's own locale data, from the
/// object [`with_locale`] keeps for `locale`'s `LC_CTYPE`.
#[cfg(unix)]
fn loaded_codeset_here(locale: &str) -> Codeset {
	let Ok(name) = std::ffi::CString::new(locale) else {
		return Codeset::Unloadable;
	};
	with_locale(&name, libc::LC_CTYPE_MASK, |handle| {
		// SAFETY: `handle` is a live locale object for the whole call, and
		// the codeset string it lends out is copied before the call returns.
		unsafe {
			let codeset = codeset_of_locale(handle);
			match codeset.is_null() {
				true => Codeset::Unloadable,
				false => Codeset::Loaded(std::ffi::CStr::from_ptr(codeset).to_string_lossy().into_owned()),
			}
		}
	})
	.unwrap_or(Codeset::Unloadable)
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
/// The second field is the child's number, which is also its process
/// group's. It is only ever compared, never signalled: on a kernel before
/// Linux 6.9 [`ChildHandle::end_group`] uses it to find the group's members,
/// and signals each through a handle of its own.
///
/// Where neither exists — a kernel without `CLONE_PIDFD` or without waiting
/// by handle, or any Unix that is not Linux — no query is started, because
/// its child could not be ended safely afterwards.
#[cfg(target_os = "linux")]
struct ChildHandle(std::os::fd::OwnedFd, libc::pid_t);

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

/// The kernel's `struct sigaction`, which `rt_sigaction` reads and writes
/// (`include/linux/signal_types.h`): not the library's, whose mask is 128
/// bytes and whose fields are in another order. Its shape is the
/// architecture's, so it is written out only for those whose headers were
/// read (Linux 7.0), and any other stops the build below. x86, arm, arm64,
/// powerpc and s390 put a restorer between the flags and the mask
/// (`__ARCH_HAS_SA_RESTORER`, from each one's `asm/signal.h`, or on arm64
/// from `SA_RESTORER` through `asm-generic/signal.h`); riscv and loongarch
/// have none. All of them have 64 signals, so the mask is
/// [`KERNEL_SIGSET_BYTES`] long, and all take the generic call's four
/// arguments (`kernel/signal.c`).
#[cfg(target_os = "linux")]
#[repr(C)]
#[allow(dead_code, reason = "the kernel reads and writes every field; this reads the handler")]
struct KernelSigaction {
	handler: libc::sighandler_t,
	flags: libc::c_ulong,
	#[cfg(any(
		target_arch = "x86_64",
		target_arch = "x86",
		target_arch = "aarch64",
		target_arch = "arm",
		target_arch = "powerpc",
		target_arch = "powerpc64",
		target_arch = "s390x",
	))]
	restorer: libc::sighandler_t,
	mask: [u8; KERNEL_SIGSET_BYTES],
}

// Elsewhere the structure or the call has another shape: mips puts the
// flags first and has 128 signals (`__ARCH_HAS_IRIX_SIGACTION`), and sparc
// and alpha take the restorer as an argument of the call
// (`CONFIG_ODD_RT_SIGACTION`). The kernel would refuse such a call or read
// fields it was not given, so the build stops rather than guess. The
// library's `sigaction` is no fallback: it waits on the lock
// `kernel_sigaction` is there to avoid.
#[cfg(all(
	target_os = "linux",
	not(any(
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
	))
))]
compile_error!(
	"the locale query's child sets signal dispositions with `rt_sigaction` and `KernelSigaction`, whose \
	 layout is checked for x86, x86_64, arm, aarch64, riscv32, riscv64, loongarch64, powerpc, powerpc64 and \
	 s390x only: check this architecture's `struct sigaction` and `rt_sigaction` in the kernel's sources \
	 and add it at `KernelSigaction` in crates/builtins/src/locale.rs"
);

/// `rt_sigaction(signal, new, old)` through the kernel itself, as the
/// child sets its mask with `rt_sigprocmask`. The library's `sigaction`
/// takes a lock for `SIGABRT`, the one that makes `abort`
/// async-signal-safe, and other calls hold it: glibc 2.41's `sigaction`
/// takes it for writing (`signal/sigaction.c`), its `posix_spawn` holds it
/// for reading while the spawn's child runs
/// (`sysdeps/unix/sysv/linux/spawni.c`), and its `_Fork` across the fork
/// (`sysdeps/nptl/_Fork.c`); musl takes its one `__abort_lock` in the same
/// three places (`src/signal/sigaction.c`, `src/process/posix_spawn.c`,
/// `src/process/_Fork.c`). `fork` leaves the lock free in its child; a
/// child made by `clone3` or `clone` keeps it as it was, so one made while
/// another thread was in `posix_spawn` or `fork` waited on it for ever,
/// until the query's deadline ended it.
///
/// # Safety
///
/// `new` and `old` are null or valid for a read and a write of a
/// [`KernelSigaction`].
#[cfg(target_os = "linux")]
unsafe fn kernel_sigaction(
	signal: libc::c_int,
	new: *const KernelSigaction,
	old: *mut KernelSigaction,
) -> libc::c_long {
	// SAFETY: the caller's contract; the size is the kernel's own.
	unsafe { libc::syscall(libc::SYS_rt_sigaction, signal, new, old, KERNEL_SIGSET_BYTES) }
}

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
	// SAFETY: `every` is filled in by `sigfillset`, and `held` by the
	// kernel over a zeroed set: the kernel writes its own
	// [`KERNEL_SIGSET_BYTES`], and the child copies the whole set, so the
	// bytes past those are zeroes rather than never written. A block that
	// did not happen must not be "restored": `held` would be the empty set,
	// and putting that on would unblock everything the caller had blocked
	// and deliver whatever was pending. `SIG_BLOCK`, not `SIG_SETMASK`:
	// `sigfillset` leaves the library's own signals out of `every` (32 and
	// 33 on glibc, 32 to 34 on musl), so setting the mask would unblock them
	// where the caller had blocked them (with the system call); blocking
	// leaves them as they are, and `held`, the kernel's answer, carries them.
	let held = unsafe {
		let mut every = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
		let mut held: libc::sigset_t = std::mem::zeroed();
		if libc::sigfillset(every.as_mut_ptr()) != 0 {
			return Err(std::io::Error::last_os_error());
		}
		// The old mask is read through the kernel's own call, as the
		// restore below puts it back, and not through `pthread_sigmask`:
		// musl's clears its signals 32 to 34 in the old set it hands back
		// (`src/thread/pthread_sigmask.c`), so `held` would lose a block the
		// caller had on them and the restore would lift it. The call sets
		// `errno` where it fails, where `pthread_sigmask` returns the error
		// number instead.
		let blocked = libc::syscall(
			libc::SYS_rt_sigprocmask,
			libc::SIG_BLOCK,
			every.as_ptr(),
			&raw mut held,
			KERNEL_SIGSET_BYTES,
		);
		if blocked != 0 {
			return Err(std::io::Error::last_os_error());
		}
		held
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
			// Dispositions are read and set through the kernel's own call
			// ([`kernel_sigaction`]), never the library's `sigaction`,
			// which can wait on a lock this copy of the process holds for
			// a thread that does not exist here. So the numbers the
			// library keeps for itself — 32 and 33 on glibc, 32 to 34 on
			// musl — are read and put back to default like any other;
			// `execve` would do that to a caught one anyway. Where a
			// filter refuses them they reach the blocking step, and as
			// `sigaddset` will not name them, the bit goes in directly and
			// the mask is restored through the kernel's own call, which
			// does not take them back out as `pthread_sigmask` does.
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
				let default = KernelSigaction {
					handler: libc::SIG_DFL,
					..std::mem::zeroed()
				};
				let mut current = std::mem::MaybeUninit::<KernelSigaction>::zeroed();
				if kernel_sigaction(signal, std::ptr::null(), current.as_mut_ptr()) == 0 {
					let current = current.assume_init();
					if current.handler == libc::SIG_IGN
						|| current.handler == libc::SIG_DFL
						|| kernel_sigaction(signal, &raw const default, std::ptr::null_mut()) == 0
					{
						continue;
					}
				} else {
					// The read was refused, so the set is asked what was
					// there. It answers atomically: nothing of this
					// process's runs in between.
					let mut was = std::mem::MaybeUninit::<KernelSigaction>::zeroed();
					if kernel_sigaction(signal, &raw const default, was.as_mut_ptr()) == 0 {
						let was = was.assume_init();
						if was.handler != libc::SIG_IGN
							|| kernel_sigaction(signal, &raw const was, std::ptr::null_mut()) == 0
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
			// The utility and its descendants get the tool OOM adjustment,
			// best effort. This clone child has its own memory, so the write
			// changes its value alone. The temporary `/dev/null` descriptor
			// is already closed, leaving room for the score file's open.
			// Not their nice value: the query waits for the utility under a
			// deadline, which it would miss beside busy CPUs.
			crate::host::prefer_oom_kill();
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
	let started = (child > 0 && handle >= 0).then(|| {
		ChildHandle(
			unsafe { std::os::fd::OwnedFd::from_raw_fd(handle) },
			libc::pid_t::try_from(child).unwrap_or_default(),
		)
	});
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
	/// From Linux 6.9 the group is signalled through the handle
	/// (`PIDFD_SIGNAL_PROCESS_GROUP`). An older kernel refuses that flag with
	/// `EINVAL` (6.8 `kernel/signal.c:3890-3892`); GitHub's Ubuntu runners
	/// run 6.8, where a descendant outlived every query. There each member
	/// is signalled through a handle of its own ([`end_members`]), and the
	/// utility through this one, in case it left its group.
	#[cfg(unix)]
	fn end_group(&self) {
		match pidfd_signal(&self.0, libc::SIGKILL, PIDFD_SIGNAL_PROCESS_GROUP) {
			Ok(()) => return,
			Err(err) if err.raw_os_error() == Some(libc::EINVAL) => end_members(self),
			Err(_) => {},
		}
		let _ = pidfd_signal(&self.0, libc::SIGKILL, 0);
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

/// Signals the process `handle` names; `flags` as `pidfd_send_signal` takes
/// them.
#[cfg(target_os = "linux")]
fn pidfd_signal(handle: &std::os::fd::OwnedFd, signal: libc::c_int, flags: libc::c_uint) -> std::io::Result<()> {
	use std::os::fd::AsRawFd as _;

	// SAFETY: the descriptor is the caller's and the siginfo pointer is
	// null, which asks the kernel to synthesise one.
	let sent = unsafe {
		libc::syscall(
			libc::SYS_pidfd_send_signal,
			handle.as_raw_fd(),
			signal,
			std::ptr::null_mut::<libc::siginfo_t>(),
			flags,
		)
	};
	if sent >= 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

/// Ends every live process in the utility's process group, each through a
/// handle of its own, on a kernel that cannot signal a group through a
/// handle. No signal goes by number: a group signalled by its number reaches
/// whoever holds that number by then, and another thread's `waitpid(-1)` can
/// reap the utility at any moment and free it (see
/// `a_competing_reaper_does_not_turn_the_query_into_a_stray_signal`). Exit
/// signal 0 does not stop that: `execve` puts `SIGCHLD` back (6.8
/// `fs/exec.c:1180`).
///
/// A member is signalled only when this has shown it to be one, with the
/// utility still holding the group's number (Linux 6.8):
/// 1. a handle is opened on a process `/proc` lists in the group;
/// 2. `/proc/<number>/stat` is read again and names the group;
/// 3. the handle's process is still there (a signal 0 through the handle
///    succeeds), so the number was not released between 1 and 3, and the
///    read in 2 was that process's: a number is released only when no task
///    holds it (`__change_pid`, `kernel/pid.c:340-357`), and a zombie holds
///    its own until it is reaped (`release_task` → `__unhash_process`,
///    `kernel/exit.c:127-134`);
/// 4. after every member is read, the utility is still unreaped, so it held
///    the group's number at each read in 2, and the group was this query's.
///    A utility reaped elsewhere ends the walk with nothing signalled.
///
/// A member can fork while the others are ended, so the walk is repeated
/// until it finds none alive, a bounded number of times. One that calls
/// `setsid` or `setpgid` has left the group and is beyond this, as it is
/// from Linux 6.9 on.
#[cfg(target_os = "linux")]
fn end_members(utility: &ChildHandle) {
	use std::os::fd::FromRawFd as _;

	let group = utility.1;
	if group <= 0 {
		return;
	}
	for round in 0..16 {
		let Ok(listing) = std::fs::read_dir("/proc") else { return };
		let mut members = Vec::new();
		for entry in listing.flatten() {
			let Some(number) = entry.file_name().to_str().and_then(|name| name.parse::<libc::pid_t>().ok()) else {
				continue;
			};
			if !live_member(number, group) {
				continue;
			}
			// SAFETY: opening a handle signals nothing.
			let opened = unsafe { libc::syscall(libc::SYS_pidfd_open, number, 0) };
			let Ok(fd) = libc::c_int::try_from(opened) else { continue };
			if fd < 0 {
				continue;
			}
			// SAFETY: a descriptor the kernel just opened, owned from here.
			let handle = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
			if live_member(number, group) && pidfd_signal(&handle, 0, 0).is_ok() {
				members.push(handle);
			}
		}
		if members.is_empty() || utility.ended().is_err() {
			return;
		}
		for member in &members {
			let _ = pidfd_signal(member, libc::SIGKILL, 0);
		}
		if round > 0 {
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	}
}

/// Whether `/proc` shows the process `number` alive in the process group
/// `group`. `stat`'s second field is the command in parentheses, which can
/// hold anything, so the fields are read after the last `)`: the state, the
/// parent, then the process group.
///
/// `stat` describes the thread group's leader, so a process whose main
/// thread has called `pthread_exit` while another of its threads runs reads
/// `Z`, as one that has ended does. `status`'s `Threads:` tells them apart:
/// 2 or more for the first, 1 for a true zombie (measured on Linux 6.12 and
/// 7.0, and on gVisor, which lists no `/proc/<n>/task` entries to count
/// instead). Such a process is alive, and a signal through its handle
/// reaches its threads, as the group signal from Linux 6.9 on does.
#[cfg(target_os = "linux")]
fn live_member(number: libc::pid_t, group: libc::pid_t) -> bool {
	let Ok(stat) = std::fs::read(format!("/proc/{number}/stat")) else { return false };
	let Some(end) = stat.iter().rposition(|byte| *byte == b')') else { return false };
	let mut fields = stat[end + 1..].split(u8::is_ascii_whitespace).filter(|field| !field.is_empty());
	let (Some(state), Some(_parent), Some(pgrp)) = (fields.next(), fields.next(), fields.next()) else {
		return false;
	};
	if std::str::from_utf8(pgrp).ok().and_then(|pgrp| pgrp.parse().ok()) != Some(group) {
		return false;
	}
	match state {
		b"X" => false,
		b"Z" => process_threads(number).is_some_and(|threads| threads > 1),
		_ => true,
	}
}

/// The number of threads `/proc/<number>/status` gives the process, or
/// `None` when it cannot be read. The file is read as bytes: its first line
/// is the process's name, which may be no UTF-8.
#[cfg(target_os = "linux")]
fn process_threads(number: libc::pid_t) -> Option<u32> {
	let status = std::fs::read(format!("/proc/{number}/status")).ok()?;
	String::from_utf8_lossy(&status)
		.lines()
		.find_map(|line| line.strip_prefix("Threads:"))
		.and_then(|count| count.trim().parse().ok())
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

/// A loadable UTF-8 locale for diagnostics and multibyte fixture assertions.
#[cfg(test)]
pub(crate) fn utf8_locale() -> &'static str {
	let name = if cfg!(target_os = "linux") { "C.UTF-8" } else { "en_US.UTF-8" };
	#[cfg(unix)]
	assert!(locale_loadable(name, libc::LC_ALL_MASK), "the UTF-8 cases need the {name} locale");
	name
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod quote_tests {
	use super::{ctype_is_utf8_in, gnu_quote, gnu_quote_shell};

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
	#[cfg(unix)]
	#[test]
	fn a_category_that_does_not_load_leaves_the_c_locale() {
		const MISSING: &str = "xx_YY.UTF-8";
		let utf8 = super::utf8_locale();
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
		let utf8 = super::utf8_locale();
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
