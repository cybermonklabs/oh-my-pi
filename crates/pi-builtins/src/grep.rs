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
	PatternID,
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
use crate::host::{AsyncUtility, Host, StdoutFile};
use crate::locale::{MemberCache, WordClasses};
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
	include: Vec<String>,

	/// Skip files matching GLOB.
	#[arg(long = "exclude", value_name = "GLOB")]
	exclude: Vec<String>,

	/// Read file exclusion globs from FILE.
	#[arg(long = "exclude-from", value_name = "FILE")]
	exclude_from: Vec<OsString>,

	/// Skip directories matching GLOB during recursive searches.
	#[arg(long = "exclude-dir", value_name = "GLOB")]
	exclude_dir: Vec<String>,

	/// Search directories matching GLOB during recursive searches.
	#[arg(long = "include-dir", value_name = "GLOB")]
	include_dir: Vec<String>,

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
	color: Option<String>,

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
	matcher: GlobMatcher,
}

struct RuleSpec {
	index:   usize,
	include: bool,
	pattern: String,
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
			if path_suffix_matches(&rule.matcher, path) {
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
/// when any fell back. Each escaped fallback is read as `reading` reads the
/// patterns. A pattern the engine refuses only as bigger than its size limit
/// falls back too where `too_big` is [`TooBig::Literal`].
fn build_default_matcher<P: AsRef<str>, F: AsRef<str>>(
	builder: &RegexMatcherBuilder,
	patterns: &[P],
	fallbacks: &[F],
	reading: &PatternReading,
	too_big: TooBig,
) -> Result<(RegexMatcher, Option<Vec<String>>), String> {
	debug_assert_eq!(patterns.len(), fallbacks.len());
	let refused =
		|error: &grep_regex::Error| too_big == TooBig::Refused && exceeds_size_limit(error);
	let error = match builder.build_many(patterns) {
		Ok(matcher) => return Ok((matcher, None)),
		Err(error) if refused(&error) => return Err(error.to_string()),
		Err(error) => error,
	};
	let sanitized: Vec<String> = patterns
		.iter()
		.zip(fallbacks.iter())
		.map(|(pattern, fallback)| {
			let pattern = pattern.as_ref();
			match builder.build(pattern) {
				Ok(_) => Ok(pattern.to_owned()),
				Err(error) if refused(&error) => Err(error.to_string()),
				Err(_) => Ok(reading.finish(regex::escape(fallback.as_ref()))),
			}
		})
		.collect::<Result<_, _>>()?;
	builder
		.build_many(&sanitized)
		.map(|matcher| (matcher, Some(sanitized)))
		.map_err(|_| error.to_string())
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

/// The most memory, in bytes, that each automaton the engine compiles from
/// the patterns of one search (`-e` and `-f` together) may take while they
/// read their letter classes as glibc's in a UTF-8 locale (see
/// [`bre::utf8_letter_classes`]); the engine's own limit is 100 MiB. Such a
/// class compiles to tens of KiB, where the ASCII one takes tens of bytes, and
/// every copy a repeat makes counts in full, so a pattern that repeats it
/// built slowly: `[[:alpha:]]\{1,2000\}` took 0.6 s, and `\{1,5000\}` passed
/// the engine's limit after 1.9 s and was matched as its own text. The bound
/// admits 42 copies of `[[:alpha:]]`, with `-i` or without, built within 10
/// ms; a bigger build stops at the bound as soon, and every pattern of the
/// search is built with the ASCII classes, as before.
const UTF8_ALPHA_SIZE_LIMIT: usize = 2 << 20;

/// `builder`, refusing a program bigger than [`UTF8_ALPHA_SIZE_LIMIT`].
fn utf8_alpha_builder(builder: &RegexMatcherBuilder) -> RegexMatcherBuilder {
	let mut bounded = builder.clone();
	bounded.size_limit(UTF8_ALPHA_SIZE_LIMIT);
	bounded
}

/// Whether a translated pattern holds a `\1`-`\9` back-reference.
fn has_backreference(pattern: &str) -> bool {
	let mut chars = pattern.chars();
	while let Some(c) = chars.next() {
		if c == '\\' && chars.next().is_some_and(|next| matches!(next, '1'..='9')) {
			return true;
		}
	}
	false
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
fn name_back_references(pattern: &str) -> String {
	use std::fmt::Write as _;

	let mut written = String::with_capacity(pattern.len() + 24);
	let mut chars = pattern.chars();
	let mut count = 0;
	while let Some(c) = chars.next() {
		if c != '\\' {
			written.push(c);
			continue;
		}
		match chars.next() {
			Some(digit @ '1'..='9') => {
				let _ = write!(written, r"(?P<{BACKREF_GROUP}{digit}_{count}>\x00)");
				count += 1;
			},
			Some(next) => {
				written.push(c);
				written.push(next);
			},
			None => written.push(c),
		}
	}
	written
}

/// The group number a group named by [`name_back_references`] refers to.
fn back_reference_number(name: &str) -> Option<usize> {
	name.strip_prefix(BACKREF_GROUP)?.split('_').next()?.parse().ok()
}

/// What a byte locale says of its bytes beyond ASCII's.
enum ByteReading {
	/// The loaded locale ([`crate::locale::ByteLocale`]): the bytes of a bracket
	/// expression, the word characters and the case pairs, as its C library
	/// reads them, and the matcher folds no case of its own.
	Locale(crate::locale::ByteLocale),
	/// The upper case of each byte alone, which the name of a locale with
	/// Turkish case rules gives where the loaded locale cannot be asked
	/// ([`crate::locale::turkic_byte_upper_cases`]): a negated bracket
	/// expression leaves out the bytes outside ASCII that the table pairs with
	/// its members (`0xDD` for `i`), as GNU grep does, where the matcher's own
	/// folding reaches ASCII alone.
	Cases(Box<[u8; 256]>),
}

/// How the shell's locale reads the bytes of the patterns: as the text the
/// translators read, and then as the `regex` crate reads their translation.
struct PatternReading {
	/// Whether the locale's characters are UTF-8. Outside one (the C locale)
	/// each byte is a character, as GNU grep reads it: `.` and a bracket
	/// expression match one byte, and the classes, word edges and case
	/// folding are ASCII.
	utf8:        bool,
	/// In a UTF-8 locale, the first of the 128 private-use characters that
	/// stand in the text for the bytes 0x80 to 0xFF where a pattern holds one
	/// that is not UTF-8: a block no pattern holds a character of. `None`
	/// where the patterns hold a character of every such block, and where the
	/// pattern is read as S reads it (`lossy`); their bytes are then read as
	/// U+FFFD.
	stand_ins:   Option<u32>,
	/// `-i`.
	ignore_case: bool,
	/// Whether the locale has Turkish case rules ([`crate::locale::ctype_is_turkic`]),
	/// asked only where `-i` runs in a UTF-8 locale: there the dotless `ı` is a
	/// case of `I` alone, and `i` of `İ`.
	turkic:      bool,
	/// Whether the locale orders characters by code point (the C locale and
	/// C.UTF-8) rather than by a collation table, which decides how a range
	/// under `-i` reads.
	codepoint:   bool,
	/// In a byte locale, what its C library says of its bytes
	/// ([`ByteReading`]); `None` in the C and POSIX locales, in a UTF-8 one,
	/// and where the locale cannot be asked.
	bytes:       Option<ByteReading>,
	/// Whether the C library of a byte locale refused a range of a pattern
	/// read so far ([`ByteReader`]).
	refused:     std::cell::Cell<bool>,
	/// The byte that ends a line: the newline, or the NUL under `-z`.
	terminator:  u8,
	/// Whether the word edges keep the byte reading of a multibyte locale
	/// where `-i` reads a pattern's letter whose upper case takes more bytes
	/// ([`crate::locale::ByteLocale::case_fold_lengthens`]).
	byte_words:  bool,
	/// In a multibyte locale that is not UTF-8, the view of a line that `.` and
	/// a negated bracket expression of the patterns read by character
	/// ([`crate::locale::CharacterView`]), once [`Self::read_by_character`]
	/// says the patterns allow it.
	canonical:   std::cell::OnceCell<Arc<crate::locale::CharacterView>>,
	/// Whether a pattern holds a repetition after a multibyte character
	/// ([`crate::locale::ByteLocale::pattern_repeats_multibyte`]); the byte
	/// regex repeats its last byte, so the word edges keep the byte reading.
	repeats_multibyte: bool,
	/// Whether a pattern holds a bracket expression in a multibyte locale
	/// ([`crate::locale::ByteLocale::pattern_holds_bracket`]); the byte regex
	/// holds bytes, so the word edges keep the byte reading, except for the
	/// lines that [`ByteWords::stepped`] reads.
	holds_bracket: bool,
	/// Whether the search has a word check (`-w`, and not `-x`).
	word:        bool,
	/// What the brackets of the patterns are read as with a step each
	/// ([`ByteReader::stepped`]), kept by [`Self::write`] beside each pattern
	/// it wrote.
	stepped:     std::cell::RefCell<SteppedReading>,
}

/// What a [`PatternReading`] kept of the patterns it read with a member step
/// for each bracket expression ([`ByteReader::stepped`]).
#[derive(Default)]
struct SteppedReading {
	/// The brackets the patterns hold, by number.
	brackets: Vec<crate::locale::Bracket>,
	/// Each pattern with a bracket, read with its steps, by the text the byte
	/// reading wrote of it.
	patterns: rustc_hash::FxHashMap<String, String>,
	/// Set where a bracket cannot be given a step.
	unread:   bool,
}

/// `pattern`, in the `regex` crate's syntax with Unicode off, with each
/// character outside ASCII written as the `\x` escape of its value: the
/// engine reads that as the byte, where a character left as it is matches its
/// UTF-8. A character after a backslash is left for the engine to refuse.
fn escape_non_ascii(pattern: String) -> String {
	use std::fmt::Write as _;

	if pattern.is_ascii() {
		return pattern;
	}
	let mut written = String::with_capacity(pattern.len() * 4);
	let mut escaped = false;
	for c in pattern.chars() {
		if c.is_ascii() || escaped {
			written.push(c);
		} else {
			let _ = write!(written, r"\x{:02X}", u32::from(c));
		}
		escaped = c == '\\' && !escaped;
	}
	written
}

impl PatternReading {
	/// `lossy` reads each byte that is not UTF-8 as U+FFFD, as S does, so no
	/// stand-in is chosen for it.
	fn new(
		patterns: &[Vec<u8>],
		utf8: bool,
		lossy: bool,
		ignore_case: bool,
		turkic: bool,
		codepoint: bool,
		bytes: Option<ByteReading>,
	) -> Self {
		let held = |base: u32| {
			patterns.iter().any(|pattern| {
				pattern.utf8_chunks().any(|chunk| {
					chunk.valid().chars().any(|c| (base..base + 0x80).contains(&u32::from(c)))
				})
			})
		};
		// The blocks of the private-use planes 15 and 16, from the top.
		let stand_ins = if utf8 && !lossy {
			(0..0x400).map(|block| 0x10_FF80 - 0x80 * block).find(|&base| !held(base))
		} else {
			None
		};
		let byte_words = ignore_case
			&& matches!(&bytes, Some(ByteReading::Locale(locale)) if locale.case_fold_lengthens(patterns));
		let repeats_multibyte = matches!(&bytes, Some(ByteReading::Locale(locale)) if locale.pattern_repeats_multibyte(patterns));
		let holds_bracket = matches!(&bytes, Some(ByteReading::Locale(locale)) if locale.pattern_holds_bracket(patterns));
		Self {
			utf8,
			stand_ins,
			ignore_case,
			turkic,
			codepoint,
			bytes,
			refused: false.into(),
			terminator: b'\n',
			byte_words,
			canonical: std::cell::OnceCell::new(),
			repeats_multibyte,
			holds_bracket,
			word: false,
			stepped: std::cell::RefCell::default(),
		}
	}

	/// `self` for a search with a word check (`-w`, and not `-x`).
	fn with_word(mut self, word: bool) -> Self {
		self.word = word;
		self
	}

	/// Whether the word edges of a multibyte locale keep the byte reading for
	/// every line: a repetition after a multibyte character, or a bracket
	/// expression, whose characters only [`ByteWords::stepped`] reads, for the
	/// lines that are not ASCII.
	fn keeps_byte_edges(&self) -> bool {
		self.repeats_multibyte || self.holds_bracket
	}

	/// Whether the brackets of the patterns are read once more with a member
	/// step each: under a word check in a multibyte locale, where the pattern
	/// holds a bracket and no repetition after a multibyte character, and
	/// `-i` reads no letter whose upper case takes more bytes.
	fn wants_steps(&self) -> bool {
		self.word && self.holds_bracket && !self.repeats_multibyte && !self.byte_words
	}

	/// The `compiled` patterns, which [`Self::write`] wrote, read with a step
	/// for each bracket, and the brackets; `None` where no pattern holds one
	/// the library can be asked of, or a pattern is not one `write` wrote.
	fn stepped_patterns<P: AsRef<str>>(
		&self,
		compiled: &[P],
	) -> Option<(Vec<String>, Vec<crate::locale::Bracket>)> {
		let kept = self.stepped.borrow();
		if kept.unread || kept.brackets.is_empty() {
			return None;
		}
		let patterns = compiled
			.iter()
			.map(|pattern| kept.patterns.get(pattern.as_ref()).cloned())
			.collect::<Option<Vec<_>>>()?;
		Some((patterns, kept.brackets.clone()))
	}

	/// `self` for a search whose lines end at `terminator` (`-z`: NUL), which
	/// is the one byte a line cannot hold, and so one a bracket expression
	/// never holds.
	fn with_terminator(mut self, terminator: u8) -> Self {
		self.terminator = terminator;
		self
	}

	/// Has `.` and each negated bracket expression of `translated`, the
	/// patterns in the `regex` crate's syntax, read by character through
	/// `view`, where every pattern holds only what [`CharacterReader`] reads
	/// ([`CharacterReader::covers`]); whether they do.
	fn read_by_character<P: AsRef<str>>(
		&self,
		view: &Arc<crate::locale::CharacterView>,
		translated: &[P],
	) -> bool {
		let reader = CharacterReader {
			view,
			terminator: self.terminator,
			ignore_case: self.ignore_case,
			raw: false,
		};
		let mut chars = Vec::new();
		let covered = translated.iter().all(|pattern| {
			ast::parse::Parser::new()
				.parse(pattern.as_ref())
				.is_ok_and(|tree| reader.covers(&tree, &mut chars))
		}) && view.name_characters(&chars, self.ignore_case);
		if covered {
			let _ = self.canonical.set(Arc::clone(view));
		}
		covered
	}

	/// The patterns of `translated` as the line's own bytes are searched for
	/// them: each `.` and negated bracket expression is a run of one to the
	/// most bytes a character has, so that a line the patterns read by
	/// character match is a line they match here, and the search that picks
	/// the lines to read skips the rest. Each character outside ASCII that the
	/// patterns hold (a byte of a character of the locale) is written as its
	/// `\x` escape, which the engine reads as that byte, and not as the UTF-8
	/// of the character of its value ([`escape_non_ascii`]). `None` where the
	/// patterns are not read by character.
	fn raw_patterns<P: AsRef<str>>(&self, translated: &[P]) -> Option<Vec<String>> {
		let view = self.canonical.get()?;
		let reader = CharacterReader {
			view,
			terminator: self.terminator,
			ignore_case: self.ignore_case,
			raw: true,
		};
		translated
			.iter()
			.map(|pattern| {
				let mut tree = ast::parse::Parser::new().parse(pattern.as_ref()).ok()?;
				reader.read(&mut tree);
				let mut written = String::with_capacity(pattern.as_ref().len() * 4);
				ast::print::Printer::new().print(&tree, &mut written).ok()?;
				Some(escape_non_ascii(written))
			})
			.collect()
	}

	/// `pattern` as the translators read it: outside a UTF-8 locale each byte
	/// is the character of its value (Latin-1); in a UTF-8 locale its UTF-8 is
	/// read as text, and each other byte as its stand-in.
	fn text(&self, pattern: &[u8]) -> String {
		if !self.utf8 {
			return pattern.iter().copied().map(char::from).collect();
		}
		let mut text = String::with_capacity(pattern.len());
		for chunk in pattern.utf8_chunks() {
			text.push_str(chunk.valid());
			text.extend(chunk.invalid().iter().map(|&byte| {
				self.stand_ins
					.and_then(|base| char::from_u32(base + u32::from(byte & 0x7F)))
					.unwrap_or(char::REPLACEMENT_CHARACTER)
			}));
		}
		text
	}

	/// The byte that `c`, a character of a [`Self::text`], stands in for.
	fn byte(&self, c: char) -> Option<u8> {
		let offset = u32::from(c).checked_sub(self.stand_ins?)?;
		u8::try_from(offset).ok().filter(|&offset| offset < 0x80).map(|offset| 0x80 | offset)
	}

	/// `translated`, a translation of a [`Self::text`] into the `regex`
	/// crate's syntax, as GNU grep reads it in the locale ([`Self::classes`]),
	/// then as [`Self::finish`] writes it.
	fn read(&self, translated: std::borrow::Cow<'_, str>) -> String {
		self.finish(self.classes(translated).into_owned())
	}

	/// The letters that `-i` takes as cases of the dotless `ı` in this locale.
	fn dotless_i(&self) -> bre::DotlessI {
		bre::DotlessI::new(self.ignore_case, self.turkic)
	}

	/// `translated` with its classes as GNU grep reads them in a UTF-8 locale:
	/// its letter classes as glibc's ([`bre::utf8_letter_classes`]) and under
	/// `-i` folding case as glibc does ([`bre::case_as_glibc`], which reads the
	/// class names first). Outside one it is left as it is.
	fn classes<'a>(&self, translated: std::borrow::Cow<'a, str>) -> std::borrow::Cow<'a, str> {
		if !self.utf8 {
			return translated;
		}
		let folded = bre::case_as_glibc(translated, self.dotless_i(), false, self.codepoint);
		bre::utf8_letter_classes(folded, self.ignore_case)
	}

	/// `translated` as [`Self::read`] reads it, with the `regex` crate's ASCII
	/// letter classes in place of glibc's: what a pattern whose glibc classes
	/// compile past [`UTF8_ALPHA_SIZE_LIMIT`] is built with.
	fn read_ascii_classes(&self, translated: std::borrow::Cow<'_, str>) -> String {
		if !self.utf8 {
			return self.finish(translated.into_owned());
		}
		self.finish(
			bre::case_as_glibc(translated, self.dotless_i(), false, self.codepoint).into_owned(),
		)
	}

	/// `pattern`, in the `regex` crate's syntax, as the matcher of this locale
	/// reads it.
	///
	/// Outside a UTF-8 locale Unicode is off, and each character outside ASCII
	/// (a byte) is written as its `\x` escape, which the `regex` crate reads as
	/// that byte: `é*` repeats its last byte and `[é]` holds either byte, as
	/// GNU grep reads them. A character after a backslash is left for the
	/// `regex` crate to refuse, as before.
	///
	/// In a UTF-8 locale a stand-in matches its byte, inside a character too.
	/// In a bracket expression it is no member, as no character is such a
	/// byte, and it ends a range as the character of its value. Without case
	/// such a range holds the characters whose upper case is in it, its other
	/// end upper-cased (`[z-\351]` is `Z` to `é`), as GNU grep reads it.
	///
	/// In a UTF-8 locale, without case, each other character also matches its
	/// [`counterparts`], and a class every case of its letters
	/// ([`ascii_letter_cases`]): there the matchers fold no case of their own,
	/// as Unicode's case folding matches more than GNU grep (`k` and the
	/// Kelvin sign).
	///
	/// In a byte locale ([`Self::bytes`]) each bracket expression, `\w` and
	/// letter holds the bytes that the locale's C library gives it
	/// ([`ByteReader`]), and a negated bracket expression where only the
	/// upper case is known leaves out the bytes outside ASCII that the table
	/// pairs with its members ([`byte_cases_of`]).
	fn finish(&self, pattern: String) -> String {
		self.write(pattern)
	}

	/// In a byte locale, the upper case of each byte, as the locale's C
	/// library gives it; `None` elsewhere.
	fn byte_upper(&self) -> Option<Box<[u8; 256]>> {
		match &self.bytes {
			Some(ByteReading::Locale(locale)) => Some(Box::new(locale.upper)),
			Some(ByteReading::Cases(upper)) => Some(upper.clone()),
			None => None,
		}
	}

	/// In a byte locale read through its C library, whether each byte is a
	/// word character; `None` elsewhere.
	fn byte_word(&self) -> Option<Box<[bool; 256]>> {
		match &self.bytes {
			Some(ByteReading::Locale(locale)) => Some(Box::new(locale.word)),
			_ => None,
		}
	}

	fn write(&self, pattern: String) -> String {
		if self.utf8 {
			if !self.ignore_case && !pattern.chars().any(|c| self.byte(c).is_some()) {
				return pattern;
			}
			let Ok(mut tree) = ast::parse::Parser::new().parse(&pattern) else {
				return pattern;
			};
			self.read_bytes(&mut tree);
			let mut written = String::with_capacity(pattern.len() * 2);
			let _ = ast::print::Printer::new().print(&tree, &mut written);
			return written;
		}
		let capacity = pattern.len() * 2;
		let through = |text: &str, read: &dyn Fn(&mut Ast)| match ast::parse::Parser::new().parse(text) {
			Ok(mut tree) => {
				read(&mut tree);
				let mut written = String::with_capacity(capacity);
				let _ = ast::print::Printer::new().print(&tree, &mut written);
				Some(written)
			},
			Err(_) => None,
		};
		// Read by character, the patterns hold ASCII, `.`, bracket expressions
		// of ASCII alone, one-byte characters of the locale outside ASCII
		// (Shift JIS's half-width kana, which stay in the view as they are)
		// and characters of more bytes, which the view names
		// ([`CharacterReader::covers`]); no class the C library reads for the
		// bytes. A character outside ASCII that is left is written as its `\x`
		// escape, as below: the engine reads a character of its value as its
		// UTF-8, where the line's byte is one.
		if let Some(view) = self.canonical.get() {
			let reader = CharacterReader {
				view,
				terminator: self.terminator,
				ignore_case: self.ignore_case,
				raw: false,
			};
			return escape_non_ascii(through(&pattern, &|tree| reader.read(tree)).unwrap_or(pattern));
		}
		let mut stepped = None;
		let pattern = match &self.bytes {
			Some(ByteReading::Locale(locale)) => {
				let reads = self.ignore_case || pattern.contains(&['[', '\\'][..]);
				if reads {
					let reader = ByteReader {
						locale,
						ignore_case: self.ignore_case,
						codepoint: self.codepoint,
						refused: &self.refused,
						terminator: self.terminator,
						steps: None,
					};
					let marked = mark_backward_ranges(&pattern);
					let text = marked.as_deref().unwrap_or(&pattern);
					if self.wants_steps() && pattern.contains('[') {
						let stepper = ByteReader { steps: Some(&self.stepped), ..reader };
						stepped = through(text, &|tree| stepper.read(tree))
							.filter(|written| !written.chars().any(is_backward_mark));
						if stepped.is_none() {
							self.stepped.borrow_mut().unread = true;
						}
					}
					match through(text, &|tree| reader.read(tree)) {
						// A range left unread stays as the `regex` crate refuses it.
						Some(written) if !written.chars().any(is_backward_mark) => written,
						// A pattern the syntax tree cannot hold is left to the
						// automaton, which folds case itself there.
						None if self.ignore_case => format!("(?i:{pattern})"),
						_ => pattern,
					}
				} else {
					pattern
				}
			},
			Some(ByteReading::Cases(upper)) if self.ignore_case => {
				through(&pattern, &|tree| byte_cases_of(upper, tree)).unwrap_or(pattern)
			},
			_ => pattern,
		};
		let written = escape_non_ascii(pattern);
		if self.wants_steps() && matches!(&self.bytes, Some(ByteReading::Locale(_))) {
			let steps = stepped.map_or_else(|| written.clone(), escape_non_ascii);
			self.stepped.borrow_mut().patterns.insert(written.clone(), steps);
		}
		written
	}

	/// Writes each stand-in of `tree`, and without case each character's
	/// counterparts, as [`Self::finish`] reads them.
	fn read_bytes(&self, tree: &mut Ast) {
		match tree {
			Ast::Literal(literal) => {
				let (span, c) = (literal.span, literal.c);
				if let Some(byte) = self.byte(c) {
					*tree = byte_literal(span, byte);
				} else if self.ignore_case {
					let literal = ast::ClassSetItem::Literal(ast::Literal::clone(literal));
					let item = with_counterparts(span, literal, c..=c, self.turkic, false);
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
			Ast::Repetition(repetition) => self.read_bytes(&mut repetition.ast),
			Ast::Group(group) => self.read_bytes(&mut group.ast),
			Ast::Alternation(alternation) => {
				alternation.asts.iter_mut().for_each(|ast| self.read_bytes(ast));
			},
			Ast::Concat(concat) => concat.asts.iter_mut().for_each(|ast| self.read_bytes(ast)),
			_ => {},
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
					*item = with_counterparts(span, item.clone(), c..=c, self.turkic, false);
				}
			},
			ast::ClassSetItem::Range(range) => {
				let (start, end) = (self.byte(range.start.c), self.byte(range.end.c));
				if start.is_none() && end.is_none() {
					if self.ignore_case {
						let (span, chars) = (range.span, range.start.c..=range.end.c);
						*item = if self.codepoint {
							with_counterparts(span, item.clone(), chars, self.turkic, true)
						} else {
							with_folds(span, item.clone(), chars)
						};
					}
					return;
				}
				let first = start.map_or(range.start.c, char::from);
				let last = end.map_or(range.end.c, char::from);
				// Where the locale orders characters by a collation table GNU reads
				// the range by it, and the engine reads it as written, here too.
				if self.ignore_case && self.codepoint {
					let low = if start.is_some() { first } else { upper(first, self.turkic) };
					let high = if end.is_some() { last } else { upper(last, self.turkic) };
					if low <= high {
						let span = range.span;
						*item = upper_case_range(span, low, high, self.turkic);
						return;
					}
				}
				range.start = char_literal(range.start.span, first);
				range.end = char_literal(range.end.span, last);
			},
			ast::ClassSetItem::Ascii(ascii) if self.ignore_case && !ascii.negated => {
				let (span, cases) = (ascii.span, ascii_letter_cases(&ascii.kind, self.turkic));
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

/// The bytes outside ASCII with the upper case that `upper` gives `c`, as
/// characters of their value: the cases GNU grep takes for `c` under `-i` in a
/// single-byte locale that the matcher's own folding, which reaches ASCII
/// alone, does not. None where `c` is no byte.
fn byte_cases_outside_ascii(upper: &[u8; 256], c: char) -> Vec<char> {
	let Ok(byte) = u8::try_from(u32::from(c)) else {
		return Vec::new();
	};
	(0x80..=0xFFu8)
		.filter(|&other| other != byte && upper[usize::from(other)] == upper[usize::from(byte)])
		.map(char::from)
		.collect()
}

/// Writes into each negated bracket expression of `tree` the bytes outside
/// ASCII that `upper` pairs with its members ([`byte_cases_outside_ascii`]):
/// in tr_TR.ISO-8859-9 `[^i]` also leaves out `0xDD` (`İ`), as in GNU grep.
/// Only a negated expression holds fewer bytes by this; the rest of `tree` is
/// left to the matcher's folding.
fn byte_cases_of(upper: &[u8; 256], tree: &mut Ast) {
	match tree {
		Ast::ClassBracketed(class) if class.negated => byte_cases_of_set(upper, &mut class.kind),
		Ast::Repetition(repetition) => byte_cases_of(upper, &mut repetition.ast),
		Ast::Group(group) => byte_cases_of(upper, &mut group.ast),
		Ast::Alternation(alternation) => {
			alternation.asts.iter_mut().for_each(|ast| byte_cases_of(upper, ast));
		},
		Ast::Concat(concat) => concat.asts.iter_mut().for_each(|ast| byte_cases_of(upper, ast)),
		_ => {},
	}
}

fn byte_cases_of_set(upper: &[u8; 256], set: &mut ast::ClassSet) {
	match set {
		ast::ClassSet::Item(item) => byte_cases_of_item(upper, item),
		ast::ClassSet::BinaryOp(op) => {
			byte_cases_of_set(upper, &mut op.lhs);
			byte_cases_of_set(upper, &mut op.rhs);
		},
	}
}

fn byte_cases_of_item(upper: &[u8; 256], item: &mut ast::ClassSetItem) {
	match item {
		ast::ClassSetItem::Literal(literal) if matches!(literal.kind, ast::LiteralKind::Verbatim) => {
			let (span, others) = (literal.span, byte_cases_outside_ascii(upper, literal.c));
			if !others.is_empty() {
				let mut items = vec![item.clone()];
				items.extend(others.into_iter().map(|c| {
					ast::ClassSetItem::Literal(ast::Literal { span, kind: ast::LiteralKind::Verbatim, c })
				}));
				*item = ast::ClassSetItem::Union(ast::ClassSetUnion { span, items });
			}
		},
		ast::ClassSetItem::Bracketed(class) => byte_cases_of_set(upper, &mut class.kind),
		ast::ClassSetItem::Union(union) => {
			union.items.iter_mut().for_each(|item| byte_cases_of_item(upper, item));
		},
		_ => {},
	}
}

/// The bytes of a byte locale that a pattern's part holds, by value.
type HeldBytes = [bool; 256];

/// Where a range that runs backwards by value is written for the `regex`
/// crate (see [`mark_backward_ranges`]): its start in the first block of the
/// private-use plane 16 and its end in the second, so that it parses. A byte
/// locale reads each byte of a pattern as a character no higher than U+FF, so
/// no pattern holds such a character.
const BACKWARD_START: u32 = 0x10_E000;
const BACKWARD_END: u32 = 0x10_F000;

/// Whether `c` is a character [`mark_backward_ranges`] wrote.
fn is_backward_mark(c: char) -> bool {
	let c = u32::from(c);
	(BACKWARD_START..BACKWARD_START + 0x100).contains(&c)
		|| (BACKWARD_END..BACKWARD_END + 0x100).contains(&c)
}

/// `pattern`, in the `regex` crate's syntax, with each range of two plain
/// characters whose end is before its start (`[¤-z]`), which the `regex`
/// crate refuses to parse, written with marks for the bytes of its ends (see
/// [`backward_range_ends`]): a byte locale orders such a range by its
/// collation, as GNU grep does. `None` where no range was written so, or
/// where the pattern does not parse for another reason.
fn mark_backward_ranges(pattern: &str) -> Option<String> {
	/// One end of a range: a character, or an escaped punctuation character
	/// (`\\` for a backslash, which a bracket expression holds as itself).
	fn range_end(chars: &mut std::str::Chars<'_>) -> Option<char> {
		match chars.next()? {
			'\\' => chars.next().filter(char::is_ascii_punctuation),
			c => Some(c),
		}
	}

	let mut text = pattern.to_owned();
	let mut marked = false;
	loop {
		let error = match ast::parse::Parser::new().parse(&text) {
			Ok(_) => return marked.then_some(text),
			Err(error) => error,
		};
		if !matches!(error.kind(), ast::ErrorKind::ClassRangeInvalid) {
			return None;
		}
		let span = error.span().start.offset..error.span().end.offset;
		let mut range = text.get(span.clone())?.chars();
		let (Some(low), Some('-'), Some(high), None) =
			(range_end(&mut range), range.next(), range_end(&mut range), range.next())
		else {
			return None;
		};
		let low = char::from_u32(BACKWARD_START + u32::from(u8::try_from(u32::from(low)).ok()?))?;
		let high = char::from_u32(BACKWARD_END + u32::from(u8::try_from(u32::from(high)).ok()?))?;
		text.replace_range(span, &format!("{low}-{high}"));
		marked = true;
	}
}

/// The bytes at the ends of a range that [`mark_backward_ranges`] wrote.
fn backward_range_ends(range: &ast::ClassSetRange) -> Option<(u8, u8)> {
	let start = u32::from(range.start.c).checked_sub(BACKWARD_START)?;
	let end = u32::from(range.end.c).checked_sub(BACKWARD_END)?;
	Some((u8::try_from(start).ok()?, u8::try_from(end).ok()?))
}

/// Reads a pattern, the `regex` crate's syntax of it, as GNU grep reads it in
/// a byte locale, from the locale's C library: a bracket expression holds what
/// the C library's regex says it holds, a `\w` the word characters, and a
/// letter, under `-i`, each byte with its upper case. The matcher folds none
/// of its own and reads no class or range of its own.
struct ByteReader<'l> {
	locale:      &'l crate::locale::ByteLocale,
	ignore_case: bool,
	/// Whether the locale orders bytes by their value (its `LC_COLLATE` is C or
	/// POSIX). GNU grep reads a range by value then, with the cases of its
	/// members under `-i`; elsewhere it gives the range to the C library's
	/// regex, whose collation sequence is not the bytes' order.
	codepoint:   bool,
	/// Set where the C library refuses a range, as it refuses it to GNU grep:
	/// `Invalid range end`.
	refused:     &'l std::cell::Cell<bool>,
	/// The byte that ends a line, which a line does not hold: the newline, or
	/// the NUL under `-z`.
	terminator: u8,
	/// Set for the reading that gives each bracket expression of a multibyte
	/// locale a step that asks the C library about the characters of more than
	/// one byte it holds ([`Self::stepped`]): what it kept of them.
	steps: Option<&'l std::cell::RefCell<SteppedReading>>,
}

/// The text, in POSIX's syntax, of a bracket expression that holds literals,
/// ASCII ranges and named classes only, negated or not: what the C library is
/// asked of. A literal beyond ASCII is a byte of a character of the locale, and
/// is written in the order the pattern has it, so that the library reads the
/// character. `None` for any other.
fn posix_bracket(class: &ast::ClassBracketed) -> Option<Vec<u8>> {
	use ast::ClassAsciiKind as Kind;

	let ast::ClassSet::Item(item) = &class.kind else {
		return None;
	};
	let items = match item {
		ast::ClassSetItem::Union(union) => union.items.as_slice(),
		item => std::slice::from_ref(item),
	};
	let end = |text: &mut Vec<u8>, c: char| -> Option<()> {
		let byte = u8::try_from(u32::from(c)).ok().filter(u8::is_ascii)?;
		if matches!(byte, b'^' | b']' | b'-' | b'[') {
			text.extend_from_slice(b"[.");
			text.push(byte);
			text.extend_from_slice(b".]");
		} else {
			text.push(byte);
		}
		Some(())
	};
	let mut text = vec![b'['];
	if class.negated {
		text.push(b'^');
	}
	for item in items {
		match item {
			ast::ClassSetItem::Literal(literal) => match u8::try_from(u32::from(literal.c)) {
				Ok(byte) if !byte.is_ascii() => text.push(byte),
				_ => end(&mut text, literal.c)?,
			},
			ast::ClassSetItem::Range(range) => {
				end(&mut text, range.start.c)?;
				text.push(b'-');
				end(&mut text, range.end.c)?;
			},
			ast::ClassSetItem::Ascii(ascii) if !ascii.negated => {
				let name = match ascii.kind {
					Kind::Alnum => "alnum",
					Kind::Alpha => "alpha",
					Kind::Blank => "blank",
					Kind::Cntrl => "cntrl",
					Kind::Digit => "digit",
					Kind::Graph => "graph",
					Kind::Lower => "lower",
					Kind::Print => "print",
					Kind::Punct => "punct",
					Kind::Space => "space",
					Kind::Upper => "upper",
					Kind::Xdigit => "xdigit",
					Kind::Ascii | Kind::Word => return None,
				};
				text.extend_from_slice(format!("[:{name}:]").as_bytes());
			},
			_ => return None,
		}
	}
	text.push(b']');
	Some(text)
}

/// The ends of `range` where both are ASCII digits and the range runs forwards.
fn digit_range(range: &ast::ClassSetRange) -> Option<(u8, u8)> {
	let digit = |c: char| u8::try_from(c).ok().filter(u8::is_ascii_digit);
	let (first, last) = (digit(range.start.c)?, digit(range.end.c)?);
	(first <= last).then_some((first, last))
}

impl ByteReader<'_> {
	/// Writes the bytes of each part of `tree` that the locale reads.
	fn read(&self, tree: &mut Ast) {
		let span = *tree.span();
		let set = match tree {
			// A back-reference's NUL stays one ([`name_back_references`]).
			Ast::Literal(literal) if self.ignore_case && literal.c != '\0' => {
				self.case_set(literal.c)
			},
			Ast::ClassBracketed(class) => match self.steps {
				None => self.bracket_set(class),
				Some(steps) => {
					let set = self.bracket_set(class);
					match set.as_ref().and_then(|set| self.stepped(span, class, set, steps)) {
						Some(group) => {
							*tree = group;
							return;
						},
						None => {
							steps.borrow_mut().unread = true;
							set
						},
					}
				},
			},
			Ast::ClassPerl(perl) => self.perl_set(perl),
			Ast::Repetition(repetition) => {
				self.read(&mut repetition.ast);
				None
			},
			Ast::Group(group) => {
				self.read(&mut group.ast);
				None
			},
			Ast::Alternation(alternation) => {
				alternation.asts.iter_mut().for_each(|ast| self.read(ast));
				None
			},
			Ast::Concat(concat) => {
				concat.asts.iter_mut().for_each(|ast| self.read(ast));
				None
			},
			_ => None,
		};
		if let Some(set) = set {
			*tree = bytes_class(span, &set);
		}
	}

	/// A bracket expression of a multibyte locale as a search with a word check
	/// reads it by characters: the bytes it holds that are characters of their
	/// own (`set`, which for a negated one counts every byte but a line's
	/// terminator, the lead bytes of longer characters too), or, for each length
	/// a character of the locale may have, a step that holds where a character
	/// of that length starts and the C library says the bracket holds it
	/// ([`Steps`]), then that many bytes. `None` where the bracket holds what
	/// the library is not asked of.
	fn stepped(
		&self,
		span: ast::Span,
		class: &ast::ClassBracketed,
		set: &HeldBytes,
		steps: &std::cell::RefCell<SteppedReading>,
	) -> Option<Ast> {
		let text = posix_bracket(class)?;
		let mut lone = self.lone_members(class).unwrap_or(*set);
		for (held, alone) in lone.iter_mut().zip(self.locale.lone_characters()) {
			*held &= alone;
		}
		let longest = self.locale.max_character_bytes().min(crate::locale::MEMBER_KEY_BYTES);
		let mut kept = steps.borrow_mut();
		let number = kept.brackets.len();
		let mut alternatives = vec![bytes_class(span, &lone)];
		for length in 2..=longest {
			let step = format!("(?P<{MEMBER_STEP}{number}_{length}>)(?s:.{{{length}}})");
			alternatives.push(ast::parse::Parser::new().parse(&step).ok()?);
		}
		kept.brackets.push(crate::locale::Bracket { text, ignore_case: self.ignore_case });
		Some(Ast::group(ast::Group {
			span,
			kind: ast::GroupKind::NonCapturing(ast::Flags { span, items: Vec::new() }),
			ast: Box::new(Ast::alternation(ast::Alternation { span, asts: alternatives })),
		}))
	}

	/// The bytes the members of `class` hold that are characters of one byte:
	/// the bracket without the literals that write a character of more bytes
	/// (the library's step holds those). `None` where it has no such literal.
	fn lone_members(&self, class: &ast::ClassBracketed) -> Option<HeldBytes> {
		let ast::ClassSet::Item(item) = &class.kind else {
			return None;
		};
		let members = match item {
			ast::ClassSetItem::Union(union) => union.items.as_slice(),
			item => std::slice::from_ref(item),
		};
		let byte = |item: &ast::ClassSetItem| match item {
			ast::ClassSetItem::Literal(literal) => u8::try_from(u32::from(literal.c)).ok(),
			_ => None,
		};
		let mut multibyte = vec![false; members.len()];
		let mut at = 0;
		while at < members.len() {
			let mut end = at;
			let mut bytes = Vec::new();
			while let Some(b) = members.get(end).and_then(byte) {
				bytes.push(b);
				end += 1;
			}
			if end == at {
				at += 1;
				continue;
			}
			let mut from = 0;
			while from < bytes.len() {
				let length = self.locale.character_length(&bytes[from..]).clamp(1, bytes.len() - from);
				if length > 1 {
					multibyte[at + from..at + from + length].fill(true);
				}
				from += length;
			}
			at = end;
		}
		if !multibyte.contains(&true) {
			return None;
		}
		let items: Vec<ast::ClassSetItem> = members
			.iter()
			.zip(&multibyte)
			.filter(|&(_, &skip)| !skip)
			.map(|(item, _)| item.clone())
			.collect();
		let span = class.span;
		let reduced = ast::ClassBracketed {
			span,
			negated: class.negated,
			kind: ast::ClassSet::Item(ast::ClassSetItem::Union(ast::ClassSetUnion { span, items })),
		};
		self.bracket_set(&reduced)
	}

	/// The bytes with the upper case of `c`, where there is more than `c`.
	fn case_set(&self, c: char) -> Option<HeldBytes> {
		let byte = u8::try_from(u32::from(c)).ok()?;
		let set = self.cases_of(&{
			let mut only = [false; 256];
			only[usize::from(byte)] = byte != self.terminator;
			only
		});
		(set.iter().filter(|&&held| held).count() > 1).then_some(set)
	}

	/// `set` with every byte that has the upper case of one of its bytes.
	fn cases_of(&self, set: &HeldBytes) -> HeldBytes {
		let mut cases = [false; 256];
		for byte in (0..256).filter(|&byte| set[byte]) {
			cases[self.locale.upper[byte] as usize] = true;
		}
		let mut all = *set;
		for byte in (0..256).filter(|&byte| byte != usize::from(self.terminator)) {
			all[byte] |= cases[self.locale.upper[byte] as usize];
		}
		all
	}

	/// The bytes of a bracket expression, its negation applied; `None` where a
	/// member is not one the locale reads (a set operation of the `regex`
	/// crate, or what the C library does not give).
	fn bracket_set(&self, class: &ast::ClassBracketed) -> Option<HeldBytes> {
		let ast::ClassSet::Item(item) = &class.kind else {
			return None;
		};
		let members = match item {
			ast::ClassSetItem::Union(union) => union.items.as_slice(),
			item => std::slice::from_ref(item),
		};
		// GNU grep reads a range of ASCII digits by value, whatever the collation
		// says of `²`, in a bracket expression that is not negated and holds no
		// other kind of range: `[0-9_]` and `[0-9[:alpha:]]` hold no `0xB2`, where
		// `[^0-9]` and `[0-9a-f]` read it by collation.
		let by_value = !class.negated
			&& members.iter().all(|member| match member {
				ast::ClassSetItem::Range(range) => digit_range(range).is_some(),
				_ => true,
			});
		let mut set = [false; 256];
		for member in members {
			let held = match member {
				ast::ClassSetItem::Range(range) if by_value => {
					let (first, last) = digit_range(range)?;
					let mut held = [false; 256];
					held[usize::from(first)..=usize::from(last)].fill(true);
					held
				},
				_ => self.item_set(member)?,
			};
			set.iter_mut().zip(held).for_each(|(slot, held)| *slot |= held);
		}
		Some(if class.negated { complement(set, self.terminator) } else { set })
	}

	/// The bytes a member of a bracket expression holds: a byte with its cases
	/// under `-i`, or what the C library's regex says of a range or a class.
	fn item_set(&self, item: &ast::ClassSetItem) -> Option<HeldBytes> {
		use crate::locale::ListedBytes;

		let byte = |literal: &ast::Literal| u8::try_from(u32::from(literal.c)).ok();
		let listed = |list: &[u8]| match self.locale.list_bytes(list, self.ignore_case, self.terminator) {
			ListedBytes::Bytes(set) => Some(set),
			ListedBytes::InvalidRange => {
				self.refused.set(true);
				None
			},
			ListedBytes::Unread => None,
		};
		match item {
			ast::ClassSetItem::Empty(_) => Some([false; 256]),
			ast::ClassSetItem::Literal(literal) => {
				let byte = byte(literal)?;
				let mut set =
					self.case_set(literal.c).filter(|_| self.ignore_case).unwrap_or([false; 256]);
				set[usize::from(byte)] = byte != self.terminator;
				Some(set)
			},
			ast::ClassSetItem::Range(range) => {
				let (first, last) = match backward_range_ends(range) {
					Some(ends) => ends,
					None => (byte(&range.start)?, byte(&range.end)?),
				};
				let mut text = vec![b'['];
				for (n, end) in [first, last].into_iter().enumerate() {
					if n == 1 {
						text.push(b'-');
					}
					if matches!(end, b'^' | b']' | b'-' | b'[') {
						text.extend_from_slice(b"[.");
						text.push(end);
						text.extend_from_slice(b".]");
					} else {
						text.push(end);
					}
				}
				text.push(b']');
				if self.codepoint {
					// Without `-i` an end before the start by value is "Invalid range
					// end"; under `-i` the C library says it, which folds the ends by
					// the locale's table first (`[a-A]` holds nothing there, `[f-D]`
					// and `[Z-a]` are refused).
					let refused = if self.ignore_case {
						self.locale.refuses_range(&text, false, true)
					} else {
						first > last
					};
					if refused {
						self.refused.set(true);
						return None;
					}
					let mut set = [false; 256];
					for byte in (first..=last).filter(|&byte| byte != self.terminator) {
						set[usize::from(byte)] = true;
					}
					return Some(if self.ignore_case { self.cases_of(&set) } else { set });
				}
				// GNU grep gives the range to the C library with its case flag, which
				// refuses a range whose ends fold backwards (`[a-\xff]` under `-i`).
				listed(&text)
			},
			ast::ClassSetItem::Ascii(ascii) => {
				use ast::ClassAsciiKind as Kind;

				let name = match ascii.kind {
					Kind::Alnum => "alnum",
					Kind::Alpha => "alpha",
					Kind::Blank => "blank",
					Kind::Cntrl => "cntrl",
					Kind::Digit => "digit",
					Kind::Graph => "graph",
					Kind::Lower => "lower",
					Kind::Print => "print",
					Kind::Punct => "punct",
					Kind::Space => "space",
					Kind::Upper => "upper",
					Kind::Xdigit => "xdigit",
					Kind::Ascii | Kind::Word => return None,
				};
				let set = listed(format!("[[:{name}:]]").as_bytes())?;
				Some(if ascii.negated { complement(set, self.terminator) } else { set })
			},
			ast::ClassSetItem::Perl(perl) => self.perl_set(perl),
			ast::ClassSetItem::Bracketed(class) => self.bracket_set(class),
			ast::ClassSetItem::Union(union) => {
				let mut set = [false; 256];
				for member in &union.items {
					let held = self.item_set(member)?;
					set.iter_mut().zip(held).for_each(|(slot, held)| *slot |= held);
				}
				Some(set)
			},
			ast::ClassSetItem::Unicode(_) => None,
		}
	}

	/// The bytes of `\w`, `\s` or `\d`, or their negation, in the locale.
	fn perl_set(&self, perl: &ast::ClassPerl) -> Option<HeldBytes> {
		use crate::locale::ListedBytes;

		let class = |list: &[u8]| match self.locale.list_bytes(list, false, self.terminator) {
			ListedBytes::Bytes(set) => Some(set),
			_ => None,
		};
		let set = match perl.kind {
			ast::ClassPerlKind::Word => self.locale.word,
			ast::ClassPerlKind::Space => class(b"[[:space:]]")?,
			ast::ClassPerlKind::Digit => class(b"[[:digit:]]")?,
		};
		Some(if perl.negated { complement(set, self.terminator) } else { set })
	}
}

/// Every byte of a line that `set` lacks: a line holds no `terminator`.
fn complement(set: HeldBytes, terminator: u8) -> HeldBytes {
	let mut other = set.map(|held| !held);
	other[usize::from(terminator)] = false;
	other
}

/// The bracket expression that holds the bytes of `set`, each written as its
/// `\x` escape.
fn bytes_class(span: ast::Span, set: &HeldBytes) -> Ast {
	let byte = |byte: usize| ast::Literal {
		span,
		kind: ast::LiteralKind::HexFixed(ast::HexLiteralKind::X),
		c: char::from(u8::try_from(byte).unwrap_or(0)),
	};
	let mut items = Vec::new();
	let mut next = 0;
	while next < 256 {
		if !set[next] {
			next += 1;
			continue;
		}
		let first = next;
		while next + 1 < 256 && set[next + 1] {
			next += 1;
		}
		items.push(if first == next {
			ast::ClassSetItem::Literal(byte(first))
		} else {
			ast::ClassSetItem::Range(ast::ClassSetRange { span, start: byte(first), end: byte(next) })
		});
		next += 1;
	}
	// No byte at all: the negation of every one.
	let (negated, kind) = match items.len() {
		0 => (
			true,
			ast::ClassSetItem::Range(ast::ClassSetRange { span, start: byte(0), end: byte(255) }),
		),
		1 => (false, items.remove(0)),
		_ => (false, ast::ClassSetItem::Union(ast::ClassSetUnion { span, items })),
	};
	Ast::class_bracketed(ast::ClassBracketed { span, negated, kind: ast::ClassSet::Item(kind) })
}

/// Reads a pattern, the `regex` crate's syntax of it, by character in a
/// multibyte locale that is not UTF-8, as GNU grep reads it: `.` is one
/// character of the line, and a negated bracket expression is one character
/// that is none of its members, where the byte regex would take one byte,
/// any byte of a character, or a byte that is no character. The characters
/// are those of a [`crate::locale::CharacterView`], which the matcher reads
/// each line through ([`RustMatcher::view`]).
struct CharacterReader<'v> {
	view:       &'v crate::locale::CharacterView,
	/// The byte that ends a line, which a negated bracket expression never
	/// holds.
	terminator: u8,
	/// `-i`: a letter of ASCII is itself and its other case.
	ignore_case: bool,
	/// Whether to write each character as a run of the line's own bytes
	/// ([`crate::locale::CharacterView::raw_forms`]), for the search that
	/// picks the lines to read, and not as the view's.
	raw: bool,
}

impl CharacterReader<'_> {
	/// Whether `tree` holds only what [`Self::read`] reads, and a view leaves as
	/// it is: ASCII characters, characters of the locale that are literals
	/// (whole, in a run of literals; each is pushed to `chars`, for the view to
	/// name), `.`, bracket expressions of ASCII characters alone (as written,
	/// or negated), groups, repetitions of what the view holds as one
	/// character, alternations and the anchors of a line and the word edges
	/// (`\<`, `\>`, `\b`, `\B`), with each letter's other case under `-i`. A
	/// class or a range reads the bytes the C library says of one byte alone,
	/// which the view does not hold for the characters of more bytes. A word
	/// edge is read by [`ByteWords`] as `-w`'s are, from the classes of the
	/// line's own characters.
	fn covers(&self, tree: &Ast, chars: &mut Vec<Vec<u8>>) -> bool {
		match tree {
			Ast::Empty(_) | Ast::Dot(_) => true,
			// A byte of a character of its own (outside ASCII, one of Shift JIS's
			// half-width kana) stays what it is in the view.
			Ast::Literal(literal) => {
				literal.c.is_ascii()
					|| u8::try_from(u32::from(literal.c))
						.is_ok_and(|byte| self.view.character_len(&[byte]) == Some(1))
			},
			Ast::Assertion(assertion) => matches!(
				assertion.kind,
				ast::AssertionKind::StartLine
					| ast::AssertionKind::EndLine
					| ast::AssertionKind::StartText
					| ast::AssertionKind::EndText
					| ast::AssertionKind::WordBoundary
					| ast::AssertionKind::NotWordBoundary
					| ast::AssertionKind::WordBoundaryStart
					| ast::AssertionKind::WordBoundaryEnd
					| ast::AssertionKind::WordBoundaryStartAngle
					| ast::AssertionKind::WordBoundaryEndAngle
					| ast::AssertionKind::WordBoundaryStartHalf
					| ast::AssertionKind::WordBoundaryEndHalf
			),
			Ast::ClassBracketed(class) => Self::members(&class.kind).is_some(),
			Ast::Repetition(repetition) => self.covers(&repetition.ast, chars),
			Ast::Group(group) => {
				let plain = match &group.kind {
					ast::GroupKind::CaptureIndex(_) => true,
					ast::GroupKind::NonCapturing(flags) => flags.items.is_empty(),
					ast::GroupKind::CaptureName { .. } => false,
				};
				plain && self.covers(&group.ast, chars)
			},
			Ast::Alternation(alternation) => alternation.asts.iter().all(|ast| self.covers(ast, chars)),
			Ast::Concat(concat) => {
				let mut at = 0;
				while at < concat.asts.len() {
					if let Some((bytes, count)) = self.character_at(&concat.asts[at..]) {
						chars.push(bytes);
						at += count;
					} else if self.covers(&concat.asts[at], chars) {
						at += 1;
					} else {
						return false;
					}
				}
				true
			},
			_ => false,
		}
	}

	/// The character of more than one byte that the literals at the start of
	/// `asts` spell, with how many of them it takes: the literals begin with a
	/// byte outside ASCII, and the bytes of the literals are a whole character
	/// of the locale (its trail bytes may be ASCII's). `None` otherwise.
	fn character_at(&self, asts: &[Ast]) -> Option<(Vec<u8>, usize)> {
		let mut bytes = Vec::with_capacity(4);
		for ast in asts.iter().take(4) {
			let Ast::Literal(literal) = ast else { break };
			let Ok(byte) = u8::try_from(u32::from(literal.c)) else { break };
			bytes.push(byte);
		}
		if bytes.first().is_none_or(u8::is_ascii) {
			return None;
		}
		let length = self.view.character_len(&bytes).filter(|&length| length >= 2)?;
		bytes.truncate(length);
		Some((bytes, length))
	}

	/// The bytes of the members of a bracket expression that holds ASCII
	/// characters alone; `None` where it holds a range, a class or another
	/// character.
	fn members(set: &ast::ClassSet) -> Option<Vec<u8>> {
		fn collect(item: &ast::ClassSetItem, bytes: &mut Vec<u8>) -> bool {
			match item {
				ast::ClassSetItem::Empty(_) => true,
				ast::ClassSetItem::Literal(literal) if literal.c.is_ascii() => {
					bytes.push(u8::try_from(literal.c).unwrap_or_default());
					true
				},
				ast::ClassSetItem::Union(union) => union.items.iter().all(|item| collect(item, bytes)),
				_ => false,
			}
		}
		let ast::ClassSet::Item(item) = set else {
			return None;
		};
		let mut bytes = Vec::new();
		collect(item, &mut bytes).then_some(bytes)
	}

	/// Writes each `.` and negated bracket expression of `tree` as one
	/// character of the view.
	fn read(&self, tree: &mut Ast) {
		match tree {
			Ast::Dot(_) => self.character(tree, &[b'\n'], b'\n'),
			Ast::Literal(literal) if self.ignore_case && literal.c.is_ascii_alphabetic() => {
				let bytes = self.cased(u8::try_from(literal.c).unwrap_or_default());
				self.members_as_class(tree, &bytes);
			},
			Ast::ClassBracketed(class) if class.negated => {
				let mut without: Vec<u8> = Self::members(&class.kind)
					.unwrap_or_default()
					.into_iter()
					.flat_map(|byte| self.cased(byte))
					.collect();
				without.push(self.terminator);
				self.character(tree, &without, self.terminator);
			},
			Ast::ClassBracketed(class) if self.ignore_case => {
				let bytes: Vec<u8> = Self::members(&class.kind)
					.unwrap_or_default()
					.into_iter()
					.flat_map(|byte| self.cased(byte))
					.collect();
				self.members_as_class(tree, &bytes);
			},
			Ast::Repetition(repetition) => self.read(&mut repetition.ast),
			Ast::Group(group) => self.read(&mut group.ast),
			Ast::Alternation(alternation) => {
				alternation.asts.iter_mut().for_each(|ast| self.read(ast));
			},
			Ast::Concat(concat) if !self.raw => {
				// A character of the locale that the patterns hold as literals is
				// written as the view writes it, by its own mark.
				let mut queue: std::collections::VecDeque<Ast> =
					std::mem::take(&mut concat.asts).into();
				let mut asts = Vec::with_capacity(queue.len());
				while !queue.is_empty() {
					if let Some((bytes, count)) = self.character_at(queue.make_contiguous())
						&& let Some(form) = self.view.named_form(&bytes)
						&& let Ok(form) = ast::parse::Parser::new().parse(&form)
					{
						queue.drain(..count);
						asts.push(form);
					} else if let Some(mut ast) = queue.pop_front() {
						self.read(&mut ast);
						asts.push(ast);
					}
				}
				concat.asts = asts;
			},
			Ast::Concat(concat) => concat.asts.iter_mut().for_each(|ast| self.read(ast)),
			_ => {},
		}
	}

	/// `byte` and, under `-i`, the other case of an ASCII letter.
	fn cased(&self, byte: u8) -> Vec<u8> {
		let other = match byte {
			b'a'..=b'z' if self.ignore_case => Some(byte.to_ascii_uppercase()),
			b'A'..=b'Z' if self.ignore_case => Some(byte.to_ascii_lowercase()),
			_ => None,
		};
		std::iter::once(byte).chain(other).collect()
	}

	/// Writes `tree` as the bracket expression that holds `bytes`, each
	/// written as its escape; left as it is where there is none.
	fn members_as_class(&self, tree: &mut Ast, bytes: &[u8]) {
		use std::fmt::Write as _;

		if bytes.is_empty() {
			return;
		}
		let mut text = String::from("[");
		for byte in bytes {
			let _ = write!(text, r"\x{byte:02X}");
		}
		text.push(']');
		if let Ok(class) = ast::parse::Parser::new().parse(&text) {
			*tree = class;
		}
	}

	/// Writes `tree` as one character of the view that is none of the bytes
	/// `without`, or as a run of bytes of the line that is none of `end`.
	fn character(&self, tree: &mut Ast, without: &[u8], end: u8) {
		let text = if self.raw { self.view.raw_forms(end) } else { self.view.forms(without) };
		if let Ok(forms) = ast::parse::Parser::new().parse(&text) {
			*tree = forms;
		}
	}
}

/// `c`'s upper case in a UTF-8 locale, as GNU grep 3.11 reads it on glibc
/// 2.41: Unicode 16.0's simple upper-case mapping ([`UPPER_RUNS`]), or `c`
/// where it has none, and in a locale with Turkish case rules (`turkic`) `İ`
/// for `i`. `char::to_uppercase` would not do: it follows the toolchain's
/// newer Unicode, and its full mappings make `ß` two characters where the
/// locale keeps it, and `ᾀ` two where the locale gives `ᾈ`.
fn upper(c: char, turkic: bool) -> char {
	if turkic && c == 'i' { 'İ' } else { mapped(&UPPER_RUNS, c) }
}

/// `c`'s lower case in a UTF-8 locale, as [`upper`] gives its upper case:
/// Unicode 16.0's simple lower-case mapping ([`LOWER_RUNS`]), or `c`, and in a
/// locale with Turkish case rules `ı` for `I`.
fn lower(c: char, turkic: bool) -> char {
	if turkic && c == 'I' { 'ı' } else { mapped(&LOWER_RUNS, c) }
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
fn upper_case_range(span: ast::Span, low: char, high: char, turkic: bool) -> ast::ClassSetItem {
	let range = u32::from(low)..=u32::from(high);
	let holds = |c: char| range.contains(&u32::from(c));
	// Such a character is in the range, or is the lower case of a character
	// in it, or an unpaired lower-case letter (`UNPAIRED_LOWER`).
	let members: Vec<char> = range
		.clone()
		.filter_map(char::from_u32)
		.flat_map(|c| {
			let lowered = lower(c, turkic);
			[holds(upper(c, turkic)).then_some(c), (lowered != c && upper(lowered, turkic) == c).then_some(lowered)]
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
/// not match it. With Turkish case rules (`turkic`) `i` and `İ` match each
/// other and `I` and `ı` do, and no other pair of them.
fn counterparts(c: char, turkic: bool) -> impl Iterator<Item = char> {
	let up = upper(c, turkic);
	let low = lower(up, turkic);
	let pair = (low != up && upper(low, turkic) == up).then_some(low);
	let unpaired =
		UNPAIRED_LOWER.iter().filter(move |&&(_, of)| of == up).map(|&(letter, _)| letter);
	std::iter::once(up).chain(pair).chain(unpaired).filter(move |&other| other != c)
}

/// The characters that a member `c` of a bracket expression matches without
/// case: its [`counterparts`], except that, for the end or an inner letter of
/// a range (`range`) with Turkish case rules (`turkic`), the four letters of
/// `i` keep to the pairing of Unicode's simple case folding, `i` with `I` and
/// no `ı` or `İ`, as GNU grep reads a range there by its collation, which
/// none of those cases follow.
fn member_counterparts(c: char, turkic: bool, range: bool) -> impl Iterator<Item = char> {
	let folded = match (turkic && range, c) {
		(true, 'i') => Some(Some('I')),
		(true, 'I') => Some(Some('i')),
		(true, 'ı' | 'İ') => Some(None),
		_ => None,
	};
	folded
		.into_iter()
		.flatten()
		.chain(counterparts(c, turkic).filter(move |_| folded.is_none()))
}

/// `item`, a member of a bracket expression that holds the characters
/// `chars` (the ends of a range where `range` says so), with the
/// [`counterparts`] of each beside it.
fn with_counterparts(
	span: ast::Span,
	item: ast::ClassSetItem,
	chars: RangeInclusive<char>,
	turkic: bool,
	range: bool,
) -> ast::ClassSetItem {
	let others: Vec<char> = chars
		.clone()
		.flat_map(|c| member_counterparts(c, turkic, range))
		.filter(|c| !chars.contains(c))
		.collect();
	if others.is_empty() {
		return item;
	}
	let mut items = vec![item];
	items.extend(class_items(span, others));
	ast::ClassSetItem::Union(ast::ClassSetUnion { span, items })
}

/// `item`, a range of a bracket expression that holds the characters `chars`,
/// with their Unicode simple case folding beside it, as the `regex` crate
/// folds a range: where the locale does not order characters by code point,
/// GNU grep reads a range by its collation order, and this is the reading
/// kept.
fn with_folds(
	span: ast::Span,
	item: ast::ClassSetItem,
	chars: RangeInclusive<char>,
) -> ast::ClassSetItem {
	let mut folded =
		hir::ClassUnicode::new([hir::ClassUnicodeRange::new(*chars.start(), *chars.end())]);
	folded.case_fold_simple();
	let others: Vec<char> = folded
		.iter()
		.flat_map(|range| range.start()..=range.end())
		.filter(|c| !chars.contains(c))
		.collect();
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
fn ascii_letter_cases(kind: &ast::ClassAsciiKind, turkic: bool) -> Vec<char> {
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
		.chain(letters.iter().copied().flat_map(|c| counterparts(c, turkic)))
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

/// `pattern`'s bytes in PCRE2's syntax for a matcher without UTF (outside a
/// UTF-8 locale), where PCRE2 reads each byte as a character: the builder
/// takes text, so each byte outside ASCII is written `\x{..}`. A byte after a
/// backslash is itself; the byte after `\c` is its operand, kept for PCRE2 to
/// refuse; and in `\Q…\E` the quoting stops around the escape.
fn perl_bytes(pattern: &[u8]) -> String {
	use std::fmt::Write as _;

	let mut written = String::with_capacity(pattern.len() * 2);
	let mut quoted = false;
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

/// `pattern`, a `-P` pattern, read as GNU grep 3.11 built against PCRE2 10.43
/// or later reads it in a UTF-8 locale (`utf8`): PCRE2 runs with its Unicode
/// properties there, and `\d` holds the ASCII digits alone
/// (`PCRE2_EXTRA_ASCII_BSD`, the option `(?aD)` sets), so `٣` is no `\d` while
/// `\p{Nd}` holds it.
///
/// GNU grep sets that option on the compile context. `grep-pcre2` and the
/// `pcre2` crate have no setter for it, and `grep-pcre2` writes the start of
/// the pattern string, so the option is written inline, at the start of each
/// pattern's group. A pattern whose own `)` closes that group takes what
/// follows out of its scope: `printf '٣\n' | grep -Pcw 'x)|(\d'` counts 1
/// here, as before this option, where GNU grep counts 0.
fn perl_ascii_digits(pattern: &str, utf8: bool) -> std::borrow::Cow<'_, str> {
	if utf8 { format!("(?aD){pattern}").into() } else { pattern.into() }
}

/// The matcher a search runs: the `regex` crate's, or PCRE2's (`-P`).
enum GrepMatcher {
	Rust(RustMatcher),
	Pcre(PcreMatcher),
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
	/// Under a word check in a multibyte locale, where a pattern holds a
	/// bracket expression: the reading of the characters of the lines that are
	/// not ASCII, which `words` reads by bytes ([`ByteWords::stepped`]). Every
	/// ASCII line is read by `words`, as before.
	wide:       Option<ByteWords>,
	/// `None` where no pattern holds one.
	backrefs:   Option<Backrefs>,
	/// `None` where `-o` prints no match or no match can be longer than the
	/// `regex` crate's.
	longest:    Option<meta::Regex>,
	/// The byte that ends a line: `\n`, or NUL under `-z`.
	terminator: u8,
	/// In a byte locale, with `-w` and no word assertion in the patterns, the
	/// word edges the locale's C library gives, read by `regex` and by
	/// `Edges::line` ([`Edges`]).
	edges:      Option<Edges>,
	/// Under `-i` with a word check in a multibyte locale: S's matcher, which
	/// reads the lines that hold a letter whose upper case takes more bytes
	/// than it does ([`crate::legacy`]).
	legacy:     Option<Arc<LegacyLines>>,
	/// Where `.` and a negated bracket expression of the patterns read by
	/// character ([`PatternReading::read_by_character`]): the view of each
	/// line that the patterns are searched in, which has the line's length, so
	/// that a match of the view is a match of the line. The searcher hands
	/// over the lines `filter` matches, one at a time, or all of them where it
	/// has none.
	view:       Option<Arc<crate::locale::CharacterView>>,
	/// With `view`, the patterns searched for in the line's own bytes, each
	/// `.` and negated bracket expression a run of one to the most bytes a
	/// character has ([`PatternReading::raw_patterns`]): a line it does not
	/// match holds no match of the view's, so the searcher hands over many
	/// lines to it and reads only those it matches. `None` where it did not
	/// build, and with a word check.
	filter:     Option<RegexMatcher>,
	/// With `filter`: the patterns read as bytes, as they were read before `.`
	/// and a negated bracket expression were read by character. A line of
	/// ASCII, whose bytes are each a character, is chosen by it as the view
	/// would choose it ([`RustMatcher::find_confirmed_line`]).
	plain:      Option<RegexMatcher>,
	/// Whether a line is chosen from the view of a start of it that the
	/// search grows as it needs, not from the view of the whole line
	/// ([`RustMatcher::shortest_lazily`]): not where `-o` prints matches or
	/// `-x` reads the line whole.
	lazy:       bool,
}

/// S's matcher and the reading that tells which lines it reads.
struct LegacyLines {
	matcher:    RegexMatcher,
	/// Reads the lines that hold a letter whose upper case takes more bytes
	/// than it does, in a locale whose case table has one.
	letters:    Option<crate::locale::MultibyteWords>,
	/// Reads the lines that hold an unfinished form of a character, where the
	/// patterns are read by character under `-i` with a word check.
	unfinished: bool,
}

/// The word edges of `-w` in a byte locale where the patterns hold no word
/// assertion. The `regex` crate's own edges are ASCII's, which the locale's
/// word characters hold as well: a match it finds is a word of the locale if
/// no other word character of the locale is beside it ([`is_word_in`]), and
/// where it finds none there is none.
#[derive(Clone)]
struct Edges {
	/// Whether each byte is a word character of the locale.
	word: Box<[bool; 256]>,
	/// One search that selects the lines with a word of the locale, as many
	/// lines at a time as the `regex` crate's own do.
	line: EdgeLines,
}

/// The patterns with a byte that is no word character of the locale, or the
/// edge of a line, on either side. The match it finds is wider than the word,
/// so it does not give the spans.
#[derive(Clone)]
enum EdgeLines {
	/// Lines that end in a newline: the `regex` crate's matcher.
	Newline(RegexMatcher),
	/// Records that end in NUL (`-z`), where the newline is an ordinary byte
	/// and `^` and `$` are the ends of a record: an automaton built from the
	/// syntax of the patterns, with the NUL for the terminator of `(?m:^)` and
	/// `(?m:$)`.
	Nul(meta::Regex),
}

impl Edges {
	/// `None` where the regex does not build, where the search reads the
	/// edges through [`ByteWords`].
	fn new<P: AsRef<str>>(patterns: &[P], word: &[bool; 256], null_data: bool) -> Option<Self> {
		let alternation = patterns
			.iter()
			.map(|pattern| format!("(?:{})", pattern.as_ref()))
			.collect::<Vec<_>>()
			.join("|");
		let line = if null_data {
			EdgeLines::nul(&alternation, word)?
		} else {
			EdgeLines::newline(&alternation, word)?
		};
		Some(Self { word: Box::new(*word), line })
	}

	fn find_candidate_line(&self, haystack: &[u8]) -> Result<Option<LineMatchKind>, BackrefLimit> {
		Ok(match &self.line {
			EdgeLines::Newline(regex) => regex.find_candidate_line(haystack)?,
			EdgeLines::Nul(regex) => regex
				.search_half(&regex_automata::Input::new(haystack))
				.map(|found| LineMatchKind::Confirmed(found.offset())),
		})
	}

	/// The end of a match in `haystack`, read from its start.
	fn shortest_match(&self, haystack: &[u8]) -> Result<Option<usize>, BackrefLimit> {
		Ok(match &self.line {
			EdgeLines::Newline(regex) => regex.shortest_match_at(haystack, 0)?,
			EdgeLines::Nul(regex) => {
				regex.search_half(&regex_automata::Input::new(haystack)).map(|found| found.offset())
			},
		})
	}

	fn non_matching_bytes(&self) -> Option<&ByteSet> {
		match &self.line {
			EdgeLines::Newline(regex) => regex.non_matching_bytes(),
			EdgeLines::Nul(_) => None,
		}
	}

	fn line_terminator(&self) -> Option<LineTerminator> {
		match &self.line {
			EdgeLines::Newline(regex) => regex.line_terminator(),
			EdgeLines::Nul(_) => Some(LineTerminator::byte(b'\0')),
		}
	}
}

impl EdgeLines {
	/// The `alternation` of the patterns between a byte that is no word
	/// character, or the edge of a line, on either side.
	fn newline(alternation: &str, word: &[bool; 256]) -> Option<Self> {
		use std::fmt::Write as _;

		let mut class = String::from("[^");
		let mut byte = 0;
		while byte < word.len() {
			if word[byte] {
				let first = byte;
				while byte + 1 < word.len() && word[byte + 1] {
					byte += 1;
				}
				let _ = if first == byte {
					write!(class, r"\x{first:02X}")
				} else {
					write!(class, r"\x{first:02X}-\x{byte:02X}")
				};
			}
			byte += 1;
		}
		class.push(']');
		let line = RegexMatcherBuilder::new()
			.unicode(false)
			.multi_line(true)
			.line_terminator(Some(b'\n'))
			.build(&format!("(?:^|{class})(?:{alternation})(?:{class}|$)"))
			.ok()?;
		Some(Self::Newline(line))
	}

	/// The same for records that end in NUL. The patterns are read as
	/// `ByteWords` read them, with no NUL in any class so that no match
	/// crosses a record; one that holds an anchor or a word assertion is left
	/// to `ByteWords`, which reads `^` and `$` at the newlines of a record.
	fn nul(alternation: &str, word: &[bool; 256]) -> Option<Self> {
		let config = syntax::Config::new().utf8(false).unicode(false);
		let patterns = syntax::parse_with(alternation, &config).ok()?;
		if !patterns.properties().look_set().is_empty() {
			return None;
		}
		let patterns = without_byte(&patterns, b'\0')?;
		let neighbor = Hir::class(hir::Class::Bytes(hir::ClassBytes::new(
			(1..=u8::MAX)
				.filter(|&byte| !word[usize::from(byte)])
				.map(|byte| hir::ClassBytesRange::new(byte, byte)),
		)));
		let hir = Hir::concat(vec![
			Hir::alternation(vec![Hir::look(hir::Look::StartLF), neighbor.clone()]),
			patterns,
			Hir::alternation(vec![neighbor, Hir::look(hir::Look::EndLF)]),
		]);
		let regex = meta::Regex::builder()
			.configure(
				meta::Regex::config()
					.utf8_empty(false)
					.which_captures(thompson::WhichCaptures::Implicit)
					.line_terminator(b'\0'),
			)
			.build_from_hir(&hir)
			.ok()?;
		Some(Self::Nul(regex))
	}
}

/// `expr` with `byte` out of every class, so that no match of it holds the
/// byte; `None` where a literal holds it.
fn without_byte(expr: &Hir, byte: u8) -> Option<Hir> {
	Some(match expr.kind() {
		HirKind::Empty | HirKind::Look(_) => expr.clone(),
		HirKind::Literal(literal) if literal.0.contains(&byte) => return None,
		HirKind::Literal(_) => expr.clone(),
		HirKind::Class(hir::Class::Bytes(class)) => {
			let mut class = class.clone();
			class.difference(&hir::ClassBytes::new([hir::ClassBytesRange::new(byte, byte)]));
			Hir::class(hir::Class::Bytes(class))
		},
		HirKind::Class(hir::Class::Unicode(_)) => return None,
		HirKind::Repetition(repetition) => Hir::repetition(hir::Repetition {
			min:    repetition.min,
			max:    repetition.max,
			greedy: repetition.greedy,
			sub:    Box::new(without_byte(&repetition.sub, byte)?),
		}),
		HirKind::Capture(capture) => Hir::capture(hir::Capture {
			index: capture.index,
			name:  capture.name.clone(),
			sub:   Box::new(without_byte(&capture.sub, byte)?),
		}),
		HirKind::Concat(exprs) => Hir::concat(
			exprs.iter().map(|expr| without_byte(expr, byte)).collect::<Option<Vec<_>>>()?,
		),
		HirKind::Alternation(exprs) => Hir::alternation(
			exprs.iter().map(|expr| without_byte(expr, byte)).collect::<Option<Vec<_>>>()?,
		),
	})
}

/// How many bytes past the line's ASCII start the first step of
/// [`RustMatcher::shortest_lazily`] reads, and the least that each step adds.
const VIEW_STEP: usize = 16;

/// The view of a start of a line that [`RustMatcher::shortest_lazily`] keeps
/// for the next line, unless it grew past [`LAZY_VIEW_KEPT`] bytes.
const LAZY_VIEW_KEPT: usize = 1 << 16;

thread_local! {
	static LAZY_VIEW: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

impl RustMatcher {
	/// The first line a match may be in, for the searcher, where the patterns
	/// are read by character and `plain` reads them as bytes. The bytes are
	/// searched over the buffer as before. A line that holds no byte of 0x80 or
	/// more is a line of characters of one byte, which the byte search chooses
	/// as the view would; one with such a byte goes to the view, as the
	/// searcher asks for it by the candidate. The lines before the byte
	/// search's find hold no match of the bytes, and only a line with a byte of
	/// 0x80 or more among them may hold one of the view's: `filter`, which
	/// reads each `.` as one to four bytes, says which.
	fn find_confirmed_line(
		&self,
		filter: &RegexMatcher,
		plain: &RegexMatcher,
		haystack: &[u8],
	) -> Result<Option<LineMatchKind>, BackrefLimit> {
		let terminator = self.terminator;
		let mut from = 0;
		loop {
			// A match it finds past the last line is no line, as the searcher
			// takes it.
			let hit = match plain.find_candidate_line(&haystack[from..])? {
				Some(LineMatchKind::Confirmed(at)) => Some((true, from + at)),
				Some(LineMatchKind::Candidate(at)) => Some((false, from + at)),
				None => None,
			}
			.filter(|&(_, at)| line_start(haystack, at, terminator) < haystack.len());
			let before = hit.map_or(haystack.len(), |(_, at)| line_start(haystack, at, terminator));
			while from < before {
				let Some(found) = filter.find_candidate_line(&haystack[from..before])? else {
					break;
				};
				let (LineMatchKind::Confirmed(at) | LineMatchKind::Candidate(at)) = found;
				let start = line_start(haystack, from + at, terminator);
				if start >= before {
					break;
				}
				let end = line_end(haystack, from + at, terminator);
				if !haystack[start..end].is_ascii() {
					return Ok(Some(LineMatchKind::Candidate(start)));
				}
				from = end;
			}
			let Some((confirmed, at)) = hit else {
				return Ok(None);
			};
			let end = line_end(haystack, at, terminator);
			if !haystack[before..end].is_ascii() {
				return Ok(Some(LineMatchKind::Candidate(before)));
			}
			if confirmed || plain.is_match(without_terminator(&haystack[before..end], terminator))? {
				return Ok(Some(LineMatchKind::Confirmed(before)));
			}
			from = end;
		}
	}

	/// The character view, where a line is chosen from a start of its view
	/// ([`Self::shortest_lazily`]). A line S's matcher reads is read whole.
	fn lazy_view(&self) -> Option<&crate::locale::CharacterView> {
		self.view.as_deref().filter(|_| {
			self.lazy && self.legacy.is_none() && self.edges.is_none() && self.backrefs.is_none()
		})
	}

	/// Where some match of the patterns ends in `haystack`, a view or the start
	/// of one of the line `raw`.
	fn shortest_in(
		&self,
		haystack: &[u8],
		raw: &[u8],
		at: usize,
	) -> Result<Option<usize>, BackrefLimit> {
		let found = match (self.words_for(raw), &self.regex) {
			(Some(words), _) => words.match_end(haystack, raw, at),
			(None, Some(regex)) => regex.shortest_match_at(haystack, at)?,
			(None, None) => None,
		};
		match &self.backrefs {
			Some(backrefs) if found.is_none() => {
				Ok(backrefs.find_at(haystack, at, haystack.len(), false)?.map(|found| found.end()))
			},
			_ => Ok(found),
		}
	}

	/// Where some match ends in the line `line`, read from a start of its view
	/// that grows as the search needs it. The line's ASCII start is its own
	/// view, read first; each step after it reads the characters through a
	/// point twice as far. A match that ends before the end of the start read
	/// decides the line: the bytes after it make no other match of it, and its
	/// word edges are read from the line itself. A line with no match is
	/// decided by the whole line alone, and so is a match that ends where the
	/// start does, which a `$` or a word edge there may not hold.
	fn shortest_lazily(
		&self,
		view: &crate::locale::CharacterView,
		line: &[u8],
	) -> Result<Option<usize>, BackrefLimit> {
		let ascii = first_high_byte(line).unwrap_or(line.len());
		let start = &line[..ascii];
		if ascii > 0 || line.is_empty() {
			// The start is ASCII: the bytes read it as the characters do.
			let first = match &self.plain {
				Some(plain) => plain.shortest_match_at(start, 0).ok().flatten(),
				None => self.shortest_in(start, line, 0)?,
			};
			match first {
				Some(end) if end < ascii || ascii == line.len() => return Ok(Some(end)),
				None if ascii == line.len() => return Ok(None),
				_ => {},
			}
		}
		LAZY_VIEW.with_borrow_mut(|read| {
			read.clear();
			read.extend_from_slice(start);
			let decided = loop {
				view.extend(line, read, (read.len() * 2).max(read.len() + VIEW_STEP));
				let whole = read.len() == line.len();
				match self.shortest_in(read, line, 0) {
					Ok(Some(end)) if end < read.len() || whole => break Ok(Some(end)),
					Ok(None) if whole => break Ok(None),
					Ok(_) => {},
					Err(error) => break Err(error),
				}
			};
			if read.capacity() > LAZY_VIEW_KEPT {
				*read = Vec::new();
			}
			decided
		})
	}

	/// The [`ByteWords`] that read `haystack`: every line in a byte locale, and
	/// in a UTF-8 locale one that is not UTF-8.
	fn words_for(&self, haystack: &[u8]) -> Option<&ByteWords> {
		self.wide
			.as_ref()
			.filter(|_| !haystack.is_ascii())
			.or(self.words.as_ref())
			.filter(|_| self.edges.is_none())
			.filter(|words| words.bytes.is_some() || std::str::from_utf8(haystack).is_err())
	}

	/// [`Self::find_with`], and where the `regex` crate reads the word edges of
	/// a byte locale (`edges`), the match it finds kept if the locale's word
	/// characters make it a word as well, else the match [`ByteWords`] find,
	/// which reads the locale's edges alone ([`Edges`]). Once [`ByteWords`] has
	/// read a match of a line (`by_words`) they read the rest of it, from the
	/// end of that match, so that a line with many matches that only the
	/// locale's table refuses is not searched twice for each.
	fn find_checked(
		&self,
		words: Option<&ByteWords>,
		haystack: &[u8],
		raw: &[u8],
		at: usize,
		by_words: &mut bool,
	) -> Result<Option<grep_matcher::Match>, BackrefLimit> {
		if *by_words {
			return self.find_with(self.words.as_ref(), haystack, raw, at);
		}
		let found = self.find_with(words, haystack, raw, at)?;
		match (found, &self.edges) {
			(Some(found), Some(edges)) if !is_word_in(&edges.word, haystack, found) => {
				*by_words = true;
				self.find_with(self.words.as_ref(), haystack, raw, at)
			},
			_ => Ok(found),
		}
	}

	/// The `regex` crate's matcher where it reads every line, so that the
	/// searcher may hand it many lines at a time.
	fn regex_alone(&self) -> Option<&RegexMatcher> {
		self.regex.as_ref().filter(|_| {
			self.words.is_none()
				&& self.edges.is_none()
				&& self.backrefs.is_none()
				&& self.legacy.is_none()
				&& self.view.is_none()
		})
	}

	/// S's matcher, where `haystack` is a line that holds a letter whose upper
	/// case takes more bytes than it does, or an unfinished form of a character
	/// (`unfinished`, [`crate::locale::CharacterView::canonical`]).
	fn legacy_for(&self, haystack: &[u8], unfinished: bool) -> Option<&RegexMatcher> {
		self.legacy
			.as_ref()
			.filter(|legacy| {
				(legacy.unfinished && unfinished)
					|| legacy.letters.as_ref().is_some_and(|letters| letters.holds_longer_letter(haystack))
			})
			.map(|legacy| &legacy.matcher)
	}

	/// `haystack` as the patterns are searched in it: the view of the line
	/// where they read `.` and a negated bracket expression by character, and
	/// whether the line holds an unfinished form of a character.
	fn seen<'h>(&self, haystack: &'h [u8]) -> (std::borrow::Cow<'h, [u8]>, bool) {
		match &self.view {
			Some(view) => view.canonical(haystack),
			None => (std::borrow::Cow::Borrowed(haystack), false),
		}
	}

	/// The leftmost match at or after `at`: of the patterns that hold no
	/// back-reference, read by `words` where the line is one
	/// [`Self::words_for`] gives it to, else by the `regex` crate, beside
	/// [`Backrefs`] of the others; on a line `words` does not read, extended
	/// to the longest that starts there by `longest`.
	fn find_with(
		&self,
		words: Option<&ByteWords>,
		haystack: &[u8],
		raw: &[u8],
		at: usize,
	) -> Result<Option<grep_matcher::Match>, BackrefLimit> {
		let found = match (words, &self.regex) {
			(Some(words), _) => words.leftmost_longest(haystack, raw, at),
			// The `regex` crate's matcher never fails.
			(None, Some(regex)) => regex.find_at(haystack, at).ok().flatten(),
			(None, None) => None,
		};
		let found = match &self.backrefs {
			None => found,
			Some(backrefs) => {
				// Only a match that starts no later than the `regex` crate's
				// can be the leftmost.
				let last = found.map_or(haystack.len(), |found| found.start());
				match (found, backrefs.find_at(haystack, at, last, true)?) {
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
		let raw = haystack;
		let (seen, unfinished) = self.seen(haystack);
		let haystack = &*seen;
		if let Some(regex) = self.legacy_for(raw, unfinished) {
			return Ok(regex.find_at(raw, at).ok().flatten());
		}
		self.find_checked(self.words_for(raw), haystack, raw, at, &mut false)
	}

	fn new_captures(&self) -> Result<NoCaptures, BackrefLimit> {
		Ok(NoCaptures::new())
	}

	// Choosing a line needs only where some match ends: `ByteWords`' first
	// pass.
	fn shortest_match_at(&self, haystack: &[u8], at: usize) -> Result<Option<usize>, BackrefLimit> {
		if at == 0
			&& let Some(view) = self.lazy_view()
		{
			return self.shortest_lazily(view, haystack);
		}
		let raw = haystack;
		let (seen, unfinished) = self.seen(haystack);
		let haystack = &*seen;
		// With a byte locale's word edges the lines are chosen by `Edges::line`,
		// read from the start of a line; a match from further on is the one
		// `find_at` finds.
		if let Some(edges) = &self.edges {
			return Ok(if at == 0 {
				edges.shortest_match(haystack)?
			} else {
				self.find_at(haystack, at)?.map(|found| found.end())
			});
		}
		if let Some(regex) = self.legacy_for(raw, unfinished) {
			return Ok(regex.shortest_match_at(raw, at).ok().flatten());
		}
		self.shortest_in(haystack, raw, at)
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
		let raw = haystack;
		let (seen, unfinished) = self.seen(haystack);
		let haystack = &*seen;
		if let Some(regex) = self.legacy_for(raw, unfinished) {
			return Ok(regex.try_find_iter_at(raw, at, matched)?);
		}
		let words = self.words_for(raw);
		if let (None, Some(regex), None, None, None) =
			(words, &self.regex, &self.backrefs, &self.longest, &self.edges)
		{
			return Ok(regex.try_find_iter_at(haystack, at, matched)?);
		}
		// The steps of `Matcher::try_find_iter_at`: past an empty match by
		// one byte, and no empty match right after a match.
		let (mut at, mut last_end, mut by_words) = (at, None, false);
		while at <= haystack.len() {
			let Some(found) = self.find_checked(words, haystack, raw, at, &mut by_words)? else {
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
		if let Some(filter) = &self.filter {
			return filter.non_matching_bytes();
		}
		match &self.edges {
			Some(edges) => edges.non_matching_bytes(),
			None => self.regex_alone().and_then(|regex| regex.non_matching_bytes()),
		}
	}

	fn line_terminator(&self) -> Option<LineTerminator> {
		if (self.words.is_some() && self.edges.is_none())
			|| self.legacy.is_some()
			|| (self.view.is_some() && self.filter.is_none())
		{
			return None;
		}
		if let Some(filter) = &self.filter {
			return filter.line_terminator();
		}
		if self.backrefs.is_none() {
			if let Some(edges) = &self.edges {
				return edges.line_terminator();
			}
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
		// A line the filter matches is read through the view, which the searcher
		// asks for by the candidate. A match it confirms past the last line is
		// no line, as the searcher takes it.
		if let Some(filter) = &self.filter {
			if let Some(plain) = &self.plain {
				return self.find_confirmed_line(filter, plain, haystack);
			}
			return Ok(match filter.find_candidate_line(haystack)? {
				Some(LineMatchKind::Confirmed(at)) => {
					(line_start(haystack, at, self.terminator) < haystack.len())
						.then_some(LineMatchKind::Candidate(at))
				},
				kind => kind,
			});
		}
		if let Some(edges) = &self.edges {
			return edges.find_candidate_line(haystack);
		}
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

/// Where the first byte of 0x80 or more is, if the bytes hold one.
fn first_high_byte(bytes: &[u8]) -> Option<usize> {
	if bytes.is_ascii() { None } else { bytes.iter().position(|&byte| byte >= 0x80) }
}

/// `line` without its `terminator`.
fn without_terminator(line: &[u8], terminator: u8) -> &[u8] {
	line.strip_suffix(&[terminator]).unwrap_or(line)
}

/// GNU grep's word edges on a line that is not UTF-8, in a UTF-8 locale.
///
/// The `regex` crate takes a byte that is not UTF-8 for no word character,
/// and holds no `\B` beside one. GNU grep's `\<`, `\>`, `\b` and `\B` take
/// such a byte for the character of its value (0xFF is `ÿ`, a word
/// character; 0x80 none), and `-w`'s edges take it for no word character.
/// Such a line is searched with the patterns' automaton under those readings,
/// for GNU's leftmost-longest match.
///
/// In a byte locale ([`crate::locale::ByteLocale`]) it reads every line, with
/// the word characters that the locale's C library gives each byte, for `-w`
/// and the word assertions both.
#[derive(Clone)]
struct ByteWords {
	nfa:        thompson::NFA,
	looks:      LookMatcher,
	/// The patterns with every word edge taken to hold: they match wherever
	/// the patterns can, so a line they reject has no match.
	candidates: meta::Regex,
	/// Finds where one of the patterns' prefixes starts, where they have one:
	/// no match starts elsewhere.
	prefilter:  Option<Prefilter>,
	/// In a byte locale, whether each byte is a word character.
	bytes:      Option<Box<[bool; 256]>>,
	/// In a multibyte locale that is not UTF-8, the reading of a line's
	/// characters, which the word edges are read by ([`crate::locale::MultibyteWords`]).
	multibyte:  Option<Arc<crate::locale::MultibyteWords>>,
	/// Whether the patterns are read with a word check (`-w`, not `-x`), so that
	/// a match is chosen as GNU grep's retry chooses it ([`Self::retried`]).
	word:       bool,
	/// In a multibyte locale that is not UTF-8, the reading of the characters
	/// of a line that tells whether a match the word retry shortened ends
	/// inside one ([`Self::ends_inside_character`]), the same as `multibyte`
	/// where the edges are read by it.
	characters: Option<Arc<crate::locale::MultibyteWords>>,
	/// With `characters`, the lowest byte that ends a character of more than
	/// one byte ([`crate::locale::ByteLocale::lowest_trail_byte`]).
	trail_floor: u8,
	/// In a multibyte locale, the steps that ask whether a character of more
	/// than one byte is held by a bracket expression of the patterns ([`Steps`]).
	steps:      Option<Steps>,
	/// The thread lists and stack of a search, kept for the next one.
	scratch:    Arc<Pool<Scratch, ScratchFn>>,
	/// Whether every match opens with the word check's start edge
	/// ([`opens_with_start_half`]).
	opens_with_start_half: bool,
}

/// Makes the [`Scratch`] of a [`ByteWords`] search, sized for its automaton.
type ScratchFn = Box<dyn Fn() -> Scratch + Send + Sync>;

/// The name prefix of the empty capture group that marks a member step in the
/// patterns [`ByteReader::stepped`] writes: `omp_member_<bracket>_<length>`.
const MEMBER_STEP: &str = "omp_member_";

/// A member step: at a position where a character of `length` bytes starts, it
/// holds if the C library says that bracket expression `bracket` of the
/// patterns holds the character. The bytes of the character are read by the
/// automaton after it.
#[derive(Clone, Copy)]
struct Gate {
	bracket: usize,
	length:  usize,
}

impl Gate {
	/// The step that a capture group named `name` marks.
	fn named(name: &str) -> Option<Self> {
		let (bracket, length) = name.strip_prefix(MEMBER_STEP)?.split_once('_')?;
		Some(Self { bracket: bracket.parse().ok()?, length: length.parse().ok()? })
	}
}

/// The member steps of a [`ByteWords`]: a state of its automaton, a capture
/// group no pattern writes, is a [`Gate`], and a thread passes it where the
/// character at its position is held. A thread that reads a byte alone, an
/// ASCII one or a character of one byte, never meets a step.
#[derive(Clone)]
struct Steps {
	members: Arc<crate::locale::BracketMembers>,
	/// By the index of a capture group of the automaton, the step it marks.
	gates:   Vec<Option<Gate>>,
}

impl Steps {
	/// Whether the thread at `at` passes `gate`: a character of the gate's
	/// length starts there, read by `classes`, and the C library says the
	/// bracket holds it. The answer is asked once for each distinct character
	/// and kept in `cache`.
	fn holds(
		&self,
		gate: Gate,
		haystack: &[u8],
		at: usize,
		classes: &WordClasses,
		cache: &mut MemberCache,
	) -> bool {
		if !haystack.get(at).is_some_and(|&byte| byte >= 0x80)
			|| !classes.is_active()
			|| !classes.is_boundary(at)
			|| classes.character_length(at) != Some(gate.length)
		{
			return false;
		}
		let character = &haystack[at..at + gate.length];
		let key = crate::locale::member_key(gate.bracket, character);
		if let Some(held) = cache.get(key) {
			return held;
		}
		let held = self.members.holds(gate.bracket, character);
		cache.insert(key, held);
		held
	}
}

/// Whether every match of `nfa` opens with the word check's start edge
/// (`\b{start-half}`), its first state past the capture of the whole match.
fn opens_with_start_half(nfa: &thompson::NFA) -> bool {
	let mut state = nfa.start_anchored();
	loop {
		match nfa.state(state) {
			State::Capture { next, .. } => state = *next,
			State::Look { look, .. } => {
				return matches!(look, Look::WordStartHalfAscii | Look::WordStartHalfUnicode);
			},
			_ => return false,
		}
	}
}

impl ByteWords {
	/// The reading of `patterns`, compiled as the `regex` crate's matcher
	/// compiles them under `-w` (`word`) and `-x` (`line`), with no case
	/// folding of its own ([`PatternReading::finish`]); `None` where no word
	/// edge is read.
	fn new<P: AsRef<str>>(
		patterns: &[P],
		word: bool,
		line: bool,
		bytes: Option<&[bool; 256]>,
		captures: thompson::WhichCaptures,
	) -> Option<Self> {
		let word = word && !line;
		if patterns.is_empty()
			|| !(word || patterns.iter().any(|pattern| holds_word_assertion(pattern.as_ref())))
		{
			return None;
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
		let config = syntax::Config::new().utf8(false).unicode(bytes.is_none());
		let hir = syntax::parse_with(&pattern, &config).ok()?;
		let nfa = thompson::Compiler::new()
			.configure(
				thompson::Config::new().utf8(false).which_captures(captures),
			)
			.build_from_hir(&hir)
			.ok()?;
		let candidates = meta::Regex::builder()
			.configure(
				meta::Regex::config()
					.utf8_empty(false)
					.which_captures(thompson::WhichCaptures::Implicit),
			)
			.build_from_hir(&without_word_edges(&hir))
			.ok()?;
		let prefilter = Prefilter::from_hir_prefix(MatchKind::LeftmostFirst, &hir);
		let states = nfa.states().len();
		let opens_with_start_half = opens_with_start_half(&nfa);
		let scratch: ScratchFn = Box::new(move || Scratch::new(states));
		Some(Self {
			nfa,
			looks: LookMatcher::new(),
			candidates,
			prefilter,
			scratch: Arc::new(Pool::new(scratch)),
			bytes: bytes.map(|bytes| Box::new(*bytes)),
			multibyte: None,
			word,
			characters: None,
			trail_floor: 0,
			steps: None,
			opens_with_start_half,
		})
	}

	/// The reading of `patterns`, which [`ByteReader::stepped`] wrote, under a
	/// word check in a multibyte `locale`, with a step for each of the
	/// `brackets`: its characters are read as the C library reads them, for the
	/// word edges and for the brackets. `None` where the locale or the library
	/// cannot be asked.
	fn stepped<P: AsRef<str>>(
		patterns: &[P],
		locale: &crate::locale::ByteLocale,
		brackets: &[crate::locale::Bracket],
	) -> Option<Self> {
		let mut words =
			Self::new(patterns, true, false, Some(&locale.word), thompson::WhichCaptures::All)?
				.with_multibyte(locale);
		words.multibyte.as_ref()?;
		let info = words.nfa.group_info();
		let gates = info.pattern_names(PatternID::ZERO).map(|name| name.and_then(Gate::named)).collect();
		words.steps = Some(Steps { members: Arc::new(locale.bracket_members(brackets)?), gates });
		Some(words)
	}

	/// The reading of a multibyte locale's characters, where `locale` is one
	/// and the patterns hold an assertion that reads a word edge; no other
	/// search asks for the characters.
	fn with_multibyte(mut self, locale: &crate::locale::ByteLocale) -> Self {
		let reads_edges = self
			.nfa
			.states()
			.iter()
			.any(|state| matches!(state, State::Look { look, .. } if is_word_look(*look)));
		self.multibyte = reads_edges.then(|| locale.multibyte_words()).flatten().map(Arc::new);
		self
	}

	/// The reading of a multibyte locale's characters for the word retry, where
	/// `locale` is one and the patterns are read with a word check.
	fn with_characters(mut self, locale: &crate::locale::ByteLocale) -> Self {
		if self.word {
			self.characters =
				self.multibyte.clone().or_else(|| locale.multibyte_words().map(Arc::new));
			self.trail_floor = locale.lowest_trail_byte();
		}
		self
	}

	/// The leftmost match at or after `at`, extended to the longest that
	/// starts there, as GNU grep takes it; under a word check, as its retry
	/// takes it ([`Self::retried`]).
	fn leftmost_longest(
		&self,
		haystack: &[u8],
		raw: &[u8],
		at: usize,
	) -> Option<grep_matcher::Match> {
		let mut scratch = self.scratch.get();
		self.retried(&mut scratch, haystack, raw, at)
	}

	/// The end of a match at or after `at`, not always the longest: enough to
	/// choose a line. A match that the word check shortened is read as
	/// [`Self::retried`] reads it.
	fn match_end(&self, haystack: &[u8], raw: &[u8], at: usize) -> Option<usize> {
		let mut scratch = self.scratch.get();
		let found = self.search(&mut scratch, haystack, raw, at, true)?;
		if !self.word {
			return Some(found.end());
		}
		// A non-empty match is refused only where it was shortened and ends
		// inside a character of the line, which `characters` reads. The search
		// that found it says whether a longer match failed the word edge at its
		// end: where none did, the line is chosen by this match; where one did, by
		// this match unless it ends inside a character, and only then does the
		// retry ([`Self::retried`]) look further. Without `characters` (the matcher
		// of a UTF-8 locale, of one whose characters are bytes, or of the bracket
		// member steps) the retry could refuse an empty match alone, and a
		// non-empty one it would find again: it is returned as it is, where the
		// retry would repeat the two searches that found it for each line that a
		// search selects. A retry there made every line of a negated bracket over
		// text of the locale's characters (`-cwE '[^a-z]+'`) cost several times
		// as much.
		if !found.is_empty() {
			let shortened = scratch.failed_end.is_some_and(|end| end > found.end());
			if self.characters.is_none()
				|| !shortened
				|| !self.ends_inside_found(&mut scratch, raw, found)
			{
				return Some(found.end());
			}
		}
		self.retried(&mut scratch, haystack, raw, at).map(|found| found.end())
	}

	/// The match GNU grep's `-w` takes at or after `at`. It takes the longest
	/// match at the first start where the patterns match; where the word edges
	/// refuse that, it tries it shorter, and accepts a shorter match only if
	/// it is not empty: `printf ' fox\n' | grep -wE '[^a-z]*'` finds nothing,
	/// though the empty match at the start has a word edge on each side. In a
	/// multibyte locale its regex reads characters whole, so a shorter match
	/// does not end inside one. A start where the retry accepts nothing gives
	/// way to the next. The automaton takes the longest match whose edges hold,
	/// and [`Scratch::failed_end`] says whether a longer one failed the edge at
	/// its end.
	fn retried(
		&self,
		scratch: &mut Scratch,
		haystack: &[u8],
		raw: &[u8],
		at: usize,
	) -> Option<grep_matcher::Match> {
		let mut at = at;
		loop {
			let start = self.search(scratch, haystack, raw, at, true)?.start();
			let found = self.search(scratch, haystack, raw, start, false)?;
			if !self.word {
				return Some(found);
			}
			let shortened = scratch.failed_end.is_some_and(|end| end > found.end());
			if !shortened
				|| (!found.is_empty() && !self.ends_inside_character(scratch, raw, found))
			{
				return Some(found);
			}
			at = start + 1;
			if at > haystack.len() {
				return None;
			}
		}
	}

	/// Whether a byte outside ASCII lies within the longest character before
	/// either end of `found`, where a character may start or end inside it.
	fn beside_non_ascii(&self, haystack: &[u8], found: grep_matcher::Match) -> bool {
		self.characters.is_some()
			&& [found.start(), found.end()].into_iter().any(|at| {
				haystack[at.saturating_sub(crate::locale::LONGEST_CHARACTER - 1)..at]
					.iter()
					.any(|&byte| byte >= 0x80)
			})
	}

	/// Whether `found`, the match of the search that just ran, ends inside a
	/// character of the line that a multibyte locale reads. That search read the
	/// characters as far as it went, past the end of the match, so they are not
	/// read again where it did.
	fn ends_inside_found(&self, scratch: &mut Scratch, raw: &[u8], found: grep_matcher::Match) -> bool {
		if !self.beside_non_ascii(raw, found) {
			return false;
		}
		// A byte below the lowest trail byte (a space, a punctuation mark, the end
		// of the line) ends no character, so the match ends between two.
		if raw.get(found.end()).is_none_or(|&byte| byte < self.trail_floor) {
			return false;
		}
		if self.multibyte.is_some() && scratch.classes.is_active() {
			return !scratch.classes.is_boundary(found.end());
		}
		self.ends_inside_character(scratch, raw, found)
	}

	/// Whether `found` ends inside a character of the line that a multibyte
	/// locale reads: the reading of the line has no boundary there.
	fn ends_inside_character(
		&self,
		scratch: &mut Scratch,
		haystack: &[u8],
		found: grep_matcher::Match,
	) -> bool {
		let Some(words) = self.characters.as_deref() else {
			return false;
		};
		if !self.beside_non_ascii(haystack, found) {
			return false;
		}
		let classes = &mut scratch.classes;
		classes.begin(words, haystack, found.start());
		classes.ensure(words, haystack, found.end());
		classes.is_active() && !classes.is_boundary(found.end())
	}

	/// Steps the automaton's threads together over `haystack` from `at`, each
	/// with the position its match started at. `unanchored`, a thread starts
	/// at each position until one matches, and the first match in the `regex`
	/// crate's priority is kept, once [`ByteWords::candidates`] finds that a
	/// match can start at or after `at`; anchored, the threads start at `at`
	/// alone and the longest match is kept.
	fn search(
		&self,
		scratch: &mut Scratch,
		haystack: &[u8],
		raw: &[u8],
		at: usize,
		unanchored: bool,
	) -> Option<grep_matcher::Match> {
		if unanchored
			&& !self
				.candidates
				.is_match(regex_automata::Input::new(haystack).span(at..haystack.len()))
		{
			return None;
		}
		let Scratch { current, next, stack, classes, cache, failed_end } = scratch;
		*failed_end = None;
		// A multibyte locale's characters, read as far as the search goes.
		let multibyte = self.multibyte.as_deref();
		if let Some(words) = multibyte {
			classes.begin(words, raw, at);
		}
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
			if let Some(words) = multibyte {
				classes.ensure(words, raw, position);
			}
			if position == at || (unanchored && found.is_none()) {
				// With member steps a match starts between two characters, as GNU
				// grep's does, and not at a trail byte that is ASCII's range.
				let between = self.steps.is_none() || !classes.is_active() || classes.is_boundary(position);
				// The patterns open with the word check's start edge, which a position
				// just after a word character fails: no thread starts there, as none
				// would live past that edge.
				let after_word = self.opens_with_start_half
					&& self.bytes.is_some()
					&& classes.is_active()
					&& classes.is_boundary(position)
					&& classes.word_edges(position).0;
				if !after_word && between && (self.bytes.is_some() || !splits_char(haystack, position)) {
					let start = self.nfa.start_anchored();
					self.follow(current, stack, start, haystack, position, position, classes, cache, failed_end);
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
					self.follow(next, stack, target, haystack, position + 1, start, classes, cache, failed_end);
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
	/// `stack` is empty before and after. `classes` is the reading of a
	/// multibyte locale's characters, where the locale is one; `cache` keeps
	/// what the C library said of them for the member steps. `failed_end` takes
	/// the furthest position where the edge that ends a word check refused a
	/// match.
	#[allow(clippy::too_many_arguments)]
	fn follow(
		&self,
		threads: &mut Threads,
		stack: &mut Vec<StateID>,
		from: StateID,
		haystack: &[u8],
		at: usize,
		start: usize,
		classes: &WordClasses,
		cache: &mut MemberCache,
		failed_end: &mut Option<usize>,
	) {
		stack.push(from);
		while let Some(state) = stack.pop() {
			if !threads.visit(state, start) {
				continue;
			}
			match self.nfa.state(state) {
				State::Look { look, next } => {
					let holds = match &self.bytes {
						Some(_) if classes.is_active() && classes.is_boundary(at) => {
							multibyte_look_holds(classes, &self.looks, *look, haystack, at)
						},
						Some(bytes) => byte_look_holds(bytes, &self.looks, *look, haystack, at),
						None => gnu_look_holds(&self.looks, *look, haystack, at),
					};
					if !holds && matches!(look, Look::WordEndHalfAscii | Look::WordEndHalfUnicode) {
						*failed_end = Some(failed_end.map_or(at, |end| end.max(at)));
					}
					if holds {
						stack.push(*next);
					}
				},
				State::Union { alternates } => stack.extend(alternates.iter().rev()),
				State::BinaryUnion { alt1, alt2 } => stack.extend([*alt2, *alt1]),
				State::Capture { next, group_index, .. } => {
					let gate = self.steps.as_ref().and_then(|steps| {
						steps.gates.get(group_index.as_usize()).copied().flatten().map(|gate| (steps, gate))
					});
					if gate.is_none_or(|(steps, gate)| steps.holds(gate, haystack, at, classes, cache)) {
						stack.push(*next);
					}
				},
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
/// and `\B`, and no word character to `-w`'s edges. `looks` reads the others.
fn gnu_look_holds(looks: &LookMatcher, look: Look, haystack: &[u8], at: usize) -> bool {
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
		_ => looks.matches(look, haystack, at),
	}
}

/// Whether `look` holds at `at`, its word edges read with the word characters
/// `word` of a byte locale, whichever the edge: GNU grep reads each byte as
/// the character of the locale it is, and a byte with no word character
/// beside it as the edge of a word. `looks` reads the others.
fn byte_look_holds(
	word: &[bool; 256],
	looks: &LookMatcher,
	look: Look,
	haystack: &[u8],
	at: usize,
) -> bool {
	let before = || at.checked_sub(1).is_some_and(|last| word[usize::from(haystack[last])]);
	let after = || haystack.get(at).is_some_and(|&byte| word[usize::from(byte)]);
	match look {
		Look::WordAscii | Look::WordUnicode => before() != after(),
		Look::WordAsciiNegate | Look::WordUnicodeNegate => before() == after(),
		Look::WordStartAscii | Look::WordStartUnicode => !before() && after(),
		Look::WordEndAscii | Look::WordEndUnicode => before() && !after(),
		Look::WordStartHalfAscii | Look::WordStartHalfUnicode => !before(),
		Look::WordEndHalfAscii | Look::WordEndHalfUnicode => !after(),
		_ => looks.matches(look, haystack, at),
	}
}

/// Whether `look` reads a word edge.
fn is_word_look(look: Look) -> bool {
	matches!(
		look,
		Look::WordAscii
			| Look::WordUnicode
			| Look::WordAsciiNegate
			| Look::WordUnicodeNegate
			| Look::WordStartAscii
			| Look::WordStartUnicode
			| Look::WordEndAscii
			| Look::WordEndUnicode
			| Look::WordStartHalfAscii
			| Look::WordStartHalfUnicode
			| Look::WordEndHalfAscii
			| Look::WordEndHalfUnicode
	)
}

/// Whether `look` holds at `at`, a position between two characters of a
/// multibyte locale that is not UTF-8, its word edges read with the
/// characters (`classes`): GNU grep reads the character that ends at `at` and
/// the one that starts there. `looks` reads the others. A position inside a
/// character, which only a match of `.` or a bracket that takes a byte of one
/// ends or starts at, is read by the locale's table of bytes, as before.
fn multibyte_look_holds(
	classes: &WordClasses,
	looks: &LookMatcher,
	look: Look,
	haystack: &[u8],
	at: usize,
) -> bool {
	if !is_word_look(look) {
		return looks.matches(look, haystack, at);
	}
	let (before, after) = classes.word_edges(at);
	match look {
		Look::WordAscii | Look::WordUnicode => before != after,
		Look::WordAsciiNegate | Look::WordUnicodeNegate => before == after,
		Look::WordStartAscii | Look::WordStartUnicode => !before && after,
		Look::WordEndAscii | Look::WordEndUnicode => before && !after,
		Look::WordStartHalfAscii | Look::WordStartHalfUnicode => !before,
		_ => !after,
	}
}

/// Whether `found`, a match in `haystack`, has no word character of `word`
/// beside it: the edges of `-w`.
fn is_word_in(word: &[bool; 256], haystack: &[u8], found: grep_matcher::Match) -> bool {
	let before = found.start().checked_sub(1).is_some_and(|last| word[usize::from(haystack[last])]);
	let after = haystack.get(found.end()).is_some_and(|&byte| word[usize::from(byte)]);
	!before && !after
}

/// Whether the word characters `word` of a byte locale hold every ASCII letter
/// and digit and `_`, and neither the newline nor the NUL, as the `regex`
/// crate's ASCII word edges take them.
fn holds_ascii_words(word: &[bool; 256]) -> bool {
	(0..=127u8).all(|byte| word[usize::from(byte)] || !(byte.is_ascii_alphanumeric() || byte == b'_'))
		&& !word[usize::from(b'\n')]
		&& !word[0]
}

impl Matcher for ByteWords {
	type Captures = NoCaptures;
	type Error = NoError;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<grep_matcher::Match>, NoError> {
		Ok(self.leftmost_longest(haystack, haystack, at))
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
	/// The characters of the line a multibyte locale's search reads.
	classes: WordClasses,
	/// Of the last search, the furthest position where the end edge of a word
	/// check refused a match: where a match longer than the one taken ended
	/// ([`ByteWords::retried`]).
	failed_end: Option<usize>,
	/// What the C library said of the characters the member steps met.
	cache:   MemberCache,
}

impl Scratch {
	fn new(states: usize) -> Self {
		Self {
			current: Threads::new(states),
			next:    Threads::new(states),
			stack:   Vec::new(),
			classes: WordClasses::default(),
			failed_end: None,
			cache:   MemberCache::default(),
		}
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
	/// Whether the locale has Turkish case rules, which pair `i` with `İ` and
	/// `I` with `ı` under `-i`.
	turkic:      bool,
	/// In a byte locale, the upper case of each byte, by which a back-reference
	/// under `-i` matches the bytes of its group (`i` and `I` are not cases of
	/// each other where the locale has Turkish case rules).
	byte_upper:  Option<Box<[u8; 256]>>,
	/// In a byte locale, whether each byte is a word character, by which `-w`
	/// and the word assertions of the pattern read the edges of a word.
	byte_word:   Option<Box<[bool; 256]>>,
	/// The buffers of finished searches, for the next ones.
	caches:      Arc<parking_lot::Mutex<Vec<BackrefCache>>>,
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

impl Backrefs {
	/// The search of `patterns`, as [`name_back_references`] wrote them and
	/// the locale (`utf8`) reads them, under `-w` (`word`), `-x` (`line`) and
	/// `-i`.
	fn new(
		patterns: &[String],
		word: bool,
		line: bool,
		ignore_case: bool,
		utf8: bool,
		reading: &PatternReading,
	) -> Result<Self, String> {
		let (turkic, byte_upper, byte_word) =
			(reading.turkic, reading.byte_upper(), reading.byte_word());
		let wrapped: Vec<String> = patterns
			.iter()
			.map(|pattern| {
				if line {
					format!("^(?:{pattern})$")
				} else if word {
					format!(r"\b{{start-half}}(?:{pattern})\b{{end-half}}")
				} else {
					pattern.clone()
				}
			})
			.collect();
		let nfa = thompson::Compiler::new()
			// In a UTF-8 locale the patterns hold GNU's case counterparts,
			// which the automaton's own case folding would widen, and so do
			// those of a byte locale read through its C library.
			.syntax(
				syntax::Config::new()
					.case_insensitive(
						ignore_case
							&& !utf8 && !matches!(reading.bytes, Some(ByteReading::Locale(_))),
					)
					.unicode(utf8)
					.utf8(false),
			)
			.configure(
				thompson::Config::new()
					.utf8(false)
					.nfa_size_limit(Some(BACKREF_NFA_SIZE))
					.which_captures(thompson::WhichCaptures::All),
			)
			.build_many(&wrapped)
			.map_err(|error| {
				// The innermost cause, in one line, never the wrapper.
				let mut cause: &dyn std::error::Error = &error;
				while let Some(source) = cause.source() {
					cause = source;
				}
				let text = cause.to_string();
				let line = text.lines().map(str::trim).rfind(|line| !line.is_empty());
				line.unwrap_or_default().trim_start_matches("error: ").to_owned()
			})?;
		let info = nfa.group_info();
		let mut targets = vec![None; info.slot_len()];
		for pid in nfa.patterns() {
			// The pattern's own groups, by number.
			let mut groups = Vec::new();
			for (index, name) in info.pattern_names(pid).enumerate().skip(1) {
				let Some(number) = name.and_then(back_reference_number) else {
					groups.push(index);
					continue;
				};
				let target = number.checked_sub(1).and_then(|number| groups.get(number));
				match (info.slot(pid, index), target.and_then(|&group| info.slot(pid, group))) {
					(Some(slot), Some(target)) => targets[slot] = Some(target),
					_ => return Err(bre::BreError::InvalidBackReference.message().to_owned()),
				}
			}
		}
		let first_bytes = Self::first_bytes(&nfa, &targets);
		Ok(Self {
			nfa,
			looks: LookMatcher::new(),
			targets: targets.into(),
			first_bytes,
			ignore_case,
			utf8,
			turkic,
			byte_upper,
			byte_word,
			caches: Arc::default(),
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

	/// The leftmost match that starts from `at` to `last`: the longest that
	/// starts there where `longest`, else the first one found.
	fn find_at(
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
			if self.find_at(text, 0, text.len(), false)?.is_some() {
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
				(Ok(ours), Ok(theirs)) => {
					ours == theirs || upper(ours, self.turkic) == upper(theirs, self.turkic)
				},
				(Err(ours), Err(theirs)) => match &self.byte_upper {
					Some(upper) => upper[usize::from(ours)] == upper[usize::from(theirs)],
					None => ours.eq_ignore_ascii_case(&theirs),
				},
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
	/// Goes on from a state at a position, after a back-reference has read the
	/// last character before it (`true`) or not.
	Try(StateID, usize, bool),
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
		self.cache.stack.push(BackrefFrame::Try(nfa.start_anchored(), start, false));
		while let Some(frame) = self.cache.stack.pop() {
			let (mut state, mut at, mut after_backref) = match frame {
				BackrefFrame::Try(state, at, after_backref) => (state, at, after_backref),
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
						// Under `-i` with Turkish case rules GNU grep finds no match
						// that is a whole line of ASCII ending in `i` where a
						// back-reference reads that `i` (measured: `\(i\)\1`
						// selects `iix` and `iİ` and not `ii`, `\(.\)\1.*` selects
						// `iii` and not `ii`, and `\(a\)\1i` selects `aai`).
						if backrefs.turkic
							&& after_backref
							&& start == 0 && at == haystack.len()
							&& haystack.last() == Some(&b'i')
							&& haystack.is_ascii()
						{
							break;
						}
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
						let holds = match &backrefs.byte_word {
							Some(word) => byte_look_holds(word, &backrefs.looks, *look, haystack, at),
							None => gnu_look_holds(&backrefs.looks, *look, haystack, at),
						};
						if !holds {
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
						let rest = rest
							.iter()
							.rev()
							.map(|&alternate| BackrefFrame::Try(alternate, at, after_backref));
						self.cache.stack.extend(rest);
						state = first;
						continue;
					},
					State::BinaryUnion { alt1, alt2 } => {
						if !self.enter(state, at) {
							break;
						}
						self.cache.stack.push(BackrefFrame::Try(*alt2, at, after_backref));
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
						after_backref |= end > at;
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
						after_backref = false;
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

/// The `regex` crate's matcher `regex` of the `compiled` patterns, which in a
/// UTF-8 locale (`utf8`) reads a line that is not UTF-8 with GNU grep's word
/// edges ([`ByteWords`]), beside `backrefs`, the search of the patterns that
/// hold a back-reference ([`split_back_references`]). `regex` is `None` where
/// every pattern holds one. Its `longest` is set where `-o` prints matches.
fn rust_matcher<P: AsRef<str>>(
	regex: Option<RegexMatcher>,
	compiled: &[P],
	backrefs: Option<Backrefs>,
	cli: &GrepArgs,
	reading: &PatternReading,
) -> GrepMatcher {
	let words = match &reading.bytes {
		Some(ByteReading::Locale(locale)) => {
			ByteWords::new(compiled, cli.word, cli.line_regexp, Some(&locale.word), thompson::WhichCaptures::None)
				.map(|words| {
					// A bracket expression or repetition read by character leaves no
					// byte reading for the word edges to keep.
					let by_byte = reading.byte_words
						|| (reading.keeps_byte_edges() && reading.canonical.get().is_none());
					if by_byte { words } else { words.with_multibyte(locale) }
				})
				.map(|words| words.with_characters(locale))
		},
		_ => reading
			.utf8
			.then(|| ByteWords::new(compiled, cli.word, cli.line_regexp, None, thompson::WhichCaptures::None))
			.flatten(),
	};
	let wide = match &reading.bytes {
		Some(ByteReading::Locale(locale)) if words.is_some() => reading
			.stepped_patterns(compiled)
			.and_then(|(patterns, brackets)| ByteWords::stepped(&patterns, locale, &brackets)),
		_ => None,
	};
	let terminator = if cli.null_data { b'\0' } else { b'\n' };
	// With `-w` as the only word edge of a byte locale's patterns the `regex`
	// crate's search finds the match, read for ASCII's word characters, which
	// the locale's hold as well; the lines are chosen by [`Edges::line`], which
	// reads the locale's own.
	let edges = match &reading.bytes {
		Some(ByteReading::Locale(locale))
			if words.is_some()
				&& backrefs.is_none()
				&& cli.word
				&& !cli.line_regexp
				&& !compiled.iter().any(|pattern| holds_word_assertion(pattern.as_ref()))
				&& !locale.is_multibyte()
				&& holds_ascii_words(&locale.word) =>
		{
			Edges::new(compiled, &locale.word, cli.null_data)
		},
		_ => None,
	};
	let view = reading.canonical.get().cloned();
	GrepMatcher::Rust(RustMatcher {
		regex,
		words,
		wide,
		backrefs,
		longest: None,
		terminator,
		edges,
		legacy: None,
		view,
		filter: None,
		plain: None,
		lazy: !cli.only_matching && !cli.line_regexp,
	})
}

/// `matcher`, where it reads `.` and a negated bracket expression through a
/// view, with the `filter` built from `raw`, the patterns as the line's own
/// bytes ([`PatternReading::raw_patterns`]): the searcher then reads only the
/// lines it matches. With it, `plain` is built from the patterns as bytes
/// (`bytes`), which choose the lines of ASCII. Left as it is with a word
/// check, or where it does not build.
fn with_filter(
	mut matcher: GrepMatcher,
	builder: &RegexMatcherBuilder,
	raw: Option<Vec<String>>,
	bytes: Vec<String>,
) -> GrepMatcher {
	if let GrepMatcher::Rust(rust) = &mut matcher
		&& rust.view.is_some()
		&& rust.words.is_none()
		&& let Some(raw) = raw
	{
		rust.filter = builder.build_many(&raw).ok();
		rust.plain = rust.filter.as_ref().and_then(|_| builder.build_many(&bytes).ok());
	}
	matcher
}

/// The patterns of `translated`, in the `regex` crate's syntax, that hold no
/// back-reference, with their `texts`, and the [`Backrefs`] search of the
/// others, which the `regex` crate cannot run (`None` where no pattern holds
/// one). `Backrefs` finds the longest match at a start itself.
fn split_back_references<'t, P: AsRef<str>>(
	translated: Vec<P>,
	texts: &'t [String],
	reading: &PatternReading,
	cli: &GrepArgs,
	ignore_case: bool,
	utf8: bool,
) -> Result<(Vec<P>, Vec<&'t str>, Option<Backrefs>), String> {
	let mut plain = Vec::with_capacity(translated.len());
	let mut plain_texts = Vec::with_capacity(translated.len());
	let mut written = Vec::new();
	for (pattern, text) in translated.into_iter().zip(texts) {
		if has_backreference(pattern.as_ref()) {
			let classes = reading.classes(pattern.as_ref().into());
			written.push(reading.finish(name_back_references(&classes)));
		} else {
			plain.push(pattern);
			plain_texts.push(text.as_str());
		}
	}
	if reading.refused.get() {
		return Err(bre::BreError::InvalidRangeEnd.message().to_owned());
	}
	let backrefs = if written.is_empty() {
		None
	} else {
		Some(Backrefs::new(&written, cli.word, cli.line_regexp, ignore_case, utf8, reading)?)
	};
	Ok((plain, plain_texts, backrefs))
}

/// Whether a bracket expression of one of `patterns` holds a range with an end
/// that is a byte outside ASCII. In a byte locale that byte is a character of
/// its own, which GNU grep orders by the locale's collation.
fn holds_range_with_byte_end(patterns: &[Vec<u8>]) -> bool {
	patterns.iter().any(|pattern| {
		let mut bytes = pattern.iter().copied().peekable();
		while let Some(byte) = bytes.next() {
			match byte {
				b'\\' => {
					bytes.next();
				},
				b'[' if bracket_has_range_with_byte_end(&mut bytes) => return true,
				_ => {},
			}
		}
		false
	})
}

/// Reads one bracket expression after its `[` and tells whether it holds a
/// range with an end that is a byte outside ASCII: the `-` after a member and
/// before another, in the order POSIX gives, with `\` an ordinary member and a
/// class or collating element ending no range.
fn bracket_has_range_with_byte_end(
	bytes: &mut std::iter::Peekable<impl Iterator<Item = u8>>,
) -> bool {
	bytes.next_if_eq(&b'^');
	let mut member = bytes.next_if_eq(&b']');
	while let Some(byte) = bytes.next() {
		match byte {
			b']' => return false,
			b'[' if matches!(bytes.peek(), Some(b':' | b'.' | b'=')) => {
				let kind = bytes.next().unwrap_or(b':');
				let mut previous = 0;
				for next in bytes.by_ref() {
					if previous == kind && next == b']' {
						break;
					}
					previous = next;
				}
				member = None;
			},
			b'-' if member.is_some() && bytes.peek().is_some_and(|&next| next != b']') => {
				let end = bytes.next().unwrap_or(b']');
				if end >= 0x80 || member.is_some_and(|start| start >= 0x80) {
					return true;
				}
				member = None;
			},
			other => member = Some(other),
		}
	}
	false
}

/// Compile all patterns using the last-selected matcher mode, and the regex
/// that extends the matches `-o` prints; see [`build_longest`].
fn build_matcher(
	host: &Host,
	patterns: &[Vec<u8>],
	cli: &GrepArgs,
	mode: MatchMode,
	ignore_case: bool,
	prints_matches: bool,
) -> Result<(GrepMatcher, Option<meta::Regex>), String> {
	let (mut matcher, longest) = build_matcher_inner(host, patterns, cli, mode, ignore_case, prints_matches)?;
	// Under `-i` with a word check in a locale whose case table has such a
	// letter, a line that holds one is read by S's matcher, whatever the
	// pattern holds; a pattern that holds one has every line read by it
	// ([`crate::legacy`]). Where the patterns are read by character, so is a
	// line that holds an unfinished form of a character: GNU grep's regex, which
	// `-w` asks for the word, finds no match beside one under `-i`, as S does.
	if ignore_case
		&& cli.word
		&& !cli.line_regexp
		&& !crate::locale::ctype_is_utf8(host)
		&& let GrepMatcher::Rust(rust) = &mut matcher
		&& rust.words.is_some()
	{
		let letters = if matches!(mode, MatchMode::Extended | MatchMode::Fixed) {
			crate::locale::ByteLocale::ask(host)
				.filter(|locale| locale.is_multibyte() && locale.case_table_lengthens())
				.and_then(|locale| locale.multibyte_words())
		} else {
			None
		};
		// S's matcher reads the patterns as an ERE: a BRE reads alike where it
		// holds no character that one of the two reads as an operator.
		let unfinished = rust.view.is_some()
			&& (mode == MatchMode::Extended
				|| (mode == MatchMode::Default
					&& patterns.iter().all(|pattern| !pattern.iter().any(|byte| b"\\+?|(){}".contains(byte)))));
		if letters.is_some() || unfinished {
			let matcher = crate::legacy::matcher(
				patterns,
				mode == MatchMode::Fixed,
				ignore_case,
				false,
				true,
				cli.null_data,
			)?;
			rust.legacy = Some(Arc::new(LegacyLines { matcher, letters, unfinished }));
		}
	}
	Ok((matcher, longest))
}

fn build_matcher_inner(
	host: &Host,
	patterns: &[Vec<u8>],
	cli: &GrepArgs,
	mode: MatchMode,
	ignore_case: bool,
	prints_matches: bool,
) -> Result<(GrepMatcher, Option<meta::Regex>), String> {
	let utf8 = crate::locale::ctype_is_utf8(host);
	if mode == MatchMode::Perl {
		// Without UTF PCRE2 reads each byte as a character; with UTF it
		// refuses a pattern that is not UTF-8, as in GNU grep.
		let patterns = patterns
			.iter()
			.map(|pattern| {
				if !utf8 {
					return Ok(perl_bytes(pattern));
				}
				let text = std::str::from_utf8(pattern)
					.map_err(|_| "-P supports only UTF-8 patterns in a UTF-8 locale".to_owned())?;
				Ok(perl_ascii_digits(text, utf8).into_owned())
			})
			.collect::<Result<Vec<_>, String>>()?;
		let mut builder = PcreMatcherBuilder::new();
		builder
			.caseless(ignore_case)
			.word(cli.word && !cli.line_regexp)
			.whole_line(cli.line_regexp)
			.utf(utf8)
			.ucp(utf8)
			.jit_if_available(pcre2_jit_enabled(host.var("OMP_PCRE2_JIT")));
		return builder
			.build_many(&patterns)
			.map(|matcher| (GrepMatcher::Pcre(matcher), None))
			.map_err(|error| error.to_string());
	}

	// In a byte locale that GNU grep orders by a collation table (not C or
	// POSIX) and that cannot be asked, a range with an end that is a byte reads
	// as S reads it: the pattern is text, each byte that is not UTF-8 is U+FFFD
	// (`lossy`), and the engine reads the range as written and folds case; GNU
	// orders such an end by the locale's collation. Where the locale can be
	// asked its C library reads the range ([`ByteReader`]). Case is read as in
	// the byte locale: Turkish case rules are asked for only where `-i` folds
	// case in a UTF-8 locale, `ı` being a case of `I` alone there. In a byte
	// locale the C library says what a byte is ([`ByteReading`]).
	let codepoint = crate::locale::collation_is_codepoint(host);
	let byte_locale = !utf8;
	let loaded = if byte_locale { crate::locale::ByteLocale::ask(host) } else { None };
	let utf8 = utf8
		|| (mode != MatchMode::Fixed
			&& !codepoint
			&& loaded.is_none()
			&& holds_range_with_byte_end(patterns));
	let turkic = !byte_locale && utf8 && ignore_case && crate::locale::ctype_is_turkic(host);
	// A multibyte locale that is not UTF-8 reads `.` and a negated bracket
	// expression by character, through a view of each line
	// ([`PatternReading::read_by_character`]); the view is made where a
	// pattern holds either. The other characters of the patterns are ASCII,
	// or characters of the locale that the view names
	// ([`crate::locale::CharacterView::name_characters`]); a pattern with
	// anything else keeps the byte reading.
	let view = (!utf8
		&& matches!(mode, MatchMode::Default | MatchMode::Extended)
		&& patterns.iter().any(|pattern| {
			pattern.contains(&b'.') || pattern.windows(2).any(|pair| pair == b"[^")
		}))
	.then(|| loaded.as_ref().and_then(crate::locale::ByteLocale::character_view))
	.flatten()
	.map(Arc::new);
	// The translators read text: outside a UTF-8 locale (the C locale) each
	// byte is a character, as GNU grep reads it, and in a UTF-8 one a byte that
	// is not UTF-8 stands in as a character no pattern holds.
	let bytes = if utf8 {
		None
	} else if let Some(locale) = loaded {
		Some(ByteReading::Locale(locale))
	} else if ignore_case {
		crate::locale::turkic_byte_upper_cases(host).map(ByteReading::Cases)
	} else {
		None
	};
	let reading = PatternReading::new(
		patterns,
		utf8,
		byte_locale && utf8,
		ignore_case,
		turkic,
		codepoint,
		bytes,
	)
	.with_terminator(if cli.null_data { b'\0' } else { b'\n' })
	.with_word(cli.word && !cli.line_regexp);
	// Under `-i` with a word check, a pattern that holds a letter whose upper
	// case takes more bytes than it does takes S's own matcher, which answers
	// as S does ([`crate::legacy`]).
	if reading.byte_words
		&& ignore_case
		&& cli.word
		&& !cli.line_regexp
		&& matches!(mode, MatchMode::Extended | MatchMode::Fixed)
	{
		let matcher = crate::legacy::matcher(
			patterns,
			mode == MatchMode::Fixed,
			ignore_case,
			cli.line_regexp,
			cli.word,
			cli.null_data,
		)?;
		let terminator = reading.terminator;
		return Ok((
			GrepMatcher::Rust(RustMatcher {
				regex: Some(matcher),
				words: None,
				wide: None,
				backrefs: None,
				longest: None,
				terminator,
				edges: None,
				legacy: None,
				view: None,
				filter: None,
				plain: None,
				lazy: false,
			}),
			None,
		));
	}
	let texts: Vec<String> = patterns.iter().map(|pattern| reading.text(pattern)).collect();
	// In a UTF-8 locale that collates (not C.UTF-8, whose order is by code
	// point) GNU grep gives a bracket expression with a range to the C
	// library's regex, which reads the range by the locale's collation
	// sequence: `[]-A]` holds `]` and the letters before `A` in en_US.UTF-8
	// though `]` follows `A` by code point, and `[A-a]` is refused there.
	// Where the locale can be asked, each range of ASCII ends is written as
	// the ASCII characters that the C library holds in it, or refused as it
	// refuses it ([`bre::ranges_by_library`]); a range with another end is
	// read as it was.
	let collating_utf8 = !byte_locale
		&& utf8
		&& !codepoint
		&& matches!(mode, MatchMode::Default | MatchMode::Extended)
		&& texts.iter().any(|text| text.contains('[') && text.contains('-'));
	let asked = if collating_utf8 { crate::locale::ByteLocale::ask(host) } else { None };
	let ranged: Vec<std::borrow::Cow<'_, str>> = match &asked {
		Some(locale) => {
			use crate::locale::ListedBytes;
			let mut ask = |bracket: &str| match locale.list_bytes(
				bracket.as_bytes(),
				ignore_case,
				reading.terminator,
			) {
				ListedBytes::Bytes(held) => bre::RangeAnswer::Members(
					(1..0x80u8).filter(|&byte| held[usize::from(byte)]).map(char::from).collect(),
				),
				ListedBytes::InvalidRange => bre::RangeAnswer::Refused,
				ListedBytes::Unread => bre::RangeAnswer::Unread,
			};
			texts
				.iter()
				.map(|text| bre::ranges_by_library(text, ignore_case, turkic, &mut ask))
				.collect::<Result<_, _>>()
				.map_err(|e: bre::BreError| e.message().to_owned())?
		},
		None => texts.iter().map(|text| text.as_str().into()).collect(),
	};
	// Under `-i` a range with an end outside ASCII is left to the engine, as S
	// reads it, where GNU orders by a collation table; a byte outside UTF-8 in
	// a UTF-8 locale is still refused, as GNU refuses it. So is a range that
	// starts at one of ``[ \ ] ^ _ ` `` and ends at a lower-case letter
	// (`[\-a]`), which runs backwards once upper-cased by code point but not by
	// a collation table, which sorts punctuation before letters: that is the
	// reading where the C library cannot be asked, as a range of ASCII ends is
	// otherwise written as its members above.
	let as_written = |c: char| {
		!codepoint
			&& (matches!(c, '[' | '\\' | ']' | '^' | '_' | '`') || (!c.is_ascii() && reading.byte(c).is_none()))
	};
	// What GNU grep refuses in the brackets of a pattern (`-E` where `extended`).
	// A byte locale read through its C library refuses a range where the
	// library does, which orders it by the locale's collation and, under `-i`,
	// folds the ends by the locale's own table (`i` folds to `0xDD` in
	// tr_TR.ISO-8859-9, not to `I`): [`ByteReader`] asks it of each bracket
	// expression it reads, and for a pattern with a back-reference, of which
	// it reads only the brackets with a byte end, the check asks it of the
	// whole pattern.
	let library = match &reading.bytes {
		Some(ByteReading::Locale(locale)) => Some(locale),
		_ => None,
	};
	let check_ranges = |text: &str, extended: bool| -> Result<(), bre::BreError> {
		bre::check_brackets(
			text,
			ignore_case && library.is_none(),
			codepoint && library.is_none(),
			as_written,
		)?;
		match library {
			Some(locale) if has_backreference(text) => {
				let bytes: Vec<u8> =
					text.chars().filter_map(|c| u8::try_from(u32::from(c)).ok()).collect();
				if locale.refuses_range(&bytes, extended, ignore_case) {
					return Err(bre::BreError::InvalidRangeEnd);
				}
				Ok(())
			},
			_ => Ok(()),
		}
	};

	// Under `-v` or `-L` an empty pattern list (`-f` of an empty file) is still
	// searched, and must match nothing. `grep-regex` folds case by parsing the
	// patterns joined by `|`, which for none is the empty regex: it matches
	// every line. Unfolded, the list compiles to an empty alternation. In a
	// UTF-8 locale the patterns hold GNU's case counterparts, which the
	// matcher's own case folding would widen ([`PatternReading::finish`]), and
	// so do those of a byte locale that is read through its C library.
	let fold = ignore_case && !utf8 && !matches!(reading.bytes, Some(ByteReading::Locale(_)));
	let mut builder = RegexMatcherBuilder::new();
	builder
		.case_insensitive(fold && !patterns.is_empty())
		.unicode(utf8)
		.word(cli.word && !cli.line_regexp)
		.whole_line(cli.line_regexp);
	if cli.null_data {
		builder.line_terminator(Some(b'\0'));
	}
	if mode == MatchMode::Fixed {
		let escaped: Vec<String> =
			texts.iter().map(|text| reading.read(regex::escape(text).into())).collect();
		return builder
			.build_many(&escaped)
			.map(|matcher| {
				let longest = build_longest(prints_matches, &escaped, cli, fold, utf8);
				(rust_matcher(Some(matcher), &escaped, None, cli, &reading), longest)
			})
			.map_err(|error| error.to_string());
	}

	// In a UTF-8 locale the letter classes are glibc's, where the patterns of
	// the search (`-e` and `-f`) build with them together within
	// `UTF8_ALPHA_SIZE_LIMIT`; elsewhere every pattern is built as before,
	// with the ASCII classes.
	let letters = utf8 && texts.iter().any(|text| text.contains("[:"));
	// An operator after `` \` `` or `\'` reads as GNU grep reads it for the
	// whole list. Where `-o` prints matches, GNU prints those it finds with an
	// interval without a least count read as text after the anchor, in the
	// lines it selects with the anchor repeated; in C.UTF-8, where a pattern
	// holds a byte that is not UTF-8, it selects a line only where both
	// readings match it. The builtin finds the matches so (see
	// `EscapeInterval::Both`); where no line holds one it exits 1, and GNU 0
	// if it selected one.
	let escape_interval =
		match bre::grep_escape_interval(&texts, utf8, cli.word && !cli.line_regexp) {
			bre::EscapeInterval::Repeated
				if prints_matches
					|| (utf8 && patterns.iter().any(|pattern| std::str::from_utf8(pattern).is_err())) =>
			{
				bre::EscapeInterval::Both { words_anywhere: utf8 }
			},
			reading => reading,
		};
	// Under `-i` an escaped character with no meaning and a different upper
	// case in the locale matches no text in any pattern of a list that holds a
	// back-reference, as GNU reads it. In a byte locale that is a letter the
	// C library upper-cases (`\d`, and a byte such as 0xE4 in de_DE.ISO-8859-1);
	// in the C locale and a UTF-8 one it is an ASCII lower-case letter, and a
	// non-ASCII one (`\é`) is itself, as GNU matches it.
	let cased = |c: char| match &reading.bytes {
		Some(ByteReading::Locale(locale)) => {
			u8::try_from(u32::from(c)).is_ok_and(|byte| locale.upper[usize::from(byte)] != byte)
		},
		Some(ByteReading::Cases(table)) => {
			u8::try_from(u32::from(c)).is_ok_and(|byte| table[usize::from(byte)] != byte)
		},
		None => c.is_ascii_lowercase(),
	};
	let stray = bre::grep_stray_letter(&texts, ignore_case, &cased);
	if mode == MatchMode::Default {
		// BRE is a distinct dialect, not ERE with different escaping: `\+` is
		// the operator and a bare `+` is a literal. Translating through the
		// shared BRE module is what makes `grep 'fo+'` mean "fo+" and
		// `grep '^+'` mean a leading plus, as GNU and BSD grep both do.
		//
		// The ORIGINAL patterns are handed to the fallback: a literal match of
		// a pattern the engine refuses has to be the user's own text.
		let translated: Vec<String> = ranged
			.iter()
			.map(|text| {
				check_ranges(text, false)?;
				bre::bre_to_ere(
					text,
					bre::Backrefs::Unsupported,
					bre::LoneBrace::Literal,
					bre::Haystack::Lines,
					escape_interval,
					stray,
				)
			})
			.collect::<Result<_, _>>()
			.map_err(|e: bre::BreError| e.message().to_owned())?;
		// The `regex` crate cannot run a back-reference: `Backrefs` searches the
		// patterns that hold one, and the `regex` crate the others.
		let (translated, texts, backrefs) =
			split_back_references(translated, &texts, &reading, cli, ignore_case, utf8)?;
		if translated.is_empty() && backrefs.is_some() {
			return Ok((rust_matcher(None, &translated, backrefs, cli, &reading), None));
		}
		if letters {
			let with_letters: Vec<String> =
				translated.iter().map(|ere| reading.read(ere.into())).collect();
			let bounded = utf8_alpha_builder(&builder);
			if let Ok((matcher, sanitized)) =
				build_default_matcher(&bounded, &with_letters, &texts, &reading, TooBig::Refused)
			{
				let compiled = sanitized.as_deref().unwrap_or(&with_letters);
				let longest = build_longest(prints_matches, compiled, cli, fold, utf8);
				let matcher = rust_matcher(Some(matcher), compiled, backrefs, cli, &reading);
				return Ok((matcher, longest));
			}
		}
		// Where `.` and a negated bracket expression are read by character,
		// `plain` is the patterns as bytes, as they were read before: it
		// chooses the lines of ASCII. A search with no view needs no second
		// translation.
		let mut plain: Vec<String> = Vec::new();
		if backrefs.is_none()
			&& let Some(view) = &view
		{
			let refused = reading.refused.get();
			plain = translated.iter().map(|ere| reading.read_ascii_classes(ere.into())).collect();
			reading.refused.set(refused);
			reading.read_by_character(view, &translated);
		}
		let raw = reading.raw_patterns(&translated);
		let translated: Vec<String> =
			translated.iter().map(|ere| reading.read_ascii_classes(ere.into())).collect();
		if reading.refused.get() {
			return Err(bre::BreError::InvalidRangeEnd.message().to_owned());
		}
		let (matcher, sanitized) =
			build_default_matcher(&builder, &translated, &texts, &reading, TooBig::Literal)?;
		let compiled = sanitized.as_deref().unwrap_or(&translated);
		let longest = build_longest(prints_matches, compiled, cli, fold, utf8);
		let matcher = with_filter(
			rust_matcher(Some(matcher), compiled, backrefs, cli, &reading),
			&builder,
			raw.filter(|_| sanitized.is_none()),
			plain,
		);
		return Ok((matcher, longest));
	}

	// The `regex` crate reads an ERE's repetition otherwise than GNU grep: it
	// refuses `{a}` and `*x`. The translation reads each as GNU does, and a
	// bracket expression GNU refuses is refused first. A backslash in a bracket
	// expression is an ordinary member for GNU grep, as the translation of a
	// BRE reads it. In a byte locale, whose C library gives the bytes of each
	// range ([`ByteReader`]), the translation keeps it one. In the C locale and
	// a UTF-8 one it does too, but for a bracket expression with a range that
	// has a backslash for an end (`[i-\xdd]`): there the engine's escape stays,
	// as the engine refuses a range that GNU folds under `-i` or orders by
	// collation, where the doubled backslash would answer worse than it does.
	let backslash = if matches!(reading.bytes, Some(ByteReading::Locale(_))) {
		bre::BracketBackslash::Member
	} else {
		bre::BracketBackslash::MemberUnlessRange
	};
	let translated = ranged
		.iter()
		.map(|text| {
			check_ranges(text, true)?;
			bre::ere_to_rust(text, escape_interval, stray, backslash)
		})
		.collect::<Result<Vec<_>, _>>()
		.map_err(|e: bre::BreError| e.message().to_owned())?;
	// The `regex` crate cannot run a back-reference: `Backrefs` searches the
	// patterns that hold one, and the `regex` crate the others.
	let (translated, _, backrefs) =
		split_back_references(translated, &texts, &reading, cli, ignore_case, utf8)?;
	if translated.is_empty() && backrefs.is_some() {
		return Ok((rust_matcher(None, &translated, backrefs, cli, &reading), None));
	}
	if letters {
		let with_letters: Vec<String> =
			translated.iter().map(|ere| reading.read((&**ere).into())).collect();
		if let Ok(matcher) = utf8_alpha_builder(&builder).build_many(&with_letters) {
			let longest = build_longest(prints_matches, &with_letters, cli, fold, utf8);
			let matcher = rust_matcher(Some(matcher), &with_letters, backrefs, cli, &reading);
			return Ok((matcher, longest));
		}
	}
	// Where `.` and a negated bracket expression are read by character,
	// `plain` is the patterns as bytes, as they were read before: it chooses
	// the lines of ASCII. A search with no view needs no second translation.
	let mut plain: Vec<String> = Vec::new();
	if backrefs.is_none()
		&& let Some(view) = &view
	{
		let refused = reading.refused.get();
		plain = translated.iter().map(|ere| reading.read_ascii_classes((&**ere).into())).collect();
		reading.refused.set(refused);
		reading.read_by_character(view, &translated);
	}
	let raw = reading.raw_patterns(&translated);
	let patterns: Vec<String> =
		translated.iter().map(|ere| reading.read_ascii_classes((&**ere).into())).collect();
	if reading.refused.get() {
		return Err(bre::BreError::InvalidRangeEnd.message().to_owned());
	}

	builder
		.build_many(&patterns)
		.map(|matcher| {
			let longest = build_longest(prints_matches, &patterns, cli, fold, utf8);
			let matcher = rust_matcher(Some(matcher), &patterns, backrefs, cli, &reading);
			(with_filter(matcher, &builder, raw, plain), longest)
		})
		.map_err(|error| error.to_string())
}

/// The regex that extends each match `-o` prints to the longest one that
/// starts where it does, as GNU grep prints it: the engine takes the first
/// pattern, and the first alternative, that matches at a position. It is the
/// alternation of the `patterns` the engine compiled, read as the engine reads
/// them (with Unicode where `utf8`), under [`MatchKind::All`], so that a
/// search anchored at a match's start ends at the last match there. `None`
/// where `-o` prints no match (`!prints_matches`) or no match can be longer
/// than the engine's: under `-x`, for one pattern with no alternative and no
/// repetition, or when it does not compile.
fn build_longest<P: AsRef<str>>(
	prints_matches: bool,
	patterns: &[P],
	cli: &GrepArgs,
	ignore_case: bool,
	utf8: bool,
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
		.syntax(syntax::Config::new().case_insensitive(ignore_case).unicode(utf8).utf8(false))
		.build(&pattern)
		.ok()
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

fn pattern_file_lines(bytes: &[u8]) -> Vec<String> {
	if bytes.is_empty() {
		return Vec::new();
	}
	String::from_utf8_lossy(bytes)
		.split_terminator('\n')
		.map(str::to_owned)
		.collect()
}

/// The patterns of a `-f` file, as bytes: a pattern need not be UTF-8.
fn pattern_file_patterns(bytes: &[u8]) -> Vec<Vec<u8>> {
	if bytes.is_empty() {
		return Vec::new();
	}
	let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
	bytes.split(|&byte| byte == b'\n').map(<[u8]>::to_vec).collect()
}

/// The patterns of a pattern argument, one to a line, as bytes.
fn argument_lines(pattern: &OsStr) -> impl Iterator<Item = Vec<u8>> {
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
			patterns.extend(argument_lines(pattern));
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
	patterns.extend(argument_lines(pattern));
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
			files.push(RuleSpec { index, include: true, pattern: pattern.clone() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude") {
		for (index, pattern) in indices.zip(&cli.exclude) {
			files.push(RuleSpec { index, include: false, pattern: pattern.clone() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude_from") {
		for (index, path) in indices.zip(&cli.exclude_from) {
			for pattern in pattern_file_lines(&read_auxiliary_file(host, path).await?) {
				files.push(RuleSpec { index, include: false, pattern });
			}
		}
	}

	let mut dirs = Vec::new();
	if let Some(indices) = matches.indices_of("include_dir") {
		for (index, pattern) in indices.zip(&cli.include_dir) {
			dirs.push(RuleSpec { index, include: true, pattern: pattern.clone() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude_dir") {
		for (index, pattern) in indices.zip(&cli.exclude_dir) {
			dirs.push(RuleSpec { index, include: false, pattern: pattern.clone() });
		}
	}
	Ok((files, dirs))
}

fn compile_rules(mut specs: Vec<RuleSpec>) -> Result<Vec<PathRule>, String> {
	specs.sort_by_key(|spec| spec.index);
	specs
		.into_iter()
		.map(|spec| {
			Glob::new(&spec.pattern)
				.map(|glob| PathRule { include: spec.include, matcher: glob.compile_matcher() })
				.map_err(|error| format!("{}: {error}", spec.pattern))
		})
		.collect()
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
	if let GrepMatcher::Rust(rust) = &mut matcher {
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
		GrepMatcher::Rust(matcher) => execute_search(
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
		GrepMatcher::Pcre(matcher) => execute_search(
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
	/// search get the Unicode letters only while they fit in
	/// `UTF8_ALPHA_SIZE_LIMIT` together, and past it the ASCII class, as
	/// before. The bound admits 42 copies, with `-i` or without: on the line
	/// `é` GNU grep 3.11 counts 1 with 42 copies and with 43, and this grep
	/// counts 1 with 42 and 0 with 43, as the ASCII class does. A search past
	/// the engine's own limit matches `a`, as in GNU grep. Regressed: it
	/// exited 2, or matched only its own text and counted 0 with no message.
	#[tokio::test(flavor = "multi_thread")]
	async fn repeated_letters_past_the_size_bound_are_ascii() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("classes"), "[[:alpha:]]\\{1,40\\}\n".repeat(100)).unwrap();
		let mut failed = Vec::new();
		for (args, stdin, expected) in [
			// Just inside the bound, and just past it.
			(&["-c", r"[[:alpha:]]\{1,42\}"][..], "é\n", (0, "1\n")),
			(&["-c", r"[[:alpha:]]\{1,43\}"], "é\n", (1, "0\n")),
			(&["-ci", r"[[:alpha:]]\{1,42\}"], "é\n", (0, "1\n")),
			(&["-ci", r"[[:alpha:]]\{1,43\}"], "é\n", (1, "0\n")),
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
			host.set_test_var("LC_ALL", "C.UTF-8");
			let code = run_parsed(args, &mut host).await;
			let (out, err) = (capture.out(), capture.err());
			if (code, out.as_str()) != expected {
				failed.push(format!("grep {args:?} on {stdin:?}: {code}, {out:?}: {err}"));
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

	/// In the C locale each byte is a character, so on a line that is not
	/// UTF-8 `.`, a bracket expression, `-w`'s word edges, `-P` and the
	/// longest match `-o` prints read the bytes 0xE9 and 0xC3 one character
	/// each, and `[^\351]` holds every byte but 0xE9. Failure mode: such a
	/// line was read as UTF-8, where neither byte is a character, so `f.o`
	/// skipped `f\xe9o`, `-w caf` found `caf` inside a word, `-P` matched
	/// nothing there, `-o -e f -e f.o` printed `f`, and `-c '[^\351]'` did not
	/// count all five lines. Each expectation is GNU grep 3.11's stdout under
	/// `LC_ALL=C`.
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
	/// that is not UTF-8, beside a pattern byte that is not UTF-8 too.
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
			assert_eq!(
				run_in_locale(args, stdin.as_bytes(), locale).await,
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
				let vars = [("LC_ALL", "C.UTF-8")];
				let (code, out, _) =
					crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
				let shown: Vec<String> =
					args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				assert_eq!((code, out.as_slice()), (0, expected), "LC_ALL=C.UTF-8 grep {shown:?}");
			}
		}
	}

	/// GNU grep 3.11's answers, measured in locales made with `localedef`. In
	/// one with Turkish case rules, which take `i` to `İ` (tr_TR.UTF-8,
	/// az_AZ.UTF-8, crh_UA.UTF-8, ku_TR.UTF-8, tt_RU.UTF-8@iqtelif), `-i` takes
	/// the dotless `ı` as a case of `I` alone, so `i` does not match it, as a
	/// pattern letter, a word, through `-F` or `-E`, or as a member of a list,
	/// and `[h-j]` does not hold it; `ı` does not match `i` either. az_IR.UTF-8,
	/// an Azerbaijani locale without those rules, takes `ı` as a case of `i` too,
	/// as other UTF-8 locales do. The test runs tr_TR.UTF-8 and crh_UA.UTF-8 for
	/// those rules and az_IR.UTF-8 for an Azerbaijani locale without them, each
	/// where the system loads it. glibc's data gives the first two Turkish case
	/// rules, so there a probe that misses them fails the test; elsewhere such a
	/// locale is skipped. A test host has no environment of its own, so each
	/// takes the process's `LOCPATH`, which names where such locales are made.
	/// Regressed: `-i` took `ı` as a case of `i` in every UTF-8 locale.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_dotless_i_is_no_case_of_i_under_turkish_case_rules() {
		let locpath = std::env::var("LOCPATH").ok();
		let host_in = |locale: &str, stdin: &str| {
			let (mut host, capture) = Host::for_test_async("grep", stdin, "/");
			host.set_test_var("LC_ALL", locale);
			if let Some(locpath) = &locpath {
				host.set_test_var("LOCPATH", locpath);
			}
			(host, capture)
		};
		for (locale, turkish) in
			[("tr_TR.UTF-8", true), ("crh_UA.UTF-8", true), ("az_IR.UTF-8", false)]
		{
			let (probe, _) = host_in(locale, "");
			if !crate::locale::ctype_is_utf8(&probe) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			if turkish && !crate::locale::ctype_is_turkic(&probe) {
				assert!(
					!cfg!(all(target_os = "linux", target_env = "gnu")),
					"{locale} loads here without Turkish case rules"
				);
				eprintln!("skipping: the {locale} locale has no Turkish case rules here");
				continue;
			}
			for (args, stdin, under_turkish_rules, otherwise) in [
				(&["-ic", "i"][..], "\u{131}\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-iwc", "i"], "\u{131}\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-iFc", "i"], "\u{131}\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-iEc", "i|x"], "\u{131}\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-ic", "[i]"], "\u{131}\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-ic", "[^i]"], "\u{131}\n", (0, "1\n"), Some((1, "0\n"))),
				(&["-Eic", "[h-j]"], "\u{131}\n", (1, "0\n"), None),
				(&["-ic", "\u{131}"], "i\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-iwc", "\u{131}"], "i\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-ic", "[\u{131}]"], "i\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-ic", "[^\u{131}]"], "i\n", (0, "1\n"), Some((1, "0\n"))),
				(&["-ic", r"\(i\)\1"], "ii\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-ic", r"\(i\)\1"], "iix\n", (0, "1\n"), Some((0, "1\n"))),
				(&["-ic", r"\([a-z]\)\1"], "ii\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-ic", r"\(.\)\1.*"], "ii\n", (1, "0\n"), Some((0, "1\n"))),
				(&["-ic", r"\(.\)\1.*"], "iii\n", (0, "1\n"), Some((0, "1\n"))),
				(&["-ic", r"\(a\)\1i"], "aai\n", (0, "1\n"), Some((0, "1\n"))),
				(&["-ic", r"\(a\)\1"], "aai\n", (0, "1\n"), Some((0, "1\n"))),
				(&["-ic", r"\(a\)x\1i"], "axai\n", (0, "1\n"), Some((0, "1\n"))),
				(&["-ic", "[I-Z]"], "\u{131}\n", (0, "1\n"), None),
				// Outside Turkish case rules, C.UTF-8's rows pin these.
				(&["-ic", "I"], "\u{131}\n", (0, "1\n"), None),
				(&["-ic", "\u{131}"], "I\n", (0, "1\n"), None),
				(&["-ic", "[^I]"], "\u{131}\n", (1, "0\n"), None),
			] {
				let Some(expected) = (if turkish { Some(under_turkish_rules) } else { otherwise })
				else {
					continue;
				};
				let (mut host, capture) = host_in(locale, stdin);
				let code = run_parsed(args, &mut host).await;
				assert_eq!(
					(code, capture.stdout()),
					(expected.0, expected.1.as_bytes().to_vec()),
					"LC_ALL={locale} grep {args:?} on {stdin:?}: {}",
					capture.err()
				);
			}
		}
	}

	/// GNU grep 3.11 reads the same locale the same way whichever way the shell
	/// names where it is made. A shell whose `LOCPATH` differs from the
	/// process's own (here with a trailing `/`) loads data this process cannot
	/// ask, so the name decides: `tr_TR.UTF-8` and `crh_UA.UTF-8` have Turkish
	/// case rules, `az_IR.UTF-8` has not. Regressed: such a shell read as one
	/// without them. The rows run where the system loads the locale.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_turkish_case_rules_are_read_from_the_name_where_the_locale_cannot_be_asked() {
		let Some(locpath) = std::env::var("LOCPATH").ok() else {
			eprintln!("skipping: no LOCPATH names where the locales are made");
			return;
		};
		for (locale, turkish) in
			[("tr_TR.UTF-8", true), ("crh_UA.UTF-8", true), ("az_IR.UTF-8", false)]
		{
			let (mut host, capture) = Host::for_test_async("grep", "\u{131}\n", "/");
			host.set_test_var("LC_ALL", locale);
			host.set_test_var("LOCPATH", &format!("{locpath}/"));
			if !crate::locale::ctype_is_utf8(&host) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			let code = run_parsed(&["-ic", "i"], &mut host).await;
			let expected = if turkish { (1, "0\n") } else { (0, "1\n") };
			assert_eq!(
				(code, capture.stdout()),
				(expected.0, expected.1.as_bytes().to_vec()),
				"LC_ALL={locale} grep -ic i on \u{131}: {}",
				capture.err()
			);
		}
	}

	/// GNU grep 3.11's answers, measured in locales made with `localedef`.
	/// Outside C and C.UTF-8 GNU reads a range under `-i` by the locale's
	/// collation order, where in them it reads it by the code points of its ends
	/// in upper case: `ı` is no member of `[!-~]` in az_IR.UTF-8, de_DE.UTF-8 and
	/// en_US.UTF-8, and a `[^!-~]` holds it. The release reads such a range as
	/// the engine does, which gives these answers. Each runs where the system
	/// loads the locale, and a test host takes the process's `LOCPATH`.
	/// Regressed: a range was read by the code points of its ends in upper case
	/// in every UTF-8 locale.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_range_under_i_is_read_as_the_engine_reads_it_outside_code_point_order() {
		let locpath = std::env::var("LOCPATH").ok();
		for locale in ["az_IR.UTF-8", "de_DE.UTF-8", "en_US.UTF-8"] {
			let host_in = |stdin: &str| {
				let (mut host, capture) = Host::for_test_async("grep", stdin, "/");
				host.set_test_var("LC_ALL", locale);
				if let Some(locpath) = &locpath {
					host.set_test_var("LOCPATH", locpath);
				}
				(host, capture)
			};
			let (probe, _) = host_in("");
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set)
			{
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for (args, stdin, expected) in [
				(&["-ic", "[!-~]"][..], "\u{131}\n", (1, "0\n")),
				(&["-ic", "[^!-~]"], "\u{131}\n", (0, "1\n")),
			] {
				let (mut host, capture) = host_in(stdin);
				let code = run_parsed(args, &mut host).await;
				assert_eq!(
					(code, capture.stdout()),
					(expected.0, expected.1.as_bytes().to_vec()),
					"LC_ALL={locale} grep {args:?} on {stdin:?}: {}",
					capture.err()
				);
			}
		}
	}

	/// GNU grep 3.11 refuses a bracket range whose end is a byte outside UTF-8,
	/// with exit 2, in a UTF-8 locale. Outside C and C.UTF-8 the release reads
	/// such a range as written, as S does, which counts 0 for `_` in `[a-\xff]`
	/// under `-i`; read by the upper case of its ends it counted 1. Each runs
	/// where the system loads the locale, and a test host takes the process's
	/// `LOCPATH`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_range_with_a_byte_end_reads_as_written_outside_code_point_order() {
		use std::os::unix::ffi::OsStrExt as _;

		let locpath = std::env::var("LOCPATH").ok();
		for locale in ["az_IR.UTF-8", "de_DE.UTF-8", "en_US.UTF-8"] {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set)
			{
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			let argv = [OsStr::new("grep"), OsStr::new("-ic"), OsStr::from_bytes(b"[a-\xff]")];
			let (code, out, _) =
				crate::host::run_extra_bytes(&argv, b"_\n", Path::new("/"), &vars).await;
			assert_eq!(
				(code, out.as_slice()),
				(1, &b"0\n"[..]),
				"LC_ALL={locale} grep -ic '[a-\\xff]' on \"_\""
			);
		}
	}

	/// GNU grep 3.11 reads a range in de_DE.ISO-8859-1 by the locale's
	/// collation, and so does S, over characters, where an end is a byte
	/// outside ASCII: none of these nine commands finds a match, and none is an
	/// error (two have no `-i`). The release read such a range by the values
	/// of its bytes, so four counted 1 where a byte lay between the ends, and
	/// five refused a range whose ends it took backwards. Each runs where the
	/// system loads the locale, and a test host takes the process's `LOCPATH`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_range_with_a_byte_end_in_a_collated_byte_locale_answers_as_gnu() {
		use std::os::unix::ffi::OsStrExt as _;

		let mut vars = vec![("LC_ALL", "de_DE.ISO-8859-1")];
		let locpath = std::env::var("LOCPATH").ok();
		if let Some(locpath) = &locpath {
			vars.push(("LOCPATH", locpath.as_str()));
		}
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		for (key, value) in &vars {
			probe.set_test_var(key, value);
		}
		if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set)
		{
			eprintln!("skipping: the de_DE.ISO-8859-1 locale is not installed");
			return;
		}
		let mut differ = Vec::new();
		for (flags, pattern, stdin) in [
			(&b"-c"[..], &b"[a-\xff]"[..], &b"\xc3\n"[..]),
			(b"-ic", b"[\xff-z]", b"_\n"),
			(b"-ic", b"[\xc3-z]", b"a\n"),
			(b"-ic", b"[\xc3-z]", b"_\n"),
			(b"-ic", b"[\xc3-z]", b"\xff\n"),
			(b"-ic", b"[\xc3-z]", b"\xc4\xb1\n"),
			(b"-ic", b"[\x80-\xff]", b"\xe9\n"),
			(b"-c", b"[\x80-\xff]", b"\xc3\n"),
			(b"-ic", b"[\x80-\xff]", b"\xc3\n"),
		] {
			let argv = [OsStr::new("grep"), OsStr::from_bytes(flags), OsStr::from_bytes(pattern)];
			let (code, out, _) = crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
			if (code, out.as_slice()) != (1, &b"0\n"[..]) {
				differ.push(format!(
					"grep {} {} on {}: ({code}, {})",
					flags.escape_ascii(),
					pattern.escape_ascii(),
					stdin.escape_ascii(),
					out.escape_ascii()
				));
			}
		}
		assert!(differ.is_empty(), "LC_ALL=de_DE.ISO-8859-1, {} of 9 differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// GNU grep 3.11 reads a range by the values of its bytes in the C and
	/// POSIX locales: `\xc3` is in `[a-\xff]`, and one line counts. The release
	/// read it so, and still does where a range with a byte end reads otherwise
	/// in a collated byte locale.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_range_with_a_byte_end_in_the_c_and_posix_locales_reads_by_byte_value() {
		use std::os::unix::ffi::OsStrExt as _;

		for locale in ["C", "POSIX"] {
			let argv = [OsStr::new("grep"), OsStr::new("-c"), OsStr::from_bytes(b"[a-\xff]")];
			let vars = [("LC_ALL", locale)];
			let (code, out, _) = crate::host::run_extra_bytes(&argv, b"\xc3\n", Path::new("/"), &vars).await;
			assert_eq!((code, out.as_slice()), (0, &b"1\n"[..]), "LC_ALL={locale}");
		}
	}

	/// In tr_TR.ISO-8859-9, a byte locale with Turkish case rules, a pattern
	/// with a range that has a byte as an end is read through the locale's C
	/// library, which refuses `[a-\xff]` under `-i` ("Invalid range end"), as
	/// GNU grep 3.11 does with exit 2: `printf 'Ia\n' | grep -ic 'i[a-\xff]'`.
	/// Regressed: it counted 1, as S does. The row runs where the system loads
	/// the locale with those rules, and a test host takes the process's
	/// `LOCPATH`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_with_turkish_case_rules_reads_case_as_a_byte_locale_does() {
		use std::os::unix::ffi::OsStrExt as _;

		let locale = "tr_TR.ISO-8859-9";
		let mut vars = vec![("LC_ALL", locale)];
		let locpath = std::env::var("LOCPATH").ok();
		if let Some(locpath) = &locpath {
			vars.push(("LOCPATH", locpath.as_str()));
		}
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		for (key, value) in &vars {
			probe.set_test_var(key, value);
		}
		let set = matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set);
		if !set || !crate::locale::ctype_is_turkic(&probe) {
			eprintln!("skipping: the {locale} locale is not installed, or has no Turkish case rules here");
			return;
		}
		let argv = [OsStr::new("grep"), OsStr::new("-ic"), OsStr::from_bytes(b"i[a-\xff]")];
		let (code, out, err) = crate::host::run_extra_bytes(&argv, b"Ia\n", Path::new("/"), &vars).await;
		assert_eq!(
			(code, out.as_slice()),
			(2, &b""[..]),
			"LC_ALL={locale} grep -ic 'i[a-\\xff]' on \"Ia\": {}",
			String::from_utf8_lossy(&err)
		);
	}

	/// In tr_TR.ISO-8859-9, a byte locale with Turkish case rules, a negated
	/// bracket expression under `-i` leaves out the bytes outside ASCII that
	/// the locale's table pairs with its members, as GNU grep 3.11 reads it:
	/// `0xDD` (`İ`) is a case of `i`, and `0xFD` (`ı`) of `I`. Regressed: the
	/// matcher folded ASCII alone, so `[^i]` held `0xDD`, and `printf
	/// '\xdd\n' | grep -ic '[^i]'` counted 1 where GNU grep and S count 0. The
	/// rest of the pattern keeps the matcher's folding (`[h-j]` does not hold
	/// `0xDD`, as in GNU grep). The row runs where the system loads the locale
	/// with those rules, and a test host takes the process's `LOCPATH`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_with_turkish_case_rules_takes_the_bytes_of_its_table_as_cases() {
		use std::os::unix::ffi::OsStrExt as _;

		let locale = "tr_TR.ISO-8859-9";
		let mut vars = vec![("LC_ALL", locale)];
		let locpath = std::env::var("LOCPATH").ok();
		if let Some(locpath) = &locpath {
			vars.push(("LOCPATH", locpath.as_str()));
		}
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		for (key, value) in &vars {
			probe.set_test_var(key, value);
		}
		let set = matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set);
		if !set || !crate::locale::ctype_is_turkic(&probe) {
			eprintln!("skipping: the {locale} locale is not installed, or has no Turkish case rules here");
			return;
		}
		// Each row is the count of GNU grep 3.11 in the locale.
		let rows: [(&str, &[u8], &[u8], u8); 19] = [
			// `0xDD` is a case of `i`, so no member of `[^i]`; S counts so too.
			("-ic", b"[^i]", b"\xdd\n", 0),
			("-Eic", b"[^i]", b"\xdd\n", 0),
			("-ic", b"[^ia]", b"\xdd\n", 0),
			("-ic", b"[^i]", b"i\xdd\n", 0),
			// `0xFD` is a case of `I`; S counts so too.
			("-ic", b"[^I]", b"\xfd\n", 0),
			("-Eic", b"[^I]", b"\xfd\n", 0),
			("-ic", b"[^Ia]", b"\xfd\n", 0),
			// Kept: the release before this fix counts as GNU grep does.
			("-ic", b"[^i]", b"a\n", 1),
			("-ic", b"[^i]", b"i\n", 0),
			("-ic", b"[^i]", b"\xe9\n", 1),
			("-ic", b"[^i]", b"\xfd\n", 1),
			("-ic", b"[^I]", b"\xdd\n", 1),
			("-ic", b"[^\xdd]", b"I\n", 1),
			("-ic", b"[h-j]", b"\xdd\n", 0),
			("-ic", b"\xdd", b"I\n", 0),
			("-ic", b"\xdd", b"\xfd\n", 0),
			("-ic", b"\xdd", b"\xdd\n", 1),
			("-ic", b"i", b"i\n", 1),
			("-ic", b"I", b"I\n", 1),
		];
		let mut differ = Vec::new();
		for (flags, pattern, line, count) in rows {
			let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::from_bytes(pattern)];
			let (code, out, _) = crate::host::run_extra_bytes(&argv, line, Path::new("/"), &vars).await;
			let expected = (i32::from(count == 0), format!("{count}\n").into_bytes());
			if (code, &out) != (expected.0, &expected.1) {
				differ.push(format!(
					"grep {flags} {} on {}: expected {count}, got {}",
					pattern.escape_ascii(),
					line.escape_ascii(),
					out.escape_ascii()
				));
			}
		}
		assert!(
			differ.is_empty(),
			"LC_ALL={locale}: {} of {} differ:\n{}",
			differ.len(),
			rows.len(),
			differ.join("\n")
		);
	}

	/// The count of a row of [`differing_rows`] that GNU grep refuses, with
	/// exit 2 and no output.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const REFUSED: u8 = u8::MAX;

	/// The output of a row of [`differing_outputs`] that GNU grep refuses, with
	/// exit 2 and no output.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	const REFUSES: &[u8] = b"\0refused";

	/// Runs `grep` with each row's flags and pattern on its line, in its locale
	/// (`LC_ALL`, with the process's `LOCPATH`), and names the rows whose count
	/// differs from the row's. A locale the system cannot load, or that has not
	/// the case rules of its name, skips its rows.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	async fn differing_rows(rows: &[(&str, &str, &[u8], &[u8], u8)]) -> Vec<String> {
		differing_rows_in("LC_ALL", rows).await
	}

	/// [`differing_rows`] with the locale named by `variable`: `LC_CTYPE` leaves
	/// `LC_COLLATE` at the C locale's, which orders by value.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	async fn differing_rows_in(
		variable: &'static str,
		rows: &[(&str, &str, &[u8], &[u8], u8)],
	) -> Vec<String> {
		use std::os::unix::ffi::OsStrExt as _;

		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		for locale in ["de_DE.ISO-8859-1", "tr_TR.ISO-8859-9"] {
			let mut vars = vec![(variable, locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			let set = matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set);
			if !set || (locale.starts_with("tr_") && !crate::locale::ctype_is_turkic(&probe)) {
				eprintln!("skipping: the {locale} locale is not installed, or has no Turkish case rules here");
				continue;
			}
			for (_, flags, pattern, line, count) in rows.iter().filter(|row| row.0 == locale) {
				let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::from_bytes(pattern)];
				let (code, out, _) = crate::host::run_extra_bytes(&argv, line, Path::new("/"), &vars).await;
				let expected = if *count == REFUSED {
					(2, Vec::new())
				} else {
					(i32::from(*count == 0), format!("{count}\n").into_bytes())
				};
				if (code, &out) != (expected.0, &expected.1) {
					differ.push(format!(
						"{variable}={locale} grep {flags} {} on {}: expected {}, got {}",
						pattern.escape_ascii(),
						line.escape_ascii(),
						expected.1.escape_ascii(),
						out.escape_ascii()
					));
				}
			}
		}
		differ
	}

	/// [`differing_rows`] for the whole output of a row, in the C locale,
	/// C.UTF-8 and the UTF-8 locales that order by collation (en_US.UTF-8,
	/// tr_TR.UTF-8) as well: names the rows whose output differs from the row's.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	async fn differing_outputs(rows: &[(&str, &str, &[u8], &[u8], &[u8])]) -> Vec<String> {
		use std::os::unix::ffi::OsStrExt as _;

		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		for locale in [
			"C",
			"C.UTF-8",
			"en_US.UTF-8",
			"de_DE.UTF-8",
			"tr_TR.UTF-8",
			"de_DE.ISO-8859-1",
			"tr_TR.ISO-8859-9",
		] {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			if locale != "C" {
				let (mut probe, _) = Host::for_test_async("grep", "", "/");
				for (key, value) in &vars {
					probe.set_test_var(key, value);
				}
				let set = matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set);
				if !set || (locale.starts_with("tr_") && !crate::locale::ctype_is_turkic(&probe)) {
					eprintln!("skipping: the {locale} locale is not installed, or has no Turkish case rules here");
					continue;
				}
			}
			for (_, flags, pattern, input, expected) in rows.iter().filter(|row| row.0 == locale) {
				let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::from_bytes(pattern)];
				let (code, out, _) = crate::host::run_extra_bytes(&argv, input, Path::new("/"), &vars).await;
				let want = if *expected == REFUSES {
					(2, &b""[..])
				} else {
					(i32::from(expected.is_empty()), *expected)
				};
				if (code, out.as_slice()) != want {
					differ.push(format!(
						"LC_ALL={locale} grep {flags} {} on {}: expected {}, got {}",
						pattern.escape_ascii(),
						input.escape_ascii(),
						expected.escape_ascii(),
						out.escape_ascii()
					));
				}
			}
		}
		differ
	}

	/// In a byte locale the classes of a bracket expression are those the
	/// locale's C library gives each byte (`isupper_l`, `isalpha_l`, …), as GNU
	/// grep 3.11 reads them: in de_DE.ISO-8859-1 `0xC0` (`À`) is in
	/// `[[:upper:]]`, and `[^[:upper:]]` holds no letter of either case under
	/// `-i`, `0xDD` (`Ý`) and `0xFD` (`ý`) among them. Regressed: the matcher's
	/// classes were ASCII's, so `printf '\xdd\n' | grep -ic '[^[:upper:]]'`
	/// counted 1 where GNU grep and S count 0. The classes hold the NUL where
	/// the library says so (`[[:cntrl:]]`, which `-a` reads as a byte of a
	/// line), and under `-z` the newline is an ordinary byte of the line
	/// (`[^a]`, `[[:space:]]`), the NUL being its end. Regressed: the reading
	/// never asked about the NUL and left the newline out of every set, so
	/// `printf '\0\n' | grep -ac '[[:cntrl:]]'` counted 0 where GNU grep and S
	/// count 1, and `printf 'a\n\0' | grep -zc '[^a]'` counted 0 where both
	/// count 1. Each row is the count of GNU grep 3.11 in the locale, which runs
	/// where the system loads it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_its_classes_from_its_c_library() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 36] = [
			(DE, "-ic", b"[^[:upper:]]", b"\xc0\n", 0),
			(DE, "-c", b"[^[:upper:]]", b"\xc0\n", 0),
			(DE, "-ic", b"[^\xdd][[:lower:]]", b"\xfdi\n", 0),
			(DE, "-ic", b"[^\xdd][[:upper:]]", b"\xfdi\n", 0),
			(DE, "-ic", b"[[:lower:]][^\xdd]", b"i\xfd\n", 0),
			(DE, "-ic", b"[[:upper:]][^\xdd]", b"i\xfd\n", 0),
			(DE, "-ic", b"[[:alpha:]]", b"\xc0\n", 1),
			(DE, "-ic", b"[[:upper:]]", b"\xc0\n", 1),
			(DE, "-ic", b"[[:lower:]]", b"\xc0\n", 1),
			(TR, "-ic", b"[^[:upper:]]", b"\xc0\n", 0),
			(TR, "-c", b"[^[:upper:]]", b"\xc0\n", 0),
			(TR, "-ic", b"[[:alpha:]]", b"\xc0\n", 1),
			(TR, "-ic", b"[[:upper:]]", b"\xc0\n", 1),
			(TR, "-ic", b"[[:lower:]]", b"\xc0\n", 1),
			(DE, "-ac", b"[[:cntrl:]]", b"\0\n", 1),
			(TR, "-ac", b"[[:cntrl:]]", b"\0\n", 1),
			(DE, "-ac", b"[^[:cntrl:]]", b"\0\n", 0),
			(TR, "-ac", b"[^[:cntrl:]]", b"\0\n", 0),
			(DE, "-ac", b"[[:cntrl:]x]", b"\0\n", 1),
			(TR, "-ac", b"[[:cntrl:]x]", b"\0\n", 1),
			(DE, "-zc", b"[^a]", b"a\n\0", 1),
			(TR, "-zc", b"[^a]", b"a\n\0", 1),
			(DE, "-zc", b"[[:space:]]", b"a\n\0", 1),
			(TR, "-zc", b"[[:space:]]", b"a\n\0", 1),
			(DE, "-zc", b"[[:cntrl:]]", b"a\n\0", 1),
			(TR, "-zc", b"[[:cntrl:]]", b"a\n\0", 1),
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-ic", b"[[:alpha:]]", b"\x41\n", 1),
			(DE, "-ic", b"[[:upper:]]", b"\x41\n", 1),
			(DE, "-ic", b"[[:lower:]]", b"\x41\n", 1),
			(TR, "-ic", b"[[:alpha:]]", b"\x41\n", 1),
			(TR, "-ic", b"[[:upper:]]", b"\x41\n", 1),
			(TR, "-ic", b"[[:lower:]]", b"\x41\n", 1),
			(DE, "-aic", b"[^[:upper:]]", b"\0\n", 1),
			(TR, "-aic", b"[^[:upper:]]", b"\0\n", 1),
			(DE, "-ac", b"[[:cntrl:]]", b"a\n", 0),
			(TR, "-ac", b"[[:cntrl:]]", b"a\n", 0),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In a byte locale `-w` reads a letter or digit of the locale for a word
	/// character, as GNU grep 3.11 does: in de_DE.ISO-8859-1 `0xDD` (`Ý`) is
	/// one, so `-w` finds no `i` in `i\xdd`. Regressed: the matcher's word edges
	/// were ASCII's, so `printf 'i\xdd\n' | grep -iwc i` counted 1 where GNU
	/// grep and S count 0. Under `-z` the newline is a byte of the line and no
	/// word character, so `printf 'a\n\0' | grep -zc '\W'` counts 1. Regressed:
	/// every set left the newline out, so it counted 0 where GNU grep and S
	/// count 1. A pattern with a back-reference reads the edges of a word so
	/// too: `printf 'ii\xdd\n' | grep -iwc '\(i\)\1'` counts 0. Regressed: its
	/// edges were ASCII's, so it counted 1 where GNU grep and S count 0. Each
	/// row is the count of GNU grep 3.11 in the locale, which runs where the
	/// system loads it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_its_word_characters_from_its_c_library() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 40] = [
			(DE, "-iwc", b"i", b"i\xdd\n", 0),
			(DE, "-iwc", b"I", b"i\xdd\n", 0),
			(DE, "-iwc", b"\xdd", b"\xdd\xdd\n", 0),
			(DE, "-iwc", b"\xfd", b"\xdd\xfd\n", 0),
			(DE, "-iwc", b"a", b"\xdda\n", 0),
			(DE, "-iwc", b"[^i]", b"\xdd\xdd\n", 0),
			(DE, "-iwc", b"\xdd", b"\xfd\n", 1),
			(DE, "-iwc", b"\xfd", b"\xdd\n", 1),
			(DE, "-iwc", b"i\xdd", b"i\xfd\n", 1),
			(TR, "-iwc", b"i", b"i\xdd\n", 0),
			(TR, "-iwc", b"I", b"i\xdd\n", 0),
			(TR, "-iwc", b"\xdd", b"\xdd\xdd\n", 0),
			(TR, "-iwc", b"\xfd", b"\xdd\xfd\n", 0),
			(TR, "-iwc", b"a", b"\xdda\n", 0),
			(TR, "-iwc", b"[^i]", b"\xdd\xfd\n", 0),
			(TR, "-iwc", b"i", b"I\n", 0),
			(TR, "-iwc", b"I", b"i\n", 0),
			(TR, "-iwc", b"\xdd", b"i\n", 1),
			(DE, "-zc", b"\\W", b"a\n\0", 1),
			(TR, "-zc", b"\\W", b"a\n\0", 1),
			(DE, "-iwc", b"\\(i\\)\\1", b"ii\xdd\n", 0),
			(TR, "-iwc", b"\\(i\\)\\1", b"ii\xdd\n", 0),
			(DE, "-wc", b"\\(i\\)\\1", b"ii\xdd\n", 0),
			(TR, "-wc", b"\\(i\\)\\1", b"ii\xdd\n", 0),
			(DE, "-Ewc", b"(i)\\1", b"ii\xdd\n", 0),
			(TR, "-Ewc", b"(i)\\1", b"ii\xdd\n", 0),
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-iwc", b"i", b"i\n", 1),
			(DE, "-iwc", b"I", b"i\n", 1),
			(DE, "-iwc", b"\xdd", b"i\n", 0),
			(TR, "-iwc", b"i", b"i\n", 1),
			(TR, "-iwc", b"I", b"I\n", 1),
			(TR, "-iwc", b"\xdd", b"I\n", 0),
			(DE, "-zwc", b"i", b"i\n\0", 1),
			(TR, "-zwc", b"i", b"i\n\0", 1),
			(DE, "-ac", b"\\w", b"\0\n", 0),
			(TR, "-ac", b"\\w", b"\0\n", 0),
			(DE, "-ac", b"\\W", b"\0\n", 1),
			(TR, "-ac", b"\\W", b"\0\n", 1),
			(DE, "-iwc", b"\\(i\\)\\1", b"ii\n", 1),
			(TR, "-iwc", b"\\(i\\)\\1", b"ii\n", 1),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// A search of an input of many lines picks them by the word characters of
	/// the locale beside each match, as for one line: in de_DE.ISO-8859-1
	/// `0xE4` (`ä`) is a letter and `0xD7` (`×`) and `0xF7` (`÷`) are not, so
	/// `printf 'fox \n\xd7fox\xf7\nfox\xe4\n' | grep -wc fox` counts 2. Each
	/// row is the count of GNU grep 3.11 in the locale, which runs where the
	/// system loads it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_picks_the_lines_of_many_by_its_word_characters() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 42] = [
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-wc", b"fox", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(DE, "-wc", b"fox", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(DE, "-iwc", b"fox", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(DE, "-iwc", b"fox", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(DE, "-vwc", b"fox", b"foxx\nfox\xfd\nfox\xe4\n", 3),
			(DE, "-vwc", b"fox", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 2),
			(DE, "-Ewc", b"fox|fo", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(DE, "-Ewc", b"fox|fo", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(DE, "-wc", b"f.x", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(DE, "-wc", b"f.x", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(DE, "-wc", b"fox\\|x", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(DE, "-wc", b"fox\\|x", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(DE, "-Eiwc", b"fox|foX", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(DE, "-Eiwc", b"fox|foX", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(TR, "-wc", b"fox", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(TR, "-wc", b"fox", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(TR, "-iwc", b"fox", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(TR, "-iwc", b"fox", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(TR, "-vwc", b"fox", b"foxx\nfox\xfd\nfox\xe4\n", 3),
			(TR, "-vwc", b"fox", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 2),
			(TR, "-Ewc", b"fox|fo", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(TR, "-Ewc", b"fox|fo", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(TR, "-wc", b"f.x", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(TR, "-wc", b"f.x", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(TR, "-wc", b"fox\\|x", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(TR, "-wc", b"fox\\|x", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(TR, "-Eiwc", b"fox|foX", b"Fox\xdd\nfox\xe4\n\xd7fox\xf7\n", 1),
			(TR, "-Eiwc", b"fox|foX", b"fox \n\xd7fox\xf7\nfox\xe4\n", 2),
			(DE, "-wc", b"fox", b"fox\nfox_\n fox\n", 2),
			(DE, "-iwc", b"fox", b"fox\nfox_\n fox\n", 2),
			(DE, "-vwc", b"fox", b"fox\nfox_\n fox\n", 1),
			(DE, "-Ewc", b"fox|fo", b"fox\nfox_\n fox\n", 2),
			(DE, "-wc", b"f.x", b"fox\nfox_\n fox\n", 2),
			(DE, "-wc", b"fox\\|x", b"fox\nfox_\n fox\n", 2),
			(DE, "-Eiwc", b"fox|foX", b"fox\nfox_\n fox\n", 2),
			(TR, "-wc", b"fox", b"fox\nfox_\n fox\n", 2),
			(TR, "-iwc", b"fox", b"fox\nfox_\n fox\n", 2),
			(TR, "-vwc", b"fox", b"fox\nfox_\n fox\n", 1),
			(TR, "-Ewc", b"fox|fo", b"fox\nfox_\n fox\n", 2),
			(TR, "-wc", b"f.x", b"fox\nfox_\n fox\n", 2),
			(TR, "-wc", b"fox\\|x", b"fox\nfox_\n fox\n", 2),
			(TR, "-Eiwc", b"fox|foX", b"fox\nfox_\n fox\n", 2),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// A search of NUL-ended records (`-z`) picks them by the word characters of
	/// the locale beside each match, as for lines, the newline being an ordinary
	/// byte of a record: in de_DE.ISO-8859-1 `0xE4` (`ä`) is a letter and `0xF7`
	/// (`÷`) is not, so `printf '\xe4fox\0fox\xf7\0fox' | grep -zwc fox` counts 2.
	/// Each row is the count of GNU grep 3.11 in the locale, which runs where the
	/// system loads it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_picks_the_records_of_z_by_its_word_characters() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 44] = [
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-zEiwc", b"fox|foX", b"fox\0fox\0", 2),
			(DE, "-zEiwc", b"fox|foX", b"\xe4fox\0fox\xf7\0fox", 2),
			(DE, "-zEwc", b"fox|fo", b"fox\0fox\0", 2),
			(DE, "-zEwc", b"fox|fo", b"\xe4fox\0fox\xf7\0fox", 2),
			(DE, "-ziwc", b"fox", b"fox\0fox\0", 2),
			(DE, "-ziwc", b"fox", b"\xe4fox\0fox\xf7\0fox", 2),
			(DE, "-zvwc", b"fox", b"\xe4fox\0fox\xf7\0fox", 1),
			(DE, "-zvwc", b"fox", b"fox\0\0fox", 1),
			(DE, "-zwc", b"[a-z]*", b"fox\0fox\0", 2),
			(DE, "-zwc", b"[a-z]*", b"\xe4fox\0fox\xf7\0fox", 3),
			(DE, "-zwc", b"^fox", b"fox\0fox\0", 2),
			(DE, "-zwc", b"^fox", b"\xe4fox\0fox\xf7\0fox", 2),
			(DE, "-zwc", b"f.x", b"fox\0fox\0", 2),
			(DE, "-zwc", b"f.x", b"\xe4fox\0fox\xf7\0fox", 2),
			(DE, "-zwc", b"fo*", b"fox\0fox\0", 0),
			(DE, "-zwc", b"fo*", b"\xe4fox\0fox\xf7\0fox", 0),
			(DE, "-zwc", b"fox", b"fox\0fox\0", 2),
			(DE, "-zwc", b"fox", b"\xe4fox\0fox\xf7\0fox", 2),
			(DE, "-zwc", b"fox$", b"fox\0fox\0", 2),
			(DE, "-zwc", b"fox$", b"\xe4fox\0fox\xf7\0fox", 1),
			(DE, "-zwc", b"fox\\|x", b"fox\0fox\0", 2),
			(DE, "-zwc", b"fox\\|x", b"\xe4fox\0fox\xf7\0fox", 2),
			(TR, "-zEiwc", b"fox|foX", b"fox\0fox\0", 2),
			(TR, "-zEiwc", b"fox|foX", b"\xe4fox\0fox\xf7\0fox", 2),
			(TR, "-zEwc", b"fox|fo", b"fox\0fox\0", 2),
			(TR, "-zEwc", b"fox|fo", b"\xe4fox\0fox\xf7\0fox", 2),
			(TR, "-ziwc", b"fox", b"fox\0fox\0", 2),
			(TR, "-ziwc", b"fox", b"\xe4fox\0fox\xf7\0fox", 2),
			(TR, "-zvwc", b"fox", b"\xe4fox\0fox\xf7\0fox", 1),
			(TR, "-zvwc", b"fox", b"fox\0\0fox", 1),
			(TR, "-zwc", b"[a-z]*", b"fox\0fox\0", 2),
			(TR, "-zwc", b"[a-z]*", b"\xe4fox\0fox\xf7\0fox", 3),
			(TR, "-zwc", b"^fox", b"fox\0fox\0", 2),
			(TR, "-zwc", b"^fox", b"\xe4fox\0fox\xf7\0fox", 2),
			(TR, "-zwc", b"f.x", b"fox\0fox\0", 2),
			(TR, "-zwc", b"f.x", b"\xe4fox\0fox\xf7\0fox", 2),
			(TR, "-zwc", b"fo*", b"fox\0fox\0", 0),
			(TR, "-zwc", b"fo*", b"\xe4fox\0fox\xf7\0fox", 0),
			(TR, "-zwc", b"fox", b"fox\0fox\0", 2),
			(TR, "-zwc", b"fox", b"\xe4fox\0fox\xf7\0fox", 2),
			(TR, "-zwc", b"fox$", b"fox\0fox\0", 2),
			(TR, "-zwc", b"fox$", b"\xe4fox\0fox\xf7\0fox", 1),
			(TR, "-zwc", b"fox\\|x", b"fox\0fox\0", 2),
			(TR, "-zwc", b"fox\\|x", b"\xe4fox\0fox\xf7\0fox", 2),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// A search of NUL-ended records (`-z`) gives each match to its own record, as
	/// GNU grep 3.11 does: `printf 'fox\0fox\0' | grep -zwn fox` prints records 1
	/// and 2, and in de_DE.ISO-8859-1, where `0xE4` (`ä`) is a letter and `0xF7`
	/// (`÷`) is not, `printf '\xe4fox\0fox\xf7\0fox' | grep -zwn fox` prints
	/// records 2 and 3. Each row is the output of GNU grep 3.11 in the locale,
	/// which runs where the system loads it, and a test host takes the process's
	/// `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_z_search_gives_the_records_gnu_does_in_a_byte_locale() {
		const C: &str = "C";
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 45] = [
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-zwn", b"fox", b"fox\0fox\0", b"1:fox\02:fox\0"),
			(DE, "-zwn", b"fox", b"\xe4fox\0fox\xf7\0fox", b"2:fox\xf7\03:fox\0"),
			(DE, "-zwn", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"1:fox\03:\xdd fox\0"),
			(DE, "-zwn", b"fox", b"\xe4fox\0\xe4fox\0fox", b"3:fox\0"),
			(DE, "-zwn", b"fox", b"fox", b"1:fox\0"),
			(DE, "-zwnb", b"fox", b"fox\0fox\0", b"1:0:fox\02:4:fox\0"),
			(DE, "-zwnb", b"fox", b"\xe4fox\0fox\xf7\0fox", b"2:5:fox\xf7\03:10:fox\0"),
			(DE, "-zwnb", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"1:0:fox\03:9:\xdd fox\0"),
			(DE, "-zwnb", b"fox", b"\xe4fox\0\xe4fox\0fox", b"3:10:fox\0"),
			(DE, "-zwnb", b"fox", b"fox", b"1:0:fox\0"),
			(DE, "-zvwn", b"fox", b"fox\0fox\0", b""),
			(DE, "-zvwn", b"fox", b"\xe4fox\0fox\xf7\0fox", b"1:\xe4fox\0"),
			(DE, "-zvwn", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"2:fox\xe4\0"),
			(DE, "-zvwn", b"fox", b"\xe4fox\0\xe4fox\0fox", b"1:\xe4fox\02:\xe4fox\0"),
			(DE, "-zvwn", b"fox", b"fox", b""),
			(TR, "-zwn", b"fox", b"fox\0fox\0", b"1:fox\02:fox\0"),
			(TR, "-zwn", b"fox", b"\xe4fox\0fox\xf7\0fox", b"2:fox\xf7\03:fox\0"),
			(TR, "-zwn", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"1:fox\03:\xdd fox\0"),
			(TR, "-zwn", b"fox", b"\xe4fox\0\xe4fox\0fox", b"3:fox\0"),
			(TR, "-zwn", b"fox", b"fox", b"1:fox\0"),
			(TR, "-zwnb", b"fox", b"fox\0fox\0", b"1:0:fox\02:4:fox\0"),
			(TR, "-zwnb", b"fox", b"\xe4fox\0fox\xf7\0fox", b"2:5:fox\xf7\03:10:fox\0"),
			(TR, "-zwnb", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"1:0:fox\03:9:\xdd fox\0"),
			(TR, "-zwnb", b"fox", b"\xe4fox\0\xe4fox\0fox", b"3:10:fox\0"),
			(TR, "-zwnb", b"fox", b"fox", b"1:0:fox\0"),
			(TR, "-zvwn", b"fox", b"fox\0fox\0", b""),
			(TR, "-zvwn", b"fox", b"\xe4fox\0fox\xf7\0fox", b"1:\xe4fox\0"),
			(TR, "-zvwn", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"2:fox\xe4\0"),
			(TR, "-zvwn", b"fox", b"\xe4fox\0\xe4fox\0fox", b"1:\xe4fox\02:\xe4fox\0"),
			(TR, "-zvwn", b"fox", b"fox", b""),
			(C, "-zwn", b"fox", b"fox\0fox\0", b"1:fox\02:fox\0"),
			(C, "-zwn", b"fox", b"\xe4fox\0fox\xf7\0fox", b"1:\xe4fox\02:fox\xf7\03:fox\0"),
			(C, "-zwn", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"1:fox\02:fox\xe4\03:\xdd fox\0"),
			(C, "-zwn", b"fox", b"\xe4fox\0\xe4fox\0fox", b"1:\xe4fox\02:\xe4fox\03:fox\0"),
			(C, "-zwn", b"fox", b"fox", b"1:fox\0"),
			(C, "-zwnb", b"fox", b"fox\0fox\0", b"1:0:fox\02:4:fox\0"),
			(C, "-zwnb", b"fox", b"\xe4fox\0fox\xf7\0fox", b"1:0:\xe4fox\02:5:fox\xf7\03:10:fox\0"),
			(C, "-zwnb", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b"1:0:fox\02:4:fox\xe4\03:9:\xdd fox\0"),
			(C, "-zwnb", b"fox", b"\xe4fox\0\xe4fox\0fox", b"1:0:\xe4fox\02:5:\xe4fox\03:10:fox\0"),
			(C, "-zwnb", b"fox", b"fox", b"1:0:fox\0"),
			(C, "-zvwn", b"fox", b"fox\0fox\0", b""),
			(C, "-zvwn", b"fox", b"\xe4fox\0fox\xf7\0fox", b""),
			(C, "-zvwn", b"fox", b"fox\0fox\xe4\0\xdd fox\0", b""),
			(C, "-zvwn", b"fox", b"\xe4fox\0\xe4fox\0fox", b""),
			(C, "-zvwn", b"fox", b"fox", b""),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// A letter of a byte locale beside a word keeps it from being one, as GNU
	/// grep 3.11 reads it: in de_DE.ISO-8859-1, where `0xE4` (`ä`) is a letter,
	/// `printf '\xe4fox\n' | grep -w fox` finds nothing (exit 1), with `-n` and
	/// under `-z` as well. Each row is the output of GNU grep 3.11 in the
	/// locale, which runs where the system loads it, and a test host takes the
	/// process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_finds_no_word_beside_one_of_its_letters() {
		const DE: &str = "de_DE.ISO-8859-1";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 3] = [
			// Kept: the commit before this one counts as GNU grep does.
			(DE, "-w", b"fox", b"\xe4fox\n", b""),
			(DE, "-wn", b"fox", b"\xe4fox\n", b""),
			(DE, "-zwn", b"fox", b"\xe4fox\0", b""),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// A backslash in an ERE's bracket expression is an ordinary member in a byte
	/// locale, as GNU grep 3.11 reads it, and as a BRE's: `[i-\xdd]` holds the
	/// range from `i` to `\` and the letters `x` and `d`, so `printf 'x\n' | grep
	/// -Ec '[i-\xdd]'` counts 1 in tr_TR.ISO-8859-9, and `[\x41-z]` holds `\`,
	/// `x`, `4` and the range `1-z`, so `printf 'x\n' | grep -Ec '[\x41-z]'`
	/// counts 1 in de_DE.ISO-8859-1. Regressed: the engine read `\xdd` as a byte
	/// and the C library was asked for the range from `i` to `0xDD`, which holds
	/// no `x` there (the first counted 0), and `\x41` as `A`, a range the
	/// library refuses (the second was an error, exit 2). Each row is the count
	/// of GNU grep 3.11 in the locale, which runs where the system loads it, and
	/// a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_a_backslash_in_an_ere_bracket_as_a_member() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 50] = [
			// Red before this commit: a backslash the engine read as an escape.
			(TR, "-Ec", b"[i-\\xdd]", b"x\n", 1),
			(TR, "-Eic", b"[i-\\xdd]", b"x\n", 1),
			(DE, "-Ec", b"[\\x41-z]", b"x\n", 1),
			(DE, "-Eic", b"[\\x41-z]", b"1\n", 1),
			(DE, "-Ec", b"[A-\\x5a]", b"4\n", REFUSED),
			(TR, "-Eic", b"[A-\\x5a]", b"8\n", REFUSED),
			(DE, "-Ec", b"[\\-a]", b"\xaf\n", 1),
			(TR, "-Ec", b"[\\-a]", b"\xbe\n", 1),
			(DE, "-Eic", b"[\\.]", b"\\\n", 1),
			(TR, "-Ec", b"[\\.]", b"\\\n", 1),
			(DE, "-Eic", b"[\\a-z]", b"\xa2\n", 0),
			(TR, "-Ec", b"[\\a-z]", b"\x9f\n", 0),
			(DE, "-Eic", b"[\\d]", b"6\n", 0),
			(TR, "-Ec", b"[\\d]", b"1\n", 0),
			(DE, "-Eic", b"[\\n]", b"\\\n", 1),
			(TR, "-Eic", b"[\\n]", b"\\\n", 1),
			(DE, "-Ec", b"[\\w]", b"\xde\n", 0),
			(TR, "-Ec", b"[\\w]", b"\xe2\n", 0),
			(DE, "-Ec", b"[\\x-z]", b"\x14\n", 0),
			(TR, "-Ec", b"[\\x-z]", b"\x87\n", 0),
			(DE, "-Ec", b"[\\x41-z]", b"\xb8\n", 0),
			(TR, "-Ec", b"[\\x41-z]", b"\x1e\n", 0),
			(DE, "-Ec", b"[\\x61-\\x7a]", b"f\n", REFUSED),
			(TR, "-Ec", b"[\\x61-\\x7a]", b"\x0c\n", REFUSED),
			(DE, "-Ec", b"[\\xe4-z]", b"\xdd\n", 0),
			(TR, "-Eic", b"[\\xe4-z]", b"&\n", 0),
			(DE, "-Ec", b"[a-\\x7a]", b"\x84\n", REFUSED),
			(TR, "-Ec", b"[a-\\x7a]", b"\x9f\n", REFUSED),
			(DE, "-Eic", b"[i-\\xdd]", b"\xcf\n", REFUSED),
			(TR, "-Eic", b"[i-\\xdd]", b"X\n", 1),
			(TR, "-Ec", b"[a-\\x7a]", b"\x89\n", REFUSED),
			(DE, "-Eic", b"[A-\\x5a]", b"\x07\n", REFUSED),
			(DE, "-Eic", b"[i-\\xdd]", b"Y\n", REFUSED),
			(TR, "-Eic", b"[\\x61-\\x7a]", b"@\n", REFUSED),
			(DE, "-Eic", b"[\\w]", b"X\n", 0),
			(TR, "-Eic", b"[\\x61-\\x7a]", b">\n", REFUSED),
			(TR, "-Eic", b"[A-\\x5a]", b"j\n", REFUSED),
			(DE, "-Eic", b"[i-\\xdd]", b"\xa8\n", REFUSED),
			// Kept: the commit before this one counts as GNU grep does.
			(DE, "-c", b"[\\x41-z]", b"\x09\n", 0),
			(DE, "-c", b"[\\xe4-z]", b"\xea\n", 1),
			(TR, "-c", b"[\\x41-z]", b"\x04\n", 0),
			(TR, "-c", b"[\\xe4-z]", b"{\n", 0),
			(DE, "-ic", b"[\\x41-z]", b"n\n", 1),
			(DE, "-ic", b"[i-\\xdd]", b"\"\n", REFUSED),
			(TR, "-ic", b"[\\d]", b"\xce\n", 0),
			(TR, "-ic", b"[\\xe4-z]", b"\xde\n", 0),
			(TR, "-Ec", b"[\\\\]", b"@\n", 0),
			(TR, "-Ec", b"[\\-a]", b"\xd5\n", 0),
			(TR, "-Ec", b"[\\d]", b">\n", 0),
			(DE, "-Eic", b"[\\d]", b"\x85\n", 0),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// Under `-i`, in a list of patterns that holds a back-reference, GNU grep
	/// 3.11 matches no text with an escaped lower-case letter that has no
	/// meaning (`\d`, `\q`, `\y`) in any pattern of the list, in every locale:
	/// `printf 'dd\n' | grep -i '\(\d\)\1'` prints nothing, where `\D` is the
	/// letter and `printf 'dd\n' | grep -i '\(\D\)\1'` prints the line, and
	/// `printf 'd\n' | grep -i -e '\d' -e '\(a\)\1'` prints nothing. Without
	/// `-i`, and in a list with no back-reference, it is the letter. Regressed:
	/// `\d` was `d` under `-i`, so the first printed `dd`. An escaped upper-case
	/// letter, a class (`\w`, `\s`, `\S`) and an escaped punctuation character
	/// keep their meaning. Each row is the output of GNU grep 3.11 in the
	/// locale, which runs where the system loads it, and a test host takes the
	/// process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_undefined_escape_under_i_matches_nothing_in_a_back_reference_pattern() {
		const C: &str = "C";
		const C_UTF8: &str = "C.UTF-8";
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 92] = [
			// Red before this commit: an escaped letter read as the letter.
			(C, "-i", b"\\(\\d\\)\\1", b"dd\n", b""),
			(C, "-Ei", b"(\\d)\\1", b"dd\n", b""),
			(C, "-i", b"\\(\\q\\)\\1", b"qq\n", b""),
			(C, "-Ei", b"(\\q)\\1", b"qq\n", b""),
			(C, "-i", b"\\(\\y\\)\\1", b"yy\n", b""),
			(C, "-Ei", b"(\\y)\\1", b"yy\n", b""),
			(C, "-i", b"\\(\\x\\)\\1", b"xx\n", b""),
			(C, "-Ei", b"(\\x)\\1", b"xx\n", b""),
			(C, "-i", b"\\(a\\)\\1\\|\\d", b"dd\n", b""),
			(C, "-i", b"\\d\\(a\\)\\1", b"ddaa\n", b""),
			(C_UTF8, "-i", b"\\(\\d\\)\\1", b"dd\n", b""),
			(C_UTF8, "-Ei", b"(\\d)\\1", b"dd\n", b""),
			(C_UTF8, "-i", b"\\(\\q\\)\\1", b"qq\n", b""),
			(C_UTF8, "-Ei", b"(\\q)\\1", b"qq\n", b""),
			(C_UTF8, "-i", b"\\(\\y\\)\\1", b"yy\n", b""),
			(C_UTF8, "-Ei", b"(\\y)\\1", b"yy\n", b""),
			(C_UTF8, "-i", b"\\(\\x\\)\\1", b"xx\n", b""),
			(C_UTF8, "-Ei", b"(\\x)\\1", b"xx\n", b""),
			(C_UTF8, "-i", b"\\(a\\)\\1\\|\\d", b"dd\n", b""),
			(C_UTF8, "-i", b"\\d\\(a\\)\\1", b"ddaa\n", b""),
			(DE, "-i", b"\\(\\d\\)\\1", b"dd\n", b""),
			(DE, "-Ei", b"(\\d)\\1", b"dd\n", b""),
			(DE, "-i", b"\\(\\q\\)\\1", b"qq\n", b""),
			(DE, "-Ei", b"(\\q)\\1", b"qq\n", b""),
			(DE, "-i", b"\\(\\y\\)\\1", b"yy\n", b""),
			(DE, "-Ei", b"(\\y)\\1", b"yy\n", b""),
			(DE, "-i", b"\\(\\x\\)\\1", b"xx\n", b""),
			(DE, "-Ei", b"(\\x)\\1", b"xx\n", b""),
			(DE, "-i", b"\\(a\\)\\1\\|\\d", b"dd\n", b""),
			(DE, "-i", b"\\d\\(a\\)\\1", b"ddaa\n", b""),
			(TR, "-i", b"\\(\\d\\)\\1", b"dd\n", b""),
			(TR, "-Ei", b"(\\d)\\1", b"dd\n", b""),
			(TR, "-i", b"\\(\\q\\)\\1", b"qq\n", b""),
			(TR, "-Ei", b"(\\q)\\1", b"qq\n", b""),
			(TR, "-i", b"\\(\\y\\)\\1", b"yy\n", b""),
			(TR, "-Ei", b"(\\y)\\1", b"yy\n", b""),
			(TR, "-i", b"\\(\\x\\)\\1", b"xx\n", b""),
			(TR, "-Ei", b"(\\x)\\1", b"xx\n", b""),
			(TR, "-i", b"\\(a\\)\\1\\|\\d", b"dd\n", b""),
			(TR, "-i", b"\\d\\(a\\)\\1", b"ddaa\n", b""),
			(C, "-i", b"\\d\n\\(a\\)\\1", b"d\n", b""),
			(C, "-Ei", b"(a)\\1\n\\d", b"dd\n", b""),
			(C_UTF8, "-i", b"\\d\n\\(a\\)\\1", b"d\n", b""),
			(C_UTF8, "-Ei", b"(a)\\1\n\\d", b"dd\n", b""),
			(DE, "-i", b"\\d\n\\(a\\)\\1", b"d\n", b""),
			(DE, "-Ei", b"(a)\\1\n\\d", b"dd\n", b""),
			(TR, "-i", b"\\d\n\\(a\\)\\1", b"d\n", b""),
			(TR, "-Ei", b"(a)\\1\n\\d", b"dd\n", b""),
			// Kept: the commit before this one reads each as GNU grep does.
			(C, "-i", b"\\(\\D\\)\\1", b"dd\n", b"dd\n"),
			(C, "-Ei", b"(\\D)\\1", b"DD\n", b"DD\n"),
			(C, "-i", b"\\(\\w\\)\\1", b"aa\n", b"aa\n"),
			(C, "-i", b"\\(\\s\\)\\1", b"  \n", b"  \n"),
			(C, "-i", b"\\(\\S\\)\\1", b"aa\n", b"aa\n"),
			(C, "-i", b"\\(\\.\\)\\1", b"..\n", b"..\n"),
			(C, "-i", b"\\(\\.\\)\\1", b"aa\n", b""),
			(C, "-s", b"\\(\\d\\)\\1", b"dd\n", b"dd\n"),
			(C, "-s", b"\\(\\d\\)\\1", b"55\n", b""),
			(C_UTF8, "-i", b"\\(\\D\\)\\1", b"dd\n", b"dd\n"),
			(C_UTF8, "-Ei", b"(\\D)\\1", b"DD\n", b"DD\n"),
			(C_UTF8, "-i", b"\\(\\w\\)\\1", b"aa\n", b"aa\n"),
			(C_UTF8, "-i", b"\\(\\s\\)\\1", b"  \n", b"  \n"),
			(C_UTF8, "-i", b"\\(\\S\\)\\1", b"aa\n", b"aa\n"),
			(C_UTF8, "-i", b"\\(\\.\\)\\1", b"..\n", b"..\n"),
			(C_UTF8, "-i", b"\\(\\.\\)\\1", b"aa\n", b""),
			(C_UTF8, "-s", b"\\(\\d\\)\\1", b"dd\n", b"dd\n"),
			(C_UTF8, "-s", b"\\(\\d\\)\\1", b"55\n", b""),
			(DE, "-i", b"\\(\\D\\)\\1", b"dd\n", b"dd\n"),
			(DE, "-Ei", b"(\\D)\\1", b"DD\n", b"DD\n"),
			(DE, "-i", b"\\(\\w\\)\\1", b"aa\n", b"aa\n"),
			(DE, "-i", b"\\(\\s\\)\\1", b"  \n", b"  \n"),
			(DE, "-i", b"\\(\\S\\)\\1", b"aa\n", b"aa\n"),
			(DE, "-i", b"\\(\\.\\)\\1", b"..\n", b"..\n"),
			(DE, "-i", b"\\(\\.\\)\\1", b"aa\n", b""),
			(DE, "-s", b"\\(\\d\\)\\1", b"dd\n", b"dd\n"),
			(DE, "-s", b"\\(\\d\\)\\1", b"55\n", b""),
			(TR, "-i", b"\\(\\D\\)\\1", b"dd\n", b"dd\n"),
			(TR, "-Ei", b"(\\D)\\1", b"DD\n", b"DD\n"),
			(TR, "-i", b"\\(\\w\\)\\1", b"aa\n", b"aa\n"),
			(TR, "-i", b"\\(\\s\\)\\1", b"  \n", b"  \n"),
			(TR, "-i", b"\\(\\S\\)\\1", b"aa\n", b"aa\n"),
			(TR, "-i", b"\\(\\.\\)\\1", b"..\n", b"..\n"),
			(TR, "-i", b"\\(\\.\\)\\1", b"aa\n", b""),
			(TR, "-s", b"\\(\\d\\)\\1", b"dd\n", b"dd\n"),
			(TR, "-s", b"\\(\\d\\)\\1", b"55\n", b""),
			(C, "-s", b"\\d\n\\(a\\)\\1", b"d\n", b"d\n"),
			(C, "-i", b"\\d\nx", b"d\n", b"d\n"),
			(C_UTF8, "-s", b"\\d\n\\(a\\)\\1", b"d\n", b"d\n"),
			(C_UTF8, "-i", b"\\d\nx", b"d\n", b"d\n"),
			(DE, "-s", b"\\d\n\\(a\\)\\1", b"d\n", b"d\n"),
			(DE, "-i", b"\\d\nx", b"d\n", b"d\n"),
			(TR, "-s", b"\\d\n\\(a\\)\\1", b"d\n", b"d\n"),
			(TR, "-i", b"\\d\nx", b"d\n", b"d\n"),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In the C locale and a UTF-8 one, GNU grep 3.11 reads a backslash in an
	/// ERE's bracket expression as a member, as it does in a BRE, unless a range
	/// has a backslash for an end: `[\D]` holds `\` and `D`, so `printf 'A\n' |
	/// grep -E '[\D]'` prints nothing, and `[\.a]` holds `\`, `.` and `a`, so
	/// `printf '\\\n' | grep -E '[\.a]'` prints the line. Regressed: the engine
	/// read `\D` as a class and `\.` as a dot, so the first printed `A` and the
	/// second printed nothing. Each row is the output of GNU grep 3.11 in the
	/// locale, which runs where the system loads it, and a test host takes the
	/// process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_ere_bracket_reads_a_backslash_as_a_member_unless_a_range_ends_on_it() {
		const C: &str = "C";
		const C_UTF8: &str = "C.UTF-8";
		const EN: &str = "en_US.UTF-8";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 29] = [
			// Red before this commit: a backslash the engine read as an escape.
			(C, "-Es", b"[\\D]", b"A\n", b""),
			(C, "-Es", b"[\\D]", b".\n", b""),
			(C, "-Es", b"[\\D]", b"\xe4\n", b""),
			(C, "-Ei", b"[\\D]", b"A\n", b""),
			(C, "-Ei", b"[\\D]", b".\n", b""),
			(C, "-Ei", b"[\\D]", b"\xe4\n", b""),
			(C, "-Es", b"[\\.a]", b"\\\n", b"\\\n"),
			(C, "-Ei", b"[\\.a]", b"\\\n", b"\\\n"),
			(C_UTF8, "-Es", b"[\\D]", b"A\n", b""),
			(C_UTF8, "-Es", b"[\\D]", b".\n", b""),
			(C_UTF8, "-Ei", b"[\\D]", b"A\n", b""),
			(C_UTF8, "-Ei", b"[\\D]", b".\n", b""),
			(C_UTF8, "-Es", b"[\\.a]", b"\\\n", b"\\\n"),
			(C_UTF8, "-Ei", b"[\\.a]", b"\\\n", b"\\\n"),
			(EN, "-Es", b"[\\D]", b"A\n", b""),
			(EN, "-Es", b"[\\D]", b".\n", b""),
			(EN, "-Ei", b"[\\D]", b"A\n", b""),
			(EN, "-Ei", b"[\\D]", b".\n", b""),
			(EN, "-Es", b"[\\.a]", b"\\\n", b"\\\n"),
			(EN, "-Ei", b"[\\.a]", b"\\\n", b"\\\n"),
			// Kept: the commit before this one counts these as GNU grep does.
			(C, "-s", b"[\\.a]", b"$\n", b""),
			(C, "-i", b"[\\.a]", b"0\n", b""),
			(C, "-Es", b"[\\.a]", b"5\n", b""),
			(C_UTF8, "-s", b"[\\.a]", b"'\n", b""),
			(C_UTF8, "-i", b"[\\D]", b"-\n", b""),
			(C_UTF8, "-Es", b"[\\.a]", b"d\n", b""),
			(EN, "-s", b"[\\.a]", b"$\n", b""),
			(EN, "-i", b"[\\.a]", b"j\n", b""),
			(EN, "-Es", b"[\\.a]", b"*\n", b""),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// Under `-i`, GNU grep 3.11 answers a bracket expression with a range that
	/// starts at `[`, `\`, `]`, `^`, `_` or a backquote in the UTF-8 locales
	/// that order by collation (en_US.UTF-8, tr_TR.UTF-8): `printf 'A\n' |
	/// grep -i '[_-z]'` prints the line and `printf '.\n' | grep -i '[_-z]'`
	/// prints nothing. `[\-a]`, `[a\-z]`, `[]-A]`, `[\^-a]` and `[a^-z]` are
	/// answered too, in a BRE and an ERE: `printf 'A\n' | grep -i '[]-A]'` and
	/// `printf '^\n' | grep -i '[\^-a]'` print the line. Regressed: the range
	/// ran backwards once upper-cased by code point, so each was refused with
	/// "Invalid range end", exit 2 and no output. Each row is the output of
	/// GNU grep 3.11 in the locale, which runs where the system loads it, and
	/// a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_range_from_punctuation_is_answered_under_i_in_a_collating_utf8_locale() {
		const EN: &str = "en_US.UTF-8";
		const TR_UTF8: &str = "tr_TR.UTF-8";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 52] = [
			// Red before this commit: a range the engine refused.
			(EN, "-i", b"[[-a]", b".\n", b""),
			(EN, "-i", b"[\\-9]", b"A\n", b""),
			(EN, "-Ei", b"[\\-9]", b"A\n", b""),
			(EN, "-Ei", b"[\\-9]", b".\n", b""),
			(TR_UTF8, "-i", b"[\\-9]", b"A\n", b""),
			(EN, "-i", b"[\\-a]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[\\-a]", b"A\n", b"A\n"),
			(EN, "-i", b"[\\-a]", b".\n", b""),
			(TR_UTF8, "-Ei", b"[\\-a]", b"A\n", b"A\n"),
			(EN, "-i", b"[\\-z]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[\\-z]", b".\n", b""),
			(TR_UTF8, "-i", b"[\\-z]", b"A\n", b"A\n"),
			(EN, "-i", b"[\\\\-a]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[\\\\-a]", b"A\n", b"A\n"),
			(EN, "-i", b"[\\\\-a]", b".\n", b""),
			(TR_UTF8, "-Ei", b"[\\\\-a]", b"A\n", b"A\n"),
			(EN, "-i", b"[_-a]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[_-a]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[_-a]", b".\n", b""),
			(TR_UTF8, "-i", b"[_-a]", b"A\n", b"A\n"),
			(EN, "-i", b"[_-z]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[_-z]", b"A\n", b"A\n"),
			(EN, "-i", b"[_-z]", b".\n", b""),
			(TR_UTF8, "-Ei", b"[_-z]", b"A\n", b"A\n"),
			(EN, "-i", b"[`-a]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[`-a]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[`-a]", b".\n", b""),
			(TR_UTF8, "-i", b"[`-a]", b"A\n", b"A\n"),
			(EN, "-i", b"[a\\-z]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[a\\-z]", b"A\n", b"A\n"),
			(EN, "-i", b"[a\\-z]", b".\n", b""),
			(TR_UTF8, "-Ei", b"[a\\-z]", b"A\n", b"A\n"),
			(EN, "-i", b"[]-A]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[]-A]", b".\n", b""),
			(TR_UTF8, "-i", b"[]-A]", b"A\n", b"A\n"),
			(TR_UTF8, "-Ei", b"[]-A]", b".\n", b""),
			(EN, "-i", b"[\\^-a]", b"^\n", b"^\n"),
			(EN, "-Ei", b"[\\^-a]", b"A\n", b"A\n"),
			(TR_UTF8, "-i", b"[\\^-a]", b"^\n", b"^\n"),
			(TR_UTF8, "-Ei", b"[\\^-a]", b"A\n", b"A\n"),
			(EN, "-i", b"[a^-z]", b"^\n", b"^\n"),
			(EN, "-Ei", b"[a^-z]", b".\n", b""),
			(TR_UTF8, "-i", b"[a^-z]", b"^\n", b"^\n"),
			(TR_UTF8, "-Ei", b"[a^-z]", b".\n", b""),
			// Kept: without `-i` the commit before this one answers as GNU grep does.
			(EN, "-Es", b"[\\-z]", b"M\n", b""),
			(EN, "-s", b"[\\\\-a]", b"k\n", b""),
			(EN, "-s", b"[a\\-z]", b"R\n", b""),
			(EN, "-Es", b"[_-z]", b"i\n", b"i\n"),
			(TR_UTF8, "-Es", b"[\\-z]", b"%\n", b""),
			(TR_UTF8, "-s", b"[\\-z]", b"/\n", b""),
			(TR_UTF8, "-s", b"[_-a]", b"w\n", b""),
			(TR_UTF8, "-Es", b"[`-a]", b"D\n", b""),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In a UTF-8 locale that collates (en_US.UTF-8, tr_TR.UTF-8) GNU grep 3.11
	/// gives a bracket expression with a range to the C library's regex, which
	/// reads the range by the locale's collation sequence: `]-A` holds `]`, the
	/// digits and the letters up to `A`, though `]` follows `A` by code point
	/// (`printf '5\n' | grep -s '[]-A]'` prints the line); `a-A` is a range, and
	/// `A-a` ends before it starts (`printf '5\n' | grep -s '[A-a]'` exits 2).
	/// The same holds in an ERE, and under `-i` (`printf 'z\n' | grep -i
	/// '[A-a]'` prints nothing). Regressed: the engine read a range by code
	/// point (`]-A` is no range: the translation held nothing, or the engine
	/// refused it), so each row answered as the engine did, and a bracket that
	/// GNU grep refuses was not refused. Each row is the output of GNU grep 3.11
	/// in the locale (`REFUSES` its refusal), which runs where the system loads
	/// it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_ascii_range_is_read_by_the_c_librarys_collation_in_a_collating_utf8_locale() {
		const EN: &str = "en_US.UTF-8";
		const TR_UTF8: &str = "tr_TR.UTF-8";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 106] = [
			// Red before this commit: a range the engine read by code point.
			(EN, "-Es", b"[]-0]", b"0\n", b"0\n"),
			(EN, "-Es", b"[]-9]", b"5\n", b"5\n"),
			(EN, "-Es", b"[]-A]", b"5\n", b"5\n"),
			(EN, "-Es", b"[]-M]", b"5\n", b"5\n"),
			(EN, "-Es", b"[]-{]", b"a\n", b""),
			(EN, "-Es", b"[:-0]", b"0\n", b"0\n"),
			(EN, "-Es", b"[;-9]", b"5\n", b"5\n"),
			(EN, "-Es", b"[{-A]", b"5\n", b"5\n"),
			(EN, "-Es", b"[~-m]", b"5\n", b"5\n"),
			(EN, "-Es", b"[|-a]", b"5\n", b"5\n"),
			(EN, "-Es", b"[@-0]", b"0\n", b"0\n"),
			(EN, "-Es", b"[<-9]", b"5\n", b"5\n"),
			(EN, "-Es", b"[A-a]", b"5\n", REFUSES),
			(EN, "-Es", b"[a-A]", b"A\n", b"A\n"),
			(EN, "-Es", b"[m-a]", b"5\n", REFUSES),
			(EN, "-Es", b"[0-a]", b"A\n", b""),
			(EN, "-i", b"[]-0]", b"0\n", b"0\n"),
			(EN, "-i", b"[]-9]", b"5\n", b"5\n"),
			(EN, "-i", b"[]-A]", b"5\n", b"5\n"),
			(EN, "-i", b"[]-M]", b"5\n", b"5\n"),
			(EN, "-i", b"[]-{]", b"A\n", b""),
			(EN, "-i", b"[:-0]", b"0\n", b"0\n"),
			(EN, "-i", b"[;-9]", b"5\n", b"5\n"),
			(EN, "-i", b"[{-A]", b"5\n", b"5\n"),
			(EN, "-i", b"[~-m]", b"5\n", b"5\n"),
			(EN, "-i", b"[|-a]", b"5\n", b"5\n"),
			(EN, "-i", b"[@-0]", b"0\n", b"0\n"),
			(EN, "-i", b"[<-9]", b"5\n", b"5\n"),
			(EN, "-i", b"[A-a]", b"z\n", b""),
			(EN, "-i", b"[a-A]", b"A\n", b"A\n"),
			(EN, "-i", b"[0-a]", b"z\n", b""),
			(EN, "-i", b"[a-Z]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[]-0]", b"0\n", b"0\n"),
			(EN, "-Ei", b"[]-9]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[]-A]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[]-M]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[]-{]", b"A\n", b""),
			(EN, "-Ei", b"[:-0]", b"0\n", b"0\n"),
			(EN, "-Ei", b"[;-9]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[{-A]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[~-m]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[|-a]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[@-0]", b"0\n", b"0\n"),
			(EN, "-Ei", b"[<-9]", b"5\n", b"5\n"),
			(EN, "-Ei", b"[A-a]", b"z\n", b""),
			(EN, "-Ei", b"[a-A]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[0-a]", b"z\n", b""),
			(EN, "-Ei", b"[a-Z]", b"A\n", b"A\n"),
			(EN, "-s", b"[]-0]", b"0\n", b"0\n"),
			(EN, "-s", b"[]-9]", b"5\n", b"5\n"),
			(EN, "-s", b"[]-A]", b"5\n", b"5\n"),
			(EN, "-s", b"[]-M]", b"5\n", b"5\n"),
			(EN, "-s", b"[]-{]", b"a\n", b""),
			(EN, "-s", b"[:-0]", b"0\n", b"0\n"),
			(EN, "-s", b"[;-9]", b"5\n", b"5\n"),
			(EN, "-s", b"[{-A]", b"5\n", b"5\n"),
			(EN, "-s", b"[~-m]", b"5\n", b"5\n"),
			(EN, "-s", b"[|-a]", b"5\n", b"5\n"),
			(EN, "-s", b"[@-0]", b"0\n", b"0\n"),
			(EN, "-s", b"[<-9]", b"5\n", b"5\n"),
			(EN, "-s", b"[A-a]", b"5\n", REFUSES),
			(EN, "-s", b"[a-A]", b"A\n", b"A\n"),
			(EN, "-s", b"[m-a]", b"5\n", REFUSES),
			(EN, "-s", b"[0-a]", b"A\n", b""),
			(TR_UTF8, "-Es", b"[]-0]", b"0\n", b"0\n"),
			(TR_UTF8, "-Es", b"[]-9]", b"5\n", b"5\n"),
			(TR_UTF8, "-Es", b"[]-A]", b"5\n", b"5\n"),
			(TR_UTF8, "-Es", b"[A-a]", b"5\n", REFUSES),
			(TR_UTF8, "-Es", b"[a-A]", b"A\n", b"A\n"),
			(TR_UTF8, "-Es", b"[0-a]", b"A\n", b""),
			(TR_UTF8, "-i", b"[]-0]", b"0\n", b"0\n"),
			(TR_UTF8, "-i", b"[]-9]", b"5\n", b"5\n"),
			(TR_UTF8, "-i", b"[]-A]", b"5\n", b"5\n"),
			(TR_UTF8, "-i", b"[A-a]", b"z\n", b""),
			(TR_UTF8, "-i", b"[a-A]", b"A\n", b"A\n"),
			(TR_UTF8, "-i", b"[0-a]", b"z\n", b""),
			(TR_UTF8, "-Ei", b"[]-0]", b"0\n", b"0\n"),
			(TR_UTF8, "-Ei", b"[]-9]", b"5\n", b"5\n"),
			(TR_UTF8, "-Ei", b"[]-A]", b"5\n", b"5\n"),
			(TR_UTF8, "-Ei", b"[A-a]", b"z\n", b""),
			(TR_UTF8, "-Ei", b"[a-A]", b"A\n", b"A\n"),
			(TR_UTF8, "-Ei", b"[0-a]", b"z\n", b""),
			(TR_UTF8, "-s", b"[]-0]", b"0\n", b"0\n"),
			(TR_UTF8, "-s", b"[]-9]", b"5\n", b"5\n"),
			(TR_UTF8, "-s", b"[]-A]", b"5\n", b"5\n"),
			(TR_UTF8, "-s", b"[A-a]", b"5\n", REFUSES),
			(TR_UTF8, "-s", b"[a-A]", b"A\n", b"A\n"),
			(TR_UTF8, "-s", b"[0-a]", b"A\n", b""),
			// Kept: a range both orders agree on, and a refusal that was already one.
			(EN, "-Es", b"[a-z]", b"a\n", b"a\n"),
			(EN, "-Es", b"[0-9]", b"0\n", b"0\n"),
			(EN, "-i", b"[]-A]", b"z\n", b""),
			(EN, "-i", b"[a-z]", b"A\n", b"A\n"),
			(EN, "-i", b"[0-9]", b"0\n", b"0\n"),
			(EN, "-i", b"[m-a]", b"5\n", REFUSES),
			(EN, "-Ei", b"[a-z]", b"A\n", b"A\n"),
			(EN, "-Ei", b"[0-9]", b"0\n", b"0\n"),
			(EN, "-Ei", b"[m-a]", b"5\n", REFUSES),
			(EN, "-s", b"[a-z]", b"a\n", b"a\n"),
			(EN, "-s", b"[0-9]", b"0\n", b"0\n"),
			(EN, "-s", b"[:-0]", b"5\n", b""),
			(TR_UTF8, "-Es", b"[a-z]", b"a\n", b"a\n"),
			(TR_UTF8, "-i", b"[a-z]", b"A\n", b"A\n"),
			(TR_UTF8, "-i", b"[m-a]", b"5\n", REFUSES),
			(TR_UTF8, "-Ei", b"[a-z]", b"A\n", b"A\n"),
			(TR_UTF8, "-Ei", b"[m-a]", b"5\n", REFUSES),
			(TR_UTF8, "-s", b"[a-z]", b"a\n", b"a\n"),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In the C locale and in C.UTF-8, which order by code point, GNU grep 3.11
	/// refuses a bracket expression with a range that ends before it starts
	/// by code point, in a BRE and an ERE, with and without `-i`: `printf 'a\n'
	/// | grep -s '[z-a]'` is an error (exit 2, "Invalid range end"), and so are
	/// `[]-A]`, `[~-!]`, `[a-A]` and `[\-[]` (`\` follows `[`). Regressed: a
	/// BRE with such a range was searched and matched nothing (exit 1), and an
	/// ERE with it was refused only where the engine refused it, so `[\-[]`
	/// held `-` and `[`. Each row is the output of GNU grep 3.11 in the locale
	/// (`REFUSES` its refusal), which runs where the system loads it, and a
	/// test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_range_backwards_by_code_point_is_refused_where_the_locale_orders_by_it() {
		const C: &str = "C";
		const C_UTF8: &str = "C.UTF-8";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 39] = [
			// Red before this commit: the forms without `-i`, which the engine did
			// not refuse (a BRE) or refused as it refuses; the `-i` forms were
			// refused already.
			(C, "-s", b"[z-a]", b"a\n", REFUSES),
			(C, "-Es", b"[z-a]", b"a\n", REFUSES),
			(C, "-i", b"[z-a]", b"a\n", REFUSES),
			(C, "-Ei", b"[z-a]", b"a\n", REFUSES),
			(C, "-s", b"[]-A]", b"a\n", REFUSES),
			(C, "-Es", b"[]-A]", b"a\n", REFUSES),
			(C, "-i", b"[]-A]", b"a\n", REFUSES),
			(C, "-Ei", b"[]-A]", b"a\n", REFUSES),
			(C, "-s", b"[~-!]", b"a\n", REFUSES),
			(C, "-Es", b"[~-!]", b"a\n", REFUSES),
			(C, "-i", b"[~-!]", b"a\n", REFUSES),
			(C, "-Ei", b"[~-!]", b"a\n", REFUSES),
			(C, "-s", b"[a-A]", b"a\n", REFUSES),
			(C, "-Es", b"[a-A]", b"a\n", REFUSES),
			(C, "-s", b"[\\-[]", b"[\n", REFUSES),
			(C, "-Es", b"[\\-[]", b"[\n", REFUSES),
			(C, "-i", b"[\\-[]", b"[\n", REFUSES),
			(C, "-Ei", b"[\\-[]", b"[\n", REFUSES),
			(C_UTF8, "-s", b"[z-a]", b"a\n", REFUSES),
			(C_UTF8, "-Es", b"[z-a]", b"a\n", REFUSES),
			(C_UTF8, "-i", b"[z-a]", b"a\n", REFUSES),
			(C_UTF8, "-Ei", b"[z-a]", b"a\n", REFUSES),
			(C_UTF8, "-s", b"[]-A]", b"a\n", REFUSES),
			(C_UTF8, "-Es", b"[]-A]", b"a\n", REFUSES),
			(C_UTF8, "-i", b"[]-A]", b"a\n", REFUSES),
			(C_UTF8, "-Ei", b"[]-A]", b"a\n", REFUSES),
			(C_UTF8, "-s", b"[\\-[]", b"[\n", REFUSES),
			(C_UTF8, "-Es", b"[\\-[]", b"[\n", REFUSES),
			(C_UTF8, "-i", b"[\\-[]", b"[\n", REFUSES),
			(C_UTF8, "-Ei", b"[\\-[]", b"[\n", REFUSES),
			// Kept: a range that runs forwards, and a lone end.
			(C, "-s", b"[a-z]", b"m\n", b"m\n"),
			(C, "-Es", b"[A-Z]", b"M\n", b"M\n"),
			(C, "-i", b"[a-z]", b"M\n", b"M\n"),
			(C, "-Ei", b"[0-9]", b"5\n", b"5\n"),
			(C, "-s", b"[a-a]", b"a\n", b"a\n"),
			(C_UTF8, "-s", b"[a-z]", b"m\n", b"m\n"),
			(C_UTF8, "-Es", b"[A-Z]", b"M\n", b"M\n"),
			(C_UTF8, "-i", b"[a-z]", b"M\n", b"M\n"),
			(C_UTF8, "-Ei", b"[0-9]", b"5\n", b"5\n"),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In a UTF-8 locale that collates (en_US.UTF-8, tr_TR.UTF-8) GNU grep 3.11
	/// gives a range from `-` to the C library's regex: `printf '$\n' | grep -s
	/// '[--0]'` prints the line, since `$` collates between `-` and `0`, and
	/// `printf '!\n' | grep -Es '[--0]'` exits 1. A range from `^` to `-` is
	/// refused, with and without `-i` (`printf 'a\n' | grep -i '[%^--]'` exits
	/// 2, "Invalid range end"). The translation writes the characters the
	/// library holds beside such a range, and a `]` among them goes first,
	/// where `]--0` would read as the range `]` to `-` (a BRE then matched
	/// nothing and an ERE was a parse error); the range from `^` to `-` is
	/// asked of the library like any other. Each row is the output of GNU grep
	/// 3.11 in the locale (`REFUSES` its refusal), which runs where the system
	/// loads it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_range_from_a_hyphen_follows_the_c_library_and_one_from_a_caret_is_refused() {
		const EN: &str = "en_US.UTF-8";
		const TR_UTF8: &str = "tr_TR.UTF-8";
		const DE_UTF8: &str = "de_DE.UTF-8";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 54] = [
			// Red before this commit: the rows the commit before answered otherwise
			// than GNU grep.
			(EN, "-s", b"[--0]", b"$\n", b"$\n"),
			(EN, "-i", b"[--0]", b"$\n", b"$\n"),
			(EN, "-s", b"[--9]", b"$\n", b"$\n"),
			(EN, "-i", b"[--9]", b"$\n", b"$\n"),
			(EN, "-s", b"[--A]", b"$\n", b"$\n"),
			(EN, "-i", b"[--A]", b"$\n", b"$\n"),
			(EN, "-s", b"[--M]", b"$\n", b"$\n"),
			(EN, "-i", b"[--M]", b"$\n", b"$\n"),
			(EN, "-s", b"[--Z]", b"$\n", b"$\n"),
			(EN, "-i", b"[--Z]", b"$\n", b"$\n"),
			(EN, "-s", b"[%^--]", b"!\n", REFUSES),
			(EN, "-Es", b"[%^--]", b"!\n", REFUSES),
			(TR_UTF8, "-s", b"[--0]", b"$\n", b"$\n"),
			(TR_UTF8, "-i", b"[--0]", b"$\n", b"$\n"),
			(TR_UTF8, "-s", b"[--9]", b"$\n", b"$\n"),
			(TR_UTF8, "-i", b"[--9]", b"$\n", b"$\n"),
			(TR_UTF8, "-s", b"[--A]", b"$\n", b"$\n"),
			(TR_UTF8, "-i", b"[--A]", b"$\n", b"$\n"),
			(TR_UTF8, "-s", b"[--M]", b"$\n", b"$\n"),
			(TR_UTF8, "-Es", b"[--M]", b"$\n", b"$\n"),
			(TR_UTF8, "-i", b"[--M]", b"$\n", b"$\n"),
			(TR_UTF8, "-s", b"[--Z]", b"$\n", b"$\n"),
			(TR_UTF8, "-Es", b"[--Z]", b"$\n", b"$\n"),
			(TR_UTF8, "-i", b"[--Z]", b"$\n", b"$\n"),
			(TR_UTF8, "-s", b"[%^--]", b"!\n", REFUSES),
			(TR_UTF8, "-Es", b"[%^--]", b"!\n", REFUSES),
			(DE_UTF8, "-s", b"[--0]", b"$\n", b"$\n"),
			// Kept: the release before this fix counts as GNU grep does.
			(EN, "-Es", b"[--0]", b"!\n", b""),
			(EN, "-Ei", b"[--0]", b"!\n", b""),
			(EN, "-Es", b"[--9]", b"!\n", b""),
			(EN, "-Ei", b"[--9]", b"!\n", b""),
			(EN, "-Es", b"[--A]", b"!\n", b""),
			(EN, "-Ei", b"[--A]", b"!\n", b""),
			(EN, "-Es", b"[--M]", b"!\n", b""),
			(EN, "-Ei", b"[--M]", b"!\n", b""),
			(EN, "-Es", b"[--Z]", b"!\n", b""),
			(EN, "-Ei", b"[--Z]", b"!\n", b""),
			(EN, "-i", b"[%^--]", b"!\n", REFUSES),
			(EN, "-Ei", b"[%^--]", b"!\n", REFUSES),
			(TR_UTF8, "-Es", b"[--0]", b"!\n", b""),
			(TR_UTF8, "-Ei", b"[--0]", b"!\n", b""),
			(TR_UTF8, "-Es", b"[--9]", b"!\n", b""),
			(TR_UTF8, "-Ei", b"[--9]", b"!\n", b""),
			(TR_UTF8, "-Es", b"[--A]", b"!\n", b""),
			(TR_UTF8, "-Ei", b"[--A]", b"!\n", b""),
			(TR_UTF8, "-s", b"[--M]", b"!\n", b""),
			(TR_UTF8, "-Es", b"[--M]", b"!\n", b""),
			(TR_UTF8, "-Ei", b"[--M]", b"!\n", b""),
			(TR_UTF8, "-s", b"[--Z]", b"!\n", b""),
			(TR_UTF8, "-Es", b"[--Z]", b"!\n", b""),
			(TR_UTF8, "-Ei", b"[--Z]", b"!\n", b""),
			(TR_UTF8, "-i", b"[%^--]", b"!\n", REFUSES),
			(TR_UTF8, "-Ei", b"[%^--]", b"!\n", REFUSES),
			(DE_UTF8, "-Es", b"[--0]", b"!\n", b""),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// Under `-i` in tr_TR.UTF-8, where `i` upper-cases to `İ` and `I` lower-cases
	/// to `ı`, GNU grep 3.11 gives a range to the C library's regex, which holds
	/// `i` and `I` by the range's low end alone: `printf 'i\n' | grep -ic
	/// '[[-z]'` counts 0, and so do `[]-z]`, `[--z]`, `[a-z]` and `[h-j]` on `i`
	/// and on `I`; `[i-a]` and `[i-.]` hold `i` and not `I`; `[I-i]` holds both.
	/// The rows pin that reading in a BRE and an ERE, for a range the
	/// translation keeps as typed (the engine would hold `i` and `I` by code
	/// point, as S does for `[a-z]`) and for one it writes as members. Each row
	/// is the output of GNU grep 3.11 in the locale, which runs where the
	/// system loads it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn i_and_capital_i_in_a_range_are_read_by_the_c_library_under_turkish_case_rules() {
		const TR_UTF8: &str = "tr_TR.UTF-8";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 50] = [
			// Red before this commit: the rows the commit before answered otherwise
			// than GNU grep.
			(TR_UTF8, "-i", b"[[-z]", b"i\n", b""),
			(TR_UTF8, "-i", b"[[-z]", b"I\n", b""),
			(TR_UTF8, "-i", b"[]-z]", b"i\n", b""),
			(TR_UTF8, "-i", b"[]-z]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-.]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-.]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-0]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-0]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-@]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-@]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-A]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-A]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-Z]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-[]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-\\]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-^]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-_]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-`]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-a]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[i-a]", b"I\n", b""),
			(TR_UTF8, "-Ei", b"[[-z]", b"i\n", b""),
			(TR_UTF8, "-Ei", b"[[-z]", b"I\n", b""),
			(TR_UTF8, "-Ei", b"[]-z]", b"i\n", b""),
			(TR_UTF8, "-Ei", b"[]-z]", b"I\n", b""),
			(TR_UTF8, "-Ei", b"[i-a]", b"i\n", b"i\n"),
			(TR_UTF8, "-Ei", b"[i-a]", b"I\n", b""),
			// Kept: the release before this fix counts as GNU grep does.
			// (`[a-z]` among them: S counts 1.)
			(TR_UTF8, "-i", b"[--z]", b"i\n", b""),
			(TR_UTF8, "-i", b"[--z]", b"I\n", b""),
			(TR_UTF8, "-i", b"[--Z]", b"i\n", b""),
			(TR_UTF8, "-i", b"[--Z]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-Z]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-[]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-\\]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-^]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-_]", b"I\n", b""),
			(TR_UTF8, "-i", b"[i-`]", b"I\n", b""),
			(TR_UTF8, "-i", b"[a-z]", b"i\n", b""),
			(TR_UTF8, "-i", b"[a-z]", b"I\n", b""),
			(TR_UTF8, "-i", b"[A-Z]", b"i\n", b""),
			(TR_UTF8, "-i", b"[A-Z]", b"I\n", b""),
			(TR_UTF8, "-i", b"[I-i]", b"i\n", b"i\n"),
			(TR_UTF8, "-i", b"[I-i]", b"I\n", b"I\n"),
			(TR_UTF8, "-i", b"[h-j]", b"i\n", b""),
			(TR_UTF8, "-i", b"[h-j]", b"I\n", b""),
			(TR_UTF8, "-Ei", b"[--z]", b"i\n", b""),
			(TR_UTF8, "-Ei", b"[--z]", b"I\n", b""),
			(TR_UTF8, "-Ei", b"[--Z]", b"i\n", b""),
			(TR_UTF8, "-Ei", b"[--Z]", b"I\n", b""),
			(TR_UTF8, "-Ei", b"[a-z]", b"i\n", b""),
			(TR_UTF8, "-Ei", b"[a-z]", b"I\n", b""),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// Under `-i`, in a list of patterns that holds a back-reference, GNU grep
	/// 3.11 matches no text with an escaped byte that the byte locale's C library
	/// upper-cases: `printf '\xe4\xe4\n' | grep -i '\(\xe4\)\1'` prints nothing
	/// in de_DE.ISO-8859-1 and tr_TR.ISO-8859-9 (`ä`), and on `\xc4\xc4` too,
	/// and so does `\xfd` (`ý`, and `ı` in Turkish). A byte that has no upper
	/// case (`\xdf`, `\xff`) and an upper-case one (`\xc4`) are themselves, and
	/// so is every byte without `-i`. In a UTF-8 locale a non-ASCII letter is
	/// itself too: `printf 'éé\n' | grep -i '\(\é\)\1'` prints the line in
	/// en_US.UTF-8, and on `ÉÉ`. Regressed: the escape read as the byte for
	/// every byte above 0x7F, so the first printed `ää`. Each row is the output
	/// of GNU grep 3.11 in the locale, which runs where the system loads it,
	/// and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_upper_cased_byte_escape_matches_nothing_under_i_with_a_back_reference() {
		const C_UTF8: &str = "C.UTF-8";
		const EN: &str = "en_US.UTF-8";
		const TR_UTF8: &str = "tr_TR.UTF-8";
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], &[u8]); 54] = [
			// Red before this commit: a byte the locale upper-cases, read as itself.
			(DE, "-i", b"\\(\\\xe4\\)\\1", b"\xe4\xe4\n", b""),
			(DE, "-Ei", b"(\\\xe4)\\1", b"\xe4\xe4\n", b""),
			(DE, "-i", b"\\(\\\xe4\\)\\1", b"\xc4\xc4\n", b""),
			(DE, "-i", b"\\(\\\xe9\\)\\1", b"\xe9\xe9\n", b""),
			(DE, "-Ei", b"(\\\xe9)\\1", b"\xe9\xe9\n", b""),
			(DE, "-i", b"\\(\\\xfc\\)\\1", b"\xfc\xfc\n", b""),
			(DE, "-i", b"\\(\\\xfd\\)\\1", b"\xfd\xfd\n", b""),
			(DE, "-Ei", b"(\\\xfd)\\1", b"\xfd\xfd\n", b""),
			(TR, "-i", b"\\(\\\xe4\\)\\1", b"\xe4\xe4\n", b""),
			(TR, "-Ei", b"(\\\xe4)\\1", b"\xe4\xe4\n", b""),
			(TR, "-i", b"\\(\\\xe4\\)\\1", b"\xc4\xc4\n", b""),
			(TR, "-i", b"\\(\\\xe9\\)\\1", b"\xe9\xe9\n", b""),
			(TR, "-Ei", b"(\\\xe9)\\1", b"\xe9\xe9\n", b""),
			(TR, "-i", b"\\(\\\xfc\\)\\1", b"\xfc\xfc\n", b""),
			(TR, "-i", b"\\(\\\xfd\\)\\1", b"\xfd\xfd\n", b""),
			(TR, "-Ei", b"(\\\xfd)\\1", b"\xfd\xfd\n", b""),
			// Kept: the commit before this one answers these as GNU grep does.
			(DE, "-i", b"\\(\\\xc4\\)\\1", b"\xc4\xc4\n", b"\xc4\xc4\n"),
			(DE, "-i", b"\\(\\\xdf\\)\\1", b"\xdf\xdf\n", b"\xdf\xdf\n"),
			(DE, "-i", b"\\(\\\xff\\)\\1", b"\xff\xff\n", b"\xff\xff\n"),
			(DE, "-i", b"\\(\\\xaa\\)\\1", b"\xaa\xaa\n", b"\xaa\xaa\n"),
			(DE, "-i", b"\\(\\\xdd\\)\\1", b"\xdd\xdd\n", b"\xdd\xdd\n"),
			(DE, "-s", b"\\(\\\xe4\\)\\1", b"\xe4\xe4\n", b"\xe4\xe4\n"),
			(DE, "-Es", b"(\\\xe4)\\1", b"\xe4\xe4\n", b"\xe4\xe4\n"),
			(TR, "-i", b"\\(\\\xc4\\)\\1", b"\xc4\xc4\n", b"\xc4\xc4\n"),
			(TR, "-i", b"\\(\\\xdf\\)\\1", b"\xdf\xdf\n", b"\xdf\xdf\n"),
			(TR, "-i", b"\\(\\\xff\\)\\1", b"\xff\xff\n", b"\xff\xff\n"),
			(TR, "-i", b"\\(\\\xaa\\)\\1", b"\xaa\xaa\n", b"\xaa\xaa\n"),
			(TR, "-i", b"\\(\\\xdd\\)\\1", b"\xdd\xdd\n", b"\xdd\xdd\n"),
			(TR, "-s", b"\\(\\\xe4\\)\\1", b"\xe4\xe4\n", b"\xe4\xe4\n"),
			(TR, "-Es", b"(\\\xe4)\\1", b"\xe4\xe4\n", b"\xe4\xe4\n"),
			(C_UTF8, "-i", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\xa9\xc3\xa9\n", b"\xc3\xa9\xc3\xa9\n"),
			(C_UTF8, "-i", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\x89\xc3\x89\n", b"\xc3\x89\xc3\x89\n"),
			(C_UTF8, "-s", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\xa9\xc3\xa9\n", b"\xc3\xa9\xc3\xa9\n"),
			(C_UTF8, "-s", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\x89\xc3\x89\n", b""),
			(C_UTF8, "-Ei", b"(\\\xc3\xa4)\\1", b"\xc3\xa4\xc3\xa4\n", b"\xc3\xa4\xc3\xa4\n"),
			(C_UTF8, "-i", b"\\(\\\xc4\xb1\\)\\1", b"\xc4\xb1\xc4\xb1\n", b"\xc4\xb1\xc4\xb1\n"),
			(C_UTF8, "-i", b"\\(\\\xc4\xb1\\)\\1", b"II\n", b"II\n"),
			(C_UTF8, "-i", b"\\(\\\xd0\xb6\\)\\1", b"\xd0\x96\xd0\x96\n", b"\xd0\x96\xd0\x96\n"),
			(EN, "-i", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\xa9\xc3\xa9\n", b"\xc3\xa9\xc3\xa9\n"),
			(EN, "-i", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\x89\xc3\x89\n", b"\xc3\x89\xc3\x89\n"),
			(EN, "-s", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\xa9\xc3\xa9\n", b"\xc3\xa9\xc3\xa9\n"),
			(EN, "-s", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\x89\xc3\x89\n", b""),
			(EN, "-Ei", b"(\\\xc3\xa4)\\1", b"\xc3\xa4\xc3\xa4\n", b"\xc3\xa4\xc3\xa4\n"),
			(EN, "-i", b"\\(\\\xc4\xb1\\)\\1", b"\xc4\xb1\xc4\xb1\n", b"\xc4\xb1\xc4\xb1\n"),
			(EN, "-i", b"\\(\\\xc4\xb1\\)\\1", b"II\n", b"II\n"),
			(EN, "-i", b"\\(\\\xd0\xb6\\)\\1", b"\xd0\x96\xd0\x96\n", b"\xd0\x96\xd0\x96\n"),
			(TR_UTF8, "-i", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\xa9\xc3\xa9\n", b"\xc3\xa9\xc3\xa9\n"),
			(TR_UTF8, "-i", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\x89\xc3\x89\n", b"\xc3\x89\xc3\x89\n"),
			(TR_UTF8, "-s", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\xa9\xc3\xa9\n", b"\xc3\xa9\xc3\xa9\n"),
			(TR_UTF8, "-s", b"\\(\\\xc3\xa9\\)\\1", b"\xc3\x89\xc3\x89\n", b""),
			(TR_UTF8, "-Ei", b"(\\\xc3\xa4)\\1", b"\xc3\xa4\xc3\xa4\n", b"\xc3\xa4\xc3\xa4\n"),
			(TR_UTF8, "-i", b"\\(\\\xc4\xb1\\)\\1", b"\xc4\xb1\xc4\xb1\n", b"\xc4\xb1\xc4\xb1\n"),
			(TR_UTF8, "-i", b"\\(\\\xc4\xb1\\)\\1", b"II\n", b"II\n"),
			(TR_UTF8, "-i", b"\\(\\\xd0\xb6\\)\\1", b"\xd0\x96\xd0\x96\n", b"\xd0\x96\xd0\x96\n"),
		];
		let differ = differing_outputs(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// Under `-i` a byte locale pairs the bytes that have one upper case in the
	/// locale's C library, as GNU grep 3.11 does: `0xFD` (`ý`) and `0xDD` (`Ý`)
	/// in de_DE.ISO-8859-1, and in tr_TR.ISO-8859-9 `i` with `0xDD` (`İ`) and
	/// `I` with `0xFD` (`ı`), `i` being no case of `I`. Regressed: the matcher
	/// folded ASCII alone, so `[^\xdd]` held `0xFD`, and `printf 'I\xdd\n' |
	/// grep -ic 'i\xdd'` counted 1 in tr_TR.ISO-8859-9 where GNU grep and S
	/// count 0. Under `-z` the newline is a byte of the line, so `printf '\n\0'
	/// | grep -zic '[^\xdd]'` counts 1. Regressed: the sets left the newline
	/// out, and it counted 0 where GNU grep and S count 1. Each row is the count
	/// of GNU grep 3.11 in the locale, which runs where the system loads it, and
	/// a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_its_case_pairs_from_its_c_library() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 30] = [
			(DE, "-ic", b"[^\xdd]", b"\xfd\n", 0),
			(DE, "-Eic", b"[^\xdd]", b"\xfd\n", 0),
			(DE, "-ic", b"[^\xdda]", b"\xfd\n", 0),
			(DE, "-ic", b"[^\xfd]", b"\xdd\n", 0),
			(DE, "-Eic", b"[^\xfd]", b"\xdd\n", 0),
			(DE, "-ic", b"[^\xfda]", b"\xdd\n", 0),
			(DE, "-ic", b"\xdd", b"\xfd\n", 1),
			(DE, "-iFc", b"\xdd", b"\xfd\n", 1),
			(DE, "-ic", b"[\xdd]", b"\xfd\n", 1),
			(TR, "-ic", b"i\xdd", b"I\xdd\n", 0),
			(TR, "-ic", b"i\xfd", b"I\xfd\n", 0),
			(TR, "-ic", b"i[^i]", b"I\xfd\n", 0),
			(TR, "-ic", b"i[^I]", b"I\xdd\n", 0),
			(TR, "-ic", b"i[^\xdd]", b"I\xfd\n", 0),
			(TR, "-ic", b"i[i\xdd]", b"I\xdd\n", 0),
			(TR, "-ic", b"i", b"Ia\n", 0),
			(TR, "-Eic", b"i", b"Ia\n", 0),
			(TR, "-ic", b"I", b"ia\n", 0),
			(DE, "-zic", b"[^\xdd]", b"\n\0", 1),
			(TR, "-zic", b"[^\xdd]", b"\n\0", 1),
			(DE, "-zc", b"[^\xdd]", b"\n\0", 1),
			(TR, "-zc", b"[^\xdd]", b"\n\0", 1),
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-c", b"i", b"ia\n", 1),
			(DE, "-ic", b"i", b"ia\n", 1),
			(DE, "-Eic", b"i", b"ia\n", 1),
			(TR, "-c", b"i", b"ia\n", 1),
			(TR, "-ic", b"i", b"ia\n", 1),
			(TR, "-Eic", b"i", b"ia\n", 1),
			(DE, "-aic", b"[^\xdd]", b"\0\n", 1),
			(TR, "-aic", b"[^\xdd]", b"\0\n", 1),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In a byte locale a range holds the bytes that the C library's regex says
	/// it holds, as GNU grep 3.11 reads one (it gives the range to the system's
	/// regex): `[a-z]` holds the lower case letters and the ones with an accent
	/// (`0xE0` `à`), and no capital, and in tr_TR.ISO-8859-9 no `i` or `I`.
	/// Regressed: the matcher's ranges were by byte value, so `printf '\xc0\n' |
	/// grep -ic '[^a-z]'` counted 1 in de_DE.ISO-8859-1 where GNU grep and S
	/// count 0. Under `-z` a negated range holds the newline (`printf '\n\0' |
	/// grep -zc '[^a-c]'` counts 1), and under `-a` the NUL. Regressed: it
	/// counted 0 for the first, where GNU grep and S count 1. Each row is the
	/// count of GNU grep 3.11 in the locale, which runs where the system loads
	/// it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_a_range_by_the_collation_of_its_c_library() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 30] = [
			(DE, "-ic", b"[^a-z]", b"\xc0\n", 0),
			(DE, "-c", b"[^a-z]", b"\xe0\n", 0),
			(DE, "-ic", b"[^\xdd][a-z]", b"\xfdi\n", 0),
			(DE, "-ic", b"[^\xdd][A-Z]", b"\xfdi\n", 0),
			(DE, "-ic", b"[a-z][^\xdd]", b"i\xfd\n", 0),
			(DE, "-ic", b"[A-Z][^\xdd]", b"i\xfd\n", 0),
			(DE, "-ic", b"[a-z]", b"\xc0\n", 1),
			(DE, "-ic", b"[A-Z]", b"\xc0\n", 1),
			(DE, "-ic", b"[a-h]", b"\xc0\n", 1),
			(TR, "-ic", b"[^a-z]", b"\xc0\n", 0),
			(TR, "-c", b"[^a-z]", b"\xe0\n", 0),
			(TR, "-ic", b"\xdd[a-z]", b"\xddi\n", 0),
			(TR, "-ic", b"\xdd[A-Z]", b"\xddi\n", 0),
			(TR, "-ic", b"\xfd[a-z]", b"\xfdi\n", 0),
			(TR, "-ic", b"\xfd[A-Z]", b"\xfdi\n", 0),
			(TR, "-ic", b"[a-z]", b"\x49\n", 0),
			(TR, "-ic", b"[A-Z]", b"\x49\n", 0),
			(TR, "-ic", b"[h-j]", b"\x49\n", 0),
			(DE, "-zc", b"[^a-c]", b"\n\0", 1),
			(TR, "-zc", b"[^a-c]", b"\n\0", 1),
			(DE, "-zic", b"[^a-c]", b"\n\0", 1),
			(TR, "-zic", b"[^a-c]", b"\n\0", 1),
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-ic", b"[a-z]", b"\x41\n", 1),
			(DE, "-ic", b"[A-Z]", b"\x41\n", 1),
			(DE, "-ic", b"[h-j]", b"\x41\n", 0),
			(TR, "-ic", b"[a-z]", b"\x41\n", 1),
			(TR, "-ic", b"[A-Z]", b"\x41\n", 1),
			(TR, "-ic", b"[h-j]", b"\x41\n", 0),
			(DE, "-ac", b"[^a-c]", b"\0\n", 1),
			(TR, "-ac", b"[^a-c]", b"\0\n", 1),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In a byte locale a range that starts at a byte outside ASCII (`[\xe4-z]`,
	/// `ä` to `z`) is read by the collation of the locale's C library, as GNU
	/// grep 3.11 reads it, where its start is above its end by value: `printf
	/// 'z\n' | grep -c '[\xe4-z]'` counts 1 in de_DE.ISO-8859-1, and `-E` reads
	/// it too. Regressed: the `regex` crate refused such a range, so a BRE fell
	/// back to the pattern's own text and counted 0, and an ERE was an error
	/// (exit 2). Under `-z` `[^\xe4-z]` holds the newline. Regressed: it did
	/// not, and `printf '\n\0' | grep -zc '[^\xe4-z]'` counted 0 where GNU grep
	/// counts 1. Each row is the count of GNU grep 3.11 in the locale, which
	/// runs where the system loads it, and a test host takes the process's
	/// `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_a_range_that_starts_at_a_byte_by_its_collation() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 128] = [
			(DE, "-Eic", b"[A-\xe4]", b"I\n", 0),
			(DE, "-ic", b"[A-\xe4]", b"I\n", 0),
			(DE, "-Ec", b"[[:alpha:]\xe4-z]", b"I\n", 1),
			(DE, "-Eic", b"[[:alpha:]\xe4-z]", b"I\n", 1),
			(DE, "-Ec", b"[\xb1-z]", b"I\n", 0),
			(DE, "-Eic", b"[\xb1-z]", b"I\n", 1),
			(DE, "-Ec", b"[\xe4-\xc4]", b"a\xe4\n", 1),
			(DE, "-Eic", b"[\xe4-\xc4]", b"a\xe4\n", 1),
			(DE, "-Ec", b"[\xe4-z\xdd]", b"I\n", 0),
			(DE, "-Eic", b"[\xe4-z\xdd]", b"I\n", 1),
			(DE, "-Ec", b"[\xe4-z]", b"I\n", 0),
			(DE, "-Eic", b"[\xe4-z]", b"I\n", 1),
			(DE, "-Ec", b"[\xe4-z]*", b"I\n", 1),
			(DE, "-Eic", b"[\xe4-z]*", b"I\n", 1),
			(DE, "-Ec", b"[\xe4-z]x", b"I\n", 0),
			(DE, "-Eic", b"[\xe4-z]x", b"I\n", 0),
			(DE, "-Ec", b"[\xfd-z]", b"I\n", 0),
			(DE, "-Eic", b"[\xfd-z]", b"I\n", 0),
			(DE, "-Ec", b"[\xff-z]", b"I\n", 0),
			(DE, "-Eic", b"[\xff-z]", b"I\n", 1),
			(DE, "-Ec", b"[^\xe4-z]", b"I\n", 1),
			(DE, "-Eic", b"[^\xe4-z]", b"I\n", 0),
			(DE, "-Ec", b"[a-\xe4]", b"h\n", 0),
			(DE, "-Eic", b"[a-\xe4]", b"I\n", 0),
			(DE, "-Ec", b"[a-\xff]", b"z\n", 0),
			(DE, "-c", b"[a-\xff]", b"z\n", 0),
			(DE, "-Eic", b"[a-\xc3\xa4]", b"h\n", 0),
			(DE, "-ic", b"[a-\xc3\xa4]", b"h\n", 0),
			(DE, "-Ec", b"[\xc2\xb1-z]", b"a\n", 1),
			(DE, "-Eic", b"[\xc2\xb1-z]", b"a\n", 1),
			(DE, "-Ec", b"[\xc3\xa4-z]", b"a\n", 1),
			(DE, "-Eic", b"[\xc3\xa4-z]", b"a\n", 1),
			(DE, "-Ec", b"[\xc3\xa4-z]x", b"a\n", 0),
			(DE, "-Eic", b"[\xc3\xa4-z]x", b"a\n", 0),
			(DE, "-Ec", b"[\xc4\xb1-z]", b"a\n", 1),
			(DE, "-Eic", b"[\xc4\xb1-z]", b"a\n", 1),
			(DE, "-Ec", b"i[\xe4-z]", b"I\n", 0),
			(DE, "-Eic", b"i[\xe4-z]", b"I\n", 0),
			(DE, "-Ec", b"i[\xc3\xa4-z]", b"a\n", 0),
			(DE, "-Eic", b"i[\xc3\xa4-z]", b"a\n", 0),
			(TR, "-Eic", b"[A-\xe4]", b"I\n", 0),
			(TR, "-ic", b"[A-\xe4]", b"I\n", 0),
			(TR, "-Ec", b"[[:alpha:]\xe4-z]", b"I\n", 1),
			(TR, "-Eic", b"[[:alpha:]\xe4-z]", b"I\n", 1),
			(TR, "-Ec", b"[\xb1-z]", b"I\n", 0),
			(TR, "-Eic", b"[\xb1-z]", b"I\n", 0),
			(TR, "-Ec", b"[\xe4-\xc4]", b"a\xe4\n", 1),
			(TR, "-Eic", b"[\xe4-\xc4]", b"a\xe4\n", 1),
			(TR, "-Ec", b"[\xe4-z\xdd]", b"I\n", 0),
			(TR, "-Eic", b"[\xe4-z\xdd]", b"I\n", 0),
			(TR, "-Ec", b"[\xe4-z]", b"I\n", 0),
			(TR, "-Eic", b"[\xe4-z]", b"I\n", 0),
			(TR, "-Ec", b"[\xe4-z]*", b"I\n", 1),
			(TR, "-Eic", b"[\xe4-z]*", b"I\n", 1),
			(TR, "-Ec", b"[\xe4-z]x", b"I\n", 0),
			(TR, "-Eic", b"[\xe4-z]x", b"I\n", 0),
			(TR, "-Ec", b"[\xfd-z]", b"I\n", 1),
			(TR, "-Eic", b"[\xfd-z]", b"I\n", 1),
			(TR, "-Ec", b"[\xff-z]", b"I\n", 0),
			(TR, "-Eic", b"[\xff-z]", b"I\n", 0),
			(TR, "-Ec", b"[^\xe4-z]", b"I\n", 1),
			(TR, "-Eic", b"[^\xe4-z]", b"I\n", 1),
			(TR, "-Ec", b"[a-\xe4]", b"h\n", 0),
			(TR, "-Eic", b"[a-\xe4]", b"I\n", 0),
			(TR, "-Ec", b"[a-\xff]", b"i\n", 0),
			(TR, "-c", b"[a-\xff]", b"i\n", 0),
			(TR, "-Ec", b"[a-\xc3\xa4]", b"i\n", 0),
			(TR, "-Eic", b"[a-\xc3\xa4]", b"h\n", 0),
			(TR, "-Ec", b"[\xc2\xb1-z]", b"a\n", 1),
			(TR, "-Eic", b"[\xc2\xb1-z]", b"a\n", 1),
			(TR, "-Ec", b"[\xc3\xa4-z]", b"a\n", 1),
			(TR, "-Eic", b"[\xc3\xa4-z]", b"a\n", 1),
			(TR, "-Ec", b"[\xc3\xa4-z]x", b"a\n", 0),
			(TR, "-Eic", b"[\xc3\xa4-z]x", b"a\n", 0),
			(TR, "-Ec", b"[\xc4\xb1-z]", b"a\n", 1),
			(TR, "-Eic", b"[\xc4\xb1-z]", b"a\n", 1),
			(TR, "-Ec", b"i[\xe4-z]", b"I\n", 0),
			(TR, "-Eic", b"i[\xe4-z]", b"I\n", 0),
			(TR, "-Ec", b"i[\xc3\xa4-z]", b"a\n", 0),
			(TR, "-Eic", b"i[\xc3\xa4-z]", b"a\n", 0),
			(TR, "-Eic", b"x[\xdd-i]", b"I\n", 0),
			(TR, "-ic", b"x[\xdd-i]", b"xi\n", 1),
			(DE, "-zc", b"[^\xe4-z]", b"\n\0", 1),
			(TR, "-zc", b"[^\xe4-z]", b"\n\0", 1),
			(DE, "-zEc", b"[^\xe4-z]", b"\n\0", 1),
			(TR, "-zEc", b"[^\xe4-z]", b"\n\0", 1),
			(DE, "-ac", b"[^\xe4-z]", b"\0\n", 1),
			(TR, "-ac", b"[^\xe4-z]", b"\0\n", 1),
			(DE, "-zEic", b"[^\xe4-z]", b"\n\0", 1),
			(TR, "-zEic", b"[^\xe4-z]", b"\n\0", 1),
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-Eic", b"[A-\xe4]", b"a\n", 1),
			(DE, "-iwc", b"[[:alpha:]\xe4-z]", b"a\xe4\n", 0),
			(DE, "-c", b"[\xb1-z]", b"I\n", 0),
			(DE, "-Ec", b"[\xe4-\xc4]", b"I\n", 0),
			(DE, "-c", b"[\xe4-z\xdd]", b"I\n", 0),
			(DE, "-c", b"[\xe4-z]", b"I\n", 0),
			(DE, "-iwc", b"[\xe4-z]*", b"a\n", 0),
			(DE, "-c", b"[\xe4-z]x", b"I\n", 0),
			(DE, "-c", b"[\xfd-z]", b"I\n", 0),
			(DE, "-c", b"[\xff-z]", b"I\n", 0),
			(DE, "-c", b"[^\xe4-z]", b"h\n", 0),
			(DE, "-Ec", b"[a-\xe4]", b"I\n", 0),
			(DE, "-Ec", b"[a-\xff]", b"I\n", 0),
			(DE, "-Ec", b"[a-\xc3\xa4]", b"a\n", 1),
			(DE, "-c", b"[\xc3\xa4-z]x", b"a\n", 0),
			(DE, "-c", b"i[\xe4-z]", b"I\n", 0),
			(DE, "-c", b"i[\xc3\xa4-z]", b"a\n", 0),
			(TR, "-Eic", b"[A-\xe4]", b"a\n", 1),
			(TR, "-iwc", b"[[:alpha:]\xe4-z]", b"a\xe4\n", 0),
			(TR, "-c", b"[\xb1-z]", b"I\n", 0),
			(TR, "-Ec", b"[\xe4-\xc4]", b"I\n", 0),
			(TR, "-c", b"[\xe4-z\xdd]", b"I\n", 0),
			(TR, "-c", b"[\xe4-z]", b"I\n", 0),
			(TR, "-iwc", b"[\xe4-z]*", b"I\n", 0),
			(TR, "-c", b"[\xe4-z]x", b"I\n", 0),
			(TR, "-c", b"[\xfd-z]", b"\xc4\n", 0),
			(TR, "-c", b"[\xff-z]", b"I\n", 0),
			(TR, "-c", b"[^\xe4-z]", b"h\n", 0),
			(TR, "-Ec", b"[a-\xe4]", b"I\n", 0),
			(TR, "-Ec", b"[a-\xff]", b"I\n", 0),
			(TR, "-Ec", b"[a-\xc3\xa4]", b"a\n", 1),
			(TR, "-c", b"[\xc2\xb1-z]", b"i\n", 0),
			(TR, "-c", b"[\xc3\xa4-z]", b"i\n", 0),
			(TR, "-c", b"[\xc3\xa4-z]x", b"a\n", 0),
			(TR, "-c", b"[\xc4\xb1-z]", b"i\n", 0),
			(TR, "-c", b"i[\xe4-z]", b"I\n", 0),
			(TR, "-c", b"i[\xc3\xa4-z]", b"a\n", 0),
			(TR, "-ic", b"x[\xdd-i]", b"I\n", 0),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In a byte locale a pattern with a back-reference reads a range that has a
	/// byte as an end by the collation of the locale's C library, as GNU grep
	/// 3.11 does: `printf 'a\xe4a\n' | grep -Ec '([\xe4-z])\1'` counts 0 in
	/// de_DE.ISO-8859-1. Under `-i` the bytes of the group match again by the
	/// locale's upper case: in tr_TR.ISO-8859-9 `i` and `I` are not cases of
	/// each other, so `printf 'iIi\n' | grep -ic '\([^\xe4-z]\)\1'` counts 0.
	/// Regressed: a range that starts at a byte was an error (exit 2) where S
	/// counted 0 by falling back to the pattern's own text, a range that ends at
	/// one was read by the values of its bytes, and `i` and `I` matched each
	/// other. Under `-z` such a bracket expression holds the newline: `printf
	/// '\n\n\0' | grep -zc '\([^\xe4-z]\)\\1'` counts 1. Regressed: it counted
	/// 0. A range that is backwards in the locale's collation though forwards by
	/// value is refused with the whole pattern, as the C library refuses it, with
	/// or without `-i`: `printf 'ii\n' | grep -c '\([Z-a]\)\1'` exits 2 in
	/// de_DE.ISO-8859-1 (`REFUSED`). Regressed: only `-i` asked the library, and
	/// it counted 0 where GNU grep exits 2. A range of a pattern with a
	/// back-reference is read as any other is, from the C library, with an end that
	/// is a backslash too: `printf 'aa\n' | grep -c '\([i-\xdd]\)\1'` counts 0 in
	/// tr_TR.ISO-8859-9. Regressed: only a range with a byte as an end was read
	/// there, and the other counted as ASCII's by value (`printf 'ii\n' | grep -c
	/// '\([a-z]\)\1'` counted 1 where GNU grep and S count 0). Each row is the
	/// count of GNU grep 3.11 in the locale, which runs where the system loads it,
	/// and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_a_range_in_a_back_reference_pattern_by_its_collation() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 128] = [
			(DE, "-Ec", b"([\xb1-z])x\\1", b"a\xe4a\n", 0),
			(DE, "-Eic", b"([\xb1-z])x\\1", b"a\xe4a\n", 0),
			(DE, "-Ec", b"([\xe4-z])\\1", b"a\xe4a\n", 0),
			(DE, "-Eic", b"([\xe4-z])\\1", b"a\xe4a\n", 0),
			(DE, "-Ec", b"([^\xe4-z])\\1", b"a\xe4a\n", 0),
			(DE, "-Eic", b"([^\xe4-z])\\1", b"a\xe4a\n", 0),
			(DE, "-Ec", b"([a-\xe4])\\1", b"ii\n", 0),
			(DE, "-Eic", b"([a-\xe4])\\1", b"iIi\n", 0),
			(DE, "-Ec", b"(i)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(DE, "-Eic", b"(i)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(DE, "-c", b"\\([\xb1-z]\\)x\\1", b"a\xe4a\n", 0),
			(DE, "-ic", b"\\([\xb1-z]\\)x\\1", b"a\xe4a\n", 0),
			(DE, "-c", b"\\([\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(DE, "-ic", b"\\([\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(DE, "-c", b"\\([^\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(DE, "-ic", b"\\([^\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(DE, "-c", b"\\([a-\xe4]\\)\\1", b"ii\n", 0),
			(DE, "-ic", b"\\([a-\xe4]\\)\\1", b"iIi\n", 0),
			(DE, "-c", b"\\(i\\)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(DE, "-ic", b"\\(i\\)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(DE, "-Ec", b"x([\xff-z])\\1", b"a\xe4a\n", 0),
			(DE, "-Eic", b"x([\xff-z])\\1", b"a\xe4a\n", 0),
			(DE, "-c", b"x\\([\xff-z]\\)\\1", b"a\xe4a\n", 0),
			(DE, "-ic", b"x\\([\xff-z]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-Ec", b"([\xb1-z])x\\1", b"a\xe4a\n", 0),
			(TR, "-Eic", b"([\xb1-z])x\\1", b"a\xe4a\n", 0),
			(TR, "-Ec", b"([\xe4-z])\\1", b"a\xe4a\n", 0),
			(TR, "-Eic", b"([\xe4-z])\\1", b"a\xe4a\n", 0),
			(TR, "-Ec", b"([^\xe4-z])\\1", b"a\xe4a\n", 0),
			(TR, "-Eic", b"([^\xe4-z])\\1", b"a\xe4a\n", 0),
			(TR, "-Ec", b"([a-\xe4])\\1", b"ii\n", 0),
			(TR, "-Eic", b"([a-\xe4])\\1", b"iIi\n", 0),
			(TR, "-Ec", b"(i)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(TR, "-Eic", b"(i)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(TR, "-c", b"\\([\xb1-z]\\)x\\1", b"a\xe4a\n", 0),
			(TR, "-ic", b"\\([\xb1-z]\\)x\\1", b"a\xe4a\n", 0),
			(TR, "-c", b"\\([\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-ic", b"\\([\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-c", b"\\([^\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-ic", b"\\([^\xe4-z]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-c", b"\\([a-\xe4]\\)\\1", b"ii\n", 0),
			(TR, "-ic", b"\\([a-\xe4]\\)\\1", b"iIi\n", 0),
			(TR, "-c", b"\\(i\\)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(TR, "-ic", b"\\(i\\)[\xe4-z]\\1", b"a\xe4a\n", 0),
			(TR, "-Ec", b"x([\xff-z])\\1", b"a\xe4a\n", 0),
			(TR, "-Eic", b"x([\xff-z])\\1", b"a\xe4a\n", 0),
			(TR, "-c", b"x\\([\xff-z]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-ic", b"x\\([\xff-z]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-ic", b"\\([^\xe4-z]\\)\\1", b"iIi\n", 0),
			(TR, "-Eic", b"([^\xe4-z])\\1", b"iIi\n", 0),
			(DE, "-zc", b"\\([^\xe4-z]\\)\\1", b"\n\n\0", 1),
			(TR, "-zc", b"\\([^\xe4-z]\\)\\1", b"\n\n\0", 1),
			(DE, "-zEc", b"([^\xe4-z])\\1", b"\n\n\0", 1),
			(TR, "-zEc", b"([^\xe4-z])\\1", b"\n\n\0", 1),
			(DE, "-ac", b"\\([^\xe4-z]\\)\\1", b"\0\0\n", 1),
			(TR, "-ac", b"\\([^\xe4-z]\\)\\1", b"\0\0\n", 1),
			(DE, "-c", b"\\([Z-a]\\)\\1", b"ii\n", REFUSED),
			(DE, "-c", b"\\([Y-b]\\)\\1", b"ii\n", REFUSED),
			(DE, "-c", b"\\([Z-a]\\)\\1", b"ZZ\n", REFUSED),
			(DE, "-Ec", b"([A-a])\\1", b"aa\n", REFUSED),
			(DE, "-Ec", b"([Y-b])\\1", b"aa\n", REFUSED),
			(DE, "-c", b"\\([A-a]\\)\\1", b"aa\n", REFUSED),
			(DE, "-Ec", b"([Z-z])\\1", b"ii\n", REFUSED),
			(DE, "-c", b"\\([Z-z]\\)\\1", b"\xe4\xe4\n", REFUSED),
			(DE, "-c", b"\\([B-a]\\)\\1", b"\xe4\xe4\n", REFUSED),
			(DE, "-Ec", b"([B-a])\\1", b"ii\n", REFUSED),
			(DE, "-Ec", b"([Z-a])\\1", b"ii\n", REFUSED),
			(TR, "-c", b"\\([Z-a]\\)\\1", b"zz\n", REFUSED),
			(TR, "-c", b"\\([B-a]\\)\\1", b"ZZ\n", REFUSED),
			(TR, "-Ec", b"([Z-z])\\1", b"AA\n", REFUSED),
			(TR, "-c", b"\\([Z-z]\\)\\1", b"AA\n", REFUSED),
			(TR, "-c", b"\\([Y-b]\\)\\1", b"aa\n", REFUSED),
			(TR, "-Ec", b"([A-a])\\1", b"AA\n", REFUSED),
			(TR, "-c", b"\\([A-a]\\)\\1", b"AA\n", REFUSED),
			(TR, "-Ec", b"([Y-b])\\1", b"aa\n", REFUSED),
			(TR, "-Ec", b"([Z-a])\\1", b"\xe4\xe4\n", REFUSED),
			(TR, "-Ec", b"([B-a])\\1", b"ii\n", REFUSED),
			// Red before this commit: a range the engine read in ASCII's terms.
			(DE, "-c", b"\\([\\xe4-z]\\)\\1", b"ZZ\n", 0),
			(DE, "-c", b"\\([\\xe4-z]\\)\\1", b"AA\n", 0),
			(TR, "-c", b"\\([h-j]\\)\\1", b"ii\n", 0),
			(TR, "-c", b"\\([a-z]\\)\\1", b"ii\n", 0),
			(TR, "-c", b"\\([\\xe4-z]\\)\\1", b"ii\n", 0),
			(TR, "-c", b"\\([\\xe4-z]\\)\\1", b"ZZ\n", 0),
			(TR, "-c", b"\\([\\xe4-z]\\)\\1", b"AA\n", 0),
			(TR, "-c", b"\\([i-\\xdd]\\)\\1", b"aa\n", 0),
			(TR, "-c", b"\\([i-\\xdd]\\)\\1", b"ZZ\n", 0),
			(TR, "-c", b"\\([i-\\xdd]\\)\\1", b"zz\n", 0),
			(TR, "-c", b"\\([i-\\xdd]\\)\\1", b"AA\n", 0),
			(TR, "-c", b"\\([i-\\xdd]\\)\\1", b"\xe4\xe4\n", 0),
			(TR, "-ic", b"\\([i-\\xdd]\\)\\1", b"aa\n", 0),
			(TR, "-ic", b"\\([i-\\xdd]\\)\\1", b"ZZ\n", 0),
			(TR, "-ic", b"\\([i-\\xdd]\\)\\1", b"zz\n", 0),
			(TR, "-ic", b"\\([i-\\xdd]\\)\\1", b"AA\n", 0),
			(TR, "-ic", b"\\([i-\\xdd]\\)\\1", b"\xe4\xe4\n", 0),
			(DE, "-Ec", b"([0-A])\\1", b"ii\n", 1),
			(DE, "-c", b"\\([\\xe4-z]\\)\\1", b"\xe4\xe4\n", 1),
			(TR, "-c", b"\\([i-\\xdd]\\)\\1", b"ii\n", 1),
			(TR, "-Ec", b"([0-A])\\1", b"zz\n", 1),
			(DE, "-c", b"\\([0-A]\\)\\1", b"ii\n", 1),
			(TR, "-c", b"\\([a-z]\\)\\1", b"\xe4\xe4\n", 1),
			(TR, "-ic", b"\\([i-\\xdd]\\)\\1", b"ii\n", 1),
			(TR, "-Ec", b"([a-z])\\1", b"ii\n", 0),
			(TR, "-c", b"\\([0-A]\\)\\1", b"\xe4\xe4\n", 1),
			(DE, "-Ec", b"([a-z])\\1", b"\xe4\xe4\n", 1),
			(TR, "-c", b"\\([\\xe4-z]\\)\\1", b"\xe4\xe4\n", 1),
			(DE, "-c", b"\\([a-z]\\)\\1", b"\xe4\xe4\n", 1),
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-Ec", b"([a-\xe4])\\1", b"a\xe4a\n", 0),
			(DE, "-c", b"\\([a-\xe4]\\)\\1", b"a\xe4a\n", 0),
			(TR, "-Ec", b"([a-\xe4])\\1", b"a\xe4a\n", 0),
			(TR, "-c", b"\\([a-\xe4]\\)\\1", b"a\xe4a\n", 0),
			(DE, "-c", b"\\([a-_]\\)\\1", b"AA\n", REFUSED),
			(DE, "-Eic", b"([a-z])\\1", b"zz\n", 1),
			(DE, "-ic", b"\\([z-A]\\)\\1", b"\xe4\xe4\n", REFUSED),
			(DE, "-ic", b"\\([h-j]\\)\\1", b"AA\n", 0),
			(DE, "-Ec", b"([a-B])\\1", b"ii\n", 1),
			(DE, "-ic", b"\\([_-a]\\)\\1", b"aa\n", 1),
			(TR, "-Eic", b"([A-a])\\1", b"aa\n", 1),
			(TR, "-ic", b"\\([a-z]\\)\\1", b"ZZ\n", 1),
			(TR, "-ic", b"\\([0-A]\\)\\1", b"aa\n", 1),
			(TR, "-Eic", b"([z-A])\\1", b"aa\n", REFUSED),
			(TR, "-Ec", b"([z-A])\\1", b"AA\n", 1),
			(TR, "-Ec", b"([a-Z])\\1", b"aa\n", 1),
			(TR, "-Ec", b"([a-Z])\\1", b"ZZ\n", 1),
			(TR, "-ic", b"\\([a-_]\\)\\1", b"AA\n", REFUSED),
			(TR, "-Ec", b"([a-_])\\1", b"AA\n", REFUSED),
			(TR, "-Eic", b"([\\xdd-i])\\1", b"\xe4\xe4\n", REFUSED),
			(TR, "-c", b"\\([z-A]\\)\\1", b"\xe4\xe4\n", 0),
			(TR, "-Eic", b"([_-a])\\1", b"aa\n", 1),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// Under `-i` a byte locale reads the letters and the bracket expressions of
	/// a pattern with a back-reference as the C library does, as GNU grep 3.11
	/// does: in tr_TR.ISO-8859-9 `i` is a case of `İ` (`0xDD`) and `I` of `ı`
	/// (`0xFD`), and `i` and `I` are no cases of each other, so `printf 'IIx\n' |
	/// grep -ic '\(i\)\1'` counts 0 and `printf '\xddix\n' | grep -ic '\(i\)\1'`
	/// counts 1; in de_DE.ISO-8859-1 `printf 'ii\n' | grep -ic '\([A-a]\)\1'`
	/// counts 0. Regressed: the automaton folded ASCII's case there, so the first
	/// counted 1 where GNU grep and S count 0, the second 0 where GNU grep counts
	/// 1, and the third 1 where both count 0. Each row is the count of GNU grep
	/// 3.11 in the locale, which runs where the system loads it, and a test host
	/// takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_the_letters_of_a_back_reference_pattern_under_i_as_gnu_does() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 64] = [
			(TR, "-ic", b"\\(i\\)\\1", b"IIx\n", 0),
			(TR, "-ic", b"\\(i\\)\\1", b"\xddix\n", 1),
			(TR, "-ic", b"\\(I\\)\\1", b"\xfdIx\n", 1),
			(TR, "-ic", b"\\(I\\)\\1", b"iix\n", 0),
			(TR, "-Eic", b"(i)\\1", b"IIx\n", 0),
			(TR, "-Eic", b"(i)\\1", b"\xddix\n", 1),
			(TR, "-Eic", b"(I)\\1", b"\xfdIx\n", 1),
			(TR, "-Eic", b"(I)\\1", b"iix\n", 0),
			(DE, "-Eic", b"([A-a])\\1", b"ZZ\n", 0),
			(DE, "-Eic", b"([Z-z])\\1", b"AA\n", 0),
			(DE, "-Eic", b"([a-z])\\1", b"\xe4\xe4\n", 1),
			(DE, "-ic", b"\\([a-z]\\)\\1", b"\xe4\xe4\n", 1),
			(DE, "-ic", b"\\([Z-z]\\)\\1", b"ii\n", 0),
			(DE, "-ic", b"\\([A-a]\\)\\1", b"ii\n", 0),
			(DE, "-Eic", b"([A-Z])\\1", b"\xe4\xe4\n", 1),
			(DE, "-ic", b"\\([A-Z]\\)\\1", b"\xe4\xe4\n", 1),
			(TR, "-Eic", b"([A-a])\\1", b"zz\n", 0),
			(TR, "-Eic", b"([Z-z])\\1", b"ii\n", 0),
			(TR, "-ic", b"\\([A-Z]\\)\\1", b"\xe4\xe4\n", 1),
			(TR, "-Eic", b"([a-z])\\1", b"ii\n", 0),
			(TR, "-ic", b"\\([a-z]\\)\\1", b"ii\n", 0),
			(TR, "-ic", b"\\([A-a]\\)\\1", b"zz\n", 0),
			(TR, "-ic", b"\\([Z-z]\\)\\1", b"ii\n", 0),
			(TR, "-Eic", b"([h-j])\\1", b"ii\n", 0),
			// Kept: the release before this fix counts as GNU grep does.
			(TR, "-ic", b"\\(i\\)\\1", b"\xfdIx\n", 0),
			(TR, "-ic", b"\\(i\\)\\1", b"iix\n", 1),
			(TR, "-ic", b"\\(i\\)\\1", b"iIx\n", 0),
			(TR, "-ic", b"\\(I\\)\\1", b"IIx\n", 1),
			(TR, "-ic", b"\\(I\\)\\1", b"\xddix\n", 0),
			(TR, "-ic", b"\\(I\\)\\1", b"iIx\n", 0),
			(TR, "-icx", b"\\(i\\)\\1", b"IIx\n", 0),
			(TR, "-icx", b"\\(i\\)\\1", b"\xfdIx\n", 0),
			(TR, "-icx", b"\\(i\\)\\1", b"\xddix\n", 0),
			(TR, "-icx", b"\\(i\\)\\1", b"iix\n", 0),
			(TR, "-icx", b"\\(i\\)\\1", b"iIx\n", 0),
			(TR, "-icx", b"\\(I\\)\\1", b"IIx\n", 0),
			(TR, "-icx", b"\\(I\\)\\1", b"\xfdIx\n", 0),
			(TR, "-icx", b"\\(I\\)\\1", b"\xddix\n", 0),
			(TR, "-icx", b"\\(I\\)\\1", b"iix\n", 0),
			(TR, "-icx", b"\\(I\\)\\1", b"iIx\n", 0),
			(TR, "-Eic", b"(i)\\1", b"\xfdIx\n", 0),
			(TR, "-Eic", b"(i)\\1", b"iix\n", 1),
			(TR, "-Eic", b"(i)\\1", b"iIx\n", 0),
			(TR, "-Eic", b"(I)\\1", b"IIx\n", 1),
			(TR, "-Eic", b"(I)\\1", b"\xddix\n", 0),
			(TR, "-Eic", b"(I)\\1", b"iIx\n", 0),
			(TR, "-Eicx", b"(i)\\1", b"IIx\n", 0),
			(TR, "-Eicx", b"(i)\\1", b"\xfdIx\n", 0),
			(TR, "-Eicx", b"(i)\\1", b"\xddix\n", 0),
			(TR, "-Eicx", b"(i)\\1", b"iix\n", 0),
			(TR, "-Eicx", b"(i)\\1", b"iIx\n", 0),
			(TR, "-Eicx", b"(I)\\1", b"IIx\n", 0),
			(TR, "-Eicx", b"(I)\\1", b"\xfdIx\n", 0),
			(TR, "-Eicx", b"(I)\\1", b"\xddix\n", 0),
			(TR, "-Eicx", b"(I)\\1", b"iix\n", 0),
			(TR, "-Eicx", b"(I)\\1", b"iIx\n", 0),
			(DE, "-ic", b"\\([_-a]\\)\\1", b"AA\n", 1),
			(DE, "-ic", b"\\([Y-b]\\)\\1", b"AA\n", REFUSED),
			(DE, "-Eic", b"([a-Z])\\1", b"zz\n", 1),
			(DE, "-ic", b"\\([B-a]\\)\\1", b"ZZ\n", REFUSED),
			(TR, "-Eic", b"([a-Z])\\1", b"\xe4\xe4\n", 1),
			(TR, "-Eic", b"([a-B])\\1", b"zz\n", 0),
			(TR, "-Eic", b"([z-A])\\1", b"\xe4\xe4\n", REFUSED),
			(TR, "-Eic", b"([B-a])\\1", b"aa\n", REFUSED),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// The classes of a pattern with a back-reference are read from the C library
	/// as those of any other pattern are, as GNU grep 3.11 does: in
	/// de_DE.ISO-8859-1 `0xC0` (`À`) is a word character, so `printf
	/// '\xc0\xc0\n' | grep -c '\(\w\)\1'` counts 1, with `-i` and in an ERE too.
	/// Regressed: `\w`, `\s` and the classes of a bracket expression with no
	/// byte as an end were ASCII's there, so it counted 0 where GNU grep counts 1
	/// (S counts 0). Each row is the count of GNU grep 3.11 in the locale, which
	/// runs where the system loads it, and a test host takes the process's
	/// `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_the_classes_of_a_back_reference_pattern_as_gnu_does() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 66] = [
			// Red before this commit: a class the engine read in ASCII's terms.
			(DE, "-c", b"\\(\\w\\)\\1", b"\xc0\xc0\n", 1),
			(DE, "-ic", b"\\(\\w\\)\\1", b"\xc0\xc0\n", 1),
			(DE, "-Eic", b"(\\w)\\1", b"\xc0\xc0\n", 1),
			(TR, "-ic", b"\\(\\W\\)\\1", b"\xe0\xe0\n", 0),
			(TR, "-c", b"\\([[:punct:]]\\)\\1", b"\xb2\xb2\n", 1),
			(DE, "-c", b"\\(\\W\\)\\1", b"\xfd\xfd\n", 0),
			(TR, "-ic", b"\\([0-9]\\)\\1", b"\xb2\xb2\n", 0),
			(DE, "-Ec", b"([[:alnum:]])\\1", b"\xe0\xe0\n", 1),
			(TR, "-c", b"\\([[:alpha:]]\\)\\1", b"\xc0\xc0\n", 1),
			(DE, "-c", b"\\([[:alpha:]]\\)\\1", b"\xe0\xe0\n", 1),
			(DE, "-ic", b"\\([0-9]\\)\\1", b"\xb2\xb2\n", 0),
			(DE, "-Eic", b"(\\w)\\1", b"\xdd\xdd\n", 1),
			(TR, "-Ec", b"(\\W)\\1", b"\xe0\xe0\n", 0),
			(TR, "-c", b"\\(\\W\\)\\1", b"\xdd\xdd\n", 0),
			(DE, "-Eic", b"(\\w)\\1", b"\xfd\xfd\n", 1),
			(DE, "-Eic", b"(\\W)\\1", b"\xfd\xfd\n", 0),
			(TR, "-c", b"\\(\\w\\)\\1", b"\xe0\xe0\n", 1),
			(TR, "-Eic", b"(\\w)\\1", b"\xe0\xe0\n", 1),
			(TR, "-c", b"\\(\\w\\)\\1", b"\xfd\xfd\n", 1),
			(TR, "-c", b"\\([A-Z]\\)\\1", b"\xc0\xc0\n", 1),
			(DE, "-c", b"\\([[:alpha:]]\\)\\1", b"\xfd\xfd\n", 1),
			(TR, "-c", b"\\([[:lower:]]\\)\\1", b"\xfd\xfd\n", 1),
			(DE, "-Ec", b"([[:lower:]])\\1", b"\xe0\xe0\n", 1),
			(TR, "-c", b"\\([[:alnum:]]\\)\\1", b"\xe0\xe0\n", 1),
			(DE, "-Eic", b"([0-9])\\1", b"\xb2\xb2\n", 0),
			(TR, "-ic", b"\\(\\W\\)\\1", b"\xfd\xfd\n", 0),
			(DE, "-c", b"\\([[:alnum:]]\\)\\1", b"\xfd\xfd\n", 1),
			(DE, "-ic", b"\\(\\W\\)\\1", b"\xc0\xc0\n", 0),
			(DE, "-c", b"\\([[:punct:]]\\)\\1", b"\xb2\xb2\n", 1),
			(TR, "-Eic", b"(\\w)\\1", b"\xc0\xc0\n", 1),
			(TR, "-ic", b"\\(\\W\\)\\1", b"\xc0\xc0\n", 0),
			(DE, "-c", b"\\([^[:alpha:]]\\)\\1", b"\xdd\xdd\n", 0),
			(TR, "-Ec", b"([[:alpha:]])\\1", b"\xfd\xfd\n", 1),
			(DE, "-Ec", b"([^[:alpha:]])\\1", b"\xe0\xe0\n", 0),
			(TR, "-Ec", b"([[:alpha:]])\\1", b"\xc0\xc0\n", 1),
			(DE, "-c", b"\\([^[:alpha:]]\\)\\1", b"\xc0\xc0\n", 0),
			(DE, "-c", b"\\([a-z]\\)\\1", b"\xfd\xfd\n", 1),
			(DE, "-Ec", b"([[:alnum:]])\\1", b"\xc0\xc0\n", 1),
			(DE, "-c", b"\\([[:lower:]]\\)\\1", b"\xfd\xfd\n", 1),
			(TR, "-c", b"\\(\\W\\)\\1", b"\xc0\xc0\n", 0),
			(TR, "-Ec", b"([a-z])\\1", b"ii\n", 0),
			(TR, "-c", b"\\(\\W\\)\\1", b"\xfd\xfd\n", 0),
			(TR, "-c", b"\\([^[:alpha:]]\\)\\1", b"\xc0\xc0\n", 0),
			(TR, "-Eic", b"(\\W)\\1", b"\xfd\xfd\n", 0),
			(DE, "-Ec", b"(\\w)\\1", b"\xc0\xc0\n", 1),
			(TR, "-ic", b"\\(\\w\\)\\1", b"\xfd\xfd\n", 1),
			(TR, "-Eic", b"(\\W)\\1", b"\xe0\xe0\n", 0),
			(TR, "-c", b"\\(\\w\\)\\1", b"\xc0\xc0\n", 1),
			(DE, "-Ec", b"([[:lower:]])\\1", b"\xfd\xfd\n", 1),
			(DE, "-Eic", b"(\\W)\\1", b"\xe0\xe0\n", 0),
			(TR, "-c", b"\\([[:punct:]]\\)\\1", b"\xd7\xd7\n", 1),
			// Kept: the release before this fix counts as GNU grep does.
			(TR, "-ic", b"\\([[:space:]]\\)\\1", b"\xdd\xdd\n", 0),
			(TR, "-c", b"\\([[:upper:]]\\)\\1", b"  \n", 0),
			(TR, "-ic", b"\\([[:upper:]]\\)\\1", b"\xc0\xc0\n", 1),
			(TR, "-Eic", b"([[:upper:]])\\1", b"\xb2\xb2\n", 0),
			(DE, "-ic", b"\\([0-9]\\)\\1", b"\xc0\xc0\n", 0),
			(DE, "-Eic", b"([a-z])\\1", b"\xb2\xb2\n", 0),
			(TR, "-ic", b"\\([[:alpha:]]\\)\\1", b"\xa0\xa0\n", 0),
			(DE, "-c", b"\\([[:upper:]]\\)\\1", b"_\x5f\n", 0),
			(DE, "-ic", b"\\(\\W\\)\\1", b"ii\n", 0),
			(DE, "-c", b"\\(\\s\\)\\1", b"_\x5f\n", 0),
			(DE, "-c", b"\\(\\s\\)\\1", b"\xfd\xfd\n", 0),
			(DE, "-ic", b"\\([A-Z]\\)\\1", b"II\n", 1),
			(DE, "-c", b"\\([[:alnum:]]\\)\\1", b"\xa0\xa0\n", 0),
			(DE, "-ic", b"\\([a-z]\\)\\1", b"\xb2\xb2\n", 0),
			(DE, "-ic", b"\\([^[:alpha:]]\\)\\1", b"_\x5f\n", 1),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// A range of ASCII digits holds the digits by value, as GNU grep 3.11 reads
	/// it in every locale, in a bracket expression that is not negated and holds
	/// no other kind of range: `printf '\xb2\n' | grep -c '[0-9]'`, `'[0-9_]'` and
	/// `'[0-9[:alpha:]]'` count 0 in de_DE.ISO-8859-1. A bracket expression with
	/// another range (`[0-9a-f]`) or a negation (`[^0-9]`) is read by the
	/// collation of the C library, which sorts `0xB2` (`²`) among the digits:
	/// `grep -c '[0-9a-f]'` counts 1 and `grep -c '[^0-9]'` counts 0. Regressed:
	/// every range was the library's, so each of the first three counted 1 where
	/// GNU grep and S count 0. Each row is the count of GNU grep 3.11 in the
	/// locale, which runs where the system loads it, and a test host takes the
	/// process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_a_range_of_digits_by_value() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 102] = [
			// Red before this commit: a range of digits the library read by collation.
			(TR, "-ic", b"[0-9]", b"\xb9\n", 0),
			(DE, "-wc", b"[1-3]", b"\xbc\n", 0),
			(DE, "-c", b"x[0-9]", b"x\xb2\n", 0),
			(TR, "-c", b"[1-3]", b"\xbc\n", 0),
			(DE, "-oc", b"[1-3]", b"\xb9\n", 0),
			(TR, "-oc", b"[1-3]", b"\xb2\n", 0),
			(DE, "-wc", b"[0-9]", b"\xb2\n", 0),
			(DE, "-oc", b"[1-3]", b"x\xb2\n", 0),
			(TR, "-wc", b"[0-9]", b"\xb9\n", 0),
			(TR, "-oc", b"[2-4]", b"\xb3\n", 0),
			(TR, "-Ec", b"[0-9]", b"\xbc\n", 0),
			(TR, "-Ec", b"x[0-9]", b"x\xb2\n", 0),
			(DE, "-ic", b"[1-3]", b"\xb2\n", 0),
			(DE, "-c", b"[1-3]", b"\xb9\n", 0),
			(TR, "-wc", b"[2-4]", b"\xb2\xb2\n", 0),
			(TR, "-c", b"[1-3]", b"\xb2\xb2\n", 0),
			(DE, "-Ec", b"[1-3]", b"\xb9\n", 0),
			(TR, "-Ec", b"[0-9]", b"\xb3\n", 0),
			(TR, "-ic", b"[1-3]", b"x\xb2\n", 0),
			(DE, "-oc", b"[1-3]", b"\xb2\xb2\n", 0),
			(TR, "-Ec", b"[1-3]", b"x\xb2\n", 0),
			(TR, "-wc", b"[1-3]", b"\xb2\n", 0),
			(TR, "-Ec", b"[0-9]", b"\xb2\n", 0),
			(DE, "-ic", b"[2-4]", b"\xb3\n", 0),
			(TR, "-c", b"x[0-9]", b"x\xb2\n", 0),
			(TR, "-oc", b"[1-3]", b"\xb9\n", 0),
			(DE, "-oc", b"[0-9]\\{2\\}", b"\xb2\xb2\n", 0),
			(DE, "-oc", b"[2-4]", b"\xb2\xb2\n", 0),
			(TR, "-Ec", b"[2-4]", b"\xb2\xb2\n", 0),
			(TR, "-c", b"[0-9]", b"\xb9\n", 0),
			(DE, "-oc", b"[2-4]", b"\xb3\n", 0),
			(TR, "-ic", b"[1-3]", b"\xb2\xb2\n", 0),
			(TR, "-oc", b"[1-3]", b"\xb2\xb2\n", 0),
			(DE, "-oc", b"[0-9]", b"\xb2\xb2\n", 0),
			(DE, "-Ec", b"[0-9]", b"\xb3\n", 0),
			(DE, "-wc", b"[0-9]", b"\xbc\n", 0),
			(TR, "-ic", b"[0-9]", b"\xb2\xb2\n", 0),
			(DE, "-Ec", b"[0-9]{2}", b"\xb2\xb2\n", 0),
			(DE, "-wc", b"[0-9]\\{2\\}", b"\xb2\xb2\n", 0),
			(DE, "-ic", b"[1-3]", b"\xb2\xb2\n", 0),
			(DE, "-c", b"[0-9_]", b"\xb2\n", 0),
			(DE, "-c", b"[0-9a]", b"\xb2\n", 0),
			(TR, "-c", b"[0-9a]", b"\xb2\n", 0),
			(DE, "-c", b"[-0-9]", b"\xb2\n", 0),
			(TR, "-c", b"[-0-9]", b"\xb2\n", 0),
			(DE, "-c", b"[0-9[:alpha:]]", b"\xb2\n", 0),
			(DE, "-c", b"[1-3x]", b"\xbc\n", 0),
			(TR, "-c", b"[1-3x]", b"\xbc\n", 0),
			(DE, "-zc", b"[0-9_]", b"\xb2\0", 0),
			(DE, "-oc", b"[0-9_]", b"\xbc\n", 0),
			(TR, "-oc", b"[0-9_]", b"\xb9\n", 0),
			(DE, "-wc", b"[0-9a]", b"\xb9\n", 0),
			(DE, "-oc", b"[0-9a]", b"\xbc\n", 0),
			(TR, "-oc", b"[0-9a]", b"\xbc\n", 0),
			(TR, "-c", b"[0-9a]", b"\xb9\n", 0),
			(DE, "-wc", b"[-0-9]", b"\xbc\n", 0),
			(DE, "-zc", b"[-0-9]", b"\xbc\0", 0),
			(TR, "-Ec", b"[-0-9]", b"\xbc\n", 0),
			(TR, "-wc", b"[-0-9]", b"\xbc\n", 0),
			(DE, "-zc", b"[0-9[:alpha:]]", b"\xbc\0", 0),
			(TR, "-Ec", b"[0-9[:alpha:]]", b"\xb2\n", 0),
			(DE, "-oc", b"[1-3x]", b"\xb2\n", 0),
			(TR, "-Ec", b"[1-3x]", b"\xb2\n", 0),
			(TR, "-ic", b"[1-3x]", b"\xb2\n", 0),
			(DE, "-zc", b"[-0-5]", b"\xb2\0", 0),
			(TR, "-ic", b"[[:alnum:]1-3]", b"\xb9\n", 0),
			(DE, "-c", b"[1-3.]", b"\xb9\n", 0),
			(DE, "-ic", b"[0-5[:digit:]]", b"\xb9\n", 0),
			(TR, "-ic", b"[[:alnum:]0-9]", b"\xb9\n", 0),
			(TR, "-ic", b"[0-5[:alnum:]]", b"\xb2\n", 0),
			(TR, "-zc", b"[.0-9]", b"\xbc\0", 0),
			(TR, "-ic", b"[0-5.]", b"\xb9\n", 0),
			(DE, "-zc", b"[-1-3]", b"\xb2\0", 0),
			(DE, "-ic", b"[[:alpha:]1-3]", b"\xb2\n", 0),
			(TR, "-c", b"[0-9_]", b"\xb2\n", 0),
			(TR, "-c", b"[0-9[:alpha:]]", b"\xb2\n", 0),
			// Kept: the release before this fix counts as GNU grep does.
			(TR, "-oc", b"[[:digit:]]", b"\xbc\n", 0),
			(DE, "-oc", b"[[:digit:]]", b"\xe4\n", 0),
			(DE, "-ic", b"[0-9]\\{2\\}", b"a\n", 0),
			(DE, "-c", b"[1-3]", b"x2\n", 1),
			(TR, "-ic", b"[[:digit:]]", b"x\xb2\n", 0),
			(TR, "-c", b"x[0-9]", b"\xbc\n", 0),
			(TR, "-oc", b"[0-9]*x", b"\xb3\n", 0),
			(DE, "-wc", b"[0-9a-f]", b"5\n", 1),
			(DE, "-wc", b"[2-4]", b"x2\n", 0),
			(TR, "-oc", b"[^0-9]", b"a\n", 1),
			(TR, "-oc", b"[2-4]", b"\xbc\n", 0),
			(TR, "-c", b"[0-9]", b"x2\n", 1),
			(TR, "-ic", b"[0-9]*x", b"\xbc\n", 0),
			(DE, "-c", b"[2-4]", b"\xbc\n", 0),
			(TR, "-wc", b"[^0-9]", b"x\xb2\n", 1),
			(TR, "-ic", b"[[:digit:]]", b"a\n", 0),
			(DE, "-c", b"[0-9a-f]", b"\xb2\n", 1),
			(TR, "-c", b"[0-9a-f]", b"\xb2\n", 1),
			(DE, "-c", b"[^0-9]", b"\xb2\n", 0),
			(TR, "-c", b"[^0-9]", b"\xb2\n", 0),
			(DE, "-c", b"[^0-9_]", b"\xb2\n", 0),
			(TR, "-c", b"[^0-9_]", b"\xb2\n", 0),
			(DE, "-c", b"[0-9a-z]", b"\xb2\n", 1),
			(TR, "-c", b"[0-9a-z]", b"\xb2\n", 1),
			(DE, "-c", b"[^[:xdigit:]2-4]", b"\xb9\n", 1),
			(DE, "-ic", b"[5-z0-5]", b"\xb9\n", 1),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// The `^` and `$` of a `-z -w` search of a byte locale are the ends of a
	/// record, as GNU grep 3.11 reads them (a pattern that holds one is read by
	/// `ByteWords`, not by the one regex): `printf 'fox\0fox\0' | grep -zwc
	/// 'fox$'` counts 2 in de_DE.ISO-8859-1. Each row is the count of GNU grep
	/// 3.11 in the locale, which runs where the system loads it, and a test host
	/// takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_locale_reads_the_anchors_of_a_z_w_search_as_gnu_does() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 16] = [
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-zEwc", b"^fo|fox$", b"fox\0fox\0", 2),
			(DE, "-zEwc", b"^fo|fox$", b"fox\0\0fox", 2),
			(DE, "-zwc", b"^fox", b"fox\0fox\0", 2),
			(DE, "-zwc", b"^fox", b"fox\0\0fox", 2),
			(DE, "-zwc", b"^fox$", b"fox\0fox\0", 2),
			(DE, "-zwc", b"^fox$", b"fox\0\0fox", 2),
			(DE, "-zwc", b"fox$", b"fox\0fox\0", 2),
			(DE, "-zwc", b"fox$", b"fox\0\0fox", 2),
			(TR, "-zEwc", b"^fo|fox$", b"fox\0fox\0", 2),
			(TR, "-zEwc", b"^fo|fox$", b"fox\0\0fox", 2),
			(TR, "-zwc", b"^fox", b"fox\0fox\0", 2),
			(TR, "-zwc", b"^fox", b"fox\0\0fox", 2),
			(TR, "-zwc", b"^fox$", b"fox\0fox\0", 2),
			(TR, "-zwc", b"^fox$", b"fox\0\0fox", 2),
			(TR, "-zwc", b"fox$", b"fox\0fox\0", 2),
			(TR, "-zwc", b"fox$", b"fox\0\0fox", 2),
		];
		let differ = differing_rows(&rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// In a byte locale that only `LC_CTYPE` names, beside `LC_COLLATE` of the C
	/// locale (which orders by value), GNU grep still gives a bracket expression
	/// to the C library, which under `-i` folds the ends of a range first:
	/// `printf 'a\n' | grep -ic '[a-A]'` counts 0, and `[f-D]` is refused with
	/// exit 2 ("Invalid range end"). Without `-i` the library agrees with the
	/// order by value. Regressed: a range whose end is before its start by value
	/// was refused whatever the case, so `[a-A]` exited 2 where GNU grep and S
	/// count 0. Each row is the count of GNU grep 3.11 in the locale (`REFUSED`:
	/// exit 2 and no output), which runs where the system loads it, and a test
	/// host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_byte_ctype_beside_a_c_collation_reads_an_i_range_as_the_c_library_does() {
		const DE: &str = "de_DE.ISO-8859-1";
		const TR: &str = "tr_TR.ISO-8859-9";
		let rows: [(&str, &str, &[u8], &[u8], u8); 38] = [
			(DE, "-ic", b"[a-A]", b"a\n", 0),
			(DE, "-ic", b"[a-A]", b"A\n", 0),
			(DE, "-ic", b"[z-Z]", b"z\n", 0),
			(DE, "-Eic", b"[a-A]", b"a\n", 0),
			(DE, "-ic", b"[\xfd-\xdd]", b"\xfd\n", 0),
			(DE, "-ic", b"[^a-A]", b"b\n", 1),
			(DE, "-ic", b"i[a-A]", b"ia\n", 0),
			(DE, "-ic", b"\\([a-A]\\)\\1", b"ii\n", 0),
			(DE, "-Eic", b"([a-A])\\1", b"ii\n", 0),
			(TR, "-ic", b"[a-A]", b"a\n", 0),
			(TR, "-ic", b"[a-A]", b"A\n", 0),
			(TR, "-ic", b"[z-Z]", b"z\n", 0),
			(TR, "-Eic", b"[a-A]", b"a\n", 0),
			(TR, "-ic", b"[\xfd-\xdd]", b"\xfd\n", 0),
			(TR, "-ic", b"[\xdd-i]", b"i\n", 0),
			(TR, "-ic", b"[^a-A]", b"b\n", 1),
			(TR, "-ic", b"i[a-A]", b"ia\n", 0),
			(TR, "-ic", b"\\([a-A]\\)\\1", b"ii\n", 0),
			(TR, "-Eic", b"([a-A])\\1", b"ii\n", 0),
			(TR, "-ic", b"\\([\xdd-i]\\)\\1", b"ii\n", 0),
			// Kept: the release before this fix counts as GNU grep does.
			(DE, "-c", b"[z-a]", b"a\n", REFUSED),
			(TR, "-c", b"[z-a]", b"a\n", REFUSED),
			(TR, "-ic", b"[h-j]", b"I\n", 0),
			(DE, "-ic", b"[f-D]", b"f\n", REFUSED),
			(DE, "-Eic", b"[f-D]", b"D\n", REFUSED),
			(DE, "-ic", b"[\xdd-i]", b"i\n", REFUSED),
			(DE, "-ic", b"[a-z]", b"A\n", 1),
			(DE, "-ic", b"[h-j]", b"I\n", 1),
			(DE, "-ic", b"[Z-a]", b"a\n", REFUSED),
			(DE, "-ic", b"\\([\xdd-i]\\)\\1", b"ii\n", REFUSED),
			(DE, "-ic", b"\\([f-D]\\)\\1", b"ff\n", REFUSED),
			(DE, "-ic", b"\\([Z-a]\\)\\1", b"ii\n", REFUSED),
			(TR, "-ic", b"[f-D]", b"f\n", REFUSED),
			(TR, "-Eic", b"[f-D]", b"D\n", REFUSED),
			(TR, "-ic", b"[a-z]", b"A\n", 1),
			(TR, "-ic", b"[Z-a]", b"a\n", REFUSED),
			(TR, "-ic", b"\\([f-D]\\)\\1", b"ff\n", REFUSED),
			(TR, "-ic", b"\\([Z-a]\\)\\1", b"ii\n", REFUSED),
		];
		let differ = differing_rows_in("LC_CTYPE", &rows).await;
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	#[test]
	fn a_bracket_range_with_a_byte_end_is_found() {
		for (pattern, found) in [
			(&b"[a-\xff]"[..], true),
			(b"[\xff-z]", true),
			(b"[^a-\xff]", true),
			(b"x[]-\xff]y", true),
			(b"[a-z][\x80-\xff]", true),
			(b"[a-z\xff]", false),
			(b"[\xff]", false),
			(b"[a-]", false),
			(b"[a\xff-]", false),
			(b"[[:alpha:]-\xff]", false),
			(b"\\[a-\xff]", false),
			(b"a-\xff", false),
		] {
			assert_eq!(holds_range_with_byte_end(&[pattern.to_vec()]), found, "{}", pattern.escape_ascii());
		}
	}

	/// GNU grep 3.11 reads `-P`'s `\d` as the ASCII digits alone in a UTF-8
	/// locale, whichever PCRE2 it is built with, while `\p{Nd}` still holds
	/// every decimal digit, `é` is still one character of either case, and a
	/// line that is not UTF-8 is still searched. Failure mode: `\d` matched
	/// `٣` (U+0663), as PCRE2's Unicode properties read it. Each expectation is
	/// GNU grep 3.11's in the C.UTF-8 locale.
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
				run_in_locale(args, stdin, "C.UTF-8").await,
				(code, out.to_vec()),
				"grep {args:?}"
			);
		}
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
	/// expectation is GNU grep 3.11's.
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
			let found = run_in_locale(args, stdin, "C.UTF-8").await;
			assert_eq!(found, (code, out.to_vec()), "grep {args:?} on {line}");
		}
		// 524,288 matches on one line of 2 MiB: well within the bound in one
		// pass, far past it when the line is read again for each match. With
		// two patterns `-o` also takes the longest match at each start.
		let line = [b"foo ".repeat(1 << 19), b"\n".to_vec()].concat();
		for args in [&["-ow", "foo"][..], &["-ow", "-e", "foo", "-e", "fo"]] {
			let started = std::time::Instant::now();
			let (code, out) = run_in_locale(args, &line, "C.UTF-8").await;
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
			let found = run_in_locale(&["-cw", pattern], &lines, "C.UTF-8").await;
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
	/// elsewhere it was read as U+FFFD, which matched no line. Each
	/// expectation is GNU grep 3.11's.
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
			let vars = [("LC_ALL", locale)];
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

	/// Runs `grep` with `args`, which need not be UTF-8, on `stdin` in the
	/// shell locale `locale` (`LC_ALL`), returning its exit status and the
	/// bytes of its stdout and its stderr.
	#[cfg(unix)]
	async fn run_bytes(args: &[&[u8]], stdin: &[u8], locale: &str) -> (i32, Vec<u8>, String) {
		use std::os::unix::ffi::OsStrExt as _;

		let argv: Vec<&OsStr> = std::iter::once(OsStr::new("grep"))
			.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
			.collect();
		let vars = [("LC_ALL", locale)];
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
	/// A line whose search goes past the step bound is refused, exit 2, with
	/// a message that names back-references; GNU counts it `0`. Failure mode:
	/// a BRE with a back-reference was searched as its own text, so `\(a\)\1`
	/// matched `x\(a\)\1y` and no `aa`, and an ERE with one was refused, exit
	/// 2. Each other expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_runs_or_is_refused_never_searched_as_text() {
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &[&b"-c"[..], br"\(a\)\1"][..], &b"aa\n"[..], (0, &b"1\n"[..])),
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

		// GNU counts `0` here; the search of the line goes past the step bound.
		let line = format!("x{}c\n", "a".repeat(40));
		let (code, out, err) = run_bytes(&[b"-cE", br"(a*)*\1b"], line.as_bytes(), "C.UTF-8").await;
		assert_eq!((code, out.as_slice()), (2, &b""[..]), "{err}");
		assert!(err.starts_with("grep: (standard input): "), "{err}");
		assert!(err.contains("back-reference"), "{err}");
		assert_eq!(err.lines().count(), 1, "{err}");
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
			let (code, out) = run_in_locale(args, stdin, "C.UTF-8").await;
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
			let (code, out) = run_in_locale(&args, input.as_bytes(), "C.UTF-8").await;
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

	/// In a multibyte locale that is not UTF-8, `-w` reads the characters beside
	/// a word through the C library, as GNU grep 3.11 does: a character that
	/// holds `iswalnum` (a letter or digit of the locale, two or more bytes
	/// long or the one byte of a half-width kana) is a word character, so
	/// `printf '\xa4\xa2fox\n' | grep -w fox` in ja_JP.EUC-JP finds no word,
	/// and a character that holds none (an ideographic space, a comma) leaves
	/// the word. The characters are read from the start of the line, so a trail
	/// byte in ASCII's range (the `@` of Big5's `\xa4\x40`, Shift JIS's
	/// `\x83\x41`) ends no character early. Each of `-w`, `-ow`, `-iw` and `-zw`
	/// is read that way. Regressed: the edges were read byte by byte, each byte
	/// of a character taking the word class the locale gives a byte alone
	/// (none, but for the half-width kana), so `grep -w fox` selected
	/// `\xa4\xa2fox`, `-ow` printed its `fox`, and the same held beside every
	/// letter of ko_KR.EUC-KR, zh_CN.GB18030, zh_TW.BIG5 and ja_JP.SJIS. Each
	/// row is the answer of GNU grep 3.11 in the locale, which runs where the
	/// system loads it, and a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_reads_the_characters_beside_a_word_as_gnu_does() {
		type Characters = &'static [&'static [u8]];
		let locales: [(&str, Characters, Characters); 5] = [
			(
				"ja_JP.EUC-JP",
				&[b"\xa4\xa2", b"\xb0\xa1", b"\xa3\xc1", b"\x8e\xb1", b"\x8f\xb0\xa1"],
				&[b"\xa1\xa1", b"\xa1\xa2"],
			),
			(
				"zh_CN.GB18030",
				&[b"\xb0\xa1", b"\x81\x40", b"\xa8\xa6", b"\x81\x33\xea\x35", b"\x90\x30\x81\x30"],
				&[b"\xa1\xa1", b"\xa1\xa2"],
			),
			("ko_KR.EUC-KR", &[b"\xb0\xa1", b"\xa3\xc1"], &[b"\xa1\xa1", b"\xa1\xa2"]),
			("zh_TW.BIG5", &[b"\xa4\x40", b"\xb0\xda", b"\xa2\xcf"], &[b"\xa1\x40", b"\xa1\x42"]),
			("ja_JP.SJIS", &[b"\x82\xa0", b"\xb1", b"\x83\x41", b"\x88\xea"], &[b"\x81\x40", b"\x81\x41"]),
		];
		// Each form, with the words `fox` that no letter beside them spoils when
		// the character is a letter, and when it is not.
		let forms: [(&[u8], usize, usize); 7] = [
			(b"{c}fox", 0, 1),
			(b"fox{c}", 0, 1),
			(b"{c}fox{c}", 0, 1),
			(b"a {c}fox{c} b", 0, 1),
			(b"{c}fox fox", 1, 2),
			(b"fox{c} fox{c}", 0, 2),
			(b"{c}{c}{c}fox{c}{c}{c} fox", 1, 2),
		];
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut rows = 0;
		for (locale, letters, others) in locales {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for (characters, letter) in [(letters, true), (others, false)] {
				for character in characters {
					for (form, spoiled, free) in forms {
						let mut text = Vec::new();
						let mut rest = form;
						while let Some(at) = rest.windows(3).position(|window| window == b"{c}") {
							text.extend_from_slice(&rest[..at]);
							text.extend_from_slice(character);
							rest = &rest[at + 3..];
						}
						text.extend_from_slice(rest);
						let words = if letter { spoiled } else { free };
						for flags in ["-w", "-ow", "-iw", "-zw"] {
							let terminator = if flags == "-zw" { b'\0' } else { b'\n' };
							let stdin = [&text[..], &[terminator]].concat();
							let expected = match (words, flags) {
								(0, _) => (1, Vec::new()),
								(_, "-ow") => (0, b"fox\n".repeat(words)),
								_ => (0, stdin.clone()),
							};
							let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new("fox")];
							let (code, out, _) =
								crate::host::run_extra_bytes(&argv, &stdin, Path::new("/"), &vars).await;
							rows += 1;
							if (code, &out) != (expected.0, &expected.1) {
								differ.push(format!(
									"{locale} grep {flags} fox on {}: expected {:?}, got {:?}",
									stdin.escape_ascii(),
									(expected.0, expected.1.escape_ascii().to_string()),
									(code, out.escape_ascii().to_string()),
								));
							}
						}
					}
				}
			}
		}
		assert!(differ.is_empty(), "{} of {rows} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// In a multibyte locale that is not UTF-8 (ja_JP.EUC-JP, zh_CN.GB18030,
	/// ko_KR.EUC-KR, zh_TW.BIG5, ja_JP.SJIS), `.` and a negated bracket
	/// expression are one character of the line, as GNU grep 3.11 reads them:
	/// the line is read from its start a character at a time with `mbrtowc`, and
	/// a byte that begins no character (an encoding error), the byte of a
	/// character that holds a hole of the C library's table (EUC-KR's
	/// `\xad\xa1`, Shift JIS's leads `\x85` to `\x87`, GB18030's four-byte forms
	/// between its blocks and past U+10FFFF) and the second byte of a character
	/// in ASCII's range (Big5's `\xa4\x40`) are none. `printf '\xd2\xbbfox\n' |
	/// grep -x '.fox'` in zh_CN.GB18030 selects the line, where reading `.` as
	/// a byte exits 1, and the same holds under `-i`. Under `-w`, `-ow`, `-iw`
	/// and `-zw` a `.` beside `fox` is the whole character too: `printf
	/// '\xa4\xa2\xa4\xa2fox\n' | grep -w '.fox'` in ja_JP.EUC-JP finds no word,
	/// the character before the one `.` takes being a letter. Under `-iw`, GNU
	/// grep's regex finds no match beside two bytes that begin a character of
	/// four and make none (zh_CN.GB18030's `\x81\x30`, `\x84\x31\xa5\x30`):
	/// the answer held in 270 runs of each row, whatever bytes follow the line,
	/// and S gives it, so such a line is read by S's matcher; `-w` and `-ow`
	/// alone match as they do by character. Regressed: `.` and `[^a]` matched
	/// one byte, so a character of two to four bytes took two to four of them,
	/// and each byte of an error, a hole or a second byte took one; under `-w`
	/// the second byte of a letter, read as a character of its own, began a
	/// word. Each row is the answer of GNU grep 3.11 in the locale (its exit
	/// status and standard output), which runs where the system loads it, and
	/// a test host takes the process's `LOCPATH`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_reads_dot_and_a_negated_bracket_as_one_character() {
		/// A line with the flag and the pattern of `grep`, and GNU grep's exit
		/// status and output.
		type Row = (&'static [u8], &'static str, &'static str, i32, &'static [u8]);
		let locales: [(&str, &[Row]); 5] = [
			(
				"ja_JP.EUC-JP",
				&[
					(b"\xa3\xb0fox\xa3\xb0\x0a", "-o", ".", 0, b"\xa3\xb0\x0af\x0ao\x0ax\x0a\xa3\xb0\x0a"),
					(b"\xff\x0a", "-o", "[^a]", 1, b""),
					(b"fox\xff\xff\x0a", "", "x.", 1, b""),
					(b"\x8e\x8efox\x0a", "-o", "[^a]", 0, b"f\x0ao\x0ax\x0a"),
					(b"f\xa5\xf6x\x0a", "", "f.x", 0, b"f\xa5\xf6x\x0a"),
					(b"\x8f\xb0fox\x8f\xb0\x0a", "-o", "fox[^a]", 1, b""),
					(b"\xa0\xa1\xa0\xa1\x0a", "", "..", 1, b""),
					(b"f\xfex\x0a", "-c", "[^a][^a]", 1, b"\x30\x0a"),
					(b"\xa0\xa1\xa0\xa1\x0a", "-x", ".*", 1, b""),
					(b"fox\xa0\xa1\xa0\xa1\x0a", "-o", "[^a]", 0, b"f\x0ao\x0ax\x0a"),
					(b"f\x8f\xa7\xfex\x0a", "", "f.x", 0, b"f\x8f\xa7\xfex\x0a"),
					(b"\xff\xff\x0a", "-x", "..", 1, b""),
					(b"x\xf3\xfe\x0a", "-x", "[^a][^a]", 0, b"x\xf3\xfe\x0a"),
					(b"\x8f\xb0\x8f\xb0\x0a", "", "[^a][^a]", 1, b""),
					(b"\xa0\xa1x\x0a", "-i", ".x", 1, b""),
					(b"a\xffb\xffc\x0a", "-ix", ".*", 1, b""),
					(b"f\xa5\xa1x\x0a", "-i", "f[^a]x", 0, b"f\xa5\xa1x\x0a"),
					(b"fox\xb0\xa1\xb0\xa1\x0a", "-w", "fox.", 1, b""),
					(b"fox\x8e\xb1\x8e\xb1\x0a", "-w", "fox.", 1, b""),
					(b"fox\xa5\xa2\xa5\xa2\x0a", "-ow", "fox.", 1, b""),
					(b"fox\xb0\xa1\xb0\xa1\x0a", "-ow", "fox.", 1, b""),
					(b"\xa3\xe1\xa3\xe1fox\x0a", "-iw", ".fox", 1, b""),
					(b"\x8f\xb0\xa1\x8f\xb0\xa1fox\x0a", "-iw", ".fox", 1, b""),
					(b"\x8f\xab\xb1\x8f\xab\xb1fox\x00", "-zw", ".fox", 1, b""),
					(b"\x8f\xb0\xa1\x8f\xb0\xa1fox\x00", "-zw", ".fox", 1, b""),
					(b"fox\x20\xa1\xa1\x0a", "-ow", "fox.", 0, b"fox\x20\x0a"),
					(b"a\x20fox\x8f\xab\xb1\x20b\x0a", "-w", "fox.", 0, b"a\x20fox\x8f\xab\xb1\x20b\x0a"),
					(b"fox\xa1\xa2\xa1\xa2\x00", "-zw", "fox.", 0, b"fox\xa1\xa2\xa1\xa2\x00"),
				],
			),
			(
				"zh_CN.GB18030",
				&[
					(b"\xd2\xbbfox\x0a", "-x", ".fox", 0, b"\xd2\xbbfox\x0a"),
					(
						b"\x84\x31\xa4\x39\x84\x31\xa4\x39\x0a",
						"-x",
						"[^a][^a]",
						0,
						b"\x84\x31\xa4\x39\x84\x31\xa4\x39\x0a",
					),
					(b"\xfefox\xfe\x0a", "-c", "x.", 1, b"\x30\x0a"),
					(b"f\x81\x30\x81\x39x\x0a", "", "f[^a]x", 0, b"f\x81\x30\x81\x39x\x0a"),
					(b"\x81\x30\x81fox\x0a", "", "[^a]fox", 1, b""),
					(b"fox\x85\x30\x81\x30\x85\x30\x81\x30\x0a", "-c", "x.", 1, b"\x30\x0a"),
					(b"fox\x84\x31\xa5\x30\x0a", "-c", "fox[^a]", 1, b"\x30\x0a"),
					(b"\x81\x80\x0a", "", "..", 1, b""),
					(b"\x81\x0a", "", "[^a]", 1, b""),
					(b"\x90\x30\x81\x30\x0a", "-c", "..", 1, b"\x30\x0a"),
					(b"x\x81\x30\x81\x0a", "-c", "..", 1, b"\x30\x0a"),
					(b"fox\x81\x0a", "-o", "fox.", 1, b""),
					(b"fox\x80\x0a", "", "fox.", 1, b""),
					(b"fox\x80\x80\x0a", "-c", "x.", 1, b"\x30\x0a"),
					(b"\x81\x30\x0a", "", "..", 1, b""),
					(b"x\x85\x30\x81\x30\x0a", "-i", "..", 1, b""),
					(b"x\x85\x30\x81\x30\x0a", "-ix", ".*", 1, b""),
					(b"fox\x81\x30\x0a", "-i", "x.", 1, b""),
					(b"\xb0\xa1\xb0\xa1fox\x0a", "-w", ".fox", 1, b""),
					(b"fox\xa3\xb0\xa3\xb0\x0a", "-w", "fox.", 1, b""),
					(b"\xa8\xa6\xa8\xa6fox\x0a", "-ow", ".fox", 1, b""),
					(b"\xd2\xbb\xd2\xbbfox\x0a", "-ow", ".fox", 1, b""),
					(b"fox\xa5\xa2\xa5\xa2\x0a", "-iw", "fox.", 1, b""),
					(b"\xa3\xc1\xa3\xc1fox\x0a", "-iw", ".fox", 1, b""),
					(b"\xa3\xc1\xa3\xc1fox\x00", "-zw", ".fox", 1, b""),
					(b"\xa3\xe1\xa3\xe1fox\x00", "-zw", ".fox", 1, b""),
					(b"a\x20fox\xa3\xa1\x20b\x0a", "-w", "fox.", 0, b"a\x20fox\xa3\xa1\x20b\x0a"),
					(b"\x82\x37\xcf\x35fox\x0a", "-w", ".fox", 0, b"\x82\x37\xcf\x35fox\x0a"),
					(b"a\x20\x82\x37\xcf\x35fox\x20b\x0a", "-ow", ".fox", 0, b"\x82\x37\xcf\x35fox\x0a"),
					(b"\x81\x30x\x0a", "-iw", ".x", 1, b""),
					(b"f\x81\x30x\x0a", "-iw", ".x", 1, b""),
					(b"\x84\x31\xa5\x30x\x0a", "-iw", ".x", 1, b""),
					(b"f\x85\x30\x81\x30x\x0a", "-iw", ".x", 1, b""),
					(b"\x81\x30x\x0a", "-w", ".x", 0, b"\x81\x30x\x0a"),
					(b"\x81\x30x\x0a", "-ow", ".x", 0, b"\x30x\x0a"),
				],
			),
			(
				"ko_KR.EUC-KR",
				&[
					(b"x\xa1\x0a", "", "x.", 1, b""),
					(b"\xad\xa1fox\xad\xa1\x0a", "-o", "[^a][^a]", 0, b"fo\x0a"),
					(b"\xa0\x0a", "", "[^a]", 1, b""),
					(b"\xfffox\x0a", "-o", "[^a]fox", 1, b""),
					(b"\xfffox\xff\x0a", "-c", "x.", 1, b"\x30\x0a"),
					(b"f\xffx\x0a", "-x", ".*", 1, b""),
					(b"\xad\xa1\x0a", "-c", "..", 1, b"\x30\x0a"),
					(b"f\xa8\xa1x\x0a", "-c", "f.x", 0, b"\x31\x0a"),
					(b"x\xa0\x0a", "-c", "..", 1, b"\x30\x0a"),
					(b"f\xab\xf6x\x0a", "", "f[^a]x", 0, b"f\xab\xf6x\x0a"),
					(b"\xa1fox\x0a", "-o", ".fox", 1, b""),
					(b"f\xad\xa1x\x0a", "-x", ".*", 1, b""),
					(b"\xa1\xfefox\xa1\xfe\x0a", "-o", "[^a][^a]", 0, b"\xa1\xfef\x0aox\x0a"),
					(b"\xa1fox\xa1\x0a", "-c", "fox.", 1, b"\x30\x0a"),
					(b"\xad\xa1\x0a", "-io", "[^a]", 1, b""),
					(b"\xa1fox\xa1\x0a", "-i", "fox.", 1, b""),
					(b"fox\xad\xa1\xad\xa1\x0a", "-i", "x.", 1, b""),
					(b"fox\xec\xe9\xec\xe9\x0a", "-w", "fox.", 1, b""),
					(b"fox\xa3\xb0\xa3\xb0\x0a", "-w", "fox.", 1, b""),
					(b"fox\xa3\xe1\xa3\xe1\x0a", "-ow", "fox.", 1, b""),
					(b"\xaa\xa2\xaa\xa2fox\x0a", "-ow", ".fox", 1, b""),
					(b"fox\xa3\xe1\xa3\xe1\x0a", "-iw", "fox.", 1, b""),
					(b"fox\xaa\xa2\xaa\xa2\x0a", "-iw", "fox.", 1, b""),
					(b"fox\xa3\xe1\xa3\xe1\x00", "-zw", "fox.", 1, b""),
					(b"fox\xa3\xc1\xa3\xc1\x00", "-zw", "fox.", 1, b""),
					(b"\xa3\xa8fox\xa3\xa8\x0a", "-w", ".fox", 0, b"\xa3\xa8fox\xa3\xa8\x0a"),
					(b"a\x20fox\xa3\xa1\x20b\x00", "-zw", "fox.", 0, b"a\x20fox\xa3\xa1\x20b\x00"),
					(b"\xa1\xa3fox\x00", "-zw", ".fox", 0, b"\xa1\xa3fox\x00"),
				],
			),
			(
				"zh_TW.BIG5",
				&[
					(b"fox\x81\x0a", "-x", ".*", 1, b""),
					(b"fox\x81\x81\x0a", "-o", ".*", 0, b"fox\x0a"),
					(b"\xa1x\x0a", "-x", "[^a]", 0, b"\xa1x\x0a"),
					(b"\x81\x0a", "", ".", 1, b""),
					(b"x\xa1\x0a", "-o", "[^a]", 0, b"x\x0a"),
					(b"f\xf9x\x0a", "", "f.x", 1, b""),
					(b"\xa1fox\x0a", "", "[^a]fox", 1, b""),
					(b"fox\xf9\xf9\x0a", "-o", "[^a][^a]", 0, b"fo\x0ax\xf9\xf9\x0a"),
					(b"fox\xa3\xc0\x0a", "", "x.", 1, b""),
					(b"\xf9x\x0a", "-c", ".x", 1, b"\x30\x0a"),
					(b"x\xa3\xe1\x0a", "-o", "[^a]", 0, b"x\x0a\xa3\xe1\x0a"),
					(b"\xf9\x40\x0a", "", "[^a][^a]", 1, b""),
					(b"fox\x81\x81\x0a", "-c", "fox.", 1, b"\x30\x0a"),
					(b"\xf9\x7e\xf9\x7e\x0a", "-x", "[^a][^a]", 0, b"\xf9\x7e\xf9\x7e\x0a"),
					(b"\xa1\xfe\x0a", "-i", "[^a][^a]", 1, b""),
					(b"fox\xa1\xa1\x0a", "-ix", "fox.", 0, b"fox\xa1\xa1\x0a"),
					(b"\x81fox\x0a", "-i", "[^a]fox", 1, b""),
					(b"fox\xa2\xe9\xa2\xe9\x0a", "-w", "fox.", 1, b""),
					(b"fox\xb0\xda\xb0\xda\x0a", "-w", "fox.", 1, b""),
					(b"fox\xb0\xda\xb0\xda\x0a", "-ow", "fox.", 1, b""),
					(b"\xa2\xaf\xa2\xaffox\x0a", "-ow", ".fox", 1, b""),
					(b"\xa2\xaf\xa2\xaffox\x0a", "-iw", ".fox", 1, b""),
					(b"fox\xa4\x40\xa4\x40\x0a", "-iw", "fox.", 1, b""),
					(b"fox\xa4\x40\xa4\x40\x00", "-zw", "fox.", 1, b""),
					(b"fox\xa2\xcf\xa2\xcf\x00", "-zw", "fox.", 1, b""),
					(b"\xa1Ifox\xa1I\x0a", "-ow", ".fox", 0, b"\xa1Ifox\x0a"),
					(b"a\x20\xa1\xcffox\xa1\xcf\x20b\x0a", "-w", ".fox", 0, b"a\x20\xa1\xcffox\xa1\xcf\x20b\x0a"),
					(b"\xc6\xa6\x20fox\x20\xc6\xa6\x00", "-zw", ".fox", 0, b"\xc6\xa6\x20fox\x20\xc6\xa6\x00"),
				],
			),
			(
				"ja_JP.SJIS",
				&[
					(b"\x85\x40\x85\x40\x0a", "-c", "..", 1, b"\x30\x0a"),
					(b"x\xe9\x7c\x0a", "-o", "x.", 0, b"x\xe9\x7c\x0a"),
					(b"x\x81\x0a", "-o", ".", 0, b"x\x0a"),
					(b"fox\xea\x0a", "-c", "fox.", 1, b"\x30\x0a"),
					(b"\xe9\x80\xe9\x80\x0a", "-x", "[^a][^a]", 0, b"\xe9\x80\xe9\x80\x0a"),
					(b"fox\x85\x40\x85\x40\x0a", "-x", ".*", 1, b""),
					(b"\xea\xeafox\x0a", "-o", ".*", 0, b"\xeafox\x0a"),
					(b"\x80x\x0a", "-x", ".*", 1, b""),
					(b"\x85\x40x\x0a", "-o", ".", 0, b"\x40\x0ax\x0a"),
					(b"\x98\x5c\x0a", "", "..", 1, b""),
					(b"\x81x\x0a", "-c", "..", 1, b"\x30\x0a"),
					(b"\x85\x40fox\x85\x40\x0a", "", "x.", 1, b""),
					(b"fox\x81\x81\x0a", "-x", "fox.", 0, b"fox\x81\x81\x0a"),
					(b"\xeafox\x0a", "", "[^a]fox", 1, b""),
					(b"x\xea\x0a", "-i", "x.", 1, b""),
					(b"\x80fox\x0a", "-i", ".fox", 1, b""),
					(b"\x80fox\x80\x0a", "-io", ".fox", 1, b""),
					(b"fox\x82\x81\x82\x81\x0a", "-w", "fox.", 1, b""),
					(b"\x83A\x83Afox\x0a", "-w", ".fox", 1, b""),
					(b"fox\x82\xa0\x82\xa0\x0a", "-ow", "fox.", 1, b""),
					(b"\x88\xea\x88\xeafox\x0a", "-ow", ".fox", 1, b""),
					(b"fox\x82\x60\x82\x60\x0a", "-iw", "fox.", 1, b""),
					(b"fox\x88\xea\x88\xea\x0a", "-iw", "fox.", 1, b""),
					(b"fox\x88\xea\x88\xea\x00", "-zw", "fox.", 1, b""),
					(b"fox\x82\x60\x82\x60\x00", "-zw", "fox.", 1, b""),
					(b"fox\x81I\x81I\x00", "-zw", "fox.", 0, b"fox\x81I\x81I\x00"),
					(b"a\x20\x81Bfox\x81B\x20b\x0a", "-w", "fox.", 0, b"a\x20\x81Bfox\x81B\x20b\x0a"),
					(b"a\x20\x88\x9ffox\x20b\x0a", "-w", ".fox", 0, b"a\x20\x88\x9ffox\x20b\x0a"),
				],
			),
		];
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut rows = 0;
		for (locale, locale_rows) in locales {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for &(stdin, flags, pattern, code, stdout) in locale_rows {
				let mut argv = vec![OsStr::new("grep")];
				if !flags.is_empty() {
					argv.push(OsStr::new(flags));
				}
				argv.push(OsStr::new(pattern));
				let (got_code, got_out, _) =
					crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
				rows += 1;
				if (got_code, &got_out[..]) != (code, stdout) {
					differ.push(format!(
						"{locale} grep {flags} {pattern:?} on {}: expected {:?}, got {:?}",
						stdin.escape_ascii(),
						(code, stdout.escape_ascii().to_string()),
						(got_code, got_out.escape_ascii().to_string()),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} of {rows} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// A line is chosen from the view of a start of it that the search grows as
	/// it needs ([`RustMatcher::shortest_lazily`]), and a match that ends where
	/// the start it has read ends is not decided there: a `$`, a word edge
	/// under `-w` and the whole line under `-x` read the bytes after it, as GNU
	/// grep reads the line whole. Each row is a line of `head`, `w` letters of
	/// the locale, `n` of its spaces and `tail`, with the flag and the pattern
	/// of `grep`, and the answer of GNU grep 3.11 in each of the five locales
	/// (its exit status and standard output): `fox` and a character end the
	/// first start, the line's ASCII, and `a` and eight characters, 17 bytes in
	/// each of the five locales, end the next.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_decides_a_match_that_ends_where_the_start_of_its_view_ends() {
		type Row = (&'static str, usize, usize, &'static str, &'static str, &'static str, i32, &'static str);
		const ROWS: [Row; 11] = [
			("fox", 1, 0, "", "-c", "f.x", 0, "1\n"),
			("fox", 1, 0, "", "-cw", "f.x", 1, "0\n"),
			("fox", 0, 1, "", "-cw", "f.x", 0, "1\n"),
			("fox", 1, 0, "", "-cx", "f.x.", 0, "1\n"),
			("fox", 1, 0, "", "-c", "f.x$", 1, "0\n"),
			("fox", 1, 0, "", "-c", r"f.x\>", 1, "0\n"),
			("a", 8, 0, "b", "-cE", "a.{8}$", 1, "0\n"),
			("a", 8, 0, "b", "-cE", "a.{8}b", 0, "1\n"),
			("a", 9, 0, "", "-cwE", "a.{8}", 1, "0\n"),
			("a", 8, 1, "", "-cwE", "a.{8}", 0, "1\n"),
			("a", 9, 0, "", "-cxE", "a.{9}", 0, "1\n"),
		];
		// A letter and a space of each locale.
		let locales: [(&str, &[u8], &[u8]); 5] = [
			("ja_JP.EUC-JP", b"\xa4\xa2", b"\xa1\xa1"),
			("zh_CN.GB18030", b"\xb0\xa1", b"\xa1\xa1"),
			("ko_KR.EUC-KR", b"\xb0\xa1", b"\xa1\xa1"),
			("zh_TW.BIG5", b"\xa4\x40", b"\xa1\x40"),
			("ja_JP.SJIS", b"\x82\xa0", b"\x81\x40"),
		];
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut rows = 0;
		for (locale, letter, space) in locales {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for (head, w, n, tail, flags, pattern, code, stdout) in ROWS {
				let mut line = head.as_bytes().to_vec();
				line.extend(letter.repeat(w));
				line.extend(space.repeat(n));
				line.extend_from_slice(tail.as_bytes());
				line.push(b'\n');
				let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new(pattern)];
				let (got_code, got_out, _) =
					crate::host::run_extra_bytes(&argv, &line, Path::new("/"), &vars).await;
				rows += 1;
				if (got_code, &got_out[..]) != (code, stdout.as_bytes()) {
					differ.push(format!(
						"{locale} grep {flags} {pattern:?} on {}: expected {:?}, got {:?}",
						line.escape_ascii(),
						(code, stdout),
						(got_code, got_out.escape_ascii().to_string()),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} of {rows} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// Several lines at once, among them lines of ASCII, which the byte search
	/// chooses ([`RustMatcher::find_confirmed_line`]), and lines with a byte of
	/// 0x80 or more, which the view reads by character: a line that holds a
	/// match of the view and none of the bytes (`f.x` on `f` and a letter and
	/// `x`) before, between and after lines of ASCII, in order, and under `-v`,
	/// `-n`, `-x`, `-w`, an interval and an empty line. In each row `#` is a
	/// letter of the locale and `%` a space of it, in the input and in the
	/// output; the answer is that of GNU grep 3.11 in each of the five locales.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_chooses_each_of_several_lines_by_the_reading_it_needs() {
		type Row = (&'static str, &'static str, &'static str, i32, &'static str);
		const ROWS: [Row; 19] = [
			("f#x\nfox\nabc\nfx#\nf##x\nfax\n##\n", "-c", "f.x", 0, "3\n"),
			("f#x\nfox\nabc\nfx#\nf##x\nfax\n##\n", "-n", "f.x", 0, "1:f#x\n2:fox\n6:fax\n"),
			("f#x\nfox\nabc\nfx#\nf##x\nfax\n##\n", "-vn", "f.x", 0, "3:abc\n4:fx#\n5:f##x\n7:##\n"),
			("f#x\nfox\nabc\nfx#\nf##x\nfax\n##\n", "-nx", "f.x", 0, "1:f#x\n2:fox\n6:fax\n"),
			("f#x\nfox\nabc\nfx#\nf##x\nfax\n##\n", "-cE", "f.{2}x", 0, "1\n"),
			("f#x\nfox\nabc\nfx#\nf##x\nfax\n##\n", "-nw", "f.x", 0, "1:f#x\n2:fox\n6:fax\n"),
			("abc\n##\nx#\nf#x\n", "-n", "f.x", 0, "4:f#x\n"),
			("abc\n##\nx#\nf#x\n", "-c", "f.x", 0, "1\n"),
			("abc\n##\nx#\nf#x\n", "-vc", "f.x", 0, "3\n"),
			("fox\nf#x\nbox\n", "-n", "f.x", 0, "1:fox\n2:f#x\n"),
			("fox\nf#x\nbox\n", "-vn", "f.x", 0, "3:box\n"),
			("#\na\n\n%\n", "-c", ".", 0, "3\n"),
			("#\na\n\n%\n", "-n", "^.$", 0, "1:#\n2:a\n4:%\n"),
			("#\na\n\n%\n", "-vn", ".", 0, "3:\n"),
			("#\na\n\n%\n", "-n", "[^a]", 0, "1:#\n4:%\n"),
			("fox#\nf#x%\nabc\nf#xb\n", "-n", "f.x$", 1, ""),
			("fox#\nf#x%\nabc\nf#xb\n", "-nw", "f.x", 0, "2:f#x%\n"),
			("fox#\nf#x%\nabc\nf#xb\n", "-nx", "f.x.", 0, "1:fox#\n2:f#x%\n4:f#xb\n"),
			("fox#\nf#x%\nabc\nf#xb\n", "-n", "x.", 0, "1:fox#\n2:f#x%\n4:f#xb\n"),
		];
		let locales: [(&str, &[u8], &[u8]); 5] = [
			("ja_JP.EUC-JP", b"\xa4\xa2", b"\xa1\xa1"),
			("zh_CN.GB18030", b"\xb0\xa1", b"\xa1\xa1"),
			("ko_KR.EUC-KR", b"\xb0\xa1", b"\xa1\xa1"),
			("zh_TW.BIG5", b"\xa4\x40", b"\xa1\x40"),
			("ja_JP.SJIS", b"\x82\xa0", b"\x81\x40"),
		];
		// `#` and `%` as the bytes of a letter and a space.
		let expand = |text: &str, letter: &[u8], space: &[u8]| {
			let mut bytes = Vec::new();
			for byte in text.bytes() {
				match byte {
					b'#' => bytes.extend_from_slice(letter),
					b'%' => bytes.extend_from_slice(space),
					byte => bytes.push(byte),
				}
			}
			bytes
		};
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut rows = 0;
		for (locale, letter, space) in locales {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for (input, flags, pattern, code, output) in ROWS {
				let input = expand(input, letter, space);
				let output = expand(output, letter, space);
				let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new(pattern)];
				let (got_code, got_out, _) =
					crate::host::run_extra_bytes(&argv, &input, Path::new("/"), &vars).await;
				rows += 1;
				if (got_code, &got_out[..]) != (code, &output[..]) {
					differ.push(format!(
						"{locale} grep {flags} {pattern:?} on {}: expected {:?}, got {:?}",
						input.escape_ascii(),
						(code, output.escape_ascii().to_string()),
						(got_code, got_out.escape_ascii().to_string()),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} of {rows} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// A `.` or a negated bracket expression beside a word edge (`\<`, `\>`,
	/// `\b`, `\B`) is one character of the line, as it is anywhere else in the
	/// pattern, and the edge is read from the characters beside it, as GNU grep
	/// reads it: `printf 'fox\xa4\xa2\n' | grep -E 'x.\>'` in ja_JP.EUC-JP
	/// selects the line (the letter is the character `.` takes, and a word ends
	/// after it), where reading `.` as a byte exits 1; `a.{8}\>` finds no match
	/// in `a` and four letters (`.{8}` is eight characters, not eight bytes).
	/// Regressed: a pattern with a word edge was left to the byte reading, so
	/// that `.` took one byte of a character of two to four, and the 780 rows
	/// of the family that were measured (10 patterns, 4 flags, 19 line forms,
	/// 5 locales) differed from GNU grep's, 45 of them where S answers as GNU
	/// grep does. In each row `#` is a letter of the locale and `%` a space of
	/// it, in the input and in the output; the answer is that of GNU grep 3.11
	/// in each of the five locales.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_reads_a_character_beside_a_word_edge_as_gnu_does() {
		type Row = (&'static str, &'static str, &'static str, i32, &'static str);
		const ROWS: [Row; 26] = [
			("fox#\n", "-E", "x.\\>", 0, "fox#\n"),
			("f#x\n", "-Eo", "f.x\\>", 0, "f#x\n"),
			("fox#\nf#x%\nabc\nf#xb\n", "-Ec", "f.x\\>", 0, "1\n"),
			("fox#\nf#x%\nabc\nf#xb\n", "-En", "f.x\\>", 0, "2:f#x%\n"),
			("fox#\nf#x%\nabc\nf#xb\n", "-Eo", ".\\>", 0, "#\nx\nc\nb\n"),
			("a###\n", "-E", "a.{3}\\>", 0, "a###\n"),
			("a###\n", "-Ec", "a.{3}\\>", 0, "1\n"),
			("a###\n", "-En", "a.{3}\\>", 0, "1:a###\n"),
			("a####\n", "-E", "a.{8}\\>", 1, ""),
			("a####\n", "-Ec", "a.{8}\\>", 1, "0\n"),
			("a####\n", "-En", "a.{8}\\>", 1, ""),
			("a####\n", "-Eo", "a.{8}\\>", 1, ""),
			("##\n", "-Ec", "[^a]\\>", 0, "1\n"),
			("##\n", "-Eo", "[^a]\\>", 0, "#\n"),
			("#\n", "-E", "[^a]\\>", 0, "#\n"),
			("#\n", "-En", "[^a]\\>", 0, "1:#\n"),
			("f#x#\n", "-Eo", ".{2}\\>", 0, "x#\n"),
			("#\n", "-E", ".{2}\\>", 1, ""),
			("#\n", "-Ec", ".{2}\\>", 1, "0\n"),
			("#\n", "-En", ".{2}\\>", 1, ""),
			("fox#\n", "-E", "fox.\\>", 0, "fox#\n"),
			("fox#\n", "-En", "fox.\\>", 0, "1:fox#\n"),
			("fox#\n", "-Eo", "fox.\\>", 0, "fox#\n"),
			("f#x#\n", "-Ec", "x.\\b", 0, "1\n"),
			("x#%\n", "-E", "x.\\b", 0, "x#%\n"),
			("fox%\n", "-Eo", ".\\>.", 0, "x%\n"),
		];
		let locales: [(&str, &[u8], &[u8]); 5] = [
			("ja_JP.EUC-JP", b"\xa4\xa2", b"\xa1\xa1"),
			("zh_CN.GB18030", b"\xb0\xa1", b"\xa1\xa1"),
			("ko_KR.EUC-KR", b"\xb0\xa1", b"\xa1\xa1"),
			("zh_TW.BIG5", b"\xa4\x40", b"\xa1\x40"),
			("ja_JP.SJIS", b"\x82\xa0", b"\x81\x40"),
		];
		// `#` and `%` as the bytes of a letter and a space.
		let expand = |text: &str, letter: &[u8], space: &[u8]| {
			let mut bytes = Vec::new();
			for byte in text.bytes() {
				match byte {
					b'#' => bytes.extend_from_slice(letter),
					b'%' => bytes.extend_from_slice(space),
					byte => bytes.push(byte),
				}
			}
			bytes
		};
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut rows = 0;
		for (locale, letter, space) in locales {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for (input, flags, pattern, code, output) in ROWS {
				let input = expand(input, letter, space);
				let output = expand(output, letter, space);
				let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new(pattern)];
				let (got_code, got_out, _) =
					crate::host::run_extra_bytes(&argv, &input, Path::new("/"), &vars).await;
				rows += 1;
				if (got_code, &got_out[..]) != (code, &output[..]) {
					differ.push(format!(
						"{locale} grep {flags} {pattern:?} on {}: expected {:?}, got {:?}",
						input.escape_ascii(),
						(code, output.escape_ascii().to_string()),
						(got_code, got_out.escape_ascii().to_string()),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} of {rows} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// A run of lines with a byte of 0x80 or more, and a line of 64 KiB or more
	/// that starts with one, are chosen as GNU grep chooses them: the lines the
	/// filter picks are read through the view a start at a time
	/// ([`RustMatcher::shortest_lazily`]), and the byte search chooses the
	/// lines of ASCII among them. A run with a line of ASCII among its lines, a
	/// match after the run, and a line with no match at all are rows. In each
	/// row `#` is a letter of the locale and `%` a space of it, in the input
	/// and in the output; the answer is that of GNU grep 3.11 in each of the
	/// five locales. On a locale that is not installed the test skips it.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_chooses_runs_of_lines_and_a_long_line_as_gnu_does() {
		type Row = (String, &'static str, &'static str, i32, &'static str);
		let rows: Vec<Row> = vec![
			("##\n".repeat(30) + "f#x\n" + &"##\n".repeat(30), "-n", "f.x", 0, "31:f#x\n"),
			("##\n".repeat(30) + "f#x\n" + &"##\n".repeat(30), "-c", "f.x", 0, "1\n"),
			("f#x\n".repeat(40), "-c", "f.x", 0, "40\n"),
			("f#x\n".repeat(40), "-vc", "f.x", 1, "0\n"),
			("f#x\n".repeat(40), "-cx", "f.x", 0, "40\n"),
			("##\n".repeat(20) + "fox\n" + &"##\n".repeat(20), "-n", "f.x", 0, "21:fox\n"),
			("a#\n".repeat(12) + "abc\n" + &"a#\n".repeat(12) + "a%\n", "-c", "a.$", 0, "25\n"),
			("a#\n".repeat(12) + "abc\n" + &"a#\n".repeat(12) + "a%\n", "-cw", "a.", 0, "25\n"),
			("##\n".repeat(12) + "x\n" + &"##\n".repeat(12), "-c", ".", 0, "25\n"),
			("a#".repeat(23400) + "\n", "-c", "a.a", 0, "1\n"),
			("a#".repeat(23400) + "\n", "-c", "x.x", 1, "0\n"),
			("a#".repeat(23400) + "\n", "-cx", "a.*", 0, "1\n"),
			("a#".repeat(23400) + "\n", "-c", "a.$", 0, "1\n"),
			("a#".repeat(23400) + "fox\n", "-c", "f.x", 0, "1\n"),
			("a#".repeat(23400) + "\n" + "f#x\n", "-n", "f.x", 0, "2:f#x\n"),
		];
		let locales: [(&str, &[u8], &[u8]); 5] = [
			("ja_JP.EUC-JP", b"\xa4\xa2", b"\xa1\xa1"),
			("zh_CN.GB18030", b"\xb0\xa1", b"\xa1\xa1"),
			("ko_KR.EUC-KR", b"\xb0\xa1", b"\xa1\xa1"),
			("zh_TW.BIG5", b"\xa4\x40", b"\xa1\x40"),
			("ja_JP.SJIS", b"\x82\xa0", b"\x81\x40"),
		];
		// `#` and `%` as the bytes of a letter and a space.
		let expand = |text: &str, letter: &[u8], space: &[u8]| {
			let mut bytes = Vec::new();
			for byte in text.bytes() {
				match byte {
					b'#' => bytes.extend_from_slice(letter),
					b'%' => bytes.extend_from_slice(space),
					byte => bytes.push(byte),
				}
			}
			bytes
		};
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut checked = 0;
		for (locale, letter, space) in locales {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for (input, flags, pattern, code, output) in &rows {
				let input = expand(input, letter, space);
				let output = expand(output, letter, space);
				let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new(pattern)];
				let (got_code, got_out, _) =
					crate::host::run_extra_bytes(&argv, &input, Path::new("/"), &vars).await;
				checked += 1;
				if (got_code, &got_out[..]) != (*code, &output[..]) {
					differ.push(format!(
						"{locale} grep {flags} {pattern:?} on {} bytes: expected {:?}, got {:?}",
						input.len(),
						(code, output.escape_ascii().to_string()),
						(got_code, got_out.escape_ascii().to_string()),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} of {checked} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// A `.` beside a literal outside ASCII is one character of the line, as it
	/// is beside a literal of ASCII, and the literal is the whole character of
	/// the locale it spells: in zh_CN.GB18030 `printf '\xa8\xa1\xa8\xa1\n' |
	/// grep -obEw '.\xa8\xa1'` prints `0:\xa8\xa1\xa8\xa1`, where reading `.` as a
	/// byte finds the match one byte in (`1:\xa1\xa8\xa1`), and in zh_TW.BIG5
	/// `printf '\xc7\xb3\xc7\xb3\n' | grep -obiEw '.\xc7\xb3'` prints
	/// `0:\xc7\xb3\xc7\xb3`. The view names such a character by a mark of its
	/// own ([`crate::locale::CharacterView::name_characters`]), so `.` takes it as
	/// one and a literal matches it and no other. Regressed: a pattern with a
	/// character outside ASCII kept the byte reading, so `.` took one byte of a
	/// character of two to four and a match began or ended inside one. Each row
	/// is the answer of GNU grep 3.11 in the locale (its exit status and
	/// standard output): the rows of the 3,760 of `.` beside literals outside
	/// ASCII (from 5 locales, `-wE`, `-iwE`, `-obEw`, `-obiEw`) in which the
	/// answer of the build before differed, with two guard rows of GB18030's
	/// `-wE` and `-iwE`. Under `-i` a letter that has another case keeps the
	/// byte reading, as does GB18030's `-iwE` of letters whose upper case takes
	/// four bytes ([`crate::legacy`]).
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_reads_a_dot_beside_a_literal_character_as_gnu_does() {
		use std::os::unix::ffi::OsStrExt as _;

		/// A line, the flags and the pattern of `grep`, and GNU grep's exit
		/// status and output.
		type Row = (&'static [u8], &'static str, &'static [u8], i32, &'static [u8]);
		let locales: [(&str, &[Row]); 5] = [
			(
				"ja_JP.EUC-JP",
				&[
					(b"\xa6\xc1\xa6\xc1\x0a", "-obEw", b".\xa6\xc1", 0, b"0:\xa6\xc1\xa6\xc1\x0a"),
					(b"\xa4\xa2\xa4\xa2\x0a", "-obEw", b".\xa4\xa2", 0, b"0:\xa4\xa2\xa4\xa2\x0a"),
					(b"\x8f\xa9\xc3\x8f\xa9\xc3\x0a", "-obEw", b".\x8f\xa9\xc3", 0, b"0:\x8f\xa9\xc3\x8f\xa9\xc3\x0a"),
					(b"\x8f\xaa\xc4\x8f\xaa\xc4\x0a", "-obEw", b".\x8f\xaa\xc4", 0, b"0:\x8f\xaa\xc4\x8f\xaa\xc4\x0a"),
					(b"\xa6\xc1\xa6\xc1\x0a", "-obEw", b"\xa6\xc1.", 0, b"0:\xa6\xc1\xa6\xc1\x0a"),
					(b"\xa4\xa2\xa4\xa2\x0a", "-obEw", b"\xa4\xa2.", 0, b"0:\xa4\xa2\xa4\xa2\x0a"),
					(b"\x8f\xa9\xc3\x8f\xa9\xc3\x0a", "-obEw", b"\x8f\xa9\xc3.", 0, b"0:\x8f\xa9\xc3\x8f\xa9\xc3\x0a"),
					(b"\x8f\xaa\xc4\x8f\xaa\xc4\x0a", "-obEw", b"\x8f\xaa\xc4.", 0, b"0:\x8f\xaa\xc4\x8f\xaa\xc4\x0a"),
					(b"\xa4\xa2\xa4\xa2\x0a", "-obiEw", b".\xa4\xa2", 0, b"0:\xa4\xa2\xa4\xa2\x0a"),
					(b"\xa4\xa2\xa4\xa2\x0a", "-obiEw", b"\xa4\xa2.", 0, b"0:\xa4\xa2\xa4\xa2\x0a"),
				],
			),
			(
				"zh_CN.GB18030",
				&[
					(b"\xa8\xa1\xa8\xa1\x0a", "-wE", b".\xa8\xa1", 0, b"\xa8\xa1\xa8\xa1\x0a"),
					(b"\xa8\xa1\xa8\xa1\x0a", "-iwE", b".\xa8\xa1", 1, b""),
					(b"\xa8\xa1\xa8\xa1\x0a", "-obEw", b".\xa8\xa1", 0, b"0:\xa8\xa1\xa8\xa1\x0a"),
					(b"\xa8\xa2\xa8\xa2\x0a", "-obEw", b".\xa8\xa2", 0, b"0:\xa8\xa2\xa8\xa2\x0a"),
					(b"\xa8\xa1\xa8\xa1\x0a", "-obEw", b"\xa8\xa1.", 0, b"0:\xa8\xa1\xa8\xa1\x0a"),
					(b"\xa8\xa2\xa8\xa2\x0a", "-obEw", b"\xa8\xa2.", 0, b"0:\xa8\xa2\xa8\xa2\x0a"),
				],
			),
			(
				"ko_KR.EUC-KR",
				&[
					(b"\xa5\xc1\xa5\xc1\x0a", "-obEw", b".\xa5\xc1", 0, b"0:\xa5\xc1\xa5\xc1\x0a"),
					(b"\xa8\xa1\xa8\xa1\x0a", "-obEw", b".\xa8\xa1", 0, b"0:\xa8\xa1\xa8\xa1\x0a"),
					(b"\xa5\xc1\xa5\xc1\x0a", "-obEw", b"\xa5\xc1.", 0, b"0:\xa5\xc1\xa5\xc1\x0a"),
					(b"\xa8\xa1\xa8\xa1\x0a", "-obEw", b"\xa8\xa1.", 0, b"0:\xa8\xa1\xa8\xa1\x0a"),
					(b"\xb0\xa1\xb0\xa1\x0a", "-obiEw", b".\xb0\xa1", 0, b"0:\xb0\xa1\xb0\xa1\x0a"),
					(b"\xb0\xa1\xb0\xa1\x0a", "-obiEw", b"\xb0\xa1.", 0, b"0:\xb0\xa1\xb0\xa1\x0a"),
				],
			),
			(
				"zh_TW.BIG5",
				&[
					(b"\xc7\xb3\xc7\xb3\x0a", "-obEw", b".\xc7\xb3", 0, b"0:\xc7\xb3\xc7\xb3\x0a"),
					(b"\xc7\xc8\xc7\xc8\x0a", "-obEw", b".\xc7\xc8", 0, b"0:\xc7\xc8\xc7\xc8\x0a"),
					(b"\xa3D\xa3D\x0a", "-obEw", b".\xa3D", 0, b"0:\xa3D\xa3D\x0a"),
					(b"\xc7\xb3\xc7\xb3\x0a", "-obEw", b"\xc7\xb3.", 0, b"0:\xc7\xb3\xc7\xb3\x0a"),
					(b"\xc7\xc8\xc7\xc8\x0a", "-obEw", b"\xc7\xc8.", 0, b"0:\xc7\xc8\xc7\xc8\x0a"),
					(b"\xa3D\xa3D\x0a", "-obEw", b"\xa3D.", 0, b"0:\xa3D\xa3D\x0a"),
					(b"\xc7\xb3\xc7\xb3\x0a", "-obiEw", b".\xc7\xb3", 0, b"0:\xc7\xb3\xc7\xb3\x0a"),
					(b"\xc7\xc8\xc7\xc8\x0a", "-obiEw", b".\xc7\xc8", 0, b"0:\xc7\xc8\xc7\xc8\x0a"),
					(b"\xc7\xb3\xc7\xb3\x0a", "-obiEw", b"\xc7\xb3.", 0, b"0:\xc7\xb3\xc7\xb3\x0a"),
					(b"\xc7\xc8\xc7\xc8\x0a", "-obiEw", b"\xc7\xc8.", 0, b"0:\xc7\xc8\xc7\xc8\x0a"),
					(b"\xa3D\xa3D\x0a", "-wE", b"\xa3D.", 0, b"\xa3D\xa3D\x0a"),
				],
			),
			(
				"ja_JP.SJIS",
				&[
					(b"\x83\x9f\x83\x9f\x0a", "-obEw", b".\x83\x9f", 0, b"0:\x83\x9f\x83\x9f\x0a"),
					(b"\x82\xa0\x82\xa0\x0a", "-obEw", b".\x82\xa0", 0, b"0:\x82\xa0\x82\xa0\x0a"),
					(b"\x83@\x83@\x0a", "-obEw", b".\x83@", 0, b"0:\x83@\x83@\x0a"),
					(b"\x83\x9f\x83\x9f\x0a", "-obEw", b"\x83\x9f.", 0, b"0:\x83\x9f\x83\x9f\x0a"),
					(b"\x82\xa0\x82\xa0\x0a", "-obEw", b"\x82\xa0.", 0, b"0:\x82\xa0\x82\xa0\x0a"),
					(b"\x83@\x83@\x0a", "-obEw", b"\x83@.", 0, b"0:\x83@\x83@\x0a"),
					(b"\x82\xa0\x82\xa0\x0a", "-obiEw", b".\x82\xa0", 0, b"0:\x82\xa0\x82\xa0\x0a"),
					(b"\x83@\x83@\x0a", "-obiEw", b".\x83@", 0, b"0:\x83@\x83@\x0a"),
					(b"\x82\xa0\x82\xa0\x0a", "-obiEw", b"\x82\xa0.", 0, b"0:\x82\xa0\x82\xa0\x0a"),
					(b"\x83@\x83@\x0a", "-obiEw", b"\x83@.", 0, b"0:\x83@\x83@\x0a"),
				],
			),
		];
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut checked = 0;
		for (locale, locale_rows) in locales {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			for &(line, flags, pattern, code, stdout) in locale_rows {
				let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::from_bytes(pattern)];
				let (got_code, got_out, _) =
					crate::host::run_extra_bytes(&argv, line, Path::new("/"), &vars).await;
				checked += 1;
				if (got_code, &got_out[..]) != (code, stdout) {
					differ.push(format!(
						"{locale} grep {flags} {} on {}: expected {:?}, got {:?}",
						pattern.escape_ascii(),
						line.escape_ascii(),
						(code, stdout.escape_ascii().to_string()),
						(got_code, got_out.escape_ascii().to_string()),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} of {checked} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// A `.` or a negated bracket expression beside a character outside ASCII is
	/// one character of the line where there is no word check too: plain, `-x`,
	/// `-c` and `-o`, in a BRE and an ERE, and the character is the byte or the
	/// bytes the line holds. `printf '\xb1a\n' | grep "$(printf '\xb1.')"` in
	/// ja_JP.SJIS (`\xb1` is a half-width katakana, a character of one byte)
	/// selects the line, and so does `printf 'f\xd2\xbb\xa8\xa1\n' | grep
	/// "$(printf 'f.\xa8\xa1')"` in zh_CN.GB18030. Regressed: the patterns of a
	/// search read by character were handed to the engine with each character
	/// outside ASCII written as the character itself, which the engine (with
	/// Unicode off) reads as its UTF-8 or refuses: a one-byte character beside
	/// `.` found no line, and a pattern with a character of more bytes beside `.`
	/// lost its lines in the search that picks them, when something of the
	/// pattern came before the `.` and `-x` was not set. In each row `#`, `%`
	/// and `&` stand for a character of the locale (two bytes; `&` is three
	/// bytes in ja_JP.EUC-JP and four in zh_CN.GB18030) and `~` for a character
	/// of one byte outside ASCII (Shift JIS's half-width katakana, a C1 control
	/// in ja_JP.EUC-JP and ko_KR.EUC-KR, 0x80 in zh_TW.BIG5; zh_CN.GB18030 has
	/// none and skips those rows), in the input, the pattern and the output. Each
	/// row is the answer of GNU grep 3.11 in each of the five locales (its exit
	/// status and standard output): of the 1,052 rows, 615 differ without this
	/// change and the rest are guards, among them the `-x` rows that did not
	/// lose their lines and one row in ja_JP.SJIS whose line holds `\xc2\xb1`,
	/// the UTF-8 of `\xb1`, which the pattern `\xb1.` finds as the two characters
	/// they are.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_multibyte_locale_reads_a_dot_beside_a_literal_without_a_word_check_as_gnu_does() {
		use std::os::unix::ffi::OsStrExt as _;

		/// A line, the flags and the pattern of `grep` as templates, and GNU
		/// grep's exit status and output as a template.
		type Row = (&'static str, &'static str, &'static str, i32, &'static str);
		/// A row with its templates expanded for a locale.
		type Expanded = (Vec<u8>, &'static str, Vec<u8>, i32, Vec<u8>);
		const ROWS: [Row; 228] = [
			("f#~\n", "", ".#~", 0, "f#~\n"),
			("f#~\n", "-E", ".#~", 0, "f#~\n"),
			("f#~\n", "-Ec", ".#~", 0, "1\n"),
			("f#~\n", "-Eo", ".#~", 0, "f#~\n"),
			("f#~\n", "-Ex", ".#~", 0, "f#~\n"),
			("f#~\n", "-c", ".#~", 0, "1\n"),
			("f#~\n", "-o", ".#~", 0, "f#~\n"),
			("f#~\n", "-x", ".#~", 0, "f#~\n"),
			("#%~\n", "", ".~", 0, "#%~\n"),
			("#~\n", "", ".~", 0, "#~\n"),
			("#%~\n", "-E", ".~", 0, "#%~\n"),
			("#~\n", "-E", ".~", 0, "#~\n"),
			("#%~\n", "-Ec", ".~", 0, "1\n"),
			("#~\n", "-Ec", ".~", 0, "1\n"),
			("#%~\n", "-Eo", ".~", 0, "%~\n"),
			("#~\n", "-Eo", ".~", 0, "#~\n"),
			("#~\n", "-Ex", ".~", 0, "#~\n"),
			("%~\n", "-Ex", ".~", 0, "%~\n"),
			("#%~\n", "-c", ".~", 0, "1\n"),
			("#~\n", "-c", ".~", 0, "1\n"),
			("#%~\n", "-o", ".~", 0, "%~\n"),
			("#~\n", "-o", ".~", 0, "#~\n"),
			("#~\n", "-x", ".~", 0, "#~\n"),
			("%~\n", "-x", ".~", 0, "%~\n"),
			("#%~\n", "", "[^a]~", 0, "#%~\n"),
			("#~\n", "", "[^a]~", 0, "#~\n"),
			("#%~\n", "-E", "[^a]~", 0, "#%~\n"),
			("#~\n", "-E", "[^a]~", 0, "#~\n"),
			("#%~\n", "-Ec", "[^a]~", 0, "1\n"),
			("#~\n", "-Ec", "[^a]~", 0, "1\n"),
			("#%~\n", "-Eo", "[^a]~", 0, "%~\n"),
			("#~\n", "-Eo", "[^a]~", 0, "#~\n"),
			("#~\n", "-Ex", "[^a]~", 0, "#~\n"),
			("%~\n", "-Ex", "[^a]~", 0, "%~\n"),
			("#%~\n", "-c", "[^a]~", 0, "1\n"),
			("#~\n", "-c", "[^a]~", 0, "1\n"),
			("#%~\n", "-o", "[^a]~", 0, "%~\n"),
			("#~\n", "-o", "[^a]~", 0, "#~\n"),
			("#~\n", "-x", "[^a]~", 0, "#~\n"),
			("%~\n", "-x", "[^a]~", 0, "%~\n"),
			("f#%\n", "", "f.%", 0, "f#%\n"),
			("f#%#\n", "", "f.%", 0, "f#%#\n"),
			("f#%\n", "-E", "f.%", 0, "f#%\n"),
			("f#%#\n", "-E", "f.%", 0, "f#%#\n"),
			("f#%\n", "-Ec", "f.%", 0, "1\n"),
			("f#%#\n", "-Ec", "f.%", 0, "1\n"),
			("f#%\n", "-Eo", "f.%", 0, "f#%\n"),
			("f#%#\n", "-Eo", "f.%", 0, "f#%\n"),
			("f#%\n", "-c", "f.%", 0, "1\n"),
			("f#%#\n", "-c", "f.%", 0, "1\n"),
			("f#%\n", "-o", "f.%", 0, "f#%\n"),
			("f#%#\n", "-o", "f.%", 0, "f#%\n"),
			("f#%\n", "", "f[^a]%", 0, "f#%\n"),
			("f#%#\n", "", "f[^a]%", 0, "f#%#\n"),
			("f#%\n", "-E", "f[^a]%", 0, "f#%\n"),
			("f#%#\n", "-E", "f[^a]%", 0, "f#%#\n"),
			("f#%\n", "-Ec", "f[^a]%", 0, "1\n"),
			("f#%#\n", "-Ec", "f[^a]%", 0, "1\n"),
			("f#%\n", "-Eo", "f[^a]%", 0, "f#%\n"),
			("f#%#\n", "-Eo", "f[^a]%", 0, "f#%\n"),
			("f#%\n", "-c", "f[^a]%", 0, "1\n"),
			("f#%#\n", "-c", "f[^a]%", 0, "1\n"),
			("f#%\n", "-o", "f[^a]%", 0, "f#%\n"),
			("f#%#\n", "-o", "f[^a]%", 0, "f#%\n"),
			("f~a\n", "", "f~.", 0, "f~a\n"),
			("f~a\n", "-E", "f~.", 0, "f~a\n"),
			("f~a\n", "-Ec", "f~.", 0, "1\n"),
			("f~a\n", "-Eo", "f~.", 0, "f~a\n"),
			("f~a\n", "-Ex", "f~.", 0, "f~a\n"),
			("f~a\n", "-c", "f~.", 0, "1\n"),
			("f~a\n", "-o", "f~.", 0, "f~a\n"),
			("f~a\n", "-x", "f~.", 0, "f~a\n"),
			("f~a\n", "", "~.", 0, "f~a\n"),
			("~#\n", "", "~.", 0, "~#\n"),
			("f~a\n", "-E", "~.", 0, "f~a\n"),
			("~#\n", "-E", "~.", 0, "~#\n"),
			("f~a\n", "-Ec", "~.", 0, "1\n"),
			("~#\n", "-Ec", "~.", 0, "1\n"),
			("f~a\n", "-Eo", "~.", 0, "~a\n"),
			("~#\n", "-Eo", "~.", 0, "~#\n"),
			("~#\n", "-Ex", "~.", 0, "~#\n"),
			("~%\n", "-Ex", "~.", 0, "~%\n"),
			("f~a\n", "-c", "~.", 0, "1\n"),
			("~#\n", "-c", "~.", 0, "1\n"),
			("f~a\n", "-o", "~.", 0, "~a\n"),
			("~#\n", "-o", "~.", 0, "~#\n"),
			("~#\n", "-x", "~.", 0, "~#\n"),
			("~%\n", "-x", "~.", 0, "~%\n"),
			("~#\n", "", "~[^a]", 0, "~#\n"),
			("~#%\n", "", "~[^a]", 0, "~#%\n"),
			("~#\n", "-E", "~[^a]", 0, "~#\n"),
			("~#%\n", "-E", "~[^a]", 0, "~#%\n"),
			("~#\n", "-Ec", "~[^a]", 0, "1\n"),
			("~#%\n", "-Ec", "~[^a]", 0, "1\n"),
			("~#\n", "-Eo", "~[^a]", 0, "~#\n"),
			("~#%\n", "-Eo", "~[^a]", 0, "~#\n"),
			("~#\n", "-Ex", "~[^a]", 0, "~#\n"),
			("~%\n", "-Ex", "~[^a]", 0, "~%\n"),
			("~#\n", "-c", "~[^a]", 0, "1\n"),
			("~#%\n", "-c", "~[^a]", 0, "1\n"),
			("~#\n", "-o", "~[^a]", 0, "~#\n"),
			("~#%\n", "-o", "~[^a]", 0, "~#\n"),
			("~#\n", "-x", "~[^a]", 0, "~#\n"),
			("~%\n", "-x", "~[^a]", 0, "~%\n"),
			("#%\n", "-x", ".%", 0, "#%\n"),
			("#%\n", "-c", ".%", 0, "1\n"),
			("#%\n", "-o", ".%", 0, "#%\n"),
			("%#\n", "-x", "%.", 0, "%#\n"),
			("%#\n", "-c", "%.", 0, "1\n"),
			("%#\n", "-o", "%.", 0, "%#\n"),
			("#%\n", "-x", "[^a]%", 0, "#%\n"),
			("#%\n", "-c", "[^a]%", 0, "1\n"),
			("#%\n", "-o", "[^a]%", 0, "#%\n"),
			("%#\n", "-x", "%[^a]", 0, "%#\n"),
			("%#\n", "-c", "%[^a]", 0, "1\n"),
			("%#\n", "-o", "%[^a]", 0, "%#\n"),
			("#%#\n", "-x", ".%.", 0, "#%#\n"),
			("#%#\n", "-c", ".%.", 0, "1\n"),
			("#%#\n", "-o", ".%.", 0, "#%#\n"),
			("f#%\n", "-x", "f.%", 0, "f#%\n"),
			("%\n", "-c", "f.%", 1, "0\n"),
			("%\n", "-o", "f.%", 1, ""),
			("%\n", "-x", "~.", 1, ""),
			("%\n", "-c", "~.", 1, "0\n"),
			("%\n", "-o", "~.", 1, ""),
			("%\n", "-x", ".~", 1, ""),
			("%\n", "-c", ".~", 1, "0\n"),
			("%\n", "-o", ".~", 1, ""),
			("%\n", "-x", "[^a]~", 1, ""),
			("%\n", "-c", "[^a]~", 1, "0\n"),
			("%\n", "-o", "[^a]~", 1, ""),
			("#&\n", "", ".&", 0, "#&\n"),
			("#&\n", "-E", ".&", 0, "#&\n"),
			("#&\n", "-Ec", ".&", 0, "1\n"),
			("#&\n", "-Eo", ".&", 0, "#&\n"),
			("#&\n", "-Ex", ".&", 0, "#&\n"),
			("#&\n", "-c", ".&", 0, "1\n"),
			("#&\n", "-o", ".&", 0, "#&\n"),
			("#&\n", "-x", ".&", 0, "#&\n"),
			("f#&\n", "", "f.&", 0, "f#&\n"),
			("f#&\n", "-E", "f.&", 0, "f#&\n"),
			("f#&\n", "-Ec", "f.&", 0, "1\n"),
			("f#&\n", "-Eo", "f.&", 0, "f#&\n"),
			("f#&\n", "-Ex", "f.&", 0, "f#&\n"),
			("f#&\n", "-c", "f.&", 0, "1\n"),
			("f#&\n", "-o", "f.&", 0, "f#&\n"),
			("f#&\n", "-x", "f.&", 0, "f#&\n"),
			("f&&\n", "", "f.&", 0, "f&&\n"),
			("f&&\n", "-E", "f.&", 0, "f&&\n"),
			("f&&\n", "-Ec", "f.&", 0, "1\n"),
			("f&&\n", "-Eo", "f.&", 0, "f&&\n"),
			("f&&\n", "-Ex", "f.&", 0, "f&&\n"),
			("f&&\n", "-c", "f.&", 0, "1\n"),
			("f&&\n", "-o", "f.&", 0, "f&&\n"),
			("f&&\n", "-x", "f.&", 0, "f&&\n"),
			("&%\n", "", "&.", 0, "&%\n"),
			("&%\n", "-E", "&.", 0, "&%\n"),
			("&%\n", "-Ec", "&.", 0, "1\n"),
			("&%\n", "-Eo", "&.", 0, "&%\n"),
			("&%\n", "-Ex", "&.", 0, "&%\n"),
			("&%\n", "-c", "&.", 0, "1\n"),
			("&%\n", "-o", "&.", 0, "&%\n"),
			("&%\n", "-x", "&.", 0, "&%\n"),
			("&&%\n", "", "&.%", 0, "&&%\n"),
			("&&%\n", "-E", "&.%", 0, "&&%\n"),
			("&&%\n", "-Ec", "&.%", 0, "1\n"),
			("&&%\n", "-Eo", "&.%", 0, "&&%\n"),
			("&&%\n", "-Ex", "&.%", 0, "&&%\n"),
			("&&%\n", "-c", "&.%", 0, "1\n"),
			("&&%\n", "-o", "&.%", 0, "&&%\n"),
			("&&%\n", "-x", "&.%", 0, "&&%\n"),
			("f&%\n", "", "f&.", 0, "f&%\n"),
			("f&%\n", "-E", "f&.", 0, "f&%\n"),
			("f&%\n", "-Ec", "f&.", 0, "1\n"),
			("f&%\n", "-Eo", "f&.", 0, "f&%\n"),
			("f&%\n", "-Ex", "f&.", 0, "f&%\n"),
			("f&%\n", "-c", "f&.", 0, "1\n"),
			("f&%\n", "-o", "f&.", 0, "f&%\n"),
			("f&%\n", "-x", "f&.", 0, "f&%\n"),
			("#&\n", "", "[^a]&", 0, "#&\n"),
			("#&\n", "-E", "[^a]&", 0, "#&\n"),
			("#&\n", "-Ec", "[^a]&", 0, "1\n"),
			("#&\n", "-Eo", "[^a]&", 0, "#&\n"),
			("#&\n", "-Ex", "[^a]&", 0, "#&\n"),
			("#&\n", "-c", "[^a]&", 0, "1\n"),
			("#&\n", "-o", "[^a]&", 0, "#&\n"),
			("#&\n", "-x", "[^a]&", 0, "#&\n"),
			("f#&\n", "", "f[^a]&", 0, "f#&\n"),
			("f#&\n", "-E", "f[^a]&", 0, "f#&\n"),
			("f#&\n", "-Ec", "f[^a]&", 0, "1\n"),
			("f#&\n", "-Eo", "f[^a]&", 0, "f#&\n"),
			("f#&\n", "-Ex", "f[^a]&", 0, "f#&\n"),
			("f#&\n", "-c", "f[^a]&", 0, "1\n"),
			("f#&\n", "-o", "f[^a]&", 0, "f#&\n"),
			("f#&\n", "-x", "f[^a]&", 0, "f#&\n"),
			("&%\n", "", "&[^a]", 0, "&%\n"),
			("&%\n", "-E", "&[^a]", 0, "&%\n"),
			("&%\n", "-Ec", "&[^a]", 0, "1\n"),
			("&%\n", "-Eo", "&[^a]", 0, "&%\n"),
			("&%\n", "-Ex", "&[^a]", 0, "&%\n"),
			("&%\n", "-c", "&[^a]", 0, "1\n"),
			("&%\n", "-o", "&[^a]", 0, "&%\n"),
			("&%\n", "-x", "&[^a]", 0, "&%\n"),
			("&&%\n", "", "&[^a]%", 0, "&&%\n"),
			("&&%\n", "-E", "&[^a]%", 0, "&&%\n"),
			("&&%\n", "-Ec", "&[^a]%", 0, "1\n"),
			("&&%\n", "-Eo", "&[^a]%", 0, "&&%\n"),
			("&&%\n", "-Ex", "&[^a]%", 0, "&&%\n"),
			("&&%\n", "-c", "&[^a]%", 0, "1\n"),
			("&&%\n", "-o", "&[^a]%", 0, "&&%\n"),
			("&&%\n", "-x", "&[^a]%", 0, "&&%\n"),
			("#&%\n", "", ".&.", 0, "#&%\n"),
			("#&%\n", "-E", ".&.", 0, "#&%\n"),
			("#&%\n", "-Ec", ".&.", 0, "1\n"),
			("#&%\n", "-Eo", ".&.", 0, "#&%\n"),
			("#&%\n", "-Ex", ".&.", 0, "#&%\n"),
			("#&%\n", "-c", ".&.", 0, "1\n"),
			("#&%\n", "-o", ".&.", 0, "#&%\n"),
			("#&%\n", "-x", ".&.", 0, "#&%\n"),
			("&\n", "-c", ".&", 1, "0\n"),
			("&\n", "-o", ".&", 1, ""),
			("&\n", "-x", ".&", 1, ""),
			("&\n", "-c", "&.", 1, "0\n"),
			("&\n", "-o", "&.", 1, ""),
			("&\n", "-x", "&.", 1, ""),
			("&\n", "-c", "f.&", 1, "0\n"),
			("&\n", "-o", "f.&", 1, ""),
			("&\n", "-x", "f.&", 1, ""),
		];
		/// The characters of a locale for `#`, `%` and `&`, and the one for `~`.
		type Characters = ([&'static [u8]; 3], Option<&'static [u8]>);
		let locales: [(&str, Characters); 5] = [
			("ja_JP.EUC-JP", ([b"\xb0\xa1", b"\xa4\xa2", b"\x8f\xb0\xa1"], Some(b"\x81"))),
			("zh_CN.GB18030", ([b"\xd2\xbb", b"\xa8\xa1", b"\x81\x30\x81\x30"], None)),
			("ko_KR.EUC-KR", ([b"\xb0\xa1", b"\xb0\xa2", b"\xb0\xa3"], Some(b"\x81"))),
			("zh_TW.BIG5", ([b"\xa4\x40", b"\xa4\x41", b"\xa4\x42"], Some(b"\x80"))),
			("ja_JP.SJIS", ([b"\x88\xea", b"\x82\xa0", b"\x82\xa2"], Some(b"\xb1"))),
		];
		// A line holding the UTF-8 of a half-width katakana, which the same
		// bytes make of two characters in Shift JIS.
		let utf8_of_kana: (&[u8], &str, &[u8], i32, &[u8]) =
			(b"\xc2\xb1a\n", "", b"\xb1.", 0, b"\xc2\xb1a\n");
		// A template with `#`, `%`, `&` and `~` as the bytes of the characters;
		// `None` where the locale has no character for `~`.
		let expand = |text: &str, characters: &Characters| {
			let mut bytes = Vec::new();
			for byte in text.bytes() {
				match byte {
					b'#' => bytes.extend_from_slice(characters.0[0]),
					b'%' => bytes.extend_from_slice(characters.0[1]),
					b'&' => bytes.extend_from_slice(characters.0[2]),
					b'~' => bytes.extend_from_slice(characters.1?),
					byte => bytes.push(byte),
				}
			}
			Some(bytes)
		};
		let locpath = std::env::var("LOCPATH").ok();
		let mut differ = Vec::new();
		let mut checked = 0;
		for (locale, characters) in &locales {
			let mut vars = vec![("LC_ALL", *locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			let mut rows: Vec<Expanded> = ROWS
				.iter()
				.filter_map(|&(line, flags, pattern, code, stdout)| {
					Some((
						expand(line, characters)?,
						flags,
						expand(pattern, characters)?,
						code,
						expand(stdout, characters)?,
					))
				})
				.collect();
			if *locale == "ja_JP.SJIS" {
				let (line, flags, pattern, code, stdout) = utf8_of_kana;
				rows.push((line.to_vec(), flags, pattern.to_vec(), code, stdout.to_vec()));
			}
			for (line, flags, pattern, code, stdout) in rows {
				let mut argv = vec![OsStr::new("grep")];
				if !flags.is_empty() {
					argv.push(OsStr::new(flags));
				}
				argv.push(OsStr::from_bytes(&pattern));
				let (got_code, got_out, _) =
					crate::host::run_extra_bytes(&argv, &line, Path::new("/"), &vars).await;
				checked += 1;
				if (got_code, &got_out[..]) != (code, &stdout[..]) {
					differ.push(format!(
						"{locale} grep {flags} {} on {}: expected {:?}, got {:?}",
						pattern.escape_ascii(),
						line.escape_ascii(),
						(code, stdout.escape_ascii().to_string()),
						(got_code, got_out.escape_ascii().to_string()),
					));
				}
			}
		}
		assert!(differ.is_empty(), "{} of {checked} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// Under `-i` with a word check, a pattern that holds a letter whose upper
	/// case takes more bytes than it does, or a line that holds one, is read by
	/// S's matcher ([`crate::legacy`]): GNU grep's answer there is glibc's own
	/// case fold of the text, which no rule per character reproduces, so the
	/// chain answers as S does. In zh_CN.GB18030 `à` takes two bytes and `À`
	/// four. Each row is S's answer: `printf '\xa8\xa4\n' | grep -iwE "$(printf
	/// '\xa8\xa4')"` finds no word where GNU grep 3.11 finds none either and the
	/// byte reading finds one. Regressed: tip12's byte reading answered
	/// differently on 616 word shapes of the 7,680 rows of the 32 letters
	/// `\xa8\xa1` to `\xa8\xc0`.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_word_check_under_i_answers_as_s_where_the_case_fold_lengthens() {
		use std::os::unix::ffi::OsStrExt as _;
		let locale = "zh_CN.GB18030";
		let locpath = std::env::var("LOCPATH").ok();
		let mut vars = vec![("LC_ALL", locale)];
		if let Some(locpath) = &locpath {
			vars.push(("LOCPATH", locpath.as_str()));
		}
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		for (key, value) in &vars {
			probe.set_test_var(key, value);
		}
		if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
			eprintln!("skipping: the {locale} locale is not installed");
			return;
		}
		let rows: &[(&[u8], &[u8], i32, &[u8])] = &[
			(b"\xa8\xa4", b"\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4", b"\x20\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4", b"\xa8\xa4\x20\x0a", 1, b""),
			(b"\x78\xa8\xa4", b"\xa8\xa4\x0a", 1, b""),
			(b"\x78\xa8\xa4", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\x78", b"\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\x78", b"\xa8\xa4\x78\x0a", 1, b""),
			(b"\xa8\xa4\xa8\xa4", b"\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\xa8\xa4", b"\xa8\xa4\xa8\xa4\x0a", 1, b""),
			(b"\x2e", b"\xa8\xa4\x0a", 1, b""),
			(b"\x2e", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\x2e", b"\xa8\xa4\x78\x0a", 1, b""),
			(b"\x2e", b"\x20\xa8\xa4\x20\x0a", 0, b"\x20\xa8\xa4\x20\x0a"),
			(b"\x2e\xa8\xa4", b"\xa8\xa4\x0a", 1, b""),
			(b"\x2e\xa8\xa4", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\x2e\xa8\xa4", b"\x20\xa8\xa4\x0a", 1, b""),
			(b"\x2e\xa8\xa4", b"\x20\xa8\xa4\x20\x0a", 1, b""),
			(b"\xa8\xa4\x2e", b"\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\x2e", b"\xa8\xa4\x78\x0a", 1, b""),
			(b"\xa8\xa4\x2e", b"\xa8\xa4\x20\x0a", 1, b""),
			(b"\xa8\xa4\x2e", b"\x20\xa8\xa4\x20\x0a", 1, b""),
			(b"\x78", b"\xa8\xa4\x0a", 1, b""),
			(b"\x78", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\x78", b"\xa8\xa4\x78\x0a", 1, b""),
			(b"\x5b\xa8\xa4\x5d", b"\xa8\xa4\x0a", 1, b""),
			(b"\x5b\xa8\xa4\x5d", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\x5b\xa8\xa4\x5d", b"\xa8\xa4\x78\x0a", 1, b""),
			(b"\xa8\xa4\x7c\x78", b"\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\x7c\x78", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\x7c\x78", b"\xa8\xa4\x78\x0a", 1, b""),
			(b"\xa8\xa4\x7c\x78", b"\x78\x20\xa8\xa4\x20\x79\x0a", 0, b"\x78\x20\xa8\xa4\x20\x79\x0a"),
			(b"\xa8\xa4\x2a", b"\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\x2a", b"\x78\xa8\xa4\x0a", 1, b""),
			(b"\xa8\xa4\x2a", b"\xa8\xa4\x78\x0a", 1, b""),
			(b"\xa8\xa4\x2a", b"\x20\xa8\xa4\x0a", 1, b""),
			(b"\x78\xa8\xa4\x78", b"\xa8\xa4\x0a", 1, b""),
			(b"\x78\xa8\xa6", b"\x78\xa8\xa6\x0a", 1, b""),
			(b"\xa8\xa6\x78", b"\xa8\xa6\x78\x0a", 1, b""),
			(b"\xa8\xa6\xa8\xa6", b"\xa8\xa6\xa8\xa6\x0a", 1, b""),
			(b"\x78", b"\x78\xa8\xa6\x0a", 1, b""),
		];
		let mut differ = Vec::new();
		for (pattern, stdin, code, out) in rows {
			let argv = [OsStr::new("grep"), OsStr::new("-iwE"), OsStr::from_bytes(pattern)];
			let (got_code, got_out, _) =
				crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
			if (got_code, &got_out[..]) != (*code, *out) {
				differ.push(format!(
					"grep -iwE {} on {}: expected {:?}, got {:?}",
					pattern.escape_ascii(),
					stdin.escape_ascii(),
					(code, out.escape_ascii().to_string()),
					(got_code, got_out.escape_ascii().to_string()),
				));
			}
		}
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// The case table says which letters take more bytes in their upper case:
	/// `mbrtowc` reads each character of a locale, `towupper` gives its upper
	/// case and `wcrtomb` the bytes it takes ([`crate::locale::ByteLocale::case_fold_lengthens`]).
	/// Of every two-byte code of ja_JP.EUC-JP, zh_CN.GB18030, ko_KR.EUC-KR,
	/// zh_TW.BIG5 and ja_JP.SJIS, and the three-byte codes of ja_JP.EUC-JP, the
	/// property holds for letters of GB18030 alone, `\xa8\xa1` to `\xa8\xc0`,
	/// and for none of the other four locales.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn the_case_table_gives_the_letters_whose_upper_case_takes_more_bytes() {
		let locpath = std::env::var("LOCPATH").ok();
		let mut found: Vec<(&str, Vec<Vec<u8>>)> = Vec::new();
		for locale in ["ja_JP.EUC-JP", "zh_CN.GB18030", "ko_KR.EUC-KR", "zh_TW.BIG5", "ja_JP.SJIS"] {
			let mut vars = vec![("LC_ALL", locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				return;
			}
			let Some(table) = crate::locale::ByteLocale::ask(&probe) else {
				eprintln!("skipping: the {locale} locale cannot be asked");
				return;
			};
			let mut letters = Vec::new();
			for lead in 0x81..=0xFEu8 {
				for trail in 0x30..=0xFEu8 {
					let code = vec![lead, trail];
					if table.case_fold_lengthens(&[code.clone()]) {
						letters.push(code);
					}
				}
				if locale == "ja_JP.EUC-JP" && lead == 0x8F {
					for second in 0xA1..=0xFEu8 {
						for third in 0xA1..=0xFEu8 {
							let code = vec![lead, second, third];
							if table.case_fold_lengthens(&[code.clone()]) {
								letters.push(code);
							}
						}
					}
				}
			}
			found.push((locale, letters));
		}
		for (locale, letters) in &found {
			if *locale == "zh_CN.GB18030" {
				assert!(letters.contains(&vec![0xA8, 0xA4]), "{locale}: `\\xa8\\xa4` is not found");
				assert!(
					letters.iter().all(|code| code[0] == 0xA8 && (0xA1..=0xC0).contains(&code[1])),
					"{locale}: {:?}",
					letters
				);
			} else {
				assert!(letters.is_empty(), "{locale}: {:?}", letters);
			}
		}
	}

	/// A pattern that holds a bracket expression, or a repetition operator right
	/// after a character of more than one byte, is read by the byte regex: a
	/// repetition of the character repeats its last byte, a bracket holds
	/// bytes. GNU grep reads characters. The word edges of such a pattern keep
	/// the byte reading of the commit before, which answers as GNU grep on
	/// these rows (`printf '\xa3D\xa3D\n' | grep -wE "$(printf '\xa3D*')"` in
	/// zh_TW.BIG5) where the characters' reading, with the byte regex, does
	/// not. Each row is the answer of GNU grep 3.11, which the byte reading
	/// gave.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_bracket_or_a_repetition_after_a_multibyte_character_keeps_the_byte_reading() {
		use std::os::unix::ffi::OsStrExt as _;
		let locpath = std::env::var("LOCPATH").ok();
		let rows: &[(&str, &str, &[u8], &[u8], i32, &[u8])] = &[
			("zh_CN.GB18030", "-wE", b"\xa8\xa4\x2b", b"\xa8\xa4\xa8\xa4\x0a", 0, b"\xa8\xa4\xa8\xa4\x0a"),
			("zh_CN.GB18030", "-wE", b"\xa8\xa4\x7b\x31\x2c\x32\x7d", b"\xa8\xa4\xa8\xa4\x0a", 0, b"\xa8\xa4\xa8\xa4\x0a"),
			("zh_CN.GB18030", "-iwE", b"\xb0\xa1\x2b", b"\xb0\xa1\xb0\xa1\x0a", 0, b"\xb0\xa1\xb0\xa1\x0a"),
			("zh_CN.GB18030", "-iwE", b"\xb0\xa1\x7b\x31\x2c\x32\x7d", b"\xb0\xa1\xb0\xa1\x0a", 0, b"\xb0\xa1\xb0\xa1\x0a"),
			("zh_CN.GB18030", "-wE", b"\x81\x33\xea\x35\x2a", b"\x81\x33\xea\x35\x81\x33\xea\x35\x0a", 0, b"\x81\x33\xea\x35\x81\x33\xea\x35\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x81\x33\xea\x35\x2a", b"\x81\x33\xea\x35\x81\x33\xea\x35\x0a", 0, b"\x81\x33\xea\x35\x81\x33\xea\x35\x0a"),
			("zh_CN.GB18030", "-wE", b"\x81\x33\xea\x35\x2a\x81\x33\xea\x35\x2a", b"\x81\x33\xea\x35\x81\x33\xea\x35\x81\x33\xea\x35\x0a", 0, b"\x81\x33\xea\x35\x81\x33\xea\x35\x81\x33\xea\x35\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x81\x33\xea\x35\x2a\x81\x33\xea\x35\x2a", b"\x81\x33\xea\x35\x81\x33\xea\x35\x81\x33\xea\x35\x0a", 0, b"\x81\x33\xea\x35\x81\x33\xea\x35\x81\x33\xea\x35\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\xa4\xa2\x2b", b"\xa4\xa2\xa4\xa2\x0a", 0, b"\xa4\xa2\xa4\xa2\x0a"),
			("ja_JP.EUC-JP", "-iwE", b"\xa4\xa2\x2b", b"\xa4\xa2\xa4\xa2\x0a", 0, b"\xa4\xa2\xa4\xa2\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\xa4\xa2\x7b\x31\x2c\x32\x7d", b"\xa4\xa2\xa4\xa2\x0a", 0, b"\xa4\xa2\xa4\xa2\x0a"),
			("ja_JP.EUC-JP", "-iwE", b"\xa4\xa2\x7b\x31\x2c\x32\x7d", b"\xa4\xa2\xa4\xa2\x0a", 0, b"\xa4\xa2\xa4\xa2\x0a"),
			("zh_TW.BIG5", "-wE", b"\xa3\x44\x2a", b"\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\x0a"),
			("zh_TW.BIG5", "-iwE", b"\xa3\x44\x2a", b"\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\x0a"),
			("zh_TW.BIG5", "-wE", b"\xa3\x44\x2b", b"\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\x0a"),
			("zh_TW.BIG5", "-iwE", b"\xa3\x44\x2b", b"\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\x0a"),
			("zh_TW.BIG5", "-wE", b"\xa3\x44\x7b\x31\x2c\x32\x7d", b"\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\x0a"),
			("zh_TW.BIG5", "-iwE", b"\xa3\x44\x7b\x31\x2c\x32\x7d", b"\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\x0a"),
			("zh_TW.BIG5", "-wE", b"\xa3\x44\x2a\xa3\x44\x2a", b"\xa3\x44\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\xa3\x44\x0a"),
			("zh_TW.BIG5", "-iwE", b"\xa3\x44\x2a\xa3\x44\x2a", b"\xa3\x44\xa3\x44\xa3\x44\x0a", 0, b"\xa3\x44\xa3\x44\xa3\x44\x0a"),
			("ja_JP.SJIS", "-wE", b"\x83\x40\x2b", b"\x83\x40\x83\x40\x0a", 0, b"\x83\x40\x83\x40\x0a"),
			("ja_JP.SJIS", "-iwE", b"\x83\x40\x2b", b"\x83\x40\x83\x40\x0a", 0, b"\x83\x40\x83\x40\x0a"),
			("ja_JP.SJIS", "-wE", b"\x83\x40\x7b\x31\x2c\x32\x7d", b"\x83\x40\x83\x40\x0a", 0, b"\x83\x40\x83\x40\x0a"),
			("ja_JP.SJIS", "-iwE", b"\x83\x40\x7b\x31\x2c\x32\x7d", b"\x83\x40\x83\x40\x0a", 0, b"\x83\x40\x83\x40\x0a"),
			("ko_KR.EUC-KR", "-wE", b"\xb0\xa1\x2b", b"\xb0\xa1\xb0\xa1\x0a", 0, b"\xb0\xa1\xb0\xa1\x0a"),
			("ko_KR.EUC-KR", "-iwE", b"\xb0\xa1\x2b", b"\xb0\xa1\xb0\xa1\x0a", 0, b"\xb0\xa1\xb0\xa1\x0a"),
			("ko_KR.EUC-KR", "-wE", b"\xb0\xa1\x7b\x31\x2c\x32\x7d", b"\xb0\xa1\xb0\xa1\x0a", 0, b"\xb0\xa1\xb0\xa1\x0a"),
			("ko_KR.EUC-KR", "-iwE", b"\xb0\xa1\x7b\x31\x2c\x32\x7d", b"\xb0\xa1\xb0\xa1\x0a", 0, b"\xb0\xa1\xb0\xa1\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78", 0, b"\xa3\xc1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-icwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78", 0, b"\x31\x0a"),
			("zh_CN.GB18030", "-ivwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1", 0, b"\x66\x6f\x78\xa3\xc1\x0a"),
			("zh_CN.GB18030", "-icwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1", 0, b"\x31\x0a"),
			("zh_CN.GB18030", "-ivwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1", 1, b""),
		];
		let mut differ = Vec::new();
		for (locale, flags, pattern, stdin, code, out) in rows {
			let mut vars = vec![("LC_ALL", *locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			let argv =
				[OsStr::new("grep"), OsStr::new(flags), OsStr::new("-e"), OsStr::from_bytes(pattern)];
			let (got_code, got_out, _) =
				crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
			if (got_code, &got_out[..]) != (*code, *out) {
				differ.push(format!(
					"{locale} grep {flags} {} on {}: expected {:?}, got {:?}",
					pattern.escape_ascii(),
					stdin.escape_ascii(),
					(code, out.escape_ascii().to_string()),
					(got_code, got_out.escape_ascii().to_string()),
				));
			}
		}
		assert!(differ.is_empty(), "{} of {} differ:\n{}", differ.len(), rows.len(), differ.join("\n"));
	}

	/// Under `-w`, GNU grep 3.11 takes the longest match at the first start where
	/// the patterns match; where the word edges refuse it, it tries it shorter and
	/// accepts a shorter match only if it is not empty, and in a multibyte locale
	/// one that cannot end inside a character, which its regex reads whole. So
	/// `printf ' fox\n' | grep -wE '[^a-z]*'` in ja_JP.EUC-JP finds nothing, the
	/// empty match at the start having a word edge on each side, and `printf
	/// '\xa1\xa1fox\n' | grep -wE '[^a-z]*'` finds nothing either: `\xa1\xa1` is one
	/// character, a non-word one, and its first byte alone is no match. Each
	/// row is the answer of GNU grep 3.11: the 60 rows of `[^a-z]*` and `[^a-z]?`
	/// before `fox` and a non-word character of the five multibyte locales (the
	/// release before this change answers them as GNU does, by refusing a match
	/// beside a byte that is not UTF-8), and the 54 rows of the same shapes on
	/// ASCII lines in ja_JP.EUC-JP and zh_CN.GB18030, which that release answers
	/// otherwise. Regressed: the longest match
	/// that failed the edge gave way to the empty match, or to its first byte,
	/// and `-w` found a word, `-v` selected nothing, and `-c` counted 1 where GNU
	/// grep finds none.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_shortened_match_under_w_is_neither_empty_nor_inside_a_character() {
		use std::os::unix::ffi::OsStrExt as _;
		let locpath = std::env::var("LOCPATH").ok();
		let rows: &[(&str, &str, &[u8], &[u8], i32, &[u8])] = &[
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 0, b"\xa1\xa1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 0, b"\x81\x30\x81\x30\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 0, b"\xa1\xa1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 0, b"\x81\x30\x81\x30\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x30\x81\x30\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 0, b"\xa1\xa1\x66\x6f\x78\x0a"),
			("ja_JP.EUC-JP", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 0, b"\xa1\xa1\x66\x6f\x78\x0a"),
			("ja_JP.EUC-JP", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ko_KR.EUC-KR", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 0, b"\xa1\xa1\x66\x6f\x78\x0a"),
			("ko_KR.EUC-KR", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ko_KR.EUC-KR", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 0, b"\xa1\xa1\x66\x6f\x78\x0a"),
			("ko_KR.EUC-KR", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\x40\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\x40\x66\x6f\x78\x0a", 0, b"\xa1\x40\x66\x6f\x78\x0a"),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\xa1\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\x40\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\x40\x66\x6f\x78\x0a", 0, b"\xa1\x40\x66\x6f\x78\x0a"),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\xa1\x40\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x40\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x40\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x40\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.SJIS", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x40\x66\x6f\x78\x0a", 0, b"\x81\x40\x66\x6f\x78\x0a"),
			("ja_JP.SJIS", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x81\x40\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x40\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x40\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x40\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.SJIS", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x40\x66\x6f\x78\x0a", 0, b"\x81\x40\x66\x6f\x78\x0a"),
			("ja_JP.SJIS", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x81\x40\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x20\x2c\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x20\x2c\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x20\x2c\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x20\x2c\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x20\x2c\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x20\x2c\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x28\x2c\x7c\x78\x29\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x28\x2c\x7c\x78\x29\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x28\x2c\x7c\x78\x29\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x3f", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x7b\x30\x2c\x32\x7d", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x20\x2c\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x20\x2c\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x20\x2c\x5d\x2a", b"\x20\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x20\x2c\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x20\x2c\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x20\x2c\x5d\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-wE", b"\x28\x2c\x7c\x78\x29\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x28\x2c\x7c\x78\x29\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x28\x2c\x7c\x78\x29\x2a", b"\x2c\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
		];
		let mut differ = Vec::new();
		let mut ran = 0;
		for (locale, flags, pattern, stdin, code, out) in rows {
			let mut vars = vec![("LC_ALL", *locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			ran += 1;
			let argv =
				[OsStr::new("grep"), OsStr::new(flags), OsStr::new("-e"), OsStr::from_bytes(pattern)];
			let (got_code, got_out, _) =
				crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
			if (got_code, &got_out[..]) != (*code, *out) {
				differ.push(format!(
					"{locale} grep {flags} {} on {}: expected {:?}, got {:?}",
					pattern.escape_ascii(),
					stdin.escape_ascii(),
					(code, out.escape_ascii().to_string()),
					(got_code, got_out.escape_ascii().to_string()),
				));
			}
		}
		assert!(differ.is_empty(), "{} of {ran} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// In a multibyte locale that is not UTF-8, a bracket expression of a pattern
	/// under a word check is read by characters, as GNU grep reads it through the
	/// C library's regex: it holds the characters of more than one byte that the
	/// regex says, by collation (`[a-z]` holds GB18030's fullwidth `Ａ` under
	/// `-i`, and no hanzi), a negated one holds the others (`[^a-z]` the hanzi),
	/// and a step in the matcher asks the library, for each distinct character
	/// it meets, whether the bracket holds it. So `printf 'fox\xb0\xa1\n' | grep
	/// -iwE '[a-z]+'` finds no word, the hanzi being a letter, `printf
	/// '\xb0\xa1fox\n' | grep -wE '[^a-z]+'` finds none either, and `printf
	/// 'fox\xa3\xc1\n' | grep -iwE '[a-z]+'` finds the whole line. A line with no
	/// byte outside ASCII is read by bytes, as before. The rows are the 8 of a
	/// lone `[a-z]+` beside a hanzi, the 8 beside a fullwidth letter (6 of which
	/// the commit before read right), and the 137 of `[^a-z]+` in the five
	/// locales that the release before this change answers as GNU grep 3.11
	/// does and the commit before did not. Regressed: the byte regex held
	/// bytes, so a bracket read a hanzi's bytes as letters and not, and the
	/// edges were read byte by byte, so those rows found a word where GNU grep
	/// finds none (`-vwE` printed nothing where GNU grep prints the line, and
	/// `-cwE` counted 1 for 0).
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_bracket_beside_a_word_is_read_by_its_characters_in_a_multibyte_locale() {
		use std::os::unix::ffi::OsStrExt as _;
		let locpath = std::env::var("LOCPATH").ok();
		let rows: &[(&str, &str, &[u8], &[u8], i32, &[u8])] = &[
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 0, b"\xb0\xa1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 0, b"\x66\x6f\x78\xb0\xa1\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 0, b"\xa3\xc1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 0, b"\x66\x6f\x78\xa3\xc1\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x20\xa3\xc1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xe1\xa3\xe1\x0a", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xe1\xa3\xe1\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xe1\xa3\xe1\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xe1\xa3\xe1\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xe1\xa3\xe1\x0a", 0, b"\xa3\xe1\xa3\xe1\x0a"),
			("zh_CN.GB18030", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 0, b"\x66\x6f\x78\xa1\xa1\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 0, b"\xb0\xa1\x66\x6f\x78\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 0, b"\x66\x6f\x78\xb0\xa1\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 0, b"\xa3\xc1\x66\x6f\x78\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 0, b"\x66\x6f\x78\xa3\xc1\x0a"),
			("ja_JP.EUC-JP", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b"\x30\x0a"),
			("ja_JP.EUC-JP", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 0, b"\x66\x6f\x78\xa1\xa1\x0a"),
			("ko_KR.EUC-KR", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ko_KR.EUC-KR", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 0, b"\xb0\xa1\x66\x6f\x78\x0a"),
			("ko_KR.EUC-KR", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b"\x30\x0a"),
			("ko_KR.EUC-KR", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 0, b"\x66\x6f\x78\xb0\xa1\x0a"),
			("ko_KR.EUC-KR", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("ko_KR.EUC-KR", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ko_KR.EUC-KR", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 0, b"\xa3\xc1\x66\x6f\x78\x0a"),
			("ko_KR.EUC-KR", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b"\x30\x0a"),
			("ko_KR.EUC-KR", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 0, b"\x66\x6f\x78\xa3\xc1\x0a"),
			("ko_KR.EUC-KR", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b"\x30\x0a"),
			("ko_KR.EUC-KR", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 0, b"\x66\x6f\x78\xa1\xa1\x0a"),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa4\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa4\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa4\x40\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa4\x40\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa4\x40\x66\x6f\x78\x0a", 0, b"\xa4\x40\x66\x6f\x78\x0a"),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa4\x40\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa4\x40\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa4\x40\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa4\x40\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa4\x40\x0a", 0, b"\x66\x6f\x78\xa4\x40\x0a"),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xcf\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xcf\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xcf\x66\x6f\x78\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xcf\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xcf\x66\x6f\x78\x0a", 0, b"\xa2\xcf\x66\x6f\x78\x0a"),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa2\xcf\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa2\xcf\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa2\xcf\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa2\xcf\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa2\xcf\x0a", 0, b"\x66\x6f\x78\xa2\xcf\x0a"),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x20\xa2\xcf\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xe9\xa2\xe9\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xe9\xa2\xe9\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xe9\xa2\xe9\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xe9\xa2\xe9\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\xa2\xe9\xa2\xe9\x0a", 0, b"\xa2\xe9\xa2\xe9\x0a"),
			("zh_TW.BIG5", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("zh_TW.BIG5", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b""),
			("zh_TW.BIG5", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 1, b"\x30\x0a"),
			("zh_TW.BIG5", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa1\xa1\x0a", 0, b"\x66\x6f\x78\xa1\xa1\x0a"),
			("ja_JP.SJIS", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x88\xea\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x88\xea\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x88\xea\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x88\xea\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.SJIS", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x88\xea\x66\x6f\x78\x0a", 0, b"\x88\xea\x66\x6f\x78\x0a"),
			("ja_JP.SJIS", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x88\xea\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x88\xea\x0a", 1, b""),
			("ja_JP.SJIS", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x88\xea\x0a", 1, b""),
			("ja_JP.SJIS", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x88\xea\x0a", 1, b"\x30\x0a"),
			("ja_JP.SJIS", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x88\xea\x0a", 0, b"\x66\x6f\x78\x88\xea\x0a"),
			("ja_JP.SJIS", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x82\x60\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x82\x60\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x82\x60\x66\x6f\x78\x0a", 1, b""),
			("ja_JP.SJIS", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x82\x60\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("ja_JP.SJIS", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x82\x60\x66\x6f\x78\x0a", 0, b"\x82\x60\x66\x6f\x78\x0a"),
			("ja_JP.SJIS", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x82\x60\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x82\x60\x0a", 1, b""),
			("ja_JP.SJIS", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x82\x60\x0a", 1, b""),
			("ja_JP.SJIS", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x82\x60\x0a", 1, b"\x30\x0a"),
			("ja_JP.SJIS", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x82\x60\x0a", 0, b"\x66\x6f\x78\x82\x60\x0a"),
			("ja_JP.SJIS", "-wE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x81\x40\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x81\x40\x0a", 1, b""),
			("ja_JP.SJIS", "-owE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x81\x40\x0a", 1, b""),
			("ja_JP.SJIS", "-cwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x81\x40\x0a", 1, b"\x30\x0a"),
			("ja_JP.SJIS", "-vwE", b"\x5b\x5e\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\x81\x40\x0a", 0, b"\x66\x6f\x78\x81\x40\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-iowE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-icwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-ivwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xb0\xa1\x0a", 0, b"\x66\x6f\x78\xb0\xa1\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-iowE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-icwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 1, b"\x30\x0a"),
			("zh_CN.GB18030", "-ivwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xb0\xa1\x66\x6f\x78\x0a", 0, b"\xb0\xa1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-iwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 0, b"\xa3\xc1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-iowE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 0, b"\xa3\xc1\x66\x6f\x78\x0a"),
			("zh_CN.GB18030", "-icwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 0, b"\x31\x0a"),
			("zh_CN.GB18030", "-ivwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\xa3\xc1\x66\x6f\x78\x0a", 1, b""),
			("zh_CN.GB18030", "-iwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 0, b"\x66\x6f\x78\xa3\xc1\x0a"),
			("zh_CN.GB18030", "-iowE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 0, b"\x66\x6f\x78\xa3\xc1\x0a"),
			("zh_CN.GB18030", "-icwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 0, b"\x31\x0a"),
			("zh_CN.GB18030", "-ivwE", b"\x5b\x61\x2d\x7a\x5d\x2b", b"\x66\x6f\x78\xa3\xc1\x0a", 1, b""),
		];
		let mut differ = Vec::new();
		let mut ran = 0;
		for (locale, flags, pattern, stdin, code, out) in rows {
			let mut vars = vec![("LC_ALL", *locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let (mut probe, _) = Host::for_test_async("grep", "", "/");
			for (key, value) in &vars {
				probe.set_test_var(key, value);
			}
			if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			ran += 1;
			let argv =
				[OsStr::new("grep"), OsStr::new(flags), OsStr::new("-e"), OsStr::from_bytes(pattern)];
			let (got_code, got_out, _) =
				crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
			if (got_code, &got_out[..]) != (*code, *out) {
				differ.push(format!(
					"{locale} grep {flags} {} on {}: expected {:?}, got {:?}",
					pattern.escape_ascii(),
					stdin.escape_ascii(),
					(code, out.escape_ascii().to_string()),
					(got_code, got_out.escape_ascii().to_string()),
				));
			}
		}
		assert!(differ.is_empty(), "{} of {ran} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// The member step asks the C library once for each distinct character it
	/// meets and keeps the answers in a cache of the search that stops at
	/// `MEMBER_CACHE_ENTRIES` of them (`MEMBER_CACHE_BYTES` bytes), dropping the
	/// oldest first; an answer dropped is asked again, and the library's cannot
	/// change. A line of the four-byte characters of zh_CN.GB18030 that the
	/// library says `[^a-z]` holds (most of the first 25,200 codes: a letter with
	/// an accent collates between `a` and `z`), more than the cache holds, is
	/// searched by `-wE '[^a-z]+'`: the match is the whole line, the cache is
	/// full and no more, and a second search of the line, which asks again for
	/// the answers dropped, finds the same match and leaves the cache as full.
	/// Regressed: the cache kept every answer, so a text of many characters
	/// grew it without bound.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn the_member_cache_stops_at_its_bound_on_a_text_with_more_characters() {
		use std::os::unix::ffi::OsStrExt as _;
		let locale = "zh_CN.GB18030";
		let mut vars = vec![("LC_ALL", locale)];
		let locpath = std::env::var("LOCPATH").ok();
		if let Some(locpath) = &locpath {
			vars.push(("LOCPATH", locpath.as_str()));
		}
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		for (key, value) in &vars {
			probe.set_test_var(key, value);
		}
		if !matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set) {
			eprintln!("skipping: the {locale} locale is not installed");
			return;
		}
		let Some(table) = crate::locale::ByteLocale::ask(&probe) else {
			eprintln!("skipping: the {locale} locale cannot be asked");
			return;
		};
		let codepoint = crate::locale::collation_is_codepoint(&probe);
		let pattern = b"[^a-z]+".to_vec();
		let reading =
			PatternReading::new(&[pattern], false, false, false, false, codepoint, Some(ByteReading::Locale(table)))
				.with_word(true);
		let compiled = reading.finish("[^a-z]+".to_owned());
		let (patterns, brackets) =
			reading.stepped_patterns(&[compiled]).expect("the bracket is read with a step");
		let Some(ByteReading::Locale(table)) = &reading.bytes else {
			unreachable!("built with the locale");
		};
		let asked = table.bracket_members(&brackets).expect("the library is asked");
		let mut line = Vec::new();
		let mut distinct = 0usize;
		for first in [0x81u8, 0x82] {
			for second in 0x30..=0x39u8 {
				for third in 0x81..=0xFEu8 {
					for fourth in 0x30..=0x39u8 {
						let character = [first, second, third, fourth];
						if asked.holds(0, &character) {
							line.extend_from_slice(&character);
							line.push(b' ');
							distinct += 1;
						}
					}
				}
			}
		}
		line.pop();
		assert!(distinct > crate::locale::MEMBER_CACHE_ENTRIES, "{distinct} characters");
		let words = ByteWords::stepped(&patterns, table, &brackets).expect("the matcher is built");
		for pass in 0..2 {
			assert_eq!(
				words.leftmost_longest(&line, &line, 0),
				Some(grep_matcher::Match::new(0, line.len())),
				"search {pass}"
			);
			let scratch = words.scratch.get();
			assert_eq!(scratch.cache.len(), crate::locale::MEMBER_CACHE_ENTRIES, "search {pass}");
			assert!(scratch.cache.bytes() <= crate::locale::MEMBER_CACHE_BYTES, "search {pass}");
		}
		let mut stdin = line.clone();
		stdin.push(b'\n');
		let argv = [OsStr::new("grep"), OsStr::new("-owE"), OsStr::new("-e"), OsStr::from_bytes(b"[^a-z]+")];
		let (code, out, _) = crate::host::run_extra_bytes(&argv, &stdin, Path::new("/"), &vars).await;
		assert_eq!((code, out), (0, stdin));
	}

	/// Runs each of `rows` (locale, flags, pattern, input, the exit status and
	/// output of GNU grep 3.11) through the shell's grep under that locale, and
	/// names the rows whose answer differs, with the count of rows run. A locale
	/// that is not installed here (`LOCPATH` names the ones built for the tests)
	/// is skipped.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	async fn differing_multibyte_rows(rows: &[(&str, &str, &[u8], &[u8], i32, &[u8])]) -> (Vec<String>, usize) {
		use std::os::unix::ffi::OsStrExt as _;
		let locpath = std::env::var("LOCPATH").ok();
		let mut installed: std::collections::HashMap<&str, bool> = std::collections::HashMap::new();
		let (mut differ, mut ran) = (Vec::new(), 0);
		for (locale, flags, pattern, stdin, code, out) in rows {
			let mut vars = vec![("LC_ALL", *locale)];
			if let Some(locpath) = &locpath {
				vars.push(("LOCPATH", locpath.as_str()));
			}
			let set = *installed.entry(locale).or_insert_with(|| {
				let (mut probe, _) = Host::for_test_async("grep", "", "/");
				for (key, value) in &vars {
					probe.set_test_var(key, value);
				}
				matches!(crate::locale::shell_locale_initialises(&probe), crate::locale::ShellLocale::Set)
			});
			if !set {
				eprintln!("skipping: the {locale} locale is not installed");
				continue;
			}
			ran += 1;
			let argv = [OsStr::new("grep"), OsStr::new(flags), OsStr::new("-e"), OsStr::from_bytes(pattern)];
			let (got_code, got_out, _) = crate::host::run_extra_bytes(&argv, stdin, Path::new("/"), &vars).await;
			if (got_code, got_out.as_slice()) != (*code, *out) {
				differ.push(format!(
					"{locale} grep {flags} {} on {}: expected {:?}, got {:?}",
					pattern.escape_ascii(),
					stdin.escape_ascii(),
					(code, out.escape_ascii().to_string()),
					(got_code, got_out.escape_ascii().to_string()),
				));
			}
		}
		(differ, ran)
	}

	/// In a multibyte locale that is not UTF-8, a bracket expression of a pattern
	/// that holds a character of more than one byte is read by characters under
	/// a word check, as GNU grep reads it through the C library's regex:
	/// `[\xa8\xa1]` holds the one character `\xa8\xa1`, and no byte of it. The
	/// member step asks the library about that character as it asks about a
	/// range, so `printf 'x\xa8\xa1\n' | grep -wE '[\xa8\xa1]'` in zh_CN.GB18030
	/// finds no word, the character having a letter before it, and `printf
	/// '\xa8\xa1\n' | grep -owE '[\xa8\xa1]'` prints the whole character. The rows
	/// are the 302 of the 22,560 family, in the five locales, that the commit
	/// before answered otherwise than GNU grep 3.11 (the release before this
	/// change answers 300 of them as GNU grep does). Regressed: the bracket held
	/// the character's bytes one by one, so a match was the trail byte of a
	/// character, and `-w` found a word where GNU grep finds none.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_bracket_of_non_ascii_members_is_read_by_its_characters_in_a_multibyte_locale() {
		let rows: &[(&str, &str, &[u8], &[u8], i32, &[u8])] = &[
			("ja_JP.EUC-JP", "-iwE", b"[\xa4\xa2]", b"xx\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa4\xa2]", b"x\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa4\xa2]", b"\xa4\xa2x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa4\xa2]", b"\xa4\xa2xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa4\xa2]", b"\xa4\xa2\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa4\xa2]", b"xx\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa4\xa2]", b"x\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa4\xa2]", b"\xa4\xa2x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa4\xa2]", b"\xa4\xa2xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa4\xa2]", b"\xa4\xa2\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa6\xc1]", b"xx\xa6\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa6\xc1]", b"x\xa6\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa6\xc1]", b"\xa6\xc1x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa6\xc1]", b"\xa6\xc1xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\xa6\xc1]", b"\xa6\xc1\xa6\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa6\xc1]", b"xx\xa6\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa6\xc1]", b"x\xa6\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa6\xc1]", b"\xa6\xc1x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa6\xc1]", b"\xa6\xc1xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\xa6\xc1]", b"\xa6\xc1\xa6\xc1\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa6\xf8]", b"xx\x8f\xa6\xf8\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa6\xf8]", b"x\x8f\xa6\xf8\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa6\xf8]", b"\x8f\xa6\xf8x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa6\xf8]", b"\x8f\xa6\xf8xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa6\xf8]", b"\x8f\xa6\xf8\x8f\xa6\xf8\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa6\xf8]", b"xx\x8f\xa6\xf8\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa6\xf8]", b"x\x8f\xa6\xf8\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa6\xf8]", b"\x8f\xa6\xf8x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa6\xf8]", b"\x8f\xa6\xf8xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa6\xf8]", b"\x8f\xa6\xf8\x8f\xa6\xf8\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa9\xc3]", b"xx\x8f\xa9\xc3\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa9\xc3]", b"x\x8f\xa9\xc3\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa9\xc3]", b"\x8f\xa9\xc3x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa9\xc3]", b"\x8f\xa9\xc3xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xa9\xc3]", b"\x8f\xa9\xc3\x8f\xa9\xc3\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa9\xc3]", b"xx\x8f\xa9\xc3\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa9\xc3]", b"x\x8f\xa9\xc3\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa9\xc3]", b"\x8f\xa9\xc3x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa9\xc3]", b"\x8f\xa9\xc3xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xa9\xc3]", b"\x8f\xa9\xc3\x8f\xa9\xc3\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xa2]", b"xx\x8f\xaa\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xa2]", b"x\x8f\xaa\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xa2]", b"\x8f\xaa\xa2x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xa2]", b"\x8f\xaa\xa2xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xa2]", b"\x8f\xaa\xa2\x8f\xaa\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xa2]", b"xx\x8f\xaa\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xa2]", b"x\x8f\xaa\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xa2]", b"\x8f\xaa\xa2x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xa2]", b"\x8f\xaa\xa2xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xa2]", b"\x8f\xaa\xa2\x8f\xaa\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xc4]", b"xx\x8f\xaa\xc4\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xc4]", b"x\x8f\xaa\xc4\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xc4]", b"\x8f\xaa\xc4x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xc4]", b"\x8f\xaa\xc4xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-iwE", b"[\x8f\xaa\xc4]", b"\x8f\xaa\xc4\x8f\xaa\xc4\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xc4]", b"xx\x8f\xaa\xc4\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xc4]", b"x\x8f\xaa\xc4\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xc4]", b"\x8f\xaa\xc4x\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xc4]", b"\x8f\xaa\xc4xx\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"[\x8f\xaa\xc4]", b"\x8f\xaa\xc4\x8f\xaa\xc4\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83@]", b"xx\x83@\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83@]", b"x\x83@\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83@]", b"\x83@x\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83@]", b"\x83@xx\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83@]", b"\x83@\x83@\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83@]", b"xx\x83@\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83@]", b"x\x83@\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83@]", b"\x83@x\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83@]", b"\x83@xx\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83@]", b"\x83@\x83@\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x82\xa0]", b"xx\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x82\xa0]", b"x\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x82\xa0]", b"\x82\xa0x\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x82\xa0]", b"\x82\xa0xx\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x82\xa0]", b"\x82\xa0\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x82\xa0]", b"xx\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x82\xa0]", b"x\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x82\xa0]", b"\x82\xa0x\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x82\xa0]", b"\x82\xa0xx\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x82\xa0]", b"\x82\xa0\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83\x9f]", b"xx\x83\x9f\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83\x9f]", b"x\x83\x9f\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83\x9f]", b"\x83\x9fx\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83\x9f]", b"\x83\x9fxx\x0a", 1, b""),
			("ja_JP.SJIS", "-iwE", b"[\x83\x9f]", b"\x83\x9f\x83\x9f\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83\x9f]", b"xx\x83\x9f\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83\x9f]", b"x\x83\x9f\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83\x9f]", b"\x83\x9fx\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83\x9f]", b"\x83\x9fxx\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"[\x83\x9f]", b"\x83\x9f\x83\x9f\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa5\xc1]", b"xx\xa5\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa5\xc1]", b"x\xa5\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa5\xc1]", b"\xa5\xc1x\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa5\xc1]", b"\xa5\xc1xx\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa5\xc1]", b"\xa5\xc1\xa5\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa5\xc1]", b"xx\xa5\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa5\xc1]", b"x\xa5\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa5\xc1]", b"\xa5\xc1x\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa5\xc1]", b"\xa5\xc1xx\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa5\xc1]", b"\xa5\xc1\xa5\xc1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa8\xa1]", b"xx\xa8\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa8\xa1]", b"x\xa8\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa8\xa1]", b"\xa8\xa1x\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa8\xa1]", b"\xa8\xa1xx\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xa8\xa1]", b"\xa8\xa1\xa8\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa8\xa1]", b"xx\xa8\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa8\xa1]", b"x\xa8\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa8\xa1]", b"\xa8\xa1x\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa8\xa1]", b"\xa8\xa1xx\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xa8\xa1]", b"\xa8\xa1\xa8\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xb0\xa1]", b"xx\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xb0\xa1]", b"x\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xb0\xa1]", b"\xb0\xa1x\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xb0\xa1]", b"\xb0\xa1xx\x0a", 1, b""),
			("ko_KR.EUC-KR", "-iwE", b"[\xb0\xa1]", b"\xb0\xa1\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xb0\xa1]", b"xx\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xb0\xa1]", b"x\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xb0\xa1]", b"\xb0\xa1x\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xb0\xa1]", b"\xb0\xa1xx\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"[\xb0\xa1]", b"\xb0\xa1\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa1]", b"xx\xa8\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa1]", b"x\xa8\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa1]", b"\xa8\xa1x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa1]", b"\xa8\xa1xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa1]", b"\xa8\xa1\xa8\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa2]", b"xx\xa8\xa2\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa2]", b"x\xa8\xa2\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa2]", b"\xa8\xa2x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa2]", b"\xa8\xa2xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa2]", b"\xa8\xa2\xa8\xa2\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa3]", b"xx\xa8\xa3\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa3]", b"x\xa8\xa3\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa3]", b"\xa8\xa3x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa3]", b"\xa8\xa3xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa3]", b"\xa8\xa3\xa8\xa3\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa4]", b"xx\xa8\xa4\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa4]", b"x\xa8\xa4\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa4]", b"\xa8\xa4x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa4]", b"\xa8\xa4xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa4]", b"\xa8\xa4\xa8\xa4\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa5]", b"xx\xa8\xa5\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa5]", b"x\xa8\xa5\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa5]", b"\xa8\xa5x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa5]", b"\xa8\xa5xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa5]", b"\xa8\xa5\xa8\xa5\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa6]", b"xx\xa8\xa6\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa6]", b"x\xa8\xa6\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa6]", b"\xa8\xa6x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa6]", b"\xa8\xa6xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa6]", b"\xa8\xa6\xa8\xa6\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa7]", b"xx\xa8\xa7\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa7]", b"x\xa8\xa7\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa7]", b"\xa8\xa7x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa7]", b"\xa8\xa7xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa7]", b"\xa8\xa7\xa8\xa7\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa8]", b"xx\xa8\xa8\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa8]", b"x\xa8\xa8\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa8]", b"\xa8\xa8x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa8]", b"\xa8\xa8xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa8]", b"\xa8\xa8\xa8\xa8\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa9]", b"xx\xa8\xa9\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa9]", b"x\xa8\xa9\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa9]", b"\xa8\xa9x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa9]", b"\xa8\xa9xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xa9]", b"\xa8\xa9\xa8\xa9\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaa]", b"xx\xa8\xaa\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaa]", b"x\xa8\xaa\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaa]", b"\xa8\xaax\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaa]", b"\xa8\xaaxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaa]", b"\xa8\xaa\xa8\xaa\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xab]", b"xx\xa8\xab\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xab]", b"x\xa8\xab\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xab]", b"\xa8\xabx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xab]", b"\xa8\xabxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xab]", b"\xa8\xab\xa8\xab\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xac]", b"xx\xa8\xac\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xac]", b"x\xa8\xac\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xac]", b"\xa8\xacx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xac]", b"\xa8\xacxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xac]", b"\xa8\xac\xa8\xac\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xad]", b"xx\xa8\xad\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xad]", b"x\xa8\xad\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xad]", b"\xa8\xadx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xad]", b"\xa8\xadxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xad]", b"\xa8\xad\xa8\xad\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xae]", b"xx\xa8\xae\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xae]", b"x\xa8\xae\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xae]", b"\xa8\xaex\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xae]", b"\xa8\xaexx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xae]", b"\xa8\xae\xa8\xae\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaf]", b"xx\xa8\xaf\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaf]", b"x\xa8\xaf\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaf]", b"\xa8\xafx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaf]", b"\xa8\xafxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xaf]", b"\xa8\xaf\xa8\xaf\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb0]", b"xx\xa8\xb0\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb0]", b"x\xa8\xb0\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb0]", b"\xa8\xb0x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb0]", b"\xa8\xb0xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb0]", b"\xa8\xb0\xa8\xb0\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb1]", b"xx\xa8\xb1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb1]", b"x\xa8\xb1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb1]", b"\xa8\xb1x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb1]", b"\xa8\xb1xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb1]", b"\xa8\xb1\xa8\xb1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb2]", b"xx\xa8\xb2\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb2]", b"x\xa8\xb2\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb2]", b"\xa8\xb2x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb2]", b"\xa8\xb2xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb2]", b"\xa8\xb2\xa8\xb2\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb3]", b"xx\xa8\xb3\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb3]", b"x\xa8\xb3\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb3]", b"\xa8\xb3x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb3]", b"\xa8\xb3xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb3]", b"\xa8\xb3\xa8\xb3\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb4]", b"xx\xa8\xb4\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb4]", b"x\xa8\xb4\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb4]", b"\xa8\xb4x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb4]", b"\xa8\xb4xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb4]", b"\xa8\xb4\xa8\xb4\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb5]", b"xx\xa8\xb5\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb5]", b"x\xa8\xb5\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb5]", b"\xa8\xb5x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb5]", b"\xa8\xb5xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb5]", b"\xa8\xb5\xa8\xb5\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb6]", b"xx\xa8\xb6\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb6]", b"x\xa8\xb6\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb6]", b"\xa8\xb6x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb6]", b"\xa8\xb6xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb6]", b"\xa8\xb6\xa8\xb6\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb7]", b"xx\xa8\xb7\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb7]", b"x\xa8\xb7\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb7]", b"\xa8\xb7x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb7]", b"\xa8\xb7xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb7]", b"\xa8\xb7\xa8\xb7\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb8]", b"xx\xa8\xb8\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb8]", b"x\xa8\xb8\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb8]", b"\xa8\xb8x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb8]", b"\xa8\xb8xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb8]", b"\xa8\xb8\xa8\xb8\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb9]", b"xx\xa8\xb9\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb9]", b"x\xa8\xb9\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb9]", b"\xa8\xb9x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb9]", b"\xa8\xb9xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xb9]", b"\xa8\xb9\xa8\xb9\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xba]", b"xx\xa8\xba\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xba]", b"x\xa8\xba\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xba]", b"\xa8\xbax\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xba]", b"\xa8\xbaxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xba]", b"\xa8\xba\xa8\xba\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbb]", b"xx\xa8\xbb\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbb]", b"x\xa8\xbb\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbb]", b"\xa8\xbbx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbb]", b"\xa8\xbbxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbb]", b"\xa8\xbb\xa8\xbb\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbc]", b"xx\xa8\xbc\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbc]", b"x\xa8\xbc\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbc]", b"\xa8\xbcx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbc]", b"\xa8\xbcxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbc]", b"\xa8\xbc\xa8\xbc\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbd]", b"xx\xa8\xbd\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbd]", b"x\xa8\xbd\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbd]", b"\xa8\xbdx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbd]", b"\xa8\xbdxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbd]", b"\xa8\xbd\xa8\xbd\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbe]", b"xx\xa8\xbe\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbe]", b"x\xa8\xbe\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbe]", b"\xa8\xbex\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbe]", b"\xa8\xbexx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbe]", b"\xa8\xbe\xa8\xbe\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbf]", b"xx\xa8\xbf\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbf]", b"x\xa8\xbf\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbf]", b"\xa8\xbfx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbf]", b"\xa8\xbfxx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xbf]", b"\xa8\xbf\xa8\xbf\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xc0]", b"xx\xa8\xc0\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xc0]", b"x\xa8\xc0\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xc0]", b"\xa8\xc0x\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xc0]", b"\xa8\xc0xx\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"[\xa8\xc0]", b"\xa8\xc0\xa8\xc0\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xa3D]", b"xx\xa3D\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xa3D]", b"x\xa3D\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xa3D]", b"\xa3D\xa3D\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xa3D]", b"xx\xa3D\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xa3D]", b"x\xa3D\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xa3D]", b"\xa3D\xa3D\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xb3]", b"xx\xc7\xb3\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xb3]", b"x\xc7\xb3\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xb3]", b"\xc7\xb3x\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xb3]", b"\xc7\xb3xx\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xb3]", b"xx\xc7\xb3\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xb3]", b"x\xc7\xb3\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xb3]", b"\xc7\xb3x\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xb3]", b"\xc7\xb3xx\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xc8]", b"xx\xc7\xc8\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xc8]", b"x\xc7\xc8\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xc8]", b"\xc7\xc8x\x0a", 1, b""),
			("zh_TW.BIG5", "-iwE", b"[\xc7\xc8]", b"\xc7\xc8xx\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xc8]", b"xx\xc7\xc8\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xc8]", b"x\xc7\xc8\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xc8]", b"\xc7\xc8x\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"[\xc7\xc8]", b"\xc7\xc8xx\x0a", 1, b""),
		];
		let (differ, ran) = differing_multibyte_rows(rows).await;
		assert!(differ.is_empty(), "{} of {ran} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// Under `-w` in a multibyte locale that is not UTF-8, a match that was not
	/// shortened chooses the line, though a longer match at the same start ends
	/// inside a character, as GNU grep's regex, which reads characters whole,
	/// has no such match: `printf '\xa1\xa1x\xa1\xa1\xa4\xa2\n' | grep -wE
	/// 'x|x\xa1|x\xa1\xa1'` in ja_JP.EUC-JP finds the line by `x`, between the
	/// ideographic space and `\xa1\xa1\xa4\xa2`'s start. The longer `x\xa1` ends
	/// inside the space and `x\xa1\xa1` fails the edge before a letter, so the
	/// retry took the longest match and refused it, and no line was chosen. The
	/// rows are the 19 of the five locales that GNU grep 3.11 answers by the match
	/// not shortened and the first form of the rule did not (`-o` prints what GNU
	/// grep prints, which is nothing for the line).
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_match_that_is_not_shortened_chooses_the_line_though_a_longer_one_ends_inside_a_character() {
		let rows: &[(&str, &str, &[u8], &[u8], i32, &[u8])] = &[
			("ja_JP.EUC-JP", "-cwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xa4\xa2\x0a", 0, b"1\x0a"),
			("ja_JP.EUC-JP", "-obwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xa4\xa2\x0a", 0, b""),
			("ja_JP.EUC-JP", "-owE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xa4\xa2\x0a", 0, b""),
			("ja_JP.EUC-JP", "-vwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xa4\xa2\x0a", 0, b"\xa1\xa1x\xa1\xa1\xa4\xa2\x0a"),
			("ja_JP.SJIS", "-cwE", b"x|x\x81|x\x81@", b"\x81@x\x81@\x82\xa0\x0a", 0, b"1\x0a"),
			("ja_JP.SJIS", "-vwE", b"x|x\x81|x\x81@", b"\x81@x\x81@\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"x|x\x81|x\x81@", b"\x81@x\x81@\x82\xa0\x0a", 0, b"\x81@x\x81@\x82\xa0\x0a"),
			("ko_KR.EUC-KR", "-cwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 0, b"1\x0a"),
			("ko_KR.EUC-KR", "-obwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 0, b""),
			("ko_KR.EUC-KR", "-owE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 0, b""),
			("ko_KR.EUC-KR", "-vwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 0, b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a"),
			("zh_CN.GB18030", "-cwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 0, b"1\x0a"),
			("zh_CN.GB18030", "-vwE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"x|x\xa1|x\xa1\xa1", b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a", 0, b"\xa1\xa1x\xa1\xa1\xb0\xa1\x0a"),
			("zh_TW.BIG5", "-cwE", b"x|x\xa1|x\xa1@", b"\xa1@x\xa1@\xa4@\x0a", 0, b"1\x0a"),
			("zh_TW.BIG5", "-vwE", b"x|x\xa1|x\xa1@", b"\xa1@x\xa1@\xa4@\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"x|x\xa1|x\xa1@", b"\xa1@x\xa1@\xa4@\x0a", 0, b"\xa1@x\xa1@\xa4@\x0a"),
		];
		let (differ, ran) = differing_multibyte_rows(rows).await;
		assert!(differ.is_empty(), "{} of {ran} differ:\n{}", differ.len(), differ.join("\n"));
	}

	/// In a multibyte locale that is not UTF-8, a character of two bytes is read
	/// by the C library the first time its two bytes are met in a search and from
	/// a table of the pair after, so a line that holds one twice, a word character
	/// or not, reads the same both times: `printf '\xa4\xa2\xa4\xa2fox\n' | grep
	/// -wE fox` in ja_JP.EUC-JP finds nothing, `\xa4\xa2` being a letter, and
	/// `printf '\xa1\xa1\xa1\xa1fox\n'` finds the line, `\xa1\xa1` being none. Each
	/// row is the answer of GNU grep 3.11.
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_character_of_two_bytes_met_again_is_a_word_or_not_as_the_first_time() {
		let rows: &[(&str, &str, &[u8], &[u8], i32, &[u8])] = &[
			("ja_JP.EUC-JP", "-wE", b"fox", b"\xa1\xa1\xa1\xa1fox\x0a", 0, b"\xa1\xa1\xa1\xa1fox\x0a"),
			("ja_JP.EUC-JP", "-wE", b"fox", b"\xa4\xa2\xa4\xa2fox\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"fox", b"fox\xa4\xa2\xa4\xa2\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"fox", b"fox\xa1\xa1\xa1\xa1\x0a", 0, b"fox\xa1\xa1\xa1\xa1\x0a"),
			("ja_JP.EUC-JP", "-wE", b"fox", b"\xa1\xa1\xa4\xa2fox\x0a", 1, b""),
			("ja_JP.EUC-JP", "-wE", b"fox", b"\xa4\xa2\xa1\xa1fox\x0a", 0, b"\xa4\xa2\xa1\xa1fox\x0a"),
			("zh_CN.GB18030", "-wE", b"fox", b"\xa1\xa1\xa1\xa1fox\x0a", 0, b"\xa1\xa1\xa1\xa1fox\x0a"),
			("zh_CN.GB18030", "-wE", b"fox", b"\xb0\xa1\xb0\xa1fox\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"fox", b"fox\xb0\xa1\xb0\xa1\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"fox", b"fox\xa1\xa1\xa1\xa1\x0a", 0, b"fox\xa1\xa1\xa1\xa1\x0a"),
			("zh_CN.GB18030", "-wE", b"fox", b"\xa1\xa1\xb0\xa1fox\x0a", 1, b""),
			("zh_CN.GB18030", "-wE", b"fox", b"\xb0\xa1\xa1\xa1fox\x0a", 0, b"\xb0\xa1\xa1\xa1fox\x0a"),
			("ko_KR.EUC-KR", "-wE", b"fox", b"\xa1\xa1\xa1\xa1fox\x0a", 0, b"\xa1\xa1\xa1\xa1fox\x0a"),
			("ko_KR.EUC-KR", "-wE", b"fox", b"\xb0\xa1\xb0\xa1fox\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"fox", b"fox\xb0\xa1\xb0\xa1\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"fox", b"fox\xa1\xa1\xa1\xa1\x0a", 0, b"fox\xa1\xa1\xa1\xa1\x0a"),
			("ko_KR.EUC-KR", "-wE", b"fox", b"\xa1\xa1\xb0\xa1fox\x0a", 1, b""),
			("ko_KR.EUC-KR", "-wE", b"fox", b"\xb0\xa1\xa1\xa1fox\x0a", 0, b"\xb0\xa1\xa1\xa1fox\x0a"),
			("zh_TW.BIG5", "-wE", b"fox", b"\xa1@\xa1@fox\x0a", 0, b"\xa1@\xa1@fox\x0a"),
			("zh_TW.BIG5", "-wE", b"fox", b"\xa4@\xa4@fox\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"fox", b"fox\xa4@\xa4@\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"fox", b"fox\xa1@\xa1@\x0a", 0, b"fox\xa1@\xa1@\x0a"),
			("zh_TW.BIG5", "-wE", b"fox", b"\xa1@\xa4@fox\x0a", 1, b""),
			("zh_TW.BIG5", "-wE", b"fox", b"\xa4@\xa1@fox\x0a", 0, b"\xa4@\xa1@fox\x0a"),
			("ja_JP.SJIS", "-wE", b"fox", b"\x81@\x81@fox\x0a", 0, b"\x81@\x81@fox\x0a"),
			("ja_JP.SJIS", "-wE", b"fox", b"\x82\xa0\x82\xa0fox\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"fox", b"fox\x82\xa0\x82\xa0\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"fox", b"fox\x81@\x81@\x0a", 0, b"fox\x81@\x81@\x0a"),
			("ja_JP.SJIS", "-wE", b"fox", b"\x81@\x82\xa0fox\x0a", 1, b""),
			("ja_JP.SJIS", "-wE", b"fox", b"\x82\xa0\x81@fox\x0a", 0, b"\x82\xa0\x81@fox\x0a"),
		];
		let (differ, ran) = differing_multibyte_rows(rows).await;
		assert!(differ.is_empty(), "{} of {ran} differ:\n{}", differ.len(), differ.join("\n"));
	}

}
