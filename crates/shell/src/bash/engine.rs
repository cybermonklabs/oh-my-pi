//! The shared engine: configuration and the compiled-unit cache.

use std::{
	collections::{HashMap, VecDeque},
	sync::Arc,
};

use bstr::BString;
use parking_lot::Mutex;

use crate::bash::{
	ids::{ModeId, Platform, UnitId, Vpid},
	ir::{self, Unit},
	syntax::{CompleteCommand, Features, NO_ALIASES, ParseErrorKind, TextMode, tree::Tree},
	vm::{ArithCache, PatternCache, TextKind, ZshPatternCache},
};

/// Text parsed at run time did not parse (or uses a construct this engine
/// cannot run yet).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextError {
	/// Line within the text.
	pub line: u32,
	/// bash's message.
	pub msg:  BString,
	/// Who refused the text.
	pub by:   Refusal,
}

/// Who refused text parsed at run time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
	/// An incomplete construct: bash prints the parser's message alone.
	Parser,
	/// A bad token: bash also echoes the source line containing it.
	Token {
		/// The token's first byte in the text.
		at: usize,
	},
	/// A construct or limit this engine does not support.
	Engine,
}

impl TextError {
	fn parse(e: &crate::bash::syntax::ParseError, skip: usize) -> Self {
		let by = if e.echoes_line() {
			Refusal::Token { at: (e.span.lo as usize).saturating_sub(skip) }
		} else {
			Refusal::Parser
		};
		Self { line: e.line, msg: BString::from(e.bash_msg()), by }
	}
}

/// Engine-wide settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EngineConfig {
	/// Budget of the compiled-unit cache in bytes (default 32 MiB).
	pub unit_cache_bytes: usize,
	/// Hard limit on shell-level call depth (`FUNCNEST` defaults to unlimited
	/// below it; default 10 000).
	pub max_call_depth:   u32,
	/// First vpid (default 2^30). [`Shell::create`](crate::bash::Shell::create)
	/// and [`Shell::restore`](crate::bash::Shell::restore) refuse one below
	/// [`os_pid_limit`]: a vpid must never be a number the operating system
	/// gives a process, which `kill`, `wait` and a user's tools would reach.
	pub vpid_base:        u32,
	/// Platform semantics (default: the build target).
	pub platform:         Platform,
	/// End the in-engine work of a subshell's background jobs once the
	/// subshell exits (default `false`: they run on as orphans, as in bash).
	/// An orphaned job is ended, with its pipeline stages and subshells, as
	/// an untrapped `TERM` ends it as soon as any of them is in a shell loop
	/// (even one waiting on an external), runs a native task or waits in
	/// `wait`; its own background jobs are judged the same way in turn. A
	/// job that is just its external program (`(server >log &)`, also after
	/// builtins such as `cd` on the way to it) and a detached (`nohup`) tree
	/// run on.
	pub end_orphan_jobs:  bool,
	/// The most bytes one read keeps (`$(<file)`, `. /dev/stdin`, `read`,
	/// `mapfile`; default 256 MiB). A read of more fails, so input that never
	/// ends (`$(</dev/zero)`) does not fill memory until the run is cancelled.
	pub input_limit:      usize,
}

impl Default for EngineConfig {
	fn default() -> Self {
		Self {
			unit_cache_bytes: 32 << 20,
			max_call_depth:   10_000,
			vpid_base:        Vpid::BASE,
			platform:         Platform::current(),
			end_orphan_jobs:  false,
			input_limit:      256 << 20,
		}
	}
}

/// The least number this operating system never gives a process.
///
/// Linux pids stay below `/proc/sys/kernel/pid_max` (2^22 when it cannot be
/// read, the most it can be set to); macOS pids stop at `PID_MAX`, 99 999.
/// `None` where no limit is known (Windows).
#[cfg(target_os = "linux")]
#[must_use]
pub fn os_pid_limit() -> Option<u32> {
	Some(
		std::fs::read_to_string("/proc/sys/kernel/pid_max")
			.ok()
			.and_then(|s| s.trim().parse().ok())
			.unwrap_or(1 << 22),
	)
}

/// The least number this operating system never gives a process.
///
/// Linux pids stay below `/proc/sys/kernel/pid_max` (2^22 when it cannot be
/// read, the most it can be set to); macOS pids stop at `PID_MAX`, 99 999.
/// `None` where no limit is known (Windows).
#[cfg(not(target_os = "linux"))]
#[must_use]
pub const fn os_pid_limit() -> Option<u32> {
	if cfg!(target_os = "macos") {
		Some(100_000)
	} else {
		None
	}
}

/// Shared per runtime or process: the compiled-unit cache keyed by content
/// address. `Send + Sync`; every [`Shell`](crate::bash::Shell) holds an `Arc`
/// to it.
pub struct Engine {
	cfg:          EngineConfig,
	units:        Mutex<UnitCache>,
	/// Units of text parsed at run time (here-document bodies, arithmetic).
	texts:        Mutex<HashMap<(TextKind, ModeId, BString), Arc<Unit>>>,
	/// Compiled arithmetic expressions by text (bounded; see
	/// [`ArithCache::get`]).
	arith:        ArithCache,
	/// Compiled shell patterns by text and options (bounded; see
	/// [`PatternCache::get`]).
	patterns:     PatternCache,
	/// Compiled zsh patterns (bounded; see [`ZshPatternCache`]).
	zsh_patterns: ZshPatternCache,
	/// `$functions` bodies regenerated from function sources, by source
	/// (regenerating means a parse; plugins scan `$functions` on every key).
	bodies:       Mutex<HashMap<BString, BString>>,
}

#[derive(Default)]
struct UnitCache {
	map:   HashMap<UnitId, Arc<Unit>, crate::bash::ids::UnitIdState>,
	order: VecDeque<UnitId>,
	bytes: usize,
}

impl Engine {
	/// New engine with `cfg`.
	pub fn new(cfg: EngineConfig) -> Arc<Self> {
		Arc::new(Self {
			cfg,
			units: Mutex::new(UnitCache::default()),
			texts: Mutex::new(HashMap::new()),
			arith: ArithCache::default(),
			patterns: PatternCache::default(),
			zsh_patterns: ZshPatternCache::default(),
			bodies: Mutex::new(HashMap::new()),
		})
	}

	/// The compiled-arithmetic cache.
	pub(crate) const fn arith(&self) -> &ArithCache {
		&self.arith
	}

	/// The compiled-pattern cache.
	pub(crate) const fn patterns(&self) -> &PatternCache {
		&self.patterns
	}

	/// The compiled zsh-pattern cache.
	pub(crate) const fn zsh_patterns(&self) -> &ZshPatternCache {
		&self.zsh_patterns
	}

	/// The `$functions` body of the function whose source is `source`,
	/// made by `make` the first time.
	pub(crate) fn function_body(
		&self,
		source: &[u8],
		make: impl FnOnce(&[u8]) -> BString,
	) -> BString {
		if let Some(body) = self.bodies.lock().get(source) {
			return body.clone();
		}
		let body = make(source);
		self
			.bodies
			.lock()
			.insert(BString::from(source), body.clone());
		body
	}

	/// The configuration.
	pub const fn config(&self) -> &EngineConfig {
		&self.cfg
	}

	/// Identity of this engine build; frames from another build are refused.
	pub fn build_id() -> [u8; 32] {
		let mut h = blake3::Hasher::new();
		h.update(env!("CARGO_PKG_VERSION").as_bytes());
		h.update(&ir::IR_VERSION.to_le_bytes());
		h.update(&crate::bash::vm::FRAMES_VERSION.to_le_bytes());
		*h.finalize().as_bytes()
	}

	/// Compile an owned command. Only an observer retains its canonical
	/// tree; otherwise the tree comes back, for the next parse to reuse
	/// ([`Parser::recycle`](crate::bash::syntax::Parser::recycle)).
	/// `start`: bash's `function_bstart` before the command was parsed
	/// ([`Unit::bstart`]).
	pub(crate) fn compile(
		&self,
		cc: CompleteCommand,
		src: &[u8],
		mode: ModeId,
		features: Features,
		observed: bool,
		start: u32,
	) -> (Arc<Unit>, Option<Tree>) {
		// A source-replayable command's unit is named by its source: one
		// already compiled (a loop's `eval`, a re-sourced file) is reused
		// without lowering again.
		let replay =
			ir::replay_hasher(&cc, src, mode, features, start).map(|h| (ir::replay_id(&h), h));
		let cached = replay
			.as_ref()
			.and_then(|(id, _)| self.units.lock().map.get(id).cloned());
		let unit = cached.unwrap_or_else(|| {
			let lowered = match replay {
				Some((id, h)) => ir::lower_deferred_hashed(&cc, src, mode, features, h, id, start),
				None => ir::lower_deferred(&cc, src, mode, features, start),
			};
			let compiled = lowered.unwrap_or_else(|what| {
				ir::abort_unit(cc.span.slice(src), mode, features, cc.line, vec![what.into()], 0, 2)
			});
			self.intern(compiled)
		});
		if observed && unit.trace_syntax.get().is_none() {
			let syntax = Arc::new(
				crate::bash::trace::syntax::UnitSyntax::list(cc).with_context(mode, features.bits()),
			);
			Self::share_syntax(&unit, &syntax);
			(unit, None)
		} else {
			(unit, Some(cc.tree))
		}
	}

	fn share_syntax(unit: &Unit, syntax: &Arc<crate::bash::trace::syntax::UnitSyntax>) {
		let _ = unit.trace_syntax.set(Arc::clone(syntax));
		for function in &unit.funcs {
			Self::share_syntax(&function.body, syntax);
		}
	}

	/// Share `unit` through the cache (an identical cached unit wins). The
	/// cache holds executable units only: a deferred body is lowered
	/// (`ir::materialize`) first.
	pub(crate) fn intern(&self, unit: Unit) -> Arc<Unit> {
		debug_assert!(unit.deferred.is_none(), "deferred unit interned before lowering");
		let mut cache = self.units.lock();
		if let Some(hit) = cache.map.get(&unit.id) {
			return Arc::clone(hit);
		}
		let weight = unit.weight();
		let id = unit.id;
		let unit = Arc::new(unit);
		cache.map.insert(id, Arc::clone(&unit));
		cache.order.push_back(id);
		cache.bytes += weight;
		while cache.bytes > self.cfg.unit_cache_bytes && cache.order.len() > 1 {
			let Some(old) = cache.order.pop_front() else {
				break;
			};
			if let Some(u) = cache.map.remove(&old) {
				cache.bytes -= u.weight();
			}
		}
		unit
	}

	/// The unit of `text` parsed at run time as `kind`, cached by content.
	pub(crate) fn text_unit(
		&self,
		text: &[u8],
		kind: TextKind,
		mode: ModeId,
		observed: bool,
	) -> Result<Arc<Unit>, TextError> {
		let key = (kind, mode, BString::from(text));
		if let Some(u) = self.texts.lock().get(&key) {
			if observed && u.trace_syntax.get().is_none() {
				let syntax = match kind {
					TextKind::Arith
					| TextKind::ArithUnquoted
					| TextKind::ArithOperand
					| TextKind::HereDoc => {
						let mode = if kind == TextKind::HereDoc {
							TextMode::HereDoc
						} else {
							TextMode::Arith
						};
						crate::bash::syntax::parse_text(text, Features::NONE, mode)
							.ok()
							.map(|(tree, root)| {
								crate::bash::trace::syntax::UnitSyntax::new(
									0,
									crate::bash::trace::syntax::SyntaxTree::from_word(tree, root),
								)
								.with_context(u.mode, u.features)
							})
					},
					TextKind::Compound => crate::bash::trace::syntax::UnitSyntax::restore(u),
				};
				if let Some(syntax) = syntax {
					let _ = u.trace_syntax.set(Arc::new(syntax));
				}
			}
			return Ok(Arc::clone(u));
		}
		let unsupported = |what: &str| TextError {
			line: 1,
			msg:  BString::from(format!("{what}: not supported by this engine yet")),
			by:   Refusal::Engine,
		};
		let unit = match kind {
			TextKind::Arith | TextKind::ArithUnquoted | TextKind::ArithOperand | TextKind::HereDoc => {
				let tmode = if kind == TextKind::HereDoc {
					TextMode::HereDoc
				} else {
					TextMode::Arith
				};
				let (tree, root) = crate::bash::syntax::parse_text(text, Features::NONE, tmode)
					.map_err(|e| TextError::parse(&e, 0))?;
				let word = crate::bash::syntax::tree::Word::at(&tree, root);
				// bash's quoting flags for each kind: `Q_DOUBLE_QUOTES` (or
				// `Q_HERE_DOCUMENT`), `Q_ARITH`.
				let dq = matches!(kind, TextKind::Arith | TextKind::HereDoc);
				let arith = matches!(kind, TextKind::Arith | TextKind::ArithOperand);
				let unit =
					ir::lower_text(word, text, mode, Features::NONE, dq, arith).map_err(unsupported)?;
				if observed {
					let syntax = crate::bash::trace::syntax::UnitSyntax::new(
						0,
						crate::bash::trace::syntax::SyntaxTree::from_word(tree, root),
					)
					.with_context(mode, Features::NONE.bits());
					let _ = unit.trace_syntax.set(Arc::new(syntax));
				}
				unit
			},
			TextKind::Compound => {
				// bash parses the text as words with the shell parser
				// (`parse_string_to_word_list`); here it is the list of a
				// declaration argument, so the elements lower as written
				// ones do.
				const PREFIX: &[u8] = b"declare __=(";
				let mut src = Vec::with_capacity(text.len() + PREFIX.len() + 2);
				src.extend_from_slice(PREFIX);
				src.extend_from_slice(text);
				src.extend_from_slice(b")\n");
				let mut parser = crate::bash::syntax::Parser::new(&src, Features::NONE, NO_ALIASES);
				let cc = match parser.next_command() {
					Some(Ok(cc)) => cc,
					// The wrapper's `)` may close a `$(` left open by the
					// text. Report the text's own incomplete construct instead.
					Some(Err(e)) if matches!(e.kind, ParseErrorKind::Unmatched(")")) => {
						let open = &src[..PREFIX.len() + text.len()];
						let e = match crate::bash::syntax::Parser::new(open, Features::NONE, NO_ALIASES)
							.next_command()
						{
							Some(Err(inner)) => inner,
							_ => e,
						};
						return Err(TextError::parse(&e, PREFIX.len()));
					},
					Some(Err(e)) => return Err(TextError::parse(&e, PREFIX.len())),
					None => return Err(unsupported("an empty compound array value")),
				};
				if parser.next_command().is_some() {
					return Err(unsupported("a compound array value that is not one word list"));
				}
				let unit = ir::lower_compound(&cc, &src, mode, Features::NONE).map_err(unsupported)?;
				if let Some(msg) = unit.syntax_abort() {
					return Err(TextError { line: 1, msg: msg.clone(), by: Refusal::Engine });
				}
				if observed {
					let _ = unit.trace_syntax.set(Arc::new(
						crate::bash::trace::syntax::UnitSyntax::list(cc)
							.with_context(mode, Features::NONE.bits()),
					));
				}
				unit
			},
		};
		let unit = Arc::new(unit);
		let mut texts = self.texts.lock();
		if texts.len() > 4096 {
			texts.clear();
		}
		texts.insert(key, Arc::clone(&unit));
		Ok(unit)
	}

	/// A cached unit.
	pub(crate) fn cached(&self, id: &UnitId) -> Option<Arc<Unit>> {
		self.units.lock().map.get(id).cloned()
	}
}
