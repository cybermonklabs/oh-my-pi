//! N-API surface for the Rust edit engine (`omp_edit`).
//!
//! # Overview
//! One [`EditSession`] per edit tool call: the agent loop feeds raw streamed
//! argument fragments through [`EditSession::push`], a background pump
//! computes per-file diff previews off the JS thread and delivers them via
//! the `onPreview` callback, and [`EditSession::apply`] stages the finished
//! edit in memory and writes every file through the host-owned `writer`
//! callback (LSP writethrough / ACP bridge stay in TypeScript). Internal URL
//! targets the engine misses resolve through the host `resolveUrl` callback,
//! awaited without blocking a thread; previews and apply rerun on the answers.
//! Apply never reuses a preview's answers: it asks again for every URL target
//! the finished payload names, in one pass, before staging.
//!
//! Missing-path recovery follows the same pattern. The engine never walks: a
//! must-exist path absent on disk is recorded as a miss, the async layer
//! searches the working tree for its unique trailing-suffix match
//! (`recover_one`, under a timeout), feeds the answer back into the session,
//! and reruns the pass.
//!
//! [`EditStore`] holds the session-wide snapshot/clipboard/no-op state that
//! read-side tools populate. The remaining exports are pure helpers used by
//! the TypeScript tool shell (matcher projection, prompts, hashline display
//! formatting, notebook decoding).

use std::{
	collections::HashSet,
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
	time::Duration,
};

use async_trait::async_trait;
use napi::{
	Env, Status,
	bindgen_prelude::{Promise, PromiseRaw, Result, Unknown},
	threadsafe_function::{ThreadsafeFunction, UnknownReturnValue},
};
use napi_derive::napi;
use omp_edit::{
	EditError, EditMode, EditResult, Location, PathPolicy, Resolved, Session, UrlAnswer,
	diff_string::{BlockContextSource, LineDiff, generate_diff_string},
	modes::{hashline, sloppy},
	path_policy::{RecoveryGlob, canonical_key},
	session::{
		ApplyOutcome, ApplyRequest, EditWriter, PreviewBatch, SessionConfig, WriteRequest,
		WriteResponse,
	},
	store,
	stream_json::snapshot_from_text,
	text::normalize_to_lf,
};
use omp_xfs::{
	Fs,
	walk::{self, Action, Options},
};

use crate::{
	memory::{self, Settled, native_work},
	task,
};

fn parse_mode(mode: &str) -> Result<EditMode> {
	EditMode::parse(mode)
		.ok_or_else(|| napi::Error::from_reason(format!("Unknown edit mode: {mode}")))
}

fn reason(err: impl std::fmt::Display) -> napi::Error {
	napi::Error::from_reason(err.to_string())
}

// ═══════════════════════════════════════════════════════════════════════════
// Policy and result objects
// ═══════════════════════════════════════════════════════════════════════════

/// Session-wide policy; TypeScript builds it once per tool call.
#[napi(object)]
pub struct EditPolicy {
	pub cwd:                  String,
	/// `replace` | `patch` | `apply_patch` | `hashline` | `sloppy`.
	pub mode:                 String,
	pub allow_fuzzy:          bool,
	pub fuzzy_threshold:      f64,
	pub enforce_seen_lines:   bool,
	/// Narrowest per-line display cap any tool applies, in UTF-8 bytes (0: no
	/// tool cuts lines). Without recorded read provenance, hashline anchors on
	/// longer lines are rejected.
	pub max_columns:          u32,
	pub block_auto_generated: bool,
	pub plan_active:          bool,
	/// Registered internal URL schemes (router spec keys).
	pub url_schemes:          Vec<String>,
	/// The `urlSchemes` whose single-slash `scheme:/x` spelling aliases
	/// `scheme://x` (spec `singleSlashAlias`).
	pub url_alias_schemes:    Vec<String>,
	/// Plain-path roots writable in plan mode.
	pub plan_writable_roots:  Vec<String>,
	pub home_dir:             String,
	/// The payload is a verbatim custom-format string, not JSON.
	pub raw_input:            bool,
}

impl EditPolicy {
	fn into_config(self) -> Result<SessionConfig> {
		Ok(SessionConfig {
			mode:               parse_mode(&self.mode)?,
			policy:             PathPolicy {
				cwd:                  PathBuf::from(self.cwd),
				home_dir:             PathBuf::from(self.home_dir),
				url_schemes:          self.url_schemes,
				url_alias_schemes:    self.url_alias_schemes,
				plan_writable_roots:  self
					.plan_writable_roots
					.into_iter()
					.map(PathBuf::from)
					.collect(),
				plan_active:          self.plan_active,
				block_auto_generated: self.block_auto_generated,
			},
			allow_fuzzy:        self.allow_fuzzy,
			fuzzy_threshold:    self.fuzzy_threshold,
			enforce_seen_lines: self.enforce_seen_lines,
			max_columns:        self.max_columns as usize,
			raw_input:          self.raw_input,
		})
	}
}

/// Host answer for one internal URL (`resolveUrl`).
#[napi(object)]
pub struct EditUrlResolution {
	/// Absolute backing file; null when no local file backs the URL.
	pub path:          Option<String>,
	/// Model-facing refusal (read-only, disabled…); wins over `path`.
	pub error:         Option<String>,
	/// Writable while plan mode is active (sandbox-scoped scheme).
	pub plan_writable: bool,
}

/// One file's streamed diff preview.
#[napi(object)]
pub struct EditFilePreview {
	/// Display path as authored (after suffix recovery).
	pub path:               String,
	/// Numbered unified diff; mutually exclusive with `error`.
	pub diff:               Option<String>,
	pub first_changed_line: Option<u32>,
	/// Model-facing error text.
	pub error:              Option<String>,
	/// `create` | `update` | `delete`.
	pub op:                 Option<String>,
	pub rename:             Option<String>,
}

/// A batch of previews for one session generation.
#[napi(object)]
pub struct EditPreviewBatch {
	/// Monotonically increasing per session.
	pub generation: u32,
	/// False for the final untrimmed pass after `finish()`.
	pub streaming:  bool,
	pub files:      Vec<EditFilePreview>,
}

impl From<PreviewBatch> for EditPreviewBatch {
	fn from(batch: PreviewBatch) -> Self {
		Self {
			generation: batch.generation,
			streaming:  batch.streaming,
			files:      batch
				.files
				.into_iter()
				.map(|file| EditFilePreview {
					path:               file.display,
					diff:               file.diff,
					first_changed_line: file.first_changed_line,
					error:              file.error,
					op:                 file.op.map(|op| op.as_str().to_owned()),
					rename:             file.rename,
				})
				.collect(),
		}
	}
}

/// Host write request; the host owns the bytes.
#[napi(object)]
pub struct EditWriteRequest {
	/// Absolute path.
	pub path:         String,
	pub display_path: String,
	/// `create` | `update` | `delete` | `move`.
	pub op:           String,
	/// Absolute destination for `move` (write `content` there, delete `path`).
	pub move_to:      Option<String>,
	/// Final bytes as text; null for `delete`.
	pub content:      Option<String>,
	/// Last write of this call and the LSP batch requested a flush.
	pub flush_lsp:    bool,
	pub lsp_batch_id: Option<String>,
}

/// Host write response.
#[napi(object)]
pub struct EditWriteResponse {
	/// Text actually persisted (a bridge may reformat); empty for deletes.
	pub written:          String,
	/// `FileDiagnosticsResult` serialized by the host; opaque here.
	pub diagnostics_json: Option<String>,
	/// The host did not begin this write because the call was cancelled, and
	/// touched nothing; `apply` then reports the call as cancelled.
	pub cancelled:        Option<bool>,
}

/// Apply-time knobs.
#[napi(object, object_to_js = false)]
pub struct EditApplyRequest<'env> {
	pub lsp_batch_id: Option<String>,
	pub lsp_flush:    bool,
	/// Abort signal of the tool call. Once it fires, `apply` hands no further
	/// write to the host writer, and a call stopped that way ends as
	/// `cancelled`, naming what the call's earlier writes changed. `apply` does
	/// not interrupt a write the host has already begun, and the call ends as
	/// that write's result: if the host fails it, `write_failed` with the
	/// host's error, naming no earlier file; if it succeeds, it is named by the
	/// cancel at the next write, or, as the call's last write, the call
	/// succeeds. A write handed over just before the abort can still reach the
	/// writer after it: a writer that must start nothing after the abort checks
	/// its own signal first and returns `cancelled: true`.
	pub signal:       Option<Unknown<'env>>,
}

/// One file's apply outcome.
#[napi(object)]
pub struct EditFileOutcome {
	/// Absolute path.
	pub path:               String,
	pub display_path:       String,
	/// `create` | `update` | `delete`.
	pub op:                 String,
	pub move_to:            Option<String>,
	pub diff:               String,
	pub first_changed_line: Option<u32>,
	pub old_text:           Option<String>,
	pub new_text:           Option<String>,
	pub snapshots_pruned:   bool,
	pub diagnostics_json:   Option<String>,
	/// Engine warnings (already rendered into `text`).
	pub warnings:           Vec<String>,
	/// Model-facing text for this file.
	pub text:               String,
	/// The file parsed before the edit and no longer does.
	pub parse_regressed:    bool,
	/// Operations rejected while the payload's others applied.
	pub rejection:          Option<String>,
}

/// Whole-call apply outcome. `is_error` carries the model-facing failure in
/// `text` with no files, and `error_kind` its class (`EditError::kind`).
#[napi(object)]
pub struct EditApplyOutcome {
	pub text:       String,
	pub files:      Vec<EditFileOutcome>,
	pub is_error:   bool,
	pub error_kind: Option<String>,
}

// ═══════════════════════════════════════════════════════════════════════════
// Store
// ═══════════════════════════════════════════════════════════════════════════

fn store_key(path: &str) -> Location {
	Location::Disk(canonical_key(Path::new(path)))
}

/// A file snapshot recorded from disk, and the file as its read left it.
#[napi(object)]
pub struct RecordedFile {
	/// 4-hex tag of the recorded text.
	pub tag:   String,
	/// `dev:ino:size:mtimeNs:ctimeNs` after the read; null where the platform
	/// reports no file identity.
	pub stamp: Option<String>,
}

/// Every store JS made in this process, on any thread: worker threads load
/// this same library, so one thread's count covers the stores of all. Weak
/// handles: the list never keeps a store alive.
static LIVE_STORES: parking_lot::Mutex<LiveStores> =
	parking_lot::Mutex::new(LiveStores { stores: Vec::new(), prune_at: LIVE_STORES_MIN_PRUNE });

/// Length at which [`LiveStores::add`] first drops the handles of dropped
/// stores.
const LIVE_STORES_MIN_PRUNE: usize = 64;

struct LiveStores {
	stores:   Vec<omp_edit::WeakEditStore>,
	/// The list drops dead handles when it reaches this length, then sets it
	/// to twice what is left (64 at least): sampled or not, it holds at most
	/// twice the stores live at its last pruning.
	prune_at: usize,
}

impl LiveStores {
	fn add(&mut self, store: omp_edit::WeakEditStore) {
		if self.stores.len() >= self.prune_at {
			self.stores.retain(omp_edit::WeakEditStore::is_live);
			self.prune_at = (self.stores.len() * 2).max(LIVE_STORES_MIN_PRUNE);
		}
		self.stores.push(store);
	}
}

/// Session-scoped snapshots, clipboard registers, and the no-op loop guard.
#[napi]
#[derive(Default)]
pub struct EditStore {
	inner: omp_edit::EditStore,
}

#[napi]
impl EditStore {
	#[napi(constructor)]
	pub fn new() -> Self {
		let store = Self::default();
		LIVE_STORES.lock().add(store.inner.downgrade());
		store
	}

	/// Bytes every live store made in this process retains, each as
	/// `retainedBytes` counts it, whatever thread made it.
	#[napi]
	pub fn process_retained_bytes() -> f64 {
		let mut live = LIVE_STORES.lock();
		let mut total = 0usize;
		live.stores.retain(|store| match store.retained_bytes() {
			Some(bytes) => {
				total += bytes;
				true
			},
			None => false,
		});
		total as f64
	}

	/// Record `text` (any line endings) as the current snapshot of
	/// `absolutePath` and return its 4-hex tag.
	#[napi]
	pub fn record_snapshot(
		&self,
		absolute_path: String,
		text: String,
		seen_lines: Option<Vec<u32>>,
	) -> String {
		let key = store_key(&absolute_path);
		let (_, body) = omp_edit::text::strip_bom(&text);
		self
			.inner
			.record(&key, &normalize_to_lf(body), seen_lines.as_deref())
	}

	/// Read `absolutePath` from disk and record it; null when the file is
	/// unreadable or larger than 64 MiB, or the store is closed. Past 4 MiB
	/// only the tag is returned: no snapshot is retained.
	#[napi]
	pub fn record_snapshot_file(
		&self,
		absolute_path: String,
		seen_lines: Option<Vec<u32>>,
	) -> Option<String> {
		self
			.inner
			.record_file(Path::new(&absolute_path), seen_lines.as_deref())
	}

	/// [`Self::record_snapshot_file`] that also returns the file as the read
	/// left it (`dev:ino:size:mtimeNs:ctimeNs`, grep's match `stamp` form; null
	/// where the platform reports no file identity). Null when the file is
	/// unreadable or larger than 64 MiB, or the store is closed; past 4 MiB
	/// only the tag is recorded.
	#[napi]
	pub fn record_snapshot_file_with_stamp(&self, absolute_path: String) -> Option<RecordedFile> {
		let (tag, version) = self
			.inner
			.record_file_versioned(Path::new(&absolute_path), None)?;
		Some(RecordedFile { tag, stamp: version.as_ref().map(crate::grep::file_version_stamp) })
	}

	/// Merge displayed lines into the snapshot tagged `tag`.
	#[napi]
	pub fn record_seen_lines(&self, absolute_path: String, tag: String, lines: Vec<u32>) {
		self
			.inner
			.record_seen_lines(&store_key(&absolute_path), &tag, &lines);
	}

	/// Merge the lines a hashline-formatted `body` displays into the
	/// snapshot tagged `tag`.
	#[napi]
	pub fn record_seen_lines_from_body(&self, absolute_path: String, tag: String, body: String) {
		let lines = store::seen_lines_from_body(&body);
		if !lines.is_empty() {
			self
				.inner
				.record_seen_lines(&store_key(&absolute_path), &tag, &lines);
		}
	}

	/// Latest recorded text for `absolutePath`.
	#[napi]
	pub fn head_text(&self, absolute_path: String) -> Option<String> {
		self
			.inner
			.head(&store_key(&absolute_path))
			.map(|s| s.text.to_string())
	}

	/// Latest recorded tag for `absolutePath`.
	#[napi]
	pub fn head_hash(&self, absolute_path: String) -> Option<String> {
		self.inner.head_hash(&store_key(&absolute_path))
	}

	/// Recorded text of `absolutePath` tagged `hash`.
	#[napi]
	pub fn by_hash_text(&self, absolute_path: String, hash: String) -> Option<String> {
		self
			.inner
			.by_hash(&store_key(&absolute_path), &hash)
			.map(|s| s.text.to_string())
	}

	/// Displayed lines recorded for the snapshot tagged `hash`; null when no
	/// provenance was recorded.
	#[napi]
	pub fn seen_lines(&self, absolute_path: String, hash: String) -> Option<Vec<u32>> {
		self
			.inner
			.by_hash(&store_key(&absolute_path), &hash)
			.and_then(|s| s.seen_lines.map(|set| set.iter().copied().collect()))
	}

	#[napi]
	pub fn invalidate(&self, absolute_path: String) {
		self.inner.invalidate(&store_key(&absolute_path));
	}

	#[napi]
	pub fn relocate(&self, from: String, to: String) {
		self.inner.relocate(&store_key(&from), &store_key(&to));
	}

	#[napi]
	pub fn clear(&self) {
		self.inner.clear();
	}

	/// Estimated bytes the store's snapshots retain, with the displayed lines
	/// recorded on them: the figure its byte ceiling bounds. The displayed-line
	/// ranges kept for evicted snapshots are outside it. Zero once closed.
	#[napi]
	pub fn retained_bytes(&self) -> f64 {
		self.inner.retained_bytes() as f64
	}

	/// Empty the store and drop every later write: its owner released it.
	#[napi]
	pub fn close(&self) {
		self.inner.close();
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Session
// ═══════════════════════════════════════════════════════════════════════════

type PreviewCallback = ThreadsafeFunction<EditPreviewBatch, UnknownReturnValue>;
type WriterCallback = ThreadsafeFunction<EditWriteRequest, Promise<EditWriteResponse>>;

/// Weak so an open session never keeps the event loop alive: every call
/// happens while the pump's preview callback or `apply`'s pending promise
/// holds it. The host still roots the JS function for as long as this exists,
/// so the session drops it once closed or applied (`Shared::release_resolver`).
type ResolverCallback =
	ThreadsafeFunction<String, Promise<EditUrlResolution>, String, Status, true, true>;

/// Argument mutations queued on the JS thread and drained into the session
/// under its lock, preserving arrival order without ever blocking JS.
enum ArgOp {
	Push(String),
	SetArgs(String),
	Finish,
}

/// Longest a missing-path recovery searches the working tree.
const RECOVERY_TIMEOUT: Duration = Duration::from_secs(5);

/// One preview computation: the batch plus what it missed.
struct Pass {
	batch: PreviewBatch,
	/// Internal URLs without a host answer.
	urls:  Vec<String>,
	/// Missing authored paths without a recovery answer.
	paths: Vec<String>,
}

struct Shared {
	session:     Arc<napi::tokio::sync::Mutex<Session>>,
	/// Working directory missing paths are recovered under.
	cwd:         PathBuf,
	queue:       parking_lot::Mutex<Vec<ArgOp>>,
	/// Stops the preview pump; set by both `close` and `apply`.
	closed:      AtomicBool,
	/// Set by `apply` before it waits for the lock. A preview pass that
	/// observes `closed` must then leave the session alone: it holds the
	/// arguments the pass already drained, and `apply` releases it itself.
	applying:    AtomicBool,
	wake:        flume::Sender<()>,
	/// Host internal-URL resolver; without one, misses surface as errors.
	/// Taken when the session ends: the JS function it roots captures the
	/// caller's tool and session, which must not wait for this wrapper's
	/// finalizer (the function itself reaches the wrapper).
	resolve_url: parking_lot::Mutex<Option<Arc<ResolverCallback>>>,
}

impl Shared {
	fn enqueue(&self, op: ArgOp) {
		self.queue.lock().push(op);
		let _ = self.wake.try_send(());
	}

	/// The resolver while the session is live; a pass keeps its clone for its
	/// own duration.
	fn resolver(&self) -> Option<Arc<ResolverCallback>> {
		self.resolve_url.lock().clone()
	}

	/// Stop rooting the host's resolver function. Passes already running
	/// finish with their clone.
	fn release_resolver(&self) {
		let resolver = self.resolve_url.lock().take();
		drop(resolver);
	}

	/// Drop the session's cached file reads, URL answers, and argument buffer
	/// once it is closed, so they do not wait for the JS GC to finalize the
	/// wrapper (nothing reports this native memory to the GC). A closed session
	/// is never previewed or applied again, so a fresh one is equivalent.
	fn release(session: &mut Session) {
		*session = Session::new(session.config().clone(), session.store().clone());
		memory::released();
	}

	/// `true` when the pump must stop. Releases the session's buffers only
	/// when `close` ended it, never while `apply` is about to consume them.
	fn stop_previewing(&self, session: &mut Session) -> bool {
		if !self.closed.load(Ordering::Acquire) {
			return false;
		}
		if !self.applying.load(Ordering::Acquire) {
			Self::release(session);
		}
		true
	}

	/// Stop previews ahead of `apply`, which takes over the session until the
	/// returned claim drops.
	fn begin_apply(self: &Arc<Self>) -> ApplyClaim {
		self.applying.store(true, Ordering::Release);
		self.closed.store(true, Ordering::Release);
		let _ = self.wake.try_send(());
		ApplyClaim { shared: Arc::clone(self) }
	}

	/// The pump's last step: a session that closed while the pump held its lock
	/// (so `close()` or a dropped claim could not take it) is released here,
	/// unless an apply owns it.
	async fn release_after_pump(&self) {
		if !self.closed.load(Ordering::Acquire) || self.applying.load(Ordering::Acquire) {
			return;
		}
		let mut session = self.session.lock().await;
		if !self.applying.load(Ordering::Acquire) {
			self.queue.lock().clear();
			Self::release(&mut session);
		}
	}

	/// End the session: stop previews, and release the resolver and buffers
	/// unless an apply owns them (its claim releases them when it drops). A
	/// busy lock otherwise belongs to a preview pass, which releases on its way
	/// out once it observes `closed`.
	fn close(&self) {
		self.closed.store(true, Ordering::Release);
		let _ = self.wake.try_send(());
		if self.applying.load(Ordering::Acquire) {
			return;
		}
		self.release_resolver();
		if let Ok(mut session) = self.session.try_lock() {
			self.queue.lock().clear();
			Self::release(&mut session);
		}
	}

	/// One preview computation under the session lock (blocking pool): the
	/// batch plus the URLs and paths it missed, or `None` when nothing is
	/// pending or the session closed meanwhile.
	fn preview_pass(&self, session: &mut Session) -> Option<Pass> {
		self.drain_into(session);
		if !session.preview_pending() {
			return None;
		}
		let batch = session.preview();
		if self.stop_previewing(session) {
			return None;
		}
		Some(Pass { batch, urls: session.take_unresolved(), paths: session.take_recovery_misses() })
	}

	/// Apply every queued mutation to the locked session.
	fn drain_into(&self, session: &mut Session) {
		let ops = std::mem::take(&mut *self.queue.lock());
		for op in ops {
			match op {
				ArgOp::Push(delta) => session.push(&delta),
				ArgOp::SetArgs(json) => session.set_args_json(&json),
				ArgOp::Finish => session.finish(),
			}
		}
	}
}

/// What `apply` owns from `begin_apply` on: the session's arguments and the
/// host's resolver. Dropped however the apply ends (an outcome, a panic in the
/// worker, or a worker that never started), it stops rooting the resolver and
/// drops the buffers. A preview pass that holds the lock at that moment sees
/// the session unclaimed and the pump releases it on its way out.
struct ApplyClaim {
	shared: Arc<Shared>,
}

impl Drop for ApplyClaim {
	fn drop(&mut self) {
		self.shared.release_resolver();
		self.shared.queue.lock().clear();
		self.shared.applying.store(false, Ordering::Release);
		if let Ok(mut session) = self.shared.session.try_lock() {
			Shared::release(&mut session);
		}
	}
}

/// Bridges the host writer callback into the engine's writer trait.
struct TsfnWriter {
	tsfn:   WriterCallback,
	/// The call's abort signal: no write is handed to the host once it fired.
	cancel: task::CancelToken,
}

#[async_trait]
impl EditWriter for TsfnWriter {
	async fn write(&self, request: WriteRequest) -> EditResult<WriteResponse> {
		if self.cancel.aborted() {
			return Err(EditError::Cancelled { written: Vec::new() });
		}
		let op = if request.move_to.is_some() {
			"move"
		} else {
			request.op.as_str()
		};
		let payload = EditWriteRequest {
			path:         request.absolute.to_string_lossy().into_owned(),
			display_path: request.display,
			op:           op.to_owned(),
			move_to:      request.move_to.map(|p| p.to_string_lossy().into_owned()),
			content:      request.content,
			flush_lsp:    request.flush_lsp,
			lsp_batch_id: request.lsp_batch_id,
		};
		// Between the check above and the host running the write, the JS thread
		// can abort the signal; only the host can see that, so a host that must
		// start nothing after the abort checks its own signal (EditTool's writer
		// does). A write the host has begun is awaited to its end, never
		// dropped: only the host knows whether its bytes landed.
		let promise = self
			.tsfn
			.call_async(Ok(payload))
			.await
			.map_err(|err| EditError::Writer(err.reason))?;
		let response = promise.await.map_err(|err| EditError::Writer(err.reason))?;
		if response.cancelled == Some(true) {
			return Err(EditError::Cancelled { written: Vec::new() });
		}
		Ok(WriteResponse {
			written:          response.written,
			diagnostics_json: response.diagnostics_json,
		})
	}
}

/// `work`'s output, or `None` once the call's abort signal fired first. The
/// abort is set from the JS thread, so it is seen even after this future
/// was not polled for a while. Dropping `work` stops it here.
async fn unless_cancelled<T>(
	cancel: &task::CancelToken,
	work: impl Future<Output = T>,
) -> Option<T> {
	if cancel.aborted() {
		return None;
	}
	tokio::select! {
		biased;
		_ = cancel.wait() => None,
		output = work => Some(output),
	}
}

/// One host round trip for `url`, awaited on the async side (never blocking
/// a thread on JS). A resolver or promise failure becomes a refusal carrying
/// the failure message.
async fn resolve_one(resolver: &ResolverCallback, url: &str) -> UrlAnswer {
	let answer = match resolver.call_async(Ok(url.to_owned())).await {
		Ok(promise) => promise.await,
		Err(err) => Err(err),
	};
	match answer {
		Ok(answer) => UrlAnswer::from_host(
			url,
			answer.path.map(PathBuf::from),
			answer.error,
			answer.plan_writable,
		),
		Err(err) => UrlAnswer::Refused(err.reason),
	}
}

/// The single file or directory below `cwd` whose path ends with the missing
/// `authored` path (hidden entries included, ignore files honoured, `.git`
/// pruned). `None` when there is no match, more than one, or the search
/// outlives [`RECOVERY_TIMEOUT`]; the walk stops at the second match.
async fn recover_one(cwd: &Path, authored: &str) -> Option<Resolved> {
	let glob = RecoveryGlob::new(authored)?;
	let matches = Arc::new(AtomicUsize::new(0));
	let seen = Arc::clone(&matches);
	let root = cwd.to_path_buf();
	// Dropping this future stops the walk here, in the caller's frame: an
	// abort of the spawned task lands only when a filesystem worker next polls
	// it, and the walker reads this flag even inside wholly ignored directories
	// the visitor never sees.
	let stop = walk::Stop::new();
	let _stop_on_drop = stop.clone().on_drop();
	// Off the host scheduler: the walker's directory tasks block in
	// `getdents64`/`statx`, and on the host pool they would starve every other
	// native call for as long as the walk lasts.
	let search = crate::task::on_filesystem_runtime("edit.recover", async move {
		let opts = Options {
			hidden: true,
			gitignore: true,
			skip_git: true,
			stop: Some(stop),
			..Options::default()
		};
		let fs = Fs::Native;
		walk::collect(&fs, &root, &opts, false, move |_, entry| {
			if !glob.matches(entry.path, entry.name(), entry.file_type) {
				return Action::Skip;
			}
			if seen.fetch_add(1, Ordering::AcqRel) == 0 {
				Action::Continue
			} else {
				Action::Stop
			}
		})
		.await
	});
	// The deadline stays on the caller's runtime, which is free to fire it;
	// dropping the timed-out future stops the walk.
	let found = tokio::time::timeout(RECOVERY_TIMEOUT, search)
		.await
		.ok()??
		.ok()?;
	if matches.load(Ordering::Acquire) != 1 {
		return None;
	}
	let display = found.iter().next()?.path_lossy().into_owned();
	Some(Resolved { location: cwd.join(&display).into(), display })
}

/// [`recover_one`] for every path, paired with its answer.
async fn recover_all(cwd: &Path, paths: Vec<String>) -> Vec<(String, Option<Resolved>)> {
	let mut answers = Vec::with_capacity(paths.len());
	for authored in paths {
		let answer = recover_one(cwd, &authored).await;
		answers.push((authored, answer));
	}
	answers
}

/// Resolve the URLs `session` missed that `resolved` has not answered yet
/// and feed the answers back. `true` when anything new was provided, so a
/// retry can make progress; a URL that misses again after its answer never
/// triggers another round trip.
async fn resolve_misses(
	session: &mut Session,
	resolver: &ResolverCallback,
	resolved: &mut HashSet<String>,
) -> bool {
	let mut misses = session.take_unresolved();
	misses.retain(|url| resolved.insert(url.clone()));
	let progressed = !misses.is_empty();
	for url in misses {
		let resolution = resolve_one(resolver, &url).await;
		session.provide(url, resolution);
	}
	progressed
}

/// One edit tool call's streaming session.
#[napi]
pub struct EditSession {
	shared: Arc<Shared>,
}

#[napi]
impl EditSession {
	/// Open a session. `onPreview` (optional) receives every settled preview
	/// batch; batches are delivered one at a time, in generation order.
	/// `resolveUrl` (optional) maps an internal URL target to its backing
	/// file; without it such targets fail as unresolved.
	#[napi(constructor)]
	pub fn new(
		store: &EditStore,
		policy: EditPolicy,
		#[napi(ts_arg_type = "((error: Error | null, batch: EditPreviewBatch) => void) | \
		                      undefined | null")]
		on_preview: Option<PreviewCallback>,
		#[napi(ts_arg_type = "((error: Error | null, url: string) => Promise<EditUrlResolution>) \
		                      | undefined | null")]
		resolve_url: Option<ResolverCallback>,
	) -> Result<Self> {
		let config = policy.into_config()?;
		let (wake, rx) = flume::bounded::<()>(1);
		let cwd = config.policy.cwd.clone();
		let shared = Arc::new(Shared {
			session: Arc::new(napi::tokio::sync::Mutex::new(Session::new(
				config,
				store.inner.clone(),
			))),
			cwd,
			queue: parking_lot::Mutex::new(Vec::new()),
			closed: AtomicBool::new(false),
			applying: AtomicBool::new(false),
			wake,
			resolve_url: parking_lot::Mutex::new(resolve_url.map(Arc::new)),
		});
		if let Some(on_preview) = on_preview {
			napi::bindgen_prelude::spawn(preview_pump(Arc::clone(&shared), rx, on_preview));
		}
		Ok(Self { shared })
	}

	/// Append a raw streamed argument fragment.
	#[napi]
	pub fn push(&self, delta: String) {
		self.shared.enqueue(ArgOp::Push(delta));
	}

	/// Replace the buffer with the complete argument JSON (no-delta path).
	#[napi]
	pub fn set_args_json(&self, args_json: String) {
		self.shared.enqueue(ArgOp::SetArgs(args_json));
	}

	/// Arguments are complete; triggers the final untrimmed preview.
	#[napi]
	pub fn finish(&self) {
		self.shared.enqueue(ArgOp::Finish);
	}

	/// Stage and apply the finished edit through `writer`. Never rejects for
	/// engine failures: those come back as `isError` outcomes carrying the
	/// model-facing message. Once `request.signal` fires, no further write is
	/// handed to `writer`, and a call stopped that way ends as `cancelled`,
	/// naming what the call's earlier writes changed. `apply` does not
	/// interrupt a write already handed over (see `EditApplyRequest.signal` for
	/// how it ends the call, and for what a writer must check itself).
	#[napi]
	pub fn apply<'env>(
		&self,
		env: &'env Env,
		request: EditApplyRequest<'env>,
		#[napi(ts_arg_type = "(error: Error | null, request: EditWriteRequest) => \
		                      Promise<EditWriteResponse>")]
		writer: WriterCallback,
	) -> Result<PromiseRaw<'env, EditApplyOutcome>> {
		let cancel = task::CancelToken::new(None, request.signal);
		let request =
			ApplyRequest { lsp_batch_id: request.lsp_batch_id, lsp_flush: request.lsp_flush };
<<<<<<< HEAD
		// Apply never reuses preview-time answers (resolved before approval,
		// without this call's abort signal): every URL target the payload names
		// is asked again, in one pass, before the first stage.
		let mut resolved = HashSet::new();
		let resolver = shared.resolver();
		if let Some(resolver) = &resolver {
			for url in session.begin_apply_url_targets() {
				let resolution = resolve_one(resolver, &url).await;
				resolved.insert(url.clone());
				session.provide(url, resolution);
			}
		}
		// Missing paths are answered before staging for real, so no write is
		// ever retried. Misses the payload projection did not predict surface
		// before the first write, so a retry is safe; each one follows a newly
		// resolved URL or recovered path, bounding attempts by distinct URLs and
		// paths + 1.
		let mut recovered = HashSet::new();
		let outcome = loop {
			let mut missing = session.apply_recovery_misses();
			missing.retain(|authored| recovered.insert(authored.clone()));
			if !missing.is_empty() {
				for (authored, answer) in recover_all(&shared.cwd, missing).await {
					session.provide_recovery(authored, answer);
				}
				continue;
			}
			let outcome = session.apply(request.clone(), &writer).await;
			if matches!(outcome, Err(EditError::UnresolvedUrl(_)))
				&& let Some(resolver) = &resolver
				&& resolve_misses(&mut session, resolver, &mut resolved).await
			{
				continue;
			}
			break outcome;
		};
		Shared::release(&mut session);
		drop(session);
		drop(resolver);
		shared.release_resolver();
		Ok(match outcome {
			Ok(outcome) => EditApplyOutcome {
				text:       outcome.text,
				files:      outcome
					.files
					.into_iter()
					.map(|file| EditFileOutcome {
						path:               file.absolute.to_string_lossy().into_owned(),
						display_path:       file.display,
						op:                 file.op.as_str().to_owned(),
						move_to:            file.move_to.map(|p| p.to_string_lossy().into_owned()),
						diff:               file.diff,
						first_changed_line: file.first_changed_line,
						old_text:           file.old_text,
						new_text:           file.new_text,
						snapshots_pruned:   file.snapshots_pruned,
						diagnostics_json:   file.diagnostics_json,
						warnings:           file.warnings,
						text:               file.text,
						parse_regressed:    file.parse_regressed,
						rejection:          file.rejection,
					})
					.collect(),
				is_error:   false,
				error_kind: None,
			},
			Err(err) => EditApplyOutcome {
				error_kind: Some(err.kind().to_owned()),
				text:       err.to_string(),
				files:      Vec::new(),
				is_error:   true,
			},
||||||| 571236a1085b
		// Apply never reuses preview-time answers (resolved before approval,
		// without this call's abort signal): every URL target the payload names
		// is asked again, in one pass, before the first stage.
		let mut resolved = HashSet::new();
		let resolver = shared.resolver();
		if let Some(resolver) = &resolver {
			for url in session.begin_apply_url_targets() {
				let resolution = resolve_one(resolver, &url).await;
				resolved.insert(url.clone());
				session.provide(url, resolution);
			}
		}
		// Missing paths are answered before staging for real, so no write is
		// ever retried. Misses the payload projection did not predict surface
		// before the first write, so a retry is safe; each one follows a newly
		// resolved URL or recovered path, bounding attempts by distinct URLs and
		// paths + 1.
		let mut recovered = HashSet::new();
		let outcome = loop {
			let mut missing = session.apply_recovery_misses();
			missing.retain(|authored| recovered.insert(authored.clone()));
			if !missing.is_empty() {
				for (authored, answer) in recover_all(&shared.cwd, missing).await {
					session.provide_recovery(authored, answer);
				}
				continue;
			}
			let outcome = session.apply(request.clone(), &writer).await;
			if matches!(outcome, Err(EditError::UnresolvedUrl(_)))
				&& let Some(resolver) = &resolver
				&& resolve_misses(&mut session, resolver, &mut resolved).await
			{
				continue;
			}
			break outcome;
		};
		Shared::release(&mut session);
		drop(session);
		drop(resolver);
		shared.release_resolver();
		Ok(match outcome {
			Ok(outcome) => EditApplyOutcome {
				text:       outcome.text,
				files:      outcome
					.files
					.into_iter()
					.map(|file| EditFileOutcome {
						path:               file.absolute.to_string_lossy().into_owned(),
						display_path:       file.display,
						op:                 file.op.as_str().to_owned(),
						move_to:            file.move_to.map(|p| p.to_string_lossy().into_owned()),
						diff:               file.diff,
						first_changed_line: file.first_changed_line,
						old_text:           file.old_text,
						new_text:           file.new_text,
						snapshots_pruned:   file.snapshots_pruned,
						diagnostics_json:   file.diagnostics_json,
						warnings:           file.warnings,
						text:               file.text,
						parse_regressed:    file.parse_regressed,
					})
					.collect(),
				is_error:   false,
				error_kind: None,
			},
			Err(err) => EditApplyOutcome {
				error_kind: Some(err.kind().to_owned()),
				text:       err.to_string(),
				files:      Vec::new(),
				is_error:   true,
			},
=======
		// Claimed here, not in the worker: a `close()` between this call and the
		// worker's first poll must leave the arguments and the resolver to the
		// apply that was already handed them. The worker owns the claim; a
		// worker that never runs drops it with the future.
		let claim = self.shared.begin_apply();
		let shared = Arc::clone(&self.shared);
		task::future(env, "edit.apply", async move {
			// Declared first, dropped last: after the session lock, however this
			// ends.
			let _claim = claim;
			let mut session = shared.session.lock().await;
			shared.drain_into(&mut session);
			let writer = TsfnWriter { tsfn: writer, cancel: cancel.clone() };
			let outcome = apply_locked(&shared, &mut session, &writer, request, &cancel).await;
			Ok(outcome_to_js(outcome))
>>>>>>> 899836acd5f0
		})
	}

	/// Stop the preview pump and release buffers.
	#[napi]
	pub fn close(&self) {
		self.shared.close();
	}
}

/// The JS shape of an apply's result.
fn outcome_to_js(outcome: EditResult<ApplyOutcome>) -> EditApplyOutcome {
	match outcome {
		Ok(outcome) => EditApplyOutcome {
			text:       outcome.text,
			files:      outcome
				.files
				.into_iter()
				.map(|file| EditFileOutcome {
					path:               file.absolute.to_string_lossy().into_owned(),
					display_path:       file.display,
					op:                 file.op.as_str().to_owned(),
					move_to:            file.move_to.map(|p| p.to_string_lossy().into_owned()),
					diff:               file.diff,
					first_changed_line: file.first_changed_line,
					old_text:           file.old_text,
					new_text:           file.new_text,
					snapshots_pruned:   file.snapshots_pruned,
					diagnostics_json:   file.diagnostics_json,
					warnings:           file.warnings,
					text:               file.text,
					parse_regressed:    file.parse_regressed,
				})
				.collect(),
			is_error:   false,
			error_kind: None,
		},
		Err(err) => EditApplyOutcome {
			error_kind: Some(err.kind().to_owned()),
			text:       err.to_string(),
			files:      Vec::new(),
			is_error:   true,
		},
	}
}

/// [`EditSession::apply`]'s work under the session lock: answer the URL
/// targets and missing paths, then stage and write. A wait on the host or on
/// the working tree ends as soon as `cancel` fires, and `writer` begins no
/// write after it.
async fn apply_locked(
	shared: &Shared,
	session: &mut Session,
	writer: &TsfnWriter,
	request: ApplyRequest,
	cancel: &task::CancelToken,
) -> EditResult<ApplyOutcome> {
	let cancelled = || EditError::Cancelled { written: Vec::new() };
	// Apply never reuses preview-time answers (resolved before approval,
	// without this call's abort signal): every URL target the payload names
	// is asked again, in one pass, before the first stage.
	let mut resolved = HashSet::new();
	let resolver = shared.resolver();
	if let Some(resolver) = &resolver {
		for url in session.begin_apply_url_targets() {
			let resolution = unless_cancelled(cancel, resolve_one(resolver, &url))
				.await
				.ok_or_else(cancelled)?;
			resolved.insert(url.clone());
			session.provide(url, resolution);
		}
	}
	// Missing paths are answered before staging for real, so no write is
	// ever retried. Misses the payload projection did not predict surface
	// before the first write, so a retry is safe; each one follows a newly
	// resolved URL or recovered path, bounding attempts by distinct URLs and
	// paths + 1.
	let mut recovered = HashSet::new();
	loop {
		let mut missing = session.apply_recovery_misses();
		missing.retain(|authored| recovered.insert(authored.clone()));
		if !missing.is_empty() {
			let answers = unless_cancelled(cancel, recover_all(&shared.cwd, missing))
				.await
				.ok_or_else(cancelled)?;
			for (authored, answer) in answers {
				session.provide_recovery(authored, answer);
			}
			continue;
		}
		let outcome = session.apply(request.clone(), writer).await;
		if matches!(outcome, Err(EditError::UnresolvedUrl(_)))
			&& let Some(resolver) = &resolver
		{
			let progressed =
				unless_cancelled(cancel, resolve_misses(session, resolver, &mut resolved))
					.await
					.ok_or_else(cancelled)?;
			if progressed {
				continue;
			}
		}
		return outcome;
	}
}

/// Preview pump: wait for a wake, settle the preview for the newest buffer,
/// deliver it, and repeat until the final (post-`finish`) pass ran or the
/// session closed. One callback is in flight at a time so the JS event
/// loop's consumption rate backpressures preview work.
async fn preview_pump(shared: Arc<Shared>, rx: flume::Receiver<()>, on_preview: PreviewCallback) {
	pump_previews(&shared, &rx, &on_preview).await;
	shared.release_after_pump().await;
}

async fn pump_previews(
	shared: &Arc<Shared>,
	rx: &flume::Receiver<()>,
	on_preview: &PreviewCallback,
) {
	while rx.recv_async().await.is_ok() {
		while rx.try_recv().is_ok() {}
		if shared.closed.load(Ordering::Acquire) {
			return;
		}
		let Some(batch) = settled_preview(shared).await else {
			// A pass that stopped because the session closed ends the pump: no
			// wake may follow.
			if shared.closed.load(Ordering::Acquire) {
				return;
			}
			continue;
		};
		// Held until the delivery below has converted and released the batch
		// on the JS thread, however this iteration ends.
		let _settled = Settled::new(());
		let is_final = !batch.streaming;
		if shared.closed.load(Ordering::Acquire) {
			return;
		}
		if !batch.files.is_empty() || is_final {
			let delivered = on_preview
				.call_async(Ok(EditPreviewBatch::from(batch)))
				.await;
			if delivered.is_err() {
				return;
			}
		}
		if is_final {
			return;
		}
	}
}

/// Compute the preview on the blocking pool; while it misses internal URLs
/// or missing paths this settle has not answered yet, answer them with no
/// session lock held across the JS round trips and the working-tree search,
/// feed the answers back, and recompute, so a delivered batch is never
/// superseded by a pending resolution rerun. Each rerun follows a newly
/// answered URL or path, bounding passes by distinct URLs and paths + 1.
/// `None` when nothing is pending, the session closed, or the blocking task
/// failed.
async fn settled_preview(shared: &Arc<Shared>) -> Option<PreviewBatch> {
	// Every pass's batch and misses are freed by the time this returns,
	// including passes abandoned while an answer was pending.
	let _settled = Settled::new(());
	let mut resolved = HashSet::new();
	let mut recovered = HashSet::new();
	loop {
		if shared.closed.load(Ordering::Acquire) {
			return None;
		}
		let mut guard = Arc::clone(&shared.session).lock_owned().await;
		let compute = Arc::clone(shared);
		let pass = napi::bindgen_prelude::spawn_blocking(move || {
			let _work = native_work();
			compute.preview_pass(&mut guard)
		})
		.await;
		let Ok(Some(Pass { batch, mut urls, mut paths })) = pass else {
			return None;
		};
		let resolver = shared.resolver();
		if resolver.is_some() {
			urls.retain(|url| resolved.insert(url.clone()));
		} else {
			urls.clear();
		}
		paths.retain(|authored| recovered.insert(authored.clone()));
		if urls.is_empty() && paths.is_empty() {
			return Some(batch);
		}
		let mut url_answers = Vec::with_capacity(urls.len());
		if let Some(resolver) = &resolver {
			for url in urls {
				let resolution = resolve_one(resolver, &url).await;
				url_answers.push((url, resolution));
			}
		}
		let path_answers = recover_all(&shared.cwd, paths).await;
		let mut session = shared.session.lock().await;
		if shared.stop_previewing(&mut session) {
			return None;
		}
		for (url, resolution) in url_answers {
			session.provide(url, resolution);
		}
		for (authored, answer) in path_answers {
			session.provide_recovery(authored, answer);
		}
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Pure helpers
// ═══════════════════════════════════════════════════════════════════════════

/// `(path, added-lines digest)` for stream matchers.
#[napi(object)]
pub struct EditMatcherEntry {
	pub path:   String,
	pub digest: String,
}

/// A destructive file operation a payload declares.
#[napi(object)]
pub struct EditFileOpIntent {
	/// `delete` | `move`.
	pub kind: String,
	pub path: String,
	pub to:   Option<String>,
}

/// Static projection of a payload: target paths, per-file digests, and
/// delete/move intents.
#[napi(object)]
pub struct EditInspection {
	pub paths:    Vec<String>,
	pub entries:  Vec<EditMatcherEntry>,
	pub file_ops: Vec<EditFileOpIntent>,
}

/// Inspect `argsJson` (the JSON-serialized, possibly partial tool args)
/// without touching the filesystem.
#[napi]
pub fn edit_inspect(mode: String, args_json: String) -> Result<EditInspection> {
	let mode = parse_mode(&mode)?;
	let snapshot = snapshot_from_text(&args_json, false, true);
	let engine = omp_edit::modes::engine_for(mode, true, 0.95, false, 0);
	let inspection = engine.inspect(&snapshot);
	Ok(EditInspection {
		paths:    inspection.paths,
		entries:  inspection
			.entries
			.into_iter()
			.map(|(path, digest)| EditMatcherEntry { path, digest })
			.collect(),
		file_ops: inspection
			.file_ops
			.into_iter()
			.map(|op| match op {
				omp_edit::FileOpIntent::Delete { path } => {
					EditFileOpIntent { kind: "delete".into(), path, to: None }
				},
				omp_edit::FileOpIntent::Move { from, to } => {
					EditFileOpIntent { kind: "move".into(), path: from, to: Some(to) }
				},
			})
			.collect(),
	})
}

/// Numbered unified diff plus the first changed line.
#[napi(object)]
pub struct EditDiffResult {
	pub diff:               String,
	pub first_changed_line: Option<u32>,
}

/// Numbered unified diff between two texts (`generateDiffString`).
#[napi]
pub fn edit_diff_string(
	old_text: String,
	new_text: String,
	path: Option<String>,
) -> EditDiffResult {
	let output = generate_diff_string(&old_text, &new_text, None, &BlockContextSource {
		path:      path.as_deref(),
		lang:      None,
		streaming: false,
	});
	EditDiffResult { diff: output.diff, first_changed_line: output.first_changed_line }
}

/// Render a numbered diff on the blocking pool, or `null` if it exceeds the
/// line edit budget.
#[napi]
pub async fn edit_diff_preview(
	old_text: String,
	new_text: String,
	path: String,
	max_edits: u32,
) -> Result<Option<EditDiffResult>> {
	napi::bindgen_prelude::spawn_blocking(move || {
		let _work = native_work();
		let diff = LineDiff::within(&old_text, &new_text, max_edits as usize)?;
		let output =
			diff.numbered(None, &BlockContextSource { path: Some(&path), ..Default::default() });
		Some(EditDiffResult {
			diff:               output.diff,
			first_changed_line: output.first_changed_line,
		})
	})
	.await
	.map_err(reason)
}

/// Tool description markdown for `mode`.
#[napi]
pub fn edit_description(mode: String) -> Result<String> {
	Ok(omp_edit::description(parse_mode(&mode)?).to_owned())
}

/// Lark grammar for `mode`, when it has a custom wire format.
#[napi]
pub fn edit_grammar(mode: String) -> Result<Option<String>> {
	Ok(omp_edit::grammar(parse_mode(&mode)?).map(str::to_owned))
}

/// Every `errorKind` a failed apply outcome can carry.
#[napi]
pub fn edit_error_kinds() -> Vec<String> {
	EditError::KINDS
		.iter()
		.map(|kind| (*kind).to_owned())
		.collect()
}

/// Auto-generated-file guard: the rejection message when `absolutePath`
/// (displayed as `displayPath`) must not be edited, else null. Missing or
/// unreadable files are editable.
#[napi]
pub fn edit_auto_generated_message(absolute_path: String, display_path: String) -> Option<String> {
	let policy = PathPolicy {
		cwd:                  PathBuf::new(),
		home_dir:             PathBuf::new(),
		url_schemes:          Vec::new(),
		url_alias_schemes:    Vec::new(),
		plan_writable_roots:  Vec::new(),
		plan_active:          false,
		block_auto_generated: true,
	};
	let mut head = [0u8; 1024];
	let read = std::fs::File::open(&absolute_path)
		.and_then(|mut file| {
			use std::io::Read;
			let mut total = 0;
			loop {
				let n = file.read(&mut head[total..])?;
				if n == 0 {
					break;
				}
				total += n;
				if total == head.len() {
					break;
				}
			}
			Ok(total)
		})
		.ok()?;
	policy.auto_generated_message(&display_path, &head[..read])
}

/// One stray sloppy payload region inside prose (UTF-16 offsets).
#[napi(object)]
pub struct InlineSloppyRegion {
	pub start:   u32,
	pub end:     u32,
	pub payload: String,
}

/// Locate `@@:open path` payloads the model emitted as plain text.
#[napi]
pub fn extract_inline_sloppy_regions(text: String) -> Vec<InlineSloppyRegion> {
	sloppy::parse::extract_inline_sloppy_regions(&text)
		.into_iter()
		.map(|r| InlineSloppyRegion {
			start:   r.start as u32,
			end:     r.end as u32,
			payload: r.payload,
		})
		.collect()
}

/// 4-hex hashline content tag for `text`.
#[napi]
pub fn hashline_file_hash(text: String) -> String {
	let (_, body) = omp_edit::text::strip_bom(&text);
	store::file_hash(&normalize_to_lf(body))
}

/// `[path#TAG]` section header.
#[napi]
pub fn hashline_format_header(path: String, tag: String) -> String {
	hashline::format::format_hashline_header(&path, &tag)
}

/// `N:line` numbered display rows starting at `startLine` (default 1).
#[napi]
pub fn hashline_format_numbered_lines(text: String, start_line: Option<u32>) -> String {
	hashline::format::format_numbered_lines(&text, start_line.unwrap_or(1))
}

/// Strip hashline display prefixes (`N:` / `+N:` …) from pasted rows.
#[napi]
pub fn hashline_strip_prefixes(lines: Vec<String>) -> Vec<String> {
	hashline::prefixes::strip_hashline_prefixes(&lines)
}

/// Whether a row is a truncation notice emitted by `read`.
#[napi]
pub fn hashline_is_read_truncation_notice(line: String) -> bool {
	hashline::prefixes::is_read_truncation_notice(&line)
}

/// Count of one canonical hashline op header shape in a payload.
#[napi(object)]
pub struct HashlineOpCount {
	pub label: String,
	pub count: u32,
}

/// Count canonical hashline op header shapes (`PUT N.=M:`, `CUT N*`, …) in
/// a payload; empty when it carries no hashline ops.
#[napi]
pub fn hashline_count_ops(input: String) -> Vec<HashlineOpCount> {
	let mut counts: Vec<HashlineOpCount> = Vec::new();
	for label in hashline::tokenizer::op_labels(&input) {
		match counts.iter_mut().find(|entry| entry.label == label) {
			Some(entry) => entry.count += 1,
			None => counts.push(HashlineOpCount { label, count: 1 }),
		}
	}
	counts
}

/// Decode notebook JSON into the editable cell-marker text.
#[napi]
pub fn notebook_to_editable_text(json: String, display_path: String) -> Result<String> {
	omp_edit::notebook::notebook_to_editable_text(&json, &display_path).map_err(reason)
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A fresh directory removed on drop.
	struct Scratch(PathBuf);

	impl Scratch {
		fn new(name: &str) -> Self {
			let path =
				std::env::temp_dir().join(format!("pi-natives-edit-{name}-{}", std::process::id()));
			let _ = std::fs::remove_dir_all(&path);
			std::fs::create_dir_all(&path).unwrap();
			Self(path)
		}

		fn write(&self, relative: &str, content: &str) {
			let path = self.0.join(relative);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, content).unwrap();
		}
	}

	impl Drop for Scratch {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	const ADD_PATCH: &str =
		"*** Begin Patch\n*** Add File: pi-edit-session-test.txt\n+hi\n*** End Patch\n";

	const UPDATE_PATCH: &str =
		"*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch\n";

	#[tokio::test(flavor = "multi_thread")]
	async fn recovers_the_one_file_with_a_matching_suffix() {
		let tree = Scratch::new("unique");
		tree.write("deep/src/a.ts", "");
		tree.write("deep/src/other.ts", "");
		let recovered = recover_one(&tree.0, "src/a.ts").await.unwrap();
		assert_eq!(recovered.display, "deep/src/a.ts");
		assert_eq!(recovered.location, Location::Disk(tree.0.join("deep/src/a.ts")));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn recovers_hidden_entries_and_directories() {
		let tree = Scratch::new("hidden");
		tree.write(".config/app/settings.json", "");
		assert_eq!(
			recover_one(&tree.0, "app/settings.json")
				.await
				.unwrap()
				.display,
			".config/app/settings.json"
		);
		assert_eq!(recover_one(&tree.0, "./app/").await.unwrap().display, ".config/app");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn declines_ambiguous_and_absent_suffixes() {
		let tree = Scratch::new("ambiguous");
		tree.write("deep/src/a.ts", "");
		tree.write("other/src/a.ts", "");
		assert!(recover_one(&tree.0, "src/a.ts").await.is_none());
		assert!(recover_one(&tree.0, "src/missing.ts").await.is_none());
		assert!(recover_one(&tree.0, "/").await.is_none());
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn does_not_search_git_metadata() {
		let tree = Scratch::new("git");
		tree.write(".git/objects/a.ts", "");
		tree.write("deep/a.ts", "");
		assert_eq!(recover_one(&tree.0, "a.ts").await.unwrap().display, "deep/a.ts");
	}

	/// The recovery walk stays off the host scheduler pool. The host's only
	/// worker is held for the whole test, so a recovery that needs it never
	/// answers; the wait is bounded off the runtime, whose timers cannot fire
	/// either.
	#[test]
	fn recovery_walks_off_the_host_scheduler() {
		let tree = Scratch::new("placement");
		tree.write("deep/src/a.ts", "");
		let host = napi::tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		let (occupied_tx, occupied_rx) = std::sync::mpsc::channel::<()>();
		let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
		// The host's only scheduler worker, busy the way a filesystem syscall
		// makes it busy: not yielding.
		host.spawn(async move {
			let _ = occupied_tx.send(());
			let _ = release_rx.recv();
		});
		occupied_rx.recv().unwrap();

		let (done_tx, done_rx) = std::sync::mpsc::channel();
		let root = tree.0.clone();
		std::thread::spawn(move || {
			let recovered = host.block_on(recover_one(&root, "src/a.ts"));
			let _ = done_tx.send(recovered.map(|resolved| resolved.display));
		});
		let recovered = done_rx.recv_timeout(Duration::from_secs(30));
		// Let the occupying task go, so the walk this test may have left
		// queued on the host finishes instead of outliving the test.
		let _ = release_tx.send(());
		assert_eq!(
			recovered.ok().flatten().as_deref(),
			Some("deep/src/a.ts"),
			"the recovery walk needed a host scheduler worker, so it runs where it can starve every \
			 other native call"
		);
	}

	/// The preview settles on the recovered path: the first pass misses
	/// `src/a.ts`, the search answers it, and the rerun previews the match.
	#[tokio::test(flavor = "multi_thread")]
	async fn settled_preview_recovers_a_missing_path() {
		let tree = Scratch::new("preview");
		tree.write("deep/src/a.ts", "old\n");
		let shared = Arc::new(shared_with_finished_patch(&tree.0, UPDATE_PATCH));
		let batch = settled_preview(&shared).await.unwrap();
		assert_eq!(batch.files.len(), 1, "{batch:?}");
		assert_eq!(batch.files[0].display, "deep/src/a.ts");
		assert!(batch.files[0].error.is_none(), "{batch:?}");
	}

	/// An ambiguous suffix stays unrecovered: the preview reports the miss.
	#[tokio::test(flavor = "multi_thread")]
	async fn settled_preview_keeps_an_ambiguous_path_unrecovered() {
		let tree = Scratch::new("preview-ambiguous");
		tree.write("deep/src/a.ts", "old\n");
		tree.write("other/src/a.ts", "old\n");
		let shared = Arc::new(shared_with_finished_patch(&tree.0, UPDATE_PATCH));
		let batch = settled_preview(&shared).await.unwrap();
		assert!(batch.files[0].error.is_some(), "{batch:?}");
		assert!(
			batch
				.files
				.iter()
				.all(|file| !file.display.ends_with("/src/a.ts")),
			"{batch:?}"
		);
	}

	fn shared_with_finished_patch(cwd: &Path, patch: &str) -> Shared {
		let config = SessionConfig {
			mode:               EditMode::ApplyPatch,
			policy:             PathPolicy {
				cwd:                  cwd.to_path_buf(),
				home_dir:             cwd.to_path_buf(),
				url_schemes:          Vec::new(),
				url_alias_schemes:    Vec::new(),
				plan_writable_roots:  Vec::new(),
				plan_active:          false,
				block_auto_generated: true,
			},
			allow_fuzzy:        true,
			fuzzy_threshold:    0.95,
			enforce_seen_lines: false,
			max_columns:        512,
			raw_input:          false,
		};
		let (wake, _rx) = flume::bounded::<()>(1);
		let shared = Shared {
			session: Arc::new(napi::tokio::sync::Mutex::new(Session::new(
				config,
				store::EditStore::new(),
			))),
			cwd: cwd.to_path_buf(),
			queue: parking_lot::Mutex::new(Vec::new()),
			closed: AtomicBool::new(false),
			applying: AtomicBool::new(false),
			wake,
			resolve_url: parking_lot::Mutex::new(None),
		};
		let args = serde_json::json!({
			"input": patch,
		});
		shared.enqueue(ArgOp::SetArgs(args.to_string()));
		shared.enqueue(ArgOp::Finish);
		shared
	}

	/// `finish()` then `apply()` while the final preview pass holds the lock:
	/// the pass has drained the queue into the session, so releasing it on
	/// seeing `closed` would leave `apply` an empty buffer. Fails on the
	/// single shared `closed` flag.
	#[tokio::test]
	async fn preview_pass_keeps_buffers_when_apply_closed_the_session() {
		let shared = Arc::new(shared_with_finished_patch(&std::env::temp_dir(), ADD_PATCH));
		let mut session = shared.session.lock().await;
		let _claim = shared.begin_apply();
		assert!(shared.preview_pass(&mut session).is_none());
		assert!(shared.queue.lock().is_empty(), "the pass drained the queue");
		let batch = session.preview();
		assert!(!batch.streaming);
		assert_eq!(batch.files.len(), 1, "{batch:?}");
	}

	/// A pass that sees `close()` still frees the buffers.
	#[tokio::test]
	async fn preview_pass_releases_buffers_after_close() {
		let shared = shared_with_finished_patch(&std::env::temp_dir(), ADD_PATCH);
		let mut session = shared.session.lock().await;
		shared.closed.store(true, Ordering::Release);
		assert!(shared.preview_pass(&mut session).is_none());
		assert!(session.preview().files.is_empty());
	}

	/// The worker that runs an apply first polls after `apply()` returned to
	/// JS, where the edit tool can close the session at once. That close must
	/// leave the apply its arguments.
	#[tokio::test]
	async fn a_close_before_the_apply_worker_starts_keeps_its_arguments() {
		let shared = Arc::new(shared_with_finished_patch(&std::env::temp_dir(), ADD_PATCH));
		let claim = shared.begin_apply();
		shared.close();
		let mut session = shared.session.lock().await;
		shared.drain_into(&mut session);
		assert_eq!(session.preview().files.len(), 1, "the apply still has its patch");
		drop(session);
		drop(claim);
	}

	/// A claim that drops without its worker running (a scheduling failure,
	/// a panic in the worker) releases the session it claimed.
	#[tokio::test]
	async fn a_dropped_apply_claim_releases_the_session() {
		let shared = Arc::new(shared_with_finished_patch(&std::env::temp_dir(), ADD_PATCH));
		drop(shared.begin_apply());
		assert!(shared.queue.lock().is_empty(), "the queued arguments are dropped");
		let mut session = shared.session.lock().await;
		shared.drain_into(&mut session);
		assert!(session.preview().files.is_empty(), "nothing is left to apply");
	}

	/// A claim that drops while a preview pass holds the lock cannot release
	/// the session itself; the pump does on its way out.
	#[tokio::test]
	async fn the_pump_releases_a_session_a_claim_dropped_while_a_pass_held_it() {
		let shared = Arc::new(shared_with_finished_patch(&std::env::temp_dir(), ADD_PATCH));
		let mut session = shared.session.lock().await;
		shared.drain_into(&mut session);
		drop(shared.begin_apply());
		assert_eq!(session.preview().files.len(), 1, "the busy lock kept the buffers");
		drop(session);
		shared.release_after_pump().await;
		assert!(shared.session.lock().await.preview().files.is_empty());
	}

	/// Writes each staged file to disk itself, in place of the host's callback.
	#[cfg(unix)]
	struct DiskWriter;

	#[cfg(unix)]
	#[async_trait]
	impl EditWriter for DiskWriter {
		async fn write(&self, request: WriteRequest) -> EditResult<WriteResponse> {
			let written = request.content.unwrap_or_default();
			std::fs::write(&request.absolute, &written)
				.map_err(|err| EditError::Writer(err.to_string()))?;
			Ok(WriteResponse { written, diagnostics_json: None })
		}
	}

	/// The edit tool's apply is a task on the same runtime as the shell. A
	/// shell builtin that keeps writing to its output pipe while nothing
	/// drains it (the run's output channel is full and never read) must not
	/// hold that runtime's only worker in a write that waits in the kernel:
	/// then the apply is never polled, and the edit never lands. The bound
	/// runs on this thread.
	#[cfg(unix)]
	#[test]
	fn an_edit_applies_while_a_shell_writes_to_a_full_output_pipe() {
		use std::time::{Duration, Instant};

		const BOUND: Duration = Duration::from_secs(10);
		let tree = Scratch::new("full-pipe");
		tree.write("src/a.ts", "old\n");
		let host = napi::tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		let (chunks, undrained) = flume::bounded::<String>(1);
		host.spawn(async move {
			let options = omp_shell::ShellRunOptions {
				command: "while :; do echo 0123456789abcdefghi; done".to_owned(),
				..Default::default()
			};
			let cancel = omp_shell::cancel::CancelToken::new(Some(20_000));
			let _ = omp_shell::Shell::new(None)
				.run(options, Some(chunks), cancel)
				.await;
		});
		// The output reader parks on the full channel; from then on nothing
		// drains the pipe, and the builtin fills it within milliseconds.
		let start = Instant::now();
		while !undrained.is_full() {
			assert!(start.elapsed() < BOUND, "the shell wrote nothing");
			std::thread::sleep(Duration::from_millis(10));
		}
		// Then the builtin's write waits for room: nothing on the runtime can
		// run, and its only worker parks (its park/unpark count is odd while
		// it is parked). A write that waited in the kernel would hold the
		// worker instead; the runtime is then left behind, as below.
		let metrics = host.metrics();
		let parked = || !metrics.worker_park_unpark_count(0).is_multiple_of(2);
		let start = Instant::now();
		let mut idle = parked();
		while !idle && start.elapsed() < BOUND {
			std::thread::sleep(Duration::from_millis(1));
			idle = parked();
		}
		if !idle {
			drop(undrained);
			host.shutdown_background();
			panic!(
				"the runtime's only worker never went idle: the shell's write to the full pipe held it"
			);
		}
		let shared = Arc::new(shared_with_finished_patch(&tree.0, UPDATE_PATCH));
		let (done_tx, done_rx) = std::sync::mpsc::channel();
		host.spawn(async move {
			let _claim = shared.begin_apply();
			let mut session = shared.session.lock().await;
			shared.drain_into(&mut session);
			let outcome = session.apply(ApplyRequest::default(), &DiskWriter).await;
			let _ = done_tx.send(outcome.map(|_| ()).map_err(|err| err.to_string()));
		});
		let outcome = done_rx.recv_timeout(BOUND);
		drop(undrained);
		host.shutdown_background();
		let outcome = outcome
			.unwrap_or_else(|_| panic!("DEADLINE fired: the apply did not return within {BOUND:?}"));
		assert_eq!(outcome, Ok(()));
		assert_eq!(std::fs::read_to_string(tree.0.join("src/a.ts")).unwrap(), "new\n");
	}
}
