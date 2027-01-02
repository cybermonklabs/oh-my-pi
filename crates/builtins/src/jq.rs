//! `jq` builtin: jq 1.8.2's command-line JSON processor.
//!
//! The front end mirrors jq's `main.c`; the interpreter is jaq (`jaq-core`,
//! `jaq-std`, `jaq-json`), patched to jq's semantics.

use core::ops::ControlFlow;
use std::{
	cell::{Cell, RefCell},
	ffi::OsString,
	io::{self, BufRead, Write},
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
};

use crate::openfile::OpenFile;
use clap::{ArgMatches, Command, CommandFactory, FromArgMatches, Parser, error::ErrorKind};
use jaq_json::Val;
use omp_vfs::BlockingFs;

use crate::host::{Host, Utility};

use cli::Cli;
use filter::FileReports;

// Evaluation runs on the caller's stack: jaq evaluates filters through a heap
// pull driver (see `jaq_core::pull`), so deep filters and recursion do not grow
// the native stack. Value operations follow jaq-json's depth limits.

mod cli {
	//! Command-line argument parsing, as jq's `main`.
	use std::{ffi::OsString, path::PathBuf};

	use jaq_json::Val;

	use super::read;
	use crate::held::{self, TooLong};

	/// Printed after a usage error, as jq's `die`.
	const DIE: &str = "Use jq --help for help with command-line options,\nor see the jq manpage, or online docs at https://jqlang.org\n";

	/// What the arguments ask for.
	pub enum Action {
		Run(Cli),
		/// `--run-tests`: the library paths given before it and the arguments
		/// after it.
		RunTests { library_path: Vec<PathBuf>, args: Vec<OsString> },
		/// Done while parsing (`--help`, `--version`, a usage error): what jq
		/// prints and its exit status.
		Exit { stdout: String, stderr: String, code: i32 },
	}

	/// Output layout, as jq's `JV_PRINT_PRETTY`/`JV_PRINT_TAB`/indent flags.
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub enum Indent {
		Compact,
		Spaces(u8),
		Tab,
	}

	/// A named argument (`--arg` and friends); files are loaded after parsing.
	/// JSON texts are parsed here, within the limit ([`json`]).
	pub enum Named {
		Str(String),
		Json(Val),
		RawFile(OsString),
		SlurpFile(OsString),
	}

	/// A positional argument after `--args` or `--jsonargs`.
	pub enum Positional {
		Str(String),
		Json(Val),
	}

	pub struct Cli {
		pub null_input:    bool,
		pub raw_input:     bool,
		pub slurp:         bool,
		/// `--seq`: inputs are RFC 7464 text sequences (an RS byte may
		/// separate values) and every output is prefixed with RS.
		pub seq:           bool,
		/// `--stream`: each input arrives as jq's stream of `[path, leaf]`
		/// and closing `[path]` events instead of whole values.
		pub stream:        bool,
		/// `--stream-errors`: `--stream`, and an input parse error becomes a
		/// final `[error message, path]` event instead of failing the run.
		pub stream_errors: bool,

		/// Strings print raw (`-r`, `-j`, `--raw-output0`).
		pub raw_output:        bool,
		/// No newline after an output (`-j`, `--raw-output0`).
		pub raw_no_lf:         bool,
		/// NUL after an output (`--raw-output0`).
		pub raw_output0:       bool,
		pub ascii_output:      bool,
		pub sort_keys:         bool,
		pub color_output:      bool,
		pub monochrome_output: bool,
		pub indent:            Indent,
		pub unbuffered:        bool,
		pub exit_status:       bool,

		pub from_file:    bool,
		pub library_path: Vec<PathBuf>,

		/// Named arguments in command-line order; the first of a name wins.
		pub named:      Vec<(String, Named)>,
		/// The program text, or with `from_file` its path.
		pub filter:     Option<Filter>,
		pub files:      Vec<PathBuf>,
		pub positional: Vec<Positional>,
		/// What the values of the named and positional arguments take
		/// ([`read::bound_size`]): held for the whole run, they count
		/// against the limit with all else it holds.
		pub held:       usize,
	}

	pub enum Filter {
		Inline(String),
		FromFile(PathBuf),
	}

	/// The options jq knows, by their short or long spelling.
	#[derive(Clone, Copy)]
	enum Opt {
		Slurp,
		RawOutput,
		RawOutput0,
		JoinOutput,
		CompactOutput,
		ColorOutput,
		MonochromeOutput,
		AsciiOutput,
		Unbuffered,
		SortKeys,
		RawInput,
		NullInput,
		FromFile,
		LibraryPath,
		Binary,
		Tab,
		Indent,
		Seq,
		Stream,
		StreamErrors,
		ExitStatus,
		Args,
		JsonArgs,
		Arg,
		ArgJson,
		RawFile,
		SlurpFile,
		Debug,
		Help,
		Version,
		BuildConfiguration,
		RunTests,
	}

	impl Opt {
		fn short(c: char) -> Option<Self> {
			Some(match c {
				's' => Self::Slurp,
				'r' => Self::RawOutput,
				'j' => Self::JoinOutput,
				'c' => Self::CompactOutput,
				'C' => Self::ColorOutput,
				'M' => Self::MonochromeOutput,
				'a' => Self::AsciiOutput,
				'S' => Self::SortKeys,
				'R' => Self::RawInput,
				'n' => Self::NullInput,
				'f' => Self::FromFile,
				'L' => Self::LibraryPath,
				'b' => Self::Binary,
				'e' => Self::ExitStatus,
				'h' => Self::Help,
				'V' => Self::Version,
				_ => return None,
			})
		}

		fn long(s: &str) -> Option<Self> {
			Some(match s {
				"slurp" => Self::Slurp,
				"raw-output" => Self::RawOutput,
				"raw-output0" => Self::RawOutput0,
				"join-output" => Self::JoinOutput,
				"compact-output" => Self::CompactOutput,
				"color-output" => Self::ColorOutput,
				"monochrome-output" => Self::MonochromeOutput,
				"ascii-output" => Self::AsciiOutput,
				"unbuffered" => Self::Unbuffered,
				"sort-keys" => Self::SortKeys,
				"raw-input" => Self::RawInput,
				"null-input" => Self::NullInput,
				"from-file" => Self::FromFile,
				"library-path" => Self::LibraryPath,
				"binary" => Self::Binary,
				"tab" => Self::Tab,
				"indent" => Self::Indent,
				"seq" => Self::Seq,
				"stream" => Self::Stream,
				"stream-errors" => Self::StreamErrors,
				"exit-status" => Self::ExitStatus,
				"args" => Self::Args,
				"jsonargs" => Self::JsonArgs,
				"arg" => Self::Arg,
				"argjson" => Self::ArgJson,
				"rawfile" => Self::RawFile,
				"slurpfile" => Self::SlurpFile,
				"debug-dump-disasm" | "debug-trace=all" | "debug-trace" => Self::Debug,
				"help" => Self::Help,
				"version" => Self::Version,
				"build-configuration" => Self::BuildConfiguration,
				"run-tests" => Self::RunTests,
				_ => return None,
			})
		}
	}

	/// How positional arguments after the program are taken.
	enum Mode {
		Files,
		Strings,
		Json,
	}

	/// A usage error: `message`, then jq's `die` hint, status 2.
	fn die(message: impl Into<String>) -> Action {
		let mut stderr = message.into();
		stderr.push_str(DIE);
		Action::Exit { stdout: String::new(), stderr, code: 2 }
	}

	/// Why an argument's value was not taken.
	enum Refused {
		/// Its text is not one JSON text.
		Invalid,
		/// It does not fit the room the values bound before it left.
		TooLong(TooLong),
	}

	/// `text` as one JSON text, as jq's `jv_parse`, bound beside the `held`
	/// bytes the arguments' values before it take ([`bind`]). The text's cost
	/// as input ([`read::json_cost`]) is checked against the room left before
	/// it is parsed, so the parse keeps no more than that room. The parse
	/// builds no error text (`parse_one`): jq's message for an invalid text
	/// holds none of it, and jaq's holds all of it.
	fn json(text: &OsString, held: &mut usize, limit: usize) -> Result<Val, Refused> {
		let text = text.to_string_lossy();
		let room = limit.saturating_sub(*held);
		held::check_limit(read::json_cost(text.as_bytes()), room)
			.map_err(|_| Refused::TooLong(TooLong { limit }))?;
		let value = jaq_json::read::parse_one(text.as_bytes()).map_err(|_| Refused::Invalid)?;
		bind(held, read::bound_size(&value, limit), limit).map_err(Refused::TooLong)?;
		Ok(value)
	}

	/// Counts `size`, what an argument's value takes, beside the `held` bytes
	/// of the values before it: past `limit` together it is refused.
	fn bind(held: &mut usize, size: usize, limit: usize) -> Result<(), TooLong> {
		let total = held.saturating_add(size);
		held::check_limit(total, limit)?;
		*held = total;
		Ok(())
	}

	/// An argument's value past the limit: the named error, naming the
	/// option, and jq's status for a system error, 2.
	fn too_long(what: &str, too_long: TooLong) -> Action {
		let stderr = format!("jq: {what}: {too_long}\n");
		Action::Exit { stdout: String::new(), stderr, code: 2 }
	}

	/// Whether jq takes `arg` for options rather than a positional argument,
	/// as jq's `isoptish`: `-` alone, `-1` or `-.` are positional.
	fn is_optish(arg: &[u8]) -> bool {
		matches!(arg, [b'-', b'-', ..]) || matches!(arg, [b'-', c, ..] if c.is_ascii_alphabetic())
	}

	impl Cli {
		fn has_named(&self, name: &str) -> bool {
			self.named.iter().any(|(n, _)| n == name)
		}

		/// Parses `argv` (`argv[0]` is the command name) as jq's `main` does,
		/// option by option, so the first problem met is the one reported.
		/// The arguments' values are held for the whole run, so each counts
		/// against `limit` as it is parsed, with the ones before it ([`bind`]):
		/// past it jq fails with the named error and status 2.
		pub fn parse(argv: Vec<OsString>, limit: usize) -> Action {
			let mut cli = Self {
				null_input:        false,
				raw_input:         false,
				slurp:             false,
				seq:               false,
				stream:            false,
				stream_errors:     false,
				raw_output:        false,
				raw_no_lf:         false,
				raw_output0:       false,
				ascii_output:      false,
				sort_keys:         false,
				color_output:      false,
				monochrome_output: false,
				indent:            Indent::Spaces(2),
				unbuffered:        false,
				exit_status:       false,
				from_file:         false,
				library_path:      Vec::new(),
				named:             Vec::new(),
				filter:            None,
				files:             Vec::new(),
				positional:        Vec::new(),
				held:              0,
			};
			let mut program: Option<&OsString> = None;
			let mut mode = Mode::Files;
			let mut args_done = false;
			let argc = argv.len();
			let mut i = 1;
			while i < argc {
				let arg = &argv[i];
				let bytes = arg.as_encoded_bytes();
				if args_done || !is_optish(bytes) {
					if program.is_none() {
						program = Some(arg);
					} else {
						match mode {
							Mode::Strings => {
								let value = arg.to_string_lossy().into_owned();
								if let Err(e) = bind(&mut cli.held, read::string_size(value.len()), limit) {
									return too_long("--args", e);
								}
								cli.positional.push(Positional::Str(value));
							},
							Mode::Json => match json(arg, &mut cli.held, limit) {
								Ok(value) => cli.positional.push(Positional::Json(value)),
								Err(Refused::Invalid) => {
									return die("jq: invalid JSON text passed to --jsonargs\n");
								},
								Err(Refused::TooLong(e)) => return too_long("--jsonargs", e),
							},
							Mode::Files => cli.files.push(arg.into()),
						}
					}
					i += 1;
					continue;
				}
				if bytes == b"--" {
					args_done = true;
					i += 1;
					continue;
				}
				let text = arg.to_string_lossy();
				let (mut text, is_short) = match text.strip_prefix("--") {
					Some(long) => (long, false),
					None => (&text[1..], true),
				};
				// a long option in one step, or a cluster of short ones
				while !text.is_empty() {
					let opt = if is_short {
						let c = text.chars().next().expect("not empty");
						let Some(opt) = Opt::short(c) else {
							return die(format!("jq: Unknown option -{c}\n"));
						};
						text = &text[c.len_utf8()..];
						opt
					} else {
						let Some(opt) = Opt::long(text) else {
							return die(format!("jq: Unknown option --{text}\n"));
						};
						text = "";
						opt
					};
					// the two arguments after option `i`, if there are two
					let pair = |name: &str, what: &str| {
						if i + 2 < argc {
							Ok((argv[i + 1].to_string_lossy().into_owned(), &argv[i + 2]))
						} else {
							Err(die(format!("jq: --{name} takes two parameters (e.g. --{name} varname {what})\n")))
						}
					};
					match opt {
						Opt::Slurp => cli.slurp = true,
						Opt::RawOutput => cli.raw_output = true,
						Opt::RawOutput0 => (cli.raw_output, cli.raw_no_lf, cli.raw_output0) = (true, true, true),
						Opt::JoinOutput => (cli.raw_output, cli.raw_no_lf) = (true, true),
						Opt::CompactOutput => cli.indent = Indent::Compact,
						Opt::ColorOutput => cli.color_output = true,
						Opt::MonochromeOutput => cli.monochrome_output = true,
						Opt::AsciiOutput => cli.ascii_output = true,
						Opt::Unbuffered => cli.unbuffered = true,
						Opt::SortKeys => cli.sort_keys = true,
						Opt::RawInput => cli.raw_input = true,
						Opt::NullInput => cli.null_input = true,
						Opt::FromFile => cli.from_file = true,
						Opt::LibraryPath => {
							if !text.is_empty() {
								cli.library_path.push(PathBuf::from(text));
								text = "";
							} else if i + 1 >= argc {
								return die("-L takes a parameter: (e.g. -L /search/path or -L/search/path)\n");
							} else {
								cli.library_path.push(PathBuf::from(&argv[i + 1]));
								i += 1;
							}
						},
						Opt::Binary | Opt::Debug => {},
						Opt::Tab => cli.indent = Indent::Tab,
						Opt::Indent => {
							if i + 1 >= argc {
								return die("jq: --indent takes one parameter\n");
							}
							cli.indent = match parse_indent(argv[i + 1].as_encoded_bytes()) {
								Some(-1) => Indent::Tab,
								Some(n) => Indent::Spaces(n as u8),
								None => return die("jq: --indent takes a number between -1 and 7\n"),
							};
							i += 1;
						},
						Opt::Seq => cli.seq = true,
						Opt::Stream => cli.stream = true,
						Opt::StreamErrors => (cli.stream, cli.stream_errors) = (true, true),
						Opt::ExitStatus => cli.exit_status = true,
						Opt::Args => mode = Mode::Strings,
						Opt::JsonArgs => mode = Mode::Json,
						Opt::Arg => {
							let (name, value) = match pair("arg", "value") {
								Ok(pair) => pair,
								Err(action) => return action,
							};
							if !cli.has_named(&name) {
								let value = value.to_string_lossy().into_owned();
								if let Err(e) = bind(&mut cli.held, read::string_size(value.len()), limit) {
									return too_long(&format!("--arg {name}"), e);
								}
								cli.named.push((name, Named::Str(value)));
							}
							i += 2;
						},
						Opt::ArgJson => {
							let (name, text) = match pair("argjson", "text") {
								Ok(pair) => pair,
								Err(action) => return action,
							};
							if !cli.has_named(&name) {
								let value = match json(text, &mut cli.held, limit) {
									Ok(value) => value,
									Err(Refused::Invalid) => {
										return die("jq: invalid JSON text passed to --argjson\n");
									},
									Err(Refused::TooLong(e)) => {
										return too_long(&format!("--argjson {name}"), e);
									},
								};
								cli.named.push((name, Named::Json(value)));
							}
							i += 2;
						},
						Opt::RawFile | Opt::SlurpFile => {
							let raw = matches!(opt, Opt::RawFile);
							let which = if raw { "rawfile" } else { "slurpfile" };
							let (name, path) = match pair(which, "filename") {
								Ok(pair) => pair,
								Err(action) => return action,
							};
							if !cli.has_named(&name) {
								let path = path.clone();
								let file = if raw { Named::RawFile(path) } else { Named::SlurpFile(path) };
								cli.named.push((name, file));
							}
							i += 2;
						},
						Opt::Help => {
							let stdout = include_str!("jq-help.txt").to_owned();
							return Action::Exit { stdout, stderr: String::new(), code: 0 };
						},
						Opt::Version => {
							let stdout = format!("jq-{}\n", super::VERSION);
							return Action::Exit { stdout, stderr: String::new(), code: 0 };
						},
						Opt::BuildConfiguration => {
							let stdout = format!("{}\n", super::BUILD_CONFIGURATION);
							return Action::Exit { stdout, stderr: String::new(), code: 0 };
						},
						Opt::RunTests => {
							let args = argv[i + 1..].to_vec();
							return Action::RunTests { library_path: cli.library_path, args };
						},
					}
				}
				i += 1;
			}
			// `-f` makes the program a file name wherever it is given
			cli.filter = program.map(|program| {
				if cli.from_file {
					Filter::FromFile(program.into())
				} else {
					Filter::Inline(program.to_string_lossy().into_owned())
				}
			});
			Action::Run(cli)
		}

		/// Whether output is colored, as jq's `main`: on a terminal unless
		/// `NO_COLOR` is set and not empty; `-C` forces it and `-M` wins.
		pub fn color(&self, terminal: bool, no_color: Option<&str>) -> bool {
			let tty = terminal && no_color.is_none_or(str::is_empty);
			(tty || self.color_output) && !self.monochrome_output
		}
	}

	/// The `--indent` value, as jq's check of `strtol`: an integer from -1
	/// to 7, without leading space or trailing text.
	fn parse_indent(text: &[u8]) -> Option<i8> {
		let digits = match text {
			[b'+' | b'-', rest @ ..] => rest,
			_ => text,
		};
		if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
			return None;
		}
		let n: i64 = core::str::from_utf8(text).ok()?.parse().ok()?;
		(-1..=7).contains(&n).then_some(n as i8)
	}

	/// The usage text jq prints when it has no program, as its `usage(2, 1)`.
	pub fn short_usage() -> &'static str {
		let help = include_str!("jq-help.txt");
		&help[..help.find("Command options:\n").expect("help lists the options")]
	}

	pub const SHORT_USAGE_HINT: &str = "For listing the command options, use jq --help.\n";
}

mod filter {
	//! Filter parsing, compilation, and execution.
	use core::fmt::{self, Display, Formatter};
	use std::{
		io,
		path::{Path, PathBuf},
	};

	use jaq_core::{
		Ctx, DataT, Error as CoreError, Exn, RunPtr, ValR, Vars, box_iter::box_once, compile, data,
		load, native, ops::Math,
	};
	use jaq_std::{
		ValT as _,
		input::{self, Inputs, RcIter},
	};
	use omp_vfs::BlockingFs;

	use super::{Error, Session, Val, output, read};

	pub type Filter = jaq_core::Filter<Kind>;

	/// Data kind of the builtin's filters: jaq-json values, with natives
	/// reaching the invocation through [`Data`].
	pub struct Kind;

	impl DataT for Kind {
		type Data<'a> = &'a Data<'a>;
		type Held = read::Collected;
		type V<'a> = Val;

		const CHECK_CANCELLATION: bool = true;
		const CHECK_COLLECT: bool = true;
		const CHECK_MATH: bool = true;

		/// A cancel, or a holder past the input limit
		/// ([`read::Position::over`]): the run stops, also inside a `try`.
		fn cancelled(data: &Self::Data<'_>) -> bool {
			data.session.stopped()
		}

		/// An array the filter builds (`[f]`, such as `[inputs]`) holds its
		/// values in slots ([`read::Collected`]), which count with all else
		/// the run holds: past the input limit the array fails with the
		/// named error. The run then stops ([`read::Position::over`]) and
		/// ends with jq's status for a system error, 2, also when a `try`
		/// caught the error.
		fn collect<'a>(
			data: &Self::Data<'a>,
			held: &mut read::Collected,
			value: &Self::V<'a>,
		) -> Result<(), CoreError<Self::V<'a>>> {
			held.add(value, &data.session.input);
			over_limit(data.session, 0)
		}

		/// The array `[f]` made counts from now on while a value holds it
		/// ([`read::Kept::collected`]). Its record can grow the record's
		/// room, so the total is checked again: past the input limit the
		/// array fails as [`Kind::collect`] fails.
		fn collected<'a>(
			data: &Self::Data<'a>,
			held: read::Collected,
			array: &Self::V<'a>,
		) -> Result<(), CoreError<Self::V<'a>>> {
			data.session.input.kept.collected(array, held);
			over_limit(data.session, 0)
		}

		/// An array that `+` makes of two (`reduce inputs as $x ([]; . +
		/// [$x])`) counts before it is made ([`read::Kept::sum`]): past the
		/// input limit the operation fails as [`Kind::collect`] fails, and
		/// nothing is allocated for it. Then it counts while a value holds it
		/// ([`read::Kept::summed`]), and its record can grow the record's
		/// room: the total is checked again.
		fn math<'a>(
			data: &Self::Data<'a>,
			op: Math,
			l: Self::V<'a>,
			r: Self::V<'a>,
		) -> ValR<Self::V<'a>> {
			let kept = &data.session.input.kept;
			let Some(sum) = kept.sum(op, &l, &r) else { return op.run(l, r) };
			over_limit(data.session, sum.more())?;
			let array = op.run(l, r)?;
			kept.summed(sum, &array);
			over_limit(data.session, 0)?;
			Ok(array)
		}
	}

	/// The error of `more` bytes past the input limit beside all the run
	/// holds ([`read::Position::fits`]): the run then stops
	/// ([`read::Position::over`]) and ends with jq's status for a system
	/// error, 2, also when a `try` caught the error.
	fn over_limit(session: &Session, more: usize) -> Result<(), CoreError<Val>> {
		session.input.fits(more).map_err(|error| {
			session.input.over.set(Some(error));
			CoreError::str(error)
		})
	}

	/// What natives see while a filter runs.
	pub struct Data<'a> {
		lut:     &'a jaq_core::Lut<Kind>,
		inputs:  Inputs<'a, Val>,
		session: &'a Session,
		linker:  &'a Linker,
	}

	impl<'a> data::HasLut<'a, Kind> for &'a Data<'a> {
		fn lut(&self) -> &'a jaq_core::Lut<Kind> {
			self.lut
		}
	}

	impl<'a> input::HasInputs<'a, Val> for &'a Data<'a> {
		fn inputs(&self) -> Inputs<'a, Val> {
			self.inputs
		}
	}

	/// jq builtins that jaq lacks or defines differently, written in jq.
	/// Appended to the prelude, so they shadow jaq's definitions.
	const DEFS: &str = r#"
def tonumber: tonumber_;
"#;

	/// Natives that reach the invocation's session or its inputs, or format
	/// tables. Listed first: the compiler binds a call to the first native
	/// with a matching name and arity.
	///
	/// - `env`: the shell's exported environment, not the host process's.
	/// - `debug`, `stderr`, `halt_error`: write to the shell's stderr as jq's
	///   `debug_cb`/`stderr_cb` and its `halt_error` handling in `main`.
	/// - `input_filename`, `input_line_number`: the position of the current
	///   input, which jq's front end tracks and jaq's library cannot.
	/// - `tonumber_`, behind `tonumber`: accepts exactly one number literal,
	///   like jq; jaq's parses any JSON text, so `"1 2"` yields two numbers and
	///   `"+1"` prints `+1`.
	/// - `@csv`, `@tsv`: jq's `f_format` for tables.
	fn natives() -> [native::Filter<RunPtr<Kind>>; 9] {
		[
			("env", native::v(0), |cv| box_once(Ok(cv.0.data().session.env.clone()))),
			("debug", native::v(0), |cv| {
				let done = cv.0.data().session.debug(&cv.1);
				box_once(done.map(|()| cv.1).map_err(Exn::from))
			}),
			("stderr", native::v(0), |cv| {
				let session = cv.0.data().session;
				let done = match &cv.1 {
					Val::TStr(s) | Val::BStr(s) => Ok(session.write_stderr(s)),
					v => message(v).map(|json| session.write_stderr(&json)),
				};
				box_once(done.map(|()| cv.1).map_err(Exn::from))
			}),
			("halt_error", native::v(1), |mut cv| {
				let session = cv.0.data().session;
				let code = cv.0.pop_var();
				let Some(code) = code.as_f64() else {
					let e = jaq_json::msg::type_error(&cv.1, "halt_error/1: number required");
					return box_once(Err(Exn::from(e)));
				};
				let done = match &cv.1 {
					Val::Null => Ok(()),
					Val::TStr(s) | Val::BStr(s) => Ok(session.write_stderr(s)),
					v => message(v).map(|mut json| {
						json.push(b'\n');
						session.write_stderr(&json);
					}),
				};
				// C's conversion of the exit code to `int`
				box_once(Err(done.map_or_else(Exn::from, |()| Exn::halt(code as i32))))
			}),
			("input_filename", native::v(0), |cv| {
				box_once(Ok(cv.0.data().session.input.filename.borrow().clone()))
			}),
			("input_line_number", native::v(0), |cv| {
				box_once(Ok(Val::from(cv.0.data().session.input.lines.get())))
			}),
			("tonumber_", native::v(0), |cv| box_once(tonumber(cv.1).map_err(Exn::from))),
			("@csv", native::v(0), |cv| box_once(table_row(&cv.1, true))),
			("@tsv", native::v(0), |cv| box_once(table_row(&cv.1, false))),
		]
	}

	/// `v` as jq writes it in messages: compact JSON.
	fn message(v: &Val) -> Result<Vec<u8>, CoreError<Val>> {
		let mut buf = Vec::new();
		output::Printer::compact().write(&mut buf, v).map_err(|e| match e {
			output::WriteError::Key(key) => jaq_json::msg::object_key(&key),
			output::WriteError::Io(e) => CoreError::str(e),
		})?;
		Ok(buf)
	}

	/// jq's `f_tonumber`: numbers pass through; a string must be exactly one
	/// number literal as decNumber reads it (no whitespace, no NUL).
	fn tonumber(v: Val) -> Result<Val, CoreError<Val>> {
		let num = match &v {
			Val::Num(_) => return Ok(v),
			Val::TStr(s) | Val::BStr(s) if !s.contains(&0) => jaq_json::read::number(s),
			_ => None,
		};
		num.map(Val::Num)
			.ok_or_else(|| jaq_json::msg::type_error(&v, "cannot be parsed as a number"))
	}

	/// jq's `@csv` and `@tsv` (`f_format`): arrays of scalars; null and NaN
	/// are empty fields.
	fn table_row<'a>(v: &Val, csv: bool) -> jaq_core::ValX<'a, Val> {
		use jaq_json::msg::type_error;
		let Val::Arr(row) = v else {
			let msg = if csv { "cannot be csv-formatted, only array" } else { "cannot be tsv-formatted, only array" };
			return Err(type_error(v, msg).into());
		};
		let mut buf = Vec::new();
		for (i, field) in row.iter().enumerate() {
			if i != 0 {
				buf.push(if csv { b',' } else { b'\t' });
			}
			match field {
				Val::Null => {},
				Val::Num(_) if field.as_f64().is_some_and(f64::is_nan) => {},
				Val::TStr(s) | Val::BStr(s) => {
					// jq's `escape_string`, which also writes NUL as `\0`
					if csv {
						buf.push(b'"');
					}
					for byte in s.iter() {
						match byte {
							0 => buf.extend_from_slice(b"\\0"),
							b'"' if csv => buf.extend_from_slice(b"\"\""),
							b'\t' if !csv => buf.extend_from_slice(b"\\t"),
							b'\n' if !csv => buf.extend_from_slice(b"\\n"),
							b'\r' if !csv => buf.extend_from_slice(b"\\r"),
							b'\\' if !csv => buf.extend_from_slice(b"\\\\"),
							byte => buf.push(*byte),
						}
					}
					if csv {
						buf.push(b'"');
					}
				},
				Val::Bool(_) | Val::Num(_) => buf.extend(message(field)?),
				Val::Arr(_) | Val::Obj(_) => return Err(type_error(field, "is not valid in a csv row").into()),
			}
		}
		Ok(Val::utf8_str(buf))
	}

	/// A compiled filter, the values of the data files it imports, and where
	/// its modules were searched.
	pub struct Program {
		pub vals:   Vec<Val>,
		pub filter: Filter,
		linker:     Linker,
		/// What the values bound before and the data modules (`vals`) take
		/// ([`read::bound_size`]): held for the whole run.
		pub bound:  usize,
	}

	/// Where modules are searched, as jq's linker (`src/linker.c`) needs it,
	/// also at runtime for `modulemeta` and `get_search_list`.
	#[derive(Clone)]
	struct Linker {
		fs:       BlockingFs,
		/// `-L` paths, or jq's default search list, unexpanded
		lib_dirs: Vec<PathBuf>,
		/// directory of the program file, or the working directory (`PROGRAM_ORIGIN`)
		origin:   PathBuf,
		/// The input limit: a module or data file past it fails to load.
		limit:    usize,
	}

	fn defs() -> impl Iterator<Item = load::parse::Def<&'static str>> {
		let ours = load::parse(DEFS, |p| p.defs()).expect("builtin definitions parse");
		jaq_core::defs().chain(jaq_std::defs()).chain(jaq_json::defs()).chain(ours)
	}

	fn funs() -> impl Iterator<Item = native::Filter<jaq_core::Native<Kind>>> {
		let run = native::run::<Kind>;
		let inputs = input::funs::<Kind>().into_vec().into_iter().map(run);
		natives()
			.into_iter()
			.chain(linker_natives())
			.map(run)
			.chain(jaq_core::funs())
			.chain(jaq_std::funs())
			.chain(jaq_json::funs())
			.chain(inputs)
			.chain([run(("builtins", native::v(0), |_| box_once(Ok(BUILTINS.with(Val::clone)))))])
	}

	// This list describes the static registry, not the program's imports or
	// user definitions. Construct it only if requested; don't generate and
	// compile a comma expression with one string term per builtin on every run.
	thread_local! {
		static BUILTINS: Val = {
			let signatures = defs().map(|d| (d.name, d.args.len())).chain(funs().map(|(name, args, _)| (name, args.len())));
			let mut seen = std::collections::HashSet::new();
			signatures
				.filter(|(name, arity)| name.starts_with(char::is_alphabetic) && seen.insert((*name, *arity)))
				.map(|(name, arity)| Val::from(format!("{name}/{arity}")))
				// The prelude listed its own `builtins` definition before
				// appending the embedded registry's `builtins/0` entry.
				.chain([Val::from("builtins/0".to_owned())])
				.collect()
		};
	}

	/// Each data module loads within the room that the values bound before
	/// it (`bound` bytes, then the modules before it) leave, and counts with
	/// them ([`Program::bound`]).
	pub fn parse_compile(
		fs: &BlockingFs,
		path: &PathBuf,
		code: &str,
		vars: &[String],
		paths: &[PathBuf],
		limit: usize,
		bound: usize,
	) -> Result<Program, Vec<FileReports>> {
		use compile::Compiler;
		use load::{Arena, Const, File, Loader, import};

		let default = ["~/.jq", "$ORIGIN/../lib/jq", "$ORIGIN/../lib"].map(PathBuf::from);
		let lib_dirs = if paths.is_empty() { &default[..] } else { paths };
		let origin = omp_vfs::parent_path(path).filter(|p| !p.as_os_str().is_empty());
		let origin = origin.unwrap_or(Path::new("."));
		let origin = real_path(fs, origin).unwrap_or_else(|_| origin.to_path_buf());
		let linker = Linker { fs: fs.clone(), lib_dirs: lib_dirs.to_vec(), origin, limit };

		let vars: Vec<_> = vars.iter().map(|v| format!("${v}")).collect();
		let arena = Arena::default();
		let read = |import: load::Import<PathBuf>| -> Result<File<String, PathBuf>, String> {
			let path = find_import(&linker, &import, ".jq")?;
			let code = read::text_file(fs, &path, limit).map_err(|e| data_file_error(&path, &e))?;
			Ok(File { code, path })
		};
		// The embedded registry replaces jaq-std's hard-coded builtin list.
		let mut loader = Loader::new(defs().filter(|d| d.name != "builtins" || !d.args.is_empty())).with_read(read);
		// jq includes `~/.jq` if it is a file, ignoring it if it cannot be loaded
		if let Some(home) = home() {
			let home = Const::Str(home.to_string_lossy().into_owned());
			let meta = Const::Obj(Vec::from([("optional".into(), Const::Bool(true)), ("search".into(), home)]));
			loader = loader.with_implicit_include("", meta);
		}
		let main = File { path: path.clone(), code };
		let modules = loader.load(&arena, main).map_err(|e| load_errors(e, path))?;

		let mut vals = Vec::new();
		let mut held = bound;
		if let Err(errs) = import(&modules, |p| {
			let path = find_import(&linker, &p, ".json")?;
			let data = read::json_array(fs, &path, limit.saturating_sub(held)).and_then(|data| {
				held = read::bind(held, &data, limit)?;
				Ok(data)
			});
			vals.push(data.map_err(|e| data_file_error(&path, &read::at_limit(e, limit)))?);
			Ok(())
		}) {
			modules.discard();
			return Err(load_errors(errs, path));
		}

		let compiler = Compiler::default()
			.with_funs(funs())
			.with_global_vars(vars.iter().map(|v| &**v));
		let filter = compiler.compile(modules).map_err(|e| compile_errors(e, path))?;
		Ok(Program { vals, filter, linker, bound: held })
	}

	/// Natives that need the linker: jq's `modulemeta`, `get_search_list`,
	/// `get_prog_origin` and `get_jq_origin` (`src/builtin.c`).
	fn linker_natives() -> [native::Filter<RunPtr<Kind>>; 4] {
		[
			("get_search_list", native::v(0), |cv| {
				box_once(Ok(cv.0.data().linker.lib_dirs.iter().map(|p| path_val(p)).collect()))
			}),
			("get_prog_origin", native::v(0), |cv| box_once(Ok(path_val(&cv.0.data().linker.origin)))),
			("get_jq_origin", native::v(0), |_| {
				box_once(Ok(jq_origin().map_or(Val::Null, |p| path_val(&p))))
			}),
			("modulemeta", native::v(0), |cv| {
				box_once(module_meta(cv.0.data().linker, &cv.1).map_err(Exn::from))
			}),
		]
	}

	fn path_val(p: &Path) -> Val {
		Val::from(p.to_string_lossy().into_owned())
	}

	/// jq's report of a module or data file that did not load: its linker
	/// reads both through `jv_load_file`, so a code module reads "error
	/// loading data file" too.
	fn data_file_error(path: &Path, e: &std::io::Error) -> String {
		let name = path.display().to_string();
		format!("jq: error loading data file {name}: {}", super::load_error(&name, e))
	}

	/// jq's `load_module_meta`: the metadata, imports and definitions of the
	/// module that the input names, searched in the library directories.
	fn module_meta(linker: &Linker, name: &Val) -> Result<Val, CoreError<Val>> {
		use load::Const;
		let (Val::TStr(name) | Val::BStr(name)) = name else {
			return Err(CoreError::str("modulemeta input module name must be a string"));
		};
		let name = String::from_utf8_lossy(name);
		let rel = validate_relpath(&name).map_err(CoreError::str)?;
		let path = find_lib(linker, rel, linker.lib_dirs.iter().map(|p| Some(p.as_path())), None, ".jq")
			.map_err(CoreError::str)?;
		let Ok(code) = read::text_file(&linker.fs, &path, linker.limit) else { return Ok(Val::Null) };
		let fname = path.to_string_lossy();
		let Ok(meta) = load::module_meta(&code, &fname) else { return Ok(Val::Null) };

		let set = |kvs: &mut Vec<(String, Const)>, k: &str, v: Const| match kvs.iter_mut().find(|(k_, _)| k_ == k) {
			Some(kv) => std::mem::replace(&mut kv.1, v).discard(),
			None => kvs.push((k.into(), v)),
		};
		let mut obj = match meta.meta {
			Some(Const::Obj(kvs)) => kvs,
			_ => Vec::new(),
		};
		let deps = meta.deps.into_iter().map(|dep| {
			let mut kvs = match dep.meta {
				Some(Const::Obj(kvs)) => kvs,
				_ => Vec::new(),
			};
			let data = dep.name.is_some_and(|n| n.starts_with('$'));
			if let Some(name) = dep.name {
				set(&mut kvs, "as", Const::Str(name.trim_start_matches('$').into()));
			}
			set(&mut kvs, "is_data", Const::Bool(data));
			set(&mut kvs, "relpath", Const::Str(dep.path));
			Const::Obj(kvs)
		});
		set(&mut obj, "deps", Const::Arr(deps.collect()));
		set(&mut obj, "defs", Const::Arr(meta.defs.into_iter().map(Const::Str).collect()));
		let obj = Const::Obj(obj);
		let json = obj.dump();
		obj.discard();
		jaq_json::read::parse_single(json.as_bytes()).map_err(|e| CoreError::str(e.to_string()))
	}

	fn home() -> Option<PathBuf> {
		#[cfg(target_os = "windows")]
		let home = "USERPROFILE";
		#[cfg(not(target_os = "windows"))]
		let home = "HOME";
		std::env::var_os(home).map(PathBuf::from)
	}

	/// Directory of the jq executable (`JQ_ORIGIN`).
	fn jq_origin() -> Option<PathBuf> {
		std::env::current_exe().ok()?.parent().map(PathBuf::from)
	}

	/// Check a module name as jq's `validate_relpath`.
	fn validate_relpath(name: &str) -> Result<&str, String> {
		if name.contains('\\') {
			return Err(format!("Modules must be named by relative paths using '/', not '\\' ({name})"));
		}
		let components: Vec<_> = name.split('/').collect();
		if components.contains(&"..") {
			return Err(format!("Relative paths to modules may not traverse to parent directories ({name})"));
		}
		if components.windows(2).any(|w| w[0] == w[1]) {
			return Err(format!("module names must not have equal consecutive components: {name}"));
		}
		Ok(name)
	}

	/// Resolve an import or include, as jq's `process_dependencies`: modules are
	/// searched in the directories of the directive's `search` metadata, else in
	/// `.` and the library directories.
	fn find_import(linker: &Linker, import: &load::Import<PathBuf>, ext: &str) -> Result<PathBuf, String> {
		use load::Const;
		let rel = validate_relpath(import.path)?;
		let lib_origin = if import.main {
			linker.origin.clone()
		} else {
			omp_vfs::parent_path(import.parent).map_or_else(|| PathBuf::from("."), Path::to_path_buf)
		};
		let search = import.meta.as_ref().and_then(|m| m.get("search"));
		let dirs: Vec<Option<&Path>> = match search {
			None => core::iter::once(Path::new(".")).chain(linker.lib_dirs.iter().map(|p| p.as_path())).map(Some).collect(),
			Some(Const::Arr(items)) => items.iter().map(|i| expand_dir(i)).collect(),
			Some(item) => Vec::from([expand_dir(item)]),
		};
		find_lib(linker, rel, dirs.into_iter(), Some(&lib_origin), ext)
	}

	/// A search directory of `search` metadata; non-strings are skipped.
	fn expand_dir(c: &load::Const) -> Option<&Path> {
		match c {
			load::Const::Str(s) => Some(Path::new(s.as_str())),
			_ => None,
		}
	}

	/// Find a module file in search directories, as jq's `find_lib`: for each
	/// directory, `<dir>/<rel><ext>`, `<dir>/<rel>/jq/main<ext>`, and
	/// `<dir>/<rel>/<basename of rel><ext>`.
	fn find_lib<'p>(
		linker: &Linker,
		rel: &str,
		dirs: impl Iterator<Item = Option<&'p Path>>,
		lib_origin: Option<&Path>,
		ext: &str,
	) -> Result<PathBuf, String> {
		let base = rel.rfind('/').map_or(rel, |i| &rel[i..]);
		for dir in dirs.flatten() {
			let Some(dir) = expand_prefix(dir, lib_origin) else { continue };
			let candidates = [format!("{rel}{ext}"), format!("{rel}/jq/main{ext}"), format!("{rel}/{base}{ext}")];
			for candidate in candidates {
				let path = PathBuf::from(format!("{}/{candidate}", dir.display()));
				if let Ok(found) = real_path(&linker.fs, &path) {
					return Ok(found);
				}
			}
		}
		Err(format!("module not found: {rel}"))
	}

	/// The path jq names a module or program directory by (`jq_realpath`):
	/// `realpath` on Unix; `_fullpath` on Windows, which follows no link and
	/// adds no `\\?\` prefix, where `canonicalize` does both. It is the
	/// path messages print and the path the linker reads.
	fn real_path(fs: &BlockingFs, path: &Path) -> io::Result<PathBuf> {
		let found = fs.canonicalize(path)?;
		if cfg!(windows) && fs.is_native_local(path) {
			return Ok(std::path::absolute(path).unwrap_or(found));
		}
		Ok(found)
	}

	/// Expand a search directory as jq's `build_lib_search_chain`: `~/` is the
	/// home directory, `$ORIGIN/` the directory of jq, `.` stays the working
	/// directory, and other relative paths are relative to `lib_origin`.
	fn expand_prefix(dir: &Path, lib_origin: Option<&Path>) -> Option<PathBuf> {
		let s = dir.to_str()?;
		if s.is_empty() {
			return None;
		}
		if let Some(rest) = s.strip_prefix("~/") {
			return Some(home()?.join(rest));
		}
		if s == "." {
			return Some(dir.to_path_buf());
		}
		if let Some(rest) = s.strip_prefix("$ORIGIN/") {
			return Some(jq_origin()?.join(rest));
		}
		match lib_origin {
			Some(origin) if dir.is_relative() => Some(PathBuf::from(format!("{}/{s}", origin.display()))),
			_ => Some(dir.to_path_buf()),
		}
	}

	/// Runs a filter on every input (or once on `null`) as jq's `main` loop:
	/// `process` gets the outputs of each input and may stop the run, and
	/// `parse_error` each input that failed to parse. `stop` is checked before
	/// each input is read (jq's `jq_util_input_errors`). Returns a read
	/// failure other than a parse error, which ends the run, or the limit a
	/// holder passed ([`read::Position::over`]), which ends it too.
	///
	/// This function cannot return an `Iterator` because it creates an `RcIter`.
	pub(crate) fn run(
		null_input: bool,
		program: &Program,
		vars: &[Val],
		session: &Session,
		iter: impl Iterator<Item = io::Result<Val>>,
		stop: impl Fn() -> bool,
		mut process: impl FnMut(&mut dyn Iterator<Item = Result<Val, Error>>) -> core::ops::ControlFlow<()>,
		mut parse_error: impl FnMut(&str) -> core::ops::ControlFlow<()>,
	) -> Option<io::Error> {
		// jaq's input stream carries errors as text; keep a read failure aside
		// so it ends the run, also when it reached the filter through `input`
		let read_error = core::cell::Cell::new(None);
		let iter = RcIter::new(iter.map(|r| {
			r.map_err(|e| {
				let message = e.to_string();
				if e.kind() != io::ErrorKind::InvalidData {
					read_error.set(Some(e));
				}
				message
			})
		}));
		// A holder past the limit stopped the run: its error is the run's
		// failure, reported once, not as an error of the filter.
		let failed = || {
			read_error
				.take()
				.or_else(|| session.input.over.get().map(io::Error::from))
		};
		let filter = &program.filter;
		let data = Data { lut: &filter.lut, inputs: &iter, session, linker: &program.linker };
		let ctx = Ctx::<Kind>::new(&data, Vars::new(vars.iter().cloned()));
		let mut run = |input| {
			let outputs = filter.id.run((ctx.clone(), input)).map(|r| r.map_err(Error::from));
			process(&mut outputs.take_while(|_| !session.stopped()))
		};

		if null_input {
			let _ = run(Val::Null);
			return failed();
		}
		let mut inputs = data.inputs;
		while !stop() && !session.stopped() {
			let Some(item) = inputs.next() else { break };
			let flow = match item {
				Ok(input) => run(input),
				Err(message) => match read_error.take() {
					Some(e) => return Some(e),
					None => parse_error(&message),
				},
			};
			if flow.is_break() {
				break;
			}
		}
		failed()
	}

	/// The compile errors of one file, displayed as jq reports them, one
	/// `jq: error: ...` message each, without the closing error count.
	#[derive(Debug)]
	pub struct FileReports {
		/// `<top-level>` for the main program, else the module's path
		name:    String,
		code:    String,
		reports: Vec<Report>,
	}

	impl Display for FileReports {
		fn fmt(&self, f: &mut Formatter) -> fmt::Result {
			for report in &self.reports {
				let Some(range) = &report.span else {
					// linker messages such as `jq: error loading data file ...` come complete
					if report.blank && report.message.starts_with("jq: ") {
						writeln!(f, "{}", report.message)?;
					} else {
						writeln!(f, "jq: error: {}", report.message)?;
					}
					if report.blank {
						writeln!(f)?;
					}
					continue;
				};
				// as jq's `locfile_locate`
				let code = self.code.as_bytes();
				let start = range.start.min(code.len());
				let offset = memchr::memrchr(b'\n', &code[..start]).map_or(0, |i| i + 1);
				let line_end = memchr::memchr(b'\n', &code[start..]).map_or(code.len(), |i| start + i);
				let line = memchr::memchr_iter(b'\n', &code[..start]).count() + 1;
				let end = range.end.min(line_end.max(start + 1)).max(start);
				let text = String::from_utf8_lossy(&code[offset..line_end]);
				writeln!(
					f,
					"jq: error: {} at {}, line {line}, column {}:\n    {text}\n    {}{}",
					report.message,
					self.name,
					start - offset + 1,
					" ".repeat(start - offset),
					"^".repeat(end - start),
				)?;
			}
			Ok(())
		}
	}

	#[derive(Debug)]
	struct Report {
		message: String,
		/// location in the file, `None` for errors that jq reports without one
		span:    Option<core::ops::Range<usize>>,
		/// followed by an empty line, as jq's linker errors are
		blank:   bool,
	}

	fn file_reports(file: load::File<&str, PathBuf>, main: &Path, reports: Vec<Report>) -> FileReports {
		let name = if file.path == main { "<top-level>".into() } else { file.path.display().to_string() };
		FileReports { name, code: file.code.into(), reports }
	}

	fn load_errors(errs: load::Errors<&str, PathBuf>, main: &Path) -> Vec<FileReports> {
		use load::Error;

		let errs = errs.into_iter().map(|(file, err)| {
			let reports = match err {
				Error::Io(errs) => {
					let io = |(_, message)| Report { message, span: None, blank: true };
					errs.into_iter().map(io).collect()
				},
				Error::Parse(errs) => {
					let parse = |(message, span): load::parse::Error| Report {
						message,
						span: span.map(|(start, end)| start..end),
						blank: false,
					};
					errs.into_iter().map(parse).collect()
				},
			};
			file_reports(file, main, reports)
		});
		errs.collect()
	}

	fn compile_errors(errs: compile::Errors<&str, PathBuf>, main: &Path) -> Vec<FileReports> {
		let errs = errs.into_iter().map(|(file, errs)| {
			let code = file.code;
			let report = |(at, message)| Report { message, span: Some(load::span(code, at)), blank: false };
			let reports = errs.into_iter().map(report).collect();
			file_reports(file, main, reports)
		});
		errs.collect()
	}
}

mod read {
	use std::{
		cell::{Cell, RefCell},
		collections::HashSet,
		io::{self, BufRead},
		path::Path,
		rc::{Rc, Weak},
	};

	use jaq_core::ops::Math;
	use jaq_json::{
		Bytes, Map, Num,
		read::{Flags, Parser, utf8},
	};
	use omp_vfs::BlockingFs;

	use super::{Cli, Val};
	use crate::held;

	/// Read a whole file through the injected filesystem into owned bytes:
	/// input held, so past `limit` bytes the read fails ([`held::TooLong`]).
	///
	/// Never memory-mapped: jq runs inside the host process, where a concurrent
	/// truncation of a mapped file would SIGBUS the whole host. On Windows the
	/// open of a directory fails; [`directory_open_error`] gives it the error
	/// Unix gives.
	pub fn load_file(fs: &BlockingFs, path: &Path, limit: usize) -> io::Result<Vec<u8>> {
		load_file_beside(fs, path, 0, limit)
	}

	/// [`load_file`] while `beside` bytes of input are held (the slurp so
	/// far, a value that goes on into the file): the file and those bytes
	/// count together against `limit`. Past it already, the file is not
	/// opened, since an open can wait (a FIFO with no writer, a provider that
	/// has not answered).
	pub fn load_file_beside(
		fs: &BlockingFs,
		path: &Path,
		beside: usize,
		limit: usize,
	) -> io::Result<Vec<u8>> {
		held::check_limit(beside, limit)?;
		let mut file = fs
			.open(path)
			.map_err(|e| directory_open_error(fs, path, e))?;
		read_beside(&mut file, beside, limit)
	}

	/// All of `read`, while `beside` bytes of input are held: past `limit`
	/// for both together the read fails ([`held::TooLong`]) at once, without
	/// reading on to the end of `read` (a pipe that stays open). The bytes
	/// come in a buffer of their own length: the room the last read reserved
	/// is given back.
	pub fn read_beside(
		read: &mut (impl io::Read + ?Sized),
		beside: usize,
		limit: usize,
	) -> io::Result<Vec<u8>> {
		let mut held = held::Held::with_limit(limit);
		held.charge(beside)?;
		held.read_to_end(read)?;
		let mut bytes = held.into_vec();
		bytes.shrink_to_fit();
		Ok(bytes)
	}

	/// Return `error`, from a failed read open of `path` through `fs`, as the
	/// `EISDIR` that Unix gives when Windows refused the open because `path`
	/// is a directory: `CreateFileW` opens no directory without
	/// `FILE_FLAG_BACKUP_SEMANTICS` and fails with `ERROR_ACCESS_DENIED`. On
	/// Unix jq opens a directory to read only when the caller may list it, and
	/// then its read fails with `EISDIR`, so the error becomes `EISDIR` only
	/// when `path` opens as a directory. With it the caller takes the branch
	/// jq takes for a directory on Unix. A provider's refusal keeps its
	/// meaning, as do other errors and every error on another platform.
	pub fn directory_open_error(fs: &BlockingFs, path: &Path, error: io::Error) -> io::Error {
		if cfg!(windows)
			&& error.kind() == io::ErrorKind::PermissionDenied
			&& fs.is_native_local(path)
			&& fs.open_dir(path, true).is_ok()
		{
			return io::Error::new(io::ErrorKind::IsADirectory, "Is a directory");
		}
		error
	}

	pub fn invalid_data(e: impl std::error::Error + Send + Sync + 'static) -> std::io::Error {
		io::Error::new(io::ErrorKind::InvalidData, e)
	}

	/// The size of jq's next chunk of the whole input `rest` in
	/// `jv_load_file`: 4096 bytes, completed to a whole UTF-8 sequence
	/// (`jvp_utf8_backtrack`), or all of `rest` when it is shorter.
	fn load_chunk(rest: &[u8]) -> usize {
		const CHUNK: usize = 4096;
		let n = rest.len().min(CHUNK);
		let missing = utf8::missing_bytes(&rest[..n]).unwrap_or(0);
		if n < rest.len() {
			n + missing.min(rest.len() - n)
		} else {
			n
		}
	}

	/// The values of a JSON file as one array (`--slurpfile`, data modules),
	/// read like jq's `jv_load_file` (jaq-json's `parse_file`): in chunks
	/// ([`load_chunk`]), failing on the first error, whose text is jq's
	/// message. The chunk that ends the file is the parser's last, known
	/// from the end of the bytes read, also when it is a whole 4096 bytes:
	/// so a number that ends the file is read, where a parser told that more
	/// input follows keeps it as unfinished and drops it. The file's text
	/// and the values parsed from it ([`Scan::cost`]) are held together:
	/// past `limit` the load fails ([`held::TooLong`]) before the parser
	/// takes the chunk that passes it.
	pub fn json_array(fs: &BlockingFs, path: &Path, limit: usize) -> io::Result<Val> {
		let bytes = load_file(fs, path, limit)?;
		let (mut rest, mut scan, mut taken) = (&bytes[..], Scan::default(), 0_usize);
		let mut parser = Parser::new(Flags::default());
		let mut vals = Vec::new();
		while !rest.is_empty() {
			let (chunk, next) = rest.split_at(load_chunk(rest));
			rest = next;
			taken = taken.saturating_add(scan.cost(chunk));
			held::check_limit(taken.saturating_add(bytes.len()), limit)?;
			parser.set_buf(chunk, !rest.is_empty());
			while let Some(v) = parser.next(chunk) {
				vals.push(v.map_err(invalid_data)?);
			}
		}
		Ok(Val::Arr(vals.into()))
	}

	/// What `value`, bound for the whole run, takes ([`value_size`]),
	/// counted no further than past `limit`.
	pub fn bound_size(value: &Val, limit: usize) -> usize {
		value_size(value, limit)
	}

	/// What the values parsed from `text`, one JSON text, take
	/// ([`Scan::cost`]).
	pub fn json_cost(text: &[u8]) -> usize {
		Scan::default().cost(text)
	}

	/// `held` bytes of values bound before and `value` bound next
	/// ([`bound_size`]): past `limit` together, the load fails
	/// ([`held::TooLong`]).
	pub fn bind(held: usize, value: &Val, limit: usize) -> io::Result<usize> {
		let total = held.saturating_add(bound_size(value, limit));
		held::check_limit(total, limit)?;
		Ok(total)
	}

	/// `e`, the error of a load within the room the bound values left: past
	/// that room it is named after the whole limit, the most the run holds.
	pub fn at_limit(e: io::Error, limit: usize) -> io::Error {
		if held::is_too_long(&e) { held::TooLong { limit }.into() } else { e }
	}

	/// A file's text (`--rawfile`), invalid UTF-8 replaced like jq's
	/// `jv_load_file` ([`decoded_within`]); past `limit` bytes the load
	/// fails.
	pub fn raw_file(fs: &BlockingFs, path: &Path, limit: usize) -> io::Result<Val> {
		let bytes = load_file(fs, path, limit)?;
		Ok(Val::utf8_str(decoded_within(bytes, limit)?))
	}

	/// `bytes` with invalid UTF-8 replaced as jq's `jv_load_file` replaces
	/// it: chunk by chunk ([`load_chunk`], `jv_string_append_buf`). Valid
	/// text is kept as it is. Else each invalid byte can become the three
	/// bytes of U+FFFD, so the text decoded and `bytes` are held together:
	/// what a chunk decodes to counts before it is written (`utf8::lossy_len`),
	/// and it is written into the text itself, whose room stays within what
	/// `bytes` leave of `limit`; past it the load fails ([`held::TooLong`]).
	pub fn decoded_within(bytes: Vec<u8>, limit: usize) -> Result<Vec<u8>, held::TooLong> {
		if core::str::from_utf8(&bytes).is_ok() {
			return Ok(bytes);
		}
		let room = limit.saturating_sub(bytes.len());
		let mut text = Vec::new();
		let mut rest = &bytes[..];
		while !rest.is_empty() {
			let (next, after) = rest.split_at(load_chunk(rest));
			rest = after;
			let decoded = utf8::lossy_len(next);
			held::check_limit(text.len().saturating_add(decoded), room)
				.map_err(|_| held::TooLong { limit })?;
			held::reserve(&mut text, decoded, room.saturating_sub(1));
			utf8::push_lossy(&mut text, next);
		}
		Ok(text)
	}

	/// A code module's text, read as jq's linker reads it (`jv_load_file`):
	/// invalid UTF-8 replaced, where reading it as a string failed. It is held
	/// as [`load_file`] holds it, with the text it decodes to beside it as
	/// [`raw_file`] holds it ([`decoded_within`]): past `limit` for both the
	/// read fails ([`held::TooLong`]).
	pub fn text_file(fs: &BlockingFs, path: &Path, limit: usize) -> io::Result<String> {
		let text = decoded_within(load_file(fs, path, limit)?, limit)?;
		Ok(String::from_utf8(text).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
	}

	pub type Vals<'a> = Box<dyn Iterator<Item = io::Result<Val>> + 'a>;

	/// The contents of a file operand, as [`load_file_beside`] returns them,
	/// or the limit its load passed: the read then fails with it, named
	/// after the operand, as for the input in it, and the run stops.
	pub type Loaded = Result<Vec<u8>, held::TooLong>;

	/// Where the current input came from, for `input_filename` and
	/// `input_line_number`, and what the run holds that the input limit
	/// bounds. Updated by the input stream as it reads.
	///
	/// The limit bounds what jq holds from outside the run: the input value
	/// being read and the operand's text ([`Position::held`],
	/// [`Position::beside`]), the parts of the inputs a value still holds and
	/// the slots of the arrays `[f]` and `+` make ([`Kept`],
	/// [`Position::collecting`]), and the bound values ([`Position::bound`]),
	/// each by estimate, not by measured memory. It does not bound the values
	/// the filter builds: strings, objects and the results of builtins are not
	/// counted. Measured, one step can build 8 times what it reads at its peak
	/// (`tojson` of control characters), about 850 bytes for each match of a
	/// regex builtin, and with `gsub` the square of what it reads; along a
	/// pipeline such steps compound.
	pub struct Position {
		/// The file operand as given, `"<stdin>"`, or `null` before any input.
		pub filename:   RefCell<Val>,
		/// Newline-terminated lines of that input read so far.
		pub lines:      Rc<Cell<usize>>,
		/// The memory the input value being read takes ([`Scan::cost`]), or
		/// all values, slurped (`-s`), until the reader gives it to the
		/// filter ([`give`]). Read one by one, a value counts from where the
		/// one before it ended to its own end, as the parser reads it.
		pub held:       Cell<usize>,
		/// The text of the file operand being read, held whole beside its
		/// values until it is read to its end; none for standard input.
		pub beside:     Cell<usize>,
		/// The parts of the inputs the reader gave the filter and of the
		/// arrays `[f]` and `+` made, while a value holds them.
		pub kept:       Kept,
		/// The arrays `[f]` is collecting ([`Collected`]).
		pub collecting: Rc<Cell<usize>>,
		/// What the values bound for the whole run take ([`bound_size`]): the
		/// named and positional arguments, the files `--rawfile` and
		/// `--slurpfile` load and the data modules.
		pub bound:      Cell<usize>,
		/// The limit a check passed ([`Position::fits`]): the run stops and
		/// fails with it.
		pub over:       Cell<Option<held::TooLong>>,
		/// The most jq holds: the invocation's input limit
		/// (`Host::input_limit`).
		pub limit:      usize,
	}

	impl Position {
		pub fn new(limit: usize) -> Self {
			Self {
				filename: RefCell::default(),
				lines: Rc::default(),
				held: Cell::new(0),
				beside: Cell::new(0),
				kept: Kept::default(),
				collecting: Rc::default(),
				bound: Cell::new(0),
				over: Cell::new(None),
				limit,
			}
		}

		/// All the run holds that the limit bounds: the input value being
		/// read, the operand's text, the parts recorded while a value holds
		/// them, the arrays being collected and the bound values.
		pub fn total(&self) -> usize {
			[self.beside.get(), self.kept.total(), self.collecting.get(), self.bound.get()]
				.into_iter()
				.fold(self.held.get(), usize::saturating_add)
		}

		/// Whether `more` bytes fit within the limit beside all the run holds
		/// ([`Position::total`]). Before it refuses, it drops the record of
		/// the parts no value holds any more ([`Kept::prune`]) and checks
		/// again.
		pub fn fits(&self, more: usize) -> Result<(), held::TooLong> {
			let check = || held::check_limit(self.total().saturating_add(more), self.limit);
			check().or_else(|_| {
				self.kept.prune();
				check()
			})
		}

		fn enter(&self, name: Val) {
			self.filename.replace(name);
			self.lines.set(0);
		}

		/// `too_long`, named after the current input as jq names it (the
		/// operand as given, or `<stdin>`).
		fn too_long(&self, too_long: held::TooLong) -> io::Error {
			let message = match &*self.filename.borrow() {
				Val::TStr(name) | Val::BStr(name) => {
					format!("{}: {too_long}", String::from_utf8_lossy(name))
				},
				_ => too_long.to_string(),
			};
			io::Error::new(io::ErrorKind::OutOfMemory, message)
		}
	}

	/// Input values read from stdin, which is only read as values are asked
	/// for.
	pub fn stdin<'a>(cli: &Cli, read: impl BufRead + 'a, pos: &'a Position) -> Vals<'a> {
		let read: Source<'a> = Box::new(read);
		let name = Val::from(String::from("<stdin>"));
		let operand: Operand<'a> = (name, Ok((read, 0)));
		Box::new(Inputs::new(cli, Box::new(core::iter::once(operand)), pos))
	}

	/// Input values read from the file operands, which jq treats as one stream:
	/// `input` reads across files, a value may even continue from one file into
	/// the next, and `-s` slurps all of them into one value. `files` yields each
	/// operand when the stream reaches it, and its contents are dropped once read.
	pub fn files<'a>(
		cli: &Cli,
		files: impl Iterator<Item = (Val, Loaded)> + 'a,
		pos: &'a Position,
	) -> Vals<'a> {
		// Each operand's text is held whole beside the values read from it,
		// and counts by the buffer that holds it.
		let files = files.map(|(name, loaded)| {
			let opened = loaded.map(|bytes| {
				let text = bytes.capacity();
				(Box::new(io::Cursor::new(bytes)) as Source<'a>, text)
			});
			(name, opened)
		});
		Box::new(Inputs::new(cli, Box::new(files), pos))
	}

	type Source<'a> = Box<dyn BufRead + 'a>;

	/// An operand as the reader takes it: its name, and its contents and the
	/// bytes held beside the values read from it (a file operand's text,
	/// loaded whole; none for standard input), or the limit its load passed.
	type Operand<'a> = (Val, Result<(Source<'a>, usize), held::TooLong>);

	/// What each value takes in the array, object or slurp that holds it:
	/// its `Val`, twice over for the room a growing `Vec` keeps beside its
	/// values (it doubles its capacity as it grows).
	const SLOT_BYTES: usize = 2 * size_of::<Val>();

	/// What an array or object owns beside its values: its shared
	/// allocation's counts and the `Vec` or map in it, estimated.
	const CONTAINER_BYTES: usize = 64;

	/// What an object member holds beside its key and its value: its entry's
	/// hash and its slot in the map's index, twice over for growth.
	const MEMBER_BYTES: usize = 4 * size_of::<usize>();

	/// What a string owns beside its bytes: its boxed `Bytes` handle (four
	/// words) and the allocations' headers, estimated.
	const STRING_BYTES: usize = 64;

	/// What a string takes for each byte: as it is parsed, each byte of its
	/// text, the backslash of an escape too, goes into the parser's token,
	/// whose buffer grows by doubling, up to twice its length; the string is
	/// decoded in that buffer, not in a copy, and keeps no more than twice
	/// its length (jaq-json's `found_string`). Invalid UTF-8 is then
	/// replaced in a copy beside the token, made at the length it decodes
	/// to (jaq-json's `utf8::lossy`): the 2 bytes counted for each byte it
	/// decodes to hold the token and the copy together.
	const STRING_BYTE: usize = 2;

	/// What a number owns beside its `Val` when it is kept as its text (one
	/// with a fraction or an exponent) or as a big integer (one longer than
	/// [`SHORT_INTEGER`]): a shared allocation, its header and the digits'
	/// own, estimated, beside one byte for each digit.
	const NUMBER_BYTES: usize = 64;

	/// The longest number, sign included, that is always a machine integer:
	/// the largest `isize` has 19 digits.
	const SHORT_INTEGER: usize = 18;

	/// A number or literal being scanned.
	#[derive(Clone, Copy)]
	struct Token {
		/// Its bytes so far.
		len:    usize,
		/// It starts as a number does (a digit or a sign).
		number: bool,
		/// It was charged [`NUMBER_BYTES`].
		owns:   bool,
	}

	/// Where a scan of JSON text is: inside a string, after a backslash,
	/// inside a UTF-8 sequence in a string, inside a number or literal.
	#[derive(Clone, Copy, Default)]
	struct Scan {
		in_string: bool,
		escaped:   bool,
		/// The length of the UTF-8 sequence a string byte started, and its
		/// bytes seen so far.
		sequence:  (u8, u8),
		token:     Option<Token>,
	}

	impl Scan {
		/// The memory the values parsed from `text`, the next bytes of the
		/// input, take: at least each value's own size, the size of its slot
		/// and what it owns. Each value (each string, number, literal, array
		/// and object) takes [`SLOT_BYTES`]; an array or object
		/// [`CONTAINER_BYTES`] more and each object member (each `:`)
		/// [`MEMBER_BYTES`]; a string [`STRING_BYTES`] and [`STRING_BYTE`]
		/// for each byte of its text, escapes included, and for each byte
		/// more that it decodes to ([`Scan::string_byte`]); a number or
		/// literal one byte for each of its bytes, and [`NUMBER_BYTES`] more
		/// for a number kept as text or as a big integer. White space and the
		/// other separators take none.
		fn cost(&mut self, text: &[u8]) -> usize {
			text
				.iter()
				.fold(0_usize, |cost, &byte| cost.saturating_add(self.step(byte)))
		}

		/// [`Scan::cost`] of the next byte.
		#[inline(always)]
		fn step(&mut self, byte: u8) -> usize {
			if self.in_string {
				if self.escaped {
					self.escaped = false;
					STRING_BYTE
				} else if byte == b'\\' {
					self.escaped = true;
					(self.cut_sequence() + 1) * STRING_BYTE
				} else if byte == b'"' {
					self.in_string = false;
					self.cut_sequence() * STRING_BYTE
				} else {
					self.string_byte(byte) * STRING_BYTE
				}
			} else {
				if !ends_token(byte) {
					return self.token_byte(byte);
				}
				self.token = None;
				match byte {
					b'"' => {
						self.in_string = true;
						SLOT_BYTES + STRING_BYTES
					},
					b'[' | b'{' => SLOT_BYTES + CONTAINER_BYTES,
					b':' => MEMBER_BYTES,
					_ => 0,
				}
			}
		}

		/// The bytes a string byte outside an escape decodes to, as jaq-json's
		/// `utf8::lossy` replaces invalid UTF-8 (jq's `jvp_utf8_next`, by
		/// jq's `utf8_coding_length`): a byte of a whole sequence stays
		/// itself; a byte that starts no sequence, or a continuation byte
		/// outside one, becomes U+FFFD, three bytes; the bytes of a sequence
		/// cut short become one U+FFFD together ([`Scan::cut_sequence`]). So
		/// a string of invalid bytes counts the three times its length it
		/// decodes to, not its length.
		#[inline(always)]
		fn string_byte(&mut self, byte: u8) -> usize {
			let (length, seen) = self.sequence;
			if seen < length && byte & 0xc0 == 0x80 {
				self.sequence.1 += 1;
				return 1;
			}
			let cut = self.cut_sequence();
			cut + match byte {
				0x00..=0x7f => 1,
				0xc2..=0xdf => {
					self.sequence = (2, 1);
					1
				},
				0xe0..=0xef => {
					self.sequence = (3, 1);
					1
				},
				0xf0..=0xf4 => {
					self.sequence = (4, 1);
					1
				},
				_ => 3,
			}
		}

		/// What the UTF-8 sequence in progress adds once a byte that does not
		/// continue it comes (or the string ends): its bytes, counted one
		/// each, become one U+FFFD of three bytes.
		#[inline(always)]
		fn cut_sequence(&mut self) -> usize {
			let (length, seen) = core::mem::take(&mut self.sequence);
			if seen < length {
				3_usize.saturating_sub(usize::from(seen))
			} else {
				0
			}
		}

		/// [`Scan::cost`] of a byte of a number or literal: the first one
		/// starts a value.
		#[inline(always)]
		fn token_byte(&mut self, byte: u8) -> usize {
			let mut cost = 1;
			let token = self.token.get_or_insert_with(|| {
				cost += SLOT_BYTES;
				Token { len: 0, number: matches!(byte, b'0'..=b'9' | b'+' | b'-'), owns: false }
			});
			token.len += 1;
			if token.number
				&& !token.owns
				&& (matches!(byte, b'.' | b'e' | b'E') || token.len > SHORT_INTEGER)
			{
				token.owns = true;
				cost += NUMBER_BYTES;
			}
			cost
		}
	}

	/// Whether `byte`, outside a string, ends a number or literal: white
	/// space, a bracket, a separator or a quote.
	#[inline(always)]
	const fn ends_token(byte: u8) -> bool {
		matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | b'[' | b']' | b'{' | b'}' | b',' | b':' | b'"')
	}

	/// What one part of a value owns beside its slot: a string its handle
	/// and its bytes, an array the slots of its values, an object its
	/// members' entries and the slots of their keys and values, and a number
	/// kept as text or as a big integer its allocation and its digits.
	/// Other values own nothing beside their slot.
	fn part_cost(value: &Val) -> usize {
		match value {
			Val::BStr(b) | Val::TStr(b) => {
				STRING_BYTES.saturating_add(b.len().saturating_mul(STRING_BYTE))
			},
			Val::Arr(a) => CONTAINER_BYTES.saturating_add(a.len().saturating_mul(SLOT_BYTES)),
			Val::Obj(o) => {
				let member = MEMBER_BYTES + 2 * SLOT_BYTES;
				CONTAINER_BYTES.saturating_add(o.len().saturating_mul(member))
			},
			Val::Num(Num::BigInt(n)) => {
				let digits = usize::try_from(n.bits().div_ceil(8)).unwrap_or(usize::MAX);
				NUMBER_BYTES.saturating_add(digits)
			},
			Val::Num(Num::Dec(n)) => NUMBER_BYTES.saturating_add(n.len()),
			Val::Null | Val::Bool(_) | Val::Num(Num::Int(_) | Num::Float(_)) => 0,
		}
	}

	/// What `value` takes: its slot and each part it reaches
	/// ([`part_cost`]), as [`Scan::cost`] counts the same value read; a part
	/// that several of its values reach counts for each. Stops counting past
	/// `stop`.
	fn value_size(value: &Val, stop: usize) -> usize {
		let mut size = SLOT_BYTES;
		// The values left to count at each depth.
		let mut todo: Vec<Box<dyn Iterator<Item = &Val> + '_>> = Vec::new();
		let mut next = Some(value);
		while size <= stop {
			let Some(value) = next.take().or_else(|| todo.last_mut()?.next()) else {
				if todo.pop().is_none() {
					break;
				}
				continue;
			};
			size = size.saturating_add(part_cost(value));
			match value {
				Val::Arr(a) => todo.push(Box::new(a.iter())),
				Val::Obj(o) => todo.push(Box::new(o.iter().flat_map(|(k, v)| [k, v]))),
				_ => {},
			}
		}
		size
	}

	/// What a value takes in an array that `[f]` collects or `+` makes: its
	/// slot, and for a string the handle each string value has of its own.
	/// What the value reaches counts where it is recorded ([`Kept`]) or
	/// bound ([`Position::bound`]), or not at all: a value the filter built
	/// from nothing the reader gave.
	fn slot_size(value: &Val) -> usize {
		match value {
			Val::BStr(_) | Val::TStr(_) => SLOT_BYTES + STRING_BYTES,
			_ => SLOT_BYTES,
		}
	}

	/// What a string of `len` bytes takes ([`value_size`]).
	pub const fn string_size(len: usize) -> usize {
		(SLOT_BYTES + STRING_BYTES).saturating_add(len.saturating_mul(STRING_BYTE))
	}

	/// What `[f]` holds while it collects (`DataT::collect`): its allocation
	/// and the slots of its values so far ([`slot_size`]), counted in
	/// [`Position::collecting`] too until the array is made
	/// ([`Kept::collected`]) or dropped.
	#[derive(Default)]
	pub struct Collected {
		size: usize,
		/// [`Position::collecting`], from the array's first value on.
		into: Option<Rc<Cell<usize>>>,
	}

	impl Collected {
		/// Count `value`, which the array keeps next.
		pub fn add(&mut self, value: &Val, pos: &Position) {
			let own = if self.into.is_none() { CONTAINER_BYTES } else { 0 };
			let more = slot_size(value).saturating_add(own);
			let into = self.into.get_or_insert_with(|| Rc::clone(&pos.collecting));
			into.set(into.get().saturating_add(more));
			self.size = self.size.saturating_add(more);
		}
	}

	impl Drop for Collected {
		fn drop(&mut self) {
			if let Some(into) = &self.into {
				into.set(into.get().saturating_sub(self.size));
			}
		}
	}

	/// The parts of the inputs the reader gave the filter ([`give`]) and
	/// the arrays `[f]` and `+` made ([`Kept::collected`], [`Kept::summed`]),
	/// each with what it takes, counted while a value still holds it. A
	/// string is recorded by a clone of its buffer, which the buffer's other
	/// clones share (`Bytes::is_unique` tells when none is left); an array,
	/// an object and a number kept as text or as a big integer by a weak
	/// reference, which does not keep it. So a part that outlives the value
	/// it came in (`input | .a`) counts as long as a value holds it, and a
	/// part that several values hold counts once.
	///
	/// A part no value holds any more counts until the record drops it
	/// ([`Kept::prune`]): before a check refuses ([`Position::fits`]), and
	/// when the record has doubled since it was last pruned. Until then a
	/// string's clone keeps the string's buffer, and a weak reference the
	/// header of its allocation. A string given in several values (the key
	/// in the path of each `--stream` event) is recorded for each, and from
	/// the next prune on counts once. The record's own room counts too.
	#[derive(Default)]
	pub struct Kept {
		parts: RefCell<Vec<Part>>,
		/// What the parts take, summed.
		cost:  Cell<usize>,
		/// How many parts the last prune left.
		left:  Cell<usize>,
	}

	/// A part [`Kept`] records, and what it takes.
	struct Part {
		of:   Of,
		cost: usize,
	}

	/// How [`Kept`] tells that a part is still held.
	enum Of {
		/// A clone of a string's buffer: held while another clone is.
		Bytes(Bytes),
		Arr(Weak<Vec<Val>>),
		Obj(Weak<Map>),
		BigInt(Weak<num_bigint::BigInt>),
		Dec(Weak<String>),
	}

	impl Of {
		/// A record of `value`'s own allocation, if it has one.
		fn of(value: &Val) -> Option<Self> {
			Some(match value {
				Val::BStr(b) | Val::TStr(b) if !b.is_empty() => Self::Bytes(Bytes::clone(b)),
				Val::Arr(a) => Self::Arr(Rc::downgrade(&**a)),
				Val::Obj(o) => Self::Obj(Rc::downgrade(&**o)),
				Val::Num(Num::BigInt(n)) => Self::BigInt(Rc::downgrade(n)),
				Val::Num(Num::Dec(n)) => Self::Dec(Rc::downgrade(n)),
				_ => return None,
			})
		}

		fn held(&self) -> bool {
			match self {
				Self::Bytes(b) => !b.is_unique(),
				Self::Arr(w) => w.strong_count() > 0,
				Self::Obj(w) => w.strong_count() > 0,
				Self::BigInt(w) => w.strong_count() > 0,
				Self::Dec(w) => w.strong_count() > 0,
			}
		}

		/// Whether this records the array whose allocation is at `at`.
		fn is_array(&self, at: usize) -> bool {
			matches!(self, Self::Arr(w) if w.as_ptr() as usize == at)
		}
	}

	impl Kept {
		/// What the parts take, and the record's own room.
		pub fn total(&self) -> usize {
			let room = self.parts.borrow().capacity().saturating_mul(size_of::<Part>());
			self.cost.get().saturating_add(room)
		}

		/// Record the parts of `value`, an input the reader gives the filter,
		/// each with what it owns ([`part_cost`]). An empty string owns no
		/// buffer to record: its handle counts with the array or object that
		/// holds it.
		pub fn give(&self, value: &Val) {
			if !matches!(value, Val::Arr(_) | Val::Obj(_)) {
				self.add(value, part_cost(value));
				return;
			}
			let mut todo = vec![value];
			while let Some(container) = todo.pop() {
				let mut cost = part_cost(container);
				let members: Box<dyn Iterator<Item = &Val> + '_> = match container {
					Val::Arr(a) => Box::new(a.iter()),
					Val::Obj(o) => Box::new(o.iter().flat_map(|(k, v)| [k, v])),
					_ => Box::new(core::iter::empty()),
				};
				for member in members {
					match member {
						Val::Arr(_) | Val::Obj(_) => todo.push(member),
						Val::BStr(b) | Val::TStr(b) if b.is_empty() => {
							cost = cost.saturating_add(part_cost(member));
						},
						_ => self.add(member, part_cost(member)),
					}
				}
				self.add(container, cost);
			}
		}

		/// Record the array `[f]` made, with what its collector counted
		/// ([`Collected`]), which counts here from now on.
		pub fn collected(&self, array: &Val, held: Collected) {
			if held.size > 0 {
				self.add(array, held.size);
			}
		}

		/// `l op r`, counted before it is made, when it is `+` of two arrays:
		/// the one operation that keeps values in new slots, inline numbers
		/// among them, which no other count holds (`reduce inputs as $x ([];
		/// . + [$x])`). `l` grows into the sum when no other value holds it,
		/// and then counts what its record holds, if it has one; else it
		/// counts the slots of its values ([`slot_size`]), and so do `r`'s,
		/// which are copied. `None` for any other operation, which keeps no
		/// value in new slots.
		pub fn sum(&self, op: Math, l: &Val, r: &Val) -> Option<Sum> {
			let (Math::Add, Val::Arr(l), Val::Arr(r)) = (op, l, r) else { return None };
			let at = Rc::as_ptr(&**l) as usize;
			let moved = (Rc::strong_count(&**l) == 1).then(|| self.cost_of(at)).flatten();
			let slots = |a: &[Val]| a.iter().fold(0_usize, |n, v| n.saturating_add(slot_size(v)));
			let base = moved.unwrap_or_else(|| CONTAINER_BYTES.saturating_add(slots(l.as_slice())));
			Some(Sum { size: base.saturating_add(slots(r.as_slice())), moved, at })
		}

		/// Record the array `+` made, as [`Kept::sum`] counted it, in place of
		/// the record of `l`, if `l` moved into it.
		pub fn summed(&self, sum: Sum, array: &Val) {
			if sum.moved.is_some() {
				let mut parts = self.parts.borrow_mut();
				if let Some(i) = parts.iter().rposition(|part| part.of.is_array(sum.at)) {
					let part = parts.swap_remove(i);
					self.cost.set(self.cost.get().saturating_sub(part.cost));
				}
			}
			self.add(array, sum.size);
		}

		/// What the record of the array whose allocation is at `at` takes, if
		/// it has one. The last recorded is searched first: it is most often
		/// the sum that `reduce` grows.
		fn cost_of(&self, at: usize) -> Option<usize> {
			let parts = self.parts.borrow();
			parts.iter().rev().find(|part| part.of.is_array(at)).map(|part| part.cost)
		}

		/// Record `value`'s own allocation with `cost`; a value that owns none
		/// is not recorded.
		fn add(&self, value: &Val, cost: usize) {
			let Some(of) = Of::of(value) else { return };
			let mut parts = self.parts.borrow_mut();
			parts.push(Part { of, cost });
			self.cost.set(self.cost.get().saturating_add(cost));
			let grown = parts.len() >= 2 * self.left.get().max(64);
			drop(parts);
			if grown {
				self.prune();
			}
		}

		/// Drop the record of each part no value holds any more, and what it
		/// took, and the room the record keeps past four times what is left
		/// (all its room when nothing is left). A string recorded more than
		/// once keeps its first record only: its clones kept one another from
		/// being unique, and its one clone now tells whether a value holds
		/// it. The prune keeps, while it runs, the address and length of each
		/// string recorded (`strings`), which does not count.
		pub fn prune(&self) {
			let mut parts = self.parts.borrow_mut();
			let mut freed = 0_usize;
			let mut strings = HashSet::new();
			parts.retain(|part| {
				let first = match &part.of {
					Of::Bytes(b) => strings.insert((b.as_ptr() as usize, b.len())),
					_ => true,
				};
				if !first {
					freed = freed.saturating_add(part.cost);
				}
				first
			});
			drop(strings);
			parts.retain(|part| {
				let held = part.of.held();
				if !held {
					freed = freed.saturating_add(part.cost);
				}
				held
			});
			self.cost.set(self.cost.get().saturating_sub(freed));
			self.left.set(parts.len());
			let room = if parts.is_empty() { 0 } else { 2 * parts.len().max(32) };
			if parts.capacity() > 2 * room {
				parts.shrink_to(room);
			}
		}
	}

	/// The array `l + r` of two arrays, counted before it is made
	/// ([`Kept::sum`]).
	pub struct Sum {
		/// What the sum takes: its allocation and the slots of its values.
		size:  usize,
		/// What `l`'s record takes, when `l` moves into the sum and has one.
		moved: Option<usize>,
		/// `l`'s allocation.
		at:    usize,
	}

	impl Sum {
		/// What the sum takes beyond what its operands take now.
		pub fn more(&self) -> usize {
			self.size.saturating_sub(self.moved.unwrap_or(0))
		}
	}

	/// Most bytes one `fgets` call of jq reads (its buffer of 4096 bytes keeps
	/// room for a UTF-8 sequence and the NUL).
	const GETS_MAX: usize = 4096 - 4 - 1;

	/// Read the next chunk of input into `buf` like jq's
	/// `jq_util_input_read_more`: a line, or [`GETS_MAX`] bytes completed to a
	/// whole UTF-8 sequence. Returns whether the chunk ends a line and whether
	/// reading hit the end of input.
	fn gets(read: &mut dyn BufRead, buf: &mut Vec<u8>) -> io::Result<(bool, bool)> {
		fn fill(read: &mut dyn BufRead) -> io::Result<&[u8]> {
			loop {
				match read.fill_buf() {
					Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
					// reborrow to return the buffer out of the loop
					Ok(_) => return read.fill_buf(),
					Err(e) => return Err(e),
				}
			}
		}
		loop {
			let available = fill(read)?;
			if available.is_empty() {
				return Ok((false, true));
			}
			let available = &available[..available.len().min(GETS_MAX - buf.len())];
			if let Some(i) = memchr::memchr(b'\n', available) {
				buf.extend_from_slice(&available[..=i]);
				read.consume(i + 1);
				return Ok((true, false));
			}
			let n = available.len();
			buf.extend_from_slice(available);
			read.consume(n);
			if buf.len() == GETS_MAX {
				break;
			}
		}
		let mut missing = utf8::missing_bytes(buf).unwrap_or(0);
		while missing > 0 {
			let available = fill(read)?;
			if available.is_empty() {
				return Ok((false, true));
			}
			let n = available.len().min(missing);
			buf.extend_from_slice(&available[..n]);
			read.consume(n);
			missing -= n;
		}
		Ok((false, false))
	}

	/// The operands, read one after another in chunks.
	struct Reader<'a> {
		files:   Box<dyn Iterator<Item = Operand<'a>> + 'a>,
		current: Option<Source<'a>>,
		at_eof:  bool,
		buf:     Vec<u8>,
		pos:     &'a Position,
	}

	impl Reader<'_> {
		/// Read the next chunk into `buf`, moving on to the next operand at the
		/// end of one; returns whether all input is read
		/// (`jq_util_input_read_more`). An operand whose load passed the limit
		/// fails the read with [`held::TooLong`] named after it, and the run
		/// stops ([`Position::over`]), as for input past the limit in an
		/// operand ([`Reader::charge`]): the operands after it are not read.
		fn read_more(&mut self) -> io::Result<bool> {
			if self.current.is_none() || self.at_eof {
				// The operand read to its end is dropped, and its text with it.
				self.current = None;
				self.pos.beside.set(0);
				if let Some((name, opened)) = self.files.next() {
					self.pos.enter(name);
					let (read, beside) = opened.map_err(|too_long| self.over(too_long))?;
					// An operand is loaded within the room all else the run
					// holds leaves ([`Position::total`]), not within the
					// whole limit.
					self.pos.beside.set(beside);
					crate::held::keep_within(
						self.pos.total() <= self.pos.limit,
						format_args!("jq loads an operand within the room the run left"),
					);
					self.current = Some(read);
					self.at_eof = false;
				}
			}
			self.buf.clear();
			if let Some(read) = &mut self.current {
				let (newline, eof) = gets(read, &mut self.buf)?;
				self.at_eof = eof;
				if newline {
					self.pos.lines.update(|n| n + 1);
				}
			}
			Ok(self.current.is_none())
		}

		/// Count `cost` more input held ([`Position::held`]): past the limit,
		/// with all else the run holds ([`Position::fits`]), the read fails
		/// with [`held::TooLong`] named after the operand, and the run stops.
		fn charge(&self, cost: usize) -> io::Result<()> {
			self.pos.held.set(self.pos.held.get().saturating_add(cost));
			self.pos.fits(0).map_err(|too_long| self.over(too_long))
		}

		/// `too_long`, which stops the run ([`Position::over`]), named after
		/// the current operand.
		fn over(&self, too_long: held::TooLong) -> io::Error {
			self.pos.over.set(Some(too_long));
			self.pos.too_long(too_long)
		}
	}

	/// What `-s` collects.
	enum Slurped {
		Text(Vec<u8>),
		Values(Vec<Val>),
	}

	/// jq's input state (`jq_util_input_state`, src/util.c): one parser for
	/// all operands, or none for `-R`.
	struct Inputs<'a> {
		reader:  Reader<'a>,
		parser:  Option<Parser>,
		slurped: Option<Slurped>,
		/// How the JSON text the parser takes counts ([`Scan::cost`]).
		scan:    Scan,
		/// A raw chunk (`-R`) decoded, counted before it is kept.
		decoded: Vec<u8>,
	}

	impl<'a> Inputs<'a> {
		fn new(
			cli: &Cli,
			files: Box<dyn Iterator<Item = Operand<'a>> + 'a>,
			pos: &'a Position,
		) -> Self {
			let flags = Flags {
				seq:           cli.seq,
				stream:        cli.stream || cli.stream_errors,
				stream_errors: cli.stream_errors,
			};
			let slurped = cli.slurp.then(|| {
				if cli.raw_input { Slurped::Text(Vec::new()) } else { Slurped::Values(Vec::new()) }
			});
			Self {
				reader: Reader { files, current: None, at_eof: false, buf: Vec::new(), pos },
				parser: (!cli.raw_input).then(|| Parser::new(flags)),
				slurped,
				scan: Scan::default(),
				decoded: Vec::new(),
			}
		}
	}

	impl Iterator for Inputs<'_> {
		type Item = io::Result<Val>;

		/// The next input value or parse error (`jq_util_input_next_input`).
		/// A parse error is `InvalidData` displaying jq's message; reading goes
		/// on after it like jq's: with `--seq` after the bad text, else from the
		/// next chunk.
		///
		/// The input counts as held ([`Reader::charge`]) as the parser takes
		/// it: after each step of the parser, the bytes it took count
		/// ([`Scan::cost`]), so a check comes at each value it yields and at
		/// the end of each chunk, and input past the limit is refused at most
		/// a chunk late; the value is checked again with its record when it
		/// is given ([`give`]). Read one by one, a value counts from where the
		/// one before it ended; a raw line (`-R`) counts the bytes it decodes
		/// to, before they are kept.
		fn next(&mut self) -> Option<Self::Item> {
			let mut is_last = false;
			let mut line: Option<Vec<u8>> = None;
			loop {
				if let Some(parser) = &mut self.parser {
					if parser.remaining() == 0 {
						is_last = match self.reader.read_more() {
							Ok(is_last) => is_last,
							Err(e) => return Some(Err(e)),
						};
						parser.set_buf(&self.reader.buf, !is_last);
					}
					let buf = &self.reader.buf;
					let start = buf.len() - parser.remaining();
					let next = parser.next(buf);
					let end = buf.len() - parser.remaining();
					match next {
						Some(Ok(v)) => {
							// The parser yields a value at the byte after it
							// when the value ends with no bracket or quote of its
							// own (`0 `, `0"`): that byte can start the next
							// value, so it counts for that one.
							let last = end.saturating_sub(1).max(start);
							let own = self.scan.cost(&buf[start..last]);
							let after = self.scan.cost(&buf[last..end]);
							if let Err(e) = self.reader.charge(own) {
								return Some(Err(e));
							}
							match &mut self.slurped {
								Some(Slurped::Values(vals)) => {
									if let Err(e) = self.reader.charge(after) {
										return Some(Err(e));
									}
									vals.push(v);
								},
								_ => {
									self.reader.pos.held.set(after);
									return give(self.reader.pos, v);
								},
							}
						},
						Some(Err(e)) => {
							// The parser drops the value it was building and
							// starts anew outside any string.
							self.scan = Scan::default();
							if self.slurped.is_none() {
								self.reader.pos.held.set(0);
							}
							return Some(Err(invalid_data(e)));
						},
						None => {
							if let Err(e) = self.reader.charge(self.scan.cost(&buf[start..end])) {
								return Some(Err(e));
							}
						},
					}
				} else {
					is_last = match self.reader.read_more() {
						Ok(is_last) => is_last,
						Err(e) => return Some(Err(e)),
					};
					let buf = &self.reader.buf;
					let ends_line = match &self.slurped {
						Some(Slurped::Text(_)) => None,
						_ => buf.strip_suffix(b"\n"),
					};
					self.decoded.clear();
					utf8::push_lossy(&mut self.decoded, ends_line.unwrap_or(buf));
					// A line is a string value: its slot and its handle count
					// with its end.
					let value = if ends_line.is_some() {
						SLOT_BYTES + STRING_BYTES
					} else {
						0
					};
					let cost = self
						.decoded
						.len()
						.saturating_mul(STRING_BYTE)
						.saturating_add(value);
					if let Err(e) = self.reader.charge(cost) {
						return Some(Err(e));
					}
					match &mut self.slurped {
						Some(Slurped::Text(text)) => text.extend_from_slice(&self.decoded),
						_ if buf.is_empty() => {},
						_ => {
							let line = line.get_or_insert_with(Vec::new);
							line.extend_from_slice(&self.decoded);
							if ends_line.is_some() {
								self.reader.pos.held.set(0);
								return give(self.reader.pos, Val::utf8_str(core::mem::take(line)));
							}
						},
					}
				}
				if is_last {
					break;
				}
			}
			// What the reader held is now the value it gives ([`give`]).
			self.reader.pos.held.set(0);
			let value = match self.slurped.take() {
				Some(Slurped::Text(text)) => Val::utf8_str(text),
				Some(Slurped::Values(vals)) => Val::Arr(vals.into()),
				None => Val::utf8_str(line?),
			};
			give(self.reader.pos, value)
		}
	}

	/// `value`, an input the reader gives the filter: from now on its parts
	/// count while a value holds them ([`Kept::give`]), no longer as input
	/// held ([`Position::held`]). Recorded, they can count more than the
	/// parser counted, with the record's room, so the total is checked again:
	/// past the limit the read fails with [`held::TooLong`], named after the
	/// operand, and the run stops.
	fn give(pos: &Position, value: Val) -> Option<io::Result<Val>> {
		pos.kept.give(&value);
		if let Err(too_long) = pos.fits(0) {
			pos.over.set(Some(too_long));
			return Some(Err(pos.too_long(too_long)));
		}
		Some(Ok(value))
	}
}

mod output {
	//! Values written as jq's `jv_dump_term` writes them.
	use std::io::{self, Write};

	use jaq_json::{Map, Num, Val, write::write_str};

	use super::cli::{Cli, Indent};

	/// Why a value could not be written.
	pub enum WriteError {
		Io(io::Error),
		/// An object key that is not a string, which JSON cannot express.
		Key(Val),
	}

	impl From<io::Error> for WriteError {
		fn from(e: io::Error) -> Self {
			Self::Io(e)
		}
	}

	/// jq 1.8.2's `DEFAULT_COLORS` (jv_print.c), indexed like its `colors`:
	/// null, false, true, numbers, strings, arrays, objects, object keys.
	const DEFAULT_COLORS: [&str; 8] = ["0;90", "0;39", "0;39", "0;39", "0;32", "1;39", "1;39", "1;34"];
	const COLRESET: &[u8] = b"\x1b[0m";

	/// The escape sequences that start each color, as jq's `colors` table.
	pub struct Colors([Box<[u8]>; 8]);

	fn escape(code: &[u8]) -> Box<[u8]> {
		[b"\x1b[", code, b"m"].concat().into_boxed_slice()
	}

	impl Default for Colors {
		fn default() -> Self {
			Self(DEFAULT_COLORS.map(|code| escape(code.as_bytes())))
		}
	}

	impl Colors {
		/// `JQ_COLORS` over the defaults, as jq's `jq_set_colors`: up to eight
		/// `:`-separated codes of digits and `;`. `None` when it is invalid.
		pub fn parse(spec: Option<&str>) -> Option<Self> {
			let mut colors = Self::default();
			let Some(spec) = spec else { return Some(colors) };
			let s = spec.as_bytes();
			// where each code starts, then one past the end of the last
			let mut codes = Vec::with_capacity(9);
			let mut pos = 0;
			loop {
				codes.push(pos);
				pos += s[pos..].iter().take_while(|c| c.is_ascii_digit() || **c == b';').count();
				if pos == s.len() || codes.len() >= colors.0.len() {
					break;
				}
				if s[pos] != b':' {
					return None;
				}
				pos += 1;
			}
			// an empty last code is ignored
			if codes.last() != Some(&pos) {
				codes.push(pos + 1);
			} else if codes.len() == 1 {
				return Some(colors);
			}
			for (color, code) in colors.0.iter_mut().zip(codes.windows(2)) {
				*color = escape(&s[code[0]..code[1] - 1]);
			}
			Some(colors)
		}

		fn of(&self, v: &Val) -> &[u8] {
			let kind = match v {
				Val::Null => 0,
				Val::Bool(false) => 1,
				Val::Bool(true) => 2,
				Val::Num(_) => 3,
				Val::TStr(_) | Val::BStr(_) => 4,
				Val::Arr(_) => 5,
				Val::Obj(_) => 6,
			};
			&self.0[kind]
		}

		fn field(&self) -> &[u8] {
			&self.0[7]
		}
	}

	/// jq's dump flags: layout, `-S`, `-a` and colors.
	pub struct Printer {
		indent:    Indent,
		sort_keys: bool,
		ascii:     bool,
		colors:    Option<Colors>,
	}

	impl Printer {
		pub const fn new(indent: Indent, sort_keys: bool, ascii: bool, colors: Option<Colors>) -> Self {
			Self { indent, sort_keys, ascii, colors }
		}

		/// Compact and uncolored, as `jv_dump_string(v, 0)`, for messages.
		pub const fn compact() -> Self {
			Self::new(Indent::Compact, false, false, None)
		}

		/// These flags without `JV_PRINT_PRETTY`, as jq's `debug_cb`.
		pub fn flat(&self) -> Self {
			let colors = self.colors.as_ref().map(|c| Colors(c.0.clone()));
			Self::new(Indent::Compact, self.sort_keys, self.ascii, colors)
		}

		/// Writes `v`, failing on an object key that JSON cannot express.
		pub fn write<W: Write + ?Sized>(&self, w: &mut W, v: &Val) -> Result<(), WriteError> {
			self.dump(w, v, 0)
		}

		fn newline<W: Write + ?Sized>(&self, w: &mut W, level: usize) -> io::Result<()> {
			match self.indent {
				Indent::Compact => Ok(()),
				Indent::Tab => {
					w.write_all(b"\n")?;
					(0..level).try_for_each(|_| w.write_all(b"\t"))
				},
				Indent::Spaces(n) => {
					w.write_all(b"\n")?;
					(0..level * usize::from(n)).try_for_each(|_| w.write_all(b" "))
				},
			}
		}

		/// As jq's `jv_dump_term`, escape sequences included.
		///
		/// Iterative with an explicit stack: a value may nest as deeply as
		/// `jaq_json::write::MAX_DEPTH`, so recursing once per level here would
		/// overflow a normal thread.
		fn dump<W: Write + ?Sized>(&self, w: &mut W, v: &Val, level: usize) -> Result<(), WriteError> {
			enum Entries<'a> {
				Insertion(&'a Map),
				Sorted(Vec<(&'a Val, &'a Val)>),
			}
			enum Frame<'a> {
				Items { items: &'a [Val], next: usize, level: usize, color: Option<&'a [u8]> },
				Entries { entries: Entries<'a>, next: usize, level: usize, color: Option<&'a [u8]> },
			}
			macro_rules! reset {
				($color:expr) => {
					if $color.is_some() {
						w.write_all(COLRESET)?;
					}
				};
			}
			macro_rules! paint {
				($color:expr, $bytes:expr) => {{
					if let Some(color) = $color {
						w.write_all(color)?;
					}
					w.write_all($bytes)?;
				}};
			}

			let mut stack: Vec<Frame> = Vec::new();
			let mut pending: Option<(&Val, usize, Option<&[u8]>)> =
				Some((v, level, self.colors.as_ref().map(|colors| colors.of(v))));

			loop {
				if let Some((v, level, color)) = pending.take() {
					if let Some(color) = color {
						w.write_all(color)?;
					}
					if level > jaq_json::write::MAX_DEPTH {
						w.write_all(jaq_json::write::TOO_DEEP.as_bytes())?;
						reset!(color);
						continue;
					}
					match v {
						Val::Null => {
							w.write_all(b"null")?;
							reset!(color);
						},
						Val::Bool(b) => {
							w.write_all(if *b { b"true" } else { b"false" })?;
							reset!(color);
						},
						Val::Num(Num::Float(x)) if x.is_nan() => {
							let null_color = self.colors.as_ref().map(|colors| colors.of(&Val::Null));
							if let Some(color) = null_color {
								w.write_all(color)?;
							}
							w.write_all(b"null")?;
							if null_color.is_some() {
								w.write_all(COLRESET)?;
							}
							reset!(color);
						},
						Val::Num(n) => {
							write!(w, "{n}")?;
							reset!(color);
						},
						Val::TStr(s) | Val::BStr(s) => {
							write_str(w, s, self.ascii)?;
							reset!(color);
						},
						Val::Arr(a) if a.is_empty() => {
							w.write_all(b"[]")?;
							reset!(color);
						},
						Val::Arr(a) => {
							w.write_all(b"[")?;
							stack.push(Frame::Items { items: &a[..], next: 0, level, color });
						},
						Val::Obj(o) if o.is_empty() => {
							w.write_all(b"{}")?;
							reset!(color);
						},
						Val::Obj(o) => {
							w.write_all(b"{")?;
							// jq's `jv_keys`: byte order
							fn bytes(k: &Val) -> &[u8] {
								match k {
									Val::TStr(k) | Val::BStr(k) => k,
									_ => &[],
								}
							}
							let entries = if self.sort_keys && o.len() > 1 {
								let mut sorted: Vec<_> = o.iter().collect();
								sorted.sort_by(|(a, _), (b, _)| bytes(a).cmp(bytes(b)));
								Entries::Sorted(sorted)
							} else {
								Entries::Insertion(o)
							};
							stack.push(Frame::Entries { entries, next: 0, level, color });
						},
					}
					continue;
				}
				let Some(frame) = stack.last_mut() else { return Ok(()) };
				match frame {
					Frame::Items { items, next, level, color } => {
						if *next < items.len() {
							let i = *next;
							*next += 1;
							if i != 0 {
								paint!(*color, b",");
							}
							reset!(*color);
							self.newline(w, *level + 1)?;
							let x = &items[i];
							pending = Some((x, *level + 1, self.colors.as_ref().map(|colors| colors.of(x))));
						} else {
							self.newline(w, *level)?;
							paint!(*color, b"]");
							reset!(*color);
							stack.pop();
						}
					},
					Frame::Entries { entries, next, level, color } => {
						let entry = match entries {
							Entries::Insertion(obj) => obj.get_index(*next),
							Entries::Sorted(sorted) => sorted.get(*next).copied(),
						};
						if let Some((k, x)) = entry {
							let i = *next;
							*next += 1;
							let (Val::TStr(k) | Val::BStr(k)) = k else {
								return Err(WriteError::Key(k.clone()));
							};
							if i != 0 {
								paint!(*color, b",");
							}
							reset!(*color);
							self.newline(w, *level + 1)?;
							if let Some(colors) = &self.colors {
								w.write_all(colors.field())?;
							}
							write_str(w, k, self.ascii)?;
							reset!(*color);
							paint!(*color, b":");
							reset!(*color);
							if self.indent != Indent::Compact {
								w.write_all(b" ")?;
							}
							pending = Some((x, *level + 1, self.colors.as_ref().map(|colors| colors.of(x))));
						} else {
							self.newline(w, *level)?;
							paint!(*color, b"}");
							reset!(*color);
							stack.pop();
						}
					},
				}
			}
		}
	}

	/// What printing an output failed with.
	pub enum PrintError {
		Io(io::Error),
		/// An error jq raises for the input: a string with NUL under
		/// `--raw-output0`, or a non-string object key.
		Raised(jaq_core::Error<Val>),
	}

	/// How outputs are printed, as jq's `process`.
	pub struct Output {
		pub printer: Printer,
		raw:         bool,
		no_lf:       bool,
		nul:         bool,
		seq:         bool,
		ascii:       bool,
		unbuffered:  bool,
	}

	impl Output {
		pub const fn new(cli: &Cli, printer: Printer) -> Self {
			Self {
				printer,
				raw: cli.raw_output,
				no_lf: cli.raw_no_lf,
				nul: cli.raw_output0,
				seq: cli.seq,
				ascii: cli.ascii_output,
				unbuffered: cli.unbuffered,
			}
		}

		/// Prints one output with a single write, rendered into `buf` first;
		/// returns jq's status for it: 0, or -1 for `null` and `false`.
		pub fn print(&self, buf: &mut Vec<u8>, w: &mut dyn Write, v: &Val) -> Result<i32, PrintError> {
			buf.clear();
			let status = match v {
				Val::TStr(s) | Val::BStr(s) if self.raw => {
					if self.ascii {
						write_str(buf, s, true).map_err(PrintError::Io)?;
					} else if self.nul && s.contains(&0) {
						let msg = "Cannot dump a string containing NUL with --raw-output0 option";
						return Err(PrintError::Raised(jaq_core::Error::str(msg)));
					} else {
						buf.extend_from_slice(s);
					}
					0
				},
				_ => {
					if self.seq {
						buf.push(0x1e);
					}
					self.printer.write(buf, v).map_err(|e| match e {
						WriteError::Io(e) => PrintError::Io(e),
						WriteError::Key(key) => PrintError::Raised(jaq_json::msg::object_key(&key)),
					})?;
					if matches!(v, Val::Null | Val::Bool(false)) { -1 } else { 0 }
				},
			};
			if !self.no_lf {
				buf.push(b'\n');
			}
			if self.nul {
				buf.push(0);
			}
			w.write_all(buf).map_err(PrintError::Io)?;
			if self.unbuffered {
				w.flush().map_err(PrintError::Io)?;
			}
			Ok(status)
		}
	}
}

/// jq release this front end follows; `--version` reports it.
const VERSION: &str = "1.8.2";

/// What jq 1.8.2 reports for `--build-configuration` and
/// `$JQ_BUILD_CONFIGURATION`: the configuration of the reference build.
const BUILD_CONFIGURATION: &str = "--disable-debug --disable-dependency-tracking --prefix=/opt/homebrew/Cellar/jq/1.8.2 --libdir=/opt/homebrew/Cellar/jq/1.8.2/lib --disable-silent-rules --disable-maintainer-mode CC=clang";

/// jq's process statuses (main.c); negative ones exit 0 without `-e`.
const JQ_OK: i32 = 0;
const JQ_OK_NULL_KIND: i32 = -1;
const JQ_ERROR_SYSTEM: i32 = 2;
const JQ_ERROR_COMPILE: i32 = 3;
const JQ_OK_NO_OUTPUT: i32 = -4;
const JQ_ERROR_UNKNOWN: i32 = 5;

/// A `jq` invocation: its arguments, parsed when it runs ([`Utility::run`]),
/// where the host's input limit is known.
pub(crate) struct Jq {
	argv: Vec<OsString>,
}

impl Jq {
	/// What the arguments ask for, their values held within `limit`
	/// ([`Cli::parse`]).
	fn action(self, limit: usize) -> cli::Action {
		Cli::parse(self.argv, limit)
	}
}

impl FromArgMatches for Jq {
	fn from_arg_matches(_matches: &ArgMatches) -> Result<Self, clap::Error> {
		Err(clap::Error::raw(
			ErrorKind::InvalidValue,
			"jq uses its order-preserving argument parser",
		))
	}

	fn update_from_arg_matches(
		&mut self,
		_matches: &ArgMatches,
	) -> Result<(), clap::Error> {
		Err(clap::Error::raw(
			ErrorKind::InvalidValue,
			"jq uses its order-preserving argument parser",
		))
	}
}

impl CommandFactory for Jq {
	fn command() -> Command {
		Command::new("jq")
			.version(VERSION)
			.about(include_str!("jq-help.txt"))
			.help_template("{about}\n")
	}

	fn command_for_update() -> Command {
		Self::command()
	}
}

impl Parser for Jq {
	/// Never fails: jq parses its arguments and reports its own usage errors
	/// in [`Utility::run`].
	fn try_parse_from<I, T>(itr: I) -> Result<Self, clap::Error>
	where
		I: IntoIterator<Item = T>,
		T: Into<OsString> + Clone,
	{
		Ok(Self { argv: itr.into_iter().map(Into::into).collect() })
	}
}

impl Utility for Jq {
	const NAME: &'static str = "jq";
	const USAGE_ERROR: u8 = 2;
	fn run(self, host: &mut Host) -> i32 {
		match self.action(host.input_limit()) {
			cli::Action::Exit { stdout, stderr, code } => {
				let _ = host.stdout.write_all(stdout.as_bytes());
				let _ = host.stderr.write_all(stderr.as_bytes());
				code
			},
			cli::Action::RunTests { library_path, args } => {
				let library_path: Vec<_> = library_path.iter().map(|path| host.resolve(path)).collect();
				run_tests(host, &library_path, &args)
			},
			cli::Action::Run(mut cli) => {
				for path in &mut cli.library_path {
					*path = host.resolve(&*path);
				}
				let session = Session::new(host);
				let colors = output::Colors::parse(host.var("JQ_COLORS")).unwrap_or_else(|| {
					session.write_stderr(b"Failed to set $JQ_COLORS\n");
					output::Colors::default()
				});
				let color = cli.color(host.stdout.is_terminal(), host.var("NO_COLOR"));
				let printer = output::Printer::new(
					cli.indent,
					cli.sort_keys,
					cli.ascii_output,
					color.then_some(colors),
				);
				let session = Session { debug: printer.flat(), ..session };

				// as jq: `.` when either end is not a terminal
				if cli.filter.is_none()
					&& !cli.from_file
					&& !(host.stdout.is_terminal() && host.stdin.file().is_terminal())
				{
					cli.filter = Some(cli::Filter::Inline(".".into()));
				}
				if cli.filter.is_none() {
					session.write_stderr(cli::short_usage().as_bytes());
					session.write_stderr(cli::SHORT_USAGE_HINT.as_bytes());
					return JQ_ERROR_SYSTEM;
				}

				let out = output::Output::new(&cli, printer);
				let mut stdout = host.stdout_writer();
				// Off a terminal, with standard error elsewhere, outputs are
				// batched ([`Paced`]); `--unbuffered` delivers each output.
				let paced = !host.stdout.is_terminal()
					&& !cli.unbuffered
					&& !matches!(stdout, crate::host::StreamWriter::Shared(_));
				let (ret, exit_status) = real_main(&cli, host, &mut stdout, &out, &session, paced);
				// as jq's `jq_exit_with_status` and `jq_exit`, through `exit(3)`
				let code = if exit_status { ret.abs() } else { ret.max(0) };
				code & 0xff
			},
		}
	}
}

/// Per-invocation state that natives read: the shell's exported environment
/// and stderr, its cancellation flag, and the position of the current input.
struct Session {
	env:            Val,
	stderr:         RefCell<OpenFile>,
	cancel:         Arc<AtomicBool>,
	reported_error: Option<Arc<AtomicBool>>,
	input:          read::Position,
	/// How `debug` dumps its messages.
	debug:          output::Printer,
	/// Whether what the program writes to stderr is dropped, as under
	/// `--run-tests`, which installs no callbacks for it.
	quiet:          bool,
}

impl Session {
	fn new(host: &Host) -> Self {
		let env = host
			.env()
			.map(|(key, value)| (Val::from(key.to_owned()), Val::from(value.to_owned())));
		Self {
			env:            Val::obj(env.collect()),
			stderr:         RefCell::new(host.stderr_clone()),
			cancel:         host.cancel_flag(),
			reported_error: host.reported_error_flag(),
			input:          read::Position::new(host.input_limit()),
			debug:          output::Printer::compact(),
			quiet:          false,
		}
	}

	fn cancelled(&self) -> bool {
		self.cancel.load(Ordering::Relaxed)
	}

	/// Whether the run stops: a cancel, or a holder past the input limit
	/// ([`read::Position::over`]).
	fn stopped(&self) -> bool {
		self.cancelled() || self.input.over.get().is_some()
	}

	/// Writes what the program sends to stderr.
	fn write_stderr(&self, bytes: &[u8]) {
		if !self.quiet {
			self.report(bytes);
		}
	}

	/// Writes a message of jq itself to stderr.
	fn report(&self, bytes: &[u8]) {
		let _ = self.stderr.borrow_mut().write_all(bytes);
	}

	/// Writes `["DEBUG:",v]` and a newline, as jq's `debug_cb`: with the
	/// output's flags except pretty-printing.
	fn debug(&self, v: &Val) -> Result<(), jaq_core::Error<Val>> {
		let mut line = Vec::new();
		let msg = Val::from_iter([Val::from(String::from("DEBUG:")), v.clone()]);
		self.debug.write(&mut line, &msg).map_err(|e| match e {
			output::WriteError::Key(key) => jaq_json::msg::object_key(&key),
			output::WriteError::Io(e) => jaq_core::Error::str(e),
		})?;
		line.push(b'\n');
		self.write_stderr(&line);
		Ok(())
	}

	/// Where the current input came from, as jq's
	/// `jq_util_input_get_position`: `<file>:<lines read>`, or `<unknown>`
	/// before any input.
	fn position(&self) -> String {
		match &*self.input.filename.borrow() {
			Val::TStr(name) | Val::BStr(name) => {
				format!("{}:{}", String::from_utf8_lossy(name), self.input.lines.get())
			},
			_ => String::from("<unknown>"),
		}
	}

	/// Reports an uncaught error as jq's `process` does.
	fn report_uncaught(&self, error: jaq_core::Error<Val>) {
		let at = self.position();
		let line = match error.into_val() {
			Val::TStr(msg) | Val::BStr(msg) => {
				// printed with `%s`: up to a NUL
				let msg = msg.split(|b| *b == 0).next().unwrap_or_default();
				[format!("jq: error (at {at}): ").as_bytes(), msg, b"\n"].concat()
			},
			v => format!("jq: error (at {at}) (not a string): {}\n", dump(&v)).into_bytes(),
		};
		self.write_stderr(&line);
	}

	/// Tells the shell an error was reported that the exit status hides.
	fn report_error(&self) {
		if let Some(flag) = &self.reported_error {
			flag.store(true, Ordering::Relaxed);
		}
	}
}

/// `v` as `jv_dump_string(v, 0)`.
fn dump(v: &Val) -> String {
	let mut buf = Vec::new();
	match output::Printer::compact().write(&mut buf, v) {
		Ok(()) => String::from_utf8_lossy(&buf).into_owned(),
		Err(_) => v.to_string(),
	}
}

/// `strerror` text of `e`.
fn strerror(e: &io::Error) -> String {
	match e.kind() {
		_ if e.raw_os_error().is_some() => crate::host::strip_errno(e),
		io::ErrorKind::NotFound => "No such file or directory".into(),
		io::ErrorKind::PermissionDenied => "Permission denied".into(),
		io::ErrorKind::IsADirectory => "Is a directory".into(),
		io::ErrorKind::NotADirectory => "Not a directory".into(),
		_ => crate::host::strip_errno(e),
	}
}

/// Why jq's `jv_load_file` could not load `name`.
fn load_error(name: &str, e: &io::Error) -> String {
	match e.kind() {
		io::ErrorKind::InvalidData => e.to_string(),
		io::ErrorKind::IsADirectory => format!("Could not open {name}: It's a directory"),
		// held whole, past the input limit: `name` was opened and read
		_ if crate::held::is_too_long(e) => format!("{name}: {e}"),
		_ => format!("Could not open {name}: {}", strerror(e)),
	}
}

/// jq's standard output when `paced`: outputs gather up to
/// [`Paced::CAPACITY`] and go to the shell's writer in one write, as jq's
/// own standard output off a terminal is fully buffered (C stdio). An output
/// that would take the pending bytes past the capacity delivers them first,
/// and an output of the capacity or more goes through in its own write, as
/// C stdio's `fwrite` writes past its buffer: no write holds more than the
/// capacity unless it is one output. What is pending is delivered before jq
/// may wait (a read of standard input, the load of a file operand), so what
/// jq printed shows before it blocks. Not paced, each output is one write,
/// flushed through its newline: into the shell's pipe, that write took most
/// of the time of `jq -c . n | tail -n 1` over 50 Mi numbers (`jq_held`'s
/// timing rows).
struct Paced<'w> {
	out:     RefCell<&'w mut dyn Write>,
	pending: RefCell<Vec<u8>>,
	/// A delivery before a wait failed: the next write reports it.
	failed:  Cell<Option<io::Error>>,
	paced:   bool,
}

impl<'w> Paced<'w> {
	const CAPACITY: usize = 64 << 10;

	fn new(out: &'w mut dyn Write, paced: bool) -> Self {
		Self {
			out: RefCell::new(out),
			pending: RefCell::new(Vec::new()),
			failed: Cell::new(None),
			paced,
		}
	}

	/// Writes the pending output to the shell's writer.
	fn deliver(&self) -> io::Result<()> {
		if let Some(error) = self.failed.take() {
			return Err(error);
		}
		let mut pending = self.pending.borrow_mut();
		if pending.is_empty() {
			return Ok(());
		}
		let written = self.out.borrow_mut().write_all(&pending);
		pending.clear();
		written
	}

	/// [`Paced::deliver`] before jq may wait; a failure is reported by the
	/// next write.
	fn deliver_before_wait(&self) {
		if let Err(error) = self.deliver() {
			self.failed.set(Some(error));
		}
	}
}

impl Write for &Paced<'_> {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		self.write_all(buf)?;
		Ok(buf.len())
	}

	fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
		if !self.paced {
			return self.out.borrow_mut().write_all(buf);
		}
		let pending = self.pending.borrow().len();
		if buf.len() >= Paced::CAPACITY || pending.saturating_add(buf.len()) > Paced::CAPACITY {
			self.deliver()?;
		}
		if buf.len() >= Paced::CAPACITY {
			return self.out.borrow_mut().write_all(buf);
		}
		let full = {
			let mut pending = self.pending.borrow_mut();
			pending.extend_from_slice(buf);
			pending.len() >= Paced::CAPACITY
		};
		if full { self.deliver() } else { Ok(()) }
	}

	fn flush(&mut self) -> io::Result<()> {
		self.deliver()?;
		self.out.borrow_mut().flush()
	}
}

/// Standard input that delivers jq's pending output ([`Paced`]) before each
/// read, which may wait.
struct DeliverFirst<'p, 'w, R> {
	read: R,
	out:  &'p Paced<'w>,
}

impl<R: io::Read> io::Read for DeliverFirst<'_, '_, R> {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		self.out.deliver_before_wait();
		self.read.read(buf)
	}
}

/// The run of a program after its arguments are parsed, as jq's `main`;
/// returns jq's status and whether `-e` maps it. `paced`: outputs are
/// batched ([`Paced`]).
fn real_main(
	cli: &Cli,
	host: &mut Host,
	stdout: &mut dyn Write,
	out: &output::Output,
	session: &Session,
	paced: bool,
) -> (i32, bool) {
	let fs = host.fs().clone();
	let bound_vars = binds(cli, &fs, host, &session.env, &session.input);
	let (vars, mut ctx): (Vec<String>, Vec<Val>) = match bound_vars {
		Ok(binds) => binds.into_iter().unzip(),
		Err(msg) => {
			session.write_stderr(msg.as_bytes());
			return (JQ_ERROR_SYSTEM, cli.exit_status);
		},
	};

	let (path, code) = match cli.filter.as_ref().expect("a program") {
		cli::Filter::FromFile(name) => {
			let shown = name.display().to_string();
			let code = match read::load_file(&fs, &host.resolve(name), session.input.limit) {
				Ok(code) => code,
				Err(e) => {
					session.write_stderr(format!("jq: {}\n", load_error(&shown, &e)).as_bytes());
					return (JQ_ERROR_SYSTEM, cli.exit_status);
				},
			};
			if code.contains(&0) {
				session.write_stderr(b"jq: program file contains NUL bytes\n");
				return (JQ_ERROR_SYSTEM, cli.exit_status);
			}
			(host.resolve(name), String::from_utf8_lossy(&code).into_owned())
		},
		cli::Filter::Inline(filter) => (PathBuf::from("<inline>"), filter.clone()),
	};
	let limit = session.input.limit;
	let bound = session.input.bound.get();
	let compiled = filter::parse_compile(&fs, &path, &code, &vars, &cli.library_path, limit, bound);
	let mut program = match compiled {
		Ok(program) => program,
		Err(reports) => {
			session.write_stderr(compile_errors(&reports).as_bytes());
			return (JQ_ERROR_COMPILE, cli.exit_status);
		},
	};
	ctx.append(&mut program.vals);
	session.input.bound.set(program.bound);

	let ret = Cell::new(JQ_OK_NO_OUTPUT);
	// -1: no output yet, 0: the last was `null` or `false`, 1: another
	let mut last_result = -1;
	let mut write_error = None;
	let mut reported = false;
	let mut buf = Vec::new();
	// outputs batched when `paced` ([`Paced`])
	let batched = Paced::new(stdout, paced);
	let mut writer = &batched;
	let stdout: &mut dyn Write = &mut writer;
	let mut process = |outputs: &mut dyn Iterator<Item = Result<Val, Error>>| {
		match process(outputs, out, &mut buf, stdout, session) {
			Ok(Processed { status, halted, raised }) => {
				reported |= raised;
				ret.set(status);
				if status <= 0 && status != JQ_OK_NO_OUTPUT {
					last_result = i32::from(status != JQ_OK_NULL_KIND);
				}
				if halted { ControlFlow::Break(()) } else { ControlFlow::Continue(()) }
			},
			Err(e) => {
				write_error = Some(e);
				ControlFlow::Break(())
			},
		}
	};
	// `--seq` makes parse errors not fatal
	let mut parse_error = |msg: &str| {
		if cli.seq {
			session.write_stderr(format!("jq: ignoring parse error: {msg}\n").as_bytes());
			ControlFlow::Continue(())
		} else {
			ret.set(JQ_ERROR_UNKNOWN);
			session.write_stderr(format!("jq: parse error: {msg}\n").as_bytes());
			ControlFlow::Break(())
		}
	};

	// file operands that could not be read, as jq's `jq_util_input_errors`
	let failures = Cell::new(false);
	let read_error = if cli.files.is_empty() {
		let stdin = io::BufReader::new(DeliverFirst { read: &mut host.stdin, out: &batched });
		let inputs = read::stdin(cli, stdin, &session.input);
		filter::run(cli.null_input, &program, &ctx, session, inputs, || false, &mut process, &mut parse_error)
	} else {
		// Like jq, open each operand when the input stream reaches it; one that
		// cannot be read is reported, and the run stops before the next input.
		let operands: Vec<_> = cli.files.iter().map(|name| (name, host.resolve(name))).collect();
		let stdin = &mut host.stdin;
		let files = operands.into_iter().filter_map(|(name, path)| {
			batched.deliver_before_wait();
			// An operand is held whole, beside all else the run holds when the
			// stream reaches it (the input so far, such as the slurp or a
			// value that goes on into it, what the filter keeps, the bound
			// values; `read::Position::total`, the record pruned first): its
			// load fails once they together pass the limit, and the read then
			// fails as for input past the limit in it.
			session.input.kept.prune();
			let beside = session.input.total();
			let (name, loaded) = if name.as_os_str() == "-" {
				(String::from("<stdin>"), read::read_beside(stdin, beside, limit))
			} else {
				(name.display().to_string(), read::load_file_beside(&fs, &path, beside, limit))
			};
			match loaded {
				Ok(bytes) => Some((Val::from(name), Ok(bytes))),
				Err(e) if crate::held::is_too_long(&e) => {
					Some((Val::from(name), Err(crate::held::TooLong { limit })))
				},
				Err(e) => {
					let msg = if e.kind() == io::ErrorKind::IsADirectory {
						format!("jq: error: {}\n", strerror(&e))
					} else {
						format!("jq: error: Could not open file {name}: {}\n", strerror(&e))
					};
					session.write_stderr(msg.as_bytes());
					failures.set(true);
					None
				},
			}
		});
		let inputs = read::files(cli, files, &session.input);
		filter::run(cli.null_input, &program, &ctx, session, inputs, || failures.get(), &mut process, &mut parse_error)
	};
	let mut ret = ret.get();
	if let Some(e) = read_error {
		session.write_stderr(format!("jq: error: {}\n", strerror(&e)).as_bytes());
		failures.set(true);
	}
	if failures.get() {
		ret = JQ_ERROR_SYSTEM;
	}
	let flushed = stdout.flush();
	if let Some(e) = write_error.or(flushed.err()) {
		session.write_stderr(format!("jq: error: writing output failed: {}\n", strerror(&e)).as_bytes());
		ret = JQ_ERROR_SYSTEM;
	}

	let ret = if cli.exit_status && ret == JQ_OK_NO_OUTPUT {
		match last_result {
			-1 => JQ_OK_NO_OUTPUT,
			0 => JQ_OK_NULL_KIND,
			_ => JQ_OK,
		}
	} else {
		ret
	};
	if reported && (if cli.exit_status { ret == 0 } else { ret <= 0 }) {
		session.report_error();
	}
	(ret, cli.exit_status)
}

/// What became of one input, as jq's `process`.
struct Processed {
	/// jq's status: 0 or -1 by the kind of the last output, -4 without
	/// output, 5 after an error, or the exit code of `halt`/`halt_error`.
	status: i32,
	halted: bool,
	/// Whether an error was reported.
	raised: bool,
}

/// Prints the outputs of one input until it raises an error or halts, as
/// jq's `process`; fails only when writing fails.
fn process(
	outputs: &mut dyn Iterator<Item = Result<Val, Error>>,
	out: &output::Output,
	buf: &mut Vec<u8>,
	stdout: &mut dyn Write,
	session: &Session,
) -> io::Result<Processed> {
	let mut status = JQ_OK_NO_OUTPUT;
	for output in outputs {
		let error = match output {
			Ok(v) => match out.print(buf, stdout, &v) {
				Ok(printed) => {
					status = printed;
					continue;
				},
				Err(output::PrintError::Io(e)) => return Err(e),
				Err(output::PrintError::Raised(e)) => e,
			},
			// `halt_error` printed its message already
			Err(Error::Halt(code)) => return Ok(Processed { status: code, halted: true, raised: false }),
			Err(Error::Jq(e)) => e,
		};
		session.report_uncaught(error);
		return Ok(Processed { status: JQ_ERROR_UNKNOWN, halted: false, raised: true });
	}
	Ok(Processed { status, halted: false, raised: false })
}

/// Compile errors as jq reports them: each, then their count.
fn compile_errors(reports: &[FileReports]) -> String {
	let mut text: String = reports.iter().map(ToString::to_string).collect();
	let n = text.lines().filter(|line| line.starts_with("jq: error")).count();
	let s = if n == 1 { "" } else { "s" };
	text.push_str(&format!("jq: {n} compile error{s}\n"));
	text
}

/// The global variables of a program, as jq's `main` binds them: named
/// arguments, `$ARGS`, `$ENV` and `$JQ_BUILD_CONFIGURATION`. `Err` holds
/// jq's message for a file that could not be loaded.
///
/// The bound values are held for the whole run, so they share one limit
/// with all else it holds ([`read::Position::bound`]): the arguments'
/// values, counted as they were parsed ([`Cli::held`]), then each file, which
/// loads within the room the values before it left.
fn binds(
	cli: &Cli,
	fs: &BlockingFs,
	host: &Host,
	env: &Val,
	input: &read::Position,
) -> Result<Vec<(String, Val)>, String> {
	let limit = input.limit;
	let mut held = cli.held;
	let mut named = Vec::with_capacity(cli.named.len() + 3);
	for (name, value) in &cli.named {
		let value = match value {
			cli::Named::Str(s) => Val::from(s.clone()),
			cli::Named::Json(value) => value.clone(),
			cli::Named::RawFile(path) | cli::Named::SlurpFile(path) => {
				let raw = matches!(value, cli::Named::RawFile(_));
				let resolved = host.resolve(Path::new(path));
				let room = limit.saturating_sub(held);
				let loaded = if raw {
					read::raw_file(fs, &resolved, room)
				} else {
					read::json_array(fs, &resolved, room)
				};
				let loaded = loaded.and_then(|value| {
					held = read::bind(held, &value, limit)?;
					Ok(value)
				});
				loaded.map_err(|e| {
					let e = read::at_limit(e, limit);
					let which = if raw { "rawfile" } else { "slurpfile" };
					let path = path.to_string_lossy();
					format!("jq: Bad JSON in --{which} {name} {path}: {}\n", load_error(&path, &e))
				})?
			},
		};
		named.push((name.clone(), value));
	}
	input.bound.set(held);
	let mut positional = Vec::with_capacity(cli.positional.len());
	for arg in &cli.positional {
		positional.push(match arg {
			cli::Positional::Str(s) => Val::from(s.clone()),
			cli::Positional::Json(value) => value.clone(),
		});
	}

	let key = |k: &str| Val::from(k.to_string());
	let named_obj = named.iter().map(|(var, val)| (key(var), val.clone()));
	let args = [
		(key("positional"), positional.into_iter().collect()),
		(key("named"), Val::obj(named_obj.collect())),
	];
	// `$ARGS` and `$ENV` cannot be overridden
	named.retain(|(name, _)| name != "ARGS" && name != "ENV");
	if !named.iter().any(|(name, _)| name == "JQ_BUILD_CONFIGURATION") {
		named.push(("JQ_BUILD_CONFIGURATION".into(), Val::from(BUILD_CONFIGURATION.to_string())));
	}
	named.push(("ARGS".into(), Val::obj(args.into_iter().collect())));
	// the shell's exported environment, not the host process environment
	named.push(("ENV".into(), env.clone()));
	Ok(named)
}

/// What escaped a filter.
enum Error {
	Jq(jaq_core::Error<Val>),
	Halt(i32),
}

impl From<jaq_core::Exn<'_, Val>> for Error {
	fn from(exn: jaq_core::Exn<'_, Val>) -> Self {
		match exn.get_err() {
			Ok(e) => Self::Jq(e),
			Err(exn) => Self::Halt(exn.get_halt().expect("only errors and halts escape a filter")),
		}
	}
}

/// The epilogue of jq's `jq_testsuite`: its checks of the C API, which have
/// no counterpart here, print these lines when they pass.
const TESTSUITE_EPILOGUE: &str = "Test jq_state: .[]
Test jq_state: .[] | if .%2 == 0 then halt_error else . end
Test jq_compile_args with array args
  subtest: 42
  subtest: $val
  subtest: $x + $y
  subtest: $a + $b + $c
  subtest: $x * $y
Test jq recompile on same state
Test jq exhaust and reuse
";

/// `--run-tests`, as jq's `jq_testsuite`: `--skip n` and `--take n` apply
/// to the test files after them; without files, stdin is read.
fn run_tests(host: &mut Host, library_path: &[PathBuf], args: &[OsString]) -> i32 {
	let fs = host.fs().clone();
	let session = Session { quiet: true, ..Session::new(host) };
	let mut stdout = host.stdout_writer();
	let code = (|| {
		let (mut skip, mut take, mut nfiles) = (-1, -1, 0);
		let mut args = args.iter();
		while let Some(arg) = args.next() {
			let count = match arg.as_encoded_bytes() {
				b"--skip" => Some((&mut skip, "--skip")),
				b"--take" => Some((&mut take, "--take")),
				_ => None,
			};
			if let Some((count, option)) = count {
				let Some(n) = args.next() else {
					session.report(format!("{option} requires an argument\n").as_bytes());
					return 1;
				};
				*count = atoi(n.as_encoded_bytes());
				continue;
			}
			let file = match read::load_file(&fs, &host.resolve(Path::new(arg)), host.input_limit()) {
				Ok(file) => file,
				Err(e) => {
					session.report(format!("fopen: {}\n", strerror(&e)).as_bytes());
					return 1;
				},
			};
			let tests = Tests { fs: &fs, session: &session, library_path, out: &mut stdout };
			if let Some(code) = tests.run_file(&file[..], skip, take) {
				return code;
			}
			nfiles += 1;
		}
		if nfiles == 0 {
			let stdin = io::BufReader::new(&mut host.stdin);
			let tests = Tests { fs: &fs, session: &session, library_path, out: &mut stdout };
			if let Some(code) = tests.run_file(stdin, skip, take) {
				return code;
			}
		}
		let _ = stdout.write_all(TESTSUITE_EPILOGUE.as_bytes());
		0
	})();
	let _ = stdout.flush();
	code
}

/// C's `atoi`: an optionally signed decimal prefix, else 0.
fn atoi(s: &[u8]) -> i32 {
	let s = s.trim_ascii_start();
	let (sign, digits) = match s {
		[b'-', rest @ ..] => (-1, rest),
		[b'+', rest @ ..] => (1, rest),
		_ => (1, s),
	};
	let n = digits
		.iter()
		.take_while(|c| c.is_ascii_digit())
		.fold(0i32, |n, c| n.wrapping_mul(10).wrapping_add(i32::from(c - b'0')));
	sign * n
}

/// Whether jq's test reader skips `line`: blank or a comment.
fn skipline(line: &str) -> bool {
	matches!(line.trim_start_matches([' ', '\t']).bytes().next(), None | Some(b'#' | b'\n'))
}

/// One run of jq's `run_jq_tests`.
struct Tests<'a> {
	fs:           &'a BlockingFs,
	session:      &'a Session,
	library_path: &'a [PathBuf],
	out:          &'a mut dyn Write,
}

impl Tests<'_> {
	/// Runs the tests of one file; `Some` is the status jq exits with.
	fn run_file(self, read: impl BufRead, mut skip: i32, mut take: i32) -> Option<i32> {
		let mut lines = TestLines { read, n: 0, limit: self.session.input.limit };
		let (mut tests, mut passed, mut invalid) = (0, 0, 0);
		let (mut must_fail, mut check_msg) = (false, false);
		let tests_to_skip = skip.max(0);
		let tests_to_take = take;
		// the last compile error, kept across tests like jq's `err_msg`
		let mut err_msg = String::new();
		let w = &mut *self.out;

		'tests: while let Some(line) = lines.next_line() {
			if skipline(&line) {
				continue;
			}
			if line == "%%FAIL\n" || line == "%%FAIL IGNORE MSG\n" {
				must_fail = true;
				check_msg = line == "%%FAIL\n";
				continue;
			}
			let prog = line.strip_suffix('\n').unwrap_or(&line);

			let mut fail = false;
			if skip > 0 {
				skip -= 1;
			} else {
				if skip == 0 {
					let _ = writeln!(w, "Skipped {tests_to_skip} tests");
					skip = -1;
				}
				if take > 0 {
					take -= 1;
				} else if take == 0 {
					let _ = writeln!(w, "Hit the number of tests limit ({tests_to_take}), breaking");
					break;
				}
				let mut pass = true;
				tests += 1;
				let _ = writeln!(w, "Test #{}: '{prog}' at line number {}", tests + tests_to_skip, lines.n);
				let vars = [String::from("ENV")];
				let limit = self.session.input.limit;
				let compiled = filter::parse_compile(
					self.fs,
					&PathBuf::new(),
					prog,
					&vars,
					self.library_path,
					limit,
					0,
				);

				if must_fail {
					match compiled {
						Ok(_) => {
							let _ = writeln!(w, "*** Test program compiled successfully, but should fail at line number {}: {prog}", lines.n);
							fail = true;
						},
						Err(reports) => {
							if let Some(last) = last_error(&compile_errors(&reports)) {
								err_msg = last;
							}
							let mut err_buf = &err_msg[..];
							while let Some(buf) = lines.next_line() {
								if skipline(&buf) {
									break;
								}
								if check_msg {
									let buf = buf.strip_suffix('\n').unwrap_or(&buf);
									if !err_buf.as_bytes().starts_with(buf.as_bytes()) {
										let shown = err_buf.split('\n').next().unwrap_or_default();
										let _ = writeln!(w, "*** Erroneous program failed with '{shown}', but expected '{buf}' at line number {}: {prog}", lines.n);
										fail = true;
										break;
									}
									err_buf = &err_buf[buf.len()..];
									err_buf = err_buf.strip_prefix('\n').unwrap_or(err_buf);
								}
							}
							if !fail {
								if check_msg && !err_buf.is_empty() {
									let shown = err_buf.split('\n').next().unwrap_or_default();
									let _ = writeln!(w, "*** Erroneous program failed with extra message '{shown}' at line {}: {prog}", lines.n);
									invalid += 1;
									pass = false;
								}
								must_fail = false;
								check_msg = false;
								passed += i32::from(pass);
								continue 'tests;
							}
						},
					}
				} else {
					match compiled {
						Err(reports) => {
							// jq's default error callback
							self.session.report(compile_errors(&reports).as_bytes());
							let _ = writeln!(w, "*** Test program failed to compile at line {}: {prog}", lines.n);
							fail = true;
						},
						Ok(mut program) => {
							let Some(buf) = lines.next_line() else {
								invalid += 1;
								break;
							};
							match jaq_json::read::parse_single(buf.as_bytes()) {
								Err(_) => {
									let _ = write!(w, "*** Input is invalid on line {}: {buf}\n", lines.n);
									fail = true;
								},
								Ok(input) => {
									let mut vals = vec![self.session.env.clone()];
									vals.append(&mut program.vals);
									let inputs = core::iter::once(Ok(input));
									filter::run(false, &program, &vals, self.session, inputs, || false, |outputs| {
										while let Some(buf) = lines.next_line() {
											if skipline(&buf) {
												break;
											}
											let Ok(expected) = jaq_json::read::parse_single(buf.as_bytes()) else {
												let _ = write!(w, "*** Expected result is invalid on line {}: {buf}\n", lines.n);
												fail = true;
												return ControlFlow::Break(());
											};
											match outputs.next() {
												Some(Ok(actual)) => {
													if expected != actual {
														let (e, a) = (dump(&expected), dump(&actual));
														let _ = writeln!(w, "*** Expected {e}, but got {a} for test at line number {}: {prog}", lines.n);
														pass = false;
													}
												},
												_ => {
													let _ = writeln!(w, "*** Insufficient results for test at line number {}: {prog}", lines.n);
													pass = false;
													break;
												},
											}
										}
										if pass && let Some(Ok(extra)) = outputs.next() {
											let _ = writeln!(w, "*** Superfluous result: {} for test at line number {}, {prog}", dump(&extra), lines.n);
											invalid += 1;
											pass = false;
										}
										ControlFlow::Break(())
									}, |_| ControlFlow::Break(()));
									if !fail {
										passed += i32::from(pass);
										continue 'tests;
									}
								},
							}
						},
					}
				}
			}
			if fail {
				invalid += 1;
			}
			// skip the rest of the test
			while let Some(buf) = lines.next_line() {
				if skipline(&buf) {
					break;
				}
			}
			must_fail = false;
			check_msg = false;
		}

		let total_skipped = if skip > 0 { tests_to_skip - skip } else { tests_to_skip };
		let _ = writeln!(w, "{passed} of {tests} tests passed ({invalid} malformed, {total_skipped} skipped)");
		if skip > 0 {
			let _ = writeln!(w, "WARN: skipped past the end of file, exiting with status 2");
			return Some(2);
		}
		(passed != tests).then_some(1)
	}
}

/// A test file's lines as jq's `fgets` reads them, newline included, and
/// how many were read.
struct TestLines<R> {
	read:  R,
	n:     u32,
	/// The input limit: one line is input held.
	limit: usize,
}

impl<R: BufRead> TestLines<R> {
	/// The next line; `None` at the end, or at a read error or a line past
	/// the limit, which end the tests.
	fn next_line(&mut self) -> Option<String> {
		let mut line = Vec::new();
		match crate::held::read_until(&mut self.read, b'\n', &mut line, self.limit) {
			Ok(0) | Err(_) => None,
			Ok(_) => {
				self.n += 1;
				Some(String::from_utf8_lossy(&line).into_owned())
			},
		}
	}
}

/// The last message of jq's compile error report that starts with
/// `jq: error`, without its final newline, as jq's `test_err_cb` keeps it.
fn last_error(report: &str) -> Option<String> {
	let mut starts: Vec<usize> = Vec::new();
	let mut offset = 0;
	for line in report.split_inclusive('\n') {
		if line.starts_with("jq: ") {
			starts.push(offset);
		}
		offset += line.len();
	}
	starts.push(report.len());
	starts
		.windows(2)
		.map(|w| &report[w[0]..w[1]])
		.filter(|msg| msg.starts_with("jq: error"))
		.last()
		.map(|msg| msg.strip_suffix('\n').unwrap_or(msg).to_owned())
}

#[cfg(test)]
mod tests {
	use std::{
		collections::HashMap,
		io,
		io::Write,
		path::PathBuf,
		sync::{atomic::Ordering, mpsc},
		thread,
		time::{Duration, Instant},
	};

	use clap::Parser as _;

	use super::{Jq, cli};
	use crate::host::{Host, Utility, run_util, run_util_limited};

	fn run_jq_in(
		cwd: PathBuf,
		env: HashMap<String, String>,
		args: &[&str],
		stdin: &str,
	) -> (i32, String, String) {
		let (mut host, capture) = Host::for_test("jq", stdin, cwd);
		for (key, value) in env {
			host.set_test_var(&key, &value);
		}
		let argv = std::iter::once("jq").chain(args.iter().copied());
		let parsed = Jq::try_parse_from(argv).expect("jq parses any argv");
		let code = parsed.run(&mut host);
		(code, capture.out(), capture.err())
	}

	fn run_jq(args: &[&str], stdin: &str) -> (i32, String, String) {
		let (code, capture) = run_util::<Jq>(args, stdin, ".");
		(code, capture.out(), capture.err())
	}

	fn run_jq_env(env: &[(&str, &str)], args: &[&str], stdin: &str) -> (i32, String, String) {
		let env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
		run_jq_in(PathBuf::from("."), env, args, stdin)
	}

	/// Records every write it receives, and fails each one when `fail` is set.
	#[derive(Default)]
	struct Writes {
		calls: Vec<Vec<u8>>,
		fail:  bool,
	}

	impl Write for Writes {
		fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
			self.calls.push(buf.to_vec());
			if self.fail { Err(io::Error::other("disk full")) } else { Ok(buf.len()) }
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}

	/// Runs jq with `out` as its standard output; returns jq's status and
	/// stderr.
	fn run_jq_into(out: &mut Writes, args: &[&str], stdin: &str) -> (i32, String) {
		run_jq_into_paced(out, args, stdin, false)
	}

	/// [`run_jq_into`], with its outputs batched ([`super::Paced`]) when
	/// `paced`.
	fn run_jq_into_paced(
		out: &mut Writes,
		args: &[&str],
		stdin: &str,
		paced: bool,
	) -> (i32, String) {
		let (mut host, capture) = Host::for_test("jq", stdin, ".");
		let argv = std::iter::once("jq").chain(args.iter().copied());
		let action = Jq::try_parse_from(argv).expect("parses").action(host.input_limit());
		let cli::Action::Run(cli) = action else {
			panic!("not a run");
		};
		let (ret, _) = {
			let session = super::Session::new(&host);
			let printer = super::output::Printer::new(cli.indent, cli.sort_keys, cli.ascii_output, None);
			let output = super::output::Output::new(&cli, printer);
			super::real_main(&cli, &mut host, out, &output, &session, paced)
		};
		(ret, capture.err())
	}

	/// [`run_jq`] in `cwd`, with the input limit `limit`
	/// ([`run_util_limited`]).
	fn run_jq_limited(
		cwd: impl Into<PathBuf>,
		args: &[&str],
		stdin: &str,
		limit: usize,
	) -> (i32, String, String) {
		let (code, capture) = run_util_limited::<Jq>(args, stdin, cwd, limit);
		(code, capture.out(), capture.err())
	}

	/// Contract: jq bounds the memory of each parsed input value, estimated
	/// per node (a fixed cost for each value and member, and the bytes of its
	/// strings, keys and numbers), not the length of its text: an input whose
	/// value takes more than the limit fails with the named error and a
	/// non-zero status, also when its text is far shorter, from standard
	/// input, a file operand or `--slurpfile`. A small value passes, and so
	/// does a stream of small values longer than the limit. The status is
	/// jq's for an input it cannot read, 2 (`JQ_ERROR_SYSTEM`, jq 1.7.1
	/// src/main.c:173): src/util.c:306-307 `if (ferror(state->current_input))`
	/// / `state->failures++`, then src/main.c:761-762 `ret = JQ_ERROR_SYSTEM`;
	/// `--slurpfile`: src/main.c:549-553 `Bad JSON in --%s` / `ret =
	/// JQ_ERROR_SYSTEM`; docs/content/manual/manual.yml:287-289 "exits with 2
	/// if there was any usage problem or system error".
	#[test]
	fn a_value_past_the_limit_fails_with_the_named_error() {
		// 151 bytes of text; about 5 KB as values.
		let nested = format!("[{}[]]", "[],".repeat(49));
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("in.json"), &nested).unwrap();
		let too_long = "input exceeds 4096 bytes, the most a read keeps";
		for (args, stdin, want) in [
			(&["-c", "length"][..], nested.as_str(), format!("jq: error: <stdin>: {too_long}\n")),
			(&["-c", "length", "in.json"], "", format!("jq: error: in.json: {too_long}\n")),
			(
				&["-n", "-c", "--slurpfile", "v", "in.json", "$v|length"],
				"",
				format!("jq: Bad JSON in --slurpfile v in.json: in.json: {too_long}\n"),
			),
		] {
			let (code, out, err) = run_jq_limited(dir.path(), args, stdin, 4096);
			assert_eq!((code, out.as_str(), err.as_str()), (2, "", want.as_str()), "{args:?}");
		}
		assert_eq!(
			run_jq_limited(".", &["-c", "length"], "[[],[]]", 4096),
			(0, "2\n".into(), String::new())
		);
		let stream = "[[],[]]\n".repeat(200);
		assert_eq!(
			run_jq_limited(".", &["-c", "length"], &stream, 4096),
			(0, "2\n".repeat(200), String::new())
		);
	}

	/// Contract: each held value counts at least its own size (its `Val`
	/// slot, with the room a growing `Vec` keeps, and what it owns), not
	/// only the bytes of its text: 4096 numbers `0`, 8 KiB of text, take
	/// more than 64 KiB as values, where one byte for each digit and the
	/// text count 12 KiB. Held together, slurped (`-s`) or kept in an array
	/// the filter builds (`[inputs]`, also inside a `try`), from standard
	/// input or a file operand, they fail with the named error, once, and
	/// jq's status 2 (cited at
	/// `a_value_past_the_limit_fails_with_the_named_error`; the reader,
	/// which counts what the array holds, refuses the next value first, so
	/// the error names the input); read one at a time, as the filter takes
	/// them or as `input` and `inputs` read them for a filter that keeps
	/// only a count, they pass. A slurp counts once when the reader has
	/// given it to the filter, as the value given: of 900 numbers,
	/// `-s '[., .[]] | length'`, an array that holds the slurp and its
	/// values, 58 KB together, passes.
	#[test]
	fn each_held_value_counts_its_slot() {
		let limit = 64 << 10;
		let numbers = "0\n".repeat(4096);
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("n"), &numbers).unwrap();
		let too_long = "input exceeds 65536 bytes, the most a read keeps\n";
		for (args, stdin, name) in [
			(&["-s", "length"][..], numbers.as_str(), "<stdin>: "),
			(&["-s", "length", "n"], "", "n: "),
			(&["-n", "[inputs] | length"], numbers.as_str(), "<stdin>: "),
			(&["-n", "[inputs] | length", "n"], "", "n: "),
			(&["-n", "try ([inputs] | length) catch \"caught\"", "n"], "", "n: "),
			(&["-c", "[., inputs] | length", "n"], "", "n: "),
		] {
			let (code, out, err) = run_jq_limited(dir.path(), args, stdin, limit);
			assert_eq!(
				(code, out.as_str(), err),
				(2, "", format!("jq: error: {name}{too_long}")),
				"{args:?}"
			);
		}
		for (args, stdin) in [(&["-c", "."][..], numbers.as_str()), (&["-c", ".", "n"], "")] {
			let got = run_jq_limited(dir.path(), args, stdin, limit);
			assert_eq!(got, (0, numbers.clone(), String::new()), "{args:?}");
		}
		for (args, stdin, want) in [
			(&["-n", "reduce inputs as $x (0; . + 1)"][..], numbers.as_str(), "4096\n"),
			(&["-n", "reduce inputs as $x (0; . + 1)", "n"], "", "4096\n"),
			(&["-n", "[limit(3; inputs)] | length", "n"], "", "3\n"),
		] {
			let (code, out, err) = run_jq_limited(dir.path(), args, stdin, limit);
			assert_eq!((code, out.as_str(), err.as_str()), (0, want, ""), "{args:?}");
		}
		let slurp = "0\n".repeat(900);
		let got = run_jq_limited(dir.path(), &["-s", "[., .[]] | length"], &slurp, limit);
		assert_eq!(got, (0, "901\n".into(), String::new()));
	}

	/// Contract: a sum of two arrays, by `+` or `+=`, counts before it is
	/// made (`read::Kept::sum`), and then while a value holds it. An array
	/// that `reduce` grows from 4096 numbers `0` (appended to, prepended to,
	/// or grown by `+=` in an object) fails past 64 KiB with the named error
	/// and jq's status 2, also inside a `try`, and so does a sum used as an
	/// index (`.[l + r]`, whose key jq builds before it looks it up); the
	/// same sums that stay under the limit pass, and so do numbers added. A
	/// sum that its left operand grows into counts only what it adds:
	/// `reduce range(1200) as $x ([]; . + [$x])`, 38 KB, passes.
	/// Before, `+` counted nothing, so `reduce inputs as $x ([]; . + [$x])`
	/// grew with no limit.
	#[test]
	fn a_sum_that_grows_past_the_limit_fails() {
		let limit = 64 << 10;
		let numbers = "0\n".repeat(4096);
		let want = "jq: error: input exceeds 65536 bytes, the most a read keeps\n";
		for args in [
			&["-n", "reduce inputs as $x ([]; . + [$x]) | length"][..],
			&["-n", "reduce inputs as $x ([]; [$x] + .) | length"],
			&["-n", "reduce inputs as $x ({a: []}; .a += [$x]) | .a | length"],
			&["-n", "try (reduce inputs as $x ([]; . + [$x]) | length) catch \"caught\""],
			&["-n", "[1] | .[[0] + [range(1500)]]"],
		] {
			let (code, out, err) = run_jq_limited(".", args, &numbers, limit);
			assert_eq!((code, out.as_str(), err.as_str()), (2, "", want), "{args:?}");
		}
		for (args, want) in [
			(&["-n", "[limit(100; inputs)] | reduce .[] as $x ([]; . + [$x]) | length"][..], "100\n"),
			(&["-n", "reduce inputs as $x (0; . + $x + 1)"], "4096\n"),
			(&["-n", "reduce range(1200) as $x ([]; . + [$x]) | length"], "1200\n"),
			(&["-n", "-c", "[1] | .[[0] + [range(500)]]"], "[]\n"),
		] {
			let (code, out, err) = run_jq_limited(".", args, &numbers, limit);
			assert_eq!((code, out.as_str(), err.as_str()), (0, want, ""), "{args:?}");
		}
	}

	/// Contract: what jq holds whole or by line fails past the input limit
	/// with the named error and jq's status 2, never read on past it: a file
	/// operand (held whole), the `-` operand, a `-f` program file,
	/// `--rawfile`, a module's source, a raw line (`-R`) and raw input
	/// slurped (`-R -s`); a `--run-tests` file past it fails to load (jq's
	/// `fopen:` message, status 1), and a line of `--run-tests` input past it
	/// ends the tests, as a read error does. Short raw lines that together
	/// pass a limit of 1 KiB pass it, one by one, and so does a short raw
	/// input slurped.
	#[test]
	fn whole_inputs_and_raw_lines_past_the_limit_fail_with_the_named_error() {
		let dir = tempfile::tempdir().unwrap();
		let long = "1 ".repeat(100);
		std::fs::write(dir.path().join("big"), &long).unwrap();
		std::fs::write(dir.path().join("prog"), format!(".{}", " ".repeat(199))).unwrap();
		std::fs::write(dir.path().join("m.jq"), format!("def f: 1;{}", " ".repeat(199))).unwrap();
		let too_long = "input exceeds 64 bytes, the most a read keeps";
		for (args, stdin, want) in [
			(&[".", "big"][..], "", format!("jq: error: big: {too_long}\n")),
			(&[".", "-"], long.as_str(), format!("jq: error: <stdin>: {too_long}\n")),
			(&["-n", "-f", "prog"], "", format!("jq: prog: {too_long}\n")),
			(
				&["-n", "--rawfile", "r", "big", "$r"],
				"",
				format!("jq: Bad JSON in --rawfile r big: big: {too_long}\n"),
			),
		] {
			let (code, out, err) = run_jq_limited(dir.path(), args, stdin, 64);
			assert_eq!((code, out.as_str(), err.as_str()), (2, "", want.as_str()), "{args:?}");
		}
		let (code, out, err) =
			run_jq_limited(dir.path(), &["-n", "-L", ".", "import \"m\" as m; m::f"], "", 64);
		assert_eq!((code, out.as_str()), (3, ""), "{err}");
		assert!(err.contains(too_long), "{err}");

		let line = format!("{}\n", "x".repeat(100));
		let short = "ab\n".repeat(100);
		let want = "jq: error: <stdin>: input exceeds 256 bytes, the most a read keeps\n";
		for (args, stdin) in [(&["-R", "."][..], line.as_str()), (&["-R", "-s", "."], short.as_str())]
		{
			let (code, out, err) = run_jq_limited(".", args, stdin, 256);
			assert_eq!((code, out.as_str(), err.as_str()), (2, "", want), "{args:?}");
		}
		// A line `ab` given with its record counts 260 bytes, past 256: its
		// part, 68, and the record's first room, 4 slots of 48 bytes
		// (`read::Kept`). So what passes runs at 1 KiB.
		assert_eq!(
			run_jq_limited(".", &["-R", "."], &short, 1 << 10),
			(0, "\"ab\"\n".repeat(100), String::new())
		);
		let (code, out, err) = run_jq_limited(".", &["-R", "-s", "."], &"ab\n".repeat(10), 1 << 10);
		assert_eq!((code, out, err), (0, format!("\"{}\"\n", "ab\\n".repeat(10)), String::new()));

		let meta = ["-n", "-L", ".", "\"m\" | modulemeta"];
		assert_eq!(run_jq_limited(dir.path(), &meta, "", 64), (0, "null\n".into(), String::new()));

		let tests = format!(".{}\n1\n1\n", " ".repeat(100));
		let (code, out, _) = run_jq_limited(".", &["--run-tests"], &tests, 64);
		assert!(code == 0 && out.contains("0 of 0 tests passed"), "{code}: {out}");
		let (code, out, err) = run_jq_limited(dir.path(), &["--run-tests", "big"], "", 64);
		assert_eq!((code, out, err), (1, String::new(), format!("fopen: {too_long}\n")));
		let (_, out, _) = run_jq_limited(".", &["--run-tests"], ".\n1\n1\n", 64);
		assert!(out.contains("1 of 1 tests passed"), "{out}");
	}

	/// Contract: a code module holds its text and the text it decodes to
	/// together, as `--rawfile` does. An invalid byte decodes to U+FFFD, 3
	/// bytes, so a module with 30,000 invalid bytes in a string, 30,011
	/// bytes on disk, fails to load at 64 KiB (it decodes to 90,011 bytes),
	/// and `modulemeta` of it gives null, as of a module past the limit. The
	/// same module with 30,000 `a` loads.
	#[test]
	fn a_module_counts_the_text_it_decodes_to() {
		let dir = tempfile::tempdir().unwrap();
		let module = |byte: u8| [&b"def f: \""[..], &[byte; 30_000], b"\";\n"].concat();
		std::fs::write(dir.path().join("bad.jq"), module(0xff)).unwrap();
		std::fs::write(dir.path().join("good.jq"), module(b'a')).unwrap();
		let run =
			|program: &str| run_jq_limited(dir.path(), &["-n", "-L", ".", program], "", 64 << 10);
		let control = run("include \"good\"; f | length");
		assert_eq!(control, (0, "30000\n".into(), String::new()), "control");
		let (code, out, err) = run("include \"bad\"; f | length");
		assert_eq!((code, out.as_str()), (3, ""), "{err}");
		assert!(err.contains("input exceeds 65536 bytes, the most a read keeps"), "{err}");
		assert_eq!(run("\"bad\" | modulemeta"), (0, "null\n".into(), String::new()));
	}

	/// Contract: a file operand's values, read in chunks with each chunk's
	/// values counted, are those of the same text on standard input, errors
	/// included: scalars, containers and strings with escapes, values with
	/// nothing between them (`1"a"[2]`, `1-2`), a BOM, and text that does
	/// not parse.
	#[test]
	fn a_file_operand_reads_as_standard_input_does() {
		let dir = tempfile::tempdir().unwrap();
		for text in [
			"1 [2,{\"a\":[3]}] \"s\\\"t\" null true 1.5e3 -0 123456789012345678901234567890\n",
			"1\"a\"[2]{\"b\":1}3",
			"1-2 3",
			"\u{feff}[1] 2",
			"[1, 2",
			"{\"a\" 1}",
			"1 2 ]",
		] {
			std::fs::write(dir.path().join("in.json"), text).unwrap();
			let from_stdin = run_jq_in(dir.path().into(), HashMap::new(), &["-c", "."], text);
			let from_file = run_jq_in(dir.path().into(), HashMap::new(), &["-c", ".", "in.json"], "");
			assert_eq!(from_file, from_stdin, "{text:?}");
		}
	}

	/// Contract: paced (off a terminal), outputs reach the shell's writer in
	/// batches, not one write each, and every byte arrives in order; what is
	/// pending is delivered before each read of standard input (so 40 KB
	/// read through 8 KiB reads arrive in several writes, under the batch's
	/// 64 KiB) and before each file operand is loaded. Not paced, each
	/// output is one write.
	#[test]
	fn paced_outputs_reach_the_writer_in_batches() {
		let numbers = "0\n".repeat(20_000);
		let mut out = Writes::default();
		assert_eq!(run_jq_into_paced(&mut out, &["-c", "."], &numbers, true), (0, String::new()));
		assert_eq!(out.calls.concat(), numbers.as_bytes());
		assert!((2..10).contains(&out.calls.len()), "{} writes", out.calls.len());

		let dir = tempfile::tempdir().unwrap();
		let (a, b) = (dir.path().join("a"), dir.path().join("b"));
		std::fs::write(&a, "0\n".repeat(10)).unwrap();
		std::fs::write(&b, "1\n".repeat(10)).unwrap();
		let (a, b) = (a.to_str().unwrap(), b.to_str().unwrap());
		let mut out = Writes::default();
		assert_eq!(run_jq_into_paced(&mut out, &["-c", ".", a, b], "", true), (0, String::new()));
		assert_eq!(out.calls, ["0\n".repeat(10).into_bytes(), "1\n".repeat(10).into_bytes()]);

		let mut out = Writes::default();
		assert_eq!(
			run_jq_into_paced(&mut out, &["-c", "."], &"0\n".repeat(100), false),
			(0, String::new())
		);
		assert_eq!(out.calls.len(), 100);
	}

	/// Records the size of each write the shell's standard output receives.
	struct WriteSizes(std::sync::Arc<std::sync::Mutex<Vec<usize>>>);

	impl io::Read for WriteSizes {
		fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
			Ok(0)
		}
	}

	impl Write for WriteSizes {
		fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
			self.0.lock().unwrap().push(buf.len());
			Ok(buf.len())
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}

	impl crate::openfile::Stream for WriteSizes {}

	/// Contract: `jq` as the shell runs it ([`Jq::run`]), with standard
	/// output off a terminal and not shared with standard error, batches its
	/// outputs ([`super::Paced`]): 100 outputs of `jq -c .` reach the
	/// shell's stream in far fewer writes than 100, every byte in order.
	/// With `--unbuffered` each output is one write, as jq's own
	/// `--unbuffered` flushes after each output.
	#[test]
	fn jq_off_a_terminal_batches_its_outputs() {
		let numbers = "0\n".repeat(100);
		for (args, batched) in [(&["-c", "."][..], true), (&["-c", "--unbuffered", "."][..], false)] {
			let (mut host, capture) = Host::for_test("jq", numbers.as_bytes(), ".");
			let sizes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
			host.set_test_stdout(crate::openfile::OpenFile::stream(Box::new(WriteSizes(
				std::sync::Arc::clone(&sizes),
			))));
			let argv = std::iter::once("jq").chain(args.iter().copied());
			let code = Jq::try_parse_from(argv).expect("parses").run(&mut host);
			assert_eq!((code, capture.err()), (0, String::new()), "{args:?}");
			let sizes = sizes.lock().unwrap();
			assert_eq!(sizes.iter().sum::<usize>(), numbers.len(), "{args:?}: {sizes:?}");
			if batched {
				assert!(sizes.len() < 10, "{args:?}: {} writes", sizes.len());
			} else {
				assert_eq!(sizes.len(), 100, "{args:?}");
			}
		}
	}

	/// Runs `jq args` in `cwd` as the shell runs an extra
	/// ([`crate::extras::run`]), with standard input `stdin` and the input
	/// limit `limit`, on a thread of its own; returns jq's status, stdout
	/// and stderr, or `None` when jq has not returned in 30 s (it waits on
	/// its input).
	#[cfg(unix)]
	fn run_jq_extra(
		cwd: &std::path::Path,
		args: &[&str],
		stdin: std::fs::File,
		limit: usize,
	) -> Option<(i32, String, String)> {
		use std::io::Read as _;

		use crate::extras::{Fd, Invocation};
		let (mut out, out_writer) = io::pipe().unwrap();
		let (mut err, err_writer) = io::pipe().unwrap();
		let argv = std::iter::once("jq")
			.chain(args.iter().copied())
			.map(Into::into)
			.collect();
		let mut invocation = Invocation::new(argv, cwd.to_path_buf(), omp_vfs::Fs::native());
		invocation.stdio = [Fd::File(stdin), Fd::from(out_writer), Fd::from(err_writer)];
		invocation.input_limit = limit;
		let (done, finished) = mpsc::channel();
		thread::spawn(move || {
			let runtime = tokio::runtime::Builder::new_current_thread()
				.enable_all()
				.build()
				.unwrap();
			let _ = done.send(runtime.block_on(crate::extras::run(invocation)));
		});
		let code = finished.recv_timeout(Duration::from_secs(30)).ok()?;
		crate::host::assert_kept_within("jq");
		let (mut stdout, mut stderr) = (String::new(), String::new());
		out.read_to_string(&mut stdout).unwrap();
		err.read_to_string(&mut stderr).unwrap();
		Some((code, stdout, stderr))
	}

	/// Contract: the input counts as held as jq's parser takes it, value by
	/// value, not chunk by chunk. A string of 9000 bytes, 18 KB as a value,
	/// fails at a 12 KiB limit with the named error and jq's status 2 (cited
	/// at `a_value_past_the_limit_fails_with_the_named_error`), also when the
	/// value before it, `0`, ends in the chunk the string starts in: the
	/// string's first bytes count for the string, not for `0`. And 1000
	/// numbers on one line, a chunk of 2000 bytes that takes 33 KB as values,
	/// pass: each is a value read one by one. Before, a chunk counted whole
	/// when it was read, and the count started anew at the next value: the
	/// string passed and the line of numbers failed.
	#[test]
	fn input_counts_as_the_parser_takes_each_value() {
		let limit = 12 << 10;
		let long = format!("0 \"{}\"\n", "x".repeat(9000));
		let want = "jq: error: <stdin>: input exceeds 12288 bytes, the most a read keeps\n";
		let got = run_jq_limited(".", &["-c", "."], &long, limit);
		assert_eq!(got, (2, "0\n".into(), want.into()));
		let zeros = format!("{}0\n", "0 ".repeat(999));
		let got = run_jq_limited(".", &["-c", "."], &zeros, limit);
		assert_eq!(got, (0, "0\n".repeat(1000), String::new()));
	}

	/// Contract: `+` of two arrays counts the sum before it is made, beside
	/// all else the run holds, its operands too: the left one grows into
	/// the sum, and the right one stays until the sum is made. At a 6 KiB
	/// limit `[range(100)] + [range(50)]`, 1.6 KB beside the sum of 4.8 KB,
	/// fails with the named error and jq's status 2, and `[range(100)] +
	/// [range(20)]` passes. The sum then counts while a value holds it: a
	/// sum of 151 numbers kept as `$s` does not fit beside an array of 100
	/// more, where each fits alone, and neither does an array `[f]` made of
	/// 150 numbers and kept. Before (v15), a sum and an array counted only
	/// themselves beside the values bound for the run: all three passed.
	#[test]
	fn an_array_sum_counts_before_it_is_made() {
		let run = |filter: &str| run_jq_limited(".", &["-n", filter], "", 6144);
		let sum = "([range(150)] + [range(1)])";
		let alone = format!("{sum} | length");
		let kept = format!("{sum} as $s | [range(100)] | length");
		let made = "[range(150)] as $s | [range(100)] | length";
		for (filter, want) in [
			("([range(100)] + [range(20)]) | length", "120\n"),
			(alone.as_str(), "151\n"),
			("[range(150)] | length", "150\n"),
			("[range(100)] | length", "100\n"),
		] {
			assert_eq!(run(filter), (0, want.into(), String::new()), "control {filter}");
		}
		let want = "jq: error: input exceeds 6144 bytes, the most a read keeps\n";
		let got = [run("([range(100)] + [range(50)]) | length"), run(&kept), run(made)];
		assert_eq!(got, [0; 3].map(|_| (2, String::new(), want.to_owned())));
	}

	/// Contract: an input the reader gave the filter counts while any value
	/// holds it, also an array that keeps it after the value it came in is
	/// gone (`read::Kept`). At a 64 KiB limit, `[inputs | (., select(type ==
	/// "null"))]` of 20 strings of 4096 bytes, which the comma holds while
	/// the array takes them, fails with the named error, at the reader's
	/// check of the next string, and jq's status 2; of 5 strings it passes.
	/// Before, a shared string counted only its handle, and 20 strings,
	/// 160 KB kept, passed.
	#[test]
	fn an_array_counts_the_values_it_keeps_whatever_shares_them() {
		let string = format!("\"{}\"\n", "x".repeat(4096));
		let filter = "[inputs | (., select(type == \"null\"))] | length";
		let want = "jq: error: <stdin>: input exceeds 65536 bytes, the most a read keeps\n";
		let got = run_jq_limited(".", &["-n", filter], &string.repeat(20), 64 << 10);
		assert_eq!(got, (2, String::new(), want.into()));
		let got = run_jq_limited(".", &["-n", filter], &string.repeat(5), 64 << 10);
		assert_eq!(got, (0, "5\n".into(), String::new()));
	}

	/// Contract: a part that several values hold counts once: `[..]` of 100
	/// nested arrays keeps the input and each array in it, which take no
	/// more memory than the input, and passes at a 64 KiB limit. Counted
	/// again for each value that reaches it, each array would count once
	/// more for each array around it, 480 KB in all.
	#[test]
	fn an_array_counts_a_part_its_values_share_once() {
		let nested = format!("{}{}", "[".repeat(100), "]".repeat(100));
		let got = run_jq_limited(".", &["[..] | length"], &nested, 64 << 10);
		assert_eq!(got, (0, "100\n".into(), String::new()));
	}

	/// Contract: `--rawfile` counts the text it decodes to, before it keeps
	/// it, beside the file's own bytes: each invalid byte becomes U+FFFD,
	/// three bytes, as jq's `jv_load_file` replaces it. At a 64 KiB limit,
	/// 24 KiB of `0xff`, 72 KiB decoded, fails with the named error and jq's
	/// status 2, and 10 KiB passes. Before, only the file's bytes counted.
	#[test]
	fn rawfile_counts_the_text_it_decodes_to() {
		let dir = tempfile::tempdir().unwrap();
		let args = ["-n", "--rawfile", "r", "f", "$r | length"];
		std::fs::write(dir.path().join("f"), vec![0xff_u8; 24 << 10]).unwrap();
		let want =
			"jq: Bad JSON in --rawfile r f: f: input exceeds 65536 bytes, the most a read keeps\n";
		assert_eq!(run_jq_limited(dir.path(), &args, "", 64 << 10), (2, String::new(), want.into()));
		std::fs::write(dir.path().join("f"), vec![0xff_u8; 10 << 10]).unwrap();
		assert_eq!(
			run_jq_limited(dir.path(), &args, "", 64 << 10),
			(0, "10240\n".into(), String::new())
		);
	}

	/// Contract: raw input (`-R`, `-R -s`) counts the text each chunk
	/// decodes to, before it is kept: at a 64 KiB limit, 16 KiB of `0xff`,
	/// 48 KiB decoded, fails with the named error and jq's status 2, and
	/// 8 KiB passes. Before, a chunk counted its own bytes.
	#[test]
	fn raw_input_counts_the_text_it_decodes_to() {
		let dir = tempfile::tempdir().unwrap();
		let want = "jq: error: f: input exceeds 65536 bytes, the most a read keeps\n";
		for args in [&["-R", "-s", "length", "f"][..], &["-R", "length", "f"]] {
			std::fs::write(dir.path().join("f"), vec![0xff_u8; 16 << 10]).unwrap();
			let got = run_jq_limited(dir.path(), args, "", 64 << 10);
			assert_eq!(got, (2, String::new(), want.into()), "{args:?}");
			std::fs::write(dir.path().join("f"), vec![0xff_u8; 8 << 10]).unwrap();
			let got = run_jq_limited(dir.path(), args, "", 64 << 10);
			assert_eq!(got, (0, "8192\n".into(), String::new()), "{args:?}");
		}
	}

	/// Contract: a JSON string counts the text it decodes to: at a 64 KiB
	/// limit, a string of 16 KiB of `0xff`, 48 KiB decoded, fails with the
	/// named error and jq's status 2, and one of 8 KiB passes. Before, a
	/// string counted each byte of its text once.
	#[test]
	fn a_json_string_counts_the_text_it_decodes_to() {
		let dir = tempfile::tempdir().unwrap();
		let string = |n: usize| {
			let mut text = vec![b'"'; n + 2];
			text[1..=n].fill(0xff);
			text
		};
		std::fs::write(dir.path().join("f"), string(16 << 10)).unwrap();
		let want = "jq: error: f: input exceeds 65536 bytes, the most a read keeps\n";
		let got = run_jq_limited(dir.path(), &["length", "f"], "", 64 << 10);
		assert_eq!(got, (2, String::new(), want.into()));
		std::fs::write(dir.path().join("f"), string(8 << 10)).unwrap();
		let got = run_jq_limited(dir.path(), &["length", "f"], "", 64 << 10);
		assert_eq!(got, (0, "8192\n".into(), String::new()));
	}

	/// Contract: a file operand loads within the room the input held before
	/// it leaves: `jq -R -s length a b` of 20 KiB and 60 KiB at a 64 KiB
	/// limit holds 40 KB of `a`'s text when it reaches `b`, so the load of
	/// `b` stops at 24 KiB and fails with the named error and jq's status 2.
	/// No output tells that bound from the input check after the load; the
	/// reader's check that an operand fits the room left
	/// (`held::keep_within`) does.
	#[test]
	fn an_operand_loads_within_the_room_the_input_left() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("a"), "a".repeat(20 << 10)).unwrap();
		std::fs::write(dir.path().join("b"), "b".repeat(60 << 10)).unwrap();
		let want = "jq: error: b: input exceeds 65536 bytes, the most a read keeps\n";
		let got = run_jq_limited(dir.path(), &["-R", "-s", "length", "a", "b"], "", 64 << 10);
		assert_eq!(got, (2, String::new(), want.into()));
	}

	/// Contract: an operand whose load passes the limit ends the run, as
	/// input past the limit in an operand does: `jq -n input big small` at a
	/// 64-byte limit fails with the named error for `big` and jq's status 2,
	/// and does not read `small`. Before, the error was reported and the
	/// run went on to `small` and printed `1`.
	#[test]
	fn an_operand_past_the_limit_ends_the_run() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("big"), "1 ".repeat(100)).unwrap();
		std::fs::write(dir.path().join("small"), "1").unwrap();
		let want = "jq: error: big: input exceeds 64 bytes, the most a read keeps\n";
		let got = run_jq_limited(dir.path(), &["-n", "input", "big", "small"], "", 64);
		assert_eq!(got, (2, String::new(), want.into()));
	}

	/// Contract: once a holder passes the limit, the run stops, also inside
	/// a `try`: a `catch` handler does not run, so its `input` opens no
	/// operand after the limit error and does not wait on an open, idle
	/// standard input (`-`). With `big` past a 64-byte limit, `try input
	/// catch input` does not open the operand `missing` after it, and `try
	/// ([range(600)] | length) catch input`, whose array passes the limit,
	/// does not open its operand `missing`: jq reports no failure to open
	/// it. The stop is jaq-core's check for a cancel at each filter node
	/// (`DataT::cancelled`), which sees [`read::Position::over`].
	#[test]
	fn a_catch_handler_reads_no_input_after_the_limit() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("big"), "1 ".repeat(100)).unwrap();
		let want = "jq: error: big: input exceeds 64 bytes, the most a read keeps\n";
		let args = ["-n", "try input catch input", "big", "missing"];
		assert_eq!(run_jq_limited(dir.path(), &args, "", 64), (2, String::new(), want.into()));
		let args = ["-n", "try ([range(600)] | length) catch input", "missing"];
		let want = "jq: error: input exceeds 64 bytes, the most a read keeps\n";
		assert_eq!(run_jq_limited(dir.path(), &args, "", 64), (2, String::new(), want.into()));
	}

	/// Contract: the values of named and positional arguments (`--arg`,
	/// `--argjson`, `--args`, `--jsonargs`) are held for the whole run, so
	/// each counts against the limit as the same value read as input does
	/// (`read::value_size`), with the ones before it. Past the limit jq fails
	/// with the named error, naming the option, and jq's status 2, before it
	/// runs the program. At a 64-byte limit an array of eight numbers or a
	/// string of 100 bytes does not fit, and at 1 KiB twenty short `--args`
	/// do not fit together, where one fits, and at 600 bytes two such arrays
	/// do not fit together, where one fits. A JSON text is checked against
	/// the room left before it is parsed, so one that does not fit is past
	/// the limit also when it would not parse (an unclosed array of 40
	/// numbers at 64 bytes). Before, they counted nothing:
	/// `--jsonargs '$ARGS.positional[0] | length' '[0,0,0,0,0,0,0,0]'` gave
	/// `8` and status 0.
	#[test]
	fn argument_values_count_against_the_limit() {
		let eight = "[0,0,0,0,0,0,0,0]";
		let long = "x".repeat(100);
		let unclosed = format!("[{}", "0,".repeat(40));
		let too_long = |what: &str, limit: usize| {
			format!("jq: {what}: input exceeds {limit} bytes, the most a read keeps\n")
		};
		for (args, want) in [
			(
				vec!["-n", "--jsonargs", "$ARGS.positional[0] | length", eight],
				too_long("--jsonargs", 64),
			),
			(vec!["-n", "--argjson", "a", eight, "$a | length"], too_long("--argjson a", 64)),
			(vec!["-n", "--arg", "a", long.as_str(), "$a | length"], too_long("--arg a", 64)),
			(vec!["-n", "--argjson", "a", unclosed.as_str(), "$a"], too_long("--argjson a", 64)),
		] {
			assert_eq!(run_jq_limited(".", &args, "", 64), (2, String::new(), want), "{args:?}");
		}
		let mut args = vec!["-n", "$ARGS.positional | length", "--args"];
		args.extend(std::iter::repeat_n("xxxxx", 20));
		let want = (2, String::new(), too_long("--args", 1024));
		assert_eq!(run_jq_limited(".", &args, "", 1024), want);
		assert_eq!(run_jq_limited(".", &args[..4], "", 1024), (0, "1\n".into(), String::new()));
		let args = ["-n", "--jsonargs", "$ARGS.positional | length", eight, eight];
		let want = (2, String::new(), too_long("--jsonargs", 600));
		assert_eq!(run_jq_limited(".", &args, "", 600), want);
		assert_eq!(run_jq_limited(".", &args[..4], "", 600), (0, "1\n".into(), String::new()));
		let args = ["-n", "--argjson", "a", eight, "$a | length"];
		assert_eq!(run_jq_limited(".", &args, "", 4096), (0, "8\n".into(), String::new()));
	}

	/// Contract: the run holds its bound values (arguments, the files of
	/// `--rawfile` and `--slurpfile`, data modules) for its whole length, so
	/// they count against one limit with all else it holds: each file loads
	/// within the room the values bound before it left, and the input, a
	/// file operand's load and the arrays the filter builds count beside
	/// them. At a 64 KiB limit a 24 KiB text file (48 KB as a string) and a
	/// file of 1200 numbers (38 KB as values) each fit alone, but two of them
	/// do not fit together (`--rawfile` twice, `--slurpfile` twice, two data
	/// modules, status 3 as for any module that does not load); beside the
	/// text file neither a slurp of 512 numbers, an array of 600 numbers nor
	/// a 20 KiB operand (`-R -s`) fits, nor beside a data module a slurp of
	/// 1000 numbers, where each fits alone. Before, each
	/// file loaded within the whole limit and the input counted from none.
	#[test]
	fn bound_values_and_the_input_share_one_limit() {
		let dir = tempfile::tempdir().unwrap();
		let text = "x".repeat(24 << 10);
		let numbers = "0 ".repeat(1200);
		for name in ["a.txt", "b.txt"] {
			std::fs::write(dir.path().join(name), &text).unwrap();
		}
		for name in ["a.json", "b.json", "d1.json", "d2.json"] {
			std::fs::write(dir.path().join(name), &numbers).unwrap();
		}
		std::fs::write(dir.path().join("f"), "f".repeat(20 << 10)).unwrap();
		let limit = 64 << 10;
		let too_long = "input exceeds 65536 bytes, the most a read keeps";
		let slurp = "0\n".repeat(512);
		let raw = ["--rawfile", "r", "a.txt"];
		let with_raw = |args: &[&'static str]| -> Vec<&'static str> {
			let (first, rest) = args.split_at(1);
			first.iter().chain(&raw).chain(rest).copied().collect()
		};
		for (args, stdin, want) in [
			(
				vec!["-n", "--rawfile", "a", "a.txt", "--rawfile", "b", "b.txt", "$a, $b | length"],
				"",
				format!("jq: Bad JSON in --rawfile b b.txt: b.txt: {too_long}\n"),
			),
			(
				vec!["-n", "--slurpfile", "a", "a.json", "--slurpfile", "b", "b.json", "$a, $b"],
				"",
				format!("jq: Bad JSON in --slurpfile b b.json: b.json: {too_long}\n"),
			),
			(with_raw(&["-s", "length"]), slurp.as_str(), format!("jq: error: <stdin>: {too_long}\n")),
			(with_raw(&["-n", "[range(600)] | length"]), "", format!("jq: error: {too_long}\n")),
			(with_raw(&["-R", "-s", "length", "f"]), "", format!("jq: error: f: {too_long}\n")),
		] {
			let got = run_jq_limited(dir.path(), &args, stdin, limit);
			assert_eq!(got, (2, String::new(), want), "{args:?}");
		}
		let data = "import \"d1\" as $a; import \"d2\" as $b; [$a, $b] | length";
		let (code, out, err) = run_jq_limited(dir.path(), &["-n", "-L", ".", data], "", limit);
		assert_eq!((code, out.as_str()), (3, ""), "{err}");
		assert!(err.contains(too_long), "{err}");
		let more = "0\n".repeat(1000);
		let args = ["-s", "-L", ".", "import \"d1\" as $a; length"];
		let want = format!("jq: error: <stdin>: {too_long}\n");
		assert_eq!(run_jq_limited(dir.path(), &args, &more, limit), (2, String::new(), want));
		let got = run_jq_limited(dir.path(), &["-s", "length"], &more, limit);
		assert_eq!(got, (0, "1000\n".into(), String::new()));
		for (args, stdin, want) in [
			(vec!["-n", "--rawfile", "a", "a.txt", "$a | length"], "", "24576\n"),
			(vec!["-n", "--slurpfile", "a", "a.json", "$a | length"], "", "1200\n"),
			(vec!["-n", "-L", ".", "import \"d1\" as $a; $a | length"], "", "1200\n"),
			(vec!["-s", "length"], slurp.as_str(), "512\n"),
			(vec!["-n", "[range(600)] | length"], "", "600\n"),
			(vec!["-R", "-s", "length", "f"], "", "20480\n"),
		] {
			let got = run_jq_limited(dir.path(), &args, stdin, limit);
			assert_eq!(got, (0, want.to_owned(), String::new()), "{args:?}");
		}
	}

	/// Contract: the input jq holds and the values its filter keeps share
	/// one limit, in both directions. At 64 KiB, `jq -n '[inputs] | length'`
	/// of a 48 KiB operand of 600 numbers `0`, padded with spaces, fails
	/// with the named error and jq's status 2: the operand's text is held
	/// while the array keeps the numbers' slots, 67 KB together; of 100
	/// numbers in the same 48 KiB it passes. So does `[range(100)]` beside
	/// that operand, where `[range(600)]`, which reads no more of it, fails
	/// at the filter's own check. And a 14 KiB string from the operand `g`,
	/// 28 KB as a value, that the filter keeps (`input as $x`) does not fit
	/// beside the same string read from `h`, nor beside a 40 KiB operand
	/// `h40` as it loads; only the reader's check that an operand fits the
	/// room left (`held::keep_within`) tells that load's refusal from the
	/// input check after it. Each fits once the filter keeps the other no
	/// more (`(input | length), (input | length)`), as three such strings
	/// read one by one from standard input fit (`length`). And the
	/// operand's text counts only until it is read to its end: `[inputs] as
	/// $a | [range(600)]` after all of `f100` passes. Before (review of v15,
	/// finding 1), the reader counted none of what the filter kept, and the
	/// filter none of what the reader held: all four refusals passed.
	#[test]
	fn the_held_operand_and_the_filter_share_one_limit() {
		let dir = tempfile::tempdir().unwrap();
		let operand = |count: usize| format!("{:<1$}", "0 ".repeat(count), 48 << 10);
		std::fs::write(dir.path().join("f600"), operand(600)).unwrap();
		std::fs::write(dir.path().join("f100"), operand(100)).unwrap();
		let text = format!("\"{}\"", "x".repeat(14 << 10));
		for name in ["g", "h"] {
			std::fs::write(dir.path().join(name), &text).unwrap();
		}
		std::fs::write(dir.path().join("h40"), format!("{:<1$}", "0", 40 << 10)).unwrap();
		let run = |args: &[&str]| run_jq_limited(dir.path(), args, "", 64 << 10);
		let collect = "[inputs] | length";
		assert_eq!(run(&["-n", collect, "f100"]), (0, "100\n".into(), String::new()));
		let built = |count: usize| format!("input as $x | [range({count})] | length");
		assert_eq!(run(&["-n", &built(100), "f100"]), (0, "100\n".into(), String::new()));
		let after = "[inputs] as $a | [range(600)] | length";
		assert_eq!(run(&["-n", after, "f100"]), (0, "600\n".into(), String::new()));
		let each = "(input | length), (input | length)";
		assert_eq!(run(&["-n", each, "g", "h"]), (0, "14336\n14336\n".into(), String::new()));
		assert_eq!(run(&["-n", each, "g", "h40"]), (0, "14336\n0\n".into(), String::new()));
		let three = format!("{text}\n").repeat(3);
		let got = run_jq_limited(dir.path(), &["length"], &three, 64 << 10);
		assert_eq!(got, (0, "14336\n".repeat(3), String::new()));
		let limit = "input exceeds 65536 bytes, the most a read keeps";
		let too_long = |name: &str| (2, String::new(), format!("jq: error: {name}: {limit}\n"));
		let kept = "input as $x | input | length + ($x | length)";
		let filter = (2, String::new(), format!("jq: error: {limit}\n"));
		let got = [
			run(&["-n", collect, "f600"]),
			run(&["-n", &built(600), "f100"]),
			run(&["-n", kept, "g", "h"]),
			run(&["-n", kept, "g", "h40"]),
		];
		assert_eq!(got, [too_long("f600"), filter, too_long("h"), too_long("h40")]);
	}

	/// Contract: `[$a]` adds one slot that refers to the 24 KiB string
	/// `--rawfile` bound, so the string counts once, as a bound value, and
	/// the array fits beside it at 64 KiB, as it does at 1 MiB. Before
	/// (review of v15, finding 3), the array counted the whole string a
	/// second time, and failed with the named error at 64 KiB.
	#[test]
	fn a_collected_bound_value_counts_once() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("a.txt"), "x".repeat(24 << 10)).unwrap();
		let args = ["-n", "--rawfile", "a", "a.txt", "[$a] | length"];
		let got = run_jq_limited(dir.path(), &args, "", 1 << 20);
		assert_eq!(got, (0, "1\n".into(), String::new()), "control at 1 MiB");
		let got = run_jq_limited(dir.path(), &args, "", 64 << 10);
		assert_eq!(got, (0, "1\n".into(), String::new()));
	}

	/// Contract: the record of the parts jq keeps (`read::Kept`) counts its
	/// own room. At 64 KiB, an input of 500 empty arrays kept as `$x` takes
	/// 47 KB by its parts and 20 KB in its record of 501 parts: the next
	/// input fails with the named error and jq's status 2. Of 250 arrays it
	/// passes. Before (v15), nothing counted an input the filter kept.
	#[test]
	fn the_record_of_the_kept_parts_counts_its_room() {
		let arrays = |count: usize| format!("[{}]\n0\n", vec!["[]"; count].join(","));
		let filter = "input as $x | input | $x | length";
		let run = |count| run_jq_limited(".", &["-n", filter], &arrays(count), 64 << 10);
		assert_eq!(run(250), (0, "250\n".into(), String::new()));
		let want = "jq: error: <stdin>: input exceeds 65536 bytes, the most a read keeps\n";
		assert_eq!(run(500), (2, String::new(), want.into()));
	}

	/// Contract: the `-` operand and a FIFO operand whose writer sends one
	/// byte past a 64-byte limit and keeps the pipe open end the run with
	/// the named error and jq's status 2 at that byte, before the end of
	/// their input, and `small` after them is not read.
	#[cfg(unix)]
	#[test]
	fn a_pipe_operand_past_the_limit_ends_the_run_before_its_end() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("small"), "1").unwrap();
		let past = format!("{}\n", "0 ".repeat(32));
		assert_eq!(past.len(), 65);
		let (reader, mut writer) = io::pipe().unwrap();
		writer.write_all(past.as_bytes()).unwrap();
		let stdin = std::fs::File::from(std::os::fd::OwnedFd::from(reader));
		let got = run_jq_extra(dir.path(), &["-n", "input", "-", "small"], stdin, 64);
		let want = "jq: error: <stdin>: input exceeds 64 bytes, the most a read keeps\n";
		assert_eq!(got, Some((2, String::new(), want.into())));
		drop(writer);

		let fifo = dir.path().join("fifo");
		let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
		// SAFETY: `name` is NUL-terminated and outlives the call.
		assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0, "mkfifo");
		// Held read-write, so jq's open does not wait and its read does.
		let mut writer = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open(&fifo)
			.unwrap();
		writer.write_all(past.as_bytes()).unwrap();
		let stdin = tempfile::tempfile().unwrap();
		let got = run_jq_extra(dir.path(), &["-n", "input", "fifo", "small"], stdin, 64);
		let want = "jq: error: fifo: input exceeds 64 bytes, the most a read keeps\n";
		assert_eq!(got, Some((2, String::new(), want.into())));
		drop(writer);
	}

	/// Contract: a key that `--stream` events share counts once. An object's
	/// key is in the path of each event under it, as one string that the
	/// parser's path and each event hold, and the record of the kept parts
	/// (`read::Kept`) takes a clone of it from each event. At a 64 KiB limit,
	/// `reduce inputs as $v (0; . + 1)` of an object whose one key is 4000
	/// bytes, over an array of 30 zeros (32 events, 8 KB for the key), prints
	/// 32. Keys the filter keeps still count, each once: `[inputs]` of an
	/// object with ten such keys, all different, fails with the named error
	/// and jq's status 2. Before (review of b546475d, finding 1), the key
	/// counted once for each event, 258 KB, and the first run failed too: the
	/// clones kept one another from being unique, so the record did not drop
	/// them when the events were gone.
	#[test]
	fn a_key_that_stream_events_share_counts_once() {
		let limit = 64 << 10;
		let members: Vec<_> = (0..10).map(|i| format!("\"{i}{}\":0", "k".repeat(3999))).collect();
		let distinct = format!("{{{}}}", members.join(","));
		let kept = ["--stream", "-n", "[inputs] | length"];
		let got = run_jq_limited(".", &kept, &distinct, limit);
		let want = "jq: error: <stdin>: input exceeds 65536 bytes, the most a read keeps\n";
		assert_eq!(got, (2, String::new(), want.into()), "control: keys the filter keeps");
		let zeros = vec!["0"; 30].join(",");
		let shared = format!("{{\"{}\":[{zeros}]}}", "k".repeat(4000));
		let count = "reduce inputs as $v (0; . + 1)";
		let got = run_jq_limited(".", &["--stream", "-n", count], &shared, limit);
		assert_eq!(got, (0, "32\n".into(), String::new()));
	}

	/// Contract: a JSON string counts its text as the parser holds it: each
	/// byte of the text, the backslash of an escape too, goes into the
	/// parser's token, whose buffer grows by doubling, and the string is
	/// decoded in that buffer. At a 64 KiB limit, `input | length` of a
	/// string of 30,000 escaped backslashes (`\\`, 60,000 bytes of text)
	/// fails with the named error and jq's status 2; of 15,000 it prints
	/// 15000. Before (review of b546475d, finding 2), the backslash that
	/// starts an escape counted nothing: the string counted 60 KB while the
	/// token kept 64 KiB of room beside a decoded copy of 60 KB, and the
	/// first run printed 30000.
	#[test]
	fn a_string_counts_the_token_its_text_takes() {
		let string = |count: usize| format!("\"{}\"\n", "\\\\".repeat(count));
		let run = |count| run_jq_limited(".", &["-n", "input | length"], &string(count), 64 << 10);
		assert_eq!(run(15_000), (0, "15000\n".into(), String::new()), "control");
		let want = "jq: error: <stdin>: input exceeds 65536 bytes, the most a read keeps\n";
		assert_eq!(run(30_000), (2, String::new(), want.into()));
	}

	/// Contract: a file operand's text counts by the buffer that holds it
	/// while it is read, its capacity, not its length
	/// ([`super::read::Position::beside`]): 48 KiB of text in a buffer of
	/// 64 KiB counts 64 KiB, which at a 64 KiB limit leaves no room for its
	/// first value. A load gives a buffer cut to its length, so a 48 KiB
	/// operand, `0` and spaces, leaves room at a 64 KiB limit for
	/// `[range(300)]` after its first value. Before (review of b546475d,
	/// finding 2), the reader counted the operand's length, and the load
	/// kept the room its last read reserved: a 48 KiB operand kept 64 KiB.
	#[test]
	fn an_operand_counts_the_buffer_that_holds_it() {
		let limit = 64 << 10;
		let text = format!("{:<1$}", "0", 48 << 10);
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f"), &text).unwrap();
		let args = ["-n", "input | [range(300)] | length", "f"];
		let got = run_jq_limited(dir.path(), &args, "", limit);
		assert_eq!(got, (0, "300\n".into(), String::new()), "control: the load keeps its length");
		let argv = ["jq", "-n", "input"];
		let cli::Action::Run(cli) = Jq::try_parse_from(argv).unwrap().action(limit) else {
			panic!("not a run");
		};
		let mut bytes = Vec::with_capacity(64 << 10);
		bytes.extend_from_slice(text.as_bytes());
		let capacity = bytes.capacity();
		let pos = super::read::Position::new(limit);
		let operand = (jaq_json::Val::from(String::from("f")), Ok(bytes));
		let mut vals = super::read::files(&cli, std::iter::once(operand), &pos);
		let first = vals.next().map(|read| read.map(drop).map_err(|e| e.to_string()));
		assert_eq!((pos.beside.get(), capacity), (64 << 10, 64 << 10));
		let too_long = "f: input exceeds 65536 bytes, the most a read keeps";
		assert_eq!(first, Some(Err(String::from(too_long))), "no room for the first value");
	}

	/// Contract: `--rawfile` and a code module decode invalid UTF-8 into their
	/// text alone, whose room stays within what the file leaves of the limit
	/// (`read::decoded_within`), so the file and the text hold no more than
	/// the limit. A file of 32,765 bytes that ends in three bytes 0xff
	/// decodes to 32,771 bytes, all the room it leaves at 64 KiB: the decode
	/// asks the allocator for no more than that room (`crate::alloc_count`).
	/// With one more byte 0xff in place of an `a` it is refused. Before
	/// (review of a2917fe4), the text's room could take one byte past the
	/// room, and each chunk was decoded into a buffer of its own beside the
	/// text: this decode asked for 40,964 bytes.
	#[test]
	fn a_decode_holds_the_file_and_its_text_within_the_limit() {
		let limit = 64 << 10;
		let room = 32_771_u64;
		let file = [vec![b'a'; 32_762], vec![0xff; 3]].concat();
		let before = crate::alloc_count::allocated();
		let text = super::read::decoded_within(file, limit).unwrap();
		let asked = crate::alloc_count::allocated() - before;
		assert_eq!(text.len(), 32_771);
		assert!(asked <= room, "the decode asked for {asked} bytes, the room is {room}");
		let past = [vec![b'a'; 32_761], vec![0xff; 4]].concat();
		assert!(super::read::decoded_within(past, limit).is_err(), "past the room");
	}

	/// Contract: an input counts with its record when the reader gives it to
	/// the filter, and is checked then. At a 64 KiB limit, an array of 500
	/// strings `"a"` counts 49 KB as the parser reads it and 73,640 bytes
	/// recorded: its parts, 49,064, and the record's room for 512 parts of
	/// 48 bytes, 24,576. So `input | length` fails with the named error and
	/// jq's status 2, where an array of 250 prints 250; and in a short
	/// operand `a`, with no newline at its end, `input as $a | input | $a |
	/// length` fails naming `a`, before the stream reaches the operand after
	/// it. Before (review of b546475d, finding 3), no check came after the
	/// record: the first printed 500, and the second failed at the load of
	/// the next operand, named after it.
	#[test]
	fn an_input_is_checked_with_its_record() {
		let limit = 64 << 10;
		let strings = |count: usize| format!("[{}]", vec!["\"a\""; count].join(","));
		let run = |count| {
			let input = format!("{}\n", strings(count));
			run_jq_limited(".", &["-n", "input | length"], &input, limit)
		};
		assert_eq!(run(250), (0, "250\n".into(), String::new()), "control");
		let limit_text = "input exceeds 65536 bytes, the most a read keeps";
		let too_long = |name: &str| (2, String::new(), format!("jq: error: {name}: {limit_text}\n"));
		assert_eq!(run(500), too_long("<stdin>"));
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("a"), strings(500)).unwrap();
		std::fs::write(dir.path().join("b"), "0").unwrap();
		let args = ["-n", "input as $a | input | $a | length", "a", "b"];
		assert_eq!(run_jq_limited(dir.path(), &args, "", limit), too_long("a"));
	}

	/// Contract: an operand is not opened once what the run holds is past
	/// the limit: the read fails before the open, so a FIFO operand with no
	/// writer does not make jq wait. At a 64 KiB limit, `input as $a | input
	/// | $a | length` of `a`, an array of 500 strings `"a"` with no newline at
	/// its end (73,640 bytes recorded, as in
	/// `an_input_is_checked_with_its_record`), and the FIFO `fifo` fails
	/// naming `a`, with jq's status 2, and jq does not open `fifo`: a write
	/// end that does not wait opens only once a reader has the FIFO open.
	/// Before (review of b546475d, finding 3), jq opened `fifo` and waited
	/// for a writer, then failed naming `fifo`.
	#[cfg(unix)]
	#[test]
	fn an_operand_after_the_limit_is_not_opened() {
		use std::{
			os::unix::fs::OpenOptionsExt as _,
			sync::{Arc, atomic::AtomicBool},
		};

		let dir = tempfile::tempdir().unwrap();
		let strings = format!("[{}]", vec!["\"a\""; 500].join(","));
		std::fs::write(dir.path().join("a"), strings).unwrap();
		let fifo = dir.path().join("fifo");
		let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
		// SAFETY: `name` is NUL-terminated and outlives the call.
		assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0, "mkfifo");
		let done = Arc::new(AtomicBool::new(false));
		let watcher = {
			let done = Arc::clone(&done);
			thread::spawn(move || {
				let mut open = std::fs::OpenOptions::new();
				open.write(true).custom_flags(libc::O_NONBLOCK);
				while !done.load(Ordering::Relaxed) {
					if let Ok(writer) = open.open(&fifo) {
						// Held until jq returns, so a reader that opened it
						// does not wait.
						while !done.load(Ordering::Relaxed) {
							thread::sleep(Duration::from_millis(10));
						}
						drop(writer);
						return true;
					}
					thread::sleep(Duration::from_millis(10));
				}
				false
			})
		};
		let stdin = tempfile::tempfile().unwrap();
		let args = ["-n", "input as $a | input | $a | length", "a", "fifo"];
		let got = run_jq_extra(dir.path(), &args, stdin, 64 << 10);
		done.store(true, Ordering::Relaxed);
		let opened = watcher.join().unwrap();
		let want = "jq: error: a: input exceeds 65536 bytes, the most a read keeps\n";
		assert_eq!((opened, got), (false, Some((2, String::new(), want.into()))));
	}

	/// Contract: an array that `[f]` or `+` makes counts with its record when
	/// the record takes it, and is checked then: the record's room doubles
	/// when it is full. At an 80 KiB limit, `$x`, an input of 511 empty
	/// arrays, counts 49,120 bytes by its parts and fills the record's room
	/// for 512 parts of 48 bytes, 24,576, so `[1]` doubles that room past
	/// the limit (98,368 in all): `input as $x | [1] | length` fails with
	/// the named error and jq's status 2, and so does `$l + $l` of `[1] as
	/// $l` beside 510 arrays. Of 255 and 254 arrays they print 1 and 2.
	/// Before, no check came after the record took the array, and both
	/// printed.
	#[test]
	fn an_array_is_checked_with_its_record() {
		let limit = 80 << 10;
		let arrays = |count: usize| format!("[{}]\n", vec!["[]"; count].join(","));
		let collect = "input as $x | [1] | length";
		let sum = "input as $x | [1] as $l | $l + $l | length";
		let run = |filter: &str, count| run_jq_limited(".", &["-n", filter], &arrays(count), limit);
		assert_eq!(run(collect, 255), (0, "1\n".into(), String::new()), "control");
		assert_eq!(run(sum, 254), (0, "2\n".into(), String::new()), "control");
		let want = "jq: error: input exceeds 81920 bytes, the most a read keeps\n";
		let got = [run(collect, 511), run(sum, 510)];
		assert_eq!(got, [0; 2].map(|_| (2, String::new(), want.to_owned())));
	}

	/// Contract: a JSON argument of white space alone counts nothing as
	/// input, so it passes the check of its text (`read::json_cost`), and jq
	/// refuses it as invalid without a copy of it: jq's message holds none.
	/// Of 1 MiB of spaces, `--argjson v` asks the allocator for less than
	/// half a MiB more than `--argjson v` of 1 MiB of `[`, which that check
	/// refuses before a parse (`crate::alloc_count`; both runs copy the
	/// argument as they read the command line, which the count must see).
	/// Before (review of b546475d), the parse built an error that held all
	/// of the text (`while parsing '...'`), and jq threw it away.
	#[test]
	fn a_blank_json_argument_is_refused_without_a_copy() {
		let size = 1 << 20;
		let run = |text: &str| {
			let before = crate::alloc_count::allocated();
			let got = run_jq_limited(".", &["-n", "--argjson", "v", text, "$v"], "", 64 << 10);
			(got, crate::alloc_count::allocated() - before)
		};
		let (got, brackets) = run(&"[".repeat(size));
		let too_long = "jq: --argjson v: input exceeds 65536 bytes, the most a read keeps\n";
		assert_eq!(got, (2, String::new(), too_long.into()), "control");
		let (got, spaces) = run(&" ".repeat(size));
		let invalid = "jq: invalid JSON text passed to --argjson\n";
		assert_eq!((got.0, got.1.as_str()), (2, ""));
		assert!(got.2.starts_with(invalid), "{}", got.2);
		let size = u64::try_from(size).unwrap();
		assert!(brackets >= size, "the count sees the argument's copy: {brackets}");
		assert!(spaces < brackets + size / 2, "spaces {spaces}, brackets {brackets}");
	}

	/// Contract: paced, no write to the shell's writer holds more than the
	/// batch's 64 KiB unless it is one output: the pending outputs go first
	/// when the next would take them past it, and an output of 64 KiB or
	/// more goes in a write of its own. Before, an output was appended
	/// before the batch's size was checked, and writes of 70 KB held two
	/// outputs.
	#[test]
	fn a_paced_write_holds_one_batch_or_one_output() {
		let mut out = Writes::default();
		let filter = "1, (\"x\" * 70000), 2, (\"y\" * 40000), (\"z\" * 30000)";
		assert_eq!(run_jq_into_paced(&mut out, &["-n", "-c", filter], "", true), (0, String::new()));
		let string = |c: &str, n: usize| format!("\"{}\"\n", c.repeat(n));
		let want = [
			"1\n".to_owned(),
			string("x", 70000),
			format!("2\n{}", string("y", 40000)),
			string("z", 30000),
		];
		assert_eq!(out.calls, want.map(String::into_bytes));
	}

	/// Contract: `--slurpfile` of a file of exactly 4096 bytes, jq's chunk,
	/// reads the number that ends it: 4095 spaces and `1` give `[1]`. Before,
	/// the parser was told more input followed the last chunk, and kept `1`
	/// as unfinished and dropped it.
	#[test]
	fn slurpfile_reads_a_number_that_ends_a_whole_chunk() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("f"), format!("{}1", " ".repeat(4095))).unwrap();
		let got =
			run_jq_limited(dir.path(), &["-n", "-c", "--slurpfile", "v", "f", "$v"], "", 1 << 20);
		assert_eq!(got, (0, "[1]\n".into(), String::new()));
	}

	#[test]
	fn identity_pretty_prints() {
		let (code, out, err) = run_jq(&["."], "{\"a\":1}");
		assert_eq!(code, 0);
		assert_eq!(out, "{\n  \"a\": 1\n}\n");
		assert_eq!(err, "");
	}

	#[test]
	fn compact_output() {
		let (code, out, _) = run_jq(&["-c", ".a"], "{\"a\":[1,2]}");
		assert_eq!(code, 0);
		assert_eq!(out, "[1,2]\n");
	}

	#[test]
	fn raw_output_strips_quotes() {
		let (code, out, _) = run_jq(&["-r", ".s"], "{\"s\":\"x y\"}");
		assert_eq!(code, 0);
		assert_eq!(out, "x y\n");

		let (code, out, _) = run_jq(&[".s"], "{\"s\":\"x y\"}");
		assert_eq!(code, 0);
		assert_eq!(out, "\"x y\"\n");
	}

	#[test]
	fn null_input_evaluates_filter() {
		let (code, out, _) = run_jq(&["-n", "1+2"], "");
		assert_eq!(code, 0);
		assert_eq!(out, "3\n");
	}

	#[test]
	fn cancellation_stops_a_filter_before_its_first_output() {
		let (mut host, capture) = Host::for_test("jq", "", ".");
		let cancel = host.cancel_flag_for_test();
		let stdout = capture.stdout_buffer();
		let (tx, rx) = mpsc::channel();
		let worker = thread::spawn(move || {
			let jq = Jq::try_parse_from([
				"jq", "-n", "--unbuffered", "0, ([range(0; 1000000000)] | length)",
			])
			.expect("valid filter");
			let code = jq.run(&mut host);
			tx.send((code, capture.out())).expect("test receiver");
		});
		let deadline = Instant::now() + Duration::from_secs(2);
		while stdout.lock().is_empty() && Instant::now() < deadline {
			thread::sleep(Duration::from_millis(5));
		}
		assert_eq!(&*stdout.lock(), b"0\n", "filter did not begin evaluation");
		cancel.store(true, Ordering::Relaxed);
		let (code, output) = rx.recv_timeout(Duration::from_secs(2)).expect("cancelled filter still running");
		worker.join().expect("jq worker");
		assert_eq!(code, 0);
		assert_eq!(output, "0\n", "cancelled filter must not publish a partial array length");
	}

	#[test]
	fn slurp_collects_documents() {
		let (code, out, _) = run_jq(&["-s", "length"], "{\"a\":1}\n{\"b\":2}\n");
		assert_eq!(code, 0);
		assert_eq!(out, "2\n");
	}

	#[test]
	fn named_args_bind_variables_first_one_winning() {
		let (code, out, _) = run_jq(&["-n", "--arg", "k", "v", "$k"], "");
		assert_eq!((code, out.as_str()), (0, "\"v\"\n"));

		let (code, out, _) = run_jq(&["-nc", "--argjson", "k", "[1,2]", "$k"], "");
		assert_eq!((code, out.as_str()), (0, "[1,2]\n"));

		let args = ["-nc", "--arg", "x", "1", "--arg", "x", "2", "--argjson", "y", "3", "--args", "[$x,$y,$ARGS]", "a"];
		let (code, out, _) = run_jq(&args, "");
		let expected = "[\"1\",3,{\"positional\":[\"a\"],\"named\":{\"x\":\"1\",\"y\":3}}]\n";
		assert_eq!((code, out.as_str()), (0, expected));

		let args = ["-nc", "--jsonargs", "$ARGS.positional", "1", "{\"a\":2}", "--args", "3", "--", "-4"];
		let (code, out, _) = run_jq(&args, "");
		assert_eq!((code, out.as_str()), (0, "[1,{\"a\":2},\"3\",\"-4\"]\n"));

		// `$ENV` and `$ARGS` keep their meaning; the names still appear in `$ARGS.named`
		let (code, out, _) = run_jq(&["-nc", "--arg", "ENV", "x", "--arg", "ARGS", "y", "[$ENV|type, $ARGS.named]"], "");
		assert_eq!((code, out.as_str()), (0, "[\"object\",{\"ENV\":\"x\",\"ARGS\":\"y\"}]\n"));
	}

	#[test]
	fn options_parse_like_jq() {
		// short options cluster; text that is not option-like is the program
		let (code, out, _) = run_jq(&["-nr", "\"a\""], "");
		assert_eq!((code, out.as_str()), (0, "a\n"));
		let (code, out, _) = run_jq(&["-1"], "[1]");
		assert_eq!((code, out.as_str()), (0, "-1\n"));
		let (code, out, _) = run_jq(&["-nr", "--", "-1"], "");
		assert_eq!((code, out.as_str()), (0, "-1\n"));
		// options after the program
		let (code, out, _) = run_jq(&[".a", "-c"], "{\"a\":[1]}");
		assert_eq!((code, out.as_str()), (0, "[1]\n"));
		// a later layout option wins
		let (code, out, _) = run_jq(&["-c", "--indent", "1", "."], "[1]");
		assert_eq!((code, out.as_str()), (0, "[\n 1\n]\n"));
		let (code, out, _) = run_jq(&["--tab", "-c", "."], "[1]");
		assert_eq!((code, out.as_str()), (0, "[1]\n"));
		let (code, out, _) = run_jq(&["--indent", "0", "."], "{\"a\":[1]}");
		assert_eq!((code, out.as_str()), (0, "{\n\"a\": [\n1\n]\n}\n"));
		let (code, out, _) = run_jq(&["--indent", "-1", "."], "[1]");
		assert_eq!((code, out.as_str()), (0, "[\n\t1\n]\n"));
		// accepted without effect
		let (code, out, _) = run_jq(&["-b", "-L", "/nowhere", "-L/nowhere", "-n", "1"], "");
		assert_eq!((code, out.as_str()), (0, "1\n"));
	}

	#[test]
	fn usage_errors_exit_2_with_jqs_messages() {
		const DIE: &str = "Use jq --help for help with command-line options,\nor see the jq manpage, or online docs at https://jqlang.org\n";
		for (args, message) in [
			(&["--bogus", "."][..], "jq: Unknown option --bogus\n"),
			(&["-nZ", "."], "jq: Unknown option -Z\n"),
			(&["-i", "."], "jq: Unknown option -i\n"),
			(&["--indent=2", "."], "jq: Unknown option --indent=2\n"),
			(&["--indent", "8", "."], "jq: --indent takes a number between -1 and 7\n"),
			(&["--indent", "3x", "."], "jq: --indent takes a number between -1 and 7\n"),
			(&["--indent"], "jq: --indent takes one parameter\n"),
			(&["-n", "--arg", "x"], "jq: --arg takes two parameters (e.g. --arg varname value)\n"),
			(&["-n", "--argjson", "x"], "jq: --argjson takes two parameters (e.g. --argjson varname text)\n"),
			(&["-n", "--slurpfile", "x"], "jq: --slurpfile takes two parameters (e.g. --slurpfile varname filename)\n"),
			(&["-n", "--rawfile", "x"], "jq: --rawfile takes two parameters (e.g. --rawfile varname filename)\n"),
			(&["-n", "--argjson", "x", "{", "$x"], "jq: invalid JSON text passed to --argjson\n"),
			(&["-n", "--jsonargs", ".", "{"], "jq: invalid JSON text passed to --jsonargs\n"),
			(&["-n", "-L"], "-L takes a parameter: (e.g. -L /search/path or -L/search/path)\n"),
		] {
			let (code, out, err) = run_jq(args, "");
			assert_eq!((code, out.as_str()), (2, ""), "{args:?}");
			assert_eq!(err, format!("{message}{DIE}"), "{args:?}");
		}
	}

	#[test]
	fn help_and_version_print_on_stdout() {
		let (code, out, err) = run_jq(&["--version"], "");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "jq-1.8.2\n", ""));
		let (code, out, _) = run_jq(&["-V", "--bogus"], "");
		assert_eq!((code, out.as_str()), (0, "jq-1.8.2\n"), "options take effect in order");

		let (code, out, err) = run_jq(&["-h"], "");
		assert_eq!((code, err.as_str()), (0, ""));
		assert!(out.starts_with("jq - commandline JSON processor [version 1.8.2]\n"), "{out}");
		assert!(out.ends_with("positional arguments are available as $ARGS.positional[].\n"), "{out}");

		let (code, out, _) = run_jq(&["--build-configuration"], "");
		assert_eq!((code, out), (0, format!("{}\n", super::BUILD_CONFIGURATION)));

		// without a program and with `-f`, nothing defaults to `.`
		let (code, out, err) = run_jq(&["-f"], "");
		assert_eq!((code, out.as_str()), (2, ""));
		assert!(err.ends_with("\nFor listing the command options, use jq --help.\n"), "{err}");
		// stdin is not a terminal here, so the program defaults to `.`
		let (code, out, _) = run_jq(&[], "1");
		assert_eq!((code, out.as_str()), (0, "1\n"));
	}

	#[test]
	fn exit_status_follows_jq() {
		for (args, input, status) in [
			(&["-e", "."][..], "true", 0),
			(&["-e", "."], "false", 1),
			(&["-e", "."], "null", 1),
			(&["-e", "."], "", 4),
			(&["-e", "."], "1 null", 1),
			(&["-e", "."], "null 1", 0),
			(&["-e", "select(.==1)"], "1 2", 0),
			(&["-e", ".+1"], "\"a\" 1", 0),
			(&["-e", ".+1"], "1 \"a\"", 5),
			(&["-ne", "false"], "", 1),
			(&["-ne", "empty"], "", 4),
			(&["-ner", "\"x\""], "", 0),
			(&["-e", "halt_error(-1)"], "1", 1),
			(&["halt_error(-1)"], "1", 0),
			(&["-n", "\"\" | halt_error(256)"], "", 0),
			(&["-n", "\"\" | halt_error(300)"], "", 44),
			(&[".+1"], "\"a\" 1", 0),
			(&[".+1"], "1 \"a\"", 5),
		] {
			let (code, ..) = run_jq(args, input);
			assert_eq!(code, status, "{args:?} on {input:?}");
		}
	}

	#[test]
	fn errors_name_the_input_position() {
		let (code, out, err) = run_jq(&[".a"], "1\n2\n");
		assert_eq!((code, out.as_str()), (5, ""));
		let lines: Vec<_> = err.lines().collect();
		assert_eq!(lines.len(), 2, "{err}");
		assert!(lines[0].starts_with("jq: error (at <stdin>:1): "), "{err}");
		assert!(lines[1].starts_with("jq: error (at <stdin>:2): "), "{err}");

		let (code, _, err) = run_jq(&[".a"], "1 2");
		assert_eq!(code, 5);
		assert!(err.lines().all(|l| l.starts_with("jq: error (at <stdin>:0): ")), "{err}");

		let (code, _, err) = run_jq(&["-n", "error(\"x\")"], "");
		assert_eq!((code, err.as_str()), (5, "jq: error (at <unknown>): x\n"));
		let (code, _, err) = run_jq(&["-n", "{a:1} | error"], "");
		assert_eq!((code, err.as_str()), (5, "jq: error (at <unknown>) (not a string): {\"a\":1}\n"));
		let (code, _, err) = run_jq(&["-n", "error(null)"], "");
		assert_eq!((code, err.as_str()), (5, "jq: error (at <unknown>) (not a string): null\n"));
		let (code, _, err) = run_jq(&["-n", "error(\"a\\u0000b\")"], "");
		assert_eq!((code, err.as_str()), (5, "jq: error (at <unknown>): a\n"), "printed up to NUL");
		let (_, _, err) = run_jq(&["-n", "input | error(\"x\")"], "1\n2\n");
		assert_eq!(err, "jq: error (at <stdin>:1): x\n");
	}

	#[test]
	fn compile_error_exits_3_with_diagnostic() {
		let (code, out, err) = run_jq(&["("], "null");
		assert_eq!(code, 3);
		assert_eq!(out, "", "compile error must not produce output");
		assert!(err.contains(" compile error"), "diagnostic on stderr: {err:?}");
	}

	#[test]
	fn indexing_null_yields_null_like_jq() {
		for (filter, input, expected) in [
			(".a.b", "{}", "null\n"),
			(".[0]", "null", "null\n"),
			(".a[0].b", "{}", "null\n"),
			("getpath([\"a\",\"b\"])", "{}", "null\n"),
			(".a.b // \"x\"", "{}", "\"x\"\n"),
			("has(\"a\")", "null", "false\n"),
		] {
			let (code, out, err) = run_jq(&["-c", filter], input);
			assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""), "{filter} on {input}");
		}
	}

	#[test]
	fn tabular_formats_render_scalar_fields() {
		let input = r#"[null,true,false,0,-12,1.5,9007199254740993,"","text"]"#;
		for (format, expected) in [
			("@csv", ",true,false,0,-12,1.5,9007199254740993,\"\",\"text\"\n"),
			("@tsv", "\ttrue\tfalse\t0\t-12\t1.5\t9007199254740993\t\ttext\n"),
		] {
			let (code, out, err) = run_jq(&["-r", format], input);
			assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""), "{format}");
		}
	}

	#[test]
	fn csv_quotes_strings_and_doubles_inner_quotes() {
		let input = r#"["a,\"b\"\r\n\\z","é"]"#;
		let (code, out, err) = run_jq(&["-r", "@csv"], input);
		assert_eq!((code, out.as_str(), err.as_str()), (0, "\"a,\"\"b\"\"\r\n\\z\",\"é\"\n", ""));
	}

	#[test]
	fn tsv_escapes_only_tab_newline_carriage_return_and_backslash() {
		let input = r#"["\t\n\r\\","literal\\t","a,\"b\"","é"]"#;
		let (code, out, err) = run_jq(&["-r", "@tsv"], input);
		let expected = "\\t\\n\\r\\\\\tliteral\\\\t\ta,\"b\"\té\n";
		assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""));
	}

	#[test]
	fn tabular_formats_accept_empty_rows() {
		for format in ["@csv", "@tsv"] {
			let (code, out, err) = run_jq(&["-r", format], "[]");
			assert_eq!((code, out.as_str(), err.as_str()), (0, "\n", ""), "{format}");
		}
	}

	#[test]
	fn tabular_formats_reject_nonarrays_and_nested_containers() {
		for format in ["@csv", "@tsv"] {
			for input in ["null", "true", "1", "\"text\"", "{}", "[[]]", "[{}]", "[1,[]]", "[1,{}]"] {
				let (code, out, err) = run_jq(&["-r", format], input);
				assert_eq!((code, out.as_str()), (5, ""), "{format} on {input}: {err}");
				assert!(err.starts_with("jq: error (at <stdin>:0): "), "{format} on {input}: {err}");
			}
		}
	}

	#[test]
	fn defines_jq_builtins_jaq_lacks() {
		let (code, out, err) = run_jq(&["-c", "[.[] | IN(2, 3)], IN(.[]; 5)"], "[1,2]");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "[false,true]\nfalse\n", ""));

		let (code, out, err) = run_jq(&["-r", "@csv, @tsv"], "[1,\"a\\\"b\\tc\",null,true]");
		assert_eq!((code, err.as_str()), (0, ""));
		assert_eq!(out, "1,\"a\"\"b\tc\",,true\n1\ta\"b\\tc\t\ttrue\n");

		// jq counts the line a value ends on, its newline included
		let input = "{\"a\":\n1}\n\n\n{\"b\":2}\n3";
		let (code, out, err) = run_jq(&["-c", "[input_line_number, input_filename]"], input);
		let expected = "[2,\"<stdin>\"]\n[5,\"<stdin>\"]\n[5,\"<stdin>\"]\n";
		assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""));

		let (code, out, _) = run_jq(&["-Rc", "[., input_line_number]"], "a\nb");
		assert_eq!((code, out.as_str()), (0, "[\"a\",1]\n[\"b\",1]\n"));

		// with `-n`, nothing is read until `input` asks
		let (code, out, _) = run_jq(&["-nc", "[input_filename], [input, input_filename]"], "1 2");
		assert_eq!((code, out.as_str()), (0, "[null]\n[1,\"<stdin>\"]\n"));
	}

	#[test]
	fn file_operands_form_one_input_stream() {
		let dir = tempfile::TempDir::new().expect("tempdir");
		std::fs::write(dir.path().join("a.json"), "{\"a\":1}\n{\"a\":2}\n").expect("write a");
		std::fs::write(dir.path().join("b.json"), "{\"b\":3}\n").expect("write b");
		let jq = |args: &[&str]| {
			let args = [args, &["a.json", "b.json"]].concat();
			run_jq_in(dir.path().to_path_buf(), HashMap::new(), &args, "")
		};

		// `-s` slurps every file into one array
		let (code, out, err) = jq(&["-c", "-s", "map(keys[0])"]);
		assert_eq!((code, out.as_str(), err.as_str()), (0, "[\"a\",\"a\",\"b\"]\n", ""));

		// `input` reads on into the next file
		let (code, out, _) = jq(&["-nc", "[inputs | input_filename]"]);
		assert_eq!((code, out.as_str()), (0, "[\"a.json\",\"a.json\",\"b.json\"]\n"));

		let (code, out, _) = jq(&["-c", "[input_filename, input_line_number]"]);
		assert_eq!((code, out.as_str()), (0, "[\"a.json\",1]\n[\"a.json\",2]\n[\"b.json\",1]\n"));

		let (code, out, _) = jq(&["-nsc", "[input_filename, input_line_number]"]);
		assert_eq!((code, out.as_str()), (0, "[null,0]\n"), "slurping waits for `input`");

		let (code, out, _) = jq(&["-Rs", "."]);
		let concatenated = "\"{\\\"a\\\":1}\\n{\\\"a\\\":2}\\n{\\\"b\\\":3}\\n\"\n";
		assert_eq!((code, out.as_str()), (0, concatenated));

		// `-` is stdin, named `<stdin>`
		let args = ["-c", "[., input_filename]", "-", "b.json"];
		let (code, out, _) = run_jq_in(dir.path().to_path_buf(), HashMap::new(), &args, "7\n");
		assert_eq!((code, out.as_str()), (0, "[7,\"<stdin>\"]\n[{\"b\":3},\"b.json\"]\n"));
	}

	#[test]
	fn unreadable_operand_is_reported_and_ends_the_run() {
		let dir = tempfile::TempDir::new().expect("tempdir");
		std::fs::write(dir.path().join("in.json"), "1 2").expect("write input");
		std::fs::create_dir(dir.path().join("dir")).expect("mkdir");
		let jq = |args: &[&str]| run_jq_in(dir.path().to_path_buf(), HashMap::new(), args, "");

		// like jq, the value read past the failure is still processed, then
		// the run stops
		let (code, out, err) = jq(&[".", "nope.json", "in.json", "in.json"]);
		assert_eq!((code, out.as_str()), (2, "1\n"));
		assert_eq!(err, "jq: error: Could not open file nope.json: No such file or directory\n");

		// one parser spans the operands, so `2` and the next file's `1` join
		let (code, out, err) = jq(&[".", "in.json", "dir", "in.json"]);
		assert_eq!((code, out.as_str(), err.as_str()), (2, "1\n21\n", "jq: error: Is a directory\n"));

		// operands are opened as the input stream reaches them
		let (code, out, err) = jq(&["halt", "in.json", "nope.json"]);
		assert_eq!((code, out.as_str(), err.as_str()), (0, "", ""));

		let (code, _, err) = jq(&["-n", "--rawfile", "n", "nope.json", "$n"]);
		let expected = "jq: Bad JSON in --rawfile n nope.json: Could not open nope.json: No such file or directory\n";
		assert_eq!((code, err.as_str()), (2, expected));
		let (code, _, err) = jq(&["-n", "--rawfile", "n", "dir", "$n"]);
		let expected = "jq: Bad JSON in --rawfile n dir: Could not open dir: It's a directory\n";
		assert_eq!((code, err.as_str()), (2, expected));
		let (code, _, err) = jq(&["-n", "--slurpfile", "n", "dir", "$n"]);
		let expected = "jq: Bad JSON in --slurpfile n dir: Could not open dir: It's a directory\n";
		assert_eq!((code, err.as_str()), (2, expected));

		std::fs::write(dir.path().join("bad.json"), "1 xyz").expect("write bad input");
		let (code, _, err) = jq(&["-n", "--slurpfile", "n", "bad.json", "$n"]);
		assert_eq!(code, 2);
		assert!(err.starts_with("jq: Bad JSON in --slurpfile n bad.json: "), "stderr: {err:?}");

		let (code, _, err) = jq(&["-f", "nope.jq"]);
		assert_eq!((code, err.as_str()), (2, "jq: Could not open nope.jq: No such file or directory\n"));
		// the program given before `-f` is still its file
		let (code, _, err) = jq(&["dir", "-f"]);
		assert_eq!((code, err.as_str()), (2, "jq: Could not open dir: It's a directory\n"));

		// a module or data file that is a directory fails to load as in jq
		// 1.8.2, whose linker reads both through `jv_load_file`
		std::fs::create_dir(dir.path().join("m.jq")).expect("mkdir");
		std::fs::create_dir(dir.path().join("m.json")).expect("mkdir");
		let lib = dir.path().to_str().expect("a UTF-8 temporary directory");
		// the module's path as jq names it: `realpath` on Unix, `_fullpath` on
		// Windows (no `\\?\` prefix, backslashes)
		let found = |name: &str| {
			if cfg!(windows) {
				format!("{lib}\\{name}")
			} else {
				std::fs::canonicalize(format!("{lib}/{name}")).expect("canonical path").display().to_string()
			}
		};
		let not_loaded = |path: &str, why: &str| {
			format!("jq: error loading data file {path}: Could not open {path}: {why}\n\njq: 1 compile error\n")
		};
		for (program, name) in [("import \"m\" as m; 1", "m.jq"), ("include \"m\"; 1", "m.jq"), ("import \"m\" as $m; $m", "m.json")] {
			let (code, out, err) = jq(&["-n", "-L", lib, program]);
			let expected = not_loaded(&found(name), "It's a directory");
			assert_eq!((code, out.as_str(), err.as_str()), (3, "", expected.as_str()), "{program}");
		}
		// one the caller may not read reads "Permission denied" (root reads it)
		#[cfg(unix)]
		if unsafe { libc::geteuid() } != 0 {
			use std::os::unix::fs::PermissionsExt;
			for name in ["p.jq", "p.json"] {
				std::fs::write(dir.path().join(name), "1\n").expect("write module");
				std::fs::set_permissions(dir.path().join(name), std::fs::Permissions::from_mode(0)).expect("chmod");
			}
			for (program, name) in [("include \"p\"; 1", "p.jq"), ("import \"p\" as $p; $p", "p.json")] {
				let (code, out, err) = jq(&["-n", "-L", lib, program]);
				let expected = not_loaded(&found(name), "Permission denied");
				assert_eq!((code, out.as_str(), err.as_str()), (3, "", expected.as_str()), "{program}");
			}
		}

		// the linker reads a module as `jv_load_file` does, invalid UTF-8
		// replaced, and so does `modulemeta`
		std::fs::write(dir.path().join("u.jq"), b"module {a: 1};\ndef f: \"\xff\";\n").expect("write module");
		let (code, out, err) = jq(&["-nc", "-L", lib, "include \"u\"; f | explode"]);
		assert_eq!((code, out.as_str(), err.as_str()), (0, "[65533]\n", ""));
		let (code, out, err) = jq(&["-nc", "-L", lib, "\"u\" | modulemeta"]);
		assert_eq!((code, out.as_str(), err.as_str()), (0, "{\"a\":1,\"deps\":[],\"defs\":[\"f/0\"]}\n", ""));
	}

	/// Removes the backup and restore privileges from the process token, so an
	/// access check honours a directory's DACL. With the backup privilege
	/// enabled (Git Bash enables it for an administrator, as on the Windows
	/// runners, and every child inherits it) an open with
	/// `FILE_FLAG_BACKUP_SEMANTICS`, which is how the VFS opens a directory,
	/// passes any DACL, as root lists any directory on Unix. nextest runs each
	/// test in a process of its own. `windows-sys` declares the token calls
	/// under its `Win32_Security` feature, which this crate does not enable.
	#[cfg(windows)]
	fn remove_backup_privileges() {
		use windows_sys::{
			Win32::{
				Foundation::{CloseHandle, HANDLE, LUID},
				System::Threading::GetCurrentProcess,
			},
			core::BOOL,
		};

		/// `TOKEN_PRIVILEGES` with one privilege.
		#[repr(C)]
		struct TokenPrivileges {
			count:      u32,
			luid:       LUID,
			attributes: u32,
		}
		#[link(name = "advapi32")]
		unsafe extern "system" {
			fn OpenProcessToken(process: HANDLE, access: u32, token: *mut HANDLE) -> BOOL;
			fn LookupPrivilegeValueW(system: *const u16, name: *const u16, luid: *mut LUID) -> BOOL;
			fn AdjustTokenPrivileges(
				token: HANDLE,
				disable_all: BOOL,
				state: *const TokenPrivileges,
				length: u32,
				previous: *mut TokenPrivileges,
				returned: *mut u32,
			) -> BOOL;
		}
		const TOKEN_ADJUST_PRIVILEGES: u32 = 0x0020;
		const SE_PRIVILEGE_REMOVED: u32 = 0x0004;

		let mut token: HANDLE = std::ptr::null_mut();
		// SAFETY: `token` is a valid out pointer; the pseudo handle needs no close.
		let opened = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token) };
		assert_ne!(opened, 0, "OpenProcessToken: {}", io::Error::last_os_error());
		for name in ["SeBackupPrivilege", "SeRestorePrivilege"] {
			let name: Vec<u16> = name.encode_utf16().chain([0]).collect();
			let mut luid = LUID::default();
			// SAFETY: `name` is NUL-terminated and outlives the call; `luid` is a
			// valid out pointer.
			let found = unsafe { LookupPrivilegeValueW(std::ptr::null(), name.as_ptr(), &mut luid) };
			assert_ne!(found, 0, "LookupPrivilegeValueW: {}", io::Error::last_os_error());
			let state = TokenPrivileges { count: 1, luid, attributes: SE_PRIVILEGE_REMOVED };
			// SAFETY: `token` was opened with TOKEN_ADJUST_PRIVILEGES and `state`
			// outlives the call; no previous state is asked for. A token without
			// the privilege succeeds with ERROR_NOT_ALL_ASSIGNED, as wanted.
			let adjusted = unsafe {
				AdjustTokenPrivileges(token, 0, &state, 0, std::ptr::null_mut(), std::ptr::null_mut())
			};
			assert_ne!(adjusted, 0, "AdjustTokenPrivileges: {}", io::Error::last_os_error());
		}
		// SAFETY: `token` is an open handle this function owns.
		unsafe { CloseHandle(token) };
	}

	#[cfg(windows)]
	#[test]
	fn a_directory_the_caller_may_not_list_reads_permission_denied() {
		// On Unix jq opens a file to read (`fopen` for an operand, `open` in
		// `jv_load_file`), which fails with EACCES for a directory the caller
		// may not list, so jq 1.7 reads "Permission denied" there, not "It's a
		// directory". `icacls` denies everyone the listing.
		use std::os::windows::fs::OpenOptionsExt;

		use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY};
		remove_backup_privileges();
		let dir = tempfile::TempDir::new().expect("tempdir");
		let d = dir.path().join("dir");
		std::fs::create_dir(&d).expect("mkdir");
		let icacls = |args: &[&str]| {
			let out = std::process::Command::new("icacls").arg(&d).args(args).output().expect("icacls");
			assert!(out.status.success(), "icacls {args:?}: {out:?}");
		};
		icacls(&["/deny", "*S-1-1-0:(RD)"]);
		// The control: a listing open of `dir`, as the VFS makes one, fails.
		let listing = std::fs::OpenOptions::new()
			.access_mode(FILE_LIST_DIRECTORY)
			.custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
			.open(&d)
			.map(drop);
		let mut rows = Vec::new();
		for (args, expected) in [
			(&[".", "dir"][..], "jq: error: Could not open file dir: Permission denied\n"),
			(&["-n", "--rawfile", "n", "dir", "$n"], "jq: Bad JSON in --rawfile n dir: Could not open dir: Permission denied\n"),
			(&["-n", "--slurpfile", "n", "dir", "$n"], "jq: Bad JSON in --slurpfile n dir: Could not open dir: Permission denied\n"),
			(&["dir", "-f"], "jq: Could not open dir: Permission denied\n"),
		] {
			let (code, out, err) = run_jq_in(dir.path().to_path_buf(), HashMap::new(), args, "");
			rows.push((args, (code, out, err), expected));
		}
		// Give the listing back first, so the temporary directory can go.
		icacls(&["/remove:d", "*S-1-1-0"]);
		assert!(listing.is_err(), "the denial left dir listable: {listing:?}");
		for (args, (code, out, err), expected) in rows {
			assert_eq!((code, out.as_str(), err.as_str()), (2, "", expected), "{args:?}");
		}
	}

	#[test]
	fn colors_follow_jq_escapes() {
		let (code, out, _) = run_jq(&["-C", "."], "{\"a\":[1,\"x\",null,true,{}]}");
		let expected = "\x1b[1;39m{\x1b[0m\n  \x1b[1;34m\"a\"\x1b[0m\x1b[1;39m:\x1b[0m \x1b[1;39m[\x1b[0m\n    \x1b[0;39m1\x1b[0m\x1b[1;39m,\x1b[0m\n    \x1b[0;32m\"x\"\x1b[0m\x1b[1;39m,\x1b[0m\n    \x1b[0;90mnull\x1b[0m\x1b[1;39m,\x1b[0m\n    \x1b[0;39mtrue\x1b[0m\x1b[1;39m,\x1b[0m\n    \x1b[1;39m{}\x1b[0m\n  \x1b[1;39m]\x1b[0m\n\x1b[1;39m}\x1b[0m\n";
		assert_eq!((code, out.as_str()), (0, expected));

		let (code, out, _) = run_jq(&["-Cc", "."], "{\"a\":[1,\"x\",null,false,[]]}");
		let expected = "\x1b[1;39m{\x1b[0m\x1b[1;34m\"a\"\x1b[0m\x1b[1;39m:\x1b[0m\x1b[1;39m[\x1b[0m\x1b[0;39m1\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;32m\"x\"\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;90mnull\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39mfalse\x1b[0m\x1b[1;39m,\x1b[0m\x1b[1;39m[]\x1b[0m\x1b[1;39m]\x1b[0m\x1b[1;39m}\x1b[0m\n";
		assert_eq!((code, out.as_str()), (0, expected));

		// `JQ_COLORS` overrides the first colors, `-S` and `-a` apply too
		let env = [("JQ_COLORS", "4;31:1:2:3:4:5:6:7;1")];
		let (code, out, err) = run_jq_env(&env, &["-CSac", "."], "{\"b\":null,\"a\":\"é\"}");
		let expected = "\x1b[6m{\x1b[0m\x1b[7;1m\"a\"\x1b[0m\x1b[6m:\x1b[0m\x1b[4m\"\\u00e9\"\x1b[0m\x1b[6m,\x1b[0m\x1b[7;1m\"b\"\x1b[0m\x1b[6m:\x1b[0m\x1b[4;31mnull\x1b[0m\x1b[6m}\x1b[0m\n";
		assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""));

		let (code, out, err) = run_jq_env(&[("JQ_COLORS", "1;31:x")], &["-Cc", "null"], "1");
		assert_eq!((code, out.as_str()), (0, "\x1b[0;90mnull\x1b[0m\n"), "defaults kept");
		assert_eq!(err, "Failed to set $JQ_COLORS\n");

		// `NO_COLOR` only disables the terminal default; `-M` wins over `-C`
		let (_, out, _) = run_jq_env(&[("NO_COLOR", "1")], &["-C", "null"], "1");
		assert_eq!(out, "\x1b[0;90mnull\x1b[0m\n");
		let (_, out, _) = run_jq(&["-C", "-M", "null"], "1");
		assert_eq!(out, "null\n");
	}

	#[test]
	fn jq_colors_parse_like_jq_set_colors() {
		for (spec, expected) in [
			("0:1:2:3:4:5:6:7:8:9", "\x1b[5m[\x1b[0m\x1b[0mnull\x1b[0m\x1b[5m,\x1b[0m\x1b[1mfalse\x1b[0m\x1b[5m,\x1b[0m\x1b[2mtrue\x1b[0m\x1b[5m,\x1b[0m\x1b[3m1\x1b[0m\x1b[5m,\x1b[0m\x1b[4m\"s\"\x1b[0m\x1b[5m,\x1b[0m\x1b[6m{\x1b[0m\x1b[7m\"k\"\x1b[0m\x1b[6m:\x1b[0m\x1b[6m{}\x1b[0m\x1b[6m}\x1b[0m\x1b[5m]\x1b[0m\n"),
			("1;31:", "\x1b[1;39m[\x1b[0m\x1b[1;31mnull\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39mfalse\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39mtrue\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39m1\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;32m\"s\"\x1b[0m\x1b[1;39m,\x1b[0m\x1b[1;39m{\x1b[0m\x1b[1;34m\"k\"\x1b[0m\x1b[1;39m:\x1b[0m\x1b[1;39m{}\x1b[0m\x1b[1;39m}\x1b[0m\x1b[1;39m]\x1b[0m\n"),
			(":", "\x1b[1;39m[\x1b[0m\x1b[mnull\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39mfalse\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39mtrue\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39m1\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;32m\"s\"\x1b[0m\x1b[1;39m,\x1b[0m\x1b[1;39m{\x1b[0m\x1b[1;34m\"k\"\x1b[0m\x1b[1;39m:\x1b[0m\x1b[1;39m{}\x1b[0m\x1b[1;39m}\x1b[0m\x1b[1;39m]\x1b[0m\n"),
			("1::2", "\x1b[1;39m[\x1b[0m\x1b[1mnull\x1b[0m\x1b[1;39m,\x1b[0m\x1b[mfalse\x1b[0m\x1b[1;39m,\x1b[0m\x1b[2mtrue\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;39m1\x1b[0m\x1b[1;39m,\x1b[0m\x1b[0;32m\"s\"\x1b[0m\x1b[1;39m,\x1b[0m\x1b[1;39m{\x1b[0m\x1b[1;34m\"k\"\x1b[0m\x1b[1;39m:\x1b[0m\x1b[1;39m{}\x1b[0m\x1b[1;39m}\x1b[0m\x1b[1;39m]\x1b[0m\n"),
			("4;35:::::::1;32", "\x1b[m[\x1b[0m\x1b[4;35mnull\x1b[0m\x1b[m,\x1b[0m\x1b[mfalse\x1b[0m\x1b[m,\x1b[0m\x1b[mtrue\x1b[0m\x1b[m,\x1b[0m\x1b[m1\x1b[0m\x1b[m,\x1b[0m\x1b[m\"s\"\x1b[0m\x1b[m,\x1b[0m\x1b[m{\x1b[0m\x1b[1;32m\"k\"\x1b[0m\x1b[m:\x1b[0m\x1b[m{}\x1b[0m\x1b[m}\x1b[0m\x1b[m]\x1b[0m\n"),
			("1:2:3:4:5:6:7:8x", "\x1b[6m[\x1b[0m\x1b[1mnull\x1b[0m\x1b[6m,\x1b[0m\x1b[2mfalse\x1b[0m\x1b[6m,\x1b[0m\x1b[3mtrue\x1b[0m\x1b[6m,\x1b[0m\x1b[4m1\x1b[0m\x1b[6m,\x1b[0m\x1b[5m\"s\"\x1b[0m\x1b[6m,\x1b[0m\x1b[7m{\x1b[0m\x1b[8m\"k\"\x1b[0m\x1b[7m:\x1b[0m\x1b[7m{}\x1b[0m\x1b[7m}\x1b[0m\x1b[6m]\x1b[0m\n"),
		] {
			let (code, out, err) = run_jq_env(&[("JQ_COLORS", spec)], &["-Cc", "."], "[null,false,true,1,\"s\",{\"k\":{}}]");
			assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""), "{spec}");
		}
	}

	#[test]
	fn sort_keys_and_ascii_output() {
		let (code, out, _) = run_jq(&["-Sa", "."], "{\"b\":2,\"a\":\"é\\u0001\",\"B\":{\"y\":1,\"x\":0}}");
		let expected = "{\n  \"B\": {\n    \"x\": 0,\n    \"y\": 1\n  },\n  \"a\": \"\\u00e9\\u0001\",\n  \"b\": 2\n}\n";
		assert_eq!((code, out.as_str()), (0, expected));
		let (_, out, _) = run_jq(&["-a", "."], "\"\\ud83d\\ude00\\u007f\"");
		assert_eq!(out, "\"\\ud83d\\ude00\\u007f\"\n");
		let (_, out, _) = run_jq(&["-ra", "."], "\"é\"");
		assert_eq!(out, "\"\\u00e9\"\n", "`-a` dumps raw strings as JSON");
	}

	#[test]
	fn raw_output_variants() {
		let (code, out, _) = run_jq(&["--raw-output0", ".[]"], "[\"a\",1]");
		assert_eq!((code, out.as_str()), (0, "a\x001\x00"));
		let (code, out, err) = run_jq(&["--raw-output0", ".[]"], "[\"a\",\"b\\u0000c\",\"d\"]");
		assert_eq!((code, out.as_str()), (5, "a\x00"));
		assert_eq!(err, "jq: error (at <stdin>:0): Cannot dump a string containing NUL with --raw-output0 option\n");
		let (code, out, _) = run_jq(&["-n", "--seq", "1, \"x\""], "");
		assert_eq!((code, out.as_str()), (0, "\x1e1\n\x1e\"x\"\n"));
		let (code, out, _) = run_jq(&["-nr", "--seq", "1, \"x\""], "");
		assert_eq!((code, out.as_str()), (0, "\x1e1\nx\n"));
	}

	#[test]
	fn relative_file_operand_resolves_against_scope_cwd() {
		let dir = tempfile::TempDir::new().expect("tempdir");
		std::fs::write(dir.path().join("in.json"), "{\"a\":[1,2]}").expect("write input");
		// relative operand: must resolve against ScopeIo.cwd, not the process cwd
		let (code, out, err) =
			run_jq_in(dir.path().to_path_buf(), HashMap::new(), &["-c", ".a", "in.json"], "");
		assert_eq!(code, 0, "stderr: {err:?}");
		assert_eq!(out, "[1,2]\n");
	}

	/// Truncating an input file after jq loaded it must not fault the host
	/// process; the loaded bytes stay readable.
	#[test]
	fn input_file_truncated_after_load_stays_readable() {
		let dir = tempfile::TempDir::new().expect("tempdir");
		let path = dir.path().join("in.json");
		let json = format!("[{}]", vec!["1"; 8192].join(","));
		std::fs::write(&path, &json).expect("write input");
		let fs = omp_vfs::BlockingFs::native();
		let loaded = super::read::load_file(&fs, &path, crate::held::DEFAULT_LIMIT).expect("load");
		std::fs::File::options()
			.write(true)
			.open(&path)
			.and_then(|file| file.set_len(0))
			.expect("truncate input");
		assert_eq!(&loaded[..], json.as_bytes());
	}

	#[test]
	fn error_in_one_input_does_not_stop_the_rest() {
		// like jq, report it and go on; the exit status follows the last input
		let (code, out, err) = run_jq(&[". + 1"], "1 \"a\" 2");
		assert_eq!((code, out.as_str()), (0, "2\n3\n"));
		assert!(err.starts_with("jq: error (at <stdin>:0): ") && err.lines().count() == 1, "{err}");

		let (code, out, _) = run_jq(&[". + 1"], "1 2 \"a\"");
		assert_eq!((code, out.as_str()), (5, "2\n3\n"));

		// also when the error is raised while printing
		let (code, out, err) = run_jq(&["-c", "{(.): 1}"], "\"a\" 1 \"b\"");
		assert_eq!((code, out.as_str()), (0, "{\"a\":1}\n{\"b\":1}\n"));
		assert!(err.starts_with("jq: error (at <stdin>:0): ") && err.lines().count() == 1, "{err}");

		// a failed write ends the run
		let mut out = Writes { fail: true, ..Writes::default() };
		let (code, err) = run_jq_into(&mut out, &["."], "1 2 3");
		assert_eq!(code, 2);
		assert_eq!(out.calls, [b"1\n"]);
		assert_eq!(err, "jq: error: writing output failed: disk full\n");
	}

	#[test]
	fn printer_writes_each_value_at_once() {
		let mut out = Writes::default();
		assert_eq!(run_jq_into(&mut out, &["."], "{\"a\":[1,\"x\"]} 2"), (0, String::new()));
		let pretty: &[u8] = b"{\n  \"a\": [\n    1,\n    \"x\"\n  ]\n}\n";
		assert_eq!(out.calls, [pretty, b"2\n"]);
	}

	#[test]
	fn invalid_trailing_json_on_stdin_fails() {
		let (code, out, err) = run_jq(&["-c", "."], "{\"a\":1} xyz");
		assert_eq!(code, 5);
		assert_eq!(out, "{\"a\":1}\n", "valid leading document is still emitted");
		assert!(err.starts_with("jq: parse error: "), "stderr diagnostic: {err:?}");
	}

	#[test]
	fn env_var_and_dollar_env_read_scope_environment() {
		let env = HashMap::from([("FOO".to_string(), "bar".to_string())]);
		let (code, out, _) = run_jq_in(PathBuf::from("."), env, &["-n", "$ENV.FOO, env.FOO"], "");
		assert_eq!(code, 0);
		assert_eq!(out, "\"bar\"\n\"bar\"\n", "$ENV and env read the shell env");
	}

	/// Each of these recursed past the shell's 2 MiB stack and killed the host
	/// process (jq's own test suite runs the first). Bounds follow jq's
	/// `MAX_PARSING_DEPTH` and `MAX_PRINT_DEPTH` (jq#3413).
	#[test]
	fn deep_nesting_round_trips_up_to_jq_limits() {
		// `nest(n)` is n + 1 arrays deep
		let nest = |n: usize| format!("reduce range({n}) as $_ ([]; [.])");

		let filter = format!("{} | tojson | fromjson | flatten", nest(9999));
		let (code, out, err) = run_jq(&["-nc", &filter], "");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "[]\n", ""), "10000 deep round-trips");

		let filter = format!("{} | tojson | try fromjson catch \"rejected\"", nest(10000));
		let (_, out, _) = run_jq(&["-n", &filter], "");
		assert_eq!(out, "\"rejected\"\n", "10001 deep does not parse");

		let deeper = format!("{}{}", "[".repeat(10_001), "]".repeat(10_001));
		let (code, out, err) = run_jq(&["length"], &deeper);
		assert_ne!(code, 0);
		assert_eq!(out, "");
		assert!(err.contains("Exceeds depth limit for parsing"), "input too deep: {err:?}");

		let filter = format!("{} | tojson | contains(\"[<skipped: too deep>]\")", nest(10001));
		let (_, out, _) = run_jq(&["-n", &filter], "");
		assert_eq!(out, "true\n", "tojson cuts below 10001 levels");

		let (code, out, _) = run_jq(&["-nc", &nest(10001)], "");
		assert_eq!(code, 0);
		let printed = format!("{}<skipped: too deep>{}\n", "[".repeat(10_001), "]".repeat(10_001));
		assert!(out == printed, "printer cuts likewise");
	}

	#[test]
	fn unbounded_recursion_fails_instead_of_overflowing() {
		let (code, out, err) = run_jq(&["-n", "def f: 1 + f; f"], "");
		assert_eq!((code, out.as_str()), (5, ""));
		assert_eq!(err, "jq: error (at <unknown>): filter recursion too deep\n");

		let (code, out, _) = run_jq(&["-n", "def f: 1 + f; try f catch \"caught\", 2"], "");
		assert_eq!((code, out.as_str()), (0, "\"caught\"\n2\n"), "catchable, and the run goes on");
	}
	/// A non-tail recursive `def` keeps its caller pending at every level
	/// (unlike a tail call, which jaq trampolines on the heap), so its depth
	/// follows the input's nesting and the value case must return the right
	/// value. Unbounded recursion of the same shape must still be rejected
	/// instead of overflowing the host stack.
	#[test]
	fn non_tail_def_recursion_walks_a_deep_value() {
		let nest = |n: usize| format!("reduce range({n}) as $_ ([]; [.])");
		let depth = "def depth: if type == \"array\" then 1 + ([.[] | depth] | add // 0) else 0 end";
		let filter = format!("{depth}; {} | depth", nest(2000));
		let (code, out, err) = run_jq(&["-nc", &filter], "");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "2001\n", ""), "2001 nested arrays");

		let (code, out, err) = run_jq(&["-n", "def f: [f]; f"], "");
		assert_eq!((code, out.as_str()), (5, ""), "no base case still fails");
		assert_eq!(err, "jq: error (at <unknown>): filter recursion too deep\n");
	}

	#[test]
	fn halt_returns_instead_of_killing_process() {
		let (code, out, err) = run_jq(&["-n", "1, halt, 2"], "");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "1\n", ""), "nothing after halt");
		let (code, out, _) = run_jq(&["halt"], "1 2");
		assert_eq!((code, out.as_str()), (0, ""), "no more inputs either");
	}

	#[test]
	fn halt_error_prints_message_and_exit_code() {
		let (code, out, err) = run_jq(&["-n", "\"bye\\n\" | halt_error(3)"], "");
		assert_eq!((code, out.as_str(), err.as_str()), (3, "", "bye\n"), "string printed raw");

		let (code, _, err) = run_jq(&["-n", "{\"a\":1} | halt_error"], "");
		assert_eq!((code, err.as_str()), (5, "{\"a\":1}\n"), "anything else as JSON");

		let (code, _, err) = run_jq(&["-n", "null | halt_error(1)"], "");
		assert_eq!((code, err.as_str()), (1, ""), "null prints nothing");

		let (code, _, err) = run_jq(&["-n", "\"msg\" | halt_error(\"x\")"], "");
		assert_eq!(code, 5);
		assert!(err.starts_with("jq: error (at <unknown>): "), "nothing printed: {err:?}");
	}

	#[test]
	fn stderr_filter_writes_to_scope_stderr() {
		let (code, out, err) = run_jq(&["-n", "\"msg\" | stderr | length"], "");
		assert_eq!(code, 0);
		assert_eq!(out, "3\n", "stderr is an identity filter");
		assert_eq!(err, "msg", "raw string on stderr, no newline");
	}

	#[test]
	fn debug_filter_writes_to_scope_stderr() {
		let (code, out, err) = run_jq(&["-nc", "[1,2] | debug"], "");
		assert_eq!(code, 0);
		assert_eq!(out, "[1,2]\n");
		assert_eq!(err, "[\"DEBUG:\",[1,2]]\n");

		let (code, out, err) = run_jq(&["-nc", "0 | debug(1, 2)"], "");
		assert_eq!(code, 0);
		assert_eq!(out, "0\n", "the input passes through once");
		assert_eq!(err, "[\"DEBUG:\",1]\n[\"DEBUG:\",2]\n");
	}

	#[test]
	fn rawfile_and_slurpfile_resolve_against_scope_cwd() {
		let dir = tempfile::TempDir::new().expect("tempdir");
		std::fs::write(dir.path().join("raw.txt"), "hi").expect("write raw");
		std::fs::write(dir.path().join("vals.json"), "1 2").expect("write vals");
		let (code, out, err) = run_jq_in(
			dir.path().to_path_buf(),
			HashMap::new(),
			&["-nc", "--rawfile", "r", "raw.txt", "--slurpfile", "v", "vals.json", "$r, $v"],
			"",
		);
		assert_eq!(code, 0, "stderr: {err:?}");
		assert_eq!(out, "\"hi\"\n[1,2]\n");
	}

	#[test]
	fn from_file_reads_filter_relative_to_scope_cwd() {
		let dir = tempfile::TempDir::new().expect("tempdir");
		std::fs::write(dir.path().join("f.jq"), ".a + 1").expect("write filter");
		let (code, out, err) =
			run_jq_in(dir.path().to_path_buf(), HashMap::new(), &["-f", "f.jq"], "{\"a\":1}");
		assert_eq!(code, 0, "stderr: {err:?}");
		assert_eq!(out, "2\n");
	}

	#[test]
	fn join_output_omits_newlines() {
		let (code, out, _) = run_jq(&["-j", ".[]"], "[\"a\",\"b\",1]");
		assert_eq!(code, 0);
		assert_eq!(out, "ab1");
	}

	#[test]
	fn unbuffered_flag_is_accepted() {
		let (code, out, err) = run_jq(&["--unbuffered", "-c", ".[]"], "[1,{\"a\":2}]");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "1\n{\"a\":2}\n", ""));
	}

	#[test]
	fn run_tests_reports_like_jq() {
		let dir = tempfile::TempDir::new().expect("tempdir");
		let tests = "# comment\n.a\n{\"a\":1}\n1\n\n.[]\n[1,2]\n1\n3\n\n%%FAIL IGNORE MSG\n1 +\nwhatever\n\n%%FAIL IGNORE MSG\n1\nx\n\n.[0]\n1\n2\n\n1,2\nnull\n1\n\n.\n{\n1\n";
		std::fs::write(dir.path().join("t.test"), tests).expect("write tests");
		std::fs::write(dir.path().join("ok.test"), ".\n1\n1\n").expect("write tests");
		let jq = |args: &[&str]| run_jq_in(dir.path().to_path_buf(), HashMap::new(), args, "");

		let (code, out, err) = jq(&["--run-tests", "t.test"]);
		let expected = "Test #1: '.a' at line number 2
Test #2: '.[]' at line number 6
*** Expected 3, but got 2 for test at line number 9: .[]
Test #3: '1 +' at line number 12
Test #4: '1' at line number 16
*** Test program compiled successfully, but should fail at line number 16: 1
Test #5: '.[0]' at line number 19
*** Insufficient results for test at line number 21: .[0]
Test #6: '1,2' at line number 23
*** Superfluous result: 2 for test at line number 26, 1,2
Test #7: '.' at line number 27
*** Input is invalid on line 28: {

2 of 7 tests passed (3 malformed, 0 skipped)
";
		assert_eq!((code, out.as_str(), err.as_str()), (1, expected, ""));

		let (code, out, _) = jq(&["--run-tests", "ok.test"]);
		let expected = format!("Test #1: '.' at line number 1\n1 of 1 tests passed (0 malformed, 0 skipped)\n{}", super::TESTSUITE_EPILOGUE);
		assert_eq!((code, out), (0, expected));

		let (code, out, _) = jq(&["--run-tests", "--skip", "1", "--take", "1", "t.test"]);
		let expected = "Skipped 1 tests\nTest #2: '.[]' at line number 6\n*** Expected 3, but got 2 for test at line number 9: .[]\nHit the number of tests limit (1), breaking\n0 of 1 tests passed (0 malformed, 1 skipped)\n";
		assert_eq!((code, out.as_str()), (1, expected));

		let (code, out, _) = jq(&["--run-tests", "--skip", "5", "ok.test"]);
		let expected = "0 of 0 tests passed (0 malformed, 1 skipped)\nWARN: skipped past the end of file, exiting with status 2\n";
		assert_eq!((code, out.as_str()), (2, expected));

		let (code, out, err) = jq(&["--run-tests", "nope.test"]);
		assert_eq!((code, out.as_str(), err.as_str()), (1, "", "fopen: No such file or directory\n"));
	}

	/// Deep filter recursion runs on a deliberately small native stack, because
	/// the pull driver keeps evaluation nesting on the heap. Unbounded recursion
	/// is rejected by the driver's logical depth limit, not by the stack.
	#[test]
	fn deep_recursion_runs_on_a_small_stack() {
		let nest = |n: usize| format!("reduce range({n}) as $_ ([]; [.])");
		let run = |filter: String| {
			thread::Builder::new()
				.stack_size(2 << 20)
				.spawn(move || run_jq(&["-nc", &filter], ""))
				.expect("spawn")
				.join()
				.expect("join")
		};

		let depth = "def depth: if type == \"array\" then 1 + ([.[] | depth] | add // 0) else 0 end";
		let (code, out, err) = run(format!("{depth}; {} | depth", nest(2000)));
		assert_eq!((code, out.as_str(), err.as_str()), (0, "2001\n", ""), "2001 nested arrays");

		let (code, out, err) = run(format!("{} | flatten", nest(9999)));
		assert_eq!((code, out.as_str(), err.as_str()), (0, "[]\n", ""), "10000-deep flatten");

		let (code, out, err) = run("def f: 1 + f; f".to_string());
		assert_eq!((code, out.as_str(), err.as_str()), (5, "", "jq: error (at <unknown>): filter recursion too deep\n"));
	}

	/// Contract: jq records each array and object of an input it gives the
	/// filter (`read::Kept`), and an input of 10000 nested arrays, jq's
	/// parsing depth, still frees without recursion: `length` of it runs on
	/// a 2 MiB stack. A record that made the arrays free by recursion, one
	/// call each, overflowed that stack.
	#[test]
	fn a_deep_input_frees_on_a_small_stack() {
		let input = format!("{}{}", "[".repeat(10_000), "]".repeat(10_000));
		assert_eq!(on_jq_stack(2 << 20, "length", input), (0, "1\n".into(), String::new()));
	}

	/// Contract: `sub` and `gsub` give jq's outputs and errors: captures,
	/// named or not (only named ones reach the replacement as `.`), empty
	/// matches, the flags `g`, `i` and `x`, a replacement that reads `.`,
	/// has no output (the input then passes unchanged) or several (one
	/// result for each, built from the matches that have it), or is not a
	/// string, characters of more than one byte, and an input with no
	/// match, and a bad regex. Each expected output is that of jq 1.7 (/usr/bin/jq, the jq on
	/// the machine that wrote this row); this builtin gave the same before
	/// `sub` was rewritten, when it ran jq 1.8.2's definition.
	#[test]
	fn sub_and_gsub_give_jqs_outputs() {
		for (input, filter, want) in [
			(r#""abcabc""#, r#"sub("b"; "X")"#, r#""aXcabc""#),
			(r#""abcabc""#, r#"gsub("b"; "X")"#, r#""aXcaXc""#),
			(r#""abcabc""#, r#"gsub("b"; "X"; "g")"#, r#""aXcaXc""#),
			(r#""foo bar""#, r#"gsub("(?<w>\\w+)"; "<\(.w)>")"#, r#""<foo> <bar>""#),
			(r#""foo bar""#, r#"sub("(?<w>\\w+)"; "<\(.w)>")"#, r#""<foo> bar""#),
			(r#""ab""#, r#"gsub("(a)(b)"; "X")"#, r#""X""#),
			(r#""ab""#, r#"gsub("(a)(?<n>b)"; "[\(.n)]")"#, r#""[b]""#),
			(r#""abc""#, r#"gsub(""; "-")"#, r#""-a-b-c-""#),
			(r#""abc""#, r#"gsub("x*"; "-")"#, r#""-a-b-c-""#),
			(r#""abc""#, r#"sub(""; "-")"#, r#""-abc""#),
			(r#""aAa""#, r#"gsub("a"; "b"; "i")"#, r#""bbb""#),
			(r#""aAa""#, r#"sub("A"; "b"; "i")"#, r#""bAa""#),
			(r#""abc""#, r#"gsub("a b # comment"; "X"; "x")"#, r#""Xc""#),
			(r#""a1b22""#, r#"gsub("(?<d>\\d+)"; "[\(.d | length)]")"#, r#""a[1]b[2]""#),
			(r#""ab""#, r#"sub("(?<x>a)"; .x + .x)"#, r#""aab""#),
			(r#""ab""#, r#"gsub("(?<x>.)"; . | tojson)"#, r#""{\"x\":\"a\"}{\"x\":\"b\"}""#),
			(r#""abc""#, r#"gsub("z"; "y")"#, r#""abc""#),
			(r#""abc""#, r#"sub("z"; "y")"#, r#""abc""#),
			(r#""abc""#, r#"[sub("(?<x>b)"; "1", "2")]"#, r#"["a1c","a2c"]"#),
			(r#""abab""#, r#"[gsub("b"; "1", "2")]"#, r#"["a1a1","a2a2"]"#),
			(
				r#""abab""#,
				r#"[gsub("(?<x>.)"; if .x == "a" then "1" else "2", "3" end)]"#,
				r#"["1212","33"]"#,
			),
			(
				r#""abab""#,
				r#"[gsub("(?<x>.)"; if .x == "b" then "1" else "2", "3" end)]"#,
				r#"["2121","33"]"#,
			),
			(
				r#""ab""#,
				r#"try sub("a"; 1) catch ."#,
				r#""string (\"\") and number (1) cannot be added""#,
			),
			(
				r#""ab""#,
				r#"try gsub("b"; [1]) catch ."#,
				r#""string (\"a\") and array ([1]) cannot be added""#,
			),
			(r#""äbä""#, r#"gsub("b"; "X")"#, r#""äXä""#),
			(r#""äbä""#, r#"gsub("ä"; "X")"#, r#""XbX""#),
			(r#""""#, r#"gsub(""; "-")"#, r#""-""#),
			(r#""aaa""#, r#"gsub("a"; empty)"#, r#""aaa""#),
			(r#""aaa""#, r#"[gsub("a"; empty)]"#, r#"["aaa"]"#),
			(r#""aaa""#, r#"gsub("a"; null)"#, r#""""#),
			(r#""a.b""#, r#"gsub("\\."; "\\")"#, r#""a\\b""#),
			(r#""abc""#, r#"try gsub("("; "x") catch "bad regex""#, r#""bad regex""#),
			(r#""xyx""#, r#"[gsub("x"; "A", "B")] | length"#, r"2"),
		] {
			let got = run_jq(&["-c", filter], input);
			assert_eq!(got, (0, format!("{want}\n"), String::new()), "{input} | {filter}");
		}
	}

	/// Contract: a string slice gives jq's characters, whatever its bounds:
	/// fractions (the start rounds down and the end up), past the end, an
	/// end before the start, null, negative (from the end), -0, NaN,
	/// infinite and past `i32::MAX`, on characters of more than one byte and
	/// on NUL, and chained. jaq-json finds a slice whose bounds are null or
	/// at least 0 without the string's length (`str_bounds_from_start`) and
	/// the others as before. Each expected output is that of jq 1.7
	/// (/usr/bin/jq); this builtin gave the same before the change.
	#[test]
	fn string_slices_give_jqs_characters() {
		for (input, filter, want) in [
			(r#""abcdef""#, r".[1.5:3.5]", r#""bcd""#),
			(r#""abcdef""#, r".[:2.5]", r#""abc""#),
			(r#""abcdef""#, r".[2.5:]", r#""cdef""#),
			(r#""abcdef""#, r".[2:]", r#""cdef""#),
			(r#""abcdef""#, r".[10:]", r#""""#),
			(r#""abcdef""#, r".[2:1]", r#""""#),
			(r#""abcdef""#, r".[0:1e10]", r#""abcdef""#),
			(r#""abcdef""#, r".[null:2]", r#""ab""#),
			(r#""abcdef""#, r".[2:null]", r#""cdef""#),
			(r#""abcdef""#, r".[-2:]", r#""ef""#),
			(r#""abcdef""#, r".[1:-1]", r#""bcde""#),
			(r#""abcdef""#, r".[-0:2]", r#""ab""#),
			(r#""äbçdé""#, r".[1:3]", r#""bç""#),
			(r#""äbçdé""#, r".[0.5:1.5]", r#""äb""#),
			(r#""äbçdé""#, r".[4:]", r#""é""#),
			(r#""äbçdé""#, r".[5:]", r#""""#),
			(r#""a\u0000b""#, r".[1:2]", r#""\u0000""#),
			(r#""""#, r".[0:1]", r#""""#),
			(r#""abcdef""#, r".[0:0]", r#""""#),
			(r#""abcdef""#, r".[3:3.2]", r#""d""#),
			(r#""abcdef""#, r".[nan:2]", r#""ab""#),
			(r#""abcdef""#, r".[1:nan]", r#""bcdef""#),
			(r#""abcdef""#, r".[infinite:]", r#""""#),
			(r#""abcdef""#, r".[:infinite]", r#""abcdef""#),
			(r#""abcdef""#, r".[1e300:]", r#""""#),
			(r#""abcdef""#, r".[2147483648:]", r#""""#),
			(
				r#""abcdef""#,
				r#"try .["a":] catch ."#,
				r#""Array/string slice indices must be integers""#,
			),
			(r#""abcdef""#, r".[1:] | .[1:] | .[:2]", r#""cd""#),
		] {
			let got = run_jq(&["-c", filter], input);
			assert_eq!(got, (0, format!("{want}\n"), String::new()), "{input} | {filter}");
		}
	}

	/// Contract: `gsub` builds its result once, so what it allocates grows
	/// with its input, not with the square of it. Of 16 KiB and 64 KiB of
	/// text with an `x` in each 64 bytes (256 and 1024 matches), the bytes
	/// `$a | gsub("x"; "y")` asks for beyond `$a | length` grow less than 6
	/// times (`crate::alloc_count`; about 4 times). Before, `sub` appended
	/// to its result once for each match, which copied all of it: 8.5 MB
	/// and 84 MB, 10 times (obash alloc-stats), and of 64 KiB of `x` alone
	/// the peak was 4.9 GB.
	#[test]
	fn gsub_builds_its_result_once() {
		let dir = tempfile::tempdir().unwrap();
		let built = |kib: usize| {
			let text = format!("{}x", "a".repeat(63)).repeat(kib * 16);
			std::fs::write(dir.path().join("a.txt"), &text).unwrap();
			let run = |filter: &str| {
				let args = ["-n", "--rawfile", "a", "a.txt", filter];
				let before = crate::alloc_count::allocated();
				let got = run_jq_limited(dir.path(), &args, "", 1 << 30);
				(got, crate::alloc_count::allocated() - before)
			};
			let (got, control) = run("$a | length");
			assert_eq!(got, (0, format!("{}\n", text.len()), String::new()), "control");
			let (got, case) = run("$a | gsub(\"x\"; \"y\") | length");
			assert_eq!(got, (0, format!("{}\n", text.len()), String::new()));
			case.saturating_sub(control)
		};
		let (small, large) = (built(16), built(64));
		assert!(small > 0 && large < 6 * small, "16 KiB built {small} bytes, 64 KiB {large}");
	}

	/// A multi-output filter feeding a native stays lazy: `first` must take one
	/// output without materialising the rest.
	#[test]
	fn multi_output_filter_is_consumed_lazily() {
		let (code, out, err) = run_jq(&["-nc", "first(range(0; 100000000))"], "");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "0\n", ""));
	}

	fn on_jq_stack(stack: usize, filter: &'static str, input: String) -> (i32, String, String) {
		thread::Builder::new()
			.stack_size(stack)
			.spawn(move || run_jq(&["-c", filter], &input))
			.expect("spawn")
			.join()
			.expect("join")
	}

	#[test]
	fn recursive_path_arguments_share_the_pull_stack() {
		let input = format!("{}0{}", "[".repeat(2001), "]".repeat(2001));
		let filter = r#"def choose(p): first(p); def f: if type == "array" then choose(.[0] | f) else . end; path(f)"#;
		let (code, out, err) = on_jq_stack(512 << 10, filter, input);
		let expected = format!("[{}0]\n", "0,".repeat(2000));
		assert_eq!((code, out, err.as_str()), (0, expected, ""));
	}

	#[test]
	fn recursive_update_walks_a_deep_value() {
		let input = format!("{}0{}", "[".repeat(2001), "]".repeat(2001));
		let expected = format!("{}1{}\n", "[".repeat(2001), "]".repeat(2001));
		for stack in [512 << 10, 2 << 20] {
			for filter in [
				r#"def f: if type == "array" then .[] |= f else . + 1 end; f"#,
				r#"def f: if type == "array" then .[0] = (.[0] | f) else . + 1 end; f"#,
			] {
				let (code, out, err) = on_jq_stack(stack, filter, input.clone());
				assert_eq!((code, out.as_str(), err.as_str()), (0, expected.as_str(), ""));
			}
		}
	}

	#[test]
	fn unbounded_pull_callbacks_are_catchable() {
		for filter in [
			"def f: first(f); (try f catch .), 2",
			"def f: . | f; (try (f = 1) catch .), 2",
			"def f: .[f]; (try f catch .), 2",
		] {
			let (code, out, err) = on_jq_stack(512 << 10, filter, "null".into());
			assert_eq!((code, out.as_str(), err.as_str()), (0, "\"filter recursion too deep\"\n2\n", ""), "{filter}");
		}
	}

	#[test]
	fn reduce_replays_consumed_inputs_only_for_remaining_branches() {
		let filter = "[reduce inputs as $n ((0,100); if $n == 2 then .+$n, .-$n else .+$n end)]";
		let (code, out, err) = run_jq(&["-nc", filter], "1\n2\n4\n");
		assert_eq!((code, out.as_str(), err.as_str()), (0, "[7,3,107,103]\n", ""));
	}

	#[test]
	fn path_and_update_callbacks_keep_order_and_stop_early() {
		for (input, filter, expected) in [
			("[1,2]", r#"first(.[0, error("late")])"#, "1\n"),
			("[[1,2],[3,4]]", r#"[.[][1,0]]"#, "[2,4,1,3]\n"),
			("[1,2]", r#"(try .[0,error("index"),1] catch .), 9"#, "1\n\"index\"\n9\n"),
			("[1,2]", r#".[0] |= (.+1, error("late"))"#, "[2,2]\n"),
			("[1,2]", r#".[0] |= (.+1, ("late" | stderr))"#, "[2,2]\n"),
			("[1,2,3]", r#"(.[0], .[1]) |= empty"#, "[3]\n"),
			("[1,2]", r#".[] += (10,20)"#, "[11,12]\n[21,22]\n"),
			("[[1]]", r#".. = 0"#, "0\n"),
			("[1,2,3]", r#"[path(limit(2;.[])), path(skip(1;.[])), path(first(.[])), path(last(.[]))]"#, "[[0],[1],[1],[2],[0],[2]]\n"),
			("null", r#"[def f($n): if $n > 0 then f($n-1), $n else 0 end; f(2)]"#, "[0,1,2]\n"),
			("null", r#"[foreach (1,2) as $x (0; (.+$x, .+$x+10); .)]"#, "[1,3,13,11,13,23]\n"),
			("null", r#"first(foreach 1 as $x (0; (. + $x, error("late")); .))"#, "1\n"),
			("null", r#"try [error("early"), ("late" | stderr)] catch ."#, "\"early\"\n"),
			("null", r#"try (. = error("rhs")) catch ."#, "\"rhs\"\n"),
		] {
			let (code, out, err) = run_jq(&["-c", filter], input);
			assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""), "{filter}");
		}
	}

	#[test]
	fn positional_args_after_double_dash_args() {
		let (code, out, _) = run_jq(&["-nc", "$ARGS.positional", "--args", "x", "y"], "");
		assert_eq!(code, 0);
		assert_eq!(out, "[\"x\",\"y\"]\n");
	}

	/// A deeply nested program source compiles and runs: the compiler walks the
	/// AST on the heap, not the native stack, so 1000 nested array literals
	/// compile and evaluate on a deliberately small stack. Beyond the parser's
	/// own `YYMAXDEPTH`, a program is still rejected cleanly.
	#[test]
	fn deeply_nested_program_compiles_and_runs() {
		let program = format!("{}null{}", "[".repeat(1000), "]".repeat(1000));
		let expected = format!("{}null{}\n", "[".repeat(1000), "]".repeat(1000));
		let (code, out, err) = thread::Builder::new()
			.stack_size(2 << 20)
			.spawn(move || run_jq(&["-nc", &program], ""))
			.expect("spawn")
			.join()
			.expect("join");
		assert_eq!((code, out.as_str(), err.as_str()), (0, expected.as_str(), ""), "1000 nested arrays");

		let too_deep = format!("{}null{}", "[".repeat(20000), "]".repeat(20000));
		let (code, out, err) = run_jq(&["-nc", &too_deep], "");
		assert_eq!((code, out.as_str()), (3, ""), "over the parser bound");
		assert!(err.contains("memory exhausted"), "clean parse bound: {err:?}");
	}
}
