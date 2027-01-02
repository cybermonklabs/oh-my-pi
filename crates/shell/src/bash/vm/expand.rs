//! Word expansion: tilde, parameters (every `${…}` operator), command
//! substitution, arithmetic, field splitting and quote removal.
//!
//! # Replay log
//!
//! Expansion has side effects (`${x:=v}`, `$((i++))`) and may need to run a
//! command substitution, which parks the op. When a word can park
//! ([`Word::parks`]), every leaf step (a parameter read, a side effect, an
//! arithmetic evaluation, a substitution's output) is recorded as an
//! [`Atom`]. After the substitution finishes, the op re-runs the expansion:
//! recorded steps return their logged result instead of running again, so
//! nothing happens twice and every value is the one the first pass saw.
//!
//! Pathname expansion (pollable `read_dir`) is a separate stage of `Exec`.

use std::{borrow::Cow, fmt::NumBuffer, sync::Arc};

use bstr::{BStr, BString, ByteSlice};

use super::{
	Cx, Kernel, arith, dynvars,
	proc::{Atom, Vproc},
	quote,
	state::{self, Level, Var, VarEdit},
};
use crate::bash::{
	diag::Diag,
	engine::{Refusal, TextError},
	event::WaitKey,
	ir::{
		CaseIr, ComsubForm, OpIr, Opcode, ParamIr, ParamRef, Part, ReplaceIr, SubIr, Unit, Word,
		WordKind,
	},
	pattern::{PatOpts, Pattern},
	store::{Attrs, Elem, OptId, StoreError, VarValue},
};

/// Default `IFS`.
pub const DEFAULT_IFS: &[u8] = b" \t\n";

/// `$-` letters in bash's order.
const FLAG_OPTS: [OptId; 19] = [
	OptId::Allexport,
	OptId::Notify,
	OptId::Errexit,
	OptId::Noglob,
	OptId::Hashall,
	OptId::Keyword,
	OptId::Monitor,
	OptId::Noexec,
	OptId::Privileged,
	OptId::Onecmd,
	OptId::Nounset,
	OptId::Verbose,
	OptId::Xtrace,
	OptId::Braceexpand,
	OptId::Noclobber,
	OptId::Errtrace,
	OptId::Histexpand,
	OptId::Physical,
	OptId::Functrace,
];

/// Why an expansion stopped.
pub enum Stop {
	/// A command substitution must run first (the op parks, then replays).
	Sub {
		/// Unit holding the body.
		unit:  Arc<Unit>,
		/// Entry pc of the body.
		entry: u32,
		/// Syntax form.
		form:  ComsubForm,
		/// `strs` index of a `$( )` body's source text.
		text:  Option<u32>,
	},
	/// A zsh command substitution must run first: `text` is its body (zsh
	/// source, parsed in the vproc's mode when it starts); the op parks,
	/// then replays.
	ZshSub {
		/// The body.
		text: BString,
		/// A hook function call zsh makes from an expansion
		/// (`subst_string_by_func`: `zsh_directory_name`): it runs in the
		/// current shell, its output not captured; the replay sees its
		/// status.
		here: bool,
	},
	/// A zsh user math function must run first (zsh `callmathfunc`'s
	/// `doshfunc`): the op parks while the shell function runs in the
	/// current shell, then replays with its value (zsh `lastmathval`) and
	/// status logged.
	MathCall(Box<MathCall>),
	/// A zsh expansion needs a file-system answer first (the PATH search of
	/// `=cmd`): the op performs the probe, logs its answer
	/// ([`super::exec::probe_atom`]) and replays.
	Probe(super::proc::Probe),
	/// `$!` names a background job whose pid is still to be settled
	/// ([`super::proc::Bang`]): the op blocks on that key, then replays.
	Wait(WaitKey),
	/// An expansion error: print it, abandon the current command.
	Fail(Diag),
	/// A fatal expansion error (`${x?}`, `set -u`): a non-interactive shell
	/// exits.
	Fatal(Diag),
	/// A process substitution needed a vpid and none is left: the command
	/// fails as when the shell cannot fork ([`super::exec::fork_failure`]).
	ForkFailed,
	/// The state store failed.
	Store(StoreError),
}

/// A call of the shell function behind a zsh math function
/// ([`Stop::MathCall`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MathCall {
	/// The shell function (defined, not an autoload stub).
	pub func:    BString,
	/// Its `$0`: the math function's name.
	pub argzero: BString,
	/// Its positional parameters.
	pub args:    Vec<BString>,
}

impl From<StoreError> for Stop {
	fn from(e: StoreError) -> Self {
		Self::Store(e)
	}
}

pub type X<T> = Result<T, Stop>;

/// A parameter's value before an operator applies.
#[derive(Clone, Debug)]
enum Val {
	Unset,
	Str(BString),
	/// `$@`, `$*`, `${a[@]}`, `${a[*]}`.
	List {
		items: Vec<BString>,
		star:  bool,
	},
}

/// Where tilde-prefixes expand in a word.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tilde {
	/// Nowhere (quoted, or run-time parsed text).
	Off,
	/// At the start of the word.
	Start,
	/// At the start only, the prefix ending at a `:` as in an assignment
	/// (bash's `W_ASSIGNRHS|W_NOASSNTILDE`: the word of an unquoted
	/// `${v:=w}`, `${v=w}`).
	Lead,
	/// Also after each unquoted `:` (assignment values).
	Colon,
	/// Also after the first `=` and each unquoted `:` (assignment-like
	/// arguments).
	EqColon,
}

/// Position of a literal part, for tilde expansion.
#[derive(Clone, Copy)]
struct TildeAt {
	/// The part starts the word.
	first:         bool,
	/// The part ends the word.
	last:          bool,
	/// A quoted part, or an expansion whose text may hold a quote, comes
	/// after this part before any `/`: bash's scan of an ordinary word's
	/// tilde-prefix stops at a quote and expands nothing
	/// (`bash_tilde_find_word`).
	quote_follows: bool,
	mode:          Tilde,
}

/// Expansion context of one op in one vproc.
pub struct Expander<'e, 'c> {
	pub k:           &'e mut Kernel,
	pub cx:          &'e mut Cx<'c>,
	pub vp:          &'e mut Vproc,
	pub log:         &'e mut Vec<Atom>,
	pub cursor:      usize,
	/// Record atoms (the expansion may park).
	pub record:      bool,
	/// Script line, for `$LINENO` and diagnostics.
	pub line:        u32,
	/// Status of the last command substitution (`$?` of `x=$(…)`).
	pub sub_status:  Option<i32>,
	/// The command evaluating arithmetic here (`((` for `(( ))` and the
	/// arith-`for` header): it prefixes non-fatal arithmetic warnings.
	pub arith_cmd:   Option<&'static str>,
	/// How many times a read of a missing element warns `name: bad array
	/// subscript` ([`Self::var_value`]): bash's `@a` and `@A` look the
	/// element up twice (`parameter_brace_transform`), every other
	/// expansion once.
	sub_looks:       u8,
	/// The operator of the parameter expansion being read, for the
	/// lookups a read of a special variable makes ([`dynvars::Site`]).
	dyn_op:          dynvars::Op,
	ifs:             IfsCache,
	/// `set -f` and `shopt extglob`, looked up once per expansion.
	glob_opts:       Option<GlobOpts>,
	/// Spare field buffers (the previous command's words): a field takes
	/// one, cleared, before it allocates, and an unused one goes back.
	pub pool:        Vec<BString>,
	/// The word being expanded is the value of an associative array's
	/// keyed element (bash expands it as a string of its own): a `bad
	/// substitution` in it names only the value.
	assoc_value:     bool,
	/// The `${…}` being expanded is in an assignment's value (bash's
	/// `PF_ASSIGNRHS`): its unquoted `-`/`:-`/`+`/`:+` word is an assignment
	/// value too, a tilde-prefix also after each `:` (`x=${v:-a:~u}` expands
	/// `~u`, an ordinary word's `${v:-a:~u}` does not). Never in posix mode,
	/// where that word lacks `W_TILDEEXP`.
	assign_operand:  bool,
	/// The word being expanded is an assignment's value beyond what its kind
	/// says (bash's `W_ASSIGNRHS`): a here-string, the word of a `${v:-w}`
	/// in an assignment's value, or of an unquoted `${v:=w}`.
	rhs_word:        bool,
	/// The word being expanded is an indexed array's compound element,
	/// which bash does not expand as an assignment's value
	/// (`a=([0]=${v:-a:~u})` keeps `~u`).
	indexed_element: bool,
	/// Whether brace expansion applies to the words of the command being
	/// expanded, as bash decides it before any of them expands
	/// ([`Self::brace_rereads`]); `None`: read the option at each word.
	braces:          Option<bool>,
}

/// The cached value of `IFS` for one expansion (shared with the field
/// sinks, so a word does not copy it).
enum IfsCache {
	/// Not looked up yet.
	Unknown,
	/// Unset (default splitting).
	Unset,
	/// Set to this value.
	Set(Ifs),
}

/// Bytes of an `IFS` value kept inline.
const IFS_INLINE: usize = 22;

/// An `IFS` value as the expander keeps it: inline when short (the default
/// is 3 bytes), so reading it for every command allocates nothing; cheap
/// to clone into the field sinks.
#[derive(Clone)]
enum Ifs {
	Short { len: u8, bytes: [u8; IFS_INLINE] },
	Long(Arc<[u8]>),
}

impl Ifs {
	fn new(v: &[u8]) -> Self {
		if v.len() <= IFS_INLINE {
			let mut bytes = [0; IFS_INLINE];
			bytes[..v.len()].copy_from_slice(v);
			Self::Short { len: v.len() as u8, bytes }
		} else {
			Self::Long(Arc::from(v))
		}
	}
}

impl std::ops::Deref for Ifs {
	type Target = [u8];

	fn deref(&self) -> &[u8] {
		match self {
			Self::Short { len, bytes } => &bytes[..usize::from(*len)],
			Self::Long(v) => v,
		}
	}
}

/// The options pathname expansion depends on.
#[derive(Clone, Copy)]
struct GlobOpts {
	noglob:  bool,
	extglob: bool,
}

/// Output of an expansion.
enum Sink<'o> {
	Fields(Fields<'o>),
	Scalar(Vec<u8>),
	Pattern(Vec<u8>),
	/// The right side of `=~`: quoted bytes (and unquoted `CTLESC`/`CTLNUL`
	/// bytes) are prefixed with `CTLESC`, as bash marks them.
	Regex(Vec<u8>),
}

impl<'e, 'c> Expander<'e, 'c> {
	pub const fn new(
		k: &'e mut Kernel,
		cx: &'e mut Cx<'c>,
		vp: &'e mut Vproc,
		log: &'e mut Vec<Atom>,
		record: bool,
		line: u32,
	) -> Self {
		Self {
			k,
			cx,
			vp,
			log,
			cursor: 0,
			record,
			line,
			sub_status: None,
			arith_cmd: None,
			sub_looks: 1,
			dyn_op: dynvars::Op::Value,
			ifs: IfsCache::Unknown,
			glob_opts: None,
			pool: Vec::new(),
			assoc_value: false,
			assign_operand: false,
			rhs_word: false,
			indexed_element: false,
			braces: None,
		}
	}

	fn glob_opts(&mut self) -> X<GlobOpts> {
		if let Some(o) = self.glob_opts {
			return Ok(o);
		}
		let o = GlobOpts {
			noglob:  state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Noglob)?,
			extglob: state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Extglob)?,
		};
		self.glob_opts = Some(o);
		Ok(o)
	}

	// ---- atoms -------------------------------------------------------------

	/// The next logged atom, when replaying.
	fn replay(&mut self) -> Option<Atom> {
		if !self.record || self.cursor >= self.log.len() {
			return None;
		}
		let a = self.log[self.cursor].clone();
		self.cursor += 1;
		Some(a)
	}

	/// Log the atom `a` makes when this expansion is recorded; otherwise
	/// `a` does not run (no copy of the value).
	fn note(&mut self, a: impl FnOnce() -> Atom) {
		if self.record {
			self.log.push(a());
			self.cursor += 1;
		}
	}

	/// Run a side effect once.
	fn effect(&mut self, f: impl FnOnce(&mut Self) -> X<()>) -> X<()> {
		if self.replay().is_some() {
			return Ok(());
		}
		f(self)?;
		self.note(|| Atom::Done);
		Ok(())
	}

	/// bash's lookup of a temporary assignment's `name` before its value is
	/// expanded (`assign_in_env`): a special `RANDOM` or `SECONDS`, or the
	/// one a reference `name` names ([`dynvars::named`]), at
	/// [`dynvars::Site::Temp`]. Once although a park replays this
	/// expansion, and decided on the first run: the value's expansion can
	/// change what `name` names (`declare -n r; r=${r:=RANDOM}$(…) true`).
	pub fn look_temp(&mut self, name: &[u8]) -> X<()> {
		self.effect(|ex| {
			if let Some(s) = dynvars::named(ex.k, ex.cx.store, ex.vp, name)? {
				dynvars::look(ex.k, ex.cx, ex.vp, s.name(), dynvars::Site::Temp)?;
			}
			Ok(())
		})
	}

	fn read_atom(&mut self, f: impl FnOnce(&mut Self) -> X<Val>) -> X<Val> {
		match self.replay() {
			Some(Atom::Str(None)) => return Ok(Val::Unset),
			Some(Atom::Str(Some(s))) => return Ok(Val::Str(s)),
			Some(Atom::List(items)) => return Ok(Val::List { items, star: false }),
			Some(_) | None => {},
		}
		let v = f(self)?;
		self.note(|| match &v {
			Val::Unset => Atom::Str(None),
			Val::Str(s) => Atom::Str(Some(s.clone())),
			Val::List { items, .. } => Atom::List(items.clone()),
		});
		Ok(v)
	}

	// ---- entry points ------------------------------------------------------

	/// Expand `w` to fields (splitting, quote removal).
	pub fn fields(&mut self, unit: &Arc<Unit>, w: &Word, out: &mut Vec<BString>) -> X<()> {
		self.fields_into(unit, w, out, None)
	}

	/// Expand `w` to fields like [`Self::fields`] and record the fields that
	/// need pathname expansion in `globs` (`(index in out, pattern)`), unless
	/// `set -f` is on.
	pub fn fields_glob(
		&mut self,
		unit: &Arc<Unit>,
		w: &Word,
		out: &mut Vec<BString>,
		globs: &mut Vec<(u32, BString)>,
	) -> X<()> {
		// A word whose glob characters are all quoted never needs the
		// pattern side (nor the `noglob` lookup).
		if w.noglob || self.glob_opts()?.noglob {
			return self.fields_into(unit, w, out, None);
		}
		self.fields_into(unit, w, out, Some(globs))
	}

	fn fields_into(
		&mut self,
		unit: &Arc<Unit>,
		w: &Word,
		out: &mut Vec<BString>,
		mut globs: Option<&mut Vec<(u32, BString)>>,
	) -> X<()> {
		if w.fixed && (w.noglob || globs.is_none()) {
			// Literal text is never split; with no active glob character
			// (or no pathname expansion) the field is the text itself.
			let mut field = spare(&mut self.pool);
			let mut quoted = false;
			for p in &w.parts {
				if let Part::Lit(b) | Part::Quoted(b) = p {
					quoted |= matches!(p, Part::Quoted(_));
					field.extend_from_slice(b);
				}
			}
			if quoted || !field.is_empty() || w.kind == WordKind::DeclArg {
				out.push(BString::from(field));
			} else if field.capacity() > 0 {
				self.pool.push(BString::from(field));
			}
			return Ok(());
		}
		// A quoted scalar parameter already is one complete field. Read it
		// into a recycled buffer without building a splitting/globbing sink.
		if w.braces.is_none()
			&& let Some(p) = lone_param(w)
			&& p.quoted
			&& matches!(p.op, OpIr::None)
		{
			let mut field = spare(&mut self.pool);
			if self
				.with_scalar(p, |s| field.extend_from_slice(s))?
				.is_some()
			{
				out.push(BString::from(field));
				return Ok(());
			}
			if field.capacity() > 0 {
				self.pool.push(BString::from(field));
			}
		}
		if let Some(alts) = &w.braces
			&& match self.braces {
				Some(on) => on,
				None => state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Braceexpand)?,
			} {
			for &alt in &**alts {
				self.fields_into(unit, &unit.words[alt as usize], out, globs.as_deref_mut())?;
			}
			return Ok(());
		}
		if w.kind == WordKind::DeclArg {
			// `declare a=$x`: one field, neither split nor globbed.
			let v = self.scalar(unit, w)?;
			out.push(v);
			return Ok(());
		}
		// A word of only literal text is never split: skip the `IFS` lookup.
		let expands = w
			.parts
			.iter()
			.any(|p| !matches!(p, Part::Lit(_) | Part::Quoted(_)));
		let ifs = if expands { self.ifs()? } else { None };
		let extglob = match globs {
			Some(_) => self.glob_opts()?.extglob,
			None => false,
		};
		let cap = lit_len(w);
		// Splitting is per character in a UTF-8 locale; that differs from
		// per byte only when IFS has a non-ASCII byte.
		let utf8 = ifs.as_ref().is_some_and(|s| !s.is_ascii())
			&& super::locale::is_utf8(self.k, self.cx.store, self.vp);
		let globs = globs.map(|out| GlobSink { pat: Vec::with_capacity(cap), extglob, out });
		let mut pool = std::mem::take(&mut self.pool);
		let mut cur = spare(&mut pool);
		cur.reserve(cap);
		let mut sink =
			Sink::Fields(Fields { cur, have: false, out, ifs, globs, whole_at: false, utf8, pool });
		let res = self.word(unit, w, &mut sink, false, false);
		if let Sink::Fields(f) = &mut sink {
			if res.is_ok() && f.have {
				f.end();
			}
			if f.cur.capacity() > 0 {
				f.pool.push(BString::from(std::mem::take(&mut f.cur)));
			}
			self.pool = std::mem::take(&mut f.pool);
		}
		res
	}

	/// Expand `w` without splitting (assignments, here-strings, `case`).
	pub fn scalar(&mut self, unit: &Arc<Unit>, w: &Word) -> X<BString> {
		if w.fixed {
			return Ok(BString::from(fixed_text(w).into_owned()));
		}
		if let Some(p) = lone_param(w)
			&& matches!(p.op, OpIr::None)
			&& let Some(value) = self.with_scalar(p, |s| BString::from(s))?
		{
			return Ok(value);
		}
		let mut sink = Sink::Scalar(Vec::with_capacity(lit_len(w)));
		self.word(unit, w, &mut sink, false, false)?;
		match sink {
			Sink::Scalar(b) => Ok(BString::from(b)),
			_ => unreachable!(),
		}
	}

	/// [`Self::scalar`] with tilde-prefixes expanded per `mode`, as text in
	/// double quotes when `quoted`: the word of a `${v:=w}`, an indexed
	/// array's key, a here-string.
	fn scalar_tilde(&mut self, unit: &Arc<Unit>, w: &Word, quoted: bool, mode: Tilde) -> X<BString> {
		if w.fixed {
			return Ok(BString::from(fixed_text(w).into_owned()));
		}
		let mut sink = Sink::Scalar(Vec::with_capacity(lit_len(w)));
		self.word_tilde(unit, w, &mut sink, quoted, false, mode)?;
		match sink {
			Sink::Scalar(b) => Ok(BString::from(b)),
			_ => unreachable!(),
		}
	}

	/// A here-string's word: bash expands it as an assignment's value
	/// (`expand_assignment_string_to_string`), a tilde-prefix also after each
	/// `:`, also in posix mode (5.3.20: `cat <<< a:~root` is `a:/root`,
	/// `cat <<< ~root:"x"` is `/root:x`).
	pub fn here_string(&mut self, unit: &Arc<Unit>, w: &Word) -> X<BString> {
		let outer = std::mem::replace(&mut self.rhs_word, true);
		let value = self.scalar_tilde(unit, w, false, Tilde::Colon);
		self.rhs_word = outer;
		value
	}

	/// The subscript of an element assignment (`a[k]=v`) to array `name`:
	/// arithmetic text for an indexed array, with no tilde-prefix (5.3.20:
	/// `a[~root]=1` is `a[~root]: bad array subscript`), a word for an
	/// associative one.
	pub fn assign_index(&mut self, unit: &Arc<Unit>, w: &Word, name: &[u8]) -> X<BString> {
		// The array the name reaches, a reference followed as a compound
		// assignment follows it (`declare -A m; declare -n r=m; r[~]=1` makes
		// the key `$HOME`).
		let assoc = match state::deref(&self.k.root, self.cx.store, self.vp, name)? {
			state::Deref::Plain => self.is_assoc(name)?,
			state::Deref::To { name: target, index: None } => self.is_assoc(&target)?,
			_ => false,
		};
		if assoc {
			self.scalar(unit, w)
		} else {
			self.scalar_tilde(unit, w, false, Tilde::Off)
		}
	}

	/// Expand `w` as a pattern: quoted characters come back
	/// backslash-escaped.
	pub fn pattern(&mut self, unit: &Arc<Unit>, w: &Word) -> X<BString> {
		Ok(BString::from(self.pattern_text(unit, w)?.into_owned()))
	}

	/// [`Self::pattern`], borrowed from the IR for a [`Word::fixed`] word
	/// of one unquoted part (`${s##*/}`, `[[ $x == *7 ]]`).
	fn pattern_text<'w>(&mut self, unit: &Arc<Unit>, w: &'w Word) -> X<Cow<'w, [u8]>> {
		if w.fixed {
			return Ok(fixed_pattern(w));
		}
		let mut sink = Sink::Pattern(Vec::with_capacity(lit_len(w)));
		self.word(unit, w, &mut sink, false, false)?;
		match sink {
			Sink::Pattern(b) => Ok(Cow::Owned(b)),
			_ => unreachable!(),
		}
	}

	/// Expand `w` as the right side of `=~`: quoted characters special in
	/// an ERE come back backslash-escaped (bash's `cond_expand_word` with
	/// `QGLOB_REGEXP`).
	pub fn regex(&mut self, unit: &Arc<Unit>, w: &Word) -> X<BString> {
		let mut sink = Sink::Regex(Vec::new());
		self.word(unit, w, &mut sink, false, false)?;
		match sink {
			Sink::Regex(b) => Ok(BString::from(ere_quote(&b))),
			_ => unreachable!(),
		}
	}

	/// A zsh word ([`Part::Zsh`], its tokenized text) into `sink` through
	/// zsh's expander: fields (with the words needing filename generation
	/// recorded for the glob stage), a scalar (also the `=~` side), or a
	/// pattern (zsh pattern tokens kept). Out of line: the bash word loop
	/// does not carry it.
	#[inline(never)]
	fn zsh_word(&mut self, text: &[u8], kind: WordKind, sink: &mut Sink<'_>) -> X<()> {
		match sink {
			Sink::Fields(f) => super::zsh::subst::fields(
				self,
				text,
				kind,
				f.out,
				f.globs.as_mut().map(|g| &mut *g.out),
			),
			Sink::Scalar(b) | Sink::Regex(b) => {
				let v = super::zsh::subst::scalar(self, text, kind)?;
				b.extend_from_slice(&v);
				Ok(())
			},
			Sink::Pattern(b) => {
				let v = super::zsh::subst::pattern(self, text)?;
				b.extend_from_slice(&v);
				Ok(())
			},
		}
	}

	/// A zsh here-document body (raw text, unquoted delimiter) expanded as
	/// zsh does; the redirection stage of zsh units calls it.
	pub fn zsh_heredoc(&mut self, raw: &[u8]) -> X<BString> {
		super::zsh::subst::heredoc(self, raw)
	}

	/// Evaluate zsh arithmetic text (substituted first): `$(( ))`,
	/// `(( ))`, `repeat` counts and arithmetic `for` in zsh units.
	pub fn zsh_arith(&mut self, text: &[u8]) -> X<super::zsh::math::Number> {
		super::zsh::subst::arith_value(self, text)
	}

	/// Evaluate arithmetic text (expanded first) once.
	pub fn arith(&mut self, text: &[u8]) -> X<i64> {
		let expanded = self.expand_text(text)?;
		self.arith_eval(&expanded)
	}

	/// Evaluate already-expanded arithmetic text once (array subscripts:
	/// bash does not expand `${a[$i]}`'s subscript a second time, so a
	/// value holding `$(…)` is an arithmetic error, not a command).
	pub fn arith_eval(&mut self, expanded: &[u8]) -> X<i64> {
		if let Some(a) = self.replay() {
			if let Atom::Str(Some(v)) = a {
				return Ok(std::str::from_utf8(&v)
					.ok()
					.and_then(|v| v.parse().ok())
					.unwrap_or(0));
			}
			return Ok(0);
		}
		let v = {
			let mut env = Vars {
				k:        &mut *self.k,
				cx:       &mut *self.cx,
				vp:       &mut *self.vp,
				prefix:   self.arith_cmd,
				expanded: false,
				element:  dynvars::Site::ArithElement,
			};
			arith::eval(expanded, &mut env)
		};
		match v {
			Ok(v) => {
				self.note(|| Atom::Str(Some(BString::from(v.format_into(&mut NumBuffer::new())))));
				Ok(v)
			},
			Err(e) => {
				let d = Diag::from(e);
				// `set -u`: an unset variable is fatal, as elsewhere.
				Err(if matches!(d, Diag::Unbound { .. }) {
					Stop::Fatal(d)
				} else {
					Stop::Fail(d)
				})
			},
		}
	}

	/// Expand the parameters and substitutions in arithmetic text (bash
	/// `expand_arith_string`): without a `$` or `` ` `` only quotes are
	/// removed, so subscripts are re-quoted only when something expands.
	/// Text without any of these comes back borrowed.
	pub fn expand_text<'t>(&mut self, text: &'t [u8]) -> X<Cow<'t, [u8]>> {
		if !text
			.iter()
			.any(|c| matches!(c, b'$' | b'`' | b'\\' | b'"' | b'\''))
		{
			return Ok(Cow::Borrowed(text));
		}
		let quoted = if text.contains(&b'[') && text.iter().any(|c| matches!(c, b'$' | b'`')) {
			self.quote_subscripts(text)?
		} else {
			None
		};
		let expanded =
			self.expand_arith_text(quoted.as_deref().unwrap_or(text), super::TextKind::Arith)?;
		Ok(Cow::Owned(expanded.into()))
	}

	/// `[[ -v name[sub] ]]`'s operand once its subscript is expanded here,
	/// as bash's `-v` does again (`execute_cond_node` runs it with
	/// `array_expand_once` off: `[[ -v 'a[$(echo 1)]' ]]` finds `a[1]`): an
	/// index as arithmetic text, a key of an associative array (a declared
	/// empty one, or one a name reference names, too) as a key, the result
	/// backslash-quoted for the evaluator. Here the expansion can run a
	/// command substitution and park, which the `[[ ]]` primary cannot.
	/// Any other operand comes back as it is.
	pub fn cond_v_operand(&mut self, operand: BString) -> X<BString> {
		let (Some(open), true) = (operand.find_byte(b'['), operand.ends_with(b"]")) else {
			return Ok(operand);
		};
		let (name, sub) = (&operand[..open], &operand[open + 1..operand.len() - 1]);
		// Only a `$` or `` ` `` the words' expansion left unquoted is
		// expanded here: one written in single quotes, or in the value of
		// an expansion outside any subscript (`[[ -v $ref ]]`), which bash
		// expands here too. A subscript's expansion, unquoted or in double
		// quotes, came back backslash-quoted ([`Self::arith_operand`]): its
		// value is the primary's to unquote, never expanded again.
		let mut live = false;
		let mut i = 0;
		while i < sub.len() {
			match sub[i] {
				b'\\' => i += 2,
				b'$' | b'`' => {
					live = true;
					break;
				},
				_ => i += 1,
			}
		}
		if !live || !super::is_ident(name) {
			return Ok(operand);
		}
		let target = match state::deref(&self.k.root, self.cx.store, self.vp, name)? {
			state::Deref::To { name: t, index: None } => Some(t),
			_ => None,
		};
		let assoc = self.is_assoc(target.as_ref().map_or(name, |t| t.as_slice()))?;
		let mut value = if assoc {
			self.expand_arith_text(&subscript_as_arith_text(sub), super::TextKind::ArithUnquoted)?
		} else {
			BString::from(self.expand_text(sub)?.into_owned())
		};
		// An empty index evaluates to 0, as any empty arithmetic does
		// (`[[ -v 'a[$(echo)]' ]]` asks for `a[0]`).
		if !assoc && value.is_empty() {
			value.push(b'0');
		}
		// Quoted as the words' expansion quotes a subscript's value (bash
		// `sh_backslash_quote` with `expand_array_subscript`'s table).
		let mut out = BString::from(name);
		out.push(b'[');
		for &c in value.iter() {
			if matches!(c, b'[' | b']' | b'$' | b'`' | b'~' | b'\\' | b'\'' | b'"') {
				out.push(b'\\');
			}
			out.push(c);
		}
		out.push(b']');
		Ok(out)
	}

	/// An arithmetic operand of `[[ ]]` (`-eq` … `-ge`) or the `-v`
	/// operand (bash `cond_expand_word` with `Q_ARITH`): one word, neither
	/// split nor globbed, except that each subscript (a `[` with a matching
	/// `]` and something between), unquoted or in double quotes, is
	/// expanded on its own like an unquoted word (no process substitution)
	/// and comes back backslash-quoted for the evaluator (bash
	/// `expand_array_subscript`): `assoc[$key]` and `"assoc[$key]"` with
	/// `key='x]'` are `assoc[x\]]`, and what a value holds is never
	/// expanded again (`key='$(cmd)'` runs nothing). Only text written in
	/// single quotes reaches the evaluator unquoted (`'a[$(cmd)]'` runs
	/// `cmd` there). Without `quote` (`[[ -v ]]` under
	/// `assoc_expand_once`, whose key is used as it is) the expansion comes
	/// back unquoted.
	pub fn arith_operand(&mut self, unit: &Arc<Unit>, w: &Word, quote: bool) -> X<BString> {
		let src = unit
			.nodes
			.get(w.node as usize)
			.and_then(|n| unit.source.get(n.lo as usize..n.hi as usize))
			.unwrap_or_default();
		if !src.contains(&b'[') {
			return self.scalar(unit, w);
		}
		let mut out = Vec::with_capacity(src.len() + 8);
		let mut last = 0;
		let mut i = 0;
		while i < src.len() {
			match src[i] {
				b'\\' => i += 2,
				b'\'' => {
					i = src[i + 1..]
						.iter()
						.position(|&c| c == b'\'')
						.map_or(src.len(), |n| i + n + 2);
				},
				// bash expands a double-quoted part with `Q_ARITH` too, so a
				// subscript in it is expanded and quoted as an unquoted one
				// is; the text around it is double-quoted as before.
				b'"' => {
					let close = skip_dquoted(src, i + 1).unwrap_or(src.len());
					// The double-quoted text not yet in `out`.
					let mut piece = i + 1;
					let mut j = i + 1;
					while j < close {
						match src[j] {
							b'\\' => j += 2,
							b'`' => j = skip_backquote(src, j + 1).map_or(close, |e| e + 1),
							b'$' if matches!(src.get(j + 1), Some(b'(' | b'{' | b'[')) => {
								let (open, end) = pair_of(src[j + 1]);
								j = skip_pair(src, j + 2, open, end).map_or(close, |e| e + 1);
							},
							b'[' => match skip_pair(&src[..close], j + 1, b'[', b']') {
								Some(end) if end > j + 1 => {
									if piece == i + 1 {
										out.extend_from_slice(&subscript_as_arith_text(&src[last..i]));
									}
									out.push(b'"');
									out.extend_from_slice(&src[piece..=j]);
									out.push(b'"');
									self.push_subscript(&mut out, &src[j + 1..end], quote)?;
									piece = end;
									j = end + 1;
								},
								_ => j += 1,
							},
							_ => j += 1,
						}
					}
					if piece != i + 1 {
						out.push(b'"');
						out.extend_from_slice(&src[piece..close.min(src.len())]);
						out.push(b'"');
						last = (close + 1).min(src.len());
					}
					i = close + 1;
				},
				b'`' => i = skip_backquote(src, i + 1).map_or(src.len(), |e| e + 1),
				b'$' if matches!(src.get(i + 1), Some(b'(' | b'{' | b'[')) => {
					let (open, close) = pair_of(src[i + 1]);
					i = skip_pair(src, i + 2, open, close).map_or(src.len(), |e| e + 1);
				},
				b'[' => match skip_pair(src, i + 1, b'[', b']') {
					Some(end) if end > i + 1 => {
						out.extend_from_slice(&subscript_as_arith_text(&src[last..=i]));
						self.push_subscript(&mut out, &src[i + 1..end], quote)?;
						last = end;
						i = end + 1;
					},
					_ => i += 1,
				},
				_ => i += 1,
			}
		}
		out.extend_from_slice(&subscript_as_arith_text(&src[last.min(src.len())..]));
		self.expand_arith_text(&out, super::TextKind::ArithOperand)
	}

	/// Append the subscript `sub`, expanded as an unquoted word (bash
	/// `expand_subscript_string`), to the arithmetic text `out`:
	/// backslash-quoted for the evaluator when `quote`, else escaped only
	/// for the arithmetic-text parse.
	fn push_subscript(&mut self, out: &mut Vec<u8>, sub: &[u8], quote: bool) -> X<()> {
		let expanded;
		let value = if sub
			.iter()
			.any(|c| matches!(c, b'$' | b'`' | b'\\' | b'"' | b'\''))
		{
			expanded = self
				.expand_arith_text(&subscript_as_arith_text(sub), super::TextKind::ArithUnquoted)?;
			expanded.as_slice()
		} else {
			sub
		};
		if quote {
			push_quoted_subscript(out, value);
		} else {
			for &c in value {
				// Escaped only for the arithmetic-text parse.
				if matches!(c, b'$' | b'`' | b'"' | b'\\') {
					out.push(b'\\');
				}
				out.push(c);
			}
		}
		Ok(())
	}

	/// Expand `text` parsed as arithmetic text of `kind` (`Arith`,
	/// `ArithUnquoted` or `ArithOperand`).
	fn expand_arith_text(&mut self, text: &[u8], kind: super::TextKind) -> X<BString> {
		let unit = self
			.k
			.engine
			.text_unit(
				text,
				kind,
				self.vp_mode(),
				self
					.k
					.mask
					.contains(crate::bash::event::EventKind::UnitCompiled),
			)
			.map_err(|e| Stop::Fail(Diag::Syntax { msg: e.msg }))?;
		match unit.words.last() {
			Some(word) => self.scalar(&unit, word),
			None => Ok(BString::default()),
		}
	}

	/// bash `expand_array_subscript` (arithmetic expansion, `Q_ARITH`): each
	/// array subscript in `text` (an unquoted `[` with a matching `]` and
	/// something between) is expanded on its own like an unquoted word, and
	/// its value goes back backslash-quoted (`[`, `]`, `$`, `` ` ``, `~`,
	/// `\`, `'` and `"`), so the
	/// evaluator reads it as written and never expands it again:
	/// `key='x],b[$(cmd)'; (( a[$key]++ ))` evaluates `a[x\],b\[\$(cmd)]++`.
	/// The result is arithmetic text again (the quoting is escaped for that
	/// parse); `None` when `text` has no subscript.
	fn quote_subscripts(&mut self, text: &[u8]) -> X<Option<Vec<u8>>> {
		let mut out = Vec::new();
		let mut last = 0;
		let mut i = 0;
		while i < text.len() {
			match text[i] {
				b'\\' => i += 2,
				b'`' => i = skip_backquote(text, i + 1).map_or(text.len(), |e| e + 1),
				b'$' if matches!(text.get(i + 1), Some(b'(' | b'{' | b'[')) => {
					let (open, close) = pair_of(text[i + 1]);
					i = skip_pair(text, i + 2, open, close).map_or(text.len(), |e| e + 1);
				},
				b'[' => match skip_pair(text, i + 1, b'[', b']') {
					Some(end) if end > i + 1 => {
						let sub = &text[i + 1..end];
						let value = if sub
							.iter()
							.any(|c| matches!(c, b'$' | b'`' | b'\\' | b'"' | b'\''))
						{
							self.expand_arith_text(
								&subscript_as_arith_text(sub),
								super::TextKind::ArithUnquoted,
							)?
						} else {
							BString::from(sub)
						};
						out.extend_from_slice(&text[last..=i]);
						push_quoted_subscript(&mut out, &value);
						last = end;
						i = end + 1;
					},
					_ => i += 1,
				},
				_ => i += 1,
			}
		}
		if last == 0 {
			return Ok(None);
		}
		out.extend_from_slice(&text[last..]);
		Ok(Some(out))
	}

	const fn vp_mode(&self) -> crate::bash::ids::ModeId {
		self.vp.mode
	}

	/// `IFS`; `None` when unset (default splitting).
	fn ifs(&mut self) -> X<Option<Ifs>> {
		match &self.ifs {
			IfsCache::Unset => return Ok(None),
			IfsCache::Set(ifs) => return Ok(Some(ifs.clone())),
			IfsCache::Unknown => {},
		}
		let v = state::lookup(&self.k.root, self.cx.store, self.vp, b"IFS")?
			.map(|v| Ifs::new(v.as_scalar().unwrap_or_default()));
		self.ifs = v.clone().map_or(IfsCache::Unset, IfsCache::Set);
		Ok(v)
	}

	// ---- words -------------------------------------------------------------

	/// Expand the parts of `w` into `sink`. `quoted`: the word is inside
	/// double quotes (the operator word of a quoted `${…}`); `rhs`: the
	/// word of an unquoted `${p-w}` / `${p+w}`, whose unquoted text is split
	/// like an expansion result.
	fn word(
		&mut self,
		unit: &Arc<Unit>,
		w: &Word,
		sink: &mut Sink<'_>,
		quoted: bool,
		rhs: bool,
	) -> X<()> {
		let mode = if quoted {
			Tilde::Off
		} else {
			self.tilde_mode(w.kind)?
		};
		self.word_tilde(unit, w, sink, quoted, rhs, mode)
	}

	/// [`Self::word`] with tilde-prefixes expanded per `mode`.
	fn word_tilde(
		&mut self,
		unit: &Arc<Unit>,
		w: &Word,
		sink: &mut Sink<'_>,
		quoted: bool,
		rhs: bool,
		mode: Tilde,
	) -> X<()> {
		let mut eq_seen = false;
		for (i, part) in w.parts.iter().enumerate() {
			match part {
				Part::Lit(b) if mode != Tilde::Off => {
					let at = TildeAt {
						first: i == 0,
						last: i + 1 == w.parts.len(),
						quote_follows: quote_follows(&w.parts[i + 1..]),
						mode,
					};
					self.lit_tilde(b, at, &mut eq_seen, sink, rhs)?;
				},
				// `name=(…)` as an argument of an ordinary command (`eval`):
				// bash expands it as plain text, `(`, the elements' words with
				// their `[key]=`, spaces between, `)`.
				Part::Compound(elems) if w.kind != WordKind::DeclArg => {
					sink.lit(b"(", false);
					for (j, e) in elems.iter().enumerate() {
						if j > 0 {
							sink.lit(b" ", false);
						}
						if let Some(key) = e.key {
							sink.lit(b"[", false);
							self.word(unit, &unit.words[key as usize], sink, quoted, rhs)?;
							sink.lit(if e.append { b"]+=" } else { b"]=" }, false);
						}
						self.word(unit, &unit.words[e.value as usize], sink, quoted, rhs)?;
					}
					sink.lit(b")", false);
				},
				Part::Zsh(t) => self.zsh_word(t, w.kind, sink)?,
				_ => {
					// bash's `PF_ASSIGNRHS`: a `${…}` in an assignment's value
					// (`W_ASSIGNMENT`/`W_ASSIGNRHS`: an assignment statement, a
					// declaration builtin's argument after its `=`, a here-string,
					// or a word that is itself such a value), not an indexed
					// array's element. In posix mode that word still has an
					// assignment's leading prefix, but starts none after a `:`
					// (subst.c:11452: it has no `W_TILDEEXP`).
					let value = matches!(part, Part::Param(_))
						&& !quoted
						&& !self.indexed_element
						&& (self.rhs_word
							|| w.kind == WordKind::Assign
							|| (w.kind == WordKind::DeclArg && eq_seen));
					let outer = std::mem::replace(&mut self.assign_operand, value);
					let done = self.part(unit, part, sink, quoted, rhs);
					self.assign_operand = outer;
					done?;
				},
			}
		}
		Ok(())
	}

	/// Where a `kind` word expands tilde-prefixes (bash expands them after
	/// `=` and `:` in assignment-like arguments only outside posix mode).
	fn tilde_mode(&mut self, kind: WordKind) -> X<Tilde> {
		Ok(match kind {
			WordKind::Text => Tilde::Off,
			WordKind::Plain => Tilde::Start,
			WordKind::Assign => Tilde::Colon,
			WordKind::DeclArg => Tilde::EqColon,
			WordKind::AssignArg => {
				if state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Posix)? {
					Tilde::Start
				} else {
					Tilde::EqColon
				}
			},
		})
	}

	/// An unquoted literal part with its tilde-prefixes expanded. In an
	/// assignment context (and a `${v:=w}` word) a prefix runs to the first
	/// `/` or `:`, and one that does not end inside this part (a quoted or
	/// expanded part follows) stays literal. In an ordinary word it runs to
	/// the first `/` or the word's end, a quote before that keeps it literal
	/// (`bash_tilde_find_word`), and the user name ends at its first `:`
	/// (`bash_tilde_suffixes`): `~root:x` is `/root:x`, `~root:"x"` stays.
	/// Only an assignment context starts a prefix after a `:`. One that
	/// names no known directory stays literal. `eq_seen`: the word's first
	/// `=` has passed.
	fn lit_tilde(
		&mut self,
		b: &[u8],
		at: TildeAt,
		eq_seen: &mut bool,
		sink: &mut Sink<'_>,
		rhs: bool,
	) -> X<()> {
		let leading = matches!(at.mode, Tilde::Start | Tilde::Lead);
		if !b.contains(&b'~') || (leading && !(at.first && b[0] == b'~')) {
			*eq_seen |= b.contains(&b'=');
			Self::lit_text(sink, b, rhs);
			return Ok(());
		}
		let assign = at.mode != Tilde::Start;
		let after_colon = matches!(at.mode, Tilde::Colon | Tilde::EqColon);
		let mut done = 0;
		let mut cand = at.first;
		let mut j = 0;
		while j < b.len() {
			let c = b[j];
			if cand && c == b'~' {
				let end = if assign {
					b[j + 1..]
						.iter()
						.position(|&d| d == b'/' || d == b':')
						.map(|k| j + 1 + k)
						.or_else(|| at.last.then_some(b.len()))
				} else {
					let slash = b[j + 1..]
						.iter()
						.position(|&d| d == b'/')
						.map(|k| j + 1 + k);
					let prefix = slash.or_else(|| (at.last || !at.quote_follows).then_some(b.len()));
					prefix.and_then(|p| match b[j + 1..p].iter().position(|&d| d == b':') {
						Some(k) => Some(j + 1 + k),
						// Without a `:` a prefix that runs into an expansion
						// names no user.
						None => (slash.is_some() || at.last).then_some(p),
					})
				};
				if let Some(end) = end
					&& let Some(dir) = self.tilde(&b[j + 1..end])?
				{
					Self::lit_text(sink, &b[done..j], rhs);
					sink.lit(&dir, true);
					done = end;
					j = end;
					cand = false;
					continue;
				}
			}
			cand = match c {
				b':' => after_colon,
				b'=' if !*eq_seen => {
					*eq_seen = true;
					at.mode == Tilde::EqColon
				},
				_ => false,
			};
			j += 1;
		}
		Self::lit_text(sink, &b[done..], rhs);
		Ok(())
	}

	/// Unquoted literal text (split like an expansion inside `rhs` words).
	fn lit_text(sink: &mut Sink<'_>, b: &[u8], rhs: bool) {
		if rhs {
			sink.value(b, false);
		} else {
			sink.lit(b, false);
		}
	}

	/// The directory of tilde-prefix `~user`: `$HOME` (the user database
	/// when unset), `$PWD`, `$OLDPWD`, a directory stack entry, or the user's
	/// home from the password database (bash's `tilde_expand_word`,
	/// `getpwnam`; zsh's lookup, which knows only the current user on a host
	/// without a database); `None` leaves the prefix literal.
	fn tilde(&mut self, user: &[u8]) -> X<Option<BString>> {
		let var: &[u8] = match user {
			b"" => b"HOME",
			b"+" => b"PWD",
			b"-" => b"OLDPWD",
			// `~N`, `~+N`, `~-N`: directory stack entries.
			_ if {
				let digits = user
					.strip_prefix(b"+")
					.or_else(|| user.strip_prefix(b"-"))
					.unwrap_or(user);
				!digits.is_empty() && digits.iter().all(u8::is_ascii_digit)
			} =>
			{
				return Ok(super::builtins::dirstack::tilde(self.k, self.cx.store, self.vp, user)?);
			},
			_ => return super::zsh::nameddir::user_home(self, user),
		};
		let v = state::lookup(&self.k.root, self.cx.store, self.vp, var)?
			.and_then(|v| v.as_scalar().map(BString::from));
		Ok(match (v, user) {
			(Some(v), _) => Some(v),
			// bash `sh_get_home_dir`: the password database entry's home, `/`
			// for a user without one.
			(None, b"") => {
				let home = self.cx.host.user().home;
				Some(if home.is_empty() {
					BString::from("/")
				} else {
					home
				})
			},
			(None, _) => None,
		})
	}

	fn part(
		&mut self,
		unit: &Arc<Unit>,
		part: &Part,
		sink: &mut Sink<'_>,
		inq: bool,
		rhs: bool,
	) -> X<()> {
		match part {
			Part::Lit(b) if inq => sink.lit(b, true),
			Part::Lit(b) => Self::lit_text(sink, b, rhs),
			Part::Quoted(b) => sink.lit(b, true),
			Part::Param(p) => {
				// bash's `extract_dollar_brace_string` re-parses what the
				// `${ … }` holds even where it does not expand it. The
				// `${ … }` test first: `reports_due` reads every job, which a
				// plain `$name` beside thousands of kept jobs must not pay.
				if param_reparsed(unit, p) && super::killed::reports_due(self.vp) {
					super::killed::expanded(self.k, self.cx, self.vp, self.line);
				}
				if let Some(r) = &p.reread {
					self.reread(unit, &r.whole)?;
				}
				self.param(unit, p, sink, inq || p.quoted, rhs)?;
			},
			Part::Reread(texts) => self.reread(unit, texts)?,
			Part::Comsub { entry, kind, quoted, text } => {
				let out = self.comsub(unit, *entry, *kind, *text)?;
				sink.value(&out, inq || *quoted);
			},
			Part::Arith { text, quoted, reread } => {
				if let Some(texts) = reread {
					self.reread(unit, texts)?;
				}
				let v = match self.arith(text) {
					// posix mode: an arithmetic expansion error exits a
					// non-interactive shell (subst.c `expand_word_error` path).
					Err(Stop::Fail(d @ (Diag::Arith { .. } | Diag::ArithSubscript { .. })))
						if state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Posix)? =>
					{
						return Err(Stop::Fatal(d));
					},
					v => v?,
				};
				sink.value(v.format_into(&mut NumBuffer::new()).as_bytes(), inq || *quoted);
			},
			Part::ProcSub { entry, output, text } => {
				// Logged, so a replay after a command substitution parks does
				// not start it twice.
				let path = if let Some(Atom::Str(Some(p))) = self.replay() {
					p
				} else {
					super::killed::expanded(self.k, self.cx, self.vp, self.line);
					self.reecho(unit, *text)?;
					// Written before the child writes, as bash does before it
					// forks ([`super::exec::start_sub`]).
					if !self.vp.out.is_empty() {
						let _ = super::exec::flush_out(self.k, self.vp);
					}
					let Some(p) =
						super::exec::start_procsub(self.k, self.vp, self.cx, unit, *entry, *output)
					else {
						return Err(Stop::ForkFailed);
					};
					self.note(|| Atom::Str(Some(p.clone())));
					p
				};
				sink.lit(&path, true);
			},
			Part::Compound(elems) => {
				// Declaration builtins re-read `name=(…)` from this text
				// (pathname expansion of its words goes through
				// [`Self::decl_compound`] instead).
				let mut out = Vec::with_capacity(elems.len());
				self.compound(unit, elems, &mut out, None, false)?;
				sink.lit(&compound_text(&out), true);
			},
			Part::BadSubst(text, value) => {
				return Err(Stop::Fail(Diag::BadSubst { text: self.bad_text(text, *value) }));
			},
			Part::Zsh(t) => self.zsh_word(t, WordKind::Plain, sink)?,
			Part::AnsiC(raw) => {
				let cs = super::locale::charset(self.k, self.cx.store, self.vp);
				let s = crate::bash::ir::ansi_c_with(raw, &mut |code, out| {
					super::locale::push_code_point(cs, code, out);
				});
				sink.lit(&s, true);
			},
			Part::ComsubSyntax { line, msg } => {
				return Err(Stop::Fail(Diag::ComsubSyntax {
					line: self.line + line,
					msg:  msg.clone(),
				}));
			},
		}
		Ok(())
	}

	/// A command substitution: its finished output on a replay, else
	/// [`Stop::Sub`] to start it. `text` (`None` for a backquote) is what
	/// bash re-parses in the shell first, through `shell_getc`
	/// (`xparse_dolparen`): the background jobs a signal killed are reported
	/// then ([`super::killed::expanded`]), and under `set -v` the
	/// here-documents in it are echoed again ([`Self::reecho`]).
	fn comsub(
		&mut self,
		unit: &Arc<Unit>,
		entry: u32,
		form: ComsubForm,
		text: Option<u32>,
	) -> X<BString> {
		// A `$( )` with no command (`$()`, `$( )`, only comments or blank
		// lines, empty backquotes) runs nothing: bash's `command_substitute`
		// returns at once, without a fork, and leaves `$?` alone (`false;
		// echo "$( )" $?` prints 1). So no vproc is made and nothing is
		// logged; none is needed with no vpid left either. Only bash words
		// come here: a zsh unit's words are `Part::Zsh`, whose `$( )` zsh
		// forks for (zsh 5.9 under `ulimit -u 1`).
		if form == ComsubForm::Fork
			&& unit
				.ops
				.get(entry as usize)
				.is_some_and(|op| op.code == Opcode::SubExit)
		{
			return Ok(BString::default());
		}
		// A word compiled as unable to park (no replay log) can still meet
		// a command substitution in run-time text (a nameref's subscript,
		// `declare -n r='a[$(cmd)]'`). The executor logs every finished
		// substitution and nothing else is logged, so the outputs come back
		// in order; the expansion before it runs again.
		let atom = if self.record {
			self.replay()
		} else {
			let atom = self.log.get(self.cursor).cloned();
			self.cursor += usize::from(atom.is_some());
			atom
		};
		// bash echoes the here-documents of the text as it parses it, before
		// it forks: once, logged before the output, so a run again before the
		// child started (a held signal parked the op) finds the echo done.
		let doc = self.vp.mode.dialect() == crate::bash::ids::Dialect::Bash
			&& text
				.and_then(|i| unit.strs.get(i as usize))
				.is_some_and(|t| t.windows(2).any(|w| w == b"<<"));
		let echoed = doc && self.record && matches!(atom, Some(Atom::Done));
		let atom = if echoed { self.replay() } else { atom };
		if let Some(Atom::Sub { out, status }) = atom {
			self.sub_status = Some(status);
			self.vp.status = status;
			Ok(out)
		} else {
			if let Some(i) = text {
				super::killed::expanded(self.k, self.cx, self.vp, self.line);
				if doc && !echoed {
					if !(false && form == ComsubForm::Fork) && !(true && form != ComsubForm::Fork) {
						self.reecho(unit, i)?;
					}
					self.note(|| Atom::Done);
				}
			}
			Err(Stop::Sub { unit: Arc::clone(unit), entry, form, text })
		}
	}

	/// Under `set -v`, echo the here-documents of substitution text `strs`
	/// entry `i` of `unit` as bash's parse of it does
	/// ([`super::verbose::reread`]).
	fn reecho(&mut self, unit: &Arc<Unit>, i: u32) -> X<()> {
		if self.vp.mode.dialect() != crate::bash::ids::Dialect::Bash
			|| !super::verbose::on(&mut self.k.root, self.cx.store, self.vp)
		{
			return Ok(());
		}
		let Some(text) = unit.strs.get(i as usize) else {
			return Ok(());
		};
		let feat = super::exec::features(self.k, self.cx.store, self.vp)?;
		super::verbose::write(self.vp, super::verbose::reread(text, feat));
		Ok(())
	}

	/// Run `f`, an echo of here-documents ([`Self::reecho`]), once per
	/// expansion: a side effect in a recorded one ([`Self::effect`]), so a
	/// run again after the expansion parked (a substitution, a wait for
	/// `$!`'s job, a held signal) does not echo again; in one that is not,
	/// only where nothing is logged after it yet.
	fn echo_once(&mut self, f: impl FnOnce(&mut Self) -> X<()>) -> X<()> {
		if self.record {
			return self.effect(f);
		}
		if self.cursor < self.log.len() {
			return Ok(());
		}
		f(self)
	}

	/// [`Self::reecho`] for each of substitution texts `texts`, which bash
	/// parses again as it extracts the text holding them (a double-quoted
	/// string, a `${…}`, a word it brace-expands), once per expansion
	/// ([`Self::echo_once`]).
	fn reread(&mut self, unit: &Arc<Unit>, texts: &[u32]) -> X<()> {
		if texts.is_empty() || self.vp.mode.dialect() != crate::bash::ids::Dialect::Bash {
			return Ok(());
		}
		self.echo_once(|s| {
			for &i in texts {
				s.reecho(unit, i)?;
			}
			Ok(())
		})
	}

	/// bash brace-expands the words of a command (`words`, `words`
	/// indices) before any of them expands: whether it does is decided
	/// there, once, for every word ([`Self::braces`]; a `${ set +B; }` in
	/// an earlier word changes nothing, and a run again after a park follows
	/// the first pass, [`Atom::Branch`]). The scan of each word with a `{`
	/// parses the substitutions it meets again ([`Word::reread`]): under
	/// `set -v` each parse echoes their here-documents, once.
	pub fn brace_rereads(&mut self, unit: &Arc<Unit>, words: &[u32]) -> X<()> {
		if self.vp.mode.dialect() != crate::bash::ids::Dialect::Bash
			|| !words.iter().any(|&w| {
				let w = &unit.words[w as usize];
				w.braces.is_some() || w.reread.is_some()
			}) {
			return Ok(());
		}
		let on = self.brace_decision()?;
		self.braces = Some(on);
		if !on
			|| !words
				.iter()
				.any(|&w| unit.words[w as usize].reread.is_some())
		{
			return Ok(());
		}
		self.echo_once(|s| {
			for &w in words {
				for &i in unit.words[w as usize].reread.iter().flatten() {
					s.reecho(unit, i)?;
				}
			}
			Ok(())
		})
	}

	/// `braceexpand` as the first pass of the expansion read it: logged, and
	/// taken from the log on a run again.
	fn brace_decision(&mut self) -> X<bool> {
		if let Some(atom) = self.replay() {
			if let Atom::Branch(on) = atom {
				return Ok(on);
			}
			self.cursor -= 1;
		}
		let on = state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Braceexpand)?;
		self.note(|| Atom::Branch(on));
		Ok(on)
	}

	/// The `-`, `=` or `+` word of `${…}` `p` expanded as if double-quoted:
	/// bash extracts it as a double-quoted string first
	/// (`parameter_brace_expand_rhs`), parsing its substitutions again.
	fn rhs_reread(&mut self, unit: &Arc<Unit>, p: &ParamIr) -> X<()> {
		match &p.reread {
			Some(r) if !r.rhs.is_empty() => self.reread(unit, &r.rhs),
			_ => Ok(()),
		}
	}

	// ---- parameters --------------------------------------------------------

	/// One parameter expansion, its operator kept in [`Self::dyn_op`]
	/// while it reads: a read of bash code's special `RANDOM` or `SECONDS`
	/// makes the lookups bash makes for that operator.
	fn param(
		&mut self,
		unit: &Arc<Unit>,
		p: &ParamIr,
		sink: &mut Sink<'_>,
		quoted: bool,
		rhs: bool,
	) -> X<()> {
		let op = match &p.op {
			OpIr::Length => dynvars::Op::Length,
			OpIr::Transform(b'a' | b'A') => dynvars::Op::Attrs,
			OpIr::Substr { .. }
			| OpIr::Trim { .. }
			| OpIr::Replace { .. }
			| OpIr::Case { .. }
			| OpIr::Transform(_) => dynvars::Op::Operator,
			_ => dynvars::Op::Value,
		};
		let outer = std::mem::replace(&mut self.dyn_op, op);
		let res = self.param_op(unit, p, sink, quoted, rhs);
		self.dyn_op = outer;
		res
	}

	fn param_op(
		&mut self,
		unit: &Arc<Unit>,
		p: &ParamIr,
		sink: &mut Sink<'_>,
		quoted: bool,
		rhs: bool,
	) -> X<()> {
		match &p.op {
			OpIr::Length => {
				if let Some(n) = self.with_scalar(p, |s| s.chars().count())? {
					sink.value(n.format_into(&mut NumBuffer::new()).as_bytes(), quoted);
					return Ok(());
				}
				// bash `array_length_reference`: with `set -u`, `${#a[i]}` and
				// `${#a[@]}` need `a` to be a set array (`a: unbound variable`
				// for `[@]`, `a[i]: …` otherwise, even for a set scalar); an
				// unset element of a set array has length 0.
				if let (ParamRef::Var(name), Some(index), false) = (&p.param, &p.index, p.indirect)
					&& !is_dynamic(name)
					&& self.nounset()?
					&& state::lookup(&self.k.root, self.cx.store, self.vp, name)?
						.is_none_or(|v| matches!(v.value, VarValue::Str(_)))
				{
					let name = match index {
						SubIr::At | SubIr::Star => name.clone(),
						SubIr::Expr(_) => Self::unbound_name(unit, p, false),
					};
					return Err(Stop::Fatal(Diag::Unbound { name }));
				}
				let n = match self.value(unit, p)? {
					Val::Unset if matches!(p.index, Some(SubIr::Expr(_))) => 0,
					Val::Unset => {
						self.check_unset(unit, p)?;
						0
					},
					Val::Str(s) => s.chars().count(),
					Val::List { items, .. } => items.len(),
				};
				sink.value(n.format_into(&mut NumBuffer::new()).as_bytes(), quoted);
			},
			OpIr::Indirect
				if matches!(p.param, ParamRef::Status | ParamRef::Count)
					&& state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Posix)? =>
			{
				// posix mode: `${!?}` is `$!` with `?`, `${!#}` is `$!` with
				// an empty `#` pattern.
				let v = self.read_atom(|ex| ex.special(&ParamRef::LastBg))?;
				if matches!(v, Val::Unset) && matches!(p.param, ParamRef::Status) {
					return Err(Stop::Fatal(Diag::ParamUnset {
						name: BString::from("!"),
						msg:  BString::from("parameter not set"),
					}));
				}
				self.push(sink, v, quoted, rhs)?;
			},
			OpIr::Indirect => {
				let v = self.indirect(unit, p)?;
				// `set -u`: `!x: unbound variable` when the name `x` holds
				// (or the element `${!a[7]}`) is unset.
				if matches!(v, Val::Unset) && matches!(p.param, ParamRef::Var(_)) && self.nounset()? {
					return Err(Stop::Fatal(Diag::Unbound { name: Self::unbound_name(unit, p, true) }));
				}
				self.push(sink, v, quoted, rhs)?;
			},
			OpIr::PrefixNames { star } => {
				let ParamRef::Var(prefix) = &p.param else {
					return Err(Stop::Fail(Diag::BadSubst { text: BString::from("${!}") }));
				};
				let prefix = prefix.clone();
				let names = self.read_atom(|ex| {
					let vars =
						state::scan(&ex.k.root, ex.cx.store, ex.vp, crate::bash::store::Table::Var)?;
					let mut items: Vec<BString> = vars
						.into_iter()
						.filter_map(|(k, _)| match k {
							crate::bash::store::KeyBuf::Var(n) if n.starts_with(prefix.as_slice()) => {
								Some(n)
							},
							_ => None,
						})
						.collect();
					// bash's dynamic variables this shell keeps no variable for.
					dynvars::with_listed(ex.k, ex.cx.store, ex.vp, &mut items)?;
					items.retain(|n| n.starts_with(prefix.as_slice()));
					Ok(Val::List { items, star: false })
				})?;
				let items = match names {
					Val::List { items, .. } => items,
					_ => Vec::new(),
				};
				self.push(sink, Val::List { items, star: *star }, quoted, rhs)?;
			},
			OpIr::Default { colon, word } | OpIr::Alt { colon, word } => {
				let v = self.value(unit, p)?;
				let unset = self.unset_or_null(&v, *colon)?;
				let alt = matches!(p.op, OpIr::Alt { .. });
				if unset == alt {
					// The value itself; for a `+` not taken that is the unset
					// or null value (a quoted null inside "…", nothing for an
					// empty `"$@"`).
					self.push(sink, v, quoted, rhs)?;
				} else {
					self.rhs_reread(unit, p)?;
					self.op_word(unit, &unit.words[*word as usize], sink, quoted)?;
				}
			},
			OpIr::Assign { colon, word } => {
				// `${a[k]:=v}` assigns that element; the subscript is
				// evaluated once.
				// `${A[@]:=v}` on an associative array assigns the key `@`
				// when the whole value is unset or null; on an indexed one
				// it is a bad subscript (bash `parameter_brace_expand_rhs`).
				let mut whole = false;
				let key = match (&p.param, &p.index) {
					(ParamRef::Var(n), Some(SubIr::Expr(w))) if !p.indirect => {
						let assoc = self.is_assoc(n)?;
						Some(self.subscript(unit, *w, assoc)?)
					},
					(ParamRef::Var(_), Some(sub @ (SubIr::At | SubIr::Star))) if !p.indirect => {
						let at: &[u8] = if matches!(sub, SubIr::At) { b"@" } else { b"*" };
						whole = true;
						Some(BString::from(at))
					},
					_ => None,
				};
				let v = match (&key, &p.param) {
					(Some(_), ParamRef::Var(_)) if whole => self.value(unit, p)?,
					(Some(k), ParamRef::Var(n)) => {
						let (n, k) = (n.clone(), k.clone());
						self.read_atom(|ex| ex.var_value(&n, Some(k.as_slice()), false))?
					},
					_ => self.value(unit, p)?,
				};
				if self.unset_or_null(&v, *colon)? {
					let ParamRef::Var(name) = &p.param else {
						let shown = Self::param_text(p);
						return Err(Stop::Fail(Diag::CannotAssign { text: shown }));
					};
					if whole && !self.is_assoc(name)? {
						let mut shown = name.clone();
						shown.push(b'[');
						if let Some(k) = key.as_deref() {
							shown.extend_from_slice(k);
						}
						shown.push(b']');
						return Err(Stop::Fail(Diag::Usage {
							msg: format!("{}: bad array subscript", shown.as_bstr()).into(),
						}));
					}
					// bash expands the word as an assignment's value with no
					// tilde-prefix after a `:` (`W_ASSIGNRHS|W_NOASSNTILDE`,
					// subst.c:4494): `${v:=~root:"x"}` assigns `/root:x`,
					// `x=${v:=a:~root}` keeps `a:~root`. In double quotes it is
					// double-quoted text, a `${w:-~u}` in it too (5.3.20:
					// `"${v:=${w:-~root}}"` assigns `~root`).
					self.rhs_reread(unit, p)?;
					let w = &unit.words[*word as usize];
					let value = if quoted {
						self.scalar_tilde(unit, w, true, Tilde::Off)?
					} else {
						let outer = std::mem::replace(&mut self.rhs_word, true);
						// The assignment's own word is no element of an indexed
						// array (5.3.20: `a=([0]=${v:=${w:-a:~root}})` assigns
						// `a:/root`).
						let outer_element = std::mem::replace(&mut self.indexed_element, false);
						let value = self.scalar_tilde(unit, w, false, Tilde::Lead);
						self.rhs_word = outer;
						self.indexed_element = outer_element;
						value?
					};
					let name = name.clone();
					let stored = value.clone();
					let sub = key.as_ref().map(|k| k.as_slice());
					// A reference with no target takes the value as the name
					// it refers to (`declare -n r; ${r:=RANDOM}`), and bash
					// expands to that name (the reference's own value), not
					// the variable it now names: no `RANDOM` lookup.
					let unset_ref = sub.is_none()
						&& state::lookup_declared(&self.k.root, self.cx.store, self.vp, &name)?
							.is_some_and(|v| {
								v.attrs.contains(Attrs::NAMEREF) && v.attrs.contains(Attrs::INVISIBLE)
							});
					self.effect(|ex| ex.assign_scalar(&name, sub, stored))?;
					// The value as stored: attributes may have changed it
					// (`declare -i a; ${a:=4+3}` is 7).
					let value = match self.read_atom(|ex| {
						if unset_ref {
							Ok(Val::Str(value.clone()))
						} else {
							ex.var_value(&name, sub, false)
						}
					})? {
						Val::Str(s) => s,
						_ => value,
					};
					let new_ifs = (name.as_slice() == b"IFS").then(|| Ifs::new(&value));
					self.push(sink, Val::Str(value), quoted, rhs)?;
					if let Some(ifs) = new_ifs {
						// This result splits with the old value; later
						// expansions in the word split and join with the new
						// one (`${*}${IFS=}${*}${IFS:=-}"${*}"`).
						self.ifs = IfsCache::Set(ifs.clone());
						if let Sink::Fields(f) = &mut *sink {
							f.ifs = Some(ifs);
						}
					}
				} else {
					self.push(sink, v, quoted, rhs)?;
				}
			},
			OpIr::Error { colon, word } => {
				let v = self.value(unit, p)?;
				if self.unset_or_null(&v, *colon)? {
					let msg = match word {
						Some(w) => self.scalar(unit, &unit.words[*w as usize])?,
						None if *colon => BString::from("parameter null or not set"),
						None => BString::from("parameter not set"),
					};
					// bash names the parameter as written: `x[$i]`, `u[@]`,
					// `!v` (`parameter_brace_expand_error`).
					let mut name = Self::unbound_name(unit, p, p.indirect);
					match p.index {
						Some(SubIr::At) => name.extend_from_slice(b"[@]"),
						Some(SubIr::Star) => name.extend_from_slice(b"[*]"),
						_ => {},
					}
					return Err(Stop::Fatal(Diag::ParamUnset { name, msg }));
				}
				self.push(sink, v, quoted, rhs)?;
			},
			OpIr::None => {
				if self.with_scalar(p, |s| sink.value(s, quoted))?.is_some() {
					return Ok(());
				}
				let v = self.value(unit, p)?;
				if matches!(v, Val::Unset) {
					self.check_unset(unit, p)?;
				}
				self.push(sink, v, quoted, rhs)?;
			},
			OpIr::Substr { offset, len } => {
				let v = self.value(unit, p)?;
				if matches!(v, Val::Unset) {
					// bash evaluates neither expression of an unset parameter.
					self.check_unset(unit, p)?;
					return self.push(sink, v, quoted, rhs);
				}
				let indices = self.slice_indices(p)?;
				// bash names the parameter in arithmetic errors here:
				// `x: %: arithmetic syntax error…`.
				let named = |e: Stop| match e {
					Stop::Fail(Diag::Arith { expr, msg, token }) => {
						let mut shown = Self::substr_name(p);
						shown.extend_from_slice(b": ");
						shown.extend_from_slice(&expr);
						Stop::Fail(Diag::Arith { expr: shown, msg, token })
					},
					other => other,
				};
				let off = self.arith(offset).map_err(named)?;
				// bash quotes the length expression as written.
				let negative =
					|| Stop::Fail(Diag::SubstrNegative { expr: len.clone().unwrap_or_default() });
				let len = match len {
					Some(expr) => Some(self.arith(expr).map_err(named)?),
					None => None,
				};
				let at_list = matches!(p.param, ParamRef::At | ParamRef::Star) && p.index.is_none();
				// `${s[@]:o:l}` of a scalar `s` is a substring of its value.
				let scalar = self.scalar_element_list(p)?;
				let v = match v {
					Val::List { mut items, .. } if scalar && items.len() == 1 => {
						Val::Str(items.swap_remove(0))
					},
					v => v,
				};
				let out = match v {
					Val::Unset => Val::Unset,
					Val::Str(text) => {
						let chars: Vec<char> = text.chars().collect();
						if let Some((start, end)) = slice_bounds(chars.len(), off, len) {
							Val::Str(BString::from(chars[start..end].iter().collect::<String>()))
						} else {
							if len.is_some_and(|count| count < 0) {
								return Err(negative());
							}
							Val::Str(BString::default())
						}
					},
					// A list takes no negative length (`${@:1:-1}` is an error).
					Val::List { .. } if len.is_some_and(|count| count < 0) => return Err(negative()),
					Val::List { items, star } => {
						// `${@:0}` starts at `$0`.
						let mut all = items;
						if at_list {
							all.insert(0, state::dollar0(self.cx.store, self.vp, &self.k.argv0)?);
						}
						// bash `array_subrange`: the offset into an indexed array
						// is an index (a negative one counts from one past the
						// largest index); the slice starts at the first set
						// element at or after it.
						let off = match indices {
							Some(idx) if idx.len() == all.len() => {
								let end = idx.last().map_or(0, |&max| max + 1);
								let at = if off < 0 { off + end } else { off };
								(0..=end)
									.contains(&at)
									.then(|| idx.partition_point(|&i| i < at) as i64)
							},
							_ => Some(off),
						};
						match off.and_then(|off| slice_bounds(all.len(), off, len)) {
							Some((start, end)) => Val::List { items: all[start..end].to_vec(), star },
							None => Val::List { items: Vec::new(), star },
						}
					},
				};
				// bash quirk: unquoted `${*:o}` / `${a[*]:o}` assigned with a
				// null IFS goes through `parameter_brace_substring` →
				// `pos_params`/`array_subrange` + `string_list_dollar_star`
				// (subst.c), whose result later meets `remove_quoted_nulls`,
				// which drops 0x7f (bash's CTLNUL marker) as a quoted null:
				// `IFS=; set -- $'\177'; v=${*:1}` leaves `v` empty.
				let out = match out {
					Val::List { items, star: true }
						if !quoted
							&& !matches!(sink, Sink::Fields(_))
							&& self.ifs()?.is_some_and(|s| s.is_empty()) =>
					{
						let items = items
							.into_iter()
							.map(|s| BString::from(s.replace(b"\x7f", b"")))
							.collect();
						Val::List { items, star: true }
					},
					other => other,
				};
				self.push(sink, out, quoted, rhs)?;
			},
			OpIr::Trim { suffix, longest, pat } => {
				let pat_word = &unit.words[*pat as usize];
				// A literal pattern has no side effects, so it may expand
				// before the value is read in place.
				if pat_word
					.parts
					.iter()
					.all(|p| matches!(p, Part::Lit(_) | Part::Quoted(_)))
				{
					let pat = self.pattern_text(unit, pat_word)?;
					let pattern = self.compile(&pat)?;
					if let Some(out) = self.with_scalar(p, |s| trim(s, &pattern, *suffix, *longest))? {
						sink.value(&out, quoted);
						return Ok(());
					}
				}
				let v = self.value(unit, p)?;
				if matches!(v, Val::Unset) {
					self.check_unset(unit, p)?;
				}
				let pat = self.pattern_text(unit, &unit.words[*pat as usize])?;
				let pattern = self.compile(&pat)?;
				let out = map_val(v, |s| trim(s, &pattern, *suffix, *longest));
				self.push(sink, out, quoted, rhs)?;
			},
			OpIr::Replace { mode, pat, rep } => {
				if let Some(r) = &p.reread {
					self.reread(unit, &r.pat)?;
				}
				let v = self.value(unit, p)?;
				if matches!(v, Val::Unset) {
					self.check_unset(unit, p)?;
				}
				let pat = self.pattern_text(unit, &unit.words[*pat as usize])?;
				let rep = match rep {
					Some(r) => Some(self.replacement_text(unit, &unit.words[*r as usize])?),
					None => None,
				};
				// bash 4.4+: pattern replacement honours `nocasematch`.
				let nocase =
					state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Nocasematch)?;
				let pattern = self.compile_with(&pat, nocase)?;
				let out = map_val(v, |s| {
					replace(s, &pattern, pat.is_empty(), *mode, rep.as_ref().map(|r| r.as_slice()))
				});
				self.push(sink, out, quoted, rhs)?;
			},
			OpIr::Case { mode, all, pat } => {
				let v = self.value(unit, p)?;
				if matches!(v, Val::Unset) {
					self.check_unset(unit, p)?;
				}
				let pattern = match pat {
					Some(w) => {
						let pat = self.pattern_text(unit, &unit.words[*w as usize])?;
						Some(self.compile(&pat)?)
					},
					None => None,
				};
				let out = map_val(v, |s| case_convert(s, *mode, *all, pattern.as_deref()));
				self.push(sink, out, quoted, rhs)?;
			},
			OpIr::Transform(op) => {
				// `${!v@op}` applies the operator to the variable `v` names,
				// attributes included.
				let target = if p.indirect {
					self.indirect_target(p)?
				} else {
					None
				};
				let q = target.as_ref().unwrap_or(p);
				if matches!(*op, b'a' | b'A') {
					self.sub_looks = 2;
				}
				let v = self.value(unit, q);
				self.sub_looks = 1;
				let v = v?;
				// `set -u`: an unset value is an error, except that `@a` and
				// `@A` of a whole variable need only some element
				// (`declare -a a=([1]=x); ${a@a}` is fine, `${a@Q}`,
				// `${a[7]@a}` and `declare -a a=(); ${a@a}` are not).
				let attrs_only = matches!(*op, b'a' | b'A') && q.index.is_none();
				if matches!(v, Val::Unset) && !(attrs_only && self.has_elements(q)?) {
					self.check_unset(unit, p)?;
				}
				let out = self.transform(q, v, *op)?;
				self.push(sink, out, quoted, rhs)?;
			},
			OpIr::BadTransform(text, value, attrs) => {
				// bash `parameter_brace_transform` without a valid operator.
				// `set -u` comes first for an unset value, whatever the
				// operator (`check_unset` exempts `$@` and `$*`). A null value
				// (unset, or the empty list of `$@`, `$*` or `${a[@]}`) is
				// nothing unless the operator starts with `a`/`A`; anything
				// else is a bad substitution, fatal unless the shell is
				// interactive.
				let v = self.value(unit, p)?;
				if matches!(v, Val::Unset) {
					self.check_unset(unit, p)?;
				}
				let null = match &v {
					Val::Unset => true,
					Val::List { items, .. } => items.is_empty(),
					Val::Str(_) => false,
				};
				if null && !attrs {
					self.push(sink, v, quoted, rhs)?;
					return Ok(());
				}
				let interactive = matches!(
					state::record(
						self.cx.store,
						self.vp,
						crate::bash::store::Key::Misc(crate::bash::store::MiscKey::Interactive)
					)?,
					Some(crate::bash::store::Record::Misc(v)) if v.as_slice() == b"1"
				);
				let diag = Diag::BadSubst { text: self.bad_text(text, *value) };
				return Err(if interactive {
					Stop::Fail(diag)
				} else {
					Stop::Fatal(diag)
				});
			},
		}
		Ok(())
	}

	/// What a `bad substitution` names: `text`, or in the value of an
	/// associative array's keyed element the value only (from offset
	/// `value` of the element's text).
	fn bad_text(&self, text: &BString, value: Option<u32>) -> BString {
		value
			.filter(|_| self.assoc_value)
			.and_then(|at| text.get(at as usize..))
			.map_or_else(|| text.clone(), BString::from)
	}

	/// `${p-…}` and friends: `p` is unset (an empty list counts), or null
	/// with `:` (a list is null when it joins to nothing).
	fn unset_or_null(&mut self, v: &Val, colon: bool) -> X<bool> {
		Ok(match v {
			Val::Unset => true,
			Val::Str(s) => colon && s.is_empty(),
			Val::List { items, .. } if items.is_empty() => true,
			Val::List { items, star } => {
				colon
					&& items.iter().all(|s| s.is_empty())
					&& (items.len() == 1 || (*star && self.ifs()?.is_some_and(|s| s.is_empty())))
			},
		})
	}

	/// The word of a `${p-w}` / `${p+w}` that applies.
	///
	/// Unquoted, the word is split like an expansion. bash expands it
	/// without splitting first, and when it holds an unquoted `$@` and the
	/// first `IFS` byte is not whitespace, splits that intermediate result
	/// on `IFS` and rejoins it with spaces before the final splitting
	/// (`IFS=:; set -- 'a b' c; ${v-$@}` is one field `a b c`).
	fn op_word(&mut self, unit: &Arc<Unit>, w: &Word, sink: &mut Sink<'_>, quoted: bool) -> X<()> {
		if !quoted
			&& let Sink::Fields(f) = &mut *sink
			&& rejoins(f.ifs.as_deref())
			&& w
				.parts
				.iter()
				.any(|p| matches!(p, Part::Param(p) if !p.quoted && p.is_at_list()))
		{
			return self.rejoin(unit, w, f);
		}
		// In an assignment's value the word is an assignment value itself, a
		// tilde-prefix also after each `:` (bash 5.3.20: `x=${v:-a:~root}` is
		// `a:/root`), and so is a `${…}` in it; in posix mode it keeps the
		// leading prefix and starts none after a `:` (`set -o posix;
		// x=${v:-~root:"x"}` is `/root:x`, `x=${v:-a:~root}` is `a:~root`);
		// quoted it expands none. A word of its own is no element of an
		// indexed array, whatever holds that array's element
		// (`a=([0]=${v:=${w:-a:~root}})` is `a:/root`).
		let value = !quoted && self.assign_operand;
		let mode = if quoted {
			Tilde::Off
		} else if !value {
			self.tilde_mode(w.kind)?
		} else if state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Posix)? {
			Tilde::Lead
		} else {
			Tilde::Colon
		};
		let outer = std::mem::replace(&mut self.rhs_word, value);
		let inner_element = self.indexed_element && !value;
		let outer_element = std::mem::replace(&mut self.indexed_element, inner_element);
		let done = self.word_tilde(unit, w, sink, quoted, !quoted, mode);
		self.rhs_word = outer;
		self.indexed_element = outer_element;
		done
	}

	/// [`Self::op_word`]'s split-and-rejoin: the word's fields, each kept
	/// whole, separated by unquoted spaces in `outer`.
	fn rejoin(&mut self, unit: &Arc<Unit>, w: &Word, outer: &mut Fields<'_>) -> X<()> {
		let mut fields = Vec::new();
		let mut inner = Sink::Fields(Fields {
			cur:      Vec::new(),
			have:     false,
			out:      &mut fields,
			ifs:      outer.ifs.clone(),
			globs:    None,
			whole_at: true,
			utf8:     outer.utf8,
			pool:     Vec::new(),
		});
		self.word(unit, w, &mut inner, false, true)?;
		if let Sink::Fields(f) = &mut inner
			&& f.have
		{
			f.end();
		}
		for (i, field) in fields.iter().enumerate() {
			if i > 0 {
				outer.split(b" ");
			}
			outer.push_quoted(field);
			outer.have = true;
		}
		Ok(())
	}

	/// The parameter as written in `${…}`, for substring errors.
	fn substr_name(p: &ParamIr) -> BString {
		let mut s = Self::param_name(p);
		match p.index {
			Some(SubIr::At) => s.extend_from_slice(b"[@]"),
			Some(SubIr::Star) => s.extend_from_slice(b"[*]"),
			Some(SubIr::Expr(_)) | None => {},
		}
		s
	}

	fn compile(&mut self, pat: &[u8]) -> X<Arc<Pattern>> {
		self.compile_with(pat, false)
	}

	/// `pat` compiled for `${…}` matching (no pathname rules), through the
	/// engine's pattern cache.
	fn compile_with(&mut self, pat: &[u8], nocase: bool) -> X<Arc<Pattern>> {
		let extglob = state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Extglob)?;
		let utf8 = super::locale::is_utf8(self.k, self.cx.store, self.vp);
		Ok(self
			.k
			.engine
			.patterns()
			.get(pat, PatOpts::shell(extglob, nocase, utf8)))
	}

	/// Emit a parameter's value. Lists become fields in field context
	/// ([`Fields::list`]); elsewhere they join: `$@` with spaces, `$*` with
	/// the first `IFS` character (nothing when `IFS` is null, except in an
	/// unquoted `rhs` word, where bash joins with spaces).
	fn push(&mut self, sink: &mut Sink<'_>, v: Val, quoted: bool, rhs: bool) -> X<()> {
		match v {
			Val::Unset => sink.value(b"", quoted),
			Val::Str(s) => sink.value(&s, quoted),
			Val::List { items, star } => {
				if let Sink::Fields(f) = &mut *sink {
					f.list(&items, quoted, star);
				} else {
					let ifs = self.ifs()?;
					let ifs = ifs.as_deref();
					let sep: &[u8] = match ifs {
						Some(b"") if star && rhs && !quoted => b" ",
						_ if star => ifs_sep(ifs),
						_ => b" ",
					};
					sink.lit(&join(&items, sep), quoted);
				}
			},
		}
		Ok(())
	}

	fn param_name(p: &ParamIr) -> BString {
		match &p.param {
			ParamRef::Var(n) => n.clone(),
			ParamRef::Positional(n) => BString::from(n.to_string()),
			ParamRef::At => BString::from("@"),
			ParamRef::Star => BString::from("*"),
			ParamRef::Count => BString::from("#"),
			ParamRef::Status => BString::from("?"),
			ParamRef::Flags => BString::from("-"),
			ParamRef::ShellPid => BString::from("$"),
			ParamRef::LastBg => BString::from("!"),
		}
	}

	fn param_text(p: &ParamIr) -> BString {
		let mut s = BString::from("$");
		s.extend_from_slice(&Self::param_name(p));
		s
	}

	/// `set -u`: the `unbound variable` error for the unset value of `p`.
	fn check_unset(&mut self, unit: &Unit, p: &ParamIr) -> X<()> {
		if matches!(p.param, ParamRef::At | ParamRef::Star) {
			return Ok(());
		}
		if self.nounset()? {
			return Err(Stop::Fatal(Diag::Unbound { name: Self::unbound_name(unit, p, p.indirect) }));
		}
		Ok(())
	}

	fn nounset(&mut self) -> X<bool> {
		Ok(state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Nounset)?)
	}

	/// `p` as bash names it in `unbound variable` errors: `$9` for an
	/// unbraced positional but `9` for `${9}`, `x` for both `$x` and `${x}`,
	/// an element with its subscript as written (`a[i+4]`), and with `bang`
	/// a `!` before a reference followed through an indirection
	/// (`${!bar@a}`, `${!x}`).
	fn unbound_name(unit: &Unit, p: &ParamIr, bang: bool) -> BString {
		let mut name = BString::default();
		if bang {
			name.push(b'!');
		}
		if !p.braced && matches!(p.param, ParamRef::Positional(_)) {
			name.push(b'$');
		}
		name.extend_from_slice(&Self::param_name(p));
		if let Some(SubIr::Expr(w)) = p.index {
			name.push(b'[');
			name.extend_from_slice(word_source(unit, w));
			name.push(b']');
		}
		name
	}

	/// `${name=value}`: an ordinary assignment (readonly check, `-i`
	/// evaluation, case attributes).
	fn assign_scalar(&mut self, name: &[u8], index: Option<&[u8]>, value: BString) -> X<()> {
		let Some(index) = index else {
			return super::builtins::assign(self.k, self.vp, self.cx, name, value, Level::Dynamic)
				.map_err(Stop::Fail);
		};
		super::builtins::set_value(
			self.k,
			self.cx,
			self.vp,
			super::builtins::Lhs { name, index: Some(index), append: false },
			super::proc::AssignValue::Scalar(value),
			Level::Dynamic,
		)
		.map_err(Stop::Fail)
	}

	/// The subscript text of `p` (arithmetic for indexed arrays).
	fn subscript(&mut self, unit: &Arc<Unit>, wi: u32, assoc: bool) -> X<BString> {
		let w = &unit.words[wi as usize];
		if assoc {
			return self.scalar(unit, w);
		}
		// bash expands an indexed subscript as arithmetic text, with
		// double-quote rules (`array_expand_index`): `'…'` stays literal and
		// `\c` keeps its backslash unless `c` is special (`${a['1']}` is an
		// arithmetic syntax error). Only such text differs from the word.
		let src = word_source(unit, wi);
		if src.iter().any(|c| matches!(c, b'\'' | b'\\')) {
			// An error of the text's own expansion (`$((1/0))` in it) is not
			// the subscript's: bash reports it as such.
			let text = self.expand_text(src)?;
			let n = self.arith_eval(&text).map_err(subscript_error)?;
			return Ok(BString::from(n.format_into(&mut NumBuffer::new())));
		}
		// bash expands no tilde-prefix in an arithmetic subscript (`${b[~]}`
		// is an arithmetic syntax error).
		let mut sink = Sink::Scalar(Vec::with_capacity(lit_len(w)));
		self.word_tilde(unit, w, &mut sink, false, false, Tilde::Off)?;
		let Sink::Scalar(text) = sink else {
			return Ok(BString::default());
		};
		let n = self.arith_eval(&text).map_err(subscript_error)?;
		Ok(BString::from(n.format_into(&mut NumBuffer::new())))
	}

	/// The key of element `sub` of `target` named by a reference (a nameref
	/// `r='a[$i]'`, `${!v}` with `v='a[$i]'`): bash expands the subscript
	/// text when the reference is used, as arithmetic for an indexed array
	/// and as a word for an associative one (`array_expand_index`,
	/// `expand_subscript_string`).
	fn element_key(&mut self, target: &[u8], sub: &[u8]) -> X<BString> {
		if self.is_assoc(target)? {
			if !sub
				.iter()
				.any(|c| matches!(c, b'$' | b'`' | b'\\' | b'"' | b'\''))
			{
				return Ok(BString::from(sub));
			}
			return self
				.expand_arith_text(&subscript_as_arith_text(sub), super::TextKind::ArithUnquoted);
		}
		let text = self.expand_text(sub)?;
		let n = self.arith_eval(&text).map_err(subscript_error)?;
		Ok(BString::from(n.format_into(&mut NumBuffer::new())))
	}

	/// A parameter's value (one atom).
	fn value(&mut self, unit: &Arc<Unit>, p: &ParamIr) -> X<Val> {
		if p.indirect {
			return self.indirect(unit, p);
		}
		match &p.param {
			ParamRef::At | ParamRef::Star => {
				let star = matches!(p.param, ParamRef::Star);
				let v = self.read_atom(|ex| {
					Ok(Val::List { items: state::positional(&ex.k.root, ex.cx.store, ex.vp)?, star })
				})?;
				Ok(match v {
					Val::List { items, .. } => Val::List { items, star },
					other => other,
				})
			},
			ParamRef::Var(name) => {
				let name = name.clone();
				// A nameref to an element (`declare -n r='a[$i]'`, `r='a[@]'`):
				// bash expands the subscript each time the reference is used.
				if p.index.is_none()
					&& !is_dynamic(&name)
					&& let state::Deref::To { name: target, index: Some(sub) } =
						state::deref(&self.k.root, self.cx.store, self.vp, &name)?
				{
					if let b"@" | b"*" = sub.as_slice() {
						let star = sub.as_slice() == b"*";
						let v = self.read_atom(|ex| ex.var_value(&target, None, true))?;
						return Ok(match v {
							Val::List { items, .. } => Val::List { items, star },
							_ => Val::List { items: Vec::new(), star },
						});
					}
					let key = self.element_key(&target, &sub)?;
					return self.read_atom(|ex| ex.var_value(&target, Some(key.as_slice()), false));
				}
				let is_assoc = self.is_assoc(&name)?;
				let index = match &p.index {
					Some(SubIr::Expr(w)) => Some(self.subscript(unit, *w, is_assoc)?),
					_ => None,
				};
				// An empty key of an associative array: bash warns and reads
				// unset (`w: bad array subscript`); `${#w[$k]}` fails, naming
				// the subscript as written (`[$k]: bad array subscript`).
				if is_assoc
					&& let (Some(SubIr::Expr(w)), Some(key)) = (&p.index, &index)
					&& key.is_empty()
				{
					if matches!(p.op, OpIr::Length) {
						let msg = format!("[{}]: bad array subscript", word_source(unit, *w).as_bstr());
						return Err(Stop::Fail(Diag::Usage { msg: msg.into() }));
					}
					return self.read_atom(|ex| {
						let msg = format!("{}: bad array subscript", name.as_bstr()).into();
						ex.k.diag(ex.cx, ex.vp, ex.line, Diag::Usage { msg });
						Ok(Val::Unset)
					});
				}
				// `${#a[-10]}` before the start of a set array fails the same
				// way (bash `array_length_reference`); `${a[-10]}` only warns.
				if !is_assoc
					&& matches!(p.op, OpIr::Length)
					&& let (Some(SubIr::Expr(w)), Some(i)) = (&p.index, &index)
					&& i.starts_with(b"-")
				{
					let n: i64 = std::str::from_utf8(i)
						.ok()
						.and_then(|s| s.parse().ok())
						.unwrap_or(0);
					// A scalar has only `[0]`; an unset or empty array reads as
					// 0 without the warning `${e[-1]}` gives. Bash code's
					// special `RANDOM` and `SECONDS` are scalars.
					let special = dynvars::visible(self.k, self.cx.store, self.vp, &name)?.is_some();
					let (before, empty) =
						match state::lookup(&self.k.root, self.cx.store, self.vp, &name)? {
							None => (special, !is_dynamic(&name)),
							Some(v) => match &v.value {
								VarValue::Str(_) => (true, false),
								_ => (v.next_index() > 0 && v.next_index() + n < 0, v.next_index() == 0),
							},
						};
					if empty {
						return Ok(Val::Unset);
					}
					if before {
						let msg = format!("[{}]: bad array subscript", word_source(unit, *w).as_bstr());
						return Err(Stop::Fail(Diag::Usage { msg: msg.into() }));
					}
				}
				let list = match &p.index {
					Some(SubIr::At) => Some(false),
					Some(SubIr::Star) => Some(true),
					_ => None,
				};
				let v = self.read_atom(|ex| {
					ex.var_value(&name, index.as_ref().map(|i| i.as_slice()), list.is_some())
				})?;
				Ok(match (v, list) {
					(Val::List { items, .. }, Some(star)) => Val::List { items, star },
					(Val::Unset, Some(star)) => Val::List { items: Vec::new(), star },
					(v, _) => v,
				})
			},
			other => {
				let other = other.clone();
				self.read_atom(|ex| ex.special(&other))
			},
		}
	}

	/// Run `f` on the value of `p` in place when `p` is a plain set scalar
	/// reference (`$name` or `$1`, no subscript, not indirect, not a dynamic
	/// variable nor a name reference to `RANDOM` or `SECONDS`) and no replay
	/// log is recorded; `None` otherwise (the general path copies the value).
	fn with_scalar<R>(&mut self, p: &ParamIr, f: impl FnOnce(&[u8]) -> R) -> X<Option<R>> {
		if self.record || p.indirect || p.index.is_some() {
			return Ok(None);
		}
		match &p.param {
			ParamRef::Var(name) if !is_dynamic(name) => {
				// A reference to bash code's special `RANDOM` or `SECONDS`
				// reads it as the name does ([`Self::var_value`]).
				if state::may_be_nameref(&self.k.root, self.vp)
					&& let state::Deref::To { name: target, index: None } =
						state::deref(&self.k.root, self.cx.store, self.vp, name)?
					&& dynvars::Special::of(&target).is_some()
				{
					return Ok(None);
				}
				Ok(state::lookup(&self.k.root, self.cx.store, self.vp, name)?
					.and_then(Var::as_scalar)
					.map(f))
			},
			ParamRef::Positional(n) if *n > 0 => {
				Ok(state::positional_ref(&self.k.root, self.cx.store, self.vp)?
					.get(*n as usize - 1)
					.map(|s| f(s)))
			},
			_ => Ok(None),
		}
	}

	/// The compound assignment `name=(…)` (or `name+=(…)`): to an
	/// associative array (through a name reference) whose first element has
	/// no `[key]=`, the elements are key-value pairs (bash
	/// `assign_assoc_from_kvlist`); otherwise as [`Self::compound`].
	pub fn assign_compound(
		&mut self,
		unit: &Arc<Unit>,
		name: &[u8],
		elems: &[crate::bash::ir::ElemIr],
		out: &mut Vec<CompoundElem>,
		globs: Option<&mut Vec<(u32, BString)>>,
	) -> X<()> {
		// bash re-parses the list (`parse_string_to_word_list`).
		super::killed::reparsed(self.k, self.cx, self.vp, self.line);
		let assoc = match state::deref(&self.k.root, self.cx.store, self.vp, name)? {
			state::Deref::Plain => self.is_assoc(name)?,
			state::Deref::To { name: target, index: None } => self.is_assoc(&target)?,
			_ => false,
		};
		if assoc && elems.first().is_some_and(|e| e.key.is_none()) {
			return self.kvpair(unit, elems, false, out);
		}
		self.compound(unit, elems, out, globs, assoc)
	}

	/// Key-value pair elements of an associative compound assignment, each
	/// word expanded once, neither split nor globbed (bash
	/// `expand_subscript_string`; a value as an assignment, `~` after `:`
	/// too). `decl` (`declare -A a=(k v)`): the words stay unkeyed, for the
	/// builtin to pair (bash `expand_and_quote_kvpair_word`); otherwise each
	/// pair becomes a keyed element, and an empty key is reported with the
	/// word as written (`"": bad array subscript`) and skipped.
	fn kvpair(
		&mut self,
		unit: &Arc<Unit>,
		elems: &[crate::bash::ir::ElemIr],
		decl: bool,
		out: &mut Vec<CompoundElem>,
	) -> X<()> {
		let mut i = 0;
		while i < elems.len() {
			let key = self.kv_word(unit, &elems[i], Tilde::Start)?;
			if decl {
				out.push(CompoundElem { key: None, append: false, value: key });
				i += 1;
				continue;
			}
			let value_elem = elems.get(i + 1);
			i += 2;
			if key.is_empty() {
				let src = word_source(unit, elems[i - 2].value);
				self.read_atom(|ex| {
					let msg = format!("{}: bad array subscript", src.as_bstr()).into();
					ex.k.diag(ex.cx, ex.vp, ex.line, Diag::Usage { msg });
					Ok(Val::Unset)
				})?;
				continue;
			}
			let value = match value_elem {
				Some(e) => self.kv_word(unit, e, Tilde::Colon)?,
				None => BString::default(),
			};
			out.push(CompoundElem { key: Some(key), append: false, value });
		}
		Ok(())
	}

	/// One word of a key-value pair list: an unkeyed element with
	/// tilde-prefixes per `mode`; a keyed one (`[k]=v`) is the plain word
	/// `[k]=v` there.
	fn kv_word(&mut self, unit: &Arc<Unit>, e: &crate::bash::ir::ElemIr, mode: Tilde) -> X<BString> {
		let mut sink = Sink::Scalar(Vec::new());
		if let Some(key) = e.key {
			sink.lit(b"[", false);
			self.word_tilde(unit, &unit.words[key as usize], &mut sink, false, false, Tilde::Off)?;
			sink.lit(if e.append { b"]+=" } else { b"]=" }, false);
			self.word_tilde(
				unit,
				&unit.words[e.value as usize],
				&mut sink,
				false,
				false,
				Tilde::Off,
			)?;
		} else {
			self.word_tilde(unit, &unit.words[e.value as usize], &mut sink, false, false, mode)?;
		}
		match sink {
			Sink::Scalar(b) => Ok(BString::from(b)),
			_ => unreachable!(),
		}
	}

	/// Expand the elements of a compound assignment `(…)`: a keyed element
	/// to one value, an unkeyed one split into words like a command word
	/// (`readonly a=($1)` with `$1` = `a b c` makes 3 elements). With
	/// `globs`, the words needing pathname expansion are recorded as
	/// `(index in out, pattern)` (unless `set -f`); run
	/// [`super::glob::expand_compound_globs`] on them. `assoc`: the target
	/// is an associative array, whose keyed values bash expands as strings
	/// of their own.
	pub fn compound(
		&mut self,
		unit: &Arc<Unit>,
		elems: &[crate::bash::ir::ElemIr],
		out: &mut Vec<CompoundElem>,
		globs: Option<&mut Vec<(u32, BString)>>,
		assoc: bool,
	) -> X<()> {
		// An indexed array's element is not expanded as an assignment's
		// value (5.3.20: `a=([0]=${v:-a:~root})` keeps `~root`); an
		// associative array's keyed value is (`declare -A c=([k]=${v:-a:~root})`
		// is `a:/root`).
		let outer = std::mem::replace(&mut self.indexed_element, !assoc);
		// Its elements' brace expansion is decided as they expand, apart
		// from the command's words around a `declare a=(…)`, which bash
		// decided before any of them expanded.
		let braces = self.braces;
		let done = self.compound_each(unit, elems, out, globs, assoc);
		self.indexed_element = outer;
		self.braces = braces;
		done
	}

	/// [`Self::compound`]'s elements, one after the other.
	#[expect(
		clippy::iter_with_drain,
		reason = "the per-word buffers are drained to be reused for the next element"
	)]
	fn compound_each(
		&mut self,
		unit: &Arc<Unit>,
		elems: &[crate::bash::ir::ElemIr],
		out: &mut Vec<CompoundElem>,
		mut globs: Option<&mut Vec<(u32, BString)>>,
		assoc: bool,
	) -> X<()> {
		// bash brace-expands the unkeyed elements before it expands them
		// (`expand_words_no_vars`): it decides brace expansion once for all
		// of them ([`Self::brace_rereads`]), and its parse of a word with a
		// `{` echoes the here-documents in it ([`Word::reread`]).
		if elems.iter().any(|e| {
			e.key.is_none() && {
				let w = &unit.words[e.value as usize];
				w.braces.is_some() || w.reread.is_some()
			}
		}) {
			let plain: Vec<u32> = elems
				.iter()
				.filter(|e| e.key.is_none())
				.map(|e| e.value)
				.collect();
			self.brace_rereads(unit, &plain)?;
		}
		// One word's fields and glob entries, reused across elements.
		let mut words = Vec::new();
		let mut word_globs = Vec::new();
		for e in elems {
			if let Some(key) = e.key {
				// An indexed array's key is arithmetic, no tilde-prefix
				// (bash 5.3.20: `a=([~root]=1)` is a bad subscript, `~root`
				// being -1); an associative array's is expanded as a word.
				let key = &unit.words[key as usize];
				let key = if assoc {
					self.scalar(unit, key)?
				} else {
					self.scalar_tilde(unit, key, false, Tilde::Off)?
				};
				let outer = std::mem::replace(&mut self.assoc_value, assoc);
				// In posix mode an indexed array's keyed value expands no
				// tilde-prefix (5.3.20: `set -o posix; a=([0]=a:~ [1]=~)` is
				// `a:~ ~`, where an unkeyed `(a:~ ~)` is `a:~ $HOME`).
				let value = if !assoc
					&& state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Posix)?
				{
					self.scalar_tilde(unit, &unit.words[e.value as usize], false, Tilde::Off)
				} else {
					self.scalar(unit, &unit.words[e.value as usize])
				};
				self.assoc_value = outer;
				out.push(CompoundElem { key: Some(key), append: e.append, value: value? });
				continue;
			}
			let w = &unit.words[e.value as usize];
			match globs.as_deref_mut() {
				Some(globs) => {
					self.fields_glob(unit, w, &mut words, &mut word_globs)?;
					let base = out.len() as u32;
					globs.extend(word_globs.drain(..).map(|(i, p)| (base + i, p)));
				},
				None => self.fields(unit, w, &mut words)?,
			}
			out.extend(words.drain(..).map(|value| CompoundElem {
				key: None,
				append: e.append,
				value,
			}));
		}
		Ok(())
	}

	/// A declaration-builtin argument ending in a compound value
	/// (`local -a f=(*)`): `prefix` gets the text before it (`f=`), `out`
	/// and `globs` its elements as [`Self::compound`] makes them. `false`
	/// (nothing written) for any other word. After pathname expansion,
	/// [`compound_text`] builds the argument (`prefix` + text). `args`: the
	/// command's words before it; after an option word holding `A`
	/// (`declare -A a=(k v)`) a list starting without `[key]=` is key-value
	/// pairs, expanded as [`Self::kvpair`] does (bash `fix_assignment_words`
	/// marks the word `W_ASSIGNASSOC`).
	pub fn decl_compound(
		&mut self,
		unit: &Arc<Unit>,
		w: &Word,
		args: &[BString],
		prefix: &mut Vec<u8>,
		out: &mut Vec<CompoundElem>,
		globs: &mut Vec<(u32, BString)>,
	) -> X<bool> {
		let (Some(Part::Compound(elems)), WordKind::DeclArg) = (w.parts.last(), w.kind) else {
			return Ok(false);
		};
		// bash re-parses the list (`parse_string_to_word_list`).
		super::killed::reparsed(self.k, self.cx, self.vp, self.line);
		let mut sink = Sink::Scalar(Vec::new());
		for part in &w.parts[..w.parts.len() - 1] {
			self.part(unit, part, &mut sink, false, false)?;
		}
		if let Sink::Scalar(text) = sink {
			prefix.extend_from_slice(&text);
		}
		let assoc = args
			.iter()
			.skip(1)
			.any(|a| a.first() == Some(&b'-') && a[1..].contains(&b'A'));
		// zsh's typeset takes a plain list as key/value pairs itself (and
		// rejects a mixed one).
		if assoc
			&& elems.first().is_some_and(|e| e.key.is_none())
			&& unit.mode.dialect() != crate::bash::ids::Dialect::Zsh
		{
			self.kvpair(unit, elems, true, out)?;
		} else {
			self.compound(unit, elems, out, Some(globs), assoc)?;
		}
		Ok(true)
	}

	/// The expanded replacement word of `${x/p/r}`, ready for
	/// [`replacement`]: with `patsub_replacement`, a quoted `&` or `\` is
	/// backslash-escaped and unquoted text is kept as it is (bash
	/// `quote_string_for_repl`); without it every `&` and `\` is escaped, so
	/// the text is used verbatim.
	fn replacement_text(&mut self, unit: &Arc<Unit>, w: &Word) -> X<BString> {
		let mut sink = Sink::Regex(Vec::with_capacity(lit_len(w)));
		self.word(unit, w, &mut sink, false, false)?;
		let Sink::Regex(marked) = sink else {
			return Ok(BString::default());
		};
		let amp = state::option(&mut self.k.root, self.cx.store, self.vp, OptId::PatsubReplacement)?;
		let mut out = Vec::with_capacity(marked.len());
		let mut i = 0;
		while i < marked.len() {
			let (byte, quoted) = if marked[i] == CTLESC && i + 1 < marked.len() {
				i += 2;
				(marked[i - 1], true)
			} else {
				i += 1;
				(marked[i - 1], false)
			};
			if matches!(byte, b'&' | b'\\') && (quoted || !amp) {
				out.push(b'\\');
			}
			out.push(byte);
		}
		Ok(BString::from(out))
	}

	/// `${x@P}`: bash `decode_prompt_string`, then (with `promptvars`)
	/// parameter, command and arithmetic expansion of the result like a
	/// here-document body (`expand_prompt_string`). Text an escape produces
	/// is backslash-protected from that pass.
	pub fn prompt(&mut self, text: &[u8]) -> X<BString> {
		let opt = |ex: &mut Self, id| state::option(&mut ex.k.root, ex.cx.store, ex.vp, id);
		let posix = opt(self, OptId::Posix)?;
		let editing = opt(self, OptId::Emacs)? || opt(self, OptId::Vi)?;
		let promptvars = opt(self, OptId::Promptvars)?;
		let mut out = Vec::with_capacity(text.len());
		let lit = |out: &mut Vec<u8>, bytes: &[u8]| {
			for &byte in bytes {
				if promptvars && matches!(byte, b'\\' | b'$' | b'`') {
					out.push(b'\\');
				}
				out.push(byte);
			}
		};
		let mut i = 0;
		while i < text.len() {
			let ch = text[i];
			if posix && ch == b'!' {
				// posix mode: `!` is the history number, `!!` a `!`.
				if text.get(i + 1) == Some(&b'!') {
					lit(&mut out, b"!");
					i += 2;
				} else {
					lit(&mut out, b"1");
					i += 1;
				}
				continue;
			}
			if ch != b'\\' || i + 1 == text.len() {
				out.push(ch);
				i += 1;
				continue;
			}
			let esc = text[i + 1];
			i += 2;
			match esc {
				b'a' => lit(&mut out, &[0x07]),
				b'e' => lit(&mut out, &[0x1b]),
				b'n' => lit(&mut out, b"\n"),
				b'r' => lit(&mut out, b"\r"),
				b'\\' => lit(&mut out, b"\\"),
				b'$' => {
					let root = self.cx.host.user().euid == 0;
					lit(&mut out, if root { b"#" } else { b"$" });
				},
				b'[' if editing => lit(&mut out, &[0x01]),
				b']' if editing => lit(&mut out, &[0x02]),
				b'[' | b']' => {},
				b'0'..=b'7' => {
					// bash `read_octal` over the next three characters: all
					// of them (or all up to the end) must be octal digits,
					// else the backslash stands for itself.
					let digits = &text[i - 1..(i + 2).min(text.len())];
					if digits.iter().all(|c| (b'0'..=b'7').contains(c)) {
						let code = digits
							.iter()
							.fold(0u32, |n, &d| n * 8 + u32::from(d - b'0'));
						let byte = (code & 0xff) as u8;
						if byte != 0 {
							lit(&mut out, &[byte]);
						}
						i += digits.len() - 1;
					} else {
						out.push(b'\\');
						i -= 1;
					}
				},
				b's' => lit(&mut out, b"bash"),
				b'v' | b'V' => {
					let release = super::BASH_VERSION.split('(').next().unwrap_or_default();
					let shown = if esc == b'v' {
						release
							.rsplit_once('.')
							.map_or(release, |(major_minor, _)| major_minor)
					} else {
						release
					};
					lit(&mut out, shown.as_bytes());
				},
				b'u' => {
					let name = self.cx.host.user().name;
					// bash `get_current_user_info`: a uid without a password
					// database entry is named so.
					let shown: &[u8] = if name.is_empty() {
						b"I have no name!"
					} else {
						&name
					};
					lit(&mut out, shown);
				},
				b'h' | b'H' => {
					let host = self.cx.host.hostname();
					let shown: &[u8] = if esc == b'h' {
						host.split_str(".").next().unwrap_or_default()
					} else {
						host.as_slice()
					};
					lit(&mut out, shown);
				},
				b'w' | b'W' => {
					let dir = self.prompt_dir(esc == b'W')?;
					lit(&mut out, &dir);
				},
				b'j' => {
					let jobs = self.vp.jobs.len();
					lit(&mut out, jobs.format_into(&mut NumBuffer::new()).as_bytes());
				},
				// No history list: the next history number is 1.
				b'!' => lit(&mut out, b"1"),
				b'D' if text.get(i) != Some(&b'{') => {
					out.push(b'\\');
					out.push(esc);
				},
				b'd' | b't' | b'T' | b'@' | b'A' | b'D' => {
					let fmt: &[u8] = match esc {
						b'd' => b"%a %b %d",
						b't' => b"%H:%M:%S",
						b'T' => b"%I:%M:%S",
						b'@' => b"%I:%M %p",
						b'A' => b"%H:%M",
						_ => {
							// `\D{format}`; an empty one is the locale's time.
							let start = i + 1;
							let end = text[start..]
								.iter()
								.position(|&c| c == b'}')
								.map_or(text.len(), |p| start + p);
							let f = &text[start..end];
							i = (end + 1).min(text.len());
							if f.is_empty() { b"%X" } else { f }
						},
					};
					let shown = self.prompt_time(fmt)?;
					lit(&mut out, &shown);
				},
				b'#' => {
					let n = match state::record(
						self.cx.store,
						self.vp,
						crate::bash::store::Key::Misc(crate::bash::store::MiscKey::BashCommandNumber),
					)? {
						Some(crate::bash::store::Record::Misc(v)) => v.as_slice(),
						_ => b"1",
					};
					lit(&mut out, n);
				},
				b'l' => {
					// The base name of standard input's terminal, `tty`
					// without one.
					let h = self.vp.fds.get(0).and_then(|f| f.os_handle());
					let name = h.and_then(|h| {
						let t = self.cx.host.terminal()?;
						if t.is_terminal(h) {
							t.name(h).ok()
						} else {
							None
						}
					});
					let shown: &[u8] = match &name {
						Some(n) => n.rsplit(|&c| c == b'/').next().unwrap_or_default(),
						None => b"tty",
					};
					lit(&mut out, shown);
				},
				_ => {
					out.push(b'\\');
					out.push(esc);
				},
			}
		}
		if !promptvars {
			return Ok(BString::from(out));
		}
		let unit = self
			.k
			.engine
			.text_unit(
				&out,
				super::TextKind::HereDoc,
				self.vp_mode(),
				self
					.k
					.mask
					.contains(crate::bash::event::EventKind::UnitCompiled),
			)
			.map_err(|err| Stop::Fail(Diag::Syntax { msg: err.msg }))?;
		match unit.words.last() {
			Some(word) => self.scalar(&unit, word),
			None => self.scalar(&unit, &Word::default()),
		}
	}

	/// The current local time in strftime `fmt` (`TZ` as exported), for
	/// the prompt's `\d \t \T \@ \A \D{…}`.
	fn prompt_time(&mut self, fmt: &[u8]) -> X<Vec<u8>> {
		// The wall clock: `now_ns` is monotonic.
		let secs = self.cx.host.wall().secs;
		let tz = state::lookup(&self.k.root, self.cx.store, self.vp, b"TZ")?
			.filter(|v| v.attrs.contains(crate::bash::store::Attrs::EXPORT))
			.and_then(Var::as_scalar)
			.map(BString::from);
		let (offset, abbr) = self
			.cx
			.host
			.tz_offset(tz.as_ref().map(|t| t.as_bstr()), secs);
		Ok(super::builtins::strftime::format(fmt, secs, offset, &abbr))
	}

	/// `\w` (`$PWD` with `$HOME` shown as `~`) or `\W` (its last component,
	/// `~` for `$HOME` itself).
	fn prompt_dir(&mut self, base: bool) -> X<BString> {
		let get = |ex: &mut Self, n: &[u8]| -> X<BString> {
			Ok(state::lookup(&ex.k.root, ex.cx.store, ex.vp, n)?
				.and_then(Var::as_scalar)
				.map_or_default(BString::from))
		};
		let pwd = get(self, b"PWD")?;
		let home = get(self, b"HOME")?;
		let at_home = |p: &[u8]| {
			!home.is_empty() && p.starts_with(&home) && matches!(p.get(home.len()), None | Some(b'/'))
		};
		if base {
			if !home.is_empty() && pwd == home {
				return Ok(BString::from("~"));
			}
			if pwd.as_slice() == b"/" {
				return Ok(pwd);
			}
			let last = pwd
				.rsplit_str("/")
				.find(|s| !s.is_empty())
				.unwrap_or_default();
			return Ok(BString::from(last));
		}
		if at_home(&pwd) {
			let mut s = BString::from("~");
			s.extend_from_slice(&pwd[home.len()..]);
			return Ok(s);
		}
		Ok(pwd)
	}

	/// The plain reference `${!v@op}` turns into: `name` taken from `v`'s
	/// value; `None` when `v` is a name reference or no plain variable, or
	/// names no variable name (the general indirection path handles those:
	/// a reference's `${!r@op}` applies the operator to `${!r}`, the name it
	/// refers to, and `@a`/`@A` describe the target).
	fn indirect_target(&mut self, p: &ParamIr) -> X<Option<ParamIr>> {
		let (ParamRef::Var(n), None) = (&p.param, &p.index) else {
			return Ok(None);
		};
		let n = n.clone();
		if state::lookup_declared(&self.k.root, self.cx.store, self.vp, &n)?
			.is_some_and(|v| v.attrs.contains(Attrs::NAMEREF))
		{
			return Ok(None);
		}
		let Val::Str(target) = self.read_atom(|ex| ex.var_value(&n, None, false))? else {
			return Ok(None);
		};
		if !super::is_ident(&target) {
			return Ok(None);
		}
		Ok(Some(ParamIr {
			param:    ParamRef::Var(target),
			index:    None,
			op:       p.op.clone(),
			indirect: false,
			quoted:   p.quoted,
			braced:   p.braced,
			reread:   p.reread.clone(),
		}))
	}

	/// Whether variable `p` has any element (for `set -u` on transforms).
	fn has_elements(&mut self, p: &ParamIr) -> X<bool> {
		let ParamRef::Var(n) = &p.param else {
			return Ok(false);
		};
		Ok(state::lookup(&self.k.root, self.cx.store, self.vp, n)?
			.is_some_and(|v| !v.values().is_empty()))
	}

	/// The indices of the indexed array `${a[@]:o:l}` slices (bash slices
	/// those by index, not position); `None` for any other parameter.
	fn slice_indices(&mut self, p: &ParamIr) -> X<Option<Vec<i64>>> {
		let (ParamRef::Var(name), Some(SubIr::At | SubIr::Star), false) =
			(&p.param, &p.index, p.indirect)
		else {
			return Ok(None);
		};
		if is_dynamic(name) {
			return Ok(None);
		}
		let name = name.clone();
		// Through the replay log as decimal text, like any other read.
		let v = self.read_atom(|ex| {
			Ok(match state::lookup(&ex.k.root, ex.cx.store, ex.vp, &name)?.map(|v| &v.value) {
				Some(VarValue::Indexed(items)) => Val::List {
					items: items
						.iter()
						.map(|(i, _)| BString::from(i.format_into(&mut NumBuffer::new())))
						.collect(),
					star:  false,
				},
				_ => Val::Unset,
			})
		})?;
		Ok(match v {
			Val::List { items, .. } => Some(
				items
					.iter()
					.filter_map(|i| std::str::from_utf8(i).ok()?.parse().ok())
					.collect(),
			),
			_ => None,
		})
	}

	/// `${s[@]}` / `${s[*]}` of a set scalar (not array) variable `s`.
	fn scalar_element_list(&mut self, p: &ParamIr) -> X<bool> {
		let (ParamRef::Var(name), Some(SubIr::At | SubIr::Star), false) =
			(&p.param, &p.index, p.indirect)
		else {
			return Ok(false);
		};
		Ok(state::lookup(&self.k.root, self.cx.store, self.vp, name)?
			.is_some_and(|v| matches!(v.value, VarValue::Str(_))))
	}

	fn is_assoc(&mut self, name: &[u8]) -> X<bool> {
		if dynamic_table(name).is_some() {
			return Ok(true);
		}
		// A declared but empty `declare -A a` counts.
		Ok(state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)?
			.is_some_and(|v| matches!(v.value, VarValue::Assoc(_)) || v.attrs.contains(Attrs::ASSOC)))
	}

	/// The entries of a dynamic associative array (`BASH_CMDS`,
	/// `BASH_ALIASES`) in bash's order.
	fn hash_table(&mut self, table: crate::bash::store::Table) -> X<Vec<(BString, BString)>> {
		Ok(hash_table(self.k, self.cx, self.vp, table)?)
	}

	/// `$!`: the pid of the last asynchronous child, its program's OS pid
	/// for a job known by it ([`super::proc::Bang`]). While that job is
	/// still deciding, a recording expansion waits for it
	/// ([`Stop::Wait`]); one that cannot park sees the virtual pid.
	pub fn last_bg(&self) -> X<Option<u32>> {
		let bg = self.vp.last_bg;
		match bg.vpid() {
			Some(v) if bg.os().is_none() && self.record && self.k.bang_pending(v) => {
				Err(Stop::Wait(WaitKey::Proc(v)))
			},
			_ => Ok(bg.pid()),
		}
	}

	fn special(&mut self, p: &ParamRef) -> X<Val> {
		Ok(match p {
			// `$0`, or the last value assigned to `BASH_ARGV0`.
			ParamRef::Positional(0) => {
				Val::Str(state::dollar0(self.cx.store, self.vp, &self.k.argv0)?)
			},
			ParamRef::Positional(n) => {
				let pos = state::positional_ref(&self.k.root, self.cx.store, self.vp)?;
				pos.get(*n as usize - 1)
					.cloned()
					.map_or(Val::Unset, Val::Str)
			},
			ParamRef::Count => {
				let n = state::positional_ref(&self.k.root, self.cx.store, self.vp)?.len();
				Val::Str(BString::from(n.format_into(&mut NumBuffer::new())))
			},
			ParamRef::Status => {
				Val::Str(BString::from(self.vp.status.format_into(&mut NumBuffer::new())))
			},
			// The recorded `$$`: a nested shell (`bash -c` run in-engine)
			// keeps its own in its image.
			ParamRef::ShellPid => match state::record(
				self.cx.store,
				self.vp,
				crate::bash::store::Key::Misc(crate::bash::store::MiscKey::ShellPid),
			)? {
				Some(crate::bash::store::Record::Misc(v)) => Val::Str(v.clone()),
				_ => Val::Str(BString::from(self.k.shell_pid.format_into(&mut NumBuffer::new()))),
			},
			ParamRef::LastBg => match self.last_bg()? {
				Some(pid) => Val::Str(BString::from(pid.format_into(&mut NumBuffer::new()))),
				None => Val::Unset,
			},
			ParamRef::Flags => {
				let interactive = matches!(
					state::record(
						self.cx.store,
						self.vp,
						crate::bash::store::Key::Misc(crate::bash::store::MiscKey::Interactive)
					)?,
					Some(crate::bash::store::Record::Misc(v)) if v.as_slice() == b"1"
				);
				let mut s = BString::default();
				for opt in FLAG_OPTS {
					if state::option(&mut self.k.root, self.cx.store, self.vp, opt)?
						&& let Some(c) = opt.flag()
					{
						s.push(c);
					}
					// bash's flag table puts `i` right after `h`.
					if opt == OptId::Hashall && interactive {
						s.push(b'i');
					}
				}
				// `s`: the script is read from standard input; `c`: a `-c`
				// string (bash appends it last). Recorded when the top-level
				// run starts, so subshells inherit it.
				if let Some(crate::bash::store::Record::Misc(origin)) = state::record(
					self.cx.store,
					self.vp,
					crate::bash::store::Key::Misc(crate::bash::store::MiscKey::RunOrigin),
				)? {
					s.extend_from_slice(origin);
				}
				Val::Str(s)
			},
			ParamRef::At | ParamRef::Star | ParamRef::Var(_) => Val::Unset,
		})
	}

	/// A read of bash code's special `RANDOM` or `SECONDS` (`index` 0, or
	/// every element when `list`): the lookups bash 5.3.20 makes before
	/// and after the read for this subscript and [`Self::dyn_op`]
	/// ([`dynvars::Site::ExpandBefore`]), the read one lookup more. A
	/// subscript other than 0 names no element.
	fn special_value(&mut self, s: dynvars::Special, index: Option<&[u8]>, list: bool) -> X<Val> {
		let sub = match index {
			_ if list => dynvars::Sub::All,
			None => dynvars::Sub::None,
			Some(b"0") => dynvars::Sub::Zero,
			Some(_) => dynvars::Sub::Other,
		};
		let e = dynvars::Expansion { sub, op: self.dyn_op };
		for _ in 0..dynvars::Site::ExpandBefore(e).lookups() {
			dynvars::lookup(self.k, self.cx, self.vp, s)?;
		}
		let value = dynvars::lookup(self.k, self.cx, self.vp, s)?;
		for _ in 0..dynvars::Site::ExpandAfter(e).lookups() {
			dynvars::lookup(self.k, self.cx, self.vp, s)?;
		}
		let text = BString::from(value.format_into(&mut NumBuffer::new()));
		Ok(match sub {
			dynvars::Sub::None | dynvars::Sub::Zero => Val::Str(text),
			dynvars::Sub::Other => Val::Unset,
			dynvars::Sub::All => Val::List { items: vec![text], star: false },
		})
	}

	/// Value of variable `name` (element `index`, or every element when
	/// `list`), including bash's dynamic variables.
	fn var_value(&mut self, name: &[u8], index: Option<&[u8]>, list: bool) -> X<Val> {
		if let Some(s) = dynvars::visible(self.k, self.cx.store, self.vp, name)? {
			return self.special_value(s, index, list);
		}
		if let Some(v) = self.dynamic(name)? {
			let n: i64 = index
				.and_then(|i| std::str::from_utf8(i).ok()?.parse().ok())
				.unwrap_or(0);
			return Ok(match (v, list) {
				(DynVal::Str(s), true) => Val::List { items: vec![s], star: false },
				(DynVal::Str(s), false) if index.is_none_or(|i| i == b"0") => Val::Str(s),
				// A scalar has no element to count back from.
				(DynVal::Str(_), false) if n < 0 => {
					self.warn_bad_sub(name);
					Val::Unset
				},
				(DynVal::Str(_), false) => Val::Unset,
				(DynVal::List(items), true) => Val::List { items, star: false },
				(DynVal::List(items), false) => {
					let i = if n < 0 { items.len() as i64 + n } else { n };
					if i < 0 {
						self.warn_bad_sub(name);
					}
					usize::try_from(i)
						.ok()
						.and_then(|i| items.get(i).cloned())
						.map_or(Val::Unset, Val::Str)
				},
				(DynVal::Assoc(pairs), true) => {
					Val::List { items: pairs.into_iter().map(|(_, v)| v).collect(), star: false }
				},
				(DynVal::Assoc(pairs), false) => {
					let key = index.unwrap_or(b"0");
					pairs
						.into_iter()
						.find(|(k, _)| k.as_slice() == key)
						.map_or(Val::Unset, |(_, v)| Val::Str(v))
				},
			});
		}
		// Namerefs: `lookup` follows whole-variable references itself; an
		// element reference (`declare -n e=a[1]`) reads that element, a
		// circular one warns and reads unset.
		match state::deref(&self.k.root, self.cx.store, self.vp, name)? {
			state::Deref::Circular => {
				let msg =
					BString::from(format!("warning: {}: circular name reference", name.as_bstr()));
				self
					.k
					.diag(self.cx, self.vp, self.line, Diag::Warning { msg });
				// A function's reference to its own name (`typeset -n v=v`)
				// reads the global variable of that name, as its assignment
				// writes it.
				let self_ref = state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)?
					.and_then(Var::as_scalar)
					.is_some_and(|t| t == name)
					&& func_binds(&self.k.root, self.cx.store, self.vp, name)?;
				if !self_ref {
					return Ok(Val::Unset);
				}
				let global = state::global_in(self.cx.store, self.vp, name)?.cloned();
				return Ok(global
					.filter(|v| !v.attrs.contains(Attrs::INVISIBLE) && !v.attrs.contains(Attrs::NAMEREF))
					.map_or(Val::Unset, |v| plain_element(&v, index, list)));
			},
			state::Deref::To { name: target, index: Some(sub) } if index.is_none() && !list => {
				let key = if self.is_assoc(&target)? {
					sub
				} else {
					let n = arith_value(self.k, self.cx, self.vp, &sub).map_err(Stop::Fail)?;
					BString::from(n.format_into(&mut NumBuffer::new()))
				};
				return self.var_value(&target, Some(key.as_slice()), false);
			},
			// A reference to bash code's special `RANDOM` or `SECONDS`
			// reads it as the name does.
			state::Deref::To { name: target, index: None } => {
				if let Some(s) = dynvars::visible(self.k, self.cx.store, self.vp, &target)? {
					return self.special_value(s, index, list);
				}
			},
			state::Deref::To { .. } | state::Deref::Plain => {},
		}
		let Some(var) = state::lookup(&self.k.root, self.cx.store, self.vp, name)? else {
			// A negative subscript of an unset (or declared, unset) array
			// has no element to count back from: bash warns as for one
			// past the start (`declare -ar c; ${c[-4]}`). Outside a function
			// `FUNCNAME` is invisible but holds elements to count back from
			// ([`hidden_funcname_len`](super::callstack::hidden_funcname_len)).
			if !list
				&& let Some(i) = index
				&& i.starts_with(b"-")
				&& !self.is_assoc(name)?
				&& super::callstack::hidden_funcname_len(self.cx.store, self.vp, name)?
					.is_none_or(|len| len + parse_index(i) < 0)
			{
				let shown = self.resolved_name(name)?;
				self.warn_bad_sub(&shown);
			}
			return Ok(Val::Unset);
		};
		if list {
			return Ok(Val::List { items: var.values(), star: false });
		}
		Ok(match index {
			None => var
				.as_scalar()
				.map_or(Val::Unset, |s| Val::Str(BString::from(s))),
			Some(i) => {
				if let VarValue::Assoc(_) = &var.value {
					var.key(i)
						.map_or(Val::Unset, |s| Val::Str(BString::from(s)))
				} else {
					let n: i64 = std::str::from_utf8(i)
						.ok()
						.and_then(|i| i.parse().ok())
						.unwrap_or(0);
					// bash counts a negative subscript back from the end of an
					// array; a scalar has none, so it warns and expands to
					// nothing (`x=abc; ${x[-1]}`), as for one before the start
					// of an array (`${c[-4]}` of a 2-element array).
					let n = match &var.value {
						VarValue::Indexed(_) if n < 0 => var.next_index() + n,
						_ => n,
					};
					if n < 0 {
						let shown = self.resolved_name(name)?;
						self.warn_bad_sub(&shown);
						return Ok(Val::Unset);
					}
					var.index(n)
						.map_or(Val::Unset, |s| Val::Str(BString::from(s)))
				}
			},
		})
	}

	/// bash's `name: bad array subscript` for a read of an element `name`
	/// cannot have, once per lookup the expansion makes
	/// ([`Self::sub_looks`]).
	fn warn_bad_sub(&mut self, name: &[u8]) {
		for _ in 0..self.sub_looks {
			let msg = format!("{}: bad array subscript", name.as_bstr()).into();
			self
				.k
				.diag(self.cx, self.vp, self.line, Diag::Usage { msg });
		}
	}

	/// The variable `name` stands for: a name reference's target (bash
	/// names it in messages), else `name`.
	fn resolved_name(&mut self, name: &[u8]) -> X<BString> {
		Ok(match state::deref(&self.k.root, self.cx.store, self.vp, name)? {
			state::Deref::To { name: target, index: None } => target,
			_ => BString::from(name),
		})
	}

	/// The variable `${name@a}` and `${name@A}` describe: a name reference's
	/// target (bash's `find_variable` follows it); `None` when the reference
	/// names no variable (none set, an array element, a loop).
	fn described(&mut self, name: &[u8]) -> X<Option<BString>> {
		if !state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)?
			.is_some_and(|v| v.attrs.contains(Attrs::NAMEREF))
		{
			return Ok(Some(BString::from(name)));
		}
		Ok(match state::deref(&self.k.root, self.cx.store, self.vp, name)? {
			state::Deref::To { name: target, index: None } => Some(target),
			_ => None,
		})
	}

	/// bash's dynamic variables (computed on every read).
	fn dynamic(&mut self, name: &[u8]) -> X<Option<DynVal>> {
		if matches!(name, b"BASH_ARGC" | b"BASH_ARGV") {
			super::callstack::read_base(self.k, self.cx.store, self.vp)?;
		}
		Ok(dynamic_value(self.k, self.cx, self.vp, self.line, name)?)
	}

	/// `${!name}` / `${!a[@]}`.
	fn indirect(&mut self, unit: &Arc<Unit>, p: &ParamIr) -> X<Val> {
		// `${!ref}` of a nameref is the name it refers to (bash looks that
		// variable up: a special one's value function runs).
		if let (ParamRef::Var(name), None) = (&p.param, &p.index)
			&& state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)?
				.is_some_and(|v| v.attrs.contains(Attrs::NAMEREF))
		{
			let name = name.clone();
			return self.read_atom(|ex| {
				let target = state::lookup_declared(&ex.k.root, ex.cx.store, ex.vp, &name)?
					.and_then(Var::as_scalar)
					.map(BString::from);
				if let Some(t) = &target {
					dynvars::look(ex.k, ex.cx, ex.vp, t, dynvars::Site::Indirect)?;
				}
				Ok(target.map_or(Val::Unset, Val::Str))
			});
		}
		// `${!a[@]}` lists the keys; with an operator (`${!v[@]@Q}`) it is an
		// indirection through the value of `v[@]`.
		if let (ParamRef::Var(name), Some(SubIr::At | SubIr::Star), false) =
			(&p.param, &p.index, p.indirect)
		{
			let name = name.clone();
			let star = matches!(p.index, Some(SubIr::Star));
			let v = self.read_atom(|ex| {
				dynvars::look(ex.k, ex.cx, ex.vp, &name, dynvars::Site::Keys)?;
				if let Some(table) = dynamic_table(&name) {
					let items = ex.hash_table(table)?.into_iter().map(|(k, _)| k).collect();
					return Ok(Val::List { items, star });
				}
				Ok(match state::lookup(&ex.k.root, ex.cx.store, ex.vp, &name)? {
					Some(var) => Val::List { items: var.keys(), star },
					None => Val::List { items: Vec::new(), star },
				})
			})?;
			return Ok(match v {
				Val::List { items, .. } => Val::List { items, star },
				other => other,
			});
		}
		let direct = ParamIr {
			param:    p.param.clone(),
			index:    p.index.clone(),
			op:       OpIr::None,
			indirect: false,
			quoted:   p.quoted,
			braced:   p.braced,
			reread:   None,
		};
		let v = self.value(unit, &direct)?;
		// bash looks a special variable up once more after its value.
		if let (ParamRef::Var(n), None) = (&p.param, &p.index)
			&& dynvars::Special::of(n).is_some()
		{
			self.effect(|ex| Ok(dynvars::look(ex.k, ex.cx, ex.vp, n, dynvars::Site::Indirect)?))?;
		}
		let target = match v {
			Val::Str(s) => s,
			Val::List { items, .. } => BString::from(items.join(&b' ')),
			// bash: an unset variable cannot be followed (`a[7]: invalid
			// indirect expansion` for an element of an unset array), but an
			// unset element of a set variable reads as unset; so does an
			// unset positional or special parameter.
			Val::Unset => {
				if let ParamRef::Var(n) = &p.param {
					let set = p.index.is_some()
						&& state::lookup(&self.k.root, self.cx.store, self.vp, n)?.is_some();
					if !set {
						return Err(Stop::Fail(Diag::InvalidIndirect {
							name: Self::unbound_name(unit, p, false),
						}));
					}
				}
				return Ok(Val::Unset);
			},
		};
		let (name, index) = match target.find_byte(b'[') {
			Some(i) if target.ends_with(b"]") => {
				(BString::from(&target[..i]), Some(BString::from(&target[i + 1..target.len() - 1])))
			},
			_ => (target, None),
		};
		// `${!@}` / `${!*}` with no parameters name nothing: unset, no error.
		if name.is_empty() && matches!(p.param, ParamRef::At | ParamRef::Star) {
			return Ok(Val::Unset);
		}
		if name.is_empty()
			|| (!super::is_ident(&name)
				&& !name.iter().all(u8::is_ascii_digit)
				&& !matches!(name.as_slice(), b"@" | b"*" | b"#" | b"?"))
		{
			return Err(Stop::Fail(Diag::InvalidVarName { name }));
		}
		let list = matches!(index.as_ref().map(|i| i.as_slice()), Some(b"@" | b"*"));
		let star = matches!(index.as_ref().map(|i| i.as_slice()), Some(b"*"));
		if name.iter().all(u8::is_ascii_digit) {
			let n: u32 = std::str::from_utf8(&name)
				.ok()
				.and_then(|n| n.parse().ok())
				.unwrap_or(0);
			return self.read_atom(|ex| ex.special(&ParamRef::Positional(n)));
		}
		match name.as_slice() {
			b"@" | b"*" => {
				let items = self.read_atom(|ex| {
					Ok(Val::List {
						items: state::positional(&ex.k.root, ex.cx.store, ex.vp)?,
						star:  false,
					})
				})?;
				return Ok(match items {
					Val::List { items, .. } => Val::List { items, star: name.as_slice() == b"*" },
					other => other,
				});
			},
			_ => {},
		}
		let idx = match index {
			Some(sub) if !list => Some(self.element_key(&name, &sub)?),
			_ => None,
		};
		let v = self.read_atom(|ex| ex.var_value(&name, idx.as_ref().map(|i| i.as_slice()), list))?;
		Ok(match v {
			Val::List { items, .. } => Val::List { items, star },
			other => other,
		})
	}

	fn transform(&mut self, p: &ParamIr, v: Val, op: u8) -> X<Val> {
		Ok(match op {
			b'Q' => map_val(v, quote::single),
			b'E' => map_val(v, crate::bash::ir::ansi_c),
			b'U' => map_val(v, |s| BString::from(s.to_uppercase())),
			b'L' => map_val(v, |s| BString::from(s.to_lowercase())),
			b'u' => map_val(v, |s| case_convert(s, CaseIr::Upper, false, None)),
			// Declared-but-unset variables keep their attributes here; a name
			// reference's are its target's.
			b'a' => {
				let target = match &p.param {
					ParamRef::Var(n) => self.described(n)?,
					_ => None,
				};
				let attrs = match target {
					Some(t) => state::lookup_declared(&self.k.root, self.cx.store, self.vp, &t)?
						.map(attr_letters),
					None => None,
				};
				let attrs = attrs.unwrap_or_default();
				// One copy per element of `${a[@]@a}`.
				match v {
					Val::List { items, star } if !items.is_empty() => {
						Val::List { items: vec![attrs; items.len()], star }
					},
					_ => Val::Str(attrs),
				}
			},
			// bash `string_var_assignment` / `array_var_assignment`, of a name
			// reference's target.
			b'A' => match (&p.param, &p.index) {
				(ParamRef::At | ParamRef::Star, _) => {
					let Val::List { items, .. } = v else {
						return Ok(Val::Unset);
					};
					let mut out = BString::from("set --");
					for it in &items {
						out.push(b' ');
						out.extend_from_slice(&quote::single(it));
					}
					Val::Str(out)
				},
				(ParamRef::Var(name), sub) => {
					let Some(name) = self.described(name)? else {
						return Ok(Val::Unset);
					};
					let Some(var) =
						state::lookup_declared(&self.k.root, self.cx.store, self.vp, &name)?.cloned()
					else {
						return Ok(Val::Unset);
					};
					let whole = matches!(sub, Some(SubIr::At | SubIr::Star));
					// A scalar's `${x[@]@A}` is its `${x@A}`.
					if whole && !matches!(var.value, VarValue::Str(_)) {
						let mut out = Vec::new();
						super::builtins::declare_line(&name, Some(&var), &mut out);
						return Ok(Val::Str(BString::from(out)));
					}
					let value = match v {
						Val::Str(s) => Some(s),
						Val::List { items, .. } if whole => items.into_iter().next(),
						_ => None,
					};
					let letters = attr_letters(&var);
					let mut out = BString::default();
					if !letters.is_empty() {
						out.extend_from_slice(b"declare -");
						out.extend_from_slice(&letters);
						out.push(b' ');
					}
					match value {
						Some(s) => {
							out.extend_from_slice(&name);
							out.push(b'=');
							out.extend_from_slice(&quote::single(&s));
						},
						None if !letters.is_empty() => out.extend_from_slice(&name),
						None => return Ok(Val::Unset),
					}
					Val::Str(out)
				},
				_ => map_val(v, |s| BString::from(s)),
			},
			b'P' => match v {
				Val::Unset => Val::Unset,
				Val::Str(s) => Val::Str(self.prompt(&s)?),
				Val::List { items, star } => {
					let mut out = Vec::with_capacity(items.len());
					for it in &items {
						out.push(self.prompt(it)?);
					}
					Val::List { items: out, star }
				},
			},
			b'K' | b'k' => {
				// Without `[@]`/`[*]` these quote the value like `@Q`.
				let (ParamRef::Var(name), Some(SubIr::At | SubIr::Star)) = (&p.param, &p.index) else {
					return Ok(map_val(v, quote::single));
				};
				let Some(var) = state::lookup(&self.k.root, self.cx.store, self.vp, name)?.cloned()
				else {
					return Ok(Val::Unset);
				};
				// A scalar's one value, quoted as `@Q` quotes it.
				if matches!(var.value, VarValue::Str(_)) {
					return Ok(map_val(v, quote::single));
				}
				let assoc = matches!(var.value, VarValue::Assoc(_));
				let pairs: Vec<(BString, BString)> = var.keys().into_iter().zip(var.values()).collect();
				if op == b'K' {
					// bash `print_assoc_assignment`-style: keys as `declare -p`
					// shows them (bare when plain), values double-quoted; an
					// associative array ends with a space.
					let mut s = BString::default();
					for (i, (k, val)) in pairs.iter().enumerate() {
						if i > 0 {
							s.push(b' ');
						}
						if assoc {
							s.extend_from_slice(&quote::assoc_key(k));
						} else {
							s.extend_from_slice(k);
						}
						s.push(b' ');
						s.extend_from_slice(&quote::declare(val));
					}
					if assoc && !pairs.is_empty() {
						s.push(b' ');
					}
					Val::Str(s)
				} else {
					// `"${a[*]@k}"` joins like `"${a[*]}"`.
					Val::List {
						items: pairs.into_iter().flat_map(|(k, v)| [k, v]).collect(),
						star:  matches!(p.index, Some(SubIr::Star)),
					}
				}
			},
			_ => {
				return Err(Stop::Fail(Diag::BadSubst { text: Self::param_text(p) }));
			},
		})
	}
}

/// The variable (and element) a nameref chain ends at, for arithmetic.
fn deref_target<'a>(
	target: &'a state::Deref,
	name: &'a [u8],
	index: Option<&'a [u8]>,
) -> (&'a [u8], Option<&'a [u8]>) {
	match target {
		state::Deref::To { name: t, index: Some(i) } if index.is_none() => {
			(t.as_slice(), Some(i.as_slice()))
		},
		state::Deref::To { name: t, .. } => (t.as_slice(), index),
		state::Deref::Plain | state::Deref::Circular => (name, index),
	}
}

/// The value of `var` as `${v}` / `${v[index]}` / `${v[@]}` (`list`) read
/// it, without warnings (an index before the start reads unset).
fn plain_element(var: &Var, index: Option<&[u8]>, list: bool) -> Val {
	if list {
		return Val::List { items: var.values(), star: false };
	}
	let value = match index {
		None => var.as_scalar(),
		Some(i) if matches!(var.value, VarValue::Assoc(_)) => var.key(i),
		Some(i) => {
			let n: i64 = std::str::from_utf8(i)
				.ok()
				.and_then(|i| i.parse().ok())
				.unwrap_or(0);
			var.index(if n < 0 { var.next_index() + n } else { n })
		},
	};
	value.map_or(Val::Unset, |s| Val::Str(BString::from(s)))
}

/// The entries of `table` (`BASH_CMDS`, `BASH_ALIASES`) in bash's order.
fn hash_table(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	table: crate::bash::store::Table,
) -> Result<Vec<(BString, BString)>, StoreError> {
	let items: Vec<(BString, BString)> = state::scan(&k.root, cx.store, vp, table)?
		.into_iter()
		.filter_map(|(key, r)| match (key, r) {
			(
				crate::bash::store::KeyBuf::CmdHash(n),
				crate::bash::store::Record::CmdHash { path, .. },
			) => Some((n, path)),
			(crate::bash::store::KeyBuf::Alias(n), crate::bash::store::Record::Alias(p)) => {
				Some((n, p))
			},
			_ => None,
		})
		.collect();
	// bash's hash tables: 256 buckets for commands, 64 for aliases.
	let buckets = if table == crate::bash::store::Table::CmdHash {
		state::CMD_HASH_BUCKETS
	} else {
		state::ALIAS_HASH_BUCKETS
	};
	let order = state::hash_order(&items, buckets);
	Ok(order.into_iter().cloned().collect())
}

/// bash's dynamic variables, computed on every read (`line` is `$LINENO`);
/// `None` for any other name; for a value cell `unset` removed (a plain
/// variable from then on, [`Kernel::cell_plain`]); and for a value cell a
/// visible local or temporary of the name hides, which is that one's plain
/// variable (`make_local_variable` and `assign_in_env` copy no value
/// function), as for `RANDOM` and `SECONDS` ([`dynvars::visible`]). A
/// value-cell variable keeps what was computed as its value, which
/// `declare -p` and `set` list ([`dynvars::keep_cell`]).
fn dynamic_value(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	line: u32,
	name: &[u8],
) -> Result<Option<DynVal>, StoreError> {
	if vp.mode.dialect() == crate::bash::ids::Dialect::Bash
		&& let Some(i) = dynvars::cell_index(name)
		&& (k.cell_plain(vp, i)
			|| state::lookup_declared_scoped(&k.root, cx.store, vp, name)?
				.1
				.is_some())
	{
		return Ok(None);
	}
	let v = dynamic_compute(k, cx, vp, line, name)?;
	if let Some(v) = &v
		&& dynvars::cell_attrs(name).is_some()
	{
		dynvars::keep_cell(k, cx.store, vp, name, v.to_value())?;
	}
	Ok(v)
}

/// `declare -p NAME` of bash's dynamic variable `name`: its lookup (a
/// value-cell variable keeps the result, [`dynvars::keep_cell`]), and the
/// variable to print for one that keeps none (the call-stack arrays,
/// `PIPESTATUS` once a command's status is recorded). `None` for another
/// name, in zsh code, and for a value cell (its record is printed).
///
/// # Errors
/// [`StoreError`] when the store cannot be read.
pub fn look_dynamic(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	name: &[u8],
) -> Result<Option<Var>, StoreError> {
	if vp.mode.dialect() != crate::bash::ids::Dialect::Bash || !is_dynamic(name) {
		return Ok(None);
	}
	if matches!(name, b"BASH_ARGC" | b"BASH_ARGV") {
		super::callstack::read_base(k, cx.store, vp)?;
	}
	let line = super::exec::current_line(vp);
	let v = dynamic_value(k, cx, vp, line, name)?;
	if dynvars::cell_attrs(name).is_some() {
		return Ok(None);
	}
	Ok(match v {
		Some(v @ DynVal::List(_))
			if !(name == b"PIPESTATUS" && matches!(&v, DynVal::List(l) if l.is_empty())) =>
		{
			Some(Var { attrs: Attrs::INDEXED, value: v.into_value() })
		},
		Some(v @ DynVal::Assoc(_)) => Some(Var { attrs: Attrs::ASSOC, value: v.into_value() }),
		_ => None,
	})
}

/// [`dynamic_value`] without the cell.
fn dynamic_compute(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	line: u32,
	name: &[u8],
) -> Result<Option<DynVal>, StoreError> {
	Ok(Some(match name {
		// Bash code's `RANDOM` and `SECONDS` are variables with value
		// functions: [`Expander::var_value`] reads them while they are
		// special ([`dynvars`]); after `unset` or an array assignment, or
		// with a local or temporary of the name in scope, they are plain.
		b"RANDOM" | b"SECONDS" if vp.mode.dialect() == crate::bash::ids::Dialect::Bash => {
			return Ok(None);
		},
		b"RANDOM" => {
			DynVal::Str(BString::from(k.next_random(cx, vp).format_into(&mut NumBuffer::new())))
		},
		b"SRANDOM" => DynVal::Str(BString::from(
			((cx.host.random() & 0xffff_ffff) as u32).format_into(&mut NumBuffer::new()),
		)),
		b"SECONDS" => DynVal::Str(BString::from(
			k.seconds_now(vp, cx.host.now_ns())
				.format_into(&mut NumBuffer::new()),
		)),
		b"EPOCHSECONDS" => {
			DynVal::Str(BString::from(cx.host.wall().secs.format_into(&mut NumBuffer::new())))
		},
		b"EPOCHREALTIME" => {
			let w = cx.host.wall();
			DynVal::Str(BString::from(format!("{}.{:06}", w.secs, w.nanos / 1000)))
		},
		b"LINENO" => DynVal::Str(BString::from(line.format_into(&mut NumBuffer::new()))),
		b"BASH_COMMAND" => DynVal::Str(BString::from(vp.command_text())),
		b"BASH_CMDS" => DynVal::Assoc(hash_table(k, cx, vp, crate::bash::store::Table::CmdHash)?),
		b"BASH_ALIASES" => DynVal::Assoc(hash_table(k, cx, vp, crate::bash::store::Table::Alias)?),
		b"DIRSTACK" => DynVal::List(super::builtins::dirstack::dirstack_value(cx.store, vp)?),
		// bash: the shell's own process outside a subshell, `$$`; a
		// subshell's own (here its vpid). A nested in-engine shell's `$$` is
		// its vpid already. While a command's redirections are expanded in
		// its child ([`Kernel::redirs_child_pid`]), the child's.
		b"BASHPID" => DynVal::Str(match (k.redirs_child_pid, vp.parent) {
			(Some(pid), _) => BString::from(pid.0.format_into(&mut NumBuffer::new())),
			(None, None) => match state::record(
				cx.store,
				vp,
				crate::bash::store::Key::Misc(crate::bash::store::MiscKey::ShellPid),
			)? {
				Some(crate::bash::store::Record::Misc(v)) => v.clone(),
				_ => BString::from(k.shell_pid.format_into(&mut NumBuffer::new())),
			},
			(None, Some(_)) => BString::from(vp.vpid.0.format_into(&mut NumBuffer::new())),
		}),
		b"BASH_SUBSHELL" => {
			DynVal::Str(BString::from(super::subshell_depth(vp).format_into(&mut NumBuffer::new())))
		},
		b"PIPESTATUS" => DynVal::List(
			vp.pipestatus
				.iter()
				.map(|s| BString::from(s.format_into(&mut NumBuffer::new())))
				.collect(),
		),
		// bash's call-stack arrays (`FUNCNAME` is invisible outside functions).
		b"FUNCNAME" | b"BASH_SOURCE" | b"BASH_LINENO" | b"BASH_ARGC" | b"BASH_ARGV" => {
			match super::callstack::array(k, cx.store, vp, name)? {
				Some(list) => DynVal::List(list),
				None => return Ok(None),
			}
		},
		_ => return Ok(None),
	}))
}

/// Whether [`Expander::dynamic`] computes `name` (keep in sync).
const fn is_dynamic(name: &[u8]) -> bool {
	// Most names fail on the first byte, before the string compares.
	matches!(name.first(), Some(b'B' | b'D' | b'E' | b'F' | b'L' | b'P' | b'R' | b'S'))
		&& matches!(
			name,
			b"RANDOM"
				| b"SRANDOM"
				| b"SECONDS"
				| b"EPOCHSECONDS"
				| b"EPOCHREALTIME"
				| b"LINENO"
				| b"BASH_COMMAND"
				| b"BASH_CMDS"
				| b"BASH_ALIASES"
				| b"DIRSTACK"
				| b"BASHPID"
				| b"BASH_SUBSHELL"
				| b"PIPESTATUS"
				| b"FUNCNAME"
				| b"BASH_SOURCE"
				| b"BASH_LINENO"
				| b"BASH_ARGC"
				| b"BASH_ARGV"
		)
}

/// Value of a dynamic variable.
enum DynVal {
	Str(BString),
	List(Vec<BString>),
	/// `(key, value)` pairs in bash's hash-table order.
	Assoc(Vec<(BString, BString)>),
}

impl DynVal {
	/// The value as a variable holds it.
	fn into_value(self) -> VarValue {
		match self {
			Self::Str(s) => VarValue::Str(s),
			Self::List(items) => {
				VarValue::Indexed(items.into_iter().zip(0i64..).map(|(v, i)| (i, v)).collect())
			},
			Self::Assoc(pairs) => VarValue::Assoc(pairs.into_iter().collect()),
		}
	}

	/// [`Self::into_value`] of a copy.
	fn to_value(&self) -> VarValue {
		match self {
			Self::Str(s) => VarValue::Str(s.clone()),
			Self::List(items) => VarValue::Indexed(
				items
					.iter()
					.cloned()
					.zip(0i64..)
					.map(|(v, i)| (i, v))
					.collect(),
			),
			Self::Assoc(pairs) => VarValue::Assoc(pairs.iter().cloned().collect()),
		}
	}
}

/// The dynamic associative arrays: the table each one shows.
const fn dynamic_table(name: &[u8]) -> Option<crate::bash::store::Table> {
	match name {
		b"BASH_CMDS" => Some(crate::bash::store::Table::CmdHash),
		b"BASH_ALIASES" => Some(crate::bash::store::Table::Alias),
		_ => None,
	}
}

/// Attribute letters of `${x@a}` / `declare -p`, in bash's order.
pub fn attr_letters(v: &Var) -> BString {
	let mut s = BString::default();
	// bash `var_attribute_string`: a A i n r t x c l u.
	for (a, c) in [
		(Attrs::INDEXED, b'a'),
		(Attrs::ASSOC, b'A'),
		(Attrs::INTEGER, b'i'),
		(Attrs::NAMEREF, b'n'),
		(Attrs::READONLY, b'r'),
		(Attrs::TRACE, b't'),
		(Attrs::EXPORT, b'x'),
		(Attrs::CAPITALIZE, b'c'),
		(Attrs::LOWER, b'l'),
		(Attrs::UPPER, b'u'),
	] {
		let present = v.attrs.contains(a)
			|| (a == Attrs::INDEXED && matches!(v.value, VarValue::Indexed(_)))
			|| (a == Attrs::ASSOC && matches!(v.value, VarValue::Assoc(_)));
		if present {
			s.push(c);
		}
	}
	s
}

/// The brackets `$(`, `${` and `$[` open and close.
const fn pair_of(open: u8) -> (u8, u8) {
	match open {
		b'(' => (b'(', b')'),
		b'{' => (b'{', b'}'),
		_ => (b'[', b']'),
	}
}

/// Append an expanded subscript `value` backslash-quoted for the evaluator
/// (bash `sh_backslash_quote` with `expand_array_subscript`'s table: `[`,
/// `]`, `$`, `` ` ``, `~`, `\`, `'`, `"`), escaped once more for the
/// arithmetic-text parse that reads `out`.
fn push_quoted_subscript(out: &mut Vec<u8>, value: &[u8]) {
	for &c in value {
		match c {
			// `\c` that the arithmetic-text parse keeps as is.
			b'$' | b'`' | b'"' | b'\\' => out.extend_from_slice(&[b'\\', b'\\', b'\\', c]),
			b'[' | b']' | b'~' | b'\'' => out.extend_from_slice(&[b'\\', c]),
			_ => out.push(c),
		}
	}
}

/// The index of the `` ` `` closing a command substitution whose text
/// starts at `i`.
const fn skip_backquote(s: &[u8], mut i: usize) -> Option<usize> {
	while i < s.len() {
		match s[i] {
			b'\\' => i += 2,
			b'`' => return Some(i),
			_ => i += 1,
		}
	}
	None
}

/// The index of the `"` closing a double-quoted string whose text starts
/// at `i` (bash `skip_double_quoted`).
fn skip_dquoted(s: &[u8], mut i: usize) -> Option<usize> {
	while i < s.len() {
		match s[i] {
			b'\\' => i += 2,
			b'"' => return Some(i),
			b'`' => i = skip_backquote(s, i + 1)? + 1,
			b'$' if matches!(s.get(i + 1), Some(b'(' | b'{' | b'[')) => {
				let (open, close) = pair_of(s[i + 1]);
				i = skip_pair(s, i + 2, open, close)? + 1;
			},
			_ => i += 1,
		}
	}
	None
}

/// bash `skip_matched_pair`: the index of the `close` matching an `open`
/// just before `i` (nested pairs counted; quoted strings, escapes and
/// substitutions skipped); `None` when unterminated.
fn skip_pair(s: &[u8], mut i: usize, open: u8, close: u8) -> Option<usize> {
	let mut depth = 1usize;
	while i < s.len() {
		let c = s[i];
		if c == b'\\' {
			i += 2;
		} else if c == b'`' {
			i = skip_backquote(s, i + 1)? + 1;
		} else if c == open {
			depth += 1;
			i += 1;
		} else if c == close {
			depth -= 1;
			if depth == 0 {
				return Some(i);
			}
			i += 1;
		} else if c == b'\'' {
			i += s[i + 1..].iter().position(|&q| q == b'\'')? + 2;
		} else if c == b'"' {
			i = skip_dquoted(s, i + 1)? + 1;
		} else if c == b'$' && matches!(s.get(i + 1), Some(b'(' | b'{')) {
			let (o, cl) = pair_of(s[i + 1]);
			i = skip_pair(s, i + 2, o, cl)? + 1;
		} else {
			i += 1;
		}
	}
	None
}

/// Subscript text rewritten so that the arithmetic-text parse (double-quote
/// rules) expands it like an unquoted word, as bash's
/// `expand_subscript_string` does: `'…'` and `\c` quote, `"…"` and
/// substitutions are kept.
fn subscript_as_arith_text(sub: &[u8]) -> Vec<u8> {
	let special = |c: u8| matches!(c, b'$' | b'`' | b'"' | b'\\');
	let mut out = Vec::with_capacity(sub.len() + 8);
	let mut i = 0;
	while i < sub.len() {
		let c = sub[i];
		let end = match c {
			b'\\' => {
				match sub.get(i + 1) {
					Some(b'\n') => {},
					Some(&d) if special(d) => out.extend_from_slice(&[b'\\', d]),
					Some(&d) => out.push(d),
					None => out.push(b'\\'),
				}
				i += 2;
				continue;
			},
			b'\'' => {
				let Some(n) = sub[i + 1..].iter().position(|&q| q == b'\'') else {
					out.extend_from_slice(&sub[i..]);
					break;
				};
				for &d in &sub[i + 1..i + 1 + n] {
					if special(d) {
						out.push(b'\\');
					}
					out.push(d);
				}
				i += n + 2;
				continue;
			},
			b'"' => skip_dquoted(sub, i + 1),
			b'`' => skip_backquote(sub, i + 1),
			b'$' if matches!(sub.get(i + 1), Some(b'(' | b'{' | b'[')) => {
				let (open, close) = pair_of(sub[i + 1]);
				skip_pair(sub, i + 2, open, close)
			},
			_ => {
				out.push(c);
				i += 1;
				continue;
			},
		};
		let end = end.map_or(sub.len(), |e| e + 1);
		out.extend_from_slice(&sub[i..end]);
		i = end;
	}
	out
}

/// Source text of word `w` as written (a subscript in `set -u` errors).
fn word_source(unit: &Unit, w: u32) -> &[u8] {
	unit
		.words
		.get(w as usize)
		.and_then(|w| unit.nodes.get(w.node as usize))
		.and_then(|n| unit.source.get(n.lo as usize..n.hi as usize))
		.unwrap_or_default()
}

/// `[a, b)` of a substring with bash's negative-offset rules; `None` when
/// out of range.
fn slice_bounds(n: usize, off: i64, len: Option<i64>) -> Option<(usize, usize)> {
	let n = n as i64;
	let start = if off < 0 { n + off } else { off };
	if start < 0 || start > n {
		return None;
	}
	let end = match len {
		None => n,
		Some(l) if l < 0 => n + l,
		Some(l) => (start + l).min(n),
	};
	if end < start {
		return None;
	}
	Some((start as usize, end as usize))
}

fn map_val(v: Val, f: impl Fn(&[u8]) -> BString) -> Val {
	match v {
		Val::Unset => Val::Unset,
		Val::Str(s) => Val::Str(f(&s)),
		Val::List { items, star } => Val::List { items: items.iter().map(|s| f(s)).collect(), star },
	}
}

fn trim(text: &[u8], pat: &Pattern, suffix: bool, longest: bool) -> BString {
	let kept = if suffix {
		pat.suffix(text, longest).map(|start| &text[..start])
	} else {
		pat.prefix(text, longest).map(|end| &text[end..])
	};
	BString::from(kept.unwrap_or(text))
}

/// The replacement text, as bash's `strcreplace`: `&` is the match, `\&`
/// a literal `&`, `\\` a backslash, any other `\x` stays `\x`.
fn replacement(rep: &[u8], matched: &[u8], out: &mut Vec<u8>) {
	let mut i = 0;
	while i < rep.len() {
		match rep[i] {
			b'\\' if matches!(rep.get(i + 1), Some(b'&' | b'\\')) => {
				out.push(rep[i + 1]);
				i += 2;
			},
			b'&' => {
				out.extend_from_slice(matched);
				i += 1;
			},
			c => {
				out.push(c);
				i += 1;
			},
		}
	}
}

fn replace(
	text: &[u8],
	pat: &Pattern,
	empty: bool,
	mode: ReplaceIr,
	rep: Option<&[u8]>,
) -> BString {
	let rep = rep.unwrap_or_default();
	let len = text.len();
	let mut out = Vec::with_capacity(len);
	match mode {
		ReplaceIr::Prefix => {
			if let Some(end) = pat.prefix(text, true) {
				replacement(rep, &text[..end], &mut out);
				out.extend_from_slice(&text[end..]);
				return BString::from(out);
			}
			return BString::from(text);
		},
		ReplaceIr::Suffix => {
			if let Some(start) = pat.suffix(text, true) {
				out.extend_from_slice(&text[..start]);
				replacement(rep, &text[start..], &mut out);
				return BString::from(out);
			}
			return BString::from(text);
		},
		ReplaceIr::First | ReplaceIr::All => {},
	}
	if empty {
		return BString::from(text);
	}
	// An empty value: a pattern matching the empty string is replaced
	// (`var=; ${var//*/x}` is `x`).
	if len == 0 {
		if pat.find(text, 0).is_some() {
			replacement(rep, text, &mut out);
			return BString::from(out);
		}
		return BString::from(text);
	}
	// bash `match_pattern` with `MATCH_ANY`: leftmost-longest matches; an
	// empty one is skipped by one character.
	let mut i = 0;
	while i < len {
		let Some(m) = pat.find(text, i) else {
			break;
		};
		out.extend_from_slice(&text[i..m.start]);
		if m.end > m.start {
			replacement(rep, &text[m.clone()], &mut out);
			i = m.end;
			if mode == ReplaceIr::First {
				break;
			}
		} else {
			if m.start >= len {
				i = len;
				break;
			}
			let step = bstr::decode_utf8(&text[m.start..]).1.max(1);
			out.extend_from_slice(&text[m.start..m.start + step]);
			i = m.start + step;
		}
	}
	out.extend_from_slice(&text[i..]);
	BString::from(out)
}

fn case_convert(s: &[u8], mode: CaseIr, all: bool, pat: Option<&Pattern>) -> BString {
	let text = s.to_str_lossy();
	let mut out = String::with_capacity(text.len());
	for (i, c) in text.chars().enumerate() {
		let mut tmp = [0; char::MAX_LEN_UTF8];
		let hit =
			(all || i == 0) && pat.is_none_or(|p| p.matches(c.encode_utf8(&mut tmp).as_bytes()));
		if hit {
			match mode {
				CaseIr::Upper => out.extend(c.to_uppercase()),
				CaseIr::Lower => out.extend(c.to_lowercase()),
				CaseIr::Toggle => {
					if c.is_uppercase() {
						out.extend(c.to_lowercase());
					} else {
						out.extend(c.to_uppercase());
					}
				},
			}
		} else {
			out.push(c);
		}
	}
	BString::from(out)
}

impl Sink<'_> {
	/// Literal text (quoted: not split, escaped in patterns).
	fn lit(&mut self, b: &[u8], quoted: bool) {
		match self {
			Self::Fields(f) => {
				if quoted {
					f.push_quoted(b);
				} else {
					f.push_raw(b);
				}
				f.have |= quoted || !b.is_empty();
			},
			Self::Scalar(s) => s.extend_from_slice(b),
			Self::Pattern(s) => {
				if quoted {
					quote::glob_escape(b, s);
				} else {
					s.extend_from_slice(b);
				}
			},
			Self::Regex(s) => {
				for &c in b {
					if quoted || matches!(c, CTLESC | CTLNUL) {
						s.push(CTLESC);
					}
					s.push(c);
				}
			},
		}
	}

	/// An expansion result (unquoted: split in field context). A quoted
	/// empty result does not make a field by itself: the compiler ends
	/// each double-quoted group with an explicit quoted null unless the
	/// group holds a `"$@"`-style list (`"$xxx$@"` with no parameters is no
	/// word at all).
	fn value(&mut self, v: &[u8], quoted: bool) {
		match self {
			Self::Fields(f) => {
				if quoted {
					f.push_quoted(v);
					f.have |= !v.is_empty();
				} else {
					f.split(v);
				}
			},
			_ => self.lit(v, quoted),
		}
	}
}

/// One element of an expanded compound assignment `(…)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompoundElem {
	/// `[key]=` (expanded, not split); `None` for an unkeyed word.
	pub key:    Option<BString>,
	/// `[key]+=`.
	pub append: bool,
	/// The value (one word of an unkeyed element).
	pub value:  BString,
}

/// Whether bash re-parses text of `p` through its reader as it expands it,
/// whether or not it expands that text: `extract_dollar_brace_string` hands
/// each `$( )`, `${ ;}`, `${| ;}`, `<( )` and `>( )` of the `${ … }` to
/// `xparse_dolparen`, and each `$( )` of `$(( ))` text through
/// `extract_delimited_string`, at any depth of nested parameters; a
/// backquote and `$(( ))` text without one are not ([`Part::Comsub`]'s
/// `text`). So a job is reported before an operand bash does not expand
/// (`${x:-$( )}` with `x` set).
fn param_reparsed(unit: &Unit, p: &ParamIr) -> bool {
	let index = match p.index {
		Some(SubIr::Expr(w)) => Some(w),
		_ => None,
	};
	let words: [Option<u32>; 2] = match &p.op {
		OpIr::Default { word, .. } | OpIr::Assign { word, .. } | OpIr::Alt { word, .. } => {
			[Some(*word), None]
		},
		OpIr::Error { word, .. } => [*word, None],
		OpIr::Trim { pat, .. } => [Some(*pat), None],
		OpIr::Replace { pat, rep, .. } => [Some(*pat), *rep],
		OpIr::Case { pat, .. } => [*pat, None],
		OpIr::None
		| OpIr::Length
		| OpIr::Indirect
		| OpIr::PrefixNames { .. }
		| OpIr::Substr { .. }
		| OpIr::Transform(_)
		| OpIr::BadTransform(..) => [None, None],
	};
	std::iter::once(index)
		.chain(words)
		.flatten()
		.any(|w| word_reparsed(unit, w))
}

/// Whether word `w` of `unit` holds text bash re-parses ([`param_reparsed`]).
fn word_reparsed(unit: &Unit, w: u32) -> bool {
	unit.words.get(w as usize).is_some_and(|word| {
		word.parts.iter().any(|part| match part {
			Part::Comsub { text: Some(_), .. } | Part::ProcSub { .. } => true,
			Part::Arith { text, .. } => arith_reparsed(text),
			Part::Param(inner) => param_reparsed(unit, inner),
			_ => false,
		})
	})
}

/// Whether `$(( ))` text `text` holds a `$( )`, `${ ;}` or `${| ;}`, which
/// bash re-parses as it extracts the text (`extract_delimited_string`'s
/// `SX_COMMAND` case); a backslash quotes the next byte, single quotes their
/// text.
fn arith_reparsed(text: &[u8]) -> bool {
	let mut i = 0;
	while let Some(&c) = text.get(i) {
		match c {
			b'\\' => i += 2,
			b'\'' => {
				i += 1
					+ text[i + 1..]
						.iter()
						.position(|&b| b == b'\'')
						.map_or(text.len(), |n| n + 1);
			},
			b'$' => {
				match (text.get(i + 1), text.get(i + 2)) {
					(Some(b'('), Some(b'(')) => {},
					(Some(b'('), _) => return true,
					(Some(b'{'), Some(b' ' | b'\t' | b'\n' | b'|')) => return true,
					_ => {},
				}
				i += 1;
			},
			_ => i += 1,
		}
	}
	false
}

/// The `(…)` text a declaration builtin re-reads: each value (and key)
/// single-quoted, `[k]=v` / `[k]+=v` for keyed elements.
pub fn compound_text(elems: &[CompoundElem]) -> BString {
	let mut text = BString::from("(");
	for (i, e) in elems.iter().enumerate() {
		if i > 0 {
			text.push(b' ');
		}
		if let Some(key) = &e.key {
			text.push(b'[');
			text.extend_from_slice(&compound_quote(key));
			text.extend_from_slice(if e.append { b"]+=" } else { b"]=" });
		}
		text.extend_from_slice(&compound_quote(&e.value));
	}
	text.push(b')');
	text
}

/// One word of [`compound_text`]. A zsh value with a NUL byte (p10k's
/// `typeset -a x=( $'a\0b' )`) stays raw inside single quotes: the
/// `$'\0'` form [`quote::single`] would write ends the value when re-read.
fn compound_quote(word: &[u8]) -> BString {
	if !word.contains(&0) {
		return quote::single(word);
	}
	let mut out = Vec::with_capacity(word.len() + 2);
	out.push(b'\'');
	for &c in word {
		if c == b'\'' {
			out.extend_from_slice(b"'\\''");
		} else {
			out.push(c);
		}
	}
	out.push(b'\'');
	BString::from(out)
}

/// Whether `IFS` holds character `c` (one byte, or with `wide` one UTF-8
/// character, an invalid byte counting as its own character).
fn ifs_has(ifs: &[u8], c: &[u8], wide: bool) -> bool {
	if !wide {
		return ifs.contains(&c[0]);
	}
	let mut j = 0;
	while j < ifs.len() {
		let m = bstr::decode_utf8(&ifs[j..]).1.max(1);
		if &ifs[j..j + m] == c {
			return true;
		}
		j += m;
	}
	false
}

/// The bytes of `w`'s literal parts (a capacity hint).
fn lit_len(w: &Word) -> usize {
	w.parts
		.iter()
		.map(|p| match p {
			Part::Lit(b) | Part::Quoted(b) => b.len(),
			_ => 0,
		})
		.sum()
}

/// A cleared buffer from `pool`, or a new one.
fn spare(pool: &mut Vec<BString>) -> Vec<u8> {
	pool.pop().map_or_else(Vec::new, |b| {
		let mut v = Vec::from(b);
		v.clear();
		v
	})
}

/// The text of a [`Word::fixed`] word (quotes removed), borrowed from the
/// IR when it has one part.
fn fixed_text(w: &Word) -> Cow<'_, [u8]> {
	match w.parts.as_slice() {
		[Part::Lit(b) | Part::Quoted(b)] => Cow::Borrowed(b.as_slice()),
		parts => {
			let mut out = Vec::with_capacity(lit_len(w));
			for p in parts {
				if let Part::Lit(b) | Part::Quoted(b) = p {
					out.extend_from_slice(b);
				}
			}
			Cow::Owned(out)
		},
	}
}

/// The pattern form of a [`Word::fixed`] word (quoted characters
/// backslash-escaped, as [`Expander::pattern`] makes it), borrowed from the
/// IR when it is one unquoted part.
fn fixed_pattern(w: &Word) -> Cow<'_, [u8]> {
	match w.parts.as_slice() {
		[Part::Lit(b)] => Cow::Borrowed(b.as_slice()),
		parts => {
			let mut out = Vec::with_capacity(lit_len(w));
			for p in parts {
				match p {
					Part::Lit(b) => out.extend_from_slice(b),
					Part::Quoted(b) => quote::glob_escape(b, &mut out),
					_ => {},
				}
			}
			Cow::Owned(out)
		},
	}
}

/// Whether an unquoted `rhs` word holding `$@` is split and rejoined
/// ([`Expander::op_word`]): `IFS` is set and starts with a non-whitespace
/// byte.
fn rejoins(ifs: Option<&[u8]>) -> bool {
	ifs.and_then(<[u8]>::first)
		.is_some_and(|&c| !matches!(c, b' ' | b'\t' | b'\n'))
}

/// The separator of `"$*"`: the first character of `IFS`, a space when
/// unset, nothing when null.
fn ifs_sep(ifs: Option<&[u8]>) -> &[u8] {
	match ifs {
		None => b" ",
		Some(s) => {
			let (_, n) = bstr::decode_utf8(s);
			&s[..n.max(1).min(s.len())]
		},
	}
}

/// bash's quoting marker for the next byte (`CTLESC`).
const CTLESC: u8 = 0x01;
/// bash's quoted-null marker (`CTLNUL`).
const CTLNUL: u8 = 0x7f;

/// Whether `c` is special in a POSIX ERE (bash's `ere_char`).
const fn is_ere_char(c: u8) -> bool {
	matches!(c, b'.' | b'[' | b'\\' | b'(' | b')' | b'*' | b'+' | b'?' | b'{' | b'|' | b'^' | b'$')
}

/// The regex text of a `CTLESC`-marked `=~` operand: a port of bash's
/// `quote_string_for_globbing` with `QGLOB_REGEXP | QGLOB_CTLESC`. Marked
/// ERE specials get a backslash, other marked bytes pass through, and
/// inside an unquoted bracket expression marked bytes lose their marker.
fn ere_quote(marked: &[u8]) -> Vec<u8> {
	let at = |idx: usize| marked.get(idx).copied();
	let mut out = Vec::with_capacity(marked.len() * 2);
	let (mut cclass, mut equiv, mut collsym) = (false, false, false);
	let mut i = 0;
	while i < marked.len() {
		let c = marked[i];
		if c == CTLESC {
			let Some(next) = at(i + 1) else {
				out.push(c);
				break;
			};
			if is_ere_char(next) {
				out.push(b'\\');
			}
			out.push(next);
			i += 2;
			continue;
		}
		if c != b'[' || (i > 0 && marked[i - 1] == CTLESC) {
			out.push(c);
			i += 1;
			continue;
		}
		// A bracket expression: copied with its markers dropped, or, when
		// it does not close, the `[` is literal text and scanning resumes
		// after it.
		out.push(b'[');
		let saved = out.len();
		let mut j = i + 1;
		let mut ch = at(j);
		j += 1;
		if ch == Some(b'^') {
			out.push(b'^');
			ch = at(j);
			j += 1;
		}
		if ch == Some(b']') {
			out.push(b']');
			ch = at(j);
			j += 1;
		}
		let closed = loop {
			let Some(c) = ch else {
				return out;
			};
			let next = at(j);
			match c {
				CTLESC => {
					let Some(byte) = next else {
						return out;
					};
					out.push(byte);
					j += 1;
				},
				b'[' if next == Some(b':') => {
					out.extend_from_slice(b"[:");
					j += 1;
					cclass = true;
				},
				b':' if cclass && next == Some(b']') => {
					out.extend_from_slice(b":]");
					j += 1;
					cclass = false;
				},
				b'[' if matches!(next, Some(b'=' | b'.')) => {
					out.push(b'[');
					out.push(marked[j]);
					j += 1;
					if at(j) == Some(b']') {
						out.push(b']');
						j += 1;
					}
					if next == Some(b'=') {
						equiv = true;
					} else {
						collsym = true;
					}
				},
				b'=' if equiv && next == Some(b']') => {
					out.extend_from_slice(b"=]");
					j += 1;
					equiv = false;
				},
				b'.' if collsym && next == Some(b']') => {
					out.extend_from_slice(b".]");
					j += 1;
					collsym = false;
				},
				_ => out.push(c),
			}
			ch = at(j);
			j += 1;
			match ch {
				Some(b']') => break true,
				None => break false,
				Some(_) => {},
			}
		};
		if closed {
			out.push(b']');
			i = j;
		} else {
			out.truncate(saved);
			i += 1;
		}
	}
	out
}

fn join(items: &[BString], sep: &[u8]) -> Vec<u8> {
	let mut out = Vec::new();
	for (i, it) in items.iter().enumerate() {
		if i > 0 {
			out.extend_from_slice(sep);
		}
		out.extend_from_slice(it);
	}
	out
}

/// Field accumulator.
struct Fields<'o> {
	cur:      Vec<u8>,
	/// The current field exists (has content or a quoted part).
	have:     bool,
	out:      &'o mut Vec<BString>,
	/// `IFS`; `None` = unset (default).
	ifs:      Option<Ifs>,
	/// Pathname expansion: where fields with active glob characters are
	/// recorded as `(index in out, escaped pattern)`; `None` = no globbing.
	globs:    Option<GlobSink<'o>>,
	/// Split per UTF-8 character (a UTF-8 locale and a non-ASCII `IFS`).
	utf8:     bool,
	/// Unquoted `$@` keeps one field per element, like `"$@"` (the inner
	/// pass of [`Expander::rejoin`]).
	whole_at: bool,
	/// Spare buffers for the next field ([`Expander::pool`]).
	pool:     Vec<BString>,
}

/// The pattern side of a field while pathname expansion is on.
struct GlobSink<'o> {
	/// The field as a pattern (quoted bytes escaped).
	pat:     Vec<u8>,
	extglob: bool,
	out:     &'o mut Vec<(u32, BString)>,
}

impl Fields<'_> {
	/// Unquoted bytes: glob characters stay active.
	fn push_raw(&mut self, b: &[u8]) {
		self.cur.extend_from_slice(b);
		if let Some(g) = &mut self.globs {
			g.pat.extend_from_slice(b);
		}
	}

	/// Quoted bytes: literal in the pattern.
	fn push_quoted(&mut self, b: &[u8]) {
		self.cur.extend_from_slice(b);
		if let Some(g) = &mut self.globs {
			quote::glob_escape(b, &mut g.pat);
		}
	}

	fn end(&mut self) {
		let next = spare(&mut self.pool);
		self
			.out
			.push(BString::from(std::mem::replace(&mut self.cur, next)));
		self.have = false;
		if let Some(g) = &mut self.globs {
			// Quoted bytes are escaped in the pattern, so only active glob
			// characters count.
			let pat = std::mem::take(&mut g.pat);
			if super::glob::has_meta(&pat, g.extglob) {
				g.out.push((self.out.len() as u32 - 1, BString::from(pat)));
			}
		}
	}

	/// A list value (`$@`, `$*`, `${a[@]}`, `${a[*]}`): `"$@"` keeps one
	/// field per element, `"$*"` joins with the `IFS` separator. Unquoted,
	/// the elements join with the separator and the result is split; with
	/// a null `IFS` every non-empty element is a field.
	fn list(&mut self, items: &[BString], quoted: bool, star: bool) {
		if quoted && star {
			let joined = join(items, ifs_sep(self.ifs.as_deref()));
			self.push_quoted(&joined);
			self.have = true;
		} else if quoted || (self.whole_at && !star) {
			for (i, it) in items.iter().enumerate() {
				if i > 0 {
					self.end();
				}
				self.push_quoted(it);
				self.have = true;
			}
		} else if self.ifs.as_ref().is_some_and(|s| s.is_empty()) {
			for (i, it) in items.iter().enumerate() {
				if i > 0 && self.have {
					self.end();
				}
				if !it.is_empty() {
					self.push_raw(it);
					self.have = true;
				}
			}
		} else {
			let joined = join(items, ifs_sep(self.ifs.as_deref()));
			self.split(&joined);
		}
	}

	/// bash word splitting of an unquoted expansion: runs of IFS whitespace
	/// delimit (and vanish at the ends), every other IFS byte ends a field,
	/// absorbing adjacent IFS whitespace.
	fn split(&mut self, value: &[u8]) {
		let ifs = self.ifs.take();
		self.split_with(ifs.as_deref().unwrap_or(DEFAULT_IFS), value);
		self.ifs = ifs;
	}

	fn split_with(&mut self, ifs: &[u8], value: &[u8]) {
		if ifs.is_empty() {
			self.push_raw(value);
			self.have |= !value.is_empty();
			return;
		}
		let is_ws = |c: &[u8]| matches!(c, b" " | b"\t" | b"\n") && ifs.contains(&c[0]);
		let wide = self.utf8;
		// Whitespace ended the current field; the next text starts a new one.
		let mut pending = false;
		let mut i = 0;
		while i < value.len() {
			let n = if wide {
				bstr::decode_utf8(&value[i..]).1.max(1)
			} else {
				1
			};
			let c = &value[i..i + n];
			i += n;
			if is_ws(c) {
				if self.have {
					pending = true;
				}
			} else if ifs_has(ifs, c, wide) {
				self.end();
				pending = false;
			} else {
				if pending {
					self.end();
					pending = false;
				}
				self.push_raw(c);
				self.have = true;
			}
		}
		if pending {
			self.end();
		}
	}
}

/// The parameter of a word that is one parameter expansion and nothing
/// else: `$x`, `${x}`, or `"$x"`, whose closing quote leaves an empty quoted
/// part after it.
fn lone_param(w: &Word) -> Option<&ParamIr> {
	match w.parts.as_slice() {
		[Part::Param(p)] => Some(p),
		[Part::Param(p), Part::Quoted(q)] if q.is_empty() => Some(p),
		_ => None,
	}
}

/// Whether a quote comes in `rest`, the parts after an ordinary word's
/// leading literal, before any `/`: a quoted part, an expansion inside
/// double quotes, or one whose text may hold a quote (anything but a plain
/// unquoted `$name` or `${name}`). bash's scan of the tilde-prefix stops at
/// a quote and expands nothing (`bash_tilde_find_word`).
fn quote_follows(rest: &[Part]) -> bool {
	for part in rest {
		match part {
			Part::Lit(b) if b.contains(&b'/') => return false,
			Part::Lit(_) => {},
			Part::Param(p) if !p.quoted && matches!(p.op, OpIr::None) && p.index.is_none() => {},
			_ => return true,
		}
	}
	false
}

/// An indexed array subscript's arithmetic error is a subscript error, as
/// bash's `array_expand_index` treats it: the same text, but bash runs
/// `top_level_cleanup` before it jumps ([`Diag::ArithSubscript`]).
fn subscript_error(e: Stop) -> Stop {
	match e {
		Stop::Fail(Diag::Arith { expr, msg, token }) => {
			Stop::Fail(Diag::ArithSubscript { expr, msg, token })
		},
		Stop::Fatal(Diag::Arith { expr, msg, token }) => {
			Stop::Fatal(Diag::ArithSubscript { expr, msg, token })
		},
		other => other,
	}
}

/// Evaluate already-expanded arithmetic text (`let`, `declare -i`
/// values, array subscripts set by builtins). After
/// [`Ctx::arith_argument`](super::builtins::Ctx::arith_argument) a run again
/// takes the first run's result instead, so the text's own assignments
/// (`w++`) and `RANDOM` draws happen once; a result the first run did
/// not reach (an error) is evaluated.
pub fn arith_value(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	text: &[u8],
) -> Result<i64, Diag> {
	let Some(replay) = k.arith_replay.as_mut().filter(|r| !r.inside) else {
		return arith_eval(k, cx, vp, text);
	};
	if let Some(&n) = replay.values.get(replay.next) {
		replay.next += 1;
		return Ok(n);
	}
	replay.inside = true;
	let res = arith_eval(k, cx, vp, text);
	if let Some(replay) = k.arith_replay.as_mut() {
		replay.inside = false;
		if let Ok(n) = res {
			replay.values.push(n);
			replay.next += 1;
		}
	}
	res
}

fn arith_eval(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, text: &[u8]) -> Result<i64, Diag> {
	let mut env =
		Vars { k, cx, vp, prefix: None, expanded: false, element: dynvars::Site::ArithElement };
	arith::eval(text, &mut env).map_err(Diag::from)
}

/// Expand the subscript text a builtin was given (`unset 'a[$k]'` with
/// `assoc_expand_once` off) the way bash's `expand_subscript_string` does:
/// one unquoted word, no splitting, globbing or tilde expansion, quotes
/// removed — the key of an associative array (`assoc`). An indexed
/// subscript is arithmetic text instead (bash `array_expand_index`:
/// double-quote rules, `unset "b['1']"` is a syntax error); evaluate the
/// result with [`arith_value`].
///
/// `log` is the builtin's replay log and `cursor` the position in it for
/// this call (several calls in one builtin run share the log; start each
/// run at 0). A command substitution returns [`Stop::Sub`]: the caller
/// starts it, parks, and re-runs the builtin, whose calls then replay the
/// logged atoms and the finished output in order.
pub fn expand_subscript(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	line: u32,
	log: &mut Vec<Atom>,
	cursor: &mut usize,
	text: &[u8],
	assoc: bool,
) -> Result<BString, Stop> {
	if !text
		.iter()
		.any(|c| matches!(c, b'$' | b'`' | b'\\' | b'"' | b'\''))
	{
		return Ok(BString::from(text));
	}
	let mut ex = Expander::new(k, cx, vp, log, true, line);
	ex.cursor = *cursor;
	let res = if assoc {
		ex.expand_arith_text(&subscript_as_arith_text(text), super::TextKind::ArithUnquoted)
	} else {
		ex.expand_text(text).map(|t| BString::from(t.into_owned()))
	};
	*cursor = ex.cursor;
	res
}

/// The elements of a compound array value a declaration builtin got as a
/// string (`declare -a d='($a)'`; `text` is the inside of the
/// parentheses), parsed as a written list and expanded the way bash's
/// `expand_compound_array_assignment` does: a keyed element to one key
/// and value, an unkeyed word split into fields; for an associative
/// array (`assoc`) whose list starts without `[key]=`, each word expanded
/// once and left unkeyed for the builtin to pair (bash defers to
/// `assign_assoc_from_kvlist`). The inner `Err` preserves a parser refusal
/// so the declaration builtin can apply bash's array-string discard rule.
///
/// `log`/`cursor` replay command substitutions as in
/// [`expand_subscript`]: [`Stop::Sub`] parks the builtin, which re-runs.
/// Pathname expansion of the words is not supported (the builtin cannot
/// wait for the file system): a word that would need it fails loudly.
pub fn compound_string(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	line: u32,
	log: &mut Vec<Atom>,
	cursor: &mut usize,
	text: &[u8],
	assoc: bool,
) -> Result<Result<Vec<CompoundElem>, TextError>, Stop> {
	super::killed::reparsed(k, cx, vp, line);
	let mode = super::exec::mode_of(vp);
	let unit = match k.engine.text_unit(
		text,
		super::TextKind::Compound,
		mode,
		k.mask.contains(crate::bash::event::EventKind::UnitCompiled),
	) {
		Ok(unit) => unit,
		Err(e) if e.by == Refusal::Engine => return Err(Stop::Fail(Diag::Syntax { msg: e.msg })),
		Err(e) => return Ok(Err(e)),
	};
	let Some(Part::Compound(elems)) = unit.words.last().and_then(|w| w.parts.first()) else {
		return Ok(Ok(Vec::new()));
	};
	let mut out = Vec::with_capacity(elems.len());
	let mut globs = Vec::new();
	let mut ex = Expander::new(k, cx, vp, log, true, line);
	ex.cursor = *cursor;
	let res = if assoc && elems.first().is_some_and(|e| e.key.is_none()) {
		ex.kvpair(&unit, elems, true, &mut out)
	} else {
		ex.compound(&unit, elems, &mut out, Some(&mut globs), assoc)
	};
	*cursor = ex.cursor;
	res?;
	if !globs.is_empty() {
		return Err(Stop::Fail(Diag::Unsupported {
			what: "pathname expansion in a compound array value given as a string".into(),
		}));
	}
	Ok(Ok(out))
}

/// `((…))`'s evaluation of text with nothing to expand (no `$`, backquote,
/// backslash or quote): no substitution can run, so it needs no
/// [`Expander`] or replay log. Warnings carry `((`.
pub fn arith_command(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	text: &[u8],
) -> Result<i64, Diag> {
	let mut env =
		Vars { k, cx, vp, prefix: Some("(("), expanded: false, element: dynvars::Site::ArithElement };
	arith::eval(text, &mut env).map_err(Diag::from)
}

/// `let`'s evaluation: with `assoc_expand_once` (`expanded`) bash treats
/// the words as expanded already and keeps subscript quotes (`let
/// 'a[""]=1'` is a syntax error).
pub fn arith_let(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	text: &[u8],
	expanded: bool,
) -> Result<i64, Diag> {
	let mut env = Vars { k, cx, vp, prefix: None, expanded, element: dynvars::Site::LetElement };
	arith::eval(text, &mut env).map_err(Diag::from)
}

/// Variable access for arithmetic.
struct Vars<'v, 'c> {
	k:        &'v mut Kernel,
	cx:       &'v mut Cx<'c>,
	vp:       &'v mut Vproc,
	/// Prefix of warnings (`((`), see [`Expander::arith_cmd`].
	prefix:   Option<&'static str>,
	/// The text is expanded already (`let` with `assoc_expand_once`).
	expanded: bool,
	/// The lookups an element assignment makes of a special variable
	/// before it becomes a plain array: `let`'s or another evaluation's.
	element:  dynvars::Site,
}

impl arith::Env for Vars<'_, '_> {
	fn expanded(&self) -> bool {
		self.expanded
	}

	/// bash `array_expand_index`: an indexed subscript met while evaluating
	/// (`e='a[$k]'; (( $e ))`) is expanded once as arithmetic text. The
	/// evaluator cannot park, so a command substitution there is
	/// unsupported.
	fn expand_index(&mut self, text: &[u8]) -> Result<BString, arith::Error> {
		let line = super::exec::current_line(self.vp);
		let mut log = Vec::new();
		let mut ex = Expander::new(self.k, self.cx, self.vp, &mut log, false, line);
		ex.arith_cmd = self.prefix;
		let diag = match ex.expand_text(text) {
			Ok(v) => return Ok(BString::from(v.into_owned())),
			Err(Stop::Fail(Diag::Unbound { name }) | Stop::Fatal(Diag::Unbound { name })) => {
				return Err(arith::Error::Unbound { name });
			},
			Err(Stop::Fail(d) | Stop::Fatal(d)) => d,
			Err(Stop::Store(_)) => Diag::StoreFailed,
			Err(Stop::ForkFailed) => Diag::ForkFailed,
			Err(Stop::Sub { .. } | Stop::ZshSub { .. } | Stop::MathCall(_)) => Diag::Unsupported {
				what: "command substitution in a subscript met during arithmetic evaluation".into(),
			},
			Err(Stop::Probe(_)) => Diag::Unsupported {
				what: "`=cmd` in a subscript met during arithmetic evaluation".into(),
			},
			Err(Stop::Wait(_)) => unreachable!("an expansion without a replay log never waits"),
		};
		Err(arith::Error::Expand { diag: Box::new(diag) })
	}

	/// bash `expand_subscript_string` of an associative key met while
	/// evaluating; a command substitution in it is unsupported (the
	/// evaluator cannot park).
	fn expand_key(&mut self, key: &[u8]) -> Result<BString, arith::Error> {
		if !key
			.iter()
			.any(|c| matches!(c, b'$' | b'`' | b'\\' | b'"' | b'\''))
		{
			return Ok(BString::from(key));
		}
		let line = super::exec::current_line(self.vp);
		let mut log = Vec::new();
		let mut ex = Expander::new(self.k, self.cx, self.vp, &mut log, false, line);
		let diag = match ex
			.expand_arith_text(&subscript_as_arith_text(key), super::TextKind::ArithUnquoted)
		{
			Ok(v) => return Ok(v),
			Err(Stop::Fail(Diag::Unbound { name }) | Stop::Fatal(Diag::Unbound { name })) => {
				return Err(arith::Error::Unbound { name });
			},
			Err(Stop::Fail(d) | Stop::Fatal(d)) => d,
			Err(Stop::Store(_)) => Diag::StoreFailed,
			Err(Stop::ForkFailed) => Diag::ForkFailed,
			Err(Stop::Sub { .. } | Stop::ZshSub { .. } | Stop::MathCall(_)) => Diag::Unsupported {
				what: "command substitution in a subscript met during arithmetic evaluation".into(),
			},
			Err(Stop::Probe(_)) => Diag::Unsupported {
				what: "`=cmd` in a subscript met during arithmetic evaluation".into(),
			},
			Err(Stop::Wait(_)) => unreachable!("an expansion without a replay log never waits"),
		};
		Err(arith::Error::Expand { diag: Box::new(diag) })
	}

	fn warn(&mut self, diag: Diag) {
		let diag = match self.prefix {
			Some(cmd) => diag.by(cmd),
			None => diag,
		};
		let line = super::exec::current_line(self.vp);
		self.k.diag(self.cx, self.vp, line, diag);
	}

	fn get(
		&mut self,
		name: &[u8],
		index: Option<&[u8]>,
	) -> Result<Option<arith::Value>, arith::Error> {
		// Bash code's special `RANDOM` and `SECONDS` ([`dynvars`]).
		match dynvars::visible(self.k, self.cx.store, self.vp, name) {
			Ok(Some(s)) => return self.special_read(s, index),
			Ok(None) => {},
			Err(e) => return Err(self.store_failed(e)),
		}
		// `$((LINENO))`: dynamic variables are computed here too.
		if is_dynamic(name) {
			let line = super::exec::current_line(self.vp);
			if let Ok(Some(v)) = dynamic_value(self.k, self.cx, self.vp, line, name) {
				let n: i64 = index
					.and_then(|i| std::str::from_utf8(i).ok()?.parse().ok())
					.unwrap_or(0);
				// A negative index counts back from the end of an array; a
				// scalar has none (as for [`arith_element`]).
				let (text, bad) = match v {
					DynVal::Str(s) => (index.is_none_or(|i| i == b"0").then_some(s), n < 0),
					DynVal::List(items) => {
						let i = if n < 0 { items.len() as i64 + n } else { n };
						(
							usize::try_from(i)
								.ok()
								.and_then(|i| items.into_iter().nth(i)),
							i < 0,
						)
					},
					DynVal::Assoc(pairs) => {
						let key = index.unwrap_or(b"0");
						let v = pairs
							.into_iter()
							.find(|(k, _)| k.as_slice() == key)
							.map(|(_, v)| v);
						(v, false)
					},
				};
				if bad {
					self.warn_bad_sub(name);
				}
				return Ok(text.map(|t| arith::Value::of(&t)));
			}
			// Outside a function `FUNCNAME` is invisible, but a negative
			// subscript counts back from the elements it holds
			// ([`hidden_funcname_len`](super::callstack::hidden_funcname_len)):
			// `$((FUNCNAME[-1]))` in a script file reads an unset element,
			// silently.
			if let Some(i) = index
				&& i.first() == Some(&b'-')
				&& let Ok(Some(len)) =
					super::callstack::hidden_funcname_len(self.cx.store, self.vp, name)
				&& len + parse_index(i) >= 0
			{
				return self.unbound_checked(name, None);
			}
		}
		// One walk for a variable that is no name reference (the common
		// case); a reference is followed, also to an array element.
		let declared = state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)
			.ok()
			.flatten();
		let target = if declared.is_some_and(|v| v.attrs.contains(Attrs::NAMEREF)) {
			state::deref(&self.k.root, self.cx.store, self.vp, name).unwrap_or(state::Deref::Plain)
		} else {
			let unset = declared.is_none_or(|v| v.attrs.contains(Attrs::INVISIBLE));
			let (text, bad) = arith_element(declared, index);
			let value = text.map(arith::Value::of);
			if bad {
				// Under `set -u` an unset variable is the unbound error, not
				// the warning (bash `expr_streval` checks it first).
				if unset {
					self.nounset_error(name)?;
				}
				self.warn_bad_sub(name);
			}
			return self.unbound_checked(name, value);
		};
		// A reference to a special variable reads it as the name does.
		if let state::Deref::To { name: t, index: None } = &target {
			match dynvars::visible(self.k, self.cx.store, self.vp, t) {
				Ok(Some(s)) => return self.special_read(s, index),
				Ok(None) => {},
				Err(e) => return Err(self.store_failed(e)),
			}
		}
		let (name, index) = deref_target(&target, name, index);
		let var = state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)
			.ok()
			.flatten();
		let unset = var.is_none_or(|v| v.attrs.contains(Attrs::INVISIBLE));
		let (text, bad) = arith_element(var, index);
		let value = text.map(arith::Value::of);
		if bad {
			if unset {
				self.nounset_error(name)?;
			}
			self.warn_bad_sub(name);
		}
		self.unbound_checked(name, value)
	}

	fn set(&mut self, name: &[u8], index: Option<&[u8]>, value: i64) -> Result<(), arith::Error> {
		let target =
			state::deref(&self.k.root, self.cx.store, self.vp, name).unwrap_or(state::Deref::Plain);
		let (name, index) = deref_target(&target, name, index);
		// A negative index of bash's dynamic `LINENO`, `PIPESTATUS`, …
		// counts back from its elements (a scalar's one).
		let dynamic_next = match index {
			Some(i) if i.first() == Some(&b'-') && is_dynamic(name) => {
				dynamic_elements(self.k, self.cx, self.vp, name)
					.ok()
					.flatten()
					.map(|(items, list)| if list { items.len() as i64 } else { 1 })
			},
			_ => None,
		};
		let mut buf = NumBuffer::new();
		let text = value.format_into(&mut buf).as_bytes();
		// bash's arithmetic assignment is `bind_int_variable`: it looks a
		// special `RANDOM` or `SECONDS` up first (through a reference
		// twice), then runs its assignment function as `NAME=` does; an
		// element makes it a plain array first ([`dynvars`]).
		let special = match dynvars::visible(self.k, self.cx.store, self.vp, name) {
			Ok(s) => s.is_some(),
			Err(e) => return Err(self.store_failed(e)),
		};
		if special {
			let res = if index.is_some() {
				dynvars::to_plain(self.k, self.cx, self.vp, name, Some(self.element))
			} else {
				let site = if matches!(target, state::Deref::To { .. }) {
					dynvars::Site::NamerefAssign
				} else {
					dynvars::Site::ArithAssign
				};
				dynvars::look(self.k, self.cx, self.vp, name, site)
			};
			if let Err(e) = res {
				return Err(self.store_failed(e));
			}
		}
		let cur = state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)
			.ok()
			.flatten();
		if cur.is_some_and(|v| v.attrs.contains(Attrs::READONLY)) {
			return Err(arith::Error::Readonly { name: BString::from(name) });
		}
		// An unset name reference would take the number as its target
		// name, which is no identifier: bash reports it and assigns
		// nothing (`declare -n r; ((r=0))`).
		if index.is_none()
			&& cur
				.is_some_and(|v| v.attrs.contains(Attrs::NAMEREF) && v.attrs.contains(Attrs::INVISIBLE))
		{
			arith::Env::warn(self, Diag::InvalidIdent { name: BString::from(text) });
			return Ok(());
		}
		if special && index.is_none() {
			let lhs = super::builtins::Lhs { name, index: None, append: false };
			let value = super::proc::AssignValue::Scalar(BString::from(text));
			super::builtins::set_value(self.k, self.cx, self.vp, lhs, value, Level::Dynamic)
				.map_err(|d| arith::Error::Expand { diag: Box::new(d) })?;
			super::builtins::emit_assignment(self.k, self.cx, self.vp, name, Level::Dynamic);
			return Ok(());
		}
		// A negative index counts back from the end of an indexed array; a
		// scalar, declared but unset too, is its element 0 (bash's
		// `assign_array_element` takes the variable `find_variable` finds,
		// which may be invisible). Before an array's start, or of an
		// unset variable, it names no element: bash reports `name[i]: bad
		// array subscript` and assigns nothing.
		let mut counted = NumBuffer::new();
		let assoc = cur
			.is_some_and(|v| matches!(v.value, VarValue::Assoc(_)) || v.attrs.contains(Attrs::ASSOC));
		let index = match index {
			Some(i) if i.first() == Some(&b'-') && !assoc => {
				let n: i64 = std::str::from_utf8(i)
					.ok()
					.and_then(|s| s.parse().ok())
					.unwrap_or(0);
				let next = match cur {
					// A name reference here names no variable (an unset one:
					// `deref` gave `Plain`); bash's `find_variable` finds none,
					// so the subscript names no element.
					Some(v) if v.attrs.contains(Attrs::NAMEREF) => None,
					Some(v) if matches!(v.value, VarValue::Str(_)) => Some(1),
					Some(v) => Some(v.next_index()),
					None => dynamic_next,
				};
				match next.map(|next| next + n) {
					Some(j) if j >= 0 => Some(j.format_into(&mut counted).as_bytes()),
					_ => {
						let mut shown = BString::from(name);
						shown.push(b'[');
						shown.extend_from_slice(i);
						shown.push(b']');
						arith::Env::warn(self, Diag::BadSubscript { shown });
						return Ok(());
					},
				}
			},
			other => other,
		};
		// In place where the variable is bound (`edit_var` at the dynamic
		// level is where `lookup_declared` found it): the store gets the
		// element or value, not a copy of the variable (an array element
		// assignment copied the whole array), and no new name key. Nothing
		// ran since the read, so the edit relies on what it showed.
		let seen = cur.and_then(state::Seen::of);
		if let Some(assoc) = cur.map(|v| matches!(v.value, VarValue::Assoc(_))) {
			let elem = index.map(|i| {
				if assoc {
					Elem::Key(BStr::new(i))
				} else {
					Elem::Index(
						std::str::from_utf8(i)
							.ok()
							.and_then(|s| s.parse().ok())
							.unwrap_or(0),
					)
				}
			});
			let edit = VarEdit::Number { elem, value: text };
			if matches!(
				state::edit_seen(
					&mut self.k.root,
					self.cx.store,
					self.vp,
					name,
					Level::Dynamic,
					edit,
					seen
				),
				Ok(true)
			) {
				super::builtins::emit_assignment(self.k, self.cx, self.vp, name, Level::Dynamic);
				return Ok(());
			}
		}
		let mut var = Var::scalar("", Attrs::NONE);
		assign_number(&mut var, index, text);
		state::store_var(&mut self.k.root, self.cx.store, self.vp, name, Some(var), Level::Dynamic);
		super::builtins::emit_assignment(self.k, self.cx, self.vp, name, Level::Dynamic);
		Ok(())
	}

	fn cache(&self) -> &arith::Cache {
		self.k.engine.arith()
	}

	fn compiled(&mut self, text: &[u8]) -> Arc<arith::Expr> {
		self.k.arith_recent.get(text, self.k.engine.arith())
	}

	/// Whether `name` is an associative array, a declared empty one too;
	/// a name reference answers for its target (`declare -n r=A;
	/// $((r[@]))` reads `A`'s key `@`).
	fn is_assoc(&mut self, name: &[u8]) -> bool {
		let assoc = |v: &Var| matches!(v.value, VarValue::Assoc(_)) || v.attrs.contains(Attrs::ASSOC);
		let Some((is_ref, is_assoc)) =
			state::lookup_declared(&self.k.root, self.cx.store, self.vp, name)
				.ok()
				.flatten()
				.map(|v| (v.attrs.contains(Attrs::NAMEREF), assoc(v)))
		else {
			return false;
		};
		if !is_ref {
			return is_assoc;
		}
		match state::deref(&self.k.root, self.cx.store, self.vp, name) {
			Ok(state::Deref::To { name: t, index: None }) => {
				state::lookup_declared(&self.k.root, self.cx.store, self.vp, &t)
					.ok()
					.flatten()
					.is_some_and(assoc)
			},
			_ => false,
		}
	}

	fn check_set(&mut self, name: &[u8]) -> Result<(), arith::Error> {
		if is_dynamic(name) {
			// Outside a function `FUNCNAME` is invisible, so unset
			// (`set -u; $((FUNCNAME[@]))` is `FUNCNAME: unbound variable`).
			if matches!(
				super::callstack::hidden_funcname_len(self.cx.store, self.vp, name),
				Ok(Some(_))
			) {
				self.nounset_error(name)?;
			}
			return Ok(());
		}
		let target = match state::deref(&self.k.root, self.cx.store, self.vp, name) {
			Ok(state::Deref::To { name: t, index: None }) => t,
			_ => BString::from(name),
		};
		let unset = state::lookup_declared(&self.k.root, self.cx.store, self.vp, &target)
			.ok()
			.flatten()
			.is_none_or(|v| v.attrs.contains(Attrs::INVISIBLE));
		if unset {
			self.nounset_error(name)?;
		}
		Ok(())
	}
}

/// Whether a function scope of `vp` binds `name` (a local of some
/// function on the call stack).
fn func_binds(
	root: &state::Root,
	store: &mut dyn crate::bash::store::StateStore,
	vp: &Vproc,
	name: &[u8],
) -> Result<bool, StoreError> {
	for i in 0..state::scope_count(root, vp) {
		if state::scope_func(store, vp, i)?.is_some() && state::scope_binds(store, vp, i, name)? {
			return Ok(true);
		}
	}
	Ok(false)
}

/// An evaluated subscript (decimal text) as a number; 0 when it is none.
fn parse_index(i: &[u8]) -> i64 {
	std::str::from_utf8(i)
		.ok()
		.and_then(|s| s.parse().ok())
		.unwrap_or(0)
}

/// The text of `v` (element `index`) arithmetic evaluates, from the
/// declared variable `v` (`None`: undeclared), and whether the index names
/// no element bash can count back to: a negative index counts back from
/// the end of an indexed array, but one before its start, or any of a
/// scalar or an unset variable, reads as unset and bash warns `name: bad
/// array subscript` (`array_value_internal`).
fn arith_element<'v>(v: Option<&'v Var>, index: Option<&[u8]>) -> (Option<&'v [u8]>, bool) {
	let assoc =
		v.is_some_and(|v| matches!(v.value, VarValue::Assoc(_)) || v.attrs.contains(Attrs::ASSOC));
	let v = v.filter(|v| !v.attrs.contains(Attrs::INVISIBLE));
	let Some(i) = index else {
		return (v.and_then(Var::as_scalar), false);
	};
	if assoc {
		return (v.and_then(|v| v.key(i)), false);
	}
	let n: i64 = std::str::from_utf8(i)
		.ok()
		.and_then(|s| s.parse().ok())
		.unwrap_or(0);
	if n >= 0 {
		return (v.and_then(|v| v.index(n)), false);
	}
	match v {
		Some(v) if matches!(v.value, VarValue::Indexed(_)) && v.next_index() + n >= 0 => {
			(v.index(v.next_index() + n), false)
		},
		_ => (None, true),
	}
}

/// Store the number `text` arithmetic assigned in `var` (element `index`),
/// reusing a scalar's buffer.
fn assign_number(var: &mut Var, index: Option<&[u8]>, text: &[u8]) {
	match index {
		None => match &mut var.value {
			VarValue::Str(s) => {
				s.clear();
				s.extend_from_slice(text);
			},
			_ => var.set_index(0, BString::from(text)),
		},
		Some(i) => {
			if let VarValue::Assoc(_) = &var.value {
				var.set_key(BString::from(i), BString::from(text));
			} else {
				let n: i64 = std::str::from_utf8(i)
					.ok()
					.and_then(|s| s.parse().ok())
					.unwrap_or(0);
				var.set_index(n, BString::from(text));
			}
		},
	}
	var.attrs = var.attrs.without(Attrs::INVISIBLE);
}

impl Vars<'_, '_> {
	/// A read of bash code's special `RANDOM` or `SECONDS` in arithmetic:
	/// one lookup, an element's one more first
	/// ([`dynvars::Site::ArithElementRead`]); element 0 is the value,
	/// another is unset.
	fn special_read(
		&mut self,
		s: dynvars::Special,
		index: Option<&[u8]>,
	) -> Result<Option<arith::Value>, arith::Error> {
		let before = if index.is_some() {
			dynvars::Site::ArithElementRead.lookups()
		} else {
			0
		};
		let mut value = 0;
		for _ in 0..=before {
			value = match dynvars::lookup(self.k, self.cx, self.vp, s) {
				Ok(v) => v,
				Err(e) => return Err(self.store_failed(e)),
			};
		}
		let value = index
			.is_none_or(|i| i == b"0")
			.then_some(arith::Value::Number(value));
		self.unbound_checked(s.name(), value)
	}

	/// A failed store: the kernel takes the error, the evaluation fails.
	fn store_failed(&mut self, e: StoreError) -> arith::Error {
		self.k.fail(e);
		arith::Error::Expand { diag: Box::new(Diag::StoreFailed) }
	}

	/// `value` as [`arith::Env::get`] returns it: an unset one is an error
	/// under `set -u`, naming `name` (bash names the array for an unset
	/// element).
	#[inline]
	fn unbound_checked(
		&mut self,
		name: &[u8],
		value: Option<arith::Value>,
	) -> Result<Option<arith::Value>, arith::Error> {
		if value.is_none()
			&& state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Nounset).unwrap_or(false)
		{
			// bash names the array for an unset element.
			return Err(arith::Error::Unbound { name: BString::from(name) });
		}
		Ok(value)
	}

	/// bash's `name: bad array subscript` for a read of an element `name`
	/// cannot have.
	fn warn_bad_sub(&mut self, name: &[u8]) {
		arith::Env::warn(self, Diag::BadSubscript { shown: BString::from(name) });
	}

	/// Under `set -u`, the unbound error for the unset variable `name`.
	fn nounset_error(&mut self, name: &[u8]) -> Result<(), arith::Error> {
		if state::option(&mut self.k.root, self.cx.store, self.vp, OptId::Nounset).unwrap_or(false) {
			return Err(arith::Error::Unbound { name: BString::from(name) });
		}
		Ok(())
	}
}

/// The elements of bash's dynamic variable `name` (`PIPESTATUS`,
/// `FUNCNAME`, …; a dynamic scalar is its one element) and whether it is
/// an array; `None` for any other name and for a dynamic associative one.
///
/// # Errors
/// [`StoreError`] when the store cannot be read.
pub fn dynamic_elements(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	name: &[u8],
) -> Result<Option<(Vec<BString>, bool)>, StoreError> {
	let line = super::exec::current_line(vp);
	Ok(match dynamic_value(k, cx, vp, line, name)? {
		Some(DynVal::Str(s)) => Some((vec![s], false)),
		Some(DynVal::List(items)) => Some((items, true)),
		Some(DynVal::Assoc(_)) | None => None,
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	fn split(value: &str, ifs: &str, prefix: &str) -> Vec<String> {
		let mut out = Vec::new();
		let mut f = Fields {
			cur:      prefix.as_bytes().to_vec(),
			have:     !prefix.is_empty(),
			out:      &mut out,
			ifs:      Some(Ifs::new(ifs.as_bytes())),
			globs:    None,
			whole_at: false,
			utf8:     false,
			pool:     Vec::new(),
		};
		f.split(value.as_bytes());
		if f.have {
			f.end();
		}
		out.into_iter().map(|b| b.to_string()).collect()
	}

	// Expected values: bash 5.3 `set -- $x; printf '<%s>' "$@"`.
	#[test]
	fn whitespace_runs_delimit_and_vanish_at_the_ends() {
		assert_eq!(split("  a  b ", " \t\n", ""), ["a", "b"]);
		assert_eq!(split("", " \t\n", ""), Vec::<String>::new());
	}

	#[test]
	fn non_whitespace_ifs_bytes_delimit_empty_fields() {
		assert_eq!(split("a::b", ":", ""), ["a", "", "b"]);
		assert_eq!(split(":a", ":", ""), ["", "a"]);
		assert_eq!(split("a:", ":", ""), ["a"]);
		assert_eq!(split("a : b", " :", ""), ["a", "b"]);
	}

	#[test]
	fn leading_whitespace_ends_a_prefix_field() {
		assert_eq!(split(" a", " ", "pre"), ["pre", "a"]);
		assert_eq!(split("a", " ", "pre"), ["prea"]);
	}

	#[test]
	fn empty_ifs_disables_splitting() {
		assert_eq!(split("a b", "", ""), ["a b"]);
	}

	// Golden: upstream intl3.sub (`IFS=$'\254'; t=+$'\342\202\254'+; set --
	// $t; echo $#` is 1 in a UTF-8 locale).
	#[test]
	fn utf8_splitting_compares_whole_characters() {
		let mut out = Vec::new();
		let mut f = Fields {
			cur:      Vec::new(),
			have:     false,
			out:      &mut out,
			ifs:      Some(Ifs::new(b"\xac")),
			globs:    None,
			whole_at: false,
			utf8:     true,
			pool:     Vec::new(),
		};
		f.split("+\u{20ac}+".as_bytes());
		if f.have {
			f.end();
		}
		assert_eq!(out, [BString::from("+\u{20ac}+")]);
		assert!(ifs_has(b"\xac", b"\xac", true));
	}

	fn pat(s: &str) -> Pattern {
		Pattern::compile(s.as_bytes(), PatOpts::default())
	}

	// Goldens: bash 5.3.20.
	#[test]
	fn trim_shortest_and_longest() {
		assert_eq!(trim(b"./a/b.tests", &pat("*/"), false, true), "b.tests");
		assert_eq!(trim(b"a.b.c", &pat("*."), false, false), "b.c");
		assert_eq!(trim(b"a.b.c", &pat(".*"), true, false), "a.b");
		assert_eq!(trim(b"a.b.c", &pat(".*"), true, true), "a");
		assert_eq!(trim(b"no\tOK", &pat("no\t"), false, false), "OK");
	}

	#[test]
	fn replace_first_all_and_anchors_with_ampersand() {
		assert_eq!(replace(b"aXbXc", &pat("X"), false, ReplaceIr::First, Some(b"-")), "a-bXc");
		assert_eq!(replace(b"aXbXc", &pat("X"), false, ReplaceIr::All, Some(b"<&>")), "a<X>b<X>c");
		assert_eq!(replace(b"abc", &pat("a"), false, ReplaceIr::Prefix, Some(b"z")), "zbc");
		assert_eq!(replace(b"abc", &pat("c"), false, ReplaceIr::Suffix, None), "ab");
		assert_eq!(replace(b"abc", &pat("x"), false, ReplaceIr::All, Some(b"y")), "abc");
		// bash `strcreplace`: `\&` and `\\` are literal, other `\x` stay.
		assert_eq!(
			replace(b"abc", &pat("b"), false, ReplaceIr::All, Some(b"\\&\\\\&\\x")),
			"a&\\b\\xc"
		);
		// `var=; ${var//*/x}` is `x`.
		assert_eq!(replace(b"", &pat("*"), false, ReplaceIr::All, Some(b"x")), "x");
		assert_eq!(replace(b"", &pat("?"), false, ReplaceIr::All, Some(b"x")), "");
	}

	#[test]
	fn substring_bounds() {
		assert_eq!(slice_bounds(5, 1, Some(2)), Some((1, 3)));
		assert_eq!(slice_bounds(5, -2, None), Some((3, 5)));
		assert_eq!(slice_bounds(5, 1, Some(-1)), Some((1, 4)));
		assert_eq!(slice_bounds(5, 9, None), None);
	}

	/// The regex text of an `=~` operand made of `(text, quoted)` pieces.
	fn regex_of(pieces: &[(&[u8], bool)]) -> BString {
		let mut sink = Sink::Regex(Vec::new());
		for &(text, quoted) in pieces {
			sink.lit(text, quoted);
		}
		match sink {
			Sink::Regex(marked) => BString::from(ere_quote(&marked)),
			_ => unreachable!(),
		}
	}

	// Expected texts: what bash 5.3's `quote_string_for_globbing` hands
	// regcomp (cond-regexp2/3.sub results follow from them).
	#[test]
	fn regex_operand_quoting() {
		// `$'\\\001'`: a quoted backslash stays literal.
		assert_eq!(regex_of(&[(b"\\\x01", true)]), "\\\\\x01");
		// `r="\\$c"; $r`: an unquoted backslash escapes the next byte.
		assert_eq!(regex_of(&[(b"\\\x01", false)]), "\\\x01");
		// `'[[:alpha:]]'`: quoted brackets are literal; `]` is not special.
		assert_eq!(regex_of(&[(b"[[:alpha:]]", true)]), "\\[\\[:alpha:]]");
		// `[^]"."]`: quoting inside a bracket expression is dropped.
		assert_eq!(regex_of(&[(b"[^]", false), (b".", true), (b"]", false)]), "[^].]");
		// `${bs}[`: an unclosed bracket ends the text.
		assert_eq!(regex_of(&[(b"\\[", false)]), "\\[");
		// `"a\-b"`: non-special quoted bytes pass through.
		assert_eq!(regex_of(&[(b"a\\-b", true)]), "a\\\\-b");
		// `[a` then more: an unclosed bracket is rescanned as text.
		assert_eq!(regex_of(&[(b"[a", false), (b".", true)]), "[a\\.");
	}
}
