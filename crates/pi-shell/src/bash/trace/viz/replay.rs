//! Replay of a trace artifact read through its seek index.
//!
//! Events are read one bounded page at a time, through the same reduction as
//! a journal held whole. Reductions kept at cursors spaced by the bytes of
//! event JSON between them (checkpoints) bound how much any move, backward
//! too, reduces again. [`HistoryReplay::prepare`] takes every checkpoint in
//! one pass, off the JS thread when the host opens the replay that way.
use std::{collections::HashSet, path::Path};

use super::{
	Options, StoredVisualization, VizError, printer,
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
/// newest checkpoint at or before it, however long the artifact. Past
/// [`CHECKPOINT_BYTES`] the stride doubles and every other checkpoint goes.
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
	/// cursor has no checkpoint yet.
	fn offer(&mut self, reducer: &Reducer, before: u64, after: u64) {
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

	/// Events the last presentation reduced: a move forward reduces the
	/// events it passes, from the current reduction or a later checkpoint;
	/// one backward, at most one checkpoint stride.
	pub const fn reduced(&self) -> u64 {
		self.reduced
	}

	/// Whether [`Self::prepare`] took every checkpoint: then no move reduces
	/// more than one stride.
	pub const fn prepared(&self) -> bool {
		self.prepared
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
		let length = usize::try_from(self.source.len())
			.map_err(|_| VizError("trace artifact is too long for this platform".into()))?;
		let root_vpid = self.root_vpid()?;
		let analysis = printer::analyzed(&self.stored);
		let mut reducer = match self.reducer.take() {
			Some(reducer) if reducer.applied() <= length => reducer,
			_ => Reducer::new(root_vpid),
		};
		let start = reducer.applied();
		let mut last = start
			.checked_sub(1)
			.map(|index| self.source.record(index as u64))
			.transpose()?;
		let checkpoints = &mut self.checkpoints;
		let stored = &self.stored;
		self
			.source
			.visit(start as u64, length as u64, |event, record| {
				let before = weight(reducer.applied(), last);
				reducer.apply(stored, &analysis, &event);
				last = Some(record);
				checkpoints.offer(&reducer, before, weight(reducer.applied(), last));
				true
			})?;
		self.reducer = Some(reducer);
		self.prepared = true;
		Ok(())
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
		let length = usize::try_from(self.source.len())
			.map_err(|_| VizError("trace artifact is too long for this platform".into()))?;
		let root_vpid = self.root_vpid()?;
		let trace = &self.stored.trace;
		let (status, t_ns, lost) = (trace.status, trace.t_ns, trace.lost());
		let cursor = if let Some(seq) = options.cursor_seq {
			self.count_through_seq(seq)? as usize
		} else {
			options.cursor.unwrap_or(length).min(length)
		};
		let duration_ns = match length.checked_sub(1) {
			Some(last) => self.source.record(last as u64)?.t_ns.max(t_ns),
			None => t_ns,
		};
		let analysis = printer::analyzed(&self.stored);
		let checkpoints = &mut self.checkpoints;
		let mut reducer = match self.reducer.take() {
			Some(reducer) if reducer.applied() <= cursor => match checkpoints.at_or_before(cursor) {
				Some(checkpoint) if checkpoint.applied() > reducer.applied() => checkpoint.clone(),
				_ => reducer,
			},
			_ => checkpoints
				.at_or_before(cursor)
				.cloned()
				.unwrap_or_else(|| Reducer::new(root_vpid)),
		};
		let start = reducer.applied();
		let mut last = start
			.checked_sub(1)
			.map(|index| self.source.record(index as u64))
			.transpose()?;
		let stored = &self.stored;
		self
			.source
			.visit(start as u64, cursor as u64, |event, record| {
				let before = weight(reducer.applied(), last);
				reducer.apply(stored, &analysis, &event);
				last = Some(record);
				checkpoints.offer(&reducer, before, weight(reducer.applied(), last));
				true
			})?;
		self.reduced = (reducer.applied() - start) as u64;
		if reducer.applied() != cursor {
			return Err(VizError(format!(
				"trace artifact ended at event {} of {cursor}",
				reducer.applied()
			)));
		}
		let window = Window {
			length,
			cursor,
			replay: options.cursor.is_some() || options.cursor_seq.is_some(),
			duration_ns,
			status,
			t_ns,
			trimmed: lost,
		};
		let json = {
			let runtime = Runtime::finish(&self.stored, &analysis, &reducer, &window);
			serde_json::to_string(&printer::render(&self.stored, &runtime, options))?
		};
		self.reducer = Some(reducer);
		Ok(json)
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
