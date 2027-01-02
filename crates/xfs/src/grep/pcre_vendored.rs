//! Searches that PCRE2 10.46, the version pcre2-sys 0.2.10 bundles, got
//! wrong, run on the vendored PCRE2 10.50 through the grep engine's matcher
//! (`super::pcre`) and as the zsh `pcre` module calls PCRE2.
//!
//! - Reads outside the subject. PCRE2 10.46 stepped back past the part of the
//!   subject that was checked as UTF-8: with `PCRE2_MATCH_INVALID_UTF`, the
//!   interpreter in a variable-length lookbehind, `\X` and the newline test of
//!   multiline `^` with CRLF newlines; where the check began at the longest
//!   lookbehind before the start offset (the zsh module), a lookbehind nested
//!   in a lookbehind and `\X`. `\C` backtracking over a four-byte character
//!   read past the end, and so did the JIT's `\b` and `\B` after an invalid
//!   last byte.
//! - A `\K` reached through a subroutine call from a lookahead set the match
//!   start after its end, which `grep-matcher` refuses with a panic. PCRE2
//!   10.50 reports an error.
//! - The JIT's stack. A `{0}` group before a run of identical atomic groups
//!   made the compiled code write outside its stack frame.
//! - Wrong results. The JIT missed matches the interpreter finds (repeat
//!   resets, a non-atomic lookbehind) and took a run of flags as one `\X`; both
//!   engines missed class members and backtracking into `(?R)`; the interpreter
//!   stopped a fixed-length lookbehind, `\b` and `\B` at the checked part of
//!   the subject, where the JIT and Perl look further.
//!
//! The grep engine searches valid UTF-8 with its main code (the JIT when it
//! is on) and `PCRE2_NO_UTF_CHECK`, and other text with a second code that
//! has `PCRE2_MATCH_INVALID_UTF`, in the interpreter only. Every row runs
//! with `OMP_PCRE2_JIT` on and off.
//!
//! A fault can end the process, so each case runs in a child process: a crash
//! is a failed assertion here, not the end of the test run. The child puts
//! the subject flush against an inaccessible page, before it or after it, so
//! that a read outside the subject faults also where it would land on
//! readable memory. Where no guard page can be made (not Unix), the subject is
//! a plain heap copy.

use std::{collections::BTreeMap, process::Command};

use grep_matcher::Matcher;

use super::{Engine, Mode, SearchOptions, search};

/// The variable naming the case a child process runs.
const CASE_VAR: &str = "OMP_XFS_PCRE_VENDORED_CASE";

/// Regional indicators A to E: two of them make a flag.
const REGIONAL_INDICATORS: [&[u8]; 5] = [
	b"\xf0\x9f\x87\xa6",
	b"\xf0\x9f\x87\xa7",
	b"\xf0\x9f\x87\xa8",
	b"\xf0\x9f\x87\xa9",
	b"\xf0\x9f\x87\xaa",
];

/// Four regional indicators: two flags.
const FOUR_REGIONAL_INDICATORS: &[u8] =
	b"\xf0\x9f\x87\xa6\xf0\x9f\x87\xa7\xf0\x9f\x87\xa8\xf0\x9f\x87\xa9";

/// How a row searches.
#[derive(Clone, Copy, Debug)]
enum Search {
	/// `find_at` from this start offset.
	Find(usize),
	/// The grep scanner over the whole subject, in line mode.
	Scan,
}

/// Which PCRE2 matcher a row uses.
#[derive(Clone, Copy, Debug)]
enum Via {
	/// The grep engine ([`Engine::compile`]): the pattern must be one that
	/// only PCRE2 takes.
	Grep,
	/// The grep engine's PCRE2 matcher with CR, LF and CRLF newlines, as
	/// `rg -P --crlf` builds it.
	Crlf,
	/// PCRE2 directly, as the zsh `pcre` module calls it: UTF without
	/// `PCRE2_MATCH_INVALID_UTF`, no JIT, and PCRE2's own UTF check, which
	/// starts at the longest lookbehind before the start offset.
	Zsh,
}

/// One pattern and subject, and the results accepted from it, with the
/// interpreter and with the JIT.
struct Row {
	pattern: String,
	subject: &'static [u8],
	via:     Via,
	search:  Search,
	/// Accepted results as the child prints them: `none`, `START..END`,
	/// `lines N,M`, or `error` for any PCRE2 search error (a JIT stack
	/// limit).
	accept:  &'static [&'static str],
}

fn row(
	pattern: &str,
	subject: &'static [u8],
	search: Search,
	accept: &'static [&'static str],
) -> Row {
	Row { pattern: pattern.to_owned(), subject, via: Via::Grep, search, accept }
}

fn row_via(
	via: Via,
	pattern: &str,
	subject: &'static [u8],
	search: Search,
	accept: &'static [&'static str],
) -> Row {
	Row { pattern: pattern.to_owned(), subject, via, search, accept }
}

fn rows() -> Vec<Row> {
	use Search::{Find, Scan};
	use Via::{Crlf, Zsh};
	vec![
		// Invalid UTF-8, interpreter. A variable-length lookbehind over a
		// subject that starts with a continuation byte: read one byte before
		// the subject.
		row(r"(?<=a{1,2})X", b"\x80X", Find(0), &["none"]),
		// `\X` over two regional indicators after a continuation byte: read
		// before the subject while counting regional indicators back.
		row(r"\X\X", b"\x80\xf0\x9f\x87\xa6\xf0\x9f\x87\xa7", Find(0), &["none"]),
		// A lookbehind that starts on the invalid byte `ff`: read past the end
		// of the subject, then the Unicode tables out of range.
		row(r"(?<=\d{1,3})x", b"\xffx", Find(0), &["none"]),
		row(r"(?<=\d{1,3})x", b"a\xffx", Find(0), &["none"]),
		// The same read found `x` after the single byte `ff`.
		row(r"(?<=.{1,2})x", b"\xffx", Find(0), &["none"]),
		// Multiline `^` with CRLF newlines tests for a newline before it,
		// decoding back from the start of the valid part: read before the
		// subject.
		row_via(Crlf, r"^A", b"\x80A", Find(0), &["none"]),
		// Invalid UTF-8 after the routing runs in the interpreter, JIT or
		// not. The JIT's invalid-UTF mode read the byte after the subject for
		// `\b` and `\B` after an invalid last byte, and found the empty place
		// after it, which the interpreter does not try from offset 0.
		row(r"\b(?!y)", b"\xc3", Find(0), &["none"]),
		row(r"\B(?!y)", b"a\xf0", Find(0), &["none"]),
		// The zsh module: the subject is checked only from the longest
		// lookbehind before the start offset, and a lookbehind nested in a
		// lookbehind and `\X` stepped back over the unchecked continuation
		// byte before it.
		row_via(Zsh, r"(?<=(?<=.)b)c", b"\x80bc", Find(2), &["none"]),
		row_via(Zsh, r"(?<=(?<=\ba.{0,1})bc)d", b"\x80abcd", Find(3), &["4..5", "none"]),
		row_via(Zsh, r"\X", b"\x80\xf0\x9f\x87\xa6\xf0\x9f\x87\xa7", Find(1), &["1..9"]),
		// Valid UTF-8, start offset 3: the inner lookbehind reaches the start
		// of the subject, where `\b` read the byte before it.
		row(r"(?<=(?<=\ba.{0,1})bc)d", b"abcd", Find(3), &["3..4"]),
		// The same through the scanner: after line 1 it searches the buffer
		// again from offset 4, and `\b` or `\B` at offset 0 read the byte
		// before the buffer.
		row(r"^abc$|(?<=(?<=\ba\w{0,2})\n|\A)x", b"abc\nx\n", Scan, &["lines 1,2"]),
		row(r"^abc$|(?<=(?<=\Ba\w{0,2})\n|\A)x", b"abc\nx\n", Scan, &["lines 1"]),
		// Valid UTF-8, interpreter (the JIT refuses `\C` under UTF). `\C`
		// backtracking over a four-byte character stepped to the end of the
		// subject and read past it.
		row(r"\C([^x]*)\1*\b", b"\xf0\x9f\x98\x80", Find(0), &["none"]),
		// Both engines: a `\K` reached through a subroutine call from a
		// lookahead set the match start after its end (2..1), which
		// `grep-matcher` refuses with a panic. PCRE2 now reports an error.
		row(r"(?(DEFINE)(?<sneaky>b\K))a(?=(?&sneaky))", b"ab", Find(0), &["error"]),
		row(r"(?=.{5}(?1))\d*(\K){0}", b"abcdefgh", Find(0), &["error"]),
		// Results on valid UTF-8 that depend on how far back PCRE2 may look.
		// With `PCRE2_MATCH_INVALID_UTF` and a start offset, PCRE2 10.50 stops
		// backward steps at the part of the subject it checked (from the
		// second of two flags `\X` gave 4..12, the two lookbehinds and `^`
		// found nothing). Valid text now runs with `PCRE2_NO_UTF_CHECK`,
		// where the whole subject counts as checked, as in the JIT and Perl.
		row(r"\X", FOUR_REGIONAL_INDICATORS, Find(4), &["4..8"]),
		row(r"(?<=(?<=a.{0,1})bc)d", b"abcd", Find(3), &["3..4"]),
		row_via(Crlf, r"^b", b"a\nb", Find(2), &["2..3"]),
		// PCRE2 10.46's interpreter stopped a fixed-length lookbehind, `\b`
		// and `\B` at the checked part of the subject, as if the subject began
		// there.
		row(r"(?<=(?<=a)b)c", b"abc", Find(2), &["2..3"]),
		row(r"(?<=(?<!a)bc)d", b"abcd", Find(3), &["none"]),
		row(r"(?<=\ba)x", b"yax", Find(2), &["none"]),
		row(r"(?<=\Ba)x", b"yax", Find(2), &["2..3"]),
		// The JIT missed matches the interpreter finds: repeat resets, and a
		// non-atomic lookbehind with a backreference.
		row(r"(CHAN|LINE)[ab]{0,2}(?!z)", b"LINE", Find(0), &["0..4"]),
		row(r"(?:ab|b)\D{2}(?!z)", b"baa", Find(0), &["0..3"]),
		row(r"(?<*(.).{0,2})\1", b"BABA", Find(3), &["3..4"]),
		// Both engines: a class with many characters above 255 matched only
		// some of them, and a repeat at the end of a pattern that recurses
		// into itself could not give characters back. (`(?0)`, not `(?R)`:
		// Rust `regex` takes `(?R)` as its CRLF flag.)
		row(
			r"(?=.)[\x{ff}\x{100}\x{8000}\x{8002}\x{8004}\x{8006}\x{8008}\x{800a}]+",
			"\u{ff}\u{100}\u{8000}\u{800a}".as_bytes(),
			Find(0),
			&["0..10"],
		),
		row(r"(?:b(?0)a|a+)", b"baa", Find(0), &["0..3"]),
		// The JIT. A skipped `{0}` group counted as one of the identical
		// groups after it: a crash with 119 of them, a garbage match start
		// with 24.
		row(r"^(?>(?:)){0}(?>(?:)){119}", b"a", Find(0), &["0..0"]),
		row(r"(?>(?:x)?){0}(?>(?:x)?){24}", b"a", Find(0), &["0..0"]),
		// Two flags are two `\X`, so `^\X$` finds only the line with one flag.
		// The JIT of 10.46 took all four regional indicators as one `\X`.
		row(r"\X", FOUR_REGIONAL_INDICATORS, Find(0), &["0..8"]),
		row(
			r"^\X$",
			b"\xf0\x9f\x87\xa6\xf0\x9f\x87\xa7\xf0\x9f\x87\xa8\xf0\x9f\x87\xa9\n\xf0\x9f\x87\xa6\xf0\x9f\x87\xa7\n",
			Scan,
			&["lines 2"],
		),
		// A frame larger than 64 KiB, and a deep recursion through 1,400
		// groups: on a growable JIT stack, which omp never assigns, these
		// wrote outside it. With the JIT stack a search gets, they must finish,
		// and a stack limit error is a right answer.
		row(r"(?>a(){5462}b)|a", b"a", Find(0), &["0..1", "error"]),
		row(
			&format!("((?(DEFINE){}).{{1}}(?R)|)", r"()\g-1".repeat(1400)),
			b"AAAAAA",
			Find(0),
			&["0..6", "error"],
		),
	]
}

/// Where the child puts the subject.
const PLACES: &[&str] = &["guard-before", "guard-after"];

/// Every row, with the interpreter and with the JIT, against a guard page
/// before and after the subject: the search finishes in a child process with
/// an accepted result.
#[test]
fn pcre2_searches_finish_with_accepted_results() {
	if let Ok(case) = std::env::var(CASE_VAR) {
		run_case(&case);
		return;
	}
	let exe = std::env::current_exe().expect("test binary path");
	let name = test_name("pcre2_searches_finish_with_accepted_results");
	let mut failures = Vec::new();
	for (index, row) in rows().iter().enumerate() {
		for jit in ["0", "1"] {
			for place in PLACES {
				let case = format!("{index}:{place}");
				let out = Command::new(&exe)
					.args(["--exact", &name, "--nocapture", "--test-threads=1"])
					.env(CASE_VAR, &case)
					.env("OMP_PCRE2_JIT", jit)
					.output()
					.expect("spawn the test binary");
				let stdout = String::from_utf8_lossy(&out.stdout);
				// libtest prints the test's name on the same line, before it.
				let found = stdout
					.lines()
					.find_map(|line| {
						line
							.split_once("case result: ")
							.map(|(_, result)| result.trim())
					})
					.map(str::to_owned);
				let accepted = found.as_deref().is_some_and(|found| {
					row.accept
						.iter()
						.any(|want| found == *want || (*want == "error" && found.starts_with("error")))
				});
				if !out.status.success() || !accepted {
					let pattern: String = row.pattern.chars().take(60).collect();
					failures.push(format!(
						"{pattern:?} over {:02x?}, {:?}, OMP_PCRE2_JIT={jit}, {place}: {}, result \
						 {found:?}, accepted {:?}",
						row.subject, row.search, out.status, row.accept
					));
				}
			}
		}
	}
	assert!(failures.is_empty(), "searches that failed:\n{}", failures.join("\n"));
}

/// The variable naming the placement whose `\X` table a child process
/// prints.
const TABLE_VAR: &str = "OMP_XFS_PCRE_VENDORED_TABLE";

/// `\X` from every character offset of runs of one to five regional
/// indicators, alone, after an invalid byte, and with an invalid byte at each
/// place inside the run: `OMP_PCRE2_JIT=1` finds what `OMP_PCRE2_JIT=0`
/// finds. The JIT of PCRE2 10.46 decoded the regional indicators before a
/// position with their bytes in the wrong order. Only the valid runs reach
/// the JIT; a run with an invalid byte goes to the interpreter either way.
#[test]
fn pcre2_jit_finds_what_the_interpreter_finds_in_flags() {
	if let Ok(place) = std::env::var(TABLE_VAR) {
		print_flag_table(&place);
		return;
	}
	let exe = std::env::current_exe().expect("test binary path");
	let name = test_name("pcre2_jit_finds_what_the_interpreter_finds_in_flags");
	let cases: usize = flag_subjects().iter().map(|s| char_offsets(s).len()).sum();
	let mut failures = Vec::new();
	for place in PLACES {
		let mut tables = Vec::new();
		for jit in ["0", "1"] {
			let out = Command::new(&exe)
				.args(["--exact", &name, "--nocapture", "--test-threads=1"])
				.env(TABLE_VAR, place)
				.env("OMP_PCRE2_JIT", jit)
				.output()
				.expect("spawn the test binary");
			assert!(
				out.status.success(),
				"OMP_PCRE2_JIT={jit}, {place}: {}\n{}",
				out.status,
				String::from_utf8_lossy(&out.stderr)
			);
			let table: BTreeMap<String, String> = String::from_utf8_lossy(&out.stdout)
				.lines()
				.filter_map(|line| {
					line
						.split_once("table row: ")
						.map(|(_, row)| row.to_owned())
				})
				.filter_map(|row| {
					row.rsplit_once(" -> ")
						.map(|(key, found)| (key.to_owned(), found.to_owned()))
				})
				.collect();
			// An empty or short table would compare clean: count it.
			assert_eq!(table.len(), cases, "rows printed with OMP_PCRE2_JIT={jit}, {place}");
			tables.push(table);
		}
		for (key, interpreter) in &tables[0] {
			let jit = &tables[1][key];
			if interpreter != jit {
				failures.push(format!("{place}, {key}: interpreter {interpreter}, JIT {jit}"));
			}
		}
	}
	assert!(
		failures.is_empty(),
		"`\\X` where the JIT and the interpreter differ:\n{}",
		failures.join("\n")
	);
}

/// Runs of one to five regional indicators: alone, after the invalid byte
/// `ff`, and with `ff` at each place inside the run.
fn flag_subjects() -> Vec<Vec<u8>> {
	let mut subjects = Vec::new();
	for n in 1..=REGIONAL_INDICATORS.len() {
		let run = &REGIONAL_INDICATORS[..n];
		subjects.push(run.concat());
		subjects.push([&[0xff][..], &run.concat()].concat());
		for k in 1..n {
			subjects.push([run[..k].concat(), vec![0xff], run[k..].concat()].concat());
		}
	}
	subjects
}

/// The offsets where `subject`'s characters start (a byte that is no
/// continuation byte), and its end.
fn char_offsets(subject: &[u8]) -> Vec<usize> {
	(0..=subject.len())
		.filter(|&i| subject.get(i).is_none_or(|&byte| byte & 0xc0 != 0x80))
		.collect()
}

/// Prints `\X`'s result from every character offset of every flag subject,
/// placed against a guard page as `place` says.
fn print_flag_table(place: &str) {
	let engine = Engine::compile(r"\X", false, false).expect("pattern compiles");
	assert!(matches!(engine, Engine::Pcre(_)), r"\X runs on PCRE2");
	for subject in flag_subjects() {
		let placed = Placed::new(&subject, place == "guard-before");
		for start in char_offsets(&subject) {
			let found = match engine.find_at(placed.bytes(), start) {
				Ok(Some(found)) => format!("{}..{}", found.start(), found.end()),
				Ok(None) => "none".to_owned(),
				Err(err) => format!("error: {err}"),
			};
			println!("table row: {subject:02x?} from {start} -> {found}");
		}
	}
}

/// The libtest name of `function` in this module.
fn test_name(function: &str) -> String {
	let module = module_path!();
	let module = module.split_once("::").map_or(module, |(_, rest)| rest);
	format!("{module}::{function}")
}

/// Runs case `row:place` in this (child) process and prints its result.
fn run_case(case: &str) {
	let (index, place) = case.split_once(':').expect("case is row:place");
	let row = rows().swap_remove(index.parse::<usize>().expect("row number"));
	let placed = Placed::new(row.subject, place == "guard-before");
	let jit = super::engine::pcre2_jit_enabled(std::env::var("OMP_PCRE2_JIT").ok().as_deref());
	let engine = match row.via {
		Via::Grep => {
			let engine = Engine::compile(&row.pattern, false, false).expect("pattern compiles");
			assert!(matches!(engine, Engine::Pcre(_)), "{:?} runs on PCRE2", row.pattern);
			engine
		},
		Via::Crlf => Engine::Pcre(
			super::pcre::RegexMatcherBuilder::new()
				.multi_line(true)
				.crlf(true)
				.utf(true)
				.ucp(true)
				.jit_if_available(jit)
				.build(&row.pattern)
				.expect("pattern compiles"),
		),
		Via::Zsh => {
			let Search::Find(start) = row.search else {
				panic!("rows via zsh use Find")
			};
			println!("case result: {}", zsh_find(&row.pattern, placed.bytes(), start));
			return;
		},
	};
	let result = match row.search {
		Search::Find(start) => match engine.find_at(placed.bytes(), start) {
			Ok(Some(found)) => format!("{}..{}", found.start(), found.end()),
			Ok(None) => "none".to_owned(),
			Err(err) => format!("error: {err}"),
		},
		Search::Scan => {
			let opts = SearchOptions { mode: Mode::Content, ..SearchOptions::default() };
			match search(&engine, placed.bytes(), &opts) {
				Ok(found) => {
					let lines: Vec<String> = found.matches.iter().map(|m| m.line.to_string()).collect();
					format!("lines {}", lines.join(","))
				},
				Err(err) => format!("error: {err}"),
			}
		},
	};
	println!("case result: {result}");
}

/// Searches `subject` from `start` with PCRE2 directly, as the zsh `pcre`
/// module does under a UTF-8 locale: compiled with `PCRE2_UTF` alone, no JIT,
/// and no match options.
fn zsh_find(pattern: &str, subject: &[u8], start: usize) -> String {
	use pcre2_sys::{
		PCRE2_UTF, pcre2_code_free_8, pcre2_compile_8, pcre2_get_ovector_pointer_8, pcre2_match_8,
		pcre2_match_data_create_from_pattern_8, pcre2_match_data_free_8,
	};
	let (mut code_err, mut offset) = (0, 0);
	// SAFETY: the pattern is readable for its length; the error outputs are
	// valid; a null context asks for the defaults.
	let code = unsafe {
		pcre2_compile_8(
			pattern.as_ptr(),
			pattern.len(),
			PCRE2_UTF,
			&raw mut code_err,
			&raw mut offset,
			std::ptr::null_mut(),
		)
	};
	assert!(!code.is_null(), "{pattern:?} compiles (error {code_err} at {offset})");
	// SAFETY: `code` is a compiled pattern; a null context is the default.
	let data = unsafe { pcre2_match_data_create_from_pattern_8(code, std::ptr::null_mut()) };
	assert!(!data.is_null(), "match data");
	// SAFETY: the subject is readable for its length, `data` was made for
	// `code`, and a null match context is the default.
	let rc = unsafe {
		pcre2_match_8(code, subject.as_ptr(), subject.len(), start, 0, data, std::ptr::null_mut())
	};
	let result = if rc == pcre2_sys::PCRE2_ERROR_NOMATCH {
		"none".to_owned()
	} else if rc < 0 {
		format!("error: {rc}")
	} else {
		// SAFETY: after a match the vector holds at least one pair.
		let pair = unsafe { std::slice::from_raw_parts(pcre2_get_ovector_pointer_8(data), 2) };
		format!("{}..{}", pair[0], pair[1])
	};
	// SAFETY: both were made above and are not used again.
	unsafe {
		pcre2_match_data_free_8(data);
		pcre2_code_free_8(code);
	}
	result
}

/// A copy of a subject flush against an inaccessible page.
struct Placed {
	#[cfg(unix)]
	map:   *mut libc::c_void,
	#[cfg(unix)]
	len:   usize,
	#[cfg(not(unix))]
	_copy: Vec<u8>,
	start: *const u8,
	size:  usize,
}

impl Placed {
	/// Copies `subject` right after an inaccessible page (`before`) or right
	/// before one.
	#[cfg(unix)]
	fn new(subject: &[u8], before: bool) -> Self {
		// SAFETY: sysconf has no preconditions.
		let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).expect("page size");
		let body = subject.len().div_ceil(page).max(1) * page;
		let len = body + 2 * page;
		// SAFETY: an anonymous private mapping with no address hint.
		let map = unsafe {
			libc::mmap(
				std::ptr::null_mut(),
				len,
				libc::PROT_READ | libc::PROT_WRITE,
				libc::MAP_PRIVATE | libc::MAP_ANON,
				-1,
				0,
			)
		};
		assert_ne!(map, libc::MAP_FAILED, "mmap");
		let base = map.cast::<u8>();
		// SAFETY: both ranges are whole pages inside the mapping.
		unsafe {
			assert_eq!(libc::mprotect(map, page, libc::PROT_NONE), 0, "mprotect");
			assert_eq!(
				libc::mprotect(base.add(page + body).cast(), page, libc::PROT_NONE),
				0,
				"mprotect"
			);
		}
		let offset = if before {
			page
		} else {
			page + body - subject.len()
		};
		// SAFETY: `offset..offset + subject.len()` lies in the writable body.
		let start = unsafe { base.add(offset) };
		// SAFETY: as above; the source and the mapping do not overlap.
		unsafe { std::ptr::copy_nonoverlapping(subject.as_ptr(), start, subject.len()) };
		Self { map, len, start, size: subject.len() }
	}

	/// A plain heap copy: no guard page where the platform has no `mmap`.
	#[cfg(not(unix))]
	fn new(subject: &[u8], _before: bool) -> Self {
		let copy = subject.to_vec();
		Self { start: copy.as_ptr(), size: copy.len(), _copy: copy }
	}

	/// The copied subject.
	const fn bytes(&self) -> &[u8] {
		// SAFETY: `start..start + size` holds the copy and lives as long as
		// `self`.
		unsafe { std::slice::from_raw_parts(self.start, self.size) }
	}
}

#[cfg(unix)]
impl Drop for Placed {
	fn drop(&mut self) {
		// SAFETY: `map` and `len` are the mapping made in `new`.
		unsafe { libc::munmap(self.map, self.len) };
	}
}
