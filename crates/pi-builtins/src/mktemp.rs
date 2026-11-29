//! `mktemp` builtin: create and display a temporary file or directory from a
//! template.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	env,
	ffi::{OsStr, OsString},
	io::{self, ErrorKind, Write},
	ops::Range,
	path::{Path, PathBuf, is_separator},
};

use clap::{
	Arg, ArgAction, ArgMatches, Command,
	builder::{TypedValueParser, ValueParserFactory},
};
use pi_vfs::{BlockingFs, TempOptions};
use rand::{
	RngExt as _, SeedableRng as _,
	rngs::{self, SmallRng},
};
use thiserror::Error;

use crate::host::{Host, Utility, forward_slash_display, format_usage, matches_parser, os_bytes};

static DEFAULT_TEMPLATE: &str = "tmp.XXXXXXXXXX";

static OPT_DIRECTORY: &str = "directory";
static OPT_DRY_RUN: &str = "dry-run";
static OPT_QUIET: &str = "quiet";
static OPT_SUFFIX: &str = "suffix";
static OPT_TMPDIR: &str = "tmpdir";
static OPT_P: &str = "p";
static OPT_T: &str = "t";

static ARG_TEMPLATE: &str = "template";

/// Variables naming the temporary directory, in precedence order. The shell
/// emulates bash, so `TMPDIR` comes first on every platform; Windows sessions
/// usually carry only `TMP`/`TEMP`.
#[cfg(not(windows))]
const TMPDIR_ENV_VARS: &[&str] = &["TMPDIR"];
#[cfg(windows)]
const TMPDIR_ENV_VARS: &[&str] = &["TMPDIR", "TMP", "TEMP"];

const FALLBACK_TMPDIR: &str = "/tmp";

/// A refusal. Those that name a template, a suffix or a path, which may hold
/// bytes that are not UTF-8, carry it already quoted as GNU quotes it in the
/// shell's locale (see [`Params::from`] and [`exec`]): the error's
/// `Display` has no host.
#[derive(Error, Debug)]
enum MkTempError {
	#[error("with --suffix, template {0} must end in X")]
	MustEndInX(String),

	#[error("too few X's in template {0}")]
	TooFewXs(String),

	#[error("invalid template, {0}, contains directory separator")]
	PrefixContainsDirSeparator(String),

	#[error("invalid suffix {0}, contains directory separator")]
	SuffixContainsDirSeparator(String),

	#[error("invalid template, {0}; with --tmpdir, it may not be absolute")]
	InvalidTemplate(String),

	#[error("too many templates")]
	TooManyTemplates,

	#[error("failed to create {0} via template {1}: No such file or directory")]
	NotFound(&'static str, String),

	#[error(transparent)]
	Io(#[from] io::Error),
}

/// Options parsed from the command line.
///
/// This provides a layer of indirection between the application logic and
/// `clap`, allowing each to vary independently.
#[derive(Clone)]
struct Options {
	/// Whether to create a temporary directory instead of a file.
	directory: bool,
	/// Whether to just print the name of a file that would have been created.
	dry_run: bool,
	/// Whether to suppress file creation error messages.
	quiet: bool,
	/// The directory in which to create the temporary file.
	tmpdir: Option<PathBuf>,
	/// The suffix to append to the temporary file, if any.
	suffix: Option<OsString>,
	/// Whether to treat the template argument as a single file path component.
	treat_as_template: bool,
	/// The template to use for the name of the temporary file.
	template: OsString,
}

impl Options {
	fn from(matches: &ArgMatches, host: &Host) -> Self {
		let tmpdir = matches
			.get_one::<Option<PathBuf>>(OPT_TMPDIR)
			.or_else(|| matches.get_one::<Option<PathBuf>>(OPT_P))
			.map(|dir| match dir {
				// If the argument of -p/--tmpdir is non-empty, use it as the tmpdir.
				Some(dir) => dir.clone(),
				// Otherwise use $TMPDIR if set, else the system default.
				None => get_tmpdir_env_or_default(host),
			});
		let (tmpdir, template) = match matches.get_one::<OsString>(ARG_TEMPLATE) {
			// If no template argument is given, `--tmpdir` is implied.
			None => (
				Some(tmpdir.unwrap_or_else(|| get_tmpdir_env_or_default(host))),
				OsString::from(DEFAULT_TEMPLATE),
			),
			Some(template) => {
				let tmpdir = if let Some(tmpdir) = tmpdir_var(host)
					&& matches.get_flag(OPT_T)
				{
					Some(PathBuf::from(tmpdir))
				} else if tmpdir.is_some() {
					tmpdir
				} else if matches.get_flag(OPT_T) || matches.contains_id(OPT_TMPDIR) {
					Some(get_tmpdir_env_or_default(host))
				} else {
					None
				};
				(tmpdir, template.clone())
			},
		};
		Self {
			directory: matches.get_flag(OPT_DIRECTORY),
			dry_run: matches.get_flag(OPT_DRY_RUN),
			quiet: matches.get_flag(OPT_QUIET),
			tmpdir,
			suffix: matches.get_one::<OsString>(OPT_SUFFIX).cloned(),
			treat_as_template: matches.get_flag(OPT_T),
			template,
		}
	}
}

/// Parameters controlling the path and name of the temporary entry.
struct Params {
	/// The directory that will contain the temporary entry.
	directory: PathBuf,
	/// The non-random prefix of the temporary entry.
	prefix: OsString,
	/// The number of random characters in the name.
	num_rand_chars: usize,
	/// The non-random suffix of the temporary entry.
	suffix: OsString,
}

/// Finds the last contiguous block of at least three `X` characters.
fn find_last_contiguous_block_of_xs(bytes: &[u8]) -> Option<(usize, usize)> {
	let end = bytes.iter().rposition(|&b| b == b'X')?;
	let mut start = end;
	while start > 0 && bytes[start - 1] == b'X' {
		start -= 1;
	}
	(end + 1 - start >= 3).then_some((start, end + 1))
}

/// The bytes `range` of `template`, whose bounds are each an end of it or
/// beside an ASCII byte (an `X` of the random run, a separator).
fn template_part(template: &OsStr, range: Range<usize>) -> &OsStr {
	// SAFETY: each bound is an end of the string or sits right before or
	// after an ASCII byte, a valid boundary for `from_encoded_bytes_unchecked`.
	unsafe { OsStr::from_encoded_bytes_unchecked(&template.as_encoded_bytes()[range]) }
}

/// Whether `part` holds a directory separator (each is one ASCII byte: `/`,
/// plus `\` on Windows).
fn has_separator(part: &OsStr) -> bool {
	part.as_encoded_bytes().iter().any(|&b| is_separator(char::from(b)))
}

impl Params {
	/// The parts of `options`' template, or the refusal that names a template
	/// or suffix, quoted as GNU quotes a name in `host`'s locale.
	fn from(options: Options, host: &Host) -> Result<Self, MkTempError> {
		let quoted = |name: &OsStr| {
			crate::locale::gnu_quote_bytes(crate::locale::ctype_is_utf8(host), name.as_encoded_bytes())
		};
		// The template's bytes, which need not be UTF-8: as GNU's,
		// `mktemp $'\xff'XXX` creates a name that starts with that byte.
		let mut template = options.template;
		if options.suffix.is_some() && template.as_encoded_bytes().last() != Some(&b'X') {
			return Err(MkTempError::MustEndInX(quoted(&template)));
		}

		let (i, j) = match find_last_contiguous_block_of_xs(template.as_encoded_bytes()) {
			Some(indices) => indices,
			// BSD `mktemp -t PREFIX` treats PREFIX as a name prefix.
			None if options.treat_as_template => {
				template.push(".XXXXXXXXXX");
				let j = template.len();
				(j - 10, j)
			},
			None => return Err(MkTempError::TooFewXs(quoted(&template))),
		};

		// Split the template prefix into its directory part (through the last
		// separator) and the file-name prefix, then place the directory part
		// under the option directory. Splitting the template itself keeps an
		// empty file-name prefix distinct from the option directory's last
		// component, which matters for URL directories.
		let tmpdir = options.tmpdir;
		let prefix_from_template = template_part(&template, 0..i);
		if options.treat_as_template && has_separator(prefix_from_template) {
			return Err(MkTempError::PrefixContainsDirSeparator(quoted(&template)));
		}
		if tmpdir.is_some() && Path::new(prefix_from_template).is_absolute() {
			return Err(MkTempError::InvalidTemplate(quoted(&template)));
		}
		let split = prefix_from_template
			.as_encoded_bytes()
			.iter()
			.rposition(|&b| is_separator(char::from(b)))
			.map_or(0, |pos| pos + 1);
		let template_dir = template_part(&template, 0..split);
		let prefix = template_part(&template, split..i).to_os_string();
		let directory = match tmpdir {
			Some(tmpdir) if template_dir.is_empty() => tmpdir,
			Some(tmpdir) => pi_vfs::join_path(&tmpdir, Path::new(template_dir)),
			None => PathBuf::from(template_dir),
		};

		// Combine a suffix embedded in the template with `--suffix`.
		let mut suffix = template_part(&template, j..template.len()).to_os_string();
		if let Some(suffix_from_option) = options.suffix {
			suffix.push(suffix_from_option);
		}
		if has_separator(&suffix) {
			return Err(MkTempError::SuffixContainsDirSeparator(quoted(&suffix)));
		}

		Ok(Self { directory, prefix, num_rand_chars: j - i, suffix })
	}
}

/// Parses an empty directory option as `None` and a non-empty one as a path.
#[derive(Clone, Debug)]
struct OptionalPathBufParser;

impl TypedValueParser for OptionalPathBufParser {
	type Value = Option<PathBuf>;

	fn parse_ref(
		&self,
		_cmd: &Command,
		_arg: Option<&Arg>,
		value: &OsStr,
	) -> Result<Self::Value, clap::Error> {
		if value.is_empty() {
			Ok(None)
		} else {
			Ok(Some(PathBuf::from(value)))
		}
	}
}

impl ValueParserFactory for OptionalPathBufParser {
	type Parser = Self;

	fn value_parser() -> Self::Parser {
		Self
	}
}

/// Parsed `mktemp` invocation.
pub(crate) struct Mktemp {
	matches: ArgMatches,
}

matches_parser!(Mktemp, app);

impl Utility for Mktemp {
	const NAME: &'static str = "mktemp";

	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		// Upstream replaces clap's generic positional overflow diagnostic with
		// GNU mktemp's concise message.
		if let Err(err) = app().try_get_matches_from(&argv)
			&& err.kind() == clap::error::ErrorKind::TooManyValues
			&& err.context().any(|(kind, value)| {
				kind == clap::error::ContextKind::InvalidArg
					&& value == &clap::error::ContextValue::String("[template]".into())
			})
		{
			return Err(MkTempError::TooManyTemplates.to_string());
		}
		Ok(argv)
	}

	fn run(self, host: &mut Host) -> i32 {
		let options = Options::from(&self.matches, host);

		// Under POSIXLY_CORRECT the template must be the last argument. Clap's
		// occurrence indices preserve that ordering after short-option expansion.
		if host.var("POSIXLY_CORRECT").is_some()
			&& self.matches.contains_id(ARG_TEMPLATE)
			&& !template_is_last(&self.matches)
		{
			host.error(MkTempError::TooManyTemplates, 1);
			return 1;
		}

		let dry_run = options.dry_run;
		let quiet = options.quiet;
		let make_dir = options.directory;
		let Params { directory, prefix, num_rand_chars, suffix } = match Params::from(options, host) {
			Ok(params) => params,
			Err(err) => {
				host.error(err, 1);
				return 1;
			},
		};

		let result = if dry_run {
			Ok(dry_exec(&directory, &prefix, num_rand_chars, &suffix))
		} else {
			exec(host, &directory, &prefix, num_rand_chars, &suffix, make_dir)
		};
		let path = match result {
			Ok(path) => path,
			Err(_) if quiet => return 1,
			Err(err) => {
				host.error(err, 1);
				return 1;
			},
		};

		let Some(bytes) = os_bytes(path.as_os_str()) else {
			host.error("failed to print directory name: path contains invalid text", 1);
			return 1;
		};
		if host.stdout.write_all(bytes).is_err()
			|| host.stdout.write_all(b"\n").is_err()
			|| host.stdout.flush().is_err()
		{
			return 1;
		}
		0
	}
}

/// Returns whether the template occurred after every option and option value.
fn template_is_last(matches: &ArgMatches) -> bool {
	let Some(template_index) = matches.index_of(ARG_TEMPLATE) else {
		return true;
	};
	[
		OPT_DIRECTORY,
		OPT_DRY_RUN,
		OPT_QUIET,
		OPT_SUFFIX,
		OPT_TMPDIR,
		OPT_P,
		OPT_T,
	]
	.into_iter()
	.filter_map(|id| matches.index_of(id))
	.all(|index| index < template_index)
}

/// Builds the `mktemp` command-line model.
fn app() -> Command {
	Command::new(Mktemp::NAME)
		.version("0.8.0")
		.about("Create a temporary file or directory.")
		.override_usage(format_usage("mktemp [OPTION]... [TEMPLATE]"))
		.infer_long_args(true)
		.arg(
			Arg::new(OPT_DIRECTORY)
				.short('d')
				.long(OPT_DIRECTORY)
				.help("Make a directory instead of a file")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_DRY_RUN)
				.short('u')
				.long(OPT_DRY_RUN)
				.help("do not create anything; merely print a name (unsafe)")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_QUIET)
				.short('q')
				.long(OPT_QUIET)
				.help("Fail silently if an error occurs.")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_SUFFIX)
				.long(OPT_SUFFIX)
				.help(
					"append SUFFIX to TEMPLATE; SUFFIX must not contain a path separator. This option \
					 is implied if TEMPLATE does not end with X.",
				)
				.value_name("SUFFIX")
				.value_parser(clap::value_parser!(OsString)),
		)
		.arg(
			Arg::new(OPT_P)
				.short('p')
				.help("short form of --tmpdir")
				.value_name("DIR")
				.num_args(1)
				.value_parser(OptionalPathBufParser)
				.value_hint(clap::ValueHint::DirPath),
		)
		.arg(
			Arg::new(OPT_TMPDIR)
				.long(OPT_TMPDIR)
				.help(
					"interpret TEMPLATE relative to DIR; if DIR is not specified, use $TMPDIR ($TMP or \
					 $TEMP on windows) if set, else /tmp. With this option, TEMPLATE must not be an absolute \
					 name; unlike with -t, TEMPLATE may contain slashes, but mktemp creates only the \
					 final component",
				)
				.value_name("DIR")
				.num_args(0..=1)
				.require_equals(true)
				.overrides_with(OPT_P)
				.value_parser(OptionalPathBufParser)
				.value_hint(clap::ValueHint::DirPath),
		)
		.arg(
			Arg::new(OPT_T)
				.short('t')
				.help(
					"Generate a template (using the supplied prefix and TMPDIR (TMP or TEMP on windows) \
					 if set) to create a filename template [deprecated]",
				)
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(ARG_TEMPLATE)
				.num_args(..=1)
				.value_parser(clap::value_parser!(OsString)),
		)
}

fn dry_exec(tmpdir: &Path, prefix: &OsStr, rand: usize, suffix: &OsStr) -> PathBuf {
	let mut random = vec![b'X'; rand];
	SmallRng::try_from_rng(&mut rngs::SysRng)
		.unwrap_or_else(|_| SmallRng::seed_from_u64(random.as_ptr().addr() as u64))
		.fill(&mut random[..]);
	for byte in &mut random {
		*byte = match *byte % 62 {
			v @ 0..=9 => v + b'0',
			v @ 10..=35 => v - 10 + b'a',
			v @ 36..=61 => v - 36 + b'A',
			_ => unreachable!(),
		};
	}
	let mut name = prefix.to_os_string();
	// Every byte was mapped into the ASCII alphanumeric range.
	name.push(String::from_utf8(random).unwrap());
	name.push(suffix);
	display_join(tmpdir, &name)
}

/// Creates a temporary file (owner-only, `0o600`) or directory (`0o700`)
/// with `create_new` semantics in `dir` on the shell's filesystem.
fn make_temp(
	fs: &BlockingFs,
	dir: &Path,
	prefix: &OsStr,
	rand: usize,
	suffix: &OsStr,
	make_dir: bool,
) -> io::Result<PathBuf> {
	let options = TempOptions::new().prefix(prefix).random_len(rand).suffix(suffix);
	if make_dir {
		fs.create_temp_dir(dir, &options)
	} else {
		fs.create_temp(dir, &options).and_then(|(path, file)| match file.close() {
			Ok(()) => Ok(path),
			Err(error) => {
				// The name is never printed, so nobody else could remove it.
				let _ = fs.for_cleanup().remove_file(&path);
				Err(error)
			},
		})
	}
}

fn exec(
	host: &Host,
	dir: &Path,
	prefix: &OsStr,
	rand: usize,
	suffix: &OsStr,
	make_dir: bool,
) -> Result<PathBuf, MkTempError> {
	// Only the filesystem-facing form is resolved. The returned path retains
	// the spelling implied by the user's operands, which scripts consume.
	let resolved_dir = host.resolve(dir);
	let created = make_temp(host.fs(), &resolved_dir, prefix, rand, suffix, make_dir).map_err(|err| {
		if err.kind() == ErrorKind::NotFound {
			// The template as the user wrote it, quoted as GNU quotes it in
			// the shell's locale.
			let mut filename = prefix.to_os_string();
			filename.push("X".repeat(rand));
			filename.push(suffix);
			let template = display_join(dir, &filename);
			MkTempError::NotFound(
				if make_dir { "directory" } else { "file" },
				crate::locale::gnu_quote_bytes(
					crate::locale::ctype_is_utf8(host),
					template.as_os_str().as_encoded_bytes(),
				),
			)
		} else {
			err.into()
		}
	})?;
	let filename = pi_vfs::file_name(&created).expect("temporary path has a file name");
	Ok(display_join(dir, &filename))
}

/// Path of `name` inside `dir` as printed: separators `/`, as GNU mktemp
/// concatenates them, except where Windows requires native spelling.
fn display_join(dir: &Path, name: &OsStr) -> PathBuf {
	let joined = pi_vfs::join_path(dir, Path::new(name));
	forward_slash_display(&joined).unwrap_or(joined)
}

/// The shell's temporary-directory variable, if any is set.
fn tmpdir_var(host: &Host) -> Option<&str> {
	TMPDIR_ENV_VARS.iter().find_map(|name| host.var(name))
}

/// Reads the shell's temporary-directory variable, falling back to the platform
/// default. An explicitly empty variable uses `/tmp`, matching GNU mktemp.
fn get_tmpdir_env_or_default(host: &Host) -> PathBuf {
	match tmpdir_var(host) {
		Some("") => PathBuf::from(FALLBACK_TMPDIR),
		Some(value) => PathBuf::from(value),
		None => env::temp_dir(),
	}
}

#[cfg(test)]
mod tests {
	use std::{
		env,
		ffi::OsString,
		io::Write,
		path::{Path, PathBuf},
	};

	use clap::Parser;

	use super::Mktemp;
	use crate::host::{Host, Utility};

	fn canonical_tempdir() -> (tempfile::TempDir, PathBuf) {
		let dir = tempfile::tempdir().unwrap();
		let canonical = std::fs::canonicalize(dir.path()).unwrap();
		(dir, canonical)
	}

	fn run_in(cwd: PathBuf, env: &[(&str, &str)], args: &[&str]) -> (i32, String, String) {
		let (mut host, capture) = Host::for_test(Mktemp::NAME, "", cwd);
		for (key, value) in env {
			host.set_test_var(key, value);
		}
		let argv: Vec<OsString> = std::iter::once(OsString::from(Mktemp::NAME))
			.chain(args.iter().map(OsString::from))
			.collect();
		let argv = match Mktemp::rewrite_argv(argv) {
			Ok(argv) => argv,
			Err(message) => {
				host.error(message, i32::from(Mktemp::USAGE_ERROR));
				return (i32::from(Mktemp::USAGE_ERROR), capture.out(), capture.err());
			},
		};
		let code = match Mktemp::try_parse_from(argv) {
			Ok(parsed) => parsed.run(&mut host),
			Err(err) => {
				let rendered = err.to_string();
				if err.use_stderr() {
					let _ = host.stderr.write_all(rendered.as_bytes());
					i32::from(Mktemp::USAGE_ERROR)
				} else {
					let _ = host.stdout.write_all(rendered.as_bytes());
					0
				}
			},
		};
		(code, capture.out(), capture.err())
	}

	fn tmpdir_env(dir: &Path) -> [(&str, &str); 1] {
		[("TMPDIR", dir.to_str().unwrap())]
	}

	#[test]
	fn default_invocation_creates_file_at_printed_path() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root.clone(), &tmpdir_env(&root), &[]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert!(printed.is_file());
		assert_eq!(printed.parent(), Some(root.as_path()));
		assert!(printed.file_name().unwrap().to_str().unwrap().starts_with("tmp."));
	}

	#[test]
	fn directory_flag_creates_directory() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root.clone(), &tmpdir_env(&root), &["-d"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert!(printed.is_dir());
		assert_eq!(printed.parent(), Some(root.as_path()));
	}

	#[test]
	fn relative_tmpdir_resolves_against_host_cwd_but_prints_relative() {
		let (_dir, root) = canonical_tempdir();
		std::fs::create_dir(root.join("sub")).unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &[], &["-p", "sub", "foo.XXXX"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert_eq!(printed.parent(), Some(Path::new("sub")));
		assert!(root.join(&printed).is_file());
	}

	#[test]
	fn relative_template_directory_resolves_against_host_cwd() {
		let (_dir, root) = canonical_tempdir();
		std::fs::create_dir(root.join("nested")).unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &[], &["nested/foo.XXXX"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert_eq!(printed.parent(), Some(Path::new("nested")));
		assert!(root.join(printed).is_file());
	}

	#[test]
	fn host_tmpdir_wins_over_process_environment() {
		let (_dir, root) = canonical_tempdir();
		assert_ne!(env::temp_dir(), root);
		let (code, stdout, stderr) = run_in(root.clone(), &tmpdir_env(&root), &[]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert_eq!(printed.parent(), Some(root.as_path()));
		assert!(printed.is_file());
	}

	#[test]
	fn too_few_xs_is_an_error() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root, &[], &["foo.XX"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert_eq!(stderr, "mktemp: too few X's in template 'foo.XX'\n");
	}

	#[test]
	fn bsd_t_prefix_creates_file_in_tmpdir() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root.clone(), &tmpdir_env(&root), &["-t", "omp"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert!(printed.is_file());
		assert_eq!(printed.parent(), Some(root.as_path()));
		let name = printed.file_name().unwrap().to_str().unwrap();
		assert!(name.starts_with("omp."));
		assert_eq!(name.len(), "omp.".len() + 10);
	}

	#[test]
	fn bsd_t_prefix_creates_directory_with_d_flag() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) =
			run_in(root.clone(), &tmpdir_env(&root), &["-d", "-t", "pfx"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert!(printed.is_dir());
		assert_eq!(printed.parent(), Some(root.as_path()));
	}

	#[test]
	fn gnu_t_template_keeps_template_behavior() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) =
			run_in(root.clone(), &tmpdir_env(&root), &["-t", "fooXXXX"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert!(printed.is_file());
		assert_eq!(printed.parent(), Some(root.as_path()));
		let name = printed.file_name().unwrap().to_str().unwrap();
		assert!(name.starts_with("foo"));
		assert_eq!(name.len(), "foo".len() + 4);
	}

	#[test]
	fn template_without_xs_without_t_remains_an_error() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root, &[], &["prefix"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert_eq!(stderr, "mktemp: too few X's in template 'prefix'\n");
	}

	#[test]
	fn dry_run_prints_nonexistent_path() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root.clone(), &tmpdir_env(&root), &["-u"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert_eq!(printed.parent(), Some(root.as_path()));
		assert!(!printed.exists());
	}

	#[test]
	fn suffix_is_appended_after_random_block() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) =
			run_in(root.clone(), &[], &["--suffix=.txt", "-p", ".", "fooXXXX"]);
		assert_eq!(code, 0);
		assert_eq!(stderr, "");
		let printed = PathBuf::from(stdout.trim_end_matches('\n'));
		assert!(root.join(&printed).is_file());
		let name = printed.file_name().unwrap().to_str().unwrap();
		assert!(name.starts_with("foo") && name.ends_with(".txt"));
	}

	#[test]
	fn quiet_suppresses_creation_error_message_but_not_exit_code() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) =
			run_in(root, &[], &["-q", "-p", "missing-dir", "foo.XXXX"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert_eq!(stderr, "");
	}

	#[test]
	fn creation_error_keeps_relative_template_in_diagnostic() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) =
			run_in(root, &[], &["-p", "missing-dir", "foo.XXXX"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert_eq!(
			stderr,
			"mktemp: failed to create file via template 'missing-dir/foo.XXXX': No such file or directory\n"
		);
	}

	#[test]
	fn too_many_templates_uses_gnu_diagnostic() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root, &[], &["one.XXXX", "two.XXXX"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert_eq!(stderr, "mktemp: too many templates\n");
	}

	#[test]
	fn posixly_correct_requires_template_last() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) =
			run_in(root, &[("POSIXLY_CORRECT", "1")], &["foo.XXXX", "-d"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert_eq!(stderr, "mktemp: too many templates\n");
	}

	#[test]
	fn help_renders_to_host_stdout() {
		let (code, stdout, stderr) = run_in(PathBuf::from("."), &[], &["--help"]);
		assert_eq!(code, 0);
		assert!(stdout.contains("Usage:"));
		assert!(stdout.contains("temporary file or directory"));
		assert_eq!(stderr, "");
	}

	/// Failure mode: handed a template's bytes, `mktemp` refused one that is
	/// not UTF-8 (`template contains invalid UTF-8`), where GNU's keeps its
	/// bytes: `mktemp $'\xff'XXX` creates and prints `\377` and three random
	/// letters or digits, `--suffix=$'\xff' aXXX` a name ending in `\377`, and
	/// `-d $'\xfe'XXX` a directory, each with exit 0.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_template_that_is_not_utf8_keeps_its_bytes() {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt as _};

		let cases: [(&[&[u8]], &[u8], &[u8]); 3] = [
			(&[b"\xffXXX"], b"\xff", b""),
			(&[b"--suffix=\xff", b"aXXX"], b"a", b"\xff"),
			(&[b"-d", b"\xfeXXX"], b"\xfe", b""),
		];
		for (args, prefix, suffix) in cases {
			let (_dir, root) = canonical_tempdir();
			let argv: Vec<&OsStr> = std::iter::once(OsStr::new("mktemp"))
				.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
				.collect();
			let (code, out, err) = crate::host::run_extra_bytes(&argv, b"", &root, &[]).await;
			assert_eq!((code, err.as_slice()), (0, &b""[..]), "{argv:?}");
			let name = out.strip_suffix(b"\n").unwrap_or(&out);
			let random = name
				.strip_prefix(prefix)
				.and_then(|rest| rest.strip_suffix(suffix))
				.unwrap_or_default();
			assert!(random.len() == 3 && random.iter().all(u8::is_ascii_alphanumeric), "{argv:?}: {out:?}");
			let created = root.join(OsStr::from_bytes(name));
			let made = if args[0] == b"-d" { created.is_dir() } else { created.is_file() };
			assert!(made, "{argv:?}: {out:?}");
		}
	}

	/// Failure mode: a template or suffix with a byte that is not UTF-8 reached
	/// a refusal, which quoted it as `os_display` does, with no locale: `$'\xFF'`
	/// where GNU writes `'\377'` in C and `‘\377’` in C.UTF-8. Each of the
	/// four refusals names the template or suffix as GNU does, with exit 1.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_refused_template_or_suffix_is_quoted_as_gnu_quotes_it() {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt as _};

		// The arguments, then the message with the quoted name between its
		// head and its tail.
		let cases: [(&[&[u8]], &str, &str, &str); 4] = [
			(&[b"\xff"], "too few X's in template ", "\\377", ""),
			(&[b"--suffix=s", b"\xffY"], "with --suffix, template ", "\\377Y", " must end in X"),
			(&[b"-t", b"a\xff/bXXX"], "invalid template, ", "a\\377/bXXX", ", contains directory separator"),
			(&[b"--suffix=/\xff", b"aXXX"], "invalid suffix ", "/\\377", ", contains directory separator"),
		];
		for (args, head, shown, tail) in cases {
			for (locale, open, close) in [("C", '\'', '\''), ("C.UTF-8", '\u{2018}', '\u{2019}')] {
				let (_dir, root) = canonical_tempdir();
				let argv: Vec<&OsStr> = std::iter::once(OsStr::new("mktemp"))
					.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
					.collect();
				let vars = [("LC_ALL", locale)];
				let (code, out, err) = crate::host::run_extra_bytes(&argv, b"", &root, &vars).await;
				let want = format!("mktemp: {head}{open}{shown}{close}{tail}\n");
				let err = String::from_utf8_lossy(&err);
				assert_eq!(
					(code, out.as_slice(), err.as_ref()),
					(1, &b""[..], want.as_str()),
					"{locale} {argv:?}"
				);
			}
		}
	}

	/// Failure mode: the two refusals that name a template and were left on
	/// `os_display`'s quote, which takes no locale, wrote `'…'` in C.UTF-8
	/// where GNU writes `‘…’`, and `$'/\xFFXXX'` where GNU writes `'/\377XXX'`
	/// in C and `‘/\377XXX’` in C.UTF-8: `--tmpdir` with a template that is
	/// absolute (`invalid template`) and a directory that does not exist
	/// (`failed to create file via template`). The rows in C with a template
	/// that is text are guards: they pass before the fix.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn the_other_refusals_that_name_a_template_are_quoted_as_gnu_quotes_it() {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt as _};

		let invalid = "invalid template, {}; with --tmpdir, it may not be absolute";
		let missing = "failed to create file via template {}: No such file or directory";
		let cases: [(&str, &[&[u8]], &str, &str); 6] = [
			("C", &[b"--tmpdir", b"/abcXXX"], invalid, "'/abcXXX'"),
			("C.UTF-8", &[b"--tmpdir", b"/abcXXX"], invalid, "\u{2018}/abcXXX\u{2019}"),
			("C", &[b"--tmpdir", b"/\xffXXX"], invalid, "'/\\377XXX'"),
			("C.UTF-8", &[b"--tmpdir", b"/\xffXXX"], invalid, "\u{2018}/\\377XXX\u{2019}"),
			("C", &[b"-p", b"/nosuchdir", b"aXXX"], missing, "'/nosuchdir/aXXX'"),
			("C.UTF-8", &[b"-p", b"/nosuchdir", b"aXXX"], missing, "\u{2018}/nosuchdir/aXXX\u{2019}"),
		];
		let mut wrong = Vec::new();
		for (locale, args, message, quoted) in cases {
			let (_dir, root) = canonical_tempdir();
			let argv: Vec<&OsStr> = std::iter::once(OsStr::new("mktemp"))
				.chain(args.iter().map(|arg| OsStr::from_bytes(arg)))
				.collect();
			let vars = [("LC_ALL", locale)];
			let (code, out, err) = crate::host::run_extra_bytes(&argv, b"", &root, &vars).await;
			let want = format!("mktemp: {}\n", message.replace("{}", quoted));
			let err = String::from_utf8_lossy(&err).into_owned();
			if (code, out.as_slice(), err.as_str()) != (1, &b""[..], want.as_str()) {
				wrong.push(format!("{locale} {argv:?}: {err:?}, want {want:?}"));
			}
		}
		assert!(wrong.is_empty(), "{wrong:#?}");
	}
}
