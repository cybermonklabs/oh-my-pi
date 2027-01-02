//! A unit blob names the IR version that lowered its unit, and a store an older
//! engine wrote never runs a function body the older compiler lowered: the body
//! is lowered again from the function's canonical text, once, and the store
//! keeps it under the id that text gives it; a call writes no function record.
//! An older body is made here by hand: the code of another text, under the
//! function's unit id, in a blob without the version (as every engine before
//! the version wrote it) or with another version. The store it is in restores
//! as an older engine's does: its frames are another build's, which restore
//! refuses, so the host restores it from its records alone (`drop_frames`).

use std::sync::Arc;

use bstr::{BStr, BString};

use crate::{
	bash::{
		Budget, Cx, Engine, EngineConfig, Image, Incompatibility, MemStore, ModeId, RestoreError,
		RestoreOpts, RunId, Script, Shell, ShellInit, StateStore, Step, UnitId,
		ir::{self, IR_VERSION},
		store::{Attrs, BlobSlot, Change, Key, Record, StoreError, Table},
		syntax::Features,
	},
	testkit::{
		FakeHost,
		fault::skeleton_init,
		run::{Stop, advance},
	},
};

/// What one process of a shell left.
struct Ran {
	/// The store image the next process reads.
	store: MemStore,
	/// The store as the run left it, before the snapshot wrote anything.
	live:  MemStore,
	out:   String,
	err:   String,
}

/// One process: a new engine creates the shell (`init`) or restores it from
/// `store` with `opts`, runs `src`, and writes the shell's state out as a
/// snapshot does.
fn process(host: FakeHost, start: Result<(MemStore, RestoreOpts), ShellInit>, src: &str) -> Ran {
	process_on(Engine::new(EngineConfig::default()), host, start, src)
}

/// [`process`] on `engine`, which may serve other shells too.
fn process_on(
	engine: Arc<Engine>,
	host: FakeHost,
	start: Result<(MemStore, RestoreOpts), ShellInit>,
	src: &str,
) -> Ran {
	process_script(engine, host, start, Script::command(src.as_bytes().to_vec()))
}

/// [`process_on`] of `script`.
fn process_script(
	engine: Arc<Engine>,
	host: FakeHost,
	start: Result<(MemStore, RestoreOpts), ShellInit>,
	script: Script,
) -> Ran {
	let mut host = host;
	let (mut store, mut shell) = match start {
		Ok((mut store, opts)) => {
			let cx = &mut Cx { host: &mut host, store: &mut store };
			let (shell, _) = Shell::restore(&engine, cx, opts).expect("restore");
			(store, shell)
		},
		Err(init) => {
			let mut store = MemStore::new();
			let cx = &mut Cx { host: &mut host, store: &mut store };
			let shell = Shell::create(&engine, cx, init).expect("create");
			(store, shell)
		},
	};
	let src = String::from_utf8_lossy(&script.source).into_owned();
	let id = shell.submit(script);
	let stop = advance(&mut shell, &mut host, &mut store, id, Budget::default());
	let out = String::from_utf8_lossy(&host.stdout.bytes()).into_owned();
	let err = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
	assert_eq!(stop, Stop::Done(0), "{src:?}: {out:?} {err:?}");
	let live = MemStore::from_bytes(&store.to_bytes()).expect("the store image decodes");
	shell.control().request_suspend();
	let cx = &mut Cx { host: &mut host, store: &mut store };
	let step = shell.step(cx, Budget::default());
	assert!(matches!(step, Step::SuspendReady), "suspend drains to a safepoint, got {step:?}");
	shell.externalize(cx).expect("externalize");
	drop(shell);
	let store = MemStore::from_bytes(&store.to_bytes()).expect("the store image decodes");
	Ran { store, live, out, err }
}

/// A new bash shell that runs `src`.
fn bash(src: &str) -> Ran {
	process(FakeHost::new(), Err(skeleton_init(&[])), src)
}

/// A new process of the shell `store` holds that runs `src`.
fn next(store: MemStore, src: &str) -> Ran {
	process(FakeHost::new(), Ok((store, RestoreOpts::default())), src)
}

/// Restore from the store's records alone, as a host does when restore
/// refuses the frames of another build.
fn records_only() -> RestoreOpts {
	RestoreOpts { drop_frames: true, ..RestoreOpts::default() }
}

/// [`next`] for a store an older engine wrote: restored from its records
/// alone.
fn older(store: MemStore, src: &str) -> Ran {
	process(FakeHost::new(), Ok((store, records_only())), src)
}

/// Function `name`'s record.
fn record(store: &MemStore, name: &str) -> Record {
	store
		.record(Key::Func(BStr::new(name)))
		.cloned()
		.expect("the function's record")
}

/// Where function `name`'s body is kept once lowered again from its
/// record's text with parser features `features`.
fn recovered_of(store: &MemStore, name: &str, features: Features) -> UnitId {
	let Record::Func { mode, source, unit, .. } = record(store, name) else {
		panic!("{name} is not a function");
	};
	crate::bash::recovered_id(unit, mode, features, &source)
}

/// Function `name`'s unit id.
fn unit_of(store: &MemStore, name: &str) -> UnitId {
	match record(store, name) {
		Record::Func { unit, .. } => unit,
		other => panic!("{name} is not a function: {other:?}"),
	}
}

/// Give function `name` of `store` the canonical text `text`, its record
/// otherwise as it is.
fn set_text(store: &mut MemStore, name: &str, text: &str) {
	let Record::Func { mode, sticky, unit, attrs, file, .. } = record(store, name) else {
		panic!("{name} is not a function");
	};
	let source = BString::from(text).into();
	let rec = Record::Func { mode, sticky, source, unit, attrs, file };
	store
		.apply(Change::Put(Key::Func(BStr::new(name)), rec))
		.unwrap();
}

/// The code of the function `text` defines, under unit id `id`, encoded:
/// the body an older compiler might have lowered for the function `id`
/// names.
fn older_body(text: &str, mode: ModeId, features: Features, id: UnitId) -> Vec<u8> {
	let f = ir::function_from_source(text.as_bytes(), mode, features).expect("the text lowers");
	let mut body = Arc::unwrap_or_clone(f.body);
	body.id = id;
	postcard::to_stdvec(&body).expect("the body encodes")
}

/// An older body of bash function `f` that prints `stale`, without a
/// version.
fn stale(id: UnitId) -> Vec<u8> {
	older_body("f () { echo stale; }", ModeId::Bash, Features::NONE, id)
}

/// `unit` in a blob of an engine of IR version `ir`: `OBU1`, the version
/// (little-endian), the unit.
fn stamped(ir: u32, unit: &[u8]) -> Vec<u8> {
	[&b"OBU1"[..], &ir.to_le_bytes(), unit].concat()
}

/// `store`'s blob `id` without the version this engine put before the
/// unit: as an engine wrote it before blobs named their version.
fn unversion(store: &mut MemStore, id: UnitId) {
	let blob = store.blob(BlobSlot::Unit(id)).expect("the blob").to_vec();
	let head = stamped(IR_VERSION, &[]);
	let unit = blob.strip_prefix(&head[..]).unwrap_or(&blob);
	store.put_blob(BlobSlot::Unit(id), unit).unwrap();
}

/// The store `src` leaves, its blob for `f`'s body replaced with `blob(id)`
/// (`id`: that body's unit id), as an older engine's store; and `id`.
fn older_store(src: &str, blob: impl FnOnce(UnitId) -> Vec<u8>) -> (MemStore, UnitId) {
	let mut store = bash(src).store;
	let id = unit_of(&store, "f");
	store.put_blob(BlobSlot::Unit(id), &blob(id)).unwrap();
	(store, id)
}

/// `run` in a new process restored from [`older_store`] of `src` and
/// `blob`.
fn with_blob(src: &str, blob: impl FnOnce(UnitId) -> Vec<u8>, run: &str) -> Ran {
	older(older_store(src, blob).0, run)
}

/// A store that writes through to `inner`, logs the unit blobs written
/// and read, fails the first unit blob write while `fail` is set, and
/// every read of unit `unreadable`'s blob.
struct Logged<'a> {
	inner:      &'a mut MemStore,
	units:      Vec<UnitId>,
	reads:      Vec<UnitId>,
	fail:       bool,
	unreadable: Option<UnitId>,
}

impl StateStore for Logged<'_> {
	fn get(&mut self, key: Key<'_>) -> Result<Option<&Record>, StoreError> {
		self.inner.get(key)
	}

	fn may_have_local(&mut self, name: &[u8]) -> bool {
		self.inner.may_have_local(name)
	}

	fn defer_scalar(
		&mut self,
		name: &[u8],
		attrs: Attrs,
		initializer: fn() -> Option<BString>,
	) -> Result<bool, StoreError> {
		self.inner.defer_scalar(name, attrs, initializer)
	}

	fn scan(&mut self, table: Table, f: &mut dyn FnMut(Key<'_>, &Record)) -> Result<(), StoreError> {
		self.inner.scan(table, f)
	}

	fn apply(&mut self, change: Change<'_>) -> Result<(), StoreError> {
		self.inner.apply(change)
	}

	fn put_blob(&mut self, slot: BlobSlot, bytes: &[u8]) -> Result<(), StoreError> {
		if let BlobSlot::Unit(id) = slot {
			if std::mem::take(&mut self.fail) {
				return Err(StoreError::Backend("the unit blob write failed".into()));
			}
			self.units.push(id);
		}
		self.inner.put_blob(slot, bytes)
	}

	fn get_blob(&mut self, slot: BlobSlot) -> Result<Option<Vec<u8>>, StoreError> {
		if let BlobSlot::Unit(id) = slot {
			self.reads.push(id);
			if self.unreadable == Some(id) {
				return Err(StoreError::Backend("the unit blob read failed".into()));
			}
		}
		self.inner.get_blob(slot)
	}

	fn del_blob(&mut self, slot: BlobSlot) -> Result<(), StoreError> {
		self.inner.del_blob(slot)
	}

	fn epoch(&self) -> u64 {
		self.inner.epoch()
	}

	fn snapshot(&mut self) -> Result<Image, StoreError> {
		self.inner.snapshot()
	}
}

const NEW: &str = "f() { echo new; }";

/// A body an older engine lowered and stored without a version (every
/// engine before the version was kept wrote its blobs so) is not run: the
/// function is lowered again from its text.
#[test]
fn a_body_an_older_engine_lowered_is_not_run() {
	let ran = with_blob(NEW, stale, "f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("new\n", ""));
}

/// The version in a blob decides: another engine's (an older or a newer
/// IR) is lowered again from the text; this engine's is run as it is.
#[test]
fn the_version_in_a_blob_decides_whether_its_body_runs() {
	for (ir, want) in [(IR_VERSION - 1, "new\n"), (IR_VERSION + 1, "new\n"), (IR_VERSION, "blob\n")]
	{
		let body =
			|id| stamped(ir, &older_body("f () { echo blob; }", ModeId::Bash, Features::NONE, id));
		let ran = with_blob(NEW, body, "f");
		assert_eq!((ran.out.as_str(), ran.err.as_str()), (want, ""), "IR version {ir}");
	}
}

const LINES: &str = ": one\n: two\nf() {\n  echo \"line $LINENO\"\n}";

/// Control: a body this engine stored is served from its blob in a new
/// process, with the definition's lines (line 4 of the script; defined on
/// line 3 of the file `bash`, the shell's `$0`), not lowered again from its
/// text.
#[test]
fn a_body_this_engine_stored_keeps_the_definitions_lines() {
	let store = bash(LINES).store;
	let ran = next(store, "shopt -s extdebug; declare -F f; f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("f 3 bash\nline 4\n", ""));
}

/// Control: a function restores and runs.
#[test]
fn a_function_restores_and_runs() {
	let store = bash("f() { echo \"f:$1\"; }").store;
	let ran = next(store, "f a; f b");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("f:a\nf:b\n", ""));
}

/// A body lowered again from the function's canonical text counts its
/// lines from that text (`LINENO` is the text's line 3, not the script's
/// line 4), and `declare -F` under `extdebug` gives 0 before the first call
/// (the record names the older unit, which this engine does not hold) and
/// the text's line after it. A later change to this shows here.
#[test]
fn a_body_lowered_again_counts_lines_from_its_text() {
	let ran = with_blob(LINES, stale, "shopt -s extdebug; declare -F f; f; declare -F f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("f 0 bash\nline 3\nf 1 bash\n", ""));
}

/// The body is lowered again once, in the first call: it is kept under the
/// id its text gives it with the refused unit, and its blob, with this
/// engine's version, is written at once (before any snapshot). The second
/// call writes nothing, the record keeps naming the refused unit (a call
/// writes no record), the older id is never in the engine, and the next
/// process takes the kept blob (here a marked body under its id), as long
/// as the record's text is the one it was lowered from.
#[test]
fn a_body_is_lowered_again_once() {
	let (mut store, older_id) = older_store(NEW, stale);
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut logged = Logged {
		inner:      &mut store,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       false,
		unreadable: None,
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let (mut shell, _) = Shell::restore(&engine, cx, records_only()).expect("restore");
	let mut writes = Vec::new();
	for _ in 0..2 {
		let run = shell.submit(Script::command(&b"f"[..]));
		assert_eq!(
			advance(&mut shell, &mut host, &mut logged, run, Budget::default()),
			Stop::Done(0)
		);
		writes.push(std::mem::take(&mut logged.units));
	}
	drop(shell);
	assert_eq!((host.stdout.bytes(), host.stderr.bytes()), (b"new\nnew\n".to_vec(), Vec::new()));
	assert_eq!(unit_of(&store, "f"), older_id, "a call writes no record");
	let id = recovered_of(&store, "f", Features::EXTGLOB);
	assert_eq!(writes, [vec![id], vec![]], "the body is written in the first call alone");
	assert!(engine.cached(&older_id).is_none(), "the older id is never in the engine");
	let blob = store
		.get_blob(BlobSlot::Unit(id))
		.unwrap()
		.expect("the blob");
	assert!(blob.starts_with(&stamped(IR_VERSION, &[])), "the blob has this IR version");
	let marked = older_body("f () { echo served; }", ModeId::Bash, Features::NONE, id);
	store
		.put_blob(BlobSlot::Unit(id), &stamped(IR_VERSION, &marked))
		.unwrap();
	let ran = older(store.clone(), "f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("served\n", ""));
	// Another text of the same length, under the same refused unit.
	set_text(&mut store, "f", "f () \n{ \n    echo old\n}");
	let ran = older(store, "f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("old\n", ""));
}

/// One engine serves two stores that hold `f` under one unit id: one whose
/// blob names no version (written by an engine of this IR before blobs
/// named it), one this engine wrote. Whichever store runs first, the second
/// runs its own body (the definition's lines), and the first ends repaired
/// in its own store, its record as it was: lowered again (kept under the id
/// its text gives it) when it runs first, else its blob written again with
/// this version from the unit the engine holds.
#[test]
fn a_body_lowered_again_is_never_another_stores_body() {
	let own = bash(LINES).store;
	let id = unit_of(&own, "f");
	let mut unversioned = own.clone();
	unversion(&mut unversioned, id);
	for own_first in [false, true] {
		let engine = Engine::new(EngineConfig::default());
		let run = |store: &MemStore| {
			let start = Ok((store.clone(), records_only()));
			process_on(
				Arc::clone(&engine),
				FakeHost::new(),
				start,
				"shopt -s extdebug; declare -F f; f",
			)
		};
		let (own_ran, older_ran) = if own_first {
			let own_ran = run(&own);
			(own_ran, run(&unversioned))
		} else {
			let older_ran = run(&unversioned);
			(run(&own), older_ran)
		};
		assert_eq!(
			(own_ran.out.as_str(), own_ran.err.as_str()),
			("f 3 bash\nline 4\n", ""),
			"own store first: {own_first}"
		);
		let older_out = if own_first {
			"f 3 bash\nline 4\n"
		} else {
			"f 0 bash\nline 3\n"
		};
		assert_eq!(
			(older_ran.out.as_str(), older_ran.err.as_str()),
			(older_out, ""),
			"own store first: {own_first}"
		);
		assert_eq!(unit_of(&older_ran.live, "f"), id, "a call writes no record");
		let kept = if own_first {
			id
		} else {
			recovered_of(&older_ran.live, "f", Features::EXTGLOB)
		};
		let blob = older_ran.live.blob(BlobSlot::Unit(kept)).expect("the blob");
		assert!(
			blob.starts_with(&stamped(IR_VERSION, &[])),
			"the blob has this IR version; own store first: {own_first}"
		);
	}
}

/// One engine serves a store whose blob for `f`'s body is this version's
/// head and nothing after it (a damaged write), after a store whose blob is
/// whole: the call runs the body the engine holds and writes the blob again
/// (the store as the run left it holds it, before any write-out), so a new
/// engine runs the stored body, with the definition's lines, and its record
/// still names it. Control: the damaged store on a new engine lowers the
/// body again.
#[test]
fn a_blob_with_only_the_head_is_written_again_by_a_call() {
	let src = "shopt -s extdebug; declare -F f; f";
	let own = bash(LINES).store;
	let id = unit_of(&own, "f");
	let mut headless = own.clone();
	headless
		.put_blob(BlobSlot::Unit(id), &stamped(IR_VERSION, &[]))
		.unwrap();
	let cold = older(headless.clone(), src);
	assert_eq!((cold.out.as_str(), cold.err.as_str()), ("f 0 bash\nline 3\n", ""));
	let engine = Engine::new(EngineConfig::default());
	let run = |store: &MemStore| {
		process_on(Arc::clone(&engine), FakeHost::new(), Ok((store.clone(), records_only())), src)
	};
	run(&own);
	let warm = run(&headless);
	assert_eq!((warm.out.as_str(), warm.err.as_str()), ("f 3 bash\nline 4\n", ""));
	for (written, store) in [("before", warm.live), ("after", warm.store)] {
		let next = older(store, src);
		let ran = (next.out.as_str(), next.err.as_str());
		assert_eq!(ran, ("f 3 bash\nline 4\n", ""), "{written} the write-out");
		assert_eq!(unit_of(&next.live, "f"), id, "{written} the write-out");
	}
}

/// The same when the store's blob is this version's deferred body (no code,
/// a root and a syntax tree) whose tree does not decode, though the head,
/// the id, the decode and the index checks take it: only lowering the
/// deferred body shows it does not run, so a call writes it again from the
/// body the engine holds.
#[test]
fn a_deferred_blob_is_written_again_by_a_call() {
	let src = "shopt -s extdebug; declare -F f; f";
	let own = bash(LINES).store;
	let id = unit_of(&own, "f");
	let text = b"f() { echo deferred; }";
	let f = ir::function_from_source(text, ModeId::Bash, Features::EXTGLOB).expect("it lowers");
	let mut body = Arc::unwrap_or_clone(f.body);
	body.id = id;
	body.root = body.root.or(Some(0));
	body.ops.clear();
	body.deferred = Some(BString::from(&[0xff_u8; 12][..]));
	let mut deferred = own.clone();
	let blob = stamped(IR_VERSION, &postcard::to_allocvec(&body).expect("it encodes"));
	deferred.put_blob(BlobSlot::Unit(id), &blob).unwrap();
	let cold = older(deferred.clone(), src);
	assert_eq!((cold.out.as_str(), cold.err.as_str()), ("f 0 bash\nline 3\n", ""));
	let engine = Engine::new(EngineConfig::default());
	let run = |store: &MemStore| {
		process_on(Arc::clone(&engine), FakeHost::new(), Ok((store.clone(), records_only())), src)
	};
	run(&own);
	let warm = run(&deferred);
	assert_eq!((warm.out.as_str(), warm.err.as_str()), ("f 3 bash\nline 4\n", ""));
	for (written, store) in [("before", warm.live), ("after", warm.store)] {
		let next = older(store, src);
		let ran = (next.out.as_str(), next.err.as_str());
		assert_eq!(ran, ("f 3 bash\nline 4\n", ""), "{written} the write-out");
	}
}

/// A bash function that uses extended globs is lowered again from its text
/// with them, whatever `extglob` is at the call (`f` turns it on before its
/// `case` matches).
#[test]
fn a_body_lowered_again_keeps_its_extended_globs() {
	let src = "shopt -s extglob\nf() { shopt -s extglob; case $1 in @(a|b)) echo ab;; *) echo \
	           other;; esac; }";
	let ran = with_blob(src, stale, "shopt -u extglob; f a; f c");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("ab\nother\n", ""));
}

/// A zsh function without a sticky emulation is lowered again from its text
/// with the current zsh options, whichever dialect calls it: here
/// `multifuncdef` (on by default), for a body that defines two names at
/// once, called from zsh code and from bash code.
#[test]
fn a_zsh_body_lowered_again_parses_with_the_current_options() {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let first = process(FakeHost::new(), Err(init), "f() { g h () { print -r -- x; }; g; h; }; f");
	assert_eq!((first.out.as_str(), first.err.as_str()), ("x\nx\n", ""));
	let mut store = first.store;
	let id = unit_of(&store, "f");
	let stale = older_body("f () { print -r -- stale }", ModeId::Zsh, Features::ZSH, id);
	store.put_blob(BlobSlot::Unit(id), &stale).unwrap();
	for caller in [ModeId::Zsh, ModeId::Bash] {
		let script = Script { mode: Some(caller), ..Script::command(&b"f"[..]) };
		let start = Ok((store.clone(), records_only()));
		let ran =
			process_script(Engine::new(EngineConfig::default()), FakeHost::new(), start, script);
		assert_eq!((ran.out.as_str(), ran.err.as_str()), ("x\nx\n", ""), "called from {caller:?}");
	}
}

/// A zsh trap function a signal runs (`TRAPZERR`, twice) whose stored body
/// an older engine lowered: the first run lowers it again and writes its
/// blob once, and the second takes it from the engine. The trap's record
/// keeps naming the refused unit.
#[test]
fn an_installed_trap_function_is_lowered_again_once() {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let first = process(FakeHost::new(), Err(init), "TRAPZERR() { print -r -- trapped; }");
	let mut store = first.store;
	let id = unit_of(&store, "TRAPZERR");
	let stale = older_body("TRAPZERR () { print -r -- stale }", ModeId::Zsh, Features::ZSH, id);
	store.put_blob(BlobSlot::Unit(id), &stale).unwrap();
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut logged = Logged {
		inner:      &mut store,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       false,
		unreadable: None,
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let (mut shell, _) = Shell::restore(&engine, cx, records_only()).expect("restore");
	let run = shell.submit(Script::command(&b"false; false; true"[..]));
	let stop = advance(&mut shell, &mut host, &mut logged, run, Budget::default());
	let units = std::mem::take(&mut logged.units);
	drop(shell);
	let out = String::from_utf8_lossy(&host.stdout.bytes()).into_owned();
	let err = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
	assert_eq!((stop, out.as_str(), err.as_str()), (Stop::Done(0), "trapped\ntrapped\n", ""));
	assert_eq!(unit_of(&store, "TRAPZERR"), id, "a call writes no record");
	assert!(
		matches!(units[..], [kept] if kept != id),
		"one write, of the body lowered again: {units:?}"
	);
}

/// A zsh `TRAPEXIT` a function sets runs once the function returns, after
/// its scope put back the `TRAPEXIT` it replaced. Both name one unit whose
/// blob an older engine wrote (one definition named `TRAPEXIT` and `other`,
/// `other`'s text then changed; the function copied `other`): the trap runs
/// its own text (`other`'s), `other`, called by name, runs its text, and the
/// `TRAPEXIT` put back, which runs when the run ends, runs its own; no
/// record changes.
#[test]
fn a_trap_function_taken_from_its_scope_retargets_no_other_record() {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let first = process(FakeHost::new(), Err(init), "TRAPEXIT other () { print -r -- bye; }");
	let mut store = first.store;
	let id = unit_of(&store, "TRAPEXIT");
	assert_eq!(unit_of(&store, "other"), id, "one definition, one unit");
	set_text(&mut store, "other", "other () {\n\tprint -r -- other\n}");
	let stale = older_body("TRAPEXIT () { print -r -- stale }", ModeId::Zsh, Features::ZSH, id);
	store.put_blob(BlobSlot::Unit(id), &stale).unwrap();
	let start = Ok((store, records_only()));
	let ran = process(FakeHost::new(), start, "g() { functions -c other TRAPEXIT; }; g; other");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("other\nother\nbye\n", ""));
	let (trap, other) = (unit_of(&ran.live, "TRAPEXIT"), unit_of(&ran.live, "other"));
	assert_eq!((trap, other), (id, id), "a call writes no record");
}

/// A zsh `TRAPEXIT` a function sets, a copy of the `TRAPEXIT` its scope puts
/// back (both name one unit whose blob an older engine wrote), runs once
/// the function returns, after that scope put back the other: the other,
/// equal to it but not the trap that ran, still names the refused unit
/// (a copy taken then shows it).
#[test]
fn a_trap_function_taken_from_its_scope_retargets_not_an_equal_record() {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let src = "TRAPEXIT() { print -r -- bye; }; functions -c TRAPEXIT saved";
	let first = process(FakeHost::new(), Err(init), src);
	let mut store = first.store;
	let id = unit_of(&store, "TRAPEXIT");
	assert_eq!(unit_of(&store, "saved"), id, "a copy keeps the unit");
	let stale = older_body("TRAPEXIT () { print -r -- stale }", ModeId::Zsh, Features::ZSH, id);
	store.put_blob(BlobSlot::Unit(id), &stale).unwrap();
	let start = Ok((store, records_only()));
	let src =
		"g() { functions -c saved TRAPEXIT; }; g; functions -c TRAPEXIT after; unfunction TRAPEXIT";
	let ran = process(FakeHost::new(), start, src);
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("bye\n", ""));
	assert_eq!(unit_of(&ran.live, "after"), id, "the TRAPEXIT put back is not retargeted");
}

/// A zsh function defined under a sticky emulation whose options let
/// identifiers hold non-ASCII letters (`emulate zsh`: `multibyte` on,
/// `posixidentifiers` off, in a UTF-8 locale) is lowered again with those
/// identifiers, though its caller set `posixidentifiers`.
#[test]
fn a_zsh_body_lowered_again_takes_identifiers_from_its_sticky_emulation() {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let src = "LC_ALL=en_US.UTF-8; emulate zsh -c 'f() { h\u{e4}=1; print -r -- $h\u{e4}; }'; f";
	let first = process(FakeHost::new(), Err(init), src);
	assert_eq!((first.out.as_str(), first.err.as_str()), ("1\n", ""));
	let mut store = first.store;
	let id = unit_of(&store, "f");
	let stale = older_body("f () { print -r -- stale }", ModeId::Zsh, Features::ZSH, id);
	store.put_blob(BlobSlot::Unit(id), &stale).unwrap();
	let ran = older(store, "setopt posixidentifiers; f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("1\n", ""));
}

/// When the write of the body lowered again fails, the call runs it all
/// the same (a blob write fails no call), and the store holds no blob for
/// it; the next process lowers the body again and writes it. The record
/// names the unit it named throughout.
#[test]
fn a_failed_write_of_a_body_lowered_again_keeps_the_record() {
	let (mut store, older_id) = older_store(NEW, stale);
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut logged = Logged {
		inner:      &mut store,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       true,
		unreadable: None,
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let (mut shell, _) = Shell::restore(&engine, cx, records_only()).expect("restore");
	let run = shell.submit(Script::command(&b"f"[..]));
	let stop = advance(&mut shell, &mut host, &mut logged, run, Budget::default());
	assert!(!logged.fail && logged.units.is_empty(), "the one unit write failed");
	drop(shell);
	let out = String::from_utf8_lossy(&host.stdout.bytes()).into_owned();
	assert_eq!((stop, out.as_str()), (Stop::Done(0), "new\n"));
	assert_eq!(unit_of(&store, "f"), older_id, "the record names the unit it named");
	let ran = older(store, "f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("new\n", ""));
	assert_eq!(unit_of(&ran.live, "f"), older_id);
	let kept = recovered_of(&ran.live, "f", Features::EXTGLOB);
	assert!(ran.live.blob(BlobSlot::Unit(kept)).is_some(), "the next process writes it");
}

/// A kept body the store cannot read (a read error) is a missing one: the
/// call lowers the body again from the record's text, runs it and writes
/// it.
#[test]
fn a_kept_body_the_store_cannot_read_is_lowered_again() {
	let (mut store, _) = older_store(NEW, stale);
	let kept = recovered_of(&store, "f", Features::EXTGLOB);
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut logged = Logged {
		inner:      &mut store,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       false,
		unreadable: Some(kept),
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let (mut shell, _) = Shell::restore(&engine, cx, records_only()).expect("restore");
	let run = shell.submit(Script::command(&b"f"[..]));
	let stop = advance(&mut shell, &mut host, &mut logged, run, Budget::default());
	assert!(logged.reads.contains(&kept), "the call read the kept body's slot");
	assert_eq!(logged.units, vec![kept], "the body lowered again is written");
	drop(shell);
	let out = String::from_utf8_lossy(&host.stdout.bytes()).into_owned();
	assert_eq!((stop, out.as_str()), (Stop::Done(0), "new\n"));
}

/// One engine holds `f`'s unit (it served a store whose blob is whole) and
/// serves a second store whose blob for that unit names no version. The
/// first call runs the unit the engine holds though the write of its blob
/// again fails (a blob write fails no call) and leaves the unit unmarked,
/// so the second call writes it; a new engine then runs the stored body,
/// with the definition's lines.
#[test]
fn a_failed_write_of_a_blob_a_call_repairs_is_tried_again() {
	let own = bash(LINES).store;
	let id = unit_of(&own, "f");
	let mut unversioned = own.clone();
	unversion(&mut unversioned, id);
	let engine = Engine::new(EngineConfig::default());
	process_on(Arc::clone(&engine), FakeHost::new(), Ok((own, records_only())), "f");
	assert!(engine.cached(&id).is_some(), "the engine holds f's unit");
	let mut host = FakeHost::new();
	let mut logged = Logged {
		inner:      &mut unversioned,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       true,
		unreadable: None,
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let (mut shell, _) = Shell::restore(&engine, cx, records_only()).expect("restore");
	let mut writes = Vec::new();
	for _ in 0..2 {
		let run = shell.submit(Script::command(&b"f"[..]));
		assert_eq!(
			advance(&mut shell, &mut host, &mut logged, run, Budget::default()),
			Stop::Done(0)
		);
		writes.push(std::mem::take(&mut logged.units));
	}
	assert!(!logged.fail, "the first unit write failed");
	drop(shell);
	let ran = (host.stdout.bytes(), host.stderr.bytes());
	assert_eq!(ran, (b"line 4\nline 4\n".to_vec(), Vec::new()));
	assert_eq!(writes, [vec![], vec![id]], "the second call writes the blob");
	let ran = older(unversioned, "shopt -s extdebug; declare -F f; f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("f 3 bash\nline 4\n", ""));
}

/// `declare -F` under `extdebug` finds no line (0), and fails nothing, when
/// the store cannot read (a read error) the blob it reads for the
/// function's body: the function's own blob, or the blob of the body
/// lowered again that it reads in place of a refused one. Control: read,
/// they give the definition's line and the text's line.
#[test]
fn declare_f_finds_no_line_in_a_blob_the_store_cannot_read() {
	let own = bash(LINES).store;
	let lowered = older(older_store(LINES, stale).0, "f").store;
	let cases = [
		(unit_of(&own, "f"), own, "f 3 bash\n"),
		(recovered_of(&lowered, "f", Features::EXTGLOB), lowered, "f 1 bash\n"),
	];
	for (slot, mut store, line) in cases {
		for unreadable in [None, Some(slot)] {
			let engine = Engine::new(EngineConfig::default());
			let mut host = FakeHost::new();
			let mut logged = Logged {
				inner: &mut store,
				units: Vec::new(),
				reads: Vec::new(),
				fail: false,
				unreadable,
			};
			let cx = &mut Cx { host: &mut host, store: &mut logged };
			let (mut shell, _) = Shell::restore(&engine, cx, records_only()).expect("restore");
			let src = &b"shopt -s extdebug; declare -F f; echo \"status $?\""[..];
			let run = shell.submit(Script::command(src));
			let stop = advance(&mut shell, &mut host, &mut logged, run, Budget::default());
			assert!(logged.reads.contains(&slot), "declare -F read the blob");
			drop(shell);
			let found = if unreadable.is_some() {
				"f 0 bash\n"
			} else {
				line
			};
			let want = format!("{found}status 0\n");
			let out = String::from_utf8_lossy(&host.stdout.bytes()).into_owned();
			let err = String::from_utf8_lossy(&host.stderr.bytes()).into_owned();
			let got = (stop, out.as_str(), err.as_str());
			assert_eq!(
				got,
				(Stop::Done(0), want.as_str(), ""),
				"unreadable: {}",
				unreadable.is_some()
			);
		}
	}
}

/// A zsh function defined under a sticky emulation is lowered again from
/// its text with that emulation's options (`ksh`: `kshglob`).
#[test]
fn a_zsh_body_lowered_again_parses_under_its_sticky_emulation() {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let src = "emulate ksh -c 'f() { case $1 in @(a|b)) print ab;; *) print other;; esac; }'; f a";
	let first = process(FakeHost::new(), Err(init), src);
	assert_eq!((first.out.as_str(), first.err.as_str()), ("ab\n", ""));
	let mut store = first.store;
	let id = unit_of(&store, "f");
	let stale = older_body("f () { print -r -- stale }", ModeId::Zsh, Features::ZSH, id);
	store.put_blob(BlobSlot::Unit(id), &stale).unwrap();
	let ran = older(store, "f a; f c");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("ab\nother\n", ""));
}

/// A function a body lowered again defines is an ordinary definition: its
/// own body runs, a later definition replaces it, and the next process
/// runs the later one.
#[test]
fn a_function_a_body_lowered_again_defines_is_redefined() {
	let ran = with_blob("f() { g() { echo g1; }; }", stale, "f; g; g() { echo g2; }; g");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("g1\ng2\n", ""));
	let ran = next(ran.store, "g");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("g2\n", ""));
}

/// A record whose text does not parse, with a blob an older engine wrote:
/// the call reports the body lost, and the record and the blob stay as
/// they were.
#[test]
fn a_body_whose_text_does_not_parse_is_lost() {
	let (mut store, id) = older_store(NEW, stale);
	set_text(&mut store, "f", "f () \n{ \n    echo (\n}");
	let blob = store.blob(BlobSlot::Unit(id)).expect("the blob").to_vec();
	let ran = older(store, "f; echo $?");
	assert_eq!(
		(ran.out.as_str(), ran.err.as_str()),
		("1\n", "bash: line 1: f: lost across a snapshot restore\n")
	);
	assert_eq!(unit_of(&ran.live, "f"), id);
	assert_eq!(ran.live.blob(BlobSlot::Unit(id)), Some(&blob[..]));
}

/// A function body that runs a count long enough to be written out while
/// it runs.
const COUNT: &str = "f() { i=0; while [ $i -lt 300 ]; do i=$((i+1)); done; echo \"done $i\"; }; f";

/// A shell of [`COUNT`] written out (`externalize`) while `f` runs, into a
/// store that fails its first unit blob write when `fail` is set (the shell
/// is then written out again): the store, the unit blobs written, and the
/// run.
fn suspended(fail: bool) -> (MemStore, Vec<UnitId>, RunId) {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let mut logged = Logged {
		inner:      &mut store,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       false,
		unreadable: None,
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let mut shell = Shell::create(&engine, cx, skeleton_init(&[])).expect("create");
	let run = shell.submit(Script::command(COUNT.as_bytes().to_vec()));
	let budget = Budget { max_ops: 200, max_ns: u64::MAX };
	assert_eq!(advance(&mut shell, &mut host, &mut logged, run, budget), Stop::Yield);
	if fail {
		logged.fail = true;
		let failed = shell.externalize(&mut Cx { host: &mut host, store: &mut logged });
		assert!(failed.is_err(), "the unit blob write fails");
	}
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut logged })
		.expect("externalize");
	let units = std::mem::take(&mut logged.units);
	drop(shell);
	(store, units, run)
}

/// What the shell `store` holds prints when restored with `opts` and run to
/// the end of `run`.
fn resume(mut store: MemStore, run: RunId, opts: RestoreOpts) -> Result<String, RestoreError> {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let cx = &mut Cx { host: &mut host, store: &mut store };
	let (mut shell, _) = Shell::restore(&engine, cx, opts)?;
	assert_eq!(advance(&mut shell, &mut host, &mut store, run, Budget::default()), Stop::Done(0));
	Ok(String::from_utf8_lossy(&host.stdout.bytes()).into_owned())
}

/// Frames that reference a unit whose blob names no version are refused,
/// the running function's body and the running command's alike, and the
/// refusal names the unit; restored from its records alone, the store runs
/// the function (lowered again when its own blob is the one). Control: the
/// frames as written resume.
#[test]
fn frames_that_reference_an_unversioned_unit_are_refused() {
	let (store, units, run) = suspended(false);
	let resumed = resume(store.clone(), run, RestoreOpts::default()).expect("the frames restore");
	assert_eq!(resumed, "done 300\n");
	let body = unit_of(&store, "f");
	assert!(units.contains(&body) && units.len() > 1, "{units:?}");
	for &id in &units {
		let mut unversioned = store.clone();
		unversion(&mut unversioned, id);
		let err = resume(unversioned.clone(), run, RestoreOpts::default()).map_err(|e| e.to_string());
		let want = format!("unit {id} names no IR version");
		assert_eq!(err, Err(want), "the body's unit: {}", id == body);
		let ran = older(unversioned, "f");
		assert_eq!((ran.out.as_str(), ran.err.as_str()), ("done 300\n", ""));
	}
}

/// A unit blob whose write failed while the shell was written out is
/// written the next time: the frames never reference a unit the store
/// lacks, and the run resumes from them.
#[test]
fn a_unit_blob_whose_write_failed_is_written_again() {
	let (store, _, run) = suspended(true);
	let resumed = resume(store, run, RestoreOpts::default()).expect("the frames restore");
	assert_eq!(resumed, "done 300\n");
}

/// The shell `store` holds, restored by `engine` with its frames, run one
/// op further and written out again: the store.
fn rewritten(engine: &Arc<Engine>, mut store: MemStore, run: RunId) -> MemStore {
	let mut host = FakeHost::new();
	let cx = &mut Cx { host: &mut host, store: &mut store };
	let (mut shell, _) =
		Shell::restore(engine, cx, RestoreOpts::default()).expect("the frames restore");
	let budget = Budget { max_ops: 1, max_ns: u64::MAX };
	assert_eq!(advance(&mut shell, &mut host, &mut store, run, budget), Stop::Yield);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut store })
		.expect("externalize");
	drop(shell);
	store
}

/// One engine restores the frames of a running function from a store whose
/// blob for a unit they reference names no version, after it restored the
/// same frames from a store whose blobs are whole: the restore takes the
/// unit the engine holds, and the next write-out writes that blob again
/// with this version, so a new engine resumes the run from the frames.
/// Control: the whole store's write-out resumes too.
#[test]
fn a_unit_an_engine_holds_is_written_again_where_its_blob_does_not_run() {
	let (store, units, run) = suspended(false);
	for &id in &units {
		let engine = Engine::new(EngineConfig::default());
		let whole = rewritten(&engine, store.clone(), run);
		let resumed = resume(whole, run, RestoreOpts::default()).expect("the frames restore");
		assert_eq!(resumed, "done 300\n");
		let mut unversioned = store.clone();
		unversion(&mut unversioned, id);
		let out = rewritten(&engine, unversioned, run);
		let blob = out.blob(BlobSlot::Unit(id)).expect("the blob");
		assert!(blob.starts_with(&stamped(IR_VERSION, &[])), "the blob of {id} is written again");
		let resumed = resume(out, run, RestoreOpts::default()).map_err(|e| e.to_string());
		assert_eq!(resumed, Ok("done 300\n".to_owned()), "unit {id}");
	}
}

/// A shell written out while `f` runs inside `g` inside `f` (frames that
/// reference `f`'s unit twice): the store and the run.
fn recursive_suspended() -> (MemStore, RunId) {
	let src = concat!(
		"g() { f 1; }; ",
		"f() { if [ -n \"$1\" ]; then i=0; while [ $i -lt 300 ]; do i=$((i+1)); done; ",
		"echo \"done $i\"; else g; fi; }; f",
	);
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let cx = &mut Cx { host: &mut host, store: &mut store };
	let mut shell = Shell::create(&engine, cx, skeleton_init(&[])).expect("create");
	let run = shell.submit(Script::command(src.as_bytes().to_vec()));
	let budget = Budget { max_ops: 200, max_ns: u64::MAX };
	assert_eq!(advance(&mut shell, &mut host, &mut store, run, budget), Stop::Yield);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut store })
		.expect("externalize");
	drop(shell);
	(store, run)
}

/// A running function's frames that reference one unit twice, `f` calling
/// `g` calling `f`, restored by an engine whose unit cache holds one unit
/// (`g`'s body evicts `f`'s): the restore reads `f`'s blob once, and the
/// run resumes. Control: each unit's blob is read.
#[test]
fn a_restore_reads_each_units_blob_once() {
	let (mut store, run) = recursive_suspended();
	let (f, g) = (unit_of(&store, "f"), unit_of(&store, "g"));
	let engine = Engine::new(EngineConfig { unit_cache_bytes: 1, ..EngineConfig::default() });
	let mut host = FakeHost::new();
	let mut logged = Logged {
		inner:      &mut store,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       false,
		unreadable: None,
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let (mut shell, _) = Shell::restore(&engine, cx, RestoreOpts::default()).expect("restore");
	let reads = std::mem::take(&mut logged.reads);
	let count = |id: UnitId| reads.iter().filter(|&&r| r == id).count();
	assert_eq!((count(f), count(g)), (1, 1), "{reads:?}");
	assert_eq!(advance(&mut shell, &mut host, &mut logged, run, Budget::default()), Stop::Done(0));
	assert_eq!(String::from_utf8_lossy(&host.stdout.bytes()), "done 300\n");
}

/// The same frames, `f`'s blob without a version, restored by an engine
/// that holds `f` (a call on a whole copy of the store put it there) and
/// whose cache keeps one unit: the restore takes `f` from the engine once,
/// though `g`'s body evicts it before the frames' second reference, reads
/// `f`'s blob once to check it, and the next write-out writes that blob
/// again with this version, so a new engine resumes the run. Control: a new
/// engine refuses the same frames.
#[test]
fn a_unit_the_engine_held_when_a_restore_began_is_taken_once() {
	let (whole, run) = recursive_suspended();
	let f = unit_of(&whole, "f");
	let mut damaged = whole.clone();
	unversion(&mut damaged, f);
	let cold = resume(damaged.clone(), run, RestoreOpts::default()).map_err(|e| e.to_string());
	assert_eq!(cold, Err(format!("unit {f} names no IR version")));
	let engine = Engine::new(EngineConfig { unit_cache_bytes: 1, ..EngineConfig::default() });
	let warm = process_on(engine.clone(), FakeHost::new(), Ok((whole, records_only())), "f 1");
	assert_eq!(warm.out, "done 300\n");
	assert!(engine.cached(&f).is_some(), "the engine holds f");
	let mut host = FakeHost::new();
	let mut logged = Logged {
		inner:      &mut damaged,
		units:      Vec::new(),
		reads:      Vec::new(),
		fail:       false,
		unreadable: None,
	};
	let cx = &mut Cx { host: &mut host, store: &mut logged };
	let (mut shell, _) =
		Shell::restore(&engine, cx, RestoreOpts::default()).expect("the frames restore");
	let reads = std::mem::take(&mut logged.reads);
	assert_eq!(reads.iter().filter(|&&r| r == f).count(), 1, "{reads:?}");
	assert!(engine.cached(&f).is_none(), "the restore's later units evicted f");
	let budget = Budget { max_ops: 1, max_ns: u64::MAX };
	assert_eq!(advance(&mut shell, &mut host, &mut logged, run, budget), Stop::Yield);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut logged })
		.expect("externalize");
	drop(shell);
	let blob = damaged.blob(BlobSlot::Unit(f)).expect("the blob");
	assert!(blob.starts_with(&stamped(IR_VERSION, &[])), "f's blob is written again");
	let resumed = resume(damaged, run, RestoreOpts::default()).map_err(|e| e.to_string());
	assert_eq!(resumed, Ok("done 300\n".to_owned()));
}

/// zsh's autoloaded function: the body `autoload` stored (from the file
/// `/tmp/af/f`) is not run when an older engine lowered it either.
#[test]
fn an_autoloaded_body_an_older_engine_lowered_is_not_run() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/af");
	host
		.fs
		.add_file("/tmp/af/f", b"print -r -- \"new $0\"\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let first = process(host, Err(init), "fpath=(/tmp/af); autoload -Uz f; f");
	assert_eq!((first.out.as_str(), first.err.as_str()), ("new f\n", ""));
	let mut store = first.store;
	let id = unit_of(&store, "f");
	assert!(store.get_blob(BlobSlot::Unit(id)).unwrap().is_some(), "autoload stored the body");
	let stale = older_body("f () { print -r -- stale }", ModeId::Zsh, Features::ZSH, id);
	store.put_blob(BlobSlot::Unit(id), &stale).unwrap();
	let ran = older(store, "f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("new f\n", ""));
}

/// An autoloaded zsh function whose stub took its caller's sticky
/// emulation, called under that emulation, parses with the caller's options,
/// as the call does not switch emulation: after `emulate zsh -o
/// posixidentifiers`, `unsetopt posixidentifiers` lets its loop take a UTF-8
/// name.
#[test]
fn an_autoloaded_function_under_its_own_emulation_takes_the_callers_identifiers() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/af");
	let text = "for h\u{e4} in x; do print -r -- $h\u{e4}; done\n";
	host.fs.add_file("/tmp/af/f", text.as_bytes(), 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let src = "LC_ALL=en_US.UTF-8; fpath=(/tmp/af); emulate zsh -o posixidentifiers -c 'autoload \
	           -Uz f; unsetopt posixidentifiers; f'";
	let ran = process(host, Err(init), src);
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("x\n", ""));
}

/// The same for a parser option the emulation turns off: after `emulate
/// zsh +o multifuncdef`, `setopt multifuncdef` lets it define two names
/// at once.
#[test]
fn an_autoloaded_function_under_its_own_emulation_takes_the_callers_parser_options() {
	let host = FakeHost::new();
	host.fs.add_dir("/tmp/af");
	host
		.fs
		.add_file("/tmp/af/f", b"g h () { print -r -- x; }; g; h\n", 0o644);
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let src =
		"fpath=(/tmp/af); emulate zsh +o multifuncdef -c 'autoload -Uz f; setopt multifuncdef; f'";
	let ran = process(host, Err(init), src);
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("x\nx\n", ""));
}

/// The head of a frames blob, as `frames.rs`' `Header` is written.
#[derive(serde::Serialize, serde::Deserialize)]
struct FramesHead {
	magic:  [u8; 4],
	ir:     u32,
	frames: u32,
	build:  [u8; 32],
	runs:   Vec<RunId>,
}

/// The frames layouts of the engines before unit blobs named their IR
/// version (release 4's and release 5's).
const UNVERSIONED_FRAMES: [u32; 2] = [50, 68];

/// Frames of an engine before unit blobs named their version (its layout
/// number and the build id it makes) are refused as another build's, so
/// the host restores that store from its records alone: read as this
/// build's, they would load that engine's unit blobs, which this one
/// refuses.
#[test]
fn frames_of_the_engine_before_unit_versions_are_another_builds() {
	let store = bash(NEW).store;
	let frames = store.blob(BlobSlot::Frames).expect("frames").to_vec();
	let (mut head, body) = postcard::take_from_bytes::<FramesHead>(&frames).expect("the head");
	for layout in UNVERSIONED_FRAMES {
		let mut build = blake3::Hasher::new();
		build.update(env!("CARGO_PKG_VERSION").as_bytes());
		build.update(&IR_VERSION.to_le_bytes());
		build.update(&layout.to_le_bytes());
		head.frames = layout;
		head.build = *build.finalize().as_bytes();
		let mut older = postcard::to_stdvec(&head).unwrap();
		older.extend_from_slice(body);
		let mut store = store.clone();
		store.put_blob(BlobSlot::Frames, &older).unwrap();
		let engine = Engine::new(EngineConfig::default());
		let mut host = FakeHost::new();
		let err = Shell::restore(
			&engine,
			&mut Cx { host: &mut host, store: &mut store },
			RestoreOpts::default(),
		)
		.err();
		assert!(
			matches!(err, Some(RestoreError::Incompatible { why: Incompatibility::Build })),
			"layout {layout}: {err:?}"
		);
	}
}
