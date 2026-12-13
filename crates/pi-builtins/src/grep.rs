//! `grep` builtin implemented on top of the ripgrep libraries.
//!
//! Matching uses `grep-regex`/`grep-searcher`; recursive searches walk
//! through `pi-walker` and search the files inline, moving to parallel
//! workers once the search runs long, printing files in path order. Also hosts
//! the plumbing `rg` shares with it: exit status, record layout, and the
//! line-length bound.


use std::{
	collections::VecDeque,
	ffi::{OsStr, OsString},
	fmt,
	io::{self, Write},
	ops::RangeInclusive,
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
};

use clap::{ArgMatches, CommandFactory, FromArgMatches, Parser, ValueEnum, parser::ValueSource};
use globset::{Glob, GlobMatcher};
use grep_matcher::{ByteSet, LineMatchKind, LineTerminator, Matcher, NoCaptures, NoError};
use grep_pcre2::{RegexMatcher as PcreMatcher, RegexMatcherBuilder as PcreMatcherBuilder};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{
	BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkFinish, SinkMatch,
};
use pi_walker::{
	FileType,
	exec,
	fs::FileOpener,
	grep::pcre2_jit_enabled,
	walk,
};
use regex_automata::{
	Anchored,
	MatchKind,
	Span,
	meta,
	nfa::thompson::{self, State},
	util::{
		look::{Look, LookMatcher},
		pool::Pool,
		prefilter::Prefilter,
		primitives::StateID,
		syntax,
	},
};
use regex_syntax::{
	ast::{self, Ast},
	hir::{self, Hir, HirKind},
	is_word_character,
};
use crate::bre;
use crate::host::{AsyncUtility, BytePatterns, Host, StdoutFile, os_bytes_lossy};
use crate::stdio;

/// Exit status of a `grep` or `rg` run: 0 when a line was selected, 1 when
/// none was, 2 on any error, except that under `-q` a match outranks errors.
pub(crate) const fn exit_status(quiet: bool, any_match: bool, had_error: bool) -> i32 {
	if quiet && any_match {
		0
	} else if had_error {
		2
	} else if any_match {
		0
	} else {
		1
	}
}

/// How `grep` and `rg` lay out the file name and record ends they print.
#[derive(Clone, Copy)]
pub(crate) struct RecordFormat {
	/// Byte printed in place of each `/` in a path (`rg --path-separator`).
	/// On Windows `\` is rewritten too, so displayed paths stay uniform.
	pub path_separator: Option<u8>,
	/// End a printed path with NUL instead of its separator or newline
	/// (`grep -Z`, `rg -0`).
	pub null_paths:     bool,
	/// Ends each line record: `\n`, or NUL under `grep -z`. A file-name or a
	/// count record ends with a newline either way, as GNU grep 3.11's do.
	pub terminator:     u8,
}

impl RecordFormat {
	fn write_path<W: Write + ?Sized>(&self, out: &mut W, path: &[u8]) -> io::Result<()> {
		let Some(separator) = self.path_separator else {
			return out.write_all(path);
		};
		let mut rest = path;
		while let Some(pos) = rest
			.iter()
			.position(|&byte| byte == b'/' || (cfg!(windows) && byte == b'\\'))
		{
			out.write_all(&rest[..pos])?;
			out.write_all(&[separator])?;
			rest = &rest[pos + 1..];
		}
		out.write_all(rest)
	}

	/// Writes the `PATH:LINE:COLUMN:OFFSET:` prefix of a line record, skipping
	/// absent fields; under `null_paths` NUL replaces the separator after the
	/// path. Returns whether any field was written.
	pub fn write_prefix<W: Write + ?Sized>(
		&self,
		out: &mut W,
		path: Option<&[u8]>,
		line_number: Option<u64>,
		column: Option<usize>,
		byte_offset: Option<u64>,
		separator: u8,
	) -> io::Result<bool> {
		if let Some(path) = path {
			self.write_path(out, path)?;
			out.write_all(&[if self.null_paths { b'\0' } else { separator }])?;
		}
		if let Some(number) = line_number {
			out.write_all(number.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
			out.write_all(&[separator])?;
		}
		if let Some(column) = column {
			out.write_all(column.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
			out.write_all(&[separator])?;
		}
		if let Some(offset) = byte_offset {
			out.write_all(offset.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
			out.write_all(&[separator])?;
		}
		Ok(path.is_some() || line_number.is_some() || column.is_some() || byte_offset.is_some())
	}

	/// Writes a file-name record (`-l`, `-L`, `rg --files`): the path ended
	/// by NUL under `null_paths`, else by a newline. An unnamed input prints
	/// only the newline, and nothing under `null_paths`.
	pub fn write_path_record<W: Write + ?Sized>(
		&self,
		out: &mut W,
		path: Option<&[u8]>,
	) -> io::Result<()> {
		match path {
			Some(path) => {
				self.write_path(out, path)?;
				out.write_all(if self.null_paths { b"\0" } else { b"\n" })
			},
			None if self.null_paths => Ok(()),
			None => out.write_all(b"\n"),
		}
	}

	/// Writes a `-c` record: the optional `PATH:` prefix, then `count` and a
	/// newline.
	pub fn write_count_record<W: Write + ?Sized>(
		&self,
		out: &mut W,
		path: Option<&[u8]>,
		count: u64,
	) -> io::Result<()> {
		self.write_prefix(out, path, None, None, None, b':')?;
		out.write_all(count.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
		out.write_all(b"\n")
	}
}

/// Calls `visit` with each non-empty match in `line`, left to right as `-o`
/// prints them, plus its absolute byte offset given the line's `line_offset`.
/// The matcher's own iteration lets it read the line once for all matches.
pub(crate) fn for_each_nonempty_match<M: Matcher>(
	matcher: &M,
	line: &[u8],
	line_offset: u64,
	mut visit: impl FnMut(grep_matcher::Match, u64) -> io::Result<()>,
) -> io::Result<()> {
	matcher
		.try_find_iter_at(line, 0, |found| -> io::Result<bool> {
			if found.is_empty() {
				return Ok(true);
			}
			let match_offset = line_offset.saturating_add(
				u64::try_from(found.start()).map_err(|error| io::Error::other(error.to_string()))?,
			);
			visit(found, match_offset)?;
			Ok(true)
		})
		.map_err(|error| io::Error::other(error.to_string()))?
}

#[derive(Parser, Debug)]
#[command(
	name = "grep",
	version = concat!("grep (pi-uu-grep) ", env!("CARGO_PKG_VERSION")),
	about = "Search for PATTERN in each FILE or standard input.",
	disable_help_flag = true,
	disable_version_flag = true,
	args_override_self = true
)]
struct GrepArgs {
	/// Use PATTERN for matching (may be repeated; all patterns are OR-ed).
	#[arg(short = 'e', long = "regexp", value_name = "PATTERN", allow_hyphen_values = true)]
	patterns: Vec<OsString>,

	/// Read patterns from FILE, one per line.
	#[arg(short = 'f', long = "file", value_name = "FILE", allow_hyphen_values = true)]
	pattern_files: Vec<OsString>,

	/// Interpret PATTERN as a strict extended regular expression.
	#[arg(short = 'E', long = "extended-regexp")]
	extended: bool,

	/// Interpret PATTERN using the default basic-compatible mode.
	#[arg(short = 'G', long = "basic-regexp")]
	basic: bool,

	/// Interpret PATTERN as a fixed string.
	#[arg(short = 'F', long = "fixed-strings")]
	fixed: bool,

	/// Interpret PATTERN as a Perl-compatible regular expression.
	#[arg(short = 'P', long = "perl-regexp")]
	perl: bool,

	/// Ignore case distinctions in patterns and data.
	#[arg(short = 'i', short_alias = 'y', long = "ignore-case")]
	ignore_case: bool,

	/// Restore case-sensitive matching after an earlier -i.
	#[arg(long = "no-ignore-case")]
	no_ignore_case: bool,

	/// Select non-matching lines.
	#[arg(short = 'v', long = "invert-match")]
	invert: bool,

	/// Match only whole words.
	#[arg(short = 'w', long = "word-regexp")]
	word: bool,

	/// Match only whole lines.
	#[arg(short = 'x', long = "line-regexp")]
	line_regexp: bool,

	/// Print only a count of selected lines per FILE.
	#[arg(short = 'c', long = "count")]
	count: bool,

	/// Print only the names of FILEs with at least one selected line.
	#[arg(short = 'l', long = "files-with-matches")]
	files_with_matches: bool,

	/// Print only the names of FILEs with no selected lines.
	#[arg(short = 'L', long = "files-without-match")]
	files_without_match: bool,

	/// Stop after NUM selected lines in each input.
	#[arg(short = 'm', long = "max-count", value_name = "NUM", allow_hyphen_values = true)]
	max_count: Option<i64>,

	/// Print only the matched non-empty parts of selected lines.
	#[arg(short = 'o', long = "only-matching")]
	only_matching: bool,

	/// Quiet; suppress normal output and stop after the first selected line.
	#[arg(short = 'q', long = "quiet", visible_alias = "silent")]
	quiet: bool,

	/// Suppress error messages about nonexistent or unreadable files.
	#[arg(short = 's', long = "no-messages")]
	no_messages: bool,

	/// Prefix output with the zero-based byte offset.
	#[arg(short = 'b', long = "byte-offset")]
	byte_offset: bool,

	/// Always print the file name with output lines.
	#[arg(short = 'H', long = "with-filename")]
	with_filename: bool,

	/// Never print the file name with output lines.
	#[arg(short = 'h', long = "no-filename")]
	no_filename: bool,

	/// Use LABEL as the displayed name for standard input.
	#[arg(long = "label", value_name = "LABEL")]
	label: Option<OsString>,

	/// Prefix each output line with its one-based line number.
	#[arg(short = 'n', long = "line-number")]
	line_number: bool,

	/// Align line content on a tab stop after output prefixes.
	#[arg(short = 'T', long = "initial-tab")]
	initial_tab: bool,

	/// Write NUL instead of the separator following a file name.
	#[arg(short = 'Z', long = "null")]
	null_paths: bool,

	/// Print NUM lines of trailing context after selected lines.
	#[arg(short = 'A', long = "after-context", value_name = "NUM")]
	after_context: Option<usize>,

	/// Print NUM lines of leading context before selected lines.
	#[arg(short = 'B', long = "before-context", value_name = "NUM")]
	before_context: Option<usize>,

	/// Print NUM lines of leading and trailing context.
	#[arg(short = 'C', long = "context", value_name = "NUM")]
	context: Option<usize>,

	/// Print STRING between non-adjacent groups of context lines.
	#[arg(long = "group-separator", value_name = "STRING")]
	group_separator: Option<OsString>,

	/// Do not print a separator between context groups.
	#[arg(long = "no-group-separator")]
	no_group_separator: bool,

	/// Process binary input as text.
	#[arg(short = 'a', long = "text")]
	text: bool,

	/// Treat binary input as having no selected lines.
	#[arg(short = 'I')]
	binary_without_match: bool,

	/// Choose how binary input is searched.
	#[arg(long = "binary-files", value_name = "TYPE")]
	binary_files: Option<BinaryFiles>,

	/// Choose how device, FIFO, and socket operands are handled.
	#[arg(short = 'D', long = "devices", value_name = "ACTION")]
	devices: Option<DeviceAction>,

	/// Choose how directory operands are handled.
	#[arg(short = 'd', long = "directories", value_name = "ACTION")]
	directories: Option<DirectoryAction>,

	/// Search files matching GLOB.
	#[arg(long = "include", value_name = "GLOB")]
	include: Vec<OsString>,

	/// Skip files matching GLOB.
	#[arg(long = "exclude", value_name = "GLOB")]
	exclude: Vec<OsString>,

	/// Read file exclusion globs from FILE.
	#[arg(long = "exclude-from", value_name = "FILE")]
	exclude_from: Vec<OsString>,

	/// Skip directories matching GLOB during recursive searches.
	#[arg(long = "exclude-dir", value_name = "GLOB")]
	exclude_dir: Vec<OsString>,

	/// Search directories matching GLOB during recursive searches.
	#[arg(long = "include-dir", value_name = "GLOB")]
	include_dir: Vec<OsString>,

	/// Recursively search each directory operand.
	#[arg(short = 'r', long = "recursive")]
	recursive: bool,

	/// Recursively search and follow every symbolic link.
	#[arg(short = 'R', long = "dereference-recursive")]
	dereference_recursive: bool,

	/// Follow symbolic links named as command-line operands.
	#[arg(short = 'O')]
	follow_command_line: bool,

	/// Do not follow symbolic links during recursive searches.
	#[arg(short = 'p')]
	no_follow: bool,

	/// Follow every symbolic link during recursive searches.
	#[arg(short = 'S')]
	follow_all: bool,

	/// Flush standard output after each output record.
	#[arg(long = "line-buffered")]
	line_buffered: bool,

	/// Use binary I/O where the platform distinguishes it.
	#[arg(short = 'U', long = "binary")]
	binary_io: bool,

	/// Treat NUL rather than newline as the input and output record delimiter.
	#[arg(short = 'z', long = "null-data")]
	null_data: bool,

	/// Request memory-mapped input where supported.
	#[allow(dead_code, reason = "accepted BSD grep compatibility option")]
	#[arg(long = "mmap")]
	mmap: bool,

	/// Accepted compatibility option with no effect.
	#[allow(dead_code, reason = "accepted GNU grep compatibility option")]
	#[arg(short = 'u')]
	unix_byte_offsets: bool,

	/// Print a help message.
	#[allow(dead_code, reason = "clap consumes help before options are inspected")]
	#[arg(long = "help", action = clap::ArgAction::Help)]
	help: Option<bool>,

	/// Print version information.
	#[allow(dead_code, reason = "clap consumes version before options are inspected")]
	#[arg(short = 'V', long = "version", action = clap::ArgAction::Version)]
	version: Option<bool>,

	/// Accept color configuration without injecting ANSI into redirected output.
	#[allow(dead_code, reason = "color is intentionally disabled for builtin output")]
	#[arg(
		long = "color",
		alias = "colour",
		value_name = "WHEN",
		num_args = 0..=1,
		require_equals = true,
		default_missing_value = "auto",
	)]
	color: Option<OsString>,

	/// PATTERN followed by FILEs (PATTERN is omitted with -e or -f).
	#[arg(value_name = "ARGS")]
	args: Vec<OsString>,
}

/// Parsed GNU `grep` invocation, including option occurrence order.
pub(crate) struct Grep {
	cli: GrepArgs,
	matches: ArgMatches,
}

impl CommandFactory for Grep {
	fn command() -> clap::Command { GrepArgs::command() }
	fn command_for_update() -> clap::Command { GrepArgs::command_for_update() }
}

impl FromArgMatches for Grep {
	fn from_arg_matches(matches: &ArgMatches) -> Result<Self, clap::Error> {
		Ok(Self { cli: GrepArgs::from_arg_matches(matches)?, matches: matches.clone() })
	}
	fn update_from_arg_matches(&mut self, matches: &ArgMatches) -> Result<(), clap::Error> {
		self.cli.update_from_arg_matches(matches)?;
		self.matches = matches.clone();
		Ok(())
	}
}

impl Parser for Grep {}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum BinaryFiles {
	Binary,
	Text,
	WithoutMatch,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum DeviceAction {
	Read,
	Skip,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum DirectoryAction {
	Read,
	Skip,
	Recurse,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MatchMode {
	Default,
	Extended,
	Fixed,
	Perl,
}

/// Resolved, flag-free options shared with the search [`Sink`].
#[derive(Clone)]
struct Options {
	line_number:         bool,
	byte_offset:         bool,
	count:               bool,
	files_with_matches:  bool,
	files_without_match: bool,
	only_matching:       bool,
	before:              usize,
	after:               usize,
	no_messages:         bool,
	quiet:               bool,
	prefix_filename:     bool,
	initial_tab:         bool,
	record:              RecordFormat,
	/// The `--` between two groups of lines; `None` unless a context option
	/// was given.
	group_separator:     Option<Vec<u8>>,
	line_buffered:       bool,
	binary_files:        BinaryFiles,
	/// The `-m` count: a line past it is trailing context.
	max_count:           Option<u64>,
	/// `-v` with a negative `-m`: GNU selects no line and reads the input to
	/// its end, and `-q` exits 0 at the first line `-v` would select; see
	/// [`resolve_max_count`].
	select_none:         bool,
	/// Whether `-v` with a negative `-m` prints its context; see
	/// [`UnselectedContext`].
	unselected_context:  bool,
	/// Whether an input that is the file stdout lands in is refused; see
	/// [`Grep::run`].
	refuse_output_file:  bool,
}

impl Options {
	/// Writes the group separator and a newline after it, and returns whether
	/// there is a separator (none without a context option or under
	/// `--no-group-separator`). The sink and [`FileSearch::write_separator`]
	/// both write it through here.
	fn write_group_separator(&self, out: &mut impl Write) -> io::Result<bool> {
		let Some(separator) = &self.group_separator else {
			return Ok(false);
		};
		out.write_all(separator)?;
		// GNU grep ends the separator with a newline under `-z` too, where
		// the records it separates end with NUL.
		out.write_all(b"\n")?;
		Ok(true)
	}
}

#[derive(Clone)]
struct PathRule {
	include: bool,
	matcher: RuleMatcher,
}

#[derive(Clone)]
enum RuleMatcher {
	/// A glob that is UTF-8, matched against the path.
	Text(GlobMatcher),
	/// A glob that is not UTF-8, matched with each byte that is not UTF-8
	/// standing as a character of its own, in the glob and in each path
	/// ([`BytePatterns`]), so `--include=$'x\xff'` selects `x\377` and not
	/// `x\376`.
	Bytes(BytePatterns<GlobMatcher>),
}

struct RuleSpec {
	index:   usize,
	include: bool,
	/// The glob's bytes.
	pattern: Vec<u8>,
}

#[derive(Clone, Default)]
struct PathRules {
	files: Vec<PathRule>,
	dirs:  Vec<PathRule>,
}

impl PathRules {
	fn allows_file(&self, path: &Path) -> bool {
		Self::allows(&self.files, path)
	}

	fn allows_dir(&self, path: &Path) -> bool {
		Self::allows(&self.dirs, path)
	}

	fn allows(rules: &[PathRule], path: &Path) -> bool {
		let mut allowed = rules.first().is_none_or(|first| !first.include);
		for rule in rules {
			let matched = match &rule.matcher {
				RuleMatcher::Text(matcher) => path_suffix_matches(matcher, path),
				RuleMatcher::Bytes(globs) => globs.with_name(&os_bytes_lossy(path.as_os_str()), |matchers, path| {
					matchers.iter().any(|matcher| path_suffix_matches(matcher, Path::new(path)))
				}),
			};
			if matched {
				allowed = rule.include;
			}
		}
		allowed
	}
}

fn path_suffix_matches(matcher: &GlobMatcher, path: &Path) -> bool {
	let mut components = path.components();
	loop {
		let suffix = components.as_path();
		if suffix.is_empty() {
			return false;
		}
		if matcher.is_match(suffix) {
			return true;
		}
		if components.next().is_none() {
			return false;
		}
	}
}

fn last_index(matches: &ArgMatches, id: &str) -> Option<usize> {
	if matches.value_source(id) != Some(ValueSource::CommandLine) {
		return None;
	}
	matches.indices_of(id).and_then(|indices| indices.max())
}

fn choose_latest<T>(selected: &mut (usize, T), index: Option<usize>, value: T) {
	if let Some(index) = index
		&& index >= selected.0
	{
		*selected = (index, value);
	}
}

fn resolve_match_mode(matches: &ArgMatches) -> MatchMode {
	let mut selected = (0, MatchMode::Default);
	choose_latest(&mut selected, last_index(matches, "basic"), MatchMode::Default);
	choose_latest(&mut selected, last_index(matches, "extended"), MatchMode::Extended);
	choose_latest(&mut selected, last_index(matches, "fixed"), MatchMode::Fixed);
	choose_latest(&mut selected, last_index(matches, "perl"), MatchMode::Perl);
	selected.1
}

fn resolve_ignore_case(matches: &ArgMatches) -> bool {
	let mut selected = (0, false);
	choose_latest(&mut selected, last_index(matches, "ignore_case"), true);
	choose_latest(&mut selected, last_index(matches, "no_ignore_case"), false);
	selected.1
}

fn resolve_filename_prefix(matches: &ArgMatches) -> Option<bool> {
	let mut selected = (0, None);
	choose_latest(&mut selected, last_index(matches, "with_filename"), Some(true));
	choose_latest(&mut selected, last_index(matches, "no_filename"), Some(false));
	selected.1
}

fn resolve_file_list_modes(matches: &ArgMatches) -> (bool, bool) {
	let mut selected = (0, None);
	choose_latest(&mut selected, last_index(matches, "files_with_matches"), Some(true));
	choose_latest(&mut selected, last_index(matches, "files_without_match"), Some(false));
	match selected.1 {
		Some(true) => (true, false),
		Some(false) => (false, true),
		None => (false, false),
	}
}

/// The leading and trailing context counts: `-B` and `-A` where given,
/// whatever their order beside `-C` or `-NUM`, which give the other one, as
/// in GNU grep (`grep -A1 -5` prints five lines before and one after).
fn resolve_context(cli: &GrepArgs) -> (usize, usize) {
	let context = cli.context.unwrap_or(0);
	(cli.before_context.unwrap_or(context), cli.after_context.unwrap_or(context))
}

fn resolve_group_separator(cli: &GrepArgs, matches: &ArgMatches) -> Option<Vec<u8>> {
	let mut selected = (0, Some(b"--".to_vec()));
	if let Some(separator) = &cli.group_separator {
		choose_latest(
			&mut selected,
			last_index(matches, "group_separator"),
			Some(separator.as_encoded_bytes().to_vec()),
		);
	}
	choose_latest(&mut selected, last_index(matches, "no_group_separator"), None);
	selected.1
}

fn resolve_directory_action(cli: &GrepArgs, matches: &ArgMatches) -> DirectoryAction {
	let mut selected = (0, DirectoryAction::Read);
	choose_latest(&mut selected, last_index(matches, "recursive"), DirectoryAction::Recurse);
	choose_latest(
		&mut selected,
		last_index(matches, "dereference_recursive"),
		DirectoryAction::Recurse,
	);
	if let Some(action) = cli.directories {
		choose_latest(&mut selected, last_index(matches, "directories"), action);
	}
	selected.1
}

/// Whether a recursive search follows symbolic links met below its operands
/// (`-R`, `-S`); a directory operand that is itself a link is always followed.
fn resolve_follow_links(cli: &GrepArgs, matches: &ArgMatches) -> bool {
	let mut selected = (0, false);
	choose_latest(&mut selected, last_index(matches, "recursive"), false);
	choose_latest(&mut selected, last_index(matches, "dereference_recursive"), true);
	if cli.directories == Some(DirectoryAction::Recurse) {
		choose_latest(&mut selected, last_index(matches, "directories"), false);
	}
	choose_latest(&mut selected, last_index(matches, "follow_command_line"), false);
	choose_latest(&mut selected, last_index(matches, "no_follow"), false);
	choose_latest(&mut selected, last_index(matches, "follow_all"), true);
	selected.1
}

fn resolve_binary_files(cli: &GrepArgs, matches: &ArgMatches) -> BinaryFiles {
	// Preserve the builtin's historical byte-transparent default. Explicit
	// GNU/BSD binary controls opt into detection.
	let mut selected = (0, BinaryFiles::Text);
	choose_latest(&mut selected, last_index(matches, "text"), BinaryFiles::Text);
	choose_latest(
		&mut selected,
		last_index(matches, "binary_without_match"),
		BinaryFiles::WithoutMatch,
	);
	if let Some(mode) = cli.binary_files {
		choose_latest(&mut selected, last_index(matches, "binary_files"), mode);
	}
	choose_latest(&mut selected, last_index(matches, "binary_io"), BinaryFiles::Binary);
	selected.1
}

/// The `-m` count the searcher stops at, `None` for none. GNU keeps the
/// count of lines left in a signed number each selected line takes down: a
/// negative one never reaches zero, so it stops nothing, while `-v`, which
/// selects a run of lines only while the number is above zero, selects none
/// and still reads the input to its end (see [`Options::select_none`]).
fn resolve_max_count(cli: &GrepArgs) -> Option<u64> {
	cli.max_count.and_then(|count| u64::try_from(count).ok())
}

/// Whether the argument after `arg` is the value of an option `arg` ends: a
/// long option that takes one, or a group of short options where the first
/// option that takes a value comes last (`-ve`, `-cf`), as getopt reads a
/// group.
fn option_takes_next_value(arg: &str) -> bool {
	if let Some(group) = arg.strip_prefix('-')
		&& !group.starts_with('-')
	{
		return group
			.find(['e', 'f', 'm', 'A', 'B', 'C', 'D', 'd'])
			.is_some_and(|at| at + 1 == group.len());
	}
	matches!(arg, "--regexp" | "--file" | "--max-count" | "--after-context" | "--before-context"
		| "--context" | "--label" | "--group-separator" | "--binary-files" | "--devices"
		| "--directories" | "--include" | "--exclude" | "--exclude-from" | "--exclude-dir"
		| "--include-dir")
}

fn normalize_context_args(argv: Vec<OsString>) -> Vec<OsString> {
	let mut normalized = Vec::with_capacity(argv.len());
	let mut literal = false;
	let mut value_pending = false;
	for (index, arg) in argv.into_iter().enumerate() {
		if index == 0 || literal || value_pending {
			value_pending = false;
			normalized.push(arg);
			continue;
		}
		let Some(text) = arg.to_str() else { normalized.push(arg); continue };
		if text == "--" { literal = true; normalized.push(arg); continue }
		if let Some(digits) = text.strip_prefix('-')
			&& !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
		{
			normalized.push(OsString::from(format!("--context={digits}")));
			continue;
		}
		value_pending = option_takes_next_value(text);
		normalized.push(arg);
	}
	normalized
}

/// Build a matcher, falling back to a literal match for any pattern the engine
/// refuses. A pattern with a back-reference never comes here: [`Backrefs`]
/// runs it.
///
/// `fallbacks` supplies the text to escape when the corresponding entry of
/// `patterns` will not compile. The two differ for a BRE, where `patterns`
/// holds the translated form, and the literal fallback must reproduce the
/// user's pattern. Returns the patterns that compiled instead of `patterns`
/// when any fell back. `unicode` is as for [`for_locale`], and each stand-in
/// of `stand_ins` in a fallback is read as its byte, as in the patterns. A
/// pattern the engine refuses only as bigger than its size limit falls back
/// too where `too_big` is [`TooBig::Literal`]. Where a pattern does not parse
/// alone ([`unparsed_alone`]), the patterns are not built joined: each is
/// built on its own, as where their joined build fails.
fn build_default_matcher<P: AsRef<str>, F: AsRef<str>>(
	builder: &RegexMatcherBuilder,
	patterns: &[P],
	fallbacks: &[F],
	unicode: bool,
	stand_ins: Option<&StandIns>,
	too_big: TooBig,
) -> Result<(RegexMatcher, Option<Vec<String>>), String> {
	debug_assert_eq!(patterns.len(), fallbacks.len());
	let refused =
		|error: &grep_regex::Error| too_big == TooBig::Refused && exceeds_size_limit(error);
	let error = match unparsed_alone(patterns) {
		Some(error) => error,
		None => match builder.build_many(patterns) {
			Ok(matcher) => return Ok((matcher, None)),
			Err(error) if refused(&error) => return Err(error.to_string()),
			Err(error) => error.to_string(),
		},
	};
	let sanitized: Vec<String> = patterns
		.iter()
		.zip(fallbacks.iter())
		.map(|(pattern, fallback)| {
			let pattern = pattern.as_ref();
			match builder.build(pattern) {
				Ok(_) => Ok(pattern.to_owned()),
				Err(error) if refused(&error) => Err(error.to_string()),
				Err(_) => {
					let escaped = for_locale(regex::escape(fallback.as_ref()).into(), unicode);
					Ok(read_back(stand_ins, escaped).into_owned())
				},
			}
		})
		.collect::<Result<_, _>>()?;
	// The rebuild joins the patterns too.
	if unparsed_alone(&sanitized).is_some() {
		return Err(error);
	}
	builder
		.build_many(&sanitized)
		.map(|matcher| (matcher, Some(sanitized)))
		.map_err(|_| error)
}

/// What [`build_default_matcher`] makes of a pattern the engine refuses as
/// bigger than its size limit.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TooBig {
	/// It matches the pattern's text, as any other pattern the engine refuses.
	Literal,
	/// It fails, so that the caller can build the pattern otherwise.
	Refused,
}

/// Whether the engine refused a program bigger than its size limit, which
/// `grep-regex` reports in a line of its own, never with a pattern's text.
fn exceeds_size_limit(error: &grep_regex::Error) -> bool {
	error.to_string().starts_with("compiled regex exceeds size limit")
}

/// The error of the first of `patterns` that does not parse alone, where
/// there are two or more. `grep-regex` wraps each pattern as `(?:` and `)`,
/// joins them with `|` and parses the joined text once, so a pattern that
/// leaves a bracket expression or a group open, or escapes its wrapper's `)`
/// with a trailing `\`, can be closed by a later one, and the search then
/// matches text that neither pattern matches alone. Each pattern is the final
/// text the engine is given, parsed in the same wrapping and with the
/// engine's parser settings (nest limit [`TRANSLATED_NEST_LIMIT`], no octal,
/// whitespace not ignored): a pattern whose comment would run past the
/// wrapper's `)`, as `(?x)a#` does, fails here as it fails in the joined text.
/// One pattern needs no check, as the joined text is its own. A parse that
/// succeeds is no build that succeeds: the caller still builds. Each pattern
/// gets a parser of its own, as `regex-syntax`'s parser parses one pattern (it
/// asserts that it starts at offset 0).
fn unparsed_alone<P: AsRef<str>>(patterns: &[P]) -> Option<String> {
	if patterns.len() < 2 {
		return None;
	}
	let mut builder = ast::parse::ParserBuilder::new();
	builder.nest_limit(TRANSLATED_NEST_LIMIT).octal(false).ignore_whitespace(false);
	let mut wrapped = String::new();
	patterns.iter().find_map(|pattern| {
		wrapped.clear();
		wrapped.push_str("(?:");
		wrapped.push_str(pattern.as_ref());
		wrapped.push(')');
		builder.build().parse(&wrapped).err().map(|error| error.to_string())
	})
}

/// The deepest nesting of groups, bracket expressions, repetitions,
/// alternatives and sequences that the patterns of an ERE search may have as
/// given: `grep-regex`'s parser's limit, past which the release refused the
/// search ([`nested_too_deep`]). The release searched a BRE nested past it as
/// its own text ([`build_default_matcher`]).
const NEST_LIMIT: u32 = 250;

/// The nest limit of every parse of the patterns once translated: the levels
/// the patterns as given may have ([`NEST_LIMIT`], `grep-regex`'s wrapping
/// counted) and five more. The translation adds up to three at one point
/// ([`StandIns::finish`] writes a pattern byte alone, as under a repetition,
/// as a group of the byte's own group and its test,
/// `(?:(?-u:\xC3)(?-u:\b{start-half}))`; [`letters_in_locale`] writes
/// `[[:alpha:]]` as `[\p{Alphabetic}[\p{Nd}--0-9]]`; [`name_back_references`]
/// writes `\1` as a group), and [`ByteWords`] and [`build_longest`] wrap the
/// joined patterns in two more than `grep-regex` does under `-x` (`^(?:…)$`)
/// and `-w`, as [`Backrefs`] wraps each pattern in one more at most. A pattern
/// the release read is so never refused for the levels the translation adds,
/// and the parsers' stacks stay bounded.
const TRANSLATED_NEST_LIMIT: u32 = NEST_LIMIT + 5;

/// The release's refusal of an ERE search whose `patterns`, in the `regex`
/// crate's syntax before [`StandIns::finish`] reads them, nest deeper than
/// [`NEST_LIMIT`]: they are parsed as `grep-regex` parses them, each in `(?:`
/// and `)` and joined by `|`, with each run of stand-ins written as the
/// release read those bytes ([`StandIns::write_lossy`]), so that the message
/// is the release's. Any other error is left to the build.
fn nested_too_deep<P: AsRef<str>>(stand_ins: Option<&StandIns>, patterns: &[P]) -> Option<String> {
	let mut joined = String::new();
	for (index, pattern) in patterns.iter().enumerate() {
		if index > 0 {
			joined.push('|');
		}
		joined.push_str("(?:");
		match stand_ins {
			Some(stand_ins) => stand_ins.write_lossy(pattern.as_ref(), &mut joined),
			None => joined.push_str(pattern.as_ref()),
		}
		joined.push(')');
	}
	let error = ast::parse::ParserBuilder::new()
		.nest_limit(NEST_LIMIT)
		.octal(false)
		.ignore_whitespace(false)
		.build()
		.parse(&joined)
		.err()?;
	matches!(error.kind(), ast::ErrorKind::NestLimitExceeded(_)).then(|| error.to_string())
}

/// The most memory, in bytes, that each automaton the engine compiles from
/// the patterns of one search (`-e` and `-f` together) may take while they
/// read their letter classes as glibc's in a UTF-8 locale (see
/// [`bre::utf8_letter_classes`]); the engine's own limit is 100 MiB. Such a
/// class compiles to tens of KiB, where the ASCII one takes tens of bytes, and
/// every copy a repeat makes counts in full, so a pattern that repeats it
/// built slowly: `[[:alpha:]]\{1,2000\}` took 0.6 s, and `\{1,5000\}` passed
/// the engine's limit after 1.9 s and was matched as its own text. The bound
/// admits 42 copies of `[[:alpha:]]` as glibc reads it, with `-i` or without,
/// built within 10 ms; a bigger build stops at the bound as soon. Where a
/// pattern holds `[:alpha:]` the search is then built once more under the
/// same bound, with `[:alpha:]` alone as the Unicode letters
/// ([`alpha_by_locale`]), which admits 44 copies; past that every pattern of
/// the search is built with the ASCII classes, as before.
const UTF8_ALPHA_SIZE_LIMIT: usize = 2 << 20;

/// `builder`, refusing a program bigger than [`UTF8_ALPHA_SIZE_LIMIT`].
fn utf8_alpha_builder(builder: &RegexMatcherBuilder) -> RegexMatcherBuilder {
	let mut bounded = builder.clone();
	bounded.size_limit(UTF8_ALPHA_SIZE_LIMIT);
	bounded
}

/// Whether a translated pattern holds a `\1`-`\9` back-reference that
/// [`Backrefs`] runs. A translation writes each `\` of a bracket expression
/// as `\\` unless [`bre::ere_to_rust`] copies an ERE's bracket expressions as
/// written, where a `[` byte may not be a whole character
/// ([`bre::OpenBracket::Kept`]); either way a bracket expression whose end the
/// `regex` crate reads otherwise ([`bracket_end`]) holds none, so the pattern
/// is read as before: a BRE as its own text, and an ERE refused.
fn has_backreference(pattern: &str) -> bool {
	let bytes = pattern.as_bytes();
	let (mut at, mut found) = (0, false);
	while at < bytes.len() {
		match bytes[at] {
			b'\\' if matches!(bytes.get(at + 1), Some(b'1'..=b'9')) => {
				found = true;
				at += 2;
			},
			b'\\' => at += 2,
			b'[' => match bracket_end(bytes, at) {
				Some(end) => at = end,
				None => return false,
			},
			_ => at += 1,
		}
	}
	found
}

/// Where the bracket expression whose `[` is at `open` in `pattern`, as a
/// translation writes it, ends: past its `]`, as GNU grep reads it. A `\`
/// escapes the character after it. A `]` first in it, or first after its
/// `^`, is a member (`[]x]`, `[^]x]`), and `[:x:]` ends at its own `:]`.
/// `None` where the `regex` crate reads its end otherwise: it holds another
/// `[`, which the translation copies and the `regex` crate opens as a nested
/// set: a collating symbol or an equivalence class (`[[.a.]]`, `[[=a=]]`), or a
/// bare `[`, which the translation keeps where a `[` byte may not be a whole
/// character ([`bre::OpenBracket::Kept`]) and elsewhere writes as `\[`. Where
/// no `]` closes it, the `[` is read alone.
fn bracket_end(pattern: &[u8], open: usize) -> Option<usize> {
	let mut at = open + 1;
	if pattern.get(at) == Some(&b'^') {
		at += 1;
	}
	let first = at;
	while at < pattern.len() {
		match pattern[at] {
			b']' if at != first => return Some(at + 1),
			b'\\' => at += 2,
			b'[' if pattern.get(at + 1) == Some(&b':') => {
				at += 3;
				while at < pattern.len() && !(pattern[at] == b']' && pattern[at - 1] == b':') {
					at += 1;
				}
				at += 1;
			},
			b'[' => return None,
			_ => at += 1,
		}
	}
	Some(open + 1)
}

/// The name of the groups [`name_back_references`] writes: `backref1_0` for
/// the first `\1`.
const BACKREF_GROUP: &str = "backref";

/// `pattern`, a translation in the `regex` crate's syntax, with each
/// back-reference `\1`-`\9` written as a group named for it that holds a NUL
/// byte, which the `regex` crate's syntax tree keeps: the first `\1` is
/// `(?P<backref1_0>\x00)`. [`Backrefs`] reads such a group as the
/// back-reference, never as the byte; the byte is there because the syntax
/// tree repeats an empty group at most once, so that `\1\{2\}` would read as
/// `\1`.
///
/// The returned map gives each original capture's index in the written
/// pattern, counting each injected capture even where `{0}` removes it.
/// Escaped characters, bracket members and `(?...)` groups do not capture.
/// A bracket expression ends where the `regex` crate ends it: a `]` first in
/// it, also after its `^`, is a member ([`bracket_end`]). Inside it, a
/// `\1`-`\9`, which only a bracket expression copied as written holds
/// ([`bre::OpenBracket::Kept`]), is a backslash and a digit, as GNU grep
/// reads it, and never a group.
fn name_back_references(pattern: &str) -> (String, Vec<usize>) {
	use std::fmt::Write as _;

	let mut written = String::with_capacity(pattern.len() + 24);
	let mut chars = pattern.chars().peekable();
	let mut count = 0;
	let mut capture = 0;
	let mut brackets = 0;
	let mut groups = Vec::new();
	while let Some(c) = chars.next() {
		if c != '\\' {
			match c {
				'[' => {
					brackets += 1;
					written.push(c);
					written.extend(chars.next_if_eq(&'^'));
					written.extend(chars.next_if_eq(&']'));
					continue;
				},
				']' if brackets > 0 => brackets -= 1,
				'(' if brackets == 0 && chars.peek() != Some(&'?') => {
					capture += 1;
					groups.push(capture);
				},
				_ => {},
			}
			written.push(c);
			continue;
		}
		match chars.next() {
			Some(digit @ '1'..='9') if brackets > 0 => {
				written.push_str(r"\\");
				written.push(digit);
			},
			Some(digit @ '1'..='9') => {
				let _ = write!(written, r"(?P<{BACKREF_GROUP}{digit}_{count}>\x00)");
				count += 1;
				capture += 1;
			},
			Some(next) => {
				written.push(c);
				written.push(next);
			},
			None => written.push(c),
		}
	}
	(written, groups)
}

/// The group number a group named by [`name_back_references`] refers to.
fn back_reference_number(name: &str) -> Option<usize> {
	name.strip_prefix(BACKREF_GROUP)?.split('_').next()?.parse().ok()
}

/// `pattern`, written in the `regex` crate's syntax, for a matcher built with
/// Unicode on where `unicode`, else off. With Unicode off (a single-byte
/// locale, where each byte is a character) each character outside ASCII is
/// written as the `\x` escape of its value, which the `regex` crate then reads
/// as that byte: `é*` repeats its last byte and `[é]` holds either byte, as
/// GNU grep reads them. A character after a backslash is left for the `regex`
/// crate to refuse, as before.
fn for_locale(pattern: std::borrow::Cow<'_, str>, unicode: bool) -> std::borrow::Cow<'_, str> {
	use std::fmt::Write as _;

	if unicode || pattern.is_ascii() {
		return pattern;
	}
	let mut written = String::with_capacity(pattern.len() * 4);
	let mut escaped = false;
	for c in pattern.chars() {
		if c.is_ascii() || escaped {
			written.push(c);
		} else {
			debug_assert!(u32::from(c) <= 0xFF);
			let _ = write!(written, r"\x{:02X}", u32::from(c));
		}
		escaped = c == '\\' && !escaped;
	}
	std::borrow::Cow::Owned(written)
}

/// In a UTF-8 locale, the bytes of the patterns that are not UTF-8: the
/// translators read each as a private-use character no pattern holds, its
/// stand-in ([`Self::text`]), and [`Self::finish`] writes each stand-in of a
/// translation back as its byte; and under `-i` each character's case
/// counterparts, as GNU grep gives them.
struct StandIns {
	/// The first of the 128 private-use characters that stand in for the
	/// bytes 0x80 to 0xFF: a block no pattern holds a character of.
	base:        u32,
	/// `-i`.
	ignore_case: bool,
	/// Whether a range under `-i` also holds Unicode's simple case folding of
	/// its characters ([`with_counterparts`]): in every UTF-8 locale but
	/// C.UTF-8, as GNU grep 3.11 reads it.
	fold_ranges: bool,
	/// Whether a stand-in is read beside characters ([`Self::read_by_characters`]):
	/// GNU grep 3.11 (measured in C.UTF-8) matches a pattern byte that is not
	/// UTF-8 at any offset, inside a character too, unless `-i`, `-w`, a word
	/// assertion, `\w`, `\s` or their negations, a range, a class or a negation
	/// in a bracket, or a character outside ASCII in a bracket is in any of the
	/// patterns. With any of them a byte from 0x80 to 0xBF matches only a
	/// byte that is no part of a character, and a lead byte (and the bytes
	/// after it in the pattern) also the start of a character; under `-i`, at
	/// the end of a pattern, only where the bytes after it begin no character,
	/// or begin one whose upper case begins with it (`\303` matches the first
	/// byte of `é` and `À`, not of `ÿ`, whose upper case is `Ÿ`).
	by_characters: bool,
}

impl StandIns {
	/// `None` where every pattern is UTF-8 and the search is not caseless,
	/// and where the patterns hold a character of every such block; a byte
	/// that is not UTF-8 is then read as U+FFFD, and case is folded by the
	/// matchers, as before.
	fn new(patterns: &[Vec<u8>], ignore_case: bool, fold_ranges: bool) -> Option<Self> {
		if !ignore_case && patterns.iter().all(|pattern| std::str::from_utf8(pattern).is_ok()) {
			return None;
		}
		let held = |base: u32| {
			patterns.iter().any(|pattern| {
				pattern.utf8_chunks().any(|chunk| {
					chunk.valid().chars().any(|c| (base..base + 0x80).contains(&u32::from(c)))
				})
			})
		};
		// The blocks of the private-use planes 15 and 16, from the top.
		(0..0x400)
			.map(|block| 0x10_FF80 - 0x80 * block)
			.find(|&base| !held(base))
			.map(|base| Self { base, ignore_case, fold_ranges, by_characters: ignore_case })
	}

	/// Decides, from the translations of all the patterns and `-w` (`word`),
	/// whether a stand-in is read beside characters (see [`Self::by_characters`]).
	fn read_by_characters<P: AsRef<str>>(&mut self, translations: &[P], word: bool) {
		// A parser parses one pattern ([`unparsed_alone`]).
		let mut parser = ast::parse::ParserBuilder::new();
		parser.nest_limit(TRANSLATED_NEST_LIMIT);
		self.by_characters = self.ignore_case
			|| word
			|| translations
				.iter()
				.any(|pattern| parser.build().parse(pattern.as_ref()).is_ok_and(|tree| reads_characters(&tree)));
	}

	/// `pattern` as the translators read it: its UTF-8 as text, and each
	/// other byte as its stand-in.
	fn text(&self, pattern: &[u8]) -> String {
		let mut text = String::with_capacity(pattern.len());
		for chunk in pattern.utf8_chunks() {
			text.push_str(chunk.valid());
			text.extend(chunk.invalid().iter().map(|&byte| {
				char::from_u32(self.base + u32::from(byte & 0x7F)).unwrap_or(char::REPLACEMENT_CHARACTER)
			}));
		}
		text
	}

	/// The byte that `c`, a character of a [`Self::text`], stands in for.
	fn byte(&self, c: char) -> Option<u8> {
		let offset = u32::from(c).checked_sub(self.base)?;
		u8::try_from(offset).ok().filter(|&offset| offset < 0x80).map(|offset| 0x80 | offset)
	}

	/// Appends `text`, a translation of a [`Self::text`], to `written` with
	/// each run of stand-ins written as `String::from_utf8_lossy` writes their
	/// bytes, one U+FFFD for each sequence that is not UTF-8: as the release
	/// read such a pattern ([`nested_too_deep`]).
	fn write_lossy(&self, text: &str, written: &mut String) {
		let mut bytes = Vec::new();
		for c in text.chars() {
			match self.byte(c) {
				Some(byte) => bytes.push(byte),
				None => {
					written.push_str(&String::from_utf8_lossy(&bytes));
					bytes.clear();
					written.push(c);
				},
			}
		}
		written.push_str(&String::from_utf8_lossy(&bytes));
	}

	/// `pattern`, a translation of a [`Self::text`] in the `regex` crate's
	/// syntax, with each stand-in read as its byte. A stand-in matches its
	/// byte, inside a character too. In a bracket expression it is no member,
	/// as no character is such a byte, and it ends a range as the character of
	/// its value. Without case such a range holds the characters whose upper
	/// case is in it, its other end upper-cased (`[z-\351]` is `Z` to `é`), as
	/// GNU grep reads it.
	///
	/// Without case each other character also matches its [`counterparts`],
	/// and a class every case of its letters ([`ascii_letter_cases`]): there
	/// the matchers fold no case of their own, as Unicode's case folding
	/// matches more than GNU grep (`k` and the Kelvin sign).
	fn finish<'a>(&self, pattern: std::borrow::Cow<'a, str>) -> std::borrow::Cow<'a, str> {
		if !self.ignore_case && !pattern.chars().any(|c| self.byte(c).is_some()) {
			return pattern;
		}
		// A pattern the parser refuses is left as it is: the engine's parser,
		// with the same settings, refuses it too, and the search with it.
		let parsed = ast::parse::ParserBuilder::new().nest_limit(TRANSLATED_NEST_LIMIT).build().parse(&pattern);
		let Ok(mut tree) = parsed else {
			return pattern;
		};
		// What comes before a pattern is not known: a match starts anywhere.
		self.read_bytes(&mut tree, false);
		let mut written = String::with_capacity(pattern.len() * 2);
		let _ = ast::print::Printer::new().print(&tree, &mut written);
		std::borrow::Cow::Owned(written)
	}

	/// Writes each stand-in of `tree`, and without case each character's
	/// counterparts, as [`Self::finish`] reads them: `after_character` where
	/// every match of what comes before `tree` ends a whole character
	/// ([`Self::ends_character`]).
	fn read_bytes(&self, tree: &mut Ast, after_character: bool) {
		if self.by_characters && self.node_byte(tree).is_some() {
			// A stand-in alone, as under a repetition: a sequence of one, in a
			// group, as its reading may be more than one node.
			let span = *tree.span();
			let mut nodes = vec![std::mem::replace(tree, Ast::empty(span))];
			self.read_sequence(&mut nodes, after_character);
			*tree = Ast::group(ast::Group {
				span,
				kind: ast::GroupKind::NonCapturing(ast::Flags { span, items: vec![] }),
				ast: Box::new(Ast::concat(ast::Concat { span, asts: nodes })),
			});
			return;
		}
		match tree {
			Ast::Literal(literal) => {
				let (span, c) = (literal.span, literal.c);
				if let Some(byte) = self.byte(c) {
					*tree = byte_literal(span, byte);
				} else if self.ignore_case {
					let literal = ast::ClassSetItem::Literal(ast::Literal::clone(literal));
					let item = with_counterparts(span, literal, c..=c, false);
					if matches!(item, ast::ClassSetItem::Union(_)) {
						*tree = Ast::class_bracketed(ast::ClassBracketed {
							span,
							negated: false,
							kind: ast::ClassSet::Item(item),
						});
					}
				}
			},
			Ast::ClassBracketed(class) => self.read_class_bytes(class),
			Ast::Repetition(repetition) => {
				// A node that repeats also comes after its own match.
				let (_, most) = repetition_bounds(&repetition.op);
				let after = after_character
					&& (most.is_some_and(|most| most <= 1) || self.ends_character(&repetition.ast, true));
				self.read_bytes(&mut repetition.ast, after);
			},
			Ast::Group(group) => self.read_bytes(&mut group.ast, after_character),
			Ast::Alternation(alternation) => {
				alternation.asts.iter_mut().for_each(|ast| self.read_bytes(ast, after_character));
			},
			Ast::Concat(concat) if self.by_characters => self.read_sequence(&mut concat.asts, after_character),
			// Read apart from characters, a stand-in is its byte wherever it is.
			Ast::Concat(concat) => concat.asts.iter_mut().for_each(|ast| self.read_bytes(ast, false)),
			_ => {},
		}
	}

	/// The byte a node of a translation stands in for.
	fn node_byte(&self, node: &Ast) -> Option<u8> {
		match node {
			Ast::Literal(literal) => self.byte(literal.c),
			_ => None,
		}
	}

	/// Whether every match of `node` ends a whole character, or the start of
	/// a line, where `after_character` says whether every match of what
	/// comes before it does: so that a byte after it starts no part of one.
	/// A stand-in counts as one, as [`Self::read_run`] reads a byte after it.
	/// A word assertion, as a group, passes on what came before it.
	fn ends_character(&self, node: &Ast, after_character: bool) -> bool {
		match node {
			Ast::Literal(_) | Ast::Dot(_) | Ast::ClassPerl(_) | Ast::ClassUnicode(_) | Ast::ClassBracketed(_) => true,
			Ast::Assertion(assertion) => match &assertion.kind {
				ast::AssertionKind::StartLine | ast::AssertionKind::StartText => true,
				kind if is_word_edge(kind) => after_character,
				_ => false,
			},
			Ast::Empty(_) | Ast::Flags(_) => after_character,
			Ast::Group(group) => self.ends_character(&group.ast, after_character),
			Ast::Repetition(repetition) => {
				// Each match after the first comes after the one before it:
				// it ends as the first does.
				let once = self.ends_character(&repetition.ast, after_character);
				let (fewest, _) = repetition_bounds(&repetition.op);
				once && (fewest > 0 || after_character)
			},
			Ast::Alternation(alternation) => {
				alternation.asts.iter().all(|ast| self.ends_character(ast, after_character))
			},
			Ast::Concat(concat) => {
				concat.asts.iter().fold(after_character, |after, ast| self.ends_character(ast, after))
			},
		}
	}

	/// Reads the stand-ins of the sequence `nodes` beside characters, a run of
	/// consecutive ones at a time ([`Self::read_run`]), and every other node as
	/// [`Self::read_bytes`] reads it, with `after_character` for what comes
	/// before the sequence.
	fn read_sequence(&self, nodes: &mut Vec<Ast>, after_character: bool) {
		let old = std::mem::take(nodes);
		let mut run: Vec<(ast::Span, u8)> = Vec::new();
		let mut run_after_character = false;
		// Whether every match of the nodes so far ends a whole character.
		let mut ends = after_character;
		for mut node in old {
			if let Some(byte) = self.node_byte(&node) {
				if run.is_empty() {
					run_after_character = ends;
				}
				run.push((*node.span(), byte));
				ends = true;
				continue;
			}
			if !run.is_empty() {
				self.read_run(nodes, &std::mem::take(&mut run), run_after_character, false);
			}
			let before = ends;
			ends = self.ends_character(&node, before);
			self.read_bytes(&mut node, before);
			nodes.push(node);
		}
		if !run.is_empty() {
			self.read_run(nodes, &run, run_after_character, true);
		}
	}

	/// Pushes onto `nodes` the reading beside characters of `run`, consecutive
	/// stand-ins: `after_character` where every match of what comes before it
	/// ends a whole character, and `last` where nothing follows it in its
	/// sequence.
	fn read_run(&self, nodes: &mut Vec<Ast>, run: &[(ast::Span, u8)], after_character: bool, last: bool) {
		let bytes: Vec<u8> = run.iter().map(|&(_, byte)| byte).collect();
		let mut at = 0;
		while at < run.len() {
			let (span, byte) = run[at];
			let prefix = utf8_prefix_len(&bytes[at..]);
			if prefix == 0 {
				// A byte no character begins with. One that can end one
				// (0x80 to 0xBF) matches it only as no part of a character:
				// it is, after a whole character or another such byte; else
				// the matcher tests the line there ([`no_part_of_character`]).
				if (0x80..=0xBF).contains(&byte) && at == 0 && !after_character {
					nodes.push(no_part_of_character(span));
				}
				nodes.push(byte_literal(span, byte));
				at += 1;
				continue;
			}
			nodes.extend(run[at..at + prefix].iter().map(|&(span, byte)| byte_literal(span, byte)));
			if self.ignore_case && last && at + prefix == run.len() {
				// Under `-i` the matcher tests the bytes after these
				// ([`ends_lead`]).
				nodes.push(lead_ended(span));
			}
			at += prefix;
		}
	}

	fn read_class_bytes(&self, class: &mut ast::ClassBracketed) {
		self.read_set_bytes(&mut class.kind);
		if holds_nothing(&class.kind) {
			// A list of bytes that are not UTF-8 alone holds no character, and
			// its negation every one.
			let span = class.span;
			let literal = |c| {
				Box::new(ast::ClassSet::Item(ast::ClassSetItem::Literal(char_literal(span, c))))
			};
			class.kind = if class.negated {
				ast::ClassSet::Item(ast::ClassSetItem::Range(ast::ClassSetRange {
					span,
					start: char_literal(span, '\0'),
					end: char_literal(span, char::MAX),
				}))
			} else {
				ast::ClassSet::BinaryOp(ast::ClassSetBinaryOp {
					span,
					kind: ast::ClassSetBinaryOpKind::Intersection,
					lhs: literal('a'),
					rhs: literal('b'),
				})
			};
			class.negated = false;
		}
	}

	fn read_set_bytes(&self, set: &mut ast::ClassSet) {
		match set {
			ast::ClassSet::Item(item) => self.read_item_bytes(item),
			ast::ClassSet::BinaryOp(op) => {
				self.read_set_bytes(&mut op.lhs);
				self.read_set_bytes(&mut op.rhs);
			},
		}
	}

	fn read_item_bytes(&self, item: &mut ast::ClassSetItem) {
		match item {
			ast::ClassSetItem::Literal(literal) => {
				let (span, c) = (literal.span, literal.c);
				if self.byte(c).is_some() {
					*item = ast::ClassSetItem::Empty(span);
				} else if self.ignore_case {
					*item = with_counterparts(span, item.clone(), c..=c, false);
				}
			},
			ast::ClassSetItem::Range(range) => {
				let (start, end) = (self.byte(range.start.c), self.byte(range.end.c));
				if start.is_none() && end.is_none() {
					if self.ignore_case {
						let (span, chars) = (range.span, range.start.c..=range.end.c);
						*item = with_counterparts(span, item.clone(), chars, self.fold_ranges);
					}
					return;
				}
				let first = start.map_or(range.start.c, char::from);
				let last = end.map_or(range.end.c, char::from);
				if self.ignore_case {
					let low = if start.is_some() { first } else { upper(first) };
					let high = if end.is_some() { last } else { upper(last) };
					if low <= high {
						let span = range.span;
						*item = upper_case_range(span, low, high);
						return;
					}
				}
				range.start = char_literal(range.start.span, first);
				range.end = char_literal(range.end.span, last);
			},
			ast::ClassSetItem::Ascii(ascii) if self.ignore_case && !ascii.negated => {
				let (span, cases) = (ascii.span, ascii_letter_cases(&ascii.kind));
				if !cases.is_empty() {
					let mut items = vec![item.clone()];
					items.extend(class_items(span, cases));
					*item = ast::ClassSetItem::Union(ast::ClassSetUnion { span, items });
				}
			},
			ast::ClassSetItem::Bracketed(class) => self.read_class_bytes(class),
			ast::ClassSetItem::Union(union) => {
				union.items.iter_mut().for_each(|item| self.read_item_bytes(item));
			},
			_ => {},
		}
	}
}

/// `pattern` with each stand-in of `stand_ins` read as its byte
/// ([`StandIns::finish`]); as it is where there are none.
fn read_back<'a>(stand_ins: Option<&StandIns>, pattern: std::borrow::Cow<'a, str>) -> std::borrow::Cow<'a, str> {
	let Some(stand_ins) = stand_ins else {
		return pattern;
	};
	stand_ins.finish(pattern)
}

/// `(?-u:\xHH)`: the byte `byte`, inside a character too.
fn byte_literal(span: ast::Span, byte: u8) -> Ast {
	let item = |kind| ast::FlagsItem { span, kind };
	Ast::group(ast::Group {
		span,
		kind: ast::GroupKind::NonCapturing(ast::Flags {
			span,
			items: vec![
				item(ast::FlagsItemKind::Negation),
				item(ast::FlagsItemKind::Flag(ast::Flag::Unicode)),
			],
		}),
		ast: Box::new(Ast::literal(ast::Literal {
			span,
			kind: ast::LiteralKind::HexFixed(ast::HexLiteralKind::X),
			c: char::from(byte),
		})),
	})
}

/// `\x{…}`: the character `c`.
fn char_literal(span: ast::Span, c: char) -> ast::Literal {
	ast::Literal { span, kind: ast::LiteralKind::HexBrace(ast::HexLiteralKind::X), c }
}

/// Whether `set` holds no item, once the stand-ins left it.
fn holds_nothing(set: &ast::ClassSet) -> bool {
	fn item_holds_nothing(item: &ast::ClassSetItem) -> bool {
		match item {
			ast::ClassSetItem::Empty(_) => true,
			ast::ClassSetItem::Union(union) => union.items.iter().all(item_holds_nothing),
			_ => false,
		}
	}
	matches!(set, ast::ClassSet::Item(item) if item_holds_nothing(item))
}

/// Whether a pattern holding `tree` makes GNU grep read its bytes beside
/// characters (see [`StandIns::by_characters`]).
fn reads_characters(tree: &Ast) -> bool {
	fn item_reads(item: &ast::ClassSetItem) -> bool {
		match item {
			ast::ClassSetItem::Empty(_) => false,
			ast::ClassSetItem::Literal(literal) => !literal.c.is_ascii(),
			ast::ClassSetItem::Bracketed(class) => class.negated || set_reads(&class.kind),
			ast::ClassSetItem::Union(union) => union.items.iter().any(item_reads),
			_ => true,
		}
	}
	fn set_reads(set: &ast::ClassSet) -> bool {
		match set {
			ast::ClassSet::Item(item) => item_reads(item),
			ast::ClassSet::BinaryOp(_) => true,
		}
	}
	match tree {
		Ast::ClassPerl(_) | Ast::ClassUnicode(_) => true,
		Ast::Assertion(assertion) => is_word_edge(&assertion.kind),
		Ast::ClassBracketed(class) => class.negated || set_reads(&class.kind),
		Ast::Repetition(repetition) => reads_characters(&repetition.ast),
		Ast::Group(group) => reads_characters(&group.ast),
		Ast::Alternation(alternation) => alternation.asts.iter().any(reads_characters),
		Ast::Concat(concat) => concat.asts.iter().any(reads_characters),
		_ => false,
	}
}

/// Whether `kind` is one of the word edges `\b`, `\B`, `\<` and `\>`.
fn is_word_edge(kind: &ast::AssertionKind) -> bool {
	use ast::AssertionKind as K;
	matches!(
		kind,
		K::WordBoundary
			| K::NotWordBoundary
			| K::WordBoundaryStart
			| K::WordBoundaryStartAngle
			| K::WordBoundaryStartHalf
			| K::WordBoundaryEnd
			| K::WordBoundaryEndAngle
			| K::WordBoundaryEndHalf
	)
}

/// The fewest and the most times `op` repeats its node, `None` for no most.
fn repetition_bounds(op: &ast::RepetitionOp) -> (u32, Option<u32>) {
	use ast::{RepetitionKind as K, RepetitionRange as R};
	match op.kind {
		K::ZeroOrOne => (0, Some(1)),
		K::ZeroOrMore => (0, None),
		K::OneOrMore => (1, None),
		K::Range(R::Exactly(n)) => (n, Some(n)),
		K::Range(R::AtLeast(n)) => (n, None),
		K::Range(R::Bounded(fewest, most)) => (fewest, Some(most)),
	}
}

/// How many of `bytes`, from the first, begin a UTF-8 character without
/// ending it: 0 where the first begins none.
fn utf8_prefix_len(bytes: &[u8]) -> usize {
	let mut len = 0;
	while len < bytes.len() && begins_character(&bytes[..=len]) {
		len += 1;
	}
	len
}

/// Whether `bytes` are the first bytes, not all, of some UTF-8 character.
fn begins_character(bytes: &[u8]) -> bool {
	let width = match bytes.first() {
		Some(0xC2..=0xDF) => 2,
		Some(0xE0..=0xEF) => 3,
		Some(0xF0..=0xF4) => 4,
		_ => return false,
	};
	if bytes.len() >= width {
		return false;
	}
	let second = match bytes[0] {
		0xE0 => 0xA0..=0xBF,
		0xED => 0x80..=0x9F,
		0xF0 => 0x90..=0xBF,
		0xF4 => 0x80..=0x8F,
		_ => 0x80..=0xBF,
	};
	bytes.get(1).is_none_or(|byte| second.contains(byte))
		&& bytes.iter().skip(2).all(|byte| (0x80..=0xBF).contains(byte))
}

/// Before a pattern byte from 0x80 to 0xBF: it matches the line's byte there
/// only where that byte is no part of a character, a zero-width test
/// ([`splits_char`]). Written as `(?-u:\b{end-half})`, which no other
/// translation in a UTF-8 locale holds: [`gnu_look_holds`] reads it as the
/// test, so the patterns that hold it are searched by [`ByteWords`] on every
/// line, and every other matcher reads it as holding, as it does before a
/// byte past ASCII.
fn no_part_of_character(span: ast::Span) -> Ast {
	ascii_half_edge(span, ast::AssertionKind::WordBoundaryEndHalf)
}

/// Under `-i`, after a lead byte and its continuations at the end of a
/// pattern: they match only where the line's bytes after them begin no
/// character, or begin one whose upper case begins with them, a zero-width
/// test ([`ends_lead`]). Written as `(?-u:\b{start-half})`, read as
/// [`no_part_of_character`] says, which holds after a byte past ASCII.
fn lead_ended(span: ast::Span) -> Ast {
	ascii_half_edge(span, ast::AssertionKind::WordBoundaryStartHalf)
}

/// `(?-u:\b{start-half})` or `(?-u:\b{end-half})`, the half word edge `kind`
/// of ASCII.
fn ascii_half_edge(span: ast::Span, kind: ast::AssertionKind) -> Ast {
	let item = |kind| ast::FlagsItem { span, kind };
	Ast::group(ast::Group {
		span,
		kind: ast::GroupKind::NonCapturing(ast::Flags {
			span,
			items: vec![
				item(ast::FlagsItemKind::Negation),
				item(ast::FlagsItemKind::Flag(ast::Flag::Unicode)),
			],
		}),
		ast: Box::new(Ast::assertion(ast::Assertion { span, kind })),
	})
}

/// `c`'s upper case in a UTF-8 locale, as GNU grep 3.11 reads it on glibc
/// 2.41: Unicode 16.0's simple upper-case mapping ([`UPPER_RUNS`]), or `c`
/// where it has none. `char::to_uppercase` would not do: it follows the
/// toolchain's newer Unicode, and its full mappings make `ß` two characters
/// where the locale keeps it, and `ᾀ` two where the locale gives `ᾈ`.
fn upper(c: char) -> char {
	mapped(&UPPER_RUNS, c)
}

/// `c`'s lower case in a UTF-8 locale, as [`upper`] gives its upper case:
/// Unicode 16.0's simple lower-case mapping ([`LOWER_RUNS`]), or `c`.
fn lower(c: char) -> char {
	mapped(&LOWER_RUNS, c)
}

/// The character that `runs` ([`UPPER_RUNS`] or [`LOWER_RUNS`]) map `c` to,
/// or `c` where no run holds it.
fn mapped(runs: &[(u32, u32, u32, i32)], c: char) -> char {
	let code = u32::from(c);
	let next = runs.partition_point(|&(first, ..)| first <= code);
	match next.checked_sub(1).and_then(|run| runs.get(run)) {
		Some(&(first, last, step, delta))
			if code <= last && (code - first).is_multiple_of(step) =>
		{
			code.checked_add_signed(delta).and_then(char::from_u32).unwrap_or(c)
		},
		_ => c,
	}
}

/// The bracket-expression items that hold the characters whose upper case
/// ([`upper`]) is from `low` to `high`.
fn upper_case_range(span: ast::Span, low: char, high: char) -> ast::ClassSetItem {
	let range = u32::from(low)..=u32::from(high);
	let holds = |c: char| range.contains(&u32::from(c));
	// Such a character is in the range, or is the lower case of a character
	// in it, or an unpaired lower-case letter (`UNPAIRED_LOWER`).
	let members: Vec<char> = range
		.clone()
		.filter_map(char::from_u32)
		.flat_map(|c| {
			let lowered = lower(c);
			[holds(upper(c)).then_some(c), (lowered != c && upper(lowered) == c).then_some(lowered)]
		})
		.flatten()
		.chain(UNPAIRED_LOWER.iter().filter(|&&(_, up)| holds(up)).map(|&(c, _)| c))
		.collect();
	ast::ClassSetItem::Union(ast::ClassSetUnion { span, items: class_items(span, members) })
}

/// The characters other than `c` that a `c` in the pattern matches without
/// case in a UTF-8 locale, as GNU grep matches them: `c`'s upper case
/// ([`upper`]), that one's lower case where the two are a pair, and the
/// [`UNPAIRED_LOWER`] letters of that upper case. So `s`, `S` and `ſ` match
/// each other; the Kelvin sign, its own upper case, matches only itself, as
/// its lower case `k` pairs with `K`; and `ᲀ` matches `В` and `в`, which do
/// not match it.
fn counterparts(c: char) -> impl Iterator<Item = char> {
	let up = upper(c);
	let low = lower(up);
	let pair = (low != up && upper(low) == up).then_some(low);
	let unpaired =
		UNPAIRED_LOWER.iter().filter(move |&&(_, of)| of == up).map(|&(letter, _)| letter);
	std::iter::once(up).chain(pair).chain(unpaired).filter(move |&other| other != c)
}

/// `item`, a member of a bracket expression that holds the characters
/// `chars`, with the [`counterparts`] of each beside it, and where `fold` the
/// characters Unicode's simple case folding puts beside them (the Kelvin sign
/// beside `k`, `ſ` beside `s`).
fn with_counterparts(
	span: ast::Span,
	item: ast::ClassSetItem,
	chars: RangeInclusive<char>,
	fold: bool,
) -> ast::ClassSetItem {
	let mut others: Vec<char> =
		chars.clone().flat_map(counterparts).filter(|c| !chars.contains(c)).collect();
	if fold {
		let mut folded =
			hir::ClassUnicode::new([hir::ClassUnicodeRange::new(*chars.start(), *chars.end())]);
		folded.case_fold_simple();
		others.extend(
			folded.iter().flat_map(|range| range.start()..=range.end()).filter(|c| !chars.contains(c)),
		);
	}
	if others.is_empty() {
		return item;
	}
	let mut items = vec![item];
	items.extend(class_items(span, others));
	ast::ClassSetItem::Union(ast::ClassSetUnion { span, items })
}

/// The letters that the ASCII class `kind` lacks and that GNU grep's class
/// of letters holds without case: the other case of each of its letters,
/// Unicode's simple case folding of them (the Kelvin sign for `k`, `ſ` for
/// `s`) and their [`counterparts`] (`ı` for `i`). Without case `[:upper:]`
/// and `[:lower:]` hold every letter, as in GNU grep.
fn ascii_letter_cases(kind: &ast::ClassAsciiKind) -> Vec<char> {
	use ast::ClassAsciiKind as Kind;

	let holds: fn(&u8) -> bool = match kind {
		Kind::Lower => u8::is_ascii_lowercase,
		Kind::Upper => u8::is_ascii_uppercase,
		Kind::Xdigit => u8::is_ascii_hexdigit,
		Kind::Alnum | Kind::Alpha | Kind::Ascii | Kind::Graph | Kind::Print | Kind::Word => {
			u8::is_ascii_alphabetic
		},
		Kind::Blank | Kind::Cntrl | Kind::Digit | Kind::Punct | Kind::Space => return Vec::new(),
	};
	let letters: Vec<char> = (b'A'..=b'z')
		.filter(|byte| byte.is_ascii_alphabetic() && holds(byte))
		.map(char::from)
		.collect();
	let mut folded =
		hir::ClassUnicode::new(letters.iter().map(|&c| hir::ClassUnicodeRange::new(c, c)));
	folded.case_fold_simple();
	folded
		.iter()
		.flat_map(|range| range.start()..=range.end())
		.chain(letters.iter().copied().flat_map(counterparts))
		.filter(|c| !letters.contains(c))
		.collect()
}

/// The bracket-expression items that hold `members`: a range for each run of
/// them.
fn class_items(span: ast::Span, mut members: Vec<char>) -> Vec<ast::ClassSetItem> {
	members.sort_unstable();
	members.dedup();
	let mut items = Vec::new();
	let mut members = members.into_iter().peekable();
	while let Some(first) = members.next() {
		let mut last = first;
		while let Some(&next) = members.peek()
			&& u32::from(next) == u32::from(last) + 1
		{
			last = next;
			members.next();
		}
		items.push(ast::ClassSetItem::Range(ast::ClassSetRange {
			span,
			start: char_literal(span, first),
			end: char_literal(span, last),
		}));
	}
	items
}

/// `pattern`'s bytes in PCRE2's syntax for a matcher without UTF (where each
/// byte is a character), where PCRE2 reads each byte as a character: the
/// builder takes text, so each byte outside ASCII is written `\x{..}`. A byte
/// after a backslash is itself; the byte after `\c` is its operand, kept for
/// PCRE2 to refuse; and in `\Q…\E` the quoting stops around the escape.
/// Inside a comment `(?#…)` a `\Q` opens no quote: the comment, up to its
/// first `)`, is copied as it is, as PCRE2 skips it (`(?#\Q)\xff|a` matches
/// `a`, as GNU grep 3.11 does). A `(?#` inside a bracket expression is no
/// comment; there `]` as the first member, after any `^`, and a `[:name:]`
/// do not close the expression.
fn perl_bytes(pattern: &[u8]) -> String {
	use std::fmt::Write as _;

	let mut written = String::with_capacity(pattern.len() * 2);
	let mut quoted = false;
	let mut in_class = false;
	let mut rest = pattern;
	while let [byte, tail @ ..] = rest {
		rest = tail;
		match (byte, rest) {
			(b'\\', [b'E', tail @ ..]) if quoted => {
				quoted = false;
				written.push_str(r"\E");
				rest = tail;
			},
			(&byte, _) if quoted => {
				if byte.is_ascii() {
					written.push(char::from(byte));
				} else {
					let _ = write!(written, r"\E\x{{{byte:02x}}}\Q");
				}
			},
			(b'(', [b'?', b'#', body @ ..]) if !in_class => {
				// The first `)` ends the comment, even after a backslash.
				let comment = body.split_inclusive(|&b| b == b')').next().unwrap_or_default();
				written.push_str("(?#");
				written.extend(comment.iter().copied().map(char::from));
				rest = &body[comment.len()..];
			},
			(b'[', _) if !in_class => {
				in_class = true;
				written.push('[');
				// `]` is a member as the first one, also after `^`.
				for first in [b'^', b']'] {
					if let [next, tail @ ..] = rest
						&& *next == first
					{
						written.push(char::from(first));
						rest = tail;
					}
				}
			},
			(b'[', [b':', name @ ..]) if in_class => {
				// A `[:name:]` does not close the expression.
				let length = name
					.iter()
					.take_while(|&&b| b.is_ascii_alphabetic() || matches!(b, b'^' | b'<' | b'>'))
					.count();
				if name[length..].starts_with(b":]") {
					written.push_str("[:");
					written.extend(name[..length + 2].iter().copied().map(char::from));
					rest = &name[length + 2..];
				} else {
					written.push('[');
				}
			},
			(b']', _) if in_class => {
				in_class = false;
				written.push(']');
			},
			(b'\\', [b'Q', tail @ ..]) => {
				quoted = true;
				written.push_str(r"\Q");
				rest = tail;
			},
			(b'\\', [b'c', operand, tail @ ..]) => {
				written.push_str(r"\c");
				written.push(char::from(*operand));
				rest = tail;
			},
			(b'\\', [next, tail @ ..]) if !next.is_ascii() => {
				let _ = write!(written, r"\x{{{next:02x}}}");
				rest = tail;
			},
			(b'\\', [next, tail @ ..]) => {
				written.push('\\');
				written.push(char::from(*next));
				rest = tail;
			},
			(&byte, _) if byte.is_ascii() => written.push(char::from(byte)),
			(&byte, _) => {
				let _ = write!(written, r"\x{{{byte:02x}}}");
			},
		}
	}
	written
}

/// Whether `pattern`, of `mode`, holds what GNU grep reads otherwise than the
/// byte reading does. In a byte locale with letters outside ASCII, whose case
/// table is `ascii_case` ([`crate::locale::SingleByte::Words`]), that is what
/// it reads by the locale's collation or ctype: a range, a class or an
/// equivalence class in a negated bracket expression (`[^a-z]`,
/// `[^[:alpha:]]`, `[^[=a=]]`), a range with an end outside ASCII
/// (`[\xaa-\xe9]`), `\W`, the negated word class, and, under `-i`
/// (`ignore_case`, unless a Perl pattern opens with a reset of its options)
/// or a Perl pattern's `(?i)`, a negated bracket expression that holds a byte
/// whose case partners in the locale are not ASCII's, or a Perl range with
/// one between its ends (`[^\xe9]`; in tr_TR.ISO-8859-9 `[^i]` and `-P
/// '[^h-j]'`). A Perl pattern's range is read by the values of its ends there,
/// as the byte reading reads it (`-P '[^a-z]'` holds `\xe1`), so in one it is
/// otherwise the classes alone, and a negated class (`[[:^alpha:]]`) too. It
/// is also a `\` in a Perl pattern's bracket expression where the locale has
/// letters, which the engine is given as written and reads as an escape, as
/// it reads one outside: `[\W]` as `\W`. An ERE's bracket is written with its
/// `\` as a member ([`bre::ere_to_rust`]), as GNU grep reads it, where each
/// byte is a character ([`bre::OpenBracket::Escaped`]). In a BRE or an ERE
/// where the locale has letters it is also `\b`, `\B`, `\<` or `\>` in a
/// pattern that holds a byte outside ASCII: the engine's word edges are
/// ASCII's, where GNU grep takes the locale's letters for word characters,
/// so in de_DE.ISO-8859-1 GNU grep's `\xe9\B` matches no `\xe9`, and the byte
/// reading's does.
fn reads_a_class_by_the_locale(
	pattern: &[u8],
	mode: MatchMode,
	ignore_case: bool,
	ascii_case: Option<&[bool; 256]>,
) -> bool {
	let words = ascii_case.is_some();
	let posix = mode != MatchMode::Perl;
	let caseless = (ignore_case && (posix || !opens_with_a_reset(pattern)))
		|| (!posix && turns_caseless_on(pattern));
	let mut at = 0;
	while at < pattern.len() {
		match pattern[at] {
			b'\\' => {
				if words && pattern.get(at + 1) == Some(&b'W') {
					return true;
				}
				if words
					&& posix
					&& matches!(pattern.get(at + 1), Some(b'b' | b'B' | b'<' | b'>'))
					&& pattern.iter().any(|&byte| byte >= 0x80)
				{
					return true;
				}
				at += 2;
			},
			b'[' => {
				at += 1;
				let mut negated = pattern.get(at) == Some(&b'^');
				if negated {
					at += 1;
				}
				// A `]` first is a member of the expression, not its end.
				let first = at;
				let mut structured = false;
				while at < pattern.len() && (pattern[at] != b']' || at == first) {
					match pattern[at] {
						// `[:x:]`, `[.x.]` and `[=x=]` end at their own `]`, after
						// the one character that may be `]`.
						b'[' if matches!(pattern.get(at + 1), Some(b':' | b'.' | b'=')) => {
							let kind = pattern[at + 1];
							structured |= kind != b'.';
							negated |= kind == b':' && pattern.get(at + 2) == Some(&b'^');
							at += 3;
							while at < pattern.len() && !(pattern[at] == b']' && pattern[at - 1] == kind) {
								at += 1;
							}
							at += 1;
						},
						// A Perl pattern's bracket goes to the engine as written,
						// which reads \W there as it reads it outside one.
						b'\\' if !posix => return true,
						b'-' if posix && at > first && pattern.get(at + 1).is_some_and(|&next| next != b']') => {
							if words && (pattern[at - 1] >= 0x80 || pattern[at + 1] >= 0x80) {
								return true;
							}
							structured = true;
							at += 1;
						},
						_ => at += 1,
					}
				}
				if let Some(ascii_case) = ascii_case
					&& negated
					&& (structured || (caseless && folds_otherwise(&pattern[first..at.min(pattern.len())], ascii_case)))
				{
					return true;
				}
				at += 1;
			},
			_ => at += 1,
		}
	}
	false
}

/// Whether a Perl pattern turns caseless matching on inline, as `(?i)`,
/// `(?si:` and `(?^i)` do.
fn turns_caseless_on(pattern: &[u8]) -> bool {
	pattern.windows(2).enumerate().any(|(at, pair)| {
		pair == b"(?"
			&& pattern[at + 2..]
				.iter()
				.take_while(|&&byte| byte.is_ascii_alphabetic() || byte == b'^')
				.any(|&byte| byte == b'i')
	})
}

/// Whether a Perl pattern opens with an option setting that resets the
/// options and does not turn caseless matching on after the reset, as `(?^)`
/// and `(?^s)` do, so that `-i` no longer makes it caseless. A group that
/// resets them, `(?^:x)`, does so only up to its `)`, and a `^` in any other
/// group (`(?!^)`, `(?<n>^a)`, `(?#^)`) is no reset.
fn opens_with_a_reset(pattern: &[u8]) -> bool {
	let Some(rest) = pattern.strip_prefix(b"(?^") else {
		return false;
	};
	let flags = rest.iter().take_while(|byte| byte.is_ascii_alphabetic()).count();
	rest.get(flags) == Some(&b')') && !rest[..flags].contains(&b'i')
}

/// Whether the members of a bracket expression (its body after any `^`) hold
/// a byte whose case partners are not ASCII's in `ascii_case`, or a range
/// with such a value between its ends.
fn folds_otherwise(members: &[u8], ascii_case: &[bool; 256]) -> bool {
	members.iter().enumerate().any(|(at, &byte)| {
		!ascii_case[usize::from(byte)]
			|| (byte == b'-'
				&& at > 0
				&& members
					.get(at + 1)
					.is_some_and(|&end| (members[at - 1]..=end).any(|value| !ascii_case[usize::from(value)])))
	})
}

/// `pattern`, in the `regex` crate's syntax, as GNU grep reads it in the
/// shell's locale, UTF-8 where `utf8`: there under `-i` folding case as glibc
/// does ([`bre::case_as_glibc`], which reads the class names); and outside one
/// as [`for_locale`] writes it for `unicode`, a byte to a character where the
/// locale is single-byte. In a UTF-8 locale its letter classes are glibc's
/// where [`bre::utf8_letter_classes`] rewrites them, under
/// [`UTF8_ALPHA_SIZE_LIMIT`].
fn read_in_locale(
	pattern: std::borrow::Cow<'_, str>,
	utf8: bool,
	unicode: bool,
	ignore_case: bool,
) -> std::borrow::Cow<'_, str> {
	if utf8 { bre::case_as_glibc(pattern, ignore_case) } else { for_locale(pattern, unicode) }
}

/// The letter classes of `pattern` in a UTF-8 locale: glibc's where `glibc`
/// ([`bre::utf8_letter_classes`]), else `[:alpha:]` alone as the Unicode
/// letters ([`alpha_by_locale`]).
fn letters_in_locale(
	pattern: std::borrow::Cow<'_, str>,
	glibc: bool,
	ignore_case: bool,
) -> std::borrow::Cow<'_, str> {
	if glibc { bre::utf8_letter_classes(pattern, ignore_case) } else { alpha_by_locale(pattern) }
}

/// The readings of the letter classes ([`letters_in_locale`]) a search tries
/// under [`UTF8_ALPHA_SIZE_LIMIT`], in order: glibc's where `glibc`, and then,
/// where a pattern holds `[:alpha:]`, `[:alpha:]` alone as the Unicode
/// letters, which is smaller; elsewhere that one alone. Each is tried only
/// where the one before it was over the bound.
fn letter_readings<P: AsRef<str>>(glibc: bool, patterns: &[P]) -> &'static [bool] {
	match (glibc, patterns.iter().any(|pattern| pattern.as_ref().contains("[:alpha:]"))) {
		(false, _) => &[false],
		(true, true) => &[true, false],
		(true, false) => &[true],
	}
}

/// `pattern`, a `-P` pattern, as GNU grep 3.11 reads it in a UTF-8 locale
/// (`utf8`): PCRE2 runs with its Unicode properties there, and `\d` holds the
/// ASCII digits alone, so `٣` is no `\d` while `\p{Nd}` holds it. PCRE2's
/// option for that (`PCRE2_EXTRA_ASCII_BSD`, which `(?aD)` sets) has no setter
/// in `grep-pcre2` or the `pcre2` crate, and `grep-pcre2` writes the start of
/// the pattern string, so the option is written inline, at the start of each
/// pattern's group. A pattern whose own `)` closes that group takes what
/// follows out of its scope: `printf '٣\n' | grep -Pcw 'x)|(\d'` counts 1
/// here, as before this option, where GNU grep counts 0.
fn perl_ascii_digits(pattern: &str, utf8: bool) -> std::borrow::Cow<'_, str> {
	if utf8 { format!("(?aD){pattern}").into() } else { pattern.into() }
}

/// What GNU grep 3.11 prints for a `-P` pattern that PCRE2 refuses: PCRE2's
/// own message, without the offset `grep-pcre2` writes before it. The builder
/// closes each pattern in a group, so where `pattern` ends in a `\` or a `\c`
/// that escapes nothing, PCRE2 takes the group's `)` for the escaped character
/// and finds the group or a bracket expression unclosed.
/// GNU grep 3.11 says the escape is at the pattern's end (`-P '\'` gives
/// `\ at end of pattern`), but under `-w` (`word`) it gives the message this
/// builder's group gives: `-wP '\'` gives `missing closing parenthesis`
/// (measured).
fn perl_error(pattern: Option<&[u8]>, word: bool, error: &grep_pcre2::Error) -> String {
	let text = error.to_string();
	let message = text
		.strip_prefix("PCRE2: error compiling pattern")
		.and_then(|rest| {
			let rest = rest
				.strip_prefix(" at offset ")
				.map_or(rest, |rest| rest.trim_start_matches(|c: char| c.is_ascii_digit()));
			rest.strip_prefix(": ")
		})
		.unwrap_or(&text);
	if matches!(message, "missing closing parenthesis" | "missing terminating ] for character class")
		&& !word
		&& let Some(PatternEnd::Escape(escape)) = pattern.map(pattern_end)
	{
		return format!("{escape} at end of pattern");
	}
	message.to_owned()
}

/// How a `-P` pattern ends ([`pattern_end`]).
#[derive(Clone, Copy, PartialEq, Eq)]
enum PatternEnd {
	/// In an escape with nothing after it to escape: `\`, or `\c` without its
	/// operand.
	Escape(&'static str),
	/// Inside a `\Q` that no `\E` closes.
	Quoted,
	/// Otherwise.
	Plain,
}

/// How `pattern`, a `-P` pattern, ends. Between `\Q` and `\E` a `\` is itself.
fn pattern_end(pattern: &[u8]) -> PatternEnd {
	let mut quoted = false;
	let mut rest = pattern;
	while let [byte, tail @ ..] = rest {
		rest = match (quoted, *byte, tail) {
			(true, b'\\', [b'E', after @ ..]) => {
				quoted = false;
				after
			},
			(false, b'\\', []) => return PatternEnd::Escape("\\"),
			(false, b'\\', [b'c']) => return PatternEnd::Escape("\\c"),
			(false, b'\\', [b'Q', after @ ..]) => {
				quoted = true;
				after
			},
			(false, b'\\', [b'c', _, after @ ..] | [_, after @ ..]) => after,
			_ => tail,
		};
	}
	if quoted {
		PatternEnd::Quoted
	} else {
		PatternEnd::Plain
	}
}

/// PCRE2's message for `pattern`, which is not UTF-8, as GNU grep 3.11 prints
/// it in a UTF-8 locale: the message `pcre2_compile` gives for the pattern
/// alone in UTF mode. Measured: `\xe9`, `\c\xe9` and `\Q\xe9` each give
/// `UTF-8 error: 2 bytes missing at end`, in GNU grep 3.11 and here. Under
/// `-w` (`word`) it is the message for the pattern as this builder writes it
/// there, with `(?<!\w)(?:(?:` before it and `))(?!\w)` after it. That is GNU
/// grep 3.11's message on every measured row: `-wP '\xe9'` gives `UTF-8
/// error: byte 2 top bits not 0x80`, and so does `-wP '\xfc'`.
fn perl_utf8_error(pattern: &[u8], word: bool) -> String {
	let refused = || "-P supports only UTF-8 patterns in a UTF-8 locale".to_owned();
	let checked: std::borrow::Cow<'_, [u8]> = if word {
		[&br"(?<!\w)(?:(?:"[..], pattern, br"))(?!\w)"].concat().into()
	} else {
		pattern.into()
	};
	let mut code: libc::c_int = 0;
	let mut offset: usize = 0;
	// SAFETY: the pointer and length describe `checked`, PCRE2 writes only to
	// `code` and `offset`, and a null context selects its defaults.
	let compiled = unsafe {
		pcre2_sys::pcre2_compile_8(
			checked.as_ptr(),
			checked.len(),
			pcre2_sys::PCRE2_UTF,
			&raw mut code,
			&raw mut offset,
			std::ptr::null_mut(),
		)
	};
	if !compiled.is_null() {
		// SAFETY: `compiled` is the code `pcre2_compile_8` returned, freed once.
		unsafe { pcre2_sys::pcre2_code_free_8(compiled) };
		return refused();
	}
	let mut message = [0_u8; 256];
	// SAFETY: PCRE2 writes at most `message.len()` bytes into `message`.
	let written =
		unsafe { pcre2_sys::pcre2_get_error_message_8(code, message.as_mut_ptr(), message.len()) };
	usize::try_from(written)
		.ok()
		.and_then(|written| message.get(..written))
		.map_or_else(refused, |text| String::from_utf8_lossy(text).into_owned())
}

/// The `regex` crate's matcher of the patterns that hold no back-reference,
/// which reads a line that is not UTF-8 with [`ByteWords`] where they hold a
/// word edge, beside [`Backrefs`] of the patterns that hold one, which the
/// `regex` crate cannot run. Of the two searches' matches, the one that
/// starts first is taken, and the longer one where both start at the same
/// place, as GNU grep takes the leftmost-longest match of the whole list.
/// Under `-o` a match on a line that `ByteWords` does not read is extended
/// by `longest` ([`build_longest`]).
#[derive(Clone)]
struct RustMatcher {
	/// `None` where every pattern holds a back-reference.
	regex:      Option<RegexMatcher>,
	words:      Option<ByteWords>,
	/// `None` where no pattern holds one.
	backrefs:   Option<Backrefs>,
	/// `None` where `-o` prints no match or no match can be longer than the
	/// `regex` crate's.
	longest:    Option<meta::Regex>,
	/// The byte that ends a line: `\n`, or NUL under `-z`.
	terminator: u8,
}

impl RustMatcher {
	/// The [`ByteWords`] that read `haystack`: where it is not UTF-8, and on
	/// every line where a pattern holds a test of the line's bytes.
	fn words_for(&self, haystack: &[u8]) -> Option<&ByteWords> {
		self.words.as_ref().filter(|words| words.every_line || std::str::from_utf8(haystack).is_err())
	}

	/// The `regex` crate's matcher where it reads every line, so that the
	/// searcher may hand it many lines at a time.
	fn regex_alone(&self) -> Option<&RegexMatcher> {
		self.regex.as_ref().filter(|_| self.words.is_none() && self.backrefs.is_none())
	}

	/// The back-reference search where its mandatory whole-line gate holds.
	/// Match iteration asks once, before advancing through the line.
	fn backrefs_for(&self, haystack: &[u8]) -> Option<&Backrefs> {
		self.backrefs.as_ref().filter(|backrefs| backrefs.allows_line(haystack))
	}

	/// The leftmost match at or after `at`: of the patterns that hold no
	/// back-reference, read by `words` where the line is one
	/// [`Self::words_for`] gives it to, else by the `regex` crate, beside
	/// [`Backrefs`] of the others; on a line `words` does not read, extended
	/// to the longest that starts there by `longest`.
	fn find_with(
		&self,
		words: Option<&ByteWords>,
		backrefs: Option<&Backrefs>,
		haystack: &[u8],
		at: usize,
	) -> Result<Option<grep_matcher::Match>, BackrefLimit> {
		let found = match (words, &self.regex) {
			(Some(words), _) => words.leftmost_longest(haystack, at),
			// The `regex` crate's matcher never fails.
			(None, Some(regex)) => regex.find_at(haystack, at).ok().flatten(),
			(None, None) => None,
		};
		let found = match backrefs {
			None => found,
			Some(backrefs) => {
				// Only a match that starts no later than the `regex` crate's
				// can be the leftmost.
				let last = found.map_or(haystack.len(), |found| found.start());
				match (found, backrefs.find_in_allowed_line(haystack, at, last, true)?) {
					(Some(found), Some(other)) if other.start() == found.start() => {
						Some(if other.end() > found.end() { other } else { found })
					},
					(found, other) => other.or(found),
				}
			},
		};
		let (Some(first), Some(longest), None) = (found, &self.longest, words) else {
			return Ok(found);
		};
		let input =
			regex_automata::Input::new(haystack).range(first.start()..).anchored(Anchored::Yes);
		Ok(Some(match longest.search(&input) {
			Some(last) if last.end() > first.end() => first.with_end(last.end()),
			_ => first,
		}))
	}
}

impl Matcher for RustMatcher {
	type Captures = NoCaptures;
	type Error = BackrefLimit;

	fn find_at(
		&self,
		haystack: &[u8],
		at: usize,
	) -> Result<Option<grep_matcher::Match>, BackrefLimit> {
		self.find_with(self.words_for(haystack), self.backrefs_for(haystack), haystack, at)
	}

	fn new_captures(&self) -> Result<NoCaptures, BackrefLimit> {
		Ok(NoCaptures::new())
	}

	// Choosing a line needs only where some match ends: `ByteWords`' first
	// pass.
	fn shortest_match_at(&self, haystack: &[u8], at: usize) -> Result<Option<usize>, BackrefLimit> {
		let found = match (self.words_for(haystack), &self.regex) {
			(Some(words), _) => words.match_end(haystack, at),
			(None, Some(regex)) => regex.shortest_match_at(haystack, at)?,
			(None, None) => None,
		};
		match self.backrefs_for(haystack) {
			Some(backrefs) if found.is_none() => {
				Ok(backrefs.find_in_allowed_line(haystack, at, haystack.len(), false)?.map(|found| found.end()))
			},
			_ => Ok(found),
		}
	}

	// The line is checked for UTF-8 once, not again for each match.
	fn try_find_iter_at<F, E>(
		&self,
		haystack: &[u8],
		at: usize,
		mut matched: F,
	) -> Result<Result<(), E>, BackrefLimit>
	where
		F: FnMut(grep_matcher::Match) -> Result<bool, E>,
	{
		let words = self.words_for(haystack);
		let backrefs = self.backrefs_for(haystack);
		if let (None, Some(regex), None, None) = (words, &self.regex, backrefs, &self.longest)
		{
			return Ok(regex.try_find_iter_at(haystack, at, matched)?);
		}
		// The steps of `Matcher::try_find_iter_at`: past an empty match by
		// one byte, and no empty match right after a match.
		let (mut at, mut last_end) = (at, None);
		while at <= haystack.len() {
			let Some(found) = self.find_with(words, backrefs, haystack, at)? else {
				break;
			};
			if found.is_empty() {
				at = found.end() + 1;
				if Some(found.end()) == last_end {
					continue;
				}
			} else {
				at = found.end();
			}
			last_end = Some(found.end());
			match matched(found) {
				Ok(true) => {},
				Ok(false) => return Ok(Ok(())),
				Err(error) => return Ok(Err(error)),
			}
		}
		Ok(Ok(()))
	}

	// With `ByteWords` the searcher hands over one line at a time, so that a
	// line that is not UTF-8 is read on its own. With `Backrefs` it may hand
	// over many lines where the `regex` crate's matcher matches no line
	// terminator, and `find_candidate_line` reads each line `Backrefs` may
	// match on its own.
	fn non_matching_bytes(&self) -> Option<&ByteSet> {
		self.regex_alone().and_then(|regex| regex.non_matching_bytes())
	}

	fn line_terminator(&self) -> Option<LineTerminator> {
		if self.words.is_some() {
			return None;
		}
		if self.backrefs.is_none() {
			return self.regex.as_ref().and_then(|regex| regex.line_terminator());
		}
		let terminator = LineTerminator::byte(self.terminator);
		let reads_terminator = |regex: &RegexMatcher| {
			regex.line_terminator() != Some(terminator)
				&& !regex.non_matching_bytes().is_some_and(|bytes| bytes.contains(self.terminator))
		};
		(!self.regex.as_ref().is_some_and(reads_terminator)).then_some(terminator)
	}

	fn find_candidate_line(&self, haystack: &[u8]) -> Result<Option<LineMatchKind>, BackrefLimit> {
		if let Some(regex) = self.regex_alone() {
			return Ok(regex.find_candidate_line(haystack)?);
		}
		let (None, Some(backrefs)) = (&self.words, &self.backrefs) else {
			return Ok(self.shortest_match(haystack)?.map(LineMatchKind::Candidate));
		};
		let terminator = self.terminator;
		let Some(regex) = &self.regex else {
			let line = backrefs.first_line(haystack, 0, haystack.len(), terminator)?;
			return Ok(line.map(LineMatchKind::Confirmed));
		};
		// Both read the lines part by part, each part twice as long as the
		// last, and `Backrefs` only those before the `regex` crate's find, so
		// that neither reads far past the first line that either matches.
		let (mut read, mut part) = (0, CANDIDATE_PART);
		loop {
			let end = line_end(haystack, read + part, terminator);
			let found = match regex.find_candidate_line(&haystack[read..end])? {
				// An empty match where the part ends is the next line's.
				Some(LineMatchKind::Confirmed(at) | LineMatchKind::Candidate(at))
					if read + at == end && end < haystack.len() =>
				{
					None
				},
				Some(LineMatchKind::Confirmed(at)) => Some(LineMatchKind::Confirmed(read + at)),
				Some(LineMatchKind::Candidate(at)) => Some(LineMatchKind::Candidate(read + at)),
				None => None,
			};
			let before = match found {
				Some(LineMatchKind::Confirmed(at) | LineMatchKind::Candidate(at)) => {
					line_start(haystack, at, terminator)
				},
				None => end,
			};
			if let Some(line) = backrefs.first_line(haystack, read, before, terminator)? {
				return Ok(Some(LineMatchKind::Confirmed(line)));
			}
			if found.is_some() || end == haystack.len() {
				return Ok(found);
			}
			read = end;
			part *= 2;
		}
	}
}

/// The bytes of lines the `regex` crate's matcher first reads at once, in
/// [`RustMatcher::find_candidate_line`].
const CANDIDATE_PART: usize = 1 << 8;

/// Where the line that holds `at` starts, its lines ended by `terminator`.
fn line_start(haystack: &[u8], at: usize, terminator: u8) -> usize {
	memchr::memrchr(terminator, &haystack[..at]).map_or(0, |end| end + 1)
}

/// Where the line that holds `at` ends, past its `terminator`.
fn line_end(haystack: &[u8], at: usize, terminator: u8) -> usize {
	match haystack.get(at..) {
		Some(rest) => memchr::memchr(terminator, rest).map_or(haystack.len(), |end| at + end + 1),
		None => haystack.len(),
	}
}

/// GNU grep's word edges on a line that is not UTF-8, in a UTF-8 locale.
///
/// The `regex` crate takes a byte that is not UTF-8 for no word character,
/// and holds no `\B` beside one. GNU grep's `\<`, `\>`, `\b` and `\B` take
/// such a byte for the character of its value (0xFF is `ÿ`, a word
/// character; 0x80 none), and `-w`'s edges take it for no word character.
/// Such a line is searched with the patterns' automaton under those readings,
/// for GNU's leftmost-longest match. So is every line where a pattern holds a
/// test of the line's bytes beside a pattern byte ([`no_part_of_character`],
/// [`lead_ended`]), which only this search reads.
#[derive(Clone)]
struct ByteWords {
	nfa:        thompson::NFA,
	looks:      LookMatcher,
	/// The patterns with every word edge taken to hold: they match wherever
	/// the patterns can, so a line they reject has no match. `None` where they
	/// do not build within the engine's limits: the automaton then reads
	/// every line itself, more slowly.
	candidates: Option<meta::Regex>,
	/// Finds where one of the patterns' prefixes starts, where they have one:
	/// no match starts elsewhere.
	prefilter:  Option<Prefilter>,
	/// Whether a pattern holds a test of the line's bytes, so that this
	/// search reads every line.
	every_line: bool,
	/// The thread lists and stack of a search, kept for the next one.
	scratch:    Arc<Pool<Scratch, ScratchFn>>,
}

/// Makes the [`Scratch`] of a [`ByteWords`] search, sized for its automaton.
type ScratchFn = Box<dyn Fn() -> Scratch + Send + Sync>;

impl ByteWords {
	/// The reading of `patterns`, compiled as the `regex` crate's matcher
	/// compiles them under `-w` (`word`) and `-x` (`line`), with no case
	/// folding of its own ([`StandIns::finish`]); `None` where no word
	/// edge, and no test of the line's bytes, is read. Where the automaton
	/// does not build, the search is refused with the limit it went past:
	/// no other matcher reads these edges as GNU grep does.
	fn new<P: AsRef<str>>(patterns: &[P], word: bool, line: bool) -> Result<Option<Self>, String> {
		let word = word && !line;
		if patterns.is_empty()
			|| !(word || patterns.iter().any(|pattern| holds_word_assertion(pattern.as_ref())))
		{
			return Ok(None);
		}
		let alternation = patterns
			.iter()
			.map(|pattern| format!("(?:{})", pattern.as_ref()))
			.collect::<Vec<_>>()
			.join("|");
		let pattern = if line {
			format!("^(?:{alternation})$")
		} else if word {
			format!(r"\b{{start-half}}(?:{alternation})\b{{end-half}}")
		} else {
			alternation
		};
		let config = syntax::Config::new().utf8(false).nest_limit(TRANSLATED_NEST_LIMIT);
		let hir = syntax::parse_with(&pattern, &config).map_err(|error| innermost_cause(&error))?;
		let nfa = thompson::Compiler::new()
			.configure(
				thompson::Config::new().utf8(false).which_captures(thompson::WhichCaptures::None),
			)
			.build_from_hir(&hir)
			.map_err(|error| innermost_cause(&error))?;
		let candidates = meta::Regex::builder()
			.configure(
				meta::Regex::config()
					.utf8_empty(false)
					.which_captures(thompson::WhichCaptures::Implicit),
			)
			.build_from_hir(&without_word_edges(&hir))
			.ok();
		let prefilter = Prefilter::from_hir_prefix(MatchKind::LeftmostFirst, &hir);
		let looks = nfa.look_set_any();
		let every_line = looks.contains(Look::WordStartHalfAscii) || looks.contains(Look::WordEndHalfAscii);
		let states = nfa.states().len();
		let scratch: ScratchFn = Box::new(move || Scratch::new(states));
		Ok(Some(Self {
			nfa,
			looks: LookMatcher::new(),
			candidates,
			prefilter,
			every_line,
			scratch: Arc::new(Pool::new(scratch)),
		}))
	}

	/// The leftmost match at or after `at`, extended to the longest that
	/// starts there, as GNU grep takes it.
	fn leftmost_longest(&self, haystack: &[u8], at: usize) -> Option<grep_matcher::Match> {
		let mut scratch = self.scratch.get();
		let start = self.search(&mut scratch, haystack, at, true)?.start();
		self.search(&mut scratch, haystack, start, false)
	}

	/// The end of a match at or after `at`, not always the longest: enough to
	/// choose a line.
	fn match_end(&self, haystack: &[u8], at: usize) -> Option<usize> {
		self.search(&mut self.scratch.get(), haystack, at, true).map(|found| found.end())
	}

	/// Steps the automaton's threads together over `haystack` from `at`, each
	/// with the position its match started at. `unanchored`, a thread starts
	/// at each position until one matches, and the first match in the `regex`
	/// crate's priority is kept, once [`ByteWords::candidates`], where they
	/// built, find that a match can start at or after `at`; anchored, the
	/// threads start at `at` alone and the longest match is kept.
	fn search(
		&self,
		scratch: &mut Scratch,
		haystack: &[u8],
		at: usize,
		unanchored: bool,
	) -> Option<grep_matcher::Match> {
		if unanchored
			&& self.candidates.as_ref().is_some_and(|candidates| {
				!candidates.is_match(regex_automata::Input::new(haystack).span(at..haystack.len()))
			}) {
			return None;
		}
		let Scratch { current, next, stack } = scratch;
		current.clear();
		next.clear();
		let mut found = None;
		let mut position = at;
		while position <= haystack.len() {
			// With no thread live, the next match starts where a prefix does.
			if unanchored
				&& found.is_none()
				&& current.order.is_empty()
				&& let Some(prefilter) = &self.prefilter
			{
				match prefilter.find(haystack, Span::from(position..haystack.len())) {
					Some(prefix) => {
						// The states a dead thread reached here say nothing of
						// the new position.
						current.clear();
						position = prefix.start;
					},
					None => break,
				}
			}
			if position == at || (unanchored && found.is_none()) {
				if !splits_char(haystack, position) {
					let start = self.nfa.start_anchored();
					self.follow(current, stack, start, haystack, position, position);
				}
			} else if current.order.is_empty() {
				break;
			}
			let byte = haystack.get(position).copied();
			for &state in &current.order {
				let start = current.start[state.as_usize()];
				let target = match (self.nfa.state(state), byte) {
					(State::Match { .. }, _) => {
						found = Some(grep_matcher::Match::new(start, position));
						if unanchored {
							// The threads after this one have a lower priority.
							break;
						}
						None
					},
					(State::ByteRange { trans }, Some(byte)) => {
						trans.matches_byte(byte).then_some(trans.next)
					},
					(State::Sparse(sparse), Some(byte)) => sparse.matches_byte(byte),
					(State::Dense(dense), Some(byte)) => dense.matches_byte(byte),
					_ => None,
				};
				if let Some(target) = target {
					self.follow(next, stack, target, haystack, position + 1, start);
				}
			}
			std::mem::swap(current, next);
			next.clear();
			position += 1;
		}
		found
	}

	/// Adds to `threads` the states that `from` reaches at `at` without
	/// reading a byte, in priority order, for a match that started at `start`.
	/// `stack` is empty before and after.
	fn follow(
		&self,
		threads: &mut Threads,
		stack: &mut Vec<StateID>,
		from: StateID,
		haystack: &[u8],
		at: usize,
		start: usize,
	) {
		stack.push(from);
		while let Some(state) = stack.pop() {
			if !threads.visit(state, start) {
				continue;
			}
			match self.nfa.state(state) {
				State::Look { look, next } => {
					if gnu_look_holds(&self.looks, *look, haystack, at, true) {
						stack.push(*next);
					}
				},
				State::Union { alternates } => stack.extend(alternates.iter().rev()),
				State::BinaryUnion { alt1, alt2 } => stack.extend([*alt2, *alt1]),
				State::Capture { next, .. } => stack.push(*next),
				State::Fail => {},
				State::ByteRange { .. } | State::Sparse(_) | State::Dense(_) | State::Match { .. } => {
					threads.order.push(state);
				},
			}
		}
	}
}

/// Whether `look` holds at `at`, its word edges read as GNU grep reads them:
/// a byte that is not UTF-8 is the character of its value to `\<`, `\>`, `\b`
/// and `\B`, and no word character to `-w`'s edges. In a UTF-8 locale
/// (`utf8`) the half word edges of ASCII are the tests of the line's bytes
/// that only a pattern byte's translation writes ([`no_part_of_character`],
/// [`lead_ended`]). `looks` reads the others.
fn gnu_look_holds(looks: &LookMatcher, look: Look, haystack: &[u8], at: usize, utf8: bool) -> bool {
	let assertion = |unit: Option<Result<char, u8>>| {
		unit.is_some_and(|unit| is_word_character(unit.unwrap_or_else(char::from)))
	};
	let edge = |unit: Option<Result<char, u8>>| {
		unit.is_some_and(|unit| unit.is_ok_and(is_word_character))
	};
	// Each side is read only where the look needs it.
	let before = || unit_before(haystack, at);
	let after = || unit_after(haystack, at);
	match look {
		Look::WordUnicode => assertion(before()) != assertion(after()),
		Look::WordUnicodeNegate => assertion(before()) == assertion(after()),
		Look::WordStartUnicode => !assertion(before()) && assertion(after()),
		Look::WordEndUnicode => assertion(before()) && !assertion(after()),
		Look::WordStartHalfUnicode => !edge(before()),
		Look::WordEndHalfUnicode => !edge(after()),
		Look::WordEndHalfAscii if utf8 => !splits_char(haystack, at),
		Look::WordStartHalfAscii if utf8 => ends_lead(haystack, at),
		_ => looks.matches(look, haystack, at),
	}
}

impl Matcher for ByteWords {
	type Captures = NoCaptures;
	type Error = NoError;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<grep_matcher::Match>, NoError> {
		Ok(self.leftmost_longest(haystack, at))
	}

	fn new_captures(&self) -> Result<NoCaptures, NoError> {
		Ok(NoCaptures::new())
	}
}

/// What a [`ByteWords`] search works in, kept for the next search so that
/// none allocates: the threads at this position and at the next, and the
/// stack of [`ByteWords::follow`].
struct Scratch {
	current: Threads,
	next:    Threads,
	stack:   Vec<StateID>,
}

impl Scratch {
	fn new(states: usize) -> Self {
		Self { current: Threads::new(states), next: Threads::new(states), stack: Vec::new() }
	}
}

/// The states a [`ByteWords`] search holds at one position.
struct Threads {
	/// The states that read a byte or match, in priority order.
	order:   Vec<StateID>,
	/// The states reached at this position, forgotten for the next.
	visited: Vec<StateID>,
	seen:    Vec<bool>,
	/// Where the match of each reached state started.
	start:   Vec<usize>,
}

impl Threads {
	fn new(states: usize) -> Self {
		Self {
			order:   Vec::new(),
			visited: Vec::new(),
			seen:    vec![false; states],
			start:   vec![0; states],
		}
	}

	/// Marks `state` reached by a match that started at `start`; false if it
	/// was already.
	fn visit(&mut self, state: StateID, start: usize) -> bool {
		let index = state.as_usize();
		if self.seen[index] {
			return false;
		}
		self.seen[index] = true;
		self.start[index] = start;
		self.visited.push(state);
		true
	}

	fn clear(&mut self) {
		for state in self.visited.drain(..) {
			self.seen[state.as_usize()] = false;
		}
		self.order.clear();
	}
}

/// GNU grep's search of the patterns that hold a back-reference, which the
/// `regex` crate cannot run: a backtracking search of their automaton, for
/// GNU's leftmost-longest match.
///
/// Each pattern numbers its own groups. A back-reference, the group that
/// [`name_back_references`] wrote for it, matches the text its group last
/// matched, under `-i` in either case by the locale's rules, and nothing
/// while its group has matched nothing. A line is read as the locale reads
/// it: a byte to a character in the C locale, and in a UTF-8 locale with the
/// word edges [`ByteWords`] reads beside a byte that is not UTF-8. A search
/// tries a match only where the line's byte can start one, and is bounded in
/// steps ([`BACKREF_STEPS`]); one that goes past its bound is refused
/// ([`BackrefLimit`]).
#[derive(Clone)]
struct Backrefs {
	nfa:         thompson::NFA,
	looks:       LookMatcher,
	/// For the slot that opens a back-reference's group, the slot that opens
	/// the group it names.
	targets:     Arc<[Option<usize>]>,
	/// The bytes a match can start with, where none is empty
	/// ([`Backrefs::first_bytes`]).
	first_bytes: Option<ByteSet>,
	ignore_case: bool,
	utf8:        bool,
	/// The buffers of finished searches, for the next ones.
	caches:      Arc<parking_lot::Mutex<Vec<BackrefCache>>>,
	/// A superset of the patterns, with each back-reference as any text and
	/// each word edge taken to hold ([`back_references_as_any_text`]): a line
	/// it does not match has no match. `None` where it does not build.
	superset:    Option<meta::Regex>,
	/// The mandatory as-written range reading in a C/-i back-reference
	/// search. It gates the whole line, across all patterns and `-o` offsets.
	range_gate:  Option<meta::Regex>,
}

/// The steps one [`Backrefs`] search may take: this many, and
/// [`BACKREF_STEPS_PER_BYTE`] more for each byte of the line.
const BACKREF_STEPS: u64 = 1 << 24;
const BACKREF_STEPS_PER_BYTE: u64 = 1 << 10;

/// The size bound of a [`Backrefs`] automaton: `grep-regex`'s own.
const BACKREF_NFA_SIZE: usize = 100 << 20;

/// A line that a [`Backrefs`] search did not finish within its steps.
#[derive(Debug)]
struct BackrefLimit;

impl fmt::Display for BackrefLimit {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str("the search of a line with back-references took too many steps")
	}
}

impl From<NoError> for BackrefLimit {
	fn from(_: NoError) -> Self {
		unreachable!("the regex crate's matcher never fails")
	}
}

/// The innermost cause of a build's `error`, in one line, never the
/// wrapper's: the limit it went past, where it went past one (`exceed the
/// maximum number of nested parentheses/brackets (255)`).
fn innermost_cause(error: &dyn std::error::Error) -> String {
	let mut cause = error;
	while let Some(source) = cause.source() {
		cause = source;
	}
	let text = cause.to_string();
	let line = text.lines().map(str::trim).rfind(|line| !line.is_empty());
	line.unwrap_or_default().trim_start_matches("error: ").to_owned()
}

impl Backrefs {
	/// The search of `patterns`, as [`name_back_references`] wrote them and
	/// the locale (`utf8`) reads them, under `-w` (`word`), `-x` (`line`) and
	/// `-i`, with the automaton's own case folding where `fold`.
	fn new(
		patterns: &[String],
		groups: &[Vec<usize>],
		word: bool,
		line: bool,
		ignore_case: bool,
		fold: bool,
		utf8: bool,
		range_gates: Option<&[Option<String>]>,
	) -> Result<Self, String> {
		let wrap = |pattern: &str| {
			if line {
				format!("^(?:{pattern})$")
			} else if word {
				format!(r"\b{{start-half}}(?:{pattern})\b{{end-half}}")
			} else {
				pattern.to_owned()
			}
		};
		let wrapped: Vec<String> = patterns.iter().map(|pattern| wrap(pattern)).collect();
		// Where the patterns hold GNU's case counterparts (`fold` off), the
		// automaton's own case folding would widen them.
		let config = syntax::Config::new()
			.case_insensitive(fold)
			.unicode(utf8)
			.utf8(false)
			.nest_limit(TRANSLATED_NEST_LIMIT);
		// A whole-line regex of the patterns, a back-reference as any text.
		let any_text_regex = |hirs: &[Hir]| {
			let config = meta::Regex::config()
				.utf8_empty(false)
				.nfa_size_limit(Some(BACKREF_NFA_SIZE))
				.which_captures(thompson::WhichCaptures::Implicit);
			meta::Regex::builder().configure(config).build_many_from_hir(hirs)
		};
		// Unlike the superset, the range gate is part of matching. Refuse
		// when it cannot build; searching without it would select other lines.
		let range_gate = range_gates
			.map(|gates| {
				debug_assert_eq!(patterns.len(), gates.len());
				let hirs = gates
					.iter()
					.zip(&wrapped)
					.map(|(gate, wrapped)| {
						let rewrapped = gate.as_deref().filter(|_| word || line).map(wrap);
						let text = rewrapped.as_deref().or(gate.as_deref()).unwrap_or(wrapped.as_str());
						syntax::parse_with(text, &config)
							.map(|hir| back_references_as_any_text(&hir))
							.map_err(|error| innermost_cause(&error))
					})
					.collect::<Result<Vec<_>, _>>()?;
				any_text_regex(&hirs).map_err(|error| innermost_cause(&error))
			})
			.transpose()?;
		let nfa = thompson::Compiler::new()
			.syntax(config)
			.configure(
				thompson::Config::new()
					.utf8(false)
					.nfa_size_limit(Some(BACKREF_NFA_SIZE))
					.which_captures(thompson::WhichCaptures::All),
			)
			.build_many(&wrapped)
			.map_err(|error| innermost_cause(&error))?;
		let info = nfa.group_info();
		let mut targets = vec![None; info.slot_len()];
		for pid in nfa.patterns() {
			// The automaton leaves a back-reference's group that `{0}` repeats
			// with no name, like an original group, so `groups`
			// ([`name_back_references`]) tells the two apart.
			for (index, name) in info.pattern_names(pid).enumerate().skip(1) {
				let Some(number) = name.and_then(back_reference_number) else {
					continue;
				};
				let target = number.checked_sub(1).and_then(|number| groups[pid.as_usize()].get(number));
				match (info.slot(pid, index), target.and_then(|&group| info.slot(pid, group))) {
					(Some(slot), Some(target)) => targets[slot] = Some(target),
					_ => return Err(bre::BreError::InvalidBackReference.message().to_owned()),
				}
			}
		}
		let first_bytes = Self::first_bytes(&nfa, &targets);
		// Built once for the search, read the way the automaton reads the
		// patterns: the same letter classes, stand-ins and Unicode.
		let superset = wrapped
			.iter()
			.map(|pattern| {
				syntax::parse_with(pattern, &config)
					.map(|hir| without_word_edges(&back_references_as_any_text(&hir)))
			})
			.collect::<Result<Vec<_>, _>>()
			.ok()
			.and_then(|hirs| any_text_regex(&hirs).ok());
		Ok(Self {
			nfa,
			looks: LookMatcher::new(),
			targets: targets.into(),
			first_bytes,
			ignore_case,
			utf8,
			caches: Arc::default(),
			superset,
			range_gate,
		})
	}

	/// The bytes that a match of `nfa` can start with, or `None` where a
	/// match can be empty. Each look is taken to hold, and a back-reference
	/// reads nothing where a match starts: its group has matched nothing
	/// there, or the empty text.
	fn first_bytes(nfa: &thompson::NFA, targets: &[Option<usize>]) -> Option<ByteSet> {
		let mut bytes = ByteSet::empty();
		let mut seen = vec![false; nfa.states().len()];
		let mut stack = vec![nfa.start_anchored()];
		while let Some(state) = stack.pop() {
			if std::mem::replace(&mut seen[state.as_usize()], true) {
				continue;
			}
			match nfa.state(state) {
				State::ByteRange { trans } => bytes.add_all(trans.start, trans.end),
				State::Sparse(sparse) => {
					for trans in sparse.transitions.iter() {
						bytes.add_all(trans.start, trans.end);
					}
				},
				State::Dense(dense) => {
					for byte in (0..=u8::MAX).filter(|&byte| dense.matches_byte(byte).is_some()) {
						bytes.add(byte);
					}
				},
				State::Look { next, .. } => stack.push(*next),
				State::Union { alternates } => stack.extend(alternates.iter().copied()),
				State::BinaryUnion { alt1, alt2 } => stack.extend([*alt1, *alt2]),
				// A back-reference goes on past the byte its group holds.
				State::Capture { next, slot, .. } => {
					match (targets[slot.as_usize()], nfa.state(*next)) {
						(Some(_), State::ByteRange { trans }) => stack.push(trans.next),
						_ => stack.push(*next),
					}
				},
				State::Fail => {},
				State::Match { .. } => return None,
			}
		}
		Some(bytes)
	}

	/// Whether the mandatory range reading permits a search of this line.
	fn allows_line(&self, haystack: &[u8]) -> bool {
		self.range_gate.as_ref().is_none_or(|gate| gate.is_match(haystack))
	}

	/// The leftmost match that starts from `at` to `last`: the longest that
	/// starts there where `longest`, else the first one found.
	/// The caller has checked the mandatory gate on the whole line.
	fn find_in_allowed_line(
		&self,
		haystack: &[u8],
		at: usize,
		last: usize,
		longest: bool,
	) -> Result<Option<grep_matcher::Match>, BackrefLimit> {
		let mut starts = (at..=last).filter(|&start| self.can_start(haystack, start)).peekable();
		if starts.peek().is_none() {
			return Ok(None);
		}
		// A back-reference is replaced by any text in the superset, so a line
		// the superset does not match has no match, and the bounded search is
		// skipped: it could only run out of steps.
		let input = regex_automata::Input::new(haystack).range(at..);
		if self.superset.as_ref().is_some_and(|superset| !superset.is_match(input)) {
			return Ok(None);
		}
		let mut cache = self.caches.lock().pop().unwrap_or_else(|| BackrefCache {
			slots:   vec![None; self.targets.len()],
			entered: vec![(usize::MAX, 0); self.nfa.states().len()],
			stack:   Vec::new(),
		});
		let steps = u64::try_from(haystack.len()).map_or(u64::MAX, |len| {
			BACKREF_STEPS.saturating_add(len.saturating_mul(BACKREF_STEPS_PER_BYTE))
		});
		let mut search =
			BackrefSearch { backrefs: self, haystack, cache: &mut cache, steps, writes: 0 };
		let found = starts
			.find_map(|start| {
				search
					.run(start, longest)
					.transpose()
					.map(|end| end.map(|end| grep_matcher::Match::new(start, end)))
			})
			.transpose();
		search.unwind();
		self.caches.lock().push(cache);
		found
	}

	/// Whether a match can start at `start` of `haystack`: where the byte
	/// there is one that a match can start with, or anywhere where a match
	/// can be empty.
	fn can_start(&self, haystack: &[u8], start: usize) -> bool {
		match (&self.first_bytes, haystack.get(start)) {
			(None, _) => true,
			(Some(bytes), Some(&byte)) => bytes.contains(byte),
			(Some(_), None) => false,
		}
	}

	/// The start of the first line of `haystack` from `from` to `to` that
	/// holds a match, its lines ended by `terminator`. Each of `from` and
	/// `to` is where a line starts, or the end.
	fn first_line(
		&self,
		haystack: &[u8],
		from: usize,
		to: usize,
		terminator: u8,
	) -> Result<Option<usize>, BackrefLimit> {
		let mut at = from;
		while let Some(start) = (at..to).find(|&start| self.can_start(haystack, start)) {
			let line = line_start(haystack, start, terminator);
			let end = line_end(haystack, start, terminator);
			let text =
				haystack[line..end].strip_suffix(&[terminator]).unwrap_or(&haystack[line..end]);
			if self.allows_line(text) && self.find_in_allowed_line(text, 0, text.len(), false)?.is_some() {
				return Ok(Some(line));
			}
			at = end;
		}
		Ok(None)
	}

	/// Where the text `group` of `haystack` matches again at `at`: the same
	/// bytes, or under `-i` each character in either case by the locale's
	/// rules, where a byte that is not UTF-8 matches itself alone.
	fn same_text(
		&self,
		haystack: &[u8],
		group: std::ops::Range<usize>,
		at: usize,
	) -> Option<usize> {
		let text = &haystack[group];
		if !self.ignore_case {
			return haystack[at..].starts_with(text).then(|| at + text.len());
		}
		let (mut from, mut to) = (0, at);
		while from < text.len() {
			let (ours, our_len) = self.unit(text, from)?;
			let (theirs, their_len) = self.unit(haystack, to)?;
			let same = match (ours, theirs) {
				(Ok(ours), Ok(theirs)) => ours == theirs || upper(ours) == upper(theirs),
				(Err(ours), Err(theirs)) => ours.eq_ignore_ascii_case(&theirs),
				_ => false,
			};
			if !same {
				return None;
			}
			from += our_len;
			to += their_len;
		}
		Some(to)
	}

	/// The character at `at` of `bytes`, and its length, as the locale reads
	/// it: a byte (`Err`) outside a UTF-8 locale, or where it is not UTF-8.
	fn unit(&self, bytes: &[u8], at: usize) -> Option<(Result<char, u8>, usize)> {
		if !self.utf8 {
			return bytes.get(at).map(|&byte| (Err(byte), 1));
		}
		let unit = unit_after(bytes, at)?;
		Some((unit, unit.map_or(1, char::len_utf8)))
	}
}

/// The buffers of a [`Backrefs`] search, as each search leaves them: no slot
/// set, no union entered, and no frame.
struct BackrefCache {
	/// Where each group's last match starts and ends.
	slots:   Vec<Option<usize>>,
	/// Where the search last entered each union, and the slots it had set
	/// then ([`BackrefSearch::writes`]): it enters one there again only once
	/// a slot changed, so that a repetition does not turn again and again on
	/// turns that read nothing.
	entered: Vec<(usize, usize)>,
	/// The ways still to try, and the slots and unions to give back on the
	/// way back to them.
	stack:   Vec<BackrefFrame>,
}

enum BackrefFrame {
	/// Goes on from a state at a position.
	Try(StateID, usize),
	/// Gives a slot back its value.
	Slot(usize, Option<usize>),
	/// Gives a union back where it was last entered.
	Entered(StateID, (usize, usize)),
}

/// One [`Backrefs`] search of a line.
struct BackrefSearch<'a> {
	backrefs: &'a Backrefs,
	haystack: &'a [u8],
	cache:    &'a mut BackrefCache,
	/// The steps left.
	steps:    u64,
	/// The slots the way being tried has set, each counted where it changed.
	writes:   usize,
}

impl BackrefSearch<'_> {
	/// The end of the longest match that starts at `start` where `longest`,
	/// else of the first one found. Once one is found, the frames are left
	/// for [`Self::unwind`].
	fn run(&mut self, start: usize, longest: bool) -> Result<Option<usize>, BackrefLimit> {
		let (backrefs, haystack) = (self.backrefs, self.haystack);
		let nfa = &backrefs.nfa;
		let mut found = None;
		self.cache.stack.push(BackrefFrame::Try(nfa.start_anchored(), start));
		while let Some(frame) = self.cache.stack.pop() {
			let (mut state, mut at) = match frame {
				BackrefFrame::Try(state, at) => (state, at),
				BackrefFrame::Slot(slot, old) => {
					self.cache.slots[slot] = old;
					self.writes -= 1;
					continue;
				},
				BackrefFrame::Entered(state, old) => {
					self.cache.entered[state.as_usize()] = old;
					continue;
				},
			};
			loop {
				self.steps = self.steps.checked_sub(1).ok_or(BackrefLimit)?;
				let byte = haystack.get(at).copied();
				let read = match nfa.state(state) {
					State::Match { .. } => {
						found = found.max(Some(at));
						if !longest || at == haystack.len() {
							return Ok(found);
						}
						break;
					},
					State::ByteRange { trans } => {
						byte.filter(|&byte| trans.matches_byte(byte)).map(|_| trans.next)
					},
					State::Sparse(sparse) => byte.and_then(|byte| sparse.matches_byte(byte)),
					State::Dense(dense) => byte.and_then(|byte| dense.matches_byte(byte)),
					State::Look { look, next } => {
						if !gnu_look_holds(&backrefs.looks, *look, haystack, at, backrefs.utf8) {
							break;
						}
						state = *next;
						continue;
					},
					State::Union { alternates } => {
						let Some((&first, rest)) = alternates.split_first() else {
							break;
						};
						if !self.enter(state, at) {
							break;
						}
						let rest = rest.iter().rev().map(|&alternate| BackrefFrame::Try(alternate, at));
						self.cache.stack.extend(rest);
						state = first;
						continue;
					},
					State::BinaryUnion { alt1, alt2 } => {
						if !self.enter(state, at) {
							break;
						}
						self.cache.stack.push(BackrefFrame::Try(*alt2, at));
						state = *alt1;
						continue;
					},
					State::Capture { next, slot, .. } => {
						let slot = slot.as_usize();
						let Some(target) = backrefs.targets[slot] else {
							if self.cache.slots[slot] != Some(at) {
								let old = self.cache.slots[slot];
								self.cache.stack.push(BackrefFrame::Slot(slot, old));
								self.cache.slots[slot] = Some(at);
								self.writes += 1;
							}
							state = *next;
							continue;
						};
						// The back-reference, in place of the NUL byte its group
						// holds.
						let (Some(from), Some(to)) =
							(self.cache.slots[target], self.cache.slots[target + 1])
						else {
							break;
						};
						let (Some(end), State::ByteRange { trans }) =
							(backrefs.same_text(haystack, from..to, at), nfa.state(*next))
						else {
							break;
						};
						at = end;
						state = trans.next;
						continue;
					},
					State::Fail => break,
				};
				match read {
					Some(next) => {
						state = next;
						at += 1;
					},
					None => break,
				}
			}
		}
		Ok(found)
	}

	/// Enters the union `state` at `at`; false where the search entered it
	/// there last with the same slots, as after a turn of a repetition that
	/// read and set nothing.
	fn enter(&mut self, state: StateID, at: usize) -> bool {
		let mark = (at, self.writes);
		let entered = &mut self.cache.entered[state.as_usize()];
		if *entered == mark {
			return false;
		}
		self.cache.stack.push(BackrefFrame::Entered(state, *entered));
		*entered = mark;
		true
	}

	/// Gives back the slots and unions that the frames left on the stack
	/// changed, and drops the frames.
	fn unwind(&mut self) {
		while let Some(frame) = self.cache.stack.pop() {
			match frame {
				BackrefFrame::Try(..) => {},
				BackrefFrame::Slot(slot, old) => {
					self.cache.slots[slot] = old;
					self.writes -= 1;
				},
				BackrefFrame::Entered(state, old) => self.cache.entered[state.as_usize()] = old,
			}
		}
	}
}

/// The character that ends at `at`, or the byte before `at` where that is not
/// UTF-8 (`Err`).
fn unit_before(haystack: &[u8], at: usize) -> Option<Result<char, u8>> {
	let last = *haystack[..at].last()?;
	Some((1..=at.min(4)).find_map(|len| one_char(&haystack[at - len..at])).ok_or(last))
}

/// The character that starts at `at`, or the byte at `at` where that is not
/// UTF-8 (`Err`).
fn unit_after(haystack: &[u8], at: usize) -> Option<Result<char, u8>> {
	let first = *haystack.get(at)?;
	Some(
		(1..=(haystack.len() - at).min(4))
			.find_map(|len| one_char(&haystack[at..at + len]))
			.ok_or(first),
	)
}

/// The character `bytes` encode, where they are the UTF-8 of one.
fn one_char(bytes: &[u8]) -> Option<char> {
	let mut chars = std::str::from_utf8(bytes).ok()?.chars();
	chars.next().filter(|_| chars.next().is_none())
}

/// Whether `at` falls inside the UTF-8 encoding of one character: only a
/// continuation byte can be there.
fn splits_char(haystack: &[u8], at: usize) -> bool {
	haystack.get(at).is_some_and(|byte| (0x80..0xc0).contains(byte))
		&& (at.saturating_sub(3)..at).any(|start| {
			(at - start + 1..=4)
				.any(|len| haystack.get(start..start + len).and_then(one_char).is_some())
		})
}

/// Whether the bytes before `at`, from the last one there that continues no
/// character, a pattern's last bytes under `-i` ([`lead_ended`]), match as
/// GNU grep 3.11 matches them (measured in C.UTF-8): where they begin no
/// character of the line, or begin one whose upper case ([`upper`]) begins
/// with them (`\303` matches the first byte of `é`, not of `ÿ`).
fn ends_lead(haystack: &[u8], at: usize) -> bool {
	let lead = (at.saturating_sub(3)..at).rev().find(|&start| !(0x80..0xc0).contains(&haystack[start]));
	let Some(lead) = lead else {
		return true;
	};
	let prefix = &haystack[lead..at];
	match unit_after(haystack, lead) {
		Some(Ok(c)) if c.len_utf8() > prefix.len() => {
			upper(c).encode_utf8(&mut [0; 4]).as_bytes().starts_with(prefix)
		},
		_ => true,
	}
}

/// `expr` with each word edge taken to hold (an empty match): it matches
/// wherever `expr` can, and maybe elsewhere too.
fn without_word_edges(expr: &Hir) -> Hir {
	match expr.kind() {
		HirKind::Look(
			hir::Look::Start
			| hir::Look::End
			| hir::Look::StartLF
			| hir::Look::EndLF
			| hir::Look::StartCRLF
			| hir::Look::EndCRLF,
		)
		| HirKind::Empty
		| HirKind::Literal(_)
		| HirKind::Class(_) => expr.clone(),
		HirKind::Look(_) => Hir::empty(),
		HirKind::Repetition(repetition) => Hir::repetition(hir::Repetition {
			min:    repetition.min,
			max:    repetition.max,
			greedy: repetition.greedy,
			sub:    Box::new(without_word_edges(&repetition.sub)),
		}),
		HirKind::Capture(capture) => Hir::capture(hir::Capture {
			index: capture.index,
			name:  capture.name.clone(),
			sub:   Box::new(without_word_edges(&capture.sub)),
		}),
		HirKind::Concat(exprs) => Hir::concat(exprs.iter().map(without_word_edges).collect()),
		HirKind::Alternation(exprs) => {
			Hir::alternation(exprs.iter().map(without_word_edges).collect())
		},
	}
}

/// `expr`, a pattern as [`Backrefs`] reads it, with each back-reference (the
/// group [`name_back_references`] wrote for it) as any text, `(?s-u:.)*`: it
/// matches wherever `expr` can, and maybe elsewhere too.
fn back_references_as_any_text(expr: &Hir) -> Hir {
	match expr.kind() {
		HirKind::Capture(capture)
			if capture.name.as_deref().and_then(back_reference_number).is_some() =>
		{
			let any = hir::ClassBytes::new([hir::ClassBytesRange::new(0, u8::MAX)]);
			Hir::repetition(hir::Repetition {
				min:    0,
				max:    None,
				greedy: true,
				sub:    Box::new(Hir::class(hir::Class::Bytes(any))),
			})
		},
		HirKind::Capture(capture) => Hir::capture(hir::Capture {
			index: capture.index,
			name:  capture.name.clone(),
			sub:   Box::new(back_references_as_any_text(&capture.sub)),
		}),
		HirKind::Repetition(repetition) => Hir::repetition(hir::Repetition {
			min:    repetition.min,
			max:    repetition.max,
			greedy: repetition.greedy,
			sub:    Box::new(back_references_as_any_text(&repetition.sub)),
		}),
		HirKind::Concat(exprs) => Hir::concat(exprs.iter().map(back_references_as_any_text).collect()),
		HirKind::Alternation(exprs) => {
			Hir::alternation(exprs.iter().map(back_references_as_any_text).collect())
		},
		HirKind::Empty | HirKind::Literal(_) | HirKind::Class(_) | HirKind::Look(_) => expr.clone(),
	}
}

/// Whether `pattern`, in the `regex` crate's syntax, holds a word assertion
/// (`\b`, `\B`, `\<`, `\>`).
fn holds_word_assertion(pattern: &str) -> bool {
	let mut chars = pattern.chars();
	while let Some(c) = chars.next() {
		if c == '\\' && chars.next().is_some_and(|next| matches!(next, 'b' | 'B' | '<' | '>')) {
			return true;
		}
	}
	false
}

/// The patterns of `translated`, in the `regex` crate's syntax and read in
/// the locale ([`read_in_locale`]), that hold no back-reference, with their
/// `texts`, and the [`Backrefs`] search of the others, which the `regex`
/// crate cannot run (`None` where no pattern holds one). Each of those is
/// read with the letter classes of `letters` ([`letters_in_locale`], glibc's
/// where it holds `true`; none where `None`) and with its stand-ins as their
/// bytes ([`read_back`]), which under `-i` writes GNU's case counterparts
/// where it reads the patterns, and the search reads a line as the matcher
/// does with Unicode on where `unicode` (see [`for_locale`]). `Backrefs`
/// finds the longest match at a start itself.
///
/// In C under `-i`, where a back-reference is beside a range that reads
/// otherwise in a byte locale, the whole search, plain siblings included,
/// takes the byte-locale range reading and a mandatory gate: their union,
/// tested on the whole line, not separately at each match's offset. Without
/// such a range, plain siblings keep the `regex` crate's search.
fn split_back_references<'t, P: AsRef<str>>(
	translated: Vec<P>,
	texts: &'t [String],
	letters: Option<bool>,
	stand_ins: Option<&StandIns>,
	cli: &GrepArgs,
	word: bool,
	ignore_case: bool,
	unicode: bool,
	c_locale: bool,
) -> Result<(Vec<P>, Vec<&'t str>, Option<Backrefs>), String> {
	let reads_ranges = c_locale
		&& ignore_case
		&& translated.iter().any(|pattern| has_backreference(pattern.as_ref()))
		&& translated.iter().any(|pattern| pattern.as_ref().contains('['));
	// Read each pattern once; only a gate sends plain siblings to `Backrefs`.
	let mut readings: Vec<(Option<String>, Option<String>)> = if reads_ranges {
		translated
			.iter()
			.map(|pattern| match bre::case_as_glibc_bytes(pattern.as_ref().into()) {
				(std::borrow::Cow::Owned(read), gate) => (Some(read), gate),
				(std::borrow::Cow::Borrowed(_), gate) => (None, gate),
			})
			.collect()
	} else {
		Vec::new()
	};
	let c_ranges = readings.iter().any(|(_, gate)| gate.is_some());
	let plain_capacity = if c_ranges { 0 } else { translated.len() };
	let mut plain = Vec::with_capacity(plain_capacity);
	let mut plain_texts = Vec::with_capacity(plain_capacity);
	let mut written = Vec::new();
	let mut groups = Vec::new();
	let mut gates = Vec::new();
	for (index, (pattern, text)) in translated.into_iter().zip(texts).enumerate() {
		if c_ranges || has_backreference(pattern.as_ref()) {
			let (read, gate) = readings
				.get_mut(index)
				.map(std::mem::take)
				.unwrap_or_default();
			let read = read.as_deref().unwrap_or(pattern.as_ref());
			gates.push(gate);
			// Named before the letter classes are written: those hold bracket
			// expressions of the regex crate's own, which bracket_end does not read.
			let (named, captures) = name_back_references(read);
			groups.push(captures);
			let classes = match letters {
				Some(glibc) => letters_in_locale(named.into(), glibc, ignore_case),
				None => named.into(),
			};
			written.push(read_back(stand_ins, classes).into_owned());
		} else {
			plain.push(pattern);
			plain_texts.push(text.as_str());
		}
	}
	let backrefs = if written.is_empty() {
		None
	} else {
		let fold = ignore_case && stand_ins.is_none();
		let range_gates = c_ranges.then_some(&gates[..]);
		Some(Backrefs::new(&written, &groups, word, cli.line_regexp, ignore_case, fold, unicode, range_gates)?)
	};
	Ok((plain, plain_texts, backrefs))
}

/// Compile all patterns using the last-selected matcher mode, and the regex
/// that extends the matches `-o` prints; see [`build_longest`].
fn build_matcher(
	host: &Host,
	raw: &[Vec<u8>],
	cli: &GrepArgs,
	mode: MatchMode,
	ignore_case: bool,
	prints_matches: bool,
) -> Result<(Compiled, Option<meta::Regex>), String> {
	// Where the locale is known to be single-byte (C, POSIX, and a byte locale
	// such as ISO-8859-1, whose `MB_CUR_MAX` is 1) each byte is a character, as
	// GNU grep reads it: `.` and a bracket expression match one byte, and the
	// classes and case folding are ASCII, and so are the word edges unless the
	// locale has a letter outside ASCII (`é` in ISO-8859-1), when `-w` takes
	// them from the locale. GNU grep reads a range and a class in such a locale
	// by its own collation and ctype: `[^a-z]`, `[^[:alpha:]]` and `\W` hold no
	// `á`, where the ASCII reading puts each byte outside ASCII outside the
	// class and so inside the negation, and `[\xaa-\xe9]` holds the bytes the
	// locale puts between the ends, not the ones whose values lie between them;
	// `-P` reads `\W` and `[^[:alpha:]]` so too. Under `-i` it reads a negated
	// bracket expression by the locale's case pairs: in tr_TR.ISO-8859-9
	// `[^i]` holds `I` and no `\xdd`, where the ASCII reading holds `\xdd` and
	// no `I`. A search with one of these in a pattern is read as it was
	// before, as text, where a byte that is not UTF-8 is in no class and the
	// word edges are the text's. In UTF-8 and in
	// a multibyte locale that is not (GB18030, EUC-JP) a byte is not always a
	// character, and where libc cannot be asked it is not known to be one; in
	// each the line is read as text, as before.
	let byte_locale = crate::locale::single_byte_locale(host);
	// Whether each byte is a character, as the locale says before any pattern
	// is read: it decides how a bracket expression's bare `[` is written.
	let bytes_are_characters = byte_locale.is_some();
	let single_byte = byte_locale.filter(|single_byte| {
		let ascii_case = match single_byte {
			crate::locale::SingleByte::Words { ascii_case, .. } => Some(&**ascii_case),
			crate::locale::SingleByte::Ascii => None,
		};
		let read = match mode {
			MatchMode::Default | MatchMode::Extended => true,
			MatchMode::Perl => ascii_case.is_some(),
			MatchMode::Fixed => false,
		};
		!(read && raw.iter().any(|pattern| reads_a_class_by_the_locale(pattern, mode, ignore_case, ascii_case)))
	});
	let unicode = single_byte.is_none();
	// Whether the shell's locale is UTF-8, where this process can tell without
	// starting one ([`crate::locale::ctype_is_utf8_here`]). Where it cannot, the
	// patterns are read as before: no case is folded as glibc folds it, in a
	// UTF-8 locale `[:alpha:]` alone is the Unicode letters and `-P`'s `\d` is
	// Unicode's, and a pattern byte that is not UTF-8 is U+FFFD.
	let utf8_here = crate::locale::ctype_is_utf8_here(host);
	let utf8 = utf8_here == Some(true);
	// In a UTF-8 locale a pattern byte that is not UTF-8 stands in as a
	// character no pattern holds, and is read back as that byte ([`StandIns`]).
	// Under `-i` a range also holds Unicode's simple case folding of its
	// characters in every UTF-8 locale but C.UTF-8, as in GNU grep 3.11.
	let ctype = crate::locale::shell_locale(host, "LC_CTYPE");
	let c_locale = crate::locale::is_c_locale(host);
	let fold_ranges = ctype.is_some_and(|name| name.split(['.', '@']).next() != Some("C"));
	let c_utf8 = utf8 && !fold_ranges;
	let mut stand_ins =
		if utf8 && mode != MatchMode::Perl { StandIns::new(raw, ignore_case, fold_ranges) } else { None };
	// Where each byte is a character a pattern is read a byte to a character,
	// each as the character of its value, so that a byte that is not UTF-8
	// (`$'\xe9'`) is the one character it is. Elsewhere the text of a pattern
	// has one U+FFFD for it, which `for_locale` writes as three bytes: `\xe9*`
	// would repeat the last of them, and `[\xe9]` hold all three.
	let texts: Vec<String> = raw
		.iter()
		.map(|pattern| {
			if let Some(stand_ins) = &stand_ins {
				return stand_ins.text(pattern);
			}
			if unicode {
				String::from_utf8_lossy(pattern).into_owned()
			} else {
				pattern.iter().copied().map(char::from).collect()
			}
		})
		.collect();
	let patterns = &texts[..];
	let byte_letters = matches!(single_byte, Some(crate::locale::SingleByte::Words { .. }));
	let edges = match single_byte {
		Some(crate::locale::SingleByte::Words { words, .. })
			if cli.word && !cli.line_regexp && !patterns.is_empty() && mode != MatchMode::Perl =>
		{
			Some(Arc::<[bool; 256]>::from(words))
		},
		_ => None,
	};
	if mode == MatchMode::Perl {
		// GNU grep takes one `-P` pattern: it refuses two that differ, and
		// searches one given twice.
		if raw.iter().any(|pattern| Some(pattern) != raw.first()) {
			return Err("the -P option only supports a single pattern".to_owned());
		}
		// Where each byte is a character PCRE2 runs without UTF and reads each
		// byte of a pattern as one ([`perl_bytes`]). In a UTF-8 locale it
		// refuses a pattern that is not UTF-8 with PCRE2's message, as GNU grep
		// does; elsewhere it reads the pattern's text in UTF mode, as before.
		// In a byte locale with letters outside ASCII PCRE2's tables take those
		// letters for no word character, so a pattern that is not UTF-8 is read
		// as text in UTF mode there, as before.
		let utf = unicode
			|| (byte_letters && raw.iter().any(|pattern| std::str::from_utf8(pattern).is_err()));
		let word = cli.word && !cli.line_regexp;
		let mut patterns = raw
			.iter()
			.map(|pattern| {
				if !utf {
					return Ok(perl_bytes(pattern));
				}
				match std::str::from_utf8(pattern) {
					Ok(text) => Ok(perl_ascii_digits(text, utf8).into_owned()),
					Err(_) if utf8 => Err(perl_utf8_error(pattern, word)),
					Err(_) => Ok(String::from_utf8_lossy(pattern).into_owned()),
				}
			})
			.collect::<Result<Vec<_>, String>>()?;
		// In GNU grep 3.11 a `\Q` the pattern leaves open quotes up to its end
		// (`-P '\Q('` matches `(`), but under `-w` such a pattern is refused
		// (`-wP '\Q('`: `missing closing parenthesis`), as measured. The builder
		// writes a group's `)` after each pattern, so outside `-w` an open `\Q`
		// is closed first.
		if !word {
			for (text, pattern) in patterns.iter_mut().zip(raw) {
				if pattern_end(pattern) == PatternEnd::Quoted {
					text.push_str("\\E");
				}
			}
		}
		let mut builder = PcreMatcherBuilder::new();
		builder
			.caseless(ignore_case)
			.word(word)
			.whole_line(cli.line_regexp)
			.utf(utf)
			.ucp(utf)
			.jit_if_available(pcre2_jit_enabled(host.var("OMP_PCRE2_JIT")));
		return builder
			.build_many(&patterns)
			.map(|matcher| (Compiled::Pcre(matcher), None))
			.map_err(|error| perl_error(raw.first().map(Vec::as_slice), word, &error));
	}

	// Under `-v` or `-L` an empty pattern list (`-f` of an empty file) is still
	// searched, and must match nothing. `grep-regex` folds case by parsing the
	// patterns joined by `|`, which for none is the empty regex: it matches
	// every line. Unfolded, the list compiles to an empty alternation. In a
	// UTF-8 locale the patterns hold GNU's case counterparts, which the
	// matcher's own case folding would widen ([`StandIns::finish`]).
	let fold = ignore_case && stand_ins.is_none();
	let mut builder = RegexMatcherBuilder::new();
	// The translated patterns may nest deeper than the patterns as given: an
	// ERE nested deeper than the release read is refused before
	// ([`nested_too_deep`]), and a BRE that does not build is its own text.
	builder
		.case_insensitive(fold && !patterns.is_empty())
		.unicode(unicode)
		.word(cli.word && !cli.line_regexp && edges.is_none())
		.whole_line(cli.line_regexp)
		.nest_limit(TRANSLATED_NEST_LIMIT);
	if cli.null_data {
		builder.line_terminator(Some(b'\0'));
	}
	// Whether a stand-in is read beside characters ([`StandIns::by_characters`]),
	// once the translations of all the patterns are known.
	let word = cli.word && !cli.line_regexp;
	if mode == MatchMode::Fixed {
		if let Some(stand_ins) = &mut stand_ins {
			stand_ins.read_by_characters::<&str>(&[], word);
		}
		let escaped: Vec<String> = patterns
			.iter()
			.map(|pattern| {
				let read = read_in_locale(regex::escape(pattern).into(), utf8, unicode, ignore_case);
				read_back(stand_ins.as_ref(), read).into_owned()
			})
			.collect();
		return builder
			.build_many(&escaped)
			.map_err(|error| error.to_string())
			.and_then(|matcher| {
				rust_matcher(Some(matcher), &escaped, None, cli, cli.word, fold, unicode, prints_matches, edges.as_ref(), utf8)
			});
	}

	// In a UTF-8 locale the letter classes are glibc's, where the patterns of
	// the search (`-e` and `-f`) build with them together within
	// `UTF8_ALPHA_SIZE_LIMIT`, else with `[:alpha:]` alone as the Unicode
	// letters within it ([`letter_readings`]); elsewhere every pattern is built
	// as before, with the ASCII classes, and `[:alpha:]` as the Unicode letters
	// where the locale is UTF-8 but could not be asked here.
	let glibc_letters = utf8 && patterns.iter().any(|pattern| pattern.contains("[:"));
	let letters = glibc_letters
		|| (utf8_here.is_none()
			&& patterns.iter().any(|pattern| pattern.contains("[:alpha:]"))
			&& crate::locale::ctype_is_utf8(host));
	// An operator after `` \` `` or `\'` reads as GNU grep reads it for the
	// whole list. Where `-o` prints matches, GNU prints those it finds with an
	// interval without a least count read as text after the anchor, in the
	// lines it selects with the anchor repeated; in C.UTF-8, where a pattern
	// holds a byte that is not UTF-8, it selects a line only where both
	// readings match it. The builtin uses this reading for printed matches
	// and line selection (see `EscapeInterval::Both`): on
	// printf 'xy\n' | grep -E -o 'x\`{,2}y'
	// it exits 1 with no output, where GNU grep 3.11 exits 0.
	let escape_interval =
		match bre::grep_escape_interval(&texts, utf8, cli.word && !cli.line_regexp) {
			bre::EscapeInterval::Repeated
				if prints_matches
					|| (utf8 && raw.iter().any(|pattern| std::str::from_utf8(pattern).is_err())) =>
			{
				bre::EscapeInterval::Both { words_anywhere: utf8 }
			},
			reading => reading,
		};
	// Whether each `[` byte of a pattern is a whole character, from the
	// locale's answers before any pattern is read
	// ([`crate::locale::open_bracket_is_a_character`]): there a bare `[` of a
	// bracket expression is a member, as POSIX reads it, and elsewhere every
	// bracket expression is written as before ([`bre::OpenBracket`]).
	let open_bracket = bre::OpenBracket::new(crate::locale::open_bracket_is_a_character(
		host,
		bytes_are_characters,
		utf8_here,
	));
	// In C.UTF-8 GNU refuses a range with an end that is not ASCII ("Invalid
	// collation character"). Where a pattern holds a back-reference, every
	// pattern is read so, each bracket expression in turn from the left; a
	// stand-in for a pattern byte that is not UTF-8 is no such end.
	let real_ranges_refused = c_utf8 && texts.iter().any(|text| bre::has_raw_backreference(text));
	let check_brackets = |pattern: &str, stand_ins: Option<&StandIns>| {
		bre::check_brackets(pattern, ignore_case, !unicode, |c| {
			real_ranges_refused
				&& !c.is_ascii()
				&& stand_ins.and_then(|stand_ins| stand_ins.byte(c)).is_none()
		})
	};
	if mode == MatchMode::Default {
		// BRE is a distinct dialect, not ERE with different escaping: `\+` is
		// the operator and a bare `+` is a literal. Translating through the
		// shared BRE module is what makes `grep 'fo+'` mean "fo+" and
		// `grep '^+'` mean a leading plus, as GNU and BSD grep both do.
		//
		// The ORIGINAL patterns are handed to the fallback: a literal match of
		// a pattern the engine refuses has to be the user's own text.
		let translated: Vec<String> = patterns
			.iter()
			.map(|pattern| {
				check_brackets(pattern, stand_ins.as_ref())?;
				bre::bre_to_ere(
					pattern,
					bre::Backrefs::Unsupported,
					bre::Bar::Alternative,
					bre::LoneBrace::Literal,
					bre::Haystack::Lines,
					escape_interval,
					open_bracket,
				)
				.map(|ere| read_in_locale(ere.into(), utf8, unicode, ignore_case).into_owned())
			})
			.collect::<Result<_, _>>()
			.map_err(|e: bre::BreError| e.message().to_owned())?;
		// A BRE that nests too deep for the parser is searched as its own text
		// ([`build_default_matcher`]), as the release searched it, and not
		// refused: here only once its translation nests deeper than
		// [`TRANSLATED_NEST_LIMIT`].
		if let Some(stand_ins) = &mut stand_ins {
			stand_ins.read_by_characters(&translated, word);
		}
		// The `regex` crate cannot run a back-reference: `Backrefs` searches the
		// patterns that hold one, and the `regex` crate the others. Where `-w`
		// takes its edges from the locale ([`ByteEdges`]), which `Backrefs` does
		// not read, every pattern is searched as before.
		let (translated, plain, backrefs) = if edges.is_none() {
			split_back_references(
				translated,
				patterns,
				letters.then_some(glibc_letters),
				stand_ins.as_ref(),
				cli,
				cli.word,
				ignore_case,
				unicode,
				c_locale,
			)?
		} else {
			(translated, patterns.iter().map(String::as_str).collect(), None)
		};
		let patterns = &plain[..];
		if translated.is_empty() && backrefs.is_some() {
			return rust_matcher(None, &translated, backrefs, cli, cli.word, fold, unicode, prints_matches, None, utf8);
		}
		if letters {
			let bounded = utf8_alpha_builder(&builder);
			for &glibc in letter_readings(glibc_letters, patterns) {
				let with_letters: Vec<String> = translated
					.iter()
					.map(|ere| {
						read_back(stand_ins.as_ref(), letters_in_locale(ere.into(), glibc, ignore_case)).into_owned()
					})
					.collect();
				// The build fails where the bound refuses a pattern.
				if let Ok((matcher, sanitized)) = build_default_matcher(
					&bounded,
					&with_letters,
					patterns,
					unicode,
					stand_ins.as_ref(),
					TooBig::Refused,
				) {
					let compiled = sanitized.as_deref().unwrap_or(&with_letters);
					return rust_matcher(Some(matcher), compiled, backrefs, cli, cli.word, fold, unicode, prints_matches, None, utf8);
				}
			}
		}
		let translated: Vec<String> =
			translated.into_iter().map(|ere| read_back(stand_ins.as_ref(), ere.into()).into_owned()).collect();
		let (matcher, sanitized) = build_default_matcher(
			&builder,
			&translated,
			patterns,
			unicode,
			stand_ins.as_ref(),
			TooBig::Literal,
		)?;
		let compiled = sanitized.as_deref().unwrap_or(&translated);
		return rust_matcher(Some(matcher), compiled, backrefs, cli, cli.word, fold, unicode, prints_matches, edges.as_ref(), utf8);
	}

	// The `regex` crate reads an ERE's repetition otherwise than GNU grep: it
	// refuses `{a}` and `*x`. The translation reads each as GNU does, and a
	// bracket expression GNU refuses is refused first. An interval with nothing
	// before it is nothing where GNU grep selects lines, and glibc's reading
	// where it prints the matches and under `-w` in a UTF-8 locale.
	let start_interval = if prints_matches || (cli.word && utf8) {
		bre::StartInterval::Text
	} else {
		bre::StartInterval::Nothing
	};
	let translate = |pattern, start_interval| {
		bre::ere_to_rust(pattern, escape_interval, open_bracket, start_interval)
			.map(|ere| read_in_locale(ere, utf8, unicode, ignore_case))
	};
	let translated = patterns
		.iter()
		.map(|pattern| {
			check_brackets(pattern, stand_ins.as_ref())?;
			translate(pattern, start_interval)
		})
		.collect::<Result<Vec<_>, _>>()
		.map_err(|e: bre::BreError| e.message().to_owned())?;
	// The release refused an ERE that nests deeper than its parser's limit,
	// counted on the pattern as given, not on its translation.
	if let Some(error) = nested_too_deep(stand_ins.as_ref(), &translated) {
		return Err(error);
	}
	// Under `-o` GNU grep selects a line by the reading as nothing, and prints
	// in it the matches of glibc's: `grep -E -o '{1}'` selects every line and
	// prints `1}` where a line holds it. Under `-w` in UTF-8 it requires both
	// glibc's reading as a word and the reading as nothing without `-w`:
	// `a({1}b)` selects `a1}b xab`, not `a1}b` ([`Selected`]).
	let both = cli.word && utf8;
	let selecting = if start_interval == bre::StartInterval::Text
		&& patterns.iter().any(|pattern| pattern.contains('{'))
	{
		let selecting = patterns
			.iter()
			.map(|pattern| translate(pattern, bre::StartInterval::Nothing))
			.collect::<Result<Vec<_>, _>>()
			.map_err(|e: bre::BreError| e.message().to_owned())?;
		(selecting != translated).then_some(selecting)
	} else {
		None
	};
	// The matcher of the translated `patterns`, which read their stand-ins
	// ([`StandIns::read_by_characters`]); it extends the matches `-o` prints
	// where `prints_matches`.
	let build = |patterns: Vec<std::borrow::Cow<'_, str>>,
	             mut stand_ins: Option<StandIns>,
	             prints_matches: bool,
	             builder: &RegexMatcherBuilder,
	             word: bool|
	 -> Result<(Compiled, Option<meta::Regex>), String> {
		if let Some(stand_ins) = &mut stand_ins {
			stand_ins.read_by_characters(&patterns, word && !cli.line_regexp);
		}
		// The `regex` crate cannot run a back-reference: `Backrefs` searches the
		// patterns that hold one, and the `regex` crate the others. Where `-w`
		// takes its edges from the locale ([`ByteEdges`]), which `Backrefs` does
		// not read, every pattern is searched as before.
		let (patterns, _, backrefs) = if edges.is_none() {
			split_back_references(
				patterns,
				&texts,
				letters.then_some(glibc_letters),
				stand_ins.as_ref(),
				cli,
				word,
				ignore_case,
				unicode,
				c_locale,
			)?
		} else {
			(patterns, Vec::new(), None)
		};
		if patterns.is_empty() && backrefs.is_some() {
			return rust_matcher(None, &patterns, backrefs, cli, word, fold, unicode, prints_matches, None, utf8);
		}
		if letters {
			let bounded = utf8_alpha_builder(builder);
			for &glibc in letter_readings(glibc_letters, &patterns) {
				let with_letters: Vec<_> = patterns
					.iter()
					.map(|ere| read_back(stand_ins.as_ref(), letters_in_locale((&**ere).into(), glibc, ignore_case)))
					.collect();
				// A pattern that does not parse alone fails this reading as a
				// build that fails does ([`unparsed_alone`]).
				if unparsed_alone(&with_letters).is_some() {
					break;
				}
				match bounded.build_many(&with_letters) {
					Ok(matcher) => {
						return rust_matcher(Some(matcher), &with_letters, backrefs, cli, word, fold, unicode, prints_matches, None, utf8);
					},
					// Only the bound's refusal sends the patterns to the next reading.
					Err(error) if exceeds_size_limit(&error) => {},
					Err(_) => break,
				}
			}
		}
		let patterns: Vec<std::borrow::Cow<'_, str>> =
			patterns.into_iter().map(|ere| read_back(stand_ins.as_ref(), ere)).collect();
		// A pattern that does not parse alone fails the search with its own error
		// ([`unparsed_alone`]), so that no later pattern closes what it leaves
		// open.
		if let Some(error) = unparsed_alone(&patterns) {
			return Err(error);
		}
		builder
			.build_many(&patterns)
			.map_err(|error| error.to_string())
			.and_then(|matcher| {
				rust_matcher(Some(matcher), &patterns, backrefs, cli, word, fold, unicode, prints_matches, edges.as_ref(), utf8)
			})
	};
	let (matcher, longest) = build(translated, stand_ins, prints_matches, &builder, cli.word)?;
	let Some(selecting) = selecting else {
		return Ok((matcher, longest));
	};
	// The selecting matcher reads stand-ins of its own translations.
	let stand_ins = if utf8 { StandIns::new(raw, ignore_case, fold_ranges) } else { None };
	let (select, _) = if both {
		let mut anywhere = builder.clone();
		anywhere.word(false);
		build(selecting, stand_ins, false, &anywhere, false)?
	} else {
		build(selecting, stand_ins, false, &builder, cli.word)?
	};
	Ok((matcher.selected_by(select, both, if cli.null_data { b'\0' } else { b'\n' }), longest))
}

/// What a search runs: the `regex` crate's matcher, that with [`ByteEdges`],
/// or PCRE2's (`-P`); under `-o` either of the first two beside the one that
/// selects the lines ([`Selected`]).
enum Compiled {
	Rust(RustMatcher),
	Edges(ByteEdges),
	Pcre(PcreMatcher),
	SelectedRust(Selected<RustMatcher>),
	SelectedEdges(Selected<ByteEdges>),
}

impl Compiled {
	/// This matcher prints the matches in the lines `select` selects. Where
	/// `both`, both readings must match the same line, ended by `terminator`.
	fn selected_by(self, select: Self, both: bool, terminator: u8) -> Self {
		match (self, select) {
			(Self::Rust(print), Self::Rust(select)) => Self::SelectedRust(Selected { select, print, both, terminator }),
			(Self::Edges(print), Self::Edges(select)) => Self::SelectedEdges(Selected { select, print, both, terminator }),
			_ => unreachable!(
				"the readings of an interval differ in no back-reference and no word edge, which choose the matcher"
			),
		}
	}
}

/// Two readings of an interval ([`bre::StartInterval`]): under `-o` the
/// searcher asks `select` which lines it selects and prints the matches
/// `print` finds in them. Under `-w` in UTF-8 (`both`) `print` must match the
/// line as a word and `select`, built without `-w`, anywhere in that line.
#[derive(Clone)]
struct Selected<M> {
	select:     M,
	print:      M,
	both:       bool,
	terminator: u8,
}

impl<M: Matcher> Matcher for Selected<M> {
	type Captures = M::Captures;
	type Error = M::Error;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<grep_matcher::Match>, M::Error> {
		self.print.find_at(haystack, at)
	}

	fn new_captures(&self) -> Result<M::Captures, M::Error> {
		self.print.new_captures()
	}

	fn try_find_iter_at<F, E>(&self, haystack: &[u8], at: usize, matched: F) -> Result<Result<(), E>, M::Error>
	where
		F: FnMut(grep_matcher::Match) -> Result<bool, E>,
	{
		self.print.try_find_iter_at(haystack, at, matched)
	}

	fn shortest_match_at(&self, haystack: &[u8], at: usize) -> Result<Option<usize>, M::Error> {
		let selected = self.select.shortest_match_at(haystack, at)?;
		if self.both && selected.is_some() {
			self.print.shortest_match_at(haystack, at)
		} else {
			Ok(selected)
		}
	}

	fn find_candidate_line(&self, haystack: &[u8]) -> Result<Option<LineMatchKind>, M::Error> {
		if !self.both {
			return self.select.find_candidate_line(haystack);
		}
		// A match of either reading alone cannot confirm a line. Read each
		// candidate line on its own so the two matches cannot be in different
		// lines of the searcher's buffer.
		let mut read = 0;
		while read < haystack.len() {
			let Some(LineMatchKind::Candidate(at) | LineMatchKind::Confirmed(at)) =
				self.select.find_candidate_line(&haystack[read..])?
			else {
				return Ok(None);
			};
			let start = line_start(haystack, read + at, self.terminator);
			if start == haystack.len() {
				return Ok(None);
			}
			let end = line_end(haystack, read + at, self.terminator);
			let line = &haystack[start..end];
			let line = line.strip_suffix(&[self.terminator]).unwrap_or(line);
			if self.shortest_match(line)?.is_some() {
				return Ok(Some(LineMatchKind::Confirmed(start)));
			}
			read = end;
		}
		Ok(None)
	}

	fn non_matching_bytes(&self) -> Option<&ByteSet> {
		self.select.non_matching_bytes()
	}

	fn line_terminator(&self) -> Option<LineTerminator> {
		self.select.line_terminator()
	}
}

/// The matcher the `regex` crate gives the compiled `patterns`, with the regex
/// that extends the matches `-o` prints ([`build_longest`]), which in a UTF-8
/// locale (`utf8`) reads a line that is not UTF-8 with GNU grep's word edges
/// ([`ByteWords`]), beside `backrefs`, the search of the patterns that hold a
/// back-reference ([`split_back_references`]); `matcher` is `None` where every
/// pattern holds one. Or where `-w` takes its edges from the locale (`edges`)
/// and no pattern holds one, the matcher of [`ByteEdges`], which finds the
/// longest match itself. Each folds case where `fold`, which is off where the
/// patterns hold GNU's case counterparts ([`StandIns::finish`]).
fn rust_matcher<P: AsRef<str>>(
	matcher: Option<RegexMatcher>,
	patterns: &[P],
	backrefs: Option<Backrefs>,
	cli: &GrepArgs,
	word: bool,
	fold: bool,
	unicode: bool,
	prints_matches: bool,
	edges: Option<&Arc<[bool; 256]>>,
	utf8: bool,
) -> Result<(Compiled, Option<meta::Regex>), String> {
	match (matcher, edges, backrefs) {
		(Some(matcher), Some(words), None) => {
			ByteEdges::new(matcher, patterns, cli.null_data, fold, Arc::clone(words))
				.map(|edges| (Compiled::Edges(edges), None))
		},
		(regex, _, backrefs) => {
			let longest = build_longest(prints_matches, patterns, cli, fold, unicode);
			let words = if utf8 { ByteWords::new(patterns, word, cli.line_regexp)? } else { None };
			let terminator = if cli.null_data { b'\0' } else { b'\n' };
			let matcher = RustMatcher { regex, words, backrefs, longest: None, terminator };
			Ok((Compiled::Rust(matcher), longest))
		},
	}
}

/// The regex that extends each match `-o` prints to the longest one that
/// starts where it does, as GNU grep prints it: the engine takes the first
/// pattern, and the first alternative, that matches at a position. It is the
/// alternation of the `patterns` the engine compiled, read as the engine reads
/// them (with Unicode where `unicode`), under [`MatchKind::All`], so that a
/// search anchored at a match's start ends at the last match there. `None`
/// where `-o` prints no match (`!prints_matches`) or no match can be longer
/// than the engine's: under `-x`, for one pattern with no alternative and no
/// repetition, or when it does not compile.
fn build_longest<P: AsRef<str>>(
	prints_matches: bool,
	patterns: &[P],
	cli: &GrepArgs,
	ignore_case: bool,
	unicode: bool,
) -> Option<meta::Regex> {
	if !prints_matches
		|| cli.line_regexp
		|| (patterns.len() < 2
			&& !patterns.iter().any(|pattern| pattern.as_ref().contains(['|', '*', '+', '?', '{'])))
	{
		return None;
	}
	let alternation = patterns
		.iter()
		.map(|pattern| format!("(?:{})", pattern.as_ref()))
		.collect::<Vec<_>>()
		.join("|");
	let pattern = if cli.word {
		format!(r"\b{{start-half}}(?:{alternation})\b{{end-half}}")
	} else {
		alternation
	};
	// A literal prefilter would find the literals in priority order. The line
	// may not be UTF-8, as `grep-regex` allows.
	let config =
		meta::Regex::config().match_kind(MatchKind::All).auto_prefilter(false).utf8_empty(false);
	meta::Regex::builder()
		.configure(config)
		.syntax(
			syntax::Config::new()
				.case_insensitive(ignore_case)
				.unicode(unicode)
				.utf8(false)
				.nest_limit(TRANSLATED_NEST_LIMIT),
		)
		.build(&pattern)
		.ok()
}

/// `-w` in a byte locale with a letter outside ASCII, with the word characters
/// of [`crate::locale::SingleByte::Words`]. The `regex` crate's word edges are
/// ASCII's, so a match is taken here: it starts where the patterns' matcher
/// finds a match that no word character precedes, and ends at the longest
/// match from there that no word character follows (the longest, then each
/// shorter one that is not empty), else the search goes on from the next
/// byte.
#[derive(Clone)]
struct ByteEdges {
	/// The patterns with no word edge: finds where a match can start.
	matcher: RegexMatcher,
	/// The patterns under [`MatchKind::All`], so that a search anchored at a
	/// start, within a range, ends at the longest match there.
	ends:    meta::Regex,
	/// Whether each byte is a word character.
	words:   Arc<[bool; 256]>,
}

impl ByteEdges {
	fn new<P: AsRef<str>>(
		matcher: RegexMatcher,
		patterns: &[P],
		null_data: bool,
		ignore_case: bool,
		words: Arc<[bool; 256]>,
	) -> Result<Self, String> {
		let alternation = patterns
			.iter()
			.map(|pattern| format!("(?:{})", pattern.as_ref()))
			.collect::<Vec<_>>()
			.join("|");
		// `grep-regex` builds the patterns' matcher within 100 MiB, where the
		// engine's own limit is 10 MiB: a search of many words it builds for
		// is built here too.
		let config = meta::Regex::config()
			.match_kind(MatchKind::All)
			.auto_prefilter(false)
			.utf8_empty(false)
			.nfa_size_limit(Some(100 * (1 << 20)));
		let syntax = syntax::Config::new()
			.case_insensitive(ignore_case)
			.multi_line(true)
			.line_terminator(if null_data { b'\0' } else { b'\n' })
			.unicode(false)
			.utf8(false);
		let ends = meta::Regex::builder()
			.configure(config)
			.syntax(syntax)
			.build(&alternation)
			.map_err(|error| error.to_string())?;
		Ok(Self { matcher, ends, words })
	}

	/// Whether the byte at `at` is a word character; none is past the end.
	fn word_at(&self, haystack: &[u8], at: usize) -> bool {
		haystack.get(at).is_some_and(|&byte| self.words[usize::from(byte)])
	}

	/// Where the longest match from `start` that ends beside no word character
	/// ends: the longest the patterns have there, else the longest that ends
	/// before it, down to a match of one byte, longest first.
	fn end_from(&self, haystack: &[u8], start: usize) -> Option<usize> {
		let mut limit = haystack.len();
		let mut shorter = false;
		loop {
			let input =
				regex_automata::Input::new(haystack).range(start..limit).anchored(Anchored::Yes);
			let end = self.ends.search(&input)?.end();
			if shorter && end == start {
				return None;
			}
			if !self.word_at(haystack, end) {
				return Some(end);
			}
			if end == start {
				return None;
			}
			limit = end - 1;
			shorter = true;
		}
	}
}

impl Matcher for ByteEdges {
	type Captures = grep_matcher::NoCaptures;
	type Error = grep_matcher::NoError;

	fn find_at(
		&self,
		haystack: &[u8],
		at: usize,
	) -> Result<Option<grep_matcher::Match>, grep_matcher::NoError> {
		let mut from = at;
		while from <= haystack.len() {
			let Some(found) = self.matcher.find_at(haystack, from)? else {
				break;
			};
			let start = found.start();
			if start == 0 || !self.word_at(haystack, start - 1) {
				if let Some(end) = self.end_from(haystack, start) {
					return Ok(Some(grep_matcher::Match::new(start, end)));
				}
			}
			from = start + 1;
		}
		Ok(None)
	}

	fn new_captures(&self) -> Result<grep_matcher::NoCaptures, grep_matcher::NoError> {
		Ok(grep_matcher::NoCaptures::new())
	}
}

/// `pattern`, in the `regex` crate's syntax, with each `[:alpha:]` of a
/// bracket expression written as the Unicode letters, as in a UTF-8 locale.
/// GNU grep reads the class by the locale, so in a UTF-8 one `ß` is a letter
/// (`printf 'ß\n' | grep -c '[[:alpha:]]'` is 1), and the `regex` crate reads
/// it as ASCII alone.
fn alpha_by_locale(pattern: std::borrow::Cow<'_, str>) -> std::borrow::Cow<'_, str> {
	if !pattern.contains("[:alpha:]") {
		return pattern;
	}
	let mut out = String::with_capacity(pattern.len() + 8);
	// How many bracket expressions are open: the `regex` crate nests them.
	let mut depth = 0usize;
	let mut chars = pattern.char_indices().peekable();
	while let Some((at, c)) = chars.next() {
		match c {
			'\\' => {
				out.push(c);
				if let Some((_, escaped)) = chars.next() {
					out.push(escaped);
				}
			},
			'[' if depth > 0 && pattern[at..].starts_with("[:alpha:]") => {
				out.push_str(r"\p{Alphabetic}");
				for _ in 1.."[:alpha:]".len() {
					chars.next();
				}
			},
			'[' => {
				out.push(c);
				depth += 1;
				// A `]` first in the expression, after any `^`, is a member.
				if chars.next_if(|&(_, next)| next == '^').is_some() {
					out.push('^');
				}
				if chars.next_if(|&(_, next)| next == ']').is_some() {
					out.push(']');
				}
			},
			']' if depth > 0 => {
				out.push(c);
				depth -= 1;
			},
			_ => out.push(c),
		}
	}
	std::borrow::Cow::Owned(out)
}

/// What GNU grep 3.11 prints for `-v` with a negative `-m` and a context
/// option. It selects no line (see [`resolve_max_count`]) and still prints the
/// context of each run of lines `-v` would select: before a run, the trailing
/// context the last run left, counted from the last line it printed (from
/// the start of the input while it printed none), then the leading context
/// back to that line, with `--` where the two do not meet, so `printf
/// 'a\nb\nc\n' | grep -v -m -1 -A1 b` prints `a`, `--`, `b`. GNU reaches back
/// no further than its buffer of input; here what is held is bounded by
/// [`READ_CHUNK`] bytes, where it ends as GNU ends a buffer.
#[derive(Default)]
struct UnselectedContext {
	/// The lines read since the last line printed, or since the start of
	/// what is held while none is, oldest first.
	held:          VecDeque<HeldLine>,
	held_bytes:    usize,
	/// Whether `held` starts right after a line printed.
	after_printed: bool,
	/// The lines of trailing context still to print, from `held`'s front.
	pending:       usize,
	/// Whether a run was met, in this input or an earlier one, so the next
	/// group is separated from it.
	used:          bool,
	/// Whether the last line read is one `-v` would select.
	in_run:        bool,
}

/// A line [`UnselectedContext`] may still print.
struct HeldLine {
	bytes:       Vec<u8>,
	line_number: Option<u64>,
	offset:      u64,
}

impl UnselectedContext {
	/// Drops the first `count` lines held.
	fn drop_front(&mut self, count: usize) {
		for line in self.held.drain(..count) {
			self.held_bytes -= line.bytes.len();
		}
	}
}

/// A search sink that renders GNU-compatible records and tracks selection.
struct GrepSink<'a, M: Matcher, W: Write> {
	out:          &'a mut W,
	matcher:      &'a M,
	display:      &'a [u8],
	opts:         &'a Options,
	match_count:  u64,
	any_match:    bool,
	binary:       bool,
	/// Where the last line the search reported ends, to tell where a new
	/// group of lines starts.
	last_end:     Option<u64>,
	/// The lines of trailing context left once `-m`'s count is reached.
	after_left:   usize,
	/// The context `-v` with a negative `-m` prints, when it does.
	unselected:   Option<UnselectedContext>,
	/// Whether an earlier input started a group of lines or selected a line:
	/// the first line this input prints then follows the group separator.
	grouped:      bool,
	/// See [`Searched::opened_group`].
	opened_group: bool,
}

impl<M: Matcher, W: Write> GrepSink<'_, M, W> {
	fn flush_record(&mut self) -> io::Result<()> {
		if self.opts.line_buffered {
			self.out.flush()?;
		}
		Ok(())
	}

	fn write_prefix(
		&mut self,
		line_number: Option<u64>,
		byte_offset: u64,
		separator: u8,
	) -> io::Result<()> {
		let has_prefix = self.opts.record.write_prefix(
			self.out,
			self.opts.prefix_filename.then_some(self.display),
			line_number.filter(|_| self.opts.line_number),
			None,
			self.opts.byte_offset.then_some(byte_offset),
			separator,
		)?;
		if self.opts.initial_tab && has_prefix {
			self.out.write_all(b"\t")?;
		}
		Ok(())
	}

	fn write_record(&mut self, record: &[u8]) -> io::Result<()> {
		self.out.write_all(record)?;
		if record.last().copied() != Some(self.opts.record.terminator) {
			self.out.write_all(&[self.opts.record.terminator])?;
		}
		self.flush_record()
	}

	fn write_path_record(&mut self) -> io::Result<()> {
		self.opts.record.write_path_record(self.out, Some(self.display))?;
		self.flush_record()
	}

	fn print_only_matching(
		&mut self,
		line: &[u8],
		line_number: Option<u64>,
		line_offset: u64,
	) -> io::Result<()> {
		// Match the line without its terminator, as GNU grep does: no class
		// holds it, and `$` anchors at the line's end.
		let line = line.strip_suffix(&[self.opts.record.terminator]).unwrap_or(line);
		let matcher = self.matcher;
		for_each_nonempty_match(matcher, line, line_offset, |found, match_offset| {
			self.write_prefix(line_number, match_offset, b':')?;
			self.write_record(&line[found.start()..found.end()])
		})
	}

	/// Writes the group separator before the line at `offset` when it does
	/// not follow the last line the search reported, or, for the first line
	/// of the input, when an earlier input started a group of lines or
	/// selected a line. GNU grep prints it wherever a context option was
	/// given, with a count of 0 too, and under `-o`, which prints no context
	/// line.
	fn separate(&mut self, offset: u64, length: usize) -> io::Result<()> {
		let gap = self.last_end.map_or(self.grouped, |end| end != offset);
		self.last_end = Some(offset.saturating_add(length as u64));
		self.opened_group = true;
		if gap {
			self.write_separator()?;
		}
		Ok(())
	}

	fn write_separator(&mut self) -> io::Result<()> {
		if self.opts.write_group_separator(self.out)? {
			self.flush_record()?;
		}
		Ok(())
	}

	/// Takes a line in the mode of [`UnselectedContext`], `selected` being
	/// whether `-v` would select it; returns whether the search goes on. A
	/// binary input prints nothing more, as for GNU.
	fn unselected_line(
		&mut self,
		selected: bool,
		line: &[u8],
		line_number: Option<u64>,
		offset: u64,
	) -> io::Result<bool> {
		if self.binary_summary() {
			return Ok(false);
		}
		let mut state = self.unselected.take().unwrap_or_default();
		let stepped = self.unselected_step(&mut state, selected, line, line_number, offset);
		self.unselected = Some(state);
		stepped.map(|()| true)
	}

	/// Takes one line in the mode of [`UnselectedContext`]. Where a run of
	/// lines `-v` would select starts, it prints the trailing context the last
	/// run left, then the group separator, then the leading context; then it
	/// holds the line. The separator is left out before the first run, in this
	/// input or an earlier one ([`UnselectedContext::used`]), and where the
	/// leading context reaches back to the last line printed. Once the lines
	/// held pass [`READ_CHUNK`] bytes, it prints the trailing context due and
	/// keeps only the leading context the next run may take.
	fn unselected_step(
		&mut self,
		state: &mut UnselectedContext,
		selected: bool,
		line: &[u8],
		line_number: Option<u64>,
		offset: u64,
	) -> io::Result<()> {
		if selected && !state.in_run {
			// A run starts: the trailing context the last one left, the
			// separator unless this is the first run or the leading context
			// meets the last line printed, then that leading context.
			self.print_pending(state)?;
			let lead = self.opts.before.min(state.held.len());
			if state.used && !(state.after_printed && lead == state.held.len()) {
				self.write_separator()?;
			}
			if lead > 0 {
				state.drop_front(state.held.len() - lead);
				self.print_held(state, lead)?;
			}
			state.pending = self.opts.after;
			state.used = true;
			self.opened_group = true;
		}
		state.in_run = selected;
		state.held_bytes += line.len();
		state.held.push_back(HeldLine { bytes: line.to_vec(), line_number, offset });
		if state.held_bytes > READ_CHUNK {
			// Past `READ_CHUNK` bytes held: the trailing context due is
			// printed, and only the leading context the next run may take is
			// kept.
			self.print_pending(state)?;
			let keep = self.opts.before.min(state.held.len());
			state.after_printed &= keep == state.held.len();
			state.drop_front(state.held.len() - keep);
			state.in_run = false;
		}
		Ok(())
	}

	/// Prints the trailing context still due, from the front of what is held.
	fn print_pending(&mut self, state: &mut UnselectedContext) -> io::Result<()> {
		let count = state.pending.min(state.held.len());
		state.pending -= count;
		self.print_held(state, count)
	}

	/// Prints the first `count` lines held as context (none under `-o`), and
	/// drops them.
	fn print_held(&mut self, state: &mut UnselectedContext, count: usize) -> io::Result<()> {
		for line in state.held.drain(..count) {
			state.held_bytes -= line.bytes.len();
			if !self.opts.only_matching {
				self.write_prefix(line.line_number, line.offset, b'-')?;
				self.write_record(&line.bytes)?;
			}
		}
		state.after_printed |= count > 0;
		Ok(())
	}

	/// Whether `-m`'s count is reached: GNU prints what follows as trailing
	/// context, selected or not.
	fn count_reached(&self) -> bool {
		self.opts.max_count == Some(self.match_count)
	}

	/// Prints a context line (none under `-o`); returns whether the search
	/// goes on. Past `-m`'s count only the trailing context it allows is
	/// printed, and the search stops there: the searcher may offer a line
	/// again after the sink stopped it, which is then not printed.
	fn context_line(
		&mut self,
		line: &[u8],
		line_number: Option<u64>,
		offset: u64,
	) -> io::Result<bool> {
		let trailing = self.count_reached();
		if trailing {
			if self.after_left == 0 {
				return Ok(false);
			}
			self.after_left -= 1;
		}
		if !self.normal_output_is_suppressed() && !self.binary_summary() {
			self.separate(offset, line.len())?;
			if !self.opts.only_matching {
				self.write_prefix(line_number, offset, b'-')?;
				self.write_record(line)?;
			}
		}
		Ok(!trailing || self.after_left > 0)
	}

	fn normal_output_is_suppressed(&self) -> bool {
		self.opts.count
			|| self.opts.files_with_matches
			|| self.opts.files_without_match
			|| self.opts.quiet
	}

	fn binary_summary(&self) -> bool {
		self.binary
			&& self.opts.binary_files == BinaryFiles::Binary
			&& !self.normal_output_is_suppressed()
	}
}

impl<M: Matcher, W: Write> Sink for GrepSink<'_, M, W> {
	type Error = io::Error;

	fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, io::Error> {
		if self.binary && self.opts.binary_files == BinaryFiles::WithoutMatch {
			return Ok(false);
		}
		if self.unselected.is_some() {
			let offset = mat.absolute_byte_offset();
			return self.unselected_line(true, mat.bytes(), mat.line_number(), offset);
		}
		if self.opts.select_none {
			// No line is selected, and the search reads on to the end, but
			// `-q` stops at the first line `-v` would select, with it found.
			if self.opts.quiet {
				self.any_match = true;
			}
			return Ok(!self.opts.quiet);
		}
		if self.count_reached() {
			return self.context_line(mat.bytes(), mat.line_number(), mat.absolute_byte_offset());
		}
		self.any_match = true;
		self.match_count += 1;
		if self.opts.quiet
			|| self.opts.files_with_matches
			|| self.opts.files_without_match
			|| self.binary_summary()
		{
			return Ok(false);
		}
		if self.opts.count {
			return Ok(true);
		}
		self.separate(mat.absolute_byte_offset(), mat.bytes().len())?;
		if self.opts.only_matching {
			self.print_only_matching(mat.bytes(), mat.line_number(), mat.absolute_byte_offset())?;
		} else {
			self.write_prefix(mat.line_number(), mat.absolute_byte_offset(), b':')?;
			self.write_record(mat.bytes())?;
		}
		if self.count_reached() {
			self.after_left = self.opts.after;
		}
		Ok(true)
	}

	fn context(&mut self, _searcher: &Searcher, ctx: &SinkContext<'_>) -> Result<bool, io::Error> {
		if self.unselected.is_some() {
			let offset = ctx.absolute_byte_offset();
			return self.unselected_line(false, ctx.bytes(), ctx.line_number(), offset);
		}
		self.context_line(ctx.bytes(), ctx.line_number(), ctx.absolute_byte_offset())
	}

	fn binary_data(
		&mut self,
		_searcher: &Searcher,
		_binary_byte_offset: u64,
	) -> Result<bool, io::Error> {
		self.binary = true;
		if self.opts.binary_files == BinaryFiles::WithoutMatch {
			self.any_match = false;
			self.match_count = 0;
			return Ok(false);
		}
		Ok(true)
	}

	fn finish(&mut self, _searcher: &Searcher, _: &SinkFinish) -> Result<(), io::Error> {
		if let Some(mut state) = self.unselected.take() {
			// The trailing context left at the end of the input.
			return if self.binary_summary() { Ok(()) } else { self.print_pending(&mut state) };
		}
		if self.opts.quiet {
			return Ok(());
		}
		if self.binary_summary() && self.any_match {
			self.out.write_all(b"Binary file ")?;
			self.out.write_all(self.display)?;
			self.out.write_all(b" matches")?;
			self.out.write_all(&[self.opts.record.terminator])?;
			return self.flush_record();
		}
		if self.opts.files_with_matches {
			if self.any_match {
				self.write_path_record()?;
			}
		} else if self.opts.files_without_match {
			if !self.any_match {
				self.write_path_record()?;
			}
		} else if self.opts.count {
			self.opts.record.write_count_record(
				self.out,
				self.opts.prefix_filename.then_some(self.display),
				self.match_count,
			)?;
			self.flush_record()?;
		}
		Ok(())
	}
}

/// Cancellation seen by the search workers: raised when either the whole
/// utility body or the directory search they serve is dropped.
#[derive(Clone)]
struct Halt {
	scope: Arc<AtomicBool>,
	outer: Arc<AtomicBool>,
}

impl Halt {
	fn raised(&self) -> bool {
		self.scope.load(Ordering::Relaxed) || self.outer.load(Ordering::Relaxed)
	}
}

/// Raises its flag on drop, halting every task that observes it.
struct HaltGuard(Arc<AtomicBool>);

impl HaltGuard {
	fn new() -> (Self, Arc<AtomicBool>) {
		let flag = Arc::new(AtomicBool::new(false));
		(Self(Arc::clone(&flag)), flag)
	}
}

impl Drop for HaltGuard {
	fn drop(&mut self) {
		self.0.store(true, Ordering::Relaxed);
	}
}

/// Bytes requested per asynchronous input read.
const READ_CHUNK: usize = 64 * 1024;

/// Bytes GNU grep 3.11 asks for in its first read of an input: `-L -m 0`
/// reads this much of standard input before it lists it.
const FIRST_READ: usize = 96 * 1024;

/// Whether the search is `-L -m 0`, which selects no line: as GNU grep does,
/// it lists each input once its first read returns, and never runs the
/// matcher.
const fn lists_unmatched(opts: &Options) -> bool {
	matches!(opts.max_count, Some(0)) && opts.files_without_match
}

fn display_path_for_operand(operand: &OsStr, resolved: &Path, path: &Path) -> PathBuf {
	let rel = path.strip_prefix(resolved).unwrap_or(path);
	if rel.is_empty() {
		PathBuf::from(operand)
	} else {
		Path::new(operand).join(rel)
	}
}

/// One searched file's output, handed to the consumer in path order.
struct FileSearch {
	out:          Vec<u8>,
	err:          Vec<u8>,
	had_error:    bool,
	matched:      io::Result<bool>,
	/// See [`Searched::opened_group`].
	opened_group: bool,
}

impl FileSearch {
	/// Writes the group separator when the file started a group of lines and
	/// an earlier input started one or selected a line (`grouped`): the file
	/// was searched as though none had.
	fn write_separator(&self, out: &mut impl Write, opts: &Options, grouped: bool) -> io::Result<()> {
		if self.opened_group && grouped {
			opts.write_group_separator(out)?;
		}
		Ok(())
	}
}

/// What the search of one input tells the inputs after it, also when an error
/// ended it early: the lines it printed before that keep their separators.
struct Searched {
	/// Whether the input selected a line.
	matched:      bool,
	/// Whether it started a group of lines: printed a line, or, under `-v`
	/// with a negative `-m`, began a run. An input searched as though no
	/// earlier input had started one or selected a line gets the group
	/// separator before its output when one had.
	opened_group: bool,
}

/// What one search worker reuses across files: its searcher, read buffer, output buffer, and the opener of a walked tree's files.
struct Worker {
	searcher: Searcher,
	buf:      Vec<u8>,
	out:      Vec<u8>,
	opener:   Option<Opener>,
	/// Reused for the path of each listed file.
	path:     PathBuf,
	/// Reused for the displayed name of each listed file.
	display:  PathBuf,
}

/// How a worker opens a listed file: below the walk's root handle with no
/// symlink followed on the way, for a walk that does not follow symlinks
/// (`-r`); by path through the file's directory, for a native walk that does
/// (`-R`).
enum Opener {
	Beneath(pi_walker::fs::Session, Arc<pi_walker::fs::Dir>),
	Path(FileOpener),
}

/// A file being searched.
enum Input {
	/// A regular file a walk listed, opened by the walker.
	Listed(pi_walker::fs::File),
	Source(stdio::Source),
}

impl Input {
	/// The identity of the file that was opened, read from the handle rather
	/// than from the path it was opened by.
	async fn metadata(&self) -> Option<pi_vfs::Metadata> {
		match self {
			Self::Listed(file) => file.metadata_async().await.ok(),
			Self::Source(source) => source.handle_metadata().await,
		}
	}

	/// Reads up to `buf.len()` bytes; 0 at end of input.
	async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		match self {
			Self::Listed(file) => {
				// Reads never suspend: spend the coop budget so a long run
				// still yields and its cancellation takes effect.
				tokio::task::coop::consume_budget().await;
				file.read(buf).await
			},
			Self::Source(source) => source.read(buf).await,
		}
	}
}

impl Worker {
	/// Hands the file's output to the consumer, leaving an empty buffer in place when nothing was written.
	fn take_out(&mut self) -> Vec<u8> {
		if self.out.is_empty() {
			Vec::new()
		} else {
			std::mem::take(&mut self.out)
		}
	}
}

/// The walked files of a directory operand, searched by index.
struct Listed {
	layer: pi_walker::Fs,
	files: walk::Collection,
}

/// Everything the concurrent per-file searches of one directory operand share.
struct DirSearch<M> {
	fs:       pi_vfs::Fs,
	/// The directory operand's files, opened through each worker's
	/// [`Opener`]. `None` for a file operand.
	listed:   Option<Listed>,
	halt:     Halt,
	operand:  OsString,
	resolved: PathBuf,
	matcher:  M,
	searcher: SearcherBuilder,
	opts:     Options,
	/// The file stdout lands in, when the refusal in [`DirSearch::refused`]
	/// is on and stdout is a regular file.
	stdout:   Option<StdoutFile>,
}

impl<M: Matcher + Send + Sync + 'static> DirSearch<M> {
	/// A worker whose searcher is built once from the shared builder.
	fn worker(&self) -> Worker {
		Worker {
			searcher: self.searcher.build(),
			buf:      vec![0u8; READ_CHUNK],
			out:      Vec::new(),
			opener:   self.listed.as_ref().and_then(|listed| match listed.files.root_dir() {
				Some(root) => Some(Opener::Beneath(listed.layer.session(), Arc::clone(root))),
				None => listed
					.layer
					.is_native()
					.then(|| Opener::Path(FileOpener::new(&listed.layer))),
			}),
			path:     PathBuf::new(),
			display:  PathBuf::new(),
		}
	}

	/// Classifies one file's search result; a broken pipe stops the search, any other error is reported per file.
	/// What the file selected and printed before an error counts as for a file searched to its end.
	fn finish(&self, display_path: &Path, searched: (Searched, io::Result<()>), out: Vec<u8>) -> FileSearch {
		let (searched, outcome) = searched;
		let mut err = Vec::new();
		let mut had_error = false;
		let matched = match outcome {
			Ok(()) => Ok(searched.matched),
			// Propagate BrokenPipe to stop the search; the host maps its status.
			Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Err(error),
			Err(error) => {
				had_error = true;
				if !self.opts.no_messages {
					let _ = writeln!(
						err,
						"grep: {}: {}",
						display_path.display(),
						describe_search_error(&error)
					);
				}
				Ok(searched.matched)
			},
		};
		FileSearch { out, err, had_error, matched, opened_group: searched.opened_group }
	}

	/// Pushes `input` through the worker's searcher into its output buffer, failing with the cancellation error once the halt is raised.
	/// The file is searched as though no earlier input had started a group of lines (see [`Searched::opened_group`]). Returns what it
	/// selected and started, also when an error ended it early, with that error.
	async fn push_input(
		&self,
		input: &mut Input,
		display: &[u8],
		worker: &mut Worker,
	) -> (Searched, io::Result<()>) {
		let Worker { searcher, buf, out, .. } = worker;
		if lists_unmatched(&self.opts) {
			let listed = async {
				if self.halt.raised() {
					return Err(pi_vfs::cancelled());
				}
				input.read(buf).await?;
				self.opts.record.write_path_record(out, Some(display))
			}
			.await;
			return (Searched { matched: false, opened_group: false }, listed);
		}
		let terminator = bound_terminator(searcher, &self.matcher);
		let mut sink = GrepSink {
			out,
			matcher: &self.matcher,
			display,
			opts: &self.opts,
			match_count: 0,
			any_match: false,
			binary: false,
			last_end: None,
			after_left: 0,
			unselected: self.opts.unselected_context.then(UnselectedContext::default),
			grouped: false,
			opened_group: false,
		};
		let mut search = searcher.search_push(&self.matcher, &mut sink);
		let pushed = async {
			let mut run = 0;
			loop {
				if self.halt.raised() {
					return Err(pi_vfs::cancelled());
				}
				let read = input.read(buf).await?;
				if read == 0 {
					break;
				}
				check_run(terminator, &mut run, &buf[..read])?;
				if !search.push(&buf[..read])? {
					break;
				}
			}
			search.finish()
		}
		.await;
		(Searched { matched: sink.any_match, opened_group: sink.opened_group }, pushed)
	}

	/// Opens `path`, the listed file at walk-relative `rel` (`None` for a file
	/// operand). A walk that does not follow symlinks opens it below the
	/// walk's root with no symlink followed on the way, and never by path, so
	/// a symlink swapped in since the listing is refused. A symlink that is the
	/// file itself (its directory still opens below the root) is skipped with
	/// no message and no error status (`None`), as GNU grep skips a file whose
	/// `O_NOFOLLOW` open finds a symlink; one on the way to it is an error.
	/// Otherwise a native tree's file opens through the worker's by-path
	/// opener, and anything that fails there (a special file, an error)
	/// through `fs`, which reports it as a standalone open would.
	async fn open(&self, worker: &mut Worker, rel: Option<&[u8]>, path: &Path) -> io::Result<Option<Input>> {
		match (&mut worker.opener, rel) {
			(Some(Opener::Beneath(session, root)), Some(rel)) => {
				return match session.open_file_beneath(root, rel).await {
					Ok((file, _)) => Ok(Some(Input::Listed(file))),
					Err(err) if pi_walker::fs::is_symlink_refusal(&err) => {
						let parent = rel
							.iter()
							.rposition(|&b| pi_walker::fs::is_rel_separator(b))
							.map(|at| &rel[..at]);
						let file_is_the_link = match parent {
							Some(parent) => session.open_dir_beneath(root, parent).await.is_ok(),
							None => true,
						};
						if file_is_the_link { Ok(None) } else { Err(err) }
					},
					Err(err) => Err(err),
				};
			},
			(Some(Opener::Path(opener)), Some(_)) if self.fs.is_native_local(path) => {
				if let Ok(file) = opener.open(path).await {
					return Ok(Some(Input::Listed(file)));
				}
			},
			_ => {},
		}
		stdio::Source::open(&self.fs, path).await.map(|source| Some(Input::Source(source)))
	}

	/// Searches the `index`th listed file, its paths built in the worker's
	/// buffers.
	async fn search_listed(&self, worker: &mut Worker, index: usize) -> FileSearch {
		let listed = self.listed.as_ref().expect("a directory search lists its files");
		let rel = listed.files.get(index).path;
		let (mut path, mut display) = (std::mem::take(&mut worker.path), std::mem::take(&mut worker.display));
		listed.layer.join_into(&mut path, &self.resolved, rel);
		if listed.layer.is_native() {
			listed.layer.join_into(&mut display, Path::new(&self.operand), rel);
		} else {
			display = display_path_for_operand(&self.operand, &self.resolved, &path);
		}
		let found = self.search_at(worker, Some(rel), &path, &display).await;
		(worker.path, worker.display) = (path, display);
		found
	}

	async fn search(&self, worker: &mut Worker, path: &Path) -> FileSearch {
		let display_path = display_path_for_operand(&self.operand, &self.resolved, path);
		self.search_at(worker, None, path, &display_path).await
	}

	/// The search of a file that is also the file stdout lands in, refused
	/// the way GNU grep refuses it: the matches written into the file would
	/// be read back and matched again, so the file grows without bound.
	fn refused(&self, display_path: &Path) -> FileSearch {
		let mut err = Vec::new();
		if !self.opts.no_messages {
			let _ = writeln!(
				err,
				"grep: {}: input file is also the output",
				display_path.display()
			);
		}
		FileSearch { out: Vec::new(), err, had_error: true, matched: Ok(false), opened_group: false }
	}

	/// Whether `input` — already opened — is the file stdout lands in.
	///
	/// The decision is made on the handle that was opened, as GNU grep's
	/// `SAME_INODE (st, out_stat)` is, so a path replaced or a symlink
	/// retargeted between the walk and the open cannot slip past the refusal.
	async fn is_output_file(&self, input: &Input) -> bool {
		let Some(stdout) = &self.stdout else {
			return false;
		};
		match input.metadata().await {
			Some(opened) => stdout.matches(&opened),
			None => false,
		}
	}

	async fn search_at(
		&self,
		worker: &mut Worker,
		rel: Option<&[u8]>,
		path: &Path,
		display_path: &Path,
	) -> FileSearch {
		match self.open(worker, rel, path).await {
			Ok(None) => FileSearch {
				out:          Vec::new(),
				err:          Vec::new(),
				had_error:    false,
				matched:      Ok(false),
				opened_group: false,
			},
			Ok(Some(mut input)) => {
				if self.opts.refuse_output_file && self.is_output_file(&input).await {
					return self.refused(display_path);
				}
				let searched = self
					.push_input(&mut input, display_path.as_os_str().as_encoded_bytes(), worker)
					.await;
				self.finish(display_path, searched, worker.take_out())
			},
			Err(error) => {
				let mut err = Vec::new();
				if !self.opts.no_messages {
					let _ = writeln!(err, "grep: {}: {error}", display_path.display());
				}
				FileSearch { out: Vec::new(), err, had_error: true, matched: Ok(false), opened_group: false }
			},
		}
	}
}

/// Recursively searches a directory operand ([`exec::adaptive`]: inline, then on parallel workers), pruning
/// excluded directories and writing each file's output in path order. `grouped` says an earlier input started a
/// group of lines or selected a line, and is set as this operand's files do; each file is searched as though
/// none had, and gets its group separator as its output is written.
#[allow(clippy::too_many_arguments)]
async fn search_dir<M: Matcher + Clone + Send + Sync + 'static, W: Write + Send>(
	host: &mut Host,
	operand: &OsStr,
	resolved: &Path,
	matcher: &M,
	searcher: &SearcherBuilder,
	opts: &Options,
	rules: &PathRules,
	follow_links: bool,
	outer: &Arc<AtomicBool>,
	grouped: &mut bool,
	out: &mut W,
	had_error: &mut bool,
) -> io::Result<bool> {
	let vfs = host.vfs();
	let (_guard, scope) = HaltGuard::new();
	let layer = pi_walker::Fs::new(&vfs, resolved);
	let walk_opts = walk::Options { hidden: true, follow_links, ..walk::Options::default() };
	let filter_rules = Arc::new(rules.clone());
	let collected = walk::collect(&layer, resolved, &walk_opts, true, move |_, entry| {
		let rel = entry.rel_path();
		match entry.file_type {
			FileType::Dir if !filter_rules.allows_dir(rel) => walk::Action::SkipDir,
			FileType::File if filter_rules.allows_file(rel) => walk::Action::Continue,
			_ => walk::Action::Skip,
		}
	})
	.await;
	let files = match collected {
		Ok(files) => files,
		Err(walk::WalkError::Root { path, error }) => {
			*had_error = true;
			if !opts.no_messages {
				let display_path = display_path_for_operand(operand, resolved, &path);
				let _ = writeln!(host.stderr, "grep: {}: {error}", display_path.display());
			}
			return Ok(false);
		},
	};
	#[cfg(test)]
	crate::host::run_hook(resolved);
	let mut errors: Vec<_> = files.errors().iter().collect();
	errors.sort_unstable_by(|a, b| a.path.cmp(&b.path));
	for error in errors {
		*had_error = true;
		if !opts.no_messages {
			let display_path = display_path_for_operand(operand, resolved, &error.path);
			let _ = writeln!(host.stderr, "grep: {}: {}", display_path.display(), error.error);
		}
	}
	let count = files.len();
	let workers = if opts.line_buffered { 1 } else { walk_opts.parallelism(&layer) };
	let shared = Arc::new(DirSearch {
		fs:       vfs.clone(),
		listed:   Some(Listed { layer, files }),
		halt:     Halt { scope, outer: Arc::clone(outer) },
		operand:  operand.to_owned(),
		resolved: resolved.to_owned(),
		matcher:  matcher.clone(),
		searcher: searcher.clone(),
		opts:     opts.clone(),
		stdout:   host.stdout_file().await,
	});
	let mut any = false;
	let mut failed = None;
	let mut pace = host.output_pace();
	let mut results = exec::adaptive(0..count, workers, exec::INLINE_BUDGET, || shared.worker(), {
		let shared = Arc::clone(&shared);
		move |mut worker: Worker, index: usize| {
			let shared = Arc::clone(&shared);
			async move {
				let found = shared.search_listed(&mut worker, index).await;
				(worker, found)
			}
		}
	});
	while let Some(found) = results.next().await {
		// Most files print nothing; their empty writes are skipped.
		if !found.out.is_empty() || found.opened_group {
			let written = found
				.write_separator(out, opts, *grouped)
				.and_then(|()| out.write_all(&found.out))
				.and_then(|()| if opts.line_buffered { out.flush() } else { Ok(()) });
			if let Err(error) = written {
				failed = Some(error);
				break;
			}
		}
		if !found.err.is_empty() {
			let _ = host.stderr.write_all(&found.err);
		}
		let delivered = if opts.line_buffered || !results.next_ready() {
			host.flush_output().await
		} else {
			host.pace_output(&mut pace).await
		};
		if let Err(error) = delivered {
			failed = Some(error);
			break;
		}
		*had_error |= found.had_error;
		match found.matched {
			Ok(matched) => {
				any |= matched;
				*grouped |= matched || found.opened_group;
			},
			Err(error) => {
				failed = Some(error);
				break;
			},
		}
		if opts.quiet && any {
			break;
		}
	}
	drop(results);
	if let Some(error) = failed {
		return Err(error);
	}
	Ok(any)
}

async fn read_auxiliary_file(host: &mut Host, path: &OsStr) -> Result<Vec<u8>, String> {
	let result = if path == OsStr::new("-") {
		let mut bytes = Vec::new();
		match host.read_stdin_to_end(&mut bytes, MAX_LINE_BYTES).await {
			Ok(_) => Ok(bytes),
			Err(error) if error.kind() == io::ErrorKind::OutOfMemory => Err(io::Error::other(format!(
				"pattern file larger than {} MiB",
				MAX_LINE_BYTES >> 20
			))),
			Err(error) => Err(error),
		}
	} else {
		read_pattern_file(&host.vfs(), &host.resolve(path)).await
	};
	result.map_err(|error| format!("{}: {error}", path.display()))
}

/// The patterns of `bytes` as the lines of a pattern file: split at each
/// newline, the one that ends the file not starting another.
fn pattern_file_patterns(bytes: &[u8]) -> Vec<Vec<u8>> {
	if bytes.is_empty() {
		return Vec::new();
	}
	let body = bytes.strip_suffix(b"\n").unwrap_or(bytes);
	body.split(|&byte| byte == b'\n').map(<[u8]>::to_vec).collect()
}

/// The patterns of one argument: split at each newline.
fn argument_patterns(pattern: &OsStr) -> impl Iterator<Item = Vec<u8>> {
	pattern.as_encoded_bytes().split(|&byte| byte == b'\n').map(<[u8]>::to_vec)
}

async fn resolve_patterns(
	host: &mut Host,
	cli: &GrepArgs,
) -> Result<(Vec<Vec<u8>>, Vec<OsString>), String> {
	let has_explicit_patterns = !cli.patterns.is_empty() || !cli.pattern_files.is_empty();
	let mut patterns = Vec::new();
	let mut files = Vec::new();

	if has_explicit_patterns {
		for pattern in &cli.patterns {
			patterns.extend(argument_patterns(pattern));
		}
		for path in &cli.pattern_files {
			patterns.extend(pattern_file_patterns(&read_auxiliary_file(host, path).await?));
		}
		files.clone_from(&cli.args);
		return Ok((patterns, files));
	}

	let mut args = cli.args.iter();
	let Some(pattern) = args.next() else {
		return Err("no pattern given\nUsage: grep [OPTION]... PATTERN [FILE]...".to_owned());
	};
	patterns.extend(argument_patterns(pattern));
	files.extend(args.cloned());
	Ok((patterns, files))
}

async fn collect_rule_specs(
	host: &mut Host,
	cli: &GrepArgs,
	matches: &ArgMatches,
) -> Result<(Vec<RuleSpec>, Vec<RuleSpec>), String> {
	let mut files = Vec::new();
	if let Some(indices) = matches.indices_of("include") {
		for (index, pattern) in indices.zip(&cli.include) {
			files.push(RuleSpec { index, include: true, pattern: os_bytes_lossy(pattern).into_owned() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude") {
		for (index, pattern) in indices.zip(&cli.exclude) {
			files.push(RuleSpec { index, include: false, pattern: os_bytes_lossy(pattern).into_owned() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude_from") {
		for (index, path) in indices.zip(&cli.exclude_from) {
			for pattern in pattern_file_patterns(&read_auxiliary_file(host, path).await?) {
				files.push(RuleSpec { index, include: false, pattern });
			}
		}
	}

	let mut dirs = Vec::new();
	if let Some(indices) = matches.indices_of("include_dir") {
		for (index, pattern) in indices.zip(&cli.include_dir) {
			dirs.push(RuleSpec { index, include: true, pattern: os_bytes_lossy(pattern).into_owned() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude_dir") {
		for (index, pattern) in indices.zip(&cli.exclude_dir) {
			dirs.push(RuleSpec { index, include: false, pattern: os_bytes_lossy(pattern).into_owned() });
		}
	}
	Ok((files, dirs))
}

fn compile_rules(mut specs: Vec<RuleSpec>) -> Result<Vec<PathRule>, String> {
	specs.sort_by_key(|spec| spec.index);
	specs
		.into_iter()
		.map(|spec| {
			let matcher = match std::str::from_utf8(&spec.pattern) {
				Ok(pattern) => {
					RuleMatcher::Text(Glob::new(pattern).map_err(|error| format!("{pattern}: {error}"))?.compile_matcher())
				},
				Err(_) => {
					let text = crate::host::StandIns::avoiding([spec.pattern.as_slice()]).text(&spec.pattern).into_owned();
					if let Err(error) = Glob::new(&text) {
						return Err(format!("{}: {error}", String::from_utf8_lossy(&spec.pattern)));
					}
					let mut globs = BytePatterns::new(rule_glob);
					globs.push(&spec.pattern);
					RuleMatcher::Bytes(globs)
				},
			};
			Ok(PathRule { include: spec.include, matcher })
		})
		.collect()
}

/// A glob of a rule, checked when it was given.
fn rule_glob(pattern: &str) -> GlobMatcher {
	Glob::new(pattern)
		.or_else(|_| Glob::new(&globset::escape(pattern)))
		.expect("an escaped glob compiles")
		.compile_matcher()
}

async fn build_path_rules(host: &mut Host, cli: &GrepArgs, matches: &ArgMatches) -> Result<PathRules, String> {
	let (files, dirs) = collect_rule_specs(host, cli, matches).await?;
	Ok(PathRules { files: compile_rules(files)?, dirs: compile_rules(dirs)? })
}

/// Largest line, in bytes, one search may buffer; `grep` and `rg` share it.
/// Both run inside the host process, so their line buffer is the host's
/// memory: without a bound, a file with no line terminator (a sparse file reads
/// as one endless run of NUL bytes) grows it until the kernel kills the host. A
/// longer line is reported as an error for that file and the search goes on.
/// Pattern files (`-f`) are held to the same size.
pub(crate) const MAX_LINE_BYTES: usize = 256 * 1024 * 1024;

/// The searcher's own allocation cap, a backstop behind [`check_run`].
///
/// The bound stops a run one read past [`MAX_LINE_BYTES`], so the buffer needs
/// that much room plus one read's worth of growth before the typed error fires;
/// retained context lines can still push it over, and that rarer failure is
/// reported with the searcher's own message.
pub(crate) const SEARCH_HEAP_LIMIT: usize = MAX_LINE_BYTES + (1 << 20);

/// A search stopped because one record outgrew [`MAX_LINE_BYTES`].
#[derive(Debug)]
pub(crate) struct LineLimitExceeded {
	/// The searcher buffers the whole file (multi-line search), not one line.
	whole_file: bool,
}

impl fmt::Display for LineLimitExceeded {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		let what = if self.whole_file { "file larger than" } else { "line longer than" };
		write!(f, "{what} {} MiB, not searched", MAX_LINE_BYTES >> 20)
	}
}

impl std::error::Error for LineLimitExceeded {}

/// The record terminator `searcher` buffers up to, or `None` when it buffers
/// the whole input (multi-line search).
pub(crate) fn bound_terminator<M: Matcher>(searcher: &Searcher, matcher: M) -> Option<u8> {
	(!searcher.multi_line_with_matcher(matcher)).then(|| searcher.line_terminator().as_byte())
}

/// Accounts one more `chunk` of input against [`MAX_LINE_BYTES`], failing with
/// a typed [`LineLimitExceeded`] instead of letting the searcher's buffer grow.
/// In line mode `run` is the unterminated run carried over from the previous
/// chunks; in whole-file mode (no terminator) every byte counts.
pub(crate) fn check_run(terminator: Option<u8>, run: &mut usize, chunk: &[u8]) -> io::Result<()> {
	let n = chunk.len();
	// Lines strictly inside one read are shorter than the read, which the
	// searcher's heap limit already bounds; only the run crossing into
	// this read and the one left open at its end can grow without bound.
	let (crossing, open) = match terminator {
		Some(byte) => match memchr::memchr(byte, chunk) {
			Some(first) => (*run + first, n - memchr::memrchr(byte, chunk).map_or(0, |last| last + 1)),
			None => (*run + n, *run + n),
		},
		None => (*run + n, *run + n),
	};
	if crossing.max(open) > MAX_LINE_BYTES {
		return Err(io::Error::other(LineLimitExceeded { whole_file: terminator.is_none() }));
	}
	*run = open;
	Ok(())
}

/// The message for a failed search: [`LineLimitExceeded`] says which bound it
/// hit, anything else reads as reported.
pub(crate) fn describe_search_error(error: &io::Error) -> String {
	match error.get_ref().and_then(|inner| inner.downcast_ref::<LineLimitExceeded>()) {
		Some(limit) => limit.to_string(),
		None => error.to_string(),
	}
}

/// Reads a pattern file (`-f`, FIFOs and `<(…)` included) without blocking,
/// refusing one larger than [`MAX_LINE_BYTES`].
pub(crate) async fn read_pattern_file(fs: &pi_vfs::Fs, path: &Path) -> io::Result<Vec<u8>> {
	let mut bytes = Vec::new();
	let mut source = stdio::Source::open(fs, path).await?;
	match source.read_to_end(&mut bytes, MAX_LINE_BYTES).await {
		Ok(_) => Ok(bytes),
		Err(error) if error.kind() == io::ErrorKind::OutOfMemory => {
			Err(io::Error::other(format!("pattern file larger than {} MiB", MAX_LINE_BYTES >> 20)))
		},
		Err(error) => Err(error),
	}
}

fn build_searcher(cli: &GrepArgs, opts: &Options, max_count: Option<u64>) -> SearcherBuilder {
	let binary_detection = if cli.null_data || opts.binary_files == BinaryFiles::Text {
		BinaryDetection::none()
	} else if opts.binary_files == BinaryFiles::WithoutMatch {
		BinaryDetection::quit(b'\0')
	} else {
		BinaryDetection::convert(b'\0')
	};
	let mut builder = SearcherBuilder::new();
	builder
		.line_number(opts.line_number)
		.before_context(opts.before)
		.after_context(opts.after)
		.invert_match(cli.invert)
		.binary_detection(binary_detection)
		.max_matches(max_count)
		.heap_limit(Some(SEARCH_HEAP_LIMIT));
	if cli.null_data {
		builder.line_terminator(LineTerminator::byte(b'\0'));
	}
	if opts.unselected_context {
		// The sink sees every line and prints the context; see
		// [`UnselectedContext`].
		builder.passthru(true);
	}
	builder
}

/// Searches stdin chunk by chunk, flushing output after each chunk so matches
/// are visible before end of input. `grouped` says an earlier input started a
/// group of lines or selected a line. Returns what it selected and started,
/// also when an error ended it early, with that error.
async fn search_stdin<M: Matcher + Clone + Send + Sync + 'static>(
	host: &mut Host,
	matcher: &M,
	builder: &SearcherBuilder,
	display: Vec<u8>,
	opts: &Options,
	grouped: bool,
	out: &mut impl Write,
) -> (Searched, io::Result<()>) {
	if lists_unmatched(opts) {
		let listed = async {
			let mut buf = vec![0u8; FIRST_READ];
			host.read_stdin(&mut buf).await?;
			opts.record.write_path_record(out, Some(display.as_slice()))?;
			host.flush_output().await
		}
		.await;
		return (Searched { matched: false, opened_group: false }, listed);
	}
	let mut searcher = builder.build();
	let terminator = bound_terminator(&searcher, matcher);
	let mut sink = GrepSink {
		out,
		matcher,
		display: &display,
		opts,
		match_count: 0,
		any_match: false,
		binary: false,
		last_end: None,
		after_left: 0,
		unselected: opts
			.unselected_context
			.then(|| UnselectedContext { used: grouped, ..UnselectedContext::default() }),
		grouped,
		opened_group: false,
	};
	let mut search = searcher.search_push(matcher, &mut sink);
	let mut buf = vec![0u8; READ_CHUNK];
	let pushed = async {
		let mut run = 0;
		loop {
			let read = host.read_stdin(&mut buf).await?;
			if read == 0 {
				break;
			}
			check_run(terminator, &mut run, &buf[..read])?;
			let more = search.push(&buf[..read])?;
			host.flush_output().await?;
			if !more {
				break;
			}
		}
		search.finish()?;
		host.flush_output().await
	}
	.await;
	(Searched { matched: sink.any_match, opened_group: sink.opened_group }, pushed)
}

#[allow(clippy::too_many_arguments)]
async fn execute_search<M: Matcher + Clone + Send + Sync + 'static>(
	host: &mut Host,
	cli: &GrepArgs,
	matcher: &M,
	files: &[OsString],
	directory_action: DirectoryAction,
	follow_links: bool,
	rules: &PathRules,
	opts: &Options,
	max_count: Option<u64>,
) -> i32 {
	let builder = build_searcher(cli, opts, max_count);
	let fs = host.vfs();
	let (_guard, outer) = HaltGuard::new();
	let mut out = host.stdout_writer();
	let mut any_match = false;
	// Whether an input started a group of lines or selected a line; see
	// [`Searched`].
	let mut grouped = false;
	let mut had_error = false;

	for operand in files {
		if opts.quiet && any_match {
			break;
		}

		if operand == OsStr::new("-") {
			// `--label` names standard input everywhere else, so it names it
			// in the refusal diagnostic too.
			let input_name = cli.label.as_deref().unwrap_or_else(|| OsStr::new("(standard input)"));
			if opts.refuse_output_file && host.stdin_is_stdout().await {
				// GNU grep refuses standard input that is the file its output
				// lands in: the matches it writes would be read back and
				// matched again, so the input is never read.
				had_error = true;
				if !opts.no_messages {
					let _ = writeln!(
						host.stderr,
						"grep: {}: input file is also the output",
						input_name.to_string_lossy()
					);
				}
				continue;
			}
			let display = input_name.as_encoded_bytes();
			let (searched, outcome) =
				search_stdin(host, matcher, &builder, display.to_vec(), opts, grouped, &mut out).await;
			// What it selected or started before an error counts too.
			any_match |= searched.matched;
			grouped |= searched.matched || searched.opened_group;
			match outcome {
				Ok(()) => {},
				// Abort remaining work; the host maps the BrokenPipe status.
				Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
					return crate::host::SIGPIPE_EXIT_CODE;
				},
				Err(error) => {
					had_error = true;
					if !opts.no_messages {
						let _ = writeln!(
							host.stderr,
							"grep: (standard input): {}",
							describe_search_error(&error)
						);
					}
				},
			}
			continue;
		}

		let resolved = host.resolve(operand);
		match fs.metadata(&resolved).await {
			Ok(metadata) if metadata.is_dir() => match directory_action {
				DirectoryAction::Recurse => {
					if rules.allows_dir(Path::new(operand)) {
						match search_dir(
							host,
							operand.as_os_str(),
							&resolved,
							matcher,
							&builder,
							opts,
							rules,
							follow_links,
							&outer,
							&mut grouped,
							&mut out,
							&mut had_error,
						)
						.await
						{
							Ok(matched) => any_match |= matched,
							Err(_) => return crate::host::SIGPIPE_EXIT_CODE,
						}
					}
				},
				DirectoryAction::Skip => {},
				DirectoryAction::Read => {
					had_error = true;
					if !opts.no_messages {
						let _ = writeln!(
							host.stderr,
							"grep: {}: Is a directory",
							operand.display()
						);
					}
				},
			},
			Ok(metadata) => {
				if cli.devices == Some(DeviceAction::Skip) && !metadata.is_file() {
					continue;
				}
				if !rules.allows_file(Path::new(operand)) {
					continue;
				}
				let shared = DirSearch {
					fs:       fs.clone(),
					listed:   None,
					halt:     Halt { scope: Arc::clone(&outer), outer: Arc::clone(&outer) },
					operand:  operand.clone(),
					resolved: resolved.clone(),
					matcher:  matcher.clone(),
					searcher: builder.clone(),
					opts:     opts.clone(),
					stdout:   host.stdout_file().await,
				};
				// Its own task, so dropping this body (cancellation) raises the
				// halt flag the search checks between reads.
				let path = resolved.clone();
				let found = match tokio::spawn(async move {
					let mut worker = shared.worker();
					shared.search(&mut worker, &path).await
				})
				.await
				{
					Ok(found) => found,
					Err(join) => std::panic::resume_unwind(join.into_panic()),
				};
				let written = found
					.write_separator(&mut out, opts, grouped)
					.and_then(|()| out.write_all(&found.out))
					.and_then(|()| if opts.line_buffered { out.flush() } else { Ok(()) });
				if written.is_err() {
					return crate::host::SIGPIPE_EXIT_CODE;
				}
				let _ = host.stderr.write_all(&found.err);
				if host.flush_output().await.is_err() {
					return crate::host::SIGPIPE_EXIT_CODE;
				}
				had_error |= found.had_error;
				match found.matched {
					Ok(matched) => {
						any_match |= matched;
						grouped |= matched || found.opened_group;
					},
					Err(_) => return crate::host::SIGPIPE_EXIT_CODE,
				}
			},
			Err(error) => {
				had_error = true;
				if !opts.no_messages {
					let _ = writeln!(
						host.stderr,
						"grep: {}: {}",
						operand.display(),
						crate::host::strip_errno(&error)
					);
				}
			},
		}
	}

	if let Err(error) = out.flush() {
		if error.kind() == io::ErrorKind::BrokenPipe {
			return crate::host::SIGPIPE_EXIT_CODE;
		}
	}
	if host.flush_output().await.is_err() {
		return crate::host::SIGPIPE_EXIT_CODE;
	}
	exit_status(opts.quiet, any_match, had_error)
}

impl AsyncUtility for Grep {
	const NAME: &'static str = "grep";
	const USAGE_ERROR: u8 = 2;
	/// grep must not read the file its own output lands in.
	const CHECKS_STDOUT_PATH: bool = true;

	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		Ok(normalize_context_args(argv))
	}

	async fn run(self, host: &mut Host) -> i32 {
		let cli = self.cli;
		let matches = self.matches;

	let (mut patterns, mut files) = match resolve_patterns(host, &cli).await {
		Ok(resolved) => resolved,
		Err(error) => {
			let _ = writeln!(host.stderr, "grep: {error}");
			return 2;
		},
	};
	let directory_action = resolve_directory_action(&cli, &matches);
	if files.is_empty() {
		files.push(OsString::from(if directory_action == DirectoryAction::Recurse {
			"."
		} else {
			"-"
		}));
	}

	let max_count = resolve_max_count(&cli);
	let rules = match build_path_rules(host, &cli, &matches).await {
		Ok(rules) => rules,
		Err(error) => {
			let _ = writeln!(host.stderr, "grep: {error}");
			return 2;
		},
	};
	let (files_with_matches, files_without_match) = resolve_file_list_modes(&matches);
	// `-m 0` selects no line, so GNU grep exits before it compiles a pattern
	// or opens an input, save that `-L` lists each input. `-q` lists nothing,
	// nor does a standard output on the null device, which GNU takes for
	// `-q`.
	if max_count == Some(0) && (!files_without_match || cli.quiet || host.stdout_is_null_device()) {
		return 1;
	}
	// GNU answers with no pattern (`-f` of an empty file) before it opens any
	// input, unless `-v` selects every line: no line can be selected, so it
	// prints no count and reports no missing file. Only `-L`, which lists the
	// files with no selected line, reads them, unless `-q` overrides it.
	if patterns.is_empty() && !cli.invert && (cli.quiet || !files_without_match) {
		return 1;
	}
	// The lines `-v` selects hold no match, and `-c`, `-q`, `-l` and `-L`
	// print none.
	let prints_matches = cli.only_matching
		&& !cli.invert
		&& !cli.count
		&& !cli.quiet
		&& !files_with_matches
		&& !files_without_match;
	let (mut matcher, longest) = match build_matcher(
		host,
		&patterns,
		&cli,
		resolve_match_mode(&matches),
		resolve_ignore_case(&matches),
		prints_matches,
	) {
		Ok(built) => built,
		Err(error) => {
			let _ = writeln!(host.stderr, "grep: {error}");
			return 2;
		},
	};
	// The matcher extends each match `-o` prints, and reads the line once for
	// all of them (`RustMatcher::try_find_iter_at`).
	if let Compiled::Rust(rust) | Compiled::SelectedRust(Selected { print: rust, .. }) = &mut matcher {
		rust.longest = longest;
	}
	// A search that selects no record never writes to the file it reads, so
	// that file is not its own output and the refusal below must stay off. An
	// empty pattern file leaves nothing to match, and an inverted empty
	// pattern matches every record and so selects none. `-x` and `-w`
	// constrain the empty pattern, so they can still select records.
	let zero_patterns = patterns.is_empty();
	let inverted_empty_pattern = cli.invert
		&& !cli.line_regexp
		&& !cli.word
		&& !zero_patterns
		&& patterns.iter().all(|pattern| pattern.is_empty());
	let selects_no_record = (zero_patterns && !cli.invert) || inverted_empty_pattern;
	patterns.clear();

	let suppress_context =
		cli.count || files_with_matches || files_without_match || cli.quiet;
	// GNU prints a `--` between two groups of lines wherever a context option
	// was given, with a count of 0 too, and under `-o`.
	let context_given = !suppress_context
		&& (cli.context.is_some() || cli.before_context.is_some() || cli.after_context.is_some());
	let (before, after) = if suppress_context {
		(0, 0)
	} else {
		resolve_context(&cli)
	};
	let prefix_filename = resolve_filename_prefix(&matches)
		.unwrap_or(directory_action == DirectoryAction::Recurse || files.len() > 1);
	// GNU grep refuses to search the file its own output lands in: the matches
	// it writes would be read back and matched again, so the file grows
	// without bound. It exempts the modes that write at most one line per file
	// (`-q`, `-c`, `-l`, `-L`) and the bounded `-m1`, which stop before their
	// output can feed back into the search, a negative `-m`, as GNU tests the
	// count alone, and the searches that select no record at all.
	let refuse_output_file = !cli.quiet
		&& !cli.count
		&& !files_with_matches
		&& !files_without_match
		&& cli.max_count.is_none_or(|count| count > 1)
		&& !selects_no_record;
	let select_none = cli.invert && cli.max_count.is_some_and(|count| count < 0);
	let opts = Options {
		line_number: cli.line_number,
		byte_offset: cli.byte_offset,
		count: cli.count,
		files_with_matches,
		files_without_match,
		only_matching: cli.only_matching,
		before,
		after,
		no_messages: cli.no_messages,
		quiet: cli.quiet,
		prefix_filename,
		initial_tab: cli.initial_tab,
		record: RecordFormat {
			path_separator: None,
			null_paths:     cli.null_paths,
			terminator:     if cli.null_data { b'\0' } else { b'\n' },
		},
		group_separator: resolve_group_separator(&cli, &matches).filter(|_| context_given),
		line_buffered: cli.line_buffered,
		binary_files: resolve_binary_files(&cli, &matches),
		max_count,
		select_none,
		unselected_context: select_none && context_given,
		refuse_output_file,
	};
	let follow_links = resolve_follow_links(&cli, &matches);

	match matcher {
		Compiled::Rust(matcher) => execute_search(
			host,
			&cli,
			&matcher,
			&files,
			directory_action,
			follow_links,
			&rules,
			&opts,
			max_count,
		)
		.await,
		Compiled::Edges(matcher) => execute_search(
			host,
			&cli,
			&matcher,
			&files,
			directory_action,
			follow_links,
			&rules,
			&opts,
			max_count,
		)
		.await,
		Compiled::Pcre(matcher) => execute_search(
			host,
			&cli,
			&matcher,
			&files,
			directory_action,
			follow_links,
			&rules,
			&opts,
			max_count,
		)
		.await,
		Compiled::SelectedRust(matcher) => execute_search(
			host,
			&cli,
			&matcher,
			&files,
			directory_action,
			follow_links,
			&rules,
			&opts,
			max_count,
		)
		.await,
		Compiled::SelectedEdges(matcher) => execute_search(
			host,
			&cli,
			&matcher,
			&files,
			directory_action,
			follow_links,
			&rules,
			&opts,
			max_count,
		)
		.await,
	}
}
}

/// Unicode 16.0's simple upper-case mappings, the upper cases glibc 2.41
/// gives in a UTF-8 locale: each run `(first, last, step, delta)` maps
/// `first`, `first + step`, … `last` to itself plus `delta`, and holds no
/// other character that has an upper case.
/// Written by `tools/gen-grep-case.py` from Unicode 16.0's `UnicodeData.txt`.
static UPPER_RUNS: [(u32, u32, u32, i32); 205] = [
	(0x61, 0x7a, 1, -32), (0xb5, 0xb5, 1, 743), (0xe0, 0xf6, 1, -32), (0xf8, 0xfe, 1, -32),
	(0xff, 0xff, 1, 121), (0x101, 0x12f, 2, -1), (0x131, 0x131, 1, -232), (0x133, 0x137, 2, -1),
	(0x13a, 0x148, 2, -1), (0x14b, 0x177, 2, -1), (0x17a, 0x17e, 2, -1), (0x17f, 0x17f, 1, -300),
	(0x180, 0x180, 1, 195), (0x183, 0x185, 2, -1), (0x188, 0x188, 1, -1), (0x18c, 0x18c, 1, -1),
	(0x192, 0x192, 1, -1), (0x195, 0x195, 1, 97), (0x199, 0x199, 1, -1), (0x19a, 0x19a, 1, 163),
	(0x19b, 0x19b, 1, 42561), (0x19e, 0x19e, 1, 130), (0x1a1, 0x1a5, 2, -1), (0x1a8, 0x1a8, 1, -1),
	(0x1ad, 0x1ad, 1, -1), (0x1b0, 0x1b0, 1, -1), (0x1b4, 0x1b6, 2, -1), (0x1b9, 0x1b9, 1, -1),
	(0x1bd, 0x1bd, 1, -1), (0x1bf, 0x1bf, 1, 56), (0x1c5, 0x1c5, 1, -1), (0x1c6, 0x1c6, 1, -2),
	(0x1c8, 0x1c8, 1, -1), (0x1c9, 0x1c9, 1, -2), (0x1cb, 0x1cb, 1, -1), (0x1cc, 0x1cc, 1, -2),
	(0x1ce, 0x1dc, 2, -1), (0x1dd, 0x1dd, 1, -79), (0x1df, 0x1ef, 2, -1), (0x1f2, 0x1f2, 1, -1),
	(0x1f3, 0x1f3, 1, -2), (0x1f5, 0x1f5, 1, -1), (0x1f9, 0x21f, 2, -1), (0x223, 0x233, 2, -1),
	(0x23c, 0x23c, 1, -1), (0x23f, 0x240, 1, 10815), (0x242, 0x242, 1, -1), (0x247, 0x24f, 2, -1),
	(0x250, 0x250, 1, 10783), (0x251, 0x251, 1, 10780), (0x252, 0x252, 1, 10782), (0x253, 0x253, 1, -210),
	(0x254, 0x254, 1, -206), (0x256, 0x257, 1, -205), (0x259, 0x259, 1, -202), (0x25b, 0x25b, 1, -203),
	(0x25c, 0x25c, 1, 42319), (0x260, 0x260, 1, -205), (0x261, 0x261, 1, 42315), (0x263, 0x263, 1, -207),
	(0x264, 0x264, 1, 42343), (0x265, 0x265, 1, 42280), (0x266, 0x266, 1, 42308), (0x268, 0x268, 1, -209),
	(0x269, 0x269, 1, -211), (0x26a, 0x26a, 1, 42308), (0x26b, 0x26b, 1, 10743), (0x26c, 0x26c, 1, 42305),
	(0x26f, 0x26f, 1, -211), (0x271, 0x271, 1, 10749), (0x272, 0x272, 1, -213), (0x275, 0x275, 1, -214),
	(0x27d, 0x27d, 1, 10727), (0x280, 0x280, 1, -218), (0x282, 0x282, 1, 42307), (0x283, 0x283, 1, -218),
	(0x287, 0x287, 1, 42282), (0x288, 0x288, 1, -218), (0x289, 0x289, 1, -69), (0x28a, 0x28b, 1, -217),
	(0x28c, 0x28c, 1, -71), (0x292, 0x292, 1, -219), (0x29d, 0x29d, 1, 42261), (0x29e, 0x29e, 1, 42258),
	(0x345, 0x345, 1, 84), (0x371, 0x373, 2, -1), (0x377, 0x377, 1, -1), (0x37b, 0x37d, 1, 130),
	(0x3ac, 0x3ac, 1, -38), (0x3ad, 0x3af, 1, -37), (0x3b1, 0x3c1, 1, -32), (0x3c2, 0x3c2, 1, -31),
	(0x3c3, 0x3cb, 1, -32), (0x3cc, 0x3cc, 1, -64), (0x3cd, 0x3ce, 1, -63), (0x3d0, 0x3d0, 1, -62),
	(0x3d1, 0x3d1, 1, -57), (0x3d5, 0x3d5, 1, -47), (0x3d6, 0x3d6, 1, -54), (0x3d7, 0x3d7, 1, -8),
	(0x3d9, 0x3ef, 2, -1), (0x3f0, 0x3f0, 1, -86), (0x3f1, 0x3f1, 1, -80), (0x3f2, 0x3f2, 1, 7),
	(0x3f3, 0x3f3, 1, -116), (0x3f5, 0x3f5, 1, -96), (0x3f8, 0x3f8, 1, -1), (0x3fb, 0x3fb, 1, -1),
	(0x430, 0x44f, 1, -32), (0x450, 0x45f, 1, -80), (0x461, 0x481, 2, -1), (0x48b, 0x4bf, 2, -1),
	(0x4c2, 0x4ce, 2, -1), (0x4cf, 0x4cf, 1, -15), (0x4d1, 0x52f, 2, -1), (0x561, 0x586, 1, -48),
	(0x10d0, 0x10fa, 1, 3008), (0x10fd, 0x10ff, 1, 3008), (0x13f8, 0x13fd, 1, -8), (0x1c80, 0x1c80, 1, -6254),
	(0x1c81, 0x1c81, 1, -6253), (0x1c82, 0x1c82, 1, -6244), (0x1c83, 0x1c84, 1, -6242), (0x1c85, 0x1c85, 1, -6243),
	(0x1c86, 0x1c86, 1, -6236), (0x1c87, 0x1c87, 1, -6181), (0x1c88, 0x1c88, 1, 35266), (0x1c8a, 0x1c8a, 1, -1),
	(0x1d79, 0x1d79, 1, 35332), (0x1d7d, 0x1d7d, 1, 3814), (0x1d8e, 0x1d8e, 1, 35384), (0x1e01, 0x1e95, 2, -1),
	(0x1e9b, 0x1e9b, 1, -59), (0x1ea1, 0x1eff, 2, -1), (0x1f00, 0x1f07, 1, 8), (0x1f10, 0x1f15, 1, 8),
	(0x1f20, 0x1f27, 1, 8), (0x1f30, 0x1f37, 1, 8), (0x1f40, 0x1f45, 1, 8), (0x1f51, 0x1f57, 2, 8),
	(0x1f60, 0x1f67, 1, 8), (0x1f70, 0x1f71, 1, 74), (0x1f72, 0x1f75, 1, 86), (0x1f76, 0x1f77, 1, 100),
	(0x1f78, 0x1f79, 1, 128), (0x1f7a, 0x1f7b, 1, 112), (0x1f7c, 0x1f7d, 1, 126), (0x1f80, 0x1f87, 1, 8),
	(0x1f90, 0x1f97, 1, 8), (0x1fa0, 0x1fa7, 1, 8), (0x1fb0, 0x1fb1, 1, 8), (0x1fb3, 0x1fb3, 1, 9),
	(0x1fbe, 0x1fbe, 1, -7205), (0x1fc3, 0x1fc3, 1, 9), (0x1fd0, 0x1fd1, 1, 8), (0x1fe0, 0x1fe1, 1, 8),
	(0x1fe5, 0x1fe5, 1, 7), (0x1ff3, 0x1ff3, 1, 9), (0x214e, 0x214e, 1, -28), (0x2170, 0x217f, 1, -16),
	(0x2184, 0x2184, 1, -1), (0x24d0, 0x24e9, 1, -26), (0x2c30, 0x2c5f, 1, -48), (0x2c61, 0x2c61, 1, -1),
	(0x2c65, 0x2c65, 1, -10795), (0x2c66, 0x2c66, 1, -10792), (0x2c68, 0x2c6c, 2, -1), (0x2c73, 0x2c73, 1, -1),
	(0x2c76, 0x2c76, 1, -1), (0x2c81, 0x2ce3, 2, -1), (0x2cec, 0x2cee, 2, -1), (0x2cf3, 0x2cf3, 1, -1),
	(0x2d00, 0x2d25, 1, -7264), (0x2d27, 0x2d27, 1, -7264), (0x2d2d, 0x2d2d, 1, -7264), (0xa641, 0xa66d, 2, -1),
	(0xa681, 0xa69b, 2, -1), (0xa723, 0xa72f, 2, -1), (0xa733, 0xa76f, 2, -1), (0xa77a, 0xa77c, 2, -1),
	(0xa77f, 0xa787, 2, -1), (0xa78c, 0xa78c, 1, -1), (0xa791, 0xa793, 2, -1), (0xa794, 0xa794, 1, 48),
	(0xa797, 0xa7a9, 2, -1), (0xa7b5, 0xa7c3, 2, -1), (0xa7c8, 0xa7ca, 2, -1), (0xa7cd, 0xa7cd, 1, -1),
	(0xa7d1, 0xa7d1, 1, -1), (0xa7d7, 0xa7db, 2, -1), (0xa7f6, 0xa7f6, 1, -1), (0xab53, 0xab53, 1, -928),
	(0xab70, 0xabbf, 1, -38864), (0xff41, 0xff5a, 1, -32), (0x10428, 0x1044f, 1, -40), (0x104d8, 0x104fb, 1, -40),
	(0x10597, 0x105a1, 1, -39), (0x105a3, 0x105b1, 1, -39), (0x105b3, 0x105b9, 1, -39), (0x105bb, 0x105bc, 1, -39),
	(0x10cc0, 0x10cf2, 1, -64), (0x10d70, 0x10d85, 1, -32), (0x118c0, 0x118df, 1, -32), (0x16e60, 0x16e7f, 1, -32),
	(0x1e922, 0x1e943, 1, -34),
];

/// Unicode 16.0's simple lower-case mappings, the lower cases glibc 2.41
/// gives in a UTF-8 locale, in runs as [`UPPER_RUNS`].
/// Written by `tools/gen-grep-case.py` from Unicode 16.0's `UnicodeData.txt`.
static LOWER_RUNS: [(u32, u32, u32, i32); 187] = [
	(0x41, 0x5a, 1, 32), (0xc0, 0xd6, 1, 32), (0xd8, 0xde, 1, 32), (0x100, 0x12e, 2, 1),
	(0x130, 0x130, 1, -199), (0x132, 0x136, 2, 1), (0x139, 0x147, 2, 1), (0x14a, 0x176, 2, 1),
	(0x178, 0x178, 1, -121), (0x179, 0x17d, 2, 1), (0x181, 0x181, 1, 210), (0x182, 0x184, 2, 1),
	(0x186, 0x186, 1, 206), (0x187, 0x187, 1, 1), (0x189, 0x18a, 1, 205), (0x18b, 0x18b, 1, 1),
	(0x18e, 0x18e, 1, 79), (0x18f, 0x18f, 1, 202), (0x190, 0x190, 1, 203), (0x191, 0x191, 1, 1),
	(0x193, 0x193, 1, 205), (0x194, 0x194, 1, 207), (0x196, 0x196, 1, 211), (0x197, 0x197, 1, 209),
	(0x198, 0x198, 1, 1), (0x19c, 0x19c, 1, 211), (0x19d, 0x19d, 1, 213), (0x19f, 0x19f, 1, 214),
	(0x1a0, 0x1a4, 2, 1), (0x1a6, 0x1a6, 1, 218), (0x1a7, 0x1a7, 1, 1), (0x1a9, 0x1a9, 1, 218),
	(0x1ac, 0x1ac, 1, 1), (0x1ae, 0x1ae, 1, 218), (0x1af, 0x1af, 1, 1), (0x1b1, 0x1b2, 1, 217),
	(0x1b3, 0x1b5, 2, 1), (0x1b7, 0x1b7, 1, 219), (0x1b8, 0x1b8, 1, 1), (0x1bc, 0x1bc, 1, 1),
	(0x1c4, 0x1c4, 1, 2), (0x1c5, 0x1c5, 1, 1), (0x1c7, 0x1c7, 1, 2), (0x1c8, 0x1c8, 1, 1),
	(0x1ca, 0x1ca, 1, 2), (0x1cb, 0x1db, 2, 1), (0x1de, 0x1ee, 2, 1), (0x1f1, 0x1f1, 1, 2),
	(0x1f2, 0x1f4, 2, 1), (0x1f6, 0x1f6, 1, -97), (0x1f7, 0x1f7, 1, -56), (0x1f8, 0x21e, 2, 1),
	(0x220, 0x220, 1, -130), (0x222, 0x232, 2, 1), (0x23a, 0x23a, 1, 10795), (0x23b, 0x23b, 1, 1),
	(0x23d, 0x23d, 1, -163), (0x23e, 0x23e, 1, 10792), (0x241, 0x241, 1, 1), (0x243, 0x243, 1, -195),
	(0x244, 0x244, 1, 69), (0x245, 0x245, 1, 71), (0x246, 0x24e, 2, 1), (0x370, 0x372, 2, 1),
	(0x376, 0x376, 1, 1), (0x37f, 0x37f, 1, 116), (0x386, 0x386, 1, 38), (0x388, 0x38a, 1, 37),
	(0x38c, 0x38c, 1, 64), (0x38e, 0x38f, 1, 63), (0x391, 0x3a1, 1, 32), (0x3a3, 0x3ab, 1, 32),
	(0x3cf, 0x3cf, 1, 8), (0x3d8, 0x3ee, 2, 1), (0x3f4, 0x3f4, 1, -60), (0x3f7, 0x3f7, 1, 1),
	(0x3f9, 0x3f9, 1, -7), (0x3fa, 0x3fa, 1, 1), (0x3fd, 0x3ff, 1, -130), (0x400, 0x40f, 1, 80),
	(0x410, 0x42f, 1, 32), (0x460, 0x480, 2, 1), (0x48a, 0x4be, 2, 1), (0x4c0, 0x4c0, 1, 15),
	(0x4c1, 0x4cd, 2, 1), (0x4d0, 0x52e, 2, 1), (0x531, 0x556, 1, 48), (0x10a0, 0x10c5, 1, 7264),
	(0x10c7, 0x10c7, 1, 7264), (0x10cd, 0x10cd, 1, 7264), (0x13a0, 0x13ef, 1, 38864), (0x13f0, 0x13f5, 1, 8),
	(0x1c89, 0x1c89, 1, 1), (0x1c90, 0x1cba, 1, -3008), (0x1cbd, 0x1cbf, 1, -3008), (0x1e00, 0x1e94, 2, 1),
	(0x1e9e, 0x1e9e, 1, -7615), (0x1ea0, 0x1efe, 2, 1), (0x1f08, 0x1f0f, 1, -8), (0x1f18, 0x1f1d, 1, -8),
	(0x1f28, 0x1f2f, 1, -8), (0x1f38, 0x1f3f, 1, -8), (0x1f48, 0x1f4d, 1, -8), (0x1f59, 0x1f5f, 2, -8),
	(0x1f68, 0x1f6f, 1, -8), (0x1f88, 0x1f8f, 1, -8), (0x1f98, 0x1f9f, 1, -8), (0x1fa8, 0x1faf, 1, -8),
	(0x1fb8, 0x1fb9, 1, -8), (0x1fba, 0x1fbb, 1, -74), (0x1fbc, 0x1fbc, 1, -9), (0x1fc8, 0x1fcb, 1, -86),
	(0x1fcc, 0x1fcc, 1, -9), (0x1fd8, 0x1fd9, 1, -8), (0x1fda, 0x1fdb, 1, -100), (0x1fe8, 0x1fe9, 1, -8),
	(0x1fea, 0x1feb, 1, -112), (0x1fec, 0x1fec, 1, -7), (0x1ff8, 0x1ff9, 1, -128), (0x1ffa, 0x1ffb, 1, -126),
	(0x1ffc, 0x1ffc, 1, -9), (0x2126, 0x2126, 1, -7517), (0x212a, 0x212a, 1, -8383), (0x212b, 0x212b, 1, -8262),
	(0x2132, 0x2132, 1, 28), (0x2160, 0x216f, 1, 16), (0x2183, 0x2183, 1, 1), (0x24b6, 0x24cf, 1, 26),
	(0x2c00, 0x2c2f, 1, 48), (0x2c60, 0x2c60, 1, 1), (0x2c62, 0x2c62, 1, -10743), (0x2c63, 0x2c63, 1, -3814),
	(0x2c64, 0x2c64, 1, -10727), (0x2c67, 0x2c6b, 2, 1), (0x2c6d, 0x2c6d, 1, -10780), (0x2c6e, 0x2c6e, 1, -10749),
	(0x2c6f, 0x2c6f, 1, -10783), (0x2c70, 0x2c70, 1, -10782), (0x2c72, 0x2c72, 1, 1), (0x2c75, 0x2c75, 1, 1),
	(0x2c7e, 0x2c7f, 1, -10815), (0x2c80, 0x2ce2, 2, 1), (0x2ceb, 0x2ced, 2, 1), (0x2cf2, 0x2cf2, 1, 1),
	(0xa640, 0xa66c, 2, 1), (0xa680, 0xa69a, 2, 1), (0xa722, 0xa72e, 2, 1), (0xa732, 0xa76e, 2, 1),
	(0xa779, 0xa77b, 2, 1), (0xa77d, 0xa77d, 1, -35332), (0xa77e, 0xa786, 2, 1), (0xa78b, 0xa78b, 1, 1),
	(0xa78d, 0xa78d, 1, -42280), (0xa790, 0xa792, 2, 1), (0xa796, 0xa7a8, 2, 1), (0xa7aa, 0xa7aa, 1, -42308),
	(0xa7ab, 0xa7ab, 1, -42319), (0xa7ac, 0xa7ac, 1, -42315), (0xa7ad, 0xa7ad, 1, -42305), (0xa7ae, 0xa7ae, 1, -42308),
	(0xa7b0, 0xa7b0, 1, -42258), (0xa7b1, 0xa7b1, 1, -42282), (0xa7b2, 0xa7b2, 1, -42261), (0xa7b3, 0xa7b3, 1, 928),
	(0xa7b4, 0xa7c2, 2, 1), (0xa7c4, 0xa7c4, 1, -48), (0xa7c5, 0xa7c5, 1, -42307), (0xa7c6, 0xa7c6, 1, -35384),
	(0xa7c7, 0xa7c9, 2, 1), (0xa7cb, 0xa7cb, 1, -42343), (0xa7cc, 0xa7cc, 1, 1), (0xa7d0, 0xa7d0, 1, 1),
	(0xa7d6, 0xa7da, 2, 1), (0xa7dc, 0xa7dc, 1, -42561), (0xa7f5, 0xa7f5, 1, 1), (0xff21, 0xff3a, 1, 32),
	(0x10400, 0x10427, 1, 40), (0x104b0, 0x104d3, 1, 40), (0x10570, 0x1057a, 1, 39), (0x1057c, 0x1058a, 1, 39),
	(0x1058c, 0x10592, 1, 39), (0x10594, 0x10595, 1, 39), (0x10c80, 0x10cb2, 1, 64), (0x10d50, 0x10d65, 1, 32),
	(0x118a0, 0x118bf, 1, 32), (0x16e40, 0x16e5f, 1, 32), (0x1e900, 0x1e921, 1, 34),
];

/// The characters whose upper case ([`upper`]) lowers to another one and
/// that GNU grep matches with that upper case, each beside it: `ſ` (`S`
/// lowers to `s`), `ς`, `µ`, `ı`, the title-case digraphs (`ǅ`) and the
/// like. GNU grep 3.11 leaves out nine such letters, the Cyrillic ones
/// from U+1C80 to U+1C88: `ᲀ` matches `В` and `в`, but neither of them
/// matches `ᲀ`.
/// Written by `tools/gen-grep-case.py` from Unicode 16.0's `UnicodeData.txt`.
static UNPAIRED_LOWER: [(char, char); 18] = [
	('\u{b5}', '\u{39c}'), ('\u{131}', '\u{49}'), ('\u{17f}', '\u{53}'), ('\u{1c5}', '\u{1c4}'),
	('\u{1c8}', '\u{1c7}'), ('\u{1cb}', '\u{1ca}'), ('\u{1f2}', '\u{1f1}'), ('\u{345}', '\u{399}'),
	('\u{3c2}', '\u{3a3}'), ('\u{3d0}', '\u{392}'), ('\u{3d1}', '\u{398}'), ('\u{3d5}', '\u{3a6}'),
	('\u{3d6}', '\u{3a0}'), ('\u{3f0}', '\u{39a}'), ('\u{3f1}', '\u{3a1}'), ('\u{3f5}', '\u{395}'),
	('\u{1e9b}', '\u{1e60}'), ('\u{1fbe}', '\u{399}'),
];

#[cfg(test)]
mod tests {
	use std::{
		io::{self, Read, Seek, Write},
		sync::Arc,
	};

	use parking_lot::Mutex;

	use super::*;
	use crate::openfile as openfiles;
	use crate::host::{Host, run_async_util, run_caught_async};
	#[cfg(unix)]
	use crate::host::{SwapTree, tree_with_sparse_file};

	const ONE_FILE: &[u8] = b"needle\n";

	/// One read-only provider file, `mem://d/f`; nothing else exists.
	#[derive(Debug)]
	struct OneFile;

	fn one_file_meta() -> pi_vfs::Metadata {
		pi_vfs::Metadata::new(
			pi_vfs::FileType::from_kind(pi_vfs::FileKind::File),
			ONE_FILE.len() as u64,
			pi_vfs::Permissions::from_mode(0o644),
		)
	}

	#[async_trait::async_trait]
	impl pi_vfs::FileSystem for OneFile {
		fn is_native_local(&self, path: &Path) -> bool {
			!pi_vfs::is_virtual_path(path)
		}

		async fn open(&self, path: &Path, _options: &pi_vfs::OpenOptions) -> io::Result<pi_vfs::File> {
			if path != Path::new("mem://d/f") {
				return Err(io::ErrorKind::NotFound.into());
			}
			Ok(pi_vfs::File::from_handle(OneFileHandle))
		}

		async fn metadata(&self, path: &Path) -> io::Result<pi_vfs::Metadata> {
			if path != Path::new("mem://d/f") {
				return Err(io::ErrorKind::NotFound.into());
			}
			Ok(one_file_meta())
		}

		async fn read_dir(&self, _path: &Path) -> io::Result<pi_vfs::ReadDir> {
			Err(io::ErrorKind::NotFound.into())
		}
	}

	#[derive(Debug)]
	struct OneFileHandle;

	#[async_trait::async_trait]
	impl pi_vfs::FileHandle for OneFileHandle {
		async fn read(&self, _buf: &mut [u8]) -> io::Result<usize> {
			Ok(0)
		}

		async fn write(&self, _buf: &[u8]) -> io::Result<usize> {
			Err(io::ErrorKind::PermissionDenied.into())
		}

		async fn seek(&self, _pos: io::SeekFrom) -> io::Result<u64> {
			Ok(0)
		}

		async fn metadata(&self) -> io::Result<pi_vfs::Metadata> {
			Ok(one_file_meta())
		}
	}

	/// grep asks a walked file's identity (is it the file stdout lands in?)
	/// from its async body. For a file a walk opened on a provider tree the
	/// blocking query panicked on a current-thread runtime, so `grep -r` over
	/// that tree into a regular file ended with `internal error`.
	#[tokio::test(flavor = "current_thread")]
	async fn a_listed_provider_file_reports_its_identity_on_a_current_thread_runtime() {
		let vfs = pi_vfs::Fs::new(Arc::new(OneFile));
		let mut session = pi_walker::Fs::new(&vfs, Path::new("mem://d")).session();
		let (file, _) = session
			.open_file(Path::new("mem://d/f"))
			.await
			.expect("open the provider file");
		let opened = Input::Listed(file)
			.metadata()
			.await
			.expect("the opened file's identity");
		assert_eq!(opened.len(), ONE_FILE.len() as u64);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn path_separator_rewrites_the_native_separator_on_windows() {
		// Defends: --path-separator must rewrite the platform's own separator
		// too, or Windows paths keep mixing `\` and the configured separator.
		let mut out = Vec::new();
		RecordFormat {
			path_separator: Some(b'#'),
			null_paths:     false,
			terminator:     b'\n',
		}
		.write_path(&mut out, b"a\\b/c")
		.unwrap();
		if cfg!(windows) {
			assert_eq!(out, b"a#b#c");
		} else {
			assert_eq!(out, b"a\\b#c");
		}
	}

	struct SnapshottingStdin {
		pos:      usize,
		snapped:  bool,
		stdout:   Arc<Mutex<Option<Arc<Mutex<Vec<u8>>>>>>,
		snapshot: Arc<Mutex<Vec<u8>>>,
	}

	const SNAPSHOT_INPUT: &[u8] = b"hit\nmiss\n";

	impl Read for SnapshottingStdin {
		fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
			if self.pos < SNAPSHOT_INPUT.len() {
				let n = buf.len().min(SNAPSHOT_INPUT.len() - self.pos);
				buf[..n].copy_from_slice(&SNAPSHOT_INPUT[self.pos..self.pos + n]);
				self.pos += n;
				return Ok(n);
			}
			// Input exhausted: grep is back asking for more. Whatever it has
			// already flushed to stdout is what a live consumer would see now.
			if !self.snapped {
				let stdout = self.stdout.lock().clone().expect("stdout buffer is initialized");
				*self.snapshot.lock() = stdout.lock().clone();
				self.snapped = true;
			}
			Ok(0)
		}
	}

	impl Write for SnapshottingStdin {
		fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
			Ok(buf.len())
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}

	impl openfiles::Stream for SnapshottingStdin {}

	async fn run(args: &[&str], stdin: &str) -> (i32, String, String) {
		let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
		(code, capture.out(), capture.err())
	}

	/// `grep -r` reads no file through a directory swapped, between the
	/// walk's listing and the file's open, for a symlink to a directory
	/// outside the operand that holds a file of the listed name, and reports
	/// the refused open (exit 2); `-R`, which follows symlinks, still reads
	/// through the link.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_grep_reads_no_file_through_a_directory_swapped_after_the_walk() {
		let tree = SwapTree::new("needle inside\n", "needle outside\n");
		tree.swap_at(tree.root.clone());
		let root_arg = tree.root.to_str().unwrap();
		let (code, out, err) = run(&["-r", "needle", root_arg], "").await;
		assert!(tree.swapped(), "the swap ran");
		assert!(!out.contains("outside"), "read through the swapped link: {out:?} {err:?}");
		assert!(code == 2 && err.contains("sub/decoy.txt: "), "{code} {err:?}");
		let (_, followed, _) = run(&["-R", "needle", root_arg], "").await;
		assert!(followed.contains("needle outside"), "-R follows the link: {followed:?}");
	}

	/// `grep -r` skips a listed file swapped for a symlink after the walk with
	/// no message and no error status, as GNU grep 3.11 does (its `O_NOFOLLOW`
	/// open fails with `ELOOP`), and searches the others; `-R` reads through
	/// the link.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_grep_skips_a_file_swapped_for_a_symlink_after_the_walk() {
		let tree = SwapTree::new("needle inside\n", "needle outside\n");
		std::fs::write(tree.sub.join("other.txt"), "needle other\n").unwrap();
		tree.swap_file_at(tree.root.clone());
		let root_arg = tree.root.to_str().unwrap();
		let (code, out, err) = run(&["-r", "needle", root_arg], "").await;
		assert!(tree.swapped(), "the swap ran");
		assert_eq!((code, out, err), (0, format!("{root_arg}/sub/other.txt:needle other\n"), String::new()));
		let (_, followed, _) = run(&["-R", "needle", root_arg], "").await;
		assert!(followed.contains("needle outside"), "-R follows the link: {followed:?}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn stdin_matches_are_visible_before_eof() {
		let stdout = Arc::new(Mutex::new(None));
		let snapshot = Arc::new(Mutex::new(Vec::new()));
		let stdin = Box::new(SnapshottingStdin {
			pos: 0,
			snapped: false,
			stdout: Arc::clone(&stdout),
			snapshot: Arc::clone(&snapshot),
		});
		let (mut host, capture) = Host::for_test_with_stdin("grep", stdin, "/");
		*stdout.lock() = Some(capture.stdout_buffer());

		let parsed = Grep::try_parse_from(["grep", "hit", "-"]).unwrap();
		assert_eq!(parsed.run(&mut host).await, 0, "{}", capture.err());

		// A regression re-buffering grep's output makes matches invisible until EOF.
		assert_eq!(snapshot.lock().as_slice(), b"hit\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn max_count_and_no_match_statuses_are_gnu_compatible() {
		let (code, out, err) = run(&["-m1", "hit"], "hit\nmiss\nhit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "hit\n");
		let (code, out, _) = run(&["absent"], "hit\n").await;
		assert_eq!(code, 1);
		assert!(out.is_empty());
	}

	/// GNU grep 3.11's `-L -m 0` selects no line, yet lists each input it
	/// opens once its first read returns, and never runs the matcher: a `-P`
	/// pattern that passes PCRE2's match limit on the input cannot fail it.
	/// Every other `-m 0` search exits 1 before it compiles the pattern or
	/// opens an input: without `-L`, under `-q`, and with a standard output
	/// on the null device, which GNU takes for `-q`. Regressed: an invalid
	/// pattern exited 2 under every `-m 0` mode; under `-q` and on the null
	/// device each input was opened, so a missing one exited 2 with a
	/// message; and the listing read past its first read: 64 KiB of standard
	/// input, and `/dev/zero` up to the line limit.
	#[tokio::test(flavor = "multi_thread")]
	async fn files_without_match_at_a_zero_limit_lists_each_input() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("t"), "x\n").unwrap();
		std::fs::write(tree.path().join("abc"), "a\nb\nc\n").unwrap();
		std::fs::write(tree.path().join("bt"), format!("{}b\n", "a".repeat(40))).unwrap();
		std::fs::create_dir_all(tree.path().join("d/sub")).unwrap();
		std::fs::write(tree.path().join("d/t"), "x\n").unwrap();
		std::fs::write(tree.path().join("d/sub/u"), "a\n").unwrap();
		let tree_listing = "d/sub/u\nd/t\n".replace('/', std::path::MAIN_SEPARATOR_STR);
		// Without `-L`, and with `-L` under `-q`, no pattern is compiled, so
		// an invalid one draws no message.
		for args in [
			&["-m0", "-E", "a(", "abc"][..],
			&["-l", "-m0", "-E", "a(", "abc"],
			&["-q", "-m0", "-E", "a(", "abc"],
			&["-c", "-m0", "-E", "a(", "abc"],
			&["-m0", "-P", "a(", "abc"],
			&["-l", "-m0", "-P", "a(", "abc"],
			&["-q", "-m0", "-P", "a(", "abc"],
			&["-c", "-m0", "-P", "a(", "abc"],
			&["-L", "-l", "-m0", "-E", "a(", "abc"],
			&["-q", "-L", "-m0", "-E", "a(", "abc"],
		] {
			let (code, capture) = run_async_util::<Grep>(args, "", tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (1, "", ""), "grep {args:?}");
		}
		for (args, stdin, expected) in [
			(&["-L", "-m0", "x", "t"][..], "", (1, "t\n", "")),
			(&["-L", "-m0", "x", "t", "abc"], "", (1, "t\nabc\n", "")),
			(&["-c", "-L", "-m0", "x", "t", "abc"], "", (1, "t\nabc\n", "")),
			(&["-L", "-m0", "-P", "^(a|aa)+$", "bt"], "", (1, "bt\n", "")),
			(&["-rL", "-m0", "x", "d"], "", (1, tree_listing.as_str(), "")),
			(&["-L", "-m0", "x"], "x\n", (1, "(standard input)\n", "")),
			(&["-q", "-L", "-m0", "x", "nosuch"], "", (1, "", "")),
			(&["-l", "-m0", "x", "t"], "", (1, "", "")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), expected, "grep {args:?}");
		}
		let (code, capture) = run_async_util::<Grep>(&["-L", "-m0", "x", "t", "nosuch"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (2, "t\n"));
		assert!(capture.err().contains("nosuch"), "{}", capture.err());
		// Without the zero limit the matcher passes its match limit on `bt`.
		let (code, capture) = run_async_util::<Grep>(&["-L", "-P", "^(a|aa)+$", "bt"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (2, ""), "{}", capture.err());
		// `-L -m 0` compiles the pattern, so an invalid one exits 2.
		let (code, capture) = run_async_util::<Grep>(&["-L", "-m0", "-E", "a(", "abc"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (2, ""));
		assert!(capture.err().starts_with("grep: "), "{}", capture.err());

		// A standard output on the null device: no pattern is compiled and no
		// input is opened, so neither an invalid pattern nor a missing input
		// draws a message.
		let null = std::path::Path::new(if cfg!(windows) { "NUL" } else { "/dev/null" });
		for args in [
			&["-L", "-m0", "x", "nosuch"][..],
			&["-L", "-m0", "x", "t", "nosuch"],
			&["-L", "-m0", "-E", "a(", "abc"],
			&["-L", "-m0", "-P", "a(", "abc"],
		] {
			assert_eq!(run_with_stdout_file(args, tree.path(), null).await, (1, String::new()), "grep {args:?}");
		}

		// GNU's first read of standard input is 96 KiB: of 100,000 bytes it
		// leaves 1,696 to the next reader.
		let big = tree.path().join("big");
		std::fs::write(&big, "a\n".repeat(50_000)).unwrap();
		let stdin = Arc::new(std::fs::File::open(&big).unwrap());
		let (mut host, capture) = Host::for_test_async("grep", "", tree.path());
		host.set_test_stdin(openfiles::OpenFile::File(Arc::clone(&stdin)));
		let code = run_parsed(&["-L", "-m0", "x"], &mut host).await;
		assert_eq!((code, capture.out().as_str()), (1, "(standard input)\n"), "{}", capture.err());
		assert_eq!((&*stdin).stream_position().unwrap(), 98_304);

		// One read of an input that never ends, then the listing.
		#[cfg(unix)]
		{
			let listed = run_async_util::<Grep>(&["-L", "-m0", "x", "/dev/zero"], "", tree.path());
			let (code, capture) = tokio::time::timeout(std::time::Duration::from_secs(10), listed)
				.await
				.expect("grep -L -m0 read /dev/zero past its first read");
			assert_eq!((code, capture.out().as_str()), (1, "/dev/zero\n"), "{}", capture.err());
		}
	}

	/// `-e` exists so a pattern may start with `-` (GNU grep); clap used to
	/// read `-e --canary` as an unknown `--canary` flag and exit 2.
	#[tokio::test(flavor = "multi_thread")]
	async fn regexp_operand_may_start_with_a_dash() {
		let input = "x --canary\n-> y\nz\n";
		let (code, out, err) = run(&["-e", "--canary"], input).await;
		assert_eq!((code, out.as_str()), (0, "x --canary\n"), "{err}");
		let (code, out, err) = run(&["-ne", "->", "--regexp", "-z"], input).await;
		assert_eq!((code, out.as_str()), (0, "2:-> y\n"), "{err}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pattern_file_is_resolved_against_shell_cwd() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("patterns"), "alpha\nbeta\n").unwrap();
		std::fs::write(tree.path().join("haystack"), "alpha\ngamma\nbeta\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-f", "patterns", "haystack"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "alpha\nbeta\n");
	}

	/// GNU grep 3.11 reads the argument after `-f` or `-e` as the pattern
	/// file or the pattern whatever its first character, also where the
	/// option ends a group of short options: `-f -pats` read `-pats` as the
	/// options `-p -a -t -s`, and `-ce -5` read `-5` as a context count. It
	/// reads the context counts as GNU does too: `-A` and `-B` hold beside a
	/// later `-C` or `-NUM`, `-o` still separates two groups with `--`, and a
	/// line past `-m`'s count is trailing context, not one more selected line.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_pattern_file_whose_name_starts_with_a_dash_is_read() {
		let tree = tempfile::tempdir().unwrap();
		let ctx: String = (1..=20)
			.map(|n| if matches!(n, 5 | 13) { "mid\n".to_owned() } else { format!("{n}\n") })
			.collect();
		std::fs::write(tree.path().join("ctx"), ctx).unwrap();
		std::fs::write(tree.path().join("in"), "-5\n-1\nx\nzz\nb\n").unwrap();
		std::fs::write(tree.path().join("-1"), "-5\n").unwrap();
		std::fs::write(tree.path().join("-pats"), "x\n").unwrap();
		std::fs::write(tree.path().join("t"), "x\ny\n-x\n").unwrap();
		std::fs::write(tree.path().join("xxy"), "x\nx\ny\nz\n").unwrap();
		for (args, want, status) in [
			(&["-c", "-f", "-pats", "t"][..], "2\n", 0),
			(&["-cf", "-pats", "t"][..], "2\n", 0),
			(&["-o", "-f", "-pats", "t"][..], "x\nx\n", 0),
			(&["-n", "-f", "-pats", "t"][..], "1:x\n3:-x\n", 0),
			(&["-cf", "-1", "in"][..], "1\n", 0),
			(&["-ve", "-5", "in"][..], "-1\nx\nzz\nb\n", 0),
			(&["-ce", "-5", "in"][..], "1\n", 0),
			(&["-ne", "-1", "in"][..], "2:-1\n", 0),
			(&["-ve", "-x", "t"][..], "x\ny\n", 0),
			(&["-o", "-C1", "mid", "ctx"][..], "mid\n--\nmid\n", 0),
			(&["-n", "-m1", "-A2", "x", "xxy"][..], "1:x\n2-x\n3-y\n", 0),
			(&["-A1", "-5", "mid", "ctx"][..], "1\n2\n3\n4\nmid\n6\n--\n8\n9\n10\n11\n12\nmid\n14\n", 0),
			(&["-A1", "-C3", "mid", "ctx"][..], "2\n3\n4\nmid\n6\n--\n10\n11\n12\nmid\n14\n", 0),
		] {
			let (code, capture) = run_async_util::<Grep>(args, "", tree.path()).await;
			assert_eq!((code, capture.out().as_str()), (status, want), "grep {args:?}: {}", capture.err());
		}
	}

	/// GNU grep 3.11 reads a negative `-m` count, refused here unless it was
	/// `-1`, as its count of lines left: no line takes it to zero, so every
	/// line is selected and the file stdout lands in is read, as with `-m1`,
	/// while `-v`, which selects a run of lines only while the count is above
	/// zero, selects none and still prints the context, counted from the last
	/// line it printed. `-m 0` selects no line, so `-L` lists the file.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_negative_max_count_is_read_as_gnu_reads_it() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("in"), "-5\n-1\nx\nzz\nb\n").unwrap();
		std::fs::write(tree.path().join("abc"), "a\nb\nc\n").unwrap();
		std::fs::write(tree.path().join("e1"), "a\nb\nc\nX\nd\nX\nX\ne\nf\nX\ng\n").unwrap();
		for (args, want, status) in [
			(&["-m", "-2", "x", "in"][..], "x\n", 0),
			(&["-v", "-m", "-1", "x", "in"][..], "", 1),
			(&["-c", "-v", "-m", "-1", "x", "in"][..], "0\n", 1),
			(&["-v", "-m", "-1", "-A1", "b", "abc"][..], "a\n--\nb\n", 1),
			(&["-v", "-m", "-2", "-A1", "b", "abc"][..], "a\n--\nb\n", 1),
			(&["-v", "-m", "-1", "-B1", "b", "abc"][..], "--\nb\n", 1),
			(&["-v", "-m", "-1", "-A2", "X", "e1"][..], "a\nb\n--\nc\nX\n--\nd\nX\n--\nX\ne\n", 1),
			(&["-v", "-m", "-1", "-B2", "X", "e1"][..], "--\nc\nX\n--\nX\nX\n--\nf\nX\n", 1),
			(
				&["-n", "-v", "-m", "-1", "-A1", "-B1", "X", "e1"][..],
				"1-a\n--\n4-X\n5-d\n--\n7-X\n8-e\n--\n10-X\n11-g\n",
				1,
			),
			(&["-v", "-m", "-1", "-C2", "X", "e1"][..], "a\nb\nc\nX\nd\nX\nX\ne\nf\nX\ng\n", 1),
			(&["-v", "-m", "-1", "-C0", "X", "e1"][..], "--\n--\n--\n", 1),
		] {
			let (code, capture) = run_async_util::<Grep>(args, "", tree.path()).await;
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(status, want, ""),
				"grep {args:?}"
			);
		}

		// `printf 'x\nmid\n' > g; grep -m -2 x g >>g` reads `g` and appends `x`.
		let g = tree.path().join("g");
		std::fs::write(&g, "x\nmid\n").unwrap();
		let (code, err) = run_with_stdout_file(&["-m", "-2", "x", "g"], tree.path(), &g).await;
		assert_eq!((code, err.as_str()), (0, ""));
		assert_eq!(std::fs::read(&g).unwrap(), b"x\nmid\nx\n");

		// `-m 0` with `-L` still reads the file, which has no selected line,
		// and lists it.
		let (code, capture) =
			run_async_util::<Grep>(&["-m0", "-L", "x", "in"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (1, "in\n", ""));

		// Under `-v` GNU reads standard input to its end though it selects no
		// line, so what reads that input next gets nothing. Regressed: grep
		// stopped after its first read of 64 KiB.
		let big = tree.path().join("big");
		std::fs::write(&big, "a\n".repeat(50_000)).unwrap();
		for (args, want) in [
			(&["-v", "-m", "-1", "x"][..], ""),
			(&["-c", "-v", "-m", "-1", "x"], "0\n"),
		] {
			let stdin = Arc::new(std::fs::File::open(&big).unwrap());
			let (mut host, capture) = Host::for_test_async("grep", "", tree.path());
			host.set_test_stdin(openfiles::OpenFile::File(Arc::clone(&stdin)));
			let code = run_parsed(args, &mut host).await;
			let left = 100_000 - (&*stdin).stream_position().unwrap();
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str(), left),
				(1, want, "", 0),
				"grep {args:?}"
			);
		}
		// `-q` exits 0 at the first line `-v` would select, as GNU's does.
		// Regressed: it exited 1.
		let (code, capture) =
			run_async_util::<Grep>(&["-q", "-v", "-m", "-1", "x", "big"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "", ""));
	}

	/// GNU grep 3.11's `-s` silences "Is a directory". In a UTF-8 locale
	/// `[[:alpha:]]` holds every letter, so `-w` finds the whole word `ß`,
	/// where the `regex` crate's ASCII class found no line.
	#[tokio::test(flavor = "multi_thread")]
	async fn silenced_errors_and_letters_answer_as_gnu() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f1"), "zz\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-s", "zz", ".", "f1"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (2, "f1:zz\n", ""));
		for (args, stdin) in [
			(&["-cw", "[[:alpha:]]"][..], "\u{c0}B\n\u{df}\n"),
			(&["-c", "[[:alpha:]]"][..], "\u{df}\n"),
			(&["-cE", "[[:alpha:]]"][..], "\u{df}\n"),
		] {
			let (mut host, capture) = Host::for_test_async("grep", stdin, tree.path());
			host.set_test_var("LC_ALL", "C.UTF-8");
			let code = run_parsed(args, &mut host).await;
			assert_eq!((code, capture.out().as_str()), (0, "1\n"), "grep {args:?}: {}", capture.err());
		}
	}

	/// In a UTF-8 locale `[[:alpha:]]` holds thousands of characters, and the
	/// engine compiles each copy a repeat makes in full, so the patterns of a
	/// search get glibc's letters only while they fit in
	/// `UTF8_ALPHA_SIZE_LIMIT` together, then `[:alpha:]` alone as the Unicode
	/// letters while those fit, and past that the ASCII class, as before. The
	/// bound admits 42 copies of glibc's class and 44 of the Unicode letters,
	/// with `-i` or without: on the line `é` GNU grep 3.11 counts 1 with 42 to
	/// 45 copies, and this grep counts 1 with 42 to 44 and 0 with 45, as the
	/// ASCII class does. A search past the engine's own limit matches `a`, as
	/// in GNU grep. Each row runs in C.UTF-8 and, where it is installed, in
	/// en_US.UTF-8, with this process's locale environment. Regressed: it
	/// exited 2, or matched only its own text and counted 0 with no message;
	/// and with 43 and 44 copies it counted 0, when the search went from
	/// glibc's class to the ASCII one at once.
	#[tokio::test(flavor = "multi_thread")]
	async fn repeated_letters_past_the_size_bound_are_ascii() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("classes"), "[[:alpha:]]\\{1,40\\}\n".repeat(100)).unwrap();
		let mut locales = vec!["C.UTF-8"];
		#[cfg(unix)]
		{
			if crate::locale::locale_loadable("en_US.UTF-8", libc::LC_CTYPE_MASK) {
				locales.push("en_US.UTF-8");
			} else {
				eprintln!("skipping en_US.UTF-8: the locale is not installed");
			}
		}
		let mut failed = Vec::new();
		for locale in locales {
			for (args, stdin, expected) in [
				// Just inside the bound of glibc's class, past it and inside the
				// bound of the Unicode letters, and past both.
				(&["-c", r"[[:alpha:]]\{1,42\}"][..], "é\n", (0, "1\n")),
				(&["-c", r"[[:alpha:]]\{1,43\}"], "é\n", (0, "1\n")),
				(&["-c", r"[[:alpha:]]\{1,44\}"], "é\n", (0, "1\n")),
				(&["-c", r"[[:alpha:]]\{1,45\}"], "é\n", (1, "0\n")),
				(&["-ci", r"[[:alpha:]]\{1,42\}"], "é\n", (0, "1\n")),
				(&["-ci", r"[[:alpha:]]\{1,43\}"], "é\n", (0, "1\n")),
				(&["-ci", r"[[:alpha:]]\{1,44\}"], "é\n", (0, "1\n")),
				(&["-ci", r"[[:alpha:]]\{1,45\}"], "é\n", (1, "0\n")),
				// Past the engine's limit, a BRE: the bounded build refuses the
				// whole list at once.
				(&["-c", r"[[:alpha:]]\{1,5000\}"], "a\n", (0, "1\n")),
				// An ERE, built without the literal fallback.
				(&["-cE", "[[:alpha:]]{1,5000}"], "a\n", (0, "1\n")),
				// Beside a back-reference the list does not parse, and the
				// bounded build refuses the class in its own pattern.
				(&["-c", "-e", r"[[:alpha:]]\{1,5000\}", "-e", r"\(b\)\1"], "a\n", (0, "1\n")),
				// 100 patterns that each fit in the bound, counted together.
				(&["-c", "-f", "classes"], "a\n", (0, "1\n")),
			] {
				let (mut host, capture) = Host::for_test_async("grep", stdin, tree.path());
				host.set_test_var("LC_ALL", locale);
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						host.set_test_var(var, &value);
					}
				}
				let code = run_parsed(args, &mut host).await;
				let (out, err) = (capture.out(), capture.err());
				if (code, out.as_str()) != expected {
					failed.push(format!("LC_ALL={locale} grep {args:?} on {stdin:?}: {code}, {out:?}: {err}"));
				}
			}
		}
		assert!(failed.is_empty(), "{failed:#?}");
	}

	/// With no pattern, as from an empty `-f` file, GNU grep 3.11 selects no
	/// line, with `-i` as without, and answers without reading its input: it
	/// prints no count and reports no missing file. `-v` selects every line,
	/// and `-L` lists every file it reads, unless `-q` stops it. To fold case
	/// the engine compiled the empty regex, which selected every line, and
	/// `-c` printed a count.
	#[tokio::test(flavor = "multi_thread")]
	async fn an_empty_pattern_list_selects_no_line_with_or_without_case() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("empty"), "").unwrap();
		std::fs::write(tree.path().join("t"), "a\nB\n").unwrap();
		for (args, want, status) in [
			(&["-i", "-f", "empty", "t"][..], "", 1),
			(&["-c", "-i", "-f", "empty", "t"][..], "", 1),
			(&["-o", "-i", "-f", "empty", "t"][..], "", 1),
			(&["-n", "-i", "-f", "empty", "t"][..], "", 1),
			(&["-c", "-f", "empty", "t"][..], "", 1),
			(&["-i", "-f", "empty", "t", "nosuch"][..], "", 1),
			(&["-q", "-L", "-f", "empty", "t", "nosuch"][..], "", 1),
			(&["-v", "-i", "-f", "empty", "t"][..], "a\nB\n", 0),
			(&["-L", "-i", "-f", "empty", "t"][..], "t\n", 1),
		] {
			let (code, capture) = run_async_util::<Grep>(args, "", tree.path()).await;
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(status, want, ""),
				"grep {args:?}"
			);
		}
	}

	/// GNU grep 3.11's `-o` prints at each position the longest match of any
	/// pattern, and of any alternative of one. The engine took the first that
	/// matches there, so a pattern that matches empty there (`''`, `q\?`,
	/// `()`, `x*`) hid another pattern's match, and a shorter pattern or
	/// alternative hid a longer one.
	#[tokio::test(flavor = "multi_thread")]
	async fn only_matching_prints_the_longest_match_beside_an_empty_one() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("t"), "zz\nq\n").unwrap();
		std::fs::write(tree.path().join("in"), "-5\n-1\nx\nzz\nb\n").unwrap();
		std::fs::write(tree.path().join("pats"), "zz\n\nb\n").unwrap();
		for (args, stdin, want) in [
			(&["-o", "-e", "", "-e", "zz", "t"][..], "", "zz\n"),
			(&["-n", "-o", "-e", "", "-e", "zz", "t"][..], "", "1:zz\n"),
			(&["-o", "-e", r"q\?", "-e", "zz", "t"][..], "", "zz\nq\n"),
			(&["-o", "-E", "-e", "()", "-e", "zz", "t"][..], "", "zz\n"),
			(&["-o", "-e", "x*", "-e", "zz", "t"][..], "", "zz\n"),
			(&["-o", "-f", "pats", "in"][..], "", "zz\nb\n"),
			// The first pattern's own match is printed where it is not empty.
			(&["-o", "-e", "x*", "-e", "zz"][..], "xxzz\n", "xx\nzz\n"),
			(&["-oE", "(|zz)"][..], "zz\n", "zz\n"),
			(&["-o", r"q\?\|zz"][..], "zz\n", "zz\n"),
			(&["-oE", "a||b"][..], "ab\n", "a\nb\n"),
			(&["-oE", "a|ab"][..], "ab\n", "ab\n"),
			(&["-o", "-e", "a", "-e", "ab"][..], "ab\n", "ab\n"),
			(&["-oF", "-e", "a", "-e", "ab"][..], "ab\n", "ab\n"),
			(&["-o", "-e", "ab", "-e", "abc", "-e", "a"][..], "abcd ab\n", "abc\nab\n"),
			(&["-oi", "-e", "AB", "-e", "abc", "-e", "a"][..], "abcd ab\n", "abc\nab\n"),
			(&["-oiF", "-e", "A", "-e", "ABC", "-e", "b"][..], "x ab ABC\n", "a\nb\nABC\n"),
			(&["-oE", "-e", "a|abc", "-e", "b+c", "-e", "x"][..], "abcd ab\n", "abc\na\n"),
			(&["-o", "-e", r"a\+", "-e", "ba", "-e", "bab", "-e", "b"][..], "aaa bab\n", "aaa\nbab\n"),
			// As words, the longest match that is a word.
			(&["-ow", "-e", "ab", "-e", "abc", "-e", "a"][..], "abcd ab\n", "ab\n"),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, tree.path()).await;
			assert_eq!((code, capture.out().as_str()), (0, want), "grep {args:?}: {}", capture.err());
		}
	}

	/// A file with no line terminator used to make grep buffer it whole: on a
	/// sparse file that is an endless line of NUL bytes, and the host process
	/// grew until the kernel killed it. Now that file is a per-file error and
	/// the walk still reports matches in the other files.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn line_longer_than_the_limit_is_a_file_error_not_unbounded_memory() {
		let tree = tree_with_sparse_file();

		let (code, capture) = run_async_util::<Grep>(&["-rl", "needle", "."], "", tree.path()).await;

		assert_eq!(code, 2, "an unreadable file makes the status 2, as in GNU grep");
		assert_eq!(capture.out(), "./small\n");
		let err = capture.err();
		assert!(err.contains("grep: ./big: line longer than 256 MiB, not searched"), "{err}");
	}

	/// `-f` used to read the whole pattern file into memory, so pointing it at
	/// a sparse file (or an endless stdin) killed the host. Now an over-size
	/// pattern file is refused before anything is searched.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn pattern_file_larger_than_the_limit_is_refused() {
		let tree = tree_with_sparse_file();

		let (code, capture) = run_async_util::<Grep>(&["-f", "big", "small"], "", tree.path()).await;

		assert_eq!(code, 2);
		assert_eq!(capture.out(), "");
		let err = capture.err();
		assert!(err.contains("grep: big: pattern file larger than 256 MiB"), "{err}");
	}

	/// Drains `input` through the line bound, as the searcher would, and
	/// returns the typed limit error if one stopped it.
	fn drain_bounded(input: impl Read, terminator: Option<u8>) -> Option<String> {
		let mut input = input;
		let mut run = 0;
		let mut buf = vec![0u8; 64 * 1024];
		loop {
			let read = input.read(&mut buf).unwrap();
			if read == 0 {
				return None;
			}
			match check_run(terminator, &mut run, &buf[..read]) {
				Ok(()) => {},
				Err(error) => {
					assert!(
						error.get_ref().is_some_and(|inner| inner.is::<LineLimitExceeded>()),
						"untyped error: {error}"
					);
					return Some(describe_search_error(&error));
				},
			}
		}
	}

	/// The bound counts the unterminated run, including one that a terminator
	/// later in the same read closes: a line one byte over fails with the typed
	/// error whether or not it is ever terminated, and a terminator resets it.
	#[test]
	fn line_bound_fails_one_byte_past_the_limit_with_a_typed_error() {
		let limit = MAX_LINE_BYTES as u64;
		let line = || io::repeat(b'x').take(limit);

		assert_eq!(drain_bounded(line().chain(&b"\n"[..]).chain(line()), Some(b'\n')), None);
		let over = Some("line longer than 256 MiB, not searched".to_owned());
		assert_eq!(drain_bounded(line().chain(&b"x"[..]), Some(b'\n')), over);
		assert_eq!(drain_bounded(line().chain(&b"x\nshort\n"[..]), Some(b'\n')), over);
		assert_eq!(
			drain_bounded(line().chain(&b"\n"[..]).chain(line()).chain(&b"\n"[..]), None),
			Some("file larger than 256 MiB, not searched".to_owned())
		);
	}

	/// Runs `grep` with `args` in `cwd` and stdout redirected (`>>`) into
	/// `stdout_path`, the way the shell sets it up, returning its exit status
	/// together with the captured stderr.
	async fn run_with_stdout_file(
		args: &[&str],
		cwd: &std::path::Path,
		stdout_path: &std::path::Path,
	) -> (i32, String) {
		let stdout = std::fs::OpenOptions::new()
			.append(true)
			.open(stdout_path)
			.expect("stdout file");
		let (mut host, capture) = Host::for_test_async("grep", "", cwd);
		host.set_test_stdout(openfiles::OpenFile::File(Arc::new(stdout)));
		let code = run_parsed(args, &mut host).await;
		(code, capture.err())
	}

	/// Runs `grep` with `args` and standard input and stdout both on `path`,
	/// the way `… < out >> out` sets them up, returning its exit status
	/// together with the captured stderr.
	async fn run_with_stdin_and_stdout_file(
		args: &[&str],
		cwd: &std::path::Path,
		path: &std::path::Path,
	) -> (i32, String) {
		let stdout = std::fs::OpenOptions::new()
			.append(true)
			.open(path)
			.expect("stdout file");
		let stdin = std::fs::OpenOptions::new()
			.read(true)
			.open(path)
			.expect("stdin file");
		let (mut host, capture) = Host::for_test_async("grep", "", cwd);
		host.set_test_stdin(openfiles::OpenFile::File(Arc::new(stdin)));
		host.set_test_stdout(openfiles::OpenFile::File(Arc::new(stdout)));
		let code = run_parsed(args, &mut host).await;
		(code, capture.err())
	}

	/// Parses `args` as the adapter does, runs `grep` on `host`, and drains
	/// the output the body buffered.
	async fn run_parsed(args: &[&str], host: &mut Host) -> i32 {
		let argv = std::iter::once(OsString::from("grep"))
			.chain(args.iter().copied().map(OsString::from))
			.collect::<Vec<_>>();
		let argv = Grep::rewrite_argv(argv).expect("rewrite argv");
		let parsed = Grep::try_parse_from(argv).expect("parse");
		run_caught_async::<Grep>(parsed, host).await
	}

	/// Contract: grep refuses to search the file its own output lands in.
	///
	/// GNU grep rejects that input with exit status 2 and "input file is also
	/// the output", because the matches it writes would be read back and
	/// matched again. A consumer that redirects grep's output into a file it
	/// also searches must see that diagnostic rather than a growing file.
	#[tokio::test(flavor = "multi_thread")]
	async fn searching_the_output_file_itself_is_refused() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-m2", "needle", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		assert!(err.contains("input file is also the output"), "{err}");
		// The refused input is left exactly as it was.
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: grep refuses standard input that is the file its output lands
	/// in.
	///
	/// GNU grep reports `(standard input): input file is also the output` and
	/// exits 2, because the matches it writes would be read back and matched
	/// again; the input is never read at all.
	#[tokio::test(flavor = "multi_thread")]
	async fn reading_standard_input_that_is_the_output_file_is_refused() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdin_and_stdout_file(&["needle", "-"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		assert!(
			err.contains("(standard input): input file is also the output"),
			"{err}"
		);
		// The refused input is left exactly as it was.
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: `--label` names standard input in the refusal diagnostic.
	///
	/// GNU grep reports the label it was given, not the generic
	/// `(standard input)`, when it refuses an input that is also its output.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_label_names_standard_input_in_the_refusal_diagnostic() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdin_and_stdout_file(&["--label=foo", "needle", "-"], tree.path(), &path)
				.await;
		assert_eq!(code, 2, "{err}");
		assert!(err.contains("grep: foo: input file is also the output"), "{err}");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: `--no-messages` silences the refusal but keeps its status.
	///
	/// GNU grep still exits 2 for an input that is also its output when `-s`
	/// is given; only the diagnostic is suppressed.
	#[tokio::test(flavor = "multi_thread")]
	async fn no_messages_suppresses_the_refusal_message_but_not_its_status() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-s", "needle", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 2);
		assert_eq!(err, "");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: a recursive search refuses the output file it walks into.
	///
	/// GNU grep names the offending file by its path under the searched
	/// directory and exits 2.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_recursive_search_refuses_the_output_file_it_walks_into() {
		let tree = tempfile::tempdir().unwrap();
		let dir = tree.path().join("tree");
		std::fs::create_dir(&dir).unwrap();
		let path = dir.join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) = run_with_stdout_file(&["-r", "needle", "tree"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		// The name is built with `Path::join`, as the implementation builds
		// it, so the separator is the native one.
		let named = Path::new("tree").join("out.txt");
		assert!(
			err.contains(&format!("{}: input file is also the output", named.display())),
			"{err}"
		);
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: the modes whose output cannot feed back into the search still
	/// read the file they write to.
	///
	/// GNU grep exempts them from the same-file rejection: `-q`, `-c` and the
	/// list modes write at most one line per file, and `-m1` stops after the
	/// first match. Each row below checks the record the mode leaves in the
	/// file it read, and the exit status it reports.
	#[tokio::test(flavor = "multi_thread")]
	async fn modes_that_cannot_feed_their_output_back_still_read_the_output_file() {
		for (args, expected_code, expected_file) in [
			(&["-q", "needle", "out.txt"][..], 0, &b"needle\n"[..]),
			(&["-c", "needle", "out.txt"][..], 0, &b"needle\n1\n"[..]),
			(&["-l", "needle", "out.txt"][..], 0, &b"needle\nout.txt\n"[..]),
			// A file without a match is the one `-L` lists, so it prints its
			// name and reports that no line matched.
			(&["-L", "absent", "out.txt"][..], 1, &b"needle\nout.txt\n"[..]),
			(&["-m1", "needle", "out.txt"][..], 0, &b"needle\nneedle\n"[..]),
		] {
			let tree = tempfile::tempdir().unwrap();
			let path = tree.path().join("out.txt");
			std::fs::write(&path, "needle\n").unwrap();
			let (code, err) = run_with_stdout_file(args, tree.path(), &path).await;
			assert_eq!(code, expected_code, "{args:?}: {err}");
			assert_eq!(std::fs::read(&path).unwrap(), *expected_file, "{args:?}: {err}");
		}
	}

	/// Contract: the modes whose output cannot feed back into the search still
	/// read standard input that is also the output file.
	///
	/// The exemption holds for standard input as well as for a named file.
	#[tokio::test(flavor = "multi_thread")]
	async fn modes_that_cannot_feed_their_output_back_still_read_standard_input() {
		for (args, expected_code, expected_file) in [
			(&["-q", "needle"][..], 0, &b"needle\n"[..]),
			(&["-c", "needle"][..], 0, &b"needle\n1\n"[..]),
			(&["-l", "needle"][..], 0, &b"needle\n(standard input)\n"[..]),
			(&["-L", "absent"][..], 1, &b"needle\n(standard input)\n"[..]),
			(&["-m1", "needle"][..], 0, &b"needle\nneedle\n"[..]),
		] {
			let tree = tempfile::tempdir().unwrap();
			let path = tree.path().join("out.txt");
			std::fs::write(&path, "needle\n").unwrap();
			let (code, err) =
				run_with_stdin_and_stdout_file(args, tree.path(), &path).await;
			assert_eq!(code, expected_code, "{args:?}: {err}");
			assert_eq!(std::fs::read(&path).unwrap(), *expected_file, "{args:?}: {err}");
		}
	}

	/// Contract: a search with no pattern at all is not reading its own
	/// output.
	///
	/// GNU grep answers a search whose pattern file is empty without reading
	/// its input: it reports that no line matched and leaves the file alone,
	/// as the search selects no record and writes nothing that could be read
	/// back.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_search_with_no_patterns_is_not_refused_as_the_output_file() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		std::fs::write(tree.path().join("patterns"), "").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-f", "patterns", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 1, "{err}");
		assert!(!err.contains("input file is also the output"), "{err}");
		// The file is left exactly as it was.
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: an inverted search with no pattern at all is still refused.
	///
	/// The boundary of the exemption above: with no pattern the matcher
	/// matches nothing, and an inverted search of it selects every record.
	/// GNU grep therefore still rejects the file it writes into.
	#[tokio::test(flavor = "multi_thread")]
	async fn an_inverted_search_with_no_patterns_is_still_refused() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		std::fs::write(tree.path().join("patterns"), "").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-v", "-f", "patterns", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		assert!(err.contains("input file is also the output"), "{err}");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: an inverted empty pattern is not reading its own output.
	///
	/// GNU grep searches a file with `grep -v ''` and writes nothing: the empty
	/// pattern matches every record, so the inverted search selects none of
	/// them and the file it reads is not its own output.
	#[tokio::test(flavor = "multi_thread")]
	async fn an_inverted_empty_pattern_is_not_refused_as_the_output_file() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\nother\n").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-v", "-e", "", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 1, "{err}");
		assert!(!err.contains("input file is also the output"), "{err}");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\nother\n");
	}

	/// Contract: an empty pattern constrained by `-x` or `-w` is still refused.
	///
	/// The boundary of the exemption above: `-x` limits the empty pattern to
	/// empty lines and `-w` leaves it matching nothing, so an inverted search
	/// of either still selects records and can write into the file it reads.
	/// GNU grep rejects that file.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_constrained_inverted_empty_pattern_is_still_refused() {
		for args in [
			&["-v", "-x", "-e", "", "out.txt"][..],
			&["-v", "-w", "-e", "", "out.txt"][..],
		] {
			let tree = tempfile::tempdir().unwrap();
			let path = tree.path().join("out.txt");
			std::fs::write(&path, "needle\nother\n").unwrap();
			let (code, err) = run_with_stdout_file(args, tree.path(), &path).await;
			assert_eq!(code, 2, "{args:?}: {err}");
			assert!(err.contains("input file is also the output"), "{args:?}: {err}");
			assert_eq!(
				std::fs::read(&path).unwrap(),
				b"needle\nother\n",
				"{args:?}: {err}"
			);
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn perl_mode_supports_lookbehind() {
		let (code, out, err) = run(&["-P", "(?<=foo)bar"], "foobar\nbar\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "foobar\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn compact_numeric_context_is_rewritten_before_clap() {
		let input = "a\nhit\nb\ngap\nc\nhit\nd\n";
		let (code, out, err) = run(&["-1", "--group-separator=@", "hit"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "a\nhit\nb\n@\nc\nhit\nd\n");
	}

	/// Failure mode: grep read `--group-separator`'s value as text, so a byte
	/// that is not UTF-8 (`$'\351'` in the C locale) was written as U+FFFD;
	/// GNU grep writes the separator's bytes (`a`, `\351`, `a`).
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_group_separator_is_written_as_its_bytes() {
		use std::os::unix::ffi::OsStrExt as _;

		let argv = [
			OsStr::new("grep"),
			OsStr::new("-A0"),
			OsStr::from_bytes(b"--group-separator=\xe9"),
			OsStr::new("a"),
		];
		let (cwd, vars) = (std::env::temp_dir(), [("LC_ALL", "C")]);
		let (code, out, err) = crate::host::run_extra_bytes(&argv, b"a\nb\nc\na\n", &cwd, &vars).await;
		assert_eq!((code, out.as_slice(), err.as_slice()), (0, &b"a\n\xe9\na\n"[..], &b""[..]));
	}

	/// Failure: `grep -A1 b abc abc` printed the groups of the two files with
	/// no `--` between them. Under a context option GNU grep puts the group
	/// separator before the first group of lines of an input whenever an
	/// earlier input started a group or selected a line, even one that printed
	/// nothing (`-o` whose only matches are empty), and even where the two
	/// groups' lines would be adjacent; an input that selects nothing adds
	/// none, and `-c`, `-l` and `-L` print none. Under `-v` with a negative
	/// `-m` an input whose run of lines starts a group counts too. Under `-z`
	/// the separator ends with a newline, though the records end with NUL.
	/// Each answer is GNU grep 3.11's, measured in the C and C.UTF-8 locales.
	#[tokio::test(flavor = "multi_thread")]
	async fn context_groups_of_different_inputs_are_separated() {
		let tree = tempfile::tempdir().unwrap();
		for (name, text) in [
			("abc", "a\nb\nc\n"),
			("t", "x\n"),
			("empty", ""),
			("endb", "x\nb\n"),
			("startb", "b\nx\n"),
			("twog", "b\nx\ny\nz\nb\n"),
			("dsep/1", "a\nb\nc\n"),
			("dsep/2", "a\nb\nc\n"),
			("dsep2/f", "b\n"),
			("bin", "a\nb\0\nc\n"),
			("zabc", "a\0b\0c\0"),
			("ztwog", "b\0x\0y\0z\0b\0"),
			("dz/1", "a\0b\0c\0"),
			("dz/2", "a\0b\0c\0"),
		] {
			let path = tree.path().join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, text).unwrap();
		}
		let two = "abc:b\nabc-c\n--\nabc:b\nabc-c\n";
		let one = "abc:b\nabc-c\n";
		let stdin = "(standard input):b\n(standard input)-c\n";
		let sep = std::path::MAIN_SEPARATOR_STR;
		let dirs = &"dsep/1:b\ndsep/1-c\n--\ndsep/2:b\ndsep/2-c\n".replace('/', sep);
		let zdirs = &"dz/1:b\0dz/1-c\0--\ndz/2:b\0dz/2-c\0".replace('/', sep);
		// Standard input holds the lines of `abc`. Each row exits 0 and writes
		// nothing to stderr.
		for (args, want) in [
			(&["-A1", "b", "abc", "abc"][..], two),
			(&["-B1", "b", "abc", "abc"], "abc-a\nabc:b\n--\nabc-a\nabc:b\n"),
			(&["-C1", "b", "abc", "abc"], "abc-a\nabc:b\nabc-c\n--\nabc-a\nabc:b\nabc-c\n"),
			(&["-A0", "b", "abc", "abc"], "abc:b\n--\nabc:b\n"),
			(&["-C0", "b", "abc", "abc"], "abc:b\n--\nabc:b\n"),
			(&["-c", "-A1", "b", "abc", "abc"], "abc:1\nabc:1\n"),
			(&["-l", "-A1", "b", "abc", "abc"], "abc\nabc\n"),
			(&["-L", "-A1", "b", "abc", "t"], "t\n"),
			(&["-A1", "b", "abc"], "b\nc\n"),
			(&["-h", "-A1", "b", "abc", "abc"], "b\nc\n--\nb\nc\n"),
			(&["-n", "-A1", "b", "abc", "abc"], "abc:2:b\nabc-3-c\n--\nabc:2:b\nabc-3-c\n"),
			(&["-A1", "b", "abc", "t"], one),
			(&["-A1", "b", "t", "abc"], one),
			(&["-A1", "b", "abc", "empty", "abc"], two),
			(&["-A1", "b", "abc", "t", "abc"], two),
			(&["-A1", "b", "-", "abc"], &format!("{stdin}--\n{one}")),
			(&["-A1", "b", "abc", "-", "abc"], &format!("{one}--\n{stdin}--\n{one}")),
			(&["-A1", "b", "endb", "startb"], "endb:b\n--\nstartb:b\nstartb-x\n"),
			(&["-B1", "b", "endb", "startb"], "endb-x\nendb:b\n--\nstartb:b\n"),
			(&["-A0", "b", "endb", "startb"], "endb:b\n--\nstartb:b\n"),
			(&["-A1", "b", "twog"], "b\nx\n--\nb\n"),
			(&["-A1", "b", "twog", "abc"], &format!("twog:b\ntwog-x\n--\ntwog:b\n--\n{one}")),
			(&["-m1", "-A1", "b", "twog", "abc"], &format!("twog:b\ntwog-x\n--\n{one}")),
			(&["-v", "-A1", "b", "abc", "abc"], "abc:a\nabc-b\nabc:c\n--\nabc:a\nabc-b\nabc:c\n"),
			(&["-A1", "--group-separator=XX", "b", "abc", "abc"], "abc:b\nabc-c\nXX\nabc:b\nabc-c\n"),
			(&["-A1", "--group-separator=", "b", "abc", "abc"], "abc:b\nabc-c\n\nabc:b\nabc-c\n"),
			(&["-A1", "--no-group-separator", "b", "abc", "abc"], "abc:b\nabc-c\nabc:b\nabc-c\n"),
			(&["-z", "-A1", "b", "zabc", "zabc"], "zabc:b\0zabc-c\0--\nzabc:b\0zabc-c\0"),
			(&["-z", "-A1", "b", "ztwog"], "b\0x\0--\nb\0"),
			(&["-z", "-r", "-A1", "b", "dz"], zdirs),
			(&["b", "abc", "abc"], "abc:b\nabc:b\n"),
			(&["-o", "b", "abc", "abc"], "abc:b\nabc:b\n"),
			(&["-o", "-A1", "b", "abc", "abc"], "abc:b\n--\nabc:b\n"),
			(&["-o", "-A1", "-e", "b", "-e", "q*", "t", "abc"], "--\nabc:b\n"),
			(&["-o", "-A1", "-e", "b", "-e", "q*", "abc", "t", "abc"], "abc:b\n--\n--\nabc:b\n"),
			(&["-I", "-A1", "b", "abc", "bin", "abc"], two),
			(&["-r", "-A1", "b", "dsep"], dirs),
			(&["-r", "-A1", "b", "dsep", "abc"], &format!("{dirs}--\n{one}")),
			(&["-r", "-A1", "b", "dsep2", "dsep"], &format!("dsep2{sep}f:b\n--\n{dirs}")),
			(&["--line-buffered", "-A1", "b", "abc", "abc"], two),
			(&["--line-buffered", "-r", "-A1", "b", "dsep"], dirs),
			(&["--line-buffered", "-A1", "b", "abc", "-"], &format!("{one}--\n{stdin}")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, "a\nb\nc\n", tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, want, ""), "{args:?}");
		}
		// `-v` with a negative `-m` selects no line and exits 1.
		let runs = "abc-a\n--\nabc-b\n";
		for (args, code, want, want_err) in [
			(&["-A1", "b", "abc", "dsep", "abc"][..], 2, two, "grep: dsep: Is a directory\n"),
			(&["-v", "-m", "-1", "-A1", "b", "abc", "abc"], 1, &format!("{runs}--\n{runs}"), ""),
			(&["-v", "-m", "-1", "-B1", "b", "abc", "abc"], 1, "--\nabc-b\n--\n--\nabc-b\n", ""),
			(&["-v", "-m", "-1", "-C1", "b", "abc", "abc"], 1, "abc-a\nabc-b\nabc-c\n--\nabc-a\nabc-b\nabc-c\n", ""),
			(&["-v", "-m", "-1", "-A1", "b", "abc", "t"], 1, &format!("{runs}--\nt-x\n"), ""),
			(&["-v", "-m", "-1", "-A1", "b", "t", "abc"], 1, &format!("t-x\n--\n{runs}"), ""),
			(&["-v", "-m", "-1", "-A1", "x", "t", "abc"], 1, "abc-a\n", ""),
			(
				&["-v", "-m", "-1", "-A1", "b", "-", "abc"],
				1,
				&format!("(standard input)-a\n--\n(standard input)-b\n--\n{runs}"),
				"",
			),
			(
				&["-r", "-v", "-m", "-1", "-A1", "b", "dsep"],
				1,
				&"dsep/1-a\n--\ndsep/1-b\n--\ndsep/2-a\n--\ndsep/2-b\n".replace('/', sep),
				"",
			),
			(&["--line-buffered", "-v", "-m", "-1", "-A1", "b", "abc", "abc"], 1, &format!("{runs}--\n{runs}"), ""),
		] {
			let (got, capture) = run_async_util::<Grep>(args, "a\nb\nc\n", tree.path()).await;
			assert_eq!(
				(got, capture.out().as_str(), capture.err().as_str()),
				(code, want, want_err),
				"{args:?}"
			);
		}
	}

	/// Failure: under `-I`, a file whose NUL comes after its first read printed
	/// the lines before the NUL, then was skipped as binary, which dropped both
	/// its lines' place among the groups and its selected lines: under `-r`
	/// those lines had no `--` in front though an earlier file had selected a
	/// line, and the lines of the inputs after it had no `--` in front either.
	/// Each answer is GNU grep 3.11's, measured in the C and C.UTF-8 locales;
	/// under `-r` the files of a directory are in path order.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_file_skipped_as_binary_after_printing_keeps_its_group_separator() {
		let tree = tempfile::tempdir().unwrap();
		let late_nul = [&b"b\n"[..], &b"x\n".repeat(600_000)[..], b"\0\nb\n"].concat();
		for (name, text) in [
			("ipqr/p", &b"a\nb\nc\n"[..]),
			("ipqr/q", &late_nul[..]),
			("ipqr/r", b"a\nb\nc\n"),
			("iq/1", &late_nul[..]),
			("iq/2", b"a\nb\nc\n"),
		] {
			let path = tree.path().join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, text).unwrap();
		}
		let sep = std::path::MAIN_SEPARATOR_STR;
		let ipqr = "ipqr/p:b\nipqr/p-c\n--\nipqr/q:b\nipqr/q-x\n--\nipqr/r:b\nipqr/r-c\n";
		let ipqr = ipqr.replace('/', sep);
		let iq = "iq/1:b\n--\niq/2:b\n".replace('/', sep);
		// Standard input holds the lines of `ipqr/q`. Each row exits 0 and
		// writes nothing to stderr.
		let stdin = std::str::from_utf8(&late_nul).unwrap();
		for (args, want) in [
			(&["-r", "-I", "-A1", "b", "ipqr"][..], ipqr.as_str()),
			(&["-I", "-A0", "b", "ipqr/q", "ipqr/p"], "ipqr/q:b\n--\nipqr/p:b\n"),
			(&["-I", "-A0", "b", "-", "ipqr/p"], "(standard input):b\n--\nipqr/p:b\n"),
			(&["-r", "-I", "-A0", "b", "iq"], iq.as_str()),
			(&["--line-buffered", "-r", "-I", "-A0", "b", "iq"], iq.as_str()),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, want, ""), "{args:?}");
		}
	}

	/// Failure: a file whose search failed after it printed a line lost its
	/// place among the groups: under `-r` its lines had no `--` in front, and
	/// no input after it was separated from it. Each failing input here prints
	/// `b`, then stops at its line of more than 256 MiB. GNU grep reads a line
	/// of any length, so these answers are its rule, not a measurement: the
	/// lines an input printed before it stopped keep the group separators
	/// around them, as any input's lines do. GNU keeps that rule after a read
	/// error (measured: on a terminal whose other side closes after `b\nx\n`,
	/// `grep -A0 b abc tty abc` prints `abc:b`, `--`, `tty:b`, `--`, `abc:b`
	/// and exits 2). The status and the message are the builtin's line limit.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_search_that_fails_after_printing_keeps_its_group_separators() {
		use std::os::unix::fs::FileExt as _;

		let tree = tree_with_sparse_file();
		let big = tree.path().join("big");
		let file = std::fs::OpenOptions::new().write(true).open(&big).unwrap();
		file.write_all_at(b"b\n", 0).unwrap();
		for (name, text) in [("abc", "a\nb\nc\n"), ("d/1", "a\nb\nc\n"), ("d/3", "a\nb\nc\n"), ("e/2", "b\n")] {
			let path = tree.path().join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, text).unwrap();
		}
		std::fs::hard_link(&big, tree.path().join("d/2")).unwrap();
		std::fs::hard_link(&big, tree.path().join("e/1")).unwrap();
		let limit = |name: &str| format!("grep: {name}: line longer than 256 MiB, not searched\n");
		for (args, want, failed) in [
			(&["-a", "-A0", "b", "big", "abc"][..], "big:b\n--\nabc:b\n", "big"),
			(&["--line-buffered", "-a", "-A0", "b", "big", "abc"], "big:b\n--\nabc:b\n", "big"),
			(&["-r", "-a", "-A0", "b", "d"], "d/1:b\n--\nd/2:b\n--\nd/3:b\n", "d/2"),
			(&["-r", "-a", "-A0", "b", "e"], "e/1:b\n--\ne/2:b\n", "e/1"),
			(&["--line-buffered", "-r", "-a", "-A0", "b", "e"], "e/1:b\n--\ne/2:b\n", "e/1"),
		] {
			let (code, capture) = run_async_util::<Grep>(args, "", tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err()), (2, want, limit(failed)), "{args:?}");
		}
		// The same file as standard input.
		let (mut host, capture) = Host::for_test_async("grep", "", tree.path());
		host.set_test_stdin(openfiles::OpenFile::File(Arc::new(std::fs::File::open(&big).unwrap())));
		let code = run_parsed(&["-a", "-A0", "b", "-", "abc"], &mut host).await;
		assert_eq!(
			(code, capture.out().as_str(), capture.err()),
			(2, "(standard input):b\n--\nabc:b\n", limit("(standard input)"))
		);
	}

	/// Failure: under `-z` a `-c` count and an `-l` or `-L` file name ended
	/// with NUL, the record terminator of the lines. GNU grep 3.11 ends them
	/// with a newline, also under a context option, and only `-Z` ends a name
	/// with NUL. Each answer is GNU grep 3.11's, measured in the C and C.UTF-8
	/// locales.
	#[tokio::test(flavor = "multi_thread")]
	async fn under_z_a_count_or_a_file_name_ends_with_a_newline() {
		let tree = tempfile::tempdir().unwrap();
		for (name, text) in [
			("zabc", "a\0b\0c\0"),
			("zt", "x\0"),
			("ztwog", "b\0x\0y\0z\0b\0"),
			("dz/1", "a\0b\0c\0"),
			("dz/2", "a\0b\0c\0"),
		] {
			let path = tree.path().join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, text).unwrap();
		}
		let dirs = &"dz/1\ndz/2\n".replace('/', std::path::MAIN_SEPARATOR_STR);
		// Standard input holds the records of `zabc`. Each row writes nothing
		// to stderr.
		for (args, code, want) in [
			(&["-z", "-cH", "b", "zabc", "zt"][..], 0, "zabc:1\nzt:0\n"),
			(&["-z", "-ch", "b", "zabc", "zt"], 0, "1\n0\n"),
			(&["-z", "-cv", "b", "zabc", "zt"], 0, "zabc:2\nzt:1\n"),
			(&["-z", "-cZ", "b", "zabc", "zt"], 0, "zabc\x001\nzt\x000\n"),
			(&["-z", "-c", "-A1", "b", "zabc", "zabc"], 0, "zabc:1\nzabc:1\n"),
			(&["-z", "-c", "-A1", "b", "ztwog"], 0, "2\n"),
			(&["-z", "-l", "b", "zabc", "zt"], 0, "zabc\n"),
			(&["-z", "-l", "b", "-"], 0, "(standard input)\n"),
			(&["-z", "-l", "b", "-r", "dz"], 0, dirs),
			(&["-z", "-L", "b", "zabc", "zt"], 0, "zt\n"),
			(&["-z", "-L", "b", "zt", "zt"], 1, "zt\nzt\n"),
			(&["-z", "-lZ", "b", "zabc", "zt"], 0, "zabc\0"),
			(&["-z", "-LZ", "b", "zt", "zt"], 1, "zt\0zt\0"),
		] {
			let (got, capture) = run_async_util::<Grep>(args, "a\0b\0c\0", tree.path()).await;
			assert_eq!((got, capture.out().as_str(), capture.err().as_str()), (code, want, ""), "{args:?}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_rules_filter_walk_and_preserve_relative_names() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("keep.rs"), "hit\n").unwrap();
		std::fs::write(tree.path().join("drop.txt"), "hit\n").unwrap();
		std::fs::create_dir(tree.path().join("vendor")).unwrap();
		std::fs::write(tree.path().join("vendor/hidden.rs"), "hit\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-r", "--include=*.rs", "--exclude-dir=vendor", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert!(capture.out().contains("keep.rs:hit"));
		assert!(!capture.out().contains("drop.txt"));
		assert!(!capture.out().contains("hidden.rs"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_search_prints_files_in_path_order() {
		let tree = tempfile::tempdir().unwrap();
		let files = ["t/z.txt", "t/b/1.txt", "t/a/c/2.txt", "t/a/b/3.txt", "t/a/0.txt", "t/m.txt"];
		for file in files {
			let path = tree.path().join(file);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, "hit\n").unwrap();
		}
		let (code, capture) = run_async_util::<Grep>(&["-rl", "hit", "t"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		let expected: String = ["t/a/0.txt", "t/a/b/3.txt", "t/a/c/2.txt", "t/b/1.txt", "t/m.txt", "t/z.txt"]
			.iter()
			.map(|path| format!("{}\n", path.replace('/', std::path::MAIN_SEPARATOR_STR)))
			.collect();
		assert_eq!(capture.out(), expected);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn quiet_match_wins_over_later_error() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("hit"), "needle\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-q", "needle", "hit", "missing"], "", tree.path()).await;
		assert_eq!(code, 0);
		assert!(capture.out().is_empty());
		assert!(capture.err().is_empty());
	}

	/// Failure mode: `grep -H a nosuch p 2>&1 | cat` wrote `p:a` before the
	/// diagnostic GNU grep writes first (stdout and stderr were two buffers,
	/// delivered stdout first, though both were one pipe), and the diagnostic
	/// ended in Rust's ` (os error 2)`.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_missing_operand_is_reported_where_it_is_met() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("p"), "a\n").unwrap();
		let argv = ["grep", "-H", "a", "nosuch", "p"];
		let written = crate::host::run_extra_into_one_pipe(&argv, tree.path(), &[]).await;
		let gnu = "grep: nosuch: No such file or directory\np:a\n";
		assert_eq!(written, (2, gnu.to_owned()));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn byte_offsets_labels_and_nul_separators_are_rendered() {
		let (code, out, err) = run(&["-bn", "hit"], "no\nhit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2:3:hit\n");
		let (code, out, err) = run(&["--label=pipe", "-HZ", "hit"], "hit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out.as_bytes(), b"pipe\0hit\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn basic_mode_is_posix_bre_and_extended_mode_is_strict() {
		let (code, out, err) = run(&["-A", "1", "fail)"], "ok\n(1 fail)\nnext\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "(1 fail)\nnext\n");
		let (code, _, err) = run(&["-E", "fail)"], "fail)\n").await;
		assert_eq!(code, 2);
		assert!(err.contains("grep:"));
		// An ERE group that never closes is refused, as GNU grep refuses it.
		let (code, _, err) = run(&["-E", "(fail"], "(fail\n").await;
		assert_eq!(code, 2);
		assert!(err.contains("grep:"));
		// In a BRE a bare `+` is a LITERAL, so `fo+` does not match `foooo`.
		// This assertion previously expected `foooo`, which is ERE
		// behaviour; `/usr/bin/grep -e 'fo+' -e 'bar)' -h` on this input
		// prints `bar)` alone on both GNU and BSD grep. Use `fo\+` for the
		// quantifier.
		let (code, out, err) =
			run(&["-e", "fo+", "-e", "bar)", "-h"], "foooo\nbar)\nbaz\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "bar)\n");
		let (code, out, err) = run(&["-e", r"fo\+", "-h"], "foooo\nbar)\nbaz\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "foooo\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn gnu_basic_alternation_and_color_aliases_are_supported() {
		let input = "\"tools.xdev\": {}\n\"tools.toolbox\": {}\n\"tools.other\": {}\n";
		let (code, out, err) = run(&["-c", r"tools.xdev\|tools.toolbox"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n");
		for color in ["--color=auto", "--color=always", "--color=never", "--color"] {
			let (code, out, err) = run(&[color, "foo"], "foo\nbar\n").await;
			assert_eq!(code, 0, "{err}");
			assert_eq!(out, "foo\n");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn version_is_reported_on_stdout() {
		let (code, out, err) = run(&["--version"], "").await;
		assert_eq!(code, 0);
		assert!(err.is_empty());
		assert!(out.contains("grep") && out.contains("pi-uu-grep"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn repetition_with_no_operand_is_literal_in_bre_and_skipped_in_ere() {
		// Measured against GNU/BSD grep 2.6.0 on the same fixture. Before
		// this, every BRE row below returned 5 - the whole file - because
		// `^+` reached the engine as an operator and compiled to `(?:^)+`,
		// matching the empty string at every line start.
		let input = "alpha\n+added\n-removed\n context\n+another\n";
		for (pattern, want) in
			[("^+", "2\n"), ("^*", "0\n"), ("^?", "0\n"), ("*x", "0\n"), ("^\\+", "2\n")]
		{
			let (code, out, err) = run(&["-c", pattern], input).await;
			assert!(code == 0 || code == 1, "{pattern}: {err}");
			assert_eq!(out, want, "pattern {pattern}");
		}

		// The forms that already agreed must not regress.
		for (pattern, want) in [("+added", "1\n"), ("[+]", "2\n"), ("a\\+", "3\n")] {
			let (code, out, err) = run(&["-c", pattern], input).await;
			assert_eq!(code, 0, "{pattern}: {err}");
			assert_eq!(out, want, "pattern {pattern}");
		}

		// An ERE skips it, as GNU grep does with a warning, and after an
		// anchor it repeats the anchor, as GNU grep reads it: `a^+` can
		// never match, and `a$*` is `a` anywhere.
		for (pattern, expected) in [("^+", (0, "5\n")), ("a^+", (1, "0\n")), ("a$*", (0, "3\n"))] {
			let (code, out, err) = run(&["-Ec", pattern], input).await;
			assert_eq!((code, out.as_str()), expected, "-E {pattern}: {err}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn a_brace_with_nothing_to_repeat_is_text_in_a_bre() {
		// GNU grep reads a `\{` with nothing to repeat as text. It cannot be
		// emitted as an operator: `^\{2\}` translated to `^{2}`, which
		// `grep-regex` ACCEPTS as `(?:^){2}` and matches at every line start,
		// so the whole file came back with exit 0.
		let input = "alpha\n+added\n-removed\n context\n+another\n";
		for (pattern, stdin, expected) in [
			(r"^\{2\}", input, (1, "0\n")),
			(r"^\{1,4\}", input, (1, "0\n")),
			(r"\(\{2\}\)", input, (1, "0\n")),
			(r"a\|\{2\}", input, (0, "3\n")),
			(r"\{1,4\}", "alpha\n{1,4}\n", (0, "1\n")),
		] {
			let (code, out, err) = run(&["-c", pattern], stdin).await;
			assert_eq!((code, out.as_str()), expected, "{pattern}: {err}");
		}
		// With an operand it is an ordinary quantifier and still works.
		let (code, out, err) = run(&["-c", r"a\{1,2\}"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "3\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn literal_brace_is_not_rejected_by_the_operand_check() {
		// `grep -E '^{"'` is a real pattern - the common JSON-line filter -
		// and GNU grep accepts it, because a `{` that opens no interval is a
		// literal. An earlier revision of this guard exited 2 on it.
		let input = "{\"a\":1}\n{foo\nplain\n";
		for args in
			[vec!["-c", "^{"], vec!["-Ec", "^\\{"], vec!["-Ec", "^\\{\""], vec!["-c", "{foo"]]
		{
			let (code, _, err) = run(&args, input).await;
			assert!(code == 0 || code == 1, "{args:?} must not error: {err}");
			assert!(!err.contains("operand invalid"), "{args:?}: {err}");
		}
		let (code, out, err) = run(&["-c", "^{"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n");

		// NOT asserted here, and a known divergence: `-E '{a}'` and `-E 'a{'`
		// are literals to GNU grep but `regex` rejects them in its own parser,
		// which it did before this operand check existed. Making those literal
		// means rewriting ERE patterns rather than validating them.
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn only_the_first_caret_of_a_branch_anchors() {
		// Measured: `grep -c '^^'` counts lines beginning with a literal
		// caret, and `sed 's/^^/X/'` rewrites only those. Treating the second
		// caret as another anchor matched every line.
		let input = "^a\naaa\n^^b\n";
		let (code, out, err) = run(&["-c", "^^"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n");
		let (code, out, err) = run(&["-c", r"^\^"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n", "the escaped form must agree with the bare one");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn a_dollar_before_a_branch_boundary_still_anchors() {
		// `$` anchors at the end of a BRE BRANCH, not only at the end of the
		// whole pattern. Escaping it made the first branch unmatchable, so
		// lines ending in `a` were silently dropped from the result.
		let input = "a\nb\nca\nxb\nz\nax\n";
		let (code, out, err) = run(&["-c", r"a$\|b"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "4\n", "a, b, ca and xb all match");

		// The same alternation written the other way round must agree.
		let (_, out, err) = run(&["-c", r"b\|a$"], input).await;
		assert_eq!(out, "4\n", "{err}");

		// And inside a group, where `\)` ends the branch instead of `\|`.
		let (_, out, err) = run(&["-c", r"\(a$\)"], input).await;
		assert_eq!(out, "2\n", "{err}");

		// A `$` that ends neither is still a literal dollar sign.
		let (_, out, err) = run(&["-c", "a$b"], "a$b\nab\n").await;
		assert_eq!(out, "1\n", "{err}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn bracket_expressions_are_not_translated_as_bre() {
		// Inside `[...]` the BRE operators are ordinary characters. The
		// translator used to read `\(` as a group opener, producing a pattern
		// the engine refused, which then fell back to a literal match.
		let input = "has ( paren\nhas \\ slash\nplain\n";
		let (code, out, err) = run(&["-c", r"[\(]"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n", "a backslash OR a parenthesis, as measured");

		// `]` first is a literal, `^` still negates, and a character class
		for (pattern, want) in
			[(r"[]x]", "1\n"), (r"[^abc]", "3\n"), (r"[[:digit:]]", "1\n"), (r"[*+]", "1\n")]
		{
			let (code, out, err) = run(&["-c", pattern], "]\nq7\n*\nabc\n").await;
			assert_eq!(code, 0, "{pattern}: {err}");
			assert_eq!(out, want, "{pattern}");
		}

		// An unterminated bracket expression is not silently swallowed as an
		// empty class, nor searched as the text typed: it is refused, as real
		// grep refuses it.
		let (code, out, err) = run(&["-c", "a[d"], "a[d\nplain\n").await;
		assert_eq!((code, out.as_str()), (2, ""), "{err}");
	}

	/// In an ERE's bracket expression a `\` is an ordinary character, as in a
	/// BRE's, and a `]` first in it is a member: `-cE '[\d]'` counts `d` and
	/// `\` and no `5`, `[\]]` is the bracket `[\]` and then a `]`, `[\x41]`
	/// holds `\`, `x`, `4` and `1`, `[\-a]` runs from `\` to `a`, and `[\1]`
	/// holds `\` and `1`, also beside a back-reference: `-oE '([a\1])\1'`
	/// prints `11` and `aa` of `x11a\aa`. Each answer is GNU grep 3.11's in C
	/// and C.UTF-8, plain, under `-i` and under `-w`; in C `-ciE '[\-~]'`
	/// counts `a` and `A`. Failure mode: the engine was given the bracket as
	/// written and read each `\` as an escape, so `[\d]` held the digits,
	/// `[\]]` was the one `]` and `[\-a]` held `-` and `a`; and `[\1]` was
	/// refused, exit 2.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_backslash_in_an_ere_bracket_is_a_member() {
		let rows: &[(&[u8], &[u8], &[u8], (i32, &[u8]))] = &[
			(b"-cE", br"[\d]", b"5\n", (1, b"0\n")),
			(b"-ciE", br"[\d]", b"5\n", (1, b"0\n")),
			(b"-cwE", br"[\d]", b"5\n", (1, b"0\n")),
			(b"-cE", br"[\d]", b"d\n", (0, b"1\n")),
			(b"-ciE", br"[\d]", b"d\n", (0, b"1\n")),
			(b"-cwE", br"[\d]", b"d\n", (0, b"1\n")),
			(b"-ciE", br"[\d]", b"D\n", (0, b"1\n")),
			(b"-cE", br"[\d]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[\d]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\d]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\w]", b"a\n", (1, b"0\n")),
			(b"-ciE", br"[\w]", b"a\n", (1, b"0\n")),
			(b"-cwE", br"[\w]", b"a\n", (1, b"0\n")),
			(b"-cE", br"[\w]", b"W\n", (1, b"0\n")),
			(b"-cwE", br"[\w]", b"W\n", (1, b"0\n")),
			(b"-cE", br"[\w]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[\w]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\w]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\s]", b" \n", (1, b"0\n")),
			(b"-ciE", br"[\s]", b" \n", (1, b"0\n")),
			(b"-cwE", br"[\s]", b" \n", (1, b"0\n")),
			(b"-cE", br"[\s]", b"s\n", (0, b"1\n")),
			(b"-ciE", br"[\s]", b"s\n", (0, b"1\n")),
			(b"-cwE", br"[\s]", b"s\n", (0, b"1\n")),
			(b"-ciE", br"[\s]", b"S\n", (0, b"1\n")),
			(b"-cE", br"[\s]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[\s]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\s]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\W]", b"!\n", (1, b"0\n")),
			(b"-ciE", br"[\W]", b"!\n", (1, b"0\n")),
			(b"-cwE", br"[\W]", b"!\n", (1, b"0\n")),
			(b"-cE", br"[\W]", b"W\n", (0, b"1\n")),
			(b"-ciE", br"[\W]", b"W\n", (0, b"1\n")),
			(b"-cwE", br"[\W]", b"W\n", (0, b"1\n")),
			(b"-ciE", br"[\W]", b"w\n", (0, b"1\n")),
			(b"-cE", br"[\]]", b"]\n", (1, b"0\n")),
			(b"-ciE", br"[\]]", b"]\n", (1, b"0\n")),
			(b"-cwE", br"[\]]", b"]\n", (1, b"0\n")),
			(b"-cE", br"[a\]b]", b"a\n", (1, b"0\n")),
			(b"-ciE", br"[a\]b]", b"a\n", (1, b"0\n")),
			(b"-cwE", br"[a\]b]", b"a\n", (1, b"0\n")),
			(b"-cE", br"[a\]b]", b"b\n", (1, b"0\n")),
			(b"-ciE", br"[a\]b]", b"b\n", (1, b"0\n")),
			(b"-cwE", br"[a\]b]", b"b\n", (1, b"0\n")),
			(b"-cwE", br"[a\]b]", b"ab]\n", (0, b"1\n")),
			(b"-cE", br"[a\]b]", b"Ab]\n", (1, b"0\n")),
			(b"-cE", br"[\n]", b"n\n", (0, b"1\n")),
			(b"-ciE", br"[\n]", b"n\n", (0, b"1\n")),
			(b"-cwE", br"[\n]", b"n\n", (0, b"1\n")),
			(b"-ciE", br"[\n]", b"N\n", (0, b"1\n")),
			(b"-cE", br"[\n]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[\n]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\n]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\t]", b"t\n", (0, b"1\n")),
			(b"-ciE", br"[\t]", b"t\n", (0, b"1\n")),
			(b"-cwE", br"[\t]", b"t\n", (0, b"1\n")),
			(b"-ciE", br"[\t]", b"T\n", (0, b"1\n")),
			(b"-cE", br"[\t]", b"\t\n", (1, b"0\n")),
			(b"-ciE", br"[\t]", b"\t\n", (1, b"0\n")),
			(b"-cwE", br"[\t]", b"\t\n", (1, b"0\n")),
			(b"-cE", br"[\t]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[\t]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\t]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\x41]", b"A\n", (1, b"0\n")),
			(b"-ciE", br"[\x41]", b"A\n", (1, b"0\n")),
			(b"-cwE", br"[\x41]", b"A\n", (1, b"0\n")),
			(b"-ciE", br"[\x41]", b"a\n", (1, b"0\n")),
			(b"-cE", br"[\x41]", b"x\n", (0, b"1\n")),
			(b"-ciE", br"[\x41]", b"x\n", (0, b"1\n")),
			(b"-cwE", br"[\x41]", b"x\n", (0, b"1\n")),
			(b"-ciE", br"[\x41]", b"X\n", (0, b"1\n")),
			(b"-cE", br"[\x41]", b"4\n", (0, b"1\n")),
			(b"-ciE", br"[\x41]", b"4\n", (0, b"1\n")),
			(b"-cwE", br"[\x41]", b"4\n", (0, b"1\n")),
			(b"-cE", br"[\x41]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[\x41]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\x41]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\-a]", b"-\n", (1, b"0\n")),
			(b"-cwE", br"[\-a]", b"-\n", (1, b"0\n")),
			(b"-cE", br"[\-a]", b"_\n", (0, b"1\n")),
			(b"-cwE", br"[\-a]", b"_\n", (0, b"1\n")),
			(b"-cE", br"[\-a]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\-a]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[!-\]", b"!\n", (0, b"1\n")),
			(b"-ciE", br"[!-\]", b"!\n", (0, b"1\n")),
			(b"-cwE", br"[!-\]", b"!\n", (0, b"1\n")),
			(b"-cE", br"[!-\]", b"A\n", (0, b"1\n")),
			(b"-ciE", br"[!-\]", b"A\n", (0, b"1\n")),
			(b"-cwE", br"[!-\]", b"A\n", (0, b"1\n")),
			(b"-cE", br"[!-\]", b"a\n", (1, b"0\n")),
			(b"-ciE", br"[!-\]", b"a\n", (0, b"1\n")),
			(b"-cwE", br"[!-\]", b"a\n", (1, b"0\n")),
			(b"-cE", br"[!-\]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[!-\]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[!-\]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[!-\]", b"~\n", (1, b"0\n")),
			(b"-ciE", br"[!-\]", b"~\n", (1, b"0\n")),
			(b"-cwE", br"[!-\]", b"~\n", (1, b"0\n")),
			(b"-cE", br"[\-~]", b"-\n", (1, b"0\n")),
			(b"-ciE", br"[\-~]", b"-\n", (1, b"0\n")),
			(b"-cwE", br"[\-~]", b"-\n", (1, b"0\n")),
			(b"-cE", br"[\-~]", b"a\n", (0, b"1\n")),
			(b"-cwE", br"[\-~]", b"a\n", (0, b"1\n")),
			(b"-cE", br"[\-~]", b"\\\n", (0, b"1\n")),
			(b"-ciE", br"[\-~]", b"\\\n", (0, b"1\n")),
			(b"-cwE", br"[\-~]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\1]", b"a\n", (1, b"0\n")),
			(b"-cE", br"[\1]", b"\\\n", (0, b"1\n")),
			(b"-cE", br"[\1]", b"1\n", (0, b"1\n")),
			(b"-cE", br"[^\1]", b"a\n", (0, b"1\n")),
			(b"-cE", br"[^\1]", b"\\\n", (1, b"0\n")),
			(b"-cE", br"[^\1]", b"1\n", (1, b"0\n")),
			(b"-cE", br"([a\1])\1", b"aa\n", (0, b"1\n")),
			(b"-cE", br"([a\1])\1", b"\\\\\n", (0, b"1\n")),
			(b"-cE", br"([a\1])\1", b"a\\\n", (1, b"0\n")),
			(b"-oE", br"([a\1])\1", b"x11a\\aa\n", (0, b"11\naa\n")),
			(b"-cE", br"[]\1]", b"]\n", (0, b"1\n")),
			(b"-cE", br"[^]\1]", b"\\\n", (1, b"0\n")),
		];
		let c_only: &[(&[u8], &[u8], &[u8], (i32, &[u8]))] =
			&[(b"-ciE", br"[\-~]", b"a\n", (0, b"1\n")), (b"-ciE", br"[\-~]", b"A\n", (0, b"1\n"))];
		let runs = rows
			.iter()
			.flat_map(|row| [("C", row), ("C.UTF-8", row)])
			.chain(c_only.iter().map(|row| ("C", row)));
		let mut wrong = Vec::new();
		for (locale, &(flags, pattern, line, expected)) in runs {
			let (code, out, err) = run_bytes(&[flags, pattern], line, locale).await;
			if (code, out.as_slice()) != expected {
				wrong.push(format!(
					"LC_ALL={locale} grep {} '{}' on {}: {:?}, not {:?} {err}",
					flags.escape_ascii(),
					pattern.escape_ascii(),
					line.escape_ascii(),
					(code, out.escape_ascii().to_string()),
					(expected.0, expected.1.escape_ascii().to_string())
				));
			}
		}
		assert!(wrong.is_empty(), "{} of {} runs:\n{}", wrong.len(), 2 * rows.len() + c_only.len(), wrong.join("\n"));
	}

	/// A bracket expression's bare `[` is a member where each `[` byte of the
	/// pattern is a whole character, as in C.UTF-8: there `[é[[a]]` is the list
	/// of `é`, `[` and `a` and then a `]`, and `[é[\]]` the list of `é`, `[` and
	/// `\` and then a `]`, in an ERE and in a BRE, as GNU grep 3.11 reads them;
	/// so is a `[` after an ASCII byte (`[x[[a]]`). In Shift JIS, where the
	/// second byte of a character can be `[`, every bracket expression is
	/// written as before, and the engine refuses the ERE `[\x81\x5b[a]]` (exit
	/// 2), as before. Failure mode: a `[` right after a byte outside ASCII was
	/// kept bare in every locale, so in C.UTF-8 the engine refused these EREs
	/// (exit 2) and searched these BREs as their own text, where GNU grep
	/// counts `1` on `é]`. Each expectation is a measured answer, its row id
	/// beside it: GNU grep's in C.UTF-8, and in Shift JIS the refusal, as
	/// before, where GNU grep counts `0`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_bare_open_bracket_is_a_member_where_each_open_bracket_byte_is_a_character() {
		let rows: &[(&[u8], &[u8], &[u8], (i32, &[u8]))] = &[
			(b"-cE", "[é[\\]]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rb:reviewer:C.UTF-8:[é[\]]:ERE:-c:é
			(b"-cE", "[é[\\]]".as_bytes(), "é]\n".as_bytes(), (0, b"1\n")), // rb:reviewer:C.UTF-8:[é[\]]:ERE:-c:é]
			(b"-cE", "[^é[\\]]".as_bytes(), b"x\n", (1, b"0\n")), // rb:shape:C.UTF-8:[^é[\]]:ERE:-c:x
			(b"-cE", "[é[\\]x]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rb:shape:C.UTF-8:[é[\]x]:ERE:-c:é
			(b"-cE", "[é[[a]]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rx:reviewer:C.UTF-8:[é[[a]]:ERE:-c:é
			(b"-cE", "[é[[a]]".as_bytes(), "é]\n".as_bytes(), (0, b"1\n")), // rx:reviewer:C.UTF-8:[é[[a]]:ERE:-c:é]
			(b"-cE", "[é[\\t][b[]]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rx:reviewer:C.UTF-8:[é[\t][b[]]:ERE:-c:é
			(b"-cE", "[é[\\t][b[]]".as_bytes(), "é]\n".as_bytes(), (1, b"0\n")), // rx:reviewer:C.UTF-8:[é[\t][b[]]:ERE:-c:é]
			(b"-cE", "[é[\\t][b[]]".as_bytes(), "éb]\n".as_bytes(), (0, b"1\n")), // rx:reviewer:C.UTF-8:[é[\t][b[]]:ERE:-c:éb]
			(b"-cE", "[é[[]]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rx:shape:C.UTF-8:[é[[]]:ERE:-c:é
			(b"-cE", "[é[[]]".as_bytes(), "é]\n".as_bytes(), (0, b"1\n")), // rx:shape:C.UTF-8:[é[[]]:ERE:-c:é]
			(b"-c", "[é[[a]]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rx:bre:C.UTF-8:[é[[a]]:BRE:-c:é
			(b"-c", "[é[[a]]".as_bytes(), "é]\n".as_bytes(), (0, b"1\n")), // rx:bre:C.UTF-8:[é[[a]]:BRE:-c:é]
			(b"-c", "[é[[a]]".as_bytes(), "éb]\n".as_bytes(), (1, b"0\n")), // rx:bre:C.UTF-8:[é[[a]]:BRE:-c:éb]
			(b"-c", "[é[\\t][b[]]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rx:bre:C.UTF-8:[é[\t][b[]]:BRE:-c:é
			(b"-c", "[é[\\t][b[]]".as_bytes(), "é]\n".as_bytes(), (1, b"0\n")), // rx:bre:C.UTF-8:[é[\t][b[]]:BRE:-c:é]
			(b"-c", "[é[\\t][b[]]".as_bytes(), b"[]\n", (1, b"0\n")), // rx:bre:C.UTF-8:[é[\t][b[]]:BRE:-c:[]
			(b"-c", "[é[\\t][b[]]".as_bytes(), "éb]\n".as_bytes(), (0, b"1\n")), // rx:bre:C.UTF-8:[é[\t][b[]]:BRE:-c:éb]
			(b"-c", "[é[\\]]".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rb:reviewer:C.UTF-8:[é[\]]:BRE:-c:é
			// A `[` after an ASCII byte, as before.
			(b"-cE", br"[a[\]]", b"a]\n", (0, b"1\n")), // rxsed:grepctl:C.UTF-8:[a[\]]:grep -cE:a]
			(b"-cE", br"[a[\]]", b"a\n", (1, b"0\n")), // rxsed:grepctl:C.UTF-8:[a[\]]:grep -cE:a
			(b"-cE", b"[x[[a]]", b"a]\n", (0, b"1\n")), // rx:control:C.UTF-8:[x[[a]]:ERE:-c:a]
			(b"-cE", b"[x[[a]]", b"x\n", (1, b"0\n")), // rx:control:C.UTF-8:[x[[a]]:ERE:-c:x
			(b"-cE", br"[x[\t][b[]]", b"\\[]\n", (0, b"1\n")), // rx:control:C.UTF-8:[x[\t][b[]]:ERE:-c:\[]
			(b"-cE", br"[x[\t][b[]]", b"x\n", (1, b"0\n")), // rx:control:C.UTF-8:[x[\t][b[]]:ERE:-c:x
			(b"-c", br"[a[\]]", b"a]\n", (0, b"1\n")), // rxsed:grepctl:C.UTF-8:[a[\]]:grep -c:a]
			(b"-c", br"[a[\]]", b"a\n", (1, b"0\n")), // rxsed:grepctl:C.UTF-8:[a[\]]:grep -c:a
			(b"-c", b"[x[[a]]", b"a]\n", (0, b"1\n")), // rxsed:grepctl:C.UTF-8:[x[[a]]:grep -c:a]
			(b"-c", b"[x[[a]]", b"x\n", (1, b"0\n")), // rxsed:grepctl:C.UTF-8:[x[[a]]:grep -c:x
			(b"-c", br"[x[\t][b[]]", b"\\[]\n", (0, b"1\n")), // rxsed:grepctl:C.UTF-8:[x[\t][b[]]:grep -c:\[]
			(b"-c", br"[x[\t][b[]]", b"x\n", (1, b"0\n")), // rxsed:grepctl:C.UTF-8:[x[\t][b[]]:grep -c:x
			// A back-reference to such a group, as GNU grep reads it.
			(b"-cE", "([é[\\]])\\1".as_bytes(), "é\n".as_bytes(), (1, b"0\n")), // rzgrep:backref:C.UTF-8:([é[\]])\1:-e-cE:é
			(b"-cE", "([é[\\]])\\1".as_bytes(), "é]é]\n".as_bytes(), (0, b"1\n")), // rzgrep:backref:C.UTF-8:([é[\]])\1:-e-cE:é]é]
			(b"-c", "\\([é[\\]]\\)\\1".as_bytes(), "é]é]\n".as_bytes(), (0, b"1\n")), // rzgrep:backref:C.UTF-8:\([é[\]]\)\1:-e-c:é]é]
		];
		for &(flag, pattern, line, expected) in rows {
			let (code, out, err) = run_bytes(&[flag, pattern], line, "C.UTF-8").await;
			assert_eq!(
				(code, out.as_slice(), err.as_str()),
				(expected.0, expected.1, ""),
				"LC_ALL=C.UTF-8 grep {} '{}' on {}",
				flag.escape_ascii(),
				pattern.escape_ascii(),
				line.escape_ascii()
			);
		}

		// In Shift JIS the ERE is refused, as before.
		let refused: &[(&[u8], &[u8])] = &[
			(b"[\x81\x5b\\]]", b"\\\n"), // rb:mb:ja_JP.SJIS:[\x81\x5b\]]:ERE:-c:\
			(b"[\x81\x5b[a]]", b"\x81\x5bb]\n"), // rx:mb:ja_JP.SJIS:[\x81\x5b[a]]:ERE:-c:Cb]
		];
		for &(pattern, line) in refused {
			let (code, out, err) = run_bytes(&[b"-cE", pattern], line, "ja_JP.SJIS").await;
			assert_eq!(
				(code, out.as_slice()),
				(2, &b""[..]),
				"LC_ALL=ja_JP.SJIS grep -cE '{}' on {}: err={err:?}",
				pattern.escape_ascii(),
				line.escape_ascii()
			);
			assert!(
				err.contains("unclosed character class"),
				"LC_ALL=ja_JP.SJIS grep -cE '{}': expected unclosed character class, got {err:?}",
				pattern.escape_ascii()
			);
		}
	}

	/// With two or more patterns each is parsed alone, as the final text the
	/// engine is given and in the wrapping `grep-regex` gives it, before they
	/// are joined, so that no pattern closes what another leaves open: a
	/// pattern that does not parse alone fails an ERE search (exit 2), and in a
	/// BRE takes its literal fallback while the others keep their reading.
	/// Each expectation is a measured answer, its row id beside it: GNU grep
	/// 3.11's in C.UTF-8, under `-i`, `-w`, `-x`, beside a letter class, a
	/// trailing `\`, an open group and an empty line of a pattern file; in
	/// Shift JIS the refusal of the ERE `[\x81\x5b[a]]` beside `[x[[a]]`, which
	/// the release this line starts from gives too, and beside `x]]`, where it
	/// and GNU grep count the line `x]]`: there the refusal is the price of the
	/// check, as no pattern of the pair may close another's bracket. Failure
	/// mode: the joined text was parsed once, so `-E -e '[é[[a]]' -e '[x[[a]]'`
	/// read one bracket expression across both patterns and counted `1` on `é`,
	/// and `-E -e '(a' -e 'b)'` read one group across both and counted `1` on
	/// `a`, where GNU grep counts `0` and refuses.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn each_pattern_is_parsed_alone_before_the_patterns_are_joined() {
		let e = "[é[[a]]".as_bytes();
		let eb = "[é[\\]]".as_bytes();
		let x = b"[x[[a]]".as_slice();
		let rows: &[(&[&[u8]], &[u8], (i32, &[u8]))] = &[
			(&[b"-cE", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[é[[a]]+[x[[a]]:-e-cE:é
			(&[b"-cE", b"-e", e, b"-e", x], b"|\n", (1, b"0\n")), // rxe:pair:C.UTF-8:[é[[a]]+[x[[a]]:-e-cE:|
			(&[b"-c", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[é[[a]]+[x[[a]]:-e-c:é
			(&[b"-c", b"-e", e, b"-e", x], b"|\n", (1, b"0\n")), // rxe:pair:C.UTF-8:[é[[a]]+[x[[a]]:-e-c:|
			(&[b"-cE", b"-e", x, b"-e", e], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[[a]]:-e-cE:é
			(&[b"-cE", b"-e", x, b"-e", e], b"|\n", (1, b"0\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[[a]]:-e-cE:|
			(&[b"-c", b"-e", x, b"-e", e], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[[a]]:-e-c:é
			(&[b"-c", b"-e", x, b"-e", e], b"|\n", (1, b"0\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[[a]]:-e-c:|
			(&[b"-cE", b"-e", eb, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[é[\]]+[x[[a]]:-e-cE:é
			(&[b"-cE", b"-e", eb, b"-e", x], "é]\n".as_bytes(), (0, b"1\n")), // rxe:pair:C.UTF-8:[é[\]]+[x[[a]]:-e-cE:é]
			(&[b"-cE", b"-e", eb, b"-e", x], b"|\n", (1, b"0\n")), // rxe:pair:C.UTF-8:[é[\]]+[x[[a]]:-e-cE:|
			(&[b"-c", b"-e", eb, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[é[\]]+[x[[a]]:-e-c:é
			(&[b"-c", b"-e", eb, b"-e", x], b"x]]\n", (0, b"1\n")), // rxe:pair:C.UTF-8:[é[\]]+[x[[a]]:-e-c:x]]
			(&[b"-cE", b"-e", x, b"-e", eb], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[\]]:-e-cE:é
			(&[b"-cE", b"-e", x, b"-e", eb], b"x]]\n", (0, b"1\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[\]]:-e-cE:x]]
			(&[b"-c", b"-e", x, b"-e", eb], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[\]]:-e-c:é
			(&[b"-c", b"-e", x, b"-e", eb], b"|\n", (1, b"0\n")), // rxe:pair:C.UTF-8:[x[[a]]+[é[\]]:-e-c:|
			(&[b"-cE", b"-e", e, b"-e", b"x]]"], "é\n".as_bytes(), (1, b"0\n")), // rxe:pair:C.UTF-8:[é[[a]]+x]]:-e-cE:é
			(&[b"-cE", b"-e", e, b"-e", b"x]]"], "é]\n".as_bytes(), (0, b"1\n")), // rxe:pair:C.UTF-8:[é[[a]]+x]]:-e-cE:é]
			(&[b"-c", b"-e", e, b"-e", b"x]]"], b"x]]\n", (0, b"1\n")), // rxe:pair:C.UTF-8:[é[[a]]+x]]:-e-c:x]]
			(&[b"-cE", b"-e", b"x]]", b"-e", e], "é]\n".as_bytes(), (0, b"1\n")), // rxe:pair:C.UTF-8:x]]+[é[[a]]:-e-cE:é]
			(&[b"-cE", b"-e", b"x]]", b"-e", e], b"|\n", (1, b"0\n")), // rxe:pair:C.UTF-8:x]]+[é[[a]]:-e-cE:|
			(&[b"-c", b"-e", b"x]]", b"-e", e], "é]\n".as_bytes(), (0, b"1\n")), // rxe:pair:C.UTF-8:x]]+[é[[a]]:-e-c:é]
			// `-i`, `-w` and `-x`.
			(&[b"-ciE", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-ciE:é
			(&[b"-ciE", b"-e", e, b"-e", x], b"A]\n", (0, b"1\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-ciE:A]
			(&[b"-ci", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-ci:é
			(&[b"-ci", b"-e", e, b"-e", x], b"A]\n", (0, b"1\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-ci:A]
			(&[b"-cwE", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cwE:é
			(&[b"-cwE", b"-e", e, b"-e", x], b"a]\n", (0, b"1\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cwE:a]
			(&[b"-cw", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cw:é
			(&[b"-cw", b"-e", e, b"-e", x], b"a]\n", (0, b"1\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cw:a]
			(&[b"-cxE", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cxE:é
			(&[b"-cxE", b"-e", e, b"-e", x], b"a]\n", (0, b"1\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cxE:a]
			(&[b"-cx", b"-e", e, b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cx:é
			(&[b"-cx", b"-e", e, b"-e", x], b"a]\n", (0, b"1\n")), // rzgrep:opt:C.UTF-8:[é[[a]]+[x[[a]]:-e-cx:a]
			(&[b"-ciE", b"-e", x, b"-e", e], "é]\n".as_bytes(), (0, b"1\n")), // rzgrep:opt:C.UTF-8:[x[[a]]+[é[[a]]:-e-ciE:é]
			(&[b"-cwE", b"-e", x, b"-e", e], "é]\n".as_bytes(), (0, b"1\n")), // rzgrep:opt:C.UTF-8:[x[[a]]+[é[[a]]:-e-cwE:é]
			(&[b"-cxE", b"-e", x, b"-e", e], "é]\n".as_bytes(), (0, b"1\n")), // rzgrep:opt:C.UTF-8:[x[[a]]+[é[[a]]:-e-cxE:é]
			(&[b"-cx", b"-e", x, b"-e", e], "é]\n".as_bytes(), (0, b"1\n")), // rzgrep:opt:C.UTF-8:[x[[a]]+[é[[a]]:-e-cx:é]
			// Beside a letter class, which a UTF-8 locale writes as glibc's.
			(&[b"-cE", b"-e", b"[[:alpha:]]x", b"-e", e], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:letters:C.UTF-8:[[:alpha:]]x+[é[[a]]:-e-cE:é
			(&[b"-cE", b"-e", b"[[:alpha:]]x", b"-e", e], "é]\n".as_bytes(), (0, b"1\n")), // rzgrep:letters:C.UTF-8:[[:alpha:]]x+[é[[a]]:-e-cE:é]
			(&[b"-cE", b"-e", b"[[:alpha:]]x", b"-e", e], "Éx\n".as_bytes(), (0, b"1\n")), // rzgrep:letters:C.UTF-8:[[:alpha:]]x+[é[[a]]:-e-cE:Éx
			(&[b"-c", b"-e", e, b"-e", b"[[:alpha:]]x"], "é]\n".as_bytes(), (0, b"1\n")), // rzgrep:letters:C.UTF-8:[é[[a]]+[[:alpha:]]x:-e-c:é]
			(&[b"-c", b"-e", e, b"-e", b"[[:alpha:]]x"], b"ax\n", (0, b"1\n")), // rzgrep:letters:C.UTF-8:[é[[a]]+[[:alpha:]]x:-e-c:ax
			(&[b"-cE", b"-e", b"[[:alpha:]]x", b"-e", br"a\"], b"ax\n", (2, b"")), // rzgrep:letters:C.UTF-8:[[:alpha:]]x+a\:-e-cE:ax
			(&[b"-cE", b"-e", br"a\", b"-e", b"[[:alpha:]]x"], b"ax\n", (2, b"")), // rzgrep:letters:C.UTF-8:a\+[[:alpha:]]x:-e-cE:ax
			// A trailing `\` and an open group.
			(&[b"-cE", b"-e", br"a\", b"-e", b"b"], b"b\n", (2, b"")), // rzgrep:trail:C.UTF-8:a\+b:-e-cE:b
			(&[b"-c", b"-e", b"b", b"-e", br"a\"], b"a\\\n", (0, b"1\n")), // rzgrep:trail:C.UTF-8:b+a\:-e-c:a\
			(&[b"-c", b"-e", b"b", b"-e", br"a\"], b"b\n", (0, b"1\n")), // rzgrep:trail:C.UTF-8:b+a\:-e-c:b
			(&[b"-c", b"-e", b"b", b"-e", br"a\"], b"a\n", (1, b"0\n")), // rzgrep:trail:C.UTF-8:b+a\:-e-c:a
			(&[b"-cE", b"-e", b"(a", b"-e", b"b)"], b"a\n", (2, b"")), // rzgrep:group:C.UTF-8:(a+b):-e-cE:a
			(&[b"-cE", b"-e", b"(a", b"-e", b"b)"], b"ab\n", (2, b"")), // rzgrep:group:C.UTF-8:(a+b):-e-cE:ab
			(&[b"-E", b"-e", b"(a", b"-e", b"b)"], b"a\n", (2, b"")), // rzgrep:group:C.UTF-8:(a+b):-e-E:a
			(&[b"-cE", b"-e", b"b)", b"-e", b"(a"], b"a\n", (2, b"")), // rzgrep:group:C.UTF-8:b)+(a:-e-cE:a
			// Three patterns, each of which parses alone, each parsed in turn.
			(&[b"-c", b"-e", b"a", b"-e", b"b", b"-e", b"c"], b"c\n", (0, b"1\n")), // rzgrep:three:C.UTF-8:a+b+c:-e-c:c
			(&[b"-c", b"-e", b"a", b"-e", b"b", b"-e", b"c"], b"d\n", (1, b"0\n")), // rzgrep:three:C.UTF-8:a+b+c:-e-c:d
			(&[b"-cE", b"-e", b"a", b"-e", b"b", b"-e", b"c"], b"b\n", (0, b"1\n")), // rzgrep:three:C.UTF-8:a+b+c:-e-cE:b
			(&[b"-cE", b"-e", e, b"-e", b"x]]", b"-e", x], "é]\n".as_bytes(), (0, b"1\n")), // rzgrep:three:C.UTF-8:[é[[a]]+x]]+[x[[a]]:-e-cE:é]
			(&[b"-cE", b"-e", e, b"-e", b"x]]", b"-e", x], "é\n".as_bytes(), (1, b"0\n")), // rzgrep:three:C.UTF-8:[é[[a]]+x]]+[x[[a]]:-e-cE:é
			(&[b"-c", b"-e", e, b"-e", b"x]]", b"-e", x], b"a]\n", (0, b"1\n")), // rzgrep:three:C.UTF-8:[é[[a]]+x]]+[x[[a]]:-e-c:a]
			(&[b"-c", b"-e", e, b"-e", b"x]]", b"-e", x], b"|\n", (1, b"0\n")), // rzgrep:three:C.UTF-8:[é[[a]]+x]]+[x[[a]]:-e-c:|
		];
		for &(args, line, expected) in rows {
			let (code, out, err) = run_bytes(args, line, "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!(
				(code, out.as_slice()),
				expected,
				"LC_ALL=C.UTF-8 grep {shown:?} on {}: {err}",
				line.escape_ascii()
			);
			assert_eq!(code == 2, !err.is_empty(), "grep {shown:?}: {err:?}");
		}

		// A pattern file with an empty line: the empty pattern matches every
		// line, as GNU grep reads it.
		for (pats, flag, line) in [
			("[é[[a]]\n\n", "-c", "é\n"),  // rzgrep:empty:C.UTF-8:[é[[a]]+<empty>:-f-c:é
			("[é[[a]]\n\n", "-cE", "x\n"), // rzgrep:empty:C.UTF-8:[é[[a]]+<empty>:-f-cE:x
			("\n[x[[a]]\n", "-c", "x\n"),  // rzgrep:empty:C.UTF-8:<empty>+[x[[a]]:-f-c:x
			("\n[x[[a]]\n", "-cE", "é\n"), // rzgrep:empty:C.UTF-8:<empty>+[x[[a]]:-f-cE:é
		] {
			let dir = tempfile::tempdir().expect("temp dir");
			let file = dir.path().join("pats");
			std::fs::write(&file, pats).expect("pattern file");
			let args = [flag.as_bytes(), b"-f", file.as_os_str().as_encoded_bytes()];
			let (code, out, err) = run_bytes(&args, line.as_bytes(), "C.UTF-8").await;
			assert_eq!((code, out.as_slice()), (0, &b"1\n"[..]), "grep {flag} -f {pats:?} on {line:?}: {err}");
		}
		// The same pair in a pattern file.
		for (pats, flag) in [
			("[é[[a]]\n[x[[a]]\n", "-c"),  // rxe:pair:C.UTF-8:[é[[a]]+[x[[a]]:-f-c:é
			("[é[[a]]\n[x[[a]]\n", "-cE"), // rxe:pair:C.UTF-8:[é[[a]]+[x[[a]]:-f-cE:é
		] {
			let dir = tempfile::tempdir().expect("temp dir");
			let file = dir.path().join("pats");
			std::fs::write(&file, pats).expect("pattern file");
			let args = [flag.as_bytes(), b"-f", file.as_os_str().as_encoded_bytes()];
			let (code, out, err) = run_bytes(&args, "é\n".as_bytes(), "C.UTF-8").await;
			assert_eq!((code, out.as_slice()), (1, &b"0\n"[..]), "grep {flag} -f {pats:?} on é: {err}");
		}

		// In Shift JIS, where `[\x81\x5b[a]]` does not parse alone, the ERE is
		// refused and the BRE reads that pattern as its own text.
		let c = b"[\x81\x5b[a]]".as_slice();
		let sjis: &[(&[&[u8]], &[u8], (i32, &[u8]))] = &[
			(&[b"-cE", b"-e", c, b"-e", x], b"\x81\x5bb]\n", (2, b"")), // rxe:pairmb:ja_JP.SJIS:[C[a]]+[x[[a]]:-e-cE:Cb] (as before; GNU counts 0)
			(&[b"-c", b"-e", c, b"-e", x], b"\x81\x5bb]\n", (1, b"0\n")), // rxe:pairmb:ja_JP.SJIS:[C[a]]+[x[[a]]:-e-c:Cb]
			(&[b"-cE", b"-e", c, b"-e", b"x]]"], b"x]]\n", (2, b"")), // rxe:pairmb:ja_JP.SJIS:[C[a]]+x]]:-e-cE:x]] (GNU counts 1)
			(&[b"-cE", b"-e", c, b"-e", b"x]]"], b"\x81\x5bb]\n", (2, b"")), // rxe:pairmb:ja_JP.SJIS:[C[a]]+x]]:-e-cE:Cb] (GNU counts 0)
			(&[b"-c", b"-e", c, b"-e", b"x]]"], b"x]]\n", (0, b"1\n")), // rxe:pairmb:ja_JP.SJIS:[C[a]]+x]]:-e-c:x]]
		];
		for &(args, line, expected) in sjis {
			let (code, out, err) = run_bytes(args, line, "ja_JP.SJIS").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!(
				(code, out.as_slice()),
				expected,
				"LC_ALL=ja_JP.SJIS grep {shown:?} on {}: {err}",
				line.escape_ascii()
			);
			assert_eq!(code == 2, !err.is_empty(), "grep {shown:?}: {err:?}");
		}
	}

	/// Where the shell exports `LC_ALL=C.UTF-8` and this process's own locale
	/// differs (it never sets one, so its `LC_CTYPE` is C), a bare `[` of a
	/// bracket expression is a member, as GNU grep 3.11 reads it in C.UTF-8:
	/// `[é[[a]]` counts `1` on `é]` and `0` on `é`. The shell's locale lookup
	/// environment is this process's own (`LOCPATH`, `PATH_LOCALE`,
	/// `LOCALE_ARCHIVE` and `GCONV_PATH` are copied), so libc answers for the
	/// shell's locale here. Failure mode: the `[` after `é` was kept bare, so
	/// the ERE was refused (exit 2) and the BRE searched as its own text.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_shell_c_utf8_locale_escapes_a_bare_open_bracket_whatever_the_process_locale() {
		// SAFETY: a null locale asks for the current name and changes nothing;
		// the name lives until the next `setlocale`, and nothing here calls one.
		let own =
			unsafe { std::ffi::CStr::from_ptr(libc::setlocale(libc::LC_CTYPE, std::ptr::null())) };
		assert_ne!(own.to_bytes(), &b"C.UTF-8"[..], "this process's own LC_CTYPE is the shell's");
		let rows: [(&[u8], &[u8], (i32, &[u8])); 4] = [
			(b"-cE", "é]\n".as_bytes(), (0, b"1\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-cE:é]
			(b"-cE", "é\n".as_bytes(), (1, b"0\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-cE:é
			(b"-c", "é]\n".as_bytes(), (0, b"1\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-c:é]
			(b"-c", "é\n".as_bytes(), (1, b"0\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-c:é
		];
		for (flag, line, expected) in rows {
			let (code, out, err) = run_bytes(&[flag, "[é[[a]]".as_bytes()], line, "C.UTF-8").await;
			assert_eq!(
				(code, out.as_slice(), err.as_str()),
				(expected.0, expected.1, ""),
				"LC_ALL=C.UTF-8 grep {} '[é[[a]]' on {}",
				flag.escape_ascii(),
				line.escape_ascii()
			);
		}
	}

	/// Where the shell's locale lookup environment differs from this
	/// process's, libc cannot answer for the shell's locale here
	/// (`ctype_is_utf8_here` gives `None`), and a name with a UTF-8 codeset
	/// reads a bare `[` of a bracket expression as a member, as GNU grep 3.11
	/// reads it in C.UTF-8. The test makes the shell's `LOCPATH` differ on
	/// purpose: it is this process's own with a `/` appended (the same
	/// directory, another value), or `/` where this process has none; the other
	/// lookup variables are copied. Failure mode: the `[` after `é` was kept
	/// bare, so the ERE was refused (exit 2) and the BRE searched as its own
	/// text.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_utf8_locale_name_reads_a_bare_open_bracket_as_a_member_where_libc_cannot_be_asked() {
		use std::os::unix::ffi::OsStrExt as _;

		let locpath = match std::env::var("LOCPATH") {
			Ok(dir) if !dir.is_empty() => format!("{dir}/"),
			_ => "/".to_owned(),
		};
		let mut owned = vec![("LC_ALL", "C.UTF-8".to_owned()), ("LOCPATH", locpath)];
		for var in ["PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
			if let Ok(value) = std::env::var(var) {
				owned.push((var, value));
			}
		}
		let (mut host, _capture) = Host::for_test("grep", "", "/");
		for (var, value) in &owned {
			host.set_test_var(var, value);
		}
		assert_eq!(crate::locale::ctype_is_utf8_here(&host), None, "libc answers for the shell here");
		let vars: Vec<(&str, &str)> = owned.iter().map(|(var, value)| (*var, value.as_str())).collect();
		let rows: [(&[u8], &[u8], (i32, &[u8])); 4] = [
			(b"-cE", "é]\n".as_bytes(), (0, b"1\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-cE:é]
			(b"-cE", "é\n".as_bytes(), (1, b"0\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-cE:é
			(b"-c", "é]\n".as_bytes(), (0, b"1\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-c:é]
			(b"-c", "é\n".as_bytes(), (1, b"0\n")), // rxe:single:C.UTF-8:[é[[a]]:-e-c:é
		];
		for (flag, line, expected) in rows {
			let argv = [OsStr::new("grep"), OsStr::from_bytes(flag), OsStr::new("[é[[a]]")];
			let (code, out, err) = crate::host::run_extra_bytes(&argv, line, Path::new("/"), &vars).await;
			assert_eq!(
				(code, out.as_slice(), err.as_slice()),
				(expected.0, expected.1, &b""[..]),
				"LC_ALL=C.UTF-8 LOCPATH={} grep {} '[é[[a]]' on {}",
				owned[1].1,
				flag.escape_ascii(),
				line.escape_ascii()
			);
		}
	}

	/// A locale name's codeset is the field after a `.` that comes before any
	/// `@`: a modifier is no codeset. So a name such as `ja_JP@utf8`, whose
	/// data can have any codeset, is not taken for UTF-8 where libc cannot be
	/// asked about it. Failure mode: the field after the first `.` or `@` was
	/// read, so `ja_JP@utf8` and `x@UTF-8` were UTF-8.
	#[test]
	fn a_locale_codeset_is_the_field_before_any_modifier() {
		for (name, utf8) in [
			("C.UTF-8", true),
			("en_US.utf8", true),
			("x.UTF-8@mod", true),
			("ja_JP@utf8", false),
			("x@UTF-8", false),
			("ja_JP", false),
			("C", false),
		] {
			assert_eq!(crate::locale::codeset_is_utf8(name), utf8, "{name}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn a_brace_that_opens_no_interval_is_literal_in_an_ere() {
		// Every expectation below is a measurement from /usr/bin/grep against
		// this same input, not a reading of the spec.
		let input = "{a}\na{\n{foo\na{1}b\nplain\n}\n[{]\n";
		for (pattern, want) in [
			("{a}", "1\n"),
			("a{", "2\n"),
			("{foo", "1\n"),
			("}", "3\n"),
			("[{]", "5\n"),
			(r"\{a\}", "1\n"),
			// Still a real interval, and still applied.
			("a{1}", "4\n"),
			("a{1,2}", "4\n"),
		] {
			let (code, out, err) = run(&["-Ec", pattern], input).await;
			assert_eq!(code, 0, "-E {pattern}: {err}");
			assert_eq!(out, want, "-E {pattern}");
		}

		// At the start of the pattern GNU's ERE skips the `{` of an interval
		// and prints the rest for -o.
		let (code, out, err) = run(&["-Eo", "{1}"], input).await;
		assert_eq!((code, out.as_str()), (0, "1}\n"), "{err}");
	}

	/// Runs `grep` with `args` on `stdin` in the shell locale `locale`
	/// (`LC_ALL`), returning its exit status and the bytes of its stdout.
	async fn run_in_locale(args: &[&str], stdin: &[u8], locale: &str) -> (i32, Vec<u8>) {
		let (mut host, capture) = Host::for_test_async("grep", stdin, "/");
		host.set_test_var("LC_ALL", locale);
		let code = run_parsed(args, &mut host).await;
		(code, capture.stdout())
	}

	/// [`run_in_locale`] with this process's locale environment (`LOCPATH`,
	/// `PATH_LOCALE`, `LOCALE_ARCHIVE`, `GCONV_PATH`) in the shell too, as a
	/// command this process starts would have it.
	async fn run_in_own_locale(args: &[&str], stdin: &[u8], locale: &str) -> (i32, Vec<u8>) {
		let (mut host, capture) = Host::for_test_async("grep", stdin, "/");
		host.set_test_var("LC_ALL", locale);
		for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
			if let Ok(value) = std::env::var(var) {
				host.set_test_var(var, &value);
			}
		}
		let code = run_parsed(args, &mut host).await;
		(code, capture.stdout())
	}

	/// In the C locale each byte is a character, so on a line that is not
	/// UTF-8 `.`, a bracket expression, `-w`'s word edges, `-P` and the
	/// longest match `-o` prints read the bytes 0xE9 and 0xC3 one character
	/// each, and `[^\351]` holds every byte but 0xE9. Failure mode: such a
	/// line was read as UTF-8, where neither byte is a character, so `f.o`
	/// skipped `f\xe9o`, `-w caf` found `caf` inside a word, `-P` matched
	/// nothing there, `-o -e f -e f.o` printed `f`, and `-c '[^\351]'` did not
	/// count all five lines. Each expectation is GNU grep 3.11's stdout under
	/// `LC_ALL=C`. A multibyte locale that is not UTF-8 is no byte locale: in
	/// zh_CN.GB18030 `\xa8\xa6` is the letter é, so `-iw fox` finds no word in
	/// `\xa8\xa6fox`, and GNU grep 3.11 exits 1 with no output. Failure mode: the
	/// bytes were read as characters there too, and the line matched. The row
	/// runs twice: in the process's own locale environment, and in a shell that
	/// exports a `LOCPATH` this process lacks, holding that locale, where libc
	/// here cannot be asked and the line is still read as text. A byte locale
	/// libc loads with `MB_CUR_MAX` 1 reads a byte to a character as C does: in
	/// de_DE.ISO-8859-1 `-o f.o` prints `f\xe9o`. Failure mode: the probe
	/// answered no and the line was read as text. A byte locale with letters
	/// outside ASCII takes the word characters of `-w` from the locale, as GNU
	/// grep does: in de_DE.ISO-8859-1 `\xaa` and `\xe9` are letters, so `-w a`
	/// finds no word in `a\xaa` and `-w .` none in `\xe9\xe9\xe9`, where `\x80`
	/// is none and `a\x80` holds the word `a`; likewise in tr_TR.ISO-8859-9.
	/// Failure mode: the word edges were ASCII's, and each of those lines
	/// matched. A byte of a pattern that is not UTF-8 is the character it is
	/// there too, where the text of the pattern gives one U+FFFD for it, written
	/// as the three bytes EF BF BD: in de_DE.ISO-8859-1 `-wE '\xaa*'` selects
	/// `\x80.\xa0` through the empty repeat, `-wE '[-\xb2]'` selects no `\xbf`,
	/// `-wE '(\x81\x33\xea\x35)*'` no `\x813\xea5x`, and `-c 'caf\xe9'` counts
	/// `caf\xe9`. A range and a class are read by the locale's own collation and
	/// ctype, where the byte reading has ASCII's: `-c '[^a-z]'`, `-c
	/// '[^[:alpha:]]'` and `-c '\W'` count no `\xe1` or `\xe9`, which are
	/// letters there, and `-wE '[\xaa-\xe9]'` selects no `\xc7`, which the
	/// locale puts outside the range. Failure mode: the search read the byte as
	/// outside the class, or inside the range by its value, and counted or
	/// selected it. In C a `\` in an ERE's bracket expression is a member:
	/// `-cE '[\W]'` counts no `\xe9`, and `-cE '[\pL]'` counts `p`; in
	/// de_DE.ISO-8859-1 `-cE '[\W]'` counts no `\xe9` either. Failure mode: the
	/// engine read the `\` as an escape, counted `\xe9` as a byte that is no
	/// word character, and refused `\pL` with Unicode off. In C `-cP '\xaa*x'`
	/// counts `x`, and so it does where the pattern comes with an option that is
	/// not UTF-8 either (`--exclude-dir=\xe9`, `--exclude=\xe9`). Failure mode:
	/// PCRE2 without UTF mode read the U+FFFD of the pattern's text as three
	/// bytes and repeated the last; and that option made the whole argument
	/// list read again as text, the pattern with it. `-ic '[\xdf-\xe0]'` is no
	/// error in C. Failure mode: the range ran backwards once `à` was
	/// upper-cased by Unicode's rules. `-owE 'x\xa4\xa2*|y'` prints `x\xa4`
	/// from `\xa4\xa4x\xa4\xa2a` in C. Failure mode: the pattern byte was the
	/// pattern's U+FFFD and matched nothing. In de_DE.ISO-8859-1 `-ic
	/// '[^\xe9]'` counts no `\xc9` and `-c '[^[=a=]]'` no `\xe1`, and `-cP
	/// '\W'`, `-cP '[^[:alpha:]]'` and `-cP '[[:^alpha:]]'` count no letter.
	/// Failure mode: the byte reading folded ASCII alone, held no `\xe1` in
	/// `[=a=]`, and read each letter as outside the class. There `-cP '[^a-z]'`
	/// counts `\xe1`, a range read by the values of its ends, and so do `-ciP
	/// '[^a-z]'` and `-ic '[^a]'`, whose letters have ASCII's case partners
	/// there. Failure mode: under `-i` every negated bracket expression was
	/// read as text, where `\xe1` is no character. There `-c '\xe9\B'` and `-cE
	/// '\xe9\B'` count no `\xe9`, and `-c '\xe9\<a'` and `-cE '\xe9\<a'` no
	/// `\xe9a`. Failure mode: the engine's word edges were ASCII's, where
	/// `\xe9` is no word character. So do `-cP '\xe9\B'`, and `-cwP '\xe9'` on
	/// `\xe9\xe9`. Failure mode: PCRE2 without UTF read the pattern's bytes with
	/// ASCII's word characters, where `\xe9` is none. Where `LANG` names a locale
	/// that does not load (`xx_YY.ISO-8859-1`) and `LC_CTYPE` is
	/// de_DE.ISO-8859-1, `-w a` selects `a\xaa`. Failure mode: the word
	/// characters were de_DE.ISO-8859-1's, where `\xaa` is a letter. In
	/// tr_TR.ISO-8859-9 `-icP '[^i]'`, `-cP '(?i)[^i]'`, `-cP '(?i:[^i])'`,
	/// `-cP '(?si)[^i]'`, `-cP '(?^i)[^i]'`, `-cP '(?^i:[^i])'` and `-icP
	/// '[^h-j]'` count no `\xdd`, the upper case of `i` there, and `-ic '[^a]'`
	/// counts `\xe1`. Failure mode: the byte reading folded ASCII alone and
	/// counted `\xdd`, and `[^a]` was read as text. There `-icP '(?^)[^i]'`,
	/// `-icP '(?^s)[^i]'` and `-icP '(?^)a|[^i]'` count `\xdd`, a pattern that
	/// opens with a reset of the options being no longer caseless, and `-icP
	/// '(?^i)[^i]'` counts none. Failure mode: `-i` alone made the pattern read
	/// as text, where `\xdd` is no character. On `x\xdd`, `-icP '(?!^)[^i]'`
	/// and `-icP '(?^:x)[^i]'` count no `\xdd` either. Failure mode: the `^` of
	/// a lookahead, and a reset that ends at its group's `)`, were read as a
	/// reset of the pattern, and the byte reading folded ASCII alone. Each is
	/// skipped where the system does not make the locale.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_c_locale_reads_a_line_that_is_not_utf8_a_byte_to_a_character() {
		let input = b"caf\xe9 foo\nx\xc3(y foo\nplain foo bar\ncafe\nf\xe9o\n";
		for (args, expected) in [
			(&["-o", "f.o"][..], &b"foo\nfoo\nfoo\nf\xe9o\n"[..]),
			(&["caf."], b"caf\xe9 foo\ncafe\n"),
			(&["-n", "x.("], b"2:x\xc3(y foo\n"),
			(&["-i", "X.(Y"], b"x\xc3(y foo\n"),
			(&["-v", "[^a-z ]"], b"plain foo bar\ncafe\n"),
			(&["-c", r"^.\{8\}$"], b"2\n"),
			(&["-oE", "caf|x."], b"caf\nx\xc3\ncaf\n"),
			(&["-o", "-e", "f", "-e", "f.o"], b"f\nfoo\nfoo\nfoo\nf\nf\xe9o\n"),
			(&["-w", "caf"], b"caf\xe9 foo\n"),
			(&["-ow", "f.o"], b"foo\nfoo\nfoo\nf\xe9o\n"),
			(&["-P", "caf."], b"caf\xe9 foo\ncafe\n"),
			(&["-cP", r"x.\("], b"1\n"),
		] {
			assert_eq!(
				run_in_locale(args, input, "C").await,
				(0, expected.to_vec()),
				"grep {args:?}"
			);
		}
		#[cfg(unix)]
		{
			use std::os::unix::ffi::OsStrExt as _;

			let argv = [OsStr::new("grep"), OsStr::new("-c"), OsStr::from_bytes(b"[^\xe9]")];
			let (cwd, vars) = (std::env::temp_dir(), [("LC_ALL", "C")]);
			let lines = b"caf\xe9\nab\xffc\nok\nx\xc3(y\n\xff\xfe\n";
			let (code, out, _) = crate::host::run_extra_bytes(&argv, lines, &cwd, &vars).await;
			assert_eq!((code, out.as_slice()), (0, &b"5\n"[..]), "grep -c [^\\xe9]");
			let rows: [(&[&[u8]], &[u8], (i32, &[u8])); 7] = [
				(&[b"-cP", b"\xaa*x"], b"x\n", (0, b"1\n")),
				(&[b"-cE", b"[\\W]"], b"\xe9\n", (1, b"0\n")),
				(&[b"-cE", b"[\\pL]"], b"p\n", (0, b"1\n")),
				(&[b"-ic", b"[\xdf-\xe0]"], b"a\n", (1, b"0\n")),
				(&[b"-c", b"--exclude-dir=\xe9", b"-e", b"\xaa*x"], b"x\n", (0, b"1\n")),
				(&[b"-c", b"--exclude=\xe9", b"-e", b"\xaa*x"], b"x\n", (0, b"1\n")),
				(&[b"-owE", b"-e", b"x\xa4\xa2*|y"], b"\xa4\xa4x\xa4\xa2a\n", (0, b"x\xa4\n")),
			];
			for (args, input, expected) in rows {
				let argv: Vec<&OsStr> =
					std::iter::once(OsStr::new("grep")).chain(args.iter().map(|arg| OsStr::from_bytes(arg))).collect();
				let (code, out, _) = crate::host::run_extra_bytes(&argv, input, &cwd, &vars).await;
				assert_eq!((code, out.as_slice()), expected, "grep {args:?}");
			}
		}
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		{
			let locale = "zh_CN.GB18030";
			if crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
				let (mut host, capture) = Host::for_test_async("grep", &b"\xa8\xa6fox\n"[..], "/");
				host.set_test_var("LC_ALL", locale);
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						host.set_test_var(var, &value);
					}
				}
				let code = run_parsed(&["-iw", "fox"], &mut host).await;
				assert_eq!((code, capture.stdout()), (1, Vec::new()), "grep -iw fox in {locale}");
			} else {
				eprintln!("skipping: the {locale} locale is not installed");
			}
		}
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		{
			let locales = tempfile::tempdir().unwrap();
			let made = std::process::Command::new("localedef")
				.args(["-c", "-i", "zh_CN", "-f", "GB18030"])
				.arg(locales.path().join("zh_CN.GB18030"))
				.output();
			if made.is_ok() && locales.path().join("zh_CN.GB18030/LC_CTYPE").exists() {
				let (mut host, capture) = Host::for_test_async("grep", &b"\xa8\xa6fox\n"[..], "/");
				host.set_test_var("LC_ALL", "zh_CN.GB18030");
				host.set_test_var("LOCPATH", locales.path().to_str().unwrap());
				let code = run_parsed(&["-iw", "fox"], &mut host).await;
				assert_eq!(
					(code, capture.stdout()),
					(1, Vec::new()),
					"grep -iw fox in zh_CN.GB18030 of the shell's LOCPATH"
				);
			} else {
				eprintln!("skipping: localedef cannot make the zh_CN.GB18030 locale");
			}
		}
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		{
			let locale = "de_DE.ISO-8859-1";
			if crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
				let (mut host, capture) = Host::for_test_async("grep", &b"f\xe9o\n"[..], "/");
				host.set_test_var("LC_ALL", locale);
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						host.set_test_var(var, &value);
					}
				}
				let code = run_parsed(&["-o", "f.o"], &mut host).await;
				assert_eq!((code, capture.stdout()), (0, b"f\xe9o\n".to_vec()), "grep -o f.o in {locale}");
			} else {
				eprintln!("skipping: the {locale} locale is not installed");
			}
		}
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		{
			let locale = "de_DE.ISO-8859-1";
			if crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
				let (mut host, capture) = Host::for_test_async("grep", &b"a\xaa\n"[..], "/");
				host.set_test_var("LC_ALL", "");
				host.set_test_var("LC_CTYPE", locale);
				host.set_test_var("LANG", "xx_YY.ISO-8859-1");
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						host.set_test_var(var, &value);
					}
				}
				let code = run_parsed(&["-w", "a"], &mut host).await;
				assert_eq!(
					(code, capture.stdout()),
					(0, b"a\xaa\n".to_vec()),
					"grep -w a where LANG does not load"
				);
			} else {
				eprintln!("skipping: the {locale} locale is not installed");
			}
		}
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		{
			for (locale, args, input, expected) in [
				("de_DE.ISO-8859-1", &["-w", "a"][..], &b"a\xaa\n"[..], (1, &b""[..])),
				("de_DE.ISO-8859-1", &["-w", "."], b"\xe9\xe9\xe9\n", (1, b"")),
				("de_DE.ISO-8859-1", &["-w", "."], b"\xe9\n", (0, b"\xe9\n")),
				("de_DE.ISO-8859-1", &["-w", "a"], b"a\x80\n", (0, b"a\x80\n")),
				("de_DE.ISO-8859-1", &["-ow", "a"], b"\xe9 a\xaa a\n", (0, b"a\n")),
				("tr_TR.ISO-8859-9", &["-w", "a"], b"a\xfd\n", (1, b"")),
			] {
				if !crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
					eprintln!("skipping: the {locale} locale is not installed");
					continue;
				}
				let (mut host, capture) = Host::for_test_async("grep", input, "/");
				host.set_test_var("LC_ALL", locale);
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						host.set_test_var(var, &value);
					}
				}
				let code = run_parsed(args, &mut host).await;
				assert_eq!(
					(code, capture.stdout()),
					(expected.0, expected.1.to_vec()),
					"grep {args:?} in {locale}"
				);
			}
		}
		#[cfg(all(unix, target_os = "linux", target_env = "gnu"))]
		{
			use std::os::unix::ffi::OsStrExt as _;

			let locale = "de_DE.ISO-8859-1";
			if crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
				let mut vars = vec![("LC_ALL".to_owned(), locale.to_owned())];
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						vars.push((var.to_owned(), value));
					}
				}
				let vars: Vec<(&str, &str)> =
					vars.iter().map(|(name, value)| (name.as_str(), value.as_str())).collect();
				for (flags, pattern, input, expected) in [
					("-wE", &b"\xaa*"[..], &b"\x80.\xa0\n"[..], (0, &b"\x80.\xa0\n"[..])),
					("-wE", b"[-\xb2]", b"\xbf\xb2\xdd\n", (1, b"")),
					("-c", b"caf\xe9", b"caf\xe9\n", (0, b"1\n")),
					("-wE", b"(\x81\x33\xea\x35)*", b"\x81\x33\xea\x35x\n", (1, b"")),
					("-cwE", b"(\xa4\xa2)*.", b"y\xa4\xa2yx\n", (0, b"1\n")),
					("-c", b"[^a-z]", b"\xe1\n", (1, b"0\n")),
					("-c", b"[^[:alpha:]]", b"\xe1\n", (1, b"0\n")),
					("-c", b"\\W", b"\xe9\n", (1, b"0\n")),
					("-wE", b"[\xaa-\xe9]", b"\xc7\n", (1, b"")),
					("-cE", b"[\\W]", b"\xe9\n", (1, b"0\n")),
					("-ic", b"[^\xe9]", b"\xc9\n", (1, b"0\n")),
					("-ic", b"[^a]", b"\xe1\n", (0, b"1\n")),
					("-c", b"[^[=a=]]", b"\xe1\n", (1, b"0\n")),
					("-cP", b"\\W", b"\xe9\n", (1, b"0\n")),
					("-cP", b"[^[:alpha:]]", b"\xe1\n", (1, b"0\n")),
					("-cP", b"[[:^alpha:]]", b"\xe1\n", (1, b"0\n")),
					("-cP", b"[^a-z]", b"\xe1\n", (0, b"1\n")),
					("-ciP", b"[^a-z]", b"\xe1\n", (0, b"1\n")),
					("-c", b"\xe9\\B", b"\xe9\n", (1, b"0\n")),
					("-cE", b"\xe9\\B", b"\xe9\n", (1, b"0\n")),
					("-c", b"\xe9\\<a", b"\xe9a\n", (1, b"0\n")),
					("-cE", b"\xe9\\<a", b"\xe9a\n", (1, b"0\n")),
					("-cwP", b"\xe9", b"\xe9\xe9\n", (1, b"0\n")),
					("-cP", b"\xe9\\B", b"\xe9\n", (1, b"0\n")),
				] {
					let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new("-e"), OsStr::from_bytes(pattern)];
					let (code, out, _) =
						crate::host::run_extra_bytes(&argv, input, &std::env::temp_dir(), &vars).await;
					assert_eq!(
						(code, out.as_slice()),
						expected,
						"grep {flags} {pattern:?} in {locale}"
					);
				}
			} else {
				eprintln!("skipping: the {locale} locale is not installed");
			}
		}
		#[cfg(all(unix, target_os = "linux", target_env = "gnu"))]
		{
			use std::os::unix::ffi::OsStrExt as _;

			let locale = "tr_TR.ISO-8859-9";
			if crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
				let mut vars = vec![("LC_ALL".to_owned(), locale.to_owned())];
				for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
					if let Ok(value) = std::env::var(var) {
						vars.push((var.to_owned(), value));
					}
				}
				let vars: Vec<(&str, &str)> =
					vars.iter().map(|(name, value)| (name.as_str(), value.as_str())).collect();
				for (flags, pattern, input, expected) in [
					("-icP", &b"[^i]"[..], &b"\xdd\n"[..], (1, &b"0\n"[..])),
					("-cP", b"(?i)[^i]", b"\xdd\n", (1, b"0\n")),
					("-cP", b"(?i:[^i])", b"\xdd\n", (1, b"0\n")),
					("-cP", b"(?si)[^i]", b"\xdd\n", (1, b"0\n")),
					("-cP", b"(?^i)[^i]", b"\xdd\n", (1, b"0\n")),
					("-cP", b"(?^i:[^i])", b"\xdd\n", (1, b"0\n")),
					("-icP", b"(?^)[^i]", b"\xdd\n", (0, b"1\n")),
					("-icP", b"(?^s)[^i]", b"\xdd\n", (0, b"1\n")),
					("-icP", b"(?^)a|[^i]", b"\xdd\n", (0, b"1\n")),
					("-icP", b"(?!^)[^i]", b"x\xdd\n", (1, b"0\n")),
					("-icP", b"(?^:x)[^i]", b"x\xdd\n", (1, b"0\n")),
					("-icP", b"(?^i)[^i]", b"\xdd\n", (1, b"0\n")),
					("-icP", b"[^h-j]", b"\xdd\n", (1, b"0\n")),
					("-ic", b"[^a]", b"\xe1\n", (0, b"1\n")),
				] {
					let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new("-e"), OsStr::from_bytes(pattern)];
					let (code, out, _) =
						crate::host::run_extra_bytes(&argv, input, &std::env::temp_dir(), &vars).await;
					assert_eq!(
						(code, out.as_slice()),
						expected,
						"grep {flags} {pattern:?} in {locale}"
					);
				}
			} else {
				eprintln!("skipping: the {locale} locale is not installed");
			}
		}
	}

	/// What a byte locale with letters reads by its own collation and ctype is a
	/// range, a class or an equivalence class in a negated bracket expression,
	/// a range with an end outside ASCII, and `\W`; a list, a `-` at either end,
	/// a bracket the pattern escapes, a `-` outside a bracket, a range of ASCII
	/// in a bracket that is not negated and a collating symbol are not. Under
	/// `-i`, or after a Perl pattern's `(?i)`, a negated bracket expression is
	/// where it holds a byte whose case partners are not ASCII's, or a Perl
	/// range holds one between its ends: in tr_TR.ISO-8859-9 `[^i]` and `-P
	/// '[^h-j]'` are, in de_DE.ISO-8859-1 `[^i]` is not. `-i` does not count
	/// for a Perl pattern that opens with a reset (`(?^)`, `(?^s)`) and no `i`
	/// after it; a reset group (`(?^:x)`) and a `^` in another group (`(?!^)`,
	/// `(?<n>^a)`, `(?#^)`) are no reset. In a Perl pattern a range is otherwise
	/// not, and a negated class is. A `\` in a bracket expression is (an ERE's
	/// in every single-byte locale, a Perl pattern's where the locale has
	/// letters), and in a byte locale without letters nothing else is.
	#[test]
	fn a_class_the_locale_reads_is_found_in_the_pattern() {
		// The case tables of de_DE.ISO-8859-1 and tr_TR.ISO-8859-9 for the
		// bytes these rows hold: `\xc9` and `\xe9` are partners, and in tr_TR
		// `I` and `\xfd`, `i` and `\xdd` are too.
		let mut de = [true; 256];
		for byte in [0xc9_u8, 0xe9] {
			de[usize::from(byte)] = false;
		}
		let mut tr = de;
		for byte in [b'I', b'i', 0xdd, 0xfd] {
			tr[usize::from(byte)] = false;
		}
		for (pattern, want) in [
			(&b"[^a-z]"[..], true),
			(b"[^a-z]+", true),
			(b"x[^0-9]", true),
			(b"[^[:alpha:]]", true),
			(b"[^]-a]", true),
			(b"[^\xe9-\xf0]", true),
			(b"[a-z][^a-z]", true),
			(b"[\xaa-\xe9]", true),
			(b"[--\xaa]*", true),
			(b"[a-\xe9]", true),
			(b"[a-z\xe9]", false),
			(b"[\xe9a-z]", false),
			(b"[[:alpha:]\xe9]", false),
			(b"[a-z]", false),
			(b"[[:alpha:]]", false),
			(b"[[:alpha:]][^b]", false),
			(b"[^a-]", false),
			(b"[^-a]", false),
			(b"[^abc]", false),
			(b"[^]a]-", false),
			(b"a-z", false),
			(b"\\[^a-z]", false),
			(b"[^[.a.]-]", false),
			(b"[^[=a=]]", true),
			(b"[^[.].]a-z]", true),
			(b"[^a\\]", false),
			(b"\xe9*", false),
			(b"\\W", true),
			(b"a\\Wb", true),
			(b"\\\\W", false),
			(b"[\\W]", false),
			(b"\\w\\S\\D", false),
		] {
			assert_eq!(
				reads_a_class_by_the_locale(pattern, MatchMode::Default, false, Some(&de)),
				want,
				"{pattern:?}"
			);
		}
		for (pattern, mode, ignore_case, words, want) in [
			(&b"[\\W]"[..], MatchMode::Extended, false, true, false),
			(b"[^a\\]", MatchMode::Extended, false, true, false),
			(b"[\\W]", MatchMode::Perl, false, true, true),
			(b"[^\xe9]", MatchMode::Default, true, true, true),
			(b"[^\xe9]", MatchMode::Default, false, true, false),
			(b"[\\W]", MatchMode::Extended, false, false, false),
			(b"[\\pL]", MatchMode::Extended, false, false, false),
			(b"[\\W]", MatchMode::Default, false, false, false),
			(b"[^a-z]", MatchMode::Extended, true, false, false),
			(b"\\W", MatchMode::Default, false, false, false),
			(b"[\xaa-\xe9]", MatchMode::Default, false, false, false),
			(b"\\W", MatchMode::Perl, false, true, true),
			(b"[^[:alpha:]]", MatchMode::Perl, false, true, true),
			(b"[[:^alpha:]]", MatchMode::Perl, false, true, true),
			(b"[^\\w]", MatchMode::Perl, false, true, true),
			(b"[^a-z]", MatchMode::Perl, true, true, false),
			(b"[[:alpha:]]", MatchMode::Perl, false, true, false),
		] {
			assert_eq!(
				reads_a_class_by_the_locale(pattern, mode, ignore_case, words.then_some(&de)),
				want,
				"{pattern:?} {mode:?} -i {ignore_case} words {words}"
			);
		}
		for (pattern, mode, ignore_case, (locale, ascii_case), want) in [
			(&b"[^a]"[..], MatchMode::Default, true, ("de", &de), false),
			(b"[^\xc9]", MatchMode::Extended, true, ("de", &de), true),
			(b"[^i]", MatchMode::Default, true, ("de", &de), false),
			(b"[^i]", MatchMode::Default, true, ("tr", &tr), true),
			(b"[^a]", MatchMode::Default, true, ("tr", &tr), false),
			(b"[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"[^I]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"[^i]", MatchMode::Perl, true, ("de", &de), false),
			(b"[^i]", MatchMode::Perl, false, ("tr", &tr), false),
			(b"(?i)[^i]", MatchMode::Perl, false, ("tr", &tr), true),
			(b"(?i:[^i])", MatchMode::Perl, false, ("tr", &tr), true),
			(b"(?si)[^i]", MatchMode::Perl, false, ("tr", &tr), true),
			(b"(?^i)[^i]", MatchMode::Perl, false, ("tr", &tr), true),
			(b"(?^i:[^i])", MatchMode::Perl, false, ("tr", &tr), true),
			(b"(?^)[^i]", MatchMode::Perl, true, ("tr", &tr), false),
			(b"(?^s)[^i]", MatchMode::Perl, true, ("tr", &tr), false),
			(b"(?^:[^i])", MatchMode::Perl, true, ("tr", &tr), true),
			(b"(?!^)[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"(?^:x)[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"(?<n>^a)[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"(?#^)[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"(?^i)[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"(?^)(?i)[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"a|(?^)[^i]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"(?^)[^i]", MatchMode::Default, true, ("tr", &tr), true),
			(b"(?s-i)[^i]", MatchMode::Perl, false, ("tr", &tr), false),
			(b"(?i)[^i]", MatchMode::Perl, false, ("de", &de), false),
			(b"[^h-j]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"[^A-Z]", MatchMode::Perl, true, ("tr", &tr), true),
			(b"[^a-d]", MatchMode::Perl, true, ("tr", &tr), false),
			(b"[^a-z]", MatchMode::Perl, true, ("de", &de), false),
			(b"[^-i]", MatchMode::Perl, true, ("de", &de), false),
		] {
			assert_eq!(
				reads_a_class_by_the_locale(pattern, mode, ignore_case, Some(ascii_case)),
				want,
				"{pattern:?} {mode:?} -i {ignore_case} in {locale}"
			);
		}
	}

	/// GNU grep 3.11's answers. In a UTF-8 locale the letter classes are
	/// glibc's: `[:alpha:]` holds every letter and the digits that are not
	/// ASCII, `[:upper:]` and `[:lower:]` the title-case letters too. Under
	/// `-i` a range holds the characters whose upper case is in the range of
	/// its ends' upper case, so `[a-Z]` runs from `A` to `Z`, `[A-z]` holds no
	/// `_`, `[u-~]` holds `_` and not `a`, and `[Z-a]` is refused; it reads
	/// `[:lower:]` and `[:upper:]` as `[:alpha:]`, so `中` is a case of
	/// `[[:lower:]]`; and `ı`, whose upper case is `I` there, is a case of `I`,
	/// also in a class that holds `I`. In the C locale a range reads as written
	/// and `-i` folds ASCII letters only. A back-reference in one pattern
	/// leaves the others as they are, and `ı` stays a case of `I` on a line
	/// that is not UTF-8, beside a pattern byte that is not UTF-8 too. Each row
	/// runs with this process's locale environment.
	/// Regressed: `I` and `[[:upper:]]` did not match `ı`, `[a-Z]` was searched
	/// as its own text (`-E` exited 2), `[A-z]` counted `_`, `[u-~]` matched
	/// `a`, and `[[:lower:]]` and `[[:upper:]]` held ASCII letters alone,
	/// `[[:alpha:]]` no digit.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_leaves_the_other_patterns_classes_as_they_are() {
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &["-ic", "I"][..], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[^I]"], "\u{131}\n", (1, "0\n")),
			("C.UTF-8", &["-iFc", "I"], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "\u{131}"], "I\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[[:upper:]]"], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[^[:upper:]]"], "\u{131}\n", (1, "0\n")),
			("C.UTF-8", &["-iEc", "[]I]"], "\u{131}\n", (0, "1\n")),
			("C", &["-ic", "[^[:upper:]]"], "\u{131}\n", (0, "1\n")),
			("C", &["-ic", "I"], "\u{131}\n", (1, "0\n")),
			("C", &["-ic", "\u{131}"], "I\n", (1, "0\n")),
			("C.UTF-8", &["-ic", "[a-Z]"], "b\n", (0, "1\n")),
			("C.UTF-8", &["-iEc", "[a-Z]"], "b\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[A-z]"], "_\n", (1, "0\n")),
			("C.UTF-8", &["-io", "[u-~]"], "au\n", (0, "u\n")),
			("C.UTF-8", &["-ioE", "[u-~]+"], "au\n", (0, "u\n")),
			("C.UTF-8", &["-ic", "[u-~]"], "a\n_\nZ\nA\n{\n", (0, "3\n")),
			("C.UTF-8", &["-ic", "[^u-~]"], "a\n", (0, "1\n")),
			("C.UTF-8", &["-i", "[z-~]"], "a\n_\n", (0, "_\n")),
			("C", &["-ic", "[a-Z]"], "a\nB\n", (1, "0\n")),
			("C", &["-ic", "[A-z]"], "_\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "^[[:lower:]]$"], "\u{4e2d}\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "^[^[:lower:]]$"], "\u{4e2d}\n", (1, "0\n")),
			("C.UTF-8", &["-ci", "[Z-a]"], "x\n", (2, "")),
			("C.UTF-8", &["-c", "[[:alpha:]]"], "\u{663}\n", (0, "1\n")),
			("C.UTF-8", &["-c", "[[:upper:]]"], "\u{1c5}\n", (0, "1\n")),
			("C.UTF-8", &["-c", "-e", "^[[:lower:]]$", "-e", r"\(y\)\1"], "\u{aa}\n", (0, "1\n")),
			("C.UTF-8", &["-c", "-e", "^[[:alpha:]]$", "-e", r"\(y\)\1"], "\u{216b}\n", (0, "1\n")),
			("C.UTF-8", &["-c", "-e", r"\w", "-e", r"q\(z\)\1"], "\u{b2}\n", (1, "0\n")),
			("C.UTF-8", &["-ci", "-e", "^[[:lower:]]$", "-e", r"\(y\)\1"], "A\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "-e", "^I$", "-e", r"\(y\)\1"], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "-e", "[A-z]", "-e", r"\(y\)\1"], "_\n", (1, "0\n")),
		] {
			let (mut host, capture) = Host::for_test_async("grep", stdin.as_bytes(), "/");
			host.set_test_var("LC_ALL", locale);
			for var in ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"] {
				if let Ok(value) = std::env::var(var) {
					host.set_test_var(var, &value);
				}
			}
			let code = run_parsed(args, &mut host).await;
			assert_eq!(
				(code, capture.stdout()),
				(expected.0, expected.1.as_bytes().to_vec()),
				"LC_ALL={locale} grep {args:?}"
			);
		}
		#[cfg(unix)]
		{
			use std::os::unix::ffi::OsStrExt as _;

			for (args, stdin, expected) in [
				(&[&b"-ic"[..], b"-e", b"\xc4\xb1", b"-e", b"\xe9x"][..], &b"I\xff\n"[..], &b"1\n"[..]),
				(&[b"-ic", b"[\xc4\xb1\xe9]"], b"I\xff\n", b"1\n"),
				(&[b"-ic", b"\xc4\xb1"], b"I\xff\n", b"1\n"),
				(&[b"-aio", b"\\<\xc4\xb1"], b"zqxjvbpygfwmucldrhno \xff I\n", b"I\n"),
			] {
				let argv: Vec<&OsStr> = std::iter::once(OsStr::new("grep"))
					.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
					.collect();
				let copied: Vec<(&str, String)> = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
					.into_iter()
					.filter_map(|var| std::env::var(var).ok().map(|value| (var, value)))
					.collect();
				let vars: Vec<(&str, &str)> = std::iter::once(("LC_ALL", "C.UTF-8"))
					.chain(copied.iter().map(|(var, value)| (*var, value.as_str())))
					.collect();
				let (code, out, _) =
					crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
				let shown: Vec<String> =
					args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				assert_eq!((code, out.as_slice()), (0, expected), "LC_ALL=C.UTF-8 grep {shown:?}");
			}
		}
	}

	/// GNU grep 3.11 reads `-P`'s `\d` as the ASCII digits alone in a UTF-8
	/// locale, whichever PCRE2 it is built with, while `\p{Nd}` still holds
	/// every decimal digit, `é` is still one character of either case, and a
	/// line that is not UTF-8 is still searched. Failure mode: `\d` matched
	/// `٣` (U+0663), as PCRE2's Unicode properties read it. Each expectation is
	/// GNU grep 3.11's in the C.UTF-8 locale, with this process's locale
	/// environment.
	#[tokio::test(flavor = "multi_thread")]
	async fn perl_mode_reads_digits_as_ascii_in_a_utf8_locale() {
		for (args, stdin, (code, out)) in [
			(&["-Pc", r"\d"][..], &b"\xd9\xa3\n"[..], (1, &b"0\n"[..])),
			(&["-Pxc", r"\D"], b"\xd9\xa3\n", (0, b"1\n")),
			(&["-Po", r"\d+"], b"x\xd9\xa33\n", (0, b"3\n")),
			(&["-Pc", r"\p{Nd}"], b"\xd9\xa3\n", (0, b"1\n")),
			(&["-Pcw", "a"], b"a\xff\n", (0, b"1\n")),
			(&["-Pic", "\u{e9}"], b"\xc3\x89\xff\n", (0, b"1\n")),
			(&["-Po", "."], b"\xc3\xa9\xff\n", (0, "\u{e9}\n".as_bytes())),
			(&["-Pc", "a.b"], b"a\xffb\n", (1, b"0\n")),
		] {
			assert_eq!(
				run_in_own_locale(args, stdin, "C.UTF-8").await,
				(code, out.to_vec()),
				"grep {args:?}"
			);
		}
	}

	/// GNU grep 3.11 refuses a `-P` pattern that PCRE2 does not compile with
	/// PCRE2's own message alone, and says a `\` or a `\c` that escapes nothing
	/// is at the pattern's end, but under `-w` gives PCRE2's message as it
	/// finds it then (`missing closing parenthesis`). A `\Q` a pattern leaves
	/// open quotes up to its end, and under `-w` the pattern is refused. In a
	/// UTF-8 locale a pattern that is not UTF-8 is refused with PCRE2's UTF-8
	/// message, for the pattern alone, or under `-w` with more after it. It
	/// takes one `-P` pattern and refuses two that differ, from `-e`, `-f` or
	/// the lines of one pattern, an empty one beside another included, while
	/// one pattern given twice, a file of one empty line, patterns that are all
	/// empty and an empty file are searched. Failure mode: the message began
	/// `PCRE2: error compiling pattern at offset N:`, `\` and `\c` alone gave
	/// `missing closing parenthesis` and `[\` `missing terminating ] for
	/// character class`, an open `\Q` was refused, a pattern that is not UTF-8
	/// gave `-P supports only UTF-8 patterns in a UTF-8 locale`, and under `-w`
	/// PCRE2's message for the pattern alone, and two patterns were searched as
	/// either. Each row runs in C, C.UTF-8, de_DE.ISO-8859-1 or en_US.UTF-8
	/// (skipped where the system does not make it) with this process's locale
	/// environment, and each expectation is GNU grep 3.11's (exit, stdout and
	/// stderr).
	#[cfg(all(unix, target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_perl_pattern_is_refused_in_gnu_greps_words() {
		use std::os::unix::ffi::OsStrExt as _;

		let dir = tempfile::tempdir().unwrap();
		for (name, body) in [
			("two", &b"a\nb\n"[..]),
			("one", b"a\n"),
			("empty", b""),
			("newline", b"\n"),
			("aempty", b"a\n\n"),
			("emptya", b"\na\n"),
			("aa", b"a\na\n"),
		] {
			std::fs::write(dir.path().join(name), body).unwrap();
		}
		let deep = [b"(".repeat(300), b")".repeat(300)].concat();
		let not_compiled: [(&[u8], &str); 19] = [
			(b"(?i^)", "unrecognized character after (? or (?-"),
			(b"(", "missing closing parenthesis"),
			(b"[", "missing terminating ] for character class"),
			(b"(?<", "subpattern name expected"),
			(b"a{2,1}", "numbers out of order in {} quantifier"),
			(b"(?P<1>)", "subpattern name must start with a non-digit"),
			(b"\\i", "unrecognized character follows \\"),
			(b"*a", "quantifier does not follow a repeatable item"),
			(b"(?<=a+)b", "length of lookbehind assertion is not limited"),
			(b"[[:foo:]]", "unknown POSIX class name"),
			(b"(?<n>a)(?<n>b)", "two named subpatterns have the same name (PCRE2_DUPNAMES not set)"),
			(b"\\k<x>", "reference to non-existent subpattern"),
			(&deep, "parentheses are too deeply nested"),
			(b"a{65536}", "number too big in {} quantifier"),
			(b"(*FOO)", "(*VERB) not recognized or malformed"),
			(b"a)", "unmatched closing parenthesis"),
			(b"[z-a]", "range out of order in character class"),
			(b"\\x{110000}", "character code point value in \\x{} or \\o{} is too large"),
			(b"\\p{Foo}", "unknown property after \\P or \\p"),
		];
		let single = "the -P option only supports a single pattern";
		let lines = b"a\nb\nc\n";
		let refused = |text: &str| format!("grep: {text}\n").into_bytes();
		let mut rows: Vec<(&str, Vec<&[u8]>, &[u8], (i32, &[u8], Vec<u8>))> = Vec::new();
		for locale in ["C", "C.UTF-8", "de_DE.ISO-8859-1"] {
			for &(pattern, text) in &not_compiled {
				rows.push((locale, vec![&b"-P"[..], pattern], b"a\n", (2, b"", refused(text))));
			}
			if locale != "C.UTF-8" {
				let text = "\\c must be followed by a printable ASCII character";
				rows.push((locale, vec![&b"-P"[..], b"\\c\xe9"], b"a\n", (2, b"", refused(text))));
			}
			rows.push((locale, vec![&b"-P"[..], b"\\"], b"a\n", (2, b"", refused("\\ at end of pattern"))));
			if locale != "de_DE.ISO-8859-1" {
				let line = b"a\nb\\\nabc\n";
				for (flag, pattern, text) in [
					(&b"-P"[..], &b"a\\\\\\"[..], "\\ at end of pattern"),
					(b"-P", b"[\\", "\\ at end of pattern"),
					(b"-P", b"\\c", "\\c at end of pattern"),
					(b"-wP", b"\\", "missing closing parenthesis"),
					(b"-wP", b"a\\\\\\", "missing closing parenthesis"),
					(b"-wP", b"[\\", "missing terminating ] for character class"),
					(b"-wP", b"\\c", "missing closing parenthesis"),
					(b"-xP", b"\\", "\\ at end of pattern"),
					(b"-cwxP", b"\\c", "\\c at end of pattern"),
				] {
					rows.push((locale, vec![flag, pattern], line, (2, b"", refused(text))));
				}
				rows.push((locale, vec![&b"-P"[..], b"\\\\"], line, (0, b"b\\\n", Vec::new())));
				rows.push((locale, vec![&b"-P"[..], b"a\\E"], line, (0, b"a\nabc\n", Vec::new())));
				rows.push((locale, vec![&b"-xP"[..], b"\\Qa\\"], line, (1, b"", Vec::new())));
				rows.push((locale, vec![&b"-cwxP"[..], b"\\Qa\\"], line, (1, b"0\n", Vec::new())));
			}
			let quoted = b"abc\na\\\nx[\n(\nA\n";
			for (pattern, plain, whole) in [
				(&b"\\Qabc"[..], (0, &b"abc\n"[..]), (0, &b"abc\n"[..])),
				(b"\\Qa\\", (0, b"a\\\n"), (0, b"a\\\n")),
				(b"a\\Q", (0, b"abc\na\\\n"), (1, b"")),
				(b"\\Q", (0, quoted), (1, b"")),
				(b"\\Q(", (0, b"(\n"), (0, b"(\n")),
				(b"x\\Q[", (0, b"x[\n"), (0, b"x[\n")),
				(b"\\Qa\\Eb\\Qc", (0, b"abc\n"), (0, b"abc\n")),
			] {
				rows.push((locale, vec![&b"-P"[..], pattern], quoted, (plain.0, plain.1, Vec::new())));
				rows.push((locale, vec![&b"-xP"[..], pattern], quoted, (whole.0, whole.1, Vec::new())));
				rows.push((locale, vec![&b"-wP"[..], pattern], quoted, (2, b"", refused("missing closing parenthesis"))));
			}
			rows.push((locale, vec![&b"-iP"[..], b"\\QA"], quoted, (0, b"abc\na\\\nA\n", Vec::new())));
			for (flag, pattern, out) in [
				(&b"-P"[..], &b"\\Qa\\E"[..], (0, &b"abc\na\\\n"[..])),
				(b"-wP", b"\\Qa\\E", (0, b"a\\\n")),
				(b"-xP", b"\\Qa\\E", (1, b"")),
				(b"-P", b"\\Qabc\\E", (0, b"abc\n")),
				(b"-wP", b"\\Qabc\\E", (0, b"abc\n")),
				(b"-xP", b"\\Qabc\\E", (0, b"abc\n")),
			] {
				rows.push((locale, vec![flag, pattern], quoted, (out.0, out.1, Vec::new())));
			}
			for args in [
				&[&b"-P"[..], b"-e", b"a", b"-e", b"b"][..],
				&[b"-cP", b"-e", b"a", b"-e", b"b"],
				&[b"-P", b"-f", b"two"],
				&[b"-P", b"-f", b"one", b"-e", b"b"],
				&[b"-P", b"a\nb"],
				&[b"-zP", b"-e", b"a", b"-e", b"b"],
				&[b"-P", b"-e", b"a", b"-e", b"("],
			] {
				rows.push((locale, args.to_vec(), lines, (2, b"", refused(single))));
			}
			rows.push((locale, vec![&b"-P"[..], b"-f", b"empty"], lines, (1, b"", Vec::new())));
			rows.push((locale, vec![&b"-P"[..], b"-f", b"newline"], lines, (0, lines, Vec::new())));
			rows.push((locale, vec![&b"-P"[..], b"-e", b"a", b"-e", b"a"], lines, (0, b"a\n", Vec::new())));
		}
		for locale in ["C", "C.UTF-8"] {
			let two = b"a\nb\n";
			for args in [
				&[&b"-cP"[..], b"a\n"][..],
				&[b"-P", b"\na"],
				&[b"-P", b"a\n\n"],
				&[b"-P", b"-f", b"aempty"],
				&[b"-P", b"-f", b"emptya"],
				&[b"-P", b"-e", b"a", b"-e", b""],
				&[b"-P", b"-e", b"", b"-e", b"a"],
			] {
				rows.push((locale, args.to_vec(), two, (2, b"", refused(single))));
			}
			for (args, out) in [
				(&[&b"-cP"[..], b"\n"][..], &b"2\n"[..]),
				(&[b"-cP", b"\n\n"], b"2\n"),
				(&[b"-P", b"a\na"], b"a\n"),
				(&[b"-P", b"-f", b"aa"], b"a\n"),
			] {
				rows.push((locale, args.to_vec(), two, (0, out, Vec::new())));
			}
		}
		let utf8_error = |text: &str| refused(&format!("UTF-8 error: {text}"));
		for locale in ["C.UTF-8", "en_US.UTF-8"] {
			for (pattern, text) in [
				(&b"\xe9"[..], "UTF-8 error: 2 bytes missing at end"),
				(b"a\xe9b", "UTF-8 error: 1 byte missing at end"),
				(b"\xc3", "UTF-8 error: 1 byte missing at end"),
				(b"\xff", "UTF-8 error: illegal byte (0xfe or 0xff)"),
				(b"\xc0\x80", "UTF-8 error: overlong 2-byte sequence"),
				(b"\xed\xa0\x80", "UTF-8 error: code points 0xd800-0xdfff are not defined"),
				(b"\xf4\x90\x80\x80", "UTF-8 error: code points greater than 0x10ffff are not defined"),
				(b"\\c\xe9", "UTF-8 error: 2 bytes missing at end"),
				(b"\x80", "UTF-8 error: isolated byte with 0x80 bit set"),
				(b"a\x80", "UTF-8 error: isolated byte with 0x80 bit set"),
				(b"\xc3a", "UTF-8 error: byte 2 top bits not 0x80"),
				(b"\\Q\xe9", "UTF-8 error: 2 bytes missing at end"),
			] {
				let line = b"a\xe9b\n\xff\n";
				rows.push((locale, vec![&b"-P"[..], pattern], line, (2, b"", refused(text))));
				rows.push((locale, vec![&b"-P"[..], b"-e", b"a", b"-e", pattern], line, (2, b"", refused(single))));
			}
			for (pattern, plain, word) in [
				(&b"\xc0"[..], "1 byte missing at end", "byte 2 top bits not 0x80"),
				(b"\xc2", "1 byte missing at end", "byte 2 top bits not 0x80"),
				(b"\xe0", "2 bytes missing at end", "byte 2 top bits not 0x80"),
				(b"\xe0\x80", "1 byte missing at end", "byte 3 top bits not 0x80"),
				(b"\xe0\xa0", "1 byte missing at end", "byte 3 top bits not 0x80"),
				(b"\xed", "2 bytes missing at end", "byte 2 top bits not 0x80"),
				(b"\xed\xa0", "1 byte missing at end", "byte 3 top bits not 0x80"),
				(b"\xf0", "3 bytes missing at end", "byte 2 top bits not 0x80"),
				(b"\xf0\x90", "2 bytes missing at end", "byte 3 top bits not 0x80"),
				(b"\xf0\x90\x80", "1 byte missing at end", "byte 4 top bits not 0x80"),
				(b"\xf4\x90", "2 bytes missing at end", "byte 3 top bits not 0x80"),
				(b"\xf5", "3 bytes missing at end", "byte 2 top bits not 0x80"),
				(b"\xf8", "4 bytes missing at end", "byte 2 top bits not 0x80"),
				(b"\xf8\x88", "3 bytes missing at end", "byte 3 top bits not 0x80"),
				(b"\xfc", "5 bytes missing at end", "byte 2 top bits not 0x80"),
				(b"\xfc\x84\x80", "3 bytes missing at end", "byte 4 top bits not 0x80"),
				(b"\xe9a", "1 byte missing at end", "byte 2 top bits not 0x80"),
				(b"a\xe9", "2 bytes missing at end", "byte 2 top bits not 0x80"),
				(b"\xe9\xe9", "1 byte missing at end", "byte 2 top bits not 0x80"),
			] {
				rows.push((locale, vec![&b"-P"[..], pattern], b"a\n", (2, b"", utf8_error(plain))));
				rows.push((locale, vec![&b"-wP"[..], pattern], b"a\n", (2, b"", utf8_error(word))));
			}
			for (pattern, word) in [
				(&b"\xe9"[..], "byte 2 top bits not 0x80"),
				(b"a\xe9b", "byte 2 top bits not 0x80"),
				(b"\xc3", "byte 2 top bits not 0x80"),
				(b"\xff", "illegal byte (0xfe or 0xff)"),
				(b"\x80", "isolated byte with 0x80 bit set"),
				(b"\\c\xe9", "byte 2 top bits not 0x80"),
			] {
				rows.push((locale, vec![&b"-wP"[..], pattern], b"a\n", (2, b"", utf8_error(word))));
			}
			for flag in [&b"-xP"[..], b"-wxP"] {
				rows.push((locale, vec![flag, b"\xe9"], b"a\n", (2, b"", utf8_error("2 bytes missing at end"))));
			}
		}
		let mut failed = Vec::new();
		let mut skipped = Vec::new();
		for (locale, args, stdin, (code, out, err)) in rows {
			if locale != "C" && !crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
				if !skipped.contains(&locale) {
					eprintln!("skipping: the {locale} locale is not installed");
					skipped.push(locale);
				}
				continue;
			}
			let copied: Vec<(&str, String)> = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
				.into_iter()
				.filter_map(|var| std::env::var(var).ok().map(|value| (var, value)))
				.collect();
			let vars: Vec<(&str, &str)> = std::iter::once(("LC_ALL", locale))
				.chain(copied.iter().map(|(var, value)| (*var, value.as_str())))
				.collect();
			let argv: Vec<&OsStr> =
				std::iter::once(OsStr::new("grep")).chain(args.iter().map(|arg| OsStr::from_bytes(arg))).collect();
			let found = crate::host::run_extra_bytes(&argv, stdin, dir.path(), &vars).await;
			if found != (code, out.to_vec(), err.clone()) {
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				failed.push(format!(
					"LC_ALL={locale} grep {shown:?}: {:?} where GNU grep 3.11 gives {:?}",
					(found.0, found.1.escape_ascii().to_string(), found.2.escape_ascii().to_string()),
					(code, out.escape_ascii().to_string(), err.escape_ascii().to_string()),
				));
			}
		}
		assert!(failed.is_empty(), "{} rows:\n{}", failed.len(), failed.join("\n"));
	}

	/// On a line that is not UTF-8, in a UTF-8 locale, GNU grep's `\<`, `\>`,
	/// `\b` and `\B` take a byte that is not UTF-8 for the character of its
	/// value: a word character where that is a letter (0xFF is `ÿ`, 0xAA `ª`),
	/// else not (0x80, 0xB2 `²`). `-w`'s edges take it for no word character,
	/// and `-o` prints the longest match at a start, within the line and not
	/// its terminator. No match starts inside a character. `-o` reads a long
	/// line's matches in one pass, and a line that is not UTF-8 is skipped
	/// where the word's bytes do not occur, or where the patterns cannot match
	/// even with every word edge holding. Failure mode: the `regex` crate took
	/// every such byte for no word character and held no `\B` beside one, and
	/// its `-w` matched nothing beside one, so `grep -w a` skipped `a\xff`; a
	/// search that read such a line a byte at a time held `\B` inside `€` and
	/// `-w ''` inside `é`, stepped through every byte of such a line for a word
	/// it does not hold, and `-ow` checked the whole line for UTF-8 again at
	/// each match, so its time grew with the square of the line's length. Each
	/// expectation is GNU grep 3.11's, with this process's locale environment.
	#[tokio::test(flavor = "multi_thread")]
	async fn word_edges_beside_a_byte_that_is_not_utf8_are_read_as_gnu_in_a_utf8_locale() {
		for (args, stdin, (code, out)) in [
			(&["-cw", "a"][..], &b"a\xff\n"[..], (0, &b"1\n"[..])),
			(&["-Ecw", "a"], b"a\xff\n", (0, b"1\n")),
			(&["-Fcw", "a"], b"a\xff\n", (0, b"1\n")),
			(&["-ow", "a"], b"a\xff a\n", (0, b"a\na\n")),
			(&["-bow", "ab"], b"x\xffab\n", (0, b"2:ab\n")),
			(&["-ow", "a.*"], b"ab\xffcd\n", (0, b"ab\n")),
			(&["-ow", "[^x]*"], b"\xffab\xff\n", (0, b"ab\n")),
			(&["-ow", r"a\|a b"], b"a b\xff\n", (0, b"a b\n")),
			(&["-aow", r"\<a\|a b\|a b c"], b"\x80a b cd\n", (0, b"a b\n")),
			(&["-c", r"b\>"], b"ab\xff\n", (1, b"0\n")),
			(&["-c", r"b\B"], b"ab\xff\n", (0, b"1\n")),
			(&["-ic", r"a\>"], b"A\xff\n", (1, b"0\n")),
			(&["-c", r"a\>"], b"a\xaa b\n", (1, b"0\n")),
			(&["-c", r"a\>"], b"a\xb2 b\n", (0, b"1\n")),
			(&["-c", r" \B"], b" \x80\n", (0, b"1\n")),
			(&["-c", r"\B$"], b"a\x80\n", (0, b"1\n")),
			(&["-ao", r"\<[a-z]\>"], b"a\x80b c\n", (0, b"a\nb\nc\n")),
			(&["-cw", r"a\>"], b"a\xff b\n", (1, b"0\n")),
			(&["-c", r"\B"], b"a\xe2\x82\xac\xff\n", (1, b"0\n")),
			(&["-c", r"\>"], b"\xe2\x82\xac\x80\n", (1, b"0\n")),
			(&["-cw", ""], b"a\xc3\xa9\xffb\n", (1, b"0\n")),
			(&["-cw", "a*"], b"a\xc3\xa9\xffb\n", (1, b"0\n")),
			(&["-ciE", r"(the )?\bcat"], b"the  cat\xff\n", (0, b"1\n")),
			(&["-cE", r"(\<x )*\<end"], b"x , end\xff\n", (0, b"1\n")),
		] {
			let line = stdin.escape_ascii().to_string();
			let found = run_in_own_locale(args, stdin, "C.UTF-8").await;
			assert_eq!(found, (code, out.to_vec()), "grep {args:?} on {line}");
		}
		// 524,288 matches on one line of 2 MiB: well within the bound in one
		// pass, far past it when the line is read again for each match. With
		// two patterns `-o` also takes the longest match at each start.
		let line = [b"foo ".repeat(1 << 19), b"\n".to_vec()].concat();
		for args in [&["-ow", "foo"][..], &["-ow", "-e", "foo", "-e", "fo"]] {
			let started = std::time::Instant::now();
			let (code, out) = run_in_own_locale(args, &line, "C.UTF-8").await;
			let elapsed = started.elapsed();
			assert_eq!((code, out == b"foo\n".repeat(1 << 19)), (0, true), "grep {args:?}");
			assert!(
				elapsed < std::time::Duration::from_secs(5),
				"grep {args:?} on a line of 2 MiB took {elapsed:?}"
			);
		}
		// 131,072 lines (7.25 MiB) that are not UTF-8 and lack the word: within
		// the bound when skipped to where the word's bytes occur, or rejected
		// with the word edges taken to hold, far past it when stepped through
		// a byte at a time.
		let lines =
			b"abcd\xffefgh ijklmn opq rstuv wxyz abcdefg hijklmn opqrstuvw\n".repeat(1 << 17);
		for pattern in ["zzzzzzzzq", "[a-z]*Error"] {
			let started = std::time::Instant::now();
			let found = run_in_own_locale(&["-cw", pattern], &lines, "C.UTF-8").await;
			let elapsed = started.elapsed();
			assert_eq!(found, (1, b"0\n".to_vec()), "grep -cw {pattern}");
			assert!(
				elapsed < std::time::Duration::from_secs(1),
				"grep -cw {pattern} on 7.25 MiB took {elapsed:?}"
			);
		}
	}

	/// A pattern byte that is not UTF-8 (`$'\351'`) is that byte. In the C
	/// locale every byte of a pattern is a character; in a UTF-8 locale such a
	/// byte matches the same byte of a line, even one inside a character, no
	/// character in a bracket expression, and the character of its value as a
	/// range's end (without case, the characters whose upper case is in the
	/// range); PCRE2 refuses it there. Beside a word assertion such a byte is
	/// the character of its value (0xFF `ÿ`, a letter), and beside `-w`'s
	/// edges no word character. Failure mode: `-e` refused the byte, and
	/// elsewhere it was read as U+FFFD, which matched no line. Each row runs
	/// with this process's locale environment. Each expectation is GNU grep
	/// 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_pattern_byte_that_is_not_utf8_matches_as_gnu_in_a_utf8_locale() {
		use std::os::unix::ffi::OsStrExt as _;

		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("pf"), b"\xe9\n").unwrap();
		let not_utf8: &[u8] = b"caf\xe9\nab\xffc\nok\nx\xc3(y\n\xff\xfe\n";
		let utf8 = "caf\u{e9}\nabc\nna\u{ef}ve\n".as_bytes();
		for (locale, args, stdin, expected) in [
			("C", &[&b"-e"[..], b"\xe9"][..], not_utf8, (0, &b"caf\xe9\n"[..])),
			("C", &[b"-f", b"pf"], not_utf8, (0, b"caf\xe9\n")),
			("C", &[b"-o", b"[\xc3]"], utf8, (0, b"\xc3\n\xc3\n")),
			("C", &[b"-P", b".\xff"], not_utf8, (0, b"ab\xffc\n")),
			("C", &[b"-P", b"\\c\xe9"], not_utf8, (2, b"")),
			("C.UTF-8", &[b"-a", b"-e", b"\xe9"], not_utf8, (0, b"caf\xe9\n")),
			("C.UTF-8", &[b"-c", b"\xc3"], utf8, (0, b"2\n")),
			("C.UTF-8", &[b"-o", b"[\xe9-\xff]"], utf8, (0, "\u{e9}\n\u{ef}\n".as_bytes())),
			("C.UTF-8", &[b"-P", b"\xe9"], utf8, (2, b"")),
			("C.UTF-8", &[b"-o", b"[\xc0-\xff]"], b"\xff\xc3\xa9\n", (0, "\u{e9}\n".as_bytes())),
			(
				"C.UTF-8",
				&[b"-o", b"-e", b"[\xc0-\xff]", b"-e", br"\(k\)\1"],
				b"\xff\xc3\xa9\n",
				(0, "\u{e9}\n".as_bytes()),
			),
			("C.UTF-8", &[b"-ic", b"[^\xe0-\xe1]"], "\u{e1}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[_-\xe9]"], b"z\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cx", b"a\\B\xff"], b"a\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cx", b"a\\>\xff"], b"a\xff\n", (1, b"0\n")),
			("C.UTF-8", &[b"-aox", b"a\\B\xff"], b"a\xff\n", (0, b"a\xff\n")),
			("C.UTF-8", &[b"-aow", b"a\\|a\xff"], b"a\xff b\n", (0, b"a\xff\n")),
			("C.UTF-8", &[b"-o", b"[^\xc0-\xff]"], b"\xc3\xa9\xffx\n", (0, b"x\n")),
			(
				"C.UTF-8",
				&[b"-c", b"-e", b"^[[:alpha:]]", b"-e", b"\xe9x"],
				b"\xc3\xa9\xff\n",
				(0, b"1\n"),
			),
		] {
			let argv: Vec<&OsStr> = std::iter::once(OsStr::new("grep"))
				.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
				.collect();
			let copied: Vec<(&str, String)> = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
				.into_iter()
				.filter_map(|var| std::env::var(var).ok().map(|value| (var, value)))
				.collect();
			let vars: Vec<(&str, &str)> = std::iter::once(("LC_ALL", locale))
				.chain(copied.iter().map(|(var, value)| (*var, value.as_str())))
				.collect();
			let (code, out, err) = crate::host::run_extra_bytes(&argv, stdin, dir.path(), &vars).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!(
				(code, out.as_slice()),
				expected,
				"LC_ALL={locale} grep {shown:?}: {}",
				String::from_utf8_lossy(&err)
			);
		}
	}

	/// A multibyte locale that is not UTF-8 is no byte locale: a pattern is
	/// read as text, and a character whose bytes are UTF-8 matches itself.
	/// `LC_ALL=<locale> grep <args>` on `stdin` matches the line, as GNU grep
	/// 3.11 does. Failure mode: each byte of the pattern was read as a
	/// character of its value, and no line matched. The locale sits in a temp
	/// dir that the shell exports as `LOCPATH` and this process lacks, where
	/// libc here cannot be asked and the pattern is still text. It is skipped
	/// where the system does not make the locale.
	#[cfg(all(unix, target_os = "linux", target_env = "gnu"))]
	async fn a_multibyte_pattern_matches_its_line(
		locale: &str,
		source: &str,
		charmap: &str,
		args: &[&[u8]],
		stdin: &[u8],
	) {
		use std::os::unix::ffi::OsStrExt as _;

		let locales = tempfile::tempdir().unwrap();
		let made = std::process::Command::new("localedef")
			.args(["-c", "-i", source, "-f", charmap])
			.arg(locales.path().join(locale))
			.output();
		if made.is_err() || !locales.path().join(locale).join("LC_CTYPE").exists() {
			eprintln!("skipping: localedef cannot make the {locale} locale");
			return;
		}
		let argv: Vec<&OsStr> = std::iter::once(OsStr::new("grep"))
			.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
			.collect();
		let vars = [("LC_ALL", locale), ("LOCPATH", locales.path().to_str().unwrap())];
		let cwd = std::env::temp_dir();
		let (code, out, err) = crate::host::run_extra_bytes(&argv, stdin, &cwd, &vars).await;
		let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
		assert_eq!(
			(code, out.as_slice()),
			(0, stdin),
			"LC_ALL={locale} grep {shown:?}: {}",
			String::from_utf8_lossy(&err)
		);
	}

	/// In zh_TW.BIG5 `\xc7\xb3` is one character, and UTF-8 for U+01F3: `-iwE`
	/// finds it as a word, as GNU grep 3.11 does.
	#[cfg(all(unix, target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_big5_character_in_a_pattern_matches_its_line() {
		a_multibyte_pattern_matches_its_line(
			"zh_TW.BIG5",
			"zh_TW",
			"BIG5",
			&[b"-iwE", b"\xc7\xb3"],
			b"\xc7\xb3\n",
		)
		.await;
	}

	/// In zh_CN.GB18030 `\xd2\xbb` is one character, and UTF-8 for U+04BB:
	/// `-w` finds it as a word, as GNU grep 3.11 does.
	#[cfg(all(unix, target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_gb18030_character_in_a_pattern_matches_its_line() {
		a_multibyte_pattern_matches_its_line(
			"zh_CN.GB18030",
			"zh_CN",
			"GB18030",
			&[b"-w", b"\xd2\xbb"],
			b"\xd2\xbb\n",
		)
		.await;
	}

	/// Runs `grep` with `args`, which need not be UTF-8, on `stdin` in the
	/// shell locale `locale` (`LC_ALL`), with this process's locale
	/// environment (`LOCPATH`, `PATH_LOCALE`, `LOCALE_ARCHIVE`, `GCONV_PATH`)
	/// in the shell too, returning its exit status and the bytes of its stdout
	/// and its stderr.
	#[cfg(unix)]
	async fn run_bytes(args: &[&[u8]], stdin: &[u8], locale: &str) -> (i32, Vec<u8>, String) {
		use std::os::unix::ffi::OsStrExt as _;

		let argv: Vec<&OsStr> = std::iter::once(OsStr::new("grep"))
			.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
			.collect();
		let copied: Vec<(&str, String)> = ["LOCPATH", "PATH_LOCALE", "LOCALE_ARCHIVE", "GCONV_PATH"]
			.into_iter()
			.filter_map(|var| std::env::var(var).ok().map(|value| (var, value)))
			.collect();
		let vars: Vec<(&str, &str)> = std::iter::once(("LC_ALL", locale))
			.chain(copied.iter().map(|(var, value)| (*var, value.as_str())))
			.collect();
		let (code, out, err) =
			crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
		(code, out, String::from_utf8_lossy(&err).into_owned())
	}

	/// A back-reference runs as GNU grep 3.11 runs it, in a BRE (`\(a\)\1`)
	/// and in an ERE (`(a)\1`): in one branch of an alternation, beside other
	/// patterns (each numbers its own groups), and under `-o` (the longest
	/// match of any pattern at a start), `-w`, `-x`, `-v` and `-i` (where the
	/// group's text matches in either case). It reads a line as the locale
	/// does. In the C locale each byte is a character. In a UTF-8 locale, GNU's
	/// word edges hold beside a byte that is not UTF-8, and a pattern byte
	/// matches the same byte of a line. A back-reference to no group exits 2.
	/// A line that no superset of the patterns matches, where each
	/// back-reference is any text, has no match, though its search would go
	/// past the step bound: GNU counts it `0`. Failure mode: a BRE with a
	/// back-reference was searched as its own text, so `\(a\)\1` matched
	/// `x\(a\)\1y` and no `aa`, and an ERE with one was refused, exit 2; and
	/// a line that no match could fit went past the step bound and was
	/// refused, exit 2; and an ERE's `[\1]` was read as a class of the group's
	/// text. Each expectation is GNU grep 3.11's, but that an ERE whose bracket
	/// expression the `regex` crate reads as a nested set is refused, exit 2,
	/// as before back-references ran.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_runs_or_is_refused_never_searched_as_text() {
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &[&b"-c"[..], br"\(a\)\1"][..], &b"aa\n"[..], (0, &b"1\n"[..])),
			// The superset (any text for `\1`) matches; the pattern does not.
			("C.UTF-8", &[b"-c", br"\(a\)\1b"], b"axb\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"(ab)\1"], b"abxab\n", (1, b"0\n")),
			("C.UTF-8", &[b"-o", br"\(a\)\1b"], b"axb aab\n", (0, b"aab\n")),
			("C.UTF-8", &[b"-cE", br"(a)\1"], b"aa\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"\(a\)\1"], b"x\\(a\\)\\1y\nnope\n", (1, b"0\n")),
			("C.UTF-8", &[b"-c", br"\(a\)\1"], b"x(a)\\1y\nnope\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"(a)\1"], b"a\n", (1, b"0\n")),
			("C.UTF-8", &[b"-c", br"\1"], b"a\n", (2, b"")),
			("C.UTF-8", &[b"-c", br"\(a\)\2"], b"a\n", (2, b"")),
			("C.UTF-8", &[br"\(a\)\(b\)\2\1"], b"abba\nabab\n", (0, b"abba\n")),
			("C.UTF-8", &[b"-e", br"\(a\)", b"-e", br"\(b\)\1"], b"bb\nab\n", (0, b"bb\nab\n")),
			("C.UTF-8", &[b"-c", br"\(a\)*b\1"], b"b\nab\n", (1, b"0\n")),
			("C.UTF-8", &[b"-o", br"\(a\(b\)\)\2"], b"abb\n", (0, b"abb\n")),
			("C.UTF-8", &[b"-x", br"\(ab\)\1\{2\}"], b"ababab\nabab\n", (0, b"ababab\n")),
			("C.UTF-8", &[b"-w", br"\(a\)\1"], b"aa\naab\nb aa\n", (0, b"aa\nb aa\n")),
			("C.UTF-8", &[b"-v", br"\(a\)\1"], b"aa\nab\n", (0, b"ab\n")),
			("C.UTF-8", &[b"-c", br"^\(.*\)\1$"], b"xyzxyz\nxyzxy\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cF", br"\(a\)\1"], b"aa\n", (1, b"0\n")),
			// `-o` prints the longest match of any pattern at each start.
			("C.UTF-8", &[b"-o", br"\(.\)\1"], b"xaaybbz\n", (0, b"aa\nbb\n")),
			("C.UTF-8", &[b"-o", br"\(b\)\|\(b\)\(c\)\2"], b"bcc\n", (0, b"b\n")),
			("C.UTF-8", &[b"-o", br"\(a\)\1\|a\|b"], b"aa b\n", (0, b"aa\nb\n")),
			("C.UTF-8", &[b"-o", br"a\|ab\|\(x\)\1"], b"ab ab\n", (0, b"ab\nab\n")),
			("C.UTF-8", &[b"-o", br"\(a\)\|\(x\)\2"], b"xx\n", (0, b"xx\n")),
			("C.UTF-8", &[b"-oE", br"(a|ab)(c|bcd)?\1"], b"abcabc abab\n", (0, b"abcab\nabab\n")),
			("C.UTF-8", &[b"-oE", br"(a*)\1"], b"aaa\n", (0, b"aa\n")),
			("C.UTF-8", &[b"-oE", br"(a*)*\1b"], b"aaaaab\n", (0, b"aaaaab\n")),
			// Without case the group's text matches in either case, by the
			// locale's rules.
			("C.UTF-8", &[b"-ic", br"\(a\)\1"], b"aA\n", (0, b"1\n")),
			("C", &[b"-ic", br"\(a\)\1"], b"aA\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"\\(\xc3\xa9\\)\\1"], b"\xc3\xa9\xc3\x89\n", (0, b"1\n")),
			("C", &[b"-ic", b"\\(\xc3\xa9\\)\\1"], b"\xc3\xa9\xc3\x89\n", (1, b"0\n")),
			("C.UTF-8", &[b"-ic", br"\(x\)\1\|[a-Z]"], b"b\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", br"K\(a\)\1*"], b"ka\n", (0, b"1\n")),
			(
				"C.UTF-8",
				&[b"-io", br"\(\w\)\1\|\<."],
				b"a\xff z_0123456789 \xe2\x84\xaa\n",
				(0, "a\nz\n\u{212a}\n".as_bytes()),
			),
			// The bytes of a line, as the locale reads them.
			("C", &[b"-c", br"\(.\)\1"], b"\xe9\xe9\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"\(.\)\1"], b"\xe9\xe9\n", (1, b"0\n")),
			("C.UTF-8", &[b"-c", br"\(.\)\1"], "\u{e9}\u{e9}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"^\w\|\(x\)\1"], b"\xc3\xa9\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-acw", br"\<a\|a b\|\(x\)\1"], b"\x80a b cd\n", (0, b"1\n")),
			("C.UTF-8", &[b"-aow", br"\<a\|a b\|\(x\)\1"], b"\x80a b cd\n", (0, b"a b\n")),
			("C.UTF-8", &[b"-aow", br"\<a\|a b\|a b c\(\)\1"], b"\x80a b cd\n", (0, b"a b\n")),
			("C.UTF-8", &[b"-ow", br"\<a\|a b\|\(x\)\1"], b"a b cd\n", (0, b"a b\n")),
			("C.UTF-8", &[b"-cw", br"b\>\|\(x\)\1"], b"\xffb c\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cw", br"\(a\)\1*"], b"a\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"\(x\)\1\|\B$"], b"\x80\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"\(x\)\1\|\B"], b"a\x80\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"\B$\|\(x\)\1"], b"a\x80\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"b\>\|\(x\)\1"], b"ab\x80\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"b\B\|\(x\)\1"], b"ab\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"b\>|(x)\1"], b"ab\xff\n", (1, b"0\n")),
			// A pattern byte that is not UTF-8 matches the same byte of a line,
			// one inside a character too.
			("C.UTF-8", &[b"-ac", b"\\(a\\)\x80\\1"], b"a\x80a\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ac", b"\\(a\x80\\)\\1"], b"a\x80a\x80\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", b"-e", b"\xc3", b"-e", br"\(x\)\1"], b"caf\xc3\xa9\n", (0, b"1\n")),
			(
				"C.UTF-8",
				&[b"-o", b"-e", b"[\xc0-\xff]", b"-e", br"\(k\)\1"],
				b"\xff\xc3\xa9\n",
				(0, "\u{e9}\n".as_bytes()),
			),
		] {
			let (code, out, err) = run_bytes(args, stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let line = stdin.escape_ascii().to_string();
			assert_eq!(
				(code, out.as_slice()),
				expected,
				"LC_ALL={locale} grep {shown:?} on {line}: {err}"
			);
		}

		// No match fits this line, and a search of it goes past the step bound:
		// GNU counts `0`.
		let line = format!("x{}c\n", "a".repeat(40));
		let (code, out, err) = run_bytes(&[b"-cE", br"(a*)*\1b"], line.as_bytes(), "C.UTF-8").await;
		assert_eq!((code, out.as_slice()), (1, &b"0\n"[..]), "{err}");
		let (code, out, err) = run_bytes(&[b"-c", br"\(a*\)*\1b"], line.as_bytes(), "C.UTF-8").await;
		assert_eq!((code, out.as_slice()), (1, &b"0\n"[..]), "{err}");
		for args in [
			&[&b"-c"[..], br"\(a*\)*\1d"][..],
			&[b"-c", br"\(a\|aa\)*\1b"],
			&[b"-cE", br"(a*)+\1\1b"],
			&[b"-c", b"-e", b"zz", b"-e", br"\(a*\)*\1b"],
		] {
			let (code, out, err) = run_bytes(args, line.as_bytes(), "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!((code, out.as_slice()), (1, &b"0\n"[..]), "grep {shown:?}: {err}");
		}

		// An ERE's bracket holds no back-reference: `[\1]` holds `\` and `1`.
		let (code, out, err) = run_bytes(&[b"-cE", br"[\1]"], b"a\n", "C.UTF-8").await;
		assert_eq!((code, out.as_slice()), (1, &b"0\n"[..]), "{err}");

		// So too beside a letter class, which in a UTF-8 locale is written as
		// glibc's and holds a bracket of the `regex` crate's own, and under `-i`
		// beside `[:upper:]` and `[:lower:]`, which are written as `[:alpha:]`.
		let mut rows: Vec<(&[&[u8]], &str)> = vec![
			(&[b"-cE", br"([[:alpha:]\1])\1"], "C.UTF-8"),
			(&[b"-ciE", br"([[:upper:]\1])\1"], "C.UTF-8"),
			(&[b"-ciE", br"([[:lower:]\1])\1"], "C.UTF-8"),
		];
		if crate::locale::locale_loadable("en_US.UTF-8", libc::LC_CTYPE_MASK) {
			rows.push((&[b"-cE", br"([[:alpha:]\1])\1"], "en_US.UTF-8"));
		} else {
			eprintln!("skipping en_US.UTF-8: the locale is not installed");
		}
		let mut wrong = Vec::new();
		for (args, locale) in rows {
			let (code, out, err) = run_bytes(args, b"((\n", locale).await;
			if (code, out.as_slice()) != (1, &b"0\n"[..]) {
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				wrong.push(format!("LC_ALL={locale} grep {shown:?} on ((: {code}, {:?}, {err}", out.escape_ascii().to_string()));
			}
		}
		assert!(wrong.is_empty(), "{}", wrong.join("\n"));

		// A bracket expression whose end the `regex` crate reads otherwise, a
		// collating symbol or an equivalence class it opens as a nested set,
		// sends its pattern the way it went before: a BRE is searched as its own
		// text, an ERE refused. Any other `[` in one but one right after a byte
		// outside ASCII, and an ERE's `[\]`, are read as GNU grep reads them.
		let rows: Vec<(&[&[u8]], &[u8], (i32, &[u8]))> = vec![
			(&[b"-c", br"\(a\)[[b]\1]"], b"ab\n", (1, b"0\n")),
			(&[b"-c", br"\([[.a.]]\)\1"], b"..\n", (1, b"0\n")),
			(&[b"-c", br"\([[=a=]]\)\1"], b"==\n", (1, b"0\n")),
			(&[b"-cE", br"(a)[[b]\1]"], b"ab\n", (1, b"0\n")),
			(&[b"-cE", br"([[.a.]])\1"], b"..\n", (2, b"")),
			(&[b"-cE", br"(a)[\]\1]"], b"ab\n", (1, b"0\n")),
			(&[b"-c", br"\(a\)[[:alpha:]]\1"], b"aba\n", (0, b"1\n")),
		];
		for (args, line, want) in rows {
			let (code, out, err) = run_bytes(args, line, "C.UTF-8").await;
			assert_eq!((code, out.as_slice()), want, "grep {args:?}: {err}");
		}
	}

	/// A back-reference names only a group closed before it in its own
	/// alternative, as GNU grep 3.11 reads a BRE and an ERE: `\(a\)\|\(b\)\1`
	/// and `(a)|(b)\1`, where group 1 is in the other alternative, and
	/// `\(a\1\)` and `(a\1)`, inside the group they name, are refused, exit 2,
	/// under any option, while a group closed in an alternative of a group
	/// that has closed counts. Each pattern numbers its own groups. Failure
	/// mode: the back-reference was run, so `\(a\)\|\(b\)\1` counted 0 on
	/// `bb`, exit 1, and so did `(a)|(b)\1`, which the release refused, exit
	/// 2. Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_to_a_group_not_closed_in_its_alternative_is_refused() {
		let refused = (2, &b""[..], "grep: Invalid back reference\n");
		let rows: [(&str, &[&[u8]], &[u8], (i32, &[u8], &str)); 24] = [
			("C", &[b"-c", br"\(a\)\|\(b\)\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-c", br"\(a\)\|\(b\)\1"], b"bb\n", refused),
			("C", &[b"-c", br"\(a\1\)"], b"aa\n", refused),
			("C.UTF-8", &[b"-c", br"\(a\1\)"], b"aa\n", refused),
			("C.UTF-8", &[b"-c", br"\(a\)\|b\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-c", br"\(\(a\)\|\(b\)\2\)"], b"bb\n", refused),
			("C.UTF-8", &[b"-cw", br"\(a\)\|\(b\)\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-cx", br"\(a\)\|\(b\)\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-ci", br"\(a\)\|\(b\)\1"], b"BB\n", refused),
			("C.UTF-8", &[b"-o", br"\(a\)\|\(b\)\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-c", br"\(\(a\)\|b\)\2"], b"ab\n", (1, b"0\n", "")),
			("C.UTF-8", &[b"-c", br"\(\(a\)\|b\)\1"], b"aa\n", (0, b"1\n", "")),
			("C.UTF-8", &[b"-c", br"\(a\)\|\(b\)\2"], b"bb\n", (0, b"1\n", "")),
			("C.UTF-8", &[b"-c", b"-e", br"\(a\)", b"-e", br"\(b\)\1"], b"bb\n", (0, b"1\n", "")),
			("C", &[b"-cE", br"(a)|(b)\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-cE", br"(a)|(b)\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-cE", br"(a\1)"], b"aa\n", refused),
			("C.UTF-8", &[b"-cE", br"(a)|b\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-cE", br"((a)|(b)\2)"], b"bb\n", refused),
			("C.UTF-8", &[b"-oE", br"(a)|(b)\1"], b"bb\n", refused),
			("C.UTF-8", &[b"-cE", br"((a)|b)\2"], b"ab\n", (1, b"0\n", "")),
			("C.UTF-8", &[b"-cE", br"((a)|b)\1"], b"aa\n", (0, b"1\n", "")),
			("C.UTF-8", &[b"-cE", br"(a)|(b)\2"], b"bb\n", (0, b"1\n", "")),
			("C.UTF-8", &[b"-cE", br"(a)*\1"], b"aa\n", (0, b"1\n", "")),
		];
		for (locale, args, stdin, expected) in rows {
			let (code, out, err) = run_bytes(args, stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!(
				(code, out.as_slice(), err.as_str()),
				expected,
				"LC_ALL={locale} grep {shown:?} on {}",
				stdin.escape_ascii()
			);
		}
	}

	/// A group that `{0}` or `{0,0}` repeats keeps its number, also a
	/// back-reference and a group that holds one, as GNU grep 3.11 reads a
	/// BRE and an ERE in C and in C.UTF-8: `\3` of `(a)\1{0}(b)(c)\3` names
	/// `(c)`, so it matches `abcc` and not `abcb`. The same patterns with
	/// `{1}` or `*` are controls, and a bracket expression's `[`, `]`, `(`,
	/// `)` and class name number no group. Failure mode: the automaton holds
	/// a group that `{0}` repeats as one with no name, which was counted as
	/// one of the pattern's own, so a later back-reference named the group
	/// before its own: `(a)\1{0}(b)(c)\3` matched `abcb` and not `abcc`.
	/// Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn zero_repeats_do_not_shift_back_reference_targets() {
		// The BRE, the same ERE, a line, and whether GNU selects it.
		let rows = [
			(r"\(a\)\1\{0\}\(b\)\2", r"(a)\1{0}(b)\2", "abb\n", true),
			(r"\(a\)\1\{0\}\(b\)\(c\)\3", r"(a)\1{0}(b)(c)\3", "abcc\n", true),
			(r"\(a\)\1\{0\}\(b\)\(c\)\3", r"(a)\1{0}(b)(c)\3", "abcb\n", false),
			(r"\(a\)\1\{0,0\}\(b\)\2", r"(a)\1{0,0}(b)\2", "abb\n", true),
			(r"\(a\)\1\{0,0\}\(b\)\(c\)\3", r"(a)\1{0,0}(b)(c)\3", "abcc\n", true),
			(r"\(a\)\1\{0,0\}\(b\)\(c\)\3", r"(a)\1{0,0}(b)(c)\3", "abcb\n", false),
			(r"\(a\)\(b\1\)\{0\}\(c\)\3", r"(a)(b\1){0}(c)\3", "acc\n", true),
			(r"\(a\)\(b\1\)\{0\}\(c\)\(d\)\4", r"(a)(b\1){0}(c)(d)\4", "acdd\n", true),
			(r"\(a\)\(b\1\)\{0\}\(c\)\(d\)\4", r"(a)(b\1){0}(c)(d)\4", "acdc\n", false),
			(r"\(a\)\(b\1\)\{0,0\}\(c\)\3", r"(a)(b\1){0,0}(c)\3", "acc\n", true),
			(r"\(a\)\(b\1\)\{0,0\}\(c\)\(d\)\4", r"(a)(b\1){0,0}(c)(d)\4", "acdd\n", true),
			(r"\(a\)\(b\1\)\{0,0\}\(c\)\(d\)\4", r"(a)(b\1){0,0}(c)(d)\4", "acdc\n", false),
			(r"\(a\)\1\{1\}\(b\)\(c\)\3", r"(a)\1{1}(b)(c)\3", "aabcc\n", true),
			(r"\(a\)\1\{1\}\(b\)\(c\)\3", r"(a)\1{1}(b)(c)\3", "aabcb\n", false),
			(r"\(a\)\1*\(b\)\(c\)\3", r"(a)\1*(b)(c)\3", "abcc\n", true),
			(r"\(a\)\1*\(b\)\(c\)\3", r"(a)\1*(b)(c)\3", "abcb\n", false),
			(r"\(a\)\(b\1\)\{1\}\(c\)\(d\)\4", r"(a)(b\1){1}(c)(d)\4", "abacdd\n", true),
			(r"\(a\)\(b\1\)\{1\}\(c\)\(d\)\4", r"(a)(b\1){1}(c)(d)\4", "abacdc\n", false),
			(r"\(a\)\(b\1\)*\(c\)\(d\)\4", r"(a)(b\1)*(c)(d)\4", "acdd\n", true),
			(r"\(a\)\(b\1\)*\(c\)\(d\)\4", r"(a)(b\1)*(c)(d)\4", "acdc\n", false),
			// Bracket expressions before the groups.
			(r"[[]\(a\)\1\(b\)\2", r"[[](a)\1(b)\2", "[aabb\n", true),
			(r"[[]\(a\)\1\{0\}\(b\)\2", r"[[](a)\1{0}(b)\2", "[abb\n", true),
			(r"[]()]\(a\)\1", r"[]()](a)\1", "]aa\n", true),
			(r"[()]\(a\)\1", r"[()](a)\1", "(aa\n", true),
			(r"[[:alpha:]]\(a\)\1", r"[[:alpha:]](a)\1", "baa\n", true),
			(r"\[\(a\)\1\(b\)\2", r"\[(a)\1(b)\2", "[aabb\n", true),
		];
		let mut wrong = Vec::new();
		for locale in ["C", "C.UTF-8"] {
			for (bre, ere, line, selected) in rows {
				for (option, pattern) in [("-c", bre), ("-Ec", ere)] {
					let args = [option.as_bytes(), pattern.as_bytes()];
					let (code, out, err) = run_bytes(&args, line.as_bytes(), locale).await;
					let (want_code, want_out) = if selected { (0, &b"1\n"[..]) } else { (1, &b"0\n"[..]) };
					if (code, out.as_slice(), err.as_str()) != (want_code, want_out, "") {
						wrong.push(format!(
							"LC_ALL={locale} grep {option} {pattern:?} on {line:?}: {code}, {:?}, {err:?}",
							out.escape_ascii().to_string()
						));
					}
				}
			}
		}
		assert!(wrong.is_empty(), "{} wrong answers:\n{}", wrong.len(), wrong.join("\n"));
	}

	/// In a pattern list where some patterns hold a back-reference and some
	/// do not, `-o` prints at each place the match that starts first, of
	/// either kind, and the longer one where both start at the same place,
	/// also under `-w` and `-i`. A line that either kind matches is selected,
	/// also far into a long input and under `-x` and `-z`, and `-v` selects
	/// only a line that neither matches. Failure mode: the patterns with a
	/// back-reference were searched as their own text, so a line that only
	/// they matched was missed, and `-o` printed the other kind's match where
	/// theirs started first or ran longer. Each expectation is GNU grep
	/// 3.11's.
	#[tokio::test(flavor = "multi_thread")]
	async fn patterns_with_and_without_back_references_match_as_gnu_in_one_list() {
		for (args, stdin, expected) in [
			// Both start at the same place: the longer one.
			(&["-o", "-e", "aab", "-e", r"\(.\)\1"][..], &b"aab cc\n"[..], (0, &b"aab\ncc\n"[..])),
			(&["-o", "-e", "x", "-e", r"\(x\)\1y"], b"xxy x\n", (0, b"xxy\nx\n")),
			// The one that starts first, of either kind.
			(&["-o", "-e", "ab", "-e", r"\(c\)\1"], b"ab cc\n", (0, b"ab\ncc\n")),
			(&["-o", "-e", "ab", "-e", r"\(c\)\1"], b"cc ab\n", (0, b"cc\nab\n")),
			// A match that overlaps the one printed before it is not printed.
			(&["-o", "-e", "cd", "-e", r"\(b\)\1c"], b"bbcd\n", (0, b"bbc\n")),
			// A line that one kind alone matches.
			(&["-e", "ab", "-e", r"\(x\)\1"], b"ab\nxx\nzz\n", (0, b"ab\nxx\n")),
			// Under `-w`, `-x`, `-i`, `-v` and `-z`.
			(&["-ow", "-e", "xx", "-e", r"\(x\)\1y"], b"xxy xx\n", (0, b"xxy\nxx\n")),
			(&["-x", "-e", "xx", "-e", r"\(x\)\1y"], b"xxy\nxx\nxxyy\n", (0, b"xxy\nxx\n")),
			(&["-oi", "-e", "X", "-e", r"\(x\)\1Y"], b"xXy x\n", (0, b"xXy\nx\n")),
			(&["-v", "-e", "ab", "-e", r"\(x\)\1"], b"ab\nxx\nzz\n", (0, b"zz\n")),
			(&["-z", "-e", "ab", "-e", r"\(x\)\1"], b"ab\0xx\0zz\0", (0, b"ab\0xx\0")),
		] {
			let (code, out) = run_in_own_locale(args, stdin, "C.UTF-8").await;
			let line = stdin.escape_ascii();
			assert_eq!((code, out.as_slice()), expected, "grep {args:?} on {line}");
		}

		// Far into a long input, also beside a pattern that matches an empty
		// line.
		for (input, plain, expected) in [
			(format!("{}xx\nab\n", "zz\n".repeat(2000)), "ab", &b"2001:xx\n2002:ab\n"[..]),
			(format!("{}\nxx\n", "abc\n".repeat(100)), "^$", b"101:\n102:xx\n"),
		] {
			let args = ["-n", "-e", plain, "-e", r"\(x\)\1"];
			let (code, out) = run_in_own_locale(&args, input.as_bytes(), "C.UTF-8").await;
			assert_eq!((code, out.as_slice()), (0, expected), "grep {args:?}");
		}
	}

	/// In a UTF-8 locale `-i` matches a character and the counterparts GNU
	/// grep 3.11 gives it: its upper case, that one's lower case, and the
	/// lower-case letters whose upper case it is (`ſ` for `s`, `ς` for `σ`).
	/// It does not add Unicode's case folding: `k` and the Kelvin sign, `å` and
	/// the Ångström sign, `ω` and the Ohm sign, and `ß` and `ẞ` stay apart.
	/// This holds in bracket expressions and ranges too, with `-F`, `-w` and
	/// `-x`, and beside a byte that is not UTF-8. A class such as
	/// `[[:lower:]]` holds every case of its letters. Failure mode: `-i` was
	/// Unicode's simple case folding, so `grep -ic k` counted a line holding
	/// the Kelvin sign. Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn case_counterparts_in_a_utf8_locale_are_gnus() {
		let kelvin = "\u{212a}".as_bytes();
		for (locale, args, stdin, expected) in [
			// The Kelvin sign, the Ångström sign, the Ohm sign and `ẞ` are the
			// counterparts of no other letter, and have none.
			("C.UTF-8", &[&b"-ic"[..], b"k"][..], "\u{212a}\n".as_bytes(), (1, &b"0\n"[..])),
			("C.UTF-8", &[b"-ic", b"k"], b"\xe2\x84\xaa\xff\n", (1, b"0\n")),
			("C.UTF-8", &[b"-ic", b"K"], "\u{212a}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-iFc", b"k"], "\u{212a}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", kelvin], b"K\nk\n", (1, b"0\n")),
			("C.UTF-8", &[b"-ic", kelvin], b"k\xff\n", (1, b"0\n")),
			("C.UTF-8", &[b"-ic", b"[k]"], "\u{212a}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", b"[^k]"], "\u{212a}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[a-z]"], "\u{212a}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", b"[a-\xe9]"], "\u{212a}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-icw", b"k"], "\u{212a}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-icx", b"k"], "\u{212a}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{c5}".as_bytes()], "\u{212b}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{e5}".as_bytes()], b"\xe2\x84\xab\xff\n", (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{212b}".as_bytes()], "\u{e5}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{3c9}".as_bytes()], "\u{2126}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{2126}".as_bytes()], "\u{3c9}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{3a9}".as_bytes()], "\u{2126}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{df}".as_bytes()], "\u{1e9e}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{1e9e}".as_bytes()], "\u{df}\n".as_bytes(), (1, b"0\n")),
			("C.UTF-8", &[b"-ic", "\u{1e9e}".as_bytes()], "\u{1e9e}\n".as_bytes(), (0, b"1\n")),
			// The counterparts GNU gives: the upper case, its lower case, and
			// the lower-case letters whose upper case it is.
			("C.UTF-8", &[b"-ic", b"aB"], b"ab\nAB\n", (0, b"2\n")),
			("C.UTF-8", &[b"-iEc", b"a|B"], b"ab\nAB\n", (0, b"2\n")),
			("C.UTF-8", &[b"-io", b"\xc3\xa9"], b"\xc3\xa9\xc3\x89\n", (0, b"\xc3\xa9\n\xc3\x89\n")),
			("C.UTF-8", &[b"-ic", "\u{e9}".as_bytes()], b"\xc3\x89\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"s"], "\u{17f}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"S"], "\u{17f}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", "\u{17f}".as_bytes()], b"S\ns\n", (0, b"2\n")),
			("C.UTF-8", &[b"-ic", "\u{3c3}".as_bytes()], "\u{3c2}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", "\u{3c2}".as_bytes()], "\u{3a3}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", "\u{3bc}".as_bytes()], "\u{b5}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", "\u{b5}".as_bytes()], "\u{3bc}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", "\u{1f80}".as_bytes()], "\u{1f88}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", "\u{1f88}".as_bytes()], "\u{1f80}\n".as_bytes(), (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[s\xe9]"], b"\xc5\xbf\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[\xc2\xb5\xe9]"], b"\xce\xbc\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[\xce\xa3\xe9]"], b"\xcf\x82\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[^\xce\xa3\xe9]"], b"\xcf\x82\xff\n", (1, b"0\n")),
			("C.UTF-8", &[b"-ic", b"[\xcf\x82\xe9]"], b"\xcf\x83\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[\xe1\xbe\x80\xe9]"], b"\xe1\xbe\x88\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[\xc5\xbf\xe9]"], b"s\xff\n", (0, b"1\n")),
			("C.UTF-8", &[b"-ic", b"[a-z]"], "\u{17f}\n\u{131}\n".as_bytes(), (0, b"2\n")),
			("C.UTF-8", &[b"-io", b"x.y"], "x\u{212a}y\n".as_bytes(), (0, "x\u{212a}y\n".as_bytes())),
			// A class holds every case of its letters.
			(
				"C.UTF-8",
				&[b"-ic", b"[[:lower:]]"],
				"\u{212a}\n\u{17f}\n\u{131}\n".as_bytes(),
				(0, b"3\n"),
			),
			(
				"C.UTF-8",
				&[b"-ic", b"[^[:lower:]]"],
				"\u{212a}\n\u{17f}\n\u{131}\n".as_bytes(),
				(1, b"0\n"),
			),
			("C.UTF-8", &[b"-ic", b"[[:xdigit:]]"], "\u{212a}\n\u{17f}\n".as_bytes(), (1, b"0\n")),
			// The C locale folds ASCII alone.
			("C", &[b"-ic", b"k"], "\u{212a}\nK\n".as_bytes(), (0, b"1\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let line = stdin.escape_ascii().to_string();
			assert_eq!(
				(code, out.as_slice()),
				expected,
				"LC_ALL={locale} grep {shown:?} on {line}: {err}"
			);
		}
	}

	/// Under `-i` a range holds the characters whose simple case folding is in
	/// it in every UTF-8 locale but C.UTF-8, as GNU grep 3.11 reads it:
	/// `[a-z]` holds the Kelvin sign in en_US.UTF-8, de_DE.UTF-8 and
	/// tr_TR.UTF-8, and not in C.UTF-8. A letter alone in a bracket does not:
	/// `[k]` holds no Kelvin sign anywhere. In tr_TR.UTF-8 `İ` is in no range.
	/// Each row gives GNU's exit status for the line in en_US.UTF-8,
	/// de_DE.UTF-8, tr_TR.UTF-8 and C.UTF-8, each without `-i` and then with
	/// it; a `.` is left out, where GNU reads the range by the locale's
	/// collation (`[A-Z]` holds the Kelvin sign without `-i` in en_US.UTF-8)
	/// or under `-i` holds `İ` or `ı` by another rule, and this grep reads the
	/// range as before. Failure mode: under `-i` outside C.UTF-8 a range held
	/// only the counterparts of its letters, so `grep -i '[a-z]'` did not
	/// match the Kelvin sign. Each locale is skipped where it does not load.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn ranges_fold_case_as_gnu_outside_c_utf8() {
		let rows: [(&str, [(&str, &str); 9]); 8] = [
			("\u{212a}", [
				("[a-z]", "10101011"),
				("[A-Z]", ".0.0.011"),
				("[k]", "11111111"),
				("[K]", "11111111"),
				("[s]", "11111111"),
				("[S]", "11111111"),
				("[j-l]", "10101011"),
				("[J-L]", ".0.0.011"),
				("[a-zA-Z]", ".0.0.011"),
			]),
			("\u{17f}", [
				("[a-z]", ".0.0.010"),
				("[A-Z]", "10101010"),
				("[k]", "11111111"),
				("[K]", "11111111"),
				("[s]", "10101010"),
				("[S]", "10101010"),
				("[j-l]", "11111111"),
				("[J-L]", "11111111"),
				("[a-zA-Z]", ".0.0.010"),
			]),
			("K", [
				("[a-z]", "10101010"),
				("[A-Z]", "00000000"),
				("[k]", "10101010"),
				("[K]", "00000000"),
				("[s]", "11111111"),
				("[S]", "11111111"),
				("[j-l]", "10101010"),
				("[J-L]", "00000000"),
				("[a-zA-Z]", "00000000"),
			]),
			("k", [
				("[a-z]", "00000000"),
				("[A-Z]", "10101010"),
				("[k]", "00000000"),
				("[K]", "10101010"),
				("[s]", "11111111"),
				("[S]", "11111111"),
				("[j-l]", "00000000"),
				("[J-L]", "10101010"),
				("[a-zA-Z]", "00000000"),
			]),
			("S", [
				("[a-z]", "10101010"),
				("[A-Z]", "00000000"),
				("[k]", "11111111"),
				("[K]", "11111111"),
				("[s]", "10101010"),
				("[S]", "00000000"),
				("[j-l]", "11111111"),
				("[J-L]", "11111111"),
				("[a-zA-Z]", "00000000"),
			]),
			("s", [
				("[a-z]", "00000000"),
				("[A-Z]", "10101010"),
				("[k]", "11111111"),
				("[K]", "11111111"),
				("[s]", "00000000"),
				("[S]", "10101010"),
				("[j-l]", "11111111"),
				("[J-L]", "11111111"),
				("[a-zA-Z]", "00000000"),
			]),
			("\u{130}", [
				("[a-z]", "1.1.1111"),
				("[A-Z]", "....1111"),
				("[k]", "11111111"),
				("[K]", "11111111"),
				("[s]", "11111111"),
				("[S]", "11111111"),
				("[j-l]", "11111111"),
				("[J-L]", "11111111"),
				("[a-zA-Z]", "....1111"),
			]),
			("\u{131}", [
				("[a-z]", ".0.01.10"),
				("[A-Z]", "10101.10"),
				("[k]", "11111111"),
				("[K]", "11111111"),
				("[s]", "11111111"),
				("[S]", "11111111"),
				("[j-l]", "11111111"),
				("[J-L]", "11111111"),
				("[a-zA-Z]", ".0.01.10"),
			]),
		];
		let locales = ["en_US.UTF-8", "de_DE.UTF-8", "tr_TR.UTF-8", "C.UTF-8"];
		for (at, locale) in locales.into_iter().enumerate() {
			if !crate::locale::locale_loadable(locale, libc::LC_CTYPE_MASK) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for (line, patterns) in rows {
				let stdin = format!("{line}\n");
				for (pattern, exits) in patterns {
					for (flag, exit) in [(&b"-e"[..], 2 * at), (b"-ie", 2 * at + 1)] {
						let code = match exits.as_bytes()[exit] {
							b'0' => 0,
							b'1' => 1,
							_ => continue,
						};
						let out: &[u8] = if code == 0 { stdin.as_bytes() } else { b"" };
						let args = [flag, pattern.as_bytes()];
						let (got, printed, err) = run_bytes(&args, stdin.as_bytes(), locale).await;
						assert_eq!(
							(got, printed.as_slice()),
							(code, out),
							"LC_ALL={locale} grep {} {pattern} on {line}: {err}",
							String::from_utf8_lossy(flag)
						);
					}
				}
			}
		}
	}

	/// In an ERE a `)` right after `*`, `+` or `?` that follows an anchor
	/// (`^`, `$` or a word assertion) is text, as GNU grep 3.11 reads it, as
	/// it is after an operator with nothing to repeat: `(^*)` holds a group
	/// left open, refused, exit 2, with GNU's message. An operator after an
	/// anchor still repeats it where something else follows. Failure mode:
	/// the `)` closed the group, so `grep -E -c '(^*)'` counted every line,
	/// exit 0, where the release before refused the pattern, exit 2. Each
	/// expectation is GNU grep 3.11's (where GNU warns of an operator at the
	/// start of an expression, its exit status and stdout).
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_close_after_an_operator_on_an_anchor_is_text_in_an_ere() {
		let lines = b"a\nab\n*\n+\n?\n()\nx\n";
		let refused = (2, &b""[..], "grep: Unmatched ( or \\(\n");
		let patterns: [&[u8]; 15] = [
			b"(^*)",
			b"(^+)",
			b"(^?)",
			b"($*)",
			b"(a$*)",
			b"x(^*)",
			b"(a|^*)",
			b"(^*)*",
			b"((^*))",
			b"(^**)",
			b"(^*)a",
			br"(\<*)",
			br"(\b+)",
			br"(a\>*)",
			b"(*)",
		];
		let rows = std::iter::once(("C", &b"(^*)"[..])).chain(patterns.map(|pattern| ("C.UTF-8", pattern)));
		for (locale, pattern) in rows {
			let (code, out, err) = run_bytes(&[b"-E", b"-c", b"--", pattern], lines, locale).await;
			assert_eq!(
				(code, out.as_slice(), err.as_str()),
				refused,
				"LC_ALL={locale} grep -E -c {}",
				pattern.escape_ascii()
			);
		}
		for (pattern, out) in [
			(&b"(^*a)"[..], &b"2\n"[..]),
			(b"(^*x)", b"1\n"),
			(b"(^*|a)", b"7\n"),
			(b"^*", b"7\n"),
			(b"a|^*", b"7\n"),
			(b"^*)", b"1\n"),
			(b"(^{2})", b"7\n"),
			(b"(^*{1})", b"7\n"),
			(b"(^)*", b"7\n"),
			(b"(^a*)", b"7\n"),
		] {
			let (code, printed, err) = run_bytes(&[b"-E", b"-c", b"--", pattern], lines, "C.UTF-8").await;
			assert_eq!((code, printed.as_slice()), (0, out), "grep -E -c {}: {err}", pattern.escape_ascii());
		}
	}

	/// In an ERE an interval with nothing before it, at the start of a branch
	/// (`{1}`, `{3,}`, `{,2}`, `({1})`, `(*{1})`, `a|{1}`), is nothing where
	/// GNU grep 3.11 selects lines, so `grep -E -c '{1}'` counts every line,
	/// and only an empty one under `-x`; where it prints the matches (`-o`),
	/// and under `-w` in a UTF-8 locale, it is glibc's reading, the `{`
	/// skipped and the rest text, so `-o '{1}y'` prints `1}y`. An interval
	/// after an atom or an anchor reads as before. Failure mode: glibc's
	/// reading selected the lines too, so `grep -E -c '{1}'` counted only the
	/// lines holding `1}`, exit 1 and `0` on the kit's input, where the release
	/// refused the pattern, exit 2, and GNU counts every line. Each
	/// expectation is GNU grep 3.11's exit status and stdout (GNU warns of an
	/// interval at the start of an expression on stderr).
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_interval_with_nothing_before_it_selects_as_gnu_in_an_ere() {
		let kit: &[u8] = b"a\nab\n*\n+\n?\n()\nx\n";
		let lines: &[u8] = b"a\nab\n*\n+\n?\n()\nx\n{1}\n1}\n1}y\naa\n{\n";
		let patterns: [&[u8]; 4] = [b"{1}", b"{3,}", b"({1})", b"(*{1})"];
		let four: [[&[u8]; 4]; 4] = patterns.map(|pattern| [&b"-E"[..], b"-c", b"--", pattern]);
		let class: [(&[&[u8]], (i32, &[u8])); 22] = [
			(&[b"-E", b"-c", b"--", b"{0}"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"{,2}"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"{2}{3}"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"{1}y"], (0, b"1\n")),
			(&[b"-E", b"-c", b"--", b"({1,2})"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"a|{1}"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"({1}|a)"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"x|{1}y"], (0, b"2\n")),
			(&[b"-E", b"-c", b"--", b"(({1}))"], (0, b"12\n")),
			(&[b"-E", b"-cx", b"--", b"{1}"], (1, b"0\n")),
			(&[b"-E", b"-ci", b"--", b"{1}"], (0, b"12\n")),
			(&[b"-E", b"-c", b"-e", b"a", b"-e", b"{1}"], (0, b"12\n")),
			(&[b"-E", b"-c", b"-e", b"{1}", b"-e", b"b"], (0, b"12\n")),
			(&[b"-E", b"-o", b"--", b"{1}"], (0, b"1}\n1}\n1}\n")),
			(&[b"-E", b"-o", b"--", b"{1}y"], (0, b"1}y\n")),
			(&[b"-E", b"-o", b"--", b"({1})"], (0, b"1}\n1}\n1}\n")),
			(&[b"-E", b"-c", b"--", b"a{1}"], (0, b"3\n")),
			(&[b"-E", b"-c", b"--", b"a{3,}"], (1, b"0\n")),
			(&[b"-E", b"-c", b"--", b"(a){2}"], (0, b"1\n")),
			(&[b"-E", b"-c", b"--", b"^{2}"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"(^{2})"], (0, b"12\n")),
			(&[b"-E", b"-c", b"--", b"(|{6})"], (0, b"12\n")),
		];
		let mut rows: Vec<(&str, &[&[u8]], &[u8], (i32, &[u8]))> = Vec::new();
		for locale in ["C", "C.UTF-8"] {
			rows.extend(four.iter().map(|args| (locale, &args[..], kit, (0, &b"7\n"[..]))));
			rows.extend(class.iter().map(|&(args, expected)| (locale, args, lines, expected)));
		}
		rows.push(("C", &[b"-E", b"-cw", b"--", b"{1}"], lines, (0, b"7\n")));
		rows.push(("C.UTF-8", &[b"-E", b"-cw", b"--", b"{1}"], lines, (0, b"2\n")));
		for (locale, args, stdin, expected) in rows {
			let (code, out, err) = run_bytes(args, stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!((code, out.as_slice()), expected, "LC_ALL={locale} grep {shown:?}: {err}");
		}
	}

	/// `ByteWords` keeps its automaton where the regex of its candidates goes
	/// past the engine's limit, and then reads each line's bytes itself, more
	/// slowly, with the tests of the line's bytes: `\w{256}` before a lead byte
	/// under `-i` holds on 256 `a` and `é`, not on 256 `a` and `ÿ`. Failure
	/// mode: `ByteWords::new` gave `None`, and the `regex` crate, which takes
	/// the tests to hold, searched those lines alone.
	#[test]
	fn byte_words_without_their_filter_still_test_each_line() {
		let words = ByteWords::new(&[r"\w{256}(?-u:\xC3)(?-u:\b{start-half})"], false, false)
			.expect("the automaton builds")
			.expect("the pattern holds a test of the line's bytes");
		assert!(words.candidates.is_none(), "the filter went past the engine's limit");
		assert!(words.every_line);
		let line = |tail: &[u8]| [b"a".repeat(256).as_slice(), tail].concat();
		assert_eq!(words.match_end(&line(b"\xc3\xbf"), 0), None);
		assert_eq!(words.match_end(&line(b"\xc3\xa9"), 0), Some(257));
	}

	/// Where its automaton does not build, `ByteWords::new` refuses the search
	/// with the limit it went past, and so does `Backrefs::new`: neither gives a
	/// search without its tests. Here a pattern nests past
	/// `TRANSLATED_NEST_LIMIT`, which the patterns a search is built from do
	/// not ([`nested_too_deep`]).
	#[test]
	fn byte_words_and_backrefs_refuse_where_they_do_not_build() {
		let deep = |inner: &str| {
			let depth = TRANSLATED_NEST_LIMIT as usize + 1;
			format!("{}{inner}{}", "(".repeat(depth), ")".repeat(depth))
		};
		let limit = format!("({TRANSLATED_NEST_LIMIT})");
		let refused = ByteWords::new(&[deep(r"(?-u:\xC3)(?-u:\b{start-half})")], false, false).err();
		assert!(refused.as_ref().is_some_and(|error| error.contains(&limit)), "{refused:?}");
		let refused = Backrefs::new(&[deep("a")], &[Vec::new()], false, false, false, false, true, None).err();
		assert!(refused.as_ref().is_some_and(|error| error.contains(&limit)), "{refused:?}");
		let gates = [Some(deep("a"))];
		let refused = Backrefs::new(&["a".to_owned()], &[Vec::new()], false, false, false, false, true, Some(&gates)).err();
		assert!(refused.as_ref().is_some_and(|error| error.contains(&limit)), "mandatory gate: {refused:?}");
	}

	/// The deepest patterns the release reads, 249 levels in an ERE (250 in
	/// `grep-regex`'s wrapping), each holding the most levels the translation
	/// adds there (a lone pattern byte under `-i`, with its test, under `-x`,
	/// `-w` and `-o` beside a second pattern; a back-reference), parse, build
	/// and search on a thread with the stack the builtin runs on: a worker of
	/// the Tokio runtime napi-rs builds for the addon, which sets no stack size
	/// (napi 3.14.2, `src/tokio_runtime.rs`, `create_runtime`), so Tokio's
	/// default of 2 MiB. Each answer is GNU grep 3.11's, measured in C.UTF-8.
	/// Failure mode: the parsers refused them, exit 2, for the levels the
	/// translation adds; a stack that overflowed would abort the test.
	#[cfg(unix)]
	#[test]
	fn the_deepest_patterns_the_release_reads_run_on_the_builtins_stack() {
		const WORKER_STACK: usize = 2 << 20;
		let search = || {
			let deep = |depth: usize, inner: &[u8]| [b"(".repeat(depth), inner.to_vec(), b")".repeat(depth)].concat();
			let lead = deep(249, b"\xc3");
			let bre = [br"\(".repeat(249), b"\xc3".to_vec(), br"\)".repeat(249)].concat();
			let backref = [b"(a)".to_vec(), deep(249, b"\\1\xc3")].concat();
			let two = deep(248, b"\xc3");
			let continuation = deep(249, b"\xa9");
			let letter = deep(249, b"k");
			let byte = deep(249, b"\xff");
			let rows: &[(&[&[u8]], &[u8], (i32, &[u8]))] = &[
				(&[b"-aEic", &lead], b"\xc3\xbf\n", (1, b"0\n")),
				(&[b"-aEicx", &lead], b"\xc3\n", (0, b"1\n")),
				(&[b"-aEicw", &lead], b"\xc3 x\n", (0, b"1\n")),
				(&[b"-aEiow", b"-e", &two, b"-e", b"z"], b"\xc3 x\n", (0, b"\xc3\n")),
				(&[b"-aEic", &continuation], b"\xa9\n", (0, b"1\n")),
				(&[b"-Eic", &letter], b"K\n", (0, b"1\n")),
				(&[b"-aEcw", &byte], b"\xff x\n", (0, b"1\n")),
				(&[b"-aic", &bre], b"\xc3\xbf\n", (1, b"0\n")),
				(&[b"-aEic", &backref], b"aa\xc3\xa9\n", (0, b"1\n")),
				(&[b"-aEic", &backref], b"aa\xc3\xbf\n", (1, b"0\n")),
				(&[b"-aEicx", &backref], b"aa\xc3\n", (0, b"1\n")),
				(&[b"-aEicw", &backref], b"aa\xc3 x\n", (0, b"1\n")),
			];
			let runtime = tokio::runtime::Builder::new_multi_thread()
				.worker_threads(1)
				.thread_stack_size(WORKER_STACK)
				.enable_all()
				.build()
				.expect("a runtime");
			runtime.block_on(async {
				let mut wrong = Vec::new();
				for &(args, line, expected) in rows {
					let (code, out, err) = run_bytes(args, line, "C.UTF-8").await;
					if (code, out.as_slice()) != expected {
						let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
						wrong.push(format!(
							"grep {shown:?} on {}: {code} {:?} {err}",
							line.escape_ascii(),
							out.escape_ascii().to_string()
						));
					}
				}
				wrong
			})
		};
		let wrong = std::thread::Builder::new()
			.stack_size(WORKER_STACK)
			.spawn(search)
			.expect("a thread")
			.join()
			.expect("no panic");
		assert!(wrong.is_empty(), "{}", wrong.join("\n"));
	}

	/// Under `-o` GNU grep 3.11 selects a line, for its exit status, by an
	/// interval with nothing before it read as nothing, as under `-c`, `-l`
	/// and `-q`, and prints in it the matches of glibc's reading, the `{`
	/// skipped and the rest text: `grep -E -o '{1}'` exits 0 on a line
	/// without `1}` and prints nothing, and prints `1}` on a line that holds
	/// it. Failure mode: glibc's reading selected the lines under `-o` too, so
	/// a line without `1}` exited 1, where the release refused the pattern,
	/// exit 2. Each expectation is GNU grep 3.11's exit status and stdout.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn only_matching_selects_a_line_as_gnu_with_an_interval_with_nothing_before_it() {
		let mut rows: Vec<(&str, [&[u8]; 4], &[u8], (i32, &[u8]))> = Vec::new();
		for locale in ["C", "C.UTF-8"] {
			for pattern in [&b"{1}"[..], b"({1})"] {
				for line in [&b"a\n"[..], b"\n", b"x\n", b"1}\n"] {
					let printed: &[u8] = if line == b"1}\n" { b"1}\n" } else { b"" };
					rows.push((locale, [b"-E", b"-o", b"--", pattern], line, (0, printed)));
					rows.push((locale, [b"-E", b"-c", b"--", pattern], line, (0, b"1\n")));
					rows.push((locale, [b"-E", b"-l", b"--", pattern], line, (0, b"(standard input)\n")));
					rows.push((locale, [b"-E", b"-q", b"--", pattern], line, (0, b"")));
				}
			}
		}
		for (locale, args, stdin, expected) in rows {
			let (code, out, err) = run_bytes(&args, stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!((code, out.as_slice()), expected, "LC_ALL={locale} grep {shown:?}: {err}");
		}
	}

	/// Under `-w` in a UTF-8 locale GNU grep 3.11 selects a line by an
	/// interval with nothing before it only where glibc's reading, the `{`
	/// skipped and the rest text, matches it as a word, and the reading as
	/// nothing matches it anywhere, as a word or not: `grep -E -w 'a({1}b)'`
	/// selects `a1}b xab` and not `a1}b`, which holds no `ab`. `-o` prints
	/// the matches of glibc's reading in those lines. In C it selects by the
	/// reading as nothing, as a word. Failure mode: glibc's reading alone
	/// selected the lines in UTF-8, so the line `a1}b` exited 0, where the
	/// release refused the pattern, exit 2. Each expectation is GNU grep
	/// 3.11's exit status and stdout.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn word_selects_a_line_as_gnu_with_an_interval_with_nothing_before_it() {
		let pattern: &[u8] = b"a({1}b)";
		// Each line, whether GNU selects it, and what `-o` prints in it.
		let lines: [(&str, &[u8], bool, &[u8]); 8] = [
			("C.UTF-8", b"a1}b\n", false, b""),
			("C.UTF-8", b"a1}b xab\n", true, b"a1}b\n"),
			("C.UTF-8", b"xab a1}b\n", true, b"a1}b\n"),
			("C.UTF-8", b"ab\n", false, b""),
			("C", b"a1}b\n", false, b""),
			("C", b"a1}b xab\n", false, b""),
			("C", b"xab a1}b\n", false, b""),
			("C", b"ab\n", true, b""),
		];
		let mut rows: Vec<(&str, [&[u8]; 4], &[u8], (i32, &[u8]))> = Vec::new();
		for (locale, line, selected, printed) in lines {
			let code = if selected { 0 } else { 1 };
			let whole: &[u8] = if selected { line } else { b"" };
			let count: &[u8] = if selected { b"1\n" } else { b"0\n" };
			let named: &[u8] = if selected { b"(standard input)\n" } else { b"" };
			rows.push((locale, [b"-E", b"-w", b"--", pattern], line, (code, whole)));
			rows.push((locale, [b"-E", b"-cw", b"--", pattern], line, (code, count)));
			rows.push((locale, [b"-E", b"-ow", b"--", pattern], line, (code, printed)));
			rows.push((locale, [b"-E", b"-qw", b"--", pattern], line, (code, b"")));
			rows.push((locale, [b"-E", b"-lw", b"--", pattern], line, (code, named)));
		}
		for (locale, args, stdin, expected) in rows {
			let (code, out, err) = run_bytes(&args, stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!((code, out.as_slice()), expected, "LC_ALL={locale} grep {shown:?}: {err}");
		}
	}
}

