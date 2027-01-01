//! A PCRE2-backed [`Matcher`] for the subset of `grep-pcre2` that
//! `omp-xfs` and `omp-builtins` use.
//!
//! Ported from `grep-pcre2` 0.1.10 and `pcre2` 0.2.11, both dual-licensed
//! `Unlicense OR MIT`; this port is distributed under the Unlicense. It
//! talks to the 8-bit `pcre2-sys` FFI directly instead of depending on
//! those crates, and keeps the same builder method names, matching
//! semantics (UTF, UCP, `MATCH_INVALID_UTF`, JIT), and error message text.
//!
//! The matcher is `Send + Sync` and takes `&self` for every search: PCRE2
//! needs a mutable match-data block per search, so one is taken from a
//! small pool and returned when the search finishes.

use std::{
	collections::HashMap,
	ffi::{CStr, c_void},
	ptr, slice,
	sync::{Arc, LazyLock},
};

use grep_matcher::{Captures, Match, Matcher};
use parking_lot::Mutex;
use pcre2_sys::{
	PCRE2_ANCHORED, PCRE2_AUTO_CALLOUT, PCRE2_CASELESS, PCRE2_CONFIG_VERSION, PCRE2_DOTALL,
	PCRE2_ERROR_CALLOUT, PCRE2_ERROR_NOMATCH, PCRE2_ERROR_PATTERN_TOO_LARGE, PCRE2_EXTRA_ASCII_BSD,
	PCRE2_INFO_ALLOPTIONS, PCRE2_INFO_CAPTURECOUNT, PCRE2_INFO_FIRSTCODETYPE, PCRE2_INFO_JITSIZE,
	PCRE2_INFO_NAMECOUNT, PCRE2_INFO_NAMEENTRYSIZE, PCRE2_INFO_NAMETABLE, PCRE2_JIT_COMPLETE,
	PCRE2_MATCH_INVALID_UTF, PCRE2_MULTILINE, PCRE2_NEWLINE_ANYCRLF, PCRE2_UCP, PCRE2_UNSET,
	PCRE2_USE_OFFSET_LIMIT, PCRE2_UTF, pcre2_code_8, pcre2_code_free_8, pcre2_compile_8,
	pcre2_compile_context_8, pcre2_compile_context_create_8, pcre2_compile_context_free_8,
	pcre2_config_8, pcre2_get_error_message_8, pcre2_get_ovector_count_8,
	pcre2_get_ovector_pointer_8, pcre2_jit_compile_8, pcre2_match_8, pcre2_match_context_8,
	pcre2_match_context_create_8, pcre2_match_context_free_8, pcre2_match_data_8,
	pcre2_match_data_create_from_pattern_8, pcre2_match_data_free_8, pcre2_pattern_info_8,
	pcre2_set_compile_extra_options_8, pcre2_set_newline_8, pcre2_set_offset_limit_8,
};

// pcre2-sys binds the match context but omits this setter. The callback's
// first argument is an opaque pcre2_callout_block_8 pointer.
unsafe extern "C" {
	fn pcre2_set_callout_8(
		context: *mut pcre2_match_context_8,
		callback: Option<unsafe extern "C" fn(*mut c_void, *mut c_void) -> i32>,
		data: *mut c_void,
	) -> i32;
}

const SEARCH_WINDOW: usize = 8 * 1024;
type Stop = dyn Fn() -> bool + Send + Sync;

unsafe extern "C" fn check_stop(_: *mut c_void, data: *mut c_void) -> i32 {
	// SAFETY: MatchContext::find supplies a pointer to a live reference for
	// the duration of the synchronous PCRE2 call.
	let stop = unsafe { *data.cast::<&Stop>() };
	if stop() { PCRE2_ERROR_CALLOUT } else { 0 }
}

/// A PCRE2 error.
///
/// An error can occur while compiling a pattern or while matching one. Its
/// [`Display`](std::fmt::Display) text is identical to `grep-pcre2`'s, so
/// messages passed on to callers do not change.
#[derive(Clone, Debug)]
pub struct Error {
	/// What operation failed.
	kind:   ErrorKind,
	/// The raw PCRE2 error code.
	code:   i32,
	/// The pattern offset of a compile error, when one was reported.
	offset: Option<usize>,
}

/// The operation that produced an [`Error`].
#[derive(Clone, Copy, Debug)]
enum ErrorKind {
	/// Compiling the pattern failed.
	Compile,
	/// JIT-compiling the pattern failed.
	Jit,
	/// Matching failed (for example a match limit).
	Match,
	/// Querying the compiled pattern failed.
	Info,
	/// Setting a compile option failed.
	Option,
}

impl Error {
	/// A pattern compilation failure at `offset` with PCRE2 code `code`.
	const fn compile(code: i32, offset: usize) -> Self {
		Self { kind: ErrorKind::Compile, code, offset: Some(offset) }
	}

	/// A JIT compilation failure with PCRE2 code `code`.
	const fn jit(code: i32) -> Self {
		Self { kind: ErrorKind::Jit, code, offset: None }
	}

	/// A match failure with PCRE2 code `code`.
	const fn matching(code: i32) -> Self {
		Self { kind: ErrorKind::Match, code, offset: None }
	}

	/// A pattern-info query failure with PCRE2 code `code`.
	const fn info(code: i32) -> Self {
		Self { kind: ErrorKind::Info, code, offset: None }
	}

	/// A compile-option failure with PCRE2 code `code`.
	const fn option(code: i32) -> Self {
		Self { kind: ErrorKind::Option, code, offset: None }
	}

	/// The PCRE2 message for this error's code.
	fn error_message(&self) -> String {
		// PCRE2 documents 120 bytes as enough; double it for safety.
		let mut buf = [0u8; 240];
		// SAFETY: `buf` is a valid, writable buffer of the given length, and
		// `self.code` always comes from PCRE2.
		let rc = unsafe { pcre2_get_error_message_8(self.code, buf.as_mut_ptr(), buf.len()) };
		assert!(rc >= 0, "expected a non-negative PCRE2 error message length, got {rc}");
		String::from_utf8(buf[..rc as usize].to_vec()).expect("PCRE2 error messages are UTF-8")
	}
}

impl std::fmt::Display for Error {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		let msg = self.error_message();
		match self.kind {
			ErrorKind::Compile => match self.offset {
				None => write!(f, "PCRE2: error compiling pattern: {msg}"),
				Some(offset) => {
					write!(f, "PCRE2: error compiling pattern at offset {offset}: {msg}")
				},
			},
			ErrorKind::Jit => write!(f, "PCRE2: error JIT compiling pattern: {msg}"),
			ErrorKind::Match => write!(f, "PCRE2: error matching: {msg}"),
			ErrorKind::Info => write!(f, "PCRE2: error getting info: {msg}"),
			ErrorKind::Option => write!(f, "PCRE2: error setting option: {msg}"),
		}
	}
}

impl std::error::Error for Error {}

/// Escapes every PCRE2 meta character in `pattern` so it matches literally.
fn escape(pattern: &str) -> String {
	const fn is_meta_character(c: char) -> bool {
		matches!(
			c,
			'\\'
				| '.'
				| '+'
				| '*'
				| '?'
				| '('
				| ')'
				| '|'
				| '['
				| ']'
				| '{'
				| '}'
				| '^'
				| '$'
				| '#'
				| '-'
		)
	}

	let mut quoted = String::with_capacity(pattern.len());
	for c in pattern.chars() {
		if is_meta_character(c) {
			quoted.push('\\');
		}
		quoted.push(c);
	}
	quoted
}

/// Whether `pattern` holds an uppercase literal (ignoring escaped
/// characters), which disables smart-case folding.
fn has_uppercase_literal(pattern: &str) -> bool {
	let mut chars = pattern.chars();
	while let Some(c) = chars.next() {
		if c == '\\' {
			chars.next();
		} else if c.is_uppercase() {
			return true;
		}
	}
	false
}

/// Whether PCRE2 of version `version` has `PCRE2_EXTRA_ASCII_BSD`, which
/// PCRE2 10.43 added; `false` for a version it cannot read.
fn has_ascii_bsd(version: &str) -> bool {
	let Some((major, rest)) = version.split_once('.') else {
		return false;
	};
	let end = rest
		.find(|c: char| !c.is_ascii_digit())
		.unwrap_or(rest.len());
	match (major.parse::<u32>(), rest[..end].parse::<u32>()) {
		(Ok(major), Ok(minor)) => (major, minor) >= (10, 43),
		_ => false,
	}
}

/// Whether the PCRE2 this binary links has `PCRE2_EXTRA_ASCII_BSD`, asked of
/// the library itself: `pcre2-sys` links a system PCRE2, which can be older
/// than its bundled copy, when its build is not static. An older library
/// takes the option on the compile context, then refuses to compile any
/// pattern with it set.
static LINKED_HAS_ASCII_BSD: LazyLock<bool> = LazyLock::new(|| {
	// SAFETY: with no buffer PCRE2 only reports the length its version string
	// (such as `10.42 2022-12-11`) needs.
	let len = unsafe { pcre2_config_8(PCRE2_CONFIG_VERSION, ptr::null_mut()) };
	let Ok(len) = usize::try_from(len) else {
		return false;
	};
	let mut buf = vec![0u8; len];
	// SAFETY: `buf` is writable and as long as PCRE2 said the string needs.
	let rc = unsafe { pcre2_config_8(PCRE2_CONFIG_VERSION, buf.as_mut_ptr().cast::<c_void>()) };
	rc >= 0
		&& CStr::from_bytes_until_nul(&buf)
			.ok()
			.and_then(|version| version.to_str().ok())
			.is_some_and(has_ascii_bsd)
});

/// How a search with a stop is stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stops {
	/// In windows of start positions, the stop asked between them.
	Windows,
	/// Through callouts, in which the stop ends a match.
	Callouts,
	/// Only between searches: code too large with callouts that allows no
	/// windows.
	Between,
}

/// Whether PCRE2 tries a start of `code` only as the starts before it
/// allow: code it anchored (each alternative starts with `\A`, `\G`, `^`
/// or `(?s).*`) tries the first start alone (the interpreter also the
/// first after invalid UTF-8), and code whose alternatives all start
/// with `.*` or `(?m)^` tries a later start only after a newline. A
/// window's first start would be one start more. A query that fails
/// counts as yes.
fn starts_depend(code: *const pcre2_code_8) -> bool {
	let (mut first, mut all) = (0u32, 0u32);
	// SAFETY: `code` is a valid compiled pattern, and each item writes the
	// `uint32_t` it points to.
	let failed = unsafe {
		pcre2_pattern_info_8(code, PCRE2_INFO_FIRSTCODETYPE, (&raw mut first).cast::<c_void>()) != 0
			|| pcre2_pattern_info_8(code, PCRE2_INFO_ALLOPTIONS, (&raw mut all).cast::<c_void>()) != 0
	};
	failed || first == 2 || all & PCRE2_ANCHORED != 0
}

/// Whether `rest` starts with a valid UTF-8 character.
fn starts_char(rest: &[u8]) -> bool {
	match std::str::from_utf8(&rest[..rest.len().min(4)]) {
		Ok(head) => !head.is_empty(),
		Err(error) => error.valid_up_to() > 0,
	}
}

/// A compiled PCRE2 code object.
struct Code {
	/// The raw compiled pattern.
	code:  *mut pcre2_code_8,
	/// The context that compiled it, kept alive so any tables it owns stay
	/// valid for the lifetime of `code`.
	_ctx:  CompileContext,
	stops: Stops,
	utf:   bool,
	/// Whether the JIT compiled it: other code takes larger windows.
	jit:   bool,
}

// SAFETY: a compiled PCRE2 code object is immutable once built and PCRE2
// documents it as safe to use from several threads at once. JIT compilation
// mutates the object, but it happens once, before the object is shared.
unsafe impl Send for Code {}
// SAFETY: see the `Send` impl above.
unsafe impl Sync for Code {}

impl Drop for Code {
	fn drop(&mut self) {
		// SAFETY: `self.code` was returned by `pcre2_compile_8` and is freed
		// exactly once, here.
		unsafe { pcre2_code_free_8(self.code) }
	}
}

impl Code {
	/// Compiles `pattern` with `options` and `ctx`, or reports a compile
	/// error. A search with a stop runs in windows of start positions
	/// (`stops` [`Stops::Windows`], where the pattern allows it) or stops
	/// through callouts. Code the JIT compiles takes windows of 8 KiB. The
	/// interpreter checks the subject's UTF from the start offset to its
	/// end, and looks for a first code unit up to the end, on every call,
	/// so a call per window of 8 KiB would cost the square of the subject:
	/// it stops through callouts. A callout adds code units to every item,
	/// so code too large with them compiles without them: in windows where
	/// the pattern allows, each at least a 64th of the subject, so the
	/// calls scan at most about 32 times the subject, else stopped only
	/// between searches. Windows find what one call over the subject finds
	/// only where each start is tried whatever the starts before it gave.
	fn new(pattern: &str, options: u32, ctx: CompileContext, stops: Stops) -> Result<Self, Error> {
		// Start-offset changes affect \G. Backtracking verbs can make later
		// starts unreachable, which restarting a search would undo. PCRE2
		// reports neither (\G only where it starts every alternative), so
		// the text decides; the compiled code decides the rest.
		let mut windows = !pattern.contains(r"\G") && !pattern.contains("(*");
		let first = if stops == Stops::Windows && !windows {
			Stops::Callouts
		} else {
			stops
		};
		let mut stops = first;
		let utf = options & PCRE2_UTF != 0;
		loop {
			let added = match stops {
				Stops::Windows => PCRE2_USE_OFFSET_LIMIT,
				Stops::Callouts => PCRE2_AUTO_CALLOUT,
				Stops::Between => 0,
			};
			let (mut error_code, mut error_offset) = (0, 0);
			// SAFETY: `pattern` is a valid UTF-8 string, `ctx` is a valid
			// compile context, and both out-pointers point to live locals.
			let code = unsafe {
				pcre2_compile_8(
					pattern.as_ptr(),
					pattern.len(),
					options | added,
					&mut error_code,
					&mut error_offset,
					ctx.as_mut_ptr(),
				)
			};
			if !code.is_null() && stops == Stops::Windows && starts_depend(code) {
				// SAFETY: `code` was compiled above and is not used again.
				unsafe { pcre2_code_free_8(code) };
				windows = false;
				// Windows that follow callouts follow code too large for them.
				stops = if first == Stops::Windows {
					Stops::Callouts
				} else {
					Stops::Between
				};
				continue;
			}
			if !code.is_null() {
				return Ok(Self { code, _ctx: ctx, stops, utf, jit: false });
			}
			if stops != Stops::Callouts
				|| u32::try_from(error_code) != Ok(PCRE2_ERROR_PATTERN_TOO_LARGE)
			{
				return Err(Error::compile(error_code, error_offset));
			}
			stops = if windows {
				Stops::Windows
			} else {
				Stops::Between
			};
		}
	}

	/// JIT-compiles the pattern, or reports a JIT error.
	fn jit_compile(&mut self) -> Result<(), Error> {
		// SAFETY: `self.code` is a valid compiled pattern.
		let rc = unsafe { pcre2_jit_compile_8(self.code, PCRE2_JIT_COMPLETE) };
		if rc == 0 { Ok(()) } else { Err(Error::jit(rc)) }
	}

	/// The size of the JIT-compiled code, 0 when the pattern has none.
	fn jit_size(&self) -> Result<usize, Error> {
		let mut size: usize = 0;
		// SAFETY: `self.code` is valid and `size` is a live out-pointer of
		// the `size_t` this item reports.
		let rc = unsafe {
			pcre2_pattern_info_8(self.code, PCRE2_INFO_JITSIZE, (&raw mut size).cast::<c_void>())
		};
		if rc != 0 {
			Err(Error::info(rc))
		} else {
			Ok(size)
		}
	}

	/// The capture group names in order, `None` for unnamed groups.
	fn capture_names(&self) -> Result<Vec<Option<String>>, Error> {
		let name_count = self.name_count()?;
		let mut names = vec![None; self.capture_count()?];
		if name_count == 0 {
			return Ok(names);
		}
		let size = self.name_entry_size()?;
		// SAFETY: with at least one name, the name table is a valid array of
		// `name_count * size` bytes, as reported by PCRE2.
		let table = unsafe { slice::from_raw_parts(self.raw_name_table()?, name_count * size) };
		for i in 0..name_count {
			let entry = &table[i * size..(i + 1) * size];
			// Each entry is two big-endian index bytes, the name, and a NUL.
			let name = &entry[2..];
			let nulat = name
				.iter()
				.position(|&b| b == 0)
				.expect("a NUL in name table entry");
			let index = (entry[0] as usize) << 8 | (entry[1] as usize);
			names[index] =
				Some(String::from_utf8(name[..nulat].to_vec()).expect("valid UTF-8 for capture name"));
		}
		Ok(names)
	}

	/// The raw name table pointer.
	fn raw_name_table(&self) -> Result<*const u8, Error> {
		let mut bytes: *const u8 = ptr::null();
		// SAFETY: `self.code` is a valid compiled pattern and `bytes` is a
		// live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(
				self.code,
				PCRE2_INFO_NAMETABLE,
				&mut bytes as *mut *const u8 as *mut c_void,
			)
		};
		if rc != 0 {
			Err(Error::info(rc))
		} else {
			Ok(bytes)
		}
	}

	/// The number of named capture groups.
	fn name_count(&self) -> Result<usize, Error> {
		let mut count: u32 = 0;
		// SAFETY: `self.code` is valid and `count` is a live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(
				self.code,
				PCRE2_INFO_NAMECOUNT,
				&mut count as *mut u32 as *mut c_void,
			)
		};
		if rc != 0 {
			Err(Error::info(rc))
		} else {
			Ok(count as usize)
		}
	}

	/// The byte size of one name-table entry.
	fn name_entry_size(&self) -> Result<usize, Error> {
		let mut size: u32 = 0;
		// SAFETY: `self.code` is valid and `size` is a live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(
				self.code,
				PCRE2_INFO_NAMEENTRYSIZE,
				&mut size as *mut u32 as *mut c_void,
			)
		};
		if rc != 0 {
			Err(Error::info(rc))
		} else {
			Ok(size as usize)
		}
	}

	/// The capture count including the implicit whole-match group.
	fn capture_count(&self) -> Result<usize, Error> {
		let mut count: u32 = 0;
		// SAFETY: `self.code` is valid and `count` is a live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(
				self.code,
				PCRE2_INFO_CAPTURECOUNT,
				&mut count as *mut u32 as *mut c_void,
			)
		};
		if rc != 0 {
			Err(Error::info(rc))
		} else {
			Ok(1 + count as usize)
		}
	}
}

/// PCRE2's compilation context.
struct CompileContext(*mut pcre2_compile_context_8);

// SAFETY: a compile context has no interior mutability and is safe to read
// from several threads at once.
unsafe impl Send for CompileContext {}
// SAFETY: see the `Send` impl above.
unsafe impl Sync for CompileContext {}

impl Drop for CompileContext {
	fn drop(&mut self) {
		// SAFETY: `self.0` was returned by `pcre2_compile_context_create_8`
		// and is freed exactly once, here.
		unsafe { pcre2_compile_context_free_8(self.0) }
	}
}

impl CompileContext {
	/// Creates an empty compile context.
	fn new() -> Self {
		// SAFETY: a null general context asks PCRE2 to use its defaults.
		let ctx = unsafe { pcre2_compile_context_create_8(ptr::null_mut()) };
		assert!(!ctx.is_null(), "could not allocate compile context");
		Self(ctx)
	}

	/// Sets the newline convention, or reports an option error.
	fn set_newline(&mut self, value: u32) -> Result<(), Error> {
		// SAFETY: `self.0` is a valid compile context.
		let rc = unsafe { pcre2_set_newline_8(self.0, value) };
		if rc == 0 {
			Ok(())
		} else {
			Err(Error::option(rc))
		}
	}

	/// Sets the extra compile options, or reports an option error.
	fn set_extra_options(&mut self, value: u32) -> Result<(), Error> {
		// SAFETY: `self.0` is a valid compile context.
		let rc = unsafe { pcre2_set_compile_extra_options_8(self.0, value) };
		if rc == 0 {
			Ok(())
		} else {
			Err(Error::option(rc))
		}
	}

	/// The raw context pointer.
	const fn as_mut_ptr(&self) -> *mut pcre2_compile_context_8 {
		self.0
	}
}

struct MatchContext(*mut pcre2_match_context_8);

impl MatchContext {
	fn new() -> Self {
		// SAFETY: A null general context uses PCRE2's default allocator.
		let context = unsafe { pcre2_match_context_create_8(ptr::null_mut()) };
		assert!(!context.is_null(), "failed to allocate match context");
		Self(context)
	}

	fn find(
		&mut self,
		code: &Code,
		data: *mut pcre2_match_data_8,
		subject: &[u8],
		mut start: usize,
		stop: &Stop,
	) -> i32 {
		if stop() {
			return PCRE2_ERROR_CALLOUT;
		}
		if code.stops != Stops::Windows {
			// SAFETY: Both context and match data are exclusively borrowed.
			// `stop` stays live until PCRE2 returns, then the callback is cleared.
			// Code without callouts never calls it.
			return unsafe {
				pcre2_set_callout_8(self.0, Some(check_stop), ptr::from_ref(&stop).cast_mut().cast());
				#[cfg(test)]
				tests::MATCH_CALLS.set(tests::MATCH_CALLS.get() + 1);
				let rc =
					pcre2_match_8(code.code, subject.as_ptr(), subject.len(), start, 0, data, self.0);
				pcre2_set_callout_8(self.0, None, ptr::null_mut());
				rc
			};
		}
		// Interpreted code scans from each start to the end of the subject:
		// at most 64 windows keep the scans at about 32 of the subject.
		let window = if code.jit {
			SEARCH_WINDOW
		} else {
			SEARCH_WINDOW.max(subject.len() / 64)
		};
		loop {
			let mut next = start.saturating_add(window);
			// A border may stand only where one call over the whole subject
			// would itself begin an attempt: the window's first start is its
			// start offset, and the window before it tries the starts the
			// border moves over as one call does. So, in one loop, it moves
			// on from:
			// - under UTF, a byte that starts no valid character. There the
			//   interpreter skips continuation bytes, and tries an empty stretch
			//   on other invalid bytes with nothing before it to look behind at;
			//   the JIT tries a continuation byte its one call passes.
			// - under UTF, the end, where one call begins no attempt after a last
			//   invalid byte (after a valid one, moving on costs nothing).
			// - between CR and LF, where one call decides by the CR whether to
			//   begin there.
			while next <= subject.len()
				&& (code.utf && !starts_char(&subject[next..])
					|| subject.get(next - 1..=next) == Some(b"\r\n"))
			{
				next += 1;
			}
			#[cfg(test)]
			tests::MATCH_CALLS.set(tests::MATCH_CALLS.get() + 1);
			// SAFETY: The context and match data are exclusively held and the
			// full subject stays live. Only the last permitted start changes.
			let rc = unsafe {
				pcre2_set_offset_limit_8(self.0, (next - 1).min(subject.len()));
				pcre2_match_8(code.code, subject.as_ptr(), subject.len(), start, 0, data, self.0)
			};
			if rc != PCRE2_ERROR_NOMATCH || next > subject.len() {
				return rc;
			}
			if stop() {
				return PCRE2_ERROR_CALLOUT;
			}
			start = next;
		}
	}
}

impl Drop for MatchContext {
	fn drop(&mut self) {
		// SAFETY: The context was created by PCRE2 and is owned by this block.
		unsafe { pcre2_match_context_free_8(self.0) };
	}
}

/// A PCRE2 match-data block: the scratch space one search needs.
struct MatchData {
	/// The raw match-data block.
	data:          *mut pcre2_match_data_8,
	/// PCRE2's offset vector for `data`.
	ovector_ptr:   *const usize,
	/// The number of offset pairs in `ovector_ptr`.
	ovector_count: u32,
	context:       Option<MatchContext>,
}

// SAFETY: a match-data block can be moved between threads. It must not be
// used by two threads at once, which the pool and the `&mut self` search
// methods guarantee.
unsafe impl Send for MatchData {}
// SAFETY: reading a match-data block from several threads at once is safe;
// searching needs `&mut self`, which statically prevents aliasing.
unsafe impl Sync for MatchData {}

impl Drop for MatchData {
	fn drop(&mut self) {
		// SAFETY: `self.data` was returned by
		// `pcre2_match_data_create_from_pattern_8` and is freed exactly once.
		unsafe { pcre2_match_data_free_8(self.data) }
	}
}

impl MatchData {
	/// Allocates a match-data block sized for `code`.
	fn new(code: &Code) -> Self {
		// SAFETY: `code` is a valid compiled pattern and a null general
		// context asks PCRE2 to use its defaults.
		let data = unsafe { pcre2_match_data_create_from_pattern_8(code.code, ptr::null_mut()) };
		assert!(!data.is_null(), "failed to allocate match data block");
		// SAFETY: `data` is a valid match-data block.
		let ovector_ptr = unsafe { pcre2_get_ovector_pointer_8(data) };
		assert!(!ovector_ptr.is_null(), "got NULL ovector pointer");
		// SAFETY: `data` is a valid match-data block.
		let ovector_count = unsafe { pcre2_get_ovector_count_8(data) };
		Self { data, ovector_ptr, ovector_count, context: None }
	}

	/// Runs a match of `code` on `subject` starting at `start`.
	fn find(
		&mut self,
		code: &Code,
		subject: &[u8],
		start: usize,
		stop: Option<&Stop>,
	) -> Result<Option<Match>, Error> {
		assert!(
			start <= subject.len(),
			"start ({start}) must be <= subject.len() ({})",
			subject.len()
		);

		// PCRE2 dereferences the subject pointer even for a zero-length
		// subject in some versions, so hand it a non-empty, valid pointer.
		static SINGLETON: &[u8] = &[0];
		let subject = if subject.is_empty() {
			&SINGLETON[..0]
		} else {
			subject
		};
		let rc = if let Some(stop) = stop {
			self
				.context
				.get_or_insert_with(MatchContext::new)
				.find(code, self.data, subject, start, stop)
		} else {
			// SAFETY: `code` is valid, the subject is readable, and `self.data`
			// is valid. A null match context uses PCRE2's defaults.
			unsafe {
				pcre2_match_8(
					code.code,
					subject.as_ptr(),
					subject.len(),
					start,
					0,
					self.data,
					ptr::null_mut(),
				)
			}
		};
		if rc == PCRE2_ERROR_NOMATCH {
			return Ok(None);
		}
		if rc <= 0 {
			// The match-data block is created from the pattern, so its
			// offset vector is always big enough (rc == 0).
			assert!(rc != 0, "ovector should never be too small");
			return Err(Error::matching(rc));
		}
		let ov = self.ovector();
		Ok(Some(Match::new(ov[0], ov[1])))
	}

	/// The offset pairs left in the block by the last match.
	const fn ovector(&self) -> &[usize] {
		// SAFETY: pointer and count come from a valid match-data block and
		// stay valid until the block is freed.
		unsafe { slice::from_raw_parts(self.ovector_ptr, self.ovector_count as usize * 2) }
	}

	/// The offset of capture group `i` from the last match, if it matched.
	fn get(&self, i: usize) -> Option<(usize, usize)> {
		let start_index = i.checked_mul(2)?;
		let end_index = start_index.checked_add(1)?;
		let ovec = self.ovector();
		let start = *ovec.get(start_index)?;
		let end = *ovec.get(end_index)?;
		if start == PCRE2_UNSET || end == PCRE2_UNSET {
			return None;
		}
		Some((start, end))
	}
}

/// A pool of match-data blocks shared by the searches of one matcher.
struct MatchDataPool {
	/// The compiled pattern the blocks are sized for.
	code: Arc<Code>,
	/// Idle blocks, returned after each search.
	free: Mutex<Vec<MatchData>>,
}

impl MatchDataPool {
	/// A pool for `code` with no idle blocks.
	fn new(code: Code) -> Self {
		Self { code: Arc::new(code), free: Mutex::new(Vec::new()) }
	}

	/// A fresh-pool clone that shares `self`'s compiled pattern.
	fn shallow_clone(&self) -> Self {
		Self { code: Arc::clone(&self.code), free: Mutex::new(Vec::new()) }
	}

	/// Takes a block, allocating one if the pool is empty.
	fn get(&self) -> MatchData {
		self
			.free
			.lock()
			.pop()
			.unwrap_or_else(|| MatchData::new(&self.code))
	}

	/// Returns a block to the pool.
	fn put(&self, md: MatchData) {
		self.free.lock().push(md);
	}
}

/// A compiled PCRE2 matcher.
///
/// Implements [`grep_matcher::Matcher`]; it is safe to use from several
/// threads at once.
pub struct RegexMatcher {
	/// Capture group name to index.
	capture_names: HashMap<String, usize>,
	/// Capture group count, including the implicit whole-match group.
	capture_count: usize,
	/// Match-data blocks for concurrent searches.
	pool:          MatchDataPool,
	stop:          Option<Arc<Stop>>,
}

impl RegexMatcher {
	/// Gives one search a stop predicate, including while PCRE2 is matching.
	#[must_use]
	pub fn with_stop(&self, stop: impl Fn() -> bool + Send + Sync + 'static) -> Self {
		Self { stop: Some(Arc::new(stop)), ..self.clone() }
	}
}

impl Clone for RegexMatcher {
	fn clone(&self) -> Self {
		Self {
			capture_names: self.capture_names.clone(),
			capture_count: self.capture_count,
			pool:          self.pool.shallow_clone(),
			stop:          self.stop.clone(),
		}
	}
}

impl std::fmt::Debug for RegexMatcher {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("RegexMatcher")
			.field("capture_count", &self.capture_count)
			.finish()
	}
}

impl Matcher for RegexMatcher {
	type Captures = RegexCaptures;
	type Error = Error;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<Match>, Error> {
		let mut md = self.pool.get();
		let result = md.find(&self.pool.code, haystack, at, self.stop.as_deref());
		self.pool.put(md);
		result
	}

	fn new_captures(&self) -> Result<RegexCaptures, Error> {
		Ok(RegexCaptures { data: MatchData::new(&self.pool.code) })
	}

	fn capture_count(&self) -> usize {
		self.capture_count
	}

	fn capture_index(&self, name: &str) -> Option<usize> {
		self.capture_names.get(name).copied()
	}

	fn captures_at(
		&self,
		haystack: &[u8],
		at: usize,
		caps: &mut RegexCaptures,
	) -> Result<bool, Error> {
		Ok(caps
			.data
			.find(&self.pool.code, haystack, at, self.stop.as_deref())?
			.is_some())
	}
}

/// The capture group offsets of a single match.
pub struct RegexCaptures {
	/// Match-data block holding the offsets from the last search.
	data: MatchData,
}

impl Captures for RegexCaptures {
	fn len(&self) -> usize {
		self.data.ovector().len() / 2
	}

	fn get(&self, i: usize) -> Option<Match> {
		self.data.get(i).map(|(start, end)| Match::new(start, end))
	}
}

/// A builder for configuring the compilation of a PCRE2 matcher.
///
/// Mirrors `grep-pcre2`'s `RegexMatcherBuilder` for the options this
/// workspace uses.
#[derive(Clone, Debug, Default)]
pub struct RegexMatcherBuilder {
	/// `PCRE2_CASELESS`.
	caseless:      bool,
	/// Enable case insensitivity when the pattern holds no uppercase
	/// literal.
	case_smart:    bool,
	/// Wrap the pattern in word boundaries.
	word:          bool,
	/// Treat the pattern as a literal string.
	fixed_strings: bool,
	/// Anchor the pattern at line boundaries.
	whole_line:    bool,
	/// `PCRE2_MULTILINE`.
	multi_line:    bool,
	/// `PCRE2_DOTALL`.
	dotall:        bool,
	/// Treat CR, LF, and CRLF as line terminators.
	crlf:          bool,
	/// `PCRE2_UTF`.
	utf:           bool,
	/// `PCRE2_UCP` (implies UTF).
	ucp:           bool,
	/// `PCRE2_EXTRA_ASCII_BSD`.
	ascii_bsd:     bool,
	/// Attempt JIT compilation.
	jit:           bool,
}

impl RegexMatcherBuilder {
	/// A builder with the default configuration.
	pub fn new() -> Self {
		Self::default()
	}

	/// Compiles `pattern`, or reports a compile error.
	pub fn build(&self, pattern: &str) -> Result<RegexMatcher, Error> {
		self.build_many(&[pattern])
	}

	/// Compiles `patterns` as one alternation that matches any of them, or
	/// reports a compile error.
	pub fn build_many<P: AsRef<str>>(&self, patterns: &[P]) -> Result<RegexMatcher, Error> {
		let mut pats = Vec::with_capacity(patterns.len());
		for p in patterns {
			pats.push(if self.fixed_strings {
				format!("(?:{})", escape(p.as_ref()))
			} else {
				format!("(?:{})", p.as_ref())
			});
		}
		let mut singlepat = if patterns.is_empty() {
			// A pattern that can never match anything.
			r"[^\S\s]".to_string()
		} else {
			pats.join("|")
		};
		let caseless = self.caseless || (self.case_smart && !has_uppercase_literal(&singlepat));
		if self.whole_line {
			singlepat = format!(r"(?m:^)(?:{singlepat})(?m:$)");
		} else if self.word {
			singlepat = format!(r"(?<!\w)(?:{singlepat})(?!\w)");
		}

		let mut options = 0u32;
		if caseless {
			options |= PCRE2_CASELESS;
		}
		if self.dotall {
			options |= PCRE2_DOTALL;
		}
		if self.multi_line {
			options |= PCRE2_MULTILINE;
		}
		if self.ucp {
			options |= PCRE2_UCP | PCRE2_UTF | PCRE2_MATCH_INVALID_UTF;
		}
		if self.utf {
			options |= PCRE2_UTF;
		}

		let context = || {
			let mut ctx = CompileContext::new();
			if self.crlf {
				ctx.set_newline(PCRE2_NEWLINE_ANYCRLF)
					.expect("PCRE2_NEWLINE_ANYCRLF is a legal value");
			}
			if self.ascii_bsd && *LINKED_HAS_ASCII_BSD {
				ctx.set_extra_options(PCRE2_EXTRA_ASCII_BSD)
					.expect("PCRE2_EXTRA_ASCII_BSD is a legal value");
			}
			ctx
		};

		let stops = if self.jit {
			Stops::Windows
		} else {
			Stops::Callouts
		};
		let mut code = Code::new(&singlepat, options, context(), stops)?;
		if self.jit {
			// JIT is best-effort: on failure, fall back to non-JIT matching,
			// whose code needs its callouts to stop.
			let jitted = code.jit_compile().is_ok() && code.jit_size()? > 0;
			if code.stops == Stops::Windows && !jitted {
				code = Code::new(&singlepat, options, context(), Stops::Callouts)?;
			} else {
				code.jit = jitted;
			}
		}

		let capture_names = code.capture_names()?;
		let capture_count = code.capture_count()?;
		let mut names = HashMap::new();
		for (i, name) in capture_names.iter().enumerate() {
			if let Some(name) = name {
				names.insert(name.clone(), i);
			}
		}
		Ok(RegexMatcher {
			capture_names: names,
			capture_count,
			pool: MatchDataPool::new(code),
			stop: None,
		})
	}

	/// Enables case-insensitive matching.
	pub const fn caseless(&mut self, yes: bool) -> &mut Self {
		self.caseless = yes;
		self
	}

	/// Enables smart case: case-insensitive matching unless the pattern holds
	/// an uppercase literal.
	pub const fn case_smart(&mut self, yes: bool) -> &mut Self {
		self.case_smart = yes;
		self
	}

	/// Requires matches to fall on word boundaries.
	pub const fn word(&mut self, yes: bool) -> &mut Self {
		self.word = yes;
		self
	}

	/// Treats the pattern as a literal string.
	pub const fn fixed_strings(&mut self, yes: bool) -> &mut Self {
		self.fixed_strings = yes;
		self
	}

	/// Requires the pattern to match an entire line.
	pub const fn whole_line(&mut self, yes: bool) -> &mut Self {
		self.whole_line = yes;
		self
	}

	/// Enables multiline mode (`PCRE2_MULTILINE`).
	pub const fn multi_line(&mut self, yes: bool) -> &mut Self {
		self.multi_line = yes;
		self
	}

	/// Enables dot-all mode (`PCRE2_DOTALL`).
	pub const fn dotall(&mut self, yes: bool) -> &mut Self {
		self.dotall = yes;
		self
	}

	/// Treats CR, LF, and CRLF as line terminators.
	pub const fn crlf(&mut self, yes: bool) -> &mut Self {
		self.crlf = yes;
		self
	}

	/// Enables UTF matching (`PCRE2_UTF`).
	pub const fn utf(&mut self, yes: bool) -> &mut Self {
		self.utf = yes;
		self
	}

	/// Enables Unicode properties (`PCRE2_UCP`; implies UTF).
	pub const fn ucp(&mut self, yes: bool) -> &mut Self {
		self.ucp = yes;
		self
	}

	/// Makes `\d` match an ASCII digit alone, also under Unicode properties
	/// (`PCRE2_EXTRA_ASCII_BSD`). A linked PCRE2 older than 10.43 lacks the
	/// option, so there it is left off and `\d` follows the other options.
	pub const fn ascii_bsd(&mut self, yes: bool) -> &mut Self {
		self.ascii_bsd = yes;
		self
	}

	/// Attempts JIT compilation when the regex is built, silently falling
	/// back to non-JIT matching on failure.
	pub const fn jit_if_available(&mut self, yes: bool) -> &mut Self {
		self.jit = yes;
		self
	}
}

#[cfg(test)]
mod tests {
	use std::{
		cell::Cell,
		sync::atomic::{AtomicBool, AtomicUsize, Ordering},
		time::{Duration, Instant},
	};

	use super::*;

	thread_local! {
		/// The `pcre2_match` calls of this thread's searches with a stop.
		pub(super) static MATCH_CALLS: Cell<usize> = const { Cell::new(0) };
	}

	/// A matcher for `pattern` with JIT on or off, under UTF and UCP as the
	/// native grep builds it, with a stop that never fires.
	fn with_stop(pattern: &str, jit: bool) -> RegexMatcher {
		RegexMatcherBuilder::new()
			.ucp(true)
			.multi_line(true)
			.jit_if_available(jit)
			.build(pattern)
			.unwrap()
			.with_stop(|| false)
	}

	/// Without JIT, a search with a stop runs PCRE2 once over the subject
	/// and stops through callouts. Each call of the interpreter checks the
	/// subject's UTF from the start offset to its end and looks for a first
	/// code unit up to the end, so a call per window of start positions, 128
	/// over 1 MiB, cost the square of the subject.
	#[test]
	fn an_interpreted_search_with_a_stop_runs_pcre2_once() {
		let subject = "x".repeat(1 << 20);
		let matcher = with_stop("needle", false);
		MATCH_CALLS.set(0);
		assert_eq!(matcher.find_at(subject.as_bytes(), 0).unwrap(), None);
		assert_eq!(MATCH_CALLS.get(), 1, "pcre2_match calls over 1 MiB");
	}

	/// The matches of the patterns of the tests above are the same with JIT
	/// and without, with a stop and without, with UTF and UCP and without,
	/// over a subject of several windows with CRLF, `é`, `٣` and invalid
	/// UTF-8.
	#[test]
	fn matches_are_equal_with_and_without_jit_and_a_stop() {
		let unit = "a bird flew ABC foo-42 ab..cd hit\r\n \r\nx éx\r\n٣ 7 ";
		let mut subject = unit.repeat(3 * SEARCH_WINDOW / unit.len() + 1).into_bytes();
		subject.extend_from_slice(b"\xff\xfe zzz hit");
		let patterns = [
			r"b.rd",
			r"zzz",
			r"abc",
			r"(\w+)-(\d+)",
			r"(?<=é)(?<letter>x)(?=\r?$)",
			r"\s(?<=\s\s)[a-z]",
			r"\n(?<=\s\s)[a-z]",
			r"ab.*cd(*SKIP)(*FAIL)|hit",
			r"\Ghit",
			r".",
			r"\d",
		];
		for pattern in patterns {
			let mut matched = false;
			for (crlf, ucp) in [(false, false), (false, true), (true, false), (true, true)] {
				let all = |jit: bool, stop: bool| {
					let matcher = RegexMatcherBuilder::new()
						.ucp(ucp)
						.multi_line(true)
						.crlf(crlf)
						.caseless(pattern == "abc")
						.jit_if_available(jit)
						.build(pattern)
						.unwrap();
					let matcher = if stop {
						matcher.with_stop(|| false)
					} else {
						matcher
					};
					let mut found = Vec::new();
					let mut at = 0;
					while let Some(m) = matcher.find_at(&subject, at).unwrap() {
						found.push((m.start(), m.end()));
						at = m.end().max(m.start() + 1);
						if at > subject.len() {
							break;
						}
					}
					found
				};
				let plain = all(false, false);
				matched |= !plain.is_empty();
				for (jit, stop) in [(false, true), (true, false), (true, true)] {
					assert_eq!(
						all(jit, stop),
						plain,
						"{pattern}: JIT {jit}, stop {stop}, CRLF {crlf}, UCP {ucp}"
					);
				}
			}
			assert!(matched || pattern == r"\Ghit", "{pattern}: no match in any mode");
		}
	}

	/// PCRE2 tries a later start of a pattern whose alternatives all start
	/// with `.*` only after a newline. A window that starts in the middle
	/// of the line is no such start: over one line of `y`, a byte 0xff, `y`
	/// and `x`, `.*x` finds nothing, as one call over the line finds, with
	/// JIT and without, with a stop and without, and also as a pattern too
	/// large for callouts.
	#[test]
	fn a_dot_star_pattern_tries_only_the_line_start() {
		let mut line = "y".repeat(9000).into_bytes();
		line.push(0xff);
		line.extend_from_slice("y".repeat(9000).as_bytes());
		line.push(b'x');
		let large = std::iter::once(".*x".to_owned())
			.chain(words(800).iter().map(|w| format!(".*{w}")))
			.collect::<Vec<_>>();
		for patterns in [vec![".*x".to_owned()], large] {
			for jit in [false, true] {
				let matcher = RegexMatcherBuilder::new()
					.ucp(true)
					.multi_line(true)
					.jit_if_available(jit)
					.build_many(&patterns)
					.unwrap();
				for stop in [false, true] {
					let matcher = if stop {
						matcher.with_stop(|| false)
					} else {
						matcher.clone()
					};
					let found = matcher.find_at(&line, 0).unwrap();
					assert_eq!(found, None, "{} patterns, JIT {jit}, stop {stop}", patterns.len());
				}
			}
		}
	}

	/// Every match from the start of `subject`, each search from the end of
	/// the one before (one past an empty match).
	fn every_match(matcher: &RegexMatcher, subject: &[u8]) -> Vec<(usize, usize)> {
		let mut found = Vec::new();
		let mut at = 0;
		while at <= subject.len() {
			let Some(m) = matcher.find_at(subject, at).unwrap() else {
				break;
			};
			found.push((m.start(), m.end()));
			at = m.end().max(m.start() + 1);
		}
		found
	}

	/// Under CRLF newlines PCRE2 tries a later start after CR LF, not
	/// between them, in a pattern without a literal CR or LF. A search in
	/// windows finds what one call over the subject finds also where a
	/// border falls between CR and LF: no line for `^$` over lines of `y`,
	/// line 2 for `^\R` where line 2 is empty (code that takes no windows),
	/// and for `(?<=\s)` the start after the LF, not the one between CR
	/// and LF.
	#[test]
	fn crlf_line_starts_are_those_one_call_finds() {
		let lines = format!("{}\r\n", "y".repeat(2729)).repeat(4);
		let blank = format!("{}\r\n\r\nzz\r\n", "y".repeat(SEARCH_WINDOW - 2));
		let split = format!("{}\r\nyy", "y".repeat(SEARCH_WINDOW - 1));
		let blank_line = [(SEARCH_WINDOW, SEARCH_WINDOW + 2)];
		let after_lf = [(SEARCH_WINDOW + 1, SEARCH_WINDOW + 1)];
		let rows = [
			("^$", &lines, &[][..]),
			(r"^\R", &blank, &blank_line[..]),
			(r"(?<=\s)", &split, &after_lf[..]),
		];
		for (pattern, subject, want) in rows {
			for jit in [false, true] {
				let matcher = RegexMatcherBuilder::new()
					.ucp(true)
					.multi_line(true)
					.crlf(true)
					.jit_if_available(jit)
					.build(pattern)
					.unwrap();
				let stoppable = matcher.with_stop(|| false);
				assert_eq!(every_match(&matcher, subject.as_bytes()), want, "{pattern}: JIT {jit}");
				let found = every_match(&stoppable, subject.as_bytes());
				assert_eq!(found, want, "{pattern}: JIT {jit}, with a stop");
			}
		}
	}

	/// A border on a byte that starts no valid character moves on. Under
	/// UCP: `(?<=\n)` over `x`, CR, LF on the border and 0x80, where
	/// without JIT one call finds the empty match behind the LF, which the
	/// JIT passes; `(?<!y)(?!y)` over `y` and 0xff 0xff with the border on
	/// the second, a start one call never tries; and `\z` over `y` and a
	/// last 0xff, with the border at the end. Each finds what one call
	/// finds, with JIT, without it, and as a pattern too large for
	/// callouts, which takes windows.
	#[test]
	fn a_border_on_a_byte_that_starts_no_character_moves_on() {
		let y = |count: usize, tail: &[u8]| [&b"y".repeat(count), tail].concat();
		let rows: [(&str, Vec<u8>, Option<Match>); 3] = [
			(
				r"(?<=\n)",
				y(SEARCH_WINDOW - 2, b"x\r\n\x80yy"),
				Some(Match::new(SEARCH_WINDOW + 1, SEARCH_WINDOW + 1)),
			),
			("(?<!y)(?!y)", y(SEARCH_WINDOW - 1, b"\xff\xffyy"), None),
			(r"\z", y(SEARCH_WINDOW - 1, b"\xff"), None),
		];
		let never = words(1500)
			.iter()
			.map(|w| format!("Q{w}"))
			.collect::<Vec<_>>()
			.join("|");
		for (pattern, subject, interpreted) in rows {
			let one = vec![pattern.to_owned()];
			let large = vec![pattern.to_owned(), format!("{pattern}(?:{never})")];
			for (jit, patterns) in [(false, one.clone()), (true, one), (false, large)] {
				let matcher = RegexMatcherBuilder::new()
					.ucp(true)
					.multi_line(true)
					.dotall(true)
					.crlf(true)
					.jit_if_available(jit)
					.build_many(&patterns)
					.unwrap();
				let what = format!("{pattern}: {} patterns, JIT {jit}", patterns.len());
				if patterns.len() == 2 {
					assert_eq!(matcher.pool.code.stops, Stops::Windows, "{what}");
				}
				let want = matcher.find_at(&subject, 0).unwrap();
				if !matcher.pool.code.jit {
					assert_eq!(want, interpreted, "{what}");
				}
				let found = matcher.with_stop(|| false).find_at(&subject, 0).unwrap();
				assert_eq!(found, want, "{what}, with a stop");
			}
		}
	}

	/// `SplitMix64`, for random patterns and subjects from a fixed seed.
	struct Rng(u64);

	impl Rng {
		fn next(&mut self) -> u64 {
			self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
			let mut z = self.0;
			z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
			z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
			z ^ (z >> 31)
		}

		/// A number below `n`.
		fn below(&mut self, n: usize) -> usize {
			usize::try_from(self.next() % u64::try_from(n).unwrap()).unwrap()
		}

		/// Whether an event of one in `every` happens; never for `usize::MAX`.
		fn one_in(&mut self, every: usize) -> bool {
			every != usize::MAX && self.below(every) == 0
		}
	}

	/// A pattern of a small grammar: a first item, which decides how PCRE2
	/// tries starts, then up to three more, sometimes twice as two
	/// alternatives with the same first item. Later items repeat a bounded
	/// number of times, so no case backtracks for long.
	fn random_pattern(rng: &mut Rng) -> String {
		const FIRST: &[&str] = &[
			".*", ".*", "^.*", "^.*", "(?s).*", "(?s).*", "(?m)^", r"\A", "a?", "(?i)b", "(?i)é",
			"(?<=y)", "(?<!a)", r"(?<=\n)", r"(?<=\n)", r"(?<=\n)", r"(?<!\r)", r"\K", r"\R", r"\X",
			"x", "é", "[xy]", "",
		];
		const NEXT: &str = r"x x y a é ٣ . .{0,9} (?s).{0,9} \s \w \d \R \X \K \r \n (?<=y)
			(?<=é) (?<=\n) (?<!\r) a? (?i)b $ (?m)$ [^x] \G (*COMMIT)";
		let next = NEXT.split_whitespace().collect::<Vec<_>>();
		let first = FIRST[rng.below(FIRST.len())];
		let branch = |rng: &mut Rng| {
			let mut branch = first.to_owned();
			for _ in 0..rng.below(4) {
				branch.push_str(next[rng.below(next.len())]);
			}
			branch
		};
		let one = branch(rng);
		if rng.one_in(4) {
			format!("{one}|{}", branch(rng))
		} else {
			one
		}
	}

	/// A subject of more than two windows: lines long or short or none,
	/// `x` often or rarely from a random point on, invalid UTF-8, CR, LF,
	/// CRLF and multibyte characters, sometimes ending in one of them.
	/// Across each border of a window from 0 lies one of these, or CR LF
	/// with continuation bytes right behind, with the border on a chosen
	/// byte of it: the LF, a continuation byte, an invalid byte, or the CR.
	fn random_subject(rng: &mut Rng) -> Vec<u8> {
		const NEWLINES: &[&[u8]] = &[b"\n", b"\r\n", b"\r"];
		const INVALID: &[&[u8]] = &[b"\xff", b"\x80", b"\xe9y"];
		const WIDE: &[&str] = &["é", "É", "٣", "e\u{301}"];
		const FILL: &[&[u8]] = &[b"y", b"y", b"y", b"a", b"b", b"B", b" "];
		// Each with the index of its byte on the border.
		const BORDER: &[(&[u8], usize)] = &[
			(b"\r\n", 0),
			(b"\r\n", 1),
			(b"\n", 0),
			(b"\xff", 0),
			(b"x", 0),
			("é".as_bytes(), 1),
			("٣".as_bytes(), 1),
			(b"x\r\n\x80", 2),
			(b"x\r\n\x80", 3),
			(b"\r\n\x80\x80", 1),
			(b"\r\n\x80\x80", 2),
			("\r\né".as_bytes(), 1),
			("\r\né".as_bytes(), 3),
			(b"\r\r\n", 2),
			(b"\r\n\r\n", 3),
			(b"\xff\xff", 1),
			(b"\xe9y", 0),
		];
		const END: &[&[u8]] = &[b"", b"", b"\r", b"\n", b"\r\n", b"\xff", b"\xe9", b"x\r\n\x80"];
		let len = 2 * SEARCH_WINDOW + 4_000;
		let x_every = [6, 300, 6_000][rng.below(3)];
		let x_from = rng.below(len);
		let newline_every = [40, 1_500, usize::MAX, usize::MAX][rng.below(4)];
		let invalid_every = [60, 1_000, usize::MAX][rng.below(3)];
		let mut subject = Vec::new();
		while subject.len() < len {
			let token: &[u8] = if subject.len() >= x_from && rng.one_in(x_every) {
				b"x"
			} else if rng.one_in(newline_every) {
				NEWLINES[rng.below(NEWLINES.len())]
			} else if rng.one_in(invalid_every) {
				INVALID[rng.below(INVALID.len())]
			} else if rng.one_in(16) {
				WIDE[rng.below(WIDE.len())].as_bytes()
			} else {
				FILL[rng.below(FILL.len())]
			};
			subject.extend_from_slice(token);
		}
		for border in [SEARCH_WINDOW, 2 * SEARCH_WINDOW] {
			let (token, on) = BORDER[rng.below(BORDER.len())];
			let at = border - on;
			subject.splice(at..at + token.len(), token.iter().copied());
		}
		subject.extend_from_slice(END[rng.below(END.len())]);
		subject
	}

	/// Starts from which the first border falls on each kind of byte that
	/// `subject` holds from one window on, at a random one of that kind:
	/// the first byte of a character, a continuation byte, an invalid
	/// lead byte, CR, LF, the last byte, and the end.
	fn border_starts(rng: &mut Rng, subject: &[u8]) -> Vec<usize> {
		let kind = |at: usize| match subject.get(at) {
			None => 6,
			Some(_) if at + 1 == subject.len() => 5,
			Some(b'\r') => 3,
			Some(b'\n') => 4,
			Some(byte) if byte & 0xc0 == 0x80 => 1,
			Some(_) if starts_char(&subject[at..]) => 0,
			Some(_) => 2,
		};
		let mut spots: [Vec<usize>; 7] = Default::default();
		for at in SEARCH_WINDOW..=subject.len() {
			spots[kind(at)].push(at);
		}
		spots
			.iter()
			.filter(|spots| !spots.is_empty())
			.map(|spots| spots[rng.below(spots.len())] - SEARCH_WINDOW)
			.collect()
	}

	/// A search in windows finds what one call over the whole subject finds:
	/// random patterns of [`random_pattern`] over random subjects of
	/// [`random_subject`], from the start and from [`border_starts`], with
	/// UCP and without, with JIT, without it, and as a pattern too large
	/// for callouts, whose second alternative never matches, each against
	/// the same code with no stop. The seed is fixed. A search whose one
	/// call fails (a match limit) is not compared.
	#[test]
	fn windows_find_what_one_call_finds() {
		let never = words(1500)
			.iter()
			.map(|w| format!("Q{w}"))
			.collect::<Vec<_>>()
			.join("|");
		let mut rng = Rng(0x5eed);
		let (mut compared, mut failed) = (0, 0);
		for case in 0..500 {
			let pattern = random_pattern(&mut rng);
			let subject = random_subject(&mut rng);
			let (crlf, multi_line, dotall) = (rng.one_in(2), rng.one_in(2), rng.one_in(4));
			let mut starts = border_starts(&mut rng, &subject);
			starts.push(0);
			let large = vec![pattern.clone(), format!("(?:{pattern})(?:{never})")];
			let arms = [(false, vec![pattern.clone()]), (true, vec![pattern.clone()]), (false, large)];
			for ((jit, patterns), ucp) in arms.iter().flat_map(|arm| [(arm, true), (arm, false)]) {
				let matcher = RegexMatcherBuilder::new()
					.ucp(ucp)
					.crlf(crlf)
					.multi_line(multi_line)
					.dotall(dotall)
					.jit_if_available(*jit)
					.build_many(patterns)
					.unwrap();
				// The large pattern is too large for callouts.
				if patterns.len() == 2 {
					assert_ne!(matcher.pool.code.stops, Stops::Callouts, "case {case}: {pattern:?}");
				}
				let stoppable = matcher.with_stop(|| false);
				for &at in &starts {
					let find = |matcher: &RegexMatcher| {
						let found = matcher.find_at(&subject, at);
						found
							.map(|m| m.map(|m| (m.start(), m.end())))
							.map_err(|e| e.code)
					};
					let one = find(&matcher);
					if one.is_err() {
						failed += 1;
						continue;
					}
					compared += 1;
					assert_eq!(
						find(&stoppable),
						one,
						"case {case}: {pattern:?}, {} alternatives, from {at}, JIT {jit}, UCP {ucp}, \
						 CRLF {crlf}, multiline {multi_line}, dotall {dotall}",
						patterns.len()
					);
				}
			}
		}
		eprintln!("compared {compared} searches; {failed} failed over the whole subject");
		assert!(compared > 10 * failed, "compared {compared}, failed {failed}");
	}

	/// Without JIT, a stop ends a search through its callouts: every start
	/// of `[a-z]{64}[0-9]` over 16 MiB of `a` reads 64 bytes, seconds in
	/// all, and the search ends soon after a stop 200 ms in.
	#[test]
	fn a_stop_ends_an_interpreted_search() {
		let subject = "a".repeat(16 << 20);
		let flag = Arc::new(AtomicBool::new(false));
		let seen = Arc::clone(&flag);
		let matcher = RegexMatcherBuilder::new()
			.ucp(true)
			.jit_if_available(false)
			.build(r"[a-z]{64}[0-9]")
			.unwrap()
			.with_stop(move || seen.load(Ordering::Relaxed));
		let stopper = std::thread::spawn(move || {
			std::thread::sleep(Duration::from_millis(200));
			let at = Instant::now();
			flag.store(true, Ordering::Relaxed);
			at
		});
		let result = matcher.find_at(subject.as_bytes(), 0);
		let ended = Instant::now();
		let stopped = stopper.join().unwrap();
		assert!(ended > stopped, "the search ended before the stop: {result:?}");
		assert!(result.is_err(), "a stop ends a search with an error: {result:?}");
		let after = ended - stopped;
		eprintln!("from the stop to the end of the search: {after:?}");
		assert!(after < Duration::from_secs(1), "the search ended {after:?} after the stop");
	}

	/// `count` distinct words of 8 letters.
	fn words(count: usize) -> Vec<String> {
		(0..count)
			.map(|i| {
				(0..8u32)
					.map(|d| char::from(b'a' + u8::try_from(i / 26usize.pow(d) % 26).unwrap()))
					.collect()
			})
			.collect()
	}

	/// Each callout adds code units to every item: 800 words of 8 letters
	/// are too large for code with callouts, not for code without them.
	/// That code runs in windows of a 64th of the subject.
	#[test]
	fn a_pattern_too_large_for_callouts_matches_and_stops_without_jit() {
		let words = words(800);
		let matcher = RegexMatcherBuilder::new()
			.jit_if_available(false)
			.build_many(&words)
			.expect("compiles");
		let mut subject = "x ".repeat(1 << 16);
		subject.push_str(&words[400]);
		let want = Some(Match::new(1 << 17, (1 << 17) + 8));
		assert_eq!(matcher.find_at(subject.as_bytes(), 0).unwrap(), want, "without a stop");
		let stoppable = matcher.with_stop(|| false);
		assert_eq!(stoppable.find_at(subject.as_bytes(), 0).unwrap(), want, "with a stop");
		let digits = "0".repeat(4 << 20);
		MATCH_CALLS.set(0);
		assert_eq!(stoppable.find_at(digits.as_bytes(), 0).unwrap(), None, "over 4 MiB");
		// 64 windows of 64 KiB, then the start at the end.
		assert_eq!(MATCH_CALLS.get(), 65, "pcre2_match calls over 4 MiB");

		// The stop is asked before the first window and after each one:
		// answered yes at its third question, it ends the search after two.
		let asked = Arc::new(AtomicUsize::new(0));
		let seen = Arc::clone(&asked);
		let matcher = matcher.with_stop(move || seen.fetch_add(1, Ordering::Relaxed) >= 2);
		MATCH_CALLS.set(0);
		let result = matcher.find_at(digits.as_bytes(), 0);
		assert!(result.is_err(), "a stop ends a search with an error: {result:?}");
		let (asked, calls) = (asked.load(Ordering::Relaxed), MATCH_CALLS.get());
		assert_eq!((asked, calls), (3, 2), "questions to the stop and pcre2_match calls");
	}

	/// `\G` allows no windows: too large for callouts, it is stopped only
	/// between searches. The patterns are those of `-f` with a file of 800
	/// lines `\G` and a word.
	#[test]
	fn a_backslash_g_pattern_too_large_for_callouts_compiles_without_jit() {
		let words = words(800);
		let patterns: Vec<String> = words.iter().map(|w| format!(r"\G{w}")).collect();
		let matcher = RegexMatcherBuilder::new()
			.jit_if_available(false)
			.build_many(&patterns)
			.expect("compiles");
		let subject = format!("{} {}", words[400], words[1]);
		let want = Some(Match::new(0, 8));
		assert_eq!(matcher.find_at(subject.as_bytes(), 0).unwrap(), want, "without a stop");
		let stoppable = matcher.with_stop(|| false);
		assert_eq!(stoppable.find_at(subject.as_bytes(), 0).unwrap(), want, "with a stop");
		assert_eq!(stoppable.find_at(subject.as_bytes(), 1).unwrap(), None, "from offset 1");
	}

	#[test]
	fn a_pattern_too_large_also_without_callouts_is_an_error() {
		for jit in [false, true] {
			let error = RegexMatcherBuilder::new()
				.jit_if_available(jit)
				.build_many(&words(10_000))
				.expect_err("10,000 words are too large");
			assert_eq!((error.code, jit), (120, jit), "{error}");
			assert!(error.to_string().contains("too large"), "{error}");
		}
	}

	#[test]
	fn matches_offsets() {
		let matcher = RegexMatcherBuilder::new().build(r"b.rd").unwrap();
		let found = matcher.find_at(b"a bird flew", 0).unwrap().unwrap();
		assert_eq!((found.start(), found.end()), (2, 6));
	}

	#[test]
	fn no_match() {
		let matcher = RegexMatcherBuilder::new().build(r"zzz").unwrap();
		assert!(matcher.find_at(b"a bird flew", 0).unwrap().is_none());
	}

	#[test]
	fn case_insensitive() {
		let matcher = RegexMatcherBuilder::new()
			.caseless(true)
			.build(r"abc")
			.unwrap();
		assert!(matcher.is_match(b"ABC").unwrap());
	}

	#[test]
	fn capture_group() {
		let matcher = RegexMatcherBuilder::new().build(r"(\w+)-(\d+)").unwrap();
		let mut caps = matcher.new_captures().unwrap();
		assert!(matcher.captures_at(b"foo-42", 0, &mut caps).unwrap());
		assert_eq!(caps.len(), 3);
		let whole = caps.get(0).unwrap();
		assert_eq!((whole.start(), whole.end()), (0, 6));
		let word = caps.get(1).unwrap();
		assert_eq!((word.start(), word.end()), (0, 3));
		let digits = caps.get(2).unwrap();
		assert_eq!((digits.start(), digits.end()), (4, 6));
	}

	#[test]
	fn window_preserves_utf8_and_full_subject_context() {
		let subject = format!("{}éx\r\n", ".".repeat(SEARCH_WINDOW - 1));
		for jit in [false, true] {
			let matcher = RegexMatcherBuilder::new()
				.ucp(true)
				.multi_line(true)
				.jit_if_available(jit)
				.build(r"(?<=é)(?<letter>x)(?=\r?$)")
				.unwrap()
				.with_stop(|| false);
			let mut captures = matcher.new_captures().unwrap();
			assert!(
				matcher
					.captures_at(subject.as_bytes(), 0, &mut captures)
					.unwrap()
			);
			assert_eq!(captures.get(1), Some(Match::new(SEARCH_WINDOW + 1, SEARCH_WINDOW + 2)));
		}
	}

	#[test]
	fn window_preserves_crlf_start_positions() {
		let subject = format!("{}\r\nx", ".".repeat(SEARCH_WINDOW - 1));
		let mut builder = RegexMatcherBuilder::new();
		builder.crlf(true).ucp(true);
		for (pattern, expected) in [
			(r"\s(?<=\s\s)[a-z]", None),
			(r"\n(?<=\s\s)[a-z]", Some(Match::new(SEARCH_WINDOW, SEARCH_WINDOW + 2))),
		] {
			let matcher = builder.build(pattern).unwrap();
			assert_eq!(matcher.find_at(subject.as_bytes(), 0).unwrap(), expected);
			assert_eq!(
				matcher
					.with_stop(|| false)
					.find_at(subject.as_bytes(), 0)
					.unwrap(),
				expected,
			);
		}
	}

	#[test]
	fn callouts_keep_start_sensitive_regex_semantics() {
		let subject = format!("ab{}hitcdhit", ".".repeat(SEARCH_WINDOW));
		let skip = RegexMatcherBuilder::new()
			.build(r"ab.*cd(*SKIP)(*FAIL)|hit")
			.unwrap()
			.with_stop(|| false);
		assert_eq!(
			skip.find_at(subject.as_bytes(), 0).unwrap(),
			Some(Match::new(subject.len() - 3, subject.len())),
		);
		let anchored = RegexMatcherBuilder::new()
			.build(r"\Ghit")
			.unwrap()
			.with_stop(|| false);
		assert_eq!(anchored.find_at(subject.as_bytes(), 0).unwrap(), None);
	}

	#[test]
	fn invalid_utf8_haystack_does_not_error() {
		let matcher = RegexMatcherBuilder::new()
			.utf(true)
			.ucp(true)
			.build(r".")
			.unwrap();
		let result = matcher.find_at(b"\xff\xfe", 0);
		assert!(result.is_ok(), "invalid UTF-8 should not error: {result:?}");
	}

	/// Under UCP, `ascii_bsd` makes `٣` (an Arabic-Indic digit) no `\d` where
	/// the linked PCRE2 has the option. An older library leaves the option off,
	/// so there `\d` matches `٣`, as without the setter.
	#[test]
	fn ascii_bsd_keeps_d_ascii_under_ucp() {
		let mut builder = RegexMatcherBuilder::new();
		builder.utf(true).ucp(true);
		let unicode = builder.build(r"\d").unwrap();
		assert!(unicode.is_match("\u{663}".as_bytes()).unwrap());
		let ascii = builder.ascii_bsd(true).build(r"\d").unwrap();
		assert_eq!(
			ascii.is_match("\u{663}".as_bytes()).unwrap(),
			!*LINKED_HAS_ASCII_BSD,
			"LINKED_HAS_ASCII_BSD is {}",
			*LINKED_HAS_ASCII_BSD
		);
		assert!(ascii.is_match(b"7").unwrap());
	}

	/// Failure mode: a linked PCRE2 older than 10.43 got the extra option, and
	/// then every `ascii_bsd` pattern failed to compile.
	#[test]
	fn ascii_bsd_needs_pcre2_10_43() {
		for (version, has) in [
			("10.42 2022-12-11", false),
			("10.43 2024-02-16", true),
			("11.0 2030-01-01", true),
			("unknown", false),
		] {
			assert_eq!(has_ascii_bsd(version), has, "{version}");
		}
	}
}
