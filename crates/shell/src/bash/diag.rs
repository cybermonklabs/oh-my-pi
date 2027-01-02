//! The central diagnostic catalog, with bash 5.3's message formats.
//!
//! Every message the engine prints to a script's stderr is a [`Diag`]. Its
//! `Display` is the message body exactly as bash prints it (checked by the
//! error-message differential); [`render`] adds bash's
//! `name: line N: ` prefix. The variant name is the stable code carried by
//! `Diag` events.
//!
//! A name, a path or a word in a message is bytes, and the shells print
//! them as they are (bash) or through `nicezputs` (zsh), also when they
//! are not UTF-8. `fmt::Display` writes only UTF-8, so such text is shown
//! through [`Raw`], and the renderers read a message with [`bytes_of`],
//! which collects [`Raw`]'s bytes unchanged.

use std::{
	borrow::Cow,
	cell::{Cell, RefCell},
	fmt, io,
};

use bstr::{BString, ByteSlice};

use crate::bash::{event::Origin, fd::BadFd};

/// A diagnostic, by catalog entry.
#[derive(Debug, thiserror::Error, strum::EnumDiscriminants)]
#[strum_discriminants(
	name(DiagCode),
	vis(pub(crate)),
	derive(strum::VariantNames, strum::EnumIter)
)]
pub enum Diag {
	/// Command lookup failed (status 127).
	#[error("{name}: command not found", name = raw(.name))]
	CommandNotFound {
		/// Command name.
		name: BString,
	},
	/// A path does not exist (127 for commands).
	#[error("{name}: No such file or directory", name = raw(.name))]
	NoSuchFile {
		/// Path or command.
		name: BString,
	},
	/// Execution or open refused (126 for commands).
	#[error("{name}: Permission denied", name = raw(.name))]
	PermissionDenied {
		/// Path or command.
		name: BString,
	},
	/// A directory was executed or opened for writing.
	#[error("{name}: Is a directory", name = raw(.name))]
	IsADirectory {
		/// Path.
		name: BString,
	},
	/// Spawning failed for another reason (126).
	#[error("{name}: cannot execute: {}", strerror(.err), name = raw(.name))]
	CannotExecute {
		/// Command.
		name: BString,
		/// OS error.
		err:  io::Error,
	},
	/// The host could not change a signal's disposition (`trap`).
	#[error("{sig}: {}", strerror(.err))]
	SignalSetup {
		/// The signal.
		sig: crate::bash::signal::Signal,
		/// Host error.
		err: io::Error,
	},
	/// `ENOEXEC` on a file that looks binary (126).
	#[error("{name}: cannot execute binary file: Exec format error", name = raw(.name))]
	BinaryFile {
		/// Command.
		name: BString,
	},
	/// A native task could not be started (126).
	#[error("{name}: {}", strerror(.err), name = raw(.name))]
	StartFailed {
		/// Command.
		name: BString,
		/// Host error.
		err:  io::Error,
	},
	/// Syntax error body from the parser (status 2).
	#[error("{msg}", msg = raw(.msg))]
	Syntax {
		/// e.g. ``syntax error near unexpected token `fi'``.
		msg: BString,
	},
	/// Second line of a token syntax error: the offending source line.
	#[error("`{text}'", text = raw(.text))]
	SyntaxContext {
		/// The line, without its newline.
		text: BString,
	},
	/// Valid bash this engine does not implement yet.
	#[error("{what}: not supported by this engine yet", what = raw(.what))]
	Unsupported {
		/// What: bytes, since it can name a file or a word.
		what: BString,
	},
	/// `for 1 in …`, `declare 1=x`.
	#[error("`{name}': not a valid identifier", name = raw(.name))]
	InvalidIdent {
		/// The word.
		name: BString,
	},
	/// Assignment to a readonly variable.
	#[error("{name}: readonly variable", name = raw(.name))]
	Readonly {
		/// Variable.
		name: BString,
	},
	/// `set -u` and an unset variable.
	#[error("{name}: unbound variable", name = raw(.name))]
	Unbound {
		/// Variable.
		name: BString,
	},
	/// `failglob` and a pattern that matched no file (the command is
	/// discarded, status 1).
	#[error("no match: {pattern}", pattern = raw(.pattern))]
	NoMatch {
		/// The word as written, quotes removed.
		pattern: BString,
	},
	/// Malformed `${…}`.
	#[error("{text}: bad substitution", text = raw(.text))]
	BadSubst {
		/// The expansion text.
		text: BString,
	},
	/// `${x?msg}` / `${x:?msg}`.
	#[error("{name}: {msg}", name = raw(.name), msg = raw(.msg))]
	ParamUnset {
		/// Parameter.
		name: BString,
		/// Message (default "parameter null or not set").
		msg:  BString,
	},
	/// Arithmetic error with bash's error-token suffix.
	#[error("{expr}: {msg} (error token is \"{token}\")", expr = raw(.expr), token = raw(.token))]
	Arith {
		/// Expression.
		expr:  BString,
		/// What went wrong ("division by 0", …).
		msg:   Cow<'static, str>,
		/// Remaining text at the error.
		token: BString,
	},
	/// A name reference chain that leads back to itself.
	#[error("warning: {name}: circular name reference", name = raw(.name))]
	CircularNameref {
		/// The reference.
		name: BString,
	},
	/// A name reference resolved past bash's depth limit (it then acts on
	/// the global variable of that name).
	#[error("warning: {name}: maximum nameref depth (8) exceeded", name = raw(.name))]
	NamerefDepth {
		/// The reference.
		name: BString,
	},
	/// `[[ s =~ re ]]` with a regex that does not compile (status 2).
	#[error("invalid regular expression `{pattern}': {err}", pattern = raw(.pattern))]
	InvalidRegex {
		/// The regex as expanded.
		pattern: BString,
		/// Why it does not compile (the system's `regerror` text).
		err:     crate::bash::pattern::RegexError,
	},
	/// A builtin needed a number.
	#[error("{cmd}: {arg}: numeric argument required", arg = raw(.arg))]
	NumericArg {
		/// Builtin.
		cmd: Cow<'static, str>,
		/// Argument.
		arg: BString,
	},
	/// A builtin got too many arguments.
	#[error("{cmd}: too many arguments")]
	TooManyArgs {
		/// Builtin.
		cmd: Cow<'static, str>,
	},
	/// Unknown builtin option.
	#[error("{cmd}: {opt}: invalid option", opt = raw(.opt))]
	InvalidOption {
		/// Builtin.
		cmd: Cow<'static, str>,
		/// Option.
		opt: BString,
	},
	/// Unknown signal name or number.
	#[error("{cmd}: {spec}: invalid signal specification", spec = raw(.spec))]
	InvalidSignal {
		/// Builtin.
		cmd:  Cow<'static, str>,
		/// Specification.
		spec: BString,
	},
	/// Unknown job.
	#[error("{cmd}: {spec}: no such job", spec = raw(.spec))]
	NoSuchJob {
		/// Builtin.
		cmd:  Cow<'static, str>,
		/// Job spec.
		spec: BString,
	},
	/// Writing a builtin's output failed (status 1).
	#[error("{cmd}: write error: {}", strerror(.err))]
	WriteError {
		/// Builtin.
		cmd: Cow<'static, str>,
		/// OS error.
		err: io::Error,
	},
	/// A redirection target failed to open.
	#[error("{path}: {}", strerror(.err), path = raw(.path))]
	Io {
		/// Path.
		path: BString,
		/// OS error.
		err:  io::Error,
	},
	/// A redirection word expanded to zero or several fields.
	#[error("{word}: ambiguous redirect", word = raw(.word))]
	AmbiguousRedirect {
		/// The word.
		word: BString,
	},
	/// `set -C` and an existing file.
	#[error("{path}: cannot overwrite existing file", path = raw(.path))]
	NoClobber {
		/// Path.
		path: BString,
	},
	/// Redirection from a closed fd.
	#[error("{fd}: Bad file descriptor")]
	BadFd {
		/// fd number.
		fd: i32,
	},
	/// `FUNCNEST` exceeded.
	#[error("{name}: maximum function nesting level exceeded ({max})", name = raw(.name))]
	FuncNest {
		/// Function.
		name: BString,
		/// Limit.
		max:  u32,
	},
	/// `builtin x` with a non-builtin.
	#[error("{name}: not a shell builtin", name = raw(.name))]
	NotABuiltin {
		/// Name.
		name: BString,
	},
	/// A host callout failed
	/// ([`CallOutcome::Error`](crate::bash::CallOutcome::Error),
	/// `ShellApi::diag`).
	#[error("{tool}: {msg}", tool = raw(.tool), msg = raw(.msg))]
	Tool {
		/// Callout name (`argv[0]`).
		tool: BString,
		/// Message.
		msg:  BString,
	},
	/// A locale other than C/POSIX/UTF-8 is treated as UTF-8 (once).
	#[error("warning: locale {name} is treated as UTF-8", name = raw(.name))]
	LocaleApprox {
		/// The `LC_*` value.
		name: BString,
	},
	/// A value crossed a mode boundary lossily (once per kind per crossing,
	/// [`crate::bash::store::LossyKind`]).
	#[error("warning: {what} lost crossing an emulation-mode boundary")]
	ModeLossy {
		/// What was lost.
		what: Cow<'static, str>,
	},
	/// zsh: a malformed pattern (`bad pattern: X`).
	#[error("bad pattern: {pattern}", pattern = raw(.pattern))]
	BadPattern {
		/// The pattern as written.
		pattern: BString,
	},
	/// zsh `setopt`/`unsetopt`/`emulate -o`/`[[ -o ]]` with an unknown
	/// option name.
	#[error("no such option: {name}", name = raw(.name))]
	NoSuchOption {
		/// The name given.
		name: BString,
	},
	/// zsh `zmodload` of a module the engine does not provide (only the
	/// built-in `zsh/parameter` views exist); skipped test cases cite it.
	#[error("failed to load module: {name}", name = raw(.name))]
	ModuleUnavailable {
		/// The module.
		name: BString,
	},
	/// zsh arithmetic error (`bad math expression: …`, `division by zero`).
	#[error("{msg}", msg = raw(.msg))]
	BadMathExpr {
		/// zsh's message.
		msg: BString,
	},
	/// zsh: an assignment its parameter cannot take (`params.c`:
	/// `h: attempt to set slice of associative array`, `x: attempt to
	/// assign array value to non-array`, …).
	#[error("{name}: {what}", name = raw(.name))]
	BadAssign {
		/// The parameter.
		name: BString,
		/// zsh's text after the name.
		what: Cow<'static, str>,
	},
	/// zsh: a malformed subscript or `${x:off:len}` (`invalid subscript`,
	/// `invalid length: x`, `substring expression: -1 < 0`, `bad subscript
	/// for direct array assignment: x`, …), zsh's text.
	#[error("{msg}", msg = raw(.msg))]
	ZshSubscript {
		/// zsh's message.
		msg: BString,
	},
	/// zsh: a malformed or failing substitution (`subst.c`: `closing brace
	/// expected`, `error in flags near position 3 in '$x'`, `unrecognized
	/// modifier`, `parse error in command substitution`, …), zsh's text.
	#[error("{msg}", msg = raw(.msg))]
	ZshSubst {
		/// zsh's message.
		msg: BString,
	},
	/// zsh: filename expansion failed (`=cmd` not found, `~user`, a
	/// directory stack entry, `no match` under `cshnullglob`, a bad glob
	/// qualifier), zsh's text.
	#[error("{msg}", msg = raw(.msg))]
	ZshFileExp {
		/// zsh's message.
		msg: BString,
	},
	/// zsh: a message already in the form zsh writes it, printed as it is.
	/// zsh's `zerrmsg` writes a `%c` through `wcs_nicechar` as a signed
	/// `char`, not through `nicezputs`, so a byte from 0xc0 up shows as `^`
	/// and the byte less 0xc0, a control character included. Built by
	/// [`shown`].
	#[error("{msg}", msg = raw(.msg))]
	ZshShown {
		/// The message as zsh writes it.
		msg: BString,
	},
	/// A process or task could not be restored (its waiter sees 137).
	#[error("{name}: lost across a snapshot restore", name = raw(.name))]
	Lost {
		/// Command.
		name: BString,
	},
	/// The state store failed; running scripts are abandoned with status 1.
	#[error("shell state store failed")]
	StoreFailed,
	/// `${1:=x}`, `${@:=x}`.
	#[error("{text}: cannot assign in this way", text = raw(.text))]
	CannotAssign {
		/// The parameter as written.
		text: BString,
	},
	/// `${x:1:-9}` past the start.
	#[error("{expr}: substring expression < 0", expr = raw(.expr))]
	SubstrNegative {
		/// The length expression's value.
		expr: BString,
	},
	/// `${!x}` where `x` is unset.
	#[error("{name}: invalid indirect expansion", name = raw(.name))]
	InvalidIndirect {
		/// The parameter `x`.
		name: BString,
	},
	/// `${!x}` where `$x` is set but is not a variable name
	/// (`x=bad-var; ${!x}` → `bad-var: invalid variable name`).
	#[error("{name}: invalid variable name", name = raw(.name))]
	InvalidVarName {
		/// The value of `x`.
		name: BString,
	},
	/// A name a builtin looked for does not exist (`unalias x`, `type x`).
	#[error("{name}: not found", name = raw(.name))]
	NotFound {
		/// The name.
		name: BString,
	},
	/// `alias '\$'=x`, `BASH_ALIASES['\$']=x`.
	#[error("`{name}': invalid alias name", name = raw(.name))]
	InvalidAlias {
		/// The name.
		name: BString,
	},
	/// A builtin's own usage or state message.
	#[error("{msg}", msg = raw(.msg))]
	Usage {
		/// The message, as bash prints it: bytes, since it can name a path
		/// or a word that is not UTF-8.
		msg: BString,
	},
	/// A diagnostic reported by a builtin: `NAME: <diag>`.
	#[error("{cmd}: {diag}")]
	Prefixed {
		/// The builtin.
		cmd:  Cow<'static, str>,
		/// What it reports.
		diag: Box<Self>,
	},
	/// A zsh message printed with a line of its own instead of the
	/// command's: zsh's parser messages while `zcompile` reads a file
	/// carry the line in that file.
	#[error("{msg}", msg = raw(.msg))]
	ZshAtLine {
		/// The line zsh prints.
		line: u32,
		/// Message.
		msg:  BString,
	},
	/// A non-fatal parser warning (``warning: here-document at line 2 …``).
	#[error("{msg}", msg = raw(.msg))]
	Warning {
		/// Message as bash prints it.
		msg: BString,
	},
	/// A syntax error in `eval`'d text: rendered as `NAME: eval: line N: …`.
	#[error("{diag}")]
	Eval {
		/// The parser's diagnostic.
		diag: Box<Self>,
	},
	/// A syntax error in text parsed while expanding (a here-document body):
	/// rendered as `NAME: command substitution: line N: MSG`.
	#[error("{msg}", msg = raw(.msg))]
	ComsubSyntax {
		/// Script line bash reports (the line after the document).
		line: u32,
		/// Message.
		msg:  BString,
	},
	/// A syntax error in a compound array value given as a string, rendered
	/// as `NAME: array assign: line N: …`.
	#[error("{diag}")]
	ArrayAssign {
		/// The line bash reports.
		line: u32,
		/// The parser's message or the offending source line.
		diag: Box<Self>,
	},
	/// An arithmetic error inside an array subscript: bash reports it
	/// without the command's name (`let 'a[1+]=1'` → `1+: arithmetic
	/// syntax error…`), so [`Diag::by`] leaves it as it is.
	#[error("{expr}: {msg} (error token is \"{token}\")", expr = raw(.expr), token = raw(.token))]
	ArithSubscript {
		/// Subscript expression.
		expr:  BString,
		/// What went wrong.
		msg:   Cow<'static, str>,
		/// Remaining text at the error.
		token: BString,
	},
	/// An arithmetic error in a value assigned to an integer variable
	/// (`declare -i x; x=1/0`): bash's `make_variable_value` runs
	/// `top_level_cleanup`, then `jump_to_top_level (DISCARD)`. Unlike
	/// [`Diag::ArithSubscript`], a builtin reports it under its own name
	/// (`declare: 1/0: division by 0 …`).
	#[error("{expr}: {msg} (error token is \"{token}\")", expr = raw(.expr), token = raw(.token))]
	ArithValue {
		/// The value's expression.
		expr:  BString,
		/// What went wrong.
		msg:   Cow<'static, str>,
		/// Remaining text at the error.
		token: BString,
	},
	/// An array element assignment's bad subscript (`a[-9]=x`, `printf -v
	/// 'a[@]'`): bash's `err_badarraysub` prints it without the command's
	/// name, so [`Diag::by`] leaves it as it is.
	#[error("{shown}: bad array subscript", shown = raw(.shown))]
	BadSubscript {
		/// The element as bash shows it (`a[-9]`, `[-9]=x`).
		shown: BString,
	},
	/// `a[0]=(1)`: bash's `report_error` prints it without the command's
	/// name, so [`Diag::by`] leaves it as it is.
	#[error("{shown}: cannot assign list to array member", shown = raw(.shown))]
	ListToMember {
		/// The element as bash shows it (`a[0]`).
		shown: BString,
	},
	/// `A=([k]=v x)`: an associative array's compound element without a
	/// key. bash's `report_error` prints it without the command's name, so
	/// [`Diag::by`] leaves it as it is.
	#[error("{name}: {word}: must use subscript when assigning associative array", name = raw(.name), word = raw(.word))]
	AssocSubscript {
		/// The array.
		name: BString,
		/// The element (single-quoted when `declare` got it).
		word: BString,
	},
	/// `a=([@]=x)`: an indexed array's compound element with the key `@` or
	/// `*`. bash's `report_error` prints it without the command's name, so
	/// [`Diag::by`] leaves it as it is.
	#[error("{shown}: cannot assign to non-numeric index", shown = raw(.shown))]
	NonNumericIndex {
		/// The element as written (`[@]=x`).
		shown: BString,
	},
	/// `.` or `source` could not read its file: bash's `file_error`, a
	/// `report_error`.
	#[error("{path}: {msg}", path = raw(.path), msg = raw(.msg))]
	FileError {
		/// The file as given.
		path: BString,
		/// The system's reason.
		msg:  BString,
	},
	/// The OS refused to run a file (bash's `file_error` in
	/// `shell_execve`): `name: strerror` (126, 127 for `ENOENT`).
	#[error("{name}: {}", strerror(.err), name = raw(.name))]
	Refused {
		/// Command.
		name: BString,
		/// OS error.
		err:  io::Error,
	},
	/// An executable with a `#!` line whose interpreter the OS could not
	/// run (126). bash prints it with `sys_error`, without a line number.
	#[error("{name}: {interp}: bad interpreter: {}", strerror(.err), name = raw(.name), interp = raw(.interp))]
	BadInterpreter {
		/// Command.
		name:   BString,
		/// The `#!` interpreter (a trailing CR shown as `^M`).
		interp: BString,
		/// OS error.
		err:    io::Error,
	},
	/// An executable the OS reports missing although it exists (a missing
	/// dynamic loader; 127).
	#[error("{name}: cannot execute: required file not found", name = raw(.name))]
	RequiredFileMissing {
		/// Command.
		name: BString,
	},
	/// No vpid is left for a command that needs one ([`Vpid::CEILING`]):
	/// bash's `fork: Resource temporarily unavailable` (`sys_error`, no
	/// line), after which the shell leaves as `exit 254` does. bash first
	/// retries its fork four times (`fork: retry: …`, about 15 s); no vpid
	/// frees itself while a command waits, so this engine does not retry.
	///
	/// [`Vpid::CEILING`]: crate::bash::ids::Vpid::CEILING
	#[error("fork: Resource temporarily unavailable")]
	ForkFailed,
	/// zsh's form of [`Diag::ForkFailed`] (`zerr("fork failed: %e")`):
	/// printed with its line, after which the shell leaves with 1.
	#[error("fork failed: resource temporarily unavailable")]
	ZshForkFailed,
	/// A move (`<&N-`) the shell will undo, or a `{var}` duplication, whose
	/// source is not open: saving the source (bash's `add_undo_redirect`,
	/// the `{var}` `F_DUPFD`) fails before the redirection does. bash
	/// prints it with `sys_error`, without a line number, before the
	/// redirection's own message.
	#[error("redirection error: cannot duplicate fd: Bad file descriptor")]
	CannotDuplicateFd,
}

impl Diag {
	/// `self` reported by builtin `cmd`.
	pub fn by(self, cmd: impl Into<Cow<'static, str>>) -> Self {
		if matches!(
			self,
			Self::ArithSubscript { .. }
				| Self::BadSubscript { .. }
				| Self::ListToMember { .. }
				| Self::AssocSubscript { .. }
				| Self::NonNumericIndex { .. }
		) {
			return self;
		}
		Self::Prefixed { cmd: cmd.into(), diag: Box::new(self) }
	}
}

crate::bash::packed_names::packed_names!(DiagCode);

thread_local! {
	/// The bytes [`bytes_of`] or [`text`] is collecting, while it runs.
	static SINK: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
	/// While [`shown`] collects: the locale is UTF-8, and
	/// `PRINT_EIGHT_BIT`.
	static SHOWN: Cell<Option<(bool, bool)>> = const { Cell::new(None) };
}

/// Message text that is bytes: a name, a path, a word.
///
/// Under [`bytes_of`] and [`text`] its bytes go out unchanged, under
/// [`shown`] as zsh's `nicezputs` shows them; in a plain `to_string` it
/// shows as bstr does, with U+FFFD for bytes that are not UTF-8. Write it
/// straight into the message's formatter: formatted into a `String` first
/// while a collection runs, its bytes would come out of order.
#[derive(Clone, Copy, Debug)]
pub struct Raw<'a>(pub &'a [u8]);

/// [`Raw`] of `b`.
pub fn raw<T: AsRef<[u8]> + ?Sized>(b: &T) -> Raw<'_> {
	Raw(b.as_ref())
}

impl fmt::Display for Raw<'_> {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		let collected = SINK.with(|sink| match sink.borrow_mut().as_mut() {
			Some(out) => {
				match SHOWN.get() {
					Some((utf8, print_eight)) => {
						let cs = crate::bash::vm::zsh_quote::Charset {
							locale_utf8: utf8,
							print_eight,
							..Default::default()
						};
						out.extend_from_slice(&crate::bash::vm::zsh_quote::niceformat(self.0, false, cs));
					},
					None => out.extend_from_slice(self.0),
				}
				true
			},
			None => false,
		});
		if collected {
			Ok(())
		} else {
			fmt::Display::fmt(self.0.as_bstr(), f)
		}
	}
}

/// A zsh message's `%c`: one byte, as a C `char`. Under [`shown`] it is
/// `wcs_nicechar` of the signed value (`^?` for 0xff, `\M-E` for 0x85);
/// under [`bytes_of`] and [`text`] the byte itself.
#[derive(Clone, Copy, Debug)]
pub struct ZChar(pub u8);

/// [`ZChar`] of `c`.
pub const fn zchar(c: u8) -> ZChar {
	ZChar(c)
}

/// [`ZChar`] of the byte zsh sees first for `c` in a metafied word.
///
/// That is `Meta` for a byte zsh escapes (`imeta`), else `c`. zsh code that
/// reads its own word (not the builtin option table, which unmetafies)
/// shows that byte.
pub const fn zchar_meta(c: u8) -> ZChar {
	use crate::bash::syntax::zsh::tok;
	ZChar(if tok::is_meta(c) { tok::META } else { c })
}

impl fmt::Display for ZChar {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		let collected = SINK.with(|sink| match sink.borrow_mut().as_mut() {
			Some(out) => {
				match SHOWN.get() {
					Some((_, print_eight)) => {
						crate::bash::vm::zsh_quote::nicechar_signed(self.0, print_eight, out);
					},
					None => out.push(self.0),
				}
				true
			},
			None => false,
		});
		if collected {
			Ok(())
		} else {
			fmt::Display::fmt([self.0].as_bstr(), f)
		}
	}
}

/// A zsh message's `%c` of a character the lexer read.
///
/// The lexer reads it with `ingetc`: an unsigned value, not a `char`. Under
/// [`shown`] it is `wcs_nicechar` of that value: in a UTF-8 locale a
/// printable U+0080..U+00FF shows as its UTF-8 form; in the C locale a byte
/// above 0x7f shows as `\M-…`; `PRINT_EIGHT_BIT` passes either through.
/// Under [`bytes_of`] and [`text`] it is the byte itself.
#[derive(Clone, Copy, Debug)]
pub struct ZWide(pub u8);

impl fmt::Display for ZWide {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		use crate::bash::vm::zsh_quote::{nicechar_sel, wcs_nicechar};
		let collected = SINK.with(|sink| match sink.borrow_mut().as_mut() {
			Some(out) => {
				match SHOWN.get() {
					Some((utf8, print_eight)) if utf8 || self.0 < 0x80 => {
						let mut buf = [0; 4];
						let src = char::from(self.0).encode_utf8(&mut buf);
						wcs_nicechar(u32::from(self.0), src.as_bytes(), false, print_eight, out);
					},
					Some((_, print_eight)) => nicechar_sel(self.0, false, print_eight, out),
					None => out.push(self.0),
				}
				true
			},
			None => false,
		});
		if collected {
			Ok(())
		} else {
			fmt::Display::fmt([self.0].as_bstr(), f)
		}
	}
}

/// Whether a [`bytes_of`] or [`text`] collection is running: a `Display`
/// that shows bytes its own way elsewhere can give them to [`Raw`] here.
pub fn collecting() -> bool {
	SINK.with(|sink| sink.borrow().is_some())
}

/// Where [`collect`] writes the UTF-8 text of a message.
struct Sink;

impl fmt::Write for Sink {
	fn write_str(&mut self, s: &str) -> fmt::Result {
		SINK.with(|sink| {
			if let Some(out) = sink.borrow_mut().as_mut() {
				out.extend_from_slice(s.as_bytes());
			}
		});
		Ok(())
	}
}

/// Puts the collection that was running back when [`collect`] ends, also
/// on a panic.
struct Restore(Option<Vec<u8>>, Option<(bool, bool)>);

impl Drop for Restore {
	fn drop(&mut self) {
		let outer = self.0.take();
		SINK.with(|sink| *sink.borrow_mut() = outer);
		SHOWN.set(self.1);
	}
}

/// The bytes `write` formats: [`Raw`] text unchanged, or as zsh shows it
/// when `shown` holds the locale's UTF-8-ness and `PRINT_EIGHT_BIT`.
fn collect(shown: Option<(bool, bool)>, write: impl FnOnce(&mut Sink) -> fmt::Result) -> BString {
	let restore = Restore(SINK.with(|sink| sink.replace(Some(Vec::new()))), SHOWN.replace(shown));
	// `Sink` and `Raw` never fail.
	let _ = write(&mut Sink);
	let out = SINK
		.with(|sink| sink.borrow_mut().take())
		.unwrap_or_default();
	drop(restore);
	BString::from(out)
}

/// The text `d` displays, as bytes: what [`Raw`] shows goes out
/// unchanged.
pub fn bytes_of(d: &(impl fmt::Display + ?Sized)) -> BString {
	collect(None, |sink| fmt::Write::write_fmt(sink, format_args!("{d}")))
}

/// `format!` for diagnostic text that names bytes: [`text`] of the
/// arguments, with [`raw`] for each name, path or word.
macro_rules! bformat {
	($($arg:tt)*) => {
		$crate::bash::diag::text(format_args!($($arg)*))
	};
}
pub(crate) use bformat;

/// The message `args` formats, as bytes: what [`Raw`] shows goes out
/// unchanged. For [`Diag::Usage`] text that names bytes:
/// `text(format_args!("{}: not found", raw(&name)))`.
pub fn text(args: fmt::Arguments<'_>) -> BString {
	collect(None, |sink| fmt::Write::write_fmt(sink, args))
}

/// The text of a zsh message as zsh's `zerrmsg` writes it.
///
/// It is for [`Diag::ZshShown`]: each [`raw`] (a `%s`) goes through
/// `nicezputs` by the locale (UTF-8 or not, `utf8`) and `PRINT_EIGHT_BIT`
/// (`print_eight`), each [`zchar`] (a `%c`) through `wcs_nicechar` as a
/// signed `char`.
pub fn shown(utf8: bool, print_eight: bool, args: fmt::Arguments<'_>) -> BString {
	collect(Some((utf8, print_eight)), |sink| fmt::Write::write_fmt(sink, args))
}

impl Diag {
	/// Catalog code (the variant name), as carried by `Diag` events.
	pub fn code(&self) -> &'static str {
		DiagCode::from(self).into()
	}
}

/// bash's `strerror` text for an I/O error.
pub fn strerror(err: &io::Error) -> Cow<'static, str> {
	if let Some(inner) = err.get_ref() {
		if inner.is::<BadFd>() {
			return Cow::Borrowed("Bad file descriptor");
		}
		return Cow::Owned(inner.to_string());
	}
	// An OS error: the platform's own `strerror` text, as bash prints it
	// (Rust's message is that text plus " (os error N)"). Windows' texts
	// ("The system cannot find the file specified.") are no shell's: an
	// error with a POSIX counterpart takes its text, as MSYS2's shells do.
	if let Some(code) = err.raw_os_error() {
		if cfg!(windows)
			&& let Some(text) = posix_text(err.kind())
		{
			return Cow::Borrowed(text);
		}
		let text = err.to_string();
		let suffix = format!(" (os error {code})");
		return Cow::Owned(text.strip_suffix(&suffix).unwrap_or(&text).to_owned());
	}
	Cow::Borrowed(posix_text(err.kind()).unwrap_or("Input/output error"))
}

/// The POSIX `strerror` text of an error kind that has one errno.
const fn posix_text(kind: io::ErrorKind) -> Option<&'static str> {
	Some(match kind {
		io::ErrorKind::NotFound => "No such file or directory",
		io::ErrorKind::PermissionDenied => "Permission denied",
		io::ErrorKind::BrokenPipe => "Broken pipe",
		io::ErrorKind::AlreadyExists => "File exists",
		io::ErrorKind::WouldBlock => "Resource temporarily unavailable",
		io::ErrorKind::InvalidInput => "Invalid argument",
		io::ErrorKind::IsADirectory => "Is a directory",
		io::ErrorKind::NotADirectory => "Not a directory",
		io::ErrorKind::StorageFull => "No space left on device",
		io::ErrorKind::Interrupted => "Interrupted system call",
		io::ErrorKind::Unsupported => "Operation not supported",
		io::ErrorKind::OutOfMemory => "Cannot allocate memory",
		io::ErrorKind::DirectoryNotEmpty => "Directory not empty",
		io::ErrorKind::ReadOnlyFilesystem => "Read-only file system",
		io::ErrorKind::ExecutableFileBusy => "Text file busy",
		io::ErrorKind::ArgumentListTooLong => "Argument list too long",
		io::ErrorKind::FileTooLarge => "File too large",
		io::ErrorKind::TooManyLinks => "Too many links",
		io::ErrorKind::CrossesDevices => "Invalid cross-device link",
		io::ErrorKind::NotSeekable => "Illegal seek",
		_ => return None,
	})
}

/// Where a diagnostic is printed from, for its prefix.
#[derive(Clone, Copy, Debug)]
pub struct DiagSite<'a> {
	/// `$0` (bash uses it as the message prefix).
	pub shell_name: &'a [u8],
	/// Origin of the running script.
	pub origin:     &'a Origin,
	/// Current line.
	pub line:       u32,
	/// The locale is UTF-8 (which bytes print as they are in names).
	pub utf8:       bool,
}

/// The full stderr line for `diag` printed at `site`, newline included.
///
/// Runtime errors print as `name: line N: msg`; syntax errors in a `-c`
/// string print as `name: -c: line N: msg`, as bash 5.3 does.
pub fn render(diag: &Diag, site: DiagSite<'_>) -> Vec<u8> {
	let syntax = matches!(diag, Diag::Syntax { .. } | Diag::SyntaxContext { .. });
	let mut out = Vec::with_capacity(64);
	out.extend_from_slice(site.shell_name);
	if let Diag::ComsubSyntax { line, msg } = diag {
		out.extend_from_slice(b": command substitution: line ");
		out.extend_from_slice(line.format_into(&mut fmt::NumBuffer::new()).as_bytes());
		out.extend_from_slice(b": ");
		out.extend_from_slice(msg);
		out.push(b'\n');
		return out;
	}
	if let Diag::Eval { diag } = diag {
		out.extend_from_slice(b": eval: line ");
		out.extend_from_slice(site.line.format_into(&mut fmt::NumBuffer::new()).as_bytes());
		out.extend_from_slice(b": ");
		out.extend_from_slice(&bytes_of(diag));
		out.push(b'\n');
		return out;
	}
	if let Diag::ArrayAssign { line, diag } = diag {
		out.extend_from_slice(b": array assign: line ");
		out.extend_from_slice(line.format_into(&mut fmt::NumBuffer::new()).as_bytes());
		out.extend_from_slice(b": ");
		out.extend_from_slice(&bytes_of(diag));
		out.push(b'\n');
		return out;
	}
	if let Diag::BadInterpreter { .. } | Diag::ForkFailed | Diag::CannotDuplicateFd = diag {
		// bash's `sys_error`: no line number.
		out.extend_from_slice(b": ");
		out.extend_from_slice(&bytes_of(diag));
		out.push(b'\n');
		return out;
	}
	if syntax && matches!(site.origin, Origin::Command) {
		out.extend_from_slice(b": -c");
	}
	out.extend_from_slice(b": line ");
	out.extend_from_slice(site.line.format_into(&mut fmt::NumBuffer::new()).as_bytes());
	out.extend_from_slice(b": ");
	message(diag, site.utf8, &mut out);
	out.push(b'\n');
	out
}

/// Where a zsh-dialect diagnostic is printed (zsh `zwarning`/`zerrmsg`).
#[derive(Clone, Copy, Debug)]
pub struct ZshSite<'a> {
	/// zsh's `scriptname`: the function name inside a function, `(eval)`,
	/// `(anon)`, the script or sourced file, `zsh` for `-c`; empty under
	/// `shinstdin` outside functions (`zsh: msg`, a builtin's `CMD: msg`).
	pub prefix:      &'a [u8],
	/// zsh's `lineno` (relative to the function, the eval'd string, the
	/// file); 0 prints no line.
	pub line:        u32,
	/// The locale is UTF-8: names print UTF-8 characters as they are (zsh
	/// `nicezputs` decodes with `mbrtowc`, whatever `MULTIBYTE` says);
	/// otherwise every non-ASCII byte is `\M-x`.
	pub utf8:        bool,
	/// `PRINT_EIGHT_BIT`: bytes and characters above 0x7f print as they
	/// are.
	pub print_eight: bool,
}

/// The full stderr line for `diag` printed by zsh-dialect code (zsh
/// `zwarning`): `PREFIX:LINE: msg`, or `PREFIX:CMD:LINE: msg` for a
/// builtin's ([`Diag::Prefixed`]); without a line, `PREFIX: msg`.
pub fn render_zsh(diag: &Diag, site: ZshSite<'_>) -> Vec<u8> {
	let mut out = Vec::with_capacity(64);
	let prefixed = matches!(diag, Diag::Prefixed { .. });
	// zsh `zwarning`: the script name and the command name through
	// `nicezputs`.
	if !site.prefix.is_empty() {
		zsh_nicezputs(site.prefix, site, &mut out);
		out.push(b':');
	} else if !prefixed {
		out.extend_from_slice(b"zsh:");
	}
	let body = match diag {
		Diag::Prefixed { cmd, diag } => {
			zsh_nicezputs(cmd.as_bytes(), site, &mut out);
			out.push(b':');
			diag.as_ref()
		},
		_ => diag,
	};
	// Without a script name (`shinstdin`) zsh prints no line at all.
	let line = match body {
		Diag::ZshAtLine { line, .. } if !site.prefix.is_empty() => *line,
		_ => site.line,
	};
	if line > 0 {
		out.extend_from_slice(line.format_into(&mut fmt::NumBuffer::new()).as_bytes());
		out.extend_from_slice(b": ");
	} else {
		out.push(b' ');
	}
	zsh_message(body, site, &mut out);
	out.push(b'\n');
	out
}

/// zsh `nicezputs` (`mb_niceformat`) of the raw text `s`: printable
/// characters as they are, the rest visibly (`^X`, `\M-x`, `\uXXXX`).
fn zsh_nicezputs(s: &[u8], site: ZshSite<'_>, out: &mut Vec<u8>) {
	let cs = crate::bash::vm::zsh_quote::Charset {
		locale_utf8: site.utf8,
		print_eight: site.print_eight,
		..Default::default()
	};
	out.extend_from_slice(&crate::bash::vm::zsh_quote::niceformat(s, false, cs));
}

/// zsh's text for the condition `diag` reports, where it differs from
/// bash's (zsh 5.9 `exec.c`, `params.c`, `glob.c`, `subst.c` messages).
/// zsh's `zerrmsg` writes every `%s` through `nicezputs`, and the fixed
/// text is printable ASCII, so any other message goes through it whole.
fn zsh_message(diag: &Diag, site: ZshSite<'_>, out: &mut Vec<u8>) {
	let text = |out: &mut Vec<u8>, a: &[u8], b: &[u8]| {
		out.extend_from_slice(a);
		zsh_nicezputs(b, site, out);
	};
	match diag {
		Diag::CommandNotFound { name } => text(out, b"command not found: ", name),
		Diag::NoSuchFile { name } => text(out, b"no such file or directory: ", name),
		Diag::PermissionDenied { name } => text(out, b"permission denied: ", name),
		Diag::IsADirectory { name } => text(out, b"is a directory: ", name),
		Diag::Readonly { name } => text(out, b"read-only variable: ", name),
		Diag::InvalidIdent { name } => text(out, b"not an identifier: ", name),
		Diag::NoMatch { pattern } => text(out, b"no matches found: ", pattern),
		Diag::Unbound { name } => {
			zsh_nicezputs(name, site, out);
			out.extend_from_slice(b": parameter not set");
		},
		Diag::BadSubst { .. } => out.extend_from_slice(b"bad substitution"),
		Diag::ZshShown { msg } => out.extend_from_slice(msg),
		_ => zsh_nicezputs(&bytes_of(diag), site, out),
	}
}

/// The text of `diag`. A command name prints as bash's `printable_filename`
/// shows it (`$'…'` when it has bytes the locale cannot print), byte for
/// byte otherwise.
fn message(diag: &Diag, utf8: bool, out: &mut Vec<u8>) {
	if let Diag::CommandNotFound { name } = diag {
		out.extend_from_slice(&crate::bash::vm::quote::printable_filename(name, utf8, false));
		out.extend_from_slice(b": command not found");
		return;
	}
	out.extend_from_slice(&bytes_of(diag));
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn message_bytes_survive_rendering() {
		let d = Diag::NotFound { name: BString::from(&b"a\xffb"[..]) };
		// `Display` stays lossy; the renderers' bytes do not.
		assert_eq!(d.to_string(), "a\u{fffd}b: not found");
		assert_eq!(bytes_of(&d), &b"a\xffb: not found"[..]);
		let p = d.by("type");
		assert_eq!(bytes_of(&p), &b"type: a\xffb: not found"[..]);
		let u = Diag::Usage { msg: bformat!("{}: {}", raw(b"\xfe"), "x") };
		assert_eq!(bytes_of(&u), &b"\xfe: x"[..]);
		// A collection run while another is running keeps each one's bytes
		// apart.
		struct Nested<'a>(&'a Diag);
		impl fmt::Display for Nested<'_> {
			fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
				let inner = bytes_of(self.0);
				write!(f, "[{}]", Raw(&inner))
			}
		}
		assert_eq!(bytes_of(&Nested(&u)), &b"[\xfe: x]"[..]);
	}

	/// zsh's `%c` forms, as zsh 5.9 prints them: `print -X` (a signed
	/// `char`), `sched -X` (the metafied word's byte), `!!:X` (the lexer's
	/// unsigned character).
	#[test]
	fn shown_chars_follow_wcs_nicechar() {
		let s = |utf8, pe, c| shown(utf8, pe, format_args!("{}", zchar(c)));
		assert_eq!(s(false, false, 0xff), &b"^?"[..]);
		assert_eq!(s(true, false, 0xc3), &b"^\x03"[..]);
		assert_eq!(s(false, false, 0xa0), &b"\\M-`"[..]);
		assert_eq!(s(false, true, 0x85), &b"\xc5"[..]);
		assert_eq!(s(false, false, 0x01), &b"^A"[..]);
		let m = |c| shown(false, false, format_args!("{}", zchar_meta(c)));
		assert_eq!(m(0xa0), &b"\\M-C"[..]);
		assert_eq!(m(0), &b"\\M-C"[..]);
		assert_eq!(m(0xff), &b"^?"[..]);
		let w = |utf8, pe, c| shown(utf8, pe, format_args!("{}", ZWide(c)));
		assert_eq!(w(false, false, 0xff), &b"\\M-^?"[..]);
		assert_eq!(w(true, false, 0xff), "\u{ff}".as_bytes());
		assert_eq!(w(true, false, 0x83), &b"\\M-^C"[..]);
		assert_eq!(w(true, true, 0x83), "\u{83}".as_bytes());
		assert_eq!(w(false, true, 0x83), &b"\x83"[..]);
		// `Raw` inside `shown` goes through `nicezputs`; the renderer
		// prints a `ZshShown` as it is.
		assert_eq!(shown(false, false, format_args!("{}", raw(b"\xff"))), &b"\\M-^?"[..]);
		assert_eq!(bytes_of(&Diag::ZshShown { msg: BString::from("^\x03") }), &b"^\x03"[..]);
	}
}
