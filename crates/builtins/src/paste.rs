//! `paste` builtin: merge corresponding or successive lines of files.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	cell::RefCell,
	ffi::OsString,
	io::{self, BufRead, BufReader, Read, Write},
	iter::Cycle,
	rc::Rc,
	slice::Iter,
};

use clap::{Arg, ArgAction, ArgMatches, Command};
use omp_vfs::File;
use uucore::{display::Quotable, i18n::charmap::mb_char_len};

use crate::host::{Host, Stdin, Utility, format_usage, matches_parser, os_bytes, strip_errno};

mod options {
	pub const DELIMITER: &str = "delimiters";
	pub const SERIAL: &str = "serial";
	pub const FILE: &str = "file";
	pub const ZERO_TERMINATED: &str = "zero-terminated";
}

/// Parsed `paste` invocation.
pub(crate) struct Paste {
	matches: ArgMatches,
}

matches_parser!(Paste, app);

impl Utility for Paste {
	const NAME: &'static str = "paste";

	fn run(self, host: &mut Host) -> i32 {
		let serial = self.matches.get_flag(options::SERIAL);
		let delimiters = self
			.matches
			.get_one::<OsString>(options::DELIMITER)
			.expect("delimiter has a default")
			.clone();
		let files = self
			.matches
			.get_many::<OsString>(options::FILE)
			.expect("file has a default")
			.cloned()
			.collect();
		let line_ending = if self.matches.get_flag(options::ZERO_TERMINATED) {
			b'\0'
		} else {
			b'\n'
		};

		match paste(host, files, serial, &delimiters, line_ending) {
			Ok(()) => host.exit_code(),
			Err(err) => {
				host.error(err, 1);
				1
			},
		}
	}
}

/// The `paste` argument model.
fn app() -> Command {
	Command::new(Paste::NAME)
		.version("0.8.0")
		.about("Merge lines of files")
		.override_usage(format_usage("paste [OPTION]... [FILE]..."))
		.infer_long_args(true)
		.arg(
			Arg::new(options::SERIAL)
				.long(options::SERIAL)
				.short('s')
				.help("paste one file at a time instead of in parallel")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::DELIMITER)
				.long(options::DELIMITER)
				.short('d')
				.help("reuse characters from LIST instead of TABs")
				.value_name("LIST")
				.default_value("\t")
				.hide_default_value(true)
				.value_parser(clap::value_parser!(OsString)),
		)
		.arg(
			Arg::new(options::FILE)
				.value_name("FILE")
				.action(ArgAction::Append)
				.default_value("-")
				.value_hint(clap::ValueHint::FilePath)
				.value_parser(clap::value_parser!(OsString)),
		)
		.arg(
			Arg::new(options::ZERO_TERMINATED)
				.long(options::ZERO_TERMINATED)
				.short('z')
				.help("line delimiter is NUL, not newline")
				.action(ArgAction::SetTrue),
		)
}

fn paste(
	host: &mut Host,
	filenames: Vec<OsString>,
	serial: bool,
	delimiters: &OsString,
	line_ending: u8,
) -> Result<(), String> {
	let delimiters = parse_delimiters(delimiters)?;
	let mut prepared = Vec::with_capacity(filenames.len());
	let names: Vec<OsString> = filenames.clone();
	for filename in filenames {
		if filename == "-" {
			prepared.push(PreparedSource::StandardInput);
		} else {
			let file = host.fs().open(host.resolve(&filename)).map_err(|err| {
				format!("{}: {}", filename.display(), strip_errno(&err))
			})?;
			prepared.push(PreparedSource::File(BufReader::new(file)));
		}
	}

	// Writer first: `stdout_writer` method-borrows `host`, which must not
	// overlap the `&mut host.stdin` held by the readers.
	let mut stdout = host.stdout_writer();
	let limit = host.input_limit();
	let stdin = Rc::new(RefCell::new(BufReader::new(&mut host.stdin)));
	let mut sources = prepared
		.into_iter()
		.map(|source| match source {
			PreparedSource::File(reader) => InputSource::File(reader),
			PreparedSource::StandardInput => InputSource::StandardInput(Rc::clone(&stdin)),
		})
		.collect::<Vec<_>>();

	let source_count = sources.len();
	if !serial && source_count == 1 {
		return write_single_input_source(&mut stdout, sources.pop().unwrap(), line_ending)
			.and_then(|()| stdout.flush())
			.map_err(|err| strip_errno(&err));
	}

	let mut delimiter_state = DelimiterState::new(&delimiters);
	let mut output = Vec::new();
	if serial {
		for (source, name) in sources.iter_mut().zip(&names) {
			output.clear();
			loop {
				if source
					.read_until(line_ending, &mut output, limit)
					.map_err(|err| read_failed(name, &err))?
					== 0
				{
					break;
				}
				remove_trailing_line_ending(line_ending, &mut output);
				append(&mut output, delimiter_state.next_delimiter(), limit, name)?;
			}
			delimiter_state.remove_trailing_delimiter(&mut output);
			append(&mut output, &[line_ending], limit, name)?;
			stdout.write_all(&output).map_err(|err| strip_errno(&err))?;
		}
	} else {
		let mut eof = vec![false; source_count];
		loop {
			// Paste ends when every input has ended. A look at each input
			// takes no byte, so this is known before a delimiter is added:
			// the delimiters of a line that is never written do not count
			// against the limit. The look stops at the first input that has
			// not ended, whose line comes next: the inputs after it are read
			// in order below, so a line of that input past the limit is
			// refused before paste waits on a later input (a FIFO whose
			// writer sends nothing).
			for (i, source) in sources.iter_mut().enumerate() {
				if !eof[i] {
					eof[i] = source
						.at_end()
						.map_err(|err| read_failed(&names[i], &err))?;
					if !eof[i] {
						break;
					}
				}
			}
			if eof.iter().all(|&ended| ended) {
				break;
			}
			output.clear();
			let mut eof_count = 0;
			// The input whose line the output line took last: a refusal of
			// what paste adds names it.
			let mut last = None;
			for (i, source) in sources.iter_mut().enumerate() {
				if eof[i] {
					eof_count += 1;
				} else if source
					.read_until(line_ending, &mut output, limit)
					.map_err(|err| read_failed(&names[i], &err))?
					== 0
				{
					eof[i] = true;
					eof_count += 1;
				} else {
					remove_trailing_line_ending(line_ending, &mut output);
					last = Some(i);
				}
				append(
					&mut output,
					delimiter_state.next_delimiter(),
					limit,
					&names[last.unwrap_or(i)],
				)?;
			}
			if eof_count == source_count {
				break;
			}
			delimiter_state.remove_trailing_delimiter(&mut output);
			append(&mut output, &[line_ending], limit, &names[last.unwrap_or_default()])?;
			stdout.write_all(&output).map_err(|err| strip_errno(&err))?;
			delimiter_state.reset_to_first_delimiter();
		}
	}
	stdout.flush().map_err(|err| strip_errno(&err))
}

/// A read of input `name` failed: `NAME: ERROR`, GNU's report.
fn read_failed(name: &OsString, err: &io::Error) -> String {
	format!("{}: {}", name.display(), strip_errno(err))
}

/// Appends `bytes` that paste adds to the line it builds in `output` (a
/// delimiter, the line ending). They are held with its input, so past
/// `limit` together they fail as a read of `name` past it does, and `output`
/// grows no further than the limit leaves (checked, `held::keep_within`).
fn append(output: &mut Vec<u8>, bytes: &[u8], limit: usize, name: &OsString) -> Result<(), String> {
	crate::held::keep_within(
		output.capacity() <= limit.saturating_add(1),
		format_args!("paste holds its line within the limit"),
	);
	crate::held::check_limit(output.len() + bytes.len(), limit)
		.map_err(|err| read_failed(name, &io::Error::from(err)))?;
	crate::held::reserve(output, bytes.len(), limit);
	output.extend_from_slice(bytes);
	Ok(())
}

fn write_single_input_source(
	writer: &mut impl Write,
	mut source: InputSource<'_>,
	line_ending: u8,
) -> io::Result<()> {
	let mut buffer = [0_u8; 8192];
	let mut has_data = false;
	let mut last_byte = line_ending;
	loop {
		let count = source.read(&mut buffer)?;
		if count == 0 {
			break;
		}
		has_data = true;
		last_byte = buffer[count - 1];
		writer.write_all(&buffer[..count])?;
	}
	if has_data && last_byte != line_ending {
		writer.write_all(&[line_ending])?;
	}
	Ok(())
}

fn parse_delimiters(delimiters: &OsString) -> Result<Box<[Box<[u8]>]>, String> {
	let bytes = os_bytes(delimiters).ok_or_else(|| {
		format!(
			"invalid UTF-8 input {} encountered when converting to bytes on a platform that doesn't expose byte arguments",
			delimiters.quote()
		)
	})?;
	let mut result = Vec::<Box<[u8]>>::with_capacity(bytes.len());
	let mut i = 0;
	while i < bytes.len() {
		if bytes[i] == b'\\' {
			i += 1;
			if i >= bytes.len() {
				return Err(format!(
					"delimiter list ends with an unescaped backslash: {}",
					delimiters.display()
				));
			}
			match bytes[i] {
				b'0' => result.push(Box::new([])),
				b'\\' => result.push(Box::new(*b"\\")),
				b'n' => result.push(Box::new(*b"\n")),
				b't' => result.push(Box::new(*b"\t")),
				b'b' => result.push(Box::new(*b"\x08")),
				b'f' => result.push(Box::new(*b"\x0c")),
				b'r' => result.push(Box::new(*b"\r")),
				b'v' => result.push(Box::new(*b"\x0b")),
				_ => {
					let len = mb_char_len(&bytes[i..]).min(bytes.len() - i);
					result.push(Box::from(&bytes[i..i + len]));
					i += len;
					continue;
				},
			}
			i += 1;
		} else {
			let len = mb_char_len(&bytes[i..]).min(bytes.len() - i);
			result.push(Box::from(&bytes[i..i + len]));
			i += len;
		}
	}
	Ok(result.into_boxed_slice())
}

fn remove_trailing_line_ending(line_ending: u8, output: &mut Vec<u8>) {
	output.pop_if(|byte| *byte == line_ending);
}

enum DelimiterState<'a> {
	NoDelimiters,
	OneDelimiter(&'a [u8]),
	MultipleDelimiters {
		current:    &'a [u8],
		delimiters: &'a [Box<[u8]>],
		iterator:   Cycle<Iter<'a, Box<[u8]>>>,
	},
}

impl<'a> DelimiterState<'a> {
	fn new(delimiters: &'a [Box<[u8]>]) -> Self {
		match delimiters {
			[] => Self::NoDelimiters,
			[only] if only.is_empty() => Self::NoDelimiters,
			[only] => Self::OneDelimiter(only),
			[first, ..] => Self::MultipleDelimiters {
				current: first,
				delimiters,
				iterator: delimiters.iter().cycle(),
			},
		}
	}

	fn reset_to_first_delimiter(&mut self) {
		if let Self::MultipleDelimiters { delimiters, iterator, .. } = self {
			*iterator = delimiters.iter().cycle();
		}
	}

	fn remove_trailing_delimiter(&self, output: &mut Vec<u8>) {
		let len = match self {
			Self::NoDelimiters => return,
			Self::OneDelimiter(d) => d.len(),
			Self::MultipleDelimiters { current, .. } => current.len(),
		};
		if len > 0 {
			output.truncate(output.len().saturating_sub(len));
		}
	}

	/// The delimiter that follows the next line: none, the one, or the next
	/// of the list.
	fn next_delimiter(&mut self) -> &'a [u8] {
		match self {
			Self::NoDelimiters => &[],
			Self::OneDelimiter(d) => *d,
			Self::MultipleDelimiters { current, iterator, .. } => {
				let d = iterator.next().unwrap();
				*current = d;
				d
			},
		}
	}
}

enum PreparedSource {
	File(BufReader<File>),
	StandardInput,
}

enum InputSource<'a> {
	File(BufReader<File>),
	StandardInput(Rc<RefCell<BufReader<&'a mut Stdin>>>),
}

impl Read for InputSource<'_> {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		match self {
			Self::File(reader) => reader.read(buf),
			Self::StandardInput(stdin) => stdin.borrow_mut().read(buf),
		}
	}
}

impl InputSource<'_> {
	/// Appends the next line (through `byte`) to `buf`. `buf` is all the
	/// input paste holds at one time (one output line: the current line of
	/// every input and the delimiters between them, or a whole input with
	/// `-s`), so they count together against `limit`: past it the read fails.
	fn read_until(&mut self, byte: u8, buf: &mut Vec<u8>, limit: usize) -> io::Result<usize> {
		match self {
			Self::File(reader) => crate::held::read_until(reader, byte, buf, limit),
			Self::StandardInput(stdin) => {
				crate::held::read_until(&mut *stdin.borrow_mut(), byte, buf, limit)
			},
		}
	}

	/// Whether the input has ended. It looks at the bytes buffered (it reads
	/// when none are) and takes none of them, so the next read gets them.
	fn at_end(&mut self) -> io::Result<bool> {
		loop {
			let looked = match self {
				Self::File(reader) => reader.fill_buf().map(<[u8]>::is_empty),
				Self::StandardInput(stdin) => stdin.borrow_mut().fill_buf().map(<[u8]>::is_empty),
			};
			match looked {
				Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
				looked => return looked,
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use std::{fs, path::Path};

	use super::Paste;
	use crate::host::{run_util, run_util_limited};

	fn paste(argv: &[&str], stdin: &str, cwd: &Path) -> (i32, Vec<u8>, String) {
		let (code, capture) = run_util::<Paste>(argv, stdin, cwd);
		(code, capture.stdout(), capture.err())
	}

	/// Contract: paste holds the current line of every input at one time, and
	/// they count together against one limit: lines each within the limit
	/// that together pass it fail with the named error and status 1; so does a
	/// whole input past it with `-s`. The status is GNU paste's for a failed
	/// read: GNU coreutils 9.5 src/paste.c:264-267 (parallel) and :407-410
	/// (`-s`) `error (0, err, "%s", quotef (...))` / `ok = false`, and :516
	/// `return ok ? EXIT_SUCCESS : EXIT_FAILURE`.
	#[test]
	fn lines_held_together_past_the_limit_fail_with_the_named_error() {
		let paste = |argv: &[&str], cwd: &Path| {
			let (code, capture) = run_util_limited::<Paste>(argv, "", cwd, 10);
			(code, capture.stdout(), capture.err())
		};
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "aaaaaa\n").unwrap();
		fs::write(dir.path().join("b"), "bbbbbb\n").unwrap();
		fs::write(dir.path().join("c"), "c\n".repeat(6)).unwrap();
		let (code, out, err) = paste(&["a", "b"], dir.path());
		assert_eq!(
			(code, out.as_slice(), err.as_str()),
			(1, b"".as_slice(), "paste: b: input exceeds 10 bytes, the most a read keeps\n")
		);
		let (code, _, err) = paste(&["-s", "c"], dir.path());
		assert_eq!(
			(code, err.as_str()),
			(1, "paste: c: input exceeds 10 bytes, the most a read keeps\n")
		);
		assert_eq!(
			paste(&["a", "c"], dir.path()),
			(0, b"aaaaaa\tc\n\tc\n\tc\n\tc\n\tc\n\tc\n".to_vec(), String::new())
		);
	}

	/// Runs paste in `dir` with the input limit `limit`.
	fn paste_limited(argv: &[&str], dir: &Path, limit: usize) -> (i32, Vec<u8>, String) {
		let (code, capture) = run_util_limited::<Paste>(argv, "", dir, limit);
		(code, capture.stdout(), capture.err())
	}

	/// Contract: the line ending paste adds to its line is held with the
	/// input: a last line of exactly the limit without its ending fails with
	/// the named error and writes nothing, with `-s` and in parallel; one a
	/// byte shorter is written. Failure mode: paste added the ending past the
	/// limit and wrote the limit and one byte more with status 0 (at the
	/// default limit, its 256 MiB buffer grew to 512 MiB).
	#[test]
	fn the_ending_paste_adds_counts_against_the_limit() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("f"), "x".repeat(64)).unwrap();
		fs::write(dir.path().join("g"), "x".repeat(63)).unwrap();
		fs::write(dir.path().join("e"), "").unwrap();
		let refused = "paste: f: input exceeds 64 bytes, the most a read keeps\n";
		for argv in [&["-s", "-d", "\\0", "f"][..], &["-d", "\\0", "f", "e"]] {
			assert_eq!(
				paste_limited(argv, dir.path(), 64),
				(1, Vec::new(), refused.to_owned()),
				"{argv:?}"
			);
		}
		let fits = format!("{}\n", "x".repeat(63)).into_bytes();
		for argv in [&["-s", "-d", "\\0", "g"][..], &["-d", "\\0", "g", "e"]] {
			assert_eq!(
				paste_limited(argv, dir.path(), 64),
				(0, fits.clone(), String::new()),
				"{argv:?}"
			);
		}
	}

	/// Contract: a delimiter paste adds is held with the input too: past the
	/// limit the line fails with the named error, naming the input whose line
	/// the output line took last, and the buffer never grows past the limit
	/// (`append` checks it, `held::keep_within`). Failure mode: paste added
	/// delimiters unchecked, doubled its buffer, and wrote the limit and one
	/// byte more with status 0.
	#[test]
	fn delimiters_count_against_the_limit() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "aaaaaaaaa\n").unwrap();
		fs::write(dir.path().join("e"), "").unwrap();
		assert_eq!(
			paste_limited(&["a", "e"], dir.path(), 10),
			(1, Vec::new(), "paste: a: input exceeds 10 bytes, the most a read keeps\n".to_owned())
		);
	}

	/// Contract: the delimiter that takes the line past the limit fails where
	/// paste adds it, naming the input whose line it follows: `a`'s only line
	/// fills the limit without an ending, and `b` still has a line. Failure
	/// mode: paste added the delimiter unchecked, and the read of `b`'s line
	/// beside it failed instead, naming `b`.
	#[test]
	fn a_delimiter_past_the_limit_names_the_input_before_it() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "a".repeat(10)).unwrap();
		fs::write(dir.path().join("b"), "b\n").unwrap();
		assert_eq!(
			paste_limited(&["a", "b"], dir.path(), 10),
			(1, Vec::new(), "paste: a: input exceeds 10 bytes, the most a read keeps\n".to_owned())
		);
	}

	/// Contract: paste ends once every input has ended, before it adds a
	/// delimiter for a line it would not write: under a 1-byte limit `paste a
	/// b` of two empty files writes nothing with status 0, and so do `paste a
	/// b c` of three and `paste - -` of an empty standard input. Failure mode:
	/// paste added a delimiter for each input that had ended, the second one
	/// passed the limit, and it failed with the named error.
	#[test]
	fn parallel_paste_of_empty_inputs_adds_no_delimiter() {
		let dir = tempfile::tempdir().unwrap();
		for name in ["a", "b", "c"] {
			fs::write(dir.path().join(name), "").unwrap();
		}
		for argv in [&["a", "b"][..], &["a", "b", "c"], &["-", "-"]] {
			assert_eq!(paste_limited(argv, dir.path(), 1), (0, Vec::new(), String::new()), "{argv:?}");
		}
	}

	/// Contract: parallel paste reads its inputs in order, so a line past the
	/// limit is refused before paste reads a later input: `paste a b` under a
	/// 64-byte limit, `a` a file with a 65-byte line and `b` a FIFO whose
	/// writer sent one line and stays connected, fails at once with the named
	/// error for `a` and status 1, and leaves `b`'s line unread. Failure
	/// mode: paste looked for the end of every input before it read a line,
	/// read `b` before `a`'s line, and with nothing sent waited on `b` for as
	/// long as its writer stayed.
	#[cfg(unix)]
	#[test]
	fn a_line_past_the_limit_is_refused_before_paste_reads_a_later_input() {
		use std::{
			io::{Read, Write},
			os::unix::fs::OpenOptionsExt,
			sync::mpsc,
			time::Duration,
		};

		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), format!("{}\n", "a".repeat(64))).unwrap();
		let fifo = dir.path().join("b");
		nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::from_bits_truncate(0o600)).unwrap();
		// Held for reading and writing, so paste's open of `b` does not wait,
		// and what paste leaves in `b` can be read back here without a wait.
		let mut writer = fs::OpenOptions::new()
			.read(true)
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(&fifo)
			.unwrap();
		writer.write_all(b"b\n").unwrap();
		let cwd = dir.path().to_owned();
		let (done, finished) = mpsc::channel();
		let run = std::thread::spawn(move || {
			done.send(paste_limited(&["a", "b"], &cwd, 64)).unwrap();
		});
		// Only a paste that reads `b` to its end waits here: that read ends
		// once `b` has no writer left.
		let got = finished.recv_timeout(Duration::from_secs(10));
		let mut left = [0; 4];
		let unread = writer.read(&mut left).map(|n| left[..n].to_vec());
		drop(writer);
		run.join().unwrap();
		assert_eq!(unread.ok(), Some(b"b\n".to_vec()), "paste read `b` before it refused `a`'s line");
		let refused = "paste: a: input exceeds 64 bytes, the most a read keeps\n".to_owned();
		assert_eq!(got, Ok((1, Vec::new(), refused)));
	}

	#[test]
	fn merges_files_in_parallel_and_cycles_delimiters() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "a1\na2\n").unwrap();
		fs::write(dir.path().join("b"), "b1\nb2\n").unwrap();
		fs::write(dir.path().join("c"), "c1\nc2\n").unwrap();
		assert_eq!(
			paste(&["-d", ",:", "a", "b", "c"], "", dir.path()),
			(0, b"a1,b1:c1\na2,b2:c2\n".to_vec(), String::new())
		);
	}

	#[test]
	fn serial_mode_pastes_each_file_separately() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "a1\na2\n").unwrap();
		fs::write(dir.path().join("b"), "b1\nb2\n").unwrap();
		assert_eq!(
			paste(&["-s", "-d", ",", "a", "b"], "", dir.path()),
			(0, b"a1,a2\nb1,b2\n".to_vec(), String::new())
		);
	}

	#[test]
	fn repeated_stdin_operands_consume_successive_lines() {
		assert_eq!(
			paste(&["-", "-"], "first\nsecond\n", Path::new("/")),
			(0, b"first\tsecond\n".to_vec(), String::new())
		);
	}

	#[test]
	fn zero_terminated_mode_uses_nul_for_input_and_output() {
		assert_eq!(
			paste(&["-z", "-d", ","], "a\0b", Path::new("/")),
			(0, b"a\0b\0".to_vec(), String::new())
		);
	}

	#[test]
	fn zero_delimiter_escape_joins_without_separator() {
		assert_eq!(
			paste(&["-s", "-d", "\\0"], "a\nb\n", Path::new("/")),
			(0, b"ab\n".to_vec(), String::new())
		);
	}

	#[test]
	fn reports_trailing_backslash_in_delimiter_list() {
		let (code, _, err) = paste(&["-d", "\\"], "", Path::new("/"));
		assert_eq!(code, 1);
		assert_eq!(err, "paste: delimiter list ends with an unescaped backslash: \\\n");
	}

	#[test]
	fn resolves_relative_file_operands_against_shell_cwd() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("input"), "line").unwrap();
		assert_eq!(
			paste(&["input"], "", dir.path()),
			(0, b"line\n".to_vec(), String::new())
		);
	}
}
