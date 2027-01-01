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
	sync::{Arc, LazyLock, OnceLock},
};

use grep_matcher::{Captures, Match, Matcher};
use parking_lot::Mutex;
use pcre2_sys::{
	PCRE2_AUTO_CALLOUT, PCRE2_CASELESS, PCRE2_CONFIG_VERSION, PCRE2_DOTALL, PCRE2_ERROR_CALLOUT,
	PCRE2_ERROR_JIT_STACKLIMIT, PCRE2_ERROR_NOMATCH, PCRE2_EXTRA_ASCII_BSD, PCRE2_INFO_CAPTURECOUNT,
	PCRE2_INFO_NAMECOUNT, PCRE2_INFO_NAMEENTRYSIZE, PCRE2_INFO_NAMETABLE, PCRE2_JIT_COMPLETE,
	PCRE2_MATCH_INVALID_UTF, PCRE2_MULTILINE, PCRE2_NEWLINE_ANYCRLF, PCRE2_UCP, PCRE2_UNSET,
	PCRE2_UTF, pcre2_code_8, pcre2_code_free_8, pcre2_compile_8, pcre2_compile_context_8,
	pcre2_compile_context_create_8, pcre2_compile_context_free_8, pcre2_config_8,
	pcre2_get_error_message_8, pcre2_get_ovector_count_8, pcre2_get_ovector_pointer_8,
	pcre2_jit_compile_8, pcre2_jit_stack_8, pcre2_jit_stack_assign_8, pcre2_jit_stack_create_8,
	pcre2_jit_stack_free_8, pcre2_match_8, pcre2_match_context_8, pcre2_match_context_create_8,
	pcre2_match_context_free_8, pcre2_match_data_8, pcre2_match_data_create_from_pattern_8,
	pcre2_match_data_free_8, pcre2_pattern_info_8, pcre2_set_compile_extra_options_8,
	pcre2_set_newline_8,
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

	/// Runs one match of `code` over `subject` from `start`; `stop` ends it
	/// through the callouts of code compiled with them.
	fn find(
		&mut self,
		code: &Code,
		data: *mut pcre2_match_data_8,
		subject: &[u8],
		start: usize,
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
		unsafe {
			if let Some(stop) = &stop {
				pcre2_set_callout_8(context, Some(check_stop), ptr::from_ref(stop).cast_mut().cast());
			}
			let rc = pcre2_match_8(code.raw, subject.as_ptr(), subject.len(), start, 0, data, context);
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
		Self { data, ovector_ptr, ovector_count, context: None }
	}

	/// Runs a match of `codes` on `subject` starting at `start`: one PCRE2
	/// call over the whole subject, with `stop` asked before it and, in
	/// code with callouts, during it.
	fn find(
		&mut self,
		codes: &Codes,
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
		let context = self.context.get_or_insert_with(MatchContext::new);
		let plain = &codes.plain;
		let rc = match stop {
			Some(stop) if stop() => PCRE2_ERROR_CALLOUT,
			Some(stop) => match codes.stopping() {
				Some(code) => match context.find(code, self.data, subject, start, Some(stop)) {
					// Callouts take JIT stack, and keep a repeated group from
					// reusing its frame: a search that runs out of stack with
					// them runs again without them.
					PCRE2_ERROR_JIT_STACKLIMIT => context.find(plain, self.data, subject, start, None),
					rc => rc,
				},
				None => context.find(plain, self.data, subject, start, None),
			},
			None => context.find(plain, self.data, subject, start, None),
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
		self.pool.code.stopping();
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
		let codes =
			Codes { plain, stopping: OnceLock::new(), source: (self.clone(), singlepat, options) };
		Ok(RegexMatcher {
			capture_names: names,
			capture_count,
			pool: MatchDataPool::new(codes),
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
		/// The `pcre2_match` calls of this thread's searches with a stop.
		pub(super) static MATCH_CALLS: Cell<usize> = const { Cell::new(0) };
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
	/// UTF-8.
	#[test]
	fn matches_are_equal_with_and_without_a_stop() {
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
		for pattern in patterns {
			let mut matched = false;
			for (crlf, ucp, jit) in (0..8).map(|i| (i & 1 != 0, i & 2 != 0, i & 4 != 0)) {
				let matcher = RegexMatcherBuilder::new()
					.ucp(ucp)
					.multi_line(true)
					.crlf(crlf)
					.caseless(pattern == "abc")
					.jit_if_available(jit)
					.build(pattern)
					.unwrap();
				let what = format!("{pattern}: JIT {jit}, CRLF {crlf}, UCP {ucp}");
				assert!(same_engine(&matcher), "{what}");
				let want = every_match(&matcher, &subject, 0);
				matched |= !want.0.is_empty();
				assert_eq!(every_match(&matcher.with_stop(|| false), &subject, 0), want, "{what}");
			}
			assert!(matched || pattern == r"\Ghit", "{pattern}: no match in any mode");
		}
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

	/// PCRE2's JIT, in code without callouts, takes the spot between the CR
	/// and the LF of a CR CR LF for a line start under CRLF newlines; its
	/// interpreter, and the JIT in code with callouts, do not. So there a
	/// search with a stop finds what the interpreter finds, and one without
	/// a stop differs: `(?m)^\sy` over `ab`, CR, CR, LF and `y`.
	#[test]
	fn a_jit_fault_that_callouts_hide() {
		let subject = b"ab\r\r\ny";
		for (jit, without_stop) in [(false, vec![]), (true, vec![(4, 6)])] {
			let matcher = RegexMatcherBuilder::new()
				.crlf(true)
				.multi_line(true)
				.jit_if_available(jit)
				.build(r"(?m)^\sy")
				.unwrap();
			assert_eq!(matcher.pool.code.plain.jit, jit);
			assert_eq!(every_match(&matcher, subject, 0), (without_stop, None), "JIT {jit}");
			let found = every_match(&matcher.with_stop(|| false), subject, 0);
			assert_eq!(found, (vec![], None), "JIT {jit}, with a stop");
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
