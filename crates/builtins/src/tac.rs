//! `tac` builtin: write each file to standard output, last line first.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	ffi::{OsStr, OsString},
	io::{BufWriter, Read, Seek, SeekFrom, Write},
};

use clap::{Arg, ArgAction, ArgMatches, Command};
use memchr::memmem;
use thiserror::Error;
use uucore::display::Quotable;

use crate::{
	held,
	host::{Host, Utility, format_usage, matches_parser, strip_errno},
};

mod options {
	pub static BEFORE: &str = "before";
	pub static REGEX: &str = "regex";
	pub static SEPARATOR: &str = "separator";
	pub static FILE: &str = "file";
}

#[derive(Debug, Error)]
enum TacError {
	/// A regular expression given by the user is invalid.
	#[error("invalid regular expression: {0}")]
	InvalidRegex(regex::Error),
	/// An error opening a file for reading.
	#[error("failed to open {} for reading: {}", .0.quote(), strip_errno(.1))]
	Open(OsString, std::io::Error),
	/// An error reading the contents of a file or stdin.
	#[error("{}: read error: {}", .0.maybe_quote(), strip_errno(.1))]
	Read(OsString, std::io::Error),
	/// Input past the limit on what tac holds ([`held::TooLong`]): the
	/// shell's own text for a read past its limit.
	#[error("{}: {}", .0.maybe_quote(), .1)]
	TooLong(OsString, std::io::Error),
	/// An error writing the reversed contents of a file or stdin.
	#[error("failed to write to stdout: {}", strip_errno(.0))]
	Write(std::io::Error),
}

impl TacError {
	/// A failed read of `name`: [`TacError::TooLong`] past the limit, else
	/// [`TacError::Read`].
	fn read(name: OsString, error: std::io::Error) -> Self {
		if held::is_too_long(&error) {
			Self::TooLong(name, error)
		} else {
			Self::Read(name, error)
		}
	}
}

/// Parsed `tac` invocation.
pub(crate) struct Tac {
	matches: ArgMatches,
}

matches_parser!(Tac, app);

impl Utility for Tac {
	const NAME: &'static str = "tac";

	fn run(self, host: &mut Host) -> i32 {
		run_matches(&self.matches, host)
	}
}

#[allow(dead_code, reason = "called by the separately feature-gated tail builtin")]
/// Runs `tac` with `argv` (argv[0] is the command name) against `host`.
/// Entry point for BSD `tail -r` delegation.
pub(crate) fn run_argv(argv: Vec<std::ffi::OsString>, host: &mut Host) -> i32 {
	match <Tac as clap::Parser>::try_parse_from(argv) {
		Ok(parsed) => parsed.run(host),
		Err(error) => {
			let rendered = error.to_string();
			if error.use_stderr() {
				let _ = write!(host.stderr, "{rendered}");
				i32::from(Tac::USAGE_ERROR)
			} else {
				let _ = write!(host.stdout, "{rendered}");
				0
			}
		},
	}
}

fn run_matches(matches: &ArgMatches, host: &mut Host) -> i32 {
	match tac_main(matches, host) {
		Ok(()) => host.exit_code(),
		Err(error) => {
			show(host, &error);
			1
		},
	}
}

fn tac_main(matches: &ArgMatches, host: &mut Host) -> Result<(), TacError> {
	let before = matches.get_flag(options::BEFORE);
	let regex = matches.get_flag(options::REGEX);
	let raw_separator = matches
		.get_one::<OsString>(options::SEPARATOR)
		.map_or(OsStr::new("\n"), |separator| separator.as_os_str());

	let separator = if raw_separator.is_empty() { OsStr::new("\0") } else { raw_separator };
	let files: Vec<OsString> = matches
		.get_many::<OsString>(options::FILE)
		.map_or_else(|| vec![OsString::from("-")], |files| files.cloned().collect());

	tac(&files, before, regex, separator, host)
}

/// The `tac` argument model.
fn app() -> Command {
	Command::new(Tac::NAME)
		.version("0.8.0")
		.override_usage(format_usage("tac [OPTION]... [FILE]..."))
		.about("Write each file to standard output, last line first.")
		.infer_long_args(true)
		.arg(
			Arg::new(options::BEFORE)
				.short('b')
				.long(options::BEFORE)
				.help("attach the separator before instead of after")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::REGEX)
				.short('r')
				.long(options::REGEX)
				.help("interpret the sequence as a regular expression")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::SEPARATOR)
				.short('s')
				.long(options::SEPARATOR)
				.help("use STRING as the separator instead of newline")
				.value_parser(clap::value_parser!(OsString))
				.value_name("STRING"),
		)
		.arg(
			Arg::new(options::FILE)
				.hide(true)
				.action(ArgAction::Append)
				.value_parser(clap::value_parser!(OsString))
				.value_hint(clap::ValueHint::FilePath),
		)
}

/// Reports a recoverable per-file error and records a non-zero status.
///
/// This deliberately uses `Tac::NAME`: delegated `tail -r` invocations retain
/// `tac:` diagnostics even though the shared host's invocation name is `tail`.
fn show(host: &mut Host, error: &TacError) {
	let _ = writeln!(host.stderr, "{}: {error}", Tac::NAME);
	host.fail(1);
}

/// Prints lines of a buffer in reverse, with the line separator given as a regex.
fn buffer_tac_regex(
	data: &[u8],
	pattern: &regex::bytes::Regex,
	before: bool,
	host: &mut Host,
) -> std::io::Result<()> {
	let mut out = BufWriter::new(&mut host.stdout);

	// As we scan from right to left, this limits each search to bytes before the
	// separator found on the previous iteration.
	let mut this_line_end = data.len();
	// If `before` is true, each line starts immediately before its separator;
	// otherwise it starts immediately after it.
	let mut following_line_start = data.len();

	for i in (0..data.len()).rev() {
		if let Some(match_) = pattern.find_at(&data[..this_line_end], i)
			&& match_.start() == i
		{
			this_line_end = i;
			let separator_len = match_.end() - match_.start();
			if before {
				out.write_all(&data[i..following_line_start])?;
				following_line_start = i;
			} else {
				out.write_all(&data[i + separator_len..following_line_start])?;
				following_line_start = i + separator_len;
			}
		}
	}

	out.write_all(&data[..following_line_start])?;
	out.flush()
}

/// Input read per step when a file is read backwards.
const BLOCK: usize = 128 * 1024;
/// Output gathered per write: lines come out short and scattered.
const OUTPUT_BUFFER: usize = 64 * 1024;

/// Writes the input's lines to stdout in reverse, split on a literal separator.
///
/// `window` holds the input from offset `start` to its end. While no separator
/// is left in it and `start` is not 0, `read_before(offset, buffer)` fills
/// `buffer` with the input bytes that end at `offset`, so a file read backwards
/// keeps only one block and its unfinished line in memory. Separators match as
/// `memmem::rfind_iter` over the whole input would: each search ends where the
/// previously found separator starts.
///
/// The unfinished line is input held: past [`Host::input_limit`] bytes it
/// fails with [`TacError::TooLong`] naming `name`, and so does any line it
/// would write. The window holds at most the limit and one separator more,
/// the separator that ends the line before one of exactly the limit.
fn reverse_lines(
	mut window: Vec<u8>,
	mut start: usize,
	before: bool,
	separator: &[u8],
	host: &mut Host,
	name: &OsStr,
	mut read_before: impl FnMut(usize, &mut [u8]) -> Result<(), TacError>,
) -> Result<(), TacError> {
	let max_held = host.input_limit();
	let max_window = max_held.saturating_add(separator.len());
	let too_long = || TacError::TooLong(name.to_owned(), held::TooLong { limit: max_held }.into());
	let finder = memmem::FinderRev::new(separator);
	let mut out = BufWriter::with_capacity(OUTPUT_BUFFER, &mut host.stdout);
	// `window[..end]` is not written yet; separators are searched in `window[..limit]`.
	let mut end = window.len();
	let mut limit = end;
	loop {
		if let Some(i) = finder.rfind(&window[..limit]) {
			let line_start = if before { i } else { i + separator.len() };
			if end - line_start > max_held {
				return Err(too_long());
			}
			out.write_all(&window[line_start..end]).map_err(TacError::Write)?;
			end = line_start;
			limit = i;
		} else if start == 0 {
			break;
		} else if end >= max_window {
			// A full window holds no separator: its unfinished line passes
			// the limit.
			return Err(too_long());
		} else {
			// Prepend the input before the window, at least as much as the
			// unfinished line holds, so a long line costs linear time, but
			// no more than keeps the window within `max_window`.
			let read = BLOCK.max(end).min(max_window - end).min(start);
			if window.len() < read + end {
				// Exactly: amortized growth would double the window past it.
				window.reserve_exact(read + end - window.len());
				window.resize(read + end, 0);
			}
			held::keep_within(
				window.capacity() <= max_window,
				format_args!("tac holds its window within the limit"),
			);
			window.copy_within(..end, read);
			read_before(start, &mut window[..read])?;
			start -= read;
			end += read;
			limit += read;
		}
	}
	// The input's first line: no separator before it ends it.
	if end > max_held {
		return Err(too_long());
	}
	out.write_all(&window[..end]).map_err(TacError::Write)?;
	out.flush().map_err(TacError::Write)
}

/// Makes the GNU basic regular-expression flavor compatible with `regex`.
///
/// This toggles escaping of `()`, `|`, and `{}`, escapes misplaced anchors,
/// leaves only ASCII bytes inside bracket expressions, and byte-escapes
/// non-ASCII outside bracket expressions.
fn translate_regex_flavor(bytes: &[u8]) -> String {
	let mut result = Vec::new();
	let mut i = 0;
	let mut inside_brackets = false;
	let mut prev_was_backslash = false;
	let mut last_byte: Option<u8> = None;

	while let Some(byte) = bytes.get(i) {
		let is_escaped = prev_was_backslash;
		prev_was_backslash = false;

		match byte {
			_ if inside_brackets && !byte.is_ascii() => {
				i += 1;
				continue;
			},
			b'\\' if !inside_brackets && !is_escaped => {
				if let Some(next) = bytes.get(i + 1)
					&& matches!(next, b'(' | b')' | b'|' | b'{' | b'}')
				{
					result.push(*next);
					last_byte = Some(*next);
					i += 2;
					continue;
				}

				result.push(b'\\');
				last_byte = Some(b'\\');
				prev_was_backslash = true;
			},
			b'[' => {
				inside_brackets = true;
				result.push(*byte);
				last_byte = Some(*byte);
			},
			b']' => {
				inside_brackets = false;
				result.push(*byte);
				last_byte = Some(*byte);
			},
			b'(' | b')' | b'|' | b'{' | b'}' if !inside_brackets && !is_escaped => {
				result.push(b'\\');
				result.push(*byte);
				last_byte = Some(*byte);
			},
			b'^' if !inside_brackets && !is_escaped => {
				let is_anchor_position = result.is_empty() || matches!(last_byte, Some(b'(' | b'|'));
				if !is_anchor_position {
					result.push(b'\\');
				}
				result.push(*byte);
				last_byte = Some(*byte);
			},
			b'$' if !inside_brackets && !is_escaped => {
				let next_is_anchor_position = match bytes.get(i + 1) {
					None => true,
					Some(b')' | b'|') => true,
					Some(b'\\') => matches!(bytes.get(i + 2), Some(b')' | b'|')),
					_ => false,
				};
				if !next_is_anchor_position {
					result.push(b'\\');
				}
				result.push(*byte);
				last_byte = Some(*byte);
			},
			_ if !byte.is_ascii() => {
				let _ = write!(result, r"(?-u:\x{byte:02x})");
				last_byte = None;
			},
			_ => {
				result.push(*byte);
				last_byte = Some(*byte);
			},
		}

		i += 1;
	}

	String::from_utf8(result).expect("produces ASCII bytes")
}

fn tac(
	filenames: &[OsString],
	before: bool,
	regex: bool,
	separator: &OsStr,
	host: &mut Host,
) -> Result<(), TacError> {
	let maybe_pattern = if regex {
		Some(
			regex::bytes::RegexBuilder::new(&translate_regex_flavor(separator.as_encoded_bytes()))
				.multi_line(true)
				.build()
				.map_err(TacError::InvalidRegex)?,
		)
	} else {
		None
	};

	let limit = host.input_limit();
	for filename in filenames {
		if host.is_cancelled() {
			break;
		}
		// Never map the input: a concurrent truncation would SIGBUS the whole
		// host process through the mapping (and on Windows the mapping makes the
		// writer's SetEndOfFile fail).
		let mut data = Vec::new();
		if filename == "-" {
			if let Err(error) = held::read_to_end(&mut host.stdin, &mut data, limit) {
				show(host, &TacError::read(OsString::from("stdin"), error));
				continue;
			}
		} else {
			let path = host.resolve(filename);
			let mut file = match host.fs().open(path) {
				Ok(file) => file,
				Err(error) => {
					show(host, &TacError::Open(filename.clone(), error));
					continue;
				},
			};
			// A regular host file larger than a block is read backwards instead
			// of whole. Smaller files include pseudo-files (procfs, sysfs) whose
			// reported size is not their content's.
			if maybe_pattern.is_none()
				&& let Some(mut native) = file.native()
				&& let Some(len) = native
					.metadata()
					.ok()
					.filter(std::fs::Metadata::is_file)
					.and_then(|metadata| usize::try_from(metadata.len()).ok())
					.filter(|len| *len > BLOCK)
			{
				let result = reverse_lines(
					Vec::new(),
					len,
					before,
					separator.as_encoded_bytes(),
					host,
					filename,
					|offset, buffer| {
						native
							.seek(SeekFrom::Start((offset - buffer.len()) as u64))
							.and_then(|_| native.read_exact(buffer))
							.map_err(|error| TacError::Read(filename.clone(), error))
					},
				);
				match result {
					Err(error @ (TacError::Read(..) | TacError::TooLong(..))) => show(host, &error),
					result => result?,
				}
				continue;
			}
			if let Err(error) = held::read_to_end(&mut file, &mut data, limit) {
				show(host, &TacError::read(filename.clone(), error));
				continue;
			}
		}

		match &maybe_pattern {
			Some(pattern) => buffer_tac_regex(&data, pattern, before, host).map_err(TacError::Write)?,
			// The whole input is in the window, so nothing is read before it.
			None => {
				reverse_lines(data, 0, before, separator.as_encoded_bytes(), host, filename, |_, _| {
					Ok(())
				})?
			},
		}
	}
	Ok(())
}

#[cfg(test)]
mod regex_flavor_tests {
	use super::translate_regex_flavor;

	#[test]
	fn grouping_and_alternation() {
		assert_eq!(translate_regex_flavor(br"\(abc\)"), r"(abc)");
		assert_eq!(translate_regex_flavor(br"(abc)"), r"\(abc\)");
		assert_eq!(translate_regex_flavor(br"a\|b"), r"a|b");
		assert_eq!(translate_regex_flavor(br"a|b"), r"a\|b");
	}

	#[test]
	fn anchors_context() {
		assert_eq!(translate_regex_flavor(br"^abc$"), r"^abc$");
		assert_eq!(translate_regex_flavor(br"a^b"), r"a\^b");
		assert_eq!(translate_regex_flavor(br"a$b"), r"a\$b");
		assert_eq!(translate_regex_flavor(br"\(^abc\)"), r"(^abc)");
		assert_eq!(translate_regex_flavor(br"\(abc$\)"), r"(abc$)");
		assert_eq!(translate_regex_flavor(br"^a\|^b"), r"^a|^b");
		assert_eq!(translate_regex_flavor(br"a$\|b$"), r"a$|b$");
	}

	#[test]
	fn character_classes() {
		assert_eq!(translate_regex_flavor(br"[a-z]"), r"[a-z]");
		assert_eq!(translate_regex_flavor(br"[.]"), r"[.]");
		assert_eq!(translate_regex_flavor(br"[]abc]"), r"[]abc]");
		assert_eq!(translate_regex_flavor(br"[^]abc]"), r"[^]abc]");
	}
}

#[cfg(test)]
mod tests {
	use std::{ffi::OsString, fs, path::PathBuf};

	use super::{BLOCK, Tac, run_argv};
	use crate::host::{Host, run_util, run_util_limited};

	fn run(cwd: PathBuf, stdin: &str, args: &[&str]) -> (i32, String, String) {
		let (code, capture) = run_util::<Tac>(args, stdin, cwd);
		(code, capture.out(), capture.err())
	}

	/// [`run`] with the input limit `limit`.
	fn run_limited(cwd: PathBuf, stdin: &str, args: &[&str], limit: usize) -> (i32, String, String) {
		let (code, capture) = run_util_limited::<Tac>(args, stdin, cwd, limit);
		(code, capture.out(), capture.err())
	}

	fn canonical_tempdir() -> (tempfile::TempDir, PathBuf) {
		let dir = tempfile::tempdir().unwrap();
		let canonical = fs::canonicalize(dir.path()).unwrap();
		(dir, canonical)
	}

	#[test]
	fn resolves_relative_operand_against_host_cwd() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("input.txt"), b"a\nb\nc\n").unwrap();
		assert_eq!(run(root, "", &["input.txt"]), (0, "c\nb\na\n".into(), String::new()));
	}

	#[test]
	fn no_operand_reads_host_stdin() {
		assert_eq!(
			run(PathBuf::from("."), "one\ntwo\nthree\n", &[]),
			(0, "three\ntwo\none\n".into(), String::new())
		);
	}

	#[test]
	fn dash_operand_reads_host_stdin() {
		assert_eq!(
			run(PathBuf::from("."), "x\ny\n", &["-"]),
			(0, "y\nx\n".into(), String::new())
		);
	}

	#[test]
	fn custom_separator_reverses_fields() {
		assert_eq!(
			run(PathBuf::from("."), "a,b,c,", &["-s", ","]),
			(0, "c,b,a,".into(), String::new())
		);
	}

	#[test]
	fn before_flag_attaches_separator_before_each_line() {
		assert_eq!(
			run(PathBuf::from("."), "/abc/def", &["-b", "-s", "/"]),
			(0, "/def/abc".into(), String::new())
		);
	}

	#[test]
	fn regex_separator_splits_on_character_class() {
		assert_eq!(
			run(PathBuf::from("."), "a,b;c", &["-r", "-s", "[,;]"]),
			(0, "cb;a,".into(), String::new())
		);
	}

	#[test]
	fn invalid_regex_is_fatal_error() {
		let (code, stdout, stderr) = run(PathBuf::from("."), "abc", &["-r", "-s", "["]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert!(stderr.starts_with("tac: invalid regular expression:"), "stderr: {stderr}");
	}

	#[test]
	fn missing_file_continues_with_next_operand_and_exits_nonzero() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("good.txt"), b"1\n2\n").unwrap();
		let (code, stdout, stderr) = run(root, "", &["nope.txt", "good.txt"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "2\n1\n");
		assert!(stderr.contains("tac: failed to open 'nope.txt' for reading:"), "stderr: {stderr}");
	}

	#[test]
	fn help_renders_to_stdout() {
		let (code, stdout, stderr) = run(PathBuf::from("."), "", &["--help"]);
		assert_eq!(code, 0);
		assert!(stdout.contains("Usage:"));
		assert!(stdout.contains("last line first"));
		assert_eq!(stderr, "");
	}

	#[test]
	fn delegated_errors_keep_tac_prefix() {
		let (mut host, capture) = Host::for_test("tail", Vec::new(), "/");
		let code = run_argv(
			vec![OsString::from("tac"), OsString::from("--"), OsString::from("missing")],
			&mut host,
		);
		assert_eq!(code, 1);
		assert!(capture.err().starts_with("tac: failed to open 'missing' for reading:"));
	}

	/// Contract: a file larger than a block, read backwards block by block,
	/// reverses exactly like the same bytes read whole from stdin, including
	/// multi-byte and overlapping separators across block boundaries and a line
	/// longer than a block.
	#[test]
	fn backward_block_reads_match_whole_input() {
		let (_dir, root) = canonical_tempdir();
		let mut state = 0x2545_f491_4f6c_dd1d_u64;
		let mut noise = |len: usize| -> Vec<u8> {
			(0..len)
				.map(|_| {
					state ^= state << 13;
					state ^= state >> 7;
					state ^= state << 17;
					b"ab\n,"[(state % 4) as usize]
				})
				.collect()
		};
		let data = [noise(BLOCK + 5), vec![b'x'; 2 * BLOCK], noise(2 * BLOCK + 17)].concat();
		fs::write(root.join("input"), &data).unwrap();
		let stdin = String::from_utf8(data).unwrap();
		for args in [&[][..], &["-b"], &["-s", "ab"], &["-b", "-s", "aa"], &["-s", "x\n"]] {
			let from_file = run(root.clone(), "", &[args, &["input"][..]].concat());
			let from_stdin = run(root.clone(), &stdin, args);
			assert_eq!(from_file.0, 0, "{args:?}");
			assert!(from_file == from_stdin, "{args:?}: file and stdin output differ");
		}
	}

	/// Contract: a whole input past the limit is not reversed: the named
	/// error, status 1, and the next operand still runs; one within it is.
	/// Status 1 is GNU tac's for a failed read: GNU coreutils 9.5
	/// src/tac.c:236-239 `error (0, errno, _("%s: read error"), ...)` /
	/// `return false`, :573 `ok &= tac_file (file[i])`, :585
	/// `main_exit (ok ? EXIT_SUCCESS : EXIT_FAILURE)`.
	#[test]
	fn whole_input_past_the_limit_fails_with_the_named_error() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("small"), b"a\nb\n").unwrap();
		let (code, stdout, stderr) = run_limited(root.clone(), "0123456789\n", &["-", "small"], 8);
		assert_eq!(code, 1);
		assert_eq!(stdout, "b\na\n");
		assert_eq!(stderr, "tac: stdin: input exceeds 8 bytes, the most a read keeps\n");
		assert_eq!(run_limited(root, "abc\ndef\n", &[], 8), (0, "def\nabc\n".into(), String::new()));
	}

	/// Contract: a file read backwards holds only its unfinished line, and a
	/// line past the limit fails with the named error; short lines pass.
	#[test]
	fn backward_line_past_the_limit_fails_with_the_named_error() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("long"), vec![b'x'; 3 * BLOCK]).unwrap();
		let (code, stdout, stderr) = run_limited(root.clone(), "", &["long"], BLOCK);
		assert_eq!((code, stdout.as_str()), (1, ""));
		assert_eq!(
			stderr,
			format!("tac: long: input exceeds {BLOCK} bytes, the most a read keeps\n")
		);
		let lines: Vec<u8> = (0..3 * BLOCK)
			.map(|i| if i % 100 == 99 { b'\n' } else { b'y' })
			.collect();
		fs::write(root.join("lines"), &lines).unwrap();
		let (code, stdout, stderr) = run_limited(root, "", &["lines"], BLOCK);
		assert_eq!((code, stderr.as_str()), (0, ""));
		assert_eq!(stdout.len(), lines.len());
	}

	/// The named error of `tac` for `name` past `limit` bytes.
	fn refused(name: &str, limit: usize) -> String {
		format!("tac: {name}: input exceeds {limit} bytes, the most a read keeps\n")
	}

	/// Contract: a file read backwards to its start writes its first line
	/// only within the limit: a separator-free file one byte past it fails
	/// with the named error and writes nothing; one exactly at it is written.
	/// Failure mode: the read reached offset 0 and wrote the whole file with
	/// status 0.
	#[test]
	fn backward_first_line_past_the_limit_fails_with_the_named_error() {
		let (_dir, root) = canonical_tempdir();
		let data = vec![b'x'; BLOCK + 1];
		fs::write(root.join("long"), &data).unwrap();
		assert_eq!(
			run_limited(root.clone(), "", &["long"], BLOCK),
			(1, String::new(), refused("long", BLOCK))
		);
		let (code, stdout, stderr) = run_limited(root, "", &["long"], BLOCK + 1);
		assert_eq!((code, stderr.as_str()), (0, ""));
		assert!(stdout.as_bytes() == data, "the line of exactly the limit is written whole");
	}

	/// Contract: with `-b` a line starts at its separator; a line found there
	/// past the limit fails with the named error, one at the limit is written.
	#[test]
	fn backward_line_from_its_separator_past_the_limit_fails() {
		let (_dir, root) = canonical_tempdir();
		let data = [b"/".as_slice(), &vec![b'x'; BLOCK]].concat();
		fs::write(root.join("long"), &data).unwrap();
		let args = ["-b", "-s", "/", "long"];
		assert_eq!(
			run_limited(root.clone(), "", &args, BLOCK),
			(1, String::new(), refused("long", BLOCK))
		);
		let (code, stdout, stderr) = run_limited(root, "", &args, BLOCK + 1);
		assert_eq!((code, stderr.as_str()), (0, ""));
		assert!(stdout.as_bytes() == data, "the line of exactly the limit is written whole");
	}

	/// Contract: the window keeps room for a separator longer than a byte
	/// before a line of exactly the limit: that line is written, one a byte
	/// longer fails with the named error.
	#[test]
	fn backward_line_of_the_limit_after_a_long_separator_is_written() {
		let (_dir, root) = canonical_tempdir();
		let line = |len: usize| [vec![b'x'; len], b"ab".to_vec()].concat();
		fs::write(root.join("exact"), [b"ab".to_vec(), line(BLOCK - 1)].concat()).unwrap();
		let (code, stdout, stderr) = run_limited(root.clone(), "", &["-s", "ab", "exact"], BLOCK + 1);
		assert_eq!((code, stderr.as_str()), (0, ""));
		assert!(stdout.as_bytes() == [line(BLOCK - 1), b"ab".to_vec()].concat());
		fs::write(root.join("over"), [b"ab".to_vec(), line(BLOCK)].concat()).unwrap();
		assert_eq!(
			run_limited(root, "", &["-s", "ab", "over"], BLOCK + 1),
			(1, String::new(), refused("over", BLOCK + 1))
		);
	}

	/// Contract: the window of a file read backwards stays within the limit
	/// and one separator: under a limit smaller than a block it reads less
	/// than a block, and it grows to the limit exactly, not doubling past it.
	/// `reverse_lines` checks the bound (`held::keep_within`), and the test
	/// host fails a run that broke it.
	#[test]
	fn backward_window_stays_within_the_limit() {
		let (_dir, root) = canonical_tempdir();
		let lines = "y\n".repeat(BLOCK);
		fs::write(root.join("lines"), &lines).unwrap();
		assert_eq!(run_limited(root.clone(), "", &["lines"], 100), (0, lines, String::new()));
		let (head, tail) = ("y\n".repeat(BLOCK / 2), "x".repeat(BLOCK + BLOCK / 4));
		fs::write(root.join("tail"), head.clone() + &tail).unwrap();
		let (code, stdout, stderr) = run_limited(root, "", &["tail"], BLOCK + BLOCK / 2);
		assert_eq!((code, stderr.as_str()), (0, ""));
		assert!(stdout == tail + &head, "the long last line comes first, then the short ones");
	}
}
