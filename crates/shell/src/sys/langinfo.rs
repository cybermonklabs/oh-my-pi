//! The C library's locale data, as zsh reads it.
//!
//! `nl_langinfo` items (zsh/langinfo's `$langinfo`) and `strftime` conversions
//! (zsh/datetime's `strftime`) in a named locale, each through a `newlocale`
//! object for the one category asked about (zsh's per-category
//! `setlocale`), from `omp_builtins::extras::locale_object`, which keeps one
//! that loads from the system's locales rather than load it on every call.

/// A locale category.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Category {
	/// `LC_CTYPE`.
	Ctype,
	/// `LC_TIME`.
	Time,
	/// `LC_NUMERIC`.
	Numeric,
	/// `LC_MESSAGES`.
	Messages,
	/// `LC_MONETARY`.
	Monetary,
}

/// Broken-down time for [`strftime`] (C `struct tm`).
#[derive(Clone, Debug, Default)]
pub struct Tm {
	/// `tm_sec`.
	pub sec:    i32,
	/// `tm_min`.
	pub min:    i32,
	/// `tm_hour`.
	pub hour:   i32,
	/// `tm_mday`.
	pub mday:   i32,
	/// `tm_mon` (0–11).
	pub mon:    i32,
	/// `tm_year` (since 1900).
	pub year:   i32,
	/// `tm_wday` (0 = Sunday).
	pub wday:   i32,
	/// `tm_yday` (0-based).
	pub yday:   i32,
	/// `tm_gmtoff`: seconds east of UTC.
	pub gmtoff: i64,
	/// `tm_zone`.
	pub zone:   Vec<u8>,
}

/// `nl_langinfo(item)` of `locale` for category `cat`.
///
/// `item` by its
/// `<langinfo.h>` name (`CODESET`, `D_T_FMT`, …). A locale the C library
/// does not know (or an empty name) reads as `C`. `None`: an item this
/// target lacks, or a target without the C library's locale functions.
pub fn langinfo(locale: &[u8], cat: Category, item: &str) -> Option<Vec<u8>> {
	native::langinfo(locale, cat, item)
}

/// C `strftime_l(fmt, tm)` in `locale`'s `LC_TIME`; `None` when the
/// target lacks it.
pub fn strftime(locale: &[u8], fmt: &[u8], tm: &Tm) -> Option<Vec<u8>> {
	native::strftime(locale, fmt, tm)
}

/// A locale's `LC_COLLATE` order (C `strcoll`), the order zsh sorts words
/// in (`sort.c` `eltpcmp`).
pub struct Collator(native::Coll);

impl Collator {
	/// The collation of locale `name`; `None` for `C`, `POSIX` and their
	/// UTF-8 variants (`C.UTF-8`: code point order, which is byte order for
	/// UTF-8), an empty or unknown name (strings compare as bytes), or a
	/// target without the C library's locale functions.
	pub fn new(name: &[u8]) -> Option<Self> {
		native::Coll::new(name).map(Self)
	}

	/// C `strxfrm_l` of `s` (up to its first NUL): keys compare bytewise as
	/// `strcoll` compares the strings.
	pub fn key(&self, s: &[u8]) -> Vec<u8> {
		self.0.key(s)
	}
}

/// Whether locale `name` collates as bytes with no locale object: `C`,
/// `POSIX` and their UTF-8 variants (`C.UTF-8`: code point order, which is
/// byte order for UTF-8), an empty name, or one holding a NUL; and, but on
/// Windows, a name of a code page alone (`.UTF-8`), which a POSIX C library
/// has no locale for. The Universal C Runtime's `.UTF8` is the user's
/// default locale in that code page.
#[cfg_attr(
	not(any(
		target_vendor = "apple",
		all(target_os = "linux", any(target_env = "gnu", target_env = "musl")),
		windows
	)),
	expect(dead_code, reason = "no locale objects on this target")
)]
fn byte_order(name: &[u8]) -> bool {
	byte_order_on(name, cfg!(windows))
}

/// [`byte_order`] on Windows or elsewhere.
fn byte_order_on(name: &[u8], windows: bool) -> bool {
	let (lang, codeset) = name.split_at(name.iter().position(|&c| c == b'.').unwrap_or(name.len()));
	let utf8 = codeset.is_empty()
		|| codeset.eq_ignore_ascii_case(b".UTF-8")
		|| codeset.eq_ignore_ascii_case(b".utf8");
	let bytes = match lang {
		b"C" | b"POSIX" => utf8,
		b"" => codeset.is_empty() || (utf8 && !windows),
		_ => false,
	};
	bytes || name.contains(&0)
}

/// `s` up to its first NUL byte.
#[cfg_attr(
	not(any(
		target_vendor = "apple",
		all(target_os = "linux", any(target_env = "gnu", target_env = "musl")),
		windows
	)),
	expect(dead_code, reason = "no locale objects on this target")
)]
fn c_prefix(s: &[u8]) -> &[u8] {
	s.iter().position(|&c| c == 0).map_or(s, |n| &s[..n])
}

/// What [`strptime`] made of its input.
pub enum Parse {
	/// The fields and the number of input bytes used.
	Matched(Tm, usize),
	/// The format does not match.
	NoMatch,
}

/// C `strptime(input, fmt, &tm)` in `locale`'s `LC_TIME`.
///
/// `tm` starts zeroed with `tm_mday` 1 and `tm_isdst` -1 (zsh's
/// `reverse_strftime`); `None` when the target lacks it. Input and
/// format end at their first NUL byte, as C sees them.
pub fn strptime(locale: &[u8], fmt: &[u8], input: &[u8]) -> Option<Parse> {
	native::strptime(locale, fmt, input)
}

#[cfg(any(
	target_vendor = "apple",
	all(target_os = "linux", any(target_env = "gnu", target_env = "musl"))
))]
mod native {
	use core::ffi::{CStr, c_char, c_int};
	use std::ffi::CString;

	use super::{Category, Parse, Tm, c_prefix};

	unsafe extern "C" {
		fn nl_langinfo_l(item: libc::nl_item, loc: libc::locale_t) -> *mut c_char;
		#[cfg(target_vendor = "apple")]
		fn strptime_l(
			buf: *const c_char,
			format: *const c_char,
			tm: *mut libc::tm,
			loc: libc::locale_t,
		) -> *mut c_char;
		fn strftime_l(
			s: *mut c_char,
			max: libc::size_t,
			format: *const c_char,
			tm: *const libc::tm,
			loc: libc::locale_t,
		) -> libc::size_t;
		fn strxfrm_l(
			dst: *mut c_char,
			src: *const c_char,
			n: libc::size_t,
			loc: libc::locale_t,
		) -> libc::size_t;
	}

	/// A locale object for `LC_COLLATE`.
	pub struct Coll(Loc);

	impl Coll {
		pub fn new(name: &[u8]) -> Option<Self> {
			if super::byte_order(name) {
				return None;
			}
			let c = CString::new(name).ok()?;
			omp_builtins::extras::locale_object(&c, libc::LC_COLLATE_MASK)
				.map(|object| Self(Loc(object)))
		}

		pub fn key(&self, s: &[u8]) -> Vec<u8> {
			let s = c_prefix(s);
			let Ok(c) = CString::new(s) else {
				return s.to_vec();
			};
			// SAFETY: a null destination of size 0 asks for the length;
			// `c` is a valid C string, the locale object live.
			let n = unsafe { strxfrm_l(core::ptr::null_mut(), c.as_ptr(), 0, self.0.raw()) };
			let mut buf = vec![0u8; n + 1];
			// SAFETY: `buf` holds `n + 1` bytes, room for the key and its
			// NUL.
			unsafe { strxfrm_l(buf.as_mut_ptr().cast(), c.as_ptr(), n + 1, self.0.raw()) };
			buf.truncate(n);
			buf
		}
	}

	/// A locale object from [`omp_builtins::extras::locale_object`], which
	/// keeps one that loads from the system's locales for later calls, and
	/// frees any other when this is dropped.
	struct Loc(omp_builtins::extras::LocaleObject);

	impl Loc {
		/// `newlocale(mask, name)`, `C` when the name is empty or unknown.
		fn new(mask: c_int, name: &[u8]) -> Option<Self> {
			let name = if name.is_empty() || name.contains(&0) {
				&b"C"[..]
			} else {
				name
			};
			let c = CString::new(name).ok()?;
			omp_builtins::extras::locale_object(&c, mask)
				.or_else(|| omp_builtins::extras::locale_object(c"C", mask))
				.map(Self)
		}

		/// The object, live while `self` is.
		fn raw(&self) -> libc::locale_t {
			self.0.as_raw()
		}
	}

	const fn mask(cat: Category) -> c_int {
		match cat {
			Category::Ctype => libc::LC_CTYPE_MASK,
			Category::Time => libc::LC_TIME_MASK,
			Category::Numeric => libc::LC_NUMERIC_MASK,
			Category::Messages => libc::LC_MESSAGES_MASK,
			Category::Monetary => libc::LC_MONETARY_MASK,
		}
	}

	fn item(name: &str) -> Option<libc::nl_item> {
		use libc::*;
		Some(match name {
			"CODESET" => CODESET,
			"D_T_FMT" => D_T_FMT,
			"D_FMT" => D_FMT,
			"T_FMT" => T_FMT,
			"RADIXCHAR" => RADIXCHAR,
			"THOUSEP" => THOUSEP,
			"YESEXPR" => YESEXPR,
			"NOEXPR" => NOEXPR,
			"CRNCYSTR" => CRNCYSTR,
			"ABDAY_1" => ABDAY_1,
			"ABDAY_2" => ABDAY_2,
			"ABDAY_3" => ABDAY_3,
			"ABDAY_4" => ABDAY_4,
			"ABDAY_5" => ABDAY_5,
			"ABDAY_6" => ABDAY_6,
			"ABDAY_7" => ABDAY_7,
			"DAY_1" => DAY_1,
			"DAY_2" => DAY_2,
			"DAY_3" => DAY_3,
			"DAY_4" => DAY_4,
			"DAY_5" => DAY_5,
			"DAY_6" => DAY_6,
			"DAY_7" => DAY_7,
			"ABMON_1" => ABMON_1,
			"ABMON_2" => ABMON_2,
			"ABMON_3" => ABMON_3,
			"ABMON_4" => ABMON_4,
			"ABMON_5" => ABMON_5,
			"ABMON_6" => ABMON_6,
			"ABMON_7" => ABMON_7,
			"ABMON_8" => ABMON_8,
			"ABMON_9" => ABMON_9,
			"ABMON_10" => ABMON_10,
			"ABMON_11" => ABMON_11,
			"ABMON_12" => ABMON_12,
			"MON_1" => MON_1,
			"MON_2" => MON_2,
			"MON_3" => MON_3,
			"MON_4" => MON_4,
			"MON_5" => MON_5,
			"MON_6" => MON_6,
			"MON_7" => MON_7,
			"MON_8" => MON_8,
			"MON_9" => MON_9,
			"MON_10" => MON_10,
			"MON_11" => MON_11,
			"MON_12" => MON_12,
			"T_FMT_AMPM" => T_FMT_AMPM,
			"AM_STR" => AM_STR,
			"PM_STR" => PM_STR,
			"ERA" => ERA,
			"ERA_D_FMT" => ERA_D_FMT,
			"ERA_D_T_FMT" => ERA_D_T_FMT,
			"ERA_T_FMT" => ERA_T_FMT,
			"ALT_DIGITS" => ALT_DIGITS,
			_ => return None,
		})
	}

	pub fn langinfo(locale: &[u8], cat: Category, name: &str) -> Option<Vec<u8>> {
		let it = item(name)?;
		let loc = Loc::new(mask(cat), locale)?;
		// SAFETY: `loc` is a live locale object; the result is a C string
		// valid until the locale is freed (copied before that).
		let p = unsafe { nl_langinfo_l(it, loc.raw()) };
		if p.is_null() {
			return Some(Vec::new());
		}
		// SAFETY: non-null C string from the library.
		Some(unsafe { CStr::from_ptr(p) }.to_bytes().to_vec())
	}

	pub fn strptime(locale: &[u8], fmt: &[u8], input: &[u8]) -> Option<Parse> {
		let loc = Loc::new(libc::LC_TIME_MASK, locale)?;
		let f = CString::new(c_prefix(fmt)).ok()?;
		let b = CString::new(c_prefix(input)).ok()?;
		// SAFETY: all-zero is a valid `struct tm`.
		let mut t: libc::tm = unsafe { core::mem::zeroed() };
		t.tm_mday = 1;
		t.tm_isdst = -1;
		#[cfg(target_vendor = "apple")]
		// SAFETY: valid C strings, a live `tm` and locale object.
		let end = unsafe { strptime_l(b.as_ptr(), f.as_ptr(), &mut t, loc.raw()) };
		#[cfg(not(target_vendor = "apple"))]
		// SAFETY: as above; the thread's locale is switched for the call
		// and restored after it.
		let end = unsafe {
			let old = libc::uselocale(loc.raw());
			let end = libc::strptime(b.as_ptr(), f.as_ptr(), &mut t);
			libc::uselocale(old);
			end
		};
		if end.is_null() {
			return Some(Parse::NoMatch);
		}
		let used = (end as usize).wrapping_sub(b.as_ptr() as usize);
		let tm = Tm {
			sec:    t.tm_sec,
			min:    t.tm_min,
			hour:   t.tm_hour,
			mday:   t.tm_mday,
			mon:    t.tm_mon,
			year:   t.tm_year,
			wday:   t.tm_wday,
			yday:   t.tm_yday,
			gmtoff: 0,
			zone:   Vec::new(),
		};
		Some(Parse::Matched(tm, used))
	}

	pub fn strftime(locale: &[u8], fmt: &[u8], tm: &Tm) -> Option<Vec<u8>> {
		let loc = Loc::new(libc::LC_TIME_MASK, locale)?;
		let f = CString::new(fmt).ok()?;
		let zone = CString::new(tm.zone.clone()).ok()?;
		// SAFETY: all-zero is a valid `struct tm` (null zone pointer).
		let mut t: libc::tm = unsafe { core::mem::zeroed() };
		t.tm_sec = tm.sec;
		t.tm_min = tm.min;
		t.tm_hour = tm.hour;
		t.tm_mday = tm.mday;
		t.tm_mon = tm.mon;
		t.tm_year = tm.year;
		t.tm_wday = tm.wday;
		t.tm_yday = tm.yday;
		t.tm_isdst = 0;
		t.tm_gmtoff = tm.gmtoff as _;
		t.tm_zone = zone.as_ptr().cast_mut();
		let mut size = 64 + fmt.len() * 8;
		for _ in 0..6 {
			let mut buf = vec![0u8; size];
			// SAFETY: `buf` has `size` bytes; `f`, `t`, `zone` and `loc`
			// outlive the call.
			let n = unsafe { strftime_l(buf.as_mut_ptr().cast(), size, f.as_ptr(), &t, loc.raw()) };
			if n > 0 || fmt.is_empty() {
				buf.truncate(n);
				return Some(buf);
			}
			size *= 4;
		}
		// Every size came back empty: the conversion's output is empty.
		Some(Vec::new())
	}
}

#[cfg(not(any(
	target_vendor = "apple",
	all(target_os = "linux", any(target_env = "gnu", target_env = "musl"))
)))]
mod native {
	#[cfg(windows)]
	pub use super::ucrt::Coll;
	use super::{Category, Tm};

	/// No locale objects here: strings compare as bytes.
	#[cfg(not(windows))]
	pub struct Coll;

	#[cfg(not(windows))]
	impl Coll {
		pub const fn new(_name: &[u8]) -> Option<Self> {
			None
		}

		#[expect(clippy::unused_self, reason = "same shape as the locale-backed `Coll::key`")]
		pub fn key(&self, s: &[u8]) -> Vec<u8> {
			s.to_vec()
		}
	}

	#[expect(clippy::missing_const_for_fn, reason = "same shape as the libc-backed `langinfo`")]
	pub fn langinfo(_locale: &[u8], _cat: Category, _item: &str) -> Option<Vec<u8>> {
		None
	}

	#[expect(clippy::missing_const_for_fn, reason = "same shape as the libc-backed `strftime`")]
	pub fn strftime(_locale: &[u8], _fmt: &[u8], _tm: &Tm) -> Option<Vec<u8>> {
		None
	}

	#[expect(clippy::missing_const_for_fn, reason = "same shape as the libc-backed `strptime`")]
	pub fn strptime(_locale: &[u8], _fmt: &[u8], _input: &[u8]) -> Option<super::Parse> {
		None
	}
}

/// The Universal C Runtime's locale objects on Windows (`_create_locale`,
/// `_strxfrm_l`), for [`Collator`]: the C library zsh would sort with there.
#[cfg(windows)]
mod ucrt {
	use core::ffi::{c_char, c_int, c_void};
	use std::ffi::CString;

	unsafe extern "C" {
		fn _create_locale(category: c_int, locale: *const c_char) -> *mut c_void;
		fn _free_locale(locale: *mut c_void);
		fn _strxfrm_l(dst: *mut c_char, src: *const c_char, n: usize, locale: *mut c_void) -> usize;
	}

	/// `LC_COLLATE` of the Universal C Runtime's `<locale.h>`.
	const LC_COLLATE: c_int = 1;

	/// What `_strxfrm_l` returns for a string it cannot transform.
	const XFRM_ERROR: usize = i32::MAX as usize;

	/// A `_create_locale(LC_COLLATE, …)` object, freed on drop.
	pub struct Coll(*mut c_void);

	impl Coll {
		pub fn new(name: &[u8]) -> Option<Self> {
			if super::byte_order(name) {
				return None;
			}
			let c = CString::new(name).ok()?;
			// SAFETY: `c` is a valid C string.
			let loc = unsafe { _create_locale(LC_COLLATE, c.as_ptr()) };
			// Never wrap a null pointer: `Coll` frees it on drop.
			if loc.is_null() { None } else { Some(Self(loc)) }
		}

		pub fn key(&self, s: &[u8]) -> Vec<u8> {
			let s = super::c_prefix(s);
			let Ok(c) = CString::new(s) else {
				return s.to_vec();
			};
			// SAFETY: a null destination of size 0 asks for the length; `c`
			// is a valid C string, the locale object live.
			let n = unsafe { _strxfrm_l(core::ptr::null_mut(), c.as_ptr(), 0, self.0) };
			if n == XFRM_ERROR {
				return s.to_vec();
			}
			let mut buf = vec![0u8; n + 1];
			// SAFETY: `buf` holds `n + 1` bytes, room for the key and its NUL.
			let wrote = unsafe { _strxfrm_l(buf.as_mut_ptr().cast(), c.as_ptr(), n + 1, self.0) };
			// A key it did not write whole would compare as zero bytes: compare
			// the string's bytes then, as without a locale.
			if wrote != n {
				return s.to_vec();
			}
			buf.truncate(n);
			buf
		}
	}

	impl Drop for Coll {
		fn drop(&mut self) {
			// SAFETY: made by `_create_locale`, freed once.
			unsafe { _free_locale(self.0) };
		}
	}
}

#[cfg(test)]
mod tests {
	use super::byte_order_on;

	/// The names that collate as bytes: `C`, `POSIX` and their UTF-8 forms,
	/// and an empty name, everywhere; a name of a code page alone (`.UTF8`)
	/// is one on a POSIX C library, which has no such locale, and on Windows
	/// is the user's default locale in that code page (the Universal C
	/// Runtime's; platform checks run 49818971819 collate `.UTF8` as `a B`,
	/// `C` as `B a`).
	#[test]
	fn the_names_that_collate_as_bytes() {
		for windows in [false, true] {
			for name in [&b""[..], b"C", b"POSIX", b"C.UTF-8", b"C.utf8", b"POSIX.UTF-8", b"en\0US"] {
				assert!(
					byte_order_on(name, windows),
					"{:?} on windows={windows}",
					String::from_utf8_lossy(name)
				);
			}
			for name in [&b"en_US.UTF-8"[..], b"en_US", b"de_DE.ISO8859-1"] {
				assert!(
					!byte_order_on(name, windows),
					"{:?} on windows={windows}",
					String::from_utf8_lossy(name)
				);
			}
		}
		assert!(byte_order_on(b".UTF8", false));
		assert!(!byte_order_on(b".UTF8", true));
		assert!(!byte_order_on(b".UTF-8", true));
		assert!(!byte_order_on(b".1252", true));
	}

	/// `langinfo`, `strftime`, `strptime` and a collator take their locale
	/// object from `omp_builtins::extras::locale_object`: once it keeps the
	/// objects they ask for, a later round of the same calls loads nothing,
	/// and answers as the first did. A load is not kept while another test's
	/// locale object is alive outside the map, so a few rounds may load
	/// before one does not. Failure mode: a `newlocale` on every call, which
	/// read the locale's files on the thread that runs the shell's commands.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[test]
	fn a_kept_locale_object_answers_without_a_load() {
		use omp_builtins::extras::{locale_object, newlocale_calls};

		use super::{Category, Collator, Parse, Tm, langinfo, strftime, strptime};

		if locale_object(c"C.UTF-8", libc::LC_TIME_MASK).is_none() {
			eprintln!("skipped: the C library has no C.UTF-8");
			return;
		}
		let search = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
			.into_iter()
			.find(|var| std::env::var_os(var).is_some_and(|value| !value.is_empty()));
		if let Some(var) = search {
			eprintln!("skipped: {var} is set, and may stop locale objects being kept");
			return;
		}
		let collated = Collator::new(b"en_US.UTF-8").is_some();
		if !collated {
			eprintln!("note: no en_US.UTF-8, so each round asks for a collator that does not load");
		}
		let round = || {
			let tm = Tm { year: 124, mon: 0, mday: 2, wday: 2, ..Tm::default() };
			let parsed = match strptime(b"C.UTF-8", b"%B", b"March") {
				Some(Parse::Matched(tm, used)) => Some((tm.mon, used)),
				_ => None,
			};
			let keys =
				Collator::new(b"en_US.UTF-8").map(|collator| (collator.key(b"a"), collator.key(b"B")));
			(
				langinfo(b"C.UTF-8", Category::Time, "D_T_FMT"),
				langinfo(b"C.UTF-8", Category::Ctype, "CODESET"),
				strftime(b"C.UTF-8", b"%A %B", &tm),
				parsed,
				keys.map(|(a, b)| a < b),
			)
		};
		let first = round();
		let mut loads = Vec::new();
		for _ in 0..20 {
			let before = newlocale_calls();
			let again = round();
			loads.push(newlocale_calls() - before);
			assert_eq!(again, first, "a later round answered differently");
			if loads.last() == Some(&0) {
				break;
			}
			std::thread::sleep(std::time::Duration::from_millis(50));
		}
		assert_eq!(loads.last(), Some(&0), "every later round loaded: {loads:?}");
		assert_eq!(first.0.as_deref(), Some(&b"%a %b %e %H:%M:%S %Y"[..]));
		assert_eq!(first.1.as_deref(), Some(&b"UTF-8"[..]));
		assert_eq!(first.2.as_deref(), Some(&b"Tuesday January"[..]));
		assert_eq!(first.3, Some((2, 5)));
		assert_eq!(first.4, collated.then_some(true), "en_US.UTF-8 collates a before B");
	}

	/// A collator and `langinfo` for a locale no system has ask libc for it
	/// once: a later ask, while the files a load of it reads are unchanged,
	/// loads nothing and answers as the first did, `langinfo` from the C
	/// locale. A miss is not kept while another test's locale object is
	/// alive outside the map, so a few asks may load before one does not.
	/// Failure mode: a `newlocale` on every ask for a user whose `LC_*`
	/// names a locale the system lacks, which read the locale search's files
	/// on the thread that runs the shell's commands.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[test]
	fn a_locale_the_system_lacks_is_not_loaded_on_every_ask() {
		use omp_builtins::extras::newlocale_calls;

		use super::{Category, Collator, langinfo};

		const MISSING: &[u8] = b"xx_XX.UTF-8";
		let search = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
			.into_iter()
			.find(|var| std::env::var_os(var).is_some_and(|value| !value.is_empty()));
		if let Some(var) = search {
			eprintln!("skipped: {var} is set, and may stop locale objects being kept");
			return;
		}
		let ask = || (Collator::new(MISSING).is_none(), langinfo(MISSING, Category::Time, "D_T_FMT"));
		let first = ask();
		assert_eq!(first, (true, Some(b"%a %b %e %H:%M:%S %Y".to_vec())), "{MISSING:?} answers as C");
		let mut loads = Vec::new();
		for _ in 0..20 {
			let before = newlocale_calls();
			assert_eq!(ask(), first, "a later ask answered differently");
			loads.push(newlocale_calls() - before);
			if loads.last() == Some(&0) {
				break;
			}
			std::thread::sleep(std::time::Duration::from_millis(50));
		}
		assert_eq!(loads.last(), Some(&0), "every later ask loaded: {loads:?}");
	}
}
