//! Reduction of the real trace journal, one event at a time. Node keys
//! never come from source matching.
use std::{
	collections::{BTreeMap, HashMap, HashSet, VecDeque},
	hash::Hash,
	sync::Arc,
};

use bstr::{BStr, BString, ByteSlice};

use super::{
	analysis::Analysis,
	model::{NodeKey, Timeline, Watch},
	printer::Cache,
};
use crate::bash::{
	event::{AssignScope, Construct, NodeKind, ResolvedKind},
	ids::{CmdTag, Vpid},
	syntax::NodeId,
	trace::{
		self,
		history::{HISTORY_EVENTS, HISTORY_OUTPUT_BYTES, HistoryData, HistoryEvent},
		syntax::UnitSyntax,
	},
};

pub(crate) trait VizSource {
	fn script(&self) -> &BStr;
	fn unit_count(&self) -> usize;
	fn unit(&self, index: usize) -> Option<SourceUnit<'_>>;
	fn cache(&self) -> &Cache;
}
pub(crate) struct SourceUnit<'a> {
	pub index:      u32,
	pub source:     &'a BStr,
	pub at:         Option<u32>,
	pub line:       u32,
	pub syntax:     Option<&'a UnitSyntax>,
	pub projection: u32,
	pub nodes:      &'a [trace::Node],
	/// See [`trace::Unit::callout`].
	pub callout:    bool,
	/// See [`trace::Unit::cut`]: drawn as dropped at the trace's limit.
	pub cut:        bool,
}
#[derive(Debug)]
pub(crate) struct Observation<'a> {
	pub state:          trace::State,
	pub status:         Option<i32>,
	pub duration_ns:    u64,
	pub iteration:      Option<u32>,
	pub iterations:     Option<u32>,
	pub taken:          Option<bool>,
	pub argv:           &'a [BString],
	pub env:            &'a [(BString, BString)],
	pub resolved:       Option<ResolvedKind>,
	pub pid:            Option<u32>,
	pub pipeline:       &'a [i32],
	pub executed_at_ns: Option<u64>,
	pub execution_seq:  Option<u64>,
	live:               u32,
}
impl Default for Observation<'_> {
	fn default() -> Self {
		Self {
			state:          trace::State::Pending,
			status:         None,
			duration_ns:    0,
			iteration:      None,
			iterations:     None,
			taken:          None,
			argv:           &[],
			env:            &[],
			resolved:       None,
			pid:            None,
			pipeline:       &[],
			executed_at_ns: None,
			execution_seq:  None,
			live:           0,
		}
	}
}
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Binding {
	GlobalRoot,
	Process(AssignScope, Vpid),
	UnlocatedLocal,
	Env(CmdTag),
	Iteration(Option<Vpid>, u64),
	Unknown(AssignScope, u64),
}
impl Binding {
	fn identity(self) -> Option<String> {
		match self {
			Self::GlobalRoot => Some("global".into()),
			Self::Process(AssignScope::Local, pid) => Some(format!("local:{}:binding:unknown", pid.0)),
			Self::UnlocatedLocal => Some("local:process:unknown:binding:unknown".into()),
			Self::Process(scope, pid) => Some(format!("{}:{}", scope_name(scope), pid.0)),
			Self::Env(command) => {
				Some(format!("env:{}:{}:{}", command.run.0, command.vpid.0, command.seq))
			},
			Self::Iteration(Some(pid), _) => Some(format!("iteration:{}", pid.0)),
			Self::Iteration(None, seq) => Some(format!("iteration:unknown:{seq}")),
			Self::Unknown(..) => None,
		}
	}
}
/// The newest value a binding set, owned so a reduction outlives the events
/// it applied.
#[derive(Clone)]
struct Setter {
	name:        BString,
	value:       BString,
	full_length: Option<u32>,
	scope:       Option<AssignScope>,
	binding:     Binding,
	node:        Option<NodeKey>,
	seq:         u64,
}
const fn scope_name(scope: AssignScope) -> &'static str {
	match scope {
		AssignScope::Global => "global",
		AssignScope::Local => "local",
		AssignScope::Env => "env",
		AssignScope::Subshell => "subshell",
	}
}

/// One node's state as the applied events set it, owned so the reduction
/// keeps no event.
#[derive(Clone, Debug)]
struct Observed {
	state:          trace::State,
	status:         Option<i32>,
	duration_ns:    u64,
	iteration:      Option<u32>,
	iterations:     Option<u32>,
	taken:          Option<bool>,
	argv:           Vec<BString>,
	env:            Vec<(BString, BString)>,
	resolved:       Option<ResolvedKind>,
	pid:            Option<u32>,
	pipeline:       Vec<i32>,
	executed_at_ns: Option<u64>,
	execution_seq:  Option<u64>,
	live:           u32,
}
impl Default for Observed {
	fn default() -> Self {
		Self {
			state:          trace::State::Pending,
			status:         None,
			duration_ns:    0,
			iteration:      None,
			iterations:     None,
			taken:          None,
			argv:           Vec::new(),
			env:            Vec::new(),
			resolved:       None,
			pid:            None,
			pipeline:       Vec::new(),
			executed_at_ns: None,
			execution_seq:  None,
			live:           0,
		}
	}
}
impl Observed {
	fn view(&self) -> Observation<'_> {
		Observation {
			state:          self.state,
			status:         self.status,
			duration_ns:    self.duration_ns,
			iteration:      self.iteration,
			iterations:     self.iterations,
			taken:          self.taken,
			argv:           &self.argv,
			env:            &self.env,
			resolved:       self.resolved,
			pid:            self.pid,
			pipeline:       &self.pipeline,
			executed_at_ns: self.executed_at_ns,
			execution_seq:  self.execution_seq,
			live:           self.live,
		}
	}
}

/// Records a [`Fifo`] gathers before they freeze into a chunk its copies
/// share.
const FIFO_CHUNK: usize = 1024;

/// A frozen chunk of a [`Fifo`]'s records: each key's newest record in the
/// chunk, as its insertion ordinal and value; the largest ordinal; and the
/// heap bytes the records weigh.
struct FifoChunk<K, V> {
	records: HashMap<K, (u64, V)>,
	newest:  u64,
	bytes:   usize,
}

/// A map that forgets its oldest key past [`HISTORY_EVENTS`] keys, so a
/// table keyed by execution stays bounded however long the run. A journal
/// held whole never has more keys than that.
///
/// Each key inserted while absent takes the next ordinal, and the keys
/// present are those with the newest [`HISTORY_EVENTS`] ordinals: what a map
/// with a queue of its keys keeps. Records freeze in chunks of
/// [`FIFO_CHUNK`] that every copy shares, so a copy (a replay checkpoint)
/// owns only its open records and one pointer per chunk. A key's newest
/// record (the open ones first, then the newest chunk's) holds its value; a
/// change to a key whose record is frozen writes an open record with the
/// same ordinal.
#[derive(Clone)]
struct Fifo<K, V> {
	/// Frozen chunks, oldest first.
	frozen:   VecDeque<Arc<FifoChunk<K, V>>>,
	/// Records since the last chunk froze.
	open:     HashMap<K, (u64, V)>,
	/// Ordinals taken.
	inserted: u64,
	/// Records held, the superseded and forgotten ones included.
	records:  usize,
	/// Heap bytes a record owns besides its slot.
	weigh:    fn(&K, &V) -> usize,
}
impl<K: Clone + Eq + Hash, V: Clone> Fifo<K, V> {
	fn new(weigh: fn(&K, &V) -> usize) -> Self {
		Self { frozen: VecDeque::new(), open: HashMap::new(), inserted: 0, records: 0, weigh }
	}

	/// The oldest ordinal still present.
	const fn floor(&self) -> u64 {
		self.inserted.saturating_sub(HISTORY_EVENTS as u64)
	}

	/// Heap bytes of one record: its slot and what it owns.
	fn weight(&self, key: &K, value: &V) -> usize {
		size_of::<(K, (u64, V))>() + (self.weigh)(key, value)
	}

	/// Every record, newest first: the open ones, then each chunk's from
	/// the newest chunk.
	fn newest_first(&self) -> impl Iterator<Item = (&K, &(u64, V))> {
		self.open.iter().chain(
			self
				.frozen
				.iter()
				.rev()
				.flat_map(|chunk| chunk.records.iter()),
		)
	}

	/// `key`'s newest record, when `key` is present.
	fn record(&self, key: &K) -> Option<&(u64, V)> {
		let record = self.open.get(key).or_else(|| {
			self
				.frozen
				.iter()
				.rev()
				.find_map(|chunk| chunk.records.get(key))
		})?;
		(record.0 >= self.floor()).then_some(record)
	}

	fn get(&self, key: &K) -> Option<&V> {
		self.record(key).map(|(_, value)| value)
	}

	fn get_mut(&mut self, key: &K) -> Option<&mut V> {
		match self.open.get(key) {
			Some(&(ordinal, _)) if ordinal < self.floor() => return None,
			Some(_) => {},
			None => {
				let (ordinal, value) = self.record(key)?.clone();
				self.forget();
				self.write(key.clone(), ordinal, value);
			},
		}
		self.open.get_mut(key).map(|(_, value)| value)
	}

	fn insert(&mut self, key: K, value: V) {
		let known = self.record(&key).map(|&(ordinal, _)| ordinal);
		let ordinal = known.unwrap_or_else(|| {
			self.inserted += 1;
			self.inserted - 1
		});
		self.forget();
		self.write(key, ordinal, value);
	}

	fn entry_or_default(&mut self, key: K) -> &mut V
	where
		V: Default,
	{
		if self.get_mut(&key).is_none() {
			self.insert(key.clone(), V::default());
		}
		// The key is present and its record open: `get_mut` and `insert`
		// write it last.
		let ordinal = self.inserted.saturating_sub(1);
		&mut self
			.open
			.entry(key)
			.or_insert_with(|| (ordinal, V::default()))
			.1
	}

	/// Put a record in the open map, freezing the open records first when
	/// they fill a chunk and `key` is not among them.
	fn write(&mut self, key: K, ordinal: u64, value: V) {
		if self.open.len() >= FIFO_CHUNK && !self.open.contains_key(&key) {
			let records = std::mem::take(&mut self.open);
			let newest = records
				.values()
				.map(|&(ordinal, _)| ordinal)
				.max()
				.unwrap_or(0);
			let bytes = records
				.iter()
				.map(|(key, (_, value))| self.weight(key, value))
				.sum();
			self
				.frozen
				.push_back(Arc::new(FifoChunk { records, newest, bytes }));
		}
		if self.open.insert(key, (ordinal, value)).is_none() {
			self.records += 1;
		}
	}

	/// Drop the chunks that hold only forgotten records; rebuild the records
	/// once the superseded and forgotten ones outnumber the present ones.
	fn forget(&mut self) {
		let floor = self.floor();
		while let Some(oldest) = self.frozen.front()
			&& oldest.newest < floor
		{
			self.records -= oldest.records.len();
			self.frozen.pop_front();
		}
		let present = usize::try_from(self.inserted - floor).unwrap_or(usize::MAX);
		if self.records > present.saturating_mul(2).saturating_add(2 * FIFO_CHUNK) {
			let mut seen = HashSet::new();
			let mut live: Vec<(K, (u64, V))> = self
				.newest_first()
				.filter(|(key, _)| seen.insert(*key))
				.filter(|(_, record)| record.0 >= floor)
				.map(|(key, record)| (key.clone(), record.clone()))
				.collect();
			live.sort_by_key(|(_, (ordinal, _))| *ordinal);
			self.frozen.clear();
			self.open.clear();
			self.records = 0;
			for (key, (ordinal, value)) in live {
				self.write(key, ordinal, value);
			}
		}
	}

	/// Values in the order their keys first arrived.
	fn values(&self) -> impl Iterator<Item = &V> {
		let floor = self.floor();
		let mut seen = HashSet::new();
		let mut live: Vec<&(u64, V)> = self
			.newest_first()
			.filter(|(key, _)| seen.insert(*key))
			.map(|(_, record)| record)
			.filter(|record| record.0 >= floor)
			.collect();
		live.sort_by_key(|record| record.0);
		live.into_iter().map(|(_, value)| value)
	}

	/// Heap bytes a copy owns alone: its open records and a pointer per
	/// chunk.
	fn own_bytes(&self) -> usize {
		self
			.open
			.iter()
			.map(|(key, (_, value))| self.weight(key, value))
			.sum::<usize>()
			+ self.frozen.len() * size_of::<Arc<FifoChunk<K, V>>>()
	}

	/// The chunks this map shares with its copies, each as its address and
	/// heap bytes.
	fn shared(&self) -> impl Iterator<Item = (*const u8, usize)> {
		self
			.frozen
			.iter()
			.map(|chunk| (Arc::as_ptr(chunk).cast::<u8>(), chunk.bytes))
	}
}

/// The node of each simple command still running, by its output tag: what
/// an `Assign` or `IterStart` naming its command falls back to for its
/// setter's node. A command's entry goes at its own `CmdEnd`; past
/// [`HISTORY_EVENTS`] entries the oldest goes too, as from a [`Fifo`]. So it
/// holds the running commands alone, and a replay checkpoint's copy of it
/// stays small however many commands the run executed: a table of every
/// execution, frozen in chunks the checkpoints share, would make the
/// checkpoints' heap grow with the run's length.
#[derive(Clone, Default)]
struct Producers {
	/// Each running command's node, with the ordinal its entry took.
	running:  HashMap<CmdTag, (u64, NodeKey)>,
	/// The running commands by ordinal, oldest first.
	order:    BTreeMap<u64, CmdTag>,
	/// Ordinals taken.
	inserted: u64,
}
impl Producers {
	fn insert(&mut self, command: CmdTag, key: NodeKey) {
		if let Some(entry) = self.running.get_mut(&command) {
			entry.1 = key;
			return;
		}
		let ordinal = self.inserted;
		self.inserted += 1;
		self.running.insert(command, (ordinal, key));
		self.order.insert(ordinal, command);
		let floor = self.inserted.saturating_sub(HISTORY_EVENTS as u64);
		while let Some(oldest) = self.order.first_entry()
			&& *oldest.key() < floor
		{
			self.running.remove(&oldest.remove());
		}
	}

	fn get(&self, command: &CmdTag) -> Option<NodeKey> {
		self.running.get(command).map(|&(_, key)| key)
	}

	/// `command` ended at `key`: its entry goes when it is that node's (a
	/// compound command's end can carry the tag of the last simple command
	/// it ran, which keeps its entry until its own end).
	fn end(&mut self, command: &CmdTag, key: NodeKey) {
		if let Some(&(ordinal, node)) = self.running.get(command)
			&& node == key
		{
			self.running.remove(command);
			self.order.remove(&ordinal);
		}
	}

	/// Heap bytes of its entries.
	fn heap_bytes(&self) -> usize {
		self.running.len() * (size_of::<(CmdTag, (u64, NodeKey))>() + size_of::<(u64, CmdTag)>())
	}
}

/// Output bytes a reduction gathers before they freeze into a chunk its
/// copies share.
const OUTPUT_CHUNK: usize = 64 * 1024;

/// The newest output a reduction keeps: at most [`HISTORY_OUTPUT_BYTES`],
/// cut on a character boundary. Older output is frozen in chunks that every
/// copy shares, so a copy (a replay checkpoint) owns only its open chunk and
/// one pointer per frozen one. A frozen chunk goes once the newer output
/// holds [`HISTORY_OUTPUT_BYTES`] without it.
#[derive(Clone, Default)]
struct OutputTail {
	/// Frozen chunks, oldest first.
	frozen:     VecDeque<Arc<str>>,
	/// Bytes of the frozen chunks.
	frozen_len: usize,
	/// Output since the last chunk froze.
	open:       String,
}
impl OutputTail {
	fn push(&mut self, text: &str) {
		self.open.push_str(text);
		if self.open.len() >= OUTPUT_CHUNK {
			self.freeze();
		} else {
			self.drop_old();
		}
	}

	/// Freeze the open output into a chunk every copy shares.
	fn freeze(&mut self) {
		if !self.open.is_empty() {
			let chunk: Arc<str> = Arc::from(std::mem::take(&mut self.open));
			self.frozen_len += chunk.len();
			self.frozen.push_back(chunk);
		}
		self.drop_old();
	}

	/// Drop the oldest frozen chunks while the newer output holds
	/// [`HISTORY_OUTPUT_BYTES`] without them.
	fn drop_old(&mut self) {
		while let Some(oldest) = self.frozen.front()
			&& self.frozen_len - oldest.len() + self.open.len() >= HISTORY_OUTPUT_BYTES
		{
			self.frozen_len -= oldest.len();
			self.frozen.pop_front();
		}
	}

	/// The newest [`HISTORY_OUTPUT_BYTES`] of the output.
	fn tail(&self) -> String {
		let mut text = String::with_capacity(self.frozen_len + self.open.len());
		for chunk in &self.frozen {
			text.push_str(chunk);
		}
		text.push_str(&self.open);
		let start = tail_start(&text);
		text.drain(..start);
		text
	}

	/// Heap bytes a copy owns alone: its open chunk and a pointer per frozen
	/// one.
	const fn own_bytes(&self) -> usize {
		self.open.len() + self.frozen.len() * size_of::<Arc<str>>()
	}
}
/// Where the newest [`HISTORY_OUTPUT_BYTES`] of `text` start, on a
/// character boundary.
const fn tail_start(text: &str) -> usize {
	let mut start = text.len().saturating_sub(HISTORY_OUTPUT_BYTES);
	while !text.is_char_boundary(start) {
		start += 1;
	}
	start
}

/// What the event before the next one was, as the next one reads it.
#[derive(Clone)]
struct Previous {
	vpid:   Option<Vpid>,
	assign: Option<(BString, BString)>,
}

/// The one reduction of a journal, applied one event at a time: a whole
/// journal in memory and a paged trace artifact go through it alike. It
/// owns every value it keeps, and every table keyed by execution is
/// bounded, so its memory does not grow with the run's length.
#[derive(Clone)]
pub(crate) struct Reducer {
	root_vpid:    Option<Vpid>,
	applied:      usize,
	elapsed_ns:   u64,
	observations: HashMap<NodeKey, Observed>,
	branches:     HashMap<NodeKey, (bool, i32)>,
	setters:      Fifo<(Binding, BString), Setter>,
	producers:    Producers,
	frames:       Fifo<Vpid, Vec<u64>>,
	next_arm:     Fifo<(Option<Vpid>, Option<u64>, NodeKey), usize>,
	ended:        bool,
	/// Set by the root's own start and end; until then the trace's status
	/// decides.
	executing:    Option<bool>,
	previous:     Option<Previous>,
	output:       OutputTail,
}

impl Reducer {
	/// A reduction before any event; `root_vpid` tells the root's lifecycle
	/// from its children's.
	pub fn new(root_vpid: Option<Vpid>) -> Self {
		Self {
			root_vpid,
			applied: 0,
			elapsed_ns: 0,
			observations: HashMap::new(),
			branches: HashMap::new(),
			setters: Fifo::new(|(_, name), setter| {
				size_of::<Setter>() + name.len() + setter.name.len() + setter.value.len()
			}),
			producers: Producers::default(),
			frames: Fifo::new(|_, stack| stack.len() * size_of::<u64>()),
			next_arm: Fifo::new(|_, _| 0),
			ended: false,
			executing: None,
			previous: None,
			output: OutputTail::default(),
		}
	}

	/// Events applied so far: the cursor this state stands at.
	pub const fn applied(&self) -> usize {
		self.applied
	}

	/// Freeze the output gathered since the last frozen chunk, so a copy
	/// taken after it (a replay checkpoint) shares that output with this
	/// reduction and every later copy instead of owning up to
	/// [`OUTPUT_CHUNK`] of it. What the output holds is unchanged.
	pub fn freeze_output(&mut self) {
		self.output.freeze();
	}

	/// Heap bytes this reduction holds alone, estimated from its tables'
	/// entries and the text they own (not their spare capacity): what a copy
	/// of it costs, besides the chunks copies share ([`Self::shared`]).
	pub fn heap_bytes(&self) -> usize {
		let text = |items: &[BString]| {
			items
				.iter()
				.map(|item| size_of::<BString>() + item.len())
				.sum::<usize>()
		};
		let pairs = |items: &[(BString, BString)]| {
			items
				.iter()
				.map(|(name, value)| 2 * size_of::<BString>() + name.len() + value.len())
				.sum::<usize>()
		};
		let observations: usize = self
			.observations
			.values()
			.map(|observed| {
				size_of::<(NodeKey, Observed)>()
					+ text(observed.argv.as_slice())
					+ pairs(observed.env.as_slice())
					+ observed.pipeline.len() * size_of::<i32>()
			})
			.sum();
		let previous = self
			.previous
			.as_ref()
			.and_then(|previous| previous.assign.as_ref())
			.map_or(0, |(name, value)| name.len() + value.len());
		self.output.own_bytes()
			+ observations
			+ self.branches.len() * size_of::<(NodeKey, (bool, i32))>()
			+ self.setters.own_bytes()
			+ self.producers.heap_bytes()
			+ self.frames.own_bytes()
			+ self.next_arm.own_bytes()
			+ previous
	}

	/// The frozen chunks this reduction shares with its copies (its output's
	/// and its tables'), each as its address and heap bytes: a set of copies
	/// holds each one once.
	pub fn shared(&self) -> impl Iterator<Item = (*const u8, usize)> {
		self
			.output
			.frozen
			.iter()
			.map(|chunk| (Arc::as_ptr(chunk).cast::<u8>(), chunk.len()))
			.chain(self.setters.shared())
			.chain(self.frames.shared())
			.chain(self.next_arm.shared())
	}

	/// Apply the next event.
	pub fn apply(&mut self, source: &impl VizSource, analysis: &Analysis, event: &HistoryEvent) {
		self.applied += 1;
		self.elapsed_ns = event.t_ns;
		let key = event
			.u
			.zip(event.n)
			.map(|(u, n)| NodeKey::engine(u, NodeId(n)));
		if let Some(key) = key {
			let observation = self.observations.entry(key).or_default();
			match &event.data {
				HistoryData::CmdStart => {
					observation.live += 1;
					observation.state = trace::State::Running;
				},
				HistoryData::CmdExpanded { argv, assigns, resolved, .. } => {
					observation.argv.clone_from(argv);
					observation.env.clone_from(assigns);
					observation.resolved = Some(*resolved);
				},
				HistoryData::CmdEnd { status, dur_ns, pipestatus } => {
					observation.live = observation.live.saturating_sub(1);
					observation.status = Some(*status);
					observation.duration_ns = observation.duration_ns.saturating_add(*dur_ns);
					observation.pipeline.clone_from(pipestatus);
					observation.executed_at_ns = Some(event.t_ns);
					observation.execution_seq = Some(event.seq);
					observation.state = if observation.live > 0 {
						trace::State::Running
					} else if *status == 0 {
						trace::State::Ok
					} else {
						trace::State::Fail
					};
				},
				HistoryData::Branch { taken, .. } => observation.taken = Some(*taken),
				HistoryData::IterStart { iteration, .. } => observation.iteration = Some(*iteration),
				HistoryData::LoopEnd { iterations } => observation.iterations = Some(*iterations),
				HistoryData::Spawn { pid, .. } | HistoryData::Background { pid } => {
					observation.pid = Some(*pid);
				},
				_ => {},
			}
			if (matches!(event.data, HistoryData::CmdExpanded { .. })
				|| (matches!(event.data, HistoryData::CmdStart)
					&& source
						.unit(key.unit as usize)
						.and_then(|unit| unit.nodes.get(key.node.0 as usize))
						.is_some_and(|n| n.k == NodeKind::Simple)))
				&& let Some(command) = event.command
			{
				self.producers.insert(command, key);
			}
			if matches!(event.data, HistoryData::CmdEnd { .. })
				&& let Some(command) = event.command
			{
				self.producers.end(&command, key);
			}
		}
		match &event.data {
			HistoryData::Branch { construct, taken, status } => {
				if let Some(owner) = key
					&& let Some(conditions) = analysis.branch_conditions.get(&owner)
				{
					let frame = event
						.vpid
						.and_then(|pid| self.frames.get(&pid))
						.and_then(|frames| frames.last())
						.copied();
					let activation = (event.vpid, frame, owner);
					let arm = match construct {
						Construct::If => {
							self.next_arm.insert(activation, 1);
							Some(0)
						},
						Construct::Elif => self.next_arm.get_mut(&activation).map(|next| {
							let arm = *next;
							*next += 1;
							arm
						}),
						Construct::While | Construct::Until => Some(0),
						_ => None,
					};
					if let Some(condition) = arm.and_then(|arm| conditions.get(arm)) {
						self.branches.insert(*condition, (*taken, *status));
					}
				}
			},
			HistoryData::Output { text, .. } => self.output.push(&text.to_str_lossy()),
			HistoryData::RunStart if root_event(event, self.root_vpid) => {
				self.ended = false;
				self.executing = Some(true);
			},
			HistoryData::RunEnd { .. }
				if root_event(event, self.root_vpid)
					&& (event.segment.is_none() || event.logical_end) =>
			{
				self.ended = true;
				self.executing = Some(false);
			},
			HistoryData::FuncEnter { .. } => {
				if let Some(vpid) = event.vpid {
					let stack = self.frames.entry_or_default(vpid);
					stack.push(event.seq);
					if stack.len() > HISTORY_EVENTS {
						stack.remove(0);
					}
				}
			},
			HistoryData::FuncExit { .. } => {
				if let Some(vpid) = event.vpid
					&& let Some(stack) = self.frames.get_mut(&vpid)
				{
					stack.pop();
				}
			},
			HistoryData::IterStart { name, value, .. } if !name.is_empty() => {
				let committed = self.previous.as_ref().is_some_and(|previous| {
					previous.vpid == event.vpid
						&& previous
							.assign
							.as_ref()
							.is_some_and(|(assigned, observed)| assigned == name && observed == value)
				});
				if !committed {
					let location = setter_key(
						source,
						analysis,
						key,
						event
							.command
							.and_then(|command| self.producers.get(&command)),
					);
					let binding =
						Binding::Iteration(event.vpid, if event.vpid.is_some() { 0 } else { event.seq });
					self.setters.insert((binding, name.clone()), Setter {
						name: name.clone(),
						value: value.clone(),
						full_length: None,
						scope: None,
						binding,
						node: location,
						seq: event.seq,
					});
				}
			},
			HistoryData::Assign { name, value, full_len, scope } => {
				let vpid = event
					.vpid
					.or_else(|| event.command.map(|command| command.vpid));
				// Unknown provenance stays explicitly unknown, never root/global
				// by guess.
				let binding = match scope {
					AssignScope::Global if vpid.is_some() && vpid == self.root_vpid => {
						Some(Binding::GlobalRoot)
					},
					AssignScope::Global | AssignScope::Subshell => {
						vpid.map(|pid| Binding::Process(*scope, pid))
					},
					// Assign reports a category, not the dynamic-scope binding
					// owner.
					AssignScope::Local => {
						Some(vpid.map_or(Binding::UnlocatedLocal, |pid| Binding::Process(*scope, pid)))
					},
					AssignScope::Env => event.command.map(Binding::Env),
				}
				.unwrap_or(Binding::Unknown(*scope, event.seq));
				let node = setter_key(
					source,
					analysis,
					key,
					event
						.command
						.and_then(|command| self.producers.get(&command)),
				);
				self.setters.insert((binding, name.clone()), Setter {
					name: name.clone(),
					value: value.clone(),
					full_length: u32::try_from(*full_len).ok(),
					scope: Some(*scope),
					binding,
					node,
					seq: event.seq,
				});
			},
			_ => {},
		}
		self.previous = Some(Previous {
			vpid:   event.vpid,
			assign: match &event.data {
				HistoryData::Assign { name, value, .. } => Some((name.clone(), value.clone())),
				_ => None,
			},
		});
	}
}

/// What a presentation shows of a journal besides its applied events.
pub(crate) struct Window {
	/// Events in the journal.
	pub length:      usize,
	/// Events applied: the replay position.
	pub cursor:      usize,
	/// A cursor was asked for: present the replay position, not the end.
	pub replay:      bool,
	/// The run's measured length.
	pub duration_ns: u64,
	/// The run's status, once it ended.
	pub status:      Option<i32>,
	/// The trace's clock at its last folded event.
	pub t_ns:        u64,
	/// An event was lost for good (dropped at a limit, or a legacy trace's
	/// uncounted loss): the presentation says its history was trimmed. Events
	/// a trace artifact holds, or a preview left out, are not lost.
	pub trimmed:     bool,
}

pub(crate) struct Runtime<'a> {
	observations:  HashMap<NodeKey, Observation<'a>>,
	active:        HashSet<NodeKey>,
	branches:      HashMap<NodeKey, (bool, i32)>,
	watches:       Vec<Watch>,
	pub output:    String,
	pub timeline:  Timeline,
	pub running:   bool,
	pub executing: bool,
	pub message:   Option<String>,
}
impl<'a> Runtime<'a> {
	pub fn observation(&self, key: NodeKey) -> Option<&Observation<'a>> {
		self.observations.get(&key)
	}

	pub fn active(&self, key: NodeKey) -> bool {
		self.active.contains(&key)
	}

	pub fn watches(&self) -> &[Watch] {
		&self.watches
	}

	pub fn branch(&self, key: NodeKey) -> Option<bool> {
		self.branches.get(&key).map(|&(taken, _)| taken)
	}

	pub fn branch_status(&self, key: NodeKey) -> Option<i32> {
		self.branches.get(&key).map(|&(_, status)| status)
	}

	/// The presentation state of `reducer`, which applied `window.cursor`
	/// events, over `source`'s nodes.
	pub(super) fn finish(
		source: &'a impl VizSource,
		analysis: &Analysis,
		reducer: &'a Reducer,
		window: &Window,
	) -> Self {
		let mut result = Self {
			observations: reducer
				.observations
				.iter()
				.map(|(&key, observed)| (key, observed.view()))
				.collect(),
			active:       HashSet::new(),
			branches:     reducer.branches.clone(),
			watches:      Vec::new(),
			output:       reducer.output.tail(),
			timeline:     Timeline {
				length:      window.length,
				cursor:      window.cursor,
				elapsed_ns:  reducer.elapsed_ns,
				duration_ns: window.duration_ns,
				trimmed:     window.trimmed.then_some(true),
			},
			running:      false,
			executing:    reducer.executing.unwrap_or_else(|| window.status.is_none()),
			message:      None,
		};
		let mut ended = reducer.ended;
		if !window.replay {
			result.timeline.elapsed_ns = result.timeline.elapsed_ns.max(window.t_ns);
			ended = window.status.is_some() || ended;
			result.executing = !ended;
			for u in 0..source.unit_count() {
				let Some(unit) = source.unit(u) else { continue };
				for (n, node) in unit.nodes.iter().enumerate() {
					let key = NodeKey::engine(u as u32, NodeId(n as u32));
					let previous = result.observations.remove(&key).unwrap_or_default();
					result.observations.insert(key, Observation {
						state:          if node.live > 0 {
							trace::State::Running
						} else if let Some(status) = node.st {
							if status == 0 {
								trace::State::Ok
							} else {
								trace::State::Fail
							}
						} else if ended {
							trace::State::Skipped
						} else {
							trace::State::Pending
						},
						status:         node.st,
						duration_ns:    node.ns,
						iteration:      node.iter,
						iterations:     node.iters,
						taken:          node.taken,
						argv:           &node.argv,
						env:            &node.env,
						resolved:       node.res,
						pid:            node.pid,
						pipeline:       &node.pipe,
						executed_at_ns: node.end_ns.or(previous.executed_at_ns),
						execution_seq:  node.end_seq.or(previous.execution_seq),
						live:           node.live,
					});
				}
			}
		}
		for u in 0..source.unit_count() {
			let Some(unit) = source.unit(u) else { continue };
			for (n, node) in unit.nodes.iter().enumerate() {
				let key = NodeKey::engine(u as u32, NodeId(n as u32));
				let observation = result.observations.entry(key).or_default();
				if ended && observation.state == trace::State::Pending {
					observation.state = trace::State::Skipped;
				}
				if observation.live > 0
					&& node.hi > node.lo
					&& observation.resolved != Some(ResolvedKind::Function)
					&& matches!(node.k, NodeKind::Simple | NodeKind::Arith | NodeKind::Cond)
				{
					result.active.insert(key);
				}
			}
		}
		// A substitution can run a leaf inside another leaf. Only deepest actual
		// leaves light up.
		let active: Vec<_> = result.active.iter().copied().collect();
		for leaf in &active {
			let mut parent = analysis.parents.get(leaf).copied();
			for _ in 0..analysis.parents.len() {
				let Some(key) = parent else { break };
				result.active.remove(&key);
				parent = analysis.parents.get(&key).copied();
			}
		}
		for leaf in &active {
			let mut unit = source.unit(leaf.unit as usize);
			for _ in 0..source.unit_count() {
				let Some(parent) = unit
					.as_ref()
					.and_then(|unit| unit.syntax)
					.and_then(|syntax| syntax.parent)
				else {
					break;
				};
				let Some(parent_unit) = source.unit(parent.unit as usize) else {
					break;
				};
				let word = NodeKey::engine(parent.unit, NodeId(parent.node));
				let mut node = analysis.owners.get(&word).copied();
				for _ in 0..=analysis.parents.len() {
					let Some(key) = node else { break };
					result.active.remove(&key);
					node = analysis.parents.get(&key).copied();
				}
				unit = Some(parent_unit);
			}
		}
		result.running = !result.active.is_empty();
		result.watches = reducer
			.setters
			.values()
			.map(|setter| Watch {
				name:        setter.name.to_str_lossy().into_owned(),
				value:       setter.value.to_str_lossy().into_owned(),
				full_length: setter.full_length,
				scope:       setter.scope.map(|scope| scope_name(scope).into()),
				scope_id:    setter.binding.identity(),
				node:        setter.node,
				range:       setter
					.node
					.and_then(|key| setter_range(source, analysis, key)),
				setter_seq:  Some(setter.seq),
			})
			.collect();
		result.watches.sort_by_key(|watch| watch.setter_seq);
		if window.replay && window.length == 0 {
			result.message = Some("Replay unavailable: this trace has no retained history".into());
		}
		result
	}
}

fn root_event(event: &HistoryEvent, root: Option<Vpid>) -> bool {
	event.vpid == root
}
fn setter_key(
	source: &impl VizSource,
	analysis: &super::analysis::Analysis,
	key: Option<NodeKey>,
	command: Option<NodeKey>,
) -> Option<NodeKey> {
	let valid = |key: NodeKey| {
		source
			.unit(key.unit as usize)
			.and_then(|unit| unit.nodes.get(key.node.0 as usize))
			.is_some_and(|node| node.hi > node.lo && node.k != NodeKind::Word)
	};
	key.filter(|&key| valid(key))
		.or_else(|| {
			key.and_then(|key| analysis.owners.get(&key).copied())
				.filter(|&key| valid(key))
		})
		.or_else(|| command.filter(|&key| valid(key)))
}
fn setter_range(
	source: &impl VizSource,
	analysis: &super::analysis::Analysis,
	key: NodeKey,
) -> Option<[u32; 2]> {
	let unit = source.unit(key.unit as usize)?;
	let span = *analysis.spans.get(&key)?;
	super::printer::source_map(source, &unit).range(span)
}

#[cfg(test)]
mod fifo_tests {
	use std::collections::{HashMap, HashSet, VecDeque};

	use super::{FIFO_CHUNK, Fifo, HISTORY_EVENTS};

	/// The map with a queue of its keys that a [`Fifo`] keeps the same keys
	/// and values as.
	#[derive(Clone, Default)]
	struct Model {
		map:   HashMap<u32, u64>,
		order: VecDeque<u32>,
	}
	impl Model {
		fn insert(&mut self, key: u32, value: u64) {
			if self.map.insert(key, value).is_none() {
				self.order.push_back(key);
				if self.order.len() > HISTORY_EVENTS
					&& let Some(old) = self.order.pop_front()
				{
					self.map.remove(&old);
				}
			}
		}

		fn values(&self) -> Vec<u64> {
			self
				.order
				.iter()
				.filter_map(|key| self.map.get(key).copied())
				.collect()
		}
	}

	#[test]
	fn fifo_keeps_what_a_map_with_a_queue_keeps_and_copies_share_chunks() {
		let mut fifo: Fifo<u32, u64> = Fifo::new(|_, _| 0);
		let mut model = Model::default();
		let mut copies = Vec::new();
		let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
		for step in 0..200_000_u64 {
			seed ^= seed << 13;
			seed ^= seed >> 7;
			seed ^= seed << 17;
			// Mostly new keys (a table keyed by execution); some recent or
			// forgotten keys again; a few keys over and over.
			let key = match seed % 8 {
				0..=4 => step,
				5 | 6 => step.saturating_sub(seed % 30_000),
				_ => seed % 64,
			} as u32;
			match (seed >> 8) % 4 {
				0 | 1 => {
					fifo.insert(key, step);
					model.insert(key, step);
				},
				2 => {
					let ours = fifo.get_mut(&key).map(|value| {
						*value += 1;
						*value
					});
					let theirs = model.map.get_mut(&key).map(|value| {
						*value += 1;
						*value
					});
					assert_eq!(ours, theirs, "get_mut({key}) at step {step}");
				},
				_ => {
					*fifo.entry_or_default(key) += 1;
					if !model.map.contains_key(&key) {
						model.insert(key, 0);
					}
					*model.map.entry(key).or_default() += 1;
				},
			}
			assert_eq!(fifo.get(&key), model.map.get(&key), "get({key}) at step {step}");
			assert!(fifo.records <= 2 * HISTORY_EVENTS + 3 * FIFO_CHUNK, "records at step {step}");
			if step % 9_973 == 0 {
				copies.push((fifo.clone(), model.clone()));
			}
		}
		assert_eq!(fifo.values().copied().collect::<Vec<_>>(), model.values());
		// A copy keeps the state it was taken at, however its source changed.
		for (copy, model) in &copies {
			assert_eq!(copy.values().copied().collect::<Vec<_>>(), model.values());
		}
		// Copies share their chunks: the distinct chunks are far fewer than
		// the copies' chunks counted one by one. First, the copies hold frozen
		// chunks at all; with none, the comparison below holds of nothing.
		let each: usize = copies.iter().map(|(copy, _)| copy.frozen.len()).sum();
		assert!(each > 0, "the copies hold no frozen chunk");
		let distinct = copies
			.iter()
			.flat_map(|(copy, _)| copy.shared().map(|(at, _)| at))
			.collect::<HashSet<_>>()
			.len();
		assert!(distinct * 2 < each, "{distinct} distinct of {each} chunks");
	}
}
