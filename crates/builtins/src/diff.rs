//! `diff` builtin: compare files line by line using shared Myers primitives.
//!
//! Ported from `pi-uu-diff` 0.8.0, extended toward GNU diff: normal output by
//! default, unified (`-u`/`-U`) and context (`-c`/`-C`) formats, whitespace and
//! case ignore flags, `-x` exclusion globs, and `-r`-gated directory recursion.

use std::{
	borrow::Cow,
	cell::Cell,
	ffi::{OsStr, OsString},
	io::Write,
	ops::Range,
	path::{Path, PathBuf},
	rc::Rc,
	time::SystemTime,
};

use clap::{ArgAction, Parser};
use jiff::{Timestamp, tz::TimeZone};
use stencil_diff::Run;

use crate::{
	host::{Host, Utility, forward_slash_display, strip_errno},
	time_zone::shell_time_zone,
};

/// Parsed `diff` invocation.
#[derive(Parser)]
#[command(
	name = "diff",
	version = "diff (pi-uu-diff) 0.8.0",
	about = "Compare files line by line.",
	override_usage = "diff [OPTION]... FILE1 FILE2",
	infer_long_args = true
)]
pub(crate) struct Diff {
	/// Output 3 lines of unified context.
	#[arg(short = 'u', action = ArgAction::SetTrue)]
	unified_flag: bool,

	/// Output NUM lines of unified context.
	#[arg(short = 'U', long = "unified", value_name = "NUM")]
	unified: Option<usize>,

	/// Output 3 lines of copied context.
	#[arg(short = 'c', action = ArgAction::SetTrue, conflicts_with_all = ["unified_flag", "unified"])]
	context_flag: bool,

	/// Output NUM lines of copied context.
	#[arg(
		short = 'C',
		long = "context",
		value_name = "NUM",
		conflicts_with_all = ["unified_flag", "unified"]
	)]
	context: Option<usize>,

	/// Report only when files differ.
	#[arg(short = 'q', long = "brief", action = ArgAction::SetTrue)]
	brief: bool,

	/// Report when two files are identical.
	#[arg(short = 's', long = "report-identical-files", action = ArgAction::SetTrue)]
	report_identical: bool,

	/// Recursively compare any subdirectories found.
	#[arg(short = 'r', long = "recursive", action = ArgAction::SetTrue)]
	recursive: bool,

	/// Treat absent files as empty.
	#[arg(short = 'N', long = "new-file", action = ArgAction::SetTrue)]
	new_file: bool,

	/// Ignore case differences in file contents.
	#[arg(short = 'i', long = "ignore-case", action = ArgAction::SetTrue)]
	ignore_case: bool,

	/// Ignore all white space.
	#[arg(short = 'w', long = "ignore-all-space", action = ArgAction::SetTrue)]
	ignore_all_space: bool,

	/// Ignore changes in the amount of white space.
	#[arg(short = 'b', long = "ignore-space-change", action = ArgAction::SetTrue)]
	ignore_space_change: bool,

	/// Ignore changes whose lines are all blank.
	#[arg(short = 'B', long = "ignore-blank-lines", action = ArgAction::SetTrue)]
	ignore_blank_lines: bool,

	/// Strip trailing carriage return on input.
	#[arg(long = "strip-trailing-cr", action = ArgAction::SetTrue)]
	strip_trailing_cr: bool,

	/// Exclude files whose base names match the PAT glob (directory diffs).
	#[arg(short = 'x', long = "exclude", value_name = "PAT", action = ArgAction::Append)]
	exclude: Vec<String>,

	/// Use LABEL instead of a file name and timestamp in headers (may be
	/// given twice: first for FILE1, second for FILE2).
	#[arg(short = 'L', long = "label", value_name = "LABEL", action = ArgAction::Append)]
	labels: Vec<OsString>,

	/// Accepted for compatibility; output is never colorized.
	#[arg(
		long = "color",
		value_name = "WHEN",
		num_args = 0..=1,
		require_equals = true,
		default_missing_value = "auto"
	)]
	_color: Option<String>,

	/// First file or directory to compare.
	#[arg(value_name = "FILE1", value_hint = clap::ValueHint::AnyPath)]
	file1: OsString,

	/// Second file or directory to compare.
	#[arg(value_name = "FILE2", value_hint = clap::ValueHint::AnyPath)]
	file2: OsString,
}

/// Selected output style. Real diff emits normal format unless a unified or
/// context option is given.
#[derive(Clone, Copy)]
enum Format {
	Normal,
	Unified(usize),
	Context(usize),
}

#[derive(Clone, Copy)]
struct Options<'a> {
	format:              Format,
	brief:               bool,
	report_identical:    bool,
	recursive:           bool,
	new_file:            bool,
	ignore_case:         bool,
	ignore_all_space:    bool,
	ignore_space_change: bool,
	ignore_blank_lines:  bool,
	strip_trailing_cr:   bool,
	labels:              &'a [OsString],
	excludes:            &'a [glob::Pattern],
	time_zone:           &'a TimeZone,
	/// The most bytes of input diff holds at one time: both files, the copies
	/// of them it compares and its line data for them ([`Host::input_limit`]).
	input_limit:         usize,
}

/// A classified operand and its resolved filesystem path.
enum Operand {
	/// The builtin's standard input (`-`).
	Stdin,
	/// A regular (or other non-directory) file at the resolved path.
	File(PathBuf),
	/// A directory at the resolved path.
	Dir(PathBuf),
	/// A missing file tolerated by `-N` and compared as empty.
	Absent,
}

impl Utility for Diff {
	const NAME: &'static str = "diff";
	const USAGE_ERROR: u8 = 2;

	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		let mut out = Vec::with_capacity(argv.len());
		let mut iter = argv.into_iter();
		if let Some(name) = iter.next() {
			out.push(name);
		}
		let mut past_separator = false;
		for arg in iter {
			if !past_separator {
				if arg == "--" {
					past_separator = true;
				} else if let Some(rewritten) = rewrite_obsolete_count(&arg) {
					out.push(rewritten);
					continue;
				}
			}
			out.push(arg);
		}
		Ok(out)
	}

	fn run(self, host: &mut Host) -> i32 {
		if self.labels.len() > 2 {
			host.error("too many file label options", 2);
			return 2;
		}
		// Compile `-x` globs once; a syntactically invalid glob falls back to a
		// literal name match, like fnmatch treating a bad bracket literally.
		let excludes: Vec<glob::Pattern> = self
			.exclude
			.iter()
			.map(|pat| {
				glob::Pattern::new(pat).unwrap_or_else(|_| {
					glob::Pattern::new(&glob::Pattern::escape(pat))
						.expect("escaped pattern always compiles")
				})
			})
			.collect();
		let format = if let Some(num) = self.unified {
			Format::Unified(num)
		} else if self.unified_flag {
			Format::Unified(3)
		} else if let Some(num) = self.context {
			Format::Context(num)
		} else if self.context_flag {
			Format::Context(3)
		} else {
			Format::Normal
		};
		let time_zone = shell_time_zone(host);
		let opts = Options {
			format,
			brief: self.brief,
			report_identical: self.report_identical,
			recursive: self.recursive,
			new_file: self.new_file,
			ignore_case: self.ignore_case,
			ignore_all_space: self.ignore_all_space,
			ignore_space_change: self.ignore_space_change,
			ignore_blank_lines: self.ignore_blank_lines,
			strip_trailing_cr: self.strip_trailing_cr,
			labels: &self.labels,
			excludes: &excludes,
			time_zone: &time_zone,
			input_limit: host.input_limit(),
		};
		match diff_main(&self.file1, &self.file2, opts, host) {
			Ok(code) => code,
			Err(message) => {
				host.error(message, 2);
				2
			},
		}
	}
}

/// Rewrites the obsolete attached count forms `-u3` / `-c3` into `-U3` / `-C3`,
/// which clap can parse. Real GNU diff accepts both spellings.
fn rewrite_obsolete_count(arg: &OsStr) -> Option<OsString> {
	let text = arg.to_str()?;
	let (upper, digits) = text
		.strip_prefix("-u")
		.map(|rest| ('U', rest))
		.or_else(|| text.strip_prefix("-c").map(|rest| ('C', rest)))?;
	if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
		return None;
	}
	Some(OsString::from(format!("-{upper}{digits}")))
}

fn diff_main(file_a: &OsStr, file_b: &OsStr, opts: Options<'_>, host: &mut Host) -> Result<i32, String> {
	let (mut name_a, mut name_b) = (PathBuf::from(file_a), PathBuf::from(file_b));
	let mut op_a = classify(&name_a, opts.new_file, host)?;
	let mut op_b = classify(&name_b, opts.new_file, host)?;

	// GNU: comparing a directory with a non-directory compares
	// <dir>/<basename-of-other> with the other operand.
	let a_is_dir = matches!(op_a, Operand::Dir(_));
	let b_is_dir = matches!(op_b, Operand::Dir(_));
	if a_is_dir != b_is_dir {
		if matches!(op_a, Operand::Stdin) || matches!(op_b, Operand::Stdin) {
			return Err("cannot compare '-' to a directory".to_string());
		}
		if a_is_dir {
			name_a = descend(&name_a, &name_b)?;
			op_a = classify(&name_a, opts.new_file, host)?;
		} else {
			name_b = descend(&name_b, &name_a)?;
			op_b = classify(&name_b, opts.new_file, host)?;
		}
	}

	// Every diff line goes through one stdout writer (one write per line on
	// pipes, block-buffered for files) rather than one raw write per
	// formatted piece.
	let mut out = host.stdout_writer();
	let differed = if let (Operand::Dir(res_a), Operand::Dir(res_b)) = (&op_a, &op_b) {
		diff_dirs(&name_a, res_a, &name_b, res_b, opts, host, &mut out, 0)
	} else {
		read_operand(&op_a, &name_a, host, 0, opts.input_limit).and_then(|(bytes_a, mtime_a)| {
			let (bytes_b, mtime_b) =
				read_operand(&op_b, &name_b, host, bytes_a.capacity(), opts.input_limit)?;
			diff_pair(&name_a, &bytes_a, mtime_a, &name_b, &bytes_b, mtime_b, opts, None, 0, &mut out)
		})
	};
	// Output before a failure still lands, ahead of the error message.
	let flushed = out.flush().map_err(|e| strip_errno(&e));
	let differed = differed?;
	flushed?;
	Ok(i32::from(differed))
}

/// Replaces a directory operand with `<dir>/<basename of other>` for the GNU
/// dir-vs-file comparison form.
fn descend(dir: &Path, other: &Path) -> Result<PathBuf, String> {
	let base = omp_vfs::file_name(other)
		.ok_or_else(|| format!("cannot compare {} to a directory", other.display()))?;
	Ok(omp_vfs::child_path(dir, &base))
}

fn classify(name: &Path, new_file: bool, host: &Host) -> Result<Operand, String> {
	if name.as_os_str() == OsStr::new("-") {
		return Ok(Operand::Stdin);
	}
	// Keep `name` for diagnostics and headers; only filesystem access uses the
	// path resolved against the shell working directory.
	let resolved = host.resolve(name);
	match host.fs().metadata(&resolved) {
		Ok(meta) if meta.is_dir() => Ok(Operand::Dir(resolved)),
		Ok(_) => Ok(Operand::File(resolved)),
		Err(err) if err.kind() == std::io::ErrorKind::NotFound && new_file => Ok(Operand::Absent),
		Err(err) => Err(format!("{}: {}", name.display(), strip_errno(&err))),
	}
}

/// Reads an operand's contents plus the modification time shown in unified and
/// context headers. Stdin has no mtime (the current time is used); a `-N`
/// absent file reports the epoch, like GNU's `/dev/null` stand-in.
///
/// The operand is input held whole beside the `beside` bytes diff already
/// holds (the other operand): past `limit` together the read fails.
fn read_operand(
	op: &Operand,
	name: &Path,
	host: &mut Host,
	beside: usize,
	limit: usize,
) -> Result<(Vec<u8>, Option<SystemTime>), String> {
	match op {
		Operand::Stdin => {
			let bytes = read_held(&mut host.stdin, beside, limit)
				.map_err(|err| format!("-: {}", strip_errno(&err)))?;
			Ok((bytes, None))
		},
		Operand::File(resolved) => {
			let fs = host.fs();
			let bytes = fs
				.open(resolved)
				.and_then(|mut file| read_held(&mut file, beside, limit))
				.map_err(|err| format!("{}: {}", name.display(), strip_errno(&err)))?;
			let mtime = fs.metadata(resolved).ok().and_then(|meta| meta.modified().ok());
			Ok((bytes, mtime))
		},
		Operand::Dir(_) => unreachable!("directories are handled by diff_dirs"),
		Operand::Absent => Ok((Vec::new(), Some(SystemTime::UNIX_EPOCH))),
	}
}

/// `r` to its end, held beside `beside` bytes diff already holds, within
/// `limit` together. The read reserves room ahead of what it reads (64 KiB,
/// or the room left when that is less, and twice as much as it grows), so
/// the buffer is cut to the bytes read: what diff then holds, and counts
/// against the limit beside the other file, is the file's bytes alone.
fn read_held(
	r: &mut (impl std::io::Read + ?Sized),
	beside: usize,
	limit: usize,
) -> std::io::Result<Vec<u8>> {
	let mut held = crate::held::Held::with_limit(limit);
	held.charge(beside)?;
	held.read_to_end(r)?;
	let mut bytes = held.into_vec();
	bytes.shrink_to_fit();
	Ok(bytes)
}

/// What diff holds for each line of either file beside its bytes: the line's
/// slice ([`FileLines`]) and its comparison key ([`normalize_lines`]). What
/// the comparison of the lines holds beside them is counted as it takes it
/// ([`Budget`]).
const LINE_BYTES: usize = size_of::<&str>() + size_of::<Cow<'static, str>>();

/// What diff holds for a pair before it makes any copy of them: the `beside`
/// bytes it holds already, both files and [`LINE_BYTES`] for each of their
/// lines, failing past `limit`: all diff holds for a pair at one time
/// counts against one limit ([`lossy`] and [`normalize_lines`] add the
/// copies they make, and [`compare_lines`] what it holds).
fn check_pair_held(
	bytes_a: &[u8],
	bytes_b: &[u8],
	beside: usize,
	limit: usize,
) -> Result<usize, crate::held::TooLong> {
	// One line for each newline, and one for a last line without it.
	let lines = |bytes: &[u8]| {
		let unended = !bytes.is_empty() && !bytes.ends_with(b"\n");
		memchr::memchr_iter(b'\n', bytes).count() + usize::from(unended)
	};
	let held = (lines(bytes_a) + lines(bytes_b))
		.saturating_mul(LINE_BYTES)
		.saturating_add(bytes_a.len() + bytes_b.len())
		.saturating_add(beside);
	crate::held::check_limit(held, limit).map(|()| held)
}

/// An empty copy with room for `size` bytes, made beside the `held` bytes diff
/// already holds. Every copy diff compares is made here, after its caller has
/// checked `held + size` against `limit`; that is checked again where the
/// memory is taken (`held::keep_within`), so a copy made before its check
/// fails the test that made it.
fn new_copy(size: usize, held: usize, limit: usize) -> String {
	crate::held::keep_within(
		held.saturating_add(size) <= limit,
		format_args!("a copy of {size} bytes beside {held} held passes the limit of {limit}"),
	);
	String::with_capacity(size)
}

/// `bytes` as text: borrowed when it is UTF-8, else a copy with U+FFFD for each
/// invalid sequence, as [`String::from_utf8_lossy`] makes it. The copy is held
/// beside the `held` bytes diff already holds: its size is counted first
/// (three bytes for each U+FFFD, so up to three times the input), and past
/// `limit` the input fails with [`crate::held::TooLong`] before the copy is
/// made. `held` grows by the copy.
fn lossy<'a>(
	bytes: &'a [u8],
	held: &mut usize,
	limit: usize,
) -> Result<Cow<'a, str>, crate::held::TooLong> {
	if let Ok(text) = std::str::from_utf8(bytes) {
		return Ok(Cow::Borrowed(text));
	}
	let replaced = |chunk: &std::str::Utf8Chunk<'_>| !chunk.invalid().is_empty();
	let size = bytes.utf8_chunks().fold(0usize, |size, chunk| {
		let replacement = if replaced(&chunk) {
			char::REPLACEMENT_CHARACTER.len_utf8()
		} else {
			0
		};
		size.saturating_add(chunk.valid().len() + replacement)
	});
	crate::held::check_limit(held.saturating_add(size), limit)?;
	let mut text = new_copy(size, *held, limit);
	for chunk in bytes.utf8_chunks() {
		text.push_str(chunk.valid());
		if replaced(&chunk) {
			text.push(char::REPLACEMENT_CHARACTER);
		}
	}
	*held = held.saturating_add(text.capacity());
	Ok(Cow::Owned(text))
}

/// One input split into lines without terminators, remembering whether the
/// final line is missing its newline (for `\ No newline at end of file`).
struct FileLines<'a> {
	lines:           Vec<&'a str>,
	missing_newline: bool,
}

impl<'a> FileLines<'a> {
	fn split(text: &'a str) -> Self {
		let missing_newline = !text.is_empty() && !text.ends_with('\n');
		// One slice for each line, in a vector of exactly that many: the
		// line data counted for the pair ([`LINE_BYTES`]) has one slice for
		// each line, where a vector collected from the lines would keep up
		// to twice as many.
		let count = memchr::memchr_iter(b'\n', text.as_bytes()).count();
		let mut lines = Vec::with_capacity(count + usize::from(missing_newline));
		let strip = |line: &'a str| line.strip_suffix('\n').unwrap_or(line);
		lines.extend(text.split_inclusive('\n').map(strip));
		FileLines { lines, missing_newline }
	}
}

/// Normalizes one line for comparison per the ignore flags. Output always
/// shows the original lines; only equality testing sees this form.
///
/// Each copy it makes (case folded with `-i`, white space removed or
/// collapsed with `-w` or `-b`) is held beside the `held` bytes diff already
/// holds, and the `-i` copy is held until the `-w` or `-b` copy made from it
/// replaces it. The size of each copy is counted before it is made, and past
/// [`Options::input_limit`] the line fails with [`crate::held::TooLong`]
/// before the copy is made.
fn normalize_line<'a>(
	line: &'a str,
	opts: Options<'_>,
	held: usize,
) -> Result<Cow<'a, str>, crate::held::TooLong> {
	let limit = opts.input_limit;
	let mut norm: Cow<'a, str> = Cow::Borrowed(line);
	if opts.strip_trailing_cr {
		if let Some(stripped) = line.strip_suffix('\r') {
			norm = Cow::Borrowed(stripped);
		}
	}
	if opts.ignore_case {
		let folded = folded_len(&norm);
		crate::held::check_limit(held.saturating_add(folded), limit)?;
		norm = Cow::Owned(fold_case(&norm, new_copy(folded, held, limit)));
	}
	let held = held.saturating_add(copied(&norm));
	if opts.ignore_all_space {
		if norm.contains(char::is_whitespace) {
			let kept = norm
				.chars()
				.filter(|ch| !ch.is_whitespace())
				.map(char::len_utf8)
				.sum();
			crate::held::check_limit(held.saturating_add(kept), limit)?;
			let mut key = new_copy(kept, held, limit);
			key.extend(norm.chars().filter(|ch| !ch.is_whitespace()));
			norm = Cow::Owned(key);
		}
	} else if opts.ignore_space_change && norm.contains(char::is_whitespace) {
		// The copy is as long as the line collapsed, each run of white space
		// one space, which is never longer than the line.
		let trimmed = norm.trim_end();
		let collapsed = collapsed_len(trimmed);
		crate::held::check_limit(held.saturating_add(collapsed), limit)?;
		norm = Cow::Owned(collapse_spaces(trimmed, new_copy(collapsed, held, limit)));
	}
	Ok(norm)
}

/// Collapses each run of white space to a single space, GNU `-b` style,
/// into `out`, which has room for the line collapsed ([`collapsed_len`]).
fn collapse_spaces(line: &str, mut out: String) -> String {
	let mut in_space = false;
	for ch in line.chars() {
		if ch.is_whitespace() {
			if !in_space {
				out.push(' ');
			}
			in_space = true;
		} else {
			out.push(ch);
			in_space = false;
		}
	}
	out
}

/// The length of `line` with each run of white space collapsed to one
/// space ([`collapse_spaces`]): one byte for each run, and each other
/// character at its own length.
fn collapsed_len(line: &str) -> usize {
	let mut len = 0usize;
	let mut in_space = false;
	for ch in line.chars() {
		if ch.is_whitespace() {
			if !in_space {
				len += 1;
			}
			in_space = true;
		} else {
			len += ch.len_utf8();
			in_space = false;
		}
	}
	len
}

/// The length of `line` case folded ([`fold_case`]): the sum of each
/// character's lowercase form, two bytes for `Σ` whether it folds to `σ` or
/// to `ς`. A folded line can be longer than the line: `Ⱥ` (two bytes) folds
/// to `ⱥ` (three), `İ` (two) to `i̇` (three).
fn folded_len(line: &str) -> usize {
	if line.is_ascii() {
		return line.len();
	}
	line
		.chars()
		.map(|ch| ch.to_lowercase().map(char::len_utf8).sum::<usize>())
		.sum()
}

/// `line` lowercased as [`str::to_lowercase`] does, written into `out`, which
/// has room for it ([`folded_len`]): the copy is never grown past the size
/// checked before it was made, where `str::to_lowercase` would allocate the
/// line's length and grow it for a longer fold.
fn fold_case(line: &str, mut out: String) -> String {
	let ascii = line
		.bytes()
		.position(|byte| !byte.is_ascii())
		.unwrap_or(line.len());
	out.push_str(&line[..ascii]);
	out.make_ascii_lowercase();
	for (at, ch) in line[ascii..].char_indices() {
		if ch == 'Σ' {
			out.push(if is_final_sigma(line, ascii + at) {
				'ς'
			} else {
				'σ'
			});
		} else {
			out.extend(ch.to_lowercase());
		}
	}
	out
}

/// Whether the `Σ` at byte `at` of `line` ends a word, so folds to `ς`:
/// Unicode's Final_Sigma condition, as [`str::to_lowercase`] applies it. A
/// cased letter comes before it and none after it, each past any
/// case-ignorable characters (accents, apostrophes) between.
fn is_final_sigma(line: &str, at: usize) -> bool {
	cased_past_ignorable(line[..at].chars().rev())
		&& !cased_past_ignorable(line[at + 'Σ'.len_utf8()..].chars())
}

/// Whether the first character of `chars` that is not case-ignorable is
/// cased. The standard library tells these two properties only through
/// [`str::to_lowercase`] (its `char` methods for them are newer than this
/// crate's `rust-version`), so each character `c` is asked as two short
/// strings: the `Σ` of `cΣ` ends a word when `c` is cased and not
/// case-ignorable, and the `Σ` of `AcΣ` when `c` is case-ignorable or cased.
fn cased_past_ignorable(chars: impl Iterator<Item = char>) -> bool {
	let ends_word = |before: String| (before + "Σ").to_lowercase().ends_with('ς');
	for ch in chars {
		let cased = ends_word(ch.to_string());
		if cased || !ends_word(format!("A{ch}")) {
			return cased;
		}
	}
	false
}

/// Comparison keys for a whole file. A final line missing its newline gets a
/// NUL sentinel so `"a\n"` and `"a"` still compare unequal after
/// normalization (real diff reports them with the no-newline marker).
///
/// A key that is a copy of its line (case folded with `-i`, white space
/// removed or collapsed with `-w` or `-b`, or the line with its sentinel)
/// is held beside the files: its size is counted and checked against
/// [`Options::input_limit`] before it is made ([`normalize_line`]), and past
/// it the keys fail with [`crate::held::TooLong`]. Each copy takes exactly the
/// size counted for it, which is added to `held`.
fn normalize_lines<'a>(
	file: &FileLines<'a>,
	opts: Options<'_>,
	held: &mut usize,
) -> Result<Vec<Cow<'a, str>>, crate::held::TooLong> {
	let limit = opts.input_limit;
	let mut norm: Vec<Cow<'a, str>> = Vec::with_capacity(file.lines.len());
	for &line in &file.lines {
		let key = normalize_line(line, opts, *held)?;
		*held = held.saturating_add(copied(&key));
		crate::held::check_limit(*held, limit)?;
		norm.push(key);
	}
	if file.missing_newline
		&& let Some(last) = norm.last_mut()
	{
		// A new copy of the key and its NUL, of exactly that size, made while
		// the key it replaces is still held: pushing the NUL onto a key with
		// no spare room would grow it to twice its length.
		let size = last.len() + 1;
		crate::held::check_limit(held.saturating_add(size), limit)?;
		let mut key = new_copy(size, *held, limit);
		key.push_str(last);
		key.push('\0');
		*held = held
			.saturating_sub(copied(last))
			.saturating_add(key.capacity());
		*last = Cow::Owned(key);
	}
	Ok(norm)
}

/// The bytes `key` holds of its own: its capacity when it is a copy, none
/// when it borrows its line.
fn copied(key: &Cow<'_, str>) -> usize {
	if let Cow::Owned(copy) = key {
		copy.capacity()
	} else {
		0
	}
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LineChange {
	Equal,
	Delete,
	Insert,
	Replace,
}

struct LineEdit {
	kind: LineChange,
	old:  Range<usize>,
	new:  Range<usize>,
}

/// What the comparison of a pair's lines holds beside the files, their
/// lines and their keys, counted as it takes memory and given back as it
/// frees it: all diff holds for a pair counts against one limit. `held`
/// starts at what diff holds for the pair already.
struct Budget {
	held:  Cell<usize>,
	limit: usize,
}

impl Budget {
	/// Counts `size` bytes more before they are taken: past the limit it
	/// fails, and counts nothing.
	fn take(&self, size: usize) -> Result<(), crate::held::TooLong> {
		let held = self.held.get().saturating_add(size);
		crate::held::check_limit(held, self.limit)?;
		self.held.set(held);
		Ok(())
	}

	/// Gives back `size` bytes freed.
	fn give(&self, size: usize) {
		self.held.set(self.held.get().saturating_sub(size));
	}
}

// The line comparison below is the Myers search of stencil-diff (tern
// 13af02e, lib/diff/src/lib.rs: `Component`, `PathState`,
// `extract_common`, `add_to_path`, `build_runs`, `myers_diff_bounded` and
// `diff_line_tokens_bounded`, with no bound; MIT License, Copyright (c) 2026
// Stencil Labs, Inc.). It takes the same steps, so it finds the same runs,
// and it counts what it holds as it takes it: its edit history can grow
// with the square of the lines, so no size for each line bounds it.

/// One run of a path's edit history, newest first, which gives its memory
/// back to `budget` when it drops.
struct Component<'b> {
	/// Lines in the run.
	count:   usize,
	/// In the new file only.
	added:   bool,
	/// In the old file only.
	removed: bool,
	/// The run before it.
	prev:    Option<Rc<Component<'b>>>,
	budget:  &'b Budget,
}

/// What each run of the history takes: the run and the two counts of its
/// `Rc`.
const COMPONENT_BYTES: usize = size_of::<Component<'static>>() + 2 * size_of::<usize>();

impl Drop for Component<'_> {
	fn drop(&mut self) {
		self.budget.give(COMPONENT_BYTES);
		// A long history must not drop one stack frame for each run.
		let mut prev = self.prev.take();
		while let Some(mut component) = prev.and_then(Rc::into_inner) {
			prev = component.prev.take();
		}
	}
}

/// A run of the history, `(added, removed)` as `kind`, counted before it is
/// made.
fn component<'b>(
	budget: &'b Budget,
	count: usize,
	(added, removed): (bool, bool),
	prev: Option<Rc<Component<'b>>>,
) -> Result<Rc<Component<'b>>, crate::held::TooLong> {
	budget.take(COMPONENT_BYTES)?;
	Ok(Rc::new(Component { count, added, removed, prev, budget }))
}

/// The search's state on one diagonal: the last old line it has reached
/// (`-1` before the first) and the history that got there.
struct PathState<'b> {
	old_pos: isize,
	last:    Option<Rc<Component<'b>>>,
}

/// Extends `path` along its diagonal while the lines match, recording the
/// common run. Returns the position in the new lines.
fn extract_common<'b>(
	path: &mut PathState<'b>,
	new: &[u32],
	old: &[u32],
	diagonal: isize,
	budget: &'b Budget,
) -> Result<isize, crate::held::TooLong> {
	let new_len = new.len() as isize;
	let old_len = old.len() as isize;
	let mut old_pos = path.old_pos;
	let mut new_pos = old_pos - diagonal;
	let mut common = 0usize;
	while new_pos + 1 < new_len
		&& old_pos + 1 < old_len
		&& old[(old_pos + 1) as usize] == new[(new_pos + 1) as usize]
	{
		new_pos += 1;
		old_pos += 1;
		common += 1;
	}
	if common > 0 {
		path.last = Some(component(budget, common, (false, false), path.last.take())?);
	}
	path.old_pos = old_pos;
	Ok(new_pos)
}

/// Branches from `path` with one added or removed line, `(added, removed)`
/// as `kind`, merged into its newest run when that is of the same kind.
fn add_to_path<'b>(
	path: &PathState<'b>,
	kind: (bool, bool),
	old_pos_inc: isize,
	budget: &'b Budget,
) -> Result<PathState<'b>, crate::held::TooLong> {
	let (count, prev) = match &path.last {
		Some(last) if (last.added, last.removed) == kind => (last.count + 1, last.prev.clone()),
		_ => (1, path.last.clone()),
	};
	let last = component(budget, count, kind, prev)?;
	Ok(PathState { old_pos: path.old_pos + old_pos_inc, last: Some(last) })
}

/// The history that reached the end as runs in forward order, after a run
/// of the `prefix` common lines the search did not see, in a vector of
/// exactly that many runs, counted before it is made.
fn build_runs(
	last: Option<&Component<'_>>,
	prefix: usize,
	budget: &Budget,
) -> Result<Vec<Run>, crate::held::TooLong> {
	let history = std::iter::successors(last, |&component| component.prev.as_deref());
	let count = history.clone().count() + usize::from(prefix != 0);
	budget.take(count.saturating_mul(size_of::<Run>()))?;
	let mut runs = Vec::with_capacity(count);
	if prefix != 0 {
		runs.push(Run { count: prefix as u32, added: false, removed: false });
	}
	let first = runs.len();
	runs.extend(history.map(|run| Run {
		count:   run.count as u32,
		added:   run.added,
		removed: run.removed,
	}));
	runs[first..].reverse();
	Ok(runs)
}

/// The Myers search over the ids of the lines, with its frontier
/// (`2·(N+M)+3` entries) counted before it is made. Returns the runs, after
/// a run of the `prefix` common lines the search did not see.
fn myers<'b>(
	old: &[u32],
	new: &[u32],
	prefix: usize,
	budget: &'b Budget,
) -> Result<Vec<Run>, crate::held::TooLong> {
	// Diagonals stay within ±(N+M), and each step reads its neighbors.
	let offset = (old.len() + new.len()) as isize + 1;
	let slots = (2 * offset + 1) as usize;
	let frontier = slots.saturating_mul(size_of::<Option<PathState<'b>>>());
	budget.take(frontier)?;
	let mut best: Vec<Option<PathState<'b>>> = Vec::with_capacity(slots);
	best.resize_with(slots, || None);
	let runs = search(old, new, prefix, &mut best, offset, budget);
	budget.give(frontier);
	runs
}

/// The steps of the Myers search, on the frontier `best`, whose middle
/// entry, `offset`, is the diagonal 0.
fn search<'b>(
	old: &[u32],
	new: &[u32],
	prefix: usize,
	best: &mut [Option<PathState<'b>>],
	offset: isize,
	budget: &'b Budget,
) -> Result<Vec<Run>, crate::held::TooLong> {
	let old_len = old.len() as isize;
	let new_len = new.len() as isize;
	// Seed edit length 0: the lines may start with common lines.
	let mut seed = PathState { old_pos: -1, last: None };
	let seed_new_pos = extract_common(&mut seed, new, old, 0, budget)?;
	if seed.old_pos + 1 >= old_len && seed_new_pos + 1 >= new_len {
		return build_runs(seed.last.as_deref(), prefix, budget);
	}
	best[offset as usize] = Some(seed);

	let mut min_diagonal = isize::MIN;
	let mut max_diagonal = isize::MAX;
	let mut edit_length: isize = 1;
	while edit_length < offset {
		let mut diagonal = min_diagonal.max(-edit_length);
		while diagonal <= max_diagonal.min(edit_length) {
			let idx = (diagonal + offset) as usize;
			let remove_path = best[idx - 1].take();
			let add_path_old_pos = best[idx + 1].as_ref().map(|path| path.old_pos);
			let can_add = add_path_old_pos.is_some_and(|old_pos| {
				let add_new_pos = old_pos - diagonal;
				add_new_pos >= 0 && add_new_pos < new_len
			});
			let can_remove = remove_path
				.as_ref()
				.is_some_and(|path| path.old_pos + 1 < old_len);
			if !can_add && !can_remove {
				best[idx] = None;
				diagonal += 2;
				continue;
			}

			// Branch from the prior path whose old position is furthest
			// along, preferring the insertion path on ties.
			let take_add = !can_remove
				|| (can_add
					&& remove_path.as_ref().is_some_and(|path| {
						add_path_old_pos.is_some_and(|add_old| path.old_pos < add_old)
					}));
			let mut base_path = match (take_add, &best[idx + 1], &remove_path) {
				(true, Some(add), _) => add_to_path(add, (true, false), 0, budget)?,
				(false, _, Some(remove)) => add_to_path(remove, (false, true), 1, budget)?,
				// `can_add` implies a live add path, `can_remove` a live
				// remove path.
				_ => unreachable!("Myers branch without a live path"),
			};
			let new_pos = extract_common(&mut base_path, new, old, diagonal, budget)?;
			if base_path.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
				return build_runs(base_path.last.as_deref(), prefix, budget);
			}
			if base_path.old_pos + 1 >= old_len {
				max_diagonal = max_diagonal.min(diagonal - 1);
			}
			if new_pos + 1 >= new_len {
				min_diagonal = min_diagonal.max(diagonal + 1);
			}
			best[idx] = Some(base_path);
			diagonal += 2;
		}
		edit_length += 1;
	}
	unreachable!("a search with no bound reaches the end within N+M edits")
}

/// The keys of the lines as ids, equal ids for equal keys, in vectors of
/// exactly one id for each line, counted before they are made. The ids come
/// from the lines sorted by their keys, in an order of the lines as long,
/// counted too and freed before the search: a map of the keys, as
/// stencil-diff interns them, takes memory that no count of the lines
/// gives. The search compares ids only for equality, so it finds the same
/// runs.
fn intern(
	old: &[Cow<'_, str>],
	new: &[Cow<'_, str>],
	budget: &Budget,
) -> Result<(Vec<u32>, Vec<u32>), crate::held::TooLong> {
	let lines = old.len() + new.len();
	let ids = lines.saturating_mul(size_of::<u32>());
	budget.take(ids)?;
	let (mut old_ids, mut new_ids) = (vec![0u32; old.len()], vec![0u32; new.len()]);
	budget.take(ids)?;
	let mut order: Vec<u32> = Vec::with_capacity(lines);
	order.extend(0..lines as u32);
	let key = |line: u32| old.get(line as usize).unwrap_or_else(|| &new[line as usize - old.len()]);
	order.sort_unstable_by(|&a, &b| key(a).cmp(key(b)));
	let mut id = 0;
	for (at, &line) in order.iter().enumerate() {
		if at > 0 && key(order[at - 1]) != key(line) {
			id += 1;
		}
		match old_ids.get_mut(line as usize) {
			Some(old_id) => *old_id = id,
			None => new_ids[line as usize - old.len()] = id,
		}
	}
	drop(order);
	budget.give(ids);
	Ok((old_ids, new_ids))
}

/// The runs of the lines of `old` and `new` (by their keys) that are
/// common, removed and added, as stencil-diff's `diff_line_tokens` gives
/// them, with what the comparison holds counted as it takes it: the common
/// first lines are one run the search does not see, and when either side is
/// then empty, the rest is one run.
fn compare_lines(
	old: &[Cow<'_, str>],
	new: &[Cow<'_, str>],
	budget: &Budget,
) -> Result<Vec<Run>, crate::held::TooLong> {
	// Myers consumes the common prefix before branching. Trimming a suffix
	// could change which occurrence of a repeated line it keeps.
	let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
	let (old, new) = (&old[prefix..], &new[prefix..]);
	if old.is_empty() || new.is_empty() {
		let count = usize::from(prefix != 0) + usize::from(old.len() != new.len());
		budget.take(count.saturating_mul(size_of::<Run>()))?;
		let mut runs = Vec::with_capacity(count);
		if prefix != 0 {
			runs.push(Run { count: prefix as u32, added: false, removed: false });
		}
		if old.len() != new.len() {
			runs.push(Run {
				count:   (old.len() + new.len()) as u32,
				added:   old.is_empty(),
				removed: new.is_empty(),
			});
		}
		return Ok(runs);
	}
	let (old_ids, new_ids) = intern(old, new, budget)?;
	let runs = myers(&old_ids, &new_ids, prefix, budget);
	budget.give((old_ids.len() + new_ids.len()).saturating_mul(size_of::<u32>()));
	runs
}

/// Project token runs onto original line positions, joining adjacent removals
/// and additions into one replacement for normal/context output and `-B`.
/// The edits take a vector of one edit for each run, counted before it is
/// made, and the runs are given back.
fn line_edits(runs: Vec<Run>, budget: &Budget) -> Result<Vec<LineEdit>, crate::held::TooLong> {
	budget.take(runs.len().saturating_mul(size_of::<LineEdit>()))?;
	let mut edits: Vec<LineEdit> = Vec::with_capacity(runs.len());
	let (mut old, mut new) = (0, 0);
	for run in &runs {
		let old_end = old + if run.added { 0 } else { run.count as usize };
		let new_end = new + if run.removed { 0 } else { run.count as usize };
		let kind = if run.added {
			LineChange::Insert
		} else if run.removed {
			LineChange::Delete
		} else {
			LineChange::Equal
		};
		if let Some(last) = edits.last_mut().filter(|last| {
			last.kind != LineChange::Equal && kind != LineChange::Equal
		}) {
			last.old.end = old_end;
			last.new.end = new_end;
			last.kind = if last.old.is_empty() {
				LineChange::Insert
			} else if last.new.is_empty() {
				LineChange::Delete
			} else {
				LineChange::Replace
			};
		} else {
			edits.push(LineEdit { kind, old: old..old_end, new: new..new_end });
		}
		old = old_end;
		new = new_end;
	}
	budget.give(runs.capacity().saturating_mul(size_of::<Run>()));
	Ok(edits)
}

/// `-B`: a change is suppressed when every line it touches is blank.
fn is_suppressed(
	op: &LineEdit,
	norm_a: &[Cow<'_, str>],
	norm_b: &[Cow<'_, str>],
	opts: Options<'_>,
) -> bool {
	if !opts.ignore_blank_lines || op.kind == LineChange::Equal {
		return false;
	}
	let blank = |line: &Cow<'_, str>| line.trim().is_empty();
	norm_a[op.old.clone()].iter().all(blank) && norm_b[op.new.clone()].iter().all(blank)
}

/// Writes one line to the builtin's stdout writer, mapping I/O failures like
/// the rest of this module.
fn wline(out: &mut impl Write, line: std::fmt::Arguments<'_>) -> Result<(), String> {
	writeln!(out, "{line}").map_err(|e| strip_errno(&e))
}

/// Diffs one pair of already-read inputs. `prefix` is the `diff -r A/x B/x`
/// line emitted before per-pair output in directory mode ([`PairPrefix`],
/// written from the two names, so it holds no bytes beside the pair).
///
/// The pair is held beside the `beside` bytes diff holds already (the names
/// and paths of a directory walk), and all diff holds for it counts against
/// [`Options::input_limit`] with them: past it the pair fails, naming a
/// file.
#[allow(clippy::too_many_arguments)]
fn diff_pair(
	name_a: &Path,
	bytes_a: &[u8],
	mtime_a: Option<SystemTime>,
	name_b: &Path,
	bytes_b: &[u8],
	mtime_b: Option<SystemTime>,
	opts: Options<'_>,
	prefix: Option<PairPrefix<'_>>,
	beside: usize,
	out: &mut impl Write,
) -> Result<bool, String> {
	let label_a = display_label(opts.labels.first(), name_a);
	let label_b = display_label(opts.labels.get(1), name_b);
	if bytes_a == bytes_b {
		if opts.report_identical {
			wline(out, format_args!("Files {label_a} and {label_b} are identical"))?;
		}
		return Ok(false);
	}
	if is_binary(bytes_a) || is_binary(bytes_b) {
		if opts.brief {
			wline(out, format_args!("Files {label_a} and {label_b} differ"))?;
		} else {
			wline(out, format_args!("Binary files {label_a} and {label_b} differ"))?;
		}
		return Ok(true);
	}
	// Both files and their line data are held first, then the copy of each
	// file that is not UTF-8 beside them, counted before it is made.
	let mut held = check_pair_held(bytes_a, bytes_b, beside, opts.input_limit)
		.map_err(|error| format!("{}: {error}", name_b.display()))?;
	let text_a = lossy(bytes_a, &mut held, opts.input_limit)
		.map_err(|error| format!("{}: {error}", name_a.display()))?;
	let text_b = lossy(bytes_b, &mut held, opts.input_limit)
		.map_err(|error| format!("{}: {error}", name_b.display()))?;
	let old = FileLines::split(&text_a);
	let new = FileLines::split(&text_b);
	let norm_a = normalize_lines(&old, opts, &mut held)
		.map_err(|error| format!("{}: {error}", name_a.display()))?;
	let norm_b = normalize_lines(&new, opts, &mut held)
		.map_err(|error| format!("{}: {error}", name_b.display()))?;
	// The comparison, its edits and what `-B` suppresses are held beside
	// them, counted as they are made, as the second file's.
	let budget = Budget { held: Cell::new(held), limit: opts.input_limit };
	let too_long = |error: crate::held::TooLong| format!("{}: {error}", name_b.display());
	let runs = compare_lines(&norm_a, &norm_b, &budget).map_err(too_long)?;
	let ops = line_edits(runs, &budget).map_err(too_long)?;
	budget.take(ops.len().saturating_mul(size_of::<bool>())).map_err(too_long)?;
	let mut suppressed: Vec<bool> = Vec::with_capacity(ops.len());
	suppressed.extend(ops.iter().map(|op| is_suppressed(op, &norm_a, &norm_b, opts)));
	// Bytes differed, but every change is ignorable (-w/-b/-i/-B/CR): the
	// files count as identical, exit 0.
	if !ops.iter().zip(&suppressed).any(|(op, &sup)| op.kind != LineChange::Equal && !sup) {
		if opts.report_identical {
			wline(out, format_args!("Files {label_a} and {label_b} are identical"))?;
		}
		return Ok(false);
	}
	if opts.brief {
		wline(out, format_args!("Files {label_a} and {label_b} differ"))?;
		return Ok(true);
	}
	if let Some(line) = prefix {
		wline(out, format_args!("{line}"))?;
	}
	match opts.format {
		Format::Normal => write_normal(out, &ops, &suppressed, &old, &new)?,
		Format::Unified(context) => {
			let groups = group_ops(&ops, &suppressed, context, &budget).map_err(too_long)?;
			wline(out, format_args!("--- {}", header(opts.labels.first(), name_a, mtime_a, opts.time_zone)))?;
			wline(out, format_args!("+++ {}", header(opts.labels.get(1), name_b, mtime_b, opts.time_zone)))?;
			write_unified(out, &ops, &groups, &old, &new, context)?;
		},
		Format::Context(context) => {
			let groups = group_ops(&ops, &suppressed, context, &budget).map_err(too_long)?;
			wline(out, format_args!("*** {}", header(opts.labels.first(), name_a, mtime_a, opts.time_zone)))?;
			wline(out, format_args!("--- {}", header(opts.labels.get(1), name_b, mtime_b, opts.time_zone)))?;
			write_context_format(out, &ops, &groups, &old, &new, context)?;
		},
	}
	Ok(true)
}

fn display_label(label: Option<&OsString>, name: &Path) -> String {
	label.map_or_else(|| name.display().to_string(), |label| label.to_string_lossy().into_owned())
}

/// Unified/context header field: the label verbatim when given, otherwise
/// `NAME<TAB>TIMESTAMP` with the GNU timestamp format.
fn header(label: Option<&OsString>, name: &Path, mtime: Option<SystemTime>, time_zone: &TimeZone) -> String {
	match label {
		Some(label) => label.to_string_lossy().into_owned(),
		None => format!("{}\t{}", name.display(), timestamp(mtime, time_zone)),
	}
}

/// GNU header timestamp: `%Y-%m-%d %H:%M:%S.%N %z` in the shell's time zone.
/// Stdin has no mtime and uses the current time, like GNU. Outside jiff's
/// range, retain chrono's calendar format and nanoseconds in UTC.
fn timestamp(mtime: Option<SystemTime>, time_zone: &TimeZone) -> String {
	let time = mtime.unwrap_or_else(SystemTime::now);
	match Timestamp::try_from(time) {
		Ok(timestamp) => timestamp.to_zoned(time_zone.clone()).strftime("%Y-%m-%d %H:%M:%S.%N %z").to_string(),
		Err(_) => chrono::DateTime::<chrono::Utc>::from(time)
			.format("%Y-%m-%d %H:%M:%S%.9f %z")
			.to_string(),
	}
}

/// Writes `range` lines of `file` prefixed with `marker`, emitting the GNU
/// `\ No newline at end of file` marker after the file's final line.
fn write_marked(
	out: &mut impl Write,
	marker: &str,
	range: Range<usize>,
	file: &FileLines<'_>,
) -> Result<(), String> {
	for idx in range {
		wline(out, format_args!("{marker}{}", file.lines[idx]))?;
		if idx + 1 == file.lines.len() && file.missing_newline {
			wline(out, format_args!("\\ No newline at end of file"))?;
		}
	}
	Ok(())
}

/// `N` for a single line, `N,M` for a span; 1-based inclusive, normal format.
fn normal_range(range: &Range<usize>) -> String {
	if range.len() <= 1 {
		(range.start + 1).to_string()
	} else {
		format!("{},{}", range.start + 1, range.end)
	}
}

/// Default diff output: `3c3` / `<` / `---` / `>` change commands.
fn write_normal(
	out: &mut impl Write,
	ops: &[LineEdit],
	suppressed: &[bool],
	old: &FileLines<'_>,
	new: &FileLines<'_>,
) -> Result<(), String> {
	for (op, &sup) in ops.iter().zip(suppressed) {
		if sup || op.kind == LineChange::Equal {
			continue;
		}
		let (old_range, new_range) = (op.old.clone(), op.new.clone());
		match op.kind {
			LineChange::Delete => {
				// `5d4`: the trailing number is the new-file line *after which*
				// the deleted lines would have appeared (0 for a leading delete).
				wline(out, format_args!("{}d{}", normal_range(&old_range), new_range.start))?;
				write_marked(out, "< ", old_range, old)?;
			},
			LineChange::Insert => {
				wline(out, format_args!("{}a{}", old_range.start, normal_range(&new_range)))?;
				write_marked(out, "> ", new_range, new)?;
			},
			LineChange::Replace => {
				wline(
					out,
					format_args!("{}c{}", normal_range(&old_range), normal_range(&new_range)),
				)?;
				write_marked(out, "< ", old_range, old)?;
				wline(out, format_args!("---"))?;
				write_marked(out, "> ", new_range, new)?;
			},
			LineChange::Equal => unreachable!(),
		}
	}
	Ok(())
}

/// Groups changed ops into hunks: two changes share a hunk when the equal run
/// between them is at most `2 * context` lines. Hunks whose every change is
/// `-B`-suppressed are dropped. The hunks take a vector of a slot for each
/// change, counted before it is made.
fn group_ops(
	ops: &[LineEdit],
	suppressed: &[bool],
	context: usize,
	budget: &Budget,
) -> Result<Vec<(usize, usize)>, crate::held::TooLong> {
	let changes = ops.iter().filter(|op| op.kind != LineChange::Equal).count();
	budget.take(changes.saturating_mul(size_of::<(usize, usize)>()))?;
	let mut groups: Vec<(usize, usize)> = Vec::with_capacity(changes);
	for (idx, op) in ops.iter().enumerate() {
		if op.kind == LineChange::Equal {
			continue;
		}
		if let Some(last) = groups.last_mut() {
			let gap = op.old.start - ops[last.1].old.end;
			if gap <= 2 * context {
				last.1 = idx;
				continue;
			}
		}
		groups.push((idx, idx));
	}
	groups.retain(|&(first, last)| {
		ops[first..=last]
			.iter()
			.zip(&suppressed[first..=last])
			.any(|(op, &sup)| op.kind != LineChange::Equal && !sup)
	});
	Ok(groups)
}

/// Equal-line context available before and after a hunk, clipped to `context`.
fn group_padding(ops: &[LineEdit], first: usize, last: usize, context: usize) -> (usize, usize) {
	let lead = if first > 0 { context.min(ops[first - 1].old.len()) } else { 0 };
	let trail = ops.get(last + 1).map_or(0, |op| context.min(op.old.len()));
	(lead, trail)
}

/// `@@` hunk range: `S,N` with 1-based start (the preceding line for an empty
/// range); a count of 1 omits `,N`.
fn unified_range(start: usize, count: usize) -> String {
	match count {
		0 => format!("{start},0"),
		1 => (start + 1).to_string(),
		_ => format!("{},{count}", start + 1),
	}
}

fn write_unified(
	out: &mut impl Write,
	ops: &[LineEdit],
	groups: &[(usize, usize)],
	old: &FileLines<'_>,
	new: &FileLines<'_>,
	context: usize,
) -> Result<(), String> {
	for &(first, last) in groups {
		let (lead, trail) = group_padding(ops, first, last, context);
		let old_start = ops[first].old.start - lead;
		let new_start = ops[first].new.start - lead;
		let old_count = ops[last].old.end + trail - old_start;
		let new_count = ops[last].new.end + trail - new_start;
		wline(
			out,
			format_args!(
				"@@ -{} +{} @@",
				unified_range(old_start, old_count),
				unified_range(new_start, new_count)
			),
		)?;
		write_marked(out, " ", old_start..ops[first].old.start, old)?;
		for op in &ops[first..=last] {
			match op.kind {
				LineChange::Equal => write_marked(out, " ", op.old.clone(), old)?,
				LineChange::Delete => write_marked(out, "-", op.old.clone(), old)?,
				LineChange::Insert => write_marked(out, "+", op.new.clone(), new)?,
				LineChange::Replace => {
					write_marked(out, "-", op.old.clone(), old)?;
					write_marked(out, "+", op.new.clone(), new)?;
				},
			}
		}
		let tail = ops[last].old.end;
		write_marked(out, " ", tail..tail + trail, old)?;
	}
	Ok(())
}

/// Context-format range: 1-based inclusive `S,E`; single line shows `S` only.
fn context_range(start: usize, count: usize) -> String {
	match count {
		0 => start.to_string(),
		1 => (start + 1).to_string(),
		_ => format!("{},{}", start + 1, start + count),
	}
}

fn write_context_format(
	out: &mut impl Write,
	ops: &[LineEdit],
	groups: &[(usize, usize)],
	old: &FileLines<'_>,
	new: &FileLines<'_>,
	context: usize,
) -> Result<(), String> {
	for &(first, last) in groups {
		let (lead, trail) = group_padding(ops, first, last, context);
		let old_start = ops[first].old.start - lead;
		let new_start = ops[first].new.start - lead;
		let old_count = ops[last].old.end + trail - old_start;
		let new_count = ops[last].new.end + trail - new_start;
		let group = &ops[first..=last];
		wline(out, format_args!("***************"))?;
		wline(out, format_args!("*** {} ****", context_range(old_start, old_count)))?;
		// GNU omits a side's body entirely when it has no changes.
		if group.iter().any(|op| matches!(op.kind, LineChange::Delete | LineChange::Replace)) {
			write_marked(out, "  ", old_start..ops[first].old.start, old)?;
			for op in group {
				match op.kind {
					LineChange::Equal => write_marked(out, "  ", op.old.clone(), old)?,
					LineChange::Delete => write_marked(out, "- ", op.old.clone(), old)?,
					LineChange::Replace => write_marked(out, "! ", op.old.clone(), old)?,
					LineChange::Insert => {},
				}
			}
			let tail = ops[last].old.end;
			write_marked(out, "  ", tail..tail + trail, old)?;
		}
		wline(out, format_args!("--- {} ----", context_range(new_start, new_count)))?;
		if group.iter().any(|op| matches!(op.kind, LineChange::Insert | LineChange::Replace)) {
			write_marked(out, "  ", new_start..ops[first].new.start, new)?;
			for op in group {
				match op.kind {
					LineChange::Equal => write_marked(out, "  ", op.new.clone(), new)?,
					LineChange::Insert => write_marked(out, "+ ", op.new.clone(), new)?,
					LineChange::Replace => write_marked(out, "! ", op.new.clone(), new)?,
					LineChange::Delete => {},
				}
			}
			let tail = ops[last].new.end;
			write_marked(out, "  ", tail..tail + trail, new)?;
		}
	}
	Ok(())
}

/// The `diff [-r] A/x B/x` line printed before each differing pair in
/// directory mode. It is written from the two names when the pair's output
/// starts and is never made as a string, so it holds no bytes beside the
/// pair: a pair that fits the room with its reads and its comparison is
/// compared whatever the length of its names.
#[derive(Clone, Copy)]
struct PairPrefix<'a> {
	name_a: &'a Path,
	name_b: &'a Path,
	recursive: bool,
}

impl std::fmt::Display for PairPrefix<'_> {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		let flag = if self.recursive { " -r" } else { "" };
		write!(f, "diff{flag} {} {}", self.name_a.display(), self.name_b.display())
	}
}

fn pair_prefix<'a>(name_a: &'a Path, name_b: &'a Path, opts: Options<'_>) -> PairPrefix<'a> {
	PairPrefix { name_a, name_b, recursive: opts.recursive }
}

/// True when a directory entry's base name matches an `-x` glob.
fn is_excluded(name: &OsStr, excludes: &[glob::Pattern]) -> bool {
	if excludes.is_empty() {
		return false;
	}
	let name = name.to_string_lossy();
	excludes.iter().any(|pattern| pattern.matches(&name))
}

/// Adds `name` to the names of the entries of a directory, held beside the
/// `held` bytes diff holds with them: the slots of the list, grown as a
/// vector grows (to twice its slots, four at the least), and the name's own
/// bytes. Past `limit` the list fails before it grows, or with the name.
/// Returns what diff then holds.
fn hold_name(
	names: &mut Vec<OsString>,
	name: OsString,
	held: usize,
	limit: usize,
) -> Result<usize, crate::held::TooLong> {
	let mut held = held;
	if names.len() == names.capacity() {
		let slots = names.capacity().saturating_mul(2).max(4);
		let more = (slots - names.capacity()).saturating_mul(size_of::<OsString>());
		crate::held::check_limit(held.saturating_add(more), limit)?;
		held = held.saturating_add(more);
		names.reserve_exact(slots - names.len());
	}
	held = held.saturating_add(name.capacity());
	crate::held::check_limit(held, limit)?;
	names.push(name);
	Ok(held)
}

/// Compares two directories over the sorted union of their entries, GNU
/// style: subdirectories recurse only under `-r`, otherwise a
/// `Common subdirectories:` line is printed.
///
/// The names of the entries are held until diff has compared them all, and
/// the paths of each entry (as diff prints them and as it opens them, for
/// both operands) while it compares that entry: they count beside the
/// `beside` bytes diff holds already (the names and paths of the
/// directories above), and all diff holds below them counts beside them.
/// Past [`Options::input_limit`] the walk fails, naming the directory it
/// lists or the entry it compares.
///
/// The listing itself is not counted. A native listing reads through a
/// buffer of a fixed size, but a routed provider's (`read_dir` in
/// crates/natives/src/shell/vfs.rs) holds every entry of the directory
/// before diff reads the first, and keeps the entries diff has not read
/// yet. diff keeps one listing at a time, of the directory whose names it
/// takes, and drops it before it compares them, so beside the limit a walk
/// holds at most the largest listing of one of its directories.
#[allow(clippy::too_many_arguments)]
fn diff_dirs(
	name_a: &Path,
	res_a: &Path,
	name_b: &Path,
	res_b: &Path,
	opts: Options<'_>,
	host: &mut Host,
	out: &mut impl Write,
	beside: usize,
) -> Result<bool, String> {
	let limit = opts.input_limit;
	let mut held = beside;
	// The sorted names of `a`, then those of `b` it lacks, all sorted then.
	let mut names: Vec<OsString> = Vec::new();
	let mut of_a = 0;
	for (dir_name, dir_res) in [(name_a, res_a), (name_b, res_b)] {
		let failed = |err: &dyn std::fmt::Display| format!("{}: {err}", dir_name.display());
		let entries = host
			.fs()
			.read_dir(dir_res)
			.map_err(|err| failed(&strip_errno(&err)))?;
		for entry in entries {
			let name = entry.map_err(|err| failed(&strip_errno(&err)))?.file_name();
			if is_excluded(&name, opts.excludes) || names[..of_a].binary_search(&name).is_ok() {
				continue;
			}
			held = hold_name(&mut names, name, held, limit).map_err(|error| failed(&error))?;
		}
		names.sort_unstable();
		of_a = names.len();
	}

	let mut differed = false;
	for name in &names {
		if host.is_cancelled() {
			return Err("interrupted".to_string());
		}
		let (child_name_a, child_name_b) = (child_display(name_a, name), child_display(name_b, name));
		// Resolve every recursively discovered display path through the host too;
		// the process's current directory is unrelated to the shell's.
		let child_res_a = host.resolve(&child_name_a);
		let child_res_b = host.resolve(&child_name_b);
		let paths = [&child_name_a, &child_name_b, &child_res_a, &child_res_b];
		let held = held.saturating_add(paths.iter().map(|path| path.capacity()).sum());
		crate::held::check_limit(held, limit)
			.map_err(|error| format!("{}: {error}", child_name_b.display()))?;
		let meta_a = host.fs().metadata(&child_res_a).ok();
		let meta_b = host.fs().metadata(&child_res_b).ok();
		match (meta_a.as_ref(), meta_b.as_ref()) {
			(Some(ma), Some(mb)) if ma.is_dir() && mb.is_dir() => {
				if opts.recursive {
					differed |= diff_dirs(
						&child_name_a,
						&child_res_a,
						&child_name_b,
						&child_res_b,
						opts,
						host,
						out,
						held,
					)?;
				} else {
					wline(
						out,
						format_args!(
							"Common subdirectories: {} and {}",
							child_name_a.display(),
							child_name_b.display()
						),
					)?;
				}
			},
			(Some(ma), Some(mb)) if ma.is_dir() != mb.is_dir() => {
				let (dir, file) = if ma.is_dir() {
					(&child_name_a, &child_name_b)
				} else {
					(&child_name_b, &child_name_a)
				};
				wline(
					out,
					format_args!(
						"File {} is a directory while file {} is a regular file",
						dir.display(),
						file.display()
					),
				)?;
				differed = true;
			},
			(Some(ma), Some(mb)) => {
				let bytes_a = host
					.fs()
					.open(&child_res_a)
					.and_then(|mut file| read_held(&mut file, held, limit))
					.map_err(|err| format!("{}: {}", child_name_a.display(), strip_errno(&err)))?;
				let bytes_b = host
					.fs()
					.open(&child_res_b)
					.and_then(|mut file| read_held(&mut file, held + bytes_a.capacity(), limit))
					.map_err(|err| format!("{}: {}", child_name_b.display(), strip_errno(&err)))?;
				let prefix = pair_prefix(&child_name_a, &child_name_b, opts);
				let made = prefix.to_string();
				let held = held.saturating_add(made.capacity());
				differed |= diff_pair(
					&child_name_a,
					&bytes_a,
					ma.modified().ok(),
					&child_name_b,
					&bytes_b,
					mb.modified().ok(),
					opts,
					Some(prefix),
					held,
					out,
				)?;
			},
			(Some(meta), None) | (None, Some(meta)) => {
				let in_a = meta_b.is_none();
				if opts.new_file && meta.is_file() {
					let (present_name, present_res) = if in_a {
						(&child_name_a, &child_res_a)
					} else {
						(&child_name_b, &child_res_b)
					};
					let bytes = host
						.fs()
						.open(present_res)
						.and_then(|mut file| read_held(&mut file, held, limit))
						.map_err(|err| format!("{}: {}", present_name.display(), strip_errno(&err)))?;
					let prefix = pair_prefix(&child_name_a, &child_name_b, opts);
					let present_mtime = meta.modified().ok();
					let epoch = Some(SystemTime::UNIX_EPOCH);
					let (ba, bb, mta, mtb): (&[u8], &[u8], _, _) = if in_a {
						(&bytes, &[], present_mtime, epoch)
					} else {
						(&[], &bytes, epoch, present_mtime)
					};
					differed |= diff_pair(
						&child_name_a,
						ba,
						mta,
						&child_name_b,
						bb,
						mtb,
						opts,
						Some(prefix),
						held,
						out,
					)?;
				} else {
					let present_dir = if in_a { name_a } else { name_b };
					wline(
						out,
						format_args!(
							"Only in {}: {}",
							present_dir.display(),
							Path::new(&name).display()
						),
					)?;
					differed = true;
				}
			},
			(None, None) => {},
		}
	}
	Ok(differed)
}

/// NUL byte within the first 8 KiB marks the input as binary, matching GNU
/// diff's heuristic for deciding between text and binary output.
fn is_binary(bytes: &[u8]) -> bool {
	bytes.iter().take(8192).any(|&byte| byte == 0)
}

/// Display path of entry `name` inside the operand directory `dir`. GNU diff
/// joins with `/`; `Path::join` alone would print `a\sub` on Windows.
fn child_display(dir: &Path, name: &OsStr) -> PathBuf {
	let joined = omp_vfs::join_path(dir, Path::new(name));
	forward_slash_display(&joined).unwrap_or(joined)
}

#[cfg(test)]
mod tests {
	use std::{ffi::OsString, fs, path::Path, time::Duration};

	use chrono::TimeZone as _;
	use clap::Parser as _;

	use super::{Diff, FileLines, Format, Options, diff_pair, fold_case, folded_len, read_held};
	use crate::host::{Host, Utility, run_caught, run_util, run_util_limited};

	fn run_in(cwd: &Path, stdin: &str, args: &[&str]) -> (i32, String, String) {
		let (code, capture) = run_util::<Diff>(args, stdin, cwd);
		(code, capture.out(), capture.err())
	}

	fn write_pair(dir: &Path, a: &str, b: &str) {
		fs::write(dir.join("a.txt"), a).unwrap();
		fs::write(dir.join("b.txt"), b).unwrap();
	}

	/// [`run_in`] with the input limit `limit`.
	fn run_limited(cwd: &Path, stdin: &str, args: &[&str], limit: usize) -> (i32, String, String) {
		let (code, capture) = run_util_limited::<Diff>(args, stdin, cwd, limit);
		(code, capture.out(), capture.err())
	}

	/// Contract: diff holds both files, and its line data for them, at one
	/// time, all against one limit: two files each within the limit that
	/// together pass it fail with the named error and diff's status for
	/// trouble, and so do short files of many lines, whose line data passes
	/// it. The status is 2: GNU diffutils 3.10 src/system.h:58 `#define
	/// EXIT_TROUBLE 2`; src/io.c:85-86 a failed read calls
	/// `pfatal_with_name`, which is `die (EXIT_TROUBLE, ...)`
	/// (src/util.c:87-91); src/diff.c:299 `exit_failure = EXIT_TROUBLE` for a
	/// buffer it cannot grow.
	#[test]
	fn files_held_together_past_the_limit_fail_with_the_named_error() {
		let refused =
			|name: &str| format!("diff: {name}: input exceeds 4096 bytes, the most a read keeps\n");
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &("x".repeat(2999) + "\n"), &("y".repeat(2999) + "\n"));
		let (code, out, err) = run_limited(dir.path(), "", &["a.txt", "b.txt"], 4096);
		assert_eq!((code, out.as_str()), (2, ""));
		assert_eq!(err, refused("b.txt"));
		let (code, _, err) =
			run_limited(dir.path(), &("y".repeat(2999) + "\n"), &["a.txt", "-"], 4096);
		assert_eq!((code, err), (2, refused("-")));
		write_pair(dir.path(), &"\n".repeat(100), &("\n".repeat(99) + "z\n"));
		let (code, out, err) = run_limited(dir.path(), "", &["a.txt", "b.txt"], 4096);
		assert_eq!((code, out.as_str()), (2, ""));
		assert_eq!(err, refused("b.txt"));
		write_pair(dir.path(), "one\n", "two\n");
		assert_eq!(
			run_limited(dir.path(), "", &["a.txt", "b.txt"], 4096),
			(1, "1c1\n< one\n---\n> two\n".to_owned(), String::new())
		);
	}

	/// Contract: the comparison keys diff copies count against the same
	/// limit as the files they come from: `-i` folds each line into a copy,
	/// so two files that differ only in case and fit the limit together fail
	/// with the named error and status 2 (cited at
	/// `files_held_together_past_the_limit_fail_with_the_named_error`) once a
	/// folded copy would pass it. With room they compare equal, and without
	/// `-i` (no copies) they differ.
	#[test]
	fn folded_copies_past_the_limit_fail_with_the_named_error() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &("A".repeat(1000) + "\n"), &("a".repeat(1000) + "\n"));
		let args = ["-i", "a.txt", "b.txt"];
		assert_eq!(run_limited(dir.path(), "", &args, 8192), (0, String::new(), String::new()));
		let (code, out, err) = run_limited(dir.path(), "", &args, 4096);
		assert_eq!((code, out.as_str()), (2, ""));
		assert_eq!(err, "diff: b.txt: input exceeds 4096 bytes, the most a read keeps\n");
		let (code, _, err) = run_limited(dir.path(), "", &["a.txt", "b.txt"], 4096);
		assert_eq!((code, err.as_str()), (1, ""));
	}

	// The rows below hold a copy at the size counted for it, checked before
	// the copy is made: `new_copy` asserts that check in test builds, so a
	// copy made before its check panics rather than failing after it. Their
	// limits count both files, `LINE_BYTES` (40 on a 64-bit target) for each
	// line, the copies, and what the comparison holds beside them.

	/// Contract: a file that is not UTF-8 is compared as a copy with U+FFFD
	/// (three bytes) for each invalid byte, held beside both files and their
	/// line data: once that copy would pass the limit, diff fails with the
	/// named error and status 2 (cited at
	/// `files_held_together_past_the_limit_fail_with_the_named_error`),
	/// naming the file, before it makes the copy. With room it compares the
	/// copy. Here: 1,083 bytes of files and line data, and a copy of 3,001,
	/// which passes a limit of 4,083.
	#[test]
	fn lossy_copies_past_the_limit_fail_before_they_are_made() {
		let dir = tempfile::tempdir().unwrap();
		let mut invalid = vec![0xff; 1000];
		invalid.push(b'\n');
		fs::write(dir.path().join("a.txt"), invalid).unwrap();
		fs::write(dir.path().join("b.txt"), "x\n").unwrap();
		let args = ["a.txt", "b.txt"];
		let (code, out, err) = run_limited(dir.path(), "", &args, 4083);
		assert_eq!((code, out.as_str()), (2, ""));
		assert_eq!(err, "diff: a.txt: input exceeds 4083 bytes, the most a read keeps\n");
		let (code, out, err) = run_limited(dir.path(), "", &args, 8192);
		assert_eq!((code, err.as_str()), (1, ""));
		assert_eq!(out, format!("1c1\n< {}\n---\n> x\n", "\u{FFFD}".repeat(1000)));
	}

	/// Contract: `-b` compares each line with its white space collapsed, a
	/// copy as long as the line without its trailing white space, held beside
	/// both files, their line data and the keys made before it: once a copy
	/// would pass the limit, diff fails with the named error and status 2
	/// before it makes the copy. With room the files compare equal. Here:
	/// 2,082 bytes of files and line data, and a copy of 999 for each line,
	/// so `b`'s copy passes a limit of 4,079; beside them the comparison of
	/// the equal lines holds 48 bytes, so they compare at 4,128. With `-i`
	/// the folded copy (1,000) is held while the collapsed copy is made from
	/// it, so `b`'s copies need 5,080 bytes.
	#[test]
	fn space_collapsed_copies_past_the_limit_fail_before_they_are_made() {
		let refused = |limit: usize| {
			format!("diff: b.txt: input exceeds {limit} bytes, the most a read keeps\n")
		};
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &("x ".repeat(500) + "\n"), &("x\t".repeat(500) + "\n"));
		let args = ["-b", "a.txt", "b.txt"];
		assert_eq!(run_limited(dir.path(), "", &args, 4079), (2, String::new(), refused(4079)));
		assert_eq!(run_limited(dir.path(), "", &args, 4128), (0, String::new(), String::new()));
		write_pair(dir.path(), &("A ".repeat(500) + "\n"), &("a\t".repeat(500) + "\n"));
		let args = ["-i", "-b", "a.txt", "b.txt"];
		assert_eq!(run_limited(dir.path(), "", &args, 5079), (2, String::new(), refused(5079)));
		assert_eq!(run_limited(dir.path(), "", &args, 5080), (0, String::new(), String::new()));
	}

	/// Contract: `-w` compares each line with its white space removed, a copy
	/// of exactly the bytes it keeps, held beside both files, their line data
	/// and the keys made before it: once a copy would pass the limit, diff
	/// fails with the named error and status 2 before it makes the copy, and
	/// with room for copies of that size the files compare equal. Here: 2,882
	/// bytes of files and line data, a copy of 700 for each line, and 48
	/// bytes the comparison of the equal lines holds.
	#[test]
	fn space_removed_copies_past_the_limit_fail_before_they_are_made() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &("x ".repeat(700) + "\n"), &("x\t".repeat(700) + "\n"));
		let args = ["-w", "a.txt", "b.txt"];
		let (code, out, err) = run_limited(dir.path(), "", &args, 4096);
		assert_eq!((code, out.as_str()), (2, ""));
		assert_eq!(err, "diff: b.txt: input exceeds 4096 bytes, the most a read keeps\n");
		assert_eq!(run_limited(dir.path(), "", &args, 4330), (0, String::new(), String::new()));
	}

	/// Contract: `-i` folds a line into a copy of the size its lowercase takes,
	/// which can be longer than the line (`Ⱥ`, two bytes, folds to `ⱥ`,
	/// three): the copy is counted at that size before it is made, so once it
	/// would pass the limit diff fails with the named error and status 2, and
	/// with room for copies of exactly that size the files compare equal.
	/// Here: 2,582 bytes of files and line data, a copy of 1,500 for each
	/// line, and 48 bytes the comparison of the equal lines holds.
	#[test]
	fn folded_copies_longer_than_their_lines_are_held_at_their_size() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &("Ⱥ".repeat(500) + "\n"), &("ⱥ".repeat(500) + "\n"));
		let args = ["-i", "a.txt", "b.txt"];
		let (code, out, err) = run_limited(dir.path(), "", &args, 4081);
		assert_eq!((code, out.as_str()), (2, ""));
		assert_eq!(err, "diff: a.txt: input exceeds 4081 bytes, the most a read keeps\n");
		assert_eq!(run_limited(dir.path(), "", &args, 5630), (0, String::new(), String::new()));
	}

	/// Contract: a last line with no newline is compared as a copy with a NUL
	/// after it, one byte longer than the line, held beside both files and
	/// their line data: with room for a copy of that size the files compare,
	/// and once it would pass the limit diff fails with the named error and
	/// status 2 before it makes the copy. Here: 1,082 bytes of files and line
	/// data, a copy of 1,001, and 336 bytes the comparison of one line with
	/// another holds at most.
	#[test]
	fn a_last_line_without_a_newline_is_copied_at_its_size() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &"x".repeat(1000), "y\n");
		let args = ["a.txt", "b.txt"];
		let expected =
			format!("1c1\n< {}\n\\ No newline at end of file\n---\n> y\n", "x".repeat(1000));
		assert_eq!(run_limited(dir.path(), "", &args, 2419), (1, expected, String::new()));
		let (code, out, err) = run_limited(dir.path(), "", &args, 2048);
		assert_eq!((code, out.as_str()), (2, ""));
		assert_eq!(err, "diff: a.txt: input exceeds 2048 bytes, the most a read keeps\n");
	}

	/// Contract: what diff holds of a file is its bytes, and what it counts is
	/// what it holds. The read reserves room ahead of what it reads (as much as
	/// the room left, up to 64 KiB), so a 3-byte file read within a limit of
	/// 350 keeps 3 bytes, not 350, beside the other file and beside the
	/// other's read; and the slices of a file's lines take one slot for each
	/// line, as the line data counts them. Two short files still compare
	/// within 420 bytes: 84 of files and line data and the 336 their
	/// comparison holds at most. Failure modes: the 3-byte file kept a
	/// capacity of 350 bytes while the pair counted 3 (two such files held
	/// 698 bytes at a limit of 350); the five lines kept eight slots; or the
	/// first file's spare room, counted, refused the second file.
	#[test]
	fn a_file_read_whole_keeps_only_its_bytes() {
		for beside in [0, 3] {
			let bytes = read_held(&mut &b"ab\n"[..], beside, 350).unwrap();
			assert_eq!((bytes.len(), bytes.capacity()), (3, 3), "beside {beside}");
		}
		let lines = FileLines::split("one\ntwo\nthree\nfour\nfive");
		assert_eq!((lines.lines.len(), lines.lines.capacity()), (5, 5));
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "a\n", "b\n");
		assert_eq!(
			run_limited(dir.path(), "", &["a.txt", "b.txt"], 420),
			(1, "1c1\n< a\n---\n> b\n".to_owned(), String::new())
		);
	}

	/// Contract: `-b` compares each line with each run of white space
	/// collapsed to one space, and holds that copy at its own length, not
	/// at the length of the line it comes from: `x`, 80 spaces and `y` make a
	/// 3-byte key, which fits beside 165 bytes of files and line data and the
	/// 336 bytes the comparison holds within a limit of 504, so the files
	/// compare (status 1). A run of 30 ideographic spaces (90 bytes) is one
	/// space too: `p`, the run and `q` against `p q` hold 177 bytes of files
	/// and line data, two keys of 3 bytes and 48 bytes the comparison of the
	/// equal lines holds, which fit a limit of 231 and compare equal, and
	/// pass a limit of 230, naming the second file. Failure mode: diff charged
	/// each key at the length of its line (82 and 91 bytes) and failed with
	/// status 2.
	#[test]
	fn space_collapsed_copies_are_held_at_their_collapsed_size() {
		let dir = tempfile::tempdir().unwrap();
		let spaced = format!("x{}y", " ".repeat(80));
		write_pair(dir.path(), &format!("{spaced}\n"), "z\n");
		assert_eq!(
			run_limited(dir.path(), "", &["-b", "a.txt", "b.txt"], 504),
			(1, format!("1c1\n< {spaced}\n---\n> z\n"), String::new())
		);
		write_pair(dir.path(), &format!("p{}q\n", "\u{3000}".repeat(30)), "p q\n");
		let args = ["-b", "a.txt", "b.txt"];
		assert_eq!(run_limited(dir.path(), "", &args, 231), (0, String::new(), String::new()));
		let refused = "diff: b.txt: input exceeds 230 bytes, the most a read keeps\n";
		assert_eq!(run_limited(dir.path(), "", &args, 230), (2, String::new(), refused.to_owned()));
	}

	/// Contract: the comparison counts what it holds beside both files, the
	/// slices of their lines and their keys, at the size each part takes: the
	/// ids of the keys, the Myers frontier (2·(N+M)+3 entries), the edit
	/// history its paths keep, and the runs and edits it gives. Two files of
	/// 1,000 lines, `a` and `b`, hold at most 284,120 bytes at one time on a
	/// 64-bit target: 4,000 of files, 80,000 of slices and keys (40 a line),
	/// 8,000 of ids, 96,072 of a frontier of 4,003 entries of 24 bytes, and
	/// 96,048 of 2,001 runs of history of 48 bytes. So diff fails past a
	/// limit of 130 KiB, and of 284,119, with the named error and status 2
	/// (cited at `files_held_together_past_the_limit_fail_with_the_named_error`),
	/// naming the second file, and at 284,120 they compare. Failure mode: the
	/// comparison was counted at three words a line (132,128 bytes in all),
	/// so the pair ran at a limit of 130 KiB.
	#[test]
	fn the_comparison_counts_its_tokens_frontier_and_history_beside_the_lines() {
		let refused = |limit: usize| {
			format!("diff: b.txt: input exceeds {limit} bytes, the most a read keeps\n")
		};
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &"a\n".repeat(1000), &"b\n".repeat(1000));
		let args = ["a.txt", "b.txt"];
		let changed = format!("1,1000c1,1000\n{}---\n{}", "< a\n".repeat(1000), "> b\n".repeat(1000));
		assert_eq!(run_limited(dir.path(), "", &args, 284_120), (1, changed, String::new()));
		for limit in [130 << 10, 284_119] {
			assert_eq!(run_limited(dir.path(), "", &args, limit), (2, String::new(), refused(limit)));
		}
	}

	/// Contract: the edit history the Myers search keeps (a run for each
	/// stretch of each path it extends) counts as it grows, not at a size
	/// for each line: it can grow with the square of the lines. 300 lines
	/// of `a`, `b`, `c` against 300 of `c`, `b`, `a` keep more than 512 KiB
	/// of history at one time, where their files, lines, tokens and
	/// frontier take less than 64 KiB: past a limit of 512 KiB diff fails
	/// with the named error and status 2, naming the second file, and at 4
	/// MiB they compare. Failure mode: the history was not counted, or was
	/// counted for each line, and the pair held megabytes at 512 KiB.
	#[test]
	fn the_edit_history_of_the_comparison_counts_as_it_grows() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), &"a\nb\nc\n".repeat(100), &"c\nb\na\n".repeat(100));
		let args = ["a.txt", "b.txt"];
		let (code, _, err) = run_limited(dir.path(), "", &args, 4 << 20);
		assert_eq!((code, err.as_str()), (1, ""));
		let refused = "diff: b.txt: input exceeds 524288 bytes, the most a read keeps\n";
		assert_eq!(run_limited(dir.path(), "", &args, 512 << 10), (2, String::new(), refused.into()));
	}

	/// Contract: in a directory walk diff holds the names of the entries of
	/// each directory it compares, from both operands, until it has compared
	/// them all: the list counts its slots and its names, and it counts
	/// beside all diff compares below it. Past the limit diff fails with the
	/// named error and status 2, naming the directory it lists or the file it
	/// reads. At a limit of 16 KiB the 200 names of 100 bytes that `a` and
	/// `b` hold do not fit, and nor do the 1,024 slots of the list of the 701
	/// short names `e` and `f` hold. The 80 names that `c` and `d` hold fit,
	/// but not beside the pair of 40-line files in `sub`, which alone
	/// compares within the limit. Failure mode: the names or the slots were
	/// not counted, or not beside what diff holds below them, and diff
	/// compared the walks at a limit of 16 KiB.
	#[test]
	fn the_names_of_a_directory_count_while_diff_compares_below_it() {
		let refused = |name: &str| {
			format!("diff: {name}: input exceeds 16384 bytes, the most a read keeps\n")
		};
		let dir = tempfile::tempdir().unwrap();
		let name = |n: usize, long: bool| {
			if long { format!("{n:03}{}", "x".repeat(97)) } else { n.to_string() }
		};
		let sides = [("a", 200, true), ("b", 200, true), ("c", 80, true), ("d", 80, true)];
		for (side, count, long) in sides.into_iter().chain([("e", 700, false), ("f", 700, false)]) {
			fs::create_dir_all(dir.path().join(side).join("sub")).unwrap();
			for n in 0..count {
				fs::write(dir.path().join(side).join(name(n, long)), "x\n").unwrap();
			}
		}
		fs::write(dir.path().join("c/sub/f"), "a\n".repeat(40)).unwrap();
		fs::write(dir.path().join("d/sub/f"), "b\n".repeat(40)).unwrap();
		let run = |args: &[&str]| run_limited(dir.path(), "", args, 16 << 10);
		let changed = format!("1,40c1,40\n{}---\n{}", "< a\n".repeat(40), "> b\n".repeat(40));
		let prefix = "diff -r c/sub/f d/sub/f\n";
		assert_eq!(run(&["-r", "c/sub", "d/sub"]), (1, prefix.to_owned() + &changed, String::new()));
		assert_eq!(run(&["-r", "a", "b"]), (2, String::new(), refused("a")));
		assert_eq!(run(&["-r", "e", "f"]), (2, String::new(), refused("e")));
		assert_eq!(run(&["-r", "c", "d"]), (2, String::new(), refused("d/sub/f")));
	}

	/// Contract: in a directory walk diff holds the paths of each entry it
	/// compares (as it prints them and as it opens them, for both operands)
	/// while it compares below that entry, so the paths of a deep walk count
	/// together with the names: past the limit diff fails with the named
	/// error and status 2, naming the entry it lists or compares there (the
	/// depth at which it fails depends on the length of the test's own
	/// directory). Eighteen directories deep, each named with 200 bytes, hold
	/// more than 64 KiB of paths; with room the walk compares. Failure mode:
	/// the paths were not counted, and the walk held over 200 KiB of them at
	/// a limit of 64 KiB.
	#[test]
	fn the_paths_of_a_directory_walk_count_while_diff_compares_below_them() {
		let dir = tempfile::tempdir().unwrap();
		let name = |n: usize| format!("{n:02}{}", "n".repeat(198));
		let deep: std::path::PathBuf = (0..18).map(name).collect();
		for side in ["a", "b"] {
			fs::create_dir_all(dir.path().join(side).join(&deep)).unwrap();
			fs::write(dir.path().join(side).join(&deep).join("f"), "x\n").unwrap();
		}
		let run = |limit: usize| run_limited(dir.path(), "", &["-r", "a", "b"], limit);
		assert_eq!(run(1 << 20), (0, String::new(), String::new()));
		let (code, out, err) = run(64 << 10);
		assert_eq!((code, out.as_str()), (2, ""), "{err}");
		let refused = ": input exceeds 65536 bytes, the most a read keeps\n";
		let named = err.starts_with("diff: a/") || err.starts_with("diff: b/");
		assert!(named && err.ends_with(refused), "{err}");
	}

	/// Contract: the `diff -r A/x B/x` line of a pair in a walk holds no bytes
	/// beside the pair (`PairPrefix` writes it from the two names), so a pair
	/// in a walk needs the same room past the reads of its files as the same
	/// two files given as operands: the least limit at which the walk
	/// compares two different files passes the least limit at which a walk
	/// of the same names reads two equal files of the same size by exactly
	/// what the files given as operands need past their reads. The names are
	/// 200 bytes, so the line is over 400. Failure mode: the line was made as
	/// a string before the pair was compared and then counted with the pair,
	/// so the walk needed that much more room than its files do.
	#[test]
	fn the_line_before_a_pair_in_a_walk_holds_nothing_beside_the_pair() {
		let dir = tempfile::tempdir().unwrap();
		let name = format!("f{}", "n".repeat(199));
		for (side, line) in [("a", "a\n"), ("b", "b\n"), ("c", "a\n"), ("d", "a\n")] {
			fs::create_dir_all(dir.path().join(side)).unwrap();
			fs::write(dir.path().join(side).join(&name), line.repeat(20)).unwrap();
		}
		let least = |args: &[&str], status: i32| {
			let (mut low, mut high) = (1, 1 << 20);
			assert_eq!(run_limited(dir.path(), "", args, high).0, status, "{args:?}");
			while low < high {
				let limit = (low + high) / 2;
				if run_limited(dir.path(), "", args, limit).0 == status {
					high = limit;
				} else {
					low = limit + 1;
				}
			}
			low
		};
		let (file_a, file_b, file_c, file_d) =
			(format!("a/{name}"), format!("b/{name}"), format!("c/{name}"), format!("d/{name}"));
		let walk = least(&["-r", "a", "b"], 1) - least(&["-r", "c", "d"], 0);
		let files = least(&[file_a.as_str(), &file_b], 1) - least(&[file_c.as_str(), &file_d], 0);
		assert_eq!(walk, files);
		let changed = format!("1,20c1,20\n{}---\n{}", "< a\n".repeat(20), "> b\n".repeat(20));
		let (code, out, err) = run_limited(dir.path(), "", &["-r", "a", "b"], 1 << 20);
		let expected = format!("diff -r {file_a} {file_b}\n{changed}");
		assert_eq!((code, out, err), (1, expected, String::new()));
	}

	/// `-i`'s fold is [`str::to_lowercase`], written into a copy of the size
	/// [`folded_len`] counts for it, which it never grows: final sigma, folds
	/// longer and shorter than their lines, and case-ignorable characters
	/// around `Σ`.
	#[test]
	fn case_folds_match_to_lowercase_within_their_counted_size() {
		for line in [
			"",
			"Plain ASCII",
			"ΟΔΟΣ",
			"ΟΔΟΣ ΚΑΙ ΣΑΣ",
			"Σ",
			"ΣΣ",
			"AΣ",
			"AΣB",
			"1Σ",
			"AΣ.",
			"AΣ'B",
			"A'Σ",
			"A\u{301}Σ",
			"AΣ\u{301}",
			"AΣ\u{301}B",
			"ʰΣ",
			"x İSTANBUL Ⱥ ẞ ǅ",
			"ȺΣ ẞΣ",
		] {
			let size = folded_len(line);
			let out = String::with_capacity(size);
			let capacity = out.capacity();
			let folded = fold_case(line, out);
			assert_eq!(folded, line.to_lowercase(), "{line:?}");
			assert_eq!((folded.len(), folded.capacity()), (size, capacity), "{line:?}");
		}
	}

	#[test]
	fn identical_files_print_nothing_and_exit_zero() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\ntwo\n", "one\ntwo\n");
		assert_eq!(run_in(dir.path(), "", &["a.txt", "b.txt"]), (0, String::new(), String::new()));
	}

	// Defends: real diff emits *normal* format by default; unified output
	// without -u broke pipelines expecting `NcN` change commands.
	#[test]
	fn default_output_is_normal_format() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\ntwo\nthree\n", "one\nTWO\nthree\n");
		assert_eq!(
			run_in(dir.path(), "", &["a.txt", "b.txt"]),
			(1, "2c2\n< two\n---\n> TWO\n".to_string(), String::new())
		);
	}

	// Defends: normal-format `d`/`a` commands carry the peer file's position.
	#[test]
	fn normal_format_uses_add_and_delete_commands() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\ntwo\n", "one\n");
		let (code, stdout, _) = run_in(dir.path(), "", &["a.txt", "b.txt"]);
		assert_eq!((code, stdout.as_str()), (1, "2d1\n< two\n"));
		let (code, stdout, _) = run_in(dir.path(), "", &["b.txt", "a.txt"]);
		assert_eq!((code, stdout.as_str()), (1, "1a2\n> two\n"));
	}

	// Defends: a final line without newline must still diff, with the GNU
	// `\ No newline at end of file` marker.
	#[test]
	fn missing_trailing_newline_is_reported() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\n", "one");
		assert_eq!(
			run_in(dir.path(), "", &["a.txt", "b.txt"]),
			(1, "1c1\n< one\n---\n> one\n\\ No newline at end of file\n".to_string(), String::new())
		);
	}

	// Defends: -u emits unified format with GNU `NAME\tTIMESTAMP` headers.
	#[test]
	fn unified_flag_emits_unified_with_timestamped_headers() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\ntwo\nthree\n", "one\nTWO\nthree\n");
		let (code, stdout, stderr) = run_in(dir.path(), "", &["-u", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		let mut lines = stdout.lines();
		let first = lines.next().unwrap();
		let second = lines.next().unwrap();
		assert!(first.starts_with("--- a.txt\t"), "got: {first}");
		assert!(second.starts_with("+++ b.txt\t"), "got: {second}");
		// Timestamp shape: `2026-08-20 12:34:56.123456789 +0200`.
		let stamp = first.split('\t').nth(1).unwrap();
		assert_eq!((stamp.as_bytes()[4], stamp.as_bytes()[7]), (b'-', b'-'), "got: {stamp}");
		assert!(stamp.contains('.') && (stamp.contains(" +") || stamp.contains(" -")));
		assert!(stdout.contains("@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n"), "got: {stdout}");
	}

	fn assert_headers_use_the_shell_time_zone(flag: &str, markers: [&str; 2]) {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "old\n", "new\n");
		let time = std::time::UNIX_EPOCH + Duration::new(1_700_000_000, 123_456_700);
		for name in ["a.txt", "b.txt"] {
			fs::File::options()
				.write(true)
				.open(dir.path().join(name))
				.unwrap()
				.set_times(fs::FileTimes::new().set_modified(time))
				.unwrap();
		}
		let (mut host, capture) = Host::for_test("diff", "", dir.path());
		host.set_test_var("TZ", "Asia/Tokyo");
		let argv: Vec<OsString> = ["diff", flag, "a.txt", "b.txt"].into_iter().map(OsString::from).collect();
		let parsed = Diff::try_parse_from(Diff::rewrite_argv(argv).unwrap()).unwrap();
		assert_eq!(run_caught::<Diff>(parsed, &mut host), 1, "{}", capture.err());
		assert_eq!(capture.err(), "");
		let stdout = capture.out();
		let mut lines = stdout.lines();
		for (marker, name) in markers.into_iter().zip(["a.txt", "b.txt"]) {
			assert_eq!(lines.next().unwrap(), format!("{marker} {name}\t2023-11-15 07:13:20.123456700 +0900"));
		}
	}

	#[test]
	fn unified_headers_use_the_shell_time_zone() {
		assert_headers_use_the_shell_time_zone("-u", ["---", "+++"]);
	}

	#[test]
	fn context_headers_use_the_shell_time_zone() {
		assert_headers_use_the_shell_time_zone("-c", ["***", "---"]);
	}

	fn assert_out_of_range_headers(flag: &str, format: Format, markers: [&str; 2]) {
		for (year, stamp) in [
			(10000, "+10000-01-01 00:00:00.123456700 +0000"),
			(-10000, "-10000-01-01 00:00:00.123456700 +0000"),
		] {
			let dir = tempfile::tempdir().unwrap();
			write_pair(dir.path(), "old\n", "new\n");
			let Some(time) = crate::time_zone::system_time_at(
				chrono::Utc.with_ymd_and_hms(year, 1, 1, 0, 0, 0).unwrap(),
				123_456_700,
			) else {
				eprintln!("year {year}: SystemTime cannot represent it on this platform; skipping");
				continue;
			};
			let mut stored = true;
			for name in ["a.txt", "b.txt"] {
				let file = fs::File::options().write(true).open(dir.path().join(name)).unwrap();
				if let Err(error) = file.set_times(fs::FileTimes::new().set_modified(time)) {
					eprintln!("year {year}: File::set_times failed ({error}); checking supplied SystemTime");
					stored = false;
				} else if file.metadata().unwrap().modified().ok() != Some(time) {
					eprintln!("year {year}: filesystem lost mtime; checking supplied SystemTime");
					stored = false;
				}
			}
			let time_zone = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
			let stdout = if stored {
				let (mut host, capture) = Host::for_test("diff", "", dir.path());
				host.set_test_var("TZ", "Asia/Tokyo");
				let parsed = Diff::try_parse_from(["diff", flag, "a.txt", "b.txt"]).unwrap();
				assert_eq!(run_caught::<Diff>(parsed, &mut host), 1, "{}", capture.err());
				assert_eq!(capture.err(), "");
				capture.out()
			} else {
				let opts = Options {
					format, brief: false, report_identical: false, recursive: false, new_file: false,
					ignore_case: false, ignore_all_space: false, ignore_space_change: false,
					ignore_blank_lines: false, strip_trailing_cr: false, labels: &[], excludes: &[],
					time_zone: &time_zone, input_limit: crate::held::DEFAULT_LIMIT,
				};
				let mut output = Vec::new();
				assert!(diff_pair(Path::new("a.txt"), b"old\n", Some(time), Path::new("b.txt"),
					b"new\n", Some(time), opts, None, 0, &mut output).unwrap());
				String::from_utf8(output).unwrap()
			};
			let mut lines = stdout.lines();
			for (marker, name) in markers.into_iter().zip(["a.txt", "b.txt"]) {
				assert_eq!(lines.next().unwrap(), format!("{marker} {name}\t{stamp}"));
			}
			assert!(stdout.contains("old\n") && stdout.contains("new\n"), "got: {stdout}");
		}
	}

	#[test]
	fn unified_headers_keep_out_of_range_timestamps() {
		assert_out_of_range_headers("-u", Format::Unified(3), ["---", "+++"]);
	}

	#[test]
	fn context_headers_keep_out_of_range_timestamps() {
		assert_out_of_range_headers("-c", Format::Context(3), ["***", "---"]);
	}

	// Defends: -L/--label (twice) replaces name *and* timestamp in headers.
	#[test]
	fn labels_override_unified_headers() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "old\n", "new\n");
		for args in [&["-u", "-L", "before", "-L", "after"][..], &["-u", "--label", "before", "--label", "after"]] {
			let mut argv = args.to_vec();
			argv.extend(["a.txt", "b.txt"]);
			let (code, stdout, stderr) = run_in(dir.path(), "", &argv);
			assert_eq!((code, stderr.as_str()), (1, ""), "args: {args:?}");
			assert!(stdout.starts_with("--- before\n+++ after\n@@ "), "got: {stdout}");
		}
	}

	fn assert_labeled_diff_against_stdin(args: &[&str]) {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("one.txt"), "a\nb\n").unwrap();
		let (code, stdout, stderr) = run_in(dir.path(), "a\nc\n", args);
		assert_eq!(
			(code, stdout.as_str(), stderr.as_str()),
			(1, "--- left\n+++ right\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n", ""),
			"args: {args:?}"
		);
	}

	#[test]
	fn interleaved_separate_label_keeps_stdin() {
		assert_labeled_diff_against_stdin(&["-u", "--label", "left", "one.txt", "--label", "right", "-"]);
	}

	#[test]
	fn interleaved_equals_label_accepts_trailing_unified_flag() {
		assert_labeled_diff_against_stdin(&["--label=left", "one.txt", "--label=right", "-", "-u"]);
	}

	// Defends: GNU rejects a third label instead of silently dropping it.
	#[test]
	fn three_labels_are_rejected() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "x\n", "y\n");
		let (code, _, stderr) =
			run_in(dir.path(), "", &["-L", "1", "-L", "2", "-L", "3", "a.txt", "b.txt"]);
		assert_eq!(code, 2);
		assert!(stderr.contains("too many file label options"), "got: {stderr}");
	}

	// Defends: attached counts (-U0, obsolete -u0) and bundled shorts
	// (-ru, -rq, -urN) all parse — the leading LLM failure mode.
	#[test]
	fn attached_counts_and_bundled_flags_parse() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\ntwo\nthree\n", "one\nTWO\nthree\n");
		for args in [&["-U0"][..], &["-u0"], &["-U", "0"]] {
			let mut argv = args.to_vec();
			argv.extend(["a.txt", "b.txt"]);
			let (code, stdout, stderr) = run_in(dir.path(), "", &argv);
			assert_eq!((code, stderr.as_str()), (1, ""), "args: {args:?}");
			assert!(stdout.contains("@@ -2 +2 @@\n-two\n+TWO\n"), "args: {args:?}: {stdout}");
		}
		let (code, stdout, stderr) = run_in(dir.path(), "", &["-ru", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		assert!(stdout.starts_with("--- a.txt\t"), "got: {stdout}");
		let (code, _, stderr) = run_in(dir.path(), "", &["-urN", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		let (code, stdout, stderr) = run_in(dir.path(), "", &["-rq", "a.txt", "b.txt"]);
		assert_eq!(
			(code, stdout.as_str(), stderr.as_str()),
			(1, "Files a.txt and b.txt differ\n", "")
		);
	}

	// Defends: -u and -c are conflicting output styles.
	#[test]
	fn unified_and_context_styles_conflict() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "x\n", "y\n");
		let (code, _, stderr) = run_in(dir.path(), "", &["-u", "-c", "a.txt", "b.txt"]);
		assert_eq!(code, 2);
		assert!(stderr.contains("cannot be used with"), "got: {stderr}");
	}

	// Defends: -c emits GNU copied-context format with `!` change markers.
	#[test]
	fn context_format_renders_changed_lines() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\ntwo\nthree\n", "one\nTWO\nthree\n");
		let (code, stdout, stderr) = run_in(dir.path(), "", &["-c", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		assert!(stdout.starts_with("*** a.txt\t"), "got: {stdout}");
		assert!(stdout.contains("\n--- b.txt\t"), "got: {stdout}");
		assert!(
			stdout.contains(
				"***************\n*** 1,3 ****\n  one\n! two\n  three\n--- 1,3 ----\n  one\n! TWO\n  three\n"
			),
			"got: {stdout}"
		);
	}

	// Defends: -w must change the comparison, not just parse.
	#[test]
	fn ignore_all_space_equates_whitespace_only_changes() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one  two\n\tthree\n", "onetwo\nthree \n");
		assert_eq!(
			run_in(dir.path(), "", &["-w", "a.txt", "b.txt"]),
			(0, String::new(), String::new())
		);
		// Real changes still surface under -w.
		write_pair(dir.path(), "one\n", "two\n");
		let (code, stdout, _) = run_in(dir.path(), "", &["-w", "a.txt", "b.txt"]);
		assert_eq!((code, stdout.as_str()), (1, "1c1\n< one\n---\n> two\n"));
	}

	// Defends: -b ignores amount-of-whitespace changes but not added
	// whitespace where none existed.
	#[test]
	fn ignore_space_change_collapses_runs_only() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one   two \n", "one two\n");
		assert_eq!(
			run_in(dir.path(), "", &["-b", "a.txt", "b.txt"]),
			(0, String::new(), String::new())
		);
		write_pair(dir.path(), "onetwo\n", "one two\n");
		let (code, _, _) = run_in(dir.path(), "", &["-b", "a.txt", "b.txt"]);
		assert_eq!(code, 1);
	}

	// Defends: -i case-insensitive comparison.
	#[test]
	fn ignore_case_equates_case_only_changes() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "One Two\n", "oNE tWO\n");
		assert_eq!(
			run_in(dir.path(), "", &["-i", "a.txt", "b.txt"]),
			(0, String::new(), String::new())
		);
	}

	// Defends: -B suppresses blank-only hunks; blank-only files compare equal
	// while real changes elsewhere still print (with true line numbers).
	#[test]
	fn ignore_blank_lines_suppresses_blank_only_hunks() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\n\ntwo\n", "one\ntwo\n");
		assert_eq!(
			run_in(dir.path(), "", &["-B", "a.txt", "b.txt"]),
			(0, String::new(), String::new())
		);
		write_pair(
			dir.path(),
			"a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n",
			"a\n\nb\nc\nd\ne\nf\ng\nh\ni\nJ\n",
		);
		let (code, stdout, _) = run_in(dir.path(), "", &["-B", "a.txt", "b.txt"]);
		assert_eq!((code, stdout.as_str()), (1, "10c11\n< j\n---\n> J\n"));
	}

	#[test]
	fn blank_replacements_stay_attached_to_nonblank_changes() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "α\n\nω\n", "α\nβ\nω\n");
		assert_eq!(
			run_in(dir.path(), "", &["-B", "a.txt", "b.txt"]),
			(1, "2c2\n< \n---\n> β\n".to_string(), String::new())
		);
	}

	#[test]
	fn blank_hunk_suppression_respects_context_boundary() {
		let dir = tempfile::tempdir().unwrap();
		// Two equal lines join the blank change to the real change at -U1.
		write_pair(dir.path(), "a\nb\nold\n", "\na\nb\nnew\n");
		let (code, stdout, stderr) = run_in(dir.path(), "", &["-B", "-U1", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		assert!(stdout.ends_with("@@ -1,3 +1,4 @@\n+\n a\n b\n-old\n+new\n"), "{stdout}");

		// One extra equal line separates the blank-only hunk, which is dropped.
		write_pair(dir.path(), "a\nb\nc\nold\n", "\na\nb\nc\nnew\n");
		let (code, stdout, stderr) = run_in(dir.path(), "", &["-B", "-U1", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		assert!(stdout.ends_with("@@ -3,2 +4,2 @@\n c\n-old\n+new\n"), "{stdout}");
		assert_eq!(stdout.matches("@@ -").count(), 1);
	}

	#[test]
	fn normalized_keys_render_original_unicode_and_eof() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), " É \n古\n", "é\n新");
		let (code, stdout, stderr) =
			run_in(dir.path(), "", &["-iw", "-U1", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		assert!(
			stdout.ends_with("@@ -1,2 +1,2 @@\n  É \n-古\n+新\n\\ No newline at end of file\n"),
			"{stdout}"
		);
	}

	// Defends: --strip-trailing-cr equates CRLF and LF inputs.
	#[test]
	fn strip_trailing_cr_equates_crlf_and_lf() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "one\r\ntwo\r\n", "one\ntwo\n");
		assert_eq!(
			run_in(dir.path(), "", &["--strip-trailing-cr", "a.txt", "b.txt"]),
			(0, String::new(), String::new())
		);
		let (code, _, _) = run_in(dir.path(), "", &["a.txt", "b.txt"]);
		assert_eq!(code, 1);
	}

	// Defends: -s reports identical files, including ignore-flag identity.
	#[test]
	fn report_identical_files_prints_message() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "same\n", "same\n");
		assert_eq!(
			run_in(dir.path(), "", &["-s", "a.txt", "b.txt"]),
			(0, "Files a.txt and b.txt are identical\n".to_string(), String::new())
		);
		write_pair(dir.path(), "same  x\n", "same x\n");
		assert_eq!(
			run_in(dir.path(), "", &["-s", "-w", "a.txt", "b.txt"]),
			(0, "Files a.txt and b.txt are identical\n".to_string(), String::new())
		);
	}

	#[test]
	fn brief_reports_one_line_per_differing_pair() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "x\n", "y\n");
		assert_eq!(
			run_in(dir.path(), "", &["-q", "a.txt", "b.txt"]),
			(1, "Files a.txt and b.txt differ\n".to_string(), String::new())
		);
	}

	#[test]
	fn color_flag_is_accepted_and_ignored() {
		let dir = tempfile::tempdir().unwrap();
		write_pair(dir.path(), "x\n", "y\n");
		let (code, stdout, stderr) =
			run_in(dir.path(), "", &["--color=always", "a.txt", "b.txt"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		assert!(!stdout.contains('\u{1b}'), "got: {stdout}");
	}

	#[test]
	fn binary_inputs_report_binary_difference() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a.bin"), b"aa\x00bb").unwrap();
		fs::write(dir.path().join("b.bin"), b"aa\x00cc").unwrap();
		assert_eq!(
			run_in(dir.path(), "", &["a.bin", "b.bin"]),
			(1, "Binary files a.bin and b.bin differ\n".to_string(), String::new())
		);
	}

	#[test]
	fn missing_operand_file_is_trouble() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a.txt"), "x\n").unwrap();
		assert_eq!(
			run_in(dir.path(), "", &["a.txt", "nope.txt"]),
			(2, String::new(), "diff: nope.txt: No such file or directory\n".to_string())
		);
	}

	#[test]
	fn missing_second_operand_is_usage_error() {
		let dir = tempfile::tempdir().unwrap();
		let (code, stdout, stderr) = run_in(dir.path(), "", &["only-one"]);
		assert_eq!(code, 2);
		assert_eq!(stdout, "");
		assert!(stderr.contains("required"), "got: {stderr}");
	}

	#[test]
	fn new_file_treats_missing_operand_as_empty() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a.txt"), "one\n").unwrap();
		assert_eq!(
			run_in(dir.path(), "", &["-N", "nope.txt", "a.txt"]),
			(1, "0a1\n> one\n".to_string(), String::new())
		);
	}

	#[test]
	fn dash_reads_builtin_stdin() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
		assert_eq!(
			run_in(dir.path(), "one\ntwo\n", &["a.txt", "-"]),
			(0, String::new(), String::new())
		);
		let (code, stdout, _) = run_in(dir.path(), "one\nTWO\n", &["a.txt", "-"]);
		assert_eq!((code, stdout.as_str()), (1, "2c2\n< two\n---\n> TWO\n"));
	}

	// Defends: without -r, subdirectories are announced, not recursed into,
	// and their differing contents do not affect the exit code.
	#[test]
	fn directories_do_not_recurse_without_r() {
		let dir = tempfile::tempdir().unwrap();
		let (a, b) = (dir.path().join("a"), dir.path().join("b"));
		fs::create_dir_all(a.join("sub")).unwrap();
		fs::create_dir_all(b.join("sub")).unwrap();
		fs::write(a.join("common.txt"), "same\n").unwrap();
		fs::write(b.join("common.txt"), "same\n").unwrap();
		fs::write(a.join("sub/inner.txt"), "old\n").unwrap();
		fs::write(b.join("sub/inner.txt"), "new\n").unwrap();
		assert_eq!(
			run_in(dir.path(), "", &["a", "b"]),
			(0, "Common subdirectories: a/sub and b/sub\n".to_string(), String::new())
		);
	}

	#[test]
	fn directories_diff_recursively_with_only_in_lines() {
		let dir = tempfile::tempdir().unwrap();
		let (a, b) = (dir.path().join("a"), dir.path().join("b"));
		fs::create_dir_all(a.join("sub")).unwrap();
		fs::create_dir_all(b.join("sub")).unwrap();
		fs::write(a.join("common.txt"), "same\n").unwrap();
		fs::write(b.join("common.txt"), "same\n").unwrap();
		fs::write(a.join("only.txt"), "left\n").unwrap();
		fs::write(b.join("other.txt"), "right\n").unwrap();
		fs::write(a.join("sub/inner.txt"), "old\n").unwrap();
		fs::write(b.join("sub/inner.txt"), "new\n").unwrap();
		let (code, stdout, stderr) = run_in(dir.path(), "", &["-r", "a", "b"]);
		assert_eq!(code, 1);
		assert_eq!(stderr, "");
		assert!(stdout.contains("Only in a: only.txt\n"), "got: {stdout}");
		assert!(stdout.contains("Only in b: other.txt\n"), "got: {stdout}");
		assert!(
			stdout.contains("diff -r a/sub/inner.txt b/sub/inner.txt\n1c1\n< old\n---\n> new\n"),
			"got: {stdout}"
		);
		assert!(!stdout.contains("common.txt"), "got: {stdout}");
	}

	// Defends: -x excludes matching base names from directory walks, both for
	// diffing and for `Only in` reporting.
	#[test]
	fn exclude_globs_skip_matching_names() {
		let dir = tempfile::tempdir().unwrap();
		let (a, b) = (dir.path().join("a"), dir.path().join("b"));
		fs::create_dir_all(a.join(".git")).unwrap();
		fs::create_dir_all(&b).unwrap();
		fs::write(a.join(".git/state"), "x\n").unwrap();
		fs::write(a.join("keep.txt"), "old\n").unwrap();
		fs::write(b.join("keep.txt"), "new\n").unwrap();
		fs::write(a.join("skip.log"), "left\n").unwrap();
		fs::write(b.join("other.log"), "right\n").unwrap();
		let (code, stdout, stderr) =
			run_in(dir.path(), "", &["-r", "-x", "*.log", "-x", ".git", "a", "b"]);
		assert_eq!((code, stderr.as_str()), (1, ""));
		assert!(stdout.contains("diff -r a/keep.txt b/keep.txt\n1c1\n< old\n---\n> new\n"), "got: {stdout}");
		assert!(!stdout.contains(".git"), "got: {stdout}");
		assert!(!stdout.contains(".log"), "got: {stdout}");
	}

	#[test]
	fn identical_directories_exit_zero() {
		let dir = tempfile::tempdir().unwrap();
		let (a, b) = (dir.path().join("a"), dir.path().join("b"));
		fs::create_dir_all(&a).unwrap();
		fs::create_dir_all(&b).unwrap();
		fs::write(a.join("f.txt"), "same\n").unwrap();
		fs::write(b.join("f.txt"), "same\n").unwrap();
		assert_eq!(run_in(dir.path(), "", &["-r", "a", "b"]), (0, String::new(), String::new()));
	}

	#[test]
	fn help_renders_to_builtin_stdout() {
		let dir = tempfile::tempdir().unwrap();
		let (code, capture) = run_util::<Diff>(&["--help"], "", dir.path());
		assert_eq!(code, 0);
		assert!(capture.out().contains("Usage:"));
		assert!(capture.out().contains("Compare files line by line"));
		assert_eq!(capture.err(), "");
	}
}
