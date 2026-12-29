//! Replay of a trace artifact read through its seek index.
//!
//! Events are read one bounded page at a time, through the same reduction as
//! a journal held whole. Reductions kept at cursors spaced by the weight of
//! the events between them (checkpoints) bound how much a move, backward
//! too, reduces again. [`HistoryReplay::prepare`] takes every checkpoint in
//! one pass, off the JS thread when the host opens the replay that way. A
//! host that must not block longer than it allows reduces toward a far
//! cursor in slices ([`HistoryReplay::reduce_toward`]) and shows the
//! checkpoint before it meanwhile
//! ([`HistoryReplay::checkpoint_presentation_json`]).
use std::{collections::HashSet, path::Path};

use super::{
	Options, StoredVisualization, VizError,
	analysis::Analysis,
	printer,
	runtime::{Reducer, Runtime, Window},
};
use crate::bash::{
	ids::Vpid,
	trace::{artifact::Record, artifact_read::ArtifactSource, history::HistoryData},
};

/// The weight of the events between two checkpoints at first: each event
/// weighs the bytes of its JSON (the parse a reduction does) plus
/// [`EVENT_WEIGHT`].
pub const CHECKPOINT_STRIDE: u64 = 2 * 1024 * 1024;
/// What one event weighs besides its JSON bytes: the reduction's own work.
pub const EVENT_WEIGHT: u64 = 64;
/// Most heap bytes the checkpoints take together, as
/// [`Reducer::heap_bytes`] estimates them; past it the stride doubles and
/// every other checkpoint goes.
///
/// The estimate counts each chunk the checkpoints share once. A checkpoint
/// owns its per-node tables, the commands then running and a pointer per
/// chunk it shares; the shared chunks hold the newest output and the
/// setters, frames and `if` arms still kept, so the budget fills with the
/// run's distinct output and table records, not with its length:
/// output-heavy runs fill it soonest.
pub const CHECKPOINT_BYTES: usize = 32 * 1024 * 1024;

impl From<std::io::Error> for VizError {
	fn from(error: std::io::Error) -> Self {
		Self(error.to_string())
	}
}

/// A replay's root vproc. Finding it can read the artifact's events, so
/// the first presentation does it.
#[derive(Clone, Copy)]
enum RootVpid {
	/// Not looked up yet.
	Unresolved,
	/// Looked up: `None` when the trace names no root run.
	Resolved(Option<Vpid>),
}

/// What one reduction toward a cursor may do before it stops short of it
/// ([`HistoryReplay::reduce_toward`]): the weight of the events it reduces
/// ([`weight`]) and how many. It always reduces one event at least.
#[derive(Clone, Copy)]
pub struct Work {
	/// Weight of the events it may reduce.
	pub weight: u64,
	/// Events it may reduce.
	pub events: u64,
}

impl Work {
	/// No limit: reduce to the cursor.
	pub const ALL: Self = Self { weight: u64::MAX, events: u64::MAX };
}

/// The weight of the events before cursor `cursor`, whose last event's
/// record is `last` ([`CHECKPOINT_STRIDE`]): its end in the artifact plus
/// [`EVENT_WEIGHT`] per event.
const fn weight(cursor: usize, last: Option<Record>) -> u64 {
	let end = match last {
		Some(record) => record.end(),
		None => 0,
	};
	end.saturating_add((cursor as u64).saturating_mul(EVENT_WEIGHT))
}

/// Copies of the reduction, taken as reductions pass them: at each cursor
/// whose event crosses a multiple of the stride in weight ([`weight`]), so a
/// move to any cursor reduces at most one stride of event weight from the
/// newest checkpoint at or before it. Past [`CHECKPOINT_BYTES`] the stride
/// doubles and every other checkpoint goes.
struct Checkpoints {
	/// Weight between two checkpoints.
	stride: u64,
	/// The checkpoints, by cursor, each with the weight before its last
	/// event and after it.
	states: Vec<(u64, u64, Reducer)>,
	/// Their heap bytes, estimated.
	bytes:  usize,
}

impl Checkpoints {
	const fn new() -> Self {
		Self { stride: CHECKPOINT_STRIDE, states: Vec::new(), bytes: 0 }
	}

	/// The newest checkpoint at or before `cursor`.
	fn at_or_before(&self, cursor: usize) -> Option<&Reducer> {
		let after = self
			.states
			.partition_point(|(.., state)| state.applied() <= cursor);
		after.checked_sub(1).map(|index| &self.states[index].2)
	}

	/// Keep a copy of `reducer` when its last event, which took the weight
	/// from `before` to `after`, crossed a multiple of the stride, and that
	/// cursor has no checkpoint yet. The reducer's output freezes first, so
	/// the copy shares it instead of owning its open chunk.
	fn offer(&mut self, reducer: &mut Reducer, before: u64, after: u64) {
		let stride = self.stride;
		let applied = reducer.applied();
		if applied == 0 || before / stride == after / stride {
			return;
		}
		let at = self
			.states
			.partition_point(|(.., state)| state.applied() < applied);
		if self
			.states
			.get(at)
			.is_some_and(|(.., state)| state.applied() == applied)
		{
			return;
		}
		reducer.freeze_output();
		self.states.insert(at, (before, after, reducer.clone()));
		self.bytes = self.measure();
		while self.bytes > CHECKPOINT_BYTES {
			self.stride = self.stride.saturating_mul(2);
			let stride = self.stride;
			self
				.states
				.retain(|(before, after, _)| before / stride != after / stride);
			self.bytes = self.measure();
		}
	}

	/// Heap bytes of the checkpoints: what each holds alone, and each chunk
	/// they share (of output or of a table) once.
	fn measure(&self) -> usize {
		let mut seen = HashSet::new();
		self
			.states
			.iter()
			.map(|(.., state)| {
				let shared: usize = state
					.shared()
					.filter(|&(at, _)| seen.insert(at))
					.map(|(_, bytes)| bytes)
					.sum();
				state.heap_bytes() + shared
			})
			.sum()
	}
}

/// A sealed trace artifact presented at any cursor. Holds the trace's
/// source units, one reduction state, a few checkpoints and one page of
/// events; never the artifact's whole history.
pub struct HistoryReplay {
	source:      ArtifactSource,
	/// The trace's fields besides history: script, units and its scalars.
	stored:      StoredVisualization,
	/// The reduction at the last presented cursor.
	reducer:     Option<Reducer>,
	checkpoints: Checkpoints,
	/// Events the last presentation reduced.
	reduced:     u64,
	/// [`Self::prepare`] took every checkpoint.
	prepared:    bool,
	/// The root vproc, once resolved.
	root_vpid:   RootVpid,
}

impl HistoryReplay {
	/// Open a sealed artifact through its index as given: a bounded read
	/// from the artifact's end finds and checks its trailer, then every index
	/// record is checked against the artifact. Reads no event.
	///
	/// # Errors
	/// Either file is unreadable, the artifact's start or trailer is
	/// malformed, an index record does not match the artifact, or the trailer
	/// is not a trace; the message names the damage.
	pub fn open(history_path: &Path, index_path: &Path) -> Result<Self, VizError> {
		let source = ArtifactSource::open(history_path, index_path)
			.map_err(|error| VizError(error.message(history_path, index_path)))?;
		Self::new(source, history_path)
	}

	/// As [`Self::open`]; when the index is absent, empty or damaged, or the
	/// artifact was saved before seek indexes, one streaming pass over the
	/// artifact rebuilds the index ([`Self::index_rebuilt`] says why).
	///
	/// # Errors
	/// The artifact is unreadable or is not one whole trace; the message
	/// names the damage.
	pub fn open_rebuilding(
		history_path: &Path,
		index_path: Option<&Path>,
	) -> Result<Self, VizError> {
		let source = ArtifactSource::open_or_rebuild(history_path, index_path).map_err(VizError)?;
		Self::new(source, history_path)
	}

	fn new(source: ArtifactSource, history_path: &Path) -> Result<Self, VizError> {
		let stored = StoredVisualization::from_snapshot_json(source.header()).map_err(|error| {
			VizError(format!(
				"trace artifact {}: its fields besides history are not a trace: {error}",
				history_path.display()
			))
		})?;
		Ok(Self {
			source,
			stored,
			reducer: None,
			checkpoints: Checkpoints::new(),
			reduced: 0,
			prepared: false,
			root_vpid: RootVpid::Unresolved,
		})
	}

	/// Events in the artifact.
	pub const fn len(&self) -> u64 {
		self.source.len()
	}

	/// Whether the artifact holds no events.
	pub const fn is_empty(&self) -> bool {
		self.source.is_empty()
	}

	/// The trace as a `ShellTrace` JSON object without `history`.
	pub fn header(&self) -> &str {
		self.source.header()
	}

	/// Why the index was rebuilt; `None` when the given one was used.
	pub fn index_rebuilt(&self) -> Option<&str> {
		self.source.rebuilt()
	}

	/// Events the last presentation (or [`Self::reduce_toward`]) reduced: a
	/// move forward reduces the events it passes, from the current reduction
	/// or a later checkpoint; one backward, at most one checkpoint stride.
	pub const fn reduced(&self) -> u64 {
		self.reduced
	}

	/// Whether [`Self::prepare`] took every checkpoint: then no move reduces
	/// more than one stride.
	pub const fn prepared(&self) -> bool {
		self.prepared
	}

	/// The checkpoints held now: how many, the weight between two of them
	/// ([`CHECKPOINT_STRIDE`] until the budget fills), and the heap bytes
	/// they are measured at (at most [`CHECKPOINT_BYTES`]).
	pub const fn checkpoints(&self) -> (usize, u64, usize) {
		let checkpoints = &self.checkpoints;
		(checkpoints.states.len(), checkpoints.stride, checkpoints.bytes)
	}

	/// The weight ([`weight`]) of the events a presentation at `cursor`
	/// would reduce now: from the current reduction or the newest checkpoint
	/// at or before it, whichever is nearer, else from the first event. Reads
	/// two index records.
	///
	/// # Errors
	/// An index record cannot be read.
	pub fn pending_weight(&self, cursor: u64) -> Result<u64, VizError> {
		let cursor = usize::try_from(cursor.min(self.source.len())).unwrap_or(usize::MAX);
		let checkpoint = self
			.checkpoints
			.at_or_before(cursor)
			.map_or(0, Reducer::applied);
		let start = match &self.reducer {
			Some(reducer) if reducer.applied() <= cursor => reducer.applied().max(checkpoint),
			_ => checkpoint,
		};
		let weight_at = |count: usize| -> Result<u64, VizError> {
			let last = count
				.checked_sub(1)
				.map(|index| self.source.record(index as u64))
				.transpose()?;
			Ok(weight(count, last))
		};
		Ok(weight_at(cursor)?.saturating_sub(weight_at(start)?))
	}

	/// Reduce from the current reduction to the artifact's end in one pass,
	/// taking every checkpoint on the way, so no later move (backward or
	/// forward) reduces more than one stride. The host runs it off the JS
	/// thread when it opens the replay there.
	///
	/// # Errors
	/// A read fails, or an event does not parse.
	pub fn prepare(&mut self) -> Result<(), VizError> {
		let length = self.length()?;
		let root_vpid = self.root_vpid()?;
		let analysis = printer::analyzed(&self.stored);
		let mut reducer = match self.reducer.take() {
			Some(reducer) if reducer.applied() <= length => reducer,
			_ => Reducer::new(root_vpid),
		};
		self.reduce(&mut reducer, &analysis, length, Work::ALL)?;
		self.reducer = Some(reducer);
		self.prepared = true;
		Ok(())
	}

	/// Events in the artifact, as a count this platform holds.
	fn length(&self) -> Result<usize, VizError> {
		usize::try_from(self.source.len())
			.map_err(|_| VizError("trace artifact is too long for this platform".into()))
	}

	/// The cursor `options` asks for: its `cursor_seq` counted through the
	/// index, else its `cursor`, else the end.
	fn target(&self, options: &Options, length: usize) -> Result<usize, VizError> {
		Ok(if let Some(seq) = options.cursor_seq {
			self.count_through_seq(seq)? as usize
		} else {
			options.cursor.unwrap_or(length).min(length)
		})
	}

	/// The reduction a move to `cursor` starts from: the current one when it
	/// is at or before `cursor` and no checkpoint is nearer, else the newest
	/// checkpoint at or before it, else the first event's.
	fn start(&mut self, cursor: usize, root_vpid: Option<Vpid>) -> Reducer {
		let checkpoints = &self.checkpoints;
		match self.reducer.take() {
			Some(reducer) if reducer.applied() <= cursor => match checkpoints.at_or_before(cursor) {
				Some(checkpoint) if checkpoint.applied() > reducer.applied() => checkpoint.clone(),
				_ => reducer,
			},
			_ => checkpoints
				.at_or_before(cursor)
				.cloned()
				.unwrap_or_else(|| Reducer::new(root_vpid)),
		}
	}

	/// Reduce `reducer` toward `cursor`, taking checkpoints as it passes
	/// them, until it stands at `cursor` or it has done `limit`'s work (one
	/// event at least). Returns the events it reduced.
	///
	/// # Errors
	/// A read fails, an event does not parse, or the artifact ends before
	/// `cursor`.
	fn reduce(
		&mut self,
		reducer: &mut Reducer,
		analysis: &Analysis,
		cursor: usize,
		limit: Work,
	) -> Result<u64, VizError> {
		let start = reducer.applied();
		let mut last = start
			.checked_sub(1)
			.map(|index| self.source.record(index as u64))
			.transpose()?;
		let from = weight(start, last);
		let mut stopped = false;
		let checkpoints = &mut self.checkpoints;
		let stored = &self.stored;
		self
			.source
			.visit(start as u64, cursor as u64, |event, record| {
				let before = weight(reducer.applied(), last);
				reducer.apply(stored, analysis, &event);
				last = Some(record);
				let after = weight(reducer.applied(), last);
				checkpoints.offer(reducer, before, after);
				stopped = after.saturating_sub(from) >= limit.weight
					|| (reducer.applied() - start) as u64 >= limit.events;
				!stopped
			})?;
		if !stopped && reducer.applied() != cursor {
			return Err(VizError(format!(
				"trace artifact ended at event {} of {cursor}",
				reducer.applied()
			)));
		}
		Ok((reducer.applied() - start) as u64)
	}

	/// `reducer`, standing at its cursor, as a presentation.
	///
	/// # Errors
	/// The last index record cannot be read, or serialization fails.
	fn render(
		&self,
		reducer: &Reducer,
		analysis: &Analysis,
		length: usize,
		options: &Options,
	) -> Result<String, VizError> {
		let trace = &self.stored.trace;
		let duration_ns = match length.checked_sub(1) {
			Some(last) => self.source.record(last as u64)?.t_ns.max(trace.t_ns),
			None => trace.t_ns,
		};
		let window = Window {
			length,
			cursor: reducer.applied(),
			replay: options.cursor.is_some() || options.cursor_seq.is_some(),
			duration_ns,
			status: trace.status,
			t_ns: trace.t_ns,
			trimmed: trace.lost(),
		};
		let runtime = Runtime::finish(&self.stored, analysis, reducer, &window);
		Ok(serde_json::to_string(&printer::render(&self.stored, &runtime, options))?)
	}

	/// The replay's root vproc: the trace's, else (for a trace from its
	/// first event) the first `RunStart`'s, found once.
	fn root_vpid(&mut self) -> Result<Option<Vpid>, VizError> {
		if let RootVpid::Resolved(root_vpid) = self.root_vpid {
			return Ok(root_vpid);
		}
		let trace = &self.stored.trace;
		let root_vpid = match trace.root_vpid {
			Some(vpid) => Some(vpid),
			None if !trace.history_truncated => self.first_run_start_vpid()?,
			None => None,
		};
		self.root_vpid = RootVpid::Resolved(root_vpid);
		Ok(root_vpid)
	}

	/// Measured ns since `RunStart` of event `index`.
	///
	/// # Errors
	/// `index` is past the end, or the read fails.
	pub fn t_ns(&self, index: u64) -> Result<u64, VizError> {
		Ok(self.source.record(index)?.t_ns)
	}

	/// The trace revision of event `index`.
	///
	/// # Errors
	/// `index` is past the end, or the read fails.
	pub fn seq(&self, index: u64) -> Result<u64, VizError> {
		Ok(self.source.record(index)?.seq)
	}

	/// How many events have a seq at most `seq` (seqs never decrease along
	/// a journal).
	///
	/// # Errors
	/// A read fails.
	pub fn count_through_seq(&self, seq: u64) -> Result<u64, VizError> {
		let (mut low, mut high) = (0, self.source.len());
		while low < high {
			let middle = low + (high - low) / 2;
			if self.source.record(middle)?.seq <= seq {
				low = middle + 1;
			} else {
				high = middle;
			}
		}
		Ok(low)
	}

	/// From `cursor`, the cursor past every following event whose `t_ns` is
	/// at most `ns`.
	///
	/// # Errors
	/// A read fails.
	pub fn advance(&self, cursor: u64, ns: u64) -> Result<u64, VizError> {
		const PAGE: u64 = 4096;
		let mut cursor = cursor.min(self.source.len());
		while cursor < self.source.len() {
			let records = self.source.records(cursor, PAGE)?;
			let passed = records
				.iter()
				.take_while(|record| record.t_ns <= ns)
				.count();
			cursor += passed as u64;
			if passed < records.len() {
				break;
			}
		}
		Ok(cursor)
	}

	/// As [`StoredVisualization::presentation_json`] over the whole
	/// artifact. A move reduces from the current reduction when it is at or
	/// before the cursor, else (or when one is nearer) from the newest
	/// checkpoint at or before it, else from the first event.
	///
	/// # Errors
	/// A read fails, an event does not parse, or serialization fails.
	pub fn presentation_json(&mut self, options: &Options) -> Result<String, VizError> {
		let length = self.length()?;
		let root_vpid = self.root_vpid()?;
		let cursor = self.target(options, length)?;
		let analysis = printer::analyzed(&self.stored);
		let mut reducer = self.start(cursor, root_vpid);
		self.reduced = self.reduce(&mut reducer, &analysis, cursor, Work::ALL)?;
		let json = self.render(&reducer, &analysis, length, options)?;
		self.reducer = Some(reducer);
		Ok(json)
	}

	/// Reduce toward `cursor` from where a presentation there would start
	/// ([`Self::presentation_json`]), stopping once it has done `limit`'s
	/// work (one event at least). The state it reaches is the replay's, so
	/// the next call, or a presentation at `cursor`, goes on from it. Returns
	/// whether the state stands at `cursor`: a host that must not block for
	/// more than `limit` takes calls one at a time until it does, then
	/// presents.
	///
	/// # Errors
	/// A read fails, an event does not parse, or the artifact ends first.
	pub fn reduce_toward(&mut self, cursor: u64, limit: Work) -> Result<bool, VizError> {
		let length = self.length()?;
		let root_vpid = self.root_vpid()?;
		let cursor = usize::try_from(cursor).unwrap_or(usize::MAX).min(length);
		let analysis = printer::analyzed(&self.stored);
		let mut reducer = self.start(cursor, root_vpid);
		self.reduced = self.reduce(&mut reducer, &analysis, cursor, limit)?;
		let done = reducer.applied() == cursor;
		self.reducer = Some(reducer);
		Ok(done)
	}

	/// As [`Self::presentation_json`], of the newest checkpoint at or before
	/// the cursor `options` asks for (the first event's state when none is):
	/// it reduces nothing and leaves the replay's state as it is, so a host
	/// reducing toward that cursor in slices ([`Self::reduce_toward`]) shows
	/// it meanwhile. Its `timeline.cursor` is the checkpoint's.
	///
	/// # Errors
	/// An index record cannot be read, or serialization fails.
	pub fn checkpoint_presentation_json(&mut self, options: &Options) -> Result<String, VizError> {
		let length = self.length()?;
		let root_vpid = self.root_vpid()?;
		let cursor = self.target(options, length)?;
		let analysis = printer::analyzed(&self.stored);
		let first;
		let checkpoint = if let Some(checkpoint) = self.checkpoints.at_or_before(cursor) {
			checkpoint
		} else {
			first = Reducer::new(root_vpid);
			&first
		};
		self.render(checkpoint, &analysis, length, options)
	}

	/// The vproc of the first `RunStart`, as a whole journal finds its root
	/// when the trace names none.
	fn first_run_start_vpid(&self) -> Result<Option<Vpid>, VizError> {
		let mut found = None;
		self.source.visit(0, self.source.len(), |event, _| {
			if matches!(event.data, HistoryData::RunStart) {
				found = Some(event.vpid);
				return false;
			}
			true
		})?;
		Ok(found.flatten())
	}
}
