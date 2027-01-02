//! A unit blob names the IR version that lowered its unit, and a store an
//! older engine wrote never runs a function body the older compiler
//! lowered: the body is lowered again from the function's canonical text,
//! once, under the id that text gives it, and the function's record names
//! that id from then on. An older body is made here by hand: the code of
//! another text, under the function's unit id, in a blob without the
//! version (as every engine before the version wrote it) or with another
//! version. The store it is in restores as an older engine's does: its
//! frames are another build's, which restore refuses, so the host restores
//! it from its records alone (`drop_frames`).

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
	store:  MemStore,
	/// The store as the run left it, before the snapshot wrote anything.
	live:   MemStore,
	out:    String,
	err:    String,
	/// The process' engine (its unit cache).
	engine: Arc<Engine>,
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
	let id = shell.submit(Script::command(src.as_bytes().to_vec()));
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
	Ran { store, live, out, err, engine }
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

/// Function `name`'s unit id.
fn unit_of(store: &MemStore, name: &str) -> UnitId {
	match record(store, name) {
		Record::Func { unit, .. } => unit,
		other => panic!("{name} is not a function: {other:?}"),
	}
}

/// Give function `f` of `store` the canonical text `text`, its record
/// otherwise as it is.
fn set_text(store: &mut MemStore, text: &str) {
	let Record::Func { mode, sticky, unit, attrs, file, .. } = record(store, "f") else {
		panic!("f is not a function");
	};
	let source = BString::from(text).into();
	let rec = Record::Func { mode, sticky, source, unit, attrs, file };
	store
		.apply(Change::Put(Key::Func(BStr::new("f")), rec))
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

/// A store that writes through to `inner`, logs the unit blobs written,
/// and fails the first unit blob write while `fail` is set.
struct Logged<'a> {
	inner: &'a mut MemStore,
	units: Vec<UnitId>,
	fail:  bool,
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

/// The body is lowered again once, in the first call: it keeps the id its
/// text gives it, the record names that id from then on, and its blob,
/// with this engine's version, is written at once (before any snapshot).
/// The second call writes nothing, the older id is never in the engine,
/// and the next process serves the new blob (a change to the record's text
/// after that is not seen).
#[test]
fn a_body_is_lowered_again_once() {
	let (mut store, older_id) = older_store(NEW, stale);
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut logged = Logged { inner: &mut store, units: Vec::new(), fail: false };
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
	let id = unit_of(&store, "f");
	assert_ne!(id, older_id, "the record names the body lowered again");
	assert_eq!(writes, [vec![id], vec![]], "the body is written in the first call alone");
	assert!(engine.cached(&older_id).is_none(), "the older id is never in the engine");
	let blob = store
		.get_blob(BlobSlot::Unit(id))
		.unwrap()
		.expect("the blob");
	assert!(blob.starts_with(&stamped(IR_VERSION, &[])), "the blob has this IR version");
	set_text(&mut store, "f () \n{ \n    echo changed\n}");
	let ran = older(store, "f");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("new\n", ""));
}

/// One engine serves two stores that hold `f` under one unit id: one whose
/// blob names no version (written by an engine of this IR before blobs
/// named it), one this engine wrote. Lowering `f` again for the first never
/// changes what the second runs: it keeps the definition's lines, whichever
/// store runs first.
#[test]
fn a_body_lowered_again_is_never_another_stores_body() {
	let own = bash(LINES).store;
	let mut unversioned = own.clone();
	unversioned_blob(&mut unversioned);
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
		let ran = if own_first {
			let ran = run(&own);
			run(&unversioned);
			ran
		} else {
			run(&unversioned);
			run(&own)
		};
		assert_eq!(
			(ran.out.as_str(), ran.err.as_str()),
			("f 3 bash\nline 4\n", ""),
			"own store first: {own_first}"
		);
	}
}

/// [`unversion`] of `f`'s body in `store`.
fn unversioned_blob(store: &mut MemStore) {
	let id = unit_of(store, "f");
	unversion(store, id);
}

/// A bash function that uses extended globs is lowered again from its text
/// with them, whatever `extglob` is at the call.
#[test]
fn a_body_lowered_again_keeps_its_extended_globs() {
	let src = "shopt -s extglob; f() { case $1 in @(a|b)) echo ab;; *) echo other;; esac; }";
	let ran = with_blob(src, stale, "shopt -u extglob; f a; f c");
	assert_eq!((ran.out.as_str(), ran.err.as_str()), ("ab\nother\n", ""));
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
	set_text(&mut store, "f () \n{ \n    echo (\n}");
	let blob = store.blob(BlobSlot::Unit(id)).expect("the blob").to_vec();
	let ran = older(store, "f; echo $?");
	assert_eq!(
		(ran.out.as_str(), ran.err.as_str()),
		("1\n", "bash: f: lost across a snapshot restore\n")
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
	let mut logged = Logged { inner: &mut store, units: Vec::new(), fail: false };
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

/// The head of a frames blob, as `frames.rs`' `Header` is written.
#[derive(serde::Serialize, serde::Deserialize)]
struct FramesHead {
	magic:  [u8; 4],
	ir:     u32,
	frames: u32,
	build:  [u8; 32],
	runs:   Vec<RunId>,
}

/// The frames layout of the engine before unit blobs named their IR
/// version (the release-4 cut's).
const UNVERSIONED_FRAMES: u32 = 50;

/// Frames of the engine before unit blobs named their version (its layout
/// number and the build id it makes) are refused as another build's, so
/// the host restores that store from its records alone: read as this
/// build's, they would load that engine's unit blobs, which this one
/// refuses.
#[test]
fn frames_of_the_engine_before_unit_versions_are_another_builds() {
	let mut store = bash(NEW).store;
	let frames = store.get_blob(BlobSlot::Frames).unwrap().expect("frames");
	let (mut head, body) = postcard::take_from_bytes::<FramesHead>(&frames).expect("the head");
	let mut build = blake3::Hasher::new();
	build.update(env!("CARGO_PKG_VERSION").as_bytes());
	build.update(&IR_VERSION.to_le_bytes());
	build.update(&UNVERSIONED_FRAMES.to_le_bytes());
	head.frames = UNVERSIONED_FRAMES;
	head.build = *build.finalize().as_bytes();
	let mut older = postcard::to_stdvec(&head).unwrap();
	older.extend_from_slice(body);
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
		"{err:?}"
	);
}
