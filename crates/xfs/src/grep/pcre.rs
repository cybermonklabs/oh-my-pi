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
//! `PCRE2_NO_UTF_CHECK`. Any other subject is searched as the pattern
//! compiled with `PCRE2_MATCH_INVALID_UTF` searches it, and never by JIT
//! code: PCRE2's JIT code for invalid UTF is where its memory faults are.
//! That code checks the subject from the start offset to the next invalid
//! byte on every call, so a search that calls it once per match over one
//! buffer would take time quadratic in the buffer. The main code's
//! interpreter therefore searches the valid stretch around the start
//! offset, with the edges that code would give it (see
//! [`InvalidUtf::stretch`]), and the second code, built on first use, runs
//! only where the stretch holds no match, and for patterns that could tell
//! the stretch's edges from the subject's. Where a buffer's invalid bytes
//! start is found once per buffer that a search records (see
//! [`grep_searcher::region`]), as far as its searches reach; a short slice
//! of it (see [`SLICE_CHECK_MAX`]), and any other subject, is checked by
//! itself.
//!
//! The matcher is `Send + Sync` and takes `&self` for every search: PCRE2
//! needs a mutable match-data block per search, so one is taken from a
//! small pool and returned when the search finishes.

use std::{
	cell::{Cell, RefCell},
	collections::HashMap,
	ffi::{CStr, c_void},
	ops::Range,
	ptr,
	rc::Rc,
	slice,
	sync::{Arc, LazyLock, OnceLock},
};

use grep_matcher::{Captures, Match, Matcher};
use parking_lot::Mutex;
use pcre2_sys::{
	PCRE2_AUTO_CALLOUT, PCRE2_CASELESS, PCRE2_CONFIG_VERSION, PCRE2_DOTALL, PCRE2_ERROR_CALLOUT,
	PCRE2_ERROR_JIT_STACKLIMIT, PCRE2_ERROR_NOMATCH, PCRE2_EXTRA_ASCII_BSD, PCRE2_INFO_CAPTURECOUNT,
	PCRE2_INFO_MAXLOOKBEHIND, PCRE2_INFO_NAMECOUNT, PCRE2_INFO_NAMEENTRYSIZE, PCRE2_INFO_NAMETABLE,
	PCRE2_INFO_NEWLINE, PCRE2_JIT_COMPLETE, PCRE2_MATCH_INVALID_UTF, PCRE2_MULTILINE,
	PCRE2_NEWLINE_ANYCRLF, PCRE2_NEWLINE_CR, PCRE2_NEWLINE_CRLF, PCRE2_NEWLINE_LF,
	PCRE2_NEWLINE_NUL, PCRE2_NO_JIT, PCRE2_NO_UTF_CHECK, PCRE2_NOTBOL, PCRE2_NOTEOL, PCRE2_UCP,
	PCRE2_UNSET, PCRE2_UTF, pcre2_code_8, pcre2_code_free_8, pcre2_compile_8,
	pcre2_compile_context_8, pcre2_compile_context_create_8, pcre2_compile_context_free_8,
	pcre2_config_8, pcre2_get_error_message_8, pcre2_get_ovector_count_8,
	pcre2_get_ovector_pointer_8, pcre2_jit_compile_8, pcre2_jit_stack_8, pcre2_jit_stack_assign_8,
	pcre2_jit_stack_create_8, pcre2_jit_stack_free_8, pcre2_match_8, pcre2_match_context_8,
	pcre2_match_context_create_8, pcre2_match_context_free_8, pcre2_match_data_8,
	pcre2_match_data_create_from_pattern_8, pcre2_match_data_free_8, pcre2_pattern_info_8,
	pcre2_set_compile_extra_options_8, pcre2_set_newline_8,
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
	raw:  *mut pcre2_code_8,
	/// The context that compiled it, kept alive so any tables it owns stay
	/// valid for the lifetime of `raw`.
	_ctx: CompileContext,
	/// Whether the JIT compiled it.
	jit:  bool,
}

// SAFETY: a compiled PCRE2 code object is immutable once built and PCRE2
// documents it as safe to use from several threads at once. JIT compilation
// mutates the object, but it happens once, before the object is shared.
unsafe impl Send for Code {}
// SAFETY: see the `Send` impl above.
unsafe impl Sync for Code {}

impl Drop for Code {
	fn drop(&mut self) {
		// SAFETY: `self.raw` was returned by `pcre2_compile_8` and is freed
		// exactly once, here.
		unsafe { pcre2_code_free_8(self.raw) }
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
			Ok(Self { raw: code, _ctx: ctx, jit: false })
		}
	}

	/// JIT-compiles the pattern, or reports a JIT error.
	fn jit_compile(&mut self) -> Result<(), Error> {
		// SAFETY: `self.raw` is a valid compiled pattern.
		let rc = unsafe { pcre2_jit_compile_8(self.raw, PCRE2_JIT_COMPLETE) };
		if rc == 0 {
			self.jit = true;
			Ok(())
		} else {
			Err(Error::jit(rc))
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
		// SAFETY: `self.raw` is a valid compiled pattern and `bytes` is a
		// live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(
				self.raw,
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
		// SAFETY: `self.raw` is valid and `count` is a live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(self.raw, PCRE2_INFO_NAMECOUNT, &mut count as *mut u32 as *mut c_void)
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
		// SAFETY: `self.raw` is valid and `size` is a live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(
				self.raw,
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

	/// `pcre2_pattern_info` item `what`, for items that are a `u32`.
	fn info_u32(&self, what: u32) -> Result<u32, Error> {
		let mut value: u32 = 0;
		// SAFETY: `self.raw` is valid and `value` is a live out-pointer of
		// the item's type.
		let rc =
			unsafe { pcre2_pattern_info_8(self.raw, what, &mut value as *mut u32 as *mut c_void) };
		if rc != 0 {
			Err(Error::info(rc))
		} else {
			Ok(value)
		}
	}

	/// The capture count including the implicit whole-match group.
	fn capture_count(&self) -> Result<usize, Error> {
		let mut count: u32 = 0;
		// SAFETY: `self.raw` is valid and `count` is a live out-pointer.
		let rc = unsafe {
			pcre2_pattern_info_8(
				self.raw,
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

/// A match context. JIT code runs with a JIT stack of up to 10 MiB, as
/// ripgrep gives its PCRE2 matcher, made for the first JIT code the
/// context runs; PCRE2's default is 32 KiB.
struct MatchContext {
	context: *mut pcre2_match_context_8,
	stack:   *mut pcre2_jit_stack_8,
}

impl MatchContext {
	fn new() -> Self {
		// SAFETY: A null general context uses PCRE2's default allocator.
		let context = unsafe { pcre2_match_context_create_8(ptr::null_mut()) };
		assert!(!context.is_null(), "failed to allocate match context");
		Self { context, stack: ptr::null_mut() }
	}

	/// Runs one match of `code` over `subject` from `start` with the match
	/// options `options`; `stop` ends it through the callouts of code
	/// compiled with them.
	fn find(
		&mut self,
		code: &Code,
		data: *mut pcre2_match_data_8,
		subject: &[u8],
		start: usize,
		options: u32,
		stop: Option<&Stop>,
	) -> i32 {
		if code.jit && self.stack.is_null() {
			// SAFETY: A null general context uses the default allocator. The
			// stack is freed with the context, which alone uses it.
			unsafe {
				self.stack = pcre2_jit_stack_create_8(32 << 10, 10 << 20, ptr::null_mut());
				assert!(!self.stack.is_null(), "failed to allocate JIT stack");
				pcre2_jit_stack_assign_8(self.context, None, self.stack.cast());
			}
		}
		#[cfg(test)]
		tests::MATCH_CALLS.set(tests::MATCH_CALLS.get() + 1);
		let context = self.context;
		// SAFETY: Both context and match data are exclusively borrowed.
		// `stop` stays live until PCRE2 returns, then the callback is cleared.
		// The caller keeps the promise `PCRE2_NO_UTF_CHECK` makes (see
		// `MatchData::find`).
		unsafe {
			if let Some(stop) = &stop {
				pcre2_set_callout_8(context, Some(check_stop), ptr::from_ref(stop).cast_mut().cast());
			}
			let rc =
				pcre2_match_8(code.raw, subject.as_ptr(), subject.len(), start, options, data, context);
			pcre2_set_callout_8(context, None, ptr::null_mut());
			rc
		}
	}
}

impl Drop for MatchContext {
	fn drop(&mut self) {
		// SAFETY: The context and its stack were created by PCRE2 and are
		// owned by this block.
		unsafe {
			if !self.stack.is_null() {
				pcre2_jit_stack_free_8(self.stack);
			}
			pcre2_match_context_free_8(self.context);
		}
	}
}

// SAFETY: a match context and its JIT stack can be moved between threads.
// Only the `MatchData` that owns the context uses it, through `&mut self`.
unsafe impl Send for MatchContext {}

/// A PCRE2 match-data block: the scratch space one search needs.
struct MatchData {
	/// The raw match-data block.
	data:          *mut pcre2_match_data_8,
	/// PCRE2's offset vector for `data`.
	ovector_ptr:   *const usize,
	/// The number of offset pairs in `ovector_ptr`.
	ovector_count: u32,
	/// Where the part of the subject the last match ran on starts, which
	/// the offsets it left are relative to.
	base:          usize,
	/// The recording number of the buffer a search with this block last
	/// checked, and the start of the buffer's first invalid sequence or its
	/// length (see [`in_valid_prefix`]).
	valid:         Option<(u64, usize)>,
	/// The match context the searches with this block run in, made on the
	/// first search.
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
		let data = unsafe { pcre2_match_data_create_from_pattern_8(code.raw, ptr::null_mut()) };
		assert!(!data.is_null(), "failed to allocate match data block");
		// SAFETY: `data` is a valid match-data block.
		let ovector_ptr = unsafe { pcre2_get_ovector_pointer_8(data) };
		assert!(!ovector_ptr.is_null(), "got NULL ovector pointer");
		// SAFETY: `data` is a valid match-data block.
		let ovector_count = unsafe { pcre2_get_ovector_count_8(data) };
		Self { data, ovector_ptr, ovector_count, base: 0, valid: None, context: None }
	}

	/// Runs a match of `codes` on `subject` starting at `start`, with the
	/// match options `options`: one PCRE2 call over the whole subject, with
	/// `stop` asked before it and, in code with callouts, during it.
	///
	/// With `PCRE2_NO_UTF_CHECK` in `options`, `codes` must be UTF codes,
	/// `subject` valid UTF-8 and `start` a character boundary in it: PCRE2
	/// then trusts the bytes.
	fn find(
		&mut self,
		codes: &Codes,
		subject: &[u8],
		start: usize,
		options: u32,
		stop: Option<&Stop>,
	) -> Result<Option<Match>, Error> {
		self.find_within(codes, subject, 0..subject.len(), start, options, stop)
	}

	/// Runs a match of `codes` on the part `window` of `subject`, from
	/// `start`, with the match options `options` and `stop` as for
	/// [`Self::find`]: PCRE2 sees only the part, as a whole subject.
	/// Offsets are reported in `subject`.
	///
	/// With `PCRE2_NO_UTF_CHECK` in `options`, the part must be valid UTF-8
	/// (see [`Self::find`]).
	fn find_within(
		&mut self,
		codes: &Codes,
		subject: &[u8],
		window: Range<usize>,
		start: usize,
		options: u32,
		stop: Option<&Stop>,
	) -> Result<Option<Match>, Error> {
		assert!(
			window.start <= start && start <= window.end && window.end <= subject.len(),
			"start ({start}) must lie in the window ({window:?}) of the subject ({})",
			subject.len()
		);
		let base = window.start;
		let subject = &subject[window];
		let start = start - base;
		self.base = base;

		// PCRE2 dereferences the subject pointer even for a zero-length
		// subject in some versions, so hand it a non-empty, valid pointer.
		static SINGLETON: &[u8] = &[0];
		let subject = if subject.is_empty() {
			&SINGLETON[..0]
		} else {
			subject
		};
		let context = self.context.get_or_insert_with(MatchContext::new);
		let plain = &codes.plain;
		let rc = match stop {
			Some(stop) if stop() => PCRE2_ERROR_CALLOUT,
			Some(stop) => match codes.stopping() {
				Some(code) => {
					match context.find(code, self.data, subject, start, options, Some(stop)) {
						// Callouts take JIT stack, and keep a repeated group from
						// reusing its frame: a search that runs out of stack with
						// them runs again without them.
						PCRE2_ERROR_JIT_STACKLIMIT => {
							context.find(plain, self.data, subject, start, options, None)
						},
						rc => rc,
					}
				},
				None => context.find(plain, self.data, subject, start, options, None),
			},
			None => context.find(plain, self.data, subject, start, options, None),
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
		Ok(Some(Match::new(ov[0] + base, ov[1] + base)))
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
		Some((start + self.base, end + self.base))
	}
}

/// A matcher's code: without callouts, which a search without a stop runs
/// as PCRE2 compiled it, and the code a search with a stop runs.
struct Codes {
	/// The code without callouts.
	plain:    Code,
	/// The code with callouts, in which a stop ends a match, compiled for
	/// the first stop the matcher is given; `None` where a search with a
	/// stop runs `plain` and asks the stop only before it.
	stopping: OnceLock<Option<Code>>,
	/// What compiled `plain`: the builder, the pattern and its options.
	source:   (RegexMatcherBuilder, String, u32),
}

impl Codes {
	/// The code a search with a stop runs, `None` for `plain`. A search with
	/// a stop runs the engine a search without one runs, and a callout adds
	/// code units to every item. So code that cannot compile with callouts
	/// (it grows too large), and code whose callouts the JIT refuses where
	/// it compiled the code without them (a conditional group whose
	/// condition is an assertion then starts with one), is stopped only
	/// between searches.
	fn stopping(&self) -> Option<&Code> {
		self
			.stopping
			.get_or_init(|| {
				let (builder, pattern, options) = &self.source;
				let mut code =
					Code::new(pattern, options | PCRE2_AUTO_CALLOUT, builder.context()).ok()?;
				if self.plain.jit {
					code.jit_compile().ok()?;
				}
				Some(code)
			})
			.as_ref()
	}
}

/// A pool of match-data blocks shared by the searches of one matcher.
struct MatchDataPool {
	/// The compiled code the blocks are sized for.
	code: Arc<Codes>,
	/// Idle blocks, returned after each search.
	free: Mutex<Vec<MatchData>>,
}

impl MatchDataPool {
	/// A pool for `code` with no idle blocks.
	fn new(code: Codes) -> Self {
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
			.unwrap_or_else(|| MatchData::new(&self.code.plain))
	}

	/// Returns a block to the pool.
	fn put(&self, md: MatchData) {
		self.free.lock().push(md);
	}
}

thread_local! {
	/// The recording number (see [`grep_searcher::region`]) of the buffer
	/// last checked on this thread, and where its invalid UTF-8 lies.
	static REGION_SPANS: RefCell<Option<(u64, Rc<Spans>)>> = const { RefCell::new(None) };
	/// The same buffer's recording number and the start of its first
	/// invalid sequence, or its length, which a search copies into its
	/// match-data block (see [`in_valid_prefix`]).
	static REGION_VALID_UP_TO: Cell<Option<(u64, usize)>> = const { Cell::new(None) };
}

/// The longest run of valid bytes a span of [`Spans`] holds between two
/// invalid sequences.
const SPAN_GAP: usize = 256;

/// Where the invalid UTF-8 sequences of a buffer lie, as
/// `PCRE2_MATCH_INVALID_UTF` splits a subject: a sequence runs from a byte
/// where the check fails up to the next byte that is no continuation byte.
///
/// Sequences less than [`SPAN_GAP`] bytes apart share a span, which keeps
/// the list short when every other byte is invalid; inside a span the next
/// sequence is found by checking at most that many bytes.
///
/// The spans are found as far as searches ask, not over the whole buffer
/// at once: a binary file, where a sequence starts every few bytes, is
/// often searched only once, for a first match.
struct Spans(RefCell<SpanList>);

/// The spans of [`Spans`] found so far.
struct SpanList {
	/// The spans, in order.
	spans: Vec<(usize, usize)>,
	/// The bytes before this offset are checked: it is 0, the end of the
	/// last sequence found, or the end of the buffer.
	done:  usize,
}

impl Spans {
	/// The spans of `bytes`, found up to its first sequence.
	fn new(bytes: &[u8]) -> Self {
		#[cfg(test)]
		tests::count_checked(bytes.len());
		let spans = Self(RefCell::new(SpanList { spans: Vec::new(), done: 0 }));
		// Most text is valid, and the plain check is the fastest one.
		if simdutf8::basic::from_utf8(bytes).is_ok() {
			spans.0.borrow_mut().done = bytes.len();
		} else {
			#[cfg(test)]
			let at = if tests::EAGER_SPANS.get() {
				bytes.len() + 1
			} else {
				0
			};
			#[cfg(not(test))]
			let at = 0;
			spans.find(bytes, at);
		}
		spans
	}

	/// Checks `bytes` on from where the check stopped, up to the end of the
	/// first sequence that starts at or after `at`, or to the end.
	fn find(&self, bytes: &[u8], at: usize) {
		let mut list = self.0.borrow_mut();
		let mut pos = list.done;
		#[cfg(test)]
		let from = pos;
		loop {
			match std::str::from_utf8(&bytes[pos..]) {
				Ok(_) => {
					pos = bytes.len();
					break;
				},
				Err(err) => {
					let start = pos + err.valid_up_to();
					pos = sequence_end(bytes, start);
					match list.spans.last_mut() {
						Some(last) if start - last.1 < SPAN_GAP => last.1 = pos,
						_ => list.spans.push((start, pos)),
					}
					if start >= at {
						break;
					}
				},
			}
		}
		#[cfg(test)]
		tests::count_checked(pos - from);
		list.done = pos;
	}

	/// The start of the first sequence of `bytes`, the bytes the spans were
	/// built from, or their length.
	fn first(&self, bytes: &[u8]) -> usize {
		self.next_from(bytes, 0)
	}

	/// The first sequence start at or after `at` in `bytes`, the bytes the
	/// spans were built from, or their length. `at` must be no continuation
	/// byte: every other byte starts a character or a sequence.
	fn next_from(&self, bytes: &[u8], at: usize) -> usize {
		loop {
			{
				let list = self.0.borrow();
				let i = list.spans.partition_point(|&(_, end)| end <= at);
				if let Some(&(start, end)) = list.spans.get(i) {
					if start >= at {
						return start;
					}
					#[cfg(test)]
					tests::count_checked(SPAN_GAP.min(end - at));
					if let Err(err) = std::str::from_utf8(&bytes[at..end]) {
						return at + err.valid_up_to();
					}
					if let Some(&(next, _)) = list.spans.get(i + 1) {
						return next;
					}
				}
				if list.done >= bytes.len() {
					return bytes.len();
				}
			}
			// A sequence after the last span found may start at or after `at`,
			// or extend that span.
			self.find(bytes, at);
		}
	}
}

/// The end of the invalid sequence that starts at `start` in `bytes`.
fn sequence_end(bytes: &[u8], start: usize) -> usize {
	let mut end = start + 1;
	while !is_char_start(bytes, end) {
		end += 1;
	}
	end
}

/// Whether byte `i` of `bytes` is no UTF-8 continuation byte (or `i` is the
/// end).
fn is_char_start(bytes: &[u8], i: usize) -> bool {
	bytes.get(i).is_none_or(|&b| (b as i8) >= -0x40)
}

/// The invalid sequences of a haystack as PCRE2 sees them, read from the
/// spans of the buffer the haystack lies in.
struct Invalid<'a> {
	haystack: &'a [u8],
	/// The buffer the haystack lies in.
	buf:      &'a [u8],
	/// The buffer's spans.
	spans:    &'a Spans,
	/// The haystack's offset in the buffer.
	shift:    usize,
	/// The start of a character the haystack's end cuts, which PCRE2 sees
	/// as a sequence.
	tail:     Option<usize>,
}

impl<'a> Invalid<'a> {
	/// The sequences of `haystack`, which starts at `shift` in `buf`, whose
	/// spans are `spans`.
	fn new(haystack: &'a [u8], buf: &'a [u8], spans: &'a Spans, shift: usize) -> Self {
		let len = haystack.len();
		// The haystack's last character is cut when its first byte announces
		// more bytes than the haystack holds; PCRE2 counts them as here.
		let tail = if is_char_start(buf, shift + len) {
			None
		} else {
			(len.saturating_sub(6)..len)
				.rev()
				.find(|&i| is_char_start(haystack, i))
				.filter(|&i| {
					let width = match haystack[i] {
						0xc0..=0xdf => 2,
						0xe0..=0xef => 3,
						0xf0..=0xf7 => 4,
						0xf8..=0xfb => 5,
						0xfc..=0xfd => 6,
						_ => 1,
					};
					i + width > len
				})
		};
		Self { haystack, buf, spans, shift, tail }
	}

	/// Whether the haystack starts with a continuation byte, which PCRE2
	/// sees as a sequence that ends at the first character start.
	fn head(&self) -> bool {
		!is_char_start(self.haystack, 0)
	}

	/// Whether the haystack is valid UTF-8.
	fn is_empty(&self) -> bool {
		!self.head() && self.tail.is_none() && self.next_from(0) == self.haystack.len()
	}

	/// The first sequence start at or after `at`, a character start, or the
	/// haystack's length.
	fn next_from(&self, at: usize) -> usize {
		let len = self.haystack.len();
		if at >= len {
			return len;
		}
		if at == 0 && self.head() {
			return 0;
		}
		let next = (self.spans.next_from(self.buf, self.shift + at) - self.shift).min(len);
		self.tail.filter(|&t| t >= at).map_or(next, |t| t.min(next))
	}

	/// Where PCRE2 starts checking when it searches from `at`, a character
	/// start: `lookbehind` characters back, or past the last sequence that
	/// starts before `at` if that is later.
	fn check_start(&self, at: usize, lookbehind: u32) -> usize {
		let haystack = self.haystack;
		let mut check = at;
		for _ in 0..lookbehind {
			if check == 0 {
				break;
			}
			check -= 1;
			while check > 0 && !is_char_start(haystack, check) {
				check -= 1;
			}
		}
		#[cfg(test)]
		tests::count_checked(at - check);
		// PCRE2's own loop: check, and on a failure before `at`, skip the
		// sequence and check again.
		while let Err(err) = std::str::from_utf8(&haystack[check..at]) {
			check = sequence_end(haystack, check + err.valid_up_to()).min(at);
		}
		check
	}
}

/// The longest slice of a recorded buffer that [`with_invalid`] checks by
/// itself, not through the buffer's spans.
///
/// grep-searcher searches a streamed file line by line, and over a binary
/// file, where an invalid sequence starts every few bytes, finding the
/// buffer's spans up to each line took as long as the rest of the search.
/// A slice this short costs little to check again: a caller that searches
/// one such slice from many starts, as a printer does over one line, or a
/// multi-line search near the end of its buffer, checks at most this many
/// bytes per search. A longer slice, such as the rest of a buffer that a
/// multi-line search hands over after each match, uses the buffer's spans,
/// found once per buffer.
const SLICE_CHECK_MAX: usize = 4096;

/// Runs `f` on the invalid sequences of `haystack`.
///
/// When `haystack` is the buffer a search recorded, or a slice of it longer
/// than [`SLICE_CHECK_MAX`], the buffer is checked once, as far as the
/// searches of its slices need. Otherwise `haystack` itself is checked.
fn with_invalid<R>(haystack: &[u8], f: impl FnOnce(&Invalid<'_>) -> R) -> R {
	#[cfg(test)]
	let slice_max = tests::SLICE_MAX.get();
	#[cfg(not(test))]
	let slice_max = SLICE_CHECK_MAX;
	grep_searcher::region::with_recorded(|recorded| {
		if let Some((buf, id)) = recorded {
			let (base, at) = (buf.as_ptr() as usize, haystack.as_ptr() as usize);
			let inside = at >= base && at + haystack.len() <= base + buf.len();
			if inside && (haystack.len() > slice_max || haystack.len() == buf.len()) {
				let spans = REGION_SPANS.with_borrow_mut(|cache| match cache {
					Some((cached, spans)) if *cached == id => Rc::clone(spans),
					_ => {
						let spans = Rc::new(Spans::new(buf));
						let up_to = spans.first(buf);
						REGION_VALID_UP_TO.set(Some((id, up_to)));
						*cache = Some((id, Rc::clone(&spans)));
						spans
					},
				});
				return f(&Invalid::new(haystack, buf, &spans, at - base));
			}
		}
		let spans = Spans::new(haystack);
		f(&Invalid::new(haystack, haystack, &spans, 0))
	})
}

/// Whether `haystack` lies on character boundaries before the first invalid
/// sequence of the buffer a search recorded, by `valid`, what a match-data
/// block learned from [`REGION_VALID_UP_TO`] after a search of that buffer:
/// then it is valid UTF-8. This takes a few comparisons and one
/// thread-local read, where [`with_invalid`] takes a borrow, a reference
/// count and more thread-local reads on every search, which made a search
/// of valid text per line slower. False decides nothing.
fn in_valid_prefix(valid: Option<(u64, usize)>, haystack: &[u8]) -> bool {
	let Some((cached, up_to)) = valid else {
		return false;
	};
	grep_searcher::region::with_recorded(|recorded| {
		let Some((buf, id)) = recorded else {
			return false;
		};
		let Some(start) = (haystack.as_ptr() as usize).checked_sub(buf.as_ptr() as usize) else {
			return false;
		};
		let end = start + haystack.len();
		cached == id
			&& end <= up_to
			&& is_char_start(buf, start)
			&& (end == up_to || is_char_start(buf, end))
	})
}

/// Whether `haystack` is valid UTF-8 (see [`with_invalid`]).
#[cfg(test)]
fn is_valid_utf8(haystack: &[u8]) -> bool {
	with_invalid(haystack, |inv| inv.is_empty())
}

/// Where the part of `bytes` that the main code searches starts, and
/// whether it takes `PCRE2_NOTBOL`, when PCRE2 starts checking at `check`
/// (see [`Invalid::check_start`]) under the newline convention `newline`.
///
/// PCRE2 reads a fixed newline from the bytes before `check`, valid or not,
/// so the part takes in one that ends at `check`, and the `\r` of a `\r\n`
/// whose `\n` starts there. It sees no other newline end at `check`, as it
/// does not decode a character before where it starts checking; there the
/// part starts at `check` with `PCRE2_NOTBOL`. So under ANY and ANYCRLF,
/// as with `PCRE2_MATCH_INVALID_UTF`, `(?m)^` fails at a start offset after
/// a newline: with `crlf`, the scanner's line-mode search of
/// `foo\nfoo\nfoo\n\xa9\n` for `^foo` reports lines 1 and 3, a search that
/// neither the grep tool (no `crlf`) nor grep-searcher (one subject per
/// line, as `rg -P --crlf` searches) makes.
fn part_start(bytes: &[u8], check: usize, newline: u32) -> (usize, u32) {
	if check == 0 {
		return (0, 0);
	}
	let fixed: &[u8] = match newline {
		PCRE2_NEWLINE_LF => b"\n",
		PCRE2_NEWLINE_CR => b"\r",
		PCRE2_NEWLINE_CRLF => b"\r\n",
		PCRE2_NEWLINE_NUL => b"\0",
		_ => b"",
	};
	let (before, after) = bytes.split_at(check);
	if !fixed.is_empty() && before.ends_with(fixed) {
		(check - fixed.len(), 0)
	} else if fixed == b"\r\n" && before.ends_with(b"\r") && after.starts_with(b"\n") {
		(check - 1, PCRE2_NOTBOL)
	} else {
		(check, PCRE2_NOTBOL)
	}
}

/// Whether `pattern` may name `\A`, and whether it may name `\z`, `\Z` or
/// a substring scan: the items that read the haystack's edges where PCRE2
/// does not start or stop checking. A false yes costs only speed.
fn names_edges(pattern: &str) -> (bool, bool) {
	let bytes = pattern.as_bytes();
	let (mut start, mut end) = (false, false);
	let mut i = 0;
	while i < bytes.len() {
		if bytes[i] == b'\\' {
			match bytes.get(i + 1) {
				Some(b'A') => start = true,
				Some(b'z' | b'Z') => end = true,
				_ => {},
			}
			i += 2;
		} else {
			i += 1;
		}
	}
	end |= pattern.contains("(*scs:") || pattern.contains("(*scan_substring:");
	(start, end)
}

/// The pattern compiled with `PCRE2_MATCH_INVALID_UTF`, for subjects that
/// are not valid UTF-8. It is compiled on first use and never JIT-compiled;
/// a search with a stop runs its own code with callouts, as for the main
/// code.
struct InvalidUtf {
	/// What compiles it: the builder, the pattern, and the main code's
	/// options plus `PCRE2_MATCH_INVALID_UTF`.
	source:      (RegexMatcherBuilder, String, u32),
	/// The codes, once compiled.
	codes:       OnceLock<Result<Codes, Error>>,
	/// The pattern's longest lookbehind, in characters.
	lookbehind:  u32,
	/// The pattern's newline convention.
	newline:     u32,
	/// Whether the pattern may name `\A`.
	names_start: bool,
	/// Whether the pattern may name `\z`, `\Z` or a substring scan.
	names_end:   bool,
}

impl InvalidUtf {
	/// The codes, compiled on the first call.
	fn codes(&self) -> Result<&Codes, Error> {
		self
			.codes
			.get_or_init(|| {
				let (builder, pattern, options) = &self.source;
				let plain = Code::new(pattern, *options, builder.context())?;
				Ok(Codes { plain, stopping: OnceLock::new(), source: self.source.clone() })
			})
			.as_ref()
			.map_err(Clone::clone)
	}

	/// The part of `inv`'s haystack and the match options with which the
	/// main code's interpreter searches from `at` (a character start) as
	/// this code searches the first fragment it meets, or `None` when the
	/// pattern could tell the part's edges from the haystack's.
	///
	/// With `PCRE2_MATCH_INVALID_UTF`, PCRE2 ends that fragment at the first
	/// invalid byte at or after `at`, where it sets `PCRE2_NOTEOL`, and
	/// starts checking where lookbehinds stop (see
	/// [`Invalid::check_start`]). No lookbehind, `\b` or `\X` reads before
	/// there, and `^` reads only a fixed newline there. The part is the
	/// fragment, with the bytes of such a newline before it (see
	/// [`part_start`]); the main code's interpreter then starts checking at
	/// the part's start. `\A` at a part that does not start the haystack,
	/// and `\z` and `\Z` at a part that does not end it, would give another
	/// answer: such a search gets `None`. A lookahead that reaches the
	/// invalid byte fails there, as with PCRE2 10.46: `foo(?=[^a]*$(?!\n))`
	/// finds nothing in `foo\nfoo\n\xa9\n`.
	fn stretch(&self, inv: &Invalid<'_>, at: usize) -> Option<(Range<usize>, u32)> {
		let haystack = inv.haystack;
		let end = inv.next_from(at);
		let check = inv.check_start(at, self.lookbehind);
		let (start, notbol) = part_start(haystack, check, self.newline);
		let noteol = if end < haystack.len() {
			PCRE2_NOTEOL
		} else {
			0
		};
		if (self.names_start && start > 0) || (self.names_end && end < haystack.len()) {
			return None;
		}
		Some((start..end, PCRE2_NO_UTF_CHECK | PCRE2_NO_JIT | notbol | noteol))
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
	stop:          Option<Arc<Stop>>,
}

impl RegexMatcher {
	/// Gives one search a stop predicate, including while PCRE2 is matching.
	#[must_use]
	pub fn with_stop(&self, stop: impl Fn() -> bool + Send + Sync + 'static) -> Self {
		self.pool.code.stopping();
		Self { stop: Some(Arc::new(stop)), ..self.clone() }
	}

	/// Searches `haystack` from `at` into `md` with the code its bytes allow
	/// (see the module documentation).
	fn search(
		&self,
		md: &mut MatchData,
		haystack: &[u8],
		at: usize,
	) -> Result<Option<Match>, Error> {
		let stop = self.stop.as_deref();
		let Some(invalid) = &self.invalid else {
			return md.find(&self.pool.code, haystack, at, 0, stop);
		};
		// A start offset inside a character starts at the next one.
		// `PCRE2_NO_UTF_CHECK` needs a character boundary; with
		// `PCRE2_MATCH_INVALID_UTF`, PCRE2 would read back into the character
		// and give another answer than on the same text made valid.
		let mut at = at;
		while !is_char_start(haystack, at) {
			at += 1;
		}
		if in_valid_prefix(md.valid, haystack) {
			#[cfg(test)]
			tests::count_route(tests::Route::Main);
			return md.find(&self.pool.code, haystack, at, PCRE2_NO_UTF_CHECK, stop);
		}
		let found = with_invalid(haystack, |inv| {
			if inv.is_empty() {
				#[cfg(test)]
				tests::count_route(tests::Route::Main);
				return md.find(&self.pool.code, haystack, at, PCRE2_NO_UTF_CHECK, stop);
			}
			#[cfg(test)]
			let stretch = invalid
				.stretch(inv, at)
				.filter(|_| !tests::NO_STRETCH.get());
			#[cfg(not(test))]
			let stretch = invalid.stretch(inv, at);
			if let Some((window, options)) = stretch {
				#[cfg(test)]
				tests::count_route(tests::Route::Stretch);
				let end = window.end;
				match md.find_within(&self.pool.code, haystack, window, at, options, stop) {
					Ok(Some(found)) => return Ok(Some(found)),
					Ok(None) if end == haystack.len() => return Ok(None),
					// A stop ends the search: the second code does not run.
					Err(err) if err.code == PCRE2_ERROR_CALLOUT => return Err(err),
					// No match before the next invalid byte, or another error:
					// the second code searches on from `at`, which a later call
					// does not repeat, as it starts at or after the match.
					_ => {},
				}
			}
			#[cfg(test)]
			tests::count_route(tests::Route::Second);
			let found = md.find(invalid.codes()?, haystack, at, 0, stop);
			#[cfg(test)]
			if let Ok(found) = &found {
				// PCRE2 checked from `at` to the end of the fragment that holds
				// the match, or to the end.
				let end = found.map_or(haystack.len(), |m| inv.next_from(m.start()));
				tests::count_checked(end - at);
			}
			found
		});
		md.valid = REGION_VALID_UP_TO.get();
		found
	}
}

impl Clone for RegexMatcher {
	fn clone(&self) -> Self {
		Self {
			capture_names: self.capture_names.clone(),
			capture_count: self.capture_count,
			pool:          self.pool.shallow_clone(),
			invalid:       self.invalid.clone(),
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
		let result = self.search(&mut md, haystack, at);
		self.pool.put(md);
		result
	}

	fn new_captures(&self) -> Result<RegexCaptures, Error> {
		Ok(RegexCaptures { data: MatchData::new(&self.pool.code.plain) })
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
		self.compile(singlepat, caseless)
	}

	/// Compiles `singlepat`, the pattern as PCRE2 gets it, with the
	/// builder's options and `caseless`.
	fn compile(&self, singlepat: String, caseless: bool) -> Result<RegexMatcher, Error> {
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

		let mut plain = Code::new(&singlepat, options, self.context())?;
		if self.jit {
			// JIT is best-effort: on failure, fall back to non-JIT matching.
			let _ = plain.jit_compile();
		}

		let capture_names = plain.capture_names()?;
		let capture_count = plain.capture_count()?;
		let mut names = HashMap::new();
		for (i, name) in capture_names.iter().enumerate() {
			if let Some(name) = name {
				names.insert(name.clone(), i);
			}
		}
		let lookbehind = plain.info_u32(PCRE2_INFO_MAXLOOKBEHIND)?;
		let newline = plain.info_u32(PCRE2_INFO_NEWLINE)?;
		let (names_start, names_end) = names_edges(&singlepat);
		let invalid = self.ucp.then(|| {
			Arc::new(InvalidUtf {
				source: (self.clone(), singlepat.clone(), options | PCRE2_MATCH_INVALID_UTF),
				codes: OnceLock::new(),
				lookbehind,
				newline,
				names_start,
				names_end,
			})
		});
		let codes =
			Codes { plain, stopping: OnceLock::new(), source: (self.clone(), singlepat, options) };
		Ok(RegexMatcher {
			capture_names: names,
			capture_count,
			pool: MatchDataPool::new(codes),
			invalid,
			stop: None,
		})
	}

	/// The compile context for this builder's options.
	fn context(&self) -> CompileContext {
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
		/// Bytes checked for UTF-8 on this thread (see [`count_checked`]).
		static CHECKED: Cell<usize> = const { Cell::new(0) };
		/// Searches on this thread by the route each took.
		static ROUTES: Cell<[usize; 3]> = const { Cell::new([0; 3]) };
		/// Whether searches on this thread skip the stretch, as they did
		/// before it.
		pub(super) static NO_STRETCH: Cell<bool> = const { Cell::new(false) };
		/// Whether buffers on this thread have all their invalid sequences
		/// found at once, as before the spans were found as searches ask.
		pub(super) static EAGER_SPANS: Cell<bool> = const { Cell::new(false) };
		/// The `pcre2_match` calls of this thread's searches with a stop.
		pub(super) static MATCH_CALLS: Cell<usize> = const { Cell::new(0) };
		/// The longest slice checked by itself on this thread (see
		/// [`SLICE_CHECK_MAX`]); 0 sends every slice to the buffer's spans.
		pub(super) static SLICE_MAX: Cell<usize> = const { Cell::new(SLICE_CHECK_MAX) };
	}

	/// Counts `n` bytes checked for UTF-8: by the matcher itself, or by
	/// PCRE2 with `PCRE2_MATCH_INVALID_UTF`.
	pub(super) fn count_checked(n: usize) {
		CHECKED.set(CHECKED.get() + n);
	}

	/// The route a search took (see [`RegexMatcher::search`]).
	#[derive(Clone, Copy)]
	pub(super) enum Route {
		/// The main code over a valid haystack.
		Main,
		/// The main code's interpreter over the stretch.
		Stretch,
		/// The second code.
		Second,
	}

	/// Counts one search by `route`.
	pub(super) fn count_route(route: Route) {
		let mut routes = ROUTES.get();
		routes[route as usize] += 1;
		ROUTES.set(routes);
	}

	/// A matcher for `patterns` with JIT on or off, under UTF and UCP and in
	/// multiline mode, as the native grep builds it.
	fn build<P: AsRef<str>>(patterns: &[P], jit: bool) -> RegexMatcher {
		RegexMatcherBuilder::new()
			.ucp(true)
			.multi_line(true)
			.jit_if_available(jit)
			.build_many(patterns)
			.unwrap()
	}

	/// Whether a search of `matcher` with a stop runs the engine a search
	/// without one runs.
	fn same_engine(matcher: &RegexMatcher) -> bool {
		let codes = &matcher.pool.code;
		codes
			.stopping()
			.is_none_or(|code| code.jit == codes.plain.jit)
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

	/// 1,500 alternatives that never match: beside a pattern, they make its
	/// code too large for callouts.
	fn never() -> String {
		words(1500)
			.iter()
			.map(|w| format!("Q{w}"))
			.collect::<Vec<_>>()
			.join("|")
	}

	/// Every match from `at` in `subject`, each search from the end of the
	/// one before (one past an empty match), and the error that ended them.
	fn every_match(
		matcher: &RegexMatcher,
		subject: &[u8],
		mut at: usize,
	) -> (Vec<(usize, usize)>, Option<i32>) {
		let mut found = Vec::new();
		while at <= subject.len() {
			match matcher.find_at(subject, at) {
				Ok(Some(m)) => {
					found.push((m.start(), m.end()));
					at = m.end().max(m.start() + 1);
				},
				Ok(None) => break,
				Err(error) => return (found, Some(error.code)),
			}
		}
		(found, None)
	}

	/// A search with a stop runs PCRE2 once over the subject, with JIT and
	/// without, also for code too large for callouts.
	#[test]
	fn a_search_with_a_stop_runs_pcre2_once() {
		let subject = "x".repeat(1 << 20);
		let large = words(800);
		for (patterns, jit) in [
			(vec!["needle".to_owned()], false),
			(vec!["needle".to_owned()], true),
			(large.clone(), false),
			(large, true),
		] {
			let matcher = build(&patterns, jit).with_stop(|| false);
			MATCH_CALLS.set(0);
			assert_eq!(matcher.find_at(subject.as_bytes(), 0).unwrap(), None);
			assert_eq!(MATCH_CALLS.get(), 1, "{} patterns, JIT {jit}", patterns.len());
		}
	}

	/// A stop changes no match, with JIT and without, in rows where a search
	/// in windows of start positions found other matches than one call:
	/// `.*x` over a line with invalid UTF-8, `x` at its end; under CRLF
	/// newlines `^$` over lines of `y`, `^\R` with an empty line and
	/// `(?<=\s)` after CR LF; under UCP `(?<=\n)` before a continuation
	/// byte, which the interpreter finds and the JIT passes, `(?<!y)(?!y)`
	/// at two invalid bytes and `\z` after one; and `(?<=\by)` over `x` and
	/// 20,000 `y`, where the interpreter bounds the lookbehind by its
	/// length, which `\b` reads beyond. Each row runs also as code too
	/// large for callouts.
	#[test]
	fn a_stop_changes_no_match_in_rows_windows_got_wrong() {
		type Row = (&'static str, Vec<u8>, bool, Option<Vec<(usize, usize)>>);
		let y = |count: usize, tail: &[u8]| [&b"y".repeat(count), tail].concat();
		let crlf_lines = format!("{}\r\n", "y".repeat(2729)).repeat(4).into_bytes();
		let rows: [Row; 8] = [
			(".*x", [y(9000, b"\xff"), y(9000, b"x")].concat(), false, Some(vec![])),
			("^$", crlf_lines, true, Some(vec![])),
			(r"^\R", y(8190, b"\r\n\r\nzz\r\n"), true, Some(vec![(8192, 8194)])),
			(r"(?<=\s)", y(8191, b"\r\nyy"), true, Some(vec![(8193, 8193)])),
			(r"(?<=\n)", y(8190, b"x\r\n\x80yy"), true, Some(vec![(8193, 8193)])),
			("(?<!y)(?!y)", y(8191, b"\xff\xffyy"), true, Some(vec![])),
			(r"\z", y(8191, b"\xff"), true, Some(vec![])),
			(r"(?<=\by)", [&b"x"[..], &b"y".repeat(20_000)].concat(), false, Some(vec![])),
		];
		let never = never();
		for (pattern, subject, crlf, interpreted) in rows {
			let large = vec![pattern.to_owned(), format!("{pattern}(?:{never})")];
			for (patterns, jit) in [
				(vec![pattern.to_owned()], false),
				(vec![pattern.to_owned()], true),
				(large.clone(), false),
				(large, true),
			] {
				let matcher = RegexMatcherBuilder::new()
					.ucp(true)
					.multi_line(true)
					.dotall(crlf)
					.crlf(crlf)
					.jit_if_available(jit)
					.build_many(&patterns)
					.unwrap();
				let what = format!("{pattern:?}: {} patterns, JIT {jit}", patterns.len());
				assert!(same_engine(&matcher), "{what}");
				if patterns.len() == 2 {
					assert!(matcher.pool.code.stopping().is_none(), "{what}: callouts");
				}
				let want = every_match(&matcher, &subject, 0);
				if !matcher.pool.code.plain.jit
					&& let Some(interpreted) = &interpreted
				{
					assert_eq!(&want.0, interpreted, "{what}");
				}
				let found = every_match(&matcher.with_stop(|| false), &subject, 0);
				assert_eq!(found, want, "{what}, with a stop");
			}
		}
	}

	/// The matches of these patterns are the same with a stop and without,
	/// with JIT and without, with UTF and UCP and without, with CRLF
	/// newlines and without, over a subject with CRLF, `é`, `٣` and invalid
	/// UTF-8. The one exception is the JIT fault of
	/// [`a_jit_fault_that_callouts_hide`], which `\s(?<=\s\s)[a-z]` meets
	/// at the LF of each CR LF before `x` with PCRE2 10.50: there the search
	/// with a stop finds what the interpreter finds. The number of such
	/// modes is fixed. Each search runs with the subject recorded, as
	/// grep-searcher records its buffer, so the subject is checked for UTF-8
	/// once for each matcher and not once for each match: checked for each
	/// of the 24,000 matches of `.` by an unoptimized build, such as Bazel's
	/// default, the test took minutes.
	#[test]
	fn matches_are_equal_with_and_without_a_stop() {
		use grep_searcher::region::record;
		const HIDDEN: usize = 1;
		let unit = "a bird flew ABC foo-42 ab..cd hit\r\n \r\nx éx\r\n٣ 7 ";
		let mut subject = unit.repeat(24 * 1024 / unit.len() + 1).into_bytes();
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
			r"(a)?(?(1)b|c)",
			r"(?(?=a)ab|c)",
		];
		let every = |matcher: &RegexMatcher| record(&subject, || every_match(matcher, &subject, 0));
		let mut hidden = 0;
		for pattern in patterns {
			let mut matched = false;
			for (crlf, ucp, jit) in (0..8).map(|i| (i & 1 != 0, i & 2 != 0, i & 4 != 0)) {
				let mut builder = RegexMatcherBuilder::new()
					.ucp(ucp)
					.multi_line(true)
					.crlf(crlf)
					.caseless(pattern == "abc")
					.clone();
				let matcher = builder
					.clone()
					.jit_if_available(jit)
					.build(pattern)
					.unwrap();
				let what = format!("{pattern}: JIT {jit}, CRLF {crlf}, UCP {ucp}");
				assert!(same_engine(&matcher), "{what}");
				let want = every(&matcher);
				matched |= !want.0.is_empty();
				let found = every(&matcher.with_stop(|| false));
				if found != want && jit && crlf {
					let interpreted = builder.jit_if_available(false).build(pattern).unwrap();
					assert_eq!(found, every(&interpreted), "{what}: interpreter");
					eprintln!("{what}: the JIT without a stop finds {want:?}");
					hidden += 1;
					continue;
				}
				assert_eq!(found, want, "{what}");
			}
			assert!(matched || pattern == r"\Ghit", "{pattern}: no match in any mode");
		}
		assert_eq!(hidden, HIDDEN, "modes where a stop hid a JIT fault");
	}

	/// The JIT refuses a conditional group that starts with a callout, and
	/// automatic callouts start each one whose condition is an assertion.
	/// So with JIT, code with one is stopped only between searches, and
	/// runs the JIT with a stop as without one; without JIT it stops
	/// through its callouts. A condition on a group takes callouts.
	#[test]
	fn code_whose_callouts_the_jit_refuses_stops_between_searches() {
		for pattern in [r"(?(?=a)ab|c)", r"(?(?<=a)b|c)", r"x(?(?!y)z|w)", r"(a)?(?(1)b|c)"] {
			let jit = build(&[pattern], true);
			assert!(jit.pool.code.plain.jit, "{pattern}: the JIT compiles the code without callouts");
			let callouts = pattern.starts_with("(a)");
			assert_eq!(jit.pool.code.stopping().is_some(), callouts, "{pattern}: with JIT");
			let interpreted = build(&[pattern], false);
			assert!(interpreted.pool.code.stopping().is_some(), "{pattern}: without JIT");
		}
	}

	/// A JIT stack of up to 10 MiB holds the callouts of code with many
	/// groups, each of which takes 16 bytes per group from it: `(x)` 1,000
	/// to 2,100 times matches with a stop as without, where the default
	/// stack of 32 KiB failed from 1,000 groups with a stop and at 2,100
	/// without. Backtracking that runs out of stack or into the match limit
	/// does so with a stop as without. Callouts also keep a repeated group
	/// from reusing its frame: `\A(a)+a\z` over 300,000 `a` runs out of
	/// 10 MiB with them, and then runs again without them, as without a
	/// stop; the same holds for captures made by a matcher without JIT.
	#[test]
	fn deep_searches_are_the_same_with_a_stop() {
		let subject = "a".repeat(300_000);
		let matcher = build(&[r"\A(a)+a\z"], true);
		let want = (vec![(0, subject.len())], None);
		assert_eq!(every_match(&matcher, subject.as_bytes(), 0), want, "300,000 a");
		let stoppable = matcher.with_stop(|| false);
		MATCH_CALLS.set(0);
		let found = stoppable.find_at(subject.as_bytes(), 0).unwrap();
		assert_eq!(found, Some(Match::new(0, subject.len())), "300,000 a, with a stop");
		assert_eq!(MATCH_CALLS.get(), 2, "300,000 a: pcre2_match calls with a stop");
		let mut captures = build(&[r"\A(a)+a\z"], false).new_captures().unwrap();
		for m in [&matcher, &stoppable] {
			assert!(m.captures_at(subject.as_bytes(), 0, &mut captures).unwrap());
			assert_eq!(captures.get(1), Some(Match::new(subject.len() - 2, subject.len() - 1)));
		}
		for groups in [100, 1000, 2000, 2100] {
			let subject = "x".repeat(groups + 10);
			let matcher = build(&["(x)".repeat(groups)], true);
			assert!(matcher.pool.code.plain.jit, "{groups} groups: JIT");
			let want = (vec![(0, groups)], None);
			assert_eq!(every_match(&matcher, subject.as_bytes(), 0), want, "{groups} groups");
			let found = every_match(&matcher.with_stop(|| false), subject.as_bytes(), 0);
			assert_eq!(found, want, "{groups} groups, with a stop");
		}
		for depth in [100, 500, 1000, 2000, 5000, 20_000] {
			let subject = "a".repeat(depth) + "b";
			for jit in [false, true] {
				let matcher = build(&[r"(?:(a)|b)*c|(a+)+$"], jit);
				let want = every_match(&matcher, subject.as_bytes(), 0);
				let found = every_match(&matcher.with_stop(|| false), subject.as_bytes(), 0);
				eprintln!("depth {depth}, JIT {jit}: {want:?}");
				assert_eq!(found, want, "depth {depth}, JIT {jit}");
			}
		}
	}

	/// PCRE2's JIT, in code without callouts, takes the LF of a CR LF as a
	/// start under CRLF newlines; its interpreter, and the JIT in code with
	/// callouts, move on past the pair after a failed start at the CR when
	/// the pattern names no CR or LF, as PCRE2 documents. So there a search
	/// with a stop finds what the interpreter finds, and one without a stop
	/// differs: `(?m)^\sy` over `ab`, CR, CR, LF and `y`; `\sx` over a
	/// space, CR, LF and `x`; and, with PCRE2 10.50 and not 10.46,
	/// `\s(?<=\s\s)[a-z]` over the same.
	#[test]
	fn a_jit_fault_that_callouts_hide() {
		let rows: [(&str, &[u8], (usize, usize)); 3] = [
			(r"(?m)^\sy", b"ab\r\r\ny", (4, 6)),
			(r"\sx", b" \r\nx", (2, 4)),
			(r"\s(?<=\s\s)[a-z]", b" \r\nx", (2, 4)),
		];
		for (pattern, subject, jit_finds) in rows {
			for (jit, without_stop) in [(false, vec![]), (true, vec![jit_finds])] {
				let matcher = RegexMatcherBuilder::new()
					.crlf(true)
					.multi_line(true)
					.jit_if_available(jit)
					.build(pattern)
					.unwrap();
				let what = format!("{pattern:?}: JIT {jit}");
				assert_eq!(matcher.pool.code.plain.jit, jit, "{what}");
				assert_eq!(every_match(&matcher, subject, 0), (without_stop, None), "{what}");
				let found = every_match(&matcher.with_stop(|| false), subject, 0);
				assert_eq!(found, (vec![], None), "{what}, with a stop");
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
			".*",
			".*",
			"^.*",
			"^.*",
			"(?s).*",
			"(?s).*",
			"(?m)^",
			r"\A",
			"a?",
			"(?i)b",
			"(?i)é",
			"(?<=y)",
			"(?<!a)",
			r"(?<=\n)",
			r"(?<=\n)",
			r"(?<=\n)",
			r"(?<!\r)",
			r"\K",
			r"\R",
			r"\X",
			"x",
			"é",
			"[xy]",
			"",
			r"(?<=\by)",
			r"\b",
			"(a)?(?(1)b|c)",
			"(?(?=x)x|y)",
		];
		const NEXT: &str = r"x x y a é ٣ . .{0,9} (?s).{0,9} \s \w \d \R \X \K \r \n (?<=y)
			(?<=é) (?<=\n) (?<!\r) a? (?i)b $ (?m)$ [^x] \G (*COMMIT) \b (?<=\b.)";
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

	/// A subject of 20,000 bytes and a little more: lines long or short or
	/// none, `x` often or rarely from a random point on, invalid UTF-8, CR,
	/// LF, CRLF and multibyte characters, sometimes ending in one of them,
	/// with two runs of CR, LF and continuation or invalid bytes at random
	/// points.
	fn random_subject(rng: &mut Rng) -> Vec<u8> {
		const NEWLINES: &[&[u8]] = &[b"\n", b"\r\n", b"\r"];
		const INVALID: &[&[u8]] = &[b"\xff", b"\x80", b"\xe9y"];
		const WIDE: &[&str] = &["é", "É", "٣", "e\u{301}"];
		const FILL: &[&[u8]] = &[b"y", b"y", b"y", b"a", b"b", b"B", b" "];
		const RUNS: &[&[u8]] = &[
			b"x\r\n\x80",
			b"\r\n\x80\x80",
			"\r\né".as_bytes(),
			b"\r\r\n",
			b"\r\n\r\n",
			b"\xff\xff",
			b"\xe9y",
		];
		const END: &[&[u8]] = &[b"", b"", b"\r", b"\n", b"\r\n", b"\xff", b"\xe9", b"x\r\n\x80"];
		let len = 20_000;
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
		for _ in 0..2 {
			let run = RUNS[rng.below(RUNS.len())];
			let at = rng.below(len - run.len());
			subject.splice(at..at + run.len(), run.iter().copied());
		}
		subject.extend_from_slice(END[rng.below(END.len())]);
		subject
	}

	/// A start at a random byte of each kind `subject` holds: the first
	/// byte of a character, a continuation byte, an invalid lead byte, CR,
	/// LF, the last byte, and the end.
	fn random_starts(rng: &mut Rng, subject: &[u8]) -> Vec<usize> {
		let kind = |at: usize| match subject.get(at) {
			None => 6,
			Some(_) if at + 1 == subject.len() => 5,
			Some(b'\r') => 3,
			Some(b'\n') => 4,
			Some(byte) if byte & 0xc0 == 0x80 => 1,
			Some(_)
				if std::str::from_utf8(&subject[at..subject.len().min(at + 4)])
					.map_or_else(|e| e.valid_up_to() > 0, |head| !head.is_empty()) =>
			{
				0
			},
			Some(_) => 2,
		};
		let mut spots: [Vec<usize>; 7] = Default::default();
		for at in 0..=subject.len() {
			spots[kind(at)].push(at);
		}
		spots
			.iter()
			.filter(|spots| !spots.is_empty())
			.map(|spots| spots[rng.below(spots.len())])
			.collect()
	}

	/// A stop changes no search: random patterns of [`random_pattern`] over
	/// random subjects of [`random_subject`], from 0 and from
	/// [`random_starts`], with UCP and without, with JIT and without, each
	/// with a stop against the same matcher without one. Matches and
	/// errors (a match limit) are compared. The one exception is the JIT
	/// fault of [`a_jit_fault_that_callouts_hide`]: where the JIT without a
	/// stop differs from the interpreter and the JIT with a stop does not;
	/// the number of such searches is fixed. The seed is fixed.
	#[test]
	fn random_searches_find_the_same_with_a_stop() {
		const HIDDEN: usize = 0;
		let mut rng = Rng(0x5eed);
		let (mut compared, mut failed, mut hidden) = (0, 0, 0);
		for case in 0..500 {
			let pattern = random_pattern(&mut rng);
			let subject = random_subject(&mut rng);
			let (crlf, multi_line, dotall) = (rng.one_in(2), rng.one_in(2), rng.one_in(4));
			let mut starts = random_starts(&mut rng, &subject);
			starts.push(0);
			for (jit, ucp) in [(false, true), (true, true), (false, false), (true, false)] {
				let matcher = RegexMatcherBuilder::new()
					.ucp(ucp)
					.crlf(crlf)
					.multi_line(multi_line)
					.dotall(dotall)
					.jit_if_available(jit)
					.build(&pattern)
					.unwrap();
				let what = format!(
					"case {case}: {pattern:?}, JIT {jit}, UCP {ucp}, CRLF {crlf}, multiline \
					 {multi_line}, dotall {dotall}"
				);
				assert!(same_engine(&matcher), "{what}");
				let stoppable = matcher.with_stop(|| false);
				for &at in &starts {
					let find = |matcher: &RegexMatcher| {
						matcher
							.find_at(&subject, at)
							.map(|m| m.map(|m| (m.start(), m.end())))
							.map_err(|e| e.code)
					};
					let want = find(&matcher);
					failed += usize::from(want.is_err());
					compared += 1;
					let found = find(&stoppable);
					if found != want && jit {
						let interpreted = RegexMatcherBuilder::new()
							.ucp(ucp)
							.crlf(crlf)
							.multi_line(multi_line)
							.dotall(dotall)
							.build(&pattern)
							.unwrap();
						if find(&interpreted) == found {
							eprintln!("{what}, from {at}: the JIT without a stop finds {want:?}");
							hidden += 1;
							continue;
						}
					}
					assert_eq!(found, want, "{what}, from {at}");
				}
			}
		}
		eprintln!(
			"compared {compared} searches; {failed} ended in an error; {hidden} hid a JIT fault"
		);
		assert!(compared > 10 * failed, "compared {compared}, failed {failed}");
		assert_eq!(hidden, HIDDEN, "searches where a stop hid a JIT fault");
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
		MATCH_CALLS.set(0);
		let result = matcher.find_at(subject.as_bytes(), 0);
		let ended = Instant::now();
		let stopped = stopper.join().unwrap();
		assert_eq!(MATCH_CALLS.get(), 1, "pcre2_match calls: the stop came during the search");
		assert!(ended > stopped, "the search ended before the stop: {result:?}");
		assert!(result.is_err(), "a stop ends a search with an error: {result:?}");
		let after = ended - stopped;
		eprintln!("from the stop to the end of the search: {after:?}");
		assert!(after < Duration::from_secs(1), "the search ended {after:?} after the stop");
	}

	/// The stop is asked during the one PCRE2 call, with JIT and without: a
	/// stop that answers yes at its 1,000th question ends the search there
	/// with an error.
	#[test]
	fn a_stop_is_asked_during_the_search() {
		let subject = "a".repeat(1 << 20);
		for jit in [false, true] {
			let asked = Arc::new(AtomicUsize::new(0));
			let seen = Arc::clone(&asked);
			let matcher = build(&[r"[a-z]{64}[0-9]"], jit)
				.with_stop(move || seen.fetch_add(1, Ordering::Relaxed) + 1 >= 1000);
			MATCH_CALLS.set(0);
			let result = matcher.find_at(subject.as_bytes(), 0);
			let code = result.as_ref().map_err(|e| e.code);
			assert_eq!(code.err(), Some(PCRE2_ERROR_CALLOUT), "JIT {jit}: {result:?}");
			let (asked, calls) = (asked.load(Ordering::Relaxed), MATCH_CALLS.get());
			assert_eq!((asked, calls), (1000, 1), "JIT {jit}: questions and pcre2_match calls");
		}
	}

	/// Each callout adds code units to every item: 800 words of 8 letters
	/// are too large for code with callouts, not for code without them.
	/// That code runs in one call with a stop too, which the stop is asked
	/// before.
	#[test]
	fn a_pattern_too_large_for_callouts_matches_and_stops_between_searches() {
		let words = words(800);
		for jit in [false, true] {
			let matcher = RegexMatcherBuilder::new()
				.jit_if_available(jit)
				.build_many(&words)
				.expect("compiles");
			assert!(matcher.pool.code.stopping().is_none(), "JIT {jit}: callouts");
			let mut subject = "x ".repeat(1 << 16);
			subject.push_str(&words[400]);
			let want = Some(Match::new(1 << 17, (1 << 17) + 8));
			let found = matcher.find_at(subject.as_bytes(), 0).unwrap();
			assert_eq!(found, want, "JIT {jit}, without a stop");
			let found = matcher.with_stop(|| false).find_at(subject.as_bytes(), 0);
			assert_eq!(found.unwrap(), want, "JIT {jit}, with a stop");
			let matcher = matcher.with_stop(|| true);
			MATCH_CALLS.set(0);
			let result = matcher.find_at(subject.as_bytes(), 0);
			assert!(result.is_err(), "JIT {jit}: a stop ends a search: {result:?}");
			assert_eq!(MATCH_CALLS.get(), 0, "JIT {jit}: pcre2_match calls after a stop");
		}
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
	fn callouts_keep_start_sensitive_regex_semantics() {
		let subject = format!("ab{}hitcdhit", ".".repeat(8192));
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
		let rc = unsafe { pcre2_pattern_info_8(code.raw, what, (&raw mut value).cast::<c_void>()) };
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
			let main = &matcher.pool.code.plain;
			let invalid = matcher.invalid.as_ref().expect("UCP has a second code");
			assert_eq!(info(main, PCRE2_INFO_ARGOPTIONS) as u32 & PCRE2_MATCH_INVALID_UTF, 0);
			assert_eq!(info(main, PCRE2_INFO_JITSIZE) > 0, jit && jit_supported == 1, "jit {jit}");
			assert_eq!(span(&matcher, "héllo wörld".as_bytes(), 0), Some((0, 6)));
			assert!(invalid.codes.get().is_none(), "valid text built the second code");
			assert_eq!(span(&matcher, b"h\xffllo", 0), Some((0, 1)));
			assert_eq!(span(&matcher, b"h\xffllo", 1), Some((2, 5)));
			let second = &invalid.codes().expect("second code compiled").plain;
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

	/// A recorded buffer is checked once per recording. A slice of it is
	/// valid when no invalid sequence of the buffer starts in it and it
	/// starts and ends on character boundaries, also past an invalid byte.
	/// A new recording of the same memory is checked again, so a cache keyed
	/// by address would fail here. Outside the recorded buffer the slice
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
			assert!(is_valid_utf8(&buf[6..]), "past the invalid byte");
			assert!(!is_valid_utf8(&buf[4..]), "holds the invalid byte");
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

	/// Failure mode: the shortcut for slices before a buffer's first invalid
	/// byte calls a slice valid that is not, and the main code then gets
	/// invalid UTF-8 with `PCRE2_NO_UTF_CHECK`. For every slice of buffers
	/// with invalid bytes in each place, the full check of a slice by itself
	/// and through the buffer's spans agree, the shortcut may only say yes
	/// where the full check does, and it must say yes for the valid slices
	/// before the first invalid byte, the case it exists for. What a
	/// match-data block learned is not taken for a new recording of the same
	/// memory, nor for a recording on another thread, where the block can
	/// move: recording numbers counted per thread made two fresh threads'
	/// first buffers share a number.
	#[test]
	fn valid_prefix_shortcut_agrees_with_the_full_check() {
		use grep_searcher::region::record;
		let mut rng = Rng(0x005e_ed0f_5a1d);
		let mut shortcut = 0;
		for _ in 0..300 {
			let buf = random_haystack(&mut rng, 12);
			let first = std::str::from_utf8(&buf).map_or_else(|e| e.valid_up_to(), |_| buf.len());
			let before = REGION_VALID_UP_TO.get();
			record(&buf, || {
				assert!(!in_valid_prefix(before, &buf), "learned from another recording");
				is_valid_utf8(&buf);
				let learned = REGION_VALID_UP_TO.get();
				for start in 0..=buf.len() {
					for end in start..=buf.len() {
						let slice = &buf[start..end];
						SLICE_MAX.set(0);
						let by_buffer = is_valid_utf8(slice);
						SLICE_MAX.set(SLICE_CHECK_MAX);
						let full = is_valid_utf8(slice);
						assert_eq!(by_buffer, full, "{buf:?}[{start}..{end}]: the two checks");
						if in_valid_prefix(learned, slice) {
							shortcut += 1;
							assert!(full, "{buf:?}[{start}..{end}]");
						} else if full && end <= first && !slice.is_empty() {
							let boundary = |i| is_char_start(&buf, i);
							assert!(!boundary(start) || !boundary(end), "{buf:?}[{start}..{end}]");
						}
					}
				}
			});
		}
		assert!(shortcut > 1000, "the shortcut answered {shortcut} times");
		let buf = b"ab\xffc".to_vec();
		let learned = record(&buf, || {
			is_valid_utf8(&buf);
			REGION_VALID_UP_TO.get()
		});
		record(&buf, || assert!(!in_valid_prefix(learned, &buf[..2]), "a new recording"));
		let learned = std::thread::spawn(|| {
			let valid = b"abcd".to_vec();
			record(&valid, || {
				is_valid_utf8(&valid);
				REGION_VALID_UP_TO.get()
			})
		})
		.join()
		.expect("first thread");
		let taken = std::thread::spawn(move || {
			let invalid = b"\xff\xff\xff\xff".to_vec();
			record(&invalid, || in_valid_prefix(learned, &invalid))
		})
		.join()
		.expect("second thread");
		assert!(!taken, "a fresh thread's first recording took another thread's fact");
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

	/// Text that is not valid UTF-8 runs the stretch, the main code's
	/// interpreter over the valid run around the start offset, and where that
	/// holds no match, the second code, which has its own code with callouts,
	/// never JIT-compiled, also when the main code is. A stop that answers
	/// yes at its 1,000th question ends the search with an error: in the
	/// stretch over a long valid run, after one PCRE2 call, and in the second
	/// code after a short one, after two.
	#[test]
	fn a_stop_is_asked_during_a_search_of_invalid_utf8() {
		use pcre2_sys::PCRE2_INFO_ARGOPTIONS;
		let mut long_run = "a".repeat(1 << 20).into_bytes();
		long_run.push(0xff);
		let mut short_run = b"ab\xff".to_vec();
		short_run.extend_from_slice(&long_run);
		for jit in [false, true] {
			for (run, subject, calls, routes) in
				[("long", &long_run, 1, [0, 1, 0]), ("short", &short_run, 2, [0, 1, 1])]
			{
				let what = format!("JIT {jit}, {run} valid run");
				let asked = Arc::new(AtomicUsize::new(0));
				let seen = Arc::clone(&asked);
				let matcher = build(&[r"[a-z]{64}[0-9]"], jit)
					.with_stop(move || seen.fetch_add(1, Ordering::Relaxed) + 1 >= 1000);
				MATCH_CALLS.set(0);
				ROUTES.set([0; 3]);
				let result = matcher.find_at(subject, 0);
				let code = result.as_ref().map_err(|e| e.code);
				assert_eq!(code.err(), Some(PCRE2_ERROR_CALLOUT), "{what}: {result:?}");
				let (asked, got) = (asked.load(Ordering::Relaxed), MATCH_CALLS.get());
				assert_eq!((asked, got), (1000, calls), "{what}: questions and pcre2_match calls");
				assert_eq!(ROUTES.get(), routes, "{what}: routes (main, stretch, second)");
				let codes = matcher.invalid.as_ref().unwrap().codes().unwrap();
				let stopping = codes.stopping().expect("the second code has callouts");
				assert!(!codes.plain.jit && !stopping.jit, "{what}: the second code has no JIT");
				assert_ne!(info(stopping, PCRE2_INFO_ARGOPTIONS) as u32 & PCRE2_MATCH_INVALID_UTF, 0);
			}
		}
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

	/// The search as it ran before the stretch: the main code over a valid
	/// haystack, else the second code, from the start moved to a character
	/// start.
	fn reference(
		matcher: &RegexMatcher,
		md: &mut MatchData,
		haystack: &[u8],
		at: usize,
	) -> Result<Option<Match>, Error> {
		let mut at = at;
		while !is_char_start(haystack, at) {
			at += 1;
		}
		if simdutf8::basic::from_utf8(haystack).is_ok() {
			md.find(&matcher.pool.code, haystack, at, PCRE2_NO_UTF_CHECK, None)
		} else {
			md.find(matcher.invalid.as_ref().expect("UCP").codes()?, haystack, at, 0, None)
		}
	}

	/// Every group of the match a search left in `md`, or its error code.
	type Groups = Result<Option<Vec<Option<(usize, usize)>>>, i32>;

	/// The groups of `found`, a search that left its match in `md`.
	fn groups(md: &MatchData, found: &Result<Option<Match>, Error>, count: usize) -> Groups {
		match found {
			Err(err) => Err(err.code),
			Ok(None) => Ok(None),
			Ok(Some(_)) => Ok(Some((0..count).map(|i| md.get(i)).collect())),
		}
	}

	/// Asserts that a search of `haystack` from `at` finds what the
	/// reference finds; `what` names the case.
	fn compare(matcher: &RegexMatcher, haystack: &[u8], at: usize, what: &dyn Fn() -> String) {
		let (mut ours, mut theirs) = (matcher.pool.get(), matcher.pool.get());
		let found = matcher.search(&mut ours, haystack, at);
		let expected = reference(matcher, &mut theirs, haystack, at);
		let count = matcher.capture_count;
		assert_eq!(groups(&ours, &found, count), groups(&theirs, &expected, count), "{}", what());
		matcher.pool.put(ours);
		matcher.pool.put(theirs);
	}

	/// Pieces of patterns: every item that reads near the edges of the part
	/// of a haystack that PCRE2 checks, and items that read nothing there.
	const ATOMS: &[&str] = &[
		"^",
		"(?m)^",
		"(?-m)^",
		"$",
		"(?m)$",
		"(?-m)$",
		r"\A",
		r"\z",
		r"\Z",
		r"\G",
		r"\b",
		r"\B",
		r"(?<=\by)",
		r"(?<=\b.)",
		r"(?<=^a)",
		r"(?m)(?<=^a)",
		r"(?<=\n)",
		r"(?<=\r)",
		r"(?<=\x{85})",
		r"(?<=\s)",
		r"(?<!\w)",
		r"(?<=ab|é)",
		r"(?<=.{3})",
		r"\X",
		r"\R",
		r"a\Kb",
		r"\K",
		"(*COMMIT)",
		"(*SKIP)",
		"(*PRUNE)",
		"(*SKIP)(*FAIL)",
		r"(?=.*\z)",
		r"(?=.*$)",
		r"\C",
		"",
		"a",
		"b",
		"y",
		"é",
		"中",
		r"\w",
		r"\w+",
		r"\W",
		r"\s",
		r"\s*",
		r"\d",
		".",
		".*",
		".+?",
		"(?s).",
		"x*",
		"a?",
		"[^a]",
		r"\p{Han}",
		"(a|b)",
		"(y|)",
		r"\n",
		r"\r",
		r"\N",
		r"\h",
		r"\v",
	];

	/// Newline conventions a pattern can set; the empty one twice, as the
	/// builder's is the most common.
	const NEWLINES: &[&str] =
		&["", "", "(*CR)", "(*LF)", "(*CRLF)", "(*ANY)", "(*ANYCRLF)", "(*NUL)"];

	/// Pieces of haystacks: valid text of each width and each newline, and
	/// invalid sequences, among them ones PCRE2 decodes as a newline.
	const TOKENS: &[&[u8]] = &[
		b"a",
		b"b",
		b"y",
		b"x",
		b"1",
		b"_",
		b" ",
		b"\n",
		b"\r",
		b"\r\n",
		b"\x0b",
		b"\x0c",
		b"\0",
		"é".as_bytes(),
		"中".as_bytes(),
		"\u{1f1e6}".as_bytes(),
		"\u{85}".as_bytes(),
		"\u{2028}".as_bytes(),
		b"\xff",
		b"\x80",
		b"\xc3",
		b"\xe2\x80",
		b"\xc0\x8a",
		b"\xe2\x80(",
		b"\xf4\x90\x80\x80",
	];

	/// One to three atoms, sometimes alternated, under a newline convention.
	fn random_edge_pattern(rng: &mut Rng) -> String {
		let mut pattern = NEWLINES[rng.below(NEWLINES.len())].to_owned();
		for i in 0..=rng.below(3) {
			if i > 0 && rng.below(4) == 0 {
				pattern.push('|');
			}
			pattern.push_str(ATOMS[rng.below(ATOMS.len())]);
		}
		pattern
	}

	/// Up to `tokens` random tokens.
	fn random_haystack(rng: &mut Rng, tokens: usize) -> Vec<u8> {
		let mut haystack = Vec::new();
		for _ in 0..rng.below(tokens + 1) {
			haystack.extend_from_slice(TOKENS[rng.below(TOKENS.len())]);
		}
		haystack
	}

	/// Failure mode: a search of invalid UTF-8 ran the second code, which
	/// checks from the start to the next invalid byte on every call, so a
	/// search per match took time quadratic in the text. The main code's
	/// interpreter now searches the valid stretch at the start, and must
	/// find what the second code finds: the same span and groups, or the
	/// same error, from every start, for patterns of the items that read
	/// near the stretch's edges, under every newline convention and builder
	/// option, over whole haystacks and recorded slices cut anywhere.
	#[test]
	fn stretch_search_gives_what_the_second_code_gives() {
		use grep_searcher::region::record;
		// A longer run: PCRE2_STRETCH_CASES=40000 PCRE2_STRETCH_SEED=7.
		let env = |name: &str, default: u64| {
			std::env::var(name)
				.ok()
				.and_then(|v| v.parse().ok())
				.unwrap_or(default)
		};
		let cases = env("PCRE2_STRETCH_CASES", 1500) as usize;
		let mut rng = Rng(0x9e37_79b9_7f4a_7c15 ^ env("PCRE2_STRETCH_SEED", 0));
		let (mut searches, mut skipped) = (0usize, 0usize);
		ROUTES.set([0; 3]);
		for case in 0..cases {
			let pattern = random_edge_pattern(&mut rng);
			let (jit, crlf, multi) = (rng.below(2) == 1, rng.below(2) == 1, rng.below(2) == 1);
			let mut builder = RegexMatcherBuilder::new();
			builder
				.utf(true)
				.ucp(true)
				.jit_if_available(jit)
				.crlf(crlf)
				.multi_line(multi);
			// The builder wraps a pattern in a group, where a newline verb is
			// an error: such a pattern, and every other one, is also compiled
			// as it stands.
			let built = if pattern.starts_with("(*") || case % 2 == 1 {
				builder.compile(pattern.clone(), false)
			} else {
				builder.build(&pattern)
			};
			let Ok(matcher) = built else {
				skipped += 1;
				continue;
			};
			for _ in 0..12 {
				let hay = random_haystack(&mut rng, 12);
				let what = |at: usize| {
					format!(
						"case {case}: {pattern:?} jit {jit} crlf {crlf} multi {multi}, {hay:?} from {at}"
					)
				};
				for at in 0..=hay.len() {
					compare(&matcher, &hay, at, &|| what(at));
					searches += 1;
				}
				record(&hay, || {
					for _ in 0..4 {
						let h0 = rng.below(hay.len() + 1);
						let h1 = h0 + rng.below(hay.len() - h0 + 1);
						let slice = &hay[h0..h1];
						// Checked by itself, then through the buffer's spans.
						for slice_max in [SLICE_CHECK_MAX, 0] {
							SLICE_MAX.set(slice_max);
							for at in 0..=slice.len() {
								compare(&matcher, slice, at, &|| {
									format!("{}, slice {h0}..{h1}, slice max {slice_max}", what(at))
								});
								searches += 1;
							}
						}
						SLICE_MAX.set(SLICE_CHECK_MAX);
					}
				});
			}
		}
		let routes = ROUTES.get();
		let [main, stretch, second] = routes;
		eprintln!(
			"{searches} searches, {skipped} of {cases} patterns not compiled; routes: main {main}, \
			 stretch {stretch}, second {second}"
		);
		assert!(skipped < cases / 4, "{skipped} patterns did not compile");
		assert!(stretch > searches / 4, "the stretch ran {stretch} of {searches} times");
		assert!(second > searches / 20, "the second code ran {second} of {searches} times");
	}

	/// Two cases the comparison above found. A slice that ends after a whole
	/// character, where the buffer goes on with a stray continuation byte,
	/// does not end inside a character. Under `(*CRLF)`, the `\r` of a
	/// `\r\n` whose `\n` is where PCRE2 starts checking still makes a line
	/// start after the `\n`. The slice of the first case goes through the
	/// buffer's spans, where it was found.
	#[test]
	fn stretch_edge_cases() {
		ROUTES.set([0; 3]);
		SLICE_MAX.set(0);
		let buf = b"\xe2\x80(a\x80\xc3\xa9ab";
		grep_searcher::region::record(buf, || {
			for jit in [false, true] {
				let matcher = ucp("a?", jit);
				compare(&matcher, &buf[..4], 3, &|| format!("a? jit {jit}"));
				assert_eq!(span(&matcher, &buf[..4], 3), Some((3, 4)), "jit {jit}");
			}
		});
		let hay = b"\xf4\x90\x80\x80\r\n\n";
		let mut builder = RegexMatcherBuilder::new();
		builder.utf(true).ucp(true);
		let matcher = builder.compile("(*CRLF)(?m)^x*".to_owned(), false).unwrap();
		compare(&matcher, hay, 5, &|| "(*CRLF)(?m)^x*".to_owned());
		assert_eq!(span(&matcher, hay, 5), Some((6, 6)));
		assert_eq!(ROUTES.get()[Route::Stretch as usize], 6);
	}

	/// Three callers that search one buffer match after match.
	#[derive(Clone, Copy, Debug)]
	enum Caller {
		/// `Scanner::scan` in line mode: a buffer search.
		Confirm,
		/// `Scanner::scan` in multiline mode.
		Multi,
		/// grep-searcher's multi-line search: a slice search per match.
		MultiLine,
	}

	/// Runs `caller` with `matcher` over `buf` and returns the number of
	/// matches (or blocks) it reports.
	fn run(caller: Caller, matcher: &RegexMatcher, buf: &[u8]) -> u64 {
		use super::super::scan::{ScanParams, Scanner};
		match caller {
			Caller::Confirm | Caller::Multi => {
				let multi = matches!(caller, Caller::Multi);
				Scanner::default()
					.scan(matcher, multi, multi, buf, &ScanParams::default(), &mut Vec::new())
					.expect("scan")
					.count
			},
			Caller::MultiLine => {
				let mut blocks = 0;
				grep_searcher::SearcherBuilder::new()
					.multi_line(true)
					.build()
					.search_slice(
						matcher,
						buf,
						grep_searcher::sinks::Bytes(|_, _| {
							blocks += 1;
							Ok(true)
						}),
					)
					.expect("search");
				blocks
			},
		}
	}

	/// `len` bytes of 64-byte pieces, each with one word, ending in a
	/// newline when `lines`, with one invalid byte at `stray`.
	fn text(len: usize, lines: bool, stray: usize) -> Vec<u8> {
		let piece = format!("{}ab{}", " ".repeat(61), if lines { '\n' } else { ' ' });
		let mut text = piece.repeat(len / piece.len()).into_bytes();
		let last = text.len() - 1;
		text[stray.min(last)] = 0xff;
		text
	}

	/// The bytes checked for UTF-8 and the matches found when `caller`
	/// runs the pattern of the finding over `buf`.
	fn work(caller: Caller, buf: &[u8]) -> (usize, u64) {
		let matcher = ucp(r"(?<=\w)\w+", true);
		CHECKED.set(0);
		let found = run(caller, &matcher, buf);
		(CHECKED.get(), found)
	}

	/// The most bytes a search may check per byte of its buffer.
	const WORK_PER_BYTE: usize = 8;

	/// Failure mode: with one invalid byte in a buffer, every search of the
	/// buffer or of its rest checked it up to that byte or the end again,
	/// so the grep tool took 62.7 s over 1 MiB. Each caller now checks a
	/// bounded number of bytes per byte of a 4 MiB buffer, with the byte at
	/// the start, in the middle or at the end, over many lines or one line.
	#[test]
	fn work_per_buffer_is_linear() {
		const LEN: usize = 4 << 20;
		for lines in [true, false] {
			for stray in [0, LEN / 2, LEN] {
				let buf = text(LEN, lines, stray);
				for caller in [Caller::Confirm, Caller::Multi, Caller::MultiLine] {
					let (checked, found) = work(caller, &buf);
					let what = format!("{caller:?}, lines {lines}, stray byte at {stray}");
					eprintln!("{what}: {checked} bytes checked, {found} found");
					assert!(found > 0, "{what}: nothing found");
					assert!(checked <= WORK_PER_BYTE * buf.len(), "{what}: {checked} bytes checked");
				}
			}
		}
	}

	/// Control for [`work_per_buffer_is_linear`]: without the stretch, as
	/// before it, the same count exceeds the bound on a 64 KiB buffer with
	/// the invalid byte at the end, which every search holds, for every
	/// caller. So the count sees the work the stretch saves.
	#[test]
	fn work_without_the_stretch_exceeds_the_bound() {
		const LEN: usize = 64 << 10;
		NO_STRETCH.set(true);
		for caller in [Caller::Confirm, Caller::Multi, Caller::MultiLine] {
			let buf = text(LEN, true, LEN);
			let (checked, found) = work(caller, &buf);
			eprintln!("{caller:?} without the stretch: {checked} bytes checked, {found} found");
			assert!(checked > 20 * WORK_PER_BYTE * buf.len(), "{caller:?}: {checked} bytes checked");
		}
		NO_STRETCH.set(false);
	}

	/// Failure mode: the matcher found every invalid sequence of a buffer
	/// before its first search, one sequence at a time. A binary file is
	/// searched once, for a first match, so over this repository's tree the
	/// grep tool took twice as long. Now one search of 1 MiB of random
	/// bytes checks them about twice: once whole, and once by the second
	/// code; finding the sequences stops soon after the start. Control: with
	/// all sequences found at once, the count exceeds the bound.
	#[test]
	fn one_search_of_a_binary_buffer_checks_it_about_twice() {
		const LEN: usize = 1 << 20;
		let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
		let mut buf: Vec<u8> = (0..LEN).map(|_| rng.below(256) as u8).collect();
		buf[0] = 0;
		let matcher = ucp(r"(?<=\w)zqzq\w+", true);
		let checked = |eager: bool| {
			EAGER_SPANS.set(eager);
			CHECKED.set(0);
			assert_eq!(run(Caller::Confirm, &matcher, &buf), 0);
			EAGER_SPANS.set(false);
			CHECKED.get()
		};
		let (lazy, eager) = (checked(false), checked(true));
		eprintln!("{lazy} bytes checked, {eager} with all sequences found at once");
		assert!(lazy >= 2 * LEN, "{lazy} bytes checked: the count missed a pass");
		assert!(lazy <= 2 * LEN + 4096, "{lazy} bytes checked");
		assert!(eager > 2 * LEN + 4096, "control: {eager} bytes checked");
	}

	/// Failure mode: grep-searcher searches a streamed file line by line,
	/// and in a binary file an invalid sequence starts every few bytes. The
	/// search of each line found the buffer's invalid sequences up to that
	/// line, one sequence at a time, so a 10 MB image took twice as long as
	/// with the second code alone. Now each line is checked by itself: over
	/// 1 MiB of random bytes, about two bytes checked per byte. Control: with
	/// every line checked through the buffer's spans, about three.
	#[test]
	fn a_streamed_binary_file_is_checked_about_twice() {
		use super::super::scan::{ScanParams, scan_reader};
		const LEN: usize = 1 << 20;
		let mut rng = Rng(0x0b1a_4a7e_5eed_0001);
		let buf: Vec<u8> = (0..LEN).map(|_| rng.below(256) as u8).collect();
		let lines = memchr::memchr_iter(b'\n', &buf).count() + 1;
		let matcher = ucp(r"(?<=\w)zqzq\w+", true);
		let params = ScanParams { text: true, ..ScanParams::default() };
		let checked = |slice_max: usize| {
			SLICE_MAX.set(slice_max);
			CHECKED.set(0);
			let outcome = scan_reader(&matcher, &buf[..], &params, &mut Vec::new()).expect("scan");
			SLICE_MAX.set(SLICE_CHECK_MAX);
			assert_eq!(outcome.count, 0, "slice max {slice_max}");
			CHECKED.get()
		};
		let (by_line, by_buffer) = (checked(SLICE_CHECK_MAX), checked(0));
		eprintln!("{lines} lines: {by_line} bytes checked; {by_buffer} through the buffer's spans");
		assert!(by_line >= 2 * (LEN - 2 * lines), "{by_line} bytes checked: the count missed a pass");
		assert!(by_line <= 2 * LEN + LEN / 16, "{by_line} bytes checked");
		assert!(by_buffer > 2 * LEN + LEN / 2, "control: {by_buffer} bytes checked");
	}

	/// Failure mode: after an empty match, grep-searcher's multi-line search
	/// steps one byte, into the next character when that is not ASCII, and
	/// hands the matcher a slice that starts inside it, which is not valid
	/// UTF-8. The second code checked such a slice from the start offset to
	/// its end on every search, so valid CJK text searched for `\b` with
	/// `rg -U -P` took 10.1 s over 400 KB. The stretch searches it now: over
	/// 1 MiB, a bounded number of bytes checked per byte. Control: without
	/// the stretch, as before, the count exceeds the bound on 64 KiB, with
	/// the same blocks found.
	#[test]
	fn valid_cjk_text_after_empty_matches_is_linear() {
		let matcher = ucp(r"\b", true);
		let cjk = |len: usize| "中文 字 \n".repeat(len / 12).into_bytes();
		let buf = cjk(1 << 20);
		CHECKED.set(0);
		ROUTES.set([0; 3]);
		let found = run(Caller::MultiLine, &matcher, &buf);
		let (checked, routes) = (CHECKED.get(), ROUTES.get());
		eprintln!("1 MiB: {checked} bytes checked, {found} blocks, routes {routes:?}");
		assert!(found > 0, "nothing found");
		assert!(routes[Route::Stretch as usize] > 0, "routes {routes:?}");
		assert!(checked <= WORK_PER_BYTE * buf.len(), "{checked} bytes checked");
		let small = cjk(64 << 10);
		let with = run(Caller::MultiLine, &matcher, &small);
		NO_STRETCH.set(true);
		CHECKED.set(0);
		let without = run(Caller::MultiLine, &matcher, &small);
		NO_STRETCH.set(false);
		let checked = CHECKED.get();
		eprintln!("64 KiB without the stretch: {checked} bytes checked");
		assert_eq!(with, without, "blocks with the stretch and without");
		assert!(checked > 20 * WORK_PER_BYTE * small.len(), "control: {checked} bytes checked");
	}
}
