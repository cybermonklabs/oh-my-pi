//! Replay of a trace artifact read through its seek index.
//!
//! Events are read one bounded page at a time, through the same reduction as
//! a journal held whole. A few reductions kept at evenly spaced cursors bound
//! how many events any move, backward too, reduces again.
use std::path::Path;

use super::{
	Options, StoredVisualization, VizError, printer,
	runtime::{Reducer, Runtime, Window},
};
use crate::bash::{
	ids::Vpid,
	trace::{artifact_read::ArtifactSource, history::HistoryData},
};

/// Most reduction checkpoints a replay keeps.
pub const CHECKPOINTS: usize = 8;
/// Fewest events between two checkpoints.
pub const CHECKPOINT_SPACING: usize = 4096;
/// Most heap bytes the checkpoints take together, as
/// [`Reducer::heap_bytes`] estimates them.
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

/// Copies of the reduction at multiples of a spacing, taken as reductions
/// pass them, so a move to any cursor reduces at most one spacing of events:
/// from the newest checkpoint at or before it. The spacing is the
/// artifact's length over [`CHECKPOINTS`], at least [`CHECKPOINT_SPACING`];
/// past [`CHECKPOINT_BYTES`] it doubles and every other checkpoint goes.
struct Checkpoints {
	/// Events between two checkpoints.
	spacing: usize,
	/// The checkpoints, by cursor.
	states:  Vec<Reducer>,
	/// Their heap bytes, estimated.
	bytes:   usize,
}

impl Checkpoints {
	fn new(length: usize) -> Self {
		Self {
			spacing: length.div_ceil(CHECKPOINTS).max(CHECKPOINT_SPACING),
			states:  Vec::new(),
			bytes:   0,
		}
	}

	/// The newest checkpoint at or before `cursor`.
	fn at_or_before(&self, cursor: usize) -> Option<&Reducer> {
		let after = self
			.states
			.partition_point(|state| state.applied() <= cursor);
		after.checked_sub(1).map(|index| &self.states[index])
	}

	/// Keep a copy of `reducer` when it stands on a multiple of the spacing
	/// that has no checkpoint yet.
	fn offer(&mut self, reducer: &Reducer) {
		let applied = reducer.applied();
		if applied == 0 || !applied.is_multiple_of(self.spacing) {
			return;
		}
		let at = self
			.states
			.partition_point(|state| state.applied() < applied);
		if self
			.states
			.get(at)
			.is_some_and(|state| state.applied() == applied)
		{
			return;
		}
		let state = reducer.clone();
		self.bytes += state.heap_bytes();
		self.states.insert(at, state);
		while self.bytes > CHECKPOINT_BYTES {
			self.spacing = self.spacing.saturating_mul(2);
			let spacing = self.spacing;
			self
				.states
				.retain(|state| state.applied().is_multiple_of(spacing));
			self.bytes = self.states.iter().map(Reducer::heap_bytes).sum();
		}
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
		let checkpoints = Checkpoints::new(usize::try_from(source.len()).unwrap_or(usize::MAX));
		Ok(Self {
			source,
			stored,
			reducer: None,
			checkpoints,
			reduced: 0,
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
	/// one backward, at most one checkpoint spacing.
	pub const fn reduced(&self) -> u64 {
		self.reduced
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
		let trace = &self.stored.trace;
		let (status, t_ns, truncated) = (trace.status, trace.t_ns, trace.history_truncated);
		let root_vpid = if let RootVpid::Resolved(root_vpid) = self.root_vpid {
			root_vpid
		} else {
			let root_vpid = match trace.root_vpid {
				Some(vpid) => Some(vpid),
				None if !truncated => self.first_run_start_vpid()?,
				None => None,
			};
			self.root_vpid = RootVpid::Resolved(root_vpid);
			root_vpid
		};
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
		let stored = &self.stored;
		self.source.visit(start as u64, cursor as u64, |event| {
			reducer.apply(stored, &analysis, &event);
			checkpoints.offer(&reducer);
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
			truncated,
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
		self.source.visit(0, self.source.len(), |event| {
			if matches!(event.data, HistoryData::RunStart) {
				found = Some(event.vpid);
				return false;
			}
			true
		})?;
		Ok(found.flatten())
	}
}
