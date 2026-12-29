//! Reduction of the real trace journal, one event at a time. Node keys
//! never come from source matching.
use std::{
	collections::{HashMap, HashSet, VecDeque},
	hash::Hash,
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

/// A map that forgets its oldest key past [`HISTORY_EVENTS`] keys, so a
/// table keyed by execution stays bounded however long the run. A journal
/// held whole never has more keys than that.
#[derive(Clone)]
struct Fifo<K, V> {
	map:   HashMap<K, V>,
	order: VecDeque<K>,
}
impl<K: Clone + Eq + Hash, V> Default for Fifo<K, V> {
	fn default() -> Self {
		Self { map: HashMap::new(), order: VecDeque::new() }
	}
}
impl<K: Clone + Eq + Hash, V> Fifo<K, V> {
	fn get(&self, key: &K) -> Option<&V> {
		self.map.get(key)
	}

	fn get_mut(&mut self, key: &K) -> Option<&mut V> {
		self.map.get_mut(key)
	}

	fn insert(&mut self, key: K, value: V) {
		if self.map.insert(key.clone(), value).is_none() {
			self.order.push_back(key);
			if self.order.len() > HISTORY_EVENTS
				&& let Some(old) = self.order.pop_front()
			{
				self.map.remove(&old);
			}
		}
	}

	fn entry_or_default(&mut self, key: K) -> &mut V
	where
		V: Default,
	{
		if !self.map.contains_key(&key) {
			self.insert(key.clone(), V::default());
		}
		self.map.entry(key).or_default()
	}

	/// Values in the order their keys first arrived.
	fn values(&self) -> impl Iterator<Item = &V> {
		self.order.iter().filter_map(|key| self.map.get(key))
	}
}

/// The newest output a reduction keeps: at most [`HISTORY_OUTPUT_BYTES`],
/// cut on a character boundary. The buffer holds up to twice that between
/// cuts, so appending stays linear.
#[derive(Default)]
struct OutputTail {
	text: String,
}
impl Clone for OutputTail {
	/// The tail alone: [`Self::tail`] reads the same from the copy, now and
	/// after any push.
	fn clone(&self) -> Self {
		Self { text: self.tail().to_owned() }
	}
}
impl OutputTail {
	fn push(&mut self, text: &str) {
		self.text.push_str(text);
		if self.text.len() > 2 * HISTORY_OUTPUT_BYTES {
			let start = tail_start(&self.text);
			self.text.drain(..start);
		}
	}

	fn tail(&self) -> &str {
		&self.text[tail_start(&self.text)..]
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
	producers:    Fifo<CmdTag, NodeKey>,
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
			setters: Fifo::default(),
			producers: Fifo::default(),
			frames: Fifo::default(),
			next_arm: Fifo::default(),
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

	/// Heap bytes this reduction holds, estimated from its tables' entries
	/// and the text they own (not their spare capacity): what a copy of it
	/// costs.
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
		let setters: usize = self
			.setters
			.map
			.iter()
			.map(|((_, name), setter)| {
				2 * size_of::<(Binding, BString)>()
					+ size_of::<Setter>()
					+ 2 * name.len()
					+ setter.name.len()
					+ setter.value.len()
			})
			.sum();
		let frames: usize = self
			.frames
			.map
			.values()
			.map(|stack| {
				2 * size_of::<Vpid>() + size_of::<Vec<u64>>() + stack.len() * size_of::<u64>()
			})
			.sum();
		let previous = self
			.previous
			.as_ref()
			.and_then(|previous| previous.assign.as_ref())
			.map_or(0, |(name, value)| name.len() + value.len());
		self.output.text.len()
			+ observations
			+ self.branches.len() * size_of::<(NodeKey, (bool, i32))>()
			+ setters
			+ self.producers.order.len() * (2 * size_of::<CmdTag>() + size_of::<NodeKey>())
			+ frames
			+ self.next_arm.order.len()
				* 2
				* size_of::<((Option<Vpid>, Option<u64>, NodeKey), usize)>()
			+ previous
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
							.and_then(|command| self.producers.get(&command).copied()),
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
						.and_then(|command| self.producers.get(&command).copied()),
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
	/// The journal starts after the run's first event.
	pub truncated:   bool,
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
			output:       reducer.output.tail().to_owned(),
			timeline:     Timeline {
				length:      window.length,
				cursor:      window.cursor,
				elapsed_ns:  reducer.elapsed_ns,
				duration_ns: window.duration_ns,
				trimmed:     window.truncated.then_some(true),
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
