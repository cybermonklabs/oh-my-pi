//! Native visualization of canonical bash syntax and actual trace events.
pub(crate) mod analysis;
pub(crate) mod embedded;
pub mod model;
pub(crate) mod printer;
pub(crate) mod raw;
pub mod replay;
pub(crate) mod runtime;
pub(crate) mod source;
pub(crate) mod words;

use bstr::{BStr, BString};
pub use model::Options;
pub use replay::{HistoryReplay, Work};
use runtime::{Reducer, Runtime, SourceUnit, VizSource, Window};
use serde::Deserialize;

use super::{
	Inner, Node,
	artifact_read::{Fault, ReadError},
	history::{HistoryData, HistoryDrop, HistoryEvent},
	syntax::{RootKind, SyntaxTree, UnitSyntax},
};
use crate::bash::{
	ids::{ModeId, Vpid},
	ir,
};

#[cfg(test)]
mod runtime_tests;

/// Invalid persisted syntax, trace JSON, or presentation serialization; or
/// a trace artifact read that failed ([`Self::unreadable`] says how).
#[derive(Debug)]
pub struct VizError {
	message: String,
	fault:   Fault,
}
impl VizError {
	/// The damage `message` names.
	pub(crate) const fn damaged(message: String) -> Self {
		Self { message, fault: Fault::Damaged }
	}

	/// Whether the system refused a read of the trace artifact or its index
	/// (an OS error: no such file, no free file handles), so another read
	/// may succeed; false when the bytes are not a whole trace.
	pub fn unreadable(&self) -> bool {
		self.fault == Fault::Unreadable
	}
}
impl std::fmt::Display for VizError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str(&self.message)
	}
}
impl std::error::Error for VizError {}
impl From<serde_json::Error> for VizError {
	fn from(error: serde_json::Error) -> Self {
		Self::damaged(error.to_string())
	}
}
impl From<ReadError> for VizError {
	fn from(error: ReadError) -> Self {
		Self { message: error.message, fault: error.fault }
	}
}

impl VizSource for Inner {
	fn script(&self) -> &BStr {
		BStr::new(&self.script)
	}

	fn unit_count(&self) -> usize {
		self.units.len()
	}

	fn unit(&self, index: usize) -> Option<SourceUnit<'_>> {
		let unit = self.units.get(index)?;
		Some(SourceUnit {
			index:      index as u32,
			source:     BStr::new(&unit.source),
			at:         unit.at,
			line:       unit.line,
			syntax:     unit.syntax.as_deref(),
			projection: unit.projection,
			nodes:      &unit.nodes,
			callout:    unit.callout,
			cut:        unit.cut,
		})
	}

	fn cache(&self) -> &printer::Cache {
		&self.viz_cache
	}
}

pub(super) fn live(inner: &Inner, options: &Options) -> Result<String, VizError> {
	Ok(serde_json::to_string(&present_history(
		inner,
		inner.journal.entries.iter(),
		options,
		inner.status,
		inner.root_vpid,
		inner.t_ns,
		inner.journal.starts_late(),
		inner.journal.lost() || inner.lineage_events != 0,
	))?)
}

/// Present `history`, a journal held whole in memory, through the one
/// reduction a paged replay ([`HistoryReplay`]) also applies. `truncated`:
/// the journal starts after the run's first event; `lost`: an event was lost
/// for good ([`runtime::Window::trimmed`]).
pub(crate) fn present_history<'h, I>(
	source: &impl VizSource,
	history: I,
	options: &Options,
	status: Option<i32>,
	root_vpid: Option<Vpid>,
	t_ns: u64,
	truncated: bool,
	lost: bool,
) -> model::Presentation
where
	I: Iterator<Item = &'h HistoryEvent> + Clone + ExactSizeIterator,
{
	let length = history.len();
	let root_vpid = root_vpid.or_else(|| {
		(!truncated)
			.then(|| {
				history
					.clone()
					.find(|event| matches!(event.data, HistoryData::RunStart))
					.and_then(|event| event.vpid)
			})
			.flatten()
	});
	let cursor = if let Some(seq) = options.cursor_seq {
		history.clone().take_while(|ev| ev.seq <= seq).count()
	} else {
		options.cursor.unwrap_or(length).min(length)
	};
	let duration_ns = history.clone().last().map_or(t_ns, |ev| ev.t_ns.max(t_ns));
	let analysis = printer::analyzed(source);
	let mut reducer = Reducer::new(root_vpid);
	for event in history.take(cursor) {
		reducer.apply(source, &analysis, event);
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
	let runtime = Runtime::finish(source, &analysis, &reducer, &window);
	printer::render(source, &runtime, options)
}

#[derive(Deserialize)]
struct StoredUnit {
	at:         Option<u32>,
	#[serde(default = "first_line")]
	line:       u32,
	bytes:      Option<u32>,
	source:     Option<BString>,
	#[serde(default)]
	nodes:      Vec<Node>,
	#[serde(default, rename = "syntax")]
	archived:   Option<Archived>,
	#[serde(skip)]
	syntax:     Option<UnitSyntax>,
	#[serde(default)]
	projection: u32,
	#[serde(default)]
	features:   u32,
	#[serde(default)]
	aliases:    Vec<(BString, BString)>,
	#[serde(default)]
	callout:    bool,
	/// Cut at the trace's limit on unit bytes: no source, nodes or syntax
	/// to restore.
	#[serde(default)]
	cut:        bool,
}
const fn first_line() -> u32 {
	1
}
/// A unit's syntax archive as saved: this build's, or (a session saved
/// before an upgrade) another build's, of which only the root kind is
/// read; that unit is parsed again from its source.
enum Archived {
	Current(UnitSyntax),
	Other(Option<RootKind>),
}
impl<'de> Deserialize<'de> for Archived {
	fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
		let encoded = String::deserialize(d)?;
		Ok(
			match UnitSyntax::deserialize(serde::de::value::StrDeserializer::<D::Error>::new(&encoded))
			{
				Ok(syntax) => Self::Current(syntax),
				Err(_) => Self::Other(UnitSyntax::archived_kind(&encoded)),
			},
		)
	}
}
#[derive(Deserialize)]
struct StoredTrace {
	script:            BString,
	#[serde(default)]
	units:             Vec<StoredUnit>,
	#[serde(default)]
	history:           Vec<HistoryEvent>,
	status:            Option<i32>,
	#[serde(rename = "rootVpid")]
	root_vpid:         Option<Vpid>,
	#[serde(default)]
	t_ns:              u64,
	#[serde(default, rename = "historyTruncated")]
	history_truncated: bool,
	/// Exact decimal strings, or a legacy number. The presentation names no
	/// drop (the host's replay notice does); a drop means it was trimmed.
	#[serde(default, rename = "historyDropped")]
	history_dropped:   Vec<HistoryDrop>,
	/// Read only for presence: events a live journal saved to its trace
	/// artifact.
	#[serde(default, rename = "historySpilled")]
	history_spilled:   Option<serde::de::IgnoredAny>,
	/// Read only for presence: events a settled preview left out.
	#[serde(default, rename = "historyCut")]
	history_cut:       Option<serde::de::IgnoredAny>,
	/// Read only for presence: events of processes the lineage tables
	/// dropped, lost for good.
	#[serde(default, rename = "lineageEventsDropped")]
	lineage_events:    Option<serde::de::IgnoredAny>,
}

impl StoredTrace {
	/// Whether an event was lost for good: a counted drop, an event of a
	/// process the lineage tables dropped, or a legacy trace that starts
	/// mid-run and counts nothing. Events a trace artifact holds
	/// (`historySpilled`) or a preview left out (`historyCut`) are not.
	const fn lost(&self) -> bool {
		!self.history_dropped.is_empty()
			|| self.lineage_events.is_some()
			|| (self.history_truncated && self.history_spilled.is_none() && self.history_cut.is_none())
	}
}

/// A persisted native trace, decoded once and sharing the same native renderer
/// as live runs.
pub struct StoredVisualization {
	trace: StoredTrace,
	cache: printer::Cache,
}
impl StoredVisualization {
	/// Restore persisted native syntax once for historical presentation.
	///
	/// # Errors
	/// Rejects malformed trace JSON, invalid source bounds, and legacy units
	/// that cannot be parsed with their retained context.
	pub fn from_snapshot_json(json: &str) -> Result<Self, VizError> {
		let mut trace: StoredTrace = serde_json::from_str(json)?;
		for unit in &mut trace.units {
			if unit.cut {
				continue;
			}
			let other = match unit.archived.take() {
				Some(Archived::Current(syntax)) => {
					unit.syntax = Some(syntax);
					None
				},
				Some(Archived::Other(kind)) => Some(kind),
				None => None,
			};
			if unit.source.is_none() {
				let at = unit.at.ok_or_else(|| {
					VizError::damaged("trace unit has neither source nor script origin".into())
				})? as usize;
				let available = trace
					.script
					.get(at..)
					.ok_or_else(|| VizError::damaged("trace unit lies outside script".into()))?;
				let bytes = if let Some(bytes) = unit.bytes {
					bytes as usize
				} else if unit.syntax.is_none() {
					let (syntax, bytes) =
						UnitSyntax::parse_boundary(available, unit.features, &unit.aliases, unit.line)
							.ok_or_else(|| {
								VizError::damaged(
									"legacy trace cannot restore its announced command without its \
									 original parser context"
										.into(),
								)
							})?;
					unit.syntax = Some(syntax);
					bytes
				} else {
					unit
						.nodes
						.iter()
						.map(|node| node.hi as usize)
						.max()
						.unwrap_or(0)
				};
				unit.source = Some(BString::from(
					available
						.get(..bytes)
						.ok_or_else(|| VizError::damaged("trace unit lies outside script".into()))?,
				));
			}
			if unit.syntax.is_none() {
				let source = unit
					.source
					.as_ref()
					.map_or_default(|source| source.as_slice());
				match other {
					// Older traces did not carry canonical syntax, and another
					// build's command list parses again the same: restore at
					// precisely the announced boundary, never by parsing the
					// not-yet-compiled remainder.
					None | Some(Some(RootKind::List)) => {
						let mut input = ir::Unit::empty(source, ModeId::Bash, unit.features);
						input.aliases = std::mem::take(&mut unit.aliases);
						input.line = unit.line;
						unit.syntax = UnitSyntax::restore(&input);
						if unit.syntax.is_none() && !unit.nodes.is_empty() && other.is_none() {
							return Err(VizError::damaged(
								"legacy trace cannot restore its announced command without its original \
								 parser context"
									.into(),
							));
						}
					},
					// Another build's run-time parsed text: a here-document
					// body, as this build parses one (an arithmetic operand,
					// the other kind, rarely is a unit of its own).
					Some(Some(RootKind::Word)) => {
						unit.syntax = crate::bash::syntax::parse_text(
							source,
							crate::bash::syntax::Features::NONE,
							crate::bash::syntax::TextMode::HereDoc,
						)
						.ok()
						.map(|(tree, root)| {
							UnitSyntax::new(0, SyntaxTree::from_word(tree, root))
								.with_context(ModeId::Bash, unit.features)
						});
					},
					// A function body compiled on use, or no readable header:
					// drawn without syntax rather than failing the trace.
					Some(_) => {},
				}
			}
		}
		Ok(Self { trace, cache: printer::Cache::default() })
	}

	/// Serialize semantic rows over the selected real journal prefix.
	///
	/// # Errors
	/// Reports JSON serialization failures.
	pub fn presentation_json(&self, options: &Options) -> Result<String, VizError> {
		let trace = &self.trace;
		Ok(serde_json::to_string(&present_history(
			self,
			trace.history.iter(),
			options,
			trace.status,
			trace.root_vpid,
			trace.t_ns,
			trace.history_truncated,
			trace.lost(),
		))?)
	}
}
impl VizSource for StoredVisualization {
	fn script(&self) -> &BStr {
		BStr::new(&self.trace.script)
	}

	fn unit_count(&self) -> usize {
		self.trace.units.len()
	}

	fn unit(&self, index: usize) -> Option<SourceUnit<'_>> {
		let unit = self.trace.units.get(index)?;
		Some(SourceUnit {
			index:      index as u32,
			source:     BStr::new(
				unit
					.source
					.as_ref()
					.map_or_default(|source| source.as_slice()),
			),
			at:         unit.at,
			line:       unit.line,
			syntax:     unit.syntax.as_ref(),
			projection: unit.projection,
			nodes:      &unit.nodes,
			callout:    unit.callout,
			cut:        unit.cut,
		})
	}

	fn cache(&self) -> &printer::Cache {
		&self.cache
	}
}
