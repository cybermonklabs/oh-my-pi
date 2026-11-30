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
use rustc_hash::{FxHashMap, FxHashSet};
use crate::bre;
use crate::host::{AsyncUtility, Host, StdoutFile};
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
	whole: bool,
) -> Result<(RegexMatcher, Option<Vec<String>>), String> {
	debug_assert_eq!(patterns.len(), fallbacks.len());
	let refused =
		|error: &grep_regex::Error| too_big == TooBig::Refused && exceeds_size_limit(error);
	let error = match builder.build_many(&whole_records(patterns, whole)) {
		Ok(matcher) => return Ok((matcher, None)),
		Err(error) if refused(&error) => return Err(error.to_string()),
		Err(error) => error,
	};
	let sanitized: Vec<String> = patterns
		.iter()
		.zip(fallbacks.iter())
		.map(|(pattern, fallback)| {
			let pattern = pattern.as_ref();
			match builder.build(&whole_record(pattern, whole)) {
				Ok(_) => Ok(pattern.to_owned()),
				Err(error) if refused(&error) => Err(error.to_string()),
				Err(_) => Ok(reading.finish(regex::escape(fallback.as_ref()))),
			}
		})
		.collect::<Result<_, _>>()?;
	builder
		.build_many(&whole_records(&sanitized, whole))
		.map(|matcher| (matcher, Some(sanitized)))
		.map_err(|_| error.to_string())
}

/// `pattern`, in the `regex` crate's syntax, matched against the whole of a
/// record: under `-z` and `-x` a record may hold newlines, which the matcher's
/// own `-x` reads as ends of lines, so the pattern is written between anchors
/// that hold at the ends of the record alone. `pattern` where `whole` is not set.
fn whole_record(pattern: &str, whole: bool) -> String {
	if whole { format!("^(?:{pattern})$") } else { pattern.to_owned() }
}

/// Each of `patterns` as [`whole_record`] writes it.
fn whole_records<P: AsRef<str>>(patterns: &[P], whole: bool) -> Vec<String> {
	patterns.iter().map(|pattern| whole_record(pattern.as_ref(), whole)).collect()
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
/// search that holds no back-reference is built with the ASCII classes, as
/// before; those that hold one keep glibc's ([`split_back_references`]).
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

/// The start of the name that [`IntervalReading`] gives the group that is the
/// operand of an interval with optional turns (`\(a\)\{1,2\}`), for
/// [`Backrefs`]; a number follows it, to keep each name apart.
const OPTIONAL_TURNS: &str = "optional_turns";

/// The name of the groups [`name_back_references`] writes: `backref1_0` for
/// the first `\1`.
const BACKREF_GROUP: &str = "backref";

/// The start of the name of the empty groups that [`IntervalReading`] writes
/// after a loop that GNU grep takes whole, giving none of it back, for
/// [`Backrefs`]: a path ends at such a group where the loop could take one
/// more character. A number follows it, to keep each apart.
const POSSESSIVE: &str = "possessive";

/// The start of the name of the empty group that [`IntervalReading`] writes after
/// a bounded loop whose group a back-reference reads: where the loop ends, the
/// group holds its last turn, the character before. The number of the group
/// follows.
const LAST_TURN: &str = "lastturn";

/// The most turns a bounded loop may have where [`IntervalReading`] reads it
/// without giving back what it took.
const POSSESSIVE_TURNS: usize = 16;

/// A pattern as [`name_back_references`] writes it, and what [`Backrefs`]
/// reads besides it.
struct Named {
	pattern: String,
	/// For each [`POSSESSIVE`] group, by its number, the single characters its
	/// loop takes, as an expression.
	loops:   Vec<String>,
	/// How the search of the pattern starts, where [`IntervalReading`] reads it so.
	first:   Option<FirstStart>,
}

impl Named {
	/// The pattern and what goes with it, read as `reading` reads the bytes of
	/// a pattern (see [`PatternReading::finish`]).
	fn read(self, reading: &PatternReading) -> Self {
		Self {
			pattern: reading.finish(self.pattern),
			loops:   self.loops.into_iter().map(|chars| reading.finish(chars)).collect(),
			first:   self.first.map(|first| match first {
				FirstStart::Always => FirstStart::Always,
				FirstStart::Branch { cut, empty_core, others, span } => FirstStart::Branch {
					cut: reading.finish(cut),
					empty_core: reading.finish(empty_core),
					others: reading.finish(others),
					span,
				},
				FirstStart::Candidate { loose, empty_core } => FirstStart::Candidate {
					loose:      reading.finish(loose),
					empty_core: reading.finish(empty_core),
				},
			}),
		}
	}
}

/// How GNU grep 3.11 starts a search that [`IntervalReading`] cut.
enum FirstStart {
	/// The pattern can match the empty text: it is tried at the first start.
	Always,
	/// The pattern is tried where its first candidate starts: the first start
	/// where `loose`, the pattern as written, each back-reference matching any
	/// text, matches. If it does not match there, and the pattern with its
	/// interval and the back-references to it matching the empty text (`empty_core`,
	/// the rest of the pattern) does, it is not tried again.
	Candidate { loose: String, empty_core: String },
	/// The pattern is an alternation with one branch that holds the interval. The
	/// branch is tried as [`Self::Candidate`] tries a pattern (`cut`, the branch with
	/// the interval cut, and `empty_core`), beside the others (`others`, as written,
	/// joined): where the branch finds no match and `empty_core` matches, GNU grep
	/// 3.11 ends the search, whatever the others match there or further on.
	Branch { cut: String, empty_core: String, others: String, span: (usize, usize) },
}

/// `pattern`, a translation in the `regex` crate's syntax, with each
/// back-reference `\1`-`\9` written as a group named for it that holds a NUL
/// byte, which the `regex` crate's syntax tree keeps: the first `\1` is
/// `(?P<backref1_0>\x00)`. [`Backrefs`] reads such a group as the
/// back-reference, never as the byte; the byte is there because the syntax
/// tree repeats an empty group at most once, so that `\1\{2\}` would read as
/// `\1`. A back-reference to a group that GNU grep gives no text, as
/// [`IntervalReading`] finds, is written `(?:\b\B)`, which matches nothing.
fn name_back_references(pattern: &str) -> Named {
	use std::fmt::Write as _;

	let mut written = String::with_capacity(pattern.len() + 24);
	let mut chars = pattern.chars();
	let mut count = 0;
	// The groups the back-references name: bit `n` for group `n`.
	let mut named = 0u16;
	while let Some(c) = chars.next() {
		if c != '\\' {
			written.push(c);
			continue;
		}
		match chars.next() {
			Some(digit @ '1'..='9') => {
				let _ = write!(written, r"(?P<{BACKREF_GROUP}{digit}_{count}>\x00)");
				count += 1;
				named |= 1 << (u32::from(digit) - u32::from('0'));
			},
			Some(next) => {
				written.push(c);
				written.push(next);
			},
			None => written.push(c),
		}
	}
	IntervalReading::apply(written, named)
}

/// How GNU grep 3.11 reads a back-reference to a group under an interval
/// `{n,m}`, which it reads as `n` copies of the group, or `m` where `n` is 0
/// (`{0,1}`, `{1,m}` and `{0,}` read as the plain `?`, `{1}` and `*`).
/// Measured against it, where there are two copies or more:
///
/// - Where the operand is of a fixed width in characters, a back-reference to
///   a group in it matches the text of the last copy, and `{0,m}` takes all
///   `m` copies: `\(a\)\{0,2\}\1` needs `aaa`, not `aa`. The first reading is
///   the plain one; the second writes `{0,m}` as `{m}`.
/// - Where the operand is of a fixed width but for empty alternatives
///   (`a?`, `a{0,1}`, `a|`, `a||`), every copy is a text of that width, as if
///   the empty alternatives were not written: `\(a\?\)\{2\}\1` needs `aaa`,
///   not `aa`, and so does `\(a\|\|\)\{2\}\1`. A `?` that encloses a group a
///   back-reference names is not cut: `\(\(a\)\?\)\{2\}\2` reads as it is
///   written, and matches `aa`; but where a back-reference names a group that
///   holds the `?` too (`\(\(a\)\?\)\{2\}\1\2`), the `?` is cut.
/// - Where the operand cannot be empty but varies in width (`ab*`, `a*b`,
///   `a\|bb`, `a\{1,2\}`, `a.\?`), every copy but the last takes each loop of
///   one character whole, giving none of it back (`\(a\{1,2\}\)\{2\}\1`
///   counts `0` on `aabaaab`, where the first copy takes `aa` and the second
///   cannot begin at the `b`), and the last copy is read as the plain regex
///   reads it; the back-reference matches the last copy's text. The copies
///   but the last are written before the group, without capturing, with an
///   empty group, [`POSSESSIVE`], after each such loop. A loop of more than
///   one character (`\(ab\)*`, `\(aa\)\?`) is read as the plain regex reads
///   it.
/// - Where the operand can be empty and varies in width (`a*`, `a*b*`, an
///   empty group), or cannot be read so (a back-reference in it), a
///   back-reference to a group in it matches nothing, and is written as an
///   expression that matches nothing.
/// - Where a loop (a repetition with no most of an operand that can be empty,
///   as `\(a*\)*` or `\(a\?\)*`) sits inside a group or another repetition,
///   GNU grep matches only text the loop's turns do not leave empty, which
///   a search cannot tell: a back-reference to any group of the outermost one
///   is written as an expression that matches nothing (`\(\(a*\)*\)*\1b`
///   matches nothing on `b`). A loop that is not inside one reads plain. That
///   is wider than GNU grep's own loss, for the reading silences every
///   back-reference to a group of the outermost group or repetition whether
///   or not the loop takes a turn: `\(\(a*\)*b\)\1c` on `bbc` counts `1` in
///   GNU grep (the loop takes none) and `0` here.
struct IntervalReading {
	/// The groups a back-reference names: bit `n` for group `n`.
	named: u16,
	/// The capture groups met so far, not counting those that stand for a
	/// back-reference.
	groups: usize,
	/// The groups whose back-references match nothing.
	silent: u16,
	/// Each back-reference met: where it is written and the group it names.
	references: Vec<(ast::Span, usize)>,
	/// Each `{0,m}` to write `{m}`: where it is written, and `m`.
	rewrites: Vec<(ast::Span, usize)>,
	/// Each empty alternative with its `|`, and each `?` or `{0,1}`, to take
	/// away.
	deletions: Vec<ast::Span>,
	/// Each `?` or `{0,1}` whose operand holds a group a back-reference names,
	/// where it is written.
	enclosing: Vec<ast::Span>,
	/// Each capture group a back-reference names, where it is written.
	named_groups: Vec<ast::Span>,
	/// The same, with the number of each group.
	read_groups: Vec<(ast::Span, usize)>,
	/// The pattern, as [`name_back_references`] wrote it.
	source: String,
	/// Each text to write in the place of a span.
	writes: Vec<(ast::Span, String)>,
	/// Where each [`POSSESSIVE`] group stands, the characters its loop takes.
	loops: Vec<String>,
	/// The `(` of each group that is the operand of an interval with optional
	/// turns.
	optional_turns: Vec<ast::Span>,
	/// Whether a `?` that encloses a named group was cut away.
	around: bool,
	/// Each interval an empty alternative or a `?` was cut from.
	cores: Vec<Core>,
	/// The loops of one character that stand, one after the other, just before
	/// the part being read.
	before: Vec<ast::Repetition>,
	/// How many groups and repetitions enclose the part being read.
	depth: usize,
	/// Whether a loop inside a group or repetition was met since the outermost
	/// of them began.
	nested_loop: bool,
}

/// An interval that [`IntervalReading`] cut an empty alternative or a `?` from.
struct Core {
	span:   ast::Span,
	/// The groups a back-reference names that it holds.
	named:  u16,
	/// The capture groups before it.
	groups: usize,
}

impl IntervalReading {
	/// `pattern`, as [`name_back_references`] wrote it, read as GNU grep reads
	/// its back-references to groups under an interval.
	fn apply(mut pattern: String, named: u16) -> Named {
		let Ok(tree) = ast::parse::Parser::new().parse(&pattern) else {
			return Named { pattern, loops: Vec::new(), first: None };
		};
		let mut reading = Self {
			named,
			groups: 0,
			silent: 0,
			references: Vec::new(),
			rewrites: Vec::new(),
			deletions: Vec::new(),
			enclosing: Vec::new(),
			named_groups: Vec::new(),
			read_groups: Vec::new(),
			source: pattern.clone(),
			writes: Vec::new(),
			loops: Vec::new(),
			optional_turns: Vec::new(),
			around: false,
			cores: Vec::new(),
			before: Vec::new(),
			depth: 0,
			nested_loop: false,
		};
		reading.walk(&tree);
		let first = reading.first(&tree);
		let mut edits: Vec<(ast::Span, String)> = Vec::new();
		// A loop that is written whole (`possess_before`) takes the place of what it holds.
		let inside = |span: &ast::Span| {
			reading.writes.iter().any(|(whole, _)| {
				whole != span && whole.start.offset <= span.start.offset && span.end.offset <= whole.end.offset
			})
		};
		for &(span, copies) in reading.rewrites.iter().filter(|(span, _)| !inside(span)) {
			let text = &pattern[span.start.offset..span.end.offset];
			if text.starts_with('{') && text.ends_with('}') {
				edits.push((span, format!("{{{copies}}}")));
			}
		}
		edits.extend(reading.deletions.iter().filter(|span| !inside(span)).map(|&span| (span, String::new())));
		edits.extend(reading.writes.iter().cloned());
		for (index, &span) in reading.optional_turns.iter().enumerate() {
			if !inside(&span) && pattern[span.start.offset..span.end.offset] == *"(" {
				edits.push((span, format!("(?P<{OPTIONAL_TURNS}{index}>")));
			}
		}
		for &(span, group) in &reading.references {
			if reading.silent & (1 << group) != 0 {
				edits.push((span, r"(?:\b\B)".to_owned()));
			}
		}
		// The last place first, and a text that is only inserted after the one
		// written in place of what starts there.
		edits.sort_by_key(|(span, _)| {
			(std::cmp::Reverse(span.start.offset), span.start.offset == span.end.offset)
		});
		edits.dedup();
		let mut first = first;
		if let Some(FirstStart::Branch { cut, span: (lo, hi), .. }) = &mut first {
			if edits.iter().all(|(span, _)| span.start.offset >= *lo && span.end.offset <= *hi) {
				let mut text = pattern[*lo..*hi].to_owned();
				for (span, edit) in &edits {
					text.replace_range(span.start.offset - *lo..span.end.offset - *lo, edit);
				}
				*cut = text;
			} else {
				first = None;
			}
		}
		for (span, text) in edits {
			pattern.replace_range(span.start.offset..span.end.offset, &text);
		}
		Named { pattern, loops: reading.loops, first }
	}

	/// How GNU grep tries the pattern, where it cut an empty alternative or a `?`
	/// (not one around a group a back-reference names) from it. It tries a pattern
	/// where its first candidate starts: where the pattern as written, each
	/// back-reference matching any text, first matches. A pattern that can match
	/// the empty text has its first candidate at the first start. Otherwise the
	/// search is read so only where the interval is all that stands before the
	/// rest of the pattern (a repetition that can match the empty text may, and
	/// the start of a line or of a word), no back-reference after it names a group
	/// outside it, and the rest holds no start of a word.
	fn first(&self, tree: &Ast) -> Option<FirstStart> {
		if self.deletions.is_empty() || self.around {
			return None;
		}
		let empty = width(tree).0 == 0 && !holds_end_assertion(tree);
		let [core] = self.cores.as_slice() else {
			return empty.then_some(FirstStart::Always);
		};
		if let Ast::Alternation(alternation) = tree {
			return self.branch(alternation, core).or_else(|| empty.then_some(FirstStart::Always));
		}
		if empty {
			return Some(FirstStart::Always);
		}
		let empty_core = self.empty_core(tree, core)?;
		Some(FirstStart::Candidate { loose: self.source.clone(), empty_core })
	}

	/// How GNU grep tries an alternation `alternation` whose branch holds `core`: see
	/// [`FirstStart::Branch`]. A branch before the interval's that holds a group
	/// is not read, for the numbers of the groups would change.
	fn branch(&self, alternation: &ast::Alternation, core: &Core) -> Option<FirstStart> {
		let branches = &alternation.asts;
		let index = branches.iter().position(|branch| {
			branch.span().start.offset <= core.span.start.offset
				&& core.span.end.offset <= branch.span().end.offset
		})?;
		if branches[..index].iter().any(|branch| first_capture_group(branch).is_some()) {
			return None;
		}
		let branch = &branches[index];
		// Where the branch can be empty, and another holds no assertion, the pattern is tried
		// at the first start, where GNU grep takes the empty match or the other branch's
		// (`\(a\|\)\{2\}\1\|z*` counts `1` on every line, `\(a\|\)\{2\}\1\|\(z\)` on `z`).
		if width(branch).0 == 0
			&& branches
				.iter()
				.enumerate()
				.any(|(at, other)| at != index && !holds_assertion(other, |_| true))
		{
			return None;
		}
		let empty_core = self.empty_core(branch, core)?;
		let groups = capture_groups(branch);
		let text = |branch: &Ast| &self.source[branch.span().start.offset..branch.span().end.offset];
		let mut others = Vec::new();
		for (at, other) in branches.iter().enumerate().filter(|&(at, _)| at != index) {
			others.push(if at > index {
				renumber_back_references(text(other), groups)?
			} else {
				text(other).to_owned()
			});
		}
		Some(FirstStart::Branch {
			cut: String::new(),
			empty_core,
			others: others.join("|"),
			span: (branch.span().start.offset, branch.span().end.offset),
		})
	}

	/// What the branch `tree` that holds `core` leaves where its interval and the
	/// back-references to it match the empty text, if it is read: the rest of the
	/// pattern after the interval, and what stands before it that can only be an
	/// assertion.
	fn empty_core(&self, tree: &Ast, core: &Core) -> Option<String> {
		let branch = tree;
		let end = branch.span().end.offset;
		let parts: Vec<&Ast> = match branch {
			Ast::Concat(concat) => concat.asts.iter().collect(),
			branch => vec![branch],
		};
		let at = parts.iter().position(|part| *part.span() == core.span)?;
		// What stands before the interval can be empty, and holds no assertion but those
		// of the start of a line or a word; what stands after it holds no start of a
		// word.
		let starts = |part: &Ast| {
			matches!(
				part,
				Ast::Assertion(assertion) if matches!(
					assertion.kind,
					ast::AssertionKind::StartLine
						| ast::AssertionKind::StartText
						| ast::AssertionKind::WordBoundaryStartAngle
				)
			)
		};
		if core.groups != 0
			|| parts[..at]
				.iter()
				.any(|part| !starts(part) && (width(part).0 != 0 || holds_assertion(part, |_| true)))
			|| parts[at + 1..].iter().any(|part| holds_word_start(part))
		{
			return None;
		}
		// A back-reference that stands after a group that follows the interval is read as it
		// was: GNU grep tries the pattern past the first candidate.
		let group = parts[at + 1..].iter().filter_map(|part| first_capture_group(part)).min();
		if group.is_some_and(|group| {
			self.references.iter().any(|(span, _)| span.start.offset > group && span.end.offset <= end)
		}) {
			return None;
		}
		// The back-references after the interval name groups in it; written as empty
		// groups, they match the empty text.
		let base = core.span.end.offset;
		let mut empty_core = self.source[base..end].to_owned();
		let mut references = self
			.references
			.iter()
			.filter(|(span, _)| span.start.offset >= base && span.end.offset <= end);
		if !references.clone().all(|&(_, group)| core.named & (1 << group) != 0) {
			return None;
		}
		let mut spans: Vec<ast::Span> = references.by_ref().map(|&(span, _)| span).collect();
		spans.sort_by_key(|span| std::cmp::Reverse(span.start.offset));
		for span in spans {
			empty_core.replace_range(span.start.offset - base..span.end.offset - base, "(?:)");
		}
		let assertions: String = parts[..at]
			.iter()
			.filter(|part| starts(part))
			.map(|part| &self.source[part.span().start.offset..part.span().end.offset])
			.collect();
		Some(assertions + &empty_core)
	}

	/// Writes each loop of one character in `before`, which stands just before an
	/// interval, as taking its whole run: GNU grep gives none of it back. A bounded
	/// loop of a group that a back-reference reads holds the group's last turn where
	/// it ends ([`LAST_TURN`]); under `{0,m}` such a loop, and one that holds another
	/// group that is read, stay as written ([`render_loop`]).
	fn possess_before(&mut self, before: &[ast::Repetition]) {
		for looped in before {
			if self.writes.iter().any(|(span, _)| *span == looped.span) {
				continue;
			}
			let loops = self.loops.len();
			match render_loop(&self.source, looped, true, &self.read_groups, &mut self.loops) {
				Some(text) => self.writes.push((looped.span, text)),
				None => self.loops.truncate(loops),
			}
		}
	}

	/// Reads the interval `repetition`, whose operand cannot be empty and varies
	/// in width, as every copy but the last taking each loop of one character
	/// whole: `Some(true)` where it wrote the copies, `Some(false)` where the
	/// operand holds no such loop (the interval is read as for a fixed width),
	/// and `None` where it cannot be read so.
	fn possessive_copies(
		&mut self,
		repetition: &ast::Repetition,
		least: usize,
		most: Option<usize>,
	) -> Option<bool> {
		let loops = self.loops.len();
		let Some(copy) = render_copy(&self.source, &repetition.ast, false, &[], &mut self.loops) else {
			self.loops.truncate(loops);
			return None;
		};
		if self.loops.len() == loops {
			return Some(false);
		}
		// `{0,m}` is read as `{m}`.
		let (least, most) = if least == 0 { (most?, most) } else { (least, most) };
		let count = match most {
			Some(most) if most == least => format!("{{{}}}", least - 1),
			Some(most) => format!("{{{},{}}}", least - 1, most - 1),
			None => format!("{{{},}}", least - 1),
		};
		let start = repetition.span.start;
		self.writes.push((ast::Span::new(start, start), copy + &count));
		self.writes.push((repetition.op.span, String::new()));
		Some(true)
	}

	/// Reads `tree`, giving the groups a back-reference names that it holds.
	fn walk(&mut self, tree: &Ast) -> u16 {
		let before = std::mem::take(&mut self.before);
		match tree {
			Ast::Group(group) => self.group(group, before),
			Ast::Repetition(repetition) => self.repetition(repetition, &before),
			Ast::Concat(concat) => {
				let mut named = 0;
				let mut before = before;
				for part in &concat.asts {
					self.before.clone_from(&before);
					named |= self.walk(part);
					before = match loop_of_chars(&self.source, part) {
						Some(looped) => {
							before.push(looped);
							before
						},
						None => Vec::new(),
					};
				}
				named
			},
			Ast::Alternation(alternation) => {
				alternation.asts.iter().fold(0, |named, branch| named | self.walk(branch))
			},
			_ => 0,
		}
	}

	fn group(&mut self, group: &ast::Group, before: Vec<ast::Repetition>) -> u16 {
		if is_back_reference(group) {
			if let ast::GroupKind::CaptureName { name, .. } = &group.kind
				&& let Some(number) = back_reference_number(&name.name)
			{
				self.references.push((group.span, number));
			}
			return 0;
		}
		let number = if matches!(group.kind, ast::GroupKind::NonCapturing(_)) {
			None
		} else {
			self.groups += 1;
			Some(self.groups)
		};
		self.before = before;
		let outermost = self.depth == 0;
		self.depth += 1;
		let mut named = self.walk(&group.ast);
		self.depth -= 1;
		if let Some(number) = number.filter(|&number| number <= 9 && self.named & (1 << number) != 0)
		{
			named |= 1 << number;
			self.named_groups.push(group.span);
			self.read_groups.push((group.span, number));
		}
		self.end_nesting(outermost, named);
		named
	}

	fn repetition(&mut self, repetition: &ast::Repetition, before: &[ast::Repetition]) -> u16 {
		let groups = self.groups;
		let outermost = self.depth == 0;
		let nested_loop = self.depth > 0 && is_loop(&repetition.ast, &repetition.op.kind);
		self.depth += 1;
		let named = self.walk(&repetition.ast);
		self.depth -= 1;
		if named != 0 && is_optional(&repetition.op.kind) {
			self.enclosing.push(repetition.span);
		}
		self.nested_loop |= nested_loop;
		self.interval(repetition, named, before, groups);
		self.end_nesting(outermost, named);
		named
	}

	/// Where the group or repetition that ends is the outermost one and held a
	/// loop inside another, its groups' back-references match nothing.
	fn end_nesting(&mut self, outermost: bool, named: u16) {
		if outermost && std::mem::take(&mut self.nested_loop) {
			self.silent |= named;
		}
	}

	/// Reads `repetition`, whose operand holds the groups `named`, as an
	/// interval.
	fn interval(
		&mut self,
		repetition: &ast::Repetition,
		named: u16,
		before: &[ast::Repetition],
		groups: usize,
	) {
		let ast::RepetitionKind::Range(_) = repetition.op.kind else {
			return;
		};
		let (least, most) = repetition_counts(&repetition.op.kind);
		if named != 0
			&& most.is_some_and(|most| most > least)
			&& let Ast::Group(group) = &*repetition.ast
			&& matches!(group.kind, ast::GroupKind::CaptureIndex(_))
		{
			let start = group.span.start;
			let end = ast::Position { offset: start.offset + 1, ..start };
			self.optional_turns.push(ast::Span::new(start, end));
		}
		let copies = if least > 0 { least } else { most.unwrap_or(1) };
		if named == 0 || copies < 2 {
			return;
		}
		// GNU grep 3.11 answers an interval with no most over an operand that starts with
		// what its own loop also takes (`\(\(a\|b\)b*\)\{2,\}\1`) in a way no reading here
		// reproduces; the back-reference matches nothing, as the release this series builds
		// on answers.
		if most.is_none() && starts_with_its_loop(&self.source, &repetition.ast) {
			self.silent |= named;
			return;
		}
		// GNU grep 3.11 answers an interval over an operand that holds a `?` around a group a
		// back-reference names, with no named group above it, as the plain regex does:
		// `\(a\(b\)\?\)\{2\}\2` and `\(\(a\?\)\?\)\{2\}\2` count `1` on `abab` and on `aa`.
		// Where the operand cannot be empty, not under `{0,m}`: `\(a\(b\)\?\)\{0,2\}\2` counts
		// `0` on `abb`.
		let (narrowest, widest) = width(&repetition.ast);
		if (narrowest == 0 || least > 0)
			&& holds_enclosing_optional(&repetition.ast, &self.enclosing, &self.named_groups, false)
		{
			return;
		}
		self.possess_before(before);
		if narrowest > 0
			&& widest != Some(narrowest)
			&& let Some(possessive) = self.possessive_copies(repetition, least, most)
		{
			if possessive {
				return;
			}
		} else if narrowest == 0 || widest != Some(narrowest) {
			let cut = without_empty_alternative(
				&repetition.ast,
				&self.enclosing,
				&self.named_groups,
				false,
			);
			match cut {
				Cut::Away(deletions) => {
					self.deletions.extend(deletions);
					self.cores.push(Core { span: repetition.span, named, groups });
				},
				Cut::AwayAround(deletions) => {
					self.deletions.extend(deletions);
					self.around = true;
				},
				Cut::Silent => {
					self.silent |= named;
					return;
				},
				// The interval is left unread.
				Cut::Plain => return,
			}
		}
		if least == 0 {
			self.rewrites.push((repetition.op.span, copies));
		}
	}
}

/// Whether the operand `tree` is a text that starts with a single character that
/// its own loop of zero turns or more takes as well (`\(a\|b\)b*`, `[ab]b*`).
fn starts_with_its_loop(source: &str, tree: &Ast) -> bool {
	fn chars(hir: &Hir) -> Option<hir::ClassUnicode> {
		match hir.kind() {
			HirKind::Literal(literal) => {
				let text = std::str::from_utf8(&literal.0).ok()?;
				let mut chars = text.chars();
				let c = chars.next().filter(|_| chars.next().is_none())?;
				Some(hir::ClassUnicode::new([hir::ClassUnicodeRange::new(c, c)]))
			},
			HirKind::Class(hir::Class::Unicode(class)) => Some(class.clone()),
			HirKind::Capture(capture) => chars(&capture.sub),
			HirKind::Alternation(branches) => {
				let mut union = hir::ClassUnicode::empty();
				for branch in branches {
					union.union(&chars(branch)?);
				}
				Some(union)
			},
			_ => None,
		}
	}
	let parse = |part: &Ast| {
		let span = part.span();
		regex_syntax::Parser::new().parse(&source[span.start.offset..span.end.offset]).ok()
	};
	let tree = match tree {
		Ast::Group(group) => &*group.ast,
		tree => tree,
	};
	let Ast::Concat(concat) = tree else {
		return false;
	};
	let Some(first) = concat.asts.first().and_then(parse).as_ref().and_then(chars) else {
		return false;
	};
	concat.asts[1..].iter().any(|part| {
		let Ast::Repetition(repetition) = part else {
			return false;
		};
		if !matches!(repetition.op.kind, ast::RepetitionKind::ZeroOrMore) {
			return false;
		}
		let mut shared = first.clone();
		parse(&repetition.ast)
			.as_ref()
			.and_then(chars)
			.is_some_and(|looped| {
				shared.intersect(&looped);
				!shared.ranges().is_empty()
			})
	})
}

/// `tree` of `source` written as a copy of an interval's operand that is not
/// the last: its groups do not capture (`capture`: the first of each does) and
/// each loop of one character takes its whole run, with a [`POSSESSIVE`] group
/// after it whose number is in `loops`. `None` where the copy cannot be written
/// so: a back-reference in it, a lazy loop, a bounded loop of more than
/// [`POSSESSIVE_TURNS`] turns.
fn render_copy(
	source: &str,
	tree: &Ast,
	capture: bool,
	read: &[(ast::Span, usize)],
	loops: &mut Vec<String>,
) -> Option<String> {
	let text = |span: &ast::Span| source[span.start.offset..span.end.offset].to_owned();
	Some(match tree {
		Ast::Group(group) if is_back_reference(group) => return None,
		Ast::Group(group) => {
			let inner = group.ast.span().start.offset;
			let opening = if capture || matches!(group.kind, ast::GroupKind::NonCapturing(_)) {
				source[group.span.start.offset..inner].to_owned()
			} else {
				"(?:".to_owned()
			};
			format!("{opening}{})", render_copy(source, &group.ast, capture, read, loops)?)
		},
		Ast::Concat(concat) => {
			let mut written = String::new();
			for part in &concat.asts {
				written.push_str(&render_copy(source, part, capture, read, loops)?);
			}
			written
		},
		Ast::Alternation(alternation) => {
			let mut branches = Vec::with_capacity(alternation.asts.len());
			for branch in &alternation.asts {
				branches.push(render_copy(source, branch, capture, read, loops)?);
			}
			branches.join("|")
		},
		Ast::Repetition(repetition) => render_loop(source, repetition, capture, read, loops)?,
		_ => text(tree.span()),
	})
}

/// [`render_copy`] of a repetition.
fn render_loop(
	source: &str,
	repetition: &ast::Repetition,
	capture: bool,
	read: &[(ast::Span, usize)],
	loops: &mut Vec<String>,
) -> Option<String> {
	if !repetition.greedy {
		return None;
	}
	let (least, most) = repetition_counts(&repetition.op.kind);
	let counts = &source[repetition.op.span.start.offset..repetition.op.span.end.offset];
	let operand = |capture: bool, loops: &mut Vec<String>| {
		render_copy(source, &repetition.ast, capture, read, loops)
	};
	let Some(chars) = single_chars(source, &repetition.ast).filter(|_| most != Some(least)) else {
		return Some(operand(capture, loops)? + counts);
	};
	let group = |loops: &mut Vec<String>| {
		loops.push(chars.clone());
		format!("(?P<{POSSESSIVE}{}>)", loops.len() - 1)
	};
	let Some(most) = most else {
		let written = operand(capture, loops)? + counts;
		return Some(written + &group(loops));
	};
	// The turns of a bounded loop are nested, the first in the text outermost, and only that one
	// captures: a group of the operand that a back-reference reads would hold the first turn,
	// where GNU grep holds the last. Where the operand is that group, an empty group after the
	// loop ([`LAST_TURN`]) moves it to the last turn; any other operand that holds such a group
	// stays as written.
	let last = if capture && holds_group(&repetition.ast, read) {
		// Over such a group GNU grep reads `{0,m}` as `{m}`, as for any interval
		// ([`IntervalReading::interval`]): a fixed count, left as written.
		if least == 0 {
			return None;
		}
		Some(read_group(&repetition.ast, read)?)
	} else {
		None
	};
	// Each turn is taken or, where the next character would not be one, the
	// loop ends.
	let turns = most - least;
	if turns > POSSESSIVE_TURNS {
		return None;
	}
	let mut written = String::new();
	if least > 0 {
		written = operand(capture, loops)? + &format!("{{{least}}}");
	}
	let mut ends = String::new();
	for turn in 0..turns {
		// The outermost turn is the first in the text.
		let first = turn + 1 == turns && least == 0;
		let body = operand(capture && first, loops)?;
		let end = group(loops);
		// The innermost turn is written first, with the ends of those around it.
		ends = format!("(?:{body}{ends}|{end})");
	}
	let last = last.map_or_else(String::new, |number| format!("(?P<{LAST_TURN}{number}>)"));
	Some(written + &ends + &last)
}

/// The characters that one turn of a loop of `tree` takes, as an expression:
/// those of its alternatives of one character. `None` where it has none (it
/// takes `ab`, or `aa`).
fn single_chars(source: &str, tree: &Ast) -> Option<String> {
	match tree {
		Ast::Literal(_)
		| Ast::Dot(_)
		| Ast::ClassUnicode(_)
		| Ast::ClassPerl(_)
		| Ast::ClassBracketed(_) => Some(source[tree.span().start.offset..tree.span().end.offset].to_owned()),
		Ast::Group(group) if !is_back_reference(group) => single_chars(source, &group.ast),
		Ast::Concat(concat) if concat.asts.len() == 1 => single_chars(source, &concat.asts[0]),
		Ast::Alternation(alternation) => {
			let chars: Vec<String> =
				alternation.asts.iter().filter_map(|branch| single_chars(source, branch)).collect();
			(!chars.is_empty()).then(|| format!("(?:{})", chars.join("|")))
		},
		_ => None,
	}
}

/// Whether `tree` holds a group of `read`, the groups that a back-reference reads.
fn holds_group(tree: &Ast, read: &[(ast::Span, usize)]) -> bool {
	match tree {
		Ast::Group(group) => {
			read.iter().any(|(span, _)| *span == group.span) || holds_group(&group.ast, read)
		},
		Ast::Repetition(repetition) => holds_group(&repetition.ast, read),
		Ast::Concat(concat) => concat.asts.iter().any(|part| holds_group(part, read)),
		Ast::Alternation(alternation) => alternation.asts.iter().any(|branch| holds_group(branch, read)),
		_ => false,
	}
}

/// The number of the group that `tree` is, where it is a group of `read` that holds no
/// other: a turn of the loop is that group's text alone.
fn read_group(tree: &Ast, read: &[(ast::Span, usize)]) -> Option<usize> {
	let Ast::Group(group) = tree else {
		return None;
	};
	let number = read.iter().find(|(span, _)| *span == group.span)?.1;
	(!holds_group(&group.ast, read)).then_some(number)
	}

/// How many groups `tree` holds that a back-reference can number: its capture
/// groups, not those that stand for a back-reference.
fn capture_groups(tree: &Ast) -> usize {
	match tree {
		Ast::Group(group) => {
			usize::from(matches!(group.kind, ast::GroupKind::CaptureIndex(_)))
				+ capture_groups(&group.ast)
		},
		Ast::Repetition(repetition) => capture_groups(&repetition.ast),
		Ast::Concat(concat) => concat.asts.iter().map(capture_groups).sum(),
		Ast::Alternation(alternation) => alternation.asts.iter().map(capture_groups).sum(),
		_ => 0,
	}
}

/// `text` with the number of each back-reference lowered by `minus`: the groups of
/// the branches before it are not there. `None` where one names a group of them.
fn renumber_back_references(text: &str, minus: usize) -> Option<String> {
	let prefix = format!("(?P<{BACKREF_GROUP}");
	let mut written = String::with_capacity(text.len());
	let mut rest = text;
	while let Some(at) = rest.find(&prefix) {
		let (before, after) = rest.split_at(at + prefix.len());
		written.push_str(before);
		let digits = after.find(|c: char| !c.is_ascii_digit()).unwrap_or(after.len());
		let number: usize = after[..digits].parse().ok()?;
		written.push_str(&number.checked_sub(minus).filter(|&number| number > 0)?.to_string());
		rest = &after[digits..];
	}
	written.push_str(rest);
	Some(written)
}

/// Where the first capture group of `tree` starts.
fn first_capture_group(tree: &Ast) -> Option<usize> {
	match tree {
		Ast::Group(group) if matches!(group.kind, ast::GroupKind::CaptureIndex(_) | ast::GroupKind::CaptureName { .. }) => {
			Some(group.span.start.offset)
		},
		Ast::Group(group) => first_capture_group(&group.ast),
		Ast::Repetition(repetition) => first_capture_group(&repetition.ast),
		Ast::Concat(concat) => concat.asts.iter().filter_map(first_capture_group).min(),
		Ast::Alternation(alternation) => alternation.asts.iter().filter_map(first_capture_group).min(),
		_ => None,
	}
}

/// Whether `tree` holds an assertion that `test` holds of.
fn holds_assertion(tree: &Ast, test: fn(&ast::AssertionKind) -> bool) -> bool {
	match tree {
		Ast::Assertion(assertion) => test(&assertion.kind),
		Ast::Group(group) => holds_assertion(&group.ast, test),
		Ast::Repetition(repetition) => holds_assertion(&repetition.ast, test),
		Ast::Concat(concat) => concat.asts.iter().any(|part| holds_assertion(part, test)),
		Ast::Alternation(alternation) => {
			alternation.asts.iter().any(|branch| holds_assertion(branch, test))
		},
		_ => false,
	}
}

/// Whether `tree` holds an assertion other than at the start of a line or text.
fn holds_end_assertion(tree: &Ast) -> bool {
	holds_assertion(tree, |kind| {
		!matches!(
			kind,
			ast::AssertionKind::StartLine
				| ast::AssertionKind::StartText
				| ast::AssertionKind::WordBoundaryStartAngle
		)
	})
}

/// Whether `tree` holds the start of a word (`\<`).
fn holds_word_start(tree: &Ast) -> bool {
	holds_assertion(tree, |kind| matches!(kind, ast::AssertionKind::WordBoundaryStartAngle))
}

/// `part` where it is a loop (`*`, `+`, `?`, `{m,n}`) of one character: a
/// repetition whose count varies and whose operand holds a single character.
fn loop_of_chars(source: &str, part: &Ast) -> Option<ast::Repetition> {
	let Ast::Repetition(repetition) = part else {
		return None;
	};
	let (least, most) = repetition_counts(&repetition.op.kind);
	(repetition.greedy && most != Some(least) && single_chars(source, &repetition.ast).is_some())
		.then(|| (**repetition).clone())
}

/// Whether `group` stands for a back-reference, as [`name_back_references`]
/// wrote it.
fn is_back_reference(group: &ast::Group) -> bool {
	matches!(&group.kind, ast::GroupKind::CaptureName { name, .. } if name.name.starts_with(BACKREF_GROUP))
}

/// Whether a repetition of `operand` by `kind` is a loop: it has no most, and
/// its operand can be empty and is not always empty.
fn is_loop(operand: &Ast, kind: &ast::RepetitionKind) -> bool {
	let (narrowest, widest) = width(operand);
	repetition_counts(kind).1.is_none() && narrowest == 0 && widest != Some(0)
}

/// The least and the most (`None` for no most) times a repetition repeats.
fn repetition_counts(kind: &ast::RepetitionKind) -> (usize, Option<usize>) {
	use ast::{RepetitionKind, RepetitionRange};

	let count = |n: u32| usize::try_from(n).unwrap_or(usize::MAX);
	match kind {
		RepetitionKind::ZeroOrOne => (0, Some(1)),
		RepetitionKind::ZeroOrMore => (0, None),
		RepetitionKind::OneOrMore => (1, None),
		RepetitionKind::Range(RepetitionRange::Exactly(n)) => (count(*n), Some(count(*n))),
		RepetitionKind::Range(RepetitionRange::AtLeast(n)) => (count(*n), None),
		RepetitionKind::Range(RepetitionRange::Bounded(n, m)) => (count(*n), Some(count(*m))),
	}
}

/// The least and the most (`None` for no most) characters `tree` matches. A
/// back-reference matches text of any length.
fn width(tree: &Ast) -> (usize, Option<usize>) {
	match tree {
		Ast::Empty(_) | Ast::Flags(_) | Ast::Assertion(_) => (0, Some(0)),
		Ast::Literal(_)
		| Ast::Dot(_)
		| Ast::ClassUnicode(_)
		| Ast::ClassPerl(_)
		| Ast::ClassBracketed(_) => (1, Some(1)),
		Ast::Group(group) if is_back_reference(group) => (0, None),
		Ast::Group(group) => width(&group.ast),
		Ast::Concat(concat) => {
			concat.asts.iter().map(width).fold((0, Some(0)), |(least, most), (narrow, wide)| {
				(least.saturating_add(narrow), most.zip(wide).map(|(a, b)| a.saturating_add(b)))
			})
		},
		Ast::Alternation(alternation) => alternation
			.asts
			.iter()
			.map(width)
			.reduce(|(least, most), (narrow, wide)| {
				(least.min(narrow), most.zip(wide).map(|(a, b)| a.max(b)))
			})
			.unwrap_or((0, Some(0))),
		Ast::Repetition(repetition) => {
			let (narrow, wide) = width(&repetition.ast);
			let (least, most) = repetition_counts(&repetition.op.kind);
			let most = match (wide, most) {
				(Some(a), Some(b)) => Some(a.saturating_mul(b)),
				(Some(0), None) | (None, Some(0)) => Some(0),
				_ => None,
			};
			(narrow.saturating_mul(least), most)
		},
	}
}

/// Whether a repetition by `kind` is a `?` or a `{0,1}`.
fn is_optional(kind: &ast::RepetitionKind) -> bool {
	use ast::{RepetitionKind, RepetitionRange};

	matches!(
		kind,
		RepetitionKind::ZeroOrOne | RepetitionKind::Range(RepetitionRange::Bounded(0, 1))
	)
}

/// How [`without_empty_alternative`] reads the operand of an interval.
enum Cut {
	/// Cut these places away, and the operand is of one fixed width.
	Away(Vec<ast::Span>),
	/// The same, where the `?` cut away encloses a group a back-reference names
	/// and a back-reference names a group above it too.
	AwayAround(Vec<ast::Span>),
	/// No cut leaves one fixed width: a back-reference to a group of the
	/// operand matches nothing.
	Silent,
	/// The operand is left as it is written.
	Plain,
}

/// Where to cut `tree`, the operand of an interval, so that nothing but a
/// text of one fixed width is left: the `?` or `{0,1}` of a group of that
/// width, or each empty alternative of alternatives of it, with one `|` for
/// each. [`Cut::Silent`] where `tree` is not such an operand, and
/// [`Cut::Plain`] where a `?` or `{0,1}` is one of `enclosing`, which holds
/// a group a back-reference names: the copy that skips it leaves that group
/// the text of the copy before, which no cut reads. Where a group above the
/// `?` is one of `named` too (`under_named` once the walk has passed one), the
/// back-reference to that group reads the text of each copy, and the cut is
/// right.
fn without_empty_alternative(
	tree: &Ast,
	enclosing: &[ast::Span],
	named: &[ast::Span],
	under_named: bool,
) -> Cut {
	let fixed = |part: &Ast| {
		let (narrowest, widest) = width(part);
		narrowest > 0 && widest == Some(narrowest)
	};
	match tree {
		Ast::Group(group) if !is_back_reference(group) => without_empty_alternative(
			&group.ast,
			enclosing,
			named,
			under_named || named.contains(&group.span),
		),
		Ast::Repetition(repetition)
			if repetition.greedy
				&& is_optional(&repetition.op.kind)
				&& fixed(&repetition.ast) =>
		{
			if !enclosing.contains(&repetition.span) {
				Cut::Away(vec![repetition.op.span])
			} else if under_named {
				Cut::AwayAround(vec![repetition.op.span])
			} else {
				Cut::Plain
			}
		},
		Ast::Alternation(alternation) if alternation.asts.len() >= 2 => {
			let asts = &alternation.asts;
			let empty = |branch: &Ast| matches!(branch, Ast::Empty(_));
			let kept = asts.iter().filter(|branch| !empty(branch)).map(width);
			let Some((narrowest, widest)) = kept.reduce(|(least, most), (narrow, wide)| {
				(least.min(narrow), most.zip(wide).map(|(a, b)| a.max(b)))
			}) else {
				return Cut::Silent;
			};
			if narrowest == 0 || widest != Some(narrowest) {
				return Cut::Silent;
			}
			// One `|` for each empty alternative: the one after it, or, for the
			// last alternative, the last one not taken.
			let mut taken = vec![false; asts.len() - 1];
			let mut cuts = Vec::new();
			for at in (0..asts.len()).filter(|&at| empty(&asts[at])) {
				let separator = if at + 1 < asts.len() {
					Some(at)
				} else {
					(0..at).rev().find(|&before| !taken[before])
				};
				let Some(separator) = separator else {
					return Cut::Silent;
				};
				taken[separator] = true;
				cuts.push(ast::Span::new(
					asts[separator].span().end,
					asts[separator + 1].span().start,
				));
			}
			if cuts.is_empty() { Cut::Silent } else { Cut::Away(cuts) }
		},
		_ => Cut::Silent,
	}
}

/// Whether `tree`, the operand of an interval, holds a `?` or `{0,1}` that encloses a
/// group a back-reference names (one of `enclosing`), with no named group above it
/// (`under_named` once the walk has passed one).
fn holds_enclosing_optional(
	tree: &Ast,
	enclosing: &[ast::Span],
	named: &[ast::Span],
	under_named: bool,
) -> bool {
	match tree {
		Ast::Group(group) => holds_enclosing_optional(
			&group.ast,
			enclosing,
			named,
			under_named || named.contains(&group.span),
		),
		Ast::Repetition(repetition) => {
			(!under_named && enclosing.contains(&repetition.span))
				|| holds_enclosing_optional(&repetition.ast, enclosing, named, under_named)
		},
		Ast::Concat(concat) => concat
			.asts
			.iter()
			.any(|part| holds_enclosing_optional(part, enclosing, named, under_named)),
		Ast::Alternation(alternation) => alternation
			.asts
			.iter()
			.any(|branch| holds_enclosing_optional(branch, enclosing, named, under_named)),
		_ => false,
	}
}

/// The group number a group named by [`name_back_references`] refers to.
fn back_reference_number(name: &str) -> Option<usize> {
	name.strip_prefix(BACKREF_GROUP)?.split('_').next()?.parse().ok()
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
	/// where the patterns hold a character of every such block; their bytes
	/// are then read as U+FFFD.
	stand_ins:   Option<u32>,
	/// `-i`.
	ignore_case: bool,
}

impl PatternReading {
	fn new(patterns: &[Vec<u8>], utf8: bool, ignore_case: bool) -> Self {
		let held = |base: u32| {
			patterns.iter().any(|pattern| {
				pattern.utf8_chunks().any(|chunk| {
					chunk.valid().chars().any(|c| (base..base + 0x80).contains(&u32::from(c)))
				})
			})
		};
		// The blocks of the private-use planes 15 and 16, from the top.
		let stand_ins = if utf8 {
			(0..0x400).map(|block| 0x10_FF80 - 0x80 * block).find(|&base| !held(base))
		} else {
			None
		};
		Self { utf8, stand_ins, ignore_case }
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

	/// `translated` with its classes as GNU grep reads them in a UTF-8 locale:
	/// its letter classes as glibc's ([`bre::utf8_letter_classes`]) and under
	/// `-i` folding case as glibc does ([`bre::case_as_glibc`], which reads the
	/// class names first). Outside one it is left as it is.
	fn classes<'a>(&self, translated: std::borrow::Cow<'a, str>) -> std::borrow::Cow<'a, str> {
		if !self.utf8 {
			return translated;
		}
		let folded = bre::case_as_glibc(translated, self.ignore_case);
		bre::utf8_letter_classes(folded, self.ignore_case)
	}

	/// `translated` as [`Self::read`] reads it, with the `regex` crate's ASCII
	/// letter classes in place of glibc's: what a pattern whose glibc classes
	/// compile past [`UTF8_ALPHA_SIZE_LIMIT`] is built with.
	fn read_ascii_classes(&self, translated: std::borrow::Cow<'_, str>) -> String {
		if !self.utf8 {
			return self.finish(translated.into_owned());
		}
		self.finish(bre::case_as_glibc(translated, self.ignore_case).into_owned())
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
	fn finish(&self, pattern: String) -> String {
		use std::fmt::Write as _;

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
					let item = with_counterparts(span, literal, c..=c);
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
					*item = with_counterparts(span, item.clone(), c..=c);
				}
			},
			ast::ClassSetItem::Range(range) => {
				let (start, end) = (self.byte(range.start.c), self.byte(range.end.c));
				if start.is_none() && end.is_none() {
					if self.ignore_case {
						let (span, chars) = (range.span, range.start.c..=range.end.c);
						*item = with_counterparts(span, item.clone(), chars);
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
/// `chars`, with the [`counterparts`] of each beside it.
fn with_counterparts(
	span: ast::Span,
	item: ast::ClassSetItem,
	chars: RangeInclusive<char>,
) -> ast::ClassSetItem {
	let others: Vec<char> =
		chars.clone().flat_map(counterparts).filter(|c| !chars.contains(c)).collect();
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
	/// `None` where no pattern holds one.
	backrefs:   Option<Backrefs>,
	/// `None` where `-o` prints no match or no match can be longer than the
	/// `regex` crate's.
	longest:    Option<meta::Regex>,
	/// The byte that ends a line: `\n`, or NUL under `-z`.
	terminator: u8,
}

impl RustMatcher {
	/// The [`ByteWords`] that read `haystack`, where it is not UTF-8.
	fn words_for(&self, haystack: &[u8]) -> Option<&ByteWords> {
		self.words.as_ref().filter(|_| std::str::from_utf8(haystack).is_err())
	}

	/// The `regex` crate's matcher where it reads every line, so that the
	/// searcher may hand it many lines at a time.
	fn regex_alone(&self) -> Option<&RegexMatcher> {
		self.regex.as_ref().filter(|_| self.words.is_none() && self.backrefs.is_none())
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
		at: usize,
	) -> Result<Option<grep_matcher::Match>, BackrefLimit> {
		let found = match (words, &self.regex) {
			(Some(words), _) => words.leftmost_longest(haystack, at),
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
		self.find_with(self.words_for(haystack), haystack, at)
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
		match &self.backrefs {
			Some(backrefs) if found.is_none() => {
				Ok(backrefs.find_at(haystack, at, haystack.len(), false)?.map(|found| found.end()))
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
		if let (None, Some(regex), None, None) = (words, &self.regex, &self.backrefs, &self.longest)
		{
			return Ok(regex.try_find_iter_at(haystack, at, matched)?);
		}
		// The steps of `Matcher::try_find_iter_at`: past an empty match by
		// one byte, and no empty match right after a match.
		let (mut at, mut last_end) = (at, None);
		while at <= haystack.len() {
			let Some(found) = self.find_with(words, haystack, at)? else {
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
/// for GNU's leftmost-longest match.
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
	/// The thread lists and stack of a search, kept for the next one.
	scratch:    Arc<Pool<Scratch, ScratchFn>>,
}

/// Makes the [`Scratch`] of a [`ByteWords`] search, sized for its automaton.
type ScratchFn = Box<dyn Fn() -> Scratch + Send + Sync>;

impl ByteWords {
	/// The reading of `patterns`, compiled as the `regex` crate's matcher
	/// compiles them under `-w` (`word`) and `-x` (`line`), with no case
	/// folding of its own ([`PatternReading::finish`]); `None` where no word
	/// edge is read.
	fn new<P: AsRef<str>>(patterns: &[P], word: bool, line: bool) -> Option<Self> {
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
		let hir = syntax::parse_with(&pattern, &syntax::Config::new().utf8(false)).ok()?;
		let nfa = thompson::Compiler::new()
			.configure(
				thompson::Config::new().utf8(false).which_captures(thompson::WhichCaptures::None),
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
		let scratch: ScratchFn = Box::new(move || Scratch::new(states));
		Some(Self {
			nfa,
			looks: LookMatcher::new(),
			candidates,
			prefilter,
			scratch: Arc::new(Pool::new(scratch)),
		})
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
	/// crate's priority is kept, once [`ByteWords::candidates`] finds that a
	/// match can start at or after `at`; anchored, the threads start at `at`
	/// alone and the longest match is kept.
	fn search(
		&self,
		scratch: &mut Scratch,
		haystack: &[u8],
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
					if gnu_look_holds(&self.looks, *look, haystack, at) {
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
/// tries a match only where the line's byte can start one, and enters a union
/// once for each position and each state of the groups a back-reference
/// reads ([`BackrefCache::explored`]), so that a repetition does not turn
/// again and again on turns that change nothing the rest of the search reads.
/// What it explored is kept within [`BACKREF_MEMO_BYTES`]: a search that would
/// keep more is refused ([`BackrefLimit`]). A line that lacks a text every
/// match of the patterns holds ([`required_choices`]), or that the patterns
/// read without their back-references do not match
/// ([`relaxed_matcher`]), is not searched.
#[derive(Clone)]
struct Backrefs {
	nfa:         thompson::NFA,
	looks:       LookMatcher,
	/// For the slot that opens a back-reference's group, the slot that opens
	/// the group it names.
	targets:     Arc<[Option<usize>]>,
	/// For the slot that opens a [`POSSESSIVE`] group, a matcher of the single
	/// characters its loop takes.
	possessive:  Arc<[Option<Arc<meta::Regex>>]>,
	/// For the slot that opens a [`LAST_TURN`] group, the two slots of the group
	/// that the loop's last turn holds.
	last_turn:   Arc<[Option<(usize, usize)>]>,
	/// How the search of each pattern starts.
	firsts:      Arc<[Start]>,
	/// For the slot that opens a group a back-reference reads, whether the group
	/// is the operand of an interval with optional turns ([`OPTIONAL_TURNS`]).
	optional_turns: Arc<[bool]>,
	/// The slots a back-reference reads: those of the groups it names.
	reads:       Arc<[usize]>,
	/// Whether each slot is one of [`Self::reads`].
	read:        Arc<[bool]>,
	/// The bytes a match can start with, where none is empty
	/// ([`Backrefs::first_bytes`]).
	first_bytes: Option<ByteSet>,
	ignore_case: bool,
	utf8:        bool,
	/// The bytes that a reading's key takes in the memo: the slots a
	/// back-reference reads, and the block that holds them.
	key:         usize,
	/// The bytes one start's memo may have allocated ([`BACKREF_MEMO_BYTES`];
	/// a field so that a test may lower it).
	memo_limit:  usize,
	/// For each pattern, the texts that every match of it holds, each a
	/// choice of texts one of which it holds ([`required_choices`]); a line
	/// is searched where it holds them all for some pattern.
	required:    Arc<[Vec<Vec<memchr::memmem::Finder<'static>>>]>,
	/// The matcher of the lines that can hold a match of a pattern, which
	/// rejects the others ([`relaxed_matcher`]).
	relaxed:     Option<meta::Regex>,
	/// The buffers of finished searches, for the next ones.
	caches:      Arc<parking_lot::Mutex<Vec<BackrefCache>>>,
}

/// How the search of a pattern of [`Backrefs`] starts.
#[derive(Clone, Copy)]
enum Start {
	/// At every start.
	Every(StateID),
	/// At the first start only.
	First(StateID),
	/// Where its first candidate starts, and not again: where `loose` matches, and
	/// not past where it does and the pattern does not, and `empty_core` does.
	Candidate { pattern: StateID, loose: StateID, empty_core: StateID },
	/// An alternation whose branch that holds the interval is cut: the branch (`cut`,
	/// `empty_core`) and the others ([`FirstStart::Branch`]).
	Branch { cut: StateID, empty_core: StateID, others: StateID },
}

/// The size bound of a [`Backrefs`] automaton: `grep-regex`'s own.
const BACKREF_NFA_SIZE: usize = 100 << 20;

/// How the automaton of [`Backrefs`], and each matcher it holds, reads its
/// patterns. In a UTF-8 locale the patterns hold GNU's case counterparts,
/// which the automaton's own case folding would widen. Under `-z` a line may
/// hold a newline, which `.` matches.
fn backref_syntax(ignore_case: bool, utf8: bool, null_data: bool) -> syntax::Config {
	syntax::Config::new()
		.case_insensitive(ignore_case && !utf8)
		.unicode(utf8)
		.utf8(false)
		.dot_matches_new_line(null_data)
}

/// The memory that the memo of one start of a [`Backrefs`] search may have
/// allocated at one time ([`BackrefCache`]): 48 MiB, counting the old table
/// while a table grows into one twice its size. A start that would need more
/// is refused ([`BackrefLimit`]) and does not go on as the line grows, as
/// `\(a*\)*\1b` did on a line of 4,000 `a` (1.8 GiB, where GNU grep answers
/// in 6 ms and 12 MiB). The bound is on one start: what the starts before it
/// left in the memo is kept only while the starts meet it, and is dropped
/// where a start with it would pass the bound, so that the starts of a line,
/// each of which explores little, do not add up to it
/// ([`BackrefSearch::start`]). The memo holds a slot of 25 bytes in
/// [`BackrefCache::explored`] for each configuration of a union, and for each
/// new reading a slot of 25 bytes in [`BackrefCache::readings`] and a key (16
/// bytes for each slot a back-reference reads, in a block of 16 bytes more).
/// Measured on the builtin, the searches that reach the bound hold 458,752
/// configurations and 220,801 to 227,478 readings (for a pattern that reads
/// one group and for one that reads two), and raise the resident size of the
/// process by 28 to 34 MiB. Each search of a line starts from an empty memo,
/// so a file of many lines holds no more than one line's. The bound holds for
/// one memo: a search whose pattern is tried where its first candidate starts,
/// or where one branch of its alternation holds the interval, holds two, its
/// own and the loose pattern's, so up to twice this. Searches
/// that run at the same time (one for each thread that searches a file) may
/// hold it each, and the lazy DFA of the relaxed matcher ([`relaxed_matcher`])
/// keeps a cache of up to 2 MiB (the `regex-automata` crate's default) for
/// each of them.
const BACKREF_MEMO_BYTES: usize = 48 << 20;

/// A line that a [`Backrefs`] search did not finish within its memory
/// ([`BACKREF_MEMO_BYTES`]).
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
	/// the locale (`utf8`) reads them, under `-w` (`word`), `-x` (`line`),
	/// `-i` and `-z` (`null_data`, where `.` matches a newline), with for each
	/// the characters taken by the loops before its [`POSSESSIVE`] groups
	/// (`loops`), and how its search starts (`firsts`).
	fn new(
		patterns: &[String],
		loops: &[Vec<String>],
		firsts: &[Option<FirstStart>],
		word: bool,
		line: bool,
		ignore_case: bool,
		utf8: bool,
		null_data: bool,
	) -> Result<Self, String> {
		let twins = firsts.iter().flatten().filter_map(|first| match first {
			FirstStart::Always => None,
			FirstStart::Candidate { loose, empty_core } => Some(vec![loose, empty_core]),
			FirstStart::Branch { cut, empty_core, others, .. } => Some(vec![cut, empty_core, others]),
		});
		let wrapped: Vec<String> = patterns
			.iter()
			.chain(twins.flatten())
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
			.syntax(backref_syntax(ignore_case, utf8, null_data))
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
		let mut possessive: Vec<Option<Arc<meta::Regex>>> = vec![None; info.slot_len()];
		let mut last_turn: Vec<Option<(usize, usize)>> = vec![None; info.slot_len()];
		let mut matchers: FxHashMap<&str, Arc<meta::Regex>> = FxHashMap::default();
		// The loops of each pattern: those of the patterns of the search, and of the branch
		// of an alternation that was cut, after them; the loose patterns have none.
		let loops_of = |index: usize| loops.get(index).map_or(&[][..], Vec::as_slice);
		let mut pid_loops: Vec<&[String]> = (0..patterns.len()).map(loops_of).collect();
		for (index, first) in firsts.iter().enumerate() {
			match first {
				Some(FirstStart::Candidate { .. }) => pid_loops.extend([&[][..]; 2]),
				Some(FirstStart::Branch { .. }) => {
					pid_loops.extend([loops_of(index), &[][..], &[][..]]);
				},
				_ => {},
			}
		}
		for pid in nfa.patterns() {
			let loops = pid_loops.get(pid.as_usize()).copied().unwrap_or(&[]);
			// The pattern's own groups, by number.
			let mut groups = Vec::new();
			let mut last_turns = Vec::new();
			for (index, name) in info.pattern_names(pid).enumerate().skip(1) {
				let Some(number) = name.and_then(back_reference_number) else {
					if let Some(group) = name
						.and_then(|name| name.strip_prefix(LAST_TURN))
						.and_then(|number| number.parse::<usize>().ok())
					{
						last_turns.push((index, group));
						continue;
					}
					let loop_chars = name
						.and_then(|name| name.strip_prefix(POSSESSIVE))
						.and_then(|number| number.parse::<usize>().ok())
						.and_then(|number| loops.get(number));
					let Some(chars) = loop_chars else {
						groups.push(index);
						continue;
					};
					let matcher = match matchers.get(chars.as_str()) {
						Some(matcher) => matcher.clone(),
						None => {
							let built = meta::Regex::builder()
								.syntax(backref_syntax(ignore_case, utf8, null_data))
								.configure(meta::Config::new().nfa_size_limit(Some(BACKREF_NFA_SIZE)))
								.build(chars)
								.map_err(|error| error.to_string())?;
							matchers.entry(chars.as_str()).or_insert_with(|| Arc::new(built)).clone()
						},
					};
					if let Some(slot) = info.slot(pid, index) {
						possessive[slot] = Some(matcher);
					}
					continue;
				};
				let target = number.checked_sub(1).and_then(|number| groups.get(number));
				match (info.slot(pid, index), target.and_then(|&group| info.slot(pid, group))) {
					(Some(slot), Some(target)) => targets[slot] = Some(target),
					_ => return Err(bre::BreError::InvalidBackReference.message().to_owned()),
				}
			}
			for (index, group) in last_turns {
				let real = group
					.checked_sub(1)
					.and_then(|group| groups.get(group))
					.and_then(|&real| info.slot(pid, real));
				if let (Some(slot), Some(real)) = (info.slot(pid, index), real) {
					last_turn[slot] = Some((real, real + 1));
				}
			}
		}
		let no_start = || "a pattern with a back-reference has no start".to_owned();
		let mut twin_patterns = nfa.patterns().skip(patterns.len());
		let mut starts = Vec::with_capacity(patterns.len());
		for (pid, first) in nfa.patterns().take(patterns.len()).zip(firsts) {
			let state = nfa.start_pattern(pid).ok_or_else(no_start)?;
			starts.push(match first {
				None => Start::Every(state),
				Some(FirstStart::Always) => Start::First(state),
				Some(FirstStart::Candidate { .. }) => {
					let mut twin = || {
						twin_patterns.next().and_then(|pid| nfa.start_pattern(pid)).ok_or_else(no_start)
					};
					Start::Candidate { pattern: state, loose: twin()?, empty_core: twin()? }
				},
				Some(FirstStart::Branch { .. }) => {
					let mut twin = || {
						twin_patterns.next().and_then(|pid| nfa.start_pattern(pid)).ok_or_else(no_start)
					};
					Start::Branch { cut: twin()?, empty_core: twin()?, others: twin()? }
				},
			});
		}
		let mut optional_turns = vec![false; targets.len()];
		for pid in nfa.patterns() {
			for (index, name) in info.pattern_names(pid).enumerate().skip(1) {
				if name.is_some_and(|name| name.starts_with(OPTIONAL_TURNS))
					&& let Some(slot) = info.slot(pid, index)
				{
					optional_turns[slot] = true;
				}
			}
		}
		// A pattern tried at the first start only could match the empty text before it was cut.
		let first_bytes = if starts.iter().all(|start| matches!(start, Start::Every(_))) {
			Self::first_bytes(&nfa, &targets)
		} else {
			None
		};
		let mut reads: Vec<usize> =
			targets.iter().flatten().flat_map(|&target| [target, target + 1]).collect();
		reads.sort_unstable();
		reads.dedup();
		let mut read = vec![false; targets.len()];
		for &slot in &reads {
			read[slot] = true;
		}
		let key = reads.len() * size_of::<Option<usize>>() + 16;
		let required: Vec<_> = patterns
			.iter()
			.map(|pattern| required_finders(pattern, ignore_case, utf8, null_data))
			.collect();
		let relaxed = relaxed_matcher(&wrapped, ignore_case && !utf8, utf8, null_data);
		Ok(Self {
			nfa,
			looks: LookMatcher::new(),
			targets: targets.into(),
			possessive: possessive.into(),
			last_turn: last_turn.into(),
			firsts: starts.into(),
			optional_turns: optional_turns.into(),
			reads: reads.into(),
			read: read.into(),
			first_bytes,
			ignore_case,
			utf8,
			key,
			memo_limit: BACKREF_MEMO_BYTES,
			required: required.into(),
			relaxed,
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
		if !self.holds_required(haystack.get(at..).unwrap_or_default()) {
			return Ok(None);
		}
		let rejected = |relaxed: &meta::Regex| {
			!relaxed.is_match(regex_automata::Input::new(haystack).span(at..haystack.len()))
		};
		if self.relaxed.as_ref().is_some_and(rejected) {
			return Ok(None);
		}
		let mut cache = self.cache();
		let mut search = BackrefSearch {
			backrefs: self,
			haystack,
			cache: &mut cache,
			reading: UNREAD,
			readings_at_start: 0,
			reused: false,
		};
		// Each pattern is tried at every start, but those tried at the first start
		// only, or where their first candidate starts and not again. The search that
		// finds where a candidate starts goes on past a match: it has a memo of its
		// own, with the bound of the memo of the search.
		let mut twin_cache = self
			.firsts
			.iter()
			.any(|start| matches!(start, Start::Candidate { .. } | Start::Branch { .. }))
			.then(|| self.cache());
		let mut twin = twin_cache.as_mut().map(|cache| BackrefSearch {
			backrefs: self,
			haystack,
			cache,
			reading: UNREAD,
			readings_at_start: 0,
			reused: false,
		});
		let mut first = true;
		let mut stopped = vec![false; self.firsts.len()];
		let mut tried = Vec::new();
		let mut step = |start: usize| -> Result<Option<usize>, BackrefLimit> {
			tried.clear();
			let mut end = None;
			// A pattern whose search reaches the bound does not take away a match another
			// pattern found where the search is for the first: only where `-o` wants the
			// longest could the match it left be longer.
			let mut limit = None;
			for (pid, &how) in self.firsts.iter().enumerate() {
				match how {
					Start::Every(state) => tried.push(state),
					Start::First(state) => {
						if first {
							tried.push(state);
						}
					},
					Start::Branch { cut, empty_core, others } => {
						let Some(twin) = twin.as_mut().filter(|_| !stopped[pid]) else {
							continue;
						};
						// The branch that holds the interval, and the others: the longer match
						// at this start is the answer; where the branch finds none and its empty
						// reading matches here, the answer is the others' match if it is longer
						// than that reading, and none otherwise (the search ends).
						let own = match search.start_once(start, longest, cut) {
							Ok(own) => own,
							Err(error) => {
								limit = Some(error);
								continue;
							},
						};
						if own.is_some() {
							end = end.max(own);
							if !longest {
								continue;
							}
						}
						let reading = if own.is_none() {
							match twin.longest_from(empty_core, start) {
								Ok(reading) => reading,
								Err(error) => {
									limit = Some(error);
									continue;
								},
							}
						} else {
							None
						};
						match search.start_once(start, longest || reading.is_some(), others) {
							Ok(Some(found)) if reading.is_none_or(|reading| found > reading) => {
								end = end.max(Some(found));
							},
							Ok(_) => {
								if reading.is_some() {
									stopped[pid] = true;
								}
							},
							Err(error) => limit = Some(error),
						}
					},
					Start::Candidate { pattern, loose, empty_core } => {
						let Some(twin) = twin.as_mut().filter(|_| !stopped[pid]) else {
							continue;
						};
						match twin.matches(loose, start) {
							Ok(true) => {},
							Ok(false) => continue,
							Err(error) => {
								limit = Some(error);
								continue;
							},
						}
						match search.start_once(start, longest, pattern) {
							Ok(Some(found)) => end = end.max(Some(found)),
							Ok(None) => match twin.matches(empty_core, start) {
								Ok(stop) => stopped[pid] = stop,
								Err(error) => limit = Some(error),
							},
							Err(error) => limit = Some(error),
						}
					},
				}
			}
			first = false;
			if !tried.is_empty() {
				match search.start(start, longest, &tried) {
					Ok(found) => end = end.max(found),
					Err(error) => limit = Some(error),
				}
			}
			match limit {
				Some(error) if end.is_none() || longest => Err(error),
				_ => Ok(end),
			}
		};
		let mut found = Ok(None);
		for start in starts {
			match step(start) {
				Ok(None) => {},
				Ok(Some(end)) => {
					found = Ok(Some(grep_matcher::Match::new(start, end)));
					break;
				},
				Err(error) => {
					found = Err(error);
					break;
				},
			}
		}
		search.unwind();
		cache.forget();
		self.caches.lock().push(cache);
		if let Some(mut twin_cache) = twin_cache {
			twin_cache.forget();
			self.caches.lock().push(twin_cache);
		}
		found
	}

	/// A buffer for a search: one a finished search left, or a new one.
	fn cache(&self) -> BackrefCache {
		self.caches.lock().pop().unwrap_or_else(|| BackrefCache {
			slots:    vec![None; self.targets.len()],
			explored: FxHashSet::default(),
			readings: FxHashMap::default(),
			values:   Vec::new(),
			stack:    Vec::new(),
		})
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

	/// Whether `haystack` holds, for some pattern, every text that a match of
	/// it must hold ([`required_choices`]): where it does not, no match of
	/// that pattern is in it, and the search of its automaton is left out.
	fn holds_required(&self, haystack: &[u8]) -> bool {
		self.required.iter().any(|pattern| {
			pattern
				.iter()
				.all(|choice| choice.iter().any(|text| text.find(haystack).is_some()))
		})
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

	/// Where the text `group` of `haystack` matches again at `at`, in a match
	/// that starts at `start`: the same bytes, or under `-i` each character in
	/// either case by the locale's rules, where a byte that is not UTF-8 matches
	/// itself alone, and a character whose upper case is longer in UTF-8 than it
	/// is, as the last of the text, does not match itself where the copy ends
	/// the line and the match starts at the first byte of the line or holds
	/// three such characters ([`Self::longer_upper_case_counts`]): it matches
	/// its upper case.
	fn same_text(
		&self,
		haystack: &[u8],
		group: std::ops::Range<usize>,
		at: usize,
		start: usize,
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
				// GNU grep does not match the last character of the text with itself where
				// its upper case is longer in UTF-8 than the character is (U+019B, whose
				// upper case, U+A7DC, takes three bytes where it takes two), when the copy
				// ends the line and the match starts at the first byte or holds three such
				// characters; it still matches it with that upper case.
				(Ok(ours), Ok(theirs)) if ours == theirs => {
					let last = from + our_len == text.len() && to + their_len == haystack.len();
					!(last
						&& upper(ours).len_utf8() > ours.len_utf8()
						&& self.longer_upper_case_counts(haystack, start))
				},
				(Ok(ours), Ok(theirs)) => upper(ours) == upper(theirs),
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

	/// Whether the match of `haystack` that starts at `start` and ends the
	/// line is one where GNU grep 3.11 holds a character with a longer upper
	/// case against itself: where it starts at the first byte, or holds three
	/// characters whose upper case is longer in UTF-8 (measured with `-i` on
	/// runs of U+019B: `\(ƛ\)\1` counts `0` on `ƛƛ` and `1` on `aƛƛ`, `\(ƛ\)\1\1`
	/// counts `0` on `aƛƛƛ`, `xƛƛƛ` and `ƛƛƛ`, and `\(ƛƛ\)\1` counts `0` on
	/// `aƛƛƛƛ`).
	fn longer_upper_case_counts(&self, haystack: &[u8], start: usize) -> bool {
		if start == 0 {
			return true;
		}
		let (mut longer, mut at) = (0, start);
		while let Some((unit, len)) = self.unit(haystack, at) {
			if let Ok(c) = unit
				&& upper(c).len_utf8() > c.len_utf8()
			{
				longer += 1;
				if longer == 3 {
					return true;
				}
			}
			at += len;
		}
		false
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

/// The number of configurations under which a memo is dropped when a start
/// finds no match, and the capacity above which the buffers of a finished
/// search are freed, not kept for the next one ([`BackrefSearch::start`],
/// [`BackrefCache::forget`]): 4,096.
const BACKREF_KEPT: usize = 1 << 12;

/// The buffers of a [`Backrefs`] search, as each search leaves them: no slot
/// set, nothing explored, and no frame.
struct BackrefCache {
	/// Where each group a back-reference reads last matched: the slots
	/// [`Backrefs::reads`] lists, the others are never set.
	slots:    Vec<Option<usize>>,
	/// The configurations the search has entered a union in: the union, the
	/// position, and the id of the text the groups a back-reference reads
	/// hold ([`BackrefSearch::reading`]). What the rest of the search finds
	/// depends on nothing else, so a configuration entered again ends where it
	/// ended before and is not explored again. The set outlives a start that
	/// finds no match only while it holds at least [`BACKREF_KEPT`] of them
	/// and the starts meet it ([`BackrefSearch::start`]).
	explored: FxHashSet<(StateID, usize, usize)>,
	/// The id of each state of the slots a back-reference reads, by their
	/// values ([`BackrefSearch::intern`]).
	readings: FxHashMap<Box<[Option<usize>]>, usize>,
	/// The values being looked up in `readings`.
	values:   Vec<Option<usize>>,
	/// The ways still to try, and the slots to give back on the way back to
	/// them.
	stack:    Vec<BackrefFrame>,
}

impl BackrefCache {
	/// Forgets what a finished search explored, and keeps the memory of one
	/// that explored little.
	fn forget(&mut self) {
		const KEPT: usize = BACKREF_KEPT;
		if self.explored.capacity() > KEPT {
			self.explored = FxHashSet::default();
		} else {
			self.explored.clear();
		}
		if self.readings.capacity() > KEPT {
			self.readings = FxHashMap::default();
		} else {
			self.readings.clear();
		}
		if self.stack.capacity() > KEPT {
			self.stack = Vec::new();
		}
	}
}

/// The bytes that the hash table of entries of type `T` allocates to hold
/// `capacity` of them: a power of two of slots, 7/8 of which it fills, each a
/// `T` and a byte of control.
fn table_bytes<T>(capacity: usize) -> usize {
	if capacity == 0 {
		return 0;
	}
	(capacity.saturating_mul(8) / 7).next_power_of_two().saturating_mul(size_of::<T>() + 1)
}

enum BackrefFrame {
	/// Goes on from a state at a position.
	Try(StateID, usize),
	/// Gives a slot back its value, and the search the id of the slots'
	/// values from before.
	Slot(usize, Option<usize>, usize),
}

/// What [`BackrefSearch::reading`] is where the slots changed since the last
/// union and no id has been given them.
const UNREAD: usize = usize::MAX;

/// One [`Backrefs`] search of a line.
struct BackrefSearch<'a> {
	backrefs: &'a Backrefs,
	haystack: &'a [u8],
	cache:    &'a mut BackrefCache,
	/// The id ([`Self::intern`]) of the values the slots a back-reference
	/// reads hold now, or [`UNREAD`]: only a union that is entered needs it.
	reading:  usize,
	/// How many readings the memo held when the start began: those with a
	/// lower id were given out by an earlier start.
	readings_at_start: usize,
	/// Whether the start has entered a configuration again that an earlier
	/// start had entered ([`Self::start`]).
	reused:   bool,
}

impl BackrefSearch<'_> {
	/// The end of the longest match that starts at `start` where `longest`,
	/// else of the first one found, of the patterns that start at `states`. Once one
	/// is found, the frames are left for [`Self::unwind`].
	fn run(
		&mut self,
		start: usize,
		longest: bool,
		states: &[StateID],
	) -> Result<Option<usize>, BackrefLimit> {
		let (backrefs, haystack) = (self.backrefs, self.haystack);
		let nfa = &backrefs.nfa;
		let mut found = None;
		self.cache.stack.extend(states.iter().rev().map(|&state| BackrefFrame::Try(state, start)));
		while let Some(frame) = self.cache.stack.pop() {
			let (mut state, mut at) = match frame {
				BackrefFrame::Try(state, at) => (state, at),
				BackrefFrame::Slot(slot, old, reading) => {
					self.cache.slots[slot] = old;
					self.reading = reading;
					continue;
				},
			};
			loop {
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
						if !gnu_look_holds(&backrefs.looks, *look, haystack, at) {
							break;
						}
						state = *next;
						continue;
					},
					State::Union { alternates } => {
						let Some((&first, rest)) = alternates.split_first() else {
							break;
						};
						if !self.enter(state, at, rest.len())? {
							break;
						}
						let rest = rest.iter().rev().map(|&alternate| BackrefFrame::Try(alternate, at));
						self.cache.stack.extend(rest);
						state = first;
						continue;
					},
					State::BinaryUnion { alt1, alt2 } => {
						if !self.enter(state, at, 1)? {
							break;
						}
						self.cache.stack.push(BackrefFrame::Try(*alt2, at));
						state = *alt1;
						continue;
					},
					State::Capture { next, slot, .. } => {
						let slot = slot.as_usize();
						// A loop takes its whole run: the path ends where it could take one more
						// character.
						if let Some(matcher) = &backrefs.possessive[slot]
							&& matcher.is_match(
								regex_automata::Input::new(haystack).range(at..).anchored(Anchored::Yes),
							) {
							break;
						}
						// Where a bounded loop ends, the group it ends in holds its last turn, the
						// character before, if it took one.
						if let Some((open, close)) = backrefs.last_turn[slot] {
							if self.cache.slots[open].is_some() {
								let from = self.previous_char(at);
								self.set(open, from);
								self.set(close, at);
							}
							state = *next;
							continue;
						}
						let Some(target) = backrefs.targets[slot] else {
							// A turn of a group under an interval with optional turns that
							// matched the empty text, after one that matched, is no turn: GNU
							// grep does not take it, and the group keeps the text of the turn
							// before.
							if slot % 2 == 1
								&& backrefs.optional_turns[slot - 1]
								&& self.cache.slots[slot].is_some()
								&& self.cache.slots[slot - 1] == Some(at)
							{
								break;
							}
							if backrefs.read[slot] && self.cache.slots[slot] != Some(at) {
								self.set(slot, at);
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
							(backrefs.same_text(haystack, from..to, at, start), nfa.state(*next))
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

	/// [`Self::start`] of the one pattern that starts at `state`, leaving the
	/// search as it was.
	fn start_once(
		&mut self,
		start: usize,
		longest: bool,
		state: StateID,
	) -> Result<Option<usize>, BackrefLimit> {
		let found = self.start(start, longest, &[state]);
		self.unwind();
		self.reading = UNREAD;
		found
	}

	/// The end of the longest match of the pattern that starts at `state` from
	/// `start`, in a search that goes on past a match; the memo is dropped as for
	/// [`Self::matches`].
	fn longest_from(&mut self, state: StateID, start: usize) -> Result<Option<usize>, BackrefLimit> {
		let found = self.start_once(start, true, state);
		if matches!(found, Ok(Some(_))) {
			self.cache.forget();
		}
		found
	}

	/// Whether the pattern that starts at `state` matches from `start`, in a
	/// search that goes on past a match. The memo of a start that finds no match
	/// is kept or dropped as [`Self::start`] does; one that finds a match leaves
	/// some configurations entered and not explored, and is dropped.
	fn matches(&mut self, state: StateID, start: usize) -> Result<bool, BackrefLimit> {
		let found = self.start_once(start, false, state);
		if matches!(found, Ok(Some(_))) {
			self.cache.forget();
		}
		found.map(|end| end.is_some())
	}

	/// Enters the union `state` at `at`, with `pending` ways to leave on the
	/// stack after it: false where the search entered it there before with
	/// the same reading, whatever its other slots held (a turn of a
	/// repetition that read and set nothing a back-reference reads comes back
	/// to it), and an error where the memo would have more than
	/// [`BACKREF_MEMO_BYTES`] allocated.
	fn enter(&mut self, state: StateID, at: usize, pending: usize) -> Result<bool, BackrefLimit> {
		// The memo grows by a reading that is new, a table that is full, or a
		// stack that the ways would fill.
		let cache = &*self.cache;
		let grows = self.reading == UNREAD
			|| cache.explored.len() == cache.explored.capacity()
			|| cache.stack.len() + pending > cache.stack.capacity();
		if grows && self.memo_bytes(pending) > self.backrefs.memo_limit {
			return Err(BackrefLimit);
		}
		let reading = self.reading();
		let fresh = self.cache.explored.insert((state, at, reading));
		// A reading that the start did not give out was met in an earlier start.
		self.reused |= !fresh && reading < self.readings_at_start;
		Ok(fresh)
	}

	/// The most the memo has allocated at one time once the union about to be
	/// entered has its configuration and reading in it and `pending` ways on
	/// the stack: what it holds now and a reading's key, and, for a table
	/// that is full or a stack that the ways fill, a new one twice the size
	/// beside the old.
	fn memo_bytes(&self, pending: usize) -> usize {
		let cache = &*self.cache;
		let explored = table_bytes::<(StateID, usize, usize)>(cache.explored.capacity());
		let readings = table_bytes::<(Box<[Option<usize>]>, usize)>(cache.readings.capacity());
		let frames = cache.stack.capacity() * size_of::<BackrefFrame>();
		let keys = (cache.readings.len() + 1) * self.backrefs.key;
		let mut bytes = explored + readings + frames + keys;
		if cache.explored.len() == cache.explored.capacity() {
			bytes += 2 * explored;
		}
		if cache.readings.len() == cache.readings.capacity() {
			bytes += 2 * readings;
		}
		if cache.stack.len() + pending > cache.stack.capacity() {
			bytes += 2 * frames;
		}
		bytes
	}

	/// The id of the values the slots a back-reference reads hold now,
	/// given the first time a union needs it. Each new id comes with the
	/// union's configuration, so that there are no more ids than
	/// configurations.
	fn reading(&mut self) -> usize {
		if self.reading == UNREAD {
			self.reading = self.intern();
		}
		self.reading
	}

	/// Sets the slot `slot`, a slot a back-reference reads, to `at`.
	fn set(&mut self, slot: usize, at: usize) {
		let old = self.cache.slots[slot];
		self.cache.stack.push(BackrefFrame::Slot(slot, old, self.reading));
		self.cache.slots[slot] = Some(at);
		self.reading = UNREAD;
	}

	/// Where the character that ends at `at` starts.
	fn previous_char(&self, at: usize) -> usize {
		let mut from = at - 1;
		if self.backrefs.utf8 {
			while from > 0 && at - from < 4 && self.haystack[from] & 0xC0 == 0x80 {
				from -= 1;
			}
		}
		from
	}

	/// The id of the values the slots a back-reference reads hold now: equal
	/// for equal values.
	fn intern(&mut self) -> usize {
		let cache = &mut *self.cache;
		cache.values.clear();
		cache.values.extend(self.backrefs.reads.iter().map(|&slot| cache.slots[slot]));
		if let Some(&id) = cache.readings.get(cache.values.as_slice()) {
			return id;
		}
		let id = cache.readings.len();
		cache.readings.insert(cache.values.as_slice().into(), id);
		id
	}

	/// Gives back the slots that the frames left on the stack changed, and
	/// drops the frames.
	fn unwind(&mut self) {
		while let Some(frame) = self.cache.stack.pop() {
			if let BackrefFrame::Slot(slot, old, _) = frame {
				self.cache.slots[slot] = old;
			}
		}
	}

	/// Searches from `start`, one start of the line, and returns where the
	/// match ends. The bound is on what one start explores: where a start
	/// passes [`BACKREF_MEMO_BYTES`] with what the starts before it left in the
	/// memo, that is dropped and the start runs again with an empty memo, so
	/// that the starts of a line do not add up to the bound.
	///
	/// A start that finds no match leaves its memo to the next one only where
	/// the memo holds at least [`BACKREF_KEPT`] configurations, and the start
	/// either began with an empty memo (the next start may meet what it left)
	/// or met a configuration of an earlier start (the memo is in use).
	/// Otherwise it is dropped. So the starts of a line that share nothing
	/// (those of `\(a\)x*\1[^ax]` on `a`, 5,000 `x`, `a`, 5,000 `x` and so on)
	/// never hold the memo of more than two starts, and the starts of a line
	/// that share their configurations (`\(a*\)*\1[^a]` on a line of `a`) keep
	/// the one memo. A start that finds a match leaves the frames for
	/// [`Self::unwind`].
	fn start(
		&mut self,
		start: usize,
		longest: bool,
		states: &[StateID],
	) -> Result<Option<usize>, BackrefLimit> {
		let mut began_empty = self.cache.explored.is_empty();
		self.readings_at_start = self.cache.readings.len();
		self.reused = false;
		let found = match self.run(start, longest, states) {
			Err(BackrefLimit) if !began_empty => {
				self.unwind();
				self.cache.forget();
				self.reading = UNREAD;
				self.readings_at_start = 0;
				self.reused = false;
				began_empty = true;
				self.run(start, longest, states)
			},
			found => found,
		};
		let in_use = began_empty || self.reused;
		if matches!(found, Ok(None)) && !(in_use && self.cache.explored.len() >= BACKREF_KEPT) {
			self.cache.forget();
			self.reading = UNREAD;
		}
		found
	}
}

/// How many texts one choice of [`required_choices`] may hold, and how long
/// each may be, before the search of a line goes without it; how many
/// characters of a class stand for texts; how long a text is kept; and how
/// many choices a pattern keeps.
const REQUIRED_CHOICE: usize = 16;
const REQUIRED_PRODUCT_LEN: usize = 256;
const REQUIRED_CLASS: usize = 8;
const REQUIRED_LEN: usize = 64;
const REQUIRED_KEPT: usize = 3;

/// Texts, one of which a match holds somewhere.
type Choice = Vec<Vec<u8>>;

/// What the matches of a syntax tree are, as far as the tree tells without a
/// search ([`texts`]).
struct Texts {
	/// Where there are few, the texts that every match of the tree is one of.
	exact:    Option<Choice>,
	/// For a tree whose matches are not [`Self::exact`], choices that every
	/// match holds, a text of each.
	required: Vec<Choice>,
}

/// The finders of the texts that every match of `pattern`, in the `regex`
/// crate's syntax and read as [`Backrefs::new`] reads it, holds
/// ([`required_choices`]): none where the pattern does not parse.
fn required_finders(
	pattern: &str,
	ignore_case: bool,
	utf8: bool,
	null_data: bool,
) -> Vec<Vec<memchr::memmem::Finder<'static>>> {
	let parsed = regex_syntax::ParserBuilder::new()
		.case_insensitive(ignore_case && !utf8)
		.unicode(utf8)
		.utf8(false)
		.dot_matches_new_line(null_data)
		.build()
		.parse(pattern);
	let Ok(hir) = parsed else {
		return Vec::new();
	};
	required_choices(&hir)
		.into_iter()
		.map(|choice| {
			choice.iter().map(|text| memchr::memmem::Finder::new(text).into_owned()).collect()
		})
		.collect()
}

/// The choices of texts that every match of `hir` holds, the strongest
/// first, none of them empty. A match holds the text of each part that must
/// match, and of one branch of an alternation: nothing comes from a part that
/// may match nothing (`*`, `?`, `{0,n}`), from a branch that holds none, or
/// from a back-reference, whose text is its group's. A class stands for the
/// texts of its characters only where it has few, as `[bB]` under `-i` does.
/// A line that lacks one of the choices is in no match, so that it need not
/// be searched, as GNU grep does for the one text its own analysis finds.
fn required_choices(hir: &Hir) -> Vec<Choice> {
	let texts = texts(hir);
	let mut choices = texts.required;
	choices.extend(texts.exact.filter(|exact| usable(exact)));
	choices.sort_by_key(|choice| std::cmp::Reverse(strength(choice)));
	choices.truncate(REQUIRED_KEPT);
	for text in choices.iter_mut().flatten() {
		text.truncate(REQUIRED_LEN);
	}
	choices
}

/// What `hir`'s matches are: the texts they are one of where there are few,
/// else the choices every match holds.
fn texts(hir: &Hir) -> Texts {
	let nothing = || Texts { exact: None, required: Vec::new() };
	let exact = |choice: Option<Choice>| Texts { exact: choice, required: Vec::new() };
	match hir.kind() {
		HirKind::Empty | HirKind::Look(_) => exact(Some(vec![Vec::new()])),
		HirKind::Literal(literal) => exact(Some(vec![literal.0.to_vec()])),
		HirKind::Class(class) => exact(class_texts(class)),
		// The text of a back-reference is its group's, not the NUL byte it
		// holds in the syntax tree.
		HirKind::Capture(capture)
			if capture.name.as_deref().is_some_and(|name| name.starts_with(BACKREF_GROUP)) =>
		{
			nothing()
		},
		HirKind::Capture(capture) => texts(&capture.sub),
		HirKind::Repetition(repetition) => {
			if repetition.min == 0 {
				return nothing();
			}
			let sub = texts(&repetition.sub);
			let copies = (repetition.max == Some(repetition.min))
				.then(|| sub.exact.as_ref().and_then(|exact| repeated(exact, repetition.min)))
				.flatten();
			if copies.is_some() {
				return exact(copies);
			}
			let mut required = sub.required;
			required.extend(sub.exact.filter(|exact| usable(exact)));
			Texts { exact: None, required }
		},
		HirKind::Concat(parts) => {
			let mut required = Vec::new();
			// The texts of the parts since the last one that was not exact.
			let mut run = vec![Vec::new()];
			let mut whole = true;
			for part in parts {
				let part = texts(part);
				match part.exact {
					Some(exact) => match product(&run, &exact) {
						Some(next) => run = next,
						None => {
							let before = std::mem::replace(&mut run, exact);
							required.extend(Some(before).filter(|before| usable(before)));
							whole = false;
						},
					},
					None => {
						let before = std::mem::replace(&mut run, vec![Vec::new()]);
						required.extend(Some(before).filter(|before| usable(before)));
						required.extend(part.required);
						whole = false;
					},
				}
			}
			if whole {
				return exact(Some(run));
			}
			required.extend(Some(run).filter(|run| usable(run)));
			Texts { exact: None, required }
		},
		HirKind::Alternation(branches) => {
			let branches: Vec<Texts> = branches.iter().map(texts).collect();
			if branches.iter().all(|branch| branch.exact.is_some()) {
				let all = union(branches.iter().flat_map(|branch| branch.exact.iter().flatten()));
				if all.len() <= REQUIRED_CHOICE {
					return exact(Some(all));
				}
			}
			// A match holds a text of its branch, whichever it is.
			let mut chosen = Vec::new();
			for branch in &branches {
				let Some(choice) = best(branch) else {
					return nothing();
				};
				chosen.extend(choice);
			}
			let chosen = union(chosen.iter());
			let required = if chosen.len() <= REQUIRED_CHOICE { vec![chosen] } else { Vec::new() };
			Texts { exact: None, required }
		},
	}
}

/// The texts that `class` matches, where it has few characters.
fn class_texts(class: &hir::Class) -> Option<Choice> {
	match class {
		hir::Class::Unicode(class) => {
			let count = class.iter().fold(0usize, |count, range| {
				let gap = u32::from(range.end()) - u32::from(range.start());
				count.saturating_add(usize::try_from(gap).unwrap_or(usize::MAX)).saturating_add(1)
			});
			(count <= REQUIRED_CLASS).then(|| {
				class
					.iter()
					.flat_map(|range| range.start()..=range.end())
					.map(|c| c.to_string().into_bytes())
					.collect()
			})
		},
		hir::Class::Bytes(class) => {
			let count: usize = class
				.iter()
				.map(|range| usize::from(range.end() - range.start()) + 1)
				.sum();
			(count <= REQUIRED_CLASS).then(|| {
				class.iter().flat_map(|range| range.start()..=range.end()).map(|b| vec![b]).collect()
			})
		},
	}
}

/// Each text of `before` followed by each of `after`, where there are few
/// and none is long.
fn product(before: &[Vec<u8>], after: &[Vec<u8>]) -> Option<Choice> {
	if before.len().saturating_mul(after.len()) > REQUIRED_CHOICE {
		return None;
	}
	let mut joined = Vec::with_capacity(before.len() * after.len());
	for first in before {
		for second in after {
			if first.len() + second.len() > REQUIRED_PRODUCT_LEN {
				return None;
			}
			joined.push([first.as_slice(), second.as_slice()].concat());
		}
	}
	Some(union(joined.iter()))
}

/// `texts` repeated `copies` times, where that is few and short.
fn repeated(texts: &[Vec<u8>], copies: u32) -> Option<Choice> {
	let mut all = vec![Vec::new()];
	for _ in 0..copies {
		all = product(&all, texts)?;
	}
	Some(all)
}

/// `texts` without repeats, in order.
fn union<'t>(texts: impl Iterator<Item = &'t Vec<u8>>) -> Choice {
	let mut all: Choice = texts.cloned().collect();
	all.sort_unstable();
	all.dedup();
	all
}

/// Whether a choice can be required: it holds a text, and none is empty.
fn usable(choice: &[Vec<u8>]) -> bool {
	!choice.is_empty() && choice.iter().all(|text| !text.is_empty())
}

/// How well a choice tells lines apart: the length of its shortest text, and
/// the fewer texts the better.
fn strength(choice: &[Vec<u8>]) -> (usize, std::cmp::Reverse<usize>) {
	(choice.iter().map(Vec::len).min().unwrap_or(0), std::cmp::Reverse(choice.len()))
}

/// The strongest choice that every match of `texts` holds.
fn best(texts: &Texts) -> Option<Choice> {
	let exact = texts.exact.iter().filter(|exact| usable(exact));
	texts.required.iter().chain(exact).max_by_key(|choice| strength(choice)).cloned()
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

/// `expr` with each back-reference, a group [`name_back_references`] named,
/// written as any text (`(?s-u:.)*`): it matches wherever `expr` can, and
/// maybe elsewhere too, for a back-reference matches some text and any text
/// matches that.
fn without_back_references(expr: &Hir) -> Hir {
	match expr.kind() {
		HirKind::Capture(capture)
			if capture.name.as_deref().is_some_and(|name| name.starts_with(BACKREF_GROUP)) =>
		{
			Hir::repetition(hir::Repetition {
				min:    0,
				max:    None,
				greedy: true,
				sub:    Box::new(Hir::dot(hir::Dot::AnyByte)),
			})
		},
		HirKind::Capture(capture) => Hir::capture(hir::Capture {
			index: capture.index,
			name:  capture.name.clone(),
			sub:   Box::new(without_back_references(&capture.sub)),
		}),
		HirKind::Repetition(repetition) => Hir::repetition(hir::Repetition {
			min:    repetition.min,
			max:    repetition.max,
			greedy: repetition.greedy,
			sub:    Box::new(without_back_references(&repetition.sub)),
		}),
		HirKind::Concat(exprs) => Hir::concat(exprs.iter().map(without_back_references).collect()),
		HirKind::Alternation(exprs) => {
			Hir::alternation(exprs.iter().map(without_back_references).collect())
		},
		HirKind::Empty | HirKind::Literal(_) | HirKind::Class(_) | HirKind::Look(_) => expr.clone(),
	}
}

/// The matcher of the lines that can hold a match of one of `patterns` (as
/// [`Backrefs::new`] wraps them): each read as the automaton there reads it
/// (`fold` for case, `utf8`, `null_data`), with its back-references written
/// as any text and its word edges as empty ([`without_back_references`],
/// [`without_word_edges`]). Every match of a pattern is a match of its
/// relaxed form, so a line this matcher does not match holds no match, and
/// is left out without a search, as GNU grep leaves out a line that its own
/// matcher without back-references rejects. `None` where the matcher does not
/// build, which leaves out no line.
fn relaxed_matcher(
	patterns: &[String],
	fold: bool,
	utf8: bool,
	null_data: bool,
) -> Option<meta::Regex> {
	let config = syntax::Config::new()
		.case_insensitive(fold)
		.unicode(utf8)
		.utf8(false)
		.dot_matches_new_line(null_data);
	let branches = patterns
		.iter()
		.map(|pattern| {
			let hir = syntax::parse_with(pattern, &config).ok()?;
			Some(without_word_edges(&without_back_references(&hir)))
		})
		.collect::<Option<Vec<_>>>()?;
	meta::Regex::builder()
		.configure(
			meta::Regex::config()
				.utf8_empty(false)
				.nfa_size_limit(Some(BACKREF_NFA_SIZE))
				.which_captures(thompson::WhichCaptures::Implicit),
		)
		.build_from_hir(&Hir::alternation(branches))
		.ok()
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
	utf8: bool,
) -> GrepMatcher {
	let words = utf8.then(|| ByteWords::new(compiled, cli.word, cli.line_regexp)).flatten();
	let terminator = if cli.null_data { b'\0' } else { b'\n' };
	GrepMatcher::Rust(RustMatcher { regex, words, backrefs, longest: None, terminator })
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
	let mut loops = Vec::new();
	let mut firsts = Vec::new();
	for (pattern, text) in translated.into_iter().zip(texts) {
		if has_backreference(pattern.as_ref()) {
			let classes = reading.classes(pattern.as_ref().into());
			let named = name_back_references(&classes).read(&reading);
			written.push(named.pattern);
			loops.push(named.loops);
			firsts.push(named.first);
		} else {
			plain.push(pattern);
			plain_texts.push(text.as_str());
		}
	}
	let backrefs = if written.is_empty() {
		None
	} else {
		Some(Backrefs::new(
			&written,
			&loops,
			&firsts,
			cli.word,
			cli.line_regexp,
			ignore_case,
			utf8,
			cli.null_data,
		)?)
	};
	Ok((plain, plain_texts, backrefs))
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

	// The translators read text: outside a UTF-8 locale (the C locale) each
	// byte is a character, as GNU grep reads it, and in a UTF-8 one a byte that
	// is not UTF-8 stands in as a character no pattern holds.
	let reading = PatternReading::new(patterns, utf8, ignore_case);
	let texts: Vec<String> = patterns.iter().map(|pattern| reading.text(pattern)).collect();

	// Under `-v` or `-L` an empty pattern list (`-f` of an empty file) is still
	// searched, and must match nothing. `grep-regex` folds case by parsing the
	// patterns joined by `|`, which for none is the empty regex: it matches
	// every line. Unfolded, the list compiles to an empty alternation. In a
	// UTF-8 locale the patterns hold GNU's case counterparts, which the
	// matcher's own case folding would widen ([`PatternReading::finish`]).
	let fold = ignore_case && !utf8;
	// Under `-z` a record may hold newlines, and `-x` takes the whole record.
	let whole = cli.line_regexp && cli.null_data;
	let mut builder = RegexMatcherBuilder::new();
	builder
		.case_insensitive(fold && !patterns.is_empty())
		.unicode(utf8)
		.word(cli.word && !cli.line_regexp)
		.whole_line(cli.line_regexp && !whole);
	if cli.null_data {
		// `.` matches a newline inside a record, also in a pattern with an anchor
		// (`^a.b$` on `a`, newline, `b`), which it did not without this.
		builder.line_terminator(Some(b'\0')).dot_matches_new_line(true);
	}
	if mode == MatchMode::Fixed {
		let escaped: Vec<String> =
			texts.iter().map(|text| reading.read(regex::escape(text).into())).collect();
		return builder
			.build_many(&whole_records(&escaped, whole))
			.map(|matcher| {
				let longest = build_longest(prints_matches, &escaped, cli, fold, utf8);
				(rust_matcher(Some(matcher), &escaped, None, cli, utf8), longest)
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
	if mode == MatchMode::Default {
		// BRE is a distinct dialect, not ERE with different escaping: `\+` is
		// the operator and a bare `+` is a literal. Translating through the
		// shared BRE module is what makes `grep 'fo+'` mean "fo+" and
		// `grep '^+'` mean a leading plus, as GNU and BSD grep both do.
		//
		// The ORIGINAL patterns are handed to the fallback: a literal match of
		// a pattern the engine refuses has to be the user's own text.
		let translated: Vec<String> = texts
			.iter()
			.map(|text| {
				bre::check_brackets(text, ignore_case)?;
				bre::bre_to_ere(
					text,
					bre::Backrefs::Unsupported,
					bre::LoneBrace::Literal,
					bre::Haystack::Lines,
					escape_interval,
				)
			})
			.collect::<Result<_, _>>()
			.map_err(|e: bre::BreError| e.message().to_owned())?;
		// The `regex` crate cannot run a back-reference: `Backrefs` searches the
		// patterns that hold one, and the `regex` crate the others.
		let (translated, texts, backrefs) =
			split_back_references(translated, &texts, &reading, cli, ignore_case, utf8)?;
		if translated.is_empty() && backrefs.is_some() {
			return Ok((rust_matcher(None, &translated, backrefs, cli, utf8), None));
		}
		if letters {
			let with_letters: Vec<String> =
				translated.iter().map(|ere| reading.read(ere.into())).collect();
			let bounded = utf8_alpha_builder(&builder);
			if let Ok((matcher, sanitized)) =
				build_default_matcher(&bounded, &with_letters, &texts, &reading, TooBig::Refused, whole)
			{
				let compiled = sanitized.as_deref().unwrap_or(&with_letters);
				let longest = build_longest(prints_matches, compiled, cli, fold, utf8);
				let matcher = rust_matcher(Some(matcher), compiled, backrefs, cli, utf8);
				return Ok((matcher, longest));
			}
		}
		let translated: Vec<String> =
			translated.iter().map(|ere| reading.read_ascii_classes(ere.into())).collect();
		let (matcher, sanitized) =
			build_default_matcher(&builder, &translated, &texts, &reading, TooBig::Literal, whole)?;
		let compiled = sanitized.as_deref().unwrap_or(&translated);
		let longest = build_longest(prints_matches, compiled, cli, fold, utf8);
		let matcher = rust_matcher(Some(matcher), compiled, backrefs, cli, utf8);
		return Ok((matcher, longest));
	}

	// The `regex` crate reads an ERE's repetition otherwise than GNU grep: it
	// refuses `{a}` and `*x`. The translation reads each as GNU does, and a
	// bracket expression GNU refuses is refused first.
	let translated = texts
		.iter()
		.map(|text| {
			bre::check_brackets(text, ignore_case)?;
			bre::ere_to_rust(text, escape_interval)
		})
		.collect::<Result<Vec<_>, _>>()
		.map_err(|e: bre::BreError| e.message().to_owned())?;
	// The `regex` crate cannot run a back-reference: `Backrefs` searches the
	// patterns that hold one, and the `regex` crate the others.
	let (translated, _, backrefs) =
		split_back_references(translated, &texts, &reading, cli, ignore_case, utf8)?;
	if translated.is_empty() && backrefs.is_some() {
		return Ok((rust_matcher(None, &translated, backrefs, cli, utf8), None));
	}
	if letters {
		let with_letters: Vec<String> =
			translated.iter().map(|ere| reading.read((&**ere).into())).collect();
		if let Ok(matcher) = utf8_alpha_builder(&builder).build_many(&whole_records(&with_letters, whole)) {
			let longest = build_longest(prints_matches, &with_letters, cli, fold, utf8);
			let matcher = rust_matcher(Some(matcher), &with_letters, backrefs, cli, utf8);
			return Ok((matcher, longest));
		}
	}
	let patterns: Vec<String> =
		translated.iter().map(|ere| reading.read_ascii_classes((&**ere).into())).collect();

	builder
		.build_many(&whole_records(&patterns, whole))
		.map(|matcher| {
			let longest = build_longest(prints_matches, &patterns, cli, fold, utf8);
			(rust_matcher(Some(matcher), &patterns, backrefs, cli, utf8), longest)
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
	/// Failure mode: a BRE with a back-reference was searched as its own
	/// text, so `\(a\)\1` matched `x\(a\)\1y` and no `aa`, and an ERE with one
	/// was refused, exit 2. Each other expectation is GNU grep 3.11's.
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
	}

	/// A search that holds a back-reference after a repetition of a group
	/// that can match the empty text ends, however long the line. It once took
	/// exponentially many steps on `\(a*\)*\1b` and was refused, exit 2, with
	/// a message that names back-references, where GNU grep 3.11 selects the
	/// line or not as the pattern says, in a BRE and in an ERE alike. Each
	/// expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_after_a_nested_repetition_ends_as_gnu_does() {
		let x = |run: usize, end: &str| format!("x{}{end}\n", "a".repeat(run));
		let a = |run: usize, end: &str| format!("{}{end}\n", "a".repeat(run));
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &[&b"-c"[..], br"\(a*\)*\1b"][..], x(40, "c"), (1, "0\n".to_owned())),
			("C", &[b"-c", br"\(a*\)*\1b"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1b"], x(200, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1b"], x(40, "b"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)\+\1b"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(\(a*\)*\)*\1b"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\(a*\)*\1b"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a\|aa\)*\1b"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(.*\)*\1b"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*b\1"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"^\(a*\)*\1b$"], a(25, ""), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\(b*\)*\1\2c"], x(40, "b"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1$"], x(40, "c"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-o", br"\(a*\)*\1"], a(40, "b"), (0, a(40, ""))),
			("C.UTF-8", &[b"-o", br"\(a*\)*\1b"], x(40, "b"), (0, a(40, "b"))),
			("C.UTF-8", &[b"-cE", br"(a*)*\1b"], x(40, "c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-cE", br"(a*)*\1b"], x(40, "b"), (0, "1\n".to_owned())),
		] {
			let (code, out, err) = run_bytes(args, stdin.as_bytes(), locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!(
				(code, out.as_slice()),
				(expected.0, expected.1.as_bytes()),
				"LC_ALL={locale} grep {shown:?} on {stdin:?}: {err}"
			);
		}
	}

	/// A turn of a group under an interval with optional turns (`\{1,2\}`) that
	/// matches the empty text, after a turn that matched, is no turn, as in GNU
	/// grep 3.11: the groups keep the text of the turn before, so
	/// `\(\(a\)\?\)\{1,2\}\1\2` counts `0` on `aa` (it needs `aaa`), not `1`. A
	/// turn under a loop (`\(a*\)*\1b` counts `1` on `ab`), or of a group no
	/// back-reference reads, is taken as before. Failure mode: the search took the
	/// empty turn and read the group as the empty text. Each expectation is GNU
	/// grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_empty_turn_after_a_turn_of_a_group_under_an_optional_interval_is_no_turn() {
		for (args, stdin, expected) in [
			// A turn that matches the empty text after one that matched is no turn: the
			// groups keep the text of the turn before.
			(&[&b"-c"[..], br"\(\(a\)\?\)\{1,2\}\1\2"][..], &b"\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(\(a\)\?\)\{1,2\}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{1,2\}\1\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{1,2\}\1\2"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{1,2\}\1\2"], b"aab\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\{0,1\}\)\{1,2\}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\{0,1\}\)\{1,2\}\1\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(ab\)\?\)\{1,2\}\1\2"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(\(ab\)\?\)\{1,2\}\1\2"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\|b\)\?\)\{1,2\}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\|b\)\?\)\{1,2\}\1\2"], b"abb\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\|b\)\?\)\{1,2\}\1\2"], b"aabb\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{1,2\}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{1,2\}\1\2"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{1,2\}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{1,2\}\1\2"], b"aab\n", (1, b"0\n")),
			(&[b"-cE", br"((a)?){1,2}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-cE", br"((a)?){1,2}\1\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-o", br"\(\(a\)\?\)\{1,2\}\1\2"], b"aa\n", (1, b"")),
			(&[b"-o", br"\(\(a\)\?\)\{1,2\}\1\2"], b"aaa\n", (0, b"aaa\n")),
			// A turn under a loop, or of a group no back-reference reads, or that matches
			// text, is taken as before.
			(&[b"-c", br"\(a\(b\)\?\)\{1,2\}\2"], b"abab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{1,2\}\2"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{1,2\}\3"], b"abab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{1,2\}\3"], b"xabab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{1,2\}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(a*\)*\1b"], b"ab\n", (0, b"1\n")),
			(&[b"-o", br"\(a\|\)*\1"], b"ababab\n", (0, b"a\na\na\n")),
			(&[b"-o", br"\(a*\)*\1b"], b"ab\n", (0, b"ab\n")),
			(&[b"-x", br"\(a*\)*\1b"], b"ab\n", (0, b"ab\n")),
			(&[b"-w", br"\(a*\)*\1b"], b"ab\n", (0, b"ab\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// A search that holds a back-reference keeps what one start explores within
	/// a bound of memory, and a start that would take more ends the search,
	/// exit 2, with a message that names back-references: `\(a*\)*\1c` on
	/// 4,000 `a`, `b` and `c` would take gigabytes (no `c` can follow what the
	/// group and its back-reference match, and a line without a `c` is left
	/// out of the search, as `\(a*\)*\1b` on `x`, 4,000 `a` and `c` was).
	/// Nothing is required of a match where its only text is a class of nearly
	/// every character, where the repetition of the text may not turn (`b\?`),
	/// or where an alternative holds none. A line within the bound is
	/// searched, and so is a file of many such lines, each from an empty memo,
	/// and a line of 400,000 starts that each enter a union and find nothing,
	/// whose memo is dropped from one start to the next. Failure mode: the
	/// memory grew with the line until a pod that ran other work gave out.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_search_that_would_outgrow_its_memory_ends_with_an_error() {
		let x = |run: usize, end: &str| format!("x{}{end}\n", "a".repeat(run));
		let a = |run: usize| format!("{}bc\n", "a".repeat(run));
		for (args, stdin) in [
			(&[&b"-c"[..], br"\(a\+\)*\1c"][..], a(4000)),
			(&[b"-o", br"\(a\+\)*\1c"], a(4000)),
			(&[b"-c", br"\(a\+\)*\1\(c\|d\)"], a(4000)),
			(&[b"-c", br"\(a\+\)*\1[^ab]"], a(4000)),
		] {
			let (code, out, err) = run_bytes(args, stdin.as_bytes(), "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!((code, out.as_slice()), (2, &b""[..]), "grep {shown:?}: {err}");
			assert!(err.starts_with("grep: (standard input): "), "{err}");
			assert!(err.contains("back-reference"), "{err}");
			assert_eq!(err.lines().count(), 1, "{err}");
		}
		for (args, stdin) in [
			(&[&b"-c"[..], br"\(a*\)*\1b"][..], x(120, "c")),
			(&[b"-c", br"\(a*\)*\1b"], x(120, "c").repeat(300)),
			(&[b"-c", br"\(a*\)*\(a*\)*\1\2b"], x(20, "c").repeat(300)),
		] {
			let (code, out, err) = run_bytes(args, stdin.as_bytes(), "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!((code, out.as_slice()), (1, &b"0\n"[..]), "grep {shown:?}: {err}");
		}
		// A line of 400,000 starts that each enter a union and find nothing: the
		// memo of a start is dropped, so the line holds no more than one start
		// does.
		let long = |first: &str, last: &str| format!("{first}{}{last}\n", "ab".repeat(400_000));
		for (args, stdin, expected) in [
			(&[&b"-c"[..], br"\(ab\?\)\1y"][..], long("y", ""), (1, "0\n")),
			(&[b"-c", br"\(a\|ab\)\1y"], long("y", ""), (1, "0\n")),
			(&[b"-c", br"\(ab\?\)\1y"], long("", "y"), (0, "1\n")),
			(&[b"-o", br"\(ab\?\)\1y"], long("", "y"), (0, "ababy\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin.as_bytes(), "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			assert_eq!(
				(code, out.as_slice()),
				(expected.0, expected.1.as_bytes()),
				"grep {shown:?} on a line of {} bytes: {err}",
				stdin.len()
			);
		}
	}

	/// A match that a pattern tried where its first candidate starts found stays
	/// when another pattern of the list reaches the bound of memory on the same
	/// line: `-e '\(a\|\)\{2\}\1x' -e '\(a\+\)*\1c'` counts `1` on `aaax`, 4,000 `a`
	/// and `bc`, as GNU grep 3.11 counts it, where the second pattern alone ends
	/// the search with an error. Failure mode: the error took the match away.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_match_found_before_another_pattern_reaches_the_memory_bound_is_kept() {
		let line = format!("aaax{}bc\n", "a".repeat(4000));
		let (code, out, err) = run_bytes(
			&[&b"-c"[..], b"-e", br"\(a\|\)\{2\}\1x", b"-e", br"\(a\+\)*\1c"],
			line.as_bytes(),
			"C.UTF-8",
		)
		.await;
		assert_eq!((code, out.as_slice()), (0, &b"1\n"[..]), "{err}");
		let (code, out, err) =
			run_bytes(&[&b"-c"[..], br"\(a\+\)*\1c"], line.as_bytes(), "C.UTF-8").await;
		assert_eq!((code, out.as_slice()), (2, &b""[..]), "{err}");
		assert!(err.contains("back-reference"), "{err}");
	}

	/// The starts of one line do not add up to the bound of memory: a line of
	/// 400 starts that each find nothing after 5,000 unions, 2 MB in all
	/// (`\(a\)x*\1[^ax]` on 400 of `a` and 5,000 `x`, then a `b` that no start
	/// reaches), is counted `0` as GNU grep 3.11 counts it, and with `-v`
	/// selected, alone and in a file of three such lines of 250 starts. A file
	/// of 300 lines of 100 `a`, `b` and `c` for `\(a\+\)*\1c`, each of which
	/// leaves a memo that no other line meets and none of which holds a match,
	/// is counted `0` (GNU grep does not answer the file in 10 s). Without the
	/// `b` the relaxed matcher rejects the line. Failure mode: the memo was kept from
	/// one start to the next once a start left 4,096 configurations, so that
	/// the starts of a line added up to the bound and the line ended with the
	/// error, exit 2.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn the_starts_of_a_back_reference_search_do_not_add_up_to_its_bound() {
		let line = |count: usize, end: &str| {
			format!("{}{end}\n", format!("a{}", "x".repeat(5000)).repeat(count))
		};
		let mut failed = Vec::new();
		for (args, stdin, expected) in [
			(&[&b"-c"[..], br"\(a\)x*\1[^ax]"][..], line(400, "b"), (1, "0\n")),
			(&[b"-vc", br"\(a\)x*\1[^ax]"], line(400, "b"), (0, "1\n")),
			(&[b"-c", br"\(a\)x*\1[^ax]"], line(250, "b").repeat(3), (1, "0\n")),
			(&[b"-c", br"\(a\)x*\1[^ax]"], line(400, ""), (1, "0\n")),
			(&[b"-vc", br"\(a\)x*\1[^ax]"], line(400, ""), (0, "1\n")),
			(&[b"-c", br"\(a\+\)*\1c"], format!("{}bc\n", "a".repeat(100)).repeat(300), (1, "0\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin.as_bytes(), "C.UTF-8").await;
			if (code, out.as_slice()) != (expected.0, expected.1.as_bytes()) {
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let out = String::from_utf8_lossy(&out);
				failed.push(format!("grep {shown:?} on {} bytes: exit {code} {out:?}: {err}", stdin.len()));
			}
		}
		assert!(failed.is_empty(), "{}", failed.join("\n"));
	}

	/// A line that the patterns read without their back-references do not
	/// match is not searched, as GNU grep does not search it. `\(a*\)[ax]*\1[^ax]`
	/// on 1,000 `a` and 2,000 `x`, which holds no byte outside `a` and `x` and
	/// so no match, counts `0` in the C locale, as GNU grep 3.11 counts it,
	/// where the one start of the search passed the bound of memory and the
	/// search ended with the error; so for `-v` (the line is selected), `-w`,
	/// `-x`, `-E`, 2,000 `a` and 4,000 `x`, and the patterns of 4,000 `a` that
	/// need a byte other than `a` (GNU grep has no answer for the long lines
	/// in `C.UTF-8`, where it runs out of memory or takes more than 10 s, so
	/// those rows are what no match gives). A line that holds the byte is
	/// searched and its match found
	/// (`aaxxb`), also under `-x`, `-w` and `-o`, with a character outside
	/// `a` and `x`, with a byte that is not UTF-8 in the C locale (a character
	/// there), and under `-i` in a UTF-8 locale, where `[^ax]` leaves out `A`
	/// and `X` as well; in a UTF-8 locale a byte that is not UTF-8 is not a
	/// `[^ax]`, as in GNU grep (`0`). Failure mode: the search ran on such a
	/// line and ended with the error, exit 2.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_search_leaves_out_a_line_that_its_patterns_without_back_references_reject()
	 {
		let line = |a: usize, x: usize, end: &str| {
			format!("{}{}{end}\n", "a".repeat(a), "x".repeat(x)).into_bytes()
		};
		let mut failed = Vec::new();
		for (locale, args, stdin, expected) in [
			("C", &[&b"-c"[..], br"\(a*\)[ax]*\1[^ax]"][..], line(1000, 2000, ""), (1, "0\n")),
			("C", &[b"-c", br"\(a*\)[ax]*\1[^ax]"], line(2000, 4000, ""), (1, "0\n")),
			("C", &[b"-vc", br"\(a*\)[ax]*\1[^ax]"], line(1000, 2000, ""), (0, "1\n")),
			("C", &[b"-wc", br"\(a*\)[ax]*\1[^ax]"], line(1000, 2000, ""), (1, "0\n")),
			("C", &[b"-xc", br"\(a*\)[ax]*\1[^ax]"], line(1000, 2000, ""), (1, "0\n")),
			("C", &[b"-c", br"\(a*\)x*\1[^ax]"], line(1000, 2000, ""), (1, "0\n")),
			("C", &[b"-cE", br"(a*)[ax]*\1[^ax]"], line(1000, 2000, ""), (1, "0\n")),
			("C.UTF-8", &[b"-c", br"\(a*\)[ax]*\1[^ax]"], line(1000, 2000, ""), (1, "0\n")),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1[^a]"], line(4000, 0, ""), (1, "0\n")),
			("C.UTF-8", &[b"-o", br"\(a*\)*\1[^a]"], line(4000, 0, ""), (1, "")),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1\(b\|[^a]\)"], line(4000, 0, ""), (1, "0\n")),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1b\?[^a]"], line(4000, 0, ""), (1, "0\n")),
			("C", &[b"-c", br"\(a*\)[ax]*\1[^ax]"], line(2, 2, "b"), (0, "1\n")),
			("C.UTF-8", &[b"-c", br"\(a*\)[ax]*\1[^ax]"], line(2, 2, "b"), (0, "1\n")),
			("C.UTF-8", &[b"-xc", br"\(a*\)[ax]*\1[^ax]"], line(2, 2, "b"), (0, "1\n")),
			("C.UTF-8", &[b"-wc", br"\(a*\)[ax]*\1[^ax]"], line(2, 2, "b"), (0, "1\n")),
			("C.UTF-8", &[b"-o", br"\(a*\)[ax]*\1[^ax]"], line(2, 2, "b"), (0, "aaxxb\n")),
			("C", &[b"-c", br"\(a\+\)[ax]*\1c"], line(3, 2, "bc"), (1, "0\n")),
			("C", &[b"-c", br"\(a\+\)[ax]*\1c"], line(2, 0, "c"), (0, "1\n")),
			("C", &[b"-c", br"\(a\+\)*\1c"], line(3, 0, "bc"), (1, "0\n")),
			("C.UTF-8", &[b"-ic", br"\(a*\)[ax]*\1[^ax]"], b"AAXX\n".to_vec(), (1, "0\n")),
			("C.UTF-8", &[b"-ic", br"\(a*\)[ax]*\1[^ax]"], b"AAXXB\n".to_vec(), (0, "1\n")),
			("C.UTF-8", &[b"-c", br"\(a*\)[ax]*\1[^ax]"], b"aax\xc3\xa9\n".to_vec(), (0, "1\n")),
			("C", &[b"-c", br"\(a*\)[ax]*\1[^ax]"], b"aax\xe9\n".to_vec(), (0, "1\n")),
			("C.UTF-8", &[b"-c", br"\(a*\)[ax]*\1[^ax]"], b"aax\xff\n".to_vec(), (1, "0\n")),
		] {
			let (code, out, err) = run_bytes(args, &stdin, locale).await;
			if (code, out.as_slice()) != (expected.0, expected.1.as_bytes()) {
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let out = String::from_utf8_lossy(&out);
				failed.push(format!(
					"LC_ALL={locale} grep {shown:?} on {} bytes: exit {code} {out:?}: {err}",
					stdin.len()
				));
			}
		}
		assert!(failed.is_empty(), "{}", failed.join("\n"));
	}

	/// The bound of memory is on what one start explores, not on the starts of
	/// a line. The 8 starts of `(a)x*\1[^ax]` on 8 of `a` and 5,000 `x`, which
	/// share no configuration, are searched within 1 MiB, where the memos of
	/// all of them would not fit. A start that alone needs more than the bound
	/// (`(a)x*\1[^ax]` on one `a` and 5,000 `x` within 64 KiB) is refused. Where
	/// what the starts before a start left in the memo is more than the bound,
	/// the memo is dropped and the start runs again, and finds what it finds:
	/// the memo of 40,000 configurations that stand for such starts, within
	/// 1 MiB, does not end the search of a start that needs a few hundred.
	#[test]
	fn the_bound_of_a_back_reference_search_is_on_one_start_and_not_on_a_line() {
		let backrefs_in = |limit: usize| {
			let written = name_back_references(r"(a)x*\1[^ax]").pattern;
			let mut backrefs =
				Backrefs::new(&[written], &[Vec::new()], &[None], false, false, false, true, false)
				.expect("a pattern with a back-reference to a group it holds");
			// The lines are of `a` and `x` alone, which the relaxed matcher
			// rejects: the memo is what is tried.
			backrefs.relaxed = None;
			backrefs.memo_limit = limit;
			backrefs
		};
		let search = |limit: usize, line: &[u8]| {
			backrefs_in(limit)
				.find_at(line, 0, line.len(), false)
				.map(|found| found.map(|found| (found.start(), found.end())))
		};
		let line = |count: usize| ("a".to_owned() + &"x".repeat(5000)).repeat(count).into_bytes();
		assert_eq!(search(1 << 20, &line(8)).ok(), Some(None));
		assert_eq!(search(64 << 10, &line(1)).ok(), None);

		let backrefs = backrefs_in(1 << 20);
		let mut cache = BackrefCache {
			slots:    vec![None; backrefs.targets.len()],
			explored: (0..40_000).map(|at| (StateID::ZERO, at, 0)).collect(),
			readings: FxHashMap::default(),
			values:   Vec::new(),
			stack:    Vec::new(),
		};
		let haystack = ("a".to_owned() + &"x".repeat(300)).into_bytes();
		let mut running = BackrefSearch {
			backrefs: &backrefs,
			haystack: &haystack,
			cache: &mut cache,
			reading: UNREAD,
			readings_at_start: 0,
			reused: false,
		};
		assert!(matches!(running.start(0, false, &[backrefs.nfa.start_anchored()]), Ok(None)));
		assert!(running.cache.explored.is_empty());
	}

	/// A line that lacks a text every match of a back-reference pattern holds
	/// is not searched, as GNU grep 3.11 does not search it: `\(a*\)*\1b` on
	/// `x`, 4,000 `a` and `c` counts `0` at once, and with `-v` selects the
	/// line, and so for `-x`, `-w`, `-i` (the text `B` is `b` or `B`) and `-o`.
	/// A text is required only where every match holds it: a line that holds
	/// it is searched, and not one is left out for a text that an alternative,
	/// an optional part or a repetition that may not turn does not hold. A text
	/// is read as the locale reads it (a character or the bytes of one). Each
	/// expectation is GNU grep 3.11's. Failure mode: the search ran on such a
	/// line until its memory was gone, and was refused.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_search_leaves_out_a_line_that_lacks_a_text_every_match_holds() {
		let x = |run: usize, end: &[u8]| [&b"x"[..], "a".repeat(run).as_bytes(), end, &b"\n"[..]].concat();
		let a = |run: usize, end: &[u8]| ["a".repeat(run).as_bytes(), end, &b"\n"[..]].concat();
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &[&b"-c"[..], br"\(a*\)*\1b"][..], x(4000, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\(a*\)*\1\2b"], x(400, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(.*\)*\1b"], x(4000, b"c"), (1, "0\n".to_owned())),
			("C", &[b"-c", br"\(a*\)*\1b"], x(4000, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-cE", br"(a*)*\1b"], x(4000, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-vc", br"\(a*\)*\1b"], x(4000, b"c"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-xc", br"\(a*\)*\1b"], x(4000, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-wc", br"\(a*\)*\1b"], x(4000, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-ic", br"\(a*\)*\1B"], x(4000, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1\(b\|c\)"], x(4000, b"d"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1b\{2\}"], x(4000, b"b"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1bc"], x(4000, b"b"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-o", br"\(a*\)*\1b"], x(4000, b"c"), (1, "".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1b"], x(400, b"b"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-o", br"\(a*\)*\1b"], x(40, b"b"), (0, format!("{}b\n", "a".repeat(40)))),
			("C.UTF-8", &[b"-c", br"\(a\)\1b"], a(0, b"abab"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a\)\1b"], a(0, b"aab"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-ic", br"\(a*\)*\1B"], x(40, b"b"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1\(b\|c\)"], x(40, b"c"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1\(b\|[^a]\)"], a(40, b""), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a*\)*\1\(b\|[^a]\)"], a(40, b"x"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a\)\1b\{0,1\}c"], a(0, b"aac"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a\)\1b*c"], a(0, b"aac"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a\)\1\(b\)*c"], a(0, b"aac"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", br"\(a\)\1b\?c"], a(0, b"aac"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-cE", br"(a)\1c|d"], a(0, b"d"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-cE", br"(a)\1c|d"], a(0, b"aac"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-cE", br"(a)\1c|d"], a(0, b"x"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", b"-e", br"\(a*\)*\1b", b"-e", b"c"], x(4000, b"c"), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-ic", "\\(a*\\)*\\1\u{19b}".as_bytes()], x(40, "\u{a7dc}".as_bytes()), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-ic", "\\(a*\\)*\\1\u{19b}".as_bytes()], x(40, "\u{19b}".as_bytes()), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-ic", "\\(a*\\)*\\1\u{19b}".as_bytes()], x(4000, b"c"), (1, "0\n".to_owned())),
			("C", &[b"-c", "\\(a*\\)*\\1\u{e9}".as_bytes()], x(4000, b"c"), (1, "0\n".to_owned())),
			("C.UTF-8", &[b"-c", "\\(a*\\)*\\1\u{e9}".as_bytes()], x(40, "\u{e9}".as_bytes()), (0, "1\n".to_owned())),
			("C.UTF-8", &[b"-c", "\\(a*\\)*\\1\u{e9}".as_bytes()], x(4000, b"c"), (1, "0\n".to_owned())),
			("C", &[b"-c", "\\(a*\\)*\\1\u{e9}".as_bytes()], x(40, "\u{e9}".as_bytes()), (0, "1\n".to_owned())),
			("C", &[b"-c", "\\(a*\\)*\\1\u{e9}".as_bytes()], x(4000, b"\xc3"), (1, "0\n".to_owned())),
		] {
			let (code, out, err) = run_bytes(args, &stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let end = stdin[stdin.len().saturating_sub(12)..].escape_ascii();
			assert_eq!(
				(code, out.as_slice()),
				(expected.0, expected.1.as_bytes()),
				"LC_ALL={locale} grep {shown:?} on {} bytes ending {end}: {err}",
				stdin.len()
			);
		}
	}

	/// The texts a back-reference search requires of a line are texts every
	/// match holds, and the matcher of the patterns without their
	/// back-references rejects no line that holds a match: for each pattern
	/// below, and for a list of two, in a UTF-8 locale, with `-i` in the C
	/// locale, with `-x`, with `-i` in a UTF-8 locale (each pattern read as the
	/// shell reads it, with the case counterparts), with `-w` and with `-z` in a
	/// UTF-8 locale, every line of up to five characters of a small alphabet
	/// (with an upper case letter, for `-i`, and a newline, for `-z`, where `.`
	/// matches it) gives the same match whether the search leaves out the lines
	/// that lack a required text or that the relaxed matcher rejects, or
	/// searches them all. Failure mode: a line that holds a match left out.
	#[test]
	fn the_texts_a_back_reference_search_requires_never_leave_out_a_line_with_a_match() {
		let lines_of = |alphabet: &[u8]| {
			let mut lines: Vec<Vec<u8>> = vec![Vec::new()];
			let mut from = 0;
			for _ in 0..5 {
				let to = lines.len();
				for index in from..to {
					for &letter in alphabet {
						let mut line = lines[index].clone();
						line.push(letter);
						lines.push(line);
					}
				}
				from = to;
			}
			lines
		};
		let lines = lines_of(b"abcB");
		let lines_with_newline = lines_of(b"abcB\n");
		let singles = [
			r"(a)\1b",
			r"(a*)*\1b",
			r"(a|b)\1c",
			r"(a|bc)\1b",
			r"(a)\1(b|c)",
			r"(a)\1b?c",
			r"(a)\1b*c",
			r"(a)\1b{0,2}c",
			r"(a)\1b{2}c",
			r"(a)\1(bc)+b",
			r"(a)\1(?:bc){2}",
			r"(a)\1[bc]",
			r"(a)\1[^a]",
			r"(a)\1(b|[^a])",
			r"(a)\1(b|)c",
			r"(a)\1(?:b|c|a)c",
			r"(ab)\1",
			r"b(a*)\1c",
			r"(a)(b)\2\1c",
			r"(a|b|c)\1",
			r"^(a)\1b$",
			r"(a)\1\bb",
			r"((a)|b)c\1",
			r"(a)\1(?:bc*c|cb*b)",
			r"(a)\1[ab][ab][ab][ab][ab]c",
			r"(a).\1b",
			r"(a|){2}\1b",
			r"(a|){2}\1",
			r"(a|){2}\1|z*",
			r"(a|){2}\1x|z*",
			r"a*(a){2}\1",
			r"(ab*){2}\1",
		];
		let lists: Vec<Vec<&str>> = singles
			.iter()
			.map(|pattern| vec![*pattern])
			// Both patterns number their groups from 1.
			.chain([vec![r"(a)\1b", r"b(a*)\1c"]])
			.collect();
		for patterns in lists {
			for (ignore_case, line_regexp, utf8, word, null_data) in [
				(false, false, true, false, false),
				(true, false, false, false, false),
				(false, true, true, false, false),
				(true, false, true, false, false),
				(false, false, true, true, false),
				(false, false, true, false, true),
			] {
				let bytes: Vec<Vec<u8>> = patterns
					.iter()
					.map(|pattern| pattern.as_bytes().to_vec())
					.collect();
				let reading = PatternReading::new(&bytes, utf8, ignore_case);
				// Each pattern as the search reads it: where GNU grep tries it at the first start
				// only or where its first candidate starts (`(a|){2}\1`, `(a|){2}\1b`), and where
				// a loop takes its run whole (`a*(a){2}\1`, `(ab*){2}\1`).
				let (mut written, mut loops, mut firsts) = (Vec::new(), Vec::new(), Vec::new());
				for &pattern in &patterns {
					let named = name_back_references(&reading.classes(pattern.into())).read(&reading);
					written.push(named.pattern);
					loops.push(named.loops);
					firsts.push(named.first);
				}
				let with = Backrefs::new(
					&written, &loops, &firsts, word, line_regexp, ignore_case, utf8, null_data,
				)
				.expect("patterns with back-references to groups they hold");
				let mut without = with.clone();
				without.required = vec![Vec::new()].into();
				without.relaxed = None;
				for line in if null_data { &lines_with_newline } else { &lines } {
					let ends = |searches: &Backrefs| {
						searches
							.find_at(line, 0, line.len(), true)
							.expect("a line this short is within the memory bound")
							.map(|found| (found.start(), found.end()))
					};
					assert_eq!(
						ends(&with),
						ends(&without),
						"{patterns:?} (-i {ignore_case}, -x {line_regexp}, -w {word}, -z {null_data}) \
						 on {}",
						line.escape_ascii()
					);
				}
			}
		}
	}

	/// GNU grep 3.11 tries a pattern that can match the empty text, each
	/// back-reference matching any text, only where its first candidate starts:
	/// at the start of the line, or where `-o` goes on. Where an empty
	/// alternative or a `?` is cut away from such a pattern, so is the search:
	/// `\(a\|\)\{2\}\1` counts `0` on `xaaa` and prints `aaa` twice for six `a`.
	/// Failure mode: it matched `aaa` after the `x`. Each expectation is GNU grep
	/// 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_pattern_that_can_be_empty_is_tried_where_the_search_starts_only() {
		for (args, stdin, expected) in [
			// An interval over a group with an empty alternative or a `?`, which the search
			// reads without the empty turn, is tried at the first start only.
			(&[&b"-c"[..], br"\(a\|\)\{2\}\1"][..], &b"xaaa\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(a\|\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1"], b"aaab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1"], b"baaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1"], b"xxaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1"], b"axaaa\n", (1, b"0\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1"], b"aaaaaa\n", (0, b"aaa\naaa\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1"], b"aaabaaa\n", (0, b"aaa\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1"], b"aaaaaaa\n", (0, b"aaa\naaa\n")),
			(&[b"-c", br"\(a\|b\|\)\{2\}\1"], b"xabb\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|b\|\)\{2\}\1"], b"abb\n", (0, b"1\n")),
			(&[b"-o", br"\(a\|b\|\)\{2\}\1"], b"aabaab\n", (1, b"")),
			(&[b"-o", br"\(a\|b\|\)\{2\}\1"], b"abbabb\n", (0, b"abb\nabb\n")),
			(&[b"-c", br"\(a\?\)\{2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-o", br"\(a\?\)\{2\}\1"], b"aaaaaaa\n", (0, b"aaa\naaa\n")),
			(&[b"-cE", br"(a|){2}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\|b\)\?\)\{2\}\1"], b"aabb\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\|b\)\?\)\{2\}\1"], b"abb\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\|b\)\?\)\{2\}\1"], b"xabb\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{0,2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|zz"], b"xaaa\n", (1, b"0\n")),
			// Not at the first start only: where the first candidate is later, a `?` around a
			// group a back-reference names, and a letter before the interval.
			(&[b"-c", br"\(a\|\)\{2\}\1b"], b"xaaab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1$"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1\2"], b"xaaaa\n", (0, b"1\n")),
			(&[b"-c", br"x\(a\|\)\{2\}\1"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"x\(a\|\)\{2\}\1"], b"axaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\>"], b"xaaa\n", (0, b"1\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// GNU grep 3.11 tries a pattern where its first candidate starts: the first
	/// start where the pattern, each back-reference matching any text, matches.
	/// Where the interval over a group with an empty alternative starts the
	/// pattern, that holds when the pattern cannot be empty too: `\(a\|\)\{2\}\1x`
	/// counts `0` on `xaaax`, where `x` is the first candidate, and `1` on
	/// `caaax`, where `c` is not one; `\(a\|\)\{2\}\1\>` counts `0` on `a aaa`. Failure
	/// mode: the search went on past the first candidate and matched `aaax`. A group
	/// after the interval that no back-reference names (`\(a\|\)\{2\}\1\(x\)`) changes
	/// nothing. Each expectation is GNU grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_pattern_is_tried_where_its_first_candidate_starts() {
		for (args, stdin, expected) in [
			// An interval over a group with an empty alternative that starts the pattern: GNU grep
			// tries it where its first candidate starts, the first start where it matches with each
			// back-reference matching any text, and only there.
			(&[&b"-c"[..], br"\(a\|\)\{2\}\1x"][..], &b"xaaax\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(a\|\)\{2\}\1x"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x"], b"axaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1."], b"caaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1."], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1."], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1."], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1."], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\>"], b"a aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\>"], b"abaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\>"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\b"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\b"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1$"], b"a aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1$"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"x*\(a\|\)\{2\}\1\>"], b"a aaa\n", (1, b"0\n")),
			(&[b"-c", br"x*\(a\|\)\{2\}\1\>"], b"xaaa\n", (0, b"1\n")),
			// With the start of a word before the interval, the first candidate is where a word starts.
			(&[b"-c", br"\<\(a\|\)\{2\}\1\>"], b"a aaa\n", (0, b"1\n")),
			(&[b"-c", br"\<\(a\|\)\{2\}\1\b"], b"a aaa\n", (1, b"0\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x"], b"aaaxxaaax\n", (0, b"aaax\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x"], b"aaaxaaax\n", (0, b"aaax\naaax\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1."], b"aaaaaaax\n", (0, b"aaaa\naaax\n")),
			(&[b"-cE", br"(a|){2}\1x"], b"xaaax\n", (1, b"0\n")),
			(&[b"-cE", br"(a|){2}\1x"], b"caaax\n", (0, b"1\n")),
			(&[b"-cx", br"\(a\|\)\{2\}\1x"], b"aaax\n", (0, b"1\n")),
			(&[b"-cw", br"\(a\|\)\{2\}\1x"], b"aaax\n", (0, b"1\n")),
			(&[b"-cw", br"\(a\|\)\{2\}\1x"], b"a aaax\n", (0, b"1\n")),
			(&[b"-ci", br"\(a\|\)\{2\}\1x"], b"XaaaX\n", (1, b"0\n")),
			(&[b"-ci", br"\(a\|\)\{2\}\1x"], b"CaaaX\n", (0, b"1\n")),
			// A group after the interval that no back-reference names does not change where the search starts.
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)"], b"axaaax\n", (1, b"0\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)"], b"aaaxxaaax\n", (0, b"aaax\n")),
			(&[b"-c", br"\(a\?\)\{2\}\1\(x\)"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\?\)\{2\}\1\(x\)"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"x*\(a\|\)\{2\}\1\(x\)"], b"xaaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x*\)"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x*\)"], b"caaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\1"], b"xaaaxa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\1"], b"caaaxa\n", (0, b"1\n")),
			(&[b"-cE", br"(a|){2}\1(x)"], b"xaaax\n", (1, b"0\n")),
			(&[b"-cE", br"(a|){2}\1(x)"], b"caaax\n", (0, b"1\n")),
			// A group after the interval that a back-reference names: the search is as it was.
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\2"], b"xaaaxx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\2"], b"caaaxx\n", (0, b"1\n")),
			// A pattern that is an alternation: the branch with the interval is read, and what
			// GNU grep finds at its first candidate ends the search, whatever the other branches
			// hold further on (`zz` in `xzz`).
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"zzx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"axaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"aaaxzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"caaaxzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"xaaaxzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|zz"], b"zzaaax\n", (0, b"1\n")),
			(&[b"-c", br"zz\|\(a\|\)\{2\}\1\(x\)"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"zz\|\(a\|\)\{2\}\1\(x\)"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"zz\|\(a\|\)\{2\}\1\(x\)"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"zz\|\(a\|\)\{2\}\1\(x\)"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|zz"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|zz"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|zz"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|zz"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|zz"], b"aaaxzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)\3"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\1\|zz"], b"xzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\1\|zz"], b"zz\n", (0, b"1\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// Where an alternation holds an interval over an empty alternative in one branch,
	/// and another branch can match the empty text (`z*`, `z\?`, `\(\)`, an empty
	/// branch, `\(z\|\)`, `z\{0,2\}`), GNU grep 3.11 tries the interval's branch first at
	/// the first candidate. Where that finds no match and its empty reading (the
	/// interval and the back-references to it matching the empty text: `x` for
	/// `\(a\|\)\{2\}\1\(x\)`) matches there, the search ends, and the other branch's
	/// empty match selects nothing: `\(a\|\)\{2\}\1\(x\)\|z*` counts `0` on `x`, `xa`, `xz`
	/// and `xzz`, and `1` on the empty line, `z`, `ax` and `aaax`. Failure mode: the
	/// search took the other branch's empty match at the first start and counted `1`
	/// on `x`. Each expectation is GNU grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_alternation_with_a_branch_that_can_be_empty_is_searched_as_gnu_does() {
		for (args, stdin, expected) in [
			// Another branch that can be empty: the interval's branch is tried first at the first
			// candidate, and its empty reading ends the search.
			(&[&b"-c"[..], br"\(a\|\)\{2\}\1\(x\)\|z*"][..], &b"x\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"xa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"xz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\|\)"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\|\)"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\|\)"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(\)"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(\)"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"z\{0,2\}\|\(a\|\)\{2\}\1x"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"z\{0,2\}\|\(a\|\)\{2\}\1x"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z*\)\2"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z*\)\2"], b"xzz\n", (1, b"0\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"xzz\n", (1, b"")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"xxzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"z\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"c\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"ax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"zx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\|\)"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\|\)"], b"z\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\|\)"], b"ax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\|\)"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(\)"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(\)"], b"ax\n", (0, b"1\n")),
			(&[b"-c", br"z\{0,2\}\|\(a\|\)\{2\}\1x"], b"\n", (0, b"1\n")),
			(&[b"-c", br"z\{0,2\}\|\(a\|\)\{2\}\1x"], b"ax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z*\)\2"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z*\)\2"], b"zx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z*\)\2"], b"ax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|z*"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|z*"], b"x\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|z*"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|z*"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|z*"], b"zx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(\)"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(\)"], b"x\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(\)"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(\)"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(\)"], b"zx\n", (0, b"1\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"zxz\n", (0, b"z\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"aaax\n", (0, b"aaax\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"zz\n", (0, b"zz\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|z*"], b"zzaaax\n", (0, b"zz\naaax\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// Where the other branch of such an alternation is `^`, GNU grep 3.11 does the
	/// same: `\(a\|\)\{2\}\1\(x\)\|^` counts `0` on `x`, `xa`, `xz` and `xzz`, and `1` on
	/// the empty line, `a`, `z` and `ax`; `-o` prints `aaax` for `zzaaax`. Failure
	/// mode: the `^` matched at the first start and counted `1` on `x`. Each
	/// expectation is GNU grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_alternation_with_a_branch_that_starts_the_line_is_searched_as_gnu_does() {
		for (args, stdin, expected) in [
			// Another branch that is `^`.
			(&[&b"-c"[..], br"\(a\|\)\{2\}\1\|^"][..], &b"\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(a\|\)\{2\}\1\|^"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|^"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|^"], b"caaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|^"], b"aax\n", (1, b"0\n")),
			(&[b"-c", br"^\|\(a\|\)\{2\}\1"], b"\n", (1, b"0\n")),
			(&[b"-c", br"^\|\(a\|\)\{2\}\1"], b"caaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"xa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"xz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"xaaax\n", (1, b"0\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|^"], b"x\n", (1, b"")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|^"], b"xa\n", (1, b"")),
			(&[b"-c", br"^\|\(a\|\)\{2\}\1\(x\)"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"^\|\(a\|\)\{2\}\1\(x\)"], b"xaaax\n", (1, b"0\n")),
			(&[b"-o", br"^\|\(a\|\)\{2\}\1\(x\)"], b"x\n", (1, b"")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|^"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|^"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"^\|\(a\|\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"a\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"z\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"ax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|^"], b"zx\n", (0, b"1\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|^"], b"zzaaax\n", (0, b"aaax\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|^"], b"caaax\n", (0, b"aaax\n")),
			(&[b"-c", br"^\|\(a\|\)\{2\}\1\(x\)"], b"a\n", (0, b"1\n")),
			(&[b"-c", br"^\|\(a\|\)\{2\}\1\(x\)"], b"zzaaax\n", (0, b"1\n")),
			(&[b"-o", br"^\|\(a\|\)\{2\}\1\(x\)"], b"zzaaax\n", (0, b"aaax\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// Where the other branch holds a group and cannot be empty, the search ends the
	/// same way, and the other branch is not tried at a later start:
	/// `\(a\|\)\{2\}\1\(x\)\|\(z\)\3` counts `0` on `xzz`, where `x` is the first
	/// candidate and the `zz` after it is not searched, and `1` on `zz` and `aaax`.
	/// Failure mode: the search went on to the `zz` and counted `1` on `xzz`. Each
	/// expectation is GNU grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_alternation_with_a_branch_that_holds_a_group_is_searched_as_gnu_does() {
		for (args, stdin, expected) in [
			// Another branch that holds a group and cannot be empty.
			(&[&b"-c"[..], br"\(a\|\)\{2\}\1\(x\)\|\(z\)\3"][..], &b"xzz\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)\3"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)\3"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\)\2"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\)\2"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\)\2"], b"z\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)"], b"xz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|x*\(z\)\2"], b"azz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|x*\(z\)\2"], b"z\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)\2\|y"], b"xzz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)\2\|y"], b"z\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)"], b"xz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)\3"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)\3"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)\3"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\)\2"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\)\2"], b"aaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|\(z\)\2"], b"caaax\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)"], b"z\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)"], b"za\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)"], b"zx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|x*\(z\)\2"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|x*\(z\)\2"], b"xzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)\2\|y"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|\(z\)\2\|y"], b"yz\n", (0, b"1\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1\(x\)\|\(z\)"], b"zxz\n", (0, b"z\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)"], b"zx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1\(x\)\|\(z\)"], b"z\n", (0, b"1\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// Where the interval's branch finds no match and its empty reading matches, another
	/// branch counts if it matches more than that reading: `\(a\|\)\{2\}\1x\|x*\(z\)\2` counts
	/// `1` on `xzz` (the reading is `x`, the other branch matches `xzz`), on `axzz`
	/// and on `zzx`, and `0` on `xz`, `zx` and `xaaax`, where it matches nothing longer.
	/// Failure mode: a search that ended wherever the empty reading matched counted
	/// `0` on `xzz`. Each expectation is GNU grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_alternation_takes_the_longer_match_of_its_other_branches_as_gnu_does() {
		for (args, stdin, expected) in [
			// The other branches count where they match more than the empty reading of the
			// interval's.
			(&[&b"-c"[..], br"\(a\|\)\{2\}\1x\|x*\(z\)\2"][..], &b"\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"z\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"xz\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zx\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"xaaax\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zxz\n", (1, b"0\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"xaaax\n", (1, b"")),
			(&[b"-c", br"\(a\|\)\{2\}\1\|x"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"xzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"axzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"xxzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zxzz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"azz\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zzx\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"aaax\n", (0, b"1\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"xzz\n", (0, b"xzz\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"axzz\n", (0, b"xzz\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zz\n", (0, b"zz\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zxzz\n", (0, b"xzz\n")),
			(&[b"-o", br"\(a\|\)\{2\}\1x\|x*\(z\)\2"], b"zzaaax\n", (0, b"zz\naaax\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// Where a loop of one character (`.*`, `a*`, `.\+`, `x.*`, `.\{1,3\}`, `a\?`,
	/// `\(a\)*`) stands just before an interval of two copies or more over a group a
	/// back-reference reads (with no more than other such loops between them, or the
	/// start of a group), GNU grep 3.11 gives back none of the text the loop took:
	/// `.*\(a\)\{2\}\1` counts `0` on `aaa`, as `.*\(a\|\)\{2\}\1` and
	/// `.*b*\(a\)\{2\}\1` do, and `.\{1,3\}\(a\)\{2\}\1` counts `0` on `xaaa`, `xxaaa`
	/// and `aaaa` and `1` on `xxxaaa`. A loop of more than one character (`\(ab\)*`,
	/// `\(aa\)*`) is read as the plain regex reads it. Failure mode: the search gave
	/// text back and matched `aaa`. Each expectation is GNU grep 3.11's, in C and
	/// in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_repetition_before_an_interval_that_a_back_reference_reads_gives_back_no_text() {
		for (args, stdin, expected) in [
			// A repetition with no most before an interval over a group a back-reference reads:
			// GNU grep finds no match, whatever the line holds.
			(&[&b"-c"[..], br".*\(a\|\)\{2\}\1"][..], &b"aaa\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br".*\(a\|\)\{2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br".*\(a\|\)\{2\}\1"], b"a aaa\n", (1, b"0\n")),
			(&[b"-c", br".*\(a\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br".*\(a\)\{2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br".*\(a\)\{3\}\1"], b"aaaa\n", (1, b"0\n")),
			(&[b"-c", br".\+\(a\)\{2\}\1"], b"baaa\n", (1, b"0\n")),
			(&[b"-c", br".\+\(a\)\{2\}\1"], b"aaaa\n", (1, b"0\n")),
			(&[b"-c", br"a*\(a\|b\)\{2\}\1"], b"abb\n", (1, b"0\n")),
			(&[b"-c", br"a*\(a\|b\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"x.*\(a\)\{2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br"x.*\(a\)\{2,\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-cE", br".*(a){2}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-cE", br".*(a|){2}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-o", br".*\(a\)\{2\}\1"], b"aaa\n", (1, b"")),
			(&[b"-c", br".*b*\(a\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br".*b*\(a\)\{2\}\1"], b"baaa\n", (1, b"0\n")),
			(&[b"-c", br".*\(\(a\)\{2\}\2\)"], b"aaa\n", (1, b"0\n")),
			// Passing before this change, and guarding it: a repetition none of whose bytes the
			// group starts with, a single character before the group, an interval of one copy, a
			// repetition after the interval, and no interval.
			(&[b"-c", br"x*\(a\)\{2\}\1"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br".\(a\)\{2\}\1"], b"baaa\n", (0, b"1\n")),
			(&[b"-c", br".*\(a\)\1"], b"baa\n", (0, b"1\n")),
			(&[b"-c", br".*\(a\)\{1,2\}\1"], b"baa\n", (0, b"1\n")),
			(&[b"-c", br".*\(a\)*\1"], b"baa\n", (0, b"1\n")),
			(&[b"-c", br"a\(a\)\{2\}\1.*"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{2\}\1.*"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br".*x\(a\)\{2\}\1"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"a*\(a\|b\)\{2\}\1"], b"baa\n", (0, b"1\n")),
			(&[b"-c", br"a*\(a\|b\)\{2\}\1"], b"abaa\n", (0, b"1\n")),
			// A loop of one character before the interval, in a group, bounded, or optional: it takes its whole run.
			(&[b"-c", br"\(a\)*\(a\)\{2\}\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\)*\(a\)\{2\}\2"], b"baaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\)*\(a\)\{2\}\2"], b"aaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\)*\(a\)\{2\}\2"], b"bab\n", (1, b"0\n")),
			(&[b"-o", br"\(a\)*\(a\)\{2\}\2"], b"aaaa\n", (1, b"")),
			(&[b"-c", br".\{1,3\}\(a\)\{2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br".\{1,3\}\(a\)\{2\}\1"], b"xxaaa\n", (1, b"0\n")),
			(&[b"-c", br".\{1,3\}\(a\)\{2\}\1"], b"aaaa\n", (1, b"0\n")),
			(&[b"-c", br".\{1,3\}\(a\)\{2\}\1"], b"xxxaaa\n", (0, b"1\n")),
			(&[b"-c", br".\{1,3\}\(a\)\{2\}\1"], b"xxxxaaa\n", (0, b"1\n")),
			(&[b"-c", br"a\{1,2\}\(a\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"a\{1,2\}\(a\)\{2\}\1"], b"baaaa\n", (1, b"0\n")),
			(&[b"-c", br"[ax]\{0,2\}\(a\)\{2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br"[ax]\{0,2\}\(a\)\{2\}\1"], b"xxxaaa\n", (0, b"1\n")),
			(&[b"-c", br".\{2,\}\(a\)\{2\}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-c", br".\{2,\}\(a\)\{2\}\1"], b"xxaaaa\n", (1, b"0\n")),
			(&[b"-c", br".\?\(a\)\{2\}\1"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br".\?\(a\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"a\?\(a\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"a\?\(a\)\{2\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{1,2\}\(a\)\{2\}\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|b\)*\(a\)\{2\}\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|aa\)*\(a\)\{2\}\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|aa\)*\(a\)\{2\}\2"], b"aaaaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(ab\|a\)*\(a\)\{2\}\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-cE", br"(a)*(a){2}\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-cE", br".{1,3}(a){2}\1"], b"xaaa\n", (1, b"0\n")),
			(&[b"-cx", br".*\(a\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-cw", br"a*\(a\)\{2\}\1"], b"xx aaa\n", (1, b"0\n")),
			(&[b"-ci", br"A*\(a\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			// A loop of more than one character, or one that cannot take the character the interval starts with, reads as the plain regex reads it.
			(&[b"-c", br"\(ab\)*\(a\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\)*\(a\)\{2\}\2"], b"ababaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\)\+\(a\)\{2\}\2"], b"ababaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\)\{1,2\}\(a\)\{2\}\2"], b"ababaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(aa\)*\(a\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(aa\)*\(a\)\{2\}\2"], b"aaaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(aa\)\?\(a\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(b\|aa\)*\(a\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(x\)*\(a\)\{2\}\2"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br"x*\(a\)\{2\}\1"], b"xaaa\n", (0, b"1\n")),
			(&[b"-c", br".\(a\)\{2\}\1"], b"baaa\n", (0, b"1\n")),
			(&[b"-c", br".*b\(a\)\{2\}\1"], b"aabaaa\n", (0, b"1\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// Where a bounded loop of a group that captures (`\(.\)\{1,2\}`, `\([ab]\)\{1,3\}`,
	/// `\([a-c]\)\{2,3\}`) stands just before an interval, and a back-reference reads the
	/// group of the loop and one of the interval, GNU grep 3.11 gives none of the loop's text
	/// back and holds its last turn in the group: `\(.\)\{1,2\}\(c\)\{2\}\2\1` counts `1` on
	/// `abcccb` and `xycccy` and `0` on `abccca`, `xycccx` and `bcccb` (the loop takes `bc`
	/// and gives nothing back), and `-o` prints `abcccb` for the first; `\([ab]\)\{1,2\}` and
	/// the ERE `(.){1,2}` are read the same. Under `{0,m}` GNU grep reads the loop as `{m}`
	/// (`\(.\)\{0,2\}` needs two characters). The guards are the loops that are not bounded
	/// turns: `\(.\)*`, `\(.\)\+`, a fixed count (`\(.\)\{2\}`) and a loop of two characters
	/// (`\(aa\)*`), which read as before. Failure modes: the build before the series read the
	/// loop as the plain regex does and gave text back, and matched `bcccb`; the loop written
	/// turn by turn held the first turn in its group, so the search matched `abccca` (`0` in
	/// GNU grep) and missed `abcccb` (`1`). The rows that fail at the second are first; every
	/// row is listed in the failure. Each expectation is GNU grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_bounded_loop_of_a_group_that_a_back_reference_reads_holds_its_last_turn() {
		let mut wrong = Vec::new();
		for (args, stdin, expected) in [
			(&[&b"-c"[..], br"\(.\)\{1,2\}\(c\)\{2\}\2\1"][..], &b"abccca\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"1\n")),
			(&[b"-c", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccy\n", (0, b"1\n")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"abcccb\n")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccy\n", (0, b"xycccy\n")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"abcccb\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"1\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"1\n")),
			(&[b"-c", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"abcccb\n")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"aaccca\n")),
			(&[b"-o", br"\([ab]\)\{0,2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"aacccaa\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"aacccaa\n", (1, b"")),
			(&[b"-o", br"\(.\)\{0,3\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"abcccb\n", (0, b"1\n")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"xycccy\n", (0, b"1\n")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"abcccb\n", (0, b"abcccb\n")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"xycccy\n", (0, b"xycccy\n")),
			(&[b"-c", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"1\n")),
			(&[b"-c", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"aaccca\n")),
			(&[b"-o", br"\(.\)\{1,2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"1\n")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"0\n")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"bcccb\n", (0, b"1\n")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"1\n")),
			(&[b"-c", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"bcccb\n", (0, b"bcccb\n")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"aaccca\n")),
			(&[b"-o", br"\([ab]\)\{1,2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"abcccb\n", (1, b"0\n")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"xycccy\n", (1, b"0\n")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"aacccaa\n", (1, b"0\n")),
			(&[b"-c", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"abcccb\n", (1, b"")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"xycccy\n", (1, b"")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"aacccaa\n", (1, b"")),
			(&[b"-o", br"\([a-c]\)\{2,3\}\(c\)\{2\}\1\2"], b"cccc\n", (1, b"")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"aacccaa\n", (0, b"1\n")),
			(&[b"-cE", br"(.){1,2}(c){2}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"aacccaa\n", (0, b"aaccca\n")),
			(&[b"-oE", br"(.){1,2}(c){2}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"aacccaa\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)*\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"aacccaa\n", (1, b"")),
			(&[b"-o", br"\(.\)*\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"aacccaa\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\+\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"aacccaa\n", (1, b"")),
			(&[b"-o", br"\(.\)\+\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"0\n")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"1\n")),
			(&[b"-c", br"\(aa\)*\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"abcccb\n", (1, b"")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"xycccy\n", (1, b"")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"aacccaa\n")),
			(&[b"-o", br"\(aa\)*\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"1\n")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"xycccy\n", (0, b"1\n")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"0\n")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"1\n")),
			(&[b"-c", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"0\n")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"abccca\n", (1, b"")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"xycccx\n", (1, b"")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"bacccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"abcccb\n", (0, b"abcccb\n")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"xycccy\n", (0, b"xycccy\n")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"bcccb\n", (1, b"")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"aacccaa\n", (0, b"aaccca\n")),
			(&[b"-o", br"\(.\)\{2\}\(c\)\{2\}\2\1"], b"cccc\n", (1, b"")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				if (code, out.as_slice()) != expected {
					let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
					wrong.push(format!(
						"LC_ALL={locale} grep {shown:?} on {}: got {:?} {}, GNU {:?} {}{err}",
						stdin.escape_ascii(),
						code,
						out.escape_ascii(),
						expected.0,
						expected.1.escape_ascii()
					));
				}
			}
		}
		assert!(wrong.is_empty(), "{} rows differ:\n{}", wrong.len(), wrong.join("\n"));
	}

	/// The matcher of the lines that can hold a match ([`relaxed_matcher`])
	/// builds wherever the search's automaton does, within the same size limit
	/// ([`BACKREF_NFA_SIZE`]): for 1,000 times 1,000 `a` with a back-reference
	/// the automaton of the search takes 24 MB, over the 10 MiB that the
	/// `regex-automata` crate allows a matcher unless it is told otherwise and
	/// under the 100 MiB of the search. Failure mode: such a pattern had no
	/// such matcher, and the lines that it would have left out ended the
	/// search with the error.
	#[test]
	fn the_matcher_of_the_lines_that_can_match_builds_as_large_as_the_search_automaton() {
		let written = name_back_references(r"((?:a{1000}){1000})\1").pattern;
		let backrefs =
			Backrefs::new(&[written], &[Vec::new()], &[None], false, false, false, false, false)
			.expect("a pattern with a back-reference to a group it holds");
		assert!(backrefs.nfa.memory_usage() > 10 << 20);
		assert!(backrefs.relaxed.is_some());
	}

	/// Under `-i` a back-reference matches the text of its group in either
	/// case, but GNU grep 3.11 does not match a character whose upper case is
	/// longer in UTF-8 than it is (U+019B, U+023F, U+0250 and 17 more, with an
	/// upper case of three bytes where they take two) with itself where it
	/// ends the text and the copy ends the line, in a match that starts at the
	/// first byte of the line or holds three such characters: `\(ƛ\)\1` counts
	/// `0` on `ƛƛ`, and `1` on `aƛƛ`, `ƛƛƛ`, `ƛƛx` and `ƛƛ `, and `-o` prints
	/// `ƛƛ` twice for `ƛƛƛƛ`; `\(ƛ\)\1\1` counts `0` on `aƛƛƛ`, `xƛƛƛ` and ` ƛƛƛ`
	/// (three such characters), and `1` on `aƛƛƛƛ`. The character still matches
	/// its upper case, and one whose upper case is no
	/// longer than it is matches itself anywhere. Failure mode: the length test
	/// held for every character of the text and every match, so `aƛƛ` counted
	/// `0`. Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_ignored_case_back_reference_does_not_match_a_character_with_a_longer_upper_case_with_itself() {
		for (args, stdin, expected) in [
			(&[&b"-ic"[..], "\\(\u{19b}\\)\\1".as_bytes()][..], "\u{19b}\u{19b}\n", (1, &b"0\n"[..])),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "a\u{19b}\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "x\u{19b}\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b} \n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b} \u{19b}\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{a7dc}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\u{a7dc}\n", (0, b"1\n")),
			(&[b"-io", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\u{19b}\u{19b}\n", (0, "\u{19b}\u{19b}\n\u{19b}\u{19b}\n".as_bytes())),
			(&[b"-io", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}x\n", (0, "\u{19b}\u{19b}\n".as_bytes())),
			(&[b"-io", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b} \u{19b}\u{19b}\n", (0, "\u{19b}\u{19b}\n\u{19b}\u{19b}\n".as_bytes())),
			(&[b"-io", "\\(\u{19b}\\)\\1".as_bytes()], "x\u{19b}\u{19b}\u{19b}\u{19b}x\n", (0, "\u{19b}\u{19b}\n\u{19b}\u{19b}\n".as_bytes())),
			(&[b"-io", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\n", (1, b"")),
			(&[b"-ic", "\\(\u{19b}a\\)\\1".as_bytes()], "\u{19b}a\u{19b}a\n", (0, b"1\n")),
			(&[b"-ic", "\\(a\u{19b}\\)\\1".as_bytes()], "a\u{19b}a\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(a\u{19b}\\)\\1".as_bytes()], "xa\u{19b}a\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(a\u{19b}\\)\\1".as_bytes()], "a\u{19b}a\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)x\\1".as_bytes()], "\u{19b}x\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)x\\1".as_bytes()], "\u{19b}x\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)x\\1".as_bytes()], "x\u{19b}x\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1\\1".as_bytes()], "\u{19b}\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1\\1".as_bytes()], "\u{19b}\u{19b}\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1\\1".as_bytes()], "a\u{19b}\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1\\1".as_bytes()], "x\u{19b}\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1\\1".as_bytes()], " \u{19b}\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1\\1".as_bytes()], "a\u{19b}\u{19b}\u{19b}\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\(\u{19b}\\)\\2".as_bytes()], "a\u{19b}\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\(\u{19b}\\)\\2".as_bytes()], "\u{19b}\u{19b}\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\u{19b}\\)\\1".as_bytes()], "a\u{19b}\u{19b}\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\u{19b}\\)\\1".as_bytes()], "a\u{19b}\u{19b}\u{19b}\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)x*\\1".as_bytes()], "\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)x*\\1".as_bytes()], "\u{19b}xx\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(\u{19b}\\)x*\\1".as_bytes()], "\u{19b}xx\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", ".\\(\u{19b}\\)\\1".as_bytes()], "x\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", ".\\(\u{19b}\\)\\1".as_bytes()], "x\u{19b}\u{19b}x\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\u{b5}\n", (0, b"1\n")),
			(&[b"-icx", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-icx", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-icw", "\\(\u{19b}\\)\\1".as_bytes()], "\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-icw", "\\(\u{19b}\\)\\1".as_bytes()], "a \u{19b}\u{19b}\n", (0, b"1\n")),
			(&[b"-ic", "\\(.\\)\\1".as_bytes()], "\u{19b}\u{19b}\n", (1, b"0\n")),
			(&[b"-ic", "\\(.\\)\\1".as_bytes()], "a\u{19b}\u{19b}\n", (0, b"1\n")),
			// A character whose upper case is shorter (`ſ`, U+017F, whose upper
			// case `S` takes one byte where it takes two) or as long (`µ`,
			// U+00B5, whose upper case U+039C takes two bytes as it does) matches
			// itself where the character with the longer upper case does not.
			(&[b"-ic", "\\(\u{17f}\\)\\1".as_bytes()], "\u{17f}\u{17f}\n", (0, b"1\n")),
			(&[b"-ic", "\\(\u{b5}\\)\\1".as_bytes()], "\u{b5}\u{b5}\n", (0, b"1\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin.as_bytes(), "C.UTF-8").await;
			assert_eq!(
				(code, out.as_slice()),
				expected,
				"grep {:?} on {stdin:?}: {err}",
				args.iter().map(|arg| String::from_utf8_lossy(arg)).collect::<Vec<_>>()
			);
		}
	}

	/// Under `-z` a pattern with `^` or `$` is matched against each record on
	/// its own, so the anchors hold at the ends of a record, as in GNU grep
	/// 3.11: `a$` selects the record `a` in `a`, NUL, `b`, NUL, and `$` selects
	/// every record. It holds for the plain search and the one with a
	/// back-reference, for a record that has no NUL after it, and under `-c`,
	/// `-o`, `-v`, `-x` and `-w`. An anchor does not match beside a newline
	/// inside a record, and `-x` takes the whole record, newlines in it too:
	/// `b$` selects no record in `a`, newline, `b`, NUL. Failure mode: the
	/// searcher ran such a pattern over a buffer of many records, where `$`
	/// matches only at the end of the buffer, so no record was selected; and
	/// `-x` read a newline in a record as the end of a line. Each expectation
	/// is GNU grep 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn under_null_data_an_anchor_holds_at_the_ends_of_each_record() {
		for (args, stdin, expected) in [
			(&[&b"-zc"[..], br"a$"][..], &b"a\x00b\x00"[..], (0, &b"1\n"[..])),
			(&[b"-zc", br"$"], b"a\x00b\x00", (0, b"2\n")),
			(&[b"-zc", br".$"], b"ab\x00", (0, b"1\n")),
			(&[b"-zc", br"^.$"], b"a\x00b\x00", (0, b"2\n")),
			(&[b"-zc", br"b$"], b"a\x00b\x00", (0, b"1\n")),
			(&[b"-zcE", br"a$"], b"a\x00b\x00", (0, b"1\n")),
			(&[b"-zc", br"a\|b$"], b"a\x00b\x00", (0, b"2\n")),
			(&[b"-zcE", br"a|b$"], b"a\x00b\x00", (0, b"2\n")),
			(&[b"-zc", br"^a$"], b"a\x00ab\x00", (0, b"1\n")),
			(&[b"-zc", br"a$"], b"a\x00", (0, b"1\n")),
			// A record with no NUL after it.
			(&[b"-zc", br"a$"], b"b\x00a", (0, b"1\n")),
			(&[b"-zo", br"[0-9]$"], b"a1\x00b2", (0, b"1\x002\x00")),
			// An anchor does not match beside a newline inside a record.
			(&[b"-zc", br"^b"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zc", br"a$"], b"a\nb\x00", (1, b"0\n")),
			// Printing the record, and `-o` with the offsets and numbers it gives.
			(&[b"-z", br"[0-9]$"], b"a1\x00b2\x00", (0, b"a1\x00b2\x00")),
			(&[b"-zo", br"[0-9]$"], b"a1\x00b2\x00", (0, b"1\x002\x00")),
			(&[b"-zno", br"[0-9]$"], b"a1\x00b2\x00", (0, b"1:1\x002:2\x00")),
			(&[b"-zbo", br"[0-9]$"], b"a1\x00b2\x00", (0, b"1:1\x004:2\x00")),
			// `-v`, `-x` and `-w`.
			(&[b"-zxo", br"a1"], b"a1\x00", (0, b"a1\x00")),
			(&[b"-zv", br"a$"], b"a\x00b\x00", (0, b"b\x00")),
			(&[b"-zcv", br"a$"], b"a\x00b\x00", (0, b"1\n")),
			(&[b"-zx", br"a$"], b"a\x00ba\x00", (0, b"a\x00")),
			(&[b"-zcx", br"a$"], b"a\x00ba\x00", (0, b"1\n")),
			(&[b"-zw", br"a$"], b"a\x00ba\x00", (0, b"a\x00")),
			(&[b"-zcw", br"a$"], b"a\x00ba\x00", (0, b"1\n")),
			// `-x` takes the whole record, and an anchor or a pattern does not match a
			// part of it beside a newline inside it.
			(&[b"-zx", br"b$"], b"a\nb\x00", (1, b"")),
			(&[b"-zcx", br"b$"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zcx", br".$"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zcx", br"a.b"], b"a\nb\x00", (0, b"1\n")),
			(&[b"-zx", br"a.b"], b"a\nb\x00", (0, b"a\nb\x00")),
			(&[b"-zcx", br"b"], b"b\nb\x00", (1, b"0\n")),
			(&[b"-zcxE", br"b|b.b"], b"b\nb\x00", (0, b"1\n")),
			(&[b"-zcxE", br"b.b|b"], b"b\nb\x00", (0, b"1\n")),
			(&[b"-zcx", br"a.*"], b"a\nb\x00", (0, b"1\n")),
			(&[b"-zcx", br".*"], b"a\nb\x00", (0, b"1\n")),
			(&[b"-zcx", br"^a"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zcx", br"a\|b"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zcx", br"a"], b"a\x00b\x00", (0, b"1\n")),
			(&[b"-zcvx", br"b$"], b"a\nb\x00", (0, b"1\n")),
			(&[b"-zox", br"a.b"], b"a\nb\x00", (0, b"a\nb\x00")),
			(&[b"-zcx", br"\(a\)"], b"a\na\x00", (1, b"0\n")),
			(&[b"-zcx", br"\(a\)\n\1"], b"a\na\x00", (1, b"0\n")),
			(&[b"-zcw", br"b"], b"a\nb\x00", (0, b"1\n")),
			(&[b"-zcw", br"a$"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zcxi", br"B$"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zcxF", br"b"], b"a\nb\x00", (1, b"0\n")),
			(&[b"-zcxF", br"a"], b"a\x00", (0, b"1\n")),
			(&[b"-zcx", b"b$\n\\(a\\).\\1"], b"a\nb\x00", (1, b"0\n")),
			// `.` matches a newline inside a record where the pattern has an anchor too.
			(&[b"-zc", br"^a.b$"], b"a\nb\x00", (0, b"1\n")),
			(&[b"-zcE", br"^a.b$"], b"a\nb\x00", (0, b"1\n")),
			(&[b"-zo", br"^a.b$"], b"a\nb\x00", (0, b"a\nb\x00")),
			// A pattern with a back-reference, alone and beside one without.
			(&[b"-zc", br"\(a\)\1$"], b"aa\x00aab\x00", (0, b"1\n")),
			(&[b"-zc", br"^\(a\)\1"], b"aa\x00baa\x00", (0, b"1\n")),
			(&[b"-zo", br"\(a\)\1$"], b"aa\x00", (0, b"aa\x00")),
			(&[b"-zcE", br"(a)\1$"], b"aa\x00", (0, b"1\n")),
			(&[b"-zc", b"b$\n\\(a\\)\\1"], b"aa\x00b\x00c\x00", (0, b"2\n")),
			(&[b"-zcv", br"\(a\)\1$"], b"aa\x00ab\x00", (0, b"1\n")),
			(&[b"-zcx", br"\(a\)\1"], b"aa\x00aab\x00", (0, b"1\n")),
			(&[b"-zcw", br"\(a\)\1$"], b"aa\x00baa\x00", (0, b"1\n")),
			(&[b"-zc", br"\(a\)\1$"], b"baa", (0, b"1\n")),
			(&[b"-zo", br"\(a\)\1$"], b"aa\x00baa", (0, b"aa\x00aa\x00")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// A back-reference to a group under an interval of two copies or more
	/// matches as it does in GNU grep 3.11: nothing where the group's text can
	/// be empty or vary in length (`\(a*\)\{2\}\1`, `\(\(a*\)\)\{2\}\2` and
	/// `\(a\+\)\{2\}\1`), the text of the last copy where it has one width, with
	/// `\{0,m\}` taking all `m` copies (`\(a\)\{0,2\}\1` needs three `a`), and
	/// where empty alternatives are its only variation, as in `\(a\?\)\{2\}\1`,
	/// `\(a\|\)\{2\}\1` and `\(a\|\|\)\{2\}\1`, copies of the width of the rest
	/// (`aaa` matches and `aa` does not, however many alternatives are empty).
	/// A `?` that encloses a group a back-reference names is not cut:
	/// `\(\(a\)\?\)\{2\}\2` matches `aa`, unless a back-reference names a
	/// group that holds the `?` too (`\(\(a\)\?\)\{2\}\1\2` needs four). A
	/// back-reference after a `{1}`, a `{0,1}` or a star reads the plain way.
	/// Failure mode: such a back-reference matched `aa` after `\(a*\)\{2\}`,
	/// where GNU grep counts `0`, and `\(a\|\|\)\{2\}\1` matched every line.
	/// Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_to_a_group_under_an_interval_matches_as_gnu_does() {
		for (args, stdin, expected) in [
			(&[&b"-c"[..], br"\(a*\)\{2\}\1"][..], &b"aa\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(a*\)\{2\}\1"], b"\n", (1, b"0\n")),
			// A `?` around a group a back-reference names, in the operand, with no named group
			// above it: the interval is read as it is written.
			(&[b"-c", br"\(a\(b\)\?\)\{2\}\2"], b"abab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2\}\2"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2\}\2"], b"aabb\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2\}\2"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2\}\2"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2\}\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{3\}\2"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{3\}\2"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{3\}\2"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2,\}\2"], b"abab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2,\}\2"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2,\}\2"], b"aabb\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\)\?\)\{2,\}\2"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\?\)\?\)\{2\}\2"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\?\)\?\)\{2\}\2"], b"a\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\?\)\?\)\{2\}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\?\)\?\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(\(a\)\?\)\?\)\{3\}\2"], b"\n", (0, b"1\n")),
			(&[b"-c", br"\(\(\(a\)\?\)\?\)\{3\}\2"], b"a\n", (0, b"1\n")),
			(&[b"-c", br"\(\(\(a\)\?\)\?\)\{3\}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(\(a\)\?\)\?\)\{3\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{2\}\3"], b"abab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{2\}\3"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{2\}\3"], b"bbb\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{2\}\3"], b"abb\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{2\}\3"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{2\}\3"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\(b\)\?\)\{2\}\3"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(x\?\(a\)\?\)\{2\}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(x\?\(a\)\?\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(x\?\(a\)\?\)\{2\}\2"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(x\?\(a\)\?\)\{2\}\2"], b"aab\n", (0, b"1\n")),
			(&[b"-c", br"\(x\?\(a\)\?\)\{2\}\2"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(x\?\(a\)\?\)\{2\}\2"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(x\?\(a\)\?\)\{2\}\2"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{2\}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{2\}\2"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{2\}\2"], b"abab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{2\}\2"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{2\}\2"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\|b\)\{2\}\2"], b"b\n", (1, b"0\n")),
			// Under `{0,m}` the operand that cannot be empty is not read as written.
			(&[b"-c", br"\(a\(b\)\?\)\{0,2\}\2"], b"abb\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?b\)\{0,2\}\2"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(\)\{2\}\1"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\)\{0,2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{0,1\}\)\{2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)\)\{2\}\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a*\)\{3\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-cx", br"^\(a*\)\{2\}\1$"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(x*\)\{2\}\1y"], b"xy\n", (1, b"0\n")),
			(&[b"-cE", br"(a*){2}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-cE", br"(a){0,2}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\+\)\{2\}\1"], b"aaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\)\{0,3\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2\}\1"], b"aabaaab\n", (1, b"0\n")),
			(&[b"-c", br"\(a\?\)\{2\}\1"], b"aa\n", (1, b"0\n")),
			// Where the interval cannot match the empty text, or has fewer
			// than two copies, the back-reference reads the plain way.
			(&[b"-c", br"\(a\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{1\}\1"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\)\1\{2\}"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{0,2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{0,3\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{0,1\}\1"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(a*\)\+\1"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a*\)\{2\}\)\1"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{2,\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-cE", br"(a){2}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\{1,2\}\1"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(x\)\(a*\)\{2\}\1"], b"xaax\n", (0, b"1\n")),
			// An empty alternative leaves copies of the width of the rest.
			(&[b"-c", br"\(a\?\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\|a\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\|a\)\{2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{0,1\}\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\?\)\{0,2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\?\)\{0,2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\?\)\{3\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\?\)\{3\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\?\)\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\?\)\)\{2\}\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|b\|\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\|\)\{2\}\1"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\|\)\{2\}\1"], b"abab\n", (1, b"0\n")),
			(&[b"-cE", br"(a?){2}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-cE", br"(a|){2}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\?\)\{2,\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\?\)\{2,3\}\1"], b"aaa\n", (0, b"1\n")),
			// Two or more empty alternatives are cut one `|` each, wherever they
			// stand; `aaa` still matches and nothing else does.
			(&[b"-c", br"\(a\|\|\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\|\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\)\{2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\)\{2\}\1"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\)\{2\}\1"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\)\{2\}\1"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|b\|\|\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|b\|\|\)\{2\}\1"], b"ababab\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|b\|\|\)\{2\}\1"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\|\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\|\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\|\|a\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(\|\|a\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\|a\|\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(\|a\|\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\|b\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|b\)\{2\}\1"], b"bbb\n", (0, b"1\n")),
			(&[b"-cE", br"(a||){2}\1"], b"x\n", (1, b"0\n")),
			(&[b"-cE", br"(a||){2}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\|\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(\|\|\)\{2\}\1"], b"x\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\)\{0,2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\|\)\{0,2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\|\|\)\{2,\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|\|\)\{2,\}\1"], b"x\n", (1, b"0\n")),
			// A `?` or `{0,1}` that encloses a group the back-reference names is
			// left as it is written.
			(&[b"-c", br"\(\(a\)\?\)\{2\}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\2"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\2"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\2"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\2"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\{0,1\}\)\{2\}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\{0,1\}\)\{2\}\2"], b"a\n", (1, b"0\n")),
			(&[b"-cE", br"((a)?){2}\2"], b"aa\n", (0, b"1\n")),
			(&[b"-cE", br"((a)?){2}\2"], b"a\n", (1, b"0\n")),
			// Where the `?` encloses a group the back-reference does not name, it
			// is cut: the group needs three `a`.
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1"], b"aa\n", (1, b"0\n")),
			// A back-reference that names the group that holds the `?` too reads the
			// text of each copy, and the `?` is cut: the pair needs four `a`.
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1\2"], b"\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1\2"], b"a\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1\2"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1\2"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\1\2"], b"aaaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\2\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{2\}\2\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-cE", br"((a)?){2}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-cE", br"((a)?){2}\1\2"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\{0,1\}\)\{2\}\1\2"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\{0,1\}\)\{2\}\1\2"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\?\)\{3\}\1\2"], b"aaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\)\?\)\{3\}\1\2"], b"aaaaaa\n", (0, b"1\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin, "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let line = stdin.escape_ascii();
			assert_eq!((code, out.as_slice()), expected, "grep {shown:?} on {line}: {err}");
		}
	}

	/// An interval over a group whose operand cannot be empty and varies in
	/// width (`ab*`, `a*b`, `a\|bb`, `a\{1,2\}`, `a.\?`) is read as GNU grep
	/// 3.11 reads it: every copy but the last takes each loop of one character
	/// whole, giving none of it back, and the last copy is read as the plain
	/// regex reads it; the back-reference matches the last copy's text.
	/// `\(ab*\)\{2\}\1` counts `1` on `ababab`; `\(a\{1,2\}\)\{2\}\1` counts `1`
	/// on `aaaa` and `0` on `aabaaab` (the first copy takes `aa` and the
	/// second cannot begin at the `b`); `\(a\+\)\{2\}\1` counts `0` on
	/// `aaaaaa`, where the first copy takes all of them. A loop of more than
	/// one character (`\(aa\)*`, `\(ab\)*`) and an alternation are read as the
	/// plain regex reads them. Eight rows are guards: `\(ab*\)\{2\}\1` on `ababab`,
	/// `\(a*b\)\{2\}\1` on `ababab`, `\(ab*c\)\{2\}\1` on `abcabcabc`, `\(a\|bb\)\{2\}\1`
	/// on `aaa`, `\(ab\?\)\{2\}\1` on `ababab`, `\([ab]*c\)\{2\}\1` on `acacac`,
	/// `\(\(a\)b*\)\{2\}\1` on `ababab` and `\(a\{1,2\}\)\{2\}\1` on `aaaa`. GNU grep and
	/// the plain reading both count `1` on them, so they hold the back-reference
	/// against a reading that silences it. Failure modes: a reading that silenced a
	/// back-reference into an operand that cannot be empty and varies matched nothing
	/// on those eight; the plain reading, with no rule for such an operand, gave text
	/// back, and matched `aabaaab` for `\(a\{1,2\}\)\{2\}\1` and `abcdabcdabcd` for
	/// `\(a.*d\)\{2\}\1`, where GNU grep counts `0`. Each expectation is GNU grep
	/// 3.11's, in C and in C.UTF-8.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_to_a_group_with_a_loop_under_an_interval_matches_as_gnu_does() {
		for (args, stdin, expected) in [
			// An operand that cannot be empty and varies in width: the copies before the last take each loop of one character whole.
			(&[&b"-c"[..], br"\(ab*\)\{2\}\1"][..], &b"ababab\n"[..], (0, &b"1\n"[..])),
			(&[b"-c", br"\(ab*\)\{2\}\1"], b"abbabbabb\n", (0, b"1\n")),
			(&[b"-c", br"\(ab*\)\{2\}\1"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(a*b\)\{2\}\1"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(a*b\)\{2\}\1"], b"aabaabaab\n", (0, b"1\n")),
			(&[b"-c", br"\(ab*c\)\{2\}\1"], b"abcabcabc\n", (0, b"1\n")),
			(&[b"-c", br"\(ab*c\)\{2\}\1"], b"abbcabbcabbc\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|bb\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|bb\)\{2\}\1"], b"bbbbbb\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|bb\)\{2\}\1"], b"abba\n", (1, b"0\n")),
			(&[b"-c", br"\(ab\?\)\{2\}\1"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\?\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(ab\?\)\{2\}\1"], b"abaab\n", (0, b"1\n")),
			(&[b"-c", br"\([ab]*c\)\{2\}\1"], b"acacac\n", (0, b"1\n")),
			(&[b"-c", br"\([ab]*c\)\{2\}\1"], b"abcabcabc\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)b*\)\{2\}\1"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)b*\)\{2\}\2"], b"ababab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2\}\1"], b"aabaaab\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2\}\1"], b"aaaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{3\}\1"], b"aaaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{3\}\1"], b"aaaab\n", (1, b"0\n")),
			(&[b"-c", br"\(a\+\)\{2\}\1"], b"aaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\+\)\{2\}\1"], b"aaaaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\+\)\{2\}\1"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(a\+\)\{3\}\1"], b"aaaaaaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a.\?\)\{2\}\1"], b"abaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a.\?\)\{2\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a.\?\)\{2\}\1"], b"abaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\|b\)b*\)\{2\}\1"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\|b\)b*\)\{2\}\1"], b"bbab\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\|b\)b*\)\{2\}\1"], b"aaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a.*d\)\{2\}\1"], b"abcdabcdabcd\n", (1, b"0\n")),
			(&[b"-c", br"\(a.*d\)\{2\}\1"], b"adadad\n", (1, b"0\n")),
			(&[b"-c", br"\(a.*d\)\{2\}\1"], b"aadadad\n", (1, b"0\n")),
			(&[b"-c", br"\(ab*\)\{2,\}\1"], b"abababab\n", (0, b"1\n")),
			(&[b"-c", br"\(ab*\)\{2,\}\1"], b"abbabbabbabb\n", (0, b"1\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2,\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2,3\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{2,3\}\1"], b"aaaaab\n", (0, b"1\n")),
			(&[b"-c", br"\(ab*\)\{0,2\}\1"], b"abab\n", (1, b"0\n")),
			(&[b"-c", br"\(ab*\)\{0,2\}\1"], b"ab\n", (1, b"0\n")),
			(&[b"-c", br"\(ab*\)\{0,2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{0,2\}\1"], b"aaa\n", (1, b"0\n")),
			(&[b"-c", br"\(a\{1,2\}\)\{0,2\}\1"], b"aaaa\n", (0, b"1\n")),
			(&[b"-cE", br"(ab*){2}\1"], b"ababab\n", (0, b"1\n")),
			(&[b"-cE", br"(a|bb){2}\1"], b"bbbbbb\n", (0, b"1\n")),
			(&[b"-cE", br"(a{1,2}){2}\1"], b"aabaaab\n", (1, b"0\n")),
			(&[b"-cE", br"(a+){2}\1"], b"aaaaaa\n", (1, b"0\n")),
			(&[b"-o", br"\(ab*\)\{2\}\1"], b"xabababy\n", (0, b"ababab\n")),
			(&[b"-o", br"\(a\{1,2\}\)\{2\}\1"], b"aaaa\n", (0, b"aaaa\n")),
			(&[b"-o", br"\(a\+\)\{2\}\1"], b"aaaa aaaaaa\n", (1, b"")),
			(&[b"-cx", br"\(ab*\)\{2\}\1"], b"ababab\n", (0, b"1\n")),
			(&[b"-cx", br"\(ab*\)\{2\}\1"], b"abab\n", (1, b"0\n")),
			(&[b"-cw", br"\(ab*\)\{2\}\1"], b"x ababab\n", (0, b"1\n")),
			(&[b"-ci", br"\(Ab*\)\{2\}\1"], b"abABaB\n", (0, b"1\n")),
			(&[b"-ci", br"\(Ab*\)\{2\}\1"], b"aBAbAb\n", (0, b"1\n")),
			// A loop of more than one character, or an alternation or a count that is fixed, reads as the plain regex reads it.
			(&[b"-c", br"\(\(aa\)*b\)\{2\}\1"], b"aabaabaab\n", (0, b"1\n")),
			(&[b"-c", br"\(\(aa\)*b\)\{2\}\1"], b"bb\n", (1, b"0\n")),
			(&[b"-c", br"\(\(ab\)*c\)\{2\}\1"], b"ababcababcababc\n", (0, b"1\n")),
			(&[b"-c", br"\(\(ab\)*c\)\{2\}\1"], b"cc\n", (1, b"0\n")),
			(&[b"-c", br"\(a\(bc\)*\)\{2\}\1"], b"abcabcaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(bc\)*\)\{2\}\1"], b"aa\n", (1, b"0\n")),
			(&[b"-c", br"\(\(ab\|a\)*c\)\{2\}\1"], b"aabcabcabc\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\|aa\)b\)\{2\}\1"], b"aabaabaab\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(b\|bb\)*c\)\{2\}\1"], b"abbcabbcabbc\n", (0, b"1\n")),
			(&[b"-c", br"\(a\(bb\)*b\)\{2\}\1"], b"abbbabbbabbb\n", (0, b"1\n")),
			(&[b"-c", br"\(a\{2\}\)\{2\}\1"], b"aaaaaa\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|bb\)\{0,2\}\1"], b"bbbb\n", (1, b"0\n")),
		] {
			for locale in ["C", "C.UTF-8"] {
				let (code, out, err) = run_bytes(args, stdin, locale).await;
				let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
				let line = stdin.escape_ascii();
				assert_eq!(
					(code, out.as_slice()),
					expected,
					"LC_ALL={locale} grep {shown:?} on {line}: {err}"
				);
			}
		}
	}

	/// A back-reference names only a group closed before it in its own
	/// alternative, in a BRE and in an ERE alike: `\(a\)\|\(b\)\1`,
	/// `\(a\|\1\)`, `(a)|\1b` and `a\1` are refused, exit 2, with `Invalid
	/// back reference`, as GNU grep 3.11 refuses them, and the patterns that
	/// name a group closed in the same alternative run. Failure mode: the BRE
	/// and the ERE ran, and `\(a\)\|\(b\)\1` counted `0` on `bb`. Each
	/// expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_to_a_group_not_closed_before_it_is_refused_as_gnu_does() {
		for (args, stdin, expected) in [
			(&[&b"-c"[..], br"\(a\)\|\(b\)\1"][..], &b"bb\n"[..], (2, &b""[..])),
			(&[b"-c", br"\(a\)\|\(b\)\1"], b"aa\n", (2, b"")),
			(&[b"-c", br"\(a\|\1\)"], b"aa\n", (2, b"")),
			(&[b"-cE", br"(a)|(b)\1"], b"bb\n", (2, b"")),
			(&[b"-cE", br"(a|\1)"], b"aa\n", (2, b"")),
			(&[b"-cE", br"(a)|\1b"], b"ab\n", (2, b"")),
			(&[b"-c", br"\(a\)\|\1b"], b"ab\n", (2, b"")),
			(&[b"-c", br"\(a\)\2"], b"aa\n", (2, b"")),
			(&[b"-cE", br"(a)\2"], b"aa\n", (2, b"")),
			(&[b"-c", br"a\1"], b"aa\n", (2, b"")),
			(&[b"-cE", br"a\1"], b"aa\n", (2, b"")),
			// A group closed before the back-reference, in its own alternative.
			(&[b"-c", br"\(a\)\(b\)\1"], b"aba\n", (0, b"1\n")),
			(&[b"-c", br"\(a\|b\)\1"], b"bb\n", (0, b"1\n")),
			(&[b"-cE", br"((a)|b)\2"], b"aa\n", (0, b"1\n")),
			(&[b"-cE", br"(a)(b)\2\1"], b"abba\n", (0, b"1\n")),
			(&[b"-cE", br"(a)\1|b"], b"aa\n", (0, b"1\n")),
			(&[b"-cE", br"((a)\2)|b"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\|b\)\2"], b"aa\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)\|\(b\)\)\3"], b"bb\n", (0, b"1\n")),
			(&[b"-c", br"\(a\)\|b\|\(c\)\2"], b"cc\n", (0, b"1\n")),
			(&[b"-cE", br"(a)|b|(c)\2"], b"cc\n", (0, b"1\n")),
			(&[b"-cE", br"(a)|(b)|(c)\3"], b"cc\n", (0, b"1\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin, "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let line = stdin.escape_ascii();
			assert_eq!((code, out.as_slice()), expected, "grep {shown:?} on {line}: {err}");
			if code == 2 {
				assert_eq!(err, "grep: Invalid back reference\n", "grep {shown:?} on {line}");
			}
		}
	}

	/// In an ERE a backslash and a digit inside a bracket expression are two
	/// characters of it, as in GNU grep 3.11, never a back-reference: `[\1]`
	/// selects a line that holds a backslash or a `1`. Failure mode: the
	/// digit was written as a back-reference inside the bracket expression,
	/// which then held the characters of that name, so `[\1]` selected `a`
	/// and not a backslash. Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_backslash_and_a_digit_in_an_ere_bracket_expression_are_no_back_reference() {
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &[&b"-cE"[..], br"[\1]"][..], &b"1\n"[..], (0, &b"1\n"[..])),
			("C.UTF-8", &[b"-cE", br"[\1]"], b"\\\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"[\1]"], b"a\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"[\1]"], b"aa\n", (1, b"0\n")),
			("C", &[b"-cE", br"[\1]"], b"\\\n", (0, b"1\n")),
			("C", &[b"-cE", br"[\1]"], b"a\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"[^\1]"], b"1\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"[^\1]"], b"\\\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"[^\1]"], b"a\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"[a\1]"], b"\\\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"[a\1]"], b"a\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"[\1a]"], b"1\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"[[:alpha:]\1]"], b"\\\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"[[:alpha:]\1]"], b"1\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"([\1])\1"], b"11\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"([\1])\1"], b"aa\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"([\1])\1"], b"\\\\\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"(a)[\1]\1"], b"aaa\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"(a)[\1]\1"], b"a1a\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"(a)[\1]\1"], b"a\\a\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"(a)|[\1]"], b"\\\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"(a)|[\1]"], b"b\n", (1, b"0\n")),
			("C.UTF-8", &[b"-cE", br"[\9]"], b"9\n", (0, b"1\n")),
			("C.UTF-8", &[b"-cE", br"[\9]"], b"a\n", (1, b"0\n")),
			// The BRE reads it so already.
			("C.UTF-8", &[b"-c", br"[\1]"], b"\\\n", (0, b"1\n")),
			("C.UTF-8", &[b"-c", br"[\1]"], b"a\n", (1, b"0\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin, locale).await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let line = stdin.escape_ascii();
			assert_eq!((code, out.as_slice()), expected, "LC_ALL={locale} grep {shown:?} on {line}: {err}");
		}
	}

	/// Under `-z` the `.` of a pattern with a back-reference matches a
	/// newline in the record, as in GNU grep 3.11. Failure mode: it did not,
	/// so `\(a.b\)\1` counted `0` on `a`, a newline, `ba`, a newline and `b`.
	/// Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn under_z_the_dot_of_a_back_reference_pattern_matches_a_newline() {
		for (args, stdin, expected) in [
			(&[&b"-zc"[..], br"\(a.b\)\1"][..], &b"a\nba\nb\x00"[..], (0, &b"1\n"[..])),
			(&[b"-zc", br"\(a.b\)\1"], b"axbaxb\x00", (0, b"1\n")),
			(&[b"-zc", br"\(a.b\)\1"], b"a\nbaxb\x00", (1, b"0\n")),
			(&[b"-zc", br"\(.\)\1"], b"\n\n\x00", (0, b"1\n")),
			(&[b"-zc", br"a\(.\)\1b"], b"a\n\nb\x00", (0, b"1\n")),
			(&[b"-zc", br"a\(.\)\1b"], b"a\n\x00\nb\x00", (1, b"0\n")),
			(&[b"-zcE", br"(a.b)\1"], b"a\nba\nb\x00", (0, b"1\n")),
			(&[b"-zc", br"^\(.*\)\1$"], b"a\na\n\x00", (0, b"1\n")),
			(&[b"-zc", br"\(a.*b\)\1"], b"a\nba\nb\x00", (0, b"1\n")),
			(&[b"-zc", br"\(a[^x]b\)\1"], b"a\nba\nb\x00", (0, b"1\n")),
			// Without `-z` a line holds no newline.
			(&[b"-c", br"\(a.b\)\1"], b"axbaxb\n", (0, b"1\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin, "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let line = stdin.escape_ascii();
			assert_eq!((code, out.as_slice()), expected, "grep {shown:?} on {line}: {err}");
		}
	}

	/// A loop that can match the empty text (`\(a*\)*`, `\(a\?\)*`, `\(a\|\)*`)
	/// inside a group or another repetition matches only text its turns do not
	/// leave empty in GNU grep 3.11, so `\(\(a*\)*\)*\1b` counts `0` on `b`
	/// and on `bb`, and the back-references to the groups of the outermost
	/// group or repetition match nothing here. A single loop, one whose
	/// operand cannot be empty, or one under a count (`\{2\}`, `\?`) reads the
	/// plain way. Failure mode: the back-reference matched the empty text of
	/// the group, so `b` matched. Each expectation is GNU grep 3.11's.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_back_reference_into_nested_loops_matches_nothing_as_gnu_does() {
		for (args, stdin, expected) in [
			(&[&b"-c"[..], br"\(\(a*\)*\)*\1b"][..], &b"b\n"[..], (1, &b"0\n"[..])),
			(&[b"-c", br"\(\(a*\)*\)*\1b"], b"bb\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)*\)*\1b"], b"ba\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)*\)*\1b"], b"xb\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)*\)\1b"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)*\)\1b"], b"ab\n", (1, b"0\n")),
			(&[b"-cE", br"((a*)*)*\1b"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\?\)*\)*\1b"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\?\)*\)\1b"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a\|\)*\)*\1b"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)\+\)*\1b"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)\{1,\}\)*\1b"], b"b\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*b*\)*\)*\1c"], b"c\n", (1, b"0\n")),
			(&[b"-c", br"\(\(a*\)*\)*\2b"], b"b\n", (1, b"0\n")),
			// One loop, an operand that cannot be empty, or a count: plain.
			(&[b"-c", br"\(a*\)*\1b"], b"b\n", (0, b"1\n")),
			(&[b"-c", br"\(a*\)*\1b"], b"ab\n", (0, b"1\n")),
			(&[b"-cE", br"(a*)*\1b"], b"b\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\)*\)*\1b"], b"b\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a\+\)*\)*\1b"], b"b\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a*\)\)*\1b"], b"b\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a*\)\{2\}\)*\1b"], b"b\n", (0, b"1\n")),
			(&[b"-c", br"\(\(a*\)\?\)*\1b"], b"b\n", (0, b"1\n")),
		] {
			let (code, out, err) = run_bytes(args, stdin, "C.UTF-8").await;
			let shown: Vec<String> = args.iter().map(|arg| arg.escape_ascii().to_string()).collect();
			let line = stdin.escape_ascii();
			assert_eq!((code, out.as_slice()), expected, "grep {shown:?} on {line}: {err}");
		}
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
}

