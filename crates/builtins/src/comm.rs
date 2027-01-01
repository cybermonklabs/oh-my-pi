//! `comm` builtin: compare two sorted files line by line.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	cmp::Ordering,
	ffi::{OsStr, OsString},
	io::{self, BufRead, BufReader, Read, Write},
	path::Path,
	sync::Arc,
};

use clap::{Arg, ArgAction, ArgMatches, Command};
use icu_collator::CollatorBorrowed;
use omp_vfs::BlockingFs;
use uucore::{display::Quotable, line_ending::LineEnding};

use crate::{
	host::{Host, Utility, format_usage, matches_parser},
	locale::shell_collator,
};

mod options {
	pub const COLUMN_1: &str = "1";
	pub const COLUMN_2: &str = "2";
	pub const COLUMN_3: &str = "3";
	pub const DELIMITER: &str = "output-delimiter";
	pub const FILE_1: &str = "FILE1";
	pub const FILE_2: &str = "FILE2";
	pub const TOTAL: &str = "total";
	pub const ZERO_TERMINATED: &str = "zero-terminated";
	pub const CHECK_ORDER: &str = "check-order";
	pub const NO_CHECK_ORDER: &str = "nocheck-order";
}

#[derive(Clone, Copy)]
enum FileNumber {
	One,
	Two,
}

impl FileNumber {
	fn as_str(self) -> &'static str {
		match self {
			Self::One => "1",
			Self::Two => "2",
		}
	}
}

/// The order `sort` writes lines in for the shell's `LC_COLLATE`: its
/// collation with bytes breaking ties, or bytes alone. Line endings are left
/// out of the comparison, as GNU's are.
struct LineOrder {
	collator: Option<Arc<CollatorBorrowed<'static>>>,
	ending:   u8,
}

impl LineOrder {
	fn cmp(&self, a: &[u8], b: &[u8]) -> Ordering {
		let a = a.strip_suffix(&[self.ending]).unwrap_or(a);
		let b = b.strip_suffix(&[self.ending]).unwrap_or(b);
		match &self.collator {
			Some(collator) => collator.compare_utf8(a, b).then_with(|| a.cmp(b)),
			None => a.cmp(b),
		}
	}
}

struct OrderChecker {
	last_line:   Vec<u8>,
	file_num:    FileNumber,
	check_order: bool,
	has_error:   bool,
}

impl OrderChecker {
	fn new(file_num: FileNumber, check_order: bool) -> Self {
		Self { last_line: Vec::new(), file_num, check_order, has_error: false }
	}

	/// Whether `line` may follow the last line kept ([`OrderChecker::keep`]):
	/// the first line out of order is reported.
	fn verify_order(&mut self, line: &[u8], order: &LineOrder, stderr: &mut impl Write) -> bool {
		if self.last_line.is_empty() {
			return true;
		}
		let ordered = order.cmp(line, &self.last_line).is_ge();
		if !ordered && !self.has_error {
			let _ = writeln!(stderr, "comm: file {} is not in sorted order", self.file_num.as_str());
			self.has_error = true;
		}
		ordered || !self.check_order
	}

	/// Keeps `line`, verified and written, as the last line for the next
	/// check. It takes `line`'s buffer and gives `line` its own, so comm holds
	/// the line once, never a copy beside it.
	fn keep(&mut self, line: &mut Vec<u8>) {
		std::mem::swap(&mut self.last_line, line);
	}
}

struct LineReader<'a> {
	line_ending: u8,
	input:       Box<dyn BufRead + 'a>,
	/// The most bytes comm holds at one time ([`Host::input_limit`]).
	limit:       usize,
}

impl<'a> LineReader<'a> {
	fn new(input: Box<dyn BufRead + 'a>, line_ending: LineEnding, limit: usize) -> Self {
		Self { input, line_ending: line_ending.into(), limit }
	}

	/// Appends the next line to `buf`, ended with the line ending if the input
	/// does not end it. It is input held, beside the `beside` bytes comm holds
	/// with it (the other file's line, the last line of each file kept for
	/// the order check): past the limit together the read fails, and so does
	/// the ending comm adds.
	fn read_line(&mut self, buf: &mut Vec<u8>, beside: usize) -> io::Result<()> {
		crate::held::read_until_beside(&mut *self.input, self.line_ending, buf, beside, self.limit)?;
		if !buf.is_empty() && !buf.ends_with(&[self.line_ending]) {
			crate::held::check_limit(buf.len() + 1 + beside, self.limit)?;
			crate::held::reserve(buf, 1, self.limit - beside);
			buf.push(self.line_ending);
		}
		Ok(())
	}
}

fn files_identical(fs: &BlockingFs, path1: &Path, path2: &Path) -> io::Result<bool> {
	let m1 = fs.metadata(path1)?;
	let m2 = fs.metadata(path2)?;
	if !m1.is_file() || !m2.is_file() || m1.len() != m2.len() {
		return Ok(false);
	}
	let mut a = BufReader::new(fs.open(path1)?);
	let mut b = BufReader::new(fs.open(path2)?);
	let mut ba = [0; 8192];
	let mut bb = [0; 8192];
	loop {
		let na = loop {
			match a.read(&mut ba) {
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
				r => break r?,
			}
		};
		let nb = loop {
			match b.read(&mut bb) {
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
				r => break r?,
			}
		};
		if na != nb || ba[..na] != bb[..nb] {
			return Ok(false);
		}
		if na == 0 {
			return Ok(true);
		}
	}
}

fn write_delimited(writer: &mut impl Write, delim: &[u8], line: &[u8]) -> io::Result<()> {
	writer.write_all(delim)?;
	writer.write_all(line)
}

/// Whether the memory comm holds in `line` and `others`, their capacities, is
/// within `limit` and the one byte past it that a read keeps.
fn holds_within(line: &Vec<u8>, others: &[&mut Vec<u8>; 3], limit: usize) -> bool {
	others
		.iter()
		.fold(line.capacity(), |sum, other| sum + other.capacity())
		<= limit.saturating_add(1)
}

/// Reads the next line of `reader` into the empty `line`; 0 at the end. All
/// comm holds at one time counts against one limit, each buffer by the memory
/// it keeps (its capacity): `line` and the `others` held with it, the other
/// file's line and the last line of each file kept for the order check. When
/// the spare capacity of the others leaves the line too little room, they
/// give it back and the read goes on.
fn read_context(
	reader: &mut LineReader<'_>,
	line: &mut Vec<u8>,
	mut others: [&mut Vec<u8>; 3],
	name: &OsStr,
) -> Result<usize, String> {
	let limit = reader.limit;
	crate::held::keep_within(
		holds_within(line, &others, limit),
		format_args!("comm holds its lines within the limit"),
	);
	let mut read = |others: &[&mut Vec<u8>; 3]| {
		reader.read_line(line, others.iter().map(|other| other.capacity()).sum())
	};
	let mut result = read(&others);
	if result.as_ref().is_err_and(crate::held::is_too_long)
		&& others.iter().any(|other| other.capacity() > other.len())
	{
		for other in &mut others {
			other.shrink_to_fit();
		}
		result = read(&others);
	}
	crate::held::keep_within(
		holds_within(line, &others, limit),
		format_args!("comm holds its lines within the limit"),
	);
	result
		.map(|()| line.len())
		.map_err(|e| format!("{}: {e}", name.maybe_quote()))
}

fn compare(
	a: &mut LineReader<'_>,
	b: &mut LineReader<'_>,
	name1: &OsStr,
	name2: &OsStr,
	delim: &str,
	opts: &ArgMatches,
	order: &LineOrder,
	identical: bool,
	stdout: &mut impl Write,
	stderr: &mut impl Write,
) -> Result<bool, String> {
	let col2 = delim.repeat(usize::from(!opts.get_flag(options::COLUMN_1)));
	let col3 = delim.repeat(
		usize::from(!opts.get_flag(options::COLUMN_1))
			+ usize::from(!opts.get_flag(options::COLUMN_2)),
	);
	let (mut ra, mut rb) = (Vec::new(), Vec::new());
	let explicit = opts.get_flag(options::CHECK_ORDER);
	let should_check = !opts.get_flag(options::NO_CHECK_ORDER) && (explicit || !identical);
	let (mut c1, mut c2) = (
		OrderChecker::new(FileNumber::One, explicit),
		OrderChecker::new(FileNumber::Two, explicit),
	);
	// All comm holds at one time counts against one limit ([`read_context`]).
	let mut na = read_context(a, &mut ra, [&mut rb, &mut c1.last_line, &mut c2.last_line], name1)?;
	let mut nb = read_context(b, &mut rb, [&mut ra, &mut c1.last_line, &mut c2.last_line], name2)?;
	let (mut n1, mut n2, mut n3) = (0usize, 0usize, 0usize);
	let mut delayed_error = false;
	while na != 0 || nb != 0 {
		let ord = match (na, nb) {
			(0, _) => Ordering::Greater,
			(_, 0) => Ordering::Less,
			_ => order.cmp(&ra, &rb),
		};
		match ord {
			Ordering::Less => {
				if should_check && !c1.verify_order(&ra, order, stderr) {
					break;
				}
				if !opts.get_flag(options::COLUMN_1) {
					stdout.write_all(&ra).map_err(|e| format!("write error: {e}"))?;
				}
				if should_check {
					c1.keep(&mut ra);
				}
				ra.clear();
				na = read_context(a, &mut ra, [&mut rb, &mut c1.last_line, &mut c2.last_line], name1)?;
				n1 += 1;
			},
			Ordering::Greater => {
				if should_check && !c2.verify_order(&rb, order, stderr) {
					break;
				}
				if !opts.get_flag(options::COLUMN_2) {
					write_delimited(&mut *stdout, col2.as_bytes(), &rb)
						.map_err(|e| format!("write error: {e}"))?;
				}
				if should_check {
					c2.keep(&mut rb);
				}
				rb.clear();
				nb = read_context(b, &mut rb, [&mut ra, &mut c1.last_line, &mut c2.last_line], name2)?;
				n2 += 1;
			},
			Ordering::Equal => {
				if should_check
					&& (!c1.verify_order(&ra, order, stderr) || !c2.verify_order(&rb, order, stderr))
				{
					break;
				}
				if !opts.get_flag(options::COLUMN_3) {
					write_delimited(&mut *stdout, col3.as_bytes(), &ra)
						.map_err(|e| format!("write error: {e}"))?;
				}
				if should_check {
					c1.keep(&mut ra);
					c2.keep(&mut rb);
				}
				ra.clear();
				rb.clear();
				na = read_context(a, &mut ra, [&mut rb, &mut c1.last_line, &mut c2.last_line], name1)?;
				nb = read_context(b, &mut rb, [&mut ra, &mut c1.last_line, &mut c2.last_line], name2)?;
				n3 += 1;
			},
		}
		if (c1.has_error || c2.has_error) && !explicit {
			delayed_error = true;
		}
	}
	if opts.get_flag(options::TOTAL) {
		let ending = LineEnding::from_zero_flag(opts.get_flag(options::ZERO_TERMINATED));
		write!(stdout, "{n1}{delim}{n2}{delim}{n3}{delim}total{ending}")
			.map_err(|e| format!("write error: {e}"))?;
	}
	stdout.flush().map_err(|e| format!("write error: {e}"))?;
	if should_check && (c1.has_error || c2.has_error) {
		if delayed_error {
			let _ = writeln!(stderr, "comm: input is not in sorted order");
		}
		Ok(false)
	} else {
		Ok(true)
	}
}

fn open_file<'a>(
	fs: &BlockingFs,
	name: &OsStr,
	resolved: &Path,
	stdin: Option<&'a mut dyn Read>,
	ending: LineEnding,
	limit: usize,
) -> io::Result<LineReader<'a>> {
	if name == "-" {
		return Ok(LineReader::new(
			Box::new(BufReader::new(stdin.expect("stdin operand"))),
			ending,
			limit,
		));
	}
	if fs.metadata(resolved)?.is_dir() {
		return Err(io::Error::other("is a directory"));
	}
	Ok(LineReader::new(Box::new(BufReader::new(fs.open(resolved)?)), ending, limit))
}

/// Parsed `comm` invocation.
pub(crate) struct Comm {
	matches: ArgMatches,
}

matches_parser!(Comm, app);

impl Utility for Comm {
	const NAME: &'static str = "comm";

	fn run(self, host: &mut Host) -> i32 {
		let name1 = self.matches.get_one::<OsString>(options::FILE_1).unwrap();
		let name2 = self.matches.get_one::<OsString>(options::FILE_2).unwrap();
		if name1 == "-" && name2 == "-" {
			host.error("standard input is specified twice", 1);
			return 1;
		}
		let path1 = host.resolve(name1);
		let path2 = host.resolve(name2);
		// Cloned so opening files does not hold a `host` borrow alongside the
		// `&mut host.stdin` handed to one of the readers.
		let fs = host.fs().clone();
		let delimiters: Vec<_> = self
			.matches
			.get_many::<String>(options::DELIMITER)
			.unwrap()
			.collect();
		if delimiters[1..].iter().any(|d| *d != delimiters[0]) {
			host.error("multiple conflicting output delimiters specified", 1);
			return 1;
		}
		let delim = if delimiters[0].is_empty() { "\0" } else { delimiters[0] };
		let identical = if name1 == "-" || name2 == "-" {
			false
		} else {
			files_identical(&fs, &path1, &path2).unwrap_or(false)
		};
		let ending = LineEnding::from_zero_flag(self.matches.get_flag(options::ZERO_TERMINATED));
		let order = LineOrder { collator: shell_collator(host), ending: ending.into() };
		let limit = host.input_limit();
		// Taken before the `LineReader`s below hold `&mut host.stdin`; a
		// method borrow of `host` would otherwise conflict with them.
		let mut stdout = host.stdout_writer();
		let opened: Result<_, (&OsStr, io::Error)> = if name1 == "-" {
			open_file(&fs, name2, &path2, None, ending, limit)
				.map_err(|e| (name2.as_os_str(), e))
				.and_then(|f2| {
					open_file(&fs, name1, &path1, Some(&mut host.stdin), ending, limit)
						.map(|f1| (f1, f2))
						.map_err(|e| (name1.as_os_str(), e))
				})
		} else if name2 == "-" {
			open_file(&fs, name1, &path1, None, ending, limit)
				.map_err(|e| (name1.as_os_str(), e))
				.and_then(|f1| {
					open_file(&fs, name2, &path2, Some(&mut host.stdin), ending, limit)
						.map(|f2| (f1, f2))
						.map_err(|e| (name2.as_os_str(), e))
				})
		} else {
			open_file(&fs, name1, &path1, None, ending, limit)
				.map_err(|e| (name1.as_os_str(), e))
				.and_then(|f1| {
					open_file(&fs, name2, &path2, None, ending, limit)
						.map(|f2| (f1, f2))
						.map_err(|e| (name2.as_os_str(), e))
				})
		};
		let (mut f1, mut f2) = match opened {
			Ok(files) => files,
			Err((name, e)) => {
				let _ = writeln!(host.stderr, "comm: {}: {e}", name.maybe_quote());
				return 1;
			},
		};
		match compare(
			&mut f1,
			&mut f2,
			name1,
			name2,
			delim,
			&self.matches,
			&order,
			identical,
			&mut stdout,
			&mut host.stderr,
		) {
			Ok(true) => 0,
			Ok(false) => 1,
			Err(e) => {
				let _ = writeln!(host.stderr, "comm: {e}");
				1
			},
		}
	}
}

fn app() -> Command {
	Command::new(Comm::NAME)
		.version("0.8.0")
		.about("Compare sorted files FILE1 and FILE2 line by line.")
		.override_usage(format_usage("comm [OPTION]... FILE1 FILE2"))
		.infer_long_args(true)
		.args_override_self(true)
		.arg(Arg::new(options::COLUMN_1).short('1').help("suppress column 1 (lines unique to FILE1)").action(ArgAction::SetTrue))
		.arg(Arg::new(options::COLUMN_2).short('2').help("suppress column 2 (lines unique to FILE2)").action(ArgAction::SetTrue))
		.arg(Arg::new(options::COLUMN_3).short('3').help("suppress column 3 (lines that appear in both files)").action(ArgAction::SetTrue))
		.arg(Arg::new(options::DELIMITER).long(options::DELIMITER).help("separate columns with STR").value_name("STR").default_value("\t").allow_hyphen_values(true).action(ArgAction::Append).hide_default_value(true))
		.arg(Arg::new(options::ZERO_TERMINATED).long(options::ZERO_TERMINATED).short('z').overrides_with(options::ZERO_TERMINATED).help("line delimiter is NUL, not newline").action(ArgAction::SetTrue))
		.arg(Arg::new(options::FILE_1).required(true).value_hint(clap::ValueHint::FilePath).value_parser(clap::value_parser!(OsString)))
		.arg(Arg::new(options::FILE_2).required(true).value_hint(clap::ValueHint::FilePath).value_parser(clap::value_parser!(OsString)))
		.arg(Arg::new(options::TOTAL).long(options::TOTAL).help("output a summary").action(ArgAction::SetTrue))
		.arg(Arg::new(options::CHECK_ORDER).long(options::CHECK_ORDER).help("check that input is correctly sorted, even if all input lines are pairable").action(ArgAction::SetTrue))
		.arg(Arg::new(options::NO_CHECK_ORDER).long(options::NO_CHECK_ORDER).help("do not check that input is correctly sorted").action(ArgAction::SetTrue).conflicts_with(options::CHECK_ORDER))
}

#[cfg(test)]
mod tests {
	use std::fs;

	use super::Comm;
	use crate::host::{run_util, run_util_limited};

	/// Contract: comm holds the current line of both files, and the last line
	/// of each kept for the order check, at one time; they count together
	/// against one limit: lines each within the limit that together pass it
	/// fail with the named error and status 1, GNU comm's for a failed read:
	/// GNU coreutils 9.5 src/comm.c:296-297 `if (ferror (streams[i]))` /
	/// `error (EXIT_FAILURE, errno, "%s", quotef (infiles[i]))`, and a buffer
	/// it cannot grow is `xalloc_die`, `exit_failure` = `EXIT_FAILURE`
	/// (lib/xalloc-die.c:34, lib/exitfail.c:24).
	#[test]
	fn lines_held_together_past_the_limit_fail_with_the_named_error() {
		let comm = |argv: &[&str], cwd: &std::path::Path| run_util_limited::<Comm>(argv, "", cwd, 10);
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "aaaaaa\n").unwrap();
		fs::write(dir.path().join("b"), "bbbbbb\n").unwrap();
		let (code, capture) = comm(&["a", "b"], dir.path());
		assert_eq!((code, capture.out().as_str()), (1, ""));
		assert_eq!(capture.err(), "comm: b: input exceeds 10 bytes, the most a read keeps\n");
		// The last line of `c`, kept for the order check, is held beside the
		// next one and `d`'s line: 5 + 5 + 3 bytes.
		fs::write(dir.path().join("c"), "aaaa\nbbbb\n").unwrap();
		fs::write(dir.path().join("d"), "zz\n").unwrap();
		let (code, capture) = comm(&["c", "d"], dir.path());
		assert_eq!(code, 1);
		assert_eq!(capture.err(), "comm: c: input exceeds 10 bytes, the most a read keeps\n");
		let (code, capture) = comm(&["--nocheck-order", "c", "d"], dir.path());
		assert_eq!(
			(code, capture.out(), capture.err()),
			(0, "aaaa\nbbbb\n\tzz\n".to_owned(), String::new())
		);
	}

	/// Runs comm in `dir` with the input limit `limit`.
	fn comm_limited(argv: &[&str], dir: &std::path::Path, limit: usize) -> (i32, String, String) {
		let (code, capture) = run_util_limited::<Comm>(argv, "", dir, limit);
		(code, capture.out(), capture.err())
	}

	/// Contract: the line kept for the order check is the line comm read, not
	/// a copy beside it, so a line of exactly the limit passes
	/// `--check-order`. Failure mode: comm copied the line while it still held
	/// it, two copies at once. `read_context` checks that what comm holds
	/// stays within the limit (`held::keep_within`), and the test host fails
	/// a run that broke it, so a copy fails the run.
	#[test]
	fn the_line_kept_for_the_order_check_is_held_once() {
		let dir = tempfile::tempdir().unwrap();
		let line = "x".repeat(15) + "\n";
		fs::write(dir.path().join("a"), &line).unwrap();
		fs::write(dir.path().join("b"), "").unwrap();
		assert_eq!(
			comm_limited(&["--check-order", "a", "b"], dir.path(), 16),
			(0, line, String::new())
		);
	}

	/// Contract: each buffer counts by the memory it keeps, its capacity, and
	/// a buffer that keeps more than its line gives the rest back when the
	/// next line needs the room: a long line, a short one, and a long line of
	/// the other file pass. Failure modes: the buffer of the first long line,
	/// kept for the next read, held its capacity beside the second long line
	/// (`read_context` checks the bound, `held::keep_within`); or that capacity
	/// refused the second line.
	#[test]
	fn spare_capacity_counts_and_is_given_back() {
		let dir = tempfile::tempdir().unwrap();
		let (long_a, long_d) = ("a".repeat(40), "d".repeat(40));
		fs::write(dir.path().join("a"), format!("{long_a}\nb\n")).unwrap();
		fs::write(dir.path().join("b"), format!("c\n{long_d}\n")).unwrap();
		assert_eq!(
			comm_limited(&["a", "b"], dir.path(), 64),
			(0, format!("{long_a}\nb\n\tc\n\t{long_d}\n"), String::new())
		);
	}

	/// Contract: the line ending comm adds to a last line without one is held
	/// with it: a last line of exactly the limit without its ending fails with
	/// the named error and writes nothing; one a byte shorter passes. Failure
	/// mode: comm added the ending past the limit and wrote the line with
	/// status 0.
	#[test]
	fn the_ending_added_to_a_last_line_counts_against_the_limit() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "x".repeat(16)).unwrap();
		fs::write(dir.path().join("b"), "x".repeat(15)).unwrap();
		fs::write(dir.path().join("e"), "").unwrap();
		assert_eq!(
			comm_limited(&["a", "e"], dir.path(), 16),
			(1, String::new(), "comm: a: input exceeds 16 bytes, the most a read keeps\n".to_owned())
		);
		assert_eq!(
			comm_limited(&["b", "e"], dir.path(), 16),
			(0, "x".repeat(15) + "\n", String::new())
		);
	}

	#[test]
	fn compares_three_columns_and_resolves_relative_paths() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "a\nb\nd\n").unwrap();
		fs::write(dir.path().join("b"), "b\nc\nd\n").unwrap();
		let (code, capture) = run_util::<Comm>(&["a", "b"], "", dir.path());
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "a\n\t\tb\n\tc\n\t\td\n");
	}

	#[test]
	fn accepts_one_stdin_operand_and_column_suppression() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("b"), "b\nc\n").unwrap();
		let (code, capture) = run_util::<Comm>(&["-1", "-", "b"], "a\nb\n", dir.path());
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "\tb\nc\n");
	}

	#[test]
	fn rejects_stdin_twice() {
		let (code, capture) = run_util::<Comm>(&["-", "-"], "", "/");
		assert_eq!(code, 1);
		assert_eq!(capture.err(), "comm: standard input is specified twice\n");
	}

	#[test]
	fn supports_delimiter_total_and_zero_termination() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), b"a\0b\0").unwrap();
		fs::write(dir.path().join("b"), b"b\0c\0").unwrap();
		let (code, capture) = run_util::<Comm>(
			&["-z", "--output-delimiter=|", "--total", "a", "b"],
			"",
			dir.path(),
		);
		assert_eq!(code, 0);
		assert_eq!(capture.stdout(), b"a\0||b\0|c\01|1|1|total\0");
	}

	#[test]
	fn check_order_reports_unsorted_input() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "b\na\n").unwrap();
		fs::write(dir.path().join("b"), "b\na\n").unwrap();
		let (code, capture) = run_util::<Comm>(&["--check-order", "a", "b"], "", dir.path());
		assert_eq!(code, 1);
		assert!(capture.err().contains("file 1 is not in sorted order"));
	}

	// Failure mode: `comm` merged by bytes while `sort` ordered by the shell's
	// collation, so under a UTF-8 locale `comm -12` on two `sort` outputs
	// warned "not in sorted order" and dropped common lines.
	#[cfg(unix)]
	#[test]
	fn merges_lines_in_the_shell_collation() {
		use super::app;
		use crate::host::{Host, Utility};

		if !crate::locale::locale_loadable("en_US.UTF-8", libc::LC_ALL_MASK) {
			eprintln!("skipping: en_US.UTF-8 not installed");
			return;
		}
		// en_US order, as `sort` writes it: case and punctuation sort after
		// letters and digits, unlike byte order.
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "a\nB\nPASS3-r140\nPASS3-r14-moe\n").unwrap();
		fs::write(dir.path().join("b"), "B\nPASS3-r14-moe\nzzz\n").unwrap();
		let matches = app().try_get_matches_from(["comm", "-12", "a", "b"]).unwrap();
		let (mut host, capture) = Host::for_test("comm", "", dir.path());
		host.set_test_var("LANG", "en_US.UTF-8");

		let code = Comm { matches }.run(&mut host);

		assert_eq!(capture.err(), "");
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "B\nPASS3-r14-moe\n");
	}

	#[test]
	fn nocheck_order_accepts_unsorted_input() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "b\na\n").unwrap();
		fs::write(dir.path().join("b"), "b\na\n").unwrap();
		let (code, _) = run_util::<Comm>(&["--nocheck-order", "a", "b"], "", dir.path());
		assert_eq!(code, 0);
	}
}
