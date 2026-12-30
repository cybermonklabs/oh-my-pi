//! Embedded bash engine (pi-shell) shell execution exported via N-API.

pub mod vfs;

use std::{
	collections::HashMap,
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::Duration,
};

use napi::{
	Env, Result,
	bindgen_prelude::*,
	threadsafe_function::{ThreadsafeFunction, UnknownReturnValue},
};
use napi_derive::napi;
use pi_shell::{
	MinimizerResult as CoreMinimizerResult, PipeTaps, Shell as CoreShell,
	ShellExecuteOptions as CoreShellExecuteOptions, ShellOptions as CoreShellOptions,
	ShellRunOptions as CoreShellRunOptions, ShellRunResult as CoreShellRunResult,
	bash::trace::{
		artifact::HistorySink,
		viz::{self, model},
	},
	execute_shell as core_execute_shell, minimizer,
};

use self::vfs::ShellFilesystem;
use crate::task;

/// Native non-executing visualization transformations.
#[napi(object)]
pub struct ShellVizLayers {
	pub color:   bool,
	pub inline:  bool,
	pub idioms:  bool,
	pub effects: bool,
	pub unwrap:  bool,
}

/// Native presentation controls. Node identities are opaque engine keys.
#[napi(object)]
pub struct ShellVizOptions {
	#[napi(ts_type = "'raw' | 'pseudo'")]
	pub view:           String,
	pub layers:         ShellVizLayers,
	pub split:          bool,
	pub cursor:         Option<u32>,
	pub cursor_seq:     Option<f64>,
	pub playing:        bool,
	pub speed:          f64,
	pub selected_node:  Option<String>,
	pub expanded_nodes: Vec<String>,
}

impl TryFrom<ShellVizOptions> for model::Options {
	type Error = Error;

	fn try_from(value: ShellVizOptions) -> Result<Self> {
		let view = match value.view.as_str() {
			"raw" => model::View::Raw,
			"pseudo" => model::View::Pseudo,
			_ => return Err(Error::from_reason("view must be raw or pseudo")),
		};
		let node = |value: String| value.parse::<model::NodeKey>().map_err(Error::from_reason);
		let cursor_seq = value
			.cursor_seq
			.map(|seq| {
				if seq.is_finite() && seq >= 0.0 && seq.fract() == 0.0 && seq <= 9_007_199_254_740_991.0
				{
					Ok(seq as u64)
				} else {
					Err(Error::from_reason("cursorSeq must be a nonnegative safe integer"))
				}
			})
			.transpose()?;
		Ok(Self {
			view,
			layers: model::Layers {
				color:   value.layers.color,
				inline:  value.layers.inline,
				idioms:  value.layers.idioms,
				effects: value.layers.effects,
				unwrap:  value.layers.unwrap,
			},
			split: value.split,
			cursor: value.cursor.map(|cursor| cursor as usize),
			cursor_seq,
			playing: value.playing,
			speed: value.speed,
			selected_node: value.selected_node.map(node).transpose()?,
			expanded_nodes: value
				.expanded_nodes
				.into_iter()
				.map(node)
				.collect::<Result<_>>()?,
		})
	}
}

/// Persisted native visualization, restored once rather than reparsed on each
/// frame.
#[napi]
pub struct ShellVisualization {
	inner: viz::StoredVisualization,
}

#[napi]
impl ShellVisualization {
	#[napi(constructor)]
	pub fn new(snapshot: String) -> Result<Self> {
		Ok(Self {
			inner: viz::StoredVisualization::from_snapshot_json(&snapshot)
				.map_err(|error| Error::from_reason(error.to_string()))?,
		})
	}

	#[napi]
	pub fn present(&self, options: ShellVizOptions) -> Result<String> {
		self
			.inner
			.presentation_json(&options.try_into()?)
			.map_err(|error| Error::from_reason(error.to_string()))
	}
}

/// A whole number argument as `u64`: finite, nonnegative, integral and at
/// most 2^53 - 1.
fn whole(value: f64, name: &str) -> Result<u64> {
	if value.is_finite() && value >= 0.0 && value.fract() == 0.0 && value <= 9_007_199_254_740_991.0
	{
		Ok(value as u64)
	} else {
		Err(Error::from_reason(format!("{name} must be a nonnegative safe integer")))
	}
}

/// What a replay's checkpoints hold (`ShellHistoryReplay.checkpoints`).
#[napi(object)]
pub struct ShellReplayCheckpoints {
	/// Checkpoints kept.
	pub count:  f64,
	/// Weight (event JSON bytes plus 64 each) between two of them: 2 MiB
	/// until they fill their 32 MiB budget, then doubled for each halving.
	pub stride: f64,
	/// Heap bytes they are measured at, each chunk they share counted once.
	pub bytes:  f64,
}

/// A trace artifact (`RunTrace.sealHistory`) replayed through its seek
/// index.
///
/// Events and output are read one bounded page at a time, and the replay
/// state at the last cursor is kept with a few checkpoints, so the whole
/// history is never in memory.
#[napi]
pub struct ShellHistoryReplay {
	inner: Option<viz::HistoryReplay>,
}

impl ShellHistoryReplay {
	fn replay(&self) -> Result<&viz::HistoryReplay> {
		self
			.inner
			.as_ref()
			.ok_or_else(|| Error::from_reason("ShellHistoryReplay is closed"))
	}

	fn index(&self, index: f64) -> Result<u64> {
		let replay = self.replay()?;
		let index = whole(index, "index")?;
		if index >= replay.len() {
			return Err(Error::from_reason(format!(
				"index {index} is past the trace's {} events",
				replay.len()
			)));
		}
		Ok(index)
	}
}

/// A replay's failure as the JS `ShellTraceError`, built on the JS thread: an
/// `Error` whose `code` says how a read failed, from the error's kind, never
/// its text. `TRACE_UNREADABLE`: the system refused a read of the artifact
/// or its index (no such file, no free file handles), so another read may
/// succeed. `TRACE_DAMAGED`: the bytes are not a whole trace, so every read
/// meets the same bytes.
fn viz_error(env: Env, error: viz::VizError) -> Error {
	let code = if error.unreadable() {
		"TRACE_UNREADABLE"
	} else {
		"TRACE_DAMAGED"
	};
	let message = error.to_string();
	let built: Result<Error> = (|| {
		let mut object = env.create_error(Error::from_reason(message.clone()))?;
		object.set_named_property("name", "ShellTraceError")?;
		object.set_named_property("code", code)?;
		Ok(Error::from(object.to_unknown()))
	})();
	built.unwrap_or_else(|_| Error::from_reason(message))
}

#[napi]
#[allow(clippy::use_self, reason = "napi return types must name the exported class")]
impl ShellHistoryReplay {
	/// Open a sealed trace artifact through its index, on the calling
	/// thread. The trailer must start where the index's last record ends; it
	/// is read forward from there (an empty index never makes it read the
	/// events, and a second `history` field stops the read). Then every index
	/// record is checked (record 0 starts right after the prefix, each next
	/// one a byte, the comma, after the one before ends, `seq` never
	/// decreases), and their digest must equal the trailer's `indexDigest`,
	/// so a change to any field of the index is refused. Reads the index and
	/// bounded windows of the artifact, no event. Throws a `ShellTraceError`
	/// naming the damage, its `code` `TRACE_DAMAGED`, or `TRACE_UNREADABLE`
	/// when the system refused a read.
	#[napi(constructor)]
	pub fn new(env: Env, history_path: String, index_path: String) -> Result<Self> {
		Ok(Self {
			inner: Some(
				viz::HistoryReplay::open(history_path.as_ref(), index_path.as_ref())
					.map_err(|error| viz_error(env, error))?,
			),
		})
	}

	/// On a libuv worker, off the JS thread: as the constructor; when the
	/// index is absent (null, undefined or no file), empty or damaged, or the
	/// artifact was saved before seek indexes (one `ShellTrace` object,
	/// `history` at any key position), one streaming pass over the artifact
	/// rebuilds the index into an unlinked temporary file (bounded memory: a
	/// read buffer and one event, never the history) and collects the trace's
	/// other fields. Then, still off the JS thread, one pass reduces every
	/// event and takes the replay's checkpoints (`prepared`), so no later
	/// `present` (a first seek to the end included) reduces more than one
	/// checkpoint stride. Rejects only when the artifact cannot be read as
	/// one whole trace, with a `ShellTraceError` as the constructor throws.
	#[napi(ts_return_type = "Promise<ShellHistoryReplay>")]
	pub fn open(
		history_path: String,
		index_path: Option<String>,
	) -> task::MappedPromise<ShellHistoryReplay, viz::VizError> {
		task::blocking_mapped(
			"shell.history_replay.open",
			(),
			viz_error,
			task::abort_error,
			move |_| {
				let mut replay = viz::HistoryReplay::open_rebuilding(
					Path::new(&history_path),
					index_path.as_deref().map(Path::new),
				)?;
				replay.prepare()?;
				Ok(Self { inner: Some(replay) })
			},
		)
	}

	/// Events in the artifact.
	#[napi(getter)]
	pub fn length(&self) -> Result<f64> {
		Ok(self.replay()?.len() as f64)
	}

	/// Why the index was rebuilt: `"absent"`, `"empty"`, the damage (e.g.
	/// `"record 2048 is 1 bytes long, ..."`), or `"pre-index artifact"`;
	/// null when the given index was used.
	#[napi(getter)]
	pub fn index_rebuilt(&self) -> Result<Option<String>> {
		Ok(self.replay()?.index_rebuilt().map(str::to_owned))
	}

	/// The trace as a `ShellTrace` JSON without `history` (script, seq,
	/// units, historyDropped, ...).
	#[napi]
	pub fn header(&self) -> Result<String> {
		Ok(self.replay()?.header().to_owned())
	}

	/// Measured ns since `RunStart` of event `index`.
	#[napi]
	pub fn t_ns(&self, env: Env, index: f64) -> Result<f64> {
		let index = self.index(index)?;
		Ok(self
			.replay()?
			.t_ns(index)
			.map_err(|error| viz_error(env, error))? as f64)
	}

	/// The trace revision of event `index`.
	#[napi]
	pub fn seq(&self, env: Env, index: f64) -> Result<f64> {
		let index = self.index(index)?;
		Ok(self
			.replay()?
			.seq(index)
			.map_err(|error| viz_error(env, error))? as f64)
	}

	/// How many events have seq <= `seq` (binary search over the index).
	#[napi]
	pub fn count_through_seq(&self, env: Env, seq: f64) -> Result<f64> {
		let seq = whole(seq, "seq")?;
		Ok(self
			.replay()?
			.count_through_seq(seq)
			.map_err(|error| viz_error(env, error))? as f64)
	}

	/// From `cursor`, the cursor past every following event whose `t_ns` <=
	/// `ns`; it seeks by the index, reading at most two pages of it.
	#[napi]
	pub fn advance(&self, env: Env, cursor: f64, ns: f64) -> Result<f64> {
		let (cursor, ns) = (whole(cursor, "cursor")?, whole(ns, "ns")?);
		Ok(self
			.replay()?
			.advance(cursor, ns)
			.map_err(|error| viz_error(env, error))? as f64)
	}

	/// As `ShellVisualization.present`; `cursor` counts events of the whole
	/// artifact. Reduces incrementally, reading events one page at a time: a
	/// forward move applies only the events it passes, from the current
	/// state or a later checkpoint; a backward one starts from the newest
	/// checkpoint at or before its cursor. Checkpoints are taken where the
	/// events' weight (their JSON bytes plus 64 each) crosses a multiple of
	/// 2 MiB, so a backward move reduces at most one stride. The stride
	/// doubles while the checkpoints take more than 32 MiB: they share the
	/// output and table records they hold in common, so it takes a run whose
	/// distinct output and records fill that, not merely a long run.
	/// The presentation's `output` is the newest 2 MiB
	/// (`HISTORY_OUTPUT_BYTES`).
	#[napi]
	pub fn present(&mut self, env: Env, options: ShellVizOptions) -> Result<String> {
		let options = options.try_into()?;
		self
			.inner
			.as_mut()
			.ok_or_else(|| Error::from_reason("ShellHistoryReplay is closed"))?
			.presentation_json(&options)
			.map_err(|error| viz_error(env, error))
	}

	/// As `present`, of the newest checkpoint at or before the cursor
	/// `options` asks for (the state before the first event when there is
	/// none): it reduces nothing and leaves the replay where it stands, so a
	/// host reducing toward that cursor in slices (`reduceToward`) shows it
	/// meanwhile. Its `timeline.cursor` is the checkpoint's, not the one
	/// asked for.
	#[napi]
	pub fn present_checkpoint(&mut self, env: Env, options: ShellVizOptions) -> Result<String> {
		let options = options.try_into()?;
		self
			.inner
			.as_mut()
			.ok_or_else(|| Error::from_reason("ShellHistoryReplay is closed"))?
			.checkpoint_presentation_json(&options)
			.map_err(|error| viz_error(env, error))
	}

	/// Reduce toward `cursor` from where `present` at `cursor` would start,
	/// stopping once the events reduced weigh `maxWeight` (their JSON bytes
	/// plus 64 each) or number `maxEvents`, whichever comes first; one event
	/// at least. The state it reaches is the replay's, so the next call, or a
	/// `present` at `cursor`, goes on from it. Returns whether the replay now
	/// stands at `cursor`: a host that must not block for more than that
	/// calls this until it does, presenting the checkpoint before it
	/// (`presentCheckpoint`) meanwhile.
	#[napi]
	pub fn reduce_toward(
		&mut self,
		env: Env,
		cursor: f64,
		max_weight: f64,
		max_events: f64,
	) -> Result<bool> {
		let cursor = whole(cursor, "cursor")?;
		let limit = viz::Work {
			weight: whole(max_weight, "maxWeight")?,
			events: whole(max_events, "maxEvents")?,
		};
		self
			.inner
			.as_mut()
			.ok_or_else(|| Error::from_reason("ShellHistoryReplay is closed"))?
			.reduce_toward(cursor, limit)
			.map_err(|error| viz_error(env, error))
	}

	/// Events the last `present` or `reduceToward` reduced (applied to the
	/// replay state).
	#[napi(getter)]
	pub fn reduced(&self) -> Result<f64> {
		Ok(self.replay()?.reduced() as f64)
	}

	/// The checkpoints the replay holds now.
	#[napi(getter)]
	pub fn checkpoints(&self) -> Result<ShellReplayCheckpoints> {
		let (count, stride, bytes) = self.replay()?.checkpoints();
		Ok(ShellReplayCheckpoints {
			count:  count as f64,
			stride: stride as f64,
			bytes:  bytes as f64,
		})
	}

	/// Whether `open()` took every checkpoint off the JS thread: then no
	/// `present` reduces more than one stride. False for the constructor.
	#[napi(getter)]
	pub fn prepared(&self) -> Result<bool> {
		Ok(self.replay()?.prepared())
	}

	/// The weight of the events `present` at `cursor` would reduce now,
	/// from the current state or the newest checkpoint at or before it: their
	/// JSON bytes plus 64 each, the measure checkpoints are spaced by. Reads
	/// two index records.
	#[napi]
	pub fn pending_weight(&self, env: Env, cursor: f64) -> Result<f64> {
		let cursor = whole(cursor, "cursor")?;
		Ok(self
			.replay()?
			.pending_weight(cursor)
			.map_err(|error| viz_error(env, error))? as f64)
	}

	/// Drop file handles and buffers; later calls throw.
	#[napi]
	pub fn close(&mut self) {
		self.inner = None;
	}
}

/// Expand Windows 8.3 components without resolving symlinks or junctions.
#[napi]
#[allow(clippy::missing_const_for_fn, reason = "windows branch calls non-const path helpers")]
pub fn expand_windows_long_path(path: String) -> String {
	#[cfg(windows)]
	{
		pi_shell::expand_to_long_path(std::path::Path::new(&path))
			.into_string()
			.unwrap_or(path)
	}
	#[cfg(not(windows))]
	{
		path
	}
}

/// Get the existing Windows 8.3 spelling; preserve the input when unavailable.
#[napi]
#[allow(clippy::missing_const_for_fn, reason = "windows branch calls non-const path helpers")]
pub fn get_windows_short_path(path: String) -> String {
	#[cfg(windows)]
	{
		pi_shell::get_short_path(std::path::Path::new(&path))
			.into_string()
			.unwrap_or(path)
	}
	#[cfg(not(windows))]
	{
		path
	}
}

/// N-API opt-in handle for the minimizer.
#[napi(object)]
#[derive(Debug, Clone, Default)]
pub struct MinimizerOptions {
	/// Master switch. Absent / false = disabled.
	pub enabled:              Option<bool>,
	/// Optional path to a TOML settings file whose values override
	/// field-level defaults. `~` is expanded.
	pub settings_path:        Option<String>,
	/// Optional xxHash64 digest (hex) of the settings file contents. When
	/// supplied, the engine refuses to honor a settings file whose hash does
	/// not match — a lightweight trust gate for agent-controllable paths.
	pub settings_hash:        Option<String>,
	/// Opt-in allowlist of program names (e.g. `"git"`). When empty or
	/// absent, all built-in filters are active.
	pub only:                 Option<Vec<String>>,
	/// Program names explicitly excluded from minimization.
	pub except:               Option<Vec<String>>,
	/// Maximum captured bytes per command before the engine falls back to
	/// the raw, un-minimized output. Default 4 MiB.
	pub max_capture_bytes:    Option<u32>,
	/// Source-outline level for `cat <source-file>` minimization. Accepts
	/// `"default"` (current behavior) or `"aggressive"` (strip function bodies).
	pub source_outline_level: Option<String>,
	/// Kill-switch to fall back to the pre-PR (legacy) filter behavior for
	/// grep / find / pytest. When `Some(true)`, filters that opted into the
	/// always-shrink Tier 1 / Tier 2 behavior skip the new code path. When
	/// `None`, defers to the `OMP_MINIMIZER_LEGACY_FILTERS` env var.
	pub legacy_filters:       Option<bool>,
}

impl From<MinimizerOptions> for minimizer::MinimizerOptions {
	fn from(value: MinimizerOptions) -> Self {
		Self {
			enabled:              value.enabled,
			settings_path:        value.settings_path,
			settings_hash:        value.settings_hash,
			only:                 value.only,
			except:               value.except,
			max_capture_bytes:    value.max_capture_bytes,
			source_outline_level: value.source_outline_level,
			legacy_filters:       value.legacy_filters,
		}
	}
}

/// Options for configuring a persistent shell session.
#[napi(object, object_to_js = false)]
pub struct ShellOptions {
	/// Environment variables to apply once per session.
	pub session_env:   Option<HashMap<String, String>>,
	/// Optional snapshot file to source on session creation.
	pub snapshot_path: Option<String>,
	/// Optional per-command output minimizer configuration.
	pub minimizer:     Option<MinimizerOptions>,
	/// Filesystem backing every run of this session (native when absent).
	pub filesystem:    Option<ShellFilesystem>,
}

impl From<ShellOptions> for CoreShellOptions {
	fn from(value: ShellOptions) -> Self {
		Self {
			session_env:   value.session_env,
			snapshot_path: value.snapshot_path,
			minimizer:     value.minimizer.map(Into::into),
			filesystem:    value.filesystem.map_or_default(ShellFilesystem::into_fs),
			cancel_grace:  None,
		}
	}
}

/// Options for running a shell command.
#[napi(object, object_to_js = false)]
pub struct ShellRunOptions<'env> {
	/// Command string to execute in the shell.
	pub command:    String,
	/// Working directory for the command.
	pub cwd:        Option<String>,
	/// Environment variables to apply for this command only.
	pub env:        Option<HashMap<String, String>>,
	/// Timeout in milliseconds before cancelling the command.
	pub timeout_ms: Option<u32>,
	/// Abort signal for cancelling the operation.
	pub signal:     Option<Unknown<'env>>,
	/// Filesystem for this run only, replacing the session's; the session's
	/// filesystem applies again to later runs.
	pub filesystem: Option<ShellFilesystem>,
	/// Receives a copy of every byte crossing the run's pipeline pipes.
	pub streams:    Option<ClassInstance<'env, PipeStreams>>,
	/// Folds the run's engine events into a live model of the command.
	pub trace:      Option<ClassInstance<'env, RunTrace>>,
}

/// Actual command state, source units and bounded history for one shell run,
/// including observed assignments and producer-attributed output.
///
/// Create one over the command text and
/// pass it as [`ShellRunOptions::trace`]; poll [`RunTrace::version`] while the
/// run is in flight and take [`RunTrace::snapshot`] when it changed.
#[napi]
pub struct RunTrace {
	inner: Arc<pi_shell::bash::trace::RunTrace>,
}

/// Where a run's trace journal appends the events it evicts.
#[napi(object)]
pub struct RunTraceHistory {
	/// The trace artifact the journal appends evicted events to.
	pub history_path: String,
	/// Its seek index.
	pub index_path:   String,
	/// Most bytes the trace artifact and its index take together, trailer
	/// included (`tools.artifactMaxBytes`); 0 = unbounded. The events the
	/// journal appends while the run goes (the head) take at most half of it;
	/// the evictions past that are dropped. `sealHistory` then appends the
	/// newest retained events that fit in the rest, at least one (a cap smaller
	/// than the trailer and one event is exceeded by them). The events between
	/// head and tail count once under limit "artifactBytes", whose `after` is
	/// the head's event count.
	pub max_bytes:    Option<f64>,
}

#[napi]
impl RunTrace {
	/// A trace of `script`, the exact command text about to run. With
	/// `history`, the journal appends each event it evicts to that trace
	/// artifact before it drops it (`sealHistory` completes it).
	#[napi(constructor)]
	pub fn new(script: String, history: Option<RunTraceHistory>) -> Result<Self> {
		let sink = history
			.map(|history| -> Result<HistorySink> {
				Ok(HistorySink {
					history_path: PathBuf::from(history.history_path),
					index_path:   PathBuf::from(history.index_path),
					max_bytes:    whole(history.max_bytes.unwrap_or(0.0), "maxBytes")?,
				})
			})
			.transpose()?;
		Ok(Self { inner: Arc::new(pi_shell::bash::trace::RunTrace::with_history(script, sink)) })
	}

	/// Complete the trace artifact: after the events the journal appended while
	/// the run went, the newest retained events that keep the artifact and its
	/// index within `maxBytes`, then the snapshot's other fields; close the
	/// artifact and index. Retained events it leaves out leave the journal and
	/// count under "artifactBytes". Returns the artifact's event count (decimal
	/// string), or null when nothing was configured or a write failed (logged
	/// and named by `historyError`; the events the artifact held count in
	/// historyDropped). Idempotent. Once it returns, the trace takes no more
	/// events: `snapshot()` is the sealed state, with the trailer's `seq`.
	#[napi]
	pub fn seal_history(&self) -> Option<String> {
		match self.inner.seal_history() {
			Ok(events) => events.map(|events| events.to_string()),
			Err(error) => {
				log::warn!("Shell trace artifact was not sealed: {error}");
				None
			},
		}
	}

	/// The first write error of the trace artifact or its index, during the run
	/// or at the seal: "trace artifact: <OS error>" or "trace index: <OS
	/// error>"; null while every write succeeded or when none was configured.
	#[napi]
	pub fn history_error(&self) -> Option<String> {
		self.inner.history_error()
	}

	/// Revision of semantic events, assignments and visible output; unchanged
	/// means `snapshot()` is unchanged, even when adjacent output coalesces.
	/// Sealing bumps it once.
	#[napi]
	pub fn version(&self) -> f64 {
		self.inner.version() as f64
	}

	/// The `ShellTrace` JSON with byte-offset layout, current node states and
	/// ordered replay `history`. The newest 20,000 records retain at most 2 MiB
	/// visible output and 8 MiB payload; `historyTruncated` reports that
	/// `history` starts after the run's first record (lost for good, or in the
	/// trace artifact), `historyDropped` counts the records lost for good per
	/// limit (on "artifactBytes", `after` counts the artifact's records before
	/// them), `historySpilled` the records the trace artifact holds before
	/// `history`, `lineageDropped` the processes and runs the trace's lineage
	/// tables dropped, and `lineageEventsDropped` the records of theirs it
	/// dropped with them, which a replay skips (decimal strings). History
	/// timestamps are measured ns since `RunStart`;
	/// output identifies its real producer (`u`, `n`, `command`) when known.
	/// Semantic entries carry their actual `vpid`; `rootVpid` distinguishes
	/// root lifecycle from owned tool children even after journal trimming.
	/// A UTF-8 scalar spanning producers has exact byte `contributors`
	/// instead of an invented primary producer. Decoding ends at capture EOF.
	/// Segmented minimizer submissions share one epoch and final status;
	/// their history carries `segment`, with `logicalEnd`/`logicalStatus`
	/// finalizing the last actual root `RunEnd` after output draining.
	/// Serialization borrows the locked model rather than cloning its history.
	#[napi]
	pub fn snapshot(&self) -> String {
		self.inner.snapshot_json()
	}

	/// Render directly over the borrowed native state; no snapshot or syntax
	/// roundtrip.
	#[napi]
	pub fn present(&self, options: ShellVizOptions) -> Result<String> {
		self
			.inner
			.presentation_json(&options.try_into()?)
			.map_err(|error| Error::from_reason(error.to_string()))
	}
}

/// The bytes crossing one shell run's pipeline pipes, during and after the run.
///
/// For `cargo build 2>&1 | tail -5`, stream 1 holds what `cargo` has written
/// so far while `tail` still holds it back. Create one per run and pass it as
/// [`ShellRunOptions::streams`]. Streams are numbered from 1 in the order the
/// run opened its pipes; each keeps its most recent 1 MiB, and a run keeps its
/// 4 newest finished streams.
#[derive(Default)]
#[napi]
pub struct PipeStreams {
	taps: Arc<PipeTaps>,
}

/// A tapped pipe of a run.
#[napi(object)]
pub struct PipeStreamInfo {
	/// Stream number, from 1.
	pub id:       u32,
	/// Source text of the stage writing into the pipe.
	pub producer: String,
	/// Source text of the stage reading from it.
	pub consumer: String,
	/// Bytes written so far, including those no longer retained.
	pub total:    f64,
	/// Whether bytes may still arrive.
	pub open:     bool,
}

/// Retained bytes of a stream, as stream offsets `start..end`.
#[napi(object)]
pub struct PipeStreamChunk {
	/// Stream offset of `data`'s first byte; past 0 once older bytes were
	/// dropped.
	pub start: f64,
	/// Stream offset just past `data`: the next read's `from`.
	pub end:   f64,
	/// The bytes `start..end`.
	pub data:  Buffer,
	/// Whether bytes may still arrive.
	pub open:  bool,
}

#[napi]
impl PipeStreams {
	#[napi(constructor)]
	pub fn new() -> Self {
		Self::default()
	}

	/// The run's retained streams, oldest first.
	#[napi]
	pub fn list(&self) -> Vec<PipeStreamInfo> {
		self
			.taps
			.list()
			.into_iter()
			.map(|stream| PipeStreamInfo {
				id:       stream.id,
				producer: stream.producer,
				consumer: stream.consumer,
				total:    stream.total as f64,
				open:     stream.open,
			})
			.collect()
	}

	/// Retained bytes of stream `id` from stream offset `from` on (all of them
	/// without it), or `null` for a stream the run never opened or no longer
	/// keeps.
	#[napi]
	pub fn read(&self, id: u32, from: Option<f64>) -> Option<PipeStreamChunk> {
		let from = from.map(|from| from.max(0.0) as u64);
		self.taps.read(id, from).map(|read| PipeStreamChunk {
			start: read.start as f64,
			end:   read.end as f64,
			data:  read.data.into(),
			open:  read.open,
		})
	}
}

/// Options for executing a shell command via the embedded bash engine
/// (pi-shell).
#[napi(object, object_to_js = false)]
pub struct ShellExecuteOptions<'env> {
	/// Command string to execute in the shell.
	pub command:       String,
	/// Working directory for the command.
	pub cwd:           Option<String>,
	/// Environment variables to apply for this command only.
	pub env:           Option<HashMap<String, String>>,
	/// Environment variables to apply once per session.
	pub session_env:   Option<HashMap<String, String>>,
	/// Timeout in milliseconds before cancelling the command.
	pub timeout_ms:    Option<u32>,
	/// Optional snapshot file to source on session creation.
	pub snapshot_path: Option<String>,
	/// Optional per-command output minimizer configuration.
	pub minimizer:     Option<MinimizerOptions>,
	/// Abort signal for cancelling the operation.
	pub signal:        Option<Unknown<'env>>,
	/// Filesystem backing the command (native when absent).
	pub filesystem:    Option<ShellFilesystem>,
}

/// Telemetry for a single minimization.
///
/// Surfaced when the minimizer actually rewrote the command's output. The
/// session layer is expected to persist `original_text` via its
/// `ArtifactManager`, splice the resulting `artifact://<id>` reference
/// into `text`, and replace any previously streamed raw output with the
/// minimized text.
#[napi(object)]
pub struct MinimizerResult {
	/// Dispatch label produced by the minimizer (e.g. `"git"`,
	/// `"pipeline:gradle"`, `"pipeline+builtin"`).
	pub filter:        String,
	/// The minimized replacement text. Callers that streamed raw chunks
	/// during execution should clear and replace their accumulated output
	/// with this text.
	pub text:          String,
	/// The full original capture, before minimization.
	pub original_text: String,
	/// Captured byte length before minimization.
	pub input_bytes:   u32,
	/// Byte length of the minimized text the consumer received.
	pub output_bytes:  u32,
}

impl From<CoreMinimizerResult> for MinimizerResult {
	fn from(value: CoreMinimizerResult) -> Self {
		Self {
			filter:        value.filter,
			text:          value.text,
			original_text: value.original_text,
			input_bytes:   value.input_bytes,
			output_bytes:  value.output_bytes,
		}
	}
}

/// Result of running a shell command.
#[napi(object)]
pub struct ShellRunResult {
	/// Exit code when the command completes normally.
	pub exit_code: Option<i32>,
	/// Whether the command was cancelled via abort.
	pub cancelled: bool,
	/// Whether the command timed out before completion.
	pub timed_out: bool,

	/// When the minimizer rewrote the captured output, this carries the
	/// original buffer + telemetry so the session layer can persist it as
	/// an artifact and splice an `artifact://<id>` reference into the
	/// minimized text shown to the agent. `None` when nothing was rewritten.
	pub minimized:      Option<MinimizerResult>,
	/// Shell working directory after command completion.
	pub working_dir:    Option<String>,
	/// True when output the command wrote was dropped: the command ended
	/// within its timeout, but past the timeout the output consumer took
	/// nothing for 2 s (5 s on Windows), so the shell stopped delivering it.
	/// The exit code is still the command's. Absent otherwise.
	pub output_dropped: Option<bool>,
}

impl From<CoreShellRunResult> for ShellRunResult {
	fn from(value: CoreShellRunResult) -> Self {
		Self {
			exit_code:      value.exit_code,
			cancelled:      value.cancelled,
			timed_out:      value.timed_out,
			minimized:      value.minimized.map(Into::into),
			working_dir:    value.working_dir,
			output_dropped: value.output_dropped.then_some(true),
		}
	}
}

/// Persistent embedded bash engine (pi-shell) shell session.
#[napi]
pub struct Shell {
	inner: Arc<CoreShell>,
}

#[napi]
impl Shell {
	/// Create a new shell session from optional configuration.
	///
	/// The options set session-scoped environment variables and a snapshot path.
	#[napi(constructor)]
	pub fn new(options: Option<ShellOptions>) -> Self {
		Self { inner: Arc::new(CoreShell::new(options.map(Into::into))) }
	}

	/// A new shell with this one's options whose session starts from this
	/// session's state (variables, functions, aliases, options, working
	/// directory) as of its last command boundary: while a command runs, the
	/// state that command started from. What the fork sets stays in the
	/// fork. Never waits for the running command.
	#[napi]
	pub fn fork(&self) -> Self {
		Self { inner: Arc::new(self.inner.fork()) }
	}

	/// Run a shell command using the provided options.
	///
	/// The `on_chunk` callback receives streamed stdout/stderr output. Returns
	/// the exit code when the command completes, or flags when cancelled or
	/// timed out.
	#[napi]
	pub fn run<'env>(
		&self,
		env: &'env Env,
		options: ShellRunOptions<'env>,
		#[napi(ts_arg_type = "((error: Error | null, chunk: string) => void) | undefined | null")]
		on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
	) -> Result<PromiseRaw<'env, ShellRunResult>> {
		let cancel_token = task::CancelToken::new(options.timeout_ms, options.signal);
		let inner = Arc::clone(&self.inner);
		let run_options = CoreShellRunOptions {
			command:    options.command,
			cwd:        options.cwd,
			env:        options.env,
			timeout_ms: options.timeout_ms,
			filesystem: options.filesystem.map(ShellFilesystem::into_fs),
			pipe_taps:  options.streams.map(|streams| Arc::clone(&streams.taps)),
			trace:      options.trace.map(|trace| Arc::clone(&trace.inner)),
		};
		task::future(env, "shell.run", async move {
			let (chunk_tx, drain_handle) = bridge_chunks(on_chunk);
			let result = inner
				.run(run_options, chunk_tx, cancel_token.into_core())
				.await
				.map(Into::into)
				.map_err(|err| Error::from_reason(err.to_string()));
			await_drain(drain_handle, &result).await;
			result
		})
	}

	/// Abort all running commands for this shell session.
	///
	/// Returns `Ok(())` even when no commands are running.
	#[napi]
	pub async fn abort(&self) -> Result<()> {
		self.inner.abort().await;
		Ok(())
	}

	/// Count live background jobs (`&`/`nohup` children still running) on this
	/// session. Completed jobs are reaped first. The host uses this to retain a
	/// per-call shell whose background processes are still running instead of
	/// dropping it (which would SIGKILL them via kill-on-drop).
	#[napi]
	pub async fn live_background_job_count(&self) -> u32 {
		self.inner.live_background_job_count().await
	}

	/// Pids of the still-alive processes spawned by this session's in-flight
	/// `run`, in spawn order: foreground commands, pipeline stages, and `&`
	/// jobs started by that run. Builtins run in-process and never appear.
	/// Empty when no run is executing; children that outlive their run are no
	/// longer reported once it returns. Synchronous and never waits on the
	/// running command.
	#[napi]
	pub fn pids(&self) -> Vec<i32> {
		self.inner.pids()
	}
}

/// Run the pi-shell engine as a process shell in this process (`omp zsh`,
/// `omp bash`, `omp sh`).
///
/// `argv` is the shell's whole command line,
/// `argv[0]` naming it (`zsh`, `bash` or `sh` pick the dialect), as a real
/// shell gets it. Synchronous: blocks the calling thread until the shell
/// exits and returns the status the process should exit with (0–255; 101
/// after a panic). A shell that died of a signal (an `INT` it acts on,
/// `kill -TERM $$`) does not return: the process dies of the same signal,
/// as the real shell's does, once the runtime has its dispositions back.
/// Only this entry ends its process so: the in-process shell (`Shell`,
/// `executeShell`) ends the run with 128 + the signal's number. The shell
/// uses the process's own stdin, stdout, stderr, terminal and inherited
/// descriptors (duplicated, never taken over); the job-control and
/// termination signals the runtime handles are reset to their defaults for
/// the run and restored after it.
#[napi]
pub fn run_shell_main(argv: Vec<String>) -> i32 {
	let opts = pi_shell::process::ProcessOptions { embedded: true };
	std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
		pi_shell::process::main(argv, opts).end()
	}))
	.unwrap_or(101)
}

/// Execute a command in the embedded bash engine (pi-shell).
///
/// Creates a fresh session for each call. The `on_chunk` callback receives
/// streamed stdout/stderr output. Returns the exit code when the command
/// completes, or flags when cancelled or timed out.
#[napi]
pub fn execute_shell<'env>(
	env: &'env Env,
	options: ShellExecuteOptions<'env>,
	#[napi(ts_arg_type = "((error: Error | null, chunk: string) => void) | undefined | null")]
	on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
) -> Result<PromiseRaw<'env, ShellRunResult>> {
	let cancel_token = task::CancelToken::new(options.timeout_ms, options.signal);
	let exec_options = CoreShellExecuteOptions {
		command:       options.command,
		cwd:           options.cwd,
		env:           options.env,
		session_env:   options.session_env,
		timeout_ms:    options.timeout_ms,
		snapshot_path: options.snapshot_path,
		minimizer:     options.minimizer.map(Into::into),
		filesystem:    options.filesystem.map_or_default(ShellFilesystem::into_fs),
	};
	task::future(env, "shell.execute", async move {
		let (chunk_tx, drain_handle) = bridge_chunks(on_chunk);
		let result = core_execute_shell(exec_options, chunk_tx, cancel_token.into_core())
			.await
			.map(Into::into)
			.map_err(|err| Error::from_reason(err.to_string()));
		await_drain(drain_handle, &result).await;
		result
	})
}

/// Capacity (in chunks) of the queue between the output readers (pipe or PTY)
/// and the JS forwarding pump. One queued chunk is at most one read (≤64 KiB),
/// so the Rust side of the bridge holds ~4 MiB worst case before the readers'
/// sends park — which in turn parks the child on its stdout/stderr pipe or PTY
/// (ordinary backpressure) instead of buffering the surplus in process memory
/// (#4078).
pub(crate) const BRIDGE_QUEUE_CHUNKS: usize = 64;

/// Maximum time a single chunk-forwarding `call_async` may take before the
/// pump treats the JS consumer as wedged and disconnects the bridge.
///
/// A healthy consumer runs each callback in microseconds; a slow-but-alive one
/// still returns per chunk, resetting this deadline, so output is never dropped
/// from a consumer that is merely behind. This bound only fires when a single
/// napi callback never returns — the wedge that otherwise leaves the bridge
/// queue full, the pipe reader parked on `send_async`, and the child blocked in
/// `write(2)` so it never exits and the run never settles (#12657). 30s is far
/// beyond any legitimate per-callback latency while still recovering a stranded
/// background job in bounded time.
pub(crate) const FORWARD_STALL_TIMEOUT: Duration = Duration::from_secs(30);

fn bridge_chunks(
	on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
) -> (Option<flume::Sender<String>>, Option<napi::tokio::task::JoinHandle<()>>) {
	let Some(on_chunk) = on_chunk else {
		return (None, None);
	};
	let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
	let handle = napi::tokio::spawn(pump_chunks(
		rx,
		FORWARD_STALL_TIMEOUT,
		None,
		async move |payload: String| {
			// `call_async` resolves only after the JS callback ran, so at most
			// one batch sits in the napi queue at a time and the JS event loop's
			// actual consumption rate backpressures the whole pipeline. An error
			// means the JS side is gone (env teardown) — stop forwarding.
			on_chunk.call_async(Ok(payload)).await.is_ok()
		},
	));
	(Some(tx), Some(handle))
}

/// One item on a reader→JS bridge queue.
pub(crate) trait BridgeItem {
	/// The output text, or `None` for an explicit end-of-output marker. The
	/// marker ends the pump even while a sender clone is still alive (the PTY
	/// keeps one to inspect queue depth).
	fn into_text(self) -> Option<String>;
}

impl BridgeItem for String {
	fn into_text(self) -> Option<String> {
		Some(self)
	}
}

/// Drain `rx`, greedily coalescing queued chunks into ≤64 KiB batches, and
/// feed each batch to `forward`, awaiting its completion before pulling more.
/// Returns when `rx` disconnects (all senders dropped), on an end-of-output
/// item, when `forward` reports the consumer is gone, or when a single
/// `forward` stalls past `stall_timeout` (a wedged JS consumer). In every case
/// dropping `rx` disconnects the channel so parked/future senders fail fast and
/// the readers keep draining the child instead of wedging it (#12657).
///
/// `busy` is held from the moment a chunk is taken until its batch has been
/// forwarded, so an empty queue with `busy` clear really means no output is
/// in transit (the PTY's stuck-open-slave check).
pub(crate) async fn pump_chunks<T: BridgeItem + Send>(
	rx: flume::Receiver<T>,
	stall_timeout: Duration,
	busy: Option<&AtomicBool>,
	mut forward: impl AsyncFnMut(String) -> bool,
) {
	// Hard cap on one coalesced batch so the JS main thread never sees a
	// multi-MB napi callback (a giant single string would stall sanitize +
	// tail-buffer maintenance for the whole copy).
	const MAX_BATCH_BYTES: usize = 64 * 1024;
	// Initial capacity sized for typical bursty pipe output. Re-allocated
	// each batch because `String` ownership is moved into the napi call.
	const INITIAL_BATCH_CAP: usize = 8 * 1024;
	let set_busy = |value: bool| {
		if let Some(busy) = busy {
			busy.store(value, Ordering::Release);
		}
	};
	let mut batch = String::with_capacity(INITIAL_BATCH_CAP);
	let mut ended = false;
	while !ended
		&& let Ok(first) = rx.recv_async().await
		&& let Some(first) = first.into_text()
	{
		set_busy(true);
		batch.push_str(&first);
		// Greedily drain everything already queued. Child processes that
		// write byte-at-a-time (printf-style progress, llama-cli token
		// streams) otherwise produce one napi callback per `write(2)`,
		// saturating the JS main thread (~200% CPU observed) and leaving
		// the queue draining long after the child exits.
		while batch.len() < MAX_BATCH_BYTES {
			match rx.try_recv().map(BridgeItem::into_text) {
				Ok(Some(more)) => batch.push_str(&more),
				Ok(None) => {
					ended = true;
					break;
				},
				Err(_) => break,
			}
		}
		let payload = std::mem::replace(&mut batch, String::with_capacity(INITIAL_BATCH_CAP));
		// A single napi `call_async` that never returns (a wedged JS consumer)
		// must not park the pump forever: that keeps the bridge queue full, the
		// reader parked on its send, and the child blocked in `write(2)` so it
		// never exits and the run never settles (#12657). Bound each forward;
		// on a stall, return so `rx` drops and the bridge disconnects,
		// unblocking the reader and child. The deadline resets per forward, so a
		// slow-but-progressing consumer still drains losslessly.
		let forwarded = napi::tokio::time::timeout(stall_timeout, forward(payload)).await;
		set_busy(false);
		if !matches!(forwarded, Ok(true)) {
			return;
		}
	}
}

/// Upper bound on how long to wait for the chunk-forwarding pump after an
/// interrupted run resolves. Native cancellation may detach a pipe reader whose
/// sender never closes when a grandchild inherited stdout; waiting for channel
/// disconnect would then wedge the run promise past its requested timeout
/// (#10308). Successful and failed runs remain unbounded so every chunk already
/// accepted by the bridge reaches JavaScript before the result resolves.
const INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Finish forwarding accepted output after a native shell run resolves.
///
/// Normal completion and errors drain without a deadline to preserve every
/// accepted chunk. Cancellation and timeout are bounded because an orphaned
/// pipe reader can otherwise keep a sender alive forever; aborting the pump
/// drops its `flume::Receiver`, disconnecting that reader.
async fn await_drain(
	handle: Option<napi::tokio::task::JoinHandle<()>>,
	result: &Result<ShellRunResult>,
) {
	let Some(mut handle) = handle else {
		return;
	};
	if !matches!(result, Ok(result) if result.cancelled || result.timed_out) {
		let _ = handle.await;
		return;
	}
	if napi::tokio::time::timeout(INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT, &mut handle)
		.await
		.is_err()
	{
		handle.abort();
		let _ = handle.await;
	}
}

#[cfg(test)]
mod tests {
	use std::{
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		time::Duration,
	};

	use flume;
	use pi_shell::{
		ShellRunOptions as CoreShellRunOptions,
		cancel::{AbortReason, CancelToken},
	};
	use tokio::time;

	use super::{
		BRIDGE_QUEUE_CHUNKS, CoreShell, FORWARD_STALL_TIMEOUT, INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT,
		ShellRunResult, await_drain, pump_chunks,
	};

	/// Regression for #4078: the reader→JS bridge queue must stay bounded when
	/// the JS side (here: a deliberately slow `forward`) cannot keep up with a
	/// fast producer, and backpressure must never drop or reorder chunks. On
	/// the pre-fix bridge (`flume::unbounded` + fire-and-forget
	/// `ThreadsafeFunctionCallMode::NonBlocking`) the same harness accumulates
	/// the producer's entire surplus in the queue (measured: a 32 MiB stream
	/// queued all `33_554_432` bytes while the consumer stalled).
	#[tokio::test(flavor = "multi_thread")]
	async fn bridge_pump_bounds_queue_and_delivers_all_bytes() {
		const CHUNKS: usize = 512;
		const CHUNK_BYTES: usize = 4096;
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		let producer = tokio::spawn(async move {
			let mut expected = String::with_capacity(CHUNKS * CHUNK_BYTES);
			let mut max_queued = 0usize;
			for i in 0..CHUNKS {
				let chunk = format!("[{i:06}]{}", "x".repeat(CHUNK_BYTES - 8));
				expected.push_str(&chunk);
				tx.send_async(chunk)
					.await
					.expect("pump should outlive the producer");
				max_queued = max_queued.max(tx.len());
			}
			(expected, max_queued)
		});

		let mut received = String::with_capacity(CHUNKS * CHUNK_BYTES);
		time::timeout(
			Duration::from_secs(30),
			pump_chunks(rx, FORWARD_STALL_TIMEOUT, None, async |payload: String| {
				received.push_str(&payload);
				// Emulate a busy JS event loop: each napi callback takes a while.
				time::sleep(Duration::from_micros(500)).await;
				true
			}),
		)
		.await
		.expect("pump should finish once the producer hangs up");

		let (expected, max_queued) = producer.await.expect("producer task");
		assert!(
			max_queued <= BRIDGE_QUEUE_CHUNKS,
			"bridge queue grew past its bound: {max_queued} chunks",
		);
		assert_eq!(received.len(), expected.len(), "bytes were dropped or duplicated");
		assert_eq!(received, expected, "chunks must arrive losslessly and in order");
	}

	/// When the JS side dies (`forward` fails: threadsafe function aborted on
	/// env teardown), the pump must drop its receiver so parked and future
	/// sends fail fast — the pipe readers keep draining the child instead of
	/// wedging it on a full bridge queue.
	#[tokio::test(flavor = "multi_thread")]
	async fn bridge_pump_death_disconnects_channel_without_blocking_senders() {
		let (tx, rx) = flume::bounded::<String>(4);
		let pump =
			tokio::spawn(pump_chunks(rx, FORWARD_STALL_TIMEOUT, None, async |_payload: String| false));
		let producer = tokio::spawn(async move {
			let mut disconnected = 0usize;
			for _ in 0..64 {
				if tx.send_async("x".repeat(1024)).await.is_err() {
					disconnected += 1;
				}
			}
			disconnected
		});
		let disconnected = time::timeout(Duration::from_secs(5), producer)
			.await
			.expect("sends must not park once the consumer died")
			.expect("producer task");
		assert!(disconnected > 0, "channel should disconnect after the pump stops");
		time::timeout(Duration::from_secs(5), pump)
			.await
			.expect("pump should exit after forward fails")
			.expect("pump task");
	}

	/// A successful run must wait for every accepted bridge chunk even when a
	/// slow JavaScript consumer takes longer than the interrupted-run bound.
	/// Bounding this path reports success while silently dropping queued output.
	#[tokio::test(flavor = "multi_thread")]
	async fn await_drain_preserves_slow_output_after_success() {
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		let forwarded = Arc::new(AtomicBool::new(false));
		let observed = Arc::clone(&forwarded);
		let handle = napi::tokio::spawn(pump_chunks(
			rx,
			FORWARD_STALL_TIMEOUT,
			None,
			async move |_payload: String| {
				time::sleep(INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT + Duration::from_millis(100)).await;
				observed.store(true, Ordering::Release);
				true
			},
		));
		tx.send("accepted".to_string())
			.expect("pump should be connected");
		drop(tx);
		let result = Ok(ShellRunResult {
			exit_code:      Some(0),
			cancelled:      false,
			timed_out:      false,
			minimized:      None,
			working_dir:    None,
			output_dropped: None,
		});

		time::timeout(
			INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT + Duration::from_secs(2),
			await_drain(Some(handle), &result),
		)
		.await
		.expect("successful completion must drain slow accepted output");
		assert!(
			forwarded.load(Ordering::Acquire),
			"accepted output was dropped before success returned"
		);
	}

	/// Regression for #10308: a grandchild that inherits the stdout pipe keeps a
	/// pipe-reader task alive after an interrupted run resolves, so one
	/// bridge-queue sender is never dropped and `pump_chunks` never sees channel
	/// disconnect. `await_drain` must return after the interrupted-run bound and
	/// abort the pump instead of wedging the native promise forever.
	#[tokio::test(flavor = "multi_thread")]
	async fn await_drain_returns_when_a_reader_orphans_a_sender_after_timeout() {
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		let orphan = tx.clone();
		let handle = napi::tokio::spawn(pump_chunks(
			rx,
			FORWARD_STALL_TIMEOUT,
			None,
			async |_payload: String| true,
		));
		drop(tx);
		let result = Ok(ShellRunResult {
			exit_code:      None,
			cancelled:      false,
			timed_out:      true,
			minimized:      None,
			working_dir:    None,
			output_dropped: None,
		});
		let started = time::Instant::now();
		time::timeout(
			INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT + Duration::from_secs(2),
			await_drain(Some(handle), &result),
		)
		.await
		.expect("await_drain must return when an interrupted reader orphans a sender");
		assert!(
			started.elapsed() >= INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT,
			"await_drain returned before its bound; the drain was not actually blocked",
		);
		// The pump was aborted, so its receiver is dropped: the orphaned sender
		// now observes a disconnected channel instead of parking forever.
		assert!(
			orphan.send("late".to_string()).is_err(),
			"aborting the pump must disconnect the channel"
		);
	}

	/// Regression for #12657: a single chunk-forward that never returns (a
	/// wedged JS `call_async` while the child still has megabytes buffered) must
	/// not park the pump forever. The pump abandons the stalled forward after
	/// `stall_timeout` and returns, dropping `rx` so the pipe reader parked on a
	/// full bridge disconnects, the child unblocks and exits, and the run
	/// settles instead of stranding as `running`.
	#[tokio::test(flavor = "multi_thread")]
	async fn pump_disconnects_when_a_single_forward_wedges() {
		const STALL: Duration = Duration::from_millis(100);
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		// Prime one chunk so the pump enters `forward`, which then wedges.
		tx.send("first".to_string()).expect("send primes the pump");
		let started = time::Instant::now();
		let pump = napi::tokio::spawn(pump_chunks(rx, STALL, None, async |_payload: String| {
			std::future::pending::<bool>().await
		}));
		time::timeout(STALL + Duration::from_secs(5), pump)
			.await
			.expect("pump must return after the per-forward stall deadline")
			.expect("pump task");
		assert!(
			started.elapsed() >= STALL,
			"pump returned before its stall deadline; the forward was not actually blocked",
		);
		// The pump dropped `rx`, so a pipe reader's send now fails fast instead
		// of parking forever — the deadlock breaker.
		assert!(
			tx.send_async("late".to_string()).await.is_err(),
			"the wedged pump must disconnect the bridge so the pipe reader unblocks",
		);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn embedded_external_command_runs_in_its_own_session() {
		use std::{
			collections::HashMap, ffi::CString, fs::File, io::Write as _,
			os::unix::ffi::OsStrExt as _, path::PathBuf,
		};

		/// A FIFO the child holds on until the test has read its session, so
		/// the child is still alive however late that read comes. Dropping it
		/// releases the child and removes the FIFO, also when an assertion
		/// fails.
		struct Hold {
			path:   PathBuf,
			writer: Option<File>,
		}

		impl Hold {
			fn new() -> Self {
				let path =
					std::env::temp_dir().join(format!("pi-natives-session-hold-{}", std::process::id()));
				let _ = std::fs::remove_file(&path);
				let c_path = CString::new(path.as_os_str().as_bytes()).expect("temp path has no NUL");
				// SAFETY: `c_path` is a valid NUL-terminated path.
				let made = unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) };
				assert_eq!(made, 0, "mkfifo failed: {}", std::io::Error::last_os_error());
				Self { path, writer: None }
			}

			/// Writes the line that ends the child's `read`. The descriptor
			/// stays open until drop, so the line stays in the FIFO even when
			/// the child opens it later.
			fn release(&mut self) -> std::io::Result<()> {
				if self.writer.is_none() {
					// Read-write opens of a FIFO never wait for the other end.
					let mut fifo = File::options().read(true).write(true).open(&self.path)?;
					fifo.write_all(b"\n")?;
					self.writer = Some(fifo);
				}
				Ok(())
			}
		}

		impl Drop for Hold {
			fn drop(&mut self) {
				let _ = self.release();
				let _ = std::fs::remove_file(&self.path);
			}
		}

		let mut hold = Hold::new();
		let env = HashMap::from([("HOLD".to_string(), hold.path.to_string_lossy().into_owned())]);
		let shell = CoreShell::new(None);
		let (tx, rx) = flume::unbounded::<String>();
		let handle = tokio::spawn(async move {
			shell
				.run(
					CoreShellRunOptions {
						command:    "sh -c 'printf \"%d\\n\" \"$$\"; exec 3<>\"$HOLD\"; read -r line \
						             <&3'"
							.to_string(),
						cwd:        None,
						env:        Some(env),
						timeout_ms: None,
						filesystem: None,
						pipe_taps:  None,
						trace:      None,
					},
					Some(tx),
					CancelToken::default(),
				)
				.await
		});
		let child_pid = time::timeout(Duration::from_secs(5), rx.recv_async())
			.await
			.expect("timed out waiting for child pid")
			.expect("missing child pid chunk")
			.trim()
			.parse::<i32>()
			.expect("child pid parses");
		// SAFETY: `getsid(0)` only queries the current process session; the
		// return value is checked below. Inside a PID namespace (e.g. the
		// containerized CI runner) the host's session leader can live outside
		// the namespace, so `getsid(0)` legitimately reports 0 — only -1 is a
		// real failure. The meaningful invariant is that the child detached
		// into its own session (`child_sid == child_pid`, distinct from host).
		let host_sid = unsafe { libc::getsid(0) };
		assert!(host_sid >= 0, "getsid(0) failed: {}", std::io::Error::last_os_error());
		// SAFETY: `child_pid` is a live positive PID reported by the child; the
		// return value is checked below.
		let child_sid = unsafe { libc::getsid(child_pid) };
		assert!(child_sid > 0, "getsid({child_pid}) failed: {}", std::io::Error::last_os_error());
		// Release the child: the line ends its `read`, so `sh` exits 0.
		hold.release().expect("release the child");
		let result = time::timeout(Duration::from_secs(30), handle)
			.await
			.expect("the child did not exit after its release")
			.expect("shell task panicked")
			.expect("shell run");
		drop(hold);
		assert_eq!(result.exit_code, Some(0));
		assert_ne!(child_sid, host_sid);
		assert_eq!(child_sid, child_pid);
	}

	/// Waits until process `pid` sleeps in a blocking call: state `S` in
	/// `/proc/<pid>/stat`, looked at 1 ms apart at first and at most 20 ms
	/// apart later.
	#[cfg(target_os = "linux")]
	async fn wait_until_asleep(pid: i32) {
		let deadline = time::Instant::now() + Duration::from_secs(30);
		let mut pause = Duration::from_millis(1);
		loop {
			let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
			// `pid (comm) state ...`: comm may hold spaces and parentheses, so
			// the state is the first field after the last `)`.
			if stat
				.rsplit_once(')')
				.is_some_and(|(_, rest)| rest.trim_start().starts_with('S'))
			{
				return;
			}
			assert!(time::Instant::now() < deadline, "process {pid} never went to sleep");
			time::sleep(pause).await;
			pause = (pause * 2).min(Duration::from_millis(20));
		}
	}

	/// Off Linux there is no `/proc` to see the process blocked, so the old
	/// setup sleep stays.
	#[cfg(not(target_os = "linux"))]
	async fn wait_until_asleep(_pid: i32) {
		time::sleep(Duration::from_millis(10)).await;
	}

	#[tokio::test]
	async fn read_output_stops_when_cancelled_before_pipe_eof() {
		let shell = CoreShell::new(None);
		let (tx, rx) = flume::unbounded::<String>();
		let mut cancel = CancelToken::default();
		let abort = cancel.emplace_abort_token();
		let handle = tokio::spawn(async move {
			shell
				.run(
					CoreShellRunOptions {
						// `sh` prints its pid once the background job holds the
						// output pipe, then waits for that job.
						command:    "sh -c 'sleep 30 & printf \"%d\\n\" \"$$\"; wait'".to_string(),
						cwd:        None,
						env:        None,
						timeout_ms: None,
						filesystem: None,
						pipe_taps:  None,
						trace:      None,
					},
					Some(tx),
					cancel,
				)
				.await
		});

		// Cancel only once the background job holds the pipe open and `sh`
		// sleeps in `wait`, so the pipe cannot reach EOF on its own.
		let sh_pid = time::timeout(Duration::from_secs(30), rx.recv_async())
			.await
			.expect("sh never printed its pid")
			.expect("missing sh pid chunk")
			.trim()
			.parse::<i32>()
			.expect("sh pid parses");
		wait_until_asleep(sh_pid).await;
		abort.abort(AbortReason::Signal);
		let result = time::timeout(Duration::from_secs(3), handle)
			.await
			.expect("shell run should stop after cancellation")
			.expect("shell task should not panic")
			.expect("shell run should return");
		assert!(result.cancelled);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn timeout_drains_pipeline_output_before_stopping_reader() {
		let shell = CoreShell::new(None);
		let (tx, rx) = flume::unbounded::<String>();
		// The downstream stage reads and writes exactly five complete lines
		// before it emits READY, then blocks in a sixth read. READY therefore
		// proves the reader, rather than merely the producer or pipe, consumed
		// the asserted output. Cancellation makes the sixth read return EOF.
		let mut cancel = CancelToken::default();
		let abort = cancel.emplace_abort_token();
		let handle = tokio::spawn(async move {
			shell
				.run(
					CoreShellRunOptions {
						command:    "{ printf 'x\\nx\\nx\\nx\\nx\\n'; sleep 30; } | { for _ in 1 2 3 4 \
						             5; do IFS= read -r line; printf '%s\\n' \"$line\"; done; printf \
						             'READY\\n' >&2; read -r; }"
							.to_string(),
						cwd:        None,
						env:        None,
						timeout_ms: None,
						filesystem: None,
						pipe_taps:  None,
						trace:      None,
					},
					Some(tx),
					cancel,
				)
				.await
		});
		let mut output = String::new();
		time::timeout(Duration::from_secs(30), async {
			while !output.contains("READY") {
				output.push_str(
					&rx.recv_async()
						.await
						.expect("shell output closed before readiness"),
				);
			}
		})
		.await
		.expect("producer did not become ready");
		abort.abort(AbortReason::Timeout);
		let result = time::timeout(Duration::from_secs(10), handle)
			.await
			.expect("shell run did not stop after timeout")
			.expect("shell task panicked")
			.expect("shell run");
		while let Ok(chunk) = rx.recv_async().await {
			output.push_str(&chunk);
		}

		assert!(result.timed_out);
		assert_eq!(output.lines().filter(|line| *line == "x").count(), 5);
	}
}
