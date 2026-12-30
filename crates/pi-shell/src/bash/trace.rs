//! Engine events folded into real command state and bounded replay history.
//!
//! Canonical engine syntax, assignments and attributed output feed native
//! Raw/Pseudo presentation without a frontend parser or shell runtime reducer.
//!
//! A [`RunTrace`] is an [`EventSink`] attached to one run
//! ([`RunOptions::events`](crate::session::RunOptions::events)); it folds
//! every event under a mutex and bumps [`RunTrace::version`]. A poller that
//! sees a new version takes [`RunTrace::snapshot`] (or
//! [`RunTrace::snapshot_json`]), the persisted trace model. Presentation
//! borrows the locked native model through [`RunTrace::presentation_json`].
//! Node offsets are relative to their compiled unit; a located unit's
//! offset and byte length select its source from the original script.

pub mod artifact;
pub mod artifact_read;
pub mod history;
mod lineage;
mod nodes;
pub mod syntax;
pub mod viz;

use std::{
	collections::{HashMap, HashSet, VecDeque},
	sync::{
		Arc,
		atomic::{AtomicU64, Ordering},
	},
};

use bstr::{BString, ByteSlice};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize, Serializer, ser::SerializeStruct};

use crate::bash::{
	event::{Event, EventData, EventKind, EventMask, EventSink, NodeKind, RedirInfo, ResolvedKind},
	ids::{RunId, UnitId, Vpid},
	ir::NodeInfo,
	text,
};

/// Snapshot format version.
const VERSION: u8 = 1;
/// Longest argument or assignment value kept.
const ARG_BYTES: usize = 256;
/// Most arguments or assignments kept.
const ARG_ITEMS: usize = 64;
/// Diagnostics kept (the newest).
const DIAGS: usize = 8;

/// A statement's state, derived at snapshot time.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
	/// Not reached yet.
	#[default]
	Pending,
	/// Started, not finished.
	Running,
	/// Finished with status 0.
	Ok,
	/// Finished with a non-zero status.
	Fail,
	/// Never reached, and the run is over.
	Skipped,
}

/// One syntax node of a unit and what it did.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Node {
	/// Kind.
	pub k:       NodeKind,
	/// First byte, relative to the unit source.
	pub lo:      u32,
	/// One past the last byte.
	pub hi:      u32,
	/// Parent node (absent for a root).
	#[serde(skip_serializing_if = "Option::is_none")]
	pub p:       Option<u32>,
	/// Derived state.
	pub state:   State,
	/// `CmdStart` count.
	#[serde(skip_serializing_if = "is_zero_u32")]
	pub runs:    u32,
	/// `CmdStart` minus `CmdEnd`.
	#[serde(skip_serializing_if = "is_zero_u32")]
	pub live:    u32,
	/// Status of the last `CmdEnd`.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub st:      Option<i32>,
	/// `CmdEnd`s with a non-zero status.
	#[serde(skip_serializing_if = "is_zero_u32")]
	pub fails:   u32,
	/// Sum of `dur_ns` over the ended runs.
	#[serde(skip_serializing_if = "is_zero_u64")]
	pub ns:      u64,
	/// Run clock at the last `CmdStart`.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub at:      Option<u64>,
	/// Last `CmdExpanded` argv (truncated).
	#[serde(skip_serializing_if = "Vec::is_empty", serialize_with = "text::list")]
	pub argv:    Vec<BString>,
	/// Full argument count when `argv` was cut.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub argc:    Option<u32>,
	/// Last `CmdExpanded` assignments (truncated).
	#[serde(skip_serializing_if = "Vec::is_empty", serialize_with = "text::pairs")]
	pub env:     Vec<(BString, BString)>,
	/// Last `CmdExpanded` resolution.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub res:     Option<ResolvedKind>,
	/// Last `CmdExpanded` redirections.
	#[serde(skip_serializing_if = "Vec::is_empty")]
	pub redirs:  Vec<RedirInfo>,
	/// Pipestatus of the last `CmdEnd`.
	#[serde(skip_serializing_if = "Vec::is_empty")]
	pub pipe:    Vec<i32>,
	/// Last `IterStart` number.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub iter:    Option<u32>,
	/// `LoopEnd` iterations.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub iters:   Option<u32>,
	/// Last `Branch` decision.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub taken:   Option<bool>,
	/// Backgrounded.
	#[serde(skip_serializing_if = "std::ops::Not::not")]
	pub bg:      bool,
	/// Last `Spawn` pid.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub pid:     Option<u32>,
	/// Actual final command completion clock and retained trace revision.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub end_ns:  Option<u64>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub end_seq: Option<u64>,
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde `skip_serializing_if` signature")]
const fn is_zero_u32(v: &u32) -> bool {
	*v == 0
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde `skip_serializing_if` signature")]
const fn is_zero_u64(v: &u64) -> bool {
	*v == 0
}

impl Default for Node {
	fn default() -> Self {
		Self::new(NodeKind::Simple, 0, 0, None)
	}
}

impl Node {
	/// A node that did nothing yet.
	const fn new(k: NodeKind, lo: u32, hi: u32, p: Option<u32>) -> Self {
		Self {
			k,
			lo,
			hi,
			p,
			state: State::Pending,
			runs: 0,
			live: 0,
			st: None,
			fails: 0,
			ns: 0,
			at: None,
			argv: Vec::new(),
			argc: None,
			env: Vec::new(),
			res: None,
			redirs: Vec::new(),
			pipe: Vec::new(),
			iter: None,
			iters: None,
			taken: None,
			bg: false,
			pid: None,
			end_ns: None,
			end_seq: None,
		}
	}

	const fn of(info: &NodeInfo, p: Option<u32>) -> Self {
		Self::new(info.kind, info.lo, info.hi, p)
	}
}

/// A compiled unit of the run.
///
/// Serialized as `{at?, line, bytes, source?, nodes, syntax?, projection?,
/// callout?, cut?}`; located units slice the original script instead of
/// repeating their source. A unit cut at [`UNITS_BYTES`] says so (`cut`),
/// has neither `at` nor `source`, no nodes and no syntax, and counts in
/// [`Snapshot::units_dropped`]: a replay draws it as dropped there, never as
/// a unit with no code.
#[derive(Clone, Debug)]
pub struct Unit {
	/// Byte offset in the script (absent when the script does not contain
	/// the unit: `eval`, a nested shell, a trap).
	pub at:         Option<u32>,
	/// 1-based script line.
	pub line:       u32,
	/// Exact source byte length, including here-document bodies.
	pub bytes:      u32,
	/// Unit bytes (unlocated units only; located ones slice the script).
	pub source:     Option<BString>,
	/// Nodes by id.
	pub nodes:      Vec<Node>,
	/// Opaque serialized canonical native syntax, shared in memory.
	pub syntax:     Option<Arc<syntax::UnitSyntax>>,
	/// Compiler-known wrapper bytes removed at the presentation boundary.
	pub projection: u32,
	/// The script a callout (`timeout`, `git`, `xargs`, …) submitted to run
	/// its operands: host-generated, so the calling command stands for it.
	pub callout:    bool,
	/// Cut at [`UNITS_BYTES`] after the trace kept it: it holds no source,
	/// nodes or syntax, so its commands draw without source.
	pub cut:        bool,
}

impl Serialize for Unit {
	fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
		let mut st = s.serialize_struct("Unit", 5)?;
		if let Some(at) = self.at {
			st.serialize_field("at", &at)?;
		}
		st.serialize_field("line", &self.line)?;
		st.serialize_field("bytes", &self.bytes)?;
		if let Some(source) = &self.source {
			st.serialize_field("source", &text::Text(source))?;
		}
		st.serialize_field("nodes", &self.nodes)?;
		if let Some(syntax) = &self.syntax {
			st.serialize_field("syntax", syntax.as_ref())?;
		}
		if self.projection != 0 {
			st.serialize_field("projection", &self.projection)?;
		}
		if self.callout {
			st.serialize_field("callout", &true)?;
		}
		if self.cut {
			st.serialize_field("cut", &true)?;
		}
		st.end()
	}
}

/// A diagnostic the run printed.
#[derive(Clone, Debug, Serialize)]
pub struct Diag {
	/// Catalog code.
	pub code:    &'static str,
	/// Message.
	#[serde(serialize_with = "text::bytes")]
	pub message: BString,
}

/// The model at one moment.
#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
	/// Format version.
	pub v:                 u8,
	/// Semantic/output revision, including assignments and coalesced bytes.
	pub seq:               u64,
	/// `RunEnd` status (absent while running).
	#[serde(skip_serializing_if = "Option::is_none")]
	pub status:            Option<i32>,
	/// Actual root vproc, retained even when the root `RunStart` was trimmed.
	#[serde(rename = "rootVpid", skip_serializing_if = "Option::is_none")]
	pub root_vpid:         Option<Vpid>,
	/// Logical-call clock at the last folded event (segments share one origin).
	pub t_ns:              u64,
	/// The command text.
	#[serde(serialize_with = "text::bytes")]
	pub script:            BString,
	/// Units in announce order.
	pub units:             Vec<Unit>,
	/// The newest diagnostics.
	#[serde(skip_serializing_if = "Vec::is_empty")]
	pub diags:             Vec<Diag>,
	/// Bounded, ordered journal for replay and per-producer output.
	pub history:           Vec<history::HistoryEvent>,
	/// `history` starts after the run's first entry: an entry was lost for
	/// good, or the trace artifact holds it (`historySpilled`).
	#[serde(rename = "historyTruncated", skip_serializing_if = "std::ops::Not::not")]
	pub history_truncated: bool,
	/// The entries lost for good, per limit that dropped them.
	#[serde(rename = "historyDropped", skip_serializing_if = "Vec::is_empty")]
	pub history_dropped:   Vec<history::HistoryDrop>,
	/// Entries the trace artifact holds that `history` no longer does: it
	/// starts after them. A decimal string, absent when 0.
	#[serde(
		rename = "historySpilled",
		skip_serializing_if = "is_zero_u64",
		serialize_with = "history::decimal::serialize"
	)]
	pub history_spilled:   u64,
	/// Processes and runs the trace's lineage tables dropped: evicted past
	/// [`history::HISTORY_EVENTS`] each, and the ones those started after.
	/// A later event of one is not in `history`; [`Self::lineage_events`]
	/// counts it. A decimal string, absent when 0.
	#[serde(
		rename = "lineageDropped",
		skip_serializing_if = "is_zero_u64",
		serialize_with = "history::decimal::serialize"
	)]
	pub lineage_dropped:   u64,
	/// Events the trace dropped because a process or run it came from was
	/// one the lineage tables dropped ([`Self::lineage_dropped`]): only the
	/// kinds the journal records, each once; a replay skips them. The trace
	/// keeps the ids of the dropped ones in at most
	/// [`history::HISTORY_EVENTS`] ranges; past that the oldest two merge,
	/// so the count can then hold the events of a process between them that
	/// is not this run's. A decimal string, absent when 0.
	#[serde(
		rename = "lineageEventsDropped",
		skip_serializing_if = "is_zero_u64",
		serialize_with = "history::decimal::serialize"
	)]
	pub lineage_events:    u64,
	/// Units the trace keeps no record of past [`UNITS_BYTES`]: one
	/// announced past the bound, or one it kept and then cut there
	/// ([`Unit::cut`]). It holds no source or node table for either, so
	/// their commands draw without source, and a cut unit draws as dropped
	/// at the bound in place of its code. It keeps no list of the units it
	/// dropped, so a unit the shell announces again (once its bounded
	/// announcement cache has forgotten it) counts again. A decimal string,
	/// absent when 0.
	#[serde(
		rename = "unitsDropped",
		skip_serializing_if = "is_zero_u64",
		serialize_with = "history::decimal::serialize"
	)]
	pub units_dropped:     u64,
}

/// Most bytes of unit JSON a trace keeps.
///
/// Each unit is measured as it is announced, again when a later
/// announcement adds to it, and again whenever an observation of one of its
/// nodes changes it, so every byte the kept units hold is charged here. A
/// unit announced past the bound, less the sixteenth of it kept free for
/// that growth, is dropped, and a kept unit whose growth would pass the
/// bound is cut; both are counted ([`Snapshot::units_dropped`]). The live
/// snapshot, the settled result and the trace artifact's trailer stay
/// bounded however many strings a run evaluates and however long it
/// observes the units it kept.
pub const UNITS_BYTES: u64 = 8 * 1024 * 1024;

/// Of [`UNITS_BYTES`], the bytes no new unit may take. The units a trace
/// keeps grow as the run goes on (counts, clocks, arguments): this leaves
/// room for that growth, so the script's own units are not cut after a run
/// of `eval`s has filled the bound with new ones.
const UNITS_GROWTH: u64 = UNITS_BYTES / 16;

/// A unit's syntax parent, as a key.
type ParentKey = Option<(u32, u32, u32, u32)>;

fn parent_key(syntax: Option<&Arc<syntax::UnitSyntax>>) -> ParentKey {
	syntax
		.and_then(|syntax| syntax.parent)
		.map(|parent| (parent.unit, parent.node, parent.lo, parent.hi))
}

/// A unit as the fold keeps it.
#[derive(Clone, Debug)]
struct UnitState {
	segment:     Option<u32>,
	/// Native source-context identity shared by a definition and its body units.
	family:      Option<UnitId>,
	id:          Option<UnitId>,
	at:          Option<u32>,
	line:        u32,
	source:      BString,
	syntax:      Option<Arc<syntax::UnitSyntax>>,
	projection:  u32,
	nodes:       Vec<Node>,
	/// Statement children per node (parents are in `nodes`).
	kids:        Vec<Vec<u32>>,
	/// Built from events alone, never announced: no node table.
	placeholder: bool,
	/// See [`Unit::callout`].
	callout:     bool,
	/// Cut at [`UNITS_BYTES`] ([`Inner::cut_unit`]): it keeps its index and
	/// keys, but no source, node table or syntax, and it takes no further
	/// observation or announcement.
	cut:         bool,
	/// Bytes of its JSON as charged to [`UNITS_BYTES`] ([`unit_bytes`]).
	json_bytes:  u64,
}

impl UnitState {
	/// The keys [`Inner::find_unit`] looks it up by: its id, and its family.
	fn keys(&self) -> Option<(UnitIdKey, Option<UnitFamilyKey>)> {
		if self.placeholder {
			return None;
		}
		let parent = parent_key(self.syntax.as_ref());
		Some((
			(self.segment, self.line, parent, self.id?, self.callout),
			self
				.family
				.map(|family| (self.segment, self.line, parent, family)),
		))
	}
}

/// A unit by segment, line, syntax parent, id and callout.
type UnitIdKey = (Option<u32>, u32, ParentKey, UnitId, bool);
/// A unit by segment, line, syntax parent and family.
type UnitFamilyKey = (Option<u32>, u32, ParentKey, UnitId);

#[derive(Debug)]
struct Inner {
	script:          BString,
	seq:             u64,
	status:          Option<i32>,
	t_ns:            u64,
	/// `t_ns` of the root `RunStart`, never a nested run's start.
	origin:          Option<u64>,
	run:             Option<RunId>,
	root_vpid:       Option<Vpid>,
	/// Exact membership learned from engine fork events. Engine forks
	/// emit `run: None`; API-created subshells have their own `RunId`.
	/// This table and the three after it hold every segment's processes
	/// and runs, so a child an earlier segment started still folds.
	vpids:           HashSet<Vpid>,
	vpid_order:      VecDeque<Vpid>,
	runs:            HashSet<RunId>,
	run_order:       VecDeque<RunId>,
	units:           Vec<UnitState>,
	/// The units a process announced (or made a placeholder for), by
	/// segment and id. Only kept and cut units have an entry: once
	/// `units_full`, a key without one is a unit the trace dropped.
	by_id:           HashMap<Vpid, HashMap<(Option<u32>, UnitId), u32>>,
	/// Units by [`UnitIdKey`] and by [`UnitFamilyKey`], so an announcement
	/// finds the unit it merges into without a scan. An entry can be stale
	/// (the unit's key changed since); lookups check each candidate.
	unit_ids:        HashMap<UnitIdKey, Vec<u32>>,
	unit_families:   HashMap<UnitFamilyKey, Vec<u32>>,
	/// Bytes of the units' JSON, as charged ([`unit_bytes`]).
	units_bytes:     u64,
	/// See [`Snapshot::units_dropped`].
	units_dropped:   u64,
	/// A unit was dropped or cut: the trace keeps no new unit from then on,
	/// so it needs no entry per dropped unit to know one.
	units_full:      bool,
	diags:           Vec<Diag>,
	journal:         history::Journal,
	/// Lineage table evictions: see [`Snapshot::lineage_dropped`].
	lineage_dropped: u64,
	/// The processes the lineage table evicted, and the ones those started
	/// after: their events count in [`Self::lineage_events`], never fold.
	forgotten:       lineage::Ranges,
	/// The runs the lineage table evicted, and the ones a forgotten process
	/// started: as [`Self::forgotten`].
	forgotten_runs:  lineage::Ranges,
	/// See [`Snapshot::lineage_events`].
	lineage_events:  u64,
	/// What [`RunTrace::seal_history`] returned; once set, the trace takes
	/// no more events.
	sealed:          Option<Result<Option<u64>, String>>,
	segment:         Option<SegmentState>,
	next_segment:    u32,
	viz_cache:       viz::printer::Cache,
}

/// Exact original byte region of one minimizer-planned segment. The
/// wrapper prefix is compiler-known (`{ `), never found by source search.
#[derive(Clone, Copy, Debug)]
pub struct SegmentSource {
	/// Original outer script byte offset from the authoritative AST span.
	pub at:     u32,
	/// Original segment byte length, before host-added wrappers.
	pub len:    u32,
	/// Known bytes prepended by the execution wrapper (zero or two).
	pub prefix: u32,
}

#[derive(Debug)]
struct SegmentState {
	index:  u32,
	source: SegmentSource,
	mapped: Option<UnitId>,
}

struct SegmentObserver {
	trace:  Arc<RunTrace>,
	index:  u32,
	source: SegmentSource,
}

impl EventSink for SegmentObserver {
	fn mask(&self) -> EventMask {
		self.trace.mask()
	}

	fn run_submitted(&self, run: RunId) {
		let mut inner = self.trace.inner.lock();
		if inner.sealed.is_some() {
			return;
		}
		// The lineage tables span the trace, not the segment: a background
		// child an earlier segment started may write while this one runs.
		inner.run = Some(run);
		inner.status = None;
		inner.root_vpid = None;
		inner.segment = Some(SegmentState { index: self.index, source: self.source, mapped: None });
	}

	fn event(&self, event: &Event<'_>) {
		self.trace.event(event);
	}

	fn output(&self, tag: Option<crate::bash::ids::CmdTag>, t_ns: u64, fd: i32, bytes: &[u8]) {
		self.trace.output(tag, t_ns, fd, bytes);
	}

	fn output_end(&self, t_ns: u64, fd: i32) {
		self.trace.output_end(t_ns, fd);
	}
}

/// The events of one run folded into a drawable model.
#[derive(Debug)]
pub struct RunTrace {
	inner:   Mutex<Inner>,
	version: AtomicU64,
}

impl RunTrace {
	/// An empty trace of `script` (the command text about to run).
	pub fn new(script: impl Into<BString>) -> Self {
		Self::with_history(script, None)
	}

	/// An empty trace of `script` whose journal appends each entry it evicts
	/// to `sink`'s trace artifact before it lets it go
	/// ([`Self::seal_history`] completes the artifact).
	pub fn with_history(script: impl Into<BString>, sink: Option<artifact::HistorySink>) -> Self {
		Self {
			inner:   Mutex::new(Inner {
				script:          script.into(),
				seq:             0,
				status:          None,
				t_ns:            0,
				origin:          None,
				run:             None,
				root_vpid:       None,
				vpids:           HashSet::new(),
				vpid_order:      VecDeque::new(),
				runs:            HashSet::new(),
				run_order:       VecDeque::new(),
				units:           Vec::new(),
				by_id:           HashMap::new(),
				unit_ids:        HashMap::new(),
				unit_families:   HashMap::new(),
				units_bytes:     0,
				units_dropped:   0,
				units_full:      false,
				diags:           Vec::new(),
				journal:         history::Journal::new(sink),
				lineage_dropped: 0,
				forgotten:       lineage::Ranges::new(history::HISTORY_EVENTS),
				forgotten_runs:  lineage::Ranges::new(history::HISTORY_EVENTS),
				lineage_events:  0,
				sealed:          None,
				segment:         None,
				next_segment:    0,
				viz_cache:       viz::printer::Cache::default(),
			}),
			version: AtomicU64::new(0),
		}
	}

	/// Observe one actual segmented submission using its exact AST region.
	/// The shell driver still executes/minimizes each segment normally.
	pub fn segment(self: &Arc<Self>, source: SegmentSource) -> Arc<dyn EventSink> {
		let mut inner = self.inner.lock();
		let index = inner.next_segment;
		inner.next_segment += 1;
		drop(inner);
		Arc::new(SegmentObserver { trace: Arc::clone(self), index, source })
	}

	/// Publish logical completion after the segmented driver has its real
	/// outcome and drained output. Real segment `RunEnds` remain in history.
	pub fn finish_segments(&self, status: i32) {
		let mut inner = self.inner.lock();
		if inner.sealed.is_some() {
			return;
		}
		inner.status = Some(status);
		let root = inner.root_vpid;
		for entry in inner.journal.entries.iter_mut().rev() {
			if entry.vpid == root && matches!(entry.data, history::HistoryData::RunEnd { .. }) {
				entry.logical_end = true;
				entry.logical_status = Some(status);
				break;
			}
		}
		inner.seq += 1;
		self.version.store(inner.revision(), Ordering::Release);
	}

	/// Semantic/output revision: unchanged ⇒ the snapshot is unchanged.
	pub fn version(&self) -> u64 {
		self.version.load(Ordering::Acquire)
	}

	/// The model now.
	pub fn snapshot(&self) -> Snapshot {
		let mut inner = self.inner.lock();
		inner.snapshot()
	}

	/// Present the live native syntax and journal while borrowing the locked
	/// model.
	pub fn presentation_json(&self, options: &viz::Options) -> Result<String, viz::VizError> {
		viz::live(&self.inner.lock(), options)
	}

	/// [`Self::snapshot`] as JSON.
	pub fn snapshot_json(&self) -> String {
		let mut inner = self.inner.lock();
		let ended = inner.status.is_some();
		for unit in &mut inner.units {
			derive_states(&mut unit.nodes, &unit.kids, ended);
		}
		serde_json::to_string(&SnapshotJson {
			inner:   &inner,
			trailer: false,
			plan:    artifact::SealPlan::default(),
		})
		.expect("the snapshot serializes")
	}

	/// The first write error of the trace artifact or its index
	/// (`"trace artifact: <io error>"` or `"trace index: <io error>"`),
	/// during the run or at seal; `None` while every write succeeded or when
	/// no artifact was configured.
	pub fn history_error(&self) -> Option<String> {
		self.inner.lock().journal.error()
	}

	/// Complete the trace artifact: after the entries the journal appended
	/// while the run went (its head), the newest retained entries that keep
	/// the artifact and its index within the sink's `max_bytes` (its tail, at
	/// least one entry), then the snapshot's other fields (without `history`
	/// and `historySpilled`); close it and its index. Retained entries the
	/// tail leaves out leave the journal and count under `artifactBytes`.
	/// `None` when no artifact was configured; otherwise the artifact's event
	/// count, the same on each call.
	///
	/// Once it returns, whatever the outcome, the trace takes no more events:
	/// [`Self::snapshot`] is the sealed state, with the trailer's `seq`.
	///
	/// # Errors
	/// A write failed, now or during the run ([`Self::history_error`]): the
	/// artifact cannot be read, the entries it held count as dropped under
	/// the limits that evicted them, and the retained entries stay. A later
	/// call returns the same error.
	pub fn seal_history(&self) -> Result<Option<u64>, String> {
		let mut inner = self.inner.lock();
		if let Some(sealed) = &inner.sealed {
			return sealed.clone();
		}
		let ended = inner.status.is_some();
		for unit in &mut inner.units {
			derive_states(&mut unit.nodes, &unit.kids, ended);
		}
		inner.journal.flush_artifact();
		let model: &Inner = &inner;
		let plan = model
			.journal
			.seal_plan(|cut, trim| trailer_json(model, artifact::SealPlan { cut, trim }).len() as u64);
		let trailer = trailer_json(model, plan);
		let sealed = inner.journal.seal(plan, &trailer);
		inner.sealed = Some(sealed.clone());
		// The snapshot is the sealed state now, still at the trailer's `seq`.
		self.version.fetch_add(1, Ordering::AcqRel);
		sealed
	}
}

impl EventSink for RunTrace {
	fn run_submitted(&self, run: RunId) {
		let mut inner = self.inner.lock();
		if inner.run.is_none() && inner.sealed.is_none() {
			inner.run = Some(run);
		}
	}

	fn mask(&self) -> EventMask {
		EventMask::NONE
			.with(EventKind::UnitCompiled)
			.with(EventKind::RunStart)
			.with(EventKind::RunEnd)
			.with(EventKind::CmdStart)
			.with(EventKind::CmdExpanded)
			.with(EventKind::CmdEnd)
			.with(EventKind::Pipeline)
			.with(EventKind::Branch)
			.with(EventKind::IterStart)
			.with(EventKind::LoopEnd)
			.with(EventKind::Background)
			.with(EventKind::Subshell)
			.with(EventKind::FuncEnter)
			.with(EventKind::FuncExit)
			.with(EventKind::Spawn)
			.with(EventKind::Diag)
			.with(EventKind::ErrExit)
			.with(EventKind::Exit)
			.with(EventKind::Assign)
	}

	fn event(&self, ev: &Event<'_>) {
		let mut inner = self.inner.lock();
		if inner.sealed.is_some() {
			return;
		}
		if inner.origin.is_none() {
			if !matches!(ev.data, EventData::RunStart { .. })
				|| ev.run().is_none()
				|| inner.run.is_some_and(|run| Some(run) != ev.run())
			{
				return;
			}
			inner.run = ev.run();
			inner.root_vpid = Some(ev.vpid);
			inner.vpids.insert(ev.vpid);
		} else {
			if ev.run() == inner.run && matches!(ev.data, EventData::RunStart { .. }) {
				inner.root_vpid = Some(ev.vpid);
				inner.vpids.insert(ev.vpid);
			}
			let forgotten = match ev.run() {
				Some(id) if Some(id) == inner.run || inner.runs.contains(&id) => false,
				Some(id)
					if matches!(ev.data, EventData::RunStart { .. })
						&& Some(ev.vpid) != inner.root_vpid
						&& inner.vpids.contains(&ev.vpid) =>
				{
					inner.descendant_run(id);
					false
				},
				None if inner.vpids.contains(&ev.vpid) => false,
				// A run or process the lineage tables forgot, or one a
				// forgotten process started: counted, never folded.
				Some(id) if inner.forgotten_runs.contains(id.0) => true,
				Some(id)
					if matches!(ev.data, EventData::RunStart { .. })
						&& inner.forgotten.contains(u64::from(ev.vpid.0)) =>
				{
					inner.forget_run(id);
					true
				},
				None if inner.forgotten.contains(u64::from(ev.vpid.0)) => true,
				_ => return,
			};
			if forgotten {
				inner.forgotten_event(ev);
				// The counts are in the snapshot: a poll must see them move.
				self.version.store(inner.revision(), Ordering::Release);
				return;
			}
		}
		inner.descendants(ev);
		inner.fold(ev);
		self.version.store(inner.revision(), Ordering::Release);
	}

	fn output(&self, tag: Option<crate::bash::ids::CmdTag>, t_ns: u64, fd: i32, bytes: &[u8]) {
		if bytes.is_empty() {
			return;
		}
		let mut inner = self.inner.lock();
		if inner.sealed.is_some() {
			return;
		}
		// The writer is bound to this capture generation. Child vprocs'
		// genuine engine tags carry run=0 (their run queue is empty), so
		// comparing tag.run with the root RunId would discard their bytes.
		inner.seq += 1;
		inner.t_ns = t_ns.saturating_sub(inner.origin.unwrap_or(t_ns));
		let seq = inner.seq;
		let t = inner.t_ns;
		let segment = inner.segment_index();
		inner.journal.output(seq, t, tag, fd, bytes, segment);
		self.version.store(inner.revision(), Ordering::Release);
	}

	fn output_end(&self, t_ns: u64, fd: i32) {
		let mut inner = self.inner.lock();
		if inner.sealed.is_some() {
			return;
		}
		let seq = inner.seq + 1;
		let t = t_ns.saturating_sub(inner.origin.unwrap_or(t_ns));
		if inner.journal.finish_output(seq, t, fd) {
			inner.seq = seq;
			inner.t_ns = t;
			self.version.store(inner.revision(), Ordering::Release);
		}
	}
}

impl Inner {
	/// Learn only explicit engine lineage; never infer ownership from output.
	fn descendants(&mut self, ev: &Event<'_>) {
		match ev.data {
			EventData::Subshell { child } | EventData::Background { pid: child, .. } => {
				self.descendant(child);
			},
			EventData::Pipeline { stages } => {
				for &child in stages {
					self.descendant(child);
				}
			},
			_ => {},
		}
	}

	fn descendant(&mut self, child: Vpid) {
		if self.vpids.insert(child) {
			self.vpid_order.push_back(child);
			if self.vpid_order.len() > history::HISTORY_EVENTS
				&& let Some(old) = self.vpid_order.pop_front()
			{
				self.vpids.remove(&old);
				self.by_id.remove(&old);
				self.forgotten.insert(u64::from(old.0));
				self.lineage_dropped = self.lineage_dropped.saturating_add(1);
			}
		}
	}

	fn descendant_run(&mut self, run: RunId) {
		if self.runs.insert(run) {
			self.run_order.push_back(run);
			if self.run_order.len() > history::HISTORY_EVENTS
				&& let Some(old) = self.run_order.pop_front()
			{
				self.runs.remove(&old);
				self.forgotten_runs.insert(old.0);
				self.lineage_dropped = self.lineage_dropped.saturating_add(1);
			}
		}
	}

	/// An event of a run or process the lineage tables forgot
	/// ([`Self::forgotten`]): it folds nothing and counts when the journal
	/// records its kind ([`Snapshot::lineage_events`]). The
	/// processes it starts are forgotten with it, so theirs count too.
	fn forgotten_event(&mut self, ev: &Event<'_>) {
		match ev.data {
			EventData::Subshell { child } | EventData::Background { pid: child, .. } => {
				self.forget(child);
			},
			EventData::Pipeline { stages } => {
				for &child in stages {
					self.forget(child);
				}
			},
			_ => {},
		}
		if history::HistoryData::recorded(&ev.data) {
			self.lineage_events = self.lineage_events.saturating_add(1);
		}
	}

	/// A process a forgotten process started; counted once in
	/// [`Snapshot::lineage_dropped`].
	fn forget(&mut self, child: Vpid) {
		if !self.vpids.contains(&child) && self.forgotten.insert(u64::from(child.0)) {
			self.lineage_dropped = self.lineage_dropped.saturating_add(1);
		}
	}

	/// A run a forgotten process started; counted once in
	/// [`Snapshot::lineage_dropped`].
	fn forget_run(&mut self, run: RunId) {
		if !self.runs.contains(&run) && self.forgotten_runs.insert(run.0) {
			self.lineage_dropped = self.lineage_dropped.saturating_add(1);
		}
	}

	/// The poll revision [`RunTrace::version`] publishes: `seq` plus the
	/// lineage counts. All three only grow, and the snapshot holds each, so
	/// the sum changes whenever one of them does; a forgotten process's
	/// event moves a count and not `seq`.
	const fn revision(&self) -> u64 {
		self
			.seq
			.saturating_add(self.lineage_events)
			.saturating_add(self.lineage_dropped)
	}

	fn segment_index(&self) -> Option<u32> {
		self.segment.as_ref().map(|segment| segment.index)
	}

	fn unit_key(&self, id: UnitId) -> (Option<u32>, UnitId) {
		(self.segment_index(), id)
	}

	fn unit_index(&self, vpid: Vpid, id: UnitId) -> Option<u32> {
		self.by_id.get(&vpid)?.get(&self.unit_key(id)).copied()
	}

	/// Charge unit `u` growing from `before` to `after` bytes of JSON
	/// ([`unit_bytes`], or [`node_bytes`] of the nodes that changed) to
	/// [`UNITS_BYTES`]. Growth past the bound cuts the unit instead
	/// ([`Self::cut_unit`]), so the units the trace keeps stay within the
	/// bound however long a run observes them. Returns whether the unit is
	/// still kept.
	fn charge(&mut self, u: usize, before: u64, after: u64) -> bool {
		if after <= before {
			let freed = before - after;
			self.units[u].json_bytes = self.units[u].json_bytes.saturating_sub(freed);
			self.units_bytes = self.units_bytes.saturating_sub(freed);
			return true;
		}
		let grown = after - before;
		if self.units_bytes.saturating_add(grown) > UNITS_BYTES {
			self.cut_unit(u);
			return false;
		}
		self.units[u].json_bytes = self.units[u].json_bytes.saturating_add(grown);
		self.units_bytes = self.units_bytes.saturating_add(grown);
		true
	}

	/// Cut unit `u` at [`UNITS_BYTES`]: the trace gives up its source, node
	/// table and syntax, counts it ([`Snapshot::units_dropped`]) and keeps no
	/// new unit after it. Its index and keys stay, so the events and
	/// announcements that name it find it and record nothing.
	fn cut_unit(&mut self, u: usize) {
		let unit = &mut self.units[u];
		if unit.cut {
			return;
		}
		unit.cut = true;
		unit.at = None;
		unit.source = BString::default();
		unit.syntax = None;
		unit.projection = 0;
		unit.nodes = Vec::new();
		unit.kids = Vec::new();
		let (before, after) = (unit.json_bytes, unit_bytes(unit));
		unit.json_bytes = after;
		self.units_bytes = self
			.units_bytes
			.saturating_sub(before)
			.saturating_add(after);
		self.units_dropped = self.units_dropped.saturating_add(1);
		self.units_full = true;
	}

	fn fold(&mut self, ev: &Event<'_>) {
		self.seq += 1;
		let root = ev.run() == self.run;
		if root && self.origin.is_none() && matches!(ev.data, EventData::RunStart { .. }) {
			self.origin = Some(ev.t_ns);
		}
		let t = ev.t_ns.saturating_sub(self.origin.unwrap_or(ev.t_ns));
		self.t_ns = t;
		match ev.data {
			EventData::RunEnd { status } if root && self.segment.is_none() => {
				self.status = Some(status);
			},
			EventData::UnitCompiled(cu) => {
				let parent = cu.parent.and_then(|origin| {
					let span = origin.span;
					let index = self.unit_index(origin.vpid, span.unit)?;
					let unit = self.units.get(index as usize)?;
					Some(syntax::SourceParent {
						unit: index,
						node: origin.node,
						lo:   span.lo.checked_sub(unit.projection)?,
						hi:   span.hi.checked_sub(unit.projection)?,
					})
				});
				let syntax = cu.unit.trace_syntax.get().map(|syntax| {
					parent
						.map_or_else(|| Arc::clone(syntax), |parent| Arc::new(syntax.with_parent(parent)))
				});
				// Only callouts submit scripts on descendant runs
				// (`ShellApi::run_subshell`); a function body they reach keeps
				// its definition's unit.
				let callout = cu.parent.is_none()
					&& cu.unit.root.is_none()
					&& ev.run().is_some_and(|run| self.runs.contains(&run));
				self.announce(
					cu.id(),
					ev.vpid,
					UnitId(*cu.unit.source_hasher().finalize().as_bytes()),
					cu.unit.root.is_some(),
					cu.line,
					&cu.unit.source,
					cu.nodes(),
					syntax,
					root && Some(ev.vpid) == self.root_vpid,
					callout,
				);
			},
			EventData::Diag { code, message } => {
				if self.diags.len() == DIAGS {
					self.diags.remove(0);
				}
				self.diags.push(Diag { code, message: message.into() });
			},
			_ => self.fold_node(ev, t),
		}
		if let Some(data) = history::HistoryData::of(ev) {
			let mut node = ev
				.node()
				.and_then(|node| {
					self
						.unit_index(ev.vpid, node.unit)
						.map(|u| (u, node.node.0))
				})
				.filter(|&(u, n)| {
					self
						.units
						.get(u as usize)
						.and_then(|unit| unit.nodes.get(n as usize))
						.is_some_and(|node| node.hi > node.lo)
				});
			let command = ev.command_tag();
			if matches!(ev.data, EventData::Assign { .. })
				&& !node.is_some_and(|(u, n)| {
					self
						.units
						.get(u as usize)
						.and_then(|unit| unit.nodes.get(n as usize))
						.is_some_and(|node| node.hi > node.lo && node.k != NodeKind::Word)
				}) {
				// The exact execution tag, not source proximity, is the only
				// fallback for a setter whose own node has no valid span.
				node = command
					.and_then(|tag| self.journal.producer(tag))
					.filter(|&(u, n)| {
						self
							.units
							.get(u as usize)
							.and_then(|unit| unit.nodes.get(n as usize))
							.is_some_and(|node| node.hi > node.lo && node.k != NodeKind::Word)
					});
			}
			if matches!(
				ev.data,
				EventData::CmdStart { node_kind: NodeKind::Simple } | EventData::CmdExpanded { .. }
			) && let (Some(tag), Some((u, n))) = (command, node)
			{
				self.journal.bind(tag, u, n);
			}
			self.journal.push(history::HistoryEvent {
				seq: self.seq,
				t_ns: t,
				event_seq: Some(ev.seq),
				segment: self.segment_index(),
				logical_end: false,
				logical_status: None,
				vpid: Some(ev.vpid),
				u: node.map(|p| p.0),
				n: node.map(|p| p.1),
				command,
				data,
			});
		}
	}

	/// A node event at run clock `t`. What it records grows the unit after
	/// the trace kept it, so the growth is charged to [`UNITS_BYTES`] here,
	/// and past the bound the unit is cut ([`Self::charge`]).
	fn fold_node(&mut self, ev: &Event<'_>, t: u64) {
		let seq = self.seq;
		let Some(slot) = self.node_of(ev) else {
			return;
		};
		let (u, id) = (slot.unit, slot.id);
		let n = slot.node;
		let before = node_bytes(n);
		let mut chain = false;
		match ev.data {
			EventData::CmdStart { node_kind } => {
				if slot.kind_unset {
					n.k = node_kind;
				}
				n.runs += 1;
				n.live += 1;
				n.at = Some(t);
			},
			EventData::CmdExpanded { argv, assigns, redirs, resolved } => {
				n.argv = argv.iter().take(ARG_ITEMS).map(cut).collect();
				n.argc = (argv.len() > ARG_ITEMS).then_some(argv.len() as u32);
				n.env = assigns
					.iter()
					.take(ARG_ITEMS)
					.map(|(k, v)| (k.clone(), cut(v)))
					.collect();
				n.res = Some(resolved);
				n.redirs = redirs.to_vec();
			},
			EventData::CmdEnd { status, dur_ns, pipestatus } => {
				n.live = n.live.saturating_sub(1);
				n.st = Some(status);
				n.fails += u32::from(status != 0);
				n.ns += dur_ns;
				n.pipe = pipestatus.to_vec();
				n.end_ns = Some(t);
				n.end_seq = Some(seq);
			},
			EventData::Pipeline { .. } if slot.kind_unset => n.k = NodeKind::Pipeline,
			EventData::Branch { taken, .. } => n.taken = Some(taken),
			EventData::IterStart { n: iter, .. } => n.iter = Some(iter),
			EventData::LoopEnd { iterations } => n.iters = Some(iterations),
			EventData::Spawn { pid, .. } => n.pid = Some(pid),
			EventData::Background { .. } => chain = true,
			_ => {},
		}
		let (before, after) = if chain {
			self.background(u, id)
		} else {
			(before, node_bytes(&self.units[u].nodes[id]))
		};
		self.charge(u, before, after);
	}

	/// Node `id` of unit `u` was backgrounded. The event names the and-or
	/// list; the line shows its lone statement (`layout` unwraps
	/// single-operand lists), so flag the chain down to it as well. Returns
	/// the bytes of the flagged nodes' JSON before and after
	/// ([`node_bytes`]).
	fn background(&mut self, u: usize, mut id: usize) -> (u64, u64) {
		let unit = &mut self.units[u];
		let (mut before, mut after) = (0u64, 0u64);
		loop {
			let node = &mut unit.nodes[id];
			before = before.saturating_add(node_bytes(node));
			node.bg = true;
			after = after.saturating_add(node_bytes(node));
			let (lo, hi) = (node.lo, node.hi);
			match unit.kids.get(id).map(Vec::as_slice) {
				Some(&[k]) if unit.nodes[k as usize].lo == lo && unit.nodes[k as usize].hi == hi => {
					id = k as usize;
				},
				_ => break,
			}
		}
		(before, after)
	}

	/// The node record of a node event; a placeholder unit and node when
	/// the unit was never announced to this trace. `None` for a unit the
	/// trace dropped or cut.
	fn node_of(&mut self, ev: &Event<'_>) -> Option<NodeSlot<'_>> {
		let nref = ev.node()?;
		let span = ev.span()?;
		let key = self.unit_key(nref.unit);
		let u = match self.unit_index(ev.vpid, nref.unit) {
			Some(u) if self.units[u as usize].cut => return None,
			Some(u) => u as usize,
			// A full trace keeps no new unit: one it holds no entry for is
			// one it dropped, or would drop now.
			None if self.units_full => return None,
			None => {
				let unit = UnitState {
					segment:     self.segment_index(),
					family:      None,
					id:          Some(nref.unit),
					at:          None,
					line:        span.line,
					source:      BString::default(),
					syntax:      None,
					projection:  0,
					nodes:       Vec::new(),
					kids:        Vec::new(),
					placeholder: true,
					callout:     false,
					cut:         false,
					json_bytes:  0,
				};
				let u = self.keep_unit(ev.vpid, key, unit)?;
				u as usize
			},
		};
		let id = nref.node.0 as usize;
		let unit = &mut self.units[u];
		let kind_unset = unit.placeholder && id >= unit.nodes.len();
		if kind_unset {
			let before = unit.json_bytes;
			unit
				.nodes
				.resize_with(id + 1, || Node::new(NodeKind::Simple, 0, 0, None));
			let node = &mut unit.nodes[id];
			node.lo = span.lo;
			node.hi = span.hi;
			let after = unit_bytes(unit);
			if !self.charge(u, before, after) {
				return None;
			}
		}
		let node = self.units[u].nodes.get_mut(id)?;
		Some(NodeSlot { node, unit: u, id, kind_unset })
	}

	/// A unit was compiled: locate it in the script or merge
	/// it into the entry announced earlier for the same source (a function
	/// body re-announced with the full node table).
	fn announce(
		&mut self,
		id: UnitId,
		vpid: Vpid,
		family: UnitId,
		function: bool,
		mut line: u32,
		mut source: &[u8],
		nodes: &[NodeInfo],
		syntax: Option<Arc<syntax::UnitSyntax>>,
		root: bool,
		callout: bool,
	) {
		let mut mapped_nodes = Vec::new();
		let mut exact_at = None;
		let mut projection = 0;
		if let Some(segment) = self.segment.as_mut()
			&& (segment.mapped == Some(family) || (root && segment.mapped.is_none()))
		{
			let prefix = segment.source.prefix;
			let end = prefix.saturating_add(segment.source.len);
			let original = self.script.get(
				segment.source.at as usize
					..segment.source.at.saturating_add(segment.source.len) as usize,
			);
			if source.get(prefix as usize..end as usize) == original && original.is_some() {
				segment.mapped = Some(family);
				projection = prefix;
				source = &source[prefix as usize..end as usize];
				exact_at = Some(segment.source.at);
				line = self.script[..segment.source.at as usize]
					.split(|&byte| byte == b'\n')
					.count() as u32;
				mapped_nodes = nodes.to_vec();
				for node in &mut mapped_nodes {
					if prefix <= node.lo && node.hi <= end {
						node.lo -= prefix;
						node.hi -= prefix;
					} else {
						node.lo = 0;
						node.hi = 0;
					}
				}
			}
		}
		let nodes = if exact_at.is_some() {
			mapped_nodes.as_slice()
		} else {
			nodes
		};
		let segment = self.segment_index();
		let key = self.unit_key(id);
		let parents = nodes::parents(nodes);
		let known = self.unit_index(vpid, id);
		if known.is_some_and(|u| self.units[u as usize].cut) {
			// Cut at the bound already, and counted then.
			return;
		}
		let parent = parent_key(syntax.as_ref());
		let existing = known
			.map(|u| u as usize)
			.filter(|&u| {
				self.units[u].placeholder || parent_key(self.units[u].syntax.as_ref()) == parent
			})
			.or_else(|| {
				self.find_unit(segment, line, parent, id, callout, function.then_some(family))
			});
		if let Some(u) = existing {
			if self.units[u].cut {
				// Another process's announcement of a unit cut and counted
				// already: its events find the cut unit and record nothing.
				self.by_id.entry(vpid).or_default().insert(key, u as u32);
				return;
			}
			let unit = &mut self.units[u];
			if let Some(syntax) = syntax
				&& unit.syntax.as_ref().is_none_or(|existing| {
					!existing.shares_tree(&syntax)
						&& (existing.parent.is_none() || syntax.parent.is_some())
						&& !(existing.tree.kind == syntax::RootKind::List
							&& syntax.tree.kind == syntax::RootKind::Command)
				}) {
				unit.syntax = Some(syntax);
			}
			unit.projection = projection;
			if let Some(at) = exact_at {
				unit.at = Some(at);
			}
			unit.family = Some(family);
			let mut changed = unit.placeholder;
			if unit.placeholder {
				unit.source = source.into();
				unit.line = line;
				unit.placeholder = false;
				unit.callout = callout;
			}
			for (i, info) in nodes.iter().enumerate() {
				match unit.nodes.get_mut(i) {
					Some(node) if info.hi > info.lo => {
						// Deferred tables already have their final length.
						// Materialization fills previously empty slots without
						// growing it; never overwrite known spans with another
						// deferred function body's empty placeholder entries.
						if (node.k, node.lo, node.hi) != (info.kind, info.lo, info.hi) {
							node.k = info.kind;
							node.lo = info.lo;
							node.hi = info.hi;
							node.p = parents[i].or(node.p);
							changed = true;
						}
					},
					Some(_) => {},
					None => {
						unit.nodes.push(Node::of(info, parents[i]));
						changed = true;
					},
				}
			}
			if changed {
				let merged: Vec<NodeInfo> = unit
					.nodes
					.iter()
					.map(|node| NodeInfo {
						kind: node.k,
						lo:   node.lo,
						hi:   node.hi,
						line: 0,
						col:  1,
					})
					.collect();
				let merged_parents = nodes::parents(&merged);
				for (node, parent) in unit.nodes.iter_mut().zip(&merged_parents) {
					node.p = *parent;
				}
				unit.kids = nodes::statement_children(&merged, &merged_parents);
			}
			let (before, after) = (unit.json_bytes, unit_bytes(unit));
			if self.charge(u, before, after) {
				self.index_unit(u);
			}
			self.by_id.entry(vpid).or_default().insert(key, u as u32);
			return;
		}
		let at = exact_at.or_else(|| {
			if self.segment.is_none() && root {
				self.locate(line, source)
			} else {
				None
			}
		});
		let unit = UnitState {
			segment,
			family: Some(family),
			id: Some(id),
			at,
			line,
			source: BString::from(source),
			syntax,
			projection,
			nodes: nodes
				.iter()
				.zip(&parents)
				.map(|(info, p)| Node::of(info, *p))
				.collect(),
			kids: nodes::statement_children(nodes, &parents),
			placeholder: false,
			callout,
			cut: false,
			json_bytes: 0,
		};
		self.keep_unit(vpid, key, unit);
	}

	/// Keep a new unit announced by `vpid` under `key` while the trace is
	/// not full and the kept units leave [`UNITS_GROWTH`] of [`UNITS_BYTES`]
	/// free. Otherwise the unit is dropped and counted, and the trace is
	/// full: it keeps no new unit, so it needs no entry for this `key` (or
	/// any later one) to know the unit is dropped, and its events never make
	/// a placeholder. Returns its index, `None` when dropped.
	fn keep_unit(
		&mut self,
		vpid: Vpid,
		key: (Option<u32>, UnitId),
		mut unit: UnitState,
	) -> Option<u32> {
		let bytes = unit_bytes(&unit);
		if self.units_full || self.units_bytes.saturating_add(bytes) > UNITS_BYTES - UNITS_GROWTH {
			self.units_dropped = self.units_dropped.saturating_add(1);
			self.units_full = true;
			return None;
		}
		unit.json_bytes = bytes;
		self.units_bytes = self.units_bytes.saturating_add(bytes);
		let u = self.units.len();
		self.units.push(unit);
		self.index_unit(u);
		self.by_id.entry(vpid).or_default().insert(key, u as u32);
		Some(u as u32)
	}

	/// File unit `u` under its current keys ([`UnitState::keys`]).
	fn index_unit(&mut self, u: usize) {
		let Some((id_key, family_key)) = self.units[u].keys() else {
			return;
		};
		let u = u as u32;
		let ids = self.unit_ids.entry(id_key).or_default();
		if !ids.contains(&u) {
			ids.push(u);
		}
		if let Some(family_key) = family_key {
			let families = self.unit_families.entry(family_key).or_default();
			if !families.contains(&u) {
				families.push(u);
			}
		}
	}

	/// The first unit an announcement merges into: of `segment`, on `line`,
	/// under the syntax `parent`, not a placeholder, and either `id` with the
	/// same `callout`, or a function body's `family`.
	fn find_unit(
		&self,
		segment: Option<u32>,
		line: u32,
		parent: ParentKey,
		id: UnitId,
		callout: bool,
		family: Option<UnitId>,
	) -> Option<usize> {
		let matches = |u: u32| {
			let unit = &self.units[u as usize];
			unit.segment == segment
				&& !unit.placeholder
				&& unit.line == line
				&& (unit.id == Some(id) && unit.callout == callout
					|| family.is_some() && unit.family == family)
				&& parent_key(unit.syntax.as_ref()) == parent
		};
		let by_id = self
			.unit_ids
			.get(&(segment, line, parent, id, callout))
			.into_iter()
			.flatten();
		let by_family = family
			.and_then(|family| self.unit_families.get(&(segment, line, parent, family)))
			.into_iter()
			.flatten();
		by_id
			.chain(by_family)
			.copied()
			.filter(|&u| matches(u))
			.min()
			.map(|u| u as usize)
	}

	/// Where `source` (announced for script line `line`) lies in the
	/// script: from the line's start, else past the last located unit;
	/// never inside another located unit (an `eval` string quoted in its
	/// command).
	fn locate(&self, line: u32, source: &[u8]) -> Option<u32> {
		if source.is_empty() {
			return None;
		}
		let script = self.script.as_slice();
		let line_start = script
			.split_inclusive(|&c| c == b'\n')
			.scan(0usize, |pos, l| {
				let start = *pos;
				*pos += l.len();
				Some(start)
			})
			.nth(line.saturating_sub(1) as usize);
		let end = self
			.units
			.iter()
			.filter_map(|u| Some(u.at? as usize + u.source.len()))
			.max()
			.unwrap_or(0);
		let find = |from: usize| {
			let at = from + script[from..].find(source)?;
			let free = self
				.units
				.iter()
				.filter_map(|u| Some((u.at? as usize, u.source.len())))
				.all(|(a, len)| at + source.len() <= a || a + len <= at);
			free.then_some(at as u32)
		};
		line_start
			.and_then(find)
			.or_else(|| find(end.min(script.len())))
	}

	fn snapshot(&mut self) -> Snapshot {
		let ended = self.status.is_some();
		for unit in &mut self.units {
			derive_states(&mut unit.nodes, &unit.kids, ended);
		}
		Snapshot {
			v:                 VERSION,
			seq:               self.seq,
			status:            self.status,
			root_vpid:         self.root_vpid,
			t_ns:              self.t_ns,
			script:            self.script.clone(),
			units:             self
				.units
				.iter()
				.map(|unit| Unit {
					at:         unit.at,
					line:       unit.line,
					bytes:      unit.source.len() as u32,
					source:     (unit.at.is_none() && !unit.cut).then(|| unit.source.clone()),
					nodes:      unit.nodes.clone(),
					syntax:     unit.syntax.clone(),
					projection: unit.projection,
					callout:    unit.callout,
					cut:        unit.cut,
				})
				.collect(),
			diags:             self.diags.clone(),
			history:           self.journal.entries.iter().cloned().collect(),
			history_truncated: self.journal.starts_late(),
			history_dropped:   self.journal.drops(),
			history_spilled:   self.journal.spilled(),
			lineage_dropped:   self.lineage_dropped,
			lineage_events:    self.lineage_events,
			units_dropped:     self.units_dropped,
		}
	}
}

/// Borrowed JSON view: polling never clones the retained journal/output.
/// The trailer form, which seals the trace artifact, leaves out `history`
/// and `historySpilled` (the artifact holds the history before it), and
/// counts the `cut` oldest retained entries the seal leaves out.
struct SnapshotJson<'a> {
	inner:   &'a Inner,
	trailer: bool,
	plan:    artifact::SealPlan,
}

/// The trailer that seals the trace artifact when the seal follows `plan`.
fn trailer_json(inner: &Inner, plan: artifact::SealPlan) -> Vec<u8> {
	serde_json::to_vec(&SnapshotJson { inner, trailer: true, plan })
		.expect("the snapshot serializes")
}

impl Serialize for SnapshotJson<'_> {
	fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
		let inner = self.inner;
		let mut out = serializer.serialize_struct("Snapshot", 13)?;
		out.serialize_field("v", &VERSION)?;
		out.serialize_field("seq", &inner.seq)?;
		if let Some(status) = inner.status {
			out.serialize_field("status", &status)?;
		}
		if let Some(vpid) = inner.root_vpid {
			out.serialize_field("rootVpid", &vpid)?;
		}
		out.serialize_field("t_ns", &inner.t_ns)?;
		out.serialize_field("script", &text::Text(&inner.script))?;
		out.serialize_field("units", &UnitsJson(&inner.units))?;
		if !inner.diags.is_empty() {
			out.serialize_field("diags", &inner.diags)?;
		}
		let plan = if self.trailer {
			self.plan
		} else {
			artifact::SealPlan::default()
		};
		let truncated = if self.trailer {
			inner.journal.lost() || plan.cut != 0 || plan.trim != 0
		} else {
			out.serialize_field("history", &inner.journal.entries)?;
			inner.journal.starts_late()
		};
		if truncated {
			out.serialize_field("historyTruncated", &true)?;
		}
		let dropped = inner.journal.drops_with(plan);
		if !dropped.is_empty() {
			out.serialize_field("historyDropped", &dropped)?;
		}
		let spilled = inner.journal.spilled();
		if !self.trailer && spilled != 0 {
			out.serialize_field("historySpilled", &spilled.to_string())?;
		}
		if inner.lineage_dropped != 0 {
			out.serialize_field("lineageDropped", &inner.lineage_dropped.to_string())?;
		}
		if inner.lineage_events != 0 {
			out.serialize_field("lineageEventsDropped", &inner.lineage_events.to_string())?;
		}
		if inner.units_dropped != 0 {
			out.serialize_field("unitsDropped", &inner.units_dropped.to_string())?;
		}
		out.end()
	}
}

struct UnitsJson<'a>(&'a [UnitState]);

impl Serialize for UnitsJson<'_> {
	fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
		serializer.collect_seq(self.0.iter().map(|unit| UnitJson { unit }))
	}
}

struct UnitJson<'a> {
	unit: &'a UnitState,
}

impl Serialize for UnitJson<'_> {
	fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
		let unit = self.unit;
		let mut out = serializer.serialize_struct("Unit", 5)?;
		if let Some(at) = unit.at {
			out.serialize_field("at", &at)?;
		}
		out.serialize_field("line", &unit.line)?;
		out.serialize_field("bytes", &(unit.source.len() as u32))?;
		// A cut unit has no source, and says it was cut.
		if unit.at.is_none() && !unit.cut {
			out.serialize_field("source", &text::Text(&unit.source))?;
		}
		out.serialize_field("nodes", &unit.nodes)?;
		if let Some(syntax) = &unit.syntax {
			out.serialize_field("syntax", syntax.as_ref())?;
		}
		if unit.projection != 0 {
			out.serialize_field("projection", &unit.projection)?;
		}
		if unit.callout {
			out.serialize_field("callout", &true)?;
		}
		if unit.cut {
			out.serialize_field("cut", &true)?;
		}
		out.end()
	}
}

/// Bytes of `node`'s JSON as charged to [`UNITS_BYTES`]: its derived state
/// counts at its longest name, since a later snapshot derives it again.
fn node_bytes(node: &Node) -> u64 {
	artifact::json_len(node).saturating_add(state_slack(node.state))
}

/// Bytes of `unit`'s JSON as charged to [`UNITS_BYTES`] (see
/// [`node_bytes`]).
fn unit_bytes(unit: &UnitState) -> u64 {
	unit
		.nodes
		.iter()
		.fold(artifact::json_len(&UnitJson { unit }), |bytes, node| {
			bytes.saturating_add(state_slack(node.state))
		})
}

/// How much shorter `state`'s name is than the longest (`pending`,
/// `running`, `skipped`).
const fn state_slack(state: State) -> u64 {
	match state {
		State::Ok => 5,
		State::Fail => 3,
		State::Pending | State::Running | State::Skipped => 0,
	}
}

/// A node record, where it is, and whether its kind is still the
/// placeholder default.
struct NodeSlot<'a> {
	node:       &'a mut Node,
	unit:       usize,
	id:         usize,
	kind_unset: bool,
}

/// `a` cut to [`ARG_BYTES`].
fn cut(a: &BString) -> BString {
	BString::from(text::cut(a, ARG_BYTES))
}

/// Every node's state, children before parents: its own runs, else the
/// last statement child that ran, else `skipped` once the run ended.
fn derive_states(nodes: &mut [Node], kids: &[Vec<u32>], ended: bool) {
	for i in (0..nodes.len()).rev() {
		let n = &nodes[i];
		let state = if n.live > 0 {
			State::Running
		} else if n.runs > 0 {
			if n.st.is_some_and(|st| st != 0) {
				State::Fail
			} else {
				State::Ok
			}
		} else {
			let children = kids.get(i).map_or(&[][..], Vec::as_slice);
			if children
				.iter()
				.any(|&k| nodes[k as usize].state == State::Running)
			{
				State::Running
			} else if let Some(ran) = children
				.iter()
				.rev()
				.map(|&k| nodes[k as usize].state)
				.find(|s| matches!(s, State::Ok | State::Fail))
			{
				ran
			} else if ended {
				State::Skipped
			} else {
				State::Pending
			}
		};
		nodes[i].state = state;
	}
}
