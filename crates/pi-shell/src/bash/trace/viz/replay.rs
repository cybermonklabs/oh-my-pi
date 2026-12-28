//! Replay of a sealed trace artifact read through its index, one bounded
//! page of events at a time, through the same reduction as a journal held
//! whole.
use std::path::Path;

use super::{
	Options, StoredVisualization, VizError, printer,
	runtime::{Reducer, Runtime, Window},
};
use crate::bash::{
	ids::Vpid,
	trace::{artifact::ArtifactReader, history::HistoryData},
};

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

/// A sealed trace artifact presented at any cursor. Holds the trailer's
/// source units, one reduction state and one page of events; never the
/// artifact's whole history.
pub struct HistoryReplay {
	reader:    ArtifactReader,
	/// The trailer: script, units and the trace's scalars, no history.
	stored:    StoredVisualization,
	/// The reduction at the last presented cursor.
	reducer:   Option<Reducer>,
	/// The root vproc, once resolved.
	root_vpid: RootVpid,
}

impl HistoryReplay {
	/// Open a sealed artifact through its index; reads the trailer, never
	/// the events.
	///
	/// # Errors
	/// Either file is unreadable or malformed, or the trailer is not a trace.
	pub fn open(history_path: &Path, index_path: &Path) -> Result<Self, VizError> {
		let reader = ArtifactReader::open(history_path, index_path).map_err(VizError)?;
		let stored = StoredVisualization::from_snapshot_json(reader.header())?;
		Ok(Self { reader, stored, reducer: None, root_vpid: RootVpid::Unresolved })
	}

	/// Events in the artifact.
	pub const fn len(&self) -> u64 {
		self.reader.len()
	}

	/// Whether the artifact holds no events.
	pub const fn is_empty(&self) -> bool {
		self.reader.is_empty()
	}

	/// The trailer: a `ShellTrace` JSON object without `history`.
	pub fn header(&self) -> &str {
		self.reader.header()
	}

	/// Measured ns since `RunStart` of event `index`.
	///
	/// # Errors
	/// `index` is past the end, or the read fails.
	pub fn t_ns(&self, index: u64) -> Result<u64, VizError> {
		Ok(self.reader.record(index)?.t_ns)
	}

	/// The trace revision of event `index`.
	///
	/// # Errors
	/// `index` is past the end, or the read fails.
	pub fn seq(&self, index: u64) -> Result<u64, VizError> {
		Ok(self.reader.record(index)?.seq)
	}

	/// How many events have a seq at most `seq` (seqs never decrease along
	/// a journal).
	///
	/// # Errors
	/// A read fails.
	pub fn count_through_seq(&self, seq: u64) -> Result<u64, VizError> {
		let (mut low, mut high) = (0, self.reader.len());
		while low < high {
			let middle = low + (high - low) / 2;
			if self.reader.record(middle)?.seq <= seq {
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
		let mut cursor = cursor.min(self.reader.len());
		while cursor < self.reader.len() {
			let records = self.reader.records(cursor, PAGE)?;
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
	/// artifact. A forward move applies only the new events; a backward one
	/// reduces again from the first.
	///
	/// # Errors
	/// A read fails, an event does not parse, or serialization fails.
	pub fn presentation_json(&mut self, options: &Options) -> Result<String, VizError> {
		let length = usize::try_from(self.reader.len())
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
			Some(last) => self.reader.record(last as u64)?.t_ns.max(t_ns),
			None => t_ns,
		};
		let analysis = printer::analyzed(&self.stored);
		let mut reducer = match self.reducer.take() {
			Some(reducer) if reducer.applied() <= cursor => reducer,
			_ => Reducer::new(root_vpid),
		};
		let stored = &self.stored;
		self
			.reader
			.visit(reducer.applied() as u64, cursor as u64, |event| {
				reducer.apply(stored, &analysis, &event);
				true
			})?;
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
		self.reader.visit(0, self.reader.len(), |event| {
			if matches!(event.data, HistoryData::RunStart) {
				found = Some(event.vpid);
				return false;
			}
			true
		})?;
		Ok(found.flatten())
	}
}
