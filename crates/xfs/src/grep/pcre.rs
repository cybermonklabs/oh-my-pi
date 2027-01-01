//! A PCRE2-backed [`Matcher`] for the subset of `grep-pcre2` that
//! `omp-xfs` and `omp-builtins` use.
//!
//! Ported from `grep-pcre2` 0.1.10 and `pcre2` 0.2.11, both dual-licensed
//! `Unlicense OR MIT`; this port is distributed under the Unlicense. It
//! talks to the 8-bit `pcre2-sys` FFI directly instead of depending on
//! those crates, and keeps the same builder method names, matching
//! semantics (UTF, UCP, JIT), and error message text.
//!
//! With UTF, PCRE2 gets only subjects it can trust. A subject that is valid
//! UTF-8 is searched by the pattern compiled without
//! `PCRE2_MATCH_INVALID_UTF`, JIT-compiled when asked, with
//! `PCRE2_NO_UTF_CHECK`. Any other subject is searched by the pattern
//! compiled with `PCRE2_MATCH_INVALID_UTF` and never JIT-compiled, built on
//! first use: PCRE2's JIT code for invalid UTF is where its memory faults
//! are. Validity is checked once per buffer that a search records (see
//! [`grep_searcher::region`]), else once per subject.
//!
//! The matcher is `Send + Sync` and takes `&self` for every search: PCRE2
//! needs a mutable match-data block per search, so one is taken from a
//! small pool and returned when the search finishes.

use std::{
	cell::Cell,
	collections::HashMap,
	ffi::{CStr, c_void},
	ptr, slice,
	sync::{Arc, LazyLock, OnceLock},
};

use grep_matcher::{Captures, Match, Matcher};
use parking_lot::Mutex;
use pcre2_sys::{
	PCRE2_CASELESS, PCRE2_CONFIG_VERSION, PCRE2_DOTALL, PCRE2_ERROR_NOMATCH, PCRE2_EXTRA_ASCII_BSD,
	PCRE2_INFO_CAPTURECOUNT, PCRE2_INFO_NAMECOUNT, PCRE2_INFO_NAMEENTRYSIZE, PCRE2_INFO_NAMETABLE,
	PCRE2_JIT_COMPLETE, PCRE2_MATCH_INVALID_UTF, PCRE2_MULTILINE, PCRE2_NEWLINE_ANYCRLF,
	PCRE2_NO_UTF_CHECK, PCRE2_UCP, PCRE2_UNSET, PCRE2_UTF, pcre2_code_8, pcre2_code_free_8,
	pcre2_compile_8, pcre2_compile_context_8, pcre2_compile_context_create_8,
	pcre2_compile_context_free_8, pcre2_config_8, pcre2_get_error_message_8,
	pcre2_get_ovector_count_8, pcre2_get_ovector_pointer_8, pcre2_jit_compile_8, pcre2_match_8,
	pcre2_match_data_8, pcre2_match_data_create_from_pattern_8, pcre2_match_data_free_8,
	pcre2_pattern_info_8, pcre2_set_compile_extra_options_8, pcre2_set_newline_8,
};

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
		// SAFETY: `buf` is a valid, writable buffer of the given length.
		let rc = unsafe { pcre2_get_error_message_8(self.code, buf.as_mut_ptr(), buf.len()) };
		// PCRE2 10.46's interpreter can return an internal code that has no
		// message (-999 for some `(*ACCEPT)` in a called group).
		let Ok(len) = usize::try_from(rc) else {
			return format!("unknown error code {}", self.code);
		};
		String::from_utf8_lossy(&buf[..len]).into_owned()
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

/// A compiled PCRE2 code object.
struct Code {
	/// The raw compiled pattern.
	code: *mut pcre2_code_8,
	/// The context that compiled it, kept alive so any tables it owns stay
	/// valid for the lifetime of `code`.
	_ctx: CompileContext,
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
	/// error.
	fn new(pattern: &str, options: u32, ctx: CompileContext) -> Result<Self, Error> {
		let (mut error_code, mut error_offset) = (0, 0);
		// SAFETY: `pattern` is a valid UTF-8 string, `ctx` is a valid compile
		// context, and both out-pointers point to live locals.
		let code = unsafe {
			pcre2_compile_8(
				pattern.as_ptr(),
				pattern.len(),
				options,
				&mut error_code,
				&mut error_offset,
				ctx.as_mut_ptr(),
			)
		};
		if code.is_null() {
			Err(Error::compile(error_code, error_offset))
		} else {
			Ok(Self { code, _ctx: ctx })
		}
	}

	/// JIT-compiles the pattern, or reports a JIT error.
	fn jit_compile(&mut self) -> Result<(), Error> {
		// SAFETY: `self.code` is a valid compiled pattern.
		let rc = unsafe { pcre2_jit_compile_8(self.code, PCRE2_JIT_COMPLETE) };
		if rc == 0 { Ok(()) } else { Err(Error::jit(rc)) }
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

/// A PCRE2 match-data block: the scratch space one search needs.
struct MatchData {
	/// The raw match-data block.
	data:          *mut pcre2_match_data_8,
	/// PCRE2's offset vector for `data`.
	ovector_ptr:   *const usize,
	/// The number of offset pairs in `ovector_ptr`.
	ovector_count: u32,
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
		Self { data, ovector_ptr, ovector_count }
	}

	/// Runs a match of `code` on `subject` starting at `start`, with the
	/// match options `options`.
	///
	/// With `PCRE2_NO_UTF_CHECK` in `options`, `code` must be a UTF code,
	/// `subject` valid UTF-8 and `start` a character boundary in it: PCRE2
	/// then trusts the bytes.
	fn find(
		&mut self,
		code: &Code,
		subject: &[u8],
		start: usize,
		options: u32,
	) -> Result<Option<Match>, Error> {
		assert!(
			start <= subject.len(),
			"start ({start}) must be <= subject.len() ({})",
			subject.len()
		);

		// PCRE2 dereferences the subject pointer even for a zero-length
		// subject in some versions, so hand it a non-empty, valid pointer.
		static SINGLETON: &[u8] = &[0];
		let len = subject.len();
		let ptr = if subject.is_empty() {
			SINGLETON.as_ptr()
		} else {
			subject.as_ptr()
		};

		// SAFETY: `code` is valid, `ptr`/`len` describe a readable buffer,
		// `self.data` is valid, and a null match context asks PCRE2 to use
		// its defaults. The caller keeps the promise `PCRE2_NO_UTF_CHECK`
		// makes (see above).
		let rc =
			unsafe { pcre2_match_8(code.code, ptr, len, start, options, self.data, ptr::null_mut()) };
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

thread_local! {
	/// The recording number (see [`grep_searcher::region`]) of the buffer
	/// last checked on this thread, and the length of its longest prefix that
	/// is valid UTF-8.
	static REGION_VALID_UP_TO: Cell<Option<(u64, usize)>> = const { Cell::new(None) };
}

/// The length of the longest prefix of `bytes` that is valid UTF-8.
fn valid_up_to(bytes: &[u8]) -> usize {
	// Most text is valid: the plain check is faster (22 against 29 ms per
	// 100 MB in 64 KiB buffers), and only a failure needs the position.
	if simdutf8::basic::from_utf8(bytes).is_ok() {
		return bytes.len();
	}
	match simdutf8::compat::from_utf8(bytes) {
		Ok(_) => bytes.len(),
		Err(err) => err.valid_up_to(),
	}
}

/// Whether byte `i` of `bytes` is no UTF-8 continuation byte (or `i` is the
/// end).
fn is_char_start(bytes: &[u8], i: usize) -> bool {
	bytes.get(i).is_none_or(|&b| (b as i8) >= -0x40)
}

/// Whether `haystack` is valid UTF-8.
///
/// When `haystack` lies in the buffer a search recorded, the buffer is
/// checked once, on its first slice, and a slice is valid when it lies in
/// the buffer's valid prefix and starts and ends on character boundaries.
/// Otherwise `haystack` itself is checked.
fn is_valid_utf8(haystack: &[u8]) -> bool {
	if haystack.is_empty() {
		return true;
	}
	grep_searcher::region::with_recorded(|recorded| {
		let Some((buf, id)) = recorded else {
			return simdutf8::basic::from_utf8(haystack).is_ok();
		};
		let (base, at) = (buf.as_ptr() as usize, haystack.as_ptr() as usize);
		if at < base || at + haystack.len() > base + buf.len() {
			return simdutf8::basic::from_utf8(haystack).is_ok();
		}
		let start = at - base;
		let end = start + haystack.len();
		let up_to = REGION_VALID_UP_TO.with(|cache| match cache.get() {
			Some((cached, up_to)) if cached == id => up_to,
			_ => {
				let up_to = valid_up_to(buf);
				cache.set(Some((id, up_to)));
				up_to
			},
		});
		end <= up_to && is_char_start(buf, start) && (end == up_to || is_char_start(buf, end))
	})
}

/// Builds the compile context the builder's options ask for.
fn compile_context(crlf: bool, ascii_bsd: bool) -> CompileContext {
	let mut ctx = CompileContext::new();
	if crlf {
		ctx.set_newline(PCRE2_NEWLINE_ANYCRLF)
			.expect("PCRE2_NEWLINE_ANYCRLF is a legal value");
	}
	if ascii_bsd && *LINKED_HAS_ASCII_BSD {
		ctx.set_extra_options(PCRE2_EXTRA_ASCII_BSD)
			.expect("PCRE2_EXTRA_ASCII_BSD is a legal value");
	}
	ctx
}

/// The pattern compiled with `PCRE2_MATCH_INVALID_UTF`, for subjects that
/// are not valid UTF-8. It is compiled on first use and never JIT-compiled.
struct InvalidUtf {
	/// The pattern as the valid-text code was compiled from it.
	pattern:   String,
	/// The valid-text code's options plus `PCRE2_MATCH_INVALID_UTF`.
	options:   u32,
	/// The builder's `crlf`.
	crlf:      bool,
	/// The builder's `ascii_bsd`.
	ascii_bsd: bool,
	/// The code, once compiled.
	code:      OnceLock<Result<Code, Error>>,
}

impl InvalidUtf {
	/// The code, compiled on the first call.
	fn code(&self) -> Result<&Code, Error> {
		self
			.code
			.get_or_init(|| {
				Code::new(&self.pattern, self.options, compile_context(self.crlf, self.ascii_bsd))
			})
			.as_ref()
			.map_err(Clone::clone)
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
	/// Match-data blocks for concurrent searches, sized for the main code,
	/// which has the same groups as `invalid`'s.
	pool:          MatchDataPool,
	/// With UCP, the code for subjects that are not valid UTF-8; the main
	/// code then lacks `PCRE2_MATCH_INVALID_UTF`.
	invalid:       Option<Arc<InvalidUtf>>,
}

impl Clone for RegexMatcher {
	fn clone(&self) -> Self {
		Self {
			capture_names: self.capture_names.clone(),
			capture_count: self.capture_count,
			pool:          self.pool.shallow_clone(),
			invalid:       self.invalid.clone(),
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

impl RegexMatcher {
	/// Searches `haystack` from `at` into `md` with the code its bytes allow
	/// (see the module documentation).
	fn search(
		&self,
		md: &mut MatchData,
		haystack: &[u8],
		at: usize,
	) -> Result<Option<Match>, Error> {
		let Some(invalid) = &self.invalid else {
			return md.find(&self.pool.code, haystack, at, 0);
		};
		// A start offset inside a character starts at the next one.
		// `PCRE2_NO_UTF_CHECK` needs a character boundary; with
		// `PCRE2_MATCH_INVALID_UTF`, PCRE2 would read back into the character
		// and give another answer than on the same text made valid.
		let mut at = at;
		while !is_char_start(haystack, at) {
			at += 1;
		}
		if is_valid_utf8(haystack) {
			md.find(&self.pool.code, haystack, at, PCRE2_NO_UTF_CHECK)
		} else {
			md.find(invalid.code()?, haystack, at, 0)
		}
	}
}

impl Matcher for RegexMatcher {
	type Captures = RegexCaptures;
	type Error = Error;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<Match>, Error> {
		let mut md = self.pool.get();
		let result = self.search(&mut md, haystack, at);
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
		Ok(self.search(&mut caps.data, haystack, at)?.is_some())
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
			// `PCRE2_MATCH_INVALID_UTF` goes on the second code only (see
			// the module documentation).
			options |= PCRE2_UCP | PCRE2_UTF;
		}
		if self.utf {
			options |= PCRE2_UTF;
		}

		let mut code = Code::new(&singlepat, options, compile_context(self.crlf, self.ascii_bsd))?;
		if self.jit {
			// JIT is best-effort: on failure, fall back to non-JIT matching.
			let _ = code.jit_compile();
		}

		let capture_names = code.capture_names()?;
		let capture_count = code.capture_count()?;
		let mut names = HashMap::new();
		for (i, name) in capture_names.iter().enumerate() {
			if let Some(name) = name {
				names.insert(name.clone(), i);
			}
		}
		let invalid = self.ucp.then(|| {
			Arc::new(InvalidUtf {
				pattern:   singlepat,
				options:   options | PCRE2_MATCH_INVALID_UTF,
				crlf:      self.crlf,
				ascii_bsd: self.ascii_bsd,
				code:      OnceLock::new(),
			})
		});
		Ok(RegexMatcher {
			capture_names: names,
			capture_count,
			pool: MatchDataPool::new(code),
			invalid,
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
	use super::*;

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
	fn invalid_utf8_haystack_does_not_error() {
		let matcher = RegexMatcherBuilder::new()
			.utf(true)
			.ucp(true)
			.build(r".")
			.unwrap();
		let result = matcher.find_at(b"\xff\xfe", 0);
		assert!(result.is_ok(), "invalid UTF-8 should not error: {result:?}");
	}

	/// A UCP matcher, JIT-compiled when `jit`.
	fn ucp(pattern: &str, jit: bool) -> RegexMatcher {
		RegexMatcherBuilder::new()
			.utf(true)
			.ucp(true)
			.jit_if_available(jit)
			.build(pattern)
			.unwrap()
	}

	/// The span `matcher` finds in `haystack` from `at`.
	fn span(matcher: &RegexMatcher, haystack: &[u8], at: usize) -> Option<(usize, usize)> {
		matcher
			.find_at(haystack, at)
			.unwrap()
			.map(|found| (found.start(), found.end()))
	}

	/// `pcre2_pattern_info` item `what` of `code`, for items that are a
	/// `u32` or a `usize`.
	fn info(code: &Code, what: u32) -> usize {
		let mut value = 0usize;
		// SAFETY: `code` is valid and `value` is wide enough for the item.
		let rc = unsafe { pcre2_pattern_info_8(code.code, what, (&raw mut value).cast::<c_void>()) };
		assert_eq!(rc, 0, "pattern info {what}");
		value
	}

	/// Failure mode: every subject went to a code with
	/// `PCRE2_MATCH_INVALID_UTF`, and that code's JIT reads outside the
	/// subject. A valid subject now uses a code without the option
	/// (JIT-compiled when asked); other subjects use a second code with it,
	/// built when the first such subject comes and never JIT-compiled.
	#[test]
	fn invalid_utf8_goes_to_a_second_code_built_on_first_use() {
		use pcre2_sys::{PCRE2_CONFIG_JIT, PCRE2_INFO_ARGOPTIONS, PCRE2_INFO_JITSIZE};
		let mut jit_supported = 0u32;
		// SAFETY: the item is a `u32`, written to a live local.
		unsafe { pcre2_config_8(PCRE2_CONFIG_JIT, (&raw mut jit_supported).cast::<c_void>()) };
		for jit in [false, true] {
			let matcher = ucp(r"\w+", jit);
			let main = &matcher.pool.code;
			let invalid = matcher.invalid.as_ref().expect("UCP has a second code");
			assert_eq!(info(main, PCRE2_INFO_ARGOPTIONS) as u32 & PCRE2_MATCH_INVALID_UTF, 0);
			assert_eq!(info(main, PCRE2_INFO_JITSIZE) > 0, jit && jit_supported == 1, "jit {jit}");
			assert_eq!(span(&matcher, "héllo wörld".as_bytes(), 0), Some((0, 6)));
			assert!(invalid.code.get().is_none(), "valid text built the second code");
			assert_eq!(span(&matcher, b"h\xffllo", 0), Some((0, 1)));
			assert_eq!(span(&matcher, b"h\xffllo", 1), Some((2, 5)));
			let second = invalid.code().expect("second code compiled");
			assert_ne!(info(second, PCRE2_INFO_ARGOPTIONS) as u32 & PCRE2_MATCH_INVALID_UTF, 0);
			assert_eq!(info(second, PCRE2_INFO_JITSIZE), 0, "the second code has no JIT code");
		}
		assert!(
			RegexMatcherBuilder::new()
				.build("a")
				.unwrap()
				.invalid
				.is_none()
		);
	}

	/// Failure mode: with `PCRE2_NO_UTF_CHECK`, PCRE2 takes a start offset
	/// inside a character as the start of one. Such an offset moves on to
	/// the next character. Look-behind still sees the subject before the
	/// start. Text that is not valid UTF-8 moves the offset too, so it gives
	/// what the same text made valid gives: with `PCRE2_MATCH_INVALID_UTF`,
	/// PCRE2 10.50 finds no `\b` from inside `é` after an invalid byte, and
	/// `\b` at the end from the next character.
	#[test]
	fn start_inside_a_character_moves_to_the_next() {
		let hay = "é!ü".as_bytes();
		for jit in [false, true] {
			assert_eq!(span(&ucp(r".", jit), hay, 1), Some((2, 3)), "jit {jit}");
			assert_eq!(span(&ucp(r"(?!x)", jit), hay, 1), Some((2, 2)), "jit {jit}");
			assert_eq!(span(&ucp(r"(?<=é)!", jit), hay, 1), Some((2, 3)), "jit {jit}");
			assert_eq!(span(&ucp(r"(?!x)", jit), hay, 4), Some((5, 5)), "jit {jit}");
			assert_eq!(span(&ucp(r".", jit), hay, 4), None, "jit {jit}");
			let matcher = ucp(r"(.)", jit);
			let mut caps = matcher.new_captures().unwrap();
			assert!(matcher.captures_at(hay, 1, &mut caps).unwrap());
			let group = caps.get(1).unwrap();
			assert_eq!((group.start(), group.end()), (2, 3), "jit {jit}");
			assert_eq!(span(&ucp(r"\b", jit), "é".as_bytes(), 1), Some((2, 2)), "jit {jit}");
			assert_eq!(span(&ucp(r"\b", jit), b"\xf5\xc3\xa9", 2), Some((3, 3)), "jit {jit}");
			assert_eq!(span(&ucp(r"(?<=é)!", jit), b"\xff\xc3\xa9!", 2), Some((3, 4)), "jit {jit}");
		}
	}

	/// A recorded buffer is checked once per recording: a slice in its valid
	/// prefix that starts and ends on character boundaries is valid, any
	/// other slice is not (also one past an invalid byte that is valid on its
	/// own). A new recording of the same memory is checked again, so a cache
	/// keyed by address would fail here. Outside the recorded buffer the slice
	/// itself is checked.
	#[test]
	fn recorded_buffer_decides_for_its_slices() {
		use grep_searcher::region::record;
		let mut buf = b"a\xc3\xa9\nb\xffc\n".to_vec();
		record(&buf, || {
			assert!(is_valid_utf8(&buf[..3]), "aé");
			assert!(is_valid_utf8(&buf[..5]), "aé\\nb, up to the invalid byte");
			assert!(!is_valid_utf8(&buf[..2]), "ends inside é");
			assert!(!is_valid_utf8(&buf[2..4]), "starts inside é");
			assert!(!is_valid_utf8(&buf[6..]), "past the invalid byte");
			assert!(!is_valid_utf8(&buf));
			assert!(is_valid_utf8(b"c\n"), "outside the buffer: the slice itself");
			assert!(is_valid_utf8(&buf[..0]));
		});
		buf[5] = b'x';
		record(&buf, || assert!(is_valid_utf8(&buf), "same memory, new bytes"));
		buf[5] = 0xff;
		record(&buf, || assert!(!is_valid_utf8(&buf), "same memory, invalid again"));
		assert!(is_valid_utf8(&buf[6..]), "no recording: the slice itself");
		assert!(!is_valid_utf8(&buf[5..]));
	}

	/// Failure mode: PCRE2 10.46's interpreter can return -999, a code with
	/// no message, and formatting that error panicked.
	#[test]
	fn unknown_error_code_is_reported() {
		assert_eq!(
			Error::matching(-999).to_string(),
			"PCRE2: error matching: unknown error code -999"
		);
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
